import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import {
  KNOWN_CALL_PURPOSES,
  TELEMETRY_ANOMALY_FLAGS,
  TELEMETRY_FUNDING_SOURCES,
  type AdminAuditSessionSummary,
  type AdminAuditSessionsPage,
  type AdminConversationItem,
  type AdminConversationsPage,
  type AdminDiagnosticBundle,
  type TelemetryAnomalyFlag,
  type TelemetryFundingSource,
} from "@clew/capture-contracts";
import { websiteApi } from "../auth/website-session";
import { MarkdownContent } from "../../components/MarkdownContent";
import { Icon, StatusBadge } from "../../components/ui";
import {
  CALL_PURPOSE_LABELS,
  formatCallPurpose,
  getTelemetryAnomalyMeta,
  getTelemetryFundingMeta,
  getTelemetryTurnStatusMeta,
} from "./usage-labels";
import { AdminPagination } from "../admin/AdminPagination";
import { AdminSessionTreeInspector } from "../admin/AdminSessionTreeInspector";
import { formatMs, formatTimeShort, type AdminNavigateFn } from "../admin/admin-types";

const FUNDING_OPTIONS = [
  { value: "all", label: "全部渠道" },
  ...TELEMETRY_FUNDING_SOURCES.filter((src) => src !== "unknown").map((src) => ({
    value: src,
    label: getTelemetryFundingMeta(src).label,
  })),
] as const;

const ANOMALY_OPTIONS: Array<{ value: "all" | "any" | TelemetryAnomalyFlag; label: string }> = [
  { value: "all", label: "全部状态" },
  { value: "any", label: "仅异常" },
  ...TELEMETRY_ANOMALY_FLAGS.map((flag) => ({
    value: flag,
    label: getTelemetryAnomalyMeta(flag).label,
  })),
];

const TURN_STATUS_OPTIONS = [
  { value: "", label: "全部终态" },
  { value: "completed", label: "已完成" },
  { value: "stopped", label: "已停止" },
  { value: "quota_stopped", label: "额度截断" },
  { value: "failed", label: "失败" },
] as const;

const PURPOSE_OPTIONS = [
  { value: "", label: "全部用途" },
  ...KNOWN_CALL_PURPOSES.filter((p) =>
    ["direct_chat", "chat", "research_chat", "term_preview", "document_explanation"].includes(p),
  ).map((p) => ({ value: p, label: CALL_PURPOSE_LABELS[p] })),
];

function summarizeText(text: string, maxLen = 96): string {
  const single = text.replace(/\s+/g, " ").trim();
  if (!single) return "（空）";
  return single.length > maxLen ? `${single.slice(0, maxLen)}…` : single;
}

export interface WebsiteConversationsAdminProps {
  initialUserId?: string;
  initialSessionId?: string;
  initialNodeId?: string;
  initialTaskId?: string;
  initialQuery?: string;
  refreshSignal?: number;
  onNavigate?: AdminNavigateFn;
}

