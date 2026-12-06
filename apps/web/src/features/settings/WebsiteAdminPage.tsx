import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, Navigate, useSearchParams } from "react-router-dom";
import type { WebsiteInviteCreateResult, WebsiteInviteRecord } from "@clew/capture-contracts";
import { useWebsiteAccount } from "../auth/WebsiteSession";
import { websiteApi } from "../auth/website-session";
import { ConfirmDialog, Icon, SegmentedControl, StatusBadge, Switch } from "../../components/ui";
import { WebsiteModelAdmin } from "./WebsiteModelAdmin";
import { WebsiteUsageAdmin, type UnknownBillingCall } from "./WebsiteUsageAdmin";
import { WebsiteAnalyticsAdmin } from "./WebsiteAnalyticsAdmin";
import { WebsiteConversationsAdmin } from "./WebsiteConversationsAdmin";
import { formatCallPurpose, getTrialGrantDecisionMeta } from "./usage-labels";

interface DailyTrendPoint {
  date: string;
  requests: number;
  spentCny: number;
  userChargedCny: number;
}

interface CostMetricsReport {
  days: 1 | 7 | 30;
  source: "platform" | "personal" | "all";
  from: string;
  to: string;
  summary: {
    requests: number;
    completedRequests: number;
    totalSpendCny: number;
    totalUserChargedCny: number;
    inputTokens: number;
    cacheHitTokens: number;
    cacheMissTokens: number;
    cacheWriteTokens: number;
    outputTokens: number;
    weightedCacheHitRate: number;
    estimatedCacheSavingsCny: number;
  };
  byPurpose: Array<{
    purpose: string;
    requests: number;
    inputTokens: number;
    cacheHitTokens: number;
    cacheMissTokens: number;
    cacheWriteTokens: number;
    outputTokens: number;
    cacheHitRate: number;
    spendCny: number;
    estimatedSavingsCny: number;
  }>;
  byModel: Array<{
    model: string;
    requests: number;
    inputTokens: number;
    cacheHitTokens: number;
    outputTokens: number;
    cacheHitRate: number;
    spendCny: number;
  }>;
  daily: Array<{
    date: string;
    requests: number;
    spendCny: number;
    userChargedCny: number;
    inputTokens: number;
    cacheHitTokens: number;
    outputTokens: number;
    cacheHitRate: number;
  }>;
  topAccounts: Array<{
    userId: string;
    email: string | null;
    requests: number;
    inputTokens: number;
    cacheHitTokens: number;
    outputTokens: number;
    spendCny: number;
    userChargedCny: number;
  }>;
}

interface SystemHealthSnapshot {
  generatedAt: string;
  process: {
    uptimeSec: number;
    nodeVersion: string;
    pid: number;
    releaseSha: string;
  };
  memory: {
    rssMb: number;
    heapUsedMb: number;
    heapTotalMb: number;
    externalMb: number;
  };
  runtimes: {
    active: number;
    max: number;
  };
  disk: {
    totalBytes: number;
    availableBytes: number;
    freeBytes: number;
    usedPercent: number;
  } | null;
  backup: {
    version: number;
    mode: string;
    name: string;
    createdAt: string;
    durationMs: number;
    ok: boolean;
    release: string;
    databaseCount: number;
    ageHours: number | null;
    sizeBytes?: number;
    skipped?: boolean;
    errorCode?: string;
    error?: string;
    availableBytes?: number;
    requiredBytes?: number;
  } | null;
  proxyHealth?: {
    trustedProxiesConfigured: boolean;
    untrustedForwardedCount: number;
    lastUntrustedForwardedAt?: string;
  };
  billing: {
    enabled: boolean;
    configured: boolean;
    globalAvailableCny: number;
    spentCny: number;
    estimatedSettledCny: number;
    unknownCount: number;
  };
  eventStats: {
    totalEvents: number;
    bufferSize: number;
    maxBufferSize: number;
    byCategory: Record<string, number>;
  };
  recentEvents: Array<{
    id: number;
    at: string;
    category: string;
    code: string;
    message: string;
    route?: string;
    statusCode?: number;
  }>;
  checkupBundle: Record<string, unknown>;
}

interface AntiAbuseConfig {
  enabled: boolean;
  requirePow: boolean;
  powBaseDifficulty: number;
  powMaxDifficulty: number;
  dedupeDeviceNonce: boolean;
  dedupeFingerprint: boolean;
  maxGrantsPerIp: number;
  maxGrantsPerSubnet: number;
  windowHours: number;
}

const DEFAULT_ADMIN_ANTI_ABUSE: AntiAbuseConfig = {
  enabled: true,
  requirePow: false,
  powBaseDifficulty: 10,
  powMaxDifficulty: 14,
  dedupeDeviceNonce: true,
  dedupeFingerprint: true,
  maxGrantsPerIp: 0,
  maxGrantsPerSubnet: 0,
  windowHours: 24,
};

interface AdminData {
  configured: boolean;
  model?: string;
  connections?: Array<{ id: string; enabled: boolean; models: Array<{ modelId: string }> }>;
  config: {
    trialCny: number;
    totalBudgetCny: number;
    enabled: boolean;
    allowOverrunLastTask?: boolean;
    guestAccessEnabled?: boolean;
    antiAbuse?: AntiAbuseConfig;
    emailBindBonusCny?: number;
  };
  availableCny: number;
  spentCny?: number;
  estimatedSettledCny?: number;
  dailyTrend?: DailyTrendPoint[];
  accountSummary?: { total: number; active: number; disabled: number };
  unknown: UnknownBillingCall[];
}

interface PolicyNumericDraft {
  trialCny: string;
  totalBudgetCny: string;
  emailBindBonusCny: string;
  powBaseDifficulty: string;
  powMaxDifficulty: string;
  maxGrantsPerIp: string;
  maxGrantsPerSubnet: string;
  windowHours: string;
}

function buildPolicyNumericDraft(config: AdminData["config"]): PolicyNumericDraft {
  const aa = config.antiAbuse ?? DEFAULT_ADMIN_ANTI_ABUSE;
  return {
    trialCny: String(config.trialCny ?? 0),
    totalBudgetCny: String(config.totalBudgetCny ?? 0),
    emailBindBonusCny: String(config.emailBindBonusCny ?? 0),
    powBaseDifficulty: String(aa.powBaseDifficulty),
    powMaxDifficulty: String(aa.powMaxDifficulty),
    maxGrantsPerIp: String(aa.maxGrantsPerIp),
    maxGrantsPerSubnet: String(aa.maxGrantsPerSubnet),
    windowHours: String(aa.windowHours),
  };
}

function parseDraftNumber(raw: string, label: string, options: { min: number; max?: number; integer?: boolean }): number {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error(`请填写「${label}」，不可留空。`);
  }
  const value = Number(trimmed);
  if (!Number.isFinite(value)) {
    throw new Error(`「${label}」必须是有效数字。`);
  }
  if (options.integer && !Number.isInteger(value)) {
    throw new Error(`「${label}」必须是整数。`);
  }
  if (value < options.min || (options.max !== undefined && value > options.max)) {
    throw new Error(
      options.max !== undefined
        ? `「${label}」必须在 ${options.min} 到 ${options.max} 之间。`
        : `「${label}」不能小于 ${options.min}。`,
    );
  }
  return value;
}

