import {
  resolveResearchNodeKind,
  type ResearchMessageRecord,
  type ResearchNodeForkOrigin,
  type ResearchNodeKind,
  type ResearchNodeRecord,
  type ResearchSessionNodeTreeItem,
} from "@clew/capture-contracts";
import { stableNodePath } from "../../app/paths";

export interface SessionTreeNode {
  id: string;
  parentId: string | null;
  nodeKind: ResearchNodeKind;
  tabLabel: string;
  title: string;
  originText?: string;
  originSelectionId?: string;
  forkOrigin?: ResearchNodeForkOrigin;
  children: string[];
}

export interface SessionTree {
  sessionId: string;
  rootId: string;
  sessionTitle: string;
  nodes: Record<string, SessionTreeNode>;
}

export interface BuildSessionTreeFallback {
  sessionId: string;
  sessionTitle?: string;
  activeNode?: ResearchNodeRecord;
  childNodes?: readonly ResearchNodeRecord[];
}

export interface TreePath {
  lca: string;
  up: string[];
  down: string[];
  totalSteps: number;
}

export interface TabLayout {
  left: number;
  maxWidth: number;
}

export type VisibleTreeRow =
  | {
      type: "node";
      id: string;
      depth: number;
      parentRowIndex: number;
      title: string;
      nodeKind: ResearchNodeKind;
      isFork: boolean;
      isCurrent: boolean;
      isAncestor: boolean;
    }
  | {
      type: "fold";
      parentId: string;
      depth: number;
      parentRowIndex: number;
      count: number;
    };

export interface TurnUnit {
  id: string;
  turnNumber: number;
  userMessage?: ResearchMessageRecord;
  assistantMessages: ResearchMessageRecord[];
  anchorMessageId: string;
}

export interface ParallelBranchGroup {
  /** Stable group id: "main" for root mainline, or the fork root node's id. */
  id: string;
  kind: "main" | "fork";
  /** Root node id of this branch (`tree.rootId` for mainline, fork node id for fork). */
  rootNodeId: string;
  /** Display label for branch pill & section header. */
  label: string;
  /** Node ids belonging to this branch in DFS order (excludes nested fork subtrees). */
  nodeIds: string[];
  /** Source node id this fork branched off from. */
  sourceNodeId?: string;
  /** Concise human-readable source node label (e.g. "根卡" or source node title). */
  sourceNodeLabel?: string;
  /** Inherited turn count captured in `forkOrigin`, when present. */
  forkedTurnCount?: number;
  /** Owning branch group id of the source node ("main" or parent fork group id). */
  parentBranchId?: string;
  /** Nesting level of fork-of-fork (0 for mainline, 1 for first-level fork, 2+ for nested fork). */
  forkLevel: number;
}

export interface ParallelBranchProjection {
  mainline: ParallelBranchGroup;
  forks: ParallelBranchGroup[];
  /** Deterministic order: [mainline, ...forks]. */
  groups: ParallelBranchGroup[];
  /** Lookup from nodeId -> owning branch group id. */
  branchIdByNodeId: Record<string, string>;
  hasForks: boolean;
}

export const CARD_WIDTH_MIN = 820;
export const CARD_WIDTH_NARROW_MIN = 440;
export const CARD_WIDTH_MAX = 1640;
export const MINI_TREE_COLLAPSED_WIDTH = 56;
export const MINI_TREE_EXPANDED_WIDTH = 280;
export const CARD_WIDTH_STORAGE_KEY = "clew.web.card-width-px";
export const MINI_TREE_EXPAND_STORAGE_KEY = "clew.web.mini-tree-expand-all";

export interface CardWidthBounds {
  min: number;
  max: number;
  defaultWidth: number;
}

/**
 * Resolve effective card-width bounds for the current stage width.
 * Wide desktops (>= 820px stage) preserve 820px–1640px verbatim; narrow desktops
 * (e.g. 961–1068px where sidebar + padding yield < 820px stage width) fit inside
 * the available stage while keeping handles interactive.
 */
