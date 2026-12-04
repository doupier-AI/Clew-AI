import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

/** SSE 长连接兜底重读间隔（pub/sub 唤醒是主通道，此处仅兜底极罕见微任务竞态）。 */
const DEFAULT_SSE_REDRAIN_MS = 1_000;
/** SSE 具名心跳间隔（15s 兼容常见反代/网关空闲超时，且不产生未命名 `: keep-alive` 注释）。 */
const DEFAULT_SSE_PING_INTERVAL_MS = 15_000;
/** 单条 SSE 长连接最大生命周期（10 分钟防网关僵死上限，到期下发 `event: reconnect` 让前端无缝续接）。 */
const DEFAULT_SSE_MAX_LIFETIME_MS = 10 * 60_000;
import { ValidationError, NotFoundError, CaptureService } from "./service.js";
import { LocalAuth } from "./auth.js";
import { ChatGptPlanConnectionError } from "./chatgpt-plan-connection.js";
import { WebsiteError } from "./website/accounts.js";
import { parseOptionalFilingRecord } from "./website/config.js";
import { CHAT_RUN_RECORD_EXPORT_FORMAT_VERSION, RESEARCH_IMPORT_MAX_BYTES, TOKEN_USAGE_EXPORT_FORMAT_VERSION, normalizeComposerPreferences, normalizeWebSearchModeInput, parsePdfPageSelectionHeaders, validateComposerPreferences, validateCreateExplicitResearchChildInput, validateForkResearchNodeInput, validateProjectInput, validateResearchImportHeaders, validateResearchLaterItemInput, validateResearchLaterItemUpdate, validateResearchMessageInput, validateResearchSearchInput, validateResearchSelectionInput, validateResearchSessionInput, validateResearchSessionUpdateInput, validateResearchTermPreviewGrowthInput, validateResearchTermPreviewInput } from "@clew/capture-contracts";
import { ResearchNotFoundError, ResearchValidationError, ResearchConflictError } from "./research.js";
import { ResearchImportConflictError, ResearchImportNotFoundError, ResearchImportValidationError } from "./research-import.js";
import { ResearchSelectionConflictError, ResearchSelectionNotFoundError, ResearchSelectionValidationError } from "./selection.js";
import { DeepResearchNotFoundError, DeepResearchValidationError, DeepResearchConflictError } from "./deep-research.js";
import { ResearchLaterConflictError, ResearchLaterNotFoundError, ResearchLaterValidationError } from "./research-later.js";
import { ResearchTermPreviewNotFoundError, ResearchTermPreviewValidationError, ResearchTermPreviewConflictError } from "./term-preview.js";
import { ChatRunRecordsValidationError } from "./chat-run-records.js";
import { TokenUsageValidationError } from "./token-usage.js";
import { createStaticWebHandler, parseOnboardingMediaBaseUrl } from "./static-web.js";
import type { SemanticSearchModule } from "./semantic-search/module.js";
import { createAbortReason } from "@clew/model-gateway";

const JSON_LIMIT = 2 * 1024 * 1024;
const MAX_GRAPH_PROJECTION_DEPTH = 32;

export interface ApiServerOptions {
  /** Website composition root has already authenticated this exact request and selected its owner-bound service. */
  websiteAccess?: { validate(request: IncomingMessage): void; authorized(request: IncomingMessage): boolean };
  instanceId?: string;
  runtimeVersion?: string;
  /** Dedicated Vite production directory. Omit for API-only embedded/test servers. */
  webRoot?: string;
  /** Optional base URL for onboarding feature-guide videos and posters (CDN or loopback dev origin). */
  onboardingMediaBaseUrl?: string;
  /** Optional China Mainland ICP filing number for /v1/site footer display. */
  icpNumber?: string;
  /** Optional China Mainland PSB filing record for /v1/site footer display. */
  psbRecord?: string;
  /** Optional local keyword search runtime. Tests and API-only embeddings may omit it. */
  semanticSearch?: Pick<SemanticSearchModule, "search">;
  /** Optional SSE timing overrides (used in tests for fast ping/reconnect verification). */
  sse?: { redrainMs?: number; pingIntervalMs?: number; maxLifetimeMs?: number };
}

export function createApiServer(service: CaptureService, auth: LocalAuth, options: ApiServerOptions = {}) {
  return createServer(createApiHandler(service, auth, options));
}

