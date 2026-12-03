import { createHash, randomUUID } from "node:crypto";
import { DEFAULT_WEAK_MARKERS, weakMarkerEnabled, type WeakMarkerPreferences } from "@clew/capture-contracts";
import {
  TERM_MARKER_EXTRACTION_PROMPT_VERSION,
  deriveMessageBlocks,
  hashBodyContent,
  normalizeBodyContent,
  researchBodyVersionId,
  type ResearchSidecarRecord,
  type ResearchConceptEntry,
  type ResearchTermEntityEntry,
  type ResearchTermEntityCandidate,
  type ResearchTaskRecord,
  type ResearchTermMarkerCandidate,
  type ResearchTermMarkerTaskRecord,
  type ResearchTermMarkerValidationSummary,
  type ResearchTextRange,
  type TermCategory,
  type TermMarker,
  type RetryTermDetectionInput,
  type ResearchTermMarkerTaskErrorCode,
} from "@clew/capture-contracts";
import { ModelProviderTimeoutError } from "@clew/model-gateway";
import { isBackgroundQuotaSkippedError } from "./answer-errors.js";
import { ResearchConflictError, ResearchValidationError } from "./research.js";
import type { ResearchTermMarkerStore, ResearchTermEntityRegistration } from "./store.js";
import { markdownStableVisibleText, projectMarkdownDocument, resolveMarkdownVisibleRange, type MarkdownProjectionNode } from "@clew/markdown-projection";
import { selectTermEntityMentions, termMarkerHeadingRanges } from "./term-marker-position.js";

const TERM_CATEGORIES = new Set<TermCategory>(["concept", "entity", "abbreviation", "notation"]);
const ENTITY_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** Public copy is selected from known errors; provider text and stacks never reach the page. */
export function termMarkerFailure(code: ResearchTermMarkerTaskErrorCode = "provider_error") {
  const messages: Record<ResearchTermMarkerTaskErrorCode, string> = {
    model_not_configured: "尚未配置可用的抽取模型，请在模型设置中配置后台抽取模型。",
    model_route_unavailable: "本次抽取模型配置已不可用，请检查模型设置后重新识别。",
    thinking_unavailable: "该抽取模型无法确认关闭思考，请在模型设置中选择支持关闭思考的后台抽取模型。",
    connection_error: "连接抽取模型失败，请稍后重新识别。",
    invalid_output: "抽取模型返回的内容不完整或无法解析，请重新识别。",
    context_length_exceeded: "正文超出抽取模型的上下文窗口，请选择支持更长上下文的后台抽取模型。",
    provider_error: "可探索内容识别失败，请稍后重新识别。",
    message_missing: "来源回答已不可用，无法识别可探索内容。",
    service_restarted: "上次识别未完成，可以重新识别。",
  };
  return { code, message: messages[code], settingsRequired:
    code === "model_not_configured" || code === "model_route_unavailable" || code === "thinking_unavailable" || code === "context_length_exceeded" };
}

export function classifyTermMarkerFailure(error: unknown) {
  const details = error as { code?: string; cause?: { code?: string } } | undefined;
  const code = details?.code ?? details?.cause?.code;
  if (code === "thinking_unavailable" || code === "model_not_configured" || code === "model_route_unavailable"
    || code === "context_length_exceeded") return termMarkerFailure(code);
  if (error instanceof SyntaxError) return termMarkerFailure("invalid_output");
  if (error instanceof ModelProviderTimeoutError || ["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_SOCKET"].includes(code ?? "")) {
    return termMarkerFailure("connection_error");
  }
  return termMarkerFailure("provider_error");
}

export interface ResearchTermMarkerExtractionProvider {
  readonly provider: string;
  readonly model: string;
  modelRoute?: () => ResearchTermMarkerTaskRecord["modelRoute"];
  extractTermMarkers(input: {
    taskId: string;
    modelRoute?: ResearchTermMarkerTaskRecord["modelRoute"];
    phase: "paragraph" | "full";
    blocks: Array<{ ordinal: number; text: string }>;
    coveredTerms: string[];
    nodeDepth: number;
    conceptPath?: string[];
    rootQuestion?: string;
    currentQuestion?: string;
    concepts?: ResearchConceptEntry[];
    entities?: ResearchTermEntityEntry[];
    currentNodeId?: string;
    nameMatchedConceptNodeIds?: string[];
    markerPreferences?: WeakMarkerPreferences;
  }): Promise<string>;
}

export interface ResearchTermMarkerExtractionServiceOptions {
  markerPreferences?: () => WeakMarkerPreferences;
  provider?: ResearchTermMarkerExtractionProvider;
  autoRunTasks?: boolean;
  autoRunSubmittedTasks?: boolean;
  concepts?: (nodeId: string) => ResearchConceptEntry[];
  parentContext?: (nodeId: string, messageId: string) => {
    currentNodeDepth: number;
    ancestors?: Array<{ coveredTerms?: string[] }>;
    conceptPath?: string[];
    rootQuestion?: string;
    currentQuestion?: string;
  };
}

/** 正文之外的弱标记抽取管线；失败不改变回答任务终态或正文。 */
export class ResearchTermMarkerExtractionService {
  private readonly running = new Map<string, Promise<void>>();
  private closed = false;
  private scheduledTasks = 0;
  private activeResumes = 0;
  isIdle(): boolean {
    return this.running.size === 0 && this.scheduledTasks === 0 && !this.recoveryScheduled && this.activeResumes === 0;
  }
  async shutdown(): Promise<void> { this.closed = true; await Promise.allSettled(this.running.values()); }
  private readonly sessionRuns = new Map<string, Promise<void>>();
  private recoveryScheduled = false;

  constructor(
    private readonly store: ResearchTermMarkerStore,
    private readonly options: ResearchTermMarkerExtractionServiceOptions = {},
  ) {
    if (options.autoRunTasks !== false) this.scheduleRecovery();
  }

  setProvider(provider: ResearchTermMarkerExtractionProvider | undefined): void {
    this.options.provider = provider;
    if (provider && this.options.autoRunTasks !== false) this.scheduleRecovery();
  }

