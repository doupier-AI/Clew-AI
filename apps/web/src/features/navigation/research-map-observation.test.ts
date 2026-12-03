import { describe, expect, it } from "vitest";
import { makeEdge, makeGraphObservation, makeGraphObservationNode } from "../../test/fakes";
import {
  filterResearchMapObservation,
  focusResearchMapObservation,
  parentChildLineageNodeIds,
  researchMapRootMarkerNodeIds,
  researchMapRootNodeIds,
  withResearchMapRevealTarget,
} from "./research-map-observation";

describe("research map observation derivation", () => {
  it("focus traverses parent-child lineage only and never crosses fork dashed edges", () => {
    const root = makeGraphObservationNode("root", "主线讨论");
    const drill = makeGraphObservationNode("drill", "主线下钻");
    const fork = makeGraphObservationNode("fork-1", "未命名分支", {
      nodeKind: "fork",
      forkOrigin: { sourceNodeId: "root", sourceMessageId: "m-1", sourceBodyVersionId: "v-1", forkedTurnCount: 2 },
    });
    const forkChild = makeGraphObservationNode("fork-child", "分支下钻");
    const observation = makeGraphObservation({
      nodes: [root, drill, fork, forkChild],
      edges: [
        { edge: { ...makeEdge("parent-child", "root", "drill"), kind: "parent-child" }, connectivity: "default" },
        { edge: { ...makeEdge("fork", "root", "fork-1"), kind: "fork", forkMetadata: { sourceMessageId: "m-1", sourceBodyVersionId: "v-1", forkedTurnCount: 2 } }, connectivity: "default" },
        { edge: { ...makeEdge("parent-child", "fork-1", "fork-child"), kind: "parent-child" }, connectivity: "default" },
      ],
    });

    // Root identity treats fork as a branched child (not a session root).
    expect([...researchMapRootNodeIds(observation)]).toEqual(["root"]);

    // Focusing on mother tree does NOT pull fork branch or its subtree into connected lineage.
    const focusedMother = focusResearchMapObservation(observation, "root");
    expect(Object.fromEntries(focusedMother.nodes.map((n) => [n.node.id, n.connectivity]))).toEqual({
      root: "focus",
      drill: "connected",
      "fork-1": "unconnected",
      "fork-child": "unconnected",
    });
    expect(focusedMother.edges.map(({ edge }) => `${edge.kind}:${edge.fromNodeId}->${edge.toNodeId}`)).toEqual([
      "parent-child:root->drill",
    ]);

    // Focusing on fork highlights only the fork node and its own parent-child subtree (never crossing back to mother).
    const focusedFork = focusResearchMapObservation(observation, "fork-1");
    expect(Object.fromEntries(focusedFork.nodes.map((n) => [n.node.id, n.connectivity]))).toEqual({
      root: "unconnected",
      drill: "unconnected",
      "fork-1": "focus",
      "fork-child": "connected",
    });
    expect(focusedFork.edges.map(({ edge }) => `${edge.kind}:${edge.fromNodeId}->${edge.toNodeId}`)).toEqual([
      "parent-child:fork-1->fork-child",
    ]);

    // Shared parentChildLineageNodeIds helper enforces the exact same isolation for hover.
    expect([...parentChildLineageNodeIds(observation, "root")].sort()).toEqual(["drill", "root"]);
    expect([...parentChildLineageNodeIds(observation, "fork-child")].sort()).toEqual(["fork-1", "fork-child"]);
  });

  it("identifies one root per parent-child tree, including single-node trees", () => {
    const observation = makeGraphObservation({
      nodes: [
        makeGraphObservationNode("root", "根节点"),
        makeGraphObservationNode("middle", "中间节点"),
        makeGraphObservationNode("leaf", "叶节点"),
        makeGraphObservationNode("single", "单节点树"),
      ],
      edges: [
        { edge: { ...makeEdge("parent-child", "root", "middle"), kind: "parent-child" as const }, connectivity: "default" },
        { edge: { ...makeEdge("parent-child", "middle", "leaf"), kind: "parent-child" as const }, connectivity: "default" },
      ],
    });

    expect([...researchMapRootNodeIds(observation)].sort()).toEqual(["root", "single"]);
    expect([...researchMapRootMarkerNodeIds(observation)].sort()).toEqual(["root", "single"]);
  });

  it("temporarily projects a selected search result outside the active filter without restoring its relationships", () => {
    const full = makeGraphObservation({
      nodes: [makeGraphObservationNode("inside", "范围内"), makeGraphObservationNode("outside", "范围外")],
      edges: [{ edge: { ...makeEdge("parent-child", "inside", "outside"), kind: "parent-child" as const }, connectivity: "default" as const }],
    });
    const filtered = { ...full, nodes: [full.nodes[0]!], edges: [] };

    const revealed = withResearchMapRevealTarget(filtered, full, "outside");

    expect(revealed.nodes.map(({ node }) => node.id)).toEqual(["inside", "outside"]);
    expect(revealed.nodes[1]).toMatchObject({ scope: "outside-boundary", connectivity: "default" });
    expect(revealed.edges).toEqual([]);
  });

  it("父子专注只标记祖先与后代，不把兄弟或 Fork 分支带入脉络边", () => {
    const nodes = [
      makeGraphObservationNode("parent", "父节点"),
      makeGraphObservationNode("focus", "焦点"),
      makeGraphObservationNode("sibling", "兄弟"),
      makeGraphObservationNode("child", "子节点"),
      makeGraphObservationNode("fork-branch", "平行分支"),
    ];
    const observation = makeGraphObservation({
      nodes,
      edges: [
        { edge: { ...makeEdge("parent-child", "parent", "focus"), kind: "parent-child" as const }, connectivity: "default" },
        { edge: { ...makeEdge("parent-child", "parent", "sibling"), kind: "parent-child" as const }, connectivity: "default" },
        { edge: { ...makeEdge("parent-child", "focus", "child"), kind: "parent-child" as const }, connectivity: "default" },
        { edge: { ...makeEdge("fork", "focus", "fork-branch"), kind: "fork" as const }, connectivity: "default" },
      ],
    });

    const focused = focusResearchMapObservation(observation, "focus");

    expect(Object.fromEntries(focused.nodes.map((node) => [node.node.id, node.connectivity]))).toEqual({
      parent: "connected",
      focus: "focus",
      sibling: "unconnected",
      child: "connected",
      "fork-branch": "unconnected",
    });
    expect(focused.edges.map(({ edge }) => [edge.kind, edge.fromNodeId, edge.toNodeId])).toEqual([
      ["parent-child", "parent", "focus"],
      ["parent-child", "focus", "child"],
    ]);
  });

  it("仅勾选未分类时不会把所有项目节点误当成未筛选", () => {
    const observation = makeGraphObservation({
      nodes: [
        makeGraphObservationNode("project", "项目节点", { projectId: "project-a" }),
        makeGraphObservationNode("uncategorized", "未分类节点", { projectId: undefined }),
      ],
    });

    const filtered = filterResearchMapObservation(observation, { includeUncategorized: true }, false);

    expect(filtered.nodes.map((summary) => summary.node.id)).toEqual(["uncategorized"]);
  });
});
