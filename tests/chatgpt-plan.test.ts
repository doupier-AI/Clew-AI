import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import test from "node:test";
import {
  ChatGptPlanHttpError,
  ChatGptPlanResponsesProvider,
  ChatGptPlanStreamError,
  ModelProviderAbortedError,
  ModelProviderTimeoutError,
  buildChatGptPlanResponsesBody,
  createPromptEnvelope,
  listChatGptPlanModels,
  refreshChatGptPlanCredentials,
  type ChatGptPlanCredentials,
  type ModelProviderStreamEvent,
} from "@clew/model-gateway";

function sse(frames: unknown[]): Response {
  const source = frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("");
  return new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(source));
      controller.close();
    },
  }), { status: 200, headers: { "x-request-id": "req_test" } });
}

async function collect(iterable: AsyncIterable<ModelProviderStreamEvent>): Promise<ModelProviderStreamEvent[]> {
  const events: ModelProviderStreamEvent[] = [];
  for await (const event of iterable) events.push(event);
  return events;
}

test("ChatGPT plan request uses preview-compatible fields and moves system text to instructions", () => {
  const body = buildChatGptPlanResponsesBody({
    prompt: "unused",
    model: "gpt-test",
    maxTokens: 1234,
    temperature: 0.2,
    envelope: createPromptEnvelope({
      purpose: "direct_chat",
      promptVersion: "test",
      messages: [
        { role: "system", content: "system rules" },
        { role: "user", content: "hello" },
        { role: "assistant", content: "hi" },
        { role: "user", content: "continue" },
      ],
      outputContract: { format: "text", contractVersion: "test", minimumBodyTokens: 1 },
    }),
  });
  assert.deepEqual(body, {
    model: "gpt-test",
    input: [
      { role: "user", content: "hello" },
      { role: "assistant", content: "hi" },
      { role: "user", content: "continue" },
    ],
    instructions: "system rules",
    store: false,
    stream: true,
  });
  for (const unsupported of ["max_output_tokens", "temperature", "previous_response_id", "metadata", "user"]) {
    assert.equal(unsupported in body, false);
  }
});

test("ChatGPT plan stream succeeds only on response.completed and preserves usage", async () => {
  let requestBody: any;
  const provider = new ChatGptPlanResponsesProvider({
    accessToken: () => "secret-token",
    fetchImpl: async (_input, init) => {
      assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer secret-token");
      requestBody = JSON.parse(String(init?.body));
      return sse([
        { type: "response.output_text.delta", delta: "完整" },
        { type: "response.output_text.delta", delta: "回答" },
        { type: "response.completed", response: { model: "gpt-actual", usage: { input_tokens: 10, output_tokens: 4, input_tokens_details: { cached_tokens: 3 } } } },
      ]);
    },
  });
  const events = await collect(provider.completeStream({ prompt: "question", model: "gpt-test", maxTokens: 999 }));
  assert.equal(requestBody.store, false);
  assert.equal(requestBody.stream, true);
  assert.equal("max_output_tokens" in requestBody, false);
  assert.equal(events.filter((event) => event.type === "delta").map((event: any) => event.text).join(""), "完整回答");
  assert.deepEqual(events.at(-1), {
    type: "done",
    model: "gpt-actual",
    usage: { inputTokens: 10, outputTokens: 4, inputCacheHitTokens: 3, inputCacheMissTokens: 7 },
    finishReason: "stop",
  });
});

test("ChatGPT plan stream rejects incomplete, failed, and interrupted streams", async () => {
  for (const frames of [
    [{ type: "response.incomplete", response: { incomplete_details: { reason: "max_output_tokens" } } }],
    [{ type: "response.failed", response: { error: { code: "subscription_sharing_usage_limit_exceeded" } } }],
    [{ type: "response.output_text.delta", delta: "partial" }],
  ]) {
    const provider = new ChatGptPlanResponsesProvider({ accessToken: () => "secret", fetchImpl: async () => sse(frames) });
    await assert.rejects(collect(provider.completeStream({ prompt: "question", model: "gpt-test" })), ChatGptPlanStreamError);
  }
});

