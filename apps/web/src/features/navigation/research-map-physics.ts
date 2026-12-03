import { forceCollide, forceLink, forceManyBody, forceSimulation, forceX, forceY, type SimulationLinkDatum, type SimulationNodeDatum } from "d3-force";
import type { ResearchGraphObservation } from "@clew/capture-contracts";
import type { MapPoint } from "./research-map-geometry";

export interface MapPhysicsSettings {
  center: number;
  repel: number;
  link: number;
  distance: number;
}

export const DEFAULT_MAP_PHYSICS: Readonly<MapPhysicsSettings> = { center: .35, repel: 14, link: .32, distance: 100 };

type MapSpringKind = "parent-child" | "fork";

interface Particle extends SimulationNodeDatum {
  id: string;
  radius: number;
  x: number;
  y: number;
  vx: number;
  vy: number;
}

interface Spring extends SimulationLinkDatum<Particle> {
  kind: MapSpringKind;
}

const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));

function targetLinkDistance(kind: MapSpringKind, baseDistance: number): number {
  return kind === "fork" ? Math.max(36, baseDistance * 0.86) : baseDistance;
}

function targetLinkStrength(kind: MapSpringKind, baseStrength: number): number {
  return kind === "fork" ? Math.min(1, baseStrength * 1.15) : baseStrength;
}

export interface ResearchMapPhysicsOptions {
  /** 复用上次访问已冷却的节点坐标，避免重进 /map 时重跑 300 轮同步物理预热。 */
  initialPositions?: ReadonlyMap<string, MapPoint>;
  /** 圆形转场期间延后重计算预热，避免在 460ms clip-path 动画中途阻塞主线程。 */
  deferWarmup?: boolean;
}

