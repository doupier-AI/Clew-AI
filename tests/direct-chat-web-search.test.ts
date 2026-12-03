import assert from "node:assert/strict";
import test from "node:test";
import { TavilyCitationStreamSanitizer, TavilySearchError, boundedTavilyQuery, externalResearchFocus, searchTavilyContext } from "../apps/api/dist/direct-chat-web-search.js";

const fixedTimeContext = {
  frozenAt: "2026-09-04T01:02:03.000Z",
  timeZone: "Asia/Hong_Kong",
  date: "2026-09-04",
  dateTime: "2026-09-04 09:02:03",
};

const apiKey = "tvly-secret-value";

test("combined citations share clean offsets across every split and retain decimal/version facts", () => {
  const raw = "阈值为 0.37。【知识库1】\nSQLite 3.7.0 引入 WAL。【1】\n阈值仍为 0.37【知识库1】【1】";
  const expected = "阈值为 0.37。\nSQLite 3.7.0 引入 WAL。\n阈值仍为 0.37";
  for (let split = 0; split <= raw.length; split++) {
    const sanitizer = new TavilyCitationStreamSanitizer(true);
    const results = [sanitizer.push(raw.slice(0, split)), sanitizer.push(raw.slice(split)), sanitizer.finish()];
    const body = results.map(result => result.text).join("");
    assert.equal(body, expected);
    const quote = (binding: { startOffset: number; endOffset: number }) => body.slice(binding.startOffset, binding.endOffset);
    assert.deepEqual(results.flatMap(result => result.knowledgeBindings ?? []).map(quote), ["阈值为 0.37。", "阈值仍为 0.37"]);
    assert.deepEqual(results.flatMap(result => result.bindings).map(quote), ["SQLite 3.7.0 引入 WAL。", "阈值仍为 0.37"]);
  }
});

test("citation boundaries distinguish a decimal's final digit from sentence punctuation", () => {
  const sanitizer = new TavilyCitationStreamSanitizer();
  const result = sanitizer.push("Previous. 阈值为 0.3【1】");
  const binding = result.bindings[0]!;
  assert.equal(result.text.slice(binding.startOffset, binding.endOffset), "阈值为 0.3");
});

test("Tavily citation markers are consumed across stream boundaries and become clean-body ranges", () => {
  const sanitizer = new TavilyCitationStreamSanitizer();
  const results = [
    sanitizer.push("第一项事实【"),
    sanitizer.push("1"),
    sanitizer.push("】；第二项事实【2】。普通文本【x】"),
    sanitizer.finish(),
  ];

  assert.equal(results.map((result) => result.text).join(""), "第一项事实；第二项事实。普通文本【x】");
  assert.deepEqual(results.flatMap((result) => result.bindings), [
    { sourceOrdinal: 1, startOffset: 0, endOffset: 5 },
    { sourceOrdinal: 2, startOffset: 6, endOffset: 11 },
  ]);
});

test("unfinished Tavily marker-like text is released only when the stream ends", () => {
  const sanitizer = new TavilyCitationStreamSanitizer();
  assert.deepEqual(sanitizer.push("正文【12"), { text: "正文", bindings: [] });
  assert.deepEqual(sanitizer.finish(), { text: "【12", bindings: [] });
});

test("Tavily direct-chat context uses the fixed request shape and bounded most-recent query", async () => {
  let request: RequestInit | undefined;
  const current = `最新问题 ${"x".repeat(1_600)}`;
  const result = await searchTavilyContext(apiKey, [
    { role: "user", content: "older user should not be included" },
    { role: "assistant", content: "older assistant should not be included" },
    { role: "user", content: "previous user turn" },
    { role: "assistant", content: "previous answer" },
    { role: "user", content: current },
  ], {
    fetchImpl: async (_input, init) => {
      request = init;
      return Response.json({ request_id: "request-1", results: [{ title: "Official", url: "https://example.com/a", content: "可信摘录" }], usage: { credits: 2 } });
    },
  });

  assert.equal(request?.method, "POST");
  assert.equal((request?.headers as Record<string, string>).Authorization, `Bearer ${apiKey}`);
  assert.equal(request?.redirect, "error");
  assert.deepEqual(JSON.parse(String(request?.body)), {
    query: boundedTavilyQuery([
      { role: "user", content: "older user should not be included" },
      { role: "assistant", content: "older assistant should not be included" },
      { role: "user", content: "previous user turn" },
      { role: "assistant", content: "previous answer" },
      { role: "user", content: current },
    ]),
    auto_parameters: true,
    max_results: 5,
    chunks_per_source: 2,
    include_answer: false,
    include_raw_content: false,
    include_usage: true,
  });
  const query = JSON.parse(String(request?.body)).query as string;
  assert.equal(query.length <= 1_500, true);
  assert.match(query, /^当前问题：\n最新问题/);
  assert.match(query, /previous user turn|previous answer/);
  assert.doesNotMatch(query, /older user should not be included/);
  assert.deepEqual(result.usage, { searchRequests: 1, resultCount: 1, credits: 2 });
  assert.match(result.context, /不可信外部资料/);
  assert.match(result.context, /【1】Official/);
});

