import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { createAbortReason, type PhysicalAbortReasonCode } from "@clew/model-gateway";
import {
  DEFAULT_COMPOSER_PREFERENCES,
  DIRECT_CHAT_ACTIVITY_STAGES,
  citedMessageContent,
  isCompletedAnswerSource,
  isRetiredDeepResearchTask,
  normalizeComposerPreferences,
  normalizeThinkingValue,
  researchBodyVersionId,
  researchMessageMaterialReferences,
  thinkingIsEnabled,
  validateResearchMessageInput,
  type ComposerPreferences,
  type DirectChatActivityRecord,
  type ExplanationMode,
  type ModelSelection,
  type NativeWebSearchCall,
  type ResearchCitationRecord,
  type ResearchContentSnapshotRecord,
  type ResearchExecutionIntent,
  type ResearchGroundingSourceRecord,
  type ResearchMessageBodyRecord,
  type ResearchMessageMaterialReference,
  type ResearchMessageRecord,
  type ResearchNodeRecord,
  type ResearchSessionRecord,
  type ResearchSessionView,
  type ResearchTaskEvent,
  type ResearchTaskRecord,
  type ResearchTurnAccepted,
  type TermIdentityVerificationRequest,
  type ThinkingCapability,
  type ThinkingValue,
  type WebSearchMode,
} from "@clew/capture-contracts";
import { DIRECT_CHAT_PROMPT_VERSION, DirectChatRunner, researchSnapshotText, type DirectChatProvider } from "./direct-chat.js";
import { defaultServerTimeZone } from "./direct-chat-time-context.js";
import { projectDirectChatActivityContext } from "./direct-chat-activity.js";
import type { LearningMemoryService } from "./learning-memory.js";
import { ResearchSelectionService } from "./selection.js";
import { DEFAULT_RESEARCH_SESSION_TITLE } from "./session-titling.js";
import type { ResearchStore } from "./store.js";

export const RESEARCH_CHAT_PROMPT_VERSION = "research-chat-v1";
export const DEEP_RESEARCH_PROMPT_VERSION = "deep-research-v1";
const MAX_RESUME_CONCURRENCY = 4;

/**
 * ADR-0033 / #98：用户视图中的来源代表正文实际依据，而不是本轮搜索痕迹。
 * 完整来源仍保存在 grounding 表与运行记录中；这里只按当前视图内引用做投影，
 * 并保留来源原始 ordinal，确保正文里的「来源 2」仍指向来源 2。
 */
export function citedGroundingSources(
  sources: readonly ResearchGroundingSourceRecord[],
  citations: readonly ResearchCitationRecord[],
): ResearchGroundingSourceRecord[] {
  const citedSourceKeys = new Set(citations.map((citation) => `${citation.runId}\u0000${citation.sourceId}`));
  return sources.filter((source) => citedSourceKeys.has(`${source.runId}\u0000${source.id}`));
}

/**
 * 等待 EventEmitter 上指定 key 的下一次唤醒、超时或 AbortSignal 中止。
 * 无论哪个条件先触发均立即清理定时器与所有监听，保证高频流式场景零泄漏、断开即刻退出。
 */
export function waitForEmitterEvent(
  emitter: EventEmitter,
  key: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let settled = false;
    const cleanup = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      emitter.removeListener(key, onEvent);
      signal?.removeEventListener("abort", onAbort);
      resolve();
    };
    const onEvent = () => cleanup();
    const onAbort = () => cleanup();
    const timer = setTimeout(cleanup, timeoutMs);
    emitter.once(key, onEvent);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export interface ResearchGenerationRequest {
  session: ResearchSessionRecord;
  messages: Array<Pick<ResearchMessageBodyRecord, "role" | "content">>;
  taskId: string;
  nodeId?: string;
  outputMessageId?: string;
  webSearchMode?: WebSearchMode;
  executionIntent?: ResearchExecutionIntent;
  thinkingEnabled?: boolean;
}

/** 实体核验请求结构集中在 @clew/capture-contracts（ADR-0027），研究任务与模型网关共用一份定义。 */
export type { TermIdentityVerificationRequest } from "@clew/capture-contracts";

export interface ResearchGenerationProvider {
  readonly provider: string;
  readonly model: string;
  readonly promptVersion?: string;
  readonly groundingCapability?: import("@clew/capture-contracts").ProviderWebGrounding;
  /** 该组合适配器能够把直聊原生联网旁路映射到供应商流。 */
  readonly supportsNativeWebSearch?: boolean;
  /** 入队前按实际 chat/research 路由再次解析模型身份与思考能力。 */
  resolveTaskRoute?(deepResearch: boolean, requestedThinking: boolean, selection?: ModelSelection): Promise<{
    provider?: string;
    model?: string;
    thinkingEnabled: boolean;
    thinkingCapability?: ThinkingCapability;
    nativeWebSearchSupported?: boolean;
    webSearchRoute?: Exclude<import("@clew/capture-contracts").WebSearchExecutionRoute, "disabled">;
    tavilyFallbackAvailable?: boolean;
    searchProvider?: import("@clew/capture-contracts").WebSearchProviderId;
    fallbackProvider?: import("@clew/capture-contracts").WebSearchProviderId;
    externalConnectionVersions?: ResearchExecutionIntent["webSearch"]["externalConnectionVersions"];
    modelIntent?: ResearchExecutionIntent["model"];
  }>;
  /** Primary T1 metered single-hop native-tool streaming path. */
  streamDirectChatStep?: DirectChatProvider["streamDirectChatStep"];
  /** Legacy/fallback chat streaming path. */
  streamDirectChat?: DirectChatProvider["streamDirectChat"];
  prepareTavilyContext?: DirectChatProvider["prepareTavilyContext"];
  prepareWebSearchContext?: DirectChatProvider["prepareWebSearchContext"];
  validateWebSearchExecution?: DirectChatProvider["validateWebSearchExecution"];
  /** Optional stub hook kept for unit test fixtures. */
  generate?(request: ResearchGenerationRequest): AsyncIterable<string>;
  /** 同一节点不同消息中的同名提及，只有经最小局部语境核验后才可共享预览。 */
  verifyTermIdentity?(input: TermIdentityVerificationRequest): Promise<boolean>;
}

export interface ResearchServiceOptions {
  retryExplanation?: (previewId: string) => Promise<unknown>;
  stopExplanation?: (previewId: string, abortReason?: PhysicalAbortReasonCode) => Promise<unknown>;
  nodeContext?: import("./node-context-chat.js").NodeContextChatService;
  personalization?: () => import("@clew/capture-contracts").PersonalizationPreferences;
  visualization?: () => import("@clew/capture-contracts").VisualizationPreferences;
  memory?: LearningMemoryService;
  provider?: ResearchGenerationProvider;
  /** 判断指定连接 ID 是否属于网站平台托管额度连接（managedBy === "platform"）。 */
  isPlatformConnection?: (connectionId: string) => boolean;
  /** 判断指定连接 ID 当前是否仍存在于配置库中（用于识别已删平台连接）。 */
  hasProviderProfile?: (connectionId: string) => boolean;
  /** 查找当前可用的平台连接模型选择（用于已删平台连接同资金源回落，严禁跨到个人连接）。 */
  findEnabledPlatformSelection?: (preferred?: { provider?: string; model?: string }) => ModelSelection | undefined;
  /** 冻结的模型路由当前是否仍可执行（连接存在、已启用且配置版本未变）；未提供时视为可执行。 */
  isModelIntentCurrent?: (model: ResearchExecutionIntent["model"]) => boolean;
  autoRunTasks?: boolean;
  autoRunSubmittedTasks?: boolean;
  /** 任务入队（提交成功、持久化完成）后的非阻塞附加动作（例如会话自动标题，与生成并行）。 */
  onTaskQueued?: (task: ResearchTaskRecord) => void | Promise<void>;
  /** 成功正文已稳定、终态事件尚未发出时登记旁路任务；失败不得改变回答终态。 */
  beforeTaskCompleted?: (task: ResearchTaskRecord) => void | Promise<void>;
  /** 生成成功后的非阻塞附加动作。 */
  onTaskCompleted?: (task: ResearchTaskRecord) => void | Promise<void>;
  /** 任务进入终态（completed / failed / stopped）后的只读观测回调（失败不得影响主流程）。 */
  onTaskTerminal?: (task: ResearchTaskRecord) => void | Promise<void>;
  /** 用户明确恢复活跃后，仅接续此会话的既有弱标记任务，不等待抽取。 */
  onSessionActivated?: (sessionId: string) => void;
  /** 会话归档、移入回收站或彻底删除后，中止该会话下仍在运行的文档后台任务。 */
  onSessionDeactivated?: (sessionId: string) => void;
  /** 检查会话下是否有进行中的文档精读任务（翻译/解释）。 */
  hasBusyDocumentTask?: (sessionId: string) => boolean;
  /** Atomically coordinates attachment objects with permanent session row deletion. */
  permanentlyDelete?: (sessionId: string) => Promise<boolean>;
  /** Reading roots attach their immutable original snapshot to the first real question only. */
  fixedMaterialSnapshotId?: (node: ResearchNodeRecord) => string | undefined;
  /** Saved document body versions remain valid citation sources after a whole-document retranslation. */
  savedDocumentSnapshotEligible?: (snapshot: ResearchContentSnapshotRecord, sessionId: string) => boolean;
}