export function createApiHandler(service: CaptureService, auth: LocalAuth, options: ApiServerOptions = {}) {
  const onboardingMediaBaseUrl = parseOnboardingMediaBaseUrl(options.onboardingMediaBaseUrl, {
    production: process.env.NODE_ENV === "production",
  });
  const icpNumber = parseOptionalFilingRecord(options.icpNumber ?? process.env.CLEW_ICP_NUMBER, "CLEW_ICP_NUMBER");
  const psbRecord = parseOptionalFilingRecord(options.psbRecord ?? process.env.CLEW_PSB_RECORD, "CLEW_PSB_RECORD");
  const onboardingMediaOrigin = onboardingMediaBaseUrl
    ? new URL(onboardingMediaBaseUrl).origin
    : undefined;
  const staticWeb = options.webRoot
    ? createStaticWebHandler(options.webRoot, onboardingMediaOrigin ? { onboardingMediaOrigin } : undefined)
    : undefined;
  return async (request: IncomingMessage, response: ServerResponse) => {
    try {
      if (options.websiteAccess) options.websiteAccess.validate(request);
      else validateLocalRequest(request);
      setCors(request, response);
      if (request.method === "OPTIONS") return send(response, 204);
      const url = new URL(request.url ?? "/", "http://localhost");
      if (request.method === "GET" && url.pathname === "/health") return json(response, 200, {
        status: "ok",
        instanceId: options.instanceId ?? "default",
        runtimeVersion: options.runtimeVersion ?? "development",
      });
      if (staticWeb && await staticWeb.tryServe(request, response, url)) return;
      if (request.method === "GET" && url.pathname === "/v1/site" && !options.websiteAccess) {
        return json(response, 200, {
          authentication: "local",
          ...(onboardingMediaBaseUrl ? { onboardingMediaBaseUrl } : {}),
          ...(icpNumber ? { icpNumber } : {}),
          ...(psbRecord ? { psbRecord } : {}),
        });
      }
      if (request.method === "GET" && url.pathname === "/") return json(response, 200, { name: "Clew Local API", ui: "web" });
      if (request.method === "POST" && url.pathname === "/v1/session") {
        if (options.websiteAccess) return send(response, options.websiteAccess.authorized(request) ? 204 : 401);
        // Local Host and same-origin checks above also apply before creating a session.
        // Reuse the browser cookie; never turn the launcher's bearer credential into a cookie.
        const existing = sessionCookieToken(request);
        const token = auth.isAuthorized(existing) ? existing! : await auth.createBrowserSession();
        response.setHeader("Set-Cookie", `clew_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000`);
        response.setHeader("Cache-Control", "no-store");
        return send(response, 204);
      }
      if (url.pathname === "/v1/pairings" || url.pathname === "/v1/pairings/exchange") {
        return json(response, 404, { error: { code: "not_found", message: "Route not found" } });
      }
      if (!(options.websiteAccess ? options.websiteAccess.authorized(request) : auth.isAuthorized(requestToken(request)))) {
        return json(response, 401, { error: { code: "unauthorized", message: "Clew browser session is required" } });
      }

      if (/^\/v1\/(?:next-research(?:es|-preview)(?:\/|$)|research-sessions\/[^/]+\/deep-research$|research-nodes\/[^/]+\/material-research$|research-selections\/[^/]+\/(?:deep-research|nodes)$)/.test(url.pathname)) {
        return json(response, 410, { error: { code: "deep_research_removed", message: "深度研究功能已停用。" } });
      }

      if (url.pathname === "/v1/knowledge-bases" || url.pathname.startsWith("/v1/knowledge-bases/") || ["/v1/semantic-search/status", "/v1/semantic-search/commands"].includes(url.pathname)) {
        return json(response, 404, { error: { code: "feature_removed", message: "知识库和本地语义检索已移除。" } });
      }
      if (url.pathname.startsWith("/v1/semantic-search/")) {
        if (!options.semanticSearch) {
          return json(response, 503, { error: { code: "semantic_search_unavailable", message: "Semantic search is not available in this runtime" } });
        }
        if (request.method === "POST" && url.pathname === "/v1/semantic-search/search") {
          const body = await readJson(request);
          try { validateResearchSearchInput(body); }
          catch (error) { throw new ValidationError((error as Error).message); }
          return json(response, 200, await options.semanticSearch.search(body));
        }
      }

      if (request.method === "GET" && url.pathname === "/v1/chat-run-records/export") {
        const records = service.chatRunRecords.all();
        if (records.length === 0) {
          return json(response, 404, { error: { code: "no_export_records", message: "当前没有可导出的聊天运行记录" } });
        }
        const generatedAt = new Date().toISOString();
        const lines = [
          JSON.stringify({ type: "header", formatVersion: CHAT_RUN_RECORD_EXPORT_FORMAT_VERSION, generatedAt }),
          ...records.map((record) => JSON.stringify({ type: "record", record })),
          JSON.stringify({ type: "summary", formatVersion: CHAT_RUN_RECORD_EXPORT_FORMAT_VERSION, recordCount: records.length, complete: true }),
        ];
        response.statusCode = 200;
        response.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
        response.setHeader("Content-Disposition", `attachment; filename*=UTF-8''clew-chat-run-records-${generatedAt.replace(/[:.]/g, "-")}.jsonl`);
        response.setHeader("Cache-Control", "no-store");
        response.setHeader("X-Content-Type-Options", "nosniff");
        response.end(`${lines.join("\n")}\n`);
        return;
      }
      const chatRunRecordDetailMatch = url.pathname.match(/^\/v1\/chat-run-records\/([^/]+)$/);
      if (request.method === "GET" && chatRunRecordDetailMatch) {
        const detail = service.chatRunRecords.get(decodeURIComponent(chatRunRecordDetailMatch[1]));
        if (!detail) return json(response, 404, { error: { code: "not_found", message: "Chat run record not found" } });
        return json(response, 200, detail);
      }
      if (request.method === "GET" && url.pathname === "/v1/chat-run-records") {
        const limit = url.searchParams.get("limit");
        return json(response, 200, service.chatRunRecords.list({
          ...(limit === null ? {} : { limit: Number(limit) }),
          ...(url.searchParams.get("cursor") ? { cursor: url.searchParams.get("cursor")! } : {}),
        }));
      }

      if (request.method === "GET" && url.pathname === "/v1/token-usage/export") {
        const records = service.tokenUsage.exportCalls();
        if (records.length === 0) {
          return json(response, 404, { error: { code: "no_export_records", message: "当前没有可导出的用量记录" } });
        }
        const generatedAt = new Date().toISOString();
        const lines = [
          JSON.stringify({ type: "header", formatVersion: TOKEN_USAGE_EXPORT_FORMAT_VERSION, generatedAt }),
          ...records.map((record) => JSON.stringify({ type: "record", record })),
          JSON.stringify({ type: "summary", formatVersion: TOKEN_USAGE_EXPORT_FORMAT_VERSION, recordCount: records.length, complete: true }),
        ];
        response.statusCode = 200;
        response.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
        response.setHeader("Content-Disposition", `attachment; filename*=UTF-8''clew-token-usage-${generatedAt.replace(/[:.]/g, "-")}.jsonl`);
        response.setHeader("Cache-Control", "no-store");
        response.setHeader("X-Content-Type-Options", "nosniff");
        response.end(`${lines.join("\n")}\n`);
        return;
      }
      if (request.method === "GET" && url.pathname === "/v1/token-usage/overview") {
        const tzParam = url.searchParams.get("tzOffsetMinutes");
        return json(response, 200, service.tokenUsage.overview({
          ...(tzParam === null ? {} : { tzOffsetMinutes: Number(tzParam) }),
        }));
      }
      if (request.method === "GET" && url.pathname === "/v1/token-usage/calls") {
        const limit = url.searchParams.get("limit");
        const tzParam = url.searchParams.get("tzOffsetMinutes");
        return json(response, 200, service.tokenUsage.listCalls({
          ...(limit === null ? {} : { limit: Number(limit) }),
          ...(url.searchParams.has("cursor") ? { cursor: url.searchParams.get("cursor")! } : {}),
          ...(url.searchParams.has("category") ? { category: url.searchParams.get("category")! } : {}),
          ...(url.searchParams.has("date") ? { date: url.searchParams.get("date")! } : {}),
          ...(tzParam === null ? {} : { tzOffsetMinutes: Number(tzParam) }),
        }));
      }

      if (request.method === "POST" && url.pathname === "/v1/ai-configuration/test") {
        const testResult = await service.testAiConnection();
        return json(response, testResult.ok ? 200 : 502, testResult);
      }
      if (request.method === "GET" && url.pathname === "/v1/ai-configuration") {
        await service.ensureThinkingCatalog(url.searchParams.has("connectionId") ? { connectionId: url.searchParams.get("connectionId")!, modelId: url.searchParams.get("modelId") ?? "" } : undefined);
        return json(response, 200, service.getAiConfiguration(url.searchParams.has("connectionId") ? { connectionId: url.searchParams.get("connectionId")!, modelId: url.searchParams.get("modelId") ?? "" } : undefined));
      }
      if (request.method === "POST" && url.pathname === "/v1/ai-configuration") {
        const aiBody = await readJson(request) as { consent?: boolean; configured?: boolean };
        await service.setAiConfiguration(aiBody.consent ?? false, aiBody.configured ?? false);
        return json(response, 200, service.getAiConfiguration());
      }
      // ── Provider Catalog & Profiles ──────────────────────────────
      if (request.method === "GET" && url.pathname === "/v1/chatgpt-plan/connection") {
        return json(response, 200, await service.chatGptPlan.view());
      }
      if (request.method === "POST" && url.pathname === "/v1/chatgpt-plan/authorization") {
        return json(response, 200, await service.chatGptPlan.start());
      }
      if (request.method === "DELETE" && url.pathname === "/v1/chatgpt-plan/authorization") {
        return json(response, 200, await service.chatGptPlan.cancel());
      }
      if (request.method === "DELETE" && url.pathname === "/v1/chatgpt-plan/connection") {
        return json(response, 200, await service.chatGptPlan.disconnect());
      }
      if (request.method === "GET" && url.pathname === "/v1/chatgpt-plan/models") {
        return json(response, 200, await service.chatGptPlan.models());
      }
      if (request.method === "GET" && url.pathname === "/v1/provider-catalog") {
        return json(response, 200, service.getProviderCatalog());
      }
      if (request.method === "GET" && url.pathname === "/v1/provider-profiles") {
        return json(response, 200, service.listProviderProfiles());
      }
      if (request.method === "POST" && url.pathname === "/v1/provider-profiles/test") {
        const body = await readJson(request) as import("@clew/capture-contracts").ProviderProfileTestInput;
        const result = await service.testProviderProfileInput(body);
        return json(response, result.ok ? 200 : 502, result);
      }
      if (request.method === "GET" && url.pathname === "/v1/web-search/settings") {
        return json(response, 200, service.getWebSearchConfiguration());
      }
      if (request.method === "PUT" && url.pathname === "/v1/web-search/settings") {
        const body = await readJson(request) as { selection?: unknown };
        return json(response, 200, await service.saveWebSearchConfiguration(body.selection));
      }
      const searchServiceMatch = /^\/v1\/external-services\/(tavily|bocha|brave|exa)\/(credential|test)$/.exec(url.pathname);
      if (searchServiceMatch) {
        const id = searchServiceMatch[1] as import("@clew/capture-contracts").ExternalServiceId;
        if (request.method === "GET" && searchServiceMatch[2] === "credential") return json(response, 200, service.getExternalServiceCredentialStatus(id));
        if (request.method === "PUT" && searchServiceMatch[2] === "credential") {
          const body = await readJson(request) as { apiKey?: unknown };
          if (typeof body.apiKey !== "string") return json(response, 400, { error: { code: "invalid_request", message: "apiKey must be a string" } });
          return json(response, 200, await service.saveExternalServiceCredential(id, body.apiKey));
        }
        if (request.method === "POST" && searchServiceMatch[2] === "test") {
          const controller = new AbortController();
          const cancel = () => controller.abort(createAbortReason("user_cancel", "client closed"));
          response.on("close", cancel);
          try {
            const result = await service.testExternalServiceConnection(id, controller.signal);
            return json(response, result.ok ? 200 : 502, result);
          } finally { response.off("close", cancel); }
        }
      }
      if (request.method === "POST" && url.pathname === "/v1/provider-models/discover") {
        const body = await readJson(request) as import("@clew/capture-contracts").ProviderModelDiscoveryInput;
        const result = await service.discoverProviderModels(body);
        return json(response, result.ok ? 200 : 502, result);
      }
      if (request.method === "GET" && url.pathname === "/v1/model-catalog") {
        return json(response, 200, await service.getModelCatalog(url.searchParams.get("refresh") === "true"));
      }
      if (request.method === "POST" && url.pathname === "/v1/model-catalog/manual") {
        const body = await readJson(request) as { connectionId: string; modelId: string };
        return json(response, 200, await service.addManualModel(body.connectionId, body.modelId));
      }
      if (request.method === "GET" && url.pathname === "/v1/model-routing") {
        await service.ensureTranslationRouting();
        return json(response, 200, service.getModelRouting());
      }
      if (request.method === "PUT" && url.pathname === "/v1/model-routing") {
        const body = await readJson(request) as { purpose?: import("@clew/capture-contracts").ModelPurpose; profileId?: string | null; modelId?: string; thinking?: import("@clew/capture-contracts").ThinkingValue };
        if (!body.purpose) return json(response, 400, { error: { code: "invalid_request", message: "purpose is required" } });
        return json(response, 200, await service.setModelRouting(body.purpose, body.profileId ?? null, body.modelId, body.thinking));
      }
      if (request.method === "POST" && url.pathname === "/v1/provider-profiles") {
        const body = await readJson(request) as import("@clew/capture-contracts").ProviderProfileInput;
        const profile = await service.saveProviderProfileWithCredential(body);
        return json(response, 201, profile);
      }
      const providerProfileEnabledModelsMatch = url.pathname.match(/^\/v1\/provider-profiles\/([^/]+)\/enabled-models$/);
      if (request.method === "PUT" && providerProfileEnabledModelsMatch) {
        const body = await readJson(request) as { enabledModels?: unknown };
        if (!Array.isArray(body.enabledModels) || body.enabledModels.some((item) => typeof item !== "string" || !item.trim())) {
          return json(response, 400, { error: { code: "invalid_request", message: "enabledModels must be a string array" } });
        }
        return json(response, 200, await service.setProviderProfileEnabledModels(decodeURIComponent(providerProfileEnabledModelsMatch[1]), body.enabledModels));
      }
      const providerProfileCredentialMatch = url.pathname.match(/^\/v1\/provider-profiles\/([^/]+)\/credential$/);
      if (request.method === "GET" && providerProfileCredentialMatch) {
        return json(response, 200, service.getProviderCredentialView(decodeURIComponent(providerProfileCredentialMatch[1])));
      }
      const providerProfileEnabledMatch = url.pathname.match(/^\/v1\/provider-profiles\/([^/]+)\/enabled$/);
      if (request.method === "POST" && providerProfileEnabledMatch) {
        const enabledBody = await readJson(request) as { enabled?: unknown };
        if (typeof enabledBody.enabled !== "boolean") return json(response, 400, { error: { code: "invalid_request", message: "enabled must be a boolean" } });
        return json(response, 200, await service.setProviderProfileEnabled(decodeURIComponent(providerProfileEnabledMatch[1]), enabledBody.enabled));
      }
      const providerProfileTestMatch = url.pathname.match(/^\/v1\/provider-profiles\/([^/]+)\/test$/);
      if (request.method === "POST" && providerProfileTestMatch) {
        const result = await service.testProviderProfile(decodeURIComponent(providerProfileTestMatch[1]));
        return json(response, result.ok ? 200 : 502, result);
      }
      const providerProfileMatch = url.pathname.match(/^\/v1\/provider-profiles\/([^/]+)$/);
      if (request.method === "DELETE" && providerProfileMatch) {
        const deleted = await service.deleteProviderProfile(decodeURIComponent(providerProfileMatch[1]));
        return deleted ? json(response, 200, { deleted: true }) : json(response, 404, { error: { code: "not_found", message: "Provider profile not found" } });
      }
      if (request.method === "GET" && url.pathname === "/v1/research-sessions") {
        const trash = url.searchParams.get("trash") === "true";
        const status = url.searchParams.get("status");
        if (trash && status !== null) throw new ResearchValidationError("trash=true and status cannot be combined");
        if (status !== null && status !== "active" && status !== "archived") {
          throw new ResearchValidationError("status must be active or archived");
        }
        if (trash) return json(response, 200, service.research.listTrashedSessions());
        return json(response, 200, service.research.listSessions(status ?? undefined));
      }
      if (request.method === "POST" && url.pathname === "/v1/research-sessions/first-turn") {
        const body = await readJson(request);
        try { validateResearchMessageInput(body); }
        catch (error) { throw new ResearchValidationError((error as Error).message); }
        return json(response, 201, await service.research.startDirectChat(body.content, header(request, "idempotency-key") ?? "", { ...body, webSearchMode: normalizeWebSearchModeInput(body) }));
      }
      if (request.method === "POST" && url.pathname === "/v1/research-sessions") {
        const body = await readJsonOptional(request);
        try { validateResearchSessionInput(body); }
        catch (error) { throw new ResearchValidationError((error as Error).message); }
        return json(response, 201, await service.research.createSession(body.title, header(request, "idempotency-key") ?? "", body.modelSelection));
      }
      if (url.pathname === "/v1/memory/cloud" && (request.method === "GET" || request.method === "POST")) {
        return json(response, request.method === "POST" ? 202 : 200, service.knowledgeCloud.view(request.method === "POST"));
      }
      if (request.method === "GET" && url.pathname === "/v1/memory/knowledge") {
        return json(response, 200, service.memory.list(url.searchParams.get("query") ?? ""));
      }
      const memoryUnitMatch = url.pathname.match(/^\/v1\/memory\/knowledge\/([^/]+)$/);
      if (memoryUnitMatch && request.method === "GET") return json(response, 200, service.memory.detail(decodeURIComponent(memoryUnitMatch[1]!)));
      if (memoryUnitMatch && request.method === "DELETE") {
        service.memory.forget(decodeURIComponent(memoryUnitMatch[1]!));
        return json(response, 200, { forgotten: true });
      }
      const memoryConversationMatch = url.pathname.match(/^\/v1\/memory\/knowledge\/([^/]+)\/conversations$/);
      if (memoryConversationMatch && request.method === "POST") {
        return json(response, 201, await service.memory.createConversation(decodeURIComponent(memoryConversationMatch[1]!), String(request.headers["idempotency-key"] ?? "")));
      }
      const memoryNodeMatch = url.pathname.match(/^\/v1\/research-nodes\/([^/]+)\/memory(?:\/(notifications))?$/);
      if (memoryNodeMatch && request.method === "GET" && !memoryNodeMatch[2]) return json(response, 200, service.memory.view(decodeURIComponent(memoryNodeMatch[1]!)));
      if (memoryNodeMatch && request.method === "POST" && memoryNodeMatch[2]) {
        const body = await readJson(request) as { discard?: boolean; openedAt?: string };
        return json(response, 200, service.memory.notifications(decodeURIComponent(memoryNodeMatch[1]!), body.discard === true, typeof body.openedAt === "string" ? body.openedAt : undefined));
      }
      const memoryRetryMatch = url.pathname.match(/^\/v1\/memory\/tasks\/([^/]+)\/retry$/);
      if (memoryRetryMatch && request.method === "POST") return json(response, 202, service.memory.retry(decodeURIComponent(memoryRetryMatch[1]!)));

      if (request.method === "POST" && url.pathname === "/v1/document-sessions") {
        const fileName = decodeImportComponent(header(request, "x-file-name") ?? "", "invalid_file_name", "File name");
        const mimeType = header(request, "content-type")?.split(";", 1)[0] ?? "application/octet-stream";
        const translationMode = header(request, "x-translation-mode") ?? "none";
        try { validateResearchImportHeaders(fileName, mimeType); }
        catch (error) { throw new ResearchImportValidationError((error as Error).message, "unsupported_file_type"); }
        let pdfPages: import("@clew/capture-contracts").ResearchPdfPageSelection | undefined;
        try {
          pdfPages = parsePdfPageSelectionHeaders({
            mimeType,
            sourcePagesHeader: header(request, "x-pdf-source-pages"),
            pageRangesHeader: header(request, "x-pdf-page-ranges"),
            totalPagesHeader: header(request, "x-pdf-total-pages"),
          });
        } catch (error) {
          throw new ResearchImportValidationError((error as Error).message, "invalid_request");
        }
        const bytes = await readImportBytes(request);
        return json(response, 202, await service.documents.create({ fileName,
          mimeType, bytes,
          translationMode: translationMode as import("@clew/capture-contracts").ResearchDocumentTranslationMode,
          idempotencyKey: header(request, "idempotency-key") ?? "",
          ...(pdfPages ? { pdfPages } : {}) }));
      }
      const documentMatch = url.pathname.match(/^\/v1\/document-sessions\/([^/]+)$/);
      if (request.method === "GET" && documentMatch) {
        return json(response, 200, service.documents.getView(decodeURIComponent(documentMatch[1])));
      }
      const documentTranslationMatch = url.pathname.match(/^\/v1\/document-sessions\/([^/]+)\/translation$/);
      if (request.method === "POST" && documentTranslationMatch) {
        const body = await readJson(request) as { retranslate?: unknown; continueFromTaskId?: unknown };
        const key = header(request, "idempotency-key");
        if (typeof key !== "string" || !key.trim()) throw new ResearchValidationError("Idempotency-Key is required");
        if (body.retranslate !== undefined && typeof body.retranslate !== "boolean") throw new ResearchValidationError("retranslate must be boolean");
        if (body.continueFromTaskId !== undefined && (typeof body.continueFromTaskId !== "string" || !body.continueFromTaskId.trim() || body.retranslate === true)) throw new ResearchValidationError("Invalid translation continuation");
        return json(response, 202, await service.documents.startTranslation(decodeURIComponent(documentTranslationMatch[1]), {
          idempotencyKey: key, retranslate: body.retranslate === true, continueFromTaskId: body.continueFromTaskId as string | undefined }));
      }
      const documentProgressMatch = url.pathname.match(/^\/v1\/document-sessions\/([^/]+)\/progress$/);
      if (request.method === "PUT" && documentProgressMatch) {
        const body = await readJson(request) as { snapshotId?: unknown; blockId?: unknown; blockOrdinal?: unknown; scrollTop?: unknown };
        if (typeof body.snapshotId !== "string"
          || (body.blockId !== undefined && typeof body.blockId !== "string")
          || (body.blockOrdinal !== undefined && (!Number.isSafeInteger(body.blockOrdinal) || (body.blockOrdinal as number) < 0))
          || (body.scrollTop !== undefined && (typeof body.scrollTop !== "number" || !Number.isFinite(body.scrollTop) || body.scrollTop < 0))) {
          throw new ResearchValidationError("Invalid document reading progress");
        }
        return json(response, 200, await service.documents.saveProgress(decodeURIComponent(documentProgressMatch[1]), {
          snapshotId: body.snapshotId, ...(body.blockId !== undefined ? { blockId: body.blockId } : {}),
          ...(body.blockOrdinal !== undefined ? { blockOrdinal: body.blockOrdinal as number } : {}),
          ...(body.scrollTop !== undefined ? { scrollTop: body.scrollTop as number } : {}),
        }));
      }
      const documentMarkerRetryMatch = url.pathname.match(/^\/v1\/document-sessions\/([^/]+)\/markers\/retry$/);
      if (request.method === "POST" && documentMarkerRetryMatch) {
        return json(response, 202, await service.documents.retryMarkers(decodeURIComponent(documentMarkerRetryMatch[1])));
      }
      const documentExplanationStartMatch = url.pathname.match(/^\/v1\/document-sessions\/([^/]+)\/explanations$/);
      if (request.method === "POST" && documentExplanationStartMatch) {
        const body = await readJson(request) as { selectionId?: unknown };
        if (typeof body.selectionId !== "string" || !body.selectionId.trim()) throw new ResearchValidationError("selectionId is required");
        return json(response, 202, await service.documents.startExplanation(decodeURIComponent(documentExplanationStartMatch[1]), body.selectionId));
      }
      const documentTranslationRetryMatch = url.pathname.match(/^\/v1\/document-translation-tasks\/([^/]+)\/retry$/);
      if (request.method === "POST" && documentTranslationRetryMatch) {
        return json(response, 202, await service.documents.retryTranslation(decodeURIComponent(documentTranslationRetryMatch[1])));
      }
      const documentTranslationCancelMatch = url.pathname.match(/^\/v1\/document-translation-tasks\/([^/]+)\/cancel$/);
      if (request.method === "POST" && documentTranslationCancelMatch) {
        return json(response, 200, await service.documents.cancelTranslation(decodeURIComponent(documentTranslationCancelMatch[1])));
      }
      const documentExplanationEventsMatch = url.pathname.match(/^\/v1\/document-explanations\/([^/]+)\/events$/);
      if (request.method === "GET" && documentExplanationEventsMatch) {
        const afterId = Number(header(request, "last-event-id") ?? url.searchParams.get("after") ?? "0");
        if (!Number.isSafeInteger(afterId) || afterId < 0) throw new ResearchValidationError("Last-Event-ID must be a non-negative integer");
        return await streamDocumentExplanationEvents(request, response, service, decodeURIComponent(documentExplanationEventsMatch[1]), afterId, options.sse);
      }
      const documentExplanationMatch = url.pathname.match(/^\/v1\/document-explanations\/([^/]+)$/);
      if (request.method === "GET" && documentExplanationMatch) {
        return json(response, 200, service.documents.getExplanation(decodeURIComponent(documentExplanationMatch[1])));
      }
      const documentExplanationRetryMatch = url.pathname.match(/^\/v1\/document-explanations\/([^/]+)\/retry$/);
      if (request.method === "POST" && documentExplanationRetryMatch) {
        return json(response, 202, await service.documents.retryExplanation(decodeURIComponent(documentExplanationRetryMatch[1])));
      }
      const documentExplanationExpandMatch = url.pathname.match(/^\/v1\/document-explanations\/([^/]+)\/expand$/);
      if (request.method === "POST" && documentExplanationExpandMatch) {
        return json(response, 202, await service.documents.expandExplanation(decodeURIComponent(documentExplanationExpandMatch[1])));
      }
      const documentExplanationGrowMatch = url.pathname.match(/^\/v1\/document-explanations\/([^/]+)\/grow$/);
      if (request.method === "POST" && documentExplanationGrowMatch) {
        return json(response, 201, await service.documents.growExplanation(
          decodeURIComponent(documentExplanationGrowMatch[1]), header(request, "idempotency-key") ?? ""));
      }

      const researchImportsMatch = url.pathname.match(/^\/v1\/research-sessions\/([^/]+)\/imports$/);
      if (request.method === "POST" && researchImportsMatch) {
        const fileName = decodeImportComponent(header(request, "x-file-name") ?? "", "invalid_file_name", "File name");
        const mimeType = header(request, "content-type")?.split(";", 1)[0] ?? "application/octet-stream";
        try { validateResearchImportHeaders(fileName, mimeType); }
        catch (error) {
          const message = (error as Error).message;
          throw new ResearchImportValidationError(message, message.startsWith("Unsupported file type") ? "unsupported_file_type" : "invalid_file_name");
        }
        const bytes = await readImportBytes(request);
        const accepted = await service.researchImports.createImport(
          decodeImportComponent(researchImportsMatch[1], "invalid_request", "Research session ID"), fileName, mimeType,
          bytes, header(request, "idempotency-key") ?? "",
        );
        return json(response, 202, publicImportAccepted(accepted));
      }
      const researchContentMatch = url.pathname.match(/^\/v1\/research-sessions\/([^/]+)\/content\/([^/]+)$/);
      if (request.method === "GET" && researchContentMatch) {
        return json(response, 200, await service.getResearchContentView(
          decodeURIComponent(researchContentMatch[1]), decodeURIComponent(researchContentMatch[2]),
        ));
      }
      const researchImportEventsMatch = url.pathname.match(/^\/v1\/research-sessions\/([^/]+)\/imports\/([^/]+)\/events$/);
      if (request.method === "GET" && researchImportEventsMatch) {
        const afterId = Number(header(request, "last-event-id") ?? url.searchParams.get("after") ?? "0");
        if (!Number.isSafeInteger(afterId) || afterId < 0) throw new ResearchImportValidationError("Last-Event-ID must be a non-negative integer");
        return await streamResearchImportTaskEvents(request, response, service, decodeURIComponent(researchImportEventsMatch[1]), decodeURIComponent(researchImportEventsMatch[2]), afterId, options.sse);
      }
      const researchImportRetryMatch = url.pathname.match(/^\/v1\/research-sessions\/([^/]+)\/imports\/([^/]+)\/retry$/);
      if (request.method === "POST" && researchImportRetryMatch) {
        return json(response, 202, publicImportTask(await service.researchImports.retryTask(decodeURIComponent(researchImportRetryMatch[1]), decodeURIComponent(researchImportRetryMatch[2]))));
      }
      const researchImportCancelMatch = url.pathname.match(/^\/v1\/research-sessions\/([^/]+)\/imports\/([^/]+)\/cancel$/);
      if (request.method === "POST" && researchImportCancelMatch) {
        return json(response, 200, publicImportTask(await service.researchImports.cancelTask(decodeURIComponent(researchImportCancelMatch[1]), decodeURIComponent(researchImportCancelMatch[2]))));
      }
      const researchImportMatch = url.pathname.match(/^\/v1\/research-sessions\/([^/]+)\/imports\/([^/]+)$/);
      if (request.method === "GET" && researchImportMatch) {
        return json(response, 200, publicImportTask(service.researchImports.getTask(decodeURIComponent(researchImportMatch[1]), decodeURIComponent(researchImportMatch[2]))));
      }
      const researchAttachmentMatch = url.pathname.match(/^\/v1\/research-sessions\/([^/]+)\/attachments\/([^/]+)$/);
      const resourceMatch = /^\/v1\/research-sessions\/([^/]+)\/content\/([^/]+)\/resources\/([^/]+)$/.exec(url.pathname);
      if (request.method === "GET" && resourceMatch) {
        const resource = await service.researchImports.readResource(...resourceMatch.slice(1).map(decodeURIComponent) as [string, string, string]);
        const etag = `"${createHash("sha256").update(resource.bytes).digest("base64url").slice(0, 22)}"`;
        const commonHeaders = {
          "Cache-Control": "private, no-cache",
          ETag: etag,
          "X-Content-Type-Options": "nosniff",
        };
        if (matchesIfNoneMatch(header(request, "if-none-match"), etag)) {
          response.writeHead(304, commonHeaders);
          return response.end();
        }
        response.writeHead(200, {
          "Content-Type": resource.mimeType,
          "Content-Length": resource.bytes.byteLength,
          ...commonHeaders,
        });
        return response.end(resource.bytes);
      }
      if (request.method === "DELETE" && researchAttachmentMatch) {
        await service.researchImports.deleteAttachment(decodeURIComponent(researchAttachmentMatch[1]), decodeURIComponent(researchAttachmentMatch[2]));
        response.statusCode = 204;
        return response.end();
      }
      const researchMessagesMatch = url.pathname.match(/^\/v1\/research-sessions\/([^/]+)\/messages$/);
      if (request.method === "POST" && researchMessagesMatch) {
        const body = await readJson(request);
        try { validateResearchMessageInput(body); }
        catch (error) { throw new ResearchValidationError((error as Error).message); }
        const accepted = await service.research.submitMessage(
          decodeURIComponent(researchMessagesMatch[1]), body.content, header(request, "idempotency-key") ?? "",
          {
            ...(body.modelSelection ? { modelSelection: body.modelSelection } : {}),
            ...(body.webSearchMode !== undefined || body.allowWebSearch !== undefined
              ? { webSearchMode: normalizeWebSearchModeInput(body) }
              : {}),
            ...(body.thinkingEnabled !== undefined ? { thinkingEnabled: body.thinkingEnabled } : {}),
            ...(body.thinking !== undefined ? { thinking: body.thinking } : {}),
            ...(body.selectionId !== undefined ? { selectionId: body.selectionId } : {}),
            ...(body.citations !== undefined ? { citations: body.citations } : {}),
            ...(body.contentSnapshotIds !== undefined ? { contentSnapshotIds: body.contentSnapshotIds } : {}),
            ...(body.knowledgeBaseIds !== undefined ? { knowledgeBaseIds: body.knowledgeBaseIds } : {}),
            ...(body.contentSnapshotId !== undefined ? { contentSnapshotId: body.contentSnapshotId } : {}),
          },
        );
        return json(response, 202, accepted);
      }
      const researchSessionNodesMatch = url.pathname.match(/^\/v1\/research-sessions\/([^/]+)\/nodes$/);
      if (request.method === "GET" && researchSessionNodesMatch) {
        return json(response, 200, service.nodeGrowth.getNodeTree(decodeURIComponent(researchSessionNodesMatch[1])));
      }
      if (request.method === "GET" && url.pathname === "/v1/research-map") {
        const input = parseGraphObservationInput(url);
        return json(response, 200, service.nodeGrowth.getReadonlyGraphObservation(input));
      }
      const researchSessionGraphMatch = url.pathname.match(/^\/v1\/research-sessions\/([^/]+)\/graph$/);
      if (request.method === "GET" && researchSessionGraphMatch) {
        const focusNodeId = url.searchParams.get("focusNodeId") ?? undefined;
        const maxDepth = parseGraphProjectionDepth(url.searchParams.get("maxDepth"));
        return json(response, 200, service.nodeGrowth.getGraphProjection(
          decodeURIComponent(researchSessionGraphMatch[1]),
          focusNodeId,
          maxDepth,
        ));
      }
      const researchSessionMatch = url.pathname.match(/^\/v1\/research-sessions\/([^/]+)$/);
      if (request.method === "GET" && researchSessionMatch) {
        return json(response, 200, publicImportView(service.research.getSession(decodeURIComponent(researchSessionMatch[1]))));
      }
      if (request.method === "PATCH" && researchSessionMatch) {
        const body = await readJson(request);
        try { validateResearchSessionUpdateInput(body); }
        catch (error) { throw new ResearchValidationError((error as Error).message); }
        return json(response, 200, await service.research.updateSession(decodeURIComponent(researchSessionMatch[1]), body));
      }
      const researchSessionTrashMatch = url.pathname.match(/^\/v1\/research-sessions\/([^/]+)\/trash$/);
      if (request.method === "PUT" && researchSessionTrashMatch) {
        return json(response, 200, await service.research.trashSession(decodeURIComponent(researchSessionTrashMatch[1])));
      }
      const researchSessionRestoreMatch = url.pathname.match(/^\/v1\/research-sessions\/([^/]+)\/restore$/);
      if (request.method === "PUT" && researchSessionRestoreMatch) {
        return json(response, 200, await service.research.restoreSession(decodeURIComponent(researchSessionRestoreMatch[1])));
      }
      if (request.method === "DELETE" && researchSessionMatch) {
        await service.research.deleteSession(decodeURIComponent(researchSessionMatch[1]));
        return json(response, 200, { deleted: true });
      }
      if (request.method === "GET" && url.pathname === "/v1/projects") {
        return json(response, 200, service.projects.listProjects());
      }
      if (request.method === "POST" && url.pathname === "/v1/projects") {
        const body = await readJsonOptional(request);
        try { validateProjectInput(body); }
        catch (error) { throw new ResearchValidationError((error as Error).message); }
        return json(response, 201, await service.projects.createProject(body, header(request, "idempotency-key") ?? ""));
      }
      const projectMatch = url.pathname.match(/^\/v1\/projects\/([^/]+)$/);
      if (request.method === "PATCH" && projectMatch) {
        const body = await readJson(request);
        try { validateProjectInput(body); }
        catch (error) { throw new ResearchValidationError((error as Error).message); }
        return json(response, 200, await service.projects.renameProject(decodeURIComponent(projectMatch[1]), body.name));
      }
      if (request.method === "DELETE" && projectMatch) {
        await service.projects.deleteProject(decodeURIComponent(projectMatch[1]));
        return json(response, 200, { deleted: true });
      }
      const researchTaskEventsMatch = url.pathname.match(/^\/v1\/research-tasks\/([^/]+)\/events$/);
      if (request.method === "GET" && researchTaskEventsMatch) {
        const afterId = Number(header(request, "last-event-id") ?? url.searchParams.get("after") ?? "0");
        if (!Number.isSafeInteger(afterId) || afterId < 0) throw new ResearchValidationError("Last-Event-ID must be a non-negative integer");
        return await streamResearchTaskEvents(request, response, service, decodeURIComponent(researchTaskEventsMatch[1]), afterId, options.sse);
      }
      const researchTaskRetryMatch = url.pathname.match(/^\/v1\/research-tasks\/([^/]+)\/retry$/);
      if (request.method === "POST" && researchTaskRetryMatch) {
        return json(response, 202, await service.research.retryTask(decodeURIComponent(researchTaskRetryMatch[1])));
      }
      // ADR-0035 暂停/继续/停止：状态转换由服务层落库并中止物理流，响应返回更新后的任务。
      const researchTaskPauseMatch = url.pathname.match(/^\/v1\/research-tasks\/([^/]+)\/pause$/);
      if (request.method === "POST" && researchTaskPauseMatch) {
        return json(response, 200, await service.research.pauseTask(decodeURIComponent(researchTaskPauseMatch[1])));
      }
      const researchTaskResumeMatch = url.pathname.match(/^\/v1\/research-tasks\/([^/]+)\/resume$/);
      if (request.method === "POST" && researchTaskResumeMatch) {
        return json(response, 202, await service.research.resumeTask(decodeURIComponent(researchTaskResumeMatch[1])));
      }
      const researchTaskStopMatch = url.pathname.match(/^\/v1\/research-tasks\/([^/]+)\/stop$/);
      if (request.method === "POST" && researchTaskStopMatch) {
        const body = await readJson(request);
        const attempt = body && typeof body === "object" && "generationAttempt" in body ? body.generationAttempt : undefined;
        if (typeof attempt !== "number" || !Number.isSafeInteger(attempt) || attempt < 1) throw new ResearchValidationError("generationAttempt must identify the displayed generation");
        return json(response, 200, await service.research.stopTask(decodeURIComponent(researchTaskStopMatch[1]), attempt));
      }
      // 重新生成：替换当前正文，任务 queued 重跑。
      const researchTaskRegenerateMatch = url.pathname.match(/^\/v1\/research-tasks\/([^/]+)\/regenerate$/);
      if (request.method === "POST" && researchTaskRegenerateMatch) {
        return json(response, 202, await service.research.regenerateTask(decodeURIComponent(researchTaskRegenerateMatch[1])));
      }
      const researchTaskMatch = url.pathname.match(/^\/v1\/research-tasks\/([^/]+)$/);
      if (request.method === "GET" && researchTaskMatch) {
        return json(response, 200, service.research.getTask(decodeURIComponent(researchTaskMatch[1])));
      }
      const researchTermDetectionRetryMatch = url.pathname.match(/^\/v1\/research-term-marker-tasks\/([^/]+)\/retry$/);
      if (request.method === "POST" && researchTermDetectionRetryMatch) {
        const input = await readJson(request) as import("@clew/capture-contracts").RetryTermDetectionInput;
        return json(response, 202, await service.retryTermDetection(decodeURIComponent(researchTermDetectionRetryMatch[1]), input));
      }
      const researchTermPreviewEventsMatch = url.pathname.match(/^\/v1\/research-term-preview-tasks\/([^/]+)\/events$/);
      if (request.method === "GET" && researchTermPreviewEventsMatch) {
        const afterId = Number(header(request, "last-event-id") ?? url.searchParams.get("after") ?? "0");
        if (!Number.isSafeInteger(afterId) || afterId < 0) throw new ResearchTermPreviewValidationError("Last-Event-ID must be a non-negative integer");
        return await streamResearchTermPreviewEvents(request, response, service, decodeURIComponent(researchTermPreviewEventsMatch[1]), afterId, options.sse);
      }
      const researchTermPreviewRetryMatch = url.pathname.match(/^\/v1\/research-term-preview-tasks\/([^/]+)\/retry$/);
      if (request.method === "POST" && researchTermPreviewRetryMatch) {
        return json(response, 202, await service.termPreviews.retryTask(decodeURIComponent(researchTermPreviewRetryMatch[1])));
      }
      const researchTermPreviewExpandMatch = url.pathname.match(/^\/v1\/research-term-preview-tasks\/([^/]+)\/expand$/);
      if (request.method === "POST" && researchTermPreviewExpandMatch) {
        return json(response, 202, await service.termPreviews.expandPreview(decodeURIComponent(researchTermPreviewExpandMatch[1])));
      }
      const researchTermPreviewTaskMatch = url.pathname.match(/^\/v1\/research-term-preview-tasks\/([^/]+)$/);
      if (request.method === "GET" && researchTermPreviewTaskMatch) {
        return json(response, 200, service.termPreviews.getPreview(decodeURIComponent(researchTermPreviewTaskMatch[1])));
      }
      const researchTermPreviewGrowMatch = url.pathname.match(/^\/v1\/research-term-previews\/([^/]+)\/grow$/);
      if (request.method === "POST" && researchTermPreviewGrowMatch) {
        const body = await readJsonOptional(request);
        try { validateResearchTermPreviewGrowthInput(body); }
        catch (error) { throw new ResearchTermPreviewValidationError((error as Error).message); }
        return json(response, 202, await service.nodeGrowth.startChildNodeFromTermPreview(
          decodeURIComponent(researchTermPreviewGrowMatch[1]), header(request, "idempotency-key") ?? "", body?.mention,
        ));
      }
      const researchSelectionsMatch = url.pathname.match(/^\/v1\/research-sessions\/([^/]+)\/selections$/);
      if (request.method === "POST" && researchSelectionsMatch) {
        const body = await readJson(request);
        try { validateResearchSelectionInput(body); }
        catch (error) { throw new ResearchSelectionValidationError((error as Error).message); }
        const accepted = await service.researchSelections.createSelection(
          decodeURIComponent(researchSelectionsMatch[1]), body, header(request, "idempotency-key") ?? "",
        );
        return json(response, 201, accepted);
      }
      if (request.method === "GET" && researchSelectionsMatch) {
        return json(response, 200, service.researchSelections.listSelections(decodeURIComponent(researchSelectionsMatch[1])));
      }
      const researchSelectionMatch = url.pathname.match(/^\/v1\/research-sessions\/([^/]+)\/selections\/([^/]+)$/);
      if (request.method === "GET" && researchSelectionMatch) {
        return json(response, 200, service.researchSelections.getSelection(decodeURIComponent(researchSelectionMatch[1]), decodeURIComponent(researchSelectionMatch[2])));
      }
      const researchNodeMessagesMatch = url.pathname.match(/^\/v1\/research-nodes\/([^/]+)\/messages$/);
      if (request.method === "POST" && researchNodeMessagesMatch) {
        const body = await readJson(request);
        try { validateResearchMessageInput(body); }
        catch (error) { throw new ResearchValidationError((error as Error).message); }
        const accepted = await service.research.submitMessageToNode(
          decodeURIComponent(researchNodeMessagesMatch[1]), body.content, header(request, "idempotency-key") ?? "",
          {
            ...(body.modelSelection ? { modelSelection: body.modelSelection } : {}),
            ...(body.webSearchMode !== undefined || body.allowWebSearch !== undefined
              ? { webSearchMode: normalizeWebSearchModeInput(body) }
              : {}),
            ...(body.thinkingEnabled !== undefined ? { thinkingEnabled: body.thinkingEnabled } : {}),
            ...(body.thinking !== undefined ? { thinking: body.thinking } : {}),
            ...(body.selectionId !== undefined ? { selectionId: body.selectionId } : {}),
            ...(body.citations !== undefined ? { citations: body.citations } : {}),
            ...(body.contentSnapshotIds !== undefined ? { contentSnapshotIds: body.contentSnapshotIds } : {}),
            ...(body.knowledgeBaseIds !== undefined ? { knowledgeBaseIds: body.knowledgeBaseIds } : {}),
            ...(body.contentSnapshotId !== undefined ? { contentSnapshotId: body.contentSnapshotId } : {}),
          },
        );
        return json(response, 202, accepted);
      }
      const researchNodeTermPreviewsMatch = url.pathname.match(/^\/v1\/research-nodes\/([^/]+)\/term-previews$/);
      const selectionExplanationMatch = url.pathname.match(/^\/v1\/research-nodes\/([^/]+)\/selection-explanations$/);
      if (request.method === "POST" && selectionExplanationMatch) {
        const body = await readJson(request) as { selectionId?: unknown };
        if (typeof body?.selectionId !== "string" || !body.selectionId.trim()) throw new ResearchTermPreviewValidationError("selectionId is required");
        return json(response, 202, await service.termPreviews.startSelection(decodeURIComponent(selectionExplanationMatch[1]), body.selectionId, header(request, "idempotency-key") ?? ""));
      }
      if (request.method === "POST" && researchNodeTermPreviewsMatch) {
        const body = await readJson(request);
        try { validateResearchTermPreviewInput(body); }
        catch (error) { throw new ResearchTermPreviewValidationError((error as Error).message); }
        return json(response, 202, await service.termPreviews.start(
          decodeURIComponent(researchNodeTermPreviewsMatch[1]), body, header(request, "idempotency-key") ?? "",
        ));
      }
      const researchNodeForkMatch = url.pathname.match(/^\/v1\/research-nodes\/([^/]+)\/fork$/);
      if (request.method === "POST" && researchNodeForkMatch) {
        const body = await readJson(request);
        try { validateForkResearchNodeInput(body); }
        catch (error) { throw new DeepResearchValidationError((error as Error).message); }
        return json(response, 201, await service.nodeGrowth.forkResearchNode(
          decodeURIComponent(researchNodeForkMatch[1]),
          body.sourceMessageId,
          header(request, "idempotency-key") ?? "",
        ));
      }
      const researchNodeForkSyncMatch = url.pathname.match(/^\/v1\/research-nodes\/([^/]+)\/fork\/sync$/);
      if (request.method === "POST" && researchNodeForkSyncMatch) {
        return json(response, 200, await service.nodeGrowth.syncResearchNodeFork(
          decodeURIComponent(researchNodeForkSyncMatch[1]),
        ));
      }
      const nodeDeletionPreviewMatch = url.pathname.match(/^\/v1\/research-nodes\/([^/]+)\/deletion-preview$/);
      if (request.method === "GET" && nodeDeletionPreviewMatch) {
        return json(response, 200, service.research.previewNodeDeletion(decodeURIComponent(nodeDeletionPreviewMatch[1])));
      }
      const researchNodeMatch = url.pathname.match(/^\/v1\/research-nodes\/([^/]+)$/);
      if (request.method === "DELETE" && researchNodeMatch) {
        const body = await readJson(request) as { confirmedNodeIds?: unknown };
        if (!Array.isArray(body?.confirmedNodeIds) || !body.confirmedNodeIds.length || body.confirmedNodeIds.some(id => typeof id !== "string" || !id.trim())) {
          throw new ResearchValidationError("confirmedNodeIds must contain the confirmed subtree");
        }
        return json(response, 200, await service.research.deleteNodeSubtree(decodeURIComponent(researchNodeMatch[1]), body.confirmedNodeIds));
      }
      if (request.method === "GET" && researchNodeMatch) {
        const payload = publicImportView(await service.getResearchNodeView(decodeURIComponent(researchNodeMatch[1])));
        const body = Buffer.from(JSON.stringify(payload), "utf8");
        const etag = `W/"${createHash("sha256").update(body).digest("base64url").slice(0, 22)}"`;
        if (matchesIfNoneMatch(header(request, "if-none-match"), etag)) {
          response.writeHead(304, { "Cache-Control": "private, no-cache", ETag: etag });
          return response.end();
        }
        response.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Length": body.byteLength,
          "Cache-Control": "private, no-cache",
          ETag: etag,
        });
        return response.end(body);
      }
      const researchNodePreferencesMatch = url.pathname.match(/^\/v1\/research-nodes\/([^/]+)\/composer-preferences$/);
      if (request.method === "PUT" && researchNodePreferencesMatch) {
        const body = await readJson(request);
        try { validateComposerPreferences(body); }
        catch (error) { throw new ResearchValidationError((error as Error).message); }
        return json(response, 200, await service.updateResearchNodeComposerPreferences(
          decodeURIComponent(researchNodePreferencesMatch[1]), body,
        ));
      }
      const researchBodyVersionMatch = url.pathname.match(/^\/v1\/research-body-versions\/([^/]+)$/);
      if (request.method === "GET" && researchBodyVersionMatch) {
        return json(response, 200, service.getResearchBodyVersionView(decodeURIComponent(researchBodyVersionMatch[1])));
      }
      const researchNodeChildrenMatch = url.pathname.match(/^\/v1\/research-nodes\/([^/]+)\/children$/);
      if (request.method === "POST" && researchNodeChildrenMatch) {
        const body = await readJson(request);
        try { validateCreateExplicitResearchChildInput(body); }
        catch (error) { throw new DeepResearchValidationError((error as Error).message); }
        return json(response, 201, await service.nodeGrowth.createExplicitChildNode(
          decodeURIComponent(researchNodeChildrenMatch[1]), body, header(request, "idempotency-key") ?? "",
        ));
      }
      if (request.method === "GET" && researchNodeChildrenMatch) {
        return json(response, 200, service.nodeGrowth.listChildNodes(decodeURIComponent(researchNodeChildrenMatch[1])));
      }
      if (request.method === "POST" && url.pathname === "/v1/research-later-items") {
        const body = await readJson(request);
        try { validateResearchLaterItemInput(body); }
        catch (error) { throw new ResearchLaterValidationError((error as Error).message); }
        return json(response, 201, await service.researchLater.createItem(body, header(request, "idempotency-key") ?? ""));
      }
      if (request.method === "GET" && url.pathname === "/v1/research-later-items") {
        const status = url.searchParams.get("status");
        if (status !== null && status !== "pending" && status !== "done") {
          throw new ResearchLaterValidationError("status must be pending or done");
        }
        return json(response, 200, service.researchLater.listItems(status ?? undefined));
      }
      const researchLaterItemMatch = url.pathname.match(/^\/v1\/research-later-items\/([^/]+)$/);
      if (request.method === "GET" && researchLaterItemMatch) {
        return json(response, 200, service.researchLater.getItem(decodeURIComponent(researchLaterItemMatch[1])));
      }
      if (request.method === "PUT" && researchLaterItemMatch) {
        const body = await readJson(request);
        try { validateResearchLaterItemUpdate(body); }
        catch (error) { throw new ResearchLaterValidationError((error as Error).message); }
        return json(response, 200, await service.researchLater.updateItem(decodeURIComponent(researchLaterItemMatch[1]), body));
      }
      if (request.method === "DELETE" && researchLaterItemMatch) {
        await service.researchLater.deleteItem(decodeURIComponent(researchLaterItemMatch[1]));
        return json(response, 200, { deleted: true });
      }
      if (request.method === "GET" && url.pathname === "/v1/settings/weak-markers") {
        return json(response, 200, service.getWeakMarkerSettings());
      }
      if (request.method === "PUT" && url.pathname === "/v1/settings/weak-markers") {
        return json(response, 200, await service.updateWeakMarkerSettings(await readJson(request)));
      }
      if (request.method === "GET" && url.pathname === "/v1/settings/visualization") {
        return json(response, 200, service.getVisualizationSettings());
      }
      if (request.method === "PUT" && url.pathname === "/v1/settings/visualization") {
        return json(response, 200, await service.updateVisualizationSettings(await readJson(request)));
      }
      if (request.method === "GET" && url.pathname === "/v1/settings/personalization") {
        return json(response, 200, service.getPersonalizationSettings());
      }
      if (request.method === "PUT" && url.pathname === "/v1/settings/personalization") {
        return json(response, 200, await service.updatePersonalizationSettings(await readJson(request)));
      }
      if (request.method === "POST" && url.pathname === "/v1/settings/personalization/onboarding") {
        return json(response, 200, await service.completePersonalizationOnboarding());
      }
      if (request.method === "GET" && url.pathname === "/v1/settings/feature-guides") {
        return json(response, 200, service.getFeatureGuideState());
      }
      const featureGuideSeenMatch = url.pathname.match(/^\/v1\/settings\/feature-guides\/([^/]+)\/seen$/);
      if (request.method === "POST" && featureGuideSeenMatch) {
        let guideId: string;
        try {
          guideId = decodeURIComponent(featureGuideSeenMatch[1]!);
        } catch {
          throw new ValidationError("Invalid feature guide id encoding");
        }
        return json(response, 200, await service.markFeatureGuideSeen(guideId));
      }
      if (request.method === "PUT" && url.pathname === "/v1/settings/feature-guides") {
        return json(response, 200, await service.updateFeatureGuideState(await readJson(request)));
      }

      return json(response, 404, { error: { code: "not_found", message: "Route not found" } });
    } catch (error) {
      if (options.websiteAccess && error instanceof WebsiteError) return json(response, error.status, { error: { code: error.code, message: error.message } });
      if (error instanceof ChatGptPlanConnectionError) return json(response, 502, { error: { code: "chatgpt_connection_unavailable", message: error.message } });
      if (response.headersSent) {
        response.end();
        return;
      }
      if (error instanceof LocalAccessError) {
        return json(response, 403, { error: { code: "local_access_denied", message: error.message } });
      }
      if (error instanceof ResearchImportConflictError || error instanceof ResearchSelectionConflictError || error instanceof ResearchLaterConflictError || error instanceof ResearchConflictError || error instanceof ResearchTermPreviewConflictError || error instanceof DeepResearchConflictError) {
        const code = error instanceof ResearchConflictError ? error.code : error instanceof DeepResearchConflictError ? error.code : error instanceof ResearchTermPreviewConflictError ? error.code : error.code;
        return json(response, 409, { error: { code, message: error.message } });
      }
      if (error instanceof ValidationError || error instanceof ResearchValidationError || error instanceof ResearchImportValidationError || error instanceof ResearchSelectionValidationError || error instanceof DeepResearchValidationError || error instanceof ResearchLaterValidationError || error instanceof ResearchTermPreviewValidationError || error instanceof ChatRunRecordsValidationError || error instanceof TokenUsageValidationError || error instanceof SyntaxError) {
        const code = error instanceof ResearchImportValidationError ? error.code
          : error instanceof ResearchValidationError ? error.code
            : "invalid_request";
        const status = code === "file_too_large" ? 413 : code === "unsupported_file_type" ? 415 : code === "invalid_file_content" ? 422 : 400;
        return json(response, status, { error: { code, message: error.message } });
      }
      if (error instanceof NotFoundError || error instanceof ResearchNotFoundError || error instanceof ResearchImportNotFoundError || error instanceof ResearchSelectionNotFoundError || error instanceof DeepResearchNotFoundError || error instanceof ResearchLaterNotFoundError || error instanceof ResearchTermPreviewNotFoundError) return json(response, 404, { error: { code: "not_found", message: error.message } });
      if (options.websiteAccess) console.error("Clew API request failed", { method: request.method, code: "internal_error" });
      else console.error(error);
      return json(response, 500, { error: { code: "internal_error", message: "Internal server error" } });
    }
  };
}

