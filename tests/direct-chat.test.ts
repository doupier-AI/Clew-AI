import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import {
  ChatGptPlanHttpError,
  CodexProtocolError,
  ModelProviderAbortedError,
  ModelProviderHttpError,
  ModelProviderTimeoutError,
} from "@clew/model-gateway";
import { subscriptionAnswerFailure } from "../apps/api/dist/answer-errors.js";
import { activityReasonCode } from "../apps/api/dist/direct-chat.js";
import {
  DIRECT_CHAT_PROMPT_VERSION,
  MemoryStore,
  ResearchSessionService,
  directChatSystemPrompt,
  resolveDirectChatTimeContext,
  type ResearchGenerationProvider,
} from "@clew/api";

type DirectInput = Parameters<NonNullable<ResearchGenerationProvider["streamDirectChat"]>>[0];

async function harness(stream: (input: DirectInput) => AsyncIterable<string>, options: { onTaskCompleted?: (task: import("@clew/capture-contracts").ResearchTaskRecord) => void | Promise<void> } = {}) {
  const store = new MemoryStore();
  await store.init();
  const forbidden: string[] = [];
  const provider: ResearchGenerationProvider = {
    provider: "direct-test",
    model: "mimo-test",
    supportsNativeWebSearch: true,
    async resolveTaskRoute() {
      return { provider: "direct-test", model: "mimo-test", thinkingEnabled: false, nativeWebSearchSupported: true };
    },
    async *generate() { forbidden.push("generate"); yield "legacy"; },
    streamDirectChat: stream,
  };
  const service = new ResearchSessionService(store, { provider, autoRunTasks: false, ...options });
  return { store, service, provider, forbidden, close: () => store.close() };
}

async function submit(service: ResearchSessionService, sessionId: string, content: string, key = randomUUID()) {
  return service.submitMessageToNode(sessionId, content, key, { webSearchMode: "off", thinkingEnabled: true });
}

async function submitOnline(service: ResearchSessionService, sessionId: string, content: string, key = randomUUID()) {
  return service.submitMessageToNode(sessionId, content, key, { webSearchMode: "required", thinkingEnabled: false });
}

async function saveReadyMaterial(store: MemoryStore, sessionId: string, content: string, fileName = "材料.txt") {
  const now = new Date().toISOString();
  const attachmentId = randomUUID();
  const taskId = randomUUID();
  const snapshotId = randomUUID();
  await store.createResearchImport({
    id: attachmentId, sessionId, fileName, mimeType: "text/plain", size: Buffer.byteLength(content), checksum: "test",
    status: "processing", importTaskId: taskId, createdAt: now, updatedAt: now,
  }, {
    id: taskId, sessionId, attachmentId, idempotencyKey: randomUUID(), status: "queued",
    progress: { phase: "queued", completedUnits: 0, totalUnits: 1 }, retryable: false, createdAt: now, updatedAt: now,
  }, `${attachmentId}.txt`);
  store.claimResearchImportTask(taskId);
  await store.completeResearchImport(taskId, {
    id: snapshotId, sessionId, attachmentId, mimeType: "text/plain", title: fileName, createdAt: now,
    blocks: [{ id: randomUUID(), ordinal: 0, text: content, anchor: { kind: "text", startLine: 1, endLine: 1, exact: content } }],
  });
  return { attachmentId, snapshotId };
}

test("direct chat atomically persists input, placeholder and queued task before any model call; idempotency reuses them", async (t) => {
  let calls = 0;
  const h = await harness(async function* () { calls += 1; yield "ok"; });
  t.after(h.close);
  const session = await h.service.createSession(undefined, randomUUID());
  const key = randomUUID();
  const first = await submit(h.service, session.id, "hello", key);

  assert.equal(calls, 0);
  assert.equal(first.task.status, "queued");
  assert.equal(first.task.promptVersion, DIRECT_CHAT_PROMPT_VERSION);
  assert.equal(first.task.webSearchMode, "off");
  assert.equal(first.task.thinkingEnabled, false);
  assert.deepEqual(h.store.listResearchMessages(session.id).map(({ role, content, status }) => ({ role, content, status })), [
    { role: "user", content: "hello", status: "completed" },
    { role: "assistant", content: "", status: "pending" },
  ]);

  const repeated = await submit(h.service, session.id, "hello", key);
  assert.equal(repeated.task.id, first.task.id);
  await assert.rejects(submit(h.service, session.id, "changed question", key), { code: "idempotency_key_conflict" });
  assert.equal(h.store.listResearchMessages(session.id).length, 2);
});

test("direct chat invokes post-completion discovery only after the answer is durably completed", async (t) => {
  const observed: Array<{ taskStatus: string; messageStatus?: string }> = [];
  let h: Awaited<ReturnType<typeof harness>>;
  h = await harness(async function* () { yield "稳定回答"; }, {
    onTaskCompleted(task) {
      observed.push({ taskStatus: task.status, messageStatus: h.store.getResearchMessage(task.outputMessageId)?.status });
    },
  });
  t.after(h.close);
  const session = await h.service.createSession(undefined, randomUUID());
  const accepted = await submit(h.service, session.id, "开始发现");
  await h.service.processTask(accepted.task.id);
  assert.deepEqual(observed, [{ taskStatus: "completed", messageStatus: "completed" }]);
});

test("direct-chat keeps static system prompt and freezes submission time per user turn", () => {
  const timeContext = resolveDirectChatTimeContext({
    createdAt: "2026-09-04T01:02:03.000Z",
    executionIntent: { frozenAt: "2026-09-04T01:02:03.000Z" },
  } as never, "Asia/Hong_Kong");
  assert.deepEqual(timeContext, {
    frozenAt: "2026-09-04T01:02:03.000Z",
    timeZone: "Asia/Hong_Kong",
    date: "2026-09-04",
    dateTime: "2026-09-04 09:02:03",
  });

  const system = directChatSystemPrompt();
  assert.doesNotMatch(system, /2026-09-04 09:02:03|Asia\/Hong_Kong/);
  assert.match(system, /不要凭训练截止日期猜测/);
  assert.match(system, /绝对日期/);
});

test("missing model configuration still persists the complete turn atomically and fails retryably", async (t) => {
  const store = new MemoryStore();
  await store.init();
  t.after(() => store.close());
  const service = new ResearchSessionService(store, { autoRunTasks: false });
  const session = await service.createSession(undefined, randomUUID());
  const accepted = await service.submitMessageToNode(session.id, "save before configuration", randomUUID());
  assert.equal(accepted.task.status, "queued");
  assert.equal(store.listResearchMessages(session.id).length, 2);
  await service.processTask(accepted.task.id);
  assert.equal(store.getResearchTask(accepted.task.id)?.status, "failed");
  assert.equal(store.getResearchTask(accepted.task.id)?.retryable, true);
  assert.equal(store.getResearchMessage(accepted.inputMessage.id)?.content, "save before configuration");
});

test("activity persistence validates the current attempt, running state, safe counters, and exact whitelist", async (t) => {
  const h = await harness(async function* () { yield "unused"; });
  t.after(h.close);
  const session = await h.service.createSession(undefined, randomUUID());
  const turn = await submit(h.service, session.id, "activity boundary");
  const claimed = h.store.claimResearchTask(turn.task.id, "direct-test", "mimo-test", DIRECT_CHAT_PROMPT_VERSION)!;
  const base = {
    stage: "requesting_model",
    status: "started",
    generationAttempt: claimed.generationAttempt ?? 1,
    route: "disabled",
    usedFallback: false,
    callCount: 0,
    sourceCount: 0,
    elapsedMs: 0,
  } as const;

  await assert.rejects(h.store.appendDirectChatActivity(claimed.id, { ...base, stage: "invented", secret: "query payload" } as never), /stage/);
  await assert.rejects(h.store.appendDirectChatActivity(claimed.id, { ...base, generationAttempt: 99 } as never), /generation attempt/);
  await assert.rejects(h.store.appendDirectChatActivity(claimed.id, { ...base, callCount: -1 } as never), /callCount/);
  await assert.rejects(h.store.appendDirectChatActivity(claimed.id, { ...base, sourceCount: Number.MAX_SAFE_INTEGER + 1 } as never), /sourceCount/);
  await assert.rejects(h.store.appendDirectChatActivity(claimed.id, { ...base, elapsedMs: -1 } as never), /elapsedMs/);
  await assert.rejects(h.store.appendDirectChatActivity(claimed.id, { ...base, elapsedMs: 0.5 } as never), /elapsedMs/);
  await assert.rejects(h.store.appendDirectChatActivity(claimed.id, { ...base, status: "invented" } as never), /status/);
  await assert.rejects(h.store.appendDirectChatActivity(claimed.id, { ...base, status: "failed" } as never), /reason code/);
  await assert.rejects(h.store.appendDirectChatActivity(claimed.id, { ...base, reasonCode: "provider_error" } as never), /cannot contain a reason code/);

  await h.store.appendDirectChatActivity(claimed.id, { ...base, secret: "query payload" } as never);
  const persisted = h.store.listResearchTaskEvents(claimed.id).at(-1);
  assert.equal(persisted?.type, "activity");
  assert.doesNotMatch(JSON.stringify(persisted), /secret|query payload/);
  await h.store.appendDirectChatActivity(claimed.id, { ...base, status: "completed", elapsedMs: 1 });
  const source = { nodeId: session.id, messageId: turn.outputMessage.id, title: "来源标题", bodyVersionId: "body-test" };
  await h.store.appendDirectChatActivity(claimed.id, { ...base, stage: "calling_tool", context: {
    summary: "原文足以说明当前问题。", sources: [{ ...source, query: "private source query" }], reasoning: "private reasoning",
  } } as never);
  const projectedContext = h.service.getTask(claimed.id).activityEvents?.at(-1)?.context;
  assert.deepEqual(projectedContext, { summary: "原文足以说明当前问题。", sources: [source] });
  assert.doesNotMatch(JSON.stringify(h.store.listResearchTaskEvents(claimed.id).at(-1)), /private source query|private reasoning/);
  await h.store.appendDirectChatActivity(claimed.id, { ...base, stage: "calling_tool", status: "completed", elapsedMs: 2 });
  await h.store.completeResearchTask(claimed.id);
  await assert.rejects(h.store.appendDirectChatActivity(claimed.id, base), /running task/);
});

test("direct chat preserves delta order exactly, persists refresh state and bypasses every legacy stage", async (t) => {
  const h = await harness(async function* (input) {
    assert.equal(input.messages.length, 1);
    assert.equal(input.messages[0]?.role, "user");
    assert.ok(input.messages[0]?.content.startsWith("按原样流式"));
    assert.match(input.messages[0]?.content ?? "", /\[提交时间：[^\]]+\]$/);
    yield "A";
    yield "\n";
    yield "B";
    input.onDone({ finishReason: "stop" });
  });
  t.after(h.close);
  const session = await h.service.createSession(undefined, randomUUID());
  const turn = await submit(h.service, session.id, "按原样流式");
  await h.service.processTask(turn.task.id);

  const task = h.store.getResearchTask(turn.task.id)!;
  const message = h.store.getResearchMessage(turn.outputMessage.id)!;
  assert.equal(task.status, "completed");
  assert.equal(message.content, "A\nB");
  assert.equal(message.status, "completed");
  assert.deepEqual(h.store.listResearchTaskEvents(task.id).map((event) => event.type).filter((type) => type !== "activity"), ["completed"]);
  assert.deepEqual(h.service.getTask(task.id).activityEvents?.map(({ stage, status, route }) => ({ stage, status, route })), [
    { stage: "requesting_model", status: "started", route: "disabled" },
    { stage: "requesting_model", status: "completed", route: "disabled" },
    { stage: "generating_answer", status: "started", route: "disabled" },
    { stage: "generating_answer", status: "completed", route: "disabled" },
  ]);
  assert.deepEqual(h.forbidden, []);
  assert.equal(h.service.getSession(session.id).messages.at(-1)?.content, "A\nB");
  assert.equal(task.executionEvents?.length ?? 0, 0);
  assert.equal(task.answerPlanSnapshot, undefined);
  assert.equal(task.contextAssemblySnapshot, undefined);
});

