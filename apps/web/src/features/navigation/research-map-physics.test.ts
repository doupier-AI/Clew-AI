import { afterEach, describe, expect, it } from "vitest";
import { makeEdge, makeGraphObservation, makeGraphObservationNode } from "../../test/fakes";
import { createResearchMapPhysics, DEFAULT_MAP_PHYSICS, type ResearchMapPhysics } from "./research-map-physics";
import {
  DEFAULT_MAP_VISUAL_SETTINGS,
  loadMapVisualSettings,
  MAP_VISUAL_SETTINGS_STORAGE_KEY,
  sanitizeMapVisualSettings,
  saveMapVisualSettings,
} from "./ResearchMapVisualSettings";
import { getCachedMapData, setCachedMapPositions } from "./map-view-cache";

afterEach(() => {
  localStorage.clear();
});

function graph(ids = ["a", "b", "c", "d", "e", "f"]) {
  return makeGraphObservation({
    nodes: ids.map((id) => makeGraphObservationNode(id, id)),
    edges: ids.slice(1).map((id, index) => ({ edge: { ...makeEdge("parent-child", ids[index]!, id), kind: "parent-child" as const }, connectivity: "default" as const })),
  });
}
function settle(engine: ResearchMapPhysics) { while (engine.active) engine.step(); }
function edgeLength(engine: ResearchMapPhysics) {
  const points = [...engine.positions().values()];
  return points.slice(1).reduce((sum, point, index) => sum + Math.hypot(point.x - points[index]!.x, point.y - points[index]!.y), 0) / (points.length - 1);
}

