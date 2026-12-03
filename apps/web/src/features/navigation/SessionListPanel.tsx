import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import type { ProjectRecord, ResearchSessionRecord } from "@clew/capture-contracts";
import { sessionEntryPath } from "../../app/paths";
import { isRadialTransitionActive, onRadialTransitionIdle } from "../../app/radial-view-transition";
import { useServices } from "../../app/services";
import { Skeleton } from "../../components/Skeleton/Skeleton";
import { Button, ConfirmDialog, Icon, Input } from "../../components/ui";
import { BatchSelection } from "../../components/BatchSelection/BatchSelection";
import { SESSION_READY_EVENT } from "../auth/session-event";
import { WEBSITE_DRAFTS_CLEARED_EVENT } from "../auth/website-session";
import { prefetchDocumentView } from "../documents/document-view-cache";
import { formatRelativeTime } from "../research-session/format";
import {
  cancelPrefetch,
  prefetchNodeView,
  prefetchSessionNodeTree,
  registerNodeSessionMapping,
} from "../research-session/node-view-cache";
import { notifySessionsChanged, SESSIONS_CHANGED_EVENT } from "./session-events";
import { computeAnchoredOverlayPosition } from "../../utils/anchored-overlay-position";
import { apiErrorCopy } from "../../api/errors";

type ListState =
  | { kind: "loading" }
  | { kind: "error" }
  | { kind: "ready"; projects: ProjectRecord[]; sessions: ResearchSessionRecord[] };

type SessionListCacheEntry = { projects: ProjectRecord[]; sessions: ResearchSessionRecord[] };
let sessionListCache = new WeakMap<object, Map<"active" | "archived", SessionListCacheEntry>>();

function clearSessionListCache(): void {
  sessionListCache = new WeakMap<object, Map<"active" | "archived", SessionListCacheEntry>>();
}

if (typeof window !== "undefined") {
  window.addEventListener(WEBSITE_DRAFTS_CLEARED_EVENT, clearSessionListCache);
}

function readSessionListCache(api: object, status: "active" | "archived"): SessionListCacheEntry | undefined {
  return sessionListCache.get(api)?.get(status);
}

function writeSessionListCache(api: object, status: "active" | "archived", entry: SessionListCacheEntry): void {
  let map = sessionListCache.get(api);
  if (!map) {
    map = new Map();
    sessionListCache.set(api, map);
  }
  map.set(status, entry);
  for (const session of entry.sessions) {
    registerNodeSessionMapping(api, session.id, {
      sessionId: session.id,
      ...(session.documentId ? { documentId: session.documentId } : {}),
    });
  }
}

/** 抽屉内的最近研究会话：项目 → 会话分组树，未分类兜底；变更操作后广播刷新。
 *  顶部工具栏提供「＋ 新建项目」与「选择」批量模式；选择模式下行首出现勾选框、
 *  组头可选整组，底部批量栏支持移动到 / 删除（软删进回收站）。
 *  searchQuery 非空时按标题过滤（不区分大小写），命中的会话保留其所在分组；
 *  ⋯ 菜单用 fixed + 触发按钮锚点坐标定位，脱离滚动容器不漂移不被裁剪。 */