test("subscription native search requires web_search and preserves citations across final message parts", async () => {
  const citation = (url: string, length: number) => ({ type: "url_citation", url, title: "官方资料", start_index: 0, end_index: length });
  const first = "第一条事实。";
  const second = "第二条事实。";
  const third = "第三条事实。";
  const firstCitation = citation("https://example.com/first", first.length);
  const secondCitation = citation("https://example.com/second", second.length);
  const thirdCitation = citation("https://example.com/third", third.length);
  const search = { type: "web_search_call", id: "search-1", status: "completed", action: { type: "search", queries: ["公开资料"] } };
  const commentary = { type: "message", channel: "commentary", content: [{ type: "output_text", text: "正在检索", annotations: [citation("https://example.com/hidden", 4)] }] };
  const firstMessage = { type: "message", channel: "final", content: [{ type: "output_text", text: first, annotations: [firstCitation] }] };
  const secondMessage = { type: "message", channel: "final", content: [
    { type: "output_text", text: second, annotations: [secondCitation] },
    { type: "output_text", text: third, annotations: [thirdCitation] },
  ] };
  const provider = new ChatGptPlanResponsesProvider({ accessToken: () => "controlled-token", fetchImpl: async (_input, init) => {
    const body = JSON.parse(String(init?.body));
    assert.deepEqual(body.tools, [{ type: "web_search" }]);
    assert.equal(body.tool_choice, "required");
    assert.deepEqual(body.include, ["web_search_call.action.sources"]);
    assert.equal(body.store, false); assert.equal(body.stream, true); assert.ok(Array.isArray(body.input));
    for (const field of ["temperature", "max_output_tokens", "previous_response_id"]) assert.equal(field in body, false);
    return sse([
      { type: "response.output_item.added", output_index: 0, item: commentary },
      { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "正在检索" },
      { type: "response.output_text.annotation.added", output_index: 0, content_index: 0, annotation: commentary.content[0]!.annotations[0] },
      { type: "response.output_item.added", output_index: 1, item: { ...search, status: "in_progress" } },
      { type: "response.output_item.done", output_index: 1, item: search },
      { type: "response.output_item.added", output_index: 2, item: { type: "message", channel: "final" } },
      { type: "response.output_text.delta", output_index: 2, content_index: 0, delta: first },
      { type: "response.output_text.annotation.added", output_index: 2, content_index: 0, annotation: firstCitation },
      { type: "response.output_item.done", output_index: 2, item: firstMessage },
      { type: "response.output_item.added", output_index: 3, item: { type: "message", channel: "final" } },
      { type: "response.output_text.delta", output_index: 3, content_index: 0, delta: second },
      { type: "response.output_text.delta", output_index: 3, content_index: 1, delta: third },
      { type: "response.completed", response: { output: [commentary, search, firstMessage, secondMessage] } },
    ]);
  } });
  const events = await collect(provider.completeStream({ prompt: "查询公开资料", model: "gpt-test", nativeWebSearch: true, maxTokens: 100, temperature: 1 }));
  const body = events.filter(event => event.type === "delta").map(event => event.text).join("");
  assert.equal(body, first + second + third);
  const citations = events.filter(event => event.type === "search_citation");
  assert.equal(citations.length, 3, "live, output_item.done and completed annotations are deduplicated");
  assert.deepEqual(citations.map(({ citation }) => body.slice(citation.startOffset, citation.endOffset)), [first, second, third]);
  assert.deepEqual(events.at(-1), { type: "done", model: "gpt-test", usage: undefined, finishReason: "stop", searchEngine: "openai", searchUsage: { searchRequests: 1 } });
});

test("native subscription search cannot succeed without a completed search call", async () => {
  for (const status of [undefined, "in_progress", "searching", "failed", "incomplete"]) {
    const provider = new ChatGptPlanResponsesProvider({ accessToken: () => "controlled", fetchImpl: async () => sse([
      { type: "response.output_text.delta", delta: "模型声称已经搜索" },
      { type: "response.completed", response: { output: status ? [{ type: "web_search_call", id: "s", status }] : [] } },
    ]) });
    await assert.rejects(collect(provider.completeStream({ prompt: "查询", model: "gpt-test", nativeWebSearch: true })),
      (error: unknown) => error instanceof ChatGptPlanStreamError && error.code === "web_search_unconfirmed");
  }
});

test("subscription search preserves a safe error code from an HTTP 200 SSE error", async () => {
  const provider = new ChatGptPlanResponsesProvider({ accessToken: () => "controlled", fetchImpl: async () => sse([
    { type: "error", code: "subscription_sharing_usage_limit_exceeded", message: "private upstream details" },
  ]) });
  await assert.rejects(collect(provider.completeStream({ prompt: "查询", model: "gpt-test", nativeWebSearch: true })), (error: unknown) => {
    assert.ok(error instanceof ChatGptPlanStreamError);
    assert.equal(error.code, "subscription_sharing_usage_limit_exceeded");
    assert.doesNotMatch(error.message, /private upstream details/);
    return true;
  });
});

