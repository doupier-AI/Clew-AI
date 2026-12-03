import { expect, test, type Page } from "@playwright/test";
import type { ResearchNodeView, ResearchTurnAccepted } from "@clew/capture-contracts";
import { apiJson, dismissOnboardingIfNeeded, pairAndOpen, trackBrowserIssues } from "./helpers";

async function completeQuestion(page: Page, question: string) {
  await page.getByLabel("输入消息", { exact: true }).fill(question);
  const response = page.waitForResponse(response => response.request().method() === "POST" && /\/(messages|first-turn)$/.test(new URL(response.url()).pathname));
  await page.getByRole("button", { name: "发送", exact: true }).click();
  const accepted = await (await response).json() as ResearchTurnAccepted;
  await expect.poll(async () => (await apiJson<ResearchNodeView>(page, `/v1/research-nodes/${accepted.task.nodeId}`)).tasks.find(task => task.id === accepted.task.id)?.status).toBe("completed");
  return accepted;
}

async function selectText(page: Page, container: string, exact: string, occurrence = 0) {
  await page.locator(container).first().scrollIntoViewIfNeeded();
  await page.locator(container).first().evaluate((element, { exact, occurrence }) => {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    let seen = 0;
    while (walker.nextNode()) {
      const text = walker.currentNode.textContent ?? "";
      let offset = text.indexOf(exact);
      while (offset >= 0) {
        if (seen++ === occurrence) {
          const range = document.createRange(); range.setStart(walker.currentNode, offset); range.setEnd(walker.currentNode, offset + exact.length);
          const selection = window.getSelection()!; selection.removeAllRanges(); selection.addRange(range);
          document.dispatchEvent(new Event("selectionchange")); element.dispatchEvent(new MouseEvent("mouseup", { bubbles: true })); return;
        }
        offset = text.indexOf(exact, offset + exact.length);
      }
    }
    throw new Error(`Selection text unavailable: ${exact}`);
  }, { exact, occurrence });
  await page.getByRole("toolbar", { name: "选区操作" }).getByRole("button", { name: "引用", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "引用问题", exact: true })).toBeVisible();
}

async function closeQuote(page: Page, question = "") {
  if (question) await page.getByLabel("这段引用的问题", { exact: true }).fill(question);
  await page.getByRole("button", { name: "关闭引用问题", exact: true }).click();
}

