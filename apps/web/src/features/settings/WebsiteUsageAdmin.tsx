import { useEffect, useMemo, useRef, useState } from "react";
import { KNOWN_CALL_PURPOSES } from "@clew/capture-contracts";
import { websiteApi } from "../auth/website-session";
import { SegmentedControl, Select, StatusBadge } from "../../components/ui";
import { CALL_PURPOSE_LABELS, formatCallPurpose, getCallStatusMeta } from "./usage-labels";

export interface UnknownBillingCall {
  id: string;
  userId: string;
  model: string;
  reservedCny: number;
  createdAt?: string;
  currency?: string;
  cnyPerUnit?: string | number;
}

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
  latencyMs?: number | null;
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

const FILTER_FIELDS = {
  userId: "账号 ID",
  model: "模型 ID",
  taskId: "任务 ID",
} as const;

const PURPOSE_FILTER_OPTIONS = [
  { value: "", label: "全部用途" },
  ...KNOWN_CALL_PURPOSES.map((purpose) => ({ value: purpose, label: CALL_PURPOSE_LABELS[purpose] })),
];

const STATUS_FILTER_OPTIONS = [
  { value: "", label: "全部状态" },
  { value: "completed", label: "已完成" },
  { value: "aborted_estimated", label: "已取消（按估结算）" },
  { value: "budget_stopped", label: "额度封顶停止" },
  { value: "local_rejected", label: "本地拦截" },
  { value: "rejected", label: "上游拒收" },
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

function formatShortTime(iso?: string): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 19);
  return d.toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}

function formatLatency(ms?: number | null): string {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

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
        detail: `原因码：${row.reasonCode ?? "user_cancel"}。为避免长 prompt 预填充阶段取消造成的白嫖风险，已按保守估算释放剩余预留；全站预算仅在核对实单后计入供应商实耗。`,
      };
    case "budget_stopped":
      return {
        title: "流式实时预算触顶截断",
        detail: row.userSettlementAmount?.estimated
          ? "生成过程中触发剩余可用额度止损线并主动中断，未取得上游精确 usage 时已按保守估算封顶扣减用户余额，避免继续挂账。"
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
        detail: `未能确定上游真实扣费状态（原因码：${row.reasonCode ?? "unknown"}${row.reasonDetail ? `，${row.reasonDetail}` : ""}）。请在「待核对异常」视图中按账单估算结清或归零释放。`,
      };
    default:
      return {
        title: `当前状态：${getCallStatusMeta(row.status).label}`,
        detail: row.reasonCode ? `附加原因码：${row.reasonCode}` : "正在执行或等待终态回报。",
      };
  }
}

const amount = (value: number) => value.toLocaleString("zh-CN", { maximumFractionDigits: 6 });

