import { expect, test } from "@playwright/test";
import { apiJson, dismissOnboardingIfNeeded, pairAndOpen, trackBrowserIssues } from "./helpers";
import type { NodeGrowthAccepted, ResearchNodeView, ResearchTermPreviewAccepted, ResearchTermPreviewRecord } from "@clew/capture-contracts";

test("ordinary chat shell exposes only the phase-one controls and completes a streamed turn", async ({ page }, testInfo) => {
  await pairAndOpen(page, "/research/new");
  await dismissOnboardingIfNeeded(page);

  await expect(page.getByRole("complementary", { name: "会话列表" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "今天想弄懂什么？" })).toBeVisible();
  await expect(page.getByRole("link", { name: /新对话/ })).toBeVisible();
  await expect(page.getByRole("link", { name: "设置" })).toBeVisible();
  await expect(page.getByText("联网搜索", { exact: true })).toHaveCount(0);
  await expect(page.getByText("深度研究", { exact: true })).toHaveCount(0);
  await expect(page.getByText("导入材料", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /选择知识库/ })).toHaveCount(0);
  const messageTools = page.getByRole("group", { name: "消息工具" });
  await expect(messageTools.getByRole("button", { name: /选择模型/ })).toBeVisible();
  await expect(messageTools.getByRole("button", { name: "插入文件" })).toBeVisible();
  await expect(messageTools.getByRole("button", { name: "新节点" })).toBeVisible();
  await expect(page.getByRole("button", { name: "发送" })).toBeVisible();

  await page.getByLabel("输入消息").fill("解释一下本地优先");
  await page.getByRole("button", { name: "发送" }).click();
  await page.waitForURL(/\/nodes\/[^/]+$/);
  await expect(page.getByRole("paragraph").filter({ hasText: "解释一下本地优先" })).toBeVisible();
  await expect(page.getByRole("complementary", { name: "会话列表" }).locator('a[aria-current="page"]').filter({ hasText: "解释一下本地优先" })).toBeVisible();
  await expect(page.getByText(/后续内容按原顺序写进同一条消息/)).toBeVisible();
  const copyBtn = page.getByRole("button", { name: "复制正文" });
  const forkBtn = page.getByRole("button", { name: "从此处分支" });
  const regenBtn = page.getByRole("button", { name: "重新生成" });
  await expect(regenBtn).toBeVisible();
  const [copyBox, forkBox, regenBox] = await Promise.all([
    copyBtn.boundingBox(),
    forkBtn.boundingBox(),
    regenBtn.boundingBox(),
  ]);
  expect(copyBox && forkBox && regenBox).toBeTruthy();
  expect(Math.abs(regenBox!.y - copyBox!.y)).toBeLessThanOrEqual(1);
  expect(Math.abs(regenBox!.y - forkBox!.y)).toBeLessThanOrEqual(1);
  expect(Math.abs(regenBox!.height - copyBox!.height)).toBeLessThanOrEqual(1);
  await expect(page.getByLabel("输入消息")).toBeEnabled();

  await page.screenshot({ path: testInfo.outputPath("direct-chat-shell.png"), fullPage: true });
});

