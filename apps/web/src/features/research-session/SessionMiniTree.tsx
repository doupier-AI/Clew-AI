import { useEffect, useMemo, useState, type CSSProperties, type ReactNode } from "react";
import {
  computeBranchVisibleRows,
  computeParallelBranchGroups,
  computeTreePath,
  formatForkOriginSummary,
  getAllNodesInOrder,
  getBranchDepth,
  MINI_TREE_COLLAPSED_WIDTH,
  type ParallelBranchGroup,
  type SessionTree,
  type VisibleTreeRow,
} from "./folder-deck-utils";

export interface SessionMiniTreeProps {
  tree: SessionTree;
  activeNodeId: string;
  expandedFolds: ReadonlySet<string>;
  expandAll: boolean;
  shiftX?: number;
  onToggleExpandAll: () => void;
  onExpandBranch: (parentId: string) => void;
  onNavigate: (nodeId: string) => void;
  onPrefetchNode?: (nodeId: string) => void;
}

const ROW_HEIGHT = 27;
const MAIN_RAIL_BASE_X = 12;
const FORK_RAIL_OFFSET_X = 14;
const FORK_RAIL_BASE_X = MAIN_RAIL_BASE_X + FORK_RAIL_OFFSET_X; // 26px
const RAIL_MAX_X = 48;
const EXPANDED_RAIL_WIDTH = 42;
const EXPANDED_MAX_X = 36;

interface BranchSectionLayout {
  group: ParallelBranchGroup;
  rows: VisibleTreeRow[];
  startGlobalRowIndex: number;
  expandedDotX: (depth: number) => number;
  collapsedDotX: (depth: number) => number;
  collapsedBaseX: number;
}

function buildCurvedOrOrthoPath(
  px: number,
  py: number,
  cx: number,
  cy: number,
  variant: "parent-child" | "fork-branch-out",
): string {
  if (variant === "fork-branch-out") {
    // Branch out horizontally from the real source row into the parallel fork track,
    // then drop cleanly down along the independent right-side track.
    const dx = cx - px;
    const dy = cy - py;
    const r = Math.min(4, Math.abs(dx) / 2, Math.abs(dy) / 2);
    if (r > 1 && dx > 0 && dy > 0) {
      return `M ${px} ${py} L ${cx - r} ${py} Q ${cx} ${py} ${cx} ${py + r} L ${cx} ${cy}`;
    }
    return `M ${px} ${py} L ${cx} ${py} L ${cx} ${cy}`;
  }
  const dx = cx - px;
  const curveR = Math.min(5, Math.abs(dx) / 2, Math.abs(cy - py) / 2);
  if (curveR > 1 && dx > 0) {
    return `M ${px} ${py} L ${px} ${cy - curveR} Q ${px} ${cy} ${px + curveR} ${cy} L ${cx} ${cy}`;
  }
  return `M ${px} ${py} L ${px} ${cy} L ${cx} ${cy}`;
}

/**
 * Card-anchored compact right-edge session node tree (S3 parallel branch elevation):
 * - Collapsed (56px): mainline on x=12px; forks branch horizontally (+14px -> x=26px+)
 *   into dedicated parallel slate-blue tracks with zero overflow or crossing.
 * - Expanded (fixed 280px, zero hover jitter): peer-level branch filter pills
 *   `[全部 | 主线 | ⑂ 分支...]` on top; each branch renders at `depth = 0` with full title width.
 */
