import { rm } from "node:fs/promises";
import { join } from "node:path";
import { createChatGptPlanTransport } from "./chatgpt-plan-transport.js";
import type { ChatGptPlanAuthorizationView, ChatGptPlanConnectionView, ChatGptPlanModelView } from "@clew/capture-contracts";
import type { SubscriptionStorage } from "./codex-subscription-connection.js";
import {
  ChatGptPlanHttpError,
  listChatGptPlanModels,
  loadChatGptPlanCredentials,
  loadChatGptPlanRegistration,
  loadOrCreateChatGptPlanHostId,
  refreshChatGptPlanCredentials,
  saveChatGptPlanCredentials,
  saveChatGptPlanRegistration,
  startChatGptPlanAuthorization,
  type ChatGptPlanAuthorizationSession,
  type ChatGptPlanCredentials,
  type ChatGptPlanRegistration,
} from "@clew/model-gateway";

export class ChatGptPlanConnectionError extends Error {}

const REFRESH_BUFFER_MS = 60_000;
const MANUAL_AUTHORIZATION_TTL_MS = 10 * 60_000;

/** One local subscription registration. No credential-returning HTTP surface. */
export class ChatGptPlanConnection {
  private credentials?: ChatGptPlanCredentials;
  private registration?: ChatGptPlanRegistration;
  private tokenRejected = false;
  private state: ChatGptPlanConnectionView["status"] = "disconnected";
  private message?: string;
  private session?: ChatGptPlanAuthorizationSession;
  private authorizationAttempt = 0;
  private authorizationSession?: string;
  private authorizationExpiresAt = 0;
  private writes: Promise<unknown> = Promise.resolve();
  private initialized?: Promise<void>;
  private revision = 0;
  readonly credentialPath: string;
  readonly fetchImpl: typeof fetch;
  private readonly closeTransport: () => Promise<void>;

  constructor(
    private readonly root: string,
    private readonly registrationChanged: (configured: boolean) => Promise<void>,
    private readonly options: { fetchImpl?: typeof fetch; storage?: SubscriptionStorage; manualCallback?: boolean } = {},
  ) {
    this.credentialPath = join(root, "credentials.json");
    const transport = options.fetchImpl ? { fetchImpl: options.fetchImpl, close: async () => {} } : createChatGptPlanTransport();
    this.fetchImpl = transport.fetchImpl;
    this.closeTransport = transport.close;
  }

  get generation(): number { return this.revision; }

  initialize(): Promise<void> {
    return this.initialized ??= (async () => {
      try {
        if (this.options.storage) {
          const value = await this.options.storage.load("chatgpt-plan") as { channel: string; credentials?: ChatGptPlanCredentials; registration?: ChatGptPlanRegistration } | undefined;
          if (value && value.channel !== "chatgpt_plan") throw new Error("Invalid subscription channel");
          this.credentials = value?.credentials;
          this.registration = this.credentials ? registrationFrom(this.credentials) : value?.registration;
        } else {
          this.credentials = await loadChatGptPlanCredentials(this.credentialPath);
          this.registration = this.credentials ? registrationFrom(this.credentials) : await loadChatGptPlanRegistration(join(this.root, "registration.json"));
        }
        this.tokenRejected = !this.credentials && Boolean(this.registration);
        this.state = this.credentials ? "connected" : this.registration ? "reauthorization_required" : "disconnected";
      } catch {
        this.state = "reauthorization_required";
        this.message = "本地 ChatGPT 授权无法读取，请重新连接。";
      }
    })();
  }

  async view(): Promise<ChatGptPlanConnectionView> {
    await this.initialize();
    return {
      status: this.state,
      configured: Boolean(this.credentials),
      ...(this.registration?.email ? { email: this.registration.email } : {}),
      ...(this.message ? { message: this.message } : {}),
    };
  }

  private serialize<T>(action: () => Promise<T>): Promise<T> {
    const next = this.writes.then(action, action);
    this.writes = next.catch(() => undefined);
    return next;
  }