test("the composer creates an empty direct child with independent chat", async ({ page }, testInfo) => {
  const parentQuestion = testInfo.repeatEachIndex === 0 ? "解释一下 P6 父子图谱" : `解释一下 P6 父子图谱 R${testInfo.repeatEachIndex + 1}`;
  await pairAndOpen(page, "/research/new");
  await dismissOnboardingIfNeeded(page);
  await page.getByLabel("输入消息").fill(parentQuestion);
  await page.getByRole("button", { name: "发送" }).click();
  await page.waitForURL(/\/nodes\/[^/]+$/);
  await expect(page.getByRole("button", { name: "重新生成" })).toBeVisible();
  const parentUrl = page.url();

  await page.getByRole("button", { name: "新节点" }).click();
  await expect(page.getByRole("complementary", { name: "会话列表" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "开始聊天" })).toBeVisible();
  await expect(page.getByRole("button", { name: /^返回父节点/ })).toBeVisible();
  expect(page.url()).not.toBe(parentUrl);
  const parentNodeId = new URL(parentUrl).pathname.split("/").at(-1)!;
  const childNodeId = new URL(page.url()).pathname.split("/").at(-1)!;

  await page.getByLabel("输入消息").fill("只属于子节点的问题");
  await page.getByRole("button", { name: "发送" }).click();
  await expect(page.getByRole("paragraph").filter({ hasText: "只属于子节点的问题" })).toBeVisible();
  await expect(page.getByRole("button", { name: "重新生成" })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("explicit-child-research.png"), fullPage: true });

  await page.getByRole("button", { name: /^返回父节点/ }).click();
  await expect(page).toHaveURL(new RegExp(`/nodes/${parentNodeId}(?:\\?.*)?$`));
  await expect(page.locator(`.mini-tree [data-tree-node-id="${childNodeId}"]`)).toBeVisible();
  await expect(page.getByRole("article", { name: parentQuestion }).getByText("只属于子节点的问题", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("paragraph").filter({ hasText: "只属于子节点的问题" })).toHaveCount(0);

  let semanticSearchRequests = 0;
  page.on("request", (request) => {
    if (request.url().endsWith("/v1/semantic-search/search") && request.method() === "POST") semanticSearchRequests += 1;
  });
  await page.getByRole("link", { name: "研究图谱" }).click();
  await expect(page).toHaveURL(/\/map$/);
  const map = page.getByTestId("global-map-canvas");
  await expect(map).toBeVisible();
  await expect(map.locator(`[data-node-id='${parentNodeId}']`)).toBeVisible();
  await expect(map.locator(`[data-node-id='${childNodeId}']`)).toBeVisible();
  await expect(map.locator("[data-edge-kind~='parent-child']").first()).toBeVisible();
  await expect(map.locator("[data-edge-kind~='fused-from']")).toHaveCount(0);
  await expect(page.getByRole("button", { name: /关联候选|临时融合/ })).toHaveCount(0);

  await map.locator(`[data-node-id='${parentNodeId}'] .global-map__node-core`).click();
  await expect(map.locator(`[data-node-id='${parentNodeId}']`)).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("button", { name: "退出专注" }).click();
  await page.getByRole("button", { name: "搜索研究内容" }).click();
  const searchbox = page.getByRole("searchbox", { name: "搜索全部研究内容" });
  await searchbox.fill(parentQuestion);
  await searchbox.press("Enter");
  await expect(page.getByText(/找到 \d+ 个相关节点/)).toBeVisible();
  await expect(page.getByText("关键词搜索").first()).toBeVisible();
  expect(semanticSearchRequests).toBe(1);
  await page.getByRole("button", { name: `${parentQuestion} 在图谱中定位` }).click();
  await expect(map.locator(`[data-node-id='${parentNodeId}']`)).toBeFocused();

  for (const viewport of [
    { name: "1440", width: 1440, height: 900 },
    { name: "1024", width: 1024, height: 768 },
    { name: "768", width: 768, height: 900 },
    { name: "320", width: 320, height: 800 },
  ]) {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await expect(map).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath(`p6-research-map-${viewport.name}.png`), fullPage: true });
  }
  await page.getByRole("button", { name: "切换到节点列表" }).click();
  await expect(page.getByTestId("global-map-list")).toBeVisible();
  await expect(page.getByTestId("global-map-list").getByRole("button", { name: new RegExp(`^${parentQuestion}，根节点`) })).toBeVisible();
  await expect(page.getByTestId("global-map-list").getByRole("button", { name: /^只属于子节点的问题，/ }).filter({ hasText: parentQuestion })).toBeVisible();
  await expect(page.getByTestId("global-map-relations").getByRole("link", { name: new RegExp(`^父子下钻：${parentQuestion} 指向 只属于子节点的问题$`) })).toBeVisible();
});