export function SessionMiniTree({
  tree,
  activeNodeId,
  expandedFolds,
  expandAll,
  shiftX = 0,
  onToggleExpandAll,
  onExpandBranch,
  onNavigate,
  onPrefetchNode,
}: SessionMiniTreeProps) {
  const allNodes = useMemo(() => getAllNodesInOrder(tree), [tree]);
  const projection = useMemo(() => computeParallelBranchGroups(tree), [tree]);
  const activeBranchId = projection.branchIdByNodeId[activeNodeId] ?? "main";

  const [selectedBranch, setSelectedBranch] = useState<string>("all");

  // Reset branch filter when switching sessions or when all forks disappear.
  useEffect(() => {
    setSelectedBranch("all");
  }, [tree.sessionId]);

  useEffect(() => {
    if (!projection.hasForks) {
      if (selectedBranch !== "all") setSelectedBranch("all");
      return;
    }
    if (selectedBranch === "all") return;
    const exists = projection.groups.some((g) => g.id === selectedBranch);
    if (!exists || selectedBranch !== activeBranchId) {
      // Keep the active node visible whenever navigation crosses into another branch.
      if (!exists) setSelectedBranch("all");
    }
  }, [projection, selectedBranch, activeBranchId]);

  // Also reset filter to "all" if the user navigates (e.g. via breadcrumb/parent tab) to a node outside the filtered branch.
  useEffect(() => {
    setSelectedBranch((current) => {
      if (current === "all") return current;
      const owningBranch = projection.branchIdByNodeId[activeNodeId];
      return owningBranch && owningBranch !== current ? "all" : current;
    });
  }, [activeNodeId, projection.branchIdByNodeId]);

  const effectiveFilter = projection.hasForks ? selectedBranch : "all";
  const visibleGroups = useMemo(() => {
    if (effectiveFilter === "all") return projection.groups;
    const match = projection.groups.find((g) => g.id === effectiveFilter);
    return match ? [match] : projection.groups;
  }, [projection.groups, effectiveFilter]);

  // Ensure fork source anchor rows remain visible in "all" view so parallel rails connect to their real origin row.
  const forkSourceIds = useMemo(() => {
    if (!projection.hasForks || effectiveFilter !== "all") return undefined;
    const ids = new Set<string>();
    for (const fork of projection.forks) {
      if (fork.sourceNodeId) ids.add(fork.sourceNodeId);
    }
    return ids;
  }, [projection.hasForks, projection.forks, effectiveFilter]);

  const sections = useMemo<BranchSectionLayout[]>(() => {
    const showParallelRails = projection.hasForks && effectiveFilter === "all";
    const forkCount = projection.forks.length;
    const forkTrackStep = forkCount > 1 ? Math.min(6, Math.floor(18 / (forkCount - 1))) : 0;

    let runningRowIndex = 0;
    let forkIdx = 0;

    return visibleGroups.map((group) => {
      const rows = computeBranchVisibleRows(
        tree,
        group,
        activeNodeId,
        expandedFolds,
        expandAll,
        forkSourceIds,
      );
      const startGlobalRowIndex = runningRowIndex;
      runningRowIndex += rows.length;

      const maxDepth = rows.reduce((max, row) => Math.max(max, row.depth), 0);
      const expandedStepX =
        maxDepth <= 3 ? 7 : Math.max(2, Math.floor((EXPANDED_MAX_X - MAIN_RAIL_BASE_X) / maxDepth));
      const expandedDotX = (depth: number) =>
        Math.min(EXPANDED_MAX_X, MAIN_RAIL_BASE_X + depth * expandedStepX);

      let collapsedBaseX = MAIN_RAIL_BASE_X;
      let collapsedDotX: (depth: number) => number;

      if (!showParallelRails) {
        const singleStepX =
          maxDepth <= 4 ? 8 : Math.max(2, Math.floor((RAIL_MAX_X - 2 - MAIN_RAIL_BASE_X) / maxDepth));
        collapsedDotX = (depth: number) =>
          Math.min(RAIL_MAX_X - 2, MAIN_RAIL_BASE_X + depth * singleStepX);
      } else if (group.kind === "main") {
        // Keep mainline neatly within [12, 22] so the right parallel fork track at >= 26px never collides.
        const mainStepX = maxDepth <= 2 ? 4 : Math.max(2, Math.floor(10 / maxDepth));
        collapsedDotX = (depth: number) => Math.min(22, MAIN_RAIL_BASE_X + depth * mainStepX);
      } else {
        const trackX = Math.min(44, FORK_RAIL_BASE_X + forkIdx * forkTrackStep);
        collapsedBaseX = trackX;
        forkIdx += 1;
        const forkBudget = Math.max(4, RAIL_MAX_X - trackX);
        const forkStepX =
          maxDepth <= 2 ? Math.min(5, Math.floor(forkBudget / Math.max(1, maxDepth))) : Math.max(2, Math.floor(forkBudget / maxDepth));
        collapsedDotX = (depth: number) => Math.min(RAIL_MAX_X, trackX + depth * forkStepX);
      }

      return {
        group,
        rows,
        startGlobalRowIndex,
        expandedDotX,
        collapsedDotX,
        collapsedBaseX,
      };
    });
  }, [
    projection.hasForks,
    projection.forks.length,
    effectiveFilter,
    visibleGroups,
    tree,
    activeNodeId,
    expandedFolds,
    expandAll,
    forkSourceIds,
  ]);

  const totalCollapsedRows = useMemo(
    () => sections.reduce((sum, sec) => sum + sec.rows.length, 0),
    [sections],
  );
  const totalCollapsedHeight = Math.max(ROW_HEIGHT, totalCollapsedRows * ROW_HEIGHT);

  // Lookup collapsed coordinates by nodeId so fork roots can draw horizontal branch-out connectors from their real source row.
  const collapsedNodeCoord = useMemo(() => {
    const map = new Map<string, { x: number; y: number }>();
    for (const sec of sections) {
      sec.rows.forEach((row, localIdx) => {
        if (row.type !== "node") return;
        const globalIdx = sec.startGlobalRowIndex + localIdx;
        map.set(row.id, {
          x: sec.collapsedDotX(row.depth),
          y: globalIdx * ROW_HEIGHT + ROW_HEIGHT / 2,
        });
      });
    }
    return map;
  }, [sections]);

  return (
    <aside
      className={`mini-tree${projection.hasForks ? " mini-tree--has-forks" : ""}`}
      style={{ "--mini-tree-shift-x": `${shiftX}px` } as CSSProperties}
      aria-label="当前会话节点树"
      data-has-forks={projection.hasForks ? "true" : "false"}
      data-branch-filter={effectiveFilter}
    >
      <div className="mini-tree__head">
        <span className="mini-tree__label">节点树</span>
        <div className="mini-tree__head-actions">
          <button
            type="button"
            className={`mini-tree__mode-btn${expandAll ? " is-active" : ""}`}
            aria-pressed={expandAll}
            onClick={onToggleExpandAll}
          >
            {expandAll ? "聚焦分支" : "全部展开"}
          </button>
          <span className="mini-tree__count">{allNodes.length} 节点</span>
        </div>
      </div>

      {projection.hasForks ? (
        <div className="mini-tree__branch-pills" role="tablist" aria-label="平行分支切换">
          <button
            type="button"
            role="tab"
            aria-selected={effectiveFilter === "all"}
            data-branch-filter="all"
            className={`mini-tree__branch-pill${effectiveFilter === "all" ? " is-selected" : ""}`}
            onClick={() => setSelectedBranch("all")}
          >
            全部
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={effectiveFilter === "main"}
            data-branch-filter="main"
            className={`mini-tree__branch-pill${effectiveFilter === "main" ? " is-selected" : ""}${activeBranchId === "main" ? " is-current-branch" : ""}`}
            onClick={() => setSelectedBranch("main")}
          >
            主线
            {activeBranchId === "main" ? <span className="mini-tree__branch-pill-dot" aria-hidden="true" /> : null}
          </button>
          {projection.forks.map((fork) => {
            const isSelected = effectiveFilter === fork.id;
            const isCurrentBranch = activeBranchId === fork.id;
            return (
              <button
                key={fork.id}
                type="button"
                role="tab"
                aria-selected={isSelected}
                data-branch-filter={fork.id}
                title={`⑂ ${fork.label}（${formatForkOriginSummary(fork)}）`}
                className={`mini-tree__branch-pill mini-tree__branch-pill--fork${isSelected ? " is-selected" : ""}${isCurrentBranch ? " is-current-branch" : ""}`}
                onClick={() => setSelectedBranch(fork.id)}
              >
                <span className="mini-tree__branch-pill-glyph" aria-hidden="true">⑂</span>
                <span className="mini-tree__branch-pill-label">{fork.label}</span>
                {isCurrentBranch ? <span className="mini-tree__branch-pill-dot" aria-hidden="true" /> : null}
              </button>
            );
          })}
        </div>
      ) : null}

      <div className="mini-tree__body">
        {/* Collapsed-state full parallel rail SVG (width 56px); fades out seamlessly on hover/focus-within */}
        <svg
          className="mini-tree__svg mini-tree__rail-svg"
          width={MINI_TREE_COLLAPSED_WIDTH}
          height={totalCollapsedHeight}
          viewBox={`0 0 ${MINI_TREE_COLLAPSED_WIDTH} ${totalCollapsedHeight}`}
          aria-hidden="true"
        >
          {sections.map((sec) => {
            const isForkGroup = sec.group.kind === "fork";
            const edges: ReactNode[] = [];

            // Draw horizontal branch-out connector from real source row into this fork's parallel track.
            if (isForkGroup && effectiveFilter === "all" && sec.rows.length > 0) {
              const forkRootRow = sec.rows[0]!;
              const sourceCoord = sec.group.sourceNodeId
                ? collapsedNodeCoord.get(sec.group.sourceNodeId)
                : undefined;
              const rootY = sec.startGlobalRowIndex * ROW_HEIGHT + ROW_HEIGHT / 2;
              const rootX = sec.collapsedBaseX;
              if (sourceCoord) {
                const highlight =
                  forkRootRow.type === "node" && (forkRootRow.isCurrent || forkRootRow.isAncestor);
                const pathD = buildCurvedOrOrthoPath(
                  sourceCoord.x,
                  sourceCoord.y,
                  rootX,
                  rootY,
                  "fork-branch-out",
                );
                edges.push(
                  <path
                    key={`rail-fork-${sec.group.id}`}
                    d={pathD}
                    fill="none"
                    stroke={highlight ? "var(--fork-edge-active, #4b7088)" : "var(--fork-edge, #6f91a6)"}
                    strokeWidth="1.5"
                    strokeDasharray="2.5 2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    data-edge-kind="fork"
                    data-fork-source={sec.group.sourceNodeId}
                    data-fork-target={sec.group.rootNodeId}
                  />,
                );
              }
            }

            // Draw intra-branch parent-child edges along the branch's collapsed track.
            sec.rows.forEach((row, localIdx) => {
              if (row.parentRowIndex < 0) return;
              const parentRow = sec.rows[row.parentRowIndex];
              if (!parentRow) return;
              const px = sec.collapsedDotX(parentRow.depth);
              const py = (sec.startGlobalRowIndex + row.parentRowIndex) * ROW_HEIGHT + ROW_HEIGHT / 2;
              const cx = sec.collapsedDotX(row.depth);
              const cy = (sec.startGlobalRowIndex + localIdx) * ROW_HEIGHT + ROW_HEIGHT / 2;
              const highlight = row.type === "node" && (row.isAncestor || row.isCurrent);
              const stroke = isForkGroup
                ? highlight
                  ? "var(--fork-edge-active, #4b7088)"
                  : "var(--fork-edge, #6f91a6)"
                : highlight
                  ? "#6e7172"
                  : "#cfd5d9";
              edges.push(
                <path
                  key={row.type === "node" ? `rail-edge-${row.id}` : `rail-fold-${row.parentId}`}
                  d={buildCurvedOrOrthoPath(px, py, cx, cy, "parent-child")}
                  fill="none"
                  stroke={stroke}
                  strokeWidth="1.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  data-edge-kind="parent-child"
                />,
              );
            });

            return edges;
          })}
        </svg>

        <div className="mini-tree__sections">
          {sections.map((sec) => {
            const isForkGroup = sec.group.kind === "fork";
            const sectionHeight = Math.max(ROW_HEIGHT, sec.rows.length * ROW_HEIGHT);
            const showBranchMeta = projection.hasForks && isForkGroup;

            return (
              <div
                key={sec.group.id}
                className={`mini-tree__section${isForkGroup ? " mini-tree__section--fork" : " mini-tree__section--main"}`}
                data-branch-section={sec.group.id}
                data-branch-kind={sec.group.kind}
              >
                {showBranchMeta ? (
                  <div
                    className="mini-tree__branch-meta"
                    data-branch-origin-id={sec.group.sourceNodeId}
                    title={`⑂ ${formatForkOriginSummary(sec.group)}`}
                  >
                    <span className="mini-tree__branch-meta-glyph" aria-hidden="true">⑂</span>
                    <span className="mini-tree__branch-meta-text">{formatForkOriginSummary(sec.group)}</span>
                  </div>
                ) : null}

                <div className="mini-tree__section-body">
                  {/* Expanded-state per-section SVG: always rooted at depth=0 so titles never crush and never misalign with section headers */}
                  <svg
                    className="mini-tree__svg mini-tree__section-svg"
                    width={EXPANDED_RAIL_WIDTH}
                    height={sectionHeight}
                    viewBox={`0 0 ${EXPANDED_RAIL_WIDTH} ${sectionHeight}`}
                    aria-hidden="true"
                  >
                    {sec.rows.map((row, localIdx) => {
                      if (row.parentRowIndex < 0) return null;
                      const parentRow = sec.rows[row.parentRowIndex];
                      if (!parentRow) return null;
                      const px = sec.expandedDotX(parentRow.depth);
                      const py = row.parentRowIndex * ROW_HEIGHT + ROW_HEIGHT / 2;
                      const cx = sec.expandedDotX(row.depth);
                      const cy = localIdx * ROW_HEIGHT + ROW_HEIGHT / 2;
                      const highlight = row.type === "node" && (row.isAncestor || row.isCurrent);
                      const stroke = isForkGroup
                        ? highlight
                          ? "var(--fork-edge-active, #4b7088)"
                          : "var(--fork-edge, #6f91a6)"
                        : highlight
                          ? "#6e7172"
                          : "#cfd5d9";
                      return (
                        <path
                          key={row.type === "node" ? `sec-edge-${row.id}` : `sec-fold-${row.parentId}`}
                          d={buildCurvedOrOrthoPath(px, py, cx, cy, "parent-child")}
                          fill="none"
                          stroke={stroke}
                          strokeWidth="1.5"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          data-edge-kind="parent-child"
                        />
                      );
                    })}
                  </svg>

                  <div className="mini-tree__rows">
                    {sec.rows.map((row) => {
                      const collapsedX = sec.collapsedDotX(row.depth);
                      const expandedX = sec.expandedDotX(row.depth);
                      const dotStyle = {
                        "--dot-x-collapsed": `${collapsedX}px`,
                        "--dot-x-expanded": `${expandedX}px`,
                      } as CSSProperties;

                      if (row.type === "fold") {
                        return (
                          <button
                            key={`fold-${row.parentId}`}
                            type="button"
                            className="tree-row tree-row--fold"
                            title={`一键展开此分支全部 ${row.count} 个后代节点`}
                            aria-label={`展开 ${row.count} 个折叠子节点`}
                            onClick={(event) => {
                              event.stopPropagation();
                              onExpandBranch(row.parentId);
                            }}
                          >
                            <span className="tree-row__rail">
                              <span className="tree-row__badge-mini" style={dotStyle}>
                                +{row.count}
                              </span>
                            </span>
                            <span className="tree-row__title">一键展开此分支 ({row.count})</span>
                          </button>
                        );
                      }

                      let hopLabel = "";
                      if (!row.isCurrent) {
                        const navPath = computeTreePath(tree, activeNodeId, row.id);
                        if (navPath.up.length === 1 && navPath.down.length === 0) hopLabel = "父卡";
                        else if (navPath.up.length === 0 && navPath.down.length === 1)
                          hopLabel = row.isFork ? "分支" : "子卡";
                        else if (navPath.up.length === 1 && navPath.down.length === 1)
                          hopLabel = row.isFork ? "分支" : "兄弟";
                        else if (navPath.totalSteps > 4) hopLabel = `${navPath.totalSteps}步`;
                        else if (navPath.totalSteps > 0) hopLabel = `跨${navPath.totalSteps}步`;
                      }

                      return (
                        <button
                          key={row.id}
                          type="button"
                          className={`tree-row${row.isFork ? " tree-row--fork" : ""}${isForkGroup ? " tree-row--in-fork" : ""}${row.isCurrent ? " is-current" : ""}${row.isAncestor ? " is-ancestor" : ""}`}
                          data-tree-node-id={row.id}
                          data-node-kind={row.nodeKind}
                          data-branch-depth={row.depth}
                          aria-current={row.isCurrent ? "location" : undefined}
                          onClick={() => onNavigate(row.id)}
                          onPointerEnter={
                            !row.isCurrent && onPrefetchNode ? () => onPrefetchNode(row.id) : undefined
                          }
                          onFocus={
                            !row.isCurrent && onPrefetchNode ? () => onPrefetchNode(row.id) : undefined
                          }
                        >
                          <span className="tree-row__rail">
                            {row.isFork ? (
                              <span className="tree-row__fork-icon" style={dotStyle} aria-hidden="true">
                                ⑂
                              </span>
                            ) : (
                              <span className="tree-row__dot" style={dotStyle} />
                            )}
                          </span>
                          <span className="tree-row__title">{row.title}</span>
                          {hopLabel ? <span className="tree-row__hop">{hopLabel}</span> : null}
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </aside>
  );
}

/** Narrow-screen top deck bar displaying current session title + "节点 X/N" pill. */
export function MobileDeckBar({
  tree,
  activeNodeId,
  onOpenSheet,
}: {
  tree: SessionTree;
  activeNodeId: string;
  onOpenSheet: () => void;
}) {
  const allNodes = useMemo(() => getAllNodesInOrder(tree), [tree]);
  const curIdx = Math.max(
    1,
    allNodes.findIndex((n) => n.id === activeNodeId) + 1,
  );
  return (
    <div className="mobile-deck-bar">
      <span className="mobile-deck-bar__title">{tree.sessionTitle}</span>
      <button
        type="button"
        className="mobile-tree-pill"
        aria-label={`打开节点树（当前第 ${curIdx} / ${Math.max(1, allNodes.length)} 节点）`}
        onClick={onOpenSheet}
      >
        <span className="mobile-tree-pill__dot" aria-hidden="true" />
        <span>
          节点 {curIdx}/{Math.max(1, allNodes.length)}
        </span>
      </button>
    </div>
  );
}

/** Narrow-screen bottom sheet showing peer-level mainline & parallel fork branches. */
export function MobileTreeSheet({
  open,
  tree,
  activeNodeId,
  onClose,
  onNavigate,
}: {
  open: boolean;
  tree: SessionTree;
  activeNodeId: string;
  onClose: () => void;
  onNavigate: (nodeId: string) => void;
}) {
  const allNodes = useMemo(() => getAllNodesInOrder(tree), [tree]);
  const projection = useMemo(() => computeParallelBranchGroups(tree), [tree]);
  const activeBranchId = projection.branchIdByNodeId[activeNodeId] ?? "main";
  const [selectedBranch, setSelectedBranch] = useState<string>("all");

  useEffect(() => {
    if (!open) setSelectedBranch("all");
  }, [open, tree.sessionId]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const effectiveFilter = projection.hasForks ? selectedBranch : "all";
  const visibleGroups =
    effectiveFilter === "all"
      ? projection.groups
      : projection.groups.filter((g) => g.id === effectiveFilter);

  return (
    <>
      <div className="sheet-scrim" aria-hidden="true" onClick={onClose} />
      <div className="mobile-tree-sheet" role="dialog" aria-modal="true" aria-label="会话节点树">
        <div className="mobile-tree-sheet__head">
          <span>会话节点树 · {allNodes.length} 节点</span>
          <button
            type="button"
            className="mobile-tree-sheet__close"
            aria-label="关闭节点树"
            onClick={onClose}
          >
            关闭
          </button>
        </div>

        {projection.hasForks ? (
          <div className="mobile-tree-sheet__pills" role="tablist" aria-label="平行分支切换">
            <button
              type="button"
              role="tab"
              aria-selected={effectiveFilter === "all"}
              className={`mini-tree__branch-pill${effectiveFilter === "all" ? " is-selected" : ""}`}
              onClick={() => setSelectedBranch("all")}
            >
              全部
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={effectiveFilter === "main"}
              className={`mini-tree__branch-pill${effectiveFilter === "main" ? " is-selected" : ""}${activeBranchId === "main" ? " is-current-branch" : ""}`}
              onClick={() => setSelectedBranch("main")}
            >
              主线
            </button>
            {projection.forks.map((fork) => (
              <button
                key={fork.id}
                type="button"
                role="tab"
                aria-selected={effectiveFilter === fork.id}
                className={`mini-tree__branch-pill mini-tree__branch-pill--fork${effectiveFilter === fork.id ? " is-selected" : ""}${activeBranchId === fork.id ? " is-current-branch" : ""}`}
                onClick={() => setSelectedBranch(fork.id)}
              >
                <span className="mini-tree__branch-pill-glyph" aria-hidden="true">⑂</span>
                <span className="mini-tree__branch-pill-label">{fork.label}</span>
              </button>
            ))}
          </div>
        ) : null}

        <div className="mobile-tree-sheet__list">
          {visibleGroups.map((group) => {
            const isForkGroup = group.kind === "fork";
            return (
              <div
                key={group.id}
                className={`mobile-tree-section${isForkGroup ? " mobile-tree-section--fork" : ""}`}
                data-mobile-branch-section={group.id}
              >
                {projection.hasForks ? (
                  <div className="mobile-tree-section__head">
                    {isForkGroup ? (
                      <>
                        <span className="mobile-tree-section__glyph" aria-hidden="true">⑂</span>
                        <span className="mobile-tree-section__meta">{formatForkOriginSummary(group)}</span>
                      </>
                    ) : (
                      <span className="mobile-tree-section__meta">主线</span>
                    )}
                  </div>
                ) : null}

                {group.nodeIds.map((nodeId) => {
                  const n = tree.nodes[nodeId];
                  if (!n) return null;
                  const localDepth = getBranchDepth(tree, group, n.id);
                  const isCurrent = n.id === activeNodeId;
                  const isFork = n.nodeKind === "fork";
                  return (
                    <button
                      key={n.id}
                      type="button"
                      className={`mobile-tree-row${isFork ? " mobile-tree-row--fork" : ""}${isForkGroup ? " mobile-tree-row--in-fork" : ""}${isCurrent ? " is-current" : ""}`}
                      data-node-kind={n.nodeKind}
                      data-branch-depth={localDepth}
                      style={{ paddingLeft: `${12 + Math.min(8, localDepth) * 14}px` }}
                      aria-current={isCurrent ? "location" : undefined}
                      onClick={() => {
                        onClose();
                        onNavigate(n.id);
                      }}
                    >
                      {isFork ? (
                        <span className="mobile-tree-row__fork-icon" aria-hidden="true">⑂</span>
                      ) : (
                        <span className="mobile-tree-row__dot" aria-hidden="true" />
                      )}
                      <span className="mobile-tree-row__title">
                        {group.kind === "main" && localDepth === 0
                          ? `根卡 · ${tree.sessionTitle}`
                          : isFork
                            ? n.tabLabel
                            : `L${localDepth + 1} · ${n.tabLabel}`}
                      </span>
                    </button>
                  );
                })}
              </div>
            );
          })}
        </div>
      </div>
    </>
  );
}