function parseGraphProjectionDepth(value: string | null): number | undefined {
  if (value === null) return undefined;
  if (!/^\d+$/.test(value)) {
    throw new ResearchValidationError("maxDepth must be a non-negative safe integer");
  }
  const maxDepth = Number(value);
  if (!Number.isSafeInteger(maxDepth) || maxDepth > MAX_GRAPH_PROJECTION_DEPTH) {
    throw new ResearchValidationError(`maxDepth must be between 0 and ${MAX_GRAPH_PROJECTION_DEPTH}`);
  }
  return maxDepth;
}

function parseGraphObservationInput(url: URL): import("@clew/capture-contracts").ResearchGraphObservationInput {
  if (url.searchParams.has("updatedFrom") || url.searchParams.has("updatedTo")) {
    throw new ResearchValidationError("updatedFrom and updatedTo are no longer supported; use createdFrom and createdBefore");
  }
  const focusNodeId = url.searchParams.get("focusNodeId")?.trim() || undefined;
  const projectIds = url.searchParams.getAll("projectId").map((value) => value.trim()).filter(Boolean);
  const includeUncategorizedValues = url.searchParams.getAll("includeUncategorized");
  if (includeUncategorizedValues.length > 1 || (includeUncategorizedValues.length === 1 && includeUncategorizedValues[0] !== "true")) {
    throw new ResearchValidationError("includeUncategorized must be true when specified once");
  }
  const includeUncategorized = includeUncategorizedValues[0] === "true";
  const includeAssociationHintValues = url.searchParams.getAll("includeAssociationHints");
  if (includeAssociationHintValues.length > 1 || (includeAssociationHintValues.length === 1 && includeAssociationHintValues[0] !== "true")) {
    throw new ResearchValidationError("includeAssociationHints must be true when specified once");
  }
  const associationCandidateNodeIdValues = url.searchParams.getAll("associationCandidateNodeId");
  if (associationCandidateNodeIdValues.length > 1) {
    throw new ResearchValidationError("associationCandidateNodeId must be specified at most once");
  }
  const associationCandidateNodeId = associationCandidateNodeIdValues[0]?.trim() || undefined;
  const temporaryFusionValues = url.searchParams.getAll("includeTemporaryFusions");
  if (temporaryFusionValues.length > 1 || (temporaryFusionValues.length === 1 && temporaryFusionValues[0] !== "true")) {
    throw new ResearchValidationError("includeTemporaryFusions must be true when specified once");
  }
  if (url.searchParams.has("includeArchived")) {
    throw new ResearchValidationError("includeArchived is no longer supported; use lifecycle");
  }
  const lifecycleValues = url.searchParams.getAll("lifecycle");
  if (lifecycleValues.length > 0 && (
    lifecycleValues.some((value) => value !== "active" && value !== "archived")
    || new Set(lifecycleValues).size !== lifecycleValues.length
  )) {
    throw new ResearchValidationError("lifecycle must be a non-duplicated active or archived value");
  }
  const relationshipKindsWereSpecified = url.searchParams.has("relationshipKind");
  const relationshipKindValues = url.searchParams.getAll("relationshipKind");
  const encodesEmptyRelationshipSet = relationshipKindValues.length === 1 && relationshipKindValues[0] === "";
  if (!encodesEmptyRelationshipSet && relationshipKindValues.some((kind) => kind !== "parent-child" && kind !== "fork" && kind !== "fused-from")) {
    throw new ResearchValidationError("relationshipKind must be parent-child, fork or fused-from");
  }
  const relationshipKinds = encodesEmptyRelationshipSet ? [] : relationshipKindValues;
  const createdFrom = parseOptionalIsoDate(url.searchParams.get("createdFrom"), "createdFrom");
  const createdBefore = parseOptionalIsoDate(url.searchParams.get("createdBefore"), "createdBefore");
  if (createdFrom && createdBefore && createdFrom >= createdBefore) {
    throw new ResearchValidationError("createdFrom must be earlier than createdBefore");
  }
  return {
    ...(focusNodeId ? { focusNodeId } : {}),
    ...(projectIds.length ? { projectIds } : {}),
    ...(includeUncategorized ? { includeUncategorized: true as const } : {}),
    ...(includeAssociationHintValues[0] === "true" ? { includeAssociationHints: true as const } : {}),
    ...(associationCandidateNodeId ? { associationCandidateNodeId } : {}),
    ...(temporaryFusionValues[0] === "true" ? { includeTemporaryFusions: true as const } : {}),
    ...(lifecycleValues.length ? { lifecycles: lifecycleValues as Array<"active" | "archived"> } : {}),
    ...(createdFrom ? { createdFrom } : {}),
    ...(createdBefore ? { createdBefore } : {}),
    ...(relationshipKindsWereSpecified
      ? { relationshipKinds: relationshipKinds as Array<"parent-child" | "fork" | "fused-from"> }
      : {}),
  };
}

