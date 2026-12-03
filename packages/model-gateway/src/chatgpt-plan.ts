import { instrumentModelFetch } from "./physical-call.js";
import { subscriptionThinkingCapability, thinkingRequestFields } from "./thinking-control.js";
import { nativeWebSearchCallFromItem, nativeCitationFromAnnotation } from "./responses-web-search.js";
import type { ThinkingCapability } from "@clew/capture-contracts";
import { createHash, createPublicKey, randomBytes, randomUUID, verify as verifySignature } from "node:crypto";
import { mkdir, open, readFile, rename } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { dirname } from "node:path";
import {
  ModelProviderAbortedError,
  ModelProviderTimeoutError,
  combinedAbortSignal,
  createIdleTimer,
  rethrowStreamError,
  type ModelProvider,
  type ModelProviderRequest,
  type ModelProviderResponse,
  type ModelProviderStreamEvent,
  type ProviderUsage,
} from "./index.js";

export const CHATGPT_PLAN_RESOURCE = "https://api.openai.com/v1";
export const CHATGPT_PLAN_SCOPES = [
  "openid",
  "profile",
  "email",
  "offline_access",
  "resource.invoke",
  "chatgpt.tokens.use.direct",
] as const;

const CHATGPT_AUTH_ISSUER = "https://auth.openai.com";
const DYNAMIC_CLIENT_ID = "dynamic_agent_client";
const REQUIRED_DIRECT_SCOPE = "chatgpt.tokens.use.direct";

export interface ChatGptPlanCredentials {
  version: 1;
  email?: string;
  issuer: string;
  subject: string;
  clientId: string;
  extAgentHostId: string;
  idToken: string;
  accessToken: string;
  refreshToken: string;
  tokenType: string;
  scopes: string[];
  savedAt: string;
  expiresAt: string;
  earliestRefreshAt?: string;
}

export interface ChatGptPlanModel {
  thinkingCapability?: ThinkingCapability;
  slug: string;
  displayName: string;
}

export type ChatGptPlanRegistration = Pick<ChatGptPlanCredentials, "issuer" | "subject" | "clientId" | "extAgentHostId" | "email">;

export async function saveChatGptPlanRegistration(path: string, value: ChatGptPlanRegistration): Promise<void> {
  const { issuer, subject, clientId, extAgentHostId, email } = value;
  await writePrivateJson(path, { issuer, subject, clientId, extAgentHostId, ...(email ? { email } : {}) });
}

export async function loadChatGptPlanRegistration(path: string): Promise<ChatGptPlanRegistration | undefined> {
  try {
    const value = JSON.parse(await readFile(path, "utf8"));
    if (value?.issuer !== CHATGPT_AUTH_ISSUER || ["subject", "clientId", "extAgentHostId"].some((key) => typeof value?.[key] !== "string" || !value[key])) throw new Error("Invalid local ChatGPT registration");
    return { issuer: value.issuer, subject: value.subject, clientId: value.clientId, extAgentHostId: value.extAgentHostId,
      ...(typeof value.email === "string" ? { email: value.email } : {}) };
  } catch (error: any) {
    if (error?.code === "ENOENT") return undefined;
    throw error;
  }
}

export class ChatGptPlanHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
    readonly requestId?: string,
    readonly bodyShape?: "error_object" | "oauth_error" | "detail" | "other",
  ) {
    super(message);
    this.name = "ChatGptPlanHttpError";
  }
}

export class ChatGptPlanStreamError extends Error {
  constructor(
    message: string,
    readonly code?: string,
    readonly requestId?: string,
  ) {
    super(message);
    this.name = "ChatGptPlanStreamError";
  }
}

export interface ChatGptPlanResolvedCredentials {
  accessToken: string;
  headers?: Record<string, string>;
}

export interface ChatGptPlanProviderOptions {
  accessToken?: () => string | Promise<string>;
  credentials?: () => ChatGptPlanResolvedCredentials | Promise<ChatGptPlanResolvedCredentials>;
  refreshAccessToken?: (failedAccessToken: string) => Promise<string>;
  refreshCredentials?: (failedAccessToken: string) => Promise<ChatGptPlanResolvedCredentials>;
  fetchImpl?: typeof fetch;
  baseUrl?: string;
  onAuthenticationError?: () => void;
  requestBody?: (request: ModelProviderRequest) => Record<string, unknown>;
  requestHeaders?: () => Record<string, string> | Promise<Record<string, string>>;
}