export function resolveCardWidthBounds(availableStageWidth?: number | null): CardWidthBounds {
  const available = typeof availableStageWidth === "number" && Number.isFinite(availableStageWidth)
    ? Math.floor(availableStageWidth)
    : 0;
  if (available <= 0) {
    return { min: CARD_WIDTH_MIN, max: CARD_WIDTH_MAX, defaultWidth: CARD_WIDTH_MIN };
  }
  if (available >= CARD_WIDTH_MIN) {
    return {
      min: CARD_WIDTH_MIN,
      max: Math.min(CARD_WIDTH_MAX, available),
      defaultWidth: CARD_WIDTH_MIN,
    };
  }
  const max = Math.max(360, available);
  const min = Math.min(max, Math.max(CARD_WIDTH_NARROW_MIN, Math.round(max * 0.72)));
  return { min, max, defaultWidth: max };
}

export function clampCardWidth(px: number): number {
  if (!Number.isFinite(px)) return CARD_WIDTH_MIN;
  return Math.max(CARD_WIDTH_MIN, Math.min(CARD_WIDTH_MAX, Math.round(px)));
}

export function clampCardWidthToStage(px: number, availableStageWidth?: number | null): number {
  const bounds = resolveCardWidthBounds(availableStageWidth);
  if (!Number.isFinite(px)) return bounds.defaultWidth;
  return Math.max(bounds.min, Math.min(bounds.max, Math.round(px)));
}

export function cardWidthPercent(px: number, referenceWidth = CARD_WIDTH_MIN): number {
  const safeBase = Number.isFinite(referenceWidth) && referenceWidth > 0 ? referenceWidth : CARD_WIDTH_MIN;
  if (!Number.isFinite(px)) return Math.round((CARD_WIDTH_MIN / safeBase) * 100);
  const clamped = Math.max(360, Math.min(CARD_WIDTH_MAX, Math.round(px)));
  return Math.round((clamped / safeBase) * 100);
}

export function loadCardWidth(): number {
  if (typeof window === "undefined") return CARD_WIDTH_MIN;
  try {
    const raw = window.localStorage.getItem(CARD_WIDTH_STORAGE_KEY);
    if (!raw) return CARD_WIDTH_MIN;
    return clampCardWidth(Number(raw));
  } catch {
    return CARD_WIDTH_MIN;
  }
}

export function saveCardWidth(px: number): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(CARD_WIDTH_STORAGE_KEY, String(clampCardWidth(px)));
  } catch {
    // Ignore optional localStorage persistence failure.
  }
}

export function loadMiniTreeExpandAll(): boolean | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(MINI_TREE_EXPAND_STORAGE_KEY);
    if (raw === "true") return true;
    if (raw === "false") return false;
    return null;
  } catch {
    return null;
  }
}

export function saveMiniTreeExpandAll(expandAll: boolean): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(MINI_TREE_EXPAND_STORAGE_KEY, String(expandAll));
  } catch {
    // Ignore optional localStorage persistence failure.
  }
}

function appendChildUnique(parent: SessionTreeNode | undefined, childId: string): void {
  if (!parent || parent.id === childId) return;
  if (!parent.children.includes(childId)) parent.children.push(childId);
}

/**
 * Build an in-memory session tree from server tree items with defensive fallback
 * for activeNode/childNodes (covering optimistic updates and partial test mocks).
 */
