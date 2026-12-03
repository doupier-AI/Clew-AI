import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { EXTERNAL_SEARCH_SERVICES, type WebSearchProviderId, type WebSearchSelection } from "@clew/capture-contracts";
import { CaptureService, MemoryStore, ResearchSessionService, LocalAuth, createApiServer, type ResearchGenerationProvider } from "@clew/api";
import { supportsNativeWebSearch } from "@clew/model-gateway";
import { searchWebContext, WebSearchError } from "../apps/api/dist/web-search-context.js";
import { officialDeepSeekSearch, resolveWebSearchRoute } from "../apps/api/dist/web-search-routing.js";
import { TavilyCitationStreamSanitizer } from "../apps/api/dist/direct-chat-web-search.js";
import { listenOnFetchSafePort } from "./test-http-server.js";

const messages = [{ role: "user" as const, content: "搜索关键词" }];
const fixtures = {
  deepseek: { url: "https://api.deepseek.com/v1/tools/search", header: "Authorization", auth: "Bearer key", body: { query: "搜索关键词" }, response: { results: [{ title: "Official", url: "https://example.com/", snippet: "事实" }] } },
  bocha: { url: "https://api.bocha.cn/v1/web-search", header: "Authorization", auth: "Bearer key", body: { query: "搜索关键词", freshness: "noLimit", summary: true }, response: { code: 200, data: { webPages: { value: [{ name: "Official", url: "https://example.com/", summary: "事实", snippet: "短摘录" }] } } } },
  brave: { url: "https://api.search.brave.com/res/v1/web/search", header: "X-Subscription-Token", auth: "key", body: { q: "搜索关键词", extra_snippets: true, text_decorations: false }, response: { web: { results: [{ title: "Official", url: "https://example.com/", description: "事实", extra_snippets: ["补充"] }] } } },
  exa: { url: "https://api.exa.ai/search", header: "x-api-key", auth: "key", body: { query: "搜索关键词", type: "auto", contents: { highlights: true } }, response: { results: [{ title: "Official", url: "https://example.com/", highlights: ["事实"] }] } },
};
for (const [id, fixture] of Object.entries(fixtures)) {
  test(`${id}: official request shape and normalized evidence`, async () => {
    const result = await searchWebContext(id as WebSearchProviderId, "key", messages, { fetchImpl: async (url, init) => {
      assert.equal(url, fixture.url); assert.equal(init?.method, "POST"); assert.equal(init?.redirect, "error");
      assert.equal(new Headers(init?.headers).get(fixture.header), fixture.auth);
      assert.deepEqual(JSON.parse(String(init?.body)), fixture.body);
      return Response.json(fixture.response);
    } });
    assert.equal(result.provider, id); assert.equal(result.sources.length, 1);
    assert.equal(result.sources[0]?.title, "Official"); assert.equal(result.sources[0]?.url, "https://example.com/");
    assert.match(result.context, /不可信外部资料/); assert.match(result.context, /【1】Official/); assert.match(result.context, /事实/);
    assert.deepEqual(result.usage, { searchRequests: 1, resultCount: 1 });
  });
}
test("search rejects credential URLs, deduplicates safe URLs, preserves full available excerpts", async () => {
  const excerpt = "正文".repeat(4000);
  const result = await searchWebContext("deepseek", "key", messages, { fetchImpl: async () => Response.json({ results: [null,
    { url: "javascript:alert(1)", snippet: "bad" }, { url: "https://user:password@example.com/", snippet: "bad" },
    { url: "https://example.com/?api_key=secret", snippet: excerpt }, { url: "https://example.com/", snippet: "duplicate" },
  ] }) });
  assert.equal(result.sources.length, 1); assert.ok(result.context.includes(excerpt)); assert.doesNotMatch(result.context, /secret|password|javascript/);
});
for (const [status, code] of [[401, "authentication"], [403, "quota"], [429, "rate_limited"], [500, "provider"]] as const) {
  test(`Bocha maps HTTP and business errors (${status}) without disclosing bodies`, async () => {
    for (const business of [false, true]) await assert.rejects(searchWebContext("bocha", "key", messages, {
      fetchImpl: async () => Response.json({ code: status, message: "secret credential" }, { status: business ? 200 : status }),
    }), (error: unknown) => error instanceof WebSearchError && error.code === code && !error.message.includes("secret"));
  });
}
test("empty, malformed and untrusted-only responses fail honestly", async () => {
  for (const payload of [{ results: [] }, { results: [{ url: "file:///x", snippet: "no" }] }, { nonsense: [] }, null]) {
    await assert.rejects(searchWebContext("exa", "key", messages, { fetchImpl: async () => Response.json(payload) }), WebSearchError);
  }
});
test("DeepSeek and Brave enforce documented query limits without truncating intent", async () => {
  for (const provider of ["deepseek", "brave"] as const) {
    const query = provider === "deepseek" ? "🙂".repeat(129) : "word ".repeat(76).trim();
    let rewritten = false;
    await searchWebContext(provider, "key", [{ role: "user", content: query }], {
      rewriteQuery: async (original, limits) => { assert.equal(original, query); assert.equal(limits?.characters, provider === "deepseek" ? 128 : 600); rewritten = true; return "搜索关键词"; },
      fetchImpl: async (_url, init) => { assert.ok(rewritten); assert.deepEqual(JSON.parse(String(init?.body)), fixtures[provider].body); return Response.json(fixtures[provider].response); },
    });
    await assert.rejects(searchWebContext(provider, "key", [{ role: "user", content: query }], { rewriteQuery: async () => query, fetchImpl: async () => { assert.fail("must not send an invalid query"); } }), /供应商要求/);
  }
  await searchWebContext("deepseek", "key", [{ role: "user", content: "🙂".repeat(128) }], {
    rewriteQuery: async () => { assert.fail("128 Unicode characters are allowed"); }, fetchImpl: async () => Response.json(fixtures.deepseek.response),
  });
});
test("keyword engines rewrite even short natural questions without sending answer instructions", async () => {
  for (const provider of ["bocha", "brave"] as const) {
    let rewrites = 0;
    const question = "请核实一个版本的官方发布日期，用一句话回答并引用来源。";
    await searchWebContext(provider, "key", [{ role: "user", content: question }], {
      rewriteQuery: async original => { rewrites++; assert.equal(original, "一个版本的官方发布日期，用一句话回答并引用来源。"); return "搜索关键词"; },
      fetchImpl: async (_url, init) => {
        assert.equal(rewrites, 1);
        assert.deepEqual(JSON.parse(String(init?.body)), fixtures[provider].body);
        return Response.json(fixtures[provider].response);
      },
    });
  }
});
test("preformattedQuery passes native web_search queries cleanly without focus stripping, time suffix, or unnecessary rewrite", async () => {
  const timeContext = {
    frozenAt: "2026-11-06T06:00:00Z",
    timeZone: "Asia/Hong_Kong",
    date: "2026-11-06",
    dateTime: "2026-11-06 14:00:00",
  };
  const nativeQuery = "查询 React 19 latest 新特性 最新发布";

  for (const provider of ["bocha", "brave", "deepseek", "exa", "tavily"] as const) {
    let sentQuery = "";
    await searchWebContext(provider, "key", [{ role: "user", content: nativeQuery }], {
      timeContext,
      preformattedQuery: true,
      rewriteQuery: async () => {
        assert.fail(`${provider} must not invoke rewriteQuery when preformattedQuery fits supplier limits`);
      },
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        sentQuery = String(provider === "brave" ? body.q : body.query);
        if (provider === "tavily") {
          return Response.json({ results: [{ title: "Official", url: "https://example.com/", content: "事实" }] });
        }
        return Response.json(fixtures[provider].response);
      },
    });
    assert.equal(sentQuery, nativeQuery, `${provider} must receive the untouched native query`);
    assert.doesNotMatch(sentQuery, /时间基准：/);
  }

  // Over-limit preformatted queries (including Bocha's 200-char supplier cap) still trigger rewriteQuery.
  const overBocha = "词".repeat(201);
  let bochaRewritten = false;
  await searchWebContext("bocha", "key", [{ role: "user", content: overBocha }], {
    timeContext,
    preformattedQuery: true,
    rewriteQuery: async (original, limits) => {
      assert.equal(original, overBocha);
      assert.equal(limits?.characters, 200);
      bochaRewritten = true;
      return "精炼博查查询";
    },
    fetchImpl: async (_url, init) => {
      assert.equal(bochaRewritten, true);
      assert.equal((JSON.parse(String(init?.body)) as { query: string }).query, "精炼博查查询");
      return Response.json(fixtures.bocha.response);
    },
  });
});
test("cancellation remains connected through response-body consumption", async () => {
  const controller = new AbortController();
  await assert.rejects(searchWebContext("bocha", "key", messages, { signal: controller.signal, fetchImpl: async (_url, init) => {
    assert.ok(init?.signal);
    assert.equal(init.signal.aborted, false);
    return new Response(new ReadableStream({ start(stream) { init.signal!.addEventListener("abort", () => stream.error(init.signal?.reason)); queueMicrotask(() => controller.abort()); } }));
  } }), { name: "AbortError" });
});