export class ChatGptPlanResponsesProvider implements ModelProvider {
  readonly physicalRequestsInstrumented = true;
  readonly name = "openai-chatgpt-plan";
  readonly defaultModel = "";
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: ChatGptPlanProviderOptions) {
    this.fetchImpl = instrumentModelFetch(options.fetchImpl ?? fetch);
  }

  private async resolveCredentials(): Promise<ChatGptPlanResolvedCredentials> {
    const resolved = this.options.credentials
      ? await this.options.credentials()
      : this.options.accessToken
        ? { accessToken: await this.options.accessToken() }
        : undefined;
    if (!resolved?.accessToken) throw new Error("ChatGPT plan access token is not configured");
    return resolved;
  }

  private get canRefreshOnUnauthorized(): boolean {
    return Boolean(this.options.refreshCredentials || this.options.refreshAccessToken);
  }

  private async refreshCredentialsWith(failedAccessToken: string): Promise<ChatGptPlanResolvedCredentials> {
    const refreshed = this.options.refreshCredentials
      ? await this.options.refreshCredentials(failedAccessToken)
      : { accessToken: await this.options.refreshAccessToken!(failedAccessToken) };
    if (!refreshed.accessToken) throw new Error("ChatGPT plan access token is not configured");
    return refreshed;
  }

  async complete(request: ModelProviderRequest): Promise<ModelProviderResponse> {
    let content = "";
    let done: Extract<ModelProviderStreamEvent, { type: "done" }> | undefined;
    for await (const event of this.completeStream(request)) {
      if (event.type === "delta") content += event.text;
      else if (event.type === "done") done = event;
    }
    if (!done) throw new ChatGptPlanStreamError("ChatGPT plan stream ended without response.completed");
    return { content, model: done.model, usage: done.usage, finishReason: done.finishReason };
  }

  async *completeStream(request: ModelProviderRequest): AsyncIterable<ModelProviderStreamEvent> {
    if (request.signal?.aborted) throw new ModelProviderAbortedError("provider stream aborted");
    const idleController = new AbortController();
    const idle = createIdleTimer(
      request.timeoutMs ?? 120_000,
      () => idleController.abort(new ModelProviderTimeoutError("ChatGPT plan stream idle timed out")),
    );
    const signal = combinedAbortSignal(request.signal, idleController);
    try {
      const body = (this.options.requestBody ?? buildChatGptPlanResponsesBody)(request);
      const url = `${normalizeBaseUrl(this.options.baseUrl ?? CHATGPT_PLAN_RESOURCE)}/responses`;
      let response!: Response;
      let requestId: string | undefined;
      let nextCredentials: ChatGptPlanResolvedCredentials | undefined;
      for (let attempt = 0; attempt < 2; attempt++) {
        const resolved = nextCredentials ?? await this.resolveCredentials();
        nextCredentials = undefined;
        if (request.signal?.aborted) throw new ModelProviderAbortedError("provider stream aborted");
        idle.reset();
        try {
          response = await this.fetchImpl(url, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${resolved.accessToken}`,
              "Content-Type": "application/json",
              ...await this.options.requestHeaders?.(),
              ...resolved.headers,
            },
            body: JSON.stringify(body),
            redirect: "error",
            signal,
          });
        } catch (error) {
          if (request.signal?.aborted) rethrowStreamError(error);
          if (idleController.signal.aborted) throw idleController.signal.reason;
          rethrowStreamError(error);
        }
        idle.reset();
        requestId = response.headers.get("x-request-id") ?? undefined;
        if (response.ok) break;
        if (response.status === 401 && attempt === 0 && this.canRefreshOnUnauthorized) {
          await response.body?.cancel().catch(() => undefined);
          if (request.signal?.aborted) throw new ModelProviderAbortedError("provider stream aborted");
          idle.reset();
          nextCredentials = await this.refreshCredentialsWith(resolved.accessToken);
          continue;
        }
        if (response.status === 401) this.options.onAuthenticationError?.();
        throw await responseError(response, requestId);
      }
      if (!response.body) throw new ChatGptPlanStreamError("ChatGPT plan response stream has no body", undefined, requestId);

      let completed = false;
      let model = request.model;
      let usage: ProviderUsage | undefined;
      const searchCalls = new Set<string>();
      const emittedToolCalls = new Set<string>();
      let toolCallCount = 0;
      const channels = new Map<number, string>();
      const offsets = new Map<string, number>();
      const emittedCitations = new Set<string>();
      let bodyLength = 0;
      let lastSummaryPart: string | undefined;
      const partKey = (outputIndex = 0, contentIndex = 0) => `${outputIndex}:${contentIndex}`;
      const isBody = (index = 0) => channels.get(index) !== "commentary";
      const parseToolArgs = (raw: unknown): { args: Record<string, unknown>; rawArgs: string } => {
        if (typeof raw === "string") {
          try {
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              return { args: parsed as Record<string, unknown>, rawArgs: raw };
            }
          } catch { /* fall through */ }
          return { args: {}, rawArgs: raw };
        }
        if (raw && typeof raw === "object" && !Array.isArray(raw)) {
          return { args: raw as Record<string, unknown>, rawArgs: JSON.stringify(raw) };
        }
        return { args: {}, rawArgs: "{}" };
      };
      const functionCallEvent = (item: any): Extract<ModelProviderStreamEvent, { type: "tool_call" }> | undefined => {
        if (item?.type !== "function_call" || typeof item.call_id !== "string" || typeof item.name !== "string") return undefined;
        if (emittedToolCalls.has(item.call_id)) return undefined;
        emittedToolCalls.add(item.call_id);
        toolCallCount += 1;
        const { args, rawArgs } = parseToolArgs(item.arguments);
        return { type: "tool_call", toolCallId: item.call_id, toolName: item.name, args, rawArgs };
      };
      const citationEvent = (annotation: any, outputIndex = 0, contentIndex = 0): Extract<ModelProviderStreamEvent, { type: "search_citation" }> | undefined => {
        if (!request.nativeWebSearch || !isBody(outputIndex)) return undefined;
        const key = partKey(outputIndex, contentIndex);
        if (!offsets.has(key)) offsets.set(key, bodyLength);
        const native = nativeCitationFromAnnotation(annotation, offsets.get(key)!);
        if (!native || emittedCitations.has(native.citation.id)) return undefined;
        emittedCitations.add(native.citation.id);
        return { type: "search_citation", ...native };
      };
      function* itemCitations(item: any, outputIndex: number): Iterable<ModelProviderStreamEvent> {
        if (item?.channel === "commentary") return;
        for (const [contentIndex, part] of (item?.content ?? []).entries()) {
          for (const annotation of part.annotations ?? []) {
            const citation = citationEvent(annotation, outputIndex, contentIndex);
            if (citation) yield citation;
          }
        }
      }
      try {
        for await (const event of iterateSse(response.body, () => idle.reset(), signal)) {
          if (!event.data || event.data === "[DONE]") continue;
          let payload: any;
          try { payload = JSON.parse(event.data); }
          catch { throw new ChatGptPlanStreamError("ChatGPT plan stream returned invalid JSON", undefined, requestId); }
          const type = payload?.type ?? event.event;
          if (type === "response.output_item.added" || type === "response.output_item.done") {
            if (typeof payload.item?.channel === "string") channels.set(payload.output_index ?? 0, payload.item.channel);
            if (type === "response.output_item.done") {
              const toolCall = functionCallEvent(payload.item);
              if (toolCall) yield toolCall;
            }
            if (request.nativeWebSearch) {
              const call = nativeWebSearchCallFromItem(payload.item, type === "response.output_item.done" ? "completed" : "in_progress");
              if (call) {
                if (call.status === "completed") searchCalls.add(call.id);
                yield { type: "search_call", call };
              }
              if (type === "response.output_item.done") yield* itemCitations(payload.item, payload.output_index ?? 0);
            }
            continue;
          }
          if (type === "response.output_text.delta") {
            if (typeof payload?.delta === "string" && payload.delta && isBody(payload.output_index)) {
              const key = partKey(payload.output_index, payload.content_index);
              if (!offsets.has(key)) offsets.set(key, bodyLength);
              bodyLength += payload.delta.length;
              yield { type: "delta", text: payload.delta };
            }
            continue;
          }
          if (request.nativeWebSearch && type === "response.output_text.annotation.added" && isBody(payload.output_index)) {
            const citation = citationEvent(payload.annotation, payload.output_index, payload.content_index);
            if (citation) yield citation;
            continue;
          }
          if (type === "response.reasoning_summary_text.delta" && request.thinkingControl?.capability.output === "summary") {
            if (typeof payload?.delta === "string" && payload.delta) {
              const part = `${payload.output_index ?? 0}:${payload.summary_index ?? 0}`;
              const separator = lastSummaryPart !== undefined && lastSummaryPart !== part ? "\n\n" : "";
              lastSummaryPart = part;
              yield { type: "reasoning", text: separator + payload.delta };
            }
            continue;
          }
          if (type === "response.completed") {
            completed = true;
            model = typeof payload?.response?.model === "string" ? payload.response.model : model;
            usage = chatGptPlanUsage(payload?.response?.usage);
            for (const [index, item] of (payload?.response?.output ?? []).entries()) {
              const toolCall = functionCallEvent(item);
              if (toolCall) yield toolCall;
              if (request.nativeWebSearch) {
                const call = nativeWebSearchCallFromItem(item, "completed");
                if (call) {
                  if (call.status === "completed") searchCalls.add(call.id);
                  yield { type: "search_call", call };
                }
                yield* itemCitations(item, index);
              }
            }
            continue;
          }
          if (type === "response.incomplete") {
            const reason = safeErrorCode(payload?.response?.incomplete_details?.reason) ?? "unknown";
            throw new ChatGptPlanStreamError(`ChatGPT plan response was incomplete (${reason})`, reason, requestId);
          }
          if (type === "response.failed" || type === "error") {
            const error = payload?.response?.error ?? payload?.error ?? payload;
            const code = safeErrorCode(error?.code);
            throw new ChatGptPlanStreamError(
              code ? `ChatGPT plan response failed (${code})` : "ChatGPT plan response failed",
              code,
              requestId,
            );
          }
        }
      } catch (error) {
        if (request.signal?.aborted) rethrowStreamError(error);
        if (idleController.signal.aborted) throw idleController.signal.reason;
        rethrowStreamError(error);
      }
      if (!completed) throw new ChatGptPlanStreamError("ChatGPT plan stream ended without response.completed", undefined, requestId);
      if (request.nativeWebSearch && !searchCalls.size) throw new ChatGptPlanStreamError("ChatGPT plan response did not complete a web search", "web_search_unconfirmed", requestId);
      yield {
        type: "done",
        model,
        usage,
        finishReason: toolCallCount > 0 ? "tool_calls" : "stop",
        ...(request.nativeWebSearch ? { searchEngine: "openai", searchUsage: { searchRequests: searchCalls.size } } : {}),
      };
    } finally {
      idle.clear();
    }
  }
}

export function buildChatGptPlanResponsesBody(request: ModelProviderRequest): Record<string, unknown> {
  const messages = request.chatMessages?.length
    ? request.chatMessages
    : (request.envelope?.messages ?? [{ role: "user" as const, content: request.prompt }]);
  const instructions = messages
    .filter((message) => message.role === "system" && typeof message.content === "string")
    .map((message) => message.content)
    .join("\n\n");
  const input: Array<Record<string, unknown>> = [];
  for (const message of messages) {
    if (message.role === "system") continue;
    if (message.role === "tool") {
      if (!message.toolCallId) throw new Error("Tool output message requires toolCallId");
      input.push({
        type: "function_call_output",
        call_id: message.toolCallId,
        output: message.content ?? "",
      });
      continue;
    }
    if (message.role === "assistant" && message.toolCalls?.length) {
      if (message.content) input.push({ role: "assistant", content: message.content });
      for (const tc of message.toolCalls) {
        input.push({
          type: "function_call",
          call_id: tc.id,
          name: tc.name,
          arguments: tc.arguments,
        });
      }
      continue;
    }
    input.push({ role: message.role, content: message.content ?? "" });
  }
  const functionTools = (request.tools ?? []).map((def) => ({
    type: "function" as const,
    name: def.function.name,
    description: def.function.description,
    parameters: def.function.parameters,
  }));
  const tools: Array<Record<string, unknown>> = [
    ...functionTools,
    ...(request.nativeWebSearch ? [{ type: "web_search" }] : []),
  ];
  const toolChoice = request.nativeWebSearch
    ? "required"
    : request.toolChoice
      ? (typeof request.toolChoice === "string"
        ? request.toolChoice
        : { type: "function", name: request.toolChoice.toolName })
      : undefined;
  return {
    model: request.model,
    ...thinkingRequestFields(request.thinkingControl, true),
    input,
    ...(instructions ? { instructions } : {}),
    store: false,
    stream: true,
    ...(tools.length ? { tools } : {}),
    ...(tools.length && toolChoice ? { tool_choice: toolChoice } : {}),
    ...(request.nativeWebSearch ? { include: ["web_search_call.action.sources"] } : {}),
  };
}

export async function listChatGptPlanModels(
  accessToken: string,
  options: { fetchImpl?: typeof fetch; baseUrl?: string } = {},
): Promise<ChatGptPlanModel[]> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const response = await fetchImpl(`${normalizeBaseUrl(options.baseUrl ?? CHATGPT_PLAN_RESOURCE)}/models`, {
    headers: { Authorization: `Bearer ${accessToken}` },
    redirect: "error",
  });
  const requestId = response.headers.get("x-request-id") ?? undefined;
  if (!response.ok) throw await responseError(response, requestId);
  const payload: any = await response.json().catch(() => undefined);
  if (!Array.isArray(payload?.models)) throw new ChatGptPlanStreamError("ChatGPT plan model catalog has an invalid shape", undefined, requestId);
  const models = payload.models.flatMap((entry: any) => {
    if (entry?.visibility !== "list" || typeof entry?.slug !== "string" || !entry.slug) return [];
    return [{ thinkingCapability: subscriptionThinkingCapability(entry), slug: entry.slug, displayName: typeof entry.display_name === "string" && entry.display_name ? entry.display_name : entry.slug }];
  });
  if (!models.length) throw new ChatGptPlanStreamError("ChatGPT account returned no selectable models", undefined, requestId);
  return models;
}

export async function loadChatGptPlanCredentials(path: string): Promise<ChatGptPlanCredentials | undefined> {
  try {
    const parsed = JSON.parse(await readFile(path, "utf8"));
    assertCredentialRecord(parsed);
    return parsed;
  } catch (error: any) {
    if (error?.code === "ENOENT") return undefined;
    throw error;
  }
}

export async function saveChatGptPlanCredentials(path: string, credentials: ChatGptPlanCredentials): Promise<void> {
  assertCredentialRecord(credentials);
  await writePrivateJson(path, credentials);
}

export async function loadOrCreateChatGptPlanHostId(path: string): Promise<string> {
  try {
    const parsed = JSON.parse(await readFile(path, "utf8"));
    if (typeof parsed?.extAgentHostId === "string" && /^urn:uuid:[0-9a-f-]{36}$/i.test(parsed.extAgentHostId)) return parsed.extAgentHostId;
    throw new Error("Saved ChatGPT plan host ID is invalid");
  } catch (error: any) {
    if (error?.code !== "ENOENT") throw error;
  }
  const extAgentHostId = `urn:uuid:${randomUUID()}`;
  await writePrivateJson(path, { version: 1, extAgentHostId });
  return extAgentHostId;
}

interface OpenIdConfiguration {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  id_token_signing_alg_values_supported?: string[];
}

interface TokenResponse {
  access_token: string;
  refresh_token: string;
  id_token: string;
  token_type?: string;
  expires_in: number;
  scope: string;
  earliest_refresh_at?: string | number;
}

export interface StartChatGptPlanAuthorizationOptions {
  manualCallback?: boolean;
  agentName: string;
  extAgentHostId: string;
  previous?: ChatGptPlanRegistration;
  fetchImpl?: typeof fetch;
  issuer?: string;
}

export interface ChatGptPlanAuthorizationSession {
  authorizationUrl: string;
  redirectUri: string;
  waitForCredentials: Promise<ChatGptPlanCredentials>;
  cancel(): Promise<void>;
  complete(callbackUrl: string): Promise<void>;
}

export async function startChatGptPlanAuthorization(
  options: StartChatGptPlanAuthorizationOptions,
): Promise<ChatGptPlanAuthorizationSession> {
  if (!options.agentName.trim()) throw new Error("agentName is required");
  if (!/^urn:(?:uuid:|ietf:params:oauth:jwk-thumbprint:)/.test(options.extAgentHostId) && !options.extAgentHostId.startsWith("did:key:")) {
    throw new Error("extAgentHostId uses an unsupported format");
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const discovery = await fetchOpenIdConfiguration(fetchImpl, options.issuer ?? CHATGPT_AUTH_ISSUER);
  const state = randomUrlToken(32);
  const nonce = randomUrlToken(32);
  const verifier = randomUrlToken(64);
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const server = options.manualCallback ? undefined : createServer();
  if (server) await listenLoopback(server);
  const address = server?.address();
  if (server && (!address || typeof address === "string")) throw new Error("Could not determine OAuth callback port");
  const redirectUri = `http://127.0.0.1:${address && typeof address !== "string" ? address.port : 1457}/auth/callback`;
  const pendingClientId = options.previous?.clientId ?? DYNAMIC_CLIENT_ID;
  const authorization = new URL(discovery.authorization_endpoint);
  authorization.searchParams.set("client_id", pendingClientId);
  if (!options.previous) authorization.searchParams.set("agent_name_hint", options.agentName.trim());
  authorization.searchParams.set("ext_agent_host_id", options.extAgentHostId);
  if (options.previous?.email) authorization.searchParams.set("login_hint", options.previous.email);
  authorization.searchParams.set("response_type", "code");
  authorization.searchParams.set("redirect_uri", redirectUri);
  authorization.searchParams.set("scope", CHATGPT_PLAN_SCOPES.join(" "));
  authorization.searchParams.set("resource", CHATGPT_PLAN_RESOURCE);
  authorization.searchParams.set("state", state);
  authorization.searchParams.set("nonce", nonce);
  authorization.searchParams.set("code_challenge_method", "S256");
  authorization.searchParams.set("code_challenge", challenge);

  let settled = false;
  let consumed = false;
  let resolveCredentials!: (value: ChatGptPlanCredentials) => void;
  let rejectCredentials!: (reason?: unknown) => void;
  const waitForCredentials = new Promise<ChatGptPlanCredentials>((resolve, reject) => {
    resolveCredentials = resolve;
    rejectCredentials = reject;
  });
  const finish = async (error?: unknown, value?: ChatGptPlanCredentials) => {
    if (settled) return;
    settled = true;
    if (error) rejectCredentials(error);
    else if (value) resolveCredentials(value);
    if (server) await closeServer(server);
  };
  const complete = async (callbackUrl: string) => {
    const url = new URL(callbackUrl);
    if (settled || consumed) throw new Error("OAuth authorization is already consumed");
    if (url.origin !== new URL(redirectUri).origin || url.pathname !== "/auth/callback" || url.username || url.password || url.hash
      || url.searchParams.getAll("state").length !== 1 || url.searchParams.get("state") !== state) throw new Error("OAuth callback state did not match");
    const oauthError = url.searchParams.get("error");
    if (oauthError) throw new Error("ChatGPT authorization was rejected");
    const code = url.searchParams.get("code");
    if (!code || url.searchParams.getAll("code").length !== 1) throw new Error("OAuth callback did not include an authorization code");
    consumed = true;
    const issuedClientId = resolveIssuedClientId(pendingClientId, url.searchParams.get("client_id") ?? undefined);
    const token = await exchangeAuthorizationCode(fetchImpl, discovery.token_endpoint, { clientId: issuedClientId, code, verifier, redirectUri });
    const identity = await validateIdToken(token.id_token, { fetchImpl, discovery, clientId: issuedClientId, nonce });
    if (options.previous && identity.subject !== options.previous.subject) throw new Error("Authorized ChatGPT account did not match the saved registration");
    if (settled) throw new Error("ChatGPT authorization was cancelled");
    await finish(undefined, credentialRecord(token, identity, issuedClientId, options.extAgentHostId));
  };
  server?.on("request", (request, response) => {
    void (async () => {
      const url = new URL(request.url ?? "/", redirectUri);
      if (url.pathname !== "/auth/callback") {
        response.writeHead(404).end("Not found");
        return;
      }
      try {
        // Close the HTTP response before waiting for the listener to close its connections.
        const completed = complete(url.href).catch(async error => { await finish(error); throw error; });
        void completed.catch(() => undefined);
        await waitForCredentials;
        response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", Connection: "close" }).end("<!doctype html><meta charset=utf-8><title>Clew authorization complete</title><p>Clew 已完成 ChatGPT 授权，可以关闭此页面。</p>");
        await completed;
      } catch (error) {
        response.writeHead(400, { "Content-Type": "text/html; charset=utf-8", Connection: "close" }).end("<!doctype html><meta charset=utf-8><title>Clew authorization failed</title><p>授权未完成，请返回 Clew 查看错误。</p>");
        await finish(error);
      }
    })();
  });
  server?.on("error", (error) => { void finish(error); });

  return {
    authorizationUrl: authorization.toString(),
    redirectUri,
    waitForCredentials,
    cancel: () => finish(new Error("ChatGPT authorization was cancelled")),
    complete,
  };
}

export async function refreshChatGptPlanCredentials(
  credentials: ChatGptPlanCredentials,
  options: { fetchImpl?: typeof fetch; issuer?: string } = {},
): Promise<ChatGptPlanCredentials> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const discovery = await fetchOpenIdConfiguration(fetchImpl, options.issuer ?? CHATGPT_AUTH_ISSUER);
  const response = await fetchImpl(discovery.token_endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      client_id: credentials.clientId,
      refresh_token: credentials.refreshToken,
      resource: CHATGPT_PLAN_RESOURCE,
    }),
    redirect: "error",
  });
  const token = await readTokenResponse(response);
  const identity = token.id_token
    ? await validateIdToken(token.id_token, { fetchImpl, discovery, clientId: credentials.clientId })
    : { subject: credentials.subject, email: credentials.email, issuer: credentials.issuer };
  if (identity.subject !== credentials.subject) throw new Error("Refreshed ChatGPT identity did not match the saved registration");
  return credentialRecord(token, identity, credentials.clientId, credentials.extAgentHostId, credentials.idToken);
}