test("ChatGPT plan model discovery keeps only selectable account models in server order", async () => {
  const models = await listChatGptPlanModels("secret", {
    fetchImpl: async (_input, init) => {
      assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer secret");
      return Response.json({ models: [
        { slug: "gpt-first", display_name: "GPT First", visibility: "list" },
        { slug: "hidden", display_name: "Hidden", visibility: "hidden" },
        { slug: "gpt-second", visibility: "list" },
      ] });
    },
  });
  assert.ok(models.every(model => model.thinkingCapability?.status === "unknown"));
  assert.deepEqual(models.map(({ slug, displayName }) => ({ slug, displayName })), [
    { slug: "gpt-first", displayName: "GPT First" },
    { slug: "gpt-second", displayName: "gpt-second" },
  ]);
});

test("ChatGPT plan refresh uses the issued client, rotates credentials, and validates the returned identity", async () => {
  const issuer = "https://auth.test";
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const publicJwk = publicKey.export({ format: "jwk" });
  const idToken = signedJwt({ alg: "RS256", kid: "test-key" }, {
    iss: issuer,
    aud: "oaiapp_test",
    sub: "account-subject",
    email: "person@example.test",
    exp: Math.floor(Date.now() / 1000) + 3600,
  }, privateKey);
  const saved: ChatGptPlanCredentials = {
    version: 1,
    issuer,
    subject: "account-subject",
    clientId: "oaiapp_test",
    extAgentHostId: "urn:uuid:11111111-1111-4111-8111-111111111111",
    idToken: "old-id-token",
    accessToken: "old-access",
    refreshToken: "old-refresh",
    tokenType: "Bearer",
    scopes: ["chatgpt.tokens.use.direct"],
    savedAt: "2026-01-01T00:00:00.000Z",
    expiresAt: "2026-01-01T01:00:00.000Z",
  };
  let refreshBody: URLSearchParams | undefined;
  const refreshed = await refreshChatGptPlanCredentials(saved, {
    issuer,
    fetchImpl: async (input, init) => {
      const url = String(input);
      if (url.endsWith("/.well-known/openid-configuration")) return Response.json({
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        jwks_uri: `${issuer}/jwks`,
        id_token_signing_alg_values_supported: ["RS256"],
      });
      if (url.endsWith("/token")) {
        refreshBody = new URLSearchParams(String(init?.body));
        return Response.json({
          access_token: "new-access",
          refresh_token: "new-refresh",
          id_token: idToken,
          token_type: "Bearer",
          expires_in: 3600,
          scope: "openid offline_access resource.invoke chatgpt.tokens.use.direct",
        });
      }
      if (url.endsWith("/jwks")) return Response.json({ keys: [{ ...publicJwk, kid: "test-key", alg: "RS256", use: "sig" }] });
      throw new Error(`Unexpected URL: ${url}`);
    },
  });
  assert.equal(refreshBody?.get("grant_type"), "refresh_token");
  assert.equal(refreshBody?.get("client_id"), "oaiapp_test");
  assert.equal(refreshBody?.get("refresh_token"), "old-refresh");
  assert.equal(refreshBody?.get("resource"), "https://api.openai.com/v1");
  assert.equal(refreshed.accessToken, "new-access");
  assert.equal(refreshed.refreshToken, "new-refresh");
  assert.equal(refreshed.idToken, idToken);
  assert.equal(refreshed.subject, saved.subject);
});

function signedJwt(header: unknown, payload: unknown, privateKey: import("node:crypto").KeyObject): string {
  const encodedHeader = Buffer.from(JSON.stringify(header)).toString("base64url");
  const encodedPayload = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const input = `${encodedHeader}.${encodedPayload}`;
  return `${input}.${sign("RSA-SHA256", Buffer.from(input), privateKey).toString("base64url")}`;
}