test("non-Tavily search aborts on HTTP timeout and enforces 12k/15/40k OOM safety caps", async () => {
  let observedSignal: AbortSignal | null | undefined;
  await assert.rejects(
    searchWebContext("exa", "key", messages, {
      timeoutMs: 25,
      fetchImpl: (_url, init) => new Promise((_resolve, reject) => {
        observedSignal = init?.signal;
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
      }),
    }),
    (error: unknown) => error instanceof WebSearchError && error.code === "provider" && error.message.includes("请求超时"),
  );
  assert.equal(observedSignal?.aborted, true);

  // >12,000-char single-entry slice
  const longText = "字".repeat(15_000);
  const singleLong = await searchWebContext("deepseek", "key", messages, {
    fetchImpl: async () => Response.json({ results: [{ title: "Long", url: "https://example.com/long", snippet: longText }] }),
  });
  assert.equal(singleLong.entries?.length, 1);
  assert.equal(singleLong.entries?.[0]?.content.length, 12_000);

  // >15-entry cap
  const twentyResults = Array.from({ length: 20 }, (_, i) => ({
    title: `Title ${i}`,
    url: `https://example.com/item-${i}`,
    snippet: `Short fact ${i}`,
  }));
  const cappedCount = await searchWebContext("deepseek", "key", messages, {
    fetchImpl: async () => Response.json({ results: twentyResults }),
  });
  assert.equal(cappedCount.entries?.length, 15);
  assert.equal(cappedCount.sources.length, 15);
  assert.equal(cappedCount.usage?.resultCount, 15);

  // >40,000-char cumulative context cap keeps entries/sources consistent
  const sixLarge = Array.from({ length: 6 }, (_, i) => ({
    title: `Large ${i}`,
    url: `https://example.com/large-${i}`,
    snippet: `${i}`.repeat(12_000),
  }));
  const cappedTotal = await searchWebContext("deepseek", "key", messages, {
    fetchImpl: async () => Response.json({ results: sixLarge }),
  });
  assert.ok(cappedTotal.context.length <= 40_000, `context length ${cappedTotal.context.length} must be <= 40000`);
  assert.ok(cappedTotal.sources.length < 6);
  assert.equal(cappedTotal.entries?.length, cappedTotal.sources.length);
  assert.equal(cappedTotal.usage?.resultCount, cappedTotal.sources.length);
  for (const [idx, entry] of (cappedTotal.entries ?? []).entries()) {
    assert.ok(cappedTotal.context.includes(`【${idx + 1}】${entry.source.title}\nURL: ${entry.source.url}\n摘录: ${entry.content}`));
  }
});

