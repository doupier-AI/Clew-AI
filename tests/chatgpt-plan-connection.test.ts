import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CaptureService, LocalAuth, SqliteStore, createApiServer } from "@clew/api";
import { loadChatGptPlanCredentials, saveChatGptPlanCredentials } from "@clew/model-gateway";
import { listenOnFetchSafePort } from "./test-http-server.js";
import { ChatGptPlanConnection } from "../apps/api/dist/chatgpt-plan-connection.js";

const issuer = "https://auth.openai.com";
const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "controlled-key" };

test("website restart retains the original ChatGPT registration when fresh authorization is required", async t => {
  const root = await mkdtemp(join(tmpdir(), "clew-plan-registration-"));
  const registration = { issuer, subject: "controlled-account", clientId: "oaiapp_controlled", extAgentHostId: `urn:uuid:${randomUUID()}` };
  const connection = new ChatGptPlanConnection(root, async () => {}, { manualCallback: true,
    storage: { load: async () => ({ channel: "chatgpt_plan", registration }), save: async () => {} },
    fetchImpl: async () => Response.json({ issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/jwks` }),
  });
  t.after(async () => { await connection.shutdown(); await rm(root, { recursive: true, force: true }); });
  assert.equal((await connection.view()).status, "reauthorization_required");
  const authorization = new URL((await connection.start("website-session")).authorizationUrl);
  assert.equal(authorization.searchParams.get("client_id"), registration.clientId);
  await connection.cancel();
});

function jwt(nonce?: string, subject = "controlled-account") {
  const head = Buffer.from(JSON.stringify({ alg: "RS256", kid: jwk.kid })).toString("base64url");
  const body = Buffer.from(JSON.stringify({ iss: issuer, aud: "oaiapp_controlled", sub: subject,
    email: "controlled@example.test", exp: Math.floor(Date.now() / 1000) + 3600, ...(nonce ? { nonce } : {}) })).toString("base64url");
  return `${head}.${body}.${sign("RSA-SHA256", Buffer.from(`${head}.${body}`), privateKey).toString("base64url")}`;
}

async function harness(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), "clew-chatgpt-plan-"));
  let store = new SqliteStore(join(root, "clew.sqlite"));
  await store.init();
  const auth = new LocalAuth(store);
  const token = randomUUID();
  await auth.registerTrustedToken(token, "controlled-subscription-test");
  let service = new CaptureService(store, join(root, "artifacts"), undefined, { autoRunResearchTasks: false, autoRunSubmittedResearchTasks: false, autoRunRecentOrganization: false });
  let server = createApiServer(service, auth);
  await listenOnFetchSafePort(server);
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  let base = `http://127.0.0.1:${address.port}`;
  const originalFetch = globalThis.fetch;
  const calls: Array<{ path: string; body: any; authorization: string | null }> = [];
  let nonce: string | undefined;
  let refreshes = 0;
  let revoked = false;
  let discoveryFailure = false;
  let catalogFailure = false;
  let subject = "controlled-account";
  let streamMode: "completed" | "interrupted" | "held" | "unauthorized" = "completed";
  let upstreamAborted = false;
  let responseFrames: ((body: any) => unknown[]) | undefined;
  let externalSearchCalls = 0;

  // Control only the vendor HTTP transport. The production service, resolver,
  // createProvider and Responses adapter are unchanged and have no injected gateway.
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.startsWith("https://api.bochaai.com/")) {
      externalSearchCalls++;
      return Response.json({ code: 200, data: { webPages: { value: [] } } });
    }
    if (url.startsWith(issuer)) {
      if (discoveryFailure) throw new Error("controlled network failure with secret payload");
      if (url.endsWith("/.well-known/openid-configuration")) return Response.json({ issuer,
        authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/jwks` });
      if (url.endsWith("/jwks")) return Response.json({ keys: [jwk] });
      if (url.endsWith("/token")) {
        const body = new URLSearchParams(String(init?.body));
        assert.equal(body.get("resource"), "https://api.openai.com/v1");
        assert.equal(body.get("client_id"), "oaiapp_controlled");
        if (body.get("grant_type") === "refresh_token") {
          refreshes++;
          if (revoked) return Response.json({ error: "invalid_grant", error_description: "do-not-expose-token" }, { status: 400 });
        } else {
          assert.ok(body.get("code_verifier"));
          assert.ok(body.get("redirect_uri")?.startsWith("http://127.0.0.1:"));
        }
        return Response.json({ access_token: `controlled-access-${refreshes}`, refresh_token: `controlled-refresh-${refreshes}`,
          id_token: jwt(body.get("grant_type") === "authorization_code" ? nonce : undefined, subject),
          expires_in: 3600, token_type: "Bearer", scope: "openid offline_access chatgpt.tokens.use.direct" });
      }
    }
    if (url.startsWith("https://api.openai.com/v1")) {
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ path: new URL(url).pathname, body, authorization: new Headers(init?.headers).get("Authorization") });
      if (url.endsWith("/models")) {
        if (catalogFailure) return Response.json({ error: { message: "private upstream error" } }, { status: 503 });
        return Response.json({ models: [
        { slug: "gpt-controlled-a", display_name: "Controlled A", visibility: "list" },
        { slug: "hidden", visibility: "hidden" }, { slug: "gpt-controlled-b", visibility: "list" },
      ] });
      }
      assert.equal(new URL(url).pathname, "/v1/responses");
      assert.equal(body.store, false); assert.equal(body.stream, true);
      for (const field of ["reasoning", "temperature", "max_output_tokens", "service_tier"]) assert.equal(field in body, false);
      const hasNativeWebSearch = Array.isArray(body.tools) && body.tools.some((tool: any) => tool?.type === "web_search");
      if (hasNativeWebSearch) {
        assert.deepEqual(body.tools, [{ type: "web_search" }]);
        assert.equal(body.tool_choice, "required");
        assert.deepEqual(body.include, ["web_search_call.action.sources"]);
      } else if (body.tools) {
        assert.ok(Array.isArray(body.tools) && body.tools.every((tool: any) => tool?.type === "function"));
      }
      if (streamMode === "unauthorized") return Response.json({ error: { code: "subscription_sharing_invalid_user", message: "do-not-expose-token" } }, { status: 401 });
      const frames = responseFrames?.(body) ?? [{ type: "response.output_text.delta", delta: "正式订阅回答" },
        ...(streamMode === "completed" ? [{ type: "response.completed", response: { model: body.model, usage: { input_tokens: 10, output_tokens: 4 } } }] : [])];
      return new Response(new ReadableStream({ start(controller) {
        controller.enqueue(new TextEncoder().encode(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("")));
        if (streamMode === "held") init?.signal?.addEventListener("abort", () => {
          upstreamAborted = true; controller.error(new DOMException("Aborted", "AbortError"));
        }, { once: true });
        else controller.close();
      } }));
    }
    return originalFetch(input, init);
  };

  async function request(path: string, method = "GET", body?: unknown) {
    return originalFetch(`${base}${path}`, { method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "Idempotency-Key": randomUUID() },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  }
  async function login() {
    const response = await request("/v1/chatgpt-plan/authorization", "POST");
    assert.equal(response.status, 200);
    const started = await response.json() as any;
    const authorization = new URL(started.authorizationUrl);
    assert.equal(authorization.searchParams.get("code_challenge_method"), "S256");
    nonce = authorization.searchParams.get("nonce")!;
    const callback = new URL(authorization.searchParams.get("redirect_uri")!);
    callback.search = new URLSearchParams({ state: authorization.searchParams.get("state")!, code: "controlled-code", client_id: "oaiapp_controlled" }).toString();
    assert.equal((await originalFetch(callback)).status, 200);
    await until(async () => (await service.chatGptPlan.view()).status === "connected");
  }
  t.after(async () => {
    await service.chatGptPlan.shutdown();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
    globalThis.fetch = originalFetch;
    await rm(root, { recursive: true, force: true });
  });
  return { root, calls, request, login, get service() { return service; }, get store() { return store; },
    get refreshes() { return refreshes; }, set revoked(value: boolean) { revoked = value; },
    set discoveryFailure(value: boolean) { discoveryFailure = value; },
    set catalogFailure(value: boolean) { catalogFailure = value; },
    set subject(value: string) { subject = value; },
    set streamMode(value: typeof streamMode) { streamMode = value; }, get upstreamAborted() { return upstreamAborted; },
    set responseFrames(value: typeof responseFrames) { responseFrames = value; },
    get externalSearchCalls() { return externalSearchCalls; },
    async restart(beforeStart?: () => Promise<void>) {
      await service.chatGptPlan.shutdown();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
      await beforeStart?.();
      store = new SqliteStore(join(root, "clew.sqlite")); await store.init();
      service = new CaptureService(store, join(root, "artifacts"), undefined, { autoRunResearchTasks: false, autoRunSubmittedResearchTasks: false, autoRunRecentOrganization: false });
      await service.restoreModelGateway();
      server = createApiServer(service, new LocalAuth(store));
      await listenOnFetchSafePort(server);
      const next = server.address(); assert.ok(next && typeof next !== "string");
      base = `http://127.0.0.1:${next.port}`;
    },
  };
}

async function until(check: () => Promise<boolean>) {
  for (let index = 0; index < 300; index++) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail("controlled asynchronous state did not settle");
}

test("formal subscription HTTP login, model selection, task persistence, routes, restart and disconnect", async (t) => {
  const h = await harness(t);
  assert.deepEqual(await (await h.request("/v1/chatgpt-plan/connection")).json(), { status: "disconnected", configured: false });
  await h.login();
  const view = await (await h.request("/v1/chatgpt-plan/connection")).json() as any;
  assert.equal(view.status, "connected"); assert.equal(view.email, "controlled@example.test");
  assert.doesNotMatch(JSON.stringify(view), /accessToken|refreshToken|idToken|controlled-access/);
  const models = await (await h.request("/v1/chatgpt-plan/models")).json() as any[];
  assert.deepEqual(models.map((model) => model.slug), ["gpt-controlled-a", "gpt-controlled-b"]);
  for (const payload of [{ model: "hidden" }, { model: "gpt-controlled-a", apiKey: "secret-must-not-save" }]) {
    assert.equal((await h.request("/v1/provider-profiles", "POST", { providerId: "openai-chatgpt-plan", displayName: "订阅", ...payload })).status, 400);
  }
  const saved = await h.request("/v1/provider-profiles", "POST", { providerId: "openai-chatgpt-plan", displayName: "订阅 A", model: "gpt-controlled-a", activate: true });
  assert.equal(saved.status, 201);
  const profile = await saved.json() as any;
  assert.equal(h.store.getProviderCredential(profile.id), undefined);
  assert.equal((await h.request(`/v1/provider-profiles/${profile.id}/credential`)).status, 400);
  const configured = await (await h.request("/v1/ai-configuration")).json() as any;
  assert.equal(configured.routes.chat.providerProfileId, profile.id);
  const session = await (await h.request("/v1/research-sessions", "POST", {})).json() as any;
  const accepted = await (await h.request(`/v1/research-nodes/${session.id}/messages`, "POST", { content: "验证正式订阅聊天", webSearchMode: "off" })).json() as any;
  await h.service.research.processTask(accepted.task.id);
  const task = h.store.getResearchTask(accepted.task.id)!;
  assert.equal(task.status, "completed");
  assert.equal(task.executionIntent?.model.providerProfileId, profile.id);
  assert.equal(task.completionMetadata?.accessChannel, "chatgpt_subscription");
  assert.equal(h.store.getResearchMessage(accepted.outputMessage.id)?.content, "正式订阅回答");
  assert.equal(h.service.chatRunRecords.get(task.id)?.accessChannel, "chatgpt_subscription");
  assert.ok(h.calls.some((call) => call.path === "/v1/responses" && call.body.model === "gpt-controlled-a"));

  const profileB = profile;
  await h.service.setModelRouting("chat", profile.id, "gpt-controlled-a");
  await h.service.setModelRouting("auxiliary", profile.id, "gpt-controlled-b");
  for (const purpose of ["chat", "auxiliary"] as const) {
    const gateway = await h.service.gatewayForPurpose(purpose);
    assert.equal(gateway?.modelName, purpose === "chat" ? "gpt-controlled-a" : "gpt-controlled-b");
    await gateway!.runDiagnosticPrompt({ system: "测试路由", user: "验证" }, { thinking: false, context: { purpose: "subscription_route_test" } });
    assert.equal(h.calls.at(-1)?.body.model, purpose === "chat" ? "gpt-controlled-a" : "gpt-controlled-b");
  }
  await h.restart();
  assert.equal((await h.service.chatGptPlan.view()).status, "connected");
  assert.equal((await h.service.gatewayForPurpose("auxiliary"))?.modelName, "gpt-controlled-b");
  await (await h.service.gatewayForPurpose("chat"))!.runDiagnosticPrompt({ system: "重启恢复", user: "验证" }, { thinking: false, context: { purpose: "subscription_route_test" } });
  const oldGateway = (await h.service.resolveProviderRuntime(h.store.getProviderProfile(profile.id)!)).gateway;
  await h.service.chatGptPlan.disconnect();
  assert.equal(h.store.getProviderProfile(profile.id)?.credentialConfigured, false);
  assert.equal(h.service.getModelRouting().routes.find((route) => route.purpose === "auxiliary")?.profileId, profileB.id);
  await assert.rejects(oldGateway.runDiagnosticPrompt({ system: "旧任务", user: "不能换账号" }, { thinking: false, context: { purpose: "subscription_route_test" } }));
  await assert.rejects(readFile(h.service.chatGptPlan.credentialPath), { code: "ENOENT" });
  const apiProfile = await h.service.saveProviderProfileWithCredential({ providerId: "openai", displayName: "Key", model: "gpt-test", apiKey: "controlled-api-key" });
  await h.service.setModelRouting("chat", null);
  assert.equal((await h.service.gatewayForPurpose("chat"))?.providerName, "openai");
  assert.equal(await h.service.gatewayForPurpose("auxiliary"), undefined, "broken explicit route must not silently follow API Key");
  void apiProfile;
});

function textFrames(text: string, model: string, native = false, annotations?: unknown[]): unknown[] {
  const search = { type: "web_search_call", id: "controlled-search", status: "completed", action: { type: "search", query: "Node.js" } };
  const message = { type: "message", role: "assistant", channel: "final", content: [{ type: "output_text", text, annotations: native
    ? annotations ?? [{ type: "url_citation", title: "Node.js 官方文档", url: "https://nodejs.org/api/globals.html", start_index: 0, end_index: text.length }] : [] }] };
  return [
    ...(native ? [{ type: "response.output_item.done", output_index: 0, item: search }] : []),
    { type: "response.output_text.delta", output_index: native ? 1 : 0, delta: text },
    { type: "response.completed", response: { model, output: native ? [search, message] : [message] } },
  ];
}

function toolCallFrames(name: string, args: Record<string, unknown>, model: string, callId = "call_web_1"): unknown[] {
  const item = { type: "function_call", call_id: callId, name, arguments: JSON.stringify(args) };
  return [
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { model, output: [item] } },
  ];
}

test("subscription native search settings and three search modes work through the formal HTTP task path", async t => {
  const h = await harness(t); await h.login();
  const saved = await h.request("/v1/provider-profiles", "POST", { providerId: "openai-chatgpt-plan", displayName: "订阅", model: "gpt-controlled-a", activate: true });
  assert.equal(saved.status, 201);
  const profile = await saved.json() as any;
  assert.equal(h.service.getAiConfiguration().routes?.chat.webSearch?.route, "provider_native", "auto selects subscription native search");
  const selected = await h.request("/v1/web-search/settings", "PUT", { selection: "provider_native" });
  assert.equal(selected.status, 200);
  assert.deepEqual((await selected.json() as any).nativeSearch, { label: "ChatGPT 原生搜索", available: true });
  let nativeCalls = 0;
  h.responseFrames = body => {
    const isNativeSearch = Array.isArray(body.tools) && body.tools.some((tool: any) => tool?.type === "web_search");
    if (isNativeSearch) {
      nativeCalls++;
      return textFrames("官方文档说明可合并多个取消信号。", body.model, true);
    }
    const toolResult = [...(body.input ?? [])].reverse().find((item: any) => item?.type === "function_call_output");
    if (toolResult) {
      if (String(toolResult.output).includes("已关闭联网搜索")) return textFrames("关闭搜索时直接回答。", body.model);
      return textFrames("官方文档说明可合并多个取消信号。【1】", body.model);
    }
    const userText = String([...(body.input ?? [])].reverse().find((item: any) => item?.role === "user")?.content ?? "");
    if (userText.includes("稳定概念")) return textFrames("稳定概念无需检索。", body.model);
    return toolCallFrames("web_search", { query: "Node.js" }, body.model);
  };
  for (const scenario of [
    { mode: "off", content: "查询 Node.js", searches: 0 },
    { mode: "on_demand", content: "解释稳定概念", searches: 0 },
    { mode: "on_demand", content: "查询 Node.js", searches: 1 },
    { mode: "required", content: "查询 Node.js", searches: 1 },
    { mode: "on_demand", content: "查询 Node.js", searches: 1, child: true },
  ]) {
    const session = await h.service.research.createSession("搜索三档", randomUUID());
    let nodeId = session.id;
    if (scenario.child) {
      const now = new Date().toISOString();
      nodeId = randomUUID();
      await h.store.createExplicitResearchChildNode({ id: nodeId, sessionId: session.id, parentNodeId: session.id, status: "active", createdAt: now, updatedAt: now }, randomUUID());
    }
    const preferences = await h.request(`/v1/research-nodes/${nodeId}/composer-preferences`, "PUT", {
      webSearchMode: scenario.mode, thinkingEnabled: false,
      modelSelection: { connectionId: profile.id, modelId: scenario.child ? "gpt-controlled-b" : "gpt-controlled-a" },
    });
    assert.equal(preferences.status, 200, "on_demand must pass current HTTP validation");
    const response = await h.request(`/v1/research-nodes/${nodeId}/messages`, "POST", { content: scenario.content, webSearchMode: scenario.mode });
    assert.equal(response.status, 202);
    const turn = await response.json() as any;
    const before = nativeCalls;
    await h.service.research.processTask(turn.task.id);
    const task = h.store.getResearchTask(turn.task.id)!;
    assert.equal(task.status, "completed", JSON.stringify({ scenario, error: task.error }));
    assert.equal(task.executionIntent?.webSearch.mode, scenario.mode);
    assert.equal(task.completionMetadata?.accessChannel, "chatgpt_subscription");
    assert.equal(nativeCalls - before, scenario.searches);
    const answer = h.store.getResearchMessage(turn.outputMessage.id)!;
    assert.doesNotMatch(answer.content, /clew_web_search|clew_answer/);
    if (scenario.searches) {
      assert.equal(task.executionIntent?.webSearch.route, "provider_native");
      assert.equal(task.executionIntent?.webSearch.fallbackRoute, undefined);
      if (scenario.mode === "on_demand") assert.equal(task.completionMetadata?.searchStatus, "cited");
      assert.equal(answer.webSearch?.status, "completed");
      assert.equal(answer.webSearch?.engine, "openai");
      assert.equal(answer.webSearch?.usage?.searchRequests, 1);
      assert.equal(answer.webSearch?.citations.length, 1);
      const citation = answer.webSearch!.citations[0]!;
      assert.equal(answer.content.slice(citation.startOffset, citation.endOffset), "官方文档说明可合并多个取消信号。");
      assert.equal(h.calls.filter(call => Array.isArray(call.body?.tools) && call.body.tools.some((t: any) => t?.type === "web_search")).at(-1)?.body.model, scenario.child ? "gpt-controlled-b" : "gpt-controlled-a");
    } else assert.equal(answer.webSearch, undefined);
  }
});

test("native retrieval facts reach the formal answer request with their original source relationships", async t => {
  const h = await harness(t); await h.login();
  const profile = await h.service.saveProviderProfileWithCredential({ providerId: "openai-chatgpt-plan", displayName: "订阅", model: "gpt-controlled-a" });
  await h.service.setModelRouting("chat", profile.id, "gpt-controlled-a");
  const first = "示例公司收盘价为 97.17 美元。";
  const second = "另一家公司发行价为 83 美元。";
  const third = "示例公司涨幅约为 17.1%。";
  const linkA = "[来源 A](https://example.org/a)";
  const linkB = "[来源 B](https://example.org/b)";
  const annotation = (text: string, span: string, source: "a" | "b") => ({
    type: "url_citation", title: `来源 ${source.toUpperCase()}`, url: `https://example.org/${source}`,
    start_index: text.indexOf(span), end_index: text.indexOf(span) + span.length,
  });
  const linked = first + linkA;
  const multiple = first + linkA + "\n" + second + linkB + "\n" + third;
  for (const fixture of [
    { name: "link-only", text: linked, annotations: [annotation(linked, linkA, "a")],
      marked: linked + "【1】", answer: first + "【1】", facts: [first], sources: ["a"], bindings: [[first, "a"]] },
    { name: "fact-range", text: first, annotations: [annotation(first, first, "a")],
      marked: first + "【1】", answer: first + "【1】", facts: [first], sources: ["a"], bindings: [[first, "a"]] },
    // Deliberately deliver B before A; numbering must follow the source registry,
    // while each marker stays at its original location in the complete synthesis.
    { name: "multiple-sources", text: multiple, annotations: [annotation(multiple, linkB, "b"), annotation(multiple, linkA, "a"), annotation(multiple, third, "a")],
      marked: first + linkA + "【2】\n" + second + linkB + "【1】\n" + third + "【2】",
      answer: first + "【2】\n" + second + "【1】\n" + third + "【2】", facts: [first, second, third], sources: ["b", "a"],
      bindings: [[first, "a"], [second, "b"], [third, "a"]] },
  ]) {
    let finalRequests = 0;
    h.responseFrames = body => {
      const isNativeSearch = Array.isArray(body.tools) && body.tools.some((tool: any) => tool?.type === "web_search");
      if (isNativeSearch) return textFrames(fixture.text, body.model, true, fixture.annotations);
      const toolResult = [...(body.input ?? [])].reverse().find((item: any) => item?.type === "function_call_output");
      if (!toolResult) return toolCallFrames("web_search", { query: "示例公司" }, body.model);
      finalRequests++;
      const toolOutput = String(toolResult.output);
      assert.ok(toolOutput.includes(fixture.marked), `${fixture.name}: full facts and correct source markers must reach the actual Responses input`);
      assert.match(toolOutput, /搜索模型整理，非网页原文/);
      assert.doesNotMatch(toolOutput, /摘录:/);
      for (const fact of fixture.facts) assert.equal(toolOutput.split(fact).length - 1, 1, "do not duplicate the synthesis under each source");
      return textFrames(fixture.answer, body.model);
    };
    for (const child of [false, true]) {
      const session = await h.service.research.createSession(fixture.name, randomUUID());
      let nodeId = session.id;
      if (child) {
        nodeId = randomUUID();
        const now = new Date().toISOString();
        await h.store.createExplicitResearchChildNode({ id: nodeId, sessionId: session.id, parentNodeId: session.id, status: "active", createdAt: now, updatedAt: now }, randomUUID());
      }
      const response = await h.request(`/v1/research-nodes/${nodeId}/messages`, "POST", { content: "查询示例公司", webSearchMode: "on_demand" });
      assert.equal(response.status, 202);
      const turn = await response.json() as any;
      await h.service.research.processTask(turn.task.id);
      const task = h.store.getResearchTask(turn.task.id)!;
      assert.equal(task.status, "completed", JSON.stringify(task.error));
      const answer = h.store.getResearchMessage(turn.outputMessage.id)!;
      assert.equal(answer.content, fixture.facts.join("\n"));
      const result = answer.webSearch!;
      assert.deepEqual(result.citations.map(citation => [answer.content.slice(citation.startOffset, citation.endOffset),
        result.sources.find(source => source.id === citation.sourceId)!.url]), fixture.bindings.map(([fact, source]) => [fact, `https://example.org/${source}`]));
      assert.equal(result.calls.filter(call => call.status === "completed").length, 1);
    }
    assert.equal(finalRequests, 2);
  }
});

test("subscription search quota and authorization errors stay explicit and never trigger an unusable external fallback", async t => {
  const h = await harness(t); await h.login();
  const profile = await h.service.saveProviderProfileWithCredential({ providerId: "openai-chatgpt-plan", displayName: "订阅", model: "gpt-controlled-a" });
  await h.service.setModelRouting("chat", profile.id, "gpt-controlled-a");
  await h.store.saveExternalServiceCredential("bocha", "controlled-search-key");
  assert.equal(h.service.getAiConfiguration().routes?.chat.webSearch?.fallbackProvider, "bocha");
  h.responseFrames = body => {
    const isNativeSearch = Array.isArray(body.tools) && body.tools.some((tool: any) => tool?.type === "web_search");
    return isNativeSearch
      ? [{ type: "error", code: "subscription_sharing_usage_limit_exceeded", message: "private quota details" }]
      : toolCallFrames("web_search", { query: "Node.js" }, body.model);
  };
  for (const mode of ["required", "on_demand"] as const) {
    const session = await h.service.research.createSession("订阅失败", randomUUID());
    const turn = await h.service.research.submitMessage(session.id, "查询 Node.js", randomUUID(), { webSearchMode: mode });
    const before = h.calls.length;
    await h.service.research.processTask(turn.task.id);
    const task = h.store.getResearchTask(turn.task.id)!;
    assert.equal(task.status, "failed");
    assert.equal(task.error?.code, "provider_error");
    assert.match(task.error!.message, /ChatGPT 订阅用量已达上限/);
    assert.doesNotMatch(task.error!.message, /private quota details/);
    assert.equal(h.calls.length - before, 2, "no rewrite or answer call after quota denial");
    assert.equal(h.externalSearchCalls, 0);
  }
  h.streamMode = "unauthorized";
  const session = await h.service.research.createSession("授权失败", randomUUID());
  const turn = await h.service.research.submitMessage(session.id, "查询 Node.js", randomUUID(), { webSearchMode: "required" });
  await h.service.research.processTask(turn.task.id);
  assert.equal(h.store.getResearchTask(turn.task.id)?.error?.code, "model_route_unavailable");
  assert.match(h.store.getResearchTask(turn.task.id)!.error!.message, /重新连接/);
  assert.equal(h.externalSearchCalls, 0);
});

test("controlled OAuth cancellation, denial, malformed callback and network failure expose safe recoverable states", async (t) => {
  const h = await harness(t);
  const begin = async () => {
    const result = await (await h.request("/v1/chatgpt-plan/authorization", "POST")).json() as any;
    return new URL(result.authorizationUrl);
  };
  await begin();
  assert.equal((await (await h.request("/v1/chatgpt-plan/authorization", "DELETE")).json() as any).status, "cancelled");
  for (const denied of [true, false]) {
    const authorization = await begin();
    const callback = new URL(authorization.searchParams.get("redirect_uri")!);
    callback.search = new URLSearchParams({ state: denied ? authorization.searchParams.get("state")! : "incorrect-state", error: "access_denied" }).toString();
    assert.equal((await fetch(callback)).status, 400);
    await until(async () => (await h.service.chatGptPlan.view()).status === "failed");
    assert.equal((await h.service.chatGptPlan.view()).configured, false);
  }
  h.discoveryFailure = true;
  const failed = await h.request("/v1/chatgpt-plan/authorization", "POST");
  assert.equal(failed.status, 502);
  assert.doesNotMatch(await failed.text(), /secret payload/);
  assert.equal((await h.service.chatGptPlan.view()).status, "failed");
});

test("serialized refresh persists rotating tokens; revoked grant requires reauthorization without fallback", async (t) => {
  const h = await harness(t); await h.login();
  const path = h.service.chatGptPlan.credentialPath;
  const saved = (await loadChatGptPlanCredentials(path))!;
  await h.restart(() => saveChatGptPlanCredentials(path, { ...saved, expiresAt: "2020-01-01T00:00:00.000Z" }));
  const tokens = await Promise.all(Array.from({ length: 6 }, () => h.service.chatGptPlan.accessToken(h.service.chatGptPlan.generation)));
  assert.equal(h.refreshes, 1); assert.equal(new Set(tokens).size, 1);
  assert.equal((await loadChatGptPlanCredentials(path))?.refreshToken, "controlled-refresh-1");
  await h.restart(() => saveChatGptPlanCredentials(path, { ...saved, expiresAt: "2020-01-01T00:00:00.000Z" })); h.revoked = true;
  await assert.rejects(h.service.chatGptPlan.accessToken(h.service.chatGptPlan.generation), /授权已失效/);
  assert.equal((await h.service.chatGptPlan.view()).status, "reauthorization_required");
  assert.doesNotMatch(JSON.stringify(await h.service.chatGptPlan.view()), /do-not-expose-token|controlled-refresh/);
  await h.restart();
  assert.equal((await h.service.chatGptPlan.view()).status, "reauthorization_required");
  assert.equal(await loadChatGptPlanCredentials(path), undefined);
  await h.login();
  assert.equal((await h.service.chatGptPlan.view()).status, "connected");
});

test("explicit local import preserves a rotated credential across catalog failure and never exposes tokens", async (t) => {
  const h = await harness(t); await h.login();
  const saved = (await loadChatGptPlanCredentials(h.service.chatGptPlan.credentialPath))!;
  const source = join(h.root, "source-private.json");
  await saveChatGptPlanCredentials(source, { ...saved, expiresAt: "2020-01-01T00:00:00.000Z" });
  await h.service.chatGptPlan.disconnect();
  h.catalogFailure = true;
  await assert.rejects(h.service.chatGptPlan.importFromFile(source));
  assert.equal(h.refreshes, 1);
  h.catalogFailure = false;
  await h.service.chatGptPlan.importFromFile(source);
  assert.equal(h.refreshes, 1, "retry must reuse the already persisted replacement token");
  assert.equal((await h.service.chatGptPlan.view()).status, "connected");
  assert.equal((await loadChatGptPlanCredentials(source))?.refreshToken, saved.refreshToken, "source is read-only");
});

test("HTTP 401 invalidates authorization and reconnecting another account cannot replace a frozen task route", async (t) => {
  const h = await harness(t); await h.login();
  const profile = await h.service.saveProviderProfileWithCredential({ providerId: "openai-chatgpt-plan", displayName: "订阅", model: "gpt-controlled-a" });
  await h.service.setModelRouting("chat", profile.id, "gpt-controlled-a");
  const session = await h.service.research.createSession("账号切换", randomUUID());
  const frozen = await h.service.research.submitMessage(session.id, "旧账号任务", randomUUID(), { webSearchMode: "off" });
  h.streamMode = "unauthorized";
  const gateway = (await h.service.resolveProviderRuntime(profile)).gateway;
  await assert.rejects(gateway.runDiagnosticPrompt({ system: "验证授权", user: "验证" }, { thinking: false, context: { purpose: "subscription_auth_test" } }));
  await until(async () => h.store.getProviderProfile(profile.id)?.credentialConfigured === false);
  assert.equal((await h.service.chatGptPlan.view()).status, "reauthorization_required");
  assert.equal(await loadChatGptPlanCredentials(h.service.chatGptPlan.credentialPath), undefined);
  await h.service.chatGptPlan.disconnect();
  h.subject = "another-controlled-account";
  await h.login();
  assert.equal((await loadChatGptPlanCredentials(h.service.chatGptPlan.credentialPath))?.subject, "another-controlled-account");
  h.streamMode = "completed";
  const callsBefore = h.calls.filter((call) => call.path === "/v1/responses").length;
  await h.service.research.processTask(frozen.task.id);
  assert.equal(h.store.getResearchTask(frozen.task.id)?.status, "failed");
  assert.equal(h.calls.filter((call) => call.path === "/v1/responses").length, callsBefore, "frozen route must fail before contacting the new account");
  const next = await h.service.research.submitMessage(session.id, "新账号任务", randomUUID(), { webSearchMode: "off" });
  await h.service.research.processTask(next.task.id);
  assert.equal(h.store.getResearchTask(next.task.id)?.status, "completed");
});

test("formal subscription tasks preserve interrupted partial text and propagate cancellation to the physical stream", async (t) => {
  const h = await harness(t); await h.login();
  const profile = await h.service.saveProviderProfileWithCredential({ providerId: "openai-chatgpt-plan", displayName: "订阅", model: "gpt-controlled-a" });
  await h.service.setModelRouting("chat", profile.id, "gpt-controlled-a");
  const session = await h.service.research.createSession("订阅测试", randomUUID());
  h.streamMode = "interrupted";
  const first = await h.service.research.submitMessage(session.id, "断流测试", randomUUID(), { webSearchMode: "off" });
  await h.service.research.processTask(first.task.id);
  assert.equal(h.store.getResearchTask(first.task.id)?.status, "failed");
  assert.equal(h.store.getResearchMessage(first.outputMessage.id)?.content, "正式订阅回答");
  const switched = await h.service.saveProviderProfileWithCredential({ providerId: "openai-chatgpt-plan", displayName: "模型 B", model: "gpt-controlled-b" });
  await h.service.setModelRouting("chat", switched.id, "gpt-controlled-b");
  await h.service.updateResearchNodeComposerPreferences(session.id, { webSearchMode: "off", thinkingEnabled: false, modelSelection: { connectionId: switched.id, modelId: "gpt-controlled-b" } });
  h.streamMode = "completed";
  await h.service.research.retryTask(first.task.id);
  await h.service.research.processTask(first.task.id);
  assert.equal(h.store.getResearchTask(first.task.id)?.status, "completed");
  assert.equal(h.calls.at(-1)?.body.model, "gpt-controlled-a", "retry keeps the original frozen model");
  h.streamMode = "held";
  const second = await h.service.research.submitMessage(session.id, "取消测试", randomUUID(), { webSearchMode: "off" });
  const running = h.service.research.processTask(second.task.id);
  await until(async () => h.store.getResearchMessage(second.outputMessage.id)?.content === "正式订阅回答");
  await h.service.research.stopTask(second.task.id);
  await running;
  assert.equal(h.store.getResearchTask(second.task.id)?.status, "stopped");
  assert.equal(h.upstreamAborted, true);
  assert.equal(h.calls.at(-1)?.body.model, "gpt-controlled-b", "a new turn uses the newly selected model");
});

test("60s proactive refresh buffer refreshes near-expiry tokens and concurrent 401s trigger at most one OAuth refresh", async (t) => {
  const h = await harness(t);
  await h.login();
  const profile = await h.service.saveProviderProfileWithCredential({ providerId: "openai-chatgpt-plan", displayName: "订阅", model: "gpt-controlled-a" });
  const path = h.service.chatGptPlan.credentialPath;
  const saved = (await loadChatGptPlanCredentials(path))!;
  // Near expiry (< 60s remaining) triggers proactive refresh cleanly.
  await h.restart(() => saveChatGptPlanCredentials(path, { ...saved, expiresAt: new Date(Date.now() + 30_000).toISOString() }));
  const proactiveToken = await h.service.chatGptPlan.accessToken(h.service.chatGptPlan.generation);
  assert.equal(h.refreshes, 1);
  assert.equal(proactiveToken, "controlled-access-1");

  // Inject an additional fetch interceptor on top of harness fetch to return 401 ONLY for stale token controlled-access-1.
  const harnessFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    const auth = new Headers(init?.headers).get("Authorization");
    if (url === "https://api.openai.com/v1/responses" && auth === "Bearer controlled-access-1") {
      return Response.json({ error: { code: "token_expired" } }, { status: 401 });
    }
    return harnessFetch(input, init);
  };
  try {
    const gateway = (await h.service.resolveProviderRuntime(profile)).gateway;
    const results = await Promise.all(
      Array.from({ length: 4 }, (_, index) =>
        gateway.runDiagnosticPrompt({ system: "并发401", user: `q-${index}` }, { thinking: false, context: { purpose: "concurrent_401_recovery" } })),
    );
    assert.equal(results.length, 4);
    assert.ok(results.every((r) => r.content === "正式订阅回答"));
    assert.equal(h.refreshes, 2, "4 concurrent 401s with controlled-access-1 must trigger only 1 OAuth refresh");
    assert.equal((await h.service.chatGptPlan.view()).status, "connected");
  } finally {
    globalThis.fetch = harnessFetch;
  }
});
