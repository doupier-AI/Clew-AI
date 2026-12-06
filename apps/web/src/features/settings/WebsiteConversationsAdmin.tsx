import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import {
  TELEMETRY_ANOMALY_FLAGS,
  TELEMETRY_FUNDING_SOURCES,
  type AdminConversationItem,
  type AdminConversationsPage,
  type AdminDiagnosticBundle,
  type TelemetryAnomalyFlag,
  type TelemetryFundingSource,
} from "@clew/capture-contracts";
import { websiteApi } from "../auth/website-session";
import { Icon, SegmentedControl, StatusBadge } from "../../components/ui";
import {
  formatCallPurpose,
  getTelemetryAnomalyMeta,
  getTelemetryFundingMeta,
  getTelemetryTurnStatusMeta,
} from "./usage-labels";

const FUNDING_OPTIONS = [
  { value: "all", label: "全部渠道" },
  ...TELEMETRY_FUNDING_SOURCES.filter((src) => src !== "unknown").map((src) => ({
    value: src,
    label: getTelemetryFundingMeta(src).label,
  })),
] as const;

const ANOMALY_OPTIONS: Array<{ value: "all" | "any" | TelemetryAnomalyFlag; label: string }> = [
  { value: "all", label: "全部问答" },
  { value: "any", label: "仅异常" },
  ...TELEMETRY_ANOMALY_FLAGS.map((flag) => ({
    value: flag,
    label: getTelemetryAnomalyMeta(flag).label,
  })),
];

