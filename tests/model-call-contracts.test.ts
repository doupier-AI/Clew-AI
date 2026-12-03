import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_MODEL_BUDGET_LIMITS,
  DEFAULT_PROVIDER_REGISTRY,
  ModelBudgetReassemblyRequiredError,
  ModelBudgetUnsatisfiableError,
  ModelGateway,
  OpenAiCompatibleProvider,
  ProviderRuntimeResolver,
  appliedModelBudget,
  assertResolvedBudget,
  createPromptEnvelope,
  observePromptEnvelope,
  resolveModelBudget,
  resolveModelBudgetLimits,
  resolveThinkingCapability,
  type ModelCallEvent,
  type ModelProviderRequest,
} from "@clew/model-gateway";

const envelope = createPromptEnvelope({
  purpose: "research_body",
  promptVersion: "test-prompt-v1",
  messages: [
    { role: "system", content: "stable rule" },
    { role: "user", content: "private question" },
    { role: "assistant", content: "prior answer" },
    { role: "tool", toolCallId: "call-1", content: "private evidence" },
  ],
  outputContract: { format: "text", contractVersion: "body-v1", minimumBodyTokens: 512 },
});

test("Prompt Envelope preserves roles while its observation excludes all message bodies", () => {
  const observation = observePromptEnvelope(envelope);
  assert.deepEqual(observation.roleCounts, { system: 1, user: 1, assistant: 1, tool: 1 });
  assert.equal(observation.messageCount, 4);
  assert.equal(observation.outputContract.minimumBodyTokens, 512);
  assert.doesNotMatch(JSON.stringify(observation), /stable rule|private question|prior answer|private evidence|call-1/);
});

test("Model Budget Policy makes resolved and unsatisfiable outcomes explicit", () => {
  const resolved = assertResolvedBudget(resolveModelBudget({
    envelope,
    requested: { maxInputTokens: 8_000, maxOutputTokens: 4_000, minimumBodyTokens: 512, thinking: true },
    limits: { contextWindowTokens: 12_000, maxOutputTokens: 3_000, reasoningBudgetMode: "shared_output" },
  }));
  assert.equal(resolved.maxOutputTokens, 3_000);
  assert.equal(resolved.reasoningBudgetMode, "shared_output");
  assert.deepEqual(appliedModelBudget(resolved), { maxOutputTokens: 3_000, thinking: true });

  assert.throws(() => assertResolvedBudget(resolveModelBudget({
    envelope,
    requested: { maxInputTokens: 8_000, maxOutputTokens: 4_000, minimumBodyTokens: 512, thinking: false },
    limits: { contextWindowTokens: 12_000, maxOutputTokens: 128, reasoningBudgetMode: "none" },
  })), ModelBudgetUnsatisfiableError);
});

test("Model Budget Policy requests one orchestration reassembly instead of truncating an oversized envelope", () => {
  const oversized = createPromptEnvelope({
    purpose: "research_body",
    promptVersion: "test-prompt-v1",
    system: "rule",
    user: "材料".repeat(2_000),
    outputContract: { format: "text", contractVersion: "body-v1", minimumBodyTokens: 512 },
  });
  const resolution = resolveModelBudget({
    envelope: oversized,
    requested: { maxInputTokens: 1_000, maxOutputTokens: 1_000, minimumBodyTokens: 512, thinking: false },
    limits: { contextWindowTokens: 2_000, maxOutputTokens: 1_000, reasoningBudgetMode: "none" },
  });
  assert.equal(resolution.status, "reassembly_required");
  assert.throws(() => assertResolvedBudget(resolution), ModelBudgetReassemblyRequiredError);
});

test("OpenAI-compatible Adapter maps roles and applies the exact resolved budget", async () => {
  let body: Record<string, unknown> | undefined;
  const provider = new OpenAiCompatibleProvider({
    definition: DEFAULT_PROVIDER_REGISTRY.get("deepseek"),
    apiKey: () => "secret",
    fetchImpl: async (_input, init) => {
      body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(JSON.stringify({
        model: "deepseek-v4-flash",
        choices: [{ finish_reason: "stop", message: { content: "answer" } }],
        usage: { prompt_tokens: 20, completion_tokens: 7 },
      }), { status: 200, headers: { "content-type": "application/json" } });
    },
  });
  let event: ModelCallEvent | undefined;
  const gateway = new ModelGateway(provider, { buildFingerprint: "build-test", onCall: (value) => { event = value; } });

  await gateway.answerResearchConversation([{ role: "user", content: "question" }], {
    thinking: true,
    maxTokens: 1_234,
    context: { purpose: "research_chat", promptVersion: "chat-test-v1" },
  });

  assert.equal(body?.max_tokens, 1_234);
  assert.deepEqual((body?.messages as Array<{ role: string }>).map((message) => message.role), ["system", "user"]);
  assert.deepEqual(body?.thinking, { type: "enabled" });
  assert.ok(event?.requestedBudget && event.resolvedBudget && event.appliedBudget);
  assert.equal(event?.requestedBudget.maxOutputTokens, 1_234);
  assert.equal(event?.resolvedBudget.maxOutputTokens, 1_234);
  assert.equal(event?.appliedBudget.maxOutputTokens, 1_234);
  assert.deepEqual(event?.usage, { inputTokens: 20, outputTokens: 7 });
  assert.equal(event?.finishReason, "stop");
  assert.equal(event?.availability.status, "available");
  assert.equal(event?.buildFingerprint, "build-test");
});

