import {
  DIRECT_CHAT_ACTIVITY_STAGES,
  TOKEN_USAGE_CATEGORIES,
  type AnswerUsageReceipt,
  type AnswerUsageReceiptItem,
  type ChatRunRecordActivity,
  type ChatRunRecordErrorCode,
  type ChatRunRecordSessionState,
  type DirectChatActivityRecord,
  type DirectChatActivityReasonCode,
  type DirectChatActivityStage,
  type DirectChatActivityStatus,
  type ModelCallRecord,
  type ResearchMessageRecord,
  type ResearchTaskRecord,
  type TokenUsageAmountStatus,
  type TokenUsageCallItem,
  type TokenUsageCallStatus,
  type TokenUsageCategory,
  type TokenUsageDailyBucket,
  type TokenUsageExportCallRecord,
  type TokenUsageFundingSource,
  type TokenUsageLedgerPage,
  type TokenUsageNodeRef,
  type TokenUsageOverviewResponse,
  type TokenUsagePeriodSummary,
  type TokenUsageQuotaView,
  type TokenUsageRunMeta,
  type WebSearchExecutionRoute,
} from "@clew/capture-contracts";
import type { ClewStore } from "./store.js";

const DEFAULT_PAGE_SIZE = 30;
const MAX_PAGE_SIZE = 50;
const CURSOR_VERSION = 1;
const DAYS_IN_OVERVIEW = 30;
const DAYS_IN_WEEK = 7;

const VALID_CATEGORIES = new Set<string>(TOKEN_USAGE_CATEGORIES);
const VALID_CALL_STATUSES = new Set<TokenUsageCallStatus>([
  "completed",
  "started",
  "failed",
  "rejected",
  "local_rejected",
  "unknown",
  "budget_stopped",
  "aborted_estimated",
]);
const VALID_FUNDING_SOURCES = new Set<TokenUsageFundingSource>([
  "platform",
  "personal",
  "subscription",
  "local",
  "infrastructure",
]);
const ACTIVITY_STAGES = new Set<DirectChatActivityStage>(DIRECT_CHAT_ACTIVITY_STAGES);
const ACTIVITY_STATUSES = new Set<DirectChatActivityStatus>(["started", "completed", "failed", "stopped"]);
const SEARCH_ROUTES = new Set<WebSearchExecutionRoute>(["disabled", "provider_native", "tavily_context", "external_context"]);
const ERROR_CODES = new Set<ChatRunRecordErrorCode>([
  "model_not_configured", "provider_error", "quota_exhausted", "service_restarted", "model_route_unavailable", "thinking_unavailable",
  "web_search_unavailable", "deep_research_context_unavailable", "knowledge_base_unavailable", "knowledge_base_no_results", "knowledge_base_citation_invalid", "user_intent_unsatisfied", "model_unavailable",
  "route_unavailable", "timeout", "protocol_error", "empty_response", "citation_validation_failed", "stopped",
]);
const ACTIVITY_REASON_CODES = new Set<DirectChatActivityReasonCode>([
  "model_unavailable", "route_unavailable", "provider_error", "timeout", "protocol_error", "empty_response",
  "citation_validation_failed", "stopped",
]);

const SUBSCRIPTION_PROVIDERS = new Set(["openai-chatgpt-plan", "openai-codex-subscription"]);

export class TokenUsageValidationError extends Error {}

export interface WebsitePhysicalUsageRecord {
  physicalRequestId: string;
  userId?: string;
  requestedModel?: string;
  returnedModel?: string;
  createdAt?: string;
  completedAt?: string;
  firstByteAt?: string;
  firstContentAt?: string;
  workflowRunId?: string;
  workflowStepId?: string;
  purpose?: string;
  promptVersion?: string;
  retryCount?: number;
  status?: string;
  reasonCode?: string;
  reasonDetail?: string;
  httpStatus?: number;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    inputCacheHitTokens?: number;
    inputCacheWriteTokens?: number;
  };
  usageFinal?: boolean;
  testRunId?: string;
  connectionId?: string;
  providerId?: string;
  authorizationChannel?: string;
  fundingSource?: string;
  recordKind?: string;
  amountBasis?: string;
  userSettlementAmount?: { original?: string; currency?: string; cny?: string; microCny?: number };
  userChargedCny?: number;
  reservedCny?: number;
}

export interface TokenUsageExternalSource {
  mode: "website";
  listPhysicalRequests(): WebsitePhysicalUsageRecord[];
  listPhysicalRequestsByRefs?(refs: { workflowRunIds: readonly string[]; physicalRequestIds: readonly string[] }): WebsitePhysicalUsageRecord[];
  getQuota(): TokenUsageQuotaView;
}

export interface TokenUsageOverviewInput {
  tzOffsetMinutes?: number;
  now?: Date;
}

export interface TokenUsageCallListInput {
  limit?: number;
  cursor?: string;
  category?: string;
  date?: string;
  tzOffsetMinutes?: number;
}

interface Cursor {
  v: typeof CURSOR_VERSION;
  createdAt: string;
  id: string;
}

type ResolvedKind =
  | "research_task"
  | "term_marker"
  | "term_preview"
  | "document_translation"
  | "document_marker"
  | "document_explanation"
  | "memory"
  | "node"
  | "session";

interface Attribution {
  kind?: ResolvedKind;
  nodeId?: string;
  sessionId?: string;
  documentId?: string;
  messageId?: string;
  taskId?: string;
  runMeta?: TokenUsageRunMeta;
  isBackground?: boolean;
}

interface ProjectedCall {
  item: TokenUsageCallItem;
  workflowRunId?: string;
  messageId?: string;
  taskId?: string;
  isBackground: boolean;
}

/**
 * Projects per-call Token & billing usage for both website and local runtimes
 * without exposing message prose, prompts, search queries, URLs, or credentials.
 */
export class TokenUsageService {
  private externalSource?: TokenUsageExternalSource;

