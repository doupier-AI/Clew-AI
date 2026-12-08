import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  KNOWN_CALL_PURPOSES,
  type AdminBillingAdjustmentRow,
  type AdminUsageCallFamily,
  type AdminUsageSummary,
  type AdminUsageTaskGroupRow,
} from "@clew/capture-contracts";
import { websiteApi } from "../auth/website-session";
import { ConfirmDialog, Icon, Select, StatusBadge } from "../../components/ui";
import { CALL_PURPOSE_LABELS, formatCallPurpose, getCallStatusMeta } from "./usage-labels";
import { AdminPagination } from "../admin/AdminPagination";
import {
  formatBillingAdjustmentKind,
  formatCny,
  formatCompactNumber,
  formatMs,
  formatTimeShort,
  getPurposeFamily,
  type AdminNavigateFn,
  type UnknownBillingCall,
} from "../admin/admin-types";

export type { UnknownBillingCall };

interface PricingBreakdownLine {
  label: string;
  quantity: number;
  unitLabel: string;
  unitPrice: string;
  currency: string;
  subtotalCny: string;
}

interface PricingBreakdown {
  currency: string;
  cnyPerUnit: string;
  tierAboveInputTokens?: number;
  lines: PricingBreakdownLine[];
  totalCny: string;
  microCny?: number;
}

interface UsageRow {
  physicalRequestId: string;
  instanceId: string;
  userId: string;
  accountEmail?: string | null;
  workflowRunId?: string;
  workflowStepId?: string;
  requestedModel: string;
  returnedModel?: string;
  testRunId?: string;
  purpose?: string;
  recordKind?: string;
  status: string;
  reasonCode?: string;
  reasonDetail?: string;
  createdAt?: string;
  completedAt?: string;
  firstByteAt?: string;
  latencyMs?: number | null;
  ttftMs?: number | null;
  cacheHitRate?: number | null;
  quotaCategory?: string;
  budgetClampedMaxTokens?: number;
  budgetStopped?: boolean;
  amountBasis?: string;
  fundingSource?: string;
  reservedCny?: number;
  userChargedCny?: number;
  userSettlementAmount?: { cny: string; estimated?: boolean };
  supplierUsageAmount?: { cny: string };
  supplierBilledAmount?: { cny: string };
  platformDifferenceCny?: number;
  differenceBasis?: string;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    inputCacheHitTokens?: number;
    inputCacheWriteTokens?: number;
  };
  pricingBreakdown?: PricingBreakdown;
}

type TaskGroupRow = AdminUsageTaskGroupRow<UsageRow>;
type UsageSummaryTotals = AdminUsageSummary;

type CategoryTabId = AdminUsageCallFamily | "adjustments";

const PURPOSE_FILTER_OPTIONS = [
  { value: "", label: "全部细分用途" },
  ...KNOWN_CALL_PURPOSES.map((purpose) => ({ value: purpose, label: CALL_PURPOSE_LABELS[purpose] })),
];

const STATUS_FILTER_OPTIONS = [
  { value: "", label: "全部状态" },
  { value: "completed", label: "已完成" },
  { value: "aborted_estimated", label: "已取消（按估结算）" },
  { value: "budget_stopped", label: "额度封顶停止" },
  { value: "local_rejected", label: "本地拦截" },
  { value: "rejected", label: "上游拒收" },
  { value: "failed", label: "失败" },
  { value: "unknown", label: "待核对" },
  { value: "started", label: "进行中" },
] as const;

const FUNDING_FILTER_OPTIONS = [
  { value: "", label: "全部渠道" },
  { value: "platform", label: "平台免费额度" },
  { value: "personal", label: "个人 API Key" },
  { value: "subscription", label: "订阅通道" },
  { value: "infrastructure", label: "基础设施 / 解析" },
] as const;

function describeTerminalStatus(row: UsageRow): { title: string; detail: string } {
  switch (row.status) {
    case "completed":
      return {
        title: "正常完成并按实耗结算",
        detail: row.usage
          ? "上游已返回完整 usage 并完成冻结单价结算。"
          : row.fundingSource === "subscription"
            ? "订阅通道完成本次调用，不按 token 扣费。"
            : "调用已完成，请结合通道确认是否无 token 用量返回值。",
      };
    case "aborted_estimated":
      return {
        title: "用户停止或空闲超时 · 已按保守估算封顶扣减个人额度",
        detail: `原因码：${row.reasonCode ?? "user_cancel"}。已按保守估算释放剩余预留；全站预算仅在核对实单后计入供应商实耗。`,
      };
    case "budget_stopped":
      return {
        title: "流式实时预算触顶截断",
        detail: row.userSettlementAmount?.estimated
          ? "生成过程中触发剩余可用额度止损线并主动中断，未取得上游精确 usage 时已按保守估算封顶扣减用户余额。"
          : "生成过程中触发剩余可用额度止损线并主动中断，已按上游最后回报 usage 完成精确结算。",
      };
    case "local_rejected":
      return {
        title: "请求未发出 · 本地校验或预算准入拦截",
        detail: `未产生上游费用（¥0）。拦截码：${row.reasonCode ?? "local_rejected"}${row.reasonDetail ? `（${row.reasonDetail}）` : ""}。`,
      };
    case "rejected":
      return {
        title: "请求在首字节/正文发送前被中止或上游拒收",
        detail: `已全额释放预留（¥0）。原因码：${row.reasonCode ?? "rejected"}${row.reasonDetail ? `（${row.reasonDetail}）` : ""}。`,
      };
    case "unknown":
      return {
        title: "异常终态 · 预留冻结待人工核对",
        detail: `未能确定上游真实扣费状态（原因码：${row.reasonCode ?? "unknown"}${row.reasonDetail ? `，${row.reasonDetail}` : ""}）。请在「待核对挂账」页签中按账单核销。`,
      };
    default:
      return {
        title: `当前状态：${getCallStatusMeta(row.status).label}`,
        detail: row.reasonCode ? `附加原因码：${row.reasonCode}` : "正在执行或等待终态回报。",
      };
  }
}

export interface WebsiteUsageAdminProps {
  unknownCalls?: UnknownBillingCall[];
  initialViewMode?: CategoryTabId;
  initialUserId?: string;
  initialTaskId?: string;
  initialRequestId?: string;
  initialQuery?: string;
  lockedUserId?: string;
  compact?: boolean;
  availableModels?: string[];
  refreshSignal?: number;
  onNavigate?: AdminNavigateFn;
  onReconciled?: () => Promise<void>;
}

