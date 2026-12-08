import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, Navigate, useSearchParams } from "react-router-dom";
import type {
  AdminCostTrendPoint,
  AdminUsageCallFamily,
  WebsiteInviteRecord,
} from "@clew/capture-contracts";
import type { EChartsCoreOption } from "echarts/core";
import { useWebsiteAccount } from "../auth/WebsiteSession";
import { websiteApi } from "../auth/website-session";
import { ConfirmDialog, Icon, SegmentedControl, StatusBadge, type IconName } from "../../components/ui";
import { WebsiteModelAdmin } from "./WebsiteModelAdmin";
import { WebsiteUsageAdmin } from "./WebsiteUsageAdmin";
import { WebsiteAnalyticsAdmin } from "./WebsiteAnalyticsAdmin";
import { WebsiteConversationsAdmin } from "./WebsiteConversationsAdmin";
import { formatCallPurpose } from "./usage-labels";
import { ADMIN_CHART_PALETTE, AdminEChart } from "../admin/AdminEChart";
import { AdminGlobalSearch } from "../admin/AdminGlobalSearch";
import {
  AdminTimeRangeBar,
  buildTimeRangeQuery,
  type AdminTimeRangeValue,
} from "../admin/AdminTimeRangeBar";
import { AdminPolicyPage } from "../admin/AdminPolicyPage";
import { AdminHealthPage } from "../admin/AdminHealthPage";
import { AdminAccountsSection } from "../admin/AdminAccountsSection";
import { AdminUserProfilePage } from "../admin/AdminUserProfilePage";
import {
  formatCny,
  formatCompactNumber,
  formatDateShort,
  formatMs,
  formatPercent,
  type AdminAccountRow,
  type AdminBillingOverview,
  type AdminNavParams,
  type AdminTabId,
  type CostMetricsReportData,
  type SystemHealthSnapshot,
  type WalletAdjustmentRow,
} from "../admin/admin-types";
import "../admin/admin.css";

const VALID_TABS: readonly AdminTabId[] = [
  "overview",
  "analytics",
  "conversations",
  "usage",
  "accounts",
  "user",
  "policy",
  "models",
  "health",
];

const NAV_GROUPS: Array<{
  title: string;
  items: Array<{ id: AdminTabId; label: string; icon: IconName }>;
}> = [
  {
    title: "监控与洞察",
    items: [
      { id: "overview", label: "概览看板", icon: "bar-chart" },
      { id: "analytics", label: "运营分析", icon: "layers" },
    ],
  },
  {
    title: "业务审计",
    items: [
      { id: "conversations", label: "问答审计", icon: "quote" },
      { id: "usage", label: "费用与对账", icon: "receipt" },
      { id: "accounts", label: "账号管理", icon: "users" },
      { id: "user", label: "用户档案", icon: "user" },
    ],
  },
  {
    title: "配置与运维",
    items: [
      { id: "policy", label: "策略与邀请", icon: "sliders" },
      { id: "models", label: "平台模型与定价", icon: "server" },
      { id: "health", label: "系统健康", icon: "shield" },
    ],
  },
];

const TAB_TITLES: Record<AdminTabId, string> = {
  overview: "概览与预算看板",
  analytics: "运营分析",
  conversations: "问答审计",
  usage: "费用与对账",
  accounts: "账号管理",
  user: "单用户 360° 档案",
  policy: "策略配置与专属邀请",
  models: "平台模型与定价",
  health: "系统健康与体检",
};

const COST_SOURCE_OPTIONS: ReadonlyArray<{ value: "platform" | "personal" | "all"; label: string }> = [
  { value: "platform", label: "平台" },
  { value: "personal", label: "个人" },
  { value: "all", label: "全部" },
];

