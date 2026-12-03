import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import type { ResearchNodeView } from "@clew/capture-contracts";
import {
  apiJson,
  apiPortForPage,
  dismissOnboardingIfNeeded,
  pairAndOpen,
  readDataDir,
  readResearchLaterTables,
  readResearchSelectionTables,
} from "./helpers";

const QUESTION = "没有模型时也要保存这句话";

interface TaskView {
  id: string;
  status: string;
  retryable: boolean;
  updatedAt: string;
  error?: { code: string; message: string };
}

interface SelectionView {
  id: string;
  text: string;
  status: string;
}

async function selectFirstBlockInSplitReader(page: Page): Promise<void> {
  const reader = page.getByTestId("attachment-split-reader");
  await reader.evaluate((root) => {
    const textElement = root.querySelector(".reading__block [data-block-text]");
    if (!textElement?.firstChild) throw new Error("未找到阅读块");
    const node = textElement.firstChild as Text;
    const range = document.createRange();
    range.setStart(node, 0);
    range.setEnd(node, node.data.length);
    const selection = window.getSelection();
    if (!selection) throw new Error("浏览器不支持 Selection");
    selection.removeAllRanges();
    selection.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
    textElement.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
  });
  await expect(page.getByRole("toolbar", { name: "选区操作" })).toBeVisible();
}

