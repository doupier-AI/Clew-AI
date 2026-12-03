import { expect, test } from "@playwright/test";
import { pairAndOpen, resetPersonalizationForE2e } from "./helpers";

test("个性化：轻量引导跳过、个人背景与两级领域认知树持久化、提交快照与恢复默认", async ({ page }, testInfo) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(String(error)));

  await pairAndOpen(page, "/research/new");
  await resetPersonalizationForE2e(page);
  await page.reload();
  const welcome = page.getByRole("dialog", { name: "让回答更适合你" });
  await expect(welcome).toBeVisible();
  await expect(welcome.getByRole("combobox")).toHaveCount(2);
  await expect(welcome.getByText("各领域的认知水平")).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath("onboarding.png"), fullPage: true });

  const skipResponse = page.waitForResponse(
    (response) => response.url().endsWith("/personalization/onboarding") && response.request().method() === "POST",
  );
  await welcome.getByRole("button", { name: "跳过" }).click();
  expect((await (await skipResponse).json()).onboardingCompleted).toBe(true);
  await page.reload();
  await expect(welcome).toHaveCount(0);

  // 打开路由驱动设置弹窗 → 个性化面板
  await page.getByRole("link", { name: "设置" }).click();
  const dialog = page.getByRole("dialog", { name: "设置" });
  await expect(dialog).toBeVisible();

  // 1. 学历/阶段
  const eduCombo = dialog.getByRole("combobox", { name: "学历/阶段" });
  await eduCombo.click();
  await expect(dialog.getByRole("listbox").getByRole("option")).toHaveCount(8);
  await dialog.getByRole("option", { name: "硕士" }).click();

  // 2. 专业/职业领域（多选 + 其它自定义）
  const domainGroup = dialog.getByRole("group", { name: "专业/职业领域" });
  await domainGroup.getByRole("button", { name: "人工智能" }).click();
  await domainGroup.getByRole("button", { name: "其它" }).click();
  await dialog.getByLabel("具体专业或行业领域（可选）").fill("医疗影像");

  // 3. 其它背景（200 字以内）
  await dialog.getByLabel("其它背景（可选）").fill("熟悉 Python 与深度学习基础");

  // 4. 两级领域认知水平树：设置大类 + 搜索细分 + 设置细分
  await dialog.getByRole("group", { name: "数学认知水平" }).getByRole("button", { name: "数学：基础" }).click();
  await dialog.getByRole("searchbox", { name: "搜索领域或细分方向" }).fill("线性代数");
  await dialog.getByRole("group", { name: "线性代数认知水平" }).getByRole("button", { name: "线性代数：专业" }).click();
  await dialog.getByRole("button", { name: "清空搜索" }).click();
  await expect(dialog.getByLabel("已设置的领域认知水平")).toContainText("已设置 2 项");

  // 5. 回答风格 & 详略程度
  await dialog.getByRole("radiogroup", { name: "回答风格" }).getByRole("radio", { name: "专业" }).click();
  await dialog.getByRole("radiogroup", { name: "详略程度" }).getByRole("radio", { name: "简洁" }).click();

  const saving = page.waitForResponse(
    (response) => response.url().endsWith("/settings/personalization") && response.request().method() === "PUT",
  );
  await dialog.getByRole("button", { name: "保存", exact: true }).click();
  const saved = await (await saving).json();
  expect(saved.preferences).toEqual({
    educationLevel: "硕士",
    domains: ["人工智能", "其它"],
    customDomain: "医疗影像",
    otherBackground: "熟悉 Python 与深度学习基础",
    domainLevels: {
      math: "basic",
      "math.linear_algebra": "advanced",
    },
    style: "professional",
    detail: "concise",
  });
  await expect(dialog.getByRole("status")).toHaveText("已保存，下一轮提问即生效。");

  // 刷新后持久化状态完整保留
  await page.reload();
  const reloadedDialog = page.getByRole("dialog", { name: "设置" });
  await expect(reloadedDialog.getByRole("combobox", { name: "学历/阶段" })).toContainText("硕士");
  await expect(reloadedDialog.getByLabel("具体专业或行业领域（可选）")).toHaveValue("医疗影像");
  await expect(reloadedDialog.getByLabel("其它背景（可选）")).toHaveValue("熟悉 Python 与深度学习基础");
  await expect(reloadedDialog.getByLabel("已设置的领域认知水平")).toContainText("已设置 2 项");

  // 多视口宽度无水平溢出
  for (const width of [320, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 1000 });
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await reloadedDialog.screenshot({ path: testInfo.outputPath(`personalization-${width}.png`) });
  }
  await page.setViewportSize({ width: 1280, height: 900 });

  // 提交研究消息，确认任务 executionIntent 快照与保存配置一致
  const session = await (
    await page.request.post("/v1/research-sessions", {
      data: { title: "个性化验证" },
      headers: { "Idempotency-Key": crypto.randomUUID() },
    })
  ).json();
  const turn = await (
    await page.request.post(`/v1/research-nodes/${session.id}/messages`, {
      data: { content: "解释分类方法", webSearchMode: "off" },
      headers: { "Idempotency-Key": crypto.randomUUID() },
    })
  ).json();
  expect(turn.task.executionIntent.personalization).toEqual(saved.preferences);
  await expect
    .poll(async () => (await (await page.request.get(`/v1/research-tasks/${turn.task.id}`)).json()).status)
    .toBe("completed");

  // 清空恢复默认
  await reloadedDialog.getByRole("combobox", { name: "学历/阶段" }).click();
  await reloadedDialog.getByRole("option", { name: "未设置" }).click();
  const reloadedDomains = reloadedDialog.getByRole("group", { name: "专业/职业领域" });
  await reloadedDomains.getByRole("button", { name: "人工智能" }).click();
  await reloadedDomains.getByRole("button", { name: "其它" }).click();
  await reloadedDialog.getByLabel("其它背景（可选）").fill("");
  await reloadedDialog.getByRole("button", { name: "清空全部" }).click();
  await reloadedDialog.getByRole("radiogroup", { name: "回答风格" }).getByRole("radio", { name: "默认" }).click();
  await reloadedDialog.getByRole("radiogroup", { name: "详略程度" }).getByRole("radio", { name: "默认" }).click();

  const resetSaving = page.waitForResponse(
    (response) => response.url().endsWith("/settings/personalization") && response.request().method() === "PUT",
  );
  await reloadedDialog.getByRole("button", { name: "保存", exact: true }).click();
  expect((await (await resetSaving).json()).preferences).toEqual({
    educationLevel: null,
    domains: [],
    customDomain: "",
    otherBackground: "",
    domainLevels: {},
    style: "default",
    detail: "default",
  });
  await expect(reloadedDialog.getByRole("status")).toHaveText("已保存，下一轮提问即生效。");

  await page.goto("/research/new");
  await expect(welcome).toHaveCount(0);
  expect(errors).toEqual([]);
});
