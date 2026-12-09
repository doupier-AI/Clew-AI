import { createHash, randomUUID } from "node:crypto";
import { createAbortReason } from "@clew/model-gateway";
import {
  DEFAULT_COMPOSER_PREFERENCES,
  DEFAULT_WEAK_MARKERS,
  TERM_MARKER_EXTRACTION_PROMPT_VERSION,
  normalizeComposerPreferences,
  researchBodyVersionId,
  researchContentIsMarkdown,
  resolveExplanationMode,
  resolveResearchStableLocation,
  type ExplanationMode,
  type MessageProcessStep,
  type ModelSelection,
  type DocumentTranslationModel,
  type DocumentTranslationIssue,
  type PersonalizationPreferences,
  type ThinkingExecution,
  type ResearchContentBlock,
  type ResearchContentSnapshotRecord,
  type ResearchDocumentExplanationEvent,
  type ResearchDocumentExplanationRecord,
  type ResearchDocumentMarkerTaskRecord,
  type ResearchDocumentReadingProgress,
  type ResearchDocumentRecord,
  type ResearchDocumentTranslationMode,
  type ResearchDocumentTranslationTaskRecord,
  type ResearchDocumentView,
  type ResearchExecutionIntent,
  type ResearchImportTaskRecord,
  type ResearchMessageRecord,
  type ResearchNodeRecord,
  type ResearchPdfPageSelection,
  type ResearchSelectionRecord,
  type ResearchStableLocation,
  type ResearchTaskRecord,
  type TermCategory,
  type TermMarker,
  type WeakMarkerPreferences,
  snapshotSelectionSource,
} from "@clew/capture-contracts";
import {
  markdownStableVisibleText,
  projectMarkdownDocument,
  projectMarkdownSourceRange,
} from "@clew/markdown-projection";
import { finalizePreviewProcessSteps, type ClewStore } from "./store.js";
import type { ResearchImportService } from "./research-import.js";
import { ResearchConflictError, ResearchNotFoundError, ResearchSessionService, ResearchValidationError, isTrashed } from "./research.js";
import { BATCH_TRANSLATION_PROMPTS, BATCH_TRANSLATION_PROMPT_VERSION, isTranslationLengthError, joinTranslatedUnits, planTranslationBatches, preserveTranslationBlock, protectTranslationItem, restoreTranslationItem, splitTranslationBatch, translationBatchItems, translationUnits, TranslationLiteralError, TranslationResponseError, type TranslationBatchItem } from "./document-translation.js";
import { classifyTermMarkerFailure, locateNamedEntities } from "./term-marker-extraction.js";
import { selectionExplanationQuestion } from "./direct-chat.js";
import { resolveDocumentSelectionLocalContext } from "./node-context-chat.js";
import type { DirectChatInputMessage } from "./direct-chat-prompt.js";
import { AnswerExecutionError, extractLocalPolicyErrorCode, isBackgroundQuotaSkippedError, subscriptionAnswerFailure } from "./answer-errors.js";
import { TERM_PREVIEW_PROMPT_VERSION } from "./term-preview.js";

export const DOCUMENT_TRANSLATION_PROMPT_VERSION = "document-translation-zh-v3";
export const DOCUMENT_EXPLANATION_PROMPT_VERSION = TERM_PREVIEW_PROMPT_VERSION;
const MAX_RELEVANT_GLOSSARY_ENTRIES = 50;
const MAX_DOCUMENT_MARKER_BATCH_BLOCKS = 24;
const MAX_DOCUMENT_MARKER_BATCH_CHARS = 12_000;

export interface DocumentReadingProvider {
  translate(input: {
    taskId: string;
    model: DocumentTranslationModel;
    block: ResearchContentBlock;
    previous?: ResearchContentBlock;
    next?: ResearchContentBlock;
    glossary: Array<{ source: string; translation: string }>;
    signal: AbortSignal;
  }): Promise<{ text: string; glossary?: Array<{ source: string; translation: string }> }>;
  translateBatch?(input: { taskId: string; batchId: string; retryCount: number; promptVersion: string; model: DocumentTranslationModel; thinking?: ThinkingExecution;
    items: TranslationBatchItem[]; glossary: Array<{ source: string; translation: string }>; signal: AbortSignal;
  }): Promise<{ output: unknown; lengthLimited?: boolean }>;
  extractMarkers(input: {
    taskId: string;
    modelRoute?: ResearchDocumentMarkerTaskRecord["modelRoute"];
    blocks: Array<{ ordinal: number; text: string }>;
  }): Promise<string>;
}

export interface DocumentReadingServiceOptions {
  provider?: DocumentReadingProvider;
  autoRunTasks?: boolean;
  autoRunSubmittedTasks?: boolean;
  markerModelRoute?: () => ResearchDocumentMarkerTaskRecord["modelRoute"];
  markerPreferences?: () => ResearchDocumentMarkerTaskRecord["markerPreferences"];
  personalization?: () => PersonalizationPreferences;
  translationRoute?: () => Promise<{ model: DocumentTranslationModel; thinking?: ThinkingExecution }>;
  translationRouteForSelection?: (selection: ModelSelection) => Promise<{ model: DocumentTranslationModel; thinking?: ThinkingExecution }>;
  onExplanationGrown?: (task: ResearchTaskRecord) => Promise<void>;
  /** 文档划词解释进入终态（completed / failed / stopped）后的只读观测回调。 */
  onExplanationTerminal?: (explanation: ResearchDocumentExplanationRecord) => void | Promise<void>;
  explanationEventsTtlMs?: number;
}

const DEFAULT_EXPLANATION_EVENTS_TTL_MS = 60_000;

export class DocumentReadingService {
  private readonly running = new Map<string, Promise<void>>();
  private readonly pendingExplanationRerun = new Set<string>();
  private readonly controllers = new Map<string, AbortController>();
  private readonly activeToolLabels = new Map<string, { target: "primary" | "expanding"; label: string }>();
  private readonly explanationEvents = new Map<string, { seq: number; events: ResearchDocumentExplanationEvent[] }>();
  private readonly explanationCleanupTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private activeResumes = 0;
  private closed = false;

  constructor(
    private readonly store: ClewStore,
    private readonly research: ResearchSessionService,
    private readonly imports: ResearchImportService,
    private readonly options: DocumentReadingServiceOptions = {},
  ) {}

  isIdle(): boolean {
    return this.running.size === 0 && this.pendingExplanationRerun.size === 0 && this.activeResumes === 0;
  }

  hasBusyTask(sessionId: string): boolean {
    const document = this.store.getResearchDocumentBySession(sessionId);
    if (!document) return false;
    const latestTranslation = this.store.getLatestResearchDocumentTranslationTask(document.id);
    if (latestTranslation && (latestTranslation.status === "queued" || latestTranslation.status === "running")) {
      return true;
    }
    if (document.currentSnapshotId) {
      const explanations = this.store.listResearchDocumentExplanations(document.id, document.currentSnapshotId);
      if (explanations.some((item) =>
        item.status === "queued" || item.status === "running"
        || item.expanding?.status === "queued" || item.expanding?.status === "running"
      )) {
        return true;
      }
    }
    return false;
  }

  abortSessionTasks(sessionId: string): void {
    const document = this.store.getResearchDocumentBySession(sessionId);
    if (!document) return;
    const latestTranslation = this.store.getLatestResearchDocumentTranslationTask(document.id);
    if (latestTranslation) {
      this.controllers.get(latestTranslation.id)?.abort(createAbortReason("user_cancel", "session deactivated"));
    }
    if (document.currentSnapshotId) {
      const explanations = this.store.listResearchDocumentExplanations(document.id, document.currentSnapshotId);
      for (const explanation of explanations) {
        this.pendingExplanationRerun.delete(explanation.id);
        this.controllers.get(explanation.id)?.abort(createAbortReason("user_cancel", "session deactivated"));
      }
    }
  }

  async shutdown(): Promise<void> {
    this.closed = true;
    this.pendingExplanationRerun.clear();
    for (const timer of this.explanationCleanupTimers.values()) clearTimeout(timer);
    this.explanationCleanupTimers.clear();
    for (const controller of this.controllers.values()) controller.abort(createAbortReason("server_shutdown", "service shutdown"));
    await Promise.allSettled(this.running.values());
  }

  async resumeTasks(): Promise<number> {
    this.activeResumes += 1;
    try {
    const translations = this.store.listRecoverableResearchDocumentTranslationTasks();
    const markers = this.store.listRecoverableResearchDocumentMarkerTasks();
    const explanations = this.store.listRecoverableResearchDocumentExplanations();
    const now = new Date().toISOString();
    for (const task of translations) {
      if (task.status === "running" && !this.running.has(task.id)) {
        await this.store.saveResearchDocumentTranslationTask({ ...task, status: "failed", retryable: true,
          error: { code: "service_restarted", message: "翻译随服务停止而中断，已保存进度，可以重试。" }, updatedAt: now, completedAt: now });
      } else if (task.status === "queued") this.scheduleTranslation(task.id);
    }
    for (const task of markers) {
      if (task.status === "running" && !this.running.has(task.id)) {
        await this.store.saveResearchDocumentMarkerTask({ ...task, status: "failed", retryable: true,
          error: { code: "service_restarted", message: "文档弱标记识别随服务停止而中断，可以重试。" }, updatedAt: now, completedAt: now });
      } else if (task.status === "queued") this.scheduleMarkers(task.id, task.documentId, task.snapshotId);
    }
    for (const record of explanations) {
      if (record.expanding?.status === "running" && !this.running.has(record.id)) {
        const rolledBack: ResearchDocumentExplanationRecord = {
          ...record,
          expanding: undefined,
          expansionError: { code: "service_restarted", message: "深度展开随服务停止而中断，已保留原紧凑解释，可重新展开。" },
          updatedAt: now,
        };
        const savePromise = this.store.saveResearchDocumentExplanation(rolledBack);
        this.pushExplanationEvent(record.id, { type: "failed", explanation: rolledBack, createdAt: now });
        await savePromise;
      } else if (record.expanding?.status === "queued" && !record.conceptNodeId) {
        this.scheduleExplanation(record.id);
      } else if (record.status === "running" && !this.running.has(record.id)) {
        const failed: ResearchDocumentExplanationRecord = { ...record, status: "failed", retryable: true,
          error: { code: "service_restarted", message: "解释随服务停止而中断，可以重试。" }, updatedAt: now, completedAt: now };
        const savePromise = this.store.saveResearchDocumentExplanation(failed);
        this.pushExplanationEvent(record.id, { type: "failed", explanation: failed, createdAt: now });
        await savePromise;
      } else if (record.status === "queued") this.scheduleExplanation(record.id);
    }
    return translations.length + markers.length + explanations.length;
    } finally {
      this.activeResumes -= 1;
    }
  }