  async start(sessionId?: string): Promise<ChatGptPlanAuthorizationView> {
    await this.initialize();
    if (this.state === "connecting") {
      if (this.authorizationExpiresAt > 0 && Date.now() >= this.authorizationExpiresAt) {
        await this.cancel();
      } else {
        throw new ChatGptPlanConnectionError("正在等待 ChatGPT 授权，请先完成或取消。");
      }
    }
    const attempt = ++this.authorizationAttempt;
    this.authorizationSession = sessionId;
    this.authorizationExpiresAt = Date.now() + MANUAL_AUTHORIZATION_TTL_MS;
    this.state = "connecting";
    this.message = "请在 ChatGPT 页面完成授权，然后返回 Clew。";
    try {
      const extAgentHostId = this.registration?.extAgentHostId ?? await loadOrCreateChatGptPlanHostId(join(this.root, "host.json"));
      const session = await startChatGptPlanAuthorization({
        agentName: "Clew", extAgentHostId, previous: this.registration, fetchImpl: this.fetchImpl, manualCallback: this.options.manualCallback,
      });
      // A cancellation may arrive while OIDC discovery is still in progress.
      session.waitForCredentials.catch(() => undefined);
      if (attempt !== this.authorizationAttempt) {
        await session.cancel();
        throw new Error("ChatGPT 授权已取消。");
      }
      this.session = session;
      void session.waitForCredentials.then(
        (credentials) => this.serialize(async () => {
          if (attempt !== this.authorizationAttempt) return;
          await this.install(credentials, attempt);
          this.session = undefined;
          this.authorizationExpiresAt = 0;
        }),
        () => {
          if (attempt !== this.authorizationAttempt) return;
          this.session = undefined;
          this.authorizationExpiresAt = 0;
          this.state = "failed";
          this.message = "ChatGPT 授权未完成或已被拒绝，请重新连接。";
        },
      ).catch(() => {
        if (attempt !== this.authorizationAttempt) return;
        this.authorizationExpiresAt = 0;
        this.state = "failed";
        this.message = "无法保存 ChatGPT 本地连接，请重新连接。";
      });
      return { authorizationUrl: session.authorizationUrl, connection: await this.view() };
    } catch (cause) {
      if (attempt === this.authorizationAttempt) {
        this.authorizationExpiresAt = 0;
        this.state = "failed";
        this.message = "无法打开 ChatGPT 授权，请检查网络后重试。";
      }
      throw new ChatGptPlanConnectionError(this.message ?? "ChatGPT 授权已取消。", { cause });
    }
  }
  async complete(callbackUrl: string, sessionId: string): Promise<ChatGptPlanConnectionView> {
    if (!this.session || this.authorizationSession !== sessionId) throw new ChatGptPlanConnectionError("授权事务不属于当前会话。");
    if (this.authorizationExpiresAt > 0 && Date.now() >= this.authorizationExpiresAt) {
      await this.cancel();
      throw new ChatGptPlanConnectionError("本次 ChatGPT 授权已过期，请重新开始连接。");
    }
    try { await this.session.complete(callbackUrl); await this.writes; return this.view(); }
    catch { throw new ChatGptPlanConnectionError("回调未完成，请检查地址、授权状态后重试。"); }
  }
  async invalidateSession(sessionId: string): Promise<void> { if (this.authorizationSession === sessionId) await this.cancel(); }
  async cancelAuthorization(sessionId: string): Promise<ChatGptPlanConnectionView> {
    if (this.session && this.authorizationSession !== sessionId) throw new ChatGptPlanConnectionError("授权事务不属于当前会话。");
    return this.cancel();
  }

  async cancel(): Promise<ChatGptPlanConnectionView> {
    await this.initialize();
    ++this.authorizationAttempt;
    const session = this.session;
    this.session = undefined;
    this.authorizationExpiresAt = 0;
    await session?.cancel();
    this.state = this.tokenRejected ? "reauthorization_required" : this.credentials ? "connected" : "cancelled";
    this.message = "已取消本次授权。";
    return this.view();
  }