  /** 流式正文变化时只排队；模型抽取永不阻塞正文落库。 */
  async enqueueForResearchTask(researchTask: ResearchTaskRecord, fullReviewRequested = false): Promise<ResearchTermMarkerTaskRecord | undefined> {
    const message = this.store.getResearchMessage(researchTask.outputMessageId);
    if (!message || message.role !== "assistant" || !message.content.trim()) return undefined;
    const nodeId = researchTask.nodeId ?? message.nodeId ?? message.branchId ?? researchTask.sessionId;
    const bodyVersionId = researchBodyVersionId(message.id, message.content);
    const existing = this.store.getResearchTermMarkerTaskByMessage(message.id);
    const sameAttempt = existing?.generationAttempt === (researchTask.generationAttempt ?? 1);
    if (existing && sameAttempt && existing.bodyVersionId === bodyVersionId
      && existing.fullReviewRequested === (existing.fullReviewRequested || fullReviewRequested)
      && (existing.status === "queued" || existing.status === "running")) {
      return existing;
    }
    const now = new Date().toISOString();
    const blocks = deriveMessageBlocks(message.content);
    const validBlockKeys = new Set(blocks.map(blockKey));
    const carriedMarkers = sameAttempt ? rebaseMarkers(message.id, message.content, existing?.markers ?? []) : [];
    const modelRoute = sameAttempt && existing ? existing.modelRoute : this.options.provider?.modelRoute?.() ?? null;
    const record: ResearchTermMarkerTaskRecord = {
      thinking: "off",
      modelRoute,
      provider: modelRoute?.provider,
      model: modelRoute?.model,
      markerPreferences: structuredClone(sameAttempt && existing?.markerPreferences
        ? existing.markerPreferences : this.options.markerPreferences?.() ?? DEFAULT_WEAK_MARKERS),
      id: existing?.id ?? randomUUID(),
      sessionId: researchTask.sessionId,
      nodeId,
      messageId: message.id,
      bodyVersionId,
      generationAttempt: researchTask.generationAttempt ?? 1,
      status: "queued",
      retryable: false,
      fullReviewRequested: Boolean(existing?.fullReviewRequested || fullReviewRequested),
      processedBlockKeys: sameAttempt ? (existing?.processedBlockKeys ?? []).filter((key) => validBlockKeys.has(key)) : [],
      markers: carriedMarkers,
      conflictingRanges: sameAttempt && existing?.bodyVersionId === bodyVersionId ? existing.conflictingRanges : undefined,
      attempts: existing?.attempts ?? 0,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      startedAt: undefined,
      completedAt: undefined,
      error: undefined,
    };
    const saved = await this.store.upsertResearchTermMarkerTask(record);
    this.scheduleTask(saved.id);
    return saved;
  }

  /** 自动启动可恢复活跃会话；显式恢复只接续指定会话已有的任务。 */
  async resumeTasks(sessionId?: string): Promise<number> {
    if (this.closed) return 0;
    this.activeResumes += 1;
    try {
      const tasks = this.store.listRecoverableResearchTermMarkerTasks(sessionId);
      let requeued = 0;
      await Promise.all(tasks.map(async (task) => {
        if (!this.isActiveSession(task.sessionId)) return;
        if (task.status !== "queued" && !this.running.has(task.id)) {
          await this.store.updateResearchTermMarkerTask({ ...task, status: "queued",
            startedAt: undefined, completedAt: undefined, error: undefined, updatedAt: new Date().toISOString() });
          requeued++;
        }
        // 回收后立即恢复时，先等旧物理请求退出，再接续同一任务；不受启动自动恢复开关影响。
        do {
          await this.processTask(task.id);
        } while (!this.closed && this.store.getResearchTermMarkerTask(task.id)?.status === "queued" && this.isActiveSession(task.sessionId));
      }));
      return requeued + tasks.length;
    } finally {
      this.activeResumes -= 1;
    }
  }

  resumeSessionTasks(sessionId: string): void {
    this.scheduledTasks += 1;
    setImmediate(() => {
      this.scheduledTasks -= 1;
      void this.resumeTasks(sessionId).catch(() => undefined);
    });
  }

  async processTask(id: string): Promise<void> {
    if (this.closed) return;
    const existing = this.running.get(id);
    if (existing) return existing;
    const task = this.store.getResearchTermMarkerTask(id);
    if (!task || !this.isActiveSession(task.sessionId)) return;
    const pending = this.runInSession(id);
    this.running.set(id, pending);
    try {
      await pending;
    } finally {
      this.running.delete(id);
      if (this.store.getResearchTermMarkerTask(id)?.status === "queued") this.scheduleTask(id);
    }
  }

  /** 同会话登记顺序执行，保持精确来源身份的一致性。 */
  private async runInSession(id: string): Promise<void> {
    const task = this.store.getResearchTermMarkerTask(id);
    if (!task) return;
    const previous = this.sessionRuns.get(task.sessionId) ?? Promise.resolve();
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    this.sessionRuns.set(task.sessionId, pending);
    await previous;
    try {
      await this.runTask(id);
    } finally {
      release();
      if (this.sessionRuns.get(task.sessionId) === pending) this.sessionRuns.delete(task.sessionId);
    }
  }

  /** 显式执行完整抽取；交互入口只校验已保存的位置结果。 */
  async reviewForResearchTask(researchTask: ResearchTaskRecord): Promise<ResearchTermMarkerTaskRecord | undefined> {
    const message = this.store.getResearchMessage(researchTask.outputMessageId);
    if (!message) return undefined;
    this.store.listResearchTermEntities(researchTask.sessionId);
    let current = this.store.getResearchTermMarkerTaskByMessage(message.id);
    if (current?.status === "completed" && current.promptVersion === TERM_MARKER_EXTRACTION_PROMPT_VERSION
      && current.fullReviewRequested && current.bodyVersionId === researchBodyVersionId(message.id, message.content)
      && current.generationAttempt === (researchTask.generationAttempt ?? 1)) return current;
    current = await this.enqueueForResearchTask(researchTask, true);
    while (current?.status === "queued" || current?.status === "running") {
      if (!this.isActiveSession(current.sessionId)) break;
      if (current.status === "running" && !this.running.has(current.id)) {
        // 手动执行模式可能留下重启前的 running 记录，只恢复本次点击对应的任务。
        current = await this.store.updateResearchTermMarkerTask({ ...current, status: "queued", startedAt: undefined });
      }
      await this.processTask(current.id);
      current = this.store.getResearchTermMarkerTask(current.id);
    }
    return current;
  }

