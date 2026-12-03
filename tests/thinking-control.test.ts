import assert from "node:assert/strict";
import test from "node:test";
import { normalizeThinkingValue, type ThinkingExecution, toResearchMessageBody } from "@clew/capture-contracts";
import {
  aiSdkThinkingProviderOptions,
  clampThinkingForBudgetCeiling,
  resolveThinkingCapability,
  subscriptionThinkingCapability,
  thinkingRequestFields,
  ChatGptPlanResponsesProvider,
  createProvider,
  DEFAULT_PROVIDER_REGISTRY,
  ModelGateway,
} from "@clew/model-gateway";

const deepseek = resolveThinkingCapability({ providerId: "deepseek", apiMode: "openai_chat_completions", baseUrl: "https://api.deepseek.com", model: "deepseek-flash" });
const account = subscriptionThinkingCapability({ supported_reasoning_levels: ["low", "medium", "high", "xhigh", "max", "ultra"].map(effort => ({ effort })),
  default_reasoning_level: "low", supports_reasoning_summaries: true, supports_reasoning_summary_parameter: true });
function sse(frames: unknown[]) { return new Response(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join(""), {headers:{"content-type":"text/event-stream"}}); }

test("account effort metadata distinguishes mandatory thinking, true none, balanced defaults, and unknown", () => {
  assert.equal(account.canDisable, false);
  assert.equal(account.defaultValue, "low");
  assert.equal(normalizeThinkingValue("off", account), "low");
  assert.deepEqual(deepseek.values, ["off", "low", "high", "max"]);
  assert.equal(deepseek.defaultValue, "low");
  assert.equal(normalizeThinkingValue("max", deepseek), "max");
  assert.equal(normalizeThinkingValue("on", deepseek), "low");
  assert.equal(normalizeThinkingValue("medium", deepseek), "low");
  assert.throws(() => thinkingRequestFields({ value: "on", capability: deepseek }), /thinking_unavailable/);
  assert.throws(() => thinkingRequestFields({ value: "medium", capability: deepseek }), /thinking_unavailable/);
  const anthropicAdaptive = resolveThinkingCapability({ providerId: "anthropic", apiMode: "anthropic_messages", baseUrl: "https://api.anthropic.com", model: "claude-sonnet-5-5" });
  assert.equal(anthropicAdaptive.protocol, "anthropic_adaptive");
  assert.equal(anthropicAdaptive.defaultValue, "medium");
  const anthropicLegacy = resolveThinkingCapability({ providerId: "anthropic", apiMode: "anthropic_messages", baseUrl: "https://api.anthropic.com", model: "claude-sonnet-4-5" });
  assert.equal(anthropicLegacy.protocol, "anthropic_budget");
  assert.deepEqual(anthropicLegacy.values, ["off", "low", "medium", "high"]);
  assert.equal(anthropicLegacy.defaultValue, "medium");
  const geminiLevel = resolveThinkingCapability({ providerId: "gemini", apiMode: "gemini_generate_content", baseUrl: "https://generativelanguage.googleapis.com", model: "gemini-4-argon" });
  assert.equal(geminiLevel.protocol, "gemini_level");
  assert.equal(geminiLevel.defaultValue, "medium");
  const geminiLegacy = resolveThinkingCapability({ providerId: "gemini", apiMode: "gemini_generate_content", baseUrl: "https://generativelanguage.googleapis.com", model: "gemini-2.5-pro" });
  assert.equal(geminiLegacy.protocol, "gemini_budget");
  assert.deepEqual(geminiLegacy.values, ["low", "medium", "high"]);
  assert.equal(geminiLegacy.canDisable, false);
  assert.equal(geminiLegacy.defaultValue, "medium");
  assert.equal(normalizeThinkingValue("off", geminiLegacy), "medium");
  assert.throws(() => thinkingRequestFields({ value: "off", capability: geminiLegacy }), /thinking_unavailable/);
  assert.throws(() => aiSdkThinkingProviderOptions({ value: "off", capability: geminiLegacy }), /thinking_unavailable/);
  assert.equal(clampThinkingForBudgetCeiling({ value: "medium", capability: geminiLegacy }, 1_500)?.value, "low");

  const geminiFlash = resolveThinkingCapability({ providerId: "gemini", apiMode: "gemini_generate_content", baseUrl: "https://generativelanguage.googleapis.com", model: "gemini-2.5-flash" });
  assert.equal(geminiFlash.protocol, "gemini_budget");
  assert.deepEqual(geminiFlash.values, ["off", "low", "medium", "high"]);
  assert.equal(geminiFlash.canDisable, true);
  assert.deepEqual(thinkingRequestFields({ value: "off", capability: geminiFlash }), { thinkingConfig: { thinkingBudget: 0, includeThoughts: false } });
  const geminiLite = resolveThinkingCapability({ providerId: "gemini", apiMode: "gemini_generate_content", baseUrl: "https://generativelanguage.googleapis.com", model: "gemini-2.5-flash-lite" });
  assert.equal(geminiLite.canDisable, true);
  assert.deepEqual(geminiLite.values, ["off", "low", "medium", "high"]);

  const openaiGpt5 = resolveThinkingCapability({ providerId: "openai", apiMode: "openai_responses", baseUrl: "https://api.openai.com/v1", model: "gpt-5" });
  assert.equal(openaiGpt5.status, "supported");
  assert.equal(openaiGpt5.protocol, "responses_reasoning");
  assert.deepEqual(openaiGpt5.values, ["off", "low", "medium", "high"]);
  assert.equal(openaiGpt5.defaultValue, "medium");
  assert.equal(openaiGpt5.canDisable, true);
  assert.equal(openaiGpt5.output, "summary");
  assert.deepEqual(thinkingRequestFields({ value: "off", capability: openaiGpt5 }, true), { reasoning: { effort: "none" } });
  assert.deepEqual(aiSdkThinkingProviderOptions({ value: "off", capability: openaiGpt5 }), { openai: { reasoningEffort: "none" } });
  assert.deepEqual(thinkingRequestFields({ value: "medium", capability: openaiGpt5 }, true), { reasoning: { effort: "medium", summary: "auto" } });
  assert.deepEqual(aiSdkThinkingProviderOptions({ value: "medium", capability: openaiGpt5 }), { openai: { reasoningEffort: "medium", reasoningSummary: "auto" } });

  for (const model of ["o3", "o4-mini"]) {
    const openaiReasoning = resolveThinkingCapability({ providerId: "openai", apiMode: "openai_responses", baseUrl: "https://api.openai.com/v1", model });
    assert.equal(openaiReasoning.status, "supported");
    assert.equal(openaiReasoning.protocol, "responses_reasoning");
    assert.deepEqual(openaiReasoning.values, ["low", "medium", "high"]);
    assert.equal(openaiReasoning.defaultValue, "medium");
    assert.equal(openaiReasoning.canDisable, false);
    assert.equal(openaiReasoning.output, "summary");
    assert.throws(() => thinkingRequestFields({ value: "off", capability: openaiReasoning }, true), /thinking_unavailable/);
    assert.throws(() => aiSdkThinkingProviderOptions({ value: "off", capability: openaiReasoning }), /thinking_unavailable/);
    assert.deepEqual(thinkingRequestFields({ value: "high", capability: openaiReasoning }, true), { reasoning: { effort: "high", summary: "auto" } });
    assert.deepEqual(aiSdkThinkingProviderOptions({ value: "high", capability: openaiReasoning }), { openai: { reasoningEffort: "high", reasoningSummary: "auto" } });
  }
  assert.equal(resolveThinkingCapability({ providerId: "openai", apiMode: "openai_chat_completions", baseUrl: "https://api.openai.com/v1", model: "gpt-5" }).status, "unknown");
  assert.equal(resolveThinkingCapability({ providerId: "openai", apiMode: "openai_responses", baseUrl: "https://proxy.example/v1", model: "gpt-5" }).status, "unknown");
  const mimo = resolveThinkingCapability({ providerId: "custom", apiMode: "openai_chat_completions", baseUrl: "https://api.xiaomimimo.com/v1", model: "mimo-v2.5-pro" });
  assert.deepEqual(mimo.values, ["off", "on"]);
  assert.equal(mimo.defaultValue, "off");
  assert.equal(subscriptionThinkingCapability({}).status, "unknown");
  const off = subscriptionThinkingCapability({ supported_reasoning_levels: [{ effort: "none" }, { effort: "low" }], default_reasoning_level: "low" });
  assert.equal(off.canDisable, true);
  assert.equal(off.defaultValue, "low");
  const undeclaredBalanced = subscriptionThinkingCapability({ supported_reasoning_levels: [{ effort: "none" }, { effort: "low" }, { effort: "medium" }, { effort: "high" }] });
  assert.equal(undeclaredBalanced.defaultValue, "medium");
  const undeclaredLowOnly = subscriptionThinkingCapability({ supported_reasoning_levels: [{ effort: "none" }, { effort: "low" }, { effort: "high" }] });
  assert.equal(undeclaredLowOnly.defaultValue, "low");
  assert.deepEqual(thinkingRequestFields({ value: "off", capability: off }), { reasoning: { effort: "none" } });
  assert.throws(() => thinkingRequestFields({ value: "off", capability: account }), /thinking_unavailable/);
  const unknown = resolveThinkingCapability({ providerId: "custom", apiMode: "openai_chat_completions", baseUrl: "https://proxy.example/v1", model: "deepseek-flash" });
  assert.equal(unknown.canDisable, false);
  assert.deepEqual(unknown.values, ["provider_default"]);
});

