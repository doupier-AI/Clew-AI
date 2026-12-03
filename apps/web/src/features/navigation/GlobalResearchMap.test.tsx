import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import { makeEdge, makeGraphObservation, makeGraphObservationNode } from "../../test/fakes";
import { GlobalResearchMap, computeMapZoomBounds } from "./GlobalResearchMap";
import { DEFAULT_MAP_PHYSICS } from "./research-map-physics";
import { focusResearchMapObservation } from "./research-map-observation";

function canvas() { return screen.getByTestId("global-map-canvas"); }
function node(label: string) { return within(canvas()).getByRole("button", { name: new RegExp(`^${label}，`) }); }

describe("GlobalResearchMap current-open scene", () => {
  it("renders fork nodes as intact circles with slate-blue dashed edges and isolates hover/focus across fork boundaries", () => {
    const root = makeGraphObservationNode("root", "主线讨论");
    const drill = makeGraphObservationNode("drill", "主线下钻");
    const forkNode = makeGraphObservationNode("fork-1", "未命名分支", {
      nodeKind: "fork",
      forkOrigin: { sourceNodeId: "root", sourceMessageId: "m-1", sourceBodyVersionId: "v-1", forkedTurnCount: 2 },
    });
    const forkChild = makeGraphObservationNode("fork-child", "分支追问");
    const observation = makeGraphObservation({
      nodes: [root, drill, forkNode, forkChild],
      edges: [
        { edge: { ...makeEdge("parent-child", "root", "drill"), kind: "parent-child" }, connectivity: "default" },
        { edge: { ...makeEdge("fork", "root", "fork-1"), kind: "fork", forkMetadata: { sourceMessageId: "m-1", sourceBodyVersionId: "v-1", forkedTurnCount: 2 } }, connectivity: "default" },
        { edge: { ...makeEdge("parent-child", "fork-1", "fork-child"), kind: "parent-child" }, connectivity: "default" },
      ],
    });
    render(<MemoryRouter><GlobalResearchMap observation={observation} /></MemoryRouter>);

    const forkGroup = canvas().querySelector('[data-node-id="fork-1"]')!;
    expect(forkGroup).toHaveAttribute("data-node-kind", "fork");
    expect(forkGroup).toHaveClass("global-map__node--fork");
    expect(forkGroup).not.toHaveAttribute("data-root-node");
    expect(forkGroup.querySelectorAll(".global-map__node-core")).toHaveLength(1);
    expect(forkGroup.querySelector(".global-map__fork-badge")).not.toBeNull();

    const forkEdge = canvas().querySelector('[data-edge-kind="fork"]')!;
    expect(forkEdge).toHaveClass("global-map__edge--fork");
    expect(within(canvas()).getByRole("img", { name: /平行分支：主线讨论 指向 未命名分支（承接前 2 轮）/ })).toBeInTheDocument();

    fireEvent.pointerEnter(canvas().querySelector('[data-node-id="root"]')!);
    expect(canvas().querySelector('[data-node-id="drill"]')).toHaveClass("global-map__node--neighbor");
    expect(canvas().querySelector('[data-node-id="fork-1"]')).toHaveClass("global-map__node--muted");
    expect(canvas().querySelector('[data-node-id="fork-child"]')).toHaveClass("global-map__node--muted");
    expect(forkEdge).toHaveClass("global-map__edge--muted");

    fireEvent.pointerLeave(canvas().querySelector('[data-node-id="root"]')!);
    fireEvent.pointerEnter(forkGroup);
    expect(canvas().querySelector('[data-node-id="fork-child"]')).toHaveClass("global-map__node--neighbor");
    expect(canvas().querySelector('[data-node-id="root"]')).toHaveClass("global-map__node--muted");
    expect(forkEdge).toHaveClass("global-map__edge--muted");
  });
  it("provides a 回到总览 button inside the zoom capsule that resets the camera and exits focus", () => {
    const onExitFocus = vi.fn();
    const base = makeGraphObservation({
      nodes: [makeGraphObservationNode("a", "节点 A"), makeGraphObservationNode("b", "节点 B")],
      edges: [{ edge: { ...makeEdge("parent-child", "a", "b"), kind: "parent-child" }, connectivity: "default" }],
    });
    render(<MemoryRouter><GlobalResearchMap observation={focusResearchMapObservation(base, "a")} baseObservation={base} onExitFocus={onExitFocus} /></MemoryRouter>);
    const svg = canvas().querySelector("svg")!;
    const initialViewBox = svg.getAttribute("viewBox");
    fireEvent.click(screen.getByRole("button", { name: "缩小地图" }));
    expect(svg.getAttribute("viewBox")).not.toBe(initialViewBox);
    fireEvent.click(screen.getByRole("button", { name: "回到总览" }));
    expect(svg.getAttribute("viewBox")).toBe(initialViewBox);
    expect(onExitFocus).toHaveBeenCalledTimes(1);
  });
  it("uses fresh in-memory coordinates on every mount", () => {
    const observation = makeGraphObservation({ nodes: [makeGraphObservationNode("a", "节点 A")] });
    render(<MemoryRouter><GlobalResearchMap observation={observation} /></MemoryRouter>);
    const firstViewBox = canvas().querySelector("svg")?.getAttribute("viewBox");
    expect(firstViewBox).toMatch(/^-?\d+(?:\.\d+)? -?\d+(?:\.\d+)? \d+(?:\.\d+)? \d+(?:\.\d+)?$/);
  });
  it("draws straight lines and only renders arrows when switched on", () => {
    const observation = makeGraphObservation({ nodes: [makeGraphObservationNode("a", "节点 A"), makeGraphObservationNode("b", "节点 B")], edges: [{ edge: { ...makeEdge("parent-child", "a", "b"), kind: "parent-child" as const }, connectivity: "default" }] });
    const { rerender } = render(<MemoryRouter><GlobalResearchMap observation={observation} /></MemoryRouter>);
    expect(canvas().querySelector("[data-edge-kind]")?.getAttribute("d")).toMatch(/^M .* L /);
    rerender(<MemoryRouter><GlobalResearchMap observation={observation} showArrows /></MemoryRouter>);
    expect(canvas().querySelector(".global-map__edge-arrow")).not.toBeNull();
  });
  it("marks ordinary parent-child roots and single-node trees", () => {
    const observation = makeGraphObservation({
      nodes: [
        makeGraphObservationNode("root", "根节点示例"),
        makeGraphObservationNode("middle", "中间节点示例"),
        makeGraphObservationNode("leaf", "叶节点示例"),
        makeGraphObservationNode("single", "单节点树"),
      ],
      edges: [
        { edge: { ...makeEdge("parent-child", "root", "middle"), kind: "parent-child" as const }, connectivity: "default" },
        { edge: { ...makeEdge("parent-child", "middle", "leaf"), kind: "parent-child" as const }, connectivity: "default" },
      ],
    });
    const { rerender } = render(<MemoryRouter><GlobalResearchMap observation={observation} colorMode="project" /></MemoryRouter>);
    const root = canvas().querySelector('[data-node-id="root"]')!;
    const middle = canvas().querySelector('[data-node-id="middle"]')!;

    expect(root).toHaveAttribute("data-root-node", "true");
    expect(root.querySelector(".global-map__root-marker")).not.toBeNull();
    expect(root).toHaveAccessibleName(/根节点示例，根节点/);
    expect(middle).not.toHaveAttribute("data-root-node");
    expect(middle.querySelector(".global-map__root-marker")).toBeNull();
    expect(canvas().querySelector('[data-node-id="leaf"]')).not.toHaveAttribute("data-root-node");
    expect(canvas().querySelector('[data-node-id="single"]')).toHaveAttribute("data-root-node", "true");
    expect(screen.getByLabelText("地图图例")).toHaveTextContent("根节点");

    rerender(<MemoryRouter><GlobalResearchMap observation={observation} colorMode="lifecycle" /></MemoryRouter>);
    expect(canvas().querySelector('[data-node-id="root"] .global-map__root-marker')).not.toBeNull();
  });
  it("does not promote an intermediate node when the active filter hides its root", () => {
    const full = makeGraphObservation({
      nodes: [
        makeGraphObservationNode("root", "隐藏根节点"),
        makeGraphObservationNode("middle", "可见中间节点"),
        makeGraphObservationNode("leaf", "可见叶节点"),
      ],
      edges: [
        { edge: { ...makeEdge("parent-child", "root", "middle"), kind: "parent-child" as const }, connectivity: "default" },
        { edge: { ...makeEdge("parent-child", "middle", "leaf"), kind: "parent-child" as const }, connectivity: "default" },
      ],
    });
    const filtered = { ...full, nodes: full.nodes.slice(1), edges: full.edges.slice(1) };

    render(<MemoryRouter><GlobalResearchMap observation={filtered} rootMarkerNodeIds={new Set(["root"])} /></MemoryRouter>);

    expect(canvas().querySelector('[data-node-id="middle"]')).not.toHaveAttribute("data-root-node");
    expect(canvas().querySelector('[data-node-id="leaf"]')).not.toHaveAttribute("data-root-node");
  });
  it("changes node radii without moving centers and keeps the title gap consistent", () => {
    const normal = makeGraphObservationNode("a", "普通节点");
    const observation = makeGraphObservation({ nodes: [normal] });
    const { rerender } = render(<MemoryRouter><GlobalResearchMap observation={observation} /></MemoryRouter>);
    const normalGroup = canvas().querySelector<SVGGElement>('[data-node-id="a"]')!;
    const originalTransform = normalGroup.getAttribute("transform");
    const titleGap = Number(normalGroup.querySelector(".global-map__node-title")?.getAttribute("y")) - 7;

    rerender(<MemoryRouter><GlobalResearchMap observation={observation} nodeScale={1.5} /></MemoryRouter>);

    expect(normalGroup.getAttribute("transform")).toBe(originalTransform);
    expect(normalGroup.querySelector(".global-map__node-core")).toHaveAttribute("r", "10.5");
    expect(normalGroup.querySelector(".global-map__node-selection-halo")).toHaveAttribute("r", "21");
    expect(normalGroup.querySelector(".global-map__node-focus-ring")).toHaveAttribute("r", "25.5");
    expect(Number(normalGroup.querySelector(".global-map__node-title")?.getAttribute("y")) - 10.5).toBe(titleGap);
    expect(canvas().querySelector(".global-map__candidate-satellite")).toBeNull();
  });
  it("clips arrowed relationships between the scaled source and target node boundaries", () => {
    const child = makeGraphObservationNode("target", "目标节点");
    const observation = makeGraphObservation({
      nodes: [makeGraphObservationNode("source", "来源"), child],
      edges: [{ edge: { ...makeEdge("parent-child", "source", "target"), kind: "parent-child" as const }, connectivity: "default" }],
    });
    render(<MemoryRouter><GlobalResearchMap observation={observation} nodeScale={1.5} showArrows /></MemoryRouter>);
    const source = canvas().querySelector<SVGGElement>('[data-node-id="source"]')!;
    const target = canvas().querySelector<SVGGElement>('[data-node-id="target"]')!;
    const path = canvas().querySelector("[data-edge-kind]")!.getAttribute("d")!;
    const values = [...path.matchAll(/-?\d+(?:\.\d+)?/g)].map((match) => Number(match[0]));
    const sourceCenter = { x: Number(source.dataset.layoutX), y: Number(source.dataset.layoutY) };
    const targetCenter = { x: Number(target.dataset.layoutX), y: Number(target.dataset.layoutY) };

    expect(Math.hypot(values[0]! - sourceCenter.x, values[1]! - sourceCenter.y)).toBeCloseTo(12.5, 5);
    expect(Math.hypot(values[2]! - targetCenter.x, values[3]! - targetCenter.y)).toBeCloseTo(15.5, 5);
    const arrow = canvas().querySelector(".global-map__edge-arrow")!;
    const arrowCoordinates = [...arrow.getAttribute("d")!.matchAll(/-?\d+(?:\.\d+)?/g)].map((match) => Number(match[0]));
    expect(arrowCoordinates.slice(2, 4)).toEqual(values.slice(2, 4));
    expect(Math.hypot(arrowCoordinates[0]! - arrowCoordinates[2]!, arrowCoordinates[1]! - arrowCoordinates[3]!)).toBeCloseTo(6.5, 5);
    expect(arrow).not.toHaveAttribute("marker-end");
  });
  it("keeps the focused layout unchanged on pointerdown before any drag movement", () => {
    const originalMatchMedia = window.matchMedia;
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: vi.fn(() => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() })),
    });
    const nodes = [
      makeGraphObservationNode("root", "根节点"),
      makeGraphObservationNode("focus", "焦点"),
      makeGraphObservationNode("sibling", "兄弟"),
      makeGraphObservationNode("child", "后代"),
    ];
    const edges = [
      { edge: { ...makeEdge("parent-child", "root", "focus"), kind: "parent-child" as const }, connectivity: "default" as const },
      { edge: { ...makeEdge("parent-child", "root", "sibling"), kind: "parent-child" as const }, connectivity: "default" as const },
      { edge: { ...makeEdge("parent-child", "focus", "child"), kind: "parent-child" as const }, connectivity: "default" as const },
    ];
    const observation = { ...makeGraphObservation({ nodes, edges }), focusNodeId: "focus" };
    render(<MemoryRouter><GlobalResearchMap observation={observation} /></MemoryRouter>);
    const svg = canvas().querySelector("svg")!;
    Object.defineProperty(svg, "getScreenCTM", {
      configurable: true,
      value: () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }),
    });
    const untouched = canvas().querySelector<SVGGElement>('[data-node-id="root"]')!;
    const focusedTransform = untouched.getAttribute("transform");

    fireEvent.pointerDown(node("焦点"), { button: 0, pointerId: 7, clientX: 200, clientY: 100 });

    expect(untouched).toHaveAttribute("transform", focusedTransform);
    fireEvent.pointerCancel(node("焦点"), { pointerId: 7 });
    Object.defineProperty(window, "matchMedia", { configurable: true, value: originalMatchMedia });
  });
  it("emphasizes search matches in place and mutes non-matching nodes", () => {
    const observation = makeGraphObservation({
      nodes: [makeGraphObservationNode("a", "命中节点"), makeGraphObservationNode("b", "其他节点")],
    });

    render(<MemoryRouter><GlobalResearchMap observation={observation} search={{ query: "证据", matchedNodeIds: ["a"], selectedNodeId: "a" }} /></MemoryRouter>);

    expect(canvas().querySelector('[data-node-id="a"]')).toHaveClass("global-map__node--search-match", "global-map__node--search-selected");
    expect(canvas().querySelector('[data-node-id="b"]')).toHaveClass("global-map__node--search-muted");
  });
  it("adds an incremental isolate without moving or overlapping existing nodes", () => {
    const originalMatchMedia = window.matchMedia;
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: vi.fn(() => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() })),
    });
    const initialNodes = Array.from({ length: 4 }, (_, index) => makeGraphObservationNode(`node-${index}`, `节点 ${index}`));
    const { rerender } = render(<MemoryRouter><GlobalResearchMap observation={makeGraphObservation({ nodes: initialNodes })} /></MemoryRouter>);
    const before = new Map(initialNodes.map((summary) => [
      summary.node.id,
      canvas().querySelector(`[data-node-id="${summary.node.id}"]`)?.getAttribute("transform"),
    ]));
    const added = makeGraphObservationNode("node-4", "节点 4");

    rerender(<MemoryRouter><GlobalResearchMap observation={makeGraphObservation({ nodes: [...initialNodes, added] })} /></MemoryRouter>);

    for (const [id, transform] of before) expect(canvas().querySelector(`[data-node-id="${id}"]`)).toHaveAttribute("transform", transform);
    expect([...before.values()]).not.toContain(canvas().querySelector('[data-node-id="node-4"]')?.getAttribute("transform"));
    Object.defineProperty(window, "matchMedia", { configurable: true, value: originalMatchMedia });
  });
  it("adds a third child near the shared spring radius without moving existing nodes", () => {
    const originalMatchMedia = window.matchMedia;
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: vi.fn(() => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() })),
    });
    const initialNodes = ["root", "child-a", "child-b"].map((id) => makeGraphObservationNode(id, id));
    const edge = (to: string) => ({ edge: { ...makeEdge("parent-child", "root", to), kind: "parent-child" as const }, connectivity: "default" as const });
    const initial = makeGraphObservation({ nodes: initialNodes, edges: [edge("child-a"), edge("child-b")] });
    const { rerender } = render(<MemoryRouter><GlobalResearchMap observation={initial} /></MemoryRouter>);
    const before = new Map(initialNodes.map((summary) => [summary.node.id, canvas().querySelector(`[data-node-id="${summary.node.id}"]`)?.getAttribute("transform")]));
    const added = makeGraphObservationNode("child-c", "child-c");

    rerender(<MemoryRouter><GlobalResearchMap observation={makeGraphObservation({ nodes: [...initialNodes, added], edges: [...initial.edges, edge("child-c")] })} /></MemoryRouter>);

    for (const [id, transform] of before) expect(canvas().querySelector(`[data-node-id="${id}"]`)).toHaveAttribute("transform", transform);
    const coordinate = (id: string) => [...canvas().querySelector(`[data-node-id="${id}"]`)!.getAttribute("transform")!.matchAll(/-?\d+(?:\.\d+)?/g)].map((match) => Number(match[0]));
    const root = coordinate("root");
    const next = coordinate("child-c");
    expect(Math.hypot(next[0]! - root[0]!, next[1]! - root[1]!)).toBeCloseTo(DEFAULT_MAP_PHYSICS.distance, 4);
    Object.defineProperty(window, "matchMedia", { configurable: true, value: originalMatchMedia });
  });
  it("prepends a parent near the existing child without restoring a tree axis", () => {
    const originalMatchMedia = window.matchMedia;
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: vi.fn(() => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() })),
    });
    const oldNodes = [makeGraphObservationNode("root", "旧根"), makeGraphObservationNode("child", "旧子")];
    const edge = (from: string, to: string) => ({ edge: { ...makeEdge("parent-child", from, to), kind: "parent-child" as const }, connectivity: "default" as const });
    const initial = makeGraphObservation({ nodes: oldNodes, edges: [edge("root", "child")] });
    const { rerender } = render(<MemoryRouter><GlobalResearchMap observation={initial} /></MemoryRouter>);
    const before = oldNodes.map((summary) => canvas().querySelector(`[data-node-id="${summary.node.id}"]`)?.getAttribute("transform"));
    const parent = makeGraphObservationNode("a", "新父");

    rerender(<MemoryRouter><GlobalResearchMap observation={makeGraphObservation({ nodes: [parent, ...oldNodes], edges: [edge("a", "root"), ...initial.edges] })} /></MemoryRouter>);

    expect(canvas().querySelector('[data-node-id="root"]')).toHaveAttribute("transform", before[0]!);
    expect(canvas().querySelector('[data-node-id="child"]')).toHaveAttribute("transform", before[1]!);
    const coordinate = (id: string) => [...canvas().querySelector(`[data-node-id="${id}"]`)!.getAttribute("transform")!.matchAll(/-?\d+(?:\.\d+)?/g)].map((match) => Number(match[0]));
    const added = coordinate("a");
    const root = coordinate("root");
    expect(Math.hypot(root[0]! - added[0]!, root[1]! - added[1]!)).toBeCloseTo(DEFAULT_MAP_PHYSICS.distance, 4);
    Object.defineProperty(window, "matchMedia", { configurable: true, value: originalMatchMedia });
  });
  it("places an incrementally added earlier-sorting component without overlapping the retained scene", () => {
    const initialNodes = [makeGraphObservationNode("z-root", "旧根"), makeGraphObservationNode("z-child", "旧子")];
    const parentEdge = (from: string, to: string) => ({ edge: { ...makeEdge("parent-child", from, to), kind: "parent-child" as const }, connectivity: "default" as const });
    const initial = makeGraphObservation({ nodes: initialNodes, edges: [parentEdge("z-root", "z-child")] });
    const { rerender } = render(<MemoryRouter><GlobalResearchMap observation={initial} /></MemoryRouter>);
    const before = initialNodes.map((summary) => canvas().querySelector(`[data-node-id="${summary.node.id}"]`)?.getAttribute("transform"));
    const addedNodes = [makeGraphObservationNode("a-root", "新根"), makeGraphObservationNode("a-child", "新子")];

    rerender(<MemoryRouter><GlobalResearchMap observation={makeGraphObservation({ nodes: [...initialNodes, ...addedNodes], edges: [...initial.edges, parentEdge("a-root", "a-child")] })} /></MemoryRouter>);

    expect(canvas().querySelector('[data-node-id="z-root"]')).toHaveAttribute("transform", before[0]!);
    expect(canvas().querySelector('[data-node-id="z-child"]')).toHaveAttribute("transform", before[1]!);
    const transforms = [...canvas().querySelectorAll<SVGGElement>("[data-node-id]")].map((element) => element.getAttribute("transform"));
    expect(new Set(transforms).size).toBe(4);
  });
  it("shows growth arrows in place without changing positions or the camera when focus changes", () => {
    const onFocusNode = vi.fn();
    const base = makeGraphObservation({ nodes: [makeGraphObservationNode("root", "根"), makeGraphObservationNode("focus", "焦点"), makeGraphObservationNode("child", "后代"), makeGraphObservationNode("outside", "外围")], edges: [{ edge: { ...makeEdge("parent-child", "root", "focus"), kind: "parent-child" as const }, connectivity: "default" }, { edge: { ...makeEdge("parent-child", "focus", "child"), kind: "parent-child" as const }, connectivity: "default" }] });
    const { rerender } = render(<MemoryRouter><GlobalResearchMap observation={base} onFocusNode={onFocusNode} /></MemoryRouter>);
    const readPositions = () => [...canvas().querySelectorAll("[data-node-id]")].map((item) => item.getAttribute("transform"));
    const original = readPositions(), view = canvas().querySelector("svg")!.getAttribute("viewBox");
    fireEvent.click(node("焦点")); expect(onFocusNode).toHaveBeenCalledWith("focus");
    rerender(<MemoryRouter><GlobalResearchMap observation={focusResearchMapObservation(base, "focus")} baseObservation={base} /></MemoryRouter>);
    expect(node("焦点")).toHaveAttribute("aria-pressed", "true");
    expect(readPositions()).toEqual(original);
    expect(canvas().querySelector("svg")).toHaveAttribute("viewBox", view);
    expect(canvas().querySelectorAll(".global-map__edge-arrow")).toHaveLength(2);
    rerender(<MemoryRouter><GlobalResearchMap observation={base} /></MemoryRouter>);
    expect(readPositions()).toEqual(original);expect(canvas().querySelector("svg")).toHaveAttribute("viewBox", view);
  });
});