/** One simulation owns positions and velocities throughout the current map visit. */
export function createResearchMapPhysics(
  observation: ResearchGraphObservation,
  initialSettings = DEFAULT_MAP_PHYSICS,
  options?: ResearchMapPhysicsOptions,
) {
  let settings = { ...initialSettings };
  const initialPositions = options?.initialPositions;
  const cache = new Map<string, Particle>();
  const seededIds = new Set<string>();
  if (initialPositions) {
    for (const [id, point] of initialPositions.entries()) {
      if (Number.isFinite(point.x) && Number.isFinite(point.y)) {
        cache.set(id, { id, radius: 7, x: point.x, y: point.y, vx: 0, vy: 0 });
        seededIds.add(id);
      }
    }
  }
  const x = forceX<Particle>(0), y = forceY<Particle>(0), charge = forceManyBody<Particle>();
  const links = forceLink<Particle, Spring>().id((node) => node.id);
  const simulation = forceSimulation<Particle>([]).stop().alphaDecay(.026).velocityDecay(.24)
    .force("x", x).force("y", y).force("charge", charge).force("links", links)
    .force("collision", forceCollide<Particle>((node) => node.radius + 5).strength(.7));
  let signature = "", focusId: string | undefined, heldId: string | undefined;
  let dragStart: { particles: Particle[]; alpha: number } | undefined;
  let warmupMode: "none" | "full" | "partial" = "none";

  function configure() {
    x.strength(settings.center * .025);
    y.strength(settings.center * .025);
    charge.strength(-settings.repel * 16);
    links
      .strength((link) => targetLinkStrength(link.kind, settings.link))
      .distance((link) => targetLinkDistance(link.kind, settings.distance));
  }
  function wake() { simulation.alpha(Math.max(simulation.alpha(), .22)); }
  function sync(graph: ResearchGraphObservation): boolean {
    const ids = new Set(graph.nodes.map(({ node }) => node.id));
    const pairs = new Map<string, { pair: readonly [string, string]; kind: MapSpringKind }>();
    for (const { edge } of graph.edges) {
      if (edge.kind !== "parent-child" && edge.kind !== "fork") continue;
      if (!ids.has(edge.fromNodeId) || !ids.has(edge.toNodeId)) continue;
      const pair = [edge.fromNodeId, edge.toNodeId].sort() as [string, string];
      const key = JSON.stringify(pair);
      const existing = pairs.get(key);
      // parent-child takes precedence if both somehow coexist on the same pair
      if (!existing || (existing.kind === "fork" && edge.kind === "parent-child")) {
        pairs.set(key, { pair, kind: edge.kind });
      }
    }
    const nextSignature = JSON.stringify([
      graph.nodes.map(({ node }) => node.id).sort(),
      [...pairs.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => [key, value.kind]),
    ]);
    if (nextSignature === signature) return false;
    signature = nextSignature;
    if (heldId && !ids.has(heldId)) {
      const held = cache.get(heldId);
      if (held && heldId !== focusId) { held.fx = null; held.fy = null; }
      heldId = undefined;
      dragStart = undefined;
      simulation.alphaTarget(0);
    }
    const first = cache.size === 0;
    const pairValues = [...pairs.values()];
    const nodes = [...graph.nodes].sort((a, b) => a.node.id.localeCompare(b.node.id)).map(({ node }, index) => {
      const existing = cache.get(node.id);
      if (existing) { existing.radius = 7; return existing; }
      const neighborEntry = pairValues.find(({ pair }) => pair.includes(node.id) && pair.some((id) => id !== node.id && cache.has(id)));
      const neighbor = !first && neighborEntry ? cache.get(neighborEntry.pair.find((id) => id !== node.id)!) : undefined;
      let angle = (first ? index : cache.size) * GOLDEN_ANGLE;
      let radius = neighbor && neighborEntry
        ? targetLinkDistance(neighborEntry.kind, settings.distance)
        : 44 * Math.sqrt(cache.size + .5);
      const origin = neighbor ?? { x: 0, y: 0 };
      let point = { x: origin.x + Math.cos(angle) * radius, y: origin.y + Math.sin(angle) * radius };
      while (!first && [...cache.values()].some((other) => Math.hypot(point.x - other.x, point.y - other.y) < 24)) {
        angle += GOLDEN_ANGLE;
        radius += 8;
        point = { x: origin.x + Math.cos(angle) * radius, y: origin.y + Math.sin(angle) * radius };
      }
      const particle: Particle = { id: node.id, radius: 7, ...point, vx: 0, vy: 0 };
      cache.set(node.id, particle);
      return particle;
    });
    // Detach old links before replacing the active nodes. Hidden nodes stay cached.
    links.links([]);
    simulation.nodes(nodes);
    links.links(pairValues.map(({ pair: [source, target], kind }) => ({ source, target, kind })));
    configure();
    wake();
    return true;
  }
  function positions(): Map<string, MapPoint> {
    return new Map([...cache.entries()].map(([id, { x, y }]) => [id, { x, y }]));
  }
  function activePositions(): Map<string, MapPoint> {
    return new Map(simulation.nodes().map(({ id, x, y }) => [id, { x, y }]));
  }
  function coolSynchronously(): void {
    warmupMode = "none";
    simulation.alpha(1);
    while (simulation.alpha() > simulation.alphaMin()) simulation.tick();
  }
  function coolPartiallySeeded(): void {
    warmupMode = "none";
    const pinned: Particle[] = [];
    for (const node of simulation.nodes()) {
      if (seededIds.has(node.id)) {
        node.fx = node.x;
        node.fy = node.y;
        node.vx = 0;
        node.vy = 0;
        pinned.push(node);
      }
    }
    simulation.alpha(0.25);
    while (simulation.alpha() > simulation.alphaMin()) simulation.tick();
    for (const node of pinned) {
      if (node.id !== focusId && node.id !== heldId) {
        node.fx = null;
        node.fy = null;
      }
      node.vx = 0;
      node.vy = 0;
    }
    simulation.alpha(0);
  }
  configure();
  sync(observation);
  const seededInObservation = observation.nodes.reduce(
    (count, { node }) => count + (seededIds.has(node.id) ? 1 : 0),
    0,
  );
  const allSeeded = observation.nodes.length > 0 && seededInObservation === observation.nodes.length;
  const partiallySeeded = seededInObservation > 0 && seededInObservation < observation.nodes.length;
  if (allSeeded) {
    // 已有已冷却坐标：跳过 300 轮同步预热，首帧即呈终态布局。
    simulation.alpha(0);
  } else if (partiallySeeded) {
    if (options?.deferWarmup) {
      // 圆形转场进行中：老节点保持原位，待转场结束再以温和能量局部松弛新增节点。
      warmupMode = "partial";
      simulation.alpha(0);
    } else {
      // 老节点严格保留原坐标，仅对新增节点以低能量 alpha(0.25) 局部松弛。
      coolPartiallySeeded();
    }
  } else if (options?.deferWarmup) {
    // 圆形转场进行中：先保持轻量确定性初始坐标，待转场结束再执行物理冷却。
    warmupMode = "full";
    simulation.alpha(0);
  } else {
    // Frame the initial scene from its cooled layout so outer branches are visible.
    // Every later interaction continues this same simulation and its velocities.
    coolSynchronously();
  }
  return {
    sync, positions, activePositions,
    get active() { return simulation.alpha() > simulation.alphaMin(); },
    get alpha() { return simulation.alpha(); },
    get warmupPending() { return warmupMode !== "none"; },
    runDeferredWarmup() {
      if (warmupMode === "none") return false;
      if (warmupMode === "partial") coolPartiallySeeded();
      else coolSynchronously();
      return true;
    },
    step() { if (simulation.alpha() > simulation.alphaMin()) simulation.tick(); },
    setSettings(next: Readonly<MapPhysicsSettings>) {
      if ((Object.keys(settings) as Array<keyof MapPhysicsSettings>).every((key) => settings[key] === next[key])) return false;
      settings = { ...next };
      configure();
      wake();
      return true;
    },
    setAdjusting(active: boolean) {
      simulation.alphaTarget(active ? .18 : 0);
      if (active) wake();
    },
    focus(id: string | undefined) {
      if (focusId === id) return;
      const previous = focusId ? cache.get(focusId) : undefined;
      if (previous && previous.id !== heldId) { previous.fx = null; previous.fy = null; }
      focusId = id;
      const selected = id ? simulation.nodes().find((node) => node.id === id) : undefined;
      if (selected) { selected.fx = selected.x; selected.fy = selected.y; }
      // Selection never reheats, resets, or rearranges the graph.
    },
    beginDrag(id: string) {
      heldId = id;
      dragStart = { particles: simulation.nodes().map((node) => ({ ...node })), alpha: simulation.alpha() };
    },
    hold(id: string, point: MapPoint) {
      const node = cache.get(id);
      if (!node) return;
      node.x = node.fx = point.x;
      node.y = node.fy = point.y;
      node.vx = node.vy = 0;
      simulation.alphaTarget(.18);
      wake();
    },
    release(cancelled = false) {
      const node = heldId ? cache.get(heldId) : undefined;
      if (cancelled && dragStart) {
        for (const saved of dragStart.particles) {
          const current = cache.get(saved.id);
          if (current) {
            // Topology may change during a drag; d3 owns the current array index.
            const { x, y, vx, vy, fx, fy } = saved;
            Object.assign(current, { x, y, vx, vy, fx, fy });
          }
        }
        simulation.alpha(dragStart.alpha);
      } else if (node) {
        if (node.id !== focusId) { node.fx = null; node.fy = null; }
        wake();
      }
      heldId = undefined;
      dragStart = undefined;
      simulation.alphaTarget(0);
    },
    dispose() { simulation.stop(); },
  };
}

export type ResearchMapPhysics = ReturnType<typeof createResearchMapPhysics>;
