import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  CaptureService,
  DIRECT_CHAT_CORE_PROMPT,
  DIRECT_CHAT_TOOL_DESCRIPTORS,
  LocalAuth,
  MemoryStore,
  SqliteStore,
  createApiServer,
  resolveProcessToolDescriptor,
} from "@clew/api";
import { OFFICIAL_MODEL_PRICE_CATALOG } from "../apps/api/dist/website/price-catalog.js";
import { projectCurrentSearchUnits } from "../apps/api/dist/semantic-search/projector.js";
import {
  researchBodyVersionId,
  type ForkResearchNodeAccepted,
  type ResearchGraphObservation,
  type ResearchNodeDeletionPreview,
  type ResearchNodeView,
  type ResearchTurnAccepted,
  type SyncForkResult,
} from "@clew/capture-contracts";
import {
  BUILTIN_PROVIDER_DEFINITIONS,
  ModelGateway,
  aiSdkThinkingProviderOptions,
  resolveThinkingCapability,
  type ModelProvider,
  type ModelProviderRequest,
} from "@clew/model-gateway";

test("Claude 5.5/5.2 and Gemini 4/3.x enforce strict native thinking protocols and pricing catalog entries", () => {
  const claudeSonnet = resolveThinkingCapability({ providerId: "anthropic", apiMode: "anthropic_messages", baseUrl: "https://api.anthropic.com", model: "claude-sonnet-5-5" });
  assert.equal(claudeSonnet.protocol, "anthropic_adaptive");
  const claudeOpts = aiSdkThinkingProviderOptions({ value: "high", capability: claudeSonnet }) as { anthropic?: Record<string, unknown> };
  assert.deepEqual(claudeOpts.anthropic?.thinking, { type: "adaptive", display: "summarized" });
  assert.equal(claudeOpts.anthropic?.effort, "high");
  assert.equal("budgetTokens" in ((claudeOpts.anthropic?.thinking as Record<string, unknown>) ?? {}), false);
  assert.equal("budget_tokens" in ((claudeOpts.anthropic?.thinking as Record<string, unknown>) ?? {}), false);

  const geminiArgon = resolveThinkingCapability({ providerId: "gemini", apiMode: "gemini_generate_content", baseUrl: "https://generativelanguage.googleapis.com", model: "gemini-4-argon" });
  assert.equal(geminiArgon.protocol, "gemini_level");
  const geminiOpts = aiSdkThinkingProviderOptions({ value: "xhigh", capability: geminiArgon }) as { google?: { thinkingConfig?: Record<string, unknown> } };
  assert.equal(geminiOpts.google?.thinkingConfig?.thinkingLevel, "xhigh");
  assert.equal(geminiOpts.google?.thinkingConfig?.includeThoughts, true);
  assert.equal("thinkingBudget" in (geminiOpts.google?.thinkingConfig ?? {}), false);

  const geminiFlash = resolveThinkingCapability({ providerId: "gemini", apiMode: "gemini_generate_content", baseUrl: "https://generativelanguage.googleapis.com", model: "gemini-3.8-flash" });
  assert.equal(geminiFlash.protocol, "gemini_level");
  const geminiMinimal = aiSdkThinkingProviderOptions({ value: "minimal", capability: geminiFlash }) as { google?: { thinkingConfig?: Record<string, unknown> } };
  assert.equal(geminiMinimal.google?.thinkingConfig?.thinkingLevel, "minimal");

  // Builtin catalog & official website price catalog both include Anthropic Claude 5.5/5.2 & Gemini 4/3.x.
  const anthropicDef = BUILTIN_PROVIDER_DEFINITIONS.find((def) => def.id === "anthropic");
  assert.ok(anthropicDef);
  const modelIds = anthropicDef.models ?? [];
  assert.ok(modelIds.includes("claude-sonnet-5-5"));
  assert.ok(modelIds.includes("claude-opus-5-5"));
  assert.ok(modelIds.includes("claude-fable-5-2"));
  assert.ok(modelIds.includes("claude-haiku-5-5"));
  assert.ok(anthropicDef.pricing?.["claude-sonnet-5-5"]?.cacheWrite5mPerMillion);

  const priceKey = (p: string, m: string) => OFFICIAL_MODEL_PRICE_CATALOG.find((e) => e.providerId === p && e.modelId === m);
  assert.ok(priceKey("anthropic", "claude-sonnet-5-5"));
  assert.ok(priceKey("anthropic", "claude-opus-5-5"));
  assert.ok(priceKey("anthropic", "claude-fable-5-2"));
  assert.ok(priceKey("anthropic", "claude-haiku-5-5"));
  assert.ok(priceKey("gemini", "gemini-4-argon"));
  assert.ok(priceKey("gemini", "gemini-3.8-flash"));
});

