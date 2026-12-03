import { expect, test } from "@playwright/test";
import { dismissOnboardingIfNeeded, pairAndOpen } from "./helpers";

const QUESTION = "断线时还能看到什么？";

test("生成中刷新：先显示已保存的部分内容，随后继续到完成", async ({ page }) => {
  await pairAndOpen(page, "/research/new");
  await dismissOnboardingIfNeeded(page);

  await page.getByLabel("输入消息").fill(QUESTION);
  await page.getByRole("button", { name: "发送" }).click();
  await page.waitForURL(/\/nodes\/[^/]+$/, { timeout: 10_000 });

  // 用户消息出现（已保存）后立即刷新，此时生成刚开始
  const userMessage = page.locator(".folder-card--active").getByRole("paragraph").filter({ hasText: QUESTION });
  await expect(userMessage).toBeVisible();
  await page.reload();

  // 刷新后重新拉取视图：用户消息仍在，AI 内容从已保存位置继续且不因 snapshot + delta 重放拼重
  const assistantContent = page.locator(".folder-card--active .direct-message--assistant .direct-message__body");
  await expect(userMessage).toBeVisible();
  await expect(assistantContent.first()).toContainText("你问的是", { timeout: 15_000 });
  expect((await assistantContent.allTextContents()).join("")).not.toContain("回答完毕");
  await expect(assistantContent.last()).toContainText("回答完毕", { timeout: 15_000 });
  const finalBody = (await assistantContent.allTextContents()).join("");
  expect(finalBody.split("你问的是").length).toBe(2);
  await expect(page.locator('.folder-card--active span.sr-only[aria-live="polite"]')).toHaveText("已完成", { timeout: 15_000 });
  await expect(page.locator(".folder-card--active .direct-message--assistant")).toHaveCount(1);
});

test("SSE 中断后回退任务查询轮询，内容完整恢复且不丢已显示内容", async ({ page }) => {
  test.setTimeout(60_000);
  await pairAndOpen(page, "/research/new");
  await dismissOnboardingIfNeeded(page);
  await page.route("**/v1/research-tasks/*/events**", (route) => route.abort());

  await page.getByLabel("输入消息").fill(QUESTION);
  await page.getByRole("button", { name: "发送" }).click();
  await page.waitForURL(/\/nodes\/[^/]+$/, { timeout: 10_000 });

  // 提交立即落库：用户消息与流式占位出现，事件流被切断
  await expect(page.locator(".folder-card--active").getByRole("paragraph").filter({ hasText: QUESTION })).toBeVisible();
  await expect(page.locator('.folder-card--active .direct-chat__messages[aria-busy="true"]')).toBeVisible();

  // 重试耗尽后回退轮询，终态确认后与服务端对齐，内容完整
  const assistantContent = page.locator(".folder-card--active .direct-message--assistant .direct-message__body");
  await expect(assistantContent.last()).toContainText("回答完毕", { timeout: 45_000 });
  await expect(page.locator('.folder-card--active span.sr-only[aria-live="polite"]')).toHaveText("已完成", { timeout: 15_000 });
  await expect(page.locator(".folder-card--active .direct-message--assistant")).toHaveCount(1);

  await page.unroute("**/v1/research-tasks/*/events**");
});
