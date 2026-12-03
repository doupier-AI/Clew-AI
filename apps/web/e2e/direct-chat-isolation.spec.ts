import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import type { ExplicitResearchChildAccepted, ResearchNodeView, ResearchSessionRecord, ResearchTaskRecord, ResearchTurnAccepted } from "@clew/capture-contracts";
import { apiJson, dismissOnboardingIfNeeded, pairAndOpen, releaseE2eGate } from "./helpers";

const startPath = "/v1/research-sessions/first-turn";

async function post<Result>(page: Page, path: string, data: object): Promise<Result> {
  const response = await page.request.post(path, { headers: { "Idempotency-Key": randomUUID() }, data });
  expect(response.ok(), await response.text()).toBeTruthy();
  return response.json();
}

for (const scope of ["独立会话", "同会话子节点"]) {
  test(`${scope}并行生成：切换不串卡，停止只作用于屏幕上的回答`, async ({ page }) => {
    await pairAndOpen(page, "/research/new");
    await dismissOnboardingIfNeeded(page);
    const parent = scope === "同会话子节点" ? await post<ResearchTurnAccepted>(page, startPath, { content: "用来创建两个子节点的共同来源" }) : undefined;
    if (parent) await expect.poll(async () => (await apiJson<ResearchTaskRecord>(page, `/v1/research-tasks/${parent.task.id}`)).status).toBe("completed");
    const start = async (topic: string) => {
      const question = { content: `E2E 隔离：${topic}`, webSearchMode: "off" };
      if (!parent) return post<ResearchTurnAccepted>(page, startPath, question);
      return (await post<ExplicitResearchChildAccepted>(page, `/v1/research-nodes/${parent.session.id}/children`,
        { source: { kind: "direct" }, firstQuestion: question })).firstTurn!;
    };
    const [nba, math] = await Promise.all([start("NBA"), start("数学")]);
    expect(nba.task.nodeId).not.toBe(math.task.nodeId);
    const go = async (nodeId: string) => {
      if (parent) {
        const treeNode = page.locator(`.mini-tree [data-tree-node-id="${nodeId}"]`);
        await expect(treeNode).toBeVisible();
        await treeNode.click();
        await page.mouse.move(10, 10);
        await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
        return;
      }
      await page.locator(`a[href="/nodes/${nodeId}"]`).first().click();
    };
    const cards = page.locator(".folder-card--active .direct-message--assistant");
    const streams: string[] = [];
    page.on("request", request => {
      const match = new URL(request.url()).pathname.match(/^\/v1\/research-tasks\/([^/]+)\/events$/);
      if (match) streams.push(match[1]);
    });
    let releasedNba = false;
    try {
      await page.goto(`/nodes/${nba.task.nodeId}`);
      await expect(cards).toHaveText(/正在回答NBA/);
      await expect.poll(() => streams.includes(nba.task.id)).toBe(true);
      for (const target of [math, nba, math]) {
        const since = streams.length;
        await go(target.task.nodeId!);
        await expect(cards).toHaveCount(1);
        await expect(cards).toHaveAttribute("data-message-id", target.outputMessage.id);
        await expect.poll(() => streams.slice(since)).toContain(target.task.id);
        expect(streams.slice(since)).not.toContain(target === math ? nba.task.id : math.task.id);
      }
      const stop = page.waitForResponse(response => response.url().endsWith(`/v1/research-tasks/${math.task.id}/stop`) && response.request().method() === "POST");
      await cards.getByRole("button", { name: "停止生成", exact: true }).click();
      const stopped = await stop;
      expect(stopped.status()).toBe(200);
      expect(stopped.request().postDataJSON()).toEqual({ generationAttempt: 1 });
      expect((await stopped.json()).status).toBe("stopped");
      expect((await apiJson<ResearchTaskRecord>(page, `/v1/research-tasks/${nba.task.id}`)).status).toBe("streaming");
      await releaseE2eGate(page, "isolation-nba");
      releasedNba = true;
      await expect.poll(async () => (await apiJson<ResearchTaskRecord>(page, `/v1/research-tasks/${nba.task.id}`)).status).toBe("completed");
      await expect(cards).toHaveCount(1);
      await expect(cards).toHaveAttribute("data-message-id", math.outputMessage.id);
      await page.reload();
      await expect(cards).toHaveCount(1);
      await expect(cards).not.toContainText("NBA");
      await go(nba.task.nodeId!);
      await expect(cards).toContainText("NBA回答完成");
    } finally {
      if (!releasedNba) await releaseE2eGate(page, "isolation-nba");
      await releaseE2eGate(page, "isolation-math");
    }
  });
}