export function SessionListPanel({
  searchQuery = "",
  onNavigate,
  status = "active",
}: {
  searchQuery?: string;
  onNavigate?: () => void;
  status?: "active" | "archived";
}) {
  const { api } = useServices();
  const location = useLocation();
  const [state, setState] = useState<ListState>(() => {
    const cached = readSessionListCache(api, status);
    return cached ? { kind: "ready", ...cached } : { kind: "loading" };
  });
  const [reloadNonce, setReloadNonce] = useState(0);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>(() => {
    try {
      return JSON.parse(localStorage.getItem("clew:session-collapsed") ?? "{}") as Record<string, boolean>;
    } catch {
      return {};
    }
  });
  // ⋯ 菜单：menuFor 标记目标 id；anchor 为触发按钮的视口坐标，菜单 position:fixed 按此定位（不随滚动容器漂移/裁剪）。
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const [menuAnchor, setMenuAnchor] = useState<{ top: number; left: number } | null>(null);
  // 触发按钮与菜单节点引用：滚动期间按按钮实时位置重锚（见下方 scroll effect）。
  const menuTriggerRef = useRef<HTMLElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [creatingProject, setCreatingProject] = useState(false);
  const [submittingProject, setSubmittingProject] = useState(false);
  const [newProjectName, setNewProjectName] = useState("");
  const newProjectButtonRef = useRef<HTMLButtonElement | null>(null);
  const createProjectFormRef = useRef<HTMLDivElement | null>(null);
  const renameFormRef = useRef<HTMLDivElement | null>(null);
  // 批量选择模式
  const [selectionMode, setSelectionMode] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [batchMoveMenu, setBatchMoveMenu] = useState(false);
  const [batchBusy, setBatchBusy] = useState(false);
  const [pendingConfirm, setPendingConfirm] = useState<
    | { kind: "trash-session"; sessionId: string }
    | { kind: "delete-project"; projectId: string }
    | { kind: "batch-trash"; count: number }
    | null
  >(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ message: string; error: boolean } | null>(null);
  const archiveMode = status === "archived";
  const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const hoverSessionIdRef = useRef<string | undefined>(undefined);

  const clearHoverPrefetchTimer = useCallback(() => {
    if (hoverTimerRef.current !== undefined) {
      clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = undefined;
    }
  }, []);

  useEffect(() => clearHoverPrefetchTimer, [clearHoverPrefetchTimer]);

  const scheduleHoverPrefetch = useCallback(
    (session: ResearchSessionRecord) => {
      clearHoverPrefetchTimer();
      if (hoverSessionIdRef.current && hoverSessionIdRef.current !== session.id) {
        cancelPrefetch(api, hoverSessionIdRef.current);
      }
      hoverSessionIdRef.current = session.id;
      hoverTimerRef.current = setTimeout(() => {
        hoverTimerRef.current = undefined;
        void prefetchNodeView(api, session.id, { priority: "high" });
        if (session.documentId) void prefetchDocumentView(api, session.documentId);
      }, 120);
    },
    [api, clearHoverPrefetchTimer],
  );

  const cancelHoverPrefetch = useCallback(
    (sessionId: string) => {
      clearHoverPrefetchTimer();
      if (hoverSessionIdRef.current === sessionId) {
        hoverSessionIdRef.current = undefined;
      }
      cancelPrefetch(api, sessionId);
    },
    [api, clearHoverPrefetchTimer],
  );

  const triggerImmediatePrefetch = useCallback(
    (session: ResearchSessionRecord) => {
      clearHoverPrefetchTimer();
      if (hoverSessionIdRef.current && hoverSessionIdRef.current !== session.id) {
        cancelPrefetch(api, hoverSessionIdRef.current);
      }
      hoverSessionIdRef.current = session.id;
      void prefetchNodeView(api, session.id, { priority: "high" });
      void prefetchSessionNodeTree(api, session.id);
      if (session.documentId) void prefetchDocumentView(api, session.documentId);
    },
    [api, clearHoverPrefetchTimer],
  );

  useEffect(() => {
    let stale = false;
    let cancelIdleWait: (() => void) | undefined;
    const cached = readSessionListCache(api, status);
    if (cached) {
      setState({ kind: "ready", ...cached });
    }
    const runFetch = () => {
      Promise.all([api.listProjects(), api.listResearchSessions({ status })]).then(
        ([projects, sessions]) => {
          if (stale) return;
          writeSessionListCache(api, status, { projects, sessions });
          setState({ kind: "ready", projects, sessions });
        },
        () => {
          if (!stale && !cached) setState({ kind: "error" });
        },
      );
    };
    if (cached && reloadNonce === 0 && isRadialTransitionActive()) {
      cancelIdleWait = onRadialTransitionIdle(() => {
        if (!stale) runFetch();
      });
    } else {
      runFetch();
    }
    return () => {
      stale = true;
      cancelIdleWait?.();
    };
  }, [api, reloadNonce, status]);

  // 常驻面板在本机会话恢复后重新读取数据。
  useEffect(() => {
    const refresh = () => setReloadNonce((nonce) => nonce + 1);
    window.addEventListener(SESSION_READY_EVENT, refresh);
    window.addEventListener(SESSIONS_CHANGED_EVENT, refresh);
    return () => {
      window.removeEventListener(SESSION_READY_EVENT, refresh);
      window.removeEventListener(SESSIONS_CHANGED_EVENT, refresh);
    };
  }, []);

  // 折叠态持久化：overlay 模式抽屉重挂不丢
  useEffect(() => {
    try {
      localStorage.setItem("clew:session-collapsed", JSON.stringify(collapsed));
    } catch {
      // 忽略禁用或配额耗尽的浏览器存储
    }
  }, [collapsed]);

  const cancelCreatingProject = useCallback(() => {
    setCreatingProject(false);
    setNewProjectName("");
  }, []);

  const cancelRename = useCallback(() => {
    setRenaming(null);
    setRenameValue("");
  }, []);

  const toggleCreatingProject = () => {
    if (creatingProject) cancelCreatingProject();
    else setCreatingProject(true);
  };

  // 新建项目和 inline 重命名都是临时编辑器：点到输入区及其提交按钮之外即取消，不静默保存草稿。
  useEffect(() => {
    if (!creatingProject && !renaming) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (
        creatingProject &&
        !createProjectFormRef.current?.contains(target) &&
        !newProjectButtonRef.current?.contains(target)
      ) {
        cancelCreatingProject();
      }
      if (renaming && !renameFormRef.current?.contains(target)) cancelRename();
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [cancelCreatingProject, cancelRename, creatingProject, renaming]);

  const toggleCollapsed = (projectId: string) => {
    setCollapsed((prev) => ({ ...prev, [projectId]: !prev[projectId] }));
  };

  // ── ⋯ 菜单开关：fixed 定位，记录触发按钮视口坐标 ──
  const closeMenu = () => {
    setMenuFor(null);
    setMenuAnchor(null);
    menuTriggerRef.current = null;
  };

  // 菜单已挂载时按实测尺寸决定下方→上方→贴边；首次挂载前只给一个临时锚点，
  // layout effect 会在首帧绘制前完成实测定位，避免以估算高度决定最终位置。
  const anchorForTrigger = (trigger: HTMLElement): { top: number; left: number } => {
    const rect = trigger.getBoundingClientRect();
    const menu = menuRef.current;
    if (!menu) return { top: rect.bottom + 4, left: rect.right };
    const position = computeAnchoredOverlayPosition(
      rect,
      { width: menu.offsetWidth, height: menu.offsetHeight },
      { width: window.innerWidth, height: window.innerHeight },
      { gap: 4, margin: 8, preferredPlacement: "bottom", crossAxisAlignment: "end" },
    );
    return { top: position.top, left: position.left };
  };

  const openMenu = (target: string, event: React.MouseEvent<HTMLElement>) => {
    if (menuFor === target) {
      closeMenu();
      return;
    }
    menuTriggerRef.current = event.currentTarget;
    setMenuAnchor(anchorForTrigger(event.currentTarget));
    setMenuFor(target);
  };

  useLayoutEffect(() => {
    if (!menuFor || !menuTriggerRef.current || !menuRef.current) return;
    setMenuAnchor(anchorForTrigger(menuTriggerRef.current));
  }, [menuFor]);

  // 菜单打开期间的滚动分两类：用户真实滚动让按钮移动，菜单跟随按钮重锚（始终贴住，不漂走）；
  // 后台列表刷新引发的滚动锚定补偿只调整 scrollTop、按钮视口位置不变，重锚后坐标相同即无感。
  // 触发按钮滚出视口或被刷新移除时关闭；resize 改变视口几何直接关闭。
  useEffect(() => {
    if (!menuFor) return;
    const onScroll = (event: Event) => {
      if (event.target instanceof Node && menuRef.current?.contains(event.target)) return;
      const trigger = menuTriggerRef.current;
      if (!trigger || !trigger.isConnected) {
        closeMenu();
        return;
      }
      const rect = trigger.getBoundingClientRect();
      if (rect.bottom < 0 || rect.top > window.innerHeight) {
        closeMenu();
        return;
      }
      setMenuAnchor((prev) => {
        const next = anchorForTrigger(trigger);
        return prev && prev.top === next.top && prev.left === next.left ? prev : next;
      });
    };
    const onResize = () => closeMenu();
    // capture=true 捕获侧栏滚动容器内的滚动（overflow 容器滚动不冒泡到 window）。
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onResize);
    };
  }, [menuFor]);

  // 菜单打开期间 Escape 关闭（不冒泡到侧栏抽屉的 Escape 收起）。
  useEffect(() => {
    if (!menuFor) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        const trigger = menuTriggerRef.current;
        closeMenu();
        trigger?.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [menuFor]);

  const startRename = (target: string, currentName: string) => {
    setRenaming(target);
    setRenameValue(currentName);
    closeMenu();
  };

  const commitRename = async (target: string) => {
    const name = renameValue.trim();
    if (!name || !state || state.kind !== "ready") {
      setRenaming(null);
      return;
    }
    const session = state.sessions.find((item) => item.id === target);
    try {
      if (session) {
        await api.updateResearchSession(target, { title: name });
      } else {
        await api.renameProject(target, name);
      }
      setRenaming(null);
      setFeedback(null);
      notifySessionsChanged(session ? { sessionIds: [target], kind: "updated" } : undefined);
    } catch (error) {
      // 改名失败保持输入框，用户可重试或取消
      setFeedback({ message: apiErrorCopy(error).body, error: true });
    }
  };

  const handleCreateProject = async () => {
    const name = newProjectName.trim();
    if (!name || submittingProject) return;
    setSubmittingProject(true);
    try {
      await api.createProject(name, crypto.randomUUID());
      setNewProjectName("");
      setCreatingProject(false);
      setFeedback(null);
      notifySessionsChanged();
    } catch (error) {
      // 创建失败保留输入框
      setFeedback({ message: apiErrorCopy(error).body, error: true });
    } finally {
      setSubmittingProject(false);
    }
  };

  const handleMove = async (sessionId: string, projectId: string | null) => {
    try {
      await api.updateResearchSession(sessionId, { projectId });
      closeMenu();
      setFeedback(null);
      notifySessionsChanged({ sessionIds: [sessionId], kind: "updated" });
    } catch (error) {
      // 移动失败保持菜单
      setFeedback({ message: apiErrorCopy(error).body, error: true });
    }
  };

  const handleToggleArchive = async (sessionId: string, status: "active" | "archived") => {
    try {
      await api.updateResearchSession(sessionId, { status });
      closeMenu();
      setFeedback(null);
      notifySessionsChanged({ sessionIds: [sessionId], kind: status === "archived" ? "archived" : "unarchived" });
    } catch (error) {
      // 归档切换失败保持菜单
      setFeedback({ message: apiErrorCopy(error).body, error: true });
    }
  };

  const handleToggleFavorite = async (session: ResearchSessionRecord) => {
    try {
      await api.updateResearchSession(session.id, { isFavorite: !session.isFavorite });
      closeMenu();
      setFeedback(null);
      notifySessionsChanged({ sessionIds: [session.id], kind: "updated" });
    } catch (error) {
      setFeedback({ message: apiErrorCopy(error).body, error: true });
    }
  };

  const handleTrash = (sessionId: string) => {
    closeMenu();
    setPendingConfirm({ kind: "trash-session", sessionId });
  };

  const handleDeleteProject = (projectId: string) => {
    closeMenu();
    setPendingConfirm({ kind: "delete-project", projectId });
  };

  const executeConfirm = async () => {
    if (!pendingConfirm || confirmBusy) return;
    setConfirmBusy(true);
    try {
      if (pendingConfirm.kind === "trash-session") {
        await api.trashResearchSession(pendingConfirm.sessionId);
        setFeedback(null);
        notifySessionsChanged({ sessionIds: [pendingConfirm.sessionId], kind: "trashed" });
      } else if (pendingConfirm.kind === "delete-project") {
        await api.deleteProject(pendingConfirm.projectId);
        setFeedback(null);
        notifySessionsChanged();
      } else if (pendingConfirm.kind === "batch-trash") {
        setBatchBusy(true);
        await finishBatch(
          Array.from(selected).map(async (id) => {
            await api.trashResearchSession(id);
            return id;
          }),
          "trashed",
        );
      }
      setPendingConfirm(null);
    } catch (error) {
      setFeedback({ message: apiErrorCopy(error).body, error: true });
      setPendingConfirm(null);
    } finally {
      setConfirmBusy(false);
    }
  };

  // ── 批量选择模式 ──
  const exitSelection = () => {
    setSelectionMode(false);
    setSelected(new Set());
    setBatchMoveMenu(false);
  };

  const toggleSelect = (sessionId: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(sessionId)) next.delete(sessionId);
      else next.add(sessionId);
      return next;
    });
  };

  const toggleSelectGroup = (sessions: ResearchSessionRecord[]) => {
    const ids = sessions.map((item) => item.id);
    setSelected((prev) => {
      const next = new Set(prev);
      const allSelected = ids.every((id) => next.has(id));
      for (const id of ids) {
        if (allSelected) next.delete(id);
        else next.add(id);
      }
      return next;
    });
  };

  const toggleSelectAll = (sessions: ResearchSessionRecord[]) => {
    const ids = sessions.map((item) => item.id);
    setSelected((prev) => {
      const allSelected = ids.length > 0 && ids.every((id) => prev.has(id));
      const next = new Set(prev);
      for (const id of ids) {
        if (allSelected) next.delete(id);
        else next.add(id);
      }
      return next;
    });
  };

  const handleBatchMove = async (projectId: string | null) => {
    if (batchBusy || selected.size === 0) return;
    setBatchBusy(true);
    await finishBatch(Array.from(selected).map(async (id) => { await api.updateResearchSession(id, { projectId }); return id; }), "updated");
  };

  const handleBatchTrash = () => {
    if (batchBusy || selected.size === 0) return;
    setPendingConfirm({ kind: "batch-trash", count: selected.size });
  };

  const handleBatchUnarchive = async () => {
    if (batchBusy || selected.size === 0) return;
    setBatchBusy(true);
    await finishBatch(Array.from(selected).map(async (id) => { await api.updateResearchSession(id, { status: "active" }); return id; }), "unarchived");
  };

  const handleBatchArchive = async () => {
    if (batchBusy || selected.size === 0) return;
    setBatchBusy(true);
    await finishBatch(Array.from(selected).map(async (id) => { await api.updateResearchSession(id, { status: "archived" }); return id; }), "archived");
  };

  async function finishBatch(operations: Array<Promise<string>>, kind: "updated" | "archived" | "unarchived" | "trashed"): Promise<void> {
    const ids = Array.from(selected);
    const results = await Promise.allSettled(operations);
    const failedIds = ids.filter((_, index) => results[index]?.status === "rejected");
    const successCount = results.length - failedIds.length;
    setFeedback({
      message: failedIds.length
        ? `批量操作完成：成功 ${successCount} 项，失败 ${failedIds.length} 项。已保留失败项，可重试。`
        : `批量操作完成：成功 ${successCount} 项，失败 0 项。`,
      error: failedIds.length > 0,
    });
    setBatchMoveMenu(false);
    setSelected(new Set(failedIds));
    if (failedIds.length === 0) setSelectionMode(false);
    setBatchBusy(false);
    setReloadNonce((nonce) => nonce + 1);
    notifySessionsChanged({ sessionIds: ids.filter((id) => !failedIds.includes(id)), kind });
  }

  if (state.kind === "loading") {
    return (
      <div className="drawer__sessions" aria-label="正在读取最近研究">
        <Skeleton lines={3} />
      </div>
    );
  }

  if (state.kind === "error") {
    return (
      <div className="drawer__sessions">
        <p className="drawer__empty">暂时无法读取会话。</p>
        <Button variant="secondary" size="sm" onClick={() => setReloadNonce((nonce) => nonce + 1)}>
          重试
        </Button>
      </div>
    );
  }

  if (state.sessions.length === 0 && state.projects.length === 0 && !archiveMode) {
    return (
      <div className="drawer__sessions">
        <p className="drawer__empty">还没有研究会话。写下第一个问题，Clew 会为你保存这次研究。</p>
        <button ref={newProjectButtonRef} type="button" className="drawer__new-project" onClick={toggleCreatingProject}>
          ＋ 新建项目
        </button>
        {creatingProject ? (
          <div ref={createProjectFormRef} className="drawer__inline-create">
            <Input
              type="text"
              size="sm"
              value={newProjectName}
              maxLength={40}
              aria-label="新项目名称"
              autoFocus
              onChange={(event) => setNewProjectName(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") void handleCreateProject();
                if (event.key === "Escape") cancelCreatingProject();
              }}
            />
            <Button variant="secondary" size="sm" disabled={submittingProject} onClick={() => void handleCreateProject()}>
              创建
            </Button>
          </div>
        ) : null}
      </div>
    );
  }

  // 搜索过滤：searchQuery 非空时按标题（不区分大小写）过滤会话，命中项保留其分组。
  const normalizedQuery = searchQuery.trim().toLowerCase();
  const visibleSessions = normalizedQuery
    ? state.sessions.filter((session) => session.title.toLowerCase().includes(normalizedQuery))
    : state.sessions;
  const allVisibleSelected = visibleSessions.length > 0 && visibleSessions.every((session) => selected.has(session.id));
  // 收藏只改变组内呈现顺序；同为收藏或未收藏时继续沿用接口的更新时间倒序。
  const favoriteFirst = (left: ResearchSessionRecord, right: ResearchSessionRecord) =>
    Number(right.isFavorite) - Number(left.isFavorite);

  const groups: Array<{ projectId: string | null; title: string; sessions: ResearchSessionRecord[] }> = [
    ...state.projects.map((project) => ({
      projectId: project.id,
      title: project.name,
      sessions: visibleSessions.filter((session) => session.projectId === project.id).sort(favoriteFirst),
    })),
  ];
  const unclassified = visibleSessions.filter((session) => !session.projectId).sort(favoriteFirst);
  if (unclassified.length > 0) {
    groups.push({ projectId: null, title: "未分类", sessions: unclassified });
  }
  // 搜索时只展示有命中会话的分组（无命中的空分组隐藏，减少噪音）。
  const visibleGroups = normalizedQuery || archiveMode ? groups.filter((group) => group.sessions.length > 0) : groups;

  const renderInlineRename = (target: string) => (
    <div ref={renameFormRef} className="drawer__inline-rename">
      <Input
        type="text"
        size="sm"
        value={renameValue}
        maxLength={40}
        aria-label="重命名"
        autoFocus
        onChange={(event) => setRenameValue(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") void commitRename(target);
          if (event.key === "Escape") cancelRename();
        }}
      />
      <Button variant="secondary" size="sm" onClick={() => void commitRename(target)}>
        保存
      </Button>
    </div>
  );

  // fixed 菜单定位：top 为按钮下缘，right 使菜单右缘对齐按钮右缘（left = 按钮 right 坐标）。
  // 视口钳制（不超出底部/右侧）由 CSS 的 max-height 与 inset 兜底；横向右对齐避免溢出右缘。
  const menuStyle: React.CSSProperties | undefined = menuAnchor
    ? { top: `${menuAnchor.top}px`, left: `${menuAnchor.left}px` }
    : undefined;

  const renderSessionMenu = (session: ResearchSessionRecord) => (
    <>
      <button type="button" className="session-menu__overlay" aria-label="关闭菜单" onClick={closeMenu} />
      <div ref={menuRef} className="session-menu" role="menu" aria-label={`${session.title} 的操作`} style={menuStyle}>
        <button type="button" role="menuitem" className="session-menu__item" onClick={() => startRename(session.id, session.title)}>
          重命名
        </button>
        <button type="button" role="menuitem" className="session-menu__item" onClick={() => void handleToggleFavorite(session)}>
          {session.isFavorite ? "取消收藏" : "收藏"}
        </button>
        <div role="menuitem" className="session-menu__group" aria-label="移动到项目">
          <span className="session-menu__group-title">移动到</span>
          {state.kind === "ready" ? (
            <>
              <button
                type="button"
                role="menuitem"
                className={`session-menu__item${session.projectId ? "" : " session-menu__item--active"}`}
                onClick={() => void handleMove(session.id, null)}
              >
                未分类
              </button>
              {state.projects.map((project) => (
                <button
                  key={project.id}
                  type="button"
                  role="menuitem"
                  className={`session-menu__item${session.projectId === project.id ? " session-menu__item--active" : ""}`}
                  onClick={() => void handleMove(session.id, project.id)}
                >
                  {project.name}
                </button>
              ))}
            </>
          ) : null}
        </div>
        <button
          type="button"
          role="menuitem"
          className="session-menu__item"
          onClick={() => void handleToggleArchive(session.id, session.status === "archived" ? "active" : "archived")}
        >
          {session.status === "archived" ? "取消归档" : "归档"}
        </button>
        <button type="button" role="menuitem" className="session-menu__item session-menu__item--danger" onClick={() => void handleTrash(session.id)}>
          删除…
        </button>
      </div>
    </>
  );

  const renderProjectMenu = (projectId: string, name: string) => (
    <>
      <button type="button" className="session-menu__overlay" aria-label="关闭菜单" onClick={closeMenu} />
      <div ref={menuRef} className="session-menu" role="menu" aria-label={`${name} 的操作`} style={menuStyle}>
        <button type="button" role="menuitem" className="session-menu__item" onClick={() => startRename(projectId, name)}>
          重命名
        </button>
        <button
          type="button"
          role="menuitem"
          className="session-menu__item session-menu__item--danger"
          onClick={() => void handleDeleteProject(projectId)}
        >
          删除项目…
        </button>
      </div>
    </>
  );

  return (
    <div className="drawer__sessions">
      {feedback ? <p className="drawer__feedback" role={feedback.error ? "alert" : "status"}>{feedback.message}</p> : null}
      {/* 顶部工具栏：新建项目上移到标题行下，始终可见；选择模式入口 */}
      <div className="drawer__toolbar">
        {!archiveMode ? <button ref={newProjectButtonRef} type="button" className="drawer__new-project" onClick={toggleCreatingProject}>
          ＋ 新建项目
        </button> : <span />}
        {state.sessions.length > 0 ? <button
          type="button"
          className={`drawer__select-mode${selectionMode ? " drawer__select-mode--active" : ""}`}
          aria-pressed={selectionMode}
          onClick={() => {
            if (selectionMode) exitSelection();
            else setSelectionMode(true);
          }}
        >
          选择
        </button> : null}
      </div>
      {creatingProject ? (
        <div ref={createProjectFormRef} className="drawer__inline-create">
          <Input
            type="text"
            size="sm"
            value={newProjectName}
            maxLength={40}
            aria-label="新项目名称"
            autoFocus
            onChange={(event) => setNewProjectName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") void handleCreateProject();
              if (event.key === "Escape") cancelCreatingProject();
            }}
          />
          <Button variant="secondary" size="sm" disabled={submittingProject} onClick={() => void handleCreateProject()}>
            创建
          </Button>
        </div>
      ) : null}

      {normalizedQuery && visibleGroups.length === 0 ? (
        <p className="drawer__empty">没有标题包含「{searchQuery.trim()}」的会话。</p>
      ) : null}
      {!normalizedQuery && archiveMode && state.sessions.length === 0 ? (
        <p className="drawer__empty">还没有已归档会话。</p>
      ) : null}
      {visibleGroups.map((group) => {
        const isCollapsed = group.projectId !== null && collapsed[group.projectId] === true;
        const groupAllSelected = group.sessions.length > 0 && group.sessions.every((item) => selected.has(item.id));
        return (
          <section key={group.projectId ?? "unclassified"} className="drawer__group">
            <div className="drawer__group-head">
              {selectionMode && renaming !== group.projectId ? (
                <BatchSelection.Control
                  label={`选择整个${group.title}`}
                  selected={groupAllSelected}
                  onToggle={() => toggleSelectGroup(group.sessions)}
                />
              ) : null}
              {group.projectId !== null ? (
                renaming === group.projectId ? (
                  renderInlineRename(group.projectId)
                ) : (
                    <button
                      type="button"
                      className="drawer__group-toggle"
                      aria-expanded={!isCollapsed}
                      onClick={() => toggleCollapsed(group.projectId as string)}
                    >
                      <span className={`drawer__group-caret${isCollapsed ? " drawer__group-caret--closed" : ""}`} aria-hidden="true">
                        <Icon name="chevron-down" size={12} />
                      </span>
                      {group.title}
                      <span className="drawer__group-count">({group.sessions.length})</span>
                    </button>
                )
              ) : (
                <span className="drawer__group-title">
                  {group.title}
                  <span className="drawer__group-count">({group.sessions.length})</span>
                </span>
              )}
              {group.projectId !== null && renaming !== group.projectId && !archiveMode ? (
                <button
                  type="button"
                  className="drawer__group-more"
                  aria-label={`${group.title} 的菜单`}
                  aria-expanded={menuFor === group.projectId}
                  aria-haspopup="true"
                  onClick={(event) => openMenu(group.projectId as string, event)}
                >
                  ⋯
                </button>
              ) : null}
            </div>
            {isCollapsed ? null : (
              <ul className="drawer__sessions--list">
                {group.sessions.map((session) =>
                  renaming === session.id ? (
                    <li key={session.id} className="drawer__session-row">
                      {renderInlineRename(session.id)}
                    </li>
                  ) : (
                    <li key={session.id} className="drawer__session-row">
                      <BatchSelection.Row>
                        {selectionMode ? (
                          <BatchSelection.Control
                            label={`选择${session.title}`}
                            selected={selected.has(session.id)}
                            onToggle={() => toggleSelect(session.id)}
                          />
                        ) : null}
                        <BatchSelection.Content>
                          <div className="drawer__session-wrap">
                            {(() => {
                              const encodedId = encodeURIComponent(session.id);
                              const isActive = location.pathname === `/nodes/${encodedId}`
                                || location.pathname === `/nodes/${session.id}`
                                || location.pathname.startsWith(`/nodes/${encodedId}/`)
                                || location.pathname.startsWith(`/nodes/${session.id}/`);
                              return (
                                <Link
                                  className={`drawer__session${session.status === "archived" ? " drawer__session--archived" : ""}${isActive ? " drawer__session--active" : ""}`}
                                  to={sessionEntryPath(session)}
                                  aria-current={isActive ? "page" : undefined}
                                  onClick={onNavigate}
                                  onPointerEnter={() => scheduleHoverPrefetch(session)}
                                  onFocus={() => scheduleHoverPrefetch(session)}
                                  onPointerLeave={() => cancelHoverPrefetch(session.id)}
                                  onBlur={() => cancelHoverPrefetch(session.id)}
                                  onPointerDown={() => triggerImmediatePrefetch(session)}
                                >
                                  <span className="drawer__session-kind" aria-hidden="true">
                                    {session.documentId ? (
                                      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="square" strokeLinejoin="miter" style={{ display: "block" }}>
                                        <path d="M2.5 3H6.5C7.3 3 8 3.6 8 4.4V13C8 12.4 7.4 12 6.6 12H2.5V3Z" />
                                        <path d="M13.5 3H9.5C8.7 3 8 3.6 8 4.4V13C8 12.4 8.6 12 9.4 12H13.5V3Z" />
                                      </svg>
                                    ) : (
                                      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="square" strokeLinejoin="miter" style={{ display: "block" }}>
                                        <path d="M2.5 3.5H13.5V10.5H7L4 13V10.5H2.5V3.5Z" />
                                      </svg>
                                    )}
                                  </span>
                                  <span className="drawer__session-title">
                                    {session.isFavorite ? <span className="drawer__session-favorite" aria-label="已收藏">★</span> : null}
                                    {session.title}
                                  </span>
                                  <span className="drawer__session-time">
                                    {session.status === "archived" ? "已归档 · " : ""}
                                    {formatRelativeTime(session.updatedAt)}
                                  </span>
                                </Link>
                              );
                            })()}
                            {!selectionMode ? (
                              <button
                                type="button"
                                className="drawer__session-more"
                                aria-label={`${session.title} 的菜单`}
                                aria-expanded={menuFor === session.id}
                                aria-haspopup="true"
                                onClick={(event) => openMenu(session.id, event)}
                              >
                                ⋯
                              </button>
                            ) : null}
                          </div>
                          {menuFor === session.id ? renderSessionMenu(session) : null}
                        </BatchSelection.Content>
                      </BatchSelection.Row>
                    </li>
                  ),
                )}
              </ul>
            )}
            {menuFor === group.projectId && group.projectId !== null ? renderProjectMenu(group.projectId, group.title) : null}
          </section>
        );
      })}

      {/* 底部批量操作栏：sticky，选择模式下常驻 */}
      {selectionMode ? (
        <BatchSelection.Bar count={selected.size} className="drawer__batch-bar">
          <BatchSelection.Actions>
            <BatchSelection.SelectAll
              selected={allVisibleSelected}
              disabled={batchBusy || visibleSessions.length === 0}
              onToggle={() => toggleSelectAll(visibleSessions)}
            />
            {archiveMode ? (
              <Button variant="secondary" size="sm" disabled={batchBusy || selected.size === 0} onClick={() => void handleBatchUnarchive()}>
                批量取消归档
              </Button>
            ) : (
              <>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={batchBusy || selected.size === 0}
                  aria-expanded={batchMoveMenu}
                  onClick={() => setBatchMoveMenu((value) => !value)}
                >
                  移动到…
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={batchBusy || selected.size === 0}
                  onClick={() => void handleBatchArchive()}
                >
                  批量归档
                </Button>
              </>
            )}
            <Button
              variant="danger"
              size="sm"
              disabled={batchBusy || selected.size === 0}
              onClick={handleBatchTrash}
            >
              移入回收站
            </Button>
            <Button variant="ghost" size="sm" disabled={batchBusy} onClick={exitSelection}>
              取消
            </Button>
          </BatchSelection.Actions>
          {!archiveMode && batchMoveMenu && state.kind === "ready" ? (
            <div className="drawer__batch-move">
              <button
                type="button"
                className="session-menu__item"
                onClick={() => void handleBatchMove(null)}
              >
                未分类
              </button>
              {state.projects.map((project) => (
                <button key={project.id} type="button" className="session-menu__item" onClick={() => void handleBatchMove(project.id)}>
                  {project.name}
                </button>
              ))}
            </div>
          ) : null}
        </BatchSelection.Bar>
      ) : null}
      <ConfirmDialog
        open={pendingConfirm !== null}
        title={
          pendingConfirm?.kind === "delete-project"
            ? "删除项目"
            : pendingConfirm?.kind === "batch-trash"
              ? "移入回收站"
              : "删除会话"
        }
        description={
          pendingConfirm?.kind === "delete-project"
            ? "删除项目不会删除其中的会话，其下会话将回到未分类。确定删除吗？"
            : pendingConfirm?.kind === "batch-trash"
              ? `删除选中的 ${pendingConfirm.count} 个会话后，它们将进入回收站，30 天内可恢复。确定删除吗？`
              : "删除后会话将进入回收站，30 天内可恢复。确定删除吗？"
        }
        confirmLabel={pendingConfirm?.kind === "delete-project" ? "删除项目" : "移入回收站"}
        tone="danger"
        busy={confirmBusy}
        onConfirm={() => void executeConfirm()}
        onCancel={() => {
          if (!confirmBusy) setPendingConfirm(null);
        }}
      />
    </div>
  );
}