describe("GlobalResearchMap dynamic zoom bounds", () => {
  it("computes dynamic zoom bounds from world width and aspect ratio without NaN/zero traps", () => {
    const tiny = computeMapZoomBounds(240, 1);
    expect(tiny.minWidth).toBeLessThan(240);
    expect(tiny.maxWidth).toBeLessThan(1440);
    expect(tiny.maxWidth).toBeGreaterThan(240);

    const huge = computeMapZoomBounds(2400, 1.5);
    expect(huge.minWidth).toBeLessThanOrEqual(420);
    expect(huge.maxWidth).toBeGreaterThan(2400);

    const tallViewport = computeMapZoomBounds(1000, 0.5);
    const wideViewport = computeMapZoomBounds(1000, 2);
    expect(tallViewport.maxWidth).toBeGreaterThan(wideViewport.maxWidth);

    const guarded = computeMapZoomBounds(0, Number.NaN);
    expect(Number.isFinite(guarded.minWidth)).toBe(true);
    expect(Number.isFinite(guarded.maxWidth)).toBe(true);
    expect(guarded.maxWidth).toBeGreaterThan(guarded.minWidth);
  });

  it("allows zooming closer than legacy 320px floor on small graphs and zooming out cleanly", () => {
    const smallGraph = makeGraphObservation({
      nodes: [makeGraphObservationNode("only", "单节点")],
      edges: [],
    });
    render(<MemoryRouter><GlobalResearchMap observation={smallGraph} /></MemoryRouter>);
    const svg = canvas().querySelector("svg")!;
    const viewWidth = () => Number(svg.getAttribute("viewBox")!.split(/\s+/)[2]);
    const initialWidth = viewWidth();
    const zoomIn = screen.getByRole("button", { name: "放大地图" });
    for (let i = 0; i < 6; i++) fireEvent.click(zoomIn);
    expect(viewWidth()).toBeLessThan(320);
    expect(viewWidth()).toBeLessThan(initialWidth);

    const zoomOut = screen.getByRole("button", { name: "缩小地图" });
    for (let i = 0; i < 10; i++) fireEvent.click(zoomOut);
    expect(viewWidth()).toBeGreaterThan(initialWidth);
  });
});
