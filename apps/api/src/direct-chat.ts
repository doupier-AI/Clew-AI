import { createHash, randomUUID } from "node:crypto";

const STREAMING_COALESCE_WINDOW_MS = 60;

/**
 * Coalesces consecutive high-frequency streaming writes on the same logical channel
 * using leading-edge durability + a 60ms trailing-edge batching window, while
 * guaranteeing deterministic serialized flushing on all non-incremental state
 * boundaries and leak-free `.unref()` timer cleanup.
 */
export class StreamingWriteCoalescer {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private chain: Promise<void> = Promise.resolve();
  private pending: Array<{ channel: string; text: string; flush: (combined: string) => Promise<void> }> = [];
  private disposed = false;
  private failure: unknown;
  private hasFailure = false;
  private lastFlushAt = 0;
  private lastFlushedChannel: string | undefined;
  private inFlight = false;

  constructor(private readonly windowMs = STREAMING_COALESCE_WINDOW_MS) {}

  async push(channel: string, text: string, flush: (combined: string) => Promise<void>): Promise<void> {
    if (this.hasFailure) throw this.failure;
    if (this.disposed || !text) return;

    const now = Date.now();
    const canLead = !this.inFlight
      && this.pending.length === 0
      && !this.timer
      && (this.lastFlushAt === 0 || this.lastFlushedChannel !== channel || now - this.lastFlushAt >= this.windowMs);

    if (canLead) {
      this.inFlight = true;
      const run = this.chain.then(async () => {
        if (this.hasFailure) throw this.failure;
        if (this.disposed) return;
        await flush(text);
        this.lastFlushAt = Date.now();
        this.lastFlushedChannel = channel;
      }).catch((error) => {
        if (!this.hasFailure) {
          this.hasFailure = true;
          this.failure = error;
        }
        throw error;
      }).finally(() => {
        this.inFlight = false;
      });
      this.chain = run.catch(() => undefined);
      await run;
      return;
    }

    const last = this.pending.at(-1);
    if (last && last.channel === channel) {
      last.text += text;
      last.flush = flush;
    } else {
      this.pending.push({ channel, text, flush });
    }
    if (!this.timer) {
      const remaining = this.lastFlushAt > 0
        ? Math.max(1, this.windowMs - (now - this.lastFlushAt))
        : this.windowMs;
      this.timer = setTimeout(() => {
        this.timer = undefined;
        void this.flush().catch(() => undefined);
      }, remaining);
      this.timer.unref?.();
    }
  }

  flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (this.hasFailure) {
      const failure = this.failure;
      return this.chain.then(() => { throw failure; });
    }
    if (this.disposed || this.pending.length === 0) {
      return this.chain;
    }
    const batch = this.pending.splice(0, this.pending.length);
    this.inFlight = true;
    const run = this.chain.then(async () => {
      if (this.hasFailure) throw this.failure;
      for (const item of batch) {
        if (this.disposed) return;
        await item.flush(item.text);
        this.lastFlushedChannel = item.channel;
      }
      this.lastFlushAt = Date.now();
    }).catch((error) => {
      if (!this.hasFailure) {
        this.hasFailure = true;
        this.failure = error;
      }
      throw error;
    }).finally(() => {
      this.inFlight = false;
    });
    this.chain = run.catch(() => undefined);
    return run;
  }

  async close(): Promise<void> {
    this.disposed = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.pending.length = 0;
    await this.chain;
  }
}
import {
  researchBodyVersionId,
  researchContentText,
  researchMessageMaterialReferences,
  sanitizeGroundingUrl,
  type AnswerSearchStatus,
  type DirectChatActivityContext,
  type DirectChatActivityReasonCode,
  type DirectChatActivityStage,
  type ExplanationMode,
  type MessageProcessStep,
  type MessageToolName,
  type NativeWebSearchCall,
  type NativeWebSearchCitation,
  type NativeWebSearchSource,
  type PersonalizationPreferences,
  type ResearchContentBlock,
  type ResearchMessageBodyRecord,
  type ResearchTaskRecord,
  type WebSearchExecutionRoute,
  type WebSearchProviderId,
  type WebSearchResult,
  type WebSearchUsage,
} from "@clew/capture-contracts";
import {
  extractAbortReason,
  ModelProviderAbortedError,
  ModelProviderHttpError,
  ModelProviderTimeoutError,
  type ModelChatMessage,
  type ModelChatToolCall,
  type ToolDefinition,
} from "@clew/model-gateway";
import { AnswerExecutionError, subscriptionAnswerFailure } from "./answer-errors.js";
import {
  buildDirectChatMessages,
  DIRECT_CHAT_PROMPT_VERSION,
  type DirectChatInputMessage,
} from "./direct-chat-prompt.js";
import { resolveDirectChatTimeContext, type DirectChatTimeContext } from "./direct-chat-time-context.js";
import {
  buildToolStepDisplay,
  DirectChatToolExecutor,
  FIXED_DIRECT_CHAT_TOOLS,
  isFatalToolExecutionError,
  mergeWebSearchUsage,
  resolveProcessToolDescriptor,
  type ToolExecutionOutcome,
} from "./direct-chat-tools.js";
import { TavilyCitationStreamSanitizer } from "./direct-chat-web-search.js";
import type { LearningMemoryService } from "./learning-memory.js";
import type { NodeContextChatService, PreviewToolAnchor } from "./node-context-chat.js";
import type { ResearchStore } from "./store.js";
import type { WebSearchContext } from "./web-search-context.js";

export { DIRECT_CHAT_PROMPT_VERSION } from "./direct-chat-prompt.js";

const MAX_TOOL_STEPS = 8;
const TOOLS_DEGRADED_NOTICE = "当前自定义模型端点不支持原生工具调用，已自动降级为基础对话模式（常规对话、文档全文、附件、多引用与分支均照常可用）。";

export function researchSnapshotText(blocks: readonly Pick<ResearchContentBlock, "text" | "tableCell">[]): string {
  return researchContentText(blocks);
}

export interface DirectChatStepToolCall {
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
  rawArgs?: string;
}