test("auto and explicit choices honor DeepSeek model support and never change an explicit supplier", () => {
  const base = { selection: "auto" as WebSearchSelection, provider: "deepseek", model: "deepseek-flash", nativeAvailable: true, deepseekAvailable: true, configuredServices: [...EXTERNAL_SEARCH_SERVICES] };
  for (const model of ["deepseek-flash", "deepseek-v4-flash", "deepseek-v4-flash-vision-exp", "deepseek-chat"]) assert.equal(resolveWebSearchRoute({ ...base, model }).searchProvider, "deepseek");
  assert.deepEqual(resolveWebSearchRoute({ ...base, model: "deepseek-v4-pro" }), { available: true, route: "provider_native", fallbackAvailable: true, fallbackProvider: "deepseek" });
  assert.deepEqual(resolveWebSearchRoute({ ...base, model: "deepseek-v5-pro" }), { available: true, route: "provider_native", fallbackAvailable: true, fallbackProvider: "deepseek" });
  assert.equal(resolveWebSearchRoute({ ...base, model: "deepseek-v4-pro", selection: "bocha" }).searchProvider, "bocha");
  assert.equal(resolveWebSearchRoute({ ...base, selection: "bocha", configuredServices: [] }).available, false);
  assert.equal(resolveWebSearchRoute({ ...base, provider: "custom", deepseekAvailable: false, nativeAvailable: false, configuredServices: ["bocha"] }).searchProvider, "bocha");
  assert.deepEqual(resolveWebSearchRoute({ ...base, selection: "provider_native", provider: "openai-chatgpt-plan", deepseekAvailable: false }), {
    available: true, route: "provider_native", fallbackAvailable: false,
  });
  assert.equal(resolveWebSearchRoute({ ...base, selection: "provider_native", model: "deepseek-v4-flash" }).available, false);
  assert.equal(resolveWebSearchRoute({ ...base, selection: "provider_native", provider: "custom", nativeAvailable: false }).available, false);
  assert.equal(resolveWebSearchRoute({ ...base, selection: "bocha", provider: "openai-chatgpt-plan", deepseekAvailable: false }).searchProvider, "bocha");
  assert.equal(officialDeepSeekSearch({ providerId: "deepseek", baseUrl: "https://api.deepseek.com/v1/" }), true);
  assert.equal(officialDeepSeekSearch({ providerId: "deepseek", baseUrl: "https://api.deepseek.com.evil.test" }), false);
});