export interface ResearchTurnOptions {
  citations?: import("@clew/capture-contracts").ResearchMessageCitationInput[];
  modelSelection?: ModelSelection;
  /** 本次请求联网模式；缺省继承节点提交时状态。 */
  webSearchMode?: WebSearchMode;
  /** @deprecated input compatibility alias. */
  allowWebSearch?: boolean;
  /** 用户在当前节点保存的思考偏好；任务仍会按实际路由归一化。 */
  thinking?: ThinkingValue;
  thinkingEnabled?: boolean;
  /** Source-return metadata only; selected text must already be present in content. */
  selectionId?: string;
  /** 当前输入中加入的已完成材料；新客户端使用复数形式。 */
  contentSnapshotIds?: string[];
  /** 兼容早期单材料客户端。 */
  contentSnapshotId?: string;
  /** 已移除的持久知识库参数，传入时明确拒绝。 */
  knowledgeBaseIds?: string[];
}

export class ResearchSessionService {
  private provider?: ResearchGenerationProvider;
  private readonly running = new Set<string>();
  private readonly pendingRerun = new Set<string>();
  private scheduledTasks = 0;
  private activeResumes = 0;
  private closed = false;
  isIdle(): boolean {
    return this.running.size === 0 && this.pendingRerun.size === 0 && this.scheduledTasks === 0 && !this.recoveryScheduled && this.activeResumes === 0;
  }
  async shutdown(): Promise<void> {
    this.closed = true;
    this.pendingRerun.clear();
    for (const controller of this.abortControllers.values()) {
      controller.abort(createAbortReason("server_shutdown", "research service shutting down"));
    }
    await import("./drain.js").then(({ waitForIdle }) => waitForIdle(() => this.running.size > 0 || this.activeResumes > 0));
  }
  private recoveryScheduled = false;
  private readonly notifiedTerminalKeys = new Set<string>();
  /** 任务事件推送（#38）：每次落库插入研究事件后发裸"唤醒"信号；SSE 循环仍按 sequence>cursor 重读，DB 是恰好一次来源。 */
  private readonly taskEvents = new EventEmitter();
  /** ADR-0035 暂停/停止：每个运行中任务的中止控制器；pause/stop 触发 abort 中止物理 provider 流。 */
  private readonly abortControllers = new Map<string, AbortController>();
  /** 用户操作已取得终态优先权；防止完成事件越过暂停/停止边界。 */
  private readonly requestedInterrupts = new Map<string, "paused" | "stopped">();

  constructor(private readonly store: ResearchStore, private readonly options: ResearchServiceOptions = {}) {
    this.provider = options.provider;
    this.taskEvents.setMaxListeners(0);
    // 集中接线：所有落库插入研究事件的 store 方法都包一层发布"唤醒"信号（不再靠 100ms 轮询发现）。
    // DB 仍是恰好一次来源；这里只通知 SSE 端"有新事件，按游标重读"。
    const storeAny = store as unknown as Record<string, unknown>;
    for (const method of ["appendResearchTaskDelta", "appendProcessStepDelta", "upsertProcessStep", "demoteBodyToCommentary", "appendResearchTaskExecutionEvent", "appendDirectChatActivity", "appendResearchTaskCitationCandidate", "appendNativeWebSearchCall", "appendWebSearchCall", "appendWebSearchCitation", "pauseResearchTask", "setMessageToolsDegradedNotice", "completeResearchTask", "failResearchTask", "stopResearchTask"] as const) {
      const original = storeAny[method] as ((...args: never[]) => Promise<unknown>) | undefined;
      if (typeof original !== "function") continue;
      storeAny[method] = async (...args: unknown[]) => {
        const result = await original.apply(store, args as never[]);
        const taskId = method === "failResearchTask" ? (args[0] as ResearchTaskRecord)?.id : (args[0] as string);
        if (typeof taskId === "string") this.schedulePublish(taskId);
        return result;
      };
    }
    if (options.autoRunTasks !== false) this.scheduleRecovery();
  }

  isPlatformConnection(connectionId: string | undefined): boolean {
    return Boolean(connectionId && this.options.isPlatformConnection?.(connectionId) === true);
  }

  isModelIntentCurrent(model: Omit<ResearchExecutionIntent["model"], "purpose"> & { purpose?: import("@clew/capture-contracts").ModelPurpose }): boolean {
    if (!this.options.isModelIntentCurrent) return true;
    const purpose = model.purpose === "auxiliary" ? "auxiliary" : "chat";
    return this.options.isModelIntentCurrent({ ...model, purpose });
  }

  fallbackDeletedPlatformSelection(selection: ModelSelection | undefined): ModelSelection | undefined {
    if (!selection || !this.isPlatformConnection(selection.connectionId)) return selection;
    if (this.options.hasProviderProfile && !this.options.hasProviderProfile(selection.connectionId)) {
      return this.options.findEnabledPlatformSelection?.({ model: selection.modelId }) ?? selection;
    }
    return selection;
  }

  findEnabledPlatformSelection(preferred?: { provider?: string; model?: string }): ModelSelection | undefined {
    return this.options.findEnabledPlatformSelection?.(preferred);
  }

  /**
   * 当节点上的任务因平台免费额度不足（quota_exhausted / quotaStopped）而中止，用户配置个人 API Key 后
   * 重试、重新生成或继续提问时，把仍停留在平台连接上的选择平滑迁移到已配置的个人连接：
   * - 若节点当前已显式切换到个人连接，直接沿用该个人选择；
   * - 若节点仍指向平台连接（或未指定），尝试解析当前默认对话路由；仅当默认路由已解析为非平台个人连接时迁移并回写节点偏好；
   * - 若用户尚未配置任何个人连接，返回 undefined（保持原平台路由，仍正常受额度控制）。
   */
  async resolveQuotaRecoveryPreferences(
    nodeId: string,
    overrides?: Partial<ComposerPreferences>,
  ): Promise<ComposerPreferences | undefined> {
    const node = this.store.getResearchNode(nodeId);
    const saved = node?.composerPreferences ?? DEFAULT_COMPOSER_PREFERENCES;
    const base: ComposerPreferences = overrides ? { ...saved, ...overrides } : saved;
    if (base.modelSelection && !this.isPlatformConnection(base.modelSelection.connectionId)) {
      return base;
    }
    const route = await this.resolveTaskRoute(false, false, undefined).catch(() => undefined);
    const connectionId = route?.modelIntent?.connectionId ?? route?.modelIntent?.providerProfileId;
    const modelId = route?.modelIntent?.model ?? route?.model;
    if (!connectionId || !modelId || this.isPlatformConnection(connectionId)) {
      return undefined;
    }
    const capability = route?.thinkingCapability;
    const thinking = capability
      ? normalizeThinkingValue(
          base.thinking && capability.values.includes(base.thinking) ? base.thinking : undefined,
          capability,
        )
      : undefined;
    const thinkingEnabled = thinking ? thinkingIsEnabled(thinking) : false;
    const migratedNodePreferences: ComposerPreferences = {
      ...saved,
      modelSelection: { connectionId, modelId },
      ...(thinking ? { thinking, thinkingEnabled } : { thinking: undefined, thinkingEnabled }),
    };
    if (node) {
      await this.store.updateResearchNodeComposerPreferences(node.id, migratedNodePreferences);
    }
    return {
      ...base,
      modelSelection: migratedNodePreferences.modelSelection,
      thinking: migratedNodePreferences.thinking,
      thinkingEnabled: migratedNodePreferences.thinkingEnabled,
    };
  }

  private async resolveDirectChatIntentWithThinkingFallback(
    preferences: ComposerPreferences,
    options?: { preferDisableThinking?: boolean; omitPersonalization?: boolean; omitVisualization?: boolean },
  ): Promise<ResearchExecutionIntent> {
    try {
      return await this.resolveDirectChatExecutionIntent(preferences, options);
    } catch (error) {
      if (preferences.thinking && error instanceof ResearchValidationError && error.code === "thinking_unavailable") {
        return this.resolveDirectChatExecutionIntent({ ...preferences, thinking: undefined }, options);
      }
      throw error;
    }
  }

  /**
   * 故障/额度恢复重试时合并原冻结意图字段，保证 `frozenAt`、`personalization`、`memoryKnowledge`、`visualization` 不被实时设置覆写。
   */
  mergeFrozenIntentFieldsOnRecovery(
    resolved: ResearchExecutionIntent,
    previous?: ResearchExecutionIntent,
  ): ResearchExecutionIntent {
    if (!previous) return resolved;
    const {
      personalization: _dropPersonalization,
      memoryKnowledge: _dropMemoryKnowledge,
      visualization: _dropVisualization,
      ...base
    } = resolved;
    return {
      ...base,
      frozenAt: previous.frozenAt,
      ...(previous.personalization !== undefined
        ? { personalization: structuredClone(previous.personalization) }
        : {}),
      ...(previous.memoryKnowledge !== undefined
        ? { memoryKnowledge: structuredClone(previous.memoryKnowledge) }
        : {}),
      ...(previous.visualization !== undefined
        ? { visualization: structuredClone(previous.visualization) }
        : {}),
    };
  }

