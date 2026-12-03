import { expect, it } from "vitest";
import { cloudCameraDistance, cloudCameraMaxDistance } from "./knowledge-cloud-scene";
import { cloudOverviewDirection } from "./knowledge-cloud-framing";

it("fits the narrower dimension so portrait viewports do not clip the same knowledge extent", () => {
  const landscape = cloudCameraDistance(10, 1.5), portrait = cloudCameraDistance(10, 0.5);
  expect(portrait).toBeGreaterThan(landscape);
  for (const aspect of [0.4, 1, 1.5, 2.5]) {
    const distance = cloudCameraDistance(10, aspect), vertical = Math.PI / 8;
    expect(distance * Math.sin(vertical)).toBeGreaterThan(10);
    expect(distance * Math.sin(Math.atan(Math.tan(vertical) * aspect))).toBeGreaterThan(10);
  }
});

it("makes separate groups visible when their centers lie mostly along the original viewing axis", () => {
  const groups = [-20, 0, 20].map((z, i) => ({ id: String(i), title: String(i), knowledgeIds: [String(i)], center: [0, 0, z] as [number, number, number], radius: 5 }));
  const direction = cloudOverviewDirection(groups);
  const projectedSeparation = 20 * Math.sqrt(1 - direction.z * direction.z);
  expect(projectedSeparation).toBeGreaterThan(groups[0]!.radius + groups[1]!.radius + 1);
});

it("bounds max camera distance safely below camera.far so zoom-out keeps the cloud visible", () => {
  const normalMax = cloudCameraMaxDistance(24, 1000);
  expect(normalMax).toBeGreaterThanOrEqual(80);
  expect(normalMax).toBeLessThan(1000 * 0.5);

  const oversizedMax = cloudCameraMaxDistance(500, 1000);
  expect(oversizedMax).toBeLessThan(500);
  expect(oversizedMax).toBe(450);

  expect(cloudCameraMaxDistance(Number.NaN, Number.NaN)).toBeLessThan(1000);
});
