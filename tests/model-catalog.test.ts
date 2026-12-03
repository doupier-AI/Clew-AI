import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { CaptureService, MemoryStore, MODEL_CATALOG_THINKING_VERSION, SqliteStore, LATEST_SCHEMA_VERSION } from "@clew/api";
import { normalizeComposerPreferences, validateResearchMessageInput } from "@clew/capture-contracts";

test("one connection discovers multiple models; manual fallback is explicit and credentials are not copied", async t => {
  const store = new MemoryStore(); await store.init();
  let discoveries = 0;
  const service = new CaptureService(store, join(tmpdir(), `catalog-${randomUUID()}`, "artifacts"), undefined, {
    autoRunResearchTasks: false, autoRunSubmittedResearchTasks: false, autoRunRecentOrganization: false,
    modelDiscoveryFetch: async () => { discoveries++; return Response.json({ data: [{ id: "a" }, { id: "b" }] }); },
  });
  t.after(async () => { await service.chatGptPlan.shutdown(); store.close(); });
  const connection = await service.saveProviderProfileWithCredential({ providerId: "openai", displayName: "Account", model: "manual", apiKey: "controlled-key" });
  const catalog = await service.getModelCatalog();
  assert.ok(catalog.connections[0]!.models.every(model => model.thinkingCapability?.status === "unknown"));
  assert.deepEqual(catalog.connections[0]!.models.map(({ modelId, source }) => ({ modelId, source })), [{ modelId: "a", source: "provider" }, { modelId: "b", source: "provider" }, { modelId: "manual", source: "manual" }]);
  await service.getModelCatalog(); assert.equal(discoveries, 1);
  await service.getModelCatalog(true); assert.equal(discoveries, 2);
  await service.addManualModel(connection.id, "manual-two");
  assert.equal(store.listProviderProfiles().length, 1);
  assert.equal(store.getProviderCredential(connection.id), "controlled-key");
  assert.doesNotMatch(JSON.stringify(await service.getModelCatalog()), /controlled-key|apiKey/);
  // No global active connection is needed when a node explicitly selects one.
  const selected = { connectionId: connection.id, modelId: "b" };
  const session = await service.research.createSession(undefined, randomUUID(), selected);
  const turn = await service.research.submitMessage(session.id, "question", randomUUID());
  assert.equal(turn.task.executionIntent?.model.connectionId, connection.id);
  assert.equal(turn.task.executionIntent?.model.modelId, "b");
  await service.setModelRouting("auxiliary", connection.id, "a");
  await service.updateResearchNodeComposerPreferences(session.id, { modelSelection: { ...selected, modelId: "a" }, webSearchMode: "off", thinkingEnabled: false });
  assert.equal(turn.task.executionIntent?.model.modelId, "b");
  assert.equal((await service.gatewayForPurpose("auxiliary"))?.modelName, "a");
  await assert.rejects(service.research.submitMessage(session.id, "bad", randomUUID(), { modelSelection: { connectionId: "missing", modelId: "b" } }));
});

test("network preference normalization preserves model identity and rejects malformed requests", () => {
  const modelSelection = { connectionId: "one", modelId: "a" };
  assert.deepEqual(normalizeComposerPreferences({ webSearchMode: "required", thinkingEnabled: false }, { modelSelection, thinkingEnabled: false }).modelSelection, modelSelection);
  assert.throws(() => validateResearchMessageInput({ content: "x", modelSelection: { connectionId: "one" } }));
});

