import { randomBytes, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type {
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
  hmacClientIp,
  hmacClientSubnet,
  hmacDeviceNonce,
  hmacFingerprint,
  hmacInviteCode,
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
  UsageAudit,
  buildUsageWhereClause,
  computeCostMetricsFromTable,
  extractIndexedUsageColumns,
  type CostMetricsReport,
  type UsageAuditFilters,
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

export interface AdmissionPlan {
  id: string;
  category: QuotaCallCategory;
  /** 仅 foreground_stream 在严格模式下可能触发物理 max_tokens 封顶。 */
  clampedMaxTokens?: number;
  /** 本次调用流式期间是否豁免个人钱包中途掐断（仅宽松模式的前台任务为 true）。 */
  allowPersonalOverrun: boolean;
}

interface Call { id: string; user_id: string; source: Funding; model: string; state: "started" | "settled" | "unknown"; reserved: number; actual: number | null; charged: number; is_test: number }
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
          secrets: input.secrets,
          now,
          isProvisioning: true,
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
  ): boolean {
    return this.inspectInviteForGuestGate(inviteCode, secrets, deviceNonce, now).active;
  }

  redeemInvite(input: {
    userId: string;
    inviteCode: string;
    deviceNonce?: string;
    secrets: WebsiteSecrets;
    now?: Date;
  }): WebsiteInviteRedeemResult {
    const now = input.now ?? new Date();
    // 事务前轻量只读前置校验：无效/不存在的口令直接返回，避免暴力枚举触发 SQLite BEGIN IMMEDIATE 写锁。
    const codeHmac = hmacInviteCode(input.secrets, input.inviteCode);
    if (!codeHmac) {
      return { status: "invalid", grantedCny: 0, reason: "邀请链接无效或格式不正确。" };
    }
    const exists = this.database.prepare(
      "SELECT 1 FROM website_invites WHERE code_hmac = ? LIMIT 1",
    ).get(codeHmac);
    if (!exists) {
      return { status: "invalid", grantedCny: 0, reason: "邀请链接无效或不存在。" };
    }
    return this.transaction(() => {
      this.accounts.requireActive(input.userId);
      return this.redeemInviteInTransaction({
        userId: input.userId,
        inviteCode: input.inviteCode,
        deviceNonce: input.deviceNonce,
        secrets: input.secrets,
        now,
        isProvisioning: false,
      }).result;
    });
  }

  private redeemInviteInTransaction(input: {
    userId: string;
    inviteCode: string;
    deviceNonce?: string;
    secrets: WebsiteSecrets;
    now: Date;
    isProvisioning: boolean;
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
    if (input.isProvisioning) {
      this.accounts.claimTrial(input.userId);
    }
    const claimId = randomUUID();
    this.database.prepare(`
      INSERT INTO website_invite_claims(id, invite_id, user_id, device_nonce_hmac, granted_micro_cny, created_at)
      VALUES (?,?,?,?,?,?)
    `).run(claimId, invite.id, input.userId, deviceNonceHmac, invite.grant_micro_cny, nowIso);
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
   * 邮箱绑定成功后的原子处理：在单一 BEGIN IMMEDIATE 事务内标记非匿名，
   * 并按 email_hmac 与 user_id 双重终身去重发放可选绑定奖励（默认 0 元；改绑/并发/注销重绑绝不重发）。
   */
  grantEmailBindBonus(input: {
    userId: string;
    emailHmac: string;
    markNonAnonymous?: boolean;
  }): { grantedCny: number; alreadyClaimed: boolean } {
    return this.transaction(() => {
      if (input.markNonAnonymous) {
        this.database.prepare('UPDATE "user" SET isAnonymous=0 WHERE id=?').run(input.userId);
      }
      const cfg = this.config();
      const bonusMicro = cfg.emailBindBonusCny > 0 ? money(cfg.emailBindBonusCny) : 0;
      if (bonusMicro <= 0) {
        return { grantedCny: 0, alreadyClaimed: false };
      }
      const existingByUser = this.database.prepare(
        "SELECT 1 AS hit FROM website_email_bonus_claims WHERE user_id = ? LIMIT 1",
      ).get(input.userId) as { hit: number } | undefined;
      if (existingByUser) {
        return { grantedCny: 0, alreadyClaimed: true };
      }
      const nowIso = new Date().toISOString();
      const inserted = this.database.prepare(
        "INSERT OR IGNORE INTO website_email_bonus_claims(email_hmac, user_id, granted_micro_cny, created_at) VALUES (?,?,?,?)",
      ).run(input.emailHmac, input.userId, bonusMicro, nowIso);
      if (inserted.changes !== 1) {
        return { grantedCny: 0, alreadyClaimed: true };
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
        `email-bind:${input.emailHmac}`,
        input.userId,
        "system:email_bind_bonus",
        bonusMicro,
        beforeGranted,
        afterGranted,
        "首次绑定邮箱奖励",
        nowIso,
      );
      return { grantedCny: bonusMicro / MONEY_SCALE, alreadyClaimed: false };
    });
  }

  view(userId: string) {
    const row = this.database.prepare("SELECT granted, charged FROM website_wallets WHERE user_id=?").get(userId) as { granted: number; charged: number } | undefined;
    const hold = this.sum("SELECT COALESCE(SUM(reserved),0) AS total FROM website_calls WHERE user_id=? AND source='platform' AND state!='settled'", userId);
    const unknown = this.sum("SELECT COUNT(*) AS total FROM website_calls WHERE user_id=? AND source='platform' AND state='unknown'", userId);
    const grantRow = this.database.prepare("SELECT decision, granted_micro_cny FROM website_trial_grants WHERE user_id=?").get(userId) as { decision: TrialGrantDecision; granted_micro_cny: number } | undefined;
    const deniedReason = grantRow && (row?.granted ?? 0) === 0 ? trialGrantDecisionReason(grantRow.decision) : undefined;
    const cfg = this.config();
    return {
      grantedCny: (row?.granted ?? 0) / MONEY_SCALE,
      spentCny: (row?.charged ?? 0) / MONEY_SCALE,
      reservedCny: hold / MONEY_SCALE,
      availableCny: Math.max(0, (row?.granted ?? 0) - (row?.charged ?? 0) - hold) / MONEY_SCALE,
      reconciliationPending: unknown > 0,
      platformAvailable: cfg.enabled && this.globalAvailable() > 0,
      ...(cfg.emailBindBonusCny > 0 ? { emailBindBonusCny: cfg.emailBindBonusCny } : {}),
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

      this.database.prepare("INSERT INTO website_calls(id,user_id,source,model,state,reserved,created_at,is_test) VALUES (?,?,?,?,'started',?,?,?)")
        .run(id, input.userId, input.source, input.model, reserveMicroCny, new Date().toISOString(), this.options.testRunId ? 1 : 0);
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

  /** 第三层流式实时兜底：严格模式下超额立即抛出 budget_stopped 切断流，宽松模式豁免个人钱包中途掐断（仍受全站预算保护）。仅更新 website_calls.reserved，不写中间态审计事件。 */
  reserve(id: string, estimate: number, allowPersonalOverrun = false): void {
    this.transaction(() => {
      const call = this.call(id);
      if (call.state !== "started" || call.source === "personal" || call.is_test || estimate <= call.reserved) return;
      const delta = estimate - call.reserved;
      if (!this.config().enabled || this.globalAvailable() <= 0 || (!allowPersonalOverrun && delta > this.globalAvailable())) {
        throw new ModelProviderHttpError("平台免费预算暂时不可用，已停止本次生成。", 402, "budget_stopped");
      }
      if (allowPersonalOverrun) {
        const userAvail = money(this.view(call.user_id).availableCny);
        const nextReserved = call.reserved + Math.min(delta, userAvail);
        if (nextReserved > call.reserved) {
          this.database.prepare("UPDATE website_calls SET reserved=? WHERE id=? AND state='started'").run(nextReserved, id);
        }
        return;
      }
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
      this.record({ ...requestRecord, status: "local_rejected", reasonCode, ...(reasonDetail ? { reasonDetail } : {}), completedAt: new Date().toISOString(), amountBasis: "not_sent", reservedCny: 0 });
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
    if (request.status === "local_rejected") { this.record(record); this.flushAudit(); return; }
    if (terminal) {
      // 第三层流式兜底主动掐断：按触顶实耗或保守估算直接封顶结算（余额归零），不再标记为 unknown 挂账。
      if (request.status === "budget_stopped") {
        const call = this.call(request.physicalRequestId);
        const isEstimated = !amount && existing.fundingSource === "platform";
        const cappedActual = amount?.microCny ?? Math.max(call.reserved, Math.round(estimatedBudgetStopCost ?? 0));
        const supplierCapped = isEstimated ? undefined : (supplierAmount?.microCny ?? cappedActual);
        const userSettlementAmount = amount ?? (existing.fundingSource === "platform" ? amountFromMicroCny(cappedActual, true) : undefined);
        if (call.state === "settled") {
          this.record({ ...this.metadata(request.physicalRequestId), ...request, ...(userSettlementAmount ? { userSettlementAmount } : {}), budgetStopped: true });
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
          this.record({ ...this.metadata(request.physicalRequestId), ...request, ...(userSettlementAmount ? { userSettlementAmount } : {}) });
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
      if (this.call(request.physicalRequestId).state === "settled") this.record({ ...this.metadata(request.physicalRequestId), ...request });
      else this.settle(request.physicalRequestId, actual, record, request.status === "rejected" ? 0 : supplierAmount?.microCny);
    } else this.record(record);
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
    const { whereSql, params } = buildUsageWhereClause(filters);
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
    options: { limit?: number; cursor?: string } = {},
  ): { requests: unknown[]; total: number; nextCursor: string | null; hasMore: boolean } {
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
      const page = this.audit.listPage(filters, { limit, cursorRowId });
      return {
        requests: page.items,
        total: page.total,
        nextCursor: encodeUsageCursor(page.lastRowId),
        hasMore: page.hasMore,
      };
    }

    const { whereSql, params, clauses } = buildUsageWhereClause(filters);
    const total = (this.database.prepare(`SELECT COUNT(*) AS n FROM website_physical_requests ${whereSql}`).get(...params) as { n: number }).n;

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
    };
  }
  costMetrics(options: { days?: number; source?: string; now?: Date } = {}): CostMetricsReport {
    const rawDays = options.days ?? 7;
    if (rawDays !== 1 && rawDays !== 7 && rawDays !== 30) {
      throw new WebsiteError(400, "invalid_request", "days 仅支持 1、7 或 30。");
    }
    const rawSource = options.source ?? "platform";
    if (rawSource !== "platform" && rawSource !== "personal" && rawSource !== "all") {
      throw new WebsiteError(400, "invalid_request", "source 仅支持 platform、personal 或 all。");
    }
    const report = this.audit
      ? (this.flushAudit(), this.audit.costMetrics({ days: rawDays, source: rawSource, now: options.now }))
      : computeCostMetricsFromTable(this.database, "website_physical_requests", { days: rawDays, source: rawSource, now: options.now });
    if (report.topAccounts.length > 0) {
      const userCols = (this.database.prepare('PRAGMA table_info("user")').all() as { name: string }[]).map((c) => c.name);
      if (userCols.includes("id") && userCols.includes("email")) {
        const verifiedClause = userCols.includes("emailVerified") ? "emailVerified != 0 AND " : "";
        const ids = report.topAccounts.map((item) => item.userId);
        const placeholders = ids.map(() => "?").join(", ");
        const rows = this.database.prepare(
          `SELECT id, email FROM "user" WHERE ${verifiedClause}id IN (${placeholders})`,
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
    const frozen = existing?.price as FrozenPrice | undefined;
    const amount = input.usage && frozen ? priceUsage(input.usage, frozen.prices) : undefined;
    this.transaction(() => {
      const call = this.call(id);
      const before = this.database.prepare("SELECT request_id,evidence,amount_cny FROM website_billing_adjustments WHERE id=?").get(input.eventId) as { request_id: string; evidence: string; amount_cny: string } | undefined;
      const evidence = JSON.stringify({ kind: "supplier_bill", reference: input.evidence, billed, usage: input.usage });
      if (before) {
        if (before.request_id !== id || before.evidence !== evidence) throw new WebsiteError(409, "idempotency_conflict", "核对标识已用于另一笔记录。");
        return;
      }
      this.database.prepare("INSERT INTO website_billing_adjustments VALUES (?,?,?,?,?)").run(input.eventId, id, evidence, billed.cny, new Date().toISOString());
      this.database.prepare("UPDATE website_calls SET supplier_confirmed=? WHERE id=?").run(billed.microCny, id);
      // A bill alone cannot establish user token charges. Only evidenced usage can settle a hold.
      if (call.state === "unknown" && amount && existing) {
        this.settleInTransaction(id, amount.microCny, { ...existing, usage: input.usage, usageFinal: true, userSettlementAmount: amount } as PhysicalRequestRecord, existing.supplierUsageAmount?.microCny);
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
    if (!input.eventId?.trim() || !input.evidence?.trim()) throw new WebsiteError(400, "evidence_required", "历史调整需要依据和唯一标识。");
    this.transaction(() => {
      const evidence = JSON.stringify({ kind: "user_refund", reference: input.evidence });
      const before = this.database.prepare("SELECT request_id,evidence,amount_cny FROM website_billing_adjustments WHERE id=?").get(input.eventId) as any;
      if (before) { if (before.request_id !== id || before.evidence !== evidence || before.amount_cny !== refund.cny) throw new WebsiteError(409, "idempotency_conflict", "调整标识已使用。"); return; }
      const call = this.call(id);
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
        COALESCE(SUM(CASE WHEN state='settled' AND is_estimated=1 THEN COALESCE(supplier_confirmed,0) WHEN state='settled' THEN COALESCE(supplier_confirmed,supplier_actual,actual,0) ELSE reserved END), 0) AS spent,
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
    const total = statusRows.reduce((sum, row) => sum + row.n, 0);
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
      dailyTrend: this.dailyTrend(30),
      accountSummary: { total, active, disabled },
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
  private sum(sql: string, ...parameters: string[]): number { return (this.database.prepare(sql).get(...parameters) as { total: number }).total; }
  private transaction<T>(run: () => T): T {
    this.database.exec("BEGIN IMMEDIATE");
    try { const result = run(); this.database.exec("COMMIT"); return result; }
    catch (error) { try { this.database.exec("ROLLBACK"); } catch { /* preserve original error */ } throw error; }
  }
}
