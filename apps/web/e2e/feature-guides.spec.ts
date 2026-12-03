import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";
import { FEATURE_GUIDE_IDS, type FeatureGuideState } from "@clew/capture-contracts";
import {
  apiJson,
  apiPortForPage,
  dismissOnboardingIfNeeded,
  pairAndOpen,
  resetPersonalizationForE2e,
  trackBrowserIssues,
} from "./helpers";

const runtimeDir = join(dirname(fileURLToPath(import.meta.url)), ".runtime");

async function readControlEndpoint(page: Page): Promise<string> {
  const path = join(runtimeDir, `control-endpoint-${apiPortForPage(page)}.txt`);
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (existsSync(path)) {
      const value = readFileSync(path, "utf8").trim();
      if (value) return value;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`运行时文件未就绪: ${path}`);
}

async function resetFeatureGuidesForE2e(page: Page): Promise<void> {
  const controlEndpoint = await readControlEndpoint(page);
  const token = process.env.E2E_SHUTDOWN_TOKEN;
  if (!token) throw new Error("E2E_SHUTDOWN_TOKEN is required");
  const response = await fetch(`${controlEndpoint}/__e2e/reset-feature-guides`, {
    method: "POST",
    headers: { "x-e2e-shutdown-token": token },
  });
  if (!response.ok) throw new Error(`E2E reset-feature-guides failed: ${response.status}`);
}