export function buildSessionTree(
  items: readonly ResearchSessionNodeTreeItem[],
  fallback?: BuildSessionTreeFallback,
): SessionTree {
  const sessionId = fallback?.sessionId || items[0]?.node.sessionId || items[0]?.node.id || "root";
  const nodes: Record<string, SessionTreeNode> = {};

  for (const item of items) {
    const raw = item.node;
    const isRootItem = raw.id === sessionId || !raw.parentNodeId;
    const nodeKind = resolveResearchNodeKind(raw);
    const forkFallback = raw.forkOrigin ? "未命名分支" : undefined;
    const rawTabLabel = isRootItem
      ? fallback?.sessionTitle?.trim() || item.label?.trim() || "主对话"
      : raw.displayName?.trim() || item.originText?.trim() || item.label?.trim() || forkFallback || "研究对象";
    const title = isRootItem
      ? fallback?.sessionTitle?.trim() || item.label?.trim() || "主对话"
      : raw.displayName?.trim() || item.label?.trim() || forkFallback || "研究对象";
    nodes[raw.id] = {
      id: raw.id,
      parentId: isRootItem ? null : raw.parentNodeId ?? sessionId,
      nodeKind,
      tabLabel: rawTabLabel,
      title,
      originText: item.originText,
      originSelectionId: raw.originSelectionId,
      forkOrigin: raw.forkOrigin,
      children: [],
    };
  }

  const ensureNode = (record: ResearchNodeRecord): void => {
    const isRoot = record.id === sessionId || !record.parentNodeId;
    const nodeKind = resolveResearchNodeKind(record);
    const existing = nodes[record.id];
    const forkFallback = record.forkOrigin ? "未命名分支" : undefined;
    const fallbackLabel = isRoot
      ? fallback?.sessionTitle?.trim() || "主对话"
      : record.displayName?.trim() || existing?.originText || existing?.tabLabel || forkFallback || "研究对象";
    if (!existing) {
      nodes[record.id] = {
        id: record.id,
        parentId: isRoot ? null : record.parentNodeId ?? sessionId,
        nodeKind,
        tabLabel: fallbackLabel,
        title: fallbackLabel,
        originSelectionId: record.originSelectionId,
        forkOrigin: record.forkOrigin,
        children: [],
      };
    } else {
      existing.nodeKind = nodeKind;
      if (record.displayName?.trim()) {
        existing.tabLabel = record.displayName.trim();
        existing.title = record.displayName.trim();
      }
      if (record.originSelectionId) existing.originSelectionId = record.originSelectionId;
      if (record.forkOrigin) existing.forkOrigin = record.forkOrigin;
    }
  };

  if (fallback?.activeNode) {
    ensureNode(fallback.activeNode);
    const parentId = fallback.activeNode.parentNodeId;
    if (parentId && !nodes[parentId]) {
      const parentIsRoot = parentId === sessionId;
      const parentLabel = parentIsRoot ? fallback.sessionTitle?.trim() || "主对话" : "父节点";
      nodes[parentId] = {
        id: parentId,
        parentId: parentIsRoot ? null : sessionId,
        nodeKind: parentIsRoot ? "root" : "divergent",
        tabLabel: parentLabel,
        title: parentLabel,
        children: [],
      };
    }
  }

  for (const child of fallback?.childNodes ?? []) {
    ensureNode(child);
  }

  if (!nodes[sessionId]) {
    const hasExplicitRoot = Object.values(nodes).some((candidate) => candidate.parentId === null);
    if (!hasExplicitRoot) {
      const rootTitle = fallback?.sessionTitle?.trim() || "主对话";
      nodes[sessionId] = {
        id: sessionId,
        parentId: null,
        nodeKind: "root",
        tabLabel: rootTitle,
        title: rootTitle,
        children: [],
      };
    }
  }

  const rootCandidate =
    nodes[sessionId] ??
    Object.values(nodes).find((candidate) => candidate.parentId === null) ??
    Object.values(nodes)[0];
  const rootId = rootCandidate?.id ?? sessionId;
  if (rootCandidate) {
    rootCandidate.parentId = null;
    if (fallback?.sessionTitle?.trim()) {
      rootCandidate.tabLabel = fallback.sessionTitle.trim();
      rootCandidate.title = fallback.sessionTitle.trim();
    }
  }

  for (const entry of Object.values(nodes)) {
    if (entry.id === rootId) continue;
    const parentId = entry.parentId && nodes[entry.parentId] ? entry.parentId : rootId;
    entry.parentId = parentId;
    appendChildUnique(nodes[parentId], entry.id);
  }

  return {
    sessionId,
    rootId,
    sessionTitle: fallback?.sessionTitle?.trim() || nodes[rootId]?.title || "研究对话",
    nodes,
  };
}