function parseOptionalIsoDate(value: string | null, label: string): string | undefined {
  if (value === null) return undefined;
  const ISO_DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;
  const match = ISO_DATE_TIME.exec(value);
  const year = Number(match?.[1]);
  const month = Number(match?.[2]);
  const day = Number(match?.[3]);
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  if (!match || day < 1 || day > (daysInMonth ?? 0) || Number.isNaN(Date.parse(value))) {
    throw new ResearchValidationError(`${label} must be an ISO date-time`);
  }
  return new Date(value).toISOString();
}

function decodeImportComponent(value: string, code: string, label: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new ResearchImportValidationError(`${label} is not valid URL encoding`, code);
  }
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  const bytes = await readBytes(request, JSON_LIMIT);
  return JSON.parse(Buffer.from(bytes).toString("utf8"));
}

async function readJsonOptional(request: IncomingMessage): Promise<unknown> {
  const bytes = await readBytes(request, JSON_LIMIT);
  const text = Buffer.from(bytes).toString("utf8").trim();
  if (!text) return {};
  return JSON.parse(text);
}

async function readImportBytes(request: IncomingMessage): Promise<Uint8Array> {
  try {
    return await readBytes(request, RESEARCH_IMPORT_MAX_BYTES);
  } catch (error) {
    if (error instanceof ValidationError && error.message === "Request body too large") {
      throw new ResearchImportValidationError("File exceeds the 20 MiB limit", "file_too_large");
    }
    throw error;
  }
}