test("a queued task keeps its submitted provider identity when the active provider changes before execution", async (t) => {
  const store = new MemoryStore();
  await store.init();
  t.after(() => store.close());
  const oldProvider: ResearchGenerationProvider = {
    provider: "openai",
    model: "old/model",
    async resolveTaskRoute() { return { provider: "openai", model: "old/model", thinkingEnabled: false, webSearchRoute: "provider_native" }; },
    async *generate() { throw new Error("legacy path must not run"); },
    async *streamDirectChat() { throw new Error("submitted wrapper should be replaceable without changing the frozen identity"); },
  };
  const service = new ResearchSessionService(store, { provider: oldProvider, autoRunTasks: false });
  const session = await service.createSession(undefined, randomUUID());
  const turn = await submit(service, session.id, "freeze the submitted profile");
  assert.equal(turn.task.provider, "openai");
  assert.equal(turn.task.model, "old/model");

  service.setProvider({
    provider: "deepseek",
    model: "new-model",
    async resolveTaskRoute() { return { provider: "deepseek", model: "new-model", thinkingEnabled: false, webSearchRoute: "provider_native" }; },
    async *generate() { throw new Error("legacy path must not run"); },
    async *streamDirectChat(input) {
      assert.equal(input.task.executionIntent?.model.provider, "openai");
      assert.equal(input.task.executionIntent?.model.model, "old/model");
      yield "frozen response";
      input.onDone({ model: "old/model", finishReason: "stop" });
    },
  });
  await service.processTask(turn.task.id);
  const completed = store.getResearchTask(turn.task.id)!;
  assert.equal(completed.completionMetadata?.provider, "openai");
  assert.equal(completed.completionMetadata?.model, "old/model");
  assert.equal(completed.completionMetadata?.accessChannel, "direct");
  assert.equal(completed.completionMetadata?.webSearchRoute, "disabled");
});

test("direct chat enforces required web_search tool call, binds inline citations, and supports regeneration across modes", async (t) => {
  const store = new MemoryStore();
  await store.init();
  t.after(() => store.close());
  const seenToolChoices: unknown[] = [];
  const provider: ResearchGenerationProvider = {
    provider: "route-provider",
    model: "model-native-tools",
    async resolveTaskRoute() {
      return {
        provider: "route-provider",
        model: "model-native-tools",
        thinkingEnabled: false,
        webSearchRoute: "external_context",
        searchProvider: "tavily",
      };
    },
    async *generate() { throw new Error("legacy path must not run"); },
    async prepareWebSearchContext() {
      return {
        provider: "tavily",
        call: { id: "tavily-call", status: "completed" },
        sources: [{ id: "tavily-source", title: "Tavily", url: "https://example.com/tavily" }],
        entries: [{ source: { id: "tavily-source", title: "Tavily", url: "https://example.com/tavily" }, content: "external material" }],
        context: "【1】 external material",
        usage: { searchRequests: 1, resultCount: 1 },
      };
    },
    async *streamDirectChatStep(input) {
      seenToolChoices.push(input.toolChoice);
      if (input.stepIndex === 0 && input.task.webSearchMode === "required") {
        await input.onToolCall?.({ toolCallId: "tc-req-1", toolName: "web_search", args: { query: "latest" } });
        input.onDone({ model: "actual-model", finishReason: "tool_calls" });
        return;
      }
      if (input.task.webSearchMode === "required") {
        yield "Tavily fact【";
        yield "1";
        yield "】";
      } else {
        yield "Offline answer";
      }
      input.onDone({ model: "actual-model", finishReason: "stop" });
    },
  };
  const service = new ResearchSessionService(store, { provider, autoRunTasks: false });
  const session = await service.createSession("web-tools", randomUUID());
  const turn = await submitOnline(service, session.id, "latest");
  assert.equal(turn.task.webSearchMode, "required");
  await service.processTask(turn.task.id);
  const task = store.getResearchTask(turn.task.id)!;
  const message = store.getResearchMessage(turn.outputMessage.id)!;
  assert.equal(task.status, "completed");
  assert.deepEqual(seenToolChoices[0], { type: "tool", toolName: "web_search" });
  assert.equal(task.completionMetadata?.model, "actual-model");
  assert.equal(task.completionMetadata?.searchStatus, "cited");
  assert.equal(message.content, "Tavily fact");
  assert.equal(message.webSearch?.citations.length, 1);
  assert.deepEqual(message.webSearch?.citations[0], {
    id: "tavily-source:0:11",
    sourceId: "tavily-source",
    startOffset: 0,
    endOffset: 11,
  });

  // Regeneration picks up updated session web preference in both directions.
  await store.updateResearchNodeComposerPreferences(session.id, { webSearchMode: "off", thinkingEnabled: false });
  const offlineRegen = await service.regenerateTask(turn.task.id);
  assert.equal(offlineRegen.executionIntent?.webSearch.mode, "off");
  assert.equal(offlineRegen.executionIntent?.webSearch.route, "disabled");
  await service.processTask(offlineRegen.id);
  assert.equal(store.getResearchMessage(turn.outputMessage.id)?.content, "Offline answer");
});

test("required web search without verifiable inline citations fails honestly and unsupported routes are rejected before persistence", async (t) => {
  const h = await harness(async function* () { yield "unused"; });
  h.provider.resolveTaskRoute = async () => ({
    provider: "direct-test",
    model: "mimo-test",
    thinkingEnabled: false,
    webSearchRoute: "external_context",
    searchProvider: "tavily",
  });
  h.provider.prepareWebSearchContext = async () => ({
    provider: "tavily",
    call: { id: "search-without-citation", status: "completed" },
    sources: [{ id: "src-1", title: "Source", url: "https://example.com/1" }],
    entries: [{ source: { id: "src-1", title: "Source", url: "https://example.com/1" }, content: "facts" }],
    context: "facts",
  });
  h.provider.streamDirectChatStep = async function* (input) {
    if (input.stepIndex === 0) {
      await input.onToolCall?.({ toolCallId: "tc-1", toolName: "web_search", args: { query: "missing citation" } });
      input.onDone({ finishReason: "tool_calls" });
      return;
    }
    yield "没有引用的供应商回答";
    input.onDone({ finishReason: "stop" });
  };
  t.after(h.close);
  const session = await h.service.createSession(undefined, randomUUID());
  const turn = await submitOnline(h.service, session.id, "无需搜索也可以回答");
  await h.service.processTask(turn.task.id);
  assert.equal(h.store.getResearchTask(turn.task.id)?.status, "failed");
  assert.equal(h.store.getResearchTask(turn.task.id)?.error?.code, "web_search_unavailable");

  const unsupportedStore = new MemoryStore();
  await unsupportedStore.init();
  t.after(() => unsupportedStore.close());
  const unsupported = new ResearchSessionService(unsupportedStore, {
    provider: {
      provider: "unsupported", model: "model",
      async *generate() { yield "forbidden"; },
      async *streamDirectChat() { yield "forbidden"; },
    },
    autoRunTasks: false,
  });
  const unsupportedSession = await unsupported.createSession(undefined, randomUUID());
  await assert.rejects(
    submitOnline(unsupported, unsupportedSession.id, "must search"),
    (error: unknown) => (error as { code?: string }).code === "native_web_search_unavailable",
  );
  assert.equal(unsupportedStore.listResearchMessages(unsupportedSession.id).length, 0);
});

test("native web cancellation aborts upstream, preserves a stopped sidecar, and regeneration replaces citations", async (t) => {
  let upstreamAborted = false;
  const h = await harness(async function* () { yield "unused"; });
  h.provider.resolveTaskRoute = async () => ({
    provider: "direct-test",
    model: "mimo-test",
    thinkingEnabled: false,
    webSearchRoute: "external_context",
    searchProvider: "tavily",
  });
  h.provider.prepareWebSearchContext = async (_m, _s, _t, task) => {
    const attempt = task.generationAttempt ?? 1;
    const source = { id: `source-${attempt}`, title: `Source ${attempt}`, url: `https://example.com/${attempt}` };
    return {
      provider: "tavily",
      call: { id: `search-${attempt}`, status: "completed" },
      sources: [source],
      entries: [{ source, content: "official fact" }],
      context: "official fact",
    };
  };
  h.provider.streamDirectChatStep = async function* (input) {
    const attempt = input.task.generationAttempt ?? 1;
    if (input.stepIndex === 0) {
      await input.onToolCall?.({ toolCallId: `tc-${attempt}`, toolName: "web_search", args: { query: "official" } });
      input.onDone({ finishReason: "tool_calls" });
      return;
    }
    yield attempt === 1 ? "停止前正文【1】" : "重新生成正文【1】";
    if (attempt === 1) {
      await new Promise<void>((resolve) => input.signal.addEventListener("abort", () => {
        upstreamAborted = true;
        resolve();
      }, { once: true }));
    }
    input.onDone({ finishReason: "stop" });
  };
  t.after(h.close);
  const session = await h.service.createSession(undefined, randomUUID());
  const turn = await submitOnline(h.service, session.id, "停止联网");
  const running = h.service.processTask(turn.task.id);
  while (h.store.getResearchMessage(turn.outputMessage.id)?.content !== "停止前正文") await new Promise<void>((resolve) => setImmediate(resolve));
  await h.service.stopTask(turn.task.id);
  await running;
  assert.equal(upstreamAborted, true);
  assert.equal(h.store.getResearchTask(turn.task.id)?.status, "stopped");
  assert.equal(h.store.getResearchMessage(turn.outputMessage.id)?.webSearch?.status, "stopped");

  const regenerated = await h.service.regenerateTask(turn.task.id);
  assert.equal(regenerated.webSearchMode, "required");
  await h.service.processTask(regenerated.id);
  const message = h.store.getResearchMessage(turn.outputMessage.id)!;
  assert.equal(message.content, "重新生成正文");
  assert.equal(message.webSearch?.generationAttempt, 2);
  assert.deepEqual(message.webSearch?.sources.map((source) => source.id), ["source-2"]);
  assert.equal(message.webSearch?.citations.length, 1);
  assert.deepEqual(h.forbidden, []);
});

test("context is session-isolated, chronological and left untrimmed for the provider model", async (t) => {
  const captures: Array<DirectInput["messages"]> = [];
  const h = await harness(async function* (input) {
    captures.push(input.messages);
    yield `answer:${input.messages.at(-1)?.content}`;
  });
  t.after(h.close);
  const firstSession = await h.service.createSession("first", randomUUID());
  const otherSession = await h.service.createSession("other", randomUUID());
  const other = await submit(h.service, otherSession.id, "secret-other-session");
  await h.service.processTask(other.task.id);

  for (let index = 1; index <= 12; index += 1) {
    const turn = await submit(h.service, firstSession.id, `u${index}`);
    await h.service.processTask(turn.task.id);
  }
  const final = captures.at(-1)!;
  assert.equal(final.length, 23);
  assert.deepEqual(final.map((message) => message.role), Array.from({ length: 23 }, (_, index) => index % 2 === 0 ? "user" : "assistant"));
  assert.ok(final[0]?.content.startsWith("u1\n\n[提交时间："));
  assert.ok(final.at(-1)?.content.startsWith("u12\n\n[提交时间："));
  assert.equal(final.some((message) => message.content.includes("secret-other-session")), false);
});

