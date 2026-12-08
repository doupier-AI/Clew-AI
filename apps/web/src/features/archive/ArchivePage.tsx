import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import type { ProjectRecord, ResearchSessionRecord } from "@clew/capture-contracts";
import { useServices } from "../../app/services";
import { sessionEntryPath } from "../../app/paths";
import { apiErrorCopy } from "../../api/errors";
import { formatSessionTime } from "../research-session/format";
import { notifySessionsChanged, SESSIONS_CHANGED_EVENT } from "../navigation/session-events";
import { BatchSelection } from "../../components/BatchSelection/BatchSelection";
import { Icon, IconButton, PageHeader, SegmentedControl, StatusBadge } from "../../components/ui";

type ListState =
  | { kind: "loading" }
  | { kind: "error" }
  | { kind: "ready"; sessions: ResearchSessionRecord[]; projects: ProjectRecord[] };

const VIEW_TABS = [
  { value: "archive", label: "已归档" },
  { value: "trash", label: "回收站" },
] as const;

/**
 * 已归档页：独立拉取归档会话与项目并按项目分组为编辑账本行，
 * 不再透传侧栏 SessionListPanel，与回收站共享页头与批量胶囊栏。
 */
export function ArchivePage() {
  const { api } = useServices();
  const navigate = useNavigate();
  const [state, setState] = useState<ListState>({ kind: "loading" });
  const [query, setQuery] = useState("");
  const [reloadNonce, setReloadNonce] = useState(0);
  const [selectionMode, setSelectionMode] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [batchBusy, setBatchBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ message: string; error: boolean } | null>(null);

  useEffect(() => {
    let stale = false;
    Promise.all([api.listResearchSessions({ status: "archived" }), api.listProjects()]).then(
      ([sessions, projects]) => {
        if (!stale) setState({ kind: "ready", sessions, projects });
      },
      () => {
        if (!stale) setState({ kind: "error" });
      },
    );
    return () => {
      stale = true;
    };
  }, [api, reloadNonce]);

  useEffect(() => {
    const refresh = () => setReloadNonce((nonce) => nonce + 1);
    window.addEventListener(SESSIONS_CHANGED_EVENT, refresh);
    return () => window.removeEventListener(SESSIONS_CHANGED_EVENT, refresh);
  }, []);

  const filteredSessions = useMemo(() => {
    if (state.kind !== "ready") return [];
    const normalized = query.trim().toLocaleLowerCase();
    if (!normalized) return state.sessions;
    return state.sessions.filter((session) => session.title.toLocaleLowerCase().includes(normalized));
  }, [query, state]);

  const groups = useMemo(() => {
    if (state.kind !== "ready") return [];
    const projectMap = new Map(state.projects.map((project) => [project.id, project]));
    const bucket = new Map<string, { id: string; name: string; sessions: ResearchSessionRecord[] }>();
    for (const session of filteredSessions) {
      const key = session.projectId && projectMap.has(session.projectId) ? session.projectId : "__unfiled__";
      const name = key === "__unfiled__" ? "未分类" : (projectMap.get(key)?.name ?? "未分类");
      const entry = bucket.get(key) ?? { id: key, name, sessions: [] };
      entry.sessions.push(session);
      bucket.set(key, entry);
    }
    const ordered: Array<{ id: string; name: string; sessions: ResearchSessionRecord[] }> = [];
    for (const project of state.projects) {
      const entry = bucket.get(project.id);
      if (entry) ordered.push(entry);
    }
    const unfiled = bucket.get("__unfiled__");
    if (unfiled) ordered.push(unfiled);
    return ordered;
  }, [filteredSessions, state]);

  const exitSelection = () => {
    setSelectionMode(false);
    setSelected(new Set());
  };

  const toggleSelect = (sessionId: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(sessionId)) next.delete(sessionId);
      else next.add(sessionId);
      return next;
    });
  };

  const toggleSelectAll = () => {
    setSelected((prev) => (
      prev.size === filteredSessions.length
        ? new Set()
        : new Set(filteredSessions.map((item) => item.id))
    ));
  };

  const handleUnarchive = async (session: ResearchSessionRecord) => {
    try {
      await api.updateResearchSession(session.id, { status: "active" });
      setFeedback({ message: `已取消归档「${session.title}」，可在活跃会话列表中继续聊天。`, error: false });
      setReloadNonce((nonce) => nonce + 1);
      notifySessionsChanged({ sessionIds: [session.id], kind: "unarchived" });
    } catch (error) {
      setFeedback({ message: apiErrorCopy(error).body, error: true });
    }
  };

  const handleMoveToTrash = async (session: ResearchSessionRecord) => {
    try {
      await api.trashResearchSession(session.id);
      setFeedback({ message: `已将「${session.title}」移入回收站，可在 30 天内恢复。`, error: false });
      setReloadNonce((nonce) => nonce + 1);
      notifySessionsChanged({ sessionIds: [session.id], kind: "trashed" });
    } catch (error) {
      setFeedback({ message: apiErrorCopy(error).body, error: true });
    }
  };

  const handleBatchUnarchive = async () => {
    if (batchBusy || selected.size === 0) return;
    setBatchBusy(true);
    await finishBatch(
      Array.from(selected).map(async (id) => {
        await api.updateResearchSession(id, { status: "active" });
        return id;
      }),
      "unarchived",
    );
  };

  const handleBatchTrash = async () => {
    if (batchBusy || selected.size === 0) return;
    setBatchBusy(true);
    await finishBatch(
      Array.from(selected).map(async (id) => {
        await api.trashResearchSession(id);
        return id;
      }),
      "trashed",
    );
  };

  async function finishBatch(operations: Array<Promise<string>>, kind: "unarchived" | "trashed"): Promise<void> {
    const ids = Array.from(selected);
    const results = await Promise.allSettled(operations);
    const failed = ids.filter((_, index) => results[index]?.status === "rejected");
    const succeeded = ids.length - failed.length;
    setFeedback({
      message: failed.length
        ? `批量操作完成：成功 ${succeeded} 项，失败 ${failed.length} 项。已保留失败项，可重试。`
        : `批量操作完成：成功 ${succeeded} 项，失败 0 项。`,
      error: failed.length > 0,
    });
    setSelected(new Set(failed));
    if (failed.length === 0) setSelectionMode(false);
    setBatchBusy(false);
    setReloadNonce((nonce) => nonce + 1);
    notifySessionsChanged({ sessionIds: ids.filter((id) => !failed.includes(id)), kind });
  }

  return (
    <div className="ledger-viewport">
      <div className="ledger-page archive-page">
        <PageHeader
          eyebrow="不再出现在活跃会话列表"
          title="已归档"
          lead="归档会话仍可查看正文和来源；取消归档后可继续聊天。"
          tabs={(
            <SegmentedControl
              value="archive"
              options={VIEW_TABS}
              ariaLabel="归档与回收站视图切换"
              onChange={(next) => {
                if (next === "trash") navigate("/trash");
              }}
            />
          )}
          actions={(
            <>
              <label className="ledger-search">
                <span className="sr-only">搜索已归档会话标题</span>
                <Icon name="search" size={14} className="ledger-search__icon" />
                <input
                  className="ledger-search__input"
                  type="search"
                  value={query}
                  aria-label="搜索已归档会话标题"
                  placeholder="搜索标题"
                  onChange={(event) => setQuery(event.target.value)}
                />
                {query ? (
                  <IconButton
                    icon="close"
                    aria-label="清空搜索"
                    size="sm"
                    className="ledger-search__clear"
                    onClick={() => setQuery("")}
                  />
                ) : null}
              </label>
              {state.kind === "ready" && filteredSessions.length > 0 ? (
                <button
                  type="button"
                  className={`clew-ui-btn clew-ui-btn--secondary ledger-select-btn${selectionMode ? " is-active" : ""}`}
                  aria-pressed={selectionMode}
                  onClick={() => {
                    if (selectionMode) exitSelection();
                    else setSelectionMode(true);
                  }}
                >
                  <Icon name="check" size={14} />
                  <span>选择</span>
                </button>
              ) : null}
            </>
          )}
        />

        {feedback ? (
          <p className={`ledger-feedback${feedback.error ? " is-error" : ""}`} role={feedback.error ? "alert" : "status"}>
            {feedback.message}
          </p>
        ) : null}

        {state.kind === "loading" ? (
          <div className="ledger-state" role="status" aria-live="polite">
            <p>正在读取已归档会话…</p>
          </div>
        ) : null}

        {state.kind === "error" ? (
          <div className="ledger-state is-error" role="alert">
            <span className="ledger-state__icon" aria-hidden="true">
              <Icon name="alert" size={18} />
            </span>
            <h3>暂时无法读取已归档会话。</h3>
            <p>请稍后重试，不会影响你已保存的研究会话。</p>
            <div className="ledger-state__actions">
              <button
                type="button"
                className="clew-ui-btn clew-ui-btn--secondary"
                onClick={() => setReloadNonce((nonce) => nonce + 1)}
              >
                重新读取
              </button>
            </div>
          </div>
        ) : null}

        {state.kind === "ready" && state.sessions.length === 0 ? (
          <div className="ledger-state" role="status">
            <span className="ledger-state__icon" aria-hidden="true">
              <Icon name="archive" size={18} />
            </span>
            <h3>还没有已归档会话</h3>
            <p>暂时不再推进的研究可以先归档收起，需要回看正文或来源时随时在这里打开。</p>
          </div>
        ) : null}

        {state.kind === "ready" && state.sessions.length > 0 && filteredSessions.length === 0 ? (
          <div className="ledger-state" role="status">
            <span className="ledger-state__icon" aria-hidden="true">
              <Icon name="search" size={18} />
            </span>
            <h3>没有匹配的已归档会话</h3>
            <p>换个关键词试试，或清空搜索条件查看全部已归档记录。</p>
            <div className="ledger-state__actions">
              <button type="button" className="clew-ui-btn clew-ui-btn--secondary" onClick={() => setQuery("")}>
                清空搜索
              </button>
            </div>
          </div>
        ) : null}

        {state.kind === "ready" && groups.length > 0 ? (
          <>
            <div className="ledger-sections">
              {groups.map((group) => (
                <section key={group.id} className="ledger-section" aria-label={group.name}>
                  <div className="ledger-section__head">
                    <h2 className="ledger-section__title">{group.name}</h2>
                    <span className="ledger-section__count">{group.sessions.length} 项</span>
                  </div>
                  <div className="ledger-card">
                    <ul className={`ledger-list${selectionMode ? " is-selecting" : ""}`}>
                      {group.sessions.map((session) => {
                        const isSelected = selected.has(session.id);
                        return (
                          <li key={session.id} className={isSelected ? "is-selected" : undefined}>
                            <BatchSelection.Row>
                              {selectionMode ? (
                                <BatchSelection.Control
                                  label={`选择${session.title}`}
                                  selected={isSelected}
                                  onToggle={() => toggleSelect(session.id)}
                                />
                              ) : null}
                              <BatchSelection.Content>
                                <div className="ledger-row">
                                  <div className="ledger-row__main">
                                    <div className="ledger-row__title-line">
                                      <Link to={sessionEntryPath(session)} className="ledger-row__title ledger-row__link">
                                        {session.title}
                                      </Link>
                                      <StatusBadge tone="muted">已归档</StatusBadge>
                                    </div>
                                    <div className="ledger-row__meta">
                                      <span>项目：{group.name}</span>
                                      <span className="ledger-row__dot" aria-hidden="true">·</span>
                                      <span>更新于 {formatSessionTime(session.updatedAt)}</span>
                                    </div>
                                  </div>
                                  {!selectionMode ? (
                                    <div className="ledger-row__actions">
                                      <button
                                        type="button"
                                        className="clew-ui-btn clew-ui-btn--secondary"
                                        onClick={() => void handleUnarchive(session)}
                                      >
                                        <Icon name="restore" size={14} />
                                        <span>取消归档</span>
                                      </button>
                                      <button
                                        type="button"
                                        className="clew-ui-btn clew-ui-btn--danger-outline"
                                        onClick={() => void handleMoveToTrash(session)}
                                      >
                                        <Icon name="trash" size={14} />
                                        <span>移入回收站</span>
                                      </button>
                                    </div>
                                  ) : null}
                                </div>
                              </BatchSelection.Content>
                            </BatchSelection.Row>
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                </section>
              ))}
            </div>

            {selectionMode ? (
              <BatchSelection.Bar count={selected.size} className="ledger-batch-bar">
                <BatchSelection.Actions>
                  <BatchSelection.SelectAll
                    selected={selected.size === filteredSessions.length}
                    disabled={batchBusy || filteredSessions.length === 0}
                    onToggle={toggleSelectAll}
                  />
                  <button
                    type="button"
                    className="clew-ui-btn clew-ui-btn--secondary"
                    disabled={batchBusy || selected.size === 0}
                    onClick={() => void handleBatchUnarchive()}
                  >
                    <Icon name="restore" size={14} />
                    <span>取消归档</span>
                  </button>
                  <button
                    type="button"
                    className="clew-ui-btn clew-ui-btn--danger-outline"
                    disabled={batchBusy || selected.size === 0}
                    onClick={() => void handleBatchTrash()}
                  >
                    <Icon name="trash" size={14} />
                    <span>移入回收站</span>
                  </button>
                  <button
                    type="button"
                    className="clew-ui-btn clew-ui-btn--ghost"
                    disabled={batchBusy}
                    onClick={exitSelection}
                  >
                    取消
                  </button>
                </BatchSelection.Actions>
              </BatchSelection.Bar>
            ) : null}
          </>
        ) : null}
      </div>
    </div>
  );
}
