import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { AiConfigurationView } from "@clew/capture-contracts";
import { CaptureService, LocalAuth, SqliteStore, createApiServer } from "@clew/api";
import { listenOnFetchSafePort } from "./test-http-server.js";

async function createHarness(options: { mvpDemoMode?: boolean; markConfigured?: boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), "clew-ai-mode-"));
  const store = new SqliteStore(join(root, "clew.sqlite"));
  await store.init();
  if (options.markConfigured) await store.saveSetting("ai_configured", "true");
  const auth = new LocalAuth(store);
  const token = `ai-mode-${randomUUID()}`;
  await auth.registerTrustedToken(token, "ai-mode-test");
  const service = new CaptureService(store, join(root, "artifacts"), undefined, {
    autoRunRecentOrganization: false,
    mvpDemoMode: options.mvpDemoMode,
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

async function getConfiguration(base: string, token: string): Promise<AiConfigurationView> {
  const response = await fetch(`${base}/v1/ai-configuration`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(response.status, 200);
  return response.json() as Promise<AiConfigurationView>;
}

test("ai-configuration reports unconfigured mode without credentials", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const config = await getConfiguration(harness.base, harness.token);
  assert.equal(config.mode, "unconfigured");
  assert.equal(config.configured, false);
});

test("ai-configuration reports real mode when a model is configured", async (t) => {
  const harness = await createHarness({ markConfigured: true });
  t.after(() => harness.close());
  const config = await getConfiguration(harness.base, harness.token);
  assert.equal(config.mode, "real");
  assert.equal(config.configured, true);
});

test("ai-configuration reports demo mode in the MVP demo runtime even when configured", async (t) => {
  const harness = await createHarness({ mvpDemoMode: true, markConfigured: true });
  t.after(() => harness.close());
  const config = await getConfiguration(harness.base, harness.token);
  assert.equal(config.mode, "demo");
  assert.equal(config.configured, true);
});

test("ai-configuration reports real mode when active profile has credential", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const { store } = harness;
  const now = new Date().toISOString();
  await store.saveProviderProfile({
    id: "test-profile",
    providerId: "openai",
    displayName: "OpenAI",
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-4.1-mini",
    credentialConfigured: true,
    enabled: true,
    configurationVersion: 1,
    createdAt: now,
    updatedAt: now,
  });
  await store.saveProviderCredential("test-profile", "sk-test");
  await store.setModelPurposeRoute("chat", "test-profile", "gpt-4.1-mini");
  const config = await getConfiguration(harness.base, harness.token);
  assert.equal(config.mode, "real");
  assert.equal(config.configured, true);
  assert.equal(config.provider, "openai");
  assert.equal(config.model, "gpt-4.1-mini");
  assert.equal(config.routes?.chat.model, "gpt-4.1-mini");
  assert.equal(config.routes?.chat.thinkingSupported, false);
  assert.equal(config.routes?.auxiliary.model, "gpt-4.1-mini");
});

test("ai-configuration reports the actual chat and auxiliary route identities and thinking capabilities", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const chat = {
    id: "chat-profile", providerId: "openai", displayName: "Chat", baseUrl: "https://api.openai.com/v1",
    model: "gpt-4.1-mini", credentialConfigured: true, enabled: true, configurationVersion: 1,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  };
  const auxiliary = {
    id: "auxiliary-profile", providerId: "deepseek", displayName: "Auxiliary", baseUrl: "https://api.deepseek.com",
    model: "DeepSeek-V4-Pro", credentialConfigured: true, enabled: true, configurationVersion: 1,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  };
  await harness.store.saveProviderProfile(chat);
  await harness.store.saveProviderProfile(auxiliary);
  await harness.store.saveProviderCredential(chat.id, "sk-chat");
  await harness.store.saveProviderCredential(auxiliary.id, "sk-auxiliary");
  await harness.store.setModelPurposeRoute("chat", chat.id, "gpt-4.1-mini");
  await harness.store.setModelPurposeRoute("auxiliary", auxiliary.id, "DeepSeek-V4-Pro");

  const config = await getConfiguration(harness.base, harness.token);
  assert.equal(config.routes?.chat.provider, "openai");
  assert.equal(config.routes?.chat.model, "gpt-4.1-mini");
  assert.equal(config.routes?.chat.providerProfileId, "chat-profile");
  assert.equal(config.routes?.chat.thinkingSupported, false);
  assert.equal(config.routes?.chat.webSearch?.route, "provider_native");
  assert.equal(config.routes?.auxiliary.provider, "deepseek");
  assert.equal(config.routes?.auxiliary.model, "DeepSeek-V4-Pro");
  assert.equal(config.routes?.auxiliary.providerProfileId, "auxiliary-profile");
  assert.equal(config.routes?.auxiliary.thinkingSupported, true);
});

test("ai-configuration selects Tavily for models without native search", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const now = new Date().toISOString();
  await harness.store.saveProviderProfile({
    id: "gemini-route", providerId: "gemini", displayName: "Gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    model: "gemini-2.5-flash", credentialConfigured: true, enabled: true, configurationVersion: 1, createdAt: now, updatedAt: now,
  });
  await harness.store.saveProviderCredential("gemini-route", "google-key");
  await harness.store.setModelPurposeRoute("chat", "gemini-route", "gemini-2.5-flash");
  assert.equal((await getConfiguration(harness.base, harness.token)).routes.chat.webSearch?.available, false);
  await harness.store.saveExternalServiceCredential("tavily", "tvly-key");
  assert.equal((await getConfiguration(harness.base, harness.token)).routes.chat.webSearch?.route, "tavily_context");
});