test("provider failure keeps the partial body; retry is a fresh attempt with no failed partial in context", async (t) => {
  let attempt = 0;
  const captured: Array<DirectInput["messages"]> = [];
  const timeBaselines: DirectInput["timeContext"][] = [];
  const h = await harness(async function* (input) {
    attempt += 1;
    captured.push(input.messages);
    timeBaselines.push(input.timeContext);
    if (attempt === 1) {
      yield "partial";
      throw new TypeError("socket closed");
    }
    yield "fresh";
    input.onDone({ finishReason: "stop" });
  });
  t.after(h.close);
  const session = await h.service.createSession(undefined, randomUUID());
  const turn = await submit(h.service, session.id, "retry me");
  await h.service.processTask(turn.task.id);
  assert.equal(h.store.getResearchTask(turn.task.id)?.status, "failed");
  assert.equal(h.store.getResearchMessage(turn.outputMessage.id)?.content, "partial");

  const retried = await h.service.retryTask(turn.task.id);
  assert.equal(retried.status, "queued");
  assert.deepEqual(retried.activityEvents, []);
  assert.equal(h.store.getResearchMessage(turn.outputMessage.id)?.content, "");
  await h.service.processTask(retried.id);
  assert.equal(h.store.getResearchMessage(turn.outputMessage.id)?.content, "fresh");
  assert.equal(captured[1]?.some((message) => message.content === "partial"), false);
  assert.deepEqual(timeBaselines[1], timeBaselines[0]);
  assert.equal(timeBaselines[0]?.frozenAt, turn.task.executionIntent?.frozenAt);
  assert.equal(h.store.getResearchTask(retried.id)?.generationAttempt, 2);
  assert.ok(h.service.getTask(retried.id).activityEvents?.every((event) => event.generationAttempt === 2));
});

test("a later turn excludes failed history but keeps a non-empty stopped exchange", async (t) => {
  const captured: Array<DirectInput["messages"]> = [];
  let call = 0;
  const h = await harness(async function* (input) {
    call += 1;
    captured.push(input.messages);
    if (call === 1) throw new Error("provider failed before output");
    yield call === 2 ? "partial stop" : "clean answer";
    if (call === 2) {
      await new Promise<void>((resolve) => input.signal.addEventListener("abort", () => resolve(), { once: true }));
    }
  });
  t.after(h.close);
  const session = await h.service.createSession(undefined, randomUUID());
  const failed = await submit(h.service, session.id, "failed orphan");
  await h.service.processTask(failed.task.id);

  const stopped = await submit(h.service, session.id, "stopped orphan");
  const stopping = h.service.processTask(stopped.task.id);
  while (h.store.getResearchMessage(stopped.outputMessage.id)?.content !== "partial stop") await new Promise((resolve) => setTimeout(resolve, 0));
  await h.service.stopTask(stopped.task.id);
  await stopping;

  const next = await submit(h.service, session.id, "answer only this");
  await h.service.processTask(next.task.id);
  const lastMsgs = captured.at(-1)!;
  assert.equal(lastMsgs.length, 3);
  assert.equal(lastMsgs[0]?.role, "user");
  assert.ok(lastMsgs[0]?.content.startsWith("stopped orphan"));
  assert.deepEqual(lastMsgs[1], { role: "assistant", content: "partial stop" });
  assert.equal(lastMsgs[2]?.role, "user");
  assert.ok(lastMsgs[2]?.content.startsWith("answer only this"));
});