test("collects two answers and two files in a child, restores drafts, sends one turn and retains cards after source deletion", async ({ page }, testInfo) => {
  test.setTimeout(90_000);
  const issues = trackBrowserIssues(page);
  const missingSelections: string[] = [];
  page.on("response", response => { if (response.status() === 404 && /\/selections\//.test(response.url())) missingSelections.push(response.url()); });
  await pairAndOpen(page, "/research/new");
  await dismissOnboardingIfNeeded(page);

  const root = await completeQuestion(page, "多引用父节点");
  const created = await page.request.post(`/v1/research-nodes/${root.session.id}/children`, {
    headers: { "Idempotency-Key": crypto.randomUUID() }, data: { source: { kind: "direct" } },
  });
  expect(created.ok()).toBe(true);
  const child = await created.json();
  await page.goto(`/nodes/${child.node.id}`);
  const first = await completeQuestion(page, "第一份回答条件");
  const nodeId = first.task.nodeId!;
  const second = await completeQuestion(page, "第二份回答条件");

  for (const [name, text] of [["实验甲.txt", "重复片段，未引用部分，重复片段。甲文件其余内容。"], ["实验乙.txt", "乙实验采用十个样本。乙文件其余内容。"]]) {
    await page.locator(".direct-composer input[type=file]").setInputFiles({ name: name!, mimeType: "text/plain", buffer: Buffer.from(text!) });
    await expect.poll(async () => (await apiJson<ResearchNodeView>(page, `/v1/research-nodes/${nodeId}`)).attachments?.find(item => item.fileName === name)?.status).toBe("ready");
  }
  const view = await apiJson<ResearchNodeView>(page, `/v1/research-nodes/${nodeId}`);

  await selectText(page, `[data-content-kind=message][data-message-id="${first.outputMessage.id}"]`, "本地优先会先把输入保存在本机");
  await closeQuote(page, "第一段的依据是什么？");
  await selectText(page, `[data-content-kind=message][data-message-id="${second.outputMessage.id}"]`, "后续内容按原顺序写进同一条消息");
  await closeQuote(page, "第二段的适用范围是什么？");
  await page.getByLabel("输入消息", { exact: true }).fill("请综合比较四段材料。");

  // Preview both files in AttachmentSplitReader and cite from each, then detach full-file attachments so only citations send
  await page.getByRole("button", { name: "预览材料 实验甲.txt" }).click();
  const splitReader = page.getByTestId("attachment-split-reader");
  await expect(splitReader).toContainText("甲文件其余内容");
  await selectText(page, '[data-testid="attachment-split-reader"] article[data-content-kind=snapshot]', "重复片段", 1);
  await closeQuote(page);
  await page.getByRole("button", { name: "移除材料 实验甲.txt", exact: true }).click();

  await page.getByRole("button", { name: "预览材料 实验乙.txt" }).click();
  await expect(splitReader).toContainText("乙文件其余内容");
  await selectText(page, '[data-testid="attachment-split-reader"] article[data-content-kind=snapshot]', "乙实验采用十个样本");
  await closeQuote(page, "样本量够吗？");
  await page.getByRole("button", { name: "移除材料 实验乙.txt", exact: true }).click();

  await page.reload();
  await expect(page.getByRole("group", { name: "引用卡片", exact: true })).toContainText("4 条引用");
  await page.screenshot({ path: testInfo.outputPath("reading-multi-citation.png"), fullPage: true });

  // Verify draft isolation on root node even when previewing the same snapshot via ?previewSnapshot=
  const rootSnapshot = view.attachments!.find(item => item.fileName === "实验乙.txt")!.contentSnapshotId!;
  await page.goto(`/nodes/${root.session.id}`);
  await expect(page.getByRole("group", { name: "引用卡片", exact: true })).toHaveCount(0);
  await expect(page.getByLabel("输入消息", { exact: true })).toHaveValue("");
  await page.getByLabel("输入消息", { exact: true }).fill("根节点自己的草稿");
  await page.goto(`/nodes/${root.session.id}?previewSnapshot=${encodeURIComponent(rootSnapshot)}`);
  await expect(page.getByTestId("attachment-split-reader")).toContainText("乙文件其余内容");
  await expect(page.getByLabel("输入消息", { exact: true })).toHaveValue("根节点自己的草稿");
  await expect(page.getByRole("group", { name: "引用卡片", exact: true })).toHaveCount(0);

  // Return to child node, submit all 4 citations in one turn
  await page.goto(`/nodes/${nodeId}`);
  await expect(page.getByLabel("输入消息", { exact: true })).toHaveValue("请综合比较四段材料。");
  await expect(page.getByRole("group", { name: "引用卡片", exact: true })).toContainText("4 条引用");
  const submitted = await completeQuestion(page, "请综合比较四段材料。");
  await expect(page).toHaveURL(new RegExp(`/nodes/${nodeId}$`));
  expect(submitted.inputMessage.citations).toHaveLength(4);
  expect(submitted.inputMessage.materialReferences).toBeUndefined();
  expect(submitted.inputMessage.citations?.map(card => card.text)).toEqual(["本地优先会先把输入保存在本机", "后续内容按原顺序写进同一条消息", "重复片段", "乙实验采用十个样本"]);
  expect(submitted.inputMessage.citations?.[2]?.anchor.startOffset).toBe(11);

  const sent = page.locator(`[data-message-id="${submitted.inputMessage.id}"]`);
  const sentCapsule = sent.locator("[data-citation-capsule]");
  await expect(sentCapsule).toContainText("4 条引用");
  await expect(sent).toContainText("请综合比较四段材料。");
  await expect(sent.getByRole("button", { name: "返回来源" })).toHaveCount(0);
  await expect(sent.getByText("查看完整片段")).toHaveCount(0);
  await expect(page.getByRole("group", { name: "引用卡片", exact: true })).toHaveCount(0);

  // n > 1: clicking the capsule itself opens/pins the detail window without jumping away
  await sentCapsule.click();
  const detailDialog = page.getByRole("dialog", { name: "引用详情" });
  await expect(detailDialog).toBeVisible();
  await expect(detailDialog.locator("[data-citation-item]")).toHaveCount(4);
  const scrollMetrics = await detailDialog.locator(".sent-citations__popover-scroll").evaluate((el) => ({
    overflowY: getComputedStyle(el).overflowY,
    scrollHeight: el.scrollHeight,
    clientHeight: el.clientHeight,
  }));
  expect(scrollMetrics.overflowY).toBe("auto");
  expect(scrollMetrics.scrollHeight).toBeGreaterThan(scrollMetrics.clientHeight);
  await expect(page.getByTestId("attachment-split-reader")).toHaveCount(0);

  const historyLengthBeforeMessageLocate = await page.evaluate(() => window.history.length);
  for (const index of [0, 1]) {
    await sentCapsule.hover();
    const popover = page.getByRole("dialog", { name: "引用详情" });
    await expect(popover).toBeVisible();
    await popover.locator(`[data-citation-item="${index}"]`).click();
    await expect(page.locator(`[data-message-id="${index === 0 ? first.outputMessage.id : second.outputMessage.id}"] [data-selection-mark]`)).toHaveText(submitted.inputMessage.citations![index]!.text);
    await expect(page).toHaveURL(new RegExp(`/nodes/${nodeId}$`));
  }
  expect(await page.evaluate(() => window.history.length)).toBe(historyLengthBeforeMessageLocate);
  await sentCapsule.hover();
  const snapshotPopover = page.getByRole("dialog", { name: "引用详情" });
  await expect(snapshotPopover).toBeVisible();
  await snapshotPopover.locator('[data-citation-item="2"]').click();
  await expect(page.getByTestId("attachment-split-reader")).toBeVisible();
  await expect(page.getByTestId("attachment-split-reader").locator("[data-selection-mark]")).toHaveText("重复片段");
  await page.getByTestId("attachment-split-reader").getByRole("button", { name: "关闭附件预览" }).click();
  expect(issues.issues).toEqual([]);

  const attachment = view.attachments!.find(item => item.fileName === "实验甲.txt")!;
  const deleted = await page.request.delete(`/v1/research-sessions/${root.session.id}/attachments/${attachment.id}`);
  expect(deleted.status()).toBe(204);
  await page.reload();
  await sent.scrollIntoViewIfNeeded();
  await sentCapsule.hover();
  const reloadedPopover = page.getByRole("dialog", { name: "引用详情" });
  await expect(reloadedPopover).toBeVisible();
  await expect(reloadedPopover.locator('[data-citation-item="2"]')).toContainText("来源已删除或不可用");
  await expect(reloadedPopover.locator('[data-citation-item="2"]')).toContainText("重复片段");
  await page.screenshot({ path: testInfo.outputPath("sent-multi-citation.png"), fullPage: true });
  const rootView = await apiJson<ResearchNodeView>(page, `/v1/research-nodes/${root.session.id}`);
  expect(rootView.messages.some(message => message.id === submitted.inputMessage.id)).toBe(false);
  expect(missingSelections.every(url => url.endsWith(submitted.inputMessage.citations![2]!.selectionId))).toBe(true);
  expect(issues.issues.filter(issue => issue !== "Failed to load resource: the server responded with a status of 404 (Not Found)")).toEqual([]);
});

test("keeps failed cards and questions, blocks empty requests, and preserves the full draft when a source changes", async ({ page }) => {
  await pairAndOpen(page, "/research/new");
  await dismissOnboardingIfNeeded(page);
  const first = await completeQuestion(page, "需要引用的完整回答");
  const nodeId = first.task.nodeId!;
  await page.locator(".direct-composer input[type=file]").setInputFiles({
    name: "会失效的材料.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("用于验证来源变化后保留引用草稿的片段。"),
  });
  let attachmentId = "";
  await expect.poll(async () => {
    const view = await apiJson<ResearchNodeView>(page, `/v1/research-nodes/${nodeId}`);
    attachmentId = view.attachments?.find((item) => item.fileName === "会失效的材料.txt")?.id ?? "";
    return view.attachments?.find((item) => item.fileName === "会失效的材料.txt")?.status;
  }, { timeout: 15_000 }).toBe("ready");
  await page.getByRole("button", { name: "预览材料 会失效的材料.txt" }).click();
  await expect(page.getByTestId("attachment-split-reader")).toContainText("用于验证来源变化后保留引用草稿的片段");

  let fail = true;
  await page.route("**/selections", async route => {
    if (route.request().method() === "POST" && fail) { fail = false; await route.abort("failed"); }
    else await route.continue();
  });
  await selectText(page, '[data-testid="attachment-split-reader"] article[data-content-kind=snapshot]', "用于验证来源变化后保留引用草稿的片段");
  await closeQuote(page, "针对片段的问题");
  await page.getByRole("button", { name: "移除材料 会失效的材料.txt", exact: true }).click();
  await page.getByRole("button", { name: "查看 1 条引用" }).click();
  await expect(page.getByRole("button", { name: "重试保存", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "发送", exact: true })).toBeDisabled();
  await page.getByRole("button", { name: "重试保存", exact: true }).click();
  await expect(page.getByRole("button", { name: "发送", exact: true })).toBeEnabled();

  const deleted = await page.request.delete(`/v1/research-sessions/${first.session.id}/attachments/${attachmentId}`);
  expect(deleted.status()).toBe(204);
  const response = page.waitForResponse(response => response.request().method() === "POST" && response.url().endsWith(`/research-nodes/${nodeId}/messages`));
  await page.getByRole("button", { name: "发送", exact: true }).click();
  expect((await response).status()).toBe(409);
  await expect(page.getByRole("alert")).toContainText("第 1 张引用卡片");
  await page.reload();
  await expect(page.getByRole("group", { name: "引用卡片", exact: true })).toContainText("1 条引用");
});

test("split reader and chat share an unconfirmed submission and clear only the accepted draft", async ({ page }) => {
  await pairAndOpen(page, "/research/new");
  await dismissOnboardingIfNeeded(page);
  const source = await completeQuestion(page, "跨页面发送状态");
  const nodeId = source.task.nodeId!;
  await page.locator(".direct-composer input[type=file]").setInputFiles({ name: "状态.txt", mimeType: "text/plain", buffer: Buffer.from("用于跨页查看的材料") });
  const view = async () => apiJson<ResearchNodeView>(page, `/v1/research-nodes/${nodeId}`);
  await expect.poll(async () => (await view()).attachments?.[0]?.status).toBe("ready");
  const snapshotId = (await view()).attachments![0]!.contentSnapshotId!;
  await page.getByRole("button", { name: "移除材料 状态.txt", exact: true }).click();
  await selectText(page, `[data-content-kind=message][data-message-id="${source.outputMessage.id}"]`, "本地优先会先把输入保存在本机");
  await closeQuote(page, "这段话如何理解？");
  await page.getByLabel("输入消息", { exact: true }).fill("等待确认的问题");

  await page.goto(`/nodes/${nodeId}?previewSnapshot=${encodeURIComponent(snapshotId)}`);
  await expect(page.getByTestId("attachment-split-reader")).toContainText("用于跨页查看的材料");
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let posted!: () => void;
  const posting = new Promise<void>(resolve => { posted = resolve; });
  await page.route(`**/research-nodes/${nodeId}/messages`, async route => { posted(); await gate; await route.continue(); });
  try {
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await posting;
    await page.getByTestId("attachment-split-reader").getByRole("button", { name: "关闭附件预览" }).click();
    await expect(page.getByRole("button", { name: "发送", exact: true })).toBeDisabled();
    await expect(page.getByLabel("输入消息", { exact: true })).toHaveValue("等待确认的问题");
    release();
    await expect.poll(async () => (await view()).messages.filter(message => message.mainQuestion === "等待确认的问题").length).toBe(1);
    await expect(page.getByLabel("输入消息", { exact: true })).toHaveValue("");
    await expect(page.getByRole("group", { name: "引用卡片", exact: true })).toHaveCount(0);
    const singleCapsule = page.locator("[data-citation-capsule]");
    await expect(singleCapsule).toHaveCount(1);
    await expect(singleCapsule).toContainText("1 条引用");
    // n === 1: hovering opens the detail window and clicking the detail window returns to source in-place without growing history
    const historyLengthBeforeSingleLocate = await page.evaluate(() => window.history.length);
    await singleCapsule.hover();
    const singleDialog = page.getByRole("dialog", { name: "引用详情" });
    await expect(singleDialog).toBeVisible();
    await expect(singleDialog).toContainText("本地优先会先把输入保存在本机");
    await expect(singleDialog).toContainText("这段话如何理解？");
    await singleDialog.locator(".sent-citations__popover-scroll").click();
    await expect(page.locator(`[data-message-id="${source.outputMessage.id}"] [data-selection-mark]`)).toHaveText("本地优先会先把输入保存在本机");
    await expect(page).toHaveURL(new RegExp(`/nodes/${nodeId}$`));
    expect(await page.evaluate(() => window.history.length)).toBe(historyLengthBeforeSingleLocate);
  } finally { release(); }
});