  constructor(private readonly store: ClewStore) {}

  setExternalSource(source?: TokenUsageExternalSource): void {
    this.externalSource = source;
  }

  overview(input: TokenUsageOverviewInput = {}): TokenUsageOverviewResponse {
    const tzOffsetMinutes = parseTzOffset(input.tzOffsetMinutes);
    const now = input.now ?? new Date();
    const todayKey = localDateKey(now.toISOString(), tzOffsetMinutes) ?? now.toISOString().slice(0, 10);
    const dateKeys = rollingDateKeys(todayKey, DAYS_IN_OVERVIEW);
    const weekSet = new Set(dateKeys.slice(-DAYS_IN_WEEK));
    const monthSet = new Set(dateKeys);

    const bucketMap = new Map<string, TokenUsageDailyBucket>();
    for (const date of dateKeys) bucketMap.set(date, emptyDailyBucket(date));

    const today = emptyPeriodSummary();
    const last7Days = emptyPeriodSummary();
    const last30Days = emptyPeriodSummary();

    for (const projected of this.collectCalls()) {
      const item = projected.item;
      const key = localDateKey(item.createdAt, tzOffsetMinutes);
      if (!key || !monthSet.has(key)) continue;

      addToPeriodSummary(last30Days, item);
      if (weekSet.has(key)) addToPeriodSummary(last7Days, item);
      if (key === todayKey) addToPeriodSummary(today, item);

      const bucket = bucketMap.get(key);
      if (bucket) {
        bucket.totalTokens += item.totalTokens;
        bucket.callCount += 1;
        bucket.byCategory[item.category] += item.totalTokens;
        bucket.byCategoryCalls[item.category] += 1;
        if (item.amountStatus === "settled" && item.amountCny !== undefined) {
          bucket.settledCny = roundCny(bucket.settledCny + item.amountCny);
          bucket.byCategoryCny[item.category] = roundCny(bucket.byCategoryCny[item.category] + item.amountCny);
        } else if (item.amountStatus === "estimated" && item.amountUsd !== undefined) {
          bucket.estimatedUsd = roundUsd(bucket.estimatedUsd + item.amountUsd);
          const byCategoryUsd = bucket.byCategoryUsd ?? (bucket.byCategoryUsd = emptyCategoryRecord());
          byCategoryUsd[item.category] = roundUsd(byCategoryUsd[item.category] + item.amountUsd);
        }
      }
    }

    const mode = this.externalSource ? "website" : "local";
    return {
      mode,
      generatedAt: now.toISOString(),
      today,
      last7Days,
      last30Days,
      ...(this.externalSource ? { quota: this.externalSource.getQuota() } : {}),
      daily: dateKeys.map((key) => bucketMap.get(key)!),
    };
  }

  listCalls(input: TokenUsageCallListInput = {}): TokenUsageLedgerPage {
    const limit = parseLimit(input.limit);
    const tzOffsetMinutes = parseTzOffset(input.tzOffsetMinutes);
    const category = input.category !== undefined && input.category !== "" ? parseCategory(input.category) : undefined;
    const date = input.date !== undefined && input.date !== "" ? parseDateKey(input.date) : undefined;
    const cursor = input.cursor ? decodeCursor(input.cursor) : undefined;

    const filtered = this.collectCalls()
      .map((projected) => projected.item)
      .filter((item) => {
        if (category && item.category !== category) return false;
        if (date && localDateKey(item.createdAt, tzOffsetMinutes) !== date) return false;
        return true;
      });

    const totalCount = filtered.length;
    const afterCursor = cursor
      ? filtered.filter((item) => item.createdAt < cursor.createdAt || (item.createdAt === cursor.createdAt && item.id < cursor.id))
      : filtered;

    const pageItems = afterCursor.slice(0, limit);
    const hasMore = afterCursor.length > limit && pageItems.length > 0;
    const last = pageItems.at(-1);

    return {
      items: pageItems,
      totalCount,
      ...(hasMore && last ? { nextCursor: encodeCursor({ v: CURSOR_VERSION, createdAt: last.createdAt, id: last.id }) } : {}),
    };
  }

  exportCalls(): TokenUsageExportCallRecord[] {
    return this.collectCalls().map(({ item }) => {
      const { node, ...rest } = item;
      return {
        ...rest,
        ...(node?.sessionState ? { sessionState: node.sessionState } : {}),
      };
    });
  }