test("stop aborts the upstream stream and preserves partial text; length completion is explicit", async (t) => {
  let upstreamAborted = false;
  const h = await harness(async function* (input) {
    if (input.messages.at(-1)?.content.startsWith("long")) {
      yield "truncated body";
      input.onDone({ finishReason: "length" });
      return;
    }
    const aborted = new Promise<void>((resolve) => {
      input.signal.addEventListener("abort", () => { upstreamAborted = true; resolve(); }, { once: true });
    });
    yield "before stop";
    await aborted;
  });
  t.after(h.close);
  const session = await h.service.createSession(undefined, randomUUID());
  const stoppable = await submit(h.service, session.id, "stop");
  const running = h.service.processTask(stoppable.task.id);
  for (let index = 0; index < 20 && h.store.getResearchMessage(stoppable.outputMessage.id)?.content !== "before stop"; index += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  await h.service.stopTask(stoppable.task.id);
  await running;
  assert.equal(upstreamAborted, true);
  assert.equal(h.store.getResearchTask(stoppable.task.id)?.status, "stopped");
  assert.equal(h.store.getResearchMessage(stoppable.outputMessage.id)?.content, "before stop");

  const long = await submit(h.service, session.id, "long");
  await h.service.processTask(long.task.id);
  assert.equal(h.store.getResearchTask(long.task.id)?.status, "completed");
  assert.equal(h.store.getResearchTask(long.task.id)?.finishReason, "length");
  assert.equal(h.store.getResearchMessage(long.outputMessage.id)?.content, "truncated body");
});

test("pause aborts the current stream and resume starts a clean attempt with the frozen route", async (t) => {
  let calls = 0;
  let upstreamAborted = false;
  const seenModels: string[] = [];
  const h = await harness(async function* (input) {
    calls += 1;
    seenModels.push(input.task.executionIntent?.model.model ?? "");
    if (calls === 1) {
      const aborted = new Promise<void>((resolve) => {
        input.signal.addEventListener("abort", () => { upstreamAborted = true; resolve(); }, { once: true });
      });
      yield "暂停前的部分正文";
      await aborted;
      return;
    }
    yield "继续后的完整回答";
    input.onDone({ finishReason: "stop" });
  });
  t.after(h.close);
  const session = await h.service.createSession(undefined, randomUUID());
  const accepted = await submit(h.service, session.id, "暂停继续");
  const firstRun = h.service.processTask(accepted.task.id);
  for (let index = 0; index < 50 && h.store.getResearchMessage(accepted.outputMessage.id)?.content !== "暂停前的部分正文"; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  await h.service.pauseTask(accepted.task.id);
  await firstRun;
  assert.equal(upstreamAborted, true);
  assert.equal(h.store.getResearchTask(accepted.task.id)?.status, "paused");
  assert.equal(h.store.getResearchMessage(accepted.outputMessage.id)?.content, "暂停前的部分正文");

  const resumed = await h.service.resumeTask(accepted.task.id);
  assert.equal(resumed.status, "queued");
  assert.equal(resumed.generationAttempt, 2);
  assert.equal(h.store.getResearchMessage(accepted.outputMessage.id)?.content, "");
  await h.service.processTask(accepted.task.id);

  assert.equal(h.store.getResearchTask(accepted.task.id)?.status, "completed");
  assert.equal(h.store.getResearchMessage(accepted.outputMessage.id)?.content, "继续后的完整回答");
  assert.deepEqual(seenModels, ["mimo-test", "mimo-test"]);
  assert.ok((h.service.getTask(accepted.task.id).activityEvents ?? []).every((event) => event.generationAttempt === 2));
});

test("R2 citation sends the visible blockquote exactly once and keeps selection metadata out of provider context", async (t) => {
  const captured: DirectInput[] = [];
  const h = await harness(async function* (input) {
    captured.push(input);
    yield captured.length === 1 ? "source answer" : "follow-up answer";
    input.onDone({ finishReason: "stop" });
  });
  t.after(h.close);
  const session = await h.service.createSession(undefined, randomUUID());
  const sourceTurn = await submit(h.service, session.id, "create source");
  await h.service.processTask(sourceTurn.task.id);

  const now = new Date().toISOString();
  const selectionId = randomUUID();
  await h.store.saveResearchSelection({
    id: selectionId,
    sessionId: session.id,
    nodeId: session.id,
    anchor: {
      kind: "message",
      messageId: sourceTurn.outputMessage.id,
      blockOrdinal: 0,
      startOffset: 0,
      endOffset: "source answer".length,
      exact: "source answer",
    },
    text: "source answer",
    status: "active",
    createdAt: now,
    updatedAt: now,
  });

  const visible = "> source answer\n\nWhy?";
  const cited = await h.service.submitMessageToNode(session.id, visible, randomUUID(), {
    webSearchMode: "off",
    thinkingEnabled: false,
    selectionId,
  });
  await h.service.processTask(cited.task.id);

  const providerMessages = captured.at(-1)?.messages ?? [];
  assert.ok(providerMessages.at(-1)?.content.startsWith(visible));
  assert.equal(JSON.stringify(providerMessages).match(/source answer/g)?.length, 2, "one historical answer plus one visible quote, with no hidden duplicate");
  assert.equal(JSON.stringify(captured.at(-1)).includes(selectionId), false);
  assert.deepEqual(h.store.getResearchMessage(cited.inputMessage.id)?.selectionReference, { selectionId });
  assert.deepEqual(h.forbidden, []);
});

test("all attached materials are expanded once in the ordinary user message without RAG or hidden snapshot metadata", async (t) => {
  const captured: DirectInput[] = [];
  const h = await harness(async function* (input) { captured.push(input); yield "material answer"; });
  t.after(h.close);
  const session = await h.service.createSession(undefined, randomUUID());
  const materialText = `BEGIN\n${"完整材料".repeat(30_000)}\nEND`;
  const material = await saveReadyMaterial(h.store, session.id, materialText, "完整材料.txt");
  const secondText = "第二份材料的全部正文";
  const second = await saveReadyMaterial(h.store, session.id, secondText, "补充材料.md");

  const turn = await h.service.submitMessageToNode(session.id, "请总结这份材料", randomUUID(), {
    webSearchMode: "off", thinkingEnabled: false, contentSnapshotIds: [material.snapshotId, second.snapshotId],
  });
  await h.service.processTask(turn.task.id);

  const providerInput = captured.at(-1)!;
  const providerContent = providerInput.messages.at(-1)?.content ?? "";
  assert.equal(providerContent.startsWith("{"), false, "T1 removes giant JSON.stringify wrapper");
  assert.ok(providerContent.startsWith("请总结这份材料"));
  assert.ok(providerContent.includes('<attachment title="完整材料.txt">'));
  assert.ok(providerContent.includes('<attachment title="补充材料.md">'));
  assert.match(providerContent, /BEGIN/);
  assert.match(providerContent, /END/);
  assert.match(providerContent, /第二份材料的全部正文/);
  assert.equal(providerContent.includes(material.snapshotId), false);
  assert.equal(h.store.getResearchMessage(turn.inputMessage.id)?.content, "请总结这份材料");
  assert.deepEqual(h.store.getResearchMessage(turn.inputMessage.id)?.materialReferences, [
    {
      contentSnapshotId: material.snapshotId,
      attachmentId: material.attachmentId,
      title: "完整材料.txt",
      includedCharacters: materialText.length,
      totalCharacters: materialText.length,
    },
    {
      contentSnapshotId: second.snapshotId,
      attachmentId: second.attachmentId,
      title: "补充材料.md",
      includedCharacters: secondText.length,
      totalCharacters: secondText.length,
    },
  ]);
  assert.equal(h.store.getResearchMessage(turn.inputMessage.id)?.materialReference, undefined);
  assert.deepEqual(h.forbidden, []);
});

test("native web_search searches only the model query rather than attached material while the answer model receives both", async (t) => {
  const store = new MemoryStore();
  await store.init();
  t.after(() => store.close());
  const capturedSearchMessages: Array<Array<{ role: "user" | "assistant"; content: string }>> = [];
  const capturedProviderUserMessages: string[] = [];
  const provider: ResearchGenerationProvider = {
    provider: "custom",
    model: "hybrid-test",
    async resolveTaskRoute() {
      return { provider: "custom", model: "hybrid-test", thinkingEnabled: false, webSearchRoute: "external_context", searchProvider: "tavily" };
    },
    async *generate() { throw new Error("legacy path must not run"); },
    async prepareWebSearchContext(messages) {
      capturedSearchMessages.push(messages);
      const source = { id: "hybrid-source", title: "Qwen source", url: "https://example.com/qwen" };
      return {
        provider: "tavily",
        call: { id: "tavily-hybrid", status: "completed" },
        sources: [source],
        entries: [{ source, content: "Qwen external facts" }],
        context: "【1】 Qwen external facts",
      };
    },
    async *streamDirectChatStep(input) {
      if (input.stepIndex === 0) {
        const userText = input.messages.find((m) => m.role === "user")?.content ?? "";
        capturedProviderUserMessages.push(userText);
        await input.onToolCall?.({ toolCallId: "tc-hyb", toolName: "web_search", args: { query: "Qwen 3.8 MAX 企业 RAG 评测" } });
        input.onDone({ finishReason: "tool_calls" });
        return;
      }
      yield "综合结论【1】";
      input.onDone({ finishReason: "stop" });
    },
  };
  const service = new ResearchSessionService(store, { provider, autoRunTasks: false });
  const session = await service.createSession(undefined, randomUUID());
  const materialText = `AIPM-METHODOLOGY-START\n${"本地方法论内容".repeat(500)}\nAIPM-METHODOLOGY-END`;
  const material = await saveReadyMaterial(store, session.id, materialText, "AIPM方法论.md");
  const question = "结合材料1的方法论，带我复盘一下这个RAG知识库项目，然后调研一下Qwen 3.8 MAX适不适合作为企业RAG知识库助手的主力模型";
  const turn = await service.submitMessageToNode(session.id, question, randomUUID(), {
    webSearchMode: "required", thinkingEnabled: false, contentSnapshotIds: [material.snapshotId],
  });

  await service.processTask(turn.task.id);

  assert.equal(capturedSearchMessages.at(-1)?.at(-1)?.content, "Qwen 3.8 MAX 企业 RAG 评测");
  assert.equal(JSON.stringify(capturedSearchMessages).includes("AIPM-METHODOLOGY-START"), false);
  const providerContent = capturedProviderUserMessages.at(-1) ?? "";
  assert.match(providerContent, /AIPM-METHODOLOGY-START/);
  assert.match(providerContent, /Qwen 3\.8 MAX/);
  assert.equal(store.getResearchTask(turn.task.id)?.status, "completed");
});

test("regenerating after material deletion degrades honestly without retaining deleted source text", async (t) => {
  const captured: DirectInput[] = [];
  const h = await harness(async function* (input) {
    captured.push(input);
    yield "answer";
  });
  t.after(h.close);
  const session = await h.service.createSession(undefined, randomUUID());
  const materialText = "DELETE-ME-UNIQUE-SOURCE-TEXT";
  const material = await saveReadyMaterial(h.store, session.id, materialText, "to-delete.txt");
  const turn = await h.service.submitMessageToNode(session.id, "重新回答", randomUUID(), {
    webSearchMode: "off", thinkingEnabled: false, contentSnapshotId: material.snapshotId,
  });
  await h.service.processTask(turn.task.id);
  assert.equal(captured[0]?.messages.at(-1)?.content.includes(materialText), true);

  assert.equal(await h.store.deleteResearchAttachment(session.id, material.attachmentId), true);
  const regenerated = await h.service.regenerateTask(turn.task.id);
  await h.service.processTask(regenerated.id);

  const regeneratedContent = captured[1]?.messages.at(-1)?.content ?? "";
  assert.equal(regeneratedContent.includes(materialText), false);
  assert.match(regeneratedContent, /材料来源已删除或不可用/);
  assert.equal(h.store.getResearchTask(regenerated.id)?.status, "completed");
});

test("material attachment rejects cross-session snapshots and leaves the normal request byte-for-byte unchanged", async (t) => {
  const captured: DirectInput[] = [];
  const h = await harness(async function* (input) { captured.push(input); yield "answer"; });
  t.after(h.close);
  const session = await h.service.createSession(undefined, randomUUID());
  const other = await h.service.createSession(undefined, randomUUID());
  const material = await saveReadyMaterial(h.store, other.id, "private material");
  await assert.rejects(
    () => h.service.submitMessageToNode(session.id, "steal", randomUUID(), { contentSnapshotIds: [material.snapshotId] }),
    /available materials in this session/,
  );

  const ordinary = await submit(h.service, session.id, "ordinary unchanged");
  await h.service.processTask(ordinary.task.id);
  assert.ok(captured.at(-1)?.messages.at(-1)?.content.startsWith("ordinary unchanged"));
  assert.equal(h.store.getResearchMessage(ordinary.inputMessage.id)?.materialReferences, undefined);
  assert.equal(h.store.getResearchMessage(ordinary.inputMessage.id)?.materialReference, undefined);
});


test("child attachments stay on the submitted user turn, persist through follow-up, and do not enter siblings or foreign sessions", async (t) => {
  const captured: DirectInput[] = [];
  const h = await harness(async function* (input) { captured.push(input); yield "方差表示数据围绕均值的离散程度。"; });
  t.after(h.close);
  const session = await h.service.createSession("学习方差", randomUUID());
  const now = new Date().toISOString();
  const child = { id: randomUUID(), sessionId: session.id, parentNodeId: session.id, status: "active" as const, createdAt: now, updatedAt: now };
  const sibling = { ...child, id: randomUUID() };
  await h.store.createExplicitResearchChildNode(child, randomUUID());
  await h.store.createExplicitResearchChildNode(sibling, randomUUID());
  const text = "小组甲成绩为 2、4、6，均值为 4，总体方差为 8/3。";
  const material = await saveReadyMaterial(h.store, session.id, text, "方差练习.txt");
  const unused = await saveReadyMaterial(h.store, session.id, "不要采用的独有原文", "其他材料.txt");
  const options = { contentSnapshotIds: [material.snapshotId] };
  const first = await h.service.submitMessageToNode(child.id, "解释练习中的方差", randomUUID(), options);
  await h.service.processTask(first.task.id);
  assert.equal(h.service.getTask(first.task.id).status, "completed");
  assert.deepEqual(h.store.getResearchMessage(first.inputMessage.id)?.materialReferences?.map(r => r.contentSnapshotId), [material.snapshotId]);
  assert.equal(captured[0]!.messages.at(-1)?.role, "user");
  assert.ok(captured[0]!.messages.at(-1)?.content.includes(text));
  assert.ok(!JSON.stringify(captured[0]!.messages.filter(m => m.role !== "user")).includes(text));
  assert.ok(!JSON.stringify(captured[0]!.messages).includes("不要采用的独有原文"));
  const next = await submit(h.service, child.id, "为什么不是直接求平均偏差？");
  await h.service.processTask(next.task.id);
  assert.equal(h.store.getResearchMessage(next.inputMessage.id)?.materialReferences, undefined);
  const followup = captured[1]!.messages;
  assert.equal(JSON.stringify(followup).split(text).length - 1, 1);
  assert.equal(followup.at(-1)?.content.includes(text), false);
  assert.equal(followup.filter(m => m.role === "user")[0]?.content.includes(text), true);
  const siblingTurn = await submit(h.service, sibling.id, "解释均值");
  await h.service.processTask(siblingTurn.task.id);
  assert.ok(!JSON.stringify(captured[2]!.messages).includes(text));
  const other = await h.service.createSession("其他会话", randomUUID());
  await assert.rejects(() => h.service.submitMessageToNode(other.id, "跨会话文件", randomUUID(), options), /available materials in this session/);
  const otherMaterial = await saveReadyMaterial(h.store, other.id, "其他会话独有正文");
  await assert.rejects(() => h.service.submitMessageToNode(child.id, "跨会话文件", randomUUID(), { contentSnapshotIds: [otherMaterial.snapshotId] }), /available materials in this session/);
  await h.store.deleteResearchAttachment(session.id, unused.attachmentId);
  await assert.rejects(() => h.service.submitMessageToNode(child.id, "已删除文件", randomUUID(), { contentSnapshotIds: [unused.snapshotId] }), /available materials in this session/);
  assert.deepEqual(h.forbidden, []);
});


test("on-demand native web_search tool executes multi-hop calls, demotes commentary, and binds final citations", async t => {
  const queries: string[] = [];
  let steps = 0;
  const h = await harness(async function* () {
    yield "unused";
  });
  h.provider.resolveTaskRoute = async () => ({
    provider: "direct-test",
    model: "mimo-test",
    thinkingEnabled: false,
    webSearchRoute: "external_context",
    searchProvider: "tavily",
  });
  h.provider.prepareWebSearchContext = async (messages) => {
    const query = messages[0]!.content;
    queries.push(query);
    const n = queries.length;
    const source = { id: `s${n}`, title: n === 1 ? "王宁 科技会议" : "会议实录", url: `https://example.org/${n}` };
    const text = n === 1 ? "机构官网介绍了王宁。" : "会议记录了公开发言。";
    return { provider: "tavily", sources: [source], entries: [{ source, content: text }], context: text, call: { id: `call-${n}`, status: "completed" } };
  };
  h.provider.streamDirectChatStep = async function* (input) {
    steps += 1;
    if (steps === 1) {
      assert.match(JSON.stringify(input.messages), /PRIVATE-CODE/);
      yield "我先搜索王宁的公开信息。";
      await input.onToolCall?.({ toolCallId: "tc-1", toolName: "web_search", args: { query: "王宁 身份 职务" } });
      input.onDone({ finishReason: "tool_calls" });
      return;
    }
    if (steps === 2) {
      await input.onToolCall?.({ toolCallId: "tc-2", toolName: "web_search", args: { query: "王宁 科技会议 原始出处" } });
      input.onDone({ finishReason: "tool_calls" });
      return;
    }
    yield "人物简介。【1】会议发言。【2】";
    input.onDone({ finishReason: "stop" });
  };
  t.after(h.close);
  const session = await h.service.createSession("公开查询", randomUUID());
  const attachment = await saveReadyMaterial(h.store, session.id, "PRIVATE-CODE");
  const turn = await h.service.submitMessageToNode(session.id, "王宁的身份和发言出处是什么？", randomUUID(), {
    webSearchMode: "on_demand",
    contentSnapshotIds: [attachment.snapshotId],
  });
  await h.service.processTask(turn.task.id);
  assert.deepEqual(queries, ["王宁 身份 职务", "王宁 科技会议 原始出处"]);
  const answer = h.store.getResearchMessage(turn.outputMessage.id)!;
  assert.equal(answer.content, "人物简介。会议发言。");
  assert.ok(answer.processSteps?.some((s) => s.kind === "commentary" && s.text.includes("先搜索王宁")));
  assert.deepEqual(
    answer.webSearch?.citations.map((c) => answer.content.slice(c.startOffset, c.endOffset)),
    ["人物简介。", "会议发言。"],
  );
  assert.equal(h.service.getTask(turn.task.id).completionMetadata?.searchStatus, "cited");
});

test("same-hop parallel web_search executes concurrently, preserves deterministic【n】ordinals & seq order, and accumulates usage", async (t) => {
  const store = new MemoryStore();
  await store.init();
  t.after(() => store.close());

  const timeline: string[] = [];
  const seenPreformattedFlags: Array<boolean | undefined> = [];
  let secondHopToolMessages: Array<{ toolCallId?: string; content: string }> = [];
  let resolveSlow!: () => void;
  let slowStarted!: () => void;
  const slowStartedPromise = new Promise<void>((resolve) => { slowStarted = resolve; });
  const slowGate = new Promise<void>((resolve) => { resolveSlow = resolve; });

  const provider: ResearchGenerationProvider = {
    provider: "parallel-test",
    model: "parallel-model",
    async resolveTaskRoute() {
      return {
        provider: "parallel-test",
        model: "parallel-model",
        thinkingEnabled: false,
        webSearchRoute: "external_context",
        searchProvider: "bocha",
      };
    },
    async *generate() { throw new Error("unused"); },
    async prepareWebSearchContext(messages, _signal, _time, _task, searchProvider, options) {
      const query = messages[0]!.content;
      seenPreformattedFlags.push(options?.preformattedQuery);
      timeline.push(`start:${query}`);
      if (query === "query-A-slow") {
        slowStarted();
        await slowGate;
        timeline.push(`end:${query}`);
        return {
          provider: searchProvider,
          call: { id: "call-A", status: "completed" },
          sources: [
            { id: "src-a1", title: "Source A1", url: "https://example.com/a1" },
            { id: "src-shared", title: "Shared Source", url: "https://example.com/shared" },
          ],
          entries: [
            { source: { id: "src-a1", title: "Source A1", url: "https://example.com/a1" }, content: "fact A1" },
            { source: { id: "src-shared", title: "Shared Source", url: "https://example.com/shared" }, content: "shared from A" },
          ],
          context: "A",
          usage: { searchRequests: 1, resultCount: 2, credits: 2 },
        };
      }
      // query-B-fast waits until query-A-slow has started, proves true concurrency, and finishes first!
      await slowStartedPromise;
      timeline.push(`end:${query}`);
      resolveSlow();
      return {
        provider: searchProvider,
        call: { id: "call-B", status: "completed" },
        sources: [
          { id: "src-shared-b", title: "Shared Source B", url: "https://example.com/shared" },
          { id: "src-b1", title: "Source B1", url: "https://example.com/b1" },
        ],
        entries: [
          { source: { id: "src-shared-b", title: "Shared Source B", url: "https://example.com/shared" }, content: "shared from B" },
          { source: { id: "src-b1", title: "Source B1", url: "https://example.com/b1" }, content: "fact B1" },
        ],
        context: "B",
        usage: { searchRequests: 1, resultCount: 2, credits: 3 },
      };
    },
    async *streamDirectChatStep(input) {
      if (input.stepIndex === 0) {
        await input.onToolCall?.({ toolCallId: "tc-A", toolName: "web_search", args: { query: "query-A-slow" } });
        await input.onToolCall?.({ toolCallId: "tc-B", toolName: "web_search", args: { query: "query-B-fast" } });
        input.onDone({ model: "parallel-model", finishReason: "tool_calls" });
        return;
      }
      secondHopToolMessages = input.messages
        .filter((m) => m.role === "tool")
        .map((m) => ({ toolCallId: m.toolCallId, content: m.content }));
      yield "结论A【1】。共享结论【2】。结论B【3】。";
      input.onDone({ model: "parallel-model", finishReason: "stop" });
    },
  };

  const service = new ResearchSessionService(store, { provider, autoRunTasks: false });
  const session = await service.createSession("并行工具", randomUUID());
  const turn = await service.submitMessageToNode(session.id, "并行检索两项事实", randomUUID(), { webSearchMode: "required" });
  await service.processTask(turn.task.id);

  // Proof of true concurrent IO where B finishes before A.
  assert.deepEqual(timeline, [
    "start:query-A-slow",
    "start:query-B-fast",
    "end:query-B-fast",
    "end:query-A-slow",
  ]);
  assert.deepEqual(seenPreformattedFlags, [true, true]);

  // Phase-2 reduction preserves original tool order and deterministic citation ordinals [1], [2], [3].
  assert.deepEqual(secondHopToolMessages.map((m) => m.toolCallId), ["tc-A", "tc-B"]);
  assert.match(secondHopToolMessages[0]!.content, /\[1\] Source A1/);
  assert.match(secondHopToolMessages[0]!.content, /\[2\] Shared Source/);
  assert.match(secondHopToolMessages[1]!.content, /\[2\] Shared Source B/);
  assert.match(secondHopToolMessages[1]!.content, /\[3\] Source B1/);

  const answer = store.getResearchMessage(turn.outputMessage.id)!;
  assert.equal(answer.content, "结论A。共享结论。结论B。");
  assert.deepEqual(
    answer.webSearch?.sources.map((s) => s.url),
    ["https://example.com/a1", "https://example.com/shared", "https://example.com/b1"],
  );
  assert.deepEqual(answer.webSearch?.usage, { searchRequests: 2, resultCount: 4, credits: 5 });
  assert.deepEqual(
    answer.webSearch?.citations.map((c) => ({
      sourceId: c.sourceId,
      text: answer.content.slice(c.startOffset, c.endOffset),
    })),
    [
      { sourceId: "src-a1", text: "结论A" },
      { sourceId: "src-shared", text: "共享结论" },
      { sourceId: "src-b1", text: "结论B" },
    ],
  );
  assert.deepEqual(
    answer.processSteps?.map((s) => ({ seq: s.seq, kind: s.kind, toolCallId: s.kind === "tool_call" || s.kind === "tool_result" ? s.toolCallId : undefined })),
    [
      { seq: 0, kind: "tool_call", toolCallId: "tc-A" },
      { seq: 1, kind: "tool_result", toolCallId: "tc-A" },
      { seq: 2, kind: "tool_call", toolCallId: "tc-B" },
      { seq: 3, kind: "tool_result", toolCallId: "tc-B" },
    ],
  );
});

test("same-hop fatal tool failure aborts sibling in-flight requests and waits for all to settle", async (t) => {
  const store = new MemoryStore();
  await store.init();
  t.after(() => store.close());

  let siblingAborted = false;
  let siblingSettled = false;
  let siblingStarted!: () => void;
  const siblingStartedPromise = new Promise<void>((resolve) => { siblingStarted = resolve; });

  const provider: ResearchGenerationProvider = {
    provider: "abort-sibling-test",
    model: "abort-model",
    async resolveTaskRoute() {
      return {
        provider: "abort-sibling-test",
        model: "abort-model",
        thinkingEnabled: false,
        webSearchRoute: "external_context",
        searchProvider: "bocha",
      };
    },
    async *generate() { throw new Error("unused"); },
    async prepareWebSearchContext(messages, signal) {
      const query = messages[0]!.content;
      if (query === "slow-sibling") {
        siblingStarted();
        return await new Promise((_, reject) => {
          signal.addEventListener("abort", () => {
            siblingAborted = true;
            setTimeout(() => {
              siblingSettled = true;
              reject(new DOMException("aborted by sibling fatal failure", "AbortError"));
            }, 15);
          }, { once: true });
        });
      }
      await siblingStartedPromise;
      throw new ModelProviderHttpError("fatal search outage", 401);
    },
    async *streamDirectChatStep(input) {
      await input.onToolCall?.({ toolCallId: "tc-slow", toolName: "web_search", args: { query: "slow-sibling" } });
      await input.onToolCall?.({ toolCallId: "tc-fail", toolName: "web_search", args: { query: "fatal-sibling" } });
      input.onDone({ model: "abort-model", finishReason: "tool_calls" });
    },
  };

  const service = new ResearchSessionService(store, { provider, autoRunTasks: false });
  const session = await service.createSession("致命失败中止", randomUUID());
  const turn = await service.submitMessageToNode(session.id, "并行但单路致命失败", randomUUID(), { webSearchMode: "required" });
  await service.processTask(turn.task.id);

  assert.equal(siblingAborted, true, "sibling request must be aborted immediately on fatal error");
  assert.equal(siblingSettled, true, "runner must wait for all sibling promises to settle before finishing");
  assert.equal(store.getResearchTask(turn.task.id)?.status, "failed");
  assert.equal(store.getResearchTask(turn.task.id)?.error?.code, "web_search_unavailable");
});

test("same-hop reasoning finalizes before first body delta with accurate completedAt, and delta events omit processSteps", async (t) => {
  const store = new MemoryStore();
  await store.init();
  t.after(() => store.close());

  let reasoningCompletedTimestamp = 0;
  let bodyFinishedTimestamp = 0;

  const provider: ResearchGenerationProvider = {
    provider: "reasoning-timing-test",
    model: "thinking-model",
    async resolveTaskRoute() {
      return { provider: "reasoning-timing-test", model: "thinking-model", thinkingEnabled: true };
    },
    async *generate() { throw new Error("unused"); },
    async *streamDirectChatStep(input) {
      await input.onThinking?.("第一步思考", "reasoning_content");
      await input.onThinking?.("，第二步收敛", "reasoning_content");
      yield "第一段正文";
      // Wait briefly before the second body chunk to prove reasoning completedAt was frozen before body finished.
      await new Promise<void>((resolve) => setTimeout(resolve, 25));
      yield "，第二段正文";
      bodyFinishedTimestamp = Date.now();
      input.onDone({ model: "thinking-model", finishReason: "stop" });
    },
  };

  const service = new ResearchSessionService(store, { provider, autoRunTasks: false });
  const session = await service.createSession("思考时机", randomUUID());
  const turn = await service.submitMessageToNode(session.id, "先思考再回答", randomUUID(), { webSearchMode: "off", thinkingEnabled: true });

  const liveOrder: Array<{ kind: "reasoning_completed" } | { kind: "body_delta"; event: Extract<import("@clew/capture-contracts").ResearchTaskEvent, { type: "delta" }> }> = [];
  const origUpsertStep = store.upsertProcessStep.bind(store);
  store.upsertProcessStep = (async (taskId, step) => {
    await origUpsertStep(taskId, step);
    if (step.kind === "reasoning" && step.status === "completed") {
      liveOrder.push({ kind: "reasoning_completed" });
    }
  }) as typeof store.upsertProcessStep;
  const origAppendDelta = store.appendResearchTaskDelta.bind(store);
  store.appendResearchTaskDelta = (async (taskId, delta, reasoningDelta) => {
    await origAppendDelta(taskId, delta, reasoningDelta);
    const latest = store.listResearchTaskEvents(taskId).at(-1);
    if (latest?.type === "delta") {
      liveOrder.push({ kind: "body_delta", event: latest });
    }
  }) as typeof store.appendResearchTaskDelta;

  await service.processTask(turn.task.id);

  const liveReasoningCompleteIdx = liveOrder.findIndex((e) => e.kind === "reasoning_completed");
  const liveFirstBodyDeltaIdx = liveOrder.findIndex((e) => e.kind === "body_delta");
  assert.ok(liveReasoningCompleteIdx >= 0, "reasoning step must emit a completed process_step event");
  assert.ok(liveFirstBodyDeltaIdx > liveReasoningCompleteIdx, "reasoning must be finalized BEFORE the first body delta is written");
  const liveDeltaEvents = liveOrder.filter((e): e is { kind: "body_delta"; event: Extract<import("@clew/capture-contracts").ResearchTaskEvent, { type: "delta" }> } => e.kind === "body_delta");
  assert.ok(liveDeltaEvents.length >= 1);
  for (const deltaEvent of liveDeltaEvents) {
    assert.equal(Object.hasOwn(deltaEvent.event, "message"), false, "lightweight body delta must not carry message");
    assert.equal(typeof deltaEvent.event.offset, "number");
  }

  const events = store.listResearchTaskEvents(turn.task.id);
  const reasoningCompleteIdx = events.findIndex(
    (e) => e.type === "process_step" && e.step.kind === "reasoning" && e.step.status === "completed",
  );
  assert.ok(reasoningCompleteIdx >= 0, "completed reasoning process_step must survive terminal delta pruning");
  assert.equal(events.some((e) => e.type === "delta" || e.type === "process_step_delta"), false);

  const reasoningStep = store.listMessageProcessSteps(turn.outputMessage.id).find((s) => s.kind === "reasoning");
  assert.ok(reasoningStep && reasoningStep.kind === "reasoning");
  assert.equal(reasoningStep.status, "completed");
  assert.equal(reasoningStep.text, "第一步思考，第二步收敛");
  assert.ok(reasoningStep.completedAt);
  reasoningCompletedTimestamp = Date.parse(reasoningStep.completedAt);
  assert.ok(
    reasoningCompletedTimestamp < bodyFinishedTimestamp,
    `reasoning completedAt (${reasoningCompletedTimestamp}) must precede body completion (${bodyFinishedTimestamp})`,
  );
});

test("unknown tool names are preserved verbatim with self-describing custom display instead of being coerced to web_search", async (t) => {
  const store = new MemoryStore();
  await store.init();
  t.after(() => store.close());

  const provider: ResearchGenerationProvider = {
    provider: "custom-tool-test",
    model: "tool-model",
    async resolveTaskRoute() {
      return { provider: "custom-tool-test", model: "tool-model", thinkingEnabled: true };
    },
    async *generate() { throw new Error("unused"); },
    async *streamDirectChatStep(input) {
      if (input.stepIndex === 0) {
        await input.onThinking?.("准备调用计算工具", "reasoning_content");
        await input.onToolCall?.({ toolCallId: "tc-calc-1", toolName: "custom_calculator", args: { expr: "2+2" } });
        input.onDone({ model: "tool-model", finishReason: "tool_calls" });
        return;
      }
      yield "计算完成，结果是 4。";
      input.onDone({ model: "tool-model", finishReason: "stop" });
    },
  };

  const service = new ResearchSessionService(store, { provider, autoRunTasks: false });
  const session = await service.createSession("未知工具透传", randomUUID());
  const turn = await service.submitMessageToNode(session.id, "算一下 2+2", randomUUID(), { webSearchMode: "off", thinkingEnabled: true });
  await service.processTask(turn.task.id);

  const steps = store.listMessageProcessSteps(turn.outputMessage.id);
  const reasoning = steps.find((s) => s.kind === "reasoning");
  const toolCall = steps.find((s) => s.kind === "tool_call");
  const toolResult = steps.find((s) => s.kind === "tool_result");
  assert.ok(reasoning && reasoning.kind === "reasoning" && reasoning.status === "completed");
  assert.ok(toolCall && toolCall.kind === "tool_call");
  assert.ok(toolResult && toolResult.kind === "tool_result");

  assert.equal(toolCall.toolName, "custom_calculator");
  assert.equal(toolResult.toolName, "custom_calculator");
  assert.equal(toolCall.label, "custom_calculator");
  assert.deepEqual(toolCall.display, {
    category: "custom",
    icon: "layers",
    activeLabel: "custom_calculator",
    completedLabel: "custom_calculator",
    unit: "项",
  });
  assert.deepEqual(toolResult.display, toolCall.display);

  // Reasoning must finalize before tool_call running event is emitted.
  const events = store.listResearchTaskEvents(turn.task.id);
  const reasoningDoneIdx = events.findIndex(
    (e) => e.type === "process_step" && e.step.kind === "reasoning" && e.step.status === "completed",
  );
  const toolCallStartIdx = events.findIndex(
    (e) => e.type === "process_step" && e.step.kind === "tool_call",
  );
  assert.ok(reasoningDoneIdx >= 0 && toolCallStartIdx > reasoningDoneIdx);
});

test("personal 402 does not map to quota_exhausted, CodexProtocolError maps accurately, and activityReasonCode prioritizes structured codes", async (t) => {
  // 1) Personal upstream HTTP 402 without platform quota error code must NOT claim free trial quota exhausted
  assert.equal(subscriptionAnswerFailure(new ModelProviderHttpError("OpenRouter payment required", 402)), undefined);
  for (const code of ["quota_exhausted", "budget_stopped", "background_quota_skipped"] as const) {
    assert.equal(subscriptionAnswerFailure(new ModelProviderHttpError("平台额度不足", 402, code))?.code, "quota_exhausted");
  }

  // 2) CodexProtocolError mappings
  assert.equal(subscriptionAnswerFailure(new CodexProtocolError("unauthorized", 401))?.code, "model_route_unavailable");
  assert.equal(subscriptionAnswerFailure(new CodexProtocolError("invalid_grant", 400, "invalid_grant"))?.code, "model_route_unavailable");
  assert.equal(subscriptionAnswerFailure(new CodexProtocolError("reused", 400, "refresh_token_reused"))?.code, "model_route_unavailable");
  assert.equal(subscriptionAnswerFailure(new CodexProtocolError("Codex 连接已变更或失效，请重新授权。"))?.code, "model_route_unavailable");
  const codex429 = subscriptionAnswerFailure(new CodexProtocolError("rate limited", 429));
  assert.equal(codex429?.code, "provider_error");
  assert.match(codex429?.message ?? "", /限流/);
  assert.equal(subscriptionAnswerFailure(new CodexProtocolError("upstream 500", 500))?.code, "provider_error");
  assert.equal(subscriptionAnswerFailure(new ChatGptPlanHttpError("rate limited", 429))?.code, "provider_error");

  // 3) activityReasonCode structured instances, codes, and Chinese fallback patterns
  assert.equal(activityReasonCode(new ModelProviderTimeoutError("idle timeout")), "timeout");
  assert.equal(activityReasonCode(new ModelProviderAbortedError("aborted")), "stopped");
  assert.equal(activityReasonCode(Object.assign(new Error("x"), { code: "citation_validation_failed" })), "citation_validation_failed");
  assert.equal(activityReasonCode(Object.assign(new Error("x"), { code: "empty_response" })), "empty_response");
  assert.equal(activityReasonCode(Object.assign(new Error("x"), { code: "protocol_error" })), "protocol_error");
  assert.equal(activityReasonCode(Object.assign(new Error("x"), { code: "model_unavailable" })), "model_unavailable");
  assert.equal(activityReasonCode(Object.assign(new Error("x"), { code: "model_route_unavailable" })), "route_unavailable");
  assert.equal(activityReasonCode(Object.assign(new Error("x"), { code: "route_unavailable" })), "route_unavailable");
  assert.equal(activityReasonCode(Object.assign(new Error("x"), { code: "quota_exhausted" })), "route_unavailable");
  assert.equal(activityReasonCode(new CodexProtocolError("token expired", 401)), "route_unavailable");
  assert.equal(activityReasonCode(new Error("上游请求超时")), "timeout");
  assert.equal(activityReasonCode(new Error("模型凭证不可用，请重新授权")), "route_unavailable");
  assert.equal(activityReasonCode(new Error("缺少密钥")), "route_unavailable");

  // 4) End-to-end DirectChat task failure with personal 402 yields provider_error (not quota_exhausted)
  const h = await harness(async function* () {
    yield* [];
    throw new ModelProviderHttpError("OpenRouter 402", 402);
  });
  t.after(() => h.close());
  const session = await h.service.createSession(undefined, randomUUID());
  const turn = await submit(h.service, session.id, "个人 402 不得误报免费额度耗尽");
  await h.service.processTask(turn.task.id);
  const failed = h.store.getResearchTask(turn.task.id)!;
  assert.equal(failed.status, "failed");
  assert.equal(failed.error?.code, "provider_error");
  assert.doesNotMatch(failed.error?.message ?? "", /免费体验额度/);
});

test("same-hop non-fatal web_search failure does not abort sibling tools when another web_search succeeds", async (t) => {
  const store = new MemoryStore();
  await store.init();
  t.after(() => store.close());

  const { NodeContextChatService } = await import("@clew/api");
  const nodeContext = new NodeContextChatService(store);
  const now = new Date().toISOString();
  const session = await store.createResearchSession(
    { id: "doc-parallel-sess", title: "并行工具容错", status: "active", isFavorite: false, createdAt: now, updatedAt: now },
    randomUUID(),
  );
  const snapId = "snap-parallel";
  await store.createResearchImport(
    {
      id: "att-parallel",
      sessionId: session.id,
      fileName: "Spec.md",
      mimeType: "text/markdown",
      size: 100,
      checksum: snapId,
      status: "processing",
      importTaskId: "imp-parallel",
      createdAt: now,
      updatedAt: now,
    },
    {
      id: "imp-parallel",
      sessionId: session.id,
      attachmentId: "att-parallel",
      idempotencyKey: randomUUID(),
      status: "queued",
      progress: { phase: "queued", completedUnits: 0, totalUnits: 1 },
      retryable: false,
      createdAt: now,
      updatedAt: now,
    },
    "spec.md",
  );
  store.claimResearchImportTask("imp-parallel");
  await store.completeResearchImport("imp-parallel", {
    id: snapId,
    sessionId: session.id,
    attachmentId: "att-parallel",
    mimeType: "text/markdown",
    title: "Spec.md",
    createdAt: now,
    blocks: [
      { id: "b1", ordinal: 0, text: "# 第1章 总则", structureKind: "heading", anchor: { kind: "text", startLine: 1, endLine: 1, exact: "# 第1章 总则" } },
      { id: "b2", ordinal: 1, text: "本地文档总则内容。", structureKind: "paragraph", anchor: { kind: "text", startLine: 2, endLine: 2, exact: "本地文档总则内容。" } },
      { id: "b3", ordinal: 2, text: "# 第2章 参数规范", structureKind: "heading", anchor: { kind: "text", startLine: 3, endLine: 3, exact: "# 第2章 参数规范" } },
      { id: "b4", ordinal: 3, text: "并行工具章节中的关键阈值是 42。", structureKind: "paragraph", anchor: { kind: "text", startLine: 4, endLine: 4, exact: "并行工具章节中的关键阈值是 42。" } },
    ],
  });
  await store.createResearchDocument({
    id: "doc-parallel",
    sessionId: session.id,
    rootNodeId: session.id,
    attachmentId: "att-parallel",
    importTaskId: "imp-parallel",
    originalSnapshotId: snapId,
    currentSnapshotId: snapId,
    translationMode: "none",
    translationGeneration: 0,
    status: "ready",
    createdAt: now,
    updatedAt: now,
  });

  let secondHopToolMessages: Array<{ toolCallId?: string; content: string }> = [];
  const provider: ResearchGenerationProvider = {
    provider: "parallel-decouple",
    model: "decouple-model",
    async resolveTaskRoute() {
      return {
        provider: "parallel-decouple",
        model: "decouple-model",
        thinkingEnabled: false,
        webSearchRoute: "external_context",
        searchProvider: "tavily",
      };
    },
    async *generate() { throw new Error("unused"); },
    async prepareWebSearchContext(messages) {
      const query = messages[0]!.content;
      if (query === "failing-query") {
        throw new Error("transient search timeout");
      }
      const source = { id: "ok-source", title: "Official Fact", url: "https://example.com/ok" };
      return {
        provider: "tavily",
        call: { id: "call-ok", status: "completed" },
        sources: [source],
        entries: [{ source, content: "外部检索验证通过" }],
        context: "外部检索验证通过",
      };
    },
    async *streamDirectChatStep(input) {
      if (input.stepIndex === 0) {
        await input.onToolCall?.({ toolCallId: "tc-fail", toolName: "web_search", args: { query: "failing-query" } });
        await input.onToolCall?.({ toolCallId: "tc-doc", toolName: "read_document_sections", args: { sections: ["参数规范"] } });
        await input.onToolCall?.({ toolCallId: "tc-ok", toolName: "web_search", args: { query: "working-query" } });
        input.onDone({ model: "decouple-model", finishReason: "tool_calls" });
        return;
      }
      secondHopToolMessages = input.messages
        .filter((m) => m.role === "tool")
        .map((m) => ({ toolCallId: m.toolCallId, content: m.content }));
      yield "文档阈值 42，且外部核验成立【1】。";
      input.onDone({ model: "decouple-model", finishReason: "stop" });
    },
  };

  const service = new ResearchSessionService(store, { provider, nodeContext, autoRunTasks: false });
  const turn = await submitOnline(service, session.id, "结合文档第2章并核实外部来源");
  await service.processTask(turn.task.id);

  assert.equal(store.getResearchTask(turn.task.id)?.status, "completed");
  assert.deepEqual(secondHopToolMessages.map((m) => m.toolCallId), ["tc-fail", "tc-doc", "tc-ok"]);
  assert.match(secondHopToolMessages[0]!.content, /联网搜索失败/);
  assert.match(secondHopToolMessages[1]!.content, /关键阈值是 42/);
  assert.match(secondHopToolMessages[2]!.content, /Official Fact/);
  const answer = store.getResearchMessage(turn.outputMessage.id)!;
  assert.equal(answer.content, "文档阈值 42，且外部核验成立。");
  assert.equal(answer.webSearch?.citations.length, 1);
  assert.deepEqual(
    answer.processSteps?.filter((s) => s.kind === "tool_result").map((s) => ({
      toolCallId: s.kind === "tool_result" ? s.toolCallId : undefined,
      status: s.status,
    })),
    [
      { toolCallId: "tc-fail", status: "failed" },
      { toolCallId: "tc-doc", status: "completed" },
      { toolCallId: "tc-ok", status: "completed" },
    ],
  );
});

test("required mode still fails honestly without offline fallback when every web_search in the hop fails alongside another tool", async (t) => {
  const store = new MemoryStore();
  await store.init();
  t.after(() => store.close());

  let secondHopReached = false;
  const provider: ResearchGenerationProvider = {
    provider: "required-all-fail",
    model: "req-model",
    async resolveTaskRoute() {
      return {
        provider: "required-all-fail",
        model: "req-model",
        thinkingEnabled: false,
        webSearchRoute: "external_context",
        searchProvider: "tavily",
      };
    },
    async *generate() { throw new Error("unused"); },
    async prepareWebSearchContext() {
      throw new Error("search backend unreachable");
    },
    async *streamDirectChatStep(input) {
      if (input.stepIndex === 0) {
        await input.onToolCall?.({ toolCallId: "tc-doc", toolName: "read_document_sections", args: { sections: ["1"] } });
        await input.onToolCall?.({ toolCallId: "tc-web-1", toolName: "web_search", args: { query: "q1" } });
        await input.onToolCall?.({ toolCallId: "tc-web-2", toolName: "web_search", args: { query: "q2" } });
        input.onDone({ model: "req-model", finishReason: "tool_calls" });
        return;
      }
      secondHopReached = true;
      yield "禁止离线回退的回答";
      input.onDone({ model: "req-model", finishReason: "stop" });
    },
  };

  const service = new ResearchSessionService(store, { provider, autoRunTasks: false });
  const session = await service.createSession("必须联网全败禁回退", randomUUID());
  const turn = await submitOnline(service, session.id, "必须查证");
  await service.processTask(turn.task.id);

  assert.equal(secondHopReached, false, "required mode must not fall back to a second hop offline answer");
  const task = store.getResearchTask(turn.task.id)!;
  assert.equal(task.status, "failed");
  assert.equal(task.error?.code, "web_search_unavailable");
  assert.equal(store.getResearchMessage(turn.outputMessage.id)?.content, "");
  assert.equal(
    store.listMessageProcessSteps(turn.outputMessage.id).filter((s) => s.kind === "tool_result").length,
    3,
    "all tool_result steps must still be persisted deterministically before failing the hop",
  );
});

test("same-hop fatal 402 quota error aborts sibling in-flight requests and maps quota_exhausted", async (t) => {
  const store = new MemoryStore();
  await store.init();
  t.after(() => store.close());

  let siblingAborted = false;
  let siblingStarted!: () => void;
  const siblingStartedPromise = new Promise<void>((resolve) => { siblingStarted = resolve; });

  const provider: ResearchGenerationProvider = {
    provider: "abort-402-test",
    model: "abort-model",
    async resolveTaskRoute() {
      return {
        provider: "abort-402-test",
        model: "abort-model",
        thinkingEnabled: false,
        webSearchRoute: "external_context",
        searchProvider: "bocha",
      };
    },
    async *generate() { throw new Error("unused"); },
    async prepareWebSearchContext(messages, signal) {
      if (messages[0]!.content === "slow") {
        siblingStarted();
        return await new Promise((_, reject) => {
          signal.addEventListener("abort", () => {
            siblingAborted = true;
            reject(new DOMException("aborted", "AbortError"));
          }, { once: true });
        });
      }
      await siblingStartedPromise;
      throw new ModelProviderHttpError("免费额度已用完", 402, "quota_exhausted");
    },
    async *streamDirectChatStep(input) {
      await input.onToolCall?.({ toolCallId: "tc-slow", toolName: "web_search", args: { query: "slow" } });
      await input.onToolCall?.({ toolCallId: "tc-402", toolName: "web_search", args: { query: "quota" } });
      input.onDone({ model: "abort-model", finishReason: "tool_calls" });
    },
  };

  const service = new ResearchSessionService(store, { provider, autoRunTasks: false });
  const session = await service.createSession("402致命中止", randomUUID());
  const turn = await submitOnline(service, session.id, "402测试");
  await service.processTask(turn.task.id);

  assert.equal(siblingAborted, true);
  assert.equal(store.getResearchTask(turn.task.id)?.status, "failed");
  assert.equal(store.getResearchTask(turn.task.id)?.error?.code, "quota_exhausted");
});

test("safeNativeCitation hashes citation IDs exceeding 200 characters instead of dropping bindings", async (t) => {
  const store = new MemoryStore();
  await store.init();
  t.after(() => store.close());

  const longSourceId = `src-${"x".repeat(194)}`; // 198 chars <= 200, so source.id:0:12 becomes > 200 chars!
  const provider: ResearchGenerationProvider = {
    provider: "long-cit-id",
    model: "cit-model",
    async resolveTaskRoute() {
      return {
        provider: "long-cit-id",
        model: "cit-model",
        thinkingEnabled: false,
        webSearchRoute: "external_context",
        searchProvider: "tavily",
      };
    },
    async *generate() { throw new Error("unused"); },
    async prepareWebSearchContext() {
      const source = { id: longSourceId, title: "Long Source ID", url: "https://example.com/long-id" };
      return {
        provider: "tavily",
        call: { id: "call-long", status: "completed" },
        sources: [source],
        entries: [{ source, content: "Verified long-id fact" }],
        context: "Verified long-id fact",
      };
    },
    async *streamDirectChatStep(input) {
      if (input.stepIndex === 0) {
        await input.onToolCall?.({ toolCallId: "tc-long", toolName: "web_search", args: { query: "long id" } });
        input.onDone({ model: "cit-model", finishReason: "tool_calls" });
        return;
      }
      yield "长编号来源已成功绑定【1】";
      input.onDone({ model: "cit-model", finishReason: "stop" });
    },
  };

  const service = new ResearchSessionService(store, { provider, autoRunTasks: false });
  const session = await service.createSession("长引用ID保底", randomUUID());
  const turn = await submitOnline(service, session.id, "长引用测试");
  await service.processTask(turn.task.id);

  assert.equal(store.getResearchTask(turn.task.id)?.status, "completed");
  const answer = store.getResearchMessage(turn.outputMessage.id)!;
  assert.equal(answer.webSearch?.citations.length, 1);
  const citation = answer.webSearch!.citations[0]!;
  assert.equal(citation.sourceId, longSourceId);
  assert.ok(citation.id.startsWith("cit:"));
  assert.ok(citation.id.length <= 200);
  assert.equal(answer.content.slice(citation.startOffset, citation.endOffset), "长编号来源已成功绑定");
});

test("direct chat coalesces rapid reasoning and body bursts while persisting full content and pruning only delta events on completion", async (t) => {
  const store = new MemoryStore();
  await store.init();
  t.after(() => store.close());

  let reasoningDeltaWrites = 0;
  let bodyDeltaWrites = 0;
  const origAppendStepDelta = store.appendProcessStepDelta.bind(store);
  store.appendProcessStepDelta = (async (taskId, stepId, seq, reasoningKind, delta) => {
    reasoningDeltaWrites += 1;
    return origAppendStepDelta(taskId, stepId, seq, reasoningKind, delta);
  }) as typeof store.appendProcessStepDelta;
  const origAppendDelta = store.appendResearchTaskDelta.bind(store);
  store.appendResearchTaskDelta = (async (taskId, delta, reasoningDelta) => {
    bodyDeltaWrites += 1;
    return origAppendDelta(taskId, delta, reasoningDelta);
  }) as typeof store.appendResearchTaskDelta;

  const reasoningChunks = Array.from({ length: 20 }, (_, i) => `R${i}|`);
  const bodyChunks = Array.from({ length: 20 }, (_, i) => `B${i}|`);
  const provider: ResearchGenerationProvider = {
    provider: "coalesce-test",
    model: "coalesce-model",
    async resolveTaskRoute() {
      return { provider: "coalesce-test", model: "coalesce-model", thinkingEnabled: true, nativeWebSearchSupported: false };
    },
    async *generate() { throw new Error("legacy path must not run"); },
    async *streamDirectChatStep(input) {
      for (const chunk of reasoningChunks) {
        await input.onThinking?.(chunk, "summary");
      }
      for (const chunk of bodyChunks) {
        yield chunk;
      }
      input.onDone({ model: "coalesce-model", finishReason: "stop" });
    },
  };

  const service = new ResearchSessionService(store, { provider, autoRunTasks: false });
  const session = await service.createSession("流式写批合", randomUUID());
  const turn = await submit(service, session.id, "连续高频输出测试");
  await service.processTask(turn.task.id);

  assert.equal(store.getResearchTask(turn.task.id)?.status, "completed");
  assert.ok(reasoningDeltaWrites >= 1 && reasoningDeltaWrites <= 4, `expected <= 4 coalesced reasoning writes, got ${reasoningDeltaWrites}`);
  assert.ok(bodyDeltaWrites >= 1 && bodyDeltaWrites <= 4, `expected <= 4 coalesced body writes, got ${bodyDeltaWrites}`);

  const message = store.getResearchMessage(turn.outputMessage.id)!;
  assert.equal(message.content, bodyChunks.join(""));
  const steps = store.listMessageProcessSteps(turn.outputMessage.id);
  const reasoningStep = steps.find((step) => step.kind === "reasoning");
  assert.ok(reasoningStep && reasoningStep.kind === "reasoning");
  assert.equal(reasoningStep.text, reasoningChunks.join(""));

  const events = store.listResearchTaskEvents(turn.task.id);
  assert.equal(events.some((event) => event.type === "delta" || event.type === "process_step_delta"), false);
  assert.ok(events.some((event) => event.type === "process_step" && event.step.kind === "reasoning" && event.step.status === "completed"));
  assert.ok(events.some((event) => event.type === "activity"));
  assert.ok(events.some((event) => event.type === "completed"));
});

test("direct chat flushes coalesced body and reasoning buffers synchronously before tool_call demotion, search/citation binding, and terminal events", async (t) => {
  const store = new MemoryStore();
  await store.init();
  t.after(() => store.close());

  const opLog: string[] = [];
  const origAppendStepDelta = store.appendProcessStepDelta.bind(store);
  store.appendProcessStepDelta = (async (taskId, stepId, seq, reasoningKind, delta) => {
    opLog.push(`step_delta:${delta}`);
    return origAppendStepDelta(taskId, stepId, seq, reasoningKind, delta);
  }) as typeof store.appendProcessStepDelta;
  const origAppendDelta = store.appendResearchTaskDelta.bind(store);
  store.appendResearchTaskDelta = (async (taskId, delta, reasoningDelta) => {
    opLog.push(`body_delta:${delta}`);
    return origAppendDelta(taskId, delta, reasoningDelta);
  }) as typeof store.appendResearchTaskDelta;
  const origDemote = store.demoteBodyToCommentary.bind(store);
  store.demoteBodyToCommentary = (async (taskId, step) => {
    opLog.push(`demote:${step?.text ?? ""}`);
    return origDemote(taskId, step);
  }) as typeof store.demoteBodyToCommentary;
  const origSaveWeb = store.saveWebSearchResult.bind(store);
  store.saveWebSearchResult = (async (id, result) => {
    opLog.push(`citations:${result.citations.length}`);
    return origSaveWeb(id, result);
  }) as typeof store.saveWebSearchResult;
  const origComplete = store.completeResearchTask.bind(store);
  store.completeResearchTask = (async (id, finishReason, metadata) => {
    opLog.push(`complete:${store.getResearchMessage(turn.outputMessage.id)?.content}`);
    return origComplete(id, finishReason, metadata);
  }) as typeof store.completeResearchTask;

  const provider: ResearchGenerationProvider = {
    provider: "custom",
    model: "boundary-test",
    async resolveTaskRoute() {
      return { provider: "custom", model: "boundary-test", thinkingEnabled: true, webSearchRoute: "external_context", searchProvider: "tavily" };
    },
    async *generate() { throw new Error("legacy path must not run"); },
    async prepareWebSearchContext() {
      const source = { id: "boundary-source", title: "Boundary Source", url: "https://example.com/boundary" };
      return {
        provider: "tavily",
        call: { id: "tavily-boundary", status: "completed" },
        sources: [source],
        entries: [{ source, content: "verified fact" }],
        context: "【1】 verified fact",
      };
    },
    async *streamDirectChatStep(input) {
      if (input.stepIndex === 0) {
        await input.onThinking?.("think-0|", "summary");
        await input.onThinking?.("think-1", "summary");
        yield "draft-0|";
        yield "draft-1";
        await input.onToolCall?.({ toolCallId: "tc-boundary", toolName: "web_search", args: { query: "boundary query" } });
        input.onDone({ model: "boundary-test", finishReason: "tool_calls" });
        return;
      }
      yield "final-0|";
      yield "final-1【1】";
      input.onDone({ model: "boundary-test", finishReason: "stop" });
    },
  };

  const service = new ResearchSessionService(store, { provider, autoRunTasks: false });
  const session = await service.createSession("边界Flush验证", randomUUID());
  const turn = await submitOnline(service, session.id, "验证工具与终态边界");
  await service.processTask(turn.task.id);

  const demoteIdx = opLog.findIndex((entry) => entry.startsWith("demote:"));
  const draft1FlushIdx = opLog.findIndex((entry) => entry === "body_delta:draft-1");
  const think1FlushIdx = opLog.findIndex((entry) => entry === "step_delta:think-1");
  assert.ok(demoteIdx > 0);
  assert.ok(think1FlushIdx >= 0 && think1FlushIdx < demoteIdx, "pending reasoning delta must flush before commentary demotion");
  assert.ok(draft1FlushIdx >= 0 && draft1FlushIdx < demoteIdx, "pending body delta must flush before commentary demotion");
  assert.equal(opLog[demoteIdx], "demote:draft-0|draft-1");

  const final1FlushIdx = opLog.findIndex((entry) => entry.startsWith("body_delta:") && entry.includes("final-1"));
  const citationsIdx = opLog.findIndex((entry) => entry === "citations:1");
  const completeIdx = opLog.findIndex((entry) => entry === "complete:final-0|final-1");
  assert.ok(final1FlushIdx > demoteIdx);
  assert.ok(citationsIdx > final1FlushIdx, "pending body delta must flush before citation binding");
  assert.ok(completeIdx > citationsIdx);

  const answer = store.getResearchMessage(turn.outputMessage.id)!;
  assert.equal(answer.content, "final-0|final-1");
  assert.equal(answer.webSearch?.citations.length, 1);

  const events = store.listResearchTaskEvents(turn.task.id);
  assert.equal(events.some((event) => event.type === "delta" || event.type === "process_step_delta"), false);
  assert.ok(events.some((event) => event.type === "body_demoted_to_commentary" && event.step.kind === "commentary"));
  assert.ok(events.some((event) => event.type === "process_step" && event.step.kind === "tool_call"));
  assert.ok(events.some((event) => event.type === "search_call"));
  assert.ok(events.some((event) => event.type === "search_citation"));
  assert.ok(events.some((event) => event.type === "completed"));
});

test("visualization toggle freezes per task, preserves snapshot across pause/resume, failure retry, quota recovery, and legacy retry, while regenerate freezes latest toggle", async (t) => {
  const store = new MemoryStore();
  await store.init();
  t.after(() => store.close());

  let visualizationEnabled = false;
  let shouldFailWith: { code: "provider_error" | "quota_exhausted"; status: number } | undefined;
  let routeProfileId = "platform-conn";
  const observedSystemPrompts: string[] = [];

  const provider: ResearchGenerationProvider = {
    provider: "viz-freeze-test",
    model: "viz-model",
    async resolveTaskRoute(_deep, _thinking, selection) {
      const connectionId = selection?.connectionId ?? routeProfileId;
      return {
        provider: "viz-freeze-test",
        model: "viz-model",
        thinkingEnabled: false,
        modelIntent: {
          purpose: "chat",
          configurationSource: selection ? "node_selection" : "default_connection",
          configurationVersion: 1,
          providerProfileId: connectionId,
          connectionId,
          provider: "viz-freeze-test",
          model: "viz-model",
          apiMode: "openai_chat_completions",
        },
      };
    },
    async *generate() { throw new Error("unused"); },
    async *streamDirectChatStep(input) {
      observedSystemPrompts.push(input.messages[0]?.content ?? "");
      if (shouldFailWith) {
        throw new ModelProviderHttpError(shouldFailWith.code, shouldFailWith.status, shouldFailWith.code);
      }
      yield "回答正文";
      input.onDone({ model: "viz-model", finishReason: "stop" });
    },
  };

  const service = new ResearchSessionService(store, {
    provider,
    visualization: () => ({ enabled: visualizationEnabled }),
    isPlatformConnection: (id) => id === "platform-conn",
    autoRunTasks: false,
  });

  // 1. Default OFF freezes visualization.enabled = false and sends disabled prompt
  const session = await service.createSession("可视化冻结验证", randomUUID());
  const turnOff = await service.submitMessageToNode(session.id, "第一问", randomUUID(), { webSearchMode: "off" });
  assert.deepEqual(turnOff.task.executionIntent?.visualization, { enabled: false });

  // Flip live toggle ON BEFORE processing turnOff -> turnOff still runs with frozen OFF
  visualizationEnabled = true;
  await service.processTask(turnOff.task.id);
  assert.equal(observedSystemPrompts.at(-1), directChatSystemPrompt({ visualizationEnabled: false }));

  // 2. Regenerate freezes latest ON toggle
  const regen = await service.regenerateTask(turnOff.task.id);
  assert.deepEqual(regen.executionIntent?.visualization, { enabled: true });
  // Flip live toggle OFF before running regen -> regen still runs with frozen ON
  visualizationEnabled = false;
  await service.processTask(regen.id);
  assert.equal(observedSystemPrompts.at(-1), directChatSystemPrompt({ visualizationEnabled: true }));

  // 3. New turn with ON, paused and resumed after toggling OFF -> keeps frozen ON
  visualizationEnabled = true;
  const turnPause = await service.submitMessageToNode(session.id, "暂停测试", randomUUID(), { webSearchMode: "off" });
  assert.deepEqual(turnPause.task.executionIntent?.visualization, { enabled: true });
  await service.pauseTask(turnPause.task.id);
  visualizationEnabled = false;
  const resumed = await service.resumeTask(turnPause.task.id);
  assert.deepEqual(resumed.executionIntent?.visualization, { enabled: true });
  await service.processTask(resumed.id);
  assert.equal(observedSystemPrompts.at(-1), directChatSystemPrompt({ visualizationEnabled: true }));

  // 4. Failed task (general error) keeps original frozen OFF even after live toggle becomes ON
  visualizationEnabled = false;
  shouldFailWith = { code: "provider_error", status: 500 };
  const turnFail = await service.submitMessageToNode(session.id, "失败重试测试", randomUUID(), { webSearchMode: "off" });
  await service.processTask(turnFail.task.id);
  assert.equal(store.getResearchTask(turnFail.task.id)?.status, "failed");
  visualizationEnabled = true;
  shouldFailWith = undefined;
  const retried = await service.retryTask(turnFail.task.id);
  assert.deepEqual(retried.executionIntent?.visualization, { enabled: false });
  await service.processTask(retried.id);
  assert.equal(observedSystemPrompts.at(-1), directChatSystemPrompt({ visualizationEnabled: false }));

  // 5. quota_exhausted retry switches to personal connection while strictly preserving frozen visualization=true
  visualizationEnabled = true;
  routeProfileId = "platform-conn";
  shouldFailWith = { code: "quota_exhausted", status: 402 };
  const turnQuota = await service.submitMessageToNode(session.id, "额度恢复测试", randomUUID(), { webSearchMode: "off" });
  const originalFrozenAt = turnQuota.task.executionIntent!.frozenAt;
  assert.deepEqual(turnQuota.task.executionIntent?.visualization, { enabled: true });
  await service.processTask(turnQuota.task.id);
  assert.equal(store.getResearchTask(turnQuota.task.id)?.error?.code, "quota_exhausted");

  // User adds personal connection and turns visualization OFF before clicking retry
  routeProfileId = "personal-conn";
  visualizationEnabled = false;
  shouldFailWith = undefined;
  const quotaRetried = await service.retryTask(turnQuota.task.id);
  assert.equal(quotaRetried.executionIntent?.model.connectionId, "personal-conn");
  assert.equal(quotaRetried.executionIntent?.frozenAt, originalFrozenAt);
  assert.deepEqual(quotaRetried.executionIntent?.visualization, { enabled: true });
  await service.processTask(quotaRetried.id);
  assert.equal(observedSystemPrompts.at(-1), directChatSystemPrompt({ visualizationEnabled: true }));

  // 6. Legacy failed task without executionIntent stays OFF on retry even when live toggle is ON
  visualizationEnabled = false;
  shouldFailWith = { code: "provider_error", status: 500 };
  const turnLegacy = await service.submitMessageToNode(session.id, "旧任务重试", randomUUID(), { webSearchMode: "off" });
  await service.processTask(turnLegacy.task.id);
  const rawLegacy = store.getResearchTask(turnLegacy.task.id)!;
  delete (rawLegacy as { executionIntent?: unknown }).executionIntent;
  (store as unknown as { updateResearchTask(task: typeof rawLegacy): void }).updateResearchTask(rawLegacy);
  assert.equal(store.getResearchTask(turnLegacy.task.id)?.executionIntent, undefined);
  visualizationEnabled = true;
  shouldFailWith = undefined;
  const legacyRetried = await service.retryTask(turnLegacy.task.id);
  assert.equal(legacyRetried.executionIntent?.visualization, undefined);
  await service.processTask(legacyRetried.id);
  assert.equal(observedSystemPrompts.at(-1), directChatSystemPrompt({ visualizationEnabled: false }));
});

test("Pre-release direct-chat regressions: node_busy blocks concurrent turns on same node, and required web search fails fatally on tools_unsupported", async (t) => {
  const store = new MemoryStore();
  await store.init();
  t.after(() => store.close());

  const provider: ResearchGenerationProvider = {
    provider: "custom",
    model: "no-tools-model",
    supportsNativeWebSearch: true,
    async resolveTaskRoute() {
      return {
        provider: "custom",
        model: "no-tools-model",
        thinkingEnabled: false,
        nativeWebSearchSupported: true,
        webSearchRoute: "provider_native",
      };
    },
    async *generate() {
      throw new Error("unused");
    },
    async *streamDirectChat() {
      const err = new Error("upstream does not support tools") as Error & { code?: string; status?: number };
      err.code = "tools_unsupported";
      err.status = 400;
      throw err;
    },
  };
  const service = new ResearchSessionService(store, { provider, autoRunTasks: false });
  const session = await service.createSession("回归测试", randomUUID());

  // 1) Submitting a second turn while the first is still queued MUST fail with 409 node_busy.
  const first = await service.submitMessageToNode(session.id, "第一轮", randomUUID(), { webSearchMode: "required" });
  await assert.rejects(
    () => service.submitMessageToNode(session.id, "并发第二轮", randomUUID(), { webSearchMode: "off" }),
    (err: unknown) => err instanceof Error && (err as { code?: string }).code === "node_busy",
  );

  // 2) Required web search hitting tools_unsupported MUST fail honestly (never silently degrade offline).
  await service.processTask(first.task.id);
  const failed = store.getResearchTask(first.task.id);
  assert.equal(failed?.status, "failed");
});