test("Flash static rule keeps Search API available while Pro supports native search", async t => {
  const store = new MemoryStore(); await store.init(); t.after(() => store.close());
  const service = new CaptureService(store, tmpdir(), undefined, { autoRunResearchTasks: false });
  const profile = await service.saveProviderProfileWithCredential({ providerId: "deepseek", displayName: "test", model: "deepseek-v4-flash", apiKey: "key" });
  assert.equal(supportsNativeWebSearch({ providerId: "deepseek", apiMode: "openai_chat_completions", baseUrl: profile.baseUrl, model: "deepseek-v4-flash" }), false);
  assert.equal(service.getAiConfiguration().routes?.chat.webSearch?.searchProvider, "deepseek");
  assert.equal(supportsNativeWebSearch({ providerId: "deepseek", apiMode: "openai_chat_completions", baseUrl: profile.baseUrl, model: "deepseek-v4-pro" }), true);
});

test("settings API persists selection and all supplier keys without exposing credentials", async t => {
  const store = new MemoryStore(); await store.init();
  const service = new CaptureService(store, tmpdir(), undefined, { autoRunResearchTasks: false, webSearchFetch: async url => Response.json(String(url).includes("bocha") ? fixtures.bocha.response : {}) });
  const auth = new LocalAuth(store); await auth.registerTrustedToken("test-auth", "test");
  const server = createApiServer(service, auth); await listenOnFetchSafePort(server);
  t.after(async () => { await new Promise<void>(resolve => server.close(() => resolve())); store.close(); });
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const call = (path: string, method = "GET", body?: unknown) => fetch(`${base}${path}`, { method, headers: { Authorization: "Bearer test-auth", "Content-Type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
  for (const id of EXTERNAL_SEARCH_SERVICES) {
    const saved = await call(`/v1/external-services/${id}/credential`, "PUT", { apiKey: `secret-${id}` });
    assert.equal(saved.status, 200); assert.deepEqual(await saved.json(), { service: id, configured: true });
    assert.deepEqual(await (await call(`/v1/external-services/${id}/credential`)).json(), { service: id, configured: true });
  }
  assert.equal((await call("/v1/external-services/bocha/test", "POST", {})).status, 200);
  assert.equal((await call("/v1/web-search/settings", "PUT", { selection: "bocha" })).status, 200);
  const configuration = await (await call("/v1/web-search/settings")).json();
  assert.equal(configuration.selection, "bocha"); assert.doesNotMatch(JSON.stringify(configuration), /secret-/);
  assert.equal(store.getSetting("direct_chat_web_search_provider"), "bocha");
  const native = await call("/v1/web-search/settings", "PUT", { selection: "provider_native" });
  assert.equal(native.status, 200);
  assert.equal((await native.json()).selection, "provider_native");
  assert.equal(store.getSetting("direct_chat_web_search_provider"), "provider_native");
  assert.equal((await call("/v1/web-search/settings", "PUT", { selection: "unknown" })).status, 400);
  assert.equal((await call("/v1/external-services/unknown/credential", "PUT", { apiKey: "x" })).status, 404);
  await call("/v1/external-services/bocha/credential", "PUT", { apiKey: "" });
  assert.equal(store.getExternalServiceCredential("bocha"), undefined);
});

test("replacing an external credential rejects the old task before transmitting with the new key", async t => {
  const store = new MemoryStore(); await store.init();
  let searches = 0;
  const service = new CaptureService(store, tmpdir(), undefined, { autoRunResearchTasks: false,
    webSearchFetch: async () => { searches++; return Response.json(fixtures.exa.response); } });
  t.after(async () => { await service.shutdown(); await service.chatGptPlan.shutdown(); store.close(); });
  const profile = await service.saveProviderProfileWithCredential({ providerId: "openai", displayName: "Chat", model: "gpt-4.1-mini", apiKey: "controlled" });
  await service.setModelRouting("chat", profile.id, "gpt-4.1-mini");
  await store.saveExternalServiceCredential("exa", "original-key"); await service.saveWebSearchConfiguration("exa");
  const submitted = await service.research.startDirectChat("查询版本", randomUUID(), { webSearchMode: "required" });
  const frozen = submitted.task.executionIntent!.webSearch.externalConnectionVersions!.exa;
  assert.equal(frozen, store.getExternalServiceCredentialVersion("exa"));
  await store.saveExternalServiceCredential("exa", "replacement-key");
  assert.notEqual(frozen, store.getExternalServiceCredentialVersion("exa"));
  await service.research.processTask(submitted.task.id);
  assert.equal(store.getResearchTask(submitted.task.id)?.status, "failed"); assert.equal(searches, 0);
});

test("frozen external supplier survives setting changes and retries, and emits exact web ranges", async t => {
  const store = new MemoryStore(); await store.init(); t.after(() => store.close());
  let selection: WebSearchProviderId = "bocha";
  const used: WebSearchProviderId[] = [];
  let failOnce = true;
  const provider: ResearchGenerationProvider = {
    provider: "test", model: "test", async *generate() { throw new Error("unused"); },
    async resolveTaskRoute() { return { provider: "test", model: "test", thinkingEnabled: false, webSearchRoute: "external_context", searchProvider: selection }; },
    async prepareWebSearchContext(_messages, _signal, _time, _task, searchProvider) {
      used.push(searchProvider);
      if (failOnce) { failOnce = false; throw new Error("search connection failed"); }
      return { provider: searchProvider, call: { id: "search", status: "completed" }, sources: [{ id: "web", title: "Official", url: "https://example.com" }], context: "【1】事实" };
    },
    async *streamDirectChatStep(input) {
      if (input.stepIndex === 0) {
        await input.onToolCall?.({ toolCallId: "call-web-1", toolName: "web_search", args: { query: "查询版本" } });
        input.onDone({ model: "test", finishReason: "tool_calls" });
        return;
      }
      const toolMsg = input.messages.find((m) => m.role === "tool");
      assert.ok(toolMsg?.content.includes("【1】事实") || toolMsg?.content.includes("[1] Official"));
      yield "版本 3.13 发布【"; yield "1】。";
      input.onDone({ model: "test", finishReason: "stop" });
    },
  };
  const sessions = new ResearchSessionService(store, { provider, autoRunTasks: false });
  const session = await sessions.createSession(undefined, randomUUID());
  const submitted = await sessions.submitMessageToNode(session.id, "查询版本", randomUUID(), { webSearchMode: "required" });
  selection = "exa";
  await sessions.processTask(submitted.task.id);
  assert.equal(store.getResearchTask(submitted.task.id)?.status, "failed");
  const retry = await sessions.retryTask(submitted.task.id);
  assert.equal(retry.executionIntent?.webSearch.searchProvider, "bocha");
  await sessions.processTask(retry.id);
  const task = store.getResearchTask(submitted.task.id)!;
  assert.equal(task.status, "completed"); assert.deepEqual(used, ["bocha", "bocha"]);
  const answer = store.getResearchMessage(task.outputMessageId)!;
  assert.equal(answer.content, "版本 3.13 发布。");
  const web = answer.webSearch!.citations[0]!;
  assert.equal(answer.content.slice(web.startOffset, web.endOffset), "版本 3.13 发布");
  assert.equal(answer.webSearch?.engine, "bocha");
});

test("native failure falls back to the frozen external supplier during native web_search retrieval", async t => {
  const store = new MemoryStore(); await store.init(); t.after(() => store.close());
  let fallbackProvider: WebSearchProviderId = "bocha";
  const used: WebSearchProviderId[] = [];
  const provider: ResearchGenerationProvider = {
    provider: "native-test", model: "test", async *generate() { throw new Error("unused"); },
    async resolveTaskRoute() { return { provider: "native-test", model: "test", thinkingEnabled: false, webSearchRoute: "provider_native", fallbackProvider }; },
    async prepareWebSearchContext(_messages, _signal, _time, _task, searchProvider) {
      used.push(searchProvider);
      return { provider: searchProvider, call: { id: "external", status: "completed" }, sources: [{ id: "web", title: "Official", url: "https://example.com" }], context: "【1】事实" };
    },
    async *streamDirectChat(input) {
      if (input.route === "provider_native") throw new Error("native failed");
      yield "外部事实【1】";
    },
    async *streamDirectChatStep(input) {
      if (input.stepIndex === 0) {
        await input.onToolCall?.({ toolCallId: "call-web-1", toolName: "web_search", args: { query: "查询" } });
        input.onDone({ model: "test", finishReason: "tool_calls" });
        return;
      }
      yield "外部事实【1】";
      input.onDone({ model: "test", finishReason: "stop" });
    },
  };
  const sessions = new ResearchSessionService(store, { provider, autoRunTasks: false });
  const session = await sessions.createSession(undefined, randomUUID());
  const submitted = await sessions.submitMessageToNode(session.id, "查询", randomUUID(), { webSearchMode: "required" });
  fallbackProvider = "exa";
  await sessions.processTask(submitted.task.id);
  const task = store.getResearchTask(submitted.task.id)!;
  assert.equal(task.status, "completed");
  assert.deepEqual(used, ["bocha"]);
  assert.equal(task.completionMetadata?.searchEngine, "bocha");
  assert.ok(sessions.getTask(task.id).activityEvents?.some(event => event.usedFallback && event.route === "external_context"));
});

test("shared citation stream handles mixed markers split at every character", () => {
  const sanitizer = new TavilyCitationStreamSanitizer(true);
  const results = [..."知识【知识库1】。v3.13【2】。"].map(char => sanitizer.push(char)); results.push(sanitizer.finish());
  assert.equal(results.map(item => item.text).join(""), "知识。v3.13。");
  assert.deepEqual(results.flatMap(item => item.bindings), [{ sourceOrdinal: 2, startOffset: 3, endOffset: 8 }]);
});