test("selection and weak markers share one explanation while quoted questions stay in the current chat", async ({ page }, testInfo) => {
  const issues = trackBrowserIssues(page);
  await pairAndOpen(page, "/research/new");
  await dismissOnboardingIfNeeded(page);
  await page.getByLabel("输入消息").fill("REST API 和 HTTP");
  await page.getByRole("button", { name: "发送" }).click();
  await page.waitForURL(/\/nodes\/[^/]+$/);
  await expect(page.getByRole("button", { name: "重新生成" })).toBeVisible();
  const parentUrl = page.url();
  const parentId = new URL(parentUrl).pathname.split("/").at(-1)!;
  const answer = page.locator(".folder-card--active .direct-message--assistant .direct-message__body").first();
  const markers = answer.locator("[data-term-marker]");
  await expect(markers).toHaveText(["REST", "API", "HTTP"]);
  const parent = await apiJson<ResearchNodeView>(page, `/v1/research-nodes/${parentId}`);
  expect(parent.tasks.every(task => task.status === "completed")).toBe(true);

  async function selectRest() {
    await markers.first().evaluate(element => {
      const range = document.createRange();
      range.selectNodeContents(element);
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
      const rect = range.getBoundingClientRect();
      element.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, clientX: rect.x + rect.width, clientY: rect.y }));
    });
    await expect(page.getByRole("button", { name: "解释", exact: true })).toBeVisible();
  }
  async function waitForExplanation(accepted: NodeGrowthAccepted) {
    await page.waitForURL(url => url.pathname === `/nodes/${accepted.node.id}`);
    await expect.poll(async () => (await apiJson<ResearchNodeView>(page, `/v1/research-nodes/${accepted.node.id}`))
      .tasks.find(task => task.id === accepted.task.id)?.status).toBe("completed");
    await expect(page.locator(`#message-${accepted.outputMessage.id}`)).toContainText("AI 解释");
  }

  const draft = "这段草稿应留在父节点";
  await page.getByLabel("输入消息").fill(draft);
  await selectRest();
  const manualResponse = page.waitForResponse(response => response.request().method() === "POST"
    && response.url().endsWith(`/research-nodes/${parentId}/selection-explanations`));
  await page.getByRole("button", { name: "解释", exact: true }).click();
  const response = await manualResponse;
  expect(response.status()).toBe(202);
  const accepted = await response.json() as ResearchTermPreviewAccepted;
  const selectionDialog = page.getByRole("dialog", { name: "所选内容的解释" });
  await expect(selectionDialog).toBeVisible();
  await expect.poll(async () => (await apiJson<ResearchTermPreviewRecord>(page, `/v1/research-term-preview-tasks/${accepted.preview.id}`)).status).toBe("completed");
  const preview = await apiJson<ResearchTermPreviewRecord>(page, `/v1/research-term-preview-tasks/${accepted.preview.id}`);
  expect(preview.conceptNodeId).toBeUndefined();
  await expect(selectionDialog.locator(".markdown-content")).toHaveText(preview.content);
  await expect(page).toHaveURL(parentUrl);
  await expect(page.getByLabel("输入消息")).toHaveValue(draft);
  expect((await apiJson<ResearchNodeView>(page, `/v1/research-nodes/${parentId}`)).childNodes).toHaveLength(0);
  await page.screenshot({ path: testInfo.outputPath("shared-explanation-popup.png"), fullPage: true });
  await page.keyboard.press("Escape");
  await expect(selectionDialog).toHaveCount(0);

  await markers.first().press("Enter");
  const weakDialog = page.getByRole("dialog", { name: "术语 REST 的解释" });
  await expect(weakDialog.locator(".markdown-content")).toHaveText(preview.content);
  await expect(page).toHaveURL(parentUrl);
  expect((await apiJson<ResearchNodeView>(page, `/v1/research-nodes/${parentId}`)).childNodes).toHaveLength(0);
  const growResponse = page.waitForResponse(result => result.request().method() === "POST"
    && result.url().endsWith(`/research-term-previews/${preview.id}/grow`));
  await weakDialog.getByRole("button", { name: "生成子节点" }).click();
  const grown = await (await growResponse).json() as NodeGrowthAccepted;
  expect(grown.task.id).toBe(preview.id);
  await waitForExplanation(grown);
  expect((await apiJson<ResearchTermPreviewRecord>(page, `/v1/research-term-preview-tasks/${preview.id}`)).conceptNodeId).toBe(grown.node.id);
  expect(grown.node.parentNodeId).toBe(parentId);
  await expect(page.locator(`#message-${grown.outputMessage.id} .direct-message__body`)).toHaveText(preview.content);
  await expect(page.getByLabel("输入消息")).toHaveValue("");
  await expect(page.getByRole("button", { name: "重新生成" })).toHaveCount(0);
  await expect(page.locator(`#message-${grown.outputMessage.id}`)).toBeFocused();

  await page.getByLabel("输入消息").fill("只在解释节点中继续讨论");
  const followupResponse = page.waitForResponse(result => result.request().method() === "POST"
    && result.url().endsWith(`/research-nodes/${grown.node.id}/messages`));
  await page.getByRole("button", { name: "发送" }).click();
  const followup = await (await followupResponse).json();
  await expect.poll(async () => (await apiJson<ResearchNodeView>(page, `/v1/research-nodes/${grown.node.id}`))
    .tasks.find(task => task.id === followup.task.id)?.status).toBe("completed");
  await expect(page.locator(".direct-message--assistant")).toHaveCount(2);

  await page.getByRole("button", { name: /^返回父节点/ }).click();
  await expect(page.locator(".folder-deck-transition-layer .folder-card-snapshot-slot")).toHaveCount(0);
  await expect(page.getByLabel("输入消息")).toHaveValue(draft);
  await markers.first().press("Enter");
  await expect(weakDialog.locator(".markdown-content")).toHaveText(preview.content);
  expect(new URL(page.url()).pathname).toBe(`/nodes/${parentId}`);
  const weakResponse = page.waitForResponse(result => result.request().method() === "POST"
    && /\/research-term-previews\/[^/]+\/grow$/.test(result.url()));
  await weakDialog.getByRole("button", { name: "打开已有节点" }).click();
  const reopened = await (await weakResponse).json() as NodeGrowthAccepted;
  expect(reopened.node.id).toBe(grown.node.id);
  expect(reopened.task.id).toBe(grown.task.id);
  expect(reopened.outputMessage.id).toBe(grown.outputMessage.id);
  await waitForExplanation(reopened);
  await expect(page.locator(`#message-${grown.outputMessage.id}`)).toBeFocused();
  await expect(page.getByText("只在解释节点中继续讨论", { exact: true })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("shared-explanation-original-message.png"), fullPage: true });
  await page.reload();
  await expect(page.locator(`#message-${grown.outputMessage.id}`)).toBeFocused();
  await expect(page.locator(".direct-message--assistant")).toHaveCount(2);

  await page.getByRole("button", { name: /^返回父节点/ }).click();
  await expect(page.locator(".folder-deck-transition-layer .folder-card-snapshot-slot")).toHaveCount(0);
  await expect(answer.locator("[data-selection-mark]")).toHaveText("REST");
  await selectRest();
  await page.getByRole("button", { name: "引用", exact: true }).click();
  await expect(page.getByRole("group", { name: "引用卡片", exact: true })).toContainText("1 条引用");
  await page.getByLabel("输入消息").fill("为什么采用这种约束？");
  const quoteResponse = page.waitForResponse(result => result.request().method() === "POST"
    && result.url().endsWith(`/research-nodes/${parentId}/messages`));
  await page.getByRole("button", { name: "发送" }).click();
  const quote = await (await quoteResponse).json();
  expect(quote.task.nodeId).toBe(parentId);
  expect(quote.inputMessage.mainQuestion).toBe("为什么采用这种约束？");
  expect(quote.inputMessage.citations?.map((c: { text: string }) => c.text)).toEqual(["REST"]);
  await expect.poll(async () => (await apiJson<ResearchNodeView>(page, `/v1/research-nodes/${parentId}`))
    .tasks.find(task => task.id === quote.task.id)?.status).toBe("completed");
  const finalParent = await apiJson<ResearchNodeView>(page, `/v1/research-nodes/${parentId}`);
  const finalChild = await apiJson<ResearchNodeView>(page, `/v1/research-nodes/${grown.node.id}`);
  expect(finalParent.childNodes.map(node => node.id)).toEqual([grown.node.id]);
  expect(finalChild.tasks).toHaveLength(2);
  expect(finalChild.messages.filter(message => message.role === "assistant" && message.termPreviewId)).toHaveLength(1);
  expect(await apiJson<ResearchTermPreviewRecord>(page, `/v1/research-term-preview-tasks/${grown.task.id}`)).toMatchObject({
    id: preview.id, status: "completed", generationAttempt: 1, content: preview.content,
  });
  expect(issues.issues).toEqual([]);
});

