import { useEffect, useMemo, useRef, useState } from "react";
import type {
  AdminDiagnosticBundle,
  AdminSessionTreeExplanation,
  AdminSessionTreeNode,
  AdminSessionTreeResponse,
  AdminSessionTreeTurn,
} from "@clew/capture-contracts";
import { websiteApi } from "../auth/website-session";
import { MarkdownContent } from "../../components/MarkdownContent";
import { Icon, StatusBadge } from "../../components/ui";
import {
  formatCallPurpose,
  getTelemetryAnomalyMeta,
  getTelemetryFundingMeta,
  getTelemetryTurnStatusMeta,
} from "../settings/usage-labels";
import {
  formatCny,
  formatMs,
  formatTimeShort,
  type AdminNavigateFn,
} from "./admin-types";

export interface AdminSessionTreeInspectorProps {
  userId: string;
  sessionId: string;
  initialNodeId?: string;
  highlightTaskId?: string;
  onClose: () => void;
  onNavigate?: AdminNavigateFn;
}

interface FlattenedNode {
  node: AdminSessionTreeNode;
  depth: number;
}

function flattenNodeTree(nodes: AdminSessionTreeNode[]): FlattenedNode[] {
  const byId = new Map(nodes.map((n) => [n.nodeId, n]));
  const childrenMap = new Map<string | null, AdminSessionTreeNode[]>();
  for (const node of nodes) {
    const parent = node.parentNodeId && byId.has(node.parentNodeId) ? node.parentNodeId : null;
    const list = childrenMap.get(parent) ?? [];
    list.push(node);
    childrenMap.set(parent, list);
  }
  const sortNodes = (arr: AdminSessionTreeNode[]) =>
    arr.slice().sort((a, b) => {
      if (a.nodeKind === "root" && b.nodeKind !== "root") return -1;
      if (b.nodeKind === "root" && a.nodeKind !== "root") return 1;
      return a.createdAt.localeCompare(b.createdAt);
    });

  const out: FlattenedNode[] = [];
  const visited = new Set<string>();
  const walk = (parentId: string | null, depth: number) => {
    const list = sortNodes(childrenMap.get(parentId) ?? []);
    for (const node of list) {
      if (visited.has(node.nodeId)) continue;
      visited.add(node.nodeId);
      out.push({ node, depth });
      walk(node.nodeId, Math.min(depth + 1, 6));
    }
  };
  walk(null, 0);
  // Catch any cycles/orphans
  for (const node of nodes) {
    if (!visited.has(node.nodeId)) {
      visited.add(node.nodeId);
      out.push({ node, depth: 0 });
    }
  }
  return out;
}

function nodeKindBadge(kind: AdminSessionTreeNode["nodeKind"]): { label: string; className: string } {
  switch (kind) {
    case "root":
      return { label: "主线", className: "adm-node-kind adm-node-kind--root" };
    case "focus":
      return { label: "焦点", className: "adm-node-kind adm-node-kind--focus" };
    case "fork":
      return { label: "⑂ 分支", className: "adm-node-kind adm-node-kind--fork" };
    default:
      return { label: "发散", className: "adm-node-kind adm-node-kind--divergent" };
  }
}

function formatRequestChipId(rid: string): string {
  return rid.length <= 12 ? rid : `${rid.slice(0, 4)}…${rid.slice(-6)}`;
}

function sessionStatusMeta(status: AdminSessionTreeResponse["sessionStatus"]): { label: string; tone: "success" | "neutral" | "danger" | "accent" } {
  switch (status) {
    case "active":
      return { label: "活跃会话", tone: "success" };
    case "archived":
      return { label: "已归档", tone: "neutral" };
    case "trashed":
      return { label: "回收站", tone: "accent" };
    default:
      return { label: "仅审计留存", tone: "neutral" };
  }
}

