import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { ChatGptPlanConnectionView, ChatGptPlanModelView } from "@clew/capture-contracts";
import { CODEX_CLIENT_ID, CODEX_ISSUER, CODEX_REDIRECT_URI, CodexProtocolError, codexTokens, listCodexModels, type CodexCredentials } from "@clew/model-gateway";
import { createChatGptPlanTransport } from "./chatgpt-plan-transport.js";

export interface SubscriptionStorage {
  load(channel: string): Promise<unknown>;
  save(channel: string, value: unknown): Promise<void>;
}
type Stored = { generation: number; credentials?: CodexCredentials };
const REFRESH_BUFFER_MS = 60_000;
interface Authorization {
  id: string; session: string; generation: number; state: string; verifier: string; nonce?: string;
  consumed: boolean; controller: AbortController;
  polling?: Promise<{ pending: boolean; intervalMs?: number; connection: ChatGptPlanConnectionView }>;
  device?: { id: string; code: string; interval: number; expiresAt: number; nextPollAt: number };
}
export class CodexSubscriptionConnection {
  private stored: Stored = { generation: 0 };
  private initialized?: Promise<void>;
  private attempt?: Authorization;
  private tokenRejected = false;
  private state: ChatGptPlanConnectionView["status"] = "disconnected";
  private writes: Promise<unknown> = Promise.resolve();
  private readonly transport;
  constructor(private readonly storage: SubscriptionStorage, private readonly changed: (configured: boolean) => Promise<void>, fetchImpl?: typeof fetch) {
    this.transport = fetchImpl ? { fetchImpl, close: async () => {} } : createChatGptPlanTransport();
  }
  get generation(): number { return this.stored.generation; }
  get fetchImpl(): typeof fetch { return this.transport.fetchImpl; }
  async initialize(): Promise<void> {
    await (this.initialized ??= (async () => {
      const stored = await this.storage.load("codex-subscription") as Stored | undefined;
      if (stored) {
        if (!Number.isSafeInteger(stored.generation) || (stored.credentials && stored.credentials.channel !== "codex_subscription")) throw new CodexProtocolError("Codex 连接存储无效。");
        this.stored = stored;
      }
      this.state = this.stored.credentials ? "connected" : "disconnected";
    })());
  }
  private serialize<T>(action: () => Promise<T>): Promise<T> { const work = this.writes.then(action, action); this.writes = work.catch(() => undefined); return work; }
  async view(): Promise<ChatGptPlanConnectionView> { await this.initialize(); return { status: this.state, configured: Boolean(this.stored.credentials), email: this.stored.credentials?.email }; }
  async start(sessionId: string, mode: "browser" | "device" = "browser") {
    await this.initialize(); await this.cancel();
    const verifier = randomBytes(32).toString("base64url");
    const attempt: Authorization = { id: randomUUID(), session: this.sessionDigest(sessionId), generation: this.generation, verifier,
      state: randomBytes(32).toString("base64url"), nonce: mode === "browser" ? randomBytes(32).toString("base64url") : undefined, consumed: false, controller: new AbortController() };
    this.attempt = attempt; this.state = "connecting";
    if (mode === "device") {
      try {
      const response = await this.fetchImpl(`${CODEX_ISSUER}/api/accounts/deviceauth/usercode`, { method: "POST", redirect: "error", signal: attempt.controller.signal,
        headers: { "Content-Type": "application/json" }, body: JSON.stringify({ client_id: CODEX_CLIENT_ID }) });
      if (!response.ok) throw new CodexProtocolError(`无法开始设备授权（HTTP ${response.status}）。`, response.status);
      const value: any = await response.json(); this.check(attempt, sessionId);
      const interval = Number(value.interval);
      if (typeof value.device_auth_id !== "string" || typeof value.user_code !== "string" || !Number.isFinite(interval) || interval <= 0) throw new CodexProtocolError("设备授权响应无效。");
      attempt.device = { id: value.device_auth_id, code: value.user_code, interval: interval * 1000, expiresAt: Date.now() + 15 * 60_000, nextPollAt: Date.now() + interval * 1000 };
      return { transactionId: attempt.id, verificationUrl: `${CODEX_ISSUER}/codex/device`, userCode: value.user_code, intervalMs: interval * 1000, connection: await this.view() };
      } catch (error) { if (this.attempt === attempt) { this.attempt = undefined; this.state = "failed"; } throw error; }
    }
    const url = new URL(`${CODEX_ISSUER}/oauth/authorize`);
    url.search = new URLSearchParams({ response_type: "code", client_id: CODEX_CLIENT_ID, redirect_uri: CODEX_REDIRECT_URI,
      scope: "openid profile email offline_access", state: attempt.state, nonce: attempt.nonce!, code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256",
      id_token_add_organizations: "true", codex_cli_simplified_flow: "true", originator: "clew" }).toString();
    return { transactionId: attempt.id, authorizationUrl: url.href, connection: await this.view() };
  }
  async complete(sessionId: string, transactionId: string, callback: string): Promise<ChatGptPlanConnectionView> {
    const attempt = this.requireAttempt(sessionId, transactionId);
    let url: URL;
    try { url = new URL(callback); } catch { throw new CodexProtocolError("授权回调地址无效。"); }
    const expected = new URL(CODEX_REDIRECT_URI);
    if (url.origin !== expected.origin || url.pathname !== expected.pathname || url.username || url.password || url.hash
      || url.searchParams.getAll("state").length !== 1 || url.searchParams.getAll("code").length !== 1 || !url.searchParams.get("code") || !equal(url.searchParams.get("state") ?? "", attempt.state)) throw new CodexProtocolError("回调地址或授权 state 不匹配。");
    attempt.consumed = true;
    return this.exchange(attempt, sessionId, url.searchParams.get("code")!, attempt.verifier, CODEX_REDIRECT_URI);
  }
  async poll(sessionId: string, transactionId: string) {
    const existing = this.attempt;
    if (existing?.id === transactionId) {
      this.check(existing, sessionId);
      if (existing.polling) return existing.polling;
    }
    const attempt = this.requireAttempt(sessionId, transactionId);
    const work = this.pollDevice(sessionId, transactionId);
    attempt.polling = work;
    try { return await work; } finally { if (attempt.polling === work) attempt.polling = undefined; }
  }
  private async pollDevice(sessionId: string, transactionId: string) {
    const attempt = this.requireAttempt(sessionId, transactionId), device = attempt.device;
    if (!device) throw new CodexProtocolError("当前不是设备授权事务。");
    if (Date.now() >= device.expiresAt) { await this.cancel(); throw new CodexProtocolError("设备授权已过期，请重新开始。"); }
    if (Date.now() < device.nextPollAt) return { pending: true, intervalMs: device.nextPollAt - Date.now(), connection: await this.view() };
    device.nextPollAt = Date.now() + device.interval;
    const response = await this.fetchImpl(`${CODEX_ISSUER}/api/accounts/deviceauth/token`, { method: "POST", redirect: "error", signal: attempt.controller.signal,
      headers: { "Content-Type": "application/json" }, body: JSON.stringify({ device_auth_id: device.id, user_code: device.code }) });
    this.check(attempt, sessionId);
    if ([403, 404].includes(response.status)) return { pending: true, intervalMs: device.interval, connection: await this.view() };
    if (!response.ok) throw new CodexProtocolError(`设备授权查询失败（HTTP ${response.status}）。`, response.status);
    const value: any = await response.json();
    if (typeof value.authorization_code !== "string" || typeof value.code_verifier !== "string" || typeof value.code_challenge !== "string"
      || createHash("sha256").update(value.code_verifier).digest("base64url") !== value.code_challenge) throw new CodexProtocolError("设备授权响应无效。");
    attempt.consumed = true;
    return { pending: false, connection: await this.exchange(attempt, sessionId, value.authorization_code, value.code_verifier, `${CODEX_ISSUER}/deviceauth/callback`) };
  }
  private async exchange(attempt: Authorization, session: string, code: string, verifier: string, redirect: string) {
    try {
      const credentials = await codexTokens(new URLSearchParams({ grant_type: "authorization_code", client_id: CODEX_CLIENT_ID, code, code_verifier: verifier, redirect_uri: redirect }),
        (input, init) => this.fetchImpl(input, { ...init, signal: attempt.controller.signal }), undefined, attempt.nonce);
      return await this.serialize(async () => {
        this.check(attempt, session);
        const before = this.stored;
        const next = { generation: before.generation + 1, credentials };
        await this.storage.save("codex-subscription", next);
        if (this.attempt !== attempt || attempt.controller.signal.aborted) { await this.storage.save("codex-subscription", before); throw new CodexProtocolError("授权已取消。"); }
        this.stored = next; this.attempt = undefined; this.tokenRejected = false; this.state = "connected";
        await this.changed(true); return this.view();
      });
    } catch (error) { if (this.attempt === attempt) { this.attempt = undefined; this.state = "failed"; } throw error; }
  }
  private sessionDigest(session: string): string { if (!session) throw new CodexProtocolError("授权需要有效的登录会话。"); return createHash("sha256").update(session).digest("hex"); }
  private check(attempt: Authorization, session: string): void {
    if (this.attempt !== attempt || attempt.controller.signal.aborted || attempt.generation !== this.generation || attempt.session !== this.sessionDigest(session)) throw new CodexProtocolError("授权事务不属于当前会话，或已取消。");
  }
  private requireAttempt(session: string, id: string): Authorization {
    const attempt = this.attempt;
    if (!attempt || attempt.id !== id || attempt.consumed) throw new CodexProtocolError("授权事务不存在或已使用。");
    this.check(attempt, session); return attempt;
  }
  async cancel(): Promise<ChatGptPlanConnectionView> {
    this.attempt?.controller.abort(); this.attempt = undefined;
    await this.initialize();
    this.state = this.tokenRejected ? "reauthorization_required" : this.stored.credentials ? "connected" : "cancelled";
    return this.view();
  }
  async disconnect(): Promise<ChatGptPlanConnectionView> {
    await this.cancel(); this.stored = { generation: this.generation + 1 }; this.tokenRejected = false;
    await this.serialize(async () => { await this.storage.save("codex-subscription", this.stored); this.state = "disconnected"; await this.changed(false); });
    return this.view();
  }
  async credentials(expectedGeneration: number, forceRefresh = false): Promise<CodexCredentials> {
    await this.initialize();
    return this.serialize(async () => {
      if (!this.stored.credentials || this.generation !== expectedGeneration || this.state === "reauthorization_required") throw new CodexProtocolError("Codex 连接已变更或失效，请重新授权。");
      if (forceRefresh || Date.parse(this.stored.credentials.expiresAt) <= Date.now() + REFRESH_BUFFER_MS) {
        return this.refreshCredentialsLocked(expectedGeneration);
      }
      return this.stored.credentials;
    });
  }
  async forceRefreshIfAccessToken(expectedGeneration: number, failedAccessToken: string): Promise<CodexCredentials> {
    await this.initialize();
    return this.serialize(async () => {
      if (!this.stored.credentials || this.generation !== expectedGeneration || this.state === "reauthorization_required") throw new CodexProtocolError("Codex 连接已变更或失效，请重新授权。");
      if (this.stored.credentials.accessToken !== failedAccessToken) return this.stored.credentials;
      return this.refreshCredentialsLocked(expectedGeneration);
    });
  }
  private async refreshCredentialsLocked(expectedGeneration: number): Promise<CodexCredentials> {
    try {
      const credentials = await codexTokens(new URLSearchParams({ grant_type: "refresh_token", client_id: CODEX_CLIENT_ID, refresh_token: this.stored.credentials!.refreshToken }), this.fetchImpl, this.stored.credentials);
      if (this.generation !== expectedGeneration) throw new CodexProtocolError("Codex 连接已变更。");
      await this.storage.save("codex-subscription", { generation: this.generation, credentials });
      if (this.generation !== expectedGeneration) throw new CodexProtocolError("Codex 连接已变更。");
      this.stored = { generation: expectedGeneration, credentials };
      return credentials;
    } catch (error) {
      if (this.generation === expectedGeneration && error instanceof CodexProtocolError
        && (error.status === 401 || ["invalid_grant", "invalid_refresh_token", "refresh_token_reused"].includes(error.code ?? ""))) this.authenticationFailed();
      throw error;
    }
  }
  authenticationFailed(): void {
    if (this.tokenRejected && !this.stored.credentials && this.state === "reauthorization_required") return;
    this.tokenRejected = true;
    const next: Stored = { generation: this.stored.generation + 1 };
    this.stored = next;
    this.state = "reauthorization_required";
    void this.serialize(async () => {
      if (this.stored.generation !== next.generation) return;
      await this.storage.save("codex-subscription", next);
      await this.changed(false);
    }).catch(() => undefined);
  }
  async models(): Promise<ChatGptPlanModelView[]> {
    await this.initialize();
    const generation = this.generation;
    const creds = await this.credentials(generation);
    try {
      const models = await listCodexModels(creds, this.fetchImpl);
      if (generation !== this.generation) throw new CodexProtocolError("Codex 连接已变更，请刷新模型目录。");
      return models;
    } catch (error) {
      if (generation === this.generation && error instanceof CodexProtocolError && error.status === 401) {
        const refreshed = await this.forceRefreshIfAccessToken(generation, creds.accessToken);
        try {
          const models = await listCodexModels(refreshed, this.fetchImpl);
          if (generation !== this.generation) throw new CodexProtocolError("Codex 连接已变更，请刷新模型目录。");
          return models;
        } catch (retryError) {
          if (generation === this.generation && retryError instanceof CodexProtocolError && retryError.status === 401) {
            this.authenticationFailed();
          }
          throw retryError;
        }
      }
      throw error;
    }
  }
  async cancelAuthorization(sessionId: string): Promise<ChatGptPlanConnectionView> {
    if (this.attempt && this.attempt.session !== this.sessionDigest(sessionId)) throw new CodexProtocolError("授权事务不属于当前登录会话。");
    return this.cancel();
  }
  async invalidateSession(sessionId: string): Promise<void> { if (this.attempt?.session === this.sessionDigest(sessionId)) await this.cancel(); }
  async shutdown(): Promise<void> { await this.cancel(); await this.writes; await this.transport.close(); }
}
function equal(left: string, right: string): boolean { const a = Buffer.from(left), b = Buffer.from(right); return a.length === b.length && timingSafeEqual(a, b); }