export async function ensureFreshChatGptPlanCredentials(
  path: string,
  options: { fetchImpl?: typeof fetch; issuer?: string; now?: Date } = {},
): Promise<ChatGptPlanCredentials> {
  const credentials = await loadChatGptPlanCredentials(path);
  if (!credentials) throw new Error("ChatGPT plan credentials are not configured; run the login command first");
  if (new Date(credentials.expiresAt).getTime() > (options.now ?? new Date()).getTime()) return credentials;
  const refreshed = await refreshChatGptPlanCredentials(credentials, options);
  await saveChatGptPlanCredentials(path, refreshed);
  return refreshed;
}

export async function fetchOpenIdConfiguration(fetchImpl: typeof fetch, issuer: string): Promise<OpenIdConfiguration> {
  const expectedIssuer = issuer.replace(/\/+$/, "");
  const response = await fetchImpl(`${expectedIssuer}/.well-known/openid-configuration`, { redirect: "error" });
  if (!response.ok) throw await responseError(response, response.headers.get("x-request-id") ?? undefined);
  const config: any = await response.json();
  if (config?.issuer !== expectedIssuer || typeof config.authorization_endpoint !== "string" || typeof config.token_endpoint !== "string" || typeof config.jwks_uri !== "string") {
    throw new Error("OpenAI OIDC discovery document is invalid");
  }
  return config;
}

