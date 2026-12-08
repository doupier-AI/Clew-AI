import { DatabaseSync } from "node:sqlite";
import { access, mkdir, rm, lstat, stat } from "node:fs/promises";
import { join, resolve, relative, isAbsolute } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { createAbortReason, DEFAULT_PROVIDER_REGISTRY, ModelProviderHttpError, ModelProviderTimeoutError, type ModelProvider, type ModelProviderRequest, type PhysicalAbortReasonCode } from "@clew/model-gateway";
import type {
  ProviderProfile,
  ResearchDocumentExplanationRecord,
  ResearchTaskRecord,
  ResearchTermPreviewRecord,
  TelemetryEventType,
  TelemetryFundingSource,
  TelemetryTurnStatus,
} from "@clew/capture-contracts";
import { SqliteStore, defaultDataPaths } from "../store.js";
import { CaptureService } from "../service.js";
import { LocalAuth } from "../auth.js";
import { createApiHandler } from "../http.js";
import { createKeywordSearchModule } from "../semantic-search/module.js";
import { SemanticSearchSqliteStore } from "../semantic-search/store.js";
import type { ResearchGenerationProvider } from "../research.js";
import { WebsiteAccounts, WebsiteError, type WebsiteAccount } from "./accounts.js";
import type { WebsiteSecrets } from "./crypto.js";
import { WEBSITE_MODELS, type WebsiteConfig } from "./config.js";
import { WebsiteBilling } from "./billing.js";
import { WebsiteMeter } from "./meter.js";
import { createHash } from "node:crypto";
import { WebsiteConnections } from "./connections.js";
import { websiteModelNetwork } from "./network.js";
import { createDocumentParserFromEnvironment } from "../document-parser.js";
import { meterDocumentParser } from "./parser-meter.js";
import type { WebsiteTelemetry } from "./telemetry.js";

function detectFeatureEventsFromHttpRequest(request: IncomingMessage): TelemetryEventType[] {
  const method = request.method ?? "GET";
  let pathname = "/";
  try {
    pathname = new URL(request.url ?? "/", "http://localhost").pathname;
  } catch {
    return [];
  }
  const events: TelemetryEventType[] = [];
  if (method === "POST" && pathname === "/v1/document-sessions") {
    events.push("document_import");
    const mode = String(request.headers["x-translation-mode"] ?? "none").trim().toLowerCase();
    if (mode && mode !== "none") events.push("document_translation");
  } else if (method === "POST" && /^\/v1\/research-sessions\/[^/]+\/imports$/.test(pathname)) {
    events.push("document_import");
  } else if (method === "POST" && /^\/v1\/document-sessions\/[^/]+\/translation$/.test(pathname)) {
    events.push("document_translation");
  } else if (
    method === "POST"
    && (
      /^\/v1\/research-nodes\/[^/]+\/(?:term-previews|selection-explanations)$/.test(pathname)
      || /^\/v1\/document-sessions\/[^/]+\/explanations$/.test(pathname)
    )
  ) {
    events.push("term_preview");
  } else if (
    method === "POST"
    && (
      /^\/v1\/research-term-previews\/[^/]+\/grow$/.test(pathname)
      || /^\/v1\/document-explanations\/[^/]+\/grow$/.test(pathname)
    )
  ) {
    events.push("node_focus");
  } else if (method === "POST" && /^\/v1\/research-nodes\/[^/]+\/fork$/.test(pathname)) {
    events.push("node_fork");
  } else if (method === "POST" && /^\/v1\/research-nodes\/[^/]+\/children$/.test(pathname)) {
    events.push("node_divergent");
  } else if ((method === "GET" || method === "POST") && pathname === "/v1/memory/cloud") {
    events.push("knowledge_cloud");
  } else if (method === "GET" && pathname === "/v1/research-map") {
    events.push("research_map");
  }
  return events;
}

/** One owner-bound service graph, including every background worker, cache and index. */
export class WebsiteUserRuntime {
  readonly requests = new WeakSet<IncomingMessage>();
  readonly responses = new Set<ServerResponse>();
  readonly lifetime = new AbortController();
  private calls = 0;
  private handlers = 0;
  private closing = false;
  private closingPromise?: Promise<void>;
  private lastAccessedAt = Date.now();
  private lastAccessSeq = 0;
  private static nextAccessSeq = 0;
  constructor(readonly account: WebsiteAccount, readonly root: string, readonly store: SqliteStore,
    readonly service: CaptureService, readonly searchDatabase: DatabaseSync,
    readonly handle: ReturnType<typeof createApiHandler>, private readonly accounts: WebsiteAccounts, private readonly connections: WebsiteConnections,
    private readonly onHealthEvent?: (event: { category: "upstream_error" | "sqlite_busy"; code: string; message: string; statusCode?: number }) => void,
    private readonly telemetry?: WebsiteTelemetry) {}

  touch(): void {
    this.lastAccessedAt = Date.now();
    this.lastAccessSeq = ++WebsiteUserRuntime.nextAccessSeq;
  }

  get lastAccessTime(): number {
    return this.lastAccessedAt;
  }

  get accessOrder(): number {
    return this.lastAccessSeq;
  }

  isIdle(): boolean {
    return !this.closing
      && this.calls === 0
      && this.handlers === 0
      && this.responses.size === 0
      && this.service.isBackgroundIdle();
  }

  validateProfile(profile: ProviderProfile): AbortSignal {
    this.accounts.requireActive(this.account.userId);
    if (this.closing) throw new WebsiteError(503, "maintenance", "服务正在维护，请稍后重试。");
    if (profile.id.startsWith("unsaved-test:")) return this.lifetime.signal;
    const current = this.store.getProviderProfile(profile.id);
    if (!current?.enabled || current.configurationVersion !== profile.configurationVersion) throw new WebsiteError(409, "credential_changed", "模型配置已变更，请重新提交。");
    const managed = this.connections.get(profile.id);
    if (managed && this.store.getSetting(profile.id === "website-platform" ? "website_platform_version" : `platform_version:${profile.id}`) !== managed.revision) throw new WebsiteError(409, "credential_changed", "平台连接已变更，请重新选择模型后提交。");
    this.connections.assertAllowed(profile);
    return this.lifetime.signal;
  }