test("empty and length-limited provider results produce stable diagnostics", async () => {
  const events: ModelCallEvent[] = [];
  let call = 0;
  const provider = {
    name: "diagnostic-provider",
    async complete() {
      call += 1;
      return call === 1
        ? { model: "diagnostic-model", content: "", finishReason: "stop" }
        : { model: "diagnostic-model", content: "partial", finishReason: "length" };
    },
  };
  const gateway = new ModelGateway(provider, { onCall: (event) => { events.push(event); } });
  await assert.rejects(() => gateway.answerResearchConversation([{ role: "user", content: "question" }]), /empty answer/);
  await gateway.answerResearchConversation([{ role: "user", content: "question" }]);
  assert.equal(events[0]?.completionDiagnostic, "empty_body");
  assert.equal(events[1]?.completionDiagnostic, "length");
});

test("citation attribution uses a dedicated JSON-only non-thinking model purpose", async () => {
  let request: ModelProviderRequest | undefined;
  let event: ModelCallEvent | undefined;
  const gateway = new ModelGateway({
    name: "attribution-provider",
    async complete(value) {
      request = value;
      return { model: "attribution-model", content: '{"attributions":[]}', finishReason: "stop" };
    },
  }, { onCall: (value) => { event = value; } });

  const output = await gateway.produceCitationAttributions({
    batchId: "body-1",
    mode: "discover",
    body: { startOffset: 0, endOffset: 7, content: "Node 24" },
    sources: [{ sourceOrdinal: 1, content: "Node 24 is LTS." }],
    nativeCandidates: [],
  });

  assert.equal(output, '{"attributions":[]}');
  assert.deepEqual(request?.responseFormat, { type: "json_object" });
  assert.equal(request?.thinking, false);
  assert.equal(request?.temperature, 0);
  assert.equal(request?.maxTokens, 4_096);
  assert.match(request?.prompt ?? "", /exact text selectors/);
  assert.match(request?.prompt ?? "", /JavaScript UTF-16 ranges/);
  assert.equal(event?.context.purpose, "citation_attribution");
  assert.equal(event?.promptVersion, "citation-attribution-producer-v1");
  assert.equal(event?.envelope.outputContract.format, "json_object");
});