test("anthropic_budget enforces budget_tokens <= maxOutputTokens - 1024 and low-quota ceiling disables/steps down thinking", () => {
  const anthropicLegacy = resolveThinkingCapability({
    providerId: "anthropic",
    apiMode: "anthropic_messages",
    baseUrl: "https://api.anthropic.com",
    model: "claude-sonnet-4-5",
  });
  // high (24_576) fits in 32_000 -> kept
  assert.deepEqual(thinkingRequestFields({ value: "high", capability: anthropicLegacy }, false, 32_000), {
    thinking: { type: "enabled", budget_tokens: 24_576 },
  });
  assert.deepEqual(aiSdkThinkingProviderOptions({ value: "high", capability: anthropicLegacy }, 32_000), {
    anthropic: { thinking: { type: "enabled", budgetTokens: 24_576 } },
  });
  // high (24_576) exceeds 16_000 - 1_024 -> steps down to medium (10_240)
  assert.deepEqual(thinkingRequestFields({ value: "high", capability: anthropicLegacy }, false, 16_000), {
    thinking: { type: "enabled", budget_tokens: 10_240 },
  });
  assert.deepEqual(aiSdkThinkingProviderOptions({ value: "high", capability: anthropicLegacy }, 16_000), {
    anthropic: { thinking: { type: "enabled", budgetTokens: 10_240 } },
  });
  // medium (10_240) exceeds 8_000 - 1_024 -> steps down to low (4_096)
  assert.deepEqual(thinkingRequestFields({ value: "medium", capability: anthropicLegacy }, false, 8_000), {
    thinking: { type: "enabled", budget_tokens: 4_096 },
  });
  assert.deepEqual(aiSdkThinkingProviderOptions({ value: "medium", capability: anthropicLegacy }, 8_000), {
    anthropic: { thinking: { type: "enabled", budgetTokens: 4_096 } },
  });
  // exact boundary: 5_120 - 1_024 === 4_096 -> low fits; 5_119 -> disabled
  assert.deepEqual(thinkingRequestFields({ value: "low", capability: anthropicLegacy }, false, 5_120), {
    thinking: { type: "enabled", budget_tokens: 4_096 },
  });
  assert.deepEqual(thinkingRequestFields({ value: "low", capability: anthropicLegacy }, false, 5_119), {
    thinking: { type: "disabled" },
  });
  assert.deepEqual(aiSdkThinkingProviderOptions({ value: "low", capability: anthropicLegacy }, 3_000), {
    anthropic: { thinking: { type: "disabled" } },
  });

  // Low-watermark ceiling guard (< 2_048): disables when canDisable, else drops to lowest tier
  assert.equal(clampThinkingForBudgetCeiling({ value: "low", capability: deepseek }, 1_500)?.value, "off");
  assert.equal(clampThinkingForBudgetCeiling({ value: "low", capability: deepseek }, 2_048)?.value, "low");
  assert.equal(clampThinkingForBudgetCeiling({ value: "high", capability: account }, 1_500)?.value, "low");
  assert.equal(clampThinkingForBudgetCeiling({ value: "medium", capability: anthropicLegacy }, 6_000)?.value, "low");
  assert.equal(clampThinkingForBudgetCeiling({ value: "low", capability: anthropicLegacy }, 4_500)?.value, "off");
});

