import assert from "node:assert/strict";
import test from "node:test";
import {
  AiSdkModelProvider,
  AnthropicMessagesProvider,
  DEFAULT_PROVIDER_REGISTRY,
  GeminiGroundingProvider,
  ModelProviderAbortedError,
  ModelProviderHttpError,
  ModelProviderTimeoutError,
  OpenAiResponsesProvider,
  type ModelProviderStreamEvent,
} from "@clew/model-gateway";

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function chatCompletionJsonResponse(content: string): Response {
  return new Response(
    JSON.stringify({
      id: "chatcmpl-test",
      object: "chat.completion",
      created: 1_700_000_000,
      model: "deepseek-chat",
      choices: [
        {
          index: 0,
          message: { role: "assistant", content },
          finish_reason: "stop",
        },
      ],
      usage: {
        prompt_tokens: 10,
        completion_tokens: 5,
        total_tokens: 15,
      },
    }),
    {
      status: 200,
      headers: { "Content-Type": "application/json" },
    },
  );
}

function delayedSseResponse(chunks: string[], chunkDelayMs: number, signal?: AbortSignal): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        for (const text of chunks) {
          await delay(chunkDelayMs, signal);
          const payload = {
            id: "chatcmpl-stream-test",
            object: "chat.completion.chunk",
            created: 1_700_000_000,
            model: "deepseek-chat",
            choices: [{ index: 0, delta: { content: text }, finish_reason: null }],
          };
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
        }
        const finalPayload = {
          id: "chatcmpl-stream-test",
          object: "chat.completion.chunk",
          created: 1_700_000_000,
          model: "deepseek-chat",
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          usage: { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 },
        };
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(finalPayload)}\n\n`));
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        controller.close();
      } catch (error) {
        controller.error(error);
      }
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

test("AiSdkModelProvider.complete: timeoutMs <= 0 或非有限数不触发超时", async () => {
  const definition = DEFAULT_PROVIDER_REGISTRY.get("deepseek");
  for (const timeoutMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    const provider = new AiSdkModelProvider({
      definition,
      apiKey: () => "test-key",
      fetchImpl: async (_input, init) => {
        await delay(30, init?.signal ?? undefined);
        return chatCompletionJsonResponse(`ok:${String(timeoutMs)}`);
      },
    });
    const res = await provider.complete({
      prompt: "translate",
      model: "deepseek-chat",
      timeoutMs,
    });
    assert.equal(res.content, `ok:${String(timeoutMs)}`);
  }
});

test("AiSdkModelProvider.complete: 正数 timeoutMs 超时仍抛 ModelProviderTimeoutError", async () => {
  const definition = DEFAULT_PROVIDER_REGISTRY.get("deepseek");
  const provider = new AiSdkModelProvider({
    definition,
    apiKey: () => "test-key",
    fetchImpl: async (_input, init) => {
      await delay(300, init?.signal ?? undefined);
      return chatCompletionJsonResponse("too-late");
    },
  });
  await assert.rejects(
    () =>
      provider.complete({
        prompt: "slow",
        model: "deepseek-chat",
        timeoutMs: 30,
      }),
    (error: unknown) => error instanceof ModelProviderTimeoutError,
  );
});

test("AiSdkModelProvider.completeStream: timeoutMs: 0 不触发空闲超时", async () => {
  const definition = DEFAULT_PROVIDER_REGISTRY.get("deepseek");
  const provider = new AiSdkModelProvider({
    definition,
    apiKey: () => "test-key",
    fetchImpl: async (_input, init) => delayedSseResponse(["你好", "世界"], 25, init?.signal ?? undefined),
  });
  const events: ModelProviderStreamEvent[] = [];
  for await (const event of provider.completeStream({
    prompt: "translate stream",
    model: "deepseek-chat",
    timeoutMs: 0,
  })) {
    events.push(event);
  }
  const text = events
    .filter((event): event is Extract<ModelProviderStreamEvent, { type: "delta" }> => event.type === "delta")
    .map((event) => event.text)
    .join("");
  assert.equal(text, "你好世界");
  assert.ok(events.some((event) => event.type === "done"));
});

test("AiSdkModelProvider.completeStream: 正数 timeoutMs 空闲超时仍抛 ModelProviderTimeoutError", async () => {
  const definition = DEFAULT_PROVIDER_REGISTRY.get("deepseek");
  const provider = new AiSdkModelProvider({
    definition,
    apiKey: () => "test-key",
    fetchImpl: async (_input, init) => delayedSseResponse(["too-late"], 300, init?.signal ?? undefined),
  });
  await assert.rejects(async () => {
    for await (const _event of provider.completeStream({
      prompt: "stalled stream",
      model: "deepseek-chat",
      timeoutMs: 30,
    })) {
      // consume stream
    }
  }, (error: unknown) => error instanceof ModelProviderTimeoutError);
});

test("Anthropic 与 Gemini 翻译请求仅调用 1 次 GET /models/{id} 且非 2xx 抛出带 status 的 ModelProviderHttpError", async () => {
  // 1) AnthropicMessagesProvider stream + complete each hit /models/{id} once
  for (const mode of ["stream", "complete"] as const) {
    let modelLookups = 0;
    const provider = new AnthropicMessagesProvider({
      definition: DEFAULT_PROVIDER_REGISTRY.get("anthropic"),
      apiKey: () => "anthropic-key",
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes("/models/")) {
          modelLookups += 1;
          return Response.json({ id: "claude-sonnet-5-5", max_tokens: 64000 });
        }
        if (mode === "complete") {
          return Response.json({
            id: "msg_1",
            type: "message",
            role: "assistant",
            model: "claude-sonnet-5-5",
            content: [{ type: "text", text: '{"items":[]}' }],
            stop_reason: "end_turn",
            usage: { input_tokens: 10, output_tokens: 4 },
          });
        }
        const sse = [
          `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_s", model: "claude-sonnet-5-5", usage: { input_tokens: 5 } } })}\n\n`,
          `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`,
          `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: '{"items":[]}' } })}\n\n`,
          `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
          `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } })}\n\n`,
          `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
        ].join("");
        return new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream" } });
      },
    });
    if (mode === "complete") {
      const res = await provider.complete({ prompt: "t", model: "claude-sonnet-5-5", providerManagedBudget: true, timeoutMs: 0 });
      assert.equal(res.content, '{"items":[]}');
    } else {
      for await (const _e of provider.completeStream({ prompt: "t", model: "claude-sonnet-5-5", providerManagedBudget: true, timeoutMs: 0 })) { /* consume */ }
    }
    assert.equal(modelLookups, 1, `Anthropic ${mode} must call /models/{id} exactly once`);
  }

  // 2) GeminiGroundingProvider stream + complete each hit /models/{id} once
  for (const mode of ["stream", "complete"] as const) {
    let modelLookups = 0;
    const provider = new GeminiGroundingProvider({
      definition: DEFAULT_PROVIDER_REGISTRY.get("gemini"),
      apiKey: () => "gemini-key",
      fetchImpl: async (input) => {
        const url = String(input);
        if (!url.includes(":generateContent") && !url.includes(":streamGenerateContent")) {
          modelLookups += 1;
          return Response.json({ name: "models/gemini-3.8-flash", outputTokenLimit: 65536 });
        }
        if (mode === "complete") {
          return Response.json({
            candidates: [{ content: { role: "model", parts: [{ text: '{"items":[]}' }] }, finishReason: "STOP" }],
            usageMetadata: { promptTokenCount: 8, candidatesTokenCount: 3 },
          });
        }
        const sse = `data: ${JSON.stringify({
          candidates: [{ content: { role: "model", parts: [{ text: '{"items":[]}' }] }, finishReason: "STOP" }],
          usageMetadata: { promptTokenCount: 8, candidatesTokenCount: 3 },
        })}\n\n`;
        return new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream" } });
      },
    });
    if (mode === "complete") {
      const res = await provider.complete({ prompt: "t", model: "gemini-3.8-flash", providerManagedBudget: true, timeoutMs: 0 });
      assert.equal(res.content, '{"items":[]}');
    } else {
      for await (const _e of provider.completeStream({ prompt: "t", model: "gemini-3.8-flash", providerManagedBudget: true, timeoutMs: 0 })) { /* consume */ }
    }
    assert.equal(modelLookups, 1, `Gemini ${mode} must call /models/{id} exactly once`);
  }

  // 3) Anthropic & Gemini non-2xx /models/{id} throws ModelProviderHttpError with status
  for (const [label, provider] of [
    ["anthropic", new AnthropicMessagesProvider({
      definition: DEFAULT_PROVIDER_REGISTRY.get("anthropic"),
      apiKey: () => "key",
      fetchImpl: async () => new Response("unauthorized", { status: 401 }),
    })],
    ["gemini", new GeminiGroundingProvider({
      definition: DEFAULT_PROVIDER_REGISTRY.get("gemini"),
      apiKey: () => "key",
      fetchImpl: async () => new Response("forbidden", { status: 403 }),
    })],
  ] as const) {
    await assert.rejects(
      async () => {
        for await (const _e of provider.completeStream({ prompt: "t", model: "m", providerManagedBudget: true, timeoutMs: 0 })) { /* consume */ }
      },
      (error: unknown) => error instanceof ModelProviderHttpError && error.status === (label === "anthropic" ? 401 : 403),
      `${label} non-2xx /models/{id} must throw ModelProviderHttpError with status`,
    );
  }

  // 4) OpenAiResponsesProvider nativeWebSearch=false hits super.completeStream cleanly (no duplicate budget lookup)
  const openaiProvider = new OpenAiResponsesProvider({
    definition: DEFAULT_PROVIDER_REGISTRY.get("openai"),
    apiKey: () => "openai-key",
    fetchImpl: async () =>
      new Response(
        [
          `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_1", model: "gpt-4.1", created_at: 1700000000 } })}\n\n`,
          `event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_1" } })}\n\n`,
          `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", item_id: "msg_1", delta: "ok" })}\n\n`,
          `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item: { type: "message", id: "msg_1" } })}\n\n`,
          `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { model: "gpt-4.1", usage: { input_tokens: 2, output_tokens: 1 } } })}\n\n`,
        ].join(""),
        { status: 200, headers: { "Content-Type": "text/event-stream" } },
      ),
  });
  let openaiDelta = "";
  for await (const event of openaiProvider.completeStream({ prompt: "t", model: "gpt-4.1", providerManagedBudget: true, nativeWebSearch: false })) {
    if (event.type === "delta") openaiDelta += event.text;
  }
  assert.equal(openaiDelta, "ok");
});

