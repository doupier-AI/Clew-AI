import { expect, test } from "@playwright/test";
import type { ResearchNodeView } from "@clew/capture-contracts";
import { apiJson, pairAndOpen, releaseE2eGate, trackBrowserIssues } from "./helpers";

test("stream increments preserve an open directory and keyboard reading position", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setViewportSize({ width: 768, height: 900 });
  await pairAndOpen(page, "/research/new");
  await page.getByLabel("输入消息").fill("E2E 导航流式长文");
  await page.getByRole("button", { name: "发送" }).click();
  await page.waitForURL(/\/nodes\//);
  const answer = page.locator(".direct-message--assistant");
  const firstHeading = answer.getByRole("heading", { name: "长文第1节" });
  await expect(firstHeading).toBeVisible();
  await firstHeading.evaluate((element) => element.setAttribute("data-original-dom", "true"));
  await page.getByRole("button", { name: "打开章节导航", exact: true }).click();
  const close = page.getByRole("button", { name: "关闭", exact: true });
  await expect(close).toBeFocused();
  const firstItem = page.getByRole("navigation", { name: "章节导航" }).getByRole("button", { name: "长文第1节" });
  await firstItem.focus();
  await releaseE2eGate(page, "navigation-first");
  await expect(answer.getByRole("heading", { name: "长文第2节" })).toBeAttached();
  await expect(firstItem).toBeFocused();
  await expect(firstHeading).toHaveAttribute("data-original-dom", "true");
  await page.getByRole("navigation", { name: "章节导航" }).getByRole("button", { name: "长文第2节" }).click();
  await expect(answer.getByRole("heading", { name: "长文第2节" })).toBeFocused();
  const scroller = page.locator(".direct-chat__messages");
  await expect.poll(() => scroller.evaluate((el) => el.scrollTop > 200)).toBe(true);
  const scrollEnded = scroller.evaluate((el) => new Promise<void>((resolve) => el.addEventListener("scrollend", () => resolve(), { once: true })));
  await page.keyboard.press("PageUp");
  await scrollEnded;
  await expect.poll(() => scroller.evaluate((el) => el.scrollTop < 200)).toBe(true);
  await releaseE2eGate(page, "navigation-second");
  await expect(page.getByRole("button", { name: "重新生成" })).toBeVisible();
  // Native PageUp may finish a few pixels later; it must remain near the old
  // reading position instead of following the new third section to the bottom.
  expect(await scroller.evaluate((el) => el.scrollTop)).toBeLessThan(200);
});

