import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import type { ProjectRecord, ResearchLaterItemView, ResearchSessionRecord } from "@clew/capture-contracts";
import { apiErrorCopy } from "../../api/errors";
import { useServices } from "../../app/services";
import { Skeleton } from "../../components/Skeleton/Skeleton";
import { ConfirmDialog, Icon, IconButton, PageHeader, StatusBadge } from "../../components/ui";
import { backRouteForSelection, selectionExcerpt } from "../selection/selection-highlight";
import { formatSessionTime } from "./format";

type MarksState =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "ready"; items: ResearchLaterItemView[]; sessions: ResearchSessionRecord[]; projects: ProjectRecord[] };

const ALL_PROJECTS = "__all__";
const UNFILED_PROJECT = "unfiled";

export function MarksPage() {
  const { api } = useServices();
  const navigate = useNavigate();
  const [state, setState] = useState<MarksState>({ kind: "loading" });
  const [query, setQuery] = useState("");
  const [projectFilter, setProjectFilter] = useState<string>(ALL_PROJECTS);
  const [noteDrafts, setNoteDrafts] = useState<Record<string, string>>({});
  const [editingId, setEditingId] = useState<string | null>(null);
  const [savedId, setSavedId] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<ResearchLaterItemView | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [actionError, setActionError] = useState("");
  const [reloadNonce, setReloadNonce] = useState(0);
  const noteInputRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    let stale = false;
    Promise.all([
      api.listResearchLaterItems(),
      api.listResearchSessions(),
      api.listProjects(),
    ]).then(([items, sessions, projects]) => {
      if (stale) return;
      setState({ kind: "ready", items, sessions, projects });
      setNoteDrafts(Object.fromEntries(items.map((view) => [view.item.id, view.item.note ?? ""])));
    }, (error) => {
      if (!stale) setState({ kind: "error", message: apiErrorCopy(error).body });
    });
    return () => { stale = true; };
  }, [api, reloadNonce]);

  useEffect(() => {
    if (!editingId) return;
    const el = noteInputRef.current;
    if (!el) return;
    el.focus();
    const len = el.value.length;
    el.setSelectionRange(len, len);
  }, [editingId]);

  useEffect(() => {
    if (!savedId) return;
    const timer = window.setTimeout(() => setSavedId((curr) => (curr === savedId ? null : curr)), 1800);
    return () => window.clearTimeout(timer);
  }, [savedId]);

  const projectOptions = useMemo(() => {
    if (state.kind !== "ready") return [];
    const sessions = new Map(state.sessions.map((session) => [session.id, session]));
    const projects = new Map(state.projects.map((project) => [project.id, project]));
    const counts = new Map<string, { id: string; label: string; count: number }>();

    for (const view of state.items) {
      const session = sessions.get(view.item.sessionId);
      const id = session?.projectId ?? UNFILED_PROJECT;
      const label = session?.projectId ? (projects.get(session.projectId)?.name ?? "未知项目") : "未分类";
      const entry = counts.get(id) ?? { id, label, count: 0 };
      entry.count += 1;
      counts.set(id, entry);
    }

    const ordered: Array<{ id: string; label: string; count: number }> = [
      { id: ALL_PROJECTS, label: "全部", count: state.items.length },
    ];
    for (const project of state.projects) {
      const entry = counts.get(project.id);
      if (entry) {
        ordered.push(entry);
        counts.delete(project.id);
      }
    }
    const unfiled = counts.get(UNFILED_PROJECT);
    counts.delete(UNFILED_PROJECT);
    for (const leftover of counts.values()) ordered.push(leftover);
    if (unfiled) ordered.push(unfiled);
    return ordered;
  }, [state]);

  const { groups, matchedCount, totalCount } = useMemo(() => {
    if (state.kind !== "ready") return { groups: [], matchedCount: 0, totalCount: 0 };
    const normalized = query.trim().toLocaleLowerCase();
    const sessions = new Map(state.sessions.map((session) => [session.id, session]));
    const projects = new Map(state.projects.map((project) => [project.id, project]));

    const filtered = state.items.filter((view) => {
      const session = sessions.get(view.item.sessionId);
      const projectId = session?.projectId ?? UNFILED_PROJECT;
      if (projectFilter !== ALL_PROJECTS && projectId !== projectFilter) return false;
      if (!normalized) return true;
      return [view.selection.text, view.item.note, view.sourceTitle, session?.title]
        .some((value) => value?.toLocaleLowerCase().includes(normalized));
    });

    const grouped = new Map<string, {
      label: string;
      count: number;
      sessions: Map<string, { session: ResearchSessionRecord | undefined; items: ResearchLaterItemView[] }>;
    }>();

    for (const view of filtered) {
      const session = sessions.get(view.item.sessionId);
      const projectId = session?.projectId ?? UNFILED_PROJECT;
      const group = grouped.get(projectId) ?? {
        label: session?.projectId ? (projects.get(session.projectId)?.name ?? "未知项目") : "未分类",
        count: 0,
        sessions: new Map(),
      };
      const sessionGroup = group.sessions.get(view.item.sessionId) ?? { session, items: [] };
      sessionGroup.items.push(view);
      group.count += 1;
      group.sessions.set(view.item.sessionId, sessionGroup);
      grouped.set(projectId, group);
    }

    const orderedGroups: Array<{
      id: string;
      label: string;
      count: number;
      sessions: Array<{ sessionId: string; session: ResearchSessionRecord | undefined; items: ResearchLaterItemView[] }>;
    }> = [];
    const pushGroup = (id: string) => {
      const group = grouped.get(id);
      if (!group) return;
      orderedGroups.push({
        id,
        label: group.label,
        count: group.count,
        sessions: [...group.sessions.entries()].map(([sessionId, value]) => ({ sessionId, ...value })),
      });
      grouped.delete(id);
    };
    for (const project of state.projects) pushGroup(project.id);
    for (const id of [...grouped.keys()]) {
      if (id !== UNFILED_PROJECT) pushGroup(id);
    }
    pushGroup(UNFILED_PROJECT);

    return {
      totalCount: state.items.length,
      matchedCount: filtered.length,
      groups: orderedGroups,
    };
  }, [projectFilter, query, state]);

  async function saveNote(view: ResearchLaterItemView): Promise<void> {
    const note = noteDrafts[view.item.id] ?? "";
    const previous = view.item.note ?? "";
    setEditingId((curr) => (curr === view.item.id ? null : curr));
    if (note.trim() === previous.trim()) return;
    setActionError("");
    try {
      const updated = await api.updateResearchLaterItem(view.item.id, { note });
      setState((current) => (
        current.kind === "ready"
          ? { ...current, items: current.items.map((item) => (item.item.id === view.item.id ? updated : item)) }
          : current
      ));
      setNoteDrafts((current) => ({ ...current, [view.item.id]: updated.item.note ?? "" }));
      setSavedId(view.item.id);
    } catch {
      setActionError("笔记没有保存，请重试。");
    }
  }

  function startEditing(view: ResearchLaterItemView) {
    setNoteDrafts((current) => ({
      ...current,
      [view.item.id]: current[view.item.id] ?? view.item.note ?? "",
    }));
    setEditingId(view.item.id);
  }

  function cancelEditing(view: ResearchLaterItemView) {
    setNoteDrafts((current) => ({ ...current, [view.item.id]: view.item.note ?? "" }));
    setEditingId((curr) => (curr === view.item.id ? null : curr));
  }

  async function confirmDelete(): Promise<void> {
    if (!pendingDelete) return;
    setDeleteBusy(true);
    setActionError("");
    try {
      await api.deleteResearchLaterItem(pendingDelete.item.id);
      const removedId = pendingDelete.item.id;
      setState((current) => (
        current.kind === "ready"
          ? { ...current, items: current.items.filter((item) => item.item.id !== removedId) }
          : current
      ));
      setPendingDelete(null);
    } catch {
      setActionError("标记没有删除，请刷新后重试。");
      setPendingDelete(null);
    } finally {
      setDeleteBusy(false);
    }
  }

  const hasActiveFilter = query.trim().length > 0 || projectFilter !== ALL_PROJECTS;

  return (
    <div className="marks-viewport">
      <section className="marks-page" aria-labelledby="marks-page-title">
        <PageHeader
          eyebrow="资料整理"
          title="标记与笔记"
          titleId="marks-page-title"
          lead="跨会话整理已保存的阅读摘录与笔记，点击摘录可回到原文位置。"
          actions={(
            <div className="marks-toolbar">
              <label className="marks-search">
                <span className="sr-only">搜索标记</span>
                <Icon name="search" size={14} className="marks-search__icon" />
                <input
                  className="marks-search__input"
                  type="search"
                  value={query}
                  placeholder="搜索原文、笔记或会话"
                  onChange={(event) => setQuery(event.target.value)}
                />
                {query ? (
                  <IconButton
                    icon="close"
                    aria-label="清空搜索"
                    size="sm"
                    className="marks-search__clear"
                    onClick={() => setQuery("")}
                  />
                ) : null}
              </label>
              {state.kind === "ready" && totalCount > 0 ? (
                <span className="marks-count-pill" aria-live="polite">
                  {hasActiveFilter ? `匹配 ${matchedCount} / ${totalCount} 条` : `共 ${totalCount} 条`}
                </span>
              ) : null}
            </div>
          )}
        />

        {state.kind === "ready" && totalCount > 0 ? (
          <div className="marks-filters" role="group" aria-label="按项目筛选标记">
            {projectOptions.map((option) => {
              const active = projectFilter === option.id;
              return (
                <button
                  key={option.id}
                  type="button"
                  aria-pressed={active}
                  className={`marks-filter-pill${active ? " is-active" : ""}`}
                  onClick={() => setProjectFilter(option.id)}
                >
                  <span>{option.label}</span>
                  <span className="marks-filter-pill__count">{option.count}</span>
                </button>
              );
            })}
          </div>
        ) : null}

        {actionError ? <p role="alert" className="marks-error-banner">{actionError}</p> : null}

        {state.kind === "loading" ? (
          <div className="marks-skeleton" aria-label="正在读取标记">
            <Skeleton variant="title" width="12rem" />
            <Skeleton variant="block" />
          </div>
        ) : null}

        {state.kind === "error" ? (
          <div className="marks-state is-error" role="alert">
            <span className="marks-state__icon" aria-hidden="true">
              <Icon name="alert" size={18} />
            </span>
            <h2>暂时无法读取标记与笔记</h2>
            <p>{state.message}</p>
            <div className="marks-state__actions">
              <button
                type="button"
                className="clew-ui-btn clew-ui-btn--secondary"
                onClick={() => setReloadNonce((value) => value + 1)}
              >
                重试
              </button>
            </div>
          </div>
        ) : null}

        {state.kind === "ready" && groups.length === 0 ? (
          <div className="marks-state" role="status">
            <span className="marks-state__icon" aria-hidden="true">
              <Icon name={hasActiveFilter ? "search" : "bookmark"} size={18} />
            </span>
            <h2>{hasActiveFilter ? "没有匹配的标记" : "还没有标记"}</h2>
            <p>
              {hasActiveFilter
                ? "尝试更换关键词或切换回全部项目。"
                : "在聊天回答或导入材料中选中文字，然后选择“标记”。"}
            </p>
            {hasActiveFilter ? (
              <div className="marks-state__actions">
                <button
                  type="button"
                  className="clew-ui-btn clew-ui-btn--secondary"
                  onClick={() => {
                    setQuery("");
                    setProjectFilter(ALL_PROJECTS);
                  }}
                >
                  清除筛选
                </button>
              </div>
            ) : null}
          </div>
        ) : null}

        {groups.length > 0 ? (
          <div className="marks-groups">
            {groups.map((project) => (
              <section key={project.id} className="marks-page__project">
                <div className="marks-project__head">
                  <h2>{project.label}</h2>
                  <span className="marks-project__count">{project.count} 条摘录</span>
                </div>
                {project.sessions.map((group) => (
                  <section key={group.sessionId} className="marks-page__session">
                    <div className="marks-session__head">
                      <h3>
                        <span>{group.session?.title ?? "未知会话"}</span>
                        {group.session?.status === "archived" ? (
                          <StatusBadge tone="muted">已归档</StatusBadge>
                        ) : null}
                      </h3>
                      <span className="marks-session__count">{group.items.length} 条</span>
                    </div>
                    <ul className="marks-page__list">
                      {group.items.map((view) => {
                        const isEditing = editingId === view.item.id;
                        const savedNote = (view.item.note ?? "").trim();
                        const timeLabel = formatSessionTime(view.item.updatedAt || view.item.createdAt);
                        const backHref = backRouteForSelection(
                          view.selection,
                          undefined,
                          group.session?.documentId ? { documentId: group.session.documentId } : undefined,
                        );
                        return (
                          <li key={view.item.id} className="mark-card">
                            <div className="mark-card__top">
                              <button
                                type="button"
                                className="mark-card__open"
                                onClick={() => navigate(backHref)}
                              >
                                <span className="mark-card__excerpt">{selectionExcerpt(view.selection.text, 160)}</span>
                                <span className="mark-card__meta">
                                  <span>来源：{view.sourceTitle}</span>
                                  {timeLabel ? (
                                    <>
                                      <span className="mark-card__meta-dot" aria-hidden="true">·</span>
                                      <span>{timeLabel}</span>
                                    </>
                                  ) : null}
                                </span>
                              </button>
                              <div className="mark-card__actions">
                                <IconButton
                                  icon="external-link"
                                  aria-label="回到原文"
                                  size="sm"
                                  onClick={() => navigate(backHref)}
                                />
                                <IconButton
                                  icon="trash"
                                  aria-label="删除"
                                  variant="danger"
                                  size="sm"
                                  onClick={() => setPendingDelete(view)}
                                />
                              </div>
                            </div>

                            <div className="mark-card__note-area">
                              {isEditing ? (
                                <div className="mark-card__note-editor">
                                  <textarea
                                    ref={noteInputRef}
                                    className="mark-card__note-textarea"
                                    aria-label="笔记"
                                    rows={2}
                                    value={noteDrafts[view.item.id] ?? ""}
                                    placeholder="写下你的批注或想法…"
                                    onChange={(event) => setNoteDrafts((current) => ({
                                      ...current,
                                      [view.item.id]: event.target.value,
                                    }))}
                                    onBlur={() => void saveNote(view)}
                                    onKeyDown={(event) => {
                                      if (event.key === "Escape") {
                                        event.preventDefault();
                                        cancelEditing(view);
                                      } else if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
                                        event.preventDefault();
                                        void saveNote(view);
                                      }
                                    }}
                                  />
                                  <div className="mark-card__note-editor-foot">
                                    <span className="mark-card__note-hint">失焦或 Ctrl+Enter 保存，Esc 取消</span>
                                    <button
                                      type="button"
                                      className="clew-ui-btn clew-ui-btn--ghost"
                                      onMouseDown={(event) => event.preventDefault()}
                                      onClick={() => void saveNote(view)}
                                    >
                                      完成
                                    </button>
                                  </div>
                                </div>
                              ) : savedNote ? (
                                <button
                                  type="button"
                                  className="mark-card__note-display"
                                  aria-label="编辑笔记"
                                  onClick={() => startEditing(view)}
                                >
                                  <span className="mark-card__note-content">
                                    <span className="mark-card__note-label">笔记</span>
                                    <span className="mark-card__note-text">{view.item.note}</span>
                                  </span>
                                  <Icon name="edit" size={14} className="mark-card__note-edit-hint" />
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  className="mark-card__add-note"
                                  onClick={() => startEditing(view)}
                                >
                                  <Icon name="edit" size={13} />
                                  <span>添加笔记</span>
                                </button>
                              )}
                              {savedId === view.item.id && !isEditing ? (
                                <span className="mark-card__saved-hint" role="status">已保存</span>
                              ) : null}
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  </section>
                ))}
              </section>
            ))}
          </div>
        ) : null}

        <ConfirmDialog
          open={pendingDelete !== null}
          tone="danger"
          title="删除这条标记？"
          description="删除后将移除这条阅读摘录和对应的笔记，不会影响原会话或文档内容。"
          confirmLabel="确认删除"
          busy={deleteBusy}
          onConfirm={() => void confirmDelete()}
          onCancel={() => setPendingDelete(null)}
        />
      </section>
    </div>
  );
}