test("each supported DeepSeek choice reaches the actual adapter, including native Responses mapping", async () => {
  for (const value of deepseek.values) {
    let body: any;
    const gateway = new ModelGateway(createProvider(DEFAULT_PROVIDER_REGISTRY.get("deepseek"), {apiKey:()=>"test",fetchImpl:async (_url, init)=> {
      body=JSON.parse(String(init?.body)); return sse([{choices:[{delta:{reasoning_content:"DISPLAYABLE",content:"ANSWER"}}]}, {choices:[{delta:{},finish_reason:"stop"}]}]);
    }}),{model:"deepseek-flash"});
    const control: ThinkingExecution = {value,capability:deepseek};
    let text="", reasoning="";
    for await (const delta of gateway.streamDirectChat([{role:"user",content:"question"}],{system:"system",thinkingControl:control,onThinking:delta=>{reasoning+=delta;}})) text+=delta;
    assert.equal(text,"ANSWER");
    assert.equal(body.thinking.type,value==="off"?"disabled":"enabled");
    assert.equal(body.reasoning_effort,value==="off"?undefined:value);
    assert.equal(reasoning,value==="off"?"":"DISPLAYABLE");
    assert.deepEqual(thinkingRequestFields(control,true),{reasoning:{effort:value==="off"?"none":value}});
  }
});

