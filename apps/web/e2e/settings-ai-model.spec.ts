import { expect, test } from "@playwright/test";
import { dismissOnboardingIfNeeded, pairAndOpen } from "./helpers";

test("多供应商联网设置：选择、凭证状态、连接反馈与窄屏布局", async ({ page }, testInfo) => {
  await pairAndOpen(page, "/settings/web-search");
  const section = page.getByRole("region", { name: "联网搜索设置" });
  const select = section.getByRole("combobox", { name: "搜索服务" });

  for (const [id, label] of [["bocha", "博查"], ["brave", "Brave Search"], ["exa", "Exa"]]) {
    const credential = section.getByRole("region", { name: `${label} 联网凭证` });
    await credential.getByLabel(`${label} API Key`).fill(`e2e-only-${id}`);
    const saved = page.waitForResponse(
      (response) => response.url().endsWith(`/v1/external-services/${id}/credential`) && response.request().method() === "PUT",
    );
    await credential.getByRole("button", { name: "保存 Key" }).click();
    expect(await (await saved).json()).toEqual({ service: id, configured: true });
    await expect(credential.getByLabel(`${label} API Key`)).toHaveValue("");
    await expect(credential).toContainText("已配置");
    await credential.getByRole("button", { name: "测试连接" }).click();
    await expect(credential.getByText(/连接成功/)).toBeVisible();
  }

  const selected = page.waitForResponse(
    (response) => response.url().endsWith("/v1/web-search/settings") && response.request().method() === "PUT",
  );
  await select.click();
  await section.getByRole("option", { name: "博查" }).click();
  expect((await (await selected).json()).selection).toBe("bocha");
  await page.reload();
  await expect(section.getByRole("combobox", { name: "搜索服务" })).toContainText("博查");

  for (const width of [320, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 1000 });
    await section.scrollIntoViewIfNeeded();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await section.screenshot({ path: testInfo.outputPath(`web-search-${width}.png`) });
  }

  await page.request.put("/v1/web-search/settings", { data: { selection: "auto" } });
  for (const id of ["bocha", "brave", "exa"]) {
    await page.request.put(`/v1/external-services/${id}/credential`, { data: { apiKey: "" } });
  }
});

test("Tavily 联网：状态不回传 Key，并可清除、保存和测试连接", async ({ page }) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(String(error)));
  await pairAndOpen(page, "/settings/web-search");

  const tavily = page.getByRole("region", { name: "Tavily 联网凭证" });
  const keyInput = tavily.getByLabel("Tavily API Key");
  await expect(tavily).toContainText("已配置");
  await expect(keyInput).toHaveValue("");

  const initialStatus = await page.request.get("/v1/external-services/tavily/credential");
  expect(await initialStatus.json()).toEqual({ service: "tavily", configured: true });

  await tavily.getByRole("button", { name: "清除 Key" }).click();
  await expect(tavily.getByText("Tavily Key 已清除")).toBeVisible();
  await expect(tavily).toContainText("未配置");

  await keyInput.fill("tvly-e2e-replacement");
  await tavily.getByRole("button", { name: "保存 Key" }).click();
  await expect(tavily.getByText("Tavily Key 已保存")).toBeVisible();
  await expect(tavily).toContainText("已配置");
  await expect(keyInput).toHaveValue("");
  const savedStatus = await page.request.get("/v1/external-services/tavily/credential");
  const serializedStatus = JSON.stringify(await savedStatus.json());
  expect(serializedStatus).toContain('"configured":true');
  expect(serializedStatus).not.toContain("tvly-e2e-replacement");

  await tavily.getByRole("button", { name: "测试连接" }).click();
  await expect(tavily.getByText(/Tavily 连接成功/)).toBeVisible();
  expect(pageErrors).toEqual([]);

  // 恢复统一联网 E2E 的固定夹具，避免重复运行测试时污染状态。
  const restored = await page.request.put("/v1/external-services/tavily/credential", {
    data: { apiKey: "e2e-only-tavily" },
  });
  expect(await restored.json()).toEqual({ service: "tavily", configured: true });
});

