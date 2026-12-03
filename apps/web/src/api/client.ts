import { DEFAULT_COMPOSER_PREFERENCES, thinkingIsEnabled, type ForkResearchNodeAccepted, type ResearchNodeDeletionPreview, type SyncForkResult } from "@clew/capture-contracts";
import { websiteHeaders, observeWebsiteResponse } from "../features/auth/website-session";
import type { ModelSelection, ModelCatalogView } from "@clew/capture-contracts";
import type { KnowledgeCloudView, KnowledgeUnit, KnowledgeDetail, KnowledgeSnapshot, NodeMemoryView } from "@clew/capture-contracts";
import type { PersonalizationPreferences, PersonalizationSettings, VisualizationPreferences, WeakMarkerPreferences } from "@clew/capture-contracts";
import type { FeatureGuideId, FeatureGuideState, FeatureGuideUpdateInput } from "@clew/capture-contracts";
import type {
  ChatGptPlanAuthorizationView,
  ChatGptPlanConnectionView,
  ChatGptPlanModelView,
  AiConfigurationView,
  ChatRunRecordDetail,
  ChatRunRecordPage,
  ComposerPreferences,
  CreateChildNodeInput,
  CreateExplicitResearchChildInput,
  DeepResearchAccepted,
  DeepResearchInput,
  ExplicitResearchChildAccepted,
  ModelPurpose,
  MaterialResearchAccepted,
  MaterialResearchInput,
  KnowledgeBaseDocumentContent,
  KnowledgeBaseDocumentRecord,
  KnowledgeBaseRecord,
  MineruRuntimeCommand,
  MineruRuntimeStatusView,
  ModelRoutingView,
  NodeSystemTargetClientPayload,
  NodeGrowthAccepted,
  ProjectInput,
  ProjectRecord,
  ProviderCredentialView,
  ProviderDefinition,
  ProviderModelDiscoveryInput,
  ProviderModelDiscoveryResult,
  ProviderProfile,
  ProviderProfileInput,
  ProviderProfileTestInput,
  ProviderTestResult,
  ExternalServiceCredentialStatus,
  ExternalServiceConnectionTestResult,
  ResearchSessionUpdateInput,
  ResearchBodyVersionView,
  ResearchBranchView,
  ResearchContentView,
  ResearchDocumentExplanationRecord,
  ResearchDocumentMarkerTaskRecord,
  ResearchDocumentReadingProgress,
  ResearchDocumentTranslationMode,
  ResearchDocumentTranslationTaskRecord,
  ResearchDocumentView,
  ResearchImportAccepted,
  ResearchImportTaskRecord,
  ResearchLaterItemInput,
  ResearchLaterItemStatus,
  ResearchLaterItemUpdate,
  ResearchLaterItemView,
  ResearchGraphProjection,
  ResearchGraphObservation,
  ResearchGraphObservationInput,
  ResearchAssociationHintRecord,
  ResearchSearchInput,
  ResearchSearchResponse,
  ResearchTemporaryFusionBundle,
  ResearchTemporaryFusionBatchDeleteResult,
  ResearchTemporaryFusionClearResult,
  ConfirmTemporaryFusionResult,
  ResearchTemporaryFusionConversationView,
  ResearchTemporaryFusionDeleteResult,
  ResearchTemporaryFusionListItem,
  ResearchTemporaryFusionSearchInput,
  ResearchTemporaryFusionSearchResponse,
  ResearchTemporaryFusionTaskRecord,
  ResearchTemporaryFusionTurnAccepted,
  ResearchTemporaryFusionDraftHistory,
  UpdateTemporaryFusionDraftInput,
  UpdateTemporaryFusionDraftResult,
  ResearchFusionProposalRecord,
  ResearchFusionScanResult,
  ResearchNodeView,
  ResearchNodeRecord,
  ResearchSelectionAccepted,
  ResearchSelectionInput,
  ResearchSelectionRecord,
  ResearchSessionNodeTreeItem,
  ResearchSessionRecord,
  ResearchSessionView,
  ResearchTaskRecord,
  ResearchTermPreviewAccepted,
  ResearchTermPreviewGrowthInput,
  ResearchTermPreviewInput,
  ResearchTermPreviewRecord,
  ResearchTurnAccepted,
  RunRecordDetail,
  RunRecordExportFilters,
  RunRecordPage,
  SemanticSearchCommand,
  SemanticSearchStatusView,
  TokenUsageCategory,
  TokenUsageLedgerPage,
  TokenUsageOverviewResponse,
} from "@clew/capture-contracts";
import { ApiRequestError, NetworkError, parseApiErrorBody } from "./errors";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export type ConditionalResearchNodeViewResult =
  | { status: 200; view: ResearchNodeView; etag?: string }
  | { status: 304; etag?: string };

/** T01 只固定统一客户端的数据形状；可调用端点由后续纵向切片逐条加入。 */
export type NodeSystemClientPayload = NodeSystemTargetClientPayload;

export interface RunRecordListParams {
  cursor?: string;
  limit?: number;
  from?: string;
  to?: string;
  operationType?: string;
  outcome?: string;
  status?: string;
}

export interface RunRecordExportDownload {
  blob: Blob;
  fileName: string;
}

export interface ResearchSessionListOptions {
  trash?: boolean;
  status?: "active" | "archived";
}

export type ResearchMessageSubmitOptions = ComposerPreferences & { citations?: import("@clew/capture-contracts").ResearchMessageCitationInput[]; selectionId?: string; contentSnapshotIds?: string[]; contentSnapshotId?: string; knowledgeBaseIds?: string[] };

export interface DocumentSessionPdfOptions {
  /** Comma/dash 1-based source page ranges for a pre-trimmed PDF, e.g. "1,4-5,8-15". */
  sourcePages?: string;
  /** Comma/dash 1-based page ranges for parser-side filtering fallback when client cropping fails. */
  pageRanges?: string;
  /** Total page count of the original PDF before selection. */
  totalPages?: number;
}

