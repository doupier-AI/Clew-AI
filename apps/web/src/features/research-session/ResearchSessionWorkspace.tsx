import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import type {
  ResearchNodeRecord,
  ResearchSelectionAnchor,
  ResearchSelectionRecord,
} from "@clew/capture-contracts";
import { useActivePathname } from "../../app/active-route";
import { stableNodePath } from "../../app/paths";
import { isRadialTransitionActive, onRadialTransitionIdle } from "../../app/radial-view-transition";
import { useServices } from "../../app/services";
import { useMediaQuery } from "../../app/useMediaQuery";
import { usePrefersReducedMotion } from "../../app/usePrefersReducedMotion";
import { Icon } from "../../components/ui";
import {
  DocumentReadingPane,
  loadDocumentDisplayMode,
  saveDocumentDisplayMode,
  type DocumentDisplayMode,
  type DocumentLeftTab,
  type DocumentPreviewAttachment,
  type DocumentReadingPaneHandle,
} from "../documents/DocumentReadingPane";
import type { DocumentOriginHint } from "../documents/DocumentOriginPeek";
import { prefetchDocumentView } from "../documents/document-view-cache";
import { useDocumentSession } from "../documents/useDocumentSession";
import { AttachmentSplitReader } from "../imports/AttachmentSplitReader";
import { notifySessionsChanged } from "../navigation/session-events";
import { CitationQuestionEditor } from "../selection/CitationQuestionEditor";
import { MarkNoteEditor } from "../selection/MarkNoteEditor";
import { SelectionSurface } from "../selection/SelectionSurface";
import { backRouteForSelection } from "../selection/selection-highlight";
import type { SelectionRect } from "../selection/useSelection";
import { useSelectionCitation } from "../selection/useSelectionCitation";
import { useSelectionMark, type MarkResult } from "../selection/useSelectionMark";
import { NodeChatPage, type ActiveNodeSyncMeta, type NodeChatScrollHelpers } from "./DirectChatPage";
import { captureLiveCardSnapshot, FolderDeckTransitionLayer, type DeckTransitionSpec } from "./FolderDeckTransitionLayer";
import { FolderDeckWorkspace, type DocLayoutMode, type DocSegmentedPane } from "./FolderDeckWorkspace";
import { FolderTab } from "./FolderTab";
import {
  buildReturnHref,
  buildSessionTree,
  computeTabLayout,
  computeTreePath,
  getAllNodesInOrder,
  getDepth,
  resolveReturnOriginChildId,
  type SessionTree,
} from "./folder-deck-utils";
import {
  cancelPrefetch,
  getCachedNodeView,
  getCachedSessionNodeTree,
  lookupNodeSessionMapping,
  prefetchNodeView,
  registerNodeSessionMapping,
  saveNodeScrollTop,
} from "./node-view-cache";
import { useSessionNodeTree } from "./useSessionNodeTree";

const PREVIEW_LOCATE_PARAM_KEYS = [
  "previewSnapshot",
  "searchBlock",
  "searchStart",
  "searchEnd",
  "searchVersion",
  "materialTask",
  "materialAttempt",
  "materialCitation",
] as const;

function isSettingsPath(pathname: string): boolean {
  return pathname === "/settings" || pathname.startsWith("/settings/");
}

export interface ResearchSessionWorkspaceProps {
  /** True while the top-level `/settings/*` overlay modal is open above this background shell (G13). */
  settingsOpen?: boolean;
}

/**
 * Unified unmounting-free workspace shell for both `/nodes/:nodeId/documents/:documentId`
 * and `/nodes/:nodeId`:
 * - Keeps `<DocumentReadingPane />` alive in the left column across all intra-session card jumps;
 * - Keeps `<NodeChatPage key={activeNodeId} />` in a single stable React Fiber slot across
 *   ordinary chat, dual-column document split, doc-only, chat-only, and `<1160px` segmented modes;
 * - Mounts the single top-level `<SelectionSurface>`, `<CitationQuestionEditor>`, and `<MarkNoteEditor>`
 *   with strict snapshot-owner vs active-node draft separation (G4 / G8).
 */