  async disconnect(): Promise<ChatGptPlanConnectionView> {
    await this.cancel();
    ++this.revision;
    return this.serialize(async () => {
      await rm(this.credentialPath, { force: true });
      await rm(join(this.root, "registration.json"), { force: true });
      await rm(join(this.root, "import-pending.json"), { force: true });
      await this.options.storage?.save("chatgpt-plan", { channel: "chatgpt_plan" });
      this.credentials = undefined;
      this.registration = undefined;
      this.tokenRejected = false;
      this.state = "disconnected";
      this.message = "已断开 Clew 的本地连接，ChatGPT 订阅仍然保留。";
      await this.registrationChanged(false);
      return this.view();
    });
  }

  private async install(credentials: ChatGptPlanCredentials, attempt?: number): Promise<void> {
    const before = this.credentials;
    await this.saveCredentials(credentials);
    if (attempt !== undefined && attempt !== this.authorizationAttempt) {
      if (before) await this.saveCredentials(before);
      else if (this.options.storage) await this.options.storage.save("chatgpt-plan", { channel: "chatgpt_plan" });
      else await rm(this.credentialPath, { force: true });
      throw new ChatGptPlanConnectionError("授权已取消。");
    }
    ++this.revision;
    if (!this.options.storage) await saveChatGptPlanRegistration(join(this.root, "registration.json"), credentials);
    this.credentials = credentials;
    this.registration = registrationFrom(credentials);
    this.tokenRejected = false;
    this.state = "connected";
    this.message = undefined;
    await this.registrationChanged(true);
  }
  private async saveCredentials(credentials: ChatGptPlanCredentials): Promise<void> {
    if (this.options.storage) await this.options.storage.save("chatgpt-plan", { channel: "chatgpt_plan", credentials });
    else await saveChatGptPlanCredentials(this.credentialPath, credentials);
  }

  /** Explicit offline CLI import; the source path and token never enter an HTTP request. */
  async importFromFile(source: string): Promise<void> {
    await this.initialize();
    await this.serialize(async () => {
      let credentials = await loadChatGptPlanCredentials(source);
      if (!credentials) throw new Error("没有可导入的 ChatGPT 本地授权。 ");
      const pendingPath = join(this.root, "import-pending.json");
      const pending = await loadChatGptPlanCredentials(pendingPath);
      if (pending && pending.issuer === credentials.issuer && pending.subject === credentials.subject && pending.clientId === credentials.clientId) credentials = pending;
      if (Date.parse(credentials.expiresAt) <= Date.now()) credentials = await refreshChatGptPlanCredentials(credentials, { fetchImpl: this.fetchImpl });
      // A rotated refresh token must survive even if the following catalog call fails.
      await saveChatGptPlanCredentials(pendingPath, credentials);
      // Verify the actual account permission before installing an imported registration.
      await listChatGptPlanModels(credentials.accessToken, { fetchImpl: this.fetchImpl });
      await this.install(credentials);
      await rm(pendingPath, { force: true });
    });
  }

  async accessToken(expectedGeneration: number): Promise<string> {
    await this.initialize();
    return this.serialize(async () => {
      if (this.tokenRejected) throw new ChatGptPlanConnectionError("ChatGPT 授权已失效，请在模型设置中重新连接。");
      if (expectedGeneration !== this.revision || !this.credentials) throw new ChatGptPlanConnectionError("ChatGPT 本地连接已变更或未连接，请在模型设置中连接后提交。");
      if (Date.parse(this.credentials.expiresAt) <= Date.now() + REFRESH_BUFFER_MS) {
        return this.refreshLocked(expectedGeneration);
      }
      return this.credentials.accessToken;
    });
  }

