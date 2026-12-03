import type { MapPoint } from "./research-map-geometry";

interface LabelBox { left: number; right: number; top: number; bottom: number; }
export interface MapLabelFootprint {
  id: string;
  point: MapPoint;
  radius: number;
  width: number;
  height: number;
  top: number;
}

/** Choose nearby label slots; node positions never change to accommodate text. */
export function placeResearchMapLabels(nodes: readonly MapLabelFootprint[], preferredSlots: Map<string, number>, screenUnit = 1): Map<string, MapPoint> {
  const placed: LabelBox[] = [];
  const offsets = new Map<string, MapPoint>();
  const overlap = (a: LabelBox, b: LabelBox) => Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left)) * Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
  for (const node of nodes) {
    const side = node.radius + 7 * screenUnit + node.width / 2;
    const above = -node.radius - 3 * screenUnit - node.height - node.top;
    const below = node.radius + 5 * screenUnit - node.top;
    const middle = -node.height / 2 - node.top;
    const candidates = [[0, below], [0, above], [side, middle], [-side, middle], [side, above], [-side, above], [side, below], [-side, below]];
    let best: { index: number; point: MapPoint; box: LabelBox; cost: number } | undefined;
    candidates.forEach(([x, y], index) => {
      const box = { left: node.point.x + x! - node.width / 2 - 3 * screenUnit, right: node.point.x + x! + node.width / 2 + 3 * screenUnit, top: node.point.y + y! + node.top, bottom: node.point.y + y! + node.top + node.height };
      let cost = (index === (preferredSlots.get(node.id) ?? 0) ? 0 : 2) + index * .05;
      for (const other of placed) cost += overlap(box, other) * 3;
      for (const other of nodes) cost += overlap(box, { left: other.point.x - other.radius - 3 * screenUnit, right: other.point.x + other.radius + 3 * screenUnit, top: other.point.y - other.radius - 3 * screenUnit, bottom: other.point.y + other.radius + 3 * screenUnit }) * 8;
      if (!best || cost < best.cost) best = { index, point: { x: x!, y: y! }, box, cost };
    });
    if (best) { preferredSlots.set(node.id, best.index);placed.push(best.box);offsets.set(node.id, best.point); }
  }
  return offsets;
}
