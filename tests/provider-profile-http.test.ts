import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CaptureService, LocalAuth, SqliteStore, createApiServer } from "@clew/api";
import { listenOnFetchSafePort } from "./test-http-server.js";

async function createHarness() {
  const root = await mkdtemp(join(tmpdir(), "clew-provider-http-"));
  const store = new SqliteStore(join(root, "clew.sqlite"));
  await store.init();
  const auth = new LocalAuth(store);
  const token = `provider-http-${randomUUID()}`;
  await auth.registerTrustedToken(token, "provider-http-test");
  const service = new CaptureService(store, join(root, "artifacts"), undefined, {
    autoRunRecentOrganization: false,
    providerBaseUrlValidator: async (value) => value.replace(/\/+$/, ""),
  });
  const server = createApiServer(service, auth);
  await listenOnFetchSafePort(server);
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Server did not bind");
  return {
    root, store, server, token, base: `http://127.0.0.1:${address.port}`,
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
  };
}

test("provider catalog and profile CRUD via HTTP", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());

  const catalogResponse = await fetch(`${harness.base}/v1/provider-catalog`, {
    headers: { Authorization: `Bearer ${harness.token}` },
  });
  assert.equal(catalogResponse.status, 200);
  const catalog = await catalogResponse.json() as Array<{ id: string; label: string }>;
  assert.ok(catalog.some((item) => item.id === "openai"));
  assert.ok(catalog.some((item) => item.id === "deepseek"));

  const createResponse = await fetch(`${harness.base}/v1/provider-profiles`, {
    method: "POST",
    headers: { Authorization: `Bearer ${harness.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      providerId: "openai",
      displayName: "Test OpenAI",
      model: "gpt-4.1-mini",
      apiKey: "sk-http-test",
    }),
  });
  assert.equal(createResponse.status, 201);
  const created = await createResponse.json() as { id: string; credentialConfigured: boolean; enabledModels?: string[]; apiKey?: string };
  assert.equal(created.credentialConfigured, true);
  assert.equal(created.apiKey, undefined, "响应不应回传 API Key");

  const enabledModelsResp = await fetch(`${harness.base}/v1/provider-profiles/${created.id}/enabled-models`, {
    method: "PUT",
    headers: { Authorization: `Bearer ${harness.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ enabledModels: ["gpt-4.1-mini", "gpt-4.1"] }),
  });
  assert.equal(enabledModelsResp.status, 200);
  const updatedModels = await enabledModelsResp.json() as { enabledModels?: string[] };
  assert.deepEqual(updatedModels.enabledModels, ["gpt-4.1-mini", "gpt-4.1"]);

  const listResponse = await fetch(`${harness.base}/v1/provider-profiles`, {
    headers: { Authorization: `Bearer ${harness.token}` },
  });
  assert.equal(listResponse.status, 200);
  const list = await listResponse.json() as Array<{ id: string }>;
  assert.ok(list.some((item) => item.id === created.id));

  const deleteResponse = await fetch(`${harness.base}/v1/provider-profiles/${created.id}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${harness.token}` },
  });
  assert.equal(deleteResponse.status, 200);

  // Retired pre-launch endpoints must be gone (404).
  const retiredActive = await fetch(`${harness.base}/v1/provider-profiles/active`, {
    headers: { Authorization: `Bearer ${harness.token}` },
  });
  assert.equal(retiredActive.status, 404);
});

test("Tavily credential endpoints expose status only and ordinary search settings never return the key", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const headers = { Authorization: `Bearer ${harness.token}`, "Content-Type": "application/json" };
  const saved = await fetch(`${harness.base}/v1/external-services/tavily/credential`, {
    method: "PUT", headers, body: JSON.stringify({ apiKey: "tvly-http-secret" }),
  });
  assert.equal(saved.status, 200);
  assert.deepEqual(await saved.json(), { service: "tavily", configured: true });

  const status = await fetch(`${harness.base}/v1/external-services/tavily/credential`, { headers });
  assert.deepEqual(await status.json(), { service: "tavily", configured: true });
  const settings = await fetch(`${harness.base}/v1/web-search/settings`, { headers });
  assert.equal(settings.status, 200);
  const serialized = JSON.stringify(await settings.json());
  assert.match(serialized, /"service":"tavily","configured":true/);
  assert.doesNotMatch(serialized, /tvly-http-secret|tavilyApiKey/);

  const cleared = await fetch(`${harness.base}/v1/external-services/tavily/credential`, {
    method: "PUT", headers, body: JSON.stringify({ apiKey: "" }),
  });
  assert.deepEqual(await cleared.json(), { service: "tavily", configured: false });
  assert.equal(harness.store.getExternalServiceCredential("tavily"), undefined);
});

