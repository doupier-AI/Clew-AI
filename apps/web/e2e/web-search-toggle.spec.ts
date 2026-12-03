import { expect, test, type Page } from "@playwright/test";
import type { ResearchNodeView } from "@clew/capture-contracts";
import { apiJson, dismissOnboardingIfNeeded, pairAndOpen, releaseE2eGate, trackBrowserIssues } from "./helpers";

async function selectModel(
  page: Page,
  providerName: "OpenAI E2E" | "DeepSeek E2E" | "Gemini E2E",
  modelId: string,
): Promise<void> {
  const picker = page.getByRole("button", { name: /选择模型/ });
  await expect(picker).toBeVisible();
  await expect(picker).not.toHaveAttribute("aria-label", /读取中/);
  const label = (await picker.getAttribute("aria-label")) ?? "";
  if (label.includes(modelId)) return;
  await picker.click();
  const dialog = page.getByRole("dialog", { name: "选择模型" });
  await expect(dialog).toBeVisible();
  const escaped = modelId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  await dialog.getByRole("region", { name: providerName }).getByRole("button", { name: new RegExp(`^${escaped}(?:\\s|$)`) }).click();
  await expect(dialog).toHaveCount(0);
}

async function createNodeWithWebSearchMode(
  page: Page,
  webSearchMode: "required" | "off",
  title: string,
): Promise<string> {
  const created = await page.request.post("/v1/research-sessions", {
    headers: { "Idempotency-Key": crypto.randomUUID() },
    data: { title },
  });
  expect(created.status()).toBe(201);
  const session = (await created.json()) as { id: string };
  const prefResponse = await page.request.put(`/v1/research-nodes/${session.id}/composer-preferences`, {
    data: { webSearchMode, thinking: "off", thinkingEnabled: false },
  });
  expect(prefResponse.status()).toBe(200);
  await page.goto(`/nodes/${session.id}`);
  await dismissOnboardingIfNeeded(page);
  return session.id;
}

