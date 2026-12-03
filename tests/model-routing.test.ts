import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { CaptureService, MemoryStore } from "@clew/api";
import { supportsDeepSeekNativeWebSearch } from "@clew/model-gateway";

async function fixture() {
  const store = new MemoryStore();
  await store.init();
  const service = new CaptureService(store, join(tmpdir(), "clew-model-routing"), undefined, {
    autoRunRecentOrganization: false,
  });
  return { store, service };
}

async function saveProfile(service: CaptureService, model: string, apiKey: string) {
  return service.saveProviderProfileWithCredential({
    providerId: "openai",
    displayName: `OpenAI ${model}`,
    model,
    enabledModels: [model],
    apiKey,
  });
}

test("model routing validates purpose, profile, and credential", async () => {
  const { service } = await fixture();
  assert.deepEqual(service.getModelRouting(), { routes: [], translationThinking: "off" });
  await assert.rejects(() => service.setModelRouting("nonsense" as never, "x"), /Unknown model purpose/);
  await assert.rejects(() => service.setModelRouting("chat", "missing-profile"), /not found/);
  const noKey = await service.saveProviderProfileWithCredential({
    providerId: "openai",
    displayName: "No Key",
    model: "gpt-4.1-mini",
  });
  await assert.rejects(() => service.setModelRouting("chat", noKey.id), /credential/);
});

test("purpose gateway follows 3-slot routing (chat / auxiliary / translation) and falls back cleanly", async () => {
  const { service } = await fixture();
  const primary = await saveProfile(service, "gpt-4.1-mini", "sk-primary");
  const auxiliary = await saveProfile(service, "gpt-4.1", "sk-aux");
  await service.setModelRouting("chat", primary.id, "gpt-4.1-mini");

  // 通用辅助模型未分配时跟随默认对话模型
  assert.equal((await service.gatewayForPurpose("auxiliary"))?.modelName, "gpt-4.1-mini");

  await service.setModelRouting("auxiliary", auxiliary.id, "gpt-4.1");
  assert.deepEqual(service.getModelRouting().routes, [
    { purpose: "auxiliary", profileId: auxiliary.id, modelId: "gpt-4.1" },
    { purpose: "chat", profileId: primary.id, modelId: "gpt-4.1-mini" },
  ]);
  assert.equal((await service.gatewayForPurpose("auxiliary"))?.modelName, "gpt-4.1");
  assert.equal((await service.gatewayForPurpose("chat"))?.modelName, "gpt-4.1-mini");

  // 清除辅助分配后回退默认对话模型
  await service.setModelRouting("auxiliary", null);
  assert.equal((await service.gatewayForPurpose("auxiliary"))?.modelName, "gpt-4.1-mini");
});

test("purpose gateway snapshot refreshes after profile update or deletion", async () => {
  const { service } = await fixture();
  const primary = await saveProfile(service, "gpt-4.1-mini", "sk-primary");
  const routed = await saveProfile(service, "gpt-4.1", "sk-routed");
  await service.setModelRouting("chat", routed.id, "gpt-4.1");
  assert.equal((await service.gatewayForPurpose("chat"))?.modelName, "gpt-4.1");

  // 修改连接默认模型不覆盖该用途已保存的独立选择
  await service.saveProviderProfileWithCredential({
    id: routed.id,
    providerId: "openai",
    displayName: routed.displayName,
    model: "gpt-4o-mini",
  });
  assert.equal((await service.gatewayForPurpose("chat"))?.modelName, "gpt-4.1");

  // 删除被分配配置后路由联动清理并回退到剩余已启用连接
  await service.deleteProviderProfile(routed.id);
  assert.deepEqual(service.getModelRouting().routes, []);
  assert.equal((await service.gatewayForPurpose("chat"))?.modelName, "gpt-4.1-mini");
  assert.equal(service.getAiConfiguration().providerProfileId, primary.id);
});

test("supportsDeepSeekNativeWebSearch excludes flash/chat variants and matches official Pro families", () => {
  for (const denied of [
    "deepseek-flash",
    "deepseek-v4-flash",
    "deepseek-v4-flash-vision-exp",
    "deepseek-chat",
    "deepseek-v5-flash",
    "deepseek-v4-pro-chat",
    "deepseek-v3-pro",
    "",
  ]) {
    assert.equal(supportsDeepSeekNativeWebSearch(denied), false, denied);
  }
  for (const allowed of ["deepseek-v4-pro", "DeepSeek-V4-Pro", "deepseek-v4.1-pro", "deepseek-v5-pro", "deepseek-v4-pro-exp"]) {
    assert.equal(supportsDeepSeekNativeWebSearch(allowed), true, allowed);
  }
});