test("旧停止请求晚于重新生成到达：不停止新一轮，页面恢复实际进度", async ({ page }) => {
  await pairAndOpen(page, "/research/new");
  await dismissOnboardingIfNeeded(page);
  const turn = await post<ResearchTurnAccepted>(page, startPath, { content: "E2E 隔离：NBA" });
  const taskPath = `/v1/research-tasks/${turn.task.id}`;
  const viewPath = `/v1/research-nodes/${turn.session.id}`;
  let forward!: () => void;
  const delayed = new Promise<void>(resolve => { forward = resolve; });
  await page.route(`**${taskPath}/stop`, async route => { await delayed; await route.continue(); });
  await page.goto(`/nodes/${turn.session.id}`);
  const card = page.locator(".folder-card--active .direct-message--assistant");
  await expect(card).toContainText("正在回答NBA");
  const pending = page.waitForRequest(request => request.url().endsWith(taskPath + "/stop"));
  await card.getByRole("button", { name: "停止生成", exact: true }).click();
  expect((await pending).postDataJSON()).toEqual({ generationAttempt: 1 });
  await releaseE2eGate(page, "isolation-nba");
  await expect.poll(async () => (await apiJson<ResearchTaskRecord>(page, taskPath)).status).toBe("completed");
  const next = await post<ResearchTaskRecord>(page, taskPath + "/regenerate", {});
  expect(next.generationAttempt).toBe(2);
  try {
    await expect.poll(async () => (await apiJson<ResearchNodeView>(page, viewPath)).messages.find(message => message.id === turn.outputMessage.id)?.content).toContain("正在回答NBA");
    const rejected = page.waitForResponse(response => response.url().endsWith(taskPath + "/stop"));
    const refreshed = page.waitForResponse(async response => response.url().endsWith(viewPath) && (await response.json()).tasks[0].generationAttempt === 2);
    forward();
    expect((await rejected).status()).toBe(409);
    expect((await (await refreshed).json()).tasks[0].status).toBe("streaming");
    await expect(card.getByRole("button", { name: "停止生成", exact: true })).toBeVisible();
  } finally { forward(); await releaseE2eGate(page, "isolation-nba"); }
  await expect(card).toContainText("NBA回答完成");
  await expect.poll(async () => (await apiJson<ResearchTaskRecord>(page, taskPath)).status).toBe("completed");
});

test("首问提交成功却未收到回执：刷新后重试同一任务，迟到确认不改变后来选择的页面", async ({ page }) => {
  await pairAndOpen(page, "/research/new");
  await dismissOnboardingIfNeeded(page);
  const other = await post<ResearchSessionRecord>(page, "/v1/research-sessions", { title: "不应被切走的会话" });
  const receipts: ResearchTurnAccepted[] = [];
  const keys: string[] = [];
  let release!: () => void;
  const delayed = new Promise<void>(resolve => { release = resolve; });
  await page.route(`**${startPath}`, async route => {
    const saved = await route.fetch();
    expect(saved.status()).toBe(201);
    receipts.push(await saved.json());
    keys.push(route.request().headers()["idempotency-key"]);
    if (receipts.length === 1) return route.abort("failed");
    await delayed;
    await route.fulfill({ response: saved });
  });
  try {
    const input = page.getByLabel("输入消息");
    await input.fill("只提交这一次首问");
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await expect(page.getByRole("alert")).toContainText("无法连接 Clew 服务");
    await page.reload();
    await expect(input).toHaveValue("只提交这一次首问");
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await expect.poll(() => receipts.length).toBe(2);
    expect(keys[1]).toBe(keys[0]);
    expect(receipts[1].task.id).toBe(receipts[0].task.id);
    await page.locator(`a[href="/nodes/${other.id}"]`).first().click();
    await expect(page.getByRole("heading", { name: other.title })).toBeVisible();
    const acknowledged = page.waitForResponse(response => response.url().endsWith(startPath));
    release();
    await acknowledged;
    const saved = await apiJson<ResearchNodeView>(page, `/v1/research-nodes/${receipts[0].session.id}`);
    expect(saved.tasks.map(task => task.id)).toEqual([receipts[0].task.id]);
    expect(saved.messages.map(message => message.id)).toEqual([receipts[0].inputMessage.id, receipts[0].outputMessage.id]);
    await expect(page).toHaveURL(new RegExp(`/nodes/${other.id}$`));
    await expect(page.locator(".direct-message")).toHaveCount(0);
  } finally { release(); }
});