test("Stage T1 无工具栏联网开关，节点启用必搜后以 OpenAI 原生搜索提交并持久化引用", async ({ page }) => {
  const browserIssues = trackBrowserIssues(page);
  await page.context().route("https://example.com/**", (route) => route.fulfill({
    status: 200,
    contentType: "text/html",
    body: "<!doctype html><title>OpenAI 官方文档</title>",
  }));

  await pairAndOpen(page, "/research/new");
  await dismissOnboardingIfNeeded(page);
  // Stage T1：输入栏不再暴露手动联网下拉框，默认按需交由模型工具路由决定。
  await expect(page.getByRole("combobox", { name: "联网搜索" })).toHaveCount(0);

  const nodeId = await createNodeWithWebSearchMode(page, "required", "原生搜索验证");
  await selectModel(page, "OpenAI E2E", "gpt-5");

  const requestPromise = page.waitForRequest(
    (request) => request.method() === "POST" && request.url().endsWith(`/v1/research-nodes/${nodeId}/messages`),
  );
  await page.getByLabel("输入消息").fill("今天 OpenAI 有什么更新？");
  await page.getByRole("button", { name: "发送" }).click();
  const request = await requestPromise;
  expect(JSON.parse(request.postData() ?? "{}")).toMatchObject({
    content: "今天 OpenAI 有什么更新？",
    webSearchMode: "required",
    thinkingEnabled: false,
  });

  await expect(page.getByText("引用由供应商原生返回。"), "正文应按供应商分片流式完成").toBeVisible();
  const answerBody = page.locator(".direct-message--assistant .direct-message__body").last();
  await expect(answerBody).toContainText("OpenAI");
  await expect(answerBody).not.toContainText("【1】");

  const marker = page.getByLabel("打开来源 1：OpenAI 官方文档");
  await expect(marker).toHaveAttribute("href", "https://example.com/openai-official");
  await expect.poll(() => marker.locator("sup[data-citation-marker]").evaluate((element) => getComputedStyle(element, "::after").content)).toContain("【1】");
  await expect.poll(() => marker.evaluate((element) => element.closest("li")?.textContent)).toBe("OpenAI 今天发布了更新。");
  const citationPlacement = await marker.evaluate((element) => {
    const previous = element.previousSibling;
    if (!previous) return undefined;
    const range = document.createRange();
    range.selectNodeContents(previous);
    const textRect = Array.from(range.getClientRects()).at(-1);
    const markerRect = element.getBoundingClientRect();
    if (!textRect) return undefined;
    return {
      horizontalGap: markerRect.left - textRect.right,
      verticalGap: Math.abs(markerRect.top - textRect.top),
      lineHeight: Number.parseFloat(getComputedStyle(element.closest("li")!).lineHeight),
    };
  });
  expect(citationPlacement).toBeDefined();
  expect(citationPlacement!.horizontalGap).toBeGreaterThanOrEqual(-1);
  expect(citationPlacement!.verticalGap).toBeLessThan(citationPlacement!.lineHeight);

  const selectedAnswer = await answerBody.evaluate((element) => {
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(element);
    selection?.removeAllRanges();
    selection?.addRange(range);
    const selected = selection?.toString() ?? "";
    selection?.removeAllRanges();
    return selected;
  });
  expect(selectedAnswer).not.toContain("【1】");

  const sourceToggle = page.getByText("来源（1）", { exact: true });
  await sourceToggle.click();
  const source = page.getByRole("link", { name: "OpenAI 官方文档", exact: true });
  await expect(source).toHaveAttribute("href", "https://example.com/openai-official");
  const popupPromise = page.waitForEvent("popup");
  await marker.click();
  const popup = await popupPromise;
  await popup.waitForLoadState("domcontentloaded");
  expect(popup.url()).toBe("https://example.com/openai-official");
  await popup.close();

  const view = await apiJson<ResearchNodeView>(page, `/v1/research-nodes/${nodeId}`);
  const task = view.tasks.at(-1);
  const message = view.messages.find((candidate) => candidate.id === task?.outputMessageId);
  expect(view.node.composerPreferences?.webSearchMode).toBe("required");
  expect(task?.webSearchMode).toBe("required");
  expect(task?.executionIntent?.webSearch.route).toBe("provider_native");
  expect(task?.webSearch?.calls).toHaveLength(2);
  expect(message?.webSearch?.citations).toHaveLength(1);

  await page.reload();
  await expect(page.getByLabel("打开来源 1：OpenAI 官方文档")).toBeVisible();
  await expect(page.locator(".direct-message--assistant .direct-message__body").last()).not.toContainText("【1】");
  await expect(page.getByText("来源（1）", { exact: true })).toBeVisible();
  const reloadedView = await apiJson<ResearchNodeView>(page, `/v1/research-nodes/${nodeId}`);
  expect(reloadedView.node.composerPreferences?.webSearchMode).toBe("required");
  expect(browserIssues.issues).toEqual([]);
});

test("关闭联网的聊天不触发搜索调用或引用，并继续原有直接流式回答", async ({ page }) => {
  await pairAndOpen(page, "/research/new");
  await dismissOnboardingIfNeeded(page);
  const nodeId = await createNodeWithWebSearchMode(page, "off", "离线直接流式验证");
  await selectModel(page, "OpenAI E2E", "gpt-5");

  await page.getByLabel("输入消息").fill("解释一下本地优先");
  await page.getByRole("button", { name: "发送" }).click();
  await expect(page.getByText(/后续内容按原顺序写进同一条消息/)).toBeVisible();
  await expect(page.getByText(/^来源（/)).toHaveCount(0);

  const view = await apiJson<ResearchNodeView>(page, `/v1/research-nodes/${nodeId}`);
  const task = view.tasks.at(-1);
  expect(task?.status).toBe("completed");
  expect(task?.executionIntent?.webSearch.mode).toBe("off");
  expect(task?.executionIntent?.webSearch.route).toBe("disabled");
  expect(task?.webSearch).toBeUndefined();
});