test("original chapter and turn rails coexist in formal root and child chats", async ({ page }, testInfo) => {
  const issues = trackBrowserIssues(page);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setViewportSize({ width: 1440, height: 900 });
  await pairAndOpen(page, "/research/new");
  await page.getByLabel("输入消息").fill("写一份长文");
  await page.getByRole("button", { name: "发送" }).click();
  await page.waitForURL(/\/nodes\//);
  const rootId = new URL(page.url()).pathname.split("/").at(-1)!;
  await expect(page.getByRole("button", { name: "重新生成" })).toBeVisible();
  const first = page.locator(".direct-message--assistant").first();
  const chapterNav = page.getByRole("navigation", { name: "章节导航" });
  const turnNav = page.getByRole("navigation", { name: "轮次导航" });
  await expect(turnNav).toHaveCount(0);
  await chapterNav.getByRole("button", { name: "长文第2节", exact: true }).click();
  await expect(first.getByRole("heading", { name: "长文第2节" })).toBeFocused();
  await page.getByLabel("输入消息").fill("再写一份长文");
  await page.getByRole("button", { name: "发送" }).click();
  await expect(page.getByRole("button", { name: "重新生成" })).toHaveCount(2);
  await expect(turnNav.getByRole("button")).toHaveCount(2);
  const view = await apiJson<ResearchNodeView>(page, "/v1/research-nodes/" + rootId);
  const outputs = view.messages.filter((message) => message.role === "assistant");
  for (const index of [0, 1, 0]) {
    await turnNav.getByRole("button").nth(index).click();
    await expect(page.locator('[data-message-id="' + view.messages[index * 2]!.id + '"]').first()).toBeFocused();
    await expect(chapterNav).toHaveAttribute("data-chapter-message-id", outputs[index]!.id);
    await chapterNav.getByRole("button", { name: "长文第3节", exact: true }).click();
    await expect(page.locator(".direct-message--assistant").nth(index).getByRole("heading", { name: "长文第3节" })).toBeFocused();
  }
  const ids = await page.locator('.direct-answer-body h2').evaluateAll((nodes) => nodes.map((node) => node.id));
  expect(new Set(ids).size).toBe(6);
  await page.reload();
  await turnNav.getByRole("button").first().click();
  await expect(chapterNav).toHaveAttribute("data-chapter-message-id", outputs[0]!.id);
  await chapterNav.getByRole("button", { name: "长文第1节", exact: true }).hover();
  await expect(chapterNav.getByRole("tooltip")).toContainText("确定性正文");
  await page.screenshot({ path: testInfo.outputPath("original-dual-1440.png"), fullPage: true });
  await chapterNav.getByRole("button", { name: "长文第1节", exact: true }).focus();
  await page.keyboard.press("Escape");
  await expect(chapterNav.getByRole("tooltip")).toHaveCount(0);
  await chapterNav.getByRole("button", { name: "查看 AI 目录", exact: true }).click();
  await expect(chapterNav).toHaveAttribute("data-chapter-source", "ai");
  await chapterNav.getByRole("button", { name: "查看原文结构目录", exact: true }).click();
  await expect(chapterNav).toHaveAttribute("data-chapter-source", "rule");
  for (const width of [1024, 768, 320]) {
    await page.setViewportSize({ width, height: 900 });
    if (width < 900) {
      const entry = page.getByRole("button", { name: "打开章节导航", exact: true });
      await entry.click();
      await expect(chapterNav.getByRole("button", { name: "关闭", exact: true })).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(entry).toBeFocused();
      await page.keyboard.press("Enter");
    }
    await chapterNav.getByRole("button", { name: "长文第2节", exact: true }).click();
    await expect(first.getByRole("heading", { name: "长文第2节" })).toBeFocused();
    await expect.poll(() => first.getByRole("heading", { name: "长文第2节" }).evaluate((el) => {
      const bounds = document.querySelector(".direct-chat__messages")!.getBoundingClientRect();
      return el.getBoundingClientRect().top >= bounds.top && el.getBoundingClientRect().top < bounds.bottom;
    })).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollHeight <= innerHeight)).toBe(true);
    const entry = page.getByRole("button", { name: "打开章节导航", exact: true });
    if (width < 900) expect(await entry.evaluate((el) => el.getBoundingClientRect().bottom <= document.querySelector(".direct-chat__composer-wrap")!.getBoundingClientRect().top)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath("original-dual-" + width + ".png"), fullPage: true });
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await first.getByRole("button", { name: "新节点", exact: true }).click();
  await page.waitForURL((url) => url.pathname !== "/nodes/" + rootId && /\/nodes\//.test(url.pathname));
  await page.getByLabel("输入消息").fill("子节点长文");
  await page.getByRole("button", { name: "发送" }).click();
  await expect(page.getByRole("button", { name: "重新生成" })).toBeVisible();
  await chapterNav.getByRole("button", { name: "长文第2节", exact: true }).click();
  await expect(page.getByRole("heading", { name: "长文第2节" })).toBeFocused();
  await page.getByRole("button", { name: "重新生成" }).click();
  await expect(page.getByRole("button", { name: "重新生成" })).toBeVisible();
  await chapterNav.getByRole("button", { name: "长文第3节", exact: true }).click();
  await expect(page.getByRole("heading", { name: "长文第3节" })).toBeFocused();
  expect(issues.issues).toEqual([]);
});