  guard(provider: ModelProvider, profile: ProviderProfile): ModelProvider {
    const owner = this;
    const begin = (request: ModelProviderRequest): ModelProviderRequest => {
      owner.validateProfile({ ...profile, model: request.model });
      owner.calls += 1;
      return { ...request, signal: request.signal ? AbortSignal.any([request.signal, owner.lifetime.signal]) : owner.lifetime.signal };
    };
    const reportError = (error: unknown) => {
      if (!owner.onHealthEvent) return;
      if (error instanceof ModelProviderTimeoutError) {
        owner.onHealthEvent({ category: "upstream_error", code: "upstream_timeout", message: "Upstream model request timed out" });
      } else if (error instanceof ModelProviderHttpError && (error.status === 429 || error.status >= 500)) {
        owner.onHealthEvent({ category: "upstream_error", code: error.code ?? `upstream_${error.status}`, message: `Upstream model HTTP ${error.status}`, statusCode: error.status });
      } else if ((error as { code?: unknown })?.code === "SQLITE_BUSY" || (error instanceof Error && /SQLITE_BUSY|database is locked/i.test(error.message))) {
        owner.onHealthEvent({ category: "sqlite_busy", code: "sqlite_busy", message: "SQLite busy or locked" });
      }
    };
    return new Proxy(provider, { get(target, property) {
      if (["generateGroundedResearch", "agentChat"].includes(String(property)) && typeof Reflect.get(target, property) === "function") return async (...args: any[]) => {
        const request: ModelProviderRequest = property === "agentChat" ? args[2]?.request ?? { prompt: "", model: args[2]?.model ?? profile.model } : args[0];
        const input = begin(request);
        try {
          return property === "agentChat" ? await Reflect.get(target, property).call(target, args[0], args[1], { ...args[2], request: input, signal: input.signal })
            : await Reflect.get(target, property).call(target, { ...args[0], ...input });
        } catch (error) { reportError(error); throw error; } finally { owner.calls -= 1; }
      };
      if (property === "complete") return async (request: ModelProviderRequest) => {
        const input = begin(request);
        try { return await target.complete(input); } catch (error) { reportError(error); throw error; } finally { owner.calls -= 1; }
      };
      if (property === "completeStream" && target.completeStream) return async function* (request: ModelProviderRequest) {
        const input = begin(request);
        try { yield* target.completeStream!(input); } catch (error) { reportError(error); throw error; } finally { owner.calls -= 1; }
      };
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    } });
  }
  async request(request: IncomingMessage, response: ServerResponse): Promise<void> {
    this.accounts.requireActive(this.account.userId);
    if (this.closing) throw new WebsiteError(503, "maintenance", "服务正在维护，请稍后重试。");
    this.touch();
    this.requests.add(request); this.responses.add(response);
    this.handlers += 1;
    response.once("close", () => this.responses.delete(response));
    try {
      await this.handle(request, response);
      if (this.telemetry && response.statusCode >= 200 && response.statusCode < 400) {
        const events = detectFeatureEventsFromHttpRequest(request);
        for (const eventType of events) {
          this.telemetry.recordEvent({ userId: this.account.userId, eventType });
        }
      }
    } finally { this.requests.delete(request); this.handlers -= 1; this.touch(); }
  }
  async manage<T>(run: () => Promise<T>): Promise<T> {
    this.accounts.requireActive(this.account.userId);
    if (this.closing) throw new WebsiteError(503, "maintenance", "服务正在维护，请稍后重试。");
    this.touch();
    this.handlers += 1;
    try { return await run(); } finally { this.handlers -= 1; this.touch(); }
  }
  async close(reason: PhysicalAbortReasonCode = "server_shutdown"): Promise<void> {
    this.closingPromise ??= this.drain(reason);
    return this.closingPromise;
  }
  private async drain(reason: PhysicalAbortReasonCode): Promise<void> {
    this.closing = true;
    this.lifetime.abort(createAbortReason(reason, reason === "account_disabled" ? "account disabled" : "runtime shutdown"));
    const draining = this.service.shutdown();
    for (const response of this.responses) response.destroy();
    for (const session of this.store.listResearchSessions()) {
      for (const task of this.store.listResearchTasks(session.id)) {
        if (["queued", "running", "streaming"].includes(task.status)) await this.service.research.stopTask(task.id, undefined, reason).catch(() => undefined);
      }
    }
    // Do not close a database underneath an upstream call that is still settling.
    while (this.calls > 0 || this.handlers > 0) await delay(10);
    await draining;
    await this.service.chatGptPlan.shutdown();
    this.searchDatabase.close(); this.store.close();
  }
}

const DEFAULT_MAX_ACTIVE_RUNTIMES = 64;
const DEFAULT_RUNTIME_IDLE_TTL_MS = 15 * 60_000;
const DEFAULT_RECOVERY_CONCURRENCY = 4;

