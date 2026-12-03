import assert from "node:assert/strict";
import test from "node:test";
import {
  AnthropicMessagesProvider,
  DeepSeekProvider,
  FakeProvider,
  GeminiGroundingProvider,
  ModelGateway,
  ModelProviderAbortedError,
  ModelProviderHttpError,
  ModelProviderTimeoutError,
  OpenAiCompatibleProvider,
  OpenAiResponsesProvider,
  createProvider,
  iterateServerSentEvents,
  DEFAULT_PROVIDER_REGISTRY,
  type ModelProvider,
  type ModelProviderStreamEvent,
} from "@clew/model-gateway";

/** 把若干 SSE 帧编码成一个流式 Response（供 fetchImpl 注入）。frames 为完整 data 载荷。 */
function sseResponse(frames: Array<{ event?: string; data: string }>, status = 200): Response {
  const text = frames.map((frame) => `${frame.event ? `event: ${frame.event}\n` : ""}data: ${frame.data}\n\n`).join("");
  const encoded = new TextEncoder().encode(text);
  // 逐字节推送以验证解析器的流式缓冲（跨块多字节字符不被截断）。
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const chunkSize = 7;
      for (let index = 0; index < encoded.length; index += chunkSize) {
        controller.enqueue(encoded.slice(index, index + chunkSize));
      }
      controller.close();
    },
  });
  return new Response(stream, { status });
}

