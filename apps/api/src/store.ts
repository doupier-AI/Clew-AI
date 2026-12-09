import { MemoryRepository, MEMORY_SCHEMA } from "./memory-store.js";
import { DIRECT_CHAT_ACTIVITY_STAGES, KNOWLEDGE_ORIGIN_TASK_VERSION, researchTermPreviewMarkerKey } from "@clew/capture-contracts";
import { projectDirectChatActivityContext } from "./direct-chat-activity.js";
import { mkdir } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { DEFAULT_COMPOSER_PREFERENCES, RESEARCH_TITLE_MAX_CHARACTERS, hashBodyContent, normalizeComposerPreferences, researchBodyVersionId, resolveResearchNodeKind, resolveResearchStableLocation, validateResearchStableLocation, type AnswerPlan, type ComposerPreferences, type ConversationContext, type DeepResearchAccepted, type ForkResearchNodeAccepted, type MaterialResearchActivity, type MaterialResearchRunRecord, type MessageProcessStep, type ModelPurpose, type ModelPurposeRoute, type NativeWebSearchCall, type NativeWebSearchResult, type NodeGrowthAccepted, type ResearchBranchRecord, type ResearchContextAssemblySnapshot, type ResearchEdgeRecord, type ResearchExecutionEventRecord, type ResearchExecutionIntent, type ResearchFusionProposalRecord, type ResearchFusionProposalStatus, type ResearchNodeForkOrigin, type ResearchNodeRecord, type ResearchBodyPlan, type ResearchBodyVersionRecord, type ResearchSemanticFragmentRecord, type ResearchSidecarInvalidReason, type ResearchSidecarRecord, type ResearchSidecarRecordQuery, type ResearchSliceRecord, type ModelCallRecord, type ProviderProfile, type ResearchAttachmentRecord, type ResearchContentSnapshotRecord, type ResearchGroundingResult, type ResearchGroundingRunRecord, type ResearchGroundingSourceRecord, type ResearchCitationRecord, type ResearchImportAccepted, type ResearchImportError, type ResearchImportTaskEvent, type ResearchImportTaskRecord, type ResearchLaterItemRecord, type ResearchLaterItemStatus, type ResearchMessageBodyRecord, type ResearchMessageRecord, type ResearchSelectionAccepted, type ResearchSelectionRecord, type ResearchSessionRecord, type ResearchTaskError, type ResearchTaskEvent, type ResearchTaskRecord, type ResearchTermPreviewAccepted, type ResearchTermPreviewEvent, type ResearchTermPreviewError, type ResearchTermPreviewRecord, type ResearchTurnAccepted, type ResearchWebSearchAudit, type ProjectRecord, type SyncForkResult, type WebSearchExecutionRoute, type WebSearchResult, researchEdgeId, toResearchMessageBody } from "@clew/capture-contracts";
import { contextExplanationCodes, deriveMessageBlocks, normalizeBodyContent, observeContextAssembly, researchContentIsMarkdown } from "@clew/capture-contracts";
import type { DirectChatActivityRecord, KnowledgeBaseAnswerResult, NativeWebSearchCitation, NativeWebSearchSource, ResearchCitationCandidate } from "@clew/capture-contracts";
import type { ResearchDocumentExplanationRecord, ResearchDocumentMarkerTaskRecord, ResearchDocumentReadingProgress, ResearchDocumentRecord, ResearchDocumentTranslationTaskRecord } from "@clew/capture-contracts";
import { markdownStableVisibleText, projectMarkdownDocument, projectMarkdownSourceRange } from "@clew/markdown-projection";
import {
  compareAssociationHintsByValue,
  type ConfirmTemporaryFusionResult,
  isResearchPermanentEdge,
  nextProjectColorRole,
  validateTemporaryFusionBundle,
  type ResearchAssociationHintRecord,
  type ResearchCandidateSourceConnectionRecord,
  type ResearchConfirmedFusionSnapshotRecord,
  type ResearchFusionDraftVersionRecord,
  type ResearchFusionDraftRevalidationTaskRecord,
  type ResearchFusionEvidenceStatus,
  type ResearchPermanentEdgeRecord,
  type ResearchSourceHealth,
  type ResearchTemporaryFusionBundle,
  type ResearchTemporaryFusionMessageRecord,
  type ResearchTemporaryFusionNodeRecord,
  type ResearchTemporaryFusionTaskRecord,
  type ResearchTemporaryFusionTurnAccepted,
  type ResearchTermMarkerTaskRecord,
  type ResearchTermEntityRecord,
  type ResearchTermEntityEntry,
  type TermMarker,
} from "@clew/capture-contracts";
import { validateTermMarkers } from "./term-detection.js";
import { selectTermEntityMentions } from "./term-marker-position.js";
import { findTermMarkerChild, resolveSelectionTermMarker, resolveTermPreviewSource } from "./term-preview-source.js";
import { listResearchConcepts } from "./term-concepts.js";
import { assertGenerationAttempt, ResearchConflictError, ResearchNotFoundError, ResearchValidationError } from "./research.js";
import type { ResearchNodeDeletionPreview } from "@clew/capture-contracts";
import type { ExplicitResearchChildAccepted } from "@clew/capture-contracts";

/**
 * 预览任务在失败、停止或异常中断时，将内存中尚未结束的 running 步骤按 kind 窄化收口为终态，
 * 避免落盘悬挂 running 状态或向 reasoning 写入非法 "failed" 状态。
 */
export function finalizePreviewProcessSteps(
  steps: readonly MessageProcessStep[] | undefined,
  terminalStatus: "failed" | "stopped",
  now: string,
): MessageProcessStep[] | undefined {
  if (!steps?.length) return undefined;
  return steps.map((step): MessageProcessStep => {
    if (step.kind === "tool_call" && step.status === "running") {
      return { ...step, status: terminalStatus, completedAt: step.completedAt ?? now };
    }
    if (step.kind === "stage" && step.status === "running") {
      return { ...step, status: terminalStatus, completedAt: step.completedAt ?? now };
    }
    if (step.kind === "reasoning" && step.status === "running") {
      return { ...step, status: "stopped", completedAt: step.completedAt ?? now };
    }
    return step;
  });
}

export interface ExplicitChildSubmission {
  request: string;
  firstTurn?: Pick<ResearchTurnAccepted, "inputMessage" | "outputMessage" | "task">;
  explanation?: Pick<ResearchTurnAccepted, "inputMessage" | "outputMessage" | "task">;
}

export type ObservabilityRecordSource = "research" | "import" | "fusion";

function withComposerPreferences(node: ResearchNodeRecord): ResearchNodeRecord {
  return {
    ...node,
    nodeKind: resolveResearchNodeKind(node),
    composerPreferences: normalizeComposerPreferences(node.composerPreferences),
  };
}

const DIRECT_CHAT_ACTIVITY_STAGE_SET = new Set<string>(DIRECT_CHAT_ACTIVITY_STAGES);
const DIRECT_CHAT_ACTIVITY_STATUSES = new Set(["started", "completed", "failed", "stopped"]);
const DIRECT_CHAT_ACTIVITY_ROUTES = new Set(["disabled", "provider_native", "tavily_context", "external_context"]);
const DIRECT_CHAT_ACTIVITY_REASONS = new Set(["model_unavailable", "route_unavailable", "provider_error", "timeout", "protocol_error", "empty_response", "citation_validation_failed", "stopped"]);
const MATERIAL_RESEARCH_ACTIVITY_STAGES = new Set(["preparing_materials", "retrieving_materials", "searching_web", "generating_report", "validating_citations"]);
const MATERIAL_RESEARCH_ACTIVITY_STATUSES = new Set(["started", "completed", "failed", "stopped"]);
const MATERIAL_RESEARCH_ACTIVITY_REASONS = new Set(["model_unavailable", "material_unavailable", "no_retrieval_results", "web_search_failed", "provider_error", "citation_validation_failed", "service_restarted", "stopped"]);

/** Validate and reconstruct the exact at-rest shape; callers cannot smuggle extra fields. */
function normalizeDirectChatActivity(task: ResearchTaskRecord, value: unknown): DirectChatActivityRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Direct chat activity must be an object");
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.stage !== "string" || !DIRECT_CHAT_ACTIVITY_STAGE_SET.has(candidate.stage)) throw new Error("Invalid direct chat activity stage");
  if (typeof candidate.status !== "string" || !DIRECT_CHAT_ACTIVITY_STATUSES.has(candidate.status)) throw new Error("Invalid direct chat activity status");
  if (typeof candidate.route !== "string" || !DIRECT_CHAT_ACTIVITY_ROUTES.has(candidate.route)) throw new Error("Invalid direct chat activity route");
  if (candidate.generationAttempt !== (task.generationAttempt ?? 1)) throw new Error("Direct chat activity generation attempt does not match the task");
  if (typeof candidate.usedFallback !== "boolean") throw new Error("Invalid direct chat activity fallback state");
  const safeCount = (field: string): number => {
    const number = candidate[field];
    if (typeof number !== "number" || !Number.isSafeInteger(number) || number < 0) throw new Error(`Invalid direct chat activity ${field}`);
    return number;
  };
  const reasonCode = candidate.reasonCode;
  if (reasonCode !== undefined && (typeof reasonCode !== "string" || !DIRECT_CHAT_ACTIVITY_REASONS.has(reasonCode))) {
    throw new Error("Invalid direct chat activity reason code");
  }
  if ((candidate.status === "failed" || candidate.status === "stopped") && reasonCode === undefined) {
    throw new Error("Direct chat activity terminal failure requires a reason code");
  }
  if ((candidate.status === "started" || candidate.status === "completed") && reasonCode !== undefined) {
    throw new Error("Successful direct chat activity cannot contain a reason code");
  }
  const frozenRoute = task.executionIntent?.webSearch.route
    ?? ((task.webSearchMode ?? task.executionIntent?.webSearch.mode) === "off" ? "disabled" : "provider_native");
  const fallbackAllowed = candidate.usedFallback === true && (candidate.route === "tavily_context" || candidate.route === "external_context")
    && task.executionIntent?.webSearch.fallbackRoute === candidate.route;
  const optionalOffline = task.executionIntent?.webSearch.mode === "on_demand" && candidate.route === "disabled" && !candidate.usedFallback;
  if (!optionalOffline && !fallbackAllowed && (candidate.usedFallback || candidate.route !== frozenRoute)) throw new Error("Direct chat activity route does not match the frozen task");
  const context = projectDirectChatActivityContext(candidate.stage, candidate.context);
  return {
    stage: candidate.stage as DirectChatActivityRecord["stage"],
    status: candidate.status as DirectChatActivityRecord["status"],
    generationAttempt: candidate.generationAttempt as number,
    route: candidate.route as DirectChatActivityRecord["route"],
    usedFallback: candidate.usedFallback,
    callCount: safeCount("callCount"),
    sourceCount: safeCount("sourceCount"),
    elapsedMs: safeCount("elapsedMs"),
    ...(reasonCode ? { reasonCode: reasonCode as NonNullable<DirectChatActivityRecord["reasonCode"]> } : {}),
    ...(context ? { context } : {}),
  };
}

/** Material-research activity is a strict public projection; discard every unlisted field. */
function normalizeMaterialResearchActivity(task: ResearchTaskRecord, value: unknown): MaterialResearchActivity {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Material research activity must be an object");
  const candidate = value as Record<string, unknown>;
  const intent = task.executionIntent?.materialResearch;
  if (task.executionIntent?.taskMode !== "material_research" || !intent) throw new Error("Material research activity requires a material research task");
  if (typeof candidate.stage !== "string" || !MATERIAL_RESEARCH_ACTIVITY_STAGES.has(candidate.stage)) throw new Error("Invalid material research activity stage");
  if (typeof candidate.status !== "string" || !MATERIAL_RESEARCH_ACTIVITY_STATUSES.has(candidate.status)) throw new Error("Invalid material research activity status");
  if (candidate.generationAttempt !== (task.generationAttempt ?? 1)) throw new Error("Material research activity attempt mismatch");
  const safeCount = (field: string): number => {
    const number = candidate[field];
    if (typeof number !== "number" || !Number.isSafeInteger(number) || number < 0) throw new Error(`Invalid material research activity ${field}`);
    return number;
  };
  const materialCount = safeCount("materialCount");
  const adoptedFragmentCount = safeCount("adoptedFragmentCount");
  const elapsedMs = safeCount("elapsedMs");
  if (materialCount !== intent.snapshots.length) throw new Error("Material research activity material count does not match the frozen task");
  if (adoptedFragmentCount > intent.retrievalBudget.maxAdoptedChunks && intent.snapshots.reduce((sum, snapshot) => sum + snapshot.characterCount, 0) > intent.retrievalBudget.fullTextThreshold) {
    throw new Error("Material research activity adopted fragment count exceeds the frozen budget");
  }
  if (candidate.webSearchRoute !== intent.webSearchRoute) throw new Error("Material research activity web route does not match the frozen task");
  const reasonCode = candidate.reasonCode;
  if (reasonCode !== undefined && (typeof reasonCode !== "string" || !MATERIAL_RESEARCH_ACTIVITY_REASONS.has(reasonCode))) throw new Error("Invalid material research activity reason code");
  if ((candidate.status === "failed" || candidate.status === "stopped") && reasonCode === undefined) throw new Error("Material research activity terminal failure requires a reason code");
  if ((candidate.status === "started" || candidate.status === "completed") && reasonCode !== undefined) throw new Error("Successful material research activity cannot contain a reason code");
  return {
    stage: candidate.stage as MaterialResearchActivity["stage"],
    status: candidate.status as MaterialResearchActivity["status"],
    generationAttempt: candidate.generationAttempt as number,
    elapsedMs,
    materialCount,
    adoptedFragmentCount,
    webSearchRoute: candidate.webSearchRoute as MaterialResearchActivity["webSearchRoute"],
    ...(reasonCode ? { reasonCode: reasonCode as MaterialResearchActivity["reasonCode"] } : {}),
  };
}

export interface ObservabilityRecordRow {
  source: ObservabilityRecordSource;
  operationType: string;
  id: string;
  status: string;
  createdAt: string;
  recordJson: string;
}

export interface ObservabilityRecordQuery {
  source?: ObservabilityRecordSource;
  operationType?: string;
  statuses?: readonly string[];
  createdAfter?: string;
  createdBefore?: string;
  before?: { createdAt: string; id: string };
  limit: number;
}

export interface ObservabilityRelatedRow {
  id: string;
  createdAt: string;
  recordJson: string;
}

/** 稍后再学所需的持久化能力：5 个专属方法 + 3 个只读跨域查询。 */
export interface ResearchLaterStore {
  getResearchLaterItem(id: string): ResearchLaterItemRecord | undefined;
  findResearchLaterItemByCreationKey(idempotencyKey: string): ResearchLaterItemRecord | undefined;
  /** 兼容旧客户端幂等键：同一选区只能保留一条标记。 */
  findResearchLaterItemBySelectionId?(selectionId: string): ResearchLaterItemRecord | undefined;
  listResearchLaterItems(status?: ResearchLaterItemStatus): ResearchLaterItemRecord[];
  createResearchLaterItem(item: ResearchLaterItemRecord, idempotencyKey: string): Promise<ResearchLaterItemRecord>;
  saveResearchLaterItem(record: ResearchLaterItemRecord): Promise<void>;
  deleteResearchLaterItem(id: string): Promise<boolean>;
  getResearchSelection(id: string): ResearchSelectionRecord | undefined;
  getResearchContentSnapshot(id: string): ResearchContentSnapshotRecord | undefined;
  getResearchDocument(id: string): ResearchDocumentRecord | undefined;
  getResearchDocumentBySession(sessionId: string): ResearchDocumentRecord | undefined;
  createResearchDocument(record: ResearchDocumentRecord): Promise<ResearchDocumentRecord>;
  saveResearchDocument(record: ResearchDocumentRecord): Promise<void>;
  saveResearchDocumentSnapshot(snapshot: ResearchContentSnapshotRecord): Promise<void>;
  getResearchDocumentTranslationTask(id: string): ResearchDocumentTranslationTaskRecord | undefined;
  getResearchDocumentTranslationByKey(documentId: string, key: string): ResearchDocumentTranslationTaskRecord | undefined;
  rememberResearchDocumentTranslationKey(documentId: string, key: string, taskId: string): void;
  createResearchDocumentTranslation(task: ResearchDocumentTranslationTaskRecord, retranslate: boolean): Promise<ResearchDocumentTranslationTaskRecord>;
  getLatestResearchDocumentTranslationTask(documentId: string): ResearchDocumentTranslationTaskRecord | undefined;
  saveResearchDocumentTranslationTask(task: ResearchDocumentTranslationTaskRecord): Promise<void>;
  publishResearchDocumentTranslation(snapshot: ResearchContentSnapshotRecord, document: ResearchDocumentRecord, task: ResearchDocumentTranslationTaskRecord): Promise<boolean>;
  listRecoverableResearchDocumentTranslationTasks(): ResearchDocumentTranslationTaskRecord[];
  getResearchDocumentReadingProgress(documentId: string): ResearchDocumentReadingProgress | undefined;
  saveResearchDocumentReadingProgress(progress: ResearchDocumentReadingProgress): Promise<void>;
  getResearchDocumentMarkerTask(documentId: string, snapshotId: string): ResearchDocumentMarkerTaskRecord | undefined;
  getResearchDocumentMarkerTaskById(id: string): ResearchDocumentMarkerTaskRecord | undefined;
  saveResearchDocumentMarkerTask(task: ResearchDocumentMarkerTaskRecord): Promise<void>;
  listRecoverableResearchDocumentMarkerTasks(): ResearchDocumentMarkerTaskRecord[];
  getResearchDocumentExplanation(id: string): ResearchDocumentExplanationRecord | undefined;
  findResearchDocumentExplanation(documentId: string, markerKey: string): ResearchDocumentExplanationRecord | undefined;
  listResearchDocumentExplanations(documentId: string, snapshotId?: string): ResearchDocumentExplanationRecord[];
  saveResearchDocumentExplanation(record: ResearchDocumentExplanationRecord): Promise<ResearchDocumentExplanationRecord>;
  listRecoverableResearchDocumentExplanations(): ResearchDocumentExplanationRecord[];
  getResearchSession(id: string): ResearchSessionRecord | undefined;
  /** 节点投影由 ClewStore 的节点能力提供；旧 JsonStore 返回空值。 */
  getResearchNode(id: string): ResearchNodeRecord | undefined;
  listResearchMessageBodiesByNode(nodeId: string): ResearchMessageBodyRecord[];
  getResearchTermMarkerTaskByMessage(messageId: string): ResearchTermMarkerTaskRecord | undefined;
}

/** 选区、稳定锚点与来源返回所需的持久化能力。 */
export interface ResearchSelectionStore {
  getResearchSelection(id: string): ResearchSelectionRecord | undefined;
  listResearchSelections(sessionId: string): ResearchSelectionRecord[];
  findResearchSelectionByIdempotencyKey(sessionId: string, idempotencyKey: string): ResearchSelectionRecord | undefined;
  createResearchSelection(selection: ResearchSelectionRecord, idempotencyKey: string): Promise<ResearchSelectionAccepted>;
  saveResearchSelection(record: ResearchSelectionRecord): Promise<void>;
  getResearchSession(id: string): ResearchSessionRecord | undefined;
  getResearchMessageBody(id: string): ResearchMessageBodyRecord | undefined;
  getBodyVersionForMessage(messageId: string): ResearchBodyVersionRecord | undefined;
  listSlicesByMessage(messageId: string): ResearchSliceRecord[];
  getResearchContentSnapshot(id: string): ResearchContentSnapshotRecord | undefined;
  getResearchNode(id: string): ResearchNodeRecord | undefined;
}

/** 文件导入所需的持久化能力：17 个方法。 */
export interface ResearchImportStore {
  getResearchAttachment(id: string): ResearchAttachmentRecord | undefined;
  findResearchImportTaskByIdempotencyKey(sessionId: string, idempotencyKey: string): ResearchImportTaskRecord | undefined;
  listResearchAttachments(sessionId: string): ResearchAttachmentRecord[];
  getResearchImportTask(id: string): ResearchImportTaskRecord | undefined;
  listResearchImportTasks(sessionId: string): ResearchImportTaskRecord[];
  listResearchTasks(sessionId: string): ResearchTaskRecord[];
  getResearchMessage(id: string): ResearchMessageRecord | undefined;
  createResearchImport(attachment: ResearchAttachmentRecord, task: ResearchImportTaskRecord, objectKey: string): Promise<ResearchImportAccepted>;
  getResearchAttachmentObjectKey(id: string): string | undefined;
  listResearchAttachmentObjectKeys(): string[];
  /** Permanently removes one attachment and every database record derived only from it. */
  deleteResearchAttachment(sessionId: string, attachmentId: string): Promise<boolean>;
  /** Permanently removes a trashed session after its objects have been staged for deletion. */
  deleteResearchSession(id: string): Promise<boolean>;
  claimResearchImportTask(id: string): ResearchImportTaskRecord | undefined;
  updateResearchImportProgress(id: string, phase: ResearchImportTaskRecord["progress"]["phase"], completedUnits: number, totalUnits: number): Promise<void>;
  completeResearchImport(id: string, snapshot: ResearchContentSnapshotRecord): Promise<void>;
  failResearchImport(task: ResearchImportTaskRecord, error: ResearchImportError, retryable?: boolean): Promise<void>;
  cancelResearchImport(id: string): Promise<ResearchImportTaskRecord | undefined>;
  retryResearchImport(id: string): Promise<ResearchImportTaskRecord>;
  getResearchContentSnapshot(id: string): ResearchContentSnapshotRecord | undefined;
  getResearchImportTaskSnapshot(id: string): Extract<ResearchImportTaskEvent, { type: "snapshot" }> | undefined;
  listResearchImportTaskEvents(taskId: string, afterId?: number): ResearchImportTaskEvent[];
  listRecoverableResearchImportTasks(): ResearchImportTaskRecord[];
  failInterruptedResearchImportTasks(): number;
  getResearchSession(id: string): ResearchSessionRecord | undefined;
  getResearchDocumentBySession(sessionId: string): ResearchDocumentRecord | undefined;
}

/** Shared lifecycle only; citation, term-marker, and historical sidecar headers. */
export interface ResearchSidecarStore {
  createResearchSidecarRecord(record: ResearchSidecarRecord): Promise<ResearchSidecarRecord>;
  getResearchSidecarRecord(id: string): ResearchSidecarRecord | undefined;
  listResearchSidecarRecords(query?: ResearchSidecarRecordQuery): ResearchSidecarRecord[];
  completeResearchSidecarRecord(id: string, updatedAt: string): Promise<ResearchSidecarRecord>;
  recomputeResearchSidecarRecord(id: string, updatedAt: string): Promise<ResearchSidecarRecord>;
  invalidateResearchSidecarRecord(id: string, reason: ResearchSidecarInvalidReason, updatedAt: string): Promise<ResearchSidecarRecord>;
  deleteResearchSidecarRecord(id: string): Promise<boolean>;
  /** Restart recovery: unfinished sidecar work becomes explicitly invalid and can be recomputed. */
  invalidateInterruptedResearchSidecarRecords(updatedAt: string): number;
}

/** 独立弱标记任务只保存任务状态和经验证的范围，不保存正文副本。 */
export interface ResearchTermEntityRegistration extends Omit<ResearchTermEntityEntry, "id"> {
  identitySource?: ResearchTermEntityRecord["identitySource"];
  existingEntityId?: string;
  markers: TermMarker[];
}

export interface ResearchTermEntityStore {
  getResearchTermEntity(id: string): ResearchTermEntityRecord | undefined;
  /** 恢复历史身份后返回会话目录；不按名称猜测合并。 */
  listResearchTermEntities(sessionId: string): ResearchTermEntityRecord[];
  /** undefined means the claim may no longer save; [] is a valid empty extraction. */
  registerResearchTermEntities(task: ResearchTermMarkerTaskRecord, groups: ResearchTermEntityRegistration[], options?: { allowArchivedInFlight?: boolean }): TermMarker[] | undefined;
}

export interface ResearchTermMarkerStore extends ResearchSidecarStore, ResearchTermEntityStore {
  getResearchTermMarkerTask(id: string): ResearchTermMarkerTaskRecord | undefined;
  getResearchTermMarkerTaskByMessage(messageId: string): ResearchTermMarkerTaskRecord | undefined;
  listResearchTermMarkerTasksByMessageIds(messageIds: readonly string[]): ResearchTermMarkerTaskRecord[];
  upsertResearchTermMarkerTask(record: ResearchTermMarkerTaskRecord): Promise<ResearchTermMarkerTaskRecord>;
  claimResearchTermMarkerTask(id: string): ResearchTermMarkerTaskRecord | undefined;
  updateResearchTermMarkerTask(record: ResearchTermMarkerTaskRecord): Promise<ResearchTermMarkerTaskRecord>;
  listRecoverableResearchTermMarkerTasks(sessionId?: string): ResearchTermMarkerTaskRecord[];
  getResearchSession(id: string): ResearchSessionRecord | undefined;
  getResearchMessage(id: string): ResearchMessageRecord | undefined;
  getResearchTask(id: string): ResearchTaskRecord | undefined;
  getBodyVersion(id: string): ResearchBodyVersionRecord | undefined;
}

/** 研究会话生命周期所需的持久化能力：28 个方法。 */
export interface ResearchStore extends ResearchSidecarStore, ResearchTermMarkerStore {
  findDirectChatSubmission(key: string, request: string): ResearchTurnAccepted | undefined;
  saveResearchSession(record: ResearchSessionRecord): Promise<void>;
  createResearchSession(record: ResearchSessionRecord, idempotencyKey: string, knowledgeOriginId?: string, composerPreferences?: ComposerPreferences): Promise<ResearchSessionRecord>;
  findResearchSessionByCreationKey(idempotencyKey: string): ResearchSessionRecord | undefined;
  getResearchSession(id: string): ResearchSessionRecord | undefined;
  /** 会话自动标题：更新会话标题；返回更新后的会话记录。 */
  updateResearchSessionTitle(sessionId: string, title: string): Promise<ResearchSessionRecord | undefined>;
  listResearchSessions(): ResearchSessionRecord[];
  /** 会话管理：部分更新（title/projectId/status/isFavorite）；title 变更置 titleEdited。 */
  updateResearchSession(sessionId: string, patch: { title?: string; projectId?: string | null; status?: "active" | "archived"; isFavorite?: boolean }): Promise<ResearchSessionRecord | undefined>;
  /** 会话管理：软删除（回收站），trashedAt 已置位时返回 false。 */
  trashResearchSession(id: string, trashedAt: string): Promise<boolean>;
  restoreResearchSession(id: string): Promise<boolean>;
  /** 会话管理：彻底删除，级联清理整棵节点树；不存在返回 false。 */
  deleteResearchSession(id: string): Promise<boolean>;
  /** 会话管理：回收站会话列表（按 trashedAt 倒序）。 */
  listTrashedResearchSessions(): ResearchSessionRecord[];
  createProject(record: ProjectRecord, idempotencyKey: string): Promise<ProjectRecord>;
  getProject(id: string): ProjectRecord | undefined;
  listProjects(): ProjectRecord[];
  renameProject(id: string, name: string): Promise<ProjectRecord | undefined>;
  /** 会话管理：删除项目，其下会话移回未分类（事务内置 project_id 为空）。 */
  deleteProject(id: string): Promise<boolean>;
  createResearchNode(node: ResearchNodeRecord, idempotencyKey: string): Promise<ResearchNodeRecord>;
  getResearchNode(id: string): ResearchNodeRecord | undefined;
  updateResearchNodeDisplayName(nodeId: string, displayName: string): Promise<ResearchNodeRecord | undefined>;
  updateResearchNodeComposerPreferences(nodeId: string, preferences: ComposerPreferences): Promise<ResearchNodeRecord | undefined>;
  listResearchNodes(sessionId: string): ResearchNodeRecord[];
  /** 全局正式节点集合；排除已进入回收站的会话，保留归档节点。 */
  listAllResearchNodes(): ResearchNodeRecord[];
  listChildNodes(parentNodeId: string): ResearchNodeRecord[];
  previewResearchNodeDeletion(nodeId: string): ResearchNodeDeletionPreview;
  deleteResearchNodeSubtree(nodeId: string, confirmedNodeIds: readonly string[]): Promise<ResearchNodeDeletionPreview>;
  getResearchMessage(id: string): ResearchMessageRecord | undefined;
  listResearchMessages(sessionId: string): ResearchMessageRecord[];
  listResearchMessagesByNode(nodeId: string): ResearchMessageRecord[];
  getResearchMessageBody(id: string): ResearchMessageBodyRecord | undefined;
  listResearchMessageBodies(sessionId: string): ResearchMessageBodyRecord[];
  listResearchMessageBodiesByNode(nodeId: string): ResearchMessageBodyRecord[];
  listMessageProcessSteps(messageId: string, generationAttempt?: number): MessageProcessStep[];
  getResearchTask(id: string): ResearchTaskRecord | undefined;
  getResearchTermPreview(id: string): ResearchTermPreviewRecord | undefined;
  findResearchTaskByIdempotencyKey(sessionId: string, idempotencyKey: string): ResearchTaskRecord | undefined;
  listResearchTasks(sessionId: string): ResearchTaskRecord[];
  listResearchTasksByNode(nodeId: string): ResearchTaskRecord[];
  createResearchTurn(session: ResearchSessionRecord, inputMessage: ResearchMessageRecord, outputMessage: ResearchMessageRecord, task: ResearchTaskRecord): Promise<ResearchTurnAccepted>;
  createResearchTurnForNode(node: ResearchNodeRecord, inputMessage: ResearchMessageRecord, outputMessage: ResearchMessageRecord, task: ResearchTaskRecord, submission?: { request: string; newSession?: ResearchSessionRecord; validate?: () => void }): Promise<ResearchTurnAccepted>;
  createMaterialResearchTurn(node: ResearchNodeRecord, inputMessage: ResearchMessageRecord, outputMessage: ResearchMessageRecord, task: ResearchTaskRecord, run: MaterialResearchRunRecord): Promise<ResearchTurnAccepted>;
  getMaterialResearchRun(taskId: string, generationAttempt?: number): MaterialResearchRunRecord | undefined;
  saveMaterialResearchRun(run: MaterialResearchRunRecord): Promise<void>;
  appendMaterialResearchActivity(taskId: string, activity: MaterialResearchActivity): Promise<void>;
  claimResearchTask(id: string, provider?: string, model?: string, promptVersion?: string): ResearchTaskRecord | undefined;
  appendResearchTaskDelta(id: string, delta: string, reasoningDelta?: string): Promise<void>;
  appendProcessStepDelta(taskId: string, stepId: string, seq: number, reasoningKind: "summary" | "reasoning_content", delta: string): Promise<void>;
  upsertProcessStep(taskId: string, step: MessageProcessStep): Promise<void>;
  demoteBodyToCommentary(taskId: string, step?: Extract<MessageProcessStep, { kind: "commentary" }>): Promise<void>;
  setMessageToolsDegradedNotice(taskId: string, notice: string): Promise<void>;
  appendResearchTaskExecutionEvent(id: string, execution: ResearchExecutionEventRecord): Promise<void>;
  appendDirectChatActivity(id: string, activity: DirectChatActivityRecord): Promise<void>;
  appendResearchTaskCitationCandidate(id: string, candidate: ResearchCitationCandidate): Promise<void>;
  appendNativeWebSearchCall(id: string, call: NativeWebSearchCall): Promise<void>;
  saveNativeWebSearchResult(id: string, result: NativeWebSearchResult): Promise<void>;
  appendWebSearchCall(id: string, route: WebSearchExecutionRoute, usedFallback: boolean, call: NativeWebSearchCall, engine?: string): Promise<void>;
  appendWebSearchCitation(id: string, route: WebSearchExecutionRoute, usedFallback: boolean, source: NativeWebSearchSource, citation: NativeWebSearchCitation, engine?: string): Promise<void>;
  saveWebSearchResult(id: string, result: WebSearchResult): Promise<void>;
  saveKnowledgeBaseResult(id: string, result: KnowledgeBaseAnswerResult): Promise<void>;
  completeResearchTask(id: string, finishReason?: string, metadata?: ResearchTaskRecord["completionMetadata"]): Promise<void>;
  failResearchTask(task: ResearchTaskRecord, error: ResearchTaskError): Promise<void>;
  retryResearchTask(task: ResearchTaskRecord, provider?: string, model?: string, promptVersion?: string, options?: { preserveContent?: boolean }): Promise<ResearchTaskRecord>;
  /** ADR-0035 暂停：running → paused，已写正文与断点保留；可继续（queued 重入）或停止（stopped 终态）。 */
  pauseResearchTask(id: string): Promise<ResearchTaskRecord>;
  resumeResearchTask(id: string): Promise<ResearchTaskRecord>;
  restartPausedResearchTask(id: string): Promise<ResearchTaskRecord>;
  stopResearchTask(id: string, expectedAttempt?: number): Promise<ResearchTaskRecord>;
  /** 重新生成：清空当前正文、思考与弱标记后 queued 重跑（替换当前正文）。 */
  regenerateResearchTask(task: ResearchTaskRecord, provider?: string, model?: string, promptVersion?: string): Promise<ResearchTaskRecord>;
  /** plan-then-write：持久化正文大纲与逐节进度，供断点续扩；record_json 整行覆盖。 */
  saveResearchTaskBodyPlan(taskId: string, bodyPlan: ResearchBodyPlan): Promise<void>;
  /** 单轮流式：持久化已接收的部分正文断点，供切断续传；record_json 整行覆盖。 */
  saveResearchTaskStreamCheckpoint(taskId: string, content: string, protocolPrefix?: string): Promise<void>;
  /** 单轮流式：任务完成后清除断点。 */
  clearResearchTaskStreamCheckpoint(taskId: string): Promise<void>;
  /** 主回答上下文：保存无正文来源快照与准入审计。 */
  saveResearchTaskContextAssemblySnapshot(taskId: string, snapshot: ResearchContextAssemblySnapshot): Promise<void>;
  /** 对话语义：保存当前生成尝试的版本化 Resolver 快照。 */
  saveResearchTaskConversationContextSnapshot(taskId: string, snapshot: ConversationContext): Promise<void>;
  /** 回答规划：保存当前生成尝试的版本化派生计划。 */
  saveResearchTaskAnswerPlanSnapshot(taskId: string, snapshot: AnswerPlan): Promise<void>;
  saveResearchTaskExecutionIntent(taskId: string, intent: ResearchExecutionIntent): Promise<void>;
  saveResearchTaskWebSearchAudit(taskId: string, audit: ResearchWebSearchAudit): Promise<void>;
  getResearchTaskSnapshot(id: string): {
    task: ResearchTaskRecord;
    message: ResearchMessageRecord;
    events: ResearchTaskEvent[];
    snapshotSeq: number;
  } | undefined;
  listResearchTaskEvents(taskId: string, afterId?: number): ResearchTaskEvent[];
  listResearchTaskEventsByTypes(taskId: string, eventTypes: readonly string[], afterId?: number): ResearchTaskEvent[];
  listRecoverableResearchTasks(): ResearchTaskRecord[];
  failInterruptedResearchTasks(): number;
  getResearchAttachment(id: string): ResearchAttachmentRecord | undefined;
  listResearchAttachments(sessionId: string): ResearchAttachmentRecord[];
  listResearchImportTasks(sessionId: string): ResearchImportTaskRecord[];
  getResearchBranch(id: string): ResearchBranchRecord | undefined;
  listResearchBranches(sessionId: string): ResearchBranchRecord[];
  getResearchSelection(id: string): ResearchSelectionRecord | undefined;
  getResearchContentSnapshot(id: string): ResearchContentSnapshotRecord | undefined;
  listResearchCitationsForMessages(messageIds: string[]): ResearchCitationRecord[];
  listResearchGroundingRuns(taskId: string): ResearchGroundingRunRecord[];
  listResearchGroundingSources(runId: string): ResearchGroundingSourceRecord[];
  saveResearchGroundingResult(result: ResearchGroundingResult): Promise<void>;
  /** E2：研究任务完成前写入或替换该消息的完整正式切片。 */
  replaceSlicesForMessage(messageId: string, slices: ResearchSliceRecord[], taskId?: string): Promise<void>;
  listSlicesByNode(nodeId: string): ResearchSliceRecord[];
  listSlicesByMessage(messageId: string): ResearchSliceRecord[];
  /** #35：正文版本与语义片段 CRUD（幂等；片段只存范围，不存内容副本）。 */
  createResearchBodyVersion(version: ResearchBodyVersionRecord): Promise<void>;
  createSemanticFragments(fragments: ResearchSemanticFragmentRecord[]): Promise<void>;
  getBodyVersion(id: string): ResearchBodyVersionRecord | undefined;
  getBodyVersionForMessage(messageId: string): ResearchBodyVersionRecord | undefined;
  listFragmentsByBodyVersion(bodyVersionId: string): ResearchSemanticFragmentRecord[];
  listFragmentsByMessage(messageId: string): ResearchSemanticFragmentRecord[];
  listFragmentsByNode(nodeId: string): ResearchSemanticFragmentRecord[];
}

/** 深入研究与显式研究节点所需的持久化能力。 */
export interface DeepResearchStore extends ResearchTermEntityStore {
  listResearchSessions(): ResearchSessionRecord[];
  listTrashedResearchSessions(): ResearchSessionRecord[];
  listProjects(): ProjectRecord[];
  /** B 面候选只读投影；不把它们伪装成正式研究节点。 */
  listTemporaryFusionNodes(): ResearchTemporaryFusionNodeRecord[];
  getTemporaryFusionBundle(id: string): ResearchTemporaryFusionBundle | undefined;
  getResearchBranch(id: string): ResearchBranchRecord | undefined;
  listResearchBranches(sessionId: string): ResearchBranchRecord[];
  findResearchBranchByCreationKey(sessionId: string, idempotencyKey: string): ResearchBranchRecord | undefined;
  createResearchBranch(session: ResearchSessionRecord, branch: ResearchBranchRecord, inputMessage: ResearchMessageRecord, outputMessage: ResearchMessageRecord, task: ResearchTaskRecord, composerPreferences?: ComposerPreferences): Promise<DeepResearchAccepted>;
  createOriginResearchSession(session: ResearchSessionRecord, inputMessage: ResearchMessageRecord, outputMessage: ResearchMessageRecord, task: ResearchTaskRecord, composerPreferences?: ComposerPreferences): Promise<DeepResearchAccepted>;
  createResearchChildNode(parentNode: ResearchNodeRecord, node: ResearchNodeRecord, selection: ResearchSelectionRecord, inputMessage: ResearchMessageRecord, outputMessage: ResearchMessageRecord, task: ResearchTaskRecord, termPreviewId?: string): Promise<NodeGrowthAccepted>;
  /** P5A: atomically persist an explicit child and its only permanent parent-child edge. */
  saveResearchSelection(record: ResearchSelectionRecord): Promise<void>;
  createExplicitResearchChildNode(node: ResearchNodeRecord, idempotencyKey: string, selection?: ResearchSelectionRecord, submission?: ExplicitChildSubmission): Promise<ExplicitResearchChildAccepted>;
  findExplicitResearchChildRequest(sessionId: string, idempotencyKey: string, request: string): ExplicitResearchChildAccepted | undefined;
  createForkNode(input: {
    node: ResearchNodeRecord;
    edge: ResearchPermanentEdgeRecord;
    inheritedMessages: ResearchMessageRecord[];
    preamble?: string;
    idempotencyKey: string;
    requestSignature: string;
  }): Promise<ForkResearchNodeAccepted>;
  syncForkNode(input: {
    forkNodeId: string;
    updatedForkOrigin: ResearchNodeForkOrigin;
    updatedEdge: ResearchPermanentEdgeRecord;
    inheritedMessages: ResearchMessageRecord[];
    preamble?: string;
  }): Promise<SyncForkResult>;
  getSetting(key: string): string | undefined;
  saveSetting(key: string, value: string): Promise<void>;
  findResearchNodeByCreationKey(sessionId: string, idempotencyKey: string): ResearchNodeRecord | undefined;
  getResearchNode(id: string): ResearchNodeRecord | undefined;
  updateResearchNodeDisplayName(nodeId: string, displayName: string): Promise<ResearchNodeRecord | undefined>;
  updateResearchNodeComposerPreferences(nodeId: string, preferences: ComposerPreferences): Promise<ResearchNodeRecord | undefined>;
  listResearchNodes(sessionId: string): ResearchNodeRecord[];
  listChildNodes(parentNodeId: string): ResearchNodeRecord[];
  getResearchSession(id: string): ResearchSessionRecord | undefined;
  getResearchMessage(id: string): ResearchMessageRecord | undefined;
  getResearchMessageBody(id: string): ResearchMessageBodyRecord | undefined;
  getResearchSelection(id: string): ResearchSelectionRecord | undefined;
  getResearchContentSnapshot(id: string): ResearchContentSnapshotRecord | undefined;
  /** 术语生长按锚点复用既有选区：需要会话级选区清单（ADR-0029）。 */
  listResearchSelections(sessionId: string): ResearchSelectionRecord[];
  listResearchMessages(sessionId: string): ResearchMessageRecord[];
  listResearchMessagesByNode(nodeId: string): ResearchMessageRecord[];
  listResearchMessageBodies(sessionId: string): ResearchMessageBodyRecord[];
  listResearchMessageBodiesByNode(nodeId: string): ResearchMessageBodyRecord[];
  getResearchTermMarkerTaskByMessage(messageId: string): ResearchTermMarkerTaskRecord | undefined;
  listResearchTasks(sessionId: string): ResearchTaskRecord[];
  listResearchTasksByNode(nodeId: string): ResearchTaskRecord[];
  findResearchTaskByIdempotencyKey(sessionId: string, idempotencyKey: string): ResearchTaskRecord | undefined;
  createResearchTurn(session: ResearchSessionRecord, inputMessage: ResearchMessageRecord, outputMessage: ResearchMessageRecord, task: ResearchTaskRecord): Promise<ResearchTurnAccepted>;
  createResearchTurnForNode(node: ResearchNodeRecord, inputMessage: ResearchMessageRecord, outputMessage: ResearchMessageRecord, task: ResearchTaskRecord, submission?: { request: string; newSession?: ResearchSessionRecord; validate?: () => void }): Promise<ResearchTurnAccepted>;
  listResearchCitationsForMessages(messageIds: string[]): ResearchCitationRecord[];
  listResearchGroundingSources(runId: string): ResearchGroundingSourceRecord[];
  listResearchAttachments(sessionId: string): ResearchAttachmentRecord[];
  listResearchImportTasks(sessionId: string): ResearchImportTaskRecord[];
  getResearchTermPreview(id: string): ResearchTermPreviewRecord | undefined;
  findResearchTermPreview(nodeId: string, markerKey: string): ResearchTermPreviewRecord | undefined;
  listResearchTermPreviewsByNode(nodeId: string): ResearchTermPreviewRecord[];
  createResearchTermPreview(preview: ResearchTermPreviewRecord, selection: ResearchSelectionRecord): Promise<ResearchTermPreviewAccepted>;
  stopResearchTermPreview(id: string, processSteps?: MessageProcessStep[]): Promise<void>;
  bindResearchTermPreviewConcept(previewId: string, conceptNodeId: string, selection?: ResearchSelectionRecord): Promise<ResearchTermPreviewRecord>;
  /** 原子领取本处解释任务并登记执行所有权。 */
  claimResearchTermPreview(id: string, provider?: string, model?: string, promptVersion?: string): ResearchTermPreviewRecord | undefined;
  /** 单向「深度展开」入队（不清空原紧凑正文；已生长子节点抛 409 冲突）。 */
  queueResearchTermPreviewExpansion(
    id: string,
    input: { executionIntent: ResearchExecutionIntent; provider?: string; model?: string; promptVersion: string },
  ): Promise<ResearchTermPreviewRecord>;
  /** 原子领取单向深度展开任务并登记执行所有权。 */
  claimResearchTermPreviewExpansion(id: string, provider?: string, model?: string, promptVersion?: string): ResearchTermPreviewRecord | undefined;
  appendResearchTermPreviewThinkingDelta(id: string, delta: string, executionId: string | undefined): Promise<boolean>;
  appendResearchTermPreviewDelta(id: string, delta: string, executionId: string | undefined): Promise<boolean>;
  resetResearchTermPreviewContent(id: string, executionId: string | undefined): Promise<boolean>;
  appendResearchTermPreviewActivity(id: string, executionId: string | undefined, activeToolLabel: string | undefined): Promise<boolean>;
  completeResearchTermPreview(id: string, executionId: string | undefined, evidence?: Pick<ResearchTermPreviewRecord, "webSearch" | "completionMetadata" | "searchStatus" | "processSteps">): Promise<boolean>;
  failResearchTermPreview(preview: ResearchTermPreviewRecord, error: ResearchTermPreviewError, executionId?: string, processSteps?: MessageProcessStep[]): Promise<void>;
  releaseResearchTermPreviewExecution(executionId: string): void;
  resetResearchTermPreview(preview: ResearchTermPreviewRecord, provider?: string, model?: string, promptVersion?: string, executionIntent?: ResearchExecutionIntent): Promise<ResearchTermPreviewRecord>;
  getResearchTermPreviewSnapshot(id: string): Extract<ResearchTermPreviewEvent, { type: "snapshot" }>;
  listResearchTermPreviewEvents(id: string, afterId?: number): ResearchTermPreviewEvent[];
  listRecoverableResearchTermPreviews(): ResearchTermPreviewRecord[];
  failInterruptedResearchTermPreviews(promptVersion?: string): number;
  // ── Research Edge (D1) ──────────────────────────────────────
  /** 幂等创建边：同一 (kind, fromNodeId, toNodeId) 不重复创建，返回已存在或新创建的记录。 */
  createResearchEdge(edge: ResearchEdgeRecord): Promise<ResearchEdgeRecord>;
  /** 查询全部活跃边（调用方按会话节点集合过滤）。 */
  listAllResearchEdges(): ResearchEdgeRecord[];
  /** 已确认融合的直接来源当前健康投影；不修改确认快照。 */
  listConfirmedFusionSourceHealth(): Array<{ fusionNodeId: string; sourceHealth: ResearchSourceHealth }>;
  listAssociationHints(status?: ResearchAssociationHintRecord["status"]): ResearchAssociationHintRecord[];
}

export interface ResearchFusionProposalStore {
  getResearchFusionProposal(id: string): ResearchFusionProposalRecord | undefined;
  findResearchFusionProposalByNodePair(loNodeId: string, hiNodeId: string): ResearchFusionProposalRecord | undefined;
  listResearchFusionProposalsByNode(nodeId: string, statuses?: readonly ResearchFusionProposalStatus[]): ResearchFusionProposalRecord[];
  /** 同一规范化节点对幂等，已存在时返回既有记录。 */
  createResearchFusionProposal(proposal: ResearchFusionProposalRecord): Promise<ResearchFusionProposalRecord>;
  saveResearchFusionProposal(proposal: ResearchFusionProposalRecord): Promise<void>;
}

/** 节点系统目标路径使用的仓储接缝；旧边接口继续服务迁移期实现。 */
export interface NodeSystemTargetStore {
  createResearchPermanentEdge(edge: ResearchPermanentEdgeRecord): Promise<ResearchPermanentEdgeRecord>;
  listResearchPermanentEdges(): ResearchPermanentEdgeRecord[];
  createTemporaryFusionBundle(bundle: ResearchTemporaryFusionBundle): Promise<ResearchTemporaryFusionBundle>;
  getTemporaryFusionNode(id: string): ResearchTemporaryFusionNodeRecord | undefined;
  findTemporaryFusionNodeByCreationKey(creationKey: string): ResearchTemporaryFusionNodeRecord | undefined;
  getTemporaryFusionBundle(id: string): ResearchTemporaryFusionBundle | undefined;
  confirmTemporaryFusionInPlace(temporaryFusionNodeId: string, expectedDraftVersionId: string, confirmedAt: string): Promise<ConfirmTemporaryFusionResult>;
  listTemporaryFusionNodes(): ResearchTemporaryFusionNodeRecord[];
  listTemporaryFusionDraftVersions(temporaryFusionNodeId: string): ResearchFusionDraftVersionRecord[];
  listTemporaryFusionDraftRevalidationTasks(temporaryFusionNodeId: string): ResearchFusionDraftRevalidationTaskRecord[];
  createTemporaryFusionDraftVersion(input: { node: ResearchTemporaryFusionNodeRecord; draft: ResearchFusionDraftVersionRecord; tasks: ResearchFusionDraftRevalidationTaskRecord[]; expectedDraftVersionId: string }): Promise<void>;
  claimTemporaryFusionDraftRevalidationTask(id: string): ResearchFusionDraftRevalidationTaskRecord | undefined;
  completeTemporaryFusionDraftRevalidationTask(id: string, status: ResearchFusionEvidenceStatus): Promise<void>;
  failTemporaryFusionDraftRevalidationTask(id: string, error: { code: string; message: string }): Promise<void>;
  requeueInterruptedTemporaryFusionDraftRevalidationTasks(): number;
  deleteTemporaryFusionNode(id: string): Promise<boolean>;
  deleteTemporaryFusionNodes(ids: readonly string[]): Promise<{ deletedIds: string[]; missingIds: string[] }>;
  clearTemporaryFusionNodes(): Promise<number>;
  getTemporaryFusionMessage(id: string): ResearchTemporaryFusionMessageRecord | undefined;
  listTemporaryFusionMessages(temporaryFusionNodeId: string): ResearchTemporaryFusionMessageRecord[];
  getTemporaryFusionTask(id: string): ResearchTemporaryFusionTaskRecord | undefined;
  findTemporaryFusionTaskByIdempotencyKey(temporaryFusionNodeId: string, idempotencyKey: string): ResearchTemporaryFusionTaskRecord | undefined;
  listTemporaryFusionTasks(temporaryFusionNodeId: string): ResearchTemporaryFusionTaskRecord[];
  createTemporaryFusionTurn(input: ResearchTemporaryFusionMessageRecord, output: ResearchTemporaryFusionMessageRecord, task: ResearchTemporaryFusionTaskRecord): Promise<ResearchTemporaryFusionTurnAccepted>;
  claimTemporaryFusionTask(id: string, provider?: string, model?: string): ResearchTemporaryFusionTaskRecord | undefined;
  appendTemporaryFusionTaskDelta(id: string, delta: string): Promise<void>;
  completeTemporaryFusionTask(id: string): Promise<void>;
  failTemporaryFusionTask(task: ResearchTemporaryFusionTaskRecord, error: { code: string; message: string }): Promise<void>;
  cancelTemporaryFusionTask(id: string): Promise<ResearchTemporaryFusionTaskRecord>;
  retryTemporaryFusionTask(id: string): Promise<ResearchTemporaryFusionTaskRecord>;
  listRecoverableTemporaryFusionTasks(): ResearchTemporaryFusionTaskRecord[];
  requeueInterruptedTemporaryFusionTasks(): number;
  createAssociationHint(hint: ResearchAssociationHintRecord): Promise<ResearchAssociationHintRecord>;
  saveAssociationHint(hint: ResearchAssociationHintRecord): Promise<void>;
  listAssociationHints(status?: ResearchAssociationHintRecord["status"]): ResearchAssociationHintRecord[];
  createConfirmedFusionSnapshot(snapshot: ResearchConfirmedFusionSnapshotRecord): Promise<ResearchConfirmedFusionSnapshotRecord>;
  getConfirmedFusionSnapshot(fusionNodeId: string): ResearchConfirmedFusionSnapshotRecord | undefined;
}

export interface ClewStore
  extends ResearchLaterStore, ResearchSelectionStore, ResearchImportStore, ResearchSidecarStore, ResearchStore, DeepResearchStore, ResearchFusionProposalStore, NodeSystemTargetStore {
  memory?: MemoryRepository;
  init(): Promise<void>;
  /** 返回当前库文件路径（MemoryStore 为 ":memory:"）；持久化重开测试据此复开同一库。 */
  getDataFilePath(): string | undefined;
  getSetting(key: string): string | undefined;
  saveSetting(key: string, value: string): Promise<void>;
  getProviderProfile(id: string): ProviderProfile | undefined;
  listProviderProfiles(): ProviderProfile[];
  saveProviderProfile(profile: ProviderProfile): Promise<void>;
  deleteProviderProfile(id: string): Promise<boolean>;
  /** 供应商真实 API Key 的独立凭证边界；与 provider_profiles 分离，避免 record_json/备份泄漏。 */
  getProviderCredential(id: string): string | undefined;
  saveProviderCredential(id: string, apiKey: string): Promise<void>;
  deleteProviderCredential(id: string): Promise<void>;
  /** 外部服务凭证独立于普通 settings；普通配置读取永不返回其值。 */
  getExternalServiceCredential(service: string): string | undefined;
  getExternalServiceCredentialVersion(service: string): number;
  saveExternalServiceCredential(service: string, apiKey: string): Promise<void>;
  deleteExternalServiceCredential(service: string): Promise<void>;
  /** 按用途的模型分配（chat / auxiliary / translation）；删除 profile 时联动清理。 */
  listModelPurposeRoutes(): ModelPurposeRoute[];
  setModelPurposeRoute(purpose: ModelPurpose, profileId: string, modelId?: string): Promise<void>;
  saveTranslationRouting(profileId: string | null, modelId: string | undefined, thinking: string, initializeOnly?: boolean): void;
  clearModelPurposeRoute(purpose: ModelPurpose): Promise<void>;
  saveClientToken(id: string, name: string, tokenHash: string, createdAt: string): Promise<void>;
  hasClientToken(tokenHash: string): boolean;
  saveModelCall(record: ModelCallRecord): Promise<void>;
  listModelCalls(workflowRunId?: string): ModelCallRecord[];
  listModelCallsByWorkflowRunIds(workflowRunIds: readonly string[]): ModelCallRecord[];
  listRunRecordRows(query: ObservabilityRecordQuery): ObservabilityRecordRow[];
  getRunRecordRow(source: ObservabilityRecordSource, id: string): ObservabilityRecordRow | undefined;
  listRunModelCallRows(workflowRunId: string): ObservabilityRelatedRow[];
  listRunGroundingRunRows(taskId: string): ObservabilityRelatedRow[];
  listRunGroundingSourceRows(runId: string): ObservabilityRelatedRow[];
  saveResearchSession(record: ResearchSessionRecord): Promise<void>;
  createResearchSession(record: ResearchSessionRecord, idempotencyKey: string, knowledgeOriginId?: string, composerPreferences?: ComposerPreferences): Promise<ResearchSessionRecord>;
  findResearchSessionByCreationKey(idempotencyKey: string): ResearchSessionRecord | undefined;
  getResearchSession(id: string): ResearchSessionRecord | undefined;
  listResearchSessions(): ResearchSessionRecord[];
  updateResearchSession(sessionId: string, patch: { title?: string; projectId?: string | null; status?: "active" | "archived"; isFavorite?: boolean }): Promise<ResearchSessionRecord | undefined>;
  trashResearchSession(id: string, trashedAt: string): Promise<boolean>;
  restoreResearchSession(id: string): Promise<boolean>;
  deleteResearchSession(id: string): Promise<boolean>;
  createProject(record: ProjectRecord, idempotencyKey: string): Promise<ProjectRecord>;
  getProject(id: string): ProjectRecord | undefined;
  listProjects(): ProjectRecord[];
  renameProject(id: string, name: string): Promise<ProjectRecord | undefined>;
  deleteProject(id: string): Promise<boolean>;
  listTrashedResearchSessions(): ResearchSessionRecord[];
  getResearchMessage(id: string): ResearchMessageRecord | undefined;
  listResearchMessages(sessionId: string): ResearchMessageRecord[];
  getResearchMessageBody(id: string): ResearchMessageBodyRecord | undefined;
  listResearchMessageBodies(sessionId: string): ResearchMessageBodyRecord[];
  listResearchMessageBodiesByNode(nodeId: string): ResearchMessageBodyRecord[];
  getResearchTask(id: string): ResearchTaskRecord | undefined;
  findResearchTaskByIdempotencyKey(sessionId: string, idempotencyKey: string): ResearchTaskRecord | undefined;
  listResearchTasks(sessionId: string): ResearchTaskRecord[];
  createResearchTurn(session: ResearchSessionRecord, inputMessage: ResearchMessageRecord, outputMessage: ResearchMessageRecord, task: ResearchTaskRecord): Promise<ResearchTurnAccepted>;
  claimResearchTask(id: string, provider?: string, model?: string, promptVersion?: string): ResearchTaskRecord | undefined;
  appendResearchTaskDelta(id: string, delta: string, reasoningDelta?: string): Promise<void>;
  appendProcessStepDelta(taskId: string, stepId: string, seq: number, reasoningKind: "summary" | "reasoning_content", delta: string): Promise<void>;
  upsertProcessStep(taskId: string, step: MessageProcessStep): Promise<void>;
  demoteBodyToCommentary(taskId: string, step?: Extract<MessageProcessStep, { kind: "commentary" }>): Promise<void>;
  setMessageToolsDegradedNotice(taskId: string, notice: string): Promise<void>;
  listMessageProcessSteps(messageId: string, generationAttempt?: number): MessageProcessStep[];
  appendResearchTaskExecutionEvent(id: string, execution: ResearchExecutionEventRecord): Promise<void>;
  appendResearchTaskCitationCandidate(id: string, candidate: ResearchCitationCandidate): Promise<void>;
  completeResearchTask(id: string, finishReason?: string, metadata?: ResearchTaskRecord["completionMetadata"]): Promise<void>;
  failResearchTask(task: ResearchTaskRecord, error: ResearchTaskError): Promise<void>;
  retryResearchTask(task: ResearchTaskRecord, provider?: string, model?: string, promptVersion?: string, options?: { preserveContent?: boolean }): Promise<ResearchTaskRecord>;
  pauseResearchTask(id: string): Promise<ResearchTaskRecord>;
  resumeResearchTask(id: string): Promise<ResearchTaskRecord>;
  restartPausedResearchTask(id: string): Promise<ResearchTaskRecord>;
  stopResearchTask(id: string, expectedAttempt?: number): Promise<ResearchTaskRecord>;
  regenerateResearchTask(task: ResearchTaskRecord, provider?: string, model?: string, promptVersion?: string): Promise<ResearchTaskRecord>;
  saveResearchTaskBodyPlan(taskId: string, bodyPlan: ResearchBodyPlan): Promise<void>;
  saveResearchTaskStreamCheckpoint(taskId: string, content: string, protocolPrefix?: string): Promise<void>;
  clearResearchTaskStreamCheckpoint(taskId: string): Promise<void>;
  saveResearchTaskContextAssemblySnapshot(taskId: string, snapshot: ResearchContextAssemblySnapshot): Promise<void>;
  saveResearchTaskConversationContextSnapshot(taskId: string, snapshot: ConversationContext): Promise<void>;
  saveResearchTaskAnswerPlanSnapshot(taskId: string, snapshot: AnswerPlan): Promise<void>;
  saveResearchTaskExecutionIntent(taskId: string, intent: ResearchExecutionIntent): Promise<void>;
  saveResearchTaskWebSearchAudit(taskId: string, audit: ResearchWebSearchAudit): Promise<void>;
  getResearchTaskSnapshot(id: string): {
    task: ResearchTaskRecord;
    message: ResearchMessageRecord;
    events: ResearchTaskEvent[];
    snapshotSeq: number;
  } | undefined;
  listResearchTaskEvents(taskId: string, afterId?: number): ResearchTaskEvent[];
  listResearchTaskEventsByTypes(taskId: string, eventTypes: readonly string[], afterId?: number): ResearchTaskEvent[];
  listRecoverableResearchTasks(): ResearchTaskRecord[];
  failInterruptedResearchTasks(): number;
  getResearchAttachment(id: string): ResearchAttachmentRecord | undefined;
  findResearchImportTaskByIdempotencyKey(sessionId: string, idempotencyKey: string): ResearchImportTaskRecord | undefined;
  listResearchAttachments(sessionId: string): ResearchAttachmentRecord[];
  getResearchImportTask(id: string): ResearchImportTaskRecord | undefined;
  listResearchImportTasks(sessionId: string): ResearchImportTaskRecord[];
  createResearchImport(attachment: ResearchAttachmentRecord, task: ResearchImportTaskRecord, objectKey: string): Promise<ResearchImportAccepted>;
  getResearchAttachmentObjectKey(id: string): string | undefined;
  listResearchAttachmentObjectKeys(): string[];
  deleteResearchAttachment(sessionId: string, attachmentId: string): Promise<boolean>;
  claimResearchImportTask(id: string): ResearchImportTaskRecord | undefined;
  updateResearchImportProgress(id: string, phase: ResearchImportTaskRecord["progress"]["phase"], completedUnits: number, totalUnits: number): Promise<void>;
  completeResearchImport(id: string, snapshot: ResearchContentSnapshotRecord): Promise<void>;
  failResearchImport(task: ResearchImportTaskRecord, error: ResearchImportError, retryable?: boolean): Promise<void>;
  cancelResearchImport(id: string): Promise<ResearchImportTaskRecord | undefined>;
  retryResearchImport(id: string): Promise<ResearchImportTaskRecord>;
  getResearchContentSnapshot(id: string): ResearchContentSnapshotRecord | undefined;
  getResearchImportTaskSnapshot(id: string): Extract<ResearchImportTaskEvent, { type: "snapshot" }> | undefined;
  listResearchImportTaskEvents(taskId: string, afterId?: number): ResearchImportTaskEvent[];
  listRecoverableResearchImportTasks(): ResearchImportTaskRecord[];
  failInterruptedResearchImportTasks(): number;
  getResearchSelection(id: string): ResearchSelectionRecord | undefined;
  listResearchSelections(sessionId: string): ResearchSelectionRecord[];
  findResearchSelectionByIdempotencyKey(sessionId: string, idempotencyKey: string): ResearchSelectionRecord | undefined;
  createResearchSelection(selection: ResearchSelectionRecord, idempotencyKey: string): Promise<ResearchSelectionAccepted>;
  saveResearchSelection(record: ResearchSelectionRecord): Promise<void>;
  getResearchBranch(id: string): ResearchBranchRecord | undefined;
  listResearchBranches(sessionId: string): ResearchBranchRecord[];
  findResearchBranchByCreationKey(sessionId: string, idempotencyKey: string): ResearchBranchRecord | undefined;
  createResearchBranch(session: ResearchSessionRecord, branch: ResearchBranchRecord, inputMessage: ResearchMessageRecord, outputMessage: ResearchMessageRecord, task: ResearchTaskRecord, composerPreferences?: ComposerPreferences): Promise<DeepResearchAccepted>;
  createOriginResearchSession(session: ResearchSessionRecord, inputMessage: ResearchMessageRecord, outputMessage: ResearchMessageRecord, task: ResearchTaskRecord, composerPreferences?: ComposerPreferences): Promise<DeepResearchAccepted>;
  getResearchLaterItem(id: string): ResearchLaterItemRecord | undefined;
  findResearchLaterItemByCreationKey(idempotencyKey: string): ResearchLaterItemRecord | undefined;
  listResearchLaterItems(status?: ResearchLaterItemStatus): ResearchLaterItemRecord[];
  createResearchLaterItem(item: ResearchLaterItemRecord, idempotencyKey: string): Promise<ResearchLaterItemRecord>;
  saveResearchLaterItem(record: ResearchLaterItemRecord): Promise<void>;
  deleteResearchLaterItem(id: string): Promise<boolean>;
  saveResearchGroundingResult(result: ResearchGroundingResult): Promise<void>;
  getResearchGroundingRun(id: string): ResearchGroundingRunRecord | undefined;
  listResearchGroundingRuns(taskId: string): ResearchGroundingRunRecord[];
  listResearchGroundingSources(runId: string): ResearchGroundingSourceRecord[];
  listResearchCitationsForMessages(messageIds: string[]): ResearchCitationRecord[];
  /** E2：切片写入与读取。replaceSlicesForMessage 原子替换单条消息的切片（#43 起为卡片骨架，不含正文副本）。 */
  replaceSlicesForMessage(messageId: string, slices: ResearchSliceRecord[], taskId?: string): Promise<void>;
  listSlicesByNode(nodeId: string): ResearchSliceRecord[];
  listSlicesByMessage(messageId: string): ResearchSliceRecord[];
  /** #35：正文版本与语义片段 CRUD（幂等；片段只存范围，不存内容副本）。 */
  createResearchBodyVersion(version: ResearchBodyVersionRecord): Promise<void>;
  createSemanticFragments(fragments: ResearchSemanticFragmentRecord[]): Promise<void>;
  getBodyVersion(id: string): ResearchBodyVersionRecord | undefined;
  getBodyVersionForMessage(messageId: string): ResearchBodyVersionRecord | undefined;
  listFragmentsByBodyVersion(bodyVersionId: string): ResearchSemanticFragmentRecord[];
  listFragmentsByMessage(messageId: string): ResearchSemanticFragmentRecord[];
  listFragmentsByNode(nodeId: string): ResearchSemanticFragmentRecord[];
  close?(): void;
  clearAllData(): Promise<void>;
  // ── Research Edge CRUD (D1) ──────────────────────────────────
  /** 幂等创建边：同一 (kind, fromNodeId, toNodeId) 不重复创建，返回已存在或新创建的记录。 */
  createResearchEdge(edge: ResearchEdgeRecord): Promise<ResearchEdgeRecord>;
  /** 查询与指定节点相连的所有活跃边（出边 + 入边）。 */
  listResearchEdgesByNode(nodeId: string): ResearchEdgeRecord[];
  /** 查询会话内全部活跃边（通过 session 的节点集合过滤）。 */
  listAllResearchEdges(): ResearchEdgeRecord[];
  /** 按 ID 获取单条边。 */
  getResearchEdge(id: string): ResearchEdgeRecord | undefined;
  listMemoryTaskIdsByNode(nodeId: string): string[];
}

/**
 * 最新 schema 迁移版本的唯一事实源。新增迁移时在 migrateSchema() 末尾追加
 * `if (version < N+1)` 版本块（块内写入对应 schema_migrations 行）并递增本常量；
 * 测试以此常量断言「打开/重放后数据库实际到达声明版本」，无需再手工同步多处硬编码断言。
 */
export const LATEST_SCHEMA_VERSION = 66;

function termEntitySourceKey(messageId: string, bodyVersionId: string, marker: TermMarker): string {
  return `${marker.markerKind === "insight" ? "insight-mention" : "mention"}:${messageId}:${bodyVersionId}:${marker.blockOrdinal}:${marker.startOffset}:${marker.endOffset}`;
}

type LegacyGeneratedBodyMigration = {
  content: string;
  rawToContentOffsets: Array<number | undefined>;
  mentions: Array<{ startOffset: number; endOffset: number; text: string; category: TermMarker["category"]; entityKey: string }>;
};

/** v50 专用的一次性适配器；只由迁移调用，运行时生成与读取路径不再识别正文控制协议。 */
function migrateLegacyGeneratedBody(raw: string): LegacyGeneratedBodyMigration {
  const token = /\[\[(concept|entity|abbreviation|notation):([A-Za-z0-9][A-Za-z0-9_-]{0,127}):([^\]\r\n]{1,400})\]\]|\[来源\d+\]/g;
  const rawToContentOffsets: Array<number | undefined> = new Array(raw.length + 1).fill(undefined);
  const mentions: LegacyGeneratedBodyMigration["mentions"] = [];
  let content = "";
  let cursor = 0;
  const copy = (start: number, end: number): void => {
    const cleanStart = content.length;
    content += raw.slice(start, end);
    for (let offset = start; offset <= end; offset += 1) rawToContentOffsets[offset] = cleanStart + offset - start;
  };
  for (const match of raw.matchAll(token)) {
    const start = match.index;
    copy(cursor, start);
    const cleanStart = content.length;
    if (match[1] && match[2] && match[3]) {
      const text = match[3].trim();
      content += text;
      mentions.push({
        startOffset: cleanStart,
        endOffset: cleanStart + text.length,
        text,
        category: match[1] as TermMarker["category"],
        entityKey: match[2],
      });
      rawToContentOffsets[start] = cleanStart;
      rawToContentOffsets[start + match[0].length] = content.length;
    } else {
      rawToContentOffsets[start] = cleanStart;
      rawToContentOffsets[start + match[0].length] = cleanStart;
    }
    cursor = start + match[0].length;
  }
  copy(cursor, raw.length);
  if (raw.length === 0) rawToContentOffsets[0] = 0;
  return { content, rawToContentOffsets, mentions };
}

function stableLegacySidecarHash(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function migratedTermMarker(
  messageId: string,
  content: string,
  absoluteStart: number,
  absoluteEnd: number,
  input: Pick<TermMarker, "text" | "category"> & { entityKey?: string; mentionId?: string; entityId?: string },
): TermMarker | undefined {
  if (absoluteStart < 0 || absoluteEnd <= absoluteStart || content.slice(absoluteStart, absoluteEnd) !== input.text) return undefined;
  const block = deriveMessageBlocks(content).find((candidate) =>
    absoluteStart >= candidate.startOffset && absoluteEnd <= candidate.startOffset + candidate.text.length,
  );
  if (!block) return undefined;
  const entityKey = input.entityKey ?? input.entityId ?? `${input.category}:${input.text}`;
  return {
    mentionId: input.mentionId ?? `mention:${stableLegacySidecarHash(`${messageId}:${absoluteStart}:${absoluteEnd}:${entityKey}`)}`,
    entityId: input.entityId ?? `entity:${stableLegacySidecarHash(`${messageId}:${entityKey}`)}`,
    text: input.text,
    blockOrdinal: block.ordinal,
    startOffset: absoluteStart - block.startOffset,
    endOffset: absoluteEnd - block.startOffset,
    category: input.category,
    location: {
      contentId: messageId,
      bodyVersionId: researchBodyVersionId(messageId, content),
      sourceRange: { startOffset: absoluteStart, endOffset: absoluteEnd },
      exact: input.text,
    },
  };
}

function directSourceIdsForConfirmedDraft(
  draft: ResearchFusionDraftVersionRecord,
  candidates: readonly ResearchCandidateSourceConnectionRecord[],
): Set<string> {
  if (draft.judgments?.length) {
    if (draft.judgments.some((judgment) => judgment.evidenceStatus !== "verified")) {
      throw new Error("Temporary fusion requires every active judgment to be verified");
    }
    return new Set(draft.judgments.flatMap((judgment) => judgment.sourceNodeIds));
  }
  // 历史草案没有判断 payload 时只保留其既有聚合核验边界；候选连接是唯一来源事实。
  return draft.evidenceStatus === "verified"
    ? new Set(candidates.map((candidate) => candidate.sourceNodeId))
    : new Set<string>();
}

function formalFusionTitle(body: string): string {
  const firstLine = body.split(/\r?\n/, 1)[0]?.replace(/\s+/g, " ").trim() ?? "";
  return firstLine.slice(0, RESEARCH_TITLE_MAX_CHARACTERS) || "融合成果";
}

function validateCitationCandidate(candidate: ResearchCitationCandidate): void {
  if (!Number.isSafeInteger(candidate.sourceOrdinal) || candidate.sourceOrdinal < 1) {
    throw new Error("Research citation candidate sourceOrdinal must be positive");
  }
  const hasStart = candidate.startOffset !== undefined;
  const hasEnd = candidate.endOffset !== undefined;
  if (hasStart !== hasEnd) throw new Error("Research citation candidate must provide both offsets or neither");
  if (hasStart && (!Number.isSafeInteger(candidate.startOffset) || !Number.isSafeInteger(candidate.endOffset)
    || candidate.startOffset! < 0 || candidate.endOffset! <= candidate.startOffset!)) {
    throw new Error("Research citation candidate range must be a non-empty UTF-16 range");
  }
}

// 同进程的服务对象与 SQLite 连接共享活动登记，数据库关闭即撤销对应连接的所有权。
const activeTermPreviewExecutions = new Map<string, { scope: string | symbol; connection: DatabaseSync }>();

export class SqliteStore implements ClewStore {
  memory!: MemoryRepository;
  private database?: DatabaseSync;
  private termPreviewScope: string | symbol = Symbol();
  constructor(private readonly filePath: string, private readonly credentialCodec?: { seal(value: string, identity: string): string; open(value: string, identity: string): string }) {}

  getDataFilePath(): string { return this.filePath; }

  async init(): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true });
    this.database = new DatabaseSync(this.filePath);
    if (this.filePath !== ":memory:" && this.filePath !== "") {
      const path = realpathSync(this.filePath);
      this.termPreviewScope = process.platform === "win32" ? path.toLowerCase() : path;
    }
    this.database.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA cache_size = -1000; PRAGMA mmap_size = 0;");
    this.createSchema();
    this.migrateSchema();
    this.memory = new MemoryRepository(this.database, this);
    this.memory.recover();
    this.invalidateInterruptedResearchSidecarRecords(new Date().toISOString());
    await this.migrateLegacyExternalServiceCredentials();
  }

  async saveModelCall(record: ModelCallRecord): Promise<void> {
    this.db().prepare("INSERT INTO model_calls (id, workflow_run_id, workflow_step_id, provider, model, purpose, prompt_version, status, input_tokens, output_tokens, cache_hit_tokens, estimated_cost_usd, latency_ms, retry_count, error_message, created_at, record_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(record.id, (record.workflowRunId ?? null), record.workflowStepId ?? null, record.provider, record.model, record.purpose, record.promptVersion,
        record.status, record.inputTokens, record.outputTokens, record.cacheHitTokens, record.estimatedCostUsd, record.latencyMs, record.retryCount,
        record.errorMessage ?? null, record.createdAt, JSON.stringify(record));
  }
  listModelCalls(workflowRunId?: string): ModelCallRecord[] {
    const sql = workflowRunId ? "SELECT record_json FROM model_calls WHERE workflow_run_id = ? ORDER BY created_at" : "SELECT record_json FROM model_calls ORDER BY created_at DESC";
    return workflowRunId ? this.listRecords<ModelCallRecord>(sql, workflowRunId) : this.listRecords<ModelCallRecord>(sql);
  }
  listModelCallsByWorkflowRunIds(workflowRunIds: readonly string[]): ModelCallRecord[] {
    const records = this.listByChunkedIds<ModelCallRecord>(
      workflowRunIds,
      (placeholders) => `SELECT record_json FROM model_calls WHERE workflow_run_id IN (${placeholders}) ORDER BY created_at DESC`,
    );
    if (records.length > 1) {
      records.sort((a, b) => (a.createdAt > b.createdAt ? -1 : a.createdAt < b.createdAt ? 1 : 0));
    }
    return records;
  }
  listMemoryTaskIdsByNode(nodeId: string): string[] {
    if (!nodeId) return [];
    return (this.db().prepare("SELECT id FROM memory_tasks WHERE node_id = ? ORDER BY rowid").all(nodeId) as Array<{ id: string }>)
      .map((row) => row.id);
  }
  listRunRecordRows(query: ObservabilityRecordQuery): ObservabilityRecordRow[] {
    const sourceTables: Array<{ source: ObservabilityRecordSource; operationType: string; table: string; operationColumn?: string; statusExpression?: string }> = [
      { source: "research", operationType: "research", table: "research_tasks" },
      { source: "import", operationType: "document_import", table: "research_import_tasks" },
      // 相似性核验记录只保存已完成的候选审计；pending 是记录形态，不是仍在运行的任务状态。
      { source: "fusion", operationType: "similarity_verification", table: "research_fusion_proposals", statusExpression: "'completed'" },
    ];
    const union = sourceTables.map(({ source, operationType, table, operationColumn, statusExpression }) =>
      `SELECT '${source}' AS source, ${operationColumn ? operationColumn : `'${operationType}'`} AS operation_type, id, ${statusExpression ?? "status"} AS status, created_at, record_json FROM ${table}`,
    ).join(" UNION ALL ");
    const where: string[] = [];
    const values: SQLInputValue[] = [];
    if (query.source) { where.push("source = ?"); values.push(query.source); }
    if (query.operationType) { where.push("operation_type = ?"); values.push(query.operationType); }
    if (query.statuses?.length) {
      where.push(`status IN (${query.statuses.map(() => "?").join(", ")})`);
      values.push(...query.statuses);
    }
    if (query.createdAfter) { where.push("created_at >= ?"); values.push(query.createdAfter); }
    if (query.createdBefore) { where.push("created_at < ?"); values.push(query.createdBefore); }
    if (query.before) {
      where.push("(created_at < ? OR (created_at = ? AND id < ?))");
      values.push(query.before.createdAt, query.before.createdAt, query.before.id);
    }
    const limit = Math.max(1, Math.min(51, Math.trunc(query.limit)));
    const rows = this.db().prepare(`SELECT source, operation_type, id, status, created_at, record_json FROM (${union})${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC, id DESC LIMIT ?`).all(...values, limit) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      source: row.source as ObservabilityRecordSource,
      operationType: row.operation_type as string,
      id: row.id as string,
      status: row.status as string,
      createdAt: row.created_at as string,
      recordJson: row.record_json as string,
    }));
  }
  getRunRecordRow(source: ObservabilityRecordSource, id: string): ObservabilityRecordRow | undefined {
    const sourceConfig = {
      research: { table: "research_tasks", operation: "'research'", status: "status" },
      import: { table: "research_import_tasks", operation: "'document_import'", status: "status" },
      fusion: { table: "research_fusion_proposals", operation: "'similarity_verification'", status: "'completed'" },
    }[source];
    const row = this.db().prepare(`SELECT ${sourceConfig.operation} AS operation_type, id, ${sourceConfig.status} AS status, created_at, record_json FROM ${sourceConfig.table} WHERE id = ?`).get(id) as Record<string, unknown> | undefined;
    return row ? { source, operationType: row.operation_type as string, id: row.id as string, status: row.status as string, createdAt: row.created_at as string, recordJson: row.record_json as string } : undefined;
  }
  listRunModelCallRows(workflowRunId: string): ObservabilityRelatedRow[] {
    return this.db().prepare("SELECT id, created_at AS createdAt, record_json AS recordJson FROM model_calls WHERE workflow_run_id = ? ORDER BY created_at, id").all(workflowRunId).map((row) => ({
      id: String(row.id ?? ""),
      createdAt: String(row.createdAt ?? ""),
      recordJson: String(row.recordJson ?? ""),
    }));
  }
  listRunGroundingRunRows(taskId: string): ObservabilityRelatedRow[] {
    return this.db().prepare("SELECT id, created_at AS createdAt, record_json AS recordJson FROM research_grounding_runs WHERE task_id = ? ORDER BY created_at, id").all(taskId).map((row) => ({
      id: String(row.id ?? ""),
      createdAt: String(row.createdAt ?? ""),
      recordJson: String(row.recordJson ?? ""),
    }));
  }
  listRunGroundingSourceRows(runId: string): ObservabilityRelatedRow[] {
    return this.db().prepare("SELECT id, created_at AS createdAt, record_json AS recordJson FROM research_grounding_sources WHERE run_id = ? ORDER BY created_at, id").all(runId).map((row) => ({
      id: String(row.id ?? ""),
      createdAt: String(row.createdAt ?? ""),
      recordJson: String(row.recordJson ?? ""),
    }));
  }

  close(): void {
    for (const [executionId, active] of activeTermPreviewExecutions) {
      if (active.connection === this.database) activeTermPreviewExecutions.delete(executionId);
    }
    this.database?.close();
    this.database = undefined;
  }

  async clearAllData(): Promise<void> {
    this.transaction(() => {
      this.db().exec("DELETE FROM memory_origins; DELETE FROM memory_knowledge; DELETE FROM memory_tasks");
      // #67 搜索单元是正文的可再生派生层。先删 FTS 再删其 rowid 对应的向量单元，
      // 让清空研究数据不会遗留可搜索的已删除内容；模型安装和已选档位属于本机配置，
      // 与既有 provider 配置一样保留。
      this.db().exec("DELETE FROM semantic_search_units_fts");
      this.db().exec("DELETE FROM semantic_search_units");
      this.db().exec("DELETE FROM semantic_search_tasks");
      this.db().exec("DELETE FROM semantic_search_index_generations");
      // 语义片段引用正文版本，正文版本与切片引用消息/节点：这些是最下游引用方（不被任何表
      // 引用），必须在删除 nodes/messages/selections 之前先删，避免外键约束失败。
      this.db().exec("DELETE FROM research_sidecar_records");
      this.db().exec("DELETE FROM research_term_marker_tasks");
      this.db().exec("DELETE FROM research_term_entities");
      this.db().exec("DELETE FROM research_semantic_fragments");
      this.db().exec("DELETE FROM research_body_versions");
      this.db().exec("DELETE FROM research_slices");
      this.db().exec("DELETE FROM research_message_process_steps");
      this.db().exec("DELETE FROM settings WHERE key LIKE 'node_preamble:%' OR key LIKE 'fork_request:%' OR key LIKE 'explicit_child_request:%' OR key LIKE 'direct_chat_request:%'");
      this.db().exec("DELETE FROM research_import_task_events");
      this.db().exec("DELETE FROM research_content_snapshots");
      this.db().exec("DELETE FROM research_import_tasks");
      this.db().exec("DELETE FROM research_attachments");
      this.db().exec("DELETE FROM research_term_preview_events");
      this.db().exec("DELETE FROM research_term_previews");
      this.db().exec("DELETE FROM research_branches");
      this.db().exec("DELETE FROM research_confirmed_fusion_snapshots");
      this.db().exec("DELETE FROM research_temporary_fusion_nodes");
      this.db().exec("DELETE FROM research_association_hints");
      // research_nodes 自引用且外键指向 research_selections，先删子节点再删全部，
      // 并在删除 research_selections 之前完成，避免外键约束失败。
      // research_edges 外键指向 research_nodes，必须在删节点前删边。
      this.db().exec("DELETE FROM research_edges");
      this.db().exec("DELETE FROM research_nodes WHERE parent_node_id IS NOT NULL");
      this.db().exec("DELETE FROM research_nodes");
      this.db().exec("DELETE FROM research_later_items");
      this.db().exec("DELETE FROM research_selections");
      this.db().exec("DELETE FROM research_grounding_sources");
      this.db().exec("DELETE FROM research_grounding_runs");
      this.db().exec("DELETE FROM research_task_events");
      this.db().exec("DELETE FROM research_tasks");
      this.db().exec("DELETE FROM research_messages");
      this.db().exec("DELETE FROM research_sessions");
      this.db().exec("DELETE FROM projects");
      this.db().exec("DELETE FROM research_nodes");
      this.db().exec("DELETE FROM model_calls");
      // 供应商凭证由独立凭证边界保留，因此 Profile、路由和 AI 授权保持一致。
      this.db().exec("DELETE FROM settings WHERE key NOT IN ('ai_consent', 'ai_configured')");
      // provider_credentials、provider_profiles 与 model_purpose_routes 一起保留，确保清空数据后 AI 配置仍可用。
    });
  }

  getSetting(key: string) { return (this.db().prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | undefined)?.value; }
  getProviderProfile(id: string) {
    const profile = this.getRecord<ProviderProfile & { thinkingEnabled?: unknown }>("SELECT record_json FROM provider_profiles WHERE id = ?", id);
    if (!profile) return undefined;
    const { thinkingEnabled: _legacyThinking, ...current } = profile;
    return current;
  }
  listProviderProfiles() {
    return this.listRecords<ProviderProfile & { thinkingEnabled?: unknown }>("SELECT record_json FROM provider_profiles ORDER BY updated_at DESC")
      .map(({ thinkingEnabled: _legacyThinking, ...current }) => current);
  }
  async saveProviderProfile(profile: ProviderProfile) {
    this.persistProviderProfile(profile);
  }
  private persistProviderProfile(profile: ProviderProfile): void {
    const { thinkingEnabled: _legacyThinking, ...current } = profile as ProviderProfile & { thinkingEnabled?: unknown };
    this.db().prepare("INSERT INTO provider_profiles (id, provider_id, enabled, created_at, updated_at, record_json) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET provider_id=excluded.provider_id, enabled=excluded.enabled, updated_at=excluded.updated_at, record_json=excluded.record_json")
      .run(current.id, current.providerId, current.enabled ? 1 : 0, current.createdAt, current.updatedAt, JSON.stringify(current));
  }
  async deleteProviderProfile(id: string): Promise<boolean> {
    let deleted = false;
    this.transaction(() => {
      this.db().prepare("DELETE FROM provider_credentials WHERE id = ?").run(id);
      this.db().prepare("DELETE FROM model_purpose_routes WHERE profile_id = ?").run(id);
      const result = this.db().prepare("DELETE FROM provider_profiles WHERE id = ?").run(id);
      deleted = result.changes === 1;
    });
    return deleted;
  }
  getProviderCredential(id: string): string | undefined {
    const value = (this.db().prepare("SELECT api_key FROM provider_credentials WHERE id = ?").get(id) as { api_key: string } | undefined)?.api_key;
    return value && this.credentialCodec ? this.credentialCodec.open(value, `provider:${id}`) : value;
  }
  async saveProviderCredential(id: string, apiKey: string): Promise<void> {
    this.persistProviderCredential(id, apiKey);
  }
  private persistProviderCredential(id: string, apiKey: string): void {
    this.db().prepare("INSERT INTO provider_credentials (id, api_key, updated_at) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET api_key=excluded.api_key, updated_at=excluded.updated_at")
      .run(id, this.credentialCodec?.seal(apiKey, `provider:${id}`) ?? apiKey, new Date().toISOString());
  }
  /** Profile version and encrypted credential become visible together. */
  replaceProviderCredential(profile: ProviderProfile, apiKey: string | undefined): void {
    this.transaction(() => {
      this.persistProviderProfile(profile);
      if (apiKey !== undefined) this.persistProviderCredential(profile.id, apiKey);
      else this.db().prepare("DELETE FROM provider_credentials WHERE id=?").run(profile.id);
    });
  }
  async deleteProviderCredential(id: string): Promise<void> {
    this.db().prepare("DELETE FROM provider_credentials WHERE id = ?").run(id);
  }
  getExternalServiceCredential(service: string): string | undefined {
    const value = (this.db().prepare("SELECT api_key FROM external_service_credentials WHERE service = ?").get(service) as { api_key: string } | undefined)?.api_key;
    return value && this.credentialCodec ? this.credentialCodec.open(value, `external:${service}`) : value;
  }
  async saveExternalServiceCredential(service: string, apiKey: string): Promise<void> {
    this.transaction(() => {
      this.db().prepare("INSERT INTO external_service_credentials (service, api_key, updated_at) VALUES (?, ?, ?) ON CONFLICT(service) DO UPDATE SET api_key=excluded.api_key, updated_at=excluded.updated_at")
        .run(service, this.credentialCodec?.seal(apiKey, `external:${service}`) ?? apiKey, new Date().toISOString());
      this.advanceExternalServiceVersion(service);
    });
  }
  async deleteExternalServiceCredential(service: string): Promise<void> {
    this.transaction(() => { this.db().prepare("DELETE FROM external_service_credentials WHERE service = ?").run(service); this.advanceExternalServiceVersion(service); });
  }
  getExternalServiceCredentialVersion(service: string): number { return Number(this.getSetting(`external_connection_version:${service}`) ?? 0); }
  private advanceExternalServiceVersion(service: string): void {
    this.db().prepare("INSERT INTO settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
      .run(`external_connection_version:${service}`, String(this.getExternalServiceCredentialVersion(service) + 1));
  }
  listModelPurposeRoutes(): ModelPurposeRoute[] {
    return (this.db().prepare("SELECT purpose, profile_id, model_id FROM model_purpose_routes ORDER BY purpose").all() as Array<{ purpose: string; profile_id: string; model_id: string | null }>)
      .map((row) => ({ purpose: row.purpose as ModelPurpose, profileId: row.profile_id, ...(row.model_id ? { modelId: row.model_id } : {}) }));
  }
  async setModelPurposeRoute(purpose: ModelPurpose, profileId: string, modelId?: string): Promise<void> {
    this.db().prepare("INSERT INTO model_purpose_routes (purpose, profile_id, model_id, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(purpose) DO UPDATE SET profile_id=excluded.profile_id, model_id=excluded.model_id, updated_at=excluded.updated_at")
      .run(purpose, profileId, modelId ?? null, new Date().toISOString());
  }
  async clearModelPurposeRoute(purpose: ModelPurpose): Promise<void> {
    this.db().prepare("DELETE FROM model_purpose_routes WHERE purpose = ?").run(purpose);
  }

  saveTranslationRouting(profileId: string | null, modelId: string | undefined, thinking: string, initializeOnly = false): void {
    this.transaction(() => {
      if (initializeOnly && (this.getSetting("translation_route_initialized") || this.listModelPurposeRoutes().some(route => route.purpose === "translation"))) return;
      if (profileId) this.db().prepare("INSERT INTO model_purpose_routes(purpose,profile_id,model_id,updated_at) VALUES ('translation',?,?,?) ON CONFLICT(purpose) DO UPDATE SET profile_id=excluded.profile_id,model_id=excluded.model_id,updated_at=excluded.updated_at").run(profileId, modelId ?? null, new Date().toISOString());
      else this.db().prepare("DELETE FROM model_purpose_routes WHERE purpose='translation'").run();
      for (const [key, value] of [["translation_thinking", thinking], ["translation_route_initialized", "true"]]) this.db().prepare("INSERT INTO settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(key, value);
    });
  }

  async saveSetting(key: string, value: string) { this.db().prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(key, value); }

  async saveClientToken(id: string, name: string, tokenHash: string, createdAt: string): Promise<void> {
    this.db().prepare("INSERT OR REPLACE INTO paired_clients (id, name, token_hash, created_at) VALUES (?, ?, ?, ?)")
      .run(id, name, tokenHash, createdAt);
  }

  hasClientToken(tokenHash: string): boolean {
    return Boolean(this.db().prepare("SELECT 1 AS present FROM paired_clients WHERE token_hash = ?").get(tokenHash));
  }

  async saveResearchSession(record: ResearchSessionRecord): Promise<void> {
    this.db().prepare(`INSERT INTO research_sessions (id, status, created_at, updated_at, project_id, is_favorite, record_json)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET status=excluded.status, updated_at=excluded.updated_at, project_id=excluded.project_id, is_favorite=excluded.is_favorite, record_json=excluded.record_json`)
      .run(record.id, record.status, record.createdAt, record.updatedAt, record.projectId ?? null, record.isFavorite ? 1 : 0, JSON.stringify(record));
  }

  findResearchSessionByCreationKey(idempotencyKey: string): ResearchSessionRecord | undefined {
    return this.getRecord<ResearchSessionRecord>("SELECT record_json FROM research_sessions WHERE creation_idempotency_key = ?", idempotencyKey);
  }
  async createResearchSession(record: ResearchSessionRecord, idempotencyKey: string, knowledgeOriginId?: string, composerPreferences?: ComposerPreferences): Promise<ResearchSessionRecord> {
    let created: ResearchSessionRecord | undefined;
    this.transaction(() => {
      const existing = this.getRecord<ResearchSessionRecord>(
        "SELECT record_json FROM research_sessions WHERE creation_idempotency_key = ?",
        idempotencyKey,
      );
      if (existing) {
        created = existing;
        return;
      }
      this.insertSessionRoot(record, {
        id: record.id,
        sessionId: record.id,
        ...(composerPreferences ? { composerPreferences } : {}),
        status: "active",
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
      }, idempotencyKey);
      if (knowledgeOriginId) {
        const unit = this.memory.get(knowledgeOriginId);
        if (!unit || unit.status !== "active") throw new Error("Knowledge is unavailable");
        this.db().prepare("INSERT INTO memory_origins (session_id, knowledge_id, request_key) VALUES (?, ?, ?)").run(record.id, knowledgeOriginId, idempotencyKey);
        // The explicit "start conversation" action and saved summary form its opening turn.
        // Persist them with the root and provenance so retries cannot leave a partial conversation.
        const inputMessage: ResearchMessageRecord = {
          id: randomUUID(), sessionId: record.id, nodeId: record.id, role: "user",
          content: `从已掌握的知识「${unit.title}」继续学习。`, status: "completed", createdAt: record.createdAt, updatedAt: record.createdAt,
        };
        const outputMessage: ResearchMessageRecord = {
          id: randomUUID(), sessionId: record.id, nodeId: record.id, role: "assistant",
          content: unit.summary, status: "completed", createdAt: record.createdAt, updatedAt: record.createdAt,
        };
        this.insertResearchMessage(inputMessage);
        this.insertResearchMessage(outputMessage);
        this.insertResearchTask({
          id: randomUUID(), sessionId: record.id, nodeId: record.id,
          inputMessageId: inputMessage.id, outputMessageId: outputMessage.id, idempotencyKey,
          status: "completed", retryable: false, promptVersion: KNOWLEDGE_ORIGIN_TASK_VERSION, generationAttempt: 1,
          webSearchMode: "off", createdAt: record.createdAt, updatedAt: record.createdAt, completedAt: record.createdAt,
        });
      }
      created = record;
    });
    if (!created) throw new Error("Research session was not persisted");
    return created;
  }

  getResearchSession(id: string): ResearchSessionRecord | undefined {
    const row = this.db().prepare(`
      SELECT s.record_json, d.id AS document_id
      FROM research_sessions s
      LEFT JOIN research_documents d ON d.session_id = s.id
      WHERE s.id = ?
    `).get(id) as { record_json: string; document_id: string | null } | undefined;
    if (!row) return undefined;
    const record = JSON.parse(row.record_json) as ResearchSessionRecord;
    return row.document_id ? { ...record, documentId: row.document_id } : record;
  }

  private insertSessionRoot(session: ResearchSessionRecord, root: ResearchNodeRecord, key: string): void {
    const normalizedRoot: ResearchNodeRecord = { ...root, nodeKind: resolveResearchNodeKind(root) };
    this.db().prepare("INSERT INTO research_sessions (id, status, created_at, updated_at, creation_idempotency_key, project_id, is_favorite, record_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(session.id, session.status, session.createdAt, session.updatedAt, key, session.projectId ?? null, session.isFavorite ? 1 : 0, JSON.stringify(session));
    this.db().prepare("INSERT INTO research_nodes (id, session_id, node_kind, status, created_at, updated_at, creation_idempotency_key, record_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(normalizedRoot.id, normalizedRoot.sessionId, normalizedRoot.nodeKind!, normalizedRoot.status, normalizedRoot.createdAt, normalizedRoot.updatedAt, key, JSON.stringify(normalizedRoot));
  }

  async updateResearchSessionTitle(sessionId: string, title: string): Promise<ResearchSessionRecord | undefined> {
    const session = this.getResearchSession(sessionId);
    if (!session) return undefined;
    const normalized = title.trim();
    if (!normalized || normalized.length > RESEARCH_TITLE_MAX_CHARACTERS) throw new Error("Research session title must contain 1-40 characters");
    const updated: ResearchSessionRecord = { ...session, title: normalized, updatedAt: new Date().toISOString() };
    this.db().prepare("UPDATE research_sessions SET updated_at = ?, record_json = ? WHERE id = ?")
      .run(updated.updatedAt, JSON.stringify(updated), sessionId);
    return updated;
  }

  listResearchSessions(): ResearchSessionRecord[] {
    // 回收站（trashedAt 置位）会话不进入活跃列表；回收站查询走 listTrashedResearchSessions。
    const rows = this.db().prepare(`
      SELECT s.record_json, d.id AS document_id
      FROM research_sessions s
      LEFT JOIN research_documents d ON d.session_id = s.id
      WHERE json_extract(s.record_json, '$.trashedAt') IS NULL
      ORDER BY s.updated_at DESC, s.created_at DESC
    `).all() as Array<{ record_json: string; document_id: string | null }>;
    return rows.map((row) => {
      const record = JSON.parse(row.record_json) as ResearchSessionRecord;
      return row.document_id ? { ...record, documentId: row.document_id } : record;
    });
  }

  listTrashedResearchSessions(): ResearchSessionRecord[] {
    return this.listRecords<ResearchSessionRecord>(
      "SELECT record_json FROM research_sessions WHERE json_extract(record_json, '$.trashedAt') IS NOT NULL ORDER BY json_extract(record_json, '$.trashedAt') DESC",
    );
  }

  async updateResearchSession(
    sessionId: string,
    patch: { title?: string; projectId?: string | null; status?: "active" | "archived"; isFavorite?: boolean },
  ): Promise<ResearchSessionRecord | undefined> {
    const session = this.getResearchSession(sessionId);
    if (!session) return undefined;
    const updated: ResearchSessionRecord = { ...session, updatedAt: new Date().toISOString() };
    if (patch.title !== undefined) {
      const normalized = patch.title.trim();
      if (!normalized || normalized.length > RESEARCH_TITLE_MAX_CHARACTERS) throw new Error("Research session title must contain 1-40 characters");
      updated.title = normalized;
      // 用户显式改名后自动标题（确定性派生与模型提炼）永久让位。
      updated.titleEdited = true;
    }
    if (patch.projectId !== undefined) updated.projectId = patch.projectId ?? undefined;
    if (patch.status !== undefined) updated.status = patch.status;
    if (patch.isFavorite !== undefined) updated.isFavorite = patch.isFavorite;
    this.db().prepare("UPDATE research_sessions SET status = ?, updated_at = ?, project_id = ?, is_favorite = ?, record_json = ? WHERE id = ?")
      .run(updated.status, updated.updatedAt, updated.projectId ?? null, updated.isFavorite ? 1 : 0, JSON.stringify(updated), sessionId);
    return updated;
  }

  async trashResearchSession(id: string, trashedAt: string): Promise<boolean> {
    const session = this.getResearchSession(id);
    if (!session || (session as ResearchSessionRecord & { trashedAt?: string }).trashedAt) return false;
    const record = { ...session, trashedAt };
    this.transaction(() => {
      // 回收站不应继续通过关键词或向量暴露其正文。恢复后由搜索 reconcile 重建，
      // 不保留可能对应旧正文版本的派生向量。
      this.db().prepare(`
        UPDATE semantic_search_index_generations
        SET source_key = CASE WHEN source_key LIKE 'invalidated:%' THEN source_key ELSE 'invalidated:' || source_key END
        WHERE id IN (SELECT DISTINCT generation_id FROM semantic_search_units WHERE session_id = ?)
      `).run(id);
      this.db().prepare("DELETE FROM semantic_search_units_fts WHERE rowid IN (SELECT rowid FROM semantic_search_units WHERE session_id = ?)").run(id);
      this.db().prepare("DELETE FROM semantic_search_units WHERE session_id = ?").run(id);
      this.updateCandidateSourceHealthForSession(id, "temporarily-unavailable");
      this.db().prepare("UPDATE research_sessions SET updated_at = ?, record_json = ? WHERE id = ?")
        .run(trashedAt, JSON.stringify(record), id);
      // 撤销在途抽取的保存资格；保留已保存标记。快速恢复也不能接受回收前的迟到响应。
      const runningMarkers = this.listRecords<ResearchTermMarkerTaskRecord>(
        "SELECT record_json FROM research_term_marker_tasks WHERE session_id = ? AND status = 'running'", id);
      for (const task of runningMarkers) {
        const frozen: ResearchTermMarkerTaskRecord = { ...task, status: "queued", retryable: false,
          startedAt: undefined, completedAt: undefined, error: undefined, updatedAt: trashedAt };
        this.db().prepare("UPDATE research_term_marker_tasks SET status = 'queued', updated_at = ?, record_json = ? WHERE id = ?")
          .run(trashedAt, JSON.stringify(frozen), task.id);
      }
    });
    return true;
  }

  async restoreResearchSession(id: string): Promise<boolean> {
    const session = this.getResearchSession(id);
    if (!session || !(session as ResearchSessionRecord & { trashedAt?: string }).trashedAt) return false;
    const record: ResearchSessionRecord = { ...session };
    delete (record as ResearchSessionRecord & { trashedAt?: string }).trashedAt;
    const now = new Date().toISOString();
    record.updatedAt = now;
    this.transaction(() => {
      this.updateCandidateSourceHealthForSession(id, "available");
      this.db().prepare("UPDATE research_sessions SET updated_at = ?, record_json = ? WHERE id = ?")
        .run(now, JSON.stringify(record), id);
    });
    return true;
  }

  /**
   * 候选来源连接只保存稳定身份、版本和片段定位。会话生命周期变化时同步健康状态，
   * 不复制来源标题、正文或摘录；调用方必须已经处于同一 SQLite 事务内。
   */
  private updateCandidateSourceHealthForSession(sessionId: string, sourceHealth: ResearchSourceHealth): void {
    const sources = this.listRecords<ResearchCandidateSourceConnectionRecord>(`
      SELECT connection.record_json
      FROM research_candidate_source_connections AS connection
      JOIN research_nodes AS node ON node.id = connection.source_node_id
      WHERE node.session_id = ?
    `, sessionId);
    const update = this.db().prepare(`
      UPDATE research_candidate_source_connections
      SET source_health = ?, record_json = ?
      WHERE id = ?
    `);
    for (const source of sources) {
      if (source.sourceHealth === sourceHealth) continue;
      const updated = { ...source, sourceHealth };
      update.run(updated.sourceHealth, JSON.stringify(updated), updated.id);
    }
  }

  async deleteResearchSession(id: string): Promise<boolean> {
    if (!this.getResearchSession(id)) return false;
    // 级联删除：单事务内按依赖顺序清理会话整棵节点树（改编自 clearAllData 权威顺序）。
    // FK 无 ON DELETE CASCADE（除声明 CASCADE 的表），须先删最下游引用方。
    this.transaction(() => {
      const del = (sql: string, ...values: SQLInputValue[]) => {
        this.db().prepare(sql).run(...values);
      };
      const NODE_SCOPE = "SELECT id FROM research_nodes WHERE session_id = ?";
      const MESSAGE_SCOPE = "SELECT id FROM research_messages WHERE session_id = ?";
      del(`DELETE FROM settings
        WHERE key IN (SELECT 'node_context:' || id FROM research_nodes WHERE session_id = ?)
          OR key IN (SELECT 'node_context_input:' || id FROM research_nodes WHERE session_id = ?)
          OR key IN (SELECT 'node_title_named:' || id FROM research_nodes WHERE session_id = ?)
          OR key IN (SELECT 'node_context_title:' || id FROM research_messages WHERE session_id = ?)`, id, id, id, id);
      const childRequestPrefix = `explicit_child_request:${id}:`;
      del("DELETE FROM settings WHERE key GLOB 'direct_chat_request:*' AND json_extract(value, '$.sessionId') = ?", id);
      del("DELETE FROM settings WHERE substr(key, 1, ?) = ?", childRequestPrefix.length, childRequestPrefix);
      del(`
        UPDATE semantic_search_index_generations
        SET source_key = CASE WHEN source_key LIKE 'invalidated:%' THEN source_key ELSE 'invalidated:' || source_key END
        WHERE id IN (SELECT DISTINCT generation_id FROM semantic_search_units WHERE session_id = ?)
      `, id);
      del("DELETE FROM semantic_search_units_fts WHERE rowid IN (SELECT rowid FROM semantic_search_units WHERE session_id = ?)", id);
      del("DELETE FROM semantic_search_units WHERE session_id = ?", id);
      // 连接只保存稳定身份和定位键；删除来源前标记缺失，不能保留正文副本。
      this.updateCandidateSourceHealthForSession(id, "deleted");
      del("DELETE FROM research_sidecar_records WHERE session_id = ?", id);
      del("DELETE FROM research_term_marker_tasks WHERE session_id = ?", id);
      del(`DELETE FROM research_semantic_fragments WHERE node_id IN (${NODE_SCOPE}) OR message_id IN (${MESSAGE_SCOPE})`, id, id);
      del(`DELETE FROM research_body_versions WHERE node_id IN (${NODE_SCOPE}) OR message_id IN (${MESSAGE_SCOPE})`, id, id);
      del(`DELETE FROM research_slices WHERE node_id IN (${NODE_SCOPE}) OR message_id IN (${MESSAGE_SCOPE})`, id, id);
      del(`DELETE FROM research_message_process_steps WHERE message_id IN (${MESSAGE_SCOPE})`, id);
      del(`DELETE FROM settings WHERE key IN (SELECT 'node_preamble:' || id FROM research_nodes WHERE session_id = ?) OR key LIKE ? OR key LIKE ?`, id, `fork_request:${id}:%`, `explicit_child_request:${id}:%`);
      del(`DELETE FROM research_citations WHERE message_id IN (${MESSAGE_SCOPE})`, id);
      del("DELETE FROM research_grounding_sources WHERE run_id IN (SELECT id FROM research_grounding_runs WHERE session_id = ?)", id);
      del("DELETE FROM research_grounding_runs WHERE session_id = ?", id);
      del("DELETE FROM research_task_events WHERE task_id IN (SELECT id FROM research_tasks WHERE session_id = ?)", id);
      del("DELETE FROM material_research_runs WHERE task_id IN (SELECT id FROM research_tasks WHERE session_id = ?)", id);
      del("DELETE FROM research_import_task_events WHERE task_id IN (SELECT id FROM research_import_tasks WHERE session_id = ?)", id);
      del("DELETE FROM research_term_preview_events WHERE preview_id IN (SELECT id FROM research_term_previews WHERE session_id = ?)", id);
      del("DELETE FROM research_term_previews WHERE session_id = ?", id);
      del(`DELETE FROM research_association_hints WHERE anchor_node_id IN (${NODE_SCOPE}) OR related_node_id IN (${NODE_SCOPE})`, id, id);
      del(`DELETE FROM memory_tasks WHERE node_id IN (${NODE_SCOPE})`, id);
      del(`DELETE FROM research_fusion_proposals WHERE lo_node_id IN (${NODE_SCOPE}) OR hi_node_id IN (${NODE_SCOPE})`, id, id);
      // 只有已确认融合的直接来源边可在来源永久删除后保留：它只携带稳定 ID，
      // 健康状态由确认快照与来源连接投影为 deleted，绝不回读正文。删除融合成果
      // 本身时仍清理其入边，避免留下指向已删成果的关系。
      del(`DELETE FROM research_edges
        WHERE (from_node_id IN (${NODE_SCOPE}) OR to_node_id IN (${NODE_SCOPE}))
          AND NOT (
            kind = 'fused-from'
            AND from_node_id IN (${NODE_SCOPE})
            AND to_node_id NOT IN (${NODE_SCOPE})
          )`, id, id, id);
      del("DELETE FROM research_import_tasks WHERE session_id = ?", id);
      del("DELETE FROM research_content_snapshots WHERE session_id = ?", id);
      del("DELETE FROM research_attachments WHERE session_id = ?", id);
      del("DELETE FROM research_branches WHERE session_id = ?", id);
      del("DELETE FROM research_later_items WHERE session_id = ?", id);
      // 节点引用选区（origin_selection_id），须先删节点再删选区。
      del("DELETE FROM research_nodes WHERE session_id = ?", id);
      del("DELETE FROM research_selections WHERE session_id = ?", id);
      // 任务引用消息（input/output_message_id），须先删任务再删消息。
      del("DELETE FROM research_tasks WHERE session_id = ?", id);
      del("DELETE FROM research_messages WHERE session_id = ?", id);
      del("DELETE FROM research_sessions WHERE id = ?", id);
    });
    return true;
  }

  async createProject(record: ProjectRecord, idempotencyKey: string): Promise<ProjectRecord> {
    let created: ProjectRecord | undefined;
    this.transaction(() => {
      const existing = this.getRecord<ProjectRecord>(
        "SELECT record_json FROM projects WHERE creation_idempotency_key = ?",
        idempotencyKey,
      );
      if (existing) {
        created = existing;
        return;
      }
      // Project creation owns color allocation: callers cannot bypass the
      // least-used-role invariant by pre-filling a role outside this transaction.
      const assigned: ProjectRecord = { ...record, colorRole: nextProjectColorRole(this.listProjects()) };
      this.db().prepare("INSERT INTO projects (id, created_at, updated_at, creation_idempotency_key, record_json) VALUES (?, ?, ?, ?, ?)")
        .run(assigned.id, assigned.createdAt, assigned.updatedAt, idempotencyKey, JSON.stringify(assigned));
      created = assigned;
    });
    if (!created) throw new Error("Project was not persisted");
    return created;
  }

  getProject(id: string): ProjectRecord | undefined {
    return this.getRecord<ProjectRecord>("SELECT record_json FROM projects WHERE id = ?", id);
  }

  listProjects(): ProjectRecord[] {
    return this.listRecords<ProjectRecord>("SELECT record_json FROM projects ORDER BY updated_at DESC, created_at DESC");
  }

  async renameProject(id: string, name: string): Promise<ProjectRecord | undefined> {
    const project = this.getProject(id);
    if (!project) return undefined;
    const normalized = name.trim();
    if (!normalized || normalized.length > RESEARCH_TITLE_MAX_CHARACTERS) throw new Error("Project name must contain 1-40 characters");
    const updated: ProjectRecord = { ...project, name: normalized, updatedAt: new Date().toISOString() };
    this.db().prepare("UPDATE projects SET updated_at = ?, record_json = ? WHERE id = ?")
      .run(updated.updatedAt, JSON.stringify(updated), id);
    return updated;
  }

  async deleteProject(id: string): Promise<boolean> {
    if (!this.getProject(id)) return false;
    // 删除项目不删会话：同一事务内先将其下会话移回未分类，再删项目行。
    // record_json 同步移除 projectId（getResearchSession 以 record_json 为事实来源）。
    this.transaction(() => {
      this.db().prepare("UPDATE research_sessions SET project_id = NULL, record_json = json_remove(record_json, '$.projectId') WHERE project_id = ?").run(id);
      this.db().prepare("DELETE FROM projects WHERE id = ?").run(id);
    });
    return true;
  }

  async createResearchNode(node: ResearchNodeRecord, idempotencyKey: string): Promise<ResearchNodeRecord> {
    let created: ResearchNodeRecord | undefined;
    this.transaction(() => {
      const existing = this.getRecord<ResearchNodeRecord>(
        "SELECT record_json FROM research_nodes WHERE session_id = ? AND creation_idempotency_key = ?",
        node.sessionId, idempotencyKey,
      );
      if (existing) {
        created = withComposerPreferences(existing);
        return;
      }
      const normalized: ResearchNodeRecord = { ...node, nodeKind: resolveResearchNodeKind(node) };
      this.db().prepare(`INSERT INTO research_nodes (id, session_id, parent_node_id, node_kind, origin_selection_id, status, created_at, updated_at, creation_idempotency_key, record_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(normalized.id, normalized.sessionId, normalized.parentNodeId ?? null, normalized.nodeKind!, normalized.originSelectionId ?? null, normalized.status, normalized.createdAt, normalized.updatedAt, idempotencyKey, JSON.stringify(normalized));
      created = withComposerPreferences(normalized);
    });
    if (!created) throw new Error("Research node was not persisted");
    return created;
  }

  getResearchNode(id: string): ResearchNodeRecord | undefined {
    const node = this.getRecord<ResearchNodeRecord>("SELECT record_json FROM research_nodes WHERE id = ?", id);
    return node ? withComposerPreferences(node) : undefined;
  }

  findResearchNodeByCreationKey(sessionId: string, idempotencyKey: string): ResearchNodeRecord | undefined {
    const node = this.getRecord<ResearchNodeRecord>(
      "SELECT record_json FROM research_nodes WHERE session_id = ? AND creation_idempotency_key = ?",
      sessionId, idempotencyKey,
    );
    return node ? withComposerPreferences(node) : undefined;
  }

  async updateResearchNodeDisplayName(nodeId: string, displayName: string): Promise<ResearchNodeRecord | undefined> {
    const node = this.getResearchNode(nodeId);
    if (!node) return undefined;
    const normalized = displayName.trim();
    if (!normalized) throw new Error("Research node display name must not be empty");
    const updated: ResearchNodeRecord = { ...node, displayName: normalized, updatedAt: new Date().toISOString() };
    this.db().prepare("UPDATE research_nodes SET display_name = ?, updated_at = ?, record_json = ? WHERE id = ?")
      .run(normalized, updated.updatedAt, JSON.stringify(updated), nodeId);
    return updated;
  }

  async updateResearchNodeComposerPreferences(nodeId: string, preferences: ComposerPreferences): Promise<ResearchNodeRecord | undefined> {
    const node = this.getResearchNode(nodeId);
    if (!node) return undefined;
    const updated: ResearchNodeRecord = {
      ...node,
      composerPreferences: { ...preferences },
      updatedAt: new Date().toISOString(),
    };
    this.db().prepare("UPDATE research_nodes SET updated_at = ?, record_json = ? WHERE id = ?")
      .run(updated.updatedAt, JSON.stringify(updated), nodeId);
    return updated;
  }

  listResearchNodes(sessionId: string): ResearchNodeRecord[] {
    return this.listRecords<ResearchNodeRecord>("SELECT record_json FROM research_nodes WHERE session_id = ? ORDER BY updated_at DESC, created_at DESC", sessionId).map(withComposerPreferences);
  }

  listAllResearchNodes(): ResearchNodeRecord[] {
    return this.listRecords<ResearchNodeRecord>(`
      SELECT n.record_json
      FROM research_nodes n
      INNER JOIN research_sessions s ON s.id = n.session_id
      WHERE json_extract(s.record_json, '$.trashedAt') IS NULL
      ORDER BY n.updated_at DESC, n.created_at DESC, n.id
    `).map(withComposerPreferences);
  }

  listChildNodes(parentNodeId: string): ResearchNodeRecord[] {
    return this.listRecords<ResearchNodeRecord>("SELECT record_json FROM research_nodes WHERE parent_node_id = ? ORDER BY created_at, rowid", parentNodeId).map(withComposerPreferences);
  }

  previewResearchNodeDeletion(nodeId: string): ResearchNodeDeletionPreview {
    const node = this.getResearchNode(nodeId);
    if (!node) throw new ResearchNotFoundError("Research node not found");
    const session = this.getResearchSession(node.sessionId);
    if (!session) throw new ResearchNotFoundError("Research session not found");
    if (session.trashedAt) throw new ResearchConflictError("Research session is in trash");
    if (session.status !== "active") throw new ResearchConflictError("Research session is archived", "session_archived");
    if (!node.parentNodeId || node.id === session.id) throw new ResearchValidationError("根节点请通过会话回收站删除。");
    const subtree = this.listRecords<ResearchNodeRecord>(`WITH RECURSIVE subtree(id) AS (
      SELECT id FROM research_nodes WHERE id = ?
      UNION SELECT n.id FROM research_nodes n JOIN subtree s ON n.parent_node_id = s.id WHERE n.session_id = ?
    ) SELECT record_json FROM research_nodes WHERE id IN (SELECT id FROM subtree) ORDER BY created_at, rowid`, nodeId, session.id);
    const labelOf = (entry: ResearchNodeRecord): string =>
      entry.displayName?.trim()
      || (entry.forkOrigin ? "未命名分支" : "未命名节点");
    const nodes = subtree.map(entry => ({ id: entry.id, name: labelOf(entry) }));
    const drilldownNodes: Array<{ id: string; name: string }> = [];
    const forkNodes: Array<{ id: string; name: string }> = [];
    for (const entry of subtree) {
      if (entry.id === nodeId) continue;
      const item = { id: entry.id, name: labelOf(entry) };
      if (resolveResearchNodeKind(entry) === "fork") forkNodes.push(item);
      else drilldownNodes.push(item);
    }
    return { nodeId, parentNodeId: node.parentNodeId, nodes, drilldownNodes, forkNodes };
  }

  async deleteResearchNodeSubtree(nodeId: string, confirmedNodeIds: readonly string[]): Promise<ResearchNodeDeletionPreview> {
    let deleted!: ResearchNodeDeletionPreview;
    this.transaction(() => {
      const preview = this.previewResearchNodeDeletion(nodeId);
      const nodeIds = new Set(preview.nodes.map(node => node.id));
      if (confirmedNodeIds.length !== nodeIds.size || new Set(confirmedNodeIds).size !== nodeIds.size || confirmedNodeIds.some(id => !nodeIds.has(id))) {
        throw new ResearchConflictError("节点范围已变化，请重新确认删除范围。", "node_deletion_changed");
      }
      const sessionId = this.getResearchNode(nodeId)!.sessionId;
      const tasks = this.listResearchTasks(sessionId).filter(task => nodeIds.has(task.nodeId ?? task.sessionId));
      if (tasks.some(task => ["queued", "running", "streaming"].includes(task.status))) {
        throw new ResearchConflictError("待删除的节点仍在生成回答，请先停止回答。", "node_deletion_busy");
      }
      const ids = JSON.stringify([...nodeIds]);
      const members = "SELECT value FROM json_each(?)";
      const messageIds = JSON.stringify(this.listResearchMessages(sessionId).filter(message => nodeIds.has(message.nodeId ?? message.sessionId)).map(message => message.id));
      const taskIds = JSON.stringify(tasks.map(task => task.id));
      const selectionIds = JSON.stringify((this.db().prepare(`SELECT id FROM research_selections WHERE node_id IN (${members}) OR json_extract(record_json, '$.anchor.messageId') IN (${members})`).all(ids, messageIds) as Array<{ id: string }>).map(row => row.id));
      const del = (sql: string, ...values: SQLInputValue[]) => this.db().prepare(sql).run(...values);

      del(`DELETE FROM settings WHERE key IN (SELECT 'node_preamble:' || value FROM json_each(?))
        OR key IN (SELECT 'node_context:' || value FROM json_each(?))
        OR key IN (SELECT 'node_context_input:' || value FROM json_each(?))
        OR key IN (SELECT 'node_title_named:' || value FROM json_each(?))
        OR key IN (SELECT 'node_context_title:' || value FROM json_each(?))`, ids, ids, ids, ids, messageIds);
      del(`DELETE FROM settings WHERE (key GLOB 'direct_chat_request:*' OR key GLOB 'explicit_child_request:*' OR key GLOB 'fork_request:*')
        AND (json_extract(value, '$.nodeId') IN (${members}) OR json_extract(value, '$.taskId') IN (${members}))`, ids, taskIds);
      del(`UPDATE semantic_search_index_generations SET source_key = 'invalidated:' || source_key
        WHERE id IN (SELECT generation_id FROM semantic_search_units WHERE node_id IN (${members}))`, ids);
      del(`DELETE FROM semantic_search_units_fts WHERE rowid IN (SELECT rowid FROM semantic_search_units WHERE node_id IN (${members}))`, ids);
      del(`DELETE FROM semantic_search_units WHERE node_id IN (${members})`, ids);
      del(`UPDATE research_candidate_source_connections SET source_health = 'deleted', record_json = json_set(record_json, '$.sourceHealth', 'deleted') WHERE source_node_id IN (${members})`, ids);
      del(`DELETE FROM research_association_hints WHERE anchor_node_id IN (${members}) OR related_node_id IN (${members})`, ids, ids);
      del(`DELETE FROM research_sidecar_records WHERE content_id IN (${members})`, messageIds);
      del(`DELETE FROM research_term_marker_tasks WHERE node_id IN (${members})`, ids);
      for (const table of ["research_semantic_fragments", "research_body_versions", "research_slices"]) {
        del(`DELETE FROM ${table} WHERE node_id IN (${members}) OR message_id IN (${members})`, ids, messageIds);
      }
      del(`DELETE FROM research_message_process_steps WHERE message_id IN (${members})`, messageIds);
      del(`DELETE FROM research_citations WHERE message_id IN (${members})`, messageIds);
      del(`DELETE FROM research_grounding_sources WHERE run_id IN (SELECT id FROM research_grounding_runs WHERE task_id IN (${members}))`, taskIds);
      del(`DELETE FROM research_grounding_runs WHERE task_id IN (${members})`, taskIds);
      del(`DELETE FROM research_task_events WHERE task_id IN (${members})`, taskIds);
      del(`DELETE FROM material_research_runs WHERE task_id IN (${members})`, taskIds);
      del(`DELETE FROM research_term_previews WHERE node_id IN (${members}) OR message_id IN (${members})`, ids, messageIds);
      del(`DELETE FROM research_later_items WHERE node_id IN (${members}) OR selection_id IN (${members})`, ids, selectionIds);
      del(`DELETE FROM research_branches WHERE id IN (${members}) OR selection_id IN (${members})`, ids, selectionIds);
      del(`DELETE FROM research_edges WHERE from_node_id IN (${members}) OR to_node_id IN (${members})`, ids, ids);
      del(`DELETE FROM memory_tasks WHERE node_id IN (${members})`, ids);

      // The parent's explanation remains reusable; only its deleted node binding is removed.
      const unlink = (value: unknown): unknown => {
        if (Array.isArray(value)) return value.map(unlink);
        if (!value || typeof value !== "object") return value;
        return Object.fromEntries(Object.entries(value).filter(([key, item]) => key !== "conceptNodeId" || typeof item !== "string" || !nodeIds.has(item))
          .map(([key, item]) => [key, unlink(item)]));
      };
      for (const table of ["research_term_previews", "research_document_explanations", "research_term_entities", "research_term_marker_tasks", "research_selections", "research_messages", "research_sidecar_records"]) {
        const rows = this.db().prepare(`SELECT id, record_json FROM ${table} WHERE session_id = ?`).all(sessionId) as Array<{ id: string; record_json: string }>;
        for (const row of rows) {
          const parsed = JSON.parse(row.record_json) as Record<string, unknown>;
          const unlinked = unlink(parsed);
          const next = JSON.stringify(unlinked);
          if (next !== row.record_json) {
            if (table === "research_document_explanations" && unlinked && typeof unlinked === "object" && !Array.isArray(unlinked)) {
              const previousUpdatedAt = typeof parsed.updatedAt === "string" ? Date.parse(parsed.updatedAt) : Number.NaN;
              const nowMs = Date.now();
              const bumpedUpdatedAt = new Date(
                Number.isFinite(previousUpdatedAt) && nowMs <= previousUpdatedAt ? previousUpdatedAt + 1 : nowMs,
              ).toISOString();
              const updatedRecord = { ...(unlinked as Record<string, unknown>), updatedAt: bumpedUpdatedAt };
              del(`UPDATE ${table} SET updated_at = ?, record_json = ? WHERE id = ?`, bumpedUpdatedAt, JSON.stringify(updatedRecord), row.id);
            } else {
              del(`UPDATE ${table} SET record_json = ? WHERE id = ?`, next, row.id);
            }
          }
        }
      }
      del(`UPDATE research_term_preview_events SET data_json = json_remove(data_json, '$.preview.conceptNodeId') WHERE json_extract(data_json, '$.preview.conceptNodeId') IN (${members})`, ids);
      del(`UPDATE research_nodes SET origin_selection_id = NULL, record_json = json_remove(record_json, '$.originSelectionId') WHERE origin_selection_id IN (${members}) AND id NOT IN (${members})`, selectionIds, ids);
      del(`DELETE FROM research_nodes WHERE id IN (${members})`, ids);
      del(`DELETE FROM research_selections WHERE id IN (${members})`, selectionIds);
      del(`DELETE FROM research_tasks WHERE id IN (${members})`, taskIds);
      del(`DELETE FROM research_messages WHERE id IN (${members})`, messageIds);
      // Session attachments and independently formed learning memories keep their own lifecycle.
      const session = this.getResearchSession(sessionId)!;
      const updated = { ...session, updatedAt: new Date().toISOString() };
      del("UPDATE research_sessions SET updated_at = ?, record_json = ? WHERE id = ?", updated.updatedAt, JSON.stringify(updated), sessionId);
      deleted = preview;
    });
    return deleted;
  }

  // ── Research Edge CRUD (D1) ──────────────────────────────────

  async createResearchEdge(edge: ResearchEdgeRecord): Promise<ResearchEdgeRecord> {
    const existing = this.getRecord<ResearchEdgeRecord>(
      "SELECT record_json FROM research_edges WHERE kind = ? AND from_node_id = ? AND to_node_id = ?",
      edge.kind, edge.fromNodeId, edge.toNodeId,
    );
    if (existing) return existing;
    this.db().prepare("INSERT OR IGNORE INTO research_edges (id, kind, from_node_id, to_node_id, created_at, status, record_json) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(edge.id, edge.kind, edge.fromNodeId, edge.toNodeId, edge.createdAt, edge.status, JSON.stringify(edge));
    return edge;
  }

  listResearchEdgesByNode(nodeId: string): ResearchEdgeRecord[] {
    return this.listRecords<ResearchEdgeRecord>(
      "SELECT record_json FROM research_edges WHERE status = 'active' AND (from_node_id = ? OR to_node_id = ?) ORDER BY created_at, rowid",
      nodeId, nodeId,
    );
  }

  listAllResearchEdges(): ResearchEdgeRecord[] {
    return this.listRecords<ResearchEdgeRecord>("SELECT record_json FROM research_edges WHERE status = 'active' ORDER BY created_at, rowid");
  }

  getResearchEdge(id: string): ResearchEdgeRecord | undefined {
    return this.getRecord<ResearchEdgeRecord>("SELECT record_json FROM research_edges WHERE id = ?", id);
  }

  getResearchMessage(id: string): ResearchMessageRecord | undefined {
    const message = this.getRecord<ResearchMessageRecord>("SELECT record_json FROM research_messages WHERE id = ?", id);
    return message ? this.hydrateResearchMessagesProcessSteps([message])[0] : undefined;
  }

  private getRawResearchMessage(id: string): ResearchMessageRecord | undefined {
    const message = this.getRecord<ResearchMessageRecord>("SELECT record_json FROM research_messages WHERE id = ?", id);
    return message ? this.persistedResearchMessage(message) : undefined;
  }

  listResearchMessages(sessionId: string): ResearchMessageRecord[] {
    return this.hydrateResearchMessagesProcessSteps(
      this.listRecords<ResearchMessageRecord>("SELECT record_json FROM research_messages WHERE session_id = ? ORDER BY is_inherited_prefix DESC, created_at, rowid", sessionId),
    );
  }

  listResearchMessagesByNode(nodeId: string): ResearchMessageRecord[] {
    return this.hydrateResearchMessagesProcessSteps(
      this.listRecords<ResearchMessageRecord>("SELECT record_json FROM research_messages WHERE node_id = ? ORDER BY is_inherited_prefix DESC, created_at, rowid", nodeId),
    );
  }

  getResearchMessageBody(id: string): ResearchMessageBodyRecord | undefined {
    const message = this.getRecord<ResearchMessageRecord>("SELECT record_json FROM research_messages WHERE id = ?", id);
    return message ? toResearchMessageBody(message) : undefined;
  }

  listResearchMessageBodies(sessionId: string): ResearchMessageBodyRecord[] {
    return this.listRecords<ResearchMessageRecord>(
      "SELECT record_json FROM research_messages WHERE session_id = ? ORDER BY is_inherited_prefix DESC, created_at, rowid",
      sessionId,
    ).map(toResearchMessageBody);
  }

  listResearchMessageBodiesByNode(nodeId: string): ResearchMessageBodyRecord[] {
    return this.listRecords<ResearchMessageRecord>(
      "SELECT record_json FROM research_messages WHERE node_id = ? ORDER BY is_inherited_prefix DESC, created_at, rowid",
      nodeId,
    ).map(toResearchMessageBody);
  }

  listMessageProcessSteps(messageId: string, generationAttempt?: number): MessageProcessStep[] {
    if (generationAttempt !== undefined) {
      return this.listRecords<MessageProcessStep>(
        "SELECT record_json FROM research_message_process_steps WHERE message_id = ? AND generation_attempt = ? ORDER BY seq, rowid",
        messageId,
        generationAttempt,
      );
    }
    const maxRow = this.db().prepare(
      "SELECT MAX(generation_attempt) AS attempt FROM research_message_process_steps WHERE message_id = ?",
    ).get(messageId) as { attempt: number | null } | undefined;
    if (!maxRow?.attempt) return [];
    return this.listRecords<MessageProcessStep>(
      "SELECT record_json FROM research_message_process_steps WHERE message_id = ? AND generation_attempt = ? ORDER BY seq, rowid",
      messageId,
      maxRow.attempt,
    );
  }

  getResearchTask(id: string): ResearchTaskRecord | undefined {
    return this.getRecord<ResearchTaskRecord>("SELECT record_json FROM research_tasks WHERE id = ?", id);
  }

  findResearchTaskByIdempotencyKey(sessionId: string, idempotencyKey: string): ResearchTaskRecord | undefined {
    return this.getRecord<ResearchTaskRecord>("SELECT record_json FROM research_tasks WHERE session_id = ? AND idempotency_key = ?", sessionId, idempotencyKey);
  }

  listResearchTasks(sessionId: string): ResearchTaskRecord[] {
    return this.listRecords<ResearchTaskRecord>("SELECT record_json FROM research_tasks WHERE session_id = ? ORDER BY created_at, rowid", sessionId);
  }

  listResearchTasksByNode(nodeId: string): ResearchTaskRecord[] {
    return this.listRecords<ResearchTaskRecord>("SELECT record_json FROM research_tasks WHERE node_id = ? ORDER BY created_at, rowid", nodeId);
  }

  async createResearchTurn(session: ResearchSessionRecord, inputMessage: ResearchMessageRecord, outputMessage: ResearchMessageRecord, task: ResearchTaskRecord): Promise<ResearchTurnAccepted> {
    let accepted: ResearchTurnAccepted | undefined;
    this.transaction(() => {
      const existing = this.findResearchTaskByIdempotencyKey(session.id, task.idempotencyKey);
      if (existing) {
        const existingInput = this.getResearchMessage(existing.inputMessageId);
        const existingOutput = this.getResearchMessage(existing.outputMessageId);
        const existingSession = this.getResearchSession(existing.sessionId);
        if (!existingInput || !existingOutput || !existingSession) throw new Error("Research task references incomplete persisted state");
        accepted = { session: existingSession, inputMessage: existingInput, outputMessage: existingOutput, task: existing };
        return;
      }
      const updatedSession: ResearchSessionRecord = { ...session, updatedAt: task.createdAt };
      this.db().prepare("UPDATE research_sessions SET updated_at = ?, record_json = ? WHERE id = ?")
        .run(updatedSession.updatedAt, JSON.stringify(updatedSession), updatedSession.id);
      this.db().prepare("UPDATE research_nodes SET updated_at = ? WHERE id = ?")
        .run(task.createdAt, session.id);
      const nodeInput: ResearchMessageRecord = { ...inputMessage, nodeId: session.id };
      const nodeOutput: ResearchMessageRecord = { ...outputMessage, nodeId: session.id };
      const nodeTask: ResearchTaskRecord = { ...task, nodeId: session.id };
      this.insertResearchMessage(nodeInput);
      this.insertResearchMessage(nodeOutput);
      this.insertResearchTask(nodeTask);
      accepted = { session: updatedSession, inputMessage: nodeInput, outputMessage: nodeOutput, task: nodeTask };
    });
    if (!accepted) throw new Error("Research turn was not persisted");
    return accepted;
  }

  findDirectChatSubmission(key: string, request: string): ResearchTurnAccepted | undefined {
    const raw = this.getSetting(`direct_chat_request:${key}`);
    if (!raw) return undefined;
    const receipt = JSON.parse(raw) as { request: string; sessionId: string; taskId: string };
    if (receipt.request !== request) throw new ResearchConflictError("提交标识已用于不同的节点、问题或发送设置。", "idempotency_key_conflict");
    const task = this.getResearchTask(receipt.taskId);
    const session = this.getResearchSession(receipt.sessionId);
    const inputMessage = task && this.getResearchMessage(task.inputMessageId);
    const outputMessage = task && this.getResearchMessage(task.outputMessageId);
    if (!session || !task || !inputMessage || !outputMessage) throw new Error("Direct chat submission references an incomplete turn");
    return { session, task, inputMessage, outputMessage };
  }

  async createResearchTurnForNode(node: ResearchNodeRecord, inputMessage: ResearchMessageRecord, outputMessage: ResearchMessageRecord, task: ResearchTaskRecord, submission?: { request: string; newSession?: ResearchSessionRecord; validate?: () => void }): Promise<ResearchTurnAccepted> {
    let accepted: ResearchTurnAccepted | undefined;
    this.transaction(() => {
      if (submission) {
        accepted = this.findDirectChatSubmission(task.idempotencyKey, submission.request);
        if (accepted) return;
        if (submission.newSession) {
          if (this.db().prepare("SELECT 1 FROM research_sessions WHERE creation_idempotency_key = ?").get(task.idempotencyKey)) {
            throw new ResearchConflictError("提交标识已用于其他会话。", "idempotency_key_conflict");
          }
          this.insertSessionRoot(submission.newSession, node, task.idempotencyKey);
        }
      }
      if (this.getResearchNode(node.id)?.sessionId !== node.sessionId) throw new ResearchNotFoundError("Research node was deleted before the turn was saved");
      const existing = this.findResearchTaskByIdempotencyKey(node.sessionId, task.idempotencyKey);
      if (existing) {
        if (submission) throw new ResearchConflictError("提交标识已用于其他任务。", "idempotency_key_conflict");
        const existingInput = this.getResearchMessage(existing.inputMessageId);
        const existingOutput = this.getResearchMessage(existing.outputMessageId);
        const existingSession = this.getResearchSession(existing.sessionId);
        if (!existingInput || !existingOutput || !existingSession) throw new Error("Research task references incomplete persisted state");
        accepted = { session: existingSession, inputMessage: existingInput, outputMessage: existingOutput, task: existing };
        return;
      }
      submission?.validate?.();
      const activeMainTask = this.listResearchTasksByNode(node.id).find((candidate) =>
        (candidate.status === "queued" || candidate.status === "streaming" || candidate.status === "running" || candidate.status === "paused")
        && !this.getResearchMessage(candidate.outputMessageId)?.termPreviewId,
      );
      if (activeMainTask) {
        throw new ResearchConflictError("当前节点正在生成回答，请等待完成或先停止当前任务。", "node_busy");
      }
      const updatedSession = this.getResearchSession(node.sessionId);
      if (!updatedSession) throw new Error("Research node references a missing session");
      const session: ResearchSessionRecord = { ...updatedSession, updatedAt: task.createdAt };
      this.db().prepare("UPDATE research_sessions SET updated_at = ?, record_json = ? WHERE id = ?")
        .run(session.updatedAt, JSON.stringify(session), session.id);
      const updatedNode: ResearchNodeRecord = { ...node, updatedAt: task.createdAt };
      this.db().prepare("UPDATE research_nodes SET updated_at = ?, record_json = ? WHERE id = ?")
        .run(task.createdAt, JSON.stringify(updatedNode), node.id);
      this.insertResearchMessage(inputMessage);
      this.insertResearchMessage(outputMessage);
      this.insertResearchTask(task);
      if (submission) this.db().prepare("INSERT INTO settings (key, value) VALUES (?, ?)").run(
        `direct_chat_request:${task.idempotencyKey}`, JSON.stringify({ sessionId: session.id, taskId: task.id, request: submission.request }),
      );
      accepted = { session, inputMessage, outputMessage, task };
    });
    if (!accepted) throw new Error("Research turn was not persisted");
    return accepted;
  }

  async createMaterialResearchTurn(node: ResearchNodeRecord, inputMessage: ResearchMessageRecord, outputMessage: ResearchMessageRecord, task: ResearchTaskRecord, run: MaterialResearchRunRecord): Promise<ResearchTurnAccepted> {
    let accepted: ResearchTurnAccepted | undefined;
    this.transaction(() => {
      if (node.id !== node.sessionId || task.nodeId !== node.id || task.sessionId !== node.sessionId
        || inputMessage.sessionId !== node.sessionId || inputMessage.nodeId !== node.id
        || outputMessage.sessionId !== node.sessionId || outputMessage.nodeId !== node.id
        || task.inputMessageId !== inputMessage.id || task.outputMessageId !== outputMessage.id
        || task.executionIntent?.taskMode !== "material_research" || !task.executionIntent.materialResearch
        || run.taskId !== task.id || run.generationAttempt !== (task.generationAttempt ?? 1)) {
        throw new Error("Material research atomic turn invariants are invalid");
      }
      const existing = this.findResearchTaskByIdempotencyKey(node.sessionId, task.idempotencyKey);
      if (existing) {
        const existingInput = this.getResearchMessage(existing.inputMessageId);
        const existingOutput = this.getResearchMessage(existing.outputMessageId);
        const existingSession = this.getResearchSession(existing.sessionId);
        if (!existingInput || !existingOutput || !existingSession) throw new Error("Research task references incomplete persisted state");
        accepted = { session: existingSession, inputMessage: existingInput, outputMessage: existingOutput, task: existing };
        return;
      }
      const currentSession = this.getResearchSession(node.sessionId);
      if (!currentSession) throw new Error("Research node references a missing session");
      const session = { ...currentSession, updatedAt: task.createdAt };
      const updatedNode = { ...node, updatedAt: task.createdAt };
      this.db().prepare("UPDATE research_sessions SET updated_at = ?, record_json = ? WHERE id = ?").run(session.updatedAt, JSON.stringify(session), session.id);
      this.db().prepare("UPDATE research_nodes SET updated_at = ?, record_json = ? WHERE id = ?").run(updatedNode.updatedAt, JSON.stringify(updatedNode), updatedNode.id);
      this.insertResearchMessage(inputMessage);
      this.insertResearchMessage(outputMessage);
      this.insertResearchTask(task);
      this.upsertMaterialResearchRun(run);
      accepted = { session, inputMessage, outputMessage, task };
    });
    if (!accepted) throw new Error("Material research turn was not persisted");
    return accepted;
  }

  getMaterialResearchRun(taskId: string, generationAttempt?: number): MaterialResearchRunRecord | undefined {
    if (generationAttempt !== undefined) {
      return this.getRecord<MaterialResearchRunRecord>("SELECT record_json FROM material_research_runs WHERE task_id = ? AND generation_attempt = ?", taskId, generationAttempt);
    }
    return this.getRecord<MaterialResearchRunRecord>("SELECT record_json FROM material_research_runs WHERE task_id = ? ORDER BY generation_attempt DESC LIMIT 1", taskId);
  }

  async saveMaterialResearchRun(run: MaterialResearchRunRecord): Promise<void> {
    this.transaction(() => this.upsertMaterialResearchRun(run));
  }

  async appendMaterialResearchActivity(taskId: string, activity: MaterialResearchActivity): Promise<void> {
    this.transaction(() => {
      const task = this.getResearchTask(taskId);
      if (!task || task.executionIntent?.taskMode !== "material_research") throw new Error("Material research task not found");
      if (task.status !== "queued" && task.status !== "streaming" && task.status !== "running" && task.status !== "paused") throw new Error("Material research activity requires an active task");
      const normalized = normalizeMaterialResearchActivity(task, activity);
      const run = this.getMaterialResearchRun(taskId, normalized.generationAttempt);
      if (!run) throw new Error("Material research run not found");
      const now = new Date().toISOString();
      this.upsertMaterialResearchRun({ ...run, stage: normalized.stage, activities: [...run.activities, normalized], updatedAt: now });
      this.updateResearchTask({ ...task, updatedAt: now });
      this.insertResearchEvent(taskId, "material_activity", now, { activity: normalized });
    });
  }

  claimResearchTask(id: string, provider?: string, model?: string, promptVersion = "research-chat-v1"): ResearchTaskRecord | undefined {
    let claimed: ResearchTaskRecord | undefined;
    this.transaction(() => {
      const current = this.getResearchTask(id);
      if (!current || current.status !== "queued") return;
      const now = new Date().toISOString();
      const next: ResearchTaskRecord = {
        ...current, status: "streaming", retryable: false, provider, model, promptVersion,
        generationAttempt: current.generationAttempt ?? 1,
        error: undefined, updatedAt: now, startedAt: now, completedAt: undefined,
      };
      const result = this.db().prepare("UPDATE research_tasks SET status = ?, retryable = 0, updated_at = ?, record_json = ? WHERE id = ? AND status = 'queued'")
        .run(next.status, now, JSON.stringify(next), id);
      if (result.changes !== 1) return;
      const message = this.getResearchMessage(next.outputMessageId);
      if (!message) throw new Error("Research output message not found");
      const streaming: ResearchMessageRecord = { ...message, status: "streaming", updatedAt: now };
      this.updateResearchMessage(streaming);
      claimed = next;
    });
    return claimed;
  }

  async appendResearchTaskDelta(id: string, delta: string, _reasoningDelta?: string): Promise<void> {
    this.transaction(() => {
      const task = this.getResearchTask(id);
      if (!task || (task.status !== "streaming" && task.status !== "running")) {
        throw new ResearchConflictError("Research task is not streaming", "task_state_conflict");
      }
      const current = this.getRawResearchMessage(task.outputMessageId);
      if (!current) throw new Error("Research output message not found");
      const now = new Date().toISOString();
      const offset = current.content.length;
      const message: ResearchMessageRecord = {
        ...current,
        content: current.content + delta,
        status: "streaming",
        updatedAt: now,
      };
      this.updateResearchMessage(message);
      const updatedTask: ResearchTaskRecord = { ...task, updatedAt: now };
      this.updateResearchTask(updatedTask);
      this.insertResearchEvent(id, "delta", now, {
        taskId: id,
        messageId: message.id,
        delta,
        offset,
        updatedAt: now,
      });
    });
  }

  async appendProcessStepDelta(
    taskId: string,
    stepId: string,
    seq: number,
    reasoningKind: "summary" | "reasoning_content",
    delta: string,
  ): Promise<void> {
    if (!delta) return;
    this.transaction(() => {
      const task = this.getResearchTask(taskId);
      if (!task || (task.status !== "streaming" && task.status !== "running")) return;
      const message = this.getRawResearchMessage(task.outputMessageId);
      if (!message) return;
      const generationAttempt = task.generationAttempt ?? 1;
      const now = new Date().toISOString();
      const existing = this.getRecord<MessageProcessStep>(
        "SELECT record_json FROM research_message_process_steps WHERE id = ?",
        stepId,
      );
      const offset = existing && existing.kind === "reasoning" ? existing.text.length : 0;
      const step: Extract<MessageProcessStep, { kind: "reasoning" }> = existing && existing.kind === "reasoning"
        ? { ...existing, text: existing.text + delta }
        : {
            id: stepId,
            seq,
            kind: "reasoning",
            reasoningKind,
            text: delta,
            status: "running",
            startedAt: now,
          };
      this.db().prepare(`
        INSERT INTO research_message_process_steps
          (id, message_id, task_id, generation_attempt, seq, kind, status, created_at, updated_at, record_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET status = excluded.status, updated_at = excluded.updated_at, record_json = excluded.record_json
      `).run(step.id, message.id, task.id, generationAttempt, step.seq, step.kind, step.status, step.startedAt, now, JSON.stringify(step));
      this.updateResearchTask({ ...task, updatedAt: now });
      this.insertResearchEvent(taskId, "process_step_delta", now, {
        taskId,
        messageId: message.id,
        stepId,
        seq: step.seq,
        reasoningKind,
        delta,
        offset,
      });
    });
  }

  async upsertProcessStep(taskId: string, step: MessageProcessStep): Promise<void> {
    this.transaction(() => {
      const task = this.getResearchTask(taskId);
      if (!task || (task.status !== "streaming" && task.status !== "running")) return;
      const message = this.getRawResearchMessage(task.outputMessageId);
      if (!message) return;
      const generationAttempt = task.generationAttempt ?? 1;
      const now = new Date().toISOString();
      const cloned = structuredClone(step);
      this.db().prepare(`
        INSERT INTO research_message_process_steps
          (id, message_id, task_id, generation_attempt, seq, kind, status, created_at, updated_at, record_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET seq = excluded.seq, status = excluded.status, updated_at = excluded.updated_at, record_json = excluded.record_json
      `).run(cloned.id, message.id, task.id, generationAttempt, cloned.seq, cloned.kind, cloned.status, cloned.startedAt, now, JSON.stringify(cloned));
      this.updateResearchTask({ ...task, updatedAt: now });
      this.insertResearchEvent(taskId, "process_step", now, {
        taskId,
        messageId: message.id,
        step: cloned,
      });
    });
  }

  async demoteBodyToCommentary(
    taskId: string,
    step?: Extract<MessageProcessStep, { kind: "commentary" }>,
  ): Promise<void> {
    this.transaction(() => {
      const task = this.getResearchTask(taskId);
      if (!task || (task.status !== "streaming" && task.status !== "running")) return;
      const current = this.getResearchMessage(task.outputMessageId);
      if (!current) return;
      const generationAttempt = task.generationAttempt ?? 1;
      const now = new Date().toISOString();
      const cloned = step ? structuredClone(step) : undefined;
      if (cloned) {
        this.db().prepare(`
          INSERT INTO research_message_process_steps
            (id, message_id, task_id, generation_attempt, seq, kind, status, created_at, updated_at, record_json)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET seq = excluded.seq, status = excluded.status, updated_at = excluded.updated_at, record_json = excluded.record_json
        `).run(cloned.id, current.id, task.id, generationAttempt, cloned.seq, cloned.kind, cloned.status, cloned.startedAt, now, JSON.stringify(cloned));
      }
      const updatedMessage: ResearchMessageRecord = {
        ...current,
        content: "",
        ...(current.webSearch ? { webSearch: { ...current.webSearch, citations: [] } } : {}),
        status: "streaming",
        updatedAt: now,
      };
      this.updateResearchMessage(updatedMessage);
      this.updateResearchTask({ ...task, updatedAt: now });
      const hydrated = this.hydrateResearchMessagesProcessSteps([updatedMessage])[0]!;
      this.insertResearchEvent(taskId, "body_demoted_to_commentary", now, {
        taskId,
        messageId: current.id,
        ...(cloned ? { step: cloned } : {}),
        message: hydrated,
      });
    });
  }

  async setMessageToolsDegradedNotice(taskId: string, notice: string): Promise<void> {
    this.transaction(() => {
      const task = this.getResearchTask(taskId);
      if (!task) return;
      const current = this.getResearchMessage(task.outputMessageId);
      if (!current) return;
      const now = new Date().toISOString();
      this.updateResearchMessage({ ...current, toolsDegradedNotice: notice, updatedAt: now });
    });
  }

  async appendResearchTaskExecutionEvent(id: string, execution: ResearchExecutionEventRecord): Promise<void> {
    this.transaction(() => {
      const task = this.getResearchTask(id);
      if (!task) throw new Error("Research task not found");
      this.insertResearchEvent(id, "execution", new Date().toISOString(), { execution: structuredClone(execution) });
    });
  }

  async appendDirectChatActivity(id: string, activity: DirectChatActivityRecord): Promise<void> {
    this.transaction(() => {
      const task = this.getResearchTask(id);
      if (!task) throw new Error("Research task not found");
      if (task.status !== "streaming" && task.status !== "running") throw new Error("Direct chat activity requires a running task");
      const normalized = normalizeDirectChatActivity(task, activity);
      let prior: Extract<ResearchTaskEvent, { type: "activity" }> | undefined;
      const events = this.listResearchTaskEventsByTypes(id, ["activity"]);
      for (let index = events.length - 1; index >= 0; index -= 1) {
        const event = events[index];
        if (event?.type === "activity") { prior = event; break; }
      }
      if (normalized.status === "started") {
        if (prior?.activity.status === "started") throw new Error("Direct chat activity stage is already running");
      } else if (!prior || prior.activity.generationAttempt !== normalized.generationAttempt
        || prior.activity.stage !== normalized.stage || prior.activity.status !== "started") {
        throw new Error("Direct chat activity terminal state has no matching start");
      }
      const now = new Date().toISOString();
      this.updateResearchTask({ ...task, updatedAt: now });
      this.insertResearchEvent(id, "activity", now, { activity: normalized });
    });
  }

  async appendResearchTaskCitationCandidate(id: string, candidate: ResearchCitationCandidate): Promise<void> {
    this.transaction(() => {
      const task = this.getResearchTask(id);
      if (!task || (task.status !== "streaming" && task.status !== "running")) {
        throw new ResearchConflictError("Research task is not streaming", "task_state_conflict");
      }
      const message = this.getResearchMessage(task.outputMessageId);
      if (!message) throw new Error("Research output message not found");
      validateCitationCandidate(candidate);
      const now = new Date().toISOString();
      this.updateResearchTask({ ...task, updatedAt: now });
      this.insertResearchEvent(id, "citation_candidate", now, { candidate, message });
    });
  }

  async appendNativeWebSearchCall(id: string, call: NativeWebSearchCall): Promise<void> {
    this.transaction(() => {
      const task = this.getResearchTask(id);
      if (!task || (task.status !== "streaming" && task.status !== "running")) {
        throw new ResearchConflictError("Research task is not streaming", "task_state_conflict");
      }
      const calls = [...(task.nativeWebSearch?.calls ?? [])];
      const index = calls.findIndex((candidate) => candidate.id === call.id);
      if (index >= 0) calls[index] = { ...calls[index], ...structuredClone(call) };
      else calls.push(structuredClone(call));
      const now = new Date().toISOString();
      const updated: ResearchTaskRecord = { ...task, nativeWebSearch: { status: "searching", calls }, updatedAt: now };
      this.updateResearchTask(updated);
      this.insertResearchEvent(id, "web_search", now, { call: structuredClone(call), task: updated });
    });
  }

  async saveNativeWebSearchResult(id: string, result: NativeWebSearchResult): Promise<void> {
    this.transaction(() => {
      const task = this.getResearchTask(id);
      if (!task) throw new Error("Research task not found");
      const message = this.getResearchMessage(task.outputMessageId);
      if (!message) throw new Error("Research output message not found");
      const now = new Date().toISOString();
      this.updateResearchMessage({ ...message, nativeWebSearch: structuredClone(result), updatedAt: now });
      this.updateResearchTask({
        ...task,
        nativeWebSearch: { status: result.status, calls: structuredClone(result.calls) },
        updatedAt: now,
      });
    });
  }

  async appendWebSearchCall(id: string, route: WebSearchExecutionRoute, usedFallback: boolean, call: NativeWebSearchCall, engine?: string): Promise<void> {
    this.transaction(() => {
      const task = this.getResearchTask(id);
      if (!task || (task.status !== "streaming" && task.status !== "running")) {
        throw new ResearchConflictError("Research task is not streaming", "task_state_conflict");
      }
      const calls = [...(task.webSearch?.calls ?? [])];
      const index = calls.findIndex((candidate) => candidate.id === call.id);
      if (index >= 0) calls[index] = { ...calls[index], ...structuredClone(call) };
      else calls.push(structuredClone(call));
      const now = new Date().toISOString();
      const updated: ResearchTaskRecord = { ...task, webSearch: { route, status: "searching", usedFallback, calls, ...(engine ? { engine } : {}) }, updatedAt: now };
      this.updateResearchTask(updated);
      this.insertResearchEvent(id, "search_call", now, { call: structuredClone(call), task: updated });
    });
  }

  async appendWebSearchCitation(id: string, route: WebSearchExecutionRoute, usedFallback: boolean, source: NativeWebSearchSource, citation: NativeWebSearchCitation, engine?: string): Promise<void> {
    this.transaction(() => {
      const task = this.getResearchTask(id);
      if (!task || (task.status !== "streaming" && task.status !== "running")) {
        throw new ResearchConflictError("Research task is not streaming", "task_state_conflict");
      }
      this.insertResearchEvent(id, "search_citation", new Date().toISOString(), {
        route,
        usedFallback,
        source: structuredClone(source),
        citation: structuredClone(citation),
        ...(engine ? { engine } : {}),
      });
    });
  }

  async saveWebSearchResult(id: string, result: WebSearchResult): Promise<void> {
    this.transaction(() => {
      const task = this.getResearchTask(id);
      if (!task) throw new Error("Research task not found");
      const message = this.getResearchMessage(task.outputMessageId);
      if (!message) throw new Error("Research output message not found");
      const now = new Date().toISOString();
      this.updateResearchMessage({ ...message, webSearch: structuredClone(result), updatedAt: now });
      this.updateResearchTask({
        ...task,
        webSearch: { route: result.route, status: result.status, usedFallback: result.usedFallback, calls: structuredClone(result.calls), ...(result.engine ? { engine: result.engine } : {}) },
        updatedAt: now,
      });
    });
  }

  async saveKnowledgeBaseResult(id: string, result: KnowledgeBaseAnswerResult): Promise<void> {
    this.transaction(() => {
      const task = this.getResearchTask(id);
      if (!task) throw new Error("Research task not found");
      const message = this.getResearchMessage(task.outputMessageId);
      if (!message) throw new Error("Research output message not found");
      this.updateResearchMessage({ ...message, knowledgeBaseResult: structuredClone(result), updatedAt: new Date().toISOString() });
    });
  }

  async completeResearchTask(id: string, finishReason?: string, metadata?: ResearchTaskRecord["completionMetadata"]): Promise<void> {
    this.transaction(() => {
      const task = this.getResearchTask(id);
      if (!task || (task.status !== "streaming" && task.status !== "running")) {
        throw new ResearchConflictError("Research task is not streaming", "task_state_conflict");
      }
      const current = this.getResearchMessage(task.outputMessageId);
      if (!current) throw new Error("Research output message not found");
      const now = new Date().toISOString();
      this.finalizeRunningProcessSteps(current.id, task.generationAttempt ?? 1, "completed", now);
      const message: ResearchMessageRecord = {
        ...current,
        status: "completed",
        ...(task.executionIntent?.taskMode === "material_research" ? { contextEligible: true } : {}),
        updatedAt: now,
      };
      const completed: ResearchTaskRecord = { ...task, status: "completed", retryable: false, updatedAt: now, completedAt: now, ...(finishReason ? { finishReason } : {}), ...(metadata ? { completionMetadata: structuredClone(metadata) } : {}) };
      this.updateResearchMessage(message);
      this.updateResearchTask(completed);
      const hydrated = this.hydrateResearchMessagesProcessSteps([message])[0]!;
      this.insertResearchEvent(id, "completed", now, { task: completed, message: hydrated });
      this.pruneTerminalResearchTaskEvents(id);
    });
  }

  async failResearchTask(task: ResearchTaskRecord, error: ResearchTaskError): Promise<void> {
    this.transaction(() => {
      const currentTask = this.getResearchTask(task.id);
      if (!currentTask || (currentTask.status !== "streaming" && currentTask.status !== "running" && currentTask.status !== "queued")) return;
      const currentMessage = this.getResearchMessage(currentTask.outputMessageId);
      if (!currentMessage) throw new Error("Research output message not found");
      const now = new Date().toISOString();
      this.finalizeRunningProcessSteps(currentMessage.id, currentTask.generationAttempt ?? 1, "stopped", now);
      const message: ResearchMessageRecord = { ...currentMessage, status: "failed", updatedAt: now };
      const failed: ResearchTaskRecord = { ...currentTask, status: "failed", retryable: true, error, updatedAt: now, completedAt: now };
      this.updateResearchMessage(message);
      this.updateResearchTask(failed);
      const hydrated = this.hydrateResearchMessagesProcessSteps([message])[0]!;
      this.insertResearchEvent(task.id, "failed", now, { task: failed, message: hydrated });
      this.pruneTerminalResearchTaskEvents(task.id);
    });
  }

  async retryResearchTask(task: ResearchTaskRecord, provider?: string, model?: string, promptVersion = "research-chat-v1", options?: { preserveContent?: boolean }): Promise<ResearchTaskRecord> {
    let retried: ResearchTaskRecord | undefined;
    this.transaction(() => {
      const current = this.getResearchTask(task.id);
      if (!current || current.status !== "failed" || !current.retryable) throw new Error("Research task is not retryable");
      const currentMessage = this.getResearchMessage(current.outputMessageId);
      if (!currentMessage) throw new Error("Research output message not found");
      const now = new Date().toISOString();
      const { bodyPlan: _bodyPlan, streamCheckpoint: _streamCheckpoint, sliceCount: _sliceCount, answerPlanSnapshot: _answerPlan, finishReason: _finishReason, nativeWebSearch: _nativeWebSearch, webSearch: _webSearch, completionMetadata: _completionMetadata, ...freshTask } = current;
      const queued: ResearchTaskRecord = {
        ...(options?.preserveContent ? current : freshTask), status: "queued", retryable: false, provider, model, promptVersion,
        generationAttempt: options?.preserveContent
          ? current.generationAttempt
          : (current.generationAttempt ?? 0) + 1,
        error: undefined, updatedAt: now, startedAt: undefined, completedAt: undefined,
      };
      // preserveContent：保留已写部分正文、过程步骤与事件流，供断流续传/截断续写从断点继续；默认清空重来。
      const clearedMessage = options?.preserveContent ? currentMessage : this.clearMessageProcessSteps(currentMessage);
      const { nativeWebSearch: _nativeResult, webSearch: _webResult, knowledgeBaseResult: _knowledgeBaseResult, toolsDegradedNotice: _degraded, ...messageWithoutNativeResult } = clearedMessage;
      const message: ResearchMessageRecord = options?.preserveContent
        ? { ...currentMessage, updatedAt: now }
        : { ...messageWithoutNativeResult, content: "", status: "pending", updatedAt: now };
      this.updateResearchMessage(message);
      this.updateResearchTask(queued);
      if (!options?.preserveContent) {
        this.clearResearchTermMarkerTask(current.outputMessageId);
        this.db().prepare("DELETE FROM research_task_events WHERE task_id = ?").run(task.id);
      }
      retried = queued;
      if (current.executionIntent?.taskMode === "material_research") {
        const priorRun = this.getMaterialResearchRun(current.id, current.generationAttempt ?? 1);
        if (priorRun) {
          const nextRun: MaterialResearchRunRecord = {
            taskId: current.id,
            generationAttempt: queued.generationAttempt ?? 1,
            status: "queued",
            stage: "preparing_materials",
            ...(priorRun.plannedSubquestions ? { plannedSubquestions: structuredClone(priorRun.plannedSubquestions) } : {}),
            ...(priorRun.retrievalLocators ? { retrievalLocators: structuredClone(priorRun.retrievalLocators) } : {}),
            activities: [],
            citations: [],
            createdAt: now,
            updatedAt: now,
          };
          this.upsertMaterialResearchRun(nextRun);
        }
      }
    });
    if (!retried) throw new Error("Research task retry was not persisted");
    return retried;
  }

  /** 暂停当前排队或物理生成：消息与任务置 paused；已写正文保留到用户继续或停止。 */
  async pauseResearchTask(id: string): Promise<ResearchTaskRecord> {
    let paused: ResearchTaskRecord | undefined;
    this.transaction(() => {
      const task = this.getResearchTask(id);
      if (!task || (task.status !== "queued" && task.status !== "streaming" && task.status !== "running")) throw new Error("Research task is not pausable");
      const now = new Date().toISOString();
      this.finalizeRunningProcessSteps(task.outputMessageId, task.generationAttempt ?? 1, "stopped", now);
      const activity = this.listResearchTaskEventsByTypes(id, ["activity"]).filter((event) => event.type === "activity"
        && event.activity.generationAttempt === (task.generationAttempt ?? 1)).at(-1);
      if (activity?.type === "activity" && activity.activity.status === "started") {
        const stopped = normalizeDirectChatActivity(task, { ...activity.activity, status: "stopped", reasonCode: "stopped",
          elapsedMs: Math.max(activity.activity.elapsedMs, task.startedAt ? Date.now() - Date.parse(task.startedAt) : 0) });
        this.insertResearchEvent(id, "activity", now, { activity: stopped });
      }
      paused = { ...task, status: "paused", updatedAt: now };
      this.updateResearchTask(paused);
      const message = this.getResearchMessage(task.outputMessageId);
      if (message) this.updateResearchMessage({ ...message, status: "paused", updatedAt: now });
    });
    if (!paused) throw new Error("Research task pause was not persisted");
    return paused;
  }

  /** ADR-0035 继续：paused → queued 重新入队；正文/思考/断点全部保留，由 claim 循环接走从断点续写。 */
  async resumeResearchTask(id: string): Promise<ResearchTaskRecord> {
    let queued: ResearchTaskRecord | undefined;
    this.transaction(() => {
      const task = this.getResearchTask(id);
      if (!task || task.status !== "paused") throw new Error("Research task is not paused");
      const now = new Date().toISOString();
      queued = { ...task, status: "queued", retryable: false, updatedAt: now };
      this.updateResearchTask(queued);
      const message = this.getResearchMessage(task.outputMessageId);
      if (message) this.updateResearchMessage({ ...message, status: "pending", updatedAt: now });
    });
    if (!queued) throw new Error("Research task resume was not persisted");
    return queued;
  }

  /** 暂停后按冻结输入开启新尝试：清掉旧正文和旁路，避免跨次正文、来源或引用错配。 */
  async restartPausedResearchTask(id: string): Promise<ResearchTaskRecord> {
    let queued: ResearchTaskRecord | undefined;
    this.transaction(() => {
      const task = this.getResearchTask(id);
      if (!task || task.status !== "paused") throw new Error("Research task is not paused");
      const message = this.getResearchMessage(task.outputMessageId);
      if (!message) throw new Error("Research output message not found");
      const now = new Date().toISOString();
      const {
        bodyPlan: _bodyPlan,
        streamCheckpoint: _checkpoint,
        sliceCount: _sliceCount,
        answerPlanSnapshot: _answerPlan,
        finishReason: _finishReason,
        nativeWebSearch: _nativeWebSearch,
        webSearch: _webSearch,
        completionMetadata: _completionMetadata,
        ...freshTask
      } = task;
      queued = {
        ...freshTask,
        status: "queued",
        retryable: false,
        generationAttempt: (task.generationAttempt ?? 0) + 1,
        updatedAt: now,
        startedAt: undefined,
        completedAt: undefined,
      };
      const clearedMessage = this.clearMessageProcessSteps(message);
      const { nativeWebSearch: _nativeResult, webSearch: _webResult, knowledgeBaseResult: _knowledgeBaseResult, toolsDegradedNotice: _degraded, ...freshMessage } = clearedMessage;
      this.updateResearchTask(queued);
      this.updateResearchMessage({ ...freshMessage, content: "", status: "pending", updatedAt: now });
      this.clearResearchTermMarkerTask(task.outputMessageId);
      this.db().prepare("DELETE FROM research_task_events WHERE task_id = ?").run(id);
      if (task.executionIntent?.taskMode === "material_research") {
        const priorRun = this.getMaterialResearchRun(task.id, task.generationAttempt ?? 1);
        if (priorRun) {
          this.upsertMaterialResearchRun({
            taskId: task.id,
            generationAttempt: queued.generationAttempt ?? 1,
            status: "queued",
            stage: "preparing_materials",
            ...(priorRun.plannedSubquestions ? { plannedSubquestions: structuredClone(priorRun.plannedSubquestions) } : {}),
            ...(priorRun.retrievalLocators ? { retrievalLocators: structuredClone(priorRun.retrievalLocators) } : {}),
            activities: [],
            citations: [],
            createdAt: now,
            updatedAt: now,
          });
        }
      }
    });
    if (!queued) throw new Error("Research task restart was not persisted");
    return queued;
  }

  /** ADR-0035 停止：running/paused → stopped 终态；已写内容保留、事件留痕，不再自动重试。 */
  async stopResearchTask(id: string, expectedAttempt?: number): Promise<ResearchTaskRecord> {
    let stopped: ResearchTaskRecord | undefined;
    this.transaction(() => {
      const task = this.getResearchTask(id);
      if (task && expectedAttempt !== undefined) assertGenerationAttempt(task, expectedAttempt);
      if (task?.status === "stopped") { stopped = task; return; }
      if (!task || (task.status !== "streaming" && task.status !== "running" && task.status !== "paused" && task.status !== "queued")) throw new Error("Research task is not stoppable");
      const now = new Date().toISOString();
      this.finalizeRunningProcessSteps(task.outputMessageId, task.generationAttempt ?? 1, "stopped", now);
      stopped = { ...task, status: "stopped", retryable: false, updatedAt: now, completedAt: now };
      this.updateResearchTask(stopped);
      const message = this.getResearchMessage(task.outputMessageId);
      if (!message) throw new Error("Research output message not found");
      const stoppedMessage: ResearchMessageRecord = { ...message, status: "stopped", updatedAt: now };
      this.updateResearchMessage(stoppedMessage);
      if (task.executionIntent?.taskMode === "material_research") {
        const run = this.getMaterialResearchRun(task.id, task.generationAttempt ?? 1);
        if (run) this.upsertMaterialResearchRun({ ...run, status: "stopped", completedAt: now, updatedAt: now });
      }
      const hydrated = this.hydrateResearchMessagesProcessSteps([stoppedMessage])[0]!;
      this.insertResearchEvent(id, "stopped", now, { task: stopped, message: hydrated });
      this.pruneTerminalResearchTaskEvents(id);
    });
    if (!stopped) throw new Error("Research task stop was not persisted");
    return stopped;
  }

  /** 重新生成：清空当前正文、过程步骤、联网与弱标记后 queued 重跑；严禁对 Fork 只读继承前缀调用。 */
  async regenerateResearchTask(task: ResearchTaskRecord, provider?: string, model?: string, promptVersion = "research-chat-v1"): Promise<ResearchTaskRecord> {
    let queued: ResearchTaskRecord | undefined;
    this.transaction(() => {
      const current = this.getResearchTask(task.id);
      if (!current || (current.status !== "completed" && current.status !== "stopped")) throw new Error("Research task is not regenerable");
      const latestUser = this.listResearchMessageBodiesByNode(current.nodeId ?? current.sessionId)
        .filter((message) => message.role === "user" && !message.termPreviewId && !message.isInheritedPrefix)
        .at(-1);
      if (latestUser?.id !== current.inputMessageId) throw new Error("Only the last answer in this node can be regenerated");
      const currentMessage = this.getResearchMessage(current.outputMessageId);
      if (!currentMessage) throw new Error("Research output message not found");
      if (currentMessage.isInheritedPrefix) throw new Error("Inherited prefix messages cannot be regenerated");
      const now = new Date().toISOString();
      const cleared = this.clearMessageProcessSteps(currentMessage);
      const { nativeWebSearch: _nativeResult, webSearch: _webResult, knowledgeBaseResult: _knowledgeBaseResult, toolsDegradedNotice: _degraded, ...messageWithoutCurrentProcess } = cleared;
      const message: ResearchMessageRecord = {
        ...messageWithoutCurrentProcess,
        content: "",
        status: "pending",
        updatedAt: now,
      };
      this.updateResearchMessage(message);
      const { answerPlanSnapshot: _answerPlan, finishReason: _finishReason, nativeWebSearch: _nativeWebSearch, webSearch: _webSearch, completionMetadata: _completionMetadata, ...currentWithoutAnswerPlan } = current;
      queued = {
        ...currentWithoutAnswerPlan, status: "queued", retryable: false, provider, model, promptVersion,
        generationAttempt: (current.generationAttempt ?? 0) + 1,
        error: undefined, updatedAt: now, startedAt: undefined, completedAt: undefined,
      };
      this.updateResearchTask(queued);
      this.clearResearchTermMarkerTask(current.outputMessageId);
      // 清空旧事件流：新生成是全新一轮，旧 delta/completed 重放会提前终止前端连接
      // 并把旧任务快照覆盖回视图（与 retry 默认清空的先例一致）。
      this.db().prepare("DELETE FROM research_task_events WHERE task_id = ?").run(task.id);
    });
    if (!queued) throw new Error("Research task regenerate was not persisted");
    return queued;
  }

  async saveResearchTaskStreamCheckpoint(taskId: string, content: string, protocolPrefix?: string): Promise<void> {
    this.transaction(() => {
      const task = this.getResearchTask(taskId);
      if (!task) throw new Error("Research task not found");
      const updatedAt = new Date().toISOString();
      this.updateResearchTask({ ...task, streamCheckpoint: { content, updatedAt, ...(protocolPrefix ? { protocolPrefix } : {}) }, updatedAt });
    });
  }

  async clearResearchTaskStreamCheckpoint(taskId: string): Promise<void> {
    this.transaction(() => {
      const task = this.getResearchTask(taskId);
      if (!task) throw new Error("Research task not found");
      const { streamCheckpoint: _dropped, ...rest } = task;
      this.updateResearchTask({ ...rest, updatedAt: new Date().toISOString() });
    });
  }

  async saveResearchTaskBodyPlan(taskId: string, bodyPlan: ResearchBodyPlan): Promise<void> {
    this.transaction(() => {
      const task = this.getResearchTask(taskId);
      if (!task) throw new Error("Research task not found");
      this.updateResearchTask({ ...task, bodyPlan, updatedAt: new Date().toISOString() });
    });
  }

  async saveResearchTaskContextAssemblySnapshot(taskId: string, snapshot: ResearchContextAssemblySnapshot): Promise<void> {
    this.transaction(() => {
      const task = this.getResearchTask(taskId);
      if (!task) throw new Error("Research task not found");
      const observations = snapshot.assemblies.map((entry) => observeContextAssembly(entry.audit));
      this.updateResearchTask({
        ...task,
        contextAssemblySnapshot: snapshot,
        contextExplanations: contextExplanationCodes(observations, task.contextExplanations?.includes("retrieval_degraded")),
        updatedAt: new Date().toISOString(),
      });
    });
  }

  async saveResearchTaskConversationContextSnapshot(taskId: string, snapshot: ConversationContext): Promise<void> {
    this.transaction(() => {
      const task = this.getResearchTask(taskId);
      if (!task) throw new Error("Research task not found");
      if ((task.generationAttempt ?? 1) !== snapshot.generationAttempt) {
        throw new Error("Conversation context generation attempt does not match the research task");
      }
      if (task.id !== snapshot.taskId || task.inputMessageId !== snapshot.inputMessageId) {
        throw new Error("Conversation context identity does not match the research task");
      }
      this.updateResearchTask({ ...task, conversationContextSnapshot: structuredClone(snapshot), updatedAt: new Date().toISOString() });
    });
  }

  async saveResearchTaskAnswerPlanSnapshot(taskId: string, snapshot: AnswerPlan): Promise<void> {
    this.transaction(() => {
      const task = this.getResearchTask(taskId);
      if (!task) throw new Error("Research task not found");
      if ((task.generationAttempt ?? 1) !== snapshot.generationAttempt) {
        throw new Error("Answer plan generation attempt does not match the research task");
      }
      if (task.id !== snapshot.taskId || task.inputMessageId !== snapshot.inputMessageId || task.outputMessageId !== snapshot.outputMessageId) {
        throw new Error("Answer plan identity does not match the research task");
      }
      this.updateResearchTask({ ...task, answerPlanSnapshot: structuredClone(snapshot), updatedAt: new Date().toISOString() });
    });
  }

  async saveResearchTaskExecutionIntent(taskId: string, intent: ResearchExecutionIntent): Promise<void> {
    this.transaction(() => {
      const task = this.getResearchTask(taskId);
      if (!task) throw new Error("Research task not found");
      this.updateResearchTask({
        ...task,
        provider: intent.model.provider,
        model: intent.model.model,
        webSearchMode: intent.webSearch.mode,
        thinkingEnabled: intent.thinking.applied,
        executionIntent: structuredClone(intent),
        updatedAt: new Date().toISOString(),
      });
    });
  }

  async saveResearchTaskWebSearchAudit(taskId: string, audit: ResearchWebSearchAudit): Promise<void> {
    this.transaction(() => {
      const task = this.getResearchTask(taskId);
      if (!task) throw new Error("Research task not found");
      this.updateResearchTask({ ...task, webSearchAudit: structuredClone(audit), updatedAt: new Date().toISOString() });
    });
  }

  getResearchTaskSnapshot(id: string): {
    task: ResearchTaskRecord;
    message: ResearchMessageRecord;
    events: ResearchTaskEvent[];
    snapshotSeq: number;
  } | undefined {
    return this.transaction(() => {
      const task = this.getResearchTask(id);
      if (!task) return undefined;
      const message = this.getResearchMessage(task.outputMessageId);
      if (!message) return undefined;
      const rows = this.db().prepare(
        "SELECT sequence, event_type, created_at, data_json FROM research_task_events WHERE task_id = ? AND event_type IN ('execution', 'activity') ORDER BY sequence",
      ).all(id) as Array<{ sequence: number; event_type: "execution" | "activity"; created_at: string; data_json: string }>;
      const events = rows.map((row) => ({
        id: row.sequence,
        type: row.event_type,
        taskId: id,
        createdAt: row.created_at,
        ...JSON.parse(row.data_json),
      }) as ResearchTaskEvent);
      const seqRow = this.db().prepare(
        "SELECT COALESCE(MAX(sequence), 0) AS seq FROM research_task_events WHERE task_id = ?",
      ).get(id) as { seq: number };
      return { task, message, events, snapshotSeq: seqRow.seq };
    });
  }

  listResearchTaskEvents(taskId: string, afterId = 0): ResearchTaskEvent[] {
    const rows = this.db().prepare("SELECT sequence, event_type, created_at, data_json FROM research_task_events WHERE task_id = ? AND sequence > ? ORDER BY sequence")
      .all(taskId, afterId) as Array<{ sequence: number; event_type: "snapshot" | "delta" | "process_step" | "process_step_delta" | "body_demoted_to_commentary" | "citation_candidate" | "search_call" | "search_citation" | "web_search" | "execution" | "activity" | "material_activity" | "completed" | "failed" | "stopped"; created_at: string; data_json: string }>;
    return this.mapResearchTaskEvents(taskId, rows);
  }

  listResearchTaskEventsByTypes(taskId: string, eventTypes: readonly string[], afterId = 0): ResearchTaskEvent[] {
    const uniqueTypes = [...new Set(eventTypes.filter((type) => typeof type === "string" && type.length > 0))];
    if (uniqueTypes.length === 0) return [];
    const stmt = this.db().prepare(
      "SELECT sequence, event_type, created_at, data_json FROM research_task_events WHERE task_id = ? AND event_type = ? AND sequence > ? ORDER BY sequence",
    );
    type Row = { sequence: number; event_type: "snapshot" | "delta" | "process_step" | "process_step_delta" | "body_demoted_to_commentary" | "citation_candidate" | "search_call" | "search_citation" | "web_search" | "execution" | "activity" | "material_activity" | "completed" | "failed" | "stopped"; created_at: string; data_json: string };
    const rows: Row[] = [];
    for (const eventType of uniqueTypes) {
      rows.push(...(stmt.all(taskId, eventType, afterId) as Row[]));
    }
    if (uniqueTypes.length > 1) {
      rows.sort((a, b) => a.sequence - b.sequence);
    }
    return this.mapResearchTaskEvents(taskId, rows);
  }

  private mapResearchTaskEvents(
    taskId: string,
    rows: ReadonlyArray<{ sequence: number; event_type: "snapshot" | "delta" | "process_step" | "process_step_delta" | "body_demoted_to_commentary" | "citation_candidate" | "search_call" | "search_citation" | "web_search" | "execution" | "activity" | "material_activity" | "completed" | "failed" | "stopped"; created_at: string; data_json: string }>,
  ): ResearchTaskEvent[] {
    return rows.map((row) => {
      const event = { id: row.sequence, type: row.event_type, createdAt: row.created_at, ...JSON.parse(row.data_json) } as ResearchTaskEvent;
      if (event.type === "snapshot") {
        return {
          ...event,
          snapshotSeq: typeof event.snapshotSeq === "number" ? event.snapshotSeq : row.sequence,
          message: this.publicResearchMessage(event.message),
        };
      }
      if (event.type === "delta" || event.type === "execution" || event.type === "activity" || event.type === "material_activity" || event.type === "process_step" || event.type === "process_step_delta") {
        return { ...event, taskId };
      }
      return "message" in event && event.message ? { ...event, message: this.publicResearchMessage(event.message) } : event;
    });
  }

  listRecoverableResearchTasks(): ResearchTaskRecord[] {
    return this.listRecords<ResearchTaskRecord>("SELECT record_json FROM research_tasks WHERE status = 'queued' ORDER BY created_at");
  }

  failInterruptedResearchTasks(): number {
    const interrupted = this.listRecords<ResearchTaskRecord>("SELECT record_json FROM research_tasks WHERE status IN ('streaming', 'running') ORDER BY created_at");
    if (!interrupted.length) return 0;
    this.transaction(() => {
      for (const task of interrupted) {
        const message = this.getResearchMessage(task.outputMessageId);
        if (!message || message.termPreviewId) continue;
        const now = new Date().toISOString();
        this.finalizeRunningProcessSteps(message.id, task.generationAttempt ?? 1, "stopped", now);
        const failedMessage: ResearchMessageRecord = { ...message, status: "failed", updatedAt: now };
        const failedTask: ResearchTaskRecord = {
          ...task, status: "failed", retryable: true, updatedAt: now, completedAt: now,
          error: { code: "service_restarted", message: "服务在生成过程中重启。已保存输入和部分内容，可以重试。" },
        };
        this.updateResearchMessage(failedMessage);
        this.updateResearchTask(failedTask);
        if (task.executionIntent?.taskMode === "material_research") {
          const run = this.getMaterialResearchRun(task.id, task.generationAttempt ?? 1);
          if (run) {
            const startedAt = run.startedAt ?? task.startedAt ?? run.createdAt;
            const activity: MaterialResearchActivity = {
              stage: run.stage,
              status: "failed",
              generationAttempt: run.generationAttempt,
              elapsedMs: Math.max(0, Date.parse(now) - Date.parse(startedAt)),
              materialCount: task.executionIntent.materialResearch?.snapshots.length ?? 0,
              adoptedFragmentCount: run.retrievalLocators?.length ?? 0,
              webSearchRoute: task.executionIntent.materialResearch?.webSearchRoute ?? "disabled",
              reasonCode: "service_restarted",
            };
            this.upsertMaterialResearchRun({ ...run, status: "failed", activities: [...run.activities, activity], completedAt: now, updatedAt: now });
            this.insertResearchEvent(task.id, "material_activity", now, { activity });
          }
        }
        const hydratedFailed = this.hydrateResearchMessagesProcessSteps([failedMessage])[0]!;
        this.insertResearchEvent(task.id, "failed", now, { task: failedTask, message: hydratedFailed });
        this.pruneTerminalResearchTaskEvents(task.id);
      }
    });
    return interrupted.length;
  }

  getResearchTermPreview(id: string): ResearchTermPreviewRecord | undefined {
    return this.getRecord<ResearchTermPreviewRecord>("SELECT record_json FROM research_term_previews WHERE id = ?", id);
  }

  findResearchTermPreview(nodeId: string, markerKey: string): ResearchTermPreviewRecord | undefined {
    return this.getRecord<ResearchTermPreviewRecord>("SELECT record_json FROM research_term_previews WHERE node_id = ? AND marker_key = ?", nodeId, markerKey);
  }

  listResearchTermPreviewsByNode(nodeId: string): ResearchTermPreviewRecord[] {
    return this.listRecords<ResearchTermPreviewRecord>(
      "SELECT record_json FROM research_term_previews WHERE node_id = ? ORDER BY created_at DESC, id DESC",
      nodeId,
    );
  }

  async createResearchPermanentEdge(edge: ResearchPermanentEdgeRecord): Promise<ResearchPermanentEdgeRecord> {
    if (!isResearchPermanentEdge(edge)) throw new Error("Target permanent edge kind must be parent-child or fused-from");
    if (edge.fromNodeId === edge.toNodeId) throw new Error("A permanent edge requires two distinct formal research nodes");
    const fromNode = this.getResearchNode(edge.fromNodeId);
    const toNode = this.getResearchNode(edge.toNodeId);
    if (!fromNode || !toNode) throw new Error("Permanent edges can connect only formal research nodes");
    if (edge.kind === "parent-child" && toNode.parentNodeId !== fromNode.id) {
      throw new Error("Parent-child permanent edge must match immutable node lineage");
    }
    if (edge.kind === "fused-from" && !toNode.isFusionNode) {
      throw new Error("Fused-from permanent edge must point to a formal fusion node");
    }
    return this.createResearchEdge(edge) as Promise<ResearchPermanentEdgeRecord>;
  }

  listResearchPermanentEdges(): ResearchPermanentEdgeRecord[] {
    return this.listAllResearchEdges().filter(isResearchPermanentEdge);
  }

  async createTemporaryFusionBundle(bundle: ResearchTemporaryFusionBundle): Promise<ResearchTemporaryFusionBundle> {
    validateTemporaryFusionBundle(bundle.node, bundle.activeDraft, bundle.candidateSources);
    let persisted: ResearchTemporaryFusionBundle | undefined;
    this.transaction(() => {
      const existing = this.getRecord<ResearchTemporaryFusionNodeRecord>(
        "SELECT record_json FROM research_temporary_fusion_nodes WHERE creation_key = ?",
        bundle.node.creationKey,
      );
      if (existing) {
        persisted = this.getTemporaryFusionBundle(existing.id);
        return;
      }
      this.db().prepare(`INSERT INTO research_temporary_fusion_nodes
        (id, creation_key, active_draft_version_id, status, created_at, updated_at, record_json)
        VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .run(bundle.node.id, bundle.node.creationKey, bundle.node.activeDraftVersionId, bundle.node.status,
          bundle.node.createdAt, bundle.node.updatedAt, JSON.stringify(bundle.node));
      this.db().prepare(`INSERT INTO research_fusion_draft_versions
        (id, temporary_fusion_node_id, version, evidence_status, created_at, record_json)
        VALUES (?, ?, ?, ?, ?, ?)`)
        .run(bundle.activeDraft.id, bundle.activeDraft.temporaryFusionNodeId, bundle.activeDraft.version,
          bundle.activeDraft.evidenceStatus, bundle.activeDraft.createdAt, JSON.stringify(bundle.activeDraft));
      const insertSource = this.db().prepare(`INSERT INTO research_candidate_source_connections
        (id, temporary_fusion_node_id, source_node_id, body_version_id, source_health, created_at, record_json)
        VALUES (?, ?, ?, ?, ?, ?, ?)`);
      for (const source of bundle.candidateSources) {
        if (!this.getResearchNode(source.sourceNodeId)) {
          throw new Error(`Temporary fusion source is missing: ${source.sourceNodeId}`);
        }
        insertSource.run(source.id, source.temporaryFusionNodeId, source.sourceNodeId, source.bodyVersionId,
          source.sourceHealth, source.createdAt, JSON.stringify(source));
      }
      persisted = bundle;
    });
    if (!persisted) throw new Error("Temporary fusion bundle was not persisted");
    return persisted;
  }

  getTemporaryFusionNode(id: string): ResearchTemporaryFusionNodeRecord | undefined {
    return this.getRecord<ResearchTemporaryFusionNodeRecord>(
      "SELECT record_json FROM research_temporary_fusion_nodes WHERE id = ?",
      id,
    );
  }

  findTemporaryFusionNodeByCreationKey(creationKey: string): ResearchTemporaryFusionNodeRecord | undefined {
    return this.getRecord<ResearchTemporaryFusionNodeRecord>(
      "SELECT record_json FROM research_temporary_fusion_nodes WHERE creation_key = ?",
      creationKey,
    );
  }

  getTemporaryFusionBundle(id: string): ResearchTemporaryFusionBundle | undefined {
    const node = this.getTemporaryFusionNode(id);
    if (!node) return undefined;
    const activeDraft = this.getRecord<ResearchFusionDraftVersionRecord>(
      "SELECT record_json FROM research_fusion_draft_versions WHERE id = ? AND temporary_fusion_node_id = ?",
      node.activeDraftVersionId, node.id,
    );
    if (!activeDraft) throw new Error(`Temporary fusion ${id} references a missing active draft`);
    const candidateSources = this.listRecords<ResearchCandidateSourceConnectionRecord>(
      "SELECT record_json FROM research_candidate_source_connections WHERE temporary_fusion_node_id = ? ORDER BY created_at, id",
      node.id,
    );
    return { node, activeDraft, candidateSources };
  }

  listTemporaryFusionDraftVersions(temporaryFusionNodeId: string): ResearchFusionDraftVersionRecord[] {
    return this.listRecords<ResearchFusionDraftVersionRecord>(
      "SELECT record_json FROM research_fusion_draft_versions WHERE temporary_fusion_node_id = ? ORDER BY version DESC, id DESC",
      temporaryFusionNodeId,
    );
  }

  listTemporaryFusionDraftRevalidationTasks(temporaryFusionNodeId: string): ResearchFusionDraftRevalidationTaskRecord[] {
    return this.listRecords<ResearchFusionDraftRevalidationTaskRecord>(
      "SELECT record_json FROM research_fusion_draft_revalidation_tasks WHERE temporary_fusion_node_id = ? ORDER BY created_at, id",
      temporaryFusionNodeId,
    );
  }

  async createTemporaryFusionDraftVersion(input: { node: ResearchTemporaryFusionNodeRecord; draft: ResearchFusionDraftVersionRecord; tasks: ResearchFusionDraftRevalidationTaskRecord[]; expectedDraftVersionId: string }): Promise<void> {
    this.transaction(() => {
      const current = this.getTemporaryFusionNode(input.node.id);
      if (!current) throw new Error("Temporary fusion not found");
      if (current.confirmedAt) throw new Error("Temporary fusion is already confirmed");
      if (current.activeDraftVersionId !== input.expectedDraftVersionId) throw new Error("Temporary fusion draft version conflict");
      if (input.draft.temporaryFusionNodeId !== current.id || input.node.activeDraftVersionId !== input.draft.id) throw new Error("Temporary fusion draft identity is invalid");
      const previous = this.getRecord<ResearchFusionDraftVersionRecord>("SELECT record_json FROM research_fusion_draft_versions WHERE id = ? AND temporary_fusion_node_id = ?", current.activeDraftVersionId, current.id);
      if (!previous || input.draft.version !== previous.version + 1) throw new Error("Temporary fusion draft version must advance by one");
      this.db().prepare(`INSERT INTO research_fusion_draft_versions (id, temporary_fusion_node_id, version, evidence_status, created_at, record_json) VALUES (?, ?, ?, ?, ?, ?)`)
        .run(input.draft.id, input.draft.temporaryFusionNodeId, input.draft.version, input.draft.evidenceStatus, input.draft.createdAt, JSON.stringify(input.draft));
      this.db().prepare(`UPDATE research_temporary_fusion_nodes SET active_draft_version_id = ?, updated_at = ?, record_json = ? WHERE id = ?`)
        .run(input.node.activeDraftVersionId, input.node.updatedAt, JSON.stringify(input.node), input.node.id);
      const insertTask = this.db().prepare(`INSERT INTO research_fusion_draft_revalidation_tasks (id, temporary_fusion_node_id, draft_version_id, judgment_id, status, retryable, created_at, updated_at, record_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      for (const task of input.tasks) insertTask.run(task.id, task.temporaryFusionNodeId, task.draftVersionId, task.judgmentId, task.status, task.retryable ? 1 : 0, task.createdAt, task.updatedAt, JSON.stringify(task));
    });
  }

  claimTemporaryFusionDraftRevalidationTask(id: string): ResearchFusionDraftRevalidationTaskRecord | undefined {
    let claimed: ResearchFusionDraftRevalidationTaskRecord | undefined;
    this.transaction(() => {
      const task = this.getRecord<ResearchFusionDraftRevalidationTaskRecord>("SELECT record_json FROM research_fusion_draft_revalidation_tasks WHERE id = ?", id);
      if (!task || task.status !== "queued") return;
      claimed = { ...task, status: "running", retryable: false, updatedAt: new Date().toISOString() };
      this.db().prepare(`UPDATE research_fusion_draft_revalidation_tasks SET status = ?, retryable = ?, updated_at = ?, record_json = ? WHERE id = ?`)
        .run(claimed.status, 0, claimed.updatedAt, JSON.stringify(claimed), claimed.id);
    });
    return claimed;
  }

  async completeTemporaryFusionDraftRevalidationTask(id: string, status: ResearchFusionEvidenceStatus): Promise<void> {
    this.transaction(() => {
      const task = this.getRecord<ResearchFusionDraftRevalidationTaskRecord>("SELECT record_json FROM research_fusion_draft_revalidation_tasks WHERE id = ?", id);
      if (!task || task.status !== "running") throw new Error("Temporary fusion draft revalidation task is not running");
      const draft = this.getRecord<ResearchFusionDraftVersionRecord>("SELECT record_json FROM research_fusion_draft_versions WHERE id = ? AND temporary_fusion_node_id = ?", task.draftVersionId, task.temporaryFusionNodeId);
      if (!draft) throw new Error("Temporary fusion draft revalidation task references a missing draft");
      const judgments = (draft.judgments ?? []).map((judgment) => judgment.id === task.judgmentId ? { ...judgment, evidenceStatus: status } : judgment);
      const evidenceStatus = judgments.some((judgment) => judgment.evidenceStatus === "invalid") ? "invalid" : judgments.some((judgment) => judgment.evidenceStatus === "pending") ? "pending" : "verified";
      const updatedDraft = { ...draft, judgments, evidenceStatus };
      const updatedTask = { ...task, status: "completed" as const, retryable: false, error: undefined, updatedAt: new Date().toISOString() };
      this.db().prepare(`UPDATE research_fusion_draft_versions SET evidence_status = ?, record_json = ? WHERE id = ?`).run(updatedDraft.evidenceStatus, JSON.stringify(updatedDraft), updatedDraft.id);
      this.db().prepare(`UPDATE research_fusion_draft_revalidation_tasks SET status = ?, retryable = ?, updated_at = ?, record_json = ? WHERE id = ?`).run(updatedTask.status, 0, updatedTask.updatedAt, JSON.stringify(updatedTask), updatedTask.id);
    });
  }

  async failTemporaryFusionDraftRevalidationTask(id: string, error: { code: string; message: string }): Promise<void> {
    this.transaction(() => {
      const task = this.getRecord<ResearchFusionDraftRevalidationTaskRecord>("SELECT record_json FROM research_fusion_draft_revalidation_tasks WHERE id = ?", id);
      if (!task || task.status !== "running") throw new Error("Temporary fusion draft revalidation task is not running");
      const updated = { ...task, status: "failed" as const, retryable: true, error, updatedAt: new Date().toISOString() };
      this.db().prepare(`UPDATE research_fusion_draft_revalidation_tasks SET status = ?, retryable = ?, updated_at = ?, record_json = ? WHERE id = ?`).run(updated.status, 1, updated.updatedAt, JSON.stringify(updated), updated.id);
    });
  }

  requeueInterruptedTemporaryFusionDraftRevalidationTasks(): number {
    let count = 0;
    this.transaction(() => {
      const tasks = this.listRecords<ResearchFusionDraftRevalidationTaskRecord>("SELECT record_json FROM research_fusion_draft_revalidation_tasks WHERE status = 'running' ORDER BY created_at, id");
      const statement = this.db().prepare(`UPDATE research_fusion_draft_revalidation_tasks SET status = ?, retryable = ?, updated_at = ?, record_json = ? WHERE id = ?`);
      for (const task of tasks) {
        const updated = { ...task, status: "queued" as const, retryable: false, updatedAt: new Date().toISOString() };
        statement.run(updated.status, 0, updated.updatedAt, JSON.stringify(updated), updated.id);
        count += 1;
      }
    });
    return count;
  }

  listTemporaryFusionNodes(): ResearchTemporaryFusionNodeRecord[] {
    return this.listRecords<ResearchTemporaryFusionNodeRecord>(
      "SELECT record_json FROM research_temporary_fusion_nodes WHERE status = 'active' AND confirmed_at IS NULL ORDER BY created_at, id",
    );
  }

  async deleteTemporaryFusionNode(id: string): Promise<boolean> {
    return (await this.deleteTemporaryFusionNodes([id])).deletedIds.length === 1;
  }

  /**
   * T03：一次请求只删除明确给出的临时聚合根。SQLite 级联删除草案与候选来源连接；
   * 正式节点、正文和永久边不在该外键树中，因此不会被此操作触及。
   */
  async deleteTemporaryFusionNodes(ids: readonly string[]): Promise<{ deletedIds: string[]; missingIds: string[] }> {
    const uniqueIds = [...new Set(ids)];
    const deletedIds: string[] = [];
    this.transaction(() => {
      const remove = this.db().prepare("DELETE FROM research_temporary_fusion_nodes WHERE id = ? AND confirmed_at IS NULL");
      for (const id of uniqueIds) {
        if (remove.run(id).changes === 1) deletedIds.push(id);
      }
    });
    const deletedSet = new Set(deletedIds);
    return { deletedIds, missingIds: uniqueIds.filter((id) => !deletedSet.has(id)) };
  }

  /** T03：清空对象固定为全部临时融合聚合根，返回实际删除数以支持幂等重试。 */
  async clearTemporaryFusionNodes(): Promise<number> {
    let deletedCount = 0;
    this.transaction(() => {
      deletedCount = Number(this.db().prepare("DELETE FROM research_temporary_fusion_nodes WHERE confirmed_at IS NULL").run().changes);
    });
    return deletedCount;
  }

  getTemporaryFusionMessage(id: string): ResearchTemporaryFusionMessageRecord | undefined {
    return this.getRecord<ResearchTemporaryFusionMessageRecord>("SELECT record_json FROM research_temporary_fusion_messages WHERE id = ?", id);
  }

  listTemporaryFusionMessages(temporaryFusionNodeId: string): ResearchTemporaryFusionMessageRecord[] {
    return this.listRecords<ResearchTemporaryFusionMessageRecord>(
      "SELECT record_json FROM research_temporary_fusion_messages WHERE temporary_fusion_node_id = ? ORDER BY created_at, id",
      temporaryFusionNodeId,
    );
  }

  getTemporaryFusionTask(id: string): ResearchTemporaryFusionTaskRecord | undefined {
    return this.getRecord<ResearchTemporaryFusionTaskRecord>("SELECT record_json FROM research_temporary_fusion_tasks WHERE id = ?", id);
  }

  findTemporaryFusionTaskByIdempotencyKey(temporaryFusionNodeId: string, idempotencyKey: string): ResearchTemporaryFusionTaskRecord | undefined {
    return this.getRecord<ResearchTemporaryFusionTaskRecord>(
      "SELECT record_json FROM research_temporary_fusion_tasks WHERE temporary_fusion_node_id = ? AND idempotency_key = ?",
      temporaryFusionNodeId, idempotencyKey,
    );
  }

  listTemporaryFusionTasks(temporaryFusionNodeId: string): ResearchTemporaryFusionTaskRecord[] {
    return this.listRecords<ResearchTemporaryFusionTaskRecord>(
      "SELECT record_json FROM research_temporary_fusion_tasks WHERE temporary_fusion_node_id = ? ORDER BY created_at, id",
      temporaryFusionNodeId,
    );
  }

  async createTemporaryFusionTurn(input: ResearchTemporaryFusionMessageRecord, output: ResearchTemporaryFusionMessageRecord, task: ResearchTemporaryFusionTaskRecord): Promise<ResearchTemporaryFusionTurnAccepted> {
    let accepted: ResearchTemporaryFusionTurnAccepted | undefined;
    this.transaction(() => {
      const existing = this.findTemporaryFusionTaskByIdempotencyKey(task.temporaryFusionNodeId, task.idempotencyKey);
      if (existing) {
        const existingInput = this.getTemporaryFusionMessage(existing.inputMessageId);
        const existingOutput = this.getTemporaryFusionMessage(existing.outputMessageId);
        if (!existingInput || !existingOutput) throw new Error("Temporary fusion task references incomplete messages");
        accepted = { inputMessage: existingInput, outputMessage: existingOutput, task: existing };
        return;
      }
      const node = this.getTemporaryFusionNode(task.temporaryFusionNodeId);
      if (!node || node.confirmedAt) throw new Error("Temporary fusion not found");
      const insertMessage = this.db().prepare("INSERT INTO research_temporary_fusion_messages (id, temporary_fusion_node_id, role, status, created_at, updated_at, record_json) VALUES (?, ?, ?, ?, ?, ?, ?)");
      insertMessage.run(input.id, input.temporaryFusionNodeId, input.role, input.status, input.createdAt, input.updatedAt, JSON.stringify(input));
      insertMessage.run(output.id, output.temporaryFusionNodeId, output.role, output.status, output.createdAt, output.updatedAt, JSON.stringify(output));
      this.db().prepare("INSERT INTO research_temporary_fusion_tasks (id, temporary_fusion_node_id, input_message_id, output_message_id, idempotency_key, status, retryable, created_at, updated_at, record_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(task.id, task.temporaryFusionNodeId, task.inputMessageId, task.outputMessageId, task.idempotencyKey, task.status, 0, task.createdAt, task.updatedAt, JSON.stringify(task));
      accepted = { inputMessage: input, outputMessage: output, task };
    });
    if (!accepted) throw new Error("Temporary fusion turn was not persisted");
    return accepted;
  }

  claimTemporaryFusionTask(id: string, provider?: string, model?: string): ResearchTemporaryFusionTaskRecord | undefined {
    let claimed: ResearchTemporaryFusionTaskRecord | undefined;
    this.transaction(() => {
      const current = this.getTemporaryFusionTask(id);
      if (!current || current.status !== "queued") return;
      const now = new Date().toISOString();
      const next: ResearchTemporaryFusionTaskRecord = { ...current, status: "running", retryable: false, provider, model, error: undefined, startedAt: now, completedAt: undefined, updatedAt: now };
      const changed = this.db().prepare("UPDATE research_temporary_fusion_tasks SET status = ?, retryable = 0, updated_at = ?, record_json = ? WHERE id = ? AND status = 'queued'")
        .run(next.status, now, JSON.stringify(next), id).changes;
      if (changed !== 1) return;
      this.updateTemporaryFusionMessage({ ...this.getTemporaryFusionMessage(next.outputMessageId)!, status: "streaming", updatedAt: now });
      claimed = next;
    });
    return claimed;
  }

  async appendTemporaryFusionTaskDelta(id: string, delta: string): Promise<void> {
    this.transaction(() => {
      const task = this.getTemporaryFusionTask(id);
      if (!task || task.status !== "running") throw new Error("Temporary fusion task is not running");
      const message = this.getTemporaryFusionMessage(task.outputMessageId);
      if (!message) throw new Error("Temporary fusion output message not found");
      const now = new Date().toISOString();
      this.updateTemporaryFusionMessage({ ...message, content: message.content + delta, status: "streaming", updatedAt: now });
      this.updateTemporaryFusionTask({ ...task, updatedAt: now });
    });
  }

  async completeTemporaryFusionTask(id: string): Promise<void> {
    this.transaction(() => {
      const task = this.getTemporaryFusionTask(id);
      if (!task || task.status !== "running") throw new Error("Temporary fusion task is not running");
      const message = this.getTemporaryFusionMessage(task.outputMessageId);
      if (!message) throw new Error("Temporary fusion output message not found");
      const now = new Date().toISOString();
      this.updateTemporaryFusionMessage({ ...message, status: "completed", updatedAt: now });
      this.updateTemporaryFusionTask({ ...task, status: "completed", retryable: false, updatedAt: now, completedAt: now });
    });
  }

  async failTemporaryFusionTask(task: ResearchTemporaryFusionTaskRecord, error: { code: string; message: string }): Promise<void> {
    this.transaction(() => {
      const current = this.getTemporaryFusionTask(task.id);
      if (!current || (current.status !== "queued" && current.status !== "running")) return;
      const message = this.getTemporaryFusionMessage(current.outputMessageId);
      if (!message) throw new Error("Temporary fusion output message not found");
      const now = new Date().toISOString();
      this.updateTemporaryFusionMessage({ ...message, status: "failed", updatedAt: now });
      this.updateTemporaryFusionTask({ ...current, status: "failed", retryable: true, error, updatedAt: now, completedAt: now });
    });
  }

  async cancelTemporaryFusionTask(id: string): Promise<ResearchTemporaryFusionTaskRecord> {
    let cancelled: ResearchTemporaryFusionTaskRecord | undefined;
    this.transaction(() => {
      const current = this.getTemporaryFusionTask(id);
      if (!current || (current.status !== "queued" && current.status !== "running")) throw new Error("Temporary fusion task is not cancellable");
      const now = new Date().toISOString();
      cancelled = { ...current, status: "cancelled", retryable: false, updatedAt: now, completedAt: now };
      this.updateTemporaryFusionMessage({ ...this.getTemporaryFusionMessage(current.outputMessageId)!, status: "cancelled", updatedAt: now });
      this.updateTemporaryFusionTask(cancelled);
    });
    if (!cancelled) throw new Error("Temporary fusion task was not cancelled");
    return cancelled;
  }

  async retryTemporaryFusionTask(id: string): Promise<ResearchTemporaryFusionTaskRecord> {
    let queued: ResearchTemporaryFusionTaskRecord | undefined;
    this.transaction(() => {
      const current = this.getTemporaryFusionTask(id);
      if (!current || current.status !== "failed" || !current.retryable) throw new Error("Temporary fusion task is not retryable");
      const now = new Date().toISOString();
      queued = { ...current, status: "queued", retryable: false, error: undefined, updatedAt: now, startedAt: undefined, completedAt: undefined };
      this.updateTemporaryFusionMessage({ ...this.getTemporaryFusionMessage(current.outputMessageId)!, content: "", status: "pending", updatedAt: now });
      this.updateTemporaryFusionTask(queued);
    });
    if (!queued) throw new Error("Temporary fusion task was not retried");
    return queued;
  }

  listRecoverableTemporaryFusionTasks(): ResearchTemporaryFusionTaskRecord[] {
    return this.listRecords<ResearchTemporaryFusionTaskRecord>("SELECT record_json FROM research_temporary_fusion_tasks WHERE status = 'queued' ORDER BY created_at, id");
  }

  requeueInterruptedTemporaryFusionTasks(): number {
    const interrupted = this.listRecords<ResearchTemporaryFusionTaskRecord>("SELECT record_json FROM research_temporary_fusion_tasks WHERE status = 'running'");
    if (!interrupted.length) return 0;
    this.transaction(() => {
      for (const task of interrupted) {
        const now = new Date().toISOString();
        const queued: ResearchTemporaryFusionTaskRecord = { ...task, status: "queued", retryable: false, startedAt: undefined, updatedAt: now };
        this.db().prepare("UPDATE research_temporary_fusion_tasks SET status = 'queued', retryable = 0, updated_at = ?, record_json = ? WHERE id = ? AND status = 'running'")
          .run(now, JSON.stringify(queued), task.id);
        const message = this.getTemporaryFusionMessage(task.outputMessageId);
        if (message) this.updateTemporaryFusionMessage({ ...message, status: "pending", updatedAt: now });
      }
    });
    return interrupted.length;
  }

  async createAssociationHint(hint: ResearchAssociationHintRecord): Promise<ResearchAssociationHintRecord> {
    if (hint.status !== "active") throw new Error("A new association hint must be active");
    if (hint.anchorNodeId === hint.relatedNodeId || !hint.reason.trim() || !hint.evidenceContentKey.trim() || !hint.evidenceKey.trim()
      || !["identity", "shared-concept", "analogy", "contrast"].includes(hint.relationType)) {
      throw new Error("Association hint requires distinct nodes, a verified relation, a reason, and evidence keys");
    }
    if (!this.getResearchNode(hint.anchorNodeId) || !this.getResearchNode(hint.relatedNodeId)) {
      throw new Error("Association hint source is missing");
    }
    const rangesMatch = hint.anchorRanges.length > 0 && hint.relatedRanges.length > 0
      && hint.anchorRanges.every((range) => range.nodeId === hint.anchorNodeId && range.bodyVersionId && range.fragmentId)
      && hint.relatedRanges.every((range) => range.nodeId === hint.relatedNodeId && range.bodyVersionId && range.fragmentId);
    if (!rangesMatch) throw new Error("Association hint evidence must be locatable on both nodes");
    const sameNodePair = (other: ResearchAssociationHintRecord) =>
      (other.anchorNodeId === hint.anchorNodeId && other.relatedNodeId === hint.relatedNodeId)
      || (other.anchorNodeId === hint.relatedNodeId && other.relatedNodeId === hint.anchorNodeId);
    const pairHints = this.listAssociationHints().filter(sameNodePair);
    const existing = pairHints.find((other) => other.id === hint.id || other.evidenceKey === hint.evidenceKey);
    if (existing) return existing;
    // 活跃候选以“无向节点对 + 稳定证据正文”为幂等边界；模型换一种理由措辞不能制造第二条线。
    const sameActiveEvidence = pairHints.find((other) => other.status === "active"
      && other.evidenceContentKey === hint.evidenceContentKey);
    if (sameActiveEvidence) return sameActiveEvidence;
    // ignored/expired 都是终态。同内容不能复活；内容变化后也必须让用户可见理由
    // 发生实质变化，单纯换关系类型不能再次打扰用户。
    const normalizeReason = (value: string) => value.normalize("NFKC").replace(/\s+/g, " ").trim();
    const suppressed = pairHints.find((other) => other.status !== "active"
      && (other.evidenceContentKey === hint.evidenceContentKey
        || normalizeReason(other.reason) === normalizeReason(hint.reason)));
    if (suppressed) return suppressed;
    this.db().prepare(`INSERT INTO research_association_hints
      (id, anchor_node_id, related_node_id, evidence_key, status, created_at, updated_at, record_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(hint.id, hint.anchorNodeId, hint.relatedNodeId, hint.evidenceKey, hint.status,
        hint.createdAt, hint.updatedAt, JSON.stringify(hint));
    return hint;
  }

  async saveAssociationHint(hint: ResearchAssociationHintRecord): Promise<void> {
    const existing = this.getRecord<ResearchAssociationHintRecord>(
      "SELECT record_json FROM research_association_hints WHERE id = ?", hint.id,
    );
    if (!existing) throw new Error("Association hint not found");
    if (existing.status !== "active" && hint.status !== existing.status) {
      throw new Error("Ignored or expired association hint cannot transition to another state");
    }
    const result = this.db().prepare("UPDATE research_association_hints SET status = ?, updated_at = ?, record_json = ? WHERE id = ? AND status = ?")
      .run(hint.status, hint.updatedAt, JSON.stringify(hint), hint.id, existing.status);
    if (result.changes === 1) return;
    // 并发的忽略/过期只允许第一个 active→terminal 条件更新获胜；落败者保留已落库终态。
    if (!this.getRecord<ResearchAssociationHintRecord>("SELECT record_json FROM research_association_hints WHERE id = ?", hint.id)) {
      throw new Error("Association hint not found");
    }
  }

  listAssociationHints(status?: ResearchAssociationHintRecord["status"]): ResearchAssociationHintRecord[] {
    const records = status
      ? this.listRecords<ResearchAssociationHintRecord>("SELECT record_json FROM research_association_hints WHERE status = ? ORDER BY updated_at, id", status)
      : this.listRecords<ResearchAssociationHintRecord>("SELECT record_json FROM research_association_hints ORDER BY updated_at, id");
    return status === "active" ? records.sort(compareAssociationHintsByValue) : records;
  }

  async createConfirmedFusionSnapshot(snapshot: ResearchConfirmedFusionSnapshotRecord): Promise<ResearchConfirmedFusionSnapshotRecord> {
    const existing = this.getConfirmedFusionSnapshot(snapshot.fusionNodeId);
    if (existing) {
      if (JSON.stringify(existing) !== JSON.stringify(snapshot)) throw new Error("Confirmed fusion snapshot is immutable");
      return existing;
    }
    const fusionNode = this.getResearchNode(snapshot.fusionNodeId);
    const sourceNodeIds = new Set(snapshot.directSources.map((source) => source.sourceNodeId));
    const sourcesAreValid = snapshot.directSources.length >= 2
      && sourceNodeIds.size === snapshot.directSources.length
      && snapshot.directSources.every((source) => this.getResearchNode(source.sourceNodeId)
        && source.bodyVersionId.trim() && source.fragmentIds.length > 0);
    if (!fusionNode?.isFusionNode || !sourcesAreValid || !snapshot.body.trim() || !snapshot.contentHash.trim()) {
      throw new Error("Confirmed fusion snapshot requires a formal fusion node, fixed body, and two sources");
    }
    this.db().prepare(`INSERT INTO research_confirmed_fusion_snapshots
      (fusion_node_id, confirmed_draft_version_id, confirmed_at, record_json) VALUES (?, ?, ?, ?)`)
      .run(snapshot.fusionNodeId, snapshot.confirmedDraftVersionId, snapshot.confirmedAt, JSON.stringify(snapshot));
    return snapshot;
  }

  getConfirmedFusionSnapshot(fusionNodeId: string): ResearchConfirmedFusionSnapshotRecord | undefined {
    return this.getRecord<ResearchConfirmedFusionSnapshotRecord>(
      "SELECT record_json FROM research_confirmed_fusion_snapshots WHERE fusion_node_id = ?", fusionNodeId,
    );
  }

  listConfirmedFusionSourceHealth(): Array<{ fusionNodeId: string; sourceHealth: ResearchSourceHealth }> {
    const snapshots = this.listRecords<ResearchConfirmedFusionSnapshotRecord>("SELECT record_json FROM research_confirmed_fusion_snapshots ORDER BY fusion_node_id");
    return snapshots.flatMap((snapshot) => {
      const draft = this.getRecord<ResearchFusionDraftVersionRecord>("SELECT record_json FROM research_fusion_draft_versions WHERE id = ?", snapshot.confirmedDraftVersionId);
      if (!draft) return [];
      const directSourceKeys = new Set(snapshot.directSources.map((source) => `${source.sourceNodeId}\u0000${source.bodyVersionId}`));
      return this.listRecords<ResearchCandidateSourceConnectionRecord>(
        "SELECT record_json FROM research_candidate_source_connections WHERE temporary_fusion_node_id = ? ORDER BY created_at, id",
        draft.temporaryFusionNodeId,
      ).flatMap((source) => directSourceKeys.has(`${source.sourceNodeId}\u0000${source.bodyVersionId}`)
        ? [{ fusionNodeId: snapshot.fusionNodeId, sourceHealth: source.sourceHealth }]
        : []);
    });
  }

  /**
   * T06：确认只转换同一临时身份，绝不重新生成正文或复制出第二个融合节点。
   * 临时聚合根保留为已关闭的审计记录；正式节点、根容器、快照和永久来源边必须同成同败。
   */
  async confirmTemporaryFusionInPlace(
    temporaryFusionNodeId: string,
    expectedDraftVersionId: string,
    confirmedAt: string,
  ): Promise<ConfirmTemporaryFusionResult> {
    let result: ConfirmTemporaryFusionResult | undefined;
    this.transaction(() => {
      const existingSnapshot = this.getConfirmedFusionSnapshot(temporaryFusionNodeId);
      if (existingSnapshot) {
        if (existingSnapshot.confirmedDraftVersionId !== expectedDraftVersionId) {
          throw new Error("Temporary fusion draft version conflict");
        }
        const fusionNode = this.getResearchNode(temporaryFusionNodeId);
        const session = this.getResearchSession(temporaryFusionNodeId);
        if (!fusionNode?.isFusionNode || !session) throw new Error("Confirmed fusion identity is incomplete");
        result = { fusionNode, session, snapshot: existingSnapshot };
        return;
      }

      const temporary = this.getTemporaryFusionNode(temporaryFusionNodeId);
      if (!temporary) throw new Error("Temporary fusion not found");
      if (temporary.confirmedAt) throw new Error("Confirmed fusion snapshot is missing");
      if (temporary.activeDraftVersionId !== expectedDraftVersionId) throw new Error("Temporary fusion draft version conflict");
      const draft = this.getRecord<ResearchFusionDraftVersionRecord>(
        "SELECT record_json FROM research_fusion_draft_versions WHERE id = ? AND temporary_fusion_node_id = ?",
        temporary.activeDraftVersionId,
        temporary.id,
      );
      if (!draft || draft.evidenceStatus !== "verified") {
        throw new Error("Temporary fusion requires a verified active draft");
      }

      const candidates = this.listRecords<ResearchCandidateSourceConnectionRecord>(
        "SELECT record_json FROM research_candidate_source_connections WHERE temporary_fusion_node_id = ? ORDER BY created_at, id",
        temporary.id,
      );
      const usedSourceIds = directSourceIdsForConfirmedDraft(draft, candidates);
      if ([...usedSourceIds].some((sourceNodeId) => !candidates.some((source) => source.sourceNodeId === sourceNodeId))) {
        throw new Error("Temporary fusion requires direct-source evidence correspondence");
      }
      const directCandidates = candidates.filter((source) => usedSourceIds.has(source.sourceNodeId));
      const sourceNodeIds = new Set(directCandidates.map((source) => source.sourceNodeId));
      const sourcesAreValid = directCandidates.length >= 2
        && sourceNodeIds.size === directCandidates.length
        && directCandidates.every((source) => {
          const bodyVersion = this.getBodyVersion(source.bodyVersionId);
          return source.sourceKind === "formal"
            && source.sourceHealth === "available"
            && source.fragmentIds.length > 0
            && this.getResearchNode(source.sourceNodeId)
            && bodyVersion?.nodeId === source.sourceNodeId;
        });
      if (!sourcesAreValid) {
        throw new Error("Temporary fusion requires two verified, available direct sources");
      }
      if (this.getResearchNode(temporary.id) || this.getResearchSession(temporary.id)) {
        throw new Error("Temporary fusion identity is already formalized");
      }

      // T07：只有全部直接来源都在同一个实际项目内，确认结果才继承该项目。
      // 未分类来源与跨项目来源都明确落到未分类，不能借由确认猜测用户的组织意图。
      const directSourceProjectIds = new Set(directCandidates.map((source) => {
        const sourceNode = this.getResearchNode(source.sourceNodeId);
        return sourceNode ? this.getResearchSession(sourceNode.sessionId)?.projectId : undefined;
      }));
      const sharedProjectId = directSourceProjectIds.size === 1 ? [...directSourceProjectIds][0] : undefined;
      const projectId = sharedProjectId && this.getProject(sharedProjectId) ? sharedProjectId : undefined;

      const title = formalFusionTitle(draft.body);
      const session: ResearchSessionRecord = {
        id: temporary.id,
        title,
        status: "active",
        isFavorite: false,
        ...(projectId ? { projectId } : {}),
        createdAt: temporary.createdAt,
        updatedAt: confirmedAt,
      };
      const fusionNode: ResearchNodeRecord = {
        id: temporary.id,
        sessionId: temporary.id,
        displayName: title,
        isFusionNode: true,
        status: "active",
        createdAt: temporary.createdAt,
        updatedAt: confirmedAt,
      };
      const snapshot: ResearchConfirmedFusionSnapshotRecord = {
        fusionNodeId: temporary.id,
        confirmedDraftVersionId: draft.id,
        body: draft.body,
        contentHash: draft.contentHash,
        directSources: directCandidates.map((source) => ({
          sourceNodeId: source.sourceNodeId,
          bodyVersionId: source.bodyVersionId,
          fragmentIds: source.fragmentIds,
        })),
        confirmedAt,
      };

      this.db().prepare(`INSERT INTO research_sessions
        (id, status, created_at, updated_at, creation_idempotency_key, project_id, is_favorite, record_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(session.id, session.status, session.createdAt, session.updatedAt, `temporary-fusion-confirm:${temporary.id}`, projectId ?? null, 0, JSON.stringify(session));
      const normalizedFusionNode: ResearchNodeRecord = { ...fusionNode, nodeKind: "root" };
      this.db().prepare(`INSERT INTO research_nodes
        (id, session_id, parent_node_id, node_kind, origin_selection_id, status, created_at, updated_at, creation_idempotency_key, record_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(normalizedFusionNode.id, normalizedFusionNode.sessionId, null, "root", null, normalizedFusionNode.status, normalizedFusionNode.createdAt, normalizedFusionNode.updatedAt, `temporary-fusion-confirm:${temporary.id}`, JSON.stringify(normalizedFusionNode));
      const insertEdge = this.db().prepare(`INSERT INTO research_edges
        (id, kind, from_node_id, to_node_id, created_at, status, record_json)
        VALUES (?, ?, ?, ?, ?, ?, ?)`);
      for (const source of directCandidates) {
        const edge: ResearchPermanentEdgeRecord = {
          id: researchEdgeId("fused-from", source.sourceNodeId, fusionNode.id),
          kind: "fused-from",
          fromNodeId: source.sourceNodeId,
          toNodeId: fusionNode.id,
          status: "active",
          createdAt: confirmedAt,
        };
        insertEdge.run(edge.id, edge.kind, edge.fromNodeId, edge.toNodeId, edge.createdAt, edge.status, JSON.stringify(edge));
      }
      this.db().prepare(`INSERT INTO research_confirmed_fusion_snapshots
        (fusion_node_id, confirmed_draft_version_id, confirmed_at, record_json) VALUES (?, ?, ?, ?)`)
        .run(snapshot.fusionNodeId, snapshot.confirmedDraftVersionId, snapshot.confirmedAt, JSON.stringify(snapshot));
      for (const task of this.listTemporaryFusionTasks(temporary.id)) {
        if (task.status !== "queued" && task.status !== "running") continue;
        const output = this.getTemporaryFusionMessage(task.outputMessageId);
        if (output) this.updateTemporaryFusionMessage({ ...output, status: "cancelled", updatedAt: confirmedAt });
        this.updateTemporaryFusionTask({
          ...task,
          status: "cancelled",
          retryable: false,
          updatedAt: confirmedAt,
          completedAt: confirmedAt,
        });
      }
      const closedTemporary = { ...temporary, confirmedAt, updatedAt: confirmedAt };
      this.db().prepare(`UPDATE research_temporary_fusion_nodes
        SET confirmed_at = ?, updated_at = ?, record_json = ? WHERE id = ? AND confirmed_at IS NULL`)
        .run(confirmedAt, confirmedAt, JSON.stringify(closedTemporary), temporary.id);
      result = { fusionNode: withComposerPreferences(fusionNode), session, snapshot };
    });
    if (!result) throw new Error("Temporary fusion confirmation was not persisted");
    return result;
  }

  async createResearchTermPreview(preview: ResearchTermPreviewRecord, selection: ResearchSelectionRecord): Promise<ResearchTermPreviewAccepted> {
    let accepted: ResearchTermPreviewAccepted | undefined;
    this.transaction(() => {
      const session = this.getResearchSession(preview.sessionId);
      const source = resolveTermPreviewSource(this, preview, true, selection);
      const markerTask = this.getResearchTermMarkerTaskByMessage(preview.messageId);
      const saved = source ? validateTermMarkers(source.message.content, markerTask?.markers ?? []).find((marker) =>
        marker.text === preview.marker.text && marker.category === preview.marker.category
        && marker.blockOrdinal === preview.marker.blockOrdinal && marker.startOffset === preview.marker.startOffset
        && marker.endOffset === preview.marker.endOffset) : undefined;
      const ownerId = preview.entityId ?? preview.marker.entityId;
      const owner = ownerId ? this.getResearchTermEntity(ownerId) : undefined;
      const savedOwner = saved?.entityId ? this.getResearchTermEntity(saved.entityId) : undefined;
      // 返回缓存和写入之前均核对当前来源，节点归属由本处预览独立保存。
      if (!session || session.trashedAt || this.getResearchNode(preview.nodeId)?.sessionId !== session.id
        || !source || (preview.sourceKind !== "selection" && (!markerTask || markerTask.bodyVersionId !== researchBodyVersionId(source.message.id, source.message.content)
        || !owner || owner.sessionId !== session.id || savedOwner?.id !== owner.id))
        || preview.markerKey !== researchTermPreviewMarkerKey(preview.messageId, source.marker)
        || (preview.marker.entityId && this.getResearchTermEntity(preview.marker.entityId)?.id !== owner?.id)) {
        throw new ResearchValidationError("Term preview source no longer matches its saved identity");
      }
      if (preview.conceptNodeId) throw new ResearchValidationError("A new term preview cannot own an existing node");
      const existing = this.findResearchTermPreview(preview.nodeId, preview.markerKey);
      if (existing) {
        const existingSource = resolveTermPreviewSource(this, existing);
        if (!existingSource) throw new ResearchValidationError("Term preview source no longer matches the message");
        accepted = { preview: existing, selection: existingSource.selection };
        return;
      }
      const keyed = this.getRecord<ResearchTermPreviewRecord>(
        "SELECT record_json FROM research_term_previews WHERE session_id = ? AND idempotency_key = ?",
        preview.sessionId, preview.idempotencyKey,
      );
      if (keyed) throw new ResearchValidationError("Idempotency-Key belongs to another term position");
      if (session.status !== "active" && preview.status !== "completed") {
        throw new Error("Term preview requires an available session");
      }
      const child = findTermMarkerChild(this, preview.nodeId, preview.messageId, source.marker);
      if (child?.originSelectionId) {
        selection = this.getResearchSelection(child.originSelectionId)!;
        preview = { ...preview, selectionId: selection.id, conceptNodeId: child.id };
        if (!resolveTermPreviewSource(this, preview, true, selection)) {
          throw new ResearchValidationError("Existing term child source no longer matches the marker");
        }
      }
      if (!this.getResearchSelection(selection.id)) {
        this.db().prepare("INSERT INTO research_selections (id, session_id, node_id, status, created_at, updated_at, record_json) VALUES (?, ?, ?, ?, ?, ?, ?)")
          .run(selection.id, selection.sessionId, selection.nodeId ?? null, selection.status, selection.createdAt, selection.updatedAt, JSON.stringify(selection));
      }
      this.db().prepare(`INSERT INTO research_term_previews
        (id, session_id, node_id, message_id, selection_id, marker_key, idempotency_key, status, content, retryable, provider, model, prompt_version, created_at, updated_at, started_at, completed_at, record_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(
          preview.id, preview.sessionId, preview.nodeId, preview.messageId, preview.selectionId, preview.markerKey,
          preview.idempotencyKey, preview.status, preview.content, preview.retryable ? 1 : 0,
          preview.provider ?? null, preview.model ?? null, preview.promptVersion, preview.createdAt, preview.updatedAt,
          preview.startedAt ?? null, preview.completedAt ?? null, JSON.stringify(preview),
        );
      accepted = { preview, selection };
    });
    if (!accepted) throw new Error("Term preview was not persisted");
    return accepted;
  }

  async bindResearchTermPreviewConcept(previewId: string, conceptNodeId: string, selection?: ResearchSelectionRecord): Promise<ResearchTermPreviewRecord> {
    let bound: ResearchTermPreviewRecord | undefined;
    this.transaction(() => { bound = this.bindTermPreviewConcept(previewId, conceptNodeId, selection); });
    return bound!;
  }

  private bindTermPreviewConcept(previewId: string, conceptNodeId: string, selection?: ResearchSelectionRecord): ResearchTermPreviewRecord {
    const preview = this.getResearchTermPreview(previewId);
    const concept = this.getResearchNode(conceptNodeId);
    const session = preview ? this.getResearchSession(preview.sessionId) : undefined;
    const source = preview ? resolveTermPreviewSource(this, preview) : undefined;
    const markerTask = preview ? this.getResearchTermMarkerTaskByMessage(preview.messageId) : undefined;
    const savedMarker = source ? validateTermMarkers(source.message.content, markerTask?.markers ?? [])
      .find((marker) => researchTermPreviewMarkerKey(preview!.messageId, marker) === preview!.markerKey) : undefined;
    const ownerId = preview?.entityId ?? preview?.marker.entityId;
    const owner = ownerId ? this.getResearchTermEntity(ownerId) : undefined;
    const explanationTask = concept ? this.listResearchTasksByNode(concept.id).find((task) =>
      this.getResearchMessage(task.outputMessageId)?.termPreviewId === previewId) : undefined;
    const answer = explanationTask ? this.getResearchMessage(explanationTask.outputMessageId) : undefined;
    if (!preview || !concept || !session || session.trashedAt || session.status !== "active" || !source
      || (preview.sourceKind !== "selection" && (!savedMarker || !markerTask || markerTask.bodyVersionId !== source.marker.location?.bodyVersionId
      || !owner || owner.sessionId !== session.id || this.getResearchTermEntity(savedMarker.entityId ?? "")?.id !== owner.id))
      || concept.sessionId !== session.id || concept.parentNodeId !== preview.nodeId
      || concept.originSelectionId !== preview.selectionId || (selection && selection.id !== preview.selectionId)
      || (preview.conceptNodeId && preview.conceptNodeId !== concept.id)
      || answer?.termPreviewId !== preview.id || answer.content !== preview.content) {
      throw new ResearchValidationError("Term node must belong to the preview source position and saved explanation");
    }
    if (preview.conceptNodeId === concept.id) return preview;
    const now = new Date().toISOString();
    const bound = { ...preview, conceptNodeId: concept.id, updatedAt: now };
    this.updateResearchTermPreview(bound);
    this.insertResearchTermPreviewEvent(preview.id, preview.status === "completed" ? "completed" : "snapshot", now, { preview: bound });
    return bound;
  }

  claimResearchTermPreview(id: string, provider?: string, model?: string, promptVersion = "term-preview-v1"): ResearchTermPreviewRecord | undefined {
    let claimed: ResearchTermPreviewRecord | undefined;
    this.transaction(() => {
      const current = this.getResearchTermPreview(id);
      if (!current || current.status !== "queued") return;
      const now = new Date().toISOString();
      const next: ResearchTermPreviewRecord = {
        ...current, status: "running", retryable: false, provider, model, promptVersion,
        executionId: randomUUID(),
        error: undefined, updatedAt: now, startedAt: now, completedAt: undefined,
      };
      const result = this.db().prepare("UPDATE research_term_previews SET status = ?, retryable = 0, provider = ?, model = ?, prompt_version = ?, updated_at = ?, started_at = ?, completed_at = NULL, record_json = ? WHERE id = ? AND status = 'queued'")
        .run(next.status, provider ?? null, model ?? null, promptVersion, now, now, JSON.stringify(next), id);
      if (result.changes !== 1) return;
      claimed = next;
      this.syncTermPreviewAnswer(next);
      this.insertResearchTermPreviewEvent(id, "snapshot", now, { preview: next });
    });
    if (claimed?.executionId) activeTermPreviewExecutions.set(claimed.executionId, { scope: this.termPreviewScope, connection: this.db() });
    return claimed;
  }

  async queueResearchTermPreviewExpansion(
    id: string,
    input: { executionIntent: ResearchExecutionIntent; provider?: string; model?: string; promptVersion: string },
  ): Promise<ResearchTermPreviewRecord> {
    let queued: ResearchTermPreviewRecord | undefined;
    this.transaction(() => {
      const current = this.getResearchTermPreview(id);
      if (!current) throw new ResearchNotFoundError("Research term preview not found");
      if (current.conceptNodeId) {
        throw new ResearchConflictError("已创建子节点，不支持再在弹窗中深度展开。", "already_grown");
      }
      if (current.expanding?.status === "queued" || current.expanding?.status === "running") {
        queued = current;
        return;
      }
      if (current.status !== "completed" || !current.content.trim()) {
        throw new ResearchConflictError("解释尚未完成，暂不支持深度展开。", "expansion_not_ready");
      }
      if ((current.mode ?? "compact") === "detailed") {
        queued = current;
        return;
      }
      const now = new Date().toISOString();
      const next: ResearchTermPreviewRecord = {
        ...current,
        mode: current.mode ?? "compact",
        expanding: {
          status: "queued",
          content: "",
          executionIntent: input.executionIntent,
          provider: input.provider,
          model: input.model,
          updatedAt: now,
        },
        expansionError: undefined,
        promptVersion: input.promptVersion,
        updatedAt: now,
      };
      this.updateResearchTermPreviewRecordOnly(next);
      this.db().prepare("DELETE FROM research_term_preview_events WHERE preview_id = ?").run(id);
      this.insertResearchTermPreviewEvent(id, "snapshot", now, { preview: next });
      queued = next;
    });
    if (!queued) throw new Error("Term preview expansion was not persisted");
    return queued;
  }

  claimResearchTermPreviewExpansion(id: string, provider?: string, model?: string, promptVersion = "term-preview-v1"): ResearchTermPreviewRecord | undefined {
    let claimed: ResearchTermPreviewRecord | undefined;
    this.transaction(() => {
      const current = this.getResearchTermPreview(id);
      if (!current || current.expanding?.status !== "queued" || current.conceptNodeId) return;
      const now = new Date().toISOString();
      const executionId = randomUUID();
      const next: ResearchTermPreviewRecord = {
        ...current,
        expanding: {
          ...current.expanding,
          status: "running",
          executionId,
          provider: provider ?? current.expanding.provider,
          model: model ?? current.expanding.model,
          startedAt: now,
          updatedAt: now,
        },
        promptVersion,
        updatedAt: now,
      };
      this.updateResearchTermPreviewRecordOnly(next);
      this.insertResearchTermPreviewEvent(id, "snapshot", now, { preview: next });
      claimed = next;
    });
    if (claimed?.expanding?.executionId) {
      activeTermPreviewExecutions.set(claimed.expanding.executionId, { scope: this.termPreviewScope, connection: this.db() });
    }
    return claimed;
  }

  releaseResearchTermPreviewExecution(executionId: string): void {
    if (activeTermPreviewExecutions.get(executionId)?.connection === this.database) activeTermPreviewExecutions.delete(executionId);
  }

  private ownsTermPreviewExecution(executionId: string | undefined): boolean {
    return !!executionId && !!this.database && activeTermPreviewExecutions.get(executionId)?.connection === this.database;
  }

  async appendResearchTermPreviewThinkingDelta(id: string, delta: string, executionId: string | undefined): Promise<boolean> {
    if (!this.ownsTermPreviewExecution(executionId)) return false;
    let appended = false;
    this.transaction(() => {
      const preview = this.getResearchTermPreview(id);
      if (!preview) return;
      const now = new Date().toISOString();
      if (preview.expanding?.status === "running" && preview.expanding.executionId === executionId && !preview.conceptNodeId) {
        const previousReasoning = preview.expanding.reasoning ?? "";
        const offset = previousReasoning.length;
        const updated: ResearchTermPreviewRecord = {
          ...preview,
          expanding: {
            ...preview.expanding,
            reasoning: previousReasoning + delta,
            updatedAt: now,
          },
          updatedAt: now,
        };
        this.updateResearchTermPreviewRecordOnly(updated);
        this.insertResearchTermPreviewEvent(id, "thinking_delta", now, {
          previewId: id,
          target: "expanding",
          delta,
          offset,
          updatedAt: now,
        });
        appended = true;
        return;
      }
      if (preview.status !== "running" || preview.executionId !== executionId) return;
      const previousReasoning = preview.reasoning ?? "";
      const offset = previousReasoning.length;
      const updated: ResearchTermPreviewRecord = {
        ...preview,
        reasoning: previousReasoning + delta,
        updatedAt: now,
      };
      this.updateResearchTermPreview(updated);
      this.insertResearchTermPreviewEvent(id, "thinking_delta", now, {
        previewId: id,
        target: "primary",
        delta,
        offset,
        updatedAt: now,
      });
      appended = true;
    });
    return appended;
  }

  async appendResearchTermPreviewDelta(id: string, delta: string, executionId: string | undefined): Promise<boolean> {
    if (!this.ownsTermPreviewExecution(executionId)) return false;
    let appended = false;
    this.transaction(() => {
      const preview = this.getResearchTermPreview(id);
      if (!preview) return;
      const now = new Date().toISOString();
      if (preview.expanding?.status === "running" && preview.expanding.executionId === executionId && !preview.conceptNodeId) {
        const offset = preview.expanding.content.length;
        const updated: ResearchTermPreviewRecord = {
          ...preview,
          expanding: {
            ...preview.expanding,
            content: preview.expanding.content + delta,
            updatedAt: now,
          },
          updatedAt: now,
        };
        this.updateResearchTermPreviewRecordOnly(updated);
        this.insertResearchTermPreviewEvent(id, "delta", now, {
          previewId: id,
          target: "expanding",
          delta,
          offset,
          updatedAt: now,
        });
        appended = true;
        return;
      }
      if (preview.status !== "running" || preview.executionId !== executionId) return;
      const offset = preview.content.length;
      const updated: ResearchTermPreviewRecord = { ...preview, content: preview.content + delta, updatedAt: now };
      this.updateResearchTermPreview(updated);
      this.insertResearchTermPreviewEvent(id, "delta", now, {
        previewId: id,
        target: "primary",
        delta,
        offset,
        updatedAt: now,
      });
      appended = true;
    });
    return appended;
  }

  async resetResearchTermPreviewContent(id: string, executionId: string | undefined): Promise<boolean> {
    if (!this.ownsTermPreviewExecution(executionId)) return false;
    let reset = false;
    this.transaction(() => {
      const preview = this.getResearchTermPreview(id);
      if (!preview) return;
      const now = new Date().toISOString();
      if (preview.expanding?.status === "running" && preview.expanding.executionId === executionId && !preview.conceptNodeId) {
        const updated: ResearchTermPreviewRecord = {
          ...preview,
          expanding: {
            ...preview.expanding,
            content: "",
            updatedAt: now,
          },
          updatedAt: now,
        };
        this.updateResearchTermPreviewRecordOnly(updated);
        this.insertResearchTermPreviewEvent(id, "reset_body", now, { preview: updated });
        reset = true;
        return;
      }
      if (preview.status !== "running" || preview.executionId !== executionId) return;
      const updated: ResearchTermPreviewRecord = { ...preview, content: "", updatedAt: now };
      this.updateResearchTermPreview(updated);
      this.insertResearchTermPreviewEvent(id, "reset_body", now, { preview: updated });
      reset = true;
    });
    return reset;
  }

  async appendResearchTermPreviewActivity(
    id: string,
    executionId: string | undefined,
    activeToolLabel: string | undefined,
  ): Promise<boolean> {
    if (!this.ownsTermPreviewExecution(executionId)) return false;
    let accepted = false;
    this.transaction(() => {
      const preview = this.getResearchTermPreview(id);
      if (!preview) return;
      const now = new Date().toISOString();
      if (preview.expanding?.status === "running" && preview.expanding.executionId === executionId && !preview.conceptNodeId) {
        this.insertResearchTermPreviewEvent(id, "activity", now, {
          previewId: id,
          target: "expanding",
          ...(activeToolLabel ? { activeToolLabel } : {}),
          updatedAt: now,
        });
        accepted = true;
        return;
      }
      if (preview.status !== "running" || preview.executionId !== executionId) return;
      this.insertResearchTermPreviewEvent(id, "activity", now, {
        previewId: id,
        target: "primary",
        ...(activeToolLabel ? { activeToolLabel } : {}),
        updatedAt: now,
      });
      accepted = true;
    });
    return accepted;
  }

  async completeResearchTermPreview(
    id: string,
    executionId: string | undefined,
    evidence?: Pick<ResearchTermPreviewRecord, "webSearch" | "completionMetadata" | "searchStatus" | "processSteps">,
  ): Promise<boolean> {
    if (!this.ownsTermPreviewExecution(executionId)) return false;
    let completed = false;
    this.transaction(() => {
      const preview = this.getResearchTermPreview(id);
      if (!preview) return;
      const now = new Date().toISOString();
      const nextProcessSteps = evidence?.processSteps?.length ? [...evidence.processSteps] : undefined;
      if (preview.expanding?.status === "running" && preview.expanding.executionId === executionId && !preview.conceptNodeId) {
        const next: ResearchTermPreviewRecord = {
          ...preview,
          ...evidence,
          processSteps: nextProcessSteps,
          mode: "detailed",
          content: preview.expanding.content,
          reasoning: preview.expanding.reasoning || undefined,
          provider: preview.expanding.provider ?? preview.provider,
          model: preview.expanding.model ?? preview.model,
          executionIntent: preview.expanding.executionIntent ?? preview.executionIntent,
          expanding: undefined,
          expansionError: undefined,
          status: "completed",
          retryable: false,
          updatedAt: now,
          completedAt: now,
        };
        this.updateResearchTermPreviewRecordOnly(next);
        this.insertResearchTermPreviewEvent(id, "completed", now, { preview: next });
        this.pruneTerminalTermPreviewEvents(id);
        completed = true;
        return;
      }
      if (preview.status !== "running" || preview.executionId !== executionId) return;
      const next: ResearchTermPreviewRecord = {
        ...preview,
        ...evidence,
        processSteps: nextProcessSteps,
        status: "completed",
        retryable: false,
        updatedAt: now,
        completedAt: now,
      };
      this.updateResearchTermPreview(next);
      this.insertResearchTermPreviewEvent(id, "completed", now, { preview: next });
      this.pruneTerminalTermPreviewEvents(id);
      completed = true;
    });
    if (completed) this.releaseResearchTermPreviewExecution(executionId!);
    return completed;
  }

  async failResearchTermPreview(
    preview: ResearchTermPreviewRecord,
    error: ResearchTermPreviewError,
    executionId?: string,
    processSteps?: MessageProcessStep[],
  ): Promise<void> {
    const targetExecutionId = executionId ?? preview.expanding?.executionId ?? preview.executionId;
    if (!this.ownsTermPreviewExecution(targetExecutionId)) return;
    let failed = false;
    this.transaction(() => {
      const current = this.getResearchTermPreview(preview.id);
      if (!current) return;
      const now = new Date().toISOString();
      if (current.expanding?.status === "running" && current.expanding.executionId === targetExecutionId) {
        const next: ResearchTermPreviewRecord = {
          ...current,
          expanding: undefined,
          expansionError: error,
          updatedAt: now,
        };
        this.updateResearchTermPreviewRecordOnly(next);
        this.insertResearchTermPreviewEvent(preview.id, "failed", now, { preview: next });
        this.pruneTerminalTermPreviewEvents(preview.id);
        failed = true;
        return;
      }
      if (current.status !== "running" || current.executionId !== targetExecutionId) return;
      const next: ResearchTermPreviewRecord = {
        ...current,
        status: "failed",
        searchStatus: current.searchStatus === "searching" ? "unverified" : current.searchStatus,
        ...(processSteps?.length ? { processSteps: [...processSteps] } : {}),
        retryable: true,
        error,
        updatedAt: now,
        completedAt: now,
      };
      this.updateResearchTermPreview(next);
      this.insertResearchTermPreviewEvent(preview.id, "failed", now, { preview: next });
      this.pruneTerminalTermPreviewEvents(preview.id);
      failed = true;
    });
    if (failed) this.releaseResearchTermPreviewExecution(targetExecutionId!);
  }

  async stopResearchTermPreview(id: string, processSteps?: MessageProcessStep[]): Promise<void> {
    this.transaction(() => {
      const current = this.getResearchTermPreview(id);
      if (!current) return;
      const now = new Date().toISOString();
      if (current.expanding?.status === "queued" || current.expanding?.status === "running") {
        const stopped: ResearchTermPreviewRecord = {
          ...current,
          expanding: undefined,
          expansionError: { code: "cancelled", message: "深度展开已停止，已保留原紧凑解释。" },
          updatedAt: now,
        };
        this.updateResearchTermPreviewRecordOnly(stopped);
        this.insertResearchTermPreviewEvent(id, "failed", now, { preview: stopped });
        this.pruneTerminalTermPreviewEvents(id);
        if (current.expanding.executionId) this.releaseResearchTermPreviewExecution(current.expanding.executionId);
        return;
      }
      if (current.status !== "queued" && current.status !== "running") return;
      const stopped: ResearchTermPreviewRecord = {
        ...current,
        status: "failed",
        ...(processSteps?.length ? { processSteps: [...processSteps] } : {}),
        retryable: true,
        error: { code: "cancelled", message: "解释已停止，已保留收到的内容。" },
        updatedAt: now,
        completedAt: now,
      };
      this.updateResearchTermPreview(stopped);
      this.insertResearchTermPreviewEvent(id, "failed", now, { preview: stopped });
      this.pruneTerminalTermPreviewEvents(id);
      if (current.executionId) this.releaseResearchTermPreviewExecution(current.executionId);
    });
  }

  async resetResearchTermPreview(preview: ResearchTermPreviewRecord, provider?: string, model?: string, promptVersion = "term-preview-v1", executionIntent?: ResearchExecutionIntent): Promise<ResearchTermPreviewRecord> {
    let reset: ResearchTermPreviewRecord | undefined;
    this.transaction(() => {
      const current = this.getResearchTermPreview(preview.id);
      if (!current) throw new Error("Term preview is unavailable");
      if (current.status === "queued" || current.status === "running") {
        reset = current;
        return;
      }
      const now = new Date().toISOString();
      reset = {
        ...current,
        ...(executionIntent ? { executionIntent: structuredClone(executionIntent) } : {}),
        status: "queued", content: "", reasoning: undefined, expanding: undefined, expansionError: undefined, retryable: false, provider, model, promptVersion, webSearch: undefined, searchStatus: undefined, processSteps: undefined, completionMetadata: undefined,
        generationAttempt: (current.generationAttempt ?? 1) + 1,
        executionId: undefined,
        error: undefined, updatedAt: now, startedAt: undefined, completedAt: undefined,
      };
      this.updateResearchTermPreview(reset);
      this.db().prepare("DELETE FROM research_term_preview_events WHERE preview_id = ?").run(preview.id);
    });
    if (!reset) throw new Error("Term preview reset was not persisted");
    return reset;
  }

  getResearchTermPreviewSnapshot(id: string): Extract<ResearchTermPreviewEvent, { type: "snapshot" }> {
    return this.transaction(() => {
      const preview = this.getResearchTermPreview(id);
      if (!preview) throw new Error("Research term preview not found");
      const seqRow = this.db().prepare(
        "SELECT COALESCE(MAX(sequence), 0) AS seq FROM research_term_preview_events WHERE preview_id = ?",
      ).get(id) as { seq: number };
      return { type: "snapshot", snapshotSeq: seqRow.seq, preview, createdAt: new Date().toISOString() };
    });
  }

  listResearchTermPreviewEvents(id: string, afterId = 0): ResearchTermPreviewEvent[] {
    const rows = this.db().prepare("SELECT sequence, event_type, created_at, data_json FROM research_term_preview_events WHERE preview_id = ? AND sequence > ? ORDER BY sequence")
      .all(id, afterId) as Array<{ sequence: number; event_type: "snapshot" | "delta" | "thinking_delta" | "activity" | "reset_body" | "completed" | "failed"; created_at: string; data_json: string }>;
    return rows.map((row) => {
      const event = { id: row.sequence, type: row.event_type, createdAt: row.created_at, ...JSON.parse(row.data_json) } as ResearchTermPreviewEvent;
      return event.type === "snapshot"
        ? { ...event, snapshotSeq: typeof event.snapshotSeq === "number" ? event.snapshotSeq : row.sequence }
        : event;
    });
  }

  listRecoverableResearchTermPreviews(): ResearchTermPreviewRecord[] {
    return this.listRecords<ResearchTermPreviewRecord>(
      "SELECT record_json FROM research_term_previews WHERE status = 'queued' OR json_extract(record_json, '$.expanding.status') = 'queued' ORDER BY created_at",
    );
  }

  failInterruptedResearchTermPreviews(promptVersion?: string): number {
    let count = 0;
    this.transaction(() => {
      const interrupted = this.listRecords<ResearchTermPreviewRecord>(
        "SELECT record_json FROM research_term_previews WHERE status = 'running' OR json_extract(record_json, '$.expanding.status') = 'running' ORDER BY created_at",
      ).filter((preview) => {
        if (promptVersion !== undefined && preview.promptVersion !== promptVersion) return false;
        if (preview.expanding?.status === "running") {
          return !preview.expanding.executionId || activeTermPreviewExecutions.get(preview.expanding.executionId)?.scope !== this.termPreviewScope;
        }
        return !preview.executionId || activeTermPreviewExecutions.get(preview.executionId)?.scope !== this.termPreviewScope;
      });
      for (const preview of interrupted) {
        const now = new Date().toISOString();
        if (preview.expanding?.status === "running") {
          const rolledBack: ResearchTermPreviewRecord = {
            ...preview,
            expanding: undefined,
            expansionError: { code: "service_restarted", message: "深度展开随服务重启中断，已保留原紧凑解释，可重新展开。" },
            updatedAt: now,
          };
          this.updateResearchTermPreviewRecordOnly(rolledBack);
          this.insertResearchTermPreviewEvent(preview.id, "failed", now, { preview: rolledBack });
          this.pruneTerminalTermPreviewEvents(preview.id);
          count += 1;
          continue;
        }
        const failed: ResearchTermPreviewRecord = {
          ...preview, status: "failed", searchStatus: preview.searchStatus === "searching" ? "unverified" : preview.searchStatus, retryable: true, updatedAt: now, completedAt: now,
          error: { code: "service_restarted", message: "服务在术语解释生成过程中重启，已保留进度，可重试。" },
        };
        this.updateResearchTermPreview(failed);
        this.insertResearchTermPreviewEvent(preview.id, "failed", now, { preview: failed });
        this.pruneTerminalTermPreviewEvents(preview.id);
        count += 1;
      }
    });
    return count;
  }

  getResearchAttachment(id: string): ResearchAttachmentRecord | undefined {
    return this.getRecord<ResearchAttachmentRecord>("SELECT record_json FROM research_attachments WHERE id = ?", id);
  }

  findResearchImportTaskByIdempotencyKey(sessionId: string, idempotencyKey: string): ResearchImportTaskRecord | undefined {
    return this.getRecord<ResearchImportTaskRecord>("SELECT record_json FROM research_import_tasks WHERE session_id = ? AND idempotency_key = ?", sessionId, idempotencyKey);
  }

  listResearchAttachments(sessionId: string): ResearchAttachmentRecord[] {
    return this.listRecords<ResearchAttachmentRecord>("SELECT record_json FROM research_attachments WHERE session_id = ? ORDER BY created_at, rowid", sessionId);
  }

  getResearchImportTask(id: string): ResearchImportTaskRecord | undefined {
    return this.getRecord<ResearchImportTaskRecord>("SELECT record_json FROM research_import_tasks WHERE id = ?", id);
  }

  listResearchImportTasks(sessionId: string): ResearchImportTaskRecord[] {
    return this.listRecords<ResearchImportTaskRecord>("SELECT record_json FROM research_import_tasks WHERE session_id = ? ORDER BY created_at, rowid", sessionId);
  }

  async createResearchImport(attachment: ResearchAttachmentRecord, task: ResearchImportTaskRecord, objectKey: string): Promise<ResearchImportAccepted> {
    let accepted: ResearchImportAccepted | undefined;
    this.transaction(() => {
      const existingTask = this.findResearchImportTaskByIdempotencyKey(task.sessionId, task.idempotencyKey);
      if (existingTask) {
        const existingAttachment = this.getResearchAttachment(existingTask.attachmentId);
        if (!existingAttachment) throw new Error("Research import task references a missing attachment");
        accepted = { attachment: existingAttachment, task: existingTask };
        return;
      }
      this.db().prepare(`INSERT INTO research_attachments
        (id, session_id, status, object_key, created_at, updated_at, record_json) VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .run(attachment.id, attachment.sessionId, attachment.status, objectKey, attachment.createdAt, attachment.updatedAt, JSON.stringify(attachment));
      this.db().prepare(`INSERT INTO research_import_tasks
        (id, session_id, attachment_id, idempotency_key, status, retryable, created_at, updated_at, record_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(task.id, task.sessionId, task.attachmentId, task.idempotencyKey, task.status, 0, task.createdAt, task.updatedAt, JSON.stringify(task));
      const session = this.getResearchSession(task.sessionId);
      if (!session) throw new Error("Research session not found");
      const updatedSession = { ...session, updatedAt: task.createdAt };
      this.db().prepare("UPDATE research_sessions SET updated_at = ?, record_json = ? WHERE id = ?")
        .run(updatedSession.updatedAt, JSON.stringify(updatedSession), updatedSession.id);
      accepted = { attachment, task };
    });
    if (!accepted) throw new Error("Research import was not persisted");
    return accepted;
  }

  getResearchAttachmentObjectKey(id: string): string | undefined {
    return (this.db().prepare("SELECT object_key FROM research_attachments WHERE id = ?").get(id) as { object_key: string } | undefined)?.object_key;
  }

  listResearchAttachmentObjectKeys(): string[] {
    return (this.db().prepare("SELECT object_key FROM research_attachments").all() as Array<{ object_key: string }>).map((row) => row.object_key);
  }

  async deleteResearchAttachment(sessionId: string, attachmentId: string): Promise<boolean> {
    const attachment = this.getResearchAttachment(attachmentId);
    if (!attachment || attachment.sessionId !== sessionId) return false;
    const snapshot = this.getRecord<ResearchContentSnapshotRecord>(
      "SELECT record_json FROM research_content_snapshots WHERE attachment_id = ? AND session_id = ?",
      attachmentId,
      sessionId,
    );
    const selectionIds = snapshot
      ? this.listResearchSelections(sessionId)
        .filter((selection) => selection.anchor.kind === "snapshot" && selection.anchor.contentSnapshotId === snapshot.id)
        .map((selection) => selection.id)
      : [];

    this.transaction(() => {
      const del = (sql: string, ...values: SQLInputValue[]) => this.db().prepare(sql).run(...values);
      if (snapshot) {
        del(`UPDATE semantic_search_index_generations
          SET source_key = CASE WHEN source_key LIKE 'invalidated:%' THEN source_key ELSE 'invalidated:' || source_key END
          WHERE id IN (
            SELECT DISTINCT generation_id FROM semantic_search_units
            WHERE session_id = ? AND field = 'import-body'
              AND json_extract(source_locator_json, '$.contentSnapshotId') = ?
          )`, sessionId, snapshot.id);
        del(`DELETE FROM semantic_search_units_fts WHERE rowid IN (
          SELECT rowid FROM semantic_search_units
          WHERE session_id = ? AND field = 'import-body'
            AND json_extract(source_locator_json, '$.contentSnapshotId') = ?
        )`, sessionId, snapshot.id);
        del(`DELETE FROM semantic_search_units
          WHERE session_id = ? AND field = 'import-body'
            AND json_extract(source_locator_json, '$.contentSnapshotId') = ?`, sessionId, snapshot.id);
        del("DELETE FROM research_sidecar_records WHERE session_id = ? AND (body_version_id = ? OR content_id = ?)", sessionId, snapshot.id, snapshot.id);
        for (const block of snapshot.blocks) {
          del("DELETE FROM research_sidecar_records WHERE session_id = ? AND content_id = ?", sessionId, block.id);
        }
      }

      for (const selectionId of selectionIds) {
        del("DELETE FROM research_term_preview_events WHERE preview_id IN (SELECT id FROM research_term_previews WHERE selection_id = ?)", selectionId);
        del("DELETE FROM research_term_previews WHERE selection_id = ?", selectionId);
        del("DELETE FROM research_later_items WHERE selection_id = ?", selectionId);
        del("DELETE FROM research_branches WHERE selection_id = ?", selectionId);

        const nodes = this.listRecords<ResearchNodeRecord>("SELECT record_json FROM research_nodes WHERE origin_selection_id = ?", selectionId);
        for (const node of nodes) {
          const updated = { ...node };
          delete updated.originSelectionId;
          this.db().prepare("UPDATE research_nodes SET origin_selection_id = NULL, record_json = ? WHERE id = ?")
            .run(JSON.stringify(updated), node.id);
        }
        const sessions = this.listRecords<ResearchSessionRecord>("SELECT record_json FROM research_sessions WHERE origin_selection_id = ?", selectionId);
        for (const session of sessions) {
          const updated = { ...session } as ResearchSessionRecord & { originSelectionId?: string };
          delete updated.originSelectionId;
          this.db().prepare("UPDATE research_sessions SET origin_selection_id = NULL, record_json = ? WHERE id = ?")
            .run(JSON.stringify(updated), session.id);
        }
        del("DELETE FROM research_selections WHERE id = ?", selectionId);
      }

      del("DELETE FROM research_import_task_events WHERE task_id IN (SELECT id FROM research_import_tasks WHERE attachment_id = ?)", attachmentId);
      del("DELETE FROM research_import_tasks WHERE attachment_id = ? AND session_id = ?", attachmentId, sessionId);
      del("DELETE FROM research_content_snapshots WHERE attachment_id = ? AND session_id = ?", attachmentId, sessionId);
      del("DELETE FROM research_attachments WHERE id = ? AND session_id = ?", attachmentId, sessionId);
    });
    return true;
  }

  claimResearchImportTask(id: string): ResearchImportTaskRecord | undefined {
    let claimed: ResearchImportTaskRecord | undefined;
    this.transaction(() => {
      const current = this.getResearchImportTask(id);
      if (!current || current.status !== "queued") return;
      const now = new Date().toISOString();
      const next: ResearchImportTaskRecord = {
        ...current, status: "running", retryable: false, error: undefined,
        progress: { phase: "parsing", completedUnits: 0, totalUnits: 1 },
        updatedAt: now, startedAt: now, completedAt: undefined,
      };
      const result = this.db().prepare("UPDATE research_import_tasks SET status = 'running', retryable = 0, updated_at = ?, record_json = ? WHERE id = ? AND status = 'queued'")
        .run(now, JSON.stringify(next), id);
      if (result.changes !== 1) return;
      this.updateResearchAttachment({ ...this.getResearchAttachment(next.attachmentId)!, status: "processing", updatedAt: now });
      claimed = next;
    });
    return claimed;
  }

  async updateResearchImportProgress(id: string, phase: ResearchImportTaskRecord["progress"]["phase"], completedUnits: number, totalUnits: number): Promise<void> {
    this.transaction(() => {
      const task = this.getResearchImportTask(id);
      if (!task || task.status !== "running") return;
      const attachment = this.getResearchAttachment(task.attachmentId);
      if (!attachment) throw new Error("Research attachment not found");
      const now = new Date().toISOString();
      const updated: ResearchImportTaskRecord = { ...task, progress: { phase, completedUnits, totalUnits }, updatedAt: now };
      this.updateResearchImportTask(updated);
      this.insertResearchImportEvent(id, "progress", now, { task: updated, attachment });
    });
  }

  async completeResearchImport(id: string, snapshot: ResearchContentSnapshotRecord): Promise<void> {
    this.transaction(() => {
      const task = this.getResearchImportTask(id);
      if (!task || task.status !== "running") return;
      const attachment = this.getResearchAttachment(task.attachmentId);
      if (!attachment) throw new Error("Research attachment not found");
      const now = new Date().toISOString();
      this.db().prepare("INSERT INTO research_content_snapshots (id, session_id, attachment_id, created_at, record_json) VALUES (?, ?, ?, ?, ?)")
        .run(snapshot.id, snapshot.sessionId, snapshot.attachmentId, snapshot.createdAt, JSON.stringify(snapshot));
      const ready: ResearchAttachmentRecord = { ...attachment, status: "ready", contentSnapshotId: snapshot.id, updatedAt: now };
      const completed: ResearchImportTaskRecord = {
        ...task, status: "completed", retryable: false, error: undefined,
        progress: { phase: "completed", completedUnits: task.progress.totalUnits, totalUnits: task.progress.totalUnits },
        updatedAt: now, completedAt: now,
      };
      this.updateResearchAttachment(ready);
      this.updateResearchImportTask(completed);
      this.insertResearchImportEvent(id, "completed", now, { task: completed, attachment: ready });
    });
  }

  async failResearchImport(task: ResearchImportTaskRecord, error: ResearchImportError, retryable = true): Promise<void> {
    this.transaction(() => {
      const current = this.getResearchImportTask(task.id);
      if (!current || !["queued", "running"].includes(current.status)) return;
      const attachment = this.getResearchAttachment(current.attachmentId);
      if (!attachment) throw new Error("Research attachment not found");
      const now = new Date().toISOString();
      const failed: ResearchImportTaskRecord = { ...current, status: "failed", retryable, error, updatedAt: now, completedAt: now };
      const failedAttachment: ResearchAttachmentRecord = { ...attachment, status: "failed", updatedAt: now };
      this.updateResearchImportTask(failed);
      this.updateResearchAttachment(failedAttachment);
      this.insertResearchImportEvent(task.id, "failed", now, { task: failed, attachment: failedAttachment });
    });
  }

  async cancelResearchImport(id: string): Promise<ResearchImportTaskRecord | undefined> {
    let cancelled: ResearchImportTaskRecord | undefined;
    this.transaction(() => {
      const current = this.getResearchImportTask(id);
      if (!current || !["queued", "running"].includes(current.status)) return;
      const attachment = this.getResearchAttachment(current.attachmentId);
      if (!attachment) throw new Error("Research attachment not found");
      const now = new Date().toISOString();
      cancelled = { ...current, status: "cancelled", retryable: false, updatedAt: now, completedAt: now };
      const cancelledAttachment: ResearchAttachmentRecord = { ...attachment, status: "cancelled", updatedAt: now };
      this.updateResearchImportTask(cancelled);
      this.updateResearchAttachment(cancelledAttachment);
      this.insertResearchImportEvent(id, "cancelled", now, { task: cancelled, attachment: cancelledAttachment });
    });
    return cancelled;
  }

  async retryResearchImport(id: string): Promise<ResearchImportTaskRecord> {
    let retried: ResearchImportTaskRecord | undefined;
    this.transaction(() => {
      const current = this.getResearchImportTask(id);
      if (!current || current.status !== "failed" || !current.retryable) throw new Error("Research import task is not retryable");
      const attachment = this.getResearchAttachment(current.attachmentId);
      if (!attachment) throw new Error("Research attachment not found");
      const now = new Date().toISOString();
      retried = {
        ...current, status: "queued", retryable: false, error: undefined,
        progress: { phase: "queued", completedUnits: 0, totalUnits: 1 },
        updatedAt: now, startedAt: undefined, completedAt: undefined,
      };
      this.updateResearchImportTask(retried);
      this.updateResearchAttachment({ ...attachment, status: "processing", updatedAt: now });
      this.db().prepare("DELETE FROM research_import_task_events WHERE task_id = ?").run(id);
    });
    if (!retried) throw new Error("Research import retry was not persisted");
    return retried;
  }

  getResearchContentSnapshot(id: string): ResearchContentSnapshotRecord | undefined {
    return this.getRecord<ResearchContentSnapshotRecord>("SELECT record_json FROM research_content_snapshots WHERE id = ?", id)
      ?? this.getRecord<ResearchContentSnapshotRecord>("SELECT record_json FROM research_document_versions WHERE id = ?", id);
  }

  getResearchDocument(id: string): ResearchDocumentRecord | undefined {
    return this.getRecord<ResearchDocumentRecord>("SELECT record_json FROM research_documents WHERE id = ?", id);
  }

  getResearchDocumentBySession(sessionId: string): ResearchDocumentRecord | undefined {
    return this.getRecord<ResearchDocumentRecord>("SELECT record_json FROM research_documents WHERE session_id = ?", sessionId);
  }

  async createResearchDocument(record: ResearchDocumentRecord): Promise<ResearchDocumentRecord> {
    this.db().prepare(`INSERT INTO research_documents
      (id, session_id, attachment_id, status, created_at, updated_at, record_json)
      VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(record.id, record.sessionId, record.attachmentId, record.status, record.createdAt, record.updatedAt, JSON.stringify(record));
    return record;
  }

  async saveResearchDocument(record: ResearchDocumentRecord): Promise<void> {
    this.db().prepare("UPDATE research_documents SET attachment_id = ?, status = ?, updated_at = ?, record_json = ? WHERE id = ?")
      .run(record.attachmentId, record.status, record.updatedAt, JSON.stringify(record), record.id);
  }

  async saveResearchDocumentSnapshot(snapshot: ResearchContentSnapshotRecord): Promise<void> {
    if (!snapshot.documentVersion) throw new Error("Document snapshot metadata is required");
    this.db().prepare(`INSERT INTO research_document_versions
      (id, document_id, session_id, attachment_id, generation, kind, created_at, record_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(snapshot.id, snapshot.documentVersion.documentId, snapshot.sessionId, snapshot.attachmentId,
        snapshot.documentVersion.generation, snapshot.documentVersion.kind, snapshot.createdAt, JSON.stringify(snapshot));
  }

  getResearchDocumentTranslationTask(id: string): ResearchDocumentTranslationTaskRecord | undefined {
    return this.getRecord<ResearchDocumentTranslationTaskRecord>("SELECT record_json FROM research_document_translation_tasks WHERE id = ?", id);
  }

  getResearchDocumentTranslationByKey(documentId: string, key: string): ResearchDocumentTranslationTaskRecord | undefined {
    return this.getRecord<ResearchDocumentTranslationTaskRecord>("SELECT t.record_json FROM research_document_translation_receipts r JOIN research_document_translation_tasks t ON t.id=r.task_id WHERE r.document_id=? AND r.idempotency_key=?", documentId, key)
      ?? this.getRecord<ResearchDocumentTranslationTaskRecord>("SELECT record_json FROM research_document_translation_tasks WHERE document_id = ? AND idempotency_key = ?", documentId, key);
  }

  rememberResearchDocumentTranslationKey(documentId: string, key: string, taskId: string): void {
    this.db().prepare("INSERT OR IGNORE INTO research_document_translation_receipts(document_id,idempotency_key,task_id) VALUES (?,?,?)").run(documentId, key, taskId);
  }

  async createResearchDocumentTranslation(candidate: ResearchDocumentTranslationTaskRecord, retranslate: boolean): Promise<ResearchDocumentTranslationTaskRecord> {
    return this.transaction(() => {
      const receipt = candidate.idempotencyKey && this.getResearchDocumentTranslationByKey(candidate.documentId, candidate.idempotencyKey);
      if (receipt) return receipt;
      const document = this.getResearchDocument(candidate.documentId);
      const session = document && this.getResearchSession(document.sessionId);
      if (!document || !session || session.status !== "active" || session.trashedAt || document.originalSnapshotId !== candidate.sourceSnapshotId) throw new Error("Document is no longer available for translation");
      const previous = this.getLatestResearchDocumentTranslationTask(document.id);
      if (candidate.continuedFromTaskId) {
        if (previous?.continuedFromTaskId === candidate.continuedFromTaskId) {
          if (candidate.idempotencyKey) this.rememberResearchDocumentTranslationKey(document.id, candidate.idempotencyKey, previous.id);
          return previous;
        }
        if (previous?.id !== candidate.continuedFromTaskId || previous.status !== "failed" || previous.sourceSnapshotId !== candidate.sourceSnapshotId) {
          throw new ResearchConflictError("待续译任务已变化，请刷新文档后重试。");
        }
      }
      if (previous && !retranslate) {
        if (candidate.idempotencyKey) this.rememberResearchDocumentTranslationKey(document.id, candidate.idempotencyKey, previous.id);
        return previous;
      }
      const task = { ...candidate, generation: document.translationGeneration + 1 };
      if (previous && ["queued", "running"].includes(previous.status)) {
        const superseded = { ...previous, status: "superseded", retryable: false, updatedAt: task.createdAt, completedAt: task.createdAt };
        this.db().prepare("UPDATE research_document_translation_tasks SET status = 'superseded', retryable = 0, updated_at = ?, record_json = ? WHERE id = ?").run(task.createdAt, JSON.stringify(superseded), previous.id);
      }
      this.db().prepare(`INSERT INTO research_document_translation_tasks
        (id, document_id, session_id, generation, status, retryable, created_at, updated_at, record_json, idempotency_key)
        VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`).run(task.id, task.documentId, task.sessionId, task.generation, task.status, task.createdAt, task.updatedAt, JSON.stringify(task), task.idempotencyKey ?? null);
      const next = { ...document, translationMode: "zh-CN", translationGeneration: task.generation, updatedAt: task.createdAt };
      if (task.idempotencyKey) this.rememberResearchDocumentTranslationKey(document.id, task.idempotencyKey, task.id);
      this.db().prepare("UPDATE research_documents SET updated_at = ?, record_json = ? WHERE id = ?").run(task.createdAt, JSON.stringify(next), document.id);
      return task;
    });
  }

  getLatestResearchDocumentTranslationTask(documentId: string): ResearchDocumentTranslationTaskRecord | undefined {
    return this.getRecord<ResearchDocumentTranslationTaskRecord>(
      "SELECT record_json FROM research_document_translation_tasks WHERE document_id = ? ORDER BY generation DESC, created_at DESC LIMIT 1", documentId);
  }

  async saveResearchDocumentTranslationTask(task: ResearchDocumentTranslationTaskRecord): Promise<void> {
    this.db().prepare(`INSERT INTO research_document_translation_tasks
      (id, document_id, session_id, generation, status, retryable, created_at, updated_at, record_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET status=excluded.status, retryable=excluded.retryable,
        updated_at=excluded.updated_at, record_json=excluded.record_json`)
      .run(task.id, task.documentId, task.sessionId, task.generation, task.status, task.retryable ? 1 : 0,
        task.createdAt, task.updatedAt, JSON.stringify(task));
  }

  async publishResearchDocumentTranslation(snapshot: ResearchContentSnapshotRecord, document: ResearchDocumentRecord, task: ResearchDocumentTranslationTaskRecord): Promise<boolean> {
    const version = snapshot.documentVersion;
    if (!version || version.documentId !== document.id
      || task.documentId !== document.id || task.targetSnapshotId !== snapshot.id || task.status !== "completed") {
      throw new Error("Completed document translation publication is inconsistent");
    }
    let published = false;
    this.transaction(() => {
      const currentDocument = this.getResearchDocument(document.id);
      const currentTask = this.getResearchDocumentTranslationTask(task.id);
      const session = currentDocument && this.getResearchSession(currentDocument.sessionId);
      if (!currentDocument || !session || session.status !== "active" || session.trashedAt || !currentTask || currentDocument.translationGeneration !== task.generation
        || currentTask.status !== "running" || currentTask.generation !== task.generation) return;
      this.db().prepare(`INSERT INTO research_document_versions
        (id, document_id, session_id, attachment_id, generation, kind, created_at, record_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(snapshot.id, version.documentId, snapshot.sessionId, snapshot.attachmentId,
          version.generation, version.kind, snapshot.createdAt, JSON.stringify(snapshot));
      this.db().prepare("UPDATE research_documents SET attachment_id = ?, status = ?, updated_at = ?, record_json = ? WHERE id = ?")
        .run(document.attachmentId, document.status, document.updatedAt, JSON.stringify(document), document.id);
      this.db().prepare(`UPDATE research_document_translation_tasks
        SET status = ?, retryable = ?, updated_at = ?, record_json = ? WHERE id = ?`)
        .run(task.status, task.retryable ? 1 : 0, task.updatedAt, JSON.stringify(task), task.id);
      published = true;
    });
    return published;
  }

  listRecoverableResearchDocumentTranslationTasks(): ResearchDocumentTranslationTaskRecord[] {
    return this.listRecords<ResearchDocumentTranslationTaskRecord>(
      "SELECT record_json FROM research_document_translation_tasks WHERE status IN ('queued', 'running') ORDER BY created_at");
  }

  getResearchDocumentReadingProgress(documentId: string): ResearchDocumentReadingProgress | undefined {
    return this.getRecord<ResearchDocumentReadingProgress>("SELECT record_json FROM research_document_reading_progress WHERE document_id = ?", documentId);
  }

  async saveResearchDocumentReadingProgress(progress: ResearchDocumentReadingProgress): Promise<void> {
    this.db().prepare(`INSERT INTO research_document_reading_progress
      (document_id, session_id, updated_at, record_json) VALUES (?, ?, ?, ?)
      ON CONFLICT(document_id) DO UPDATE SET updated_at=excluded.updated_at, record_json=excluded.record_json`)
      .run(progress.documentId, progress.sessionId, progress.updatedAt, JSON.stringify(progress));
  }

  getResearchDocumentMarkerTask(documentId: string, snapshotId: string): ResearchDocumentMarkerTaskRecord | undefined {
    return this.getRecord<ResearchDocumentMarkerTaskRecord>(
      "SELECT record_json FROM research_document_marker_tasks WHERE document_id = ? AND snapshot_id = ?", documentId, snapshotId);
  }

  getResearchDocumentMarkerTaskById(id: string): ResearchDocumentMarkerTaskRecord | undefined {
    return this.getRecord<ResearchDocumentMarkerTaskRecord>(
      "SELECT record_json FROM research_document_marker_tasks WHERE id = ?", id);
  }

  async saveResearchDocumentMarkerTask(task: ResearchDocumentMarkerTaskRecord): Promise<void> {
    this.db().prepare(`INSERT INTO research_document_marker_tasks
      (id, document_id, session_id, snapshot_id, status, retryable, created_at, updated_at, record_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(document_id, snapshot_id) DO UPDATE SET status=excluded.status,
        retryable=excluded.retryable, updated_at=excluded.updated_at, record_json=excluded.record_json`)
      .run(task.id, task.documentId, task.sessionId, task.snapshotId, task.status, task.retryable ? 1 : 0,
        task.createdAt, task.updatedAt, JSON.stringify(task));
  }

  listRecoverableResearchDocumentMarkerTasks(): ResearchDocumentMarkerTaskRecord[] {
    return this.listRecords<ResearchDocumentMarkerTaskRecord>(
      "SELECT record_json FROM research_document_marker_tasks WHERE status IN ('queued', 'running') ORDER BY created_at");
  }

  getResearchDocumentExplanation(id: string): ResearchDocumentExplanationRecord | undefined {
    return this.getRecord<ResearchDocumentExplanationRecord>("SELECT record_json FROM research_document_explanations WHERE id = ?", id);
  }

  findResearchDocumentExplanation(documentId: string, markerKey: string): ResearchDocumentExplanationRecord | undefined {
    return this.getRecord<ResearchDocumentExplanationRecord>(
      "SELECT record_json FROM research_document_explanations WHERE document_id = ? AND marker_key = ?", documentId, markerKey);
  }

  listResearchDocumentExplanations(documentId: string, snapshotId?: string): ResearchDocumentExplanationRecord[] {
    if (snapshotId) {
      return this.listRecords<ResearchDocumentExplanationRecord>(
        "SELECT record_json FROM research_document_explanations WHERE document_id = ? AND snapshot_id = ? ORDER BY created_at",
        documentId, snapshotId);
    }
    return this.listRecords<ResearchDocumentExplanationRecord>(
      "SELECT record_json FROM research_document_explanations WHERE document_id = ? ORDER BY created_at",
      documentId);
  }

  async saveResearchDocumentExplanation(record: ResearchDocumentExplanationRecord): Promise<ResearchDocumentExplanationRecord> {
    const written = this.db().prepare(`INSERT INTO research_document_explanations
      (id, document_id, session_id, node_id, snapshot_id, selection_id, marker_key, status, retryable, created_at, updated_at, record_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET status=excluded.status, retryable=excluded.retryable,
        updated_at=excluded.updated_at, record_json=excluded.record_json
      ON CONFLICT(document_id, marker_key) DO NOTHING`)
      .run(record.id, record.documentId, record.sessionId, record.nodeId, record.snapshotId, record.selectionId,
        record.markerKey, record.status, record.retryable ? 1 : 0, record.createdAt, record.updatedAt, JSON.stringify(record));
    return written.changes ? record : this.findResearchDocumentExplanation(record.documentId, record.markerKey)!;
  }

  listRecoverableResearchDocumentExplanations(): ResearchDocumentExplanationRecord[] {
    return this.listRecords<ResearchDocumentExplanationRecord>(
      "SELECT record_json FROM research_document_explanations WHERE status IN ('queued', 'running') OR json_extract(record_json, '$.expanding.status') IN ('queued', 'running') ORDER BY created_at");
  }

  getResearchImportTaskSnapshot(id: string): Extract<ResearchImportTaskEvent, { type: "snapshot" }> | undefined {
    return this.transaction(() => {
      const task = this.getResearchImportTask(id);
      if (!task) return undefined;
      const attachment = this.getResearchAttachment(task.attachmentId);
      if (!attachment) return undefined;
      const seqRow = this.db().prepare(
        "SELECT COALESCE(MAX(sequence), 0) AS seq FROM research_import_task_events WHERE task_id = ?",
      ).get(id) as { seq: number };
      return {
        type: "snapshot",
        snapshotSeq: seqRow.seq,
        task,
        attachment,
        createdAt: new Date().toISOString(),
      };
    });
  }

  listResearchImportTaskEvents(taskId: string, afterId = 0): ResearchImportTaskEvent[] {
    const rows = this.db().prepare("SELECT sequence, event_type, created_at, data_json FROM research_import_task_events WHERE task_id = ? AND sequence > ? ORDER BY sequence")
      .all(taskId, afterId) as Array<{ sequence: number; event_type: "progress" | "completed" | "failed" | "cancelled"; created_at: string; data_json: string }>;
    return rows.map((row) => ({ id: row.sequence, type: row.event_type, createdAt: row.created_at, ...JSON.parse(row.data_json) }) as ResearchImportTaskEvent);
  }

  listRecoverableResearchImportTasks(): ResearchImportTaskRecord[] {
    return this.listRecords<ResearchImportTaskRecord>("SELECT record_json FROM research_import_tasks WHERE status = 'queued' ORDER BY created_at");
  }

  failInterruptedResearchImportTasks(): number {
    const interrupted = this.listRecords<ResearchImportTaskRecord>("SELECT record_json FROM research_import_tasks WHERE status = 'running' ORDER BY created_at");
    if (!interrupted.length) return 0;
    this.transaction(() => {
      for (const task of interrupted) {
        const attachment = this.getResearchAttachment(task.attachmentId);
        if (!attachment) continue;
        const now = new Date().toISOString();
        const failed: ResearchImportTaskRecord = {
          ...task, status: "failed", retryable: true, updatedAt: now, completedAt: now,
          error: { code: "service_restarted", message: "服务在解析文件时重启。原文件已保存，可以重试。" },
        };
        const failedAttachment: ResearchAttachmentRecord = { ...attachment, status: "failed", updatedAt: now };
        this.updateResearchImportTask(failed);
        this.updateResearchAttachment(failedAttachment);
        this.insertResearchImportEvent(task.id, "failed", now, { task: failed, attachment: failedAttachment });
      }
    });
    return interrupted.length;
  }

  private updateResearchAttachment(attachment: ResearchAttachmentRecord): void {
    this.db().prepare("UPDATE research_attachments SET status = ?, updated_at = ?, record_json = ? WHERE id = ?")
      .run(attachment.status, attachment.updatedAt, JSON.stringify(attachment), attachment.id);
  }

  private updateResearchImportTask(task: ResearchImportTaskRecord): void {
    this.db().prepare("UPDATE research_import_tasks SET status = ?, retryable = ?, updated_at = ?, record_json = ? WHERE id = ?")
      .run(task.status, task.retryable ? 1 : 0, task.updatedAt, JSON.stringify(task), task.id);
  }

  private insertResearchImportEvent(taskId: string, type: "progress" | "completed" | "failed" | "cancelled", createdAt: string, data: unknown): void {
    this.db().prepare("INSERT INTO research_import_task_events (task_id, event_type, created_at, data_json) VALUES (?, ?, ?, ?)")
      .run(taskId, type, createdAt, JSON.stringify(data));
  }

  getResearchSelection(id: string): ResearchSelectionRecord | undefined {
    return this.getRecord<ResearchSelectionRecord>("SELECT record_json FROM research_selections WHERE id = ?", id);
  }

  listResearchSelections(sessionId: string): ResearchSelectionRecord[] {
    return this.listRecords<ResearchSelectionRecord>("SELECT record_json FROM research_selections WHERE session_id = ? ORDER BY created_at, rowid", sessionId);
  }

  findResearchSelectionByIdempotencyKey(sessionId: string, idempotencyKey: string): ResearchSelectionRecord | undefined {
    return this.getRecord<ResearchSelectionRecord>("SELECT record_json FROM research_selections WHERE session_id = ? AND idempotency_key = ?", sessionId, idempotencyKey);
  }

  async createResearchSelection(selection: ResearchSelectionRecord, idempotencyKey: string): Promise<ResearchSelectionAccepted> {
    let accepted: ResearchSelectionAccepted | undefined;
    this.transaction(() => {
      const existing = this.findResearchSelectionByIdempotencyKey(selection.sessionId, idempotencyKey);
      if (existing) {
        accepted = { selection: existing };
        return;
      }
      this.db().prepare("INSERT INTO research_selections (id, session_id, node_id, idempotency_key, status, created_at, updated_at, record_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .run(selection.id, selection.sessionId, selection.nodeId ?? null, idempotencyKey, selection.status, selection.createdAt, selection.updatedAt, JSON.stringify(selection));
      accepted = { selection };
    });
    if (!accepted) throw new Error("Research selection was not persisted");
    return accepted;
  }

  async saveResearchSelection(record: ResearchSelectionRecord): Promise<void> {
    this.db().prepare(`INSERT INTO research_selections (id, session_id, node_id, status, created_at, updated_at, record_json)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET session_id=excluded.session_id, node_id=excluded.node_id, status=excluded.status, updated_at=excluded.updated_at, record_json=excluded.record_json`)
      .run(record.id, record.sessionId, record.nodeId ?? null, record.status, record.createdAt, record.updatedAt, JSON.stringify(record));
  }

  private insertResearchMessage(message: ResearchMessageRecord): void {
    const persisted = this.persistedResearchMessage(message);
    this.db().prepare("INSERT INTO research_messages (id, session_id, node_id, branch_id, role, status, is_inherited_prefix, created_at, updated_at, record_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(message.id, message.sessionId, message.nodeId ?? null, message.branchId ?? null, message.role, message.status, message.isInheritedPrefix ? 1 : 0, message.createdAt, message.updatedAt, JSON.stringify(persisted));
  }

  private insertResearchTask(task: ResearchTaskRecord): void {
    const { materialResearch: _materialResearchView, ...persisted } = task;
    this.db().prepare("INSERT INTO research_tasks (id, session_id, node_id, input_message_id, output_message_id, idempotency_key, status, retryable, created_at, updated_at, record_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(task.id, task.sessionId, task.nodeId ?? null, task.inputMessageId, task.outputMessageId, task.idempotencyKey, task.status, 0, task.createdAt, task.updatedAt, JSON.stringify(persisted));
  }

  getResearchBranch(id: string): ResearchBranchRecord | undefined {
    return this.getRecord<ResearchBranchRecord>("SELECT record_json FROM research_branches WHERE id = ?", id);
  }

  listResearchBranches(sessionId: string): ResearchBranchRecord[] {
    return this.listRecords<ResearchBranchRecord>("SELECT record_json FROM research_branches WHERE session_id = ? ORDER BY created_at, rowid", sessionId);
  }

  findResearchBranchByCreationKey(sessionId: string, idempotencyKey: string): ResearchBranchRecord | undefined {
    return this.getRecord<ResearchBranchRecord>("SELECT record_json FROM research_branches WHERE session_id = ? AND creation_idempotency_key = ?", sessionId, idempotencyKey);
  }

  /**
   * 深入研究分支创建：在同一事务中保存分支（来源关系）与第一轮消息、任务，
   * 再返回给服务层排队生成。幂等键命中时返回首次创建的分支与任务。
   */
  async createResearchBranch(session: ResearchSessionRecord, branch: ResearchBranchRecord, inputMessage: ResearchMessageRecord, outputMessage: ResearchMessageRecord, task: ResearchTaskRecord, composerPreferences: ComposerPreferences = { ...DEFAULT_COMPOSER_PREFERENCES }): Promise<DeepResearchAccepted> {
    let accepted: DeepResearchAccepted | undefined;
    this.transaction(() => {
      const existingBranch = this.findResearchBranchByCreationKey(branch.sessionId, task.idempotencyKey);
      if (existingBranch) {
        accepted = this.deepResearchAcceptedFor("branch", existingBranch, task.idempotencyKey);
        return;
      }
      const selection = this.getResearchSelection(branch.selectionId);
      if (!selection) throw new Error("Research selection not found");
      this.db().prepare("INSERT INTO research_branches (id, session_id, selection_id, status, created_at, updated_at, creation_idempotency_key, record_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .run(branch.id, branch.sessionId, branch.selectionId, branch.status, branch.createdAt, branch.updatedAt, task.idempotencyKey, JSON.stringify(branch));
      const nodeRecord: ResearchNodeRecord = {
        id: branch.id,
        sessionId: branch.sessionId,
        parentNodeId: branch.sessionId,
        nodeKind: "focus",
        originSelectionId: branch.selectionId,
        composerPreferences,
        status: "active",
        createdAt: branch.createdAt,
        updatedAt: branch.updatedAt,
      };
      this.db().prepare("INSERT INTO research_nodes (id, session_id, parent_node_id, node_kind, origin_selection_id, status, created_at, updated_at, creation_idempotency_key, record_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(nodeRecord.id, nodeRecord.sessionId, nodeRecord.parentNodeId ?? null, nodeRecord.nodeKind!, nodeRecord.originSelectionId ?? null, nodeRecord.status, nodeRecord.createdAt, nodeRecord.updatedAt, task.idempotencyKey, JSON.stringify(nodeRecord));
      // D1：创建父子边，幂等（INSERT OR IGNORE + UNIQUE 约束）
      if (nodeRecord.parentNodeId) {
        const edgeId = researchEdgeId("parent-child", nodeRecord.parentNodeId, nodeRecord.id);
        const edgeRecord: ResearchEdgeRecord = { id: edgeId, kind: "parent-child", fromNodeId: nodeRecord.parentNodeId, toNodeId: nodeRecord.id, createdAt: nodeRecord.createdAt, status: "active" };
        this.db().prepare("INSERT OR IGNORE INTO research_edges (id, kind, from_node_id, to_node_id, created_at, status, record_json) VALUES (?, ?, ?, ?, ?, ?, ?)")
          .run(edgeId, edgeRecord.kind, edgeRecord.fromNodeId, edgeRecord.toNodeId, edgeRecord.createdAt, edgeRecord.status, JSON.stringify(edgeRecord));
      }
      const updatedSession: ResearchSessionRecord = { ...session, updatedAt: task.createdAt };
      this.db().prepare("UPDATE research_sessions SET updated_at = ?, record_json = ? WHERE id = ?")
        .run(updatedSession.updatedAt, JSON.stringify(updatedSession), updatedSession.id);
      const nodeInput: ResearchMessageRecord = { ...inputMessage, nodeId: branch.id };
      const nodeOutput: ResearchMessageRecord = { ...outputMessage, nodeId: branch.id };
      const nodeTask: ResearchTaskRecord = { ...task, nodeId: branch.id };
      this.insertResearchMessage(nodeInput);
      this.insertResearchMessage(nodeOutput);
      this.insertResearchTask(nodeTask);
      accepted = { mode: "branch", session: updatedSession, branch, selection, inputMessage: nodeInput, outputMessage: nodeOutput, task: nodeTask };
    });
    if (!accepted) throw new Error("Research branch was not persisted");
    return accepted;
  }

  /**
   * 带来源的独立研究会话创建：会话 origin 列、第一轮消息与任务在同一事务中保存。
   * 幂等键复用 research_sessions.creation_idempotency_key（全局唯一）。
   */
  async createOriginResearchSession(session: ResearchSessionRecord, inputMessage: ResearchMessageRecord, outputMessage: ResearchMessageRecord, task: ResearchTaskRecord, composerPreferences: ComposerPreferences = { ...DEFAULT_COMPOSER_PREFERENCES }): Promise<DeepResearchAccepted> {
    let accepted: DeepResearchAccepted | undefined;
    this.transaction(() => {
      const existing = this.getRecord<ResearchSessionRecord>("SELECT record_json FROM research_sessions WHERE creation_idempotency_key = ?", task.idempotencyKey);
      if (existing) {
        const existingTask = this.findResearchTaskByIdempotencyKey(existing.id, task.idempotencyKey);
        if (!existingTask) throw new Error("Research session references a missing first task");
        const selectionId = existing.originSelectionId;
        const selection = selectionId ? this.getResearchSelection(selectionId) : undefined;
        const existingInput = this.getResearchMessage(existingTask.inputMessageId);
        const existingOutput = this.getResearchMessage(existingTask.outputMessageId);
        if (!selection || !existingInput || !existingOutput) throw new Error("Research session references incomplete persisted state");
        accepted = { mode: "session", session: existing, selection, inputMessage: existingInput, outputMessage: existingOutput, task: existingTask };
        return;
      }
      if (!session.originSelectionId) throw new Error("Origin research session requires a source selection");
      const selection = this.getResearchSelection(session.originSelectionId);
      if (!selection) throw new Error("Research selection not found");
      this.db().prepare("INSERT INTO research_sessions (id, status, created_at, updated_at, creation_idempotency_key, origin_selection_id, origin_session_id, is_favorite, record_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(session.id, session.status, session.createdAt, session.updatedAt, task.idempotencyKey, session.originSelectionId, session.originSessionId ?? null, session.isFavorite ? 1 : 0, JSON.stringify(session));
      const nodeRecord: ResearchNodeRecord = {
        id: session.id,
        sessionId: session.id,
        nodeKind: "root",
        originSelectionId: session.originSelectionId,
        composerPreferences,
        status: "active",
        createdAt: session.createdAt,
        updatedAt: session.updatedAt,
      };
      this.db().prepare("INSERT INTO research_nodes (id, session_id, parent_node_id, node_kind, origin_selection_id, status, created_at, updated_at, creation_idempotency_key, record_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(nodeRecord.id, nodeRecord.sessionId, nodeRecord.parentNodeId ?? null, nodeRecord.nodeKind!, nodeRecord.originSelectionId ?? null, nodeRecord.status, nodeRecord.createdAt, nodeRecord.updatedAt, task.idempotencyKey, JSON.stringify(nodeRecord));
      const nodeInput: ResearchMessageRecord = { ...inputMessage, nodeId: session.id };
      const nodeOutput: ResearchMessageRecord = { ...outputMessage, nodeId: session.id };
      const nodeTask: ResearchTaskRecord = { ...task, nodeId: session.id };
      this.insertResearchMessage(nodeInput);
      this.insertResearchMessage(nodeOutput);
      this.insertResearchTask(nodeTask);
      accepted = { mode: "session", session, selection, inputMessage: nodeInput, outputMessage: nodeOutput, task: nodeTask };
    });
    if (!accepted) throw new Error("Origin research session was not persisted");
    return accepted;
  }

  /**
   * 子节点创建：在同一事务中保存节点（来源关系）与第一轮消息、任务，
   * 再返回给服务层排队生成。幂等键命中时返回首次创建的节点与任务。
   */
  async createResearchChildNode(parentNode: ResearchNodeRecord, node: ResearchNodeRecord, selection: ResearchSelectionRecord, inputMessage: ResearchMessageRecord, outputMessage: ResearchMessageRecord, task: ResearchTaskRecord, termPreviewId?: string): Promise<NodeGrowthAccepted> {
    let accepted: NodeGrowthAccepted | undefined;
    this.transaction(() => {
      const preview = termPreviewId ? this.getResearchTermPreview(termPreviewId) : undefined;
      const entityId = preview?.entityId ?? preview?.marker.entityId;
      const entity = entityId ? this.getResearchTermEntity(entityId) : undefined;
      const previewSource = preview ? resolveTermPreviewSource(this, preview) : undefined;
      const markerTask = preview ? this.getResearchTermMarkerTaskByMessage(preview.messageId) : undefined;
      const savedMarker = previewSource ? validateTermMarkers(previewSource.message.content, markerTask?.markers ?? [])
        .find((marker) => researchTermPreviewMarkerKey(preview!.messageId, marker) === preview!.markerKey) : undefined;
      if (termPreviewId && (!preview || !previewSource
        || (preview.sourceKind !== "selection" && (entity?.sessionId !== node.sessionId
        || !savedMarker || markerTask?.bodyVersionId !== previewSource.marker.location?.bodyVersionId
        || this.getResearchTermEntity(savedMarker.entityId ?? "")?.id !== entity.id))
        || preview.nodeId !== parentNode.id || node.parentNodeId !== parentNode.id
        || selection.id !== preview.selectionId || node.originSelectionId !== selection.id
        || outputMessage.termPreviewId !== preview.id
        || this.getResearchSession(node.sessionId)?.status !== "active" || this.getResearchSession(node.sessionId)?.trashedAt)) {
        throw new ResearchValidationError("Term preview source position is unavailable for growth");
      }
      const previewNode = preview?.conceptNodeId ? this.getResearchNode(preview.conceptNodeId)
        : preview ? findTermMarkerChild(this, preview.nodeId, preview.messageId, preview.marker) : undefined;
      const existingNode = this.getRecord<ResearchNodeRecord>(
        "SELECT record_json FROM research_nodes WHERE session_id = ? AND creation_idempotency_key = ?",
        node.sessionId, task.idempotencyKey,
      );
      if (preview && existingNode && (existingNode.parentNodeId !== preview.nodeId || existingNode.originSelectionId !== preview.selectionId)) {
        throw new ResearchValidationError("Conflicting term growth key for another source position");
      }
      if (previewNode && existingNode && previewNode.id !== existingNode.id) throw new ResearchValidationError("Conflicting term growth key");
      const reusableNode = previewNode ?? existingNode;
      if (reusableNode) {
        const existingTask = preview ? this.listResearchTasksByNode(reusableNode.id).find((candidate) =>
          this.getResearchMessage(candidate.outputMessageId)?.termPreviewId === preview.id)
          : this.findResearchTaskByIdempotencyKey(node.sessionId, task.idempotencyKey);
        if (existingTask) {
          const existingInput = this.getResearchMessage(existingTask.inputMessageId);
          const existingOutput = this.getResearchMessage(existingTask.outputMessageId);
          const session = this.getResearchSession(reusableNode.sessionId);
          if (!existingInput || !existingOutput || !session) throw new Error("Research node references incomplete persisted state");
          if (preview) this.bindTermPreviewConcept(preview.id, reusableNode.id, selection);
          accepted = { node: reusableNode, session, selection, inputMessage: existingInput, outputMessage: existingOutput, task: existingTask };
          return;
        }
        if (!preview) throw new Error("Research node references a missing first task");
        // A prior explicit selection may have created this child before any explanation existed.
        node = reusableNode;
        inputMessage = { ...inputMessage, nodeId: node.id };
        outputMessage = { ...outputMessage, nodeId: node.id };
        task = { ...task, nodeId: node.id };
      }
      const session = this.getResearchSession(node.sessionId);
      if (!session) throw new Error("Research node references a missing session");
      // 术语生长的点击提及锚点可能尚无选区记录：子节点创建事务同时保证来源选区落库。
      if (!this.getResearchSelection(selection.id)) {
        this.db().prepare("INSERT INTO research_selections (id, session_id, node_id, status, created_at, updated_at, record_json) VALUES (?, ?, ?, ?, ?, ?, ?)")
          .run(selection.id, selection.sessionId, selection.nodeId ?? null, selection.status, selection.createdAt, selection.updatedAt, JSON.stringify(selection));
      }
      const updatedSession: ResearchSessionRecord = { ...session, updatedAt: task.createdAt };
      if (!reusableNode) {
        const nodeKind = resolveResearchNodeKind(node);
        node = { ...node, nodeKind };
        this.db().prepare("INSERT INTO research_nodes (id, session_id, parent_node_id, node_kind, origin_selection_id, status, created_at, updated_at, creation_idempotency_key, record_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
          .run(node.id, node.sessionId, node.parentNodeId ?? null, nodeKind, node.originSelectionId ?? null, node.status, node.createdAt, node.updatedAt, task.idempotencyKey, JSON.stringify(node));
      }
      // D1：创建父子边，幂等（INSERT OR IGNORE + UNIQUE 约束）
      if (!reusableNode && node.parentNodeId) {
        const edgeId = researchEdgeId("parent-child", node.parentNodeId, node.id);
        const edgeRecord: ResearchEdgeRecord = { id: edgeId, kind: "parent-child", fromNodeId: node.parentNodeId, toNodeId: node.id, createdAt: node.createdAt, status: "active" };
        this.db().prepare("INSERT OR IGNORE INTO research_edges (id, kind, from_node_id, to_node_id, created_at, status, record_json) VALUES (?, ?, ?, ?, ?, ?, ?)")
          .run(edgeId, edgeRecord.kind, edgeRecord.fromNodeId, edgeRecord.toNodeId, edgeRecord.createdAt, edgeRecord.status, JSON.stringify(edgeRecord));
      }
      this.db().prepare("UPDATE research_sessions SET updated_at = ?, record_json = ? WHERE id = ?")
        .run(updatedSession.updatedAt, JSON.stringify(updatedSession), updatedSession.id);
      this.insertResearchMessage(inputMessage);
      this.insertResearchMessage(outputMessage);
      this.insertResearchTask(task);
      if (preview) {
        this.syncTermPreviewAnswer({ ...preview, conceptNodeId: node.id });
        this.bindTermPreviewConcept(preview.id, node.id, selection);
      }
      accepted = { node, session: updatedSession, selection, inputMessage,
        outputMessage: this.getResearchMessage(outputMessage.id)!, task: this.getResearchTask(task.id)! };
    });
    if (!accepted) throw new Error("Research child node was not persisted");
    return accepted;
  }

  findExplicitResearchChildRequest(sessionId: string, idempotencyKey: string, request: string): ExplicitResearchChildAccepted | undefined {
    const raw = this.getSetting(`explicit_child_request:${sessionId}:${idempotencyKey}`);
    if (!raw) return undefined;
    const receipt = JSON.parse(raw) as { request: string; nodeId: string; taskId?: string };
    if (receipt.request !== request) throw new ResearchConflictError("Idempotency-Key was already used for a different child request", "idempotency_key_conflict");
    const node = this.getResearchNode(receipt.nodeId);
    const session = this.getResearchSession(sessionId);
    if (!node || !session) throw new Error("Explicit child request references incomplete persisted state");
    if (!receipt.taskId) return { node, session };
    const task = this.getResearchTask(receipt.taskId);
    const inputMessage = task && this.getResearchMessage(task.inputMessageId);
    const outputMessage = task && this.getResearchMessage(task.outputMessageId);
    if (!task || !inputMessage || !outputMessage) throw new Error("Explicit child request references a missing turn");
    return { node, session, firstTurn: { session, inputMessage, outputMessage, task } };
  }

  async createExplicitResearchChildNode(node: ResearchNodeRecord, idempotencyKey: string, selection?: ResearchSelectionRecord, submission?: ExplicitChildSubmission): Promise<ExplicitResearchChildAccepted> {
    let accepted: ExplicitResearchChildAccepted | undefined;
    this.transaction(() => {
      const session = this.getResearchSession(node.sessionId);
      if (!session) throw new Error("Research node references a missing session");
      if (session.trashedAt || session.status !== "active") throw new ResearchValidationError("Research session is unavailable");
      if (submission) {
        const repeated = this.findExplicitResearchChildRequest(session.id, idempotencyKey, submission.request);
        if (repeated) { accepted = repeated; return; }
        if (this.findResearchNodeByCreationKey(session.id, idempotencyKey) || this.findResearchTaskByIdempotencyKey(session.id, idempotencyKey)) {
          throw new ResearchConflictError("Idempotency-Key was already used by another operation", "idempotency_key_conflict");
        }
      }
      const parentNodeId = node.parentNodeId;
      if (!parentNodeId || !this.getResearchNode(parentNodeId)) throw new Error("Explicit research child requires a parent node");
      const marker = selection ? resolveSelectionTermMarker(this, selection) : undefined;
      if (selection && (!marker || selection.sessionId !== session.id
        || (selection.nodeId ?? selection.sessionId) !== parentNodeId)) {
        throw new ResearchValidationError("Term selection source is no longer current");
      }
      const messageId = selection?.anchor.kind === "message" ? selection.anchor.messageId : undefined;
      const positionNode = marker && messageId ? findTermMarkerChild(this, parentNodeId, messageId, marker) : undefined;
      const preview = marker && messageId ? this.findResearchTermPreview(parentNodeId, researchTermPreviewMarkerKey(messageId, marker)) : undefined;
      const canonicalSelectionId = positionNode?.originSelectionId ?? preview?.selectionId;
      if (canonicalSelectionId) {
        selection = this.getResearchSelection(canonicalSelectionId)!;
        node = { ...node, originSelectionId: selection.id };
      }
      const keyedNode = this.findResearchNodeByCreationKey(node.sessionId, idempotencyKey);
      const existingNode = positionNode ?? keyedNode;
      if (existingNode) {
        if (submission?.firstTurn && this.listResearchTasksByNode(existingNode.id).some((task) =>
          ["queued", "streaming", "running", "paused"].includes(task.status))) {
          throw new ResearchConflictError("该节点正在生成回答，请完成或停止当前任务后重试。", "node_busy");
        }
        // Only sending preferences may change. Never replace history, source or an existing title.
        node = { ...existingNode, ...(submission?.firstTurn ? { composerPreferences: node.composerPreferences } : {}) };
      }
      if (selection && !this.getResearchSelection(selection.id)) {
        this.db().prepare("INSERT INTO research_selections (id, session_id, node_id, status, created_at, updated_at, record_json) VALUES (?, ?, ?, ?, ?, ?, ?)")
          .run(selection.id, selection.sessionId, selection.nodeId ?? null, selection.status, selection.createdAt, selection.updatedAt, JSON.stringify(selection));
      }
      if (!existingNode) {
        const nodeKind = resolveResearchNodeKind(node);
        node = { ...node, nodeKind };
        this.db().prepare("INSERT INTO research_nodes (id, session_id, parent_node_id, node_kind, origin_selection_id, status, created_at, updated_at, creation_idempotency_key, record_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
          .run(node.id, node.sessionId, parentNodeId, nodeKind, node.originSelectionId ?? null, node.status, node.createdAt, node.updatedAt, idempotencyKey, JSON.stringify(node));
        const edgeId = researchEdgeId("parent-child", parentNodeId, node.id);
        const edge: ResearchEdgeRecord = { id: edgeId, kind: "parent-child", fromNodeId: parentNodeId, toNodeId: node.id, createdAt: node.createdAt, status: "active" };
        this.db().prepare("INSERT INTO research_edges (id, kind, from_node_id, to_node_id, created_at, status, record_json) VALUES (?, ?, ?, ?, ?, ?, ?)")
          .run(edge.id, edge.kind, edge.fromNodeId, edge.toNodeId, edge.createdAt, edge.status, JSON.stringify(edge));
      }
      const updatedSession = { ...session, updatedAt: submission?.firstTurn?.task.createdAt ?? (existingNode ? session.updatedAt : node.updatedAt) };
      this.db().prepare("UPDATE research_sessions SET updated_at = ?, record_json = ? WHERE id = ?")
        .run(updatedSession.updatedAt, JSON.stringify(updatedSession), session.id);
      const saveTurn = (turn: NonNullable<ExplicitChildSubmission["firstTurn"]>): ResearchTurnAccepted => {
        const inputMessage = { ...turn.inputMessage, nodeId: node.id };
        const outputMessage = { ...turn.outputMessage, nodeId: node.id };
        const task = { ...turn.task, nodeId: node.id };
        this.insertResearchMessage(inputMessage);
        this.insertResearchMessage(outputMessage);
        this.insertResearchTask(task);
        return { session: updatedSession, inputMessage, outputMessage, task };
      };
      if (submission?.explanation && preview && !this.listResearchMessagesByNode(node.id).some((message) => message.termPreviewId === preview.id)) {
        saveTurn(submission.explanation);
      }
      const firstTurn = submission?.firstTurn ? saveTurn(submission.firstTurn) : undefined;
      if (firstTurn) {
        node = { ...node, updatedAt: firstTurn.task.createdAt };
        this.db().prepare("UPDATE research_nodes SET updated_at = ?, record_json = ? WHERE id = ?")
          .run(node.updatedAt, JSON.stringify(node), node.id);
      }
      if (preview && selection) {
        if (preview.status === "completed" && submission?.explanation) this.bindTermPreviewConcept(preview.id, node.id, selection);
        else if (!preview.conceptNodeId) this.updateResearchTermPreview({ ...preview, conceptNodeId: node.id });
      }
      if (submission) {
        this.db().prepare("INSERT INTO settings (key, value) VALUES (?, ?)").run(`explicit_child_request:${session.id}:${idempotencyKey}`,
          JSON.stringify({ request: submission.request, nodeId: node.id, ...(firstTurn ? { taskId: firstTurn.task.id } : {}) }));
      }
      accepted = { node, session: updatedSession, ...(firstTurn ? { firstTurn } : {}) };
    });
    if (!accepted) throw new Error("Explicit research child was not persisted");
    return accepted;
  }

  async createForkNode(input: {
    node: ResearchNodeRecord;
    edge: ResearchPermanentEdgeRecord;
    inheritedMessages: ResearchMessageRecord[];
    preamble?: string;
    idempotencyKey: string;
    requestSignature: string;
  }): Promise<ForkResearchNodeAccepted> {
    let accepted: ForkResearchNodeAccepted | undefined;
    this.transaction(() => {
      const session = this.getResearchSession(input.node.sessionId);
      if (!session) throw new ResearchNotFoundError("Research session not found");
      if (session.trashedAt || session.status !== "active") throw new ResearchValidationError("Research session is unavailable");
      const receiptKey = `fork_request:${session.id}:${input.idempotencyKey}`;
      const existingRaw = this.getSetting(receiptKey);
      if (existingRaw) {
        const receipt = JSON.parse(existingRaw) as { requestSignature: string; nodeId: string };
        if (receipt.requestSignature !== input.requestSignature) {
          throw new ResearchConflictError("Idempotency-Key was already used for a different fork request", "idempotency_key_conflict");
        }
        const existingNode = this.getResearchNode(receipt.nodeId);
        if (!existingNode) throw new Error("Fork request references a missing node");
        const existingInherited = this.listResearchMessagesByNode(existingNode.id).filter((m) => m.isInheritedPrefix);
        accepted = { node: existingNode, session, inheritedMessages: existingInherited };
        return;
      }
      const parentNodeId = input.node.parentNodeId;
      if (!parentNodeId || !this.getResearchNode(parentNodeId)) throw new ResearchNotFoundError("Source node not found");
      const forkNode: ResearchNodeRecord = { ...input.node, nodeKind: "fork" };
      this.db().prepare(`INSERT INTO research_nodes
        (id, session_id, parent_node_id, node_kind, origin_selection_id, status, created_at, updated_at, creation_idempotency_key, record_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(forkNode.id, forkNode.sessionId, parentNodeId, "fork", forkNode.originSelectionId ?? null, forkNode.status, forkNode.createdAt, forkNode.updatedAt, input.idempotencyKey, JSON.stringify(forkNode));
      this.db().prepare(`INSERT OR IGNORE INTO research_edges
        (id, kind, from_node_id, to_node_id, created_at, status, record_json)
        VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .run(input.edge.id, input.edge.kind, input.edge.fromNodeId, input.edge.toNodeId, input.edge.createdAt, input.edge.status, JSON.stringify(input.edge));
      for (const message of input.inheritedMessages) {
        this.insertResearchMessage({ ...message, nodeId: forkNode.id, isInheritedPrefix: true });
      }
      if (input.preamble !== undefined) {
        this.db().prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
          .run(`node_preamble:${forkNode.id}`, input.preamble);
      }
      const updatedSession: ResearchSessionRecord = { ...session, updatedAt: forkNode.createdAt };
      this.db().prepare("UPDATE research_sessions SET updated_at = ?, record_json = ? WHERE id = ?")
        .run(updatedSession.updatedAt, JSON.stringify(updatedSession), session.id);
      this.db().prepare("INSERT INTO settings (key, value) VALUES (?, ?)")
        .run(receiptKey, JSON.stringify({ requestSignature: input.requestSignature, nodeId: forkNode.id }));
      const storedNode = this.getResearchNode(forkNode.id)!;
      const storedInherited = this.listResearchMessagesByNode(forkNode.id).filter((m) => m.isInheritedPrefix);
      accepted = { node: storedNode, session: updatedSession, inheritedMessages: storedInherited };
    });
    if (!accepted) throw new Error("Fork node was not persisted");
    return accepted;
  }

  async syncForkNode(input: {
    forkNodeId: string;
    updatedForkOrigin: ResearchNodeForkOrigin;
    updatedEdge: ResearchPermanentEdgeRecord;
    inheritedMessages: ResearchMessageRecord[];
    preamble?: string;
  }): Promise<SyncForkResult> {
    let result: SyncForkResult | undefined;
    this.transaction(() => {
      const forkNode = this.getResearchNode(input.forkNodeId);
      if (!forkNode || resolveResearchNodeKind(forkNode) !== "fork" || !forkNode.forkOrigin) {
        throw new ResearchValidationError("Target node is not a fork node");
      }
      const session = this.getResearchSession(forkNode.sessionId);
      if (!session || session.trashedAt || session.status !== "active") {
        throw new ResearchValidationError("Research session is unavailable");
      }
      if (this.listResearchTasksByNode(forkNode.id).some((task) => ["queued", "streaming", "running", "paused"].includes(task.status))) {
        throw new ResearchConflictError("该分支节点正在生成回答，请完成或停止后再同步。", "node_busy");
      }
      const now = new Date().toISOString();
      this.db().prepare("DELETE FROM research_messages WHERE node_id = ? AND is_inherited_prefix = 1").run(forkNode.id);
      for (const message of input.inheritedMessages) {
        this.insertResearchMessage({ ...message, nodeId: forkNode.id, isInheritedPrefix: true });
      }
      const updatedNode: ResearchNodeRecord = {
        ...forkNode,
        nodeKind: "fork",
        forkOrigin: input.updatedForkOrigin,
        updatedAt: now,
      };
      this.db().prepare("UPDATE research_nodes SET updated_at = ?, record_json = ? WHERE id = ?")
        .run(updatedNode.updatedAt, JSON.stringify(updatedNode), forkNode.id);
      this.db().prepare("UPDATE research_sessions SET updated_at = ?, record_json = ? WHERE id = ?")
        .run(now, JSON.stringify({ ...session, updatedAt: now }), session.id);
      this.db().prepare(`INSERT INTO research_edges
        (id, kind, from_node_id, to_node_id, created_at, status, record_json)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(kind, from_node_id, to_node_id) DO UPDATE SET status = excluded.status, record_json = excluded.record_json`)
        .run(input.updatedEdge.id, input.updatedEdge.kind, input.updatedEdge.fromNodeId, input.updatedEdge.toNodeId, input.updatedEdge.createdAt, input.updatedEdge.status, JSON.stringify(input.updatedEdge));
      if (input.preamble !== undefined) {
        this.db().prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
          .run(`node_preamble:${forkNode.id}`, input.preamble);
      }
      const storedNode = this.getResearchNode(forkNode.id)!;
      const storedInherited = this.listResearchMessagesByNode(forkNode.id).filter((m) => m.isInheritedPrefix);
      result = { node: storedNode, inheritedMessages: storedInherited, forkSourceStatus: "current" };
    });
    if (!result) throw new Error("Fork sync was not persisted");
    return result;
  }

  private deepResearchAcceptedFor(mode: "branch", branch: ResearchBranchRecord, idempotencyKey: string): DeepResearchAccepted {
    const existingTask = this.findResearchTaskByIdempotencyKey(branch.sessionId, idempotencyKey);
    const session = this.getResearchSession(branch.sessionId);
    const selection = this.getResearchSelection(branch.selectionId);
    const inputMessage = existingTask ? this.getResearchMessage(existingTask.inputMessageId) : undefined;
    const outputMessage = existingTask ? this.getResearchMessage(existingTask.outputMessageId) : undefined;
    if (!existingTask || !session || !selection || !inputMessage || !outputMessage) {
      throw new Error("Research branch references incomplete persisted state");
    }
    return { mode, session, branch, selection, inputMessage, outputMessage, task: existingTask };
  }

  getResearchLaterItem(id: string): ResearchLaterItemRecord | undefined {
    return this.getRecord<ResearchLaterItemRecord>("SELECT record_json FROM research_later_items WHERE id = ?", id);
  }

  findResearchLaterItemByCreationKey(idempotencyKey: string): ResearchLaterItemRecord | undefined {
    return this.getRecord<ResearchLaterItemRecord>("SELECT record_json FROM research_later_items WHERE creation_idempotency_key = ?", idempotencyKey);
  }

  findResearchLaterItemBySelectionId(selectionId: string): ResearchLaterItemRecord | undefined {
    return this.getRecord<ResearchLaterItemRecord>("SELECT record_json FROM research_later_items WHERE selection_id = ? ORDER BY created_at ASC, rowid ASC LIMIT 1", selectionId);
  }

  listResearchLaterItems(status?: ResearchLaterItemStatus): ResearchLaterItemRecord[] {
    if (status) {
      return this.listRecords<ResearchLaterItemRecord>("SELECT record_json FROM research_later_items WHERE status = ? ORDER BY created_at DESC, rowid DESC", status);
    }
    return this.listRecords<ResearchLaterItemRecord>("SELECT record_json FROM research_later_items ORDER BY created_at DESC, rowid DESC");
  }

  /**
   * 稍后再学项目创建：基础能力，不依赖 AI。
   * 幂等键命中时返回首次创建的项目，网络重试不重复创建。
   */
  async createResearchLaterItem(item: ResearchLaterItemRecord, idempotencyKey: string): Promise<ResearchLaterItemRecord> {
    let persisted: ResearchLaterItemRecord | undefined;
    this.transaction(() => {
      const existing = this.findResearchLaterItemByCreationKey(idempotencyKey);
      if (existing) {
        persisted = existing;
        return;
      }
      this.db().prepare("INSERT INTO research_later_items (id, session_id, node_id, selection_id, status, priority, note, created_at, updated_at, creation_idempotency_key, record_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(item.id, item.sessionId, item.nodeId ?? null, item.selectionId, item.status, item.priority, item.note ?? null, item.createdAt, item.updatedAt, idempotencyKey, JSON.stringify(item));
      persisted = item;
    });
    if (!persisted) throw new Error("Research later item was not persisted");
    return persisted;
  }

  async saveResearchLaterItem(record: ResearchLaterItemRecord): Promise<void> {
    this.db().prepare("UPDATE research_later_items SET status = ?, priority = ?, note = ?, updated_at = ?, record_json = ? WHERE id = ?")
      .run(record.status, record.priority, record.note ?? null, record.updatedAt, JSON.stringify(record), record.id);
  }

  async deleteResearchLaterItem(id: string): Promise<boolean> {
    return this.db().prepare("DELETE FROM research_later_items WHERE id = ?").run(id).changes === 1;
  }

  async saveResearchGroundingResult(result: ResearchGroundingResult): Promise<void> {
    this.transaction(() => {
      this.db().prepare("INSERT INTO research_grounding_runs (id, task_id, session_id, status, created_at, record_json) VALUES (?, ?, ?, ?, ?, ?)")
        .run(result.run.id, result.run.taskId, result.run.sessionId, result.run.status, result.run.createdAt, JSON.stringify(result.run));
      const sourceStatement = this.db().prepare("INSERT INTO research_grounding_sources (id, run_id, ordinal, created_at, record_json) VALUES (?, ?, ?, ?, ?)");
      for (const source of result.sources) sourceStatement.run(source.id, source.runId, source.ordinal, source.createdAt, JSON.stringify(source));
      const citationStatement = this.db().prepare("INSERT INTO research_citations (id, message_id, run_id, source_id, block_ordinal, marker_offset, created_at, record_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
      for (const citation of result.citations) citationStatement.run(citation.id, citation.messageId, citation.runId, citation.sourceId, citation.blockOrdinal, citation.markerOffset, citation.createdAt, JSON.stringify(citation));
      const task = this.getResearchTask(result.run.taskId);
      if (task) {
        const observations = task.contextAssemblySnapshot?.assemblies.map((entry) => observeContextAssembly(entry.audit)) ?? [];
        const retrievalDegraded = result.scope.status !== "grounded" && result.scope.status !== "evidence_prepared";
        this.updateResearchTask({
          ...task,
          groundingScope: result.scope,
          contextExplanations: contextExplanationCodes(observations, retrievalDegraded),
          updatedAt: result.run.completedAt ?? new Date().toISOString(),
        });
      }
    });
  }

  getResearchGroundingRun(id: string): ResearchGroundingRunRecord | undefined {
    return this.getRecord<ResearchGroundingRunRecord>("SELECT record_json FROM research_grounding_runs WHERE id = ?", id);
  }

  listResearchGroundingRuns(taskId: string): ResearchGroundingRunRecord[] {
    return this.listRecords<ResearchGroundingRunRecord>("SELECT record_json FROM research_grounding_runs WHERE task_id = ? ORDER BY created_at, rowid", taskId);
  }

  listResearchGroundingSources(runId: string): ResearchGroundingSourceRecord[] {
    return this.listRecords<ResearchGroundingSourceRecord>("SELECT record_json FROM research_grounding_sources WHERE run_id = ? ORDER BY ordinal", runId);
  }

  listResearchCitationsForMessages(messageIds: string[]): ResearchCitationRecord[] {
    if (!messageIds.length) return [];
    const placeholders = messageIds.map(() => "?").join(", ");
    return this.listRecords<ResearchCitationRecord>(`SELECT record_json FROM research_citations WHERE message_id IN (${placeholders}) ORDER BY message_id, block_ordinal, marker_offset, rowid`, ...messageIds);
  }

  // ── Versioned sidecar enhancement headers (SIDE-01) ───────────

  async createResearchSidecarRecord(record: ResearchSidecarRecord): Promise<ResearchSidecarRecord> {
    return this.insertResearchSidecarRecord(record);
  }

  private insertResearchSidecarRecord(record: ResearchSidecarRecord): ResearchSidecarRecord {
    const sessionId = this.validateResearchSidecarRecord(record);
    const existing = this.getResearchSidecarRecord(record.id);
    if (existing) {
      if (JSON.stringify(existing) !== JSON.stringify(record)) throw new Error("Research sidecar id already exists with different content");
      return existing;
    }
    this.db().prepare(`
      INSERT INTO research_sidecar_records
        (id, session_id, kind, body_version_id, content_id, start_offset, end_offset, generation_attempt, status, source_kind, precision, invalid_reason, created_at, updated_at, record_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      record.id,
      sessionId,
      record.kind,
      record.bodyVersionId,
      record.location.contentId,
      record.location.sourceRange.startOffset,
      record.location.sourceRange.endOffset,
      record.generationAttempt,
      record.status,
      record.source.kind,
      record.precision,
      record.invalidReason ?? null,
      record.createdAt,
      record.updatedAt,
      JSON.stringify(record),
    );
    return record;
  }

  getResearchSidecarRecord(id: string): ResearchSidecarRecord | undefined {
    return this.getRecord<ResearchSidecarRecord>("SELECT record_json FROM research_sidecar_records WHERE id = ?", id);
  }

  listResearchSidecarRecords(query: ResearchSidecarRecordQuery = {}): ResearchSidecarRecord[] {
    const where: string[] = [];
    const values: SQLInputValue[] = [];
    if (query.bodyVersionId) { where.push("body_version_id = ?"); values.push(query.bodyVersionId); }
    if (query.contentId) { where.push("content_id = ?"); values.push(query.contentId); }
    if (query.kind) { where.push("kind = ?"); values.push(query.kind); }
    if (query.statuses?.length) {
      where.push(`status IN (${query.statuses.map(() => "?").join(", ")})`);
      values.push(...query.statuses);
    }
    return this.listRecords<ResearchSidecarRecord>(
      `SELECT record_json FROM research_sidecar_records${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at, id`,
      ...values,
    );
  }

  async completeResearchSidecarRecord(id: string, updatedAt: string): Promise<ResearchSidecarRecord> {
    const current = this.requireResearchSidecarRecord(id);
    if (current.status !== "pending") throw new Error("Only pending research sidecars can complete");
    const completed: ResearchSidecarRecord = { ...current, status: "ready", invalidReason: undefined, updatedAt };
    this.validateResearchSidecarRecord(completed);
    this.updateResearchSidecarRecord(completed);
    return completed;
  }

  async recomputeResearchSidecarRecord(id: string, updatedAt: string): Promise<ResearchSidecarRecord> {
    const current = this.requireResearchSidecarRecord(id);
    if (current.status === "pending") throw new Error("Pending research sidecar is already awaiting computation");
    const recomputing: ResearchSidecarRecord = {
      ...current,
      generationAttempt: current.generationAttempt + 1,
      status: "pending",
      invalidReason: undefined,
      updatedAt,
    };
    this.validateResearchSidecarRecord(recomputing);
    this.updateResearchSidecarRecord(recomputing);
    return recomputing;
  }

  async invalidateResearchSidecarRecord(id: string, reason: ResearchSidecarInvalidReason, updatedAt: string): Promise<ResearchSidecarRecord> {
    const current = this.requireResearchSidecarRecord(id);
    const invalid: ResearchSidecarRecord = { ...current, status: "invalid", invalidReason: reason, updatedAt };
    this.validateResearchSidecarRecord(invalid);
    this.updateResearchSidecarRecord(invalid);
    return invalid;
  }

  async deleteResearchSidecarRecord(id: string): Promise<boolean> {
    return this.db().prepare("DELETE FROM research_sidecar_records WHERE id = ?").run(id).changes === 1;
  }

  invalidateInterruptedResearchSidecarRecords(updatedAt: string): number {
    const interrupted = this.listResearchSidecarRecords({ statuses: ["pending"] });
    if (!interrupted.length) return 0;
    this.transaction(() => {
      for (const record of interrupted) {
        this.updateResearchSidecarRecord({ ...record, status: "invalid", invalidReason: "service-restarted", updatedAt });
      }
    });
    return interrupted.length;
  }

  private requireResearchSidecarRecord(id: string): ResearchSidecarRecord {
    const record = this.getResearchSidecarRecord(id);
    if (!record) throw new Error(`Research sidecar not found: ${id}`);
    return record;
  }

  private updateResearchSidecarRecord(record: ResearchSidecarRecord): void {
    this.db().prepare(`
      UPDATE research_sidecar_records
      SET generation_attempt = ?, status = ?, invalid_reason = ?, updated_at = ?, record_json = ?
      WHERE id = ?
    `).run(record.generationAttempt, record.status, record.invalidReason ?? null, record.updatedAt, JSON.stringify(record), record.id);
  }

  private validateResearchSidecarRecord(record: ResearchSidecarRecord): string {
    if (!record.id.trim()) throw new Error("Research sidecar id is required");
    if (!["citation", "term-marker", "chapter"].includes(record.kind)) throw new Error("Unsupported research sidecar kind");
    if (!["pending", "ready", "invalid"].includes(record.status)) throw new Error("Unsupported research sidecar status");
    if (!["model", "provider", "rule"].includes(record.source.kind)) throw new Error("Unsupported research sidecar source");
    if (!["exact", "block", "content"].includes(record.precision)) throw new Error("Unsupported research sidecar precision");
    if (!Number.isSafeInteger(record.generationAttempt) || record.generationAttempt < 1) throw new Error("Research sidecar generationAttempt must be positive");
    if (record.status === "invalid" ? !record.invalidReason : record.invalidReason !== undefined) {
      throw new Error("Research sidecar invalidReason must match invalid status");
    }
    if (record.invalidReason && ![
      "body-version-superseded", "content-deleted", "range-invalid", "generation-failed", "service-restarted", "source-unavailable",
    ].includes(record.invalidReason)) throw new Error("Unsupported research sidecar invalidation reason");
    validateResearchStableLocation(record.location);
    if (record.location.bodyVersionId !== record.bodyVersionId) throw new Error("Research sidecar location must reference its body version");

    const version = this.getBodyVersion(record.bodyVersionId);
    if (version) {
      if (version.id !== researchBodyVersionId(version.messageId, version.content)
        || version.contentHash !== hashBodyContent(version.content)) {
        throw new Error("Research sidecar cannot bind an invalid body version");
      }
      const message = this.getResearchMessage(version.messageId);
      if (!message) throw new Error("Research sidecar body message is missing");
      const projection = record.location.visibleRange ? projectMarkdownDocument(version.content) : undefined;
      const resolution = resolveResearchStableLocation(record.location, {
        contentId: version.messageId,
        bodyVersionId: version.id,
        source: version.content,
        ...(projection ? {
          visibleText: markdownStableVisibleText(projection),
          projectSourceRange: (range) => {
            const projected = projectMarkdownSourceRange(projection, { start: range.startOffset, end: range.endOffset });
            return projected ? { startOffset: projected.visibleRange.start, endOffset: projected.visibleRange.end } : undefined;
          },
        } : {}),
      });
      if (resolution.kind === "degraded") throw new Error(`Research sidecar range is invalid: ${resolution.reason}`);
      return message.sessionId;
    }

    const snapshot = this.getResearchContentSnapshot(record.bodyVersionId);
    const block = snapshot?.blocks.find((candidate) => candidate.id === record.location.contentId);
    if (!snapshot || !block) throw new Error("Research sidecar cannot bind an unfinished or missing content version");
    const projection = record.location.visibleRange && researchContentIsMarkdown(block)
      ? projectMarkdownDocument(block.text)
      : undefined;
    const resolution = resolveResearchStableLocation(record.location, {
      contentId: block.id,
      bodyVersionId: snapshot.id,
      source: block.text,
      ...(projection ? {
        visibleText: markdownStableVisibleText(projection),
        projectSourceRange: (range) => {
          const projected = projectMarkdownSourceRange(projection, { start: range.startOffset, end: range.endOffset });
          return projected ? { startOffset: projected.visibleRange.start, endOffset: projected.visibleRange.end } : undefined;
        },
      } : {}),
    });
    if (resolution.kind === "degraded") throw new Error(`Research sidecar range is invalid: ${resolution.reason}`);
    return snapshot.sessionId;
  }

  // ── Independent term-marker extraction tasks (SIDE-04) ───────

  /** 旧 ID 保留重定向，已保存的标记和预览不因身份归并失去入口。 */
  getResearchTermEntity(id: string): ResearchTermEntityRecord | undefined {
    const visited = new Set<string>();
    let entity = this.readResearchTermEntity(id);
    while (entity?.mergedIntoId) {
      if (visited.has(entity.id)) throw new Error("Circular term entity identity");
      visited.add(entity.id);
      const target = this.readResearchTermEntity(entity.mergedIntoId);
      if (!target || target.sessionId !== entity.sessionId) throw new Error("Invalid term entity redirect");
      entity = target;
    }
    return entity;
  }

  listResearchTermEntities(sessionId: string): ResearchTermEntityRecord[] {
    const session = this.getResearchSession(sessionId);
    if (!session || session.trashedAt) return [];
    this.transaction(() => this.restoreLegacyResearchTermEntities(sessionId));
    return this.listRegisteredResearchTermEntities(sessionId);
  }

  /** 抽取已经完成语义分组；此处只校验归属、精确来源并分配持久身份。 */
  registerResearchTermEntities(task: ResearchTermMarkerTaskRecord, groups: ResearchTermEntityRegistration[], options: { allowArchivedInFlight?: boolean } = {}): TermMarker[] | undefined {
    const markers: TermMarker[] = [];
    let selected: TermMarker[] | undefined;
    this.transaction(() => {
      const current = this.getResearchTermMarkerTask(task.id);
      const message = this.getResearchMessage(task.messageId);
      const session = this.getResearchSession(task.sessionId);
      if (!current || current.status !== "running" || current.bodyVersionId !== task.bodyVersionId
        || current.attempts !== task.attempts
        || current.generationAttempt !== task.generationAttempt || current.fullReviewRequested !== task.fullReviewRequested
        || !message || message.sessionId !== task.sessionId || (message.nodeId ?? message.branchId ?? message.sessionId) !== task.nodeId
        || this.getResearchNode(task.nodeId)?.sessionId !== task.sessionId
        || researchBodyVersionId(message.id, message.content) !== task.bodyVersionId
        || !session || session.trashedAt || (session.status !== "active" && !options.allowArchivedInFlight)) return;
      for (const group of groups) {
        if (group.markers.some((marker) => marker.location?.contentId !== message.id || marker.location.bodyVersionId !== task.bodyVersionId)) throw new Error("Term entity mention must reference its message body");
        const valid = validateTermMarkers(normalizeBodyContent(message.content), group.markers);
        if (!valid.length || valid.length !== group.markers.length) throw new Error("Term entity requires exact current mentions");
        const sourceKeys = valid.map((marker) => termEntitySourceKey(message.id, task.bodyVersionId, marker));
        const directory = this.listRegisteredResearchTermEntities(task.sessionId);
        let entity = group.existingEntityId ? this.getResearchTermEntity(group.existingEntityId) : undefined;
        if (group.existingEntityId && (!entity || entity.sessionId !== task.sessionId)) throw new Error("Term entity must belong to the current session");
        if (entity && (entity.markerKind ?? "concept") !== (group.markerKind ?? "concept")) throw new Error("Term entry kinds must match");
        const bySource = directory.filter((candidate) => candidate.sourceKeys.some((key) => sourceKeys.includes(key)));
        entity ??= bySource[0];
        const now = new Date().toISOString();
        const identitySource = group.identitySource === "legacy" ? (entity ? entity.identitySource : "legacy") : "extraction";
        entity = {
          ...(entity ?? { id: `term-entity:${randomUUID()}`, sessionId: task.sessionId, createdAt: now }),
          identitySource,
          markerKind: group.markerKind ?? "concept",
          name: entity?.name ?? group.name,
          aliases: [...new Set([...(entity?.aliases ?? []), group.name, ...group.aliases])],
          category: entity?.category ?? group.category,
          description: entity?.description || group.description,
          sourceKeys: [...new Set([...(entity?.sourceKeys ?? []), ...sourceKeys])],
          updatedAt: now,
        };
        this.saveResearchTermEntity(entity);
        for (const source of bySource) {
          if (source.id !== entity.id) entity = this.mergeResearchTermEntities(source.id, entity.id);
        }
        for (const marker of valid) markers.push({
          ...marker, entityId: entity.id, markerKind: entity.markerKind,
          ...(entity.conceptNodeId ? { conceptNodeId: entity.conceptNodeId } : {}),
        });
      }
      selected = this.selectRegisteredTermMentions(task, message.content, markers);
    });
    return selected;
  }

  /** 合并范围与原名称范围均保留身份依据，预览/生长仍消费同一持久提及契约。 */
  private selectRegisteredTermMentions(task: ResearchTermMarkerTaskRecord, content: string, markers: TermMarker[]): TermMarker[] {
    const selected = selectTermEntityMentions(content, markers.map((marker) => ({ ...marker,
      entityId: marker.entityId ? this.getResearchTermEntity(marker.entityId)?.id ?? marker.entityId : undefined,
      canonicalName: marker.entityId ? this.getResearchTermEntity(marker.entityId)?.name : marker.canonicalName,
    })), this.listRegisteredResearchTermEntities(task.sessionId), task.conflictingRanges);
    for (const marker of selected) {
      const entity = marker.entityId ? this.getResearchTermEntity(marker.entityId) : undefined;
      if (!entity || entity.sessionId !== task.sessionId) continue;
      const key = termEntitySourceKey(task.messageId, task.bodyVersionId, marker);
      if (!entity.sourceKeys.includes(key)) this.saveResearchTermEntity({ ...entity, sourceKeys: [...entity.sourceKeys, key] });
    }
    // 历史预览/节点仍拥有原来的精确来源。仅保留已保存预览引用、且本轮仍准入同一实体的旧提及，
    // 作为 API 兼容来源；正式视图沿用精确范围投影全部有效入口，不能用 sourceKeys 猜新提及。
    const retained: TermMarker[] = [];
    for (const preview of this.listResearchTermPreviewsByNode(task.nodeId)) {
      if (preview.messageId !== task.messageId) continue;
      const source = resolveTermPreviewSource(this, preview, true);
      if (!source) continue;
      const prior = validateTermMarkers(content, [...markers, ...task.markers]).find((candidate) =>
        candidate.text === source.marker.text && candidate.blockOrdinal === source.marker.blockOrdinal
        && candidate.startOffset === source.marker.startOffset && candidate.endOffset === source.marker.endOffset);
      const entity = prior?.entityId ? this.getResearchTermEntity(prior.entityId) : undefined;
      const ownerId = preview.entityId ?? preview.marker.entityId;
      const owner = ownerId ? this.getResearchTermEntity(ownerId) : undefined;
      if (!prior || !entity || entity.sessionId !== task.sessionId || entity.id !== owner?.id
        || (prior.location && task.conflictingRanges?.some((range) =>
          prior.location!.sourceRange.startOffset < range.endOffset && prior.location!.sourceRange.endOffset > range.startOffset))
        || !selected.some((marker) => marker.entityId === entity.id)
        || [...selected, ...retained].some((marker) => marker.blockOrdinal === prior.blockOrdinal
          && marker.startOffset === prior.startOffset && marker.endOffset === prior.endOffset)) continue;
      retained.push({ ...prior, entityId: entity.id, canonicalName: entity.name });
    }
    return [...selected, ...retained];
  }

  private readResearchTermEntity(id: string): ResearchTermEntityRecord | undefined {
    const row = this.db().prepare("SELECT concept_node_id, record_json FROM research_term_entities WHERE id = ?").get(id) as { concept_node_id: string | null; record_json: string } | undefined;
    return row ? { ...JSON.parse(row.record_json) as ResearchTermEntityRecord, conceptNodeId: row.concept_node_id ?? undefined } : undefined;
  }

  private listRegisteredResearchTermEntities(sessionId: string): ResearchTermEntityRecord[] {
    const rows = this.db().prepare("SELECT concept_node_id, record_json FROM research_term_entities WHERE session_id = ? AND merged_into_id IS NULL ORDER BY created_at, id").all(sessionId) as Array<{ concept_node_id: string | null; record_json: string }>;
    return rows.map((row) => ({ ...JSON.parse(row.record_json) as ResearchTermEntityRecord, conceptNodeId: row.concept_node_id ?? undefined }));
  }

  private saveResearchTermEntity(entity: ResearchTermEntityRecord): void {
    const prior = this.readResearchTermEntity(entity.id);
    if (prior && prior.sessionId !== entity.sessionId) throw new Error("Term entity session cannot change");
    if (!this.getResearchSession(entity.sessionId)) throw new Error("Term entity session is missing");
    if (entity.conceptNodeId && this.getResearchNode(entity.conceptNodeId)?.sessionId !== entity.sessionId) throw new Error("Term entity node must belong to its session");
    this.db().prepare(`INSERT INTO research_term_entities (id, session_id, concept_node_id, merged_into_id, created_at, updated_at, record_json)
      VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET concept_node_id = excluded.concept_node_id,
      merged_into_id = excluded.merged_into_id, updated_at = excluded.updated_at, record_json = excluded.record_json`)
      .run(entity.id, entity.sessionId, entity.conceptNodeId ?? null, entity.mergedIntoId ?? null, entity.createdAt, entity.updatedAt, JSON.stringify(entity));
  }

  private mergeResearchTermEntities(fromId: string, toId: string): ResearchTermEntityRecord {
    const from = this.getResearchTermEntity(fromId);
    const to = this.getResearchTermEntity(toId);
    if (!from || !to || from.sessionId !== to.sessionId) throw new Error("Term identity merge requires the same session");
    if (from.id === to.id) return to;
    if ((from.markerKind ?? "concept") !== (to.markerKind ?? "concept")) throw new Error("Term entry kinds must match");
    if (from.conceptNodeId && to.conceptNodeId && from.conceptNodeId !== to.conceptNodeId) throw new Error("Term identities have different concept nodes");
    const now = new Date().toISOString();
    let identitySource = to.identitySource;
    if (from.identitySource === "extraction") identitySource = "extraction";
    if (identitySource === "legacy" && from.identitySource === undefined) identitySource = undefined;
    const merged = { ...to, identitySource, conceptNodeId: to.conceptNodeId ?? from.conceptNodeId,
      explanationPreviewId: to.explanationPreviewId ?? from.explanationPreviewId,
      aliases: [...new Set([...to.aliases, from.name, ...from.aliases])], sourceKeys: [...new Set([...to.sourceKeys, ...from.sourceKeys])], updatedAt: now };
    this.saveResearchTermEntity({ ...from, conceptNodeId: undefined, mergedIntoId: to.id, updatedAt: now });
    this.saveResearchTermEntity(merged);
    return merged;
  }

  private bindResearchTermEntityNode(entityId: string, nodeId: string): ResearchTermEntityRecord {
    let entity = this.getResearchTermEntity(entityId);
    if (!entity || this.getResearchNode(nodeId)?.sessionId !== entity.sessionId) throw new Error("Term entity node must belong to its session");
    if (entity.conceptNodeId && entity.conceptNodeId !== nodeId) throw new Error("Term entity already has a different node");
    const existing = this.listRegisteredResearchTermEntities(entity.sessionId).find((candidate) => candidate.conceptNodeId === nodeId);
    if (existing && existing.id !== entity.id) entity = this.mergeResearchTermEntities(entity.id, existing.id);
    if (entity.conceptNodeId === nodeId) return entity;
    const bound = { ...entity, conceptNodeId: nodeId, updatedAt: new Date().toISOString() };
    this.saveResearchTermEntity(bound);
    return bound;
  }

  /** 历史节点/已绑定预览优先；回答内旧 entityId 只证明该回答内的语义分组。 */
  private restoreLegacyResearchTermEntities(sessionId: string): void {
    const nodes = this.listResearchNodes(sessionId);
    const concepts = listResearchConcepts(this, sessionId);
    const previews = nodes.flatMap((node) => this.listResearchTermPreviewsByNode(node.id));
    const currentSources = new Map(previews.flatMap((preview) => {
      const source = resolveTermPreviewSource(this, preview);
      return source ? [[preview.id, source] as const] : [];
    }));
    const ensure = (input: { key: string; name: string; aliases?: string[]; category: TermMarker["category"]; description: string; conceptNodeId?: string; sourceKeys?: string[]; preferredId?: string; createdAt: string }) => {
      const entries = this.listRegisteredResearchTermEntities(sessionId);
      const preferred = input.preferredId ? this.getResearchTermEntity(input.preferredId) : undefined;
      let entity = entries.find((entry) => input.conceptNodeId && entry.conceptNodeId === input.conceptNodeId)
        ?? (preferred?.sessionId === sessionId ? preferred : undefined)
        ?? entries.find((entry) => entry.sourceKeys.some((key) => [input.key, ...(input.sourceKeys ?? [])].includes(key)));
      entity = { ...(entity ?? { id: `term-entity:${stableLegacySidecarHash(`${sessionId}:${input.key}`)}`, sessionId, identitySource: "legacy", createdAt: input.createdAt }),
        name: entity?.name ?? input.name, aliases: [...new Set([...(entity?.aliases ?? []), input.name, ...(input.aliases ?? [])])],
        category: entity?.category ?? input.category, description: entity?.description || input.description,
        sourceKeys: [...new Set([...(entity?.sourceKeys ?? []), input.key, ...(input.sourceKeys ?? [])])],
        updatedAt: entity?.updatedAt ?? input.createdAt,
      };
      this.saveResearchTermEntity(entity);
      if (input.conceptNodeId && preferred?.sessionId === sessionId && preferred.id !== entity.id) {
        entity = this.mergeResearchTermEntities(preferred.id, entity.id);
      }
      if (input.conceptNodeId) entity = this.bindResearchTermEntityNode(entity.id, input.conceptNodeId);
      return entity;
    };
    for (const node of nodes) {
      if (node.isFusionNode || !node.originSelectionId) continue;
      const task = this.listResearchTasksByNode(node.id)[0];
      if (!task || (!node.termConcept && !task.promptVersion.startsWith("term-preview-"))) continue;
      const preview = previews.find((entry) => entry.status === "completed" && (entry.conceptNodeId === node.id || entry.selectionId === node.originSelectionId));
      if (preview?.entityId) continue;
      const answer = this.getResearchMessageBody(task.outputMessageId);
      const description = preview?.content.trim() || (answer?.status === "completed" ? answer.content : "");
      const name = node.termConcept?.name ?? preview?.marker.text ?? this.getResearchSelection(node.originSelectionId)?.text;
      if (!name || !description.trim()) continue;
      const known = preview?.marker.entityId ? this.getResearchTermEntity(preview.marker.entityId) : undefined;
      ensure({ key: `node:${node.id}`, name: known?.sessionId === sessionId ? known.name : name, category: node.termConcept?.category ?? preview?.marker.category ?? "concept", description,
        conceptNodeId: node.id, preferredId: preview?.marker.entityId,
        aliases: known?.sessionId === sessionId ? [] : previews.filter((entry) => entry.conceptNodeId === node.id).map((entry) => entry.marker.text), createdAt: node.createdAt });
    }
    const tasks = this.listRecords<ResearchTermMarkerTaskRecord>("SELECT record_json FROM research_term_marker_tasks WHERE session_id = ? ORDER BY created_at, id", sessionId);
    for (const task of tasks) {
      const message = this.getResearchMessage(task.messageId);
      if (!message || message.sessionId !== sessionId || researchBodyVersionId(message.id, message.content) !== task.bodyVersionId) continue;
      const valid = validateTermMarkers(normalizeBodyContent(message.content), task.markers);
      const groups = new Map<string, TermMarker[]>();
      for (const marker of valid) {
        const key = marker.entityId ?? marker.mentionId ?? `${marker.blockOrdinal}:${marker.startOffset}:${marker.endOffset}`;
        groups.set(key, [...(groups.get(key) ?? []), marker]);
      }
      const replacements = new Map<TermMarker, TermMarker>();
      for (const [key, mentions] of groups) {
        const first = mentions[0]!;
        const known = first.entityId ? this.getResearchTermEntity(first.entityId) : undefined;
        if (known?.sessionId === sessionId && known.identitySource === "extraction") continue;
        const sameSource = (entry: ResearchTermPreviewRecord) => {
          const source = currentSources.get(entry.id);
          if (!source || source.message.id !== message.id) return false;
          const prior = entry.marker.entityId ? this.getResearchTermEntity(entry.marker.entityId) : undefined;
          if (known && prior?.id !== known.id) return false;
          return mentions.some((marker) => marker.text === source.marker.text && marker.blockOrdinal === source.marker.blockOrdinal
            && marker.startOffset === source.marker.startOffset && marker.endOffset === source.marker.endOffset);
        };
        const boundPreview = previews.find((entry) => entry.conceptNodeId && sameSource(entry));
        // marker 的节点字段始终保留为候选，确认绑定只能来自实体或已绑定的预览。
        const nodeId = (known?.sessionId === sessionId ? known.conceptNodeId : undefined)
          ?? boundPreview?.conceptNodeId;
        const registeredNode = nodeId ? this.listRegisteredResearchTermEntities(sessionId).find((entry) => entry.conceptNodeId === nodeId) : undefined;
        const completed = previews.filter((entry) => entry.status === "completed" && sameSource(entry))
          .sort((a, b) => (a.completedAt ?? a.updatedAt).localeCompare(b.completedAt ?? b.updatedAt))[0];
        const entity = ensure({ key: `legacy:${message.id}:${key}`, preferredId: first.entityId, name: known?.sessionId === sessionId ? known.name : first.text,
          aliases: known?.sessionId === sessionId ? [] : mentions.map((marker) => marker.text), category: first.category,
          description: registeredNode?.description ?? completed?.content ?? deriveMessageBlocks(message.content)[first.blockOrdinal]?.text ?? "",
          ...(registeredNode ? { conceptNodeId: registeredNode.conceptNodeId } : {}),
          sourceKeys: mentions.map((marker) => termEntitySourceKey(message.id, task.bodyVersionId, marker)), createdAt: task.createdAt });
        for (const marker of mentions) {
          const validProposal = concepts.some((concept) => concept.nodeId === marker.conceptNodeId);
          replacements.set(marker, { ...marker, entityId: entity.id, conceptNodeId: entity.conceptNodeId ?? (validProposal ? marker.conceptNodeId : undefined) });
        }
      }
      if (!replacements.size) continue;
      // 只有通过逐字复核的提及可恢复身份；完成任务再按确定性位置规则投影。
      const restoredMarkers = task.markers.map((marker) => {
        const match = [...replacements].find(([validMarker]) => validMarker.mentionId === marker.mentionId
          && validMarker.blockOrdinal === marker.blockOrdinal && validMarker.startOffset === marker.startOffset && validMarker.endOffset === marker.endOffset);
        return match?.[1] ?? marker;
      });
      const nextMarkers = task.status === "completed"
        ? this.selectRegisteredTermMentions(task, message.content, restoredMarkers) : restoredMarkers;
      if (JSON.stringify(nextMarkers) !== JSON.stringify(task.markers)) {
        this.db().prepare("UPDATE research_term_marker_tasks SET record_json = ? WHERE id = ?").run(JSON.stringify({ ...task, markers: nextMarkers }), task.id);
        // 旧任务恢复与新抽取使用相同的范围事实；原预览选区及原 sourceKeys 继续保留。
        if (this.getBodyVersion(task.bodyVersionId)) {
          const existing = this.listResearchSidecarRecords({ bodyVersionId: task.bodyVersionId, kind: "term-marker" })
            .filter((record) => record.source.referenceId === task.id);
          for (const record of existing) this.db().prepare("DELETE FROM research_sidecar_records WHERE id = ?").run(record.id);
          for (const marker of nextMarkers) {
            if (!marker.location) continue;
            this.insertResearchSidecarRecord({
              id: `sidecar:term-marker:${task.messageId}:${task.generationAttempt}:${task.bodyVersionId}:${marker.mentionId}`,
              kind: "term-marker", bodyVersionId: task.bodyVersionId, location: marker.location,
              generationAttempt: task.generationAttempt, status: "ready", source: { kind: "model", referenceId: task.id },
              precision: "exact", createdAt: task.createdAt, updatedAt: task.updatedAt,
            });
          }
        }
      }
    }
    for (const preview of previews) {
      if (preview.entityId) continue;
      const source = currentSources.get(preview.id);
      if (!source || source.message.sessionId !== sessionId) continue;
      const { message, marker } = source;
      const nodeEntity = preview.conceptNodeId ? this.listRegisteredResearchTermEntities(sessionId).find((entry) => entry.conceptNodeId === preview.conceptNodeId) : undefined;
      const known = marker.entityId ? this.getResearchTermEntity(marker.entityId) : undefined;
      const bodyVersionId = researchBodyVersionId(message.id, message.content);
      const entity = ensure({ key: `legacy:${message.id}:${marker.entityId ?? marker.mentionId ?? preview.id}`, preferredId: marker.entityId,
        name: known?.sessionId === sessionId ? known.name : marker.text, category: marker.category,
        description: preview.status === "completed" && preview.content.trim() ? preview.content : deriveMessageBlocks(message.content)[marker.blockOrdinal]?.text ?? "",
        ...(nodeEntity ? { conceptNodeId: nodeEntity.conceptNodeId } : {}),
        sourceKeys: [termEntitySourceKey(message.id, bodyVersionId, marker)], createdAt: preview.createdAt });
      if (preview.marker.entityId !== entity.id) this.updateResearchTermPreview({ ...preview, marker: { ...preview.marker, entityId: entity.id } });
    }
  }

  getResearchTermMarkerTask(id: string): ResearchTermMarkerTaskRecord | undefined {
    return this.getRecord<ResearchTermMarkerTaskRecord>("SELECT record_json FROM research_term_marker_tasks WHERE id = ?", id);
  }

  getResearchTermMarkerTaskByMessage(messageId: string): ResearchTermMarkerTaskRecord | undefined {
    return this.getRecord<ResearchTermMarkerTaskRecord>("SELECT record_json FROM research_term_marker_tasks WHERE message_id = ?", messageId);
  }

  listResearchTermMarkerTasksByMessageIds(messageIds: readonly string[]): ResearchTermMarkerTaskRecord[] {
    return this.listByChunkedIds<ResearchTermMarkerTaskRecord>(
      messageIds,
      (placeholders) => `SELECT record_json FROM research_term_marker_tasks WHERE message_id IN (${placeholders})`,
    );
  }

  async upsertResearchTermMarkerTask(record: ResearchTermMarkerTaskRecord): Promise<ResearchTermMarkerTaskRecord> {
    this.validateResearchTermMarkerTask(record);
    this.db().prepare(`
      INSERT INTO research_term_marker_tasks
        (id, session_id, node_id, message_id, body_version_id, generation_attempt, status, created_at, updated_at, record_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(message_id) DO UPDATE SET
        id = excluded.id,
        session_id = excluded.session_id,
        node_id = excluded.node_id,
        body_version_id = excluded.body_version_id,
        generation_attempt = excluded.generation_attempt,
        status = excluded.status,
        updated_at = excluded.updated_at,
        record_json = excluded.record_json
    `).run(
      record.id, record.sessionId, record.nodeId, record.messageId, record.bodyVersionId,
      record.generationAttempt, record.status, record.createdAt, record.updatedAt, JSON.stringify(record),
    );
    return record;
  }

  claimResearchTermMarkerTask(id: string): ResearchTermMarkerTaskRecord | undefined {
    let claimed: ResearchTermMarkerTaskRecord | undefined;
    this.transaction(() => {
      const current = this.getResearchTermMarkerTask(id);
      if (!current || current.status !== "queued") return;
      const session = this.getResearchSession(current.sessionId);
      if (!session || session.trashedAt || session.status !== "active") return;
      const now = new Date().toISOString();
      const next: ResearchTermMarkerTaskRecord = {
        ...current,
        status: "running",
        attempts: current.attempts + 1,
        startedAt: now,
        updatedAt: now,
        error: undefined,
      };
      const result = this.db().prepare("UPDATE research_term_marker_tasks SET status = 'running', updated_at = ?, record_json = ? WHERE id = ? AND status = 'queued'")
        .run(now, JSON.stringify(next), id);
      if (result.changes === 1) claimed = next;
    });
    return claimed;
  }

  async updateResearchTermMarkerTask(record: ResearchTermMarkerTaskRecord): Promise<ResearchTermMarkerTaskRecord> {
    this.validateResearchTermMarkerTask(record);
    const result = this.db().prepare(`
      UPDATE research_term_marker_tasks
      SET body_version_id = ?, generation_attempt = ?, status = ?, updated_at = ?, record_json = ?
      WHERE id = ?
    `).run(record.bodyVersionId, record.generationAttempt, record.status, record.updatedAt, JSON.stringify(record), record.id);
    if (result.changes !== 1) throw new Error("Research term-marker task was not persisted");
    return record;
  }

  listRecoverableResearchTermMarkerTasks(sessionId?: string): ResearchTermMarkerTaskRecord[] {
    return this.listRecords<ResearchTermMarkerTaskRecord>(
      `SELECT record_json FROM research_term_marker_tasks WHERE status IN ('queued', 'running', 'failed')
       ${sessionId === undefined ? "" : "AND session_id = ?"} ORDER BY created_at, id`,
      ...(sessionId === undefined ? [] : [sessionId]),
    ).filter(task => {
      const session = this.getResearchSession(task.sessionId);
      return session?.status === "active" && !session.trashedAt && (task.status !== "failed" || task.retryable);
    });
  }

  private validateResearchTermMarkerTask(record: ResearchTermMarkerTaskRecord): void {
    if (!record.id.trim() || !record.sessionId.trim() || !record.nodeId.trim() || !record.messageId.trim()) {
      throw new Error("Research term-marker task identity is required");
    }
    if (!["queued", "running", "completed", "failed"].includes(record.status)) throw new Error("Invalid research term-marker task status");
    if (!Number.isSafeInteger(record.generationAttempt) || record.generationAttempt < 1) throw new Error("Research term-marker generation attempt must be positive");
    if (!Number.isSafeInteger(record.attempts) || record.attempts < 0) throw new Error("Research term-marker attempts must be non-negative");
    if (record.bodyVersionId !== researchBodyVersionId(record.messageId, this.getResearchMessage(record.messageId)?.content ?? "")) {
      throw new Error("Research term-marker task must reference the current message body version");
    }
  }

  // ── Semantic Slices (E1) ──────────────────────────────────────

  /** E2：正式生成成功后原子删除同一消息的临时切片，再写入完整正式集合。 */
  async replaceSlicesForMessage(messageId: string, slices: ResearchSliceRecord[], taskId?: string): Promise<void> {
    if (!messageId.trim()) throw new Error("messageId is required to replace slices");
    if (!slices.length || slices.some((slice) => slice.messageId !== messageId)) {
      throw new Error("Replacement slices must be a non-empty set for one message");
    }
    const stmt = this.db().prepare(`
      INSERT INTO research_slices (id, node_id, message_id, ordinal, is_provisional, created_at, record_json)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    this.transaction(() => {
      this.db().prepare("DELETE FROM research_slices WHERE message_id = ?").run(messageId);
      for (const slice of slices) {
        stmt.run(slice.id, slice.nodeId, slice.messageId, slice.ordinal, slice.isProvisional ? 1 : 0, slice.createdAt, JSON.stringify(slice));
      }
      if (taskId) {
        const task = this.getResearchTask(taskId);
        if (!task || task.outputMessageId !== messageId) throw new Error("Slice replacement task does not match its output message");
        this.updateResearchTask({ ...task, sliceCount: slices.length, updatedAt: new Date().toISOString() });
      }
    });
  }

  listSlicesByNode(nodeId: string): ResearchSliceRecord[] {
    return this.listRecords<ResearchSliceRecord>("SELECT record_json FROM research_slices WHERE node_id = ? ORDER BY ordinal", nodeId);
  }

  listSlicesByMessage(messageId: string): ResearchSliceRecord[] {
    return this.listRecords<ResearchSliceRecord>("SELECT record_json FROM research_slices WHERE message_id = ? ORDER BY ordinal", messageId);
  }

  // ── Body Version & Semantic Fragment (#35) ─────────────────────

  /** 幂等写入正文版本：id 由 messageId+contentHash 决定，重复写入被忽略（同文同标识）。 */
  async createResearchBodyVersion(version: ResearchBodyVersionRecord): Promise<void> {
    this.transaction(() => {
      const inserted = this.db().prepare(`
        INSERT OR IGNORE INTO research_body_versions (id, message_id, node_id, version, content_hash, origin, created_at, record_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(version.id, version.messageId, version.nodeId, version.version, version.contentHash, version.origin, version.createdAt, JSON.stringify(version));
      if (inserted.changes !== 1) return;
      const superseded = this.listResearchSidecarRecords({ contentId: version.messageId, statuses: ["pending", "ready"] })
        .filter((record) => record.bodyVersionId !== version.id);
      for (const record of superseded) {
        this.updateResearchSidecarRecord({
          ...record,
          status: "invalid",
          invalidReason: "body-version-superseded",
          updatedAt: version.createdAt,
        });
      }
    });
  }

  /** 幂等批量写入语义片段（事务内，冲突忽略）。 */
  async createSemanticFragments(fragments: ResearchSemanticFragmentRecord[]): Promise<void> {
    if (!fragments.length) return;
    const stmt = this.db().prepare(`
      INSERT OR IGNORE INTO research_semantic_fragments (id, body_version_id, message_id, node_id, ordinal, start_offset, end_offset, is_provisional, created_at, record_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    this.transaction(() => {
      for (const f of fragments) {
        stmt.run(f.id, f.bodyVersionId, f.messageId, f.nodeId, f.ordinal, f.startOffset, f.endOffset, f.isProvisional ? 1 : 0, f.createdAt, JSON.stringify(f));
      }
    });
  }

  getBodyVersion(id: string): ResearchBodyVersionRecord | undefined {
    return this.getRecord<ResearchBodyVersionRecord>("SELECT record_json FROM research_body_versions WHERE id = ?", id);
  }

  getBodyVersionForMessage(messageId: string): ResearchBodyVersionRecord | undefined {
    return this.getRecord<ResearchBodyVersionRecord>("SELECT record_json FROM research_body_versions WHERE message_id = ? ORDER BY version DESC LIMIT 1", messageId);
  }

  listFragmentsByBodyVersion(bodyVersionId: string): ResearchSemanticFragmentRecord[] {
    return this.listRecords<ResearchSemanticFragmentRecord>("SELECT record_json FROM research_semantic_fragments WHERE body_version_id = ? ORDER BY ordinal", bodyVersionId);
  }

  listFragmentsByMessage(messageId: string): ResearchSemanticFragmentRecord[] {
    return this.listRecords<ResearchSemanticFragmentRecord>("SELECT record_json FROM research_semantic_fragments WHERE message_id = ? ORDER BY ordinal", messageId);
  }

  listFragmentsByNode(nodeId: string): ResearchSemanticFragmentRecord[] {
    return this.listRecords<ResearchSemanticFragmentRecord>("SELECT record_json FROM research_semantic_fragments WHERE node_id = ? ORDER BY ordinal", nodeId);
  }

  // ── Fusion proposals (F1) ──────────────────────────────────────

  getResearchFusionProposal(id: string): ResearchFusionProposalRecord | undefined {
    return this.getRecord<ResearchFusionProposalRecord>("SELECT record_json FROM research_fusion_proposals WHERE id = ?", id);
  }

  findResearchFusionProposalByNodePair(loNodeId: string, hiNodeId: string): ResearchFusionProposalRecord | undefined {
    return this.getRecord<ResearchFusionProposalRecord>(
      "SELECT record_json FROM research_fusion_proposals WHERE lo_node_id = ? AND hi_node_id = ?",
      loNodeId,
      hiNodeId,
    );
  }

  listResearchFusionProposalsByNode(nodeId: string, statuses?: readonly ResearchFusionProposalStatus[]): ResearchFusionProposalRecord[] {
    if (!statuses?.length) {
      return this.listRecords<ResearchFusionProposalRecord>(
        "SELECT record_json FROM research_fusion_proposals WHERE lo_node_id = ? OR hi_node_id = ? ORDER BY created_at DESC, rowid DESC",
        nodeId,
        nodeId,
      );
    }
    const placeholders = statuses.map(() => "?").join(", ");
    return this.listRecords<ResearchFusionProposalRecord>(
      `SELECT record_json FROM research_fusion_proposals WHERE (lo_node_id = ? OR hi_node_id = ?) AND status IN (${placeholders}) ORDER BY created_at DESC, rowid DESC`,
      nodeId,
      nodeId,
      ...statuses,
    );
  }

  async createResearchFusionProposal(proposal: ResearchFusionProposalRecord): Promise<ResearchFusionProposalRecord> {
    if (proposal.loNodeId >= proposal.hiNodeId) throw new Error("Fusion proposal node pair must be normalized");
    let persisted: ResearchFusionProposalRecord | undefined;
    this.transaction(() => {
      const existing = this.findResearchFusionProposalByNodePair(proposal.loNodeId, proposal.hiNodeId);
      if (existing) {
        persisted = existing;
        return;
      }
      this.db().prepare(`INSERT INTO research_fusion_proposals
        (id, lo_node_id, hi_node_id, relation_type, reason, status, created_at, updated_at, record_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(
          proposal.id,
          proposal.loNodeId,
          proposal.hiNodeId,
          proposal.relationType,
          proposal.reason,
          proposal.status,
          proposal.createdAt,
          proposal.updatedAt,
          JSON.stringify(proposal),
        );
      persisted = proposal;
    });
    if (!persisted) throw new Error("Research fusion proposal was not persisted");
    return persisted;
  }

  async saveResearchFusionProposal(proposal: ResearchFusionProposalRecord): Promise<void> {
    if (proposal.loNodeId >= proposal.hiNodeId) throw new Error("Fusion proposal node pair must be normalized");
    this.db().prepare(`UPDATE research_fusion_proposals
      SET relation_type = ?, reason = ?, status = ?, updated_at = ?, record_json = ?
      WHERE id = ?`)
      .run(
        proposal.relationType,
        proposal.reason,
        proposal.status,
        proposal.updatedAt,
        JSON.stringify(proposal),
        proposal.id,
      );
  }

  private updateResearchMessage(message: ResearchMessageRecord): void {
    const persisted = this.persistedResearchMessage(message);
    this.db().prepare("UPDATE research_messages SET status = ?, updated_at = ?, record_json = ? WHERE id = ?")
      .run(message.status, message.updatedAt, JSON.stringify(persisted), message.id);
  }

  /** New writes contain pure message fields; process steps live in research_message_process_steps. */
  private persistedResearchMessage(message: ResearchMessageRecord): ResearchMessageRecord {
    const {
      processSteps: _processSteps,
      reasoning: _reasoningView,
      reasoningRecordId: _reasoningRecordId,
      providerThinking: _providerThinking,
      versions: _retiredVersions,
      ...persisted
    } = message as ResearchMessageRecord & {
      reasoning?: unknown;
      reasoningRecordId?: unknown;
      providerThinking?: unknown;
      versions?: unknown;
    };
    return persisted;
  }

  private hydrateResearchMessagesProcessSteps(messages: ResearchMessageRecord[]): ResearchMessageRecord[] {
    if (!messages.length) return [];
    const assistantIds = messages.filter((m) => m.role === "assistant").map((m) => m.id);
    const stepsByMessage = new Map<string, MessageProcessStep[]>();
    if (assistantIds.length > 0) {
      const idsJson = JSON.stringify(assistantIds);
      const rows = this.db().prepare(`
        SELECT s.message_id, s.record_json
        FROM research_message_process_steps s
        INNER JOIN (
          SELECT message_id, MAX(generation_attempt) AS max_attempt
          FROM research_message_process_steps
          WHERE message_id IN (SELECT value FROM json_each(?))
          GROUP BY message_id
        ) latest
          ON latest.message_id = s.message_id AND latest.max_attempt = s.generation_attempt
        ORDER BY s.seq ASC, s.rowid ASC
      `).all(idsJson) as Array<{ message_id: string; record_json: string }>;
      for (const row of rows) {
        const list = stepsByMessage.get(row.message_id) ?? [];
        list.push(JSON.parse(row.record_json) as MessageProcessStep);
        stepsByMessage.set(row.message_id, list);
      }
    }
    return messages.map((message) => {
      const cleaned = this.publicResearchMessage(message);
      const steps = stepsByMessage.get(message.id);
      return steps?.length ? { ...cleaned, processSteps: steps } : cleaned;
    });
  }

  /** Strip retired inline reasoning/version fields while preserving structured processSteps when attached. */
  private publicResearchMessage(message: ResearchMessageRecord): ResearchMessageRecord {
    const {
      reasoning: _reasoning,
      reasoningRecordId: _reasoningRecordId,
      providerThinking: _providerThinking,
      versions: _retiredVersions,
      ...publicMessage
    } = message as ResearchMessageRecord & {
      reasoning?: unknown;
      reasoningRecordId?: unknown;
      providerThinking?: unknown;
      versions?: unknown;
    };
    return publicMessage;
  }

  private finalizeRunningProcessSteps(
    messageId: string,
    generationAttempt: number,
    terminalStatus: "completed" | "stopped",
    now: string,
  ): void {
    const rows = this.db().prepare(
      "SELECT id, record_json FROM research_message_process_steps WHERE message_id = ? AND generation_attempt = ? AND status = 'running'",
    ).all(messageId, generationAttempt) as Array<{ id: string; record_json: string }>;
    const update = this.db().prepare(
      "UPDATE research_message_process_steps SET status = ?, updated_at = ?, record_json = ? WHERE id = ?",
    );
    for (const row of rows) {
      const step = JSON.parse(row.record_json) as MessageProcessStep;
      const next = { ...step, status: terminalStatus, completedAt: now };
      update.run(terminalStatus, now, JSON.stringify(next), row.id);
    }
  }

  private clearMessageProcessSteps(message: ResearchMessageRecord): ResearchMessageRecord {
    this.db().prepare("DELETE FROM research_message_process_steps WHERE message_id = ?").run(message.id);
    const { processSteps: _steps, ...cleared } = message;
    return cleared;
  }

  private updateTemporaryFusionMessage(message: ResearchTemporaryFusionMessageRecord): void {
    this.db().prepare("UPDATE research_temporary_fusion_messages SET status = ?, updated_at = ?, record_json = ? WHERE id = ?")
      .run(message.status, message.updatedAt, JSON.stringify(message), message.id);
  }

  private updateTemporaryFusionTask(task: ResearchTemporaryFusionTaskRecord): void {
    this.db().prepare("UPDATE research_temporary_fusion_tasks SET status = ?, retryable = ?, updated_at = ?, record_json = ? WHERE id = ?")
      .run(task.status, task.retryable ? 1 : 0, task.updatedAt, JSON.stringify(task), task.id);
  }

  private updateResearchTask(task: ResearchTaskRecord): void {
    const { materialResearch: _materialResearchView, ...persisted } = task;
    this.db().prepare("UPDATE research_tasks SET status = ?, retryable = ?, updated_at = ?, record_json = ? WHERE id = ?")
      .run(task.status, task.retryable ? 1 : 0, task.updatedAt, JSON.stringify(persisted), task.id);
  }

  private upsertMaterialResearchRun(run: MaterialResearchRunRecord): void {
    this.db().prepare(`INSERT INTO material_research_runs (task_id, generation_attempt, status, stage, created_at, updated_at, record_json)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(task_id, generation_attempt) DO UPDATE SET status=excluded.status, stage=excluded.stage, updated_at=excluded.updated_at, record_json=excluded.record_json`)
      .run(run.taskId, run.generationAttempt, run.status, run.stage, run.createdAt, run.updatedAt, JSON.stringify(run));
  }

  private insertResearchEvent(taskId: string, type: "snapshot" | "delta" | "process_step" | "process_step_delta" | "body_demoted_to_commentary" | "citation_candidate" | "search_call" | "search_citation" | "web_search" | "execution" | "activity" | "material_activity" | "completed" | "failed" | "stopped", createdAt: string, data: unknown): void {
    this.db().prepare("INSERT INTO research_task_events (task_id, event_type, created_at, data_json) VALUES (?, ?, ?, ?)")
      .run(taskId, type, createdAt, JSON.stringify(data));
  }

  private pruneTerminalResearchTaskEvents(taskId: string): void {
    this.db().prepare("DELETE FROM research_task_events WHERE task_id = ? AND event_type IN ('delta', 'process_step_delta')").run(taskId);
  }

  private pruneTerminalTermPreviewEvents(previewId: string): void {
    this.db().prepare("DELETE FROM research_term_preview_events WHERE preview_id = ? AND event_type IN ('delta', 'thinking_delta', 'activity')").run(previewId);
  }

  private updateResearchTermPreviewRecordOnly(preview: ResearchTermPreviewRecord): void {
    this.db().prepare("UPDATE research_term_previews SET status = ?, content = ?, retryable = ?, provider = ?, model = ?, prompt_version = ?, updated_at = ?, started_at = ?, completed_at = ?, record_json = ? WHERE id = ?")
      .run(
        preview.status, preview.content, preview.retryable ? 1 : 0, preview.provider ?? null, preview.model ?? null,
        preview.promptVersion, preview.updatedAt, preview.startedAt ?? null, preview.completedAt ?? null,
        JSON.stringify(preview), preview.id,
      );
  }

  private updateResearchTermPreview(preview: ResearchTermPreviewRecord): void {
    this.updateResearchTermPreviewRecordOnly(preview);
    this.syncTermPreviewAnswer(preview);
  }

  /** The node message is a projection of the same explanation task, never another model run. */
  private syncTermPreviewAnswer(preview: ResearchTermPreviewRecord): void {
    if (!preview.conceptNodeId) return;
    const task = this.listResearchTasksByNode(preview.conceptNodeId).find(task =>
      this.getResearchMessage(task.outputMessageId)?.termPreviewId === preview.id);
    const current = task ? this.getResearchMessage(task.outputMessageId) : undefined;
    if (!task || !current) return;
    const stopped = preview.error?.code === "cancelled";
    const status: ResearchTaskRecord["status"] = stopped ? "stopped" : preview.status === "running" ? "streaming" : preview.status;
    const generationAttempt = preview.generationAttempt ?? 1;
    if (generationAttempt !== (task.generationAttempt ?? 1)) {
      this.db().prepare("DELETE FROM research_task_events WHERE task_id = ?").run(task.id);
    }
    const message: ResearchMessageRecord = { ...current, content: preview.content,
      status: status === "queued" ? "pending" : status, updatedAt: preview.updatedAt,
      webSearch: preview.webSearch ? { ...preview.webSearch, bodyVersionId: researchBodyVersionId(current.id, preview.content) } : undefined };
    const updated: ResearchTaskRecord = { ...task, status, generationAttempt, retryable: preview.retryable,
      provider: preview.provider, model: preview.model, completionMetadata: preview.completionMetadata,
      ...(preview.executionIntent ? { executionIntent: structuredClone(preview.executionIntent) } : {}),
      error: preview.error ? { code: preview.error.code === "cancelled" ? "provider_error" : preview.error.code, message: preview.error.message } : undefined,
      updatedAt: preview.updatedAt, startedAt: preview.startedAt, completedAt: preview.completedAt };
    this.updateResearchMessage(message);
    this.updateResearchTask(updated);
    if (status === "completed" || status === "failed" || status === "stopped") {
      this.insertResearchEvent(task.id, status, preview.updatedAt, { task: updated, message });
      this.pruneTerminalResearchTaskEvents(task.id);
    } else if (preview.content.startsWith(current.content) && preview.content.length > current.content.length) {
      this.insertResearchEvent(task.id, "delta", preview.updatedAt, {
        taskId: task.id,
        messageId: message.id,
        delta: preview.content.slice(current.content.length),
        offset: current.content.length,
        updatedAt: preview.updatedAt,
      });
    } else {
      this.insertResearchEvent(task.id, "snapshot", preview.updatedAt, { task: updated, message });
    }
  }

  private insertResearchTermPreviewEvent(previewId: string, type: "snapshot" | "delta" | "thinking_delta" | "activity" | "reset_body" | "completed" | "failed", createdAt: string, data: unknown): void {
    this.db().prepare("INSERT INTO research_term_preview_events (preview_id, event_type, created_at, data_json) VALUES (?, ?, ?, ?)")
      .run(previewId, type, createdAt, JSON.stringify(data));
  }

  private createSchema(): void {
    this.db().exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS captures (
        id TEXT PRIMARY KEY, client_capture_id TEXT NOT NULL UNIQUE, checksum TEXT NOT NULL,
        created_at TEXT NOT NULL, record_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS captures_checksum_idx ON captures(checksum);
      CREATE TABLE IF NOT EXISTS artifacts (
        id TEXT PRIMARY KEY, checksum TEXT NOT NULL, created_at TEXT NOT NULL, record_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS artifacts_checksum_idx ON artifacts(checksum);
      CREATE TABLE IF NOT EXISTS fragments (
        id TEXT PRIMARY KEY, capture_id TEXT NOT NULL, ordinal INTEGER NOT NULL,
        created_at TEXT NOT NULL, record_json TEXT NOT NULL,
        FOREIGN KEY(capture_id) REFERENCES captures(id)
      );
      CREATE INDEX IF NOT EXISTS fragments_capture_idx ON fragments(capture_id, ordinal);
      CREATE TABLE IF NOT EXISTS knowledge_items (
        id TEXT PRIMARY KEY, capture_id TEXT NOT NULL, fragment_id TEXT NOT NULL,
        created_at TEXT NOT NULL, record_json TEXT NOT NULL,
        FOREIGN KEY(capture_id) REFERENCES captures(id), FOREIGN KEY(fragment_id) REFERENCES fragments(id)
      );
      CREATE INDEX IF NOT EXISTS knowledge_capture_idx ON knowledge_items(capture_id);
      CREATE TABLE IF NOT EXISTS review_proposals (
        id TEXT PRIMARY KEY, capture_id TEXT NOT NULL, created_at TEXT NOT NULL, record_json TEXT NOT NULL,
        FOREIGN KEY(capture_id) REFERENCES captures(id)
      );
      CREATE INDEX IF NOT EXISTS proposals_capture_idx ON review_proposals(capture_id);
      CREATE TABLE IF NOT EXISTS paired_clients (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS agent_runs (
        id TEXT PRIMARY KEY, capture_id TEXT NOT NULL, status TEXT NOT NULL, provider TEXT NOT NULL,
        model TEXT NOT NULL, created_at TEXT NOT NULL, record_json TEXT NOT NULL,
        FOREIGN KEY(capture_id) REFERENCES captures(id)
      );
      CREATE INDEX IF NOT EXISTS agent_runs_capture_idx ON agent_runs(capture_id, created_at);
      CREATE TABLE IF NOT EXISTS relations (
        id TEXT PRIMARY KEY, proposal_id TEXT NOT NULL UNIQUE, source_capture_id TEXT NOT NULL,
        target_capture_id TEXT, status TEXT NOT NULL, created_at TEXT NOT NULL, record_json TEXT NOT NULL,
        FOREIGN KEY(proposal_id) REFERENCES review_proposals(id), FOREIGN KEY(source_capture_id) REFERENCES captures(id),
        FOREIGN KEY(target_capture_id) REFERENCES captures(id)
      );
      CREATE INDEX IF NOT EXISTS relations_source_idx ON relations(source_capture_id, status);
      CREATE INDEX IF NOT EXISTS relations_target_idx ON relations(target_capture_id, status);
      CREATE TABLE IF NOT EXISTS user_decisions (
        id TEXT PRIMARY KEY, proposal_id TEXT, relation_id TEXT, created_at TEXT NOT NULL, record_json TEXT NOT NULL,
        FOREIGN KEY(proposal_id) REFERENCES review_proposals(id), FOREIGN KEY(relation_id) REFERENCES relations(id)
      );
      CREATE TABLE IF NOT EXISTS topics (
        id TEXT PRIMARY KEY, status TEXT NOT NULL, updated_at TEXT NOT NULL, record_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS topic_memberships (
        topic_id TEXT NOT NULL, capture_id TEXT NOT NULL, created_at TEXT NOT NULL,
        PRIMARY KEY(topic_id, capture_id), FOREIGN KEY(topic_id) REFERENCES topics(id), FOREIGN KEY(capture_id) REFERENCES captures(id)
      );
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS legacy_migrations (
        source_path TEXT PRIMARY KEY, status TEXT NOT NULL, backup_path TEXT, migrated_at TEXT NOT NULL
      );
      INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (1, datetime('now'));
    `);
  }

  private migrateSchema(): void {
    let version = (this.db().prepare("SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations").get() as { version: number }).version;
    if (version < 2) {
      this.transaction(() => {
        this.db().exec(`
        CREATE TABLE workflow_runs (
          id TEXT PRIMARY KEY, workflow_type TEXT NOT NULL, idempotency_key TEXT NOT NULL,
          material_set_version TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL, record_json TEXT NOT NULL
        );
        CREATE UNIQUE INDEX workflow_runs_active_idempotency_idx
          ON workflow_runs(workflow_type, idempotency_key, material_set_version) WHERE status != 'failed';
        CREATE TABLE workflow_steps (
          id TEXT PRIMARY KEY, workflow_run_id TEXT NOT NULL, step_type TEXT NOT NULL,
          status TEXT NOT NULL, created_at TEXT NOT NULL, record_json TEXT NOT NULL,
          FOREIGN KEY(workflow_run_id) REFERENCES workflow_runs(id)
        );
        CREATE TABLE model_calls (
          id TEXT PRIMARY KEY, workflow_run_id TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL,
          status TEXT NOT NULL, created_at TEXT NOT NULL, record_json TEXT NOT NULL,
          FOREIGN KEY(workflow_run_id) REFERENCES workflow_runs(id)
        );
        CREATE TABLE recent_cluster_snapshots (
          id TEXT PRIMARY KEY, workflow_run_id TEXT NOT NULL UNIQUE, material_set_version TEXT NOT NULL,
          created_at TEXT NOT NULL, record_json TEXT NOT NULL,
          FOREIGN KEY(workflow_run_id) REFERENCES workflow_runs(id)
        );
        INSERT INTO schema_migrations(version, applied_at) VALUES (2, datetime('now'));
      `);
      });
      version = 2;
    }
    if (version < 3) {
      this.transaction(() => {
        this.db().exec(`
          ALTER TABLE recent_cluster_snapshots ADD COLUMN publication_sequence INTEGER;
          UPDATE recent_cluster_snapshots SET publication_sequence = rowid WHERE publication_sequence IS NULL;
          CREATE UNIQUE INDEX recent_cluster_snapshots_publication_idx
            ON recent_cluster_snapshots(publication_sequence);
          INSERT INTO schema_migrations(version, applied_at) VALUES (3, datetime('now'));
        `);
      });
      version = 3;
    }
    if (version < 4) {
      this.transaction(() => {
        this.db().exec(`
          ALTER TABLE workflow_steps ADD COLUMN ordinal INTEGER NOT NULL DEFAULT 0;
          ALTER TABLE workflow_steps ADD COLUMN lease_owner TEXT;
          ALTER TABLE workflow_steps ADD COLUMN lease_expires_at TEXT;
          UPDATE workflow_steps SET ordinal = CASE step_type WHEN 'freeze_materials' THEN 0 WHEN 'exact_deduplication' THEN 1 ELSE 2 END;
          CREATE UNIQUE INDEX workflow_steps_run_ordinal_idx ON workflow_steps(workflow_run_id, ordinal);
          CREATE INDEX workflow_steps_claim_idx ON workflow_steps(status, lease_expires_at);
          INSERT INTO schema_migrations(version, applied_at) VALUES (4, datetime('now'));
        `);
      });
    }
    if (version < 5) {
      this.transaction(() => {
        this.db().exec(`
          CREATE TABLE IF NOT EXISTS topic_document_versions (
            id TEXT PRIMARY KEY,
            topic_id TEXT NOT NULL,
            title TEXT NOT NULL,
            material_set_version TEXT NOT NULL,
            document_version INTEGER NOT NULL,
            status TEXT NOT NULL DEFAULT 'draft',
            sections_json TEXT NOT NULL DEFAULT '[]',
            gap_items_json TEXT NOT NULL DEFAULT '[]',
            verification_summary_json TEXT,
            created_at TEXT NOT NULL,
            published_at TEXT,
            FOREIGN KEY(topic_id) REFERENCES topics(id)
          );
          CREATE INDEX topic_document_versions_topic_idx ON topic_document_versions(topic_id, document_version DESC);
          INSERT INTO schema_migrations(version, applied_at) VALUES (5, datetime('now'));
        `);
      });
      version = 5;
    }
    if (version < 6) {
      this.transaction(() => {
        this.db().exec(`
          ALTER TABLE model_calls ADD COLUMN workflow_step_id TEXT;
          ALTER TABLE model_calls ADD COLUMN purpose TEXT NOT NULL DEFAULT 'extraction';
          ALTER TABLE model_calls ADD COLUMN prompt_version TEXT NOT NULL DEFAULT 'v1';
          ALTER TABLE model_calls ADD COLUMN input_tokens INTEGER NOT NULL DEFAULT 0;
          ALTER TABLE model_calls ADD COLUMN output_tokens INTEGER NOT NULL DEFAULT 0;
          ALTER TABLE model_calls ADD COLUMN cache_hit_tokens INTEGER NOT NULL DEFAULT 0;
          ALTER TABLE model_calls ADD COLUMN estimated_cost_usd REAL NOT NULL DEFAULT 0;
          ALTER TABLE model_calls ADD COLUMN latency_ms INTEGER NOT NULL DEFAULT 0;
          ALTER TABLE model_calls ADD COLUMN retry_count INTEGER NOT NULL DEFAULT 0;
          ALTER TABLE model_calls ADD COLUMN error_message TEXT;
          CREATE TABLE IF NOT EXISTS ai_budget_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
          INSERT OR IGNORE INTO ai_budget_settings (key, value) VALUES ('monthly_limit_usd', '0');
          INSERT OR IGNORE INTO ai_budget_settings (key, value) VALUES ('warning_threshold_usd', '0');
          INSERT OR IGNORE INTO ai_budget_settings (key, value) VALUES ('enabled', 'false');
          INSERT INTO schema_migrations(version, applied_at) VALUES (6, datetime('now'));
        `);
      });
      version = 6;
    }
    if (version < 7) {
      this.transaction(() => {
        this.db().exec(`
          CREATE TABLE IF NOT EXISTS verification_claims (
            id TEXT PRIMARY KEY,
            document_version_id TEXT NOT NULL,
            section_id TEXT NOT NULL,
            statement TEXT NOT NULL,
            fragment_ids TEXT NOT NULL DEFAULT '[]',
            status TEXT NOT NULL,
            sources TEXT NOT NULL DEFAULT '[]',
            confidence REAL NOT NULL DEFAULT 0,
            summary TEXT NOT NULL DEFAULT '',
            cost_usd REAL NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL,
            verified_at TEXT,
            FOREIGN KEY(document_version_id) REFERENCES topic_document_versions(id)
          );
          CREATE TABLE IF NOT EXISTS verification_policy (key TEXT PRIMARY KEY, value TEXT NOT NULL);
          INSERT OR IGNORE INTO verification_policy (key, value) VALUES ('policy', 'offline');
          INSERT OR IGNORE INTO verification_policy (key, value) VALUES ('max_queries', '5');
          INSERT OR IGNORE INTO verification_policy (key, value) VALUES ('max_pages', '3');
          INSERT OR IGNORE INTO verification_policy (key, value) VALUES ('timeout_ms', '30000');
          INSERT OR IGNORE INTO verification_policy (key, value) VALUES ('max_response_bytes', '1048576');
          INSERT INTO schema_migrations(version, applied_at) VALUES (7, datetime('now'));
        `);
      });
      version = 7;
    }
    if (version < 8) {
      this.transaction(() => {
        this.db().exec(`
          CREATE TABLE IF NOT EXISTS update_previews (
            id TEXT PRIMARY KEY,
            topic_id TEXT NOT NULL,
            previous_document_version_id TEXT NOT NULL,
            next_document_version INTEGER NOT NULL,
            affected_section_ids_json TEXT NOT NULL,
            proposed_additions_json TEXT NOT NULL,
            proposed_modifications_json TEXT NOT NULL,
            kept_sections_json TEXT NOT NULL,
            conflicts_json TEXT NOT NULL,
            status TEXT NOT NULL,
            created_at TEXT NOT NULL
          );
          INSERT INTO schema_migrations(version, applied_at) VALUES (8, datetime('now'));
        `);
      });
      version = 8;
    }
    if (version < 9) {
      this.transaction(() => {
        this.db().exec("CREATE TABLE IF NOT EXISTS backup_records (id TEXT PRIMARY KEY, path TEXT NOT NULL, size_bytes INTEGER NOT NULL, manifest_version INTEGER NOT NULL, created_at TEXT NOT NULL, status TEXT NOT NULL, error_message TEXT)");
        this.db().exec("INSERT INTO schema_migrations(version, applied_at) VALUES (9, datetime('now'))");
      });
      version = 9;
    }

    if (version < 10) {
      this.transaction(() => {
        this.db().exec("CREATE TABLE IF NOT EXISTS material_revisions (id TEXT PRIMARY KEY, capture_id TEXT NOT NULL, content TEXT NOT NULL, ordinal INTEGER NOT NULL, created_at TEXT NOT NULL, FOREIGN KEY(capture_id) REFERENCES captures(id))");
        this.db().exec("CREATE INDEX IF NOT EXISTS material_revisions_capture_idx ON material_revisions(capture_id, ordinal)");
        this.db().exec("INSERT INTO schema_migrations(version, applied_at) VALUES (10, datetime('now'))");
      });
      version = 10;
    }
    if (version < 11) {
      this.transaction(() => {
        this.db().exec("CREATE TABLE IF NOT EXISTS model_calls_v2 (id TEXT PRIMARY KEY, workflow_run_id TEXT, workflow_step_id TEXT, provider TEXT NOT NULL, model TEXT NOT NULL, purpose TEXT NOT NULL, prompt_version TEXT NOT NULL, status TEXT NOT NULL, input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0, cache_hit_tokens INTEGER NOT NULL DEFAULT 0, estimated_cost_usd REAL NOT NULL DEFAULT 0, latency_ms INTEGER NOT NULL DEFAULT 0, retry_count INTEGER NOT NULL DEFAULT 0, error_message TEXT, created_at TEXT NOT NULL, record_json TEXT NOT NULL)");
        this.db().exec("INSERT INTO model_calls_v2 SELECT * FROM model_calls");
        this.db().exec("DROP TABLE model_calls");
        this.db().exec("ALTER TABLE model_calls_v2 RENAME TO model_calls");
        this.db().exec("CREATE INDEX IF NOT EXISTS model_calls_workflow_idx ON model_calls(workflow_run_id, created_at)");
        this.db().exec("INSERT INTO schema_migrations(version, applied_at) VALUES (11, datetime('now'))");
      });
      version = 11;
    }
    if (version < 12) {
      this.transaction(() => {
        this.db().exec("ALTER TABLE topic_document_versions ADD COLUMN material_ids_json TEXT NOT NULL DEFAULT '[]'");
        this.db().exec("INSERT INTO schema_migrations(version, applied_at) VALUES (12, datetime('now'))");
      });
      version = 12;
    }
    if (version < 13) {
      this.transaction(() => {
        this.db().exec("CREATE TABLE IF NOT EXISTS provider_profiles (id TEXT PRIMARY KEY, provider_id TEXT NOT NULL, enabled INTEGER NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, record_json TEXT NOT NULL)");
        this.db().exec("CREATE INDEX IF NOT EXISTS provider_profiles_provider_idx ON provider_profiles(provider_id, updated_at)");
        this.db().exec("INSERT INTO schema_migrations(version, applied_at) VALUES (13, datetime('now'))");
      });
      version = 13;
    }
    if (version < 14) {
      this.transaction(() => {
        this.db().exec(`
          CREATE TABLE IF NOT EXISTS research_sessions (
            id TEXT PRIMARY KEY,
            status TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            record_json TEXT NOT NULL
          );
          CREATE INDEX IF NOT EXISTS research_sessions_updated_idx ON research_sessions(updated_at DESC);
          CREATE TABLE IF NOT EXISTS research_messages (
            id TEXT PRIMARY KEY,
            session_id TEXT NOT NULL,
            role TEXT NOT NULL,
            status TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            record_json TEXT NOT NULL,
            FOREIGN KEY(session_id) REFERENCES research_sessions(id)
          );
          CREATE INDEX IF NOT EXISTS research_messages_session_idx ON research_messages(session_id, created_at);
          CREATE TABLE IF NOT EXISTS research_tasks (
            id TEXT PRIMARY KEY,
            session_id TEXT NOT NULL,
            input_message_id TEXT NOT NULL,
            output_message_id TEXT NOT NULL,
            idempotency_key TEXT NOT NULL,
            status TEXT NOT NULL,
            retryable INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            record_json TEXT NOT NULL,
            FOREIGN KEY(session_id) REFERENCES research_sessions(id),
            FOREIGN KEY(input_message_id) REFERENCES research_messages(id),
            FOREIGN KEY(output_message_id) REFERENCES research_messages(id),
            UNIQUE(session_id, idempotency_key)
          );
          CREATE INDEX IF NOT EXISTS research_tasks_status_idx ON research_tasks(status, created_at);
          CREATE TABLE IF NOT EXISTS research_task_events (
            sequence INTEGER PRIMARY KEY AUTOINCREMENT,
            task_id TEXT NOT NULL,
            event_type TEXT NOT NULL,
            created_at TEXT NOT NULL,
            data_json TEXT NOT NULL,
            FOREIGN KEY(task_id) REFERENCES research_tasks(id)
          );
          CREATE INDEX IF NOT EXISTS research_task_events_task_idx ON research_task_events(task_id, sequence);
          INSERT INTO schema_migrations(version, applied_at) VALUES (14, datetime('now'));
        `);
      });
      version = 14;
    }
    if (version < 15) {
      this.transaction(() => {
        this.db().exec(`
          ALTER TABLE research_sessions ADD COLUMN creation_idempotency_key TEXT;
          CREATE UNIQUE INDEX research_sessions_creation_idempotency_idx
            ON research_sessions(creation_idempotency_key)
            WHERE creation_idempotency_key IS NOT NULL;
          INSERT INTO schema_migrations(version, applied_at) VALUES (15, datetime('now'));
        `);
      });
      version = 15;
    }
    if (version < 16) {
      this.transaction(() => {
        this.db().exec(`
          CREATE TABLE research_attachments (
            id TEXT PRIMARY KEY,
            session_id TEXT NOT NULL,
            status TEXT NOT NULL,
            object_key TEXT NOT NULL UNIQUE,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            record_json TEXT NOT NULL,
            FOREIGN KEY(session_id) REFERENCES research_sessions(id)
          );
          CREATE INDEX research_attachments_session_idx ON research_attachments(session_id, created_at);
          CREATE TABLE research_import_tasks (
            id TEXT PRIMARY KEY,
            session_id TEXT NOT NULL,
            attachment_id TEXT NOT NULL UNIQUE,
            idempotency_key TEXT NOT NULL,
            status TEXT NOT NULL,
            retryable INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            record_json TEXT NOT NULL,
            FOREIGN KEY(session_id) REFERENCES research_sessions(id),
            FOREIGN KEY(attachment_id) REFERENCES research_attachments(id),
            UNIQUE(session_id, idempotency_key)
          );
          CREATE INDEX research_import_tasks_status_idx ON research_import_tasks(status, created_at);
          CREATE TABLE research_content_snapshots (
            id TEXT PRIMARY KEY,
            session_id TEXT NOT NULL,
            attachment_id TEXT NOT NULL UNIQUE,
            created_at TEXT NOT NULL,
            record_json TEXT NOT NULL,
            FOREIGN KEY(session_id) REFERENCES research_sessions(id),
            FOREIGN KEY(attachment_id) REFERENCES research_attachments(id)
          );
          CREATE TABLE research_import_task_events (
            sequence INTEGER PRIMARY KEY AUTOINCREMENT,
            task_id TEXT NOT NULL,
            event_type TEXT NOT NULL,
            created_at TEXT NOT NULL,
            data_json TEXT NOT NULL,
            FOREIGN KEY(task_id) REFERENCES research_import_tasks(id)
          );
          CREATE INDEX research_import_task_events_task_idx ON research_import_task_events(task_id, sequence);
          INSERT INTO schema_migrations(version, applied_at) VALUES (16, datetime('now'));
        `);
      });
      version = 16;
    }
    if (version < 17) {
      this.transaction(() => {
        this.db().exec(`
          CREATE TABLE research_selections (
            id TEXT PRIMARY KEY,
            session_id TEXT NOT NULL,
            idempotency_key TEXT,
            status TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            record_json TEXT NOT NULL,
            FOREIGN KEY(session_id) REFERENCES research_sessions(id)
          );
          CREATE INDEX research_selections_session_idx ON research_selections(session_id, created_at);
          CREATE UNIQUE INDEX research_selections_session_idempotency_idx
            ON research_selections(session_id, idempotency_key)
            WHERE idempotency_key IS NOT NULL;
          INSERT INTO schema_migrations(version, applied_at) VALUES (17, datetime('now'));
        `);
      });
      version = 17;
    }
    if (version < 18) {
      this.transaction(() => {
        this.db().exec(`
          CREATE TABLE research_branches (
            id TEXT PRIMARY KEY,
            session_id TEXT NOT NULL,
            selection_id TEXT NOT NULL,
            status TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            creation_idempotency_key TEXT,
            record_json TEXT NOT NULL,
            FOREIGN KEY(session_id) REFERENCES research_sessions(id),
            FOREIGN KEY(selection_id) REFERENCES research_selections(id)
          );
          CREATE UNIQUE INDEX research_branches_creation_idempotency_idx
            ON research_branches(session_id, creation_idempotency_key)
            WHERE creation_idempotency_key IS NOT NULL;
          CREATE INDEX research_branches_session_idx ON research_branches(session_id, created_at);
          ALTER TABLE research_messages ADD COLUMN branch_id TEXT;
          CREATE INDEX research_messages_branch_idx ON research_messages(session_id, branch_id);
          ALTER TABLE research_sessions ADD COLUMN origin_selection_id TEXT;
          ALTER TABLE research_sessions ADD COLUMN origin_session_id TEXT;
          INSERT INTO schema_migrations(version, applied_at) VALUES (18, datetime('now'));
        `);
      });
      version = 18;
    }
    if (version < 19) {
      this.transaction(() => {
        this.db().exec(`
          CREATE TABLE research_later_items (
            id TEXT PRIMARY KEY,
            session_id TEXT NOT NULL,
            selection_id TEXT NOT NULL,
            status TEXT NOT NULL,
            priority INTEGER NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            creation_idempotency_key TEXT,
            record_json TEXT NOT NULL,
            FOREIGN KEY(session_id) REFERENCES research_sessions(id),
            FOREIGN KEY(selection_id) REFERENCES research_selections(id)
          );
          CREATE UNIQUE INDEX research_later_items_creation_idempotency_idx
            ON research_later_items(creation_idempotency_key)
            WHERE creation_idempotency_key IS NOT NULL;
          CREATE INDEX research_later_items_selection_idx ON research_later_items(selection_id);
          CREATE INDEX research_later_items_status_idx ON research_later_items(status, created_at);
          INSERT INTO schema_migrations(version, applied_at) VALUES (19, datetime('now'));
        `);
      });
      version = 19;
    }
    if (version < 21) {
      this.transaction(() => {
        this.db().exec(`
          CREATE TABLE research_grounding_runs (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, session_id TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL, record_json TEXT NOT NULL, FOREIGN KEY(task_id) REFERENCES research_tasks(id), FOREIGN KEY(session_id) REFERENCES research_sessions(id));
          CREATE INDEX research_grounding_runs_task_idx ON research_grounding_runs(task_id, created_at);
          CREATE TABLE research_grounding_sources (id TEXT PRIMARY KEY, run_id TEXT NOT NULL, ordinal INTEGER NOT NULL, created_at TEXT NOT NULL, record_json TEXT NOT NULL, FOREIGN KEY(run_id) REFERENCES research_grounding_runs(id));
          CREATE INDEX research_grounding_sources_run_idx ON research_grounding_sources(run_id, ordinal);
          CREATE TABLE research_citations (id TEXT PRIMARY KEY, message_id TEXT NOT NULL, run_id TEXT NOT NULL, source_id TEXT NOT NULL, block_ordinal INTEGER NOT NULL, marker_offset INTEGER NOT NULL, created_at TEXT NOT NULL, record_json TEXT NOT NULL, FOREIGN KEY(message_id) REFERENCES research_messages(id), FOREIGN KEY(run_id) REFERENCES research_grounding_runs(id), FOREIGN KEY(source_id) REFERENCES research_grounding_sources(id));
          CREATE INDEX research_citations_message_idx ON research_citations(message_id, block_ordinal, marker_offset);
          INSERT INTO schema_migrations(version, applied_at) VALUES (21, datetime('now'));
        `);
      });
      version = 21;
    }
    if (version < 22) {
      this.transaction(() => {
        this.db().exec(`
          CREATE TABLE provider_credentials (
            id TEXT PRIMARY KEY,
            api_key TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            FOREIGN KEY(id) REFERENCES provider_profiles(id) ON DELETE CASCADE
          );
          CREATE INDEX provider_credentials_updated_idx ON provider_credentials(updated_at);
          INSERT INTO schema_migrations(version, applied_at) VALUES (22, datetime('now'));
        `);
      });
      version = 22;
    }
    if (version < 23) {
      this.transaction(() => {
        this.db().exec(`
          CREATE TABLE model_purpose_routes (
            purpose TEXT PRIMARY KEY,
            profile_id TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            FOREIGN KEY(profile_id) REFERENCES provider_profiles(id) ON DELETE CASCADE
          );
          CREATE INDEX model_purpose_routes_profile_idx ON model_purpose_routes(profile_id);
          INSERT INTO schema_migrations(version, applied_at) VALUES (23, datetime('now'));
        `);
      });
      version = 23;
    }
    if (version < 24) {
      this.transaction(() => {
        this.db().exec(`
          CREATE TABLE research_nodes (
            id TEXT PRIMARY KEY,
            session_id TEXT NOT NULL,
            parent_node_id TEXT REFERENCES research_nodes(id),
            origin_selection_id TEXT REFERENCES research_selections(id),
            status TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            creation_idempotency_key TEXT,
            record_json TEXT NOT NULL
          );
          CREATE INDEX research_nodes_session_idx ON research_nodes(session_id, updated_at DESC);
          CREATE INDEX research_nodes_parent_idx ON research_nodes(parent_node_id, created_at);
          CREATE UNIQUE INDEX research_nodes_creation_idempotency_idx
            ON research_nodes(session_id, creation_idempotency_key)
            WHERE creation_idempotency_key IS NOT NULL;

          ALTER TABLE research_messages ADD COLUMN node_id TEXT;
          ALTER TABLE research_tasks ADD COLUMN node_id TEXT;
          ALTER TABLE research_selections ADD COLUMN node_id TEXT;
          ALTER TABLE research_later_items ADD COLUMN node_id TEXT;
        `);

        const insertNode = this.db().prepare(
          `INSERT OR IGNORE INTO research_nodes (id, session_id, parent_node_id, origin_selection_id, status, created_at, updated_at, creation_idempotency_key, record_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        );

        const sessions = this.db().prepare("SELECT id, status, created_at, updated_at, creation_idempotency_key, record_json FROM research_sessions").all() as Array<{ id: string; status: string; created_at: string; updated_at: string; creation_idempotency_key: string | null; record_json: string }>;
        for (const row of sessions) {
          const nodeRecord: ResearchNodeRecord = {
            id: row.id,
            sessionId: row.id,
            status: row.status as "active",
            createdAt: row.created_at,
            updatedAt: row.updated_at,
          };
          insertNode.run(row.id, row.id, null, null, row.status, row.created_at, row.updated_at, row.creation_idempotency_key, JSON.stringify(nodeRecord));
        }

        const branches = this.db().prepare("SELECT id, session_id, selection_id, status, created_at, updated_at, creation_idempotency_key FROM research_branches").all() as Array<{ id: string; session_id: string; selection_id: string; status: string; created_at: string; updated_at: string; creation_idempotency_key: string | null }>;
        for (const row of branches) {
          const nodeRecord: ResearchNodeRecord = {
            id: row.id,
            sessionId: row.session_id,
            parentNodeId: row.session_id,
            originSelectionId: row.selection_id,
            status: row.status as "active",
            createdAt: row.created_at,
            updatedAt: row.updated_at,
          };
          insertNode.run(row.id, row.session_id, row.session_id, row.selection_id, row.status, row.created_at, row.updated_at, row.creation_idempotency_key, JSON.stringify(nodeRecord));
        }

        this.db().exec(`
          UPDATE research_messages SET node_id = COALESCE(branch_id, session_id);

          UPDATE research_tasks SET node_id = (
            SELECT node_id FROM research_messages WHERE research_messages.id = research_tasks.input_message_id
          );

          UPDATE research_selections SET node_id = session_id;

          UPDATE research_later_items SET node_id = session_id;
        `);

        const updateMessageJson = this.db().prepare("UPDATE research_messages SET record_json = ? WHERE id = ?");
        const messages = this.db().prepare("SELECT id, node_id, record_json FROM research_messages").all() as Array<{ id: string; node_id: string | null; record_json: string }>;
        for (const row of messages) {
          const record = JSON.parse(row.record_json) as ResearchMessageRecord;
          record.nodeId = row.node_id ?? undefined;
          updateMessageJson.run(JSON.stringify(record), row.id);
        }

        const updateTaskJson = this.db().prepare("UPDATE research_tasks SET record_json = ? WHERE id = ?");
        const tasks = this.db().prepare("SELECT id, node_id, record_json FROM research_tasks").all() as Array<{ id: string; node_id: string | null; record_json: string }>;
        for (const row of tasks) {
          const record = JSON.parse(row.record_json) as ResearchTaskRecord;
          record.nodeId = row.node_id ?? undefined;
          updateTaskJson.run(JSON.stringify(record), row.id);
        }

        const updateSelectionJson = this.db().prepare("UPDATE research_selections SET record_json = ? WHERE id = ?");
        const selections = this.db().prepare("SELECT id, node_id, record_json FROM research_selections").all() as Array<{ id: string; node_id: string | null; record_json: string }>;
        for (const row of selections) {
          const record = JSON.parse(row.record_json) as ResearchSelectionRecord;
          record.nodeId = row.node_id ?? undefined;
          updateSelectionJson.run(JSON.stringify(record), row.id);
        }

        const updateLaterItemJson = this.db().prepare("UPDATE research_later_items SET record_json = ? WHERE id = ?");
        const laterItems = this.db().prepare("SELECT id, node_id, record_json FROM research_later_items").all() as Array<{ id: string; node_id: string | null; record_json: string }>;
        for (const row of laterItems) {
          const record = JSON.parse(row.record_json) as ResearchLaterItemRecord;
          record.nodeId = row.node_id ?? undefined;
          updateLaterItemJson.run(JSON.stringify(record), row.id);
        }

        this.db().exec("INSERT INTO schema_migrations(version, applied_at) VALUES (24, datetime('now'));");
      });
      version = 24;
    }

    if (version < 25) {
      this.transaction(() => {
        // 修订二（用户标记与笔记）：稍后再学表复用于标记，新增用户笔记列；
        // 旧数据 note 为 NULL（纯标记语义），记录主体仍以 record_json 为准。
        this.db().exec(`
          ALTER TABLE research_later_items ADD COLUMN note TEXT;
          INSERT INTO schema_migrations(version, applied_at) VALUES (25, datetime('now'));
        `);
      });
      version = 25;
    }

    if (version < 26) {
      this.transaction(() => {
        this.db().exec(`
          ALTER TABLE research_nodes ADD COLUMN display_name TEXT;
          INSERT INTO schema_migrations(version, applied_at) VALUES (26, datetime('now'));
        `);
      });
      version = 26;
    }

    if (version < 27) {
      this.transaction(() => {
        this.db().exec(`
          CREATE TABLE research_term_previews (
            id TEXT PRIMARY KEY,
            session_id TEXT NOT NULL,
            node_id TEXT NOT NULL,
            message_id TEXT NOT NULL,
            selection_id TEXT NOT NULL UNIQUE,
            marker_key TEXT NOT NULL,
            idempotency_key TEXT NOT NULL,
            status TEXT NOT NULL,
            content TEXT NOT NULL,
            retryable INTEGER NOT NULL DEFAULT 0,
            provider TEXT,
            model TEXT,
            prompt_version TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            started_at TEXT,
            completed_at TEXT,
            record_json TEXT NOT NULL,
            FOREIGN KEY(session_id) REFERENCES research_sessions(id),
            FOREIGN KEY(node_id) REFERENCES research_nodes(id),
            FOREIGN KEY(message_id) REFERENCES research_messages(id),
            FOREIGN KEY(selection_id) REFERENCES research_selections(id),
            UNIQUE(node_id, marker_key),
            UNIQUE(session_id, idempotency_key)
          );
          CREATE INDEX research_term_previews_status_idx ON research_term_previews(status, created_at);
          CREATE TABLE research_term_preview_events (
            sequence INTEGER PRIMARY KEY AUTOINCREMENT,
            preview_id TEXT NOT NULL,
            event_type TEXT NOT NULL,
            created_at TEXT NOT NULL,
            data_json TEXT NOT NULL,
            FOREIGN KEY(preview_id) REFERENCES research_term_previews(id) ON DELETE CASCADE
          );
          CREATE INDEX research_term_preview_events_preview_idx ON research_term_preview_events(preview_id, sequence);
          INSERT INTO schema_migrations(version, applied_at) VALUES (27, datetime('now'));
        `);
      });
      version = 27;
    }

    if (version < 28) {
      this.transaction(() => {
        this.db().exec(`
          CREATE TABLE research_edges (
            id TEXT PRIMARY KEY,
            kind TEXT NOT NULL,
            from_node_id TEXT NOT NULL,
            to_node_id TEXT NOT NULL,
            created_at TEXT NOT NULL,
            status TEXT NOT NULL,
            record_json TEXT NOT NULL,
            FOREIGN KEY(from_node_id) REFERENCES research_nodes(id),
            FOREIGN KEY(to_node_id) REFERENCES research_nodes(id),
            UNIQUE(kind, from_node_id, to_node_id)
          );
          CREATE INDEX research_edges_from_node_idx ON research_edges(from_node_id, status);
          CREATE INDEX research_edges_to_node_idx ON research_edges(to_node_id, status);
          CREATE INDEX research_edges_kind_idx ON research_edges(kind, status);
        `);

        // 从既有 research_nodes 的 parentNodeId 确定性派生父子边并插入
        const nodes = this.db().prepare("SELECT id, parent_node_id, created_at FROM research_nodes WHERE parent_node_id IS NOT NULL").all() as Array<{ id: string; parent_node_id: string; created_at: string }>;
        const insertEdge = this.db().prepare("INSERT OR IGNORE INTO research_edges (id, kind, from_node_id, to_node_id, created_at, status, record_json) VALUES (?, 'parent-child', ?, ?, ?, 'active', ?)");
        for (const row of nodes) {
          const edgeId = researchEdgeId("parent-child", row.parent_node_id, row.id);
          const record: ResearchEdgeRecord = { id: edgeId, kind: "parent-child", fromNodeId: row.parent_node_id, toNodeId: row.id, createdAt: row.created_at, status: "active" };
          insertEdge.run(edgeId, row.parent_node_id, row.id, row.created_at, JSON.stringify(record));
        }

        this.db().exec("INSERT INTO schema_migrations(version, applied_at) VALUES (28, datetime('now'));");
      });
      version = 28;
    }

    if (version < 29) {
      this.transaction(() => {
        this.db().exec(`
          CREATE TABLE research_slices (
            id TEXT PRIMARY KEY,
            node_id TEXT NOT NULL,
            message_id TEXT NOT NULL,
            ordinal INTEGER NOT NULL,
            is_provisional INTEGER NOT NULL,
            created_at TEXT NOT NULL,
            record_json TEXT NOT NULL,
            FOREIGN KEY(node_id) REFERENCES research_nodes(id),
            FOREIGN KEY(message_id) REFERENCES research_messages(id),
            UNIQUE(node_id, ordinal)
          );
          CREATE INDEX research_slices_node_idx ON research_slices(node_id);
          CREATE INDEX research_slices_message_idx ON research_slices(message_id);
          INSERT INTO schema_migrations(version, applied_at) VALUES (29, datetime('now'));
        `);
      });
      version = 29;
    }

    if (version < 30) {
      this.transaction(() => {
        this.db().exec(`
          CREATE TABLE research_fusion_proposals (
            id TEXT PRIMARY KEY,
            lo_node_id TEXT NOT NULL,
            hi_node_id TEXT NOT NULL,
            relation_type TEXT NOT NULL,
            reason TEXT NOT NULL,
            status TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            record_json TEXT NOT NULL,
            FOREIGN KEY(lo_node_id) REFERENCES research_nodes(id) ON DELETE CASCADE,
            FOREIGN KEY(hi_node_id) REFERENCES research_nodes(id) ON DELETE CASCADE,
            UNIQUE(lo_node_id, hi_node_id),
            CHECK(lo_node_id < hi_node_id),
            CHECK(relation_type IN ('identity', 'shared-concept', 'analogy', 'contrast', 'unrelated')),
            CHECK(status = 'pending')
          );
          CREATE INDEX research_fusion_proposals_status_idx
            ON research_fusion_proposals(status, created_at);
          INSERT INTO schema_migrations(version, applied_at) VALUES (30, datetime('now'));
        `);
      });
      version = 30;
    }

    if (version < 31) {
      this.transaction(() => {
        this.db().exec(`
          CREATE TABLE research_body_versions (
            id TEXT PRIMARY KEY,
            message_id TEXT NOT NULL,
            node_id TEXT NOT NULL,
            version INTEGER NOT NULL,
            content_hash TEXT NOT NULL,
            origin TEXT NOT NULL,
            created_at TEXT NOT NULL,
            record_json TEXT NOT NULL,
            UNIQUE(message_id, version)
          );
          CREATE INDEX research_body_versions_message_idx ON research_body_versions(message_id);
          CREATE INDEX research_body_versions_node_idx ON research_body_versions(node_id);
          CREATE TABLE research_semantic_fragments (
            id TEXT PRIMARY KEY,
            body_version_id TEXT NOT NULL,
            message_id TEXT NOT NULL,
            node_id TEXT NOT NULL,
            ordinal INTEGER NOT NULL,
            start_offset INTEGER NOT NULL,
            end_offset INTEGER NOT NULL,
            is_provisional INTEGER NOT NULL,
            created_at TEXT NOT NULL,
            record_json TEXT NOT NULL,
            UNIQUE(body_version_id, ordinal)
          );
          CREATE INDEX research_semantic_fragments_version_idx ON research_semantic_fragments(body_version_id);
          CREATE INDEX research_semantic_fragments_message_idx ON research_semantic_fragments(message_id);
          CREATE INDEX research_semantic_fragments_node_idx ON research_semantic_fragments(node_id);
          INSERT INTO schema_migrations(version, applied_at) VALUES (31, datetime('now'));
        `);
      });
      version = 31;
    }

    if (version < 32) {
      // #43：事务性剥离 research_slices.record_json 中旧 content 字段（正文副本）。
      // 幂等（无 content 的行跳过）；完成后用 json_extract 验证零残留，否则抛错回滚
      // 保持原始数据；不调用模型。切片此后只保存定位与派生元数据。
      this.transaction(() => {
        const rows = this.db().prepare("SELECT id, record_json FROM research_slices").all() as Array<{ id: string; record_json: string }>;
        const update = this.db().prepare("UPDATE research_slices SET record_json = ? WHERE id = ?");
        let stripped = 0;
        for (const row of rows) {
          let record: Record<string, unknown>;
          try {
            record = JSON.parse(row.record_json) as Record<string, unknown>;
          } catch {
            throw new Error(`Cannot migrate research slice ${row.id}: record_json is not valid JSON`);
          }
          if (typeof record.content !== "string") continue;
          delete record.content;
          update.run(JSON.stringify(record), row.id);
          stripped += 1;
        }
        const remaining = this.db().prepare(
          "SELECT COUNT(*) AS n FROM research_slices WHERE json_extract(record_json, '$.content') IS NOT NULL",
        ).get() as { n: number };
        if (remaining.n !== 0) {
          throw new Error(`research_slices content strip verification failed: ${remaining.n} rows remain`);
        }
        this.db().exec("INSERT INTO schema_migrations(version, applied_at) VALUES (32, datetime('now'))");
      });
      version = 32;
    }

    if (version < 33) {
      // 会话管理系统：项目分组（projects 表）+ research_sessions.project_id 列。
      // 项目是会话的第一层分组容器，不嵌套；project_id 可空（未分类）。
      // 独立列 + 外键（分组查询/过滤），存量行 ALTER 后为 NULL（未分类），
      // 开发数据期无需存量迁移（ADR-0007）。
      this.transaction(() => {
        this.db().exec(`
          CREATE TABLE projects (
            id TEXT PRIMARY KEY,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            creation_idempotency_key TEXT,
            record_json TEXT NOT NULL
          );
          CREATE UNIQUE INDEX projects_creation_idempotency_idx
            ON projects(creation_idempotency_key)
            WHERE creation_idempotency_key IS NOT NULL;
          CREATE INDEX projects_updated_idx ON projects(updated_at DESC);

          ALTER TABLE research_sessions ADD COLUMN project_id TEXT REFERENCES projects(id);
          CREATE INDEX research_sessions_project_idx ON research_sessions(project_id, updated_at DESC);

          INSERT INTO schema_migrations(version, applied_at) VALUES (33, datetime('now'));
        `);
      });
      version = 33;
    }

    if (version < 34) {
      // 会话收藏：独立布尔列用于稳定持久化；record_json 同步回填正式默认值 false。
      this.transaction(() => {
        this.db().exec(`
          ALTER TABLE research_sessions ADD COLUMN is_favorite INTEGER NOT NULL DEFAULT 0 CHECK (is_favorite IN (0, 1));
          UPDATE research_sessions SET record_json = json_set(record_json, '$.isFavorite', json('false'));
          INSERT INTO schema_migrations(version, applied_at) VALUES (34, datetime('now'));
        `);
      });
      version = 34;
    }

    if (version < 35) {
      // 节点系统目标模型：永久事实、临时提示、B 面候选及固定成果分表保存。
      // 开发数据期按 ADR-0007 直接 expand，不为旧自动融合数据推断新状态。
      this.transaction(() => {
        this.db().exec(`
          CREATE TABLE research_association_hints (
            id TEXT PRIMARY KEY,
            anchor_node_id TEXT NOT NULL,
            related_node_id TEXT NOT NULL,
            evidence_key TEXT NOT NULL,
            status TEXT NOT NULL CHECK(status IN ('active', 'ignored', 'expired')),
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            record_json TEXT NOT NULL,
            UNIQUE(anchor_node_id, related_node_id, evidence_key)
          );
          CREATE INDEX research_association_hints_status_idx
            ON research_association_hints(status, updated_at, id);

          CREATE TABLE research_temporary_fusion_nodes (
            id TEXT PRIMARY KEY,
            creation_key TEXT NOT NULL UNIQUE,
            active_draft_version_id TEXT NOT NULL,
            status TEXT NOT NULL CHECK(status = 'active'),
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            record_json TEXT NOT NULL
          );
          CREATE INDEX research_temporary_fusion_nodes_created_idx
            ON research_temporary_fusion_nodes(created_at, id);

          CREATE TABLE research_fusion_draft_versions (
            id TEXT PRIMARY KEY,
            temporary_fusion_node_id TEXT NOT NULL REFERENCES research_temporary_fusion_nodes(id) ON DELETE CASCADE,
            version INTEGER NOT NULL CHECK(version > 0),
            evidence_status TEXT NOT NULL CHECK(evidence_status IN ('pending', 'verified', 'invalid')),
            created_at TEXT NOT NULL,
            record_json TEXT NOT NULL,
            UNIQUE(temporary_fusion_node_id, version)
          );
          CREATE INDEX research_fusion_draft_versions_node_idx
            ON research_fusion_draft_versions(temporary_fusion_node_id, version);

          CREATE TABLE research_candidate_source_connections (
            id TEXT PRIMARY KEY,
            temporary_fusion_node_id TEXT NOT NULL REFERENCES research_temporary_fusion_nodes(id) ON DELETE CASCADE,
            source_node_id TEXT NOT NULL,
            body_version_id TEXT NOT NULL,
            source_health TEXT NOT NULL CHECK(source_health IN ('available', 'temporarily-unavailable', 'deleted')),
            created_at TEXT NOT NULL,
            record_json TEXT NOT NULL,
            UNIQUE(temporary_fusion_node_id, source_node_id, body_version_id)
          );
          CREATE INDEX research_candidate_source_connections_node_idx
            ON research_candidate_source_connections(temporary_fusion_node_id, source_node_id);

          CREATE TABLE research_confirmed_fusion_snapshots (
            fusion_node_id TEXT PRIMARY KEY REFERENCES research_nodes(id) ON DELETE CASCADE,
            confirmed_draft_version_id TEXT NOT NULL,
            confirmed_at TEXT NOT NULL,
            record_json TEXT NOT NULL
          );

          INSERT INTO schema_migrations(version, applied_at) VALUES (35, datetime('now'));
        `);
      });
      version = 35;
    }

    if (version < 36) {
      // T03 导入章节解析任务：每个长文快照至多一条任务（snapshot_id 唯一即幂等），
      // 锚点落在既有内容块上，不另立第二套锚点事实。
      // IF NOT EXISTS：迁移重放测试按旧版本回滚 schema_migrations 后重放迁移序列，
      // 表可能已由初始 init 建好，重放必须幂等。
      this.transaction(() => {
        this.db().exec(`
          CREATE TABLE IF NOT EXISTS research_chapter_tasks (
            id TEXT PRIMARY KEY,
            session_id TEXT NOT NULL,
            snapshot_id TEXT NOT NULL UNIQUE,
            status TEXT NOT NULL,
            retryable INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            record_json TEXT NOT NULL
          );
          CREATE INDEX IF NOT EXISTS research_chapter_tasks_status_idx ON research_chapter_tasks(status, created_at);
          INSERT INTO schema_migrations(version, applied_at) VALUES (36, datetime('now'));
        `);
      });
      version = 36;
    }
    if (version < 37) {
      // 旧浏览器采集后端整体退役：删除采集/整理/专题文档/核验/备份等全部遗留表。
      // 这些表的功能（captures、近期整理工作流、专题文档、AI 预算、核验、导出备份、材料修订）
      // 已随旧后端一并移除，库中数据按 ADR-0007 开发数据基线可直接清空，不做保留或兜底。
      // DROP IF EXISTS：迁移重放测试回滚 schema_migrations 后重放本块时保持幂等。
      // 现役表（settings、paired_clients、provider_*、model_purpose_routes、model_calls、
      // projects 及全部 research_*）不受影响。
      this.transaction(() => {
        this.db().exec(`
          DROP TABLE IF EXISTS update_previews;
          DROP TABLE IF EXISTS verification_claims;
          DROP TABLE IF EXISTS verification_policy;
          DROP TABLE IF EXISTS ai_budget_settings;
          DROP TABLE IF EXISTS topic_document_versions;
          DROP TABLE IF EXISTS recent_cluster_snapshots;
          DROP TABLE IF EXISTS workflow_steps;
          DROP TABLE IF EXISTS workflow_runs;
          DROP TABLE IF EXISTS backup_records;
          DROP TABLE IF EXISTS material_revisions;
          DROP TABLE IF EXISTS topic_memberships;
          DROP TABLE IF EXISTS topics;
          DROP TABLE IF EXISTS user_decisions;
          DROP TABLE IF EXISTS relations;
          DROP TABLE IF EXISTS agent_runs;
          DROP TABLE IF EXISTS review_proposals;
          DROP TABLE IF EXISTS knowledge_items;
          DROP TABLE IF EXISTS fragments;
          DROP TABLE IF EXISTS artifacts;
          DROP TABLE IF EXISTS captures;
          DROP TABLE IF EXISTS legacy_migrations;
          INSERT INTO schema_migrations(version, applied_at) VALUES (37, datetime('now'));
        `);
      });
      version = 37;
    }

    if (version < 38) {
      // #67 本地混合搜索：向量、关键词 FTS、模型安装与可恢复任务均只存本机 SQLite。
      // generation 仅在完整构建后切为 active；partial unique index 保证每个档位最多
      // 一个可见 generation，building/failed 单元永远不会参与检索。
      this.transaction(() => {
        this.db().exec(`
          CREATE TABLE IF NOT EXISTS semantic_model_installations (
            profile TEXT PRIMARY KEY CHECK(profile IN ('standard', 'lightweight')),
            manifest_json TEXT NOT NULL,
            state TEXT NOT NULL CHECK(state IN ('not-installed', 'downloading', 'installed', 'corrupt', 'failed')),
            downloaded_bytes INTEGER NOT NULL DEFAULT 0 CHECK(downloaded_bytes >= 0),
            total_bytes INTEGER NOT NULL DEFAULT 0 CHECK(total_bytes >= 0),
            error_code TEXT,
            updated_at TEXT NOT NULL
          );

          CREATE TABLE IF NOT EXISTS semantic_search_settings (
            id INTEGER PRIMARY KEY CHECK(id = 1),
            configured_profile TEXT NOT NULL CHECK(configured_profile IN ('standard', 'lightweight'))
          );

          CREATE TABLE IF NOT EXISTS semantic_search_index_generations (
            id TEXT PRIMARY KEY,
            profile TEXT NOT NULL CHECK(profile IN ('standard', 'lightweight')),
            embedding_key TEXT NOT NULL,
            source_key TEXT NOT NULL,
            state TEXT NOT NULL CHECK(state IN ('building', 'active', 'retired', 'failed')),
            error_code TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
          );
          CREATE UNIQUE INDEX IF NOT EXISTS semantic_search_one_active_generation_idx
            ON semantic_search_index_generations(profile) WHERE state = 'active';

          CREATE TABLE IF NOT EXISTS semantic_search_units (
            rowid INTEGER PRIMARY KEY,
            unit_id TEXT NOT NULL,
            generation_id TEXT NOT NULL,
            node_id TEXT NOT NULL,
            session_id TEXT NOT NULL,
            field TEXT NOT NULL CHECK(field IN ('node-title', 'user-question', 'ai-body', 'import-body', 'formal-fusion-body')),
            source_locator_json TEXT NOT NULL,
            checksum TEXT NOT NULL,
            search_text TEXT NOT NULL,
            vector BLOB NOT NULL,
            embedding_key TEXT NOT NULL,
            UNIQUE(generation_id, unit_id),
            FOREIGN KEY(generation_id) REFERENCES semantic_search_index_generations(id)
          );
          CREATE INDEX IF NOT EXISTS semantic_search_units_generation_idx ON semantic_search_units(generation_id, rowid);
          CREATE INDEX IF NOT EXISTS semantic_search_units_node_idx ON semantic_search_units(node_id, rowid);
          CREATE INDEX IF NOT EXISTS semantic_search_units_session_idx ON semantic_search_units(session_id, rowid);
          CREATE INDEX IF NOT EXISTS semantic_search_units_embedding_idx ON semantic_search_units(generation_id, embedding_key, rowid);
          CREATE VIRTUAL TABLE IF NOT EXISTS semantic_search_units_fts USING fts5(search_text, tokenize = 'trigram');

          CREATE TABLE IF NOT EXISTS semantic_search_tasks (
            id TEXT PRIMARY KEY,
            kind TEXT NOT NULL CHECK(kind IN ('download', 'index-build')),
            profile TEXT CHECK(profile IN ('standard', 'lightweight')),
            state TEXT NOT NULL CHECK(state IN ('queued', 'running', 'completed', 'cancelled', 'failed')),
            completed_units INTEGER NOT NULL DEFAULT 0 CHECK(completed_units >= 0),
            total_units INTEGER NOT NULL DEFAULT 0 CHECK(total_units >= 0),
            error_code TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
          );
          CREATE INDEX IF NOT EXISTS semantic_search_tasks_state_idx ON semantic_search_tasks(state, created_at);
          INSERT INTO schema_migrations(version, applied_at) VALUES (38, datetime('now'));
        `);
      });
      version = 38;
    }

    if (version < 39) {
      // A durable failed index task must identify the exact source/model facts it
      // failed for. Without these keys, a resource failure would either retry on
      // every search or incorrectly block a genuinely changed document/model.
      // Column checks keep migration-fact replay idempotent: migration tests and
      // interrupted upgrades may retain the schema while losing only version 39.
      this.transaction(() => {
        const columns = new Set(
          (this.db().prepare("PRAGMA table_info(semantic_search_tasks)").all() as Array<{ name: string }>)
            .map((column) => column.name),
        );
        if (!columns.has("source_key")) {
          this.db().exec("ALTER TABLE semantic_search_tasks ADD COLUMN source_key TEXT");
        }
        if (!columns.has("embedding_key")) {
          this.db().exec("ALTER TABLE semantic_search_tasks ADD COLUMN embedding_key TEXT");
        }
        this.db().exec("INSERT INTO schema_migrations(version, applied_at) VALUES (39, datetime('now'))");
      });
      version = 39;
    }

    if (version < 40) {
      // Model downloads may need an explicit proxy (ADR-0040). Column checks keep
      // migration-fact replay idempotent like the versions above.
      this.transaction(() => {
        const columns = new Set(
          (this.db().prepare("PRAGMA table_info(semantic_search_settings)").all() as Array<{ name: string }>)
            .map((column) => column.name),
        );
        if (!columns.has("download_proxy_url")) {
          this.db().exec("ALTER TABLE semantic_search_settings ADD COLUMN download_proxy_url TEXT");
        }
        this.db().exec("INSERT INTO schema_migrations(version, applied_at) VALUES (40, datetime('now'))");
      });
      version = 40;
    }

    if (version < 41) {
      // The retired automatic selection workflow stored creation idempotency on
      // its task row. Move that key onto the durable selection before removing
      // the obsolete task/event data and model-routing residue.
      this.transaction(() => {
        const selectionColumns = new Set(
          (this.db().prepare("PRAGMA table_info(research_selections)").all() as Array<{ name: string }>)
            .map((column) => column.name),
        );
        if (!selectionColumns.has("idempotency_key")) {
          this.db().exec("ALTER TABLE research_selections ADD COLUMN idempotency_key TEXT");
        }

        const hasTable = (name: string): boolean => Boolean(this.db().prepare(
          "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
        ).get(name));
        if (hasTable("research_selection_tasks")) {
          this.db().exec(`
            UPDATE research_selections
            SET idempotency_key = (
              SELECT task.idempotency_key
              FROM research_selection_tasks AS task
              WHERE task.selection_id = research_selections.id
              ORDER BY task.created_at, task.rowid
              LIMIT 1
            )
            WHERE idempotency_key IS NULL
          `);
        }

        const updateSelection = this.db().prepare("UPDATE research_selections SET record_json = ? WHERE id = ?");
        const selections = this.db().prepare("SELECT id, record_json FROM research_selections").all() as Array<{ id: string; record_json: string }>;
        for (const row of selections) {
          try {
            const record = JSON.parse(row.record_json) as Record<string, unknown>;
            if (!("insight" in record)) continue;
            delete record.insight;
            updateSelection.run(JSON.stringify(record), row.id);
          } catch {
            // Keep malformed selection JSON untouched; normal reads will expose
            // the existing corruption instead of making the migration lossy.
          }
        }

        this.db().exec("DELETE FROM model_purpose_routes WHERE purpose = 'selection'");
        this.db().exec("DELETE FROM model_calls WHERE purpose = 'selection_analysis'");
        if (hasTable("research_selection_task_events")) this.db().exec("DROP TABLE research_selection_task_events");
        if (hasTable("research_selection_tasks")) this.db().exec("DROP TABLE research_selection_tasks");
        this.db().exec(`
          CREATE UNIQUE INDEX IF NOT EXISTS research_selections_session_idempotency_idx
          ON research_selections(session_id, idempotency_key)
          WHERE idempotency_key IS NOT NULL;
          INSERT INTO schema_migrations(version, applied_at) VALUES (41, datetime('now'));
        `);
      });
      version = 41;
    }

    if (version < 42) {
      // T04：临时融合讨论独立于正式 session/message/task；删除候选聚合根时整棵对话自动清理。
      this.transaction(() => {
        this.db().exec(`
          CREATE TABLE IF NOT EXISTS research_temporary_fusion_messages (
            id TEXT PRIMARY KEY,
            temporary_fusion_node_id TEXT NOT NULL REFERENCES research_temporary_fusion_nodes(id) ON DELETE CASCADE,
            role TEXT NOT NULL CHECK(role IN ('user', 'assistant')),
            status TEXT NOT NULL CHECK(status IN ('pending', 'streaming', 'completed', 'failed', 'cancelled')),
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            record_json TEXT NOT NULL
          );
          CREATE INDEX IF NOT EXISTS research_temporary_fusion_messages_node_idx
            ON research_temporary_fusion_messages(temporary_fusion_node_id, created_at, id);

          CREATE TABLE IF NOT EXISTS research_temporary_fusion_tasks (
            id TEXT PRIMARY KEY,
            temporary_fusion_node_id TEXT NOT NULL REFERENCES research_temporary_fusion_nodes(id) ON DELETE CASCADE,
            input_message_id TEXT NOT NULL REFERENCES research_temporary_fusion_messages(id) ON DELETE CASCADE,
            output_message_id TEXT NOT NULL REFERENCES research_temporary_fusion_messages(id) ON DELETE CASCADE,
            idempotency_key TEXT NOT NULL,
            status TEXT NOT NULL CHECK(status IN ('queued', 'running', 'completed', 'failed', 'cancelled')),
            retryable INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            record_json TEXT NOT NULL,
            UNIQUE(temporary_fusion_node_id, idempotency_key)
          );
          CREATE INDEX IF NOT EXISTS research_temporary_fusion_tasks_node_idx
            ON research_temporary_fusion_tasks(temporary_fusion_node_id, created_at, id);
          INSERT INTO schema_migrations(version, applied_at) VALUES (42, datetime('now'));
        `);
      });
      version = 42;
    }

    if (version < 43) {
      // T05: immutable bodies get durable, judgment-scoped evidence revalidation tasks.
      this.transaction(() => {
        this.db().exec(`
          CREATE TABLE IF NOT EXISTS research_fusion_draft_revalidation_tasks (
            id TEXT PRIMARY KEY,
            temporary_fusion_node_id TEXT NOT NULL REFERENCES research_temporary_fusion_nodes(id) ON DELETE CASCADE,
            draft_version_id TEXT NOT NULL REFERENCES research_fusion_draft_versions(id) ON DELETE CASCADE,
            judgment_id TEXT NOT NULL,
            status TEXT NOT NULL CHECK(status IN ('queued', 'running', 'completed', 'failed')),
            retryable INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            record_json TEXT NOT NULL,
            UNIQUE(draft_version_id, judgment_id)
          );
          CREATE INDEX IF NOT EXISTS research_fusion_draft_revalidation_tasks_node_idx ON research_fusion_draft_revalidation_tasks(temporary_fusion_node_id, created_at, id);
          INSERT INTO schema_migrations(version, applied_at) VALUES (43, datetime('now'));
        `);
      });
      version = 43;
    }

    if (version < 44) {
      // T06：确认后保留临时草案与证据审计，但从临时观察和可变操作中关闭。
      // table_info 防止迁移重放测试在已加列、仅回退版本号时重复 ALTER TABLE。
      this.transaction(() => {
        const columns = this.db().prepare("PRAGMA table_info(research_temporary_fusion_nodes)").all() as Array<{ name: string }>;
        if (!columns.some((column) => column.name === "confirmed_at")) {
          this.db().exec("ALTER TABLE research_temporary_fusion_nodes ADD COLUMN confirmed_at TEXT");
        }
        this.db().exec(`
          CREATE INDEX IF NOT EXISTS research_temporary_fusion_nodes_confirmed_idx
            ON research_temporary_fusion_nodes(confirmed_at, created_at, id);
          INSERT INTO schema_migrations(version, applied_at) VALUES (44, datetime('now'));
        `);
      });
      version = 44;
    }

    if (version < 45) {
      // 已确认融合的来源永久删除后，fused-from 仍须保留稳定来源身份。
      // 关系端点因此不能依赖 research_nodes 外键；当前可用性由来源健康投影表达。
      this.transaction(() => {
        this.db().exec(`
          CREATE TABLE research_edges_v45 (
            id TEXT PRIMARY KEY,
            kind TEXT NOT NULL,
            from_node_id TEXT NOT NULL,
            to_node_id TEXT NOT NULL,
            created_at TEXT NOT NULL,
            status TEXT NOT NULL,
            record_json TEXT NOT NULL,
            UNIQUE(kind, from_node_id, to_node_id)
          );
          INSERT INTO research_edges_v45
            (id, kind, from_node_id, to_node_id, created_at, status, record_json)
            SELECT id, kind, from_node_id, to_node_id, created_at, status, record_json
            FROM research_edges;
          DROP TABLE research_edges;
          ALTER TABLE research_edges_v45 RENAME TO research_edges;
          CREATE INDEX research_edges_from_node_idx ON research_edges(from_node_id, status);
          CREATE INDEX research_edges_to_node_idx ON research_edges(to_node_id, status);
          CREATE INDEX research_edges_kind_idx ON research_edges(kind, status);
          INSERT INTO schema_migrations(version, applied_at) VALUES (45, datetime('now'));
        `);
      });
      version = 45;
    }

    if (version < 46) {
      // reasoning 从普通消息 JSON 迁到按任务生成尝试唯一的独立记录；消息与旧版本只保留关联。
      // CREATE/INSERT OR IGNORE 使迁移事实回滚后的重放保持幂等，正文和 reasoning 均不丢失。
      this.transaction(() => {
        this.db().exec(`
          CREATE TABLE IF NOT EXISTS research_reasoning_records (
            id TEXT PRIMARY KEY,
            message_id TEXT NOT NULL REFERENCES research_messages(id) ON DELETE CASCADE,
            task_id TEXT NOT NULL REFERENCES research_tasks(id) ON DELETE CASCADE,
            generation_attempt INTEGER NOT NULL CHECK(generation_attempt > 0),
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            record_json TEXT NOT NULL,
            UNIQUE(task_id, generation_attempt)
          );
          CREATE INDEX IF NOT EXISTS research_reasoning_records_message_idx
            ON research_reasoning_records(message_id, generation_attempt);
        `);

        const taskRows = this.db().prepare("SELECT id, output_message_id, record_json FROM research_tasks").all() as Array<{
          id: string;
          output_message_id: string;
          record_json: string;
        }>;
        const taskByMessage = new Map(taskRows.map((row) => [row.output_message_id, row]));
        const messageRows = this.db().prepare("SELECT id, record_json FROM research_messages").all() as Array<{
          id: string;
          record_json: string;
        }>;
        const insertReasoning = this.db().prepare(`
          INSERT OR IGNORE INTO research_reasoning_records
            (id, message_id, task_id, generation_attempt, created_at, updated_at, record_json)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `);
        const updateMessage = this.db().prepare("UPDATE research_messages SET record_json = ? WHERE id = ?");
        const updateTask = this.db().prepare("UPDATE research_tasks SET record_json = ? WHERE id = ?");

        for (const row of messageRows) {
          const message = JSON.parse(row.record_json) as ResearchMessageRecord & {
            reasoning?: string;
            reasoningRecordId?: string;
            versions?: Array<{ content: string; reasoning?: string; reasoningRecordId?: string; createdAt: string }>;
          };
          const hasInlineReasoning = message.reasoning !== undefined
            || (message.versions ?? []).some((entry) => entry.reasoning !== undefined);
          const taskRow = taskByMessage.get(message.id);
          if (!taskRow) {
            if (hasInlineReasoning) throw new Error(`Reasoning message ${message.id} has no generation task`);
            continue;
          }
          const task = JSON.parse(taskRow.record_json) as ResearchTaskRecord;
          const versions = (message.versions ?? []).map((entry) => ({ ...entry }));
          let generationAttempt = 0;

          for (let index = versions.length - 1; index >= 0; index -= 1) {
            generationAttempt += 1;
            const versionEntry = versions[index];
            if (!versionEntry || versionEntry.reasoning === undefined) continue;
            const id = `reasoning:${task.id}:${generationAttempt}`;
            const reasoning = {
              id,
              messageId: message.id,
              taskId: task.id,
              generationAttempt,
              content: versionEntry.reasoning,
              createdAt: versionEntry.createdAt,
              updatedAt: versionEntry.createdAt,
            };
            insertReasoning.run(id, message.id, task.id, generationAttempt, reasoning.createdAt, reasoning.updatedAt, JSON.stringify(reasoning));
            const { reasoning: _inlineReasoning, ...persistedVersion } = versionEntry;
            versions[index] = { ...persistedVersion, reasoningRecordId: id };
          }

          const currentAttempt = versions.length + 1;
          let currentReasoningRecordId = message.reasoningRecordId;
          if (message.reasoning !== undefined) {
            generationAttempt = currentAttempt;
            currentReasoningRecordId = `reasoning:${task.id}:${currentAttempt}`;
            const reasoning = {
              id: currentReasoningRecordId,
              messageId: message.id,
              taskId: task.id,
              generationAttempt: currentAttempt,
              content: message.reasoning,
              createdAt: message.createdAt,
              updatedAt: message.updatedAt,
            };
            insertReasoning.run(
              reasoning.id,
              reasoning.messageId,
              reasoning.taskId,
              reasoning.generationAttempt,
              reasoning.createdAt,
              reasoning.updatedAt,
              JSON.stringify(reasoning),
            );
          }
          if (message.status !== "pending" || message.content.length > 0) {
            generationAttempt = Math.max(generationAttempt, currentAttempt);
          }

          const { reasoning: _inlineCurrentReasoning, ...persistedMessage } = message;
          updateMessage.run(JSON.stringify({
            ...persistedMessage,
            ...(currentReasoningRecordId ? { reasoningRecordId: currentReasoningRecordId } : {}),
            ...(message.versions ? { versions } : {}),
          }), message.id);

          if (generationAttempt > (task.generationAttempt ?? 0)) {
            updateTask.run(JSON.stringify({ ...task, generationAttempt }), task.id);
          }
        }

        this.db().exec("INSERT INTO schema_migrations(version, applied_at) VALUES (46, datetime('now'))");
      });
      version = 46;
    }

    if (version < 47) {
      // SIDE-01: common identity/lifecycle only. Typed citation, term-marker, and
      // chapter payloads remain in their owning tables and reference this header.
      this.transaction(() => {
        this.db().exec(`
          CREATE TABLE IF NOT EXISTS research_sidecar_records (
            id TEXT PRIMARY KEY,
            session_id TEXT NOT NULL,
            kind TEXT NOT NULL CHECK(kind IN ('citation', 'term-marker', 'chapter')),
            body_version_id TEXT NOT NULL,
            content_id TEXT NOT NULL,
            start_offset INTEGER NOT NULL CHECK(start_offset >= 0),
            end_offset INTEGER NOT NULL CHECK(end_offset > start_offset),
            generation_attempt INTEGER NOT NULL CHECK(generation_attempt > 0),
            status TEXT NOT NULL CHECK(status IN ('pending', 'ready', 'invalid')),
            source_kind TEXT NOT NULL CHECK(source_kind IN ('model', 'provider', 'rule')),
            precision TEXT NOT NULL CHECK(precision IN ('exact', 'block', 'content')),
            invalid_reason TEXT CHECK(invalid_reason IS NULL OR invalid_reason IN (
              'body-version-superseded', 'content-deleted', 'range-invalid',
              'generation-failed', 'service-restarted', 'source-unavailable'
            )),
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            record_json TEXT NOT NULL,
            CHECK((status = 'invalid' AND invalid_reason IS NOT NULL)
              OR (status != 'invalid' AND invalid_reason IS NULL))
          );
          CREATE INDEX IF NOT EXISTS research_sidecar_records_version_idx
            ON research_sidecar_records(body_version_id, kind, status, start_offset, end_offset);
          CREATE INDEX IF NOT EXISTS research_sidecar_records_content_idx
            ON research_sidecar_records(content_id, kind, status);
          CREATE INDEX IF NOT EXISTS research_sidecar_records_session_idx
            ON research_sidecar_records(session_id, created_at, id);
          INSERT INTO schema_migrations(version, applied_at) VALUES (47, datetime('now'));
        `);
      });
      version = 47;
    }

    if (version < 48) {
      this.transaction(() => {
        this.db().exec(`
          CREATE TABLE IF NOT EXISTS research_term_marker_tasks (
            id TEXT PRIMARY KEY,
            session_id TEXT NOT NULL,
            node_id TEXT NOT NULL,
            message_id TEXT NOT NULL UNIQUE,
            body_version_id TEXT NOT NULL,
            generation_attempt INTEGER NOT NULL CHECK(generation_attempt > 0),
            status TEXT NOT NULL CHECK(status IN ('queued', 'running', 'completed', 'failed')),
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            record_json TEXT NOT NULL
          );
          CREATE INDEX IF NOT EXISTS research_term_marker_tasks_status_idx
            ON research_term_marker_tasks(status, created_at, id);
          CREATE INDEX IF NOT EXISTS research_term_marker_tasks_session_idx
            ON research_term_marker_tasks(session_id, created_at, id);
          INSERT INTO schema_migrations(version, applied_at) VALUES (48, datetime('now'));
        `);
      });
      version = 48;
    }

    if (version < 49) {
      // SIDE-06：导入快照与回答正文版本共用章节任务表。target_key 是统一幂等键；
      // snapshot_id 保留为旧导入记录的查询适配，回答记录不伪造快照。
      const columns = (this.db().prepare("PRAGMA table_info(research_chapter_tasks)").all() as Array<{ name: string }>).map((column) => column.name);
      this.transaction(() => {
        if (columns.length > 0 && !columns.includes("target_key")) {
          this.db().exec(`
            ALTER TABLE research_chapter_tasks RENAME TO research_chapter_tasks_legacy;
            CREATE TABLE research_chapter_tasks (
              id TEXT PRIMARY KEY,
              session_id TEXT NOT NULL,
              target_key TEXT NOT NULL UNIQUE,
              target_kind TEXT NOT NULL,
              snapshot_id TEXT,
              message_id TEXT,
              body_version_id TEXT,
              status TEXT NOT NULL,
              retryable INTEGER NOT NULL DEFAULT 0,
              created_at TEXT NOT NULL,
              updated_at TEXT NOT NULL,
              record_json TEXT NOT NULL
            );
            INSERT INTO research_chapter_tasks (
              id, session_id, target_key, target_kind, snapshot_id, status, retryable, created_at, updated_at, record_json
            )
            SELECT id, session_id, 'import:' || snapshot_id, 'import', snapshot_id, status, retryable, created_at, updated_at, record_json
            FROM research_chapter_tasks_legacy;
            DROP TABLE research_chapter_tasks_legacy;
            CREATE INDEX research_chapter_tasks_status_idx ON research_chapter_tasks(status, created_at);
          `);
        }
        this.db().exec("INSERT INTO schema_migrations(version, applied_at) VALUES (49, datetime('now'))");
      });
      version = 49;
    }

    if (version < 50) {
      // SIDE-07：一次性迁移系统生成正文中的旧控制串，并把旧消息内弱标记提升到独立任务/sidecar。
      // 用户消息永不进入此适配器；无法逐字验证的派生定位降级而不猜测。
      this.transaction(() => {
        const messageRows = this.db().prepare("SELECT id, record_json FROM research_messages WHERE role = 'assistant'").all() as Array<{ id: string; record_json: string }>;
        const updateMessage = this.db().prepare("UPDATE research_messages SET record_json = ? WHERE id = ?");
        const insertBodyVersion = this.db().prepare(`
          INSERT OR IGNORE INTO research_body_versions
            (id, message_id, node_id, version, content_hash, origin, created_at, record_json)
          VALUES (?, ?, ?, ?, ?, 'backfill', ?, ?)
        `);
        const upsertMarkerTask = this.db().prepare(`
          INSERT INTO research_term_marker_tasks
            (id, session_id, node_id, message_id, body_version_id, generation_attempt, status, created_at, updated_at, record_json)
          VALUES (?, ?, ?, ?, ?, ?, 'completed', ?, ?, ?)
          ON CONFLICT(message_id) DO UPDATE SET
            body_version_id = excluded.body_version_id,
            generation_attempt = excluded.generation_attempt,
            status = excluded.status,
            updated_at = excluded.updated_at,
            record_json = excluded.record_json
        `);
        const insertMarkerSidecar = this.db().prepare(`
          INSERT OR REPLACE INTO research_sidecar_records
            (id, session_id, kind, body_version_id, content_id, start_offset, end_offset,
             generation_attempt, status, source_kind, precision, invalid_reason, created_at, updated_at, record_json)
          VALUES (?, ?, 'term-marker', ?, ?, ?, ?, ?, 'ready', 'rule', 'exact', NULL, ?, ?, ?)
        `);

        for (const row of messageRows) {
          const legacy = JSON.parse(row.record_json) as ResearchMessageRecord & {
            termMarkers?: TermMarker[];
            versions?: Array<{ content: string; reasoning?: string; reasoningRecordId?: string; createdAt: string }>;
          };
          const migrated = migrateLegacyGeneratedBody(legacy.content);
          const content = migrated.content;
          const oldBlocks = deriveMessageBlocks(legacy.content);
          const existingTaskRow = this.db().prepare("SELECT record_json FROM research_term_marker_tasks WHERE message_id = ?").get(legacy.id) as { record_json: string } | undefined;
          const existingTask = existingTaskRow ? JSON.parse(existingTaskRow.record_json) as ResearchTermMarkerTaskRecord : undefined;
          const candidateMarkers = [...(existingTask?.markers ?? []), ...(legacy.termMarkers ?? [])];
          const markers: TermMarker[] = [];
          for (const marker of candidateMarkers) {
            const oldBlock = oldBlocks[marker.blockOrdinal];
            if (!oldBlock) continue;
            const oldStart = oldBlock.startOffset + marker.startOffset;
            const oldEnd = oldBlock.startOffset + marker.endOffset;
            const start = migrated.rawToContentOffsets[oldStart];
            const end = migrated.rawToContentOffsets[oldEnd];
            if (start === undefined || end === undefined) continue;
            const rebased = migratedTermMarker(legacy.id, content, start, end, marker);
            if (rebased) markers.push(rebased);
          }
          for (const mention of migrated.mentions) {
            const marker = migratedTermMarker(legacy.id, content, mention.startOffset, mention.endOffset, mention);
            if (marker) markers.push(marker);
          }
          const uniqueMarkers = [...new Map(markers.map((marker) => [
            `${marker.blockOrdinal}:${marker.startOffset}:${marker.endOffset}:${marker.category}:${marker.text}`,
            marker,
          ])).values()];

          const bodyVersionId = researchBodyVersionId(legacy.id, content);
          const maxVersion = (this.db().prepare("SELECT COALESCE(MAX(version), 0) AS version FROM research_body_versions WHERE message_id = ?").get(legacy.id) as { version: number }).version;
          const bodyVersion: ResearchBodyVersionRecord = {
            id: bodyVersionId,
            messageId: legacy.id,
            nodeId: legacy.nodeId ?? legacy.sessionId,
            version: maxVersion + 1,
            content,
            contentHash: hashBodyContent(content),
            origin: "backfill",
            createdAt: legacy.updatedAt,
          };
          insertBodyVersion.run(bodyVersion.id, bodyVersion.messageId, bodyVersion.nodeId, bodyVersion.version, bodyVersion.contentHash, bodyVersion.createdAt, JSON.stringify(bodyVersion));

          const cleanedVersions = legacy.versions?.map((entry) => ({
            ...entry,
            content: migrateLegacyGeneratedBody(entry.content).content,
          }));
          const { termMarkers: _legacyMarkers, ...withoutInlineMarkers } = legacy;
          updateMessage.run(JSON.stringify({
            ...withoutInlineMarkers,
            content,
            ...(cleanedVersions ? { versions: cleanedVersions } : {}),
          }), legacy.id);

          if (uniqueMarkers.length || existingTask || legacy.termMarkers !== undefined) {
            const taskRow = this.db().prepare("SELECT record_json FROM research_tasks WHERE output_message_id = ? ORDER BY created_at DESC LIMIT 1").get(legacy.id) as { record_json: string } | undefined;
            const generationTask = taskRow ? JSON.parse(taskRow.record_json) as ResearchTaskRecord : undefined;
            const generationAttempt = Math.max(1, existingTask?.generationAttempt ?? generationTask?.generationAttempt ?? 1);
            const task: ResearchTermMarkerTaskRecord = {
              id: existingTask?.id ?? `term-marker:migration:${legacy.id}`,
              sessionId: legacy.sessionId,
              nodeId: legacy.nodeId ?? legacy.sessionId,
              messageId: legacy.id,
              bodyVersionId,
              generationAttempt,
              status: "completed",
              retryable: false,
              fullReviewRequested: true,
              processedBlockKeys: existingTask?.processedBlockKeys ?? [],
              markers: uniqueMarkers,
              ...(existingTask?.provider ? { provider: existingTask.provider } : {}),
              ...(existingTask?.model ? { model: existingTask.model } : {}),
              ...(existingTask?.promptVersion ? { promptVersion: existingTask.promptVersion } : {}),
              attempts: existingTask?.attempts ?? 0,
              createdAt: existingTask?.createdAt ?? legacy.createdAt,
              updatedAt: legacy.updatedAt,
              completedAt: legacy.updatedAt,
            };
            upsertMarkerTask.run(task.id, task.sessionId, task.nodeId, task.messageId, task.bodyVersionId, task.generationAttempt, task.createdAt, task.updatedAt, JSON.stringify(task));
            const oldSidecars = this.db().prepare("SELECT id, record_json FROM research_sidecar_records WHERE content_id = ? AND kind = 'term-marker'").all(legacy.id) as Array<{ id: string; record_json: string }>;
            for (const old of oldSidecars) {
              const record = JSON.parse(old.record_json) as ResearchSidecarRecord;
              if (record.bodyVersionId === bodyVersionId) continue;
              const invalid = { ...record, status: "invalid" as const, invalidReason: "body-version-superseded" as const, updatedAt: legacy.updatedAt };
              this.db().prepare("UPDATE research_sidecar_records SET status = 'invalid', invalid_reason = 'body-version-superseded', updated_at = ?, record_json = ? WHERE id = ?")
                .run(legacy.updatedAt, JSON.stringify(invalid), record.id);
            }
            for (const marker of uniqueMarkers) {
              if (!marker.location) continue;
              const id = `sidecar:term-marker:${legacy.id}:${generationAttempt}:${marker.mentionId}`;
              const sidecar: ResearchSidecarRecord = {
                id,
                kind: "term-marker",
                bodyVersionId,
                location: marker.location,
                generationAttempt,
                status: "ready",
                source: { kind: "rule", referenceId: task.id },
                precision: "exact",
                createdAt: legacy.updatedAt,
                updatedAt: legacy.updatedAt,
              };
              insertMarkerSidecar.run(id, legacy.sessionId, bodyVersionId, legacy.id, marker.location.sourceRange.startOffset,
                marker.location.sourceRange.endOffset, generationAttempt, legacy.updatedAt, legacy.updatedAt, JSON.stringify(sidecar));
            }
          }

          const citationRows = this.db().prepare("SELECT id, record_json FROM research_citations WHERE message_id = ?").all(legacy.id) as Array<{ id: string; record_json: string }>;
          const newBlocks = deriveMessageBlocks(content);
          for (const citationRow of citationRows) {
            const citation = JSON.parse(citationRow.record_json) as ResearchCitationRecord;
            let location = citation.location;
            if (location) {
              const start = migrated.rawToContentOffsets[location.sourceRange.startOffset];
              const end = migrated.rawToContentOffsets[location.sourceRange.endOffset];
              location = start !== undefined && end !== undefined && end > start && content.slice(start, end) === location.exact
                ? { ...location, bodyVersionId, sourceRange: { startOffset: start, endOffset: end } }
                : undefined;
            }
            const absolute = location?.sourceRange.startOffset;
            const block = absolute === undefined ? undefined : newBlocks.find((candidate) => absolute >= candidate.startOffset && absolute <= candidate.startOffset + candidate.text.length);
            const updated: ResearchCitationRecord = {
              ...citation,
              blockOrdinal: block?.ordinal ?? Math.min(citation.blockOrdinal, Math.max(0, newBlocks.length - 1)),
              markerOffset: block && absolute !== undefined ? absolute - block.startOffset : 0,
              ...(location ? { location } : {}),
            };
            if (!location) delete updated.location;
            this.db().prepare("UPDATE research_citations SET block_ordinal = ?, marker_offset = ?, record_json = ? WHERE id = ?")
              .run(updated.blockOrdinal, updated.markerOffset, JSON.stringify(updated), updated.id);
            const sidecarRow = this.db().prepare("SELECT record_json FROM research_sidecar_records WHERE id = ?").get(`citation:${citation.id}`) as { record_json: string } | undefined;
            if (sidecarRow) {
              const sidecar = JSON.parse(sidecarRow.record_json) as ResearchSidecarRecord;
              if (location) {
                const next = { ...sidecar, bodyVersionId, location, status: "ready" as const, invalidReason: undefined, updatedAt: legacy.updatedAt };
                this.db().prepare("UPDATE research_sidecar_records SET body_version_id = ?, start_offset = ?, end_offset = ?, status = 'ready', invalid_reason = NULL, updated_at = ?, record_json = ? WHERE id = ?")
                  .run(bodyVersionId, location.sourceRange.startOffset, location.sourceRange.endOffset, legacy.updatedAt, JSON.stringify(next), sidecar.id);
              } else {
                const next = { ...sidecar, status: "invalid" as const, invalidReason: "range-invalid" as const, updatedAt: legacy.updatedAt };
                this.db().prepare("UPDATE research_sidecar_records SET status = 'invalid', invalid_reason = 'range-invalid', updated_at = ?, record_json = ? WHERE id = ?")
                  .run(legacy.updatedAt, JSON.stringify(next), sidecar.id);
              }
            }
          }
        }

        const draftRows = this.db().prepare("SELECT id, temporary_fusion_node_id, record_json FROM research_fusion_draft_versions").all() as Array<{ id: string; temporary_fusion_node_id: string; record_json: string }>;
        for (const row of draftRows) {
          const draft = JSON.parse(row.record_json) as ResearchFusionDraftVersionRecord;
          const migrated = migrateLegacyGeneratedBody(draft.body);
          if (migrated.content === draft.body && draft.judgments?.length) continue;
          const sourceRows = this.db().prepare("SELECT record_json FROM research_candidate_source_connections WHERE temporary_fusion_node_id = ?").all(row.temporary_fusion_node_id) as Array<{ record_json: string }>;
          const sourceNodeIds = sourceRows.map((source) => (JSON.parse(source.record_json) as ResearchCandidateSourceConnectionRecord).sourceNodeId).sort();
          const rebased = draft.judgments?.flatMap((judgment) => {
            const start = migrated.rawToContentOffsets[judgment.startOffset];
            const end = migrated.rawToContentOffsets[judgment.endOffset];
            if (start === undefined || end === undefined || end <= start || !migrated.content.slice(start, end).trim()) return [];
            const contentHash = `sha256:${createHash("sha256").update(`${migrated.content.slice(start, end)}\u0000${judgment.sourceNodeIds.join("\u0000")}`).digest("hex")}`;
            return [{ ...judgment, startOffset: start, endOffset: end, contentHash }];
          });
          const judgments = rebased?.length ? rebased : draft.evidenceStatus === "verified" && sourceNodeIds.length >= 2
            ? deriveMessageBlocks(migrated.content).filter((block) => block.text.trim() && !/^#{1,6}\s/.test(block.text.trim())).map((block) => {
                const startOffset = block.startOffset;
                const endOffset = block.startOffset + block.text.length;
                const contentHash = `sha256:${createHash("sha256").update(`${block.text}\u0000${sourceNodeIds.join("\u0000")}`).digest("hex")}`;
                return { id: `judgment:${contentHash.slice(7)}`, startOffset, endOffset, contentHash, sourceNodeIds, evidenceStatus: "verified" as const };
              })
            : undefined;
          const contentHash = `sha256:${createHash("sha256").update(migrated.content).digest("hex")}`;
          const updated = { ...draft, body: migrated.content, contentHash, ...(judgments ? { judgments } : {}) };
          this.db().prepare("UPDATE research_fusion_draft_versions SET record_json = ? WHERE id = ?").run(JSON.stringify(updated), draft.id);
        }

        const snapshotRows = this.db().prepare("SELECT fusion_node_id, record_json FROM research_confirmed_fusion_snapshots").all() as Array<{ fusion_node_id: string; record_json: string }>;
        for (const row of snapshotRows) {
          const snapshot = JSON.parse(row.record_json) as ResearchConfirmedFusionSnapshotRecord;
          const body = migrateLegacyGeneratedBody(snapshot.body).content;
          if (body === snapshot.body) continue;
          const updated = { ...snapshot, body, contentHash: `sha256:${createHash("sha256").update(body).digest("hex")}` };
          this.db().prepare("UPDATE research_confirmed_fusion_snapshots SET record_json = ? WHERE fusion_node_id = ?").run(JSON.stringify(updated), row.fusion_node_id);
        }

        this.db().exec("INSERT INTO schema_migrations(version, applied_at) VALUES (50, datetime('now'))");
      });
      version = 50;
    }

    if (version < 51) {
      // 模型能力快照与探测任务只保存稳定身份、状态和脱敏证据；凭证继续留在 provider_credentials。
      this.transaction(() => {
        this.db().exec(`
          CREATE TABLE IF NOT EXISTS model_capability_snapshots (
            profile_id TEXT NOT NULL,
            configuration_version INTEGER NOT NULL,
            model_id TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            record_json TEXT NOT NULL,
            PRIMARY KEY(profile_id, configuration_version, model_id),
            FOREIGN KEY(profile_id) REFERENCES provider_profiles(id) ON DELETE CASCADE
          );
          CREATE TABLE IF NOT EXISTS model_capability_probe_tasks (
            id TEXT PRIMARY KEY,
            profile_id TEXT NOT NULL,
            configuration_version INTEGER NOT NULL,
            model_id TEXT NOT NULL,
            status TEXT NOT NULL,
            lease_owner TEXT,
            lease_expires_at TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            record_json TEXT NOT NULL,
            FOREIGN KEY(profile_id) REFERENCES provider_profiles(id) ON DELETE CASCADE
          );
          CREATE INDEX IF NOT EXISTS model_capability_probe_tasks_queue_idx
            ON model_capability_probe_tasks(status, lease_expires_at, created_at);
          INSERT INTO schema_migrations(version, applied_at) VALUES (51, datetime('now'));
        `);
      });
      version = 51;
    }

    if (version < 52) {
      this.transaction(() => {
        this.db().exec(`
          CREATE TABLE IF NOT EXISTS external_service_credentials (
            service TEXT PRIMARY KEY,
            api_key TEXT NOT NULL,
            updated_at TEXT NOT NULL
          );
          CREATE INDEX IF NOT EXISTS external_service_credentials_updated_idx ON external_service_credentials(updated_at);
          INSERT INTO schema_migrations(version, applied_at) VALUES (52, datetime('now'));
        `);
      });
      version = 52;
    }

    if (version < 53) {
      this.transaction(() => {
        this.db().exec(`
          CREATE TABLE IF NOT EXISTS material_research_runs (
            task_id TEXT NOT NULL,
            generation_attempt INTEGER NOT NULL,
            status TEXT NOT NULL,
            stage TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            record_json TEXT NOT NULL,
            PRIMARY KEY(task_id, generation_attempt),
            FOREIGN KEY(task_id) REFERENCES research_tasks(id) ON DELETE CASCADE
          );
          CREATE INDEX IF NOT EXISTS material_research_runs_status_idx ON material_research_runs(status, updated_at);
          INSERT INTO schema_migrations(version, applied_at) VALUES (53, datetime('now'));
        `);
      });
      version = 53;
    }

    // 其他分支的修订号可能更高，当前弱标记实体表仍须按实际结构初始化。
    const termEntitiesTable = this.db().prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'research_term_entities'",
    ).get();
    if (version < 54 || !termEntitiesTable) {
      this.transaction(() => {
        this.db().exec(`
          CREATE TABLE IF NOT EXISTS research_term_entities (
            id TEXT PRIMARY KEY,
            session_id TEXT NOT NULL,
            concept_node_id TEXT,
            merged_into_id TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            record_json TEXT NOT NULL,
            FOREIGN KEY(session_id) REFERENCES research_sessions(id) ON DELETE CASCADE,
            FOREIGN KEY(concept_node_id) REFERENCES research_nodes(id) ON DELETE SET NULL
          );
          CREATE INDEX IF NOT EXISTS research_term_entities_session_idx ON research_term_entities(session_id, created_at, id);
          CREATE UNIQUE INDEX IF NOT EXISTS research_term_entities_node_idx ON research_term_entities(concept_node_id) WHERE concept_node_id IS NOT NULL;
          INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (54, datetime('now'));
        `);
      });
      version = 54;
    }
    // 分支修订号不能证明记忆表已存在；启动恢复前按实际结构补齐同一迁移。
    const memoryTables = this.db().prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('memory_tasks', 'memory_knowledge', 'memory_origins')",
    ).all();
    if (version < 55 || memoryTables.length < 3) {
      this.transaction(() => {
        this.db().exec(MEMORY_SCHEMA);
        this.db().exec("INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (55, datetime('now'))");
      });
    }

    // 分支修订号也可能早于用途模型字段；按实际列补齐 v56，保留已有迁移记录。
    const purposeRouteColumns = this.db().prepare("PRAGMA table_info(model_purpose_routes)").all() as Array<{ name: string }>;
    const hasPurposeModelId = purposeRouteColumns.some(column => column.name === "model_id");
    if (version < 56 || !hasPurposeModelId) {
      this.transaction(() => {
        if (!hasPurposeModelId) this.db().exec("ALTER TABLE model_purpose_routes ADD COLUMN model_id TEXT");
        this.db().exec("INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (56, datetime('now'))");
      });
    }

    this.db().exec("INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (57, datetime('now'))");

    const documentTableCount = (this.db().prepare(`
      SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name IN (
        'research_documents', 'research_document_versions', 'research_document_translation_tasks',
        'research_document_reading_progress', 'research_document_marker_tasks', 'research_document_explanations'
      )`).get() as { count: number }).count;
    if (version < 58 || documentTableCount !== 6) {
      this.transaction(() => {
        this.db().exec(`
          CREATE TABLE IF NOT EXISTS research_documents (
            id TEXT PRIMARY KEY,
            session_id TEXT NOT NULL UNIQUE,
            attachment_id TEXT NOT NULL UNIQUE,
            status TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            record_json TEXT NOT NULL,
            FOREIGN KEY(session_id) REFERENCES research_sessions(id) ON DELETE CASCADE,
            FOREIGN KEY(attachment_id) REFERENCES research_attachments(id) ON DELETE CASCADE
          );
          CREATE TABLE IF NOT EXISTS research_document_versions (
            id TEXT PRIMARY KEY,
            document_id TEXT NOT NULL,
            session_id TEXT NOT NULL,
            attachment_id TEXT NOT NULL,
            generation INTEGER NOT NULL,
            kind TEXT NOT NULL,
            created_at TEXT NOT NULL,
            record_json TEXT NOT NULL,
            FOREIGN KEY(document_id) REFERENCES research_documents(id) ON DELETE CASCADE,
            FOREIGN KEY(session_id) REFERENCES research_sessions(id) ON DELETE CASCADE,
            FOREIGN KEY(attachment_id) REFERENCES research_attachments(id) ON DELETE CASCADE,
            UNIQUE(document_id, generation, kind)
          );
          CREATE TABLE IF NOT EXISTS research_document_translation_tasks (
            id TEXT PRIMARY KEY,
            document_id TEXT NOT NULL,
            session_id TEXT NOT NULL,
            generation INTEGER NOT NULL,
            status TEXT NOT NULL,
            retryable INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            record_json TEXT NOT NULL,
            FOREIGN KEY(document_id) REFERENCES research_documents(id) ON DELETE CASCADE,
            FOREIGN KEY(session_id) REFERENCES research_sessions(id) ON DELETE CASCADE,
            UNIQUE(document_id, generation)
          );
          CREATE INDEX IF NOT EXISTS research_document_translation_status_idx
            ON research_document_translation_tasks(status, created_at);
          CREATE TABLE IF NOT EXISTS research_document_reading_progress (
            document_id TEXT PRIMARY KEY,
            session_id TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            record_json TEXT NOT NULL,
            FOREIGN KEY(document_id) REFERENCES research_documents(id) ON DELETE CASCADE,
            FOREIGN KEY(session_id) REFERENCES research_sessions(id) ON DELETE CASCADE
          );
          CREATE TABLE IF NOT EXISTS research_document_marker_tasks (
            id TEXT PRIMARY KEY,
            document_id TEXT NOT NULL,
            session_id TEXT NOT NULL,
            snapshot_id TEXT NOT NULL,
            status TEXT NOT NULL,
            retryable INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            record_json TEXT NOT NULL,
            FOREIGN KEY(document_id) REFERENCES research_documents(id) ON DELETE CASCADE,
            FOREIGN KEY(session_id) REFERENCES research_sessions(id) ON DELETE CASCADE,
            UNIQUE(document_id, snapshot_id)
          );
          CREATE TABLE IF NOT EXISTS research_document_explanations (
            id TEXT PRIMARY KEY,
            document_id TEXT NOT NULL,
            session_id TEXT NOT NULL,
            node_id TEXT NOT NULL,
            snapshot_id TEXT NOT NULL,
            selection_id TEXT NOT NULL UNIQUE,
            marker_key TEXT NOT NULL,
            status TEXT NOT NULL,
            retryable INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            record_json TEXT NOT NULL,
            FOREIGN KEY(document_id) REFERENCES research_documents(id) ON DELETE CASCADE,
            FOREIGN KEY(session_id) REFERENCES research_sessions(id) ON DELETE CASCADE,
            FOREIGN KEY(node_id) REFERENCES research_nodes(id) ON DELETE CASCADE,
            FOREIGN KEY(selection_id) REFERENCES research_selections(id) ON DELETE CASCADE,
            UNIQUE(document_id, marker_key)
          );
          INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (58, datetime('now'));
        `);
      });
    }

    if (version < 59) {
      this.transaction(() => {
        const columns = this.db().prepare("PRAGMA table_info(research_document_translation_tasks)").all() as Array<{ name: string }>;
        if (!columns.some(column => column.name === "idempotency_key")) this.db().exec("ALTER TABLE research_document_translation_tasks ADD COLUMN idempotency_key TEXT");
        this.db().exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_document_translation_key ON research_document_translation_tasks(document_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
          INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (59, datetime('now'));`);
      });
    }

    if (version < 60) {
      this.transaction(() => this.db().exec(`CREATE TABLE IF NOT EXISTS research_document_translation_receipts (
        document_id TEXT NOT NULL REFERENCES research_documents(id) ON DELETE CASCADE,
        idempotency_key TEXT NOT NULL, task_id TEXT NOT NULL REFERENCES research_document_translation_tasks(id) ON DELETE CASCADE,
        PRIMARY KEY(document_id,idempotency_key));
        INSERT OR IGNORE INTO research_document_translation_receipts SELECT document_id,idempotency_key,id FROM research_document_translation_tasks WHERE idempotency_key IS NOT NULL;
        INSERT OR IGNORE INTO schema_migrations(version,applied_at) VALUES(60,datetime('now'));`));
      version = 60;
    }

    if (version < 61) {
      // Retire AI chapter parsing completely; keep only local rule-based directory derivation.
      this.transaction(() => this.db().exec(`
        DROP TABLE IF EXISTS research_chapter_tasks;
        DELETE FROM research_sidecar_records WHERE kind = 'chapter';
        INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (61, datetime('now'));
      `));
      version = 61;
    }

    if (version < 62) {
      // 上线前清洁重构：彻底移除废弃的能力探测表、旧 6 槽路由残余和 active_provider_profile_id。
      this.transaction(() => this.db().exec(`
        DROP TABLE IF EXISTS model_capability_snapshots;
        DROP TABLE IF EXISTS model_capability_probe_tasks;
        DELETE FROM model_purpose_routes WHERE purpose NOT IN ('chat', 'auxiliary', 'translation');
        DELETE FROM settings WHERE key = 'active_provider_profile_id';
        INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (62, datetime('now'));
      `));
      version = 62;
    }

    if (version < 63) {
      // T1 核心大改造：结构化 process_steps 表、节点类型 node_kind、Fork 只读前缀标记 is_inherited_prefix，
      // 并彻底清理废弃的 research_reasoning_records 表与旧 NodeContextMvp 黑盒筛选设置。
      this.transaction(() => {
        this.db().exec(`
          CREATE TABLE IF NOT EXISTS research_message_process_steps (
            id TEXT PRIMARY KEY,
            message_id TEXT NOT NULL REFERENCES research_messages(id) ON DELETE CASCADE,
            task_id TEXT NOT NULL REFERENCES research_tasks(id) ON DELETE CASCADE,
            generation_attempt INTEGER NOT NULL CHECK(generation_attempt > 0),
            seq INTEGER NOT NULL CHECK(seq >= 0),
            kind TEXT NOT NULL CHECK(kind IN ('reasoning', 'commentary', 'tool_call', 'tool_result')),
            status TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            record_json TEXT NOT NULL
          );
          CREATE INDEX IF NOT EXISTS research_message_process_steps_msg_idx
            ON research_message_process_steps(message_id, generation_attempt, seq);
          DROP TABLE IF EXISTS research_reasoning_records;
          DELETE FROM settings WHERE key LIKE 'node_context:%' OR key LIKE 'node_context_%';
        `);
        const nodeColumns = new Set(
          (this.db().prepare("PRAGMA table_info(research_nodes)").all() as Array<{ name: string }>).map((row) => row.name),
        );
        if (!nodeColumns.has("node_kind")) {
          this.db().exec("ALTER TABLE research_nodes ADD COLUMN node_kind TEXT NOT NULL DEFAULT 'divergent';");
        }
        this.db().exec(`
          UPDATE research_nodes
          SET node_kind = CASE
            WHEN json_extract(record_json, '$.forkOrigin') IS NOT NULL THEN 'fork'
            WHEN parent_node_id IS NULL THEN 'root'
            WHEN origin_selection_id IS NOT NULL THEN 'focus'
            ELSE 'divergent'
          END;
          UPDATE research_nodes
          SET record_json = json_set(record_json, '$.nodeKind', node_kind)
          WHERE json_extract(record_json, '$.nodeKind') IS NULL;
        `);
        const messageColumns = new Set(
          (this.db().prepare("PRAGMA table_info(research_messages)").all() as Array<{ name: string }>).map((row) => row.name),
        );
        if (!messageColumns.has("is_inherited_prefix")) {
          this.db().exec("ALTER TABLE research_messages ADD COLUMN is_inherited_prefix INTEGER NOT NULL DEFAULT 0;");
        }
        this.db().exec("INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (63, datetime('now'));");
      });
      version = 63;
    }

    if (version < 64) {
      // S1 清洁迁移：统一既有文档解释子节点首轮消息契约（回填 termPreviewId、清理 selectionReference、
      // 对齐内部首轮文案并失效受影响搜索索引），同时收敛历史 snapshot 选区与标记归属到 session_id。
      this.transaction(() => {
        this.db().exec(`
          UPDATE research_selections
          SET node_id = session_id,
              record_json = json_set(record_json, '$.nodeId', session_id)
          WHERE json_extract(record_json, '$.anchor.kind') = 'snapshot'
            AND (node_id IS NULL OR node_id != session_id OR json_extract(record_json, '$.nodeId') IS NOT session_id);
          UPDATE research_later_items
          SET node_id = session_id,
              record_json = json_set(record_json, '$.nodeId', session_id)
          WHERE selection_id IN (
            SELECT id FROM research_selections WHERE json_extract(record_json, '$.anchor.kind') = 'snapshot'
          ) AND (node_id IS NULL OR node_id != session_id OR json_extract(record_json, '$.nodeId') IS NOT session_id);
        `);

        const explanations = this.db().prepare(`
          SELECT id, record_json
          FROM research_document_explanations
          WHERE json_extract(record_json, '$.conceptNodeId') IS NOT NULL
        `).all() as Array<{ id: string; record_json: string }>;
        const listTasksStmt = this.db().prepare(
          "SELECT input_message_id, output_message_id FROM research_tasks WHERE node_id = ? ORDER BY created_at ASC, rowid ASC",
        );
        const getMessageStmt = this.db().prepare("SELECT id, record_json FROM research_messages WHERE id = ?");
        const updateMessageStmt = this.db().prepare("UPDATE research_messages SET record_json = ? WHERE id = ?");
        const affectedNodeIds = new Set<string>();

        for (const row of explanations) {
          const explanation = JSON.parse(row.record_json) as { id?: string; conceptNodeId?: unknown };
          const conceptNodeId = typeof explanation.conceptNodeId === "string" ? explanation.conceptNodeId.trim() : "";
          if (!conceptNodeId) continue;

          const tasks = listTasksStmt.all(conceptNodeId) as Array<{ input_message_id: string; output_message_id: string }>;
          for (const task of tasks) {
            const inputRow = getMessageStmt.get(task.input_message_id) as { id: string; record_json: string } | undefined;
            if (!inputRow) continue;
            const inputMessage = JSON.parse(inputRow.record_json) as ResearchMessageRecord;
            if (inputMessage.role !== "user" || inputMessage.contextEligible !== false) continue;

            const legacyContentMatch = inputMessage.content.match(/^解释文档片段「([\s\S]+)」$/);
            const nextInput: ResearchMessageRecord = {
              ...inputMessage,
              termPreviewId: row.id,
              ...(legacyContentMatch ? { content: `解释一下「${legacyContentMatch[1]}」。` } : {}),
            };
            delete nextInput.selectionReference;
            const nextInputJson = JSON.stringify(nextInput);
            if (nextInputJson !== inputRow.record_json) {
              updateMessageStmt.run(nextInputJson, inputRow.id);
              affectedNodeIds.add(conceptNodeId);
            }

            const outputRow = getMessageStmt.get(task.output_message_id) as { id: string; record_json: string } | undefined;
            if (outputRow) {
              const outputMessage = JSON.parse(outputRow.record_json) as ResearchMessageRecord;
              if (outputMessage.role === "assistant") {
                const nextOutput: ResearchMessageRecord = { ...outputMessage, termPreviewId: row.id };
                const nextOutputJson = JSON.stringify(nextOutput);
                if (nextOutputJson !== outputRow.record_json) {
                  updateMessageStmt.run(nextOutputJson, outputRow.id);
                  affectedNodeIds.add(conceptNodeId);
                }
              }
            }
            break;
          }
        }

        if (affectedNodeIds.size > 0) {
          const hasSearchUnits = Boolean(
            this.db().prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'semantic_search_units'").get(),
          );
          if (hasSearchUnits) {
            const idsJson = JSON.stringify([...affectedNodeIds]);
            this.db().prepare(`
              UPDATE semantic_search_index_generations
              SET source_key = CASE WHEN source_key LIKE 'invalidated:%' THEN source_key ELSE 'invalidated:' || source_key END
              WHERE id IN (
                SELECT DISTINCT generation_id FROM semantic_search_units
                WHERE node_id IN (SELECT value FROM json_each(?))
              )
            `).run(idsJson);
            this.db().prepare(`
              DELETE FROM semantic_search_units_fts
              WHERE rowid IN (
                SELECT rowid FROM semantic_search_units
                WHERE node_id IN (SELECT value FROM json_each(?))
              )
            `).run(idsJson);
            this.db().prepare(`
              DELETE FROM semantic_search_units
              WHERE node_id IN (SELECT value FROM json_each(?))
            `).run(idsJson);
          }
        }

        this.db().exec("INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (64, datetime('now'));");
      });
      version = 64;
    }

    if (version < 65) {
      // 放宽 research_message_process_steps.kind 枚举 CHECK 约束，允许 stage 等开放扩展过程步骤原语。
      this.transaction(() => {
        const hasStepsTable = Boolean(
          this.db().prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'research_message_process_steps'").get(),
        );
        this.db().exec(`
          DROP TABLE IF EXISTS research_message_process_steps_v65;
          CREATE TABLE research_message_process_steps_v65 (
            id TEXT PRIMARY KEY,
            message_id TEXT NOT NULL REFERENCES research_messages(id) ON DELETE CASCADE,
            task_id TEXT NOT NULL REFERENCES research_tasks(id) ON DELETE CASCADE,
            generation_attempt INTEGER NOT NULL CHECK(generation_attempt > 0),
            seq INTEGER NOT NULL CHECK(seq >= 0),
            kind TEXT NOT NULL CHECK(length(trim(kind)) > 0),
            status TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            record_json TEXT NOT NULL
          );
        `);
        if (hasStepsTable) {
          this.db().exec(`
            INSERT INTO research_message_process_steps_v65
              (id, message_id, task_id, generation_attempt, seq, kind, status, created_at, updated_at, record_json)
              SELECT id, message_id, task_id, generation_attempt, seq, kind, status, created_at, updated_at, record_json
              FROM research_message_process_steps;
            DROP TABLE research_message_process_steps;
          `);
        }
        this.db().exec(`
          ALTER TABLE research_message_process_steps_v65 RENAME TO research_message_process_steps;
          CREATE INDEX IF NOT EXISTS research_message_process_steps_msg_idx
            ON research_message_process_steps(message_id, generation_attempt, seq);
          INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (65, datetime('now'));
        `);
      });
      version = 65;
    }

    if (version < 66) {
      // 读路径核心加速：补充事件类型过滤与记忆节点索引，清理已终态任务遗留的流式 delta 事件（严禁 VACUUM）。
      this.transaction(() => {
        this.db().exec(`
          CREATE INDEX IF NOT EXISTS research_task_events_task_type_seq_idx
            ON research_task_events(task_id, event_type, sequence);
          CREATE INDEX IF NOT EXISTS memory_tasks_node_idx
            ON memory_tasks(node_id);
          DELETE FROM research_task_events
          WHERE event_type IN ('delta', 'process_step_delta')
            AND task_id IN (
              SELECT id FROM research_tasks WHERE status IN ('completed', 'failed', 'stopped')
            );
          DELETE FROM research_term_preview_events
          WHERE event_type IN ('delta', 'thinking_delta')
            AND preview_id IN (
              SELECT id FROM research_term_previews
              WHERE status IN ('completed', 'failed', 'stopped')
                AND COALESCE(json_extract(record_json, '$.expanding.status'), '') NOT IN ('queued', 'running')
            );
          INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (66, datetime('now'));
        `);
      });
      version = 66;
    }

  }

  /** 新生成尝试不继承上一版正文的派生弱标记；payload 与生命周期头一起删除。 */
  private clearResearchTermMarkerTask(messageId: string): void {
    this.db().prepare("DELETE FROM research_sidecar_records WHERE content_id = ? AND kind = 'term-marker'").run(messageId);
    this.db().prepare("DELETE FROM research_term_marker_tasks WHERE message_id = ?").run(messageId);
  }

  private async migrateLegacyExternalServiceCredentials(): Promise<void> {
    // Some supported pre-v52 databases carried an advanced migration marker
    // without the table. Repair the idempotent schema before reading the key.
    this.db().exec(`
      CREATE TABLE IF NOT EXISTS external_service_credentials (
        service TEXT PRIMARY KEY,
        api_key TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS external_service_credentials_updated_idx ON external_service_credentials(updated_at);
    `);
    const legacy = this.getSetting("search_tavily_api_key")?.trim();
    if (legacy && !this.getExternalServiceCredential("tavily")) {
      await this.saveExternalServiceCredential("tavily", legacy);
    }
    this.db().prepare("DELETE FROM settings WHERE key = 'search_tavily_api_key'").run();
  }

  private getRecord<T>(sql: string, ...values: SQLInputValue[]): T | undefined {
    const row = this.db().prepare(sql).get(...values) as { record_json: string } | undefined;
    return row ? JSON.parse(row.record_json) as T : undefined;
  }

  private listRecords<T>(sql: string, ...values: SQLInputValue[]): T[] {
    return (this.db().prepare(sql).all(...values) as Array<{ record_json: string }>).map((row) => JSON.parse(row.record_json) as T);
  }

  private listByChunkedIds<T>(ids: readonly string[], queryForPlaceholders: (placeholders: string) => string): T[] {
    const uniqueIds = [...new Set(ids.filter((id) => typeof id === "string" && id.length > 0))];
    if (uniqueIds.length === 0) return [];
    const records: T[] = [];
    for (let start = 0; start < uniqueIds.length; start += 500) {
      const chunk = uniqueIds.slice(start, start + 500);
      const placeholders = chunk.map(() => "?").join(", ");
      records.push(...this.listRecords<T>(queryForPlaceholders(placeholders), ...chunk));
    }
    return records;
  }

  private transaction<T>(action: () => T): T {
    this.db().exec("BEGIN IMMEDIATE");
    try { const result = action(); this.db().exec("COMMIT"); return result; }
    catch (error) { this.db().exec("ROLLBACK"); throw error; }
  }

  private db(): DatabaseSync {
    if (!this.database) throw new Error("SQLite store is not initialized");
    return this.database;
  }
}

export class MemoryStore extends SqliteStore implements ClewStore {
  constructor() {
    super(":memory:");
  }
}

// ── JsonStore (deprecated — use MemoryStore or SqliteStore) ──

export function defaultDataPaths(root = join(process.cwd(), ".clew-data")) {
  return { root, database: join(root, "clew.sqlite"), artifacts: join(root, "artifacts") };
}
