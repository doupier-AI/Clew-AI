/**
 * 旧产品表面只在 VITE_CLEW_LEGACY_SURFACE_PREVIEW=1 下验收。
 * 这里刻意只覆盖仍可恢复的代表路径；过往的端到端规格保留原样，供各 R 批次
 * 恢复对应业务时继续扩展，不把旧预期重新带回正式聊天表面。
 */
import { Buffer } from "node:buffer";
import { expect, test } from "@playwright/test";
import { installGlobalMapVisualFixture } from "./global-map-fixture";
import { citeAnswerText, pairAndOpen } from "./helpers";

const ROOT_QUESTION = "什么是本地优先研究？";
const SELECTED = "本地优先会先把输入保存在本机";

test("旧深度研究预览可从历史入口创建子节点", async ({ page }) => {
  await pairAndOpen(page, "/research/new");
  await page.getByLabel("你的问题").fill(ROOT_QUESTION);
  await page.getByRole("button", { name: "开始研究" }).click();
  await page.waitForURL(/\/nodes\/[^/]+$/);
  const sessionId = page.url().split("/nodes/")[1]?.split(/[?#]/)[0] ?? "";
  await expect(page.locator(".message--assistant .message__content").last()).toContainText("回答完毕");

  await citeAnswerText(page, SELECTED);
  await page.getByRole("button", { name: "深入研究这段" }).click();
  await page.waitForURL((url) => /^\/nodes\/[^/]+$/.test(url.pathname) && !url.pathname.endsWith(`/${sessionId}`));
  await expect(page.getByTestId("selection-source-bar")).toContainText(SELECTED);
  await expect(page.locator(".message--assistant .message__content").last()).toContainText("回答完毕");
});

test("旧阅读页预览保留导入和稳定阅读地址", async ({ page }) => {
  await pairAndOpen(page, "/research/new");
  const created = await page.request.post("/v1/research-sessions", {
    headers: { "Idempotency-Key": crypto.randomUUID() },
    data: {},
  });
  expect(created.status()).toBe(201);
  const { id: sessionId } = await created.json() as { id: string };
  await page.goto(`/nodes/${sessionId}`);
  await page.locator('input[type="file"]').setInputFiles({
    name: "预览资料.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("第一行：预览阅读\n\n第二段：保留历史阅读页", "utf8"),
  });
  await expect(page.getByRole("button", { name: "预览材料 预览资料.txt" })).toBeVisible();
  await page.getByRole("button", { name: "预览材料 预览资料.txt" }).click();
  const splitReader = page.getByTestId("attachment-split-reader");
  await expect(splitReader.getByRole("heading", { name: "预览资料.txt" })).toBeVisible();
  await expect(splitReader.getByText("第一行：预览阅读")).toBeVisible();
});

test("旧图谱预览仍可加载图谱画布", async ({ page }) => {
  await installGlobalMapVisualFixture(page);
  await pairAndOpen(page, "/map");
  await expect(page.getByTestId("global-map-canvas")).toHaveAttribute("data-entry-animation", "complete");
});

test("旧回收站预览仍可直达", async ({ page }) => {
  await pairAndOpen(page, "/trash");
  await expect(page.getByRole("heading", { name: "回收站", exact: true })).toBeVisible();
});