export function WebsiteUsageAdmin({
  unknownCalls = [],
  initialViewMode = "all",
  initialUserId = "",
  initialTaskId = "",
  initialRequestId = "",
  initialQuery = "",
  lockedUserId,
  compact = false,
  availableModels = [],
  refreshSignal = 0,
  onNavigate,
  onReconciled,
}: WebsiteUsageAdminProps) {
  const [category, setCategory] = useState<CategoryTabId>(initialViewMode);
  const [groupBy, setGroupBy] = useState<"request" | "task">("request");
  const [userIdFilter, setUserIdFilter] = useState(lockedUserId ? "" : initialUserId);
  const [searchInput, setSearchInput] = useState(
    initialRequestId || initialTaskId || initialQuery || "",
  );
  const [debouncedSearch, setDebouncedSearch] = useState(
    initialRequestId || initialTaskId || initialQuery || "",
  );
  const [modelFilter, setModelFilter] = useState("");
  const [purposeFilter, setPurposeFilter] = useState("");
  const [statusFilter, setStatusFilter] = useState("");
  const [fundingFilter, setFundingFilter] = useState("");
  const [fromDate, setFromDate] = useState("");
  const [toDate, setToDate] = useState("");
  const [testRunIdFilter, setTestRunIdFilter] = useState("");
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(compact ? 20 : 50);

  const [rows, setRows] = useState<UsageRow[]>([]);
  const [taskGroups, setTaskGroups] = useState<TaskGroupRow[]>([]);
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});
  const [adjustments, setAdjustments] = useState<AdminBillingAdjustmentRow[]>([]);
  const [total, setTotal] = useState(0);
  const [totalPages, setTotalPages] = useState(1);
  const [summary, setSummary] = useState<UsageSummaryTotals | null>(null);
  const [loading, setLoading] = useState(false);

  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [drawerError, setDrawerError] = useState("");

  // Fixed Right Slide-Over Drawer + Protected Refund State
  const [selected, setSelected] = useState<UsageRow | undefined>();
  const [refundOpen, setRefundOpen] = useState(false);
  const [refundAmount, setRefundAmount] = useState("");
  const [refundEvidence, setRefundEvidence] = useState("");
  const [refundEventId, setRefundEventId] = useState(() => crypto.randomUUID());
  const [refundConfirmOpen, setRefundConfirmOpen] = useState(false);
  const [saving, setSaving] = useState(false);

  // Pending reconciliation forms
  const [actual, setActual] = useState<Record<string, string>>({});
  const [currencies, setCurrencies] = useState<Record<string, string>>({});
  const [exchangeRates, setExchangeRates] = useState<Record<string, string>>({});
  const [billEvidence, setBillEvidence] = useState<Record<string, string>>({});
  const [usageEvidence, setUsageEvidence] = useState<Record<string, string>>({});
  const [eventIds, setEventIds] = useState<Record<string, string>>({});

  const seqRef = useRef(0);
  const autoOpenReqRef = useRef<string>(initialRequestId);
  const prevUrlFilterRef = useRef({ initialRequestId, initialTaskId, initialQuery, initialUserId });

  useEffect(() => {
    setCategory(initialViewMode);
    setPage(1);
  }, [initialViewMode]);

  useEffect(() => {
    const prev = prevUrlFilterRef.current;
    if (
      prev.initialRequestId === initialRequestId &&
      prev.initialTaskId === initialTaskId &&
      prev.initialQuery === initialQuery &&
      prev.initialUserId === initialUserId
    ) {
      return;
    }
    prevUrlFilterRef.current = { initialRequestId, initialTaskId, initialQuery, initialUserId };

    if (initialRequestId && initialRequestId !== prev.initialRequestId) {
      setCategory("all");
      setGroupBy("request");
      setModelFilter("");
      setPurposeFilter("");
      setStatusFilter("");
      setFundingFilter("");
      setFromDate("");
      setToDate("");
      setTestRunIdFilter("");
      setUserIdFilter("");
      setSearchInput(initialRequestId);
      setDebouncedSearch(initialRequestId);
      autoOpenReqRef.current = initialRequestId;
      setPage(1);
      return;
    }

    if (prev.initialUserId !== initialUserId && !lockedUserId) {
      setUserIdFilter(initialUserId);
      setPage(1);
    }
    if (
      prev.initialRequestId !== initialRequestId ||
      prev.initialTaskId !== initialTaskId ||
      prev.initialQuery !== initialQuery
    ) {
      const incoming = initialRequestId || initialTaskId || initialQuery || "";
      setSearchInput(incoming);
      setDebouncedSearch(incoming);
      setPage(1);
    }
  }, [initialRequestId, initialTaskId, initialQuery, initialUserId, lockedUserId]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedSearch(searchInput.trim());
      setPage(1);
    }, 240);
    return () => window.clearTimeout(timer);
  }, [searchInput]);

  useEffect(() => {
    if (!selected) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !refundConfirmOpen) setSelected(undefined);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [selected, refundConfirmOpen]);

  const effectiveUserId = lockedUserId || userIdFilter;

  const load = useCallback(async () => {
    const seq = ++seqRef.current;
    setLoading(true);
    setError("");
    try {
      if (category === "adjustments") {
        const qs = new URLSearchParams({
          page: String(page),
          pageSize: String(pageSize),
        });
        if (effectiveUserId) qs.set("userId", effectiveUserId);
        const res = await websiteApi<{
          items: AdminBillingAdjustmentRow[];
          total: number;
          page: number;
          pageSize: number;
          totalPages: number;
        }>(`/v1/admin/billing/adjustments?${qs.toString()}`);
        if (seqRef.current !== seq) return;
        setAdjustments(res.items);
        setTotal(res.total);
        setTotalPages(Math.max(1, res.totalPages));
        setSummary(null);
        return;
      }

      const qs = new URLSearchParams({
        page: String(page),
        pageSize: String(pageSize),
      });
      if (effectiveUserId) qs.set("userId", effectiveUserId);
      if (category === "test") {
        qs.set("testOnly", "1");
        if (testRunIdFilter.trim()) qs.set("testRunId", testRunIdFilter.trim());
      } else {
        qs.set("category", category);
      }
      if (category === "pending") {
        qs.set("status", "unknown");
      } else if (statusFilter) {
        qs.set("status", statusFilter);
      }
      if (modelFilter) qs.set("model", modelFilter);
      if (purposeFilter) qs.set("purpose", purposeFilter);
      if (fundingFilter) qs.set("fundingSource", fundingFilter);
      if (fromDate) qs.set("from", fromDate);
      if (toDate) qs.set("to", toDate);
      if (debouncedSearch) qs.set("q", debouncedSearch);

      if (groupBy === "task") {
        qs.set("groupBy", "task");
        const res = await websiteApi<{
          groups: TaskGroupRow[];
          total: number;
          totalPages?: number;
          summary?: UsageSummaryTotals;
        }>(`/v1/admin/usage?${qs.toString()}`);
        if (seqRef.current !== seq) return;
        setTaskGroups(res.groups ?? []);
        setRows([]);
        setTotal(res.total ?? 0);
        setTotalPages(Math.max(1, res.totalPages ?? Math.ceil((res.total ?? 0) / pageSize)));
        setSummary(res.summary ?? null);
      } else {
        const res = await websiteApi<{
          requests: UsageRow[];
          total?: number;
          totalPages?: number;
          summary?: UsageSummaryTotals;
        }>(`/v1/admin/usage?${qs.toString()}`);
        if (seqRef.current !== seq) return;
        const list = res.requests ?? [];
        setRows(list);
        setTaskGroups([]);
        setTotal(res.total ?? list.length);
        setTotalPages(Math.max(1, res.totalPages ?? Math.ceil((res.total ?? list.length) / pageSize)));
        setSummary(res.summary ?? null);

        // If deep-linked with a requestId, auto-open its right slide-over drawer!
        if (autoOpenReqRef.current) {
          const hit = list.find((r) => r.physicalRequestId === autoOpenReqRef.current) ?? (list.length === 1 ? list[0] : undefined);
          if (hit) {
            openDrawer(hit);
            autoOpenReqRef.current = "";
          }
        }
      }
    } catch (cause) {
      if (seqRef.current !== seq) return;
      setError(cause instanceof Error ? cause.message : "读取费用与对账记录失败。");
    } finally {
      if (seqRef.current === seq) setLoading(false);
    }
  }, [
    category,
    groupBy,
    page,
    pageSize,
    effectiveUserId,
    debouncedSearch,
    modelFilter,
    purposeFilter,
    statusFilter,
    fundingFilter,
    fromDate,
    toDate,
    testRunIdFilter,
  ]);

  useEffect(() => {
    void load();
  }, [load, refreshSignal]);

  function openDrawer(row: UsageRow) {
    setSelected(row);
    setDrawerError("");
    setRefundOpen(false);
    setRefundAmount("");
    setRefundEvidence("");
    setRefundEventId(crypto.randomUUID());
    setRefundConfirmOpen(false);
  }

  async function runQuickReconcile(callId: string, resolution: "settle_estimated" | "release_zero") {
    const evidenceText = billEvidence[callId]?.trim();
    if (!evidenceText) {
      setError("请先填写该笔请求的核对依据，再执行快捷结清或归零释放。");
      return;
    }
    const eventId = eventIds[callId] ?? crypto.randomUUID();
    setEventIds((curr) => ({ ...curr, [callId]: eventId }));
    setSaving(true);
    setError("");
    setMessage("");
    try {
      const targetCall = unknownCalls.find((c) => c.id === callId);
      const originalCurrency = targetCall?.currency ?? "CNY";
      const selectedCurrency = currencies[callId] ?? originalCurrency;
      const defaultRate =
        selectedCurrency === originalCurrency && targetCall?.cnyPerUnit !== undefined
          ? String(targetCall.cnyPerUnit)
          : "";
      const selectedRate = exchangeRates[callId] ?? defaultRate;
      const hasAmount = Boolean(actual[callId]?.trim());
      await websiteApi("/v1/admin/billing/reconcile", "POST", {
        callId,
        eventId,
        resolution,
        evidence: evidenceText,
        ...(hasAmount
          ? {
              original: actual[callId],
              currency: selectedCurrency,
              ...(selectedCurrency !== "CNY" && selectedRate ? { cnyPerUnit: selectedRate } : {}),
            }
          : {}),
      });
      setEventIds((curr) => {
        const next = { ...curr };
        delete next[callId];
        return next;
      });
      await load();
      await onReconciled?.();
      setMessage(
        resolution === "release_zero"
          ? `已将请求 ${callId} 归零释放预留。`
          : `已按保守估算结清请求 ${callId}。`,
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "快捷核对失败。");
    } finally {
      setSaving(false);
    }
  }

  async function executeConfirmedRefund() {
    if (!selected || saving) return;
    setSaving(true);
    setDrawerError("");
    setError("");
    setMessage("");
    try {
      await websiteApi("/v1/admin/billing/refund", "POST", {
        callId: selected.physicalRequestId,
        eventId: refundEventId,
        evidence: refundEvidence.trim(),
        amountCny: refundAmount.trim(),
      });
      setRefundConfirmOpen(false);
      setRefundOpen(false);
      setSelected(undefined);
      await load();
      await onReconciled?.();
      setMessage(`已对请求 ${selected.physicalRequestId.slice(0, 12)} 退款 ¥${refundAmount.trim()} 并退回用户额度。`);
    } catch (cause) {
      setRefundConfirmOpen(false);
      setDrawerError(cause instanceof Error ? cause.message : "退款调整失败。");
    } finally {
      setSaving(false);
    }
  }

  const dynamicModelOptions = useMemo(() => {
    const set = new Set<string>(availableModels);
    for (const r of rows) {
      if (r.requestedModel) set.add(r.requestedModel);
    }
    for (const g of taskGroups) {
      for (const m of g.models) set.add(m);
    }
    return [
      { value: "", label: "全部模型" },
      ...[...set].sort().map((m) => ({ value: m, label: m })),
    ];
  }, [availableModels, rows, taskGroups]);

  const categoryTabs: Array<{ id: CategoryTabId; label: string; count?: number }> = [
    { id: "all", label: "全部正式" },
    { id: "foreground_qa", label: "前台问答与解释" },
    { id: "document_ops", label: "文档翻译与解析" },
    { id: "background_aux", label: "后台辅助与联网" },
    { id: "pending", label: "待核对挂账", count: unknownCalls.length },
    { id: "adjustments", label: "调账与退款流水" },
    { id: "test", label: "测试探针" },
  ];

  const canRefundSelected = Boolean(
    selected &&
      selected.fundingSource === "platform" &&
      !selected.testRunId &&
      (selected.userChargedCny ?? 0) > 0 &&
      selected.status !== "local_rejected" &&
      selected.status !== "rejected",
  );

  function resetFilters() {
    if (!lockedUserId) setUserIdFilter("");
    setSearchInput("");
    setDebouncedSearch("");
    setModelFilter("");
    setPurposeFilter("");
    setStatusFilter("");
    setFundingFilter("");
    setFromDate("");
    setToDate("");
    setTestRunIdFilter("");
    setPage(1);
    if (onNavigate && !lockedUserId && (initialUserId || initialTaskId || initialRequestId || initialQuery)) {
      onNavigate({ tab: "usage", ...(category !== "all" && category !== "adjustments" ? { category } : {}) });
    }
  }

  return (
    <div className="settings-stack">
      <section className={compact ? "settings-stack" : "adm-card"} aria-label="费用与对账">
        {!compact ? (
          <div className="adm-card__head">
            <div>
              <h2 className="adm-card__title">费用流水、分类审计与对账工作台</h2>
              <p className="adm-card__desc">
                按业务大类拆分前台问答、文档处理与后台辅助调用；支持统一搜索邮箱/userId/taskId/requestId、按任务分组折叠，以及右侧抽屉计费公式与受保护的二次确认退款。
              </p>
            </div>

            {category !== "adjustments" ? (
              <div className="adm-seg-group" role="radiogroup" aria-label="调用列表聚合方式">
                <button
                  type="button"
                  role="radio"
                  aria-checked={groupBy === "request"}
                  className={`adm-seg-btn${groupBy === "request" ? " is-active" : ""}`}
                  onClick={() => { setGroupBy("request"); setPage(1); }}
                >
                  按物理请求
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={groupBy === "task"}
                  className={`adm-seg-btn${groupBy === "task" ? " is-active" : ""}`}
                  onClick={() => { setGroupBy("task"); setPage(1); }}
                >
                  按任务 (taskId) 分组
                </button>
              </div>
            ) : null}
          </div>
        ) : null}

        {/* 业务分类页签 */}
        <div className="adm-cat-tabs" role="tablist" aria-label="费用调用分类">
          {categoryTabs.map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={category === tab.id}
              className={`adm-cat-tab${category === tab.id ? " is-active" : ""}`}
              onClick={() => {
                setCategory(tab.id);
                setPage(1);
              }}
            >
              <span>{tab.label}</span>
              {typeof tab.count === "number" && tab.count > 0 ? (
                <span className="adm-cat-tab__count">{tab.count}</span>
              ) : null}
            </button>
          ))}
        </div>

        {message ? <p className="settings-banner settings-banner--ok" role="status">{message}</p> : null}
        {error ? <p className="settings-banner settings-banner--error" role="alert">{error}</p> : null}

        {!lockedUserId && userIdFilter ? (
          <div className="settings-row__inline" style={{ gap: "8px", flexWrap: "wrap" }}>
            <span className="adm-status-chip">
              <span>限定账号</span>
              <span className="adm-mono">{userIdFilter}</span>
              <button
                type="button"
                className="clew-ui-btn clew-ui-btn--ghost"
                style={{ padding: "2px 6px", minHeight: "auto" }}
                onClick={() => {
                  setUserIdFilter("");
                  setPage(1);
                  if (onNavigate && initialUserId) {
                    onNavigate({ tab: "usage" });
                  }
                }}
              >
                清除
              </button>
            </span>
          </div>
        ) : null}

        {/* 当前筛选汇总条 */}
        {summary && category !== "adjustments" ? (
          <div className="adm-summary-strip" aria-label="当前筛选汇总">
            <span>匹配调用 <strong>{summary.requests.toLocaleString("zh-CN")}</strong> 笔</span>
            <span>供应商支出 <strong>¥{formatCny(summary.supplierSpendCny, 4)}</strong></span>
            <span>用户扣减 <strong>¥{formatCny(summary.userChargedCny, 4)}</strong></span>
            <span>平台差额 <strong>¥{formatCny(summary.platformDifferenceCny, 4)}</strong></span>
            <span>
              Token <strong>{formatCompactNumber(summary.inputTokens)}</strong> 入 (命中 {formatCompactNumber(summary.cacheHitTokens)}) / <strong>{formatCompactNumber(summary.outputTokens)}</strong> 出
            </span>
            {summary.pendingCount > 0 ? (
              <span style={{ color: "var(--danger)" }}>
                待核对 <strong>{summary.pendingCount}</strong> 笔
              </span>
            ) : null}
          </div>
        ) : null}

        {/* 待核对挂账处理区 */}
        {category === "pending" && !compact ? (
          unknownCalls.length === 0 ? (
            <div className="settings-empty-box">
              <p className="settings-note">当前没有待核对的异常挂账调用。所有三层严格封顶停止的请求均已精确结算。</p>
            </div>
          ) : (
            <div className="settings-stack">
              {unknownCalls.map((call) => {
                const originalCurrency = call.currency ?? "CNY";
                const selectedCurrency = currencies[call.id] ?? originalCurrency;
                const defaultRate =
                  selectedCurrency === originalCurrency && call.cnyPerUnit !== undefined
                    ? String(call.cnyPerUnit)
                    : "";
                const selectedRate = exchangeRates[call.id] ?? defaultRate;
                const extraCurrency = call.currency?.trim();
                const currencyOptions = [
                  { value: "CNY", label: "CNY（人民币）" },
                  { value: "USD", label: "USD（美元）" },
                  ...(extraCurrency && extraCurrency !== "CNY" && extraCurrency !== "USD"
                    ? [{ value: extraCurrency, label: extraCurrency }]
                    : []),
                ];
                return (
                  <form
                    key={call.id}
                    className="admin-reconcile-card"
                    onSubmit={(event) => {
                      event.preventDefault();
                      const eventId = eventIds[call.id] ?? crypto.randomUUID();
                      setEventIds((curr) => ({ ...curr, [call.id]: eventId }));
                      setSaving(true);
                      setError("");
                      setMessage("");
                      void (async () => {
                        try {
                          await websiteApi("/v1/admin/billing/reconcile", "POST", {
                            callId: call.id,
                            eventId,
                            original: actual[call.id],
                            currency: selectedCurrency,
                            ...(selectedCurrency !== "CNY" ? { cnyPerUnit: selectedRate } : {}),
                            evidence: billEvidence[call.id],
                            usage: usageEvidence[call.id]?.trim() ? JSON.parse(usageEvidence[call.id]!) : undefined,
                          });
                          setEventIds((curr) => {
                            const next = { ...curr };
                            delete next[call.id];
                            return next;
                          });
                          await load();
                          await onReconciled?.();
                          setMessage(`已记录请求 ${call.id} 的账单核对结果。`);
                        } catch (cause) {
                          setError(cause instanceof Error ? cause.message : "核对保存失败。");
                        } finally {
                          setSaving(false);
                        }
                      })();
                    }}
                  >
                    <p className="admin-reconcile-card__meta">
                      请求 {call.id} · {call.model} · 当前预留 ¥{formatCny(call.reservedCny, 4)}
                    </p>
                    <div className="admin-form-grid">
                      <div className="admin-field">
                        <span className="admin-field__label">账单币种</span>
                        <Select
                          ariaLabel="账单币种"
                          value={selectedCurrency}
                          options={currencyOptions}
                          onChange={(nextCurrency) => setCurrencies({ ...currencies, [call.id]: nextCurrency })}
                        />
                      </div>
                      <label className="admin-field">
                        <span className="admin-field__label">供应商确认费用（{selectedCurrency}）</span>
                        <input
                          className="settings-input"
                          required
                          type="number"
                          min="0"
                          step="any"
                          value={actual[call.id] ?? ""}
                          onChange={(event) => setActual({ ...actual, [call.id]: event.target.value })}
                        />
                      </label>
                      {selectedCurrency !== "CNY" ? (
                        <label className="admin-field">
                          <span className="admin-field__label">折算人民币汇率 (cnyPerUnit)</span>
                          <input
                            className="settings-input"
                            required
                            type="number"
                            min="0"
                            step="any"
                            value={selectedRate}
                            onChange={(event) => setExchangeRates({ ...exchangeRates, [call.id]: event.target.value })}
                          />
                        </label>
                      ) : null}
                      <label className="admin-field">
                        <span className="admin-field__label">账单依据</span>
                        <input
                          className="settings-input"
                          required
                          placeholder="例如：DeepSeek 2026-12 账单号 #..."
                          value={billEvidence[call.id] ?? ""}
                          onChange={(event) => setBillEvidence({ ...billEvidence, [call.id]: event.target.value })}
                        />
                      </label>
                    </div>
                    <label className="admin-field">
                      <span className="admin-field__label">供应商用量 JSON（可选）</span>
                      <textarea
                        className="settings-textarea"
                        placeholder='{"inputTokens":100,"outputTokens":20}'
                        value={usageEvidence[call.id] ?? ""}
                        onChange={(event) => setUsageEvidence({ ...usageEvidence, [call.id]: event.target.value })}
                      />
                    </label>
                    <div className="settings-row__inline" style={{ flexWrap: "wrap", gap: "8px" }}>
                      <button type="submit" className="clew-ui-btn clew-ui-btn--primary" disabled={saving}>
                        记录精确账单核对
                      </button>
                      <button
                        type="button"
                        className="clew-ui-btn clew-ui-btn--secondary"
                        disabled={saving}
                        onClick={() => void runQuickReconcile(call.id, "settle_estimated")}
                      >
                        按估算结清
                      </button>
                      <button
                        type="button"
                        className="clew-ui-btn clew-ui-btn--ghost"
                        disabled={saving}
                        onClick={() => void runQuickReconcile(call.id, "release_zero")}
                      >
                        归零释放预留
                      </button>
                    </div>
                  </form>
                );
              })}
            </div>
          )
        ) : null}

        {category === "test" ? (
          <p className="settings-note">
            测试调用仅由带「测试批次号」运行的真实模型验收探针脚本产生，不扣用户额度、不计入成本看板。
          </p>
        ) : null}

        {/* 筛选栏（非调账流水页签） */}
        {category !== "adjustments" ? (
          <div className="adm-filter-row">
            <div className="adm-search-input-wrap">
              <Icon name="search" size={14} className="adm-search-input-wrap__icon" />
              <input
                type="search"
                className="adm-search-input-wrap__input"
                aria-label="统一搜索费用调用记录"
                placeholder="搜索邮箱 / userId / taskId / requestId / 模型…"
                value={searchInput}
                onChange={(event) => setSearchInput(event.target.value)}
              />
            </div>

            <select
              className="adm-compact-select"
              aria-label="资金来源"
              value={fundingFilter}
              onChange={(event) => { setFundingFilter(event.target.value); setPage(1); }}
            >
              {FUNDING_FILTER_OPTIONS.map((opt) => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
            </select>

            <select
              className="adm-compact-select"
              aria-label="终态筛选"
              disabled={category === "pending"}
              value={category === "pending" ? "unknown" : statusFilter}
              onChange={(event) => { setStatusFilter(event.target.value); setPage(1); }}
            >
              {STATUS_FILTER_OPTIONS.map((opt) => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
            </select>

            <select
              className="adm-compact-select"
              aria-label="调用用途"
              value={purposeFilter}
              onChange={(event) => { setPurposeFilter(event.target.value); setPage(1); }}
            >
              {PURPOSE_FILTER_OPTIONS.map((opt) => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
            </select>

            <select
              className="adm-compact-select"
              aria-label="模型筛选"
              value={modelFilter}
              onChange={(event) => { setModelFilter(event.target.value); setPage(1); }}
            >
              {dynamicModelOptions.map((opt) => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
            </select>

            {category === "test" ? (
              <input
                type="text"
                className="adm-compact-input"
                style={{ width: "140px" }}
                aria-label="测试批次号"
                placeholder="测试批次号…"
                value={testRunIdFilter}
                onChange={(event) => { setTestRunIdFilter(event.target.value); setPage(1); }}
              />
            ) : null}

            <input
              type="date"
              className="adm-compact-input"
              aria-label="起始日期"
              value={fromDate}
              onChange={(event) => { setFromDate(event.target.value); setPage(1); }}
            />
            <span className="settings-note">至</span>
            <input
              type="date"
              className="adm-compact-input"
              aria-label="结束日期"
              value={toDate}
              onChange={(event) => { setToDate(event.target.value); setPage(1); }}
            />

            <button type="button" className="clew-ui-btn clew-ui-btn--ghost" onClick={resetFilters}>
              重置
            </button>
          </div>
        ) : null}

        {/* 列表 A：调账与退款审计流水 */}
        {category === "adjustments" ? (
          <div className="admin-table-wrap">
            <table className="admin-table">
              <thead>
                <tr>
                  <th>时间</th>
                  <th>动作类型</th>
                  <th>关联账号</th>
                  <th>关联物理请求</th>
                  <th>模型</th>
                  <th>调整金额</th>
                  <th>核对 / 退款依据</th>
                </tr>
              </thead>
              <tbody>
                {adjustments.length === 0 ? (
                  <tr><td colSpan={7}>{loading ? "正在加载调账与退款流水…" : "暂无核对或退款调整记录。"}</td></tr>
                ) : (
                  adjustments.map((adj) => {
                    const kindMeta = formatBillingAdjustmentKind(adj.kind);
                    return (
                      <tr key={adj.id}>
                        <td style={{ whiteSpace: "nowrap" }}>{formatTimeShort(adj.createdAt)}</td>
                        <td>
                          <StatusBadge tone={kindMeta.tone}>{kindMeta.label}</StatusBadge>
                        </td>
                        <td>
                          {adj.userId ? (
                            onNavigate ? (
                              <button
                                type="button"
                                className="admin-inline-link"
                                onClick={() => onNavigate({ tab: "user", userId: adj.userId! })}
                              >
                                {adj.accountEmail ?? adj.userId.slice(0, 12)}
                              </button>
                            ) : (
                              <span>{adj.accountEmail ?? adj.userId.slice(0, 12)}</span>
                            )
                          ) : "—"}
                        </td>
                        <td>
                          <button
                            type="button"
                            className="adm-chip-btn"
                            onClick={() => {
                              setCategory("all");
                              setGroupBy("request");
                              setModelFilter("");
                              setPurposeFilter("");
                              setStatusFilter("");
                              setFundingFilter("");
                              setFromDate("");
                              setToDate("");
                              setSearchInput(adj.requestId);
                              setDebouncedSearch(adj.requestId);
                              autoOpenReqRef.current = adj.requestId;
                              setPage(1);
                            }}
                          >
                            {adj.requestId.slice(0, 12)}
                          </button>
                        </td>
                        <td className="adm-mono">{adj.model ?? "—"}</td>
                        <td className="adm-num"><strong>¥{adj.amountCny}</strong></td>
                        <td style={{ maxWidth: "320px", wordBreak: "break-word" }}>{adj.reference}</td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        ) : groupBy === "task" ? (
          /* 列表 B：按任务 (taskId) 聚合折叠表 */
          <div className="admin-table-wrap">
            <table className="admin-table">
              <thead>
                <tr>
                  <th>时间 / 任务 ID</th>
                  <th>账号</th>
                  <th>包含用途 / 模型</th>
                  <th>物理请求数</th>
                  <th>Token（入 / 命中 / 出）</th>
                  <th>总支出 / 用户扣减</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {taskGroups.length === 0 ? (
                  <tr><td colSpan={7}>{loading ? "正在按任务聚合调用…" : "暂无符合条件的任务分组。"}</td></tr>
                ) : (
                  taskGroups.map((g) => {
                    const isOpen = Boolean(expandedGroups[g.groupKey]);
                    return (
                      <Fragment key={g.groupKey}>
                        <tr
                          className="adm-clickable-row"
                          onClick={() => setExpandedGroups((prev) => ({ ...prev, [g.groupKey]: !prev[g.groupKey] }))}
                        >
                          <td style={{ whiteSpace: "nowrap" }}>
                            <div>{formatTimeShort(g.startedAt)}</div>
                            <div className="adm-mono">{g.taskId ? `task: ${g.taskId.slice(0, 12)}` : `独立请求 ${g.groupKey.slice(0, 10)}`}</div>
                          </td>
                          <td onClick={(e) => e.stopPropagation()}>
                            {onNavigate ? (
                              <button
                                type="button"
                                className="admin-inline-link"
                                onClick={() => onNavigate({ tab: "user", userId: g.userId })}
                              >
                                {g.accountEmail ?? g.userId.slice(0, 12)}
                              </button>
                            ) : (
                              <span>{g.accountEmail ?? g.userId.slice(0, 12)}</span>
                            )}
                          </td>
                          <td>
                            <div>{g.purposes.map((p) => formatCallPurpose(p, p)).join(" · ") || "—"}</div>
                            <div className="adm-mono">{g.models.join(", ")}</div>
                          </td>
                          <td className="adm-num">
                            <strong>{g.requestCount}</strong> 笔
                            {g.failedCount > 0 ? <span style={{ color: "var(--danger)" }}>（{g.failedCount} 异常）</span> : null}
                          </td>
                          <td className="adm-num">
                            {formatCompactNumber(g.totalInputTokens)} / {formatCompactNumber(g.totalCacheHitTokens)} / {formatCompactNumber(g.totalOutputTokens)}
                          </td>
                          <td className="adm-num">
                            <div>支 ¥{formatCny(g.totalSpendCny, 4)}</div>
                            <div className="settings-note">扣 ¥{formatCny(g.totalUserChargedCny, 4)}</div>
                          </td>
                          <td onClick={(e) => e.stopPropagation()}>
                            <div className="settings-row__inline" style={{ gap: "6px" }}>
                              <button
                                type="button"
                                className="clew-ui-btn clew-ui-btn--secondary"
                                onClick={() => setExpandedGroups((prev) => ({ ...prev, [g.groupKey]: !prev[g.groupKey] }))}
                              >
                                {isOpen ? "收起明细" : `展开 (${g.requestCount})`}
                              </button>
                              {g.taskId && onNavigate ? (
                                <button
                                  type="button"
                                  className="clew-ui-btn clew-ui-btn--ghost"
                                  onClick={() => onNavigate({ tab: "conversations", taskId: g.taskId! })}
                                >
                                  问答
                                </button>
                              ) : null}
                            </div>
                          </td>
                        </tr>
                        {isOpen ? (
                          <tr>
                            <td colSpan={7}>
                              <div style={{ padding: "6px 0" }}>
                                <table className="admin-table">
                                  <thead>
                                    <tr>
                                      <th>物理请求</th>
                                      <th>用途 / 模型</th>
                                      <th>状态</th>
                                      <th>TTFT / 耗时</th>
                                      <th>Token</th>
                                      <th>用户扣减</th>
                                    </tr>
                                  </thead>
                                  <tbody>
                                    {g.requests.map((r) => {
                                      const st = getCallStatusMeta(r.status);
                                      const fam = getPurposeFamily(r.purpose, r.recordKind);
                                      return (
                                        <tr
                                          key={r.physicalRequestId}
                                          className="adm-clickable-row"
                                          onClick={() => openDrawer(r)}
                                        >
                                          <td className="adm-mono">{r.physicalRequestId.slice(0, 14)}</td>
                                          <td>
                                            <span className={`adm-family-pill${fam.tone !== "neutral" ? ` adm-family-pill--${fam.tone}` : ""}`}>
                                              {formatCallPurpose(r.purpose, r.recordKind ?? "—")}
                                            </span>{" "}
                                            <span className="adm-mono">{r.returnedModel ?? r.requestedModel}</span>
                                          </td>
                                          <td><StatusBadge tone={st.tone}>{st.label}</StatusBadge></td>
                                          <td className="adm-mono">{formatMs(r.ttftMs)} / {formatMs(r.latencyMs)}</td>
                                          <td className="adm-num">
                                            {r.usage ? `${r.usage.inputTokens ?? 0} / ${r.usage.outputTokens ?? 0}` : "—"}
                                          </td>
                                          <td className="adm-num"><strong>¥{formatCny(r.userChargedCny ?? 0, 5)}</strong></td>
                                        </tr>
                                      );
                                    })}
                                  </tbody>
                                </table>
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
        ) : (
          /* 列表 C：按物理请求明细表（点击打开右侧固定抽屉！） */
          <div className="admin-table-wrap">
            <table className="admin-table admin-table--dense">
              <thead>
                <tr>
                  <th>时间 / 延迟</th>
                  <th>请求 / 账号 / 任务</th>
                  <th>用途 · 模型</th>
                  <th>状态</th>
                  <th>Token / 命中</th>
                  <th>供应商估</th>
                  <th>用户扣减</th>
                  <th>平台差额</th>
                </tr>
              </thead>
              <tbody>
                {rows.length === 0 ? (
                  <tr>
                    <td colSpan={8}>{loading ? "正在加载费用明细…" : "暂无符合条件的调用费用记录。"}</td>
                  </tr>
                ) : (
                  rows.map((row) => {
                    const statusMeta = getCallStatusMeta(row.status);
                    const isSelected = selected?.physicalRequestId === row.physicalRequestId;
                    const purposeLabel = formatCallPurpose(row.purpose, row.recordKind ?? "—");
                    const fam = getPurposeFamily(row.purpose, row.recordKind);
                    return (
                      <tr
                        key={row.physicalRequestId}
                        className={`adm-clickable-row${isSelected ? " is-selected" : ""}`}
                        onClick={() => openDrawer(row)}
                      >
                        <td style={{ whiteSpace: "nowrap" }}>
                          <div>{formatTimeShort(row.createdAt)}</div>
                          <div className="adm-mono">
                            {row.ttftMs != null ? `首字 ${formatMs(row.ttftMs)} · ` : ""}总 {formatMs(row.latencyMs)}
                          </div>
                        </td>
                        <td>
                          <div className="adm-mono" style={{ color: "var(--ink)", fontWeight: 600 }} title={row.physicalRequestId}>
                            {row.physicalRequestId.length > 16
                              ? `${row.physicalRequestId.slice(0, 8)}…${row.physicalRequestId.slice(-6)}`
                              : row.physicalRequestId.slice(0, 12)}
                          </div>
                          {!lockedUserId && onNavigate ? (
                            <button
                              type="button"
                              className="admin-inline-link"
                              title={`进入账号 ${row.userId} 的 360° 档案`}
                              onClick={(event) => {
                                event.stopPropagation();
                                onNavigate({ tab: "user", userId: row.userId });
                              }}
                            >
                              {row.accountEmail ?? `${row.userId.slice(0, 12)}…`}
                            </button>
                          ) : (
                            <div className="settings-note">{row.accountEmail ?? `${row.userId.slice(0, 12)}…`}</div>
                          )}
                          <div className="settings-note">
                            {row.testRunId ? (
                              `测试：${row.testRunId}`
                            ) : row.workflowRunId ? (
                              onNavigate ? (
                                <button
                                  type="button"
                                  className="admin-inline-link"
                                  style={{ fontSize: "11px" }}
                                  onClick={(event) => {
                                    event.stopPropagation();
                                    onNavigate({ tab: "conversations", taskId: row.workflowRunId! });
                                  }}
                                >
                                  task:{row.workflowRunId.slice(0, 8)} →
                                </button>
                              ) : (
                                `任务 ${row.workflowRunId.slice(0, 8)}`
                              )
                            ) : (
                              "独立调用"
                            )}
                          </div>
                        </td>
                        <td>
                          <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                            <span className={`adm-family-pill${fam.tone !== "neutral" ? ` adm-family-pill--${fam.tone}` : ""}`}>
                              {fam.label}
                            </span>
                            <span>{purposeLabel}</span>
                          </div>
                          <div className="adm-mono" style={{ marginTop: "3px" }}>
                            {row.returnedModel ?? row.requestedModel} ·{" "}
                            {row.fundingSource === "platform"
                              ? "平台"
                              : row.fundingSource === "personal"
                                ? "个人Key"
                                : row.fundingSource ?? "—"}
                          </div>
                        </td>
                        <td>
                          <StatusBadge tone={statusMeta.tone}>{statusMeta.label}</StatusBadge>
                          {row.reasonCode ? <div className="adm-mono">{row.reasonCode}</div> : null}
                        </td>
                        <td className="adm-num">
                          {row.usage ? (
                            <>
                              <div>{`${row.usage.inputTokens ?? 0} / ${row.usage.inputCacheHitTokens ?? 0} / ${row.usage.outputTokens ?? 0}`}</div>
                              <div className="settings-note">
                                命中 {row.cacheHitRate != null ? `${(row.cacheHitRate * 100).toFixed(1)}%` : "—"}
                              </div>
                            </>
                          ) : (
                            "无用量"
                          )}
                        </td>
                        <td className="adm-num">
                          {row.amountBasis === "subscription"
                            ? "订阅口径"
                            : row.supplierUsageAmount
                              ? `¥${row.supplierUsageAmount.cny}`
                              : "—"}
                        </td>
                        <td className="adm-num">
                          <strong>¥{formatCny(row.userChargedCny ?? 0, 5)}</strong>
                          {row.userSettlementAmount?.estimated ? <div className="settings-note">估算封顶</div> : null}
                          {row.reservedCny ? <div className="settings-note">预留 ¥{formatCny(row.reservedCny, 4)}</div> : null}
                        </td>
                        <td className="adm-num">
                          {row.platformDifferenceCny === undefined ? "—" : `¥${formatCny(row.platformDifferenceCny, 5)}`}
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        )}

        <AdminPagination
          page={page}
          pageSize={pageSize}
          total={total}
          totalPages={totalPages}
          busy={loading}
          onPageChange={setPage}
          onPageSizeChange={(nextSize) => {
            setPageSize(nextSize);
            setPage(1);
          }}
        />
      </section>

      {/* 右侧固定滑出详情抽屉（彻底取代反人类的表底展开） */}
      {selected ? (
        <div
          className="adm-drawer-scrim"
          role="presentation"
          onClick={(event) => {
            if (event.target === event.currentTarget && !refundConfirmOpen) setSelected(undefined);
          }}
        >
          <aside className="adm-drawer" role="dialog" aria-modal="true" aria-label="物理请求计费详情抽屉">
            <div className="adm-drawer__head">
              <div>
                <h3 className="adm-card__title">物理请求计费与审计详情</h3>
                <div className="adm-mono" style={{ marginTop: "4px" }}>{selected.physicalRequestId}</div>
              </div>
              <button type="button" className="clew-ui-btn clew-ui-btn--ghost" onClick={() => setSelected(undefined)}>
                <Icon name="close" size={14} />
                <span>关闭</span>
              </button>
            </div>

            <div className="adm-drawer__body">
              {/* 快捷跳转与 ID 复制 */}
              <div className="settings-row__inline" style={{ gap: "6px", flexWrap: "wrap" }}>
                <button
                  type="button"
                  className="adm-chip-btn"
                  onClick={() => void navigator.clipboard?.writeText(selected.physicalRequestId)}
                >
                  <Icon name="copy" size={12} />
                  <span>复制 requestId</span>
                </button>
                {selected.workflowRunId ? (
                  <button
                    type="button"
                    className="adm-chip-btn"
                    onClick={() => void navigator.clipboard?.writeText(selected.workflowRunId!)}
                  >
                    <Icon name="copy" size={12} />
                    <span>复制 taskId</span>
                  </button>
                ) : null}
                {onNavigate ? (
                  <button
                    type="button"
                    className="clew-ui-btn clew-ui-btn--secondary"
                    onClick={() => {
                      const uid = selected.userId;
                      setSelected(undefined);
                      onNavigate({ tab: "user", userId: uid });
                    }}
                  >
                    进入用户档案 →
                  </button>
                ) : null}
                {selected.workflowRunId && onNavigate ? (
                  <button
                    type="button"
                    className="clew-ui-btn clew-ui-btn--secondary"
                    onClick={() => {
                      const tid = selected.workflowRunId!;
                      setSelected(undefined);
                      onNavigate({ tab: "conversations", taskId: tid });
                    }}
                  >
                    查看关联问答 →
                  </button>
                ) : null}
              </div>

              {/* 终态解释卡 */}
              {(() => {
                const explain = describeTerminalStatus(selected);
                return (
                  <div className="admin-status-explain">
                    <strong>{explain.title}</strong>
                    <p className="settings-note">{explain.detail}</p>
                  </div>
                );
              })()}

              {/* 核心元数据网格 */}
              <div className="adm-kv-grid">
                <div className="adm-kv-item">
                  <span className="adm-kv-item__k">所属账号</span>
                  <span className="adm-kv-item__v">{selected.accountEmail ?? selected.userId}</span>
                </div>
                <div className="adm-kv-item">
                  <span className="adm-kv-item__k">模型 / 通道</span>
                  <span className="adm-kv-item__v">
                    {selected.returnedModel ?? selected.requestedModel} ({selected.fundingSource ?? "—"})
                  </span>
                </div>
                <div className="adm-kv-item">
                  <span className="adm-kv-item__k">调用用途</span>
                  <span className="adm-kv-item__v">{formatCallPurpose(selected.purpose, selected.recordKind ?? "—")}</span>
                </div>
                <div className="adm-kv-item">
                  <span className="adm-kv-item__k">首字 TTFT / 总耗时</span>
                  <span className="adm-kv-item__v">{formatMs(selected.ttftMs)} / {formatMs(selected.latencyMs)}</span>
                </div>
                <div className="adm-kv-item">
                  <span className="adm-kv-item__k">用户实际扣减 / 预留</span>
                  <span className="adm-kv-item__v">
                    ¥{formatCny(selected.userChargedCny ?? 0, 6)}
                    {selected.reservedCny ? `（预留 ¥${formatCny(selected.reservedCny, 6)}）` : ""}
                  </span>
                </div>
                <div className="adm-kv-item">
                  <span className="adm-kv-item__k">风控与截断标记</span>
                  <span className="adm-kv-item__v">
                    {selected.budgetClampedMaxTokens ? `max_tokens=${selected.budgetClampedMaxTokens}` : "未封顶"}
                    {selected.budgetStopped ? " · 触发额度止损" : ""}
                  </span>
                </div>
              </div>

              {/* 冻结单价精确公式 */}
              {selected.pricingBreakdown ? (
                <div className="admin-formula-card">
                  <div className="settings-row__inline" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: "6px" }}>
                    <span className="settings-row__label">精确计费公式（冻结单价）</span>
                    <StatusBadge tone="neutral">
                      {selected.pricingBreakdown.currency === "CNY"
                        ? "CNY 直接计价"
                        : `${selected.pricingBreakdown.currency} × 汇率 ${selected.pricingBreakdown.cnyPerUnit}`}
                    </StatusBadge>
                  </div>
                  <div className="admin-formula-lines">
                    {selected.pricingBreakdown.lines.map((line, i) => (
                      <div key={i} className="admin-formula-line">
                        <span className="admin-formula-line__label">{line.label}</span>
                        <span className="admin-formula-line__expr">
                          {line.quantity.toLocaleString("zh-CN")} {line.unitLabel} × {line.unitPrice} {line.currency || selected.pricingBreakdown!.currency}
                        </span>
                        <span className="admin-formula-line__cny">¥{line.subtotalCny}</span>
                      </div>
                    ))}
                  </div>
                  <div className="admin-formula-total">
                    <span>按冻结单价核算合计</span>
                    <span>¥{selected.pricingBreakdown.totalCny}</span>
                  </div>
                </div>
              ) : (
                <p className="settings-note">
                  {selected.userSettlementAmount?.estimated
                    ? `未取得上游精确 usage，已按保守估算封顶扣减 ¥${selected.userSettlementAmount.cny}。`
                    : "该请求未生成 token 计费明细（可能为本地拦截、订阅通道或未返回 usage）。"}
                </p>
              )}

              {/* 受保护的退款调整区（二级触发 + 金额上限校验 + 强制二次确认弹窗） */}
              <div style={{ borderTop: "1px solid var(--line)", paddingTop: "14px" }}>
                {drawerError ? (
                  <p className="settings-banner settings-banner--error" style={{ marginBottom: "10px" }} role="alert">
                    {drawerError}
                  </p>
                ) : null}
                {!canRefundSelected ? (
                  <p className="settings-note">
                    该请求不满足退款条件（仅已产生实际扣费的正式平台额度请求可执行退款调整）。
                  </p>
                ) : !refundOpen ? (
                  <button
                    type="button"
                    className="clew-ui-btn clew-ui-btn--danger-outline"
                    onClick={() => {
                      setDrawerError("");
                      setRefundOpen(true);
                      setRefundAmount(String(selected.userChargedCny ?? ""));
                      setRefundEventId(crypto.randomUUID());
                    }}
                  >
                    发起退款调整…
                  </button>
                ) : (
                  <form
                    className="adm-danger-zone"
                    onSubmit={(event) => {
                      event.preventDefault();
                      const amt = Number(refundAmount);
                      const maxRefund = selected.userChargedCny ?? 0;
                      if (!Number.isFinite(amt) || amt <= 0) {
                        setDrawerError("退款金额必须大于 0。");
                        return;
                      }
                      if (amt > maxRefund + 1e-6) {
                        setDrawerError(`退款金额不能超过该笔实扣金额（¥${formatCny(maxRefund, 6)}）。`);
                        return;
                      }
                      if (!refundEvidence.trim()) {
                        setDrawerError("请填写退款核验依据。");
                        return;
                      }
                      setDrawerError("");
                      setRefundConfirmOpen(true);
                    }}
                  >
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                      <strong style={{ color: "var(--danger)", fontSize: "13px" }}>
                        高风险财务操作：退回用户平台免费额度
                      </strong>
                      <button
                        type="button"
                        className="clew-ui-btn clew-ui-btn--ghost"
                        onClick={() => setRefundOpen(false)}
                      >
                        取消
                      </button>
                    </div>
                    <label className="admin-field">
                      <span className="admin-field__label">
                        退款金额（元，上限 ¥{formatCny(selected.userChargedCny ?? 0, 6)}）
                      </span>
                      <input
                        className="settings-input"
                        disabled={saving}
                        type="number"
                        min="0.000001"
                        max={selected.userChargedCny}
                        step="any"
                        required
                        value={refundAmount}
                        onChange={(event) => {
                          setRefundAmount(event.target.value);
                          setRefundEventId(crypto.randomUUID());
                        }}
                      />
                    </label>
                    <label className="admin-field">
                      <span className="admin-field__label">退款依据（必填，永久记入审计流水）</span>
                      <input
                        className="settings-input"
                        disabled={saving}
                        required
                        placeholder="说明核验单号与退款原因"
                        value={refundEvidence}
                        onChange={(event) => {
                          setRefundEvidence(event.target.value);
                          setRefundEventId(crypto.randomUUID());
                        }}
                      />
                    </label>
                    <div>
                      <button type="submit" className="clew-ui-btn clew-ui-btn--danger-outline" disabled={saving}>
                        下一步：二次确认退款
                      </button>
                    </div>
                  </form>
                )}
              </div>

              <details className="admin-advanced-details">
                <summary>展开原始审计 JSON</summary>
                <pre className="admin-code-block">{JSON.stringify(selected, null, 2)}</pre>
              </details>
            </div>
          </aside>
        </div>
      ) : null}

      {/* 退款二次确认弹窗（杜绝误点直接打款） */}
      <ConfirmDialog
        open={refundConfirmOpen && Boolean(selected)}
        title="确认执行退款调整？"
        description={
          selected
            ? `即将向账号「${selected.accountEmail ?? selected.userId}」退回 ¥${refundAmount.trim()} 平台免费额度（请求 ${selected.physicalRequestId}），依据：「${refundEvidence.trim()}」。该操作将写入不可逆的财务审计流水。`
            : ""
        }
        confirmLabel="确认退款"
        cancelLabel="返回修改"
        tone="danger"
        busy={saving}
        onCancel={() => setRefundConfirmOpen(false)}
        onConfirm={() => void executeConfirmedRefund()}
      />
    </div>
  );
}