for (const schemaVersion of [55, LATEST_SCHEMA_VERSION + 2]) {
  test(`purpose model migration repairs schema ${schemaVersion} and preserves route ownership across reopen`, async t => {
    const root = await mkdtemp(join(tmpdir(), "catalog-migration-"));
    const path = join(root, "clew.sqlite");
    let store = new SqliteStore(path); await store.init();
    t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
    const now = new Date().toISOString();
    await store.saveProviderProfile({ id: "one", providerId: "openai", displayName: "One", baseUrl: "https://api.openai.com/v1", model: "a", credentialConfigured: true, enabled: true, configurationVersion: 1, createdAt: now, updatedAt: now });
    await store.setModelPurposeRoute("auxiliary", "one", "b"); store.close();
    const before = new DatabaseSync(path);
    before.exec("ALTER TABLE model_purpose_routes DROP COLUMN model_id");
    if (schemaVersion === 55) before.exec("DELETE FROM schema_migrations WHERE version >= 56");
    else before.prepare("INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (?, ?)").run(schemaVersion, now);
    before.close();
    store = new SqliteStore(path); await store.init();
    assert.deepEqual(store.listModelPurposeRoutes(), [{ purpose: "auxiliary", profileId: "one" }]);
    await store.setModelPurposeRoute("auxiliary", "one", "b"); store.close();
    store = new SqliteStore(path); await store.init();
    assert.deepEqual(store.listModelPurposeRoutes(), [{ purpose: "auxiliary", profileId: "one", modelId: "b" }]); store.close();
    const after = new DatabaseSync(path, { readOnly: true });
    assert.equal((after.prepare("SELECT MAX(version) AS version FROM schema_migrations").get() as { version: number }).version, Math.max(LATEST_SCHEMA_VERSION, schemaVersion)); after.close();
  });
}

test("subscription catalog thinkingVersion cache read/write stays aligned and surfaces balanced default thinking", async (t) => {
  const store = new MemoryStore();
  await store.init();
  const root = await mkdtemp(join(tmpdir(), "catalog-sub-"));
  const service = new CaptureService(store, join(root, "artifacts"), undefined, {
    autoRunResearchTasks: false,
    autoRunSubmittedResearchTasks: false,
    autoRunRecentOrganization: false,
  });
  t.after(async () => {
    await service.chatGptPlan.shutdown();
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  const now = new Date().toISOString();
  const profile = {
    id: "sub-codex-1",
    providerId: "openai-codex-subscription",
    displayName: "Codex Subscription",
    baseUrl: "https://chatgpt.com/backend-api/codex",
    model: "gpt-5.4",
    enabledModels: ["gpt-5.4"],
    credentialConfigured: true,
    enabled: true,
    configurationVersion: 1,
    createdAt: now,
    updatedAt: now,
  };
  await store.saveProviderProfile(profile);
  // Stub codexSubscription.models() to return a real subscription thinking catalog entry
  (service.codexSubscription as unknown as { models: () => Promise<unknown[]> }).models = async () => [{
    slug: "gpt-5.4",
    displayName: "GPT-5.4",
    thinkingCapability: {
      status: "supported",
      protocol: "responses_reasoning",
      values: ["off", "low", "medium", "high"],
      defaultValue: "medium",
      canDisable: true,
      output: "summary",
      source: "subscription_model_catalog",
    },
  }];

  const catalog = await service.getModelCatalog(true);
  const rawCached = JSON.parse(store.getSetting(`model_catalog:${profile.id}`) ?? "null") as { thinkingVersion?: number };
  assert.equal(rawCached?.thinkingVersion, MODEL_CATALOG_THINKING_VERSION);
  assert.equal(catalog.connections[0]?.models[0]?.thinkingCapability?.defaultValue, "medium");

  // service.getAiConfiguration must hit the same MODEL_CATALOG_THINKING_VERSION cache instead of falling back to unknown
  const aiConfig = service.getAiConfiguration({ connectionId: profile.id, modelId: "gpt-5.4" });
  assert.equal(aiConfig.routes.chat.thinkingSupported, true);
  assert.equal(aiConfig.routes.chat.thinkingCapability?.status, "supported");
  assert.equal(aiConfig.routes.chat.thinkingCapability?.defaultValue, "medium");
  assert.deepEqual(aiConfig.routes.chat.thinkingCapability?.values, ["off", "low", "medium", "high"]);

  // Creating a session with this subscription model freezes balanced default thinking ("medium")
  const session = await service.research.createSession(undefined, randomUUID(), { connectionId: profile.id, modelId: "gpt-5.4" });
  const rootNode = store.getResearchNode(session.id);
  assert.equal(rootNode?.composerPreferences?.thinking, "medium");
  assert.equal(rootNode?.composerPreferences?.thinkingEnabled, true);
});
