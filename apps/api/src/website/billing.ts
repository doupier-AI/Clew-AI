import { randomBytes, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type {
  AdminBillingAdjustmentRow,
  AdminInviteClaimRow,
  AdminTimeGranularity,
  AdminTimeRangePreset,
  WebsiteInviteCreateResult,
  WebsiteInviteRecord,
  WebsiteInviteRedeemResult,
  WebsiteInviteRedeemStatus,
} from "@clew/capture-contracts";
import { ModelProviderHttpError, resolveModelBudgetLimits, sanitizeSensitiveText, type ProviderUsage, type PhysicalRequestRecord } from "@clew/model-gateway";
import { WebsiteAccounts, WebsiteError, type WebsiteAccount } from "./accounts.js";
import type { WebsiteSecrets } from "./crypto.js";
import {
  defaultAntiAbuseConfig,
  emailBonusLookupHmacs,
  hmacClientIp,
  hmacClientSubnet,
  hmacDeviceNonce,
  hmacFingerprint,
  hmacInviteCode,
  isTrustedBonusEmailDomain,
  normalizeAntiAbuseConfig,
  trialGrantDecisionReason,
  validateAntiAbuseConfigInput,
  type AnonymousSignInAntiAbuseInput,
  type AntiAbuseChallengeResult,
  type TrialGrantDecision,
  type WebsiteAntiAbuse,
  type WebsiteAntiAbuseConfig,
} from "./anti-abuse.js";
import { amountFromMicroCny, billAmount, maxAffordableOutputTokens, priceUsage, type WebsitePrices, type FrozenPrice, type UsageAmount } from "./pricing.js";
import {
  FOREGROUND_QA_PURPOSES,
  UsageAudit,
  buildUsageWhereClause,
  computeCostMetricsFromTable,
  extractIndexedUsageColumns,
  parseStrictUtcDay,
  type CostMetricsReport,
  type UsageAuditFilters,
  type UsagePageSummary,
  type UsageTaskGroupRow,
} from "./usage-audit.js";
export type { WebsitePrices } from "./pricing.js";

export const MONEY_SCALE = 1_000_000;
export const MIN_MEANINGFUL_OUTPUT_TOKENS = 256;
export type Funding = "platform" | "personal";
export type QuotaCallCategory = "foreground_stream" | "foreground_batch" | "background_auxiliary";

export interface WebsiteBillingConfig {
  trialCny: number;
  totalBudgetCny: number;
  enabled: boolean;
  /** 默认 false：执行三层严格防超额控制；true：允许用户余额 > 0 时完成最后一次前台任务，结束后归零、超出记平台差额。 */
  allowOverrunLastTask: boolean;
  /** 默认 true：是否允许新访客匿名体验；关闭后仅已注册邮箱账号可登录访问。 */
  guestAccessEnabled: boolean;
  /** 大陆零外网四层防白嫖策略配置（向后兼容旧配置缺省值）。 */
  antiAbuse: WebsiteAntiAbuseConfig;
  /** 可选首次绑定邮箱奖励额度（元，默认 0，按 email_hmac 与 user_id 双重终身去重）。 */
  emailBindBonusCny: number;
}

export interface WalletAdjustmentRecord {
  id: string;
  userId: string;
  adminUserId: string;
  deltaCny: number;
  beforeGrantedCny: number;
  afterGrantedCny: number;
  reason: string;
  createdAt: string;
}

export const DEFAULT_EMAIL_BIND_BONUS_CNY = 0;

export interface GuestProvisionResult {
  account: WebsiteAccount;
  grantedMicroCny: number;
  grantedCny: number;
  decision: TrialGrantDecision;
  reason?: string;
  inviteResult?: WebsiteInviteRedeemResult;
}

export type EmailBonusDecision =
  | "granted"
  | "disabled_or_zero"
  | "platform_unavailable"
  | "untrusted_domain"
  | "already_claimed_user"
  | "already_claimed_email"
  | "already_claimed_fingerprint"
  | "ip_rate_limited"
  | "subnet_rate_limited";

export interface EmailBonusGrantResult {
  grantedCny: number;
  alreadyClaimed: boolean;
  decision: EmailBonusDecision;
}

export interface EmailProvisionResult {
  account: WebsiteAccount;
  isNewAccount: boolean;
  grantedCny: number;
  alreadyClaimed: boolean;
  bonusDecision: EmailBonusDecision;
}

export interface AdmissionPlan {
  id: string;
  category: QuotaCallCategory;
  /** 仅 foreground_stream 在严格模式下可能触发物理 max_tokens 封顶。 */
  clampedMaxTokens?: number;
  /** 本次调用流式期间是否豁免个人钱包中途掐断（仅宽松模式的前台任务为 true）。 */
  allowPersonalOverrun: boolean;
}

interface Call { id: string; user_id: string; source: Funding; model: string; state: "started" | "settled" | "unknown"; reserved: number; actual: number | null; supplier_actual?: number | null; charged: number; is_test: number }
export interface RequestOwnership {
  connectionId: string;
  connectionVersion: number;
  providerId: string;
  authorizationChannel: "api_key" | "chatgpt_plan" | "codex_subscription";
  fundingSource: "platform" | "personal" | "subscription";
  price?: FrozenPrice;
  supplierPrice?: FrozenPrice;
}

export function classifyQuotaCategory(purpose?: string, responseFormatType?: string): QuotaCallCategory {
  if (purpose === "document_translation" || purpose === "translation") return "foreground_batch";
  if (responseFormatType === "json_object") return "background_auxiliary";
  if (
    !purpose
    || purpose === "direct_chat"
    || purpose === "chat"
    || purpose === "research_chat"
    || purpose === "term_preview"
    || purpose === "document_explanation"
    || purpose === "connection_test"
  ) {
    return "foreground_stream";
  }
  return "background_auxiliary";
}

export function money(value: number): number {
  if (!Number.isFinite(value) || value < 0 || !Number.isSafeInteger(Math.round(value * MONEY_SCALE))) throw new WebsiteError(400, "invalid_amount", "金额必须是有效的非负数。");
  return Math.round(value * MONEY_SCALE);
}
export function usageCost(usage: ProviderUsage, price: WebsitePrices): number | undefined {
  return priceUsage(usage, price)?.microCny;
}

/** One SQLite transaction for all shared balances; no process-local read/modify/write. */
export class WebsiteBilling {
  private readonly audit?: UsageAudit;
  private readonly instanceId: string;
  private readonly antiAbuseFallback: WebsiteAntiAbuseConfig;
  constructor(readonly database: DatabaseSync, private readonly accounts: WebsiteAccounts,
    private readonly options: {
      auditPath?: string;
      instanceId?: string;
      environment?: string;
      testRunId?: string;
      antiAbuseDefaults?: Partial<WebsiteAntiAbuseConfig>;
    } = {}) {
    this.instanceId = options.instanceId ?? process.env.CLEW_INSTANCE_ID ?? randomUUID();
    this.antiAbuseFallback = defaultAntiAbuseConfig(options.antiAbuseDefaults);
    const path = options.auditPath ?? process.env.CLEW_USAGE_AUDIT_DB;
    if (path) this.audit = new UsageAudit(path);
    // A process died after admission. Never release its reservation or replay a charge blindly.
    database.prepare("UPDATE website_calls SET state = 'unknown' WHERE state = 'started'").run();
    for (const row of database.prepare(
      "SELECT r.id, r.payload, c.reserved AS call_reserved FROM website_physical_requests r LEFT JOIN website_calls c ON c.id = r.id WHERE r.status = 'started' OR r.status IS NULL",
    ).all() as Array<{ id: string; payload: string; call_reserved: number | null }>) {
      const record = JSON.parse(row.payload);
      if (record.status === "started") {
        const reservedCny = typeof row.call_reserved === "number" ? row.call_reserved / MONEY_SCALE : record.reservedCny;
        this.record({
          ...record,
          status: "unknown",
          reasonCode: record.reasonCode ?? "process_restarted_mid_flight",
          completedAt: new Date().toISOString(),
          ...(reservedCny !== undefined ? { reservedCny } : {}),
        });
      }
    }
    this.backfillPhysicalRequestColumns();
    this.flushAudit();
  }
  config(): WebsiteBillingConfig {
    const row = this.database.prepare("SELECT value FROM website_settings WHERE key='billing'").get() as { value: string } | undefined;
    const raw = row ? JSON.parse(row.value) as Partial<WebsiteBillingConfig> & Record<string, unknown> : undefined;
    // 向后兼容线上旧 JSON：静默忽略已退役的 maxConcurrentCallsPerUser / maxHourlySpendCnyPerUser 字段。
    return {
      trialCny: typeof raw?.trialCny === "number" ? raw.trialCny : 0,
      totalBudgetCny: typeof raw?.totalBudgetCny === "number" ? raw.totalBudgetCny : 0,
      enabled: raw?.enabled === true,
      allowOverrunLastTask: raw?.allowOverrunLastTask === true,
      guestAccessEnabled: raw?.guestAccessEnabled !== false,
      antiAbuse: normalizeAntiAbuseConfig(raw?.antiAbuse, this.antiAbuseFallback),
      emailBindBonusCny: typeof raw?.emailBindBonusCny === "number" && Number.isFinite(raw.emailBindBonusCny) && raw.emailBindBonusCny >= 0
        ? raw.emailBindBonusCny
        : DEFAULT_EMAIL_BIND_BONUS_CNY,
    };
  }
  configure(input: Partial<Omit<WebsiteBillingConfig, "antiAbuse">> & Pick<WebsiteBillingConfig, "trialCny" | "totalBudgetCny" | "enabled"> & { antiAbuse?: Partial<WebsiteAntiAbuseConfig> }): void {
    money(input.trialCny); money(input.totalBudgetCny);
    if (typeof input.enabled !== "boolean") throw new WebsiteError(400, "invalid_request", "请选择是否开放平台额度。");
    if (input.antiAbuse !== undefined) {
      if (!input.antiAbuse || typeof input.antiAbuse !== "object" || Array.isArray(input.antiAbuse)) {
        throw new WebsiteError(400, "invalid_request", "防白嫖策略配置格式无效。");
      }
      validateAntiAbuseConfigInput(input.antiAbuse);
    }
    if (input.emailBindBonusCny !== undefined) money(input.emailBindBonusCny);
    const current = this.config();
    const allowOverrunLastTask = input.allowOverrunLastTask !== undefined ? Boolean(input.allowOverrunLastTask) : current.allowOverrunLastTask;
    const guestAccessEnabled = input.guestAccessEnabled !== undefined ? Boolean(input.guestAccessEnabled) : current.guestAccessEnabled;
    if (input.antiAbuse !== undefined) {
      // 合并后在 normalize 夹紧之前先校验跨字段不变量，避免局部更新静默抬升 powMaxDifficulty。
      const mergedBase = input.antiAbuse.powBaseDifficulty ?? current.antiAbuse.powBaseDifficulty;
      const mergedMax = input.antiAbuse.powMaxDifficulty ?? current.antiAbuse.powMaxDifficulty;
      if (mergedMax < mergedBase) {
        throw new WebsiteError(400, "invalid_request", "最高 PoW 难度不能低于基础难度。");
      }
    }
    const antiAbuse = input.antiAbuse !== undefined
      ? normalizeAntiAbuseConfig({ ...current.antiAbuse, ...input.antiAbuse }, this.antiAbuseFallback)
      : current.antiAbuse;
    const emailBindBonusCny = input.emailBindBonusCny !== undefined ? input.emailBindBonusCny : current.emailBindBonusCny;
    this.database.prepare("INSERT INTO website_settings VALUES ('billing',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify({
      trialCny: input.trialCny,
      totalBudgetCny: input.totalBudgetCny,
      enabled: input.enabled,
      allowOverrunLastTask,
      guestAccessEnabled,
      antiAbuse,
      emailBindBonusCny,
    }));
  }
  /** 仅幂等确保钱包行存在（0, 0），严禁在 /v1/me 等读路径绕过防白嫖逻辑懒发 trialCny。 */
  ensureWallet(userId: string): void {
    this.database.prepare("INSERT OR IGNORE INTO website_wallets(user_id, granted, charged) VALUES (?,0,0)").run(userId);
  }
  /** 显式事务内原子发放初始体验额度（供建号初始化或测试夹具使用，幂等且受 website_claims 保护）。 */
  grantInitialTrial(userId: string, amountMicroCny?: number): boolean {
    return this.transaction(() => {
      this.database.prepare("INSERT OR IGNORE INTO website_wallets(user_id, granted, charged) VALUES (?,0,0)").run(userId);
      const config = this.config();
      const targetMicro = amountMicroCny ?? (config.enabled && config.trialCny > 0 ? money(config.trialCny) : 0);
      if (targetMicro <= 0) return false;
      if (!this.accounts.claimTrial(userId)) return false;
      this.database.prepare("UPDATE website_wallets SET granted = granted + ? WHERE user_id = ?").run(targetMicro, userId);
      return true;
    });
  }
  /**
   * 建号同事务原子落库：在单一 SQLite BEGIN IMMEDIATE 事务内完成
   * website_accounts + website_wallets + 四层防白嫖实时判定 + PoW 一次性消费 + website_claims + website_trial_grants。
   * 未通过防白嫖校验时仍正常建 0 元访客账号，绝不阻断共享 NAT 用户访问。
   */
  provisionGuestAccount(input: {
    user: { id: string; email: string; emailVerified: boolean };
    antiAbuse: WebsiteAntiAbuse;
    clientIp?: string;
    antiAbuseInput: AnonymousSignInAntiAbuseInput;
    verifierResult: AntiAbuseChallengeResult;
    inviteCode?: string;
    secrets?: WebsiteSecrets;
    now?: Date;
  }): GuestProvisionResult {
    const now = input.now ?? new Date();
    const nowIso = now.toISOString();
    return this.transaction(() => {
      const cfg = this.config();
      const trimmedInvite = typeof input.inviteCode === "string" ? input.inviteCode.trim() : "";
      const existingAccount = this.accounts.get(input.user.id);
      if (!existingAccount && !cfg.guestAccessEnabled && !(trimmedInvite && input.secrets)) {
        throw new WebsiteError(403, "guest_access_disabled", "当前暂未开放访客体验，请使用邮箱登录。");
      }

      const account = this.accounts.ensure(input.user);
      this.database.prepare("INSERT OR IGNORE INTO website_wallets(user_id, granted, charged) VALUES (?,0,0)").run(account.userId);

      const existingGrant = this.database.prepare(
        "SELECT granted_micro_cny, decision FROM website_trial_grants WHERE user_id = ?",
      ).get(account.userId) as { granted_micro_cny: number; decision: TrialGrantDecision } | undefined;
      if (existingGrant) {
        const reason = existingGrant.granted_micro_cny === 0 ? trialGrantDecisionReason(existingGrant.decision) : undefined;
        return {
          account,
          grantedMicroCny: existingGrant.granted_micro_cny,
          grantedCny: existingGrant.granted_micro_cny / MONEY_SCALE,
          decision: existingGrant.decision,
          ...(reason ? { reason } : {}),
        };
      }

      let inviteResult: WebsiteInviteRedeemResult | undefined;
      if (trimmedInvite && input.secrets) {
        const redeemed = this.redeemInviteInTransaction({
          userId: account.userId,
          inviteCode: trimmedInvite,
          deviceNonce: input.antiAbuseInput.deviceNonce,
          fingerprint: input.antiAbuseInput.fingerprint,
          secrets: input.secrets,
          now,
        });
        inviteResult = redeemed.result;
        if (redeemed.result.status === "redeemed" && redeemed.grantedMicroCny > 0) {
          input.antiAbuse.recordGrantInTransaction(
            account.userId,
            {
              decision: "invite_granted",
              granted: true,
              powDifficulty: 0,
              deviceNonceHmac: hmacDeviceNonce(input.secrets, input.antiAbuseInput.deviceNonce),
              fingerprintHmac: hmacFingerprint(input.secrets, input.antiAbuseInput.fingerprint),
              ipHmac: hmacClientIp(input.secrets, input.clientIp),
              subnetHmac: hmacClientSubnet(input.secrets, input.clientIp),
            },
            redeemed.grantedMicroCny,
            nowIso,
          );
          return {
            account,
            grantedMicroCny: redeemed.grantedMicroCny,
            grantedCny: redeemed.grantedMicroCny / MONEY_SCALE,
            decision: "invite_granted",
            inviteResult,
          };
        }
        if (!existingAccount && !cfg.guestAccessEnabled) {
          // 关闭公网访客入口且专属邀请未核销（含并发抢占最后名额失败）时整体回滚，不留任何孤儿账号/钱包且绝不泄漏公网 trialCny。
          throw new WebsiteError(
            403,
            "guest_access_disabled",
            redeemed.result.reason ?? "当前暂未开放访客体验，请使用邮箱登录。",
          );
        }
        if (redeemed.result.status === "already_claimed") {
          // 同一设备重复重放同一邀请口令时，绝不静默降级领取公网 trialCny。
          input.antiAbuse.recordGrantInTransaction(
            account.userId,
            {
              decision: "already_claimed",
              granted: false,
              powDifficulty: 0,
              deviceNonceHmac: hmacDeviceNonce(input.secrets, input.antiAbuseInput.deviceNonce),
              fingerprintHmac: hmacFingerprint(input.secrets, input.antiAbuseInput.fingerprint),
              ipHmac: hmacClientIp(input.secrets, input.clientIp),
              subnetHmac: hmacClientSubnet(input.secrets, input.clientIp),
            },
            0,
            nowIso,
          );
          return {
            account,
            grantedMicroCny: 0,
            grantedCny: 0,
            decision: "already_claimed",
            ...(redeemed.result.reason ? { reason: redeemed.result.reason } : {}),
            inviteResult,
          };
        }
      }

      if (!cfg.guestAccessEnabled) {
        throw new WebsiteError(403, "guest_access_disabled", "当前暂未开放访客体验，请使用邮箱登录。");
      }

      const evaluation = input.antiAbuse.evaluateInTransaction({
        clientIp: input.clientIp,
        antiAbuseInput: input.antiAbuseInput,
        verifierResult: input.verifierResult,
        config: cfg.antiAbuse,
        billingEnabled: cfg.enabled,
        trialCny: cfg.trialCny,
        now,
      });

      let decision: TrialGrantDecision = evaluation.decision;
      let grantedMicroCny = 0;
      if (evaluation.granted && cfg.enabled && cfg.trialCny > 0) {
        const trialMicro = money(cfg.trialCny);
        if (trialMicro > 0 && this.accounts.claimTrial(account.userId)) {
          this.database.prepare("UPDATE website_wallets SET granted = granted + ? WHERE user_id = ?").run(trialMicro, account.userId);
          grantedMicroCny = trialMicro;
          decision = "granted";
        } else {
          decision = "already_claimed";
        }
      }

      input.antiAbuse.recordGrantInTransaction(
        account.userId,
        { ...evaluation, decision, granted: grantedMicroCny > 0 },
        grantedMicroCny,
        nowIso,
      );

      const reason = grantedMicroCny === 0 ? (evaluation.reason ?? trialGrantDecisionReason(decision)) : undefined;
      return {
        account,
        grantedMicroCny,
        grantedCny: grantedMicroCny / MONEY_SCALE,
        decision,
        ...(reason ? { reason } : {}),
        ...(inviteResult ? { inviteResult } : {}),
      };
    });
  }

  private mapInviteRow(row: {
    id: string;
    label: string;
    code_prefix: string;
    grant_micro_cny: number;
    max_uses: number;
    used_count: number;
    enabled: number;
    expires_at: string | null;
    created_at: string;
    revoked_at: string | null;
  }, nowMs: number): WebsiteInviteRecord {
    const enabled = row.enabled === 1 && !row.revoked_at;
    const notExpired = !row.expires_at || Date.parse(row.expires_at) > nowMs;
    const active = enabled && notExpired && row.used_count < row.max_uses;
    return {
      id: row.id,
      label: row.label,
      codePrefix: row.code_prefix,
      grantCny: row.grant_micro_cny / MONEY_SCALE,
      maxUses: row.max_uses,
      usedCount: row.used_count,
      enabled,
      expiresAt: row.expires_at,
      createdAt: row.created_at,
      revokedAt: row.revoked_at,
      active,
    };
  }

  createInvite(input: {
    label: string;
    grantCny: number;
    maxUses: number;
    expiresAt?: string | null;
    adminUserId: string;
    origin: string;
    secrets: WebsiteSecrets;
    now?: Date;
  }): WebsiteInviteCreateResult {
    const label = typeof input.label === "string" ? input.label.trim() : "";
    if (!label || label.length > 80) {
      throw new WebsiteError(400, "invalid_request", "请填写 1 到 80 字的邀请链接备注。");
    }
    if (typeof input.grantCny !== "number" || !Number.isFinite(input.grantCny)) {
      throw new WebsiteError(400, "invalid_amount", "单人赠送额度必须为有效数字。");
    }
    const grantMicroCny = money(input.grantCny);
    if (grantMicroCny <= 0 || input.grantCny > 10_000) {
      throw new WebsiteError(400, "invalid_amount", "单人赠送额度必须大于 0 且不超过 10000 元。");
    }
    if (typeof input.maxUses !== "number" || !Number.isInteger(input.maxUses) || input.maxUses < 1 || input.maxUses > 10_000) {
      throw new WebsiteError(400, "invalid_request", "最多使用人数必须为 1 到 10000 的整数。");
    }
    const now = input.now ?? new Date();
    let expiresAt: string | null = null;
    if (input.expiresAt !== undefined && input.expiresAt !== null && String(input.expiresAt).trim() !== "") {
      const parsed = Date.parse(String(input.expiresAt).trim());
      if (!Number.isFinite(parsed) || parsed <= now.getTime()) {
        throw new WebsiteError(400, "invalid_request", "过期时间必须晚于当前时间。");
      }
      expiresAt = new Date(parsed).toISOString();
    }
    const id = randomUUID();
    const code = `clw_${randomBytes(18).toString("base64url")}`;
    const codeHmac = hmacInviteCode(input.secrets, code);
    if (!codeHmac) throw new WebsiteError(500, "internal_error", "无法生成邀请口令。");
    const codePrefix = code.slice(0, 10);
    const createdAt = now.toISOString();
    this.database.prepare(`
      INSERT INTO website_invites(
        id, label, code_hmac, code_prefix, grant_micro_cny, max_uses, used_count, enabled, expires_at, created_by_user_id, created_at, revoked_at
      ) VALUES (?,?,?,?,?,?,0,1,?,?,?,NULL)
    `).run(id, label, codeHmac, codePrefix, grantMicroCny, input.maxUses, expiresAt, input.adminUserId, createdAt);
    const invite: WebsiteInviteRecord = {
      id,
      label,
      codePrefix,
      grantCny: grantMicroCny / MONEY_SCALE,
      maxUses: input.maxUses,
      usedCount: 0,
      enabled: true,
      expiresAt,
      createdAt,
      revokedAt: null,
      active: true,
    };
    const baseOrigin = input.origin.replace(/\/+$/, "");
    return {
      invite,
      code,
      shareUrl: `${baseOrigin}/?invite=${encodeURIComponent(code)}`,
    };
  }

  listInvites(now: Date = new Date()): WebsiteInviteRecord[] {
    const rows = this.database.prepare(`
      SELECT id, label, code_prefix, grant_micro_cny, max_uses, used_count, enabled, expires_at, created_at, revoked_at
      FROM website_invites
      ORDER BY created_at DESC
      LIMIT 200
    `).all() as Array<{
      id: string;
      label: string;
      code_prefix: string;
      grant_micro_cny: number;
      max_uses: number;
      used_count: number;
      enabled: number;
      expires_at: string | null;
      created_at: string;
      revoked_at: string | null;
    }>;
    const nowMs = now.getTime();
    return rows.map((row) => this.mapInviteRow(row, nowMs));
  }

  setInviteEnabled(id: string, enabled: boolean, now: Date = new Date()): WebsiteInviteRecord {
    const trimmedId = id.trim();
    if (!trimmedId) throw new WebsiteError(400, "invalid_request", "缺少邀请链接 ID。");
    const revokedAt = enabled ? null : now.toISOString();
    const res = this.database.prepare(
      "UPDATE website_invites SET enabled = ?, revoked_at = ? WHERE id = ?",
    ).run(enabled ? 1 : 0, revokedAt, trimmedId);
    if (res.changes === 0) throw new WebsiteError(404, "not_found", "邀请链接不存在。");
    const row = this.database.prepare(`
      SELECT id, label, code_prefix, grant_micro_cny, max_uses, used_count, enabled, expires_at, created_at, revoked_at
      FROM website_invites WHERE id = ?
    `).get(trimmedId) as {
      id: string;
      label: string;
      code_prefix: string;
      grant_micro_cny: number;
      max_uses: number;
      used_count: number;
      enabled: number;
      expires_at: string | null;
      created_at: string;
      revoked_at: string | null;
    };
    return this.mapInviteRow(row, now.getTime());
  }

  inspectInviteForGuestGate(
    inviteCode: string | undefined,
    secrets: WebsiteSecrets,
    deviceNonce?: string,
    now: Date = new Date(),
    fingerprint?: string,
  ): { active: boolean; status?: WebsiteInviteRedeemStatus; reason?: string } {
    if (!inviteCode || !inviteCode.trim()) return { active: false };
    const codeHmac = hmacInviteCode(secrets, inviteCode);
    if (!codeHmac) {
      return { active: false, status: "invalid", reason: "邀请链接无效或格式不正确。" };
    }
    const row = this.database.prepare(
      "SELECT id, enabled, revoked_at, expires_at, used_count, max_uses FROM website_invites WHERE code_hmac = ?",
    ).get(codeHmac) as {
      id: string;
      enabled: number;
      revoked_at: string | null;
      expires_at: string | null;
      used_count: number;
      max_uses: number;
    } | undefined;
    if (!row) {
      return { active: false, status: "invalid", reason: "邀请链接无效或不存在。" };
    }
    const cfg = this.config();
    if (!cfg.enabled || this.globalAvailable() <= 0) {
      return { active: false, status: "billing_disabled", reason: "平台免费额度当前未开放或预算已耗尽，邀请链接暂不可用。" };
    }
    const deviceNonceHmac = hmacDeviceNonce(secrets, deviceNonce);
    if (deviceNonceHmac) {
      const existingByDevice = this.database.prepare(
        "SELECT 1 FROM website_invite_claims WHERE invite_id = ? AND device_nonce_hmac = ? LIMIT 1",
      ).get(row.id, deviceNonceHmac);
      if (existingByDevice) {
        return { active: false, status: "already_claimed", reason: "当前设备已领取过该邀请链接额度。" };
      }
    }
    const fingerprintHmac = hmacFingerprint(secrets, fingerprint);
    if (fingerprintHmac) {
      const existingByFingerprint = this.database.prepare(
        "SELECT 1 FROM website_invite_claims WHERE invite_id = ? AND fingerprint_hmac = ? LIMIT 1",
      ).get(row.id, fingerprintHmac);
      if (existingByFingerprint) {
        return { active: false, status: "already_claimed", reason: "当前浏览器环境已领取过该邀请链接额度。" };
      }
    }
    if (row.enabled !== 1 || row.revoked_at) {
      return { active: false, status: "disabled", reason: "该邀请链接已停用。" };
    }
    if (row.expires_at && Date.parse(row.expires_at) <= now.getTime()) {
      return { active: false, status: "expired", reason: "该邀请链接已过期。" };
    }
    if (row.used_count >= row.max_uses) {
      return { active: false, status: "exhausted", reason: "该邀请链接名额已领完。" };
    }
    return { active: true };
  }

  isInviteActive(
    inviteCode: string | undefined,
    secrets: WebsiteSecrets,
    now: Date = new Date(),
    deviceNonce?: string,
    fingerprint?: string,
  ): boolean {
    return this.inspectInviteForGuestGate(inviteCode, secrets, deviceNonce, now, fingerprint).active;
  }

  private redeemInviteInTransaction(input: {
    userId: string;
    inviteCode: string;
    deviceNonce?: string;
    fingerprint?: string;
    secrets: WebsiteSecrets;
    now: Date;
  }): { result: WebsiteInviteRedeemResult; grantedMicroCny: number } {
    const codeHmac = hmacInviteCode(input.secrets, input.inviteCode);
    if (!codeHmac) {
      return {
        grantedMicroCny: 0,
        result: { status: "invalid", grantedCny: 0, reason: "邀请链接无效或格式不正确。" },
      };
    }
    const invite = this.database.prepare(`
      SELECT id, label, grant_micro_cny, max_uses, used_count, enabled, expires_at, revoked_at
      FROM website_invites
      WHERE code_hmac = ?
    `).get(codeHmac) as {
      id: string;
      label: string;
      grant_micro_cny: number;
      max_uses: number;
      used_count: number;
      enabled: number;
      expires_at: string | null;
      revoked_at: string | null;
    } | undefined;
    if (!invite) {
      return {
        grantedMicroCny: 0,
        result: { status: "invalid", grantedCny: 0, reason: "邀请链接无效或不存在。" },
      };
    }
    const cfg = this.config();
    if (!cfg.enabled || this.globalAvailable() <= 0) {
      return {
        grantedMicroCny: 0,
        result: { status: "billing_disabled", grantedCny: 0, inviteLabel: invite.label, reason: "平台免费额度当前未开放或预算已耗尽，邀请额度暂未入账。" },
      };
    }
    const existingByUser = this.database.prepare(
      "SELECT 1 FROM website_invite_claims WHERE invite_id = ? AND user_id = ? LIMIT 1",
    ).get(invite.id, input.userId);
    if (existingByUser) {
      return {
        grantedMicroCny: 0,
        result: { status: "already_claimed", grantedCny: 0, inviteLabel: invite.label, reason: "当前账号已领取过该邀请链接额度。" },
      };
    }
    const deviceNonceHmac = hmacDeviceNonce(input.secrets, input.deviceNonce);
    if (deviceNonceHmac) {
      const existingByDevice = this.database.prepare(
        "SELECT 1 FROM website_invite_claims WHERE invite_id = ? AND device_nonce_hmac = ? LIMIT 1",
      ).get(invite.id, deviceNonceHmac);
      if (existingByDevice) {
        return {
          grantedMicroCny: 0,
          result: { status: "already_claimed", grantedCny: 0, inviteLabel: invite.label, reason: "当前设备已领取过该邀请链接额度。" },
        };
      }
    }
    const fingerprintHmac = hmacFingerprint(input.secrets, input.fingerprint);
    if (fingerprintHmac) {
      const existingByFingerprint = this.database.prepare(
        "SELECT 1 FROM website_invite_claims WHERE invite_id = ? AND fingerprint_hmac = ? LIMIT 1",
      ).get(invite.id, fingerprintHmac);
      if (existingByFingerprint) {
        return {
          grantedMicroCny: 0,
          result: { status: "already_claimed", grantedCny: 0, inviteLabel: invite.label, reason: "当前浏览器环境已领取过该邀请链接额度。" },
        };
      }
    }
    if (invite.enabled !== 1 || invite.revoked_at) {
      return {
        grantedMicroCny: 0,
        result: { status: "disabled", grantedCny: 0, inviteLabel: invite.label, reason: "该邀请链接已停用。" },
      };
    }
    if (invite.expires_at && Date.parse(invite.expires_at) <= input.now.getTime()) {
      return {
        grantedMicroCny: 0,
        result: { status: "expired", grantedCny: 0, inviteLabel: invite.label, reason: "该邀请链接已过期。" },
      };
    }
    if (invite.used_count >= invite.max_uses) {
      return {
        grantedMicroCny: 0,
        result: { status: "exhausted", grantedCny: 0, inviteLabel: invite.label, reason: "该邀请链接名额已领完。" },
      };
    }

    const nowIso = input.now.toISOString();
    const updated = this.database.prepare(
      "UPDATE website_invites SET used_count = used_count + 1 WHERE id = ? AND enabled = 1 AND revoked_at IS NULL AND used_count < max_uses",
    ).run(invite.id);
    if (updated.changes !== 1) {
      return {
        grantedMicroCny: 0,
        result: { status: "exhausted", grantedCny: 0, inviteLabel: invite.label, reason: "该邀请链接名额已领完。" },
      };
    }

    this.database.prepare("INSERT OR IGNORE INTO website_wallets(user_id, granted, charged) VALUES (?,0,0)").run(input.userId);
    const walletRow = this.database.prepare("SELECT granted FROM website_wallets WHERE user_id = ?").get(input.userId) as { granted: number };
    const beforeGranted = walletRow.granted;
    const afterGranted = beforeGranted + invite.grant_micro_cny;
    if (!Number.isSafeInteger(afterGranted)) {
      throw new WebsiteError(400, "invalid_amount", "调额后总赠送额度超出安全范围。");
    }
    this.database.prepare("UPDATE website_wallets SET granted = granted + ? WHERE user_id = ?").run(invite.grant_micro_cny, input.userId);
    this.accounts.claimTrial(input.userId);
    const claimId = randomUUID();
    this.database.prepare(`
      INSERT INTO website_invite_claims(id, invite_id, user_id, device_nonce_hmac, fingerprint_hmac, granted_micro_cny, created_at)
      VALUES (?,?,?,?,?,?,?)
    `).run(claimId, invite.id, input.userId, deviceNonceHmac, fingerprintHmac, invite.grant_micro_cny, nowIso);
    this.database.prepare(`
      INSERT INTO website_wallet_adjustments(id, user_id, admin_user_id, delta_micro_cny, before_granted, after_granted, reason, created_at)
      VALUES (?,?,?,?,?,?,?,?)
    `).run(
      `invite:${claimId}`,
      input.userId,
      "system:invite",
      invite.grant_micro_cny,
      beforeGranted,
      afterGranted,
      `专属邀请链接：${invite.label}`.slice(0, 200),
      nowIso,
    );
    const grantedCny = invite.grant_micro_cny / MONEY_SCALE;
    return {
      grantedMicroCny: invite.grant_micro_cny,
      result: {
        status: "redeemed",
        grantedCny,
        inviteLabel: invite.label,
      },
    };
  }
  /**
   * 管理员单账号手动调额（带幂等 eventId、越界保护与完整审计记录）：
   * 支持正数增额与负数减额；扣减后 granted 不得低于 0。
   */
  adjustWalletQuota(input: {
    userId: string;
    adminUserId: string;
    deltaCny: number;
    reason: string;
    eventId: string;
  }): { adjustment: WalletAdjustmentRecord; wallet: ReturnType<WebsiteBilling["view"]> } {
    const userId = input.userId?.trim();
    const adminUserId = input.adminUserId?.trim();
    const eventId = input.eventId?.trim();
    const reason = input.reason?.trim();
    if (!userId || !adminUserId) throw new WebsiteError(400, "invalid_request", "缺少目标账号或操作管理员标识。");
    if (!eventId || eventId.length > 128) throw new WebsiteError(400, "invalid_request", "请提供有效的调额幂等标识。");
    if (!reason || reason.length > 200) throw new WebsiteError(400, "invalid_request", "请填写 1 到 200 字的调额原因。");
    if (typeof input.deltaCny !== "number" || !Number.isFinite(input.deltaCny)) {
      throw new WebsiteError(400, "invalid_amount", "调额金额必须是有效数字。");
    }
    const deltaMicro = Math.round(input.deltaCny * MONEY_SCALE);
    if (!Number.isSafeInteger(deltaMicro) || deltaMicro === 0) {
      throw new WebsiteError(400, "invalid_amount", "调额金额不能为 0。");
    }

    return this.transaction(() => {
      const existing = this.database.prepare(
        "SELECT id, user_id, admin_user_id, delta_micro_cny, before_granted, after_granted, reason, created_at FROM website_wallet_adjustments WHERE id = ?",
      ).get(eventId) as {
        id: string;
        user_id: string;
        admin_user_id: string;
        delta_micro_cny: number;
        before_granted: number;
        after_granted: number;
        reason: string;
        created_at: string;
      } | undefined;
      if (existing) {
        if (existing.user_id !== userId || existing.delta_micro_cny !== deltaMicro || existing.reason !== reason) {
          throw new WebsiteError(409, "idempotency_conflict", "调额幂等标识已用于另一笔记录。");
        }
        return {
          adjustment: {
            id: existing.id,
            userId: existing.user_id,
            adminUserId: existing.admin_user_id,
            deltaCny: existing.delta_micro_cny / MONEY_SCALE,
            beforeGrantedCny: existing.before_granted / MONEY_SCALE,
            afterGrantedCny: existing.after_granted / MONEY_SCALE,
            reason: existing.reason,
            createdAt: existing.created_at,
          },
          wallet: this.view(userId),
        };
      }

      const target = this.accounts.get(userId);
      if (!target) throw new WebsiteError(404, "not_found", "目标账号不存在。");
      if (target.status === "deleted" || target.status === "deleting") {
        throw new WebsiteError(409, "account_deleted", "已注销或正在注销的账号不可调整额度。");
      }
      this.database.prepare("INSERT OR IGNORE INTO website_wallets(user_id, granted, charged) VALUES (?,0,0)").run(userId);
      const walletRow = this.database.prepare("SELECT granted, charged FROM website_wallets WHERE user_id = ?").get(userId) as { granted: number; charged: number };
      const beforeGranted = walletRow.granted;
      const afterGranted = beforeGranted + deltaMicro;
      if (!Number.isSafeInteger(afterGranted)) {
        throw new WebsiteError(400, "invalid_amount", "调额后总赠送额度超出安全范围。");
      }
      if (afterGranted < 0) {
        throw new WebsiteError(400, "invalid_amount", "扣减后赠送总额不能低于 ¥0。");
      }
      if (afterGranted < walletRow.charged) {
        throw new WebsiteError(400, "invalid_amount", "扣减后赠送总额不能低于该账号已消费金额。");
      }
      const createdAt = new Date().toISOString();
      this.database.prepare("UPDATE website_wallets SET granted = ? WHERE user_id = ?").run(afterGranted, userId);
      this.database.prepare(`
        INSERT INTO website_wallet_adjustments(
          id, user_id, admin_user_id, delta_micro_cny, before_granted, after_granted, reason, created_at
        ) VALUES (?,?,?,?,?,?,?,?)
      `).run(eventId, userId, adminUserId, deltaMicro, beforeGranted, afterGranted, reason, createdAt);

      return {
        adjustment: {
          id: eventId,
          userId,
          adminUserId,
          deltaCny: deltaMicro / MONEY_SCALE,
          beforeGrantedCny: beforeGranted / MONEY_SCALE,
          afterGrantedCny: afterGranted / MONEY_SCALE,
          reason,
          createdAt,
        },
        wallet: this.view(userId),
      };
    });
  }

  listWalletAdjustments(options: { userId?: string; limit?: number } = {}): WalletAdjustmentRecord[] {
    const limit = options.limit ?? 50;
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
      throw new WebsiteError(400, "invalid_request", "limit 必须在 1 到 200 之间。");
    }
    const rows = options.userId
      ? this.database.prepare(`
          SELECT id, user_id, admin_user_id, delta_micro_cny, before_granted, after_granted, reason, created_at
          FROM website_wallet_adjustments
          WHERE user_id = ?
          ORDER BY created_at DESC, rowid DESC
          LIMIT ?
        `).all(options.userId, limit)
      : this.database.prepare(`
          SELECT id, user_id, admin_user_id, delta_micro_cny, before_granted, after_granted, reason, created_at
          FROM website_wallet_adjustments
          ORDER BY created_at DESC, rowid DESC
          LIMIT ?
        `).all(limit);
    return (rows as Array<{
      id: string;
      user_id: string;
      admin_user_id: string;
      delta_micro_cny: number;
      before_granted: number;
      after_granted: number;
      reason: string;
      created_at: string;
    }>).map((row) => ({
      id: row.id,
      userId: row.user_id,
      adminUserId: row.admin_user_id,
      deltaCny: row.delta_micro_cny / MONEY_SCALE,
      beforeGrantedCny: row.before_granted / MONEY_SCALE,
      afterGrantedCny: row.after_granted / MONEY_SCALE,
      reason: row.reason,
      createdAt: row.created_at,
    }));
  }

  /**
   * 必须在已开启的 SQLite `BEGIN IMMEDIATE` 事务内调用：
   * 统一执行首次邮箱奖励资格评估与原子发额（不通过时仍正常建号/绑定，仅首奖为 ¥0）：
   * 1. 门控 `emailBindBonusCny > 0` 与 `platformAvailable`（`cfg.enabled && globalAvailable() > 0`）；
   * 2. 传入原始邮箱时校验主流可信邮箱域名白名单，并剥离 `+tag` 别名计算去重 `email_hmac`；
   * 3. 按 `user_id`、`fingerprint_hmac`（L2）与 `email_hmac` 三重终身去重。
   */
  private grantEmailBindBonusInTransaction(input: {
    userId: string;
    email?: string;
    emailHmac?: string;
    secrets?: WebsiteSecrets;
    fingerprint?: string;
    fingerprintHmac?: string | null;
    antiAbuse?: WebsiteAntiAbuse;
    clientIp?: string;
    markNonAnonymous?: boolean;
    auditReason?: string;
    now?: Date;
  }): EmailBonusGrantResult {
    if (input.markNonAnonymous) {
      this.database.prepare('UPDATE "user" SET isAnonymous=0 WHERE id=?').run(input.userId);
    }
    const cfg = this.config();
    const bonusMicro = cfg.emailBindBonusCny > 0 ? money(cfg.emailBindBonusCny) : 0;
    if (bonusMicro <= 0) {
      return { grantedCny: 0, alreadyClaimed: false, decision: "disabled_or_zero" };
    }
    if (!cfg.enabled || this.globalAvailable() <= 0) {
      return { grantedCny: 0, alreadyClaimed: false, decision: "platform_unavailable" };
    }
    if (input.email !== undefined && !isTrustedBonusEmailDomain(input.email)) {
      return { grantedCny: 0, alreadyClaimed: false, decision: "untrusted_domain" };
    }
    const lookupHmacs = input.emailHmac
      ? [input.emailHmac]
      : (input.email && input.secrets ? emailBonusLookupHmacs(input.secrets, input.email) : []);
    const emailHmac = lookupHmacs[0];
    if (!emailHmac) {
      return { grantedCny: 0, alreadyClaimed: false, decision: "untrusted_domain" };
    }
    let fingerprintHmac = input.fingerprintHmac !== undefined
      ? input.fingerprintHmac
      : (input.secrets ? hmacFingerprint(input.secrets, input.fingerprint) : null);
    if (!fingerprintHmac) {
      const trialFpRow = this.database.prepare(
        "SELECT fingerprint_hmac FROM website_trial_grants WHERE user_id = ? AND fingerprint_hmac IS NOT NULL LIMIT 1",
      ).get(input.userId) as { fingerprint_hmac: string } | undefined;
      if (trialFpRow?.fingerprint_hmac) {
        fingerprintHmac = trialFpRow.fingerprint_hmac;
      }
    }

    const existingByUser = this.database.prepare(
      "SELECT 1 AS hit FROM website_email_bonus_claims WHERE user_id = ? LIMIT 1",
    ).get(input.userId) as { hit: number } | undefined;
    if (existingByUser) {
      return { grantedCny: 0, alreadyClaimed: true, decision: "already_claimed_user" };
    }
    // 兼顾新规范键（含 Gmail 点号/googlemail、Proton 三域折叠）与存量历史带点键，100% 向后兼容。
    for (const candidateHmac of lookupHmacs) {
      const existingByEmail = this.database.prepare(
        "SELECT 1 AS hit FROM website_email_bonus_claims WHERE email_hmac = ? LIMIT 1",
      ).get(candidateHmac) as { hit: number } | undefined;
      if (existingByEmail) {
        return { grantedCny: 0, alreadyClaimed: true, decision: "already_claimed_email" };
      }
    }
    if (fingerprintHmac) {
      const existingByFp = this.database.prepare(
        "SELECT 1 AS hit FROM website_email_bonus_claims WHERE fingerprint_hmac = ? AND fingerprint_hmac IS NOT NULL LIMIT 1",
      ).get(fingerprintHmac) as { hit: number } | undefined;
      if (existingByFp) {
        return { grantedCny: 0, alreadyClaimed: true, decision: "already_claimed_fingerprint" };
      }
    }
    if (input.antiAbuse) {
      const networkLimit = input.antiAbuse.checkEmailBonusNetworkLimit({
        clientIp: input.clientIp,
        config: cfg.antiAbuse,
        now: input.now,
      });
      if (networkLimit) {
        return { grantedCny: 0, alreadyClaimed: false, decision: networkLimit };
      }
    }
    const nowIso = (input.now ?? new Date()).toISOString();
    const inserted = this.database.prepare(
      "INSERT OR IGNORE INTO website_email_bonus_claims(email_hmac, user_id, granted_micro_cny, created_at, fingerprint_hmac) VALUES (?,?,?,?,?)",
    ).run(emailHmac, input.userId, bonusMicro, nowIso, fingerprintHmac);
    if (inserted.changes !== 1) {
      return { grantedCny: 0, alreadyClaimed: true, decision: "already_claimed_email" };
    }
    this.database.prepare("INSERT OR IGNORE INTO website_wallets(user_id, granted, charged) VALUES (?,0,0)").run(input.userId);
    const walletRow = this.database.prepare("SELECT granted FROM website_wallets WHERE user_id = ?").get(input.userId) as { granted: number };
    const beforeGranted = walletRow.granted;
    const afterGranted = beforeGranted + bonusMicro;
    this.database.prepare("UPDATE website_wallets SET granted = ? WHERE user_id = ?").run(afterGranted, input.userId);
    this.database.prepare(`
      INSERT OR IGNORE INTO website_wallet_adjustments(
        id, user_id, admin_user_id, delta_micro_cny, before_granted, after_granted, reason, created_at
      ) VALUES (?,?,?,?,?,?,?,?)
    `).run(
      `email-bind:${emailHmac}`,
      input.userId,
      "system:email_bind_bonus",
      bonusMicro,
      beforeGranted,
      afterGranted,
      input.auditReason ?? "首次绑定邮箱奖励",
      nowIso,
    );
    return { grantedCny: bonusMicro / MONEY_SCALE, alreadyClaimed: false, decision: "granted" };
  }

  /**
   * 邮箱绑定成功后的原子处理：在单一 BEGIN IMMEDIATE 事务内标记非匿名，
   * 并按可信域名、折叠 `+tag`/Gmail 点号/Proton 别名后的 email_hmac、user_id、L2 指纹与可选 IP/网段限额发放首次邮箱奖励。
   */
  grantEmailBindBonus(input: {
    userId: string;
    email?: string;
    emailHmac?: string;
    secrets?: WebsiteSecrets;
    fingerprint?: string;
    fingerprintHmac?: string | null;
    antiAbuse?: WebsiteAntiAbuse;
    clientIp?: string;
    markNonAnonymous?: boolean;
    auditReason?: string;
    now?: Date;
  }): EmailBonusGrantResult {
    const result = this.transaction(() => this.grantEmailBindBonusInTransaction(input));
    if (result.grantedCny > 0 && input.antiAbuse) {
      input.antiAbuse.recordEmailBonusNetworkGrant({
        clientIp: input.clientIp,
        config: this.config().antiAbuse,
        now: input.now,
      });
    }
    return result;
  }

  /**
   * 邮箱 OTP 登录/直注成功后的原子处理：在单一 BEGIN IMMEDIATE 事务内完成
   * website_accounts 校验/创建 + website_wallets 补齐 + 仅新号触发首次邮箱奖励。
   * - 仅当 `isNewAccount === true`（`!accounts.get(user.id)`）时评估并发放首奖，防止存量老邮箱/管理员重登误领；
   * - 被停用/正在注销账号触发 `accounts.ensure()` 抛出 `403 account_unavailable`，调用方须立即清除刚建 session。
   */
  provisionEmailAccount(input: {
    user: { id: string; email: string; emailVerified: boolean };
    secrets: WebsiteSecrets;
    fingerprint?: string;
    antiAbuse?: WebsiteAntiAbuse;
    clientIp?: string;
    now?: Date;
  }): EmailProvisionResult {
    const result = this.transaction(() => {
      const existingAccount = this.accounts.get(input.user.id);
      const isNewAccount = !existingAccount;
      const account = this.accounts.ensure(input.user);
      this.database.prepare("INSERT OR IGNORE INTO website_wallets(user_id, granted, charged) VALUES (?,0,0)").run(account.userId);
      this.database.prepare('UPDATE "user" SET isAnonymous=0 WHERE id=?').run(account.userId);

      if (!isNewAccount) {
        return {
          account,
          isNewAccount: false,
          grantedCny: 0,
          alreadyClaimed: false,
          bonusDecision: "disabled_or_zero" as const,
        };
      }

      const normalizedEmail = input.user.emailVerified && typeof input.user.email === "string"
        ? input.user.email.trim().toLowerCase()
        : "";
      if (!normalizedEmail) {
        return {
          account,
          isNewAccount: true,
          grantedCny: 0,
          alreadyClaimed: false,
          bonusDecision: "disabled_or_zero" as const,
        };
      }

      const bonus = this.grantEmailBindBonusInTransaction({
        userId: account.userId,
        email: normalizedEmail,
        secrets: input.secrets,
        fingerprint: input.fingerprint,
        antiAbuse: input.antiAbuse,
        clientIp: input.clientIp,
        auditReason: "首次邮箱注册奖励",
        now: input.now,
      });
      return {
        account,
        isNewAccount: true,
        grantedCny: bonus.grantedCny,
        alreadyClaimed: bonus.alreadyClaimed,
        bonusDecision: bonus.decision,
      };
    });
    if (result.grantedCny > 0 && input.antiAbuse) {
      input.antiAbuse.recordEmailBonusNetworkGrant({
        clientIp: input.clientIp,
        config: this.config().antiAbuse,
        now: input.now,
      });
    }
    return result;
  }

  view(userId: string) {
    const row = this.database.prepare("SELECT granted, charged FROM website_wallets WHERE user_id=?").get(userId) as { granted: number; charged: number } | undefined;
    const hold = this.sum("SELECT COALESCE(SUM(reserved),0) AS total FROM website_calls WHERE user_id=? AND source='platform' AND state!='settled'", userId);
    const unknown = this.sum("SELECT COUNT(*) AS total FROM website_calls WHERE user_id=? AND source='platform' AND state='unknown'", userId);
    const grantRow = this.database.prepare("SELECT decision, granted_micro_cny FROM website_trial_grants WHERE user_id=?").get(userId) as { decision: TrialGrantDecision; granted_micro_cny: number } | undefined;
    const deniedReason = grantRow && (row?.granted ?? 0) === 0 ? trialGrantDecisionReason(grantRow.decision) : undefined;
    const cfg = this.config();
    const platformAvailable = cfg.enabled && this.globalAvailable() > 0;
    return {
      grantedCny: (row?.granted ?? 0) / MONEY_SCALE,
      spentCny: (row?.charged ?? 0) / MONEY_SCALE,
      reservedCny: hold / MONEY_SCALE,
      availableCny: Math.max(0, (row?.granted ?? 0) - (row?.charged ?? 0) - hold) / MONEY_SCALE,
      reconciliationPending: unknown > 0,
      platformAvailable,
      ...(platformAvailable && cfg.emailBindBonusCny > 0 ? { emailBindBonusCny: cfg.emailBindBonusCny } : {}),
      ...(deniedReason && grantRow ? { trialGrant: { decision: grantRow.decision, reason: deniedReason } } : {}),
    };
  }
  globalSpentMicroCny(): number {
    return this.sum(`
      SELECT COALESCE(SUM(
        CASE
          WHEN state='settled' AND is_estimated=1 THEN COALESCE(supplier_confirmed, 0)
          WHEN state='settled' THEN COALESCE(supplier_confirmed, supplier_actual, actual)
          ELSE MAX(COALESCE(supplier_confirmed, supplier_actual, 0), reserved)
        END
      ),0) AS total
      FROM website_calls
      WHERE source='platform' AND is_test=0
    `);
  }
  globalEstimatedSettledMicroCny(): number {
    return this.sum("SELECT COALESCE(SUM(actual),0) AS total FROM website_calls WHERE source='platform' AND is_test=0 AND state='settled' AND is_estimated=1 AND supplier_confirmed IS NULL");
  }
  globalAvailable(): number {
    return Math.max(0, money(this.config().totalBudgetCny) - this.globalSpentMicroCny());
  }

  /**
   * 统一预算准入决策（在单一 SQLite 事务内原子执行校验 + 预留）：
   * 1. foreground_stream（聊天/解释）：严格模式执行「事前 T_max<256 零成本拦截 + max_tokens 物理封顶」；宽松模式余额 > 0 放行完整生成。
   * 2. foreground_batch（文档翻译）：永不压低 max_tokens；严格模式按单批完整预估校验，宽松模式仅放行当前余额 > 0 的这一批。
   * 3. background_auxiliary（弱标记/标题/摘要/脑云/记忆）：永不压低 max_tokens，且无论开关一律不允许超额，余额不足静默跳过。
   */
  planAdmission(input: {
    userId: string;
    source: Funding;
    model: string;
    category: QuotaCallCategory;
    inputCost: number;
    estimatedInputTokens: number;
    estimatedOutputCost: number;
    requestedMaxTokens?: number;
    price?: WebsitePrices;
    id?: string;
    requestRecord?: Record<string, unknown>;
  }): AdmissionPlan {
    const id = input.id ?? randomUUID();
    return this.transaction(() => {
      this.accounts.requireActive(input.userId);
      const isBillablePlatform = input.source === "platform" && !this.options.testRunId;
      let clampedMaxTokens: number | undefined;
      let allowPersonalOverrun = false;
      let reserveMicroCny = 0;

      if (isBillablePlatform) {
        const cfg = this.config();
        const globalAvail = this.globalAvailable();
        if (!cfg.enabled || globalAvail <= 0) {
          if (input.category === "background_auxiliary") {
            throw new ModelProviderHttpError("平台免费预算暂时不可用，已跳过后台辅助任务。", 402, "background_quota_skipped");
          }
          throw new ModelProviderHttpError("平台免费预算暂时不可用。已保存内容仍可阅读，可以配置个人 API Key 继续使用。", 402, "quota_exhausted");
        }
        const userAvail = money(this.view(input.userId).availableCny);
        const effectiveAvail = Math.min(userAvail, globalAvail);

        if (input.category === "background_auxiliary") {
          const required = input.inputCost + input.estimatedOutputCost;
          if (effectiveAvail <= 0 || effectiveAvail < required) {
            const message = globalAvail < required
              ? "平台免费预算暂时不足，已跳过后台辅助任务。"
              : "免费体验额度不足，已跳过后台辅助任务。";
            throw new ModelProviderHttpError(message, 402, "background_quota_skipped");
          }
          reserveMicroCny = input.inputCost;
        } else if (input.category === "foreground_batch") {
          if (!cfg.allowOverrunLastTask) {
            const required = input.inputCost + input.estimatedOutputCost;
            if (effectiveAvail <= 0 || effectiveAvail < required) {
              const message = globalAvail < required
                ? "平台免费预算暂时不足以继续翻译本批文档内容，请在设置中配置个人 API Key 后继续续译。"
                : "剩余免费体验额度不足以继续翻译本批文档内容，请在设置中配置个人 API Key 后继续续译。";
              throw new ModelProviderHttpError(message, 402, "quota_exhausted");
            }
            reserveMicroCny = input.inputCost;
          } else {
            if (userAvail <= 0) {
              throw new ModelProviderHttpError("免费体验额度已用完，请在账号与模型设置中配置个人 API Key 后继续续译。", 402, "quota_exhausted");
            }
            allowPersonalOverrun = true;
            reserveMicroCny = Math.min(input.inputCost, userAvail);
          }
        } else {
          // foreground_stream
          if (!cfg.allowOverrunLastTask) {
            const globalBottleneck = globalAvail <= input.inputCost
              || (Boolean(input.price) && maxAffordableOutputTokens(globalAvail - input.inputCost, input.price!, input.estimatedInputTokens) < MIN_MEANINGFUL_OUTPUT_TOKENS);
            const streamRejectMessage = globalBottleneck
              ? "平台免费预算暂时不足以完成本次回答。已保存内容仍可阅读，可以配置个人 API Key 继续使用。"
              : "剩余免费体验额度不足以完成本次回答，请在账号与模型设置中配置个人 API Key。";
            if (effectiveAvail <= 0 || input.inputCost >= effectiveAvail) {
              throw new ModelProviderHttpError(streamRejectMessage, 402, "quota_exhausted");
            }
            const remainingForOutput = effectiveAvail - input.inputCost;
            if (input.price) {
              const tMax = maxAffordableOutputTokens(remainingForOutput, input.price, input.estimatedInputTokens);
              if (tMax < MIN_MEANINGFUL_OUTPUT_TOKENS) {
                throw new ModelProviderHttpError(streamRejectMessage, 402, "quota_exhausted");
              }
              const defaultCap = input.requestedMaxTokens ?? resolveModelBudgetLimits({ model: input.model }).maxOutputTokens;
              if (tMax < defaultCap) clampedMaxTokens = tMax;
            }
            reserveMicroCny = input.inputCost;
          } else {
            if (userAvail <= 0) {
              throw new ModelProviderHttpError("免费体验额度已用完，请在账号与模型设置中配置个人 API Key。", 402, "quota_exhausted");
            }
            allowPersonalOverrun = true;
            reserveMicroCny = Math.min(input.inputCost, userAvail);
          }
        }
      }

      const initialGlobalHold = isBillablePlatform && allowPersonalOverrun && input.inputCost > reserveMicroCny
        ? input.inputCost
        : null;
      this.database.prepare("INSERT INTO website_calls(id,user_id,source,model,state,reserved,supplier_actual,created_at,is_test) VALUES (?,?,?,?,'started',?,?,?,?)")
        .run(id, input.userId, input.source, input.model, reserveMicroCny, initialGlobalHold, new Date().toISOString(), this.options.testRunId ? 1 : 0);
      if (input.requestRecord) {
        this.record({
          ...input.requestRecord,
          quotaCategory: input.category,
          ...(clampedMaxTokens !== undefined ? { budgetClampedMaxTokens: clampedMaxTokens } : {}),
          reservedCny: reserveMicroCny / MONEY_SCALE,
        });
      }
      return { id, category: input.category, clampedMaxTokens, allowPersonalOverrun };
    });
  }

  admit(userId: string, source: Funding, model: string, estimated: number, id: string = randomUUID(), requestRecord?: Record<string, unknown>): string {
    return this.transaction(() => {
      this.accounts.requireActive(userId);
      if (source === "platform" && !this.options.testRunId) {
        this.check(userId, estimated);
      }
      this.database.prepare("INSERT INTO website_calls(id,user_id,source,model,state,reserved,created_at,is_test) VALUES (?,?,?,?,'started',?,?,?)")
        .run(id, userId, source, model, source === "platform" && !this.options.testRunId ? estimated : 0, new Date().toISOString(), this.options.testRunId ? 1 : 0);
      if (requestRecord) this.record({ ...requestRecord, reservedCny: source === "platform" && !this.options.testRunId ? estimated / MONEY_SCALE : 0 });
      return id;
    });
  }

  /** 第三层流式实时兜底：严格模式下超额立即抛出 budget_stopped 切断流，宽松模式豁免个人钱包中途掐断但严格受全站预算保护。仅更新 website_calls.reserved / supplier_actual，不写中间态审计事件。 */
  reserve(id: string, estimate: number, allowPersonalOverrun = false): void {
    this.transaction(() => {
      const call = this.call(id);
      if (call.state !== "started" || call.source === "personal" || call.is_test) return;
      const currentGlobalHold = Math.max(call.supplier_actual ?? 0, call.reserved);
      if (estimate <= call.reserved && estimate <= currentGlobalHold) return;
      const globalDelta = Math.max(0, estimate - currentGlobalHold);
      const globalAvail = this.globalAvailable();
      if (!this.config().enabled || globalAvail <= 0 || globalDelta > globalAvail) {
        throw new ModelProviderHttpError("平台免费预算暂时不可用，已停止本次生成。", 402, "budget_stopped");
      }
      if (allowPersonalOverrun) {
        const userAvail = money(this.view(call.user_id).availableCny);
        const userDelta = Math.max(0, estimate - call.reserved);
        const nextReserved = call.reserved + Math.min(userDelta, userAvail);
        const nextGlobalHold = Math.max(currentGlobalHold, estimate, nextReserved);
        if (nextReserved > call.reserved || nextGlobalHold > (call.supplier_actual ?? 0)) {
          this.database.prepare("UPDATE website_calls SET reserved=?, supplier_actual=? WHERE id=? AND state='started'")
            .run(nextReserved, nextGlobalHold, id);
        }
        return;
      }
      const delta = estimate - call.reserved;
      const userAvail = money(this.view(call.user_id).availableCny);
      if (userAvail <= 0 || delta > userAvail) {
        throw new ModelProviderHttpError("免费体验额度已用完，已停止本次生成。", 402, "budget_stopped");
      }
      this.database.prepare("UPDATE website_calls SET reserved=? WHERE id=? AND state='started'").run(estimate, id);
    });
  }

  settle(id: string, actual?: number, record?: PhysicalRequestRecord, supplierActual?: number, options?: { estimated?: boolean }): void {
    this.transaction(() => this.settleInTransaction(id, actual, record, supplierActual, options));
    this.flushAudit();
  }
  private settleInTransaction(id: string, actual?: number, record?: PhysicalRequestRecord, supplierActual?: number, options?: { estimated?: boolean }): void {
      const call = this.call(id);
      if (call.state === "settled") return;
      if (actual === undefined) {
        this.database.prepare("UPDATE website_calls SET state='unknown' WHERE id=?").run(id);
        if (record) this.record({ ...this.metadata(id), ...record, reservedCny: call.reserved / MONEY_SCALE });
        return;
      }
      if (!Number.isSafeInteger(actual) || actual < 0) throw new Error("Invalid settlement");
      const isEstimated = options?.estimated === true ? 1 : 0;
      const effectiveSupplierActual = isEstimated ? null : (supplierActual ?? (record ? null : actual));
      const wallet = this.database.prepare("SELECT granted, charged FROM website_wallets WHERE user_id=?").get(call.user_id) as { granted: number; charged: number } | undefined;
      // Never make the user's free balance negative; actual provider overage remains in the site total.
      const others = this.sum("SELECT COALESCE(SUM(reserved),0) AS total FROM website_calls WHERE user_id=? AND id!=? AND source='platform' AND state!='settled'", call.user_id, id);
      const charged = call.source === "platform" && !call.is_test ? Math.min(actual, Math.max(0, (wallet?.granted ?? 0) - (wallet?.charged ?? 0) - others)) : 0;
      this.database.prepare("UPDATE website_calls SET state='settled',actual=?,supplier_actual=?,charged=?,is_estimated=?,settled_at=? WHERE id=?").run(actual, effectiveSupplierActual, charged, isEstimated, new Date().toISOString(), id);
      this.database.prepare("UPDATE website_wallets SET charged=charged+? WHERE user_id=?").run(charged, call.user_id);
      if (record) this.record({ ...this.metadata(id), ...record, userChargedCny: charged / MONEY_SCALE, reservedCny: 0,
        platformDifferenceCny: !isEstimated && call.source === "platform" && !call.is_test && supplierActual !== undefined ? (supplierActual - charged) / MONEY_SCALE : undefined,
        differenceBasis: isEstimated ? "estimated_settlement" : supplierActual === undefined ? "unknown" : "usage_estimate" });
  }
  rejectPhysical(userId: string, ownership: RequestOwnership, request: PhysicalRequestRecord): void {
    this.transaction(() => this.record({ ...request, ...ownership, userId, status: "local_rejected", reasonCode: request.reasonCode ?? "local_rejected", completedAt: new Date().toISOString(), amountBasis: "not_sent", reservedCny: 0 }));
    this.flushAudit();
  }
  startPhysical(userId: string, ownership: RequestOwnership, request: PhysicalRequestRecord, estimate: number, admission?: {
    category: QuotaCallCategory;
    estimatedInputTokens: number;
    estimatedOutputCost: number;
    requestedMaxTokens?: number;
  }): AdmissionPlan {
    if (ownership.price) this.database.prepare("INSERT OR IGNORE INTO website_price_versions VALUES (?,?)").run(ownership.price.id, JSON.stringify(ownership.price));
    if (ownership.supplierPrice) this.database.prepare("INSERT OR IGNORE INTO website_price_versions VALUES (?,?)").run(ownership.supplierPrice.id, JSON.stringify(ownership.supplierPrice));
    const requestRecord = {
      ...request,
      ...ownership,
      userId,
      amountBasis: ownership.fundingSource === "subscription" ? "subscription" : ownership.price ? "usage_price" : "unknown_price",
    };
    try {
      const plan = admission
        ? this.planAdmission({
            userId,
            source: ownership.fundingSource === "platform" ? "platform" : "personal",
            model: request.requestedModel,
            category: admission.category,
            inputCost: estimate,
            estimatedInputTokens: admission.estimatedInputTokens,
            estimatedOutputCost: admission.estimatedOutputCost,
            requestedMaxTokens: admission.requestedMaxTokens,
            price: ownership.price?.prices,
            id: request.physicalRequestId,
            requestRecord,
          })
        : {
            id: this.admit(userId, ownership.fundingSource === "platform" ? "platform" : "personal", request.requestedModel, estimate, request.physicalRequestId, requestRecord),
            category: "foreground_stream" as const,
            allowPersonalOverrun: false,
          };
      this.flushAudit();
      return plan;
    } catch (error) {
      const reasonCode = error instanceof ModelProviderHttpError
        ? (error.code ?? `local_http_${error.status}`)
        : error instanceof WebsiteError
          ? error.code
          : "local_rejected";
      const reasonDetail = (error instanceof ModelProviderHttpError || error instanceof WebsiteError)
        ? sanitizeSensitiveText(error.message, 120)
        : undefined;
      this.transaction(() => {
        this.record({ ...requestRecord, status: "local_rejected", reasonCode, ...(reasonDetail ? { reasonDetail } : {}), completedAt: new Date().toISOString(), amountBasis: "not_sent", reservedCny: 0 });
      });
      this.flushAudit();
      throw error;
    }
  }
  updatePhysical(request: PhysicalRequestRecord, amount?: UsageAmount, supplierAmount?: UsageAmount, estimatedBudgetStopCost?: number): void {
    const existing = this.metadata(request.physicalRequestId);
    if (!existing) return;
    const terminal = request.status !== "started" || request.usageFinal;
    if (!terminal) return; // Streaming estimates reserve funds; audit only durable lifecycle/usage transitions.
    const record = { ...existing, ...request, ...(amount ? { userSettlementAmount: amount } : {}), ...(supplierAmount ? { supplierUsageAmount: supplierAmount } : {}) };
    if (request.status === "local_rejected") {
      this.transaction(() => this.record(record));
      this.flushAudit();
      return;
    }
    if (terminal) {
      // 第三层流式兜底主动掐断：按触顶实耗或保守估算直接封顶结算（余额归零），不再标记为 unknown 挂账。
      if (request.status === "budget_stopped") {
        const call = this.call(request.physicalRequestId);
        const isEstimated = !amount && existing.fundingSource === "platform";
        const cappedActual = amount?.microCny ?? Math.max(call.reserved, Math.round(estimatedBudgetStopCost ?? 0));
        const supplierCapped = isEstimated ? undefined : (supplierAmount?.microCny ?? cappedActual);
        const userSettlementAmount = amount ?? (existing.fundingSource === "platform" ? amountFromMicroCny(cappedActual, true) : undefined);
        if (call.state === "settled") {
          this.transaction(() => {
            this.record({ ...this.metadata(request.physicalRequestId), ...request, ...(userSettlementAmount ? { userSettlementAmount } : {}), budgetStopped: true });
          });
        } else {
          this.settle(
            request.physicalRequestId,
            existing.fundingSource === "platform" ? cappedActual : 0,
            { ...record, status: "budget_stopped", budgetStopped: true, ...(userSettlementAmount ? { userSettlementAmount } : {}), ...(isEstimated ? { amountBasis: "estimated_settlement" } : {}) },
            supplierCapped,
            { estimated: isEstimated },
          );
        }
        this.flushAudit();
        return;
      }
      if (request.status === "aborted_estimated") {
        const call = this.call(request.physicalRequestId);
        const isEstimated = !amount && existing.fundingSource === "platform";
        const estActual = amount?.microCny ?? (existing.fundingSource === "platform" ? Math.max(call.reserved, Math.round(estimatedBudgetStopCost ?? 0)) : 0);
        const userSettlementAmount = amount ?? (existing.fundingSource === "platform" ? amountFromMicroCny(estActual, true) : undefined);
        if (call.state === "settled") {
          this.transaction(() => {
            this.record({ ...this.metadata(request.physicalRequestId), ...request, ...(userSettlementAmount ? { userSettlementAmount } : {}) });
          });
        } else {
          this.settle(
            request.physicalRequestId,
            estActual,
            { ...record, status: "aborted_estimated", ...(userSettlementAmount ? { userSettlementAmount } : {}), ...(isEstimated ? { amountBasis: "estimated_settlement" } : {}) },
            amount ? supplierAmount?.microCny : undefined,
            { estimated: isEstimated },
          );
        }
        this.flushAudit();
        return;
      }
      // The immutable settlement is written together with its outbox event.
      const actual = request.status === "rejected" ? 0 : amount?.microCny ?? (existing.fundingSource !== "platform" ? 0 : undefined);
      if (this.call(request.physicalRequestId).state === "settled") {
        this.transaction(() => this.record({ ...this.metadata(request.physicalRequestId), ...request }));
      } else {
        this.settle(request.physicalRequestId, actual, record, request.status === "rejected" ? 0 : supplierAmount?.microCny);
      }
    } else {
      this.transaction(() => this.record(record));
    }
    this.flushAudit();
  }
  reservePhysical(request: PhysicalRequestRecord, estimate: number, allowPersonalOverrun = false): void {
    this.reserve(request.physicalRequestId, estimate, allowPersonalOverrun);
  }
  private metadata(id: string): any {
    const row = this.database.prepare("SELECT payload FROM website_physical_requests WHERE id=?").get(id) as { payload: string } | undefined;
    return row ? JSON.parse(row.payload) : undefined;
  }
  private backfillPhysicalRequestColumns(): void {
    const unindexed = this.database.prepare(
      "SELECT id, payload FROM website_physical_requests WHERE created_at IS NULL AND status IS NULL",
    ).all() as Array<{ id: string; payload: string }>;
    if (unindexed.length === 0) return;
    this.transaction(() => {
      const update = this.database.prepare(`
        UPDATE website_physical_requests SET
          instance_id=?, user_id=?, task_id=?, model=?, test_run_id=?,
          created_at=?, completed_at=?, first_byte_at=?, status=?, reason_code=?, purpose=?, funding_source=?, record_kind=?,
          input_tokens=?, cache_hit_tokens=?, cache_write_tokens=?, output_tokens=?, supplier_micro_cny=?, user_charged_micro_cny=?
        WHERE id=?
      `);
      for (const row of unindexed) {
        const parsed = JSON.parse(row.payload) as Record<string, any>;
        const idx = extractIndexedUsageColumns(parsed);
        update.run(
          typeof parsed.instanceId === "string" ? parsed.instanceId : null,
          typeof parsed.userId === "string" ? parsed.userId : null,
          typeof parsed.workflowRunId === "string" ? parsed.workflowRunId : null,
          typeof parsed.requestedModel === "string" ? parsed.requestedModel : null,
          typeof parsed.testRunId === "string" ? parsed.testRunId : null,
          idx.createdAt, idx.completedAt, idx.firstByteAt, idx.status, idx.reasonCode, idx.purpose, idx.fundingSource, idx.recordKind,
          idx.inputTokens, idx.cacheHitTokens, idx.cacheWriteTokens, idx.outputTokens, idx.supplierMicroCny, idx.userChargedMicroCny,
          row.id,
        );
      }
    });
  }
  private record(record: any): void {
    const merged = {
      instanceId: this.instanceId,
      environment: this.options.environment ?? process.env.NODE_ENV ?? "development",
      testRunId: this.options.testRunId,
      ...record,
      revision: (this.metadata(record.physicalRequestId)?.revision ?? 0) + 1,
    };
    const payload = JSON.stringify(merged);
    const idx = extractIndexedUsageColumns(merged);
    this.database.prepare(`
      INSERT INTO website_physical_requests(
        id, payload, instance_id, user_id, task_id, model, test_run_id,
        created_at, completed_at, first_byte_at, status, reason_code, purpose, funding_source, record_kind,
        input_tokens, cache_hit_tokens, cache_write_tokens, output_tokens, supplier_micro_cny, user_charged_micro_cny
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET
        payload=excluded.payload,
        instance_id=excluded.instance_id,
        user_id=excluded.user_id,
        task_id=excluded.task_id,
        model=excluded.model,
        test_run_id=excluded.test_run_id,
        created_at=excluded.created_at,
        completed_at=excluded.completed_at,
        first_byte_at=excluded.first_byte_at,
        status=excluded.status,
        reason_code=excluded.reason_code,
        purpose=excluded.purpose,
        funding_source=excluded.funding_source,
        record_kind=excluded.record_kind,
        input_tokens=excluded.input_tokens,
        cache_hit_tokens=excluded.cache_hit_tokens,
        cache_write_tokens=excluded.cache_write_tokens,
        output_tokens=excluded.output_tokens,
        supplier_micro_cny=excluded.supplier_micro_cny,
        user_charged_micro_cny=excluded.user_charged_micro_cny
    `).run(
      record.physicalRequestId,
      payload,
      typeof merged.instanceId === "string" ? merged.instanceId : null,
      typeof merged.userId === "string" ? merged.userId : null,
      typeof merged.workflowRunId === "string" ? merged.workflowRunId : null,
      typeof merged.requestedModel === "string" ? merged.requestedModel : null,
      typeof merged.testRunId === "string" ? merged.testRunId : null,
      idx.createdAt, idx.completedAt, idx.firstByteAt, idx.status, idx.reasonCode, idx.purpose, idx.fundingSource, idx.recordKind,
      idx.inputTokens, idx.cacheHitTokens, idx.cacheWriteTokens, idx.outputTokens, idx.supplierMicroCny, idx.userChargedMicroCny,
    );
    this.database.prepare("INSERT INTO website_usage_outbox(id,request_id,payload) VALUES (?,?,?)").run(randomUUID(), record.physicalRequestId, payload);
  }
  /** Parser/infrastructure records share the outbox but do not invent token-priced wallet charges. */
  recordServiceOperation(record: Record<string, unknown>): void {
    this.transaction(() => this.record(record)); this.flushAudit();
  }

  /**
   * 线上官方 MinerU API 解析独立准入门禁（与平台聊天余额完全解耦，绝不误杀自带个人 Key 但聊天余额为 ¥0 的用户）：
   * - 按账号身份区分近 24h 解析次数上限（访客默认 3 次 / 已绑邮箱默认 15 次）+ 全站近 24h 上限（默认 200 次）；
   * - 支持环境变量 CLEW_MINERU_ENABLED / CLEW_MINERU_GUEST_DAILY_LIMIT / CLEW_MINERU_EMAIL_DAILY_LIMIT / CLEW_MINERU_GLOBAL_DAILY_LIMIT 覆盖（0 表示不限）；
   * - 同一 BEGIN IMMEDIATE 事务内原子校验并落库 started 记录，彻底杜绝并发抢跑。
   */
  admitParserOperation(
    userId: string,
    providerId: string | undefined,
    record: Record<string, unknown>,
    now: Date = new Date(),
  ): { allowed: true } | { allowed: false; code: "parser_disabled" | "parser_guest_quota" | "parser_user_quota" | "parser_global_quota"; message: string; retryable: boolean } {
    const shouldGate = providerId === "mineru-api" && !this.options.testRunId;
    if (!shouldGate) {
      this.recordServiceOperation(record);
      return { allowed: true };
    }
    const enabledRaw = process.env.CLEW_MINERU_ENABLED?.trim().toLowerCase();
    if (enabledRaw === "0" || enabledRaw === "false" || enabledRaw === "off") {
      return {
        allowed: false,
        code: "parser_disabled",
        message: "线上文档解析服务已暂时关闭，请稍后再试。",
        retryable: true,
      };
    }
    const parseNonNegInt = (raw: string | undefined, fallback: number): number => {
      if (!raw?.trim()) return fallback;
      const n = Number.parseInt(raw.trim(), 10);
      return Number.isFinite(n) && n >= 0 ? n : fallback;
    };
    const guestLimit = parseNonNegInt(process.env.CLEW_MINERU_GUEST_DAILY_LIMIT, 3);
    const emailLimit = parseNonNegInt(process.env.CLEW_MINERU_EMAIL_DAILY_LIMIT, 15);
    const globalLimit = parseNonNegInt(process.env.CLEW_MINERU_GLOBAL_DAILY_LIMIT, 200);

    const windowStartIso = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
    const outcome = this.transaction((): { allowed: true } | { allowed: false; code: "parser_guest_quota" | "parser_user_quota" | "parser_global_quota"; message: string; retryable: boolean } => {
      this.accounts.requireActive(userId);
      let isEmailVerified = false;
      try {
        const uRow = this.database.prepare('SELECT COALESCE(emailVerified, 0) AS verified FROM "user" WHERE id = ? LIMIT 1').get(userId) as { verified?: number } | undefined;
        isEmailVerified = Boolean(uRow?.verified);
      } catch {
        isEmailVerified = false;
      }
      const userLimit = isEmailVerified ? emailLimit : guestLimit;
      if (userLimit > 0) {
        const userRow = this.database.prepare(`
          SELECT COUNT(*) AS cnt
          FROM website_physical_requests
          WHERE user_id = ?
            AND created_at >= ?
            AND funding_source = 'infrastructure'
            AND test_run_id IS NULL
            AND record_kind = 'parser_operation'
            AND model = 'mineru-api'
            AND status IN ('started', 'completed', 'unknown')
        `).get(userId, windowStartIso) as { cnt: number };
        if ((userRow?.cnt ?? 0) >= userLimit) {
          return isEmailVerified
            ? {
                allowed: false,
                code: "parser_user_quota",
                message: `今日文档解析次数已达上限（每 24 小时 ${userLimit} 份），请明日再试。`,
                retryable: false,
              }
            : {
                allowed: false,
                code: "parser_guest_quota",
                message: `访客每 24 小时最多可解析 ${userLimit} 份文档，绑定邮箱后可提升至 ${emailLimit} 份，或明日再试。`,
                retryable: false,
              };
        }
      }
      if (globalLimit > 0) {
        const globalRow = this.database.prepare(`
          SELECT COUNT(*) AS cnt
          FROM website_physical_requests
          WHERE funding_source = 'infrastructure'
            AND test_run_id IS NULL
            AND record_kind = 'parser_operation'
            AND created_at >= ?
            AND model = 'mineru-api'
            AND status IN ('started', 'completed', 'unknown')
        `).get(windowStartIso) as { cnt: number };
        if ((globalRow?.cnt ?? 0) >= globalLimit) {
          return {
            allowed: false,
            code: "parser_global_quota",
            message: "今日全站文档解析服务配额已达上限，请稍后再试。",
            retryable: true,
          };
        }
      }
      this.record(record);
      return { allowed: true };
    });
    if (outcome.allowed) this.flushAudit();
    return outcome;
  }
  flushAudit(): boolean {
    if (!this.audit) return false;
    try {
      const deleteOutbox = this.database.prepare("DELETE FROM website_usage_outbox WHERE id=?");
      for (const row of this.database.prepare("SELECT id,request_id,payload FROM website_usage_outbox WHERE collected_at IS NULL ORDER BY rowid").all() as { id: string; request_id: string; payload: string }[]) {
        this.audit.collect(row);
        deleteOutbox.run(row.id);
      }
      return true;
    } catch { return false; } // The original event stays durable for the next attempt.
  }
  requests(filters: UsageAuditFilters = {}): unknown[] {
    if (this.audit) { this.flushAudit(); return this.audit.list(filters); }
    const { whereSql, params } = buildUsageWhereClause(filters, "id");
    return (this.database.prepare(`SELECT payload FROM website_physical_requests ${whereSql} ORDER BY rowid DESC`).all(...params) as { payload: string }[])
      .map(row => JSON.parse(row.payload));
  }
  requestsByRefs(userId: string, refs: { workflowRunIds: readonly string[]; physicalRequestIds: readonly string[] }): unknown[] {
    if (this.audit) {
      this.flushAudit();
      return this.audit.listByRefs(userId, refs.workflowRunIds, refs.physicalRequestIds);
    }
    const runIds = [...new Set(refs.workflowRunIds.filter((id) => typeof id === "string" && id.length > 0))];
    const reqIds = [...new Set(refs.physicalRequestIds.filter((id) => typeof id === "string" && id.length > 0))];
    if (!userId || (runIds.length === 0 && reqIds.length === 0)) return [];
    const byId = new Map<string, { rowId: number; parsed: Record<string, unknown> }>();
    const collect = (rows: Array<{ row_id: number; id: string; payload: string }>) => {
      for (const row of rows) {
        const parsed = JSON.parse(row.payload) as Record<string, unknown>;
        if (parsed.userId === userId) {
          byId.set(row.id, { rowId: row.row_id, parsed });
        }
      }
    };
    for (let start = 0; start < reqIds.length; start += 500) {
      const chunk = reqIds.slice(start, start + 500);
      const placeholders = chunk.map(() => "?").join(", ");
      collect(this.database.prepare(
        `SELECT rowid AS row_id, id, payload FROM website_physical_requests WHERE user_id = ? AND id IN (${placeholders})`,
      ).all(userId, ...chunk) as Array<{ row_id: number; id: string; payload: string }>);
    }
    for (let start = 0; start < runIds.length; start += 500) {
      const chunk = runIds.slice(start, start + 500);
      const placeholders = chunk.map(() => "?").join(", ");
      collect(this.database.prepare(
        `SELECT rowid AS row_id, id, payload FROM website_physical_requests WHERE user_id = ? AND task_id IN (${placeholders})`,
      ).all(userId, ...chunk) as Array<{ row_id: number; id: string; payload: string }>);
    }
    return [...byId.values()].sort((a, b) => b.rowId - a.rowId).map((entry) => entry.parsed);
  }
  requestsPage(
    filters: UsageAuditFilters = {},
    options: { limit?: number; cursor?: string; page?: number } = {},
  ): {
    requests: unknown[];
    total: number;
    nextCursor: string | null;
    hasMore: boolean;
    page: number;
    pageSize: number;
    totalPages: number;
    summary: UsagePageSummary;
  } {
    const limit = options.limit ?? 100;
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
      throw new WebsiteError(400, "invalid_request", "limit 必须在 1 到 500 之间。");
    }
    let cursorRowId: number | undefined;
    if (options.cursor !== undefined) {
      try {
        const parsed = JSON.parse(Buffer.from(options.cursor, "base64url").toString("utf8")) as { v?: unknown; rowid?: unknown };
        if (parsed.v !== 1 || typeof parsed.rowid !== "number" || !Number.isSafeInteger(parsed.rowid) || parsed.rowid <= 0) {
          throw new Error();
        }
        cursorRowId = parsed.rowid;
      } catch {
        throw new WebsiteError(400, "invalid_request", "分页游标无效。");
      }
    }
    const encodeUsageCursor = (rowId: number | null) =>
      rowId !== null ? Buffer.from(JSON.stringify({ v: 1, rowid: rowId }), "utf8").toString("base64url") : null;

    if (this.audit) {
      this.flushAudit();
      const page = this.audit.listPage(filters, { limit, cursorRowId, page: options.page });
      const summary = this.audit.summarizeFiltered(filters);
      return {
        requests: page.items,
        total: page.total,
        nextCursor: encodeUsageCursor(page.lastRowId),
        hasMore: page.hasMore,
        page: page.page,
        pageSize: page.pageSize,
        totalPages: page.totalPages,
        summary,
      };
    }

    const { whereSql, params, clauses } = buildUsageWhereClause(filters, "id");
    const sumRow = this.database.prepare(`
      SELECT
        COUNT(*) AS total_requests,
        COALESCE(SUM(CASE WHEN status IN ('completed', 'budget_stopped', 'aborted_estimated') THEN 1 ELSE 0 END), 0) AS completed_requests,
        COALESCE(SUM(COALESCE(supplier_micro_cny, 0)), 0) AS supplier_micro,
        COALESCE(SUM(COALESCE(user_charged_micro_cny, 0)), 0) AS user_micro,
        COALESCE(SUM(CASE WHEN funding_source = 'platform' AND test_run_id IS NULL AND supplier_micro_cny IS NOT NULL THEN supplier_micro_cny - COALESCE(user_charged_micro_cny, 0) ELSE 0 END), 0) AS diff_micro,
        COALESCE(SUM(COALESCE(input_tokens, 0)), 0) AS input_tokens,
        COALESCE(SUM(COALESCE(cache_hit_tokens, 0)), 0) AS cache_hit_tokens,
        COALESCE(SUM(COALESCE(output_tokens, 0)), 0) AS output_tokens,
        COALESCE(SUM(CASE WHEN status = 'unknown' THEN 1 ELSE 0 END), 0) AS unknown_count
      FROM website_physical_requests ${whereSql}
    `).get(...params) as {
      total_requests: number;
      completed_requests: number;
      supplier_micro: number;
      user_micro: number;
      diff_micro: number;
      input_tokens: number;
      cache_hit_tokens: number;
      output_tokens: number;
      unknown_count: number;
    };
    const total = sumRow?.total_requests ?? 0;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const summary: UsagePageSummary = {
      requests: total,
      completedRequests: sumRow?.completed_requests ?? 0,
      supplierSpendCny: Math.round(sumRow?.supplier_micro ?? 0) / MONEY_SCALE,
      userChargedCny: Math.round(sumRow?.user_micro ?? 0) / MONEY_SCALE,
      platformDifferenceCny: Math.round(sumRow?.diff_micro ?? 0) / MONEY_SCALE,
      inputTokens: sumRow?.input_tokens ?? 0,
      cacheHitTokens: sumRow?.cache_hit_tokens ?? 0,
      outputTokens: sumRow?.output_tokens ?? 0,
      pendingCount: sumRow?.unknown_count ?? 0,
    };

    if (options.page !== undefined && cursorRowId === undefined) {
      const page = Math.min(Math.max(1, options.page), totalPages);
      const offset = (page - 1) * limit;
      const rows = this.database.prepare(
        `SELECT rowid AS row_id, payload FROM website_physical_requests ${whereSql} ORDER BY rowid DESC LIMIT ? OFFSET ?`,
      ).all(...params, limit, offset) as Array<{ row_id: number; payload: string }>;
      const hasMore = page < totalPages;
      return {
        requests: rows.map((row) => JSON.parse(row.payload)),
        total,
        nextCursor: encodeUsageCursor(hasMore ? (rows.at(-1)?.row_id ?? null) : null),
        hasMore,
        page,
        pageSize: limit,
        totalPages,
        summary,
      };
    }

    const pageWhere = [...clauses];
    const pageParams = [...params];
    if (cursorRowId !== undefined) {
      pageWhere.push("rowid < ?");
      pageParams.push(cursorRowId);
    }
    const pageSql = pageWhere.length ? `WHERE ${pageWhere.join(" AND ")}` : "";
    const rows = this.database.prepare(`SELECT rowid AS row_id, payload FROM website_physical_requests ${pageSql} ORDER BY rowid DESC LIMIT ?`)
      .all(...pageParams, limit + 1) as Array<{ row_id: number; payload: string }>;
    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const lastRowId = hasMore ? (pageRows.at(-1)?.row_id ?? null) : null;
    return {
      requests: pageRows.map((row) => JSON.parse(row.payload)),
      total,
      nextCursor: encodeUsageCursor(lastRowId),
      hasMore,
      page: 1,
      pageSize: limit,
      totalPages,
      summary,
    };
  }
  requestsGroupedByTask(
    filters: UsageAuditFilters = {},
    options: { page?: number; pageSize?: number } = {},
  ): { groups: UsageTaskGroupRow[]; total: number; page: number; pageSize: number; totalPages: number; summary: UsagePageSummary } {
    const page = options.page ?? 1;
    const pageSize = Math.min(100, Math.max(1, options.pageSize ?? 30));
    if (this.audit) {
      this.flushAudit();
      const grouped = this.audit.listGroupedByTask(filters, { page, pageSize });
      const summary = this.audit.summarizeFiltered(filters);
      return { ...grouped, summary };
    }
    // Fallback when running without external usage-audit DB.
    const { whereSql, params, clauses } = buildUsageWhereClause(filters, "id");
    const countRow = this.database.prepare(
      `SELECT COUNT(DISTINCT COALESCE(NULLIF(task_id, ''), id)) AS n FROM website_physical_requests ${whereSql}`,
    ).get(...params) as { n: number };
    const total = countRow?.n ?? 0;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const safePage = Math.min(Math.max(1, page), totalPages);
    const offset = (safePage - 1) * pageSize;
    const groupRows = this.database.prepare(`
      SELECT
        COALESCE(NULLIF(task_id, ''), id) AS group_key,
        MAX(task_id) AS task_id,
        MAX(user_id) AS user_id,
        MIN(created_at) AS first_created_at,
        MAX(created_at) AS last_created_at,
        COUNT(*) AS request_count,
        COALESCE(SUM(CASE WHEN status IN ('completed', 'budget_stopped', 'aborted_estimated') THEN 1 ELSE 0 END), 0) AS completed_count,
        COALESCE(SUM(CASE WHEN status IN ('failed', 'rejected', 'unknown') THEN 1 ELSE 0 END), 0) AS failed_count,
        COALESCE(SUM(COALESCE(input_tokens, 0)), 0) AS input_tokens,
        COALESCE(SUM(COALESCE(cache_hit_tokens, 0)), 0) AS cache_hit_tokens,
        COALESCE(SUM(COALESCE(output_tokens, 0)), 0) AS output_tokens,
        COALESCE(SUM(COALESCE(supplier_micro_cny, 0)), 0) AS supplier_micro,
        COALESCE(SUM(COALESCE(user_charged_micro_cny, 0)), 0) AS user_micro,
        MAX(rowid) AS latest_rowid
      FROM website_physical_requests ${whereSql}
      GROUP BY group_key
      ORDER BY latest_rowid DESC
      LIMIT ? OFFSET ?
    `).all(...params, pageSize, offset) as Array<{
      group_key: string; task_id: string | null; user_id: string; first_created_at: string | null; last_created_at: string | null;
      request_count: number; completed_count: number; failed_count: number;
      input_tokens: number; cache_hit_tokens: number; output_tokens: number; supplier_micro: number; user_micro: number;
    }>;
    const detailsByKey = new Map<string, Array<Record<string, any>>>();
    if (groupRows.length > 0) {
      const taskGroupIds = [...new Set(groupRows.map((g) => g.task_id).filter((id): id is string => Boolean(id)))];
      const standaloneReqIds = [...new Set(groupRows.filter((g) => !g.task_id).map((g) => g.group_key))];
      const keyMatchers: string[] = [];
      const detailParams: Array<string | number> = [];
      if (taskGroupIds.length > 0) {
        keyMatchers.push(`task_id IN (${taskGroupIds.map(() => "?").join(", ")})`);
        detailParams.push(...taskGroupIds);
      }
      if (standaloneReqIds.length > 0) {
        keyMatchers.push(`((task_id IS NULL OR task_id = '') AND id IN (${standaloneReqIds.map(() => "?").join(", ")}))`);
        detailParams.push(...standaloneReqIds);
      }
      const detailClauses = [`(${keyMatchers.join(" OR ")})`, ...clauses];
      detailParams.push(...params);
      const detailRows = this.database.prepare(`
        SELECT COALESCE(NULLIF(task_id, ''), id) AS group_key, payload
        FROM website_physical_requests
        WHERE ${detailClauses.join(" AND ")}
        ORDER BY rowid DESC
      `).all(...detailParams) as Array<{ group_key: string; payload: string }>;
      for (const d of detailRows) {
        let arr = detailsByKey.get(d.group_key);
        if (!arr) { arr = []; detailsByKey.set(d.group_key, arr); }
        arr.push(JSON.parse(d.payload) as Record<string, any>);
      }
    }
    const groups: UsageTaskGroupRow[] = groupRows.map((g) => {
      const reqs = detailsByKey.get(g.group_key) ?? [];
      const statuses = [...new Set(reqs.map((r) => String(r.status || "unknown")))];
      return {
        groupKey: g.group_key,
        taskId: g.task_id || null,
        userId: g.user_id,
        startedAt: g.first_created_at ?? "",
        lastCreatedAt: g.last_created_at ?? "",
        requestCount: g.request_count,
        completedCount: g.completed_count,
        failedCount: g.failed_count,
        purposes: [...new Set(reqs.map((r) => String(r.purpose || r.recordKind || "unknown")))],
        models: [...new Set(reqs.map((r) => String(r.returnedModel || r.requestedModel || "unknown")))],
        fundingSources: [...new Set(reqs.map((r) => String(r.fundingSource || "unknown")))],
        statuses,
        totalInputTokens: g.input_tokens,
        totalCacheHitTokens: g.cache_hit_tokens,
        totalOutputTokens: g.output_tokens,
        totalSpendCny: Math.round(g.supplier_micro) / MONEY_SCALE,
        totalUserChargedCny: Math.round(g.user_micro) / MONEY_SCALE,
        hasAnomalyStatus: g.failed_count > 0 || statuses.some((s) => s !== "completed"),
        requests: reqs,
      };
    });
    const summary = this.requestsPage(filters, { limit: 1 }).summary;
    return { groups, total, page: safePage, pageSize, totalPages, summary };
  }
  findUserIdsByTaskOrRequest(q: string, limit = 100): string[] {
    if (this.audit) {
      this.flushAudit();
      return this.audit.findUserIdsByTaskOrRequest(q, limit);
    }
    const clean = q.trim().toLowerCase();
    if (!clean || clean.length < 3) return [];
    const rows = this.database.prepare(
      "SELECT DISTINCT user_id FROM website_physical_requests WHERE INSTR(LOWER(id), ?) > 0 OR INSTR(LOWER(COALESCE(task_id, '')), ?) > 0 LIMIT ?",
    ).all(clean, clean, limit) as Array<{ user_id: string }>;
    return rows.map((r) => r.user_id).filter(Boolean);
  }
  findTaskIdsByRequestId(q: string, limit = 100): string[] {
    if (this.audit) {
      this.flushAudit();
      return this.audit.findTaskIdsByRequestId(q, limit);
    }
    const clean = q.trim().toLowerCase();
    if (!clean || clean.length < 3) return [];
    const rows = this.database.prepare(
      "SELECT DISTINCT task_id FROM website_physical_requests WHERE task_id IS NOT NULL AND task_id != '' AND INSTR(LOWER(id), ?) > 0 LIMIT ?",
    ).all(clean, limit) as Array<{ task_id: string }>;
    return rows.map((r) => r.task_id).filter(Boolean);
  }
  searchRequests(q: string, limit = 8, resolvedUserIds: string[] = []) {
    if (this.audit) {
      this.flushAudit();
      return this.audit.searchRequests(q, limit, resolvedUserIds);
    }
    const clean = q.trim().toLowerCase();
    if (!clean) return [];
    const subClauses = [
      "INSTR(LOWER(id), ?) > 0",
      "INSTR(LOWER(COALESCE(task_id, '')), ?) > 0",
      "INSTR(LOWER(COALESCE(model, '')), ?) > 0",
      "INSTR(LOWER(COALESCE(user_id, '')), ?) > 0",
    ];
    const params: Array<string | number> = [clean, clean, clean, clean];
    if (resolvedUserIds.length > 0) {
      const capped = resolvedUserIds.slice(0, 100);
      subClauses.push(`user_id IN (${capped.map(() => "?").join(", ")})`);
      params.push(...capped);
    }
    params.push(limit);
    const rows = this.database.prepare(`
      SELECT id AS request_id, user_id, task_id, model, purpose, funding_source, status, user_charged_micro_cny, created_at
      FROM website_physical_requests
      WHERE ${subClauses.join(" OR ")}
      ORDER BY rowid DESC LIMIT ?
    `).all(...params) as Array<{
      request_id: string; user_id: string; task_id: string | null; model: string;
      purpose: string | null; funding_source: string | null; status: string | null; user_charged_micro_cny: number | null; created_at: string | null;
    }>;
    return rows.map((r) => ({
      physicalRequestId: r.request_id,
      userId: r.user_id,
      taskId: r.task_id,
      model: r.model,
      purpose: r.purpose,
      fundingSource: r.funding_source,
      status: r.status ?? "unknown",
      userChargedCny: Math.round(r.user_charged_micro_cny ?? 0) / MONEY_SCALE,
      createdAt: r.created_at,
      matchedBy: r.request_id.toLowerCase().includes(clean)
        ? "requestId"
        : (r.task_id ?? "").toLowerCase().includes(clean)
          ? "taskId"
          : (r.model ?? "").toLowerCase().includes(clean)
            ? "model"
            : "userId",
    }));
  }
  userUsageSummary(userId: string) {
    if (this.audit) {
      this.flushAudit();
      return this.audit.userUsageSummary(userId);
    }
    const totals = this.database.prepare(`
      SELECT
        COUNT(*) AS total_requests,
        COALESCE(SUM(CASE WHEN status IN ('completed', 'budget_stopped', 'aborted_estimated') THEN 1 ELSE 0 END), 0) AS completed_requests,
        COALESCE(SUM(CASE WHEN status IN ('failed', 'rejected', 'unknown') THEN 1 ELSE 0 END), 0) AS failed_requests,
        COALESCE(SUM(CASE WHEN funding_source = 'platform' THEN 1 ELSE 0 END), 0) AS platform_requests,
        COALESCE(SUM(CASE WHEN funding_source = 'personal' THEN 1 ELSE 0 END), 0) AS personal_requests,
        COALESCE(SUM(CASE WHEN funding_source = 'subscription' THEN 1 ELSE 0 END), 0) AS subscription_requests,
        COALESCE(SUM(CASE WHEN funding_source = 'infrastructure' OR record_kind IS NOT NULL THEN 1 ELSE 0 END), 0) AS infra_requests,
        COALESCE(SUM(COALESCE(supplier_micro_cny, 0)), 0) AS supplier_micro,
        COALESCE(SUM(COALESCE(user_charged_micro_cny, 0)), 0) AS user_micro,
        COALESCE(SUM(COALESCE(input_tokens, 0)), 0) AS input_tokens,
        COALESCE(SUM(COALESCE(cache_hit_tokens, 0)), 0) AS cache_hit_tokens,
        COALESCE(SUM(COALESCE(output_tokens, 0)), 0) AS output_tokens
      FROM website_physical_requests
      WHERE user_id = ? AND test_run_id IS NULL
    `).get(userId) as Record<string, number>;
    const inputTokens = totals?.input_tokens ?? 0;
    const cacheHitTokens = totals?.cache_hit_tokens ?? 0;
    return {
      totalRequests: totals?.total_requests ?? 0,
      completedRequests: totals?.completed_requests ?? 0,
      failedRequests: totals?.failed_requests ?? 0,
      platformRequests: totals?.platform_requests ?? 0,
      personalRequests: totals?.personal_requests ?? 0,
      subscriptionRequests: totals?.subscription_requests ?? 0,
      infraRequests: totals?.infra_requests ?? 0,
      totalSupplierSpendCny: Math.round(totals?.supplier_micro ?? 0) / MONEY_SCALE,
      totalUserChargedCny: Math.round(totals?.user_micro ?? 0) / MONEY_SCALE,
      totalInputTokens: inputTokens,
      totalCacheHitTokens: cacheHitTokens,
      totalOutputTokens: totals?.output_tokens ?? 0,
      weightedCacheHitRate: inputTokens > 0 ? cacheHitTokens / inputTokens : 0,
      byPurpose: [],
      byModel: [],
      dailySeries: [],
    };
  }
  callStatusBreakdown(fromIso: string, toIso: string): Array<{ status: string; reasonCode: string | null; count: number }> {
    if (this.audit) {
      this.flushAudit();
      return this.audit.callStatusBreakdown(fromIso, toIso);
    }
    return (this.database.prepare(`
      SELECT COALESCE(status, 'unknown') AS status, reason_code, COUNT(*) AS count
      FROM website_physical_requests
      WHERE test_run_id IS NULL AND created_at >= ? AND created_at <= ?
      GROUP BY status, reason_code
      ORDER BY count DESC LIMIT 30
    `).all(fromIso, toIso) as Array<{ status: string; reason_code: string | null; count: number }>).map((r) => ({
      status: r.status,
      reasonCode: r.reason_code,
      count: r.count,
    }));
  }
  historicalForegroundQuestionCountsByUser(fromIso: string, toIso: string): Map<string, number> {
    if (this.audit) {
      this.flushAudit();
      return this.audit.historicalForegroundQuestionCountsByUser(fromIso, toIso);
    }
    const out = new Map<string, number>();
    const placeholders = FOREGROUND_QA_PURPOSES.map(() => "?").join(", ");
    const rows = this.database.prepare(`
      SELECT user_id, COUNT(*) AS n
      FROM website_physical_requests
      WHERE test_run_id IS NULL
        AND record_kind IS NULL
        AND status != 'local_rejected'
        AND purpose IN (${placeholders})
        AND created_at >= ? AND created_at <= ?
      GROUP BY user_id
    `).all(...FOREGROUND_QA_PURPOSES, fromIso, toIso) as Array<{ user_id: string; n: number }>;
    for (const r of rows) {
      if (r.user_id && r.n > 0) out.set(r.user_id, r.n);
    }
    return out;
  }
  firstUsageDayByUser(toIso: string): Map<string, string> {
    if (this.audit) {
      this.flushAudit();
      return this.audit.firstUsageDayByUser(toIso);
    }
    const out = new Map<string, string>();
    const rows = this.database.prepare(`
      SELECT user_id, MIN(substr(created_at, 1, 10)) AS first_day
      FROM website_physical_requests
      WHERE test_run_id IS NULL AND created_at IS NOT NULL AND created_at <= ?
      GROUP BY user_id
    `).all(toIso) as Array<{ user_id: string; first_day: string | null }>;
    for (const r of rows) {
      if (r.user_id && r.first_day) out.set(r.user_id, r.first_day);
    }
    return out;
  }
  historicalDailyUsageActivity(fromDay: string, toDay: string): Map<string, { users: Set<string>; requests: number }> {
    if (this.audit) {
      this.flushAudit();
      return this.audit.historicalDailyUsageActivity(fromDay, toDay);
    }
    const out = new Map<string, { users: Set<string>; requests: number }>();
    const iter = this.database.prepare(`
      SELECT substr(created_at, 1, 10) AS day_utc, user_id, COUNT(*) AS n
      FROM website_physical_requests
      WHERE test_run_id IS NULL AND created_at >= ? AND created_at <= ?
      GROUP BY day_utc, user_id
    `).iterate(`${fromDay}T00:00:00.000Z`, `${toDay}T23:59:59.999Z`) as IterableIterator<{ day_utc: string; user_id: string; n: number }>;
    for (const row of iter) {
      let bucket = out.get(row.day_utc);
      if (!bucket) { bucket = { users: new Set(), requests: 0 }; out.set(row.day_utc, bucket); }
      bucket.users.add(row.user_id);
      bucket.requests += row.n;
    }
    return out;
  }
  listBillingAdjustments(options: { userId?: string; kind?: string; page?: number; pageSize?: number } = {}): {
    items: AdminBillingAdjustmentRow[];
    total: number;
    page: number;
    pageSize: number;
    totalPages: number;
  } {
    const pageSize = Math.min(100, Math.max(1, options.pageSize ?? 30));
    const where: string[] = [];
    const params: Array<string | number> = [];
    if (options.userId) {
      where.push("c.user_id = ?");
      params.push(options.userId);
    }
    const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const uFlags = this.userTableFlags();
    const emailSelect = uFlags.exists && uFlags.hasEmail
      ? (uFlags.hasEmailVerified ? "CASE WHEN u.emailVerified THEN u.email ELSE NULL END" : "u.email")
      : "NULL";
    const userJoin = uFlags.exists ? 'LEFT JOIN "user" u ON u.id = c.user_id' : "";
    const rawRows = this.database.prepare(`
      SELECT
        adj.id,
        adj.request_id AS requestId,
        adj.evidence,
        adj.amount_cny AS amountCny,
        adj.created_at AS createdAt,
        c.user_id AS userId,
        c.model AS model,
        ${emailSelect} AS accountEmail
      FROM website_billing_adjustments adj
      LEFT JOIN website_calls c ON c.id = adj.request_id
      ${userJoin}
      ${whereSql}
      ORDER BY adj.created_at DESC, adj.rowid DESC
    `).all(...params) as Array<{
      id: string;
      requestId: string;
      evidence: string;
      amountCny: string;
      createdAt: string;
      userId: string | null;
      model: string | null;
      accountEmail: string | null;
    }>;

    const mapped: AdminBillingAdjustmentRow[] = rawRows.map((r) => {
      let kind = "adjustment";
      let reference = r.evidence;
      try {
        const parsed = JSON.parse(r.evidence) as { kind?: unknown; reference?: unknown };
        if (typeof parsed.kind === "string" && parsed.kind) kind = parsed.kind;
        if (typeof parsed.reference === "string") reference = parsed.reference;
      } catch { /* keep raw evidence string */ }
      return {
        id: r.id,
        requestId: r.requestId,
        userId: r.userId,
        accountEmail: r.accountEmail,
        model: r.model,
        kind,
        reference,
        amountCny: r.amountCny,
        createdAt: r.createdAt,
      };
    }).filter((item) => !options.kind || options.kind === "all" || item.kind === options.kind);

    const total = mapped.length;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const page = Math.min(Math.max(1, options.page ?? 1), totalPages);
    const offset = (page - 1) * pageSize;
    return {
      items: mapped.slice(offset, offset + pageSize),
      total,
      page,
      pageSize,
      totalPages,
    };
  }
  listInviteClaims(inviteId: string): AdminInviteClaimRow[] {
    const trimmed = inviteId.trim();
    if (!trimmed) throw new WebsiteError(400, "invalid_request", "缺少邀请链接 ID。");
    const uFlags = this.userTableFlags();
    const emailExpr = uFlags.exists && uFlags.hasEmail
      ? (uFlags.hasEmailVerified
          ? "CASE WHEN a.status NOT IN ('deleted','deleting') AND u.emailVerified THEN u.email ELSE NULL END"
          : "CASE WHEN a.status NOT IN ('deleted','deleting') AND u.email IS NOT NULL AND u.email != '' THEN u.email ELSE NULL END")
      : "NULL";
    const typeExpr = uFlags.exists && uFlags.hasEmail
      ? (uFlags.hasEmailVerified
          ? "CASE WHEN a.status IN ('deleted','deleting') THEN 'deleted' WHEN u.emailVerified THEN 'email' ELSE 'guest' END"
          : "CASE WHEN a.status IN ('deleted','deleting') THEN 'deleted' WHEN u.email IS NOT NULL AND u.email != '' THEN 'email' ELSE 'guest' END")
      : "CASE WHEN a.status IN ('deleted','deleting') THEN 'deleted' ELSE 'guest' END";
    const userJoin = uFlags.exists ? 'LEFT JOIN "user" u ON u.id = ic.user_id' : "";
    const rows = this.database.prepare(`
      SELECT
        ic.id,
        ic.invite_id AS inviteId,
        ic.user_id AS userId,
        ic.granted_micro_cny AS grantedMicro,
        ic.created_at AS claimedAt,
        COALESCE(a.status, 'deleted') AS status,
        ${emailExpr} AS email,
        ${typeExpr} AS accountType,
        COALESCE(w.charged, 0) AS spentMicro
      FROM website_invite_claims ic
      LEFT JOIN website_accounts a ON a.user_id = ic.user_id
      ${userJoin}
      LEFT JOIN website_wallets w ON w.user_id = ic.user_id
      WHERE ic.invite_id = ?
      ORDER BY ic.created_at DESC
      LIMIT 200
    `).all(trimmed) as Array<{
      id: string;
      inviteId: string;
      userId: string;
      grantedMicro: number;
      claimedAt: string;
      status: string;
      email: string | null;
      accountType: "email" | "guest" | "deleted";
      spentMicro: number;
    }>;
    const requestCountByUser = new Map<string, number>();
    if (rows.length > 0) {
      const uniqueUserIds = [...new Set(rows.map((r) => r.userId))];
      const placeholders = uniqueUserIds.map(() => "?").join(", ");
      const callRows = this.database.prepare(`
        SELECT user_id, COUNT(*) AS request_count
        FROM website_calls
        WHERE is_test = 0 AND user_id IN (${placeholders})
        GROUP BY user_id
      `).all(...uniqueUserIds) as Array<{ user_id: string; request_count: number }>;
      for (const cr of callRows) {
        requestCountByUser.set(cr.user_id, cr.request_count);
      }
    }
    return rows.map((r) => ({
      id: r.id,
      inviteId: r.inviteId,
      userId: r.userId,
      email: r.email,
      accountLabel: r.accountType === "deleted"
        ? `已注销 ${r.userId.slice(0, 8)}`
        : r.accountType === "email" && r.email
          ? r.email
          : `访客 ${r.userId.slice(0, 8)}`,
      accountType: r.accountType,
      status: r.status,
      grantedCny: r.grantedMicro / MONEY_SCALE,
      spentCny: r.spentMicro / MONEY_SCALE,
      requestCount: requestCountByUser.get(r.userId) ?? 0,
      claimedAt: r.claimedAt,
    }));
  }
  antiAbuseDecisionStats(fromIso?: string, toIso?: string): Array<{ decision: string; count: number; grantedCny: number }> {
    const clauses: string[] = [];
    const params: string[] = [];
    if (fromIso) { clauses.push("created_at >= ?"); params.push(fromIso); }
    if (toIso) { clauses.push("created_at <= ?"); params.push(toIso); }
    const whereSql = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.database.prepare(`
      SELECT decision, COUNT(*) AS count, COALESCE(SUM(granted_micro_cny), 0) AS granted_micro
      FROM website_trial_grants
      ${whereSql}
      GROUP BY decision
      ORDER BY count DESC
    `).all(...params) as Array<{ decision: string; count: number; granted_micro: number }>;
    return rows.map((r) => ({
      decision: r.decision,
      count: r.count,
      grantedCny: Math.round(r.granted_micro) / MONEY_SCALE,
    }));
  }
  costMetrics(options: {
    days?: number;
    range?: AdminTimeRangePreset;
    from?: string;
    to?: string;
    granularity?: AdminTimeGranularity;
    source?: string;
    now?: Date;
  } = {}): CostMetricsReport {
    const allowedDays = new Set([1, 7, 30, 90, 180, 365]);
    if (options.days !== undefined && !allowedDays.has(options.days)) {
      throw new WebsiteError(400, "invalid_request", "days 仅支持 1、7、30、90、180 或 365。");
    }
    const rawSource = options.source ?? "platform";
    if (rawSource !== "platform" && rawSource !== "personal" && rawSource !== "all") {
      throw new WebsiteError(400, "invalid_request", "source 仅支持 platform、personal 或 all。");
    }
    if (options.from !== undefined && !parseStrictUtcDay(options.from)) {
      throw new WebsiteError(400, "invalid_request", "from 日期格式无效，应为有效的 YYYY-MM-DD。");
    }
    if (options.to !== undefined && !parseStrictUtcDay(options.to)) {
      throw new WebsiteError(400, "invalid_request", "to 日期格式无效，应为有效的 YYYY-MM-DD。");
    }
    const queryOpts = {
      days: options.days,
      range: options.range,
      from: options.from,
      to: options.to,
      granularity: options.granularity,
      source: rawSource as "platform" | "personal" | "all",
      now: options.now,
    };
    const report = this.audit
      ? (this.flushAudit(), this.audit.costMetrics(queryOpts))
      : computeCostMetricsFromTable(this.database, "website_physical_requests", queryOpts);
    if (report.topAccounts.length > 0) {
      const userCols = (this.database.prepare('PRAGMA table_info("user")').all() as { name: string }[]).map((c) => c.name);
      if (userCols.includes("id") && userCols.includes("email")) {
        const verifiedClause = userCols.includes("emailVerified") ? "u.emailVerified != 0 AND " : "";
        const ids = report.topAccounts.map((item) => item.userId);
        const placeholders = ids.map(() => "?").join(", ");
        const rows = this.database.prepare(
          `SELECT u.id, u.email FROM "user" u JOIN website_accounts a ON a.user_id = u.id WHERE a.status NOT IN ('deleted','deleting') AND ${verifiedClause}u.id IN (${placeholders})`,
        ).all(...ids) as Array<{ id: string; email: string }>;
        const emailById = new Map(rows.map((row) => [row.id, row.email]));
        report.topAccounts = report.topAccounts.map((item) => ({
          ...item,
          email: emailById.get(item.userId) ?? null,
        }));
      }
    }
    return report;
  }
  close(): void { this.flushAudit(); this.audit?.close(); }
  reconcile(id: string, input: {
    eventId: string;
    evidence: string;
    resolution?: "settle_estimated" | "release_zero";
    original?: string;
    currency?: string;
    cnyPerUnit?: string;
    usage?: ProviderUsage;
  }): void {
    if (!input.eventId?.trim() || !input.evidence?.trim()) throw new WebsiteError(400, "evidence_required", "请填写账单依据和本次核对标识。");
    if (input.resolution !== undefined && input.resolution !== "settle_estimated" && input.resolution !== "release_zero") {
      throw new WebsiteError(400, "invalid_request", "不支持的核对处理方式。");
    }
    const existing = this.metadata(id);
    if (existing?.fundingSource === "subscription") throw new WebsiteError(400, "subscription_amount", "订阅通道没有 API 单次账单金额。");
    if (input.resolution === "release_zero" || input.resolution === "settle_estimated") {
      const hasOriginal = input.original !== undefined && input.original !== "";
      const billed = hasOriginal
        ? billAmount(input.original!, input.currency, input.cnyPerUnit)
        : input.resolution === "release_zero"
          ? billAmount("0")
          : undefined;
      this.transaction(() => {
        const call = this.call(id);
        if (call.state === "started") {
          throw new WebsiteError(409, "call_in_progress", "请求仍在执行中，暂不能快捷核销。");
        }
        const before = this.database.prepare("SELECT request_id,evidence,amount_cny FROM website_billing_adjustments WHERE id=?").get(input.eventId) as { request_id: string; evidence: string; amount_cny: string } | undefined;
        const kind = input.resolution === "release_zero" ? "admin_release_zero" : "admin_settle_estimated";
        const evidence = JSON.stringify({ kind, reference: input.evidence, ...(billed ? { billed } : {}) });
        const recordedAmountCny = billed ? billed.cny : amountFromMicroCny(call.reserved, true).cny;
        if (before) {
          if (before.request_id !== id || before.evidence !== evidence) throw new WebsiteError(409, "idempotency_conflict", "核对标识已用于另一笔记录。");
          return;
        }
        this.database.prepare("INSERT INTO website_billing_adjustments VALUES (?,?,?,?,?)").run(input.eventId, id, evidence, recordedAmountCny, new Date().toISOString());
        if (billed) {
          this.database.prepare("UPDATE website_calls SET supplier_confirmed=? WHERE id=?").run(billed.microCny, id);
        }
        if (call.state === "unknown") {
          const baseRecord = (existing ?? { physicalRequestId: id, userId: call.user_id, requestedModel: call.model }) as PhysicalRequestRecord;
          if (input.resolution === "release_zero") {
            const zero = billAmount("0");
            this.settleInTransaction(id, 0, {
              ...baseRecord,
              status: "rejected",
              reasonCode: "admin_released_zero",
              userSettlementAmount: zero,
              amountBasis: "admin_release_zero",
            } as PhysicalRequestRecord, billed?.microCny ?? 0, { estimated: false });
          } else {
            const estAmount = amountFromMicroCny(call.reserved, true);
            this.settleInTransaction(id, call.reserved, {
              ...baseRecord,
              status: "aborted_estimated",
              reasonCode: existing?.reasonCode ?? "admin_settled_estimated",
              userSettlementAmount: estAmount,
              amountBasis: "estimated_settlement",
            } as PhysicalRequestRecord, undefined, { estimated: true });
          }
        }
        const charged = this.call(id).charged;
        this.record({
          ...(this.metadata(id) ?? { physicalRequestId: id, userId: call.user_id, requestedModel: "legacy", status: "unknown" }),
          ...(billed ? { supplierBilledAmount: billed } : {}),
          billingEvidence: input.evidence,
          billingEventId: input.eventId,
          ...(billed
            ? {
                platformDifferenceCny: call.source === "platform" && !call.is_test ? (billed.microCny - charged) / MONEY_SCALE : 0,
                differenceBasis: "supplier_bill",
              }
            : {}),
        });
      });
      this.flushAudit();
      return;
    }
    if (typeof input.original !== "string") throw new WebsiteError(400, "invalid_request", "请填写原币种金额。");
    const billed = billAmount(input.original, input.currency, input.cnyPerUnit);
    this.transaction(() => {
      const call = this.call(id);
      if (call.state === "started") {
        throw new WebsiteError(409, "call_in_progress", "请求仍在执行中，暂不能核对账单。");
      }
      const freshExisting = this.metadata(id);
      if (freshExisting?.fundingSource === "subscription") throw new WebsiteError(400, "subscription_amount", "订阅通道没有 API 单次账单金额。");
      const frozen = freshExisting?.price as FrozenPrice | undefined;
      const amount = input.usage && frozen ? priceUsage(input.usage, frozen.prices) : undefined;
      const before = this.database.prepare("SELECT request_id,evidence,amount_cny FROM website_billing_adjustments WHERE id=?").get(input.eventId) as { request_id: string; evidence: string; amount_cny: string } | undefined;
      const evidence = JSON.stringify({ kind: "supplier_bill", reference: input.evidence, billed, usage: input.usage });
      if (before) {
        if (before.request_id !== id || before.evidence !== evidence) throw new WebsiteError(409, "idempotency_conflict", "核对标识已用于另一笔记录。");
        return;
      }
      this.database.prepare("INSERT INTO website_billing_adjustments VALUES (?,?,?,?,?)").run(input.eventId, id, evidence, billed.cny, new Date().toISOString());
      this.database.prepare("UPDATE website_calls SET supplier_confirmed=? WHERE id=?").run(billed.microCny, id);
      // A bill alone cannot establish user token charges. Only evidenced usage can settle a hold.
      if (call.state === "unknown" && amount && freshExisting) {
        this.settleInTransaction(
          id,
          amount.microCny,
          {
            ...freshExisting,
            status: "completed",
            completedAt: freshExisting.completedAt ?? new Date().toISOString(),
            usage: input.usage,
            usageFinal: true,
            userSettlementAmount: amount,
          } as PhysicalRequestRecord,
          freshExisting.supplierUsageAmount?.microCny,
        );
      }
      const charged = this.call(id).charged;
      this.record({ ...(this.metadata(id) ?? { physicalRequestId: id, userId: call.user_id, requestedModel: "legacy", status: "unknown" }),
        supplierBilledAmount: billed, billingEvidence: input.evidence, billingEventId: input.eventId,
        platformDifferenceCny: call.source === "platform" && !call.is_test ? (billed.microCny - charged) / MONEY_SCALE : 0, differenceBasis: "supplier_bill" });
    });
    this.flushAudit();
  }
  refund(id: string, input: { eventId: string; evidence: string; amountCny: string }): void {
    const refund = billAmount(input.amountCny);
    if (refund.microCny <= 0) throw new WebsiteError(400, "invalid_refund", "退款金额必须大于 0。");
    if (!input.eventId?.trim() || !input.evidence?.trim()) throw new WebsiteError(400, "evidence_required", "历史调整需要依据和唯一标识。");
    this.transaction(() => {
      const evidence = JSON.stringify({ kind: "user_refund", reference: input.evidence });
      const before = this.database.prepare("SELECT request_id,evidence,amount_cny FROM website_billing_adjustments WHERE id=?").get(input.eventId) as any;
      if (before) { if (before.request_id !== id || before.evidence !== evidence || before.amount_cny !== refund.cny) throw new WebsiteError(409, "idempotency_conflict", "调整标识已使用。"); return; }
      const call = this.call(id);
      if (call.source !== "platform" || call.is_test) throw new WebsiteError(400, "invalid_refund", "仅正式平台扣费请求支持退款。");
      if (call.state !== "settled" || refund.microCny > call.charged) throw new WebsiteError(400, "invalid_refund", "退款不能超过此请求实际扣减。");
      this.database.prepare("INSERT INTO website_billing_adjustments VALUES (?,?,?,?,?)").run(input.eventId, id, evidence, refund.cny, new Date().toISOString());
      this.database.prepare("UPDATE website_calls SET charged=charged-? WHERE id=?").run(refund.microCny, id);
      this.database.prepare("UPDATE website_wallets SET charged=charged-? WHERE user_id=?").run(refund.microCny, call.user_id);
      const record = this.metadata(id);
      const supplierAmount = record?.supplierBilledAmount ?? record?.supplierUsageAmount;
      this.record({ ...(record ?? { physicalRequestId: id, userId: call.user_id, requestedModel: "legacy", status: "completed" }), userChargedCny: (call.charged - refund.microCny) / MONEY_SCALE,
        platformDifferenceCny: call.source === "platform" && !call.is_test && supplierAmount ? (supplierAmount.microCny - call.charged + refund.microCny) / MONEY_SCALE : undefined,
        adjustments: [...(record?.adjustments ?? []), { eventId: input.eventId, evidence: input.evidence, refund }] });
    });
    this.flushAudit();
  }
  dailyTrend(days = 30): Array<{ date: string; requests: number; spentCny: number; userChargedCny: number }> {
    const today = new Date();
    const dates: string[] = [];
    for (let i = days - 1; i >= 0; i--) {
      const d = new Date(today.getTime() - i * 86_400_000);
      dates.push(d.toISOString().slice(0, 10));
    }
    const startIso = `${dates[0]}T00:00:00.000Z`;
    const rows = this.database.prepare(`
      SELECT substr(created_at, 1, 10) AS day,
        COUNT(*) AS requests,
        COALESCE(SUM(CASE WHEN state='settled' AND is_estimated=1 THEN COALESCE(supplier_confirmed,0) WHEN state='settled' THEN COALESCE(supplier_confirmed,supplier_actual,actual,0) ELSE MAX(COALESCE(supplier_confirmed,supplier_actual,0), reserved) END), 0) AS spent,
        COALESCE(SUM(charged), 0) AS charged
      FROM website_calls
      WHERE source='platform' AND is_test=0 AND created_at >= ?
      GROUP BY day
    `).all(startIso) as Array<{ day: string; requests: number; spent: number; charged: number }>;
    const byDay = new Map(rows.map((row) => [row.day, row]));
    return dates.map((date) => {
      const row = byDay.get(date);
      return {
        date,
        requests: row?.requests ?? 0,
        spentCny: (row?.spent ?? 0) / MONEY_SCALE,
        userChargedCny: (row?.charged ?? 0) / MONEY_SCALE,
      };
    });
  }
  overview() {
    const spentCny = this.globalSpentMicroCny() / MONEY_SCALE;
    const statusRows = this.database.prepare("SELECT status, COUNT(*) AS n FROM website_accounts GROUP BY status").all() as Array<{ status: string; n: number }>;
    const active = statusRows.find((row) => row.status === "active")?.n ?? 0;
    const disabled = statusRows.find((row) => row.status === "disabled")?.n ?? 0;
    const deleting = statusRows.find((row) => row.status === "deleting")?.n ?? 0;
    const deletedOnly = statusRows.find((row) => row.status === "deleted")?.n ?? 0;
    const deleted = deletedOnly + deleting;
    const total = statusRows.reduce((sum, row) => sum + row.n, 0);
    const uFlags = this.userTableFlags();
    const emailCond = uFlags.exists && uFlags.hasEmailVerified
      ? "u.emailVerified = 1"
      : uFlags.exists && uFlags.hasEmail
        ? "(u.email IS NOT NULL AND u.email != '')"
        : "0";
    const guestCond = uFlags.exists && uFlags.hasEmailVerified
      ? "COALESCE(u.emailVerified, 0) = 0"
      : uFlags.exists && uFlags.hasEmail
        ? "(u.email IS NULL OR u.email = '')"
        : "1";
    const userJoin = uFlags.exists ? 'LEFT JOIN "user" u ON u.id = a.user_id' : "";
    const breakdownRow = this.database.prepare(`
      SELECT
        COALESCE(SUM(CASE WHEN a.status IN ('active','disabled') AND ${emailCond} THEN 1 ELSE 0 END), 0) AS email_count,
        COALESCE(SUM(CASE WHEN a.status IN ('active','disabled') AND ${guestCond} THEN 1 ELSE 0 END), 0) AS guest_count,
        COALESCE(SUM(CASE WHEN a.status IN ('active','disabled') AND COALESCE(a.has_personal_provider, 0) = 1 THEN 1 ELSE 0 END), 0) AS personal_key_count
      FROM website_accounts a
      ${userJoin}
    `).get() as { email_count: number; guest_count: number; personal_key_count: number } | undefined;
    const inFlightCallsCount = this.sum("SELECT COUNT(*) AS total FROM website_calls WHERE state='started' AND is_test=0");
    const emailBonusRow = this.database.prepare(
      "SELECT COUNT(*) AS cnt, COALESCE(SUM(granted_micro_cny), 0) AS sum_micro FROM website_email_bonus_claims",
    ).get() as { cnt: number; sum_micro: number } | undefined;
    const unknownRows = this.database.prepare(
      "SELECT c.id, c.user_id AS userId, c.source, c.model, c.reserved / 1000000.0 AS reservedCny, c.created_at AS createdAt, r.payload AS payload FROM website_calls c LEFT JOIN website_physical_requests r ON r.id = c.id WHERE c.state='unknown' AND c.source='platform' AND c.is_test=0 ORDER BY c.created_at",
    ).all() as Array<{ id: string; userId: string; source: string; model: string; reservedCny: number; createdAt: string; payload: string | null }>;
    const unknown = unknownRows.map(({ payload, ...row }) => {
      let currency = "CNY";
      let cnyPerUnit: string | undefined;
      if (typeof payload === "string" && payload) {
        try {
          const parsed = JSON.parse(payload) as { price?: { prices?: { currency?: unknown; cnyPerUnit?: unknown } } };
          const rawCurrency = parsed?.price?.prices?.currency;
          if (typeof rawCurrency === "string" && rawCurrency.trim()) currency = rawCurrency.trim();
          const rawRate = parsed?.price?.prices?.cnyPerUnit;
          if (rawRate !== undefined && rawRate !== null && String(rawRate).trim()) cnyPerUnit = String(rawRate).trim();
        } catch { /* Keep default CNY if physical request payload JSON is unreadable. */ }
      }
      return { ...row, currency, ...(cnyPerUnit !== undefined ? { cnyPerUnit } : {}) };
    });
    return {
      config: this.config(),
      availableCny: this.globalAvailable() / MONEY_SCALE,
      spentCny,
      estimatedSettledCny: this.globalEstimatedSettledMicroCny() / MONEY_SCALE,
      inFlightCallsCount,
      emailBonusSummary: {
        claimsCount: emailBonusRow?.cnt ?? 0,
        totalGrantedCny: Math.round(emailBonusRow?.sum_micro ?? 0) / MONEY_SCALE,
      },
      dailyTrend: this.dailyTrend(30),
      accountSummary: {
        total,
        active,
        disabled,
        deleted,
      },
      accountBreakdown: {
        deleting,
        email: breakdownRow?.email_count ?? 0,
        guest: breakdownRow?.guest_count ?? 0,
        withPersonalKey: breakdownRow?.personal_key_count ?? 0,
      },
      unknown,
    };
  }
  private check(userId: string, extra: number): void {
    const view = this.view(userId);
    if (!this.config().enabled || this.globalAvailable() <= 0 || extra > this.globalAvailable()) throw new ModelProviderHttpError("平台免费预算暂时不可用。已保存内容仍可阅读，可以配置个人 API Key 继续使用。", 402, "quota_exhausted");
    if (view.availableCny <= 0 || extra > money(view.availableCny)) throw new ModelProviderHttpError("免费体验额度已用完或不足本次调用。请在账号与模型设置中配置个人 API Key。", 402, "quota_exhausted");
  }
  private call(id: string): Call {
    const call = this.database.prepare("SELECT * FROM website_calls WHERE id=?").get(id) as unknown as Call | undefined;
    if (!call) throw new WebsiteError(404, "not_found", "调用记录不存在。");
    return call;
  }
  private userTableFlags(): { exists: boolean; hasEmail: boolean; hasEmailVerified: boolean } {
    const cols = (this.database.prepare('PRAGMA table_info("user")').all() as Array<{ name: string }>).map((c) => c.name);
    return {
      exists: cols.length > 0 && cols.includes("id"),
      hasEmail: cols.includes("email"),
      hasEmailVerified: cols.includes("emailVerified"),
    };
  }
  private sum(sql: string, ...parameters: string[]): number { return (this.database.prepare(sql).get(...parameters) as { total: number }).total; }
  private transaction<T>(run: () => T): T {
    this.database.exec("BEGIN IMMEDIATE");
    try { const result = run(); this.database.exec("COMMIT"); return result; }
    catch (error) { try { this.database.exec("ROLLBACK"); } catch { /* preserve original error */ } throw error; }
  }
}