export function WebsiteConversationsAdmin({
  initialUserId = "",
  initialSessionId = "",
  initialNodeId = "",
  initialTaskId = "",
  initialQuery = "",
  refreshSignal = 0,
  onNavigate,
}: WebsiteConversationsAdminProps = {}) {
  const [viewMode, setViewMode] = useState<"sessions" | "turns">("sessions");

  const [sessions, setSessions] = useState<AdminAuditSessionSummary[]>([]);
  const [turns, setTurns] = useState<AdminConversationItem[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [totalPages, setTotalPages] = useState(1);

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const [fundingFilter, setFundingFilter] = useState<"all" | TelemetryFundingSource>("all");
  const [anomalyFilter, setAnomalyFilter] = useState<"all" | "any" | TelemetryAnomalyFlag>("all");
  const [statusFilter, setStatusFilter] = useState("");
  const [purposeFilter, setPurposeFilter] = useState("");
  const [fromDate, setFromDate] = useState("");
  const [toDate, setToDate] = useState("");
  const [userIdFilter, setUserIdFilter] = useState(initialUserId);
  const [queryInput, setQueryInput] = useState(initialQuery || initialTaskId || "");
  const [debouncedQuery, setDebouncedQuery] = useState(initialQuery || initialTaskId || "");

  // Active session tree inspector modal
  const [inspectTarget, setInspectTarget] = useState<{
    userId: string;
    sessionId: string;
    nodeId?: string;
    taskId?: string;
  } | null>(() =>
    initialUserId && initialSessionId
      ? { userId: initialUserId, sessionId: initialSessionId, nodeId: initialNodeId || undefined, taskId: initialTaskId || undefined }
      : null,
  );

  // Turns mode inline expansion + diagnostic export
  const [expandedTurnId, setExpandedTurnId] = useState<string | null>(null);
  const [turnRawMode, setTurnRawMode] = useState(false);
  const [diagLoadingId, setDiagLoadingId] = useState<string | null>(null);
  const [diagBundles, setDiagBundles] = useState<Record<string, AdminDiagnosticBundle>>({});
  const seqRef = useRef(0);
  const prevUrlFilterRef = useRef({ initialUserId, initialQuery, initialTaskId });

  // Sync deep-link props when navigated from Global Search / Billing / User Profile
  useEffect(() => {
    if (initialUserId && initialSessionId) {
      setInspectTarget({
        userId: initialUserId,
        sessionId: initialSessionId,
        nodeId: initialNodeId || undefined,
        taskId: initialTaskId || undefined,
      });
    }
  }, [initialUserId, initialSessionId, initialNodeId, initialTaskId]);

  useEffect(() => {
    const prev = prevUrlFilterRef.current;
    if (
      prev.initialUserId === initialUserId &&
      prev.initialQuery === initialQuery &&
      prev.initialTaskId === initialTaskId
    ) {
      return;
    }
    prevUrlFilterRef.current = { initialUserId, initialQuery, initialTaskId };
    if (prev.initialUserId !== initialUserId) {
      setUserIdFilter(initialUserId);
      setPage(1);
    }
    if (prev.initialQuery !== initialQuery || prev.initialTaskId !== initialTaskId) {
      const incoming = initialQuery || initialTaskId || "";
      setQueryInput(incoming);
      setDebouncedQuery(incoming);
      setPage(1);
    }
  }, [initialQuery, initialTaskId, initialUserId]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedQuery(queryInput.trim());
      setPage(1);
    }, 240);
    return () => window.clearTimeout(timer);
  }, [queryInput]);

  const load = useCallback(async () => {
    const seq = ++seqRef.current;
    const params = new URLSearchParams({
      mode: viewMode,
      page: String(page),
      pageSize: String(pageSize),
    });
    if (fundingFilter !== "all") params.set("fundingSource", fundingFilter);
    if (anomalyFilter !== "all") params.set("anomaly", anomalyFilter);
    if (statusFilter) params.set("status", statusFilter);
    if (viewMode === "turns" && purposeFilter) params.set("purpose", purposeFilter);
    if (fromDate) params.set("from", fromDate);
    if (toDate) params.set("to", toDate);
    if (userIdFilter) params.set("userId", userIdFilter);
    if (debouncedQuery) params.set("query", debouncedQuery);

    setLoading(true);
    setError("");
    try {
      if (viewMode === "sessions") {
        const res = await websiteApi<AdminAuditSessionsPage>(`/v1/admin/conversations?${params.toString()}`);
        if (seqRef.current !== seq) return;
        setSessions(res.items);
        setTotal(res.total);
        setTotalPages(Math.max(1, res.totalPages ?? Math.ceil(res.total / pageSize)));
      } else {
        const res = await websiteApi<AdminConversationsPage>(`/v1/admin/conversations?${params.toString()}`);
        if (seqRef.current !== seq) return;
        setTurns(res.items);
        setTotal(res.total);
        setTotalPages(Math.max(1, res.totalPages ?? Math.ceil(res.total / pageSize)));
      }
    } catch (cause) {
      if (seqRef.current !== seq) return;
      setError(cause instanceof Error ? cause.message : "读取问答审计流失败。");
    } finally {
      if (seqRef.current === seq) setLoading(false);
    }
  }, [viewMode, page, pageSize, fundingFilter, anomalyFilter, statusFilter, purposeFilter, fromDate, toDate, userIdFilter, debouncedQuery]);

  useEffect(() => {
    void load();
  }, [load, refreshSignal]);

  async function fetchDiagnosticBundle(item: AdminConversationItem): Promise<AdminDiagnosticBundle> {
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
  }

  async function handleCopyDiagnostic(item: AdminConversationItem) {
    try {
      const bundle = await fetchDiagnosticBundle(item);
      const serialized = JSON.stringify(bundle, null, 2);
      try {
        await navigator.clipboard.writeText(serialized);
        setNotice(`已复制任务 ${item.taskId.slice(0, 12)} 的脱敏 AI 诊断包（JSON）。`);
      } catch {
        setNotice("已拉取脱敏诊断包，但剪贴板权限受限，请展开下方预览或下载。");
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "导出 AI 诊断包失败。");
    }
  }

  async function handleDownloadDiagnostic(item: AdminConversationItem) {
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
  }

  function resetFilters() {
    setFundingFilter("all");
    setAnomalyFilter("all");
    setStatusFilter("");
    setPurposeFilter("");
    setFromDate("");
    setToDate("");
    setUserIdFilter("");
    setQueryInput("");
    setDebouncedQuery("");
    setPage(1);
    if (onNavigate && (initialUserId || initialQuery || initialTaskId || initialSessionId)) {
      onNavigate({ tab: "conversations" });
    }
  }

  return (
    <section className="adm-card" aria-label="全量问答审计">
      <div className="adm-card__head">
        <div>
          <h2 className="adm-card__title">问答审计与会话节点树阅读</h2>
          <p className="adm-card__desc">
            中央审计库默认保留近 90 天完整正文与全量长期元数据（超期冗余正文自动归档释放，未注销用户可在节点树中直读工作区完整内容，整号注销即删）；支持宽幅 Markdown 渲染与一键导出 AI 诊断包。
          </p>
        </div>

        <div className="settings-row__inline" style={{ gap: "8px", flexWrap: "wrap" }}>
          <div className="adm-seg-group" role="radiogroup" aria-label="审计视图模式">
            <button
              type="button"
              role="radio"
              aria-checked={viewMode === "sessions"}
              className={`adm-seg-btn${viewMode === "sessions" ? " is-active" : ""}`}
              onClick={() => {
                setViewMode("sessions");
                setPurposeFilter("");
                setPage(1);
              }}
            >
              按会话节点树
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={viewMode === "turns"}
              className={`adm-seg-btn${viewMode === "turns" ? " is-active" : ""}`}
              onClick={() => { setViewMode("turns"); setPage(1); }}
            >
              按单条轮次
            </button>
          </div>

          <button
            type="button"
            className="clew-ui-btn clew-ui-btn--ghost"
            disabled={loading}
            onClick={() => void load()}
          >
            <Icon name="refresh" size={14} />
            <span>刷新</span>
          </button>
        </div>
      </div>

      {notice ? <p className="settings-banner settings-banner--ok" role="status">{notice}</p> : null}
      {error ? <p className="settings-banner settings-banner--error" role="alert">{error}</p> : null}

      {userIdFilter ? (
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
                  onNavigate({ tab: "conversations", ...(debouncedQuery ? { q: debouncedQuery } : {}) });
                }
              }}
            >
              清除
            </button>
          </span>
        </div>
      ) : null}

      {/* 统一全字段搜索 + 筛选栏 */}
      <div className="adm-filter-row">
        <div className="adm-search-input-wrap">
          <Icon name="search" size={14} className="adm-search-input-wrap__icon" />
          <input
            type="search"
            className="adm-search-input-wrap__input"
            aria-label="跨字段搜索问答记录"
            placeholder="搜索邮箱 / userId / taskId / requestId / sessionId / 模型 / 标题或正文关键词…"
            value={queryInput}
            onChange={(event) => setQueryInput(event.target.value)}
          />
        </div>

        <div className="adm-seg-group" role="radiogroup" aria-label="渠道筛选">
          {FUNDING_OPTIONS.map((opt) => (
            <button
              key={opt.value}
              type="button"
              role="radio"
              aria-checked={fundingFilter === opt.value}
              className={`adm-seg-btn${fundingFilter === opt.value ? " is-active" : ""}`}
              onClick={() => { setFundingFilter(opt.value as "all" | TelemetryFundingSource); setPage(1); }}
            >
              {opt.label}
            </button>
          ))}
        </div>

        <select
          className="adm-compact-select"
          aria-label="异常标签筛选"
          value={anomalyFilter}
          onChange={(event) => { setAnomalyFilter(event.target.value as "all" | "any" | TelemetryAnomalyFlag); setPage(1); }}
        >
          {ANOMALY_OPTIONS.map((opt) => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
        </select>

        <select
          className="adm-compact-select"
          aria-label="终态筛选"
          value={statusFilter}
          onChange={(event) => { setStatusFilter(event.target.value); setPage(1); }}
        >
          {TURN_STATUS_OPTIONS.map((opt) => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
        </select>

        {viewMode === "turns" ? (
          <select
            className="adm-compact-select"
            aria-label="用途筛选"
            value={purposeFilter}
            onChange={(event) => { setPurposeFilter(event.target.value); setPage(1); }}
          >
            {PURPOSE_OPTIONS.map((opt) => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
          </select>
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
          aria-label="截止日期"
          value={toDate}
          onChange={(event) => { setToDate(event.target.value); setPage(1); }}
        />

        <button type="button" className="clew-ui-btn clew-ui-btn--ghost" onClick={resetFilters}>
          重置
        </button>
      </div>

      {/* 视图 1：按会话聚合列表（点击打开节点树阅读器） */}
      {viewMode === "sessions" ? (
        <div className="admin-table-wrap">
          <table className="admin-table">
            <thead>
              <tr>
                <th>最近活动</th>
                <th>账号</th>
                <th>会话标题与最新提问摘要</th>
                <th>结构（节点 / 对话 / 划词）</th>
                <th>渠道 / 模型</th>
                <th>异常标记</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {sessions.length === 0 ? (
                <tr>
                  <td colSpan={7}>
                    {loading ? "正在加载会话列表…" : "暂无符合条件的会话记录。"}
                  </td>
                </tr>
              ) : (
                sessions.map((s) => (
                  <tr
                    key={`${s.userId}:${s.sessionId}`}
                    className="adm-clickable-row"
                    onClick={() => setInspectTarget({ userId: s.userId, sessionId: s.sessionId })}
                  >
                    <td style={{ whiteSpace: "nowrap" }}>
                      <div>{formatTimeShort(s.lastSubmittedAt)}</div>
                      <div className="adm-mono">{s.sessionId.slice(0, 10)}</div>
                    </td>
                    <td onClick={(e) => e.stopPropagation()}>
                      {onNavigate ? (
                        <button
                          type="button"
                          className="admin-inline-link"
                          title="进入该用户的 360° 档案"
                          onClick={() => onNavigate({ tab: "user", userId: s.userId })}
                        >
                          {s.accountLabel}
                        </button>
                      ) : (
                        <strong>{s.accountLabel}</strong>
                      )}
                      <div className="adm-mono">{s.userId.slice(0, 12)}</div>
                    </td>
                    <td style={{ maxWidth: "360px" }}>
                      <div style={{ fontWeight: 600 }}>{s.title || "未命名会话"}</div>
                      <div className="settings-note">{summarizeText(s.latestPromptPreview, 84)}</div>
                    </td>
                    <td className="adm-num" style={{ whiteSpace: "nowrap" }}>
                      <div><strong>{s.nodeCount}</strong> 节点 · <strong>{s.directChatCount}</strong> 对话</div>
                      <div className="settings-note">
                        {s.explanationCount > 0 ? `含 ${s.explanationCount} 条划词/文档解释` : "无划词解释"}
                      </div>
                    </td>
                    <td>
                      <div style={{ display: "flex", gap: "4px", flexWrap: "wrap" }}>
                        {s.fundingSources.map((src) => {
                          const meta = getTelemetryFundingMeta(src);
                          return <StatusBadge key={src} tone={meta.tone}>{meta.label}</StatusBadge>;
                        })}
                      </div>
                      <div className="adm-mono" style={{ marginTop: "4px" }}>
                        {s.models.slice(0, 2).join(", ") || "—"}
                      </div>
                    </td>
                    <td>
                      {s.anomalies.length === 0 ? (
                        <StatusBadge tone="success">正常</StatusBadge>
                      ) : (
                        <div className="admin-conv-badges">
                          {s.anomalies.map((flag) => {
                            const meta = getTelemetryAnomalyMeta(flag);
                            return <StatusBadge key={flag} tone={meta.tone}>{meta.label}</StatusBadge>;
                          })}
                        </div>
                      )}
                    </td>
                    <td onClick={(e) => e.stopPropagation()}>
                      <button
                        type="button"
                        className="clew-ui-btn clew-ui-btn--secondary"
                        onClick={() => setInspectTarget({ userId: s.userId, sessionId: s.sessionId })}
                      >
                        <Icon name="map-graph" size={13} />
                        <span>节点树阅读</span>
                      </button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      ) : (
        /* 视图 2：按单条轮次列表（宽幅 Markdown 展开 + 一键打开节点树） */
        <div className="admin-table-wrap">
          <table className="admin-table">
            <thead>
              <tr>
                <th>时间 / 任务</th>
                <th>脱敏账号</th>
                <th>渠道 / 模型 / 用途</th>
                <th>状态与异常</th>
                <th>TTFT / 耗时</th>
                <th>提问与回答摘要</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {turns.length === 0 ? (
                <tr>
                  <td colSpan={7}>{loading ? "正在加载问答轮次…" : "暂无符合条件的问答记录。"}</td>
                </tr>
              ) : (
                turns.map((item) => {
                  const isExpanded = expandedTurnId === item.id;
                  const fundingMeta = getTelemetryFundingMeta(item.fundingSource);
                  const statusMeta = getTelemetryTurnStatusMeta(item.status);
                  const diagBundle = diagBundles[item.id];
                  const isExporting = diagLoadingId === item.id;
                  return (
                    <Fragment key={item.id}>
                      <tr className={isExpanded ? "is-selected" : undefined}>
                        <td style={{ whiteSpace: "nowrap" }}>
                          <div>{formatTimeShort(item.submittedAt)}</div>
                          <div className="adm-mono">
                            #{item.generationAttempt} · {item.taskId.slice(0, 8)}
                            {item.isBackfilled ? " · 补录" : ""}
                          </div>
                        </td>
                        <td>
                          {onNavigate ? (
                            <button
                              type="button"
                              className="admin-inline-link"
                              onClick={() => onNavigate({ tab: "user", userId: item.userId })}
                            >
                              {item.accountLabel}
                            </button>
                          ) : (
                            <button
                              type="button"
                              className="admin-inline-link"
                              onClick={() => setQueryInput(item.userId)}
                            >
                              {item.accountLabel}
                            </button>
                          )}
                          <div className="adm-mono">{item.userId.slice(0, 12)}</div>
                        </td>
                        <td>
                          <StatusBadge tone={fundingMeta.tone}>{fundingMeta.label}</StatusBadge>
                          <div className="adm-mono" style={{ marginTop: "4px" }}>{item.model}</div>
                          <div className="settings-note">{formatCallPurpose(item.purpose, item.purpose)}</div>
                        </td>
                        <td>
                          <div className="admin-conv-badges">
                            <StatusBadge tone={statusMeta.tone}>{statusMeta.label}</StatusBadge>
                            {item.anomalies.map((flag) => {
                              const meta = getTelemetryAnomalyMeta(flag);
                              return <StatusBadge key={flag} tone={meta.tone}>{meta.label}</StatusBadge>;
                            })}
                          </div>
                        </td>
                        <td className="adm-mono" style={{ whiteSpace: "nowrap" }}>
                          <div>TTFT {formatMs(item.ttftMs)}</div>
                          <div>总 {formatMs(item.latencyMs)}</div>
                        </td>
                        <td style={{ maxWidth: "340px" }}>
                          <div>{summarizeText(item.promptText, 76)}</div>
                          <div className="settings-note">
                            {item.bodyPruned
                              ? "历史正文已按 90 天策略归档释放 · 点「节点树」直读工作区"
                              : summarizeText(item.responseText, 76)}
                          </div>
                        </td>
                        <td>
                          <div className="settings-row__inline" style={{ gap: "6px" }}>
                            <button
                              type="button"
                              className="clew-ui-btn clew-ui-btn--secondary"
                              onClick={() => setExpandedTurnId(isExpanded ? null : item.id)}
                            >
                              {isExpanded ? "收起" : "详情"}
                            </button>
                            <button
                              type="button"
                              className="clew-ui-btn clew-ui-btn--ghost"
                              title="在完整会话节点树中定位本轮"
                              onClick={() =>
                                setInspectTarget({
                                  userId: item.userId,
                                  sessionId: item.sessionId,
                                  nodeId: item.nodeId,
                                  taskId: item.taskId,
                                })
                              }
                            >
                              节点树
                            </button>
                          </div>
                        </td>
                      </tr>
                      {isExpanded ? (
                        <tr>
                          <td colSpan={7} className="adm-table-expand-cell">
                            <div className="adm-turn-card" style={{ margin: "2px 0" }}>
                              <div className="adm-turn-prompt">
                                <div className="adm-turn-prompt__head">
                                  <span className="adm-mono">
                                    taskId: {item.taskId} · sessionId: {item.sessionId} · nodeId: {item.nodeId}
                                  </span>
                                  <div className="settings-row__inline" style={{ gap: "6px", flexWrap: "wrap" }}>
                                    <button
                                      type="button"
                                      className="clew-ui-btn clew-ui-btn--secondary clew-ui-btn--sm"
                                      onClick={() => setTurnRawMode((v) => !v)}
                                    >
                                      {turnRawMode ? "切回 Markdown 渲染" : "查看原始 Markdown"}
                                    </button>
                                    <button
                                      type="button"
                                      className="clew-ui-btn clew-ui-btn--secondary clew-ui-btn--sm"
                                      onClick={() =>
                                        setInspectTarget({
                                          userId: item.userId,
                                          sessionId: item.sessionId,
                                          nodeId: item.nodeId,
                                          taskId: item.taskId,
                                        })
                                      }
                                    >
                                      <Icon name="map-graph" size={13} />
                                      <span>在节点树中查看上下文</span>
                                    </button>
                                    {onNavigate ? (
                                      <button
                                        type="button"
                                        className="clew-ui-btn clew-ui-btn--secondary clew-ui-btn--sm"
                                        onClick={() => onNavigate({ tab: "usage", taskId: item.taskId })}
                                      >
                                        查看关联费用
                                      </button>
                                    ) : null}
                                    <button
                                      type="button"
                                      className="clew-ui-btn clew-ui-btn--primary clew-ui-btn--sm"
                                      disabled={isExporting}
                                      onClick={() => void handleCopyDiagnostic(item)}
                                    >
                                      <Icon name="copy" size={13} />
                                      <span>{isExporting ? "导出中…" : "一键复制 AI 诊断包（JSON）"}</span>
                                    </button>
                                    <button
                                      type="button"
                                      className="clew-ui-btn clew-ui-btn--secondary clew-ui-btn--sm"
                                      disabled={isExporting}
                                      onClick={() => void handleDownloadDiagnostic(item)}
                                    >
                                      <Icon name="download" size={13} />
                                      <span>下载 AI 诊断包</span>
                                    </button>
                                  </div>
                                </div>
                                <p className="adm-turn-prompt__text">
                                  <strong>用户提问：</strong>
                                  {item.promptText || "（无正文）"}
                                </p>
                              </div>

                              <div className="adm-turn-answer">
                                {item.bodyPruned ? (
                                  <div className="settings-note" style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
                                    <span>历史正文已按保留策略归档释放，请点击「在节点树中查看上下文」直读用户工作区完整内容。</span>
                                    <button
                                      type="button"
                                      className="clew-ui-btn clew-ui-btn--secondary"
                                      onClick={() =>
                                        setInspectTarget({
                                          userId: item.userId,
                                          sessionId: item.sessionId,
                                          nodeId: item.nodeId,
                                          taskId: item.taskId,
                                        })
                                      }
                                    >
                                      打开节点树直读
                                    </button>
                                  </div>
                                ) : turnRawMode ? (
                                  <pre className="adm-raw-md">{item.responseText || "（无正文）"}</pre>
                                ) : (
                                  <MarkdownContent text={item.responseText || "（无正文）"} variant="message" />
                                )}
                              </div>

                              {diagBundle ? (
                                <div style={{ padding: "10px 18px", borderTop: "1px solid var(--line)" }}>
                                  <details className="admin-advanced-details" open>
                                    <summary>
                                      已拉取脱敏 AI 诊断包（物理请求 {diagBundle.physicalRequests.length} 笔 · 用户库
                                      {diagBundle.userDatabaseAvailable ? "已读取" : "不可用"}）
                                    </summary>
                                    <pre className="admin-code-block">{JSON.stringify(diagBundle, null, 2)}</pre>
                                  </details>
                                </div>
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

      {inspectTarget ? (
        <AdminSessionTreeInspector
          userId={inspectTarget.userId}
          sessionId={inspectTarget.sessionId}
          initialNodeId={inspectTarget.nodeId}
          highlightTaskId={inspectTarget.taskId}
          onClose={() => {
            setInspectTarget(null);
            if (initialSessionId && onNavigate) {
              onNavigate({
                tab: "conversations",
                ...(userIdFilter ? { userId: userIdFilter } : {}),
                ...(debouncedQuery ? { q: debouncedQuery } : {}),
              });
            }
          }}
          onNavigate={onNavigate}
        />
      ) : null}
    </section>
  );
}