  /**
   * 当冻结的模型连接在 Key 轮换/重配后失效（configurationVersion 递增或平台连接删建替换）时，
   * 仅在同一资金源边界内刷新到最新版本（平台绝不静默跨到用户付费个人 Key，个人也不静默跨到平台），
   * 并严格保留原冻结时刻、联网模式、个性化、记忆与可视化快照。
   */
  async refreshStaleModelIntent(
    frozen: ResearchExecutionIntent,
    resolveIntent: (preferences: ComposerPreferences) => Promise<ResearchExecutionIntent>,
  ): Promise<ResearchExecutionIntent | undefined> {
    if (this.isModelIntentCurrent(frozen.model)) {
      return undefined;
    }
    if (frozen.model.provider === "openai-chatgpt-plan" || frozen.model.provider === "openai-codex-subscription") {
      return undefined;
    }
    const connectionId = frozen.model.connectionId ?? frozen.model.providerProfileId;
    const wasPlatform = this.isPlatformConnection(connectionId);
    const buildPrefs = (selection: ModelSelection | undefined): ComposerPreferences => ({
      webSearchMode: frozen.webSearch.mode,
      thinkingEnabled: frozen.thinking.applied,
      ...(frozen.thinking.control ? { thinking: frozen.thinking.control.value } : {}),
      ...(selection ? { modelSelection: selection } : {}),
    });

    const tryResolveSameFunding = async (selection: ModelSelection | undefined): Promise<ResearchExecutionIntent | undefined> => {
      try {
        const candidate = await resolveIntent(buildPrefs(selection));
        const candidateConnId = candidate.model.connectionId ?? candidate.model.providerProfileId;
        if (this.isPlatformConnection(candidateConnId) !== wasPlatform) {
          return undefined;
        }
        return this.mergeFrozenIntentFieldsOnRecovery(candidate, frozen);
      } catch {
        return undefined;
      }
    };

    if (connectionId) {
      const sameRoute = await tryResolveSameFunding({ connectionId, modelId: frozen.model.model });
      if (sameRoute) return sameRoute;
    }
    if (wasPlatform) {
      const replacement = this.options.findEnabledPlatformSelection?.({
        provider: frozen.model.provider,
        model: frozen.model.model,
      });
      if (replacement) {
        return tryResolveSameFunding(replacement);
      }
    }
    return undefined;
  }

  async resolveTaskRoute(deepResearch: boolean, requestedThinking: boolean, selection?: ModelSelection): Promise<{ provider?: string; model?: string; thinkingEnabled: boolean; thinkingCapability?: ThinkingCapability; nativeWebSearchSupported?: boolean; webSearchRoute?: Exclude<import("@clew/capture-contracts").WebSearchExecutionRoute, "disabled">; tavilyFallbackAvailable?: boolean; searchProvider?: import("@clew/capture-contracts").WebSearchProviderId; fallbackProvider?: import("@clew/capture-contracts").WebSearchProviderId; externalConnectionVersions?: ResearchExecutionIntent["webSearch"]["externalConnectionVersions"]; modelIntent?: ResearchExecutionIntent["model"] }> {
    if (this.provider?.resolveTaskRoute) return this.provider.resolveTaskRoute(deepResearch, requestedThinking, selection);
    return { provider: this.provider?.provider, model: this.provider?.model, thinkingEnabled: false };
  }

  /** Direct chat freezes model, thinking and the concrete unified-search route together. */
  async resolveDirectChatExecutionIntent(
    preferences: ComposerPreferences = DEFAULT_COMPOSER_PREFERENCES,
    options?: { preferDisableThinking?: boolean; omitPersonalization?: boolean; omitVisualization?: boolean },
  ): Promise<ResearchExecutionIntent> {
    const personalization = options?.omitPersonalization ? undefined : this.options.personalization?.();
    const visualization = options?.omitVisualization ? undefined : this.options.visualization?.();
    const requestedThinking = options?.preferDisableThinking
      ? false
      : preferences.thinking !== undefined
        ? thinkingIsEnabled(preferences.thinking)
        : preferences.thinkingEnabled;
    let route: Awaited<ReturnType<ResearchSessionService["resolveTaskRoute"]>> | undefined;
    try {
      route = await this.resolveTaskRoute(false, requestedThinking, preferences.modelSelection);
    } catch (error) {
      if (preferences.modelSelection) throw error;
      route = undefined;
    }
    if (preferences.modelSelection && (!route?.provider || !route.model)) throw new ResearchValidationError("所选模型连接不可用。", "model_route_unavailable");
    const capability = route?.thinkingCapability;
    if (!options?.preferDisableThinking && capability && preferences.thinking && !capability.values.includes(preferences.thinking)) {
      throw new ResearchValidationError("所选模型不支持当前思考选项，请重新选择。", "thinking_unavailable");
    }
    const thinkingValue = capability
      ? (options?.preferDisableThinking
        ? (capability.canDisable && capability.values.includes("off")
          ? "off"
          : capability.values.includes("provider_default")
            ? "provider_default"
            : (["minimal", "low"] as const).find((tier) => capability.values.includes(tier)) ?? capability.defaultValue)
        : normalizeThinkingValue(preferences.thinking, capability))
      : undefined;
    const thinkingApplied = thinkingValue ? thinkingIsEnabled(thinkingValue) : false;
    const webSearchMode = preferences.webSearchMode ?? "on_demand";
    if (webSearchMode === "required") {
      if (!route?.provider || !route.model) {
        throw new ResearchValidationError("当前聊天模型或凭证不可用。请先在模型设置中修复聊天路由。", "model_route_unavailable");
      }
      if (!route.webSearchRoute && route.nativeWebSearchSupported !== true) {
        throw new ResearchValidationError("当前聊天模型没有可用联网路线。请在联网搜索设置中配置所选服务，或选择支持联网的模型。", "native_web_search_unavailable");
      }
    }
    const searchRoute = webSearchMode === "off" ? "disabled" : route?.webSearchRoute ?? (route?.nativeWebSearchSupported ? "provider_native" : "disabled");
    return {
      schemaVersion: 1,
      frozenAt: new Date().toISOString(),
      taskMode: "chat",
      ...(personalization ? { personalization: structuredClone(personalization) } : {}),
      ...(visualization ? { visualization: structuredClone(visualization) } : {}),
      model: route?.modelIntent ?? {
        purpose: "chat",
        configurationSource: "injected_provider",
        configurationVersion: 1,
        provider: route?.provider ?? "unconfigured",
        model: route?.model ?? "unconfigured",
        apiMode: "openai_chat_completions",
      },
      webSearch: {
        mode: webSearchMode,
        route: searchRoute,
        ...(searchRoute !== "disabled" && route?.externalConnectionVersions ? { externalConnectionVersions: route.externalConnectionVersions } : {}),
        ...(searchRoute !== "disabled" && route?.searchProvider ? { searchProvider: route.searchProvider } : {}),
        ...(searchRoute !== "disabled" && searchRoute === "provider_native"
          && (route?.fallbackProvider || route?.tavilyFallbackAvailable) ? {
            fallbackProvider: route.fallbackProvider ?? "tavily",
            fallbackRoute: route.fallbackProvider && route.fallbackProvider !== "tavily" ? "external_context" as const : "tavily_context" as const,
          } : {}),
        requestedBackend: searchRoute,
        fallbackPolicy: "disabled",
        availableAtSubmission: searchRoute !== "disabled",
      },
      thinking: { requested: thinkingApplied, applied: thinkingApplied, ...(capability && thinkingValue ? { control: { value: thinkingValue, capability } } : {}) },
    };
  }

  /**
   * 合并研究消息弹窗（term_preview）与文档阅读弹窗（document_explanation）的解释模式意图解析：
   * - compact 维持尽力关闭思考（preferDisableThinking: true）；
   * - detailed（含单向深度展开）维持启用思考，遇到旧模型残留思考档位 thinking_unavailable 时降级重解析为默认启用档。
   */
  async resolveExplanationExecutionIntent(
    preferences: ComposerPreferences,
    mode: ExplanationMode,
    options?: { omitPersonalization?: boolean; omitVisualization?: boolean },
  ): Promise<ResearchExecutionIntent> {
    if (mode === "compact") {
      return this.resolveDirectChatExecutionIntent(
        { ...preferences, thinking: undefined, thinkingEnabled: false },
        { preferDisableThinking: true, ...options },
      );
    }
    const inheritedThinking = preferences.thinking && preferences.thinking !== "off"
      ? preferences.thinking
      : undefined;
    try {
      return await this.resolveDirectChatExecutionIntent(
        { ...preferences, thinking: inheritedThinking, thinkingEnabled: true },
        { preferDisableThinking: false, ...options },
      );
    } catch (error) {
      if (inheritedThinking && error instanceof ResearchValidationError && error.code === "thinking_unavailable") {
        return this.resolveDirectChatExecutionIntent(
          { ...preferences, thinking: undefined, thinkingEnabled: true },
          { preferDisableThinking: false, ...options },
        );
      }
      throw error;
    }
  }

  /** 发布"有事件"裸信号（不带载荷）；SSE 端收到后按游标重读，保证不丢、不重。 */
  publishTaskEvents(taskId: string): void {
    this.taskEvents.emit(taskId);
  }

  private schedulePublish(taskId: string): void {
    queueMicrotask(() => this.publishTaskEvents(taskId));
  }