async function exchangeAuthorizationCode(
  fetchImpl: typeof fetch,
  tokenEndpoint: string,
  input: { clientId: string; code: string; verifier: string; redirectUri: string },
): Promise<TokenResponse> {
  const response = await fetchImpl(tokenEndpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: input.clientId,
      code: input.code,
      code_verifier: input.verifier,
      redirect_uri: input.redirectUri,
      resource: CHATGPT_PLAN_RESOURCE,
    }),
    redirect: "error",
  });
  return readTokenResponse(response);
}

async function readTokenResponse(response: Response): Promise<TokenResponse> {
  const requestId = response.headers.get("x-request-id") ?? undefined;
  if (!response.ok) throw await responseError(response, requestId);
  const token: any = await response.json().catch(() => undefined);
  if (typeof token?.access_token !== "string" || typeof token?.refresh_token !== "string" || typeof token?.id_token !== "string" || !Number.isFinite(token?.expires_in) || typeof token?.scope !== "string") {
    throw new ChatGptPlanStreamError("OpenAI token endpoint returned an invalid token set", undefined, requestId);
  }
  return token;
}

export async function validateIdToken(
  idToken: string,
  options: { fetchImpl: typeof fetch; discovery: OpenIdConfiguration; clientId: string; nonce?: string },
): Promise<{ subject: string; email?: string; issuer: string }> {
  const parts = idToken.split(".");
  if (parts.length !== 3) throw new Error("OpenAI ID token is malformed");
  const header = parseJwtPart(parts[0]!);
  const claims = parseJwtPart(parts[1]!);
  if (header?.alg !== "RS256" || typeof header?.kid !== "string") throw new Error("OpenAI ID token uses an unsupported signing algorithm");
  if (options.discovery.id_token_signing_alg_values_supported && !options.discovery.id_token_signing_alg_values_supported.includes("RS256")) {
    throw new Error("OpenAI OIDC discovery does not advertise RS256");
  }
  const jwksResponse = await options.fetchImpl(options.discovery.jwks_uri, { redirect: "error" });
  if (!jwksResponse.ok) throw await responseError(jwksResponse, jwksResponse.headers.get("x-request-id") ?? undefined);
  const jwks: any = await jwksResponse.json();
  const jwk = Array.isArray(jwks?.keys) ? jwks.keys.find((candidate: any) => candidate?.kid === header.kid && candidate?.kty === "RSA") : undefined;
  if (!jwk) throw new Error("OpenAI ID token signing key was not found");
  const verified = verifySignature(
    "RSA-SHA256",
    Buffer.from(`${parts[0]}.${parts[1]}`),
    createPublicKey({ key: jwk, format: "jwk" }),
    Buffer.from(parts[2]!, "base64url"),
  );
  if (!verified) throw new Error("OpenAI ID token signature is invalid");
  const nowSeconds = Math.floor(Date.now() / 1000);
  const audiences = Array.isArray(claims?.aud) ? claims.aud : [claims?.aud];
  if (claims?.iss !== options.discovery.issuer || !audiences.includes(options.clientId)) throw new Error("OpenAI ID token issuer or audience is invalid");
  if (!Number.isFinite(claims?.exp) || claims.exp <= nowSeconds) throw new Error("OpenAI ID token is expired");
  if (options.nonce !== undefined && claims?.nonce !== options.nonce) throw new Error("OpenAI ID token nonce did not match");
  if (typeof claims?.sub !== "string" || !claims.sub) throw new Error("OpenAI ID token subject is missing");
  return { subject: claims.sub, email: typeof claims.email === "string" ? claims.email : undefined, issuer: claims.iss };
}