export function WebsiteAdminPage() {
  const account = useWebsiteAccount();
  const [searchParams, setSearchParams] = useSearchParams();
  const rawTab = searchParams.get("tab") as AdminTabId | null;
  const activeTab: AdminTabId = rawTab && VALID_TABS.includes(rawTab) ? rawTab : "overview";

  const urlUserId = searchParams.get("userId") ?? "";
  const urlSessionId = searchParams.get("sessionId") ?? "";
  const urlNodeId = searchParams.get("nodeId") ?? "";
  const urlTaskId = searchParams.get("taskId") ?? "";
  const urlRequestId = searchParams.get("requestId") ?? "";
  const urlCategory = (searchParams.get("category") as AdminUsageCallFamily | null) ?? undefined;
  const urlQuery = searchParams.get("q") ?? "";

  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [data, setData] = useState<AdminBillingOverview>();
  const [costMetrics, setCostMetrics] = useState<CostMetricsReportData>();
  const [costRange, setCostRange] = useState<AdminTimeRangeValue>({
    range: "30d",
    granularity: "auto",
    from: "",
    to: "",
  });
  const [costSource, setCostSource] = useState<"platform" | "personal" | "all">("platform");
  const [topAccountsLimit, setTopAccountsLimit] = useState<5 | 10>(5);

  const [systemHealth, setSystemHealth] = useState<SystemHealthSnapshot>();
  const [healthError, setHealthError] = useState("");
  const [costError, setCostError] = useState("");
  const [invites, setInvites] = useState<WebsiteInviteRecord[]>([]);

  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [refreshSignal, setRefreshSignal] = useState(0);

  // Global action modals (shared across Accounts & User Profile)
  const [toggleUserTarget, setToggleUserTarget] = useState<AdminAccountRow | null>(null);
  const [quotaTarget, setQuotaTarget] = useState<AdminAccountRow | null>(null);
  const [quotaDelta, setQuotaDelta] = useState("");
  const [quotaReason, setQuotaReason] = useState("");
  const [quotaEventId, setQuotaEventId] = useState("");
  const [quotaHistory, setQuotaHistory] = useState<WalletAdjustmentRow[]>([]);
  const [quotaLoadingHistory, setQuotaLoadingHistory] = useState(false);
  const [quotaError, setQuotaError] = useState("");
  const [quotaSuccess, setQuotaSuccess] = useState("");
  const costSeqRef = useRef(0);
  const quotaHistorySeqRef = useRef(0);

  const navigateAdmin = useCallback(
    (target: AdminNavParams) => {
      const next = new URLSearchParams();
      if (target.tab !== "overview") next.set("tab", target.tab);
      if (target.userId) next.set("userId", target.userId);
      if (target.sessionId) next.set("sessionId", target.sessionId);
      if (target.nodeId) next.set("nodeId", target.nodeId);
      if (target.taskId) next.set("taskId", target.taskId);
      if (target.requestId) next.set("requestId", target.requestId);
      if (target.category) next.set("category", target.category);
      if (target.q) next.set("q", target.q);
      setSearchParams(next, { replace: false });
      setSidebarOpen(false);
    },
    [setSearchParams],
  );

  const refreshInvites = useCallback(async () => {
    try {
      const res = await websiteApi<{ invites: WebsiteInviteRecord[] }>("/v1/admin/invites");
      setInvites(Array.isArray(res?.invites) ? res.invites : []);
    } catch {
      /* optional in minimal test mocks */
    }
  }, []);

  const refreshHealth = useCallback(async () => {
    try {
      const health = await websiteApi<SystemHealthSnapshot>("/v1/admin/system/health");
      setSystemHealth(health);
      setHealthError("");
    } catch (cause) {
      setHealthError(cause instanceof Error ? cause.message : "读取系统健康数据失败。");
    }
  }, []);

  const refreshCostMetrics = useCallback(async () => {
    if (costRange.range === "custom" && (!costRange.from || !costRange.to)) return;
    const seq = ++costSeqRef.current;
    try {
      const qs = buildTimeRangeQuery(costRange);
      qs.set("source", costSource);
      const report = await websiteApi<CostMetricsReportData>(`/v1/admin/metrics/cost?${qs.toString()}`);
      if (costSeqRef.current !== seq) return;
      setCostMetrics(report);
      setCostError("");
    } catch (cause) {
      if (costSeqRef.current !== seq) return;
      setCostError(cause instanceof Error ? cause.message : "读取成本与缓存趋势失败。");
    }
  }, [costRange, costSource]);

  const refreshCore = useCallback(async () => {
    try {
      const overview = await websiteApi<AdminBillingOverview>("/v1/admin/billing");
      setData(overview);
      setError("");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "无法读取网站管理数据。");
    }
  }, []);

  const refreshAll = useCallback(async () => {
    await Promise.all([refreshCore(), refreshCostMetrics(), refreshHealth(), refreshInvites()]);
    setRefreshSignal((s) => s + 1);
  }, [refreshCore, refreshCostMetrics, refreshHealth, refreshInvites]);

  useEffect(() => {
    if (!sidebarOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setSidebarOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [sidebarOpen]);

  useEffect(() => {
    if (account?.user.role !== "admin") return;
    void refreshCore();
    void refreshHealth();
    void refreshInvites();
  }, [account?.user.role, refreshCore, refreshHealth, refreshInvites]);

  useEffect(() => {
    if (!sidebarOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setSidebarOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [sidebarOpen]);

  useEffect(() => {
    if (account?.user.role !== "admin") return;
    void refreshCostMetrics();
  }, [account?.user.role, refreshCostMetrics]);

  async function loadQuotaHistory(userId: string) {
    const seq = ++quotaHistorySeqRef.current;
    setQuotaLoadingHistory(true);
    try {
      const res = await websiteApi<{ adjustments: WalletAdjustmentRow[] }>(
        `/v1/admin/accounts/quota?userId=${encodeURIComponent(userId)}&limit=30`,
      );
      if (quotaHistorySeqRef.current !== seq) return;
      setQuotaHistory(res.adjustments);
    } catch (cause) {
      if (quotaHistorySeqRef.current !== seq) return;
      setQuotaHistory([]);
      setQuotaError(cause instanceof Error ? cause.message : "读取调额流水失败。");
    } finally {
      if (quotaHistorySeqRef.current === seq) setQuotaLoadingHistory(false);
    }
  }

  function openQuotaModal(user: AdminAccountRow) {
    setQuotaTarget(user);
    setQuotaDelta("");
    setQuotaReason("");
    setQuotaHistory([]);
    setQuotaError("");
    setQuotaSuccess("");
    setQuotaEventId(
      `admin-quota-${typeof crypto !== "undefined" && typeof crypto.randomUUID === "function" ? crypto.randomUUID() : Date.now()}`,
    );
    void loadQuotaHistory(user.userId);
  }

  async function runAction(operation: () => Promise<unknown>, okText = "已保存。") {
    setBusy(true);
    setMessage("");
    setError("");
    try {
      await operation();
      await refreshAll();
      setMessage(okText);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "操作失败。");
    } finally {
      setBusy(false);
    }
  }

  const costSeries: AdminCostTrendPoint[] = useMemo(() => {
    if (!costMetrics) return [];
    if (costMetrics.series && costMetrics.series.length > 0) return costMetrics.series;
    return costMetrics.daily.map((d) => ({
      bucket: d.date,
      label: d.date,
      requests: d.requests,
      completedRequests: d.requests,
      failedRequests: 0,
      spendCny: d.spendCny,
      userChargedCny: d.userChargedCny,
      inputTokens: d.inputTokens,
      cacheHitTokens: d.cacheHitTokens,
      outputTokens: d.outputTokens,
      cacheHitRate: d.cacheHitRate,
      estimatedSavingsCny: 0,
      avgLatencyMs: null,
      avgTtftMs: null,
    }));
  }, [costMetrics]);

  const spendAndCacheOption: EChartsCoreOption = useMemo(() => {
    const showZoom = costSeries.length > 24;
    return {
      animationDuration: 280,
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
      grid: {
        top: 56,
        left: 52,
        right: 48,
        bottom: showZoom ? 54 : 26,
      },
      xAxis: {
        type: "category",
        data: costSeries.map((p) => p.label),
        axisLine: { lineStyle: { color: ADMIN_CHART_PALETTE.line } },
        axisLabel: { color: ADMIN_CHART_PALETTE.muted, fontSize: 11 },
      },
      yAxis: [
        {
          type: "value",
          name: "金额 ¥",
          nameGap: 14,
          nameTextStyle: { color: ADMIN_CHART_PALETTE.muted, fontSize: 11 },
          splitLine: { lineStyle: { color: ADMIN_CHART_PALETTE.line, type: "dashed" } },
          axisLabel: { color: ADMIN_CHART_PALETTE.muted, fontSize: 11, formatter: "¥{value}" },
        },
        {
          type: "value",
          name: "缓存命中 %",
          nameGap: 14,
          min: 0,
          max: 100,
          nameTextStyle: { color: ADMIN_CHART_PALETTE.muted, fontSize: 11 },
          splitLine: { show: false },
          axisLabel: { color: ADMIN_CHART_PALETTE.muted, fontSize: 11, formatter: "{value}%" },
        },
      ],
      dataZoom: showZoom
        ? [
            { type: "inside", start: Math.max(0, 100 - Math.round((30 / costSeries.length) * 100)), end: 100 },
            { type: "slider", height: 18, bottom: 6, borderColor: ADMIN_CHART_PALETTE.line },
          ]
        : [],
      series: [
        {
          name: "供应商支出 (¥)",
          type: "bar",
          barMaxWidth: 20,
          itemStyle: { color: ADMIN_CHART_PALETTE.accent, borderRadius: [3, 3, 0, 0] },
          data: costSeries.map((p) => Number(p.spendCny.toFixed(4))),
        },
        {
          name: "用户扣减 (¥)",
          type: "bar",
          barMaxWidth: 18,
          itemStyle: { color: ADMIN_CHART_PALETTE.forkSoft, borderColor: ADMIN_CHART_PALETTE.fork, borderWidth: 1, borderRadius: [3, 3, 0, 0] },
          data: costSeries.map((p) => Number(p.userChargedCny.toFixed(4))),
        },
        {
          name: "缓存命中率 (%)",
          type: "line",
          yAxisIndex: 1,
          smooth: 0.2,
          symbolSize: 5,
          lineStyle: { width: 2.2, color: ADMIN_CHART_PALETTE.success },
          itemStyle: { color: ADMIN_CHART_PALETTE.success },
          data: costSeries.map((p) => Number((p.cacheHitRate * 100).toFixed(1))),
        },
      ],
    };
  }, [costSeries]);

  const volumeAndTokensOption: EChartsCoreOption = useMemo(() => {
    const showZoom = costSeries.length > 24;
    return {
      animationDuration: 280,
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
      grid: {
        top: 56,
        left: 46,
        right: 52,
        bottom: showZoom ? 54 : 26,
      },
      xAxis: {
        type: "category",
        data: costSeries.map((p) => p.label),
        axisLine: { lineStyle: { color: ADMIN_CHART_PALETTE.line } },
        axisLabel: { color: ADMIN_CHART_PALETTE.muted, fontSize: 11 },
      },
      yAxis: [
        {
          type: "value",
          name: "请求次",
          nameGap: 14,
          nameTextStyle: { color: ADMIN_CHART_PALETTE.muted, fontSize: 11 },
          splitLine: { lineStyle: { color: ADMIN_CHART_PALETTE.line, type: "dashed" } },
          axisLabel: { color: ADMIN_CHART_PALETTE.muted, fontSize: 11 },
        },
        {
          type: "value",
          name: "Token (K)",
          nameGap: 14,
          nameTextStyle: { color: ADMIN_CHART_PALETTE.muted, fontSize: 11 },
          splitLine: { show: false },
          axisLabel: { color: ADMIN_CHART_PALETTE.muted, fontSize: 11, formatter: "{value}K" },
        },
      ],
      dataZoom: showZoom
        ? [
            { type: "inside", start: Math.max(0, 100 - Math.round((30 / costSeries.length) * 100)), end: 100 },
            { type: "slider", height: 18, bottom: 6, borderColor: ADMIN_CHART_PALETTE.line },
          ]
        : [],
      series: [
        {
          name: "请求次数",
          type: "bar",
          barMaxWidth: 20,
          itemStyle: { color: ADMIN_CHART_PALETTE.fork, borderRadius: [3, 3, 0, 0] },
          data: costSeries.map((p) => p.requests),
        },
        {
          name: "总输入 (K)",
          type: "line",
          yAxisIndex: 1,
          smooth: 0.2,
          symbolSize: 5,
          lineStyle: { width: 2, color: ADMIN_CHART_PALETTE.ink },
          itemStyle: { color: ADMIN_CHART_PALETTE.ink },
          data: costSeries.map((p) => Number((p.inputTokens / 1000).toFixed(2))),
        },
        {
          name: "总输出 (K)",
          type: "line",
          yAxisIndex: 1,
          smooth: 0.2,
          symbolSize: 5,
          lineStyle: { width: 2, color: ADMIN_CHART_PALETTE.accent, type: "dashed" },
          itemStyle: { color: ADMIN_CHART_PALETTE.accent },
          data: costSeries.map((p) => Number((p.outputTokens / 1000).toFixed(2))),
        },
      ],
    };
  }, [costSeries]);

  if (!account) return <Navigate to="/" replace />;
  if (account.user.role !== "admin") return <Navigate to="/settings/account" replace />;

  const openConnectionsCount = (data?.connections ?? []).filter((c) => c.enabled).length;
  const openModelsCount = (data?.connections ?? [])
    .filter((c) => c.enabled)
    .reduce((sum, c) => sum + c.models.length, 0);
  const totalBudget = Math.max(data?.config.totalBudgetCny ?? 0, 0.000001);
  const spentCny = data?.spentCny ?? Math.max(0, (data?.config.totalBudgetCny ?? 0) - (data?.availableCny ?? 0));
  const spentPct = data ? Math.min(100, (spentCny / totalBudget) * 100) : 0;

  const activeCount = data?.accountSummary?.active ?? 0;
  const disabledCount = data?.accountSummary?.disabled ?? 0;
  const deletedCount = data?.accountSummary?.deleted ?? 0;
  const totalAccounts = data?.accountSummary?.total ?? (activeCount + disabledCount + deletedCount);
  const breakdown = data?.accountBreakdown;

  const hasHealthWarn = Boolean(
    (systemHealth?.backup && !systemHealth.backup.ok) ||
      (systemHealth?.proxyHealth && systemHealth.proxyHealth.untrustedForwardedCount > 0) ||
      (systemHealth?.eventStats.byCategory.http_5xx ?? 0) > 0,
  );

  return (
    <div className="adm-shell">
      {sidebarOpen ? (
        <div className="adm-sidebar-backdrop" role="presentation" onClick={() => setSidebarOpen(false)} />
      ) : null}

      {/* 左侧深石墨侧栏（Graphite Newsroom） */}
      <aside className={`adm-sidebar${sidebarOpen ? " is-open" : ""}`} aria-label="管理台侧栏导航">
        <div className="adm-sidebar__brand">
          <Link to="/" className="adm-sidebar__wordmark">
            <span className="adm-sidebar__logo">Clew</span>
            <span className="adm-sidebar__tag">管理台</span>
          </Link>
          <button
            type="button"
            className="adm-sidebar__close"
            aria-label="关闭导航菜单"
            onClick={() => setSidebarOpen(false)}
          >
            <Icon name="close" size={16} />
          </button>
        </div>

        <nav className="adm-sidebar__nav" aria-label="管理员工作台导航">
          {NAV_GROUPS.map((group) => (
            <div key={group.title} className="adm-nav-group">
              <div className="adm-nav-group__label">{group.title}</div>
              {group.items.map((item) => {
                const isActive = activeTab === item.id;
                const badgeCount = item.id === "usage" ? (data?.unknown.length ?? 0) : 0;
                return (
                  <button
                    key={item.id}
                    type="button"
                    className={`adm-nav-item${isActive ? " is-active" : ""}`}
                    aria-current={isActive ? "page" : undefined}
                    onClick={() => navigateAdmin({ tab: item.id })}
                  >
                    <span className="adm-nav-item__left">
                      <Icon name={item.icon} size={15} />
                      <span>{item.label}</span>
                    </span>
                    {badgeCount > 0 ? <span className="adm-nav-badge">{badgeCount}</span> : null}
                    {item.id === "health" && hasHealthWarn ? (
                      <span className="adm-nav-badge">!</span>
                    ) : null}
                  </button>
                );
              })}
            </div>
          ))}
        </nav>

        <div className="adm-sidebar__foot">
          <Link to="/" className="adm-sidebar__back">
            <Icon name="arrow-left" size={14} />
            <span>返回 Clew 主站</span>
          </Link>
        </div>
      </aside>

      {/* 右侧主工作区 */}
      <div className="adm-workspace">
        <header className="adm-topbar">
          <div className="adm-topbar__left">
            <button
              type="button"
              className="clew-ui-btn clew-ui-btn--ghost adm-menu-btn"
              aria-label="打开导航菜单"
              onClick={() => setSidebarOpen((v) => !v)}
            >
              <Icon name="list" size={16} />
            </button>
            <h1 className="adm-topbar__title">{TAB_TITLES[activeTab]}</h1>
          </div>

          <div className="adm-topbar__right">
            <AdminGlobalSearch onNavigate={navigateAdmin} />
            <button
              type="button"
              className="clew-ui-btn clew-ui-btn--ghost"
              disabled={busy}
              onClick={() => void refreshAll()}
            >
              <Icon name="refresh" size={14} />
              <span>刷新</span>
            </button>
          </div>
        </header>

        <main className="adm-main">
          {message ? <p className="settings-banner settings-banner--ok" role="status">{message}</p> : null}
          {error ? <p className="settings-banner settings-banner--error" role="alert">{error}</p> : null}

          {/* 1. 概览与预算看板 */}
          {activeTab === "overview" ? (
            data ? (
              <>
                {/* 零滚动顶部快捷控制与实时状态条 */}
                <section className="adm-status-strip" aria-label="关键运行开关与实时状态">
                  <div className="adm-status-strip__items">
                    <span className="adm-status-chip">
                      <span>平台免费调用</span>
                      <StatusBadge
                        tone={data.config.enabled && data.configured ? "success" : "muted"}
                        dot={data.config.enabled && data.configured}
                      >
                        {data.config.enabled && data.configured ? "已开放" : "已关闭"}
                      </StatusBadge>
                    </span>

                    <span className="adm-status-chip">
                      <span>访客匿名入口</span>
                      <StatusBadge tone={data.config.guestAccessEnabled !== false ? "success" : "neutral"}>
                        {data.config.guestAccessEnabled !== false ? "开放" : "仅邮箱/邀请"}
                      </StatusBadge>
                    </span>

                    <span className="adm-status-chip">
                      <span>单访客额 ¥{formatCny(data.config.trialCny, 2)} · 邮箱首奖 ¥{formatCny(data.config.emailBindBonusCny ?? 0, 2)}</span>
                    </span>

                    {typeof data.inFlightCallsCount === "number" && data.inFlightCallsCount > 0 ? (
                      <span className="adm-status-chip">
                        进行中调用 <strong>{data.inFlightCallsCount}</strong>
                      </span>
                    ) : null}

                    <button
                      type="button"
                      className={`adm-status-chip adm-status-chip--action${hasHealthWarn ? " adm-status-chip--warn" : ""}`}
                      onClick={() => navigateAdmin({ tab: "health" })}
                    >
                      <Icon name="shield" size={13} />
                      <span>{hasHealthWarn ? "系统健康存在告警 →" : "系统运行正常 →"}</span>
                    </button>
                  </div>

                  <button
                    type="button"
                    className="clew-ui-btn clew-ui-btn--primary"
                    onClick={() => navigateAdmin({ tab: "policy" })}
                  >
                    <Icon name="sliders" size={14} />
                    <span>调整策略与邀请 →</span>
                  </button>
                </section>

                {/* 4 张核心资产 KPI 卡 */}
                <div className="adm-kpi-grid">
                  <button
                    type="button"
                    className="adm-kpi-card adm-kpi-card--action"
                    onClick={() => navigateAdmin({ tab: "models" })}
                  >
                    <span className="adm-kpi-card__label">平台免费服务</span>
                    <div>
                      <StatusBadge
                        tone={data.config.enabled && data.configured ? "success" : "muted"}
                        dot={data.config.enabled && data.configured}
                      >
                        {data.config.enabled && data.configured ? "已开放" : "未开放"}
                      </StatusBadge>
                    </div>
                    <span className="adm-kpi-card__sub">
                      开放连接 {openConnectionsCount} 个 · 开放模型 {openModelsCount} 个
                    </span>
                  </button>

                  <div className="adm-kpi-card">
                    <span className="adm-kpi-card__label">全站免费预算剩余</span>
                    <span className="adm-kpi-card__value">¥{formatCny(data.availableCny, 4)}</span>
                    <div className="settings-quota-track" aria-hidden="true">
                      <span className="settings-quota-track__spent" style={{ width: `${spentPct}%` }} />
                    </div>
                    <span className="adm-kpi-card__sub">
                      已耗 ¥{formatCny(spentCny, 4)} / 总额 ¥{formatCny(data.config.totalBudgetCny, 2)}
                      {data.estimatedSettledCny ? ` · 估算结清 ¥${formatCny(data.estimatedSettledCny, 4)}` : ""}
                    </span>
                  </div>

                  <button
                    type="button"
                    className="adm-kpi-card adm-kpi-card--action"
                    onClick={() =>
                      navigateAdmin({ tab: "usage", category: data.unknown.length > 0 ? "pending" : "all" })
                    }
                  >
                    <span className="adm-kpi-card__label">待核对异常</span>
                    <span className="adm-kpi-card__value">{data.unknown.length} 笔</span>
                    <span className="adm-kpi-card__sub">
                      {data.unknown.length > 0 ? "点击前往费用工作台核销" : "当前无挂账异常"}
                    </span>
                  </button>

                  <button
                    type="button"
                    className="adm-kpi-card adm-kpi-card--action"
                    onClick={() => navigateAdmin({ tab: "accounts" })}
                  >
                    <span className="adm-kpi-card__label">网站账号（全状态平账）</span>
                    <span className="adm-kpi-card__value">{totalAccounts}</span>
                    <span className="adm-kpi-card__sub">
                      正常 {activeCount} · 已停用 {disabledCount} · 已注销 {deletedCount}
                    </span>
                    {breakdown ? (
                      <span className="adm-kpi-card__sub">
                        邮箱 {breakdown.email} · 访客 {breakdown.guest} · 个人 Key {breakdown.withPersonalKey}
                      </span>
                    ) : null}
                  </button>
                </div>

                {/* 多年可扩展成本、缓存与消耗趋势看板 */}
                <section className="adm-card" aria-label="多年成本与消耗趋势看板">
                  <div className="adm-card__head">
                    <div>
                      <h2 className="adm-card__title">成本、缓存命中率与长周期消耗趋势</h2>
                      <p className="adm-card__desc">
                        基于永久日级汇总表，支持近 7 天至多年全历史检索；自动切换日/周/月粒度并提供交互缩放滑块（自动剔除测试探针与解析任务）。
                      </p>
                    </div>
                    <SegmentedControl
                      value={costSource}
                      options={COST_SOURCE_OPTIONS}
                      ariaLabel="成本资金来源"
                      onChange={setCostSource}
                    />
                  </div>

                  <AdminTimeRangeBar
                    value={costRange}
                    resolvedGranularity={costMetrics?.granularity}
                    earliestDataDate={costMetrics?.earliestDataDate}
                    includeToday
                    ariaLabel="成本趋势时间区间"
                    onChange={setCostRange}
                  />

                  {costMetrics ? (
                    <>
                      <div className="adm-kpi-grid">
                        <div className="adm-kpi-card">
                          <span className="adm-kpi-card__label">区间供应商支出</span>
                          <span className="adm-kpi-card__value">¥{formatCny(costMetrics.summary.totalSpendCny, 4)}</span>
                          <span className="adm-kpi-card__sub">
                            用户实际扣减 ¥{formatCny(costMetrics.summary.totalUserChargedCny, 4)}
                          </span>
                        </div>
                        <div className="adm-kpi-card">
                          <span className="adm-kpi-card__label">加权缓存命中率</span>
                          <span className="adm-kpi-card__value">
                            {formatPercent(costMetrics.summary.weightedCacheHitRate)}
                          </span>
                          <span className="adm-kpi-card__sub">
                            预估缓存节省 ¥{formatCny(costMetrics.summary.estimatedCacheSavingsCny, 4)}
                          </span>
                        </div>
                        <div className="adm-kpi-card">
                          <span className="adm-kpi-card__label">总输入 / 输出 Token</span>
                          <span className="adm-kpi-card__value">
                            {formatCompactNumber(costMetrics.summary.inputTokens)} / {formatCompactNumber(costMetrics.summary.outputTokens)}
                          </span>
                          <span className="adm-kpi-card__sub">
                            命中 {formatCompactNumber(costMetrics.summary.cacheHitTokens)} · 未命中 {formatCompactNumber(costMetrics.summary.cacheMissTokens)}
                          </span>
                        </div>
                        <div className="adm-kpi-card">
                          <span className="adm-kpi-card__label">请求完成与延迟（P50 / P95）</span>
                          <span className="adm-kpi-card__value">
                            {costMetrics.summary.completedRequests} / {costMetrics.summary.requests}
                          </span>
                          <span className="adm-kpi-card__sub">
                            TTFT {formatMs(costMetrics.latencyStats?.p50TtftMs)} / {formatMs(costMetrics.latencyStats?.p95TtftMs)} · 总耗时 {formatMs(costMetrics.latencyStats?.p50LatencyMs)}
                          </span>
                        </div>
                      </div>

                      <div className="adm-grid-2">
                        <div className="adm-chart-box">
                          <div className="adm-chart-box__head">
                            <h3 className="adm-chart-box__title">支出金额（¥）与缓存命中率（%）趋势</h3>
                            <span className="settings-note">共 {costSeries.length} 个统计周期</span>
                          </div>
                          <AdminEChart
                            option={spendAndCacheOption}
                            height={280}
                            empty={costSeries.length === 0}
                            ariaLabel="支出与缓存命中率趋势图"
                          />
                        </div>

                        <div className="adm-chart-box">
                          <div className="adm-chart-box__head">
                            <h3 className="adm-chart-box__title">调用次数与输入/输出 Token 吞吐量</h3>
                            <span className="settings-note">支持滚轮缩放查看任意历史月份</span>
                          </div>
                          <AdminEChart
                            option={volumeAndTokensOption}
                            height={280}
                            empty={costSeries.length === 0}
                            ariaLabel="调用次数与 Token 吞吐量趋势图"
                          />
                        </div>
                      </div>

                      {/* 拆解表：按用途 / 按模型 */}
                      <div className="adm-grid-2">
                        <div className="admin-metrics-box">
                          <h3 className="admin-model-fieldset__title">按调用用途拆解</h3>
                          <div className="admin-table-wrap">
                            <table className="admin-table">
                              <thead>
                                <tr>
                                  <th>用途</th>
                                  <th>次数</th>
                                  <th>输入 / 命中</th>
                                  <th>命中率</th>
                                  <th>支出</th>
                                  <th>节省</th>
                                </tr>
                              </thead>
                              <tbody>
                                {costMetrics.byPurpose.length === 0 ? (
                                  <tr><td colSpan={6}>区间内暂无请求记录。</td></tr>
                                ) : (
                                  costMetrics.byPurpose.map((item) => (
                                    <tr key={item.purpose}>
                                      <td>{formatCallPurpose(item.purpose, item.purpose)}</td>
                                      <td className="adm-num">{item.requests}</td>
                                      <td className="adm-num">{formatCompactNumber(item.inputTokens)} / {formatCompactNumber(item.cacheHitTokens)}</td>
                                      <td className="adm-num">{formatPercent(item.cacheHitRate)}</td>
                                      <td className="adm-num">¥{formatCny(item.spendCny, 4)}</td>
                                      <td className="adm-num">¥{formatCny(item.estimatedSavingsCny, 4)}</td>
                                    </tr>
                                  ))
                                )}
                              </tbody>
                            </table>
                          </div>
                        </div>

                        <div className="admin-metrics-box">
                          <h3 className="admin-model-fieldset__title">按模型拆解</h3>
                          <div className="admin-table-wrap">
                            <table className="admin-table">
                              <thead>
                                <tr>
                                  <th>模型</th>
                                  <th>次数</th>
                                  <th>输入 / 输出</th>
                                  <th>命中率</th>
                                  <th>支出</th>
                                </tr>
                              </thead>
                              <tbody>
                                {costMetrics.byModel.length === 0 ? (
                                  <tr><td colSpan={5}>区间内暂无模型消费记录。</td></tr>
                                ) : (
                                  costMetrics.byModel.map((item) => (
                                    <tr key={item.model}>
                                      <td className="adm-mono">{item.model}</td>
                                      <td className="adm-num">{item.requests}</td>
                                      <td className="adm-num">{formatCompactNumber(item.inputTokens)} / {formatCompactNumber(item.outputTokens)}</td>
                                      <td className="adm-num">{formatPercent(item.cacheHitRate)}</td>
                                      <td className="adm-num">¥{formatCny(item.spendCny, 4)}</td>
                                    </tr>
                                  ))
                                )}
                              </tbody>
                            </table>
                          </div>
                        </div>
                      </div>

                      {/* 紧凑可控的 Top 消耗账号榜（固定上限 Top 5 / Top 10，点击直达单用户 360° 档案！） */}
                      <div className="admin-metrics-box">
                        <div className="adm-card__head" style={{ marginBottom: "8px" }}>
                          <div>
                            <h3 className="admin-model-fieldset__title" style={{ margin: 0 }}>
                              Top {topAccountsLimit} 消耗账号榜（点击直达单用户档案）
                            </h3>
                          </div>
                          <div className="settings-row__inline" style={{ gap: "8px" }}>
                            <div className="adm-seg-group" role="radiogroup" aria-label="Top 消耗账号榜数量">
                              <button
                                type="button"
                                role="radio"
                                aria-checked={topAccountsLimit === 5}
                                className={`adm-seg-btn${topAccountsLimit === 5 ? " is-active" : ""}`}
                                onClick={() => setTopAccountsLimit(5)}
                              >
                                Top 5
                              </button>
                              <button
                                type="button"
                                role="radio"
                                aria-checked={topAccountsLimit === 10}
                                className={`adm-seg-btn${topAccountsLimit === 10 ? " is-active" : ""}`}
                                onClick={() => setTopAccountsLimit(10)}
                              >
                                Top 10
                              </button>
                            </div>
                            <button
                              type="button"
                              className="clew-ui-btn clew-ui-btn--ghost"
                              onClick={() => navigateAdmin({ tab: "accounts" })}
                            >
                              查看全部账号 →
                            </button>
                          </div>
                        </div>
                        <div className="admin-table-wrap">
                          <table className="admin-table">
                            <thead>
                              <tr>
                                <th>#</th>
                                <th>账号（点击查看 360° 档案）</th>
                                <th>调用次</th>
                                <th>输入 / 输出 Token</th>
                                <th>供应商支出</th>
                                <th>用户扣减</th>
                                <th>快捷操作</th>
                              </tr>
                            </thead>
                            <tbody>
                              {costMetrics.topAccounts.length === 0 ? (
                                <tr><td colSpan={7}>区间内暂无账号消费记录。</td></tr>
                              ) : (
                                costMetrics.topAccounts.slice(0, topAccountsLimit).map((acc, index) => (
                                  <tr
                                    key={acc.userId}
                                    className="adm-clickable-row"
                                    onClick={() => navigateAdmin({ tab: "user", userId: acc.userId })}
                                  >
                                    <td className="adm-num">{index + 1}</td>
                                    <td>
                                      <div style={{ fontWeight: 600 }}>{acc.email ?? `访客 ${acc.userId.slice(0, 12)}`}</div>
                                      <div className="adm-mono">{acc.userId}</div>
                                    </td>
                                    <td className="adm-num">{acc.requests}</td>
                                    <td className="adm-num">{formatCompactNumber(acc.inputTokens)} / {formatCompactNumber(acc.outputTokens)}</td>
                                    <td className="adm-num"><strong>¥{formatCny(acc.spendCny, 4)}</strong></td>
                                    <td className="adm-num">¥{formatCny(acc.userChargedCny, 4)}</td>
                                    <td onClick={(e) => e.stopPropagation()}>
                                      <button
                                        type="button"
                                        className="clew-ui-btn clew-ui-btn--secondary"
                                        onClick={() => navigateAdmin({ tab: "user", userId: acc.userId })}
                                      >
                                        用户档案 →
                                      </button>
                                    </td>
                                  </tr>
                                ))
                              )}
                            </tbody>
                          </table>
                        </div>
                      </div>
                    </>
                  ) : costError ? (
                    <div className="settings-banner settings-banner--error" role="alert" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "12px", flexWrap: "wrap" }}>
                      <span>{costError}</span>
                      <button type="button" className="clew-ui-btn clew-ui-btn--secondary" onClick={() => void refreshCostMetrics()}>
                        重试
                      </button>
                    </div>
                  ) : (
                    <p className="settings-note">正在汇总多年成本与缓存指标…</p>
                  )}
                </section>
              </>
            ) : (
              <section className="adm-card" role="status">
                <p className="settings-note">正在读取网站管理概览数据…</p>
              </section>
            )
          ) : null}

          {/* 2. 运营分析 */}
          {activeTab === "analytics" ? <WebsiteAnalyticsAdmin refreshSignal={refreshSignal} /> : null}

          {/* 3. 问答审计 */}
          {activeTab === "conversations" ? (
            <WebsiteConversationsAdmin
              initialUserId={urlUserId}
              initialSessionId={urlSessionId}
              initialNodeId={urlNodeId}
              initialTaskId={urlTaskId}
              initialQuery={urlQuery}
              refreshSignal={refreshSignal}
              onNavigate={navigateAdmin}
            />
          ) : null}

          {/* 4. 费用与对账 */}
          {activeTab === "usage" ? (
            <WebsiteUsageAdmin
              unknownCalls={data?.unknown ?? []}
              initialViewMode={urlCategory ?? "all"}
              initialUserId={urlUserId}
              initialTaskId={urlTaskId}
              initialRequestId={urlRequestId}
              initialQuery={urlQuery}
              availableModels={costMetrics?.modelsList ?? []}
              refreshSignal={refreshSignal}
              onNavigate={navigateAdmin}
              onReconciled={refreshAll}
            />
          ) : null}

          {/* 5. 账号管理 */}
          {activeTab === "accounts" ? (
            <AdminAccountsSection
              currentAdminUserId={account.user.id}
              initialQuery={urlQuery}
              busy={busy}
              refreshSignal={refreshSignal}
              onNavigate={navigateAdmin}
              onOpenQuota={openQuotaModal}
              onToggleStatus={setToggleUserTarget}
            />
          ) : null}

          {/* 6. 单用户 360° 档案 */}
          {activeTab === "user" ? (
            <AdminUserProfilePage
              userId={urlUserId || undefined}
              currentAdminUserId={account.user.id}
              topAccounts={costMetrics?.topAccounts}
              busy={busy}
              refreshSignal={refreshSignal}
              onNavigate={navigateAdmin}
              onOpenQuota={openQuotaModal}
              onToggleStatus={setToggleUserTarget}
              onReconciled={refreshAll}
            />
          ) : null}

          {/* 7. 策略与邀请（独立页，零滚动直达） */}
          {activeTab === "policy" ? (
            <AdminPolicyPage
              data={data ?? null}
              invites={invites}
              busy={busy}
              onSavePolicy={(payload) =>
                runAction(() => websiteApi("/v1/admin/billing", "PUT", payload), "策略配置已保存。")
              }
              onRefreshInvites={refreshInvites}
              onNavigate={navigateAdmin}
            />
          ) : null}

          {/* 8. 平台模型与定价 */}
          {activeTab === "models" ? <WebsiteModelAdmin onChanged={refreshAll} refreshSignal={refreshSignal} /> : null}

          {/* 9. 系统健康 */}
          {activeTab === "health" ? (
            <AdminHealthPage systemHealth={systemHealth ?? null} error={healthError} onRefresh={refreshHealth} />
          ) : null}
        </main>
      </div>

      {/* 全局：停用/恢复账号二次确认弹窗 */}
      <ConfirmDialog
        open={Boolean(toggleUserTarget)}
        title={toggleUserTarget?.status === "active" ? "停用该网站账号？" : "恢复该网站账号？"}
        description={
          toggleUserTarget?.status === "active"
            ? `停用后将立即中断「${toggleUserTarget.email ?? toggleUserTarget.userId}」的实时连接并禁止登录，已保存的数据不会删除。`
            : `恢复后「${toggleUserTarget?.email ?? toggleUserTarget?.userId ?? ""}」可重新登录访问。`
        }
        confirmLabel={toggleUserTarget?.status === "active" ? "确认停用" : "确认恢复"}
        cancelLabel="取消"
        tone={toggleUserTarget?.status === "active" ? "danger" : "primary"}
        busy={busy}
        onCancel={() => setToggleUserTarget(null)}
        onConfirm={() => {
          const target = toggleUserTarget;
          setToggleUserTarget(null);
          if (!target) return;
          void runAction(
            () =>
              websiteApi("/v1/admin/accounts", "PUT", {
                userId: target.userId,
                disabled: target.status === "active",
              }),
            target.status === "active" ? "账号已停用。" : "账号已恢复。",
          );
        }}
      />

      {/* 全局：单账号手动调额弹窗 */}
      {quotaTarget ? (
        <div
          className="settings-modal-scrim"
          role="presentation"
          onClick={(event) => {
            if (event.target === event.currentTarget && !busy) setQuotaTarget(null);
          }}
        >
          <div
            className="admin-quota-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="admin-quota-dialog-title"
          >
            <div className="settings-card__head">
              <div>
                <h2 id="admin-quota-dialog-title" className="settings-card__title">单账号手动调额</h2>
                <p className="settings-card__desc">
                  目标账号：{quotaTarget.email ?? `访客 ${quotaTarget.userId}`}
                  {quotaTarget.wallet
                    ? ` · 当前赠送 ¥${formatCny(quotaTarget.wallet.grantedCny, 4)} / 已用 ¥${formatCny(quotaTarget.wallet.spentCny, 4)} / 剩余 ¥${formatCny(quotaTarget.wallet.availableCny, 4)}`
                    : ""}
                </p>
              </div>
              <button
                type="button"
                className="clew-ui-btn clew-ui-btn--ghost"
                disabled={busy}
                onClick={() => setQuotaTarget(null)}
              >
                关闭
              </button>
            </div>

            <form
              className="settings-stack"
              onSubmit={(event) => {
                event.preventDefault();
                const parsedDelta = Number(quotaDelta);
                if (!Number.isFinite(parsedDelta) || parsedDelta === 0) {
                  setQuotaError("请填写非零调额金额（正数增额，负数减额）。");
                  return;
                }
                if (!quotaReason.trim()) {
                  setQuotaError("请填写本次调额原因。");
                  return;
                }
                setQuotaError("");
                setQuotaSuccess("");
                void (async () => {
                  setBusy(true);
                  try {
                    const res = await websiteApi<{
                      adjustment: WalletAdjustmentRow;
                      wallet: AdminAccountRow["wallet"];
                    }>("/v1/admin/accounts/quota", "POST", {
                      userId: quotaTarget.userId,
                      deltaCny: parsedDelta,
                      reason: quotaReason.trim(),
                      eventId: quotaEventId,
                    });
                    setQuotaTarget((prev) => (prev ? { ...prev, wallet: res.wallet } : null));
                    setQuotaDelta("");
                    setQuotaReason("");
                    setQuotaEventId(
                      `admin-quota-${typeof crypto !== "undefined" && typeof crypto.randomUUID === "function" ? crypto.randomUUID() : Date.now()}`,
                    );
                    const sign = res.adjustment.deltaCny > 0 ? "+" : "-";
                    setQuotaSuccess(
                      `调额成功（${sign}¥${formatCny(Math.abs(res.adjustment.deltaCny), 4)}），最新赠送总额 ¥${formatCny(res.adjustment.afterGrantedCny, 4)}，已记入审计流水。`,
                    );
                    await Promise.all([refreshAll(), loadQuotaHistory(quotaTarget.userId)]);
                    setMessage("账号额度已调整并记入审计流水。");
                  } catch (cause) {
                    setQuotaError(cause instanceof Error ? cause.message : "调额失败。");
                  } finally {
                    setBusy(false);
                  }
                })();
              }}
            >
              <div className="admin-form-grid">
                <label className="admin-field">
                  <span className="admin-field__label">调额增量（元，正数增额 / 负数减额）</span>
                  <input
                    className="settings-input"
                    type="number"
                    step="any"
                    required
                    placeholder="例如：2 或 -0.5"
                    value={quotaDelta}
                    onChange={(event) => {
                      setQuotaDelta(event.target.value);
                      if (quotaSuccess) setQuotaSuccess("");
                    }}
                  />
                </label>
                <label className="admin-field">
                  <span className="admin-field__label">调额原因（必填，记入审计）</span>
                  <input
                    className="settings-input"
                    type="text"
                    required
                    maxLength={200}
                    placeholder="例如：内测补偿 / 异常回扣"
                    value={quotaReason}
                    onChange={(event) => {
                      setQuotaReason(event.target.value);
                      if (quotaSuccess) setQuotaSuccess("");
                    }}
                  />
                </label>
              </div>
              {quotaSuccess ? <p className="settings-banner settings-banner--ok" role="status">{quotaSuccess}</p> : null}
              {quotaError ? <p className="settings-banner settings-banner--error" role="alert">{quotaError}</p> : null}
              <div className="settings-foot">
                <span className="settings-note">扣减后赠送总额不可低于 ¥0 且不可低于该账号已消费金额；提交自动携带幂等操作 ID。</span>
                <div className="settings-foot__actions">
                  <button type="submit" className="clew-ui-btn clew-ui-btn--primary" disabled={busy}>
                    确认调额
                  </button>
                </div>
              </div>
            </form>

            <div>
              <h3 className="admin-model-fieldset__title">近期调额审计流水</h3>
              {quotaLoadingHistory ? (
                <p className="settings-note">正在加载调额流水…</p>
              ) : (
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
                      {quotaHistory.length === 0 ? (
                        <tr><td colSpan={4}>暂无手动调额或奖励记录。</td></tr>
                      ) : (
                        quotaHistory.map((item) => (
                          <tr key={item.id}>
                            <td>{formatDateShort(item.createdAt)}</td>
                            <td>
                              {item.deltaCny > 0
                                ? `+¥${formatCny(item.deltaCny, 4)}`
                                : `-¥${formatCny(Math.abs(item.deltaCny), 4)}`}
                            </td>
                            <td>
                              ¥{formatCny(item.beforeGrantedCny, 4)} → ¥{formatCny(item.afterGrantedCny, 4)}
                            </td>
                            <td>{item.reason}</td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