function formatDateTime(iso?: string | null): string {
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

function formatMs(ms?: number | null): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "—";
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)}s`;
  return `${Math.round(ms)}ms`;
}

function summarizeText(text: string, maxLen = 72): string {
  const single = text.replace(/\s+/g, " ").trim();
  if (!single) return "（空）";
  return single.length > maxLen ? `${single.slice(0, maxLen)}…` : single;
}

export function WebsiteConversationsAdmin() {
  const [items, setItems] = useState<AdminConversationItem[]>([]);
  const [total, setTotal] = useState(0);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const [fundingFilter, setFundingFilter] = useState<"all" | TelemetryFundingSource>("all");
  const [anomalyFilter, setAnomalyFilter] = useState<"all" | "any" | TelemetryAnomalyFlag>("all");
  const [fromDate, setFromDate] = useState("");
  const [toDate, setToDate] = useState("");
  const [userIdFilter, setUserIdFilter] = useState("");
  const [debouncedUserId, setDebouncedUserId] = useState("");
  const [queryInput, setQueryInput] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");

  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [diagLoadingId, setDiagLoadingId] = useState<string | null>(null);
  const [diagBundles, setDiagBundles] = useState<Record<string, AdminDiagnosticBundle>>({});
  const seqRef = useRef(0);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedQuery(queryInput.trim());
    }, 250);
    return () => window.clearTimeout(timer);
  }, [queryInput]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedUserId(userIdFilter.trim());
    }, 250);
    return () => window.clearTimeout(timer);
  }, [userIdFilter]);

  const loadPage = useCallback(
    async (options: { append?: boolean; cursor?: string | null } = {}) => {
      const seq = ++seqRef.current;
      const params = new URLSearchParams({ limit: "30" });
      if (fundingFilter !== "all") params.set("fundingSource", fundingFilter);
      if (anomalyFilter !== "all") params.set("anomaly", anomalyFilter);
      if (fromDate) params.set("from", fromDate);
      if (toDate) params.set("to", toDate);
      if (debouncedUserId) params.set("userId", debouncedUserId);
      if (debouncedQuery) params.set("query", debouncedQuery);
      if (options.cursor) params.set("cursor", options.cursor);

      if (options.append) setLoadingMore(true);
      else {
        setLoading(true);
        setDiagBundles({});
      }
      setError("");
      try {
        const page = await websiteApi<AdminConversationsPage>(`/v1/admin/conversations?${params}`);
        if (seqRef.current !== seq) return;
        setItems((prev) => {
          if (!options.append) return page.items;
          const seen = new Set(prev.map((row) => row.id));
          return [...prev, ...page.items.filter((row) => !seen.has(row.id))];
        });
        setTotal(page.total);
        setNextCursor(page.nextCursor);
        setHasMore(page.hasMore);
      } catch (cause) {
        if (seqRef.current !== seq) return;
        setError(cause instanceof Error ? cause.message : "读取问答审计流失败。");
      } finally {
        if (seqRef.current === seq) {
          setLoading(false);
          setLoadingMore(false);
        }
      }
    },
    [fundingFilter, anomalyFilter, fromDate, toDate, debouncedUserId, debouncedQuery],
  );

  useEffect(() => {
    void loadPage({ append: false });
  }, [loadPage]);

  const fetchDiagnosticBundle = async (item: AdminConversationItem): Promise<AdminDiagnosticBundle> => {
    const cached = diagBundles[item.id];
    if (cached) return cached;
    setDiagLoadingId(item.id);
    setError("");
    setNotice("");
    try {
      const params = new URLSearchParams({
        userId: item.userId,
        taskId: item.taskId,
        generationAttempt: String(item.generationAttempt),
      });
      const bundle = await websiteApi<AdminDiagnosticBundle>(`/v1/admin/diagnostics/export?${params}`);
      setDiagBundles((prev) => ({ ...prev, [item.id]: bundle }));
      return bundle;
    } finally {
      setDiagLoadingId(null);
    }
  };

  const handleCopyDiagnostic = async (item: AdminConversationItem) => {
    try {
      const bundle = await fetchDiagnosticBundle(item);
      const serialized = JSON.stringify(bundle, null, 2);
      try {
        await navigator.clipboard.writeText(serialized);
        setNotice(`已复制任务 ${item.taskId.slice(0, 12)} 的脱敏 AI 诊断包（JSON）。`);
      } catch {
        setNotice("已拉取脱敏诊断包，但剪贴板权限受限；可在下方展开预览复制或点击下载。");
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "导出 AI 诊断包失败。");
    }
  };

  const handleDownloadDiagnostic = async (item: AdminConversationItem) => {
    try {
      const bundle = await fetchDiagnosticBundle(item);
      const serialized = JSON.stringify(bundle, null, 2);
      const blob = new Blob([serialized], { type: "application/json;charset=utf-8" });
      const href = URL.createObjectURL(blob);
      try {
        const a = document.createElement("a");
        a.href = href;
        a.download = `clew-diagnostic-${item.taskId.slice(0, 16)}.json`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
      } finally {
        window.setTimeout(() => URL.revokeObjectURL(href), 1_000);
      }
      setNotice(`已下载任务 ${item.taskId.slice(0, 12)} 的脱敏 AI 诊断包（JSON）。`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "下载 AI 诊断包失败。");
    }
  };

  return (
    <section className="settings-card" aria-label="全量问答审计">
      <div className="settings-card__head">
        <div>
          <h2 className="settings-card__title">全量问答审计与 AI 诊断包</h2>
          <p className="settings-card__desc">
            汇总平台额度、个人 Key 与订阅渠道的脱敏问答正文（按上限截断，不含原始上传附件全文）；单条诊断包仅按需短连接只读查询目标用户库并严格过滤所有凭据。
          </p>
        </div>
        <button
          type="button"
          className="clew-ui-btn clew-ui-btn--ghost"
          disabled={loading}
          onClick={() => void loadPage({ append: false })}
        >
          <Icon name="refresh" size={14} />
          <span>刷新</span>
        </button>
      </div>

      {notice ? <p className="settings-banner settings-banner--ok" role="status">{notice}</p> : null}
      {error ? <p className="settings-banner settings-banner--error" role="alert">{error}</p> : null}

      <div className="admin-filter-bar">
        <SegmentedControl
          value={fundingFilter}
          options={FUNDING_OPTIONS}
          ariaLabel="渠道筛选"
          onChange={(value) => setFundingFilter(value as "all" | TelemetryFundingSource)}
        />
        <label className="admin-conv-inline-field">
          <span className="settings-note">异常标签</span>
          <select
            className="settings-input"
            aria-label="异常标签筛选"
            value={anomalyFilter}
            onChange={(event) => setAnomalyFilter(event.target.value as "all" | "any" | TelemetryAnomalyFlag)}
          >
            {ANOMALY_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>{opt.label}</option>
            ))}
          </select>
        </label>
        <label className="admin-conv-inline-field">
          <span className="settings-note">起始日</span>
          <input
            type="date"
            className="settings-input"
            aria-label="起始日期"
            value={fromDate}
            onChange={(event) => setFromDate(event.target.value)}
          />
        </label>
        <label className="admin-conv-inline-field">
          <span className="settings-note">截止日</span>
          <input
            type="date"
            className="settings-input"
            aria-label="截止日期"
            value={toDate}
            onChange={(event) => setToDate(event.target.value)}
          />
        </label>
        <input
          type="text"
          className="settings-input"
          style={{ minWidth: "160px", flex: "0 1 200px" }}
          aria-label="按用户 ID 筛选"
          placeholder="精确 userId…"
          value={userIdFilter}
          onChange={(event) => setUserIdFilter(event.target.value)}
        />
        <div className="settings-search-box" style={{ minWidth: "220px", flex: "1 1 260px" }}>
          <Icon name="search" size={14} className="settings-search-box__icon" />
          <input
            type="search"
            className="settings-input settings-search-box__input"
            aria-label="搜索提问、回答、模型或任务 ID"
            placeholder="搜索关键词 / 模型 / taskId…"
            value={queryInput}
            onChange={(event) => setQueryInput(event.target.value)}
          />
        </div>
      </div>

      <div className="admin-table-wrap">
        <table className="admin-table">
          <thead>
            <tr>
              <th>时间</th>
              <th>脱敏账号</th>
              <th>渠道 / 模型</th>
              <th>状态与异常</th>
              <th>TTFT / 耗时</th>
              <th>提问摘要</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            {items.length === 0 ? (
              <tr>
                <td colSpan={7}>
                  {loading ? "正在加载问答审计记录…" : "暂无符合条件的问答记录（仅收录审计功能上线后的新建问答，历史对话保留在用户独立库中）。"}
                </td>
              </tr>
            ) : (
              items.map((item) => {
                const isExpanded = expandedId === item.id;
                const fundingMeta = getTelemetryFundingMeta(item.fundingSource);
                const statusMeta = getTelemetryTurnStatusMeta(item.status);
                const diagBundle = diagBundles[item.id];
                const isExporting = diagLoadingId === item.id;
                return (
                  <Fragment key={item.id}>
                    <tr className={isExpanded ? "is-selected" : undefined}>
                      <td style={{ whiteSpace: "nowrap" }}>
                        <div>{formatDateTime(item.submittedAt)}</div>
                        <div className="settings-note" style={{ fontFamily: "var(--font-mono)" }}>
                          #{item.generationAttempt} · {item.taskId.slice(0, 8)}
                        </div>
                      </td>
                      <td>
                        <button
                          type="button"
                          className="admin-inline-link"
                          title="点击仅看该账号的问答"
                          onClick={() => setUserIdFilter(item.userId)}
                        >
                          {item.accountLabel}
                        </button>
                        <div className="settings-note" style={{ fontFamily: "var(--font-mono)" }}>
                          {item.userId.slice(0, 12)}
                        </div>
                      </td>
                      <td>
                        <StatusBadge tone={fundingMeta.tone}>{fundingMeta.label}</StatusBadge>
                        <div className="settings-note" style={{ fontFamily: "var(--font-mono)", marginTop: "4px" }}>
                          {item.model}
                        </div>
                        <div className="settings-note">{formatCallPurpose(item.purpose, item.purpose)}</div>
                      </td>
                      <td>
                        <div className="admin-conv-badges">
                          <StatusBadge tone={statusMeta.tone}>{statusMeta.label}</StatusBadge>
                          {item.anomalies.map((flag) => {
                            const meta = getTelemetryAnomalyMeta(flag);
                            return (
                              <StatusBadge key={flag} tone={meta.tone}>
                                {meta.label}
                              </StatusBadge>
                            );
                          })}
                        </div>
                      </td>
                      <td style={{ whiteSpace: "nowrap", fontFamily: "var(--font-mono)" }}>
                        <div>TTFT {formatMs(item.ttftMs)}</div>
                        <div className="settings-note">总 {formatMs(item.latencyMs)}</div>
                      </td>
                      <td className="admin-conv-summary-cell">
                        <div>{summarizeText(item.promptText)}</div>
                        <div className="settings-note">{summarizeText(item.responseText, 64)}</div>
                      </td>
                      <td>
                        <button
                          type="button"
                          className="clew-ui-btn clew-ui-btn--secondary"
                          onClick={() => setExpandedId(isExpanded ? null : item.id)}
                        >
                          {isExpanded ? "收起" : "详情"}
                        </button>
                      </td>
                    </tr>
                    {isExpanded ? (
                      <tr>
                        <td colSpan={7}>
                          <div className="admin-conv-detail">
                            <div className="admin-conv-detail__head">
                              <div className="settings-note" style={{ fontFamily: "var(--font-mono)" }}>
                                taskId: {item.taskId} · sessionId: {item.sessionId} · nodeId: {item.nodeId}
                              </div>
                              <div className="settings-row__inline" style={{ gap: "8px", flexWrap: "wrap" }}>
                                <button
                                  type="button"
                                  className="clew-ui-btn clew-ui-btn--primary"
                                  disabled={isExporting}
                                  onClick={() => void handleCopyDiagnostic(item)}
                                >
                                  <Icon name="copy" size={14} />
                                  <span>{isExporting ? "导出中…" : "一键复制 AI 诊断包（JSON）"}</span>
                                </button>
                                <button
                                  type="button"
                                  className="clew-ui-btn clew-ui-btn--secondary"
                                  disabled={isExporting}
                                  onClick={() => void handleDownloadDiagnostic(item)}
                                >
                                  <Icon name="download" size={14} />
                                  <span>下载 AI 诊断包</span>
                                </button>
                              </div>
                            </div>

                            <div className="admin-conv-detail__columns">
                              <div className="admin-conv-detail__pane">
                                <div className="admin-conv-detail__pane-head">
                                  <strong>用户提问</strong>
                                  {item.promptTruncated ? <StatusBadge tone="accent">已按 16 KB 截断</StatusBadge> : null}
                                </div>
                                <pre className="admin-conv-text">{item.promptText || "（无正文）"}</pre>
                              </div>

                              <div className="admin-conv-detail__pane">
                                <div className="admin-conv-detail__pane-head">
                                  <strong>模型回答</strong>
                                  {item.responseTruncated ? <StatusBadge tone="accent">已按 32 KB 截断</StatusBadge> : null}
                                </div>
                                <pre className="admin-conv-text">{item.responseText || "（无正文）"}</pre>
                              </div>
                            </div>

                            {diagBundle ? (
                              <details className="admin-advanced-details" open>
                                <summary>
                                  已拉取脱敏 AI 诊断包（物理请求 {diagBundle.physicalRequests.length} 笔 · 用户库
                                  {diagBundle.userDatabaseAvailable ? "已读取" : "不可用"}）
                                </summary>
                                <pre className="admin-code-block">{JSON.stringify(diagBundle, null, 2)}</pre>
                              </details>
                            ) : null}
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

      <div className="settings-row__inline" style={{ justifyContent: "space-between", marginTop: "12px" }}>
        <span className="settings-note">
          共 {total} 条问答记录 · 已加载 {items.length} 条
        </span>
        {hasMore && nextCursor ? (
          <button
            type="button"
            className="clew-ui-btn clew-ui-btn--secondary"
            disabled={loading || loadingMore}
            onClick={() => void loadPage({ append: true, cursor: nextCursor })}
          >
            {loadingMore ? "加载中…" : "加载更多"}
          </button>
        ) : null}
      </div>
    </section>
  );
}
