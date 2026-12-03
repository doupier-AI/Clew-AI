import { useRef } from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AiConfigurationView, ResearchSessionNodeTreeItem } from "@clew/capture-contracts";
import type { ApiClient } from "../../api/client";
import { ServicesProvider, type AppServices } from "../../app/services";
import { makeMessage, makeNode, makeNodeView, makeSession, makeTask } from "../../test/fakes";
import { DeckResizeHandles } from "./DeckResizeHandles";
import { DirectChatPage } from "./DirectChatPage";
import { captureLiveCardSnapshot } from "./FolderDeckTransitionLayer";
import { MobileTreeSheet, SessionMiniTree } from "./SessionMiniTree";
import { useDeckCardWidth } from "./useDeckCardWidth";
import {
  buildReturnHref,
  buildSessionTree,
  CARD_WIDTH_MAX,
  CARD_WIDTH_MIN,
  CARD_WIDTH_STORAGE_KEY,
  clampCardWidth,
  clampCardWidthToStage,
  computeBranchVisibleRows,
  computeParallelBranchGroups,
  computeTabLayout,
  computeTreePath,
  computeVisibleTreeRows,
  expandSubtreeRecursively,
  formatForkOriginSummary,
  getAncestors,
  groupMessagesIntoTurns,
  MINI_TREE_COLLAPSED_WIDTH,
  MINI_TREE_EXPANDED_WIDTH,
  resolveCardWidthBounds,
  resolveReturnOriginChildId,
  riffleCountForHops,
  sampleSequence,
} from "./folder-deck-utils";

Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { value: vi.fn(), writable: true });

afterEach(() => {
  window.localStorage.clear();
});

function buildDeepTreeItems(): ResearchSessionNodeTreeItem[] {
  const specs: Array<{
    id: string;
    parentNodeId?: string;
    displayName: string;
    originSelectionId?: string;
    nodeKind?: import("@clew/capture-contracts").ResearchNodeKind;
    forkOrigin?: import("@clew/capture-contracts").ResearchNodeForkOrigin;
  }> = [
    { id: "n0", displayName: "正则化与有效自由度" },
    { id: "n1", parentNodeId: "n0", displayName: "有效自由度", originSelectionId: "sel-n1" },
    {
      id: "n2",
      parentNodeId: "n0",
      displayName: "隐式正则化",
      nodeKind: "fork",
      forkOrigin: {
        sourceNodeId: "n0",
        sourceMessageId: "m1",
        sourceBodyVersionId: "v1",
        sourceNodeLabel: "正则化与有效自由度",
        forkedTurnCount: 1,
        forkedAt: "2026-10-01T00:00:00.000Z",
      },
    },
    { id: "n3", parentNodeId: "n1", displayName: "Tikhonov 正则" },
    { id: "n4", parentNodeId: "n3", displayName: "病态矩阵" },
    { id: "n5", parentNodeId: "n4", displayName: "奇异值衰减", originSelectionId: "sel-n5" },
    { id: "n6", parentNodeId: "n5", displayName: "截断 SVD" },
    { id: "n7", parentNodeId: "n2", displayName: "镜像下降" },
  ];
  return specs.map((spec) => ({
    node: makeNode({
      id: spec.id,
      sessionId: "n0",
      parentNodeId: spec.parentNodeId,
      displayName: spec.displayName,
      originSelectionId: spec.originSelectionId,
      nodeKind: spec.nodeKind,
      forkOrigin: spec.forkOrigin,
    }),
    label: spec.displayName,
  }));
}

function config(): AiConfigurationView {
  return {
    consent: true,
    configured: true,
    mode: "real",
    provider: "openai",
    model: "gpt-5",
    providerProfileId: "p1",
    routes: {
      chat: {
        provider: "openai",
        model: "gpt-5",
        providerProfileId: "p1",
        thinkingSupported: false,
        webSearch: { available: false, route: "provider_native", fallbackAvailable: false },
      },
      auxiliary: {
        provider: "openai",
        model: "gpt-5",
        providerProfileId: "p1",
        configurationSource: "default_connection",
        thinkingSupported: false,
        webSearch: { available: false, route: "provider_native", fallbackAvailable: false },
      },
    },
  };
}