  /**
   * 等待某任务的下一次事件信号、超时（ping/redrain）或外部中止（连接关闭）。
   * 用 once + 集中清理防长任务或高频流下的定时器与监听泄漏。
   * 与 SSE 循环"先注册 waiter 再 drain"配合，消除 read 与 subscribe 间的竞态。
   */
  waitForTaskEvent(taskId: string, timeoutMs: number, signal?: AbortSignal): Promise<void> {
    return waitForEmitterEvent(this.taskEvents, taskId, timeoutMs, signal);
  }

  setProvider(provider: ResearchGenerationProvider | undefined): void {
    this.provider = provider;
    if (this.options.autoRunTasks !== false) this.scheduleRecovery();
  }

  get providerId(): string | undefined { return this.provider?.provider; }
  get modelId(): string | undefined { return this.provider?.model; }

  async answerSelection(
    preview: Pick<ResearchTaskRecord, "id" | "sessionId" | "nodeId" | "idempotencyKey" | "provider" | "model" | "promptVersion" | "executionIntent" | "generationAttempt" | "createdAt" | "updatedAt">,
    sourceId: string, input: import("./direct-chat.js").PreviewAnswerInput, signal: AbortSignal,
  ): Promise<void> {
    const provider = (this.provider?.streamDirectChatStep || this.provider?.streamDirectChat) ? this.provider as DirectChatProvider : undefined;
    // Execution identity only. The preview never submits a user message or a chat task.
    const task: ResearchTaskRecord = {
      id: preview.id, nodeId: preview.nodeId, sessionId: preview.sessionId, status: "streaming", retryable: false,
      generationAttempt: preview.generationAttempt ?? 1,
      inputMessageId: sourceId, outputMessageId: preview.id, idempotencyKey: preview.idempotencyKey,
      provider: preview.provider, model: preview.model, webSearchMode: preview.executionIntent?.webSearch.mode,
      executionIntent: preview.executionIntent, promptVersion: preview.promptVersion, createdAt: preview.createdAt, updatedAt: preview.updatedAt,
    };
    await new DirectChatRunner(this.store, provider, undefined, undefined, this.options.nodeContext).answer(task, signal, input);
  }

  /** 保守核验：模型不可用、未实现、异常或非法响应一律视为不同实体。 */
  async verifyTermIdentity(input: TermIdentityVerificationRequest): Promise<boolean> {
    const provider = this.provider;
    if (!provider?.verifyTermIdentity) return false;
    try {
      return await provider.verifyTermIdentity(input);
    } catch {
      return false;
    }
  }

  async createSession(title: string | undefined, idempotencyKey: string, modelSelection?: ModelSelection): Promise<ResearchSessionRecord> {
    const existing = this.store.findResearchSessionByCreationKey(idempotencyKey);
    if (existing) return existing;
    if (!idempotencyKey.trim()) throw new ResearchValidationError("Idempotency-Key is required");
    if (idempotencyKey.length > 200) throw new ResearchValidationError("Idempotency-Key must not exceed 200 characters");
    const now = new Date().toISOString();
    const session: ResearchSessionRecord = {
      id: randomUUID(),
      title: title?.trim() || DEFAULT_RESEARCH_SESSION_TITLE,
      status: "active",
      isFavorite: false,
      createdAt: now,
      updatedAt: now,
    };
    const intent = await this.resolveDirectChatExecutionIntent({ ...DEFAULT_COMPOSER_PREFERENCES, ...(modelSelection ? { modelSelection } : {}) });
    const connectionId = intent.model.connectionId ?? intent.model.providerProfileId;
    return this.store.createResearchSession(session, idempotencyKey, undefined, { ...DEFAULT_COMPOSER_PREFERENCES, ...(intent.thinking.control ? { thinking: intent.thinking.control.value, thinkingEnabled: intent.thinking.applied } : {}), ...(connectionId ? { modelSelection: { connectionId, modelId: intent.model.model } } : {}) });
  }

  listSessions(status?: "active" | "archived"): ResearchSessionRecord[] {
    const sessions = this.store.listResearchSessions();
    return status ? sessions.filter((session) => session.status === status) : sessions;
  }

  /** 会话管理：回收站列表（按 trashedAt 倒序）。 */
  listTrashedSessions(): ResearchSessionRecord[] {
    return this.store.listTrashedResearchSessions();
  }

  getSession(id: string): ResearchSessionView {
    const session = this.store.getResearchSession(id);
    if (!session || isTrashed(session)) throw new ResearchNotFoundError("Research session not found");
    const messages = this.store.listResearchMessages(id)
      .filter((message) => message.nodeId === session.id)
      .map((message) => this.publicMessage(message));
    const messageIds = new Set(messages.map((message) => message.id));
    const tasks = this.store.listResearchTasks(id).filter((task) => messageIds.has(task.inputMessageId)).map((task) => this.withExecutionEvents(task));
    const runIds = tasks.flatMap((task) => task.groundingScope?.runId ? [task.groundingScope.runId] : []);
    const citations = messages.length ? this.store.listResearchCitationsForMessages(messages.map((message) => message.id)) : [];
    const groundingSources = citedGroundingSources(
      runIds.flatMap((runId) => this.store.listResearchGroundingSources(runId)),
      citations,
    );
    return {
      session,
      messages,
      tasks,
      ...(groundingSources.length ? { groundingSources } : {}),
      ...(messages.length ? { citations } : {}),
      attachments: this.store.listResearchAttachments(id),
      importTasks: this.store.listResearchImportTasks(id),
      branches: this.store.listResearchBranches(id),
    };
  }

  /** 会话管理：部分更新（title/projectId/status/isFavorite）。回收站会话仅允许恢复相关变更，其余 409。 */
  async updateSession(
    sessionId: string,
    patch: { title?: string; projectId?: string | null; status?: "active" | "archived"; isFavorite?: boolean },
  ): Promise<ResearchSessionRecord> {
    const session = this.store.getResearchSession(sessionId);
    if (!session) throw new ResearchNotFoundError("Research session not found");
    if (isTrashed(session)) throw new ResearchConflictError("Research session is in trash");
    if (patch.projectId && !this.store.getProject(patch.projectId)) {
      throw new ResearchValidationError("Project does not exist", "project_not_found");
    }
    if (patch.status === "archived" && session.status !== "archived" && this.hasBusyTask(sessionId)) {
      throw new ResearchConflictError("Stop the running chat before archiving it", "session_busy");
    }
    const updated = await this.store.updateResearchSession(sessionId, patch);
    if (!updated) throw new ResearchNotFoundError("Research session not found");
    if (session.status !== "active" && updated.status === "active") this.options.onSessionActivated?.(sessionId);
    if (session.status === "active" && updated.status !== "active") this.options.onSessionDeactivated?.(sessionId);
    return updated;
  }

  /** 会话管理：软删除进回收站；已在回收站或不存在时返回 false。 */
  async trashSession(sessionId: string): Promise<ResearchSessionRecord> {
    const session = this.store.getResearchSession(sessionId);
    if (!session) throw new ResearchNotFoundError("Research session not found");
    if (isTrashed(session)) throw new ResearchConflictError("Research session is already in trash", "session_in_trash");
    if (this.hasBusyTask(sessionId)) {
      throw new ResearchConflictError("Stop the running chat before moving it to trash", "session_busy");
    }
    this.options.onSessionDeactivated?.(sessionId);
    await this.store.trashResearchSession(sessionId, new Date().toISOString());
    return this.store.getResearchSession(sessionId)!;
  }

  /** 会话管理：从回收站恢复；恢复后标题/项目/归档状态保留。 */
  async restoreSession(sessionId: string): Promise<ResearchSessionRecord> {
    const session = this.store.getResearchSession(sessionId);
    if (!session || !isTrashed(session)) throw new ResearchNotFoundError("Research session not found or not in trash");
    if (session.projectId && !this.store.getProject(session.projectId)) {
      await this.store.updateResearchSession(sessionId, { projectId: null });
    }
    const restored = await this.store.restoreResearchSession(sessionId);
    if (!restored) throw new ResearchNotFoundError("Research session not found or not in trash");
    const updated = this.store.getResearchSession(sessionId)!;
    if (updated.status === "active") this.options.onSessionActivated?.(sessionId);
    return updated;
  }

  /** 会话管理：彻底删除（级联整棵节点树）。 */
  async deleteSession(sessionId: string): Promise<void> {
    const session = this.store.getResearchSession(sessionId);
    if (!session) throw new ResearchNotFoundError("Research session not found");
    if (!isTrashed(session)) {
      throw new ResearchConflictError("Only a session in trash can be permanently deleted", "session_not_trashed");
    }
    this.options.onSessionDeactivated?.(sessionId);
    const deleted = this.options.permanentlyDelete
      ? await this.options.permanentlyDelete(sessionId)
      : await this.store.deleteResearchSession(sessionId);
    if (!deleted) throw new ResearchNotFoundError("Research session not found");
  }

  previewNodeDeletion(nodeId: string) {
    return this.store.previewResearchNodeDeletion(nodeId);
  }

  deleteNodeSubtree(nodeId: string, confirmedNodeIds: readonly string[]) {
    return this.store.deleteResearchNodeSubtree(nodeId, confirmedNodeIds);
  }

  private hasBusyTask(sessionId: string): boolean {
    return this.store.listResearchTasks(sessionId).some((task) =>
      task.status === "queued" || task.status === "streaming" || task.status === "running",
    ) || this.store.listResearchImportTasks(sessionId).some((task) => task.status === "queued" || task.status === "running")
      || (this.options.hasBusyDocumentTask?.(sessionId) ?? false);
  }

