import { randomUUID } from "node:crypto";
import { createAbortReason, type PhysicalAbortReasonCode } from "@clew/model-gateway";
import {
  DEFAULT_COMPOSER_PREFERENCES,
  deriveMessageBlocks,
  normalizeBodyContent,
  researchBodyVersionId,
  researchBodyVersionIsContentPrefix,
  researchTermPreviewMarkerKey,
  resolveExplanationMode,
  validateResearchTermPreviewInput,
  type ExplanationMode,
  type MessageProcessStep,
  type PersonalizationPreferences,
  type ResearchExecutionIntent,
  type ResearchMessageBodyRecord,
  type ResearchNodeRecord,
  type ResearchSelectionRecord,
  type ResearchSessionRecord,
  type ResearchTermPreviewAccepted,
  type ResearchTermPreviewEvent,
  type ResearchTermPreviewInput,
  type ResearchTermPreviewRecord,
  type TermMarker,
  type WeakMarkerPreferences,
} from "@clew/capture-contracts";
import { referenceReadingContext } from "./node-context-reference.js";
import { canSearchAnswerText, selectionExplanationQuestion, StreamingWriteCoalescer } from "./direct-chat.js";
import { AnswerExecutionError, subscriptionAnswerFailure } from "./answer-errors.js";
import type { DirectChatInputMessage } from "./direct-chat-prompt.js";
import { finalizePreviewProcessSteps, type DeepResearchStore } from "./store.js";
import { ParentChainContextService } from "./parent-chain-context.js";
import { ResearchConflictError, ResearchSessionService, isTrashed } from "./research.js";
import { validateTermMarkers } from "./term-detection.js";
import { resolveTermPreviewSource, resolveExplanationSelectionSource, resolveSelectionTermMarker, sameExplanationPosition } from "./term-preview-source.js";
import { projectMarkdownDocument, projectMarkdownSourceRange } from "@clew/markdown-projection";

export const TERM_PREVIEW_PROMPT_VERSION = "term-preview-v19-anchor-tools";
const MAX_CONTEXT_EXCERPT_CHARACTERS = 120;

export class ResearchTermPreviewNotFoundError extends Error {}
export class ResearchTermPreviewValidationError extends Error {}
/** 会话处于回收站或单向展开冲突时拒绝变更类请求。 */
export class ResearchTermPreviewConflictError extends Error {
  constructor(
    message: string,
    readonly code: "session_in_trash" | "already_grown" | "expansion_not_ready" | "expansion_in_progress" = "session_in_trash",
  ) {
    super(message);
  }
}

export interface ResearchTermPreviewServiceOptions {
  onAnswerCompleted?: (task: import("@clew/capture-contracts").ResearchTaskRecord) => Promise<void>;
  /** 划词/弱标记解释进入终态（completed / failed / stopped）后的只读观测回调。 */
  onPreviewTerminal?: (preview: ResearchTermPreviewRecord) => void | Promise<void>;
  research: ResearchSessionService;
  parentChainContext: ParentChainContextService;
  weakMarkerPreferences?: () => WeakMarkerPreferences;
  personalization?: () => PersonalizationPreferences;
  reviewTermMarker?: (nodeId: string, input: ResearchTermPreviewInput) => Promise<TermMarker>;
  autoRunTasks?: boolean;
  autoRunSubmittedTasks?: boolean;
  /** 注入 provider 的测试/离线运行时可立即恢复；正式运行等待持久化模型网关完成重建。 */
  recoverOnConstruct?: boolean;
}

/**
 * 划词与弱标记共用的位置解释任务。节点可以在生成中创建；
 * 节点内的解释消息同步同一任务，重复打开不会再次调用模型。
 */
export class ResearchTermPreviewService {
  private recoveryScheduled = false;
  private closed = false;
  private active = 0;
  private scheduledTasks = 0;
  private activeResumes = 0;
  isIdle(): boolean {
    return this.active === 0 && this.scheduledTasks === 0 && !this.recoveryScheduled && this.activeResumes === 0;
  }
  async shutdown(): Promise<void> {
    this.closed = true;
    for (const controller of this.controllers.values()) controller.abort(createAbortReason("server_shutdown", "service shutdown"));
    await import("./drain.js").then(({ waitForIdle }) => waitForIdle(() => this.active > 0));
  }