export interface DirectChatProvider {
  readonly provider: string;
  readonly model: string;
  readonly contextWindowTokens?: number;
  readonly supportsNativeWebSearch?: boolean;
  prepareWebSearchContext?(
    messages: Array<{ role: "user" | "assistant"; content: string; searchQuestions?: string[] }>,
    signal: AbortSignal,
    timeContext: DirectChatTimeContext,
    task: ResearchTaskRecord,
    provider: WebSearchProviderId,
    options?: { preformattedQuery?: boolean },
  ): Promise<WebSearchContext>;
  prepareTavilyContext?(
    messages: Array<{ role: "user" | "assistant"; content: string; searchQuestions?: string[] }>,
    signal: AbortSignal,
    timeContext: DirectChatTimeContext,
    options?: { preformattedQuery?: boolean },
  ): Promise<{
    call: NativeWebSearchCall;
    sources: NativeWebSearchSource[];
    entries?: Array<{ source: NativeWebSearchSource; content: string }>;
    context: string;
    usage?: WebSearchUsage;
  }>;
  validateWebSearchExecution?(task: ResearchTaskRecord): void;
  /** Primary T1 metered single-hop streaming interface (supports native tools + KV-cache chatMessages). */
  streamDirectChatStep?(input: {
    messages: readonly ModelChatMessage[];
    tools?: readonly ToolDefinition[];
    toolChoice?: "auto" | "required" | "none" | { type: "tool"; toolName: string };
    stepIndex: number;
    purpose?: "document_explanation" | "term_preview";
    task: ResearchTaskRecord;
    signal: AbortSignal;
    onThinking?: (text: string, kind: "summary" | "reasoning_content") => void | Promise<void>;
    onToolCall?: (call: DirectChatStepToolCall) => void | Promise<void>;
    onDone: (done: { model?: string; finishReason?: string; budgetStopped?: boolean }) => void;
  }): AsyncIterable<string>;
  /** Native-search retrieval entry (`retrievalOnly: true`) & legacy test-double compatibility bridge. */
  streamDirectChat?(input: {
    system: string;
    purpose?: "document_explanation" | "term_preview";
    messages: Array<{ role: "user" | "assistant"; content: string }>;
    task: ResearchTaskRecord;
    timeContext: DirectChatTimeContext;
    signal: AbortSignal;
    route: WebSearchExecutionRoute;
    retrievalOnly?: boolean;
    externalWebContext?: string;
    onThinking?: (text: string, kind: "summary" | "reasoning_content") => void | Promise<void>;
    onDone: (done: { model?: string; finishReason?: string; budgetStopped?: boolean; searchEngine?: string; searchUsage?: WebSearchUsage }) => void;
    onWebSearch?: (call: NativeWebSearchCall) => void | Promise<void>;
    onCitation?: (source: NativeWebSearchSource, citation: NativeWebSearchCitation) => void | Promise<void>;
  }): AsyncIterable<string>;
}

/**
 * Selects only the chronological conversation that existed when this task's input
 * was submitted. Uses pure `final_body` (`ResearchMessageBodyRecord`) and preserves
 * frozen submission timestamps so U1..U(n-1) remain byte-identical across turns.
 */
export function directChatMessages(
  allMessages: readonly ResearchMessageBodyRecord[],
  task: Pick<ResearchTaskRecord, "inputMessageId" | "outputMessageId">,
  resolveMaterial?: (contentSnapshotId: string) => string | undefined,
): DirectChatInputMessage[] {
  return eligibleDirectChatMessages(allMessages, task).map((message) => {
    const references = researchMessageMaterialReferences(message);
    const base: DirectChatInputMessage = {
      role: message.role,
      content: message.content,
      ...(message.submittedAt ? { submittedAt: message.submittedAt } : message.role === "user" ? { submittedAt: message.createdAt } : {}),
      ...(message.submittedTimeZone ? { submittedTimeZone: message.submittedTimeZone } : {}),
    };
    if (!references.length) return base;
    return {
      ...base,
      materials: references.map((reference) => ({
        title: reference.title,
        content: resolveMaterial?.(reference.contentSnapshotId),
      })),
    };
  });
}

export function directChatSearchMessages(
  allMessages: readonly ResearchMessageBodyRecord[],
  task: Pick<ResearchTaskRecord, "inputMessageId" | "outputMessageId">,
): Array<{ role: "user" | "assistant"; content: string; searchQuestions?: string[] }> {
  return eligibleDirectChatMessages(allMessages, task).map((message) => {
    const searchQuestions = message.citations?.length
      ? [...message.citations.map((citation) => citation.question?.trim() ?? ""), message.mainQuestion?.trim() ?? ""].filter(Boolean)
      : undefined;
    return {
      role: message.role,
      content: searchQuestions ? searchQuestions.join("\n\n") : message.content,
      ...(searchQuestions ? { searchQuestions } : {}),
    };
  });
}

function eligibleDirectChatMessages(
  allMessages: readonly ResearchMessageBodyRecord[],
  task: Pick<ResearchTaskRecord, "inputMessageId" | "outputMessageId">,
): ResearchMessageBodyRecord[] {
  const inputIndex = allMessages.findIndex((message) => message.id === task.inputMessageId);
  if (inputIndex < 0) throw new Error("Direct chat input message not found");

  const currentInput = allMessages[inputIndex]!;
  if (currentInput.role !== "user" || currentInput.status !== "completed" || !currentInput.content) {
    throw new Error("Direct chat input message is not a completed user message");
  }

  const completeHistory: ResearchMessageBodyRecord[] = [];
  let pendingUser: ResearchMessageBodyRecord | undefined;
  for (const message of allMessages.slice(0, inputIndex)) {
    if (message.role === "user") {
      pendingUser = message.status === "completed" && Boolean(message.content) ? message : undefined;
      continue;
    }
    if (pendingUser && message.contextEligible !== false && message.content && (message.status === "completed" || message.status === "stopped")) {
      if (pendingUser.contextEligible !== false) completeHistory.push(pendingUser);
      completeHistory.push(message);
    }
    pendingUser = undefined;
  }
  return [...completeHistory, currentInput];
}

/** An assistant paragraph can repeat private material from any earlier turn. */
export function canSearchAnswerText(
  store: Pick<ResearchStore, "getResearchNode" | "listResearchTasksByNode">,
  nodeId: string,
  historyThroughAnswer: readonly ResearchMessageBodyRecord[],
): boolean {
  if (store.getResearchNode(nodeId)?.parentNodeId) return false;
  const tasks = new Map(store.listResearchTasksByNode(nodeId).map((task) => [task.outputMessageId, task]));
  return !historyThroughAnswer.some((message) => {
    const intent = tasks.get(message.id)?.executionIntent;
    return message.citations?.length || researchMessageMaterialReferences(message).length || message.knowledgeBaseReferences?.length
      || intent?.taskMode === "material_research" || intent?.knowledgeBases?.length || intent?.memoryKnowledge?.length;
  });
}

export interface PreviewAnswerInput {
  purpose?: "document_explanation" | "term_preview";
  mode?: ExplanationMode;
  personalization?: PersonalizationPreferences;
  anchor?: PreviewToolAnchor;
  maxToolSteps?: number;
  maxContextReadChars?: number;
  maxTotalContextReadChars?: number;
  messages: DirectChatInputMessage[];
  searchClues: string[];
  selection?: { text: string; publicParagraph?: string };
  onThinking?(text: string, kind: "summary" | "reasoning_content"): Promise<void>;
  onDelta(text: string): Promise<void>;
  onResetBody?(): Promise<void>;
  onToolActivity?(label: string | undefined): Promise<void>;
  onStepsChange?(steps: readonly MessageProcessStep[]): void;
  onComplete(metadata: NonNullable<ResearchTaskRecord["completionMetadata"]>, result?: WebSearchResult): Promise<void>;
}

