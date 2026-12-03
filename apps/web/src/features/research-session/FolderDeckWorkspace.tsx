import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type RefObject,
} from "react";
import { DeckResizeHandles } from "./DeckResizeHandles";
import { MobileDeckBar, MobileTreeSheet, SessionMiniTree } from "./SessionMiniTree";
import { useDeckCardWidth, type LiveCardWidthStore } from "./useDeckCardWidth";
import { useDocSplitRatio } from "./useDocSplitRatio";
import {
  CARD_WIDTH_MIN,
  expandSubtreeRecursively,
  loadMiniTreeExpandAll,
  MINI_TREE_EXPANDED_WIDTH,
  saveMiniTreeExpandAll,
  type SessionTree,
} from "./folder-deck-utils";

export type DocLayoutMode = "split" | "doc-only" | "chat-only";
export type DocSegmentedPane = "doc" | "chat";

export interface FolderDeckWorkspaceRenderProps {
  stageWidth: number;
  stageRef: RefObject<HTMLDivElement | null>;
  leftRailHost: HTMLDivElement | null;
  widthStore: LiveCardWidthStore;
  cardWidthPx: number;
  compactTabs: boolean;
  closeMobileTree: () => void;
}

export interface FolderDeckWorkspaceLeftPaneRenderProps {
  leftRailHost: HTMLDivElement | null;
  widthStore: LiveCardWidthStore;
  cardWidthPx: number;
  isHidden: boolean;
  isSolo: boolean;
}

export interface FolderDeckWorkspaceProps {
  tree: SessionTree;
  activeNodeId: string;
  viewportClassName?: string;
  /** Workspace session kind: ordinary chat vs persistent dual-column document reading session. */
  workspaceKind?: "chat" | "document";
  /** Desktop (>=1160px) 3-state layout mode for document sessions. */
  docLayoutMode?: DocLayoutMode;
  /** Compact (<1160px) segmented switcher mode for document sessions. */
  isCompactViewport?: boolean;
  /** Active segmented tab when `workspaceKind === "document"` and `isCompactViewport` is true. */
  activeSegmentedPane?: DocSegmentedPane;
  onSelectSegmentedPane?: (pane: DocSegmentedPane) => void;
  /** Optional external ref for `.deck-stage` (e.g. for live card snapshot capture before navigation). */
  stageRef?: RefObject<HTMLDivElement | null>;
  /** Ordinary-chat 50/50 split mode active (when an attachment split reader is open on the right). */
  splitOpen?: boolean;
  /** Persistent left reading & materials pane for document sessions. */
  leftPane?: (props: FolderDeckWorkspaceLeftPaneRenderProps) => ReactNode;
  /** Optional split right pane rendered inside `.deck-split-stage` (ordinary-chat attachment preview). */
  rightPane?: ReactNode;
  /** Optional extra overlays (unique top-level SelectionSurface, CitationQuestionEditor, MarkNoteEditor). */
  overlays?: ReactNode;
  /** Optional key that triggers geometry re-measurement when active content changes. */
  geometrySyncKey?: string;
  onNavigate: (nodeId: string) => void;
  onPrefetchNode?: (nodeId: string) => void;
  children: (props: FolderDeckWorkspaceRenderProps) => ReactNode;
}

/**
 * Unified workspace layout & geometry shell for both ordinary chat and document reading sessions.
 * Preserves a single stable React Fiber slot for the right/center folder-card deck across all
 * transitions (cold child load, ordinary chat, dual-column split, doc-only, chat-only, and <1160px segmented).
 */