test("selection explanation preserves its exact source and status after closing and reload", async ({ page }, testInfo) => {
  const issues = trackBrowserIssues(page);
  await pairAndOpen(page, "/research/new");
  await dismissOnboardingIfNeeded(page);
  await page.getByLabel("输入消息").fill("REST API 和 HTTP");
  await page.getByRole("button", { name: "发送" }).click();
  await page.waitForURL(/\/nodes\/[^/]+$/);
  await expect(page.getByRole("button", { name: "重新生成" })).toBeVisible();
  const parentUrl = page.url();
  const parentId = new URL(parentUrl).pathname.split("/").at(-1)!;
  const answer = page.locator(".folder-card--active .direct-message--assistant .direct-message__body").first();
  const selected = "本地优先会先把输入保存在本机。";
  const source = answer.getByText(selected, { exact: true });
  await expect(source.locator("[data-term-marker]")).toHaveCount(0);
  await source.evaluate(element => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    element.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
  });
  const acceptedResponse = page.waitForResponse(response => response.request().method() === "POST"
    && response.url().endsWith(`/research-nodes/${parentId}/selection-explanations`));
  await page.getByRole("button", { name: "解释", exact: true }).click();
  const accepted = await (await acceptedResponse).json() as ResearchTermPreviewAccepted;
  await expect(page.getByRole("dialog", { name: "所选内容的解释" })).toBeVisible();
  await page.getByLabel("输入消息").click();
  await expect(page.getByRole("dialog", { name: "所选内容的解释" })).toHaveCount(0);
  await expect.poll(async () => (await apiJson<ResearchTermPreviewRecord>(page, `/v1/research-term-preview-tasks/${accepted.preview.id}`)).status).toBe("completed");
  const mark = answer.locator("mark[data-explanation-key]");
  await expect(mark).toHaveText(selected);
  await expect(mark).toHaveAttribute("data-explanation-status", "解释已完成");
  await expect(page.getByRole("dialog", { name: "所选内容的解释" })).toHaveCount(0);
  await page.reload();
  await expect(mark).toHaveText(selected);
  await expect(mark).toHaveAttribute("data-explanation-status", "解释已完成");
  await page.screenshot({ path: testInfo.outputPath("selection-explanation-restored-status.png"), fullPage: true });
  const preview = await apiJson<ResearchTermPreviewRecord>(page, `/v1/research-term-preview-tasks/${accepted.preview.id}`);
  await mark.click();
  await expect(page.getByRole("dialog", { name: "所选内容的解释" }).locator(".markdown-content")).toHaveText(preview.content);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "所选内容的解释" })).toHaveCount(0);
  await mark.click();
  await expect(page.getByRole("dialog", { name: "所选内容的解释" }).locator(".markdown-content")).toHaveText(preview.content);
  await expect(page).toHaveURL(parentUrl);
  const final = await apiJson<ResearchNodeView>(page, `/v1/research-nodes/${parentId}`);
  expect(final.termPreviews).toHaveLength(1);
  expect(final.termPreviews![0]!.generationAttempt).toBe(1);
  expect(final.childNodes).toHaveLength(0);
  expect(issues.issues).toEqual([]);
});