async function readBytes(request: IncomingMessage, limit: number): Promise<Uint8Array> {
  const declaredLength = Number(header(request, "content-length") ?? 0);
  if (Number.isFinite(declaredLength) && declaredLength > limit) throw new ValidationError("Request body too large");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.from(chunk);
    size += buffer.length;
    if (size > limit) throw new ValidationError("Request body too large");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

function header(request: IncomingMessage, name: string): string | undefined {
  const value = request.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

function splitEntityTags(headerValue: string): string[] {
  const tags: string[] = [];
  let start = 0;
  let inQuotes = false;
  for (let index = 0; index < headerValue.length; index += 1) {
    const ch = headerValue[index];
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (ch === "," && !inQuotes) {
      const candidate = headerValue.slice(start, index).trim();
      if (candidate) tags.push(candidate);
      start = index + 1;
    }
  }
  const tail = headerValue.slice(start).trim();
  if (tail) tags.push(tail);
  return tags;
}

function normalizeOpaqueTag(etag: string): string | undefined {
  const trimmed = etag.trim();
  const unweakened = trimmed.startsWith("W/") ? trimmed.slice(2) : trimmed;
  return unweakened.length >= 2 && unweakened.startsWith('"') && unweakened.endsWith('"')
    ? unweakened
    : undefined;
}

/** RFC 9110 §8.8.3.2 weak entity-tag comparison for If-None-Match headers. */
export function matchesIfNoneMatch(ifNoneMatchHeader: string | undefined, currentEtag: string): boolean {
  if (!ifNoneMatchHeader) return false;
  const trimmed = ifNoneMatchHeader.trim();
  if (!trimmed) return false;
  if (trimmed === "*") return true;
  const target = normalizeOpaqueTag(currentEtag);
  if (!target) return false;
  for (const candidate of splitEntityTags(trimmed)) {
    if (candidate === "*" || normalizeOpaqueTag(candidate) === target) return true;
  }
  return false;
}

function json(response: ServerResponse, status: number, payload: unknown) {
  response.statusCode = status;
  response.setHeader("Content-Type", "application/json; charset=utf-8");
  response.end(JSON.stringify(payload));
}

function binary(response: ServerResponse, bytes: Uint8Array, contentType: string, fileName?: string) {
  response.statusCode = 200;
  response.setHeader("Content-Type", contentType);
  response.setHeader("Content-Length", String(bytes.byteLength));
  response.setHeader("Cache-Control", "private, no-store");
  response.setHeader("X-Content-Type-Options", "nosniff");
  if (fileName) response.setHeader("Content-Disposition", `inline; filename*=UTF-8''${encodeURIComponent(fileName)}`);
  response.end(Buffer.from(bytes));
}

function send(response: ServerResponse, status: number) {
  response.statusCode = status;
  response.end();
}


function requestToken(request: IncomingMessage): string | undefined {
  const authorization = header(request, "authorization");
  if (authorization?.startsWith("Bearer ")) return authorization.slice(7).trim();
  return sessionCookieToken(request);
}

function sessionCookieToken(request: IncomingMessage): string | undefined {
  const cookie = header(request, "cookie");
  return cookie?.split(";").map((item) => item.trim()).find((item) => item.startsWith("clew_session="))?.slice("clew_session=".length);
}

const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "[::1]"]);
const LOOPBACK_HOST_PATTERN = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/;