describe("folder-deck pure logic", () => {
  it("computes LCA paths, ancestor return direct children, and return hrefs", () => {
    const tree = buildSessionTree(buildDeepTreeItems(), { sessionId: "n0", sessionTitle: "正则化与有效自由度" });
    expect(getAncestors(tree, "n6")).toEqual(["n0", "n1", "n3", "n4", "n5", "n6"]);

    // Grandchild -> Grandparent (n5 -> n0): resolves direct child n1 of n0!
    const upToRoot = computeTreePath(tree, "n5", "n0");
    expect(upToRoot).toEqual({ lca: "n0", up: ["n5", "n4", "n3", "n1"], down: [], totalSteps: 4 });
    expect(resolveReturnOriginChildId(upToRoot)).toBe("n1");
    expect(buildReturnHref("n0", tree.nodes["n1"])).toBe("/nodes/n0?sel=sel-n1");

    // Child -> Parent with originMessage fallback
    const n2ToRoot = computeTreePath(tree, "n2", "n0");
    expect(resolveReturnOriginChildId(n2ToRoot)).toBe("n2");
    expect(buildReturnHref("n0", tree.nodes["n2"])).toBe("/nodes/n0?sourceMessage=m1&sourceVersion=v1");

    // Cross-branch n6 -> n7: resolves LCA n0, does NOT flag pure ancestor return
    const cross = computeTreePath(tree, "n6", "n7");
    expect(cross).toEqual({ lca: "n0", up: ["n6", "n5", "n4", "n3", "n1"], down: ["n2", "n7"], totalSteps: 7 });
    expect(resolveReturnOriginChildId(cross)).toBeNull();
  });

  it("assigns non-overlapping 4-slot / 2-slot trapezoidal tabs across 20 levels", () => {
    const slots = Array.from({ length: 20 }, (_, d) => computeTabLayout(d, 820));
    expect(slots[0]!.left).toBe(slots[4]!.left);
    expect(slots[0]!.left).not.toBe(slots[1]!.left);
    for (let i = 0; i < 19; i += 1) {
      expect(slots[i]!.left).not.toBe(slots[i + 1]!.left);
    }

    const narrow = Array.from({ length: 6 }, (_, d) => computeTabLayout(d, 360));
    expect(narrow[0]!.left).toBe(narrow[2]!.left);
    expect(narrow[0]!.left).not.toBe(narrow[1]!.left);
  });

  it("caps deep multi-hop riffle counts and samples endpoints safely", () => {
    expect(riffleCountForHops(3)).toBe(3);
    expect(riffleCountForHops(6)).toBe(6);
    expect(riffleCountForHops(12)).toBe(8);
    expect(riffleCountForHops(20)).toBe(10);
    const ids = Array.from({ length: 20 }, (_, i) => `k-${i}`);
    const sampled = sampleSequence(ids, 10, true, 1);
    expect(sampled).toHaveLength(10);
    expect(sampled[0]).toBe("k-0");
    expect(sampled.at(-1)).toBe("k-19");
  });

  it("clamps card width between 100% (820px) and 200% (1640px)", () => {
    expect(clampCardWidth(400)).toBe(CARD_WIDTH_MIN);
    expect(clampCardWidth(1230)).toBe(1230);
    expect(clampCardWidth(3000)).toBe(CARD_WIDTH_MAX);
  });

  it("groups multi-turn messages cleanly and builds collapsed +n tree rows", () => {
    const messages = [
      makeMessage({ id: "u1", role: "user", content: "Q1" }),
      makeMessage({ id: "a1", role: "assistant", content: "A1" }),
      makeMessage({ id: "u2", role: "user", content: "Q2" }),
      makeMessage({ id: "a2", role: "assistant", content: "A2" }),
    ];
    const turns = groupMessagesIntoTurns(messages);
    expect(turns).toHaveLength(2);
    expect(turns[0]!.turnNumber).toBe(1);
    expect(turns[1]!.anchorMessageId).toBe("u2");

    const tree = buildSessionTree(buildDeepTreeItems(), { sessionId: "n0", sessionTitle: "正则化与有效自由度" });
    const focusedRows = computeVisibleTreeRows(tree, "n0", new Set(), false);
    const fold = focusedRows.find((r) => r.type === "fold");
    expect(fold).toMatchObject({ type: "fold", parentId: "n1", count: 4 });

    const expanded = new Set<string>();
    expandSubtreeRecursively(tree, "n1", expanded);
    const expandedRows = computeVisibleTreeRows(tree, "n0", expanded, false);
    expect(expandedRows.some((r) => r.type === "node" && r.id === "n6")).toBe(true);
  });
});