test("ordinary chat renders scoped anchors and supported Mermaid diagrams in both themes", async ({ page }) => {
  await pairAndOpen(page, "/research/new");
  await dismissOnboardingIfNeeded(page);
  await page.getByLabel("输入消息").fill("渲染 Markdown 夹具");
  await page.getByRole("button", { name: "发送" }).click();
  await page.waitForURL(/\/nodes\/[^/]+$/);
  await expect(page.getByRole("button", { name: "重新生成" })).toBeVisible();

  const paragraphs = Array.from({ length: 28 }, (_, index) => `段落 ${index + 1}：用于验证滚动容器中的页内跳转。`).join("\n\n");
  const fixture = [
    "[跳到目标章节](#目标章节)",
    paragraphs,
    "## 目标章节",
    "锚点到达这里。",
    "```mermaid",
    "classDiagram",
    "class IVaccinable {",
    "<<interface>>",
    "+vaccinate() void",
    "}",
    "Animal <|-- Dog",
    "```",
    "```mermaid",
    "sankey-beta",
    "",
    "流量来源,搜索引擎,40",
    "流量来源,社交媒体,25",
    "流量来源,直接访问,20",
    "",
    "搜索引擎,着陆页,35",
    "社交媒体,着陆页,15",
    "直接访问,首页,20",
    "",
    "着陆页,注册,10",
    "着陆页,浏览商品,30",
    "首页,浏览商品,12",
    "",
    "注册,成为用户,10",
    "浏览商品,加入购物车,25",
    "```",
    "```mermaid",
    "xychart-beta",
    'title "月度销售趋势 (万元)"',
    "x-axis [1月, 2月, 3月, 4月, 5月, 6月, 7月, 8月, 9月, 10月, 11月, 12月]",
    'y-axis "销售额 (万元)" 0 --> 500',
    "bar [120, 135, 180, 210, 195, 230, 280, 310, 295, 350, 420, 480]",
    "line [120, 135, 180, 210, 195, 230, 280, 310, 295, 350, 420, 480]",
    "```",
    "```mermaid",
    "xychart-beta",
    'title "用户增长与活跃度"',
    'x-axis ["Q1", "Q2", "Q3", "Q4"]',
    'y-axis "数量 (万)" 0 --> 100',
    'bar "注册用户" [25, 38, 52, 71]',
    'bar "月活用户" [15, 22, 35, 48]',
    'line "日活用户" [8, 12, 20, 30]',
    "```",
  ].join("\n\n");

  await page.route("**/v1/research-nodes/*", async (route) => {
    const headers = { ...route.request().headers() };
    delete headers["if-none-match"];
    const response = await route.fetch({ headers });
    const view = await response.json();
    const assistant = [...view.messages].reverse().find((message: { role: string }) => message.role === "assistant");
    if (assistant) assistant.content = fixture;
    await route.fulfill({ response, json: view });
  });
  await page.reload();

  const diagrams = page.locator(".markdown-mermaid__diagram svg");
  await expect(diagrams).toHaveCount(4);
  await expect(page.locator(".markdown-mermaid--fallback")).toHaveCount(0);
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");

  const target = page.getByRole("heading", { name: "目标章节" });
  const targetId = await target.getAttribute("id");
  expect(targetId).toBeTruthy();
  const localLink = page.getByRole("link", { name: "跳到目标章节" });
  await localLink.scrollIntoViewIfNeeded();
  const before = await page.locator(".direct-chat__messages").evaluate((element) => element.scrollTop);
  await localLink.click();
  await expect.poll(() => page.evaluate(() => decodeURIComponent(location.hash))).toBe(`#${targetId}`);
  await expect.poll(() => page.locator(".direct-chat__messages").evaluate((element) => element.scrollTop)).not.toBe(before);
  await expect(target).toBeInViewport();
});