  constructor(private readonly store: DeepResearchStore, private readonly options: ResearchTermPreviewServiceOptions) {
    if (options.autoRunTasks !== false && options.recoverOnConstruct !== false) this.scheduleRecovery();
  }

  async start(nodeId: string, input: ResearchTermPreviewInput, idempotencyKey: string): Promise<ResearchTermPreviewAccepted> {
    if (!idempotencyKey.trim()) throw new ResearchTermPreviewValidationError("Idempotency-Key is required");
    if (idempotencyKey.length > 200) throw new ResearchTermPreviewValidationError("Idempotency-Key must not exceed 200 characters");
    try {
      validateResearchTermPreviewInput(input);
    } catch (error) {
      throw new ResearchTermPreviewValidationError(error instanceof Error ? error.message : "Invalid term preview input");
    }

    const node = this.store.getResearchNode(nodeId);
    if (!node) throw new ResearchTermPreviewNotFoundError("Research node not found");
    const session = this.store.getResearchSession(node.sessionId);
    if (!session) throw new Error("Research node references a missing session");
    if (isTrashed(session)) throw new ResearchTermPreviewConflictError("Research session is in trash");
    const message = this.store.listResearchMessageBodiesByNode(nodeId).find((candidate) => candidate.id === input.messageId);
    // ADR-0029：流式期间即可启动预览。提及闭合后其上下文已固定（正文只往后追加），
    // 失败消息不渲染标记、不提供预览入口。
    if (!message || message.role !== "assistant" || message.status === "failed") {
      throw new ResearchTermPreviewValidationError("Term preview requires a streaming or completed assistant message");
    }

    const persistedMarker = this.validatedMarker(message, input.marker, node);
    await this.options.reviewTermMarker?.(node.id, { messageId: message.id, marker: persistedMarker });
    this.store.listResearchTermEntities(session.id);
    const sourceMessage = this.store.getResearchMessageBody(message.id)!;
    const marker = this.validatedMarker(sourceMessage, input.marker, node);
    const entity = marker.entityId ? this.store.getResearchTermEntity(marker.entityId) : undefined;
    if (!entity || entity.sessionId !== session.id) throw new ResearchTermPreviewValidationError("Term entity is unavailable");
    const selection = buildTermMentionSelection(session, node, sourceMessage, marker);
    if (sourceMessage.status === "completed" && marker.location && selection.anchor.kind === "message") {
      const mapped = projectMarkdownSourceRange(projectMarkdownDocument(normalizeBodyContent(sourceMessage.content)), {
        start: marker.location.sourceRange.startOffset, end: marker.location.sourceRange.endOffset,
      });
      if (!mapped) throw new ResearchTermPreviewValidationError("Term position is not readable");
      selection.text = mapped.exact;
      selection.anchor.exact = mapped.exact;
      selection.anchor.location = { ...marker.location, exact: mapped.exact,
        visibleRange: { startOffset: mapped.visibleRange.start, endOffset: mapped.visibleRange.end } };
      const source = resolveExplanationSelectionSource(this.store, selection);
      if (!source) throw new ResearchTermPreviewValidationError("Term position is no longer available");
      const accepted = await this.startAt(node, sourceMessage, { ...marker, ...source.marker, category: marker.category }, selection, idempotencyKey, "selection");
      return { ...accepted, requestedMarkerKey: termPreviewMarkerKey(sourceMessage.id, marker) };
    }
    return this.startAt(node, sourceMessage, marker, selection, idempotencyKey);
  }

  async startSelection(nodeId: string, selectionId: string, idempotencyKey: string): Promise<ResearchTermPreviewAccepted> {
    if (!idempotencyKey.trim()) throw new ResearchTermPreviewValidationError("Idempotency-Key is required");
    const node = this.store.getResearchNode(nodeId);
    const selection = this.store.getResearchSelection(selectionId);
    if (!node || !selection || (selection.nodeId ?? selection.sessionId) !== node.id || selection.sessionId !== node.sessionId) {
      throw new ResearchTermPreviewValidationError("Selection must belong to this node");
    }
    const source = resolveExplanationSelectionSource(this.store, selection);
    if (!source) throw new ResearchTermPreviewValidationError("Selection source is no longer available");
    const extracted = resolveSelectionTermMarker(this.store, selection);
    const mergedMarker: TermMarker = extracted
      ? { ...extracted, ...source.marker, category: extracted.category }
      : source.marker;
    return this.startAt(node, source.message, mergedMarker, selection, idempotencyKey, "selection");
  }

