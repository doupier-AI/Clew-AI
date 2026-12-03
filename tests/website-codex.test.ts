import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign, createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { CodexSubscriptionConnection, type SubscriptionStorage } from "../apps/api/dist/codex-subscription-connection.js";
import { WebsiteSecrets } from "../apps/api/dist/website/crypto.js";
import { CODEX_CLIENT_ID, CODEX_ISSUER, CODEX_REDIRECT_URI, CodexSubscriptionResponsesProvider, ModelGateway } from "@clew/model-gateway";

const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "controlled" };
function jwt(nonce?: string) {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", kid: jwk.kid })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({ sub: "controlled-user", iss: CODEX_ISSUER, aud: CODEX_CLIENT_ID, exp: Math.floor(Date.now() / 1000) + 3600,
    email: "controlled@example.test", nonce, "https://api.openai.com/auth": { chatgpt_account_id: "controlled-subscription" } })).toString("base64url");
  return `${header}.${payload}.${sign("RSA-SHA256", Buffer.from(`${header}.${payload}`), privateKey).toString("base64url")}`;
}
function harness() {
  const data = new Map<string, string>(), secrets = new WebsiteSecrets("controlled-codex-secret-".repeat(3)), codec = secrets.credentials("alice");
  const storage: SubscriptionStorage = { load: async channel => data.has(channel) ? JSON.parse(codec.open(data.get(channel)!, channel)) : undefined,
    save: async (channel, value) => { data.set(channel, codec.seal(JSON.stringify(value), channel)); } };
  let nonce: string | undefined, refreshes = 0, installs = 0;
  let tokenWait: Promise<void> | undefined;
  let modelsResponse: (() => Promise<Response>) | undefined, refreshResponse: (() => Response) | undefined;
  const calls: Array<{ url: string; body: string; headers: Headers }> = [];
  const transport: typeof fetch = async (input, init) => {
    const url = String(input); calls.push({ url, body: String(init?.body ?? ""), headers: new Headers(init?.headers) });
    if (url.endsWith("/.well-known/openid-configuration")) return Response.json({ issuer: CODEX_ISSUER, authorization_endpoint: `${CODEX_ISSUER}/oauth/authorize`, token_endpoint: `${CODEX_ISSUER}/oauth/token`, jwks_uri: `${CODEX_ISSUER}/jwks` });
    if (url.endsWith("/jwks")) return Response.json({ keys: [jwk] });
    if (url.endsWith("/oauth/token")) {
      const body = new URLSearchParams(String(init?.body));
      assert.equal(body.get("client_id"), CODEX_CLIENT_ID);
      if (body.get("grant_type") === "refresh_token") { refreshes++; await tokenWait; return refreshResponse?.() ?? Response.json({ access_token: "rotated-access", refresh_token: "rotated-refresh", expires_in: 3600 }); }
      await tokenWait;
      return Response.json({ access_token: "controlled-access", refresh_token: "controlled-refresh", id_token: jwt(nonce), expires_in: 3600 });
    }
    if (url.includes("/models?")) {
      assert.equal(new URL(url).searchParams.get("client_version"), "0.172.0");
      assert.ok(new Headers(init?.headers).get("Authorization")?.startsWith("Bearer "));
      assert.equal(new Headers(init?.headers).get("ChatGPT-Account-Id"), "controlled-subscription");
      if (modelsResponse) return modelsResponse();
      return Response.json({ models: [{ slug: "controlled-codex", display_name: "Controlled Codex", visibility: "list", supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }], default_reasoning_level: "low" }, { slug: "hidden", visibility: "hide" }] });
    }
    if (url.endsWith("/responses")) {
      const body = JSON.parse(String(init?.body));
      assert.equal(body.store, false); assert.equal(body.instructions, "Reply"); assert.equal(body.model, "controlled-codex");
      assert.equal(body.max_output_tokens, undefined); assert.equal(body.temperature, undefined);
      assert.equal(new Headers(init?.headers).get("ChatGPT-Account-Id"), "controlled-subscription");
      return new Response(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "Connected" })}\n\ndata: ${JSON.stringify({ type: "response.completed", response: { model: body.model, usage: { input_tokens: 5, output_tokens: 2 } } })}\n\n`, { headers: { "content-type": "text/event-stream" } });
    }
    if (url.endsWith("/deviceauth/usercode")) return Response.json({ device_auth_id: "device-id", user_code: "TEST-CODE", interval: 0.001 });
    if (url.endsWith("/deviceauth/token")) return Response.json({ authorization_code: "device-code", code_verifier: "device-verifier", code_challenge: createHash("sha256").update("device-verifier").digest("base64url") });
    throw new Error("Unexpected transport target");
  };
  const manager = () => new CodexSubscriptionConnection(storage, async () => { installs++; }, transport);
  async function authorize(connection: CodexSubscriptionConnection, session = "session-a") {
    const start = await connection.start(session);
    const url = new URL(start.authorizationUrl!); nonce = url.searchParams.get("nonce")!;
    const callback = new URL(CODEX_REDIRECT_URI); callback.search = new URLSearchParams({ state: url.searchParams.get("state")!, code: "controlled-code" }).toString();
    return { start, callback: callback.href, finish: () => connection.complete(session, start.transactionId, callback.href) };
  }
  return { data, storage, secrets, manager, authorize, calls, hold(value: Promise<void>) { tokenWait = value; },
    respondModels(value: () => Promise<Response>) { modelsResponse = value; }, respondRefresh(value: () => Response) { refreshResponse = value; },
    get refreshes() { return refreshes; }, get installs() { return installs; } };
}
test("Codex browser authorization binds owner, session, state and PKCE, then restores encrypted credentials and calls Responses", async t => {
  const h = harness(), connection = h.manager(), other = h.manager(); t.after(async () => { await connection.shutdown(); await other.shutdown(); });
  const flow = await h.authorize(connection);
  await assert.rejects(connection.complete("another-session", flow.start.transactionId, flow.callback), /会话/);
  await assert.rejects(other.complete("session-a", flow.start.transactionId, flow.callback), /事务/);
  await assert.rejects(connection.complete("session-a", flow.start.transactionId, flow.callback.replace(/state=[^&]+/, "state=wrong")), /state/);
  assert.equal((await flow.finish()).configured, true);
  await assert.rejects(flow.finish(), /已使用|不存在/);
  assert.equal(h.calls.some(call => call.url.startsWith("http://localhost")), false);
  const exchange = h.calls.find(call => call.url.endsWith("/oauth/token"))!;
  const verifier = new URLSearchParams(exchange.body).get("code_verifier")!;
  assert.equal(createHash("sha256").update(verifier).digest("base64url"), new URL(flow.start.authorizationUrl!).searchParams.get("code_challenge"));
  assert.equal(JSON.stringify([...h.data.values()]).includes("controlled-refresh"), false);
  assert.throws(() => h.secrets.credentials("bob").open(h.data.get("codex-subscription")!, "codex-subscription"));
  const restarted = h.manager(); t.after(() => restarted.shutdown()); await restarted.initialize();
  const models = await restarted.models(); assert.deepEqual(models.map(item => item.slug), ["controlled-codex"]); assert.equal(models[0].thinkingCapability?.canDisable, false);
  const provider = new CodexSubscriptionResponsesProvider({ credentials: () => restarted.credentials(restarted.generation), fetchImpl: restarted.fetchImpl });
  const gateway = new ModelGateway(provider, { model: models[0].slug });
  const result = await gateway.runDiagnosticPrompt({ system: "Reply", user: "Hello" }, { thinking: false, context: { purpose: "subscription-verification" } });
  assert.equal(result.content, "Connected"); assert.equal(result.usage?.outputTokens, 2);
});
test("cancelled and signed-out authorization cannot install late credentials", async t => {
  for (const mode of ["cancel", "signout"] as const) {
    const h = harness(), connection = h.manager(); t.after(() => connection.shutdown());
    let release!: () => void; h.hold(new Promise<void>(resolve => { release = resolve; }));
    const flow = await h.authorize(connection); const finishing = flow.finish();
    await delay(0);
    if (mode === "cancel") await connection.cancel(); else await connection.invalidateSession("session-a");
    release(); await assert.rejects(finishing); assert.equal((await connection.view()).configured, false); assert.equal(h.installs, 0);
  }
});
test("one refresh serves concurrent calls and disconnect invalidates in-flight refresh", async t => {
  const h = harness(), original = h.manager(); t.after(() => original.shutdown()); await (await h.authorize(original)).finish();
  const expired: any = await h.storage.load("codex-subscription"); expired.credentials.expiresAt = "2000-01-01T00:00:00Z"; await h.storage.save("codex-subscription", expired);
  const restored = h.manager(); t.after(() => restored.shutdown()); await restored.initialize();
  const tokens = await Promise.all(Array.from({ length: 5 }, () => restored.credentials(restored.generation)));
  assert.equal(h.refreshes, 1); assert.ok(tokens.every(value => value.refreshToken === "rotated-refresh"));
  const again: any = await h.storage.load("codex-subscription"); again.credentials.expiresAt = "2000-01-01T00:00:00Z"; await h.storage.save("codex-subscription", again);
  const active = h.manager(); t.after(() => active.shutdown()); await active.initialize();
  let release!: () => void; h.hold(new Promise<void>(resolve => { release = resolve; }));
  const refreshing = active.credentials(active.generation); await delay(0);
  const disconnecting = active.disconnect(); await delay(0); release();
  await assert.rejects(refreshing, /变更/); await disconnecting;
  assert.equal((await active.view()).configured, false); assert.equal((await h.storage.load("codex-subscription") as any).credentials, undefined);
});
test("device authorization uses the issuer callback and never accepts a browser-supplied token", async t => {
  const h = harness(), connection = h.manager(); t.after(() => connection.shutdown());
  const start = await connection.start("session-device", "device");
  assert.equal(start.userCode, "TEST-CODE"); await delay(3);
  const result = await connection.poll("session-device", start.transactionId); assert.equal(result.pending, false);
  const exchange = new URLSearchParams(h.calls.find(call => call.url.endsWith("/oauth/token"))!.body);
  assert.equal(exchange.get("redirect_uri"), `${CODEX_ISSUER}/deviceauth/callback`);
  assert.equal(exchange.get("code_verifier"), "device-verifier");
});

test("late catalogs cannot return an old account's models or invalidate a new authorization", async t => {
  for (const status of [200, 401]) {
    const h = harness(), connection = h.manager(); t.after(() => connection.shutdown());
    await (await h.authorize(connection)).finish();
    let release!: (response: Response) => void, started!: () => void;
    const entered = new Promise<void>(resolve => { started = resolve; });
    h.respondModels(() => { started(); return new Promise(resolve => { release = resolve; }); });
    const pending = connection.models(); await entered;
    await connection.disconnect();
    await (await h.authorize(connection, "new-session")).finish();
    const rejected = assert.rejects(pending, status === 200 ? /连接已变更/ : /HTTP 401/);
    release(Response.json({ models: [{ slug: "old-account-model", visibility: "list" }] }, { status }));
    await rejected;
    assert.equal((await connection.view()).status, "connected");
  }
});

test("late refresh rejection cannot undo a completed disconnect", async t => {
  const h = harness(), connection = h.manager(); t.after(() => connection.shutdown());
  await (await h.authorize(connection)).finish();
  let release!: () => void; h.hold(new Promise<void>(resolve => { release = resolve; }));
  h.respondRefresh(() => Response.json({ error: "invalid_grant" }, { status: 401 }));
  const pending = connection.credentials(connection.generation, true); await delay(0);
  const disconnecting = connection.disconnect(); await delay(0);
  const rejected = assert.rejects(pending, /HTTP 401/); release();
  await rejected; await disconnecting;
  assert.equal((await connection.view()).status, "disconnected");
  assert.equal((await connection.view()).configured, false);
});

test("Codex 60s proactive buffer, concurrent 401 single-refresh, and atomic per-call accountId binding", async t => {
  const h = harness(), connection = h.manager(); t.after(() => connection.shutdown());
  await (await h.authorize(connection)).finish();

  // 1) Proactive refresh when expiresAt is within 60s buffer.
  const stored: any = await h.storage.load("codex-subscription");
  stored.credentials.expiresAt = new Date(Date.now() + 30_000).toISOString();
  await h.storage.save("codex-subscription", stored);
  const refreshed = h.manager(); t.after(() => refreshed.shutdown()); await refreshed.initialize();
  const activeCreds = await refreshed.credentials(refreshed.generation);
  assert.equal(h.refreshes, 1);
  assert.equal(activeCreds.accessToken, "rotated-access");

  // 2) Concurrent 401s trigger at most 1 OAuth refresh via forceRefreshIfAccessToken.
  let nextRefreshCount = 0;
  h.respondRefresh(() => {
    nextRefreshCount++;
    return Response.json({ access_token: `fresh-codex-${nextRefreshCount}`, refresh_token: `fresh-ref-${nextRefreshCount}`, expires_in: 3600 });
  });
  const gen = refreshed.generation;
  const provider = new CodexSubscriptionResponsesProvider({
    credentials: () => refreshed.credentials(gen),
    refreshCredentials: (failedToken) => refreshed.forceRefreshIfAccessToken(gen, failedToken),
    fetchImpl: async (input, init) => {
      const url = String(input);
      if (url.endsWith("/responses") && new Headers(init?.headers).get("Authorization") === "Bearer rotated-access") {
        return Response.json({ error: { code: "token_expired" } }, { status: 401 });
      }
      return refreshed.fetchImpl(input, init);
    },
    onAuthenticationError: () => refreshed.authenticationFailed(),
  });
  const gateway = new ModelGateway(provider, { model: "controlled-codex" });
  const results = await Promise.all(
    Array.from({ length: 4 }, () => gateway.runDiagnosticPrompt({ system: "Reply", user: "concurrent" }, { thinking: false, context: { purpose: "codex-401-recovery" } })),
  );
  assert.equal(results.length, 4);
  assert.ok(results.every((r) => r.content === "Connected"));
  assert.equal(h.refreshes, 2, "concurrent 401s with same failedToken must perform only 1 refresh");
  assert.equal((await refreshed.view()).status, "connected");

  // 3) Atomic per-call accessToken + ChatGPT-Account-Id pairing without shared mutable identity.
  let seq = 0;
  let releaseFirstFetch!: () => void;
  const firstEntered = new Promise<void>((resolve) => { releaseFirstFetch = resolve; });
  let firstCredentialResolved!: () => void;
  const firstCredGate = new Promise<void>((resolve) => { firstCredentialResolved = resolve; });
  let releaseCredentialWait!: () => void;
  const secondAllowed = new Promise<void>((resolve) => { releaseCredentialWait = resolve; });
  const observedPairs: Array<{ auth: string | null; account: string | null }> = [];
  const atomicProvider = new CodexSubscriptionResponsesProvider({
    credentials: async () => {
      const id = ++seq;
      if (id === 1) {
        firstCredentialResolved();
        await secondAllowed;
        return { accessToken: "token-A", accountId: "account-A" };
      }
      await firstEntered;
      releaseCredentialWait();
      return { accessToken: "token-B", accountId: "account-B" };
    },
    fetchImpl: async (_input, init) => {
      const headers = new Headers(init?.headers);
      observedPairs.push({ auth: headers.get("Authorization"), account: headers.get("ChatGPT-Account-Id") });
      return new Response(
        `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "ok" })}\n\ndata: ${JSON.stringify({ type: "response.completed", response: { model: "controlled-codex" } })}\n\n`,
        { status: 200 },
      );
    },
  });
  const atomicGateway = new ModelGateway(atomicProvider, { model: "controlled-codex" });
  const callA = atomicGateway.runDiagnosticPrompt({ system: "Reply", user: "A" }, { thinking: false, context: { purpose: "atomic-a" } });
  await firstCredGate;
  const callB = atomicGateway.runDiagnosticPrompt({ system: "Reply", user: "B" }, { thinking: false, context: { purpose: "atomic-b" } });
  releaseFirstFetch();
  await Promise.all([callA, callB]);
  assert.deepEqual(
    observedPairs.sort((x, y) => String(x.auth).localeCompare(String(y.auth))),
    [
      { auth: "Bearer token-A", account: "account-A" },
      { auth: "Bearer token-B", account: "account-B" },
    ],
  );
});