  async create(input: {
    fileName: string;
    mimeType: import("@clew/capture-contracts").ResearchImportMimeType;
    bytes: Uint8Array;
    translationMode: ResearchDocumentTranslationMode;
    idempotencyKey: string;
    modelSelection?: ModelSelection;
    pdfPages?: ResearchPdfPageSelection;
  }): Promise<ResearchDocumentView> {
    if (!input.idempotencyKey.trim()) throw new ResearchValidationError("Idempotency-Key is required");
    if (input.translationMode !== "none" && input.translationMode !== "zh-CN") throw new ResearchValidationError("translationMode must be none or zh-CN");
    const previous = this.store.findResearchSessionByCreationKey(`${input.idempotencyKey}:session`);
    const existing = previous && this.store.getResearchDocumentBySession(previous.id);
    if (existing) return this.getView(existing.id);
    const translation = input.translationMode === "zh-CN" && this.options.translationRoute ? await this.options.translationRoute() : undefined;
    const session = await this.research.createSession(input.fileName, `${input.idempotencyKey}:session`, input.modelSelection);
    const accepted = await this.imports.createImport(
      session.id, input.fileName, input.mimeType, input.bytes, `${input.idempotencyKey}:import`,
      input.pdfPages ? { pdfPages: input.pdfPages } : {},
    );
    const root = this.store.getResearchNode(session.id);
    if (!root) throw new Error("Document session root is missing");
    const intent = translation ?? await this.research.resolveDirectChatExecutionIntent({
      ...DEFAULT_COMPOSER_PREFERENCES,
      ...(input.modelSelection ? { modelSelection: input.modelSelection } : {}),
    });
    const now = new Date().toISOString();
    const document: ResearchDocumentRecord = {
      id: randomUUID(), sessionId: session.id, rootNodeId: root.id,
      attachmentId: accepted.attachment.id, importTaskId: accepted.task.id,
      ...(input.pdfPages ? { pdfPages: input.pdfPages } : {}),
      translationMode: input.translationMode, translationModel: intent.model,
      ...(translation?.thinking ? { translationThinking: translation.thinking } : {}),
      translationGeneration: 0, status: "importing", createdAt: now, updatedAt: now,
    };
    await this.store.createResearchDocument(document);
    const latestAttachment = this.store.getResearchAttachment(accepted.attachment.id);
    if (latestAttachment?.contentSnapshotId) {
      const completed = this.store.getResearchContentSnapshot(latestAttachment.contentSnapshotId);
      if (completed) await this.handleImportCompleted(completed);
    } else {
      const latestTask = this.store.getResearchImportTask(accepted.task.id);
      if (latestTask && (latestTask.status === "failed" || latestTask.status === "cancelled")) {
        await this.handleImportTerminal(latestTask);
      }
    }
    return this.getView(document.id);
  }

  getView(id: string): ResearchDocumentView {
    const rawDocument = this.store.getResearchDocument(id) ?? this.store.getResearchDocumentBySession(id);
    if (!rawDocument) throw new ResearchNotFoundError("Document reading session not found");
    const session = this.store.getResearchSession(rawDocument.sessionId);
    if (!session || isTrashed(session)) throw new ResearchNotFoundError("Document reading session not found");
    const currentContent = rawDocument.currentSnapshotId ? this.store.getResearchContentSnapshot(rawDocument.currentSnapshotId) : undefined;
    const originalContent = rawDocument.originalSnapshotId ? this.store.getResearchContentSnapshot(rawDocument.originalSnapshotId) : undefined;
    const importTask = this.store.getResearchImportTask(rawDocument.importTaskId);
    const document: ResearchDocumentRecord =
      rawDocument.status === "importing" && !rawDocument.originalSnapshotId
      && importTask && (importTask.status === "failed" || importTask.status === "cancelled")
        ? {
            ...rawDocument,
            status: "failed",
            error: rawDocument.error ?? {
              code: importTask.error?.code ?? (importTask.status === "cancelled" ? "import_cancelled" : "import_failed"),
              message: importTask.error?.message ?? (importTask.status === "cancelled" ? "文档导入已取消。" : "文档解析失败，请重试或重新上传。"),
            },
          }
        : rawDocument;
    const translationTask = this.store.getLatestResearchDocumentTranslationTask(document.id);
    const markerTask = document.currentSnapshotId ? this.store.getResearchDocumentMarkerTask(document.id, document.currentSnapshotId) : undefined;
    const explanations = document.currentSnapshotId ? this.store.listResearchDocumentExplanations(document.id, document.currentSnapshotId) : [];
    const readingProgress = this.store.getResearchDocumentReadingProgress(document.id);
    return { document, currentContent, originalContent, importTask, translationTask, markerTask, explanations, readingProgress,
      canContinueTranslationWithLatestMethod: Boolean(this.options.provider?.translateBatch && translationTask?.status === "failed"
        && (translationTask.promptVersion !== BATCH_TRANSLATION_PROMPT_VERSION || translationTask.error?.code === "length_limit")
        && originalContent && session.status === "active") };
  }

  async handleImportCompleted(snapshot: ResearchContentSnapshotRecord): Promise<void> {
    const document = this.store.getResearchDocumentBySession(snapshot.sessionId);
    if (!document || document.attachmentId !== snapshot.attachmentId || document.originalSnapshotId) return;
    const now = new Date().toISOString();
    const original: ResearchDocumentRecord = {
      ...document, originalSnapshotId: snapshot.id,
      currentSnapshotId: snapshot.id,
      status: "ready", error: undefined, updatedAt: now,
    };
    await this.store.saveResearchDocument(original);
    if (document.translationMode === "zh-CN") {
      await this.startTranslation(original.id, { frozenModel: document.translationModel, thinking: document.translationThinking,
        idempotencyKey: `initial:${snapshot.id}` });
    } else {
      await this.enqueueMarkers(original.id, snapshot.id);
    }
  }

  async handleImportTerminal(task: ResearchImportTaskRecord): Promise<void> {
    if (task.status !== "failed" && task.status !== "cancelled") return;
    const document = this.store.getResearchDocumentBySession(task.sessionId);
    if (!document || document.importTaskId !== task.id || document.originalSnapshotId) return;
    const now = new Date().toISOString();
    await this.store.saveResearchDocument({
      ...document,
      status: "failed",
      error: {
        code: task.error?.code ?? (task.status === "cancelled" ? "import_cancelled" : "import_failed"),
        message: task.error?.message ?? (task.status === "cancelled" ? "文档导入已取消。" : "文档解析失败，请重试或重新上传。"),
      },
      updatedAt: now,
    });
  }

  async handleImportRetried(task: ResearchImportTaskRecord): Promise<void> {
    const document = this.store.getResearchDocumentBySession(task.sessionId);
    if (!document || document.importTaskId !== task.id || document.originalSnapshotId) return;
    if (document.status !== "failed") return;
    await this.store.saveResearchDocument({
      ...document,
      status: "importing",
      error: undefined,
      updatedAt: new Date().toISOString(),
    });
  }

  async startTranslation(documentId: string, options: { frozenModel?: DocumentTranslationModel; thinking?: ThinkingExecution; idempotencyKey?: string; retranslate?: boolean; continueFromTaskId?: string } = {}): Promise<ResearchDocumentTranslationTaskRecord> {
    const document = this.requireMutableDocument(documentId);
    if (!document.originalSnapshotId) throw new ResearchConflictError("Document parsing is not complete");
    const current = this.store.getLatestResearchDocumentTranslationTask(document.id);
    if (options.idempotencyKey) {
      const receipt = this.store.getResearchDocumentTranslationByKey(document.id, options.idempotencyKey);
      if (receipt) {
        if (options.continueFromTaskId && receipt.continuedFromTaskId !== options.continueFromTaskId) throw new ResearchConflictError("提交标识已用于其他翻译操作。", "idempotency_key_conflict");
        return receipt;
      }
    }
    if (options.continueFromTaskId && current?.continuedFromTaskId === options.continueFromTaskId) {
      if (options.idempotencyKey) this.store.rememberResearchDocumentTranslationKey(document.id, options.idempotencyKey, current.id);
      return current;
    }
    if (options.continueFromTaskId && (!current || current.id !== options.continueFromTaskId || current.status !== "failed"
      || current.sourceSnapshotId !== document.originalSnapshotId
      || (current.promptVersion === BATCH_TRANSLATION_PROMPT_VERSION && current.error?.code !== "length_limit")
      || !this.options.provider?.translateBatch || options.retranslate)) throw new ResearchConflictError("待续译任务已变化，请刷新文档后重试。");
    const continuing = options.continueFromTaskId ? current : undefined;
    if (current && !options.retranslate && !continuing) {
      if (options.idempotencyKey) this.store.rememberResearchDocumentTranslationKey(document.id, options.idempotencyKey, current.id);
      return current;
    }
    let continuingRoute: { model: DocumentTranslationModel; thinking?: ThinkingExecution } | undefined = continuing
      ? { model: continuing.model, thinking: continuing.thinking }
      : undefined;
    if (continuing && this.options.translationRoute) {
      const originalWasPlatform = this.research.isPlatformConnection(continuing.model.connectionId);
      const needsQuotaOrLengthReroute = continuing.error?.code === "quota_exhausted" || continuing.error?.code === "length_limit";
      const needsStaleRefresh = !needsQuotaOrLengthReroute && !this.research.isModelIntentCurrent(continuing.model);
      if (needsQuotaOrLengthReroute || needsStaleRefresh) {
        const candidate = await this.options.translationRoute().catch(() => undefined);
        const candidateIsPlatform = this.research.isPlatformConnection(candidate?.model.connectionId);
        if (continuing.error?.code === "quota_exhausted") {
          if (candidate?.model.connectionId && !candidateIsPlatform) {
            continuingRoute = candidate;
          }
        } else if (needsQuotaOrLengthReroute) {
          if (candidate && (originalWasPlatform || !candidateIsPlatform)) {
            continuingRoute = candidate;
          }
        } else if (candidate && originalWasPlatform === candidateIsPlatform) {
          continuingRoute = candidate;
        } else if (originalWasPlatform && this.options.translationRouteForSelection) {
          const replacement = this.research.findEnabledPlatformSelection({
            provider: continuing.model.provider,
            model: continuing.model.model,
          });
          if (replacement) {
            const fallback = await this.options.translationRouteForSelection(replacement).catch(() => undefined);
            if (fallback && this.research.isPlatformConnection(fallback.model.connectionId)) {
              continuingRoute = fallback;
            }
          }
        }
      }
    }
    const route = continuingRoute
      ?? (options.frozenModel ? { model: options.frozenModel, thinking: options.thinking } : this.options.translationRoute ? await this.options.translationRoute() : undefined);
    const model = route?.model ?? (await this.research.resolveDirectChatExecutionIntent(
      normalizeComposerPreferences(this.store.getResearchNode(document.rootNodeId)?.composerPreferences ?? DEFAULT_COMPOSER_PREFERENCES),
    )).model;
    const source = this.store.getResearchContentSnapshot(document.originalSnapshotId);
    if (!source) throw new ResearchConflictError("Original document snapshot is unavailable");
    const now = new Date().toISOString();
    const generation = document.translationGeneration + 1;
    const task: ResearchDocumentTranslationTaskRecord = {
      id: randomUUID(), documentId: document.id, sessionId: document.sessionId,
      sourceSnapshotId: source.id, generation, status: "queued", retryable: false, model,
      ...(route?.thinking ? { thinking: route.thinking } : {}),
      idempotencyKey: options.idempotencyKey ?? (options.retranslate || continuing ? randomUUID() : `translation:${source.id}`),
      ...(this.options.provider?.translateBatch ? { protocol: "batch-v4" as const, promptVersion: BATCH_TRANSLATION_PROMPT_VERSION,
        batchPlanVersion: 2, batches: planTranslationBatches(source.blocks) } : {}),
      completedBlockIds: [], translatedBlocks: [], glossary: [],
      progress: { completedBlocks: 0, totalBlocks: source.blocks.length },
      ...(continuing ? { continuedFromTaskId: continuing.id, completedBlockIds: [...continuing.completedBlockIds],
        translatedBlocks: structuredClone(continuing.translatedBlocks), glossary: structuredClone(continuing.glossary),
        ...(continuing.batchPlanVersion === 2 ? { translatedItems: structuredClone(continuing.translatedItems ?? []) } : {}),
        progress: { completedBlocks: continuing.completedBlockIds.length, totalBlocks: source.blocks.length } } : {}),
      createdAt: now, updatedAt: now,
    };
    const accepted = await this.store.createResearchDocumentTranslation(task, options.retranslate === true || Boolean(continuing));
    if (accepted.id === task.id && current) this.controllers.get(current.id)?.abort(createAbortReason("user_cancel", "translation superseded"));
    if ((this.options.autoRunSubmittedTasks ?? this.options.autoRunTasks) !== false) this.scheduleTranslation(accepted.id);
    return accepted;
  }

