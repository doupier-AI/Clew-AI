import { Fragment, useEffect, useState } from "react";
import type {
  AdminInviteClaimRow,
  WebsiteInviteCreateResult,
  WebsiteInviteRecord,
} from "@clew/capture-contracts";
import { websiteApi } from "../auth/website-session";
import { Icon, StatusBadge, Switch } from "../../components/ui";
import {
  DEFAULT_ADMIN_ANTI_ABUSE,
  formatCny,
  formatDateShort,
  type AdminBillingOverview,
  type AdminNavigateFn,
} from "./admin-types";

interface PolicyFormDraft {
  enabled: boolean;
  allowOverrunLastTask: boolean;
  guestAccessEnabled: boolean;
  antiAbuseEnabled: boolean;
  requirePow: boolean;
  dedupeDeviceNonce: boolean;
  dedupeFingerprint: boolean;
  trialCny: string;
  totalBudgetCny: string;
  emailBindBonusCny: string;
  powBaseDifficulty: string;
  powMaxDifficulty: string;
  maxGrantsPerIp: string;
  maxGrantsPerSubnet: string;
  windowHours: string;
}

function buildPolicyFormDraft(config: AdminBillingOverview["config"]): PolicyFormDraft {
  const aa = config.antiAbuse ?? DEFAULT_ADMIN_ANTI_ABUSE;
  return {
    enabled: Boolean(config.enabled),
    allowOverrunLastTask: Boolean(config.allowOverrunLastTask),
    guestAccessEnabled: config.guestAccessEnabled !== false,
    antiAbuseEnabled: Boolean(aa.enabled),
    requirePow: Boolean(aa.requirePow),
    dedupeDeviceNonce: Boolean(aa.dedupeDeviceNonce),
    dedupeFingerprint: Boolean(aa.dedupeFingerprint),
    trialCny: String(config.trialCny),
    totalBudgetCny: String(config.totalBudgetCny),
    emailBindBonusCny: String(config.emailBindBonusCny ?? 0),
    powBaseDifficulty: String(aa.powBaseDifficulty),
    powMaxDifficulty: String(aa.powMaxDifficulty),
    maxGrantsPerIp: String(aa.maxGrantsPerIp),
    maxGrantsPerSubnet: String(aa.maxGrantsPerSubnet),
    windowHours: String(aa.windowHours),
  };
}

function parseDraftNumber(
  raw: string,
  label: string,
  options: { min: number; max?: number; integer?: boolean },
): number {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error(`请填写${label}。`);
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) throw new Error(`${label}必须为有效数字。`);
  if (options.integer && !Number.isInteger(parsed)) throw new Error(`${label}必须为整数。`);
  if (parsed < options.min) throw new Error(`${label}不能小于 ${options.min}。`);
  if (options.max !== undefined && parsed > options.max) throw new Error(`${label}不能大于 ${options.max}。`);
  return parsed;
}

export interface AdminPolicyPageProps {
  data: AdminBillingOverview | null;
  invites: WebsiteInviteRecord[];
  busy: boolean;
  onSavePolicy: (payload: AdminBillingOverview["config"]) => Promise<void>;
  onRefreshInvites: () => Promise<void>;
  onNavigate: AdminNavigateFn;
}