export function getAncestors(tree: SessionTree, nodeId: string): string[] {
  if (!tree.nodes[nodeId]) return [];
  const chain: string[] = [];
  const visited = new Set<string>();
  let cur: SessionTreeNode | undefined = tree.nodes[nodeId];
  let guard = 0;
  while (cur && !visited.has(cur.id) && guard++ < 100) {
    visited.add(cur.id);
    chain.unshift(cur.id);
    cur = cur.parentId ? tree.nodes[cur.parentId] : undefined;
  }
  return chain;
}

export function getDepth(tree: SessionTree, nodeId: string): number {
  const chain = getAncestors(tree, nodeId);
  return Math.max(0, chain.length - 1);
}

export function countDescendants(tree: SessionTree, nodeId: string): number {
  const seen = new Set<string>([nodeId]);
  const walk = (id: string): number => {
    const node = tree.nodes[id];
    if (!node) return 0;
    let total = 0;
    for (const cid of node.children) {
      if (seen.has(cid)) continue;
      seen.add(cid);
      total += 1 + walk(cid);
    }
    return total;
  };
  return walk(nodeId);
}

export function getAllNodesInOrder(tree: SessionTree): SessionTreeNode[] {
  const list: SessionTreeNode[] = [];
  const visited = new Set<string>();
  const walk = (id: string): void => {
    if (visited.has(id)) return;
    const node = tree.nodes[id];
    if (!node) return;
    visited.add(id);
    list.push(node);
    for (const cid of node.children) walk(cid);
  };
  walk(tree.rootId);
  return list;
}

export function computeTreePath(tree: SessionTree, fromId: string, toId: string): TreePath {
  const a = getAncestors(tree, fromId);
  const b = getAncestors(tree, toId);
  if (a.length === 0 || b.length === 0) {
    return { lca: tree.rootId, up: [], down: [], totalSteps: 0 };
  }
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i += 1;
  const lca = a[i - 1] ?? tree.rootId;
  const up = a.slice(i).reverse();
  const down = b.slice(i);
  return { lca, up, down, totalSteps: up.length + down.length };
}

/**
 * When returning to an ancestor (Child -> Parent or Grandchild -> Grandparent),
 * resolve the direct child of targetId along the return path so the target card
 * can highlight where that branch originated.
 */
export function resolveReturnOriginChildId(path: TreePath): string | null {
  if (path.down.length !== 0 || path.up.length < 1) return null;
  return path.up[path.up.length - 1] ?? null;
}

export function buildReturnHref(
  targetNodeId: string,
  returnOriginChild?: Pick<SessionTreeNode, "originSelectionId" | "forkOrigin"> | null,
): string {
  const base = stableNodePath(targetNodeId);
  if (returnOriginChild?.originSelectionId) {
    return `${base}?sel=${encodeURIComponent(returnOriginChild.originSelectionId)}`;
  }
  if (returnOriginChild?.forkOrigin && returnOriginChild.forkOrigin.sourceNodeId === targetNodeId) {
    const query = new URLSearchParams({
      sourceMessage: returnOriginChild.forkOrigin.sourceMessageId,
      sourceVersion: returnOriginChild.forkOrigin.sourceBodyVersionId,
    });
    return `${base}?${query.toString()}`;
  }
  return base;
}

/** Provably non-overlapping 4-slot (desktop) / 2-slot (narrow) trapezoid tab positions. */
export function computeTabLayout(depth: number, stageWidth: number): TabLayout {
  const safeWidth = Math.max(300, Math.round(stageWidth || CARD_WIDTH_MIN));
  if (safeWidth < 700) {
    const slotStep = Math.floor((safeWidth - 24) / 2);
    const maxWidth = Math.max(120, slotStep - 8);
    const slot = ((depth % 2) + 2) % 2;
    return { left: 12 + slot * slotStep, maxWidth };
  }
  const slotStep = Math.floor((safeWidth - 36) / 4);
  const maxWidth = Math.max(150, slotStep - 10);
  const slot = ((depth % 4) + 4) % 4;
  return { left: 18 + slot * slotStep, maxWidth };
}