test("未配置模型：输入保留、显示失败原因与重试，重试不新增第二条 AI 占位", async ({ page }) => {
  test.setTimeout(45_000);
  await pairAndOpen(page, "/research/new");
  await dismissOnboardingIfNeeded(page);

  await page.getByLabel("输入消息").fill(QUESTION);
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await page.waitForURL(/\/nodes\/[^/]+$/, { timeout: 10_000 });
  const sessionId = page.url().split("/nodes/")[1]?.split(/[?#]/)[0] ?? "";

  await expect(page.locator(".direct-message--user").getByText(QUESTION, { exact: true })).toBeVisible();
  await expect(page.locator(".direct-message--assistant")).toHaveCount(1);

  await expect
    .poll(
      async () => {
        const view = await apiJson<{ tasks: TaskView[] }>(page, `/v1/research-sessions/${sessionId}`);
        return view.tasks[0]?.status;
      },
      { timeout: 15_000, intervals: [200, 500] },
    )
    .toBe("failed");

  const task = await apiJson<{ tasks: TaskView[] }>(page, `/v1/research-sessions/${sessionId}`).then(
    (view) => view.tasks[0]!,
  );
  expect(task.status).toBe("failed");
  expect(task.retryable).toBe(true);
  expect(["model_not_configured", "provider_error"]).toContain(task.error?.code);
  await expect(page.locator(".direct-message--assistant .direct-message__status[role=alert]")).toBeVisible();

  await page.getByRole("button", { name: "重新生成" }).click();
  await expect
    .poll(
      async () => {
        const latest = await apiJson<TaskView>(page, `/v1/research-tasks/${task.id}`);
        return latest.status === "failed" && latest.updatedAt !== task.updatedAt;
      },
      { timeout: 15_000, intervals: [200, 500, 1000] },
    )
    .toBe(true);

  await expect(page.locator(".direct-message--assistant")).toHaveCount(1);
  await expect(page.locator(".direct-message--user").getByText(QUESTION, { exact: true })).toBeVisible();
});

test("未配置模型：右侧分栏选区保存与引用不依赖模型，也不创建后台 AI 任务", async ({ page }) => {
  test.setTimeout(45_000);
  await pairAndOpen(page, "/research/new");
  await dismissOnboardingIfNeeded(page);

  const createResponse = await page.request.post("/v1/research-sessions", {
    headers: { "Idempotency-Key": crypto.randomUUID() },
    data: {},
  });
  const created = (await createResponse.json()) as { id: string };
  await page.goto(`/nodes/${created.id}`);
  await page.locator('.direct-composer input[type="file"]').setInputFiles({
    name: "无模型笔记.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("无模型也要保留选区原文", "utf8"),
  });
  await expect.poll(async () => (await apiJson<ResearchNodeView>(page, `/v1/research-nodes/${created.id}`)).attachments?.[0]?.status, { timeout: 15_000 }).toBe("ready");

  await page.getByRole("button", { name: "预览材料 无模型笔记.txt" }).click();
  const splitReader = page.getByTestId("attachment-split-reader");
  await expect(splitReader).toContainText("无模型也要保留选区原文");

  await selectFirstBlockInSplitReader(page);
  await page.getByRole("toolbar", { name: "选区操作" }).getByRole("button", { name: "引用", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "引用问题", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "关闭引用问题", exact: true }).click();
  await expect(page.getByRole("group", { name: "引用卡片", exact: true })).toContainText("1 条引用");

  const selections = await apiJson<SelectionView[]>(page, `/v1/research-sessions/${created.id}/selections`);
  expect(selections).toHaveLength(1);
  expect(selections[0]?.text).toBe("无模型也要保留选区原文");
  expect(selections[0]?.status).toBe("active");

  const dbPath = join(await readDataDir(apiPortForPage(page)), "clew.sqlite");
  const tables = readResearchSelectionTables(dbPath);
  const saved = tables.selections.filter((row) => row.sessionId === created.id);
  expect(saved).toHaveLength(1);
  expect(saved[0]?.idempotencyKey).toMatch(/^sel:/);
});

test("未配置模型：右侧分栏标记保存后可在标记页查看并返回原选区，不依赖 AI", async ({ page }) => {
  test.setTimeout(45_000);
  await pairAndOpen(page, "/research/new");
  await dismissOnboardingIfNeeded(page);

  const createResponse = await page.request.post("/v1/research-sessions", {
    headers: { "Idempotency-Key": crypto.randomUUID() },
    data: {},
  });
  const created = (await createResponse.json()) as { id: string };
  await page.goto(`/nodes/${created.id}`);
  await page.locator('.direct-composer input[type="file"]').setInputFiles({
    name: "无模型标记.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("无模型下也要保存这条标记笔记", "utf8"),
  });
  let snapshotId = "";
  await expect.poll(async () => {
    const view = await apiJson<ResearchNodeView>(page, `/v1/research-nodes/${created.id}`);
    snapshotId = view.attachments?.[0]?.contentSnapshotId ?? "";
    return view.attachments?.[0]?.status;
  }, { timeout: 15_000 }).toBe("ready");

  await page.getByRole("button", { name: "预览材料 无模型标记.txt" }).click();
  const splitReader = page.getByTestId("attachment-split-reader");
  await expect(splitReader).toContainText("无模型下也要保存这条标记笔记");

  await selectFirstBlockInSplitReader(page);
  await page.getByTestId("floating-capsule-mark").click();
  const input = page.getByTestId("mark-note-input");
  await expect(input).toBeVisible();
  await input.fill("无模型也要保存笔记");
  const noteSaved = page.waitForResponse((response) =>
    response.request().method() === "PUT"
    && /\/v1\/research-later-items\/[^/]+$/.test(new URL(response.url()).pathname)
    && response.ok());
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await noteSaved;

  const dbPath = join(await readDataDir(apiPortForPage(page)), "clew.sqlite");
  const items = readResearchLaterTables(dbPath).laterItems.filter((row) => row.sessionId === created.id);
  expect(items).toHaveLength(1);
  const record = JSON.parse(items[0]?.recordJson ?? "{}") as { note?: string };
  expect(record.note).toBe("无模型也要保存笔记");

  await page.goto("/marks");
  await expect(page.getByText("无模型下也要保存这条标记笔记")).toBeVisible();
  await expect(page.getByText("无模型也要保存笔记")).toBeVisible();
  await page.getByRole("button", { name: /无模型下也要保存这条标记笔记/ }).click();
  await expect(page).toHaveURL(new RegExp(`/nodes/${created.id}\\?previewSnapshot=${snapshotId}&sel=`));
  const mark = page.getByTestId("attachment-split-reader").locator("[data-selection-mark]");
  await expect(mark).toHaveText("无模型下也要保存这条标记笔记", { timeout: 10_000 });
  await expect(page.locator('[data-testid="floating-selection-capsule"]')).toHaveCount(0);
  await page.waitForTimeout(2_000);
  await expect(mark).toBeVisible();

  await page.reload();
  await expect(page.getByTestId("attachment-split-reader").locator("[data-selection-mark]")).toHaveText("无模型下也要保存这条标记笔记");
  await expect(page.locator('[data-testid="floating-selection-capsule"]')).toHaveCount(0);
});

const LONG_IMPORT_CONTENT = Array.from(
  { length: 12 },
  (_, index) => `第${index + 1}段开头句：这是无模型导入长文章节规则锚点的第${index + 1}段确定性正文，用于验证章节导航不依赖模型可用性。`.repeat(4),
).join("\n\n");

test("未配置模型：导入长文在右侧分栏获得规则锚点，章节导航可用且如实反映来源", async ({ page }) => {
  test.setTimeout(60_000);
  await pairAndOpen(page, "/research/new");
  await dismissOnboardingIfNeeded(page);

  const createResponse = await page.request.post("/v1/research-sessions", {
    headers: { "Idempotency-Key": crypto.randomUUID() },
    data: {},
  });
  const created = (await createResponse.json()) as { id: string };
  await page.goto(`/nodes/${created.id}`);
  await page.locator('.direct-composer input[type="file"]').setInputFiles({
    name: "无模型长文.txt",
    mimeType: "text/plain",
    buffer: Buffer.from(LONG_IMPORT_CONTENT, "utf8"),
  });
  await expect.poll(async () => (await apiJson<ResearchNodeView>(page, `/v1/research-nodes/${created.id}`)).attachments?.[0]?.status, { timeout: 15_000 }).toBe("ready");

  await page.getByRole("button", { name: "预览材料 无模型长文.txt" }).click();
  const splitReader = page.getByTestId("attachment-split-reader");
  await expect(splitReader.getByText(/第1段开头句/).first()).toBeVisible();

  await expect(splitReader.getByTestId("reading-chapter-entry")).toBeVisible();
  await splitReader.getByTestId("reading-chapter-entry").click();
  const nav = splitReader.getByTestId("reading-chapter-nav");
  await expect(nav).toHaveAttribute("data-chapter-source", "rule");
  await expect(nav.locator(".reading-chapter-nav__item").first()).toContainText("第1段开头句");

  await nav.locator(".reading-chapter-nav__item").last().click();
  await expect.poll(
    () => splitReader.locator(".split-reader__scroll").evaluate((el) => el.scrollTop),
    { timeout: 5_000 },
  ).toBeGreaterThan(0);
});