  private async startAt(node: ResearchNodeRecord, sourceMessage: ResearchMessageBodyRecord, marker: TermMarker,
    selection: ResearchSelectionRecord, idempotencyKey: string, sourceKind?: "selection"): Promise<ResearchTermPreviewAccepted> {
    const session = this.store.getResearchSession(node.sessionId)!;
    const existing = this.store.findResearchTermPreview(node.id, termPreviewMarkerKey(sourceMessage.id, marker))
      ?? this.store.listResearchTermPreviewsByNode(node.id).find(preview => preview.messageId === sourceMessage.id
        && sameExplanationPosition(sourceMessage, preview.marker, marker));
    const finalSession = this.store.getResearchSession(session.id);
    if (!finalSession || isTrashed(finalSession) || (finalSession.status !== "active" && !existing)) {
      throw new ResearchTermPreviewConflictError("Research session is unavailable");
    }
    if (existing) {
      const source = resolveTermPreviewSource(this.store, existing);
      if (!source) throw new ResearchTermPreviewValidationError("Term preview source no longer matches the message");
      if (existing.status === "queued" && finalSession.status === "active") this.scheduleTask(existing.id);
      return { preview: existing, selection: source.selection };
    }
    const now = selection.createdAt;
    const mode = resolveExplanationMode(this.options.weakMarkerPreferences?.());
    const savedNodePreferences = node.composerPreferences ?? DEFAULT_COMPOSER_PREFERENCES;
    const replacedSelection = this.options.research.fallbackDeletedPlatformSelection(savedNodePreferences.modelSelection);
    const nodePreferences = replacedSelection && replacedSelection !== savedNodePreferences.modelSelection
      ? { ...savedNodePreferences, modelSelection: replacedSelection }
      : savedNodePreferences;
    const executionIntent = await this.options.research.resolveExplanationExecutionIntent(nodePreferences, mode);
    const preview: ResearchTermPreviewRecord = {
      executionIntent,
      mode,
      sourceKind,
      generationAttempt: 1,
      id: randomUUID(),
      sessionId: session.id,
      nodeId: node.id,
      messageId: sourceMessage.id,
      marker: { ...marker, conceptNodeId: undefined },
      entityId: marker.entityId,
      markerKey: termPreviewMarkerKey(sourceMessage.id, marker),
      idempotencyKey: idempotencyKey.trim(),
      selectionId: selection.id,
      status: "queued",
      content: "",
      retryable: false,
      provider: executionIntent.model.provider,
      model: executionIntent.model.model,
      promptVersion: TERM_PREVIEW_PROMPT_VERSION,
      createdAt: now,
      updatedAt: now,
    };
    preview.answerInput = this.answerInput(preview, node, sourceMessage);
    // 事务中按本处版本与范围复用任务，抵御重复点击、不同幂等键和服务对象同时提交。
    const accepted = await this.store.createResearchTermPreview(preview, selection);
    if (accepted.preview.status === "queued" && finalSession.status === "active") this.scheduleTask(accepted.preview.id);
    return accepted;
  }