  /** A user retry is a new extraction, while resumeTasks/review keep the original frozen settings. */
  async retryForResearchTask(researchTask: ResearchTaskRecord, input: RetryTermDetectionInput): Promise<ResearchTermMarkerTaskRecord> {
    const task = this.store.getResearchTask(researchTask.id);
    const message = task && this.store.getResearchMessage(task.outputMessageId);
    const current = message && this.store.getResearchTermMarkerTaskByMessage(message.id);
    const session = task && this.store.getResearchSession(task.sessionId);
    if (!session || session.trashedAt) throw new ResearchConflictError("会话已移入回收站，无法重新识别。", "session_in_trash");
    if (session.status !== "active") throw new ResearchConflictError("请先取消归档，再重新识别。", "session_archived");
    if (!message || message.role !== "assistant" || message.status !== "completed" || !message.content.trim() || task?.status !== "completed") {
      throw new ResearchConflictError("只有正常完成的回答可以重新识别。", "answer_source_not_completed");
    }
    if (!current || current.bodyVersionId !== input.bodyVersionId || current.generationAttempt !== input.generationAttempt
      || current.bodyVersionId !== researchBodyVersionId(message.id, message.content)
      || current.generationAttempt !== (task.generationAttempt ?? 1)
      || current.sessionId !== task.sessionId || current.nodeId !== (task.nodeId ?? message.nodeId ?? message.branchId ?? task.sessionId)) {
      throw new ResearchConflictError("回答已更新，请查看当前回答的识别状态。", "selection_source_changed");
    }
    const preferences = this.options.markerPreferences?.() ?? DEFAULT_WEAK_MARKERS;
    const frozen = current.markerPreferences ?? DEFAULT_WEAK_MARKERS;
    if (!(preferences.concept && frozen.concept) && !(preferences.insight && frozen.insight)) {
      throw new ResearchValidationError("该回答的弱标记类型已关闭。");
    }
    // Includes a response-lost replay after the new execution has already failed or completed.
    if (current.status !== "failed") return current;
    if (input.extractionAttempt > current.attempts) throw new ResearchValidationError("识别尝试无效，请刷新后重试。");
    if (input.extractionAttempt < current.attempts) return current;
    const modelRoute = structuredClone(this.options.provider?.modelRoute?.() ?? null);
    // No await between the checks and the synchronous SQLite write. A concurrent click sees queued.
    const saved = await this.store.updateResearchTermMarkerTask({ ...current,
      status: "queued", retryable: false, fullReviewRequested: true, thinking: "off", modelRoute,
      provider: modelRoute?.provider, model: modelRoute?.model, markerPreferences: structuredClone(preferences),
      processedBlockKeys: [], error: undefined, validation: undefined, selection: undefined,
      startedAt: undefined, completedAt: undefined, updatedAt: new Date().toISOString(),
    });
    this.scheduleTask(saved.id);
    return saved;
  }

  private async runTask(id: string): Promise<void> {
    const task = this.store.claimResearchTermMarkerTask(id);
    if (!task) return;
    const message = this.store.getResearchMessage(task.messageId);
    if (!message) {
      await this.failTask(task, "message_missing", "回答正文不存在，弱标记无法抽取。", false);
      return;
    }
    const bodyVersionId = researchBodyVersionId(message.id, message.content);
    if (bodyVersionId !== task.bodyVersionId) {
      const blocks = deriveMessageBlocks(message.content);
      const validBlockKeys = new Set(blocks.map(blockKey));
      await this.store.updateResearchTermMarkerTask({
        ...task,
        bodyVersionId,
        status: "queued",
        processedBlockKeys: task.processedBlockKeys.filter((key) => validBlockKeys.has(key)),
        markers: rebaseMarkers(message.id, message.content, task.markers),
        validation: undefined,
        selection: undefined,
        conflictingRanges: undefined,
        updatedAt: new Date().toISOString(),
        startedAt: undefined,
      });
      this.scheduleTask(task.id);
      return;
    }
    const markerPreferences = task.markerPreferences ?? DEFAULT_WEAK_MARKERS;
    if (!markerPreferences.concept && !markerPreferences.insight) {
      const now = new Date().toISOString();
      await this.store.updateResearchTermMarkerTask({ ...task, status: "completed", retryable: false, markers: [],
        promptVersion: TERM_MARKER_EXTRACTION_PROMPT_VERSION, updatedAt: now, completedAt: now, error: undefined });
      return;
    }
    const provider = this.options.provider;
    if (!provider) {
      await this.failTask(task, "model_not_configured", termMarkerFailure("model_not_configured").message, false);
      return;
    }
    const context = this.options.parentContext?.(task.nodeId, message.id);
    const nodeDepth = context?.currentNodeDepth ?? 0;
    const conceptPath = context?.conceptPath ?? [];
    const concepts = this.options.concepts?.(task.nodeId) ?? [];
    const blocks = deriveMessageBlocks(message.content);
    const closed = task.fullReviewRequested ? [] : blocks.filter((block) => isClosedBlock(message.content, block));
    let markers = rebaseMarkers(message.id, message.content, task.markers).filter(marker => weakMarkerEnabled(marker, markerPreferences));
    let conflictingRanges = task.conflictingRanges ?? [];
    const processed = new Set(task.processedBlockKeys);
    try {
      for (const block of closed) {
        const key = blockKey(block);
        if (processed.has(key)) continue;
        if (!this.isCurrentClaim(task)) return;
        if (!this.isActiveSession(task.sessionId)) { await this.freezeClaim(task); return; }
        const entities = this.entityDirectory(task.sessionId);
        const raw = await provider.extractTermMarkers({
          taskId: task.id,
          modelRoute: task.modelRoute,
          phase: "paragraph",
          blocks: [{ ordinal: block.ordinal, text: block.text }],
          coveredTerms: [],
          nodeDepth,
          conceptPath,
          rootQuestion: context?.rootQuestion,
          currentQuestion: context?.currentQuestion,
          concepts,
          entities,
          currentNodeId: task.nodeId,
          markerPreferences,
        });
        if (!this.isCurrentClaim(task)) return;
        const { groups, validation, conflictingRanges: rejectedRanges } = validateEntityCandidates(message.id, message.content, raw, new Set([block.ordinal]), concepts, entities, markerPreferences);
        conflictingRanges = [...conflictingRanges, ...rejectedRanges];
        const additions = this.store.registerResearchTermEntities({ ...task, conflictingRanges }, groups, { allowArchivedInFlight: true });
        if (!additions) return;
        markers = selectTermEntityMentions(message.content, [...markers, ...additions], [], conflictingRanges);
        processed.add(key);
        if (!await this.persistProgress(task, markers, processed, validation, conflictingRanges)) return;
      }
      if (task.fullReviewRequested) {
        if (!this.isCurrentClaim(task)) return;
        if (!this.isActiveSession(task.sessionId)) { await this.freezeClaim(task); return; }
        const entities = this.entityDirectory(task.sessionId);
        const raw = await provider.extractTermMarkers({
          taskId: task.id,
          modelRoute: task.modelRoute,
          phase: "full",
          blocks: blocks.map((block) => ({ ordinal: block.ordinal, text: block.text })),
          coveredTerms: [],
          nodeDepth,
          conceptPath,
          rootQuestion: context?.rootQuestion,
          currentQuestion: context?.currentQuestion,
          concepts,
          entities,
          currentNodeId: task.nodeId,
          markerPreferences,
        });
        if (!this.isCurrentClaim(task)) return;
        const { groups, validation, conflictingRanges: rejectedRanges } = validateEntityCandidates(message.id, message.content, raw, new Set(blocks.map((block) => block.ordinal)), concepts,
          entities, markerPreferences);
        conflictingRanges = rejectedRanges;
        const registered = this.store.registerResearchTermEntities({ ...task, conflictingRanges }, groups, { allowArchivedInFlight: true });
        if (!registered) return;
        markers = registered;
        if (!await this.persistProgress(task, markers, processed, validation, conflictingRanges)) return;
        if (!this.isCurrentClaim(task)) return;
        await this.persistSidecars(task, markers);
      }
    } catch (error) {
      if (isBackgroundQuotaSkippedError(error)) {
        if (!this.isCurrentClaim(task)) return;
        const current = this.store.getResearchTermMarkerTask(task.id);
        if (!current) return;
        const now = new Date().toISOString();
        await this.store.updateResearchTermMarkerTask({
          ...current,
          status: "completed",
          retryable: false,
          processedBlockKeys: [...processed],
          markers,
          promptVersion: TERM_MARKER_EXTRACTION_PROMPT_VERSION,
          error: undefined,
          updatedAt: now,
          completedAt: now,
        });
        return;
      }
      const failure = classifyTermMarkerFailure(error);
      await this.failTask(task, failure.code, failure.message, !failure.settingsRequired);
      return;
    }
    if (!this.isCurrentClaim(task)) return;
    const now = new Date().toISOString();
    const current = this.store.getResearchTermMarkerTask(task.id);
    if (!current) return;
    await this.store.updateResearchTermMarkerTask({
      ...current,
      status: "completed",
      retryable: false,
      processedBlockKeys: [...processed],
      markers,
      provider: task.modelRoute?.provider ?? provider.provider,
      model: task.modelRoute?.model ?? provider.model,
      promptVersion: TERM_MARKER_EXTRACTION_PROMPT_VERSION,
      error: undefined,
      updatedAt: now,
      completedAt: now,
    });
  }