function parseLoopbackOrigin(origin: string): URL | undefined {
  let parsed: URL;
  try { parsed = new URL(origin); }
  catch { return undefined; }
  if (
    parsed.protocol !== "http:"
    || parsed.pathname !== "/"
    || parsed.search
    || parsed.hash
    || parsed.username
    || parsed.password
    || !LOOPBACK_HOSTNAMES.has(parsed.hostname)
  ) {
    return undefined;
  }
  return parsed;
}

function setCors(request: IncomingMessage, response: ServerResponse) {
  const origin = header(request, "origin");
  if (origin && parseLoopbackOrigin(origin)) {
    response.setHeader("Access-Control-Allow-Origin", origin);
    response.setHeader("Vary", "Origin");
  }
  response.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Idempotency-Key, X-File-Name, X-Translation-Mode, X-PDF-Source-Pages, X-PDF-Page-Ranges, X-PDF-Total-Pages, X-Clew-User, Authorization, Last-Event-ID, If-None-Match",
  );
  response.setHeader("Access-Control-Expose-Headers", "ETag");
  response.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
}

class LocalAccessError extends Error {}

function validateLocalRequest(request: IncomingMessage): void {
  const host = header(request, "host")?.toLowerCase();
  if (!host || !LOOPBACK_HOST_PATTERN.test(host)) {
    throw new LocalAccessError("Clew only accepts loopback Host headers");
  }
  const origin = header(request, "origin");
  if (!origin) return;
  const parsed = parseLoopbackOrigin(origin);
  if (!parsed || parsed.host.toLowerCase() !== host.replace(/:80$/, "")) {
    throw new LocalAccessError("Request Origin does not match the Clew service");
  }
}