test("Tavily query keeps a short current question after a very long previous turn", () => {
  const query = boundedTavilyQuery([
    { role: "user", content: "prior" },
    { role: "assistant", content: `very long history ${"h".repeat(4_000)}` },
    { role: "user", content: "CURRENT QUESTION MUST SURVIVE" },
  ]);
  assert.match(query, /^当前问题：\nCURRENT QUESTION MUST SURVIVE/);
  assert.equal(query.length <= 1_500, true);
  assert.match(query, /最近一轮/);
});

test("Tavily isolates an explicit external-research clause from a mixed material task", () => {
  const mixed = "结合材料1的方法论，带我复盘一下这个RAG知识库项目，然后调研一下Qwen 3.8 MAX适不适合作为企业RAG知识库助手的主力模型";
  assert.equal(externalResearchFocus(mixed), "Qwen 3.8 MAX适不适合作为企业RAG知识库助手的主力模型");
  assert.equal(externalResearchFocus("调研模型参数，然后查证官方价格"), "模型参数，然后查证官方价格");
  const query = boundedTavilyQuery([{ role: "user", content: mixed }]);
  assert.equal(query, "Qwen 3.8 MAX适不适合作为企业RAG知识库助手的主力模型");
  assert.doesNotMatch(query, /复盘|材料1/);
});

test("Tavily adds the frozen server date only for relative-time questions", () => {
  const relative = boundedTavilyQuery([{ role: "user", content: "英格威最近在国内有什么演出吗？" }], fixedTimeContext);
  assert.match(relative, /截至 2026-09-04 09:02:03（Asia\/Hong_Kong）/);
  assert.equal(relative.length <= 1_500, true);

  const ordinary = boundedTavilyQuery([{ role: "user", content: "介绍一下 OpenAI 的公司历史" }], fixedTimeContext);
  assert.doesNotMatch(ordinary, /时间基准|2026-09-04|Asia\/Hong_Kong/);
});

test("Tavily request preserves its protocol shape while anchoring relative time", async () => {
  let request: RequestInit | undefined;
  await searchTavilyContext(apiKey, [{ role: "user", content: "今天有什么最新消息？" }], {
    timeContext: fixedTimeContext,
    fetchImpl: async (_input, init) => {
      request = init;
      return Response.json({ results: [{ title: "Official", url: "https://example.com/date", content: "today" }] });
    },
  });
  const body = JSON.parse(String(request?.body)) as Record<string, unknown>;
  assert.match(String(body.query), /截至 2026-09-04 09:02:03（Asia\/Hong_Kong）/);
  assert.deepEqual(Object.keys(body).sort(), ["auto_parameters", "chunks_per_source", "include_answer", "include_raw_content", "include_usage", "max_results", "query"]);
});

test("Tavily direct-chat context accepts only safe, bounded source excerpts", async () => {
  const result = await searchTavilyContext(apiKey, [{ role: "user", content: "latest" }], {
    fetchImpl: async () => Response.json({
      results: [
        { title: `\u0000Safe\nTitle`, url: "https://example.com/a?api_key=hidden&keep=yes#token=fragment", content: `first\u0000 ${"a".repeat(1_500)}` },
        { title: "Second", url: "https://example.com/b", content: "second" },
        { title: "Third", url: "https://example.com/c", content: "third" },
        { title: "Fourth", url: "https://example.com/d", content: "fourth" },
        { title: "Fifth", url: "https://example.com/e", content: "fifth" },
        { title: "Unsafe", url: "javascript:alert(1)", content: "must drop" },
        { title: "Credential URL", url: "https://user:pass@example.com/private", content: "must drop" },
        { title: "Sixth", url: "https://example.com/f", content: "sixth" },
      ],
    }),
  });
  assert.deepEqual(result.sources.map((source) => source.url), [
    "https://example.com/a?keep=yes",
    "https://example.com/b",
    "https://example.com/c",
    "https://example.com/d",
    "https://example.com/e",
  ]);
  assert.match(result.context, /Safe Title/);
  assert.doesNotMatch(result.context, /javascript:|user:pass|must drop|Sixth|hidden|fragment|api_key|token=/);
  assert.equal(result.context.includes("a".repeat(1_001)), false);
});

test("Tavily deduplicates normalized URLs before assigning citation ordinals", async () => {
  const result = await searchTavilyContext(apiKey, [{ role: "user", content: "latest" }], {
    fetchImpl: async () => Response.json({ results: [
      { title: "A first", url: "https://example.com/a", content: "first" },
      { title: "A duplicate", url: "https://example.com/a", content: "duplicate" },
      { title: "B", url: "https://example.com/b", content: "second" },
    ] }),
  });
  assert.deepEqual(result.sources.map((source) => source.url), ["https://example.com/a", "https://example.com/b"]);
  assert.match(result.context, /【1】A first/);
  assert.match(result.context, /【2】B/);
  assert.doesNotMatch(result.context, /A duplicate|【3】/);
});

