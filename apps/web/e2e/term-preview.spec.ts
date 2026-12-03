import { expect, test } from "@playwright/test";
import { apiJson, dismissOnboardingIfNeeded, pairAndOpen, trackBrowserIssues } from "./helpers";

test.use({ viewport: { width: 320, height: 568 } });

async function startChatTurn(page: import("@playwright/test").Page, question: string) {
  await pairAndOpen(page, "/research/new");
  await dismissOnboardingIfNeeded(page);
  await page.getByLabel("输入消息").fill(question);
  await page.getByRole("button", { name: "发送" }).click();
  await page.waitForURL(/\/nodes\/[^/]+$/, { timeout: 10_000 });
}

test("H3c 点击生成一次解释、移开后持续显示，关闭再打开复用并显式创建子节点", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  const previewPosts: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && /\/v1\/research-nodes\/[^/]+\/term-previews$/.test(request.url())) {
      previewPosts.push(request.url());
    }
  });

  await startChatTurn(page, "REST API 和 HTTP");
  const sessionId = page.url().split("/nodes/")[1]?.split(/[?#]/)[0] ?? "";
  const rootNodeId = page.url().split("/nodes/")[1]?.split(/[?#]/)[0] ?? "";
  // 随流显示的已有标记也由点击明确激活。
  const marker = page.locator(".term-preview-surface [data-term-marker]").first();
  await expect(marker).toBeVisible({ timeout: 15_000 });

  const startResponse = page.waitForResponse((response) =>
    response.request().method() === "POST" && /\/v1\/research-nodes\/[^/]+\/term-previews$/.test(response.url()),
  );
  await marker.click();
  await page.waitForTimeout(520);
  const accepted = await (await startResponse).json() as { preview: { id: string } };
  const popover = page.getByTestId("term-preview-popover");
  await expect(popover).toBeVisible({ timeout: 15_000 });
  await expect(popover.locator(".markdown-content")).toBeVisible({ timeout: 15_000 });

  const box = await popover.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(320);
  // 垂直方向同样必须完整落在视口内：fixed 定位不随页面滚动，溢出即意味着底部生长按钮不可达（#86）。
  expect(box!.y).toBeGreaterThanOrEqual(0);
  expect(box!.y + box!.height).toBeLessThanOrEqual(568);

  await page.mouse.move(4, 4);
  await expect(popover).toBeVisible();
  await popover.getByRole("button", { name: "关闭解释" }).click();
  await expect(popover).toBeHidden();

  await marker.click();
  await page.waitForTimeout(520);
  await expect(popover).toBeVisible();
  await expect.poll(() => previewPosts.length).toBe(1);

  await expect.poll(async () => {
    const task = await apiJson<{ status: string }>(page, `/v1/research-term-preview-tasks/${accepted.preview.id}`);
    return task.status;
  }, { timeout: 15_000 }).toBe("completed");
  const preview = await apiJson<{ content: string; status: string }>(page, `/v1/research-term-preview-tasks/${accepted.preview.id}`);
  expect(preview.content.length).toBeGreaterThan(0);

  await popover.getByRole("button", { name: "生成子节点" }).click();
  await page.waitForURL((url) => url.pathname.includes("/nodes/") && !url.pathname.endsWith(`/nodes/${rootNodeId}`), { timeout: 10_000 });
  const childNodeId = page.url().split("/nodes/")[1]?.split(/[?#]/)[0] ?? "";
  const childView = await apiJson<{ messages: Array<{ role: string; status: string; content: string }> }>(page, `/v1/research-nodes/${childNodeId}`);
  const childAssistant = childView.messages.find((message) => message.role === "assistant");
  expect(childAssistant?.status).toBe("completed");
  expect(childAssistant?.content).toBe(preview.content);
  expect(sessionId).toBeTruthy();
});

test("SIDE-05 独立抽取晚于回答完成时，标记自动出现并可点击查看解释", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  const previewPosts: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && /\/v1\/research-nodes\/[^/]+\/term-previews$/.test(request.url())) {
      previewPosts.push(request.url());
    }
  });

  await startChatTurn(page, "REST API 和 HTTP");

  // 正文先独立完成；sidecar 任务随后落库，页面通过渐进对齐自动显示标记。
  await expect(page.locator(".direct-message--assistant [data-block-text]").last()).toContainText("回答完毕", { timeout: 15_000 });
  const marker = page.locator(".term-preview-surface [data-term-marker]").first();
  await expect(marker).toBeVisible({ timeout: 15_000 });

  const startResponse = page.waitForResponse((response) =>
    response.request().method() === "POST" && /\/v1\/research-nodes\/[^/]+\/term-previews$/.test(response.url()),
  );
  await marker.click();
  await page.waitForTimeout(520);
  await (await startResponse).json();
  const popover = page.getByTestId("term-preview-popover");
  await expect(popover).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => previewPosts.length).toBe(1);
});