test("ChatGPT plan stream enforces idle timeout while resetting on stream chunks and respecting external abort", async () => {
  let requestSignal: AbortSignal | null | undefined;
  const hanging = new ChatGptPlanResponsesProvider({
    accessToken: () => "secret",
    fetchImpl: async (_input, init) => {
      requestSignal = init?.signal;
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "半截" })}\n\n`));
          init?.signal?.addEventListener("abort", () => controller.error(init.signal?.reason), { once: true });
        },
      }), { status: 200 });
    },
  });
  await assert.rejects(
    collect(hanging.completeStream({ prompt: "q", model: "gpt-test", timeoutMs: 40 })),
    (error: unknown) => error instanceof ModelProviderTimeoutError,
  );
  assert.equal(requestSignal?.aborted, true);

  // Even if stream doesn't wire init.signal directly, iterateSse cancels reader on idle timeout.
  const passiveHang = new ChatGptPlanResponsesProvider({
    accessToken: () => "secret",
    fetchImpl: async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "hi" })}\n\n`));
      },
    }), { status: 200 }),
  });
  await assert.rejects(
    collect(passiveHang.completeStream({ prompt: "q", model: "gpt-test", timeoutMs: 40 })),
    (error: unknown) => error instanceof ModelProviderTimeoutError,
  );

  // Dripping chunks faster than idle timeout succeed even when total duration exceeds timeoutMs.
  const frames = [
    { type: "response.output_text.delta", delta: "一" },
    { type: "response.output_text.delta", delta: "二" },
    { type: "response.output_text.delta", delta: "三" },
    { type: "response.completed", response: { model: "gpt-test" } },
  ];
  const dripping = new ChatGptPlanResponsesProvider({
    accessToken: () => "secret",
    fetchImpl: async () => {
      let idx = 0;
      return new Response(new ReadableStream({
        async pull(controller) {
          if (idx >= frames.length) { controller.close(); return; }
          await new Promise((resolve) => setTimeout(resolve, 25));
          controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(frames[idx++])}\n\n`));
        },
      }), { status: 200 });
    },
  });
  const dripEvents = await collect(dripping.completeStream({ prompt: "q", model: "gpt-test", timeoutMs: 70 }));
  assert.equal(dripEvents.filter((e) => e.type === "delta").map((e: any) => e.text).join(""), "一二三");

  // External abort maps to ModelProviderAbortedError rather than timeout.
  const external = new AbortController();
  const aborting = new ChatGptPlanResponsesProvider({
    accessToken: () => "secret",
    fetchImpl: async (_input, init) => new Response(new ReadableStream({
      start(controller) {
        init?.signal?.addEventListener("abort", () => controller.error(init.signal?.reason), { once: true });
        queueMicrotask(() => external.abort());
      },
    }), { status: 200 }),
  });
  await assert.rejects(
    collect(aborting.completeStream({ prompt: "q", model: "gpt-test", signal: external.signal, timeoutMs: 1_000 })),
    (error: unknown) => error instanceof ModelProviderAbortedError,
  );
});

test("ChatGPT plan provider retries once on HTTP 401 via refreshAccessToken and invalidates on second 401", async () => {
  const seenTokens: string[] = [];
  const failedTokens: string[] = [];
  let authErrors = 0;
  const recovering = new ChatGptPlanResponsesProvider({
    accessToken: () => "stale-token",
    refreshAccessToken: async (failed) => {
      failedTokens.push(failed);
      return "fresh-token";
    },
    onAuthenticationError: () => { authErrors++; },
    fetchImpl: async (_input, init) => {
      const auth = new Headers(init?.headers).get("Authorization") ?? "";
      seenTokens.push(auth);
      if (auth === "Bearer stale-token") return Response.json({ error: { code: "token_expired" } }, { status: 401 });
      return sse([
        { type: "response.output_text.delta", delta: "recovered" },
        { type: "response.completed", response: { model: "gpt-test" } },
      ]);
    },
  });
  const events = await collect(recovering.completeStream({ prompt: "q", model: "gpt-test" }));
  assert.deepEqual(seenTokens, ["Bearer stale-token", "Bearer fresh-token"]);
  assert.deepEqual(failedTokens, ["stale-token"]);
  assert.equal(authErrors, 0);
  assert.equal(events.filter((e) => e.type === "delta").map((e: any) => e.text).join(""), "recovered");

  // Second 401 triggers onAuthenticationError and throws ChatGptPlanHttpError.
  let doubleFailures = 0;
  let attempts = 0;
  const failingTwice = new ChatGptPlanResponsesProvider({
    accessToken: () => "stale-token",
    refreshAccessToken: async () => "still-rejected-token",
    onAuthenticationError: () => { doubleFailures++; },
    fetchImpl: async () => {
      attempts++;
      return Response.json({ error: { code: "subscription_sharing_invalid_user" } }, { status: 401 });
    },
  });
  await assert.rejects(
    collect(failingTwice.completeStream({ prompt: "q", model: "gpt-test" })),
    (error: unknown) => error instanceof ChatGptPlanHttpError && error.status === 401,
  );
  assert.equal(attempts, 2);
  assert.equal(doubleFailures, 1);

  // Without a refresher, single 401 fails immediately and invokes onAuthenticationError.
  let noRefreshFailures = 0;
  let noRefreshAttempts = 0;
  const noRefresher = new ChatGptPlanResponsesProvider({
    accessToken: () => "static-token",
    onAuthenticationError: () => { noRefreshFailures++; },
    fetchImpl: async () => {
      noRefreshAttempts++;
      return Response.json({ error: { code: "subscription_sharing_invalid_user" } }, { status: 401 });
    },
  });
  await assert.rejects(
    collect(noRefresher.completeStream({ prompt: "q", model: "gpt-test" })),
    (error: unknown) => error instanceof ChatGptPlanHttpError && error.status === 401,
  );
  assert.equal(noRefreshAttempts, 1);
  assert.equal(noRefreshFailures, 1);
});