describe("SessionMiniTree & DirectChatPage folder deck integration", () => {
  it("supports +n branch expansion and expand-all toggle in SessionMiniTree", async () => {
    const user = userEvent.setup();
    const tree = buildSessionTree(buildDeepTreeItems(), { sessionId: "n0", sessionTitle: "正则化与有效自由度" });
    const onExpandBranch = vi.fn();
    const onToggleExpandAll = vi.fn();
    const onNavigate = vi.fn();

    render(
      <SessionMiniTree
        tree={tree}
        activeNodeId="n0"
        expandedFolds={new Set()}
        expandAll={false}
        onToggleExpandAll={onToggleExpandAll}
        onExpandBranch={onExpandBranch}
        onNavigate={onNavigate}
      />,
    );

    await user.click(screen.getByRole("button", { name: "展开 4 个折叠子节点" }));
    expect(onExpandBranch).toHaveBeenCalledWith("n1");

    await user.click(screen.getByRole("button", { name: "全部展开" }));
    expect(onToggleExpandAll).toHaveBeenCalledTimes(1);
  });

  it("renders folder deck, parent peek tab, collapsed deep breadcrumb popover, and retired inline child panel", async () => {
    const user = userEvent.setup();
    const items = buildDeepTreeItems();
    const n6Node = items.find((entry) => entry.node.id === "n6")!.node;
    const n0Node = items.find((entry) => entry.node.id === "n0")!.node;

    const views: Record<string, ReturnType<typeof makeNodeView>> = {
      n6: makeNodeView({
        node: n6Node,
        session: makeSession({ id: "n0", title: "正则化与有效自由度" }),
        childNodes: [],
        messages: [
          makeMessage({ id: "m-u1", role: "user", content: "第一轮追问" }),
          makeMessage({ id: "m-a1", role: "assistant", content: "第一轮回答" }),
          makeMessage({ id: "m-u2", role: "user", content: "第二轮追问" }),
          makeMessage({ id: "m-a2", role: "assistant", content: "第二轮回答" }),
        ],
        tasks: [
          makeTask({ id: "t1", inputMessageId: "m-u1", outputMessageId: "m-a1", status: "completed" }),
          makeTask({ id: "t2", inputMessageId: "m-u2", outputMessageId: "m-a2", status: "completed" }),
        ],
      }),
      n0: makeNodeView({
        node: n0Node,
        session: makeSession({ id: "n0", title: "正则化与有效自由度" }),
        childNodes: [items[1]!.node, items[2]!.node],
        messages: [
          makeMessage({ id: "r-u1", role: "user", content: "根问题" }),
          makeMessage({ id: "r-a1", role: "assistant", content: "根回答" }),
        ],
        tasks: [makeTask({ id: "rt1", inputMessageId: "r-u1", outputMessageId: "r-a1", status: "completed" })],
      }),
    };

    const api = {
      getAiConfiguration: vi.fn().mockResolvedValue(config()),
      getResearchNodeView: vi.fn((nodeId: string) => Promise.resolve(views[nodeId] ?? views.n6)),
      getResearchSessionNodeTree: vi.fn().mockResolvedValue(items),
      listMemoryKnowledge: vi.fn().mockResolvedValue([]),
      getNodeMemoryOrigin: vi.fn().mockResolvedValue({ origin: null }),
      getResearchSelection: vi.fn().mockRejectedValue(new Error("not needed")),
    } as unknown as ApiClient;

    const { container } = render(
      <ServicesProvider services={{ api } as unknown as AppServices}>
        <MemoryRouter initialEntries={["/nodes/n6"]}>
          <Routes>
            <Route path="/nodes/:nodeId" element={<DirectChatPage />} />
          </Routes>
        </MemoryRouter>
      </ServicesProvider>,
    );

    expect(await screen.findByRole("heading", { name: "截断 SVD" })).toBeVisible();
    // Parent peek trapezoid tab exists for n5
    expect(screen.getByRole("button", { name: "返回父节点 奇异值衰减" })).toBeInTheDocument();
    // Explore-style bounded turn units & outer-left turn rail rendered
    expect(container.querySelectorAll(".turn-unit")).toHaveLength(2);
    expect(screen.getByRole("navigation", { name: "轮次导航" })).toBeInTheDocument();
    // Old inline child box & back-to-root link retired
    expect(screen.queryByRole("navigation", { name: "直接研究对象" })).not.toBeInTheDocument();
    expect(screen.queryByText("← 返回主聊天")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "打开章节导航" })).not.toBeInTheDocument();

    // Collapsible ancestor breadcrumb (> 5 levels)
    const ellipsisBtn = screen.getByRole("button", { name: /展开全部 6 层祖先路径/ });
    await user.click(ellipsisBtn);
    const crumbDialog = await screen.findByRole("dialog", { name: "全部祖先节点" });
    expect(crumbDialog).toHaveTextContent("L3");
    expect(crumbDialog).toHaveTextContent("Tikhonov 正则");

    // Old width popover is retired; read-only meta pill & bilateral edge handles remain
    expect(screen.queryByRole("button", { name: /调整卡片宽度/ })).not.toBeInTheDocument();
    expect(screen.getByTestId("deck-meta-pill")).toHaveTextContent("层级 6");
    const separators = screen.getAllByRole("separator");
    const leftHandle = separators.find((el) => el.getAttribute("data-resize-side") === "left")!;
    const rightHandle = separators.find((el) => el.getAttribute("data-resize-side") === "right")!;
    expect(leftHandle).toHaveAttribute("tabindex", "0");
    expect(rightHandle).toHaveAttribute("tabindex", "0");
    expect(rightHandle).toHaveAttribute("aria-valuenow", "820");

    // Keyboard resize (40px step) + Home reset
    fireEvent.keyDown(rightHandle, { key: "ArrowRight" });
    expect(rightHandle).toHaveAttribute("aria-valuenow", "860");
    fireEvent.keyDown(leftHandle, { key: "ArrowLeft" });
    expect(leftHandle).toHaveAttribute("aria-valuenow", "900");
    fireEvent.keyDown(leftHandle, { key: "Home" });
    expect(rightHandle).toHaveAttribute("aria-valuenow", "820");

    // Bilateral pointer drag (right: startW + 2*dx, left: startW - 2*dx) + double-click reset
    fireEvent.pointerDown(rightHandle, { button: 0, clientX: 500, pointerId: 1 });
    fireEvent.pointerMove(rightHandle, { clientX: 560, pointerId: 1 });
    fireEvent.pointerUp(rightHandle, { pointerId: 1 });
    expect(rightHandle).toHaveAttribute("aria-valuenow", "940");

    fireEvent.pointerDown(leftHandle, { button: 0, clientX: 200, pointerId: 2 });
    fireEvent.pointerMove(leftHandle, { clientX: 170, pointerId: 2 });
    fireEvent.pointerUp(leftHandle, { pointerId: 2 });
    expect(leftHandle).toHaveAttribute("aria-valuenow", "1000");

    fireEvent.doubleClick(leftHandle);
    expect(rightHandle).toHaveAttribute("aria-valuenow", "820");

    // Jumping via breadcrumb to root returns to n0 cleanly
    await user.click(screen.getByRole("button", { name: "根卡" }));
    await waitFor(() => expect(screen.getByRole("heading", { name: "正则化与有效自由度" })).toBeVisible());
  });

  it("strips data-selection-mark in captureLiveCardSnapshot so outgoing ghosts cannot hijack return focus", () => {
    const stage = document.createElement("div");
    stage.innerHTML = `
      <article data-live-card="active" id="live-1" data-testid="card">
        <div class="direct-chat__messages">
          <mark class="selection-mark" data-selection-mark="">高亮文本</mark>
        </div>
      </article>
    `;
    const snap = captureLiveCardSnapshot(stage);
    expect(snap).not.toBeNull();
    expect(snap!.clone.querySelector("[data-selection-mark]")).toBeNull();
    expect(snap!.clone.querySelector(".selection-mark")?.textContent).toBe("高亮文本");
  });
});

