import { expect, test, type Page } from "@playwright/test";
import { GLOBAL_MAP_VISUAL_OBSERVATION, installGlobalMapVisualFixture } from "./global-map-fixture";
import { pairAndOpen } from "./helpers";

async function setLinkDistance(page: Page, distance: number) {
  await page.getByLabel("目标连线长度", { exact: true }).evaluate((element, value) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(element, String(value));
    element.dispatchEvent(new Event("input", { bubbles: true }));
  }, distance);
}

test.describe("统一研究图谱", () => {
  test("专注直接显示生长箭头，节点和镜头保持原位", async ({ page }) => {
    await installGlobalMapVisualFixture(page);
    await pairAndOpen(page, "/map");
    const canvas = page.getByTestId("global-map-canvas");
    const amber = canvas.locator("[data-node-id='map-amber']");
    await expect(canvas).toHaveAttribute("data-entry-animation", "complete");
    await expect(canvas).toHaveAttribute("data-focus-orchestration", "complete");
    const initialPosition = await amber.getAttribute("transform");
    const initialView = await canvas.locator("svg").getAttribute("viewBox");

    await amber.locator(".global-map__node-core").click();

    await expect(amber).toHaveAttribute("aria-pressed", "true");
    await expect(canvas).toHaveAttribute("data-focus-orchestration", "complete");
    await expect(canvas).toHaveAttribute("data-node-physics", "idle");
    expect(await amber.getAttribute("transform")).toBe(initialPosition);
    expect(await canvas.locator("svg").getAttribute("viewBox")).toBe(initialView);
    await expect(canvas.locator("[data-edge-kind='parent-child'] + .global-map__edge-arrow")).toHaveCount(1);
  });

  test("专注突出父子脉络，切换和退出均保持现有位置", async ({ page }) => {
    await installGlobalMapVisualFixture(page);
    await pairAndOpen(page, "/map");
    const canvas = page.getByTestId("global-map-canvas");
    await expect(canvas).toHaveAttribute("data-entry-animation", "complete");
    const amber = canvas.locator("[data-node-id='map-amber']");
    const blue = canvas.locator("[data-node-id='map-blue']");
    const violet = canvas.locator("[data-node-id='map-violet']");
    await expect(amber).toHaveAttribute("data-root-node", "true");
    await expect(amber.locator(".global-map__root-marker")).toBeVisible();
    await expect(amber).toHaveAccessibleName(/检索架构，根节点/);
    await expect(blue).not.toHaveAttribute("data-root-node", "true");
    await expect(violet).not.toHaveAttribute("data-root-node", "true");
    await expect(canvas.locator("[data-node-id='map-neutral']")).toHaveAttribute("data-root-node", "true");
    const initial = await Promise.all([amber, blue, violet].map((node) => node.getAttribute("transform")));

    await amber.locator(".global-map__node-core").click();
    await expect(amber).toHaveAttribute("aria-pressed", "true");
    await expect(violet).toHaveClass(/global-map__node--unconnected/);
    await blue.locator(".global-map__node-core").click();
    await expect(blue).toHaveAttribute("aria-pressed", "true");
    const svg = canvas.locator("svg");
    const box = await svg.boundingBox(); if (!box) throw new Error("missing map canvas");
    await page.mouse.click(box.x + 8, box.y + 8);
    await expect(blue).toHaveAttribute("aria-pressed", "false");
    await expect.poll(async () => Promise.all([amber, blue, violet].map((node) => node.getAttribute("transform")))).toEqual(initial);
  });

  test("专注中拖动节点会带动相连节点，松手后继续自然稳定", async ({ page }) => {
    await installGlobalMapVisualFixture(page);
    await pairAndOpen(page, "/map");
    const canvas = page.getByTestId("global-map-canvas");
    await expect(canvas).toHaveAttribute("data-entry-animation", "complete");
    const amber = canvas.locator("[data-node-id='map-amber']");
    const blue = canvas.locator("[data-node-id='map-blue']");
    await amber.locator(".global-map__node-core").click();
    await expect(amber).toHaveAttribute("aria-pressed", "true");
    const beforeDrag = await blue.getAttribute("transform");
    const activeBox = await amber.locator(".global-map__node-core").boundingBox();
    if (!activeBox) throw new Error("missing focused node");
    await amber.locator(".global-map__node-core").hover();
    await page.mouse.down();
    await page.mouse.move(activeBox.x + activeBox.width / 2 + 60, activeBox.y + activeBox.height / 2, { steps: 8 });
    await expect(canvas).toHaveAttribute("data-node-physics", "active");
    await expect.poll(() => blue.getAttribute("transform")).not.toBe(beforeDrag);
    await page.mouse.up();
    await expect(canvas).toHaveAttribute("data-node-physics", "idle");
    await expect.poll(async () => blue.getAttribute("transform")).not.toBeNull();
  });

  test("专注内调整连线长度并重置，退出后与全局重置布局一致", async ({ page }) => {
    await installGlobalMapVisualFixture(page);
    await pairAndOpen(page, "/map");
    const readLayout = () => page.getByTestId("global-map-canvas").locator("[data-node-id]").evaluateAll((nodes) =>
      Object.fromEntries(nodes.map((node) => [
        (node as SVGGElement).dataset.nodeId,
        [(node as SVGGElement).dataset.layoutX, (node as SVGGElement).dataset.layoutY],
      ])),
    );
    const changeForceAndReset = async () => {
      await page.getByRole("button", { name: "图谱呈现与布局" }).click();
      await setLinkDistance(page, 170);
      await page.getByRole("button", { name: "重置本次布局" }).click();
      await page.getByRole("button", { name: "关闭图谱呈现与布局" }).click();
    };

    await expect(page.getByTestId("global-map-canvas")).toHaveAttribute("data-entry-animation", "complete");
    await changeForceAndReset();
    const expected = await readLayout();

    await page.reload();
    const canvas = page.getByTestId("global-map-canvas");
    await expect(canvas).toHaveAttribute("data-entry-animation", "complete");
    const amber = canvas.locator("[data-node-id='map-amber']");
    await amber.locator(".global-map__node-core").click();
    await expect(amber).toHaveAttribute("aria-pressed", "true");
    await changeForceAndReset();
    const svgBox = await canvas.locator("svg").boundingBox();
    if (!svgBox) throw new Error("missing map canvas");
    await page.mouse.click(svgBox.x + 8, svgBox.y + 8);
    await expect(amber).toHaveAttribute("aria-pressed", "false");
    await expect.poll(readLayout).toEqual(expected);
  });

  test("专注内调参和退出保留用户的缩放与平移", async ({ page }) => {
    await installGlobalMapVisualFixture(page);
    await pairAndOpen(page, "/map");
    const canvas = page.getByTestId("global-map-canvas");
    await expect(canvas).toHaveAttribute("data-entry-animation", "complete");
    const svg = canvas.locator("svg");
    await page.getByRole("button", { name: "放大地图" }).click();
    const box = await svg.boundingBox();
    if (!box) throw new Error("missing map canvas");
    await page.mouse.move(box.x + 80, box.y + box.height - 80);
    await page.mouse.down();
    await page.mouse.move(box.x + 170, box.y + box.height - 35);
    await page.mouse.up();
    const beforeViewBox = await svg.getAttribute("viewBox");

    const amber = canvas.locator("[data-node-id='map-amber']");
    await amber.locator(".global-map__node-core").click();
    await expect(amber).toHaveAttribute("aria-pressed", "true");
    await page.getByRole("button", { name: "图谱呈现与布局" }).click();
    await setLinkDistance(page, 170);
    await expect(canvas).toHaveAttribute("data-node-physics", "active");
    await expect(canvas).toHaveAttribute("data-node-physics", "idle");
    await page.getByRole("button", { name: "关闭图谱呈现与布局" }).click();
    await page.getByRole("button", { name: "退出专注" }).click();
    await expect(amber).toHaveAttribute("aria-pressed", "false");

    expect(await svg.getAttribute("viewBox")).toBe(beforeViewBox);
  });

  test("专注中点击搜索定位会先返回全局总览，再突出目标", async ({ page }) => {
    await installGlobalMapVisualFixture(page);
    await page.route("**/v1/semantic-search/search", (route) => route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        query: "跨域综合",
        mode: "keyword-only",
        degradationReason: "model-not-installed",
        groups: [{
          scope: "inside-current-scope",
          nodes: [{
            nodeId: "map-violet",
            nodeLabel: "跨域综合",
            matches: [{ field: "node-title", preview: "跨域综合", locator: { kind: "node-title", nodeId: "map-violet" } }],
          }],
        }],
      }),
    }));
    await pairAndOpen(page, "/map");
    const canvas = page.getByTestId("global-map-canvas");
    const amber = canvas.locator("[data-node-id='map-amber']");
    const violet = canvas.locator("[data-node-id='map-violet']");
    await amber.locator(".global-map__node-core").click();
    await expect(amber).toHaveAttribute("aria-pressed", "true");
    await expect(violet).toHaveClass(/global-map__node--unconnected/);

    await page.getByRole("button", { name: "搜索研究内容" }).click();
    const searchbox = page.getByRole("searchbox", { name: "搜索全部研究内容" });
    await searchbox.fill("跨域综合");
    await searchbox.press("Enter");
    await page.getByRole("button", { name: "跨域综合 在图谱中定位" }).click();

    await expect(amber).toHaveAttribute("aria-pressed", "false");
    await expect(violet).toBeFocused();
    await expect(violet).toHaveClass(/global-map__node--search-selected/);
    await expect(canvas.locator("[data-edge-kind='fused-from']")).toHaveCount(1);
    await expect(violet).not.toHaveClass(/global-map__node--unconnected/);
    await expect.poll(async () => violet.evaluate((node) => {
      const matrix = node.getScreenCTM();
      const rect = node.ownerSVGElement!.getBoundingClientRect();
      return matrix ? Math.hypot(matrix.e - (rect.left + rect.width / 2), matrix.f - (rect.top + rect.height / 2)) : Number.POSITIVE_INFINITY;
    })).toBeLessThanOrEqual(2);
  });

  test("退出专注后搜索定位仍接管视口并居中目标", async ({ page }) => {
    await installGlobalMapVisualFixture(page);
    await page.route("**/v1/semantic-search/search", (route) => route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        query: "跨域综合",
        mode: "keyword-only",
        degradationReason: "model-not-installed",
        groups: [{
          scope: "inside-current-scope",
          nodes: [{
            nodeId: "map-violet",
            nodeLabel: "跨域综合",
            matches: [{ field: "node-title", preview: "跨域综合", locator: { kind: "node-title", nodeId: "map-violet" } }],
          }],
        }],
      }),
    }));
    await pairAndOpen(page, "/map");
    const canvas = page.getByTestId("global-map-canvas");
    const amber = canvas.locator("[data-node-id='map-amber']");
    const violet = canvas.locator("[data-node-id='map-violet']");
    await amber.locator(".global-map__node-core").click();
    await expect(amber).toHaveAttribute("aria-pressed", "true");

    await page.getByRole("button", { name: "搜索研究内容" }).click();
    const searchbox = page.getByRole("searchbox", { name: "搜索全部研究内容" });
    await searchbox.fill("跨域综合");
    await searchbox.press("Enter");
    const locate = page.getByRole("button", { name: "跨域综合 在图谱中定位" });
    await expect(locate).toBeVisible();

    await page.getByRole("button", { name: "退出专注" }).click();
    await locate.click();

    await expect(amber).toHaveAttribute("aria-pressed", "false");
    await expect(violet).toBeFocused();
    await expect(violet).toHaveClass(/global-map__node--search-selected/);
    await expect.poll(async () => violet.evaluate((node) => {
      const matrix = node.getScreenCTM();
      const rect = node.ownerSVGElement!.getBoundingClientRect();
      return matrix ? Math.hypot(matrix.e - (rect.left + rect.width / 2), matrix.f - (rect.top + rect.height / 2)) : Number.POSITIVE_INFINITY;
    })).toBeLessThanOrEqual(2);
  });

  test("旧专注地址只消费一次意图，刷新后仍是无状态的 /map", async ({ page }) => {
    await installGlobalMapVisualFixture(page);
    await pairAndOpen(page, "/map/focus/map-amber");
    await expect(page).toHaveURL(/\/map$/);
    await expect(page.getByTestId("global-map-canvas").locator("[data-node-id='map-amber']")).toHaveAttribute("aria-pressed", "true");
    await page.reload();
    await expect(page).toHaveURL(/\/map$/);
    await expect(page.getByTestId("global-map-canvas").locator("[data-node-id='map-amber']")).toHaveAttribute("aria-pressed", "false");
  });

  test("控制面板提供连续物理参数，保留颜色和孤立节点设置", async ({ page }) => {
    await installGlobalMapVisualFixture(page);
    await pairAndOpen(page, "/map");
    await page.getByRole("button", { name: "图谱呈现与布局" }).click();
    await expect(page.getByLabel("颜色模式")).toHaveValue("project");
    await expect(page.getByLabel("显示孤立节点")).toBeChecked();
    await expect(page.getByRole("button", { name: "重置本次布局" })).toBeVisible();
    await expect(page.getByLabel("图谱向心力")).toHaveValue("0.35");
    await expect(page.getByLabel("节点间的排斥力")).toHaveValue("14");
    await expect(page.getByLabel("连线约束强度")).toHaveValue("0.32");
    await expect(page.getByLabel("目标连线长度", { exact: true })).toHaveValue("100");
    await expect(page.getByLabel("局部舒展")).toHaveCount(0);
  });

  test("节点放大后标题、分类与证据状态仍然分层显示", async ({ page }) => {
    await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
    await installGlobalMapVisualFixture(page);
    await page.unroute("**/v1/research-map*");
    const observation = structuredClone(GLOBAL_MAP_VISUAL_OBSERVATION);
    const fusion = observation.nodes.find((node) => node.node.id === "map-violet")!;
    fusion.label = "Transformer 架构模型对比详解";
    fusion.sessionTitle = `${fusion.label}会话`;
    observation.nodes = [fusion];
    observation.edges = [];
    observation.activeCandidateCount = 0;
    await page.route("**/v1/research-map*", (route) => route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(observation),
    }));
    await pairAndOpen(page, "/map");
    const canvas = page.getByTestId("global-map-canvas");
    await expect(canvas).toHaveAttribute("data-entry-animation", "complete");

    for (let step = 0; step < 6; step += 1) {
      await page.getByRole("button", { name: "放大地图" }).click();
    }

    const labels = await canvas.locator("[data-node-id='map-violet']").evaluate((node) =>
      [...node.querySelectorAll("text")].flatMap((label) => {
        const lines = [...label.querySelectorAll(":scope > tspan")];
        return lines.length > 0 ? lines : [label];
      }).map((label) => {
        const rect = label.getBoundingClientRect();
        const ownerText = label.closest("text") as SVGTextElement;
        const style = getComputedStyle(ownerText);
        const matrix = ownerText.getScreenCTM();
        const screenScale = matrix ? Math.hypot(matrix.a, matrix.b) : 1;
        const strokeRadius = Number.parseFloat(style.strokeWidth) / 2
          * (style.vectorEffect === "non-scaling-stroke" ? 1 : screenScale);
        return {
          text: label.textContent?.trim() ?? "",
          left: rect.left - strokeRadius,
          right: rect.right + strokeRadius,
          top: rect.top - strokeRadius,
          bottom: rect.bottom + strokeRadius,
        };
      }).filter((label) => label.text.length > 0),
    );
    expect(labels.length).toBeGreaterThanOrEqual(3);
    const overlaps = labels.flatMap((label, index) => labels.slice(index + 1).flatMap((other) => {
      const horizontal = Math.min(label.right, other.right) - Math.max(label.left, other.left);
      const vertical = Math.min(label.bottom, other.bottom) - Math.max(label.top, other.top);
      return horizontal > 0.5 && vertical > 0.5 ? [[label.text, other.text]] : [];
    }));

    expect(overlaps, JSON.stringify(labels, null, 2)).toEqual([]);

    const labelPaint = await canvas.locator("[data-node-id='map-violet'] text").evaluateAll((texts) =>
      texts.map((text) => {
        const style = getComputedStyle(text);
        return {
          className: text.getAttribute("class"),
          stroke: style.stroke,
          strokeWidth: style.strokeWidth,
        };
      }),
    );
    expect(
      labelPaint.every(({ stroke, strokeWidth }) => stroke === "none" || Number.parseFloat(strokeWidth) === 0),
      `节点文字不应使用会在放大后形成锯齿底框的 SVG 描边：${JSON.stringify(labelPaint, null, 2)}`,
    ).toBe(true);
  });

  test("单行标题下证据状态紧随可见标签，不为隐藏分类预留空行", async ({ page }) => {
    await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
    await installGlobalMapVisualFixture(page);
    await page.unroute("**/v1/research-map*");
    const observation = structuredClone(GLOBAL_MAP_VISUAL_OBSERVATION);
    const fusion = observation.nodes.find((node) => node.node.id === "map-violet")!;
    fusion.label = "注意力机制与ViT融合研究";
    fusion.sessionTitle = `${fusion.label}会话`;
    fusion.lifecycle = "active";
    fusion.fusionEvidenceHealth = "available";
    observation.nodes = [fusion];
    observation.edges = [];
    observation.activeCandidateCount = 0;
    await page.route("**/v1/research-map*", (route) => route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(observation),
    }));
    await pairAndOpen(page, "/map");
    const node = page.getByTestId("global-map-canvas").locator("[data-node-id='map-violet']");
    await expect(node).toBeVisible();

    const spacing = await node.evaluate((element) => {
      const title = element.querySelector<SVGTextElement>(".global-map__node-title")!;
      const details = element.querySelector<SVGTextElement>(".global-map__node-details");
      const evidence = element.querySelector<SVGTextElement>(".global-map__node-evidence")!;
      const titleRect = title.getBoundingClientRect();
      const evidenceRect = evidence.getBoundingClientRect();
      return {
        detailsVisible: details ? Number.parseFloat(getComputedStyle(details).opacity) > 0 : false,
        evidenceHeight: evidenceRect.height,
        evidenceTop: evidenceRect.top,
        visualGap: evidenceRect.top - titleRect.bottom,
      };
    });

    expect(spacing.detailsVisible).toBe(false);
    expect(spacing.visualGap).toBeGreaterThanOrEqual(0);
    expect(
      spacing.visualGap,
      `隐藏的分类行不应把证据状态推远：${JSON.stringify(spacing)}`,
    ).toBeLessThanOrEqual(spacing.evidenceHeight * 0.75);

    await node.locator(".global-map__node-core").hover();
    await expect(node.locator(".global-map__node-details")).toBeVisible();
    const expandedSpacing = await node.evaluate((element) => {
      const detailsRect = element.querySelector<SVGTextElement>(".global-map__node-details")!.getBoundingClientRect();
      const evidenceRect = element.querySelector<SVGTextElement>(".global-map__node-evidence")!.getBoundingClientRect();
      return {
        detailsBottom: detailsRect.bottom,
        evidenceTop: evidenceRect.top,
      };
    });
    expect(expandedSpacing.evidenceTop).toBeGreaterThan(spacing.evidenceTop);
    expect(expandedSpacing.detailsBottom).toBeLessThanOrEqual(expandedSpacing.evidenceTop);

    await page.mouse.move(1, 1);
    await expect(node.locator(".global-map__node-details")).toHaveCount(0);
    await expect.poll(async () => node.locator(".global-map__node-evidence").evaluate((evidence) => evidence.getBoundingClientRect().top)).toBe(spacing.evidenceTop);
  });
});