function parsePositiveInt(raw: string | undefined): number | undefined {
  if (!raw?.trim()) return undefined;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

export class WebsiteRuntimes {
  private readonly runtimes = new Map<string, Promise<WebsiteUserRuntime>>();
  private readonly loaded = new Map<string, WebsiteUserRuntime>();
  private readonly closingUsers = new Map<string, Promise<void>>();
  private readonly inGet = new Map<string, number>();
  private closing = false;
  private readonly network = websiteModelNetwork();
  private readonly maxActiveRuntimes: number;
  private readonly idleTtlMs: number;
  private evictionTimer?: NodeJS.Timeout;
  private activeEviction?: Promise<number>;
  constructor(private readonly dataRoot: string, private readonly accounts: WebsiteAccounts, private readonly secrets: WebsiteSecrets,
    private readonly validate: (request: IncomingMessage) => void,
    private readonly billing: WebsiteBilling, private readonly connections: WebsiteConnections,
    private readonly options: {
      researchProvider?: ResearchGenerationProvider;
      documentParser?: import("../document-parser.js").DocumentParser;
      autoRunTasks?: boolean;
      physicalProvider?: (profile: ProviderProfile) => ModelProvider;
      maxActiveRuntimes?: number;
      idleTtlMs?: number;
      evictionIntervalMs?: number;
      onHealthEvent?: (event: { category: "upstream_error" | "sqlite_busy"; code: string; message: string; statusCode?: number }) => void;
      telemetry?: WebsiteTelemetry;
    } = {}) {
    this.maxActiveRuntimes = Math.max(
      1,
      Math.floor(options.maxActiveRuntimes ?? parsePositiveInt(process.env.CLEW_MAX_ACTIVE_RUNTIMES) ?? DEFAULT_MAX_ACTIVE_RUNTIMES),
    );
    this.idleTtlMs = options.idleTtlMs !== undefined
      ? Math.max(0, options.idleTtlMs)
      : (parsePositiveInt(process.env.CLEW_RUNTIME_IDLE_TTL_MS) ?? DEFAULT_RUNTIME_IDLE_TTL_MS);
    const intervalMs = options.evictionIntervalMs !== undefined
      ? Math.max(10, options.evictionIntervalMs)
      : Math.max(10, Math.min(60_000, this.idleTtlMs > 0 ? Math.floor(this.idleTtlMs / 2) : 60_000));
    this.evictionTimer = setInterval(() => {
      void this.evictIdle().catch(() => undefined);
    }, intervalMs);
    this.evictionTimer.unref?.();
  }
  hasRuntime(userId: string): boolean {
    return this.runtimes.has(userId) || this.loaded.has(userId);
  }
  getLoaded(userId: string): WebsiteUserRuntime | undefined {
    return this.loaded.get(userId);
  }
  get networkFetch(): typeof fetch {
    return this.network.fetch;
  }
  syncPersonalProviderStatus(userId: string, store: SqliteStore): void {
    this.syncHasPersonalProvider(userId, store);
  }
  activeRuntimeCount(): number {
    return this.loaded.size;
  }
  maxRuntimeLimit(): number {
    return this.maxActiveRuntimes;
  }
  directory(account: WebsiteAccount): string {
    if (!/^[0-9a-f]{8}-[0-9a-f-]{27}$/.test(account.dataKey)) throw new Error("Invalid account data key");
    const parent = resolve(this.dataRoot, "users");
    const directory = resolve(parent, account.dataKey);
    const offset = relative(parent, directory);
    if (!offset || offset.startsWith("..") || isAbsolute(offset)) throw new Error("Invalid account directory");
    return directory;
  }
  async get(userId: string): Promise<WebsiteUserRuntime> {
    if (this.closing) throw new WebsiteError(503, "maintenance", "服务正在维护，请稍后重试。");
    this.inGet.set(userId, (this.inGet.get(userId) ?? 0) + 1);
    try {
      const inFlightClose = this.closingUsers.get(userId);
      if (inFlightClose) await inFlightClose.catch(() => undefined);
      if (this.closing) throw new WebsiteError(503, "maintenance", "服务正在维护，请稍后重试。");
      const account = this.accounts.requireActive(userId);
      let pending = this.runtimes.get(userId);
      if (!pending) {
        pending = this.create(account);
        this.runtimes.set(userId, pending);
        void pending.catch(() => { if (this.runtimes.get(userId) === pending) this.runtimes.delete(userId); });
      }
      const runtime = await pending;
      await runtime.manage(() => this.syncConnections(runtime));
      runtime.touch();
      if (this.loaded.size > this.maxActiveRuntimes) {
        await this.evictIdle(userId);
      }
      return runtime;
    } finally {
      const count = (this.inGet.get(userId) ?? 1) - 1;
      if (count <= 0) this.inGet.delete(userId);
      else this.inGet.set(userId, count);
    }
  }
  private async create(account: WebsiteAccount): Promise<WebsiteUserRuntime> {
    const root = this.directory(account);
    const existing = await lstat(root).catch(() => undefined);
    if (existing?.isSymbolicLink()) throw new Error("Account directory cannot be a symbolic link");
    await mkdir(root, { recursive: true, mode: 0o700 });
    const paths = defaultDataPaths(root);
    const store = new SqliteStore(paths.database, this.secrets.credentials(account.userId));
    let service: CaptureService | undefined;
    let searchDatabase: DatabaseSync | undefined;
    let runtime: WebsiteUserRuntime | undefined;
    try {
      await store.init();
      const owner = store.getSetting("website_owner_id");
      if (owner && owner !== account.userId) throw new Error("Account database owner mismatch");
      await store.saveSetting("website_owner_id", account.userId);
      service = new CaptureService(store, paths.artifacts, undefined, {
        subscriptionStorage: {
          load: async channel => {
            const value = store.getSetting(`subscription:${channel}`);
            return value ? JSON.parse(this.secrets.credentials(account.userId).open(value, `subscription:${channel}`)) : undefined;
          },
          save: async (channel, value) => store.saveSetting(`subscription:${channel}`, this.secrets.credentials(account.userId).seal(JSON.stringify(value), `subscription:${channel}`)),
        },
        deferBackgroundRecovery: true,
        researchProvider: this.options.researchProvider,
        documentParser: meterDocumentParser(this.options.documentParser ?? createDocumentParserFromEnvironment({ fetch: this.network.fetch }), this.billing, account.userId),
        autoRunResearchTasks: this.options.autoRunTasks,
        autoRunResearchImports: this.options.autoRunTasks,
      });
      searchDatabase = new DatabaseSync(paths.database);
      searchDatabase.exec("PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA cache_size=-1000; PRAGMA mmap_size=0");
      const semanticSearch = createKeywordSearchModule({ reader: store, searchStore: new SemanticSearchSqliteStore(searchDatabase) });
      const handle = createApiHandler(service, new LocalAuth(store), { semanticSearch,
        websiteAccess: { validate: this.validate, authorized: request => runtime!.requests.has(request) } });
      runtime = new WebsiteUserRuntime(account, root, store, service, searchDatabase, handle, this.accounts, this.connections, this.options.onHealthEvent, this.options.telemetry);
      const meter = new WebsiteMeter(this.billing, account.userId, profile => runtime!.validateProfile(profile), undefined, (profile, model) => ({
        source: this.connections.get(profile.id) ? "platform" : "personal", prices: this.connections.prices(profile.id, model),
        authorizationChannel: profile.providerId === "openai-codex-subscription" ? "codex_subscription" : profile.providerId === "openai-chatgpt-plan" ? "chatgpt_plan" : "api_key",
      }), (provider, version) => {
        this.accounts.requireActive(account.userId);
        runtime!.lifetime.signal.throwIfAborted();
        if (store.getExternalServiceCredentialVersion(provider) !== version) throw new WebsiteError(409, "credential_changed", "搜索凭据已变更，请重新提交。");
        return runtime!.lifetime.signal;
      });
      service.setWebsiteModelAccess(id => this.connections.get(id) ? this.connections.key(id) : store.getProviderCredential(id), (profile, context) => meter.search(profile, this.network.fetch, context), {
        assertEditable: id => this.connections.assertEditable(id), assertAllowed: profile => this.connections.assertAllowed(profile), fetch: this.network.fetch,
        discovery: profile => { const connection = this.connections.get(profile.id); return connection ? { ok: true, models: connection.enabled ? connection.models.map(item => item.modelId) : [], listSource: "provider" } : undefined; },
      });
      service.setProviderTransform((provider, profile) => runtime!.guard(meter.provider(this.options.physicalProvider?.(profile) ?? provider, profile), profile));
      service.setTokenUsageExternalSource({
        mode: "website",
        listPhysicalRequests: () => this.billing.requests({ userId: account.userId }) as import("../token-usage.js").WebsitePhysicalUsageRecord[],
        listPhysicalRequestsByRefs: (refs) => this.billing.requestsByRefs(account.userId, refs) as import("../token-usage.js").WebsitePhysicalUsageRecord[],
        getQuota: () => this.billing.view(account.userId),
      });
      service.setProviderProfilesChangedListener(() => {
        this.syncHasPersonalProvider(account.userId, store);
      });
      if (this.options.telemetry) {
        service.setResearchTaskTerminalListener((task) => {
          this.recordTaskTurnTelemetry(account.userId, store, task);
        });
        service.setTermPreviewTerminalListener((preview) => {
          this.recordTermPreviewTelemetry(account.userId, store, preview);
        });
        service.setDocumentExplanationTerminalListener((explanation) => {
          this.recordDocumentExplanationTelemetry(account.userId, store, explanation);
        });
      }
      await this.syncConnections(runtime);
      if (!this.connections.get("website-platform")) {
        const profile = store.getProviderProfile("website-platform");
        if (profile?.enabled) await store.saveProviderProfile({ ...profile, enabled: false, credentialConfigured: false, configurationVersion: profile.configurationVersion + 1 });
      }
      const personal = store.getProviderProfile("website-personal");
      if (personal?.model === "deepseek-v4-flash") {
        // Upgrade the old default without changing credentials or silently rerouting frozen tasks.
        await store.saveProviderProfile({ ...personal, model: WEBSITE_MODELS[0],
          configurationVersion: personal.configurationVersion + 1, updatedAt: new Date().toISOString() });
      }
      await service.restoreModelGateway();
      this.syncHasPersonalProvider(account.userId, store);
      this.accounts.requireActive(account.userId);
      if (this.closing || this.closingUsers.has(account.userId)) {
        throw new WebsiteError(503, "maintenance", "服务正在维护，请稍后重试。");
      }
      service.resumeBackgroundTasks();
      this.loaded.set(account.userId, runtime);
      runtime.touch();
      return runtime;
    } catch (error) {
      if (runtime) await runtime.close();
      else {
        await service?.shutdown();
        await service?.chatGptPlan.shutdown();
        searchDatabase?.close();
        store.close();
      }
      throw error;
    }
  }
  private async syncConnections(runtime: WebsiteUserRuntime): Promise<void> {
    let changedAny = false;
    const activeIds = new Set<string>();
    for (const connection of this.connections.list()) {
      activeIds.add(connection.id);
      const store = runtime.store;
      const existing = store.getProviderProfile(connection.id);
      const key = connection.id === "website-platform" ? "website_platform_version" : `platform_version:${connection.id}`;
      const changed = store.getSetting(key) !== connection.revision;
      if (existing && !changed && existing.managedBy === "platform" && existing.displayName === connection.displayName) continue;
      const now = new Date().toISOString();
      const openModelIds = connection.models.map(item => item.modelId);
      await store.saveProviderProfile({ id: connection.id, managedBy: "platform", providerId: connection.providerId, displayName: connection.displayName, baseUrl: connection.baseUrl,
        model: existing?.model && openModelIds.includes(existing.model) ? existing.model : connection.defaultModel,
        enabledModels: openModelIds,
        manualModels: [], enabled: connection.enabled, credentialConfigured: connection.credentialConfigured,
        configurationVersion: (existing?.configurationVersion ?? 0) + (changed ? 1 : 0), createdAt: existing?.createdAt ?? now, updatedAt: now });
      await store.saveSetting(key, connection.revision);
      await store.saveSetting("ai_consent", "true"); await store.saveSetting("ai_configured", "true"); changedAny = true;
    }
    // Remove deleted platform connections cleanly from user runtime stores.
    const translationRouteBefore = runtime.store.listModelPurposeRoutes().find((route) => route.purpose === "translation");
    for (const existing of runtime.store.listProviderProfiles()) {
      if (existing.managedBy === "platform" && !activeIds.has(existing.id)) {
        await runtime.store.deleteProviderProfile(existing.id);
        if (translationRouteBefore?.profileId === existing.id) {
          await runtime.store.saveSetting("translation_route_initialized", "");
        }
        changedAny = true;
      }
    }
    if (changedAny) await runtime.service.restoreModelGateway();
  }
  async setPersonalKey(userId: string, apiKey: string): Promise<void> {
    if (typeof apiKey !== "string" || !apiKey.trim()) throw new WebsiteError(400, "invalid_key", "请填写 API Key。");
    const runtime = await this.get(userId);
    await runtime.manage(async () => {
    const definition = DEFAULT_PROVIDER_REGISTRY.get("deepseek");
    const existing = runtime.store.getProviderProfile("website-personal");
    const now = new Date().toISOString();
    runtime.store.replaceProviderCredential({ id: "website-personal", providerId: "deepseek", displayName: "我的 DeepSeek",
      baseUrl: definition.defaultBaseUrl, model: WEBSITE_MODELS[0], enabled: true, credentialConfigured: true,
      enabledModels: [...WEBSITE_MODELS],
      manualModels: [...WEBSITE_MODELS],
      configurationVersion: (existing?.configurationVersion ?? 0) + 1, createdAt: existing?.createdAt ?? now, updatedAt: now }, apiKey.trim());
    await runtime.store.setModelPurposeRoute("chat", "website-personal", WEBSITE_MODELS[0]);
    await runtime.store.saveSetting("ai_configured", "true");
    await runtime.store.saveSetting("ai_consent", "true");
    await runtime.service.restoreModelGateway();
    this.syncHasPersonalProvider(userId, runtime.store);
    });
  }
  private syncHasPersonalProvider(userId: string, store: SqliteStore): void {
    const hasPersonal = store.listProviderProfiles().some(
      (profile) => profile.managedBy !== "platform" && !this.connections.get(profile.id) && profile.credentialConfigured === true,
    );
    this.accounts.setHasPersonalProvider(userId, hasPersonal);
  }
  private resolveTelemetryFundingSource(
    store: SqliteStore,
    physicalRows: Array<Record<string, any>>,
    profileId: string | undefined,
  ): TelemetryFundingSource {
    const physicalFunding = physicalRows.find((row) => typeof row.fundingSource === "string")?.fundingSource;
    if (physicalFunding === "platform" || physicalFunding === "personal" || physicalFunding === "subscription") {
      return physicalFunding;
    }
    if (profileId) {
      if (this.connections.get(profileId)) return "platform";
      const profile = store.getProviderProfile(profileId);
      if (profile?.providerId === "openai-codex-subscription" || profile?.providerId === "openai-chatgpt-plan") {
        return "subscription";
      }
      return "personal";
    }
    return "unknown";
  }
  private recordTaskTurnTelemetry(userId: string, store: SqliteStore, task: ResearchTaskRecord): void {
    const telemetry = this.options.telemetry;
    if (!telemetry) return;
    const inputMessage = store.getResearchMessage(task.inputMessageId);
    const outputMessage = store.getResearchMessage(task.outputMessageId);
    if (!inputMessage || inputMessage.isInheritedPrefix) return;

    const attempt = task.generationAttempt ?? 1;
    const physicalRows = this.billing.requestsByRefs(userId, {
      workflowRunIds: [task.id],
      physicalRequestIds: [],
    }) as Array<Record<string, any>>;

    // 重新生成（attempt > 1）时，inputMessage.submittedAt 与 task.createdAt 保留首轮时间，必须改用本轮 startedAt 避免延迟失真误标 slow。
    const attemptStartIso = attempt > 1
      ? (task.startedAt ?? task.updatedAt ?? task.createdAt)
      : (inputMessage.submittedAt ?? task.createdAt);
    const attemptStartMs = Date.parse(attemptStartIso);
    const attemptPhysicalRows = attempt > 1 && Number.isFinite(attemptStartMs)
      ? physicalRows.filter((row) => typeof row.createdAt === "string" && Date.parse(row.createdAt) >= attemptStartMs - 1_000)
      : physicalRows;
    const scopedPhysicalRows = attemptPhysicalRows.length > 0 ? attemptPhysicalRows : physicalRows;

    const firstByteAt = scopedPhysicalRows
      .map((row) => (typeof row.firstByteAt === "string" ? row.firstByteAt : null))
      .filter((v): v is string => Boolean(v))
      .sort()[0] ?? null;

    const profileId = task.executionIntent?.model.connectionId ?? task.executionIntent?.model.providerProfileId;
    const fundingSource = this.resolveTelemetryFundingSource(store, scopedPhysicalRows, profileId);

    const quotaStopped = task.completionMetadata?.quotaStopped === true;
    const status: TelemetryTurnStatus = quotaStopped
      ? "quota_stopped"
      : task.status === "failed"
        ? "failed"
        : task.status === "stopped"
          ? "stopped"
          : "completed";
    const purpose = outputMessage?.termPreviewId ? "term_preview" : "direct_chat";
    const model = task.executionIntent?.model.model ?? task.model ?? "unknown";
    const submittedAt = attemptStartIso;
    const completedAt = task.completedAt ?? task.updatedAt;
    const responseText = outputMessage?.content ?? "";
    const toolsDegraded = Boolean(outputMessage?.toolsDegradedNotice);

    const resolvedNodeId = task.nodeId ?? task.sessionId;
    const sessionRec = store.getResearchSession(task.sessionId);
    const nodeRec = store.getResearchNode(resolvedNodeId);

    telemetry.recordTurn({
      id: `${task.id}:${attempt}`,
      userId,
      sessionId: task.sessionId,
      nodeId: resolvedNodeId,
      taskId: task.id,
      generationAttempt: attempt,
      purpose,
      fundingSource,
      model,
      submittedAt,
      firstByteAt,
      completedAt,
      status,
      promptText: inputMessage.content ?? "",
      responseText,
      isStopped: task.status === "stopped",
      isRegenerated: attempt > 1,
      isQuotaStopped: quotaStopped,
      isFailed: task.status === "failed",
      isToolsDegraded: toolsDegraded,
      sessionTitle: sessionRec?.title ?? null,
      nodeTitle: nodeRec?.displayName ?? null,
      nodeKind: nodeRec?.nodeKind ?? (resolvedNodeId === task.sessionId ? "root" : null),
      parentNodeId: nodeRec?.parentNodeId ?? null,
      sourceMessageId: task.outputMessageId ?? null,
    });

    telemetry.recordDailyActive(userId, submittedAt);
    telemetry.recordEvent({
      id: `ev:${purpose}:${task.id}:${attempt}`,
      userId,
      eventType: purpose === "term_preview" ? "term_preview" : "direct_chat",
      occurredAt: submittedAt,
    });

    const usedWebSearch = Boolean(
      outputMessage?.webSearch?.calls?.length
      || outputMessage?.nativeWebSearch?.calls?.length
      || store.listMessageProcessSteps(task.outputMessageId, attempt).some((step) => step.kind === "tool_call" && step.toolName === "web_search"),
    );
    if (usedWebSearch) {
      telemetry.recordEvent({
        id: `ev:web_search:${task.id}:${attempt}`,
        userId,
        eventType: "web_search",
        occurredAt: completedAt,
      });
    }

    if (/(?:^|\n)```(?:viz|mermaid)\b/i.test(responseText)) {
      telemetry.recordEvent({
        id: `ev:visualization:${task.id}:${attempt}`,
        userId,
        eventType: "visualization",
        occurredAt: completedAt,
      });
    }
  }
  private recordTermPreviewTelemetry(userId: string, store: SqliteStore, preview: ResearchTermPreviewRecord): void {
    const telemetry = this.options.telemetry;
    if (!telemetry) return;
    const attempt = preview.generationAttempt ?? 1;
    const physicalRows = this.billing.requestsByRefs(userId, {
      workflowRunIds: [preview.id],
      physicalRequestIds: [],
    }) as Array<Record<string, any>>;
    const submittedAt = attempt > 1 ? (preview.startedAt ?? preview.updatedAt) : (preview.startedAt ?? preview.createdAt);
    const completedAt = preview.completedAt ?? preview.updatedAt;
    const firstByteAt = physicalRows
      .map((row) => (typeof row.firstByteAt === "string" ? row.firstByteAt : null))
      .filter((v): v is string => Boolean(v))
      .sort()[0] ?? null;
    const profileId = preview.executionIntent?.model.connectionId ?? preview.executionIntent?.model.providerProfileId;
    const fundingSource = this.resolveTelemetryFundingSource(store, physicalRows, profileId);
    const quotaStopped = preview.completionMetadata?.quotaStopped === true;
    const status: TelemetryTurnStatus = quotaStopped
      ? "quota_stopped"
      : preview.status === "failed"
        ? "failed"
        : "completed";
    const promptText = preview.answerInput?.question?.trim() || preview.marker?.text || "";
    const responseText = preview.content ?? "";
    const model = preview.executionIntent?.model.model ?? preview.model ?? "unknown";

    const sessionRec = store.getResearchSession(preview.sessionId);
    const nodeRec = store.getResearchNode(preview.nodeId);

    telemetry.recordTurn({
      id: `${preview.id}:${attempt}`,
      userId,
      sessionId: preview.sessionId,
      nodeId: preview.nodeId,
      taskId: preview.id,
      generationAttempt: attempt,
      purpose: "term_preview",
      fundingSource,
      model,
      submittedAt,
      firstByteAt,
      completedAt,
      status,
      promptText,
      responseText,
      isStopped: false,
      isRegenerated: attempt > 1,
      isQuotaStopped: quotaStopped,
      isFailed: preview.status === "failed",
      sessionTitle: sessionRec?.title ?? null,
      nodeTitle: nodeRec?.displayName ?? null,
      nodeKind: nodeRec?.nodeKind ?? null,
      parentNodeId: nodeRec?.parentNodeId ?? null,
      sourceMessageId: preview.messageId ?? null,
      markerText: preview.marker?.text ?? null,
    });
    telemetry.recordDailyActive(userId, submittedAt);
    telemetry.recordEvent({
      id: `ev:term_preview:${preview.id}:${attempt}`,
      userId,
      eventType: "term_preview",
      occurredAt: submittedAt,
    });
  }
  private recordDocumentExplanationTelemetry(userId: string, store: SqliteStore, explanation: ResearchDocumentExplanationRecord): void {
    const telemetry = this.options.telemetry;
    if (!telemetry) return;
    const physicalRows = this.billing.requestsByRefs(userId, {
      workflowRunIds: [explanation.id],
      physicalRequestIds: [],
    }) as Array<Record<string, any>>;
    const submittedAt = explanation.startedAt ?? explanation.createdAt;
    const completedAt = explanation.completedAt ?? explanation.updatedAt;
    const firstByteAt = physicalRows
      .map((row) => (typeof row.firstByteAt === "string" ? row.firstByteAt : null))
      .filter((v): v is string => Boolean(v))
      .sort()[0] ?? null;
    const profileId = explanation.executionIntent?.model.connectionId
      ?? explanation.executionIntent?.model.providerProfileId
      ?? explanation.model?.connectionId
      ?? explanation.model?.providerProfileId;
    const fundingSource = this.resolveTelemetryFundingSource(store, physicalRows, profileId);
    const quotaStopped = explanation.completionMetadata?.quotaStopped === true;
    const status: TelemetryTurnStatus = quotaStopped
      ? "quota_stopped"
      : explanation.status === "failed"
        ? "failed"
        : "completed";
    const promptText = explanation.marker?.text ?? "";
    const responseText = explanation.content ?? "";
    const model = explanation.executionIntent?.model.model ?? explanation.model?.model ?? "unknown";

    const sessionRec = store.getResearchSession(explanation.sessionId);
    const nodeRec = store.getResearchNode(explanation.nodeId);

    telemetry.recordTurn({
      id: `${explanation.id}:1`,
      userId,
      sessionId: explanation.sessionId,
      nodeId: explanation.nodeId,
      taskId: explanation.id,
      generationAttempt: 1,
      purpose: "document_explanation",
      fundingSource,
      model,
      submittedAt,
      firstByteAt,
      completedAt,
      status,
      promptText,
      responseText,
      isStopped: false,
      isQuotaStopped: quotaStopped,
      isFailed: explanation.status === "failed",
      sessionTitle: sessionRec?.title ?? null,
      nodeTitle: nodeRec?.displayName ?? null,
      nodeKind: nodeRec?.nodeKind ?? null,
      parentNodeId: nodeRec?.parentNodeId ?? null,
      markerText: explanation.marker?.text ?? null,
    });
    telemetry.recordDailyActive(userId, submittedAt);
    telemetry.recordEvent({
      id: `ev:document_explanation:${explanation.id}`,
      userId,
      eventType: "term_preview",
      occurredAt: submittedAt,
    });
  }
  async backfillHasPersonalProviderOnce(): Promise<void> {
    const markerKey = "backfilled_has_personal_provider_v1";
    const existing = this.accounts.database.prepare("SELECT value FROM website_settings WHERE key = ?").get(markerKey) as { value: string } | undefined;
    if (existing) return;
    let failedCount = 0;
    for (const account of this.accounts.list()) {
      const dbPath = defaultDataPaths(this.directory(account)).database;
      if (!(await access(dbPath).then(() => true, () => false))) continue;
      let db: DatabaseSync | undefined;
      try {
        db = new DatabaseSync(dbPath, { readOnly: true, timeout: 3000 });
        db.exec("PRAGMA cache_size = -1000; PRAGMA mmap_size = 0;");
        const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='provider_profiles'").get();
        if (!table) continue;
        const rows = db.prepare("SELECT record_json FROM provider_profiles").all() as Array<{ record_json: string }>;
        const hasPersonal = rows.some((row) => {
          try {
            const parsed = JSON.parse(row.record_json) as { id?: unknown; managedBy?: unknown; credentialConfigured?: unknown };
            const id = typeof parsed.id === "string" ? parsed.id : "";
            return parsed.managedBy !== "platform" && !this.connections.get(id) && parsed.credentialConfigured === true;
          } catch {
            return false;
          }
        });
        if (hasPersonal) this.accounts.setHasPersonalProvider(account.userId, true);
      } catch (error) {
        failedCount += 1;
        console.warn("Skipping has_personal_provider backfill for account", {
          userId: account.userId,
          code: (error as { code?: string })?.code ?? "unknown",
        });
      } finally {
        try {
          db?.close();
        } catch {
          // Ignore close errors after corrupt or locked handle.
        }
      }
    }
    if (failedCount === 0) {
      this.accounts.database.prepare("INSERT OR IGNORE INTO website_settings VALUES (?, '1')").run(markerKey);
    }
  }
  async hasPendingRecoveryWork(account: WebsiteAccount): Promise<boolean> {
    const dbPath = defaultDataPaths(this.directory(account)).database;
    if (!(await access(dbPath).then(() => true, () => false))) return false;
    const walStat = await stat(`${dbPath}-wal`).catch(() => undefined);
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true, timeout: 3000 });
      db.exec("PRAGMA cache_size = -1000; PRAGMA mmap_size = 0;");
      const tables = new Set(
        (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>)
          .map((row) => row.name),
      );
      const checks: Array<[string, string]> = [
        ["research_tasks", "SELECT 1 FROM research_tasks WHERE status IN ('queued', 'running', 'streaming') LIMIT 1"],
        ["research_import_tasks", "SELECT 1 FROM research_import_tasks WHERE status IN ('queued', 'running') LIMIT 1"],
        ["research_document_translation_tasks", "SELECT 1 FROM research_document_translation_tasks WHERE status IN ('queued', 'running') LIMIT 1"],
        ["research_document_marker_tasks", "SELECT 1 FROM research_document_marker_tasks WHERE status IN ('queued', 'running') LIMIT 1"],
        ["research_document_explanations", "SELECT 1 FROM research_document_explanations WHERE status IN ('queued', 'running') OR json_extract(record_json, '$.expanding.status') IN ('queued', 'running') LIMIT 1"],
        ["research_term_previews", "SELECT 1 FROM research_term_previews WHERE status IN ('queued', 'running') OR json_extract(record_json, '$.expanding.status') IN ('queued', 'running') LIMIT 1"],
        ["research_term_marker_tasks", "SELECT 1 FROM research_term_marker_tasks WHERE status IN ('queued', 'running') LIMIT 1"],
        ["memory_tasks", "SELECT 1 FROM memory_tasks WHERE status IN ('queued', 'running') LIMIT 1"],
      ];
      for (const [table, sql] of checks) {
        if (tables.has(table) && db.prepare(sql).get() !== undefined) return true;
      }
      return false;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const errcode = (error as { errcode?: number })?.errcode;
      const needsWalRecovery =
        (walStat !== undefined && walStat.size > 0)
        || /readonly|recovery/i.test(msg)
        || (typeof errcode === "number" && (errcode & 0xff) === 8);
      if (needsWalRecovery) {
        // 非正常退出后存在未 checkpoint 的 WAL：转为读写打开以完成 WAL 恢复与待续任务扫描。
        return true;
      }
      console.warn("Skipping startup recovery scan for account", {
        userId: account.userId,
        code: (error as { code?: string })?.code ?? "unknown",
      });
      return false;
    } finally {
      try {
        db?.close();
      } catch {
        // Ignore close errors after corrupt or locked handle.
      }
    }
  }
  async recoverPendingAccounts(options: { concurrency?: number } = {}): Promise<number> {
    if (this.closing) return 0;
    const activeAccounts = this.accounts.list().filter((account) => account.status === "active");
    const pendingAccounts: WebsiteAccount[] = [];
    for (const account of activeAccounts) {
      if (this.closing) break;
      if (await this.hasPendingRecoveryWork(account)) {
        pendingAccounts.push(account);
      }
    }
    if (!pendingAccounts.length || this.closing) return 0;
    const concurrency = Math.max(1, Math.floor(options.concurrency ?? DEFAULT_RECOVERY_CONCURRENCY));
    const workerCount = Math.min(concurrency, pendingAccounts.length);
    let cursor = 0;
    let recovered = 0;
    await Promise.all(Array.from({ length: workerCount }, async () => {
      while (!this.closing && cursor < pendingAccounts.length) {
        const account = pendingAccounts[cursor++]!;
        try {
          await this.get(account.userId);
          recovered += 1;
        } catch (error) {
          if (this.closing) break;
          console.warn("Skipping failed startup recovery for account", {
            userId: account.userId,
            code: (error as { code?: string })?.code ?? "unknown",
          });
        }
      }
    }));
    return recovered;
  }
  async hasExpiredTrash(account: WebsiteAccount, cutoffIso: string): Promise<boolean> {
    const loadedRuntime = this.loaded.get(account.userId);
    if (loadedRuntime) {
      return loadedRuntime.store.listTrashedResearchSessions().some((session) => Boolean(session.trashedAt && session.trashedAt <= cutoffIso));
    }
    const dbPath = defaultDataPaths(this.directory(account)).database;
    if (!(await access(dbPath).then(() => true, () => false))) return false;
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true, timeout: 3000 });
      db.exec("PRAGMA cache_size = -1000; PRAGMA mmap_size = 0;");
      const hasTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'research_sessions' LIMIT 1").get();
      if (!hasTable) return false;
      const hit = db.prepare(
        "SELECT 1 FROM research_sessions WHERE json_extract(record_json, '$.trashedAt') IS NOT NULL AND json_extract(record_json, '$.trashedAt') <= ? LIMIT 1",
      ).get(cutoffIso);
      return hit !== undefined;
    } catch (error) {
      console.warn("Skipping expired trash scan for account", {
        userId: account.userId,
        code: (error as { code?: string })?.code ?? "unknown",
      });
      return false;
    } finally {
      try {
        db?.close();
      } catch {
        // Ignore close errors.
      }
    }
  }
  async evictIdle(protectUserId?: string): Promise<number> {
    while (this.activeEviction) {
      await this.activeEviction.catch(() => undefined);
    }
    if (this.closing) return 0;
    const task = this.runEviction(protectUserId).finally(() => {
      if (this.activeEviction === task) this.activeEviction = undefined;
    });
    this.activeEviction = task;
    return task;
  }
  private async runEviction(protectUserId?: string): Promise<number> {
    if (this.closing) return 0;
    const now = Date.now();
    const candidates = [...this.loaded.entries()]
      .filter(([userId, runtime]) => userId !== protectUserId && (this.inGet.get(userId) ?? 0) === 0 && runtime.isIdle());
    const snapshotAccessOrder = new Map(candidates.map(([userId, runtime]) => [userId, runtime.accessOrder]));
    const toEvict = new Set<string>();
    const ttlEvict = new Set<string>();
    if (this.idleTtlMs > 0) {
      for (const [userId, runtime] of candidates) {
        if (now - runtime.lastAccessTime >= this.idleTtlMs) {
          ttlEvict.add(userId);
          toEvict.add(userId);
        }
      }
    }
    if (this.loaded.size - toEvict.size > this.maxActiveRuntimes) {
      const remaining = candidates
        .filter(([userId]) => !toEvict.has(userId))
        .sort((a, b) => a[1].accessOrder - b[1].accessOrder);
      let over = this.loaded.size - toEvict.size - this.maxActiveRuntimes;
      for (const [userId] of remaining) {
        if (over <= 0) break;
        toEvict.add(userId);
        over -= 1;
      }
    }
    let evicted = 0;
    for (const userId of toEvict) {
      if (this.closing) break;
      if (userId === protectUserId) continue;
      if ((this.inGet.get(userId) ?? 0) > 0) continue;
      const runtime = this.loaded.get(userId);
      if (!runtime?.isIdle()) continue;
      // 若在等待前一个用户 closeUser 期间该用户被新请求触碰（accessOrder 增长），立即跳过避免并发驱逐误报 503。
      if (runtime.accessOrder !== snapshotAccessOrder.get(userId)) continue;
      const stillExpired = ttlEvict.has(userId) && this.idleTtlMs > 0 && (Date.now() - runtime.lastAccessTime >= this.idleTtlMs);
      const stillOverLimit = this.loaded.size > this.maxActiveRuntimes;
      if (!stillExpired && !stillOverLimit) continue;
      await this.closeUser(userId);
      evicted += 1;
    }
    return evicted;
  }
  async closeUser(userId: string, reason: PhysicalAbortReasonCode = "server_shutdown"): Promise<void> {
    const existingClose = this.closingUsers.get(userId);
    const pending = this.runtimes.get(userId);
    const loadedRuntime = this.loaded.get(userId);
    if (!pending && !loadedRuntime) {
      await existingClose?.catch(() => undefined);
      return;
    }
    this.runtimes.delete(userId);
    this.loaded.delete(userId);
    const closeTask = (async () => {
      if (existingClose) await existingClose.catch(() => undefined);
      const runtime = loadedRuntime ?? await pending!.catch(() => undefined);
      if (runtime) {
        if (this.loaded.get(userId) === runtime) this.loaded.delete(userId);
        await runtime.close(reason);
      }
    })().finally(() => {
      if (this.closingUsers.get(userId) === closeTask) this.closingUsers.delete(userId);
    });
    this.closingUsers.set(userId, closeTask);
    await closeTask;
  }
  async removeUser(account: WebsiteAccount): Promise<void> {
    await this.closeUser(account.userId, "account_disabled");
    const directory = this.directory(account);
    const info = await lstat(directory).catch(() => undefined);
    if (info?.isSymbolicLink()) throw new Error("Refusing to delete a linked account directory");
    await rm(directory, { recursive: true, force: true });
  }
  async close(): Promise<void> {
    this.closing = true;
    if (this.evictionTimer) {
      clearInterval(this.evictionTimer);
      this.evictionTimer = undefined;
    }
    await this.activeEviction?.catch(() => undefined);
    const ids = new Set([...this.runtimes.keys(), ...this.loaded.keys()]);
    await Promise.allSettled([...ids].map((id) => this.closeUser(id, "server_shutdown")));
    await Promise.allSettled([...this.closingUsers.values()]);
    await this.network.close();
  }
}