function trackGuideDiagnostics(page: Page) {
  const browser = trackBrowserIssues(page);
  const httpErrors: string[] = [];
  const mediaRequests: string[] = [];

  page.on("request", (request) => {
    const url = request.url();
    if (/\/onboarding-media\/|\.(?:webm|mp4)(?:[?#]|$)|-poster\.webp(?:[?#]|$)/i.test(url)) {
      mediaRequests.push(`${request.method()} ${url}`);
    }
  });
  page.on("response", (response) => {
    if (response.status() >= 400) {
      httpErrors.push(`${response.status()} ${response.request().method()} ${response.url()}`);
    }
  });

  return {
    assertClean() {
      expect(mediaRequests, `unexpected onboarding media requests: ${mediaRequests.join(" | ")}`).toEqual([]);
      expect(httpErrors, `unexpected HTTP >= 400 responses: ${httpErrors.join(" | ")}`).toEqual([]);
      expect(browser.issues, `unexpected browser issues: ${browser.issues.join(" | ")}`).toEqual([]);
    },
  };
}

async function waitForFeatureGuidesReady(page: Page, action: () => Promise<void>) {
  const guidesLoaded = page.waitForResponse(
    (response) =>
      response.request().method() === "GET"
      && new URL(response.url()).pathname === "/v1/settings/feature-guides"
      && response.status() === 200,
  );
  await action();
  await guidesLoaded;
}

test.afterEach(async ({ page }) => {
  if (!page.url().startsWith("http")) return;
  await page.request
    .put("/v1/settings/feature-guides", { data: { dismissedAll: true } })
    .catch(() => undefined);
  await page.request
    .post("/v1/settings/personalization/onboarding")
    .catch(() => undefined);
});

test("完成背景引导前不弹功能引导；直达 /knowledge 补弹暗场脑云引导且 Esc 仅关弹窗；/map 首次弹出二次不重弹", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  const diagnostics = trackGuideDiagnostics(page);

  await pairAndOpen(page, "/research/new");
  await resetPersonalizationForE2e(page);
  await resetFeatureGuidesForE2e(page);

  // 1. 直达 /knowledge：背景引导完成前绝不弹功能引导
  await waitForFeatureGuidesReady(page, () => page.goto("/knowledge").then(() => undefined));
  const onboarding = page.getByRole("dialog", { name: "让回答更适合你" });
  await expect(onboarding).toBeVisible();
  await expect(page.locator(".feature-guide-modal")).toHaveCount(0);
  await expect(page.locator("video")).toHaveCount(0);

  // 完成背景引导后无需刷新自动补弹 brain_cloud 暗场弹窗（含 .surface-dark 与纯说明卡降级）
  const completeOnboarding = page.waitForResponse(
    (response) =>
      response.request().method() === "POST"
      && new URL(response.url()).pathname === "/v1/settings/personalization/onboarding"
      && response.status() === 200,
  );
  const markBrainCloudSeen = page.waitForResponse(
    (response) =>
      response.request().method() === "POST"
      && new URL(response.url()).pathname === "/v1/settings/feature-guides/brain_cloud/seen"
      && response.status() === 200,
  );
  await onboarding.getByRole("button", { name: "跳过", exact: true }).click();
  await completeOnboarding;
  await expect(onboarding).toHaveCount(0);

  const brainCloudDialog = page.getByRole("dialog", { name: "三维脑云" });
  await expect(brainCloudDialog).toBeVisible();
  await expect(brainCloudDialog).toHaveClass(/feature-guide-modal/);
  await expect(brainCloudDialog).toHaveClass(/surface-dark/);
  await expect(brainCloudDialog.getByTestId("feature-guide-fallback-card")).toBeVisible();
  await expect(page.locator("video")).toHaveCount(0);
  await markBrainCloudSeen;

  // 按 Esc 仅关闭功能引导弹窗，不退出 /knowledge 空间
  await page.keyboard.press("Escape");
  await expect(brainCloudDialog).toHaveCount(0);
  await expect(page).toHaveURL(/\/knowledge$/);
  await expect(page.getByRole("heading", { name: "脑云", exact: true })).toBeVisible();

  // 2. 首次进入 /map 弹出 research_map 暗场弹窗，关闭后二次进入不再弹出
  const markMapSeen = page.waitForResponse(
    (response) =>
      response.request().method() === "POST"
      && new URL(response.url()).pathname === "/v1/settings/feature-guides/research_map/seen"
      && response.status() === 200,
  );
  await waitForFeatureGuidesReady(page, () => page.goto("/map").then(() => undefined));
  const mapDialog = page.getByRole("dialog", { name: "全局研究图谱" });
  await expect(mapDialog).toBeVisible();
  await expect(mapDialog).toHaveClass(/feature-guide-modal/);
  await expect(mapDialog).toHaveClass(/surface-dark/);
  await expect(mapDialog.getByTestId("feature-guide-fallback-card")).toBeVisible();
  await expect(page.locator("video")).toHaveCount(0);
  await markMapSeen;

  await mapDialog.getByRole("button", { name: "知道了", exact: true }).click();
  await expect(mapDialog).toHaveCount(0);
  await expect(page).toHaveURL(/\/map$/);

  await waitForFeatureGuidesReady(page, () => page.goto("/research/new").then(() => undefined));
  await waitForFeatureGuidesReady(page, () => page.goto("/map").then(() => undefined));
  await expect(page.getByRole("heading", { name: "研究图谱", exact: true })).toBeVisible();
  await expect(page.locator(".feature-guide-modal")).toHaveCount(0);

  const persisted = await apiJson<FeatureGuideState>(page, "/v1/settings/feature-guides");
  expect(persisted.seen.brain_cloud).toBeTruthy();
  expect(persisted.seen.research_map).toBeTruthy();
  expect(persisted.dismissedAll).toBe(false);

  diagnostics.assertClean();
});

test("精读文档先弹引导再拉起导入弹窗无双层叠层；弱标记关引导后底层解释仍可见；分支落定新 Fork 卡弹 parallel_fork", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  const diagnostics = trackGuideDiagnostics(page);

  await pairAndOpen(page, "/research/new");
  await dismissOnboardingIfNeeded(page);
  await resetFeatureGuidesForE2e(page);
  await waitForFeatureGuidesReady(page, () => page.reload().then(() => undefined));

  // 3. 首次点击侧栏「精读文档」先弹 document_reading，点「开始导入文档」关窗后顺滑拉起 DocumentImportModal，无双层弹窗
  const markDocSeen = page.waitForResponse(
    (response) =>
      response.request().method() === "POST"
      && new URL(response.url()).pathname === "/v1/settings/feature-guides/document_reading/seen"
      && response.status() === 200,
  );
  await page.getByRole("button", { name: "精读文档", exact: true }).click();
  const docGuideDialog = page.locator(".feature-guide-modal");
  await expect(docGuideDialog).toBeVisible();
  await expect(docGuideDialog).toHaveAccessibleName("精读文档");
  await expect(docGuideDialog).not.toHaveClass(/surface-dark/);
  await expect(docGuideDialog.getByTestId("feature-guide-fallback-card")).toBeVisible();
  await expect(page.locator('[aria-modal="true"]')).toHaveCount(1);
  await expect(page.locator(".doc-import-dialog")).toHaveCount(0);
  await markDocSeen;

  await docGuideDialog.getByRole("button", { name: "开始导入文档", exact: true }).click();
  await expect(docGuideDialog).toHaveCount(0);
  const importDialog = page.locator(".doc-import-dialog");
  await expect(importDialog).toBeVisible();
  await expect(importDialog).toHaveAccessibleName("精读文档");
  await expect(page.locator('[aria-modal="true"]')).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(importDialog).toHaveCount(0);

  // 二次点击侧栏「精读文档」直接打开导入弹窗，不再弹功能引导
  await page.getByRole("button", { name: "精读文档", exact: true }).click();
  await expect(importDialog).toBeVisible();
  await expect(page.locator(".feature-guide-modal")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(importDialog).toHaveCount(0);

  // 4. 首次点击弱标记下划线弹出 weak_marks，关窗后底层解释浮层仍可见
  await page.getByLabel("输入消息").fill("REST API 和 HTTP");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await page.waitForURL(/\/nodes\/[^/]+$/, { timeout: 10_000 });
  const rootPath = new URL(page.url()).pathname;

  await expect(page.locator(".direct-message--assistant [data-block-text]").last()).toContainText("回答完毕", {
    timeout: 15_000,
  });
  const firstMarker = page.locator(".term-preview-surface [data-term-marker]").first();
  await expect(firstMarker).toBeVisible({ timeout: 15_000 });

  const markWeakMarksSeen = page.waitForResponse(
    (response) =>
      response.request().method() === "POST"
      && new URL(response.url()).pathname === "/v1/settings/feature-guides/weak_marks/seen"
      && response.status() === 200,
  );
  await firstMarker.click();

  const weakMarksDialog = page.getByRole("dialog", { name: "弱标记与划词深挖" });
  await expect(weakMarksDialog).toBeVisible();
  await expect(weakMarksDialog).toHaveClass(/feature-guide-modal/);
  await expect(weakMarksDialog).not.toHaveClass(/surface-dark/);
  await expect(weakMarksDialog.getByTestId("feature-guide-fallback-card")).toBeVisible();
  await markWeakMarksSeen;

  await weakMarksDialog.getByRole("button", { name: "知道了", exact: true }).click();
  await expect(weakMarksDialog).toHaveCount(0);

  const termPopover = page.getByTestId("term-preview-popover");
  await expect(termPopover).toBeVisible({ timeout: 15_000 });
  await expect(termPopover.locator(".markdown-content")).toBeVisible({ timeout: 15_000 });
  await termPopover.getByRole("button", { name: "关闭解释", exact: true }).click();
  await expect(termPopover).toBeHidden();

  // 5. 首次点击回答底部「从此处分支」进入新 Fork 卡后弹出 parallel_fork
  const markParallelForkSeen = page.waitForResponse(
    (response) =>
      response.request().method() === "POST"
      && new URL(response.url()).pathname === "/v1/settings/feature-guides/parallel_fork/seen"
      && response.status() === 200,
  );
  await page.getByRole("button", { name: "从此处分支", exact: true }).first().click();
  await page.waitForURL((url) => url.pathname.startsWith("/nodes/") && url.pathname !== rootPath, {
    timeout: 10_000,
  });

  const forkDialog = page.getByRole("dialog", { name: "从此处平行分支" });
  await expect(forkDialog).toBeVisible({ timeout: 10_000 });
  await expect(forkDialog).toHaveClass(/feature-guide-modal/);
  await expect(forkDialog).not.toHaveClass(/surface-dark/);
  await expect(forkDialog.getByTestId("feature-guide-fallback-card")).toBeVisible();
  await markParallelForkSeen;

  await forkDialog.getByRole("button", { name: "知道了", exact: true }).click();
  await expect(forkDialog).toHaveCount(0);
  await expect(page.locator("video")).toHaveCount(0);

  const persisted = await apiJson<FeatureGuideState>(page, "/v1/settings/feature-guides");
  expect(persisted.seen.document_reading).toBeTruthy();
  expect(persisted.seen.weak_marks).toBeTruthy();
  expect(persisted.seen.parallel_fork).toBeTruthy();
  expect(persisted.dismissedAll).toBe(false);

  diagnostics.assertClean();
});

test("设置页「偏好 → 功能介绍」6 项单实例原地展开切换卸载；开关、重置与弹窗不再自动提示均跨刷新生效", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  const diagnostics = trackGuideDiagnostics(page);

  await pairAndOpen(page, "/research/new");
  await dismissOnboardingIfNeeded(page);
  await resetFeatureGuidesForE2e(page);

  // 先产生一条真实已看过记录，随后在设置页检查徽标与重置
  const markMapSeen = page.waitForResponse(
    (response) =>
      response.request().method() === "POST"
      && new URL(response.url()).pathname === "/v1/settings/feature-guides/research_map/seen"
      && response.status() === 200,
  );
  await waitForFeatureGuidesReady(page, () => page.goto("/map").then(() => undefined));
  const initialMapDialog = page.getByRole("dialog", { name: "全局研究图谱" });
  await expect(initialMapDialog).toBeVisible();
  await markMapSeen;
  await initialMapDialog.getByRole("button", { name: "知道了", exact: true }).click();
  await expect(initialMapDialog).toHaveCount(0);

  await waitForFeatureGuidesReady(page, () => page.goto("/research/new").then(() => undefined));
  await page.getByRole("link", { name: "设置" }).click();
  const settingsDialog = page.getByRole("dialog", { name: "设置" });
  await expect(settingsDialog).toBeVisible();

  await settingsDialog.getByRole("button", { name: "功能介绍", exact: true }).click();
  await expect(page).toHaveURL(/\/settings\/feature-guides$/);

  // 6 项卡片完整展示
  const cards = settingsDialog.locator("[data-guide-card]");
  await expect(cards).toHaveCount(FEATURE_GUIDE_IDS.length);
  for (const id of FEATURE_GUIDE_IDS) {
    await expect(settingsDialog.locator(`[data-guide-card="${id}"]`)).toBeVisible();
  }
  await expect(settingsDialog.locator('[data-guide-card="research_map"]')).toContainText("已看过");
  await expect(settingsDialog.locator('[data-guide-card="brain_cloud"]')).not.toContainText("已看过");

  // 点击单条原地展开播放（生产无基址时为纯说明卡降级，无 <video>），切换另一条时保持单实例卸载
  const brainCard = settingsDialog.locator('[data-guide-card="brain_cloud"]');
  const weakMarksCard = settingsDialog.locator('[data-guide-card="weak_marks"]');

  await brainCard.getByRole("button", { name: "观看演示", exact: true }).click();
  await expect(settingsDialog.locator(".feature-guide-player")).toHaveCount(1);
  await expect(brainCard.locator('.feature-guide-player[data-guide-id="brain_cloud"]')).toBeVisible();
  await expect(brainCard.locator(".feature-guide-settings-card__player.surface-dark")).toBeVisible();
  await expect(brainCard.getByTestId("feature-guide-fallback-card")).toBeVisible();
  await expect(page.locator("video")).toHaveCount(0);
  await expect(brainCard.getByRole("button", { name: "收起演示", exact: true })).toHaveAttribute("aria-expanded", "true");

  await weakMarksCard.getByRole("button", { name: "观看演示", exact: true }).click();
  await expect(settingsDialog.locator(".feature-guide-player")).toHaveCount(1);
  await expect(brainCard.locator(".feature-guide-player")).toHaveCount(0);
  await expect(weakMarksCard.locator('.feature-guide-player[data-guide-id="weak_marks"]')).toBeVisible();
  await expect(weakMarksCard.getByTestId("feature-guide-fallback-card")).toBeVisible();
  await expect(page.locator("video")).toHaveCount(0);

  await weakMarksCard.getByRole("button", { name: "收起演示", exact: true }).click();
  await expect(settingsDialog.locator(".feature-guide-player")).toHaveCount(0);

  // 关闭「自动展示首次功能引导」开关并验证跨刷新生效
  const autoSwitch = settingsDialog.getByRole("switch", { name: "自动展示首次功能引导" });
  await expect(autoSwitch).toHaveAttribute("aria-checked", "true");
  const muteSaved = page.waitForResponse(
    (response) =>
      response.request().method() === "PUT"
      && new URL(response.url()).pathname === "/v1/settings/feature-guides"
      && response.status() === 200,
  );
  await autoSwitch.click();
  expect(((await (await muteSaved).json()) as FeatureGuideState).dismissedAll).toBe(true);
  await expect(autoSwitch).toHaveAttribute("aria-checked", "false");

  await waitForFeatureGuidesReady(page, () => page.reload().then(() => undefined));
  const reloadedDialog = page.getByRole("dialog", { name: "设置" });
  const reloadedSwitch = reloadedDialog.getByRole("switch", { name: "自动展示首次功能引导" });
  await expect(reloadedSwitch).toHaveAttribute("aria-checked", "false");

  // 点击「重置引导记录」并验证跨刷新清空 seen 且恢复自动引导
  const resetSaved = page.waitForResponse(
    (response) =>
      response.request().method() === "PUT"
      && new URL(response.url()).pathname === "/v1/settings/feature-guides"
      && response.status() === 200,
  );
  await reloadedDialog.getByRole("button", { name: "重置引导记录", exact: true }).click();
  const resetPayload = (await (await resetSaved).json()) as FeatureGuideState;
  expect(resetPayload).toEqual({ seen: {}, dismissedAll: false });
  await expect(reloadedSwitch).toHaveAttribute("aria-checked", "true");
  await expect(reloadedDialog.locator('[data-guide-card="research_map"]')).not.toContainText("已看过");

  await waitForFeatureGuidesReady(page, () => page.reload().then(() => undefined));
  const afterResetDialog = page.getByRole("dialog", { name: "设置" });
  await expect(afterResetDialog.getByRole("switch", { name: "自动展示首次功能引导" })).toHaveAttribute("aria-checked", "true");
  await expect(afterResetDialog.locator('[data-guide-card="research_map"]')).not.toContainText("已看过");

  // 验证重置后再次进入 /map 会重新弹出，并点击「不再自动提示其余引导」跨刷新静默其余入口
  await waitForFeatureGuidesReady(page, () => page.goto("/map").then(() => undefined));
  const retriggeredMapDialog = page.getByRole("dialog", { name: "全局研究图谱" });
  await expect(retriggeredMapDialog).toBeVisible();

  const muteFromModal = page.waitForResponse(
    (response) =>
      response.request().method() === "PUT"
      && new URL(response.url()).pathname === "/v1/settings/feature-guides"
      && response.status() === 200,
  );
  await retriggeredMapDialog.getByRole("button", { name: "不再自动提示其余引导", exact: true }).click();
  expect(((await (await muteFromModal).json()) as FeatureGuideState).dismissedAll).toBe(true);
  await expect(retriggeredMapDialog).toHaveCount(0);

  // 未看过的 /knowledge 刷新进入后不再自动弹出
  await waitForFeatureGuidesReady(page, () => page.goto("/knowledge").then(() => undefined));
  await expect(page.getByRole("heading", { name: "脑云", exact: true })).toBeVisible();
  await expect(page.locator(".feature-guide-modal")).toHaveCount(0);

  const finalState = await apiJson<FeatureGuideState>(page, "/v1/settings/feature-guides");
  expect(finalState.dismissedAll).toBe(true);
  expect(finalState.seen.research_map).toBeTruthy();
  expect(finalState.seen.brain_cloud).toBeUndefined();

  diagnostics.assertClean();
});