interface SseStreamSpec<TEvent extends { id?: number; type: string }> {
  request: IncomingMessage;
  response: ServerResponse;
  initialCursor: number;
  sse?: ApiServerOptions["sse"];
  emitInitial: (write: (event: TEvent) => void) => number;
  wait: (timeoutMs: number, signal: AbortSignal) => Promise<void>;
  drain: (cursor: number) => TEvent[];
  checkTerminal: (write: (event: TEvent) => void) => boolean;
}

function writeSseEvent<TEvent extends { id?: number; type: string }>(response: ServerResponse, event: TEvent): void {
  const idLine = event.id !== undefined ? `id: ${event.id}\n` : "";
  response.write(`${idLine}event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
}

function isSseMissingTargetError(error: unknown): boolean {
  return error instanceof NotFoundError
    || error instanceof ResearchNotFoundError
    || error instanceof ResearchImportNotFoundError
    || error instanceof ResearchTermPreviewNotFoundError;
}

/**
 * 4 条 SSE 路由共享的生命周期循环：
 * - 首帧下发 `retry: 1000\n\n`；
 * - 监听 `response.once("close")`（不监听 GET 会提前触发的 `request.close`）实现 0ms 断开与 waitController 中止；
 * - 每轮先注册可中止 waiter 再按游标 drain DB（消除 read/subscribe 竞态），15s 空闲发送具名 `event: ping`，
 *   达到 maxLifetimeMs 发送 `event: reconnect` 并优雅收尾。
 */
async function runSseStream<TEvent extends { id?: number; type: string }>(spec: SseStreamSpec<TEvent>): Promise<void> {
  const { request, response } = spec;
  const redrainMs = Math.max(1, spec.sse?.redrainMs ?? DEFAULT_SSE_REDRAIN_MS);
  const pingIntervalMs = Math.max(1, spec.sse?.pingIntervalMs ?? DEFAULT_SSE_PING_INTERVAL_MS);
  const maxLifetimeMs = Math.max(1, spec.sse?.maxLifetimeMs ?? DEFAULT_SSE_MAX_LIFETIME_MS);

  response.statusCode = 200;
  response.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  response.setHeader("Cache-Control", "no-cache, no-transform");
  response.setHeader("Connection", "keep-alive");
  response.setHeader("X-Accel-Buffering", "no");
  response.flushHeaders();

  let closed = false;
  let activeWaitController: AbortController | undefined;
  const onClose = () => {
    closed = true;
    activeWaitController?.abort();
  };
  response.once("close", onClose);

  const isAlive = () => !closed && !response.destroyed && !response.writableEnded && !request.destroyed;

  let cursor = spec.initialCursor;
  const deadline = Date.now() + maxLifetimeMs;
  let lastWriteAt = Date.now();

  const writeRaw = (chunk: string) => {
    if (!isAlive()) return;
    response.write(chunk);
    lastWriteAt = Date.now();
  };
  const writeEvent = (event: TEvent) => {
    if (!isAlive()) return;
    writeSseEvent(response, event);
    lastWriteAt = Date.now();
  };

  try {
    writeRaw("retry: 1000\n\n");
    if (isAlive()) {
      cursor = spec.emitInitial(writeEvent);
    }

    while (isAlive()) {
      const now = Date.now();
      const waitMs = Math.min(
        redrainMs,
        Math.max(1, pingIntervalMs - (now - lastWriteAt)),
        Math.max(1, deadline - now),
      );
      const waitController = new AbortController();
      activeWaitController = waitController;
      try {
        const waiter = spec.wait(waitMs, waitController.signal);
        const events = spec.drain(cursor);
        for (const event of events) {
          if (!isAlive()) break;
          writeEvent(event);
          cursor = event.id ?? cursor;
        }
        if (!isAlive()) break;

        if (spec.checkTerminal(writeEvent)) break;

        if (events.length > 0) {
          if (Date.now() >= deadline) {
            writeRaw("event: reconnect\ndata: {}\n\n");
            break;
          }
          continue;
        }

        const idleNow = Date.now();
        if (idleNow >= deadline) {
          writeRaw("event: reconnect\ndata: {}\n\n");
          break;
        }
        if (idleNow - lastWriteAt >= pingIntervalMs) {
          writeRaw("event: ping\ndata: {}\n\n");
        }
        if (isAlive()) await waiter;
      } finally {
        waitController.abort();
        if (activeWaitController === waitController) activeWaitController = undefined;
      }
    }
  } catch (error) {
    if (!isAlive() || isSseMissingTargetError(error)) return;
    throw error;
  } finally {
    response.removeListener("close", onClose);
    activeWaitController?.abort();
    activeWaitController = undefined;
    if (isAlive()) response.end();
  }
}

async function streamResearchImportTaskEvents(
  request: IncomingMessage,
  response: ServerResponse,
  service: CaptureService,
  sessionId: string,
  taskId: string,
  afterId: number,
  sse?: ApiServerOptions["sse"],
): Promise<void> {
  const snapshot = service.researchImports.getTaskSnapshot(sessionId, taskId);
  await runSseStream({
    request,
    response,
    initialCursor: afterId,
    sse,
    emitInitial: (write) => {
      write(publicImportEvent(snapshot));
      return Math.max(afterId, snapshot.snapshotSeq);
    },
    wait: (timeoutMs, signal) => service.researchImports.waitForTaskEvent(taskId, timeoutMs, signal),
    drain: (cursor) => service.researchImports.getTaskEvents(sessionId, taskId, cursor).map(publicImportEvent),
    checkTerminal: () => ["completed", "failed", "cancelled"].includes(service.researchImports.getTask(sessionId, taskId).status),
  });
}

/** R2 public DTOs omit integrity/idempotency internals while retaining honest lifecycle state. */
function publicAttachment(attachment: import("@clew/capture-contracts").ResearchAttachmentRecord) {
  const { checksum: _checksum, ...visible } = attachment;
  return visible;
}

function publicImportTask(task: import("@clew/capture-contracts").ResearchImportTaskRecord) {
  const { idempotencyKey: _idempotencyKey, ...visible } = task;
  return visible;
}

function publicImportAccepted(accepted: import("@clew/capture-contracts").ResearchImportAccepted) {
  return { attachment: publicAttachment(accepted.attachment), task: publicImportTask(accepted.task) };
}

function publicImportEvent(event: import("@clew/capture-contracts").ResearchImportTaskEvent) {
  return { ...event, attachment: publicAttachment(event.attachment), task: publicImportTask(event.task) };
}

function publicImportView<T extends { attachments?: import("@clew/capture-contracts").ResearchAttachmentRecord[]; importTasks?: import("@clew/capture-contracts").ResearchImportTaskRecord[] }>(view: T) {
  return {
    ...view,
    ...(view.attachments ? { attachments: view.attachments.map(publicAttachment) } : {}),
    ...(view.importTasks ? { importTasks: view.importTasks.map(publicImportTask) } : {}),
  };
}

async function streamResearchTaskEvents(
  request: IncomingMessage,
  response: ServerResponse,
  service: CaptureService,
  taskId: string,
  afterId: number,
  sse?: ApiServerOptions["sse"],
): Promise<void> {
  const snapshot = service.research.getTaskSnapshot(taskId);
  await runSseStream({
    request,
    response,
    initialCursor: afterId,
    sse,
    emitInitial: (write) => {
      write(snapshot);
      return Math.max(afterId, snapshot.snapshotSeq);
    },
    wait: (timeoutMs, signal) => service.research.waitForTaskEvent(taskId, timeoutMs, signal),
    drain: (cursor) => service.research.getTaskEvents(taskId, cursor),
    checkTerminal: (write) => {
      const status = service.research.getTaskStatus(taskId);
      if (status === "completed" || status === "failed" || status === "stopped") return true;
      if (status === "paused") {
        write(service.research.getTaskSnapshot(taskId));
        return true;
      }
      return false;
    },
  });
}

function isExplanationStreamActive(record: { status: string; expanding?: { status: string } }): boolean {
  return record.status === "queued"
    || record.status === "running"
    || record.expanding?.status === "queued"
    || record.expanding?.status === "running";
}

async function streamResearchTermPreviewEvents(
  request: IncomingMessage,
  response: ServerResponse,
  service: CaptureService,
  previewId: string,
  afterId: number,
  sse?: ApiServerOptions["sse"],
): Promise<void> {
  const snapshot = service.termPreviews.getTaskSnapshot(previewId);
  await runSseStream({
    request,
    response,
    initialCursor: afterId,
    sse,
    emitInitial: (write) => {
      write(snapshot);
      return Math.max(afterId, snapshot.snapshotSeq);
    },
    wait: (timeoutMs, signal) => service.research.waitForTaskEvent(previewId, timeoutMs, signal),
    drain: (cursor) => service.termPreviews.getTaskEvents(previewId, cursor),
    checkTerminal: () => !isExplanationStreamActive(service.termPreviews.getPreview(previewId)),
  });
}

async function streamDocumentExplanationEvents(
  request: IncomingMessage,
  response: ServerResponse,
  service: CaptureService,
  explanationId: string,
  afterId: number,
  sse?: ApiServerOptions["sse"],
): Promise<void> {
  const snapshot = service.documents.getExplanationSnapshot(explanationId);
  await runSseStream({
    request,
    response,
    initialCursor: afterId,
    sse,
    emitInitial: (write) => {
      write(snapshot);
      return Math.max(afterId, snapshot.snapshotSeq);
    },
    wait: (timeoutMs, signal) => service.documents.waitForExplanationEvent(explanationId, timeoutMs, signal),
    drain: (cursor) => service.documents.getExplanationEvents(explanationId, cursor),
    checkTerminal: () => !isExplanationStreamActive(service.documents.getExplanation(explanationId)),
  });
}