test("AiSdkModelProvider 区分真实 AbortError 与空闲超时 idleAborted", async () => {
  const definition = DEFAULT_PROVIDER_REGISTRY.get("deepseek");
  const upstreamAbortProvider = new AiSdkModelProvider({
    definition,
    apiKey: () => "test-key",
    fetchImpl: async () => {
      throw new DOMException("The operation was aborted due to upstream reset", "AbortError");
    },
  });

  // Upstream AbortError without idle timeout or external abort -> ModelProviderAbortedError (NOT ModelProviderTimeoutError)
  await assert.rejects(
    () => upstreamAbortProvider.complete({ prompt: "hi", model: "deepseek-chat", timeoutMs: 5_000 }),
    (error: unknown) => error instanceof ModelProviderAbortedError && !(error instanceof ModelProviderTimeoutError),
  );
  await assert.rejects(
    async () => {
      for await (const _e of upstreamAbortProvider.completeStream({ prompt: "hi", model: "deepseek-chat", timeoutMs: 5_000 })) { /* consume */ }
    },
    (error: unknown) => error instanceof ModelProviderAbortedError && !(error instanceof ModelProviderTimeoutError),
  );

  // External abort -> ModelProviderAbortedError
  const external = new AbortController();
  external.abort();
  await assert.rejects(
    () => upstreamAbortProvider.complete({ prompt: "hi", model: "deepseek-chat", signal: external.signal, timeoutMs: 5_000 }),
    (error: unknown) => error instanceof ModelProviderAbortedError,
  );
});