function credentialRecord(
  token: TokenResponse,
  identity: { subject: string; email?: string; issuer: string },
  clientId: string,
  extAgentHostId: string,
  previousIdToken?: string,
): ChatGptPlanCredentials {
  const scopes = token.scope.split(/\s+/).filter(Boolean);
  if (!scopes.includes(REQUIRED_DIRECT_SCOPE)) throw new Error("ChatGPT plan permission was not granted");
  const savedAt = new Date();
  const earliestRefreshAt = normalizeTimestamp(token.earliest_refresh_at);
  return {
    version: 1,
    ...(identity.email ? { email: identity.email } : {}),
    issuer: identity.issuer,
    subject: identity.subject,
    clientId,
    extAgentHostId,
    idToken: token.id_token || previousIdToken || "",
    accessToken: token.access_token,
    refreshToken: token.refresh_token,
    tokenType: token.token_type ?? "Bearer",
    scopes,
    savedAt: savedAt.toISOString(),
    expiresAt: new Date(savedAt.getTime() + token.expires_in * 1000).toISOString(),
    ...(earliestRefreshAt ? { earliestRefreshAt } : {}),
  };
}

function resolveIssuedClientId(pendingClientId: string, callbackClientId?: string): string {
  if (pendingClientId === DYNAMIC_CLIENT_ID) {
    if (!callbackClientId || callbackClientId === DYNAMIC_CLIENT_ID) throw new Error("Dynamic ChatGPT registration did not return an issued client ID");
    return callbackClientId;
  }
  if (callbackClientId && callbackClientId !== pendingClientId) throw new Error("OAuth callback returned a different client ID");
  return pendingClientId;
}