  receiptsForNode(
    nodeId: string,
    messages: readonly ResearchMessageRecord[],
    tasks: readonly ResearchTaskRecord[],
  ): Record<string, AnswerUsageReceipt> {
    const assistantIds = new Set<string>();
    const taskIdToMessageId = new Map<string, string>();
    const previewIdToMessageId = new Map<string, string>();

    for (const message of messages) {
      if (message.role !== "assistant" || message.isInheritedPrefix) continue;
      assistantIds.add(message.id);
      if (message.termPreviewId) previewIdToMessageId.set(message.termPreviewId, message.id);
    }
    if (assistantIds.size === 0) return {};

    for (const task of tasks) {
      if (assistantIds.has(task.outputMessageId)) {
        taskIdToMessageId.set(task.id, task.outputMessageId);
      }
    }

    const markerTaskIdToMessageId = new Map<string, string>();
    for (const markerTask of this.store.listResearchTermMarkerTasksByMessageIds([...assistantIds])) {
      if (assistantIds.has(markerTask.messageId)) {
        markerTaskIdToMessageId.set(markerTask.id, markerTask.messageId);
      }
    }

    const memoryTaskIdToMessageId = new Map<string, string>();
    for (const memoryTaskId of this.store.listMemoryTaskIdsByNode(nodeId)) {
      const memTask = this.store.memory?.task(memoryTaskId);
      if (memTask && assistantIds.has(memTask.source.assistantMessageId)) {
        memoryTaskIdToMessageId.set(memTask.id, memTask.source.assistantMessageId);
      }
    }

    const workflowRunIds = new Set<string>([
      ...taskIdToMessageId.keys(),
      ...assistantIds,
      ...previewIdToMessageId.keys(),
      ...markerTaskIdToMessageId.keys(),
      ...memoryTaskIdToMessageId.keys(),
    ]);

    const modelCalls = this.store.listModelCallsByWorkflowRunIds([...workflowRunIds]);
    const byPhysicalId = indexModelCallsByPhysicalId(modelCalls);
    const physicalRequestIds = [...byPhysicalId.keys()];

    const resolveNodeAttribution = (workflowRunId: string | undefined): Attribution => {
      if (!workflowRunId) return {};
      if (taskIdToMessageId.has(workflowRunId)) {
        return { kind: "research_task", nodeId, messageId: taskIdToMessageId.get(workflowRunId), taskId: workflowRunId };
      }
      if (markerTaskIdToMessageId.has(workflowRunId)) {
        return { kind: "term_marker", nodeId, messageId: markerTaskIdToMessageId.get(workflowRunId), isBackground: true };
      }
      if (previewIdToMessageId.has(workflowRunId)) {
        return { kind: "term_preview", nodeId, messageId: previewIdToMessageId.get(workflowRunId), isBackground: false };
      }
      if (memoryTaskIdToMessageId.has(workflowRunId)) {
        return { kind: "memory", nodeId, messageId: memoryTaskIdToMessageId.get(workflowRunId), isBackground: true };
      }
      if (assistantIds.has(workflowRunId)) {
        return { nodeId, messageId: workflowRunId };
      }
      return {};
    };

    const physicalRows = this.externalSource
      ? (this.externalSource.listPhysicalRequestsByRefs
          ? this.externalSource.listPhysicalRequestsByRefs({
              workflowRunIds: [...workflowRunIds],
              physicalRequestIds,
            })
          : this.externalSource.listPhysicalRequests())
      : [];

    const projected: ProjectedCall[] = [];
    const coveredPhysicalIds = new Set<string>();
    const physicalIdSet = new Set(physicalRequestIds);

    for (const row of physicalRows) {
      if (!row.physicalRequestId) continue;
      coveredPhysicalIds.add(row.physicalRequestId);
      if (row.testRunId) continue;

      const linked = byPhysicalId.get(row.physicalRequestId);
      const workflowRunId = safeId(row.workflowRunId) ?? safeId(linked?.workflowRunId);
      if ((!workflowRunId || !workflowRunIds.has(workflowRunId)) && !physicalIdSet.has(row.physicalRequestId)) {
        continue;
      }
      const attribution = resolveNodeAttribution(workflowRunId);
      const item = projectPhysicalRecord(row, linked, workflowRunId, attribution);
      if (item) projected.push(item);
    }

    for (const call of modelCalls) {
      if (this.externalSource && call.physicalRequestIds?.some((pid) => coveredPhysicalIds.has(pid))) {
        continue;
      }
      const workflowRunId = safeId(call.workflowRunId);
      const attribution = resolveNodeAttribution(workflowRunId);
      const item = projectLocalModelCall(call, workflowRunId, attribution);
      if (item) projected.push(item);
    }

    sortProjectedCalls(projected);

    const grouped = new Map<string, { taskId?: string; entries: Array<{ item: AnswerUsageReceiptItem; createdAt: string }> }>();

    for (const call of projected) {
      const { item } = call;
      let targetMessageId: string | undefined;
      if (call.messageId && assistantIds.has(call.messageId)) {
        targetMessageId = call.messageId;
      } else if (call.taskId && taskIdToMessageId.has(call.taskId)) {
        targetMessageId = taskIdToMessageId.get(call.taskId);
      } else if (call.workflowRunId && taskIdToMessageId.has(call.workflowRunId)) {
        targetMessageId = taskIdToMessageId.get(call.workflowRunId);
      } else if (call.workflowRunId && previewIdToMessageId.has(call.workflowRunId)) {
        targetMessageId = previewIdToMessageId.get(call.workflowRunId);
      } else if (call.workflowRunId && assistantIds.has(call.workflowRunId)) {
        targetMessageId = call.workflowRunId;
      }

      if (!targetMessageId) continue;

      let bucket = grouped.get(targetMessageId);
      if (!bucket) {
        bucket = {
          taskId: call.taskId ?? (call.workflowRunId && taskIdToMessageId.has(call.workflowRunId) ? call.workflowRunId : undefined),
          entries: [],
        };
        grouped.set(targetMessageId, bucket);
      }

      bucket.entries.push({
        createdAt: item.createdAt,
        item: {
          id: item.id,
          category: item.category,
          purpose: item.purpose,
          isBackground: call.isBackground,
          model: item.model,
          inputTokens: item.inputTokens,
          cacheHitTokens: item.cacheHitTokens,
          ...(item.cacheWriteTokens !== undefined ? { cacheWriteTokens: item.cacheWriteTokens } : {}),
          outputTokens: item.outputTokens,
          amountStatus: item.amountStatus,
          ...(item.amountCny !== undefined ? { amountCny: item.amountCny } : {}),
          ...(item.amountUsd !== undefined ? { amountUsd: item.amountUsd } : {}),
          status: item.status,
        },
      });
    }

    const receipts: Record<string, AnswerUsageReceipt> = {};
    for (const [messageId, bucket] of grouped.entries()) {
      if (bucket.entries.length === 0) continue;
      // Put primary generation calls before background calls, chronologically within each group.
      const sorted = [...bucket.entries]
        .sort((a, b) => {
          if (a.item.isBackground !== b.item.isBackground) return a.item.isBackground ? 1 : -1;
          return a.createdAt.localeCompare(b.createdAt);
        })
        .map((entry) => entry.item);

      let inputTokens = 0;
      let cacheHitTokens = 0;
      let cacheWriteTokens = 0;
      let outputTokens = 0;
      let totalTokens = 0;
      let primaryCallCount = 0;
      let backgroundCallCount = 0;
      let settledCny = 0;
      let settledCount = 0;
      let estimatedUsd = 0;
      let estimatedCount = 0;
      let subscriptionCount = 0;
      let unknownCount = 0;

      for (const call of sorted) {
        inputTokens += call.inputTokens;
        cacheHitTokens += call.cacheHitTokens;
        cacheWriteTokens += call.cacheWriteTokens ?? 0;
        outputTokens += call.outputTokens;
        totalTokens += call.inputTokens + call.outputTokens;
        if (call.isBackground) backgroundCallCount += 1;
        else primaryCallCount += 1;

        if (call.amountStatus === "settled") {
          settledCount += 1;
          settledCny += call.amountCny ?? 0;
        } else if (call.amountStatus === "estimated") {
          estimatedCount += 1;
          estimatedUsd += call.amountUsd ?? 0;
        } else if (call.amountStatus === "subscription") {
          subscriptionCount += 1;
        } else {
          unknownCount += 1;
        }
      }

      let amountStatus: TokenUsageAmountStatus = "unknown";
      let amountCny: number | undefined;
      let amountUsd: number | undefined;

      if (settledCount > 0) {
        amountStatus = "settled";
        amountCny = roundCny(settledCny);
      } else if (estimatedCount > 0) {
        amountStatus = "estimated";
        amountUsd = roundUsd(estimatedUsd);
      } else if (subscriptionCount > 0 && unknownCount === 0) {
        amountStatus = "subscription";
      }

      receipts[messageId] = {
        messageId,
        ...(bucket.taskId ? { taskId: bucket.taskId } : {}),
        inputTokens,
        cacheHitTokens,
        ...(cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
        outputTokens,
        totalTokens,
        amountStatus,
        ...(amountCny !== undefined ? { amountCny } : {}),
        ...(amountUsd !== undefined ? { amountUsd } : {}),
        ...(unknownCount > 0 ? { hasUnknownAmount: true } : {}),
        ...(subscriptionCount > 0 ? { hasSubscriptionCalls: true } : {}),
        primaryCallCount,
        backgroundCallCount,
        calls: sorted,
      };
    }
    return receipts;
  }

  private collectCalls(): ProjectedCall[] {
    const modelCalls = this.store.listModelCalls();
    const byPhysicalId = indexModelCallsByPhysicalId(modelCalls);

    const attributionCache = new Map<string, Attribution>();
    const nodeCache = new Map<string, TokenUsageNodeRef>();
    const docBySessionCache = new Map<string, string | undefined>();
    const resolveAttributionCached = (workflowRunId: string | undefined) => {
      if (!workflowRunId) return {};
      let cached = attributionCache.get(workflowRunId);
      if (!cached) {
        cached = this.resolveAttribution(workflowRunId);
        attributionCache.set(workflowRunId, cached);
      }
      return cached;
    };
    const buildNodeRefCached = (nodeId: string, sessionId: string, documentIdOverride?: string): TokenUsageNodeRef | undefined => {
      const cacheKey = `${nodeId}\u0000${sessionId}\u0000${documentIdOverride ?? ""}`;
      const existing = nodeCache.get(cacheKey);
      if (existing) return existing;
      const built = this.buildNodeRef(nodeId, sessionId, documentIdOverride, docBySessionCache);
      if (built) nodeCache.set(cacheKey, built);
      return built;
    };

    const projected: ProjectedCall[] = [];
    const coveredPhysicalIds = new Set<string>();

    if (this.externalSource) {
      for (const row of this.externalSource.listPhysicalRequests()) {
        if (!row.physicalRequestId) continue;
        coveredPhysicalIds.add(row.physicalRequestId);
        if (row.testRunId) continue;
        if (row.recordKind === "http") continue;

        const linked = byPhysicalId.get(row.physicalRequestId);
        const workflowRunId = safeId(row.workflowRunId) ?? safeId(linked?.workflowRunId);
        const attribution = resolveAttributionCached(workflowRunId);
        const node = attribution.nodeId && attribution.sessionId
          ? buildNodeRefCached(attribution.nodeId, attribution.sessionId, attribution.documentId)
          : undefined;
        const call = projectPhysicalRecord(row, linked, workflowRunId, attribution, node);
        if (call) projected.push(call);
      }
    }

    for (const call of modelCalls) {
      if (this.externalSource && call.physicalRequestIds?.some((pid) => coveredPhysicalIds.has(pid))) {
        continue;
      }
      const workflowRunId = safeId(call.workflowRunId);
      const attribution = resolveAttributionCached(workflowRunId);
      const node = attribution.nodeId && attribution.sessionId
        ? buildNodeRefCached(attribution.nodeId, attribution.sessionId, attribution.documentId)
        : undefined;
      const item = projectLocalModelCall(call, workflowRunId, attribution, node);
      if (item) projected.push(item);
    }

    sortProjectedCalls(projected);
    return projected;
  }

  private resolveAttribution(workflowRunId: string): Attribution {
    const task = this.store.getResearchTask(workflowRunId);
    if (task) {
      const activity = this.taskActivity(task);
      const latest = activity.at(-1);
      const completion = task.completionMetadata;
      const route = safeRoute(completion?.webSearchRoute)
        ?? (task.executionIntent?.webSearch.mode === "on_demand" ? latest?.route ?? "disabled" : safeRoute(task.executionIntent?.webSearch.route))
        ?? ((task.webSearchMode ?? task.executionIntent?.webSearch.mode) === "required" ? "provider_native" : "disabled");
      const startedAt = validDate(task.startedAt);
      const completedAt = validDate(task.completedAt);
      const durationMs = duration(startedAt ?? validDate(task.createdAt), completedAt) ?? latest?.elapsedMs;
      const errorCode = safeErrorCode(task.error?.code) ?? latest?.reasonCode;

      return {
        kind: "research_task",
        nodeId: task.nodeId ?? task.sessionId,
        sessionId: task.sessionId,
        messageId: task.outputMessageId,
        taskId: task.id,
        runMeta: {
          ...(durationMs !== undefined ? { durationMs } : {}),
          generationAttempt: positiveInteger(task.generationAttempt, 1),
          webSearchRoute: route,
          ...(safeIdentifier(completion?.searchEngine) ? { searchEngine: safeIdentifier(completion?.searchEngine) } : {}),
          usedFallback: completion?.usedFallback ?? latest?.usedFallback ?? false,
          searchCallCount: latest?.searchCallCount ?? 0,
          sourceCount: latest?.sourceCount ?? 0,
          ...(latest ? { latestStage: latest.stage } : {}),
          ...(errorCode ? { errorCode } : {}),
          ...(activity.length ? { activity } : {}),
        },
      };
    }

    const markerTask = this.store.getResearchTermMarkerTask(workflowRunId);
    if (markerTask) {
      return {
        kind: "term_marker",
        nodeId: markerTask.nodeId,
        sessionId: markerTask.sessionId,
        messageId: markerTask.messageId,
        isBackground: true,
      };
    }

    const preview = this.store.getResearchTermPreview(workflowRunId);
    if (preview) {
      const targetNodeId = preview.conceptNodeId ?? preview.nodeId;
      const childAssistant = preview.conceptNodeId
        ? this.store.listResearchMessageBodiesByNode(preview.conceptNodeId)
          .find((candidate) => candidate.role === "assistant" && candidate.termPreviewId === preview.id)
        : undefined;
      return {
        kind: "term_preview",
        nodeId: targetNodeId,
        sessionId: preview.sessionId,
        ...(childAssistant ? { messageId: childAssistant.id } : {}),
        isBackground: false,
      };
    }

    const transTask = this.store.getResearchDocumentTranslationTask(workflowRunId);
    if (transTask) {
      const doc = this.store.getResearchDocument(transTask.documentId);
      if (doc) {
        return {
          kind: "document_translation",
          nodeId: doc.sessionId,
          sessionId: doc.sessionId,
          documentId: doc.id,
          isBackground: false,
        };
      }
    }

    const docMarkerTask = this.store.getResearchDocumentMarkerTaskById(workflowRunId);
    if (docMarkerTask) {
      const doc = this.store.getResearchDocument(docMarkerTask.documentId);
      if (doc) {
        return {
          kind: "document_marker",
          nodeId: doc.sessionId,
          sessionId: doc.sessionId,
          documentId: doc.id,
          isBackground: true,
        };
      }
    }

    const docExplanation = this.store.getResearchDocumentExplanation(workflowRunId);
    if (docExplanation) {
      const grownNodeId = docExplanation.conceptNodeId;
      return {
        kind: "document_explanation",
        nodeId: grownNodeId ?? docExplanation.nodeId,
        sessionId: docExplanation.sessionId,
        ...(!grownNodeId ? { documentId: docExplanation.documentId } : {}),
        isBackground: false,
      };
    }

    const memTask = this.store.memory?.task(workflowRunId);
    if (memTask) {
      return {
        kind: "memory",
        nodeId: memTask.source.nodeId,
        sessionId: memTask.source.sessionId,
        messageId: memTask.source.assistantMessageId,
        isBackground: true,
      };
    }

    const node = this.store.getResearchNode(workflowRunId);
    if (node) {
      return {
        kind: "node",
        nodeId: node.id,
        sessionId: node.sessionId,
        isBackground: true,
      };
    }

    const session = this.store.getResearchSession(workflowRunId);
    if (session) {
      return {
        kind: "session",
        nodeId: session.id,
        sessionId: session.id,
        isBackground: true,
      };
    }

    return {};
  }

  private taskActivity(task: ResearchTaskRecord): ChatRunRecordActivity[] {
    const attempt = positiveInteger(task.generationAttempt, 1);
    return this.store.listResearchTaskEventsByTypes(task.id, ["activity"]).flatMap((event) => {
      if (event.type !== "activity" || event.activity.generationAttempt !== attempt) return [];
      const view = activityView(event.activity);
      return view ? [view] : [];
    });
  }

  private buildNodeRef(
    nodeId: string,
    sessionId: string,
    documentIdOverride: string | undefined,
    docBySessionCache: Map<string, string | undefined>,
  ): TokenUsageNodeRef | undefined {
    const session = this.store.getResearchSession(sessionId);
    const node = this.store.getResearchNode(nodeId);
    const sessionState: ChatRunRecordSessionState = !session
      ? "deleted"
      : session.trashedAt
        ? "trashed"
        : session.status;

    let documentId = documentIdOverride;
    if (!documentId && nodeId === sessionId) {
      if (!docBySessionCache.has(sessionId)) {
        docBySessionCache.set(sessionId, this.store.getResearchDocumentBySession(sessionId)?.id);
      }
      documentId = docBySessionCache.get(sessionId);
    }

    const rawTitle = node?.displayName?.trim()
      || node?.termConcept?.name?.trim()
      || session?.title?.trim()
      || (sessionState === "deleted" ? "已删除节点" : "未命名节点");

    return {
      nodeId,
      sessionId,
      ...(documentId ? { documentId } : {}),
      title: rawTitle.slice(0, 80),
      sessionState,
      navigable: Boolean(node && session && !session.trashedAt),
    };
  }
}

function emptyPeriodSummary(): TokenUsagePeriodSummary {
  return {
    inputTokens: 0,
    cacheHitTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    callCount: 0,
    settledCny: 0,
    settledCallCount: 0,
    estimatedUsd: 0,
    estimatedCallCount: 0,
    subscriptionCallCount: 0,
    unknownAmountCallCount: 0,
  };
}

function emptyCategoryRecord(): Record<TokenUsageCategory, number> {
  return { chat: 0, explanation: 0, weak_marker: 0, translation: 0, knowledge: 0, other: 0 };
}

function emptyDailyBucket(date: string): TokenUsageDailyBucket {
  return {
    date,
    totalTokens: 0,
    settledCny: 0,
    estimatedUsd: 0,
    callCount: 0,
    byCategory: emptyCategoryRecord(),
    byCategoryCny: emptyCategoryRecord(),
    byCategoryUsd: emptyCategoryRecord(),
    byCategoryCalls: emptyCategoryRecord(),
  };
}

function addToPeriodSummary(summary: TokenUsagePeriodSummary, item: TokenUsageCallItem): void {
  summary.inputTokens += item.inputTokens;
  summary.cacheHitTokens += item.cacheHitTokens;
  summary.outputTokens += item.outputTokens;
  summary.totalTokens += item.totalTokens;
  summary.callCount += 1;
  if (item.amountStatus === "settled") {
    summary.settledCallCount += 1;
    summary.settledCny = roundCny(summary.settledCny + (item.amountCny ?? 0));
  } else if (item.amountStatus === "estimated") {
    summary.estimatedCallCount += 1;
    summary.estimatedUsd = roundUsd(summary.estimatedUsd + (item.amountUsd ?? 0));
  } else if (item.amountStatus === "subscription") {
    summary.subscriptionCallCount += 1;
  } else {
    summary.unknownAmountCallCount += 1;
  }
}

function normalizePurpose(
  purpose: string | undefined,
  promptVersion: string | undefined,
  workflowRunId: string | undefined,
): string {
  const safe = safeIdentifier(purpose) ?? "unknown";
  if (safe === "direct_chat" && promptVersion === "web-search-query-v2") {
    return "web_search_query";
  }
  if (safe === "direct_chat" && promptVersion?.startsWith("term-preview-")) {
    return "term_preview";
  }
  if (safe === "unknown" && !workflowRunId) return "unknown";
  return safe;
}

function classifyCategory(
  purpose: string,
  promptVersion: string | undefined,
  resolvedKind: ResolvedKind | undefined,
): TokenUsageCategory {
  if (
    resolvedKind === "term_preview"
    || resolvedKind === "document_explanation"
    || purpose === "term_preview"
    || purpose === "document_explanation"
    || purpose === "selection_explanation"
    || promptVersion?.startsWith("term-preview-")
  ) {
    return "explanation";
  }
  if (
    resolvedKind === "term_marker"
    || resolvedKind === "document_marker"
    || purpose === "term_marker_extraction"
    || purpose === "term_entity_verification"
  ) {
    return "weak_marker";
  }
  if (resolvedKind === "document_translation" || purpose === "document_translation") {
    return "translation";
  }
  if (
    resolvedKind === "memory"
    || purpose === "learning_memory"
    || purpose === "learning_memory_selection"
    || purpose === "knowledge_cloud_grouping"
  ) {
    return "knowledge";
  }
  if (
    purpose === "direct_chat"
    || purpose === "research_chat"
    || purpose === "research_body"
    || purpose === "research_grounding"
    || purpose === "research_body_outline"
    || purpose === "research_body_section"
    || purpose === "research_slice_annotation"
    || purpose === "material_research_final"
    || purpose === "material_research_planning"
    || purpose === "answer_planning"
    || purpose === "citation_attribution"
    || purpose === "session_titling"
    || purpose === "node_naming"
    || purpose === "deepseek-search"
    || purpose === "deepseek-fetch"
    || purpose === "external_search"
    || purpose === "web_search_query"
    || purpose === "occupation_context_selection"
    || purpose.startsWith("node_context_")
  ) {
    return "chat";
  }
  return "other";
}

function computeIsBackground(
  purpose: string,
  category: TokenUsageCategory,
  attribution: Attribution,
): boolean {
  if (attribution.isBackground !== undefined) return attribution.isBackground;
  if (category === "weak_marker" || category === "knowledge") return true;
  if (
    purpose === "direct_chat"
    || purpose === "research_chat"
    || purpose === "research_body"
    || purpose === "material_research_final"
    || purpose === "term_preview"
    || purpose === "document_explanation"
    || purpose === "document_translation"
  ) {
    return false;
  }
  return true;
}

function indexModelCallsByPhysicalId(modelCalls: readonly ModelCallRecord[]): Map<string, ModelCallRecord> {
  const byPhysicalId = new Map<string, ModelCallRecord>();
  for (const call of modelCalls) {
    for (const pid of call.physicalRequestIds ?? []) {
      if (!byPhysicalId.has(pid)) byPhysicalId.set(pid, call);
    }
  }
  return byPhysicalId;
}

function projectPhysicalRecord(
  row: WebsitePhysicalUsageRecord,
  linked: ModelCallRecord | undefined,
  workflowRunId: string | undefined,
  attribution: Attribution,
  node?: TokenUsageNodeRef,
): ProjectedCall | undefined {
  const id = safeId(row.physicalRequestId);
  const createdAt = validDate(row.createdAt) ?? validDate(linked?.createdAt);
  if (!id || !createdAt) return undefined;

  const rawPurpose = row.purpose ?? linked?.purpose;
  const promptVersion = row.promptVersion ?? linked?.promptVersion;
  const purpose = normalizePurpose(rawPurpose, promptVersion, workflowRunId);
  const category = classifyCategory(purpose, promptVersion, attribution.kind);
  const isBackground = computeIsBackground(purpose, category, attribution);

  const model =
    safeIdentifier(row.returnedModel)
    ?? safeIdentifier(row.requestedModel)
    ?? safeIdentifier(linked?.model)
    ?? "unknown";
  const provider = safeIdentifier(row.providerId) ?? safeIdentifier(linked?.provider);
  const status = normalizeCallStatus(row.status);

  const borrowLinkedTokens = row.usage?.inputTokens === undefined && row.status === "completed";
  const inputTokens = nonNegInt(row.usage?.inputTokens ?? (borrowLinkedTokens ? linked?.inputTokens : 0) ?? 0);
  const cacheHitTokens = nonNegInt(row.usage?.inputCacheHitTokens ?? (borrowLinkedTokens ? linked?.cacheHitTokens : 0) ?? 0);
  const cacheWriteTokens = optionalPosInt(row.usage?.inputCacheWriteTokens);
  const outputTokens = nonNegInt(row.usage?.outputTokens ?? (borrowLinkedTokens ? linked?.outputTokens : 0) ?? 0);
  const totalTokens = inputTokens + outputTokens;

  const fundingSource = normalizeFundingSource(row.fundingSource, provider, "personal");
  let amountStatus: TokenUsageAmountStatus = "unknown";
  let amountCny: number | undefined;
  if (
    fundingSource === "subscription"
    || row.amountBasis === "subscription"
    || (provider && SUBSCRIPTION_PROVIDERS.has(provider))
  ) {
    amountStatus = "subscription";
  } else if (
    fundingSource === "platform"
    && typeof row.userChargedCny === "number"
    && Number.isFinite(row.userChargedCny)
  ) {
    amountStatus = "settled";
    amountCny = roundCny(row.userChargedCny);
  } else if (row.userSettlementAmount && typeof row.userSettlementAmount.microCny === "number" && Number.isFinite(row.userSettlementAmount.microCny)) {
    amountStatus = "settled";
    amountCny = roundCny(row.userSettlementAmount.microCny / 1_000_000);
  } else if ((status === "rejected" || status === "local_rejected") && row.amountBasis !== "unknown_price") {
    amountStatus = "settled";
    amountCny = 0;
  }

  const completedAt = validDate(row.completedAt) ?? validDate(linked?.completedAt);
  const durationMs = attribution.runMeta?.durationMs
    ?? duration(createdAt, completedAt)
    ?? nonNegOptionalInt(linked?.latencyMs);

  const runMeta = buildSafeRunMeta(attribution.runMeta, {
    durationMs,
    httpStatus: optionalPosInt(row.httpStatus),
    retryCount: nonNegOptionalInt(row.retryCount ?? linked?.retryCount),
  });

  return {
    workflowRunId,
    messageId: attribution.messageId,
    taskId: attribution.taskId,
    isBackground,
    item: {
      id,
      createdAt,
      ...(completedAt ? { completedAt } : {}),
      category,
      purpose,
      model,
      ...(provider ? { provider } : {}),
      status,
      fundingSource,
      inputTokens,
      cacheHitTokens,
      ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
      outputTokens,
      totalTokens,
      amountStatus,
      ...(amountCny !== undefined ? { amountCny } : {}),
      ...(typeof row.userChargedCny === "number" && Number.isFinite(row.userChargedCny)
        ? { chargedCny: roundCny(row.userChargedCny) }
        : {}),
      ...(typeof row.reservedCny === "number" && Number.isFinite(row.reservedCny) && row.reservedCny > 0
        ? { reservedCny: roundCny(row.reservedCny) }
        : {}),
      ...(node ? { node } : {}),
      ...(runMeta ? { runMeta } : {}),
    },
  };
}

function projectLocalModelCall(
  call: ModelCallRecord,
  workflowRunId: string | undefined,
  attribution: Attribution,
  node?: TokenUsageNodeRef,
): ProjectedCall | undefined {
  const createdAt = validDate(call.createdAt);
  if (!createdAt) return undefined;

  const purpose = normalizePurpose(call.purpose, call.promptVersion, workflowRunId);
  const category = classifyCategory(purpose, call.promptVersion, attribution.kind);
  const isBackground = computeIsBackground(purpose, category, attribution);

  const provider = safeIdentifier(call.provider);
  const model = safeIdentifier(call.model) ?? "unknown";
  const status: TokenUsageCallStatus = call.status === "failed" ? "failed" : "completed";
  const isSubscription = Boolean(provider && SUBSCRIPTION_PROVIDERS.has(provider));
  const fundingSource: TokenUsageFundingSource = isSubscription ? "subscription" : "local";

  let amountStatus: TokenUsageAmountStatus = "unknown";
  let amountUsd: number | undefined;
  if (isSubscription) {
    amountStatus = "subscription";
  } else if (call.costStatus === "estimated" && Number.isFinite(call.estimatedCostUsd) && call.estimatedCostUsd >= 0) {
    amountStatus = "estimated";
    amountUsd = roundUsd(call.estimatedCostUsd);
  }

  const inputTokens = nonNegInt(call.inputTokens);
  const cacheHitTokens = nonNegInt(call.cacheHitTokens);
  const cacheWriteTokens = optionalPosInt(call.cacheWriteTokens);
  const outputTokens = nonNegInt(call.outputTokens);
  const totalTokens = inputTokens + outputTokens;
  const completedAt = validDate(call.completedAt);

  const runMeta = buildSafeRunMeta(attribution.runMeta, {
    durationMs: attribution.runMeta?.durationMs ?? nonNegOptionalInt(call.latencyMs) ?? duration(createdAt, completedAt),
    retryCount: nonNegOptionalInt(call.retryCount),
  });

  return {
    workflowRunId,
    messageId: attribution.messageId,
    taskId: attribution.taskId,
    isBackground,
    item: {
      id: call.id,
      createdAt,
      ...(completedAt ? { completedAt } : {}),
      category,
      purpose,
      model,
      ...(provider ? { provider } : {}),
      status,
      fundingSource,
      inputTokens,
      cacheHitTokens,
      ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
      outputTokens,
      totalTokens,
      amountStatus,
      ...(amountUsd !== undefined ? { amountUsd } : {}),
      ...(node ? { node } : {}),
      ...(runMeta ? { runMeta } : {}),
    },
  };
}

function sortProjectedCalls(projected: ProjectedCall[]): void {
  projected.sort((a, b) => {
    if (a.item.createdAt !== b.item.createdAt) {
      return a.item.createdAt > b.item.createdAt ? -1 : 1;
    }
    return a.item.id > b.item.id ? -1 : a.item.id < b.item.id ? 1 : 0;
  });
}

function buildSafeRunMeta(
  base: TokenUsageRunMeta | undefined,
  extra: { durationMs?: number; httpStatus?: number; retryCount?: number },
): TokenUsageRunMeta | undefined {
  const merged: TokenUsageRunMeta = {
    ...(base ?? {}),
    ...(extra.durationMs !== undefined && base?.durationMs === undefined ? { durationMs: extra.durationMs } : {}),
    ...(extra.httpStatus !== undefined ? { httpStatus: extra.httpStatus } : {}),
    ...(extra.retryCount !== undefined && extra.retryCount > 0 ? { retryCount: extra.retryCount } : {}),
  };
  return Object.keys(merged).length > 0 ? merged : undefined;
}

function localDateKey(iso: string, tzOffsetMinutes: number): string | undefined {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return undefined;
  const shifted = new Date(ms - tzOffsetMinutes * 60_000);
  return shifted.toISOString().slice(0, 10);
}

function rollingDateKeys(endDateKey: string, count: number): string[] {
  const endMs = Date.parse(`${endDateKey}T00:00:00.000Z`);
  if (Number.isNaN(endMs)) return [];
  const keys: string[] = [];
  for (let i = count - 1; i >= 0; i -= 1) {
    keys.push(new Date(endMs - i * 86_400_000).toISOString().slice(0, 10));
  }
  return keys;
}

function parseTzOffset(value: number | undefined): number {
  if (value === undefined) return 0;
  if (!Number.isInteger(value) || value < -840 || value > 840) {
    throw new TokenUsageValidationError("tzOffsetMinutes must be an integer between -840 and 840");
  }
  return value;
}

function parseLimit(value: number | undefined): number {
  if (value === undefined) return DEFAULT_PAGE_SIZE;
  if (!Number.isInteger(value) || value < 1 || value > MAX_PAGE_SIZE) {
    throw new TokenUsageValidationError("limit must be between 1 and 50");
  }
  return value;
}

function parseCategory(value: string): TokenUsageCategory {
  if (!VALID_CATEGORIES.has(value)) {
    throw new TokenUsageValidationError("category is invalid");
  }
  return value as TokenUsageCategory;
}

function parseDateKey(value: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(`${value}T00:00:00.000Z`))) {
    throw new TokenUsageValidationError("date must be YYYY-MM-DD");
  }
  return value;
}