export function ResearchSessionWorkspace({ settingsOpen = false }: ResearchSessionWorkspaceProps = {}) {
  const { nodeId: activeNodeId = "", documentId: urlDocumentId } = useParams();
  const activePathname = useActivePathname();
  const effectiveSettingsOpen = settingsOpen || isSettingsPath(activePathname);
  const { api } = useServices();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const reducedMotion = usePrefersReducedMotion();
  const isCompactViewport = useMediaQuery("(max-width: 1159px)");

  const urlSelectionId = searchParams.get("sel");
  const urlPreviewSnapshot = searchParams.get("previewSnapshot");
  const hasChatLocateParam = Boolean(
    searchParams.get("sourceMessage") || searchParams.get("fragment") || searchParams.get("explanation"),
  );

  const stageRef = useRef<HTMLDivElement>(null);
  const docPaneRef = useRef<DocumentReadingPaneHandle>(null);
  const uploadMaterialsRef = useRef<((files: File[]) => void) | null>(null);
  const chatExplainSelectionRef = useRef<
    ((anchor: Extract<ResearchSelectionAnchor, { kind: "message" }>, rect: SelectionRect) => void) | null
  >(null);
  const chatScrollHelpersRef = useRef<NodeChatScrollHelpers | null>(null);

  const registerUploadMaterials = useCallback((handler: ((files: File[]) => void) | null) => {
    uploadMaterialsRef.current = handler;
  }, []);
  const registerExplainSelection = useCallback(
    (handler: ((anchor: Extract<ResearchSelectionAnchor, { kind: "message" }>, rect: SelectionRect) => void) | null) => {
      chatExplainSelectionRef.current = handler;
    },
    [],
  );
  const registerScrollHelpers = useCallback((helpers: NodeChatScrollHelpers | null) => {
    chatScrollHelpersRef.current = helpers;
  }, []);

  const [sessionMeta, setSessionMeta] = useState<ActiveNodeSyncMeta | null>(null);
  const handleViewSync = useCallback((next: ActiveNodeSyncMeta) => {
    setSessionMeta((current) => (current?.signature === next.signature ? current : next));
  }, []);

  const [optimisticNodes, setOptimisticNodes] = useState<ResearchNodeRecord[]>([]);

  // Synchronous session & document ownership lookup with G6 anti-bleed guard so cold-switching
  // from a document session to an ordinary chat session never flashes the previous document.
  const cachedMapping = lookupNodeSessionMapping(api, activeNodeId);
  const cachedNodeView = getCachedNodeView(api, activeNodeId);
  const cachedTreeForMeta = sessionMeta?.sessionId ? getCachedSessionNodeTree(api, sessionMeta.sessionId) : undefined;
  const sessionMetaMatchesActiveNode = Boolean(
    sessionMeta &&
      (sessionMeta.nodeId === activeNodeId ||
        (urlDocumentId && sessionMeta.readingDocumentId === urlDocumentId) ||
        cachedMapping?.sessionId === sessionMeta.sessionId ||
        cachedNodeView?.session.id === sessionMeta.sessionId ||
        sessionMeta.childNodes?.some((child) => child.id === activeNodeId) ||
        optimisticNodes.some((node) => node.id === activeNodeId && node.sessionId === sessionMeta.sessionId) ||
        cachedTreeForMeta?.some((item) => item.node.id === activeNodeId)),
  );

  const resolvedSessionId =
    cachedNodeView?.session.id ??
    cachedMapping?.sessionId ??
    (sessionMetaMatchesActiveNode ? sessionMeta?.sessionId : undefined) ??
    (urlDocumentId ? activeNodeId : undefined);
  const effectiveSessionId = resolvedSessionId ?? activeNodeId;

  const resolvedDocumentId =
    urlDocumentId ??
    cachedNodeView?.session.documentId ??
    cachedMapping?.documentId ??
    (sessionMetaMatchesActiveNode ? sessionMeta?.readingDocumentId : undefined);
  const isDocumentSession = Boolean(resolvedDocumentId);

  useEffect(() => {
    if (activeNodeId && resolvedSessionId) {
      registerNodeSessionMapping(api, activeNodeId, {
        sessionId: resolvedSessionId,
        ...(resolvedDocumentId ? { documentId: resolvedDocumentId } : {}),
      });
    }
  }, [api, activeNodeId, resolvedSessionId, resolvedDocumentId]);

  // Clear optimistic node list when entering a different session.
  const prevOptimisticSessionRef = useRef(effectiveSessionId);
  useEffect(() => {
    if (prevOptimisticSessionRef.current !== effectiveSessionId) {
      prevOptimisticSessionRef.current = effectiveSessionId;
      setOptimisticNodes([]);
    }
  }, [effectiveSessionId]);

  const docSession = useDocumentSession(resolvedDocumentId ?? "");
  const docView = isDocumentSession ? docSession.view : undefined;
  const docCurrentContent = docView?.currentContent;
  const docOriginalContent = docView?.originalContent;
  const docHasCompletedTranslation = Boolean(
    docCurrentContent && docOriginalContent && docCurrentContent.id !== docOriginalContent.id,
  );

  // Per-document persisted `译文 / 双语 / 原文` display mode (D3).
  const [displayModeState, setDisplayModeState] = useState<{ documentId: string; mode: DocumentDisplayMode }>(() => ({
    documentId: resolvedDocumentId ?? "",
    mode: loadDocumentDisplayMode(resolvedDocumentId ?? ""),
  }));
  const displayMode: DocumentDisplayMode =
    displayModeState.documentId === (resolvedDocumentId ?? "")
      ? displayModeState.mode
      : loadDocumentDisplayMode(resolvedDocumentId ?? "");
  const effectiveDocDisplayMode: DocumentDisplayMode = docHasCompletedTranslation ? displayMode : "translated";
  const docDisplaySnapshot =
    effectiveDocDisplayMode === "original" && docOriginalContent ? docOriginalContent : docCurrentContent;

  const handleChangeDisplayMode = useCallback(
    (mode: DocumentDisplayMode) => {
      if (!resolvedDocumentId) return;
      saveDocumentDisplayMode(resolvedDocumentId, mode);
      setDisplayModeState({ documentId: resolvedDocumentId, mode });
    },
    [resolvedDocumentId],
  );

  // Desktop 3-state fold (`split | doc-only | chat-only`) and compact `<1160px` segmented tab (`doc | chat`).
  const [docLayoutMode, setDocLayoutMode] = useState<DocLayoutMode>("split");
  const docLayoutModeRef = useRef(docLayoutMode);
  docLayoutModeRef.current = docLayoutMode;
  const [activeSegmentedPane, setActiveSegmentedPane] = useState<DocSegmentedPane>(() =>
    hasChatLocateParam ? "chat" : "doc",
  );
  const lastDocSessionIdRef = useRef<string | undefined>(isDocumentSession ? effectiveSessionId : undefined);
  const isChatHidden =
    isDocumentSession &&
    ((!isCompactViewport && docLayoutMode === "doc-only") || (isCompactViewport && activeSegmentedPane === "doc"));
  const isChatHiddenRef = useRef(isChatHidden);
  isChatHiddenRef.current = isChatHidden;

  // Attachment / historical snapshot preview state:
  // - In document sessions: rendered inside LEFT pane tab `[主文档 | 附件/历史快照 ×]`.
  // - In ordinary chat sessions: rendered inside RIGHT split pane.
  const [previewAttachment, setPreviewAttachment] = useState<DocumentPreviewAttachment | null>(() =>
    urlPreviewSnapshot && !isDocumentSession && resolvedSessionId
      ? { sessionId: resolvedSessionId, snapshotId: urlPreviewSnapshot, source: "url" }
      : null,
  );
  const [activeLeftTab, setActiveLeftTab] = useState<DocumentLeftTab>("document");
  // Synchronous session isolation prevents frame-1 cross-session attachment bleed & 404 requests (G6).
  const activePreviewAttachment =
    previewAttachment && resolvedSessionId && previewAttachment.sessionId === resolvedSessionId
      ? previewAttachment
      : null;

  // Reset layout to default dual-column on entering a new document session; preserve manual fold within same session (D2).
  useEffect(() => {
    if (!isDocumentSession) {
      lastDocSessionIdRef.current = undefined;
      return;
    }
    if (lastDocSessionIdRef.current !== effectiveSessionId) {
      lastDocSessionIdRef.current = effectiveSessionId;
      setDocLayoutMode("split");
      setActiveSegmentedPane(hasChatLocateParam ? "chat" : "doc");
      if (!urlPreviewSnapshot) {
        setPreviewAttachment(null);
        setActiveLeftTab("document");
      }
    }
  }, [effectiveSessionId, hasChatLocateParam, isDocumentSession, urlPreviewSnapshot]);

  const captureVisiblePaneScrolls = useCallback(() => {
    docPaneRef.current?.captureScrollTop();
    chatScrollHelpersRef.current?.captureScrollTop();
  }, []);

  const changeDocLayoutMode = useCallback(
    (nextMode: DocLayoutMode) => {
      captureVisiblePaneScrolls();
      setDocLayoutMode(nextMode);
    },
    [captureVisiblePaneScrolls],
  );

  const changeSegmentedPane = useCallback(
    (nextPane: DocSegmentedPane) => {
      captureVisiblePaneScrolls();
      setActiveSegmentedPane(nextPane);
    },
    [captureVisiblePaneScrolls],
  );

  const ensureRightPaneVisible = useCallback(
    (options?: { switchCompactTab?: boolean }) => {
      const switchCompact = options?.switchCompactTab ?? true;
      if (docLayoutModeRef.current === "doc-only") {
        captureVisiblePaneScrolls();
        setDocLayoutMode("split");
      }
      if (switchCompact && isCompactViewport) {
        captureVisiblePaneScrolls();
        setActiveSegmentedPane("chat");
      }
    },
    [captureVisiblePaneScrolls, isCompactViewport],
  );

  const ensureLeftPaneVisible = useCallback(() => {
    if (docLayoutModeRef.current === "chat-only") {
      captureVisiblePaneScrolls();
      setDocLayoutMode("split");
    }
    if (isCompactViewport) {
      captureVisiblePaneScrolls();
      setActiveSegmentedPane("doc");
    }
  }, [captureVisiblePaneScrolls, isCompactViewport]);

  // URL chat-locate deep link expands right pane cleanly.
  useEffect(() => {
    if (isDocumentSession && hasChatLocateParam) {
      ensureRightPaneVisible();
    }
  }, [ensureRightPaneVisible, hasChatLocateParam, isDocumentSession]);

  // Fetch URL `?sel=` once in document sessions so left doc & auto-expand share one authoritative record.
  const selectionCacheRef = useRef(new Map<string, ResearchSelectionRecord>());
  const [urlRestoredSelection, setUrlRestoredSelection] = useState<ResearchSelectionRecord | null>(null);
  const [urlSelectionResolvedForId, setUrlSelectionResolvedForId] = useState<string | null>(null);
  const autoSwitchedUrlSelRef = useRef<string | null>(null);
  const activeUrlRestoredSelection =
    urlRestoredSelection &&
    urlRestoredSelection.sessionId === effectiveSessionId &&
    (!urlSelectionId || urlRestoredSelection.id === urlSelectionId)
      ? urlRestoredSelection
      : null;
  const lastSelScopeRef = useRef({ sessionId: effectiveSessionId, nodeId: activeNodeId });
  useEffect(() => {
    const prev = lastSelScopeRef.current;
    if (prev.sessionId !== effectiveSessionId || (prev.nodeId !== activeNodeId && !urlSelectionId)) {
      setUrlRestoredSelection(null);
      setUrlSelectionResolvedForId(null);
      autoSwitchedUrlSelRef.current = null;
    }
    lastSelScopeRef.current = { sessionId: effectiveSessionId, nodeId: activeNodeId };
  }, [activeNodeId, effectiveSessionId, urlSelectionId]);

  useEffect(() => {
    if (!isDocumentSession || !urlSelectionId || !effectiveSessionId || typeof api.getResearchSelection !== "function") {
      return;
    }
    let stale = false;
    api.getResearchSelection(effectiveSessionId, urlSelectionId).then(
      (selection) => {
        if (stale) return;
        selectionCacheRef.current.set(`${selection.sessionId}:${selection.id}`, selection);
        setUrlRestoredSelection(selection);
        setUrlSelectionResolvedForId(urlSelectionId);
        if (selection.anchor.kind === "message") {
          ensureRightPaneVisible();
        } else if (selection.anchor.kind === "snapshot") {
          ensureLeftPaneVisible();
        }
      },
      () => {
        if (!stale) {
          setUrlRestoredSelection(null);
          setUrlSelectionResolvedForId(urlSelectionId);
        }
      },
    );
    return () => {
      stale = true;
    };
  }, [api, effectiveSessionId, ensureLeftPaneVisible, ensureRightPaneVisible, isDocumentSession, urlSelectionId]);

  // External `?sel=` deep links (e.g. from /marks or /map) hard-locate even across languages (D5).
  useEffect(() => {
    if (!isDocumentSession || !activeUrlRestoredSelection || !docHasCompletedTranslation) return;
    if (activeUrlRestoredSelection.anchor.kind !== "snapshot") return;
    if (autoSwitchedUrlSelRef.current === activeUrlRestoredSelection.id) return;
    const snapshotId = activeUrlRestoredSelection.anchor.contentSnapshotId;
    if (docCurrentContent && snapshotId === docCurrentContent.id && displayMode === "original") {
      autoSwitchedUrlSelRef.current = activeUrlRestoredSelection.id;
      handleChangeDisplayMode("translated");
    } else if (docOriginalContent && snapshotId === docOriginalContent.id && displayMode !== "original") {
      autoSwitchedUrlSelRef.current = activeUrlRestoredSelection.id;
      handleChangeDisplayMode("original");
    }
  }, [
    activeUrlRestoredSelection,
    displayMode,
    docCurrentContent,
    docHasCompletedTranslation,
    docOriginalContent,
    handleChangeDisplayMode,
    isDocumentSession,
  ]);

  // Session node tree + optimistic child nodes for instant GPU fling transitions.
  const nodeTree = useSessionNodeTree(resolvedSessionId, activeNodeId);
  const mergedFallbackChildren = useMemo(() => {
    const base = sessionMetaMatchesActiveNode && sessionMeta?.nodeId === activeNodeId ? sessionMeta.childNodes ?? [] : [];
    const extras = optimisticNodes.filter((node) => node.sessionId === effectiveSessionId);
    if (!extras.length) return base;
    const seen = new Set(base.map((item) => item.id));
    return [...base, ...extras.filter((item) => !seen.has(item.id))];
  }, [activeNodeId, effectiveSessionId, optimisticNodes, sessionMeta, sessionMetaMatchesActiveNode]);

  const resolvedSessionTitle =
    (sessionMetaMatchesActiveNode && sessionMeta?.sessionId === effectiveSessionId ? sessionMeta.sessionTitle : undefined) ??
    docDisplaySnapshot?.title ??
    docCurrentContent?.title;

  const tree = useMemo<SessionTree>(
    () =>
      buildSessionTree(nodeTree.items, {
        sessionId: effectiveSessionId,
        sessionTitle: resolvedSessionTitle,
        activeNode: sessionMetaMatchesActiveNode && sessionMeta?.nodeId === activeNodeId ? sessionMeta.activeNode : undefined,
        childNodes: mergedFallbackChildren,
      }),
    [
      activeNodeId,
      effectiveSessionId,
      mergedFallbackChildren,
      nodeTree.items,
      resolvedSessionTitle,
      sessionMeta,
      sessionMetaMatchesActiveNode,
    ],
  );

  // Bidirectional hover & idle prefetch (S2 cache reuse + S4a single-concurrency priority queue).
  const activeNodeIdRef = useRef(activeNodeId);
  activeNodeIdRef.current = activeNodeId;

  const prefetchNode = useCallback(
    (targetId: string) => {
      if (!targetId || targetId === activeNodeId) return;
      void prefetchNodeView(api, targetId, { priority: "high" });
      if (targetId === tree.rootId && resolvedDocumentId) {
        void prefetchDocumentView(api, resolvedDocumentId);
      }
    },
    [api, activeNodeId, resolvedDocumentId, tree.rootId],
  );

  const currentTreeNode = tree.nodes[activeNodeId];
  const neighborIdsKey = useMemo(() => {
    if (!currentTreeNode) return "";
    const ids: string[] = [];
    if (currentTreeNode.parentId) ids.push(currentTreeNode.parentId);
    for (const childId of (currentTreeNode.children ?? []).slice(0, 4)) {
      ids.push(childId);
    }
    return ids.join("\0");
  }, [currentTreeNode]);

  useEffect(() => {
    if (!neighborIdsKey) return;
    const neighborIds = neighborIdsKey.split("\0").filter(Boolean);
    if (!neighborIds.length) return;
    let cancelled = false;
    let timerId: number | undefined;
    let cancelIdleWait: (() => void) | undefined;
    let enqueuedIds: string[] = [];
    const schedule = () => {
      timerId = window.setTimeout(() => {
        if (cancelled) return;
        enqueuedIds = neighborIds;
        for (const id of neighborIds) {
          void prefetchNodeView(api, id, { priority: "low" });
          if (id === tree.rootId && resolvedDocumentId) {
            void prefetchDocumentView(api, resolvedDocumentId);
          }
        }
      }, 90);
    };
    if (isRadialTransitionActive()) {
      cancelIdleWait = onRadialTransitionIdle(() => {
        if (!cancelled) schedule();
      });
    } else {
      schedule();
    }
    return () => {
      cancelled = true;
      cancelIdleWait?.();
      if (timerId !== undefined) window.clearTimeout(timerId);
      for (const id of enqueuedIds) {
        if (id === activeNodeIdRef.current) continue;
        cancelPrefetch(api, id);
      }
    };
  }, [api, activeNodeId, resolvedDocumentId, tree.rootId, neighborIdsKey]);

  // Deck fling / riffle transition state & in-memory intra-session document origin hint (D5 / G11).
  const animSeqRef = useRef(0);
  const [transition, setTransition] = useState<DeckTransitionSpec | null>(null);
  const manualNavTargetRef = useRef<string | null>(null);
  const prevNodeRef = useRef<{ id: string; tree: SessionTree }>({ id: activeNodeId, tree });
  const deletedReturnNodeIdsRef = useRef(new Set<string>());
  const nodeArrivalSeqRef = useRef(0);
  const [nodeArrivalSeq, setNodeArrivalSeq] = useState(0);
  const [returnOriginHint, setReturnOriginHint] = useState<{
    sessionId: string;
    targetNodeId: string;
    selectionId: string;
    nonce: number;
  } | null>(null);
  const [fetchedOriginSelection, setFetchedOriginSelection] = useState<{
    cacheKey: string;
    selection: ResearchSelectionRecord;
  } | null>(null);

  const startDeckTransition = useCallback(
    (
      activeTree: SessionTree,
      fromId: string,
      toId: string,
      snapshot?: { clone: HTMLElement; scrollTop: number } | null,
    ) => {
      if (!fromId || fromId === toId || !activeTree.nodes[fromId] || !activeTree.nodes[toId]) return;
      const path = computeTreePath(activeTree, fromId, toId);
      if (path.totalSteps === 0) return;
      setTransition({
        id: ++animSeqRef.current,
        tree: activeTree,
        fromId,
        toId,
        path,
        outgoingSnapshot: snapshot?.clone ?? null,
        outgoingScrollTop: snapshot?.scrollTop,
      });
    },
    [],
  );

  const navigateToNode = useCallback(
    (targetId: string, options?: { replace?: boolean; href?: string; treeOverride?: SessionTree; state?: unknown }) => {
      if (!targetId) return;
      if (targetId === activeNodeId && !options?.href) return;
      const activeTree = options?.treeOverride ?? tree;
      const path = computeTreePath(activeTree, activeNodeId, targetId);
      const returnChildId = resolveReturnOriginChildId(path);
      const returnChild = returnChildId ? activeTree.nodes[returnChildId] : undefined;
      // G11: Never write `?sel=` into URL on intra-session jumps back to the document root.
      const href =
        options?.href ??
        (targetId === activeTree.rootId && resolvedDocumentId
          ? `/nodes/${encodeURIComponent(targetId)}/documents/${encodeURIComponent(resolvedDocumentId)}`
          : buildReturnHref(targetId, returnChild));
      const snapshot = targetId !== activeNodeId && !isChatHiddenRef.current ? captureLiveCardSnapshot(stageRef.current) : null;
      if (snapshot && !isChatHiddenRef.current) {
        saveNodeScrollTop(api, activeNodeId, snapshot.scrollTop);
      }
      if (targetId !== activeNodeId) {
        manualNavTargetRef.current = targetId;
        startDeckTransition(activeTree, activeNodeId, targetId, snapshot);
      }
      const navOptions =
        options?.replace || options?.state !== undefined
          ? {
              ...(options?.replace ? { replace: true } : {}),
              ...(options?.state !== undefined ? { state: options.state } : {}),
            }
          : undefined;
      navigate(href, navOptions);
    },
    [api, tree, activeNodeId, resolvedDocumentId, startDeckTransition, navigate],
  );

  const handleChildCreatedAndNavigate = useCallback(
    (child: ResearchNodeRecord, options?: { href?: string; state?: unknown }) => {
      registerNodeSessionMapping(api, child.id, {
        sessionId: child.sessionId || effectiveSessionId,
        ...(resolvedDocumentId ? { documentId: resolvedDocumentId } : {}),
      });
      setOptimisticNodes((current) =>
        current.some((item) => item.id === child.id) ? current : [...current, child],
      );
      const nextFallbackChildren = mergedFallbackChildren.some((item) => item.id === child.id)
        ? mergedFallbackChildren
        : [...mergedFallbackChildren, child];
      const nextTree = buildSessionTree(nodeTree.items, {
        sessionId: effectiveSessionId,
        sessionTitle: resolvedSessionTitle,
        activeNode: sessionMetaMatchesActiveNode && sessionMeta?.nodeId === activeNodeId ? sessionMeta.activeNode : undefined,
        childNodes: nextFallbackChildren,
      });
      nodeTree.refresh();
      navigateToNode(child.id, {
        href: options?.href,
        treeOverride: nextTree,
        ...(options?.state !== undefined ? { state: options.state } : {}),
      });
    },
    [
      activeNodeId,
      api,
      effectiveSessionId,
      mergedFallbackChildren,
      navigateToNode,
      nodeTree,
      resolvedDocumentId,
      resolvedSessionTitle,
      sessionMeta,
      sessionMetaMatchesActiveNode,
    ],
  );

  const handleDocumentChildGrown = useCallback(
    (child: ResearchNodeRecord) => {
      notifySessionsChanged({ sessionIds: [effectiveSessionId], kind: "updated" });
      ensureRightPaneVisible();
      if (child.id === activeNodeId) {
        nodeTree.refresh();
        return;
      }
      handleChildCreatedAndNavigate(child);
    },
    [activeNodeId, effectiveSessionId, ensureRightPaneVisible, handleChildCreatedAndNavigate, nodeTree],
  );

  const handleNodeSubtreeDeleted = useCallback(
    (deletedNodeIds: string[], _parentNodeId: string) => {
      if (!deletedNodeIds.length) return;
      const deletedSet = new Set(deletedNodeIds);
      for (const id of deletedNodeIds) {
        deletedReturnNodeIdsRef.current.add(id);
      }
      setReturnOriginHint(null);
      setOptimisticNodes((current) => current.filter((item) => !deletedSet.has(item.id)));
      if (isDocumentSession) {
        docSession.updateView((current) => {
          if (!current.explanations?.some((entry) => entry.conceptNodeId && deletedSet.has(entry.conceptNodeId))) {
            return current;
          }
          return {
            ...current,
            explanations: current.explanations.map((entry) =>
              entry.conceptNodeId && deletedSet.has(entry.conceptNodeId)
                ? { ...entry, conceptNodeId: undefined, updatedAt: new Date().toISOString() }
                : entry,
            ),
          };
        });
        void docSession.refresh();
      }
    },
    [docSession.refresh, docSession.updateView, isDocumentSession],
  );

  // Also animate browser Back/Forward or in-page <Link> hops within the same session,
  // and derive intra-session document return origin in memory (D5 / G11).
  useLayoutEffect(() => {
    const prev = prevNodeRef.current;
    if (prev.id !== activeNodeId) {
      if (manualNavTargetRef.current === activeNodeId) {
        manualNavTargetRef.current = null;
      } else if (prev.tree.sessionId === tree.sessionId && tree.nodes[prev.id] && tree.nodes[activeNodeId]) {
        startDeckTransition(tree, prev.id, activeNodeId);
      }

      const nextSeq = ++nodeArrivalSeqRef.current;
      setNodeArrivalSeq(nextSeq);

      const wasDeleted = deletedReturnNodeIdsRef.current.has(prev.id);
      deletedReturnNodeIdsRef.current.clear();

      if (
        !wasDeleted &&
        isDocumentSession &&
        prev.tree.sessionId === tree.sessionId &&
        activeNodeId === tree.rootId
      ) {
        const sourceTree = prev.tree.nodes[prev.id] ? prev.tree : tree;
        const path = computeTreePath(sourceTree, prev.id, activeNodeId);
        const returnChildId = resolveReturnOriginChildId(path);
        const returnChild = returnChildId ? (tree.nodes[returnChildId] ?? prev.tree.nodes[returnChildId]) : undefined;
        if (returnChild?.originSelectionId) {
          setReturnOriginHint({
            sessionId: effectiveSessionId,
            targetNodeId: activeNodeId,
            selectionId: returnChild.originSelectionId,
            nonce: nextSeq,
          });
        } else {
          setReturnOriginHint(null);
        }
      } else {
        setReturnOriginHint(null);
      }

      prevNodeRef.current = { id: activeNodeId, tree };
    } else {
      prevNodeRef.current = { id: activeNodeId, tree };
    }
  }, [activeNodeId, effectiveSessionId, isDocumentSession, tree, startDeckTransition]);

  const desiredOriginSpec = useMemo(() => {
    if (!isDocumentSession || urlSelectionId || activeUrlRestoredSelection?.anchor.kind === "snapshot") return null;
    if (activeNodeId === tree.rootId) {
      if (
        returnOriginHint &&
        returnOriginHint.sessionId === effectiveSessionId &&
        returnOriginHint.targetNodeId === activeNodeId
      ) {
        return {
          selectionId: returnOriginHint.selectionId,
          key: `return:${returnOriginHint.nonce}:${returnOriginHint.selectionId}`,
        };
      }
      return null;
    }
    const childOriginId = tree.nodes[activeNodeId]?.originSelectionId;
    if (!childOriginId) return null;
    return {
      selectionId: childOriginId,
      key: `child:${nodeArrivalSeq}:${activeNodeId}:${childOriginId}`,
    };
  }, [
    activeNodeId,
    activeUrlRestoredSelection,
    effectiveSessionId,
    isDocumentSession,
    nodeArrivalSeq,
    returnOriginHint,
    tree.nodes,
    tree.rootId,
    urlSelectionId,
  ]);

  const desiredOriginCacheKey = desiredOriginSpec ? `${effectiveSessionId}:${desiredOriginSpec.selectionId}` : null;
  const resolvedOriginSelection = useMemo<ResearchSelectionRecord | null>(() => {
    if (!desiredOriginCacheKey) return null;
    const cached = selectionCacheRef.current.get(desiredOriginCacheKey);
    if (cached) return cached;
    if (fetchedOriginSelection?.cacheKey === desiredOriginCacheKey) {
      return fetchedOriginSelection.selection;
    }
    return null;
  }, [desiredOriginCacheKey, fetchedOriginSelection]);

  useEffect(() => {
    if (
      !desiredOriginSpec ||
      !desiredOriginCacheKey ||
      !effectiveSessionId ||
      selectionCacheRef.current.has(desiredOriginCacheKey) ||
      typeof api.getResearchSelection !== "function"
    ) {
      return;
    }
    let stale = false;
    api.getResearchSelection(effectiveSessionId, desiredOriginSpec.selectionId).then(
      (selection) => {
        if (stale) return;
        selectionCacheRef.current.set(desiredOriginCacheKey, selection);
        setFetchedOriginSelection({ cacheKey: desiredOriginCacheKey, selection });
      },
      () => {
        // Unresolvable origin selection degrades quietly without disrupting reading.
      },
    );
    return () => {
      stale = true;
    };
  }, [api, desiredOriginCacheKey, desiredOriginSpec, effectiveSessionId]);

  const activeOriginHint = useMemo<DocumentOriginHint | null>(() => {
    if (!desiredOriginSpec || !resolvedOriginSelection) return null;
    if (resolvedOriginSelection.sessionId !== effectiveSessionId) return null;
    if (resolvedOriginSelection.anchor.kind !== "snapshot") return null;
    return { key: desiredOriginSpec.key, selection: resolvedOriginSelection };
  }, [desiredOriginSpec, effectiveSessionId, resolvedOriginSelection]);

  const handleTransitionComplete = useCallback((id: number) => {
    setTransition((current) => (current?.id === id ? null : current));
  }, []);

  // Preview query param helpers (guarded by !effectiveSettingsOpen per G13).
  const clearPreviewQueryParams = useCallback(
    (includeSel: boolean) => {
      if (effectiveSettingsOpen) return;
      const next = new URLSearchParams(searchParams);
      let changed = false;
      for (const key of PREVIEW_LOCATE_PARAM_KEYS) {
        if (next.has(key)) {
          next.delete(key);
          changed = true;
        }
      }
      if (includeSel && next.has("sel")) {
        next.delete("sel");
        changed = true;
      }
      if (changed) {
        setSearchParams(next, { replace: true });
      }
    },
    [effectiveSettingsOpen, searchParams, setSearchParams],
  );

  // Unified `?previewSnapshot=` interception across the whole session (including document child nodes!).
  useEffect(() => {
    if (!urlPreviewSnapshot) {
      setPreviewAttachment((current) => (current?.source === "url" ? null : current));
      return;
    }
    // Wait until session ownership is known before mounting AttachmentSplitReader on cold child links (G6).
    if (!resolvedSessionId) return;
    if (isDocumentSession) {
      if (!docView) return;
      if (docCurrentContent && urlPreviewSnapshot === docCurrentContent.id) {
        setPreviewAttachment((current) => (current?.source === "url" ? null : current));
        setActiveLeftTab("document");
        if (docHasCompletedTranslation && displayMode === "original") {
          handleChangeDisplayMode("translated");
        }
        ensureLeftPaneVisible();
        if (!effectiveSettingsOpen && searchParams.has("previewSnapshot")) {
          const next = new URLSearchParams(searchParams);
          next.delete("previewSnapshot");
          setSearchParams(next, { replace: true });
        }
        return;
      }
      if (docOriginalContent && docHasCompletedTranslation && urlPreviewSnapshot === docOriginalContent.id) {
        setPreviewAttachment((current) => (current?.source === "url" ? null : current));
        setActiveLeftTab("document");
        handleChangeDisplayMode("original");
        ensureLeftPaneVisible();
        if (!effectiveSettingsOpen && searchParams.has("previewSnapshot")) {
          const next = new URLSearchParams(searchParams);
          next.delete("previewSnapshot");
          setSearchParams(next, { replace: true });
        }
        return;
      }
      const matched = sessionMetaMatchesActiveNode
        ? sessionMeta?.attachments?.find((item) => item.contentSnapshotId === urlPreviewSnapshot)
        : undefined;
      setPreviewAttachment((current) =>
        current &&
        current.sessionId === resolvedSessionId &&
        current.snapshotId === urlPreviewSnapshot &&
        current.source === "url"
          ? current
          : {
              sessionId: resolvedSessionId,
              snapshotId: urlPreviewSnapshot,
              title: matched?.fileName ?? "历史版本快照",
              sizeBytes: matched?.size,
              archived: sessionMetaMatchesActiveNode ? sessionMeta?.sessionArchived : undefined,
              source: "url",
            },
      );
      setActiveLeftTab("attachment");
      ensureLeftPaneVisible();
      return;
    }

    // Ordinary chat session: right-side AttachmentSplitReader.
    const matched = sessionMetaMatchesActiveNode
      ? sessionMeta?.attachments?.find((item) => item.contentSnapshotId === urlPreviewSnapshot)
      : undefined;
    setPreviewAttachment((current) => {
      if (
        current &&
        current.sessionId === resolvedSessionId &&
        current.snapshotId === urlPreviewSnapshot &&
        current.source === "url" &&
        (current.title || !matched?.fileName) &&
        (current.sizeBytes !== undefined || matched?.size === undefined) &&
        current.archived === ((sessionMetaMatchesActiveNode ? sessionMeta?.sessionArchived : undefined) ?? current.archived)
      ) {
        return current;
      }
      return {
        sessionId: resolvedSessionId,
        snapshotId: urlPreviewSnapshot,
        title: current?.snapshotId === urlPreviewSnapshot ? (current.title ?? matched?.fileName) : matched?.fileName,
        sizeBytes: current?.snapshotId === urlPreviewSnapshot ? (current.sizeBytes ?? matched?.size) : matched?.size,
        archived:
          (sessionMetaMatchesActiveNode ? sessionMeta?.sessionArchived : undefined) ??
          (current?.snapshotId === urlPreviewSnapshot ? current.archived : undefined),
        source: "url",
      };
    });
  }, [
    displayMode,
    docCurrentContent,
    docHasCompletedTranslation,
    docOriginalContent,
    docView,
    effectiveSettingsOpen,
    ensureLeftPaneVisible,
    handleChangeDisplayMode,
    isDocumentSession,
    resolvedSessionId,
    searchParams,
    sessionMeta?.attachments,
    sessionMeta?.sessionArchived,
    sessionMetaMatchesActiveNode,
    setSearchParams,
    urlPreviewSnapshot,
  ]);

  const prevPreviewSessionRef = useRef(effectiveSessionId);
  useEffect(() => {
    if (prevPreviewSessionRef.current !== effectiveSessionId) {
      prevPreviewSessionRef.current = effectiveSessionId;
      if (!urlPreviewSnapshot) {
        setPreviewAttachment(null);
        setActiveLeftTab("document");
      }
    }
  }, [effectiveSessionId, urlPreviewSnapshot]);

  const closePreviewAttachment = useCallback(() => {
    const hadUrlPreview = Boolean(searchParams.get("previewSnapshot"));
    const closingSnapshotId = activePreviewAttachment?.snapshotId;
    setPreviewAttachment(null);
    setActiveLeftTab("document");
    if (
      hadUrlPreview ||
      (closingSnapshotId &&
        urlRestoredSelection?.anchor.kind === "snapshot" &&
        urlRestoredSelection.anchor.contentSnapshotId === closingSnapshotId)
    ) {
      setUrlRestoredSelection(null);
    }
    if (hadUrlPreview || PREVIEW_LOCATE_PARAM_KEYS.some((key) => searchParams.has(key))) {
      clearPreviewQueryParams(hadUrlPreview);
    }
  }, [activePreviewAttachment?.snapshotId, clearPreviewQueryParams, searchParams, urlRestoredSelection]);

  const handleOpenHistoricalSnapshot = useCallback(
    (snapshotId: string, selectionId: string) => {
      setPreviewAttachment({
        sessionId: effectiveSessionId,
        snapshotId,
        title: "历史版本快照",
        archived: sessionMetaMatchesActiveNode ? sessionMeta?.sessionArchived : undefined,
        selectionId,
        source: "local",
      });
      setActiveLeftTab("attachment");
      ensureLeftPaneVisible();
    },
    [effectiveSessionId, ensureLeftPaneVisible, sessionMeta?.sessionArchived, sessionMetaMatchesActiveNode],
  );

  const handlePreviewMaterial = useCallback(
    (snapshotId: string, title?: string, sizeBytes?: number, archived?: boolean) => {
      if (isDocumentSession) {
        if (docCurrentContent && snapshotId === docCurrentContent.id) {
          ensureLeftPaneVisible();
          setActiveLeftTab("document");
          if (docHasCompletedTranslation && displayMode === "original") {
            handleChangeDisplayMode("translated");
          }
          docPaneRef.current?.focusDocument();
          return;
        }
        if (docOriginalContent && snapshotId === docOriginalContent.id) {
          ensureLeftPaneVisible();
          setActiveLeftTab("document");
          if (docHasCompletedTranslation) {
            handleChangeDisplayMode("original");
          }
          docPaneRef.current?.focusDocument();
          return;
        }
        if (urlPreviewSnapshot && urlPreviewSnapshot !== snapshotId) {
          clearPreviewQueryParams(true);
        }
        setPreviewAttachment({ sessionId: effectiveSessionId, snapshotId, title, sizeBytes, archived, source: "local" });
        setActiveLeftTab("attachment");
        ensureLeftPaneVisible();
        return;
      }

      if (urlPreviewSnapshot && urlPreviewSnapshot !== snapshotId) {
        clearPreviewQueryParams(true);
      }
      setPreviewAttachment({ sessionId: effectiveSessionId, snapshotId, title, sizeBytes, archived, source: "local" });
    },
    [
      clearPreviewQueryParams,
      displayMode,
      docCurrentContent,
      docHasCompletedTranslation,
      docOriginalContent,
      effectiveSessionId,
      ensureLeftPaneVisible,
      handleChangeDisplayMode,
      isDocumentSession,
      urlPreviewSnapshot,
    ],
  );

  const handleLoadedAttachmentTitle = useCallback(
    (snapshotId: string, title: string, attachmentId?: string) => {
      setPreviewAttachment((current) => {
        if (!current || current.snapshotId !== snapshotId) return current;
        const resolvedTitle =
          docView && attachmentId && attachmentId === docView.document.attachmentId ? "历史版本快照" : title;
        return current.title !== resolvedTitle ? { ...current, title: resolvedTitle } : current;
      });
    },
    [docView],
  );

  // Unique top-level SelectionSurface + CitationQuestionEditor + MarkNoteEditor (G4, G8).
  const [selectionActivityNonce, setSelectionActivityNonce] = useState(0);
  const bumpSelectionActivity = useCallback(() => {
    setSelectionActivityNonce((count) => count + 1);
  }, []);

  const citations = useSelectionCitation({
    sessionId: effectiveSessionId,
    nodeId: activeNodeId,
    draftScope: activeNodeId,
  });
  const marks = useSelectionMark({
    sessionId: effectiveSessionId,
    nodeId: activeNodeId,
    snapshotOwnerNodeId: docView?.document.rootNodeId ?? effectiveSessionId,
  });

  const [citationEditor, setCitationEditor] = useState<{ id: string; rect: SelectionRect } | null>(null);
  const [markEditor, setMarkEditor] = useState<{
    rect: SelectionRect;
    text: string;
    pending: Promise<MarkResult | null>;
  } | null>(null);
  const [flashingCitationId, setFlashingCitationId] = useState<string | null>(null);
  const flashTimerRef = useRef<number | null>(null);
  const jumpRafRef = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current);
      if (jumpRafRef.current !== null) window.cancelAnimationFrame(jumpRafRef.current);
    },
    [],
  );

  const editingCitationIndex = citations.cards.findIndex((card) => card.id === citationEditor?.id);
  const editingCitation = editingCitationIndex >= 0 ? citations.cards[editingCitationIndex] : undefined;

  useEffect(() => {
    setCitationEditor(null);
    setMarkEditor(null);
  }, [activeNodeId]);

  const handleCite = useCallback(
    (anchor: ResearchSelectionAnchor, text: string, rect: SelectionRect) => {
      bumpSelectionActivity();
      let sourceTitle: string | undefined;
      if (anchor.kind === "snapshot") {
        if (activePreviewAttachment && anchor.contentSnapshotId === activePreviewAttachment.snapshotId) {
          sourceTitle = activePreviewAttachment.title ?? "附件材料";
        } else if (docDisplaySnapshot && anchor.contentSnapshotId === docDisplaySnapshot.id) {
          sourceTitle = docDisplaySnapshot.title;
        } else {
          sourceTitle =
            (sessionMetaMatchesActiveNode
              ? sessionMeta?.attachments?.find((a) => a.contentSnapshotId === anchor.contentSnapshotId)?.fileName
              : undefined) ??
            docDisplaySnapshot?.title ??
            "附件材料";
        }
      }
      const id = citations.capture(anchor, text, sourceTitle);
      setCitationEditor({ id, rect });
      // D2: citing from left document while right chat is collapsed auto-expands right pane on desktop.
      if (isDocumentSession && anchor.kind === "snapshot" && !isCompactViewport && docLayoutMode === "doc-only") {
        changeDocLayoutMode("split");
      }
    },
    [
      activePreviewAttachment,
      bumpSelectionActivity,
      changeDocLayoutMode,
      citations,
      docDisplaySnapshot,
      docLayoutMode,
      isCompactViewport,
      isDocumentSession,
      sessionMeta?.attachments,
      sessionMetaMatchesActiveNode,
    ],
  );

  const handleMark = useCallback(
    (anchor: ResearchSelectionAnchor, text: string, rect: SelectionRect) => {
      bumpSelectionActivity();
      setMarkEditor({ rect, text, pending: marks.mark(anchor, text) });
    },
    [bumpSelectionActivity, marks],
  );

  async function saveMarkNote(note: string): Promise<void> {
    const editor = markEditor;
    setMarkEditor(null);
    const result = await editor?.pending;
    if (result && note.trim()) await marks.saveNote(result.itemId, note);
  }

  const handleExplain = useCallback(
    (anchor: ResearchSelectionAnchor, _text: string, rect: SelectionRect) => {
      bumpSelectionActivity();
      if (anchor.kind === "snapshot") {
        docPaneRef.current?.explainSelection(anchor, rect);
        return;
      }
      chatExplainSelectionRef.current?.(anchor, rect);
    },
    [bumpSelectionActivity],
  );

  const jumpToCitation = useCallback(
    (cardId: string) => {
      const card = citations.cards.find((item) => item.id === cardId);
      let needsReveal = false;
      if (isDocumentSession && card?.anchor.kind === "snapshot") {
        const targetTab: DocumentLeftTab =
          activePreviewAttachment && card.anchor.contentSnapshotId === activePreviewAttachment.snapshotId
            ? "attachment"
            : "document";
        const leftWasHidden =
          (!isCompactViewport && docLayoutModeRef.current === "chat-only") ||
          (isCompactViewport && activeSegmentedPane === "chat");
        if (leftWasHidden || activeLeftTab !== targetTab) {
          needsReveal = true;
        }
        ensureLeftPaneVisible();
        setActiveLeftTab(targetTab);
      } else if (isDocumentSession && card?.anchor.kind === "message" && isChatHiddenRef.current) {
        needsReveal = true;
        ensureRightPaneVisible();
      }

      if (jumpRafRef.current !== null) {
        window.cancelAnimationFrame(jumpRafRef.current);
        jumpRafRef.current = null;
      }

      const locatePin = () => {
        const selector = `[data-cite-pin-id="${CSS.escape(cardId)}"]`;
        const pinEl =
          docPaneRef.current?.findCitationPin(cardId) ??
          chatScrollHelpersRef.current?.findCitationPin(cardId) ??
          document.querySelector<HTMLElement>(`[data-testid="attachment-split-reader"] ${selector}`);
        if (!pinEl || pinEl.closest(".is-pane-hidden, [data-pane-hidden='true'], .is-hidden")) return false;
        const r = pinEl.getBoundingClientRect();
        if (r.width === 0 && r.height === 0) return false;
        pinEl.scrollIntoView({ behavior: reducedMotion ? "auto" : "smooth", block: "center" });
        if (!reducedMotion) {
          if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current);
          setFlashingCitationId(cardId);
          flashTimerRef.current = window.setTimeout(() => {
            setFlashingCitationId((cur) => (cur === cardId ? null : cur));
          }, 1200);
        }
        const refreshed = pinEl.getBoundingClientRect();
        const box = refreshed.width > 0 || refreshed.height > 0 ? refreshed : r;
        setCitationEditor({ id: cardId, rect: { top: box.top, bottom: box.bottom, left: box.left, right: box.right } });
        return true;
      };

      const attemptWithRetry = (remaining: number) => {
        if (locatePin() || remaining <= 0) return;
        jumpRafRef.current = window.requestAnimationFrame(() => {
          jumpRafRef.current = null;
          attemptWithRetry(remaining - 1);
        });
      };

      if (needsReveal) {
        jumpRafRef.current = window.requestAnimationFrame(() => {
          jumpRafRef.current = null;
          attemptWithRetry(3);
        });
      } else {
        attemptWithRetry(2);
      }
    },
    [
      activeLeftTab,
      activePreviewAttachment,
      activeSegmentedPane,
      citations.cards,
      ensureLeftPaneVisible,
      ensureRightPaneVisible,
      isCompactViewport,
      isDocumentSession,
      reducedMotion,
    ],
  );

  // In-place citation source locate inside document sessions (G8: zero kicking child users back to root!).
  const handleLocateSelection = useCallback(
    (selection: ResearchSelectionRecord): boolean => {
      if (isDocumentSession && selection.anchor.kind === "snapshot") {
        const snapshotId = selection.anchor.contentSnapshotId;
        ensureLeftPaneVisible();
        if (docCurrentContent && snapshotId === docCurrentContent.id) {
          setActiveLeftTab("document");
          if (docHasCompletedTranslation && displayMode === "original") {
            handleChangeDisplayMode("translated");
          }
          docPaneRef.current?.locateSelection(selection);
          return true;
        }
        if (docOriginalContent && docHasCompletedTranslation && snapshotId === docOriginalContent.id) {
          setActiveLeftTab("document");
          handleChangeDisplayMode("original");
          docPaneRef.current?.locateSelection(selection);
          return true;
        }
        const matched = sessionMetaMatchesActiveNode
          ? sessionMeta?.attachments?.find((item) => item.contentSnapshotId === snapshotId)
          : undefined;
        setPreviewAttachment({
          sessionId: effectiveSessionId,
          snapshotId,
          title: matched?.fileName ?? "历史版本快照",
          sizeBytes: matched?.size,
          archived: sessionMetaMatchesActiveNode ? sessionMeta?.sessionArchived : undefined,
          selectionId: selection.id,
          source: "local",
        });
        setActiveLeftTab("attachment");
        return true;
      }

      if (selection.anchor.kind === "message") {
        const targetNodeId = selection.nodeId ?? selection.sessionId;
        if (isDocumentSession) {
          ensureRightPaneVisible();
        }
        if (targetNodeId === activeNodeId && chatScrollHelpersRef.current) {
          chatScrollHelpersRef.current.locateSelection(selection);
          return true;
        }
        const href = backRouteForSelection(
          selection,
          undefined,
          resolvedDocumentId ? { documentId: resolvedDocumentId, currentSnapshotId: docCurrentContent?.id } : undefined,
        );
        navigateToNode(targetNodeId, { href });
        return true;
      }

      return false;
    },
    [
      activeNodeId,
      displayMode,
      docCurrentContent,
      docHasCompletedTranslation,
      docOriginalContent,
      ensureLeftPaneVisible,
      ensureRightPaneVisible,
      handleChangeDisplayMode,
      isDocumentSession,
      navigateToNode,
      resolvedDocumentId,
      sessionMeta?.attachments,
      sessionMeta?.sessionArchived,
      sessionMetaMatchesActiveNode,
    ],
  );

  const sessionArchived = Boolean(sessionMetaMatchesActiveNode && sessionMeta?.sessionArchived);
  const activeTreeNode = tree.nodes[activeNodeId];
  const activeDepth = getDepth(tree, activeNodeId);
  const parentNode = activeTreeNode?.parentId ? tree.nodes[activeTreeNode.parentId] : undefined;
  const parentDepth = parentNode ? getDepth(tree, parentNode.id) : 0;
  const allTreeNodes = useMemo(() => getAllNodesInOrder(tree), [tree]);
  const nodeIndex = Math.max(1, allTreeNodes.findIndex((entry) => entry.id === activeNodeId) + 1);

  const isDocSplitDesktop = isDocumentSession && !isCompactViewport && docLayoutMode === "split";

  const rightHeaderFoldControl =
    isDocumentSession && !isCompactViewport ? (
      docLayoutMode === "chat-only" ? (
        <button
          type="button"
          className="tool-chip-btn doc-pane-expand-btn"
          aria-label="展开文档栏"
          title="展开左侧文档栏"
          onClick={() => changeDocLayoutMode("split")}
        >
          <Icon name="dock-left" size={14} />
          <span>文档</span>
        </button>
      ) : docLayoutMode === "split" ? (
        <button
          type="button"
          className="tool-icon-btn doc-header-icon-btn"
          aria-label="收起问答栏"
          title="收起问答栏，纯读文档"
          onClick={() => changeDocLayoutMode("doc-only")}
        >
          <Icon name="dock-right" size={15} />
        </button>
      ) : null
    ) : null;

  const overlays = (
    <>
      {!sessionArchived && effectiveSessionId ? (
        <SelectionSurface
          sessionId={effectiveSessionId}
          onCite={handleCite}
          onMark={handleMark}
          onSelectionActivity={bumpSelectionActivity}
          acceptsAnchor={(anchor) => {
            if (anchor.kind === "message") return true;
            if (!isDocumentSession) return true;
            if (docDisplaySnapshot && anchor.contentSnapshotId === docDisplaySnapshot.id) return true;
            if (activePreviewAttachment && anchor.contentSnapshotId === activePreviewAttachment.snapshotId) return true;
            return false;
          }}
          canExplainAnchor={(anchor) => {
            if (anchor.kind === "message") return true;
            return Boolean(
              isDocumentSession &&
                docCurrentContent &&
                anchor.kind === "snapshot" &&
                anchor.contentSnapshotId === docCurrentContent.id &&
                effectiveDocDisplayMode !== "original",
            );
          }}
          onExplain={handleExplain}
        />
      ) : null}

      {citationEditor && editingCitation ? (
        <CitationQuestionEditor
          key={citationEditor.id}
          rect={citationEditor.rect}
          question={editingCitation.question}
          index={editingCitationIndex >= 0 ? editingCitationIndex + 1 : undefined}
          sourceTitle={editingCitation.sourceTitle}
          excerpt={editingCitation.text}
          onRemove={() => citations.remove(citationEditor.id)}
          onChange={(value) => citations.editQuestion(citationEditor.id, value)}
          onClose={() => setCitationEditor(null)}
        />
      ) : null}

      {markEditor ? (
        <MarkNoteEditor
          rect={markEditor.rect}
          selectedText={markEditor.text}
          existingNote={markEditor.pending}
          onAutoCollapse={() => setMarkEditor(null)}
          onSaveNote={(note) => void saveMarkNote(note)}
        />
      ) : null}
    </>
  );

  return (
    <FolderDeckWorkspace
      tree={tree}
      activeNodeId={activeNodeId}
      workspaceKind={isDocumentSession ? "document" : "chat"}
      docLayoutMode={docLayoutMode}
      isCompactViewport={isCompactViewport}
      activeSegmentedPane={activeSegmentedPane}
      onSelectSegmentedPane={changeSegmentedPane}
      stageRef={stageRef}
      splitOpen={!isDocumentSession && Boolean(activePreviewAttachment)}
      geometrySyncKey={`${resolvedDocumentId ?? "chat"}:${docLayoutMode}:${isCompactViewport ? activeSegmentedPane : "desktop"}`}
      onNavigate={(id) => {
        if (isDocumentSession) ensureRightPaneVisible();
        navigateToNode(id);
      }}
      onPrefetchNode={prefetchNode}
      overlays={overlays}
      leftPane={
        isDocumentSession && resolvedDocumentId
          ? ({ leftRailHost, widthStore, isHidden, isSolo }) => (
              <DocumentReadingPane
                key={resolvedDocumentId}
                ref={docPaneRef}
                documentId={resolvedDocumentId}
                docSession={docSession}
                activeNodeId={activeNodeId}
                archived={sessionArchived}
                displayMode={displayMode}
                onChangeDisplayMode={handleChangeDisplayMode}
                previewAttachment={activePreviewAttachment}
                activeLeftTab={activeLeftTab}
                onSelectLeftTab={(tab) => {
                  docPaneRef.current?.captureScrollTop();
                  setActiveLeftTab(tab);
                }}
                onClosePreviewAttachment={closePreviewAttachment}
                onOpenHistoricalSnapshot={handleOpenHistoricalSnapshot}
                onLoadedAttachmentTitle={handleLoadedAttachmentTitle}
                leftRailHost={leftRailHost}
                widthStore={isSolo ? widthStore : undefined}
                isCompactViewport={isCompactViewport}
                isHidden={isHidden}
                isSolo={isSolo}
                settingsOpen={effectiveSettingsOpen}
                citations={citations.cards}
                flashingCitationId={flashingCitationId}
                onOpenCitationEditor={(id, rect) => setCitationEditor({ id, rect })}
                selectionActivityNonce={selectionActivityNonce}
                urlSelectionId={urlSelectionId}
                urlSelectionSettled={!urlSelectionId || urlSelectionResolvedForId === urlSelectionId}
                urlPreviewSnapshot={urlPreviewSnapshot}
                restoredSelection={activeUrlRestoredSelection}
                originHint={activeOriginHint}
                onCollapseLeftPane={docLayoutMode === "split" ? () => changeDocLayoutMode("chat-only") : undefined}
                onExpandRightPane={docLayoutMode === "doc-only" ? () => changeDocLayoutMode("split") : undefined}
                onDropFiles={(files) => uploadMaterialsRef.current?.(files)}
                onChildGrown={handleDocumentChildGrown}
              />
            )
          : undefined
      }
      rightPane={
        !isDocumentSession && activePreviewAttachment ? (
          <AttachmentSplitReader
            sessionId={effectiveSessionId}
            nodeId={activeNodeId}
            snapshotId={activePreviewAttachment.snapshotId}
            selectionId={activePreviewAttachment.selectionId}
            fallbackTitle={activePreviewAttachment.title}
            sizeBytes={activePreviewAttachment.sizeBytes}
            archived={activePreviewAttachment.archived ?? sessionArchived}
            documentCurrentSnapshotId={
              sessionMetaMatchesActiveNode ? sessionMeta?.readingDocumentCurrentSnapshotId : undefined
            }
            documentAttachmentId={sessionMetaMatchesActiveNode ? sessionMeta?.readingDocumentAttachmentId : undefined}
            sessionTasks={sessionMetaMatchesActiveNode ? sessionMeta?.tasks : undefined}
            sessionMessages={sessionMetaMatchesActiveNode ? sessionMeta?.messages : undefined}
            citations={citations.cards}
            flashingCitationId={flashingCitationId}
            onOpenCitationEditor={(id, rect) => setCitationEditor({ id, rect })}
            dismissRestoreSignal={selectionActivityNonce}
            onClose={closePreviewAttachment}
            onLoadedTitle={handleLoadedAttachmentTitle}
          />
        ) : null
      }
    >
      {({ stageWidth, leftRailHost, widthStore, compactTabs }) => (
        <>
          {parentNode ? (
            <div
              className="folder-card folder-card--parent"
              data-live-card="parent"
              data-node-id={parentNode.id}
              data-depth={parentDepth}
            >
              <FolderTab
                role="parent"
                label={parentNode.tabLabel}
                depth={parentDepth}
                layout={computeTabLayout(parentDepth, stageWidth)}
                compact={compactTabs}
                nodeKind={parentNode.nodeKind}
                onClick={() => navigateToNode(parentNode.id)}
                onPrefetch={() => prefetchNode(parentNode.id)}
              />
              <div className="folder-body folder-body--backdrop" aria-hidden="true">
                <div className="riffle-sheet-head">
                  <span className="riffle-sheet-title">{parentNode.title}</span>
                </div>
              </div>
            </div>
          ) : null}

          <FolderDeckTransitionLayer
            transition={transition}
            stageWidth={stageWidth}
            stageRef={stageRef}
            verticalOnlyParent={isDocSplitDesktop}
            compactTabs={compactTabs}
            onComplete={handleTransitionComplete}
          />

          <NodeChatPage
            key={activeNodeId}
            nodeId={activeNodeId}
            routeDocumentId={urlDocumentId}
            isDocumentSession={isDocumentSession}
            readingDocumentOverride={docView?.document}
            isHidden={isChatHidden}
            settingsOpen={effectiveSettingsOpen}
            compactTabs={compactTabs}
            headerExtraActions={rightHeaderFoldControl}
            tree={tree}
            activeDepth={activeDepth}
            nodeIndex={nodeIndex}
            totalNodes={Math.max(1, allTreeNodes.length)}
            stageWidth={stageWidth}
            turnRailHost={leftRailHost}
            cardWidthStore={widthStore}
            isDeckTransitioning={transition !== null}
            onViewSync={handleViewSync}
            onRefreshTree={nodeTree.refresh}
            onNavigateToNode={navigateToNode}
            onChildCreatedAndNavigate={handleChildCreatedAndNavigate}
            onNodeSubtreeDeleted={handleNodeSubtreeDeleted}
            onPrefetchNode={prefetchNode}
            previewingSnapshotId={activePreviewAttachment?.snapshotId}
            onPreviewMaterial={handlePreviewMaterial}
            onRegisterUploadMaterials={registerUploadMaterials}
            onRegisterExplainSelection={registerExplainSelection}
            onRegisterScrollHelpers={registerScrollHelpers}
            onLocateSelection={handleLocateSelection}
            citations={citations}
            citationEditorOpen={Boolean(citationEditor && editingCitation)}
            flashingCitationId={flashingCitationId}
            onOpenCitationEditor={(id, rect) => setCitationEditor({ id, rect })}
            onJumpToCitation={jumpToCitation}
            dismissRestoreSignal={selectionActivityNonce}
          />
        </>
      )}
    </FolderDeckWorkspace>
  );
}
