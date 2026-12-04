import { useEffect, useMemo, useState } from "react";
import { websiteApi } from "../auth/website-session";
import { SegmentedControl, Select, StatusBadge } from "../../components/ui";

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
  unitPriceOriginal: string;
  amountOriginal: string;
  amountCny: string;
}

interface PricingBreakdown {
  currency: string;
  cnyPerUnit: string;
  tierAboveInputTokens?: number;
  lines: PricingBreakdownLine[];
  totalOriginal: string;
  totalCny: string;
}

interface UsageRow {
  physicalRequestId: string;
  instanceId: string;
  userId: string;
  workflowRunId?: string;
  workflowStepId?: string;
  requestedModel: string;
  returnedModel?: string;
  testRunId?: string;
  status: string;
  quotaCategory?: string;
  budgetClampedMaxTokens?: number;
  budgetStopped?: boolean;
  amountBasis?: string;
  fundingSource?: string;
  reservedCny?: number;
  userChargedCny?: number;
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
  testRunId: "测试批次",
} as const;

const STATUS_LABELS: Record<string, { label: string; tone: "success" | "danger" | "accent" | "neutral" }> = {
  completed: { label: "已完成", tone: "success" },
  budget_stopped: { label: "额度封顶停止", tone: "accent" },
  aborted_estimated: { label: "已取消（按估结算）", tone: "accent" },
  local_rejected: { label: "本地拦截", tone: "neutral" },
  rejected: { label: "上游拒收", tone: "neutral" },
  unknown: { label: "待核对", tone: "danger" },
  started: { label: "进行中", tone: "accent" },
};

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

  useEffect(() => {
    setViewMode(initialViewMode);
  }, [initialViewMode]);

  async function refresh(options: { append?: boolean; cursor?: string | null } = {}) {
    if (options.append) setLoadingMore(true);
    try {
      const query = new URLSearchParams(Object.entries(filters).filter(([, value]) => value));
      query.set("limit", "100");
      if (options.cursor) query.set("cursor", options.cursor);
      const page = await websiteApi<{
        requests: UsageRow[];
        total?: number;
        nextCursor?: string | null;
        hasMore?: boolean;
      }>(`/v1/admin/usage?${query}`);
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
      setError(cause instanceof Error ? cause.message : "费用读取失败。");
    } finally {
      if (options.append) setLoadingMore(false);
    }
  }

  useEffect(() => {
    void refresh();
  }, []);

  const displayedRows = useMemo(() => {
    if (viewMode === "pending") return rows.filter((row) => row.status === "unknown");
    if (viewMode === "test") return rows.filter((row) => Boolean(row.testRunId));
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
                const selectedCurrency = currencies[call.id] ?? call.currency ?? "CNY";
                const selectedRate = exchangeRates[call.id] ?? (call.cnyPerUnit !== undefined ? String(call.cnyPerUnit) : "");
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
                  <div className="settings-row__inline">
                    <button type="submit" className="clew-ui-btn clew-ui-btn--primary" disabled={saving}>
                      记录核对结果
                    </button>
                  </div>
                </form>
                );
              })}
            </div>
          )
        ) : null}

        {/* 筛选栏 */}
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
          <div>
            <button type="submit" className="clew-ui-btn clew-ui-btn--secondary">筛选调用</button>
          </div>
        </form>

        {/* 调用流水表 */}
        <div className="admin-table-wrap">
          <table className="admin-table">
            <thead>
              <tr>
                <th>请求 / 归属</th>
                <th>模型 / 渠道</th>
                <th>状态</th>
                <th>Token（入 / 缓存读 / 出）</th>
                <th>供应商估算</th>
                <th>用户扣减</th>
                <th>平台差额</th>
              </tr>
            </thead>
            <tbody>
              {displayedRows.length === 0 ? (
                <tr>
                  <td colSpan={7}>暂无符合条件的调用费用记录。</td>
                </tr>
              ) : (
                displayedRows.map((row) => {
                  const statusMeta = STATUS_LABELS[row.status] ?? { label: row.status, tone: "neutral" as const };
                  const isSelected = selected?.physicalRequestId === row.physicalRequestId;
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
                        <div style={{ fontFamily: "var(--font-mono)", fontWeight: 500 }}>
                          {row.physicalRequestId.slice(0, 12)}
                        </div>
                        <div className="settings-note">
                          {row.testRunId ? `测试：${row.testRunId}` : row.workflowRunId ? `任务 ${row.workflowRunId.slice(0, 8)}` : "正式调用"}
                        </div>
                      </td>
                      <td>
                        <div>{row.returnedModel ?? row.requestedModel}</div>
                        <div className="settings-note">{row.fundingSource === "platform" ? "平台免费额度" : row.fundingSource ?? "—"}</div>
                      </td>
                      <td>
                        <StatusBadge tone={statusMeta.tone}>{statusMeta.label}</StatusBadge>
                      </td>
                      <td>
                        {row.usage ? (
                          `${row.usage.inputTokens ?? 0} / ${row.usage.inputCacheHitTokens ?? 0} / ${row.usage.outputTokens ?? 0}`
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
              ? `共 ${total} 条调用记录 · 已加载 ${rows.length} 条`
              : `已加载 ${rows.length} 条`}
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
                  模型 {selected.returnedModel ?? selected.requestedModel} · 账号 {selected.userId}
                  {selected.budgetClampedMaxTokens ? ` · 物理封顶 max_tokens=${selected.budgetClampedMaxTokens}` : ""}
                  {selected.budgetStopped ? " · 触发额度止损截断" : ""}
                </p>
              </div>
              <button type="button" className="clew-ui-btn clew-ui-btn--ghost" onClick={() => setSelected(undefined)}>
                收起
              </button>
            </div>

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
                        {line.quantity.toLocaleString()} {line.unitLabel} × {line.unitPriceOriginal} {selected.pricingBreakdown!.currency}
                      </span>
                      <span className="admin-formula-line__cny">¥{line.amountCny}</span>
                    </div>
                  ))}
                </div>

                <div className="admin-formula-total">
                  <span>按冻结单价核算合计</span>
                  <span>¥{selected.pricingBreakdown.totalCny}</span>
                </div>
              </div>
            ) : (
              <p className="settings-note">该请求无可用 token 计费公式明细（可能为本地拦截、订阅渠道或无用量回报）。</p>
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