test("连续查看三处解释，仅保存的一处带联网引用进入子节点", async ({ page }) => {
  await pairAndOpen(page, "/research/new");
  await dismissOnboardingIfNeeded(page);
  await page.getByLabel("输入消息").fill("创新工场任博冰、王宁和林遥参加会议");
  await page.getByRole("button", { name: "发送" }).click();
  await page.waitForURL(/\/nodes\/[^/]+$/);
  const parent = page.url();
  const root = new URL(parent).pathname.split("/").at(-1)!;
  const markers = page.locator(".direct-message--assistant [data-term-marker]");
  await expect(markers).toHaveCount(3);
  for (const term of ["任博冰", "王宁", "林遥"]) {
    await markers.filter({ hasText: new RegExp("^" + term + "$") }).click();
    const dialog = page.getByRole("dialog", { name: "术语 " + term + " 的解释" });
    if (term === "任博冰") {
      await expect(dialog).toContainText("已搜索 · 含来源引用");
    } else {
      await expect(dialog).toContainText(`${term} 的本处解释。`);
      await expect(dialog).not.toContainText("已搜索 · 含来源引用");
    }
    await page.keyboard.press("Escape");
  }
  const original = await apiJson<ResearchNodeView>(page, "/v1/research-nodes/" + root);
  expect(original.messages).toHaveLength(2);
  expect(original.childNodes).toHaveLength(0);
  await markers.first().click();
  const dialog = page.getByRole("dialog", { name: "术语 任博冰 的解释" });
  await expect(dialog.getByRole("link", { name: /机构介绍/ })).toHaveAttribute("href", "https://example.com/people");
  await dialog.getByRole("button", { name: "生成子节点" }).click();
  await page.waitForURL(url => url.pathname.startsWith("/nodes/") && url.href !== parent);
  await page.reload();
  await expect(page.getByLabel("打开来源 1：机构介绍")).toHaveAttribute("href", "https://example.com/people");
  await page.goto(parent);
  await page.getByLabel("输入消息").fill("继续原问题");
  await page.getByRole("button", { name: "发送" }).click();
  await expect(page.locator(".direct-message--assistant").last()).toContainText("继续原问题");
  const final = await apiJson<ResearchNodeView>(page, "/v1/research-nodes/" + root);
  expect(final.messages.filter(m => m.role === "user").map(m => m.content)).toEqual(["创新工场任博冰、王宁和林遥参加会议", "继续原问题"]);
  expect(final.childNodes).toHaveLength(1);
});