test("AiSdkModelProvider 扩展 context_length_exceeded 与全场景中英文 tools_unsupported 分类", async () => {
  const lengthCases = [
    { providerId: "anthropic", status: 413, body: { error: { type: "request_too_large", message: "Request exceeds the maximum allowed number of bytes." } } },
    { providerId: "anthropic", status: 400, body: { error: { type: "invalid_request_error", message: "prompt is too long: 210000 tokens > 200000 maximum" } } },
    { providerId: "gemini", status: 400, body: { error: { status: "INVALID_ARGUMENT", message: "The input token count exceeds the maximum number of tokens allowed." } } },
    { providerId: "openai", status: 400, body: { error: { code: "context_length_exceeded", message: "Your input exceeds the context window of this model." } } },
    { providerId: "deepseek", status: 400, body: { error: { message: "输入过长，已超过最大上下文长度" } } },
    { providerId: "dashscope", status: 400, body: { error: { message: "请求体过大，超过最大 token 限制" } } },
  ] as const;

  for (const item of lengthCases) {
    const provider = new AiSdkModelProvider({
      definition: DEFAULT_PROVIDER_REGISTRY.get(item.providerId),
      apiKey: () => "test-key",
      fetchImpl: async () => Response.json(item.body, { status: item.status }),
    });
    await assert.rejects(
      async () => {
        for await (const _e of provider.completeStream({ prompt: "hi", model: "m" })) { /* consume */ }
      },
      (error: unknown) => error instanceof ModelProviderHttpError && error.code === "context_length_exceeded",
      `${item.providerId} ${item.status} should map to context_length_exceeded`,
    );
  }

  const tools = [{
    type: "function" as const,
    function: { name: "search", description: "search", parameters: { type: "object", properties: {} } },
  }];
  for (const item of [
    { providerId: "deepseek", status: 400, msg: "This model does not support function calling" },
    { providerId: "dashscope", status: 422, msg: "当前模型不支持工具调用" },
    { providerId: "moonshot", status: 400, msg: "工具功能不支持当前模型" },
  ] as const) {
    const provider = new AiSdkModelProvider({
      definition: DEFAULT_PROVIDER_REGISTRY.get(item.providerId),
      apiKey: () => "test-key",
      fetchImpl: async () => Response.json({ error: { message: item.msg } }, { status: item.status }),
    });
    await assert.rejects(
      async () => {
        for await (const _e of provider.completeStream({ prompt: "hi", model: "m", tools })) { /* consume */ }
      },
      (error: unknown) => error instanceof ModelProviderHttpError && error.code === "tools_unsupported",
      `${item.providerId} non-custom provider should classify tools_unsupported`,
    );
    await assert.rejects(
      async () => {
        for await (const _e of provider.completeStream({ prompt: "hi", model: "m" })) { /* consume */ }
      },
      (error: unknown) => error instanceof ModelProviderHttpError && error.code === undefined,
      "without tools in request, must not classify as tools_unsupported",
    );
  }
});