export function FolderDeckWorkspace({
  tree,
  activeNodeId,
  viewportClassName,
  workspaceKind = "chat",
  docLayoutMode = "split",
  isCompactViewport = false,
  activeSegmentedPane = "doc",
  onSelectSegmentedPane,
  stageRef: externalStageRef,
  splitOpen = false,
  leftPane,
  rightPane,
  overlays,
  geometrySyncKey,
  onNavigate,
  onPrefetchNode,
  children,
}: FolderDeckWorkspaceProps) {
  const splitStageRef = useRef<HTMLDivElement>(null);
  const docClusterRef = useRef<HTMLDivElement>(null);
  const chatClusterRef = useRef<HTMLDivElement>(null);
  const internalStageRef = useRef<HTMLDivElement>(null);
  const stageRef = externalStageRef ?? internalStageRef;
  const geometryRafRef = useRef<number | null>(null);

  const [docLeftRailHost, setDocLeftRailHost] = useState<HTMLDivElement | null>(null);
  const docLeftRailHostRef = useCallback((el: HTMLDivElement | null) => {
    setDocLeftRailHost((current) => (current === el ? current : el));
  }, []);

  const [chatLeftRailHost, setChatLeftRailHost] = useState<HTMLDivElement | null>(null);
  const chatLeftRailHostRef = useCallback((el: HTMLDivElement | null) => {
    setChatLeftRailHost((current) => (current === el ? current : el));
  }, []);

  const isDocument = workspaceKind === "document";
  const isDocSegmented = isDocument && isCompactViewport;
  const isDocSplitDesktop = isDocument && !isCompactViewport && docLayoutMode === "split";
  const isDocOnlyDesktop = isDocument && !isCompactViewport && docLayoutMode === "doc-only";
  const isChatOnlyDesktop = isDocument && !isCompactViewport && docLayoutMode === "chat-only";
  const isDocHidden = isDocument && (isChatOnlyDesktop || (isDocSegmented && activeSegmentedPane === "chat"));
  const isChatHidden = isDocument && (isDocOnlyDesktop || (isDocSegmented && activeSegmentedPane === "doc"));
  const ordinarySplitOpen = !isDocument && splitOpen;

  const showChatResizeHandles = !isDocSplitDesktop && !ordinarySplitOpen && !isChatHidden && !isDocSegmented;
  const showDocResizeHandles = isDocOnlyDesktop;

  const miniTreePlacement: "split-stage" | "doc-cluster" | "chat-cluster" | "none" = isDocSplitDesktop
    ? "split-stage"
    : isDocOnlyDesktop || (isDocSegmented && activeSegmentedPane === "doc")
      ? "doc-cluster"
      : ordinarySplitOpen
        ? "none"
        : "chat-cluster";

  // Persist expand-all choice & local branch folds across intra-session node jumps.
  const [treeExpandAll, setTreeExpandAll] = useState<boolean>(() => loadMiniTreeExpandAll() ?? false);
  const [expandedFolds, setExpandedFolds] = useState<Set<string>>(() => new Set());
  const [mobileTreeOpen, setMobileTreeOpen] = useState(false);
  const lastSessionForTreeRef = useRef(tree.sessionId);

  useEffect(() => {
    if (lastSessionForTreeRef.current !== tree.sessionId) {
      lastSessionForTreeRef.current = tree.sessionId;
      setExpandedFolds(new Set());
    }
  }, [tree.sessionId]);

  const closeMobileTree = useCallback(() => {
    setMobileTreeOpen(false);
  }, []);

  const handleToggleExpandAll = useCallback(() => {
    setTreeExpandAll((prev) => {
      const next = !prev;
      saveMiniTreeExpandAll(next);
      if (!next) setExpandedFolds(new Set());
      return next;
    });
  }, []);

  const handleExpandBranch = useCallback(
    (parentId: string) => {
      setExpandedFolds((prev) => {
        const next = new Set(prev);
        expandSubtreeRecursively(tree, parentId, next);
        return next;
      });
    },
    [tree],
  );

  const handleNavigate = useCallback(
    (targetId: string) => {
      setMobileTreeOpen(false);
      onNavigate(targetId);
    },
    [onNavigate],
  );

  // Stage width & MiniTree overflow shift measurement.
  const [stageWidth, setStageWidth] = useState<number>(CARD_WIDTH_MIN);
  const [miniTreeShiftX, setMiniTreeShiftX] = useState(0);
  const resizingRefProxy = useRef<{ current: boolean }>({ current: false });
  const docResizingRefProxy = useRef<{ current: boolean }>({ current: false });
  const splitDraggingRefProxy = useRef<{ current: boolean }>({ current: false });

  const syncGeometry = useCallback(() => {
    if (
      resizingRefProxy.current.current ||
      docResizingRefProxy.current.current ||
      splitDraggingRefProxy.current.current
    ) {
      return;
    }
    const stageEl = stageRef.current;
    if (stageEl && stageEl.clientWidth > 0) {
      setStageWidth((current) => (current === stageEl.clientWidth ? current : stageEl.clientWidth));
    }
    if (typeof window === "undefined") return;
    const anchorEl =
      miniTreePlacement === "split-stage"
        ? splitStageRef.current
        : miniTreePlacement === "doc-cluster"
          ? docClusterRef.current
          : chatClusterRef.current;
    const anchorGap = miniTreePlacement === "split-stage" ? 14 : 18;
    if (anchorEl) {
      const rect = anchorEl.getBoundingClientRect();
      const overflowPx =
        rect.width > 0
          ? Math.max(0, Math.ceil(rect.right + anchorGap + MINI_TREE_EXPANDED_WIDTH - (window.innerWidth - 12)))
          : 0;
      setMiniTreeShiftX((current) => (current === overflowPx ? current : overflowPx));
    }
  }, [miniTreePlacement, stageRef]);

  const scheduleSyncGeometry = useCallback(() => {
    if (
      resizingRefProxy.current.current ||
      docResizingRefProxy.current.current ||
      splitDraggingRefProxy.current.current ||
      geometryRafRef.current !== null
    ) {
      return;
    }
    geometryRafRef.current = window.requestAnimationFrame(() => {
      geometryRafRef.current = null;
      syncGeometry();
    });
  }, [syncGeometry]);

  const chatWidth = useDeckCardWidth({
    clusterRef: chatClusterRef,
    disabled: !showChatResizeHandles,
    onCommit: scheduleSyncGeometry,
  });
  resizingRefProxy.current = chatWidth.resizingRef;

  const docWidth = useDeckCardWidth({
    clusterRef: docClusterRef,
    disabled: !showDocResizeHandles,
    onCommit: scheduleSyncGeometry,
  });
  docResizingRefProxy.current = docWidth.resizingRef;

  const docSplit = useDocSplitRatio({
    splitStageRef,
    disabled: !isDocSplitDesktop,
    onCommit: scheduleSyncGeometry,
  });
  splitDraggingRefProxy.current = docSplit.draggingRef;

  useLayoutEffect(() => {
    syncGeometry();
  }, [
    syncGeometry,
    chatWidth.cardWidthPx,
    docWidth.cardWidthPx,
    docSplit.splitRatio,
    ordinarySplitOpen,
    isDocSplitDesktop,
    isDocOnlyDesktop,
    isChatOnlyDesktop,
    isDocSegmented,
    activeSegmentedPane,
    geometrySyncKey,
  ]);

  useEffect(() => {
    const stageEl = stageRef.current;
    const splitEl = splitStageRef.current;
    const docEl = docClusterRef.current;
    if ((!stageEl && !splitEl && !docEl) || typeof window === "undefined") return;
    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(() => scheduleSyncGeometry());
      if (stageEl) observer.observe(stageEl);
      if (splitEl) observer.observe(splitEl);
      if (docEl) observer.observe(docEl);
    }
    window.addEventListener("resize", scheduleSyncGeometry);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", scheduleSyncGeometry);
      if (geometryRafRef.current !== null) {
        window.cancelAnimationFrame(geometryRafRef.current);
        geometryRafRef.current = null;
      }
    };
  }, [scheduleSyncGeometry, stageRef, geometrySyncKey, isDocument]);

  const miniTreeNode = (
    <SessionMiniTree
      tree={tree}
      activeNodeId={activeNodeId}
      expandedFolds={expandedFolds}
      expandAll={treeExpandAll}
      shiftX={miniTreeShiftX}
      onToggleExpandAll={handleToggleExpandAll}
      onExpandBranch={handleExpandBranch}
      onNavigate={handleNavigate}
      onPrefetchNode={onPrefetchNode}
    />
  );

  const viewportClasses = [
    "folder-deck-viewport",
    viewportClassName,
    isDocument ? "doc-deck-viewport" : "",
    isDocSplitDesktop ? "folder-deck-viewport--keep-mini-tree folder-deck-viewport--doc-split" : "",
    isDocSegmented ? "folder-deck-viewport--doc-segmented" : "",
  ]
    .filter(Boolean)
    .join(" ");

  const splitStageClasses = [
    "deck-split-stage",
    ordinarySplitOpen ? "is-split-open" : "",
    isDocSplitDesktop ? "is-doc-split" : "",
    docSplit.dragging ? "is-split-dragging" : "",
  ]
    .filter(Boolean)
    .join(" ");

  const splitStageStyle = isDocSplitDesktop
    ? ({ "--doc-split-ratio": docSplit.splitRatio.toFixed(4) } as CSSProperties)
    : undefined;

  const docColumnClasses = [
    "doc-reading-column",
    isDocOnlyDesktop ? "deck-cluster doc-reading-column--solo" : "",
    isDocSegmented ? "doc-reading-column--segmented" : "",
    docWidth.resizingWidth ? "is-resizing" : "",
    isDocHidden ? "is-pane-hidden" : "",
  ]
    .filter(Boolean)
    .join(" ");

  const chatClusterClasses = [
    "deck-cluster",
    isDocument ? "doc-chat-column" : "",
    isChatOnlyDesktop ? "doc-chat-column--solo" : "",
    isDocSegmented ? "doc-chat-column--segmented" : "",
    chatWidth.resizingWidth ? "is-resizing" : "",
    isChatHidden ? "is-pane-hidden" : "",
  ]
    .filter(Boolean)
    .join(" ");

  const chatTurnRailHost =
    !isDocSplitDesktop && !isDocOnlyDesktop && !isDocSegmented ? chatLeftRailHost : null;
  const docTurnRailHost = isDocument && !isCompactViewport ? docLeftRailHost : null;

  return (
    <div
      className={viewportClasses}
      data-workspace-kind={workspaceKind}
      data-doc-layout={isDocument ? (isDocSegmented ? "segmented" : docLayoutMode) : undefined}
      data-doc-segmented={isDocSegmented ? "true" : undefined}
      data-doc-active-pane={isDocSegmented ? activeSegmentedPane : undefined}
    >
      <MobileDeckBar tree={tree} activeNodeId={activeNodeId} onOpenSheet={() => setMobileTreeOpen(true)} />

      {isDocSegmented && onSelectSegmentedPane ? (
        <div className="doc-segmented-bar" role="tablist" aria-label="文档与问答视图切换">
          <button
            type="button"
            role="tab"
            aria-selected={activeSegmentedPane === "doc"}
            className={`doc-segmented-bar__tab${activeSegmentedPane === "doc" ? " is-active" : ""}`}
            onClick={() => onSelectSegmentedPane("doc")}
          >
            文档
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeSegmentedPane === "chat"}
            className={`doc-segmented-bar__tab${activeSegmentedPane === "chat" ? " is-active" : ""}`}
            onClick={() => onSelectSegmentedPane("chat")}
          >
            问答
          </button>
        </div>
      ) : null}

      <div ref={splitStageRef} className={splitStageClasses} style={splitStageStyle}>
        {isDocument && leftPane ? (
          <div
            ref={docClusterRef}
            className={docColumnClasses}
            style={showDocResizeHandles ? ({ "--deck-card-width": `${docWidth.cardWidthPx}px` } as CSSProperties) : undefined}
            data-testid="doc-reading-column"
            data-pane-hidden={isDocHidden ? "true" : undefined}
          >
            <div className="deck-turn-rail" ref={docLeftRailHostRef} />

            <DeckResizeHandles
              cardWidthPx={docWidth.cardWidthPx}
              minWidthPx={docWidth.minWidthPx}
              maxWidthPx={docWidth.maxWidthPx}
              hidden={!showDocResizeHandles || !docWidth.canResize}
              onPointerDown={docWidth.handleResizePointerDown}
              onPointerMove={docWidth.handleResizePointerMove}
              onPointerEnd={docWidth.handleResizePointerEnd}
              onKeyDown={docWidth.handleResizeKeyDown}
              onDoubleClick={docWidth.handleResizeDoubleClick}
            />

            <div className="doc-reading-stage">
              {leftPane({
                leftRailHost: docTurnRailHost,
                widthStore: docWidth.widthStore,
                cardWidthPx: docWidth.cardWidthPx,
                isHidden: isDocHidden,
                isSolo: isDocOnlyDesktop,
              })}
            </div>

            {miniTreePlacement === "doc-cluster" ? miniTreeNode : null}
          </div>
        ) : null}

        {isDocSplitDesktop ? (
          <div
            className={`doc-split-divider${docSplit.dragging ? " is-dragging" : ""}`}
            data-testid="doc-split-divider"
            role="separator"
            tabIndex={0}
            aria-orientation="vertical"
            aria-label="调整文档与问答分栏比例"
            aria-valuemin={Math.round(docSplit.bounds.min * 100)}
            aria-valuemax={Math.round(docSplit.bounds.max * 100)}
            aria-valuenow={Math.round(docSplit.splitRatio * 100)}
            aria-valuetext={`文档占 ${Math.round(docSplit.splitRatio * 100)}%`}
            title="左右拖拽调整分栏比例，双击或按 Home 恢复 50/50"
            onPointerDown={docSplit.handleDividerPointerDown}
            onPointerMove={docSplit.handleDividerPointerMove}
            onPointerUp={docSplit.handleDividerPointerEnd}
            onPointerCancel={docSplit.handleDividerPointerEnd}
            onLostPointerCapture={docSplit.handleDividerPointerEnd}
            onKeyDown={docSplit.handleDividerKeyDown}
            onDoubleClick={docSplit.handleDividerDoubleClick}
          />
        ) : null}

        <div
          ref={chatClusterRef}
          className={chatClusterClasses}
          style={showChatResizeHandles ? ({ "--deck-card-width": `${chatWidth.cardWidthPx}px` } as CSSProperties) : undefined}
          data-testid={isDocument ? "doc-chat-column" : undefined}
          data-pane-hidden={isChatHidden ? "true" : undefined}
        >
          <div className="deck-turn-rail" ref={chatLeftRailHostRef} />

          <DeckResizeHandles
            cardWidthPx={chatWidth.cardWidthPx}
            minWidthPx={chatWidth.minWidthPx}
            maxWidthPx={chatWidth.maxWidthPx}
            hidden={!showChatResizeHandles || !chatWidth.canResize}
            onPointerDown={chatWidth.handleResizePointerDown}
            onPointerMove={chatWidth.handleResizePointerMove}
            onPointerEnd={chatWidth.handleResizePointerEnd}
            onKeyDown={chatWidth.handleResizeKeyDown}
            onDoubleClick={chatWidth.handleResizeDoubleClick}
          />

          <div className="deck-stage" ref={stageRef}>
            {children({
              stageWidth,
              stageRef,
              leftRailHost: chatTurnRailHost,
              widthStore: chatWidth.widthStore,
              cardWidthPx: chatWidth.cardWidthPx,
              compactTabs: isDocSplitDesktop,
              closeMobileTree,
            })}
          </div>

          {miniTreePlacement === "chat-cluster" ? miniTreeNode : null}
        </div>

        {!isDocument ? rightPane : null}
        {miniTreePlacement === "split-stage" ? miniTreeNode : null}
      </div>

      {overlays}

      <MobileTreeSheet
        open={mobileTreeOpen}
        tree={tree}
        activeNodeId={activeNodeId}
        onClose={closeMobileTree}
        onNavigate={handleNavigate}
      />
    </div>
  );
}