export function selectionExplanationQuestion(text: string): string {
  return "解释一下「" + text + "」。";
}

/**
 * T1 Native-Tool DirectChat Runner.
 * Drives an append-only multi-hop tool loop over Vercel AI SDK / ChatGPT OAuth providers,
 * recording structured `process_steps` while preserving pure `final_body` and 100% static KV Cache prefixes.
 */
export class DirectChatRunner {
  constructor(
    private readonly store: ResearchStore,
    private readonly provider: DirectChatProvider | undefined,
    private readonly beforeTaskCompleted?: (task: ResearchTaskRecord) => void | Promise<void>,
    private readonly memory?: LearningMemoryService,
    private readonly nodeContext?: NodeContextChatService,
  ) {}

  async run(taskId: string, signal: AbortSignal): Promise<void> {
    const queued = this.store.getResearchTask(taskId);
    if (!queued || queued.status !== "queued") return;
    if (queued.executionIntent?.taskMode === "material_research") {
      throw new Error("DirectChatRunner refuses material_research tasks");
    }
    const task = this.store.claimResearchTask(
      taskId,
      queued.provider ?? this.provider?.provider,
      queued.model ?? this.provider?.model,
      DIRECT_CHAT_PROMPT_VERSION,
    );
    if (!task) return;

    await this.answer(task, signal);
  }