  private isCurrentClaim(task: ResearchTermMarkerTaskRecord): boolean {
    const current = this.store.getResearchTermMarkerTask(task.id);
    const message = this.store.getResearchMessage(task.messageId);
    const session = this.store.getResearchSession(task.sessionId);
    return current?.status === "running"
      && current.attempts === task.attempts
      && current.bodyVersionId === task.bodyVersionId
      && current.generationAttempt === task.generationAttempt
      && current.fullReviewRequested === task.fullReviewRequested
      && !!session && !session.trashedAt
      && !!message && researchBodyVersionId(message.id, message.content) === task.bodyVersionId;
  }

  private isActiveSession(sessionId: string): boolean {
    const session = this.store.getResearchSession(sessionId);
    return session?.status === "active" && !session.trashedAt;
  }

  /** 每次实际请求前重查；归档只容许已发出的请求落库，不容许下一段再调用。 */
  private async freezeClaim(task: ResearchTermMarkerTaskRecord): Promise<void> {
    if (!this.isCurrentClaim(task)) return;
    const current = this.store.getResearchTermMarkerTask(task.id)!;
    await this.store.updateResearchTermMarkerTask({ ...current, status: "queued", retryable: false,
      startedAt: undefined, completedAt: undefined, error: undefined, updatedAt: new Date().toISOString() });
  }

  private entityDirectory(sessionId: string): ResearchTermEntityEntry[] {
    return this.store.listResearchTermEntities(sessionId).map(({ id, name, aliases, category, markerKind, description, conceptNodeId }) => ({
      id, name, aliases, category, markerKind, description, ...(conceptNodeId ? { conceptNodeId } : {}),
    }));
  }

  /** 独立任务记录是弱标记 payload 的唯一事实源；正文消息不再兼容双写。 */
  private async persistProgress(
    task: ResearchTermMarkerTaskRecord,
    markers: readonly TermMarker[],
    processed: ReadonlySet<string>,
    validation: ResearchTermMarkerValidationSummary,
    conflictingRanges: readonly ResearchTextRange[],
  ): Promise<boolean> {
    const current = this.store.getResearchTermMarkerTask(task.id);
    if (!current || !this.isCurrentClaim(task)) return false;
    await this.store.updateResearchTermMarkerTask({
      ...current,
      markers: [...markers],
      validation,
      selection: undefined,
      conflictingRanges: [...conflictingRanges],
      processedBlockKeys: [...processed],
      updatedAt: new Date().toISOString(),
    });
    return true;
  }

  private async persistSidecars(task: ResearchTermMarkerTaskRecord, markers: readonly TermMarker[]): Promise<void> {
    if (!this.store.getBodyVersion(task.bodyVersionId)) throw new Error("Term-marker body version is not persisted");
    const desiredIds = new Set(markers.map((marker) => `sidecar:term-marker:${task.messageId}:${task.generationAttempt}:${task.bodyVersionId}:${marker.mentionId}`));
    const stale = this.store.listResearchSidecarRecords({ bodyVersionId: task.bodyVersionId, kind: "term-marker" })
      .filter((record) => record.source.referenceId === task.id && !desiredIds.has(record.id));
    for (const record of stale) {
      if (!this.isCurrentClaim(task)) return;
      await this.store.deleteResearchSidecarRecord(record.id);
    }
    for (const marker of markers) {
      if (!this.isCurrentClaim(task)) return;
      if (!marker.location) continue;
      const now = new Date().toISOString();
      const id = `sidecar:term-marker:${task.messageId}:${task.generationAttempt}:${task.bodyVersionId}:${marker.mentionId}`;
      const record: ResearchSidecarRecord = {
        id,
        kind: "term-marker",
        bodyVersionId: task.bodyVersionId,
        location: marker.location,
        generationAttempt: task.generationAttempt,
        status: "pending",
        source: { kind: "model", referenceId: task.id },
        precision: "exact",
        createdAt: now,
        updatedAt: now,
      };
      const existing = this.store.getResearchSidecarRecord(id);
      if (!existing) await this.store.createResearchSidecarRecord(record);
      if (!this.isCurrentClaim(task)) return;
      const current = this.store.getResearchSidecarRecord(id);
      if (current?.status === "pending") await this.store.completeResearchSidecarRecord(id, now);
    }
  }