async function responseError(response: Response, requestId?: string): Promise<ChatGptPlanHttpError> {
  const payload: any = await response.json().catch(() => undefined);
  const code = safeErrorCode(payload?.error?.code ?? (typeof payload?.error === "string" ? payload.error : payload?.code));
  const bodyShape = typeof payload?.error === "string" ? "oauth_error" : payload?.error && typeof payload.error === "object" ? "error_object" : typeof payload?.detail === "string" ? "detail" : "other";
  const message = code
    ? `ChatGPT plan request failed (HTTP ${response.status}, ${code})`
    : `ChatGPT plan request failed (HTTP ${response.status})`;
  return new ChatGptPlanHttpError(message, response.status, code, requestId, bodyShape);
}

// Only protocol error identifiers can cross the adapter boundary; provider text may echo credentials.
function safeErrorCode(value: unknown): string | undefined {
  const codes = new Set([
    "invalid_grant", "invalid_client", "invalid_refresh_token", "token_expired", "refresh_token_expired", "refresh_token_invalidated", "refresh_token_reused",
    "subscription_sharing_user_not_eligible", "subscription_sharing_usage_limit_exceeded", "subscription_sharing_usage_unavailable",
    "subscription_sharing_unsupported_capability", "subscription_sharing_route_not_supported", "subscription_sharing_invalid_user", "subscription_sharing_user_unavailable",
    "chatpass_v2_scope_not_authorized", "chatpass_v2_invalid_authorization_context", "max_output_tokens", "content_filter",
  ]);
  return typeof value === "string" && codes.has(value) ? value : undefined;
}