test("原生联网失败保留明确标记的部分正文，并按冻结路线重试成功", async ({ page }) => {
  await pairAndOpen(page, "/research/new");
  await dismissOnboardingIfNeeded(page);
  const nodeId = await createNodeWithWebSearchMode(page, "required", "联网失败重试验证");
  await selectModel(page, "OpenAI E2E", "gpt-5");

  await page.getByLabel("输入消息").fill("故意制造联网失败后重试");
  await page.getByRole("button", { name: "发送" }).click();

  await expect(page.getByText("OpenAI 今天发布了更新。"), "失败前的供应商正文应保留").toBeVisible();
  await expect(page.getByRole("alert")).toContainText("Clew 未生成离线替代回答");

  await page.getByRole("button", { name: "重新生成" }).click();
  await expect(page.getByText("引用由供应商原生返回。"), "重试仍应保持联网模式").toBeVisible();
  await expect(page.getByLabel("打开来源 1：OpenAI 官方文档").last()).toBeVisible();
  await expect(page.locator(".direct-message--assistant .direct-message__body").last()).not.toContainText("【1】");
  await expect(page.getByText("来源（1）", { exact: true }).last()).toBeVisible();

  const view = await apiJson<ResearchNodeView>(page, `/v1/research-nodes/${nodeId}`);
  const lastTask = view.tasks.at(-1);
  expect(lastTask?.status).toBe("completed");
  expect(lastTask?.generationAttempt).toBe(2);
  expect(lastTask?.executionIntent?.webSearch.route).toBe("provider_native");
});

test("DeepSeek 原生联网先进入检索中并分段增量到达，完成后可刷新恢复", async ({ page }) => {
  await pairAndOpen(page, "/research/new");
  await dismissOnboardingIfNeeded(page);
  const nodeId = await createNodeWithWebSearchMode(page, "off", "DeepSeek 原生联网增量验证");
  await selectModel(page, "DeepSeek E2E", "deepseek-v4-pro");

  await page.getByLabel("输入消息").fill("先建立离线会话");
  await page.getByRole("button", { name: "发送" }).click();
  await expect(page.getByText(/后续内容按原顺序写进同一条消息/)).toBeVisible();
  await expect(page.getByRole("button", { name: /选择模型/ })).toBeEnabled();

  const prefResponse = await page.request.put(`/v1/research-nodes/${nodeId}/composer-preferences`, {
    data: { webSearchMode: "required", thinking: "off", thinkingEnabled: false },
  });
  expect(prefResponse.status()).toBe(200);
  await page.reload();

  await page.getByLabel("输入消息").fill("验证 DeepSeek 原生联网真实增量");
  await page.getByRole("button", { name: "发送" }).click();

  await expect(page.getByTestId("answer-process-waiting").last()).toBeVisible();
  await expect.poll(async () => {
    const view = await apiJson<ResearchNodeView>(page, `/v1/research-nodes/${nodeId}`);
    const latest = view.tasks.at(-1);
    return latest?.webSearch?.calls.some((call) => call.id === "e2e-search-1" && call.status === "in_progress") ?? false;
  }).toBe(true);
  await releaseE2eGate(page, "deepseek-search-observed");

  await expect(page.getByText("OpenAI 今天发布了更新。"), "第一段正文应在任务完成前可见").toBeVisible();
  const midView = await apiJson<ResearchNodeView>(page, `/v1/research-nodes/${nodeId}`);
  expect(midView.tasks.at(-1)?.status).toBe("streaming");
  await releaseE2eGate(page, "deepseek-first-delta-observed");

  await expect(page.getByText("引用由供应商原生返回。"), "第二段正文应通过后续增量追加").toBeVisible();
  await expect(page.getByText("来源（1）", { exact: true }).last()).toBeVisible();

  await page.reload();
  await expect(page.getByText("引用由供应商原生返回。")).toBeVisible();
  await expect(page.getByText("来源（1）", { exact: true }).last()).toBeVisible();
});