export function riffleCountForHops(hopCount: number): number {
  if (hopCount <= 4) return hopCount;
  if (hopCount <= 8) return 6;
  if (hopCount <= 14) return 8;
  return 10;
}

export function sampleSequence<T>(ids: readonly T[], maxKeep: number, keepFirst: boolean, keepLastCount: number): T[] {
  if (ids.length <= maxKeep) return [...ids];
  const result: T[] = [];
  if (keepFirst && ids.length > 0) result.push(ids[0]!);
  const tail = keepLastCount > 0 ? ids.slice(ids.length - keepLastCount) : [];
  const middleNeeded = maxKeep - result.length - tail.length;
  if (middleNeeded > 0) {
    const midStart = keepFirst ? 1 : 0;
    const midEnd = Math.max(midStart, ids.length - keepLastCount);
    const midSlice = ids.slice(midStart, midEnd);
    for (let i = 0; i < middleNeeded && midSlice.length > 0; i += 1) {
      const pickIdx = Math.min(
        midSlice.length - 1,
        Math.floor(((i + 0.5) / middleNeeded) * midSlice.length),
      );
      result.push(midSlice[pickIdx]!);
    }
  }
  return [...result, ...tail];
}

export function buildRiffleDelays(count: number, totalSpanMs: number): number[] {
  if (count <= 1) return [0];
  const delays: number[] = [];
  for (let i = 0; i < count; i += 1) {
    const u = i / (count - 1);
    const eased = 0.5 - 0.5 * Math.cos(Math.PI * u);
    const blended = u * 0.45 + eased * 0.55;
    delays.push(Math.round(blended * totalSpanMs));
  }
  return delays;
}

export function expandSubtreeRecursively(tree: SessionTree, parentId: string, expanded: Set<string>): void {
  const walk = (id: string): void => {
    if (expanded.has(id) && id !== parentId) return;
    expanded.add(id);
    const node = tree.nodes[id];
    if (!node) return;
    for (const cid of node.children) walk(cid);
  };
  walk(parentId);
}

export function computeVisibleTreeRows(
  tree: SessionTree,
  activeNodeId: string,
  expandedFolds: ReadonlySet<string>,
  expandAll: boolean,
): VisibleTreeRow[] {
  const resolvedActiveId = tree.nodes[activeNodeId] ? activeNodeId : tree.rootId;
  const curNode = tree.nodes[resolvedActiveId];
  if (!curNode) return [];

  const ancestorIds = getAncestors(tree, resolvedActiveId);
  const ancestors = new Set(ancestorIds);
  const visible = new Set(ancestorIds);

  if (expandAll) {
    for (const id of Object.keys(tree.nodes)) visible.add(id);
  } else {
    if (curNode.parentId && tree.nodes[curNode.parentId]) {
      for (const siblingId of tree.nodes[curNode.parentId]!.children) visible.add(siblingId);
    }
    for (const cid of curNode.children) visible.add(cid);
    for (const expandedId of expandedFolds) {
      const p = tree.nodes[expandedId];
      if (!p) continue;
      visible.add(p.id);
      for (const cid of p.children) visible.add(cid);
    }
  }

  const rows: VisibleTreeRow[] = [];
  const visited = new Set<string>();
  const walk = (nodeId: string, depth: number, parentRowIndex: number): void => {
    if (visited.has(nodeId)) return;
    const node = tree.nodes[nodeId];
    if (!node) return;
    visited.add(nodeId);
    const myIndex = rows.length;
    rows.push({
      type: "node",
      id: nodeId,
      depth,
      parentRowIndex,
      title: depth === 0 ? `根卡 · ${tree.sessionTitle}` : node.tabLabel,
      nodeKind: node.nodeKind,
      isFork: node.nodeKind === "fork",
      isCurrent: nodeId === resolvedActiveId,
      isAncestor: ancestors.has(nodeId),
    });

    const visibleChildren: string[] = [];
    let hiddenCount = 0;
    for (const cid of node.children) {
      if (visited.has(cid)) continue;
      if (visible.has(cid)) visibleChildren.push(cid);
      else hiddenCount += 1 + countDescendants(tree, cid);
    }

    for (const cid of visibleChildren) walk(cid, depth + 1, myIndex);

    if (hiddenCount > 0) {
      rows.push({
        type: "fold",
        parentId: nodeId,
        depth: depth + 1,
        parentRowIndex: myIndex,
        count: hiddenCount,
      });
    }
  };

  walk(tree.rootId, 0, -1);
  return rows;
}