test("provider profile test endpoint validates custom baseUrl", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());

  const response = await fetch(`${harness.base}/v1/provider-profiles/test`, {
    method: "POST",
    headers: { Authorization: `Bearer ${harness.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      providerId: "custom",
      model: "custom-model",
      apiKey: "sk-test",
    }),
  });
  assert.equal(response.status, 400);
  const body = await response.json() as { error: { code: string; message: string } };
  assert.equal(body.error.code, "invalid_request");
});

test("retired capability probe endpoint returns 404", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const create = await fetch(`${harness.base}/v1/provider-profiles`, {
    method: "POST",
    headers: { Authorization: `Bearer ${harness.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ providerId: "openai", displayName: "Probe", model: "gpt-4.1-mini", apiKey: "sk-http-probe" }),
  });
  const profile = await create.json() as { id: string };
  const statusResponse = await fetch(`${harness.base}/v1/provider-profiles/${profile.id}/capabilities`, {
    headers: { Authorization: `Bearer ${harness.token}` },
  });
  assert.equal(statusResponse.status, 404);
});

test("provider model discovery endpoint returns models without leaking credentials", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "clew-discovery-http-"));
  const store = new SqliteStore(join(root, "clew.sqlite"));
  await store.init();
  const auth = new LocalAuth(store);
  const token = `discovery-http-${randomUUID()}`;
  await auth.registerTrustedToken(token, "discovery-http-test");
  let upstreamAuthorization: string | null = null;
  const service = new CaptureService(store, join(root, "artifacts"), undefined, {
    autoRunRecentOrganization: false,
    modelDiscoveryFetch: async (_input, init) => {
      upstreamAuthorization = new Headers(init?.headers).get("authorization");
      return new Response(JSON.stringify({ data: [{ id: "company-model" }, { id: "company-model-pro" }] }), { status: 200, headers: { "content-type": "application/json" } });
    },
    providerBaseUrlValidator: async (value) => value.replace(/\/+$/, ""),
  });
  const server = createApiServer(service, auth);
  await listenOnFetchSafePort(server);
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Server did not bind");
  const base = `http://127.0.0.1:${address.port}`;
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const response = await fetch(`${base}/v1/provider-models/discover`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ providerId: "custom", baseUrl: "https://models.example.com/v1", apiKey: "sk-http-discovery" }),
  });
  assert.equal(response.status, 200);
  const body = await response.json() as { ok: true; models: string[]; apiKey?: string };
  assert.deepEqual(body.models, ["company-model", "company-model-pro"]);
  assert.equal(body.apiKey, undefined, "响应不应回传 API Key");
  assert.equal(upstreamAuthorization, "Bearer sk-http-discovery");

  const failureResponse = await fetch(`${base}/v1/provider-models/discover`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ providerId: "openai" }),
  });
  assert.equal(failureResponse.status, 502);
  const failure = await failureResponse.json() as { ok: false; error: string };
  assert.equal(failure.error, "请先填写 API Key 后再获取模型列表");
});

test("provider credential endpoint returns the saved key only to the authenticated client", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());

  const createResponse = await fetch(`${harness.base}/v1/provider-profiles`, {
    method: "POST",
    headers: { Authorization: `Bearer ${harness.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ providerId: "openai", displayName: "Key Readback", model: "gpt-4.1-mini", apiKey: "sk-readback" }),
  });
  assert.equal(createResponse.status, 201);
  const created = await createResponse.json() as { id: string };

  const credentialResponse = await fetch(`${harness.base}/v1/provider-profiles/${created.id}/credential`, {
    headers: { Authorization: `Bearer ${harness.token}` },
  });
  assert.equal(credentialResponse.status, 200);
  assert.deepEqual(await credentialResponse.json(), { apiKey: "sk-readback" });

  const unauthenticated = await fetch(`${harness.base}/v1/provider-profiles/${created.id}/credential`);
  assert.equal(unauthenticated.status, 401);

  const missing = await fetch(`${harness.base}/v1/provider-profiles/does-not-exist/credential`, {
    headers: { Authorization: `Bearer ${harness.token}` },
  });
  assert.equal(missing.status, 404);

  const noKeyCreate = await fetch(`${harness.base}/v1/provider-profiles`, {
    method: "POST",
    headers: { Authorization: `Bearer ${harness.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ providerId: "openai", displayName: "No Key", model: "gpt-4.1-mini", apiKey: "" }),
  });
  assert.equal(noKeyCreate.status, 201);
  const noKey = await noKeyCreate.json() as { id: string };
  const noCredential = await fetch(`${harness.base}/v1/provider-profiles/${noKey.id}/credential`, {
    headers: { Authorization: `Bearer ${harness.token}` },
  });
  assert.equal(noCredential.status, 404);
});