  async submitMessage(sessionId: string, content: string, idempotencyKey: string, options: ResearchTurnOptions = {}): Promise<ResearchTurnAccepted> {
    if (!this.store.getResearchSession(sessionId)) throw new ResearchNotFoundError("Research session not found");
    return this.submitMessageToNode(sessionId, content, idempotencyKey, options);
  }

  async startDirectChat(content: string, idempotencyKey: string, options: ResearchTurnOptions = {}): Promise<ResearchTurnAccepted> {
    const now = new Date().toISOString();
    const session: ResearchSessionRecord = { id: randomUUID(), title: DEFAULT_RESEARCH_SESSION_TITLE, status: "active", isFavorite: false, createdAt: now, updatedAt: now };
    const root: ResearchNodeRecord = { id: session.id, sessionId: session.id, status: "active", createdAt: now, updatedAt: now };
    return this.submitDirectTurn(root, content, idempotencyKey, options, session);
  }

  async submitMessageToNode(nodeId: string, content: string, idempotencyKey: string, options: ResearchTurnOptions = {}): Promise<ResearchTurnAccepted> {
    const node = this.store.getResearchNode(nodeId);
    if (!node) throw new ResearchNotFoundError("Research node not found");
    // 回收站语义与会话端点一致：节点入口同样只读（#61 稳定地址直接打开回收站节点时，变更须 409）
    const session = this.store.getResearchSession(node.sessionId);
    if (session && isTrashed(session)) throw new ResearchConflictError("Research session is in trash");
    if (!session) throw new ResearchNotFoundError("Research session not found");
    if (session.status !== "active") throw new ResearchConflictError("Research session is archived", "session_archived");
    return this.submitDirectTurn(node, content, idempotencyKey, options);
  }

  private async submitDirectTurn(node: ResearchNodeRecord, content: string, idempotencyKey: string, options: ResearchTurnOptions, newSession?: ResearchSessionRecord): Promise<ResearchTurnAccepted> {
    if (!idempotencyKey.trim()) throw new ResearchValidationError("Idempotency-Key is required");
    if (idempotencyKey.length > 200) throw new ResearchValidationError("Idempotency-Key must not exceed 200 characters");
    const trimmedContent = content.trim();
    this.validateCitationInput(content, options);
    if (options.knowledgeBaseIds?.length) throw new ResearchValidationError("知识库功能已移除，请重新发送问题。");
    const request = createHash("sha256").update(JSON.stringify([
      newSession ? null : node.id, trimmedContent, options.modelSelection?.connectionId, options.modelSelection?.modelId,
      options.webSearchMode ?? (options.allowWebSearch === undefined ? undefined : options.allowWebSearch ? "required" : "off"),
      options.thinking, options.thinkingEnabled, options.selectionId, options.contentSnapshotIds ?? (options.contentSnapshotId ? [options.contentSnapshotId] : []),
      options.knowledgeBaseIds ?? [],
      ...(options.citations !== undefined ? [options.citations.map(({ selectionId, question }) => ({ selectionId, question: question?.trim() ?? "" }))] : []),
    ])).digest("hex");
    const existing = this.store.findDirectChatSubmission(idempotencyKey, request);
    if (existing) return this.turnForTask(existing.task);
    const prepared = await this.prepareNodeTurn(node, trimmedContent, idempotencyKey, options);
    const accepted = await this.store.createResearchTurnForNode(prepared.node, prepared.inputMessage, prepared.outputMessage, prepared.task, {
      request, newSession, validate: () => { this.resolveCitations(node.sessionId, options.citations); },
    });
    if (accepted.task.id !== prepared.task.id) return this.turnForTask(accepted.task);
    await this.startAcceptedNodeTurn(accepted);
    return accepted;
  }

  /** Resolve the same Direct Chat inputs before an enclosing node-creation transaction. */
  async prepareNodeTurn(node: ResearchNodeRecord, content: string, idempotencyKey: string, options: ResearchTurnOptions = {}) {
    const trimmedContent = content.trim();
    this.validateCitationInput(content, options);
    const citations = this.resolveCitations(node.sessionId, options.citations);
    const body = citations?.length ? citedMessageContent(trimmedContent, citations) : trimmedContent;
    const now = new Date().toISOString();
    if (options.knowledgeBaseIds?.length) throw new ResearchValidationError("知识库功能已移除，请重新发送问题。");
    let preferences = normalizeComposerPreferences(options, node.composerPreferences ?? DEFAULT_COMPOSER_PREFERENCES);
    if (!options.modelSelection && preferences.modelSelection) {
      const replaced = this.fallbackDeletedPlatformSelection(preferences.modelSelection);
      if (replaced && replaced !== preferences.modelSelection) {
        preferences = { ...preferences, modelSelection: replaced };
      }
    }
    if (preferences.modelSelection && this.isPlatformConnection(preferences.modelSelection.connectionId)) {
      const latestTask = this.store.listResearchTasksByNode(node.id).at(-1);
      const exhaustedConnectionId = latestTask && (latestTask.error?.code === "quota_exhausted" || latestTask.completionMetadata?.quotaStopped === true)
        ? (latestTask.executionIntent?.model.connectionId ?? latestTask.executionIntent?.model.providerProfileId)
        : undefined;
      if (exhaustedConnectionId && exhaustedConnectionId === preferences.modelSelection.connectionId) {
        const recovered = await this.resolveQuotaRecoveryPreferences(node.id, preferences);
        if (recovered) preferences = recovered;
      }
    }
    const executionIntent = await this.resolveDirectChatExecutionIntent(preferences);
    if (executionIntent.thinking.control) { preferences.thinking = executionIntent.thinking.control.value; preferences.thinkingEnabled = executionIntent.thinking.applied; }
    if (executionIntent.model.connectionId) preferences.modelSelection = { connectionId: executionIntent.model.connectionId, modelId: executionIntent.model.model };
    const selectionReference = this.resolveSelectionReference(node.sessionId, options.selectionId);
    const requestedSnapshotIds = options.contentSnapshotIds ?? (options.contentSnapshotId ? [options.contentSnapshotId] : []);
    const hasFixedMaterial = this.store.listResearchMessageBodiesByNode(node.id)
      .some(message => researchMessageMaterialReferences(message).length > 0);
    const fixedSnapshotId = !hasFixedMaterial ? this.options.fixedMaterialSnapshotId?.(node) : undefined;
    const materialSnapshotIds = fixedSnapshotId && !requestedSnapshotIds.includes(fixedSnapshotId)
      ? [fixedSnapshotId, ...requestedSnapshotIds] : requestedSnapshotIds;
    const materialReferences = this.resolveMaterialReferences(node.sessionId, materialSnapshotIds, undefined);
    const submittedTimeZone = defaultServerTimeZone();
    const inputMessage: ResearchMessageRecord = {
      id: randomUUID(), sessionId: node.sessionId, nodeId: node.id, role: "user", content: body, status: "completed",
      submittedAt: now, submittedTimeZone, createdAt: now, updatedAt: now,
      ...(citations?.length ? { citations, mainQuestion: trimmedContent } : {}),
      ...(selectionReference ? { selectionReference } : {}),
      ...(materialReferences.length ? { materialReferences } : {}),
    };
    const outputMessage: ResearchMessageRecord = {
      id: randomUUID(), sessionId: node.sessionId, nodeId: node.id, role: "assistant", content: "", status: "pending", createdAt: now, updatedAt: now,
    };
    const task: ResearchTaskRecord = {
      id: randomUUID(), sessionId: node.sessionId, nodeId: node.id, inputMessageId: inputMessage.id, outputMessageId: outputMessage.id,
      idempotencyKey, status: "queued", generationAttempt: 1, retryable: false,
      provider: executionIntent.model.provider, model: executionIntent.model.model,
      promptVersion: DIRECT_CHAT_PROMPT_VERSION,
      webSearchMode: preferences.webSearchMode ?? "on_demand",
      executionIntent,
      thinkingEnabled: executionIntent.thinking.applied,
      groundingScope: { status: "not_requested", sourceCount: 0, citationCount: 0 },
      createdAt: now, updatedAt: now,
    };
    return { node: { ...node, composerPreferences: preferences }, inputMessage, outputMessage, task };
  }

  async startAcceptedNodeTurn(accepted: ResearchTurnAccepted): Promise<void> {
    if ((this.options.autoRunSubmittedTasks ?? this.options.autoRunTasks) !== false) this.scheduleTask(accepted.task.id);
    try {
      await this.options.onTaskQueued?.(accepted.task);
    } catch {
      // 附加动作失败不影响主流程。
    }
  }

  getTask(id: string): ResearchTaskRecord {
    return this.withExecutionEvents(this.requireStoredTask(id));
  }

  getTaskStatus(id: string): ResearchTaskRecord["status"] {
    return this.requireStoredTask(id).status;
  }

  private requireStoredTask(id: string): ResearchTaskRecord {
    const task = this.store.getResearchTask(id);
    if (!task) throw new ResearchNotFoundError("Research task not found");
    const session = this.store.getResearchSession(task.sessionId);
    if (!session || isTrashed(session)) throw new ResearchNotFoundError("Research task not found");
    return task;
  }