  async forceRefreshIfAccessToken(expectedGeneration: number, failedAccessToken: string): Promise<string> {
    await this.initialize();
    return this.serialize(async () => {
      if (this.tokenRejected) throw new ChatGptPlanConnectionError("ChatGPT 授权已失效，请在模型设置中重新连接。");
      if (expectedGeneration !== this.revision || !this.credentials) throw new ChatGptPlanConnectionError("ChatGPT 本地连接已变更或未连接，请在模型设置中连接后提交。");
      if (this.credentials.accessToken !== failedAccessToken) return this.credentials.accessToken;
      return this.refreshLocked(expectedGeneration);
    });
  }

  private async refreshLocked(expectedGeneration: number): Promise<string> {
    try {
      const refreshed = await refreshChatGptPlanCredentials(this.credentials!, { fetchImpl: this.fetchImpl });
      if (expectedGeneration !== this.revision) throw new Error("connection_changed");
      await this.saveCredentials(refreshed);
      if (expectedGeneration !== this.revision) throw new Error("connection_changed");
      this.credentials = refreshed;
      return refreshed.accessToken;
    } catch (error) {
      if (expectedGeneration !== this.revision) throw new Error("ChatGPT 本地连接已变更。");
      const rejected = error instanceof ChatGptPlanHttpError && (error.status === 401 || ["invalid_grant", "invalid_refresh_token", "token_expired", "refresh_token_expired", "refresh_token_invalidated", "refresh_token_reused"].includes(error.code ?? ""));
      if (rejected) this.authenticationFailed();
      throw new ChatGptPlanConnectionError(rejected
        ? "ChatGPT 授权已失效，请在模型设置中重新连接。"
        : "ChatGPT 授权刷新失败，请检查网络后重试。");
    }
  }

  authenticationFailed(): void {
    if (this.tokenRejected) return;
    this.tokenRejected = true;
    ++this.revision;
    this.credentials = undefined;
    this.state = "reauthorization_required";
    this.message = "ChatGPT 授权已失效，请重新连接。";
    void this.serialize(async () => {
      // Keep only the verified registration, so reauthorization reuses its client.
      if (this.options.storage) await this.options.storage.save("chatgpt-plan", { channel: "chatgpt_plan", registration: this.registration });
      else if (this.registration) await saveChatGptPlanRegistration(join(this.root, "registration.json"), this.registration);
      await rm(this.credentialPath, { force: true });
      await this.registrationChanged(false);
    }).catch(() => undefined);
  }

  async models(): Promise<ChatGptPlanModelView[]> {
    await this.initialize();
    const generation = this.revision;
    const accessToken = await this.accessToken(generation);
    try {
      const models = await listChatGptPlanModels(accessToken, { fetchImpl: this.fetchImpl });
      if (generation !== this.revision) throw new Error("connection_changed");
      return models;
    } catch (error) {
      if (generation === this.revision && error instanceof ChatGptPlanHttpError && error.status === 401) {
        const refreshedToken = await this.forceRefreshIfAccessToken(generation, accessToken);
        try {
          const models = await listChatGptPlanModels(refreshedToken, { fetchImpl: this.fetchImpl });
          if (generation !== this.revision) throw new Error("connection_changed");
          return models;
        } catch (retryError) {
          if (generation === this.revision && retryError instanceof ChatGptPlanHttpError && retryError.status === 401) {
            this.authenticationFailed();
          }
          throw new ChatGptPlanConnectionError(this.state === "reauthorization_required"
            ? "ChatGPT 授权已失效，请重新连接。"
            : "无法获取 ChatGPT 账号的可用模型，请稍后重试。");
        }
      }
      throw new ChatGptPlanConnectionError(this.state === "reauthorization_required"
        ? "ChatGPT 授权已失效，请重新连接。"
        : "无法获取 ChatGPT 账号的可用模型，请稍后重试。");
    }
  }

  async shutdown(): Promise<void> {
    ++this.authorizationAttempt;
    await this.session?.cancel();
    await this.writes;
    await this.closeTransport();
  }
}

function registrationFrom(value: ChatGptPlanCredentials): ChatGptPlanRegistration {
  const { issuer, subject, clientId, extAgentHostId, email } = value;
  return { issuer, subject, clientId, extAgentHostId, ...(email ? { email } : {}) };
}
