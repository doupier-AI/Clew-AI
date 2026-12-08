import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { fromNodeHeaders } from "better-auth/node";
import { WebsiteSecrets } from "./crypto.js";
import { createWebsiteAuth, type SendWebsiteOtp } from "./auth.js";
import { WebsiteAccounts, WebsiteError } from "./accounts.js";
import { WebsiteRuntimes } from "./runtimes.js";
import {
  isValidTrustedProxyEntry,
  matchesTrustedProxy,
  normalizeClientIp,
  parseOptionalFilingRecord,
  resolveClientIp,
  WEBSITE_MODELS,
  type WebsiteConfig,
} from "./config.js";
import {
  parseAnonymousAntiAbuseInput,
  WebsiteAntiAbuse,
  type AntiAbuseChallengeVerifier,
  type ChallengeRateLimitOptions,
  type WebsiteAntiAbuseConfig,
} from "./anti-abuse.js";
import { createStaticWebHandler, parseOnboardingMediaBaseUrl } from "../static-web.js";
import type { ResearchGenerationProvider } from "../research.js";
import { WebsiteBilling, money, type WebsiteBillingConfig } from "./billing.js";
import type { ModelProvider } from "@clew/model-gateway";
import { DEFAULT_PROVIDER_REGISTRY, resolveThinkingCapability, CodexProtocolError, sanitizeSensitiveText } from "@clew/model-gateway";
import type { ProviderProfile } from "@clew/capture-contracts";
import { WebsiteDeletions } from "./deletions.js";
import { waitForIdle } from "../drain.js";
import { WebsiteConnections } from "./connections.js";
import { ChatGptPlanConnectionError } from "../chatgpt-plan-connection.js";
import { testProviderProfileStateless, ValidationError } from "../service.js";
import { officialDeepSeekPrices } from "./deepseek-prices.js";
import { listOfficialPriceCatalog } from "./price-catalog.js";
import { explainUsagePricing, type FrozenPrice } from "./pricing.js";
import { WebsiteHealthMonitor } from "./system-health.js";
import { WebsiteTelemetry, type WebsiteTelemetryOptions } from "./telemetry.js";
import { parseStrictUtcDay } from "./usage-audit.js";
import { exportAdminDiagnostics } from "./diagnostics.js";
import {
  backfillTelemetryFromWorkspacesOnce,
  inspectAdminSessionTree,
  inspectAdminUserProfile,
  listAdminUserWorkspaceSessions,
  runAdminGlobalSearch,
} from "./admin-inspector.js";
import type {
  AdminTimeGranularity,
  AdminTimeRangePreset,
  AdminUsageCallFamily,
  TelemetryAnomalyFlag,
  TelemetryFundingSource,
  TelemetryTurnStatus,
} from "@clew/capture-contracts";

export interface PublicRoutePolicy {
  readonly method: "GET" | "POST";
  readonly rateLimit: "read-only-static" | "better-auth" | "custom";
  readonly writesDb: boolean;
}

/**
 * 声明式免登录公开路由安全策略清单（架构 Lint L2 强校验）：
 * 所有位于 getSession() 鉴权守卫之前的公开 HTTP 路由必须登记于此；
 * 凡 writesDb 为 true 的公开写入口必须绑定限流策略（better-auth 或 custom），严禁裸露写库。
 */
export const PUBLIC_ROUTE_POLICIES: Record<string, PublicRoutePolicy> = {
  "/health": { method: "GET", rateLimit: "read-only-static", writesDb: false },
  "/v1/site": { method: "GET", rateLimit: "read-only-static", writesDb: false },
  "/v1/auth/trial-challenge": { method: "POST", rateLimit: "custom", writesDb: true },
  "/v1/auth/sign-in/anonymous": { method: "POST", rateLimit: "better-auth", writesDb: true },
  "/v1/auth/email-otp/send-verification-otp": { method: "POST", rateLimit: "better-auth", writesDb: true },
  "/v1/auth/sign-in/email-otp": { method: "POST", rateLimit: "better-auth", writesDb: true },
  "/v1/auth/email-otp/request-email-change": { method: "POST", rateLimit: "better-auth", writesDb: true },
  "/v1/auth/email-otp/change-email": { method: "POST", rateLimit: "better-auth", writesDb: true },
  "/v1/auth/sign-out": { method: "POST", rateLimit: "better-auth", writesDb: true },
};

const AUTH_ALLOWED_POST_PATHS = new Set(
  Object.entries(PUBLIC_ROUTE_POLICIES)
    .filter(([pathname, policy]) => pathname.startsWith("/v1/auth/") && policy.method === "POST")
    .map(([pathname]) => pathname),
);

export function validateWebsiteRequest(request: IncomingMessage, origin: string): void {
  const expected = new URL(origin);
  const method = request.method ?? "GET";
  if (request.headers.host?.toLowerCase() !== expected.host.toLowerCase()) throw new WebsiteError(403, "invalid_host", "请求域名不匹配。");
  if (request.headers.origin && request.headers.origin !== origin) throw new WebsiteError(403, "invalid_origin", "不允许跨站请求。");
  if (!["GET", "HEAD", "OPTIONS"].includes(method) && request.headers.origin !== origin) throw new WebsiteError(403, "invalid_origin", "写入请求必须来自本站。");
  if (request.headers["sec-fetch-site"] === "cross-site") {
    const pathname = (request.url ?? "/").split("?", 1)[0] ?? "/";
    const isApiOrHealth = pathname === "/health" || pathname === "/v1" || pathname.startsWith("/v1/");
    const isTopLevelNavigation =
      (method === "GET" || method === "HEAD")
      && !isApiOrHealth
      && request.headers["sec-fetch-mode"] === "navigate"
      && request.headers["sec-fetch-dest"] === "document";
    if (!isTopLevelNavigation) {
      throw new WebsiteError(403, "invalid_origin", "不允许跨站请求。");
    }
  }
}

