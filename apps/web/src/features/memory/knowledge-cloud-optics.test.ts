import { expect, it } from "vitest";
import { cloudCircleOfConfusion } from "./knowledge-cloud-lens";
import { placeKnowledgeCard } from "./knowledge-cloud-anchor";

it("keeps the focal plane sharp and separates front and back defocus by optical depth", () => {
  expect(cloudCircleOfConfusion(20, 20, 28, 960)).toBe(0);
  const front = cloudCircleOfConfusion(10, 20, 28, 960), back = cloudCircleOfConfusion(30, 20, 28, 960);
  expect(front).toBeLessThan(0); expect(back).toBeGreaterThan(0);
  expect(Math.abs(front)).toBeGreaterThan(back);
  expect(cloudCircleOfConfusion(30, 20, 28, 960, 2.8)).toBeCloseTo(back / 2);
  expect(cloudCircleOfConfusion(30, 20, 28, 1920)).toBeCloseTo(back * 2);
});

it("places a portrait card beside its node, flips at the right edge and stays in the viewport", () => {
  const anchor = { x: 500, y: 400, radius: 17, visible: true };
  expect(placeKnowledgeCard(anchor, 320, 560, 1440, 960).left).toBeGreaterThan(anchor.x + anchor.radius);
  const right = { ...anchor, x: 1300 };
  const flipped = placeKnowledgeCard(right, 320, 560, 1440, 960);
  expect(flipped.left + 320).toBeLessThan(right.x - right.radius);
  for (const width of [320, 390]) {
    const node = { ...anchor, x: width / 2, y: 230 };
    const card = placeKnowledgeCard(node, width - 32, 498, width, 844);
    expect(card.left).toBeGreaterThanOrEqual(16); expect(card.left + width - 32).toBeLessThanOrEqual(width - 16);
    expect(card.top).toBeGreaterThan(node.y + node.radius); expect(card.top + 498).toBeLessThanOrEqual(828);
  }
});
