import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_PROVIDER_REGISTRY,
  ModelGateway,
  OFFICIAL_MIMO_OPENAI_BASE_URL,
  createProvider,
  isOfficialMimoEndpoint,
  resolveModelThinkingCapability,
  resolveThinkingCapability,
  type ModelProviderStreamEvent,
} from "@clew/model-gateway";

function jsonResponse(model = "ok"): Response {
  return new Response(JSON.stringify({ model, choices: [{ message: { content: "answer" }, finish_reason: "stop" }] }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function sseResponse(events: unknown[]): Response {
  const body = `${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`;
  return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

async function collect(stream: AsyncIterable<ModelProviderStreamEvent>): Promise<ModelProviderStreamEvent[]> {
  const events: ModelProviderStreamEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

test("集中能力解析大小写不敏感，未知模型与非官方 MiMo 端点不猜测", () => {
  assert.equal(resolveModelThinkingCapability({
    providerId: "DeepSeek", apiMode: "openai_chat_completions", baseUrl: "https://api.deepseek.com", model: "DeepSeek-V4-Pro",
  }).thinkingSupported, true);
  assert.equal(resolveModelThinkingCapability({
    providerId: "custom", apiMode: "openai_chat_completions", baseUrl: `${OFFICIAL_MIMO_OPENAI_BASE_URL}/`, model: "MIMO-V2.5",
  }).thinkingSupported, true);
  assert.equal(resolveModelThinkingCapability({
    providerId: "custom", apiMode: "openai_chat_completions", baseUrl: "https://proxy.example/v1", model: "mimo-v2.5-pro",
  }).thinkingSupported, false);
  assert.equal(resolveModelThinkingCapability({
    providerId: "custom", apiMode: "openai_chat_completions", baseUrl: `${OFFICIAL_MIMO_OPENAI_BASE_URL}?proxy=1`, model: "mimo-v2.5-pro",
  }).thinkingSupported, false);
  assert.equal(resolveModelThinkingCapability({
    providerId: "deepseek", apiMode: "openai_chat_completions", baseUrl: "https://api.deepseek.com", model: "future-model",
  }).thinkingSupported, false);
  assert.equal(resolveModelThinkingCapability({
    providerId: "custom", apiMode: "openai_chat_completions", baseUrl: "https://token-plan-cn-hz.xiaomimimo.com/v1", model: "MIMO-V2.5-PRO",
  }).thinkingSupported, true);
  assert.equal(resolveModelThinkingCapability({
    providerId: "custom", apiMode: "openai_chat_completions", baseUrl: "https://token-plan-cn.xiaomimimo.com/v1", model: "mimo-v2.6-flash",
  }).thinkingSupported, true);
  assert.equal(resolveModelThinkingCapability({
    providerId: "custom", apiMode: "openai_chat_completions", baseUrl: "https://proxy.example/v1", model: "mimo-v2.6-flash",
  }).thinkingSupported, false);
  assert.equal(isOfficialMimoEndpoint("https://token-plan-us-west.xiaomimimo.com/v1/"), true);
  for (const spoofed of [
    "https://token-plan-us-west.xiaomimimo.com.evil.example/v1",
    "https://xiaomimimo.com.evil.example/v1",
    "https://user@token-plan-us.xiaomimimo.com/v1",
    "https://token-plan-us.xiaomimimo.com/v1?token=secret",
    "http://token-plan-us.xiaomimimo.com/v1",
    "https://token-plan-us.xiaomimimo.com/v2",
  ]) assert.equal(isOfficialMimoEndpoint(spoofed), false, spoofed);
});

test("OpenAI-Compatible thinking.type 对支持模型发 enabled/disabled，对未知模型完全省略", async () => {
  const bodies: Array<Record<string, unknown>> = [];
  const fetchImpl: typeof fetch = async (_input, init) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return jsonResponse();
  };
  const provider = createProvider(DEFAULT_PROVIDER_REGISTRY.get("custom"), {
    apiKey: () => "secret",
    baseUrl: OFFICIAL_MIMO_OPENAI_BASE_URL,
    fetchImpl,
  });

  await provider.complete({ prompt: "q", model: "MiMo-V2.5-Pro", thinking: true });
  await provider.complete({ prompt: "q", model: "mimo-v2.5", thinking: false });
  await provider.complete({ prompt: "q", model: "mimo-unknown", thinking: true });

  assert.deepEqual(bodies[0]?.thinking, { type: "enabled" });
  assert.equal(bodies[0]?.model, "MiMo-V2.5-Pro", "实际发包 model ID 必须保持原样");
  assert.deepEqual(bodies[1]?.thinking, { type: "disabled" });
  assert.equal(Object.hasOwn(bodies[2] ?? {}, "thinking"), false);
});

test("DeepSeek Flash weak-marker extraction explicitly disables provider thinking", async () => {
  const bodies: Array<Record<string, unknown>> = [];
  const provider = createProvider(DEFAULT_PROVIDER_REGISTRY.get("deepseek"), {
    apiKey: () => "fixture-key",
    fetchImpl: async (_input, init) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return jsonResponse("deepseek-flash");
    },
  });
  const gateway = new ModelGateway(provider, { model: "deepseek-flash" });
  await gateway.extractTermMarkers({
    phase: "full",
    blocks: [{ ordinal: 0, text: "向量数据库通过余弦相似度检索内容。" }],
    coveredTerms: [],
    nodeDepth: 0,
  });
  assert.deepEqual(bodies[0]?.thinking, { type: "disabled" });
  assert.deepEqual(bodies[0]?.response_format, { type: "json_object" });
});

test("当前能力快照显式覆盖目录，实际发包不回退到过期支持结论", async () => {
  const blockedBodies: Array<Record<string, unknown>> = [];
  const blocked = createProvider(DEFAULT_PROVIDER_REGISTRY.get("custom"), {
    apiKey: () => "secret",
    baseUrl: OFFICIAL_MIMO_OPENAI_BASE_URL,
    thinkingSupported: () => false,
    fetchImpl: async (_input, init) => {
      blockedBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return jsonResponse();
    },
  });
  await blocked.complete({ prompt: "q", model: "mimo-v2.5", thinking: true });
  assert.equal(Object.hasOwn(blockedBodies[0] ?? {}, "thinking"), false);

  const enabledBodies: Array<Record<string, unknown>> = [];
  const enabled = createProvider(DEFAULT_PROVIDER_REGISTRY.get("custom"), {
    apiKey: () => "secret",
    baseUrl: "https://models.example.com/v1",
    thinkingSupported: () => true,
    fetchImpl: async (_input, init) => {
      enabledBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return jsonResponse();
    },
  });
  await enabled.complete({ prompt: "q", model: "verified-custom-model", thinking: true });
  assert.deepEqual(enabledBodies[0]?.thinking, { type: "enabled" });
});

test("MiMo 2.6 Flash weak-marker extraction disables thinking on its official endpoint", async () => {
  const bodies: Array<Record<string, unknown>> = [];
  const provider = createProvider(DEFAULT_PROVIDER_REGISTRY.get("custom"), {
    apiKey: () => "fixture-key",
    baseUrl: "https://token-plan-cn.xiaomimimo.com/v1",
    fetchImpl: async (_input, init) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return jsonResponse("mimo-v2.6-flash");
    },
  });
  const gateway = new ModelGateway(provider, { model: "mimo-v2.6-flash" });
  await gateway.extractTermMarkers({ phase: "full", blocks: [{ ordinal: 0, text: "点积把对应位置的数字相乘后相加。" }], coveredTerms: ["点积"], conceptPath: ["点积"], nodeDepth: 3 });
  assert.deepEqual(bodies[0]?.thinking, { type: "disabled" });
  assert.deepEqual(bodies[0]?.response_format, { type: "json_object" });
});

test("官方 MiMo reasoning_content 作为独立推理事件流，不混入正文", async () => {
  const provider = createProvider(DEFAULT_PROVIDER_REGISTRY.get("custom"), {
    apiKey: () => "secret",
    baseUrl: OFFICIAL_MIMO_OPENAI_BASE_URL,
    fetchImpl: async () => sseResponse([
      { model: "mimo-v2.5", choices: [{ delta: { reasoning_content: "先分析" } }] },
      { model: "mimo-v2.5", choices: [{ delta: { content: "正文" }, finish_reason: "stop" }] },
    ]),
  });
  assert.equal(typeof provider.completeStream, "function");
  const events = await collect(provider.completeStream!({ prompt: "q", model: "mimo-v2.5", thinking: true }));
  assert.deepEqual(events.filter((event) => event.type === "reasoning"), [{ type: "reasoning", text: "先分析" }]);
  assert.deepEqual(events.filter((event) => event.type === "delta"), [{ type: "delta", text: "正文" }]);
});

test("Anthropic legacy budget provider respects maxOutputTokens guard over the wire (steps down or disables thinking)", async () => {
  const bodies: Array<Record<string, unknown>> = [];
  const provider = createProvider(DEFAULT_PROVIDER_REGISTRY.get("anthropic"), {
    apiKey: () => "anthropic-key",
    fetchImpl: async (_input, init) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(JSON.stringify({
        id: "msg_1",
        type: "message",
        role: "assistant",
        model: "claude-sonnet-4-5",
        content: [{ type: "text", text: "ok" }],
        stop_reason: "end_turn",
        usage: { input_tokens: 10, output_tokens: 5 },
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    },
  });
  const capability = {
    status: "supported" as const,
    protocol: "anthropic_budget" as const,
    values: ["off" as const, "low" as const, "medium" as const, "high" as const],
    defaultValue: "medium" as const,
    canDisable: true,
    output: "reasoning_content" as const,
    source: "test",
  };
  await provider.complete({
    prompt: "q",
    model: "claude-sonnet-4-5",
    maxTokens: 8_000,
    thinkingControl: { value: "high", capability },
  });
  await provider.complete({
    prompt: "q",
    model: "claude-sonnet-4-5",
    maxTokens: 3_000,
    thinkingControl: { value: "low", capability },
  });
  assert.deepEqual(bodies[0]?.thinking, { type: "enabled", budget_tokens: 4_096 });
  assert.deepEqual(bodies[1]?.thinking, { type: "disabled" });
});

test("openai_chat_completions 被动透传未知能力模型思考流且不发非标出站参数，显式关闭时抑制", async () => {
  const bodies: Array<Record<string, unknown>> = [];
  const provider = createProvider(DEFAULT_PROVIDER_REGISTRY.get("custom"), {
    apiKey: () => "secret",
    baseUrl: "https://proxy.example/v1",
    fetchImpl: async (_input, init) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return sseResponse([
        { model: "qwen3-proxy", choices: [{ delta: { reasoning_content: "被动思考" } }] },
        { model: "qwen3-proxy", choices: [{ delta: { content: "最终回答" }, finish_reason: "stop" }] },
      ]);
    },
  });

  // 1) 直调 provider（无 thinkingControl 且未传 thinking: false）透传 reasoning，且不发出站非标参数
  const directEvents = await collect(provider.completeStream!({ prompt: "q", model: "qwen3-proxy" }));
  assert.deepEqual(directEvents.filter((event) => event.type === "reasoning"), [{ type: "reasoning", text: "被动思考" }]);
  assert.deepEqual(directEvents.filter((event) => event.type === "delta"), [{ type: "delta", text: "最终回答" }]);
  assert.equal(Object.hasOwn(bodies[0] ?? {}, "thinking"), false);
  assert.equal(Object.hasOwn(bodies[0] ?? {}, "reasoning_effort"), false);

  // 2) ModelGateway.streamDirectChatStep 传入 unknownThinkingCapability（provider_default）同样透传被动思考流
  const unknownCapability = resolveThinkingCapability({
    providerId: "custom",
    apiMode: "openai_chat_completions",
    baseUrl: "https://proxy.example/v1",
    model: "qwen3-proxy",
  });
  const gateway = new ModelGateway(provider, { model: "qwen3-proxy" });
  let gatewayAnswer = "";
  let gatewayThinking = "";
  for await (const delta of gateway.streamDirectChatStep([{ role: "user", content: "q" }], {
    thinkingControl: { value: "provider_default", capability: unknownCapability },
    onThinking: (text, kind) => {
      assert.equal(kind, "reasoning_content");
      gatewayThinking += text;
    },
  })) {
    gatewayAnswer += delta;
  }
  assert.equal(gatewayThinking, "被动思考");
  assert.equal(gatewayAnswer, "最终回答");
  assert.equal(Object.hasOwn(bodies[1] ?? {}, "thinking"), false);
  assert.equal(Object.hasOwn(bodies[1] ?? {}, "reasoning_effort"), false);

  // 3) 显式关闭（thinking: false 或 thinkingControl.value === "off" 或 protocol === "not_applicable"）时抑制输出
  const suppressedBool = await collect(provider.completeStream!({ prompt: "q", model: "qwen3-proxy", thinking: false }));
  assert.equal(suppressedBool.some((event) => event.type === "reasoning"), false);
  const suppressedOff = await collect(provider.completeStream!({
    prompt: "q",
    model: "qwen3-proxy",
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
  assert.equal(suppressedOff.some((event) => event.type === "reasoning"), false);
  const notApplicable = resolveThinkingCapability({
    providerId: "openai",
    apiMode: "openai_responses",
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-4.1",
  });
  const suppressedNotApplicable = await collect(provider.completeStream!({
    prompt: "q",
    model: "qwen3-proxy",
    thinkingControl: { value: "off", capability: notApplicable },
  }));
  assert.equal(suppressedNotApplicable.some((event) => event.type === "reasoning"), false);
});