export function AdminSessionTreeInspector({
  userId,
  sessionId,
  initialNodeId,
  highlightTaskId,
  onClose,
  onNavigate,
}: AdminSessionTreeInspectorProps) {
  const [tree, setTree] = useState<AdminSessionTreeResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [selectedNodeId, setSelectedNodeId] = useState<string>(initialNodeId ?? "");
  const [rawMode, setRawMode] = useState(false);
  const [diagLoadingKey, setDiagLoadingKey] = useState<string | null>(null);
  const [diagBundles, setDiagBundles] = useState<Record<string, AdminDiagnosticBundle>>({});
  const paneRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError("");
    setNotice("");
    setTree(null);
    const params = new URLSearchParams({ userId, sessionId });
    void websiteApi<AdminSessionTreeResponse>(`/v1/admin/sessions/tree?${params.toString()}`)
      .then((res) => {
        if (!active) return;
        setTree(res);
        const flat = flattenNodeTree(res.nodes);
        if (initialNodeId && res.nodes.some((n) => n.nodeId === initialNodeId)) {
          setSelectedNodeId(initialNodeId);
        } else if (highlightTaskId) {
          const matchedNode =
            Object.entries(res.turnsByNode).find(([, turns]) =>
              turns.some((t) => t.taskId === highlightTaskId || t.explanations.some((e) => e.taskId === highlightTaskId)),
            )?.[0]
            ?? Object.entries(res.nodeExplanationsByNode).find(([, expls]) =>
              expls.some((e) => e.taskId === highlightTaskId),
            )?.[0];
          setSelectedNodeId(matchedNode ?? flat[0]?.node.nodeId ?? "");
        } else {
          setSelectedNodeId(flat[0]?.node.nodeId ?? "");
        }
      })
      .catch((cause) => {
        if (!active) return;
        setError(cause instanceof Error ? cause.message : "加载会话节点树失败。");
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => { active = false; };
  }, [userId, sessionId, initialNodeId, highlightTaskId]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const flatNodes = useMemo(() => (tree ? flattenNodeTree(tree.nodes) : []), [tree]);
  const currentNode = useMemo(
    () => flatNodes.find((f) => f.node.nodeId === selectedNodeId)?.node ?? flatNodes[0]?.node ?? null,
    [flatNodes, selectedNodeId],
  );
  const currentTurns: AdminSessionTreeTurn[] = useMemo(
    () => (tree && currentNode ? tree.turnsByNode[currentNode.nodeId] ?? [] : []),
    [tree, currentNode],
  );
  const nodeLevelExplanations: AdminSessionTreeExplanation[] = useMemo(
    () => (tree && currentNode ? tree.nodeExplanationsByNode[currentNode.nodeId] ?? [] : []),
    [tree, currentNode],
  );

  useEffect(() => {
    const pane = paneRef.current;
    if (!pane) return;
    const highlighted = highlightTaskId
      ? pane.querySelector<HTMLElement>('[data-highlighted="true"]')
      : null;
    if (highlighted && typeof highlighted.scrollIntoView === "function") {
      highlighted.scrollIntoView({ block: "nearest" });
    } else {
      pane.scrollTop = 0;
    }
  }, [currentNode?.nodeId, highlightTaskId, tree]);

  async function fetchDiagnostic(taskId: string, generationAttempt?: number): Promise<AdminDiagnosticBundle> {
    const key = `${taskId}:${generationAttempt ?? 1}`;
    const cached = diagBundles[key];
    if (cached) return cached;
    setDiagLoadingKey(key);
    setError("");
    setNotice("");
    try {
      const qs = new URLSearchParams({ userId, taskId });
      if (generationAttempt) qs.set("generationAttempt", String(generationAttempt));
      const bundle = await websiteApi<AdminDiagnosticBundle>(`/v1/admin/diagnostics/export?${qs.toString()}`);
      setDiagBundles((prev) => ({ ...prev, [key]: bundle }));
      return bundle;
    } finally {
      setDiagLoadingKey(null);
    }
  }

  async function copyDiagnostic(taskId: string, generationAttempt?: number) {
    try {
      const bundle = await fetchDiagnostic(taskId, generationAttempt);
      const serialized = JSON.stringify(bundle, null, 2);
      try {
        await navigator.clipboard.writeText(serialized);
        setNotice(`已复制任务 ${taskId.slice(0, 12)} 的脱敏 AI 诊断包（JSON）。`);
      } catch {
        setNotice("已拉取脱敏诊断包，但剪贴板权限受限，请点击下载按钮保存 JSON。");
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "导出 AI 诊断包失败。");
    }
  }

  async function downloadDiagnostic(taskId: string, generationAttempt?: number) {
    try {
      const bundle = await fetchDiagnostic(taskId, generationAttempt);
      const serialized = JSON.stringify(bundle, null, 2);
      const blob = new Blob([serialized], { type: "application/json;charset=utf-8" });
      const href = URL.createObjectURL(blob);
      try {
        const a = document.createElement("a");
        a.href = href;
        a.download = `clew-diagnostic-${taskId.slice(0, 16)}.json`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
      } finally {
        window.setTimeout(() => URL.revokeObjectURL(href), 1_000);
      }
      setNotice(`已下载任务 ${taskId.slice(0, 12)} 的脱敏 AI 诊断包（JSON）。`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "下载 AI 诊断包失败。");
    }
  }

  const renderExplanationCard = (expl: AdminSessionTreeExplanation) => {
    const isHighlighted = Boolean(highlightTaskId && expl.taskId === highlightTaskId);
    const fundingMeta = getTelemetryFundingMeta(expl.fundingSource);
    const attempt = expl.generationAttempt ?? 1;
    const diagKey = `${expl.taskId}:${attempt}`;
    const diagBundle = diagBundles[diagKey];
    const isExporting = diagLoadingKey === diagKey;
    return (
      <div
        key={expl.id}
        className="adm-expl-card"
        data-highlighted={isHighlighted ? "true" : undefined}
        style={isHighlighted ? { borderColor: "var(--accent)", boxShadow: "0 0 0 2px var(--selection)" } : undefined}
      >
        <div className="adm-expl-card__head">
          <div style={{ display: "inline-flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
            <StatusBadge tone="accent">
              {expl.kind === "document_explanation" ? "文档划词解释" : "划词 / 弱标记解释"}
            </StatusBadge>
            <span className="adm-expl-card__marker">「{expl.markerText || "选区解释"}」</span>
            <StatusBadge tone={fundingMeta.tone}>{fundingMeta.label}</StatusBadge>
            {expl.model ? <span className="adm-mono">{expl.model}</span> : null}
            <span className="adm-mono">
              TTFT {formatMs(expl.ttftMs)} · 总 {formatMs(expl.latencyMs)}
            </span>
          </div>
          <div style={{ display: "inline-flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
            {expl.grownNodeId && tree?.nodes.some((n) => n.nodeId === expl.grownNodeId) ? (
              <button
                type="button"
                className="clew-ui-btn clew-ui-btn--secondary"
                onClick={() => setSelectedNodeId(expl.grownNodeId!)}
              >
                <Icon name="sprout" size={13} />
                <span>跳转到生长节点 →</span>
              </button>
            ) : null}
            {expl.physicalRequestIds.map((rid) =>
              onNavigate ? (
                <button
                  key={rid}
                  type="button"
                  className="adm-chip-btn"
                  title={`前往费用与对账查看物理请求 ${rid}`}
                  onClick={() => {
                    onClose();
                    onNavigate({ tab: "usage", requestId: rid });
                  }}
                >
                  req:{formatRequestChipId(rid)}
                </button>
              ) : null,
            )}
            <button
              type="button"
              className="clew-ui-btn clew-ui-btn--ghost"
              disabled={isExporting}
              onClick={() => void copyDiagnostic(expl.taskId, attempt)}
            >
              <Icon name="copy" size={13} />
              <span>{isExporting ? "导出中…" : "诊断包"}</span>
            </button>
            <button
              type="button"
              className="clew-ui-btn clew-ui-btn--ghost"
              disabled={isExporting}
              onClick={() => void downloadDiagnostic(expl.taskId, attempt)}
            >
              <Icon name="download" size={13} />
              <span>下载</span>
            </button>
          </div>
        </div>
        {expl.questionText ? (
          <div className="settings-note">追问：{expl.questionText}</div>
        ) : null}
        <div className="adm-expl-card__body">
          {rawMode ? (
            <pre className="adm-raw-md">{expl.content || "（无正文）"}</pre>
          ) : (
            <MarkdownContent text={expl.content || "（无正文）"} variant="message" />
          )}
        </div>
        {diagBundle ? (
          <div style={{ paddingTop: "8px", borderTop: "1px solid var(--line)" }}>
            <details className="admin-advanced-details" open>
              <summary>
                已拉取脱敏 AI 诊断包（物理请求 {diagBundle.physicalRequests.length} 笔 · 用户库{diagBundle.userDatabaseAvailable ? "已读取" : "不可用"}）
              </summary>
              <pre className="admin-code-block">{JSON.stringify(diagBundle, null, 2)}</pre>
            </details>
          </div>
        ) : null}
      </div>
    );
  };

  return (
    <div
      className="adm-tree-scrim"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="adm-tree-modal" role="dialog" aria-modal="true" aria-label="会话节点树阅读器">
        <div className="adm-tree-header">
          <div className="adm-tree-header__title-wrap">
            <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
              <h2 className="adm-tree-header__title">{tree?.title || "会话节点树"}</h2>
              {tree ? (
                <>
                  <StatusBadge tone={sessionStatusMeta(tree.sessionStatus).tone}>
                    {sessionStatusMeta(tree.sessionStatus).label}
                  </StatusBadge>
                  <StatusBadge tone={tree.source === "workspace_live" ? "success" : "neutral"}>
                    {tree.source === "workspace_live" ? "工作区完整节点树" : "审计留存快照"}
                  </StatusBadge>
                  {tree.hasDocument ? (
                    <StatusBadge tone="accent">
                      文档：{tree.documentTitle || "附带原文"}
                    </StatusBadge>
                  ) : null}
                </>
              ) : null}
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
              {tree ? (
                onNavigate ? (
                  <button
                    type="button"
                    className="admin-inline-link"
                    onClick={() => {
                      onClose();
                      onNavigate({ tab: "user", userId: tree.userId });
                    }}
                  >
                    账号：{tree.accountLabel}（进入 360° 用户档案）
                  </button>
                ) : (
                  <span className="settings-note">账号：{tree.accountLabel}</span>
                )
              ) : null}
              <span className="adm-mono">sessionId: {sessionId}</span>
            </div>
          </div>

          <div className="settings-row__inline" style={{ gap: "8px", flexWrap: "wrap" }}>
            <div className="adm-seg-group" role="radiogroup" aria-label="正文渲染模式">
              <button
                type="button"
                role="radio"
                aria-checked={!rawMode}
                className={`adm-seg-btn${!rawMode ? " is-active" : ""}`}
                onClick={() => setRawMode(false)}
              >
                Markdown 渲染视图
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={rawMode}
                className={`adm-seg-btn${rawMode ? " is-active" : ""}`}
                onClick={() => setRawMode(true)}
              >
                原始文本
              </button>
            </div>
            <button type="button" className="clew-ui-btn clew-ui-btn--secondary" onClick={onClose}>
              <Icon name="close" size={14} />
              <span>关闭</span>
            </button>
          </div>
        </div>

        {notice ? <p className="settings-banner settings-banner--ok" style={{ margin: "10px 20px 0" }} role="status">{notice}</p> : null}
        {error ? <p className="settings-banner settings-banner--error" style={{ margin: "10px 20px 0" }} role="alert">{error}</p> : null}
        {tree?.truncated ? (
          <p className="settings-banner" style={{ margin: "10px 20px 0" }} role="status">
            该会话节点或对话轮次较多，节点树阅读器已按服务端安全上限截断展示前序内容。
          </p>
        ) : null}

        {loading ? (
          <div style={{ padding: "40px 24px", textAlign: "center" }} role="status">
            <p className="settings-note">正在只读加载会话节点树与内嵌划词解释…</p>
          </div>
        ) : !tree ? (
          <div style={{ padding: "40px 24px", textAlign: "center" }}>
            <p className="settings-note">未能加载该会话的节点树数据。</p>
          </div>
        ) : (
          <div className="adm-tree-body">
            {/* 左侧：节点树导航栏 */}
            <aside className="adm-tree-rail" aria-label="会话节点树结构">
              <div className="adm-tree-rail__label">
                节点树（共 {flatNodes.length} 个节点）
              </div>
              {flatNodes.map(({ node, depth }) => {
                const badge = nodeKindBadge(node.nodeKind);
                const isSelected = currentNode?.nodeId === node.nodeId;
                return (
                  <button
                    key={node.nodeId}
                    type="button"
                    className={`adm-node-btn${isSelected ? " is-selected" : ""}`}
                    style={{ marginLeft: `${depth * 14}px` }}
                    onClick={() => setSelectedNodeId(node.nodeId)}
                  >
                    <div className="adm-node-btn__top">
                      <span className={badge.className}>{badge.label}</span>
                      <span className="adm-node-btn__title">{node.title || "未命名节点"}</span>
                    </div>
                    {node.originSelectionText ? (
                      <div className="adm-node-quote" title={node.originSelectionText}>
                        「{node.originSelectionText}」
                      </div>
                    ) : null}
                    <div className="adm-node-btn__meta">
                      <span>{node.turnCount} 轮对话</span>
                      {node.explanationCount > 0 ? <span>· {node.explanationCount} 划词</span> : null}
                      {node.anomalyCount > 0 ? (
                        <span style={{ color: "var(--danger)", fontWeight: 600 }}>· {node.anomalyCount} 异常</span>
                      ) : null}
                    </div>
                  </button>
                );
              })}
            </aside>

            {/* 右侧：宽幅对话与内嵌划词解释阅读区 */}
            <div ref={paneRef} className="adm-tree-pane">
              {currentNode ? (
                <div className="adm-summary-strip">
                  <span>
                    当前节点 <strong>{currentNode.title || "未命名节点"}</strong>
                  </span>
                  <span className="adm-mono">nodeId: {currentNode.nodeId}</span>
                  <span>
                    对话 <strong>{currentTurns.length}</strong> 轮
                  </span>
                  {currentNode.explanationCount > 0 ? (
                    <span>
                      内嵌/节点划词解释 <strong>{currentNode.explanationCount}</strong> 条
                    </span>
                  ) : null}
                </div>
              ) : null}

              {currentTurns.length === 0 && nodeLevelExplanations.length === 0 ? (
                <div className="adm-card">
                  <p className="settings-note">该节点暂无问答记录或划词解释。</p>
                </div>
              ) : null}

              {currentTurns.map((turn, idx) => {
                const isHighlighted = Boolean(highlightTaskId && turn.taskId === highlightTaskId);
                const fundingMeta = getTelemetryFundingMeta(turn.fundingSource);
                const statusMeta = getTelemetryTurnStatusMeta(turn.status);
                const diagKey = turn.taskId ? `${turn.taskId}:${turn.generationAttempt}` : "";
                const diagBundle = diagKey ? diagBundles[diagKey] : undefined;
                const isExporting = Boolean(diagKey && diagLoadingKey === diagKey);

                return (
                  <article
                    key={turn.id}
                    data-highlighted={isHighlighted ? "true" : undefined}
                    className={`adm-turn-card${isHighlighted ? " is-highlighted" : ""}`}
                  >
                    <div className="adm-turn-prompt">
                      <div className="adm-turn-prompt__head">
                        <div style={{ display: "inline-flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                          <strong>第 {idx + 1} 轮提问</strong>
                          {turn.isInheritedPrefix ? <StatusBadge tone="neutral">继承前缀上下文</StatusBadge> : null}
                          <StatusBadge tone={fundingMeta.tone}>{fundingMeta.label}</StatusBadge>
                          <StatusBadge tone={statusMeta.tone}>{statusMeta.label}</StatusBadge>
                          {turn.anomalies.map((flag) => {
                            const meta = getTelemetryAnomalyMeta(flag);
                            return <StatusBadge key={flag} tone={meta.tone}>{meta.label}</StatusBadge>;
                          })}
                        </div>
                        <span className="adm-mono">{formatTimeShort(turn.submittedAt)}</span>
                      </div>
                      <p className="adm-turn-prompt__text">{turn.promptText || "（无提问正文）"}</p>
                      {turn.promptTruncated ? <span className="settings-note">注：超长提问已按审计上限脱敏截断。</span> : null}
                    </div>

                    <div className="adm-turn-answer">
                      {rawMode ? (
                        <pre className="adm-raw-md">{turn.responseText || "（无模型回答正文）"}</pre>
                      ) : (
                        <MarkdownContent text={turn.responseText || "（无模型回答正文）"} variant="message" />
                      )}
                      {turn.responseTruncated ? (
                        <p className="settings-note" style={{ marginTop: "8px" }}>注：超长回答已按审计上限脱敏截断。</p>
                      ) : null}
                      {turn.toolsDegradedNotice ? (
                        <p className="settings-banner settings-banner--error" style={{ marginTop: "10px" }}>
                          工具降级提示：{turn.toolsDegradedNotice}
                        </p>
                      ) : null}
                      {turn.error ? (
                        <p className="settings-banner settings-banner--error" style={{ marginTop: "10px" }}>
                          任务错误（{turn.error.code}）：{turn.error.message}
                        </p>
                      ) : null}
                    </div>

                    <div className="adm-turn-meta">
                      <div className="adm-turn-meta__left">
                        <span className="adm-mono">{turn.model ?? "—"}</span>
                        <span>· {formatCallPurpose(turn.purpose, turn.purpose)}</span>
                        <span className="adm-mono">TTFT {formatMs(turn.ttftMs)} / 总 {formatMs(turn.latencyMs)}</span>
                        {turn.tokenSummary ? (
                          <span className="adm-mono">
                            in {turn.tokenSummary.inputTokens.toLocaleString("zh-CN")} (命中 {turn.tokenSummary.cacheHitTokens.toLocaleString("zh-CN")}) / out {turn.tokenSummary.outputTokens.toLocaleString("zh-CN")} · ¥{formatCny(turn.tokenSummary.userChargedCny, 4)}
                          </span>
                        ) : null}
                      </div>

                      <div className="adm-turn-meta__right">
                        {turn.taskId ? (
                          <span className="adm-mono" title={turn.taskId}>task:{turn.taskId.slice(0, 8)}</span>
                        ) : null}
                        {turn.physicalRequestIds.map((rid) =>
                          onNavigate ? (
                            <button
                              key={rid}
                              type="button"
                              className="adm-chip-btn"
                              title={`跳转到费用与对账查看物理请求 ${rid}`}
                              onClick={() => {
                                onClose();
                                onNavigate({ tab: "usage", requestId: rid });
                              }}
                            >
                              req:{formatRequestChipId(rid)}
                            </button>
                          ) : (
                            <span key={rid} className="adm-mono" title={rid}>req:{formatRequestChipId(rid)}</span>
                          ),
                        )}
                        {turn.taskId ? (
                          <>
                            <button
                              type="button"
                              className="clew-ui-btn clew-ui-btn--secondary"
                              disabled={isExporting}
                              onClick={() => void copyDiagnostic(turn.taskId!, turn.generationAttempt)}
                            >
                              <Icon name="copy" size={13} />
                              <span>{isExporting ? "导出中…" : "复制 AI 诊断包"}</span>
                            </button>
                            <button
                              type="button"
                              className="clew-ui-btn clew-ui-btn--ghost"
                              disabled={isExporting}
                              onClick={() => void downloadDiagnostic(turn.taskId!, turn.generationAttempt)}
                            >
                              <Icon name="download" size={13} />
                              <span>下载</span>
                            </button>
                          </>
                        ) : null}
                      </div>
                    </div>

                    {diagBundle ? (
                      <div style={{ padding: "10px 18px", borderTop: "1px solid var(--line)" }}>
                        <details className="admin-advanced-details" open>
                          <summary>
                            已拉取脱敏 AI 诊断包（物理请求 {diagBundle.physicalRequests.length} 笔 · 用户库{diagBundle.userDatabaseAvailable ? "已读取" : "不可用"}）
                          </summary>
                          <pre className="admin-code-block">{JSON.stringify(diagBundle, null, 2)}</pre>
                        </details>
                      </div>
                    ) : null}

                    {/* 本轮回答上锚定的划词解释（原生嵌套展示，不再和主对话拆散！） */}
                    {turn.explanations.length > 0 ? (
                      <div className="adm-nested-expls">
                        <div className="adm-nested-expls__title">
                          <Icon name="lightbulb" size={13} />
                          <span>本轮内嵌划词 / 术语解释（{turn.explanations.length}）</span>
                        </div>
                        {turn.explanations.map(renderExplanationCard)}
                      </div>
                    ) : null}
                  </article>
                );
              })}

              {/* 节点级/文档级解释 */}
              {nodeLevelExplanations.length > 0 ? (
                <section className="adm-card" aria-label="节点级划词与文档解释">
                  <div className="adm-card__head">
                    <h3 className="adm-card__title">文档 / 节点级划词解释（{nodeLevelExplanations.length}）</h3>
                  </div>
                  <div className="settings-stack">
                    {nodeLevelExplanations.map(renderExplanationCard)}
                  </div>
                </section>
              ) : null}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
