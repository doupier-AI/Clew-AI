import { expect, it } from "vitest";
import * as THREE from "three";
import { neuralFilamentPoints, NEURON_RADIUS } from "./knowledge-cloud-neural";

it.each([9, 80])("keeps a %s-unit connection in one narrow bundle with distinct surface attachments", length => {
  const from = new THREE.Vector3(0, 0, 0), to = new THREE.Vector3(7, 4, 3).setLength(length);
  const strands = [0, 1, 2].map(index => neuralFilamentPoints(from, to, "related-pair", index));
  for (const points of strands) {
    expect(points[0]!.distanceTo(from)).toBeCloseTo(NEURON_RADIUS);
    expect(points.at(-1)!.distanceTo(to)).toBeCloseTo(NEURON_RADIUS);
    const normal = new THREE.Vector3().crossVectors(to, points[20]!).normalize();
    expect(Math.abs(points[40]!.dot(normal))).toBeGreaterThan(0.01);
  }
  for (const side of strands.slice(1)) {
    expect(side[0]!.distanceTo(strands[0]![0]!)).toBeGreaterThan(0.005);
    expect(side[32]!.distanceTo(strands[0]![32]!)).toBeGreaterThan(0.01);
    expect(Math.max(...side.map((point, i) => point.distanceTo(strands[0]![i]!)))).toBeLessThan(NEURON_RADIUS * 0.35);
    const bendA = side[20]!.clone().sub(strands[0]![20]!), bendB = side[40]!.clone().sub(strands[0]![40]!);
    expect(bendA.distanceTo(bendB)).toBeGreaterThan(0.01);
  }
});