  private async failTask(
    task: ResearchTermMarkerTaskRecord,
    code: NonNullable<ResearchTermMarkerTaskRecord["error"]>["code"],
    message: string,
    retryable: boolean,
  ): Promise<void> {
    if (!this.isCurrentClaim(task)) return;
    const now = new Date().toISOString();
    const current = this.store.getResearchTermMarkerTask(task.id);
    if (!current || !this.isCurrentClaim(task)) return;
    await this.store.updateResearchTermMarkerTask({
      ...current,
      status: "failed",
      retryable,
      validation: undefined,
      selection: undefined,
      error: { code, message },
      updatedAt: now,
      completedAt: now,
    });
  }

  private scheduleRecovery(): void {
    if (this.recoveryScheduled) return;
    this.recoveryScheduled = true;
    setImmediate(() => {
      this.recoveryScheduled = false;
      void this.resumeTasks().catch(() => undefined);
    });
  }

  private scheduleTask(id: string): void {
    if ((this.options.autoRunSubmittedTasks ?? this.options.autoRunTasks) === false) return;
    const task = this.store.getResearchTermMarkerTask(id);
    if (!task || !this.isActiveSession(task.sessionId)) return;
    this.scheduledTasks += 1;
    setImmediate(() => {
      this.scheduledTasks -= 1;
      void this.processTask(id).catch(() => undefined);
    });
  }
}

function isClosedBlock(content: string, block: ReturnType<typeof deriveMessageBlocks>[number]): boolean {
  const end = block.startOffset + block.text.length;
  return /^(?:\r?\n)[\t ]*(?:\r?\n)/.test(content.slice(end));
}

function blockKey(block: ReturnType<typeof deriveMessageBlocks>[number]): string {
  return `${block.ordinal}:${hashBodyContent(block.text)}`;
}

function validateEntityCandidates(
  messageId: string,
  content: string,
  raw: string,
  allowedBlocks: ReadonlySet<number>,
  concepts: readonly ResearchConceptEntry[],
  entities: readonly ResearchTermEntityEntry[],
  markerPreferences: WeakMarkerPreferences = DEFAULT_WEAK_MARKERS,
): { groups: ResearchTermEntityRegistration[]; validation: ResearchTermMarkerValidationSummary; conflictingRanges: ResearchTextRange[] } {
  const parsed: unknown = JSON.parse(raw);
  if (!isObject(parsed)) throw new SyntaxError("Term-marker output must be an object");
  if (parsed.format === "names" && Array.isArray(parsed.entities)) {
    const candidates = parsed.focus === "apply" || parsed.focus === "open"
      ? parsed.entities.map(value => isObject(value) ? { ...value, subject: false } : value) : parsed.entities;
    parsed.entities = locateNamedEntities(content, candidates, allowedBlocks, markerPreferences);
  }
  const sourceConflicts = Array.isArray(parsed.semanticReviewSource)
    ? validateEntityCandidates(messageId, content, JSON.stringify({ entities: parsed.semanticReviewSource }),
      allowedBlocks, concepts, entities, markerPreferences).conflictingRanges : [];
  const validation: ResearchTermMarkerValidationSummary = {
    entities: { received: 0, accepted: 0, discarded: 0, reasons: {} },
    mentions: { received: 0, accepted: 0, discarded: 0, reasons: {} },
  };
  const headingRanges = termMarkerHeadingRanges(content);
  // 旧 provider 的回答内分组仍可升级；正式抽取使用 entities。
  if (parsed.entities === undefined) {
    if (!Array.isArray(parsed.mentions)) throw new SyntaxError("Term-marker output must contain mentions");
    validation.mentions.received = parsed.mentions.length;
    const markers = validateMentionCandidates(messageId, content, parsed.mentions,
      allowedBlocks, concepts, validation, headingRanges)
      .filter(marker => marker.markerKind !== "insight" && weakMarkerEnabled(marker, markerPreferences));
    const groups = new Map<string, TermMarker[]>();
    for (const marker of markers) {
      const key = `${marker.entityId}:${marker.conceptNodeId ?? ""}`;
      groups.set(key, [...(groups.get(key) ?? []), marker]);
    }
    const registrations: ResearchTermEntityRegistration[] = [...groups.values()].map((mentions) => ({
      identitySource: "legacy",
      name: mentions[0]!.text, aliases: [...new Set(mentions.map((marker) => marker.text))], category: mentions[0]!.category,
      description: deriveMessageBlocks(content)[mentions[0]!.blockOrdinal]?.text ?? "", markers: mentions,
    }));
    validation.entities.received = registrations.length;
    return finishCandidateValidation(markerPreferences.concept ? registrations : [], validation);
  }
  if (!Array.isArray(parsed.entities)) throw new SyntaxError("Term-marker output must contain entity groups");
  // 同一输入目录贯穿本次模型调用，禁止接受调用结束后才新增或其他会话的 ID。
  const catalog = new Map(entities.map((entity) => [entity.id, entity]));
  const localIds = new Map<string, number>();
  for (const value of parsed.entities) {
    if (isObject(value) && typeof value.entityId === "string") {
      localIds.set(value.entityId, (localIds.get(value.entityId) ?? 0) + 1);
    }
  }
  validation.entities.received = parsed.entities.length;
  const groups: ResearchTermEntityRegistration[] = [];
  for (const value of parsed.entities) {
    const mentionCount = isObject(value) && Array.isArray(value.mentions) ? value.mentions.length : 0;
    validation.mentions.received += mentionCount;
    const discardGroup = (reason: string): void => {
      discardCandidates(validation.entities, reason);
      discardCandidates(validation.mentions, reason, mentionCount);
    };
    if (!isObject(value)) { discardGroup("invalid_entity"); continue; }
    if (value.subject === true) { discardGroup("current_subject"); continue; }
    if (value.subject !== undefined && typeof value.subject !== "boolean") { discardGroup("invalid_subject"); continue; }
    const group = value as Partial<ResearchTermEntityCandidate>;
    if (group.markerKind !== undefined && group.markerKind !== "concept" && group.markerKind !== "insight") {
      discardGroup("invalid_marker_kind"); continue;
    }
    const markerKind = group.markerKind ?? "concept";
    if (!markerPreferences[markerKind]) { discardGroup("disabled_marker_kind"); continue; }
    if (typeof group.entityId !== "string" || !ENTITY_ID.test(group.entityId)) { discardGroup("invalid_entity_id"); continue; }
    // 所有重复局部身份均拒绝，不能由候选顺序决定哪个分组获胜。
    if (localIds.get(group.entityId)! > 1) { discardGroup("duplicate_entity_id"); continue; }
    if (typeof group.name !== "string" || !group.name.trim() || !Array.isArray(group.aliases)
      || group.aliases.some((alias) => typeof alias !== "string" || !alias.trim())
      || typeof group.description !== "string" || !group.description.trim()
      || !TERM_CATEGORIES.has(group.category as TermCategory) || !Array.isArray(group.mentions)
      || (group.explorationQuestion !== undefined && typeof group.explorationQuestion !== "string")) {
      discardGroup("invalid_entity"); continue;
    }
    const existing = typeof group.existingEntityId === "string" ? catalog.get(group.existingEntityId) : undefined;
    if (group.existingEntityId !== undefined && !existing) { discardGroup("entity_not_in_catalog"); continue; }
    if (existing && (existing.markerKind ?? "concept") !== markerKind) { discardGroup("marker_kind_mismatch"); continue; }
    const concept = concepts.find(entry => entry.nodeId === (existing?.conceptNodeId ?? group.conceptNodeId));
    if (concept && (concept.markerKind ?? "concept") !== markerKind) { discardGroup("marker_kind_mismatch"); continue; }
    if (group.conceptNodeId !== undefined && (!concepts.some((concept) => concept.nodeId === group.conceptNodeId)
      || (existing?.conceptNodeId && existing.conceptNodeId !== group.conceptNodeId))) {
      discardGroup("invalid_concept_binding"); continue;
    }
    const conceptNodeId = existing?.conceptNodeId ?? group.conceptNodeId;
    const names = new Set([group.name, ...group.aliases].map(normalizeEntityName));
    const mentions = validateMentionCandidates(messageId, content,
      group.mentions.map((mention) => isObject(mention) ? { ...mention, entityId: group.entityId, category: group.category,
        conceptNodeId, markerKind, explorationQuestion: group.explorationQuestion } : mention),
      allowedBlocks, concepts, validation, headingRanges).filter(marker => {
        if (isEntityNameRange(marker.text, names)) return true;
        discardCandidates(validation.mentions, "not_entity_name");
        return false;
      });
    groups.push({ markerKind, name: group.name.trim(), aliases: group.aliases.map((alias) => alias.trim()), category: group.category as TermCategory,
      description: group.description.trim(), existingEntityId: existing?.id, conceptNodeId, markers: mentions });
  }
  return finishCandidateValidation(groups, validation, sourceConflicts);
}