function encodeCursor(value: Cursor): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

function decodeCursor(value: string): Cursor {
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as Partial<Cursor>;
    if (parsed.v !== CURSOR_VERSION || typeof parsed.id !== "string" || !validDate(parsed.createdAt)) {
      throw new Error();
    }
    return { v: CURSOR_VERSION, id: parsed.id, createdAt: parsed.createdAt! };
  } catch {
    throw new TokenUsageValidationError("cursor is invalid");
  }
}

function activityView(value: DirectChatActivityRecord): ChatRunRecordActivity | undefined {
  if (!ACTIVITY_STAGES.has(value.stage) || !ACTIVITY_STATUSES.has(value.status)) return undefined;
  const route = safeRoute(value.route);
  if (!route) return undefined;
  const reasonCode = value.reasonCode && ACTIVITY_REASON_CODES.has(value.reasonCode) ? value.reasonCode : undefined;
  return {
    stage: value.stage,
    status: value.status,
    elapsedMs: nonNegInt(value.elapsedMs),
    route,
    usedFallback: value.usedFallback === true,
    searchCallCount: nonNegInt(value.callCount),
    sourceCount: nonNegInt(value.sourceCount),
    ...(reasonCode ? { reasonCode } : {}),
  };
}

function normalizeCallStatus(value: string | undefined): TokenUsageCallStatus {
  return value && VALID_CALL_STATUSES.has(value as TokenUsageCallStatus)
    ? (value as TokenUsageCallStatus)
    : "unknown";
}