export interface ApiClient {
  listResearchSessions(options?: ResearchSessionListOptions | boolean): Promise<ResearchSessionRecord[]>;
  /** 会话管理：改名 / 移动项目 / 归档；title 变更后自动标题永久让位（服务端置 titleEdited）。 */
  updateResearchSession(sessionId: string, update: ResearchSessionUpdateInput): Promise<ResearchSessionRecord>;
  /** 软删除：会话进入回收站，30 天后自动彻底清理。 */
  trashResearchSession(sessionId: string): Promise<ResearchSessionRecord>;
  restoreResearchSession(sessionId: string): Promise<ResearchSessionRecord>;
  /** 彻底删除：级联删除整棵节点树，不可恢复。 */
  permanentDeleteResearchSession(sessionId: string): Promise<void>;
  listProjects(): Promise<ProjectRecord[]>;
  createProject(name: string, idempotencyKey: string): Promise<ProjectRecord>;
  renameProject(projectId: string, name: string): Promise<ProjectRecord>;
  /** 删除项目：其下会话回到未分类，不删除会话。 */
  deleteProject(projectId: string): Promise<void>;
  listChatRunRecords(params?: { cursor?: string; limit?: number }): Promise<ChatRunRecordPage>;
  getChatRunRecord(id: string): Promise<ChatRunRecordDetail>;
  exportChatRunRecords(): Promise<RunRecordExportDownload>;
  getTokenUsageOverview(tzOffsetMinutes?: number): Promise<TokenUsageOverviewResponse>;
  listTokenUsageCalls(params?: {
    cursor?: string;
    limit?: number;
    category?: TokenUsageCategory;
    date?: string;
    tzOffsetMinutes?: number;
  }): Promise<TokenUsageLedgerPage>;
  exportTokenUsageRecords(): Promise<RunRecordExportDownload>;
  createResearchSession(idempotencyKey: string, title?: string, modelSelection?: ModelSelection): Promise<ResearchSessionRecord>;
  createDocumentSession(file: Blob, fileName: string, mimeType: string, translationMode: ResearchDocumentTranslationMode, idempotencyKey: string, pdfOptions?: DocumentSessionPdfOptions): Promise<ResearchDocumentView>;
  getDocumentSession(documentId: string): Promise<ResearchDocumentView>;
  startDocumentTranslation(documentId: string, options?: { idempotencyKey?: string; retranslate?: boolean; continueFromTaskId?: string }): Promise<ResearchDocumentTranslationTaskRecord>;
  retryDocumentTranslation(taskId: string): Promise<ResearchDocumentTranslationTaskRecord>;
  cancelDocumentTranslation(taskId: string): Promise<ResearchDocumentTranslationTaskRecord>;
  retryDocumentMarkers(documentId: string): Promise<ResearchDocumentMarkerTaskRecord>;
  saveDocumentReadingProgress(documentId: string, progress: Omit<ResearchDocumentReadingProgress, "documentId" | "sessionId" | "updatedAt">): Promise<ResearchDocumentReadingProgress>;
  startDocumentExplanation(documentId: string, selectionId: string): Promise<ResearchDocumentExplanationRecord>;
  getDocumentExplanation(id: string): Promise<ResearchDocumentExplanationRecord>;
  retryDocumentExplanation(id: string): Promise<ResearchDocumentExplanationRecord>;
  expandDocumentExplanation(id: string): Promise<ResearchDocumentExplanationRecord>;
  growDocumentExplanation(id: string, idempotencyKey: string): Promise<ResearchNodeRecord>;
  startDirectChat(content: string, idempotencyKey: string, options: ResearchMessageSubmitOptions): Promise<ResearchTurnAccepted>;
  getResearchSessionView(sessionId: string): Promise<ResearchSessionView>;
  submitResearchMessage(sessionId: string, content: string, idempotencyKey: string, options: ResearchMessageSubmitOptions): Promise<ResearchTurnAccepted>;
  getResearchTask(taskId: string): Promise<ResearchTaskRecord>;
  retryResearchTask(taskId: string): Promise<ResearchTaskRecord>;
  /** ADR-0035：暂停生成（保留已写内容与断点）、从断点继续、停止（终态保留已写内容）。 */
  pauseResearchTask(taskId: string): Promise<ResearchTaskRecord>;
  resumeResearchTask(taskId: string): Promise<ResearchTaskRecord>;
  stopResearchTask(taskId: string, generationAttempt: number): Promise<ResearchTaskRecord>;
  /** 重新生成（替换当前正文）。 */
  regenerateResearchTask(taskId: string): Promise<ResearchTaskRecord>;
  /** 上传原始文件字节；mimeType 为浏览器 MIME 或按扩展名回退的稳定 MIME。 */
  createResearchImport(sessionId: string, file: Blob, fileName: string, mimeType: string, idempotencyKey: string): Promise<ResearchImportAccepted>;
  getResearchImportTask(sessionId: string, taskId: string): Promise<ResearchImportTaskRecord>;
  cancelResearchImport(sessionId: string, taskId: string): Promise<ResearchImportTaskRecord>;
  retryResearchImport(sessionId: string, taskId: string): Promise<ResearchImportTaskRecord>;
  deleteResearchAttachment(sessionId: string, attachmentId: string): Promise<void>;
  getResearchContent(sessionId: string, contentSnapshotId: string): Promise<ResearchContentView>;
  createResearchSelection(sessionId: string, input: ResearchSelectionInput, idempotencyKey: string): Promise<ResearchSelectionAccepted>;
  listResearchSelections(sessionId: string): Promise<ResearchSelectionRecord[]>;
  getResearchSelection(sessionId: string, selectionId: string): Promise<ResearchSelectionRecord>;
  /** 节点视图（阶段 H2）：根节点与子节点统一的数据入口。 */
  listMemoryKnowledge(query?: string): Promise<KnowledgeUnit[]>;
  getKnowledgeCloud(retry?: boolean): Promise<KnowledgeCloudView>;
  getMemoryKnowledge(id: string): Promise<KnowledgeDetail>;
  forgetMemoryKnowledge(id: string): Promise<{ forgotten: boolean }>;
  createMemoryConversation(id: string, requestKey: string): Promise<ResearchSessionRecord>;
  getNodeMemory(nodeId: string): Promise<NodeMemoryView>;
  consumeMemoryNotifications(nodeId: string, discard?: boolean, openedAt?: string): Promise<KnowledgeSnapshot[]>;
  getResearchNodeView(nodeId: string): Promise<ResearchNodeView>;
  getResearchNodeViewConditional?(nodeId: string, ifNoneMatch?: string, signal?: AbortSignal): Promise<ConditionalResearchNodeViewResult>;
  previewResearchNodeDeletion(nodeId: string): Promise<ResearchNodeDeletionPreview>;
  deleteResearchNodeSubtree(nodeId: string, confirmedNodeIds: string[]): Promise<ResearchNodeDeletionPreview>;
  updateResearchNodeComposerPreferences(nodeId: string, preferences: ComposerPreferences): Promise<ResearchNodeRecord>;
  /** #35 正文版本视图：版本 + 运行时派生的语义片段（含 excerpt）；#42 起前端定位依据片段使用。 */
  getResearchBodyVersion(bodyVersionId: string): Promise<ResearchBodyVersionView>;
  /** 节点内追问：根节点与子节点统一的提交入口。 */
  submitResearchNodeMessage(nodeId: string, content: string, idempotencyKey: string, options: ResearchMessageSubmitOptions): Promise<ResearchTurnAccepted>;
  /** P5A：显式创建空研究对象；创建本身不触发模型。 */
  createExplicitResearchChild(parentNodeId: string, input: CreateExplicitResearchChildInput, idempotencyKey: string): Promise<ExplicitResearchChildAccepted>;
  /** Stage T1：从任意已完成回答创建同会话正交 Fork 分支节点。 */
  forkResearchNode(nodeId: string, sourceMessageId: string, idempotencyKey: string): Promise<ForkResearchNodeAccepted>;
  /** Stage T1：手动同步 Fork 分支继承的父节点只读前缀快照。 */
  syncResearchNodeFork(nodeId: string): Promise<SyncForkResult>;
  startResearchTermPreview(nodeId: string, input: ResearchTermPreviewInput, idempotencyKey: string): Promise<ResearchTermPreviewAccepted>;
  explainResearchSelection(nodeId: string, selectionId: string, idempotencyKey: string): Promise<ResearchTermPreviewAccepted>;
  getResearchTermPreviewTask(taskId: string): Promise<ResearchTermPreviewRecord>;
  retryResearchTermPreviewTask(taskId: string): Promise<ResearchTermPreviewRecord>;
  expandResearchTermPreviewTask(taskId: string): Promise<ResearchTermPreviewRecord>;
  retryTermDetection(taskId: string, input: import("@clew/capture-contracts").RetryTermDetectionInput): Promise<import("@clew/capture-contracts").TermDetectionResult>;
  growResearchTermPreview(previewId: string, idempotencyKey: string, input?: ResearchTermPreviewGrowthInput): Promise<NodeGrowthAccepted>;
  /** 会话节点树（全屏树导航）：一次性返回扁平条目，客户端按 parentNodeId 建树。 */
  getResearchSessionNodeTree(sessionId: string): Promise<ResearchSessionNodeTreeItem[]>;
  /** 关系图投影：以指定节点为中心，返回邻居节点与类型化边。 */
  getResearchGraph(sessionId: string, focusNodeId?: string, maxDepth?: number): Promise<ResearchGraphProjection>;
  /** #62：跨会话 A 面统一观察；画布、窄屏列表和键盘导航共享同一响应。 */
  getResearchMap(input?: ResearchGraphObservationInput): Promise<ResearchGraphObservation>;
  searchResearch(input: ResearchSearchInput): Promise<ResearchSearchResponse>;
  getPersonalizationSettings(): Promise<PersonalizationSettings>;
  getWeakMarkerSettings(): Promise<WeakMarkerPreferences>;
  updateWeakMarkerSettings(input: WeakMarkerPreferences): Promise<WeakMarkerPreferences>;
  getVisualizationSettings(): Promise<VisualizationPreferences>;
  updateVisualizationSettings(input: VisualizationPreferences): Promise<VisualizationPreferences>;
  updatePersonalizationSettings(input: PersonalizationPreferences): Promise<PersonalizationSettings>;
  completePersonalizationOnboarding(): Promise<PersonalizationSettings>;
  getFeatureGuideState(): Promise<FeatureGuideState>;
  markFeatureGuideSeen(id: FeatureGuideId): Promise<FeatureGuideState>;
  updateFeatureGuideState(input: FeatureGuideUpdateInput): Promise<FeatureGuideState>;
    /** 保存标记：幂等键命中返回首次保存的项目，保存不依赖 AI。 */
  createResearchLaterItem(input: ResearchLaterItemInput, idempotencyKey: string): Promise<ResearchLaterItemView>;
    /** 标记列表：联接选区原文、笔记与来源节点；status 仅为旧接口兼容。 */
  listResearchLaterItems(status?: ResearchLaterItemStatus): Promise<ResearchLaterItemView[]>;
  getResearchLaterItem(itemId: string): Promise<ResearchLaterItemView>;
  updateResearchLaterItem(itemId: string, update: ResearchLaterItemUpdate): Promise<ResearchLaterItemView>;
  /** 标记无回收站：删除成功后不可恢复。 */
  deleteResearchLaterItem(itemId: string): Promise<void>;
  getAiConfiguration(selection?: ModelSelection): Promise<AiConfigurationView>;
  getModelCatalog(refresh?: boolean): Promise<ModelCatalogView>;
  addManualModel(selection: ModelSelection): Promise<ModelCatalogView>;
  getProviderCatalog(): Promise<ProviderDefinition[]>;
  listProviderProfiles(): Promise<ProviderProfile[]>;
  getChatGptPlanConnection(): Promise<ChatGptPlanConnectionView>;
  startChatGptPlanAuthorization(): Promise<ChatGptPlanAuthorizationView>;
  cancelChatGptPlanAuthorization(): Promise<ChatGptPlanConnectionView>;
  disconnectChatGptPlan(): Promise<ChatGptPlanConnectionView>;
  getChatGptPlanModels(): Promise<ChatGptPlanModelView[]>;
  saveProviderProfile(input: ProviderProfileInput): Promise<ProviderProfile>;
  deleteProviderProfile(id: string): Promise<void>;
  /** 读取配置已保存的 API Key，仅供设置页回填暗文显示；未配置时返回 undefined。 */
  getProviderCredential(id: string): Promise<string | undefined>;
  /** 启用/停用供应商连接。 */
  setProviderProfileEnabled(id: string, enabled: boolean): Promise<ProviderProfile>;
  /** 更新该供应商下勾选启用的模型 ID 列表。 */
  setProviderProfileEnabledModels(id: string, enabledModels: string[]): Promise<ProviderProfile>;
  testProviderProfile(id: string): Promise<ProviderTestResult>;
  testProviderProfileConfig(input: ProviderProfileTestInput): Promise<ProviderTestResult>;
  discoverProviderModels(input: ProviderModelDiscoveryInput): Promise<ProviderModelDiscoveryResult>;
  getModelRouting(): Promise<ModelRoutingView>;
  getTavilyCredentialStatus(): Promise<ExternalServiceCredentialStatus>;
  getWebSearchConfiguration(): Promise<import("@clew/capture-contracts").WebSearchConfiguration>;
  saveWebSearchConfiguration(selection: import("@clew/capture-contracts").WebSearchSelection): Promise<import("@clew/capture-contracts").WebSearchConfiguration>;
  getExternalServiceCredentialStatus(service: import("@clew/capture-contracts").ExternalServiceId): Promise<ExternalServiceCredentialStatus>;
  saveExternalServiceCredential(service: import("@clew/capture-contracts").ExternalServiceId, apiKey: string): Promise<ExternalServiceCredentialStatus>;
  testExternalServiceConnection(service: import("@clew/capture-contracts").ExternalServiceId): Promise<ExternalServiceConnectionTestResult>;
  saveTavilyCredential(apiKey: string): Promise<ExternalServiceCredentialStatus>;
  testTavilyConnection(): Promise<ExternalServiceConnectionTestResult>;
  /** profileId 为 null 时清除该任务类型的分配，恢复跟随当前激活配置。 */
  setModelRouting(purpose: ModelPurpose, profileId: string | null, modelId?: string, thinking?: import("@clew/capture-contracts").ThinkingValue): Promise<ModelRoutingView>;
  startLocalSession(): Promise<void>;
}

