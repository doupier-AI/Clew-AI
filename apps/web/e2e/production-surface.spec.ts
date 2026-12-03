import { expect, test } from "@playwright/test";
import { dismissOnboardingIfNeeded, pairAndOpen } from "./helpers";

const RETIRED_ROUTES = [
  ["/research/legacy-id", "reading", "legacy-snap"].join("/"),
  "/research/legacy-id/graph",
  "/research/legacy-id/temporary-fusions",
  "/legacy-unknown-route",
] as const;

function legacyApiPath(pathname: string): boolean {
  return /^\/v1\/(?:research-temporary-fusions|run-records|settings\/(?:fusion|research-map)|research-content)/.test(pathname);
}

test("正式产品表面开放工作空间、标记和跨内容发现，但不链接历史研究能力", async ({ page }) => {
  await pairAndOpen(page, "/research/new");
  await dismissOnboardingIfNeeded(page);

  const sidebar = page.getByRole("complementary", { name: "会话列表" });
  await expect(sidebar).toBeVisible();
  await expect(sidebar.getByRole("link", { name: /新对话/ })).toHaveAttribute("href", "/research/new");
  await expect(sidebar.getByRole("button", { name: "精读文档" })).toBeVisible();
  await expect(sidebar.getByRole("button", { name: /^主题：/ })).toHaveCount(0);
  await expect(sidebar.getByRole("link", { name: "研究图谱" })).toHaveAttribute("href", "/map");
  await expect(sidebar.getByRole("link", { name: "标记与笔记" })).toHaveAttribute("href", "/marks");
  await expect(sidebar.getByRole("link", { name: "Token 与运行记录" })).toHaveAttribute("href", "/run-records");
  await sidebar.getByRole("button", { name: "归档与回收站" }).click();
  await expect(sidebar.getByRole("menuitem", { name: "已归档" })).toHaveAttribute("href", "/archive");
  await expect(sidebar.getByRole("menuitem", { name: "回收站" })).toHaveAttribute("href", "/trash");
  await expect(sidebar.getByRole("link", { name: "设置" })).toHaveAttribute("href", "/settings/personalization");
  await expect(page.getByRole("link", { name: "打开三维脑云" })).toHaveAttribute("href", "/knowledge");
  await expect(sidebar.getByText(/语义搜索|临时融合|深度研究/)).toHaveCount(0);
});

test("正式运行时从后端拒绝历史研究 API", async ({ page }) => {
  await pairAndOpen(page, "/research/new");
  await dismissOnboardingIfNeeded(page);

  const blocked: Array<["GET" | "POST" | "PUT", string]> = [
    ["GET", "/v1/run-records"],
    ["GET", "/v1/research-temporary-fusions"],
    ["PUT", "/v1/settings/fusion"],
    ["POST", "/v1/research-selections/legacy/deep-research"],
    ["POST", "/v1/research-nodes/legacy/material-research"],
    ["POST", "/v1/research-body-versions/legacy/chapters/retry"],
  ];
  for (const [method, path] of blocked) {
    const response = await page.request.fetch(path, {
      method,
      ...(method === "GET" ? {} : { data: {} }),
    });
    const retiredResearch = /\/(?:deep-research|material-research)$/.test(path);
    expect(response.status(), `${method} ${path}`).toBe(retiredResearch ? 410 : 404);
    expect(await response.json()).toMatchObject({ error: { code: retiredResearch ? "deep_research_removed" : "not_found" } });
  }

  const map = await page.request.get("/v1/research-map?includeAssociationHints=true&includeTemporaryFusions=true&relationshipKind=fused-from");
  expect(map.status()).toBe(200);
  expect(await map.json()).toMatchObject({ appliedRelationshipKinds: ["parent-child", "fork"], activeCandidateCount: 0 });
});

test("已移除的知识库和本地模型接口不再可用", async ({ page }) => {
  await pairAndOpen(page, "/research/new");
  await dismissOnboardingIfNeeded(page);
  for (const path of ["/v1/semantic-search/status", "/v1/knowledge-bases", "/v1/knowledge-bases/parser-status"]) {
    const response = await page.request.get(path);
    expect(response.status()).toBe(404);
    expect(await response.json()).toMatchObject({ error: { code: "feature_removed" } });
  }
});

test("地图关键词搜索直接找到对话，不请求本地模型设置", async ({ page }) => {
  await pairAndOpen(page, "/research/new");
  await dismissOnboardingIfNeeded(page);
  const created = await page.request.post("/v1/research-sessions/first-turn", {
    headers: { "Idempotency-Key": crypto.randomUUID() }, data: { content: "关键词测试量子纠缠" },
  });
  expect(created.ok()).toBe(true);
  const { session } = await created.json();
  await page.goto("/map");
  await page.getByRole("button", { name: "搜索研究内容" }).click();
  const search = page.getByRole("searchbox", { name: "搜索全部研究内容" });
  await search.fill("量子纠缠");
  const resultPromise = page.waitForResponse(response => response.url().endsWith("/v1/semantic-search/search") && response.request().method() === "POST");
  await search.press("Enter");
  const result = await (await resultPromise).json();
  expect(result.mode).toBe("keyword-only");
  expect(result.degradationReason).toBeUndefined();
  expect(result.groups.flatMap((group: { nodes: Array<{ nodeId: string }> }) => group.nodes).some((node: { nodeId: string }) => node.nodeId === session.id)).toBe(true);
  await expect(page.getByText("关键词搜索", { exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "语义搜索设置" })).toHaveCount(0);
});

test("已退役独立阅读页与历史地址返回 404 状态页且不调用旧业务 API，兼容根会话地址保持可用", async ({ page }) => {
  const blockedRequests: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (legacyApiPath(url.pathname)) blockedRequests.push(url.pathname);
  });
  await pairAndOpen(page, "/research/new");
  await dismissOnboardingIfNeeded(page);

  for (const path of RETIRED_ROUTES) {
    blockedRequests.length = 0;
    await page.goto(path);
    await expect(page.getByRole("heading", { name: "没有找到这个页面" })).toBeVisible();
    await expect(page.getByRole("link", { name: "返回开始页" })).toHaveAttribute("href", "/");
    expect(blockedRequests, path).toEqual([]);
  }

  const created = await page.request.post("/v1/research-sessions", {
    headers: { "Idempotency-Key": crypto.randomUUID() },
    data: {},
  });
  expect(created.status()).toBe(201);
  const { id: sessionId } = await created.json() as { id: string };

  const associationHints = await page.request.get(`/v1/research-nodes/${sessionId}/association-hints`);
  expect(associationHints.status()).toBe(404);
  expect(await associationHints.json()).toMatchObject({ error: { code: "not_found" } });

  await page.goto(`/research/${sessionId}`);
  await expect(page).toHaveURL(new RegExp(`/nodes/${sessionId}$`));
});