  async retryTranslation(taskId: string): Promise<ResearchDocumentTranslationTaskRecord> {
    const task = this.store.getResearchDocumentTranslationTask(taskId);
    if (!task) throw new ResearchNotFoundError("Document translation task not found");
    const document = this.requireMutableDocument(task.documentId);
    if (task.generation !== document.translationGeneration) throw new ResearchConflictError("Translation task was superseded");
    if (task.status !== "failed" || !task.retryable) throw new ResearchConflictError("Translation task is not retryable");
    let rerouted: { model: DocumentTranslationModel; thinking?: ThinkingExecution } | undefined;
    if (this.options.translationRoute) {
      if (task.error?.code === "quota_exhausted") {
        const candidate = await this.options.translationRoute().catch(() => undefined);
        if (candidate?.model.connectionId && !this.research.isPlatformConnection(candidate.model.connectionId)) {
          rerouted = candidate;
        }
      } else if (!this.research.isModelIntentCurrent(task.model)) {
        const candidate = await this.options.translationRoute().catch(() => undefined);
        const originalWasPlatform = this.research.isPlatformConnection(task.model.connectionId);
        const candidateIsPlatform = this.research.isPlatformConnection(candidate?.model.connectionId);
        if (candidate && originalWasPlatform === candidateIsPlatform) {
          rerouted = candidate;
        } else if (originalWasPlatform && this.options.translationRouteForSelection) {
          const replacement = this.research.findEnabledPlatformSelection({
            provider: task.model.provider,
            model: task.model.model,
          });
          if (replacement) {
            const fallback = await this.options.translationRouteForSelection(replacement).catch(() => undefined);
            if (fallback && this.research.isPlatformConnection(fallback.model.connectionId)) {
              rerouted = fallback;
            }
          }
        }
      }
    }
    const queued = {
      ...task,
      ...(rerouted ? { model: rerouted.model, thinking: rerouted.thinking } : {}),
      status: "queued" as const,
      retryable: false,
      error: undefined,
      startedAt: undefined,
      completedAt: undefined,
      updatedAt: new Date().toISOString(),
    };
    await this.store.saveResearchDocumentTranslationTask(queued);
    this.scheduleTranslation(task.id);
    return queued;
  }

  async cancelTranslation(taskId: string): Promise<ResearchDocumentTranslationTaskRecord> {
    const task = this.store.getResearchDocumentTranslationTask(taskId);
    if (!task) throw new ResearchNotFoundError("Document translation task not found");
    if (task.status !== "queued" && task.status !== "running") return task;
    const cancelled = { ...task, status: "cancelled" as const, retryable: false, updatedAt: new Date().toISOString(), completedAt: new Date().toISOString() };
    await this.store.saveResearchDocumentTranslationTask(cancelled);
    this.controllers.get(task.id)?.abort(createAbortReason("user_cancel", "translation cancelled"));
    return cancelled;
  }

  async retryMarkers(documentId: string): Promise<ResearchDocumentMarkerTaskRecord> {
    const document = this.requireMutableDocument(documentId);
    if (!document.currentSnapshotId) throw new ResearchConflictError("Document body is unavailable");
    const task = this.store.getResearchDocumentMarkerTask(document.id, document.currentSnapshotId);
    if (!task) {
      await this.enqueueMarkers(document.id, document.currentSnapshotId);
      return this.store.getResearchDocumentMarkerTask(document.id, document.currentSnapshotId)!;
    }
    if (task.status !== "failed" || !task.retryable) throw new ResearchConflictError("Document marker task is not retryable");
    const queued = { ...task, id: randomUUID(), status: "queued" as const, retryable: false,
      ...(this.options.markerModelRoute ? { modelRoute: this.options.markerModelRoute() ?? null } : {}),
      markers: [], error: undefined, startedAt: undefined, completedAt: undefined, updatedAt: new Date().toISOString() };
    await this.store.saveResearchDocumentMarkerTask(queued);
    this.scheduleMarkers(queued.id, queued.documentId, queued.snapshotId);
    return queued;
  }

  async saveProgress(documentId: string, input: Omit<ResearchDocumentReadingProgress, "documentId" | "sessionId" | "updatedAt">): Promise<ResearchDocumentReadingProgress> {
    const document = this.store.getResearchDocument(documentId) ?? this.store.getResearchDocumentBySession(documentId);
    if (!document) throw new ResearchNotFoundError("Document reading session not found");
    if (!this.store.getResearchContentSnapshot(input.snapshotId) || input.snapshotId !== document.currentSnapshotId) {
      throw new ResearchConflictError("Reading progress must reference the current document body", "selection_source_changed");
    }
    const progress: ResearchDocumentReadingProgress = { ...input, documentId: document.id, sessionId: document.sessionId, updatedAt: new Date().toISOString() };
    await this.store.saveResearchDocumentReadingProgress(progress);
    return progress;
  }

  async startExplanation(documentId: string, selectionId: string): Promise<ResearchDocumentExplanationRecord> {
    const document = this.requireMutableDocument(documentId);
    const selection = this.store.getResearchSelection(selectionId);
    const snapshot = document.currentSnapshotId ? this.store.getResearchContentSnapshot(document.currentSnapshotId) : undefined;
    if (!selection || !snapshot || selection.sessionId !== document.sessionId || selection.status !== "active"
      || selection.anchor.kind !== "snapshot" || selection.anchor.contentSnapshotId !== snapshot.id
      || (selection.nodeId ?? selection.sessionId) !== document.rootNodeId) {
      throw new ResearchValidationError("Selection must belong to the current saved document body");
    }
    const baseMarker = markerFromSelection(selection, snapshot);
    const markerKey = documentMarkerKey(snapshot.id, baseMarker);
    const existing = this.store.findResearchDocumentExplanation(document.id, markerKey);
    if (existing) return existing;
    const extractedMarker = this.store.getResearchDocumentMarkerTask(document.id, snapshot.id)?.markers
      ?.find((candidate) => documentMarkerKey(snapshot.id, candidate) === markerKey);
    const marker: TermMarker = extractedMarker
      ? { ...extractedMarker, ...baseMarker, category: extractedMarker.category }
      : baseMarker;
    const mode = resolveExplanationMode(this.options.markerPreferences?.());
    const savedRootPreferences = normalizeComposerPreferences(this.store.getResearchNode(document.rootNodeId)?.composerPreferences ?? DEFAULT_COMPOSER_PREFERENCES);
    const replacedSelection = this.research.fallbackDeletedPlatformSelection(savedRootPreferences.modelSelection);
    const rootPreferences = replacedSelection && replacedSelection !== savedRootPreferences.modelSelection
      ? { ...savedRootPreferences, modelSelection: replacedSelection }
      : savedRootPreferences;
    const intent = await this.research.resolveExplanationExecutionIntent(rootPreferences, mode);
    const now = new Date().toISOString();
    const record: ResearchDocumentExplanationRecord = {
      id: randomUUID(), documentId: document.id, sessionId: document.sessionId, nodeId: document.rootNodeId,
      snapshotId: snapshot.id, selectionId: selection.id, markerKey, marker,
      mode,
      status: "queued", content: "", retryable: false, model: intent.model, executionIntent: intent,
      createdAt: now, updatedAt: now,
    };
    const accepted = await this.store.saveResearchDocumentExplanation(record);
    if (accepted.id === record.id) {
      this.resetExplanationEvents(record.id);
      this.pushExplanationEvent(record.id, { type: "snapshot", explanation: accepted, createdAt: now });
      this.scheduleExplanation(record.id);
    }
    return accepted;
  }

  getExplanation(id: string): ResearchDocumentExplanationRecord {
    const record = this.store.getResearchDocumentExplanation(id);
    if (!record) throw new ResearchNotFoundError("Document explanation not found");
    const session = this.store.getResearchSession(record.sessionId);
    if (!session || isTrashed(session)) throw new ResearchNotFoundError("Document explanation not found");
    return record;
  }

  getExplanationSnapshot(id: string): Extract<ResearchDocumentExplanationEvent, { type: "snapshot" }> {
    const stored = this.getExplanation(id);
    const active = this.activeToolLabels.get(stored.id);
    let explanation = stored;
    if (active) {
      if (active.target === "expanding" && stored.expanding?.status === "running") {
        explanation = { ...stored, expanding: { ...stored.expanding, activeToolLabel: active.label } };
      } else if (active.target === "primary" && stored.status === "running") {
        explanation = { ...stored, activeToolLabel: active.label };
      }
    }
    const snapshotSeq = this.explanationEvents.get(id)?.seq ?? 0;
    return { type: "snapshot", snapshotSeq, explanation, createdAt: new Date().toISOString() };
  }

  getExplanationEvents(id: string, afterId = 0): ResearchDocumentExplanationEvent[] {
    this.getExplanation(id);
    const bucket = this.explanationEvents.get(id);
    if (!bucket) return [];
    return bucket.events.filter((event) => (event.id ?? 0) > afterId);
  }

  waitForExplanationEvent(id: string, timeoutMs: number, signal?: AbortSignal): Promise<void> {
    return this.research.waitForTaskEvent(this.explanationEventKey(id), timeoutMs, signal);
  }

  async expandExplanation(id: string): Promise<ResearchDocumentExplanationRecord> {
    const current = this.getExplanation(id);
    const document = this.requireMutableDocument(current.documentId);
    if (current.conceptNodeId) {
      throw new ResearchConflictError("已创建子节点，不支持再在弹窗中深度展开。", "already_grown");
    }
    if (current.expanding?.status === "queued" || current.expanding?.status === "running") {
      if (current.expanding.status === "queued") this.scheduleExplanation(current.id);
      return current;
    }
    if (current.status !== "completed" || !current.content.trim()) {
      throw new ResearchConflictError("解释尚未完成，暂不支持深度展开。", "expansion_not_ready");
    }
    if ((current.mode ?? "compact") === "detailed") return current;
    const recovered = (current.expansionError?.code === "quota_exhausted" || current.completionMetadata?.quotaStopped === true)
      ? await this.research.resolveQuotaRecoveryPreferences(document.rootNodeId)
      : undefined;
    const savedRootPreferences = normalizeComposerPreferences(
      recovered ?? this.store.getResearchNode(document.rootNodeId)?.composerPreferences ?? DEFAULT_COMPOSER_PREFERENCES,
    );
    const replacedSelection = this.research.fallbackDeletedPlatformSelection(savedRootPreferences.modelSelection);
    const rootPreferences = replacedSelection && replacedSelection !== savedRootPreferences.modelSelection
      ? { ...savedRootPreferences, modelSelection: replacedSelection }
      : savedRootPreferences;
    const intent = await this.research.resolveExplanationExecutionIntent(rootPreferences, "detailed");
    const now = new Date().toISOString();
    const queued: ResearchDocumentExplanationRecord = {
      ...current,
      mode: current.mode ?? "compact",
      expanding: {
        status: "queued",
        content: "",
        executionIntent: intent,
        provider: intent.model.provider,
        model: intent.model.model,
        updatedAt: now,
      },
      expansionError: undefined,
      updatedAt: now,
    };
    const savePromise = this.store.saveResearchDocumentExplanation(queued);
    this.resetExplanationEvents(id);
    this.pushExplanationEvent(id, { type: "snapshot", explanation: queued, createdAt: now });
    this.scheduleExplanation(id);
    await savePromise;
    return queued;
  }