  /** 单向「深度展开」：仅允许未生长子节点的已完成紧凑解释展开为完整详讲，展开期间原紧凑版保持完好。 */
  async expandPreview(id: string): Promise<ResearchTermPreviewRecord> {
    const current = this.getPreview(id);
    const session = this.store.getResearchSession(current.sessionId);
    if (!session || isTrashed(session) || session.status !== "active") {
      throw new ResearchTermPreviewConflictError("Research session is unavailable");
    }
    if (current.conceptNodeId) {
      throw new ResearchTermPreviewConflictError("已创建子节点，不支持再在弹窗中深度展开。", "already_grown");
    }
    if (current.expanding?.status === "queued" || current.expanding?.status === "running") {
      if (current.expanding.status === "queued") this.scheduleTask(current.id);
      return current;
    }
    if (current.status !== "completed" || !current.content.trim()) {
      throw new ResearchTermPreviewConflictError("解释尚未完成，暂不支持深度展开。", "expansion_not_ready");
    }
    if ((current.mode ?? "compact") === "detailed") return current;
    const node = this.store.getResearchNode(current.nodeId);
    const recovered = (current.expansionError?.code === "quota_exhausted" || current.completionMetadata?.quotaStopped === true)
      ? await this.options.research.resolveQuotaRecoveryPreferences(current.nodeId)
      : undefined;
    const savedNodePreferences = recovered ?? node?.composerPreferences ?? DEFAULT_COMPOSER_PREFERENCES;
    const replacedSelection = this.options.research.fallbackDeletedPlatformSelection(savedNodePreferences.modelSelection);
    const nodePreferences = replacedSelection && replacedSelection !== savedNodePreferences.modelSelection
      ? { ...savedNodePreferences, modelSelection: replacedSelection }
      : savedNodePreferences;
    const executionIntent = await this.options.research.resolveExplanationExecutionIntent(nodePreferences, "detailed");
    let queued: ResearchTermPreviewRecord;
    try {
      queued = await this.store.queueResearchTermPreviewExpansion(current.id, {
        executionIntent,
        provider: executionIntent.model.provider,
        model: executionIntent.model.model,
        promptVersion: TERM_PREVIEW_PROMPT_VERSION,
      });
    } catch (error) {
      if (error instanceof ResearchConflictError) {
        throw new ResearchTermPreviewConflictError(
          error.message,
          error.code === "already_grown" || error.code === "expansion_not_ready" || error.code === "expansion_in_progress"
            ? error.code
            : "session_in_trash",
        );
      }
      throw error;
    }
    if (queued.expanding?.status === "queued") this.scheduleTask(queued.id);
    this.options.research.publishTaskEvents(queued.id);
    return queued;
  }

  listForNode(nodeId: string): ResearchTermPreviewRecord[] {
    return this.store.listResearchTermPreviewsByNode(nodeId)
      .filter(preview => Boolean(resolveTermPreviewSource(this.store, preview)));
  }

  getPreview(id: string): ResearchTermPreviewRecord {
    const preview = this.store.getResearchTermPreview(id);
    if (!preview) throw new ResearchTermPreviewNotFoundError("Research term preview not found");
    const session = this.store.getResearchSession(preview.sessionId);
    if (!session || isTrashed(session)) throw new ResearchTermPreviewConflictError("Research session is unavailable");
    return preview;
  }

  getTaskSnapshot(id: string): Extract<ResearchTermPreviewEvent, { type: "snapshot" }> {
    const snapshot = this.store.getResearchTermPreviewSnapshot(this.getPreview(id).id);
    const active = this.activeToolLabels.get(snapshot.preview.id);
    if (!active) return snapshot;
    if (active.target === "expanding" && snapshot.preview.expanding?.status === "running") {
      return {
        ...snapshot,
        preview: {
          ...snapshot.preview,
          expanding: { ...snapshot.preview.expanding, activeToolLabel: active.label },
        },
      };
    }
    if (active.target === "primary" && snapshot.preview.status === "running") {
      return {
        ...snapshot,
        preview: { ...snapshot.preview, activeToolLabel: active.label },
      };
    }
    return snapshot;
  }

  getTaskEvents(id: string, afterId = 0): ResearchTermPreviewEvent[] {
    return this.store.listResearchTermPreviewEvents(this.getPreview(id).id, afterId);
  }