function controlledSseResponse(): {
  response: Response;
  push(payload: unknown): void;
  close(): void;
} {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const encoder = new TextEncoder();
  const response = new Response(new ReadableStream<Uint8Array>({ start(value) { controller = value; } }));
  return {
    response,
    push(payload) { controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`)); },
    close() { controller.close(); },
  };
}

async function collect(iterable: AsyncIterable<ModelProviderStreamEvent>): Promise<ModelProviderStreamEvent[]> {
  const events: ModelProviderStreamEvent[] = [];
  for await (const event of iterable) events.push(event);
  return events;
}

const deltasOf = (events: ModelProviderStreamEvent[]): string =>
  events.filter((event): event is Extract<ModelProviderStreamEvent, { type: "delta" }> => event.type === "delta").map((event) => event.text).join("");
const doneOf = (events: ModelProviderStreamEvent[]): Extract<ModelProviderStreamEvent, { type: "done" }> => {
  const done = events.find((event) => event.type === "done");
  assert.ok(done && done.type === "done", "流应以 done 事件收尾");
  return done;
};

test("iterateServerSentEvents 拼接多 data 行、捕获 event、跨块不截断多字节字符", async () => {
  const events: Array<{ event?: string; data: string }> = [];
  for await (const event of iterateServerSentEvents(sseResponse([{ data: "第一行" }, { event: "greeting", data: "hello" }]).body!)) {
    events.push(event);
  }
  assert.equal(events.length, 2);
  assert.equal(events[0]?.data, "第一行");
  assert.equal(events[1]?.event, "greeting");
  assert.equal(events[1]?.data, "hello");
});

test("OpenAI 兼容 provider 流式：delta.content 逐字、终帧 usage、[DONE] 收尾", async () => {
  let body: Record<string, unknown> | undefined;
  const provider = createProvider(DEFAULT_PROVIDER_REGISTRY.get("deepseek"), {
    apiKey: () => "deepseek-secret",
    fetchImpl: async (_input, init) => {
      body = JSON.parse(String(init?.body));
      return sseResponse([
        { data: JSON.stringify({ model: "deepseek-v4-flash", choices: [{ delta: { content: "你好" } }] }) },
        { data: JSON.stringify({ model: "deepseek-v4-flash", choices: [{ delta: { content: "世界" } }] }) },
        { data: JSON.stringify({ model: "deepseek-v4-flash", choices: [], usage: { prompt_tokens: 11, completion_tokens: 22, prompt_cache_hit_tokens: 3, prompt_cache_miss_tokens: 8 } }) },
        { data: "[DONE]" },
      ]);
    },
  });
  assert.ok(provider instanceof OpenAiCompatibleProvider);
  assert.equal(typeof provider.completeStream, "function");
  const events = await collect(provider.completeStream!({ prompt: "问题", model: "deepseek-v4-flash" }));
  assert.equal(body?.stream, true);
  assert.deepEqual(body?.stream_options, { include_usage: true });
  assert.equal(deltasOf(events), "你好世界");
  const done = doneOf(events);
  assert.equal(done.model, "deepseek-v4-flash");
  assert.deepEqual(done.usage, { inputTokens: 11, outputTokens: 22, inputCacheHitTokens: 3, inputCacheMissTokens: 8 });
});

test("direct chat preserves role order and provider deltas without tools, sampling overrides or trimming", async () => {
  let body: Record<string, unknown> | undefined;
  const providerManagedLongInput = `one-${"x".repeat(300_000)}-end`;
  const provider = createProvider(DEFAULT_PROVIDER_REGISTRY.get("deepseek"), {
    apiKey: () => "direct-secret",
    fetchImpl: async (_input, init) => {
      body = JSON.parse(String(init?.body));
      return sseResponse([
        { data: JSON.stringify({ model: "deepseek-chat", choices: [{ delta: { content: "  first" } }] }) },
        { data: JSON.stringify({ model: "deepseek-chat", choices: [{ delta: { content: "\nsecond  " }, finish_reason: "stop" }] }) },
        { data: "[DONE]" },
      ]);
    },
  });
  const gateway = new ModelGateway(provider, { model: "deepseek-chat" });
  const deltas: string[] = [];
  let finishReason: string | undefined;
  for await (const delta of gateway.streamDirectChat([
    { role: "user", content: providerManagedLongInput },
    { role: "assistant", content: "two" },
    { role: "user", content: "three" },
  ], { system: "brief system", onDone: (done) => { finishReason = done.finishReason; } })) deltas.push(delta);

  assert.equal(deltas.join(""), "  first\nsecond  ");
  assert.equal(finishReason, "stop");
  assert.deepEqual(body?.messages, [
    { role: "system", content: "brief system" },
    { role: "user", content: providerManagedLongInput },
    { role: "assistant", content: "two" },
    { role: "user", content: "three" },
  ]);
  assert.equal("temperature" in (body ?? {}), false);
  assert.equal("top_p" in (body ?? {}), false);
  assert.equal("tools" in (body ?? {}), false);
  assert.equal("response_format" in (body ?? {}), false);
});

test("official MiMo Tavily context receives one explicit numbered-citation contract without changing other compatible routes", async () => {
  const bodies: Record<string, unknown>[] = [];
  const makeGateway = (baseUrl: string, model: string) => new ModelGateway(createProvider(DEFAULT_PROVIDER_REGISTRY.get("custom"), {
    apiKey: () => "mimo-secret",
    baseUrl,
    fetchImpl: async (_input, init) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return sseResponse([{ data: JSON.stringify({ model, choices: [{ delta: { content: "回答【1】" }, finish_reason: "stop" }] }) }, { data: "[DONE]" }]);
    },
  }), { model });
  const prompt = { system: "base system", webSearchRoute: "tavily_context" as const, externalWebContext: "【1】source" };

  for await (const _delta of makeGateway("https://token-plan-cn.xiaomimimo.com/v1", "mimo-v2.5-pro").streamDirectChat([{ role: "user", content: "question" }], prompt)) { void _delta; }
  for await (const _delta of makeGateway("https://proxy.example/v1", "mimo-v2.5-pro").streamDirectChat([{ role: "user", content: "question" }], prompt)) { void _delta; }
  for await (const _delta of makeGateway("https://token-plan-cn.xiaomimimo.com/v1", "mimo-v2.5-pro").streamDirectChat([{ role: "user", content: "question" }], { ...prompt, webSearchRoute: "disabled" })) { void _delta; }

  const system = (body: Record<string, unknown>) => ((body.messages as Array<{ role: string; content: string }>)[0]?.content ?? "");
  assert.match(system(bodies[0]!), /内部来源绑定契约/);
  assert.match(system(bodies[0]!), /【n】/);
  assert.doesNotMatch(system(bodies[1]!), /引用输出契约/);
  assert.doesNotMatch(system(bodies[2]!), /引用输出契约/);
  for (const body of bodies) {
    assert.equal("tools" in body, false);
    assert.equal("response_format" in body, false);
  }
});

test("已验证 reasoning 输出能力：专用字段先于同帧正文产出，空值忽略且不计入正文", async () => {
  let body: Record<string, unknown> | undefined;
  const provider = createProvider(DEFAULT_PROVIDER_REGISTRY.get("deepseek"), {
    apiKey: () => "deepseek-secret",
    fetchImpl: async (_input, init) => {
      body = JSON.parse(String(init?.body));
      return sseResponse([
        { data: JSON.stringify({ model: "deepseek-v4-flash", choices: [{ delta: { reasoning_content: "先想" } }] }) },
        { data: JSON.stringify({ model: "deepseek-v4-flash", choices: [{ delta: { content: "你好", reasoning_content: "再想" } }] }) },
        { data: JSON.stringify({ model: "deepseek-v4-flash", choices: [{ delta: { reasoning_content: "" } }] }) },
        { data: JSON.stringify({ model: "deepseek-v4-flash", choices: [{ delta: { content: "世界" } }] }) },
        { data: "[DONE]" },
      ]);
    },
  });
  const events = await collect(provider.completeStream!({ prompt: "问题", model: "deepseek-v4-flash" }));
  assert.equal(deltasOf(events), "你好世界");
  const reasoning = events.filter((event): event is Extract<ModelProviderStreamEvent, { type: "reasoning" }> => event.type === "reasoning").map((event) => event.text).join("");
  assert.equal(reasoning, "先想再想");
  assert.deepEqual(events.map((event) => event.type === "done" ? "done" : `${event.type}:${event.text}`), [
    "reasoning:先想",
    "reasoning:再想",
    "delta:你好",
    "delta:世界",
    "done",
  ]);
  doneOf(events);
});

test("兼容端点未显式关闭思考时透传被动 reasoning_content 且不发出站思考参数，显式关闭时抑制", async () => {
  const bodies: Array<Record<string, unknown>> = [];
  const provider = createProvider(DEFAULT_PROVIDER_REGISTRY.get("dashscope"), {
    apiKey: () => "dashscope-secret",
    fetchImpl: async (_input, init) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return sseResponse([
        { data: JSON.stringify({ choices: [{ delta: { reasoning_content: "被动推理一段" } }] }) },
        { data: JSON.stringify({ choices: [{ delta: { content: "可信正文", reasoning_content: "被动推理二段" } }] }) },
        { data: "[DONE]" },
      ]);
    },
  });

  const passiveEvents = await collect(provider.completeStream!({ prompt: "问题", model: "qwen-plus" }));
  assert.equal(deltasOf(passiveEvents), "可信正文");
  assert.deepEqual(
    passiveEvents.filter((event): event is Extract<ModelProviderStreamEvent, { type: "reasoning" }> => event.type === "reasoning").map((event) => event.text),
    ["被动推理一段", "被动推理二段"],
  );
  assert.deepEqual(passiveEvents.map((event) => event.type), ["reasoning", "reasoning", "delta", "done"]);
  assert.equal(Object.hasOwn(bodies[0] ?? {}, "thinking"), false);
  assert.equal(Object.hasOwn(bodies[0] ?? {}, "reasoning_effort"), false);

  const disabledEvents = await collect(provider.completeStream!({ prompt: "问题", model: "qwen-plus", thinking: false }));
  assert.equal(deltasOf(disabledEvents), "可信正文");
  assert.equal(disabledEvents.some((event) => event.type === "reasoning"), false);
  assert.deepEqual(disabledEvents.map((event) => event.type), ["delta", "done"]);

  const offControlEvents = await collect(provider.completeStream!({
    prompt: "问题",
    model: "qwen-plus",
    thinkingControl: {
      value: "off",
      capability: {
        status: "supported",
        protocol: "thinking_type",
        values: ["off", "on"],
        defaultValue: "off",
        canDisable: true,
        output: "reasoning_content",
        source: "test",
      },
    },
  }));
  assert.equal(deltasOf(offControlEvents), "可信正文");
  assert.equal(offControlEvents.some((event) => event.type === "reasoning"), false);
  assert.deepEqual(offControlEvents.map((event) => event.type), ["delta", "done"]);
});

test("网关 writeResearchBodyStream：供应商 reasoning 在正文边界丢弃且不污染输出", async () => {
  const provider = new FakeProvider([{ content: "  正文内容", reasoning: "深度推理过程", model: "fake-model", usage: { inputTokens: 10, outputTokens: 20 } }]);
  const gateway = new ModelGateway(provider, { model: "fake-model" });
  const deltas: string[] = [];
  for await (const delta of gateway.writeResearchBodyStream([{ role: "user", content: "问题" }])) {
    deltas.push(delta);
  }
  assert.doesNotMatch(deltas.join(""), /深度推理过程/);
  assert.equal(deltas.join(""), "正文内容");
  // thinking 控制模型计算方式，不授权返回或保存原始推理。
  assert.equal(provider.calls[0]?.thinking, false);
});

test("网关 writeResearchBodyStream：thinking 显式开启时透传到请求", async () => {
  const provider = new FakeProvider(["回答"]);
  Object.assign(provider, { supportsThinking: () => true });
  const gateway = new ModelGateway(provider, { model: "fake-model" });
  for await (const _delta of gateway.writeResearchBodyStream([{ role: "user", content: "问题" }], { thinking: true })) { void _delta; }
  assert.equal(provider.calls[0]?.thinking, true);
});

test("网关把引用候选从正文分片旁路输出，并按 trim 与续写前缀映射精确范围", async () => {
  const provider: ModelProvider = {
    name: "citation-fake",
    async complete(request) { return { content: "", model: request.model }; },
    async *completeStream(request) {
      yield { type: "delta", text: "  正文" };
      yield { type: "citation", sourceOrdinal: 1, startOffset: 2, endOffset: 6, providerCitationId: "native-1" };
      yield { type: "delta", text: "内容  " };
      yield { type: "citation", sourceOrdinal: 2 };
      yield { type: "done", model: request.model, finishReason: "stop" };
    },
  };
  const gateway = new ModelGateway(provider, { model: "citation-model" });
  const citations: Array<{ sourceOrdinal: number; startOffset?: number; endOffset?: number; providerCitationId?: string }> = [];
  const deltas: string[] = [];
  for await (const delta of gateway.writeResearchBodyStream([{ role: "user", content: "问题" }], {
    citationOffsetBase: 10,
    onCitation: (candidate) => citations.push(candidate),
  })) deltas.push(delta);

  assert.equal(deltas.join(""), "正文内容");
  assert.deepEqual(citations, [
    { sourceOrdinal: 1, startOffset: 10, endOffset: 14, providerCitationId: "native-1" },
    { sourceOrdinal: 2 },
  ]);
});

test("OpenAI Responses provider 流式：output_text.delta 逐字、completed 帧 usage、failed 只抛稳定错误", async () => {
  const provider = createProvider(DEFAULT_PROVIDER_REGISTRY.get("openai"), {
    apiKey: () => "openai-secret",
    fetchImpl: async () =>
      sseResponse([
        { event: "response.created", data: JSON.stringify({ type: "response.created", response: { id: "resp_1", model: "gpt-4.1", created_at: 1700000000 } }) },
        { event: "response.output_item.added", data: JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_1" } }) },
        { event: "response.output_text.delta", data: JSON.stringify({ type: "response.output_text.delta", item_id: "msg_1", delta: "有来" }) },
        { event: "response.output_text.delta", data: JSON.stringify({ type: "response.output_text.delta", item_id: "msg_1", delta: "源回答" }) },
        { event: "response.output_item.done", data: JSON.stringify({ type: "response.output_item.done", output_index: 0, item: { type: "message", id: "msg_1" } }) },
        { event: "response.completed", data: JSON.stringify({ type: "response.completed", response: { usage: { input_tokens: 5, output_tokens: 9, input_tokens_details: { cached_tokens: 2 } } } }) },
      ]),
  });
  assert.ok(provider instanceof OpenAiResponsesProvider);
  const events = await collect(provider.completeStream!({
    prompt: "问题",
    model: "gpt-4.1",
  }));
  assert.equal(deltasOf(events), "有来源回答");
  const done = doneOf(events);
  assert.equal(done.model, "gpt-4.1");
  assert.deepEqual(done.usage, { inputTokens: 5, outputTokens: 9, inputCacheHitTokens: 2, inputCacheMissTokens: 3 });

  const failing = createProvider(DEFAULT_PROVIDER_REGISTRY.get("openai"), {
    apiKey: () => "openai-secret",
    fetchImpl: async () => sseResponse([{ event: "response.failed", data: JSON.stringify({ type: "response.failed", sequence_number: 1, response: { error: { message: "token=secret 私人正文" } } }) }]),
  });
  await assert.rejects(
    collect(failing.completeStream!({ prompt: "问题", model: "gpt-4.1" })),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, "OpenAI streaming failed");
      assert.doesNotMatch(error.message, /secret|私人正文|token=/);
      return true;
    },
  );
});

test("OpenAI Responses native web stream uses the official wire shape and exposes only structured calls and safe citations", async () => {
  let body: any;
  const provider = createProvider(DEFAULT_PROVIDER_REGISTRY.get("openai"), {
    apiKey: () => "openai-secret",
    fetchImpl: async (_input, init) => {
      body = JSON.parse(String(init?.body));
      return sseResponse([
        { data: JSON.stringify({ type: "response.output_item.added", item: { id: "ws-1", type: "web_search_call", status: "in_progress" } }) },
        { data: JSON.stringify({ type: "response.output_item.done", item: { id: "ws-1", type: "web_search_call", status: "completed", action: { type: "search", query: "today" } } }) },
        { data: JSON.stringify({ type: "response.output_item.done", item: { id: "ws-2", type: "web_search_call", status: "completed", action: { type: "search", queries: ["official", "docs"] } } }) },
        { data: JSON.stringify({ type: "response.output_text.delta", delta: "今日更新" }) },
        { data: JSON.stringify({ type: "response.output_text.annotation.added", annotation: { id: "cite-1", type: "url_citation", title: "Official", url: "https://example.com/news?authorization=hidden&keep=yes#secret=fragment", start_index: 0, end_index: 4 } }) },
        { data: JSON.stringify({ type: "response.output_text.annotation.added", annotation: { id: "unsafe", type: "url_citation", title: "Unsafe", url: "javascript:alert(1)", start_index: 0, end_index: 2 } }) },
        { data: JSON.stringify({ type: "response.completed", response: { model: "gpt-4.1", usage: { input_tokens: 4, output_tokens: 5 } } }) },
      ]);
    },
  });
  const events = await collect(provider.completeStream!({
    prompt: "latest",
    model: "gpt-4.1",
    nativeWebSearch: true,
  }));
  assert.deepEqual(body.tools, [{ type: "web_search" }]);
  assert.deepEqual(body.include, ["web_search_call.action.sources"]);
  assert.equal("tool_choice" in body, false);
  assert.equal(body.stream, true);
  assert.deepEqual(events.filter((event) => event.type === "search_call").map((event) => event.call), [
    { id: "ws-1", status: "in_progress" },
    { id: "ws-1", status: "completed", query: "today" },
    { id: "ws-2", status: "completed", query: "official · docs" },
  ]);
  const nativeCitations = events.filter((event) => event.type === "search_citation");
  assert.equal(nativeCitations.length, 1);
  assert.equal(nativeCitations[0]?.source.url, "https://example.com/news?keep=yes");
  assert.doesNotMatch(JSON.stringify(nativeCitations), /hidden|fragment|authorization|secret=/);
  assert.equal(deltasOf(events), "今日更新");

  let offlineBody: any;
  const offline = createProvider(DEFAULT_PROVIDER_REGISTRY.get("openai"), {
    apiKey: () => "openai-secret",
    fetchImpl: async (_input, init) => {
      offlineBody = JSON.parse(String(init?.body));
      return sseResponse([
        { data: JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_off" } }) },
        { data: JSON.stringify({ type: "response.output_text.delta", item_id: "msg_off", delta: "offline" }) },
        { data: JSON.stringify({ type: "response.output_item.done", output_index: 0, item: { type: "message", id: "msg_off" } }) },
        { data: JSON.stringify({ type: "response.completed", response: { usage: { input_tokens: 2, output_tokens: 1 } } }) },
      ]);
    },
  });
  await collect(offline.completeStream!({ prompt: "hello", model: "gpt-4.1" }));
  assert.equal("tools" in offlineBody, false);
  assert.equal("include" in offlineBody, false);
});

test("DeepSeek Flash cannot send an unsupported Responses web_search request", async () => {
  const provider = createProvider(DEFAULT_PROVIDER_REGISTRY.get("deepseek"), {
    apiKey: () => "key", fetchImpl: async () => { assert.fail("Flash must use the independent Search API"); },
  });
  for (const model of ["deepseek-flash", "deepseek-v4-flash"]) await assert.rejects(collect(provider.completeStream!({ prompt: "query", model, nativeWebSearch: true })), /independent Search API/);
});

test("DeepSeek native web streams a safe final envelope before completed and isolates cross-fragment links", async () => {
  const bodies: any[] = [];
  const controlled = controlledSseResponse();
  let startFinalization!: () => void;
  const finalizationStarted = new Promise<void>((resolve) => { startFinalization = resolve; });
  let firstDelta!: (value: string) => void;
  const firstDeltaSeen = new Promise<string>((resolve) => { firstDelta = resolve; });
  let completedSent = false;
  const provider = createProvider(DEFAULT_PROVIDER_REGISTRY.get("deepseek"), {
    apiKey: () => "deepseek-secret",
    fetchImpl: async (input, init) => {
      assert.equal(String(input), "https://api.deepseek.com/responses");
      bodies.push(JSON.parse(String(init?.body)));
      const output = [
        { id: "message-draft", type: "message", content: [{ type: "output_text", text: "搜索过程草稿，不是最终回答" }] },
        { id: "ws-1", type: "web_search_call", status: "completed", action: { type: "search", queries: ["official a"], results: [{ title: "结果甲", url: "https://example.com/a?token=hidden&keep=yes#secret=fragment" }] } },
        { id: "ws-2", type: "web_search_call", status: "completed", action: { type: "open_page", title: "结果乙", url: "https://example.com/b" } },
      ];
      if (bodies.length === 1) return sseResponse([
        { data: JSON.stringify({ type: "response.output_item.added", item: { id: "ws-1", type: "web_search_call", status: "in_progress" } }) },
        { data: JSON.stringify({ type: "response.output_text.delta", item_id: "message-draft", delta: "搜索过程草稿，不是最终回答" }) },
        { data: JSON.stringify({ type: "response.output_item.done", item: output[1] }) },
        { data: JSON.stringify({ type: "response.output_item.done", item: output[2] }) },
        { data: JSON.stringify({ type: "response.completed", response: { status: "completed", model: "deepseek-v4-pro", output, usage: { input_tokens: 12, output_tokens: 34 } } }) },
      ]);
      startFinalization();
      return controlled.response;
    },
  });
  assert.ok(provider instanceof DeepSeekProvider);
  const events: ModelProviderStreamEvent[] = [];
  const consumption = (async () => {
    for await (const event of provider.completeStream!({ prompt: "latest", model: "deepseek-v4-pro", nativeWebSearch: true })) {
      events.push(event);
      if (event.type === "delta") firstDelta(event.text);
    }
  })();
  await finalizationStarted;
  controlled.push({ type: "response.reasoning.delta", delta: "不得展示的推理" });
  controlled.push({ type: "response.output_text.delta", delta: "搜索自述<cl" });
  controlled.push({ type: "response.output_text.delta", delta: "ew_final>结论甲<clew_" });
  assert.equal(await firstDeltaSeen, "结论甲");
  assert.equal(completedSent, false, "首个正文 delta 必须先于 response.completed");
  controlled.push({ type: "response.output_text.delta", delta: "final>[官方甲](https://example.com/a?token=hidden&keep=yes#secret=fragment)。结论乙[官方乙](https://example.com/b)。" });
  controlled.push({ type: "response.output_text.delta", delta: "[未搜索](https://other.example/x)[危险](java" });
  controlled.push({ type: "response.output_text.delta", delta: "script:evil)</clew_" });
  controlled.push({ type: "response.output_text.delta", delta: "final>尾部不得展示" });
  completedSent = true;
  controlled.push({ type: "response.completed", response: { status: "completed", model: "deepseek-v4-pro", usage: { input_tokens: 30, output_tokens: 40 } } });
  controlled.close();
  await consumption;

  assert.equal(bodies.length, 2);
  assert.deepEqual(bodies[0].tool_choice, { type: "web_search" });
  assert.equal(bodies[1].tool_choice, "none");
  assert.match(bodies[1].input.find((item: any) => item.role === "system")?.content, /clew_final/);
  assert.doesNotMatch(bodies[1].input.find((item: any) => item.role === "system")?.content, /use the provided web_search tool/i);
  assert.match(bodies[1].input.at(-1)?.content, /verified Markdown source link/);
  assert.equal(bodies[1].temperature, 0);
  assert.match(bodies[0].input[0].content, /standard Markdown link/);
  assert.equal(deltasOf(events), "结论甲官方甲。结论乙官方乙。");
  assert.doesNotMatch(deltasOf(events), /搜索自述|推理|未搜索|危险|clew|尾部/);

  const calls = events.filter((event) => event.type === "search_call").map((event) => event.call);
  assert.deepEqual([...new Set(calls.map((call) => call.id))], ["ws-1", "ws-2"]);
  const citations = events.filter((event) => event.type === "search_citation");
  assert.equal(citations.length, 2);
  assert.equal(citations[0]?.source.url, "https://example.com/a?keep=yes");
  assert.equal(citations[1]?.source.url, "https://example.com/b");
  assert.deepEqual(citations.map((event) => deltasOf(events).slice(event.citation.startOffset, event.citation.endOffset)), ["官方甲", "官方乙"]);
  assert.equal(events.some((event) => event.type === "search_citation" && event.source.url.startsWith("javascript:")), false);
  assert.doesNotMatch(JSON.stringify(citations), /hidden|fragment|token=|secret=/);
});

test("DeepSeek native web finalizes a forced search-only response without running another search", async () => {
  const bodies: any[] = [];
  const searched = { id: "ws-forced", type: "web_search_call", status: "completed", action: { type: "open_page", url: "https://example.com/forced" } };
  const provider = createProvider(DEFAULT_PROVIDER_REGISTRY.get("deepseek"), {
    apiKey: () => "deepseek-secret",
    fetchImpl: async (_input, init) => {
      const body = JSON.parse(String(init?.body));
      bodies.push(body);
      if (bodies.length === 1) {
        return sseResponse([
          { data: JSON.stringify({ type: "response.output_item.done", item: searched }) },
          { data: JSON.stringify({ type: "response.completed", response: { status: "completed", model: "deepseek-v4-pro", output: [searched], usage: { input_tokens: 10, output_tokens: 20 } } }) },
        ]);
      }
      return sseResponse([
        { data: JSON.stringify({ type: "response.output_text.delta", delta: "<clew_final>强制搜索后的结论" }) },
        { data: JSON.stringify({ type: "response.output_text.delta", delta: "[可靠来源](https://example.com/forced)。</clew_final>" }) },
        { data: JSON.stringify({ type: "response.completed", response: { status: "completed", model: "deepseek-v4-pro", usage: { input_tokens: 30, output_tokens: 40 } } }) },
      ]);
    },
  });

  const events = await collect(provider.completeStream!({ prompt: "latest", model: "deepseek-v4-pro", nativeWebSearch: true }));
  assert.equal(bodies.length, 2);
  assert.deepEqual(bodies[0].tool_choice, { type: "web_search" });
  assert.equal(bodies[1].tool_choice, "none");
  assert.equal(bodies[1].input.some((item: any) => item.type === "web_search_call" && item.id === "ws-forced"), true);
  assert.equal(deltasOf(events), "强制搜索后的结论可靠来源。");
  assert.deepEqual([...new Set(events.filter((event) => event.type === "search_call").map((event) => event.call.id))], ["ws-forced"]);
  assert.equal(events.filter((event) => event.type === "search_citation").length, 1);
  assert.deepEqual(doneOf(events).usage, { inputTokens: 40, outputTokens: 60, inputCacheHitTokens: undefined, inputCacheMissTokens: 40 });
});

test("DeepSeek completed snapshot may confirm only a streamed body whose closing control tag was omitted from deltas", async () => {
  let request = 0;
  const searched = { id: "ws-snapshot-close", type: "web_search_call", status: "completed", action: { type: "open_page", url: "https://example.com/snapshot-close" } };
  const fullEnvelope = "<clew_final>已流式结论[可靠来源](https://example.com/snapshot-close)</clew_final>";
  const provider = createProvider(DEFAULT_PROVIDER_REGISTRY.get("deepseek"), {
    apiKey: () => "deepseek-secret",
    fetchImpl: async () => ++request === 1 ? sseResponse([
      { data: JSON.stringify({ type: "response.output_item.done", item: searched }) },
      { data: JSON.stringify({ type: "response.completed", response: { status: "completed", output: [searched] } }) },
    ]) : sseResponse([
      { data: JSON.stringify({ type: "response.output_text.delta", delta: "<clew_final>已流式结论" }) },
      { data: JSON.stringify({ type: "response.output_text.delta", delta: "[可靠来源](https://example.com/snapshot-close)" }) },
      { data: JSON.stringify({ type: "response.completed", response: { status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: fullEnvelope }] }] } }) },
    ]),
  });

  const events = await collect(provider.completeStream!({ prompt: "latest", model: "deepseek-v4-pro", nativeWebSearch: true }));
  assert.equal(deltasOf(events), "已流式结论可靠来源");
  assert.equal(events.filter((event) => event.type === "search_citation").length, 1);
  assert.equal(events.filter((event) => event.type === "done").length, 1);
});

test("DeepSeek native web refuses an answer with only a bare URL and no explicit inline link binding", async () => {
  let request = 0;
  const searched = { id: "ws-unbound", type: "web_search_call", status: "completed", action: { type: "search", queries: ["latest"], results: [{ url: "https://unverified.example/x" }] } };
  const provider = createProvider(DEFAULT_PROVIDER_REGISTRY.get("deepseek"), {
    apiKey: () => "deepseek-secret",
    fetchImpl: async () => ++request === 1 ? sseResponse([
      { data: JSON.stringify({ type: "response.output_item.done", item: searched }) },
      { data: JSON.stringify({ type: "response.completed", response: { status: "completed", output: [searched] } }) },
    ]) : sseResponse([
      { data: JSON.stringify({ type: "response.output_text.delta", delta: "<clew_final>结论 https://unverified.example/x</clew_final>" }) },
      { data: JSON.stringify({ type: "response.completed", response: { status: "completed" } }) },
    ]),
  });
  await assert.rejects(
    collect(provider.completeStream!({ prompt: "latest", model: "deepseek-v4-pro", nativeWebSearch: true })),
    /no verifiable inline citations/,
  );
});

test("DeepSeek native web requires an isolated final envelope and aborts its upstream stream on timeout", async () => {
  let withoutEnvelopeRequest = 0;
  const searched = { id: "ws-1", type: "web_search_call", status: "completed", action: { type: "open_page", url: "https://example.com/source" } };
  const withoutEnvelope = createProvider(DEFAULT_PROVIDER_REGISTRY.get("deepseek"), {
    apiKey: () => "deepseek-secret",
    fetchImpl: async () => ++withoutEnvelopeRequest === 1 ? sseResponse([
      { data: JSON.stringify({ type: "response.output_item.done", item: searched }) },
      { data: JSON.stringify({ type: "response.completed", response: { status: "completed", output: [searched] } }) },
    ]) : sseResponse([
      { data: JSON.stringify({ type: "response.output_text.delta", delta: "搜索自述后给出[来源](https://example.com/source)" }) },
      { data: JSON.stringify({ type: "response.completed", response: { status: "completed" } }) },
    ]),
  });
  await assert.rejects(
    collect(withoutEnvelope.completeStream!({ prompt: "latest", model: "deepseek-v4-pro", nativeWebSearch: true })),
    /did not close its final-answer protocol/,
  );

  let partialRequest = 0;
  const missingClose = createProvider(DEFAULT_PROVIDER_REGISTRY.get("deepseek"), {
    apiKey: () => "deepseek-secret",
    fetchImpl: async () => ++partialRequest === 1 ? sseResponse([
      { data: JSON.stringify({ type: "response.output_item.done", item: searched }) },
      { data: JSON.stringify({ type: "response.completed", response: { status: "completed", output: [searched] } }) },
    ]) : sseResponse([
      { data: JSON.stringify({ type: "response.output_text.delta", delta: "<clew_final>已展示正文[来源](https://example.com/source)。[未完成" }) },
      { data: JSON.stringify({ type: "response.completed", response: { status: "completed" } }) },
    ]),
  });
  const partialEvents: ModelProviderStreamEvent[] = [];
  await assert.rejects(async () => {
    for await (const event of missingClose.completeStream!({ prompt: "latest", model: "deepseek-v4-pro", nativeWebSearch: true })) partialEvents.push(event);
  }, /did not close its final-answer protocol/);
  assert.equal(deltasOf(partialEvents), "已展示正文来源。");
  assert.equal(partialEvents.filter((event) => event.type === "search_citation").length, 1);

  let requestSignal: AbortSignal | null | undefined;
  const timingOut = createProvider(DEFAULT_PROVIDER_REGISTRY.get("deepseek"), {
    apiKey: () => "deepseek-secret",
    fetchImpl: async (_input, init) => {
      requestSignal = init?.signal;
      return sseHangResponse([
        { data: JSON.stringify({ type: "response.output_item.added", item: { id: "ws-timeout", type: "web_search_call", status: "in_progress" } }) },
      ], init?.signal);
    },
  });
  await assert.rejects(
    collect(timingOut.completeStream!({ prompt: "latest", model: "deepseek-v4-pro", nativeWebSearch: true, timeoutMs: 60 })),
    (error: unknown) => error instanceof ModelProviderTimeoutError,
  );
  assert.equal(requestSignal?.aborted, true);
});

test("DeepSeek native web stop aborts the shared signal for both search and final streaming requests", async () => {
  const signals: AbortSignal[] = [];
  let secondStarted!: () => void;
  const waitingForSecond = new Promise<void>((resolve) => { secondStarted = resolve; });
  const searched = { id: "ws-stop", type: "web_search_call", status: "completed", action: { type: "open_page", url: "https://example.com/stop" } };
  const provider = createProvider(DEFAULT_PROVIDER_REGISTRY.get("deepseek"), {
    apiKey: () => "deepseek-secret",
    fetchImpl: async (_input, init) => {
      signals.push(init?.signal as AbortSignal);
      if (signals.length === 1) return sseResponse([
        { data: JSON.stringify({ type: "response.output_item.done", item: searched }) },
        { data: JSON.stringify({ type: "response.completed", response: { status: "completed", output: [searched] } }) },
      ]);
      secondStarted();
      return sseHangResponse([
        { data: JSON.stringify({ type: "response.output_text.delta", delta: "<clew_final>部分正文" }) },
      ], init?.signal);
    },
  });
  const controller = new AbortController();
  const consuming = collect(provider.completeStream!({ prompt: "latest", model: "deepseek-v4-pro", nativeWebSearch: true, signal: controller.signal }));
  await waitingForSecond;
  controller.abort();
  await assert.rejects(consuming, (error: unknown) => error instanceof ModelProviderAbortedError);
  assert.equal(signals.length, 2);
  assert.equal(signals.every((signal) => signal.aborted), true);
});

test("OpenAI Responses native web timeout aborts the upstream request instead of producing an offline fallback", async () => {
  let requestSignal: AbortSignal | null | undefined;
  const provider = createProvider(DEFAULT_PROVIDER_REGISTRY.get("openai"), {
    apiKey: () => "openai-secret",
    fetchImpl: async (_input, init) => {
      requestSignal = init?.signal;
      return sseHangResponse([
        { data: JSON.stringify({ type: "response.output_item.added", item: { id: "ws-timeout", type: "web_search_call", status: "in_progress" } }) },
      ], init?.signal);
    },
  });
  await assert.rejects(
    collect(provider.completeStream!({ prompt: "latest", model: "gpt-4.1", nativeWebSearch: true, timeoutMs: 60 })),
    (error: unknown) => {
      assert.ok(error instanceof ModelProviderTimeoutError);
      return true;
    },
  );
  assert.equal(requestSignal?.aborted, true);
});

test("Gemini provider 流式：parts[].text 逐字、usageMetadata 终帧", async () => {
  const provider = createProvider(DEFAULT_PROVIDER_REGISTRY.get("gemini"), {
    apiKey: () => "AIza-test-key",
    fetchImpl: async () =>
      sseResponse([
        { data: JSON.stringify({ candidates: [{ content: { parts: [{ text: "Gemini " }] } }] }) },
        { data: JSON.stringify({ candidates: [{ content: { parts: [{ text: "流式回答" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 13 } }) },
      ]),
  });
  assert.ok(provider instanceof GeminiGroundingProvider);
  const events = await collect(provider.completeStream!({
    prompt: "问题",
    model: "gemini-3.8-flash",
  }));
  assert.equal(deltasOf(events), "Gemini 流式回答");
  const done = doneOf(events);
  assert.deepEqual(done.usage, { inputTokens: 7, outputTokens: 13 });
});

test("Anthropic provider 流式：content_block_delta 逐字、message_start/delta 合成 usage 含缓存写读", async () => {
  const provider = createProvider(DEFAULT_PROVIDER_REGISTRY.get("anthropic"), {
    apiKey: () => "anthropic-secret",
    fetchImpl: async () =>
      sseResponse([
        { event: "message_start", data: JSON.stringify({ type: "message_start", message: { id: "msg_1", model: "claude-sonnet-5-5", usage: { input_tokens: 10, cache_read_input_tokens: 4, cache_creation_input_tokens: 1 } } }) },
        { event: "content_block_start", data: JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }) },
        { event: "content_block_delta", data: JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "逐字" } }) },
        { event: "content_block_delta", data: JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "生成" } }) },
        { event: "content_block_stop", data: JSON.stringify({ type: "content_block_stop", index: 0 }) },
        { event: "message_delta", data: JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 6 } }) },
        { event: "message_stop", data: JSON.stringify({ type: "message_stop" }) },
      ]),
  });
  assert.ok(provider instanceof AnthropicMessagesProvider);
  const events = await collect(provider.completeStream!({ prompt: "问题", model: "claude-sonnet-5-5" }));
  assert.equal(deltasOf(events), "逐字生成");
  const done = doneOf(events);
  assert.equal(done.model, "claude-sonnet-5-5");
  assert.deepEqual(done.usage, { inputTokens: 15, outputTokens: 6, inputCacheHitTokens: 4, inputCacheMissTokens: 10, inputCacheWriteTokens: 1 });
});

test("流式响应非 2xx 时抛 HTTP 错误", async () => {
  const provider = createProvider(DEFAULT_PROVIDER_REGISTRY.get("deepseek"), {
    apiKey: () => "deepseek-secret",
    fetchImpl: async () => new Response("upstream error", { status: 500 }),
  });
  await assert.rejects(collect((provider as OpenAiCompatibleProvider).completeStream!({ prompt: "问题", model: "deepseek-v4-flash" })), /HTTP 500/);
});

test("FakeProvider 流式：按 80 字切片逐段、终帧带 usage/model", async () => {
  const long = "字".repeat(200);
  const provider = new FakeProvider([long]);
  const events = await collect(provider.completeStream!({ prompt: "问题", model: "fake-model" }));
  assert.equal(deltasOf(events), long);
  // 200 字 → 80/80/40 共 3 个 delta + 1 个 done
  assert.equal(events.filter((event) => event.type === "delta").length, 3);
  const done = doneOf(events);
  assert.equal(done.model, "fake-model");
  assert.deepEqual(done.usage, { inputTokens: 10, outputTokens: 20 });
});

/** 推出若干帧后挂起（不关闭流），用于触发空闲超时。abort 时 reject 挂起读（真实 fetch 响应绑在 signal 上，中止即报错）。 */
function sseHangResponse(frames: Array<{ event?: string; data: string }>, signal?: AbortSignal | null): Response {
  const text = frames.map((frame) => `${frame.event ? `event: ${frame.event}\n` : ""}data: ${frame.data}\n\n`).join("");
  const encoded = new TextEncoder().encode(text);
  let index = 0;
  const chunkSize = 7;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index < encoded.length) {
        controller.enqueue(encoded.slice(index, index + chunkSize));
        index += chunkSize;
        return;
      }
      // 数据推完后不再 enqueue、也不 close —— 流挂起。注册 abort：模拟网络层对中止的响应。
      if (signal?.aborted) controller.error(signal.reason ?? new Error("aborted"));
      else signal?.addEventListener("abort", () => controller.error(signal.reason ?? new Error("aborted")), { once: true });
    },
  });
  return new Response(stream, { status: 200 });
}

test("OpenAI 兼容流式接入外部中止信号，暂停/停止不会退化为空闲超时", async () => {
  const external = new AbortController();
  let requestSignal: AbortSignal | null | undefined;
  let markFetchStarted: (() => void) | undefined;
  const fetchStarted = new Promise<void>((resolve) => { markFetchStarted = resolve; });
  const provider = createProvider(DEFAULT_PROVIDER_REGISTRY.get("deepseek"), {
    apiKey: () => "deepseek-secret",
    fetchImpl: async (_input, init) => {
      requestSignal = init?.signal;
      markFetchStarted?.();
      return sseHangResponse([{ data: JSON.stringify({ choices: [{ delta: { reasoning_content: "已收到过程" } }] }) }], init?.signal);
    },
  });
  const pending = collect(provider.completeStream!({
    prompt: "问题",
    model: "deepseek-v4-flash",
    signal: external.signal,
    timeoutMs: 1_000,
  }));
  await fetchStarted;
  await new Promise((resolve) => setImmediate(resolve));
  external.abort();
  await assert.rejects(pending, (error: unknown) => {
    assert.ok(error instanceof ModelProviderAbortedError);
    return true;
  });
  assert.equal(requestSignal?.aborted, true);
});

/** 按 intervalMs 间隔逐块推流（间隔 > timeoutMs 时总时长远超 timeoutMs，但单块间隔 < timeoutMs）。 */
function sseDripResponse(frames: Array<{ event?: string; data: string }>, intervalMs: number): Response {
  const text = frames.map((frame) => `${frame.event ? `event: ${frame.event}\n` : ""}data: ${frame.data}\n\n`).join("");
  const encoded = new TextEncoder().encode(text);
  let index = 0;
  const chunkSize = 7;
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (index >= encoded.length) { controller.close(); return; }
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
      controller.enqueue(encoded.slice(index, index + chunkSize));
      index += chunkSize;
    },
  });
  return new Response(stream, { status: 200 });
}

test("流式空闲超时：推一帧后挂起，超时抛 ModelProviderTimeoutError", async () => {
  const provider = createProvider(DEFAULT_PROVIDER_REGISTRY.get("deepseek"), {
    apiKey: () => "deepseek-secret",
    fetchImpl: async (_input, init) => sseHangResponse([{ data: JSON.stringify({ choices: [{ delta: { content: "只推一帧" } }] }) }], init?.signal),
  });
  await assert.rejects(
    collect((provider as OpenAiCompatibleProvider).completeStream!({ prompt: "问题", model: "deepseek-v4-flash", timeoutMs: 60 })),
    (error: unknown) => {
      assert.ok(error instanceof ModelProviderTimeoutError, `应为空闲超时错误，实得 ${String(error)}`);
      return true;
    },
  );
});

test("流式空闲重置：单块间隔 < 超时但总长 > 超时，流仍完整完成（证闲时非总超时）", async () => {
  // 间隔 40ms、timeoutMs 100ms：全文数十块、总时长 > 100ms，但每块间隔 40ms < 100ms。
  const provider = createProvider(DEFAULT_PROVIDER_REGISTRY.get("deepseek"), {
    apiKey: () => "deepseek-secret",
    fetchImpl: async () =>
      sseDripResponse([
        { data: JSON.stringify({ choices: [{ delta: { content: "第一段" } }] }) },
        { data: JSON.stringify({ choices: [{ delta: { content: "第二段" } }] }) },
        { data: JSON.stringify({ choices: [{ delta: { content: "第三段" } }] }) },
        { data: "[DONE]" },
      ], 40),
  });
  const events = await collect((provider as OpenAiCompatibleProvider).completeStream!({ prompt: "问题", model: "deepseek-v4-flash", timeoutMs: 100 }));
  assert.equal(deltasOf(events), "第一段第二段第三段");
});

test("OpenAI 兼容流式 done 事件携带 finishReason（length = 被截断）", async () => {
  const provider = createProvider(DEFAULT_PROVIDER_REGISTRY.get("deepseek"), {
    apiKey: () => "deepseek-secret",
    fetchImpl: async () =>
      sseResponse([
        { data: JSON.stringify({ choices: [{ delta: { content: "被截断的正文" } }] }) },
        { data: JSON.stringify({ choices: [{ delta: {}, finish_reason: "length" }] }) },
        { data: "[DONE]" },
      ]),
  });
  const events = await collect((provider as OpenAiCompatibleProvider).completeStream!({ prompt: "问题", model: "deepseek-v4-flash" }));
  assert.equal(doneOf(events).finishReason, "length");
});

test("Anthropic 流式 done 事件把 max_tokens 映射为 length", async () => {
  const provider = createProvider(DEFAULT_PROVIDER_REGISTRY.get("anthropic"), {
    apiKey: () => "anthropic-secret",
    fetchImpl: async () =>
      sseResponse([
        { event: "message_start", data: JSON.stringify({ type: "message_start", message: { id: "msg_len", model: "claude-sonnet-5-5", usage: { input_tokens: 3 } } }) },
        { event: "content_block_start", data: JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }) },
        { event: "content_block_delta", data: JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "截断" } }) },
        { event: "content_block_stop", data: JSON.stringify({ type: "content_block_stop", index: 0 }) },
        { event: "message_delta", data: JSON.stringify({ type: "message_delta", delta: { stop_reason: "max_tokens" }, usage: { output_tokens: 4 } }) },
        { event: "message_stop", data: JSON.stringify({ type: "message_stop" }) },
      ]),
  });
  const events = await collect(provider.completeStream!({ prompt: "问题", model: "claude-sonnet-5-5" }));
  assert.equal(doneOf(events).finishReason, "length");
});

test("Gemini 流式 done 事件把 MAX_TOKENS 映射为 length", async () => {
  const provider = createProvider(DEFAULT_PROVIDER_REGISTRY.get("gemini"), {
    apiKey: () => "AIza-test-key",
    fetchImpl: async () =>
      sseResponse([
        { data: JSON.stringify({ candidates: [{ content: { parts: [{ text: "截断" }] }, finishReason: "MAX_TOKENS" }], usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 3 } }) },
      ]),
  });
  const events = await collect(provider.completeStream!({ prompt: "问题", model: "gemini-3.8-flash" }));
  assert.equal(doneOf(events).finishReason, "length");
});

test("OpenAI Responses 流式 incomplete 帧映射 finishReason 为 length", async () => {
  const provider = createProvider(DEFAULT_PROVIDER_REGISTRY.get("openai"), {
    apiKey: () => "openai-secret",
    fetchImpl: async () =>
      sseResponse([
        { event: "response.output_item.added", data: JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_inc" } }) },
        { event: "response.output_text.delta", data: JSON.stringify({ type: "response.output_text.delta", item_id: "msg_inc", delta: "截断" }) },
        { event: "response.output_item.done", data: JSON.stringify({ type: "response.output_item.done", output_index: 0, item: { type: "message", id: "msg_inc" } }) },
        { event: "response.incomplete", data: JSON.stringify({ type: "response.incomplete", response: { incomplete_details: { reason: "max_output_tokens" } } }) },
      ]),
  });
  const events = await collect(provider.completeStream!({ prompt: "问题", model: "gpt-4.1" }));
  assert.equal(doneOf(events).finishReason, "length");
});

test("非 2xx 响应抛出带 status 的 ModelProviderHttpError（429 与 400）", async () => {
  const rateLimited = createProvider(DEFAULT_PROVIDER_REGISTRY.get("deepseek"), {
    apiKey: () => "deepseek-secret",
    fetchImpl: async () => new Response("rate limited", { status: 429 }),
  });
  await assert.rejects(
    collect((rateLimited as OpenAiCompatibleProvider).completeStream!({ prompt: "问题", model: "deepseek-v4-flash" })),
    (error: unknown) => {
      assert.ok(error instanceof ModelProviderHttpError);
      assert.equal(error.status, 429);
      return true;
    },
  );
  const badRequest = createProvider(DEFAULT_PROVIDER_REGISTRY.get("deepseek"), {
    apiKey: () => "deepseek-secret",
    fetchImpl: async () => new Response("bad request", { status: 400 }),
  });
  await assert.rejects(
    collect((badRequest as OpenAiCompatibleProvider).completeStream!({ prompt: "问题", model: "deepseek-v4-flash" })),
    (error: unknown) => {
      assert.ok(error instanceof ModelProviderHttpError);
      assert.equal(error.status, 400);
      return true;
    },
  );
});


test("DeepSeek native tool call arguments can span SSE frames without entering the answer text", async () => {
  const argumentsJson = JSON.stringify({ query: "公开会议最新公告" });
  const frame = (delta: Record<string, unknown>, finish_reason?: string) => ({
    data: JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish_reason ?? null }] }),
  });
  const provider = createProvider(DEFAULT_PROVIDER_REGISTRY.get("deepseek"), {
    apiKey: () => "fixture",
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      assert.equal(body.tools[0].function.name, "web_search");
      assert.equal(body.tool_choice, "auto");
      return sseResponse([
        frame({ content: "先查资料。" }),
        frame({ tool_calls: [{ index: 0, id: "call_ws_1", type: "function", function: { name: "web_search", arguments: argumentsJson.slice(0, 10) } }] }),
        frame({ tool_calls: [{ index: 0, function: { arguments: argumentsJson.slice(10) } }] }, "tool_calls"),
        { data: "[DONE]" },
      ]);
    },
  });
  const events = await collect(provider.completeStream!({
    prompt: "会议",
    model: "deepseek-v4-flash",
    tools: [{
      type: "function",
      function: {
        name: "web_search",
        description: "Search web",
        parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
      },
    }],
    toolChoice: "auto",
  }));
  assert.equal(deltasOf(events), "先查资料。");
  const toolCalls = events.filter((e) => e.type === "tool_call");
  assert.equal(toolCalls.length, 1);
  assert.equal(toolCalls[0]?.toolName, "web_search");
  assert.deepEqual(toolCalls[0]?.args, { query: "公开会议最新公告" });
  assert.equal(doneOf(events).finishReason, "tool_calls");
});

test("ModelGateway.testConnection requests maxTokens: 16 for Responses API compatibility", async () => {
  const provider = new FakeProvider(["ok"]);
  const gateway = new ModelGateway(provider, { model: "gpt-4.1" });
  const result = await gateway.testConnection();
  assert.deepEqual(result, { ok: true, model: "gpt-4.1" });
  assert.equal(provider.calls.length, 1);
  assert.equal(provider.calls[0]?.maxTokens, 16);
});