interface WalletAdjustmentRow {
  id: string;
  userId: string;
  adminUserId: string;
  deltaCny: number;
  beforeGrantedCny: number;
  afterGrantedCny: number;
  reason: string;
  createdAt: string;
}

interface AdminUserRow {
  userId: string;
  email: string | null;
  status: string;
  role: string;
  createdAt?: string;
  lastActiveAt?: string | null;
  requestCount?: number;
  accountType?: "guest" | "email";
  hasPersonalProvider?: boolean;
  trialGrantDecision?: string | null;
  deviceTag?: string | null;
  fingerprintTag?: string | null;
  wallet?: {
    grantedCny: number;
    spentCny: number;
    reservedCny: number;
    availableCny: number;
  };
}

type AdminTabId = "overview" | "analytics" | "conversations" | "models" | "usage" | "accounts";

const ADMIN_TABS: Array<{ id: AdminTabId; label: string; icon: "bar-chart" | "layers" | "file-text" | "server" | "receipt" | "users" }> = [
  { id: "overview", label: "概览与预算", icon: "bar-chart" },
  { id: "analytics", label: "运营分析", icon: "layers" },
  { id: "conversations", label: "问答审计", icon: "file-text" },
  { id: "models", label: "平台模型与定价", icon: "server" },
  { id: "usage", label: "费用与对账", icon: "receipt" },
  { id: "accounts", label: "账号管理", icon: "users" },
];

const TREND_RANGE_OPTIONS = [
  { value: "7", label: "近 7 天" },
  { value: "30", label: "近 30 天" },
] as const;

const COST_DAYS_OPTIONS = [
  { value: "1", label: "近 1 天" },
  { value: "7", label: "近 7 天" },
  { value: "30", label: "近 30 天" },
] as const;

const COST_SOURCE_OPTIONS = [
  { value: "platform", label: "仅平台免费额度" },
  { value: "personal", label: "仅个人 Key / 订阅" },
  { value: "all", label: "全部来源" },
] as const;

const ACCOUNT_FILTER_OPTIONS = [
  { value: "all", label: "全部" },
  { value: "active", label: "正常" },
  { value: "disabled", label: "已停用" },
] as const;

const ACCOUNT_ACTIVITY_OPTIONS = [
  { value: "all", label: "全部活跃度" },
  { value: "active_only", label: "隐藏 0 调用" },
  { value: "zero_only", label: "仅 0 调用僵尸号" },
] as const;

const ACCOUNT_TYPE_OPTIONS = [
  { value: "all", label: "全部类型" },
  { value: "email", label: "仅邮箱" },
  { value: "guest", label: "仅访客" },
] as const;

const formatDateShort = (iso?: string | null) => {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 16);
  return d.toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
};

const amount = (value: number) => value.toLocaleString("zh-CN", { maximumFractionDigits: 6 });

function isAdminTab(value: string | null): value is AdminTabId {
  return value === "overview"
    || value === "analytics"
    || value === "conversations"
    || value === "models"
    || value === "usage"
    || value === "accounts";
}

/**
 * 独立管理员全屏工作台（/admin，无左侧聊天栏）：
 * 普通用户与本地模式不可见，直接重定向首页。
 */