  async retryTask(id: string): Promise<ResearchTermPreviewRecord> {
    const current = this.getPreview(id);
    const session = this.store.getResearchSession(current.sessionId);
    if (!session || isTrashed(session) || session.status !== "active") throw new ResearchTermPreviewConflictError("Research session is unavailable");
    if (current.status === "queued" || current.status === "running" || current.status === "completed") return current;
    if (!current.retryable) {
      throw new ResearchTermPreviewValidationError("Research term preview is not retryable");
    }
    let reroutedIntent: ResearchExecutionIntent | undefined;
    if (current.error?.code === "quota_exhausted") {
      const recovered = await this.options.research.resolveQuotaRecoveryPreferences(current.nodeId);
      if (recovered) {
        const resolved = await this.options.research.resolveExplanationExecutionIntent(recovered, current.mode ?? "compact", {
          omitPersonalization: true,
          omitVisualization: true,
        });
        reroutedIntent = this.options.research.mergeFrozenIntentFieldsOnRecovery(resolved, current.executionIntent);
      }
    }
    if (!reroutedIntent && current.executionIntent) {
      reroutedIntent = await this.options.research.refreshStaleModelIntent(current.executionIntent, (prefs) =>
        this.options.research.resolveExplanationExecutionIntent(prefs, current.mode ?? "compact", {
          omitPersonalization: true,
          omitVisualization: true,
        }),
      );
    }
    const retried = await this.store.resetResearchTermPreview(
      current,
      reroutedIntent?.model.provider ?? current.provider,
      reroutedIntent?.model.model ?? current.model,
      TERM_PREVIEW_PROMPT_VERSION,
      reroutedIntent,
    );
    this.scheduleTask(retried.id);
    this.options.research.publishTaskEvents(retried.id);
    return retried;
  }

  private readonly controllers = new Map<string, AbortController>();
  private readonly activeToolLabels = new Map<string, { target: "primary" | "expanding"; label: string }>();
  private readonly activeProcessSteps = new Map<string, MessageProcessStep[]>();

  async stopTask(id: string, abortReason: PhysicalAbortReasonCode = "user_cancel"): Promise<void> {
    const preview = this.getPreview(id);
    const activeExpansion = preview.expanding?.status === "queued" || preview.expanding?.status === "running";
    if (preview.status !== "queued" && preview.status !== "running" && !activeExpansion) return;
    this.activeToolLabels.delete(id);
    const finalizedSteps = !activeExpansion
      ? finalizePreviewProcessSteps(this.activeProcessSteps.get(id), "stopped", new Date().toISOString())
      : undefined;
    await this.store.stopResearchTermPreview(id, finalizedSteps);
    this.controllers.get(id)?.abort(createAbortReason(abortReason, "term preview stopped"));
    this.options.research.publishTaskEvents(id);
  }

  /** 服务启动或模型配置变更后恢复可继续执行的预览任务。 */
  async resumeTasks(): Promise<number> {
    if (this.closed) return 0;
    this.activeResumes += 1;
    try {
      const interrupted = this.store.failInterruptedResearchTermPreviews();
      const recoverable = this.store.listRecoverableResearchTermPreviews();
      for (const preview of recoverable) await this.processTask(preview.id);
      return interrupted + recoverable.length;
    } finally {
      this.activeResumes -= 1;
    }
  }

