import { expect, test, type Page } from "@playwright/test";
import { dismissOnboardingIfNeeded, pairAndOpen, trackBrowserIssues } from "./helpers";

const SOURCE = "Clew keeps imported material local and stable.";

async function selectSplitReaderText(page: Page, text: string): Promise<void> {
  const reader = page.getByTestId("attachment-split-reader");
  await reader.locator("[data-block-text]").filter({ hasText: text }).first().evaluate((element, target) => {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode as Text;
      const offset = node.data.indexOf(target);
      if (offset < 0) continue;
      const range = document.createRange();
      range.setStart(node, offset);
      range.setEnd(node, offset + target.length);
      const selection = window.getSelection();
      if (!selection) throw new Error("Selection is unavailable");
      selection.removeAllRanges();
      selection.addRange(range);
      document.dispatchEvent(new Event("selectionchange"));
      element.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
      return;
    }
    throw new Error(`Text not found: ${target}`);
  }, text);
  await expect(page.getByRole("toolbar", { name: "选区操作" })).toBeVisible();
}

test("R2 从开始页导入、右侧分栏预览、标记返回、引用追问与删除降级", async ({ page }) => {
  const issues = trackBrowserIssues(page);
  await pairAndOpen(page, "/research/new");
  await dismissOnboardingIfNeeded(page);

  await page.locator(".direct-composer input[type=file]").setInputFiles({
    name: "r2-material.txt",
    mimeType: "text/plain",
    buffer: Buffer.from(`${SOURCE}\n\nA second paragraph for continuous reading.`),
  });
  await page.waitForURL(/\/nodes\/[^/]+$/);
  const sessionId = new URL(page.url()).pathname.split("/").at(-1)!;
  await expect(page.getByLabel("输入消息")).toHaveValue("");

  let attachmentId = "";
  let snapshotId = "";
  await expect.poll(async () => {
    const response = await page.request.get(`/v1/research-sessions/${sessionId}`);
    const view = await response.json() as { attachments?: Array<{ id: string; status: string; contentSnapshotId?: string }> };
    attachmentId = view.attachments?.[0]?.id ?? "";
    snapshotId = view.attachments?.[0]?.contentSnapshotId ?? "";
    return view.attachments?.[0]?.status;
  }, { timeout: 15_000 }).toBe("ready");

  const fanDeck = page.getByTestId("material-fan-deck");
  await expect(fanDeck).toContainText("r2-material.txt");
  await page.getByLabel("输入消息").fill("What does the attached material say?");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect(page.locator(".direct-message--user").last()).toContainText("What does the attached material say?");
  await expect(page.locator(".direct-message--user").last()).toContainText("r2-material.txt");
  await expect(page.locator(".direct-message--assistant").last()).toContainText("回答完毕", { timeout: 15_000 });
  await expect(page.getByTestId("material-fan-deck")).toHaveCount(0);

  // Clicking the material link in message opens AttachmentSplitReader (no standalone reading page)
  const materialLink = page.getByRole("link", { name: "r2-material.txt" });
  await expect(materialLink).toHaveAttribute("href", `/nodes/${sessionId}?previewSnapshot=${snapshotId}`);
  await materialLink.click();
  const splitReader = page.getByTestId("attachment-split-reader");
  await expect(splitReader).toBeVisible();
  await expect(splitReader.getByRole("link", { name: "独立阅读页" })).toHaveCount(0);
  await expect(splitReader).toContainText(SOURCE);

  for (const width of [320, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 800 });
    await expect(splitReader).toBeVisible();
    const overflows = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1);
    expect(overflows, `${width}px must not overflow horizontally`).toBe(false);
  }
  await page.setViewportSize({ width: 1280, height: 800 });

  // Mark selection inside AttachmentSplitReader -> save note -> return from /marks -> split reader restores highlight
  await selectSplitReaderText(page, SOURCE);
  const markCreated = page.waitForResponse((response) => response.request().method() === "POST" && response.url().endsWith("/v1/research-later-items"));
  await page.getByRole("toolbar", { name: "选区操作" }).getByRole("button", { name: "标记", exact: true }).click();
  expect((await markCreated).status()).toBe(201);
  const noteSaved = page.waitForResponse((response) => response.request().method() === "PUT" && /\/v1\/research-later-items\//.test(response.url()));
  await page.getByTestId("mark-note-input").fill("verify stable source return");
  await page.getByRole("button", { name: "保存", exact: true }).click();
  expect((await noteSaved).status()).toBe(200);

  await page.goto("/marks");
  await expect(page.getByRole("heading", { name: "标记与笔记" })).toBeVisible();
  await expect(page.getByText("verify stable source return")).toBeVisible();
  await page.getByRole("button", { name: new RegExp(SOURCE) }).click();
  await expect(page).toHaveURL(new RegExp(`/nodes/${sessionId}\\?previewSnapshot=${snapshotId}&sel=`));
  await expect(page.getByTestId("attachment-split-reader").locator("mark[data-selection-mark]")).toHaveText(SOURCE);

  // Cite from AttachmentSplitReader -> floating pin renders -> send message with citation
  await selectSplitReaderText(page, SOURCE);
  await page.getByRole("toolbar", { name: "选区操作" }).getByRole("button", { name: "引用", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "引用问题", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "关闭引用问题", exact: true }).click();
  await expect(page.getByRole("group", { name: "引用卡片", exact: true })).toContainText("1 条引用");
  await page.getByLabel("输入消息").fill("Why does this matter?");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  const sentUserMessage = page.locator(".direct-message--user").last();
  await expect(sentUserMessage.locator("[data-citation-capsule]")).toContainText("1 条引用");
  await expect(sentUserMessage).toContainText("Why does this matter?");
  await sentUserMessage.locator("[data-citation-capsule]").hover();
  const sentDetailDialog = page.getByRole("dialog", { name: "引用详情" });
  await expect(sentDetailDialog).toBeVisible();
  await expect(sentDetailDialog).toContainText(SOURCE);
  await expect(sentDetailDialog).toContainText("Why does this matter?");
  await page.keyboard.press("Escape");
  await expect(page.locator(".direct-message--assistant").last()).toContainText("回答完毕", { timeout: 15_000 });

  // Delete attachment -> honest degradation in message & marks cleared
  const deletion = await page.request.delete(`/v1/research-sessions/${sessionId}/attachments/${attachmentId}`);
  expect(deletion.status()).toBe(204);
  expect(issues.issues, issues.issues.join("\n")).toEqual([]);

  await page.goto(`/nodes/${sessionId}`);
  await expect(page.getByText("材料：r2-material.txt（来源已删除或不可用）", { exact: true })).toBeVisible();
  const degradedCapsule = page.locator(".direct-message--user [data-citation-capsule]").last();
  await expect(degradedCapsule).toContainText("1 条引用");
  await degradedCapsule.hover();
  const degradedDialog = page.getByRole("dialog", { name: "引用详情" });
  await expect(degradedDialog).toBeVisible();
  await expect(degradedDialog).toContainText("来源已删除或不可用");
  await expect(degradedDialog).toContainText(SOURCE);
  expect(issues.issues.filter((issue) => !issue.includes("404 (Not Found)"))).toEqual([]);
  issues.issues.length = 0;

  await page.goto("/marks");
  await expect(page.getByText(/还没有标记/)).toBeVisible();
  expect(issues.issues, issues.issues.join("\n")).toEqual([]);
});