test("provider profile enabled endpoint toggles availability and retired activate endpoint returns 404", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());

  const createProfile = async (displayName: string) => {
    const response = await fetch(`${harness.base}/v1/provider-profiles`, {
      method: "POST",
      headers: { Authorization: `Bearer ${harness.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ providerId: "openai", displayName, model: "gpt-4.1-mini", apiKey: `sk-${displayName}` }),
    });
    assert.equal(response.status, 201);
    return await response.json() as { id: string; enabled: boolean };
  };
  const standby = await createProfile("Standby");

  const invalidBody = await fetch(`${harness.base}/v1/provider-profiles/${standby.id}/enabled`, {
    method: "POST",
    headers: { Authorization: `Bearer ${harness.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ enabled: "yes" }),
  });
  assert.equal(invalidBody.status, 400);

  const disableStandby = await fetch(`${harness.base}/v1/provider-profiles/${standby.id}/enabled`, {
    method: "POST",
    headers: { Authorization: `Bearer ${harness.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ enabled: false }),
  });
  assert.equal(disableStandby.status, 200);
  assert.equal((await disableStandby.json() as { enabled: boolean }).enabled, false);

  const retiredActivate = await fetch(`${harness.base}/v1/provider-profiles/${standby.id}/activate`, {
    method: "POST",
    headers: { Authorization: `Bearer ${harness.token}` },
  });
  assert.equal(retiredActivate.status, 404);

  const reEnable = await fetch(`${harness.base}/v1/provider-profiles/${standby.id}/enabled`, {
    method: "POST",
    headers: { Authorization: `Bearer ${harness.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ enabled: true }),
  });
  assert.equal(reEnable.status, 200);
  assert.equal((await reEnable.json() as { enabled: boolean }).enabled, true);
});

test("model routing endpoint round-trips 3-slot purpose assignments", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());

  const initial = await fetch(`${harness.base}/v1/model-routing`, { headers: { Authorization: `Bearer ${harness.token}` } });
  assert.equal(initial.status, 200);
  assert.deepEqual(await initial.json(), { routes: [], translationThinking: "off" });

  const createResponse = await fetch(`${harness.base}/v1/provider-profiles`, {
    method: "POST",
    headers: { Authorization: `Bearer ${harness.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ providerId: "openai", displayName: "Auxiliary Model", model: "gpt-4.1", apiKey: "sk-routing" }),
  });
  const created = await createResponse.json() as { id: string };

  const putResponse = await fetch(`${harness.base}/v1/model-routing`, {
    method: "PUT",
    headers: { Authorization: `Bearer ${harness.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ purpose: "auxiliary", profileId: created.id }),
  });
  assert.equal(putResponse.status, 200);
  assert.deepEqual(await putResponse.json(), { routes: [{ purpose: "auxiliary", profileId: created.id, modelId: "gpt-4.1" }], translationThinking: "off" });

  const missingPurpose = await fetch(`${harness.base}/v1/model-routing`, {
    method: "PUT",
    headers: { Authorization: `Bearer ${harness.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ profileId: created.id }),
  });
  assert.equal(missingPurpose.status, 400);

  const clearResponse = await fetch(`${harness.base}/v1/model-routing`, {
    method: "PUT",
    headers: { Authorization: `Bearer ${harness.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ purpose: "auxiliary", profileId: null }),
  });
  assert.equal(clearResponse.status, 200);
  assert.deepEqual(await clearResponse.json(), { routes: [], translationThinking: "off" });
});