function chatGptPlanUsage(value: any): ProviderUsage | undefined {
  if (!value || typeof value !== "object") return undefined;
  const inputTokens = numberValue(value.input_tokens);
  const outputTokens = numberValue(value.output_tokens);
  const inputCacheHitTokens = numberValue(value.input_tokens_details?.cached_tokens);
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(inputCacheHitTokens !== undefined ? { inputCacheHitTokens } : {}),
    ...(inputTokens !== undefined ? { inputCacheMissTokens: Math.max(0, inputTokens - (inputCacheHitTokens ?? 0)) } : {}),
  };
}

async function writePrivateJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  const handle = await open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temporary, path);
}

function assertCredentialRecord(value: any): asserts value is ChatGptPlanCredentials {
  const required = ["issuer", "subject", "clientId", "extAgentHostId", "idToken", "accessToken", "refreshToken", "savedAt", "expiresAt"];
  if (value?.version !== 1 || required.some((key) => typeof value?.[key] !== "string" || !value[key])
    || value.issuer !== CHATGPT_AUTH_ISSUER || !Array.isArray(value?.scopes) || !value.scopes.includes(REQUIRED_DIRECT_SCOPE)
    || !Number.isFinite(Date.parse(value.expiresAt))) {
    throw new Error("Saved ChatGPT plan credential record is invalid");
  }
}