test("供应商与密钥：行内保存 API Key、显隐切换、刷新保持与确认删除，及模型开关持久化", async ({ page }) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(String(error)));
  await pairAndOpen(page, "/settings/providers");

  // 清理已有供应商，从干净起点验收内置供应商配置流程。
  const seeded = await page.request.get("/v1/provider-profiles").then((response) => response.json() as Promise<Array<{ id: string }>>);
  for (const profile of seeded) await page.request.delete(`/v1/provider-profiles/${profile.id}`);
  await page.reload();

  const builtinList = page.getByRole("list", { name: "内置供应商列表" });
  const openaiRow = builtinList.locator(".provider-key-row", { hasText: "OpenAI" }).first();
  const keyInput = openaiRow.getByLabel("OpenAI API Key");
  await expect(keyInput).toHaveAttribute("type", "password");
  await keyInput.fill("sk-e2e-main");
  await openaiRow.getByRole("button", { name: "保存" }).click();
  await expect(openaiRow.getByText("已保存并拉取模型")).toBeVisible();

  // 眼睛按钮按需读取并切换明文/暗文
  await openaiRow.getByRole("button", { name: "显示 OpenAI 已保存密钥" }).click();
  await expect(keyInput).toHaveValue("sk-e2e-main");
  await expect(keyInput).toHaveAttribute("type", "text");
  await openaiRow.getByRole("button", { name: "隐藏 OpenAI 密钥" }).click();
  await expect(keyInput).toHaveAttribute("type", "password");

  // 刷新后状态保持，输入框默认不直接回传明文，点击眼睛按钮可按需回填
  await page.reload();
  await expect(openaiRow.getByText("已配置密钥")).toBeVisible();
  await expect(keyInput).toHaveValue("");
  await expect(keyInput).toHaveAttribute("type", "password");
  await openaiRow.getByRole("button", { name: "显示 OpenAI 已保存密钥" }).click();
  await expect(keyInput).toHaveValue("sk-e2e-main");

  // 切换到「模型」页校验目录分组与手动添加 / 开关持久化
  const dialog = page.getByRole("dialog", { name: "设置" });
  const nav = dialog.getByRole("complementary", { name: "设置分类" });
  await nav.getByRole("button", { name: "模型", exact: true }).click();
  await expect(dialog.getByRole("heading", { name: "对话与辅助模型" })).toBeVisible();
  await dialog.getByRole("button", { name: "添加模型" }).click();
  await dialog.getByLabel("为 OpenAI 手动添加模型 ID").fill("gpt-4.1");
  await dialog.getByRole("button", { name: "添加并启用" }).click();
  const modelSwitch = dialog.getByRole("switch", { name: "启用模型 gpt-4.1", exact: true });
  await expect(modelSwitch).toBeChecked();
  await modelSwitch.click();
  await expect(modelSwitch).not.toBeChecked();
  await page.reload();
  await expect(dialog.getByRole("switch", { name: "启用模型 gpt-4.1", exact: true })).not.toBeChecked();

  // 切回「供应商与密钥」删除 OpenAI，验收 ConfirmDialog 取消保留与确认删除
  await nav.getByRole("button", { name: "供应商与密钥", exact: true }).click();
  await openaiRow.getByRole("button", { name: "删除 OpenAI" }).click();
  const confirmDialog = page.getByRole("alertdialog", { name: "删除供应商「OpenAI」？" });
  await expect(confirmDialog).toBeVisible();
  await confirmDialog.getByRole("button", { name: "取消" }).click();
  await expect(openaiRow.getByRole("button", { name: "删除 OpenAI" })).toBeVisible();

  await openaiRow.getByRole("button", { name: "删除 OpenAI" }).click();
  await confirmDialog.getByRole("button", { name: "确认删除" }).click();
  await expect(openaiRow.getByRole("button", { name: "删除 OpenAI" })).toHaveCount(0);
  expect(pageErrors).toEqual([]);
});

test("MiMo Token Plan：自定义供应商自动发现模型、刷新保持并用于新对话", async ({ page }) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(String(error)));
  await pairAndOpen(page, "/settings/providers");

  // 从空供应商集合开始，避免前序残留影响默认模型推导。
  const existing = await page.request.get("/v1/provider-profiles").then((response) => response.json() as Promise<Array<{ id: string }>>);
  for (const profile of existing) await page.request.delete(`/v1/provider-profiles/${profile.id}`);
  await page.reload();

  const dialog = page.getByRole("dialog", { name: "设置" });
  await dialog.getByRole("button", { name: "添加自定义供应商" }).click();
  await dialog.getByLabel("显示名称").fill("MiMo Token Plan");
  await dialog.getByLabel("服务地址（Base URL）").fill("https://token-plan-cn-hz.xiaomimimo.com/v1");
  await dialog.getByLabel("API Key", { exact: true }).fill("sk-e2e-mimo");
  await dialog.getByRole("button", { name: "保存自定义供应商" }).click();

  await expect(dialog.getByText("MiMo Token Plan", { exact: true })).toBeVisible();
  await page.reload();
  await expect(dialog.getByText("MiMo Token Plan", { exact: true })).toBeVisible();

  await dialog.getByRole("complementary", { name: "设置分类" }).getByRole("button", { name: "模型", exact: true }).click();
  await expect(dialog.getByRole("heading", { name: "对话与辅助模型" })).toBeVisible();
  await expect(dialog.getByRole("switch", { name: "启用模型 MIMO-V2.5-Pro" })).toBeChecked();
  const chatSelect = dialog.getByRole("combobox", { name: "默认对话模型" });
  await chatSelect.click();
  await dialog.getByRole("option", { name: /MIMO-V2\.5-Pro/ }).click();
  await expect(chatSelect).toContainText("MIMO-V2.5-Pro");

  await page.goto("/research/new");
  await dismissOnboardingIfNeeded(page);
  await expect(page.getByRole("button", { name: /选择模型，.*MIMO-V2\.5-Pro/i })).toBeVisible();
  await page.getByLabel("输入消息").fill("验证 MiMo Token Plan 新对话");
  await page.getByRole("button", { name: "发送" }).click();
  await page.waitForURL(/\/nodes\/[^/]+$/, { timeout: 10_000 });
  await expect(page.getByRole("button", { name: "重新生成" })).toBeVisible({ timeout: 15_000 });
  expect(pageErrors).toEqual([]);

  const profiles = await page.request.get("/v1/provider-profiles").then((response) => response.json() as Promise<Array<{ id: string }>>);
  for (const profile of profiles) await page.request.delete(`/v1/provider-profiles/${profile.id}`);
});
