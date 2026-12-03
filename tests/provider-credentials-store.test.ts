import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { SqliteStore } from "@clew/api";
import type { ProviderProfile } from "@clew/capture-contracts";

function profile(id: string): ProviderProfile {
  const now = new Date().toISOString();
  return {
    id,
    providerId: "openai",
    displayName: "Test Provider",
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-4.1-mini",
    credentialConfigured: true,
    enabled: true,
    configurationVersion: 1,
    createdAt: now,
    updatedAt: now,
  };
}

test("provider credentials persist, update, delete, and survive clearAllData", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "clew-provider-credential-"));
  const path = join(root, "clew.sqlite");
  const store = new SqliteStore(path);
  await store.init();
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

  await store.saveProviderProfile(profile("profile-a"));
  await store.saveProviderCredential("profile-a", "sk-test-one");
  assert.equal(store.getProviderCredential("profile-a"), "sk-test-one");

  await store.saveProviderCredential("profile-a", "sk-test-two");
  assert.equal(store.getProviderCredential("profile-a"), "sk-test-two");

  await store.clearAllData();
  assert.equal(store.getProviderCredential("profile-a"), "sk-test-two");

  await store.deleteProviderCredential("profile-a");
  assert.equal(store.getProviderCredential("profile-a"), undefined);
});

test("deleteProviderProfile cascades to provider credentials", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "clew-provider-cascade-"));
  const path = join(root, "clew.sqlite");
  const store = new SqliteStore(path);
  await store.init();
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

  await store.saveProviderProfile(profile("profile-b"));
  await store.saveProviderCredential("profile-b", "sk-secret");
  assert.equal(store.getProviderCredential("profile-b"), "sk-secret");

  await store.deleteProviderProfile("profile-b");
  assert.equal(store.getProviderCredential("profile-b"), undefined);
});

test("external service credentials are independent, survive data clearing, and can be cleared", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "clew-external-credential-"));
  const store = new SqliteStore(join(root, "clew.sqlite"));
  await store.init();
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

  await store.saveExternalServiceCredential("tavily", "tvly-secret");
  assert.equal(store.getExternalServiceCredential("tavily"), "tvly-secret");
  await store.clearAllData();
  assert.equal(store.getExternalServiceCredential("tavily"), "tvly-secret");
  await store.deleteExternalServiceCredential("tavily");
  assert.equal(store.getExternalServiceCredential("tavily"), undefined);
});

test("schema v52 migrates and deletes legacy Tavily settings without exposing the value", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "clew-tavily-migration-"));
  const path = join(root, "clew.sqlite");
  const initial = new SqliteStore(path);
  await initial.init();
  initial.close();
  const db = new DatabaseSync(path);
  db.exec("DROP TABLE external_service_credentials; DELETE FROM schema_migrations WHERE version = 52;");
  db.prepare("INSERT OR REPLACE INTO settings(key, value) VALUES ('search_tavily_api_key', ?)").run("tvly-legacy-secret");
  db.close();

  const upgraded = new SqliteStore(path);
  await upgraded.init();
  t.after(async () => { upgraded.close(); await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  assert.equal(upgraded.getExternalServiceCredential("tavily"), "tvly-legacy-secret");
  assert.equal(upgraded.getSetting("search_tavily_api_key"), undefined);
});
