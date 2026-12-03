import { ChatGptPlanResponsesProvider, buildChatGptPlanResponsesBody, fetchOpenIdConfiguration, validateIdToken } from "./chatgpt-plan.js";
import { subscriptionThinkingCapability } from "./thinking-control.js";
import type { ChatGptPlanModelView } from "@clew/capture-contracts";
import type { ModelProvider, ModelProviderRequest, ModelProviderResponse, ModelProviderStreamEvent } from "./index.js";

export const CODEX_SUBSCRIPTION_PROVIDER = "openai-codex-subscription";
export const CODEX_ISSUER = "https://auth.openai.com";
export const CODEX_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
export const CODEX_REDIRECT_URI = "http://localhost:1455/auth/callback";
export const CODEX_RESOURCE = "https://chatgpt.com/backend-api/codex";
// Catalog compatibility version verified against the published Codex 0.172.0 protocol.
// Older versions can return HTTP 200 with an empty catalog for an authorized account.
export const CODEX_CATALOG_VERSION = "0.172.0";
export interface CodexCredentials {
  channel: "codex_subscription";
  accessToken: string;
  refreshToken: string;
  idToken: string;
  accountId: string;
  subject: string;
  email?: string;
  expiresAt: string;
}
export class CodexProtocolError extends Error {
  constructor(message: string, readonly status?: number, readonly code?: string) { super(message); }
}
export async function codexTokens(body: URLSearchParams, fetchImpl: typeof fetch, previous?: CodexCredentials, nonce?: string): Promise<CodexCredentials> {
  const response = await fetchImpl(`${CODEX_ISSUER}/oauth/token`, { method: "POST", redirect: "error", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: body.toString() });
  if (!response.ok) {
    const error = await response.json().catch(() => ({})) as { error?: unknown };
    const code = typeof error.error === "string" && /^[a-z_]+$/.test(error.error) ? error.error : undefined;
    throw new CodexProtocolError(`Codex 授权请求失败（HTTP ${response.status}）。`, response.status, code);
  }
  const value: any = await response.json();
  if (typeof value.access_token !== "string" || !value.access_token || (!previous && (typeof value.id_token !== "string" || typeof value.refresh_token !== "string"))) throw new CodexProtocolError("Codex 授权响应缺少凭据。");
  const idToken = value.id_token ?? previous?.idToken;
  const identity = value.id_token ? await validateIdToken(idToken, { fetchImpl, discovery: await fetchOpenIdConfiguration(fetchImpl, CODEX_ISSUER), clientId: CODEX_CLIENT_ID, nonce }) : previous!;
  // Claims are only read from an issuer-signed token returned by the token exchange.
  const claims = JSON.parse(Buffer.from(idToken.split(".")[1], "base64url").toString("utf8"));
  const accountId = claims["https://api.openai.com/auth"]?.chatgpt_account_id;
  if (typeof accountId !== "string" || !accountId) throw new CodexProtocolError("Codex 授权未提供订阅账号标识。");
  if (previous && (identity.subject !== previous.subject || accountId !== previous.accountId)) throw new CodexProtocolError("刷新后的订阅账号发生变化，请重新授权。");
  const accessClaims = (() => { try { return JSON.parse(Buffer.from(value.access_token.split(".")[1], "base64url").toString("utf8")); } catch { return {}; } })();
  const expires = typeof value.expires_in === "number" && value.expires_in > 0 ? Date.now() + value.expires_in * 1000 : typeof accessClaims.exp === "number" ? accessClaims.exp * 1000 : undefined;
  if (!expires || !Number.isFinite(expires)) throw new CodexProtocolError("Codex 授权未提供有效期。");
  return { channel: "codex_subscription", accessToken: value.access_token, refreshToken: value.refresh_token ?? previous!.refreshToken,
    idToken, accountId, subject: identity.subject, email: identity.email, expiresAt: new Date(expires).toISOString() };
}
export async function listCodexModels(credentials: Pick<CodexCredentials, "accessToken" | "accountId">, fetchImpl: typeof fetch = fetch): Promise<ChatGptPlanModelView[]> {
  const url = new URL(`${CODEX_RESOURCE}/models`); url.searchParams.set("client_version", process.env.CLEW_CODEX_CLIENT_VERSION ?? CODEX_CATALOG_VERSION);
  const response = await fetchImpl(url, { headers: { Authorization: `Bearer ${credentials.accessToken}`, "ChatGPT-Account-Id": credentials.accountId, originator: "clew" }, redirect: "error" });
  if (!response.ok) throw new CodexProtocolError(`无法获取 Codex 模型目录（HTTP ${response.status}）。`, response.status);
  const value: any = await response.json();
  if (!Array.isArray(value.models)) throw new CodexProtocolError("Codex 模型目录格式无效。");
  const models = value.models.flatMap((entry: any) => entry?.visibility === "list" && typeof entry.slug === "string" && entry.slug
    ? [{ slug: entry.slug, displayName: typeof entry.display_name === "string" ? entry.display_name : entry.slug,
      thinkingCapability: subscriptionThinkingCapability(entry) }] : []);
  if (!models.length) throw new CodexProtocolError("授权已连接，但 Codex 返回了空模型目录。请刷新目录；若仍为空，请检查订阅模型权限及服务端目录协议版本。");
  return models;
}
const codexHeaders = (c: Pick<CodexCredentials, "accountId">): Record<string, string> => ({
  "ChatGPT-Account-Id": c.accountId,
  originator: "clew",
});

/** Separate identity and transport settings; only Responses event decoding is shared. */
export class CodexSubscriptionResponsesProvider implements ModelProvider {
  readonly name = CODEX_SUBSCRIPTION_PROVIDER;
  readonly physicalRequestsInstrumented = true;
  private readonly responses: ChatGptPlanResponsesProvider;
  constructor(options: {
    credentials: () => Promise<Pick<CodexCredentials, "accessToken" | "accountId">>;
    refreshCredentials?: (failedAccessToken: string) => Promise<Pick<CodexCredentials, "accessToken" | "accountId">>;
    fetchImpl?: typeof fetch;
    onAuthenticationError?: () => void;
  }) {
    this.responses = new ChatGptPlanResponsesProvider({
      baseUrl: CODEX_RESOURCE,
      fetchImpl: options.fetchImpl,
      credentials: async () => {
        const current = await options.credentials();
        return { accessToken: current.accessToken, headers: codexHeaders(current) };
      },
      ...(options.refreshCredentials
        ? {
            refreshCredentials: async (failedAccessToken: string) => {
              const refreshed = await options.refreshCredentials!(failedAccessToken);
              return { accessToken: refreshed.accessToken, headers: codexHeaders(refreshed) };
            },
          }
        : {}),
      onAuthenticationError: options.onAuthenticationError,
      requestBody: (request) => {
        const body = buildChatGptPlanResponsesBody(request);
        const systemMessages = request.chatMessages?.length
          ? request.chatMessages.filter((item) => item.role === "system").map((item) => item.content).join("\n\n")
          : (request.envelope?.messages.filter((item) => item.role === "system").map((item) => item.content).join("\n\n") ?? "");
        return { ...body, instructions: systemMessages, store: false, stream: true };
      },
    });
  }
  complete(request: ModelProviderRequest): Promise<ModelProviderResponse> { return this.responses.complete(request); }
  completeStream(request: ModelProviderRequest): AsyncIterable<ModelProviderStreamEvent> { return this.responses.completeStream(request); }
}