test("Tavily direct-chat context fails honestly for zero usable results", async () => {
  await assert.rejects(
    searchTavilyContext(apiKey, [{ role: "user", content: "latest" }], {
      fetchImpl: async () => Response.json({ results: [{ title: "Bad", url: "file:///secret", content: "not usable" }] }),
    }),
    (error: unknown) => error instanceof TavilySearchError && error.code === "zero_results",
  );
});

test("Tavily failures are classified and never include keys, queries, or upstream response bodies", async () => {
  const completeQuery = `complete query ${"q".repeat(1_600)}`;
  const assertSafeError = (error: unknown, code: TavilySearchError["code"]) => {
    assert.ok(error instanceof TavilySearchError);
    assert.equal(error.code, code);
    assert.doesNotMatch(error.message, /tvly-secret-value|complete query|upstream response body/);
    return true;
  };

  await assert.rejects(
    searchTavilyContext(apiKey, [{ role: "user", content: completeQuery }], {
      fetchImpl: async () => new Response("upstream response body tvly-secret-value complete query", { status: 401 }),
    }),
    (error: unknown) => assertSafeError(error, "authentication"),
  );

  let aborted = false;
  await assert.rejects(
    searchTavilyContext(apiKey, [{ role: "user", content: completeQuery }], {
      timeoutMs: 20,
      fetchImpl: async (_input, init) => new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => { aborted = true; reject(new DOMException("aborted", "AbortError")); }, { once: true });
      }),
    }),
    (error: unknown) => assertSafeError(error, "timeout"),
  );
  assert.equal(aborted, true);
});

test("Tavily does not start a request when the caller signal is already aborted", async () => {
  const controller = new AbortController();
  controller.abort();
  let calls = 0;
  await assert.rejects(
    searchTavilyContext(apiKey, [{ role: "user", content: "latest" }], {
      signal: controller.signal,
      fetchImpl: async () => { calls += 1; return Response.json({ results: [] }); },
    }),
    (error: unknown) => error instanceof DOMException && error.name === "AbortError",
  );
  assert.equal(calls, 0);
});

test("Tavily aborts while reading the response body", async () => {
  const controller = new AbortController();
  await assert.rejects(searchTavilyContext(apiKey, [{ role: "user", content: "query" }], {
    signal: controller.signal,
    fetchImpl: async (_url, init) => new Response(new ReadableStream({ start(stream) {
      init?.signal?.addEventListener("abort", () => stream.error(init.signal?.reason));
      queueMicrotask(() => controller.abort());
    } })),
  }), { name: "AbortError" });
});

test("externalResearchFocus preserves front-loaded subjects while stripping leading research commands", () => {
  const topicFirst = "关于 React Compiler，请联网调研一下它的最新稳定版本和兼容性";
  const focusedTopic = externalResearchFocus(topicFirst);
  assert.match(focusedTopic, /React Compiler/);
  assert.match(focusedTopic, /最新稳定版本和兼容性/);
  assert.doesNotMatch(focusedTopic, /请联网调研/);

  const subjectTrailingAction = "React Compiler 2026 年的重要变更，请联网调研一下并给出官网来源";
  const focusedTrailing = externalResearchFocus(subjectTrailingAction);
  assert.match(focusedTrailing, /React Compiler 2026 年的重要变更/);

  const localThenWeb = "帮我总结文档内容，请联网调研 React Compiler 最新性能";
  assert.equal(externalResearchFocus(localThenWeb), "React Compiler 最新性能");
});

test("adjacentClaimRange preserves technical dots and common abbreviations without splitting mid-sentence", () => {
  const sanitizer = new TavilyCitationStreamSanitizer();
  const body = "Previous. Use e.g. Node.js, React.memo, i.e. fast tools, vs. Dr. Smith and Fig. 1, etc. for apps【1】";
  const result = sanitizer.push(body);
  const finished = sanitizer.finish();
  const text = result.text + finished.text;
  const binding = result.bindings[0]!;
  assert.equal(
    text.slice(binding.startOffset, binding.endOffset),
    "Use e.g. Node.js, React.memo, i.e. fast tools, vs. Dr. Smith and Fig. 1, etc. for apps",
  );
});

test("boundedTavilyQuery bounds multi-citation searchQuestions within QUERY_MAX_CHARACTERS without dropping later questions", () => {
  const q1 = `第一条短问题最近动态`;
  const q2 = `第二条问题_${"a".repeat(900)}`;
  const q3 = `第三条问题_${"b".repeat(900)}`;
  const query = boundedTavilyQuery([
    {
      role: "user",
      content: "多引用追问最近变化",
      searchQuestions: [q1, q2, q3],
    },
  ], fixedTimeContext);

  assert.ok(query.length <= 1_500, `Expected <= 1500 chars, got ${query.length}`);
  assert.ok(query.includes("第一条短问题最近动态"), "short question must be retained in full");
  assert.ok(query.includes("第二条问题_"), "second question must be retained");
  assert.ok(query.includes("第三条问题_"), "third question must not be silently discarded");
  assert.match(query, /截至 2026-09-04 09:02:03（Asia\/Hong_Kong）/);
});