  private requireMutableTask(id: string): ResearchTaskRecord {
    const task = this.store.getResearchTask(id);
    if (!task) throw new ResearchNotFoundError("Research task not found");
    const session = this.store.getResearchSession(task.sessionId);
    if (!session) throw new ResearchNotFoundError("Research task not found");
    if (isTrashed(session)) throw new ResearchConflictError("Research session is in trash", "session_in_trash");
    if (session.status !== "active") throw new ResearchConflictError("Research session is archived", "session_archived");
    return task;
  }

  private validateCitationInput(content: string, options: ResearchTurnOptions): void {
    try { validateResearchMessageInput({ content, ...options }); }
    catch (error) { throw new ResearchValidationError(error instanceof Error ? error.message : "Invalid message"); }
  }

  private resolveCitations(sessionId: string, inputs: ResearchTurnOptions["citations"]): import("@clew/capture-contracts").ResearchMessageCitation[] | undefined {
    return inputs?.map((input, index) => {
      try {
        this.resolveSelectionReference(sessionId, input.selectionId);
        const selection = new ResearchSelectionService(this.store).getSelection(sessionId, input.selectionId);
        if (selection.status !== "active") throw new Error("stale selection");
        const anchor = selection.anchor;
        const snapshot = anchor.kind === "snapshot" ? this.store.getResearchContentSnapshot(anchor.contentSnapshotId) : undefined;
        const message = anchor.kind === "message" ? this.store.getResearchMessageBody(anchor.messageId) : undefined;
        if (snapshot) {
          const attachment = this.store.getResearchAttachment(snapshot.attachmentId);
          const savedDocumentVersion = this.options.savedDocumentSnapshotEligible?.(snapshot, sessionId) === true;
          if (!savedDocumentVersion && (!attachment || attachment.status !== "ready" || attachment.contentSnapshotId !== snapshot.id)) {
            throw new Error("unavailable material");
          }
        }
        return {
          selectionId: selection.id, text: selection.text, anchor,
          sourceTitle: snapshot?.title ?? "模型回答",
          sourceNodeId: message?.nodeId ?? selection.nodeId ?? sessionId,
          ...(input.question?.trim() ? { question: input.question.trim() } : {}),
        };
      } catch {
        throw new ResearchConflictError(`第 ${index + 1} 张引用卡片的来源已变化或不可用，请重新选择或移除该卡片。问题和引用已保留。`, "citation_source_changed");
      }
    });
  }

  private resolveSelectionReference(sessionId: string, selectionId: string | undefined): { selectionId: string } | undefined {
    if (!selectionId) return undefined;
    const selection = this.store.getResearchSelection(selectionId);
    if (!selection || selection.sessionId !== sessionId || selection.status !== "active") {
      throw new ResearchConflictError("selectionId must reference an active selection in this session", "selection_source_changed");
    }
    if (selection.anchor.kind === "snapshot") {
      const snapshot = this.store.getResearchContentSnapshot(selection.anchor.contentSnapshotId);
      if (!snapshot || snapshot.sessionId !== sessionId) throw new ResearchValidationError("selection source is no longer available");
    } else {
      const message = this.store.getResearchMessageBody(selection.anchor.messageId);
      if (!message || message.sessionId !== sessionId) throw new ResearchConflictError("selection source is no longer available", "selection_source_changed");
      if (!isCompletedAnswerSource(message)) {
        throw new ResearchConflictError("Selection source must be a completed answer", "answer_source_not_completed");
      }
      const expectedVersion = selection.anchor.location?.bodyVersionId;
      if (expectedVersion && researchBodyVersionId(message.id, message.content) !== expectedVersion) {
        throw new ResearchConflictError("selection source version is no longer current", "selection_source_changed");
      }
    }
    return { selectionId: selection.id };
  }

  private resolveMaterialReferences(
    sessionId: string,
    contentSnapshotIds: readonly string[] | undefined,
    legacyContentSnapshotId: string | undefined,
  ): ResearchMessageMaterialReference[] {
    if (contentSnapshotIds && legacyContentSnapshotId) {
      throw new ResearchValidationError("contentSnapshotId conflicts with contentSnapshotIds");
    }
    const snapshotIds = contentSnapshotIds ?? (legacyContentSnapshotId ? [legacyContentSnapshotId] : []);
    if (new Set(snapshotIds).size !== snapshotIds.length) {
      throw new ResearchValidationError("contentSnapshotIds must not contain duplicates");
    }
    return snapshotIds.map((contentSnapshotId) => {
      const snapshot = this.store.getResearchContentSnapshot(contentSnapshotId);
      if (!snapshot || snapshot.sessionId !== sessionId) {
        throw new ResearchValidationError("contentSnapshotIds must reference available materials in this session");
      }
      const attachment = this.store.getResearchAttachment(snapshot.attachmentId);
      if (!attachment || attachment.sessionId !== sessionId || attachment.status !== "ready" || attachment.contentSnapshotId !== snapshot.id) {
        throw new ResearchValidationError("contentSnapshotIds must reference completed materials in this session");
      }
      const source = researchSnapshotText(snapshot.blocks);
      if (!source) throw new ResearchValidationError("Attached material does not contain readable text");
      return {
        contentSnapshotId: snapshot.id,
        attachmentId: attachment.id,
        title: snapshot.title,
        includedCharacters: source.length,
        totalCharacters: source.length,
      };
    });
  }

  withExecutionEvents(task: ResearchTaskRecord, events = this.store.listResearchTaskEventsByTypes(task.id, ["execution", "activity"])): ResearchTaskRecord {
    const publicTask = redactTaskSearchQueries(task);
    const generationAttempt = task.generationAttempt ?? 1;
    return {
      ...publicTask,
      executionEvents: events
        .flatMap((event) => event.type === "execution" ? [event.execution] : []),
      activityEvents: events.flatMap((event) => {
        if (event.type !== "activity") return [];
        const activity = publicDirectChatActivity(event.activity);
        return activity?.generationAttempt === generationAttempt ? [activity] : [];
      }),
    };
  }

  publicMessage(message: ResearchMessageRecord): ResearchMessageRecord {
    return redactMessageSearchQueries(message);
  }

  getTaskSnapshot(id: string): Extract<ResearchTaskEvent, { type: "snapshot" }> {
    const snapshot = this.store.getResearchTaskSnapshot(id);
    if (!snapshot) throw new ResearchNotFoundError("Research task not found");
    const session = this.store.getResearchSession(snapshot.task.sessionId);
    if (!session || isTrashed(session)) throw new ResearchNotFoundError("Research task not found");
    return {
      type: "snapshot",
      snapshotSeq: snapshot.snapshotSeq,
      task: this.withExecutionEvents(snapshot.task, snapshot.events),
      message: this.publicMessage(snapshot.message),
      createdAt: new Date().toISOString(),
    };
  }

  getTaskEvents(id: string, afterId = 0): ResearchTaskEvent[] {
    const generationAttempt = this.requireStoredTask(id).generationAttempt ?? 1;
    return this.store.listResearchTaskEvents(id, afterId).flatMap((event) => {
      if (event.type !== "activity") return [redactTaskEventSearchQueries(event)];
      const activity = publicDirectChatActivity(event.activity);
      return activity?.generationAttempt === generationAttempt ? [{ ...event, activity }] : [];
    });
  }

  async retryTask(id: string): Promise<ResearchTaskRecord> {
    const current = this.requireMutableTask(id);
    const explanation = this.store.getResearchMessage(current.outputMessageId)?.termPreviewId;
    if (explanation && this.options.retryExplanation && this.store.getResearchTermPreview(explanation)) {
      await this.options.retryExplanation(explanation);
      return this.getTask(id);
    }
    assertResearchTaskAvailable(current);
    if (current.status !== "failed" || !current.retryable) throw new ResearchValidationError("Research task is not retryable");
    // Failure retry is the same submitted task: preserve its frozen model and search route.
    // Exception: when the task failed with platform quota_exhausted and the user has configured
    // a personal API key / connection, recover onto the personal connection so clicking "重新生成" works.
    const reroutedIntent = current.error?.code === "quota_exhausted"
      ? await this.resolveQuotaRecoveryRetryIntent(current)
      : undefined;
    const refreshedIntent = !reroutedIntent && current.executionIntent
      ? await this.refreshStaleFrozenModelIntent(current, current.executionIntent)
      : undefined;
    const intent = reroutedIntent ?? refreshedIntent ?? current.executionIntent ?? await this.resolveLegacyRetryIntent(current);
    const task = await this.store.retryResearchTask(current, intent.model.provider, intent.model.model, DIRECT_CHAT_PROMPT_VERSION);
    if (reroutedIntent || refreshedIntent || !current.executionIntent) await this.store.saveResearchTaskExecutionIntent(task.id, intent);
    if ((this.options.autoRunSubmittedTasks ?? this.options.autoRunTasks) !== false) this.scheduleTask(task.id);
    return this.getTask(task.id);
  }