test("subscription sends selected effort and only declared summary events cross the displayable output boundary",async()=>{
  let body:any;
  const provider=new ChatGptPlanResponsesProvider({accessToken:()=>"test",fetchImpl:async(_url,init)=>{
    body=JSON.parse(String(init?.body)); return sse([
      {type:"response.reasoning_text.delta",delta:"NOT_A_PUBLIC_SUMMARY"},
      {type:"response.reasoning_summary_text.delta",delta:"SUMMARY"},
      {type:"response.output_text.delta",delta:"ANSWER"},
      {type:"response.completed",response:{model:"gpt-6.1-sol"}},
    ]);
  }});
  const gateway=new ModelGateway(provider,{model:"gpt-6.1-sol"});
  for(const value of account.values){
    let answer="",summary="";
    for await(const delta of gateway.streamDirectChat([{role:"user",content:"question"}],{system:"system",thinkingControl:{value,capability:account},onThinking:delta=>{summary+=delta;}}))answer+=delta;
    assert.deepEqual(body.reasoning,{effort:value,summary:"auto"});
    assert.equal(summary,"SUMMARY");assert.equal(answer,"ANSWER");
  }
});

test("displayable thinking and processSteps never enter later conversation body projections",()=>{
  const body=toResearchMessageBody({id:"message",sessionId:"session",role:"assistant",content:"answer",status:"completed",createdAt:"now",updatedAt:"now",
    processSteps:[{id:"s1",seq:0,kind:"reasoning",reasoningKind:"summary",text:"supplier summary",status:"completed",startedAt:"now",completedAt:"now"}]});
  assert.equal(body.content,"answer");assert.equal("processSteps" in body,false);
});

test("subscription keeps public summary parts and reasoning items separate without duplicating completion snapshots", async () => {
  const provider = new ChatGptPlanResponsesProvider({ accessToken: () => "test", fetchImpl: async () => sse([
    { type: "response.reasoning_summary_text.delta", output_index: 0, summary_index: 0, delta: "**检查" },
    { type: "response.reasoning_summary_text.delta", output_index: 0, summary_index: 0, delta: "条件**" },
    { type: "response.reasoning_summary_text.delta", output_index: 0, summary_index: 1, delta: "" },
    { type: "response.reasoning_summary_text.delta", output_index: 0, summary_index: 1, delta: "- 第一项\n- 第二项" },
    { type: "response.reasoning_summary_part.done", output_index: 0, summary_index: 1, part: { type: "summary_text", text: "- 第一项\n- 第二项" } },
    { type: "response.reasoning_summary_text.delta", output_index: 2, summary_index: 0, delta: "**核对结果**" },
    { type: "response.reasoning_text.delta", delta: "NOT_PUBLIC" },
    { type: "response.output_text.delta", delta: "ANSWER" },
    { type: "response.completed", response: { output: [{ type: "reasoning", summary: [{ type: "summary_text", text: "**核对结果**" }] }] } },
  ]) });
  const gateway = new ModelGateway(provider, { model: "gpt-test" });
  let answer = "", thinking = "";
  for await (const delta of gateway.streamDirectChat([{ role: "user", content: "question" }], {
    system: "system", thinkingControl: { value: "low", capability: account }, onThinking: text => { thinking += text; },
  })) answer += delta;
  assert.equal(thinking, "**检查条件**\n\n- 第一项\n- 第二项\n\n**核对结果**");
  assert.equal(answer, "ANSWER");
});


test("unknown formal control does not inherit a boolean probe's unverified off protocol",async()=>{
  let body:any;
  const capability=resolveThinkingCapability({providerId:"custom",apiMode:"openai_chat_completions",baseUrl:"https://proxy.example/v1",model:"new-model"});
  const provider=createProvider(DEFAULT_PROVIDER_REGISTRY.get("custom"),{apiKey:()=>"test",baseUrl:"https://proxy.example/v1",thinkingSupported:()=>true,
    fetchImpl:async(_url,init)=>{body=JSON.parse(String(init?.body));return sse([{choices:[{delta:{content:"answer"}}]}]);}});
  const gateway=new ModelGateway(provider,{model:"new-model"});
  for await (const _ of gateway.streamDirectChat([{role:"user",content:"question"}],{system:"system",thinkingControl:{value:"provider_default",capability}})) { /* consume */ }
  assert.equal(body.thinking,undefined);assert.equal(body.reasoning_effort,undefined);
});