  async answer(task: ResearchTaskRecord, signal: AbortSignal, preview?: PreviewAnswerInput): Promise<void> {
    let previewBody = "";
    let previewWeb: WebSearchResult | undefined;
    const coalescer = preview ? undefined : new StreamingWriteCoalescer();
    const currentTask = () => (preview ? task : this.store.getResearchTask(task.id));
    const fail = async (error: NonNullable<ResearchTaskRecord["error"]>) => {
      if (preview) throw new AnswerExecutionError(error);
      await coalescer?.flush().catch(() => undefined);
      await this.store.failResearchTask(currentTask() ?? task, error);
    };
    const complete = async (reason: string | undefined, metadata: NonNullable<ResearchTaskRecord["completionMetadata"]>) => {
      if (preview) return preview.onComplete(metadata, previewWeb);
      await coalescer?.flush();
      await this.notifyBeforeTaskCompleted(task);
      await this.store.completeResearchTask(task.id, reason, metadata);
    };

    const activityStartedAt = Date.now();
    let activityStage: DirectChatActivityStage | undefined;
    let activityContext: DirectChatActivityContext | undefined;
    let activeRoute: WebSearchExecutionRoute = "disabled";
    let usedFallback = false;
    const calls = new Map<string, NativeWebSearchCall>();
    const sources = new Map<string, NativeWebSearchSource>();
    const citations = new Map<string, NativeWebSearchCitation>();
    let searchEngine: string | undefined;
    let searchUsage: WebSearchUsage | undefined;

    const recordActivity = async (
      stage: DirectChatActivityStage,
      status: "started" | "completed" | "failed" | "stopped",
      reasonCode?: DirectChatActivityReasonCode,
    ): Promise<void> => {
      if (preview) return;
      try {
        await this.store.appendDirectChatActivity(task.id, {
          stage,
          status,
          generationAttempt: task.generationAttempt ?? 1,
          route: activeRoute,
          usedFallback,
          callCount: calls.size,
          sourceCount: sources.size,
          elapsedMs: Math.max(0, Date.now() - activityStartedAt),
          ...(reasonCode ? { reasonCode } : {}),
          ...(activityContext ? { context: activityContext } : {}),
        });
      } catch {
        // Activity telemetry must never break the primary answer stream.
      }
    };
    const finishActivity = async (status: "completed" | "failed" | "stopped", reasonCode?: DirectChatActivityReasonCode): Promise<void> => {
      if (!activityStage) return;
      const stage = activityStage;
      activityStage = undefined;
      const currentStatus = currentTask()?.status;
      if (status === "stopped" && (currentStatus === "paused" || currentStatus === "stopped")) {
        activityContext = undefined;
        return;
      }
      if (status === "completed") await coalescer?.flush();
      await recordActivity(stage, status, reasonCode);
      activityContext = undefined;
    };
    const startActivity = async (stage: DirectChatActivityStage, context?: DirectChatActivityContext): Promise<void> => {
      if (activityStage === stage) return;
      await coalescer?.flush();
      await finishActivity("completed");
      activityStage = stage;
      activityContext = context;
      await recordActivity(stage, "started");
    };

    if (!this.provider) {
      await startActivity("requesting_model");
      await finishActivity("failed", "model_unavailable");
      await fail({
        code: "model_not_configured",
        message: "未配置可用的 AI 模型。输入已保存，配置模型后可以重新生成。",
      });
      return;
    }

    const timeContext = resolveDirectChatTimeContext(task);
    const mode = task.executionIntent?.webSearch.mode ?? task.webSearchMode ?? "on_demand";
    const webRequired = mode === "required";

    if (webRequired && !task.executionIntent?.webSearch.availableAtSubmission) {
      await startActivity("requesting_model");
      await finishActivity("failed", "route_unavailable");
      await fail({
        code: "web_search_unavailable",
        message: "提交时冻结的联网路线当前不可用。请检查模型或搜索服务凭证后重试。",
      });
      return;
    }

    const actualProvider = task.executionIntent?.model.provider ?? task.provider ?? this.provider.provider;
    let actualModel = task.model ?? this.provider.model;
    let finishReason: string | undefined;
    let budgetStopped = false;
    let finalBodyReceived = false;
    let nextProcessSeq = 0;

    const saveWebResult = async (status: WebSearchResult["status"]): Promise<void> => {
      if (activeRoute === "disabled") return;
      if (status === "completed") await coalescer?.flush();
      const message = preview ? { id: task.outputMessageId, content: previewBody } : this.store.getResearchMessage(task.outputMessageId);
      if (!message) return;
      const normalizedCitations = [...citations.values()]
        .filter((citation) => sources.has(citation.sourceId))
        .map((citation) => {
          const exact = citation.startOffset !== undefined && citation.endOffset !== undefined
            && Number.isSafeInteger(citation.startOffset) && Number.isSafeInteger(citation.endOffset)
            && citation.startOffset >= 0 && citation.endOffset > citation.startOffset
            && citation.endOffset <= message.content.length;
          return exact ? citation : { id: citation.id, sourceId: citation.sourceId };
        });
      const result: WebSearchResult = {
        route: activeRoute,
        provider: actualProvider,
        ...(searchEngine ? { engine: searchEngine } : {}),
        generationAttempt: task.generationAttempt ?? 1,
        bodyVersionId: researchBodyVersionId(message.id, message.content),
        status,
        usedFallback,
        calls: [...calls.values()],
        sources: [...sources.values()],
        citations: normalizedCitations,
        ...(searchUsage ? { usage: searchUsage } : {}),
      };
      if (preview) previewWeb = result;
      else await this.store.saveWebSearchResult(task.id, result);
    };

    const recordCitation = async (source: NativeWebSearchSource, citation: NativeWebSearchCitation, streamRoute: WebSearchExecutionRoute): Promise<void> => {
      const safeSource = safeNativeSource(source);
      const safeCitation = safeNativeCitation(citation);
      if (!safeSource || !safeCitation || safeCitation.sourceId !== safeSource.id) return;
      sources.set(safeSource.id, safeSource);
      citations.set(safeCitation.id, safeCitation);
      if (!preview) {
        await coalescer?.flush();
        await this.store.appendWebSearchCitation(task.id, streamRoute, usedFallback, safeSource, safeCitation, searchEngine);
      }
    };

    const recordCall = async (call: NativeWebSearchCall): Promise<void> => {
      const normalized = safeNativeCall(call);
      if (!normalized || calls.get(normalized.id)?.status === normalized.status) return;
      calls.set(normalized.id, normalized);
      if (!preview) {
        await coalescer?.flush();
        await this.store.appendWebSearchCall(task.id, activeRoute, usedFallback, normalized, searchEngine);
      }
    };

    const appendBodyDelta = async (delta: string): Promise<void> => {
      if (!delta) return;
      const current = currentTask();
      if (signal.aborted || current?.status === "stopped") throw new DirectChatStoppedError();
      if (current?.status !== "streaming" || (current.generationAttempt ?? 1) !== (task.generationAttempt ?? 1)) {
        throw new Error("Direct chat task left the streaming state");
      }
      if (!finalBodyReceived) await startActivity("generating_answer");
      finalBodyReceived = true;
      if (preview) {
        await preview.onDelta(delta);
        previewBody += delta;
      } else {
        await coalescer!.push("body", delta, async (combined) => {
          const latest = currentTask();
          if (signal.aborted || latest?.status === "stopped" || latest?.status === "paused") return;
          if (latest?.status !== "streaming" || (latest.generationAttempt ?? 1) !== (task.generationAttempt ?? 1)) {
            throw new Error("Direct chat task left the streaming state");
          }
          await this.store.appendResearchTaskDelta(task.id, combined);
        });
      }
    };

    const contextNodeId = task.nodeId ?? task.sessionId;
    const allMessages = preview
      ? []
      : this.store.listResearchMessageBodiesByNode(contextNodeId);
    const previewContext = preview?.anchor && this.nodeContext
      ? this.nodeContext.buildPreviewToolContext(preview.anchor, {
          ...(preview.maxTotalContextReadChars !== undefined ? { maxTotalReadChars: preview.maxTotalContextReadChars } : {}),
        })
      : undefined;
    let inputMessages = preview?.messages ?? directChatMessages(
      allMessages,
      task,
      (snapshotId) => {
        const snapshot = this.store.getResearchContentSnapshot(snapshotId);
        return snapshot?.sessionId === task.sessionId ? researchSnapshotText(snapshot.blocks) : undefined;
      },
    );
    if (preview && previewContext?.priorMentions && inputMessages.length > 0) {
      const lastIdx = inputMessages.length - 1;
      const lastMsg = inputMessages[lastIdx]!;
      if (lastMsg.role === "user") {
        inputMessages = [
          ...inputMessages.slice(0, lastIdx),
          {
            ...lastMsg,
            materials: [
              ...(lastMsg.materials ?? []),
              {
                title: "选中词在前文或文档目录中的出现坐标",
                source: "preview_prior_mentions" as const,
                content: JSON.stringify(previewContext.priorMentions),
              },
            ],
          },
        ];
      }
    }

    const mainContextReader = !preview && this.nodeContext
      ? {
          readParentRounds: (entries: readonly number[], maxChars?: number) =>
            this.nodeContext!.readParentRounds(contextNodeId, entries, maxChars),
          readDocumentSections: (sections: readonly string[], maxChars?: number) =>
            this.nodeContext!.readDocumentSections(contextNodeId, sections, maxChars),
        }
      : undefined;

    const previewProcessSteps: MessageProcessStep[] = [];
    const upsertPreviewStep = (step: MessageProcessStep): void => {
      const idx = previewProcessSteps.findIndex((existing) => existing.id === step.id);
      if (idx >= 0) previewProcessSteps[idx] = step;
      else previewProcessSteps.push(step);
      previewProcessSteps.sort((a, b) => a.seq - b.seq);
      preview?.onStepsChange?.([...previewProcessSteps]);
    };

    const toolExecutor = new DirectChatToolExecutor({
      nodeId: contextNodeId,
      task,
      timeContext,
      provider: this.provider,
      contextReader: preview ? previewContext : mainContextReader,
      ...(preview?.maxContextReadChars !== undefined ? { maxContextReadChars: preview.maxContextReadChars } : {}),
      memory: preview ? undefined : this.memory,
      webSearchMode: mode,
      onWebSearchStarted: (route, fallback) => {
        activeRoute = route;
        usedFallback = usedFallback || fallback;
      },
      onWebSearchCall: recordCall,
      onWebSourcesAdded: (entries, engine, usage) => {
        for (const entry of entries) sources.set(entry.source.id, entry.source);
        if (engine) searchEngine = engine;
        if (usage) searchUsage = mergeWebSearchUsage(searchUsage, usage);
      },
    });

    try {
      if (webRequired) {
        this.provider.validateWebSearchExecution?.(task);
      }

      // 1. Ensure node static preamble once per node (zero LLM calls, KV Cache static when preferences are unchanged).
      // Refresh ONLY the personalization section when this task's frozen snapshot differs from the stored preamble;
      // failure retries retain their original task.executionIntent.personalization snapshot and never pull newer settings.
      let nodePreambleText: string | undefined;
      if (!preview && this.nodeContext) {
        const preamble = await this.nodeContext.ensureNodePreamble(
          contextNodeId,
          task.executionIntent?.personalization,
          { allowRefreshPersonalization: task.executionIntent?.personalization !== undefined },
        );
        nodePreambleText = preamble.renderedText || undefined;
      }

      // 2. Build append-only KV-cache-friendly chatMessages (System -> Frozen Node Preamble -> U1, A1, ..., Un).
      const previewDirectories = preview && (previewContext?.documentDirectoryText || previewContext?.parentRoundsDirectoryText)
        ? {
            ...(previewContext.documentDirectoryText ? { documentDirectoryText: previewContext.documentDirectoryText } : {}),
            ...(previewContext.parentRoundsDirectoryText ? { parentRoundsDirectoryText: previewContext.parentRoundsDirectoryText } : {}),
          }
        : undefined;
      const chatMessages: ModelChatMessage[] = buildDirectChatMessages({
        messages: inputMessages,
        nodePreamble: nodePreambleText,
        currentTimeContext: timeContext,
        isSelectionPreview: Boolean(preview),
        visualizationEnabled: task.executionIntent?.visualization?.enabled === true,
        ...(preview?.mode ? { selectionExplanationMode: preview.mode } : {}),
        ...(preview?.personalization ? { selectionPersonalization: preview.personalization } : {}),
        ...(previewDirectories ? { previewDirectories } : {}),
      });

      // 3. Multi-hop native tool loop (each hop is one independently metered physical request).
      let toolsEnabled = Boolean(this.provider.streamDirectChatStep);
      let toolsDegraded = false;
      const maxSteps = Math.max(1, Math.min(MAX_TOOL_STEPS, Math.trunc(preview?.maxToolSteps ?? MAX_TOOL_STEPS)));
      const hasPreviewDirectory = Boolean(previewContext?.parentRoundsDirectoryText || previewContext?.documentDirectoryText);

      for (let step = 0; step < maxSteps; step += 1) {
        if (signal.aborted) throw new DirectChatStoppedError();
        await startActivity("requesting_model");

        const isLastHop = step === maxSteps - 1;
        // 保持固定 tools 声明不变，避免 Anthropic 等供应商因历史含 tool_use 而报 400 或破坏 KV Cache 前缀；
        // 最后一跳通过 toolChoice: "none" 强制结束工具循环并生成最终正文。
        const hopTools = toolsEnabled ? FIXED_DIRECT_CHAT_TOOLS : undefined;
        const hopToolChoice: "auto" | "required" | "none" | { type: "tool"; toolName: string } | undefined =
          !hopTools
            ? undefined
            : isLastHop
              ? "none"
              : step === 0 && webRequired && !hasPreviewDirectory
                ? { type: "tool", toolName: "web_search" }
                : "auto";

        const hopToolCalls: DirectChatStepToolCall[] = [];
        let hopRawText = "";
        let hopReasoningText = "";
        let hopReasoningStepText = "";
        let hopReasoningStepId: string | undefined;
        let hopReasoningStepSeq: number | undefined;
        let hopReasoningKind: "summary" | "reasoning_content" = "reasoning_content";
        let hopReasoningStartedAt: string | undefined;
        const hopStartedAt = new Date().toISOString();

        const finalizeHopReasoning = async (): Promise<void> => {
          if (preview || !hopReasoningStepId || hopReasoningStepSeq === undefined) return;
          if (signal.aborted || currentTask()?.status === "stopped") {
            hopReasoningStepId = undefined;
            hopReasoningStepSeq = undefined;
            hopReasoningStepText = "";
            return;
          }
          await coalescer?.flush();
          const stepId = hopReasoningStepId;
          const stepSeq = hopReasoningStepSeq;
          const startedAt = hopReasoningStartedAt ?? hopStartedAt;
          const kind = hopReasoningKind;
          const text = hopReasoningStepText;
          hopReasoningStepId = undefined;
          hopReasoningStepSeq = undefined;
          hopReasoningStepText = "";
          const doneAt = new Date().toISOString();
          await this.store.upsertProcessStep(task.id, {
            id: stepId,
            seq: stepSeq,
            kind: "reasoning",
            reasoningKind: kind,
            text,
            status: "completed",
            startedAt,
            completedAt: doneAt,
          });
        };

        // Reset finalBodyReceived for this hop; if this hop turns out to emit tool calls,
        // any optimistically streamed text will be atomically demoted to a `commentary` process step!
        const sanitizer = toolExecutor.didUseWebSearch ? new TavilyCitationStreamSanitizer() : undefined;
        const consumeSanitized = async (result: ReturnType<TavilyCitationStreamSanitizer["push"]>) => {
          await appendBodyDelta(result.text);
          for (const binding of result.bindings) {
            const source = toolExecutor.collectedWebSources[binding.sourceOrdinal - 1];
            if (!source) continue;
            await recordCitation(source, {
              id: `${source.id}:${binding.startOffset}:${binding.endOffset}`,
              sourceId: source.id,
              startOffset: binding.startOffset,
              endOffset: binding.endOffset,
            }, activeRoute);
          }
        };

        const runStepStream = async (useTools: boolean): Promise<void> => {
          finishReason = undefined;
          const activeTools = useTools ? hopTools : undefined;
          const activeChoice = useTools ? hopToolChoice : undefined;

          // 无条件在多跳预览分支捕获 hopReasoningText，避免 DeepSeek 等模型启用思考并在多跳工具调用中缺失 reasoning_content 触发 HTTP 400。
          const onThinking = preview
            ? async (text: string, kind: "summary" | "reasoning_content") => {
                if (!text) return;
                const current = currentTask();
                if (signal.aborted || current?.status === "stopped") throw new DirectChatStoppedError();
                hopReasoningText += text;
                if (preview.onThinking) {
                  await preview.onThinking(text, kind);
                }
              }
            : async (text: string, kind: "summary" | "reasoning_content") => {
                if (!text || signal.aborted) return;
                hopReasoningText += text;
                hopReasoningStepText += text;
                if (!hopReasoningStepId) {
                  hopReasoningStepId = `step-${task.id}-${task.generationAttempt ?? 1}-${nextProcessSeq}`;
                  hopReasoningStepSeq = nextProcessSeq;
                  nextProcessSeq += 1;
                  hopReasoningKind = kind;
                  hopReasoningStartedAt = new Date().toISOString();
                }
                const stepId = hopReasoningStepId;
                const stepSeq = hopReasoningStepSeq!;
                await coalescer!.push(`reasoning:${stepId}:${kind}`, text, async (combined) => {
                  if (signal.aborted) return;
                  await this.store.appendProcessStepDelta(
                    task.id,
                    stepId,
                    stepSeq,
                    kind,
                    combined,
                  );
                });
              };

          if (this.provider!.streamDirectChatStep) {
            for await (const delta of this.provider!.streamDirectChatStep({
              messages: chatMessages,
              tools: activeTools,
              toolChoice: activeChoice,
              stepIndex: step,
              purpose: preview?.purpose,
              task,
              signal,
              onThinking,
              onToolCall: async (call) => {
                await finalizeHopReasoning();
                await coalescer?.flush();
                hopToolCalls.push(call);
              },
              onDone: (done) => {
                actualModel = done.model || actualModel;
                finishReason = done.finishReason;
                if (done.budgetStopped) budgetStopped = true;
              },
            })) {
              signal.throwIfAborted();
              if (delta) await finalizeHopReasoning();
              hopRawText += delta;
              if (sanitizer) await consumeSanitized(sanitizer.push(delta));
              else await appendBodyDelta(delta);
            }
          } else if (this.provider!.streamDirectChat) {
            // Compatibility bridge for legacy unit-test stubs that only provide streamDirectChat.
            if (activeRoute === "disabled" && mode !== "off") {
              activeRoute = frozenWebSearchRoute(task);
            }
            const system = chatMessages.filter((m) => m.role === "system").map((m) => m.content).join("\n\n");
            const dialogue = chatMessages
              .filter((m): m is ModelChatMessage & { role: "user" | "assistant" } => m.role === "user" || m.role === "assistant")
              .map((m) => ({ role: m.role, content: m.content }));
            for await (const delta of this.provider!.streamDirectChat({
              system,
              messages: dialogue,
              purpose: preview?.purpose,
              task,
              timeContext,
              signal,
              route: activeRoute,
              onThinking: preview && !preview.onThinking ? undefined : onThinking,
              onDone: (done) => {
                actualModel = done.model || actualModel;
                finishReason = done.finishReason;
                if (done.budgetStopped) budgetStopped = true;
                searchEngine = done.searchEngine ?? searchEngine;
                searchUsage = done.searchUsage ?? searchUsage;
              },
              onWebSearch: recordCall,
              onCitation: async (source, citation) => {
                await recordCitation(source, citation, activeRoute);
              },
            })) {
              signal.throwIfAborted();
              if (delta) await finalizeHopReasoning();
              hopRawText += delta;
              if (sanitizer) await consumeSanitized(sanitizer.push(delta));
              else await appendBodyDelta(delta);
            }
          } else {
            throw new Error("The configured provider does not support streaming");
          }
        };

        try {
          await runStepStream(Boolean(hopTools));
        } catch (hopError) {
          // Honest custom weak endpoint fallback: if step 0 fails with `tools_unsupported`
          // before any body text was streamed, retry cleanly without native tools and notify UI.
          const isToolsUnsupported =
            ((hopError instanceof ModelProviderHttpError && hopError.code === "tools_unsupported")
              || (hopError instanceof Error && (hopError as { code?: string }).code === "tools_unsupported"))
            && step === 0
            && !webRequired
            && !hopRawText
            && !hopReasoningText
            && !toolsDegraded;
          if (isToolsUnsupported) {
            toolsEnabled = false;
            toolsDegraded = true;
            if (!preview) {
              await coalescer?.flush();
              await this.store.setMessageToolsDegradedNotice(task.id, TOOLS_DEGRADED_NOTICE);
            }
            await runStepStream(false);
          } else {
            throw hopError;
          }
        }

        // Fallback completion for reasoning-only hops (normal hops finalize on first body delta or tool call).
        await finalizeHopReasoning();

        // Did the model request native tool calls in this hop?
        if (hopToolCalls.length > 0 && !isLastHop) {
          // Optimistic streaming rollback: any text emitted alongside tool_calls is process commentary,
          // NOT final_body! Atomically move it to `process_steps[kind='commentary']` and reset body + citation offsets.
          const commentaryText = hopRawText.trim();
          if (hopRawText.length > 0 || citations.size > 0 || (preview && previewBody)) {
            citations.clear();
            if (preview) {
              previewBody = "";
              await preview.onResetBody?.();
              if (commentaryText) {
                const now = new Date().toISOString();
                const commentaryStep: Extract<MessageProcessStep, { kind: "commentary" }> = {
                  id: `step-${task.id}-${task.generationAttempt ?? 1}-${nextProcessSeq}`,
                  seq: nextProcessSeq,
                  kind: "commentary",
                  text: commentaryText,
                  status: "completed",
                  startedAt: hopStartedAt,
                  completedAt: now,
                };
                nextProcessSeq += 1;
                upsertPreviewStep(commentaryStep);
              }
            } else {
              await coalescer?.flush();
              if (commentaryText) {
                const now = new Date().toISOString();
                const commentaryStep: Extract<MessageProcessStep, { kind: "commentary" }> = {
                  id: `step-${task.id}-${task.generationAttempt ?? 1}-${nextProcessSeq}`,
                  seq: nextProcessSeq,
                  kind: "commentary",
                  text: commentaryText,
                  status: "completed",
                  startedAt: hopStartedAt,
                  completedAt: now,
                };
                nextProcessSeq += 1;
                await this.store.demoteBodyToCommentary(task.id, commentaryStep);
              } else {
                await this.store.demoteBodyToCommentary(task.id);
              }
            }
          }
          finalBodyReceived = false;

          // Append assistant tool-call message to the END of chatMessages (strictly append-only!).
          const assistantToolCalls: ModelChatToolCall[] = hopToolCalls.map((tc) => ({
            id: tc.toolCallId || `call_${randomUUID().slice(0, 8)}`,
            name: tc.toolName,
            arguments: tc.rawArgs ?? JSON.stringify(tc.args ?? {}),
          }));
          chatMessages.push({
            role: "assistant",
            content: commentaryText,
            toolCalls: assistantToolCalls,
            ...(hopReasoningText ? { reasoningContent: hopReasoningText } : {}),
          });

          // Phase 0: Pre-allocate deterministic process_step seqs and persist `running` tool_call steps in original order.
          const plannedCalls = hopToolCalls.map((call, i) => {
            const callId = assistantToolCalls[i]!.id;
            const toolName: MessageToolName = call.toolName;
            const descriptor = resolveProcessToolDescriptor(toolName);
            const callStartedAt = new Date().toISOString();
            const callSeq = nextProcessSeq;
            nextProcessSeq += 1;
            const resultSeq = nextProcessSeq;
            nextProcessSeq += 1;
            const attempt = task.generationAttempt ?? 1;
            const callStepId = `step-${task.id}-${attempt}-${callSeq}`;
            const resultStepId = `step-${task.id}-${attempt}-${resultSeq}`;
            const callSummary = descriptor.summarizeArgs(call.args);
            const callLabel = descriptor.activeLabel;
            const display = buildToolStepDisplay(descriptor, callSummary);
            return {
              call,
              callId,
              toolName,
              callStartedAt,
              callSeq,
              resultSeq,
              callStepId,
              resultStepId,
              callSummary,
              callLabel,
              display,
            };
          });

          if (preview) {
            for (const plan of plannedCalls) {
              upsertPreviewStep({
                id: plan.callStepId,
                seq: plan.callSeq,
                kind: "tool_call",
                toolCallId: plan.callId,
                toolName: plan.toolName,
                label: plan.callLabel,
                ...(plan.callSummary ? { summary: plan.callSummary } : {}),
                display: plan.display,
                status: "running",
                startedAt: plan.callStartedAt,
              });
            }
            const activeLabel = plannedCalls[0]?.callLabel;
            if (activeLabel) {
              await preview.onToolActivity?.(activeLabel);
            }
          } else {
            await coalescer?.flush();
            for (const plan of plannedCalls) {
              await this.store.upsertProcessStep(task.id, {
                id: plan.callStepId,
                seq: plan.callSeq,
                kind: "tool_call",
                toolCallId: plan.callId,
                toolName: plan.toolName,
                label: plan.callLabel,
                ...(plan.callSummary ? { summary: plan.callSummary } : {}),
                display: plan.display,
                status: "running",
                startedAt: plan.callStartedAt,
              });
            }
          }

          const hasWebSearchCall = plannedCalls.some((plan) => plan.call.toolName === "web_search");
          await startActivity(hasWebSearchCall ? "searching_web" : "calling_tool");

          // Phase 1: Execute all tool calls concurrently as pure IO with a hop-scoped AbortController.
          const hopController = new AbortController();
          const onParentAbort = () => hopController.abort(signal.reason);
          if (signal.aborted) {
            hopController.abort(signal.reason);
          } else {
            signal.addEventListener("abort", onParentAbort, { once: true });
          }

          const isFatalToolError = (err: unknown): boolean =>
            signal.aborted || err instanceof DirectChatStoppedError || isFatalToolExecutionError(err);

          let hasFatalError = false;
          let firstFatalError: unknown;
          let settled: PromiseSettledResult<Awaited<ReturnType<DirectChatToolExecutor["executePure"]>>>[];
          try {
            settled = await Promise.allSettled(
              plannedCalls.map(async (plan) => {
                try {
                  return await toolExecutor.executePure(plan.call.toolName, plan.call.args, hopController.signal);
                } catch (err) {
                  if (isFatalToolError(err) && !hasFatalError && !signal.aborted) {
                    hasFatalError = true;
                    firstFatalError = err;
                    hopController.abort(err);
                  }
                  throw err;
                }
              }),
            );
          } finally {
            signal.removeEventListener("abort", onParentAbort);
          }

          if (signal.aborted) throw new DirectChatStoppedError();
          if (hasFatalError) throw firstFatalError;

          // Phase 2: Deterministic reduction in original call order i = 0..n-1.
          let hopAcquiredWebSource = false;
          let lastRequiredWebFailureError: unknown;
          for (let i = 0; i < plannedCalls.length; i += 1) {
            signal.throwIfAborted();
            const plan = plannedCalls[i]!;
            const entry = settled[i]!;
            let outcome: ToolExecutionOutcome;
            if (entry.status === "rejected") {
              if (isFatalToolError(entry.reason)) {
                throw entry.reason;
              }
              if (plan.toolName === "web_search" && webRequired) {
                lastRequiredWebFailureError = entry.reason;
              }
              outcome = {
                toolOutputText: "该工具本次调用失败，请勿编造结果，继续基于其他可用信息如实作答。",
                status: "failed",
                summary: "工具调用失败",
              };
            } else {
              const raw = entry.value;
              outcome = await toolExecutor.commitExecution(raw);
              if (plan.toolName === "web_search") {
                if ((raw.kind === "web_native" || raw.kind === "web_external") && (outcome.itemCount ?? 0) > 0) {
                  hopAcquiredWebSource = true;
                } else if (
                  (raw.kind === "web_fallback_empty" || raw.kind === "direct")
                  && raw.fatalIfAllWebSearchFailError !== undefined
                ) {
                  lastRequiredWebFailureError = raw.fatalIfAllWebSearchFailError;
                }
              }
            }
            const callDoneAt = new Date().toISOString();

            if (preview) {
              upsertPreviewStep({
                id: plan.callStepId,
                seq: plan.callSeq,
                kind: "tool_call",
                toolCallId: plan.callId,
                toolName: plan.toolName,
                label: plan.callLabel,
                ...(plan.callSummary ? { summary: plan.callSummary } : {}),
                display: plan.display,
                status: outcome.status === "failed" ? "failed" : "completed",
                startedAt: plan.callStartedAt,
                completedAt: callDoneAt,
              });
              upsertPreviewStep({
                id: plan.resultStepId,
                seq: plan.resultSeq,
                kind: "tool_result",
                toolCallId: plan.callId,
                toolName: plan.toolName,
                summary: outcome.summary,
                ...(outcome.itemCount !== undefined ? { itemCount: outcome.itemCount } : {}),
                ...(outcome.references?.length ? { references: outcome.references } : {}),
                ...(outcome.artifacts?.length ? { artifacts: outcome.artifacts } : {}),
                display: plan.display,
                status: outcome.status,
                startedAt: plan.callStartedAt,
                completedAt: callDoneAt,
              });
            } else {
              await this.store.upsertProcessStep(task.id, {
                id: plan.callStepId,
                seq: plan.callSeq,
                kind: "tool_call",
                toolCallId: plan.callId,
                toolName: plan.toolName,
                label: plan.callLabel,
                ...(plan.callSummary ? { summary: plan.callSummary } : {}),
                display: plan.display,
                status: outcome.status === "failed" ? "failed" : "completed",
                startedAt: plan.callStartedAt,
                completedAt: callDoneAt,
              });
              await this.store.upsertProcessStep(task.id, {
                id: plan.resultStepId,
                seq: plan.resultSeq,
                kind: "tool_result",
                toolCallId: plan.callId,
                toolName: plan.toolName,
                summary: outcome.summary,
                ...(outcome.itemCount !== undefined ? { itemCount: outcome.itemCount } : {}),
                ...(outcome.references?.length ? { references: outcome.references } : {}),
                ...(outcome.artifacts?.length ? { artifacts: outcome.artifacts } : {}),
                display: plan.display,
                status: outcome.status,
                startedAt: plan.callStartedAt,
                completedAt: callDoneAt,
              });
            }

            // Strictly append-only tool message in original call order!
            chatMessages.push({
              role: "tool",
              toolCallId: plan.callId,
              toolName: plan.call.toolName,
              content: outcome.toolOutputText,
            });
          }

          if (preview) {
            await preview.onToolActivity?.(undefined);
          }

          if (
            webRequired
            && hasWebSearchCall
            && !hopAcquiredWebSource
            && sources.size === 0
            && lastRequiredWebFailureError !== undefined
          ) {
            throw lastRequiredWebFailureError;
          }

          continue;
        }

        // Terminal hop (finish_reason === "stop" / "length"): flush citation sanitizer and exit loop.
        if (sanitizer) await consumeSanitized(sanitizer.finish());
        await coalescer?.flush();
        break;
      }

      if (signal.aborted || currentTask()?.status === "stopped") {
        await coalescer?.close();
        if (currentTask()?.status !== "stopped") await finishActivity("stopped", "stopped");
        else activityStage = undefined;
        await saveWebResult("stopped").catch(() => undefined);
        return;
      }

      if (!finalBodyReceived) throw new Error("Provider returned an empty response");
      await coalescer?.flush();
      await finishActivity("completed");

      if (webRequired) {
        await startActivity("validating_citations");
        if (!calls.size || !citations.size) {
          throw new Error("Web answer did not contain a verifiable source binding");
        }
        await finishActivity("completed");
      }

      if (signal.aborted || currentTask()?.status === "stopped") {
        await coalescer?.close();
        if (currentTask()?.status !== "stopped") await finishActivity("stopped", "stopped");
        else activityStage = undefined;
        await saveWebResult("stopped").catch(() => undefined);
        return;
      }

      await saveWebResult("completed");
      if (signal.aborted || currentTask()?.status === "stopped") return;
      const quotaStopMessage = budgetStopped
        ? "免费体验额度已用完，本次回答已于额度边界停止；配置个人 API Key 后可继续提问。"
        : undefined;
      await complete(finishReason, {
        provider: actualProvider,
        model: actualModel,
        accessChannel: actualProvider === "openai-chatgpt-plan" ? "chatgpt_subscription" : "direct",
        webSearchRoute: activeRoute,
        searchStatus: citations.size
          ? "cited"
          : toolExecutor.didUseWebSearch
            ? "unverified"
            : "not_searched",
        ...(searchEngine ? { searchEngine } : {}),
        usedFallback,
        ...(budgetStopped ? { quotaStopped: true, quotaStopMessage } : {}),
      });
    } catch (error) {
      if (signal.aborted || currentTask()?.status === "stopped") {
        await coalescer?.close();
        if (currentTask()?.status !== "stopped") await finishActivity("stopped", "stopped");
        else activityStage = undefined;
        await saveWebResult("stopped").catch(() => undefined);
        return;
      }
      await coalescer?.flush().catch(() => undefined);
      const isLayer3BudgetStop = error instanceof Error && (error as { code?: string }).code === "budget_stopped";
      if (isLayer3BudgetStop && finalBodyReceived) {
        await finishActivity("completed");
        await saveWebResult("completed").catch(() => undefined);
        await complete("length", {
          provider: actualProvider,
          model: actualModel,
          accessChannel: actualProvider === "openai-chatgpt-plan" ? "chatgpt_subscription" : "direct",
          webSearchRoute: activeRoute,
          searchStatus: citations.size ? "cited" : toolExecutor.didUseWebSearch ? "unverified" : "not_searched",
          ...(searchEngine ? { searchEngine } : {}),
          usedFallback,
          quotaStopped: true,
          quotaStopMessage: "免费体验额度已用完，本次回答已于额度边界停止；配置个人 API Key 后可继续提问。",
        });
        return;
      }
      await finishActivity("failed", activityReasonCode(error));
      await saveWebResult("failed").catch(() => undefined);
      await fail(subscriptionAnswerFailure(error) ?? {
        code: webRequired ? "web_search_unavailable" : "provider_error",
        message: webRequired
          ? "联网请求失败。已保留明确标记的部分内容，可以重试；Clew 未生成离线替代回答。"
          : "AI 连接中断或供应商返回错误。已保留现有内容，可以重新生成。",
      });
    } finally {
      await coalescer?.close();
    }
  }

