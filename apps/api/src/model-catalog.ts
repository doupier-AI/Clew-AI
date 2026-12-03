import { DEFAULT_PROVIDER_REGISTRY, resolveModelDisplayCapabilities, resolveThinkingCapability } from "@clew/model-gateway";
import type { ModelCatalogConnection, ModelCatalogView, ProviderModelDiscoveryResult, ProviderProfile } from "@clew/capture-contracts";
import type { ClewStore } from "./store.js";

/** Shared schema version for cached subscription thinking capability metadata. */
export const MODEL_CATALOG_THINKING_VERSION = 3;

/** Metadata only. The catalog never copies credentials or runs capability probes. */
export class ModelCatalog {
  private pending = new Map<string, Promise<ModelCatalogConnection>>();
  constructor(private store: ClewStore, private discover: (profile: ProviderProfile) => Promise<ProviderModelDiscoveryResult>) {}

  async read(refresh = false): Promise<ModelCatalogView> {
    return { connections: await Promise.all(this.store.listProviderProfiles().map(profile => this.connection(profile, refresh))) };
  }

  async connection(profile: ProviderProfile, refresh = false): Promise<ModelCatalogConnection> {
    const key = `model_catalog:${profile.id}`;
    let cached: { version: number; thinkingVersion?: number; result: ProviderModelDiscoveryResult } | undefined;
    try { cached = JSON.parse(this.store.getSetting(key) ?? "null") ?? undefined; } catch { /* Rebuild metadata. */ }
    if (!refresh && cached?.version === profile.configurationVersion && cached.thinkingVersion === MODEL_CATALOG_THINKING_VERSION) return this.view(profile, cached.result);
    if (!profile.enabled || !profile.credentialConfigured) return this.view(profile, { ok: false, error: "连接未启用或尚未授权。" });
    const pendingKey = `${profile.id}:${profile.configurationVersion}`;
    const existing = this.pending.get(pendingKey);
    if (existing) return existing;
    const pending = (async () => {
      let result: ProviderModelDiscoveryResult;
      try { result = await this.discover(profile); }
      catch { result = { ok: false, error: "暂时无法获取该连接的模型列表，请刷新重试。" }; }
      // Failed discovery stays retryable; manual entries remain available.
      if (result.ok) await this.store.saveSetting(key, JSON.stringify({ version: profile.configurationVersion, thinkingVersion: MODEL_CATALOG_THINKING_VERSION, result }));
      return this.view(profile, result);
    })();
    this.pending.set(pendingKey, pending);
    try { return await pending; } finally { this.pending.delete(pendingKey); }
  }

  private view(profile: ProviderProfile, result: ProviderModelDiscoveryResult): ModelCatalogConnection {
    const discovered = result.ok ? result.models : [];
    const isSubscription = ["openai-chatgpt-plan", "openai-codex-subscription"].includes(profile.providerId);
    const definition = DEFAULT_PROVIDER_REGISTRY.get(profile.providerId);
    const hasExplicitManual = (profile.manualModels?.length ?? 0) > 0;
    const fallbackBuiltins = isSubscription || profile.managedBy === "platform" || discovered.length > 0 || hasExplicitManual ? [] : definition.models;
    const manual = isSubscription || profile.managedBy === "platform"
      ? []
      : [profile.model, ...(profile.manualModels ?? [])].filter(Boolean);
    const allModelIds = [...new Set([...discovered, ...fallbackBuiltins, ...manual])];
    const hasExplicitEnabled = Array.isArray(profile.enabledModels);
    const enabledSet = hasExplicitEnabled
      ? new Set(profile.enabledModels)
      : new Set(profile.managedBy === "platform" ? allModelIds : [profile.model, ...(profile.manualModels ?? [])].filter(Boolean));
    return {
      connectionId: profile.id,
      displayName: profile.displayName,
      providerId: profile.providerId,
      ...(profile.managedBy ? { managedBy: profile.managedBy } : {}),
      enabled: profile.enabled,
      credentialConfigured: profile.credentialConfigured,
      models: allModelIds.map(modelId => ({
        modelId,
        source: discovered.includes(modelId) ? "provider" : "manual",
        enabled: profile.managedBy === "platform" ? true : enabledSet.has(modelId),
        capabilities: (result.ok && result.displayCapabilities?.[modelId])
          || resolveModelDisplayCapabilities(profile.providerId, modelId),
        thinkingCapability: (result.ok && result.thinkingCapabilities?.[modelId])
          || resolveThinkingCapability({ providerId: profile.providerId, apiMode: definition.apiMode, baseUrl: profile.baseUrl, model: modelId }),
      })),
      discovery: result.ok ? result.listSource === "unavailable" ? "unavailable" : "provider" : "failed",
      ...(!result.ok ? { message: result.error } : result.warning ? { message: result.warning } : {}),
    };
  }
}
