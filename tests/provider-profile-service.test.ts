import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { CaptureService, MemoryStore } from "@clew/api";

async function fixture() {
  const store = new MemoryStore();
  await store.init();
  const validatedUrls: string[] = [];
  const service = new CaptureService(store, join(tmpdir(), "clew-provider-service"), undefined, {
    autoRunRecentOrganization: false,
    providerBaseUrlValidator: async (value) => {
      validatedUrls.push(value);
      return value.replace(/\/+$/, "");
    },
  });
  return { store, service, validatedUrls };
}

test("provider profiles use registry defaults, custom validation, versioning, and per-model enabling", async () => {
  const { service, validatedUrls } = await fixture();
  const builtIn = await service.saveProviderProfile({
    providerId: "openai",
    displayName: "Primary OpenAI",
    baseUrl: "https://attacker.example/v1",
    model: "gpt-4.1-mini",
  }, false);
  assert.equal(builtIn.baseUrl, "https://api.openai.com/v1");
  await assert.rejects(() => service.setModelRouting("chat", builtIn.id), /credential/);

  const custom = await service.saveProviderProfile({
    providerId: "custom",
    displayName: "Company Gateway",
    baseUrl: "https://models.example.com/v1/",
    model: "company-model",
  }, true);
  assert.deepEqual(validatedUrls, ["https://models.example.com/v1/"]);
  assert.equal(custom.baseUrl, "https://models.example.com/v1");

  const updatedEnabled = await service.setProviderProfileEnabledModels(custom.id, ["company-model-a", "company-model-b"]);
  assert.deepEqual(updatedEnabled.enabledModels, ["company-model-a", "company-model-b"]);
  assert.equal(updatedEnabled.model, "company-model-a");

  const renamed = await service.saveProviderProfile({
    id: custom.id,
    providerId: "custom",
    displayName: "Renamed Gateway",
    baseUrl: custom.baseUrl,
    model: custom.model,
  }, true);
  assert.equal(renamed.configurationVersion, custom.configurationVersion);
  const rerouted = await service.saveProviderProfile({
    id: custom.id,
    providerId: "custom",
    displayName: renamed.displayName,
    baseUrl: custom.baseUrl,
    model: "company-model-v2",
  }, true);
  assert.equal(rerouted.configurationVersion, custom.configurationVersion, "Changing only the default model must not invalidate frozen selections");
});

test("saveProviderProfileWithCredential stores key and toggles credentialConfigured", async () => {
  const { store, service } = await fixture();
  const profile = await service.saveProviderProfileWithCredential({
    providerId: "openai",
    displayName: "OpenAI",
    model: "gpt-4.1-mini",
    apiKey: "sk-test",
  });
  assert.equal(profile.credentialConfigured, true);
  assert.equal(store.getProviderCredential(profile.id), "sk-test");
  assert.equal(service.getAiConfiguration().providerProfileId, profile.id);

  const cleared = await service.saveProviderProfileWithCredential({
    id: profile.id,
    providerId: "openai",
    displayName: profile.displayName,
    model: profile.model,
    apiKey: "",
  });
  assert.equal(cleared.credentialConfigured, false);
  assert.equal(store.getProviderCredential(profile.id), undefined);

  const restored = await service.saveProviderProfileWithCredential({
    id: profile.id,
    providerId: "openai",
    displayName: profile.displayName,
    model: profile.model,
    apiKey: "sk-new",
  });
  assert.equal(restored.credentialConfigured, true);
  assert.equal(store.getProviderCredential(profile.id), "sk-new");
});

test("saveProviderProfileWithCredential keeps existing credential when apiKey omitted", async () => {
  const { store, service } = await fixture();
  const profile = await service.saveProviderProfileWithCredential({
    providerId: "openai",
    displayName: "OpenAI",
    model: "gpt-4.1-mini",
    apiKey: "sk-keep",
  });
  const updated = await service.saveProviderProfileWithCredential({
    id: profile.id,
    providerId: "openai",
    displayName: "OpenAI Renamed",
    model: "gpt-4.1",
  });
  assert.equal(updated.credentialConfigured, true);
  assert.equal(store.getProviderCredential(profile.id), "sk-keep");
});

test("testProviderProfileInput rejects custom profile without baseUrl", async () => {
  const { service } = await fixture();
  await assert.rejects(
    () => service.testProviderProfileInput({
      providerId: "custom",
      model: "custom-model",
      apiKey: "sk-test",
    }),
    /base URL/,
  );
});