/** The model groups meanings; exact text projection supplies every position and the source context. */
export function locateNamedEntities(content: string, candidates: unknown[], allowedBlocks: ReadonlySet<number>, preferences: WeakMarkerPreferences,
  sourceBlocks?: ReturnType<typeof deriveMessageBlocks>): unknown[] {
  const source = normalizeBodyContent(content);
  const blocks = sourceBlocks ?? deriveMessageBlocks(source);
  const projection = projectMarkdownDocument(source);
  const visible = markdownStableVisibleText(projection);
  const nodes: MarkdownProjectionNode[] = [];
  const collect = (node: MarkdownProjectionNode): void => { nodes.push(node); node.children.forEach(collect); };
  collect(projection.root);
  const blocked = nodes.filter(node => node.kind === "element" && /^(?:h[1-6]|a|code|pre|button)$/.test(node.tagName ?? ""));
  const containers = nodes.filter(node => node.kind === "element" && /^(?:p|li|td|th)$/.test(node.tagName ?? ""));
  const owners = new Map<string, Set<number>>();
  const eligible = new Set<number>();
  candidates.forEach((value, index) => {
    if (!isObject(value) || typeof value.name !== "string" || !value.name.trim()
      || (value.aliases !== undefined && (!Array.isArray(value.aliases) || value.aliases.some(alias => typeof alias !== "string" || !alias.trim())))
      || (value.markerKind !== undefined && value.markerKind !== "concept" && value.markerKind !== "insight")
      || !preferences[(value.markerKind ?? "concept") as "concept" | "insight"]
      || (value.category !== undefined && !TERM_CATEGORIES.has(value.category as TermCategory))) return;
    eligible.add(index);
    for (const name of [value.name, ...(Array.isArray(value.aliases) ? value.aliases : [])]) {
      if (typeof name !== "string") continue;
      const normalized = normalizeTerm(name);
      const groups = owners.get(normalized) ?? new Set<number>();
      groups.add(index); owners.set(normalized, groups);
    }
  });
  const automatic = new Set<number>();
  const asciiLowerVisible = toAsciiLower(visible);
  const expanded = candidates.map((value, index) => {
    if (!isObject(value) || typeof value.name !== "string" || !value.name.trim()
      || (value.aliases !== undefined && (!Array.isArray(value.aliases)
        || value.aliases.some(alias => typeof alias !== "string" || !alias.trim())))) return value;
    const names = new Set([value.name, ...((value.aliases ?? []) as string[])]);
    const mentions: Array<{ blockOrdinal: number; text: string; startOffset: number; endOffset: number }> = [];
    const seen = new Set<string>();
    const collectMatches = (haystack: string, needle: string): number => {
      let matchedCount = 0;
      let start = haystack.indexOf(needle);
      while (start !== -1) {
        const end = start + needle.length;
        // A name such as REST must not acquire unrelated RESTful / FOREST positions.
        const wordBoundary = !(/^[A-Za-z0-9_]/.test(needle) && /[A-Za-z0-9_]/.test(visible[start - 1] ?? ""))
          && !(/[A-Za-z0-9_]$/.test(needle) && /[A-Za-z0-9_]/.test(visible[end] ?? ""));
        const exactVisible = visible.slice(start, end);
        const mapped = wordBoundary ? resolveMarkdownVisibleRange(projection, { start, end }, exactVisible) : undefined;
        if (mapped) {
          const range = mapped.sourceRange;
          const block = blocks.find(candidate => allowedBlocks.has(candidate.ordinal)
            && range.start >= candidate.startOffset && range.end <= candidate.startOffset + candidate.text.length);
          if (block && !blocked.some(node => range.start < node.sourceRange.end && range.end > node.sourceRange.start)
            && containers.some(node => range.start >= node.sourceRange.start && range.end <= node.sourceRange.end)) {
            const startOffset = range.start - block.startOffset;
            const endOffset = range.end - block.startOffset;
            const key = `${block.ordinal}:${startOffset}:${endOffset}`;
            if (!seen.has(key)) {
              seen.add(key);
              mentions.push({ blockOrdinal: block.ordinal, text: source.slice(range.start, range.end), startOffset, endOffset });
            }
            matchedCount += 1;
          }
        }
        start = haystack.indexOf(needle, start + 1);
      }
      return matchedCount;
    };
    if (value.mentions === undefined && eligible.has(index)) automatic.add(index);
    if (value.mentions === undefined && eligible.has(index)) for (const name of names) {
      // Ambiguous names, including an excluded subject's homonym, need explicit model-selected locations.
      if (owners.get(normalizeTerm(name))!.size > 1) continue;
      const exactMatches = collectMatches(visible, name);
      if (exactMatches === 0 && /[A-Za-z]/.test(name)) {
        collectMatches(asciiLowerVisible, toAsciiLower(name));
      }
    }
    const located = value.mentions ?? mentions;
    const firstBlock = Array.isArray(located) && isObject(located[0]) && typeof located[0].blockOrdinal === "number"
      ? blocks[located[0].blockOrdinal] : undefined;
    return { ...value, entityId: `named-${index}`, aliases: value.aliases ?? [], category: value.category ?? "concept",
      description: firstBlock?.text ?? value.name, mentions: located };
  });
  // Substrings found by the program are not independent semantic proposals. Keep the strictly longer
  // candidate span (automatic or explicit) when an automatically located mention overlaps or nests inside it.
  // Equal-length/explicit semantic conflicts still go through finishCandidateValidation.
  const allMentions = expanded.flatMap((value, index) => {
    if (!eligible.has(index) || !isObject(value) || !Array.isArray(value.mentions)) return [];
    return value.mentions.flatMap((mention): Array<{ blockOrdinal: number; startOffset: number; endOffset: number }> => {
      if (!isObject(mention) || typeof mention.blockOrdinal !== "number" || !Number.isSafeInteger(mention.blockOrdinal)) return [];
      if (typeof mention.startOffset === "number" && typeof mention.endOffset === "number") {
        return [{ blockOrdinal: mention.blockOrdinal, startOffset: mention.startOffset, endOffset: mention.endOffset }];
      }
      const block = blocks.find(candidate => candidate.ordinal === mention.blockOrdinal);
      if (!block || typeof mention.text !== "string" || !mention.text.trim()) return [];
      const range = resolveCandidateRange(block.text, mention.text, mention as Partial<ResearchTermMarkerCandidate>);
      return range ? [{ blockOrdinal: mention.blockOrdinal, ...range }] : [];
    });
  });
  return expanded.map((value, index) => {
    if (!automatic.has(index) || !isObject(value) || !Array.isArray(value.mentions)) return value;
    const mentions = value.mentions.filter(mention => !allMentions.some(other =>
      other.blockOrdinal === mention.blockOrdinal
      && other.startOffset < mention.endOffset
      && mention.startOffset < other.endOffset
      && (other.endOffset - other.startOffset) > (mention.endOffset - mention.startOffset)));
    return { ...value, mentions, description: blocks[mentions[0]?.blockOrdinal]?.text ?? value.name };
  });
}

