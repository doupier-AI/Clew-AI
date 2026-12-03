import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import type { ProjectRecord, ResearchSessionRecord } from "@clew/capture-contracts";
import { useServices } from "../../app/services";
import { formatSessionTime } from "../research-session/format";
import { notifySessionsChanged, SESSIONS_CHANGED_EVENT } from "../navigation/session-events";
import { apiErrorCopy } from "../../api/errors";
import { BatchSelection } from "../../components/BatchSelection/BatchSelection";
import { ConfirmDialog, Icon, PageHeader, SegmentedControl } from "../../components/ui";

type ListState =
  | { kind: "loading" }
  | { kind: "error" }
  | { kind: "ready"; sessions: ResearchSessionRecord[]; projects: ProjectRecord[] };

type PendingDelete =
  | { kind: "single"; session: ResearchSessionRecord }
  | { kind: "batch"; count: number };

const VIEW_TABS = [
  { value: "archive", label: "已归档" },
  { value: "trash", label: "回收站" },
] as const;

/**
 * 回收站页：软删除的会话保留 30 天，可恢复或彻底删除。
 * 与已归档页共用 Post 编辑账本行与页头分段切页；危险确认统一走 ConfirmDialog。
 */
export function TrashPage() {
  const { api } = useServices();
  const navigate = useNavigate();
  const [state, setState] = useState<ListState>({ kind: "loading" });
  const [reloadNonce, setReloadNonce] = useState(0);
  const [selectionMode, setSelectionMode] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [batchBusy, setBatchBusy] = useState(false);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<PendingDelete | null>(null);
  const [feedback, setFeedback] = useState<{ message: string; error: boolean } | null>(null);

  useEffect(() => {
    let stale = false;
    Promise.all([api.listResearchSessions({ trash: true }), api.listProjects()]).then(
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

  const handleRestore = async (sessionId: string) => {
    try {
      await api.restoreResearchSession(sessionId);
      setFeedback({ message: "会话已恢复。", error: false });
      setReloadNonce((nonce) => nonce + 1);
      notifySessionsChanged({ sessionIds: [sessionId], kind: "restored" });
    } catch (error) {
      setFeedback({ message: apiErrorCopy(error).body, error: true });
    }
  };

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
    if (state.kind !== "ready") return;
    setSelected((prev) => (prev.size === state.sessions.length ? new Set() : new Set(state.sessions.map((item) => item.id))));
  };

  const handleBatchRestore = async () => {
    if (batchBusy || selected.size === 0) return;
    setBatchBusy(true);
    await finishBatch(Array.from(selected).map(async (id) => { await api.restoreResearchSession(id); return id; }), "restored");
  };

  const confirmPermanentDelete = async () => {
    if (!pendingDelete) return;
    if (pendingDelete.kind === "single") {
      setDeleteBusy(true);
      try {
        await api.permanentDeleteResearchSession(pendingDelete.session.id);
        setFeedback({ message: "会话已彻底删除。", error: false });
        setPendingDelete(null);
        setReloadNonce((nonce) => nonce + 1);
        notifySessionsChanged({ sessionIds: [pendingDelete.session.id], kind: "deleted" });
      } catch (error) {
        setFeedback({ message: apiErrorCopy(error).body, error: true });
        setPendingDelete(null);
      } finally {
        setDeleteBusy(false);
      }
      return;
    }

    if (batchBusy || selected.size === 0) {
      setPendingDelete(null);
      return;
    }
    setBatchBusy(true);
    setPendingDelete(null);
    await finishBatch(Array.from(selected).map(async (id) => { await api.permanentDeleteResearchSession(id); return id; }), "deleted");
  };

  async function finishBatch(operations: Array<Promise<string>>, kind: "restored" | "deleted"): Promise<void> {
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
      <div className="ledger-page trash-page">
        <PageHeader
          eyebrow="已删除的会话在这里保留 30 天"
          title="回收站"
          lead="恢复会保留标题、收藏、项目和归档状态；原项目已删除时回到未分类。"
          tabs={(
            <SegmentedControl
              value="trash"
              options={VIEW_TABS}
              ariaLabel="归档与回收站视图切换"
              onChange={(next) => {
                if (next === "archive") navigate("/archive");
              }}
            />
          )}
          actions={(
            <>
              <button
                type="button"
                className="clew-ui-btn clew-ui-btn--secondary"
                onClick={() => setReloadNonce((nonce) => nonce + 1)}
              >
                <Icon name="refresh" size={14} />
                <span>刷新</span>
              </button>
              {state.kind === "ready" && state.sessions.length > 0 ? (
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
            <p>正在读取回收站…</p>
          </div>
        ) : null}

        {state.kind === "error" ? (
          <div className="ledger-state is-error" role="alert">
            <span className="ledger-state__icon" aria-hidden="true">
              <Icon name="alert" size={18} />
            </span>
            <h3>暂时无法读取回收站。</h3>
            <p>请稍后重试，不会影响回收站中已保留的会话。</p>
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
              <Icon name="trash" size={18} />
            </span>
            <h3>回收站是空的</h3>
            <p>删除的会话会出现在这里；30 天到期后自动永久清理。</p>
          </div>
        ) : null}

        {state.kind === "ready" && state.sessions.length > 0 ? (
          <>
            <div className="ledger-card">
              <ul className={`ledger-list trash-page__list${selectionMode ? " is-selecting" : ""}`}>
                {state.sessions.map((session) => {
                  const isSelected = selected.has(session.id);
                  const projectName = state.projects.find((project) => project.id === session.projectId)?.name ?? "未分类";
                  const deletedTime = formatSessionTime(session.trashedAt ?? session.updatedAt);
                  const cleanupTime = formatCleanupDate(session.trashedAt ?? session.updatedAt);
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
                          <div className="ledger-row trash-page__item">
                            <div className="ledger-row__main trash-page__item-main">
                              <div className="ledger-row__title-line">
                                <strong className="ledger-row__title trash-page__item-title">{session.title}</strong>
                              </div>
                              <div className="ledger-row__meta">
                                <span className="trash-page__item-time">原项目：{projectName}</span>
                                <span className="ledger-row__dot" aria-hidden="true">·</span>
                                <span className="trash-page__item-time">删除于 {deletedTime}</span>
                                <span className="ledger-row__dot" aria-hidden="true">·</span>
                                <span className="trash-page__item-time">预计永久清理：{cleanupTime}</span>
                              </div>
                            </div>
                            {!selectionMode ? (
                              <div className="ledger-row__actions trash-page__item-actions">
                                <button
                                  type="button"
                                  className="clew-ui-btn clew-ui-btn--secondary"
                                  onClick={() => void handleRestore(session.id)}
                                >
                                  <Icon name="restore" size={14} />
                                  <span>恢复</span>
                                </button>
                                <button
                                  type="button"
                                  className="clew-ui-btn clew-ui-btn--danger-outline"
                                  onClick={() => setPendingDelete({ kind: "single", session })}
                                >
                                  <Icon name="trash" size={14} />
                                  <span>彻底删除</span>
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

            {selectionMode ? (
              <BatchSelection.Bar count={selected.size} className="ledger-batch-bar trash-page__batch">
                <BatchSelection.Actions>
                  <BatchSelection.SelectAll
                    selected={selected.size === state.sessions.length}
                    disabled={batchBusy || state.sessions.length === 0}
                    onToggle={toggleSelectAll}
                  />
                  <button
                    type="button"
                    className="clew-ui-btn clew-ui-btn--secondary"
                    disabled={batchBusy || selected.size === 0}
                    onClick={() => void handleBatchRestore()}
                  >
                    <Icon name="restore" size={14} />
                    <span>恢复</span>
                  </button>
                  <button
                    type="button"
                    className="clew-ui-btn clew-ui-btn--danger-outline"
                    disabled={batchBusy || selected.size === 0}
                    onClick={() => setPendingDelete({ kind: "batch", count: selected.size })}
                  >
                    <Icon name="trash" size={14} />
                    <span>彻底删除</span>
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

        <ConfirmDialog
          open={pendingDelete !== null}
          tone="danger"
          title={
            pendingDelete?.kind === "batch"
              ? `彻底删除选中的 ${pendingDelete.count} 个会话？`
              : "彻底删除会话？"
          }
          description={
            pendingDelete?.kind === "batch"
              ? `彻底删除选中的 ${pendingDelete.count} 个会话后，其中的全部研究与来源记录将被永久清除，无法恢复。`
              : pendingDelete
                ? `彻底删除「${pendingDelete.session.title}」后，其中的全部研究与来源记录将被永久清除，无法恢复。`
                : ""
          }
          confirmLabel="确认彻底删除"
          busy={deleteBusy || batchBusy}
          onConfirm={() => void confirmPermanentDelete()}
          onCancel={() => setPendingDelete(null)}
        />
      </div>
    </div>
  );
}

function formatCleanupDate(trashedAt: string): string {
  const date = new Date(trashedAt);
  date.setUTCDate(date.getUTCDate() + 30);
  return formatSessionTime(date.toISOString());
}