function buildMultiAndNestedForkItems(): ResearchSessionNodeTreeItem[] {
  const specs: Array<{
    id: string;
    parentNodeId?: string;
    displayName: string;
    nodeKind?: import("@clew/capture-contracts").ResearchNodeKind;
    forkOrigin?: import("@clew/capture-contracts").ResearchNodeForkOrigin;
  }> = [
    { id: "root", displayName: "分布式共识协议" },
    { id: "m1", parentNodeId: "root", displayName: "Raft 领导选举" },
    { id: "m2", parentNodeId: "m1", displayName: "日志复制安全" },
    {
      id: "f1",
      parentNodeId: "root",
      displayName: "Paxos 对照分支",
      nodeKind: "fork",
      forkOrigin: {
        sourceNodeId: "root",
        sourceMessageId: "msg-r1",
        sourceBodyVersionId: "v1",
        sourceNodeLabel: "分布式共识协议",
        forkedTurnCount: 2,
        forkedAt: "2026-10-01T00:00:00.000Z",
      },
    },
    { id: "f1-c1", parentNodeId: "f1", displayName: "Multi-Paxos 优化" },
    {
      id: "f2",
      parentNodeId: "f1-c1",
      displayName: "EPaxos 嵌套分支",
      nodeKind: "fork",
      forkOrigin: {
        sourceNodeId: "f1-c1",
        sourceMessageId: "msg-f1c1",
        sourceBodyVersionId: "v1",
        sourceNodeLabel: "Multi-Paxos 优化",
        forkedTurnCount: 3,
        forkedAt: "2026-10-02T00:00:00.000Z",
      },
    },
    { id: "f2-c1", parentNodeId: "f2", displayName: "无主冲突图" },
    {
      id: "f3",
      parentNodeId: "m1",
      displayName: "PreVote 变体分支",
      nodeKind: "fork",
      forkOrigin: {
        sourceNodeId: "m1",
        sourceMessageId: "msg-m1",
        sourceBodyVersionId: "v1",
        sourceNodeLabel: "Raft 领导选举",
        forkedTurnCount: 1,
        forkedAt: "2026-10-03T00:00:00.000Z",
      },
    },
  ];
  return specs.map((spec) => ({
    node: makeNode({
      id: spec.id,
      sessionId: "root",
      parentNodeId: spec.parentNodeId,
      displayName: spec.displayName,
      nodeKind: spec.nodeKind,
      forkOrigin: spec.forkOrigin,
    }),
    label: spec.displayName,
  }));
}