export function AdminPolicyPage({
  data,
  invites,
  busy,
  onSavePolicy,
  onRefreshInvites,
  onNavigate,
}: AdminPolicyPageProps) {
  const [policyDraft, setPolicyDraft] = useState<PolicyFormDraft>(() =>
    data ? buildPolicyFormDraft(data.config) : buildPolicyFormDraft({
      trialCny: 0,
      totalBudgetCny: 0,
      enabled: false,
      emailBindBonusCny: 0,
      antiAbuse: DEFAULT_ADMIN_ANTI_ABUSE,
    }),
  );
  const [policyError, setPolicyError] = useState("");

  // Invite form state
  const [inviteLabel, setInviteLabel] = useState("");
  const [inviteGrantCny, setInviteGrantCny] = useState("2");
  const [inviteMaxUses, setInviteMaxUses] = useState("5");
  const [inviteExpireDays, setInviteExpireDays] = useState("30");
  const [inviteBusy, setInviteBusy] = useState(false);
  const [inviteFeedback, setInviteFeedback] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const [createdInvite, setCreatedInvite] = useState<WebsiteInviteCreateResult | null>(null);

  // Per-invite claimant expansion
  const [expandedInviteId, setExpandedInviteId] = useState<string | null>(null);
  const [claimsByInvite, setClaimsByInvite] = useState<Record<string, AdminInviteClaimRow[]>>({});
  const [loadingClaimsId, setLoadingClaimsId] = useState<string | null>(null);

  useEffect(() => {
    if (data) setPolicyDraft(buildPolicyFormDraft(data.config));
  }, [
    data?.config.enabled,
    data?.config.allowOverrunLastTask,
    data?.config.guestAccessEnabled,
    data?.config.trialCny,
    data?.config.totalBudgetCny,
    data?.config.emailBindBonusCny,
    data?.config.antiAbuse?.enabled,
    data?.config.antiAbuse?.requirePow,
    data?.config.antiAbuse?.dedupeDeviceNonce,
    data?.config.antiAbuse?.dedupeFingerprint,
    data?.config.antiAbuse?.powBaseDifficulty,
    data?.config.antiAbuse?.powMaxDifficulty,
    data?.config.antiAbuse?.maxGrantsPerIp,
    data?.config.antiAbuse?.maxGrantsPerSubnet,
    data?.config.antiAbuse?.windowHours,
  ]);

  async function toggleClaims(inviteId: string) {
    if (expandedInviteId === inviteId) {
      setExpandedInviteId(null);
      return;
    }
    setExpandedInviteId(inviteId);
    setLoadingClaimsId(inviteId);
    try {
      const res = await websiteApi<{ claims: AdminInviteClaimRow[] }>(
        `/v1/admin/invites/${encodeURIComponent(inviteId)}/claims`,
      );
      setClaimsByInvite((prev) => ({ ...prev, [inviteId]: res.claims }));
    } catch (cause) {
      setInviteFeedback({
        tone: "error",
        text: cause instanceof Error ? cause.message : "读取邀请领取明细失败。",
      });
    } finally {
      setLoadingClaimsId(null);
    }
  }

  if (!data) {
    return (
      <section className="adm-card" role="status">
        <p className="settings-note">正在读取额度与访问策略配置…</p>
      </section>
    );
  }

  return (
    <div className="settings-stack">
      {/* 1. 额度、防超额、访客入口与防白嫖策略 */}
      <section className="adm-card" aria-label="额度与预算策略">
        <div className="adm-card__head">
          <div>
            <h2 className="adm-card__title">额度、防超额与访问策略</h2>
            <p className="adm-card__desc">
              独立聚合全部关键全局开关与预算参数，无需滚动页面即可快速调整访客额度、邮箱首奖、全站预算上限、超额截断与防白嫖门槛。
            </p>
          </div>
          {data.emailBonusSummary ? (
            <span className="adm-status-chip">
              邮箱首奖累计已发 {data.emailBonusSummary.claimsCount} 人 · ¥{formatCny(data.emailBonusSummary.totalGrantedCny, 4)}
            </span>
          ) : null}
        </div>

        {policyError ? <p className="settings-banner settings-banner--error" role="alert">{policyError}</p> : null}

        <form
          className="settings-stack"
          onSubmit={(event) => {
            event.preventDefault();
            setPolicyError("");
            let payload: AdminBillingOverview["config"];
            try {
              const trialCny = parseDraftNumber(policyDraft.trialCny, "访客免费额度", { min: 0 });
              const totalBudgetCny = parseDraftNumber(policyDraft.totalBudgetCny, "全站累计免费预算", { min: 0 });
              const emailBindBonusCny = parseDraftNumber(policyDraft.emailBindBonusCny, "首次邮箱奖励", { min: 0 });
              const powBaseDifficulty = parseDraftNumber(policyDraft.powBaseDifficulty, "基础 PoW 难度", { min: 0, max: 20, integer: true });
              const powMaxDifficulty = parseDraftNumber(policyDraft.powMaxDifficulty, "最高动态 PoW 难度", { min: 0, max: 20, integer: true });
              if (powMaxDifficulty < powBaseDifficulty) {
                throw new Error("最高动态 PoW 难度不能低于基础难度。");
              }
              const maxGrantsPerIp = parseDraftNumber(policyDraft.maxGrantsPerIp, "单 IP 窗口领额上限", { min: 0, max: 10_000, integer: true });
              const maxGrantsPerSubnet = parseDraftNumber(policyDraft.maxGrantsPerSubnet, "同 /24 网段窗口领额上限", { min: 0, max: 50_000, integer: true });
              const windowHours = parseDraftNumber(policyDraft.windowHours, "IP / 网段统计窗口", { min: 1, max: 720, integer: true });
              payload = {
                ...data.config,
                enabled: policyDraft.enabled,
                allowOverrunLastTask: policyDraft.allowOverrunLastTask,
                guestAccessEnabled: policyDraft.guestAccessEnabled,
                trialCny,
                totalBudgetCny,
                emailBindBonusCny,
                antiAbuse: {
                  enabled: policyDraft.antiAbuseEnabled,
                  requirePow: policyDraft.requirePow,
                  dedupeDeviceNonce: policyDraft.dedupeDeviceNonce,
                  dedupeFingerprint: policyDraft.dedupeFingerprint,
                  powBaseDifficulty,
                  powMaxDifficulty,
                  maxGrantsPerIp,
                  maxGrantsPerSubnet,
                  windowHours,
                },
              };
            } catch (cause) {
              setPolicyError(cause instanceof Error ? cause.message : "策略配置参数无效。");
              return;
            }
            void onSavePolicy(payload);
          }}
        >
          <div className="admin-form-grid">
            <label className="admin-field">
              <span className="admin-field__label">访客免费额度（元/新访客）</span>
              <input
                className="settings-input"
                type="number"
                min="0"
                step="any"
                required
                value={policyDraft.trialCny}
                onChange={(event) => setPolicyDraft((prev) => ({ ...prev, trialCny: event.target.value }))}
              />
            </label>
            <label className="admin-field">
              <span className="admin-field__label">全站累计免费预算（元）</span>
              <input
                className="settings-input"
                type="number"
                min="0"
                step="any"
                required
                value={policyDraft.totalBudgetCny}
                onChange={(event) => setPolicyDraft((prev) => ({ ...prev, totalBudgetCny: event.target.value }))}
              />
            </label>
            <label className="admin-field">
              <span className="admin-field__label">首次邮箱奖励（元，默认 0）</span>
              <input
                className="settings-input"
                type="number"
                min="0"
                step="any"
                required
                value={policyDraft.emailBindBonusCny}
                onChange={(event) => setPolicyDraft((prev) => ({ ...prev, emailBindBonusCny: event.target.value }))}
              />
            </label>
          </div>

          <div className="settings-rows">
            <div className="settings-row settings-row--switch">
              <div className="settings-row__meta">
                <span className="settings-row__label">开放平台免费调用</span>
                <p className="settings-row__hint">
                  关闭后不再放行平台模型调用，用户已保存内容仍可阅读，且可自行配置个人 API Key。
                </p>
              </div>
              <div className="settings-row__control settings-row__control--end">
                <Switch
                  checked={policyDraft.enabled}
                  ariaLabel="开放平台免费调用"
                  disabled={!data.configured && !policyDraft.enabled}
                  onChange={(enabled) => setPolicyDraft((prev) => ({ ...prev, enabled }))}
                />
              </div>
            </div>

            <div className="settings-row settings-row--switch">
              <div className="settings-row__meta">
                <span className="settings-row__label">允许超额完成最后一次任务</span>
                <p className="settings-row__hint">
                  默认关闭（推荐）：三层严格防超额，余额不足立即停止；开启后仅在余额 &gt; 0 时允许完成最后一次对话或当前翻译批次，超额差额计入平台差额。
                </p>
              </div>
              <div className="settings-row__control settings-row__control--end">
                <Switch
                  checked={policyDraft.allowOverrunLastTask}
                  ariaLabel="允许超额完成最后一次任务"
                  onChange={(allowOverrunLastTask) =>
                    setPolicyDraft((prev) => ({ ...prev, allowOverrunLastTask }))
                  }
                />
              </div>
            </div>

            <div className="settings-row settings-row--switch">
              <div className="settings-row__meta">
                <span className="settings-row__label">开放访客匿名入口</span>
                <p className="settings-row__hint">
                  控制未登录新访客是否自动创建匿名会话；关闭后仍允许邮箱验证码登录/注册与专属邀请链接进入。
                </p>
              </div>
              <div className="settings-row__control settings-row__control--end">
                <Switch
                  checked={policyDraft.guestAccessEnabled}
                  ariaLabel="开放访客匿名入口"
                  onChange={(guestAccessEnabled) =>
                    setPolicyDraft((prev) => ({ ...prev, guestAccessEnabled }))
                  }
                />
              </div>
            </div>

            <div className="settings-row settings-row--switch">
              <div className="settings-row__meta">
                <span className="settings-row__label">启用访客免费额度防白嫖校验</span>
                <p className="settings-row__hint">
                  控制访客免费额度的四层校验（未通过时仍允许创建 ¥0 访客账号，不阻断共享 NAT）；首次邮箱奖励独立按可信域名、规范化邮箱摘要与指纹去重。
                </p>
              </div>
              <div className="settings-row__control settings-row__control--end">
                <Switch
                  checked={policyDraft.antiAbuseEnabled}
                  ariaLabel="启用访客免费额度防白嫖校验"
                  onChange={(antiAbuseEnabled) => setPolicyDraft((prev) => ({ ...prev, antiAbuseEnabled }))}
                />
              </div>
            </div>

            {policyDraft.antiAbuseEnabled ? (
              <>
                <div className="settings-row settings-row--switch">
                  <div className="settings-row__meta">
                    <span className="settings-row__label">要求 WebCrypto SHA-256 PoW 挑战</span>
                    <p className="settings-row__hint">
                      纯本地算力挑战（零外网依赖），根据同 IP/网段近期领额频次动态抬升难度。
                    </p>
                  </div>
                  <div className="settings-row__control settings-row__control--end">
                    <Switch
                      checked={policyDraft.requirePow}
                      ariaLabel="要求 WebCrypto SHA-256 PoW 挑战"
                      onChange={(requirePow) => setPolicyDraft((prev) => ({ ...prev, requirePow }))}
                    />
                  </div>
                </div>

                <div className="settings-row settings-row--switch">
                  <div className="settings-row__meta">
                    <span className="settings-row__label">设备标识（L1）与浏览器指纹（L2）去重</span>
                    <p className="settings-row__hint">
                      同设备或同浏览器指纹仅首次发放体验额度，服务端仅保存不可逆 HMAC-SHA256 摘要。
                    </p>
                  </div>
                  <div className="settings-row__control settings-row__control--end">
                    <div className="settings-row__inline">
                      <label className="settings-note" style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
                        <span>设备 L1</span>
                        <Switch
                          checked={policyDraft.dedupeDeviceNonce}
                          ariaLabel="设备标识去重"
                          onChange={(dedupeDeviceNonce) => setPolicyDraft((prev) => ({ ...prev, dedupeDeviceNonce }))}
                        />
                      </label>
                      <label className="settings-note" style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
                        <span>指纹 L2</span>
                        <Switch
                          checked={policyDraft.dedupeFingerprint}
                          ariaLabel="浏览器指纹去重"
                          onChange={(dedupeFingerprint) => setPolicyDraft((prev) => ({ ...prev, dedupeFingerprint }))}
                        />
                      </label>
                    </div>
                  </div>
                </div>

                <div className="admin-form-grid">
                  <label className="admin-field">
                    <span className="admin-field__label">基础 PoW 难度（0–20 bit）</span>
                    <input
                      className="settings-input"
                      type="number"
                      min="0"
                      max="20"
                      step="1"
                      required
                      value={policyDraft.powBaseDifficulty}
                      onChange={(event) => setPolicyDraft((prev) => ({ ...prev, powBaseDifficulty: event.target.value }))}
                    />
                  </label>
                  <label className="admin-field">
                    <span className="admin-field__label">最高动态 PoW 难度（0–20 bit）</span>
                    <input
                      className="settings-input"
                      type="number"
                      min="0"
                      max="20"
                      step="1"
                      required
                      value={policyDraft.powMaxDifficulty}
                      onChange={(event) => setPolicyDraft((prev) => ({ ...prev, powMaxDifficulty: event.target.value }))}
                    />
                  </label>
                  <label className="admin-field">
                    <span className="admin-field__label">单 IP 窗口领额上限（0 不限）</span>
                    <input
                      className="settings-input"
                      type="number"
                      min="0"
                      max="10000"
                      step="1"
                      required
                      value={policyDraft.maxGrantsPerIp}
                      onChange={(event) => setPolicyDraft((prev) => ({ ...prev, maxGrantsPerIp: event.target.value }))}
                    />
                  </label>
                  <label className="admin-field">
                    <span className="admin-field__label">同 /24 网段窗口领额上限（0 不限）</span>
                    <input
                      className="settings-input"
                      type="number"
                      min="0"
                      max="50000"
                      step="1"
                      required
                      value={policyDraft.maxGrantsPerSubnet}
                      onChange={(event) => setPolicyDraft((prev) => ({ ...prev, maxGrantsPerSubnet: event.target.value }))}
                    />
                  </label>
                  <label className="admin-field">
                    <span className="admin-field__label">IP / 网段统计窗口（小时）</span>
                    <input
                      className="settings-input"
                      type="number"
                      min="1"
                      max="720"
                      step="1"
                      required
                      value={policyDraft.windowHours}
                      onChange={(event) => setPolicyDraft((prev) => ({ ...prev, windowHours: event.target.value }))}
                    />
                  </label>
                </div>
              </>
            ) : null}
          </div>

          <div className="settings-foot">
            <div className="settings-foot__actions">
              <button type="submit" className="clew-ui-btn clew-ui-btn--primary" disabled={busy}>
                保存策略配置
              </button>
            </div>
          </div>
        </form>
      </section>

      {/* 2. 专属邀请链接（含领取用户明细下钻） */}
      <section className="adm-card" aria-label="专属邀请链接">
        <div className="adm-card__head">
          <div>
            <h2 className="adm-card__title">专属邀请链接（免注册体验通道）</h2>
            <p className="adm-card__desc">
              新访客打开专属链接即可免注册邮箱、免 PoW 获得体验额度；支持展开任意链接查看已领取账号明细、消费情况并一键进入用户档案。
            </p>
          </div>
        </div>

        <form
          className="settings-stack"
          onSubmit={(event) => {
            event.preventDefault();
            void (async () => {
              const label = inviteLabel.trim();
              if (!label) {
                setInviteFeedback({ tone: "error", text: "请填写邀请链接备注（如「2026 简历投递」）。" });
                return;
              }
              let grantCny: number;
              let maxUses: number;
              let expiresAt: string | null = null;
              try {
                grantCny = parseDraftNumber(inviteGrantCny, "单人赠送额度", { min: 0.000001, max: 10_000 });
                maxUses = parseDraftNumber(inviteMaxUses, "总使用人数上限", { min: 1, max: 10_000, integer: true });
                const expireDaysRaw = inviteExpireDays.trim();
                if (expireDaysRaw) {
                  const days = parseDraftNumber(expireDaysRaw, "有效天数", { min: 1, max: 3650, integer: true });
                  expiresAt = new Date(Date.now() + days * 86_400_000).toISOString();
                }
              } catch (cause) {
                setInviteFeedback({ tone: "error", text: cause instanceof Error ? cause.message : "请检查邀请链接参数。" });
                return;
              }
              setInviteBusy(true);
              setInviteFeedback(null);
              try {
                const created = await websiteApi<WebsiteInviteCreateResult>("/v1/admin/invites", "POST", {
                  label,
                  grantCny,
                  maxUses,
                  expiresAt,
                });
                setCreatedInvite(created);
                setInviteLabel("");
                await onRefreshInvites();
                setInviteFeedback({ tone: "ok", text: "已生成专属邀请链接，请及时复制保存（完整口令仅展示本次）。" });
              } catch (cause) {
                setInviteFeedback({ tone: "error", text: cause instanceof Error ? cause.message : "生成邀请链接失败。" });
              } finally {
                setInviteBusy(false);
              }
            })();
          }}
        >
          <div className="admin-form-grid">
            <label className="admin-field">
              <span className="admin-field__label">用途备注</span>
              <input
                className="settings-input"
                type="text"
                maxLength={80}
                placeholder="如：2026 简历投递 / 内测分享"
                value={inviteLabel}
                onChange={(event) => setInviteLabel(event.target.value)}
              />
            </label>
            <label className="admin-field">
              <span className="admin-field__label">单人赠送额度（元）</span>
              <input
                className="settings-input"
                type="number"
                min="0.01"
                step="any"
                required
                value={inviteGrantCny}
                onChange={(event) => setInviteGrantCny(event.target.value)}
              />
            </label>
            <label className="admin-field">
              <span className="admin-field__label">总使用人数上限</span>
              <input
                className="settings-input"
                type="number"
                min="1"
                max="10000"
                step="1"
                required
                value={inviteMaxUses}
                onChange={(event) => setInviteMaxUses(event.target.value)}
              />
            </label>
            <label className="admin-field">
              <span className="admin-field__label">有效天数（留空不过期）</span>
              <input
                className="settings-input"
                type="number"
                min="1"
                max="3650"
                step="1"
                placeholder="30"
                value={inviteExpireDays}
                onChange={(event) => setInviteExpireDays(event.target.value)}
              />
            </label>
          </div>
          <div className="settings-foot">
            <div className="settings-foot__actions">
              <button type="submit" className="clew-ui-btn clew-ui-btn--primary" disabled={inviteBusy}>
                {inviteBusy ? "生成中…" : "生成专属邀请链接"}
              </button>
            </div>
          </div>
        </form>

        {inviteFeedback ? (
          <p
            className={`settings-banner ${inviteFeedback.tone === "error" ? "settings-banner--error" : "settings-banner--ok"}`}
            role={inviteFeedback.tone === "error" ? "alert" : "status"}
          >
            {inviteFeedback.text}
          </p>
        ) : null}

        {createdInvite ? (
          <div className="settings-banner settings-banner--ok" role="status">
            <div style={{ display: "flex", flexDirection: "column", gap: "8px", width: "100%" }}>
              <strong>新生成的专属邀请链接（完整口令仅展示本次）：</strong>
              <div className="settings-row__inline" style={{ flexWrap: "wrap", gap: "8px" }}>
                <code style={{ wordBreak: "break-all", fontFamily: "var(--font-mono)" }}>{createdInvite.shareUrl}</code>
                <button
                  type="button"
                  className="clew-ui-btn clew-ui-btn--secondary"
                  onClick={() => {
                    if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) {
                      setInviteFeedback({ tone: "error", text: "当前环境不支持自动复制，请手动选中上方链接复制。" });
                      return;
                    }
                    void navigator.clipboard.writeText(createdInvite.shareUrl).then(
                      () => setInviteFeedback({ tone: "ok", text: "已复制专属邀请链接到剪贴板。" }),
                      () => setInviteFeedback({ tone: "error", text: "无法自动复制，请手动选中上方链接复制。" }),
                    );
                  }}
                >
                  <Icon name="copy" size={14} />
                  <span>复制链接</span>
                </button>
              </div>
            </div>
          </div>
        ) : null}

        <div className="admin-table-wrap">
          <table className="admin-table">
            <thead>
              <tr>
                <th>备注</th>
                <th>口令前缀</th>
                <th>单人额度</th>
                <th>已领 / 上限</th>
                <th>有效期</th>
                <th>状态</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {invites.length === 0 ? (
                <tr><td colSpan={7}>尚未创建专属邀请链接。</td></tr>
              ) : (
                invites.map((item) => {
                  const expired = Boolean(item.expiresAt && Date.parse(item.expiresAt) <= Date.now());
                  const exhausted = item.usedCount >= item.maxUses;
                  const statusLabel = !item.enabled ? "已停用" : expired ? "已过期" : exhausted ? "已领完" : "生效中";
                  const statusTone = item.active ? "success" : !item.enabled ? "danger" : "neutral";
                  const isExpanded = expandedInviteId === item.id;
                  const claims = claimsByInvite[item.id] ?? [];
                  return (
                    <Fragment key={item.id}>
                      <tr>
                        <td><strong>{item.label}</strong></td>
                        <td className="adm-mono">{item.codePrefix}…</td>
                        <td className="adm-num">¥{formatCny(item.grantCny)}</td>
                        <td className="adm-num">{item.usedCount} / {item.maxUses}</td>
                        <td>{item.expiresAt ? formatDateShort(item.expiresAt) : "永不过期"}</td>
                        <td><StatusBadge tone={statusTone}>{statusLabel}</StatusBadge></td>
                        <td>
                          <div className="settings-row__inline" style={{ gap: "6px" }}>
                            <button
                              type="button"
                              className="clew-ui-btn clew-ui-btn--ghost"
                              onClick={() => void toggleClaims(item.id)}
                            >
                              {isExpanded ? "收起明细" : `领取用户 (${item.usedCount})`}
                            </button>
                            <button
                              type="button"
                              className="clew-ui-btn clew-ui-btn--secondary"
                              disabled={inviteBusy}
                              onClick={() => {
                                void (async () => {
                                  setInviteBusy(true);
                                  setInviteFeedback(null);
                                  try {
                                    await websiteApi(`/v1/admin/invites/${encodeURIComponent(item.id)}`, "PATCH", {
                                      enabled: !item.enabled,
                                    });
                                    if (item.enabled && createdInvite?.invite.id === item.id) {
                                      setCreatedInvite(null);
                                    }
                                    await onRefreshInvites();
                                    setInviteFeedback({
                                      tone: "ok",
                                      text: item.enabled ? `已停用邀请链接「${item.label}」。` : `已重新启用邀请链接「${item.label}」。`,
                                    });
                                  } catch (cause) {
                                    setInviteFeedback({ tone: "error", text: cause instanceof Error ? cause.message : "更新邀请链接状态失败。" });
                                  } finally {
                                    setInviteBusy(false);
                                  }
                                })();
                              }}
                            >
                              {item.enabled ? "停用" : "重新启用"}
                            </button>
                          </div>
                        </td>
                      </tr>
                      {isExpanded ? (
                        <tr>
                          <td colSpan={7}>
                            <div style={{ padding: "8px 4px" }}>
                              {loadingClaimsId === item.id ? (
                                <p className="settings-note">正在读取该邀请链接的领取用户…</p>
                              ) : claims.length === 0 ? (
                                <p className="settings-note">暂无用户通过该链接领取额度。</p>
                              ) : (
                                <table className="admin-table">
                                  <thead>
                                    <tr>
                                      <th>领取账号</th>
                                      <th>状态</th>
                                      <th>赠送额</th>
                                      <th>已消费</th>
                                      <th>调用次数</th>
                                      <th>领取时间</th>
                                    </tr>
                                  </thead>
                                  <tbody>
                                    {claims.map((c) => (
                                      <tr key={c.id}>
                                        <td>
                                          <button
                                            type="button"
                                            className="admin-inline-link"
                                            onClick={() => onNavigate({ tab: "user", userId: c.userId })}
                                          >
                                            {c.email ?? c.accountLabel}
                                          </button>
                                          <div className="adm-mono">{c.userId}</div>
                                        </td>
                                        <td>
                                          <StatusBadge tone={c.status === "active" ? "success" : c.status === "disabled" ? "danger" : "neutral"}>
                                            {c.status === "active" ? "正常" : c.status === "disabled" ? "已停用" : "已注销"}
                                          </StatusBadge>
                                        </td>
                                        <td className="adm-num">¥{formatCny(c.grantedCny, 4)}</td>
                                        <td className="adm-num">¥{formatCny(c.spentCny, 4)}</td>
                                        <td className="adm-num">{c.requestCount}</td>
                                        <td>{formatDateShort(c.claimedAt)}</td>
                                      </tr>
                                    ))}
                                  </tbody>
                                </table>
                              )}
                            </div>
                          </td>
                        </tr>
                      ) : null}
                    </Fragment>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