function normalizeFundingSource(
  value: string | undefined,
  provider: string | undefined,
  fallback: TokenUsageFundingSource,
): TokenUsageFundingSource {
  if (provider && SUBSCRIPTION_PROVIDERS.has(provider)) return "subscription";
  if (value && VALID_FUNDING_SOURCES.has(value as TokenUsageFundingSource)) {
    return value as TokenUsageFundingSource;
  }
  return fallback;
}

function validDate(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? undefined : new Date(ms).toISOString();
}

function duration(start: string | undefined, end: string | undefined): number | undefined {
  if (!start || !end) return undefined;
  return Math.max(0, Date.parse(end) - Date.parse(start));
}

function nonNegInt(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
}

function nonNegOptionalInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : undefined;
}

function optionalPosInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.trunc(value) : undefined;
}

function positiveInteger(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

function safeErrorCode(value: string | undefined): ChatRunRecordErrorCode | undefined {
  return value && ERROR_CODES.has(value as ChatRunRecordErrorCode) ? (value as ChatRunRecordErrorCode) : undefined;
}

function safeRoute(value: unknown): WebSearchExecutionRoute | undefined {
  return SEARCH_ROUTES.has(value as WebSearchExecutionRoute) ? (value as WebSearchExecutionRoute) : undefined;
}

function safeId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim();
  return normalized && normalized.length <= 160 && !/\s/.test(normalized) ? normalized : undefined;
}

/** Provider/model/purpose identifiers only; rejects URLs, whitespace, and arbitrary prose. */
function safeIdentifier(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim();
  if (!normalized || normalized.length > 160 || normalized.includes("://")) return undefined;
  return /^[A-Za-z0-9._:@/-]+$/.test(normalized) ? normalized : undefined;
}

function roundCny(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function roundUsd(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}