export async function createWebsiteServer(config: WebsiteConfig, options: {
  sendOtp?: SendWebsiteOtp;
  researchProvider?: ResearchGenerationProvider;
  documentParser?: import("../document-parser.js").DocumentParser;
  autoRunTasks?: boolean;
  physicalProvider?: (profile: ProviderProfile) => ModelProvider;
  testRunId?: string;
  maxActiveRuntimes?: number;
  idleTtlMs?: number;
  evictionIntervalMs?: number;
  trashCleanupIntervalMs?: number;
  trashRetentionDays?: number;
  recoveryConcurrency?: number;
  challengeVerifier?: AntiAbuseChallengeVerifier;
  antiAbuseDefaults?: Partial<WebsiteAntiAbuseConfig>;
  challengeRateLimit?: ChallengeRateLimitOptions;
  inviteRateLimit?: ChallengeRateLimitOptions;
  emailAuthRateLimit?: ChallengeRateLimitOptions;
  emailOtpCooldownMs?: number;
  telemetryOptions?: WebsiteTelemetryOptions;
} = {}) {
  for (const entry of config.trustedProxies ?? []) {
    if (!isValidTrustedProxyEntry(entry)) throw new Error(`Invalid trustedProxies entry: ${entry}`);
  }
  const onboardingMediaBaseUrl = parseOnboardingMediaBaseUrl(config.onboardingMediaBaseUrl, {
    production: config.production,
  });
  const icpNumber = parseOptionalFilingRecord(config.icpNumber, "CLEW_ICP_NUMBER");
  const psbRecord = parseOptionalFilingRecord(config.psbRecord, "CLEW_PSB_RECORD");
  const onboardingMediaOrigin = onboardingMediaBaseUrl
    ? new URL(onboardingMediaBaseUrl).origin
    : undefined;
  await mkdir(config.dataRoot, { recursive: true, mode: 0o700 });
  const database = new DatabaseSync(join(config.dataRoot, "accounts.sqlite"));
  let startupRuntimes: WebsiteRuntimes | undefined;
  let startupTelemetry: WebsiteTelemetry | undefined;
  let startupBilling: WebsiteBilling | undefined;
  try {
    database.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000");
    const secrets = new WebsiteSecrets(config.secret);
    const accounts = new WebsiteAccounts(database, config.adminEmails);
    const secretId = createHash("sha256").update(secrets.derive("data-identity")).digest("hex");
    const savedSecretId = database.prepare("SELECT value FROM website_settings WHERE key='secret_identity'").get() as { value: string } | undefined;
    if (savedSecretId && savedSecretId.value !== secretId) throw new Error("Website secret does not match this data directory; restore its original secret");
    database.prepare("INSERT OR IGNORE INTO website_settings VALUES ('secret_identity',?)").run(secretId);
    const auth = await createWebsiteAuth(database, config, secrets, options.sendOtp);
    const antiAbuse = new WebsiteAntiAbuse(database, secrets, options.challengeVerifier, {
      challengeRateLimit: options.challengeRateLimit,
      inviteRateLimit: options.inviteRateLimit,
      emailAuthRateLimit: options.emailAuthRateLimit,
      emailOtpCooldownMs: options.emailOtpCooldownMs,
    });
    const billing = new WebsiteBilling(database, accounts, { auditPath: process.env.CLEW_USAGE_AUDIT_DB ?? join(config.dataRoot, "usage-audit.sqlite"),
      environment: config.production ? "production" : "development", testRunId: options.testRunId, antiAbuseDefaults: options.antiAbuseDefaults });
    startupBilling = billing;
    const validate = (request: IncomingMessage) => validateWebsiteRequest(request, config.origin);
    const connections = new WebsiteConnections(database, secrets, config.platform);
    const healthMonitor = new WebsiteHealthMonitor(config.dataRoot);
    const telemetry = new WebsiteTelemetry(join(config.dataRoot, "admin-telemetry.sqlite"), {
      ...options.telemetryOptions,
      onError: (err) => {
        options.telemetryOptions?.onError?.(err);
        const msg = err instanceof Error ? err.message : String(err);
        if (/SQLITE_BUSY|database is locked/i.test(msg)) {
          healthMonitor.recordEvent({ category: "sqlite_busy", code: "telemetry_sqlite_busy", message: "Telemetry SQLite busy" });
        }
      },
    });
    startupTelemetry = telemetry;
    const runtimes = new WebsiteRuntimes(config.dataRoot, accounts, secrets, validate, billing, connections, {
      ...options,
      onHealthEvent: (event) => healthMonitor.recordEvent(event),
      telemetry,
    });
    startupRuntimes = runtimes;
    const deletions = new WebsiteDeletions(join(config.dataRoot, "privacy"), accounts, runtimes, telemetry);
    await deletions.recover();
    await runtimes.backfillHasPersonalProviderOnce();
    if (options.autoRunTasks !== false) await runtimes.recoverPendingAccounts({ concurrency: options.recoveryConcurrency });
    healthMonitor.recordEvent({ category: "lifecycle", code: "server_started", message: "Website server initialized" });
    const staticWeb = config.webRoot
      ? createStaticWebHandler(config.webRoot, onboardingMediaOrigin ? { onboardingMediaOrigin } : undefined)
      : undefined;
    const sessionResponses = new Map<string, Set<ServerResponse>>();
    const emailAvailable = Boolean(config.smtp || options.sendOtp);
    async function getSession(request: IncomingMessage, response: ServerResponse) {
      const result = await auth.getSession(fromNodeHeaders(request.headers));
      request.headers.cookie = result.requestHeaders.get("cookie") ?? undefined;
      forwardCookies(result.headers, response);
      return result.response;
    }
    let closing = false;
    let closingPromise: Promise<void> | undefined;
    let requests = 0;
    const server = createServer(async (request, response) => {
      requests += 1;
      let recordedHealthError = false;
      response.once("finish", () => {
        if (!recordedHealthError && response.statusCode >= 500) {
          healthMonitor.recordEvent({
            category: "http_5xx",
            code: `http_${response.statusCode}`,
            message: `HTTP ${response.statusCode} ${request.method ?? ""}`.trim(),
            route: request.url,
            statusCode: response.statusCode,
          });
        }
      });
      response.setHeader("Cache-Control", "private, no-store");
      response.setHeader("X-Content-Type-Options", "nosniff");
      response.setHeader("Referrer-Policy", "same-origin");
      try {
        validate(request);
        const url = new URL(request.url ?? "/", config.origin);
        if (url.pathname === "/health" && request.method === "GET") return json(response, closing ? 503 : 200, { status: closing ? "maintenance" : "ok", version: process.env.CLEW_RELEASE_SHA ?? "development" });
        if (staticWeb && await staticWeb.tryServe(request, response, url)) return;
        if (url.pathname === "/v1/site" && request.method === "GET") {
          const cfg = billing.config();
          const platformAvailable = cfg.enabled && billing.globalAvailable() > 0;
          const trialActive = cfg.enabled && cfg.trialCny > 0;
          const trialAntiAbuseEnabled = trialActive && cfg.antiAbuse.enabled;
          const trialChallengeRequired = trialAntiAbuseEnabled && cfg.antiAbuse.requirePow;
          const trialFingerprintEnabled = trialAntiAbuseEnabled && cfg.antiAbuse.dedupeFingerprint;
          return json(response, 200, {
            authentication: "guest",
            guestAccessEnabled: cfg.guestAccessEnabled,
            emailAvailable,
            platformAvailable,
            ...(trialAntiAbuseEnabled ? { trialAntiAbuseEnabled: true } : {}),
            ...(trialChallengeRequired ? { trialChallengeRequired: true } : {}),
            ...(trialFingerprintEnabled ? { trialFingerprintEnabled: true } : {}),
            ...(platformAvailable && cfg.emailBindBonusCny > 0 ? { emailBindBonusCny: cfg.emailBindBonusCny } : {}),
            ...(onboardingMediaBaseUrl ? { onboardingMediaBaseUrl } : {}),
            ...(icpNumber ? { icpNumber } : {}),
            ...(psbRecord ? { psbRecord } : {}),
          });
        }
        if (closing) throw new WebsiteError(503, "maintenance", "服务正在维护，请稍后重试。");
        if (url.pathname.startsWith("/v1/auth/")) {
          if (request.method !== "POST" || !AUTH_ALLOWED_POST_PATHS.has(url.pathname)) throw new WebsiteError(404, "not_found", "接口不存在。");
          const headers = fromNodeHeaders(request.headers);
          headers.delete("x-clew-client-ip");
          const remoteIp = normalizeClientIp(request.socket.remoteAddress);
          const forwardedFor = headers.get("x-forwarded-for")?.trim();
          const clientIp = resolveClientIp(request.socket.remoteAddress, forwardedFor, config.trustedProxies);
          if (!(matchesTrustedProxy(remoteIp, config.trustedProxies) && forwardedFor)) {
            if (forwardedFor) {
              healthMonitor.recordUntrustedProxyHeader(url.pathname);
            }
            headers.delete("x-forwarded-for");
            if (remoteIp) headers.set("x-clew-client-ip", remoteIp);
          }
          if (url.pathname === "/v1/auth/trial-challenge") {
            await readBody(request);
            const cfg = billing.config();
            if (!cfg.guestAccessEnabled) {
              throw new WebsiteError(403, "guest_access_disabled", "当前暂未开放访客匿名入口，请使用邮箱验证码登录或注册。");
            }
            const challenge = antiAbuse.issueChallenge({
              clientIp,
              config: cfg.antiAbuse,
              billingEnabled: cfg.enabled,
              trialCny: cfg.trialCny,
            });
            return json(response, 200, challenge);
          }
          const current = await getSession(request, response);
          // 同步 getSession 迁移历史 better-auth.session_token 后的命名空间 Cookie 到后续 auth.handler 请求头。
          if (request.headers.cookie) {
            headers.set("cookie", request.headers.cookie);
          }
          const starting = url.pathname.endsWith("/sign-in/anonymous");
          if (current) {
            accounts.ensure(current.user);
            if (!starting && request.headers["x-clew-user"] && request.headers["x-clew-user"] !== current.user.id) throw new WebsiteError(401, "account_changed", "身份已切换，请重新打开页面。");
          }
          const input = await readBody(request);
          const inviteCode = starting && typeof input.inviteCode === "string" && input.inviteCode.trim()
            ? input.inviteCode.trim()
            : undefined;
          const antiAbuseInput = starting ? parseAnonymousAntiAbuseInput(input) : undefined;
          // Bootstrap is idempotent and never accepts a client-selected owner or role.
          if (starting && current) return json(response, 200, { success: true });
          if (starting && !current && inviteCode) {
            antiAbuse.enforceInviteRateLimit({ clientIp });
          }
          if (starting && !current && !billing.config().guestAccessEnabled) {
            if (!inviteCode) {
              throw new WebsiteError(403, "guest_access_disabled", "当前暂未开放访客匿名入口，请使用邮箱验证码登录或注册。");
            }
            const gate = billing.inspectInviteForGuestGate(
              inviteCode,
              secrets,
              antiAbuseInput?.deviceNonce,
              undefined,
              antiAbuseInput?.fingerprint,
            );
            if (!gate.active) {
              throw new WebsiteError(403, "guest_access_disabled", gate.reason ?? "当前暂未开放访客匿名入口，请使用邮箱验证码登录或注册。");
            }
          }
          const isEmailOtpSend = url.pathname.endsWith("/email-otp/send-verification-otp");
          const isEmailOtpSignIn = url.pathname.endsWith("/sign-in/email-otp");
          const isEmailChangeRequest = url.pathname.endsWith("/request-email-change");
          const isEmailChange = url.pathname.endsWith("/change-email");
          const binding = isEmailChangeRequest || isEmailChange;
          if (!starting && !url.pathname.endsWith("/sign-out") && !emailAvailable) throw new WebsiteError(503, "email_unavailable", "邮箱服务暂未开放，可以继续以访客身份体验。");
          const emailAuthFingerprint = (isEmailOtpSignIn || isEmailChange) && typeof input.fingerprint === "string" && input.fingerprint.trim()
            ? input.fingerprint.trim()
            : undefined;
          if (isEmailOtpSignIn || isEmailChange) {
            delete input.fingerprint;
          }
          // 在触碰 SQLite `"user"` 存在性查询与早退 404/409 前先执行内存按 IP 滑动窗口限流，防无上限静默邮箱枚举。
          if ((isEmailOtpSend || isEmailOtpSignIn || binding) && (config.production || options.emailAuthRateLimit)) {
            antiAbuse.enforceEmailAuthRateLimit({ clientIp });
          }
          if (binding) {
            if (!current) throw new WebsiteError(401, "unauthorized", "请先打开网站建立访客身份。");
            if (current.user.emailVerified) throw new WebsiteError(409, "email_already_bound", "当前记录已绑定邮箱。");
            if (typeof input.newEmail === "string") {
              const newEmail = input.newEmail.trim().toLowerCase();
              input.newEmail = newEmail;
              if (database.prepare('SELECT id FROM "user" WHERE email=?').get(newEmail)) throw new WebsiteError(409, "email_in_use", "该邮箱已有账号，请选择登录已有账号。当前访客记录不会自动合并。");
            }
          }
          if (typeof input.email === "string") input.email = input.email.trim().toLowerCase();
          if (isEmailOtpSend && input.type !== "sign-in") throw new WebsiteError(400, "invalid_request", "请使用邮箱登录。");
          // 严格区分服务端意图：已登录匿名访客态调「登录已有账号」仅允许切换至已注册邮箱账号，
          // 未注册邮箱立即拒绝并提示切回「绑定邮箱保存当前记录」，严禁静默建空白新号销毁原访客会话。
          if (current && !current.user.emailVerified && (isEmailOtpSend || isEmailOtpSignIn)) {
            const targetEmail = typeof input.email === "string" ? input.email : "";
            const existingEmailUser = targetEmail
              ? database.prepare('SELECT id FROM "user" WHERE email=? AND emailVerified != 0').get(targetEmail) as { id: string } | undefined
              : undefined;
            if (!existingEmailUser) {
              throw new WebsiteError(
                404,
                "email_not_registered",
                "该邮箱尚未注册账号。如需保留当前访客记录，请切换至「绑定邮箱保存当前记录」。",
              );
            }
          }
          let otpCooldownLease: { key: string; timestamp: number } | undefined;
          const otpCooldownTarget = isEmailOtpSend && typeof input.email === "string"
            ? input.email
            : isEmailChangeRequest && typeof input.newEmail === "string"
              ? input.newEmail
              : "";
          if (otpCooldownTarget) {
            otpCooldownLease = antiAbuse.acquireEmailOtpCooldown(otpCooldownTarget);
          }
          const verifierResult = starting && antiAbuseInput
            ? await antiAbuse.verifyExternalChallenge({ clientIp, antiAbuseInput })
            : { ok: true };
          const body = JSON.stringify(starting ? {} : input);
          headers.delete("content-length");
          let result: Response;
          try {
            result = await auth.handler(new Request(url, { method: request.method, headers, body }));
          } catch (error) {
            antiAbuse.releaseEmailOtpCooldown(otpCooldownLease);
            throw error;
          }
          if (!result.ok) {
            antiAbuse.releaseEmailOtpCooldown(otpCooldownLease);
            forwardCookies(result.headers, response);
            return json(response, result.status, { error: { code: "authentication_failed", message: result.status === 429
              ? "请求较频繁，请稍后再试。" : result.status >= 500 ? "邮件服务暂时不可用，请稍后重试。"
                : "邮箱或验证码无效或已过期，请核对后重试或重新获取验证码。" } });
          }
          let trialGrantResponse: { grantedCny: number; decision: string; reason?: string } | undefined;
          let inviteRedeemResponse: import("@clew/capture-contracts").WebsiteInviteRedeemResult | undefined;
          if (starting && !current) {
            let createdUser: { id: string; email: string; emailVerified: boolean } | undefined;
            try {
              const authPayload = await result.clone().json() as { user?: { id?: unknown; email?: unknown; emailVerified?: unknown } };
              if (typeof authPayload?.user?.id === "string") {
                createdUser = {
                  id: authPayload.user.id,
                  email: typeof authPayload.user.email === "string" ? authPayload.user.email : "",
                  emailVerified: Boolean(authPayload.user.emailVerified),
                };
              }
            } catch { /* Fallback to newly issued session cookie below. */ }
            if (!createdUser) {
              const issuedCookies = result.headers.getSetCookie().map(value => value.split(";")[0]).join("; ");
              if (issuedCookies) {
                const probeHeaders = new Headers();
                probeHeaders.set("cookie", issuedCookies);
                const createdSession = await auth.getSession(probeHeaders);
                if (createdSession.response?.user) {
                  createdUser = {
                    id: createdSession.response.user.id,
                    email: createdSession.response.user.email,
                    emailVerified: createdSession.response.user.emailVerified,
                  };
                }
              }
            }
            if (createdUser) {
              let provisioned;
              try {
                provisioned = billing.provisionGuestAccount({
                  user: createdUser,
                  antiAbuse,
                  clientIp,
                  antiAbuseInput: antiAbuseInput ?? {},
                  verifierResult,
                  inviteCode,
                  secrets,
                });
              } catch (error) {
                if (error instanceof WebsiteError && error.code === "guest_access_disabled") {
                  // 关闭公网访客入口且专属邀请在并发/原子事务中未能核销：立即撤销 Better Auth 刚建的临时 user/session，不下发 Cookie。
                  database.prepare('DELETE FROM "session" WHERE userId = ?').run(createdUser.id);
                  database.prepare('DELETE FROM "user" WHERE id = ?').run(createdUser.id);
                }
                throw error;
              }
              if (provisioned.inviteResult) {
                inviteRedeemResponse = provisioned.inviteResult;
              }
              if (provisioned.decision !== "disabled_or_zero") {
                trialGrantResponse = {
                  grantedCny: provisioned.grantedCny,
                  decision: provisioned.decision,
                  ...(provisioned.reason ? { reason: provisioned.reason } : {}),
                };
              }
            } else if (!billing.config().guestAccessEnabled) {
              throw new WebsiteError(403, "guest_access_disabled", "当前暂未开放访客匿名入口，请使用邮箱验证码登录或注册。");
            }
          }
          let emailBindBonusGrantedCny = 0;
          if (isEmailOtpSignIn) {
            let signedInUserId: string | undefined;
            try {
              const authPayload = await result.clone().json() as { user?: { id?: unknown } };
              if (typeof authPayload?.user?.id === "string") {
                signedInUserId = authPayload.user.id;
              }
            } catch { /* Fallback to newly issued session cookie below. */ }
            if (!signedInUserId) {
              const issuedCookies = result.headers.getSetCookie().map(value => value.split(";")[0]).join("; ");
              if (issuedCookies) {
                const probeHeaders = new Headers();
                probeHeaders.set("cookie", issuedCookies);
                const createdSession = await auth.getSession(probeHeaders);
                if (createdSession.response?.user?.id) {
                  signedInUserId = createdSession.response.user.id;
                }
              }
            }
            if (signedInUserId) {
              const committed = database.prepare('SELECT id, email, emailVerified FROM "user" WHERE id=?').get(signedInUserId) as { id: string; email?: string | null; emailVerified?: number } | undefined;
              const committedUser = {
                id: signedInUserId,
                email: typeof committed?.email === "string" ? committed.email : "",
                emailVerified: Boolean(committed?.emailVerified),
              };
              try {
                const provisioned = billing.provisionEmailAccount({
                  user: committedUser,
                  secrets,
                  fingerprint: emailAuthFingerprint,
                  antiAbuse,
                  clientIp,
                });
                emailBindBonusGrantedCny = provisioned.grantedCny;
              } catch (error) {
                if (error instanceof WebsiteError && error.code === "account_unavailable") {
                  // 被停用或正在注销的账号：立即删除 Better Auth 刚建的 "session" 行，不下发 Set-Cookie，且保留调用方原会话。
                  accounts.revokeSessions(signedInUserId);
                }
                throw error;
              }
            }
          }
          if (isEmailChange && current) {
            // 严格从已提交的 "user" 表读取真实 email 与 emailVerified=1，绝不盲信客户端请求体 input.newEmail。
            const committedUser = database.prepare('SELECT email, emailVerified FROM "user" WHERE id=?').get(current.user.id) as { email?: string | null; emailVerified?: number } | undefined;
            const boundEmail = committedUser?.emailVerified && typeof committedUser.email === "string"
              ? committedUser.email.trim().toLowerCase()
              : "";
            if (boundEmail) {
              const bonus = billing.grantEmailBindBonus({
                userId: current.user.id,
                email: boundEmail,
                secrets,
                fingerprint: emailAuthFingerprint,
                antiAbuse,
                clientIp,
                markNonAnonymous: true,
                auditReason: "首次绑定邮箱奖励",
              });
              emailBindBonusGrantedCny = bonus.grantedCny;
            } else {
              database.prepare('UPDATE "user" SET isAnonymous=0 WHERE id=?').run(current.user.id);
            }
          }
          if (current && (url.pathname.endsWith("/sign-out") || isEmailOtpSignIn)) {
            database.prepare('DELETE FROM "session" WHERE id=?').run(current.session.id);
            const loaded = runtimes.getLoaded(current.user.id);
            if (loaded) {
              await loaded.manage(async () => {
                await loaded.service.codexSubscription.invalidateSession(current.session.id);
                await loaded.service.chatGptPlan.invalidateSession(current.session.id);
              }).catch(() => undefined);
            }
            for (const pending of sessionResponses.get(current.session.id) ?? []) pending.destroy();
          }
          // 仅在建号发额、绑定奖励与会话清理全部成功提交后再写出 Set-Cookie 响应头。
          forwardCookies(result.headers, response);
          return json(response, 200, {
            success: true,
            ...(trialGrantResponse ? { trialGrant: trialGrantResponse } : {}),
            ...(inviteRedeemResponse ? { invite: inviteRedeemResponse } : {}),
            ...(emailBindBonusGrantedCny > 0 ? { emailBindBonusCny: emailBindBonusGrantedCny } : {}),
          });
        }
        const session = await getSession(request, response);
        if (!session) throw new WebsiteError(401, "unauthorized", "请重新连接 Clew。");
        const account = accounts.ensure(session.user);
        if (request.headers["x-clew-user"] && request.headers["x-clew-user"] !== account.userId) throw new WebsiteError(401, "account_changed", "账号已切换，请重新打开页面。");
        billing.ensureWallet(account.userId);
        if (!url.pathname.startsWith("/v1/admin/")) {
          telemetry.recordDailyActive(account.userId);
        }
        const connected = sessionResponses.get(session.session.id) ?? new Set<ServerResponse>();
        sessionResponses.set(session.session.id, connected); connected.add(response);
        let expiration: ReturnType<typeof setTimeout>;
        const expire = () => {
          const remaining = new Date(session.session.expiresAt).getTime() - Date.now();
          if (remaining <= 0) { response.destroy(); return; }
          // Node timers accept at most a signed 32-bit millisecond duration.
          expiration = setTimeout(expire, Math.min(remaining, 2_147_483_647)); expiration.unref();
        };
        expire();
        response.once("close", () => { clearTimeout(expiration); connected.delete(response); if (!connected.size) sessionResponses.delete(session.session.id); });
        if (url.pathname === "/v1/me" && request.method === "GET") return json(response, 200, { id: account.userId, email: session.user.emailVerified ? session.user.email : null,
          guest: !session.user.emailVerified, emailAvailable, role: account.role });
        if (url.pathname === "/v1/me" && request.method === "DELETE") {
          const body = await readBody(request);
          if (body.confirmation !== (session.user.emailVerified ? session.user.email : "删除")) throw new WebsiteError(400, "confirmation_required", "请填写删除确认内容。");
          await deletions.remove(account);
          return json(response, 200, { deleted: true });
        }
        if (url.pathname === "/v1/admin/accounts") {
          if (account.role !== "admin") throw new WebsiteError(403, "forbidden", "需要管理员权限。");
          if (request.method === "GET") {
            const hasPaginationOrFilter = [
              "limit", "cursor", "page", "pageSize", "status", "query", "activity",
              "accountType", "hasPersonalProvider", "trialDecision", "sortBy", "sortDir", "paginated",
            ].some((key) => url.searchParams.has(key));
            let limit = hasPaginationOrFilter ? 50 : 200;
            const rawLimitParam = url.searchParams.get("pageSize") ?? url.searchParams.get("limit");
            if (rawLimitParam !== null) {
              if (!/^\d+$/.test(rawLimitParam)) throw new WebsiteError(400, "invalid_request", "limit 参数无效。");
              limit = Number(rawLimitParam);
              if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new WebsiteError(400, "invalid_request", "limit 必须在 1 到 200 之间。");
            }
            let pageNum: number | undefined;
            if (url.searchParams.has("page")) {
              const rawPage = url.searchParams.get("page")!;
              if (!/^\d+$/.test(rawPage) || Number(rawPage) < 1) throw new WebsiteError(400, "invalid_request", "page 参数无效。");
              pageNum = Number(rawPage);
            }
            const rawStatus = url.searchParams.get("status")?.trim();
            let status: "active" | "disabled" | "deleted" | "deleting" | undefined;
            if (rawStatus) {
              if (rawStatus !== "active" && rawStatus !== "disabled" && rawStatus !== "deleted" && rawStatus !== "deleting") {
                throw new WebsiteError(400, "invalid_request", "status 参数无效。");
              }
              status = rawStatus;
            }
            const rawActivity = url.searchParams.get("activity")?.trim();
            let activity: "all" | "active_only" | "zero_only" | undefined;
            if (rawActivity) {
              if (rawActivity !== "all" && rawActivity !== "active_only" && rawActivity !== "zero_only") {
                throw new WebsiteError(400, "invalid_request", "activity 参数无效。");
              }
              activity = rawActivity;
            }
            const rawAccountType = url.searchParams.get("accountType")?.trim();
            let accountType: "all" | "guest" | "email" | "deleted" | undefined;
            if (rawAccountType) {
              if (rawAccountType !== "all" && rawAccountType !== "guest" && rawAccountType !== "email" && rawAccountType !== "deleted") {
                throw new WebsiteError(400, "invalid_request", "accountType 参数无效。");
              }
              accountType = rawAccountType;
            }
            const rawPersonal = url.searchParams.get("hasPersonalProvider")?.trim();
            let hasPersonalProvider: "all" | "yes" | "no" | undefined;
            if (rawPersonal) {
              if (rawPersonal !== "all" && rawPersonal !== "yes" && rawPersonal !== "no") {
                throw new WebsiteError(400, "invalid_request", "hasPersonalProvider 参数无效。");
              }
              hasPersonalProvider = rawPersonal;
            }
            const trialDecision = url.searchParams.get("trialDecision")?.trim() || undefined;
            const sortBy = (url.searchParams.get("sortBy")?.trim() || undefined) as
              | "createdAt" | "lastActiveAt" | "requestCount" | "spentCny" | "availableCny" | undefined;
            const sortDir = (url.searchParams.get("sortDir")?.trim() || undefined) as "asc" | "desc" | undefined;
            const cursor = url.searchParams.get("cursor")?.trim() || undefined;
            const query = url.searchParams.get("query")?.trim() || undefined;
            // 跨 ID 联动搜索：在账号管理中输入 taskId / requestId / sessionId 时自动反查所属 userId。
            const matchedUserIds = query && query.length >= 3
              ? [...new Set([
                  ...billing.findUserIdsByTaskOrRequest(query, 100),
                  ...telemetry.findUserIdsByTaskOrSession(query, 100),
                ])]
              : undefined;
            const page = accounts.listPage({
              limit,
              page: pageNum,
              cursor,
              status,
              query,
              matchedUserIds,
              activity,
              accountType,
              hasPersonalProvider,
              trialDecision,
              sortBy,
              sortDir,
              platformAvailable: billing.config().enabled && billing.globalAvailable() > 0,
            });
            const items = page.accounts.map(({ dataKey: _dataKey, ...item }) => item);
            response.setHeader("X-Total-Count", String(page.total));
            if (page.nextCursor) response.setHeader("X-Next-Cursor", page.nextCursor);
            return json(response, 200, hasPaginationOrFilter
              ? {
                  accounts: items,
                  total: page.total,
                  nextCursor: page.nextCursor,
                  hasMore: page.hasMore,
                  page: page.page,
                  pageSize: page.pageSize,
                  totalPages: page.totalPages,
                }
              : items);
          }
          if (request.method === "PUT") {
            const body = await readBody(request);
            if (typeof body.userId !== "string" || typeof body.disabled !== "boolean" || body.userId === account.userId) throw new WebsiteError(400, "invalid_request", "账号操作无效。");
            accounts.disable(body.userId, body.disabled);
            if (body.disabled) await runtimes.closeUser(body.userId, "account_disabled");
            return json(response, 200, { updated: true });
          }
        }
        if (url.pathname === "/v1/admin/accounts/quota") {
          if (account.role !== "admin") throw new WebsiteError(403, "forbidden", "需要管理员权限。");
          if (request.method === "GET") {
            const userId = url.searchParams.get("userId")?.trim() || undefined;
            let limit = 50;
            if (url.searchParams.has("limit")) {
              const rawLimit = url.searchParams.get("limit")!;
              if (!/^\d+$/.test(rawLimit)) throw new WebsiteError(400, "invalid_request", "limit 参数无效。");
              limit = Number(rawLimit);
            }
            return json(response, 200, { adjustments: billing.listWalletAdjustments({ userId, limit }) });
          }
          if (request.method === "POST") {
            const body = await readBody(request);
            if (
              typeof body.userId !== "string"
              || typeof body.deltaCny !== "number"
              || typeof body.reason !== "string"
              || typeof body.eventId !== "string"
            ) {
              throw new WebsiteError(400, "invalid_request", "请填写目标账号、调额金额、原因与唯一操作标识。");
            }
            const result = billing.adjustWalletQuota({
              userId: body.userId,
              adminUserId: account.userId,
              deltaCny: body.deltaCny,
              reason: body.reason,
              eventId: body.eventId,
            });
            return json(response, 200, result);
          }
        }
        if (url.pathname === "/v1/admin/billing") {
          if (account.role !== "admin") throw new WebsiteError(403, "forbidden", "需要管理员权限。");
          if (request.method === "PUT") {
            const body = await readBody(request);
            if (body.enabled && !connections.list().some(item => item.enabled)) throw new WebsiteError(409, "platform_not_configured", "请先配置服务器的平台 Key、模型和已核实的价格。");
            billing.configure(body as unknown as WebsiteBillingConfig);
          }
          if (["GET", "PUT"].includes(request.method ?? "")) return json(response, 200, { ...billing.overview(), connections: connections.list(), model: config.platform?.model, prices: config.platform?.prices, configured: connections.list().some(item => item.enabled) });
        }
        if (url.pathname === "/v1/admin/billing/reconcile" && request.method === "POST") {
          if (account.role !== "admin") throw new WebsiteError(403, "forbidden", "需要管理员权限。");
          const body = await readBody(request);
          const isQuickResolution = body.resolution === "settle_estimated" || body.resolution === "release_zero";
          if (typeof body.callId !== "string" || typeof body.evidence !== "string" || typeof body.eventId !== "string" || (!isQuickResolution && typeof body.original !== "string")) throw new WebsiteError(400, "invalid_request", "请填写调用标识、原币种金额、账单依据及核对标识。");
          billing.reconcile(body.callId, body as unknown as Parameters<WebsiteBilling["reconcile"]>[1]);
          return json(response, 200, billing.overview());
        }
        if (url.pathname === "/v1/admin/billing/refund" && request.method === "POST") {
          if (account.role !== "admin") throw new WebsiteError(403, "forbidden", "需要管理员权限。");
          const body = await readBody(request);
          if (typeof body.callId !== "string" || typeof body.amountCny !== "string" || typeof body.evidence !== "string" || typeof body.eventId !== "string") throw new WebsiteError(400, "invalid_request", "退款需要请求标识、金额和依据。");
          billing.refund(body.callId, body as unknown as Parameters<WebsiteBilling["refund"]>[1]);
          return json(response, 200, billing.overview());
        }
        if (url.pathname === "/v1/account/usage" && request.method === "GET") return json(response, 200, billing.view(account.userId));
        if (url.pathname === "/v1/chatgpt-plan/authorization" && request.method === "POST") {
          const runtime = await runtimes.get(account.userId);
          return json(response, 200, await runtime.manage(() => runtime.service.chatGptPlan.start(session.session.id)));
        }
        if (url.pathname === "/v1/chatgpt-plan/authorization" && request.method === "DELETE") {
          const runtime = await runtimes.get(account.userId);
          return json(response, 200, await runtime.manage(() => runtime.service.chatGptPlan.cancelAuthorization(session.session.id)));
        }
        if (url.pathname === "/v1/chatgpt-plan/authorization/complete" && request.method === "POST") {
          const body = await readBody(request);
          if (typeof body.callbackUrl !== "string") throw new WebsiteError(400, "invalid_request", "请填写授权回调地址。");
          const runtime = await runtimes.get(account.userId);
          return json(response, 200, await runtime.manage(() => runtime.service.chatGptPlan.complete(body.callbackUrl as string, session.session.id)));
        }
        if (url.pathname.startsWith("/v1/chatgpt-codex/")) {
          const runtime = await runtimes.get(account.userId), connection = runtime.service.codexSubscription;
          await runtime.manage(async () => {
            const path = url.pathname.slice("/v1/chatgpt-codex".length);
            if (path === "/connection" && request.method === "GET") return json(response, 200, await connection.view());
            if (path === "/connection" && request.method === "DELETE") return json(response, 200, await connection.disconnect());
            if (path === "/models" && request.method === "GET") return json(response, 200, await connection.models());
            if (path === "/authorization" && request.method === "POST") return json(response, 200, await connection.start(session.session.id));
            if (path === "/authorization" && request.method === "DELETE") return json(response, 200, await connection.cancelAuthorization(session.session.id));
            if (path === "/authorization/complete" && request.method === "POST") {
              const body = await readBody(request);
              if (typeof body.transactionId !== "string" || typeof body.callbackUrl !== "string") throw new WebsiteError(400, "invalid_request", "请粘贴授权后的回调地址。");
              return json(response, 200, await connection.complete(session.session.id, body.transactionId, body.callbackUrl));
            }
            if (path === "/device/start" && request.method === "POST") return json(response, 200, await connection.start(session.session.id, "device"));
            if (path === "/device/poll" && request.method === "POST") {
              const body = await readBody(request);
              if (typeof body.transactionId !== "string") throw new WebsiteError(400, "invalid_request", "设备授权事务无效。");
              return json(response, 200, await connection.poll(session.session.id, body.transactionId));
            }
            return json(response, 404, { error: { code: "not_found", message: "授权接口不存在。" } });
          });
          return;
        }
        if (url.pathname === "/v1/admin/invites") {
          if (account.role !== "admin") throw new WebsiteError(403, "forbidden", "需要管理员权限。");
          if (request.method === "GET") {
            return json(response, 200, { invites: billing.listInvites() });
          }
          if (request.method === "POST") {
            const body = await readBody(request);
            if (typeof body.grantCny !== "number" || !Number.isFinite(body.grantCny)) {
              throw new WebsiteError(400, "invalid_amount", "单人赠送额度必须为有效数字。");
            }
            if (typeof body.maxUses !== "number" || !Number.isInteger(body.maxUses)) {
              throw new WebsiteError(400, "invalid_request", "最多使用人数必须为整数。");
            }
            const created = billing.createInvite({
              label: typeof body.label === "string" ? body.label : "",
              grantCny: body.grantCny,
              maxUses: body.maxUses,
              expiresAt: body.expiresAt === undefined || body.expiresAt === null ? null : String(body.expiresAt),
              adminUserId: account.userId,
              origin: config.origin,
              secrets,
            });
            return json(response, 201, created);
          }
        }
        const adminInviteClaimsMatch = url.pathname.match(/^\/v1\/admin\/invites\/([^/]+)\/claims$/);
        if (adminInviteClaimsMatch && request.method === "GET") {
          if (account.role !== "admin") throw new WebsiteError(403, "forbidden", "需要管理员权限。");
          let inviteId: string;
          try { inviteId = decodeURIComponent(adminInviteClaimsMatch[1]); }
          catch { throw new WebsiteError(400, "invalid_request", "邀请链接 ID 格式无效。"); }
          return json(response, 200, { claims: billing.listInviteClaims(inviteId) });
        }
        const adminInviteMatch = url.pathname.match(/^\/v1\/admin\/invites\/([^/]+)$/);
        if (adminInviteMatch && request.method === "PATCH") {
          if (account.role !== "admin") throw new WebsiteError(403, "forbidden", "需要管理员权限。");
          let inviteId: string;
          try { inviteId = decodeURIComponent(adminInviteMatch[1]); }
          catch { throw new WebsiteError(400, "invalid_request", "邀请链接 ID 格式无效。"); }
          const body = await readBody(request);
          if (typeof body.enabled !== "boolean") {
            throw new WebsiteError(400, "invalid_request", "请指定 enabled 布尔值。");
          }
          return json(response, 200, { invite: billing.setInviteEnabled(inviteId, body.enabled) });
        }
        if (url.pathname === "/v1/admin/model-connections/test" && request.method === "POST") {
          if (account.role !== "admin") throw new WebsiteError(403, "forbidden", "需要管理员权限。");
          const body = await readBody(request);
          const providerId = typeof body.providerId === "string" ? body.providerId.trim() : "";
          const model = typeof body.model === "string" ? body.model.trim() : "";
          const connectionId = typeof body.id === "string" && body.id.trim() ? body.id.trim() : undefined;
          if (!providerId || !model) throw new WebsiteError(400, "invalid_request", "请选择供应商并填写模型 ID 后再测试。");
          let definition;
          try { definition = DEFAULT_PROVIDER_REGISTRY.get(providerId); }
          catch { throw new WebsiteError(400, "invalid_request", "请选择已支持的供应商类型。"); }
          if (definition.authMode === "chatgpt_oauth") throw new WebsiteError(400, "invalid_request", "订阅授权属于个人账号，不能作为平台通道测试。");
          const existing = connectionId ? connections.get(connectionId) : undefined;
          if (connectionId && !existing) throw new WebsiteError(404, "not_found", "平台连接不存在。");
          if (existing && existing.providerId !== providerId) throw new WebsiteError(400, "invalid_request", "已有连接不能更换供应商类型。");
          const typedKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
          const apiKey = typedKey || (connectionId ? connections.storedKey(connectionId) : undefined);
          if (!apiKey) throw new WebsiteError(400, "invalid_key", "请填写平台 API Key 后再测试。");
          const typedBaseUrl = typeof body.baseUrl === "string" ? body.baseUrl.trim() : "";
          // 安全红线：复用已保存的平台 Key 时严禁向修改后的自定义地址发送请求，防止已存密钥外发。
          if (!typedKey && existing && definition.id.startsWith("custom") && typedBaseUrl && normalizeComparableBaseUrl(typedBaseUrl) !== normalizeComparableBaseUrl(existing.baseUrl)) {
            throw new WebsiteError(400, "invalid_key", "修改自定义地址时请重新填写平台 API Key 后再测试。");
          }
          const baseUrl = (!typedKey && existing) ? existing.baseUrl : (typedBaseUrl || existing?.baseUrl);
          // 独立无状态连通性探测：不借道管理员 WebsiteUserRuntime，不进入用户计费器，绝不污染 usage-audit/成本统计与 LRU 槽位。
          let result;
          try {
            result = await testProviderProfileStateless(
              { providerId, model, apiKey, ...(baseUrl ? { baseUrl } : {}) },
              {
                fetch: runtimes.networkFetch,
                providerTransform: options.physicalProvider
                  ? (_provider, profile) => options.physicalProvider!(profile)
                  : undefined,
              },
            );
          } catch (error) {
            if (error instanceof ValidationError) {
              throw new WebsiteError(400, "invalid_base_url", error.message);
            }
            throw error;
          }
          return json(response, 200, result.ok ? result : { ok: false, error: sanitizeSensitiveText(result.error) });
        }
        if (url.pathname === "/v1/admin/model-connections") {
          if (account.role !== "admin") throw new WebsiteError(403, "forbidden", "需要管理员权限。");
          if (request.method === "GET") return json(response, 200, connections.list());
          if (request.method === "POST") return json(response, 200, await connections.save(await readBody(request) as unknown as Parameters<WebsiteConnections["save"]>[0]));
        }
        const adminConnectionDelete = url.pathname.match(/^\/v1\/admin\/model-connections\/([^/]+)$/);
        if (adminConnectionDelete && request.method === "DELETE") {
          if (account.role !== "admin") throw new WebsiteError(403, "forbidden", "需要管理员权限。");
          let connId: string;
          try { connId = decodeURIComponent(adminConnectionDelete[1]); }
          catch { throw new WebsiteError(400, "invalid_request", "连接 ID 格式无效。"); }
          const deleted = connections.delete(connId);
          if (!deleted) throw new WebsiteError(404, "not_found", "平台连接不存在。");
          return json(response, 200, { deleted: true });
        }
        if (url.pathname === "/v1/admin/model-prices/catalog" && request.method === "GET") {
          if (account.role !== "admin") throw new WebsiteError(403, "forbidden", "需要管理员权限。");
          return json(response, 200, listOfficialPriceCatalog(url.searchParams.get("providerId") ?? undefined));
        }
        if (url.pathname === "/v1/admin/model-prices/deepseek" && request.method === "GET") {
          if (account.role !== "admin") throw new WebsiteError(403, "forbidden", "需要管理员权限。");
          const prices = officialDeepSeekPrices("https://api.deepseek.com", url.searchParams.get("model") ?? "", new Date().toISOString());
          if (!prices) throw new WebsiteError(404, "price_unknown", "尚无这个模型和时段的已核实价格，请核对官方账单后配置。");
          return json(response, 200, prices);
        }
        if (url.pathname === "/v1/admin/billing/adjustments" && request.method === "GET") {
          if (account.role !== "admin") throw new WebsiteError(403, "forbidden", "需要管理员权限。");
          const userId = url.searchParams.get("userId")?.trim() || undefined;
          const kind = url.searchParams.get("kind")?.trim() || undefined;
          const rawPage = url.searchParams.get("page");
          const rawPageSize = url.searchParams.get("pageSize");
          const page = rawPage && /^\d+$/.test(rawPage) ? Math.max(1, Number(rawPage)) : 1;
          const pageSize = rawPageSize && /^\d+$/.test(rawPageSize) ? Math.min(100, Math.max(1, Number(rawPageSize))) : 30;
          return json(response, 200, billing.listBillingAdjustments({ userId, kind, page, pageSize }));
        }
        if (url.pathname === "/v1/admin/search" && request.method === "GET") {
          if (account.role !== "admin") throw new WebsiteError(403, "forbidden", "需要管理员权限。");
          const q = url.searchParams.get("q") ?? "";
          return json(response, 200, runAdminGlobalSearch({ accounts, billing, telemetry, query: q }));
        }
        const adminUserProfileMatch = url.pathname.match(/^\/v1\/admin\/users\/([^/]+)\/profile$/);
        if (adminUserProfileMatch && request.method === "GET") {
          if (account.role !== "admin") throw new WebsiteError(403, "forbidden", "需要管理员权限。");
          let targetUserId: string;
          try { targetUserId = decodeURIComponent(adminUserProfileMatch[1]); }
          catch { throw new WebsiteError(400, "invalid_request", "userId 格式无效。"); }
          return json(response, 200, await inspectAdminUserProfile({ accounts, billing, telemetry, runtimes, userId: targetUserId }));
        }
        const adminUserSessionsMatch = url.pathname.match(/^\/v1\/admin\/users\/([^/]+)\/sessions$/);
        if (adminUserSessionsMatch && request.method === "GET") {
          if (account.role !== "admin") throw new WebsiteError(403, "forbidden", "需要管理员权限。");
          let targetUserId: string;
          try { targetUserId = decodeURIComponent(adminUserSessionsMatch[1]); }
          catch { throw new WebsiteError(400, "invalid_request", "userId 格式无效。"); }
          const sessions = await listAdminUserWorkspaceSessions({ accounts, telemetry, runtimes, userId: targetUserId });
          return json(response, 200, { sessions });
        }
        if (url.pathname === "/v1/admin/sessions/tree" && request.method === "GET") {
          if (account.role !== "admin") throw new WebsiteError(403, "forbidden", "需要管理员权限。");
          const userId = url.searchParams.get("userId")?.trim() ?? "";
          const sessionId = url.searchParams.get("sessionId")?.trim() ?? "";
          return json(response, 200, await inspectAdminSessionTree({ accounts, billing, telemetry, runtimes, userId, sessionId }));
        }
        if (url.pathname === "/v1/admin/usage" && request.method === "GET") {
          if (account.role !== "admin") throw new WebsiteError(403, "forbidden", "需要管理员权限。");
          const filterKeys = ["instanceId", "userId", "taskId", "requestId", "model", "testRunId", "from", "to", "status", "purpose", "fundingSource", "testOnly", "q"] as const;
          const filters: Record<string, any> = Object.fromEntries(
            filterKeys.flatMap((key) => {
              const val = url.searchParams.get(key)?.trim();
              return val ? [[key, val]] : [];
            }),
          );
          const rawCategory = url.searchParams.get("category")?.trim();
          if (rawCategory) {
            if (!["all", "foreground_qa", "document_ops", "background_aux", "pending", "test"].includes(rawCategory)) {
              throw new WebsiteError(400, "invalid_request", "category 参数无效。");
            }
            filters.category = rawCategory as AdminUsageCallFamily;
          } else if (filters.testOnly !== "1" && !filters.testRunId) {
            filters.category = "all";
          }
          if (typeof filters.q === "string" && filters.q) {
            const matchedEmailUsers = accounts.findUserIdsByQuery(filters.q, 200);
            if (matchedEmailUsers.length > 0) filters.resolvedUserIds = matchedEmailUsers;
          }
          let limit = 100;
          const rawLimitParam = url.searchParams.get("pageSize") ?? url.searchParams.get("limit");
          if (rawLimitParam !== null) {
            if (!/^\d+$/.test(rawLimitParam)) throw new WebsiteError(400, "invalid_request", "limit 参数无效。");
            limit = Number(rawLimitParam);
            if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new WebsiteError(400, "invalid_request", "limit 必须在 1 到 500 之间。");
          }
          let pageNum: number | undefined;
          if (url.searchParams.has("page")) {
            const rawPage = url.searchParams.get("page")!;
            if (!/^\d+$/.test(rawPage) || Number(rawPage) < 1) throw new WebsiteError(400, "invalid_request", "page 参数无效。");
            pageNum = Number(rawPage);
          }
          const cursor = url.searchParams.get("cursor")?.trim() || undefined;
          const groupBy = url.searchParams.get("groupBy")?.trim() || "request";

          const enrichRows = <T extends Record<string, any>>(rawRows: T[]) => {
            const userIds = [...new Set(rawRows.map((row) => (typeof row.userId === "string" ? row.userId : "")).filter(Boolean))];
            const emailByUserId = new Map<string, string>();
            if (userIds.length > 0) {
              const placeholders = userIds.map(() => "?").join(", ");
              const emailRows = database.prepare(
                `SELECT u.id, u.email
                 FROM "user" u
                 JOIN website_accounts a ON a.user_id = u.id
                 WHERE a.status NOT IN ('deleted', 'deleting') AND u.emailVerified != 0 AND u.id IN (${placeholders})`,
              ).all(...userIds) as Array<{ id: string; email: string }>;
              for (const er of emailRows) emailByUserId.set(er.id, er.email);
            }
            return rawRows.map((row) => {
              const frozen = row.price as FrozenPrice | undefined;
              const breakdown = row.usage && frozen?.prices ? explainUsagePricing(row.usage, frozen.prices) : undefined;
              const startMs = typeof row.createdAt === "string" ? Date.parse(row.createdAt) : Number.NaN;
              const endMs = typeof row.completedAt === "string" ? Date.parse(row.completedAt) : Number.NaN;
              const firstByteMs = typeof row.firstByteAt === "string" ? Date.parse(row.firstByteAt) : Number.NaN;
              const latencyMs = Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs ? endMs - startMs : null;
              const ttftMs = Number.isFinite(startMs) && Number.isFinite(firstByteMs) && firstByteMs >= startMs ? firstByteMs - startMs : null;
              const inputTokens = typeof row.usage?.inputTokens === "number" ? row.usage.inputTokens : 0;
              const cacheHitTokens = typeof row.usage?.inputCacheHitTokens === "number" ? row.usage.inputCacheHitTokens : 0;
              const cacheHitRate = inputTokens > 0 ? cacheHitTokens / inputTokens : null;
              const accountEmail = typeof row.userId === "string" ? (emailByUserId.get(row.userId) ?? null) : null;
              return {
                ...row,
                accountEmail,
                latencyMs,
                ttftMs,
                cacheHitRate,
                ...(breakdown ? { pricingBreakdown: breakdown } : {}),
              };
            });
          };

          if (groupBy === "task") {
            const grouped = billing.requestsGroupedByTask(filters, { page: pageNum ?? 1, pageSize: Math.min(100, limit) });
            const allRaw = grouped.groups.flatMap((g) => g.requests);
            const enrichedAll = enrichRows(allRaw);
            const byId = new Map(enrichedAll.map((r) => [String(r.physicalRequestId), r]));
            const emailByUser = new Map<string, string | null>();
            for (const r of enrichedAll) {
              if (typeof r.userId === "string") emailByUser.set(r.userId, (r.accountEmail as string | null) ?? null);
            }
            const groups = grouped.groups.map((g) => ({
              ...g,
              accountEmail: emailByUser.get(g.userId) ?? null,
              requests: g.requests.map((r) => byId.get(String(r.physicalRequestId)) ?? r),
            }));
            return json(response, 200, {
              groupBy: "task",
              groups,
              total: grouped.total,
              page: grouped.page,
              pageSize: grouped.pageSize,
              totalPages: grouped.totalPages,
              summary: grouped.summary,
            });
          }

          const page = billing.requestsPage(filters, { limit, cursor, page: pageNum });
          const rows = enrichRows(page.requests as Array<Record<string, any>>);
          return json(response, 200, {
            requests: rows,
            total: page.total,
            nextCursor: page.nextCursor,
            hasMore: page.hasMore,
            page: page.page,
            pageSize: page.pageSize,
            totalPages: page.totalPages,
            summary: page.summary,
          });
        }
        if (url.pathname === "/v1/admin/metrics/cost" && request.method === "GET") {
          if (account.role !== "admin") throw new WebsiteError(403, "forbidden", "需要管理员权限。");
          let days: number | undefined;
          if (url.searchParams.has("days")) {
            const rawDays = url.searchParams.get("days")!;
            if (!/^\d+$/.test(rawDays)) throw new WebsiteError(400, "invalid_request", "days 参数无效。");
            days = Number(rawDays);
          }
          const rawRange = url.searchParams.get("range")?.trim() as AdminTimeRangePreset | undefined;
          if (rawRange && !["1d", "7d", "30d", "90d", "180d", "1y", "all", "custom"].includes(rawRange)) {
            throw new WebsiteError(400, "invalid_request", "range 参数无效。");
          }
          const rawGran = url.searchParams.get("granularity")?.trim() as AdminTimeGranularity | undefined;
          if (rawGran && !["auto", "day", "week", "month"].includes(rawGran)) {
            throw new WebsiteError(400, "invalid_request", "granularity 参数无效。");
          }
          const from = url.searchParams.get("from")?.trim() || undefined;
          const to = url.searchParams.get("to")?.trim() || undefined;
          if (from && !parseStrictUtcDay(from)) throw new WebsiteError(400, "invalid_request", "from 日期格式无效，应为有效的 YYYY-MM-DD。");
          if (to && !parseStrictUtcDay(to)) throw new WebsiteError(400, "invalid_request", "to 日期格式无效，应为有效的 YYYY-MM-DD。");
          const source = url.searchParams.get("source")?.trim() || "platform";
          return json(response, 200, billing.costMetrics({ days, range: rawRange, from, to, granularity: rawGran, source }));
        }
        if (url.pathname === "/v1/admin/system/health" && request.method === "GET") {
          if (account.role !== "admin") throw new WebsiteError(403, "forbidden", "需要管理员权限。");
          const overview = billing.overview();
          return json(response, 200, await healthMonitor.snapshot({
            activeRuntimes: runtimes.activeRuntimeCount(),
            maxRuntimes: runtimes.maxRuntimeLimit(),
            trustedProxiesConfigured: (config.trustedProxies?.length ?? 0) > 0,
            billing: {
              enabled: overview.config.enabled,
              configured: connections.list().some((item) => item.enabled),
              globalAvailableCny: overview.availableCny,
              spentCny: overview.spentCny,
              estimatedSettledCny: overview.estimatedSettledCny,
              unknownCount: overview.unknown.length,
            },
          }));
        }
        if (url.pathname === "/v1/admin/analytics" && request.method === "GET") {
          if (account.role !== "admin") throw new WebsiteError(403, "forbidden", "需要管理员权限。");
          let days: number | undefined;
          if (url.searchParams.has("days")) {
            const rawDays = url.searchParams.get("days")!;
            if (!["7", "30", "90", "180", "365"].includes(rawDays)) {
              throw new WebsiteError(400, "invalid_request", "days 仅支持 7、30、90、180 或 365。");
            }
            days = Number(rawDays);
          }
          const rawRange = url.searchParams.get("range")?.trim() as AdminTimeRangePreset | undefined;
          if (rawRange && !["7d", "30d", "90d", "180d", "1y", "all", "custom"].includes(rawRange)) {
            throw new WebsiteError(400, "invalid_request", "range 参数无效。");
          }
          const rawGran = url.searchParams.get("granularity")?.trim() as AdminTimeGranularity | undefined;
          if (rawGran && !["auto", "day", "week", "month"].includes(rawGran)) {
            throw new WebsiteError(400, "invalid_request", "granularity 参数无效。");
          }
          const from = url.searchParams.get("from")?.trim() || undefined;
          const to = url.searchParams.get("to")?.trim() || undefined;
          if (from && !parseStrictUtcDay(from)) throw new WebsiteError(400, "invalid_request", "from 日期格式无效，应为有效的 YYYY-MM-DD。");
          if (to && !parseStrictUtcDay(to)) throw new WebsiteError(400, "invalid_request", "to 日期格式无效，应为有效的 YYYY-MM-DD。");
          const report = telemetry.analytics(database, {
            days,
            range: rawRange,
            from,
            to,
            granularity: rawGran,
            historicalUsageActivity: (fDay, tDay) => billing.historicalDailyUsageActivity(fDay, tDay),
            historicalQuestionCountsByUser: (fIso, tIso) => billing.historicalForegroundQuestionCountsByUser(fIso, tIso),
            firstUsageDayByUser: (tIso) => billing.firstUsageDayByUser(tIso),
          });
          report.antiAbuseDecisions = billing.antiAbuseDecisionStats(report.from, report.to);
          report.callStatusBreakdown = billing.callStatusBreakdown(report.from, report.to);
          return json(response, 200, report);
        }
        if (url.pathname === "/v1/admin/conversations" && request.method === "GET") {
          if (account.role !== "admin") throw new WebsiteError(403, "forbidden", "需要管理员权限。");
          let limit = 30;
          const rawLimitParam = url.searchParams.get("pageSize") ?? url.searchParams.get("limit");
          if (rawLimitParam !== null) {
            if (!/^\d+$/.test(rawLimitParam)) throw new WebsiteError(400, "invalid_request", "limit 参数无效。");
            limit = Number(rawLimitParam);
          }
          let pageNum: number | undefined;
          if (url.searchParams.has("page")) {
            const rawPage = url.searchParams.get("page")!;
            if (!/^\d+$/.test(rawPage) || Number(rawPage) < 1) throw new WebsiteError(400, "invalid_request", "page 参数无效。");
            pageNum = Number(rawPage);
          }
          const cursor = url.searchParams.get("cursor")?.trim() || undefined;
          const from = url.searchParams.get("from")?.trim() || undefined;
          const to = url.searchParams.get("to")?.trim() || undefined;
          const userId = url.searchParams.get("userId")?.trim() || undefined;
          const sessionId = url.searchParams.get("sessionId")?.trim() || undefined;
          const nodeId = url.searchParams.get("nodeId")?.trim() || undefined;
          const taskId = url.searchParams.get("taskId")?.trim() || undefined;
          const purpose = url.searchParams.get("purpose")?.trim() || undefined;
          const status = (url.searchParams.get("status")?.trim() || undefined) as TelemetryTurnStatus | undefined;
          const query = url.searchParams.get("query")?.trim() || undefined;
          const fundingSource = (url.searchParams.get("fundingSource")?.trim() || undefined) as TelemetryFundingSource | undefined;
          const anomaly = (url.searchParams.get("anomaly")?.trim() || undefined) as ("any" | TelemetryAnomalyFlag) | undefined;
          const mode = url.searchParams.get("mode")?.trim() || "turns";

          // 跨 ID 联动搜索：在问答审计中支持直接输入邮箱、requestId（physicalRequestId）、taskId、userId、sessionId 或关键词。
          const resolvedUserIds = query ? accounts.findUserIdsByQuery(query, 200) : undefined;
          const resolvedTaskIds = query && query.length >= 3 ? billing.findTaskIdsByRequestId(query, 200) : undefined;
          const listOptions = {
            limit,
            page: pageNum,
            cursor,
            from,
            to,
            userId,
            sessionId,
            nodeId,
            taskId,
            purpose,
            status,
            query,
            resolvedUserIds,
            resolvedTaskIds,
            fundingSource,
            anomaly,
          };
          if (mode === "sessions") {
            return json(response, 200, telemetry.listSessions(database, listOptions));
          }
          return json(response, 200, telemetry.listConversations(database, listOptions));
        }
        if (url.pathname === "/v1/admin/diagnostics/export" && request.method === "GET") {
          if (account.role !== "admin") throw new WebsiteError(403, "forbidden", "需要管理员权限。");
          const userId = url.searchParams.get("userId") ?? undefined;
          const taskId = url.searchParams.get("taskId") ?? undefined;
          const physicalRequestId = url.searchParams.get("physicalRequestId") ?? undefined;
          let generationAttempt: number | undefined;
          if (url.searchParams.has("generationAttempt")) {
            const rawAttempt = url.searchParams.get("generationAttempt")!;
            if (!/^\d+$/.test(rawAttempt)) throw new WebsiteError(400, "invalid_request", "generationAttempt 参数无效。");
            generationAttempt = Number(rawAttempt);
          }
          const bundle = await exportAdminDiagnostics({
            accounts,
            billing,
            telemetry,
            runtimes,
            userId,
            taskId,
            physicalRequestId,
            generationAttempt,
          });
          return json(response, 200, bundle);
        }
        if (url.pathname === "/v1/admin" || url.pathname.startsWith("/v1/admin/")) {
          if (account.role !== "admin") throw new WebsiteError(403, "forbidden", "需要管理员权限。");
          throw new WebsiteError(404, "not_found", "管理接口不存在。");
        }
        if (url.pathname === "/v1/account/provider") {
          if (request.method === "GET") {
            const runtime = await runtimes.get(account.userId);
            const payload = await runtime.manage(async () => {
              const ai = runtime.service.getAiConfiguration();
              const hasPersonalProfile = runtime.store.listProviderProfiles().some((profile) => !connections.get(profile.id) && profile.credentialConfigured);
              return { provider: ai.provider ?? "deepseek", configured: Boolean(runtime.store.getProviderCredential("website-personal")) || hasPersonalProfile, source: connections.get(ai.providerProfileId ?? "") ? "platform" : "personal", model: ai.model };
            });
            return json(response, 200, payload);
          }
          if (request.method === "PUT") {
            const body = await readBody(request);
            if (typeof body.apiKey !== "string") throw new WebsiteError(400, "invalid_key", "请填写 API Key。");
            await runtimes.setPersonalKey(account.userId, body.apiKey);
            return json(response, 200, { configured: true });
          }
          if (request.method === "DELETE") {
            const runtime = await runtimes.get(account.userId);
            await runtime.manage(async () => {
              const profile = runtime.store.getProviderProfile("website-personal");
              if (profile) runtime.store.replaceProviderCredential({ ...profile, enabled: false, credentialConfigured: false, configurationVersion: profile.configurationVersion + 1 }, undefined);
              await runtime.service.restoreModelGateway();
              runtimes.syncPersonalProviderStatus(account.userId, runtime.store);
            });
            return json(response, 200, { configured: false });
          }
        }
        // Old instance-wide administration, retired invite-stacking, and full-key endpoints are never public website APIs.
        if (/^\/v1\/(?:launcher|run-records|invites)(?:\/|$)/.test(url.pathname)
          || /^\/v1\/provider-profiles\/[^/]+\/credential$/.test(url.pathname)) throw new WebsiteError(404, "not_found", "网站不提供此接口。");
        await (await runtimes.get(account.userId)).request(request, response);
      } catch (error) {
        if (response.headersSent) { response.end(); return; }
        const errorCode = (error as { code?: unknown })?.code;
        const errorMsg = error instanceof Error ? error.message : String(error);
        const errorName = error instanceof Error && /^[A-Za-z0-9_]{1,48}$/.test(error.name) ? error.name : "Error";
        if (errorCode === "SQLITE_BUSY" || /SQLITE_BUSY|database is locked/i.test(errorMsg)) {
          recordedHealthError = true;
          healthMonitor.recordEvent({ category: "sqlite_busy", code: "sqlite_busy", message: "SQLite busy or locked", route: request.url, statusCode: 500 });
        }
        if (error instanceof CodexProtocolError) {
          const status = error.status && error.status >= 500 ? 502 : 400;
          if (status >= 500) {
            recordedHealthError = true;
            healthMonitor.recordEvent({ category: "upstream_error", code: "codex_authorization_error", message: `Codex upstream error (HTTP ${status})`, route: request.url, statusCode: status });
          }
          json(response, status, { error: { code: "codex_authorization_error", message: error.message } });
        }
        else if (error instanceof ChatGptPlanConnectionError) json(response, 400, { error: { code: "chatgpt_authorization_error", message: error.message } });
        else if (error instanceof WebsiteError) {
          const retryAfterSec = (error as WebsiteError & { retryAfterSec?: number }).retryAfterSec;
          if (typeof retryAfterSec === "number" && retryAfterSec > 0) {
            response.setHeader("Retry-After", String(retryAfterSec));
          }
          json(response, error.status, { error: { code: error.code, message: error.message } });
        }
        else {
          if (!recordedHealthError) {
            recordedHealthError = true;
            healthMonitor.recordEvent({ category: "http_5xx", code: "internal_error", message: `Internal error (${errorName})`, route: request.url, statusCode: 500 });
          }
          console.error("Clew website request failed", { code: "internal_error", method: request.method });
          json(response, 500, { error: { code: "internal_error", message: "请求暂时失败，请稍后重试。" } });
        }
      } finally { requests -= 1; }
    });
    const envTrashInterval = process.env.CLEW_TRASH_CLEANUP_INTERVAL_MS?.trim();
    const parsedTrashInterval = envTrashInterval ? Number(envTrashInterval) : undefined;
    const trashCleanupIntervalMs = Math.max(
      10,
      options.trashCleanupIntervalMs
        ?? (parsedTrashInterval !== undefined && Number.isFinite(parsedTrashInterval) && parsedTrashInterval > 0
          ? parsedTrashInterval
          : 24 * 60 * 60 * 1000),
    );
    const envTrashRetention = process.env.CLEW_TRASH_RETENTION_DAYS?.trim();
    const parsedTrashRetention = envTrashRetention ? Number(envTrashRetention) : undefined;
    const trashRetentionDays = Math.max(
      0,
      options.trashRetentionDays
        ?? (parsedTrashRetention !== undefined && Number.isFinite(parsedTrashRetention) && parsedTrashRetention >= 0
          ? parsedTrashRetention
          : 30),
    );
    let activeTrashSweep: Promise<void> | undefined;
    const runTrashSweep = (): Promise<void> => {
      if (closing) return activeTrashSweep ?? Promise.resolve();
      if (activeTrashSweep) return activeTrashSweep;
      const sweep = (async () => {
        const cutoffIso = new Date(Date.now() - trashRetentionDays * 24 * 60 * 60 * 1000).toISOString();
        for (const account of accounts.list()) {
          if (closing) break;
          if (account.status !== "active") continue;
          try {
            const expired = await runtimes.hasExpiredTrash(account, cutoffIso);
            if (!expired || closing) continue;
            const runtime = await runtimes.get(account.userId);
            if (closing) break;
            await runtime.manage(() => runtime.service.cleanupTrash(trashRetentionDays));
          } catch (error) {
            if (!closing) {
              console.error("[WebsiteTrashCleanup] Account cleanup skipped", {
                userId: account.userId,
                error: error instanceof Error ? error.message : String(error),
              });
            }
          }
        }
      })().finally(() => {
        if (activeTrashSweep === sweep) activeTrashSweep = undefined;
      });
      activeTrashSweep = sweep;
      return sweep;
    };
    const trashCleanupTimer = setInterval(() => {
      if (!closing) void runTrashSweep().catch(() => undefined);
    }, trashCleanupIntervalMs);
    trashCleanupTimer.unref?.();

    const backfillAbort = new AbortController();
    let backfillPromise: Promise<unknown> | undefined;
    // 一次性历史工作区回填严格延后到端口就绪（listening）且启动阶段 WAL/挂起任务恢复完成后后台异步执行，
    // 绝不阻塞 /health 就绪探针；关闭服务时通过 AbortSignal 优雅中断并等待其安全收尾后再关闭 SQLite。
    server.once("listening", () => {
      if (closing) return;
      backfillPromise = backfillTelemetryFromWorkspacesOnce({
        accounts,
        billing,
        telemetry,
        runtimes,
        signal: backfillAbort.signal,
      }).catch((err) => {
        if (!closing && !backfillAbort.signal.aborted) {
          console.warn("Background workspace telemetry backfill failed", {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      });
    });

    return {
      server,
      auth,
      accounts,
      runtimes,
      database,
      billing,
      antiAbuse,
      healthMonitor,
      telemetry,
      waitForBackgroundBackfill() {
        return backfillPromise ? backfillPromise.then(() => undefined) : Promise.resolve();
      },
      close() {
        return closingPromise ??= (async () => {
          closing = true;
          backfillAbort.abort();
          healthMonitor.recordEvent({ category: "lifecycle", code: "server_closing", message: "Website server shutting down" });
          clearInterval(trashCleanupTimer);
          await backfillPromise?.catch(() => undefined);
          await activeTrashSweep;
          await deletions.close();
          await runtimes.close();
          server.closeAllConnections();
          await new Promise<void>(resolve => server.close(() => resolve()));
          await waitForIdle(() => requests > 0);
          telemetry.close();
          billing.close();
          database.close();
        })();
      },
    };
  } catch (error) {
    await startupRuntimes?.close();
    startupTelemetry?.close();
    startupBilling?.close();
    database.close();
    throw error;
  }
}

function normalizeComparableBaseUrl(raw: string): string {
  try {
    return new URL(raw).toString().replace(/\/+$/, "");
  } catch {
    return raw.trim().replace(/\/+$/, "");
  }
}

function json(response: ServerResponse, status: number, value: unknown): void {
  response.statusCode = status; response.setHeader("Content-Type", "application/json; charset=utf-8"); response.end(JSON.stringify(value));
}
function forwardCookies(headers: Headers, response: ServerResponse): void {
  const cookies = headers.getSetCookie();
  if (!cookies.length) return;
  const existing = response.getHeader("Set-Cookie");
  const merged = new Map<string, string>();
  for (const cookie of [...(Array.isArray(existing) ? existing : typeof existing === "string" ? [existing] : []), ...cookies]) {
    merged.set(cookie.slice(0, cookie.indexOf("=")), cookie);
  }
  response.setHeader("Set-Cookie", [...merged.values()]);
}
async function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []; let size = 0;
  for await (const chunk of request) {
    const bytes = Buffer.from(chunk); size += bytes.length;
    if (size > 2 * 1024 * 1024) throw new WebsiteError(413, "request_too_large", "请求过大。");
    chunks.push(bytes);
  }
  try {
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
    return value as Record<string, unknown>;
  } catch { throw new WebsiteError(400, "invalid_request", "请求格式错误。"); }
}
