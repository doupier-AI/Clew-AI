/**
 * 选区捕获、引用与来源返回端到端（对齐右侧 AttachmentSplitReader 架构）。
 * 覆盖：AI 回答选区 → 浮动胶囊出现 → 显式【引用】后落库 + 幂等键 + SQLite 核验；
 * 单字选区有效；键盘 Shift+方向键触发浮动胶囊且 Escape 不关闭；
 * 右侧 AttachmentSplitReader 快照选区、跨块选区与 `?previewSnapshot=&sel=` 持续高亮恢复。
 */
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import type { ResearchNodeView } from "@clew/capture-contracts";
import {
  apiJson,
  apiPortForPage,
  dismissOnboardingIfNeeded,
  pairAndOpen,
  readDataDir,
  readResearchSelectionTables,
} from "./helpers";

const QUESTION = "什么是本地优先研究？";

async function submitFirstQuestion(page: Page, question = QUESTION): Promise<string> {
  await page.getByLabel("输入消息", { exact: true }).fill(question);
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await page.waitForURL(/\/nodes\/[^/]+$/, { timeout: 10_000 });
  return page.url().split("/nodes/")[1]?.split(/[?#]/)[0] ?? "";
}

async function selectAssistantText(page: Page, target: string): Promise<void> {
  await page.waitForFunction((needle) => {
    const blocks = Array.from(document.querySelectorAll(".direct-message--assistant [data-block-text]"));
    return blocks.some((block) => (block.textContent ?? "").includes(needle));
  }, target, { timeout: 15_000 });
  await page.evaluate((needle) => {
    const blocks = Array.from(document.querySelectorAll(".direct-message--assistant [data-block-text]"));
    for (const block of blocks) {
      const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT, null);
      while (walker.nextNode()) {
        const node = walker.currentNode as Text;
        const offset = node.data.indexOf(needle);
        if (offset < 0) continue;
        const range = document.createRange();
        range.setStart(node, offset);
        range.setEnd(node, offset + needle.length);
        const selection = window.getSelection()!;
        selection.removeAllRanges();
        selection.addRange(range);
        document.dispatchEvent(new Event("selectionchange"));
        block.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
        return;
      }
    }
    throw new Error(`未找到回答文本：${needle}`);
  }, target);
}

/** 在右侧分栏第 index 个正文块的文本内选中 [from, from+length)。 */
async function selectReadingText(
  page: Page,
  index: number,
  from: number,
  length: number,
): Promise<void> {
  await page.getByTestId("attachment-split-reader").evaluate(
    (root, { index: blockIndex, from: start, length }) => {
      const blocks = root.querySelectorAll(".reading__block [data-block-text]");
      const block = blocks[blockIndex];
      if (!block?.firstChild) throw new Error(`未找到第 ${blockIndex + 1} 个阅读块`);
      const node = block.firstChild as Text;
      const range = document.createRange();
      range.setStart(node, start);
      range.setEnd(node, start + length);
      const selection = window.getSelection();
      if (!selection) throw new Error("浏览器不支持 Selection");
      selection.removeAllRanges();
      selection.addRange(range);
      document.dispatchEvent(new Event("selectionchange"));
      block.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    },
    { index, from, length },
  );
}

test.describe("选区捕获与浮动胶囊", () => {
  test("选中 AI 回答片段：浮动胶囊出现，显式引用后引用卡片进入输入框区域，选区记录落库", async ({ page }) => {
    const consoleIssues: string[] = [];
    const apiRequests: Array<{ method: string; url: string; headers: Record<string, string> }> = [];
    page.on("request", (request) => {
      if (request.url().includes("/v1/")) {
        apiRequests.push({ method: request.method(), url: request.url(), headers: request.headers() });
      }
    });
    await pairAndOpen(page, "/research/new");
    await dismissOnboardingIfNeeded(page);
    page.on("console", (message) => {
      if (message.type() === "error" || message.type() === "warning") consoleIssues.push(message.text());
    });
    page.on("pageerror", (error) => consoleIssues.push(error.message));

    const sessionId = await submitFirstQuestion(page);
    await expect(page.locator(".direct-message--assistant").last()).toContainText("回答完毕", { timeout: 15_000 });

    const selected = "本地优先会先把输入保存在本机";
    await selectAssistantText(page, selected);

    const floating = page.getByTestId("floating-selection-capsule");
    await expect(floating).toBeVisible();
    await expect(floating.getByTestId("floating-capsule-cite")).toHaveText("引用");

    await floating.getByTestId("floating-capsule-cite").click();
    await expect(page.getByRole("dialog", { name: "引用问题", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "关闭引用问题", exact: true }).click();
    await expect(page.getByRole("group", { name: "引用卡片", exact: true })).toContainText("1 条引用");

    const post = apiRequests.find(
      (request) =>
        request.method === "POST" && /\/v1\/research-sessions\/[^/]+\/selections$/.test(request.url),
    );
    expect(post, "应有 POST /v1/research-sessions/:sid/selections").toBeTruthy();
    expect(post?.headers["idempotency-key"]).toMatch(/^sel:/);

    const selections = await apiJson<Array<{ id: string; text: string; status: string }>>(
      page,
      `/v1/research-sessions/${sessionId}/selections`,
    );
    expect(selections).toHaveLength(1);
    expect(selections[0]?.text).toBe(selected);
    expect(selections[0]?.status).toBe("active");

    const dbPath = join(await readDataDir(apiPortForPage(page)), "clew.sqlite");
    const tables = readResearchSelectionTables(dbPath);
    expect(tables.selections.filter((row) => row.sessionId === sessionId)).toHaveLength(1);

    await page.getByRole("button", { name: "移除全部引用", exact: true }).click();
    await expect(page.getByRole("group", { name: "引用卡片", exact: true })).toHaveCount(0);

    const afterRemove = await apiJson<unknown[]>(page, `/v1/research-sessions/${sessionId}/selections`);
    expect(afterRemove).toHaveLength(1);

    expect(consoleIssues, consoleIssues.join(" | ")).toEqual([]);
  });

  test("单字选区也有效：浮动胶囊出现，引用后落库，无太短提示", async ({ page }) => {
    await pairAndOpen(page, "/research/new");
    await dismissOnboardingIfNeeded(page);
    const sessionId = await submitFirstQuestion(page);
    await expect(page.locator(".direct-message--assistant").last()).toContainText("回答完毕", { timeout: 15_000 });

    await selectAssistantText(page, "本");
    await expect(page.getByTestId("selection-quality-hint")).toHaveCount(0);
    await expect(page.getByTestId("floating-selection-capsule")).toBeVisible();

    await page.getByTestId("floating-capsule-cite").click();
    await expect(page.getByRole("dialog", { name: "引用问题", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "关闭引用问题", exact: true }).click();
    await expect(page.getByRole("group", { name: "引用卡片", exact: true })).toContainText("1 条引用");
    const selections = await apiJson<Array<{ text: string }>>(
      page,
      `/v1/research-sessions/${sessionId}/selections`,
    );
    expect(selections).toHaveLength(1);
    expect(selections[0]?.text).toBe("本");
  });

  test("键盘 Shift+方向键选择同样出现浮动胶囊；Escape 不关闭，选区坍缩才关闭", async ({ page }) => {
    await pairAndOpen(page, "/research/new");
    await dismissOnboardingIfNeeded(page);
    await submitFirstQuestion(page);
    await expect(page.locator(".direct-message--assistant").last()).toContainText("回答完毕", { timeout: 15_000 });

    await page.evaluate(() => {
      const block = document.querySelector(".direct-message--assistant [data-block-text]");
      if (!block) throw new Error("未找到 AI 回答块");
      const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT, null);
      let node: Text | null = null;
      while (walker.nextNode()) {
        const n = walker.currentNode as Text;
        if (n.data.length >= 12) {
          node = n;
          break;
        }
      }
      if (!node) throw new Error("未找到足够长度的回答文本节点");
      const range = document.createRange();
      range.setStart(node, 0);
      range.setEnd(node, 12);
      const selection = window.getSelection();
      if (!selection) throw new Error("浏览器不支持 Selection");
      selection.removeAllRanges();
      selection.addRange(range);
    });
    await page.evaluate(() => {
      document.dispatchEvent(new KeyboardEvent("keyup", {
        key: "ArrowRight",
        shiftKey: true,
        bubbles: true,
      }));
    });

    const floating = page.getByTestId("floating-selection-capsule");
    await expect(floating).toBeVisible();

    await page.keyboard.press("Escape");
    await expect(floating).toBeVisible();

    await page.evaluate(() => {
      window.getSelection()?.removeAllRanges();
      document.dispatchEvent(new Event("selectionchange"));
    });
    await expect(floating).toBeHidden();
  });

  test("右侧附件分栏选区：浮动胶囊引用后生成水滴编号钉，移除后清除", async ({ page }) => {
    const consoleIssues: string[] = [];
    await pairAndOpen(page, "/research/new");
    await dismissOnboardingIfNeeded(page);
    page.on("console", (message) => {
      if (message.type() === "error" || message.type() === "warning") consoleIssues.push(message.text());
    });
    page.on("pageerror", (error) => consoleIssues.push(error.message));

    const createResponse = await page.request.post("/v1/research-sessions", {
      headers: { "Idempotency-Key": crypto.randomUUID() },
      data: {},
    });
    const created = (await createResponse.json()) as { id: string };
    await page.goto(`/nodes/${created.id}`);

    const txt = ["第一行：本地优先研究", "", "第二段：导入后保留行号", "", "第三段：可以在同一画布阅读"].join("\n");
    await page.locator('.direct-composer input[type="file"]').setInputFiles({
      name: "选区笔记.txt",
      mimeType: "text/plain",
      buffer: Buffer.from(txt, "utf8"),
    });
    await expect.poll(async () => (await apiJson<ResearchNodeView>(page, `/v1/research-nodes/${created.id}`)).attachments?.[0]?.status, { timeout: 15_000 }).toBe("ready");

    await page.getByRole("button", { name: "预览材料 选区笔记.txt" }).click();
    const splitReader = page.getByTestId("attachment-split-reader");
    await expect(splitReader).toContainText("第一行：本地优先研究");

    const firstText = "第一行：本地优先研究";
    await selectReadingText(page, 0, firstText.indexOf("本地优先研究"), "本地优先研究".length);

    await expect(page.getByTestId("floating-selection-capsule")).toBeVisible();
    await page.getByTestId("floating-capsule-cite").click();
    await expect(page.getByRole("dialog", { name: "引用问题", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "关闭引用问题", exact: true }).click();
    await expect(page.getByRole("group", { name: "引用卡片", exact: true })).toContainText("1 条引用");
    await expect(splitReader.getByRole("button", { name: "编辑引用 1 的问题" })).toBeVisible();

    await page.getByRole("button", { name: "移除全部引用", exact: true }).click();
    await expect(page.getByRole("group", { name: "引用卡片", exact: true })).toHaveCount(0);

    const selections = await apiJson<unknown[]>(page, `/v1/research-sessions/${created.id}/selections`);
    expect(selections).toHaveLength(1);
    expect(consoleIssues, consoleIssues.join(" | ")).toEqual([]);
  });

  test("右侧附件分栏 ?previewSnapshot=&sel= 恢复：持续高亮呈现且不重开浮动胶囊", async ({ page }) => {
    await pairAndOpen(page, "/research/new");
    await dismissOnboardingIfNeeded(page);
    const createResponse = await page.request.post("/v1/research-sessions", {
      headers: { "Idempotency-Key": crypto.randomUUID() },
      data: {},
    });
    const created = (await createResponse.json()) as { id: string };
    await page.goto(`/nodes/${created.id}`);

    const txt = ["第一行：本地优先研究", "", "第二段：导入后保留行号", "", "第三段：可以在同一画布阅读"].join("\n");
    await page.locator('.direct-composer input[type="file"]').setInputFiles({
      name: "恢复笔记.txt",
      mimeType: "text/plain",
      buffer: Buffer.from(txt, "utf8"),
    });
    let snapshotId = "";
    await expect.poll(async () => {
      const view = await apiJson<ResearchNodeView>(page, `/v1/research-nodes/${created.id}`);
      snapshotId = view.attachments?.[0]?.contentSnapshotId ?? "";
      return view.attachments?.[0]?.status;
    }, { timeout: 15_000 }).toBe("ready");

    await page.getByRole("button", { name: "预览材料 恢复笔记.txt" }).click();
    const splitReader = page.getByTestId("attachment-split-reader");
    await expect(splitReader).toContainText("第一行：本地优先研究");

    const firstText = "第一行：本地优先研究";
    await selectReadingText(page, 0, firstText.indexOf("本地优先研究"), "本地优先研究".length);
    await page.getByTestId("floating-capsule-cite").click();
    await page.getByRole("button", { name: "关闭引用问题", exact: true }).click();
    await page.getByRole("button", { name: "移除全部引用", exact: true }).click();

    const selections = await apiJson<Array<{ id: string }>>(page, `/v1/research-sessions/${created.id}/selections`);
    expect(selections).toHaveLength(1);
    const selId = selections[0]!.id;

    await page.goto(`/nodes/${created.id}?previewSnapshot=${encodeURIComponent(snapshotId)}&sel=${encodeURIComponent(selId)}`);
    const mark = page.getByTestId("attachment-split-reader").locator("[data-selection-mark]");
    await expect(mark).toHaveText("本地优先研究", { timeout: 10_000 });
    await expect(page.getByTestId("floating-selection-capsule")).toHaveCount(0);
    await page.waitForTimeout(2_000);
    await expect(mark).toBeVisible();
  });
});