  async retryExplanation(id: string): Promise<ResearchDocumentExplanationRecord> {
    const record = this.getExplanation(id);
    const document = this.requireMutableDocument(record.documentId);
    if (record.status !== "failed" || !record.retryable) throw new ResearchConflictError("Document explanation is not retryable");
    let reroutedIntent: ResearchExecutionIntent | undefined;
    if (record.error?.code === "quota_exhausted") {
      const recovered = await this.research.resolveQuotaRecoveryPreferences(document.rootNodeId);
      if (recovered) {
        const resolved = await this.research.resolveExplanationExecutionIntent(
          normalizeComposerPreferences(recovered),
          record.mode ?? "compact",
          { omitPersonalization: true, omitVisualization: true },
        );
        reroutedIntent = this.research.mergeFrozenIntentFieldsOnRecovery(resolved, record.executionIntent);
      }
    }
    if (!reroutedIntent && record.executionIntent) {
      reroutedIntent = await this.research.refreshStaleModelIntent(record.executionIntent, (prefs) =>
        this.research.resolveExplanationExecutionIntent(
          normalizeComposerPreferences(prefs),
          record.mode ?? "compact",
          { omitPersonalization: true, omitVisualization: true },
        ),
      );
    }
    const now = new Date().toISOString();
    const queued: ResearchDocumentExplanationRecord = {
      ...record,
      ...(reroutedIntent ? { model: reroutedIntent.model, executionIntent: reroutedIntent } : {}),
      status: "queued",
      retryable: false,
      error: undefined,
      content: "",
      reasoning: undefined,
      expanding: undefined,
      expansionError: undefined,
      processSteps: undefined,
      executionId: undefined,
      startedAt: undefined,
      completedAt: undefined,
      updatedAt: now,
    };
    const savePromise = this.store.saveResearchDocumentExplanation(queued);
    this.resetExplanationEvents(id);
    this.pushExplanationEvent(id, { type: "snapshot", explanation: queued, createdAt: now });
    this.scheduleExplanation(id);
    await savePromise;
    return queued;
  }

  async growExplanation(id: string, idempotencyKey: string) {
    const explanation = this.getExplanation(id);
    const document = this.requireMutableDocument(explanation.documentId);
    if (explanation.expanding?.status === "queued" || explanation.expanding?.status === "running") {
      throw new ResearchConflictError("深度展开进行中，请等待完成后再创建子节点。", "expansion_in_progress");
    }
    if (explanation.status !== "completed" || !explanation.content.trim()) throw new ResearchConflictError("Document explanation is not complete");
    const existing = explanation.conceptNodeId ? this.store.getResearchNode(explanation.conceptNodeId) : undefined;
    if (existing) return existing;
    const parent = this.store.getResearchNode(document.rootNodeId);
    const selection = this.store.getResearchSelection(explanation.selectionId);
    const session = this.store.getResearchSession(document.sessionId);
    if (!parent || !selection || !session) throw new ResearchConflictError("Document explanation source is unavailable");
    const now = new Date().toISOString();
    const node: ResearchNodeRecord = {
      id: randomUUID(), sessionId: session.id, parentNodeId: parent.id, originSelectionId: selection.id,
      displayName: explanation.marker.canonicalName ?? explanation.marker.text,
      termConcept: { name: explanation.marker.canonicalName ?? explanation.marker.text, category: explanation.marker.category, markerKind: explanation.marker.markerKind ?? "concept" },
      composerPreferences: normalizeComposerPreferences(parent.composerPreferences ?? DEFAULT_COMPOSER_PREFERENCES),
      status: "active", createdAt: now, updatedAt: now,
    };
    const inputMessage: ResearchMessageRecord = {
      id: randomUUID(), sessionId: session.id, nodeId: node.id, role: "user",
      content: selectionExplanationQuestion(selection.text), status: "completed", contextEligible: false,
      termPreviewId: explanation.id, createdAt: now, updatedAt: now,
    };
    const outputMessage: ResearchMessageRecord = {
      id: randomUUID(), sessionId: session.id, nodeId: node.id, role: "assistant",
      content: explanation.content, status: "completed", termPreviewId: explanation.id, createdAt: now, updatedAt: now,
    };
    if (explanation.webSearch?.bodyVersionId === researchBodyVersionId(explanation.id, explanation.content)) {
      outputMessage.webSearch = { ...explanation.webSearch, bodyVersionId: researchBodyVersionId(outputMessage.id, outputMessage.content) };
    }
    const task: ResearchTaskRecord = {
      id: explanation.id, sessionId: session.id, nodeId: node.id, inputMessageId: inputMessage.id,
      outputMessageId: outputMessage.id, idempotencyKey, status: "completed", retryable: false,
      generationAttempt: 1, provider: explanation.model.provider, model: explanation.model.model,
      executionIntent: explanation.executionIntent, completionMetadata: explanation.completionMetadata,
      webSearchMode: explanation.executionIntent?.webSearch.mode,
      promptVersion: DOCUMENT_EXPLANATION_PROMPT_VERSION, createdAt: now, updatedAt: now, completedAt: now,
    };
    const accepted = await this.store.createResearchChildNode(parent, node, selection, inputMessage, outputMessage, task);
    await this.store.saveResearchDocumentExplanation({ ...explanation, conceptNodeId: accepted.node.id, updatedAt: new Date().toISOString() });
    await this.options.onExplanationGrown?.(accepted.task).catch(() => undefined);
    return accepted.node;
  }

  private scheduleTranslation(id: string): void {
    if (this.closed || this.running.has(id)) return;
    const run = this.processTranslation(id).finally(() => this.running.delete(id));
    this.running.set(id, run);
  }