describe("S3 parallel branch projection & SessionMiniTree / MobileTreeSheet", () => {
  it("projects fork-free sessions into mainline only without fork groups", () => {
    const items: ResearchSessionNodeTreeItem[] = [
      { node: makeNode({ id: "r0", sessionId: "r0", displayName: "纯主线会话" }), label: "纯主线会话" },
      { node: makeNode({ id: "c1", sessionId: "r0", parentNodeId: "r0", displayName: "追问一" }), label: "追问一" },
    ];
    const tree = buildSessionTree(items, { sessionId: "r0", sessionTitle: "纯主线会话" });
    const proj = computeParallelBranchGroups(tree);

    expect(proj.hasForks).toBe(false);
    expect(proj.forks).toHaveLength(0);
    expect(proj.mainline.nodeIds).toEqual(["r0", "c1"]);
    expect(proj.branchIdByNodeId).toEqual({ r0: "main", c1: "main" });
  });

  it("projects multi-fork and nested fork-of-fork topologies into peer depth-0 branches with origin metadata", () => {
    const tree = buildSessionTree(buildMultiAndNestedForkItems(), {
      sessionId: "root",
      sessionTitle: "分布式共识协议",
    });
    const proj = computeParallelBranchGroups(tree);

    expect(proj.hasForks).toBe(true);
    expect(proj.mainline.nodeIds).toEqual(["root", "m1", "m2"]);
    expect(proj.forks.map((f) => f.id)).toEqual(["f3", "f1", "f2"]);

    const f1 = proj.forks.find((f) => f.id === "f1")!;
    expect(f1.nodeIds).toEqual(["f1", "f1-c1"]);
    expect(f1.sourceNodeId).toBe("root");
    expect(f1.sourceNodeLabel).toBe("根卡");
    expect(f1.forkedTurnCount).toBe(2);
    expect(f1.parentBranchId).toBe("main");
    expect(f1.forkLevel).toBe(1);
    expect(formatForkOriginSummary(f1)).toBe("源自「根卡」前 2 轮");

    const f2 = proj.forks.find((f) => f.id === "f2")!;
    expect(f2.nodeIds).toEqual(["f2", "f2-c1"]);
    expect(f2.sourceNodeId).toBe("f1-c1");
    expect(f2.sourceNodeLabel).toBe("Multi-Paxos 优化");
    expect(f2.parentBranchId).toBe("f1");
    expect(f2.forkLevel).toBe(2);
    expect(formatForkOriginSummary(f2)).toBe("源自「Multi-Paxos 优化」前 3 轮");

    const f3 = proj.forks.find((f) => f.id === "f3")!;
    expect(f3.sourceNodeId).toBe("m1");
    expect(f3.sourceNodeLabel).toBe("Raft 领导选举");
    expect(f3.parentBranchId).toBe("main");
    expect(f3.forkLevel).toBe(1);

    // Every fork branch starts at depth = 0 when projected into rows.
    const f2Rows = computeBranchVisibleRows(tree, f2, "f2", new Set(), true);
    expect(f2Rows[0]).toMatchObject({ type: "node", id: "f2", depth: 0, isFork: true });
    expect(f2Rows[1]).toMatchObject({ type: "node", id: "f2-c1", depth: 1, isFork: false });
  });

  it("renders collapsed 56px parallel fork rails (+14px offset) and peer branch switcher pills in SessionMiniTree", async () => {
    const user = userEvent.setup();
    const tree = buildSessionTree(buildDeepTreeItems(), { sessionId: "n0", sessionTitle: "正则化与有效自由度" });
    const onPrefetchNode = vi.fn();
    const onNavigate = vi.fn();

    const { container, rerender } = render(
      <SessionMiniTree
        tree={tree}
        activeNodeId="n0"
        expandedFolds={new Set()}
        expandAll={true}
        shiftX={42}
        onToggleExpandAll={vi.fn()}
        onExpandBranch={vi.fn()}
        onNavigate={onNavigate}
        onPrefetchNode={onPrefetchNode}
      />,
    );

    const aside = container.querySelector(".mini-tree") as HTMLElement;
    expect(aside).toHaveAttribute("data-has-forks", "true");
    expect(aside.style.getPropertyValue("--mini-tree-shift-x")).toBe("42px");
    expect(MINI_TREE_COLLAPSED_WIDTH).toBe(56);
    expect(MINI_TREE_EXPANDED_WIDTH).toBe(280);

    // Collapsed rail SVG strictly 56px wide with horizontal branch-out fork edge from x=12 to x=26 (+14px)
    const railSvg = container.querySelector(".mini-tree__rail-svg")!;
    expect(railSvg).toHaveAttribute("width", "56");
    const forkEdge = railSvg.querySelector('path[data-edge-kind="fork"]')!;
    expect(forkEdge).toBeInTheDocument();
    expect(forkEdge.getAttribute("stroke-dasharray")).toBe("2.5 2");
    expect(forkEdge.getAttribute("d")).toMatch(/^M 12 [\d.]+ L (?:22|26) [\d.]+/);

    // Origin metadata header for fork branch in "all" view
    expect(screen.getByText("源自「根卡」前 1 轮")).toBeInTheDocument();

    // Peer-level branch pills: [全部 | 主线 | ⑂ 隐式正则化]
    const tablist = screen.getByRole("tablist", { name: "平行分支切换" });
    const tabs = Array.from(tablist.querySelectorAll('[role="tab"]'));
    expect(tabs).toHaveLength(3);
    expect(tabs[0]).toHaveTextContent("全部");
    expect(tabs[1]).toHaveTextContent("主线");
    expect(tabs[2]).toHaveTextContent("隐式正则化");

    // Switch to specific fork branch -> renders at depth 0 with only fork nodes visible
    await user.click(tabs[2]!);
    expect(aside).toHaveAttribute("data-branch-filter", "n2");
    expect(container.querySelector('[data-tree-node-id="n2"]')).toHaveAttribute("data-branch-depth", "0");
    expect(container.querySelector('[data-tree-node-id="n7"]')).toHaveAttribute("data-branch-depth", "1");
    expect(container.querySelector('[data-tree-node-id="n1"]')).toBeNull();

    // Hover triggers onPrefetchNode; click triggers onNavigate
    const n7Btn = container.querySelector('[data-tree-node-id="n7"]')!;
    fireEvent.pointerEnter(n7Btn);
    expect(onPrefetchNode).toHaveBeenCalledWith("n7");
    await user.click(n7Btn);
    expect(onNavigate).toHaveBeenCalledWith("n7");

    // Navigating to a node outside the filtered branch automatically resets filter back to "all"
    rerender(
      <SessionMiniTree
        tree={tree}
        activeNodeId="n1"
        expandedFolds={new Set()}
        expandAll={true}
        shiftX={42}
        onToggleExpandAll={vi.fn()}
        onExpandBranch={vi.fn()}
        onNavigate={onNavigate}
        onPrefetchNode={onPrefetchNode}
      />,
    );
    expect(aside).toHaveAttribute("data-branch-filter", "all");
    expect(container.querySelector('[data-tree-node-id="n1"]')).toBeInTheDocument();
  });

  it("keeps all parallel track coordinates within 56px for multi-fork and nested fork-of-fork trees", async () => {
    const user = userEvent.setup();
    const tree = buildSessionTree(buildMultiAndNestedForkItems(), {
      sessionId: "root",
      sessionTitle: "分布式共识协议",
    });

    const { container } = render(
      <SessionMiniTree
        tree={tree}
        activeNodeId="root"
        expandedFolds={new Set()}
        expandAll={true}
        onToggleExpandAll={vi.fn()}
        onExpandBranch={vi.fn()}
        onNavigate={vi.fn()}
      />,
    );

    // 3 fork branches -> 5 tabs: 全部 + 主线 + 3 forks
    const tabs = screen.getAllByRole("tab");
    expect(tabs).toHaveLength(5);

    // Every collapsed dot/fork icon stays strictly inside 56px (<= 48px center)
    const railMarkers = container.querySelectorAll<HTMLElement>(
      ".tree-row__dot, .tree-row__fork-icon, .tree-row__badge-mini",
    );
    expect(railMarkers.length).toBeGreaterThan(0);
    for (const marker of railMarkers) {
      const collapsedX = parseFloat(marker.style.getPropertyValue("--dot-x-collapsed"));
      const expandedX = parseFloat(marker.style.getPropertyValue("--dot-x-expanded"));
      expect(collapsedX).toBeGreaterThanOrEqual(12);
      expect(collapsedX).toBeLessThanOrEqual(48);
      expect(expandedX).toBeGreaterThanOrEqual(12);
      expect(expandedX).toBeLessThanOrEqual(36);
    }

    // Switching to nested fork f2 promotes f2 to depth 0
    await user.click(screen.getByRole("tab", { name: /EPaxos 嵌套分支/ }));
    expect(container.querySelector('[data-tree-node-id="f2"]')).toHaveAttribute("data-branch-depth", "0");
    expect(container.querySelector('[data-tree-node-id="f2-c1"]')).toHaveAttribute("data-branch-depth", "1");
  });

  it("omits branch pills for fork-free sessions in SessionMiniTree", () => {
    const items: ResearchSessionNodeTreeItem[] = [
      { node: makeNode({ id: "r0", sessionId: "r0", displayName: "无分叉会话" }), label: "无分叉会话" },
      { node: makeNode({ id: "c1", sessionId: "r0", parentNodeId: "r0", displayName: "子节点" }), label: "子节点" },
    ];
    const tree = buildSessionTree(items, { sessionId: "r0", sessionTitle: "无分叉会话" });

    render(
      <SessionMiniTree
        tree={tree}
        activeNodeId="r0"
        expandedFolds={new Set()}
        expandAll={false}
        onToggleExpandAll={vi.fn()}
        onExpandBranch={vi.fn()}
        onNavigate={vi.fn()}
      />,
    );

    expect(screen.queryByRole("tablist", { name: "平行分支切换" })).not.toBeInTheDocument();
  });

  it("reuses parallel branch projection in MobileTreeSheet with branch pills and origin metadata", async () => {
    const user = userEvent.setup();
    const tree = buildSessionTree(buildDeepTreeItems(), { sessionId: "n0", sessionTitle: "正则化与有效自由度" });
    const onClose = vi.fn();
    const onNavigate = vi.fn();

    const { container } = render(
      <MobileTreeSheet
        open={true}
        tree={tree}
        activeNodeId="n0"
        onClose={onClose}
        onNavigate={onNavigate}
      />,
    );

    expect(screen.getByRole("dialog", { name: "会话节点树" })).toBeInTheDocument();
    expect(screen.getByText("源自「根卡」前 1 轮")).toBeInTheDocument();
    expect(container.querySelectorAll("[data-mobile-branch-section]")).toHaveLength(2);

    // Filter to fork branch in mobile sheet
    await user.click(screen.getByRole("tab", { name: /隐式正则化/ }));
    expect(container.querySelectorAll("[data-mobile-branch-section]")).toHaveLength(1);
    const forkRow = screen.getByRole("button", { name: "隐式正则化" });
    expect(forkRow).toHaveAttribute("data-branch-depth", "0");

    await user.click(forkRow);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onNavigate).toHaveBeenCalledWith("n2");
  });

  it("adapts bounds and keeps drag/keyboard resize active on 961-1068px narrow desktops without lowering CARD_WIDTH_MIN", () => {
    expect(CARD_WIDTH_MIN).toBe(820);
    expect(clampCardWidth(400)).toBe(820);

    const wideBounds = resolveCardWidthBounds(1200);
    expect(wideBounds).toEqual({ min: 820, max: 1200, defaultWidth: 820 });
    const narrowBounds = resolveCardWidthBounds(640);
    expect(narrowBounds).toEqual({ min: 461, max: 640, defaultWidth: 640 });
    expect(clampCardWidthToStage(820, 640)).toBe(640);
    expect(clampCardWidthToStage(400, 640)).toBe(461);

    // 680px stage (e.g. 1068px viewport minus sidebar & viewport padding) cleanly selects 2-slot tabs
    expect(computeTabLayout(3, 680).left).toBeLessThan(400);

    window.localStorage.setItem(CARD_WIDTH_STORAGE_KEY, "1100");
    function NarrowDeckProbe() {
      const clusterRef = useRef<HTMLDivElement>(null);
      const width = useDeckCardWidth({ clusterRef });
      return (
        <div
          ref={(el) => {
            if (el) Object.defineProperty(el, "clientWidth", { configurable: true, value: 640 });
          }}
        >
          <div ref={clusterRef} data-testid="probe-cluster" style={{ ["--deck-card-width" as string]: `${width.cardWidthPx}px` }}>
            <DeckResizeHandles
              cardWidthPx={width.cardWidthPx}
              minWidthPx={width.minWidthPx}
              maxWidthPx={width.maxWidthPx}
              hidden={!width.canResize}
              onPointerDown={width.handleResizePointerDown}
              onPointerMove={width.handleResizePointerMove}
              onPointerEnd={width.handleResizePointerEnd}
              onKeyDown={width.handleResizeKeyDown}
              onDoubleClick={width.handleResizeDoubleClick}
            />
          </div>
        </div>
      );
    }

    try {
      render(<NarrowDeckProbe />);
      const separators = screen.getAllByRole("separator");
      const leftHandle = separators.find((el) => el.getAttribute("data-resize-side") === "left")!;
      const rightHandle = separators.find((el) => el.getAttribute("data-resize-side") === "right")!;

      expect(rightHandle).toHaveAttribute("aria-valuemin", "461");
      expect(rightHandle).toHaveAttribute("aria-valuemax", "640");
      expect(rightHandle).toHaveAttribute("aria-valuenow", "640");

      fireEvent.keyDown(rightHandle, { key: "ArrowLeft" });
      expect(rightHandle).toHaveAttribute("aria-valuenow", "600");
      fireEvent.keyDown(leftHandle, { key: "ArrowRight" });
      expect(leftHandle).toHaveAttribute("aria-valuenow", "560");
      fireEvent.pointerDown(rightHandle, { button: 0, clientX: 500, pointerId: 1 });
      fireEvent.pointerMove(rightHandle, { clientX: 470, pointerId: 1 });
      fireEvent.pointerUp(rightHandle, { pointerId: 1 });
      expect(rightHandle).toHaveAttribute("aria-valuenow", "500");

      fireEvent.keyDown(rightHandle, { key: "Home" });
      expect(rightHandle).toHaveAttribute("aria-valuenow", "640");
      expect(window.localStorage.getItem(CARD_WIDTH_STORAGE_KEY)).toBe("1100");
    } finally {
      window.localStorage.removeItem(CARD_WIDTH_STORAGE_KEY);
    }
  });
});