for (const viewport of [{ width: 1024, height: 768 }, { width: 1440, height: 900 }]) {
  test.describe(`预览弹层 ${viewport.width}px 视口`, () => {
    test.use({ viewport });

    test(`弹层保持在 ${viewport.width}px 视口内且页面无横向溢出`, async ({ page }) => {
      await page.emulateMedia({ reducedMotion: "reduce" });
      await startChatTurn(page, "REST API 和 HTTP");

      const marker = page.locator(".term-preview-surface [data-term-marker]").first();
      await expect(marker).toBeVisible({ timeout: 15_000 });
      await marker.click();
      await page.waitForTimeout(520);
      const popover = page.getByTestId("term-preview-popover");
      await expect(popover).toBeVisible({ timeout: 15_000 });

      const box = await popover.boundingBox();
      expect(box).not.toBeNull();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(viewport.width);
      expect(box!.y).toBeGreaterThanOrEqual(0);
      expect(box!.y + box!.height).toBeLessThanOrEqual(viewport.height);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    });
  });
}

test("长正文密集标记可点击解释并显式创建节点，页面无横向溢出", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await startChatTurn(page, "E2E 极端形态：密集弱标记");
  const rootNodeId = page.url().split("/nodes/")[1]?.split(/[?#]/)[0] ?? "";
  const markers = page.locator(".term-preview-surface [data-term-marker]");
  await expect(markers).toHaveCount(20, {
    timeout: 15_000,
  });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  const marker = markers.first();
  const viewport = page.viewportSize();
  expect(viewport).not.toBeNull();
  await marker.click();
  await page.waitForTimeout(520);
  const popover = page.getByTestId("term-preview-popover");
  await expect(popover).toBeVisible({ timeout: 15_000 });
  await expect(popover.locator(".markdown-content")).toBeVisible({ timeout: 15_000 });

  const box = await popover.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.y).toBeGreaterThanOrEqual(0);
  expect(box!.y + box!.height).toBeLessThanOrEqual(viewport!.height);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  await popover.getByRole("button", { name: "生成子节点" }).click({ timeout: 5_000 });
  await page.waitForURL(
    (url) => url.pathname.includes("/nodes/") && !url.pathname.endsWith(`/nodes/${rootNodeId}`),
    { timeout: 10_000 },
  );
});

