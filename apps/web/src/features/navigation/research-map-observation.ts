import type {
  ResearchGraphObservation,
  ResearchGraphObservationInput,
  ResearchGraphObservationNode,
} from "@clew/capture-contracts";

/** 根节点由完整正式父子/分支关系确定；Fork 分支节点有入边，不属于会话根节点。 */
export function researchMapRootNodeIds(observation: ResearchGraphObservation): ReadonlySet<string> {
  const childNodeIds = new Set(observation.edges
    .filter(({ edge }) => edge.kind === "parent-child" || edge.kind === "fork")
    .map(({ edge }) => edge.toNodeId));
  return new Set(observation.nodes
    .map(({ node }) => node.id)
    .filter((nodeId) => !childNodeIds.has(nodeId)));
}

export function researchMapRootMarkerNodeIds(observation: ResearchGraphObservation): ReadonlySet<string> {
  return researchMapRootNodeIds(observation);
}

/**
 * 仅沿 parent-child 实线遍历某节点的完整祖先与后代脉络，绝不跨越 fork 虚线：
 * - 母树节点悬停/专注时，Fork 分支及其子树不随之高亮；
 * - Fork 节点悬停/专注时，仅高亮该分支自身及其 parent-child 下钻子树。
 */
export function parentChildLineageNodeIds(
  observation: ResearchGraphObservation,
  anchorNodeId: string,
): ReadonlySet<string> {
  const parentsByChild = new Map<string, string[]>();
  const childrenByParent = new Map<string, string[]>();
  for (const { edge } of observation.edges) {
    if (edge.kind !== "parent-child") continue;
    const parents = parentsByChild.get(edge.toNodeId) ?? [];
    parents.push(edge.fromNodeId);
    parentsByChild.set(edge.toNodeId, parents);
    const children = childrenByParent.get(edge.fromNodeId) ?? [];
    children.push(edge.toNodeId);
    childrenByParent.set(edge.fromNodeId, children);
  }
  const lineageIds = new Set<string>([anchorNodeId]);
  const visit = (index: ReadonlyMap<string, readonly string[]>) => {
    const queue = [anchorNodeId];
    while (queue.length) {
      const current = queue.shift()!;
      for (const next of index.get(current) ?? []) {
        if (lineageIds.has(next)) continue;
        lineageIds.add(next);
        queue.push(next);
      }
    }
  };
  visit(parentsByChild);
  visit(childrenByParent);
  return lineageIds;
}

/** 全局观察只请求一次完整正式图，再在当前打开的组件实例中派生筛选结果。 */
export function filterResearchMapObservation(
  observation: ResearchGraphObservation,
  input: ResearchGraphObservationInput,
  _includeTemporarySources = false,
): ResearchGraphObservation {
  const selectedProjectIds = input.projectIds?.length ? new Set(input.projectIds) : undefined;
  const hasProjectFilter = Boolean(selectedProjectIds || input.includeUncategorized === true);
  const selectedLifecycles = new Set(input.lifecycles ?? ["active", "archived"]);
  const inScope = (summary: ResearchGraphObservationNode) => {
    if (!selectedLifecycles.has(summary.lifecycle)) return false;
    if (hasProjectFilter) {
      const included = summary.projectId
        ? selectedProjectIds?.has(summary.projectId) === true
        : input.includeUncategorized === true;
      if (!included) return false;
    }
    if (input.createdFrom && summary.node.createdAt < input.createdFrom) return false;
    if (input.createdBefore && summary.node.createdAt >= input.createdBefore) return false;
    return true;
  };

  const primaryIds = new Set(observation.nodes.filter(inScope).map((summary) => summary.node.id));
  const nodes: ResearchGraphObservationNode[] = observation.nodes
    .filter((summary) => primaryIds.has(summary.node.id))
    .map((summary) => ({ ...summary, scope: "inside-current-filter", connectivity: "default" }));
  return {
    ...observation,
    nodes,
    edges: observation.edges.filter(({ edge }) =>
      (edge.kind === "parent-child" || edge.kind === "fork")
      && primaryIds.has(edge.fromNodeId)
      && primaryIds.has(edge.toNodeId)),
  };
}

/** 搜索定位可临时把完整观察中的一个范围外节点投影回画布；筛选和永久关系保持不变。 */
export function withResearchMapRevealTarget(
  observation: ResearchGraphObservation,
  fullObservation: ResearchGraphObservation,
  nodeId: string | undefined,
): ResearchGraphObservation {
  if (!nodeId || observation.nodes.some((summary) => summary.node.id === nodeId)) return observation;
  const target = fullObservation.nodes.find((summary) => summary.node.id === nodeId);
  if (!target) return observation;
  return {
    ...observation,
    nodes: [...observation.nodes, {
      ...target,
      scope: "outside-boundary",
      connectivity: "default",
      candidateCount: 0,
    }],
  };
}

/** 专注严格沿 parent-child 实线展示完整树脉络，不跨越 fork 虚线。 */
export function focusResearchMapObservation(
  observation: ResearchGraphObservation,
  focusNodeId: string | undefined,
): ResearchGraphObservation {
  if (!focusNodeId || !observation.nodes.some((summary) => summary.node.id === focusNodeId)) return observation;
  const focusIds = parentChildLineageNodeIds(observation, focusNodeId);
  return {
    ...observation,
    focusNodeId,
    nodes: observation.nodes.map((summary) => ({
      ...summary,
      connectivity: summary.node.id === focusNodeId
        ? "focus"
        : focusIds.has(summary.node.id) ? "connected" : "unconnected",
    })),
    edges: observation.edges.filter(({ edge }) =>
      edge.kind === "parent-child"
      && focusIds.has(edge.fromNodeId)
      && focusIds.has(edge.toNodeId)),
  };
}

/** 隐藏真正孤立的正式节点，不改变其余节点或边。 */
export function withResearchMapIsolates(
  observation: ResearchGraphObservation,
  showIsolates: boolean,
  focusNodeId: string | undefined,
): ResearchGraphObservation {
  if (showIsolates) return observation;
  const connected = new Set(observation.edges.flatMap(({ edge }) => [edge.fromNodeId, edge.toNodeId]));
  const keptIds = new Set(observation.nodes
    .filter((summary) => connected.has(summary.node.id) || summary.scope !== "inside-current-filter" || summary.node.id === focusNodeId)
    .map((summary) => summary.node.id));
  return {
    ...observation,
    nodes: observation.nodes.filter((summary) => keptIds.has(summary.node.id)),
    edges: observation.edges.filter(({ edge }) => keptIds.has(edge.fromNodeId) && keptIds.has(edge.toNodeId)),
  };
}
