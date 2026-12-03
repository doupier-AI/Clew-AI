import type { KnowledgeCloudGroup, KnowledgeCloudNode, KnowledgeCloudLink } from "@clew/capture-contracts";

type Point = [number, number, number];
type Group = Pick<KnowledgeCloudGroup, "id" | "title" | "knowledgeIds">;
type Layout = { groups: KnowledgeCloudGroup[]; nodes: KnowledgeCloudNode[] };
// World-space reading density, not a limit on the number of knowledge nodes.
const SPACING = 3.6;
export const CLOUD_NODE_RADIUS = 0.65;
const distance = (a: Point, b: Point) => Math.hypot(...a.map((v, i) => v - b[i]!));
const add = (a: Point, b: Point): Point => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const subtract = (a: Point, b: Point): Point => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];

// Stable randomness keeps an organic volume reproducible across reloads.
function randomFor(identity: string): () => number {
  let state = [...identity].reduce((value, letter) => Math.imul(value ^ letter.charCodeAt(0), 16777619), 2166136261);
  return () => {
    state += 0x6d2b79f5;
    let value = Math.imul(state ^ state >>> 15, state | 1);
    value ^= value + Math.imul(value ^ value >>> 7, value | 61);
    return ((value ^ value >>> 14) >>> 0) / 4294967296;
  };
}

/** Uniform volume sampling, not a surface, lattice or camera-facing sheet. */
function volumePoint(random: () => number, radius: number): Point {
  const z = random() * 2 - 1, angle = random() * Math.PI * 2;
  const r = radius * Math.cbrt(random()), ring = Math.sqrt(1 - z * z);
  return [r * ring * Math.cos(angle), r * ring * Math.sin(angle), r * z];
}