test("tiered model budget limits unlock large-output flagship models while keeping legacy/custom models at 16k", async () => {
  assert.equal(DEFAULT_MODEL_BUDGET_LIMITS.maxOutputTokens, 16_000);
  // Confirmed high-output flagship/reasoning models
  assert.equal(resolveModelBudgetLimits({ providerId: "deepseek", baseUrl: "https://api.deepseek.com", model: "deepseek-v4-pro" }).maxOutputTokens, 64_000);
  assert.equal(resolveModelBudgetLimits({ providerId: "deepseek", baseUrl: "https://api.deepseek.com", model: "deepseek-flash" }).maxOutputTokens, 64_000);
  assert.equal(resolveModelBudgetLimits({ providerId: "anthropic", baseUrl: "https://api.anthropic.com/v1", model: "claude-sonnet-5-5" }).maxOutputTokens, 64_000);
  assert.equal(resolveModelBudgetLimits({ providerId: "anthropic", baseUrl: "https://api.anthropic.com/v1", model: "claude-sonnet-4-5" }).maxOutputTokens, 32_000);
  assert.equal(resolveModelBudgetLimits({ providerId: "gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta", model: "gemini-4-argon" }).maxOutputTokens, 64_000);
  assert.equal(resolveModelBudgetLimits({ providerId: "gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta", model: "gemini-3.5-flash-lite" }).maxOutputTokens, 32_000);
  assert.equal(resolveModelBudgetLimits({ providerId: "gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta", model: "gemini-2.5-pro" }).maxOutputTokens, 32_000);
  assert.equal(resolveModelBudgetLimits({ providerId: "openai", baseUrl: "https://api.openai.com/v1", model: "gpt-5.2" }).maxOutputTokens, 64_000);
  assert.equal(resolveModelBudgetLimits({ providerId: "openai", baseUrl: "https://api.openai.com/v1", model: "gpt-4.1" }).maxOutputTokens, 32_000);
  // Legacy / unknown / custom endpoints conservatively stay at 16k
  assert.equal(resolveModelBudgetLimits({ providerId: "deepseek", baseUrl: "https://api.deepseek.com", model: "deepseek-chat" }).maxOutputTokens, 16_000);
  assert.equal(resolveModelBudgetLimits({ providerId: "openai", baseUrl: "https://api.openai.com/v1", model: "gpt-4o" }).maxOutputTokens, 16_000);
  assert.equal(resolveModelBudgetLimits({ providerId: "anthropic", baseUrl: "https://api.anthropic.com/v1", model: "claude-3-5-sonnet-20241022" }).maxOutputTokens, 16_000);
  assert.equal(resolveModelBudgetLimits({ providerId: "gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta", model: "gemini-2.0-flash" }).maxOutputTokens, 16_000);
  assert.equal(resolveModelBudgetLimits({ providerId: "custom", baseUrl: "https://proxy.example/v1", model: "deepseek-v4-pro" }).maxOutputTokens, 16_000);
  assert.equal(resolveModelBudgetLimits({ providerId: "custom", baseUrl: "https://api.xiaomimimo.com/v1", model: "mimo-v2.5-pro" }).maxOutputTokens, 16_000);
  assert.deepEqual(resolveModelBudgetLimits({ providerId: "custom", baseUrl: "https://api.siliconflow.cn/v1", model: "Pro/deepseek-ai/DeepSeek-V3.2" }), DEFAULT_MODEL_BUDGET_LIMITS);
  assert.deepEqual(resolveModelBudgetLimits({ providerId: "dashscope", baseUrl: "https://proxy.example/v1", model: "qwen3-235b-a22b" }), DEFAULT_MODEL_BUDGET_LIMITS);

  // Built-in domestic official providers get verified context/output tiers
  assert.deepEqual(
    resolveModelBudgetLimits({ providerId: "dashscope", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", model: "qwen3-235b-a22b" }),
    { contextWindowTokens: 128_000, maxOutputTokens: 32_000, reasoningBudgetMode: "shared_output" },
  );
  assert.deepEqual(
    resolveModelBudgetLimits({ providerId: "dashscope", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", model: "qwq-plus" }),
    { contextWindowTokens: 128_000, maxOutputTokens: 32_000, reasoningBudgetMode: "shared_output" },
  );
  assert.equal(resolveModelBudgetLimits({ providerId: "dashscope", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", model: "qwen-plus" }).contextWindowTokens, 128_000);
  assert.equal(resolveModelBudgetLimits({ providerId: "dashscope", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", model: "qwen-plus" }).maxOutputTokens, 16_000);
  assert.equal(resolveModelBudgetLimits({ providerId: "dashscope", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", model: "qwen-max" }).contextWindowTokens, 128_000);
  assert.equal(resolveModelBudgetLimits({ providerId: "dashscope", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", model: "qwen-turbo" }).contextWindowTokens, 128_000);
  assert.equal(resolveModelBudgetLimits({ providerId: "moonshot", baseUrl: "https://api.moonshot.cn/v1", model: "kimi-k2.5" }).maxOutputTokens, 32_000);
  assert.equal(resolveModelBudgetLimits({ providerId: "moonshot", baseUrl: "https://api.moonshot.cn/v1", model: "kimi-k2-0711-preview" }).contextWindowTokens, 128_000);
  assert.equal(resolveModelBudgetLimits({ providerId: "moonshot", baseUrl: "https://api.moonshot.cn/v1", model: "moonshot-v1-128k" }).contextWindowTokens, 128_000);
  assert.equal(resolveModelBudgetLimits({ providerId: "moonshot", baseUrl: "https://api.moonshot.cn/v1", model: "moonshot-v1-128k" }).maxOutputTokens, 16_000);
  assert.equal(resolveModelBudgetLimits({ providerId: "moonshot", baseUrl: "https://api.moonshot.cn/v1", model: "moonshot-v1-32k" }).contextWindowTokens, 32_000);
  assert.equal(resolveModelBudgetLimits({ providerId: "moonshot", baseUrl: "https://api.moonshot.cn/v1", model: "moonshot-v1-32k" }).maxOutputTokens, 16_000);
  assert.equal(resolveModelBudgetLimits({ providerId: "zhipu", baseUrl: "https://open.bigmodel.cn/api/paas/v4", model: "glm-4.6" }).maxOutputTokens, 32_000);
  assert.equal(resolveModelBudgetLimits({ providerId: "zhipu", baseUrl: "https://open.bigmodel.cn/api/paas/v4", model: "glm-4.5-flash" }).maxOutputTokens, 32_000);
  assert.equal(resolveModelBudgetLimits({ providerId: "zhipu", baseUrl: "https://open.bigmodel.cn/api/paas/v4", model: "glm-z1-air" }).maxOutputTokens, 32_000);
  assert.equal(resolveModelBudgetLimits({ providerId: "siliconflow", baseUrl: "https://api.siliconflow.cn/v1", model: "deepseek-ai/DeepSeek-V3.2" }).maxOutputTokens, 32_000);
  assert.equal(resolveModelBudgetLimits({ providerId: "siliconflow", baseUrl: "https://api.siliconflow.cn/v1", model: "Pro/deepseek-ai/DeepSeek-R1" }).maxOutputTokens, 32_000);
  assert.equal(resolveModelBudgetLimits({ providerId: "siliconflow", baseUrl: "https://api.siliconflow.cn/v1", model: "Qwen/Qwen3-235B-A22B" }).maxOutputTokens, 32_000);

  // ProviderRuntimeResolver + ModelGateway.streamDirectChatStep threads tiered budget limits without 16k truncation
  const observedMaxTokens: number[] = [];
  const resolver = new ProviderRuntimeResolver(
    DEFAULT_PROVIDER_REGISTRY,
    async () => "secret",
    undefined,
    undefined,
    () => ({
      name: "captured",
      async complete() { return { content: "ok", model: "captured" }; },
      async *completeStream(req) {
        observedMaxTokens.push(req.appliedBudget?.maxOutputTokens ?? req.maxTokens ?? 0);
        yield { type: "delta", text: "ok" };
        yield { type: "done", model: req.model, finishReason: "stop" };
      },
    }),
  );
  const now = new Date().toISOString();
  const deepseekRuntime = await resolver.resolve({
    id: "p-ds", providerId: "deepseek", displayName: "DS", baseUrl: "https://api.deepseek.com",
    model: "deepseek-v4-pro", enabled: true, credentialConfigured: true, configurationVersion: 1, createdAt: now, updatedAt: now,
  });
  for await (const _ of deepseekRuntime.gateway.streamDirectChatStep([{ role: "user", content: "hi" }])) { /* consume */ }
  const customRuntime = await resolver.resolve({
    id: "p-custom", providerId: "custom", displayName: "Proxy", baseUrl: "https://proxy.example/v1",
    model: "deepseek-v4-pro", enabled: true, credentialConfigured: true, configurationVersion: 1, createdAt: now, updatedAt: now,
  });
  for await (const _ of customRuntime.gateway.streamDirectChatStep([{ role: "user", content: "hi" }])) { /* consume */ }
  assert.deepEqual(observedMaxTokens, [64_000, 16_000]);

  // Anthropic legacy budget guard inside ModelGateway.prepareRequest aligns thinkingControl and appliedBudget
  const anthropicLegacy = resolveThinkingCapability({
    providerId: "anthropic",
    apiMode: "anthropic_messages",
    baseUrl: "https://api.anthropic.com/v1",
    model: "claude-sonnet-4-5",
  });
  const observedControls: Array<{ value?: string; thinking?: boolean }> = [];
  const anthropicGateway = new ModelGateway({
    name: "anthropic",
    async complete(req) {
      observedControls.push({ value: req.thinkingControl?.value, thinking: req.appliedBudget?.thinking });
      return { content: "ok", model: req.model, finishReason: "stop" };
    },
    async *completeStream(req) {
      observedControls.push({ value: req.thinkingControl?.value, thinking: req.appliedBudget?.thinking });
      yield { type: "delta", text: "ok" };
      yield { type: "done", model: req.model, finishReason: "stop" };
    },
  }, { model: "claude-sonnet-4-5", budgetLimits: { contextWindowTokens: 200_000, maxOutputTokens: 8_000, reasoningBudgetMode: "shared_output" } });
  for await (const _ of anthropicGateway.streamDirectChatStep([{ role: "user", content: "hi" }], {
    thinkingControl: { value: "high", capability: anthropicLegacy },
  })) { /* consume */ }
  assert.deepEqual(observedControls, [{ value: "low", thinking: true }]);
});