test("native multi-hop tool loop demotes optimistic text to commentary, invokes search_my_knowledge, and falls back gracefully on tools_unsupported", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "clew-t1-tools-"));
  const store = new MemoryStore();
  await store.init();
  t.after(async () => {
    store.close();
    await rm(root, { recursive: true, force: true });
  });

  // Seed one completed turn and one brain cloud knowledge item so search_my_knowledge returns it in milliseconds.
  const now = new Date().toISOString();
  const seedSession = await store.createResearchSession(
    { id: "seed-sess", title: "缓存架构", status: "active", isFavorite: false, createdAt: now, updatedAt: now },
    randomUUID(),
  );
  const seedUserText = "KV Cache 怎么保持高命中？";
  const seedAssistantText = "保持系统提示词与工具定义跨轮静态不变。";
  await store.createResearchTurn(
    seedSession,
    { id: "u-seed", sessionId: "seed-sess", nodeId: "seed-sess", role: "user", content: seedUserText, status: "completed", createdAt: now, updatedAt: now },
    { id: "a-seed", sessionId: "seed-sess", nodeId: "seed-sess", role: "assistant", content: seedAssistantText, status: "completed", createdAt: now, updatedAt: now },
    { id: "t-seed", sessionId: "seed-sess", nodeId: "seed-sess", inputMessageId: "u-seed", outputMessageId: "a-seed", idempotencyKey: randomUUID(), status: "completed", retryable: false, promptVersion: "direct-chat-v20-static-prefix", createdAt: now, updatedAt: now },
  );
  store.memory.enqueue({
    id: "mem-task-1",
    status: "queued",
    promptVersion: "v1",
    createdAt: now,
    updatedAt: now,
    source: {
      sessionId: "seed-sess",
      nodeId: "seed-sess",
      assistantMessageId: "a-seed",
      assistantVersion: researchBodyVersionId("a-seed", seedAssistantText),
      assistantUpdatedAt: now,
      userMessageId: "u-seed",
      userVersion: researchBodyVersionId("u-seed", seedUserText),
      userUpdatedAt: now,
    },
  });
  store.memory.claim("mem-task-1");
  store.memory.finish("mem-task-1", [{ title: "KV Cache 静态前缀", summary: "系统提示词和工具定义跨轮保持字节不变可最大化缓存命中。" }], 1);
  assert.equal(store.memory.list().length, 1);

  const requests: ModelProviderRequest[] = [];
  let mode: "multi_hop" | "weak_endpoint" = "multi_hop";
  let hop = 0;

  const provider: ModelProvider = {
    name: "t1-mock",
    async complete() {
      return { content: "{}", model: "t1-model", finishReason: "stop" };
    },
    async *completeStream(request) {
      requests.push(request);
      if (mode === "weak_endpoint") {
        if (request.tools?.length) {
          const err = new Error("Custom endpoint does not support function calling tools") as Error & { code?: string };
          err.code = "tools_unsupported";
          throw err;
        }
        yield { type: "delta", text: "基础对话降级回答成功。" };
        yield { type: "done", model: "t1-model", finishReason: "stop", usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 } };
        return;
      }

      hop += 1;
      if (hop === 1) {
        yield { type: "reasoning", text: "先查一下用户脑云中关于 KV Cache 的笔记。" };
        yield { type: "delta", text: "我先查阅一下你脑云中已掌握的 KV Cache 笔记。" };
        yield { type: "tool_call", toolCallId: "call-kb-1", toolName: "search_my_knowledge", args: { query: "KV Cache" } };
        yield {
          type: "done",
          model: "t1-model",
          finishReason: "tool_calls",
          usage: { inputTokens: 200, outputTokens: 30, totalTokens: 230, inputCacheHitTokens: 120, inputCacheMissTokens: 80 },
        };
        return;
      }
      // Verify append-only tool loop: assistant(toolCalls) + tool(result) appended at tail, System unchanged!
      const chatMsgs = request.chatMessages ?? [];
      assert.equal(chatMsgs[0]?.content, DIRECT_CHAT_CORE_PROMPT);
      const toolResultMsg = chatMsgs.find((m) => m.role === "tool");
      assert.ok(toolResultMsg?.content.includes("KV Cache 静态前缀"));
      yield { type: "delta", text: "结合你的脑云笔记，保持系统提示词和工具定义跨轮静态不变即可最大化 KV Cache 命中。" };
      yield {
        type: "done",
        model: "t1-model",
        finishReason: "stop",
        usage: { inputTokens: 320, outputTokens: 45, totalTokens: 365, inputCacheHitTokens: 200, inputCacheMissTokens: 120 },
      };
    },
  };

  const gateway = new ModelGateway(provider, { model: "t1-model" });
  const service = new CaptureService(store, root, gateway, {
    autoRunResearchTasks: false,
    autoRunRecentOrganization: false,
  });

  const session = await service.research.createSession("KV Cache 改造", randomUUID());
  const turn1 = await service.research.submitMessageToNode(session.id, "KV Cache 怎么保持高命中？", randomUUID());
  await service.research.processTask(turn1.task.id);

  assert.equal(store.getResearchTask(turn1.task.id)?.status, "completed");
  const msg1 = store.getResearchMessage(turn1.outputMessage.id)!;
  assert.equal(msg1.content, "结合你的脑云笔记，保持系统提示词和工具定义跨轮静态不变即可最大化 KV Cache 命中。");
  assert.deepEqual(
    msg1.processSteps?.map((s) => s.kind),
    ["reasoning", "commentary", "tool_call", "tool_result"],
  );
  assert.equal(msg1.processSteps?.[1]?.kind === "commentary" ? msg1.processSteps[1].text : "", "我先查阅一下你脑云中已掌握的 KV Cache 笔记。");
  const kbCall = msg1.processSteps?.[2];
  assert.ok(kbCall && kbCall.kind === "tool_call");
  assert.deepEqual(kbCall.display, {
    category: "knowledge",
    icon: "sparkles",
    activeLabel: "查阅脑云",
    completedLabel: "查阅脑云",
    detail: "KV Cache",
    unit: "条",
  });
  const kbResult = msg1.processSteps?.[3];
  assert.ok(kbResult && kbResult.kind === "tool_result");
  assert.deepEqual(kbResult.display, kbCall.display);
  assert.equal(DIRECT_CHAT_TOOL_DESCRIPTORS.web_search.icon, "globe");
  assert.equal(resolveProcessToolDescriptor("future_mcp_tool").category, "custom");
  assert.equal(resolveProcessToolDescriptor("future_mcp_tool").icon, "layers");

  // Multi-hop metering aggregated onto the single answer receipt.
  const view1 = await service.getResearchNodeView(session.id);
  const receipt1 = view1.answerReceipts?.[msg1.id];
  assert.ok(receipt1);
  assert.equal(receipt1.calls.length, 2);
  assert.equal(receipt1.inputTokens, 520);
  assert.equal(receipt1.cacheHitTokens, 320);

  // Weak custom endpoint fallback: strips tools transparently and persists toolsDegradedNotice.
  mode = "weak_endpoint";
  const turn2 = await service.research.submitMessageToNode(session.id, "继续追问一下", randomUUID());
  await service.research.processTask(turn2.task.id);

  const msg2 = store.getResearchMessage(turn2.outputMessage.id)!;
  assert.equal(store.getResearchTask(turn2.task.id)?.status, "completed");
  assert.equal(msg2.content, "基础对话降级回答成功。");
  assert.ok(msg2.toolsDegradedNotice && msg2.toolsDegradedNotice.includes("工具"));
});