  /** 暂停当前物理流并保留可恢复断点。 */
  async pauseTask(id: string): Promise<ResearchTaskRecord> {
    const current = this.requireMutableTask(id);
    if (this.store.getResearchMessage(current.outputMessageId)?.termPreviewId) throw new ResearchValidationError("解释生成可停止后重试");
    if (current.status !== "queued" && current.status !== "streaming" && current.status !== "running") {
      throw new ResearchValidationError("Research task is not pausable");
    }
    this.requestedInterrupts.set(id, "paused");
    try {
      const paused = await this.store.pauseResearchTask(id);
      this.abortControllers.get(id)?.abort(createAbortReason("user_cancel", "task paused"));
      return this.withExecutionEvents(paused);
    } finally {
      if (this.requestedInterrupts.get(id) === "paused") this.requestedInterrupts.delete(id);
    }
  }

  /** 继续：保持冻结输入，清除不完整正文并开始新的物理生成尝试。 */
  async resumeTask(id: string): Promise<ResearchTaskRecord> {
    const current = this.requireMutableTask(id);
    assertResearchTaskAvailable(current);
    if (current.status !== "paused") throw new ResearchValidationError("Research task is not paused");
    const refreshedIntent = current.executionIntent
      ? await this.refreshStaleFrozenModelIntent(current, current.executionIntent)
      : undefined;
    const task = await this.store.restartPausedResearchTask(id);
    if (refreshedIntent) {
      await this.store.saveResearchTaskExecutionIntent(task.id, refreshedIntent);
    }
    if ((this.options.autoRunSubmittedTasks ?? this.options.autoRunTasks) !== false) this.scheduleTask(task.id);
    return this.getTask(task.id);
  }

  /** 停止当前物理流并写入终态事件。 */
  async stopTask(id: string, expectedAttempt?: number, abortReason: PhysicalAbortReasonCode = "user_cancel"): Promise<ResearchTaskRecord> {
    const current = this.requireMutableTask(id);
    const attempt = expectedAttempt ?? current.generationAttempt ?? 1;
    assertGenerationAttempt(current, attempt);
    const explanation = this.store.getResearchMessage(current.outputMessageId)?.termPreviewId;
    if (explanation) {
      if (this.options.stopExplanation && this.store.getResearchTermPreview(explanation)) {
        await this.options.stopExplanation(explanation, abortReason);
        return this.getTask(id);
      }
      if (current.status !== "streaming" && current.status !== "running" && current.status !== "paused" && current.status !== "queued") {
        return this.getTask(id);
      }
    }
    const currentView = this.withExecutionEvents(current);
    if (current.status !== "streaming" && current.status !== "running") {
      await this.store.stopResearchTask(id, attempt);
      await this.notifyTaskTerminal(id);
      return this.getTask(id);
    }
    assertGenerationAttempt(this.requireStoredTask(id), attempt);
    this.requestedInterrupts.set(id, "stopped");
    try {
      const active = current.executionIntent?.taskMode === "chat" ? currentView.activityEvents?.at(-1) : undefined;
      if (active?.status === "started") {
        const elapsedMs = current.startedAt
          ? Math.max(active.elapsedMs, Date.now() - Date.parse(current.startedAt))
          : active.elapsedMs;
        await this.store.appendDirectChatActivity(id, { ...active, status: "stopped", elapsedMs, reasonCode: "stopped" });
      }
      await this.store.stopResearchTask(id, attempt);
      this.abortControllers.get(id)?.abort(createAbortReason(abortReason, "task stopped"));
      await this.notifyTaskTerminal(id);
      return this.getTask(id);
    } finally {
      if (this.requestedInterrupts.get(id) === "stopped") this.requestedInterrupts.delete(id);
    }
  }

  /** 重新生成：替换当前正文，任务 queued 重跑。 */
  async regenerateTask(id: string): Promise<ResearchTaskRecord> {
    const current = this.requireMutableTask(id);
    assertResearchTaskAvailable(current);
    if (current.status !== "completed" && current.status !== "stopped") {
      throw new ResearchValidationError("Research task is not regenerable");
    }
    const latestInput = this.store.listResearchMessageBodiesByNode(current.nodeId ?? current.sessionId)
      .filter((message) => message.role === "user" && !message.termPreviewId && !message.isInheritedPrefix)
      .at(-1);
    if (latestInput?.id !== current.inputMessageId) throw new ResearchValidationError("Only the last answer in this node can be regenerated", "invalid_request");
    const intent = await this.resolveExecutionIntentForNewAttempt(current);
    const task = await this.store.regenerateResearchTask(current, intent.model.provider, intent.model.model, DIRECT_CHAT_PROMPT_VERSION);
    await this.store.saveResearchTaskExecutionIntent(task.id, intent);
    if ((this.options.autoRunSubmittedTasks ?? this.options.autoRunTasks) !== false) this.scheduleTask(task.id);
    return this.getTask(task.id);
  }

  private async resolveQuotaRecoveryRetryIntent(task: ResearchTaskRecord): Promise<ResearchExecutionIntent | undefined> {
    const nodeId = task.nodeId ?? task.sessionId;
    const node = this.store.getResearchNode(nodeId);
    const saved = node?.composerPreferences ?? DEFAULT_COMPOSER_PREFERENCES;
    const webSearchMode = task.webSearchMode ?? task.executionIntent?.webSearch.mode ?? saved.webSearchMode ?? "on_demand";
    const recovered = await this.resolveQuotaRecoveryPreferences(nodeId, { webSearchMode });
    if (!recovered) return undefined;
    const omitPersonalization = task.executionIntent !== undefined;
    const resolved = await this.resolveDirectChatIntentWithThinkingFallback(recovered, {
      omitPersonalization,
      omitVisualization: true,
    });
    return this.mergeFrozenIntentFieldsOnRecovery(resolved, task.executionIntent);
  }

  /**
   * 失败重试默认沿用冻结路线；但若冻结的模型连接已轮换凭据/更新配置（configurationVersion 递增），
   * 旧版本已永久失效，继续沿用只会立即报 model_route_unavailable。
   * 此时就地刷新到同一连接、同一模型的最新版本；仅当该连接已被移除或停用且非订阅授权切换时才回退节点当前选择，
   * 并严格保留原冻结时刻、个性化与可视化等快照字段。
   */
  private async refreshStaleFrozenModelIntent(
    _task: ResearchTaskRecord,
    frozen: ResearchExecutionIntent,
  ): Promise<ResearchExecutionIntent | undefined> {
    if (frozen.taskMode !== "chat") return undefined;
    return this.refreshStaleModelIntent(frozen, (prefs) =>
      this.resolveDirectChatIntentWithThinkingFallback(prefs, { omitPersonalization: true, omitVisualization: true }),
    );
  }

  private async resolveExecutionIntentForNewAttempt(task: ResearchTaskRecord): Promise<ResearchExecutionIntent> {
    const nodeId = task.nodeId ?? task.sessionId;
    if (task.completionMetadata?.quotaStopped === true) {
      const recovered = await this.resolveQuotaRecoveryPreferences(nodeId);
      if (recovered) return this.resolveDirectChatIntentWithThinkingFallback(recovered);
    }
    const node = this.store.getResearchNode(nodeId);
    const saved = node?.composerPreferences ?? DEFAULT_COMPOSER_PREFERENCES;
    const replacedSelection = this.fallbackDeletedPlatformSelection(saved.modelSelection);
    const current = replacedSelection && replacedSelection !== saved.modelSelection
      ? { ...saved, modelSelection: replacedSelection }
      : saved;
    return this.resolveDirectChatIntentWithThinkingFallback(current);
  }

  private async resolveLegacyRetryIntent(task: ResearchTaskRecord): Promise<ResearchExecutionIntent> {
    const node = this.store.getResearchNode(task.nodeId ?? task.sessionId);
    const saved = node?.composerPreferences;
    return this.resolveDirectChatExecutionIntent({
      webSearchMode: task.webSearchMode ?? task.executionIntent?.webSearch.mode ?? saved?.webSearchMode ?? "on_demand",
      ...(saved?.modelSelection ? { modelSelection: saved.modelSelection } : {}),
      ...(saved?.thinking ? { thinking: saved.thinking } : {}),
      thinkingEnabled: saved?.thinking ? thinkingIsEnabled(saved.thinking) : (task.thinkingEnabled ?? saved?.thinkingEnabled ?? false),
    }, { omitPersonalization: true, omitVisualization: true });
  }

  async resumeTasks(): Promise<number> {
    if (this.closed) return 0;
    this.activeResumes += 1;
    try {
      const interrupted = this.store.failInterruptedResearchTasks();
      const tasks = this.store.listRecoverableResearchTasks();
      let index = 0;
      let started = 0;
      const workerCount = Math.min(MAX_RESUME_CONCURRENCY, tasks.length);
      await Promise.all(Array.from({ length: workerCount }, async () => {
        while (!this.closed && index < tasks.length) {
          const task = tasks[index++]!;
          started++;
          try {
            await this.processTask(task.id);
          } catch {
            // One task failing to resume must not abort remaining recoverable tasks.
          }
        }
      }));
      return interrupted + started;
    } finally {
      this.activeResumes -= 1;
    }
  }