function isParallelForkRoot(tree: SessionTree, node: SessionTreeNode | undefined): boolean {
  return Boolean(node && node.id !== tree.rootId && node.nodeKind === "fork");
}

/**
 * Count non-fork (parent-child) descendants of `nodeId` within the same branch group.
 */
export function countBranchDescendants(tree: SessionTree, nodeId: string): number {
  const seen = new Set<string>([nodeId]);
  const walk = (id: string): number => {
    const node = tree.nodes[id];
    if (!node) return 0;
    let total = 0;
    for (const cid of node.children) {
      if (seen.has(cid)) continue;
      const child = tree.nodes[cid];
      if (!child || isParallelForkRoot(tree, child)) continue;
      seen.add(cid);
      total += 1 + walk(cid);
    }
    return total;
  };
  return walk(nodeId);
}

/**
 * Project a session tree into peer-level parallel branch groups:
 * - `mainline`: root node + its non-fork parent-child descendants;
 * - `forks`: each `nodeKind === "fork"` node promoted to a `depth = 0` peer branch root
 *   along with its own non-fork descendants, preserving source metadata and fork-of-fork nesting.
 */
export function computeParallelBranchGroups(tree: SessionTree): ParallelBranchProjection {
  const branchIdByNodeId: Record<string, string> = {};
  const visited = new Set<string>();
  const pendingForks: Array<{
    node: SessionTreeNode;
    fallbackSourceId: string;
    parentBranchId: string;
    forkLevel: number;
  }> = [];

  const collectGroupNodes = (
    groupId: string,
    rootNodeId: string,
    forkLevel: number,
  ): string[] => {
    const nodeIds: string[] = [];
    const walk = (id: string, isGroupRoot: boolean): void => {
      if (visited.has(id)) return;
      const node = tree.nodes[id];
      if (!node) return;
      if (!isGroupRoot && isParallelForkRoot(tree, node)) return;
      visited.add(id);
      branchIdByNodeId[id] = groupId;
      nodeIds.push(id);
      for (const cid of node.children) {
        if (visited.has(cid)) continue;
        const child = tree.nodes[cid];
        if (!child) continue;
        if (isParallelForkRoot(tree, child)) {
          pendingForks.push({
            node: child,
            fallbackSourceId: id,
            parentBranchId: groupId,
            forkLevel: forkLevel + 1,
          });
          continue;
        }
        walk(cid, false);
      }
    };
    walk(rootNodeId, true);
    return nodeIds;
  };

  const mainlineNodeIds = collectGroupNodes("main", tree.rootId, 0);
  const mainline: ParallelBranchGroup = {
    id: "main",
    kind: "main",
    rootNodeId: tree.rootId,
    label: tree.sessionTitle || tree.nodes[tree.rootId]?.tabLabel || "主线",
    nodeIds: mainlineNodeIds,
    forkLevel: 0,
  };

  const forks: ParallelBranchGroup[] = [];
  for (let i = 0; i < pendingForks.length; i += 1) {
    const entry = pendingForks[i]!;
    if (visited.has(entry.node.id)) continue;
    const forkNode = entry.node;
    const rawSourceId = forkNode.forkOrigin?.sourceNodeId;
    const sourceNodeId =
      rawSourceId && tree.nodes[rawSourceId]
        ? rawSourceId
        : forkNode.parentId && tree.nodes[forkNode.parentId]
          ? forkNode.parentId
          : entry.fallbackSourceId;
    const sourceNode = tree.nodes[sourceNodeId];
    const sourceNodeLabel =
      sourceNodeId === tree.rootId
        ? "根卡"
        : sourceNode?.tabLabel || forkNode.forkOrigin?.sourceNodeLabel || "上游节点";
    const nodeIds = collectGroupNodes(forkNode.id, forkNode.id, entry.forkLevel);
    forks.push({
      id: forkNode.id,
      kind: "fork",
      rootNodeId: forkNode.id,
      label: forkNode.tabLabel || "未命名分支",
      nodeIds,
      sourceNodeId,
      sourceNodeLabel,
      forkedTurnCount: forkNode.forkOrigin?.forkedTurnCount,
      parentBranchId: branchIdByNodeId[sourceNodeId] ?? entry.parentBranchId,
      forkLevel: entry.forkLevel,
    });
  }

  return {
    mainline,
    forks,
    groups: [mainline, ...forks],
    branchIdByNodeId,
    hasForks: forks.length > 0,
  };
}

