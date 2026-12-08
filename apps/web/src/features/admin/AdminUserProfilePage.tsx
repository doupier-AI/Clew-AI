import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  AdminAuditSessionSummary,
  AdminGlobalSearchResult,
  AdminUserProfileResponse,
} from "@clew/capture-contracts";
import type { EChartsCoreOption } from "echarts/core";
import { websiteApi } from "../auth/website-session";
import { Icon, StatusBadge } from "../../components/ui";
import {
  formatCallPurpose,
  formatTelemetryEvent,
  getTrialGrantDecisionMeta,
} from "../settings/usage-labels";
import { WebsiteUsageAdmin } from "../settings/WebsiteUsageAdmin";
import { ADMIN_CHART_PALETTE, AdminEChart } from "./AdminEChart";
import { AdminSessionTreeInspector } from "./AdminSessionTreeInspector";
import {
  formatBillingAdjustmentKind,
  formatCny,
  formatCompactNumber,
  formatDateShort,
  formatDateTime,
  formatPercent,
  type AdminAccountRow,
  type AdminNavigateFn,
} from "./admin-types";

export interface AdminUserProfilePageProps {
  userId?: string;
  currentAdminUserId: string;
  topAccounts?: Array<{
    userId: string;
    email: string | null;
    requests: number;
    spendCny: number;
  }>;
  busy?: boolean;
  refreshSignal?: number;
  onNavigate: AdminNavigateFn;
  onOpenQuota: (user: AdminAccountRow) => void;
  onToggleStatus: (user: AdminAccountRow) => void;
  onReconciled?: () => Promise<void>;
}

type ProfileSubTab = "sessions" | "usage" | "ledger" | "features";