  private async notifyBeforeTaskCompleted(task: ResearchTaskRecord): Promise<void> {
    try {
      await this.beforeTaskCompleted?.(task);
    } catch {
      // Weak markers are a non-blocking sidecar; registration failure must not fail the answer.
    }
  }
}

class DirectChatStoppedError extends Error {}

export function activityReasonCode(error: unknown): DirectChatActivityReasonCode {
  if (error instanceof ModelProviderTimeoutError) return "timeout";
  if (error instanceof ModelProviderAbortedError || error instanceof DirectChatStoppedError) return "stopped";
  const abortReason = extractAbortReason(error);
  if (abortReason?.code === "idle_timeout") return "timeout";
  if (abortReason && (abortReason.code === "user_cancel" || abortReason.code === "server_shutdown" || abortReason.code === "account_disabled")) {
    return "stopped";
  }

  const structuredCode = error instanceof AnswerExecutionError
    ? error.failure.code
    : typeof (error as { code?: unknown } | undefined)?.code === "string"
      ? (error as { code: string }).code
      : subscriptionAnswerFailure(error)?.code;

  if (structuredCode === "timeout") return "timeout";
  if (structuredCode === "stopped") return "stopped";
  if (structuredCode === "citation_validation_failed") return "citation_validation_failed";
  if (structuredCode === "empty_response") return "empty_response";
  if (structuredCode === "protocol_error") return "protocol_error";
  if (structuredCode === "model_unavailable") return "model_unavailable";
  if (structuredCode === "model_route_unavailable" || structuredCode === "route_unavailable" || structuredCode === "quota_exhausted") {
    return "route_unavailable";
  }

  const message = error instanceof Error ? error.message : "";
  if (/timed out|timeout|超时/i.test(message)) return "timeout";
  if (/citation|source binding/i.test(message)) return "citation_validation_failed";
  if (/empty response/i.test(message)) return "empty_response";
  if (/protocol|isolate/i.test(message)) return "protocol_error";
  if (/unavailable|credential|not configured|不可用|凭证|凭据|密钥|未配置|重新授权|重新连接/i.test(message)) return "route_unavailable";
  return "provider_error";
}

