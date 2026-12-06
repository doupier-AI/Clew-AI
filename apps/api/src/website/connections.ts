import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { DEFAULT_PROVIDER_REGISTRY, validateExternalProviderBaseUrl } from "@clew/model-gateway";
import type { ProviderProfile } from "@clew/capture-contracts";
import { WebsiteError } from "./accounts.js";
import type { WebsiteSecrets } from "./crypto.js";
import type { WebsiteConfig } from "./config.js";
import { validatePrices, type WebsitePrices } from "./pricing.js";

export interface PlatformConnection {
  id: string;
  providerId: string;
  displayName: string;
  baseUrl: string;
  enabled: boolean;
  defaultModel: string;
  models: Array<{ modelId: string; prices: WebsitePrices }>;
  credentialConfigured: boolean;
  revision: string;
  createdAt: string;
}
interface StoredConnection extends PlatformConnection { encryptedKey: string }
export class WebsiteConnections {
  private readonly codec;
  constructor(private readonly db: DatabaseSync, secrets: WebsiteSecrets, legacy: WebsiteConfig["platform"]) {
    this.codec = secrets.credentials("platform");
    const existingPlatform = legacy ? this.stored("website-platform") : undefined;
    if (legacy && existingPlatform && this.codec.open(existingPlatform.encryptedKey, "provider:website-platform") !== legacy.apiKey) {
      console.warn("[clew] CLEW_PLATFORM_API_KEY 与已保存的「平台免费体验」连接 Key 不一致：环境变量只在首次启动时导入一次，当前仍使用已保存的 Key。请在管理台「平台模型与定价」中更新。");
    }
    if (legacy && !existingPlatform) {
      const connection: StoredConnection = { id: "website-platform", providerId: "deepseek", displayName: "平台免费体验",
        baseUrl: "https://api.deepseek.com", enabled: true, defaultModel: legacy.model, models: [{ modelId: legacy.model, prices: legacy.prices }],
        credentialConfigured: true, revision: createHash("sha256").update(JSON.stringify(legacy)).digest("hex"), createdAt: new Date().toISOString(),
        encryptedKey: this.codec.seal(legacy.apiKey, "provider:website-platform") };
      this.write(connection);
    }
  }
  private stored(id: string): StoredConnection | undefined {
    const row = this.db.prepare("SELECT value FROM website_settings WHERE key=?").get(`platform_connection:${id}`) as { value: string } | undefined;
    return row ? JSON.parse(row.value) : undefined;
  }
  get(id: string): PlatformConnection | undefined { const value = this.stored(id); if (!value) return undefined; const { encryptedKey: _, ...safe } = value; return safe; }
  list(): PlatformConnection[] {
    return (this.db.prepare("SELECT value FROM website_settings WHERE key LIKE 'platform_connection:%' ORDER BY key").all() as { value: string }[])
      .map(row => { const { encryptedKey: _, ...safe } = JSON.parse(row.value) as StoredConnection; return safe; });
  }
  key(id: string): string | undefined {
    const record = this.stored(id);
    return record?.enabled ? this.codec.open(record.encryptedKey, `provider:${id}`) : undefined;
  }
  /** 管理员连通测试专用：无论是否开放都读取已保存的平台 Key，绝不下发给前端。 */
  storedKey(id: string): string | undefined {
    const record = this.stored(id);
    return record ? this.codec.open(record.encryptedKey, `provider:${id}`) : undefined;
  }
  prices(id: string, model: string): WebsitePrices | undefined { return this.get(id)?.models.find(item => item.modelId === model)?.prices; }
  async save(input: Omit<PlatformConnection, "revision" | "createdAt" | "credentialConfigured" | "id"> & { id?: string; apiKey?: string }): Promise<PlatformConnection> {
    if (!input || typeof input.providerId !== "string" || typeof input.displayName !== "string" || typeof input.defaultModel !== "string"
      || (input.id !== undefined && typeof input.id !== "string") || (input.apiKey !== undefined && typeof input.apiKey !== "string")
      || !Array.isArray(input.models) || input.models.some(item => !item || typeof item !== "object")) throw new WebsiteError(400, "invalid_request", "平台连接配置格式无效。");
    const old = input.id ? this.stored(input.id) : undefined;
    if (input.id && !old) throw new WebsiteError(404, "not_found", "平台连接不存在。");
    let definition;
    try { definition = DEFAULT_PROVIDER_REGISTRY.get(input.providerId); }
    catch { throw new WebsiteError(400, "invalid_request", "请选择已支持的供应商类型。"); }
    if (definition.authMode === "chatgpt_oauth") throw new WebsiteError(400, "invalid_request", "订阅授权属于个人账号，不能放入平台额度池。");
    if (old && old.providerId !== definition.id) throw new WebsiteError(400, "invalid_request", "已有连接不能更换供应商类型。");
    let baseUrl = definition.defaultBaseUrl;
    if (definition.id.startsWith("custom")) {
      try {
        baseUrl = await validateExternalProviderBaseUrl(input.baseUrl);
      } catch (error) {
        throw new WebsiteError(400, "invalid_base_url", error instanceof Error ? error.message : "自定义供应商地址无效。");
      }
      if (old && baseUrl !== old.baseUrl && !input.apiKey?.trim()) {
        throw new WebsiteError(400, "invalid_key", "修改自定义供应商地址时请重新填写平台 API Key。");
      }
    }
    if (!input.displayName?.trim() || typeof input.enabled !== "boolean" || !Array.isArray(input.models) || !input.models.length
      || !input.models.some(item => item.modelId === input.defaultModel) || new Set(input.models.map(item => item.modelId)).size !== input.models.length) throw new WebsiteError(400, "invalid_request", "请配置连接名称、默认模型和开放模型。");
    for (const item of input.models) {
      if (typeof item.modelId !== "string" || !item.modelId.trim() || !item.prices) throw new WebsiteError(400, "invalid_request", "每个开放模型都需要已核实的价格。");
      validatePrices(item.prices);
    }
    const id = old?.id ?? `platform-${randomUUID()}`;
    const key = input.apiKey?.trim() || (old ? this.codec.open(old.encryptedKey, `provider:${id}`) : undefined);
    if (!key) throw new WebsiteError(400, "invalid_key", "请填写平台 API Key。");
    const revision = createHash("sha256").update(JSON.stringify({ provider: definition.id, baseUrl, key, enabled: input.enabled, models: input.models.map(item => item.modelId).sort() })).digest("hex");
    const record: StoredConnection = { id, providerId: definition.id, displayName: input.displayName.trim(), baseUrl, enabled: input.enabled,
      defaultModel: input.defaultModel, models: input.models, revision, credentialConfigured: true, createdAt: old?.createdAt ?? new Date().toISOString(),
      encryptedKey: this.codec.seal(key, `provider:${id}`) };
    this.write(record); return this.get(id)!;
  }
  private write(record: StoredConnection): void {
    this.db.prepare("INSERT INTO website_settings VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(`platform_connection:${record.id}`, JSON.stringify(record));
  }
  delete(id: string): boolean {
    const result = this.db.prepare("DELETE FROM website_settings WHERE key=?").run(`platform_connection:${id}`);
    return result.changes > 0;
  }
  assertAllowed(profile: ProviderProfile, model = profile.model): void {
    const connection = this.get(profile.id);
    if (connection && (!connection.enabled || connection.providerId !== profile.providerId || connection.baseUrl !== profile.baseUrl
      || !connection.models.some(item => item.modelId === model))) throw new WebsiteError(403, "model_unavailable", "该平台连接未开放所选模型。");
  }
  assertEditable(id: string): void {
    if (this.get(id)) throw new WebsiteError(403, "managed_connection", "平台连接由管理员管理，可以选择其中已开放的模型。");
  }
}