  private async processTranslation(id: string): Promise<void> {
    const queued = this.store.getResearchDocumentTranslationTask(id);
    if (!queued || queued.status !== "queued") return;
    const provider = this.options.provider;
    if (!provider) return this.failTranslation(queued, "model_not_configured", "当前账号没有可用的聊天模型，原文仍可阅读。", false);
    const document = this.store.getResearchDocument(queued.documentId);
    const source = this.store.getResearchContentSnapshot(queued.sourceSnapshotId);
    if (!document || !source) return this.failTranslation(queued, "source_unavailable", "原始文档快照已不可用。", false);
    const running: ResearchDocumentTranslationTaskRecord = { ...queued, status: "running", retryable: false, error: undefined, startedAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
    await this.store.saveResearchDocumentTranslationTask(running);
    const controller = new AbortController();
    this.controllers.set(id, controller);
    let current = running;
    try {
      if (current.protocol === "batch-v4") {
        current = await this.processTranslationBatches(current, source, controller.signal);
      } else {
      for (let index = 0; index < source.blocks.length; index++) {
        const block = source.blocks[index]!;
        if (current.completedBlockIds.includes(block.id)) continue;
        if (!this.translationClaimIsCurrent(current)) return void await this.settleInvalidTranslationClaim(current);
        const translated = preserveTranslationBlock(block) ? { text: block.text }
          : await provider.translate({ taskId: current.id, model: current.model, block,
              previous: source.blocks[index - 1], next: source.blocks[index + 1],
              glossary: documentTranslationRelevantGlossary(current.glossary, block,
                source.blocks[index - 1], source.blocks[index + 1]), signal: controller.signal });
        if (!this.translationClaimIsCurrent(current)) return void await this.settleInvalidTranslationClaim(current);
        validatePreservedNumbers(block.text, translated.text);
        const nextBlock: ResearchContentBlock = { ...block, text: translated.text };
        const translatedBlocks = [...current.translatedBlocks.filter(candidate => candidate.id !== block.id), nextBlock]
          .sort((a, b) => a.ordinal - b.ordinal);
        const glossary = mergeGlossary(current.glossary, translated.glossary ?? []);
        current = { ...current, translatedBlocks, glossary, completedBlockIds: [...current.completedBlockIds, block.id],
          progress: { completedBlocks: current.completedBlockIds.length + 1, totalBlocks: source.blocks.length }, updatedAt: new Date().toISOString() };
        await this.store.saveResearchDocumentTranslationTask(current);
      }
      }
      if (!this.translationClaimIsCurrent(current)) return void await this.settleInvalidTranslationClaim(current);
      try { await this.imports.validateResources(source); }
      catch { throw Object.assign(new Error("Document resources are unavailable"), { code: "source_unavailable" }); }
      if (!this.translationClaimIsCurrent(current)) return void await this.settleInvalidTranslationClaim(current);
      const now = new Date().toISOString();
      const snapshot: ResearchContentSnapshotRecord = {
        ...source, id: randomUUID(), blocks: current.translatedBlocks, createdAt: now,
        documentVersion: { documentId: document.id, kind: "translation", generation: current.generation,
          language: "zh-CN", sourceSnapshotId: source.id },
      };
      const latestDocument = this.store.getResearchDocument(document.id);
      const latestTask = this.store.getResearchDocumentTranslationTask(current.id);
      if (!latestDocument || latestDocument.translationGeneration !== current.generation || latestTask?.status !== "running") return;
      const published = await this.store.publishResearchDocumentTranslation(snapshot,
        { ...latestDocument, currentSnapshotId: snapshot.id, status: "ready", error: undefined, updatedAt: now },
        { ...latestTask, status: "completed", retryable: false, targetSnapshotId: snapshot.id,
          progress: { completedBlocks: source.blocks.length, totalBlocks: source.blocks.length }, updatedAt: now, completedAt: now });
      if (published) await this.enqueueMarkers(document.id, snapshot.id);
    } catch (error) {
      const task = this.store.getResearchDocumentTranslationTask(id);
      if (!task || task.status === "cancelled" || task.status === "superseded") return;
      const failure = translationFailure(error, this.closed);
      await this.failTranslation(task, failure.code, failure.message, failure.retryable);
    } finally {
      this.controllers.delete(id);
    }
  }

  private async processTranslationBatches(task: ResearchDocumentTranslationTaskRecord, source: ResearchContentSnapshotRecord, signal: AbortSignal): Promise<ResearchDocumentTranslationTaskRecord> {
    const translate = this.options.provider?.translateBatch;
    if (!translate || !task.batches || !task.promptVersion || !BATCH_TRANSLATION_PROMPTS[task.promptVersion] || ![1, 2].includes(task.batchPlanVersion ?? 0)) throw new Error("Translation protocol is unavailable");
    let current = task;
    const unitsByBlock = new Map(source.blocks.map(block => [block.id, translationUnits(block, task.batchPlanVersion)]));
    const unitBlocks = [...unitsByBlock.values()].flat();
    const unitsById = new Map(unitBlocks.map(block => [block.id, block]));
    const sourceIndices = new Map(unitBlocks.map((block, index) => [block.id, index]));
    const protectLiterals = task.promptVersion === "document-translation-zh-v4.3";
    const save = async (additions: ResearchContentBlock[], glossary = current.glossary, translatedItems = current.translatedItems) => {
      if (!this.translationClaimIsCurrent(current)) throw new Error("Translation claim expired");
      const translated = new Map(current.translatedBlocks.map(block => [block.id, block]));
      additions.forEach(block => translated.set(block.id, block));
      current = { ...current, glossary, ...(translatedItems ? { translatedItems } : {}), translatedBlocks: source.blocks.flatMap(block => translated.has(block.id) ? [translated.get(block.id)!] : []),
        completedBlockIds: source.blocks.filter(block => translated.has(block.id)).map(block => block.id),
        progress: { completedBlocks: translated.size, totalBlocks: source.blocks.length }, updatedAt: new Date().toISOString() };
      await this.store.saveResearchDocumentTranslationTask(current);
    };
    await save(source.blocks.filter(block => preserveTranslationBlock(block) && !current.completedBlockIds.includes(block.id)));
    for (let index = 0; index < current.batches!.length; index++) {
      if (!this.translationClaimIsCurrent(current) || signal.aborted) throw new Error("Translation claim expired");
      const batch = current.batches![index];
      const pending = new Set(batch.blockIds.filter(id => !current.completedBlockIds.includes(id)));
      if (!pending.size) continue;
      const completedItems = new Set([...(current.translatedItems ?? []).map(item => item.id), ...current.completedBlockIds.flatMap(id => unitsByBlock.get(id)!.map(unit => unit.id))]);
      const expandedBatch = { ...batch, blockIds: batch.blockIds.flatMap(id => unitsByBlock.get(id)!.map(unit => unit.id)), contextBlockIds: batch.contextBlockIds.flatMap(id => unitsByBlock.get(id)!.map(unit => unit.id)) };
      const pendingItems = new Set(expandedBatch.blockIds.filter(id => !completedItems.has(id)));
      const items = translationBatchItems(expandedBatch, unitBlocks, completedItems);
      const rawContext = items.map(item => item.text).join("\n");
      const retryCount = batch.attempts ?? 0;
      // A retry keeps the frozen prompt and source. Restate exact source literals
      // only for pending items, so a model can correct numeric normalization.
      const issues = new Map(current.validationIssues?.map(issue => [issue.id, issue.reason]));
      const wireItems: TranslationBatchItem[] = protectLiterals ? items.map(item => ({ ...protectTranslationItem(item, sourceIndices.get(item.id)!),
        ...(issues.has(item.id) && !item.readOnly ? { correction: issues.get(item.id) } : {}) })) : retryCount ? items.map(item => item.readOnly ? item : { ...item,
        requiredExactLiterals: [...(item.text.match(/(?:\d[\d,.]*\d|\d)/g) ?? []), ...(item.text.match(/\$\$[\s\S]*?\$\$|\$[^$\n]+\$|`[^`]+`/g) ?? [])],
      }) : items;
      const wireById = new Map(wireItems.map(item => [item.id, item]));
      current = { ...current, batches: current.batches!.map(item => item.id === batch.id ? { ...item, attempts: retryCount + 1 } : item) };
      await this.store.saveResearchDocumentTranslationTask(current);
      let lengthLimited = false;
      try {
        const result = await translate({ taskId: current.id, batchId: batch.id, retryCount, promptVersion: current.promptVersion!, model: current.model, thinking: current.thinking,
          items: wireItems, glossary: filterRelevantGlossary(current.glossary, rawContext), signal });
        lengthLimited = result.lengthLimited === true;
        const output = result.output as { items?: unknown; glossary?: unknown } | undefined;
        if (!output || !Array.isArray(output.items)) throw new TranslationResponseError("invalid_response", "模型返回的翻译格式无法读取，本次未保存不完整译文。已完成的内容仍保留，可继续未完成翻译。");
        const counts = new Map<string, number>();
        for (const item of output.items) if (item && typeof item.id === "string") counts.set(item.id, (counts.get(item.id) ?? 0) + 1);
        const returnedById = new Map(output.items.filter(item => item && typeof item.id === "string").map(item => [item.id, item]));
        const valid: ResearchContentBlock[] = [];
        const validationIssues: DocumentTranslationIssue[] = [];
        for (const id of pendingItems) {
          const item = returnedById.get(id);
          if (!item) { validationIssues.push({ id, reason: "missing_item" }); continue; }
          if (counts.get(id) !== 1) { validationIssues.push({ id, reason: "duplicate_id" }); continue; }
          if (typeof item.text !== "string" || !item.text.trim()) { validationIssues.push({ id, reason: "empty_text" }); continue; }
          const block = unitsById.get(id)!;
          try {
            const text = protectLiterals ? restoreTranslationItem(wireById.get(id)!, item.text) : item.text;
            validatePreservedNumbers(block.text, text, true);
            const tokens = [...new Set(block.images?.flatMap(image => image.inlineToken ? [image.inlineToken] : []) ?? [])];
            if (tokens.some(token => block.text.split(token).length !== text.split(token).length)) throw new TranslationLiteralError("image_changed");
            valid.push({ ...block, text });
          } catch (error) {
            if (!(error instanceof TranslationLiteralError)) throw error;
            validationIssues.push({ id, reason: error.reason });
          }
        }
        const glossary = Array.isArray(output.glossary) ? output.glossary.filter((entry): entry is { source: string; translation: string } =>
          entry && typeof entry.source === "string" && typeof entry.translation === "string" && valid.some(block =>
            glossaryTermMatches(unitsById.get(block.id)!.text, entry.source) && block.text.includes(entry.translation))) : [];
        const translatedItems = new Map((current.translatedItems ?? []).map(item => [item.id, item.text]));
        valid.forEach(item => translatedItems.set(item.id, item.text));
        const completedBlocks = source.blocks.flatMap(block => {
          if (!pending.has(block.id)) return [];
          const units = unitsByBlock.get(block.id)!;
          if (!units.every(unit => translatedItems.has(unit.id))) return [];
          const text = units.length > 1
            ? joinTranslatedUnits(units.map(unit => translatedItems.get(unit.id)!))
            : translatedItems.get(units[0]!.id)!.trim();
          return [{ ...block, text }];
        });
        current = { ...current, validationIssues };
        await save(completedBlocks, mergeGlossary(current.glossary, glossary), [...translatedItems].map(([id, text]) => ({ id, text })));
        completedBlocks.forEach(block => pending.delete(block.id));
        if (!pending.size) continue;
        if (!lengthLimited) {
          // A changed corrective request or newly confirmed items justify continuing.
          // Identical failures with no progress must not produce an unbounded paid loop.
          const correctedRequest = protectLiterals ? wireItems.some(item => item.correction) : retryCount > 0;
          if (valid.length || !correctedRequest) { index--; continue; }
          throw new TranslationResponseError("validation_failed", translationValidationMessage(validationIssues));
        }
      } catch (error) {
        if (!isTranslationLengthError(error) && !lengthLimited) throw error;
      }
      if (!this.translationClaimIsCurrent(current) || signal.aborted) throw new Error("Translation claim expired");
      const parts = splitTranslationBatch({ ...batch, attempts: retryCount + 1 }, source.blocks, pending);
      current = { ...current, batches: [...current.batches!.slice(0, index), ...parts, ...current.batches!.slice(index + 1)] };
      await this.store.saveResearchDocumentTranslationTask(current);
      index--;
    }
    if (current.completedBlockIds.length !== source.blocks.length) throw new Error("Translation is incomplete");
    return current;
  }

  private translationClaimIsCurrent(task: ResearchDocumentTranslationTaskRecord): boolean {
    const current = this.store.getResearchDocumentTranslationTask(task.id);
    const document = this.store.getResearchDocument(task.documentId);
    const session = document ? this.store.getResearchSession(document.sessionId) : undefined;
    return current?.status === "running" && current.generation === task.generation
      && document?.translationGeneration === task.generation && session?.status === "active" && !isTrashed(session);
  }

  private async settleInvalidTranslationClaim(task: ResearchDocumentTranslationTaskRecord): Promise<void> {
    const current = this.store.getResearchDocumentTranslationTask(task.id);
    const document = this.store.getResearchDocument(task.documentId);
    const session = document ? this.store.getResearchSession(document.sessionId) : undefined;
    if (current?.status !== "running") return;
    if (!session || session.status !== "active" || isTrashed(session)) {
      const now = new Date().toISOString();
      await this.store.saveResearchDocumentTranslationTask({ ...current, status: "cancelled", retryable: false,
        updatedAt: now, completedAt: now });
    }
  }

  private async failTranslation(task: ResearchDocumentTranslationTaskRecord, code: NonNullable<ResearchDocumentTranslationTaskRecord["error"]>["code"], message: string, retryable: boolean): Promise<void> {
    const now = new Date().toISOString();
    await this.store.saveResearchDocumentTranslationTask({ ...task, status: "failed", retryable, error: { code, message }, updatedAt: now, completedAt: now });
  }

  private async enqueueMarkers(documentId: string, snapshotId: string): Promise<void> {
    const document = this.store.getResearchDocument(documentId);
    const snapshot = this.store.getResearchContentSnapshot(snapshotId);
    if (!document || !snapshot) return;
    const now = new Date().toISOString();
    const task: ResearchDocumentMarkerTaskRecord = {
      id: randomUUID(), documentId, sessionId: document.sessionId, nodeId: document.rootNodeId,
      snapshotId, status: "queued", retryable: false,
      modelRoute: this.options.markerModelRoute?.() ?? null,
      markerPreferences: structuredClone(this.options.markerPreferences?.() ?? DEFAULT_WEAK_MARKERS),
      markers: [], createdAt: now, updatedAt: now,
    };
    await this.store.saveResearchDocumentMarkerTask(task);
    if ((this.options.autoRunSubmittedTasks ?? this.options.autoRunTasks) !== false) this.scheduleMarkers(task.id, documentId, snapshotId);
  }

  private scheduleMarkers(id: string, documentId: string, snapshotId: string): void {
    if (this.closed || this.running.has(id)) return;
    const run = this.processMarkers(id, documentId, snapshotId).finally(() => this.running.delete(id));
    this.running.set(id, run);
  }

  private async processMarkers(id: string, documentId: string, snapshotId: string): Promise<void> {
    const task = this.store.getResearchDocumentMarkerTask(documentId, snapshotId);
    const snapshot = this.store.getResearchContentSnapshot(snapshotId);
    const provider = this.options.provider;
    if (!task || task.id !== id || task.status !== "queued" || !snapshot) return;
    const document = this.store.getResearchDocument(documentId);
    const session = document ? this.store.getResearchSession(document.sessionId) : undefined;
    if (!document || !session || session.status !== "active" || isTrashed(session) || document.currentSnapshotId !== snapshotId) return;
    const running = { ...task, status: "running" as const, startedAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
    await this.store.saveResearchDocumentMarkerTask(running);
    if (!provider || task.modelRoute === null) {
      await this.store.saveResearchDocumentMarkerTask({ ...running, status: "failed", retryable: false,
        error: { code: "model_not_configured", message: "尚未配置可用的抽取模型；正文与问答不受影响。" }, updatedAt: new Date().toISOString(), completedAt: new Date().toISOString() });
      return;
    }
    const collected = new Map<string, TermMarker>();
    try {
      const batches = planDocumentMarkerBatches(snapshot.blocks);
      for (const batch of batches) {
        if (this.closed) return;
        const activeDoc = this.store.getResearchDocument(documentId);
        const activeSession = activeDoc ? this.store.getResearchSession(activeDoc.sessionId) : undefined;
        if (!activeDoc || !activeSession || activeSession.status !== "active" || isTrashed(activeSession)
          || activeDoc.currentSnapshotId !== snapshotId) {
          await this.store.saveResearchDocumentMarkerTask({ ...running, status: "failed", retryable: false,
            error: { code: "provider_error", message: "会话已关闭，弱标记识别没有写入正文版本。" },
            updatedAt: new Date().toISOString(), completedAt: new Date().toISOString() });
          return;
        }
        const raw = await provider.extractMarkers({ taskId: task.id, modelRoute: task.modelRoute,
          blocks: batch.map(block => ({ ordinal: block.ordinal, text: block.text })) });
        const batchMarkers = validateDocumentMarkers(snapshot, raw, task.markerPreferences, new Set(batch.map(block => block.ordinal)));
        for (const marker of batchMarkers) {
          const key = `${marker.blockOrdinal}:${marker.startOffset}:${marker.endOffset}`;
          if (!collected.has(key)) collected.set(key, marker);
        }
      }
      const markers = [...collected.values()].sort((a, b) => a.blockOrdinal - b.blockOrdinal || a.startOffset - b.startOffset);
      const current = this.store.getResearchDocument(documentId);
      const currentSession = current ? this.store.getResearchSession(current.sessionId) : undefined;
      if (!current || !currentSession || currentSession.status !== "active" || isTrashed(currentSession)
        || current.currentSnapshotId !== snapshotId) {
        await this.store.saveResearchDocumentMarkerTask({ ...running, status: "failed", retryable: false,
          error: { code: "provider_error", message: "会话已关闭，弱标记识别没有写入正文版本。" },
          updatedAt: new Date().toISOString(), completedAt: new Date().toISOString() });
        return;
      }
      await this.store.saveResearchDocumentMarkerTask({ ...running, status: "completed", retryable: false, markers,
        provider: task.modelRoute?.provider, model: task.modelRoute?.model, error: undefined,
        updatedAt: new Date().toISOString(), completedAt: new Date().toISOString() });
    } catch (error) {
      if (isBackgroundQuotaSkippedError(error)) {
        const current = this.store.getResearchDocument(documentId);
        const currentSession = current ? this.store.getResearchSession(current.sessionId) : undefined;
        if (!current || !currentSession || currentSession.status !== "active" || isTrashed(currentSession)
          || current.currentSnapshotId !== snapshotId) {
          return;
        }
        const now = new Date().toISOString();
        const partialMarkers = [...collected.values()].sort((a, b) => a.blockOrdinal - b.blockOrdinal || a.startOffset - b.startOffset);
        await this.store.saveResearchDocumentMarkerTask({
          ...running,
          status: "completed",
          retryable: false,
          markers: partialMarkers,
          error: undefined,
          updatedAt: now,
          completedAt: now,
        });
        return;
      }
      const failure = classifyTermMarkerFailure(error);
      await this.store.saveResearchDocumentMarkerTask({ ...running, status: "failed", retryable: failure.code !== "model_not_configured",
        error: { code: failure.code, message: failure.code === "provider_error" ? "文档弱标记识别失败；正文与问答不受影响。" : failure.message },
        updatedAt: new Date().toISOString(), completedAt: new Date().toISOString() });
    }
  }

  private explanationEventKey(id: string): string {
    return `doc-explanation:${id}`;
  }

  private clearExplanationCleanupTimer(id: string): void {
    const timer = this.explanationCleanupTimers.get(id);
    if (timer) {
      clearTimeout(timer);
      this.explanationCleanupTimers.delete(id);
    }
  }

  private scheduleExplanationCleanup(id: string): void {
    this.clearExplanationCleanupTimer(id);
    if (this.closed) return;
    const ttlMs = Math.max(0, this.options.explanationEventsTtlMs ?? DEFAULT_EXPLANATION_EVENTS_TTL_MS);
    const timer = setTimeout(() => {
      if (this.explanationCleanupTimers.get(id) === timer) {
        this.explanationCleanupTimers.delete(id);
        this.explanationEvents.delete(id);
      }
    }, ttlMs);
    timer.unref?.();
    this.explanationCleanupTimers.set(id, timer);
  }

  private resetExplanationEvents(id: string): void {
    this.clearExplanationCleanupTimer(id);
    const existing = this.explanationEvents.get(id);
    if (existing) {
      // 清空历史事件列表但保留单调递增 seq，防止重连或 retry/expand 时向已持有更大 cursor 的客户端回退 seq。
      this.explanationEvents.set(id, { seq: existing.seq, events: [] });
    }
  }

  private pushExplanationEvent(
    id: string,
    payload:
      | { type: "snapshot"; explanation: ResearchDocumentExplanationRecord; createdAt?: string }
      | { type: "reset_body" | "completed" | "failed"; explanation: ResearchDocumentExplanationRecord; createdAt?: string }
      | { type: "delta" | "thinking_delta"; explanationId: string; target: "primary" | "expanding"; delta: string; offset: number; updatedAt: string; createdAt?: string }
      | { type: "activity"; explanationId: string; target: "primary" | "expanding"; activeToolLabel?: string; updatedAt: string; createdAt?: string },
  ): void {
    this.clearExplanationCleanupTimer(id);
    let bucket = this.explanationEvents.get(id);
    if (!bucket) {
      bucket = { seq: 0, events: [] };
      this.explanationEvents.set(id, bucket);
    }
    bucket.seq += 1;
    const createdAt = payload.createdAt ?? new Date().toISOString();
    let event: ResearchDocumentExplanationEvent;
    switch (payload.type) {
      case "delta":
      case "thinking_delta":
        event = {
          id: bucket.seq,
          type: payload.type,
          explanationId: payload.explanationId,
          target: payload.target,
          delta: payload.delta,
          offset: payload.offset,
          updatedAt: payload.updatedAt,
          createdAt,
        };
        break;
      case "activity":
        event = {
          id: bucket.seq,
          type: "activity",
          explanationId: payload.explanationId,
          target: payload.target,
          ...(payload.activeToolLabel ? { activeToolLabel: payload.activeToolLabel } : {}),
          updatedAt: payload.updatedAt,
          createdAt,
        };
        break;
      case "snapshot":
        event = {
          id: bucket.seq,
          type: "snapshot",
          snapshotSeq: bucket.seq,
          explanation: payload.explanation,
          createdAt,
        };
        break;
      case "reset_body":
      case "completed":
      case "failed":
        event = {
          id: bucket.seq,
          type: payload.type,
          explanation: payload.explanation,
          createdAt,
        };
        break;
    }
    bucket.events.push(event);
    if (bucket.events.length > 2_000) {
      bucket.events.splice(0, bucket.events.length - 2_000);
    }
    this.research.publishTaskEvents(this.explanationEventKey(id));
    if (payload.type === "completed" || payload.type === "failed") {
      this.scheduleExplanationCleanup(id);
    }
  }

  private scheduleExplanation(id: string): void {
    if (this.closed) return;
    if (this.running.has(id)) {
      this.pendingExplanationRerun.add(id);
      return;
    }
    this.pendingExplanationRerun.delete(id);
    const run = this.processExplanation(id).finally(() => {
      this.running.delete(id);
      if (!this.closed && this.pendingExplanationRerun.delete(id)) {
        this.scheduleExplanation(id);
      }
    });
    this.running.set(id, run);
  }

  private explanationMessage(record: ResearchDocumentExplanationRecord): DirectChatInputMessage {
    const snapshot = this.store.getResearchContentSnapshot(record.snapshotId);
    const selection = this.store.getResearchSelection(record.selectionId);
    const document = this.store.getResearchDocument(record.documentId);
    if (!snapshot || !document || selection?.anchor.kind !== "snapshot" || selection.anchor.contentSnapshotId !== snapshot.id) {
      throw new ResearchConflictError("Document explanation source is unavailable");
    }
    let local: ReturnType<typeof resolveDocumentSelectionLocalContext>;
    try {
      local = resolveDocumentSelectionLocalContext(this.store, selection, document);
    } catch {
      throw new ResearchConflictError("Document explanation selection no longer matches its source");
    }
    const anchor = selection.anchor;
    const hasExtractedCategory = Boolean(record.marker.mentionId || record.marker.entityId);
    const context = {
      selected: record.marker.text,
      ...(hasExtractedCategory ? { category: record.marker.category } : {}),
      start: anchor.startOffset,
      end: anchor.endOffset,
      locationLabel: local.locationLabel,
      paragraph: local.readingContext,
      title: local.title,
      ...(local.section ? { section: local.section } : {}),
      ...(local.tableHeaders?.length ? { tableHeaders: local.tableHeaders } : {}),
      ...(local.original ? { original: local.original } : {}),
    };
    return {
      role: "user",
      content: selectionExplanationQuestion(record.marker.text),
      materials: [{ title: "选中位置及局部原文语境", content: JSON.stringify(context) }],
    };
  }

  private async processExplanation(id: string): Promise<void> {
    const record = this.store.getResearchDocumentExplanation(id);
    if (!record) return;
    const isExpanding = record.expanding?.status === "queued" && !record.conceptNodeId;
    if (!isExpanding && record.status !== "queued") return;
    const executionId = randomUUID();
    const startNow = new Date().toISOString();
    const running: ResearchDocumentExplanationRecord = isExpanding
      ? {
          ...record,
          expanding: {
            ...record.expanding!,
            status: "running",
            executionId,
            startedAt: startNow,
            updatedAt: startNow,
          },
          updatedAt: startNow,
        }
      : {
          ...record,
          status: "running",
          executionId,
          startedAt: startNow,
          updatedAt: startNow,
        };
    const startSavePromise = this.store.saveResearchDocumentExplanation(running);
    this.pushExplanationEvent(id, { type: "snapshot", explanation: running, createdAt: startNow });
    await startSavePromise;
    const controller = new AbortController();
    this.controllers.set(id, controller);
    const runMode: ExplanationMode = isExpanding ? "detailed" : (running.mode ?? "compact");
    const target: "primary" | "expanding" = isExpanding ? "expanding" : "primary";
    const runIntent = isExpanding ? running.expanding?.executionIntent ?? running.executionIntent : running.executionIntent;
    const runModel = runIntent?.model ?? running.model;
    const livePersonalization = this.options.personalization?.();
    let latestProcessSteps: MessageProcessStep[] = [];
    const ownsExecution = (current: ResearchDocumentExplanationRecord | undefined): current is ResearchDocumentExplanationRecord => {
      if (!current) return false;
      if (isExpanding) {
        return current.expanding?.status === "running" && current.expanding.executionId === executionId && !current.conceptNodeId;
      }
      return current.status === "running" && current.executionId === executionId;
    };
    try {
      let content = "";
      let reasoning = "";
      await this.research.answerSelection(
        {
          ...running,
          provider: runModel.provider,
          model: runModel.model,
          executionIntent: runIntent,
          idempotencyKey: running.markerKey,
          promptVersion: TERM_PREVIEW_PROMPT_VERSION,
        },
        running.selectionId,
        {
          purpose: "document_explanation",
          mode: runMode,
          personalization: livePersonalization,
          anchor: {
            kind: "document",
            documentId: running.documentId,
            snapshotId: running.snapshotId,
            selectedText: running.marker.text,
            currentBlockOrdinal: running.marker.blockOrdinal,
          },
          maxToolSteps: runMode === "compact" ? 3 : 5,
          maxContextReadChars: runMode === "compact" ? 8_000 : undefined,
          maxTotalContextReadChars: runMode === "compact" ? 12_000 : undefined,
          messages: [this.explanationMessage(running)],
          selection: { text: running.marker.text },
          searchClues: [running.marker.text],
          ...(runMode === "detailed"
            ? {
                onThinking: async (delta) => {
                  const current = this.store.getResearchDocumentExplanation(id);
                  if (!ownsExecution(current)) {
                    controller.abort(createAbortReason("user_cancel", "document explanation execution changed"));
                    throw new Error("Document explanation execution changed");
                  }
                  const offset = isExpanding
                    ? (current.expanding?.reasoning ?? "").length
                    : (current.reasoning ?? "").length;
                  reasoning += delta;
                  const now = new Date().toISOString();
                  const next: ResearchDocumentExplanationRecord = isExpanding
                    ? {
                        ...current,
                        expanding: { ...current.expanding!, reasoning, updatedAt: now },
                        updatedAt: now,
                      }
                    : { ...current, reasoning, updatedAt: now };
                  const savePromise = this.store.saveResearchDocumentExplanation(next);
                  this.pushExplanationEvent(id, {
                    type: "thinking_delta",
                    explanationId: id,
                    target,
                    delta,
                    offset,
                    updatedAt: now,
                    createdAt: now,
                  });
                  await savePromise;
                },
              }
            : {}),
          onDelta: async (delta) => {
            this.activeToolLabels.delete(id);
            const current = this.store.getResearchDocumentExplanation(id);
            if (!ownsExecution(current)) {
              controller.abort(createAbortReason("user_cancel", "document explanation execution changed"));
              throw new Error("Document explanation execution changed");
            }
            const offset = isExpanding ? current.expanding!.content.length : current.content.length;
            content += delta;
            const now = new Date().toISOString();
            const next: ResearchDocumentExplanationRecord = isExpanding
              ? {
                  ...current,
                  expanding: { ...current.expanding!, content, updatedAt: now },
                  updatedAt: now,
                }
              : { ...current, content, updatedAt: now };
            const savePromise = this.store.saveResearchDocumentExplanation(next);
            this.pushExplanationEvent(id, {
              type: "delta",
              explanationId: id,
              target,
              delta,
              offset,
              updatedAt: now,
              createdAt: now,
            });
            await savePromise;
          },
          onResetBody: async () => {
            const current = this.store.getResearchDocumentExplanation(id);
            if (!ownsExecution(current)) {
              controller.abort(createAbortReason("user_cancel", "document explanation execution changed"));
              throw new Error("Document explanation execution changed");
            }
            content = "";
            const now = new Date().toISOString();
            const next: ResearchDocumentExplanationRecord = isExpanding
              ? {
                  ...current,
                  expanding: { ...current.expanding!, content: "", updatedAt: now },
                  updatedAt: now,
                }
              : { ...current, content: "", updatedAt: now };
            const savePromise = this.store.saveResearchDocumentExplanation(next);
            this.pushExplanationEvent(id, { type: "reset_body", explanation: next, createdAt: now });
            await savePromise;
          },
          onStepsChange: (steps) => {
            latestProcessSteps = [...steps];
          },
          onToolActivity: async (label) => {
            const current = this.store.getResearchDocumentExplanation(id);
            if (!ownsExecution(current)) return;
            if (label) this.activeToolLabels.set(id, { target, label });
            else this.activeToolLabels.delete(id);
            const now = new Date().toISOString();
            this.pushExplanationEvent(id, {
              type: "activity",
              explanationId: id,
              target,
              ...(label ? { activeToolLabel: label } : {}),
              updatedAt: now,
              createdAt: now,
            });
          },
          onComplete: async (completionMetadata, webSearch) => {
            this.activeToolLabels.delete(id);
            const current = this.store.getResearchDocumentExplanation(id);
            if (!ownsExecution(current)) return;
            const session = this.store.getResearchSession(current.sessionId);
            const now = new Date().toISOString();
            if (!session || session.status !== "active" || isTrashed(session)) {
              if (isExpanding) {
                const rolledBack: ResearchDocumentExplanationRecord = {
                  ...current,
                  expanding: undefined,
                  expansionError: { code: "provider_error", message: "会话已关闭，已保留原紧凑解释。" },
                  updatedAt: now,
                };
                const savePromise = this.store.saveResearchDocumentExplanation(rolledBack);
                this.pushExplanationEvent(id, { type: "failed", explanation: rolledBack, createdAt: now });
                await savePromise;
                return;
              }
              const terminalSteps = finalizePreviewProcessSteps(latestProcessSteps, "failed", now);
              const failed: ResearchDocumentExplanationRecord = {
                ...current,
                status: "failed",
                retryable: false,
                ...(terminalSteps ? { processSteps: terminalSteps } : {}),
                error: { code: "provider_error", message: "会话已关闭，解释结果没有写入。" },
                updatedAt: now,
                completedAt: now,
              };
              const savePromise = this.store.saveResearchDocumentExplanation(failed);
              this.pushExplanationEvent(id, { type: "failed", explanation: failed, createdAt: now });
              await savePromise;
              return;
            }
            const nextProcessSteps = latestProcessSteps.length ? [...latestProcessSteps] : undefined;
            const next: ResearchDocumentExplanationRecord = isExpanding
              ? {
                  ...current,
                  mode: "detailed",
                  content,
                  reasoning: reasoning || undefined,
                  model: runModel,
                  executionIntent: runIntent,
                  expanding: undefined,
                  expansionError: undefined,
                  status: "completed",
                  retryable: false,
                  completionMetadata,
                  webSearch,
                  searchStatus: completionMetadata.searchStatus ?? (webSearch?.citations.length ? "cited" : "not_searched"),
                  processSteps: nextProcessSteps,
                  error: undefined,
                  updatedAt: now,
                  completedAt: now,
                }
              : {
                  ...current,
                  status: "completed",
                  content,
                  reasoning: reasoning || undefined,
                  retryable: false,
                  completionMetadata,
                  webSearch,
                  searchStatus: completionMetadata.searchStatus ?? (webSearch?.citations.length ? "cited" : "not_searched"),
                  processSteps: nextProcessSteps,
                  error: undefined,
                  updatedAt: now,
                  completedAt: now,
                };
            const savePromise = this.store.saveResearchDocumentExplanation(next);
            this.pushExplanationEvent(id, { type: "completed", explanation: next, createdAt: now });
            await savePromise;
            try {
              await this.options.onExplanationTerminal?.(next);
            } catch {
              // 观测回调失败不得覆写已完成解释终态。
            }
          },
        },
        controller.signal,
      );
    } catch (error) {
      this.activeToolLabels.delete(id);
      const current = this.store.getResearchDocumentExplanation(id);
      if (!ownsExecution(current)) return;
      const failure = error instanceof AnswerExecutionError ? error.failure : subscriptionAnswerFailure(error);
      const now = new Date().toISOString();
      const errorPayload = {
        code: this.closed
          ? "service_restarted" as const
          : failure?.code === "model_not_configured" || failure?.code === "quota_exhausted"
            ? failure.code
            : "provider_error" as const,
        message: isExpanding
          ? (this.closed ? "深度展开随服务停止而中断，已保留原紧凑解释，可重新展开。" : failure?.message ?? "深度展开失败，已保留原紧凑解释，可以稍后重试。")
          : (this.closed ? "解释随服务停止而中断，可以重试。" : failure?.message ?? "解释生成失败，可以重试。"),
      };
      const terminalSteps = !isExpanding
        ? finalizePreviewProcessSteps(
            latestProcessSteps,
            this.closed || controller.signal.aborted ? "stopped" : "failed",
            now,
          )
        : undefined;
      const settled: ResearchDocumentExplanationRecord = isExpanding
        ? {
            ...current,
            expanding: undefined,
            expansionError: errorPayload,
            updatedAt: now,
          }
        : {
            ...current,
            status: "failed",
            retryable: true,
            ...(terminalSteps ? { processSteps: terminalSteps } : {}),
            error: errorPayload,
            updatedAt: now,
            completedAt: now,
          };
      const savePromise = this.store.saveResearchDocumentExplanation(settled);
      this.pushExplanationEvent(id, { type: "failed", explanation: settled, createdAt: now });
      await savePromise;
      if (settled.status === "failed") {
        try {
          await this.options.onExplanationTerminal?.(settled);
        } catch {
          // 观测回调失败不得影响失败终态保存。
        }
      }
    } finally {
      if (this.controllers.get(id) === controller) {
        this.controllers.delete(id);
        this.activeToolLabels.delete(id);
      }
    }
  }

  private requireMutableDocument(id: string): ResearchDocumentRecord {
    const document = this.store.getResearchDocument(id) ?? this.store.getResearchDocumentBySession(id);
    if (!document) throw new ResearchNotFoundError("Document reading session not found");
    const session = this.store.getResearchSession(document.sessionId);
    if (!session || isTrashed(session)) throw new ResearchConflictError("Document reading session is in trash", "session_in_trash");
    if (session.status !== "active") throw new ResearchConflictError("Document reading session is archived", "session_archived");
    return document;
  }
}

function mergeGlossary(current: Array<{ source: string; translation: string }>, additions: Array<{ source: string; translation: string }>) {
  const result = new Map(current.map(entry => [entry.source, entry.translation]));
  for (const entry of additions) if (entry.source.trim() && entry.translation.trim() && !result.has(entry.source.trim())) result.set(entry.source.trim(), entry.translation.trim());
  return [...result].map(([source, translation]) => ({ source, translation }));
}

function markerFromSelection(selection: ResearchSelectionRecord, snapshot: ResearchContentSnapshotRecord): TermMarker {
  const anchor = selection.anchor;
  if (anchor.kind !== "snapshot") throw new ResearchValidationError("Document explanation requires a snapshot selection");
  const selected = snapshotSelectionSource(snapshot.blocks, anchor);
  const block = selected?.blocks[0]?.block;
  if (!selected || !block) {
    throw new ResearchConflictError("Selection no longer matches the saved document body", "selection_source_changed");
  }
  let startOffset = anchor.startOffset;
  let endOffset = anchor.endOffset;
  let location: ResearchStableLocation | undefined;
  if (anchor.location) {
    const projection = researchContentIsMarkdown(block) ? projectMarkdownDocument(selected.source) : undefined;
    const resolved = resolveResearchStableLocation(anchor.location, {
      contentId: block.id,
      bodyVersionId: snapshot.id,
      source: selected.source,
      ...(projection ? {
        visibleText: markdownStableVisibleText(projection),
        projectSourceRange: (range) => {
          const projected = projectMarkdownSourceRange(projection, { start: range.startOffset, end: range.endOffset });
          return projected ? { startOffset: projected.visibleRange.start, endOffset: projected.visibleRange.end } : undefined;
        },
      } : {}),
    });
    if (resolved.kind === "degraded" || anchor.location.exact !== selection.text) {
      throw new ResearchConflictError("Selection no longer matches the saved document body", "selection_source_changed");
    }
    startOffset = anchor.location.sourceRange.startOffset;
    endOffset = anchor.location.sourceRange.endOffset;
    location = anchor.location;
  } else if (selected.source.slice(anchor.startOffset, anchor.endOffset) !== selection.text) {
    throw new ResearchConflictError("Selection no longer matches the saved document body", "selection_source_changed");
  }
  return {
    text: selection.text,
    category: "concept",
    blockOrdinal: block.ordinal,
    startOffset,
    endOffset,
    location: location ?? {
      contentId: block.id,
      bodyVersionId: snapshot.id,
      sourceRange: { startOffset, endOffset },
      exact: selection.text,
    },
  };
}

function translationValidationMessage(issues: DocumentTranslationIssue[]): string {
  const names: Record<DocumentTranslationIssue["reason"], string> = {
    missing_item: "漏译", duplicate_id: "重复位置", empty_text: "空译文", number_changed: "数字变化",
    formula_changed: "公式或代码变化", image_changed: "图片位置变化", protected_literal_changed: "保留内容的位置标识不完整",
  };
  const reasons = [...new Set(issues.map(issue => names[issue.reason]))].join("、");
  return `还有 ${issues.length} 个译项未通过校验（${reasons}），补译未取得进展。合格译文已保存，可继续未完成翻译。`;
}

function translationFailure(error: unknown, closed: boolean): { code: NonNullable<ResearchDocumentTranslationTaskRecord["error"]>["code"]; message: string; retryable: boolean } {
  if (closed) return { code: "service_restarted", message: "翻译随服务停止而中断，已保存进度，可以继续未完成翻译。", retryable: true };
  if (error instanceof TranslationResponseError) return { code: error.code, message: error.message, retryable: true };
  if (isTranslationLengthError(error)) return { code: "length_limit", message: "供应商长度限制不足以容纳一个完整段落或表行，已保存进度。请在模型设置中选择支持更长内容的翻译模型后继续翻译。", retryable: false };
  const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
  if (code === "source_unavailable") return { code, message: "文档图片资源缺失或损坏，已保留翻译进度，请检查资源或重新导入。", retryable: false };
  if (code === "model_route_unavailable") return { code, message: "本任务使用的翻译模型连接已变更或不可用。请恢复原连接，或选择模型后发起整篇重译。", retryable: true };
  const status = error && typeof error === "object" && "status" in error && typeof error.status === "number" ? error.status : undefined;
  if (extractLocalPolicyErrorCode(error) !== undefined) {
    return {
      code: "quota_exhausted",
      message: error instanceof Error && error.message.trim()
        ? `${error.message.trim()} 已保留全部已译内容，配置个人 API Key 后可继续续译。`
        : "免费体验额度不足以继续翻译下一批内容，已保留全部已译内容；请配置个人 API Key 后继续续译。",
      retryable: true,
    };
  }
  return { code: "provider_error", message: `${status ? `翻译供应商请求失败（HTTP ${status}）` : "翻译请求中断或服务处理失败"}，已保存完成进度，可以继续未完成翻译。`, retryable: true };
}

function validatePreservedNumbers(source: string, translated: string, preserveOccurrences = false): void {
  const sourceNumbers = source.match(/(?:\d[\d,.]*\d|\d)/g) ?? [];
  const targetNumbers = translated.match(/(?:\d[\d,.]*\d|\d)/g) ?? [];
  for (const value of documentTranslationExactLiterals(source)) {
    if (!documentTranslationHasExactLiteral(translated, value) || preserveOccurrences
      && targetNumbers.filter(number => number === value).length < sourceNumbers.filter(number => number === value).length) {
      throw new TranslationLiteralError("number_changed");
    }
  }
  for (const literal of source.match(/\$\$[\s\S]*?\$\$|\$[^$\n]+\$|`[^`]+`/g) ?? []) {
    if (source.split(literal).length !== translated.split(literal).length) throw new TranslationLiteralError("formula_changed");
  }
}

export function documentTranslationExactLiterals(source: string): string[] {
  return [...new Set(source.match(/(?:\d[\d,.]*\d|\d)/g) ?? [])];
}

export function documentTranslationHasExactLiteral(text: string, value: string): boolean {
  const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<!\\d)(?<!\\d[.,])${escaped}(?!\\d)(?![.,]\\d)`).test(text);
}

function glossaryTermMatches(text: string, source: string): boolean {
  const term = source.trim();
  if (!term) return false;
  const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const leading = /^[A-Za-z0-9_]/.test(term) ? "(?<![A-Za-z0-9_])" : "";
  const trailing = /[A-Za-z0-9_]$/.test(term) ? "(?![A-Za-z0-9_])" : "";
  return new RegExp(`${leading}${escaped}${trailing}`, "i").test(text);
}

function filterRelevantGlossary(
  glossary: ReadonlyArray<{ source: string; translation: string }>,
  contextText: string,
  limit = MAX_RELEVANT_GLOSSARY_ENTRIES,
): Array<{ source: string; translation: string }> {
  const matched: Array<{ source: string; translation: string }> = [];
  const seen = new Set<string>();
  for (const entry of glossary) {
    const key = entry.source.trim().toLocaleLowerCase();
    if (!key || seen.has(key)) continue;
    if (!glossaryTermMatches(contextText, entry.source)) continue;
    seen.add(key);
    matched.push(entry);
    if (matched.length >= limit) break;
  }
  return matched;
}

function planDocumentMarkerBatches(blocks: readonly ResearchContentBlock[]): ResearchContentBlock[][] {
  const batches: ResearchContentBlock[][] = [];
  let current: ResearchContentBlock[] = [];
  let currentChars = 0;
  for (const block of blocks) {
    if (current.length > 0 && (current.length >= MAX_DOCUMENT_MARKER_BATCH_BLOCKS || currentChars + block.text.length > MAX_DOCUMENT_MARKER_BATCH_CHARS)) {
      batches.push(current);
      current = [];
      currentChars = 0;
    }
    current.push(block);
    currentChars += block.text.length;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

export function documentTranslationRelevantGlossary(
  glossary: Array<{ source: string; translation: string }>,
  block: Pick<ResearchContentBlock, "text">,
  previous?: Pick<ResearchContentBlock, "text">,
  next?: Pick<ResearchContentBlock, "text">,
): Array<{ source: string; translation: string }> {
  const context = [previous?.text, block.text, next?.text].filter(Boolean).join("\n");
  return filterRelevantGlossary(glossary, context);
}

export function documentMarkerKey(snapshotId: string, marker: TermMarker): string {
  return [snapshotId, marker.location?.contentId ?? marker.blockOrdinal, marker.startOffset, marker.endOffset, marker.text].join(":");
}

export function validateDocumentMarkers(
  snapshot: ResearchContentSnapshotRecord,
  raw: string,
  preferences: WeakMarkerPreferences = DEFAULT_WEAK_MARKERS,
  allowedOrdinals?: ReadonlySet<number>,
): TermMarker[] {
  const parsed = JSON.parse(raw) as { format?: string; focus?: string; entities?: Array<{ subject?: boolean; entityId?: string; name?: string; markerKind?: "concept" | "insight"; category?: TermCategory; explorationQuestion?: string; mentions?: Array<{ blockOrdinal?: number; text?: string; prefix?: string; suffix?: string; startOffset?: number; endOffset?: number }> }> };
  if (!parsed || !Array.isArray(parsed.entities)) throw new SyntaxError("Document markers must contain entity groups");
  const eligible = new Set(snapshot.blocks.filter(block => !["heading", "image", "formula"].includes(block.structureKind ?? "")
    && !(block.anchor.kind === "markdown" && block.anchor.blockType === "code")
    && (!allowedOrdinals || allowedOrdinals.has(block.ordinal))).map(block => block.ordinal));
  if (parsed.format === "names") {
    let offset = 0;
    const blocks = snapshot.blocks.map(block => {
      const text = block.text.replace(/\r\n?/g, "\n");
      const result = { ordinal: block.ordinal, text, startOffset: offset }; offset += text.length + 2; return result;
    });
    const candidates = parsed.entities.map(entity => ({ ...entity, ...(parsed.focus === "open" || parsed.focus === "apply" ? { subject: false } : {}) }));
    parsed.entities = locateNamedEntities(blocks.map(block => block.text).join("\n\n"), candidates, eligible, preferences, blocks) as typeof parsed.entities;
    // Program-located offsets refer to normalized line endings; saved source offsets do not.
    for (const [index, entity] of (parsed.entities ?? []).entries()) for (const mention of entity.mentions ?? []) {
      if (candidates[index].mentions !== undefined) continue;
      const block = snapshot.blocks.find(block => block.ordinal === mention.blockOrdinal);
      if (block && Number.isSafeInteger(mention.startOffset) && Number.isSafeInteger(mention.endOffset)) {
        const map = [0];
        for (let index = 0; index < block.text.length; index++) { if (block.text[index] === "\r" && block.text[index + 1] === "\n") index++; map.push(index + 1); }
        mention.startOffset = map[mention.startOffset!]; mention.endOffset = map[mention.endOffset!];
        if (mention.startOffset !== undefined && mention.endOffset !== undefined) mention.text = block.text.slice(mention.startOffset, mention.endOffset);
      }
    }
  }
  const result: TermMarker[] = [];
  const occupied = new Set<string>();
  for (const entity of parsed.entities ?? []) for (const mention of entity.mentions ?? []) {
    if (entity.subject || !preferences[entity.markerKind ?? "concept"] || !eligible.has(mention.blockOrdinal!)
      || !Number.isSafeInteger(mention.blockOrdinal) || typeof mention.text !== "string" || !mention.text) continue;
    const block = snapshot.blocks.find(candidate => candidate.ordinal === mention.blockOrdinal);
    if (!block) continue;
    const needle = `${mention.prefix ?? ""}${mention.text}${mention.suffix ?? ""}`;
    const located = Number.isSafeInteger(mention.startOffset) && mention.endOffset === mention.startOffset! + mention.text.length;
    const match = block.text.indexOf(needle);
    if (!located && (match < 0 || block.text.indexOf(needle, match + 1) >= 0)) continue;
    const startOffset = located ? mention.startOffset! : match + (mention.prefix?.length ?? 0);
    const endOffset = startOffset + mention.text.length;
    if (block.text.slice(startOffset, endOffset) !== mention.text) continue;
    const key = `${block.id}:${startOffset}:${endOffset}`;
    if (occupied.has(key)) continue;
    occupied.add(key);
    result.push({ markerKind: entity.markerKind ?? "concept", canonicalName: entity.name,
      entityId: entity.entityId, mentionId: createHash("sha256").update(`${snapshot.id}\0${key}\0${mention.text}`).digest("hex").slice(0, 24),
      explorationQuestion: entity.explorationQuestion, text: mention.text, category: entity.category ?? "concept",
      blockOrdinal: block.ordinal, startOffset, endOffset,
      location: { contentId: block.id, bodyVersionId: snapshot.id, sourceRange: { startOffset, endOffset }, exact: mention.text } });
  }
  return result.sort((a, b) => a.blockOrdinal - b.blockOrdinal || a.startOffset - b.startOffset);
}