/** Persisted positions anchor additions and partial removals. When most nodes are removed or only one remains, compact the space. */
export function layoutKnowledgeCloud(input: Group[], previous?: Layout, links: KnowledgeCloudLink[] = []): Layout {
  const allIds = new Set(input.flatMap(group => group.knowledgeIds));
  const survivingCount = previous ? previous.nodes.filter(node => allIds.has(node.knowledgeId)).length : 0;
  const keepAnchors = Boolean(
    previous
    && previous.nodes.length > 0
    && allIds.size > 1
    && survivingCount >= Math.ceil(previous.nodes.length * 0.5),
  );
  const anchors = keepAnchors ? previous : undefined;
  const oldGroups = new Map(anchors?.groups.map(group => [group.id, group]));
  const oldNodes = new Map(anchors?.nodes.map(node => [node.knowledgeId, node]));
  const local = input.map(group => {
    const old = oldGroups.get(group.id);
    const positions = new Map<string, Point>();
    for (const id of group.knowledgeIds) {
      const node = oldNodes.get(id);
      if (old && node?.groupId === group.id) positions.set(id, subtract(node.position, old.center));
    }
    const hasAnchoredMember = positions.size > 0;
    for (const id of [...group.knowledgeIds].sort()) {
      if (positions.has(id)) continue;
      if (!positions.size) { positions.set(id, [0, 0, 0]); continue; }
      const random = randomFor(`node:${id}`);
      let extent = SPACING * Math.max(1.4, Math.cbrt(group.knowledgeIds.length) * 0.8);
      let point = volumePoint(random, extent);
      while ([...positions.values()].some(placed => distance(point, placed) < SPACING)) {
        extent += SPACING * 0.025;
        point = volumePoint(random, extent);
      }
      positions.set(id, point);
    }
    // Relax only new members. Existing positions remain stable when knowledge is added.
    const internal = links.filter(link => positions.has(link.sourceId) && positions.has(link.targetId));
    const movable = new Set([...positions.keys()].filter(id => !old || oldNodes.get(id)?.groupId !== group.id));
    if (internal.length && movable.size) {
      const initial = new Map([...positions].map(([id, point]) => [id, [...point] as Point]));
      for (let step = 0; step < 120; step++) {
        const forces = new Map([...positions.keys()].map(id => [id, [0, 0, 0] as Point]));
        for (const link of internal) {
          const a = positions.get(link.sourceId)!, b = positions.get(link.targetId)!, d = distance(a, b);
          const rest = link.strength === "strong" ? 2.5 : 4.8;
          const pull = (d - rest) * (link.strength === "strong" ? 0.065 : 0.018) / Math.max(d, 0.01);
          for (let axis = 0; axis < 3; axis++) {
            const force = (b[axis]! - a[axis]!) * pull;
            forces.get(link.sourceId)![axis]! += force; forces.get(link.targetId)![axis]! -= force;
          }
        }
        const entries = [...positions];
        for (let i = 0; i < entries.length; i++) for (let j = i + 1; j < entries.length; j++) {
          const [aId, a] = entries[i]!, [bId, b] = entries[j]!, d = distance(a, b);
          if (d >= 2.1) continue;
          const push = (2.1 - d) * 0.45 / Math.max(d, 0.01);
          for (let axis = 0; axis < 3; axis++) {
            const force = (b[axis]! - a[axis]!) * push;
            forces.get(aId)![axis]! -= force; forces.get(bId)![axis]! += force;
          }
        }
        for (const id of movable) {
          const point = positions.get(id)!, force = forces.get(id)!, origin = initial.get(id)!;
          for (let axis = 0; axis < 3; axis++) point[axis]! += force[axis]! + (origin[axis]! - point[axis]!) * 0.008;
        }
      }
    }
    const radius = Math.max(0, ...[...positions.values()].map(point => distance(point, [0, 0, 0]))) + CLOUD_NODE_RADIUS + 0.8;
    return { ...group, radius, positions, preferred: old?.center ?? [0, 0, 0] as Point, anchored: Boolean(old && hasAnchoredMember) };
  }).sort((a, b) => Number(b.anchored) - Number(a.anchored) || a.id.localeCompare(b.id));
  const groups: KnowledgeCloudGroup[] = [], nodes: KnowledgeCloudNode[] = [];
  const groupByNode = new Map(input.flatMap(group => group.knowledgeIds.map(id => [id, group.id] as const)));
  const connected = (a: string, b: string) => links.some(link => groupByNode.get(link.sourceId) === a && groupByNode.get(link.targetId) === b || groupByNode.get(link.sourceId) === b && groupByNode.get(link.targetId) === a);
  for (const group of local) {
    const fits = (point: Point) => groups.every(other => distance(point, other.center) >= group.radius + other.radius + (connected(group.id, other.id) ? 1.2 : 3.6));
    let center: Point | undefined = (group.anchored || !groups.length) && fits(group.preferred) ? group.preferred : undefined;
    const random = randomFor(`group:${group.id}`);
    let extent = group.radius + Math.max(0, ...groups.map(other => other.radius)) + 1.8;
    while (!center) {
      const candidate = add(group.preferred, volumePoint(random, extent));
      if (fits(candidate)) center = candidate;
      else extent += SPACING * 0.1;
    }
    if (!group.anchored && groups.some(other => connected(group.id, other.id))) {
      const score = (point: Point) => groups.reduce((sum, other) => sum + (connected(group.id, other.id) ? (distance(point, other.center) - group.radius - other.radius) ** 2 : 0), 0);
      for (let sample = 0; sample < 96; sample++) {
        const candidate = add(group.preferred, volumePoint(random, extent));
        if (fits(candidate) && score(candidate) < score(center)) center = candidate;
      }
    }
    groups.push({ id: group.id, title: group.title, knowledgeIds: group.knowledgeIds, center, radius: group.radius });
    for (const [knowledgeId, point] of group.positions) nodes.push({ knowledgeId, groupId: group.id, position: add(center, point) });
  }
  return { groups, nodes };
}