export function frozenWebSearchRoute(task: Pick<ResearchTaskRecord, "executionIntent" | "webSearchMode">): WebSearchExecutionRoute {
  const explicit = task.executionIntent?.webSearch.route;
  if (explicit) return explicit;
  const mode = task.executionIntent?.webSearch.mode ?? task.webSearchMode ?? "on_demand";
  if (mode === "off") return "disabled";
  return task.executionIntent?.webSearch.requestedBackend === "tavily_context" ? "tavily_context" : "provider_native";
}

function safeNativeSource(source: NativeWebSearchSource): NativeWebSearchSource | undefined {
  try {
    if (typeof source.id !== "string" || !source.id || source.id.length > 200) return undefined;
    if (typeof source.url !== "string" || source.url.length > 8_192) return undefined;
    const originalUrl = new URL(source.url);
    if (originalUrl.username || originalUrl.password) return undefined;
    const sanitizedUrl = sanitizeGroundingUrl(source.url);
    if (!sanitizedUrl) return undefined;
    const url = new URL(sanitizedUrl);
    const title = typeof source.title === "string" ? source.title.trim().slice(0, 500) : "";
    return {
      id: source.id,
      title: title || url.hostname,
      url: sanitizedUrl,
    };
  } catch {
    return undefined;
  }
}

function safeNativeCall(call: NativeWebSearchCall): NativeWebSearchCall | undefined {
  if (typeof call.id !== "string" || !call.id || call.id.length > 200) return undefined;
  if (call.status !== "in_progress" && call.status !== "completed") return undefined;
  return { id: call.id, status: call.status };
}

function safeNativeCitation(citation: NativeWebSearchCitation): NativeWebSearchCitation | undefined {
  if (typeof citation.id !== "string" || !citation.id) return undefined;
  if (typeof citation.sourceId !== "string" || !citation.sourceId || citation.sourceId.length > 200) return undefined;
  const id = citation.id.length <= 200
    ? citation.id
    : `cit:${createHash("sha256").update(citation.id).digest("hex").slice(0, 32)}`;
  return {
    id,
    sourceId: citation.sourceId,
    ...(citation.startOffset !== undefined ? { startOffset: citation.startOffset } : {}),
    ...(citation.endOffset !== undefined ? { endOffset: citation.endOffset } : {}),
  };
}