export function AdminUserProfilePage({
  userId,
  currentAdminUserId,
  topAccounts = [],
  busy = false,
  refreshSignal = 0,
  onNavigate,
  onOpenQuota,
  onToggleStatus,
  onReconciled,
}: AdminUserProfilePageProps) {
  const [pickerQuery, setPickerQuery] = useState("");
  const [pickerResults, setPickerResults] = useState<AdminGlobalSearchResult["accounts"]>([]);
  const [pickerLoading, setPickerLoading] = useState(false);

  const [profile, setProfile] = useState<AdminUserProfileResponse | null>(null);
  const [sessions, setSessions] = useState<AdminAuditSessionSummary[]>([]);
  const [sessionsLoaded, setSessionsLoaded] = useState(false);
  const [sessionsError, setSessionsError] = useState("");
  const [loading, setLoading] = useState(Boolean(userId));
  const [loadedUserId, setLoadedUserId] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [subTab, setSubTab] = useState<ProfileSubTab>("sessions");
  const [inspectSession, setInspectSession] = useState<{ sessionId: string; nodeId?: string } | null>(null);
  const profileSeqRef = useRef(0);
  const pickerSeqRef = useRef(0);
  const prevUserIdRef = useRef<string | undefined>(userId);

  // User picker search when no userId selected
  useEffect(() => {
    if (userId) {
      pickerSeqRef.current += 1;
      setPickerLoading(false);
      return;
    }
    const trimmed = pickerQuery.trim();
    if (trimmed.length < 2) {
      pickerSeqRef.current += 1;
      setPickerResults([]);
      setPickerLoading(false);
      return;
    }
    const seq = ++pickerSeqRef.current;
    const timer = window.setTimeout(() => {
      setPickerLoading(true);
      void websiteApi<AdminGlobalSearchResult>(`/v1/admin/search?q=${encodeURIComponent(trimmed)}`)
        .then((res) => {
          if (pickerSeqRef.current !== seq) return;
          setPickerResults(res.accounts);
        })
        .catch(() => {
          if (pickerSeqRef.current !== seq) return;
          setPickerResults([]);
        })
        .finally(() => {
          if (pickerSeqRef.current === seq) setPickerLoading(false);
        });
    }, 220);
    return () => window.clearTimeout(timer);
  }, [userId, pickerQuery]);

  const loadProfile = useCallback(async () => {
    const seq = ++profileSeqRef.current;
    if (!userId) {
      setProfile(null);
      setSessions([]);
      setSessionsLoaded(false);
      setSessionsError("");
      setInspectSession(null);
      setError("");
      setLoading(false);
      setLoadedUserId("");
      return;
    }
    if (prevUserIdRef.current !== userId) {
      prevUserIdRef.current = userId;
      setProfile(null);
      setSessions([]);
      setInspectSession(null);
      setNotice("");
    }
    setLoading(true);
    setError("");
    setSessionsError("");
    setSessionsLoaded(false);
    try {
      const [profResult, sessResult] = await Promise.allSettled([
        websiteApi<AdminUserProfileResponse>(`/v1/admin/users/${encodeURIComponent(userId)}/profile`),
        websiteApi<{ sessions: AdminAuditSessionSummary[] }>(`/v1/admin/users/${encodeURIComponent(userId)}/sessions`),
      ]);
      if (profileSeqRef.current !== seq) return;
      if (profResult.status === "rejected") {
        throw profResult.reason;
      }
      setProfile(profResult.value);
      if (sessResult.status === "fulfilled") {
        setSessions(sessResult.value.sessions);
        setSessionsError("");
      } else {
        setSessions([]);
        setSessionsError(sessResult.reason instanceof Error ? sessResult.reason.message : "读取用户会话列表失败。");
      }
      setSessionsLoaded(true);
    } catch (cause) {
      if (profileSeqRef.current !== seq) return;
      setError(cause instanceof Error ? cause.message : "读取单用户档案失败。");
    } finally {
      if (profileSeqRef.current === seq) {
        setLoading(false);
        setLoadedUserId(userId);
      }
    }
  }, [userId, refreshSignal]);

  useEffect(() => {
    void loadProfile();
  }, [loadProfile]);

  const activityChartOption: EChartsCoreOption = useMemo(() => {
    const pts = profile?.activitySeries ?? [];
    return {
      animationDuration: 240,
      tooltip: {
        trigger: "axis",
        backgroundColor: "#202426",
        borderColor: "#333637",
        textStyle: { color: "#eceff1", fontSize: 12 },
      },
      legend: {
        top: 0,
        left: 0,
        itemWidth: 12,
        itemHeight: 8,
        textStyle: { color: ADMIN_CHART_PALETTE.muted, fontSize: 11.5 },
      },
      grid: { top: 54, left: 42, right: 48, bottom: 26 },
      xAxis: {
        type: "category",
        data: pts.map((p) => p.date),
        axisLine: { lineStyle: { color: ADMIN_CHART_PALETTE.line } },
        axisLabel: { color: ADMIN_CHART_PALETTE.muted, fontSize: 11 },
      },
      yAxis: [
        {
          type: "value",
          name: "次数",
          nameGap: 14,
          nameTextStyle: { color: ADMIN_CHART_PALETTE.muted, fontSize: 11 },
          splitLine: { lineStyle: { color: ADMIN_CHART_PALETTE.line, type: "dashed" } },
          axisLabel: { color: ADMIN_CHART_PALETTE.muted, fontSize: 11 },
        },
        {
          type: "value",
          name: "支出 ¥",
          nameGap: 14,
          nameTextStyle: { color: ADMIN_CHART_PALETTE.muted, fontSize: 11 },
          splitLine: { show: false },
          axisLabel: { color: ADMIN_CHART_PALETTE.muted, fontSize: 11, formatter: "¥{value}" },
        },
      ],
      series: [
        {
          name: "调用次数",
          type: "bar",
          barMaxWidth: 18,
          itemStyle: { color: ADMIN_CHART_PALETTE.forkSoft, borderColor: ADMIN_CHART_PALETTE.fork, borderWidth: 1 },
          data: pts.map((p) => p.requests),
        },
        {
          name: "问答轮次",
          type: "line",
          smooth: 0.2,
          symbolSize: 5,
          lineStyle: { width: 2, color: ADMIN_CHART_PALETTE.success },
          itemStyle: { color: ADMIN_CHART_PALETTE.success },
          data: pts.map((p) => p.turns),
        },
        {
          name: "支出 (¥)",
          type: "line",
          yAxisIndex: 1,
          smooth: 0.2,
          symbolSize: 5,
          lineStyle: { width: 2, color: ADMIN_CHART_PALETTE.accent },
          itemStyle: { color: ADMIN_CHART_PALETTE.accent },
          data: pts.map((p) => Number(p.spendCny.toFixed(4))),
        },
      ],
    };
  }, [profile]);

  if (!userId) {
    return (
      <div className="settings-stack">
        <section className="adm-card" aria-label="选择目标用户档案">
          <div className="adm-card__head">
            <div>
              <h2 className="adm-card__title">单用户 360° 档案查询</h2>
              <p className="adm-card__desc">
                输入邮箱、userId、taskId、requestId、设备码或指纹码，快速定位并查看该用户的钱包、防白嫖关联、工作空间规模、全历史会话树与调用明细。
              </p>
            </div>
          </div>

          <div className="adm-search-input-wrap" style={{ maxWidth: "520px" }}>
            <Icon name="search" size={14} className="adm-search-input-wrap__icon" />
            <input
              type="search"
              className="adm-search-input-wrap__input"
              aria-label="检索用户进入档案"
              placeholder="输入邮箱 / userId / taskId / requestId / 设备码（至少 2 字符）…"
              value={pickerQuery}
              onChange={(event) => setPickerQuery(event.target.value)}
            />
          </div>

          {pickerLoading ? <p className="settings-note">正在检索匹配账号…</p> : null}

          {pickerResults.length > 0 ? (
            <div className="admin-table-wrap">
              <table className="admin-table">
                <thead>
                  <tr>
                    <th>账号</th>
                    <th>状态</th>
                    <th>调用次</th>
                    <th>累计消耗</th>
                    <th>操作</th>
                  </tr>
                </thead>
                <tbody>
                  {pickerResults.map((acc) => (
                    <tr
                      key={acc.userId}
                      className="adm-clickable-row"
                      onClick={() => onNavigate({ tab: "user", userId: acc.userId })}
                    >
                      <td>
                        <strong>{acc.email ?? acc.accountLabel}</strong>
                        <div className="adm-mono">{acc.userId}</div>
                      </td>
                      <td>
                        <StatusBadge tone={acc.status === "active" ? "success" : acc.status === "disabled" ? "danger" : "neutral"}>
                          {acc.status === "active" ? "正常" : acc.status === "disabled" ? "已停用" : "已注销"}
                        </StatusBadge>
                      </td>
                      <td className="adm-num">{acc.requestCount}</td>
                      <td className="adm-num">¥{formatCny(acc.spentCny, 4)}</td>
                      <td>
                        <button
                          type="button"
                          className="clew-ui-btn clew-ui-btn--secondary clew-ui-btn--sm"
                          onClick={(e) => { e.stopPropagation(); onNavigate({ tab: "user", userId: acc.userId }); }}
                        >
                          查看档案 →
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}

          {topAccounts.length > 0 ? (
            <div>
              <h3 className="admin-model-fieldset__title" style={{ marginBottom: "8px" }}>近期高消耗账号快捷入口</h3>
              <div className="admin-table-wrap">
                <table className="admin-table">
                  <thead>
                    <tr>
                      <th>账号</th>
                      <th>调用次</th>
                      <th>区间支出</th>
                      <th>操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {topAccounts.slice(0, 8).map((acc) => (
                      <tr
                        key={acc.userId}
                        className="adm-clickable-row"
                        onClick={() => onNavigate({ tab: "user", userId: acc.userId })}
                      >
                        <td>
                          <strong>{acc.email ?? `访客 ${acc.userId.slice(0, 12)}`}</strong>
                          <div className="adm-mono">{acc.userId}</div>
                        </td>
                        <td className="adm-num">{acc.requests}</td>
                        <td className="adm-num">¥{formatCny(acc.spendCny, 4)}</td>
                        <td>
                          <button
                            type="button"
                            className="clew-ui-btn clew-ui-btn--secondary clew-ui-btn--sm"
                            onClick={(e) => { e.stopPropagation(); onNavigate({ tab: "user", userId: acc.userId }); }}
                          >
                            进入档案 →
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          ) : null}
        </section>
      </div>
    );
  }

  if ((loading || loadedUserId !== userId) && !profile && !error) {
    return (
      <section className="adm-card" role="status">
        <p className="settings-note">正在聚合该账号的 360° 档案、工作空间统计与关联设备信息…</p>
      </section>
    );
  }

  if (error || !profile) {
    return (
      <section className="adm-card">
        <p className="settings-banner settings-banner--error" role="alert">{error || "未找到该用户档案。"}</p>
        <div>
          <button type="button" className="clew-ui-btn clew-ui-btn--secondary" onClick={() => onNavigate({ tab: "accounts" })}>
            返回账号列表
          </button>
        </div>
      </section>
    );
  }

  const acc = profile.account;
  const isDeleted = acc.status === "deleted" || acc.status === "deleting";
  const grantMeta = getTrialGrantDecisionMeta(profile.antiAbuse?.decision);
  const ws = profile.workspaceSummary;
  const accountRowForAction: AdminAccountRow = {
    userId: acc.userId,
    email: acc.email,
    role: acc.role,
    status: acc.status,
    createdAt: acc.createdAt,
    lastActiveAt: acc.lastActiveAt,
    accountType: acc.accountType,
    hasPersonalProvider: acc.hasPersonalProvider,
    wallet: profile.wallet,
  };

  return (
    <div className="settings-stack">
      {notice ? <p className="settings-banner settings-banner--ok" role="status">{notice}</p> : null}

      {/* 顶部身份与风控 Hero */}
      <section className="adm-profile-hero" aria-label="单用户身份与风控概览">
        <div className="adm-profile-hero__identity">
          <div className="adm-profile-hero__title-row">
            <button
              type="button"
              className="clew-ui-btn clew-ui-btn--ghost"
              onClick={() => onNavigate({ tab: "accounts" })}
            >
              <Icon name="arrow-left" size={14} />
              <span>账号列表</span>
            </button>
            <h2 className="adm-profile-hero__title">
              {acc.email ?? acc.accountLabel}
            </h2>
            <StatusBadge tone={acc.status === "active" ? "success" : isDeleted ? "neutral" : "danger"} dot={acc.status === "active"}>
              {acc.status === "active" ? "正常" : acc.status === "disabled" ? "已停用" : acc.status === "deleting" ? "注销中" : "已注销"}
            </StatusBadge>
            <StatusBadge tone={acc.accountType === "email" ? "accent" : "neutral"}>
              {acc.accountType === "email" ? "邮箱账号" : acc.accountType === "deleted" ? "已注销" : "访客账号"}
            </StatusBadge>
            {acc.role === "admin" ? <StatusBadge tone="accent">管理员</StatusBadge> : null}
            {acc.hasPersonalProvider ? <StatusBadge tone="success">已配个人 Key</StatusBadge> : null}
            {grantMeta ? <StatusBadge tone={grantMeta.tone}>{grantMeta.label}</StatusBadge> : null}
          </div>

          <div className="adm-profile-hero__chips">
            <button
              type="button"
              className="adm-chip-btn"
              title="点击复制完整 userId"
              onClick={() => {
                void navigator.clipboard?.writeText(acc.userId).then(
                  () => setNotice(`已复制 userId: ${acc.userId}`),
                  () => undefined,
                );
              }}
            >
              <Icon name="copy" size={12} />
              <span>userId: {acc.userId}</span>
            </button>
            <span>注册 {formatDateTime(acc.createdAt)}</span>
            <span>· 最近活跃 {acc.lastActiveAt ? formatDateShort(acc.lastActiveAt) : "暂无调用"}</span>
            <span>· 活跃登录会话 {acc.activeSessionsCount}</span>
            {profile.antiAbuse?.deviceTag || profile.antiAbuse?.fingerprintTag ? (
              <span className="adm-mono">
                · 设备 {profile.antiAbuse.deviceTag ?? "—"} / 指纹 {profile.antiAbuse.fingerprintTag ?? "—"}
              </span>
            ) : null}
            {profile.inviteClaim ? (
              <StatusBadge tone="success">
                邀请来源：{profile.inviteClaim.inviteLabel} (+¥{formatCny(profile.inviteClaim.grantedCny, 2)})
              </StatusBadge>
            ) : null}
            {profile.emailBonus ? (
              <StatusBadge tone="success">
                邮箱首奖 +¥{formatCny(profile.emailBonus.grantedCny, 2)} ({formatDateShort(profile.emailBonus.claimedAt)})
              </StatusBadge>
            ) : null}
            {acc.deletion ? (
              <StatusBadge tone="danger">
                注销时间 {formatDateShort(acc.deletion.completedAt ?? acc.deletion.createdAt)}
              </StatusBadge>
            ) : null}
          </div>
        </div>

        <div className="adm-profile-hero__actions">
          <button
            type="button"
            className="clew-ui-btn clew-ui-btn--secondary"
            disabled={busy || isDeleted}
            onClick={() => onOpenQuota(accountRowForAction)}
          >
            手动调额
          </button>
          <button
            type="button"
            className={`clew-ui-btn ${acc.status === "active" ? "clew-ui-btn--danger-outline" : "clew-ui-btn--secondary"}`}
            disabled={busy || isDeleted || acc.userId === currentAdminUserId}
            onClick={() => onToggleStatus(accountRowForAction)}
          >
            {acc.status === "active" ? "停用账号" : "恢复账号"}
          </button>
          <button
            type="button"
            className="clew-ui-btn clew-ui-btn--ghost"
            onClick={() => onNavigate({ tab: "conversations", userId: acc.userId })}
          >
            在问答审计中查看
          </button>
          <button
            type="button"
            className="clew-ui-btn clew-ui-btn--ghost"
            onClick={() => onNavigate({ tab: "usage", userId: acc.userId })}
          >
            在费用对账中查看
          </button>
        </div>
      </section>

      {/* 4 大核心 KPI 卡 */}
      <div className="adm-kpi-grid">
        <div className="adm-kpi-card">
          <span className="adm-kpi-card__label">平台免费钱包剩余</span>
          <span className="adm-kpi-card__value">¥{formatCny(profile.wallet.availableCny, 4)}</span>
          <span className="adm-kpi-card__sub">
            赠送 ¥{formatCny(profile.wallet.grantedCny, 4)} · 已扣 ¥{formatCny(profile.wallet.spentCny, 4)}
            {profile.wallet.reservedCny > 0 ? ` · 预留 ¥${formatCny(profile.wallet.reservedCny, 4)}` : ""}
          </span>
        </div>

        <div className="adm-kpi-card">
          <span className="adm-kpi-card__label">全通道调用总计</span>
          <span className="adm-kpi-card__value">{profile.usageSummary.totalRequests.toLocaleString("zh-CN")}</span>
          <span className="adm-kpi-card__sub">
            平台 {profile.usageSummary.platformRequests} · 个人 Key {profile.usageSummary.personalRequests} · 订阅 {profile.usageSummary.subscriptionRequests} · 失败 {profile.usageSummary.failedRequests}
          </span>
        </div>

        <div className="adm-kpi-card">
          <span className="adm-kpi-card__label">Token 吞吐与缓存命中率</span>
          <span className="adm-kpi-card__value">
            {formatPercent(profile.usageSummary.weightedCacheHitRate)}
          </span>
          <span className="adm-kpi-card__sub">
            输入 {formatCompactNumber(profile.usageSummary.totalInputTokens)} (命中 {formatCompactNumber(profile.usageSummary.totalCacheHitTokens)}) · 输出 {formatCompactNumber(profile.usageSummary.totalOutputTokens)}
          </span>
        </div>

        <div className="adm-kpi-card">
          <span className="adm-kpi-card__label">个人工作空间资产</span>
          <span className="adm-kpi-card__value">
            {ws?.available ? `${ws.sessionsTotal} 会话 / ${ws.nodesTotal} 节点` : "不可用"}
          </span>
          <span className="adm-kpi-card__sub">
            {ws?.available
              ? `活跃 ${ws.sessionsActive} · 归档 ${ws.sessionsArchived} · 回收站 ${ws.sessionsTrashed} · 文档 ${ws.documentsCount} · 标记 ${ws.marksCount} · 脑云 ${ws.knowledgeUnitsCount}`
              : "该账号已注销或尚未初始化本地内容库"}
          </span>
        </div>
      </div>

      {/* 个人模型配置（零密钥）+ 同设备/指纹关联账号 + 活跃趋势 */}
      <div className="adm-grid-2">
        <section className="adm-card" aria-label="用户活跃趋势">
          <div className="adm-card__head">
            <div>
              <h3 className="adm-card__title">用户每日活跃、调用与消耗趋势</h3>
              <p className="adm-card__desc">汇总该账号全渠道每日请求数、问答轮次与供应商支出。</p>
            </div>
          </div>
          <AdminEChart
            option={activityChartOption}
            height={230}
            empty={(profile.activitySeries?.length ?? 0) === 0}
            emptyText="该账号暂无历史活跃趋势点。"
            ariaLabel="单用户每日活跃与支出趋势图"
          />
        </section>

        <div className="settings-stack">
          <section className="adm-card" aria-label="同设备与同指纹关联账号">
            <div className="adm-card__head">
              <div>
                <h3 className="adm-card__title">同设备 / 同浏览器指纹关联账号（{profile.relatedAccounts.length}）</h3>
                <p className="adm-card__desc">按不可逆 HMAC 摘要自动发现可能为同一人/同一设备的历史账号，点击可一键跳转对照。</p>
              </div>
            </div>
            {profile.relatedAccounts.length === 0 ? (
              <p className="settings-note">未发现共享设备码或浏览器指纹的其他账号。</p>
            ) : (
              <div className="admin-table-wrap">
                <table className="admin-table">
                  <thead>
                    <tr>
                      <th>关联账号</th>
                      <th>关联维度</th>
                      <th>状态</th>
                      <th>调用 / 消费</th>
                    </tr>
                  </thead>
                  <tbody>
                    {profile.relatedAccounts.map((rel) => (
                      <tr
                        key={rel.userId}
                        className="adm-clickable-row"
                        onClick={() => onNavigate({ tab: "user", userId: rel.userId })}
                      >
                        <td>
                          <strong>{rel.email ?? rel.accountLabel}</strong>
                          <div className="adm-mono">{rel.userId.slice(0, 14)}</div>
                        </td>
                        <td>
                          <StatusBadge tone={rel.matchType === "both" ? "danger" : "accent"}>
                            {rel.matchType === "both" ? "同设备 + 同指纹" : rel.matchType === "device" ? "同设备存储" : "同浏览器指纹"}
                          </StatusBadge>
                        </td>
                        <td>{rel.status === "active" ? "正常" : rel.status === "disabled" ? "已停用" : "已注销"}</td>
                        <td className="adm-num">{rel.requestCount} 次 · ¥{formatCny(rel.spentCny, 4)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {ws?.available ? (
            <section className="adm-card" aria-label="个人模型提供方与路由配置">
              <div className="adm-card__head">
                <div>
                  <h3 className="adm-card__title">个人模型配置与三槽位路由（零密钥元数据）</h3>
                </div>
              </div>
              <div className="adm-kv-grid">
                <div className="adm-kv-item">
                  <span className="adm-kv-item__k">已配置个人提供方 ({ws.personalProviders.length})</span>
                  <span className="adm-kv-item__v">
                    {ws.personalProviders.length === 0
                      ? "无（仅使用平台免费额度）"
                      : ws.personalProviders.map((p) => `${p.displayName} (${p.providerId}/${p.model}${p.enabled ? "" : " · 禁用"})`).join("；")}
                  </span>
                </div>
                <div className="adm-kv-item">
                  <span className="adm-kv-item__k">节点形态分布</span>
                  <span className="adm-kv-item__v">
                    主线 {ws.nodesByKind.root ?? 0} · 焦点 {ws.nodesByKind.focus ?? 0} · 分支 {ws.nodesByKind.fork ?? 0} · 发散 {ws.nodesByKind.divergent ?? 0}
                  </span>
                </div>
              </div>
            </section>
          ) : null}
        </div>
      </div>

      {/* 底部 4 个子页签 */}
      <section className="adm-card" aria-label="单用户深度数据视图">
        <div className="adm-cat-tabs" role="tablist" aria-label="用户档案子页签">
          {[
            { id: "sessions" as const, label: `会话与节点树 (${sessions.length})` },
            { id: "usage" as const, label: `费用与调用记录 (${profile.usageSummary.totalRequests})` },
            { id: "ledger" as const, label: `额度与调账流水 (${profile.recentAdjustments.length + profile.recentBillingAdjustments.length})` },
            { id: "features" as const, label: `功能采用与模型分布 (${profile.featureAdoption.length})` },
          ].map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={subTab === t.id}
              className={`adm-cat-tab${subTab === t.id ? " is-active" : ""}`}
              onClick={() => setSubTab(t.id)}
            >
              {t.label}
            </button>
          ))}
        </div>

        {subTab === "sessions" ? (
          <div className="settings-stack">
            {sessionsError ? (
              <p className="settings-banner settings-banner--error" role="alert">{sessionsError}</p>
            ) : null}
            <div className="admin-table-wrap">
              <table className="admin-table">
                <thead>
                  <tr>
                    <th>会话标题 / 预览</th>
                    <th>节点 / 对话 / 划词</th>
                    <th>渠道 / 模型</th>
                    <th>最近活动</th>
                    <th>来源</th>
                    <th>操作</th>
                  </tr>
                </thead>
                <tbody>
                  {!sessionsLoaded ? (
                    <tr><td colSpan={6}>正在加载该用户全历史会话列表…</td></tr>
                  ) : sessions.length === 0 ? (
                    <tr><td colSpan={6}>{sessionsError ? "会话列表加载失败，请重试。" : "该账号暂无可浏览的历史会话。"}</td></tr>
                  ) : (
                    sessions.map((s) => (
                      <tr
                        key={s.sessionId}
                        className="adm-clickable-row"
                        onClick={() => setInspectSession({ sessionId: s.sessionId })}
                      >
                        <td>
                          <strong>{s.title || "未命名会话"}</strong>
                          <div className="settings-note">{s.latestPromptPreview || s.sessionId}</div>
                        </td>
                        <td className="adm-num">
                          {s.nodeCount} 节点 · {s.directChatCount} 对话 · {s.explanationCount} 划词
                        </td>
                        <td className="adm-mono">
                          {s.models.slice(0, 2).join(", ") || "—"}
                        </td>
                        <td style={{ whiteSpace: "nowrap" }}>{formatDateShort(s.lastSubmittedAt)}</td>
                        <td>
                          <StatusBadge tone={s.hasLiveWorkspace ? "success" : "neutral"}>
                            {s.hasLiveWorkspace ? "工作区现存" : "审计留存"}
                          </StatusBadge>
                        </td>
                        <td>
                          <button
                            type="button"
                            className="clew-ui-btn clew-ui-btn--secondary"
                            onClick={(e) => { e.stopPropagation(); setInspectSession({ sessionId: s.sessionId }); }}
                          >
                            查看节点树
                          </button>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        ) : null}

        {subTab === "usage" ? (
          <WebsiteUsageAdmin
            lockedUserId={acc.userId}
            compact
            onNavigate={onNavigate}
            onReconciled={async () => {
              await loadProfile();
              await onReconciled?.();
            }}
          />
        ) : null}

        {subTab === "ledger" ? (
          <div className="adm-grid-2">
            <div>
              <h3 className="admin-model-fieldset__title" style={{ marginBottom: "8px" }}>
                钱包额度变动流水（调额 / 首奖）
              </h3>
              <div className="admin-table-wrap">
                <table className="admin-table">
                  <thead>
                    <tr>
                      <th>时间</th>
                      <th>变动</th>
                      <th>调整前 → 调整后</th>
                      <th>原因</th>
                    </tr>
                  </thead>
                  <tbody>
                    {profile.recentAdjustments.length === 0 ? (
                      <tr><td colSpan={4}>暂无手动调额或奖励记录。</td></tr>
                    ) : (
                      profile.recentAdjustments.map((adj) => (
                        <tr key={adj.id}>
                          <td style={{ whiteSpace: "nowrap" }}>{formatDateShort(adj.createdAt)}</td>
                          <td className="adm-num">
                            <strong style={{ color: adj.deltaCny >= 0 ? "var(--success)" : "var(--danger)" }}>
                              {adj.deltaCny >= 0 ? `+¥${formatCny(adj.deltaCny, 4)}` : `-¥${formatCny(Math.abs(adj.deltaCny), 4)}`}
                            </strong>
                          </td>
                          <td className="adm-num">¥{formatCny(adj.beforeGrantedCny, 4)} → ¥{formatCny(adj.afterGrantedCny, 4)}</td>
                          <td>{adj.reason}</td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>

            <div>
              <h3 className="admin-model-fieldset__title" style={{ marginBottom: "8px" }}>
                账单核对与退款审计记录
              </h3>
              <div className="admin-table-wrap">
                <table className="admin-table">
                  <thead>
                    <tr>
                      <th>时间</th>
                      <th>类型</th>
                      <th>金额</th>
                      <th>依据 / 请求</th>
                    </tr>
                  </thead>
                  <tbody>
                    {profile.recentBillingAdjustments.length === 0 ? (
                      <tr><td colSpan={4}>暂无核对或退款流水。</td></tr>
                    ) : (
                      profile.recentBillingAdjustments.map((ba) => {
                        const kindMeta = formatBillingAdjustmentKind(ba.kind);
                        return (
                          <tr key={ba.id}>
                            <td style={{ whiteSpace: "nowrap" }}>{formatDateShort(ba.createdAt)}</td>
                            <td><StatusBadge tone={kindMeta.tone}>{kindMeta.label}</StatusBadge></td>
                            <td className="adm-num">¥{ba.amountCny}</td>
                            <td>
                              <div>{ba.reference}</div>
                              <button
                                type="button"
                                className="adm-chip-btn"
                                onClick={() => onNavigate({ tab: "usage", requestId: ba.requestId })}
                              >
                                req:{ba.requestId.slice(0, 10)}
                              </button>
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        ) : null}

        {subTab === "features" ? (
          <div className="adm-grid-2">
            <div>
              <h3 className="admin-model-fieldset__title" style={{ marginBottom: "8px" }}>功能触发明细</h3>
              <div className="admin-table-wrap">
                <table className="admin-table">
                  <thead>
                    <tr>
                      <th>产品功能</th>
                      <th>触发次数</th>
                      <th>最近触发</th>
                    </tr>
                  </thead>
                  <tbody>
                    {profile.featureAdoption.length === 0 ? (
                      <tr><td colSpan={3}>暂无功能遥测记录。</td></tr>
                    ) : (
                      profile.featureAdoption.map((f) => (
                        <tr key={f.eventType}>
                          <td>{formatTelemetryEvent(f.eventType)}</td>
                          <td className="adm-num"><strong>{f.events}</strong></td>
                          <td>{formatDateShort(f.lastAt)}</td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>

            <div>
              <h3 className="admin-model-fieldset__title" style={{ marginBottom: "8px" }}>调用用途与模型拆解</h3>
              <div className="admin-table-wrap">
                <table className="admin-table">
                  <thead>
                    <tr>
                      <th>调用用途</th>
                      <th>次数</th>
                      <th>输入 / 输出 Token</th>
                      <th>支出</th>
                    </tr>
                  </thead>
                  <tbody>
                    {profile.usageSummary.byPurpose.length === 0 ? (
                      <tr><td colSpan={4}>暂无调用记录。</td></tr>
                    ) : (
                      profile.usageSummary.byPurpose.map((p) => (
                        <tr key={p.purpose}>
                          <td>{formatCallPurpose(p.purpose, p.purpose)}</td>
                          <td className="adm-num">{p.requests}</td>
                          <td className="adm-num">{formatCompactNumber(p.inputTokens)} / {formatCompactNumber(p.outputTokens)}</td>
                          <td className="adm-num">¥{formatCny(p.spendCny, 4)}</td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        ) : null}
      </section>

      {inspectSession ? (
        <AdminSessionTreeInspector
          userId={acc.userId}
          sessionId={inspectSession.sessionId}
          initialNodeId={inspectSession.nodeId}
          onClose={() => setInspectSession(null)}
          onNavigate={onNavigate}
        />
      ) : null}
    </div>
  );
}
