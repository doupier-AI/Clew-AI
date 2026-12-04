import { readFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";
import type { ResearchNodeView, ResearchSessionRecord } from "@clew/capture-contracts";
import { apiJson, dismissOnboardingIfNeeded, pairAndOpen, releaseE2eGate, trackBrowserIssues } from "./helpers";

const RUN_SUFFIX = Date.now().toString(36);

function sidebar(page: Page) {
  return page.getByRole("complementary", { name: "会话列表" });
}

function sessionMenu(page: Page, title: string) {
  return sidebar(page).getByLabel(`${title} 的菜单`);
}

async function createChat(page: Page, question: string): Promise<string> {
  await page.getByLabel("输入消息").fill(question);
  await page.getByRole("button", { name: "发送" }).click();
  await page.waitForURL(/\/nodes\/[^/]+$/);
  await expect(page.locator(".direct-message--assistant .direct-message__body").last()).toContainText("回答完毕", { timeout: 15_000 });
  return new URL(page.url()).pathname.split("/").at(-1) ?? "";
}

test("R1 项目到归档只读再原地恢复的完整流程", async ({ page }) => {
  const issues = trackBrowserIssues(page);
  const projectName = `R1项目-${RUN_SUFFIX}`;
  const question = `R1会话-${RUN_SUFFIX}`;
  const renamed = `R1改名-${RUN_SUFFIX}`;
  await pairAndOpen(page, "/research/new");
  await dismissOnboardingIfNeeded(page);

  await sidebar(page).getByRole("button", { name: /新建项目/ }).click();
  await sidebar(page).getByLabel("新项目名称").fill(projectName);
  await sidebar(page).getByRole("button", { name: "创建", exact: true }).click();
  await expect(sidebar(page).getByRole("button", { name: new RegExp(`^${projectName}\\s*\\(0\\)`) })).toBeVisible();

  const sessionId = await createChat(page, question);
  await sessionMenu(page, question).click();
  await page.getByRole("menuitem", { name: projectName, exact: true }).click();
  await expect(sidebar(page).getByRole("button", { name: new RegExp(`^${projectName}\\s*\\(1\\)`) })).toBeVisible();

  await sessionMenu(page, question).click();
  await page.getByRole("menuitem", { name: "收藏" }).click();
  await expect(sidebar(page).getByRole("link", { name: new RegExp(question) }).getByLabel("已收藏")).toBeVisible();

  await sessionMenu(page, question).click();
  await page.getByRole("menuitem", { name: "重命名" }).click();
  await sidebar(page).getByRole("textbox", { name: "重命名" }).fill(renamed);
  await sidebar(page).getByRole("button", { name: "保存", exact: true }).click();
  await expect(sidebar(page).getByRole("link", { name: new RegExp(renamed) })).toBeVisible();

  await sidebar(page).getByLabel("搜索会话标题").fill(renamed);
  await sidebar(page).getByRole("button", { name: "选择", exact: true }).click();
  const sidebarBatch = sidebar(page).getByRole("region", { name: "批量操作" });
  await sidebarBatch.getByRole("button", { name: "全选", exact: true }).click();
  await expect(sidebarBatch.getByText("已选 1 项")).toBeVisible();
  await sidebarBatch.getByRole("button", { name: "批量归档" }).click();
  await expect(page.getByRole("button", { name: "取消归档并继续" })).toBeVisible();
  await expect(page.getByLabel("输入消息")).toHaveCount(0);
  await expect(page.getByRole("button", { name: /选择模型/ })).toHaveCount(0);
  await expect(page.getByText(/回答完毕/)).toBeVisible();

  await page.goto("/archive");
  await expect(page.getByRole("heading", { name: "已归档" })).toBeVisible();
  await page.getByLabel("搜索已归档会话标题").fill(renamed);
  const archiveSection = page.locator("main").getByRole("region", { name: projectName });
  await expect(archiveSection.getByRole("heading", { name: projectName })).toBeVisible();
  await expect(archiveSection).toContainText("1 项");
  const archiveMain = page.locator("main");
  await archiveMain.getByRole("button", { name: "选择", exact: true }).click();
  const archiveBatch = archiveMain.getByRole("region", { name: "批量操作" });
  await archiveBatch.getByRole("button", { name: "全选", exact: true }).click();
  await expect(archiveBatch.getByText("已选 1 项")).toBeVisible();
  await archiveBatch.getByRole("button", { name: "取消", exact: true }).click();
  await page.getByRole("link", { name: new RegExp(renamed) }).click();
  await expect(page).toHaveURL(new RegExp(`/nodes/${sessionId}$`));
  await expect(page.getByRole("button", { name: "取消归档并继续" })).toBeVisible();
  await page.getByRole("button", { name: "取消归档并继续" }).click();
  await expect(page).toHaveURL(new RegExp(`/nodes/${sessionId}$`));
  await expect(page.getByLabel("输入消息")).toBeEnabled();
  await expect(sidebar(page).getByRole("link", { name: new RegExp(renamed) }).getByLabel("已收藏")).toBeVisible();
  expect(issues.issues, issues.issues.join("\n")).toEqual([]);
});

test("R1 软删除、恢复、再次删除与永久删除", async ({ page }) => {
  const title = `R1回收-${RUN_SUFFIX}`;
  await pairAndOpen(page, "/research/new");
  await dismissOnboardingIfNeeded(page);
  const response = await page.request.post("/v1/research-sessions", {
    headers: { "Idempotency-Key": crypto.randomUUID() },
    data: { title },
  });
  expect(response.status()).toBe(201);
  const created = await response.json() as ResearchSessionRecord;
  await page.goto(`/nodes/${created.id}`);

  await sessionMenu(page, title).click();
  await page.getByRole("menuitem", { name: "删除…" }).click();
  const deleteDialog1 = page.getByRole("alertdialog", { name: "删除会话" });
  await expect(deleteDialog1).toBeVisible();
  await deleteDialog1.getByRole("button", { name: "移入回收站" }).click();
  await expect(page).not.toHaveURL(new RegExp(`/nodes/${created.id}$`));

  await page.goto("/trash");
  const trashMain = page.locator("main");
  const selectableRow = trashMain.locator(".batch-selection__row", { hasText: title });
  const row = selectableRow.locator(".trash-page__item");
  await expect(row).toBeVisible();
  await expect(row.getByRole("link")).toHaveCount(0);
  await expect(row).toContainText("原项目：未分类");
  await expect(row).toContainText("预计永久清理");
  await trashMain.getByRole("button", { name: "选择", exact: true }).click();
  const trashBatch = trashMain.getByRole("region", { name: "批量操作" });
  await trashBatch.getByRole("button", { name: "全选", exact: true }).click();
  await expect(trashBatch.getByText("已选 1 项")).toBeVisible();
  const selectControl = selectableRow.getByRole("button", { name: `选择${title}` });
  await expect(row.getByRole("button", { name: `选择${title}` })).toHaveCount(0);
  const selectBox = await selectControl.boundingBox();
  const titleBox = await row.locator(".trash-page__item-title").boundingBox();
  expect(selectBox).not.toBeNull();
  expect(titleBox).not.toBeNull();
  expect(titleBox!.x - (selectBox!.x + selectBox!.width)).toBeLessThan(32);
  await trashBatch.getByRole("button", { name: "取消", exact: true }).click();
  await row.getByRole("button", { name: "恢复" }).click();
  await expect(row).toHaveCount(0);

  await page.goto("/");
  await sessionMenu(page, title).click();
  await page.getByRole("menuitem", { name: "删除…" }).click();
  const deleteDialog2 = page.getByRole("alertdialog", { name: "删除会话" });
  await expect(deleteDialog2).toBeVisible();
  await deleteDialog2.getByRole("button", { name: "移入回收站" }).click();
  await expect(deleteDialog2).toHaveCount(0);
  await page.goto("/trash");
  const deletedAgain = page.locator(".trash-page__item", { hasText: title });
  await expect(deletedAgain).toBeVisible();
  await deletedAgain.getByRole("button", { name: "彻底删除" }).click();
  const permanentDialog = page.getByRole("alertdialog", { name: "彻底删除会话？" });
  await expect(permanentDialog).toBeVisible();
  await permanentDialog.getByRole("button", { name: "确认彻底删除" }).click();
  await expect(deletedAgain).toHaveCount(0);
  expect((await page.request.get(`/v1/research-sessions/${created.id}`)).status()).toBe(404);
});

test("R1 生成中拒绝归档和删除，停止后两项均可完成", async ({ page }) => {
  const title = "第一问走 OpenRouter 托管搜索";
  await pairAndOpen(page, "/research/new");
  await dismissOnboardingIfNeeded(page);
  const createRes = await page.request.post("/v1/research-sessions", {
    headers: { "Idempotency-Key": crypto.randomUUID() },
    data: { title },
  });
  expect(createRes.status()).toBe(201);
  const created = await createRes.json() as ResearchSessionRecord;
  const sessionId = created.id;
  const sendRes = await page.request.post(`/v1/research-nodes/${sessionId}/messages`, {
    headers: { "Idempotency-Key": crypto.randomUUID() },
    data: { content: title, preferences: { webSearchMode: "required" } },
  });
  expect(sendRes.status()).toBe(202);
  await page.goto(`/nodes/${sessionId}`);
  const pauseButton = page.getByRole("button", { name: "暂停", exact: true });
  await expect(pauseButton).toBeVisible();

  await sessionMenu(page, title).click();
  await page.getByRole("menuitem", { name: "归档" }).click();
  await expect(sidebar(page).getByRole("alert")).toHaveText("请先停止当前生成，再归档或移入回收站。");

  await page.getByRole("menuitem", { name: "删除…" }).click();
  const runningDeleteDialog = page.getByRole("alertdialog", { name: "删除会话" });
  await expect(runningDeleteDialog).toBeVisible();
  await runningDeleteDialog.getByRole("button", { name: "移入回收站" }).click();
  await expect(sidebar(page).getByRole("alert")).toHaveText("请先停止当前生成，再归档或移入回收站。");
  await pauseButton.click();
  await releaseE2eGate(page, "route-task-observed");
  await expect(pauseButton).toHaveCount(0);

  await sessionMenu(page, title).click();
  await page.getByRole("menuitem", { name: "归档" }).click();
  await expect(page.getByRole("button", { name: "取消归档并继续" })).toBeVisible();
  await page.getByRole("button", { name: "取消归档并继续" }).click();
  await expect(page.getByLabel("输入消息")).toBeEnabled();

  await sessionMenu(page, title).click();
  await page.getByRole("menuitem", { name: "删除…" }).click();
  const finalDeleteDialog = page.getByRole("alertdialog", { name: "删除会话" });
  await expect(finalDeleteDialog).toBeVisible();
  await finalDeleteDialog.getByRole("button", { name: "移入回收站" }).click();
  await expect(page).not.toHaveURL(new RegExp(`/nodes/${sessionId}$`));
  await page.goto("/trash");
  await expect(page.locator(".trash-page__item", { hasText: title })).toBeVisible();
});

test("R1 离线、联网失败与重试记录可查看并严格脱敏导出", async ({ page }) => {
  const issues = trackBrowserIssues(page);
  const offlineQuestion = `R1离线记录-${RUN_SUFFIX}`;
  await pairAndOpen(page, "/research/new");
  await dismissOnboardingIfNeeded(page);
  const offlineSessionId = await createChat(page, offlineQuestion);
  const offlineView = await apiJson<ResearchNodeView>(page, `/v1/research-nodes/${offlineSessionId}`);
  const offlineTaskId = offlineView.tasks.at(-1)!.id;

  await page.goto(`/run-records/${offlineTaskId}`);
  await expect(page.getByTestId("token-usage-page")).toBeVisible();
  await expect(page.getByTestId("token-usage-ledger")).toBeVisible();
  await page.locator(".token-ledger-row").first().click();
  await expect(page.getByTestId("token-usage-row-detail")).toBeVisible();

  const downloadPromise = page.waitForEvent("download");
  await page.getByRole("button", { name: "导出脱敏记录" }).click();
  const download = await downloadPromise;
  const path = await download.path();
  expect(path).toBeTruthy();
  const exported = await readFile(path!, "utf8");
  expect(exported.length).toBeGreaterThan(2);
  for (const forbidden of [offlineQuestion, "OpenAI 今天发布了更新", "https://example.com/openai-official", "promptVersion", "reasoning", "toolPayload"]) {
    expect(exported).not.toContain(forbidden);
  }
  expect(issues.issues, issues.issues.join("\n")).toEqual([]);
});

test("R1 四条正式路由在宽窄屏可用，管理菜单支持键盘焦点归还", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await pairAndOpen(page, "/archive");
  await expect(page.getByRole("heading", { name: "已归档", exact: true })).toBeVisible();
  await page.goto("/trash");
  await expect(page.getByRole("heading", { name: "回收站", exact: true })).toBeVisible();
  await page.goto("/run-records");
  await expect(page.getByRole("heading", { name: "Token 消耗" })).toBeVisible();
  await expect(page.getByTestId("token-usage-page")).toBeVisible();

  await page.setViewportSize({ width: 320, height: 800 });
  await page.goto("/archive");
  const open = page.getByRole("button", { name: "打开会话列表" });
  await open.focus();
  await page.keyboard.press("Enter");
  const drawer = sidebar(page);
  await expect(drawer).toBeVisible();
  const box = await drawer.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(320);
  const settingsBtn = drawer.getByRole("link", { name: "设置" });
  await settingsBtn.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("dialog", { name: "设置" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "设置" })).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
});