const JSON_HEADERS = { "Content-Type": "application/json" } as const;

async function parseHttpError(response: Response): Promise<ApiRequestError> {
  let code = response.status >= 500 ? "internal_error" : "request_failed";
  let message = "";
  try {
    const parsed = parseApiErrorBody(await response.json());
    if (parsed) {
      code = parsed.code;
      message = parsed.message;
    }
  } catch {
    // 错误体不是 JSON 时保留按状态码推断的 code
  }
  return new ApiRequestError(response.status, code, message);
}

async function requestJson<T>(fetchImpl: FetchLike, path: string, init?: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await fetchImpl(path, init);
  } catch {
    throw new NetworkError();
  }
  if (!response.ok) {
    throw await parseHttpError(response);
  }
  if (response.status === 204) return undefined as T;
  return (await response.json()) as T;
}

async function requestResearchNodeViewConditional(
  fetchImpl: FetchLike,
  nodeId: string,
  ifNoneMatch?: string,
  signal?: AbortSignal,
): Promise<ConditionalResearchNodeViewResult> {
  const init: RequestInit | undefined = ifNoneMatch || signal
    ? {
      ...(ifNoneMatch ? { headers: { "If-None-Match": ifNoneMatch } } : {}),
      ...(signal ? { signal } : {}),
    }
    : undefined;
  let response: Response;
  try {
    response = await fetchImpl(`/v1/research-nodes/${encodeURIComponent(nodeId)}`, init);
  } catch (error) {
    if (signal?.aborted || (error instanceof Error && error.name === "AbortError")) {
      throw error;
    }
    throw new NetworkError();
  }
  const etag = response.headers?.get?.("etag") ?? undefined;
  if (response.status === 304) {
    return { status: 304, etag };
  }
  if (!response.ok) {
    throw await parseHttpError(response);
  }
  return {
    status: 200,
    view: (await response.json()) as ResearchNodeView,
    etag,
  };
}