for (const testViewport of [{ width: 320, height: 568 }, { width: 1024, height: 768 }]) {
  test(`#88：${testViewport.width}px 长正文末尾标记贴底时，弹层与生长按钮完整留在视口内`, async ({ page }) => {
    await page.setViewportSize(testViewport);
    await page.emulateMedia({ reducedMotion: "reduce" });
    const tracker = trackBrowserIssues(page);
    await startChatTurn(page, "E2E 极端形态：密集弱标记");
    const rootNodeId = page.url().split("/nodes/")[1]?.split(/[?#]/)[0] ?? "";
    const marker = page.locator(".term-preview-surface [data-term-marker]").last();
    await expect(page.locator(".term-preview-surface [data-term-marker]")).toHaveCount(20, { timeout: 15_000 });
    await marker.evaluate((element) => element.scrollIntoView({ block: "end" }));
    await marker.click();
    await page.waitForTimeout(520);
    const box = await page.getByTestId("term-preview-popover").boundingBox();
    const viewport = page.viewportSize();
    expect(box).not.toBeNull();
    expect(viewport).not.toBeNull();
    expect(box!.y).toBeGreaterThanOrEqual(0);
    expect(box!.y + box!.height).toBeLessThanOrEqual(viewport!.height);
    await page.getByTestId("term-preview-popover").getByRole("button", { name: "生成子节点" }).click({ timeout: 5_000 });
    await page.waitForURL((url) => url.pathname.includes("/nodes/") && !url.pathname.endsWith(`/nodes/${rootNodeId}`), { timeout: 10_000 });
    expect(tracker.issues, tracker.issues.join(" | ")).toEqual([]);
  });
}

test.describe("弱标记键盘、可访问性与失败路径（桌面 1024px）", () => {
  test.use({ viewport: { width: 1024, height: 768 } });

  test("悬停与聚焦无请求，Enter/Space 打开解释、Escape 返回焦点，显式操作才创建节点", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    const tracker = trackBrowserIssues(page);
    const previewPosts: string[] = [];
    page.on("request", (request) => {
      if (request.method() === "POST" && /\/v1\/research-nodes\/[^/]+\/term-previews$/.test(request.url())) previewPosts.push(request.url());
    });
    await startChatTurn(page, "REST API 和 HTTP");
    const rootPath = new URL(page.url()).pathname;
    const marker = page.locator(".term-preview-surface [data-term-marker]").first();
    await expect(marker).toBeVisible();
    await marker.hover();
    await marker.focus();
    await page.waitForTimeout(520);
    expect(previewPosts).toHaveLength(0);
    const popover = page.getByTestId("term-preview-popover");
    await expect(popover).toBeHidden();

    await page.keyboard.press("Enter");
    await expect(popover).toBeVisible();
    await expect(popover).toHaveAttribute("role", "dialog");
    await expect(popover).toHaveAttribute("aria-label", "术语 REST 的解释");
    await expect(marker).toHaveAttribute("aria-expanded", "true");
    await expect(marker).toHaveAttribute("aria-controls", await popover.getAttribute("id") ?? "");
    await expect(popover.locator(".markdown-content")).toBeVisible();
    expect(previewPosts).toHaveLength(1);
    expect(new URL(page.url()).pathname).toBe(rootPath);

    await page.keyboard.press("Escape");
    await expect(popover).toBeHidden();
    await expect(marker).toBeFocused();
    await expect(marker).toHaveAttribute("aria-expanded", "false");
    await page.keyboard.press("Space");
    await expect(popover).toBeVisible();
    expect(previewPosts).toHaveLength(1);
    expect(new URL(page.url()).pathname).toBe(rootPath);
    await popover.getByRole("button", { name: "生成子节点" }).click();
    await page.waitForURL((url) => url.pathname !== rootPath && url.pathname.startsWith("/nodes/"));
    expect(tracker.issues, tracker.issues.join(" | ")).toEqual([]);
  });

  test("预览启动网络失败：错误进入状态栏、正文与标记不受损，恢复后重试成功", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    const tracker = trackBrowserIssues(page);

    await startChatTurn(page, "REST API 和 HTTP");
    const firstBlock = page.locator(".direct-message--assistant [data-block-text]").first();
    await expect(page.locator(".direct-message--assistant [data-block-text]").last()).toContainText("回答完毕", {
      timeout: 15_000,
    });
    const renderedBefore = await firstBlock.textContent();

    // 第一次预览启动请求被网络层中断：错误进入 aria-live 状态栏，弹层不伪造内容。
    await page.route(/\/v1\/research-nodes\/[^/]+\/term-previews$/, (route) => route.abort());
    const marker = page.locator(".term-preview-surface [data-term-marker]").first();
    await marker.click();
    await page.waitForTimeout(600);
    await expect(page.locator("span.sr-only[aria-live=polite]")).toContainText("无法连接 Clew 服务", { timeout: 10_000 });
    await expect(page.getByTestId("term-preview-popover")).not.toContainText("正在生成解释");
    // 正文与全部标记保持原样。
    expect(await firstBlock.textContent()).toBe(renderedBefore);
    await expect(page.locator(".term-preview-surface [data-term-marker]")).toHaveCount(3);

    // 网络恢复后重试：同一标记可正常生成预览。
    await page.unroute(/\/v1\/research-nodes\/[^/]+\/term-previews$/);
    await page.getByTestId("term-preview-popover").getByRole("button", { name: "重试" }).click();
    await page.waitForTimeout(600);
    const popover = page.getByTestId("term-preview-popover");
    await expect(popover).toBeVisible({ timeout: 15_000 });
    await expect(popover.locator(".markdown-content")).toBeVisible({ timeout: 15_000 });
    expect((await popover.locator(".markdown-content").textContent())?.trim().length).toBeGreaterThan(0);

    // 除被主动中断的那次请求外，不允许出现其他浏览器问题。
    const unexpected = tracker.issues.filter((text) => !/ERR_FAILED|Failed to load resource/.test(text));
    expect(unexpected, unexpected.join(" | ")).toEqual([]);
  });

  test("紧凑弹窗支持单向深度展开并展示折叠思考过程；已生长子节点隐藏深度展开仅保留打开已有节点", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    const tracker = trackBrowserIssues(page);

    await startChatTurn(page, "REST API 和 HTTP");
    const rootUrl = page.url();

    const markers = page.locator(".term-preview-surface [data-term-marker]");
    await expect(markers).toHaveCount(3, { timeout: 15_000 });

    // 第一个标记：默认紧凑模式 -> 点击「深度展开」单向升级为完整详讲并可展开思考过程
    await markers.nth(0).click();
    const popover = page.getByTestId("term-preview-popover");
    await expect(popover).toBeVisible({ timeout: 15_000 });
    await expect(popover.locator(".markdown-content")).toBeVisible({ timeout: 15_000 });
    const expandBtn = popover.getByTestId("term-preview-expand");
    await expect(expandBtn).toBeVisible({ timeout: 10_000 });

    await expandBtn.click();
    await expect(popover.locator(".markdown-content")).toContainText("完整详讲补充", { timeout: 15_000 });
    await expect(popover.getByTestId("term-preview-expand")).toHaveCount(0);
    const thinking = popover.getByTestId("explain-thinking");
    await expect(thinking).toBeVisible();
    await thinking.getByRole("button").click();
    await expect(thinking).toContainText("核心定义");
    await popover.getByRole("button", { name: "关闭解释" }).click();
    await expect(popover).toBeHidden();

    // 第二个标记：紧凑模式直接生长为焦点子节点，返回后重开弹窗仅显示「打开已有节点」，隐藏「深度展开」
    await markers.nth(1).click();
    await expect(popover).toBeVisible({ timeout: 15_000 });
    await expect(popover.getByTestId("term-preview-expand")).toBeVisible({ timeout: 10_000 });
    await popover.getByRole("button", { name: "生成子节点" }).click();
    await page.waitForURL((url) => url.href !== rootUrl && url.pathname.startsWith("/nodes/"), { timeout: 10_000 });

    await page.goto(rootUrl);
    await expect(markers).toHaveCount(3, { timeout: 15_000 });
    await markers.nth(1).click();
    await expect(popover).toBeVisible({ timeout: 15_000 });
    await expect(popover.getByRole("button", { name: "打开已有节点" })).toBeVisible({ timeout: 10_000 });
    await expect(popover.getByTestId("term-preview-expand")).toHaveCount(0);

    expect(tracker.issues, tracker.issues.join(" | ")).toEqual([]);
  });
});