  async processTask(id: string): Promise<void> {
    if (this.closed) return;
    this.active += 1;
    let task: ResearchTermPreviewRecord | undefined;
    let runExecutionId: string | undefined;
    let controller: AbortController | undefined;
    const coalescer = new StreamingWriteCoalescer();
    try {
      const current = this.store.getResearchTermPreview(id);
      if (!current) return;
      const isExpanding = current.expanding?.status === "queued" && !current.conceptNodeId;
      if (!isExpanding && current.status !== "queued") return;
      const session = this.store.getResearchSession(current.sessionId);
      const node = this.store.getResearchNode(current.nodeId);
      const message = this.store.getResearchMessageBody(current.messageId);
      if (!session || !node || !message || isTrashed(session) || session.status !== "active") return;

      task = isExpanding
        ? this.store.claimResearchTermPreviewExpansion(
            id,
            current.expanding?.provider ?? current.provider,
            current.expanding?.model ?? current.model,
            TERM_PREVIEW_PROMPT_VERSION,
          )
        : this.store.claimResearchTermPreview(
            id,
            current.provider,
            current.model,
            TERM_PREVIEW_PROMPT_VERSION,
          );
      if (!task) return;
      runExecutionId = isExpanding ? task.expanding?.executionId : task.executionId;
      this.options.research.publishTaskEvents(id);

      try {
        const claimed = task;
        const runMode: ExplanationMode = isExpanding ? "detailed" : (claimed.mode ?? "compact");
        const target: "primary" | "expanding" = isExpanding ? "expanding" : "primary";
        const runExecutionIntent = isExpanding
          ? claimed.expanding?.executionIntent ?? claimed.executionIntent
          : claimed.executionIntent;
        const runProvider = isExpanding ? claimed.expanding?.provider ?? claimed.provider : claimed.provider;
        const runModel = isExpanding ? claimed.expanding?.model ?? claimed.model : claimed.model;
        if (!claimed.answerInput && !resolveTermPreviewSource(this.store, claimed, true)) throw new Error("Term preview source is no longer available");
        const input = claimed.answerInput ?? this.answerInput(claimed, node, message);
        const livePersonalization = this.options.personalization?.();
        const hasExtractedCategory = Boolean(claimed.marker.mentionId || claimed.marker.entityId);
        const materials: NonNullable<DirectChatInputMessage["materials"]> = [
          { title: "选中位置及局部原文语境", source: "selected_answer", content: JSON.stringify({
            selected: claimed.marker.text,
            ...(hasExtractedCategory ? { category: claimed.marker.category } : {}),
            block: claimed.marker.blockOrdinal, start: claimed.marker.startOffset, end: claimed.marker.endOffset,
            paragraph: input.paragraph, sourceQuestion: input.sourceQuestion,
            relatedQuestion: input.explorationQuestion,
          }) },
        ];
        let latestProcessSteps: MessageProcessStep[] = [];
        controller = new AbortController();
        this.controllers.set(id, controller);
        const checkWrite = (ok: boolean) => {
          if (!ok) { controller!.abort(createAbortReason("user_cancel", "term preview execution changed")); throw new Error("Term preview execution changed"); }
          this.options.research.publishTaskEvents(id);
        };
        await this.options.research.answerSelection(
          {
            ...claimed,
            provider: runProvider,
            model: runModel,
            executionIntent: runExecutionIntent,
          },
          claimed.messageId,
          {
            purpose: "term_preview",
            mode: runMode,
            personalization: livePersonalization,
            anchor: {
              kind: "message",
              nodeId: claimed.nodeId,
              messageId: claimed.messageId,
              selectedText: claimed.marker.text,
            },
            maxToolSteps: runMode === "compact" ? 3 : 5,
            maxContextReadChars: runMode === "compact" ? 8_000 : undefined,
            maxTotalContextReadChars: runMode === "compact" ? 12_000 : undefined,
            messages: [{ role: "user", content: input.question, materials }], searchClues: input.searchClues,
            selection: { text: claimed.marker.text, publicParagraph: input.searchClues.includes(input.paragraph) ? input.paragraph : undefined },
            ...(runMode === "detailed"
              ? {
                  onThinking: async (text) => {
                    await coalescer.push("thinking", text, async (combined) => {
                      checkWrite(await this.store.appendResearchTermPreviewThinkingDelta(claimed.id, combined, runExecutionId));
                    });
                  },
                }
              : {}),
            onDelta: async (text) => {
              this.activeToolLabels.delete(id);
              await coalescer.push("body", text, async (combined) => {
                checkWrite(await this.store.appendResearchTermPreviewDelta(claimed.id, combined, runExecutionId));
              });
            },
            onResetBody: async () => {
              await coalescer.flush();
              checkWrite(await this.store.resetResearchTermPreviewContent(claimed.id, runExecutionId));
            },
            onStepsChange: (steps) => {
              latestProcessSteps = [...steps];
              this.activeProcessSteps.set(id, latestProcessSteps);
            },
            onToolActivity: async (label) => {
              if (label) this.activeToolLabels.set(id, { target, label });
              else this.activeToolLabels.delete(id);
              await coalescer.flush();
              checkWrite(await this.store.appendResearchTermPreviewActivity(claimed.id, runExecutionId, label));
            },
            onComplete: async (metadata, webSearch) => {
              this.activeToolLabels.delete(id);
              await coalescer.flush();
              checkWrite(await this.store.completeResearchTermPreview(claimed.id, runExecutionId, {
                completionMetadata: metadata,
                webSearch,
                searchStatus: metadata.searchStatus ?? (webSearch?.citations.length ? "cited" : "not_searched"),
                processSteps: latestProcessSteps.length ? latestProcessSteps : undefined,
              }));
            },
          },
          controller.signal,
        );
        const latest = this.store.getResearchTermPreview(id);
        const saved = latest?.conceptNodeId ? this.store.listResearchTasksByNode(latest.conceptNodeId).find(task => task.id === id) : undefined;
        if (saved?.status === "completed") await this.options.onAnswerCompleted?.(saved).catch(() => undefined);
      } catch (error) {
        this.activeToolLabels.delete(id);
        if (!controller?.signal.aborted) {
          await coalescer.flush().catch(() => undefined);
        }
        const rawMessage = error instanceof Error ? error.message : "";
        const publicFailure = error instanceof AnswerExecutionError ? error.failure : subscriptionAnswerFailure(error);
        const code = publicFailure?.code === "model_not_configured" || /model_not_configured|model is not configured/i.test(rawMessage)
          ? "model_not_configured"
          : publicFailure?.code === "quota_exhausted"
            ? "quota_exhausted"
            : "provider_error";
        const terminalSteps = !isExpanding
          ? finalizePreviewProcessSteps(
              this.activeProcessSteps.get(id),
              controller?.signal.aborted ? "stopped" : "failed",
              new Date().toISOString(),
            )
          : undefined;
        await this.store.failResearchTermPreview(
          task,
          {
            code,
            message: publicFailure?.message ?? (isExpanding
              ? (code === "model_not_configured"
                ? "当前没有可用的 AI 模型，已保留原紧凑解释。"
                : "深度展开失败，已保留原紧凑解释，可以稍后重试。")
              : (code === "model_not_configured"
                ? "当前没有可用的 AI 模型。配置模型后可以重试。"
                : "AI 生成失败。术语和已生成内容已保留，可以稍后重试。")),
          },
          runExecutionId,
          terminalSteps,
        );
        this.options.research.publishTaskEvents(id);
      }
    } finally {
      await coalescer.close();
      if (runExecutionId) this.store.releaseResearchTermPreviewExecution(runExecutionId);
      if (controller && this.controllers.get(id) === controller) {
        this.controllers.delete(id);
        this.activeToolLabels.delete(id);
        this.activeProcessSteps.delete(id);
      }
      this.active -= 1;
      const terminal = this.store.getResearchTermPreview(id);
      if (terminal && (terminal.status === "completed" || terminal.status === "failed")) {
        try {
          await this.options.onPreviewTerminal?.(terminal);
        } catch {
          // 观测回调失败不得影响预览终态或释放逻辑。
        }
      }
    }
  }

