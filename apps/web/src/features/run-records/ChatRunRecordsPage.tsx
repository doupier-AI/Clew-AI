import { Fragment, useCallback, useEffect, useMemo, useState } from "react";
import { Link, useParams } from "react-router-dom";
import type {
  TokenUsageCallItem,
  TokenUsageCategory,
  TokenUsageDailyBucket,
  TokenUsageOverviewResponse,
  TokenUsagePeriodSummary,
} from "@clew/capture-contracts";
import { useServices } from "../../app/services";
import { formatDuration } from "./format";
import {
  TOKEN_CATEGORY_META,
  categoryLabel,
  formatAmountByStatus,
  formatCallStatus,
  formatCny,
  formatCompactTokens,
  formatExactTokens,
  formatFundingSource,
  formatLedgerTime,
  formatPeriodAmountFootnote,
  formatPeriodPrimaryAmount,
  formatShortDate,
  formatStageLabel,
  formatSubPurpose,
  formatUsd,
  formatWebSearchRoute,
  nodeHref,
} from "./token-usage-format";

const PAGE_SIZE = 30;
const SVG_W = 860;
const SVG_H = 176;
const PAD_L = 44;
const PAD_R = 14;
const PAD_T = 14;
const PAD_B = 26;
const PLOT_W = SVG_W - PAD_L - PAD_R;
const PLOT_H = SVG_H - PAD_T - PAD_B;

type LedgerState =
  | { kind: "loading" }
  | { kind: "error" }
  | { kind: "ready"; items: TokenUsageCallItem[]; totalCount: number; nextCursor?: string; loadingMore: boolean; loadMoreError: boolean };

type OverviewState =
  | { kind: "loading" }
  | { kind: "error" }
  | { kind: "ready"; data: TokenUsageOverviewResponse };