test("同一会话切换模型只影响下一条，并沿用对应原生与 Tavily 联网路线", async ({ page }) => {
  await pairAndOpen(page, "/research/new");
  await dismissOnboardingIfNeeded(page);
  const nodeId = await createNodeWithWebSearchMode(page, "required", "多模型联网路线切换验证");

  const ask = async (
    providerName: "OpenAI E2E" | "DeepSeek E2E" | "Gemini E2E",
    modelId: string,
    question: string,
    expectedCount: number,
  ) => {
    await selectModel(page, providerName, modelId);
    const sendPromise = page.waitForResponse(
      (response) => response.url().endsWith(`/v1/research-nodes/${nodeId}/messages`) && response.request().method() === "POST",
    );
    await page.getByLabel("输入消息").fill(question);
    await page.getByRole("button", { name: "发送" }).click();
    expect((await sendPromise).status()).toBe(202);
    await releaseE2eGate(page, "route-task-observed");
    await expect
      .poll(
        async () => (await apiJson<ResearchNodeView>(page, `/v1/research-nodes/${nodeId}`)).tasks.filter((task) => task.status === "completed").length,
        { timeout: 15_000 },
      )
      .toBe(expectedCount);
    await expect(page.getByRole("button", { name: /选择模型/ })).toBeEnabled();
  };

  await ask("OpenAI E2E", "gpt-5", "第一问走 OpenRouter 托管搜索", 1);
  await ask("DeepSeek E2E", "deepseek-v4-pro", "请结合上一问，用 DeepSeek 原生搜索继续", 2);
  await ask("Gemini E2E", "gemini-2.5-flash", "再结合前两问，用 Tavily 继续", 3);

  const view = await apiJson<ResearchNodeView>(page, `/v1/research-nodes/${nodeId}`);
  const completed = view.tasks.filter((task) => task.status === "completed");
  expect(completed.map((task) => task.provider)).toEqual(["openai", "deepseek", "gemini"]);
  expect(completed.map((task) => task.executionIntent?.webSearch.route)).toEqual(["provider_native", "provider_native", "tavily_context"]);
  expect(completed.map((task) => task.completionMetadata?.model)).toEqual(["gpt-5", "deepseek-v4-pro", "gemini-2.5-flash"]);

  await page.reload();
  await expect(page.getByText("引用由供应商原生返回。")).toHaveCount(2);
  await expect(page.getByText(/Tavily 路线返回了可核验结论/)).toBeVisible();
});

test("暂停与继续沿用冻结模型，重新生成使用新选择", async ({ page }) => {
  await pairAndOpen(page, "/research/new");
  await dismissOnboardingIfNeeded(page);
  await selectModel(page, "OpenAI E2E", "gpt-5");

  await page.getByLabel("输入消息").fill("验证生成控制：暂停、继续并切换模型");
  await page.getByRole("button", { name: "发送" }).click();
  await page.waitForURL(/\/nodes\/[^/]+$/);
  await expect(page.getByRole("button", { name: /选择模型/ })).toBeEnabled();
  await page.getByRole("button", { name: "暂停", exact: true }).click();
  await expect(page.getByRole("button", { name: "继续", exact: true })).toBeVisible();

  const nodeId = page.url().split("/nodes/")[1]?.split(/[?#]/)[0] ?? "";
  const paused = await apiJson<ResearchNodeView>(page, `/v1/research-nodes/${nodeId}`);
  expect(paused.tasks.at(-1)?.status).toBe("paused");
  expect(paused.tasks.at(-1)?.model).toBe("gpt-5");
  await expect(page.getByRole("button", { name: /选择模型/ })).toBeEnabled();

  await page.getByRole("button", { name: "继续", exact: true }).click();
  await expect(page.getByRole("button", { name: "重新生成" })).toBeVisible({ timeout: 15_000 });
  const resumedView = await apiJson<ResearchNodeView>(page, `/v1/research-nodes/${nodeId}`);
  expect(resumedView.tasks.at(-1)?.model).toBe("gpt-5");

  await selectModel(page, "DeepSeek E2E", "deepseek-v4-pro");
  await page.getByRole("button", { name: "重新生成" }).click();
  await expect.poll(async () => (await apiJson<ResearchNodeView>(page, `/v1/research-nodes/${nodeId}`)).tasks.at(-1)?.status, { timeout: 15_000 }).toBe("completed");
  await expect(page.getByRole("button", { name: /选择模型/ })).toBeEnabled({ timeout: 15_000 });
  const view = await apiJson<ResearchNodeView>(page, `/v1/research-nodes/${nodeId}`);
  expect(view.tasks.at(-1)?.status).toBe("completed");
  expect(view.tasks.at(-1)?.model).toBe("deepseek-v4-pro");
  expect(view.tasks.at(-1)?.generationAttempt).toBe(3);
});