async function requestBlob(fetchImpl: FetchLike, path: string): Promise<RunRecordExportDownload> {
  let response: Response;
  try {
    response = await fetchImpl(path);
  } catch {
    throw new NetworkError();
  }
  if (!response.ok) {
    throw await parseHttpError(response);
  }
  return {
    blob: await response.blob(),
    fileName: fileNameFromDisposition(response.headers.get("Content-Disposition")) ?? "clew-run-records.jsonl",
  };
}

function fileNameFromDisposition(value: string | null): string | undefined {
  if (!value) return undefined;
  const encoded = value.match(/filename\*=UTF-8''([^;]+)/i)?.[1];
  if (encoded) {
    try { return decodeURIComponent(encoded); } catch { /* fall through to the quoted filename */ }
  }
  return value.match(/filename="([^"]+)"/i)?.[1] ?? value.match(/filename=([^;]+)/i)?.[1]?.trim();
}

/**
 * 结果型接口（{ ok: true, ... } | { ok: false, error }）：成功与业务失败分别用 200 / 502 返回，
 * 失败原因编码在响应体里，因此两种状态都解析 body，不把 502 当作传输错误。
 */
async function requestResult<T extends { ok: boolean }>(fetchImpl: FetchLike, path: string, init?: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await fetchImpl(path, init);
  } catch {
    throw new NetworkError();
  }
  const body = await response.json().catch(() => undefined) as T | undefined;
  if (body && typeof body.ok === "boolean") return body;
  throw new ApiRequestError(response.status, response.ok ? "invalid_response" : "request_failed", "");
}

/**
 * 只请求当前页面同源 /v1/...；浏览器自动携带 HttpOnly Cookie。
 * 前端永远不读取、不存储 Cookie 或令牌。
 */