export function ChatRunRecordsPage() {
  const { api } = useServices();
  const { runId } = useParams();
  const tzOffsetMinutes = useMemo(() => new Date().getTimezoneOffset(), []);

  const [reloadKey, setReloadKey] = useState(0);
  const [rangeDays, setRangeDays] = useState<7 | 30>(30);
  const [metric, setMetric] = useState<"tokens" | "amount">("tokens");
  const [selectedCategory, setSelectedCategory] = useState<TokenUsageCategory | undefined>(undefined);
  const [selectedDate, setSelectedDate] = useState<string | undefined>(undefined);
  const [hoveredDate, setHoveredDate] = useState<string | undefined>(undefined);
  const [expandedCallId, setExpandedCallId] = useState<string | undefined>(runId);
  const [exportState, setExportState] = useState<"idle" | "loading" | "success" | "empty" | "error">("idle");

  const [overviewState, setOverviewState] = useState<OverviewState>({ kind: "loading" });
  const [ledgerState, setLedgerState] = useState<LedgerState>({ kind: "loading" });

  useEffect(() => {
    setExpandedCallId(runId);
  }, [runId]);

  useEffect(() => {
    let stale = false;
    setOverviewState({ kind: "loading" });
    api.getTokenUsageOverview(tzOffsetMinutes).then(
      (data) => {
        if (!stale) setOverviewState({ kind: "ready", data });
      },
      () => {
        if (!stale) setOverviewState({ kind: "error" });
      },
    );
    return () => {
      stale = true;
    };
  }, [api, reloadKey, tzOffsetMinutes]);

  useEffect(() => {
    let stale = false;
    setLedgerState({ kind: "loading" });
    api.listTokenUsageCalls({
      limit: PAGE_SIZE,
      category: selectedCategory,
      date: selectedDate,
      tzOffsetMinutes,
    }).then(
      (page) => {
        if (!stale) {
          setLedgerState({
            kind: "ready",
            items: page.items,
            totalCount: page.totalCount,
            nextCursor: page.nextCursor,
            loadingMore: false,
            loadMoreError: false,
          });
        }
      },
      () => {
        if (!stale) setLedgerState({ kind: "error" });
      },
    );
    return () => {
      stale = true;
    };
  }, [api, reloadKey, selectedCategory, selectedDate, tzOffsetMinutes]);

  const loadMore = useCallback(() => {
    if (ledgerState.kind !== "ready" || !ledgerState.nextCursor || ledgerState.loadingMore) return;
    const cursor = ledgerState.nextCursor;
    setLedgerState({ ...ledgerState, loadingMore: true, loadMoreError: false });
    api.listTokenUsageCalls({
      limit: PAGE_SIZE,
      cursor,
      category: selectedCategory,
      date: selectedDate,
      tzOffsetMinutes,
    }).then(
      (page) => {
        setLedgerState((current) =>
          current.kind === "ready"
            ? {
                kind: "ready",
                items: [...current.items, ...page.items],
                totalCount: page.totalCount,
                nextCursor: page.nextCursor,
                loadingMore: false,
                loadMoreError: false,
              }
            : current,
        );
      },
      () => {
        setLedgerState((current) =>
          current.kind === "ready" ? { ...current, loadingMore: false, loadMoreError: true } : current,
        );
      },
    );
  }, [api, ledgerState, selectedCategory, selectedDate, tzOffsetMinutes]);

  const exportRecords = async () => {
    if (exportState === "loading") return;
    const overviewEmpty = overviewState.kind === "ready" && overviewState.data.last30Days.callCount === 0;
    const ledgerEmpty = ledgerState.kind === "ready" && ledgerState.totalCount === 0;
    if ((overviewEmpty && ledgerEmpty) || (ledgerEmpty && !selectedCategory && !selectedDate)) {
      setExportState("empty");
      return;
    }
    setExportState("loading");
    try {
      const download = await api.exportTokenUsageRecords();
      downloadBlob(download.blob, download.fileName);
      setExportState("success");
    } catch {
      setExportState("error");
    }
  };

  const overview = overviewState.kind === "ready" ? overviewState.data : undefined;
  const activeMetric = metric;
  const chartDays = useMemo(() => {
    if (!overview) return [];
    return rangeDays === 7 ? overview.daily.slice(-7) : overview.daily;
  }, [overview, rangeDays]);

  const todayDate = overview?.daily.at(-1)?.date;
  const inspectedDay: TokenUsageDailyBucket | undefined = useMemo(() => {
    if (!chartDays.length) return undefined;
    const target = hoveredDate ?? selectedDate ?? todayDate;
    return chartDays.find((day) => day.date === target) ?? chartDays.at(-1);
  }, [chartDays, hoveredDate, selectedDate, todayDate]);

  return (
    <div className="token-page-viewport">
      <div className="token-page" data-testid="token-usage-page">
        <header className="token-header">
          <div>
            <p className="token-header__eyebrow">按次模型调用用量与结算台账</p>
            <h1 className="token-header__title">Token 消耗</h1>
            <p className="token-header__lead">
              按实际模型调用统计，不包含正文、查询、链接、来源片段、提示词、推理或工具载荷；导出不含节点标题。
            </p>
          </div>
          <div className="token-header__actions">
            <div className="token-seg" role="group" aria-label="统计周期">
              <button
                type="button"
                className={`token-seg__btn${rangeDays === 7 ? " is-active" : ""}`}
                onClick={() => setRangeDays(7)}
              >
                7 天
              </button>
              <button
                type="button"
                className={`token-seg__btn${rangeDays === 30 ? " is-active" : ""}`}
                onClick={() => setRangeDays(30)}
              >
                30 天
              </button>
            </div>
            <button
              type="button"
              className="token-btn"
              disabled={exportState === "loading"}
              onClick={() => void exportRecords()}
            >
              {exportState === "loading" ? "正在导出…" : "导出脱敏记录"}
            </button>
            <button
              type="button"
              className="token-btn"
              onClick={() => setReloadKey((value) => value + 1)}
            >
              刷新
            </button>
          </div>
        </header>

        {exportState === "success" ? (
          <p className="token-status-banner" role="status">
            已下载严格脱敏的用量记录（不含节点标题与正文）。
          </p>
        ) : null}
        {exportState === "empty" ? (
          <p className="token-status-banner" role="status">
            当前没有可导出的用量记录。
          </p>
        ) : null}
        {exportState === "error" ? (
          <p className="token-status-banner is-error" role="alert">
            导出失败，请稍后重试。
          </p>
        ) : null}

        {overviewState.kind === "loading" ? (
          <p className="token-status-banner" role="status">正在统计 Token 用量…</p>
        ) : null}
        {overviewState.kind === "error" ? (
          <div className="token-status-banner is-error" role="alert">
            暂时无法读取用量概览。
          </div>
        ) : null}

        {overview ? (
          <>
            <section
              className={`token-kpi-grid ${overview.quota ? "has-quota" : "is-local"}`}
              aria-label="用量概览指标"
              data-testid="token-kpi-grid"
            >
              <PeriodKpiCard label="今日" period={overview.today} mode={overview.mode} />
              <PeriodKpiCard label="近 7 天" period={overview.last7Days} mode={overview.mode} />
              <PeriodKpiCard label="近 30 天" period={overview.last30Days} mode={overview.mode} />
              {overview.quota ? <QuotaKpiCard quota={overview.quota} /> : null}
            </section>

            <section className="token-section-card" aria-labelledby="token-daily-chart-title">
              <div className="token-section-head">
                <div>
                  <h2 id="token-daily-chart-title" className="token-section-title">
                    按天用量分布（近 {rangeDays} 天）
                  </h2>
                  <span className="token-section-sub">
                    点击柱条按天筛选台账，点击图例按用途筛选
                  </span>
                </div>
                <div className="token-seg" role="group" aria-label="图表指标">
                  <button
                    type="button"
                    className={`token-seg__btn${activeMetric === "tokens" ? " is-active" : ""}`}
                    onClick={() => setMetric("tokens")}
                  >
                    Token
                  </button>
                  <button
                    type="button"
                    className={`token-seg__btn${activeMetric === "amount" ? " is-active" : ""}`}
                    onClick={() => setMetric("amount")}
                  >
                    金额
                  </button>
                </div>
              </div>

              <div className="token-legend" role="group" aria-label="用途图例筛选">
                {TOKEN_CATEGORY_META.map((cat) => {
                  const active = selectedCategory === cat.id;
                  return (
                    <button
                      key={cat.id}
                      type="button"
                      className={`token-legend__chip${active ? " is-active" : ""}`}
                      aria-pressed={active}
                      onClick={() =>
                        setSelectedCategory((current) => (current === cat.id ? undefined : cat.id))
                      }
                    >
                      <span
                        className="token-legend__swatch"
                        style={{ backgroundColor: active ? cat.accentShade : cat.shade }}
                        aria-hidden="true"
                      />
                      <span>{cat.label}</span>
                    </button>
                  );
                })}
              </div>

              <DailyStackedBarChart
                days={chartDays}
                metric={activeMetric}
                mode={overview.mode}
                todayDate={todayDate}
                selectedDate={selectedDate}
                hoveredDate={hoveredDate}
                onHoverDate={setHoveredDate}
                onSelectDate={(date) =>
                  setSelectedDate((current) => (current === date ? undefined : date))
                }
              />

              {inspectedDay ? (
                <div className="token-chart-inspect" data-testid="token-chart-inspect">
                  <span className="token-chart-inspect__title">
                    {inspectedDay.date === todayDate ? `${inspectedDay.date}（今日）` : inspectedDay.date}
                    {" · "}
                    {formatExactTokens(inspectedDay.totalTokens)} tokens
                    {overview.mode === "website" && inspectedDay.settledCny > 0
                      ? ` · ${formatCny(inspectedDay.settledCny)}`
                      : ""}
                    {inspectedDay.estimatedUsd > 0
                      ? ` · ${formatUsd(inspectedDay.estimatedUsd)}`
                      : ""}
                    {` · ${inspectedDay.callCount} 次调用`}
                  </span>
                  <div className="token-chart-inspect__parts">
                    {TOKEN_CATEGORY_META.map((cat) => {
                      const val = inspectedDay.byCategory[cat.id];
                      if (!val) return null;
                      return (
                        <span key={cat.id} className="token-chart-inspect__part">
                          <span
                            className="token-legend__swatch"
                            style={{
                              backgroundColor:
                                inspectedDay.date === todayDate ||
                                inspectedDay.date === hoveredDate ||
                                inspectedDay.date === selectedDate
                                  ? cat.accentShade
                                  : cat.shade,
                            }}
                            aria-hidden="true"
                          />
                          <span>
                            {cat.label} {formatCompactTokens(val)}
                          </span>
                        </span>
                      );
                    })}
                  </div>
                </div>
              ) : null}
            </section>
          </>
        ) : null}

        <section className="token-section-card" aria-labelledby="token-ledger-title">
          <div className="token-section-head">
            <div>
              <h2 id="token-ledger-title" className="token-section-title">逐次模型调用账本</h2>
              {ledgerState.kind === "ready" ? (
                <span className="token-section-sub">
                  已显示 {ledgerState.items.length} / 共 {ledgerState.totalCount} 条 · 点击行展开脱敏运行详情
                </span>
              ) : null}
            </div>
            {selectedCategory || selectedDate ? (
              <div className="token-filter-bar">
                {selectedCategory ? (
                  <span className="token-filter-pill">
                    用途：{categoryLabel(selectedCategory)}
                    <button
                      type="button"
                      aria-label="清除用途筛选"
                      onClick={() => setSelectedCategory(undefined)}
                    >
                      ×
                    </button>
                  </span>
                ) : null}
                {selectedDate ? (
                  <span className="token-filter-pill">
                    日期：{selectedDate}
                    <button
                      type="button"
                      aria-label="清除日期筛选"
                      onClick={() => setSelectedDate(undefined)}
                    >
                      ×
                    </button>
                  </span>
                ) : null}
              </div>
            ) : null}
          </div>

          {runId ? (
            <p className="token-back-link">
              <Link to="/run-records">← 查看全部调用记录</Link>
            </p>
          ) : null}

          {ledgerState.kind === "loading" ? (
            <p className="token-status-banner" role="status">正在读取逐次调用账本…</p>
          ) : null}
          {ledgerState.kind === "error" ? (
            <div className="token-status-banner is-error" role="alert">
              <p style={{ margin: "0 0 8px" }}>暂时无法读取调用账本。</p>
              <button
                type="button"
                className="token-btn"
                onClick={() => setReloadKey((value) => value + 1)}
              >
                重试
              </button>
            </div>
          ) : null}
          {ledgerState.kind === "ready" && ledgerState.items.length === 0 ? (
            <div className="token-empty" role="status">
              <div className="token-empty__figure">0</div>
              <h3 className="token-empty__title">
                {selectedCategory || selectedDate ? "当前筛选条件下没有调用记录" : "还没有模型调用记录"}
              </h3>
              <p className="token-empty__body">
                {selectedCategory || selectedDate
                  ? "可清除上方筛选条件查看全部历史调用。"
                  : "开始对话、词条解释、弱标记或文档翻译后，这里会逐次记录 Token 与金额明细。"}
              </p>
            </div>
          ) : null}

          {ledgerState.kind === "ready" && ledgerState.items.length > 0 ? (
            <>
              <div className="token-table-wrap">
                <table className="token-table" data-testid="token-usage-ledger">
                  <thead>
                    <tr>
                      <th>时间</th>
                      <th>用途</th>
                      <th>所属节点</th>
                      <th>模型</th>
                      <th className="is-num">输入 / 缓存命中 / 输出</th>
                      <th className="is-num">金额</th>
                    </tr>
                  </thead>
                  <tbody>
                    {ledgerState.items.map((item) => {
                      const expanded = expandedCallId === item.id;
                      const catMeta = TOKEN_CATEGORY_META.find((c) => c.id === item.category);
                      return (
                        <Fragment key={item.id}>
                          <tr
                            className={`token-ledger-row${expanded ? " is-expanded" : ""}`}
                            aria-expanded={expanded}
                            onClick={() =>
                              setExpandedCallId((current) => (current === item.id ? undefined : item.id))
                            }
                          >
                            <td className="token-ledger-time">{formatLedgerTime(item.createdAt)}</td>
                            <td>
                              <div className="token-ledger-purpose">
                                <span className="token-ledger-purpose__main">
                                  <span
                                    className="token-legend__swatch"
                                    style={{ backgroundColor: catMeta?.shade ?? "#6e7172" }}
                                    aria-hidden="true"
                                  />
                                  <span>{categoryLabel(item.category)}</span>
                                </span>
                                <span className="token-ledger-purpose__sub">
                                  {formatSubPurpose(item.purpose, item.category)}
                                </span>
                              </div>
                            </td>
                            <td>
                              {item.node ? (
                                item.node.navigable ? (
                                  <Link
                                    className="token-node-link"
                                    to={nodeHref(item.node)}
                                    onClick={(event) => event.stopPropagation()}
                                  >
                                    {item.node.title}
                                  </Link>
                                ) : (
                                  <span className="token-node-muted">
                                    {item.node.title}
                                    {item.node.sessionState === "trashed"
                                      ? " · 回收站"
                                      : item.node.sessionState === "deleted"
                                        ? " · 已删除"
                                        : ""}
                                  </span>
                                )
                              ) : (
                                <span className="token-node-muted">未归属节点</span>
                              )}
                            </td>
                            <td>
                              <div className="token-model-cell">
                                <span className="token-model-name">{item.model}</span>
                                <span className="token-funding-tag">
                                  {formatFundingSource(item.fundingSource)}
                                </span>
                              </div>
                            </td>
                            <td className="is-num">
                              {formatExactTokens(item.inputTokens)} / {formatExactTokens(item.cacheHitTokens)} /{" "}
                              {formatExactTokens(item.outputTokens)}
                            </td>
                            <td
                              className={`is-num token-amount-cell${
                                item.amountStatus === "unknown"
                                  ? " is-unknown"
                                  : item.amountStatus === "subscription"
                                    ? " is-subscription"
                                    : ""
                              }`}
                            >
                              {formatAmountByStatus(item)}
                            </td>
                          </tr>
                          {expanded ? <LedgerRowDetail item={item} /> : null}
                        </Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              {ledgerState.nextCursor ? (
                <div className="token-load-more">
                  <button
                    type="button"
                    className="token-btn"
                    disabled={ledgerState.loadingMore}
                    onClick={loadMore}
                  >
                    {ledgerState.loadingMore ? "正在读取…" : "加载更多"}
                  </button>
                  {ledgerState.loadMoreError ? (
                    <span className="token-status-banner is-error" role="alert">
                      下一页读取失败，请重试。
                    </span>
                  ) : null}
                </div>
              ) : null}
            </>
          ) : null}
        </section>
      </div>
    </div>
  );
}

function PeriodKpiCard({
  label,
  period,
  mode,
}: {
  label: string;
  period: TokenUsagePeriodSummary;
  mode: "website" | "local";
}) {
  const footnote = formatPeriodAmountFootnote(period);
  return (
    <article className="token-kpi-card" data-testid={`token-kpi-${label}`}>
      <div className="token-kpi-card__head">
        <span className="token-kpi-card__label">{label}</span>
        <span className="token-kpi-card__count">{period.callCount} 次调用</span>
      </div>
      <div className="token-kpi-card__primary">{formatExactTokens(period.totalTokens)}</div>
      <div className="token-kpi-card__sub">
        <span>
          ↑ {formatCompactTokens(period.inputTokens)} · ↓ {formatCompactTokens(period.outputTokens)}
        </span>
        <strong>{formatPeriodPrimaryAmount(period, mode)}</strong>
      </div>
      {footnote ? <div className="token-kpi-card__note">{footnote}</div> : null}
    </article>
  );
}

function QuotaKpiCard({ quota }: { quota: NonNullable<TokenUsageOverviewResponse["quota"]> }) {
  const granted = Math.max(0, quota.grantedCny);
  const spentPct = granted > 0 ? Math.min(100, (quota.spentCny / granted) * 100) : 0;
  const reservedPct = granted > 0 ? Math.min(100 - spentPct, (quota.reservedCny / granted) * 100) : 0;

  return (
    <article className="token-kpi-card" data-testid="token-kpi-quota">
      <div className="token-kpi-card__head">
        <span className="token-kpi-card__label">平台额度</span>
        <span className="token-kpi-card__count">
          {quota.platformAvailable ? "可用" : "已耗尽/未开放"}
        </span>
      </div>
      <div className="token-kpi-card__primary">{formatCny(quota.availableCny)}</div>
      <div className="token-quota-bar" aria-hidden="true">
        <div className="token-quota-bar__spent" style={{ width: `${spentPct}%` }} />
        <div className="token-quota-bar__reserved" style={{ width: `${reservedPct}%` }} />
      </div>
      <div className="token-kpi-card__sub">
        <span>
          已用 {formatCny(quota.spentCny)} / {formatCny(quota.grantedCny)}
        </span>
        {quota.reservedCny > 0 ? <span>预留 {formatCny(quota.reservedCny)}</span> : null}
      </div>
      {quota.reconciliationPending ? (
        <div className="token-kpi-card__note">存在待确认的供应商结算请求</div>
      ) : null}
    </article>
  );
}

function DailyStackedBarChart({
  days,
  metric,
  mode,
  todayDate,
  selectedDate,
  hoveredDate,
  onHoverDate,
  onSelectDate,
}: {
  days: TokenUsageDailyBucket[];
  metric: "tokens" | "amount";
  mode: "website" | "local";
  todayDate?: string;
  selectedDate?: string;
  hoveredDate?: string;
  onHoverDate: (date?: string) => void;
  onSelectDate: (date: string) => void;
}) {
  if (!days.length) return null;

  const dayValue = (day: TokenUsageDailyBucket) =>
    metric === "amount" ? (mode === "local" ? day.estimatedUsd : day.settledCny) : day.totalTokens;
  const catValue = (day: TokenUsageDailyBucket, catId: TokenUsageCategory) => {
    if (metric !== "amount") return day.byCategory[catId];
    if (mode === "local") {
      return day.byCategoryUsd?.[catId] ?? (day.totalTokens > 0 ? day.estimatedUsd * (day.byCategory[catId] / day.totalTokens) : 0);
    }
    return day.byCategoryCny[catId];
  };

  const maxVal = Math.max(
    metric === "amount" ? 0.01 : 1,
    ...days.map((day) => dayValue(day)),
  );
  const slotW = PLOT_W / days.length;
  const barW = Math.max(6, Math.min(28, slotW * 0.64));

  const tickIndices = days.length <= 7
    ? days.map((_, i) => i)
    : [0, 6, 13, 20, days.length - 1];
  const uniqueTicks = [...new Set(tickIndices.filter((i) => i >= 0 && i < days.length))];

  return (
    <div className="token-chart-shell">
      <svg
        viewBox={`0 0 ${SVG_W} ${SVG_H}`}
        className="token-chart-svg"
        role="img"
        aria-label={`近 ${days.length} 天按用途堆叠用量柱状图`}
        onMouseLeave={() => onHoverDate(undefined)}
      >
        <line
          x1={PAD_L}
          y1={PAD_T + PLOT_H}
          x2={SVG_W - PAD_R}
          y2={PAD_T + PLOT_H}
          className="token-chart-axis-line"
        />
        <line
          x1={PAD_L}
          y1={PAD_T + PLOT_H / 2}
          x2={SVG_W - PAD_R}
          y2={PAD_T + PLOT_H / 2}
          className="token-chart-axis-line"
          strokeDasharray="2 3"
        />
        <text x={PAD_L - 6} y={PAD_T + 8} textAnchor="end" className="token-chart-axis-label">
          {metric === "amount" ? (mode === "local" ? formatUsd(maxVal) : formatCny(maxVal)) : formatCompactTokens(maxVal)}
        </text>
        <text x={PAD_L - 6} y={PAD_T + PLOT_H} textAnchor="end" className="token-chart-axis-label">
          0
        </text>

        {days.map((day, index) => {
          const xCenter = PAD_L + slotW * index + slotW / 2;
          const xBar = xCenter - barW / 2;
          const isAccent =
            day.date === todayDate || day.date === hoveredDate || day.date === selectedDate;
          const total = dayValue(day);

          let cursorY = PAD_T + PLOT_H;
          const segments: Array<{ id: TokenUsageCategory; y: number; h: number; fill: string }> = [];

          for (const cat of TOKEN_CATEGORY_META) {
            const val = catValue(day, cat.id);
            if (val <= 0) continue;
            const rawH = (val / maxVal) * PLOT_H;
            const h = Math.max(total > 0 ? 1.5 : 0, rawH);
            const nextY = Math.max(PAD_T, cursorY - h);
            segments.push({
              id: cat.id,
              y: nextY,
              h: Math.max(0, cursorY - nextY),
              fill: isAccent ? cat.accentShade : cat.shade,
            });
            cursorY = nextY;
          }

          return (
            <g
              key={day.date}
              className="token-chart-bar-group"
              tabIndex={0}
              role="button"
              aria-label={`${day.date}：${formatExactTokens(day.totalTokens)} tokens，点击按当天筛选`}
              aria-pressed={selectedDate === day.date}
              data-testid={`token-chart-bar-${day.date}`}
              onMouseEnter={() => onHoverDate(day.date)}
              onFocus={() => onHoverDate(day.date)}
              onBlur={() => onHoverDate(undefined)}
              onClick={() => onSelectDate(day.date)}
              onKeyDown={(event) => {
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  onSelectDate(day.date);
                }
              }}
            >
              <rect
                x={PAD_L + slotW * index}
                y={PAD_T}
                width={slotW}
                height={PLOT_H}
                className="token-chart-bar-hit"
              />
              {total === 0 ? (
                <rect
                  x={xBar}
                  y={PAD_T + PLOT_H - 2}
                  width={barW}
                  height={2}
                  rx={1}
                  fill={isAccent ? "#f5bd9c" : "#e4e8ea"}
                />
              ) : (
                segments.map((seg) => (
                  <rect
                    key={seg.id}
                    x={xBar}
                    y={seg.y}
                    width={barW}
                    height={seg.h}
                    fill={seg.fill}
                  />
                ))
              )}
              <rect
                x={xBar - 2}
                y={PAD_T - 2}
                width={barW + 4}
                height={PLOT_H + 4}
                rx={2}
                className="token-chart-focus-ring"
              />
            </g>
          );
        })}

        {uniqueTicks.map((index) => {
          const day = days[index];
          const xCenter = PAD_L + slotW * index + slotW / 2;
          return (
            <text
              key={day.date}
              x={xCenter}
              y={SVG_H - 6}
              textAnchor="middle"
              className="token-chart-axis-label"
            >
              {formatShortDate(day.date)}
            </text>
          );
        })}
      </svg>
    </div>
  );
}

function LedgerRowDetail({ item }: { item: TokenUsageCallItem }) {
  const meta = item.runMeta;
  return (
    <tr className="token-row-detail" data-testid="token-usage-row-detail">
      <td colSpan={6}>
        <dl className="token-row-detail__grid">
          <div>
            <dt>调用状态</dt>
            <dd>{formatCallStatus(item.status)}</dd>
          </div>
          <div>
            <dt>资金通道</dt>
            <dd>{formatFundingSource(item.fundingSource)}</dd>
          </div>
          <div>
            <dt>耗时</dt>
            <dd>{formatDuration(meta?.durationMs)}</dd>
          </div>
          <div>
            <dt>联网路线</dt>
            <dd>
              {formatWebSearchRoute(meta?.webSearchRoute)}
              {meta?.searchEngine ? ` · ${meta.searchEngine}` : ""}
              {meta?.usedFallback ? " · 已回退" : ""}
            </dd>
          </div>
          <div>
            <dt>搜索 / 来源</dt>
            <dd>
              {meta?.searchCallCount !== undefined || meta?.sourceCount !== undefined
                ? `${meta?.searchCallCount ?? 0} / ${meta?.sourceCount ?? 0}`
                : "—"}
            </dd>
          </div>
          <div>
            <dt>详细 Token</dt>
            <dd>
              输入 {formatExactTokens(item.inputTokens)} · 缓存命中{" "}
              {formatExactTokens(item.cacheHitTokens)}
              {item.cacheWriteTokens ? ` · 缓存写入 ${formatExactTokens(item.cacheWriteTokens)}` : ""} · 输出{" "}
              {formatExactTokens(item.outputTokens)}
            </dd>
          </div>
          <div>
            <dt>尝试 / 状态码</dt>
            <dd>
              {meta?.generationAttempt ? `第 ${meta.generationAttempt} 次` : "1 次"}
              {meta?.httpStatus ? ` · HTTP ${meta.httpStatus}` : ""}
              {meta?.retryCount ? ` · 重试 ${meta.retryCount}` : ""}
            </dd>
          </div>
          <div>
            <dt>错误代码</dt>
            <dd>{meta?.errorCode ?? "无"}</dd>
          </div>
        </dl>
        {meta?.activity && meta.activity.length > 0 ? (
          <div className="token-row-detail__stages" aria-label="脱敏运行阶段">
            {meta.activity.map((stage, index) => (
              <span key={`${stage.stage}-${index}`} className="token-stage-chip">
                {formatStageLabel(stage.stage)} · {formatDuration(stage.elapsedMs)}
                {stage.reasonCode ? ` · ${stage.reasonCode}` : ""}
              </span>
            ))}
          </div>
        ) : null}
      </td>
    </tr>
  );
}

function downloadBlob(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  link.hidden = true;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 0);
}