export function WebsiteUsageAdmin({
  unknownCalls = [],
  initialViewMode = "all",
  onReconciled,
}: {
  unknownCalls?: UnknownBillingCall[];
  initialViewMode?: "all" | "pending";
  onReconciled?: () => Promise<void>;
}) {
  const [viewMode, setViewMode] = useState<"all" | "pending" | "test">(initialViewMode);
  const [filters, setFilters] = useState<Record<string, string>>({});
  const [rows, setRows] = useState<UsageRow[]>([]);
  const [total, setTotal] = useState<number>();
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [selected, setSelected] = useState<UsageRow>();
  const [refund, setRefund] = useState("");
  const [evidence, setEvidence] = useState("");
  const [refundEventId, setRefundEventId] = useState(() => crypto.randomUUID());
  const [saving, setSaving] = useState(false);

  // 待核对表单状态
  const [actual, setActual] = useState<Record<string, string>>({});
  const [currencies, setCurrencies] = useState<Record<string, string>>({});
  const [exchangeRates, setExchangeRates] = useState<Record<string, string>>({});
  const [billEvidence, setBillEvidence] = useState<Record<string, string>>({});
  const [usageEvidence, setUsageEvidence] = useState<Record<string, string>>({});
  const [eventIds, setEventIds] = useState<Record<string, string>>({});

  const refreshSeqRef = useRef(0);

  useEffect(() => {
    setViewMode(initialViewMode);
  }, [initialViewMode]);

  async function refresh(options: { append?: boolean; cursor?: string | null; filtersOverride?: Record<string, string>; viewModeOverride?: "all" | "pending" | "test" } = {}) {
    const seq = ++refreshSeqRef.current;
    const effectiveMode = options.viewModeOverride ?? viewMode;
    setLoadingMore(Boolean(options.append));
    if (!options.append) {
      setNextCursor(null);
      setHasMore(false);
    }
    try {
      const activeFilters = options.filtersOverride ?? filters;
      const query = new URLSearchParams(
        Object.entries(activeFilters).filter(([key, value]) => value && (key !== "testRunId" || effectiveMode === "test")),
      );
      if (effectiveMode === "test") query.set("testOnly", "1");
      if (effectiveMode === "pending") query.set("status", "unknown");
      query.set("limit", "100");
      if (options.cursor) query.set("cursor", options.cursor);
      const page = await websiteApi<{
        requests: UsageRow[];
        total?: number;
        nextCursor?: string | null;
        hasMore?: boolean;
      }>(`/v1/admin/usage?${query}`);
      if (seq !== refreshSeqRef.current) return;
      setRows((prev) => {
        if (!options.append) return page.requests;
        const seen = new Set(prev.map((item) => item.physicalRequestId));
        return [...prev, ...page.requests.filter((item) => !seen.has(item.physicalRequestId))];
      });
      setTotal(page.total);
      setNextCursor(page.nextCursor ?? null);
      setHasMore(Boolean(page.hasMore));
      setError("");
    } catch (cause) {
      if (seq !== refreshSeqRef.current) return;
      setError(cause instanceof Error ? cause.message : "费用读取失败。");
    } finally {
      if (seq === refreshSeqRef.current) setLoadingMore(false);
    }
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
      const defaultRate = selectedCurrency === originalCurrency && targetCall?.cnyPerUnit !== undefined
        ? String(targetCall.cnyPerUnit)
        : "";
      const selectedRate = exchangeRates[callId] ?? defaultRate;
      const hasAmount = Boolean(actual[callId]?.trim());
      await websiteApi("/v1/admin/billing/reconcile", "POST", {
        callId,
        eventId,
        resolution,
        evidence: evidenceText,
        ...(hasAmount ? {
          original: actual[callId],
          currency: selectedCurrency,
          ...(selectedCurrency !== "CNY" && selectedRate ? { cnyPerUnit: selectedRate } : {}),
        } : {}),
      });
      setEventIds((curr) => {
        const next = { ...curr };
        delete next[callId];
        return next;
      });
      await refresh();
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

  function filterByAccount(userId: string) {
    const next = { ...filters, userId };
    setFilters(next);
    void refresh({ filtersOverride: next });
  }

  const testMode = viewMode === "test";
  useEffect(() => {
    void refresh({ viewModeOverride: viewMode });
  }, [viewMode]);

  const displayedRows = useMemo(() => {
    if (viewMode === "pending") return rows.filter((row) => row.status === "unknown");
    return rows;
  }, [rows, viewMode]);

  const modeOptions = useMemo(
    () => [
      { value: "all" as const, label: "全部调用" },
      { value: "pending" as const, label: `待核对异常 (${unknownCalls.length})` },
      { value: "test" as const, label: "仅测试调用" },
    ],
    [unknownCalls.length],
  );

  return (
    <div className="settings-stack">
      <section className="settings-card" aria-label="费用与对账">
        <div className="settings-card__head">
          <div>
            <h2 className="settings-card__title">逐请求费用明细与对账</h2>
            <p className="settings-card__desc">
              每次调用按发起时的冻结单价和供应商实报 token 精确核算；点击任意行可展开完整计算公式，或执行核对与退款调整。
            </p>
          </div>
          <SegmentedControl
            value={viewMode}
            options={modeOptions}
            ariaLabel="费用视图切换"
            onChange={setViewMode}
          />
        </div>

        {/* 待核对挂账处理区 */}
        {viewMode === "pending" ? (
          unknownCalls.length === 0 ? (
            <div className="settings-empty-box">
              <p className="settings-note">当前没有待核对的异常挂账调用。所有三层严格封顶停止的请求均已精确结算。</p>
            </div>
          ) : (
            <div className="settings-stack">
              {unknownCalls.map((call) => {
                const originalCurrency = call.currency ?? "CNY";
                const selectedCurrency = currencies[call.id] ?? originalCurrency;
                const defaultRate = selectedCurrency === originalCurrency && call.cnyPerUnit !== undefined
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
                        await refresh();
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
                    请求 {call.id} · {call.model} · 当前预留 ¥{amount(call.reservedCny)}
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
                        placeholder="例如：DeepSeek 2026-11 账单号 #..."
                        value={billEvidence[call.id] ?? ""}
                        onChange={(event) => setBillEvidence({ ...billEvidence, [call.id]: event.target.value })}
                      />
                    </label>
                  </div>
                  <label className="admin-field">
                    <span className="admin-field__label">供应商用量 JSON（可选，填入后自动释放预留并按冻结单价结算）</span>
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

        {/* 筛选栏 */}
        {testMode ? (
          <p className="settings-note">
            测试调用仅由带「测试批次号」运行的真实模型验收探针脚本产生，不扣用户额度、不计入成本看板；日常对话与管理台操作不会出现在此视图。
          </p>
        ) : null}
        <form
          className="admin-form-grid"
          onSubmit={(event) => {
            event.preventDefault();
            void refresh();
          }}
        >
          {Object.entries(FILTER_FIELDS).map(([name, label]) => (
            <label key={name} className="admin-field">
              <span className="admin-field__label">{label}</span>
              <input
                className="settings-input settings-input--mono"
                value={filters[name] ?? ""}
                onChange={(event) => setFilters({ ...filters, [name]: event.target.value })}
              />
            </label>
          ))}
          {testMode ? (
            <label className="admin-field">
              <span className="admin-field__label">测试批次</span>
              <input
                className="settings-input settings-input--mono"
                value={filters.testRunId ?? ""}
                onChange={(event) => setFilters({ ...filters, testRunId: event.target.value })}
              />
            </label>
          ) : null}
          <label className="admin-field">
            <span className="admin-field__label">起始日期</span>
            <input
              type="date"
              className="settings-input"
              value={filters.from ?? ""}
              onChange={(event) => setFilters({ ...filters, from: event.target.value })}
            />
          </label>
          <label className="admin-field">
            <span className="admin-field__label">结束日期</span>
            <input
              type="date"
              className="settings-input"
              value={filters.to ?? ""}
              onChange={(event) => setFilters({ ...filters, to: event.target.value })}
            />
          </label>
          <div className="admin-field">
            <span className="admin-field__label">终态筛选</span>
            <Select
              ariaLabel="终态筛选"
              disabled={viewMode === "pending"}
              value={viewMode === "pending" ? "unknown" : (filters.status ?? "")}
              options={STATUS_FILTER_OPTIONS}
              onChange={(next) => setFilters({ ...filters, status: next })}
            />
          </div>
          <div className="admin-field">
            <span className="admin-field__label">调用用途</span>
            <Select
              ariaLabel="调用用途"
              value={filters.purpose ?? ""}
              options={PURPOSE_FILTER_OPTIONS}
              onChange={(next) => setFilters({ ...filters, purpose: next })}
            />
          </div>
          <div className="admin-field">
            <span className="admin-field__label">资金来源</span>
            <Select
              ariaLabel="资金来源"
              value={filters.fundingSource ?? ""}
              options={FUNDING_FILTER_OPTIONS}
              onChange={(next) => setFilters({ ...filters, fundingSource: next })}
            />
          </div>
          <div className="settings-row__inline" style={{ alignItems: "end" }}>
            <button type="submit" className="clew-ui-btn clew-ui-btn--secondary">筛选调用</button>
            <button
              type="button"
              className="clew-ui-btn clew-ui-btn--ghost"
              onClick={() => {
                setFilters({});
                void refresh({ filtersOverride: {} });
              }}
            >
              重置
            </button>
          </div>
        </form>

        {/* 调用流水表 */}
        <div className="admin-table-wrap">
          <table className="admin-table">
            <thead>
              <tr>
                <th>时间 / 耗时</th>
                <th>请求 / 账号</th>
                <th>模型 / 用途 / 渠道</th>
                <th>状态 / 原因</th>
                <th>Token / 缓存命中</th>
                <th>供应商估算</th>
                <th>用户扣减</th>
                <th>平台差额</th>
              </tr>
            </thead>
            <tbody>
              {displayedRows.length === 0 ? (
                <tr>
                  <td colSpan={8}>暂无符合条件的调用费用记录。</td>
                </tr>
              ) : (
                displayedRows.map((row) => {
                  const statusMeta = getCallStatusMeta(row.status);
                  const isSelected = selected?.physicalRequestId === row.physicalRequestId;
                  const purposeLabel = formatCallPurpose(row.purpose, row.recordKind ?? "—");
                  return (
                    <tr
                      key={row.physicalRequestId}
                      className={isSelected ? "is-selected" : undefined}
                      style={{ cursor: "pointer" }}
                      onClick={() => {
                        setSelected(isSelected ? undefined : row);
                        setRefund("");
                        setEvidence("");
                        setRefundEventId(crypto.randomUUID());
                      }}
                    >
                      <td>
                        <div>{formatShortTime(row.createdAt)}</div>
                        <div className="settings-note">耗时 {formatLatency(row.latencyMs)}</div>
                      </td>
                      <td>
                        <div style={{ fontFamily: "var(--font-mono)", fontWeight: 500 }}>
                          {row.physicalRequestId.slice(0, 12)}
                        </div>
                        <button
                          type="button"
                          className="admin-inline-link"
                          title={`按账号 ${row.userId} 筛选`}
                          onClick={(event) => {
                            event.stopPropagation();
                            filterByAccount(row.userId);
                          }}
                        >
                          {row.accountEmail ?? `${row.userId.slice(0, 12)}…`}
                        </button>
                        <div className="settings-note">
                          {row.testRunId ? `测试：${row.testRunId}` : row.workflowRunId ? `任务 ${row.workflowRunId.slice(0, 8)}` : "正式调用"}
                        </div>
                      </td>
                      <td>
                        <div>{row.returnedModel ?? row.requestedModel}</div>
                        <div className="settings-note">
                          {purposeLabel} · {row.fundingSource === "platform" ? "平台免费额度" : row.fundingSource ?? "—"}
                        </div>
                      </td>
                      <td>
                        <StatusBadge tone={statusMeta.tone}>{statusMeta.label}</StatusBadge>
                        {row.reasonCode ? (
                          <div className="settings-note" style={{ fontFamily: "var(--font-mono)" }}>
                            {row.reasonCode}
                          </div>
                        ) : null}
                      </td>
                      <td>
                        {row.usage ? (
                          <>
                            <div>{`${row.usage.inputTokens ?? 0} / ${row.usage.inputCacheHitTokens ?? 0} / ${row.usage.outputTokens ?? 0}`}</div>
                            <div className="settings-note">
                              命中率 {row.cacheHitRate != null ? `${(row.cacheHitRate * 100).toFixed(1)}%` : "—"}
                            </div>
                          </>
                        ) : (
                          "无用量"
                        )}
                      </td>
                      <td>
                        {row.amountBasis === "subscription"
                          ? "订阅口径"
                          : row.supplierUsageAmount
                            ? `¥${row.supplierUsageAmount.cny}`
                            : "—"}
                      </td>
                      <td>
                        <strong>¥{row.userChargedCny ?? 0}</strong>
                        {row.userSettlementAmount?.estimated ? <div className="settings-note">估算封顶</div> : null}
                        {row.reservedCny ? <div className="settings-note">预留 ¥{row.reservedCny}</div> : null}
                      </td>
                      <td>
                        {row.platformDifferenceCny === undefined ? "—" : `¥${row.platformDifferenceCny}`}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
        <div className="settings-row__inline" style={{ justifyContent: "space-between", marginTop: "12px" }}>
          <span className="settings-note">
            {total !== undefined
              ? `共 ${total} 条调用记录 · 已加载 ${displayedRows.length} 条`
              : `已加载 ${displayedRows.length} 条`}
          </span>
          {hasMore && nextCursor ? (
            <button
              type="button"
              className="clew-ui-btn clew-ui-btn--secondary"
              disabled={saving || loadingMore}
              onClick={() => void refresh({ append: true, cursor: nextCursor })}
            >
              {loadingMore ? "加载中…" : "加载更多"}
            </button>
          ) : null}
        </div>

        {/* 展开：可读计费公式明细 + 退款调整 */}
        {selected ? (
          <div className="admin-reconcile-card">
            <div className="settings-card__head">
              <div>
                <h3 className="settings-card__title">请求计费详情 · {selected.physicalRequestId}</h3>
                <p className="settings-card__desc">
                  模型 {selected.returnedModel ?? selected.requestedModel}
                  {" · "}账号 {selected.accountEmail ?? selected.userId}
                  {selected.purpose ? ` · 用途 ${formatCallPurpose(selected.purpose, selected.purpose)}` : ""}
                  {selected.latencyMs != null ? ` · 耗时 ${formatLatency(selected.latencyMs)}` : ""}
                  {selected.budgetClampedMaxTokens ? ` · 物理封顶 max_tokens=${selected.budgetClampedMaxTokens}` : ""}
                  {selected.budgetStopped ? " · 触发额度止损截断" : ""}
                </p>
              </div>
              <button type="button" className="clew-ui-btn clew-ui-btn--ghost" onClick={() => setSelected(undefined)}>
                收起
              </button>
            </div>

            {(() => {
              const explain = describeTerminalStatus(selected);
              return (
                <div className="admin-status-explain">
                  <strong>{explain.title}</strong>
                  <p className="settings-note">{explain.detail}</p>
                </div>
              );
            })()}

            {selected.pricingBreakdown ? (
              <div className="admin-formula-card">
                <div className="settings-row__inline" style={{ justifyContent: "space-between" }}>
                  <span className="settings-row__label">精确计费公式（冻结单价）</span>
                  <div className="settings-row__inline">
                    <StatusBadge tone="neutral">
                      {selected.pricingBreakdown.currency === "CNY"
                        ? "CNY 直接计价"
                        : `${selected.pricingBreakdown.currency} × 汇率 ${selected.pricingBreakdown.cnyPerUnit}`}
                    </StatusBadge>
                    {selected.pricingBreakdown.tierAboveInputTokens ? (
                      <StatusBadge tone="accent">
                        长上下文阶梯（&gt;{selected.pricingBreakdown.tierAboveInputTokens.toLocaleString()} tokens）
                      </StatusBadge>
                    ) : null}
                  </div>
                </div>

                <div className="admin-formula-lines">
                  {selected.pricingBreakdown.lines.map((line, i) => (
                    <div key={i} className="admin-formula-line">
                      <span className="admin-formula-line__label">{line.label}</span>
                      <span className="admin-formula-line__expr">
                        {line.quantity.toLocaleString()} {line.unitLabel} × {line.unitPrice} {line.currency || selected.pricingBreakdown!.currency}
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
                  ? `该请求未取得上游精确 usage，已按保守估算封顶扣减 ¥${selected.userSettlementAmount.cny}（标为估算结算）。`
                  : describeTerminalStatus(selected).detail}
              </p>
            )}

            <form
              className="admin-form-grid"
              onSubmit={(event) => {
                event.preventDefault();
                if (saving) return;
                setSaving(true);
                setError("");
                setMessage("");
                void websiteApi("/v1/admin/billing/refund", "POST", {
                  callId: selected.physicalRequestId,
                  eventId: refundEventId,
                  evidence,
                  amountCny: refund,
                })
                  .then(async () => {
                    setSelected(undefined);
                    await refresh();
                    await onReconciled?.();
                    setMessage("已记录退款调整并退回用户额度。");
                  })
                  .catch((cause) => setError(cause instanceof Error ? cause.message : "退款调整失败。"))
                  .finally(() => setSaving(false));
              }}
            >
              <label className="admin-field">
                <span className="admin-field__label">退款金额（元）</span>
                <input
                  className="settings-input"
                  disabled={saving}
                  type="number"
                  min="0"
                  step="any"
                  required
                  value={refund}
                  onChange={(event) => {
                    setRefund(event.target.value);
                    setRefundEventId(crypto.randomUUID());
                  }}
                />
              </label>
              <label className="admin-field">
                <span className="admin-field__label">退款调整依据</span>
                <input
                  className="settings-input"
                  disabled={saving}
                  required
                  placeholder="说明退款原因与核验依据"
                  value={evidence}
                  onChange={(event) => {
                    setEvidence(event.target.value);
                    setRefundEventId(crypto.randomUUID());
                  }}
                />
              </label>
              <div>
                <button type="submit" className="clew-ui-btn clew-ui-btn--secondary" disabled={saving}>
                  记录退款调整
                </button>
              </div>
            </form>

            <details className="admin-advanced-details">
              <summary>查看原始审计 JSON</summary>
              <pre className="admin-code-block">{JSON.stringify(selected, null, 2)}</pre>
            </details>
          </div>
        ) : null}

        {message ? <p className="settings-banner settings-banner--ok" role="status">{message}</p> : null}
        {error ? <p className="settings-banner settings-banner--error" role="alert">{error}</p> : null}
      </section>
    </div>
  );
}