/** Format concise source metadata for a fork branch header (e.g. `源自「根卡」前 2 轮`). */
export function formatForkOriginSummary(group: ParallelBranchGroup): string {
  if (group.kind !== "fork") return group.label;
  const source = group.sourceNodeLabel?.trim();
  const turns = group.forkedTurnCount;
  if (source && typeof turns === "number" && turns > 0) {
    return `源自「${source}」前 ${turns} 轮`;
  }
  if (source) {
    return `源自「${source}」`;
  }
  return "平行分支";
}

/** Local depth of `nodeId` within its owning branch group (`group.rootNodeId` has depth 0). */
export function getBranchDepth(
  tree: SessionTree,
  group: ParallelBranchGroup,
  nodeId: string,
): number {
  if (nodeId === group.rootNodeId) return 0;
  let depth = 0;
  const seen = new Set<string>();
  let cur: SessionTreeNode | undefined = tree.nodes[nodeId];
  while (cur && cur.id !== group.rootNodeId && !seen.has(cur.id) && depth < 100) {
    seen.add(cur.id);
    depth += 1;
    cur = cur.parentId ? tree.nodes[cur.parentId] : undefined;
  }
  return cur?.id === group.rootNodeId ? depth : 0;
}

/**
 * Compute visible rows strictly inside a single parallel branch group,
 * promoting the branch root to `depth = 0` so titles are never crushed.
 */