test("ensureTranslationRouting dynamically selects lightweight canDisable=true model inside default connection without cross-connection borrowing", async () => {
  const mkService = async (models: string[]) => {
    const store = new MemoryStore();
    await store.init();
    const service = new CaptureService(store, join(tmpdir(), "clew-model-routing"), undefined, {
      autoRunRecentOrganization: false,
      providerBaseUrlValidator: async (value) => value,
      modelDiscoveryFetch: async (input) => Response.json(
        String(input).includes("generativelanguage.googleapis.com")
          ? { models: models.map((id) => ({ name: `models/${id}` })) }
          : { data: models.map((id) => ({ id })) },
      ),
    });
    return { store, service };
  };

  // 1) DeepSeek with deepseek-v4-flash + deepseek-flash keeps deepseek-flash priority
  {
    const { service } = await mkService(["deepseek-v4-pro", "deepseek-v4-flash", "deepseek-flash"]);
    await service.saveProviderProfileWithCredential({
      providerId: "deepseek",
      displayName: "DeepSeek",
      model: "deepseek-v4-pro",
      enabledModels: ["deepseek-v4-pro", "deepseek-v4-flash", "deepseek-flash"],
      apiKey: "sk-ds",
    });
    await service.ensureTranslationRouting();
    assert.deepEqual(service.getModelRouting().routes, [
      { purpose: "translation", profileId: service.listProviderProfiles()[0]!.id, modelId: "deepseek-flash" },
    ]);
  }

  // 2) DeepSeek without deepseek-flash selects deepseek-v4-flash
  {
    const { service } = await mkService(["deepseek-v4-pro", "deepseek-v4-flash"]);
    await service.saveProviderProfileWithCredential({
      providerId: "deepseek",
      displayName: "DeepSeek",
      model: "deepseek-v4-pro",
      enabledModels: ["deepseek-v4-pro", "deepseek-v4-flash"],
      apiKey: "sk-ds",
    });
    await service.ensureTranslationRouting();
    assert.equal(service.getModelRouting().routes[0]?.modelId, "deepseek-v4-flash");
  }

  // 3) OpenAI skips canDisable=false o3-mini and picks gpt-4.1-mini
  {
    const { service } = await mkService(["o3-mini", "gpt-4.1", "gpt-4.1-mini"]);
    await service.saveProviderProfileWithCredential({
      providerId: "openai",
      displayName: "OpenAI",
      model: "gpt-4.1",
      enabledModels: ["o3-mini", "gpt-4.1", "gpt-4.1-mini"],
      apiKey: "sk-oai",
    });
    await service.ensureTranslationRouting();
    assert.equal(service.getModelRouting().routes[0]?.modelId, "gpt-4.1-mini");
  }

  // 4) OpenAI with gpt-5 + gpt-5-mini selects gpt-5-mini (canDisable=true)
  {
    const { service } = await mkService(["gpt-5", "gpt-5-mini"]);
    await service.saveProviderProfileWithCredential({
      providerId: "openai",
      displayName: "OpenAI GPT-5",
      model: "gpt-5",
      enabledModels: ["gpt-5", "gpt-5-mini"],
      apiKey: "sk-oai5",
    });
    await service.ensureTranslationRouting();
    assert.equal(service.getModelRouting().routes[0]?.modelId, "gpt-5-mini");
  }

  // 5) Gemini skips gemini-2.5-pro (canDisable=false) and selects gemini-2.5-flash
  {
    const { service } = await mkService(["gemini-2.5-pro", "gemini-2.5-flash"]);
    await service.saveProviderProfileWithCredential({
      providerId: "gemini",
      displayName: "Gemini",
      model: "gemini-2.5-pro",
      enabledModels: ["gemini-2.5-pro", "gemini-2.5-flash"],
      apiKey: "gem-key",
    });
    await service.ensureTranslationRouting();
    assert.equal(service.getModelRouting().routes[0]?.modelId, "gemini-2.5-flash");
  }

  // 5b) Anthropic skips claude-sonnet-5-5 and selects claude-haiku-5-5
  {
    const { service } = await mkService(["claude-sonnet-5-5", "claude-haiku-5-5"]);
    await service.saveProviderProfileWithCredential({
      providerId: "anthropic",
      displayName: "Anthropic",
      model: "claude-sonnet-5-5",
      enabledModels: ["claude-sonnet-5-5", "claude-haiku-5-5"],
      apiKey: "ant-key",
    });
    await service.ensureTranslationRouting();
    assert.equal(service.getModelRouting().routes[0]?.modelId, "claude-haiku-5-5");
  }

  // 6) Only o3-mini / gpt-5 (or non-lightweight models) + secondary connection with deepseek-flash -> never borrows across connections, leaves empty
  {
    const { store, service } = await mkService(["o3-mini", "gpt-5"]);
    const primary = await service.saveProviderProfileWithCredential({
      providerId: "openai",
      displayName: "Primary OpenAI",
      model: "gpt-5",
      enabledModels: ["o3-mini", "gpt-5"],
      apiKey: "sk-primary",
    });
    await service.saveProviderProfileWithCredential({
      providerId: "deepseek",
      displayName: "Secondary DeepSeek",
      model: "deepseek-flash",
      enabledModels: ["deepseek-flash"],
      apiKey: "sk-secondary",
    });
    await service.setModelRouting("chat", primary.id, "gpt-5");
    await service.ensureTranslationRouting();
    assert.deepEqual(
      service.getModelRouting().routes.filter((route) => route.purpose === "translation"),
      [],
      "must never pick o3-mini (canDisable=false) or borrow deepseek-flash from another connection",
    );
    assert.equal(store.getSetting("translation_route_initialized"), "true");
  }

  // 7) Unknown custom endpoint with lightweight name (canDisable=false) leaves translation empty
  {
    const { store, service } = await mkService(["custom-mini"]);
    await service.saveProviderProfileWithCredential({
      providerId: "custom",
      displayName: "Custom",
      baseUrl: "https://proxy.example/v1",
      model: "custom-mini",
      enabledModels: ["custom-mini"],
      apiKey: "sk-custom",
    });
    await service.ensureTranslationRouting();
    assert.deepEqual(service.getModelRouting().routes, []);
    assert.equal(store.getSetting("translation_route_initialized"), "true");
  }
});