export function WebsiteAdminPage() {
  const account = useWebsiteAccount();
  const isAdmin = account?.user.role === "admin";
  const [searchParams, setSearchParams] = useSearchParams();
  const activeTab: AdminTabId = isAdminTab(searchParams.get("tab")) ? (searchParams.get("tab") as AdminTabId) : "overview";

  const [data, setData] = useState<AdminData>();
  const [users, setUsers] = useState<AdminUserRow[]>([]);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  // Tab 1: 趋势天数切换 & 成本/缓存看板 & 系统健康
  const [trendRange, setTrendRange] = useState<"7" | "30">("7");
  const [costDays, setCostDays] = useState<"1" | "7" | "30">("7");
  const [costSource, setCostSource] = useState<"platform" | "personal" | "all">("platform");
  const [costMetrics, setCostMetrics] = useState<CostMetricsReport>();
  const [systemHealth, setSystemHealth] = useState<SystemHealthSnapshot>();
  const [invites, setInvites] = useState<WebsiteInviteRecord[]>([]);
  const [inviteLabel, setInviteLabel] = useState("");
  const [inviteGrantCny, setInviteGrantCny] = useState("2");
  const [inviteMaxUses, setInviteMaxUses] = useState("30");
  const [inviteExpireDays, setInviteExpireDays] = useState("30");
  const [createdInvite, setCreatedInvite] = useState<WebsiteInviteCreateResult | null>(null);
  const [inviteBusy, setInviteBusy] = useState(false);
  const [inviteFeedback, setInviteFeedback] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  // Tab 3: 从概览 KPI 快捷跳转至「待核对」筛选
  const [usageInitialMode, setUsageInitialMode] = useState<"all" | "pending">("all");
  // Tab 4: 账号搜索与筛选 + 游标分页
  const [accountQuery, setAccountQuery] = useState("");
  const [debouncedAccountQuery, setDebouncedAccountQuery] = useState("");
  const [accountFilter, setAccountFilter] = useState<"all" | "active" | "disabled">("all");
  const [accountActivity, setAccountActivity] = useState<"all" | "active_only" | "zero_only">("all");
  const [accountTypeFilter, setAccountTypeFilter] = useState<"all" | "email" | "guest">("all");
  const [accountsTotal, setAccountsTotal] = useState<number>();
  const [accountsNextCursor, setAccountsNextCursor] = useState<string | null>(null);
  const [accountsHasMore, setAccountsHasMore] = useState(false);
  const [accountsLoadingMore, setAccountsLoadingMore] = useState(false);
  const accountsSeqRef = useRef(0);
  const [toggleUserTarget, setToggleUserTarget] = useState<AdminUserRow | null>(null);
  // Tab 4: 单账号手动调额弹窗与审计流水
  const [quotaTarget, setQuotaTarget] = useState<AdminUserRow | null>(null);
  const [quotaDelta, setQuotaDelta] = useState("");
  const [quotaReason, setQuotaReason] = useState("");
  const [quotaEventId, setQuotaEventId] = useState("");
  const [quotaHistory, setQuotaHistory] = useState<WalletAdjustmentRow[]>([]);
  const [quotaLoadingHistory, setQuotaLoadingHistory] = useState(false);
  const [quotaError, setQuotaError] = useState("");
  const [quotaSuccess, setQuotaSuccess] = useState("");
  const quotaHistorySeqRef = useRef(0);
  // Tab 1: 策略配置数字草稿态（避免退格清空瞬间变 0 误关防护）
  const [policyDraft, setPolicyDraft] = useState<PolicyNumericDraft>(() =>
    buildPolicyNumericDraft({ trialCny: 0, totalBudgetCny: 0, enabled: false, emailBindBonusCny: 0, antiAbuse: DEFAULT_ADMIN_ANTI_ABUSE }),
  );

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedAccountQuery(accountQuery.trim());
    }, 250);
    return () => window.clearTimeout(timer);
  }, [accountQuery]);

  const selectTab = (tab: AdminTabId) => {
    setSearchParams(tab === "overview" ? {} : { tab }, { replace: true });
    setMessage("");
    setError("");
  };

  const loadAccounts = useCallback(async (options: { append?: boolean; cursor?: string | null } = {}) => {
    if (!isAdmin) return;
    const seq = ++accountsSeqRef.current;
    const params = new URLSearchParams({ paginated: "1", limit: "50" });
    if (accountFilter !== "all") params.set("status", accountFilter);
    if (accountActivity !== "all") params.set("activity", accountActivity);
    if (accountTypeFilter !== "all") params.set("accountType", accountTypeFilter);
    if (debouncedAccountQuery) params.set("query", debouncedAccountQuery);
    if (options.cursor) params.set("cursor", options.cursor);
    setAccountsLoadingMore(Boolean(options.append));
    try {
      const page = await websiteApi<{
        accounts: AdminUserRow[];
        total: number;
        nextCursor: string | null;
        hasMore: boolean;
      }>(`/v1/admin/accounts?${params}`);
      if (accountsSeqRef.current !== seq) return;
      setUsers((prev) => {
        if (!options.append) return page.accounts;
        const seen = new Set(prev.map((item) => item.userId));
        return [...prev, ...page.accounts.filter((item) => !seen.has(item.userId))];
      });
      setAccountsTotal(page.total);
      setAccountsNextCursor(page.nextCursor);
      setAccountsHasMore(page.hasMore);
      setError("");
    } catch (cause) {
      if (accountsSeqRef.current !== seq) return;
      setError(cause instanceof Error ? cause.message : "读取账号列表失败。");
    } finally {
      if (accountsSeqRef.current === seq) {
        setAccountsLoadingMore(false);
      }
    }
  }, [isAdmin, accountFilter, accountActivity, accountTypeFilter, debouncedAccountQuery]);

  const refreshBilling = useCallback(async () => {
    if (!isAdmin) return;
    try {
      const billing = await websiteApi<AdminData>("/v1/admin/billing");
      setData(billing);
      setPolicyDraft(buildPolicyNumericDraft(billing.config));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "读取管理数据失败。");
    }
  }, [isAdmin]);

  const refreshCostMetrics = useCallback(async () => {
    if (!isAdmin) return;
    try {
      const report = await websiteApi<CostMetricsReport>(`/v1/admin/metrics/cost?days=${costDays}&source=${costSource}`);
      setCostMetrics(report);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "读取成本与缓存指标失败。");
    }
  }, [isAdmin, costDays, costSource]);

  const refreshSystemHealth = useCallback(async () => {
    if (!isAdmin) return;
    try {
      const health = await websiteApi<SystemHealthSnapshot>("/v1/admin/system/health");
      setSystemHealth(health);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "读取系统健康指标失败。");
    }
  }, [isAdmin]);

  const refreshInvites = useCallback(async () => {
    if (!isAdmin) return;
    try {
      const res = await websiteApi<{ invites: WebsiteInviteRecord[] }>("/v1/admin/invites");
      setInvites(res.invites);
    } catch {
      // 忽略首次读取邀请列表时的非关键异常
    }
  }, [isAdmin]);

  const refresh = useCallback(async () => {
    if (!isAdmin) return;
    setError("");
    await Promise.all([refreshBilling(), refreshCostMetrics(), refreshSystemHealth(), refreshInvites(), loadAccounts({ append: false })]);
  }, [isAdmin, refreshBilling, refreshCostMetrics, refreshSystemHealth, refreshInvites, loadAccounts]);

  useEffect(() => {
    if (isAdmin) void refreshBilling();
  }, [isAdmin, refreshBilling]);

  useEffect(() => {
    if (isAdmin) void refreshCostMetrics();
  }, [isAdmin, refreshCostMetrics]);

  useEffect(() => {
    if (isAdmin) void refreshSystemHealth();
  }, [isAdmin, refreshSystemHealth]);

  useEffect(() => {
    if (isAdmin) void refreshInvites();
  }, [isAdmin, refreshInvites]);

  useEffect(() => {
    if (isAdmin) void loadAccounts({ append: false });
  }, [isAdmin, loadAccounts]);

  const loadQuotaHistory = useCallback(async (userId: string) => {
    const seq = ++quotaHistorySeqRef.current;
    setQuotaLoadingHistory(true);
    try {
      const res = await websiteApi<{ adjustments: WalletAdjustmentRow[] }>(
        `/v1/admin/accounts/quota?userId=${encodeURIComponent(userId)}&limit=20`,
      );
      if (quotaHistorySeqRef.current !== seq) return;
      setQuotaHistory(res.adjustments);
    } catch (cause) {
      if (quotaHistorySeqRef.current !== seq) return;
      setQuotaError(cause instanceof Error ? cause.message : "读取调额记录失败。");
    } finally {
      if (quotaHistorySeqRef.current === seq) {
        setQuotaLoadingHistory(false);
      }
    }
  }, []);

  const openQuotaModal = (target: AdminUserRow) => {
    setQuotaTarget(target);
    setQuotaDelta("");
    setQuotaReason("");
    setQuotaEventId(`admin-quota-${typeof crypto !== "undefined" && typeof crypto.randomUUID === "function" ? crypto.randomUUID() : Date.now()}`);
    setQuotaError("");
    setQuotaSuccess("");
    setQuotaHistory([]);
    void loadQuotaHistory(target.userId);
  };

  useEffect(() => {
    if (!quotaTarget) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !busy) setQuotaTarget(null);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [quotaTarget, busy]);

  const trendPoints = useMemo(() => {
    const all = data?.dailyTrend ?? [];
    const count = trendRange === "7" ? 7 : 30;
    return all.slice(-count);
  }, [data?.dailyTrend, trendRange]);

  const trendSummary = useMemo(() => {
    let requests = 0;
    let spentCny = 0;
    let userChargedCny = 0;
    let maxSpent = 0;
    for (const point of trendPoints) {
      requests += point.requests;
      spentCny += point.spentCny;
      userChargedCny += point.userChargedCny;
      if (point.spentCny > maxSpent) maxSpent = point.spentCny;
    }
    return { requests, spentCny, userChargedCny, maxSpent };
  }, [trendPoints]);

  const filteredUsers = useMemo(() => {
    const q = accountQuery.trim().toLowerCase();
    return users.filter((u) => {
      if (accountFilter === "active" && u.status !== "active") return false;
      if (accountFilter === "disabled" && u.status === "active") return false;
      if (accountActivity === "active_only" && (u.requestCount ?? 0) <= 0) return false;
      if (accountActivity === "zero_only" && (u.requestCount ?? 0) > 0) return false;
      if (accountTypeFilter === "email" && u.accountType !== "email") return false;
      if (accountTypeFilter === "guest" && u.accountType !== "guest") return false;
      if (!q) return true;
      return `${u.email ?? ""} ${u.userId}`.toLowerCase().includes(q);
    });
  }, [users, accountFilter, accountActivity, accountTypeFilter, accountQuery]);

  if (!isAdmin) {
    return <Navigate to="/" replace />;
  }

  async function run(operation: () => Promise<unknown>, okText = "已保存。") {
    setBusy(true);
    setMessage("");
    setError("");
    try {
      await operation();
      await refresh();
      setMessage(okText);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "操作失败。");
    } finally {
      setBusy(false);
    }
  }

  const openConnectionsCount = (data?.connections ?? []).filter((c) => c.enabled).length;
  const openModelsCount = (data?.connections ?? [])
    .filter((c) => c.enabled)
    .reduce((sum, c) => sum + c.models.length, 0);
  const totalBudget = Math.max(data?.config.totalBudgetCny ?? 0, 0.000001);
  const spentCny = data?.spentCny ?? Math.max(0, (data?.config.totalBudgetCny ?? 0) - (data?.availableCny ?? 0));
  const spentPct = data ? Math.min(100, (spentCny / totalBudget) * 100) : 0;
  const activeCount = data?.accountSummary?.active ?? users.filter((u) => u.status === "active").length;
  const disabledCount = data?.accountSummary?.disabled ?? users.filter((u) => u.status !== "active").length;

  return (
    <div className="admin-shell">
      <header className="admin-topbar">
        <div className="admin-topbar__inner">
          <div className="admin-topbar__brand">
            <Link to="/" className="admin-topbar__wordmark">Clew</Link>
            <StatusBadge tone="accent">网站管理</StatusBadge>
          </div>

          <nav className="admin-tabs" aria-label="管理员工作台导航">
            {ADMIN_TABS.map((tab) => {
              const isActive = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  className={`admin-tab${isActive ? " is-active" : ""}`}
                  aria-current={isActive ? "page" : undefined}
                  onClick={() => selectTab(tab.id)}
                >
                  <Icon name={tab.icon} size={14} />
                  <span>{tab.label}</span>
                  {tab.id === "usage" && (data?.unknown.length ?? 0) > 0 ? (
                    <span className="admin-tab__badge">{data!.unknown.length}</span>
                  ) : null}
                </button>
              );
            })}
          </nav>

          <div className="admin-topbar__actions">
            <button
              type="button"
              className="clew-ui-btn clew-ui-btn--ghost"
              disabled={busy}
              onClick={() => void refresh()}
            >
              <Icon name="refresh" size={14} />
              <span>刷新</span>
            </button>
            <Link to="/" className="clew-ui-btn clew-ui-btn--secondary">
              <Icon name="arrow-left" size={14} />
              <span>返回 Clew</span>
            </Link>
          </div>
        </div>
      </header>

      <main className="admin-main">
        {message ? <p className="settings-banner settings-banner--ok" role="status">{message}</p> : null}
        {error ? <p className="settings-banner settings-banner--error" role="alert">{error}</p> : null}

        {activeTab === "overview" ? (
          data ? (
            <>
              {/* KPI 概览 */}
              <div className="admin-kpi-grid">
                <div className="admin-kpi-card">
                  <span className="admin-kpi-card__label">平台免费服务</span>
                  <div>
                    <StatusBadge
                      tone={data.config.enabled && data.configured ? "success" : "muted"}
                      dot={data.config.enabled && data.configured}
                    >
                      {data.config.enabled && data.configured ? "已开放" : "未开放"}
                    </StatusBadge>
                  </div>
                  <span className="admin-kpi-card__sub">
                    开放连接 {openConnectionsCount} 个 · 模型 {openModelsCount} 个
                  </span>
                </div>

                <div className="admin-kpi-card">
                  <span className="admin-kpi-card__label">全站免费预算剩余</span>
                  <span className="admin-kpi-card__value">¥{amount(data.availableCny)}</span>
                  <div className="settings-quota-track" aria-hidden="true">
                    <span className="settings-quota-track__spent" style={{ width: `${spentPct}%` }} />
                  </div>
                  <span className="admin-kpi-card__sub">
                    已消耗 ¥{amount(spentCny)} / 总额 ¥{amount(data.config.totalBudgetCny)}
                  </span>
                </div>

                <button
                  type="button"
                  className="admin-kpi-card admin-kpi-card--action"
                  onClick={() => {
                    setUsageInitialMode(data.unknown.length > 0 ? "pending" : "all");
                    selectTab("usage");
                  }}
                >
                  <span className="admin-kpi-card__label">待核对异常</span>
                  <span className="admin-kpi-card__value">{data.unknown.length} 笔</span>
                  <span className="admin-kpi-card__sub">
                    {data.unknown.length > 0 ? "点击前往核对并结算" : "当前无挂账异常"}
                  </span>
                </button>

                <button
                  type="button"
                  className="admin-kpi-card admin-kpi-card--action"
                  onClick={() => selectTab("accounts")}
                >
                  <span className="admin-kpi-card__label">网站账号</span>
                  <span className="admin-kpi-card__value">{data.accountSummary?.total ?? accountsTotal ?? users.length}</span>
                  <span className="admin-kpi-card__sub">
                    正常 {activeCount} · 已停用 {disabledCount}
                  </span>
                </button>
              </div>

              {/* 成本与缓存命中率看板 */}
              <section className="settings-card" aria-label="成本与缓存命中率看板">
                <div className="settings-card__head">
                  <div>
                    <h2 className="settings-card__title">成本与缓存命中率看板</h2>
                    <p className="settings-card__desc">
                      默认只统计正式平台流量（自动剔除测试探测与文档解析），追踪各调用用途的 Prompt Cache 命中率与节省金额。
                    </p>
                  </div>
                  <div className="settings-row__inline" style={{ flexWrap: "wrap", gap: "8px" }}>
                    <SegmentedControl
                      value={costDays}
                      options={COST_DAYS_OPTIONS}
                      ariaLabel="成本统计天数"
                      onChange={setCostDays}
                    />
                    <SegmentedControl
                      value={costSource}
                      options={COST_SOURCE_OPTIONS}
                      ariaLabel="成本资金来源"
                      onChange={setCostSource}
                    />
                  </div>
                </div>

                {costMetrics ? (
                  <>
                    <div className="admin-kpi-grid">
                      <div className="admin-kpi-card">
                        <span className="admin-kpi-card__label">区间供应商支出</span>
                        <span className="admin-kpi-card__value">¥{amount(costMetrics.summary.totalSpendCny)}</span>
                        <span className="admin-kpi-card__sub">
                          用户实际扣减 ¥{amount(costMetrics.summary.totalUserChargedCny)}
                        </span>
                      </div>
                      <div className="admin-kpi-card">
                        <span className="admin-kpi-card__label">加权缓存命中率</span>
                        <span className="admin-kpi-card__value">
                          {(costMetrics.summary.weightedCacheHitRate * 100).toFixed(1)}%
                        </span>
                        <span className="admin-kpi-card__sub">
                          预估缓存节省 ¥{amount(costMetrics.summary.estimatedCacheSavingsCny)}
                        </span>
                      </div>
                      <div className="admin-kpi-card">
                        <span className="admin-kpi-card__label">总输入 Token</span>
                        <span className="admin-kpi-card__value">{costMetrics.summary.inputTokens.toLocaleString()}</span>
                        <span className="admin-kpi-card__sub">
                          命中 {costMetrics.summary.cacheHitTokens.toLocaleString()} · 未命中 {costMetrics.summary.cacheMissTokens.toLocaleString()}
                          {costMetrics.summary.cacheWriteTokens > 0 ? ` · 写入 ${costMetrics.summary.cacheWriteTokens.toLocaleString()}` : ""}
                        </span>
                      </div>
                      <div className="admin-kpi-card">
                        <span className="admin-kpi-card__label">总输出 Token</span>
                        <span className="admin-kpi-card__value">{costMetrics.summary.outputTokens.toLocaleString()}</span>
                        <span className="admin-kpi-card__sub">
                          有效完成 {costMetrics.summary.completedRequests} / {costMetrics.summary.requests} 次请求
                        </span>
                      </div>
                    </div>

                    <div className="admin-metrics-split">
                      <div className="admin-metrics-box">
                        <h3 className="admin-model-fieldset__title">按调用用途（purpose）拆解</h3>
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
                                    <td>{item.requests}</td>
                                    <td>{item.inputTokens.toLocaleString()} / {item.cacheHitTokens.toLocaleString()}</td>
                                    <td>{(item.cacheHitRate * 100).toFixed(1)}%</td>
                                    <td>¥{amount(item.spendCny)}</td>
                                    <td>¥{amount(item.estimatedSavingsCny)}</td>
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
                                    <td style={{ fontFamily: "var(--font-mono)" }}>{item.model}</td>
                                    <td>{item.requests}</td>
                                    <td>{item.inputTokens.toLocaleString()} / {item.outputTokens.toLocaleString()}</td>
                                    <td>{(item.cacheHitRate * 100).toFixed(1)}%</td>
                                    <td>¥{amount(item.spendCny)}</td>
                                  </tr>
                                ))
                              )}
                            </tbody>
                          </table>
                        </div>
                      </div>
                    </div>

                    <div className="admin-metrics-split">
                      <div className="admin-metrics-box">
                        <h3 className="admin-model-fieldset__title">每日缓存命中率趋势</h3>
                        <div className="admin-table-wrap">
                          <table className="admin-table">
                            <thead>
                              <tr>
                                <th>日期</th>
                                <th>调用次</th>
                                <th>输入 Token</th>
                                <th>命中率</th>
                                <th>支出</th>
                              </tr>
                            </thead>
                            <tbody>
                              {costMetrics.daily.filter((d) => d.requests > 0).length === 0 ? (
                                <tr><td colSpan={5}>区间内暂无活跃消耗日。</td></tr>
                              ) : (
                                costMetrics.daily
                                  .filter((d) => d.requests > 0)
                                  .slice()
                                  .reverse()
                                  .map((day) => (
                                    <tr key={day.date}>
                                      <td style={{ fontFamily: "var(--font-mono)" }}>{day.date}</td>
                                      <td>{day.requests}</td>
                                      <td>{day.inputTokens.toLocaleString()}</td>
                                      <td>{(day.cacheHitRate * 100).toFixed(1)}%</td>
                                      <td>¥{amount(day.spendCny)}</td>
                                    </tr>
                                  ))
                              )}
                            </tbody>
                          </table>
                        </div>
                      </div>

                      <div className="admin-metrics-box">
                        <h3 className="admin-model-fieldset__title">Top 消耗账号榜</h3>
                        <div className="admin-table-wrap">
                          <table className="admin-table">
                            <thead>
                              <tr>
                                <th>账号</th>
                                <th>调用次</th>
                                <th>输入 / 输出</th>
                                <th>支出</th>
                                <th>用户扣减</th>
                              </tr>
                            </thead>
                            <tbody>
                              {costMetrics.topAccounts.length === 0 ? (
                                <tr><td colSpan={5}>区间内暂无账号消费记录。</td></tr>
                              ) : (
                                costMetrics.topAccounts.map((acc) => (
                                  <tr key={acc.userId}>
                                    <td>
                                      <div>{acc.email ?? `访客 ${acc.userId.slice(0, 12)}`}</div>
                                      <div className="settings-note" style={{ fontFamily: "var(--font-mono)" }}>{acc.userId}</div>
                                    </td>
                                    <td>{acc.requests}</td>
                                    <td>{acc.inputTokens.toLocaleString()} / {acc.outputTokens.toLocaleString()}</td>
                                    <td>¥{amount(acc.spendCny)}</td>
                                    <td>¥{amount(acc.userChargedCny)}</td>
                                  </tr>
                                ))
                              )}
                            </tbody>
                          </table>
                        </div>
                      </div>
                    </div>
                  </>
                ) : (
                  <p className="settings-note">正在汇总成本与缓存指标…</p>
                )}
              </section>

              {/* 每日消耗趋势 */}
              <section className="settings-card" aria-label="平台消耗趋势">
                <div className="settings-card__head">
                  <div>
                    <h2 className="settings-card__title">平台免费调用消耗趋势</h2>
                    <p className="settings-card__desc">按自然日统计正式平台调用的支出与调用次数（测试调用单列，不计入）。</p>
                  </div>
                  <SegmentedControl
                    value={trendRange}
                    options={TREND_RANGE_OPTIONS}
                    ariaLabel="趋势时间区间"
                    onChange={setTrendRange}
                  />
                </div>

                <div className="admin-trend-summary">
                  <span>区间调用：<strong>{trendSummary.requests}</strong> 次</span>
                  <span>平台支出：<strong>¥{amount(trendSummary.spentCny)}</strong></span>
                  <span>用户扣减：<strong>¥{amount(trendSummary.userChargedCny)}</strong></span>
                </div>

                {trendPoints.length > 0 ? (
                  <>
                    <div className="admin-trend-chart" role="img" aria-label={`最近 ${trendRange} 天每日消耗柱状图`}>
                      {trendPoints.map((point) => {
                        const heightPct = trendSummary.maxSpent > 0
                          ? Math.max(4, Math.round((point.spentCny / trendSummary.maxSpent) * 100))
                          : 4;
                        return (
                          <div
                            key={point.date}
                            className="admin-trend-bar-col"
                            title={`${point.date}：${point.requests} 次调用，支出 ¥${amount(point.spentCny)}`}
                          >
                            <div
                              className={`admin-trend-bar${point.spentCny <= 0 ? " is-zero" : ""}`}
                              style={{ height: `${point.spentCny > 0 ? heightPct : 4}%` }}
                            />
                          </div>
                        );
                      })}
                    </div>
                    <div className="admin-trend-axis">
                      <span>{trendPoints[0]?.date}</span>
                      <span>{trendPoints[Math.floor(trendPoints.length / 2)]?.date}</span>
                      <span>{trendPoints[trendPoints.length - 1]?.date}</span>
                    </div>
                  </>
                ) : (
                  <p className="settings-note">暂无趋势数据。</p>
                )}
              </section>

              {/* 系统健康与线上体检 */}
              <section className="settings-card" aria-label="系统健康与线上体检">
                <div className="settings-card__head">
                  <div>
                    <h2 className="settings-card__title">系统健康与线上体检</h2>
                    <p className="settings-card__desc">
                      实时汇总容器内存、活跃 Runtime、数据盘剩余空间、最近在线热备与脱敏异常事件（不含密钥与用户正文）。
                    </p>
                  </div>
                  <div className="settings-row__inline">
                    <button
                      type="button"
                      className="clew-ui-btn clew-ui-btn--secondary"
                      disabled={!systemHealth}
                      onClick={() => {
                        if (!systemHealth) return;
                        void (async () => {
                          try {
                            await navigator.clipboard.writeText(JSON.stringify(systemHealth.checkupBundle, null, 2));
                            setMessage("已复制脱敏 AI 线上体检包（JSON）到剪贴板。");
                            setError("");
                          } catch {
                            setError("浏览器剪贴板权限受限，请展开下方预览手动复制。");
                          }
                        })();
                      }}
                    >
                      一键复制 AI 线上体检包（JSON）
                    </button>
                  </div>
                </div>

                {systemHealth ? (
                  <>
                    <div className="admin-kpi-grid">
                      <div className="admin-kpi-card">
                        <span className="admin-kpi-card__label">进程与内存（RSS）</span>
                        <span className="admin-kpi-card__value">{systemHealth.memory.rssMb} MB</span>
                        <span className="admin-kpi-card__sub">
                          堆已用 {systemHealth.memory.heapUsedMb} / {systemHealth.memory.heapTotalMb} MB · 运行 {Math.floor(systemHealth.process.uptimeSec / 60)} 分钟
                        </span>
                      </div>
                      <div className="admin-kpi-card">
                        <span className="admin-kpi-card__label">活跃用户 Runtime</span>
                        <span className="admin-kpi-card__value">
                          {systemHealth.runtimes.active} / {systemHealth.runtimes.max}
                        </span>
                        <span className="admin-kpi-card__sub">
                          版本 {systemHealth.process.releaseSha.slice(0, 12)} · {systemHealth.process.nodeVersion}
                        </span>
                      </div>
                      <div className="admin-kpi-card">
                        <span className="admin-kpi-card__label">数据盘空间</span>
                        <span className="admin-kpi-card__value">
                          {systemHealth.disk
                            ? `${(systemHealth.disk.availableBytes / (1024 ** 3)).toFixed(2)} GB 可用`
                            : "无法读取"}
                        </span>
                        <span className="admin-kpi-card__sub">
                          {systemHealth.disk
                            ? `总 ${(systemHealth.disk.totalBytes / (1024 ** 3)).toFixed(2)} GB · 已用 ${systemHealth.disk.usedPercent}%`
                            : "statfs 未返回磁盘指标"}
                        </span>
                      </div>
                      <div className="admin-kpi-card">
                        <span className="admin-kpi-card__label">最近在线热备</span>
                        <span className="admin-kpi-card__value">
                          {systemHealth.backup
                            ? (!systemHealth.backup.ok
                              ? (systemHealth.backup.skipped ? "已跳过（告警）" : "失败")
                              : systemHealth.backup.ageHours !== null
                                ? `${systemHealth.backup.ageHours} 小时前`
                                : "时间异常")
                            : "尚无记录"}
                        </span>
                        <span className="admin-kpi-card__sub">
                          {systemHealth.backup
                            ? (!systemHealth.backup.ok && systemHealth.backup.error
                              ? `${systemHealth.backup.mode} · ${systemHealth.backup.error}`
                              : `${systemHealth.backup.mode} · ${systemHealth.backup.databaseCount} 库 · ${systemHealth.backup.durationMs}ms`)
                            : "等待宿主机首次写入 backup-status.json"}
                        </span>
                      </div>
                    </div>

                    <div className="admin-trend-summary">
                      <span>HTTP 5xx：<strong>{systemHealth.eventStats.byCategory.http_5xx ?? 0}</strong></span>
                      <span>上游异常：<strong>{systemHealth.eventStats.byCategory.upstream_error ?? 0}</strong></span>
                      <span>SQLITE_BUSY：<strong>{systemHealth.eventStats.byCategory.sqlite_busy ?? 0}</strong></span>
                      <span>未捕获异常：<strong>{systemHealth.eventStats.byCategory.uncaught_error ?? 0}</strong></span>
                      <span>环形缓冲：{systemHealth.eventStats.bufferSize} / {systemHealth.eventStats.maxBufferSize}</span>
                    </div>

                    {systemHealth.proxyHealth && systemHealth.proxyHealth.untrustedForwardedCount > 0 ? (
                      <div className="settings-banner settings-banner--error" role="alert">
                        检测到 {systemHealth.proxyHealth.untrustedForwardedCount} 次含 X-Forwarded-For 的请求未命中 CLEW_TRUSTED_PROXIES 白名单（最近 {formatDateShort(systemHealth.proxyHealth.lastUntrustedForwardedAt)}）。请核对生产环境反代网段配置，避免所有访客共享同一代理 IP 桶。
                      </div>
                    ) : null}

                    <details className="admin-advanced-details">
                      <summary>查看最近脱敏事件与体检包 JSON（共 {systemHealth.recentEvents.length} 条）</summary>
                      <pre className="admin-code-block">{JSON.stringify(systemHealth.checkupBundle, null, 2)}</pre>
                    </details>
                  </>
                ) : (
                  <p className="settings-note">正在采集系统运行状态与热备摘要…</p>
                )}
              </section>

              {/* 额度与访问策略配置 */}
              <section className="settings-card" aria-label="额度与预算策略">
                <div className="settings-card__head">
                  <div>
                    <h2 className="settings-card__title">额度、防超额与访问策略</h2>
                    <p className="settings-card__desc">
                      管理访客赠送额度、全站免费总预算上限、超额截断策略与匿名访客入口；问答质量抽检与脱敏诊断请前往「问答审计」标签页。
                    </p>
                  </div>
                </div>
                <form
                  className="settings-stack"
                  onSubmit={(event) => {
                    event.preventDefault();
                    let payload: AdminData["config"];
                    try {
                      const trialCny = parseDraftNumber(policyDraft.trialCny, "每个新访客一次性额度", { min: 0 });
                      const totalBudgetCny = parseDraftNumber(policyDraft.totalBudgetCny, "全站累计免费预算", { min: 0 });
                      const emailBindBonusCny = parseDraftNumber(policyDraft.emailBindBonusCny, "首次绑定邮箱奖励", { min: 0 });
                      const aa = data.config.antiAbuse ?? DEFAULT_ADMIN_ANTI_ABUSE;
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
                        trialCny,
                        totalBudgetCny,
                        emailBindBonusCny,
                        antiAbuse: {
                          ...aa,
                          powBaseDifficulty,
                          powMaxDifficulty,
                          maxGrantsPerIp,
                          maxGrantsPerSubnet,
                          windowHours,
                        },
                      };
                    } catch (cause) {
                      setMessage("");
                      setError(cause instanceof Error ? cause.message : "策略配置参数无效。");
                      return;
                    }
                    void run(() => websiteApi("/v1/admin/billing", "PUT", payload), "策略配置已保存。");
                  }}
                >
                  <div className="admin-form-grid">
                    <label className="admin-field">
                      <span className="admin-field__label">每个新访客一次性额度（元）</span>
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
                      <span className="admin-field__label">首次绑定邮箱奖励（元，默认 0）</span>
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
                          checked={data.config.enabled}
                          ariaLabel="开放平台免费调用"
                          disabled={!data.configured}
                          onChange={(enabled) => setData({ ...data, config: { ...data.config, enabled } })}
                        />
                      </div>
                    </div>

                    <div className="settings-row settings-row--switch">
                      <div className="settings-row__meta">
                        <span className="settings-row__label">允许超额完成最后一次任务</span>
                        <p className="settings-row__hint">
                          默认关闭（推荐）：启用三层严格防超额（事前拦截 + 物理封顶 + 流式兜底），余额不足立即停止，零超额损耗。
                          开启后：当余额 &gt; 0 时允许完整完成最后一次对话或当前翻译批次，超额差额计入平台差额；后台静默辅助任务始终不允许超额。
                        </p>
                      </div>
                      <div className="settings-row__control settings-row__control--end">
                        <Switch
                          checked={Boolean(data.config.allowOverrunLastTask)}
                          ariaLabel="允许超额完成最后一次任务"
                          onChange={(allowOverrunLastTask) =>
                            setData({ ...data, config: { ...data.config, allowOverrunLastTask } })
                          }
                        />
                      </div>
                    </div>

                    <div className="settings-row settings-row--switch">
                      <div className="settings-row__meta">
                        <span className="settings-row__label">开放访客匿名体验</span>
                        <p className="settings-row__hint">
                          关闭后新访客无法创建匿名会话，需要邮箱登录后使用；已登录账号不受影响。
                        </p>
                      </div>
                      <div className="settings-row__control settings-row__control--end">
                        <Switch
                          checked={data.config.guestAccessEnabled !== false}
                          ariaLabel="开放访客匿名体验"
                          onChange={(guestAccessEnabled) =>
                            setData({ ...data, config: { ...data.config, guestAccessEnabled } })
                          }
                        />
                      </div>
                    </div>

                    {(() => {
                      const aa = data.config.antiAbuse ?? DEFAULT_ADMIN_ANTI_ABUSE;
                      const updateAntiAbuse = (patch: Partial<AntiAbuseConfig>) =>
                        setData({
                          ...data,
                          config: {
                            ...data.config,
                            antiAbuse: { ...aa, ...patch },
                          },
                        });
                      return (
                        <>
                          <div className="settings-row settings-row--switch">
                            <div className="settings-row__meta">
                              <span className="settings-row__label">启用四层防白嫖领额校验</span>
                              <p className="settings-row__hint">
                                结合设备标识、浏览器指纹、自托管动态 SHA-256 PoW 与 IP/网段滑动限额判定是否发放免费体验额度；未通过时仍允许创建 ¥0 访客账号，不阻断校园/企业共享 NAT 访问。
                              </p>
                            </div>
                            <div className="settings-row__control settings-row__control--end">
                              <Switch
                                checked={aa.enabled}
                                ariaLabel="启用四层防白嫖领额校验"
                                onChange={(enabled) => updateAntiAbuse({ enabled })}
                              />
                            </div>
                          </div>

                          {aa.enabled ? (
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
                                    checked={aa.requirePow}
                                    ariaLabel="要求 WebCrypto SHA-256 PoW 挑战"
                                    onChange={(requirePow) => updateAntiAbuse({ requirePow })}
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
                                        checked={aa.dedupeDeviceNonce}
                                        ariaLabel="设备标识去重"
                                        onChange={(dedupeDeviceNonce) => updateAntiAbuse({ dedupeDeviceNonce })}
                                      />
                                    </label>
                                    <label className="settings-note" style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
                                      <span>指纹 L2</span>
                                      <Switch
                                        checked={aa.dedupeFingerprint}
                                        ariaLabel="浏览器指纹去重"
                                        onChange={(dedupeFingerprint) => updateAntiAbuse({ dedupeFingerprint })}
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
                        </>
                      );
                    })()}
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

              {/* 专属邀请链接（免注册/面试官直通通道） */}
              <section className="settings-card" aria-label="专属邀请链接">
                <div className="settings-card__head">
                  <div>
                    <h2 className="settings-card__title">专属邀请链接（免注册体验通道）</h2>
                    <p className="settings-card__desc">
                      适用于简历投递或内测分享：访问者打开专属链接即免注册邮箱、免 PoW、不受单 IP 次数限制直接获得足额体验额度，按单人额度 × 人数上限严格兜底，随时可一键停用。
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
                        await refreshInvites();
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
                            try {
                              void navigator.clipboard.writeText(createdInvite.shareUrl).then(
                                () => setInviteFeedback({ tone: "ok", text: "已复制专属邀请链接到剪贴板。" }),
                                () => setInviteFeedback({ tone: "error", text: "无法自动复制，请手动选中上方链接复制。" }),
                              );
                            } catch {
                              setInviteFeedback({ tone: "error", text: "无法自动复制，请手动选中上方链接复制。" });
                            }
                          }}
                        >
                          复制链接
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
                          const statusLabel = !item.enabled
                            ? "已停用"
                            : expired
                              ? "已过期"
                              : exhausted
                                ? "已领完"
                                : "生效中";
                          const statusTone = item.active ? "success" : !item.enabled ? "danger" : "neutral";
                          return (
                            <tr key={item.id}>
                              <td>{item.label}</td>
                              <td style={{ fontFamily: "var(--font-mono)" }}>{item.codePrefix}…</td>
                              <td>¥{amount(item.grantCny)}</td>
                              <td>{item.usedCount} / {item.maxUses}</td>
                              <td>{item.expiresAt ? formatDateShort(item.expiresAt) : "永不过期"}</td>
                              <td><StatusBadge tone={statusTone}>{statusLabel}</StatusBadge></td>
                              <td>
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
                                        await refreshInvites();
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
                              </td>
                            </tr>
                          );
                        })
                      )}
                    </tbody>
                  </table>
                </div>
              </section>
            </>
          ) : (
            <div className="settings-card" role="status">
              <p className="settings-note">正在读取网站管理数据…</p>
            </div>
          )
        ) : null}

        {activeTab === "analytics" ? (
          <WebsiteAnalyticsAdmin />
        ) : null}

        {activeTab === "conversations" ? (
          <WebsiteConversationsAdmin />
        ) : null}

        {activeTab === "models" ? (
          <WebsiteModelAdmin onChanged={refresh} />
        ) : null}

        {activeTab === "usage" ? (
          <WebsiteUsageAdmin
            unknownCalls={data?.unknown ?? []}
            initialViewMode={usageInitialMode}
            onReconciled={refresh}
          />
        ) : null}

        {activeTab === "accounts" ? (
          <section className="settings-card" aria-label="账号管理">
            <div className="settings-card__head">
              <div>
                <h2 className="settings-card__title">网站账号管理</h2>
                <p className="settings-card__desc">
                  查看注册用户与访客的免费额度消耗情况，停用或恢复访问权限（不可停用当前管理员自身）。
                </p>
              </div>
            </div>

            <div className="admin-filter-bar">
              <SegmentedControl
                value={accountFilter}
                options={ACCOUNT_FILTER_OPTIONS}
                ariaLabel="账号状态筛选"
                onChange={setAccountFilter}
              />
              <SegmentedControl
                value={accountActivity}
                options={ACCOUNT_ACTIVITY_OPTIONS}
                ariaLabel="账号活跃度筛选"
                onChange={setAccountActivity}
              />
              <SegmentedControl
                value={accountTypeFilter}
                options={ACCOUNT_TYPE_OPTIONS}
                ariaLabel="账号类型筛选"
                onChange={setAccountTypeFilter}
              />
              <div className="settings-search-box" style={{ minWidth: "240px", flex: "0 1 320px" }}>
                <Icon name="search" size={14} className="settings-search-box__icon" />
                <input
                  type="search"
                  className="settings-input settings-search-box__input"
                  aria-label="搜索账号邮箱或 ID"
                  placeholder="搜索邮箱或访客 ID…"
                  value={accountQuery}
                  onChange={(event) => setAccountQuery(event.target.value)}
                />
              </div>
            </div>

            <div className="admin-table-wrap">
              <table className="admin-table">
                <thead>
                  <tr>
                    <th>账号</th>
                    <th>类型</th>
                    <th>角色 / 个人 Key</th>
                    <th>创建 / 最近活跃</th>
                    <th>调用次</th>
                    <th>状态</th>
                    <th>免费额度（已用 / 赠送 / 剩余）</th>
                    <th>操作</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredUsers.length === 0 ? (
                    <tr>
                      <td colSpan={8}>暂无符合条件的账号记录。</td>
                    </tr>
                  ) : (
                    filteredUsers.map((user) => (
                      <tr key={user.userId}>
                        <td>
                          <div>{user.email ?? `访客 ${user.userId.slice(0, 12)}`}</div>
                          <div className="settings-note" style={{ fontFamily: "var(--font-mono)" }}>{user.userId}</div>
                        </td>
                        <td>
                          <StatusBadge tone={user.accountType === "email" ? "accent" : "neutral"}>
                            {user.accountType === "email" ? "邮箱" : "访客"}
                          </StatusBadge>
                          {(() => {
                            const grantMeta = getTrialGrantDecisionMeta(user.trialGrantDecision);
                            return grantMeta ? (
                              <div className="settings-note" style={{ marginTop: "4px" }}>
                                <StatusBadge tone={grantMeta.tone}>{grantMeta.label}</StatusBadge>
                              </div>
                            ) : null;
                          })()}
                          {user.deviceTag || user.fingerprintTag ? (
                            <div
                              className="settings-note"
                              style={{ marginTop: "4px", fontFamily: "var(--font-mono)" }}
                              title="不可逆 HMAC 前 6 位。设备码相同 = 同一浏览器存储；指纹相同 = 同一设备/浏览器（无痕窗口会换设备码但指纹不变）。"
                            >
                              设备 {user.deviceTag ?? "—"} · 指纹 {user.fingerprintTag ?? "—"}
                            </div>
                          ) : null}
                        </td>
                        <td>
                          <div>{user.role === "admin" ? "管理员" : "普通用户"}</div>
                          <div className="settings-note">
                            {user.hasPersonalProvider ? "已配个人 Key" : "未配个人 Key"}
                          </div>
                        </td>
                        <td>
                          <div>创建 {formatDateShort(user.createdAt)}</div>
                          <div className="settings-note">
                            活跃 {user.lastActiveAt ? formatDateShort(user.lastActiveAt) : "暂无调用"}
                          </div>
                        </td>
                        <td>{user.requestCount ?? 0}</td>
                        <td>
                          <StatusBadge tone={user.status === "active" ? "success" : "danger"} dot>
                            {user.status === "active" ? "正常" : "已停用"}
                          </StatusBadge>
                        </td>
                        <td>
                          {user.wallet ? (
                            <>
                              <div>
                                已用 ¥{amount(user.wallet.spentCny)} / 赠送 ¥{amount(user.wallet.grantedCny)}
                              </div>
                              <div className="settings-note">
                                剩余 ¥{amount(user.wallet.availableCny)}
                                {user.wallet.reservedCny > 0 ? ` · 预留 ¥${amount(user.wallet.reservedCny)}` : ""}
                              </div>
                            </>
                          ) : (
                            "—"
                          )}
                        </td>
                        <td>
                          <div className="settings-row__inline">
                            <button
                              type="button"
                              className="clew-ui-btn clew-ui-btn--secondary"
                              disabled={busy}
                              onClick={() => openQuotaModal(user)}
                            >
                              调额
                            </button>
                            <button
                              type="button"
                              className={`clew-ui-btn ${user.status === "active" ? "clew-ui-btn--danger-outline" : "clew-ui-btn--secondary"}`}
                              disabled={busy || user.userId === account.user.id}
                              onClick={() => setToggleUserTarget(user)}
                            >
                              {user.status === "active" ? "停用" : "恢复"}
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
            <div className="settings-row__inline" style={{ justifyContent: "space-between", marginTop: "12px" }}>
              <span className="settings-note">
                {accountsTotal !== undefined
                  ? `共 ${accountsTotal} 个账号 · 已加载 ${users.length} 条`
                  : `已加载 ${filteredUsers.length} 条`}
              </span>
              {accountsHasMore && accountsNextCursor ? (
                <button
                  type="button"
                  className="clew-ui-btn clew-ui-btn--secondary"
                  disabled={busy || accountsLoadingMore}
                  onClick={() => void loadAccounts({ append: true, cursor: accountsNextCursor })}
                >
                  {accountsLoadingMore ? "加载中…" : "加载更多"}
                </button>
              ) : null}
            </div>
          </section>
        ) : null}
      </main>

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
          void run(
            () =>
              websiteApi("/v1/admin/accounts", "PUT", {
                userId: target.userId,
                disabled: target.status === "active",
              }),
            target.status === "active" ? "账号已停用。" : "账号已恢复。",
          );
        }}
      />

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
                    ? ` · 当前赠送 ¥${amount(quotaTarget.wallet.grantedCny)} / 已用 ¥${amount(quotaTarget.wallet.spentCny)} / 剩余 ¥${amount(quotaTarget.wallet.availableCny)}`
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
                      wallet: AdminUserRow["wallet"];
                    }>("/v1/admin/accounts/quota", "POST", {
                      userId: quotaTarget.userId,
                      deltaCny: parsedDelta,
                      reason: quotaReason.trim(),
                      eventId: quotaEventId,
                    });
                    setQuotaTarget((prev) => (prev ? { ...prev, wallet: res.wallet } : null));
                    setQuotaDelta("");
                    setQuotaReason("");
                    setQuotaEventId(`admin-quota-${typeof crypto !== "undefined" && typeof crypto.randomUUID === "function" ? crypto.randomUUID() : Date.now()}`);
                    const sign = res.adjustment.deltaCny > 0 ? "+" : "-";
                    setQuotaSuccess(`调额成功（${sign}¥${amount(Math.abs(res.adjustment.deltaCny))}），最新赠送总额 ¥${amount(res.adjustment.afterGrantedCny)}，已记入审计流水。`);
                    await Promise.all([refresh(), loadQuotaHistory(quotaTarget.userId)]);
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
                            <td>{item.deltaCny > 0 ? `+¥${amount(item.deltaCny)}` : `-¥${amount(Math.abs(item.deltaCny))}`}</td>
                            <td>¥{amount(item.beforeGrantedCny)} → ¥{amount(item.afterGrantedCny)}</td>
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
