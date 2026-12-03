import { expect, test, type Page } from "@playwright/test";
import type { ResearchGraphObservation } from "@clew/capture-contracts";
import { GLOBAL_MAP_VISUAL_OBSERVATION } from "./global-map-fixture";
import { dismissOnboardingIfNeeded, pairAndOpen, trackBrowserIssues } from "./helpers";

const subjects = [
  ["人工智能", "语言模型", "注意力", "向量检索", "模型评估", "工具调用", "上下文", "检索增强", "训练数据"],
  ["产品设计", "用户研究", "交互设计", "信息架构", "可用性", "认知负荷", "反馈机制", "任务流程", "需求分析"],
  ["复杂系统", "网络结构", "反馈回路", "涌现", "非线性", "稳定性", "自组织", "局部作用", "因果关系"],
  ["工程实践", "数据模型", "性能观测", "事件处理", "并发", "缓存", "状态管理", "空间索引", "图算法"],
  ["价值投资", "安全边际", "内在价值", "现金流", "竞争优势", "复利", "风险管理", "资产配置", "市场周期"],
];

const observation: ResearchGraphObservation = {
  ...GLOBAL_MAP_VISUAL_OBSERVATION,
  appliedRelationshipKinds: ["parent-child", "fork"],
  nodes: subjects.flatMap((labels, group) => labels.map((label, index) => ({
    ...GLOBAL_MAP_VISUAL_OBSERVATION.nodes[0]!,
    node: { ...GLOBAL_MAP_VISUAL_OBSERVATION.nodes[0]!.node, id: `physics-${group}-${index}`, sessionId: `physics-session-${group}` },
    label, sessionTitle: labels[0]!,
  }))),
  edges: subjects.flatMap((labels, group) => labels.slice(1).map((_label, i) => ({
    edge: { ...GLOBAL_MAP_VISUAL_OBSERVATION.edges[0]!.edge, id: `physics-edge-${group}-${i + 1}`, fromNodeId: `physics-${group}-${i < 3 ? 0 : 1 + i % 3}`, toNodeId: `physics-${group}-${i + 1}` },
    connectivity: "default" as const,
  }))),
};

async function points(page: Page) {
  return page.getByTestId("global-map-canvas").locator("[data-node-id]").evaluateAll((nodes) => Object.fromEntries(nodes.map((node) => [node.getAttribute("data-node-id"), node.getAttribute("transform")])));
}

async function setRange(page: Page, label: string, value: number) {
  await page.getByLabel(label, { exact: true }).evaluate((element, next) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(element, String(next));
    element.dispatchEvent(new Event("input", { bubbles: true }));
  }, value);
}

test("visual controls honor small sizes and zero opacity without label backplates", async ({ page }, testInfo) => {
  await page.route("**/v1/research-map*", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(observation) }));
  await pairAndOpen(page, "/map");
  await dismissOnboardingIfNeeded(page);
  const canvas = page.getByTestId("global-map-canvas");
  const root = canvas.locator('[data-node-id="physics-1-0"]');
  await root.locator(".global-map__node-core").click();
  await expect(root).toHaveAttribute("aria-pressed", "true");
  const title = root.locator(".global-map__node-title");
  expect.soft(await title.evaluate((element) => getComputedStyle(element).stroke)).toBe("none");
  const diameter = () => root.locator(".global-map__node-core").evaluate((element) => element.getBoundingClientRect().width);
  const normalDiameter = await diameter();
  await page.getByRole("button", { name: "图谱呈现与布局", exact: true }).click();
  await setRange(page, "节点大小", .1);
  await expect.soft(page.getByLabel("节点大小", { exact: true })).toHaveValue("0.1");
  await expect.soft.poll(diameter).toBeCloseTo(normalDiameter * .1, 1);
  const smallDiameter = await diameter();
  await page.getByRole("button", { name: "放大地图" }).click();
  await expect.soft.poll(diameter).toBeCloseTo(smallDiameter, 1);
  await setRange(page, "标题透明度", 0);
  await expect.soft(page.getByLabel("标题透明度", { exact: true })).toHaveValue("0");
  await page.getByRole("button", { name: "关闭图谱呈现与布局" }).click();
  await root.locator(".global-map__node-core").hover();
  await root.focus();
  await expect.soft.poll(() => canvas.locator(".global-map__node-title").evaluateAll((elements) =>
    elements.every((element) => Number(getComputedStyle(element).opacity) === 0),
  )).toBe(true);
  await page.screenshot({ path: testInfo.outputPath("minimum-size-hidden-titles.png"), fullPage: true });
  await page.getByRole("button", { name: "图谱呈现与布局", exact: true }).click();
  await setRange(page, "节点大小", 2);
  await expect.poll(diameter).toBeCloseTo(normalDiameter * 2, 1);
  for (const opacity of [.5, 1]) {
    await setRange(page, "标题透明度", opacity);
    await expect.poll(() => title.evaluate((element) => Number(getComputedStyle(element).opacity))).toBe(opacity);
  }
  for (const width of [.2, 3]) {
    await setRange(page, "连线粗细", width);
    await expect.poll(() => canvas.locator("[data-edge-kind], .global-map__edge-arrow").evaluateAll((elements, expected) =>
      elements.every((element) => Number(getComputedStyle(element).strokeWidth.replace("px", "")) === expected), width,
    )).toBe(true);
  }
  await page.getByRole("button", { name: "关闭图谱呈现与布局" }).click();
  await page.screenshot({ path: testInfo.outputPath("titles-without-backplates.png"), fullPage: true });
});