export function computeBranchVisibleRows(
  tree: SessionTree,
  group: ParallelBranchGroup,
  activeNodeId: string,
  expandedFolds: ReadonlySet<string>,
  expandAll: boolean,
  alwaysVisibleIds?: ReadonlySet<string>,
): VisibleTreeRow[] {
  const rootNode = tree.nodes[group.rootNodeId];
  if (!rootNode) return [];

  const groupMemberSet = new Set(group.nodeIds);
  const resolvedActiveId = tree.nodes[activeNodeId] ? activeNodeId : tree.rootId;
  const activeAncestors = new Set(getAncestors(tree, resolvedActiveId));
  const activeInGroup = groupMemberSet.has(resolvedActiveId);

  const visible = new Set<string>([group.rootNodeId]);

  if (expandAll) {
    for (const id of group.nodeIds) visible.add(id);
  } else {
    // Keep any ancestor of the active node that lives inside this branch visible.
    for (const id of activeAncestors) {
      if (groupMemberSet.has(id)) visible.add(id);
    }

    // Ensure fork source anchor rows remain visible so collapsed parallel rails can branch from them.
    if (alwaysVisibleIds) {
      for (const anchorId of alwaysVisibleIds) {
        if (!groupMemberSet.has(anchorId)) continue;
        for (const anc of getAncestors(tree, anchorId)) {
          if (groupMemberSet.has(anc)) visible.add(anc);
        }
      }
    }

    if (activeInGroup) {
      const curNode = tree.nodes[resolvedActiveId]!;
      if (curNode.parentId && groupMemberSet.has(curNode.parentId)) {
        for (const siblingId of tree.nodes[curNode.parentId]!.children) {
          if (groupMemberSet.has(siblingId)) visible.add(siblingId);
        }
      }
      for (const cid of curNode.children) {
        if (groupMemberSet.has(cid)) visible.add(cid);
      }
    }

    for (const expandedId of expandedFolds) {
      if (!groupMemberSet.has(expandedId)) continue;
      const p = tree.nodes[expandedId];
      if (!p) continue;
      visible.add(p.id);
      for (const cid of p.children) {
        if (groupMemberSet.has(cid)) visible.add(cid);
      }
    }
  }

  const rows: VisibleTreeRow[] = [];
  const visited = new Set<string>();
  const walk = (nodeId: string, depth: number, parentRowIndex: number): void => {
    if (visited.has(nodeId) || !groupMemberSet.has(nodeId)) return;
    const node = tree.nodes[nodeId];
    if (!node) return;
    visited.add(nodeId);
    const myIndex = rows.length;
    rows.push({
      type: "node",
      id: nodeId,
      depth,
      parentRowIndex,
      title: group.kind === "main" && depth === 0 ? `根卡 · ${tree.sessionTitle}` : node.tabLabel,
      nodeKind: node.nodeKind,
      isFork: node.nodeKind === "fork",
      isCurrent: nodeId === resolvedActiveId,
      isAncestor: activeAncestors.has(nodeId),
    });

    const visibleChildren: string[] = [];
    let hiddenCount = 0;
    for (const cid of node.children) {
      if (visited.has(cid) || !groupMemberSet.has(cid)) continue;
      if (visible.has(cid)) visibleChildren.push(cid);
      else hiddenCount += 1 + countBranchDescendants(tree, cid);
    }

    for (const cid of visibleChildren) walk(cid, depth + 1, myIndex);

    if (hiddenCount > 0) {
      rows.push({
        type: "fold",
        parentId: nodeId,
        depth: depth + 1,
        parentRowIndex: myIndex,
        count: hiddenCount,
      });
    }
  };

  walk(group.rootNodeId, 0, -1);
  return rows;
}

/**
 * Group visible node messages into Explore-style bounded Q&A turn units.
 * Each user prompt pairs with the subsequent assistant answer; standalone
 * assistant messages (e.g. explanation nodes) get their own bounded unit.
 */
export function groupMessagesIntoTurns(messages: readonly ResearchMessageRecord[], startTurnNumber = 1): TurnUnit[] {
  const turns: TurnUnit[] = [];
  for (const message of messages) {
    if (message.role === "user") {
      turns.push({
        id: message.id,
        turnNumber: startTurnNumber + turns.length,
        userMessage: message,
        assistantMessages: [],
        anchorMessageId: message.id,
      });
      continue;
    }
    if (message.role === "assistant") {
      const current = turns.at(-1);
      if (current && current.userMessage && current.assistantMessages.length === 0) {
        current.assistantMessages.push(message);
      } else {
        turns.push({
          id: message.id,
          turnNumber: startTurnNumber + turns.length,
          assistantMessages: [message],
          anchorMessageId: message.id,
        });
      }
    }
  }
  return turns;
}

/** Convert an internal round topic string into clean editorial plain text. */
export function formatTurnTopic(raw: string): string {
  return raw
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/^\s{0,3}(?:#{1,6}|>+|\d+\.|[-*+])\s+/gm, "")
    .replace(/\$([^$]+)\$/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}