  private validatedMarker(message: ResearchMessageBodyRecord | undefined, requested: TermMarker, node: ResearchNodeRecord): TermMarker {
    if (!message || message.sessionId !== node.sessionId || message.nodeId !== node.id || message.role !== "assistant" || message.status === "failed") {
      throw new ResearchTermPreviewValidationError("Term preview source is unavailable");
    }
    const valid = validateTermMarkers(message.content, [rebaseAppendOnlyMarkerLocation(message, requested)]);
    if (!valid.length) throw new ResearchTermPreviewValidationError("Term preview source no longer matches the message");
    const detected = validateTermMarkers(
      message.content,
      this.store.getResearchTermMarkerTaskByMessage(message.id)?.markers ?? [],
    );
    const marker = valid[0];
    const persisted = detected.find((candidate) => sameMarker(candidate, marker));
    if (!persisted) {
      throw new ResearchTermPreviewValidationError("Term marker is not available for preview");
    }
    return persisted;
  }

  private answerInput(preview: ResearchTermPreviewRecord, node: ResearchNodeRecord, message: ResearchMessageBodyRecord): NonNullable<ResearchTermPreviewRecord["answerInput"]> {
    const blocks = deriveMessageBlocks(message.content);
    const start = preview.marker.location?.sourceRange.startOffset ?? blocks[preview.marker.blockOrdinal]?.startOffset ?? 0;
    const end = preview.marker.location?.sourceRange.endOffset ?? start + preview.marker.text.length;
    let paragraph: string;
    try {
      paragraph = referenceReadingContext(message.content, start, end);
    } catch {
      paragraph = blocks.filter(block => block.startOffset < end && block.startOffset + block.text.length > start).map(block => block.text).join("\n\n");
    }
    const exploration = this.options.parentChainContext.buildTermExplorationContext(node.id, message.id);
    const searchClues = [preview.marker.text];
    if (exploration.currentQuestion) searchClues.push(exploration.currentQuestion);
    const history = this.store.listResearchMessageBodiesByNode(node.id);
    const position = history.findIndex(entry => entry.id === message.id);
    const throughSource = history.slice(0, position + 1);
    if (paragraph && canSearchAnswerText(this.store, node.id, throughSource)) searchClues.push(paragraph);
    return {
      question: selectionExplanationQuestion(preview.marker.text), paragraph, searchClues,
      sourceQuestion: exploration.currentQuestion,
    };
  }