for (const { label, low, high } of [
  { label: "图谱向心力", low: 0, high: .09 },
  { label: "节点间的排斥力", low: 0, high: 50 },
  { label: "连线约束强度", low: 0, high: 1 },
  { label: "目标连线长度", low: 30, high: 260 },
]) {
  test(`force control ${label} updates motion without moving the camera`, async ({ page }) => {
    const issues = trackBrowserIssues(page);
    await page.route("**/v1/research-map*", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(observation) }));
    await pairAndOpen(page, "/map");
  await dismissOnboardingIfNeeded(page);
    const canvas = page.getByTestId("global-map-canvas");
    await expect(canvas).toHaveAttribute("data-node-physics", "idle");
    const view = await canvas.locator("svg").getAttribute("viewBox");
    await page.getByRole("button", { name: "图谱呈现与布局", exact: true }).click();
    for (const value of [low, high]) {
      const before = await points(page);
      await setRange(page, label, value);
      await expect(page.getByLabel(label, { exact: true })).toHaveValue(String(value));
      await expect(canvas).toHaveAttribute("data-node-physics", "active");
      await expect(canvas).toHaveAttribute("data-node-physics", "idle");
      expect(await points(page)).not.toEqual(before);
      expect(await canvas.locator("svg").getAttribute("viewBox")).toBe(view);
    }
    expect(issues.issues).toEqual([]);
  });
}

test("holding a force slider keeps motion live until pointer release", async ({ page }, testInfo) => {
  const issues = trackBrowserIssues(page);
  await page.route("**/v1/research-map*", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(observation) }));
  await pairAndOpen(page, "/map");
  await dismissOnboardingIfNeeded(page);
  const canvas = page.getByTestId("global-map-canvas");
  await expect(canvas).toHaveAttribute("data-node-physics", "idle");
  const view = await canvas.locator("svg").getAttribute("viewBox");
  await page.getByRole("button", { name: "图谱呈现与布局", exact: true }).click();
  const slider = page.getByLabel("节点间的排斥力", { exact: true });
  const box = await slider.boundingBox();if (!box) throw new Error("missing force slider");
  await page.mouse.move(box.x + box.width * .28, box.y + box.height / 2);
  await page.mouse.down();
  for (const fraction of [.45, .7, .4]) {
    const before = await points(page);
    await page.mouse.move(box.x + box.width * fraction, box.y + box.height / 2, { steps: 12 });
    await expect(canvas).toHaveAttribute("data-node-physics", "active");
    await expect.poll(() => points(page)).not.toEqual(before);
  }
  // More frames than a released simulation needs to cool, without sending input.
  const samples = await canvas.evaluate(async (element) => {
    const intervals: number[] = [];
    let last = performance.now(), allActive = true;
    for (let frame = 0; frame < 240; frame++) {
      const now = await new Promise<number>((resolve) => requestAnimationFrame(resolve));
      intervals.push(now - last);last = now;
      allActive &&= element.getAttribute("data-node-physics") === "active";
    }
    intervals.sort((a, b) => a - b);
    return { allActive, frames: intervals.length, medianFrameMs: intervals[120], p95FrameMs: intervals[228], maxFrameMs: intervals.at(-1) };
  });
  expect(samples.allActive).toBe(true);
  expect(await canvas.locator("svg").getAttribute("viewBox")).toBe(view);
  await page.mouse.up();
  await expect(canvas).toHaveAttribute("data-node-physics", "idle");
  await testInfo.attach("held-slider-frames.json", { body: JSON.stringify(samples, null, 2), contentType: "application/json" });
  expect(issues.issues).toEqual([]);
});