test("Fork lifecycle: HTTP create, read-only prefix isolation, drift + manual sync, deletion grouping, and locked /v1/research-map contract", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "clew-t1-fork-"));
  const dbPath = join(root, "clew.sqlite");
  const store = new SqliteStore(dbPath);
  await store.init();
  const auth = new LocalAuth(store);
  const token = await auth.createBrowserSession();

  let replySeq = 0;
  const gateway = new ModelGateway(
    {
      name: "fork-mock",
      async complete() {
        return { content: "{}", model: "fork-model", finishReason: "stop" };
      },
      async *completeStream() {
        replySeq += 1;
        yield { type: "delta", text: `回答版本 ${replySeq}：包含清晰结论。` };
        yield { type: "done", model: "fork-model", finishReason: "stop" };
      },
    },
    { model: "fork-model" },
  );

  const service = new CaptureService(store, root, gateway, {
    autoRunResearchTasks: false,
    autoRunRecentOrganization: false,
  });
  const server = createApiServer(service, auth);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await service.shutdown();
    store.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  // 1. Create root session and complete 2 turns.
  const session = await (await fetch(`${base}/v1/research-sessions`, {
    method: "POST",
    headers: { ...headers, "Idempotency-Key": randomUUID() },
    body: JSON.stringify({ title: "主线讨论" }),
  })).json() as { id: string };

  const t1 = await (await fetch(`${base}/v1/research-nodes/${session.id}/messages`, {
    method: "POST",
    headers: { ...headers, "Idempotency-Key": randomUUID() },
    body: JSON.stringify({ content: "第一轮提问", webSearchMode: "off" }),
  })).json() as ResearchTurnAccepted;
  await service.research.processTask(t1.task.id);

  const t2 = await (await fetch(`${base}/v1/research-nodes/${session.id}/messages`, {
    method: "POST",
    headers: { ...headers, "Idempotency-Key": randomUUID() },
    body: JSON.stringify({ content: "第二轮提问", webSearchMode: "off" }),
  })).json() as ResearchTurnAccepted;
  await service.research.processTask(t2.task.id);

  // 2. Fork from Turn 1 via HTTP POST /v1/research-nodes/:nodeId/fork (idempotent).
  const forkKey = randomUUID();
  const forkRes = await fetch(`${base}/v1/research-nodes/${session.id}/fork`, {
    method: "POST",
    headers: { ...headers, "Idempotency-Key": forkKey },
    body: JSON.stringify({ sourceMessageId: t1.outputMessage.id }),
  });
  assert.equal(forkRes.status, 201);
  const forked = await forkRes.json() as ForkResearchNodeAccepted;
  assert.equal(forked.node.nodeKind, "fork");
  assert.equal(forked.node.parentNodeId, session.id);
  assert.equal(forked.node.forkOrigin?.sourceMessageId, t1.outputMessage.id);
  assert.equal(forked.node.forkOrigin?.forkedTurnCount, 1);
  assert.equal(forked.inheritedMessages.length, 2);
  assert.ok(forked.inheritedMessages.every((m) => m.isInheritedPrefix === true));

  // Empty Fork before its own first question uses clean default label "未命名分支" (no parent title leakage).
  const initialMap = await (await fetch(`${base}/v1/research-map`, { headers })).json() as ResearchGraphObservation;
  assert.deepEqual(initialMap.appliedRelationshipKinds, ["parent-child", "fork"]);
  assert.equal(initialMap.nodes.find((n) => n.node.id === forked.node.id)?.label, "未命名分支");
  const initialForkUnits = projectCurrentSearchUnits(store).filter((u: { nodeId: string }) => u.nodeId === forked.node.id);
  assert.equal(initialForkUnits.some((u: { searchText: string }) => u.searchText.includes("主线讨论")), false, "empty fork default title must not echo parent title");

  // Idempotent replay returns identical Fork node.
  const replayRes = await fetch(`${base}/v1/research-nodes/${session.id}/fork`, {
    method: "POST",
    headers: { ...headers, "Idempotency-Key": forkKey },
    body: JSON.stringify({ sourceMessageId: t1.outputMessage.id }),
  });
  assert.equal(replayRes.status, 201);
  assert.equal(((await replayRes.json()) as ForkResearchNodeAccepted).node.id, forked.node.id);

  // 3. Submit Fork's own question and verify read-only prefix isolation!
  const forkTurn = await (await fetch(`${base}/v1/research-nodes/${forked.node.id}/messages`, {
    method: "POST",
    headers: { ...headers, "Idempotency-Key": randomUUID() },
    body: JSON.stringify({ content: "分支新方向的提问", webSearchMode: "off" }),
  })).json() as ResearchTurnAccepted;
  await service.research.processTask(forkTurn.task.id);

  const forkView = await (await fetch(`${base}/v1/research-nodes/${forked.node.id}`, { headers })).json() as ResearchNodeView;
  assert.equal(forkView.forkSourceStatus, "current");
  assert.equal(forkView.messages.length, 4);
  assert.deepEqual(forkView.messages.map((m) => Boolean(m.isInheritedPrefix)), [true, true, false, false]);
  // Inherited assistant message MUST NOT have termDetections, slices, bodyVersions, or answerReceipts!
  const inheritedAssistant = forkView.messages[1]!;
  assert.equal(forkView.termDetections?.[inheritedAssistant.id], undefined);
  assert.equal(forkView.slices?.[inheritedAssistant.id], undefined);
  assert.equal(forkView.bodyVersions?.[inheritedAssistant.id], undefined);
  assert.equal(forkView.answerReceipts?.[inheritedAssistant.id], undefined);
  assert.ok(forkView.bodyVersions?.[forkTurn.outputMessage.id]);

  // Search projector MUST exclude inherited prefix messages from Fork node (no duplicate hits).
  const projected = projectCurrentSearchUnits(store);
  const forkUnits = projected.filter((u: { nodeId: string; searchText: string }) => u.nodeId === forked.node.id);
  assert.equal(forkUnits.some((u: { searchText: string }) => u.searchText.includes("第一轮提问")), false, "inherited prefix user question must not be re-indexed");
  assert.equal(forkUnits.some((u: { searchText: string }) => u.searchText.includes("回答版本 1")), false, "inherited prefix assistant body must not be re-indexed");
  assert.equal(forkUnits.some((u: { searchText: string }) => u.searchText.includes("分支新方向的提问")), true, "fork own question must be indexed");

  // 4. Locked GET /v1/research-map Fork contract.
  const mapRes = await fetch(`${base}/v1/research-map`, { headers });
  assert.equal(mapRes.status, 200);
  const map = await mapRes.json() as ResearchGraphObservation;
  assert.ok(map.appliedRelationshipKinds.includes("fork"));
  const mapForkNode = map.nodes.find((n) => n.node.id === forked.node.id);
  assert.ok(mapForkNode);
  assert.equal(mapForkNode.nodeKind, "fork");
  assert.equal(mapForkNode.forkOrigin?.sourceMessageId, t1.outputMessage.id);
  const mapForkEdge = map.edges.find((e) => e.edge.toNodeId === forked.node.id);
  assert.equal(mapForkEdge?.edge.kind, "fork");
  assert.equal(mapForkEdge?.edge.forkMetadata?.forkedTurnCount, 1);

  // 5. Drift detection & manual sync (regenerate source turn 2 -> create fork from turn 2 -> regenerate turn 2 -> updated -> sync -> current).
  const forkFromT2 = await (await fetch(`${base}/v1/research-nodes/${session.id}/fork`, {
    method: "POST",
    headers: { ...headers, "Idempotency-Key": randomUUID() },
    body: JSON.stringify({ sourceMessageId: t2.outputMessage.id }),
  })).json() as ForkResearchNodeAccepted;

  // Add an own turn on forkFromT2 first so we also test ordering invariant after sync!
  const fork2Own = await (await fetch(`${base}/v1/research-nodes/${forkFromT2.node.id}/messages`, {
    method: "POST",
    headers: { ...headers, "Idempotency-Key": randomUUID() },
    body: JSON.stringify({ content: "分支二自己的问题", webSearchMode: "off" }),
  })).json() as ResearchTurnAccepted;
  await service.research.processTask(fork2Own.task.id);

  // Regenerate t2 on parent node -> triggers drift ("updated").
  await service.research.regenerateTask(t2.task.id);
  await service.research.processTask(t2.task.id);

  const driftedView = await (await fetch(`${base}/v1/research-nodes/${forkFromT2.node.id}`, { headers })).json() as ResearchNodeView;
  assert.equal(driftedView.forkSourceStatus, "updated");

  const syncRes = await fetch(`${base}/v1/research-nodes/${forkFromT2.node.id}/fork/sync`, { method: "POST", headers, body: "{}" });
  assert.equal(syncRes.status, 200);
  const synced = await syncRes.json() as SyncForkResult;
  assert.equal(synced.forkSourceStatus, "current");

  const afterSyncView = await (await fetch(`${base}/v1/research-nodes/${forkFromT2.node.id}`, { headers })).json() as ResearchNodeView;
  assert.equal(afterSyncView.forkSourceStatus, "current");
  // Ordering invariant: all 4 refreshed inherited prefix messages MUST strictly precede Fork's own 2 messages!
  assert.deepEqual(
    afterSyncView.messages.map((m) => Boolean(m.isInheritedPrefix)),
    [true, true, true, true, false, false],
  );
  assert.equal(afterSyncView.messages[3]!.content, store.getResearchMessage(t2.outputMessage.id)!.content);
  assert.equal(afterSyncView.messages[4]!.content, "分支二自己的问题");

  // 6. Deletion preview groups drilldownNodes vs forkNodes cleanly.
  const drilldown = await (await fetch(`${base}/v1/research-nodes/${forked.node.id}/children`, {
    method: "POST",
    headers: { ...headers, "Idempotency-Key": randomUUID() },
    body: JSON.stringify({ source: { kind: "direct" } }),
  })).json() as { node: { id: string } };
  const nestedFork = await (await fetch(`${base}/v1/research-nodes/${forked.node.id}/fork`, {
    method: "POST",
    headers: { ...headers, "Idempotency-Key": randomUUID() },
    body: JSON.stringify({ sourceMessageId: forkTurn.outputMessage.id }),
  })).json() as ForkResearchNodeAccepted;

  const delPreview = await (await fetch(`${base}/v1/research-nodes/${forked.node.id}/deletion-preview`, { headers })).json() as ResearchNodeDeletionPreview;
  assert.equal(delPreview.nodes.length, 3);
  assert.deepEqual(delPreview.drilldownNodes?.map((n) => n.id), [drilldown.node.id]);
  assert.deepEqual(delPreview.forkNodes?.map((n) => n.id), [nestedFork.node.id]);
});