  private scheduleTask(id: string): void {
    if ((this.options.autoRunSubmittedTasks ?? this.options.autoRunTasks) === false) return;
    this.scheduledTasks += 1;
    setImmediate(() => {
      this.scheduledTasks -= 1;
      void this.processTask(id).catch(() => undefined);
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
}

/**
 * A closed term keeps the same absolute range while an answer appends later
 * content. The request may reach the service while generation is still streaming
 * or just after it completed. Rebase only when content identity, legacy block
 * offsets, and the exact source slice all still agree; any rewrite still fails.
 */
function rebaseAppendOnlyMarkerLocation(message: ResearchMessageBodyRecord, marker: TermMarker): TermMarker {
  if ((message.status !== "streaming" && message.status !== "completed")
    || !marker.location
    || marker.location.contentId !== message.id) return marker;
  const block = deriveMessageBlocks(message.content)[marker.blockOrdinal];
  if (!block) return marker;
  const sourceRange = {
    startOffset: block.startOffset + marker.startOffset,
    endOffset: block.startOffset + marker.endOffset,
  };
  if (marker.location.sourceRange.startOffset !== sourceRange.startOffset
    || marker.location.sourceRange.endOffset !== sourceRange.endOffset
    || marker.location.exact !== marker.text
    || normalizeBodyContent(message.content).slice(sourceRange.startOffset, sourceRange.endOffset) !== marker.text
    || !researchBodyVersionIsContentPrefix(
      message.id,
      marker.location.bodyVersionId,
      message.content,
      sourceRange.endOffset,
    )) return marker;
  return {
    ...marker,
    location: {
      ...marker.location,
      bodyVersionId: researchBodyVersionId(message.id, message.content),
      sourceRange,
    },
  };
}

export function termPreviewMarkerKey(messageId: string, marker: TermMarker): string {
  return researchTermPreviewMarkerKey(messageId, marker);
}

/**
 * 为一次提及构建来源选区记录（预览锚点与点击生长锚点共用同一构造，
 * 保证锚点的 exact/prefix/suffix 摘录规则一致）。
 */
export function buildTermMentionSelection(
  session: ResearchSessionRecord,
  node: ResearchNodeRecord,
  message: ResearchMessageBodyRecord,
  marker: TermMarker,
): ResearchSelectionRecord {
  const now = new Date().toISOString();
  return {
    id: randomUUID(),
    sessionId: session.id,
    nodeId: node.id,
    anchor: {
      kind: "message",
      messageId: message.id,
      blockOrdinal: marker.blockOrdinal,
      startOffset: marker.startOffset,
      endOffset: marker.endOffset,
      exact: marker.text,
      ...(marker.location ? { location: marker.location } : {}),
      ...selectionContext(message, marker),
    },
    text: marker.text,
    status: "active",
    createdAt: now,
    updatedAt: now,
  };
}

function sameMarker(left: TermMarker, right: TermMarker): boolean {
  return left.text === right.text
    && left.blockOrdinal === right.blockOrdinal
    && left.startOffset === right.startOffset
    && left.endOffset === right.endOffset;
}

function selectionContext(message: ResearchMessageBodyRecord, marker: TermMarker): { prefix?: string; suffix?: string } {
  const block = deriveMessageBlocks(message.content)[marker.blockOrdinal];
  if (!block) return {};
  const prefix = block.text.slice(Math.max(0, marker.startOffset - MAX_CONTEXT_EXCERPT_CHARACTERS), marker.startOffset);
  const suffix = block.text.slice(marker.endOffset, marker.endOffset + MAX_CONTEXT_EXCERPT_CHARACTERS);
  return {
    ...(prefix ? { prefix } : {}),
    ...(suffix ? { suffix } : {}),
  };
}
