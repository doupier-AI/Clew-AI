import * as THREE from "three";
import { KNOWLEDGE_CLOUD_OVERVIEW_DIRECTION, type KnowledgeCloudGroup } from "@clew/capture-contracts";

/** Choose an overview with fewer overlapping topic silhouettes without moving any knowledge. */
export function cloudOverviewDirection(groups: KnowledgeCloudGroup[]): THREE.Vector3 {
  const preferred = new THREE.Vector3(...KNOWLEDGE_CLOUD_OVERVIEW_DIRECTION).normalize();
  if (groups.length < 2) return preferred;
  const candidates = [preferred];
  for (let i = 0; i < 144; i++) {
    const y = 1 - 2 * (i + 0.5) / 144, ring = Math.sqrt(1 - y * y), angle = i * 2.399963;
    candidates.push(new THREE.Vector3(Math.cos(angle) * ring, y, Math.sin(angle) * ring));
  }
  let best = preferred, bestScore = Infinity;
  for (const direction of candidates) {
    const right = new THREE.Vector3().crossVectors(new THREE.Vector3(0, 1, 0), direction).normalize();
    const up = new THREE.Vector3().crossVectors(direction, right);
    const projected = groups.map(group => { const point = new THREE.Vector3(...group.center); return { x: point.dot(right), y: point.dot(up), radius: group.radius }; });
    let score = (1 - direction.dot(preferred)) * 0.002;
    for (let i = 0; i < projected.length; i++) for (let j = i + 1; j < projected.length; j++) {
      const a = projected[i]!, b = projected[j]!;
      const overlap = Math.max(0, 1 - Math.hypot(a.x - b.x, a.y - b.y) / (a.radius + b.radius + 1));
      score += overlap * overlap;
    }
    if (score < bestScore) { best = direction; bestScore = score; }
  }
  return best;
}