export function createApiClient(fetchImpl?: FetchLike): ApiClient {
  const fetchFn: FetchLike =
    fetchImpl ?? (async (input, init) => observeWebsiteResponse(await window.fetch(input, { credentials: "same-origin", ...init, headers: websiteHeaders(init?.headers) })));
  let sessionRequest: Promise<void> | undefined;

  return {
    listResearchSessions(options?: ResearchSessionListOptions | boolean) {
      const normalized = typeof options === "boolean" ? { trash: options } : (options ?? {});
      const query = new URLSearchParams();
      if (normalized.trash) query.set("trash", "true");
      if (normalized.status) query.set("status", normalized.status);
      const path = query.size ? `/v1/research-sessions?${query.toString()}` : "/v1/research-sessions";
      return requestJson<ResearchSessionRecord[]>(fetchFn, path);
    },
    updateResearchSession(sessionId: string, update: ResearchSessionUpdateInput) {
      return requestJson<ResearchSessionRecord>(fetchFn, `/v1/research-sessions/${encodeURIComponent(sessionId)}`, {
        method: "PATCH",
        headers: JSON_HEADERS,
        body: JSON.stringify(update),
      });
    },
    trashResearchSession(sessionId: string) {
      return requestJson<ResearchSessionRecord>(fetchFn, `/v1/research-sessions/${encodeURIComponent(sessionId)}/trash`, {
        method: "PUT",
        headers: JSON_HEADERS,
        body: "{}",
      });
    },
    restoreResearchSession(sessionId: string) {
      return requestJson<ResearchSessionRecord>(fetchFn, `/v1/research-sessions/${encodeURIComponent(sessionId)}/restore`, {
        method: "PUT",
        headers: JSON_HEADERS,
        body: "{}",
      });
    },
    permanentDeleteResearchSession(sessionId: string) {
      return requestJson<void>(fetchFn, `/v1/research-sessions/${encodeURIComponent(sessionId)}`, {
        method: "DELETE",
        headers: JSON_HEADERS,
      });
    },
    listProjects() {
      return requestJson<ProjectRecord[]>(fetchFn, "/v1/projects");
    },
    createProject(name: string, idempotencyKey: string) {
      return requestJson<ProjectRecord>(fetchFn, "/v1/projects", {
        method: "POST",
        headers: { ...JSON_HEADERS, "Idempotency-Key": idempotencyKey },
        body: JSON.stringify({ name }),
      });
    },
    renameProject(projectId: string, name: string) {
      return requestJson<ProjectRecord>(fetchFn, `/v1/projects/${encodeURIComponent(projectId)}`, {
        method: "PATCH",
        headers: JSON_HEADERS,
        body: JSON.stringify({ name }),
      });
    },
    deleteProject(projectId: string) {
      return requestJson<void>(fetchFn, `/v1/projects/${encodeURIComponent(projectId)}`, {
        method: "DELETE",
        headers: JSON_HEADERS,
      });
    },
    listChatRunRecords(params = {}) {
      const query = new URLSearchParams();
      if (params.cursor) query.set("cursor", params.cursor);
      if (params.limit !== undefined) query.set("limit", String(params.limit));
      const path = query.size ? `/v1/chat-run-records?${query.toString()}` : "/v1/chat-run-records";
      return requestJson<ChatRunRecordPage>(fetchFn, path);
    },
    getChatRunRecord(id: string) {
      return requestJson<ChatRunRecordDetail>(fetchFn, `/v1/chat-run-records/${encodeURIComponent(id)}`);
    },
    exportChatRunRecords() {
      return requestBlob(fetchFn, "/v1/chat-run-records/export");
    },
    getTokenUsageOverview(tzOffsetMinutes) {
      const query = new URLSearchParams();
      if (tzOffsetMinutes !== undefined) query.set("tzOffsetMinutes", String(tzOffsetMinutes));
      const path = query.size ? `/v1/token-usage/overview?${query.toString()}` : "/v1/token-usage/overview";
      return requestJson<TokenUsageOverviewResponse>(fetchFn, path);
    },
    listTokenUsageCalls(params = {}) {
      const query = new URLSearchParams();
      if (params.cursor) query.set("cursor", params.cursor);
      if (params.limit !== undefined) query.set("limit", String(params.limit));
      if (params.category) query.set("category", params.category);
      if (params.date) query.set("date", params.date);
      if (params.tzOffsetMinutes !== undefined) query.set("tzOffsetMinutes", String(params.tzOffsetMinutes));
      const path = query.size ? `/v1/token-usage/calls?${query.toString()}` : "/v1/token-usage/calls";
      return requestJson<TokenUsageLedgerPage>(fetchFn, path);
    },
    exportTokenUsageRecords() {
      return requestBlob(fetchFn, "/v1/token-usage/export");
    },
    createResearchSession(idempotencyKey: string, title?: string, modelSelection?: ModelSelection) {
      const body = JSON.stringify({ title, modelSelection });
      return requestJson<ResearchSessionRecord>(fetchFn, "/v1/research-sessions", {
        method: "POST",
        headers: { ...JSON_HEADERS, "Idempotency-Key": idempotencyKey },
        body,
      });
    },
    createDocumentSession(file, fileName, mimeType, translationMode, idempotencyKey, pdfOptions) {
      return requestJson<ResearchDocumentView>(fetchFn, "/v1/document-sessions", {
        method: "POST",
        headers: {
          "Content-Type": mimeType,
          "X-File-Name": encodeURIComponent(fileName),
          "X-Translation-Mode": translationMode,
          "Idempotency-Key": idempotencyKey,
          ...(pdfOptions?.sourcePages ? { "X-PDF-Source-Pages": pdfOptions.sourcePages } : {}),
          ...(pdfOptions?.pageRanges ? { "X-PDF-Page-Ranges": pdfOptions.pageRanges } : {}),
          ...(pdfOptions?.totalPages !== undefined ? { "X-PDF-Total-Pages": String(pdfOptions.totalPages) } : {}),
        },
        body: file,
      });
    },
    getDocumentSession(documentId) {
      return requestJson<ResearchDocumentView>(fetchFn, `/v1/document-sessions/${encodeURIComponent(documentId)}`);
    },
    startDocumentTranslation(documentId, options = {}) {
      return requestJson<ResearchDocumentTranslationTaskRecord>(fetchFn, `/v1/document-sessions/${encodeURIComponent(documentId)}/translation`, { method: "POST", headers: { ...JSON_HEADERS, "Idempotency-Key": options.idempotencyKey ?? crypto.randomUUID() }, body: JSON.stringify({ retranslate: options.retranslate === true, ...(options.continueFromTaskId ? { continueFromTaskId: options.continueFromTaskId } : {}) }) });
    },
    retryDocumentTranslation(taskId) {
      return requestJson<ResearchDocumentTranslationTaskRecord>(fetchFn, `/v1/document-translation-tasks/${encodeURIComponent(taskId)}/retry`, { method: "POST", headers: JSON_HEADERS, body: "{}" });
    },
    cancelDocumentTranslation(taskId) {
      return requestJson<ResearchDocumentTranslationTaskRecord>(fetchFn, `/v1/document-translation-tasks/${encodeURIComponent(taskId)}/cancel`, { method: "POST", headers: JSON_HEADERS, body: "{}" });
    },
    retryDocumentMarkers(documentId) {
      return requestJson<ResearchDocumentMarkerTaskRecord>(fetchFn, `/v1/document-sessions/${encodeURIComponent(documentId)}/markers/retry`, { method: "POST", headers: JSON_HEADERS, body: "{}" });
    },
    saveDocumentReadingProgress(documentId, progress) {
      return requestJson<ResearchDocumentReadingProgress>(fetchFn, `/v1/document-sessions/${encodeURIComponent(documentId)}/progress`, { method: "PUT", headers: JSON_HEADERS, body: JSON.stringify(progress) });
    },
    startDocumentExplanation(documentId, selectionId) {
      return requestJson<ResearchDocumentExplanationRecord>(fetchFn, `/v1/document-sessions/${encodeURIComponent(documentId)}/explanations`, { method: "POST", headers: JSON_HEADERS, body: JSON.stringify({ selectionId }) });
    },
    getDocumentExplanation(id) {
      return requestJson<ResearchDocumentExplanationRecord>(fetchFn, `/v1/document-explanations/${encodeURIComponent(id)}`);
    },
    retryDocumentExplanation(id) {
      return requestJson<ResearchDocumentExplanationRecord>(fetchFn, `/v1/document-explanations/${encodeURIComponent(id)}/retry`, { method: "POST", headers: JSON_HEADERS, body: "{}" });
    },
    expandDocumentExplanation(id) {
      return requestJson<ResearchDocumentExplanationRecord>(fetchFn, `/v1/document-explanations/${encodeURIComponent(id)}/expand`, { method: "POST", headers: JSON_HEADERS, body: "{}" });
    },
    growDocumentExplanation(id, idempotencyKey) {
      return requestJson<ResearchNodeRecord>(fetchFn, `/v1/document-explanations/${encodeURIComponent(id)}/grow`, { method: "POST", headers: { ...JSON_HEADERS, "Idempotency-Key": idempotencyKey }, body: "{}" });
    },
    getResearchSessionView(sessionId: string) {
      return requestJson<ResearchSessionView>(fetchFn, `/v1/research-sessions/${encodeURIComponent(sessionId)}`);
    },
    startDirectChat(content, idempotencyKey, options) {
      const thinkingEnabled = options?.thinking !== undefined
        ? thinkingIsEnabled(options.thinking)
        : options?.thinkingEnabled;
      return requestJson<ResearchTurnAccepted>(fetchFn, "/v1/research-sessions/first-turn", {
        method: "POST", headers: { ...JSON_HEADERS, "Idempotency-Key": idempotencyKey },
        body: JSON.stringify({
          content,
          ...options,
          ...(thinkingEnabled !== undefined ? { thinkingEnabled } : {}),
        }),
      });
    },
    submitResearchMessage(sessionId: string, content: string, idempotencyKey: string, options: ResearchMessageSubmitOptions) {
      const thinkingEnabled = options.thinking !== undefined
        ? thinkingIsEnabled(options.thinking)
        : options.thinkingEnabled;
      return requestJson<ResearchTurnAccepted>(
        fetchFn,
        `/v1/research-sessions/${encodeURIComponent(sessionId)}/messages`,
        {
          method: "POST",
          headers: { ...JSON_HEADERS, "Idempotency-Key": idempotencyKey },
          body: JSON.stringify({ content, webSearchMode: options.webSearchMode ?? DEFAULT_COMPOSER_PREFERENCES.webSearchMode, ...(thinkingEnabled !== undefined ? { thinkingEnabled } : {}), ...(options.thinking ? { thinking: options.thinking } : {}), ...(options.modelSelection ? { modelSelection: options.modelSelection } : {}), ...(options.selectionId ? { selectionId: options.selectionId } : {}), ...(options.citations !== undefined ? { citations: options.citations } : {}), ...(options.contentSnapshotIds?.length ? { contentSnapshotIds: options.contentSnapshotIds } : {}), ...(options.contentSnapshotId ? { contentSnapshotId: options.contentSnapshotId } : {}), ...(options.knowledgeBaseIds?.length ? { knowledgeBaseIds: options.knowledgeBaseIds } : {}) }),
        },
      );
    },
    getResearchTask(taskId: string) {
      return requestJson<ResearchTaskRecord>(fetchFn, `/v1/research-tasks/${encodeURIComponent(taskId)}`);
    },
    createResearchImport(sessionId: string, file: Blob, fileName: string, mimeType: string, idempotencyKey: string) {
      return requestJson<ResearchImportAccepted>(
        fetchFn,
        `/v1/research-sessions/${encodeURIComponent(sessionId)}/imports`,
        {
          method: "POST",
          headers: {
            "Content-Type": mimeType,
            "X-File-Name": encodeURIComponent(fileName),
            "Idempotency-Key": idempotencyKey,
          },
          body: file,
        },
      );
    },
    getResearchImportTask(sessionId: string, taskId: string) {
      return requestJson<ResearchImportTaskRecord>(fetchFn, `/v1/research-sessions/${encodeURIComponent(sessionId)}/imports/${encodeURIComponent(taskId)}`);
    },
    cancelResearchImport(sessionId: string, taskId: string) {
      return requestJson<ResearchImportTaskRecord>(fetchFn, `/v1/research-sessions/${encodeURIComponent(sessionId)}/imports/${encodeURIComponent(taskId)}/cancel`, {
        method: "POST",
        headers: JSON_HEADERS,
        body: "{}",
      });
    },
    retryResearchImport(sessionId: string, taskId: string) {
      return requestJson<ResearchImportTaskRecord>(fetchFn, `/v1/research-sessions/${encodeURIComponent(sessionId)}/imports/${encodeURIComponent(taskId)}/retry`, {
        method: "POST",
        headers: JSON_HEADERS,
        body: "{}",
      });
    },
    deleteResearchAttachment(sessionId: string, attachmentId: string) {
      return requestJson<void>(fetchFn, `/v1/research-sessions/${encodeURIComponent(sessionId)}/attachments/${encodeURIComponent(attachmentId)}`, { method: "DELETE" });
    },
    getResearchContent(sessionId: string, contentSnapshotId: string) {
      return requestJson<ResearchContentView>(
        fetchFn,
        `/v1/research-sessions/${encodeURIComponent(sessionId)}/content/${encodeURIComponent(contentSnapshotId)}`,
      );
    },
    createResearchSelection(sessionId: string, input: ResearchSelectionInput, idempotencyKey: string) {
      return requestJson<ResearchSelectionAccepted>(
        fetchFn,
        `/v1/research-sessions/${encodeURIComponent(sessionId)}/selections`,
        {
          method: "POST",
          headers: { ...JSON_HEADERS, "Idempotency-Key": idempotencyKey },
          body: JSON.stringify(input),
        },
      );
    },
    getResearchSelection(sessionId: string, selectionId: string) {
      return requestJson<ResearchSelectionRecord>(fetchFn, `/v1/research-sessions/${encodeURIComponent(sessionId)}/selections/${encodeURIComponent(selectionId)}`);
    },
    listResearchSelections(sessionId: string) {
      return requestJson<ResearchSelectionRecord[]>(
        fetchFn,
        `/v1/research-sessions/${encodeURIComponent(sessionId)}/selections`,
      );
    },
    listMemoryKnowledge(query = "") { return requestJson<KnowledgeUnit[]>(fetchFn, `/v1/memory/knowledge?query=${encodeURIComponent(query)}`); },
    getKnowledgeCloud(retry = false) { return requestJson<KnowledgeCloudView>(fetchFn, "/v1/memory/cloud", retry ? { method: "POST", body: "{}" } : undefined); },
    getMemoryKnowledge(id) { return requestJson<KnowledgeDetail>(fetchFn, `/v1/memory/knowledge/${encodeURIComponent(id)}`); },
    forgetMemoryKnowledge(id) { return requestJson<{ forgotten: boolean }>(fetchFn, `/v1/memory/knowledge/${encodeURIComponent(id)}`, { method: "DELETE" }); },
    createMemoryConversation(id, requestKey) { return requestJson<ResearchSessionRecord>(fetchFn, `/v1/memory/knowledge/${encodeURIComponent(id)}/conversations`, {
      method: "POST", headers: { ...JSON_HEADERS, "Idempotency-Key": requestKey }, body: "{}",
    }); },
    getNodeMemory(nodeId) { return requestJson<NodeMemoryView>(fetchFn, `/v1/research-nodes/${encodeURIComponent(nodeId)}/memory`); },
    consumeMemoryNotifications(nodeId, discard = false, openedAt) { return requestJson<KnowledgeSnapshot[]>(fetchFn, `/v1/research-nodes/${encodeURIComponent(nodeId)}/memory/notifications`, {
      method: "POST", headers: JSON_HEADERS, body: JSON.stringify({ discard, openedAt }),
    }); },
    getResearchNodeView(nodeId: string) {
      return requestJson<ResearchNodeView>(fetchFn, `/v1/research-nodes/${encodeURIComponent(nodeId)}`);
    },
    getResearchNodeViewConditional(nodeId: string, ifNoneMatch?: string, signal?: AbortSignal) {
      return requestResearchNodeViewConditional(fetchFn, nodeId, ifNoneMatch, signal);
    },
    updateResearchNodeComposerPreferences(nodeId, preferences) {
      return requestJson<ResearchNodeRecord>(fetchFn, `/v1/research-nodes/${encodeURIComponent(nodeId)}/composer-preferences`, {
        method: "PUT",
        headers: JSON_HEADERS,
        body: JSON.stringify(preferences),
      });
    },
    getResearchBodyVersion(bodyVersionId: string) {
      return requestJson<ResearchBodyVersionView>(
        fetchFn,
        `/v1/research-body-versions/${encodeURIComponent(bodyVersionId)}`,
      );
    },
    previewResearchNodeDeletion(nodeId: string) {
      return requestJson<ResearchNodeDeletionPreview>(fetchFn, `/v1/research-nodes/${encodeURIComponent(nodeId)}/deletion-preview`);
    },
    deleteResearchNodeSubtree(nodeId: string, confirmedNodeIds: string[]) {
      return requestJson<ResearchNodeDeletionPreview>(fetchFn, `/v1/research-nodes/${encodeURIComponent(nodeId)}`, {
        method: "DELETE", headers: JSON_HEADERS, body: JSON.stringify({ confirmedNodeIds }),
      });
    },
    submitResearchNodeMessage(nodeId: string, content: string, idempotencyKey: string, options: ResearchMessageSubmitOptions) {
      const thinkingEnabled = options.thinking !== undefined
        ? thinkingIsEnabled(options.thinking)
        : options.thinkingEnabled;
      return requestJson<ResearchTurnAccepted>(
        fetchFn,
        `/v1/research-nodes/${encodeURIComponent(nodeId)}/messages`,
        {
          method: "POST",
          headers: { ...JSON_HEADERS, "Idempotency-Key": idempotencyKey },
          body: JSON.stringify({ content, webSearchMode: options.webSearchMode ?? DEFAULT_COMPOSER_PREFERENCES.webSearchMode, ...(thinkingEnabled !== undefined ? { thinkingEnabled } : {}), ...(options.thinking ? { thinking: options.thinking } : {}), ...(options.modelSelection ? { modelSelection: options.modelSelection } : {}), ...(options.selectionId ? { selectionId: options.selectionId } : {}), ...(options.citations !== undefined ? { citations: options.citations } : {}), ...(options.contentSnapshotIds?.length ? { contentSnapshotIds: options.contentSnapshotIds } : {}), ...(options.contentSnapshotId ? { contentSnapshotId: options.contentSnapshotId } : {}), ...(options.knowledgeBaseIds?.length ? { knowledgeBaseIds: options.knowledgeBaseIds } : {}) }),
        },
      );
    },
    createExplicitResearchChild(parentNodeId: string, input: CreateExplicitResearchChildInput, idempotencyKey: string) {
      return requestJson<ExplicitResearchChildAccepted>(
        fetchFn,
        `/v1/research-nodes/${encodeURIComponent(parentNodeId)}/children`,
        {
          method: "POST",
          headers: { ...JSON_HEADERS, "Idempotency-Key": idempotencyKey },
          body: JSON.stringify(input),
        },
      );
    },
    forkResearchNode(nodeId: string, sourceMessageId: string, idempotencyKey: string) {
      return requestJson<ForkResearchNodeAccepted>(
        fetchFn,
        `/v1/research-nodes/${encodeURIComponent(nodeId)}/fork`,
        {
          method: "POST",
          headers: { ...JSON_HEADERS, "Idempotency-Key": idempotencyKey },
          body: JSON.stringify({ sourceMessageId }),
        },
      );
    },
    syncResearchNodeFork(nodeId: string) {
      return requestJson<SyncForkResult>(
        fetchFn,
        `/v1/research-nodes/${encodeURIComponent(nodeId)}/fork/sync`,
        {
          method: "POST",
          headers: JSON_HEADERS,
          body: "{}",
        },
      );
    },
    startResearchTermPreview(nodeId: string, input: ResearchTermPreviewInput, idempotencyKey: string) {
      return requestJson<ResearchTermPreviewAccepted>(
        fetchFn,
        `/v1/research-nodes/${encodeURIComponent(nodeId)}/term-previews`,
        {
          method: "POST",
          headers: { ...JSON_HEADERS, "Idempotency-Key": idempotencyKey },
          body: JSON.stringify(input),
        },
      );
    },
    explainResearchSelection(nodeId: string, selectionId: string, idempotencyKey: string) {
      return requestJson<ResearchTermPreviewAccepted>(fetchFn, `/v1/research-nodes/${encodeURIComponent(nodeId)}/selection-explanations`, {
        method: "POST", headers: { ...JSON_HEADERS, "Idempotency-Key": idempotencyKey }, body: JSON.stringify({ selectionId }),
      });
    },
    getResearchTermPreviewTask(taskId: string) {
      return requestJson<ResearchTermPreviewRecord>(fetchFn, `/v1/research-term-preview-tasks/${encodeURIComponent(taskId)}`);
    },
    retryTermDetection(taskId, input) {
      return requestJson<import("@clew/capture-contracts").TermDetectionResult>(fetchFn, `/v1/research-term-marker-tasks/${encodeURIComponent(taskId)}/retry`, {
        method: "POST", headers: JSON_HEADERS, body: JSON.stringify(input),
      });
    },
    retryResearchTermPreviewTask(taskId: string) {
      return requestJson<ResearchTermPreviewRecord>(fetchFn, `/v1/research-term-preview-tasks/${encodeURIComponent(taskId)}/retry`, {
        method: "POST",
        headers: JSON_HEADERS,
        body: "{}",
      });
    },
    expandResearchTermPreviewTask(taskId: string) {
      return requestJson<ResearchTermPreviewRecord>(fetchFn, `/v1/research-term-preview-tasks/${encodeURIComponent(taskId)}/expand`, {
        method: "POST",
        headers: JSON_HEADERS,
        body: "{}",
      });
    },
    growResearchTermPreview(previewId: string, idempotencyKey: string, input: ResearchTermPreviewGrowthInput = {}) {
      return requestJson<NodeGrowthAccepted>(fetchFn, `/v1/research-term-previews/${encodeURIComponent(previewId)}/grow`, {
        method: "POST",
        headers: { ...JSON_HEADERS, "Idempotency-Key": idempotencyKey },
        body: JSON.stringify(input),
      });
    },
    getResearchSessionNodeTree(sessionId: string) {
      return requestJson<ResearchSessionNodeTreeItem[]>(
        fetchFn,
        `/v1/research-sessions/${encodeURIComponent(sessionId)}/nodes`,
      );
    },
    getResearchGraph(sessionId: string, focusNodeId?: string, maxDepth?: number) {
      const params = new URLSearchParams();
      if (focusNodeId) params.set("focusNodeId", focusNodeId);
      if (maxDepth !== undefined) params.set("maxDepth", String(maxDepth));
      const query = params.toString() ? `?${params.toString()}` : "";
      return requestJson<ResearchGraphProjection>(
        fetchFn,
        `/v1/research-sessions/${encodeURIComponent(sessionId)}/graph${query}`,
      );
    },
    getResearchMap(input = {}) {
      const params = new URLSearchParams();
      if (input.focusNodeId) params.set("focusNodeId", input.focusNodeId);
      for (const projectId of input.projectIds ?? []) params.append("projectId", projectId);
      if (input.includeUncategorized) params.set("includeUncategorized", "true");
      if (input.lifecycles !== undefined) {
        const lifecycleSet = new Set(input.lifecycles);
        if (
          lifecycleSet.size === 0 || lifecycleSet.size !== input.lifecycles.length
          || [...lifecycleSet].some((lifecycle) => lifecycle !== "active" && lifecycle !== "archived")
        ) {
          throw new Error("lifecycles must be a non-duplicated non-empty active or archived set");
        }
        for (const lifecycle of ["active", "archived"] as const) {
          if (lifecycleSet.has(lifecycle)) params.append("lifecycle", lifecycle);
        }
      }
      if (input.createdFrom) params.set("createdFrom", input.createdFrom);
      if (input.createdBefore) params.set("createdBefore", input.createdBefore);
      if (input.includeAssociationHints) params.set("includeAssociationHints", "true");
      if (input.associationCandidateNodeId) params.set("associationCandidateNodeId", input.associationCandidateNodeId);
      if (input.includeTemporaryFusions) params.set("includeTemporaryFusions", "true");
      if (input.relationshipKinds !== undefined) {
        if (input.relationshipKinds.length === 0) params.append("relationshipKind", "");
        else for (const kind of input.relationshipKinds) params.append("relationshipKind", kind);
      }
      const query = params.toString() ? `?${params.toString()}` : "";
      return requestJson<ResearchGraphObservation>(fetchFn, `/v1/research-map${query}`);
    },
    searchResearch(input: ResearchSearchInput) {
      return requestJson<ResearchSearchResponse>(fetchFn, "/v1/semantic-search/search", {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify(input),
      });
    },
    getPersonalizationSettings() {
      return requestJson<PersonalizationSettings>(fetchFn, "/v1/settings/personalization");
    },
    getWeakMarkerSettings() {
      return requestJson<WeakMarkerPreferences>(fetchFn, "/v1/settings/weak-markers");
    },
    updateWeakMarkerSettings(input) {
      return requestJson<WeakMarkerPreferences>(fetchFn, "/v1/settings/weak-markers", {
        method: "PUT", headers: JSON_HEADERS, body: JSON.stringify(input),
      });
    },
    getVisualizationSettings() {
      return requestJson<VisualizationPreferences>(fetchFn, "/v1/settings/visualization");
    },
    updateVisualizationSettings(input) {
      return requestJson<VisualizationPreferences>(fetchFn, "/v1/settings/visualization", {
        method: "PUT", headers: JSON_HEADERS, body: JSON.stringify(input),
      });
    },
    updatePersonalizationSettings(input) {
      return requestJson<PersonalizationSettings>(fetchFn, "/v1/settings/personalization", {
        method: "PUT", headers: JSON_HEADERS, body: JSON.stringify(input),
      });
    },
    completePersonalizationOnboarding() {
      return requestJson<PersonalizationSettings>(fetchFn, "/v1/settings/personalization/onboarding", { method: "POST" });
    },
    getFeatureGuideState() {
      return requestJson<FeatureGuideState>(fetchFn, "/v1/settings/feature-guides");
    },
    markFeatureGuideSeen(id: FeatureGuideId) {
      return requestJson<FeatureGuideState>(
        fetchFn,
        `/v1/settings/feature-guides/${encodeURIComponent(id)}/seen`,
        { method: "POST" },
      );
    },
    updateFeatureGuideState(input: FeatureGuideUpdateInput) {
      return requestJson<FeatureGuideState>(fetchFn, "/v1/settings/feature-guides", {
        method: "PUT",
        headers: JSON_HEADERS,
        body: JSON.stringify(input),
      });
    },
    createResearchLaterItem(input: ResearchLaterItemInput, idempotencyKey: string) {
      return requestJson<ResearchLaterItemView>(fetchFn, "/v1/research-later-items", {
        method: "POST",
        headers: { ...JSON_HEADERS, "Idempotency-Key": idempotencyKey },
        body: JSON.stringify(input),
      });
    },
    listResearchLaterItems(status?: ResearchLaterItemStatus) {
      const query = status ? `?status=${encodeURIComponent(status)}` : "";
      return requestJson<ResearchLaterItemView[]>(fetchFn, `/v1/research-later-items${query}`);
    },
    getResearchLaterItem(itemId: string) {
      return requestJson<ResearchLaterItemView>(fetchFn, `/v1/research-later-items/${encodeURIComponent(itemId)}`);
    },
    updateResearchLaterItem(itemId: string, update: ResearchLaterItemUpdate) {
      return requestJson<ResearchLaterItemView>(fetchFn, `/v1/research-later-items/${encodeURIComponent(itemId)}`, {
        method: "PUT",
        headers: JSON_HEADERS,
        body: JSON.stringify(update),
      });
    },
    deleteResearchLaterItem(itemId: string) {
      return requestJson<void>(fetchFn, `/v1/research-later-items/${encodeURIComponent(itemId)}`, {
        method: "DELETE",
      });
    },
    retryResearchTask(taskId: string) {
      return requestJson<ResearchTaskRecord>(fetchFn, `/v1/research-tasks/${encodeURIComponent(taskId)}/retry`, {
        method: "POST",
        headers: JSON_HEADERS,
        body: "{}",
      });
    },
    pauseResearchTask(taskId: string) {
      return requestJson<ResearchTaskRecord>(fetchFn, `/v1/research-tasks/${encodeURIComponent(taskId)}/pause`, {
        method: "POST",
        headers: JSON_HEADERS,
        body: "{}",
      });
    },
    resumeResearchTask(taskId: string) {
      return requestJson<ResearchTaskRecord>(fetchFn, `/v1/research-tasks/${encodeURIComponent(taskId)}/resume`, {
        method: "POST",
        headers: JSON_HEADERS,
        body: "{}",
      });
    },
    stopResearchTask(taskId: string, generationAttempt: number) {
      return requestJson<ResearchTaskRecord>(fetchFn, `/v1/research-tasks/${encodeURIComponent(taskId)}/stop`, {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify({ generationAttempt }),
      });
    },
    regenerateResearchTask(taskId: string) {
      return requestJson<ResearchTaskRecord>(fetchFn, `/v1/research-tasks/${encodeURIComponent(taskId)}/regenerate`, {
        method: "POST",
        headers: JSON_HEADERS,
        body: "{}",
      });
    },
    getAiConfiguration(selection) {
      return requestJson<AiConfigurationView>(fetchFn, `/v1/ai-configuration${selection ? `?${new URLSearchParams(selection as unknown as Record<string, string>)}` : ""}`);
    },
    getModelCatalog(refresh = false) {
      return requestJson<ModelCatalogView>(fetchFn, `/v1/model-catalog?refresh=${refresh}`);
    },
    addManualModel(selection) {
      return requestJson<ModelCatalogView>(fetchFn, "/v1/model-catalog/manual", { method: "POST", headers: JSON_HEADERS, body: JSON.stringify(selection) });
    },
    getProviderCatalog() {
      return requestJson<ProviderDefinition[]>(fetchFn, "/v1/provider-catalog");
    },
    listProviderProfiles() {
      return requestJson<ProviderProfile[]>(fetchFn, "/v1/provider-profiles");
    },
    getChatGptPlanConnection() {
      return requestJson(fetchFn, "/v1/chatgpt-plan/connection");
    },
    startChatGptPlanAuthorization() {
      return requestJson(fetchFn, "/v1/chatgpt-plan/authorization", { method: "POST" });
    },
    cancelChatGptPlanAuthorization() {
      return requestJson(fetchFn, "/v1/chatgpt-plan/authorization", { method: "DELETE" });
    },
    disconnectChatGptPlan() {
      return requestJson(fetchFn, "/v1/chatgpt-plan/connection", { method: "DELETE" });
    },
    getChatGptPlanModels() {
      return requestJson(fetchFn, "/v1/chatgpt-plan/models");
    },
    saveProviderProfile(input: ProviderProfileInput) {
      return requestJson<ProviderProfile>(fetchFn, "/v1/provider-profiles", {
        method: "POST",
        headers: { ...JSON_HEADERS },
        body: JSON.stringify(input),
      });
    },
    deleteProviderProfile(id: string) {
      return requestJson<void>(fetchFn, `/v1/provider-profiles/${encodeURIComponent(id)}`, {
        method: "DELETE",
        headers: JSON_HEADERS,
      });
    },
    async getProviderCredential(id: string) {
      const response = await fetchFn(`/v1/provider-profiles/${encodeURIComponent(id)}/credential`);
      if (response.status === 404) return undefined;
      if (!response.ok) throw new ApiRequestError(response.status, "request_failed", "");
      return ((await response.json()) as ProviderCredentialView).apiKey;
    },
    setProviderProfileEnabled(id: string, enabled: boolean) {
      return requestJson<ProviderProfile>(fetchFn, `/v1/provider-profiles/${encodeURIComponent(id)}/enabled`, {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify({ enabled }),
      });
    },
    setProviderProfileEnabledModels(id: string, enabledModels: string[]) {
      return requestJson<ProviderProfile>(fetchFn, `/v1/provider-profiles/${encodeURIComponent(id)}/enabled-models`, {
        method: "PUT",
        headers: JSON_HEADERS,
        body: JSON.stringify({ enabledModels }),
      });
    },
    testProviderProfile(id: string) {
      return requestResult<ProviderTestResult>(fetchFn, `/v1/provider-profiles/${encodeURIComponent(id)}/test`, {
        method: "POST",
        headers: JSON_HEADERS,
        body: "{}",
      });
    },
    testProviderProfileConfig(input: ProviderProfileTestInput) {
      return requestResult<ProviderTestResult>(fetchFn, "/v1/provider-profiles/test", {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify(input),
      });
    },
    discoverProviderModels(input: ProviderModelDiscoveryInput) {
      return requestResult<ProviderModelDiscoveryResult>(fetchFn, "/v1/provider-models/discover", {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify(input),
      });
    },
    getTavilyCredentialStatus() {
      return requestJson<ExternalServiceCredentialStatus>(fetchFn, "/v1/external-services/tavily/credential");
    },
    getWebSearchConfiguration() {
      return requestJson(fetchFn, "/v1/web-search/settings");
    },
    saveWebSearchConfiguration(selection) {
      return requestJson(fetchFn, "/v1/web-search/settings", { method: "PUT", headers: JSON_HEADERS, body: JSON.stringify({ selection }) });
    },
    getExternalServiceCredentialStatus(service) {
      return requestJson(fetchFn, `/v1/external-services/${encodeURIComponent(service)}/credential`);
    },
    saveExternalServiceCredential(service, apiKey) {
      return requestJson(fetchFn, `/v1/external-services/${encodeURIComponent(service)}/credential`, { method: "PUT", headers: JSON_HEADERS, body: JSON.stringify({ apiKey }) });
    },
    testExternalServiceConnection(service) {
      return requestResult(fetchFn, `/v1/external-services/${encodeURIComponent(service)}/test`, { method: "POST", headers: JSON_HEADERS, body: "{}" });
    },
    saveTavilyCredential(apiKey: string) {
      return requestJson<ExternalServiceCredentialStatus>(fetchFn, "/v1/external-services/tavily/credential", {
        method: "PUT", headers: JSON_HEADERS, body: JSON.stringify({ apiKey }),
      });
    },
    testTavilyConnection() {
      return requestResult<ExternalServiceConnectionTestResult>(fetchFn, "/v1/external-services/tavily/test", {
        method: "POST", headers: JSON_HEADERS, body: "{}",
      });
    },
    getModelRouting() {
      return requestJson<ModelRoutingView>(fetchFn, "/v1/model-routing");
    },
    setModelRouting(purpose: ModelPurpose, profileId: string | null, modelId?: string, thinking?: import("@clew/capture-contracts").ThinkingValue) {
      return requestJson<ModelRoutingView>(fetchFn, "/v1/model-routing", {
        method: "PUT",
        headers: JSON_HEADERS,
        body: JSON.stringify({ purpose, profileId, modelId, thinking }),
      });
    },
    startLocalSession() {
      sessionRequest ??= requestJson<void>(fetchFn, "/v1/session", { method: "POST" })
        .finally(() => { sessionRequest = undefined; });
      return sessionRequest;
    },
  };
}