test("prototype titles and open arrows stay light and keep their screen size when zooming", async ({ page }, testInfo) => {
  const graph = structuredClone(observation);
  const fullTitle = "从用户研究到交互设计的完整产品生长流程与反馈机制";
  graph.nodes.find(({ node }) => node.id === "physics-1-0")!.label = fullTitle;
  await page.route("**/v1/research-map*", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(graph) }));
  await pairAndOpen(page, "/map");
  await dismissOnboardingIfNeeded(page);
  const canvas = page.getByTestId("global-map-canvas");
  const root = canvas.locator('[data-node-id="physics-1-0"]');
  await root.locator(".global-map__node-core").click();
  await expect(root).toHaveAttribute("aria-pressed", "true");
  await expect(root.locator(".global-map__node-title")).toHaveText(fullTitle);
  await expect(canvas.locator(".global-map__node-details")).toHaveCount(0);
  const appearance = () => canvas.evaluate((element) => {
    const title = element.querySelector<SVGTextElement>('[data-node-id="physics-1-0"] .global-map__node-title')!;
    const arrow = element.querySelector<SVGPathElement>(".global-map__edge-arrow")!;
    const edge = arrow.previousElementSibling!;
    const titleStyle = getComputedStyle(title), arrowStyle = getComputedStyle(arrow);
    const titleMatrix = title.getScreenCTM()!, arrowMatrix = arrow.getScreenCTM()!;
    return {
      titleSize: Number.parseFloat(titleStyle.fontSize) * Math.hypot(titleMatrix.a, titleMatrix.b),
      titleWeight: titleStyle.fontWeight,
      arrowLength: arrow.getTotalLength() * Math.hypot(arrowMatrix.a, arrowMatrix.b),
      arrowFill: arrowStyle.fill,
      arrowStroke: arrowStyle.stroke,
      edgeStroke: getComputedStyle(edge).stroke,
      arrowStrokeWidth: arrowStyle.strokeWidth,
      vectorEffect: arrowStyle.vectorEffect,
    };
  });
  const before = await appearance();
  expect(before.titleSize).toBeCloseTo(12, 2);
  expect(before.titleWeight).toBe("400");
  expect(before.arrowFill).toBe("none");
  expect(before.arrowStroke).toBe(before.edgeStroke);
  expect(before.arrowLength).toBeCloseTo(13, 2);
  expect(before.vectorEffect).toBe("non-scaling-stroke");
  await page.getByRole("button", { name: "放大地图" }).click();
  const after = await appearance();
  expect(after.titleSize).toBeCloseTo(before.titleSize, 2);
  expect(after.arrowLength).toBeCloseTo(before.arrowLength, 2);
  expect(after.arrowStrokeWidth).toBe(before.arrowStrokeWidth);
  await page.screenshot({ path: testInfo.outputPath("prototype-titles-and-arrows.png"), fullPage: true });
});

test("natural physics keeps focus in place and responds continuously to forces and dragging", async ({ page }, testInfo) => {
  const issues = trackBrowserIssues(page);
  await page.route("**/v1/research-map*", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(observation) }));
  await pairAndOpen(page, "/map");
  await dismissOnboardingIfNeeded(page);
  const canvas = page.getByTestId("global-map-canvas");
  const svg = canvas.locator("svg");
  await expect(canvas).toHaveAttribute("data-node-physics", "idle");
  const initial = await points(page), initialView = await svg.getAttribute("viewBox");
  const root = canvas.locator('[data-node-id="physics-1-0"]');
  await root.locator(".global-map__node-core").click();
  await expect(root).toHaveAttribute("aria-pressed", "true");
  expect(await points(page)).toEqual(initial);
  expect(await svg.getAttribute("viewBox")).toBe(initialView);
  await expect(canvas.locator(".global-map__edge-arrow")).toHaveCount(8);
  await page.screenshot({ path: testInfo.outputPath("natural-focus.png"), fullPage: true });

  await page.getByRole("button", { name: "图谱呈现与布局", exact: true }).click();
  expect(await svg.getAttribute("viewBox")).toBe(initialView);
  await expect(page.getByLabel("局部舒展")).toHaveCount(0);
  await expect(page.getByLabel("图谱向心力")).toHaveValue("0.35");
  await expect(page.getByLabel("节点间的排斥力")).toHaveValue("14");
  await expect(page.getByLabel("连线约束强度")).toHaveValue("0.32");
  const beforeControl = await points(page);
  await page.getByLabel("目标连线长度", { exact: true }).evaluate((element) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(element, "170");
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await expect(canvas).toHaveAttribute("data-node-physics", "active");
  await expect(canvas).toHaveAttribute("data-node-physics", "idle");
  expect(await points(page)).not.toEqual(beforeControl);
  expect(await root.getAttribute("transform")).toBe(beforeControl["physics-1-0"]);
  expect(await svg.getAttribute("viewBox")).toBe(initialView);
  await page.screenshot({ path: testInfo.outputPath("live-force-settings.png"), fullPage: true });
  await page.getByRole("button", { name: "关闭图谱呈现与布局" }).click();

  const leaf = canvas.locator('[data-node-id="physics-1-7"] .global-map__node-core');
  const box = await leaf.boundingBox();if (!box) throw new Error("missing draggable node");
  const beforeDrag = await points(page);
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 70, box.y + box.height / 2 - 30, { steps: 12 });
  await expect(canvas).toHaveAttribute("data-node-physics", "active");
  await page.mouse.up();
  await expect(canvas).toHaveAttribute("data-node-physics", "idle");
  const afterDrag = await points(page);
  expect(afterDrag["physics-1-0"]).toBe(beforeDrag["physics-1-0"]);
  expect(Object.keys(afterDrag).some((id) => id !== "physics-1-7" && afterDrag[id] !== beforeDrag[id])).toBe(true);
  await page.getByRole("button", { name: "退出专注" }).click();
  expect(await points(page)).toEqual(afterDrag);
  expect(await svg.getAttribute("viewBox")).toBe(initialView);
  await page.setViewportSize({ width: 768, height: 900 });
  await expect(canvas).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("natural-layout-narrow.png"), fullPage: true });
  expect(issues.issues).toEqual([]);
});