function normalizeTimestamp(value: string | number | undefined): string | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return new Date(value * 1000).toISOString();
  if (typeof value === "string" && value) {
    const date = new Date(value);
    if (Number.isFinite(date.getTime())) return date.toISOString();
  }
  return undefined;
}

function parseJwtPart(value: string): any {
  try { return JSON.parse(Buffer.from(value, "base64url").toString("utf8")); }
  catch { throw new Error("OpenAI ID token contains invalid JSON"); }
}

function randomUrlToken(bytes: number): string {
  return randomBytes(bytes).toString("base64url");
}

function listenLoopback(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
}

function closeServer(server: Server): Promise<void> {
  if (!server.listening) return Promise.resolve();
  return new Promise((resolve) => server.close(() => resolve()));
}

function normalizeBaseUrl(value: string): string {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) throw new Error("ChatGPT plan base URL must be credential-free HTTPS");
  return url.toString().replace(/\/+$/, "");
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

async function* iterateSse(
  stream: ReadableStream<Uint8Array>,
  onChunk?: () => void,
  signal?: AbortSignal,
): AsyncIterable<{ event?: string; data: string }> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const onAbort = () => { void reader.cancel(signal?.reason).catch(() => undefined); };
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  }
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (signal?.aborted) signal.throwIfAborted();
      if (!done) onChunk?.();
      buffer += decoder.decode(value, { stream: !done });
      let boundary: number;
      while ((boundary = buffer.search(/\r?\n\r?\n/)) >= 0) {
        const raw = buffer.slice(0, boundary);
        const separator = buffer.slice(boundary).match(/^\r?\n\r?\n/)?.[0] ?? "\n\n";
        buffer = buffer.slice(boundary + separator.length);
        let event: string | undefined;
        const data: string[] = [];
        for (const line of raw.split(/\r?\n/)) {
          if (line.startsWith("event:")) event = line.slice(6).trimStart();
          else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
        }
        if (data.length) yield { ...(event ? { event } : {}), data: data.join("\n") };
      }
      if (done) break;
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
