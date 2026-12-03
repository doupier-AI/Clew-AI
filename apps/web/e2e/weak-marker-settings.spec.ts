import { expect, test } from "@playwright/test";
import { pairAndOpen } from "./helpers";

test("弱标记：独立开关、弹窗解释默认模式、键盘操作、未保存保护、保存与刷新", async ({ page }, testInfo) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(String(error)));

  await page.setViewportSize({ width: 1280, height: 900 });
  await pairAndOpen(page, "/settings/weak-markers");

  const dialog = page.getByRole("dialog", { name: "设置" });
  const concept = dialog.getByRole("switch", { name: "概念", exact: true });
  const insight = dialog.getByRole("switch", { name: "启发", exact: true });
  const modeGroup = dialog.getByRole("radiogroup", { name: "弹窗解释默认模式" });
  const compactRadio = modeGroup.getByRole("radio", { name: "紧凑精讲" });
  const detailedRadio = modeGroup.getByRole("radio", { name: "完整详讲" });

  await expect(concept).toBeChecked();
  await expect(insight).not.toBeChecked();
  await expect(compactRadio).toHaveAttribute("aria-checked", "true");
  await expect(detailedRadio).toHaveAttribute("aria-checked", "false");

  // 键盘操作开关并切换弹窗解释默认模式
  await concept.focus();
  await page.keyboard.press("Space");
  await page.keyboard.press("Tab");
  await expect(insight).toBeFocused();
  await page.keyboard.press("Space");
  await detailedRadio.click();

  // 未保存时尝试切换分类，验证 SettingsModal onDirtyChange 保护生效
  await dialog.getByRole("button", { name: "个性化" }).click();
  const confirm = page.getByRole("alertdialog", { name: "放弃未保存的改动？" });
  await expect(confirm).toBeVisible();
  await confirm.getByRole("button", { name: "继续编辑" }).click();
  await expect(confirm).toBeHidden();

  const saving = page.waitForResponse((r) => r.url().endsWith("/settings/weak-markers") && r.request().method() === "PUT");
  await dialog.getByRole("button", { name: "保存弱标记设置" }).click();
  expect(await (await saving).json()).toEqual({ concept: false, insight: true, explanationMode: "detailed" });
  await expect(dialog.getByRole("status")).toHaveText("弱标记设置已保存。");

  await page.reload();
  const reloadedDialog = page.getByRole("dialog", { name: "设置" });
  await expect(reloadedDialog.getByRole("switch", { name: "概念", exact: true })).not.toBeChecked();
  await expect(reloadedDialog.getByRole("switch", { name: "启发", exact: true })).toBeChecked();
  await expect(
    reloadedDialog.getByRole("radiogroup", { name: "弹窗解释默认模式" }).getByRole("radio", { name: "完整详讲" }),
  ).toHaveAttribute("aria-checked", "true");

  for (const width of [320, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 1000 });
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await reloadedDialog.screenshot({ path: testInfo.outputPath(`weak-markers-${width}.png`) });
  }

  // 恢复默认设置
  await page.setViewportSize({ width: 1280, height: 900 });
  await reloadedDialog.getByRole("switch", { name: "概念", exact: true }).click();
  await reloadedDialog.getByRole("switch", { name: "启发", exact: true }).click();
  await reloadedDialog.getByRole("radiogroup", { name: "弹窗解释默认模式" }).getByRole("radio", { name: "紧凑精讲" }).click();
  await reloadedDialog.getByRole("button", { name: "保存弱标记设置" }).click();
  await expect(reloadedDialog.getByRole("status")).toHaveText("弱标记设置已保存。");
  expect(errors).toEqual([]);
});