describe("continuous research-map physics", () => {
  it("keeps the simulation moving while a force slider is held and cools after release", () => {
    const engine = createResearchMapPhysics(graph());
    const before = engine.positions();
    engine.setAdjusting(true);
    engine.setSettings({ ...DEFAULT_MAP_PHYSICS, repel: 30 });
    expect(engine.positions()).toEqual(before);
    engine.step();
    expect(engine.positions()).not.toEqual(before);
    for (let tick = 0; tick < 300; tick++) engine.step();
    expect(engine.active).toBe(true);
    expect(engine.alpha).toBeCloseTo(.18, 4);
    const held = engine.positions();
    engine.setAdjusting(false);
    expect(engine.positions()).toEqual(held);
    settle(engine);
    expect(engine.active).toBe(false);
  });

  it("increasing center strengthens the inward response from the same position and velocity", () => {
    const observation = graph(Array.from({ length: 45 }, (_, index) => `node-${index}`));
    observation.edges = observation.edges.filter((_, index) => index % 9 !== 8);
    const radius = (engine: ResearchMapPhysics) => {
      const points = [...engine.positions().values()];
      const center = points.reduce((sum, point) => ({ x: sum.x + point.x / points.length, y: sum.y + point.y / points.length }), { x: 0, y: 0 });
      return Math.sqrt(points.reduce((sum, point) => sum + (point.x - center.x) ** 2 + (point.y - center.y) ** 2, 0) / points.length);
    };
    const unchanged = createResearchMapPhysics(observation);
    const increased = createResearchMapPhysics(observation);
    for (const engine of [unchanged, increased]) {
      engine.setSettings({ ...DEFAULT_MAP_PHYSICS, center: 0 });settle(engine);
    }
    expect(unchanged.positions()).toEqual(increased.positions());
    // Resume the unchanged scene too: compare forces at equal simulation energy.
    unchanged.beginDrag("node-0");unchanged.release();
    increased.setSettings({ ...DEFAULT_MAP_PHYSICS, center: .09 });
    settle(unchanged);settle(increased);
    expect(radius(increased)).toBeLessThan(radius(unchanged));
  });

  it("increasing repulsion from zero pushes nodes farther apart under the same other forces", () => {
    const observation = graph();
    const unchanged = createResearchMapPhysics(observation), increased = createResearchMapPhysics(observation);
    for (const engine of [unchanged, increased]) {
      engine.setSettings({ ...DEFAULT_MAP_PHYSICS, repel: 0 });settle(engine);
    }
    unchanged.beginDrag("a");unchanged.release();
    increased.setSettings({ ...DEFAULT_MAP_PHYSICS, repel: .1 });
    settle(unchanged);settle(increased);
    expect(edgeLength(increased)).toBeGreaterThan(edgeLength(unchanged));
  });

  it("stronger links restore the target distance when nodes are either too close or too far apart", () => {
    for (const distance of [30, 260]) {
      const weak = createResearchMapPhysics(graph()), strong = createResearchMapPhysics(graph());
      weak.setSettings({ ...DEFAULT_MAP_PHYSICS, distance, link: .01 });
      strong.setSettings({ ...DEFAULT_MAP_PHYSICS, distance, link: 1 });
      settle(weak);settle(strong);
      expect(Math.abs(edgeLength(strong) - distance)).toBeLessThan(Math.abs(edgeLength(weak) - distance));
    }
  });

  it("changes forces without resetting coordinates, then evolves toward the new distances", () => {
    const engine = createResearchMapPhysics(graph());settle(engine);
    const before = engine.positions(), length = edgeLength(engine);
    engine.setSettings({ ...DEFAULT_MAP_PHYSICS, distance: 240 });
    expect(engine.positions()).toEqual(before);
    settle(engine);
    expect(edgeLength(engine)).toBeGreaterThan(length + 60);
  });

  it("focus changes neither coordinates nor temperature and remains compatible with free dragging", () => {
    const engine = createResearchMapPhysics(graph());settle(engine);
    const before = engine.positions(), alpha = engine.alpha;
    engine.focus("b");engine.step();
    expect(engine.positions()).toEqual(before);expect(engine.alpha).toBe(alpha);
    engine.beginDrag("c");
    const c = before.get("c")!;
    engine.hold("c", { x: c.x + 130, y: c.y - 70 });
    for (let tick = 0; tick < 30; tick++) engine.step();
    expect(engine.positions().get("b")).toEqual(before.get("b"));
    expect(engine.positions().get("f")).not.toEqual(before.get("f"));
    engine.release();settle(engine);
    const moved = engine.positions();
    engine.focus("d");engine.focus(undefined);engine.step();
    expect(engine.positions()).toEqual(moved);
  });

  it("keeps existing coordinates when nodes arrive or filters hide and restore nodes", () => {
    const engine = createResearchMapPhysics(graph(["a", "b"]));settle(engine);
    const before = engine.positions();
    engine.sync(graph(["a", "b", "c"]));
    expect(engine.positions().get("a")).toEqual(before.get("a"));
    expect(engine.positions().get("b")).toEqual(before.get("b"));
    const c = engine.positions().get("c")!;
    expect(Math.hypot(c.x - before.get("b")!.x, c.y - before.get("b")!.y)).toBeCloseTo(DEFAULT_MAP_PHYSICS.distance);
    engine.sync(graph(["a"]));engine.sync(graph(["a", "b", "c"]));
    expect(engine.positions().get("b")).toEqual(before.get("b"));
    expect(engine.positions().get("c")).toEqual(c);
  });

  it("cancels a drag by restoring the actual simulation state", () => {
    const engine = createResearchMapPhysics(graph());settle(engine);
    const before = engine.positions();engine.beginDrag("a");engine.hold("a", { x: 400, y: 200 });
    for (let tick = 0; tick < 10; tick++) engine.step();
    engine.release(true);
    expect(engine.positions()).toEqual(before);expect(engine.active).toBe(false);
  });

  it("settles with finite coordinates at both ends of the supported force controls", () => {
    const engine = createResearchMapPhysics(graph());
    for (const settings of [{ center: 0, repel: 0, link: 0, distance: 30 }, { center: 1, repel: 50, link: 1, distance: 260 }]) {
      engine.setSettings(settings);settle(engine);
      expect([...engine.positions().values()].every(({ x, y }) => Number.isFinite(x) && Number.isFinite(y))).toBe(true);
    }
  });

  it("can cancel a drag after filtering changes the simulation's node indices", () => {
    const engine = createResearchMapPhysics(graph(["a", "b", "c"]));
    const before = engine.positions().get("c");
    engine.beginDrag("c");engine.hold("c", { x: 400, y: 200 });
    engine.sync(graph(["c"]));engine.release(true);
    expect(engine.positions().get("c")).toEqual(before);
    engine.setSettings({ ...DEFAULT_MAP_PHYSICS, repel: 20 });settle(engine);
    const point = engine.positions().get("c")!;
    expect(Number.isFinite(point.x) && Number.isFinite(point.y)).toBe(true);
  });

  it("places fork branches slightly closer to their parent than parent-child drilldowns", () => {
    const forkGraph = makeGraphObservation({
      nodes: [
        makeGraphObservationNode("root", "根"),
        makeGraphObservationNode("drill", "下钻"),
        makeGraphObservationNode("fork-1", "分支", { nodeKind: "fork" }),
      ],
      edges: [
        { edge: { ...makeEdge("parent-child", "root", "drill"), kind: "parent-child" }, connectivity: "default" },
        { edge: { ...makeEdge("fork", "root", "fork-1"), kind: "fork" }, connectivity: "default" },
      ],
    });
    const engine = createResearchMapPhysics(forkGraph);
    engine.setSettings({ center: 0, repel: 0, link: 1, distance: 120 });
    settle(engine);
    const pos = engine.positions();
    const root = pos.get("root")!;
    const drillDist = Math.hypot(pos.get("drill")!.x - root.x, pos.get("drill")!.y - root.y);
    const forkDist = Math.hypot(pos.get("fork-1")!.x - root.x, pos.get("fork-1")!.y - root.y);
    expect(drillDist).toBeCloseTo(120, 1);
    expect(forkDist).toBeCloseTo(120 * 0.86, 1);
    expect(forkDist).toBeLessThan(drillDist);
  });

  it("reuses cached cooled positions without cold warmup and supports deferred warmup during radial transitions", () => {
    const sample = graph(["a", "b", "c"]);
    const initial = new Map([
      ["a", { x: -40, y: 10 }],
      ["b", { x: 40, y: -15 }],
      ["c", { x: 80, y: 30 }],
    ]);
    const seeded = createResearchMapPhysics(sample, DEFAULT_MAP_PHYSICS, { initialPositions: initial });
    expect(seeded.active).toBe(false);
    expect(seeded.warmupPending).toBe(false);
    expect(seeded.positions().get("a")).toEqual({ x: -40, y: 10 });
    expect(seeded.positions().get("c")).toEqual({ x: 80, y: 30 });

    const deferred = createResearchMapPhysics(sample, DEFAULT_MAP_PHYSICS, { deferWarmup: true });
    expect(deferred.active).toBe(false);
    expect(deferred.warmupPending).toBe(true);
    expect(deferred.runDeferredWarmup()).toBe(true);
    expect(deferred.warmupPending).toBe(false);
    expect(deferred.active).toBe(false);
    expect([...deferred.positions().values()].every((p) => Number.isFinite(p.x) && Number.isFinite(p.y))).toBe(true);
  });

  it("preserves existing coordinates on partial initialPositions and relaxes only newly added nodes gently", () => {
    const sample = graph(["a", "b", "c"]);
    const initial = new Map([
      ["a", { x: -120, y: 40 }],
      ["b", { x: 20, y: -30 }],
    ]);
    const partial = createResearchMapPhysics(sample, DEFAULT_MAP_PHYSICS, { initialPositions: initial });
    expect(partial.active).toBe(false);
    expect(partial.warmupPending).toBe(false);
    expect(partial.positions().get("a")).toEqual({ x: -120, y: 40 });
    expect(partial.positions().get("b")).toEqual({ x: 20, y: -30 });
    const c = partial.positions().get("c")!;
    expect(Number.isFinite(c.x) && Number.isFinite(c.y)).toBe(true);
    expect(Math.hypot(c.x - 20, c.y - (-30))).toBeGreaterThan(20);
    expect(Math.hypot(c.x - 20, c.y - (-30))).toBeLessThan(260);

    const deferredPartial = createResearchMapPhysics(sample, DEFAULT_MAP_PHYSICS, {
      initialPositions: initial,
      deferWarmup: true,
    });
    expect(deferredPartial.warmupPending).toBe(true);
    expect(deferredPartial.positions().get("a")).toEqual({ x: -120, y: 40 });
    expect(deferredPartial.positions().get("b")).toEqual({ x: 20, y: -30 });
    expect(deferredPartial.runDeferredWarmup()).toBe(true);
    expect(deferredPartial.positions().get("a")).toEqual({ x: -120, y: 40 });
    expect(deferredPartial.positions().get("b")).toEqual({ x: 20, y: -30 });
  });

  it("exports full cached positions when nodes are filtered out and merges cached map positions without erasing hidden nodes", () => {
    const engine = createResearchMapPhysics(graph(["a", "b", "c"]));
    settle(engine);
    const fullBefore = engine.positions();
    engine.sync(graph(["a"]));
    expect(engine.positions().get("b")).toEqual(fullBefore.get("b"));
    expect(engine.positions().get("c")).toEqual(fullBefore.get("c"));
    expect(engine.activePositions().has("b")).toBe(false);

    const apiKey = {};
    setCachedMapPositions(apiKey, new Map([["a", { x: 1, y: 2 }], ["hidden", { x: 99, y: -88 }]]));
    setCachedMapPositions(apiKey, new Map([["a", { x: 10, y: 20 }]]));
    const cached = getCachedMapData(apiKey).positions!;
    expect(cached.get("a")).toEqual({ x: 10, y: 20 });
    expect(cached.get("hidden")).toEqual({ x: 99, y: -88 });
  });

  it("persists and validates MapVisualSettings in localStorage", () => {
    expect(loadMapVisualSettings()).toEqual(DEFAULT_MAP_VISUAL_SETTINGS);

    const custom = {
      colorMode: "lifecycle" as const,
      showArrows: true,
      nodeScale: 1.4,
      titleOpacity: 0.25,
      lineWidth: 1.8,
      showIsolates: false,
      physics: { center: 0.5, repel: 28, link: 0.6, distance: 150 },
    };
    saveMapVisualSettings(custom);
    expect(loadMapVisualSettings()).toEqual(custom);

    localStorage.setItem(
      MAP_VISUAL_SETTINGS_STORAGE_KEY,
      JSON.stringify({
        colorMode: "invalid-mode",
        showArrows: "yes",
        nodeScale: 99,
        titleOpacity: -3,
        lineWidth: NaN,
        physics: { center: 5, repel: -10, link: 0.5, distance: 999 },
      }),
    );
    expect(loadMapVisualSettings()).toEqual({
      colorMode: "project",
      showArrows: false,
      nodeScale: 2,
      titleOpacity: 0,
      lineWidth: 0.7,
      showIsolates: true,
      physics: { center: 1, repel: 0, link: 0.5, distance: 260 },
    });
    expect(sanitizeMapVisualSettings("corrupt")).toEqual(DEFAULT_MAP_VISUAL_SETTINGS);
  });
});