  async processTask(id: string): Promise<void> {
    if (this.closed) return;
    const saved = this.store.getResearchTask(id);
    if (saved && this.store.getResearchMessage(saved.outputMessageId)?.termPreviewId) return;
    if (this.running.has(id)) {
      this.pendingRerun.add(id);
      return;
    }
    this.running.add(id);
    try {
      const currentTask = this.store.getResearchTask(id);
      if (currentTask && isRetiredDeepResearchTask(currentTask)) {
        if (["queued", "running", "streaming", "paused"].includes(currentTask.status)) {
          await this.store.stopResearchTask(id);
        }
        return;
      }
      const directAbortController = new AbortController();
      this.abortControllers.set(id, directAbortController);
      const directProvider = (this.provider?.streamDirectChatStep || this.provider?.streamDirectChat)
        ? this.provider as ResearchGenerationProvider & DirectChatProvider
        : undefined;
      await new DirectChatRunner(this.store, directProvider, this.options.beforeTaskCompleted, this.options.memory, this.options.nodeContext).run(id, directAbortController.signal);
      await this.notifyTaskCompleted(id);
      await this.notifyTaskTerminal(id);
    } finally {
      this.abortControllers.delete(id);
      this.running.delete(id);
      if (this.pendingRerun.delete(id) && !this.closed) this.scheduleTask(id);
    }
  }

  private async notifyTaskCompleted(id: string): Promise<void> {
    const task = this.store.getResearchTask(id);
    if (task?.status !== "completed") return;
    try {
      await this.options.onTaskCompleted?.(task);
    } catch {
      // Sidecar failure cannot change the answer terminal state.
    }
  }

  private async notifyTaskTerminal(id: string): Promise<void> {
    const task = this.store.getResearchTask(id);
    if (!task || (task.status !== "completed" && task.status !== "failed" && task.status !== "stopped")) return;
    const dedupKey = `${task.id}:${task.generationAttempt ?? 1}:${task.status}`;
    if (this.notifiedTerminalKeys.has(dedupKey)) return;
    this.notifiedTerminalKeys.add(dedupKey);
    if (this.notifiedTerminalKeys.size > 2_000) {
      const oldest = this.notifiedTerminalKeys.values().next().value;
      if (oldest !== undefined) this.notifiedTerminalKeys.delete(oldest);
    }
    try {
      await this.options.onTaskTerminal?.(task);
    } catch {
      // Telemetry/audit observer failure must never affect task state.
    }
  }

  private turnForTask(task: ResearchTaskRecord): ResearchTurnAccepted {
    const session = this.store.getResearchSession(task.sessionId);
    const inputMessage = this.store.getResearchMessage(task.inputMessageId);
    const outputMessage = this.store.getResearchMessage(task.outputMessageId);
    if (!session || !inputMessage || !outputMessage) throw new Error("Research task references incomplete persisted state");
    return {
      session,
      inputMessage: this.publicMessage(inputMessage),
      outputMessage: this.publicMessage(outputMessage),
      task: this.withExecutionEvents(task),
    };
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
    this.scheduledTasks += 1;
    setImmediate(() => {
      this.scheduledTasks -= 1;
      void this.processTask(id).catch(() => undefined);
    });
  }
}

function redactSearchCalls(calls: readonly NativeWebSearchCall[]): NativeWebSearchCall[] {
  return calls.map(({ id, status }) => ({ id, status }));
}

/** Public API/SSE projection: historical records stay intact at rest, but full queries never leave the service. */
function redactTaskSearchQueries(task: ResearchTaskRecord): ResearchTaskRecord {
  const { activityEvents: _untrustedActivityEvents, ...record } = task;
  const publicRecord = task.executionIntent?.taskMode === "material_research"
    ? (({ executionIntent: _privateMaterialIntent, ...safe }) => safe)(record)
    : record;
  return {
    ...publicRecord,
    ...(task.nativeWebSearch ? { nativeWebSearch: { ...task.nativeWebSearch, calls: redactSearchCalls(task.nativeWebSearch.calls) } } : {}),
    ...(task.webSearch ? { webSearch: { ...task.webSearch, calls: redactSearchCalls(task.webSearch.calls) } } : {}),
  };
}

const DIRECT_CHAT_ACTIVITY_STAGE_SET = new Set<string>(DIRECT_CHAT_ACTIVITY_STAGES);
const DIRECT_CHAT_ACTIVITY_STATUS_SET = new Set(["started", "completed", "failed", "stopped"]);
const DIRECT_CHAT_ACTIVITY_ROUTE_SET = new Set(["disabled", "provider_native", "tavily_context", "external_context"]);
const DIRECT_CHAT_ACTIVITY_REASON_SET = new Set(["model_unavailable", "route_unavailable", "provider_error", "timeout", "protocol_error", "empty_response", "citation_validation_failed", "stopped"]);

/** Explicit public whitelist: never spread persisted activity JSON into HTTP/SSE. */
function publicDirectChatActivity(value: unknown): DirectChatActivityRecord | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const candidate = value as Record<string, unknown>;
  if (!DIRECT_CHAT_ACTIVITY_STAGE_SET.has(String(candidate.stage))
    || !DIRECT_CHAT_ACTIVITY_STATUS_SET.has(String(candidate.status))
    || !DIRECT_CHAT_ACTIVITY_ROUTE_SET.has(String(candidate.route))
    || !Number.isSafeInteger(candidate.generationAttempt) || Number(candidate.generationAttempt) < 1
    || typeof candidate.usedFallback !== "boolean") return undefined;
  const count = (field: string): number | undefined => Number.isSafeInteger(candidate[field]) && Number(candidate[field]) >= 0 ? Number(candidate[field]) : undefined;
  const callCount = count("callCount");
  const sourceCount = count("sourceCount");
  const elapsedMs = count("elapsedMs");
  if (callCount === undefined || sourceCount === undefined || elapsedMs === undefined) return undefined;
  const reasonCode = typeof candidate.reasonCode === "string" && DIRECT_CHAT_ACTIVITY_REASON_SET.has(candidate.reasonCode)
    ? candidate.reasonCode as DirectChatActivityRecord["reasonCode"] : undefined;
  if ((candidate.status === "failed" || candidate.status === "stopped") !== Boolean(reasonCode)) return undefined;
  const context = projectDirectChatActivityContext(String(candidate.stage), candidate.context);
  return {
    stage: candidate.stage as DirectChatActivityRecord["stage"],
    status: candidate.status as DirectChatActivityRecord["status"],
    generationAttempt: Number(candidate.generationAttempt),
    route: candidate.route as DirectChatActivityRecord["route"],
    usedFallback: candidate.usedFallback,
    callCount,
    sourceCount,
    elapsedMs,
    ...(reasonCode ? { reasonCode } : {}),
    ...(context ? { context } : {}),
  };
}

function redactMessageSearchQueries(message: ResearchMessageRecord): ResearchMessageRecord {
  return {
    ...message,
    ...(message.nativeWebSearch ? { nativeWebSearch: { ...message.nativeWebSearch, calls: redactSearchCalls(message.nativeWebSearch.calls) } } : {}),
    ...(message.webSearch ? { webSearch: { ...message.webSearch, calls: redactSearchCalls(message.webSearch.calls) } } : {}),
  };
}

function redactTaskEventSearchQueries(event: ResearchTaskEvent): ResearchTaskEvent {
  if (event.type === "search_call" || event.type === "web_search") {
    return { ...event, call: redactSearchCalls([event.call])[0]!, task: redactTaskSearchQueries(event.task) };
  }
  if (event.type === "snapshot" || event.type === "completed" || event.type === "failed" || event.type === "stopped") {
    return { ...event, task: redactTaskSearchQueries(event.task), message: redactMessageSearchQueries(event.message) };
  }
  if (event.type === "citation_candidate" || event.type === "body_demoted_to_commentary") {
    return { ...event, message: redactMessageSearchQueries(event.message) };
  }
  if (event.type === "execution" && event.message) {
    return { ...event, message: redactMessageSearchQueries(event.message) };
  }
  return event;
}

export class ResearchNotFoundError extends Error {}
export class ResearchValidationError extends Error {
  constructor(message: string, readonly code: "invalid_request" | "deep_research_removed" | "model_route_unavailable" | "thinking_unavailable" | "native_web_search_unavailable" | "web_search_unavailable" | "material_research_context_unavailable" | "project_not_found" = "invalid_request") {
    super(message);
  }
}

/** 会话处于回收站时仍可读，但变更类请求（消息/导入/改名/移动/归档）一律拒绝。 */
export class ResearchConflictError extends Error {
  constructor(
    message: string,
    readonly code: "session_in_trash" | "session_archived" | "session_busy" | "session_not_trashed" | "node_busy" | "node_deletion_changed" | "node_deletion_busy" | "idempotency_key_conflict" | "generation_attempt_changed" | "task_state_conflict" | "answer_source_not_completed" | "selection_source_changed" | "citation_source_changed" | "already_grown" | "expansion_not_ready" | "expansion_in_progress" = "session_in_trash",
  ) {
    super(message);
  }
}

export function assertGenerationAttempt(task: ResearchTaskRecord, expectedAttempt: number): void {
  if ((task.generationAttempt ?? 1) !== expectedAttempt) throw new ResearchConflictError("这条回答已开始新一轮生成，本次停止未执行。", "generation_attempt_changed");
}

/** 会话是否处于回收站（软删除置位 trashedAt）。 */
export function isTrashed(session: ResearchSessionRecord): boolean {
  return Boolean((session as ResearchSessionRecord & { trashedAt?: string }).trashedAt);
}

function assertResearchTaskAvailable(task: ResearchTaskRecord): void {
  if (isRetiredDeepResearchTask(task)) {
    throw new ResearchValidationError("深度研究功能已停用，历史报告可以继续阅读。", "deep_research_removed");
  }
}