function toAsciiLower(value: string): string {
  return value.replace(/[A-Z]/g, char => char.toLowerCase());
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function discardCandidates(counts: ResearchTermMarkerValidationSummary["mentions"], reason: string, count = 1): void {
  if (!count) return;
  counts.discarded += count;
  counts.reasons[reason] = (counts.reasons[reason] ?? 0) + count;
}

/** 冲突只移除实际争抢的提及；同实体其他位置与无关分组仍可登记。 */
function finishCandidateValidation(
  groups: ResearchTermEntityRegistration[],
  validation: ResearchTermMarkerValidationSummary,
  excludedRanges: readonly ResearchTextRange[] = [],
): { groups: ResearchTermEntityRegistration[]; validation: ResearchTermMarkerValidationSummary; conflictingRanges: ResearchTextRange[] } {
  const positions = groups.flatMap((group) => group.markers.map((marker) => ({ group, marker })))
    .sort((a, b) => a.marker.blockOrdinal - b.marker.blockOrdinal || a.marker.startOffset - b.marker.startOffset);
  const conflicts = new Set<TermMarker>();
  for (const { marker } of positions) {
    const range = marker.location!.sourceRange;
    if (excludedRanges.some(excluded => range.startOffset < excluded.endOffset && excluded.startOffset < range.endOffset)) conflicts.add(marker);
  }
  for (let index = 0; index < positions.length; index += 1) {
    const left = positions[index]!;
    for (let next = index + 1; next < positions.length; next += 1) {
      const right = positions[next]!;
      if (left.marker.blockOrdinal !== right.marker.blockOrdinal || right.marker.startOffset >= left.marker.endOffset) break;
      if (left.group !== right.group) { conflicts.add(left.marker); conflicts.add(right.marker); }
    }
  }
  const accepted = groups.flatMap((group) => {
    const seen = new Set<string>();
    const markers = group.markers.filter((marker) => {
      if (conflicts.has(marker)) { discardCandidates(validation.mentions, "conflicting_location"); return false; }
      const location = `${marker.blockOrdinal}:${marker.startOffset}:${marker.endOffset}`;
      if (seen.has(location)) { discardCandidates(validation.mentions, "duplicate_location"); return false; }
      seen.add(location);
      return true;
    });
    if (!markers.length) { discardCandidates(validation.entities, "no_valid_mentions"); return []; }
    validation.mentions.accepted += markers.length;
    return [{ ...group, markers }];
  });
  validation.entities.accepted = accepted.length;
  // 保留被丢弃提及的完整范围，不能只删除 marker 后又由幸存实体的别名重新生成。
  const conflictingRanges = [...new Map([...excludedRanges, ...[...conflicts].map(marker => marker.location!.sourceRange)].map((range) => {
    return [`${range.startOffset}:${range.endOffset}`, range];
  })).values()].sort((left, right) => left.startOffset - right.startOffset || left.endOffset - right.endOffset);
  return { groups: accepted, validation, conflictingRanges };
}

function validateMentionCandidates(
  messageId: string,
  content: string,
  mentions: readonly unknown[],
  allowedBlocks: ReadonlySet<number>,
  concepts: readonly ResearchConceptEntry[],
  validation: ResearchTermMarkerValidationSummary,
  headingRanges: readonly ResearchTextRange[],
): TermMarker[] {
  const blocks = deriveMessageBlocks(content);
  const reviewedConceptNodeIds = concepts.map((concept) => concept.nodeId);
  const conceptIds = new Set(reviewedConceptNodeIds);
  const markers: TermMarker[] = [];
  const discard = (reason: string): void => discardCandidates(validation.mentions, reason);
  for (const value of mentions) {
    if (!isObject(value)) { discard("invalid_mention"); continue; }
    const candidate = value as Partial<ResearchTermMarkerCandidate>;
    const blockOrdinal = candidate.blockOrdinal;
    if (typeof blockOrdinal !== "number" || !Number.isSafeInteger(blockOrdinal) || !allowedBlocks.has(blockOrdinal)) {
      discard("invalid_block"); continue;
    }
    const block = blocks[blockOrdinal];
    if (!block) { discard("invalid_block"); continue; }
    if (typeof candidate.text !== "string" || !candidate.text.trim()) { discard("invalid_text"); continue; }
    const text = candidate.text.trim();
    const explorationQuestion = typeof candidate.explorationQuestion === "string" ? candidate.explorationQuestion.trim() : undefined;
    if (!TERM_CATEGORIES.has(candidate.category as TermCategory) || typeof candidate.entityId !== "string" || !ENTITY_ID.test(candidate.entityId)) {
      discard("invalid_identity"); continue;
    }
    if (candidate.conceptNodeId !== undefined && (typeof candidate.conceptNodeId !== "string" || !conceptIds.has(candidate.conceptNodeId))) {
      discard("invalid_concept_binding"); continue;
    }
    if (/\[\[(?:concept|entity|abbreviation|notation):/i.test(candidate.text)) { discard("control_marker"); continue; }
    const range = resolveCandidateRange(block.text, candidate.text, candidate);
    if (!range) { discard("unresolved_location"); continue; }
    const { startOffset, endOffset } = range;
    const absoluteStart = block.startOffset + startOffset;
    const absoluteEnd = block.startOffset + endOffset;
    if (headingRanges.some(range => absoluteStart < range.endOffset && absoluteEnd > range.startOffset)) {
      discard("heading_location"); continue;
    }
    const mentionHash = createHash("sha256").update(`${messageId}:${absoluteStart}:${absoluteEnd}:${text}`).digest("hex").slice(0, 20);
    markers.push({
      markerKind: candidate.markerKind ?? "concept",
      mentionId: `mention:${mentionHash}`,
      entityId: `entity:${messageId}:${candidate.entityId}`,
      ...(candidate.conceptNodeId ? { conceptNodeId: candidate.conceptNodeId } : {}),
      reviewedConceptNodeIds,
      ...(explorationQuestion ? { explorationQuestion } : {}),
      text,
      blockOrdinal: block.ordinal,
      startOffset,
      endOffset,
      category: candidate.category as TermCategory,
      location: {
        contentId: messageId,
        bodyVersionId: researchBodyVersionId(messageId, content),
        sourceRange: { startOffset: absoluteStart, endOffset: absoluteEnd },
        exact: text,
      },
    });
  }
  return markers.sort((left, right) => left.blockOrdinal - right.blockOrdinal || left.startOffset - right.startOffset);
}

/** 同次抽取给出名称与逐字上下文，程序只解析唯一位置。 */
function resolveCandidateRange(
  blockText: string,
  text: string,
  candidate: Partial<ResearchTermMarkerCandidate>,
): { startOffset: number; endOffset: number } | undefined {
  const exact = text.trim();
  const leadingWhitespace = text.length - text.trimStart().length;
  if (candidate.prefix !== undefined || candidate.suffix !== undefined) {
    const prefix = candidate.prefix === undefined ? "" : candidate.prefix;
    const suffix = candidate.suffix === undefined ? "" : candidate.suffix;
    if (typeof prefix !== "string" || typeof suffix !== "string") return undefined;
    const selector = prefix + text + suffix;
    const match = blockText.indexOf(selector);
    if (match >= 0 && blockText.indexOf(selector, match + 1) < 0) {
      const startOffset = match + prefix.length + leadingWhitespace;
      return { startOffset, endOffset: startOffset + exact.length };
    }
    return undefined;
  } else {
    let proposedStart = candidate.startOffset;
    let proposedEnd = candidate.endOffset;
    if (typeof proposedStart === "number" && typeof proposedEnd === "number"
      && blockText.slice(proposedStart, proposedEnd) === text) {
      proposedStart += leadingWhitespace;
      proposedEnd -= text.length - text.trimEnd().length;
    }
    if (typeof proposedStart === "number" && typeof proposedEnd === "number"
      && Number.isSafeInteger(proposedStart) && Number.isSafeInteger(proposedEnd)
      && proposedStart >= 0 && proposedEnd > proposedStart && proposedEnd <= blockText.length
      && blockText.slice(proposedStart, proposedEnd) === exact) {
      return { startOffset: proposedStart, endOffset: proposedEnd };
    }
  }
  // 唯一的逐字 text 自身就是充分的文本选择器，复用旧数值范围的确定性校正规则。
  const startOffset = blockText.indexOf(exact);
  if (startOffset < 0 || blockText.indexOf(exact, startOffset + 1) >= 0) return undefined;
  return { startOffset, endOffset: startOffset + exact.length };
}

function rebaseMarkers(messageId: string, content: string, markers: readonly TermMarker[]): TermMarker[] {
  const blocks = deriveMessageBlocks(content);
  const bodyVersionId = researchBodyVersionId(messageId, content);
  return markers.flatMap((marker) => {
    const block = blocks[marker.blockOrdinal];
    if (!block || block.text.slice(marker.startOffset, marker.endOffset) !== marker.text) return [];
    return [{
      ...marker,
      location: {
        contentId: messageId,
        bodyVersionId,
        sourceRange: {
          startOffset: block.startOffset + marker.startOffset,
          endOffset: block.startOffset + marker.endOffset,
        },
        exact: marker.text,
      },
    }];
  });
}

function normalizeTerm(value: string): string {
  return value.normalize("NFKC").trim().toLocaleLowerCase();
}

function normalizeEntityName(value: string): string {
  return normalizeTerm(markdownStableVisibleText(projectMarkdownDocument(value)));
}

/** A display span may contain adjacent confirmed aliases, but no descriptive words between them. */
function isEntityNameRange(text: string, names: ReadonlySet<string>): boolean {
  let remaining = normalizeEntityName(text);
  const orderedNames = [...names].filter(Boolean).sort((a, b) => b.length - a.length);
  while (remaining) {
    const name = orderedNames.find(candidate => remaining.startsWith(candidate));
    if (!name) return false;
    remaining = remaining.slice(name.length);
    if (!remaining || /^[\s)）]*$/.test(remaining)) return true;
    const separator = remaining.match(/^[\s()（）,，、/／=＝]+/)?.[0];
    if (!separator) return false;
    remaining = remaining.slice(separator.length);
    if (!remaining) return false;
  }
  return false;
}
