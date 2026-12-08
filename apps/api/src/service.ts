import { normalizeThinkingValue, thinkingIsEnabled, validateThinkingValue, type ThinkingValue, type ThinkingCapability } from "@clew/capture-contracts";
import { resolveThinkingCapability, unknownThinkingCapability } from "@clew/model-gateway";
import { MODEL_CATALOG_THINKING_VERSION, ModelCatalog } from "./model-catalog.js";
import { validateModelSelection, normalizeComposerPreferences, type ModelSelection } from "@clew/capture-contracts";
import { LearningMemoryService, type LearningMemoryProvider } from "./learning-memory.js";
import { NodeContextChatService } from "./node-context-chat.js";
import { ChatGptPlanConnection } from "./chatgpt-plan-connection.js";
import { CodexSubscriptionConnection, type SubscriptionStorage } from "./codex-subscription-connection.js";
import { KNOWLEDGE_ORIGIN_TASK_VERSION, DEFAULT_WEAK_MARKERS, parseWeakMarkerPreferences, weakMarkerEnabled, type WeakMarkerPreferences } from "@clew/capture-contracts";
import { createDefaultPersonalization, parsePersonalizationPreferences, type PersonalizationPreferences, type PersonalizationSettings } from "@clew/capture-contracts";
import {
  FEATURE_GUIDE_IDS,
  createDefaultFeatureGuideState,
  isFeatureGuideId,
  parseFeatureGuideState,
  parseFeatureGuideUpdateInput,
  type FeatureGuideId,
  type FeatureGuideState,
} from "@clew/capture-contracts";
import {
  DEFAULT_VISUALIZATION_PREFERENCES,
  parseVisualizationPreferences,
  type VisualizationPreferences,
} from "@clew/capture-contracts";
import { KnowledgeCloudService, type KnowledgeCloudProvider } from "./knowledge-cloud.js";
import { randomUUID } from "node:crypto";

import {
  mkdir,
  rm,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  MODEL_PURPOSES,
  EXTERNAL_SEARCH_SERVICES,
  WEB_SEARCH_PROVIDER_LABELS,
  type ExternalServiceId,
  type WebSearchConfiguration,
  type WebSearchSelection,
  TERM_MARKER_EXTRACTION_PROMPT_VERSION,
  TERM_IDENTITY_VERIFY_PROMPT_VERSION,
  researchBodyVersionId,
  type AiConfigurationView,
  type ComposerPreferences,
  type ResearchTaskRecord,
  type ResearchTermPreviewInput,
  type TermMarker,
  type TermDetectionResult,
  type RetryTermDetectionInput,
  type ResearchMessageRecord,
  type ResearchSessionRecord,
  type ActiveModelRoute,
  type ModelPurpose,
  type ModelRoutingView,
  type ProviderDefinition,
  type ProviderModelDiscoveryInput,
  type ProviderModelDiscoveryResult,
  type ProviderProfile,
  type ProviderProfileInput,
  type ProviderProfileTestInput,
  type ProviderCredentialView,
  type ProviderTestResult,
  type ExternalServiceCredentialStatus,
  type ExternalServiceConnectionTestResult,
  RESEARCH_GROUNDING_MAX_SOURCES,
  RESEARCH_GROUNDING_TEXT_MAX_CHARACTERS,
  type ResearchGroundingScopeStatus,
  type ResearchExecutionIntent,
  type ResearchMapSettings,
  type ResearchNodeRecord,
  type ModelCallRecord,
  type ResearchNodeView,
  resolveFragmentExcerpt,
  type ResearchBodyVersionRecord,
  type ResearchBodyVersionView,
  type ResearchMessageBodyRecord,
  measureResearchContentLength,
  redactGroundingValue,
  sanitizeGroundingUrl,
} from "@clew/capture-contracts";
import { ClewStore } from "./store.js";
import { DIRECT_CHAT_PROMPT_VERSION } from "./direct-chat.js";
import { searchWebContext, WebSearchError } from "./web-search-context.js";
import { officialDeepSeekSearch, resolveWebSearchRoute } from "./web-search-routing.js";
import { assembleConnectionTestContext, assemblePurposeContext } from "./model-context.js";
import { selectTermEntityMentions } from "./term-marker-position.js";

const RESEARCH_MAP_DEFAULT_FOCUS_SETTING_KEY = "research_map_default_focus_from_node";
const FEATURE_GUIDES_SETTING_KEY = "feature_guides";
const VISUALIZATION_SETTING_KEY = "visualization";

function executionControlError(code: "model_not_configured" | "model_route_unavailable" | "thinking_unavailable", message: string): Error & { code: typeof code } {
  return Object.assign(new Error(message), { name: "ExecutionControlError", code });
}

import { deriveMessageBodyArtifacts } from "./body-artifacts.js";
import {
  DEFAULT_PROVIDER_REGISTRY,
  ModelGateway,
  ProviderRuntimeResolver,
  discoverProviderModels as discoverProviderModelsViaGateway,
  supportsNativeWebSearch,
  validateExternalProviderBaseUrl,
  fingerprintBaseUrl,
} from "@clew/model-gateway";

import {
  ResearchSessionService,
  ResearchConflictError,
  ResearchValidationError,
  isTrashed,
  type ResearchGenerationProvider,
} from "./research.js";
import { ResearchImportService } from "./research-import.js";
import { DocumentReadingService, DOCUMENT_TRANSLATION_PROMPT_VERSION, documentTranslationExactLiterals } from "./document-reading.js";
import { BATCH_TRANSLATION_PROMPTS, TranslationLengthError, TranslationResponseError } from "./document-translation.js";
import {
  ResearchTermMarkerExtractionService,
  termMarkerFailure,
  type ResearchTermMarkerExtractionProvider,
} from "./term-marker-extraction.js";
import { ResearchSelectionService } from "./selection.js";
import { NodeGrowthService } from "./deep-research.js";
import { ResearchLaterService } from "./research-later.js";
import {
  TermDetectionService,
  validateTermMarkers,
} from "./term-detection.js";
import { ResearchTermPreviewService, ResearchTermPreviewValidationError } from "./term-preview.js";
import { ParentChainContextService } from "./parent-chain-context.js";
import { NodeNamingService } from "./node-naming.js";
import { listResearchConcepts } from "./term-concepts.js";
import { SessionTitlingService } from "./session-titling.js";
import { ResearchProjectService } from "./projects.js";
import { ChatRunRecordsService } from "./chat-run-records.js";
import { TokenUsageService, type TokenUsageExternalSource } from "./token-usage.js";

export class ValidationError extends Error {}
export class NotFoundError extends Error {}
class BudgetExceededError extends Error {}

export class CaptureService {
  private closed = false;
  private bootstrap?: Promise<unknown>;
  private bootstrapPending = true;
  private backgroundRecoveryStarted = false;
  private featureGuideWriteChain?: Promise<void>;
  isBackgroundIdle(): boolean {
    return !this.bootstrapPending
      && this.research.isIdle()
      && this.researchImports.isIdle()
      && this.documents.isIdle()
      && this.termMarkers.isIdle()
      && this.termPreviews.isIdle()
      && this.memory.isIdle()
      && this.knowledgeCloud.isIdle()
      && this.nodeNaming.isIdle()
      && this.sessionTitling.isIdle();
  }
  /** Website wiring must finish before persisted work can access credentials or billing. */
  resumeBackgroundTasks(): void {
    if (this.closed || this.backgroundRecoveryStarted) return;
    this.backgroundRecoveryStarted = true;
    if (this.options.autoRunResearchTasks !== false) {
      void this.research.resumeTasks().catch(() => undefined);
      void this.termMarkers.resumeTasks().catch(() => undefined);
      void this.termPreviews.resumeTasks().catch(() => undefined);
      void this.documents.resumeTasks().catch(() => undefined);
      this.memory.resumeTasks();
    }
    if (this.options.autoRunResearchImports !== false) void this.researchImports.resumeTasks().catch(() => undefined);
  }
  async shutdown(): Promise<void> {
    this.closed = true;
    await Promise.all([this.research.shutdown(), this.researchImports.shutdown(), this.documents.shutdown(), this.termMarkers.shutdown(),
      this.termPreviews.shutdown(), this.memory.shutdown(), this.knowledgeCloud.shutdown(), this.nodeNaming.shutdown(), this.nodeContext?.shutdown(), this.bootstrap, this.codexSubscription.shutdown(), this.featureGuideWriteChain]);
  }
  private providerTransform?: (provider: import("@clew/model-gateway").ModelProvider, profile: ProviderProfile) => import("@clew/model-gateway").ModelProvider;
  private providerCredentialResolver?: (profileId: string) => string | undefined;
  private webSearchFetchResolver?: (profile: ProviderProfile | undefined, context?: { provider: string; taskId: string; connectionVersion?: number }) => typeof fetch;
  private websiteModelPolicy?: {
    assertEditable(id: string): void;
    assertAllowed(profile: ProviderProfile): void;
    discovery(profile: ProviderProfile): import("@clew/capture-contracts").ProviderModelDiscoveryResult | undefined;
    fetch: typeof fetch;
  };
  setWebsiteModelAccess(credentials: (profileId: string) => string | undefined, search: NonNullable<CaptureService["webSearchFetchResolver"]>, policy?: CaptureService["websiteModelPolicy"]): void {
    this.providerCredentialResolver = credentials;
    this.webSearchFetchResolver = search;
    this.websiteModelPolicy = policy;
  }
  setProviderTransform(transform: NonNullable<CaptureService["providerTransform"]>): void {
    this.providerTransform = transform;
    this.purposeGatewaysStale = true;
  }
  readonly chatGptPlan: ChatGptPlanConnection;
  readonly codexSubscription: CodexSubscriptionConnection;
  readonly nodeContext?: NodeContextChatService;
  private currentModelRoute?: ActiveModelRoute;
  private modelGatewayResolver?: (route: ActiveModelRoute) => Promise<ModelGateway | undefined>;
  /** 按用途（chat / auxiliary / translation）解析出的网关快照；配置或路由变化后标记 stale，下次使用时重建。 */
  private purposeGateways = new Map<ModelPurpose, ModelGateway>();
  private purposeGatewaysStale = true;
  /** 网关重建失败的具体原因（停用/缺 Key/解析失败），经 getAiConfiguration 暴露给界面。 */
  private modelGatewayError?: string;
  readonly research: ResearchSessionService;
  readonly researchImports: ResearchImportService;
  readonly documents: DocumentReadingService;
  readonly researchSelections: ResearchSelectionService;
  readonly nodeGrowth: NodeGrowthService;
  readonly researchLater: ResearchLaterService;
  readonly memory: LearningMemoryService;
  readonly knowledgeCloud: KnowledgeCloudService;
  readonly termMarkers: ResearchTermMarkerExtractionService;
  readonly termDetection: TermDetectionService;
  readonly termPreviews: ResearchTermPreviewService;

  readonly parentChainContext: ParentChainContextService;
  readonly nodeNaming: NodeNamingService;
  readonly sessionTitling: SessionTitlingService;
  readonly chatRunRecords: ChatRunRecordsService;
  readonly tokenUsage: TokenUsageService;
  readonly projects: ResearchProjectService;

  private tokenUsageExternalSource?: TokenUsageExternalSource;
  private onProviderProfilesChanged?: () => void;
  private onResearchTaskTerminal?: (task: ResearchTaskRecord) => void | Promise<void>;
  private onTermPreviewTerminal?: (preview: import("@clew/capture-contracts").ResearchTermPreviewRecord) => void | Promise<void>;
  private onDocumentExplanationTerminal?: (explanation: import("@clew/capture-contracts").ResearchDocumentExplanationRecord) => void | Promise<void>;
  setTokenUsageExternalSource(source: TokenUsageExternalSource | undefined): void {
    this.tokenUsageExternalSource = source;
    this.tokenUsage.setExternalSource(source);
  }
  setProviderProfilesChangedListener(listener: (() => void) | undefined): void {
    this.onProviderProfilesChanged = listener;
  }
  setResearchTaskTerminalListener(listener: ((task: ResearchTaskRecord) => void | Promise<void>) | undefined): void {
    this.onResearchTaskTerminal = listener;
  }
  setTermPreviewTerminalListener(
    listener: ((preview: import("@clew/capture-contracts").ResearchTermPreviewRecord) => void | Promise<void>) | undefined,
  ): void {
    this.onTermPreviewTerminal = listener;
  }
  setDocumentExplanationTerminalListener(
    listener: ((explanation: import("@clew/capture-contracts").ResearchDocumentExplanationRecord) => void | Promise<void>) | undefined,
  ): void {
    this.onDocumentExplanationTerminal = listener;
  }

  constructor(
    private readonly store: ClewStore,
    private readonly artifactRoot: string,
    private modelGateway?: ModelGateway,
    private readonly options: { subscriptionStorage?: SubscriptionStorage; subscriptionFetch?: typeof fetch; knowledgeCloudProvider?: KnowledgeCloudProvider; memoryProvider?: LearningMemoryProvider; autoRunRecentOrganization?: boolean; recentLeaseMs?: number; providerBaseUrlValidator?: (value: string) => Promise<string>; modelDiscoveryFetch?: typeof fetch; webSearchFetch?: typeof fetch; researchProvider?: ResearchGenerationProvider; termMarkerExtractionProvider?: ResearchTermMarkerExtractionProvider; autoRunResearchTasks?: boolean; deferBackgroundRecovery?: boolean; autoRunSubmittedResearchTasks?: boolean; autoRunResearchImports?: boolean; documentParser?: import("./document-parser.js").DocumentParser; mvpDemoMode?: boolean; runtimeVersion?: string } = {},
  ) {
    this.chatGptPlan = new ChatGptPlanConnection(join(dirname(this.artifactRoot), "chatgpt-plan"), async (configured) => {
      for (const profile of this.store.listProviderProfiles().filter((item) => item.providerId === "openai-chatgpt-plan")) {
        const updated: ProviderProfile = {
          ...profile,
          credentialConfigured: configured,
          configurationVersion: profile.configurationVersion + 1,
          updatedAt: new Date().toISOString(),
        };
        await this.store.saveProviderProfile(updated);
        if (!profile.credentialConfigured && configured) {
          await this.promotePersonalChatRouteFromPlatform(updated);
        }
      }
      this.purposeGatewaysStale = true;
      await this.rebuildDefaultGateway();
      this.onProviderProfilesChanged?.();
    }, { storage: options.subscriptionStorage, manualCallback: Boolean(options.subscriptionStorage), fetchImpl: options.subscriptionFetch });
    this.codexSubscription = new CodexSubscriptionConnection(options.subscriptionStorage ?? {
      load: async channel => { const raw = this.store.getSetting(`subscription:${channel}`); return raw ? JSON.parse(raw) : undefined; },
      save: async (channel, value) => this.store.saveSetting(`subscription:${channel}`, JSON.stringify(value)),
    }, async configured => {
      for (const profile of this.store.listProviderProfiles().filter(item => item.providerId === "openai-codex-subscription")) {
        const updated: ProviderProfile = {
          ...profile,
          credentialConfigured: configured,
          configurationVersion: profile.configurationVersion + 1,
          updatedAt: new Date().toISOString(),
        };
        await this.store.saveProviderProfile(updated);
        if (!profile.credentialConfigured && configured) {
          await this.promotePersonalChatRouteFromPlatform(updated);
        }
      }
      this.purposeGatewaysStale = true;
      await this.rebuildDefaultGateway();
      this.onProviderProfilesChanged?.();
    }, options.subscriptionFetch);
    this.chatRunRecords = new ChatRunRecordsService(this.store);
    this.tokenUsage = new TokenUsageService(this.store);
    if (this.tokenUsageExternalSource) this.tokenUsage.setExternalSource(this.tokenUsageExternalSource);
    this.attachModelGateway(this.modelGateway);
    this.parentChainContext = new ParentChainContextService(this.store);
    // Persistent knowledge bases are retired; no ingestion service is started.
    this.projects = new ResearchProjectService(this.store);
    this.nodeNaming = new NodeNamingService(this.store, async () => this.gatewayForPurpose("auxiliary"), this.parentChainContext);
    this.sessionTitling = new SessionTitlingService(this.store, async () => this.gatewayForPurpose("auxiliary"));
    this.termMarkers = new ResearchTermMarkerExtractionService(this.store, {
      markerPreferences: () => this.getWeakMarkerSettings(),
      provider: this.options.termMarkerExtractionProvider ?? this.termMarkerExtractionProviderFor(this.modelGateway),
      autoRunTasks: !this.options.deferBackgroundRecovery && this.options.autoRunResearchTasks !== false,
      autoRunSubmittedTasks: (this.options.autoRunSubmittedResearchTasks ?? this.options.autoRunResearchTasks) !== false,
      parentContext: (nodeId, messageId) => this.parentChainContext.buildTermExplorationContext(nodeId, messageId),
      concepts: (nodeId) => {
        const node = this.store.getResearchNode(nodeId);
        return node ? listResearchConcepts(this.store, node.sessionId) : [];
      },
    });
    this.knowledgeCloud = new KnowledgeCloudService(this.store, this.options.knowledgeCloudProvider ?? {
      group: async (input, taskId) => {
        const gateway = await this.gatewayForPurpose("auxiliary");
        if (!gateway) throw new Error("model_unavailable");
        return gateway.groupLearningKnowledge(input, taskId);
      },
    });
    this.memory = new LearningMemoryService(this.store, this.options.memoryProvider ?? {
      model: () => this.modelExecutionIntent("auxiliary"),
      recognize: async (input, task) => {
        const gateway = await this.gatewayForExecutionIntent(task.model, "auxiliary");
        if (!gateway) throw new Error("model_unavailable");
        this.attachModelGateway(gateway);
        return gateway.recognizeLearningKnowledge(input, task.id);
      },
    }, (this.options.autoRunSubmittedResearchTasks ?? this.options.autoRunResearchTasks) !== false, task => this.prepareCompletedAnswerTermMarkers(task), !this.options.deferBackgroundRecovery);
    this.nodeContext = new NodeContextChatService(this.store, this.memory);
    this.research = new ResearchSessionService(this.store, {
      memory: this.memory,
      personalization: () => this.getPersonalizationSettings().preferences,
      visualization: () => this.getVisualizationSettings(),
      provider: this.options.researchProvider ?? this.researchProviderFor(this.modelGateway),
      nodeContext: this.nodeContext,
      isPlatformConnection: (connectionId) => {
        const stored = this.store.getProviderProfile(connectionId);
        if (stored) return stored.managedBy === "platform";
        return connectionId === "website-platform" || connectionId.startsWith("platform-");
      },
      hasProviderProfile: (connectionId) => Boolean(this.store.getProviderProfile(connectionId)),
      findEnabledPlatformSelection: (preferred) => {
        const candidates = this.store.listProviderProfiles().filter(
          (p) => p.managedBy === "platform" && p.enabled && p.credentialConfigured,
        );
        if (!candidates.length) return undefined;
        if (preferred?.provider && preferred?.model) {
          const exact = candidates.find(
            (p) => p.providerId === preferred.provider && (p.enabledModels?.includes(preferred.model!) || p.model === preferred.model),
          );
          if (exact) return { connectionId: exact.id, modelId: preferred.model };
        }
        if (preferred?.model) {
          const byModel = candidates.find(
            (p) => p.enabledModels?.includes(preferred.model!) || p.model === preferred.model,
          );
          if (byModel) return { connectionId: byModel.id, modelId: preferred.model };
        }
        const first = candidates[0]!;
        return { connectionId: first.id, modelId: first.enabledModels?.[0] ?? first.model };
      },
      isModelIntentCurrent: (model) => this.isFrozenModelIntentCurrent(model),
      autoRunTasks: !this.options.deferBackgroundRecovery && this.options.autoRunResearchTasks !== false,
      autoRunSubmittedTasks: (this.options.autoRunSubmittedResearchTasks ?? this.options.autoRunResearchTasks) !== false,
      permanentlyDelete: (sessionId) => this.researchImports.permanentlyDeleteSession(sessionId),
      fixedMaterialSnapshotId: (node) => node.id === node.sessionId
        ? this.store.getResearchDocumentBySession(node.sessionId)?.originalSnapshotId : undefined,
      savedDocumentSnapshotEligible: (snapshot, sessionId) => {
        if (!snapshot.documentVersion) return false;
        const document = this.store.getResearchDocument(snapshot.documentVersion.documentId);
        return document?.sessionId === sessionId && document.id === snapshot.documentVersion.documentId;
      },
      onSessionActivated: (sessionId) => this.termMarkers.resumeSessionTasks(sessionId),
      onSessionDeactivated: (sessionId) => this.documents?.abortSessionTasks(sessionId),
      hasBusyDocumentTask: (sessionId) => this.documents?.hasBusyTask(sessionId) ?? false,
      onTaskQueued: async (task) => {
        this.memory.enqueue(task);
        // Direct chat keeps only the deterministic local title update; no title model call.
        if (task.nodeId === task.sessionId) {
          await this.sessionTitling.nameSession(task.sessionId);
        }
      },
      retryExplanation: id => this.termPreviews.retryTask(id),
      stopExplanation: (id, abortReason) => this.termPreviews.stopTask(id, abortReason),
      beforeTaskCompleted: (task) => this.prepareCompletedAnswerTermMarkers(task),
      onTaskCompleted: async (task) => {
        if (task.nodeId && task.nodeId !== task.sessionId) {
          const input = this.store.getResearchMessage(task.inputMessageId);
          if (input && !input.termPreviewId && !input.isInheritedPrefix && input.content.trim()) {
            await this.nodeNaming.nameChildNodeFromFirstQuestion(task.nodeId, input.content);
          }
        }
      },
      onTaskTerminal: (task) => this.onResearchTaskTerminal?.(task),
    });
    this.researchImports = new ResearchImportService(this.store, join(this.artifactRoot, "research-imports"), {
      documentParser: this.options.documentParser,
      autoRunTasks: !this.options.deferBackgroundRecovery && this.options.autoRunResearchImports !== false,
      autoRunSubmittedTasks: (this.options.autoRunSubmittedResearchTasks ?? this.options.autoRunResearchImports) !== false,
      onSnapshotCompleted: (snapshot) => {
        void this.documents?.handleImportCompleted(snapshot).catch(() => undefined);
      },
      onTaskTerminal: (task) => {
        void this.documents?.handleImportTerminal(task).catch(() => undefined);
      },
      onTaskRetried: (task) => {
        void this.documents?.handleImportRetried(task).catch(() => undefined);
      },
    });
    this.documents = new DocumentReadingService(this.store, this.research, this.researchImports, {
      autoRunTasks: !this.options.deferBackgroundRecovery && this.options.autoRunResearchTasks !== false,
      autoRunSubmittedTasks: (this.options.autoRunSubmittedResearchTasks ?? this.options.autoRunResearchTasks) !== false,
      markerModelRoute: () => this.modelExecutionIntent("auxiliary"),
      markerPreferences: () => this.getWeakMarkerSettings(),
      personalization: () => this.getPersonalizationSettings().preferences,
      translationRoute: () => this.resolveTranslationRoute(),
      translationRouteForSelection: (selection) => this.resolveTranslationRoute(selection),
      onExplanationGrown: (task) => this.prepareCompletedAnswerTermMarkers(task),
      onExplanationTerminal: (explanation) => this.onDocumentExplanationTerminal?.(explanation),
      provider: {
        translateBatch: async input => {
          const gateway = await this.gatewayForExecutionIntent(input.model, "translation");
          if (!gateway) throw executionControlError("model_route_unavailable", "翻译任务冻结的模型连接已变更或不可用。请检查原连接，或明确发起重译。");
          this.attachModelGateway(gateway);
          const result = await gateway.runTranslationPrompt({
            system: BATCH_TRANSLATION_PROMPTS[input.promptVersion],
            user: JSON.stringify({ items: input.items, glossary: input.glossary }),
          }, { thinkingControl: input.thinking, signal: input.signal,
            context: { workflowRunId: input.taskId, workflowStepId: input.batchId, retryCount: input.retryCount, purpose: "document_translation", promptVersion: input.promptVersion } });
          const lengthLimited = ["length", "max_tokens", "MAX_TOKENS"].includes(result.finishReason ?? "");
          try { return { output: JSON.parse(result.content), lengthLimited }; }
          catch { if (lengthLimited) throw new TranslationLengthError("供应商输出长度不足"); throw new TranslationResponseError("invalid_response", "模型返回的翻译格式无法读取，本次未保存不完整译文。已完成的内容仍保留，可继续未完成翻译。"); }
        },
        translate: async (input) => {
          const gateway = await this.gatewayForExecutionIntent(input.model, "chat");
          if (!gateway) throw executionControlError("model_route_unavailable", "翻译任务冻结的模型连接当前不可用。");
          this.attachModelGateway(gateway);
          const result = await gateway.runDiagnosticPrompt({
            system: "你是 Clew 的文档翻译器。把当前结构化内容块翻译为简体中文。保留公式、变量、数值、单位、代码、引用标识和专名必要原文；表格单元格只翻译自然语言。requiredExactLiterals 中每一项都必须以完全相同的字符形式出现在译文中，不能换算、改写或本地化数字。使用给定术语约定，并结合相邻块判断语义。只返回 JSON：{translation:string, glossary:[{source:string,translation:string}]}。",
            user: JSON.stringify({ block: input.block, previous: input.previous?.text, next: input.next?.text,
              glossary: input.glossary, requiredExactLiterals: documentTranslationExactLiterals(input.block.text) }),
          }, { thinking: false, responseFormat: "json_object", signal: input.signal,
            context: { workflowRunId: input.taskId, purpose: "document_translation", promptVersion: DOCUMENT_TRANSLATION_PROMPT_VERSION } });
          const parsed = JSON.parse(result.content) as { translation?: unknown; glossary?: unknown };
          if (typeof parsed.translation !== "string") throw new Error("Translation output is invalid");
          const glossary = Array.isArray(parsed.glossary) ? parsed.glossary.flatMap((entry) => {
            const item = entry as { source?: unknown; translation?: unknown };
            return typeof item.source === "string" && typeof item.translation === "string" ? [{ source: item.source, translation: item.translation }] : [];
          }) : undefined;
          return { text: parsed.translation, ...(glossary ? { glossary } : {}) };
        },
        extractMarkers: async (input) => {
          const provider = this.options.termMarkerExtractionProvider ?? this.termMarkerExtractionProviderFor(this.modelGateway);
          if (!provider) throw new Error("Extraction model is unavailable");
          return provider.extractTermMarkers({ taskId: input.taskId, modelRoute: input.modelRoute,
            phase: "full", blocks: input.blocks, coveredTerms: [], nodeDepth: 0,
            markerPreferences: this.getWeakMarkerSettings() });
        },
      },
    });
    this.researchSelections = new ResearchSelectionService(this.store);
    this.nodeGrowth = new NodeGrowthService(this.store, {
      explainSelection: async (nodeId, selectionId, key) => {
        const { preview, selection } = await this.termPreviews.startSelection(nodeId, selectionId, key);
        return this.nodeGrowth.startChildNodeFromTermPreview(preview.id, `term-growth:${preview.id}`, undefined, selection);
      },
      research: this.research,
      autoRunTasks: false,
      onTermPreviewChildReady: (task) => this.prepareCompletedAnswerTermMarkers(task),
      reviewTermMarker: (nodeId, input) => this.reviewTermMarker(nodeId, input),
    });
    this.researchLater = new ResearchLaterService(this.store);
    this.termDetection = new TermDetectionService();
    this.termPreviews = new ResearchTermPreviewService(this.store, {
      onAnswerCompleted: task => this.prepareCompletedAnswerTermMarkers(task),
      onPreviewTerminal: (preview) => this.onTermPreviewTerminal?.(preview),
      research: this.research,
      parentChainContext: this.parentChainContext,
      weakMarkerPreferences: () => this.getWeakMarkerSettings(),
      personalization: () => this.getPersonalizationSettings().preferences,
      reviewTermMarker: (nodeId, input) => this.reviewTermMarker(nodeId, input),
      autoRunTasks: !this.options.deferBackgroundRecovery && this.options.autoRunResearchTasks !== false,
      autoRunSubmittedTasks: (this.options.autoRunSubmittedResearchTasks ?? this.options.autoRunResearchTasks) !== false,
      recoverOnConstruct: Boolean(this.options.researchProvider),
    });
    // #35：启动时对历史研究正文做确定性、幂等的正文版本与语义片段回填。
    // 不调用模型、不删除原文；同文同标识，重复执行无副作用。
    setImmediate(() => {
      this.bootstrap = (async () => {
        if (this.closed || this.store.getSetting("body_versions_backfilled_v1") === "1") return;
        await this.backfillResearchBodyVersions();
        if (!this.closed) {
          await this.store.saveSetting("body_versions_backfilled_v1", "1");
        }
      })()
        .catch(() => undefined)
        .finally(() => { this.bootstrapPending = false; });
    });
  }

  setModelGateway(gateway: ModelGateway | undefined, route?: ActiveModelRoute): void {
    this.modelGateway = gateway;
    this.currentModelRoute = route ? structuredClone(route) : undefined;
    if (gateway) this.modelGatewayError = undefined;
    this.purposeGatewaysStale = true;
    this.attachModelGateway(gateway);
    if (!this.options.researchProvider) this.research.setProvider(this.researchProviderFor(gateway));
    if (!this.options.termMarkerExtractionProvider) this.termMarkers.setProvider(this.termMarkerExtractionProviderFor(gateway));
    if (!this.options.deferBackgroundRecovery && this.options.autoRunResearchTasks !== false) {
      void this.termPreviews.resumeTasks().catch(() => undefined);
    }
  }

  setModelGatewayResolver(resolver: ((route: ActiveModelRoute) => Promise<ModelGateway | undefined>) | undefined): void {
    this.modelGatewayResolver = resolver;
  }

  private async prepareCompletedAnswerTermMarkers(task: ResearchTaskRecord): Promise<void> {
    const message = this.store.getResearchMessage(task.outputMessageId);
    if (!message || message.role !== "assistant" || message.isInheritedPrefix || !message.content.trim()) return;
    const nodeId = task.nodeId ?? message.nodeId ?? message.branchId ?? task.sessionId;
    const citations = this.store.listResearchCitationsForMessages([message.id]);
    const version = await this.getOrCreateBodyArtifacts(nodeId, message, citations);
    const existing = this.store.getResearchTermMarkerTaskByMessage(message.id);
    if (existing?.bodyVersionId === version.id && existing.generationAttempt === (task.generationAttempt ?? 1) && existing.fullReviewRequested) return;
    await this.termMarkers.enqueueForResearchTask(task, true);
  }

  async getResearchContentView(sessionId: string, snapshotId: string): Promise<import("@clew/capture-contracts").ResearchContentView> {
    return this.researchImports.getContent(sessionId, snapshotId);
  }

  /** 打开解释和显式生长只核对当前持久标记及其来源，不再次调用抽取模型。 */
  private async reviewTermMarker(nodeId: string, input: ResearchTermPreviewInput): Promise<TermMarker> {
    if (!weakMarkerEnabled(input.marker, this.getWeakMarkerSettings())) {
      throw new ResearchTermPreviewValidationError("该类型的弱标记已关闭，可在个性化设置中开启。");
    }
    const task = this.store.listResearchTasksByNode(nodeId).find((task) => task.outputMessageId === input.messageId);
    const message = this.store.getResearchMessage(input.messageId);
    if (!task || !message || message.isInheritedPrefix) throw new ResearchTermPreviewValidationError("找不到该标记对应的回答。");
    const version = await this.getOrCreateBodyArtifacts(nodeId, message, this.store.listResearchCitationsForMessages([message.id]));
    const reviewed = this.store.getResearchTermMarkerTaskByMessage(message.id);
    const currentMessage = this.store.getResearchMessage(message.id);
    const currentTask = this.store.getResearchTask(task.id);
    const session = this.store.getResearchSession(task.sessionId);
    if (!currentMessage || currentMessage.status === "failed" || researchBodyVersionId(message.id, currentMessage.content) !== version.id
      || currentTask?.generationAttempt !== task.generationAttempt || !session || session.trashedAt) {
      throw new ResearchTermPreviewValidationError("来源回答已更新，请重新选择当前回答中的概念。");
    }
    if (reviewed?.status !== "completed" || reviewed.bodyVersionId !== version.id
      || reviewed.generationAttempt !== (task.generationAttempt ?? 1)) {
      throw new ResearchTermPreviewValidationError("该标记的来源结果尚不可用，请稍后重试。");
    }
    const marker = validateTermMarkers(currentMessage.content, reviewed.markers).find((candidate) =>
      weakMarkerEnabled(candidate, this.getWeakMarkerSettings())
      && candidate.text === input.marker.text && candidate.category === input.marker.category
      && candidate.blockOrdinal === input.marker.blockOrdinal && candidate.startOffset === input.marker.startOffset
      && candidate.endOffset === input.marker.endOffset);
    if (!marker) throw new ResearchTermPreviewValidationError("该标记已更新，请查看当前回答中的可展开概念。");
    return marker;
  }

  async retryTermDetection(taskId: string, input: RetryTermDetectionInput): Promise<TermDetectionResult> {
    if (!input || typeof input.bodyVersionId !== "string" || !input.bodyVersionId
      || !Number.isSafeInteger(input.generationAttempt) || input.generationAttempt < 1
      || !Number.isSafeInteger(input.extractionAttempt) || input.extractionAttempt < 0) {
      throw new ResearchValidationError("请提供当前回答版本与识别尝试。");
    }
    const extraction = this.store.getResearchTermMarkerTask(taskId);
    if (!extraction) throw new NotFoundError("该回答没有可重新识别的任务。");
    const task = this.store.listResearchTasks(extraction.sessionId).find(task => task.outputMessageId === extraction.messageId);
    if (!task) throw new NotFoundError("来源回答不存在。");
    await this.termMarkers.retryForResearchTask(task, input);
    const message = this.store.getResearchMessage(extraction.messageId);
    const session = this.store.getResearchSession(extraction.sessionId);
    if (!message || !session || session.trashedAt) throw new NotFoundError("来源回答已不可用。");
    return this.termDetectionFor(message, this.store.getResearchTask(task.id), session,
      this.parentChainContext.buildTermExplorationContext(extraction.nodeId).currentNodeDepth);
  }

  private termDetectionFor(message: ResearchMessageRecord, task: ResearchTaskRecord | undefined,
    session: ResearchSessionRecord, nodeDepth: number): TermDetectionResult {
    const stored = this.store.getResearchTermMarkerTaskByMessage(message.id);
    const markerTask = task && task.status === "completed" && message.status === "completed"
      && stored?.nodeId === (message.nodeId ?? message.branchId ?? session.id) && stored.sessionId === session.id
      && stored.bodyVersionId === researchBodyVersionId(message.id, message.content)
      && stored.generationAttempt === (task.generationAttempt ?? 1) ? stored : undefined;
    const preferences = this.getWeakMarkerSettings();
    const frozen = markerTask?.markerPreferences ?? DEFAULT_WEAK_MARKERS;
    const enabled = !session.trashedAt && ((preferences.concept && frozen.concept) || (preferences.insight && frozen.insight));
    const markers = markerTask?.markers ?? [];
    const status = !enabled ? "unavailable" : markerTask?.status === "completed" ? "ready"
      : markerTask?.status === "failed" ? "failed"
        : session.status === "active" && (markerTask?.status === "queued" || markerTask?.status === "running") ? "pending" : "unavailable";
    const terms = !enabled || markerTask?.status !== "completed" || markers.length === 0
      ? []
      : selectTermEntityMentions(message.content, validateTermMarkers(message.content, markers), [], markerTask?.conflictingRanges)
        .filter(marker => weakMarkerEnabled(marker, preferences));
    return {
      messageId: message.id, taskId: markerTask?.id,
      extractionAttempt: markerTask ? markerTask.attempts + (markerTask.status === "queued" ? 1 : 0) : undefined,
      bodyVersionId: markerTask?.bodyVersionId, generationAttempt: markerTask?.generationAttempt,
      terms, detectedAt: markerTask?.updatedAt ?? message.updatedAt,
      status, policy: "bounded_ai", canRetry: status === "failed" && session.status === "active",
      ...(status === "failed" ? { error: termMarkerFailure(markerTask?.error?.code) } : {}),
      convergence: { termDensity: "full", nodeDepth, contentLength: measureResearchContentLength(message.content), reason: "none" },
      suppressedCount: markers.length - terms.length,
    };
  }

  /**
   * 节点页 HTTP 视图：在已有节点消息数据上附加 H3b 术语检测结果与 E1 切片。
   * 弱标记只从独立旁路任务读取；没有可用结果时返回空数组，不影响原消息。
   * #43 起切片只读（卡片骨架），不再惰性派生临时切片——正式生成路径已写入。
   */
  async getResearchNodeView(nodeId: string): Promise<ResearchNodeView> {
    const owner = this.store.getResearchNode(nodeId);
    const session = owner ? this.store.getResearchSession(owner.sessionId) : undefined;
    if (!owner || !session || session.trashedAt) throw new NotFoundError("Research node not found");
    this.store.listResearchTermEntities(session.id);
    const view = this.nodeGrowth.getNodeView(nodeId);
    const nodeDepth = this.parentChainContext.buildTermExplorationContext(nodeId).currentNodeDepth;
    const termDetections: NonNullable<ResearchNodeView["termDetections"]> = {};
    const slices: NonNullable<ResearchNodeView["slices"]> = {};
    const bodyVersions: NonNullable<ResearchNodeView["bodyVersions"]> = {};
    for (const message of view.messages) {
      if (message.role !== "assistant" || message.status !== "completed" || message.isInheritedPrefix) continue;
      const task = view.tasks.find((candidate) => candidate.outputMessageId === message.id);
      if (session.status === "active" && task?.status === "completed"
        && (task.promptVersion.startsWith("term-preview-") || task.promptVersion === KNOWLEDGE_ORIGIN_TASK_VERSION)) {
        await this.prepareCompletedAnswerTermMarkers(task).catch(() => undefined);
      }
      termDetections[message.id] = this.termDetectionFor(message, task, session, nodeDepth);
      slices[message.id] = this.store.listSlicesByMessage(message.id);
      const version = await this.getOrCreateBodyArtifacts(nodeId, message, view.citations ?? []);
      const { content: _content, ...summary } = version;
      bodyVersions[message.id] = summary;
    }
    const publicMessages = view.messages.map((message) => this.research.publicMessage(message));
    const publicTasks = view.tasks.map((task) => this.research.withExecutionEvents(task));
    const answerReceipts = this.tokenUsage.receiptsForNode(nodeId, publicMessages, publicTasks);
    return {
      ...view,
      messages: publicMessages,
      tasks: publicTasks,
      termDetections,
      termPreviews: this.termPreviews.listForNode(nodeId),
      slices,
      bodyVersions,
      ...(Object.keys(answerReceipts).length ? { answerReceipts } : {}),
    };
  }

  /**
   * #35：为一条已完成助手消息获取或确定性派生正文版本与语义片段（惰性兜底）。
   * 只有版本摘要仍与当前消息正文一致时才复用；重新生成后同一消息会保留历史正文
   * 版本，必须按当前正文另派生，避免把旧版本误当成当前正文。缺失或不一致时按正文
   * 确定性派生（有正式切片→正式片段，否则临时片段）。幂等：同文同 id，重复调用/
   * 重启无副作用。不调用模型、不删除原文。
   */
  private async getOrCreateBodyArtifacts(
    nodeId: string,
    message: Pick<ResearchMessageBodyRecord, "id" | "nodeId" | "branchId" | "sessionId" | "content" | "createdAt">,
    citations: import("@clew/capture-contracts").ResearchCitationRecord[],
  ): Promise<ResearchBodyVersionRecord> {
    const scopeNodeId = message.nodeId ?? message.branchId ?? nodeId;
    const slices = this.store.listSlicesByMessage(message.id);
    const { version, fragments } = deriveMessageBodyArtifacts({
      nodeId: scopeNodeId,
      message: { id: message.id, content: message.content, createdAt: message.createdAt ?? new Date().toISOString() },
      slices,
      citations,
    });
    const existing = this.store.getBodyVersionForMessage(message.id);
    if (existing?.contentHash === version.contentHash) return existing;
    // 同一内容可能在稍后的重新生成中再次成为当前正文；它已有稳定版本时直接复用，
    // 既不重写历史定位，也不因内容摘要主键重复而误报一个未持久化的新版本。
    const matchingHistoricalVersion = this.store.getBodyVersion(version.id);
    if (matchingHistoricalVersion?.contentHash === version.contentHash) return matchingHistoricalVersion;
    // 表约束按 (message_id, version) 保留历史正文；正文 ID 仍只由消息和内容摘要决定。
    // 重新生成时必须递增版本号，不能让 INSERT OR IGNORE 静默吞掉新的内容版本。
    const currentVersion = existing ? { ...version, version: existing.version + 1 } : version;
    await this.store.createResearchBodyVersion(currentVersion);
    await this.store.createSemanticFragments(fragments);
    return currentVersion;
  }

  /**
   * #35：服务启动时对历史研究正文做确定性回填。遍历所有已完成助手消息，
   * 为缺失正文版本的消息补建版本与片段。确定、幂等、不调模型、不删数据。
   * 按消息隔离失败，单条异常不阻断整体回填。
   */
  async backfillResearchBodyVersions(): Promise<{ processed: number; created: number }> {
    let processed = 0;
    let created = 0;
    for (const session of this.store.listResearchSessions()) {
      for (const message of this.store.listResearchMessageBodies(session.id)) {
        if (message.role !== "assistant" || message.status !== "completed" || message.isInheritedPrefix || !message.content.trim()) continue;
        processed += 1;
        try {
          const citations = this.store.listResearchCitationsForMessages([message.id]);
          const scopeNodeId = message.nodeId ?? message.branchId ?? session.id;
          const before = this.store.getBodyVersionForMessage(message.id);
          const version = await this.getOrCreateBodyArtifacts(scopeNodeId, message, citations);
          if (before?.id !== version.id) created += 1;
        } catch {
          // 单条消息回填失败只跳过该条，不阻断其余；派生失败不污染正文（ADR-0004）。
        }
      }
    }
    return { processed, created };
  }

  /**
   * #35：正文版本只读视图。片段附运行时派生摘录（不入库）。
   * 版本缺失 → NotFoundError（404）；片段范围/校验和损坏 → 抛出明确一致性错误，
   * 绝不静默关联到其他文本（验收 6）。
   */
  getResearchBodyVersionView(bodyVersionId: string): ResearchBodyVersionView {
    const version = this.store.getBodyVersion(bodyVersionId);
    if (!version) throw new NotFoundError(`Body version not found: ${bodyVersionId}`);
    const node = this.store.getResearchNode(version.nodeId);
    const session = node ? this.store.getResearchSession(node.sessionId) : undefined;
    if (!node || !session || session.trashedAt) {
      throw new NotFoundError(`Body version not found: ${bodyVersionId}`);
    }
    const fragments = this.store.listFragmentsByBodyVersion(bodyVersionId).map((fragment) => ({
      ...fragment,
      excerpt: resolveFragmentExcerpt(version, fragment),
    }));
    return { version, fragments };
  }

  private attachModelGateway(gateway: ModelGateway | undefined): void {
    gateway?.setCallListener(async (event) => {
      const usage = event.usage;
      const record: ModelCallRecord = {
        id: randomUUID(),
        physicalRequestIds: event.physicalRequestIds,
        workflowRunId: event.context.workflowRunId,
        workflowStepId: event.context.workflowStepId,
        ...(event.context.answerPlanId ? { answerPlanId: event.context.answerPlanId } : {}),
        provider: event.provider,
        model: event.model,
        purpose: event.context.purpose ?? "unknown",
        promptVersion: event.promptVersion,
        envelope: event.envelope,
        availability: event.availability,
        requestedBudget: event.requestedBudget,
        resolvedBudget: event.resolvedBudget,
        appliedBudget: event.appliedBudget,
        ...(event.context.sourceSliceIds ? { sourceSliceIds: [...new Set(event.context.sourceSliceIds)].sort() } : {}),
        ...(event.context.sourceFragmentIds ? { sourceFragmentIds: [...new Set(event.context.sourceFragmentIds)].sort() } : {}),
        ...(event.context.tokenBudget !== undefined ? { tokenBudget: event.context.tokenBudget } : {}),
        ...(event.context.contextAssembly ? { contextAssembly: event.context.contextAssembly } : {}),
        ...(event.finishReason ? { finishReason: event.finishReason } : {}),
        ...(event.completionDiagnostic ? { completionDiagnostic: event.completionDiagnostic } : {}),
        toolCallCount: event.toolCallCount,
        ...(event.errorCategory ? { errorCategory: event.errorCategory } : {}),
        buildFingerprint: this.options.runtimeVersion ?? event.buildFingerprint,
        status: event.status,
        inputTokens: usage?.inputTokens ?? 0,
        outputTokens: usage?.outputTokens ?? 0,
        cacheHitTokens: usage?.inputCacheHitTokens ?? 0,
        ...(usage?.inputCacheWriteTokens !== undefined ? { cacheWriteTokens: usage.inputCacheWriteTokens } : {}),
        estimatedCostUsd: event.estimatedCostUsd ?? 0,
        costStatus: event.estimatedCostUsd === undefined ? "unknown" : "estimated",
        latencyMs: event.latencyMs,
        retryCount: event.retryCount,
        errorMessage: event.errorMessage,
        createdAt: event.createdAt,
        completedAt: event.completedAt,
      };
      await this.store.saveModelCall(record);
    });
  }

  private researchProviderFor(gateway: ModelGateway | undefined): ResearchGenerationProvider | undefined {
    const service = this;
    const groundingCapability = gateway?.providerGroundingCapability;
    return {
      provider: gateway?.providerName ?? "unconfigured",
      model: gateway?.modelName ?? "unconfigured",
      promptVersion: DIRECT_CHAT_PROMPT_VERSION,
      groundingCapability,
      supportsNativeWebSearch: groundingCapability === "openai_web_search",
      async resolveTaskRoute(deepResearch, requestedThinking, selection) {
        if (selection) await service.validateSelection(selection);
        const purpose = deepResearch ? "auxiliary" : "chat";
        const modelIntent = service.modelExecutionIntent(purpose, selection);
        if (["openai-chatgpt-plan", "openai-codex-subscription"].includes(modelIntent?.provider ?? "")) await service.getModelCatalog();
        const purposeGateway = await service.gatewayForExecutionIntent(modelIntent, purpose);
        const routeCapability = service.aiRouteConfiguration(purpose, selection);
        const webSearch = routeCapability.webSearch;
        const externalConnectionVersions = Object.fromEntries([webSearch?.searchProvider, webSearch?.fallbackProvider].filter((id): id is ExternalServiceId => Boolean(id && id !== "deepseek")).map(id => [id, service.store.getExternalServiceCredentialVersion(id)]));
        return {
          provider: purposeGateway?.providerName,
          model: purposeGateway?.modelName,
          thinkingEnabled: requestedThinking && routeCapability.thinkingSupported,
          thinkingCapability: routeCapability.thinkingCapability,
          nativeWebSearchSupported: webSearch?.route === "provider_native",
          ...(webSearch?.available ? { webSearchRoute: webSearch.route, searchProvider: webSearch.searchProvider, fallbackProvider: webSearch.fallbackProvider, externalConnectionVersions } : {}),
          ...(modelIntent ? { modelIntent } : {}),
        };
      },
      async *streamDirectChatStep(input) {
        const purposeGateway = await service.generationGatewayForExecutionIntent(input.task.executionIntent, "chat");
        yield* purposeGateway.streamDirectChatStep(input.messages, {
          tools: input.tools,
          toolChoice: input.toolChoice,
          thinkingControl: input.task.executionIntent?.thinking.control,
          onThinking: input.onThinking,
          onToolCall: input.onToolCall,
          onDone: input.onDone,
          signal: input.signal,
          context: {
            workflowRunId: input.task.id,
            workflowStepId: `step-${input.stepIndex}`,
            purpose: input.purpose ?? "direct_chat",
            promptVersion: input.purpose ? input.task.promptVersion : DIRECT_CHAT_PROMPT_VERSION,
          },
        });
      },
      async *streamDirectChat(input) {
        const purposeGateway = await service.generationGatewayForExecutionIntent(input.task.executionIntent, "chat");
        const nativeWebSearch = input.route === "provider_native";
        yield* purposeGateway.streamDirectChat(input.messages, {
          system: input.system,
          thinkingControl: input.task.executionIntent?.thinking.control,
          onThinking: input.onThinking,
          nativeWebSearch,
          webSearchRoute: input.route,
          signal: input.signal,
          onDone: input.onDone,
          onWebSearch: input.onWebSearch,
          onCitation: input.onCitation,
          context: {
            workflowRunId: input.task.id,
            purpose: input.purpose ?? "direct_chat",
            promptVersion: input.purpose ? input.task.promptVersion : DIRECT_CHAT_PROMPT_VERSION,
          },
        });
      },
      validateWebSearchExecution(task) {
        const frozen = task.executionIntent?.webSearch;
        if (!frozen || frozen.mode !== "required") return;
        const route = frozen.route;
        if (route !== "external_context" && route !== "tavily_context") return;
        const provider = frozen.searchProvider ?? (route === "tavily_context" ? "tavily" : undefined);
        if (!provider || provider === "deepseek") return;
        const connectionVersion = frozen.externalConnectionVersions?.[provider] ?? 0;
        if (connectionVersion !== service.store.getExternalServiceCredentialVersion(provider)) {
          throw new WebSearchError("authentication", "搜索凭据已变更，请重新提交任务");
        }
      },
      async prepareWebSearchContext(messages, signal, timeContext, task, provider, options) {
        // Resolve the frozen model before sending a query to an external service.
        const gateway = await service.generationGatewayForExecutionIntent(task.executionIntent, "chat");
        const profileId = task.executionIntent?.model.providerProfileId;
        const profile = profileId ? service.store.getProviderProfile(profileId) : undefined;
        const connectionVersion = provider === "deepseek" ? undefined : task.executionIntent?.webSearch.externalConnectionVersions?.[provider] ?? 0;
        if (provider !== "deepseek" && connectionVersion !== service.store.getExternalServiceCredentialVersion(provider)) throw new WebSearchError("authentication", "搜索凭据已变更，请重新提交任务");
        const apiKey = provider === "deepseek"
          ? profile && officialDeepSeekSearch(profile) ? (service.providerCredentialResolver ? service.providerCredentialResolver(profile.id) : service.store.getProviderCredential(profile.id)) : undefined
          : service.store.getExternalServiceCredential(provider);
        if (!apiKey) throw new WebSearchError("authentication", `${WEB_SEARCH_PROVIDER_LABELS[provider]} 凭证不可用`);
        return searchWebContext(provider, apiKey, messages, {
          signal, timeContext, preformattedQuery: options?.preformattedQuery, fetchImpl: service.webSearchFetchResolver ? service.webSearchFetchResolver(profile, { provider, taskId: task.id, connectionVersion }) : service.options.webSearchFetch,
          async rewriteQuery(query, limits) {
            let rewritten = "";
            for await (const delta of gateway.streamDirectChat([{ role: "user", content: query }], {
              system: `把用户当前问题和最近一轮对话改写为一个网页搜索查询。保留核心实体、事实主题、来源约束和时间基准，历史只用于消歧。移除回答字数、风格和引用格式要求；用适合检索的语言与关键词表达，可以使用必要的搜索运算符。只输出查询文本，不回答问题、不添加解释或未经核实的事实。${limits ? `供应商要求最多 ${limits.characters} 个 Unicode 字符${limits.words ? `、${limits.words} 个空格分隔的词` : ""}。` : ""}`,
              webSearchRoute: "disabled", signal,
              context: { workflowRunId: task.id, purpose: "query_reformulation", promptVersion: "web-search-query-v2" },
            })) rewritten += delta;
            return rewritten;
          },
        });
      },
      async verifyTermIdentity(input) {
        const purposeGateway = await service.gatewayForPurpose("auxiliary");
        if (!purposeGateway) throw new Error("AI model is not configured");
        const assembly = assemblePurposeContext({
          purpose: "term_entity_verification",
          materials: [{ id: "term-identity", content: JSON.stringify(input) }],
        });
        return purposeGateway.verifyTermIdentityFromContext(assembly, {
          context: { workflowRunId: "", purpose: "term_entity_verification", promptVersion: TERM_IDENTITY_VERIFY_PROMPT_VERSION },
        });
      },
    };
  }

  private termMarkerExtractionProviderFor(gateway: ModelGateway | undefined): ResearchTermMarkerExtractionProvider | undefined {
    const service = this;
    return {
      get provider() { return service.modelExecutionIntent("auxiliary")?.provider ?? gateway?.providerName ?? "unconfigured"; },
      get model() { return service.modelExecutionIntent("auxiliary")?.model ?? gateway?.modelName ?? "unconfigured"; },
      modelRoute: () => service.modelExecutionIntent("auxiliary") ?? (gateway && !service.store.listProviderProfiles().length ? {
        purpose: "auxiliary", configurationSource: "injected_provider", configurationVersion: 1,
        provider: gateway.providerName, model: gateway.modelName, apiMode: "openai_chat_completions",
      } : null),
      async extractTermMarkers(input) {
        if (input.modelRoute === null) throw executionControlError("model_not_configured", termMarkerFailure("model_not_configured").message);
        const purposeGateway = await service.gatewayForExecutionIntent(input.modelRoute, "auxiliary");
        if (!purposeGateway) throw executionControlError(input.modelRoute ? "model_route_unavailable" : "model_not_configured",
          termMarkerFailure(input.modelRoute ? "model_route_unavailable" : "model_not_configured").message);
        service.attachModelGateway(purposeGateway);
        const profileId = input.modelRoute?.providerProfileId;
        const storedProfile = profileId ? service.store.getProviderProfile(profileId) : undefined;
        if (["openai-chatgpt-plan", "openai-codex-subscription"].includes(storedProfile?.providerId ?? "")) await service.getModelCatalog();
        const capability = storedProfile ? service.thinkingCapabilityForProfile({ ...storedProfile, model: input.modelRoute!.model }) : undefined;
        if (capability && !capability.canDisable) throw executionControlError("thinking_unavailable",
          "该辅助模型无法确认关闭思考。请在模型设置的辅助模型中选择支持关闭思考的模型；正文不受影响。");
        const assembly = assemblePurposeContext({
          purpose: "term_marker_extraction",
          workflowRunId: input.taskId,
          materials: [{
            id: `term-marker:${input.taskId}:${input.phase}`,
            content: JSON.stringify({
              phase: input.phase,
              blocks: input.blocks,
              conceptPath: input.conceptPath,
              rootQuestion: input.rootQuestion,
              currentQuestion: input.currentQuestion,
              markerPreferences: input.markerPreferences,
            }),
            sourceKind: "research_content",
            evidenceKind: "current_question",
          }],
        });
        return purposeGateway.extractTermMarkersFromContext(assembly, {
          ...(capability ? { thinkingControl: { value: "off" as const, capability } } : {}),
          context: {
            workflowRunId: input.taskId,
            purpose: "term_marker_extraction",
            promptVersion: TERM_MARKER_EXTRACTION_PROMPT_VERSION,
          },
        });
      },
    };
  }

  /** Clear all runtime persistence and artifact storage. */
  async clearAllData(): Promise<void> {
    await this.store.clearAllData();
    await rm(this.artifactRoot, { recursive: true, force: true });
    await mkdir(this.artifactRoot, { recursive: true });
  }

  /** 解析默认对话连接与模型：优先 chat 路由，其次首个已启用且已授权的个人连接，最后回退平台连接。 */
  private resolveDefaultChatProfile(): ProviderProfile | undefined {
    const chatRoute = this.store.listModelPurposeRoutes().find((route) => route.purpose === "chat");
    if (chatRoute) {
      const routed = this.store.getProviderProfile(chatRoute.profileId);
      if (routed?.enabled && routed.credentialConfigured) {
        const model = chatRoute.modelId ?? routed.enabledModels?.[0] ?? routed.model;
        return model ? { ...routed, model } : routed;
      }
    }
    const candidates = this.store.listProviderProfiles().filter((item) => item.enabled && item.credentialConfigured);
    const candidate = candidates.find((item) => item.managedBy !== "platform") ?? candidates[0];
    if (!candidate) return undefined;
    const model = candidate.enabledModels?.[0] ?? candidate.model;
    return model ? { ...candidate, model } : candidate;
  }

  getAiConfiguration(selection?: ModelSelection): AiConfigurationView {
    const profile = this.resolveDefaultChatProfile();
    const configured = Boolean(profile?.credentialConfigured) || this.store.getSetting("ai_configured") === "true";
    // 网关为空且存在重建失败原因时，展示具体原因（停用/缺 Key/解析失败），不再一律"未配置"。
    const modelError = !this.modelGateway ? this.modelGatewayError : undefined;
    return {
      consent: this.store.getSetting("ai_consent") === "true",
      configured,
      mode: this.options.mvpDemoMode ? "demo" : configured ? "real" : "unconfigured",
      provider: profile?.providerId ?? this.modelGateway?.providerName,
      model: profile?.model ?? this.modelGateway?.modelName,
      providerProfileId: profile?.id,
      webGrounding: this.modelGateway?.providerGroundingCapability,
      modelError,
      routes: {
        chat: this.aiRouteConfiguration("chat", selection),
        auxiliary: this.aiRouteConfiguration("auxiliary"),
      },
    };
  }

  async updateResearchNodeComposerPreferences(nodeId: string, preferences: ComposerPreferences): Promise<ResearchNodeRecord> {
    const node = this.store.getResearchNode(nodeId);
    if (!node) throw new NotFoundError("Research node not found");
    const session = this.store.getResearchSession(node.sessionId);
    if (session && isTrashed(session)) throw new ResearchConflictError("Research session is in trash");
    if (session?.status !== "active") throw new ResearchConflictError("Research session is archived");
    const next = normalizeComposerPreferences(preferences, node.composerPreferences);
    if (next.modelSelection) await this.validateSelection(next.modelSelection);
    await this.ensureThinkingCatalog(next.modelSelection);
    const capability = this.aiRouteConfiguration("chat", next.modelSelection).thinkingCapability;
    if (capability) {
      next.thinking = normalizeThinkingValue(next.thinking, capability);
      next.thinkingEnabled = thinkingIsEnabled(next.thinking);
    }
    const updated = await this.store.updateResearchNodeComposerPreferences(nodeId, next);
    if (!updated) throw new NotFoundError("Research node not found");
    return updated;
  }

  private aiRouteConfiguration(purpose: "chat" | "auxiliary", selection?: ModelSelection): NonNullable<AiConfigurationView["routes"]>[typeof purpose] {
    const assignedRoute = this.store.listModelPurposeRoutes().find((route) => route.purpose === purpose);
    const assignedProfileId = selection?.connectionId ?? assignedRoute?.profileId;
    const stored = assignedProfileId ? this.store.getProviderProfile(assignedProfileId) : undefined;
    const assigned = stored ? { ...stored, model: selection?.modelId ?? assignedRoute?.modelId ?? stored.enabledModels?.[0] ?? stored.model } : undefined;
    const fallback = this.resolveDefaultChatProfile();
    // Explicit selection or purpose route stays authoritative; unassigned auxiliary follows default chat.
    const profile = assignedProfileId
      ? assigned?.enabled && assigned.credentialConfigured ? assigned : undefined
      : fallback;
    if (!profile) {
      const injected = this.options.researchProvider;
      if (!assignedProfileId && injected?.supportsNativeWebSearch === true) {
        return {
          provider: injected.provider,
          model: injected.model,
          configurationSource: "injected_provider",
          thinkingSupported: false,
          nativeWebSearchAvailable: true,
          webSearch: { available: true, route: "provider_native", fallbackAvailable: Boolean(this.store.getExternalServiceCredential("tavily")) },
        };
      }
      return {
        thinkingSupported: false,
        nativeWebSearchAvailable: false,
        webSearch: { available: false, fallbackAvailable: Boolean(this.store.getExternalServiceCredential("tavily")), unavailableReason: "当前聊天模型不可用。" },
        unavailableReason: assignedProfileId
          ? "指定用途的模型路由不可用，请修复或清除该用途分配。"
          : this.modelGatewayError ?? "尚未配置可用的 AI 模型。",
      };
    }
    const definition = DEFAULT_PROVIDER_REGISTRY.get(profile.providerId);
    const thinkingCapability = this.thinkingCapabilityForProfile(profile);
    const thinkingSupported = thinkingCapability.values.some(thinkingIsEnabled);
    const unavailableReason = thinkingSupported ? undefined : "当前模型暂不支持深度思考开关。";
    const nativeAvailable = supportsNativeWebSearch({
      providerId: profile.providerId,
      apiMode: definition.apiMode,
      baseUrl: profile.baseUrl,
      model: profile.model,
    });
    const webSearch = resolveWebSearchRoute({
      selection: this.webSearchSelection(), provider: profile.providerId, model: profile.model,
      nativeAvailable, deepseekAvailable: officialDeepSeekSearch(profile),
      configuredServices: EXTERNAL_SEARCH_SERVICES.filter(id => Boolean(this.store.getExternalServiceCredential(id))),
    });
    return {
      provider: profile.providerId,
      model: profile.model,
      providerProfileId: profile.id,
      connectionName: profile.displayName,
      configurationSource: selection ? "node_selection" : assignedProfileId ? "purpose_route" : "default_connection",
      thinkingSupported,
      thinkingCapability,
      nativeWebSearchAvailable: nativeAvailable,
      webSearch,
      ...(unavailableReason ? { unavailableReason } : {}),
    };
  }
  async setAiConfiguration(consent: boolean, configured: boolean): Promise<void> {
    await this.store.saveSetting("ai_consent", String(consent));
    await this.store.saveSetting("ai_configured", String(configured));
  }

  getTavilyCredentialStatus(): ExternalServiceCredentialStatus {
    return this.getExternalServiceCredentialStatus("tavily");
  }

  async saveTavilyCredential(apiKey: string): Promise<ExternalServiceCredentialStatus> {
    return this.saveExternalServiceCredential("tavily", apiKey);
  }

  testTavilyConnection(): Promise<ExternalServiceConnectionTestResult> { return this.testExternalServiceConnection("tavily"); }

  private webSearchSelection(): WebSearchSelection {
    const value = this.store.getSetting("direct_chat_web_search_provider");
    return value === "provider_native" || value === "deepseek" || EXTERNAL_SEARCH_SERVICES.some(id => id === value) ? value as WebSearchSelection : "auto";
  }

  getWebSearchConfiguration(): WebSearchConfiguration {
    const intent = this.modelExecutionIntent("chat");
    const profile = intent?.providerProfileId ? this.store.getProviderProfile(intent.providerProfileId) : undefined;
    const chat = this.aiRouteConfiguration("chat");
    const available = chat.nativeWebSearchAvailable === true;
    const label = chat.provider === "openai-chatgpt-plan" ? "ChatGPT 原生搜索"
      : chat.provider === "deepseek" ? "DeepSeek 原生搜索" : chat.provider === "openai" ? "OpenAI 原生搜索" : "当前模型原生搜索";
    return { selection: this.webSearchSelection(), services: EXTERNAL_SEARCH_SERVICES.map(id => this.getExternalServiceCredentialStatus(id)), deepseekAvailable: officialDeepSeekSearch(profile),
      nativeSearch: { available, label, ...(!available ? { unavailableReason: "当前聊天模型没有可用原生搜索；请切换模型或选择其他搜索服务。" } : {}) } };
  }

  async saveWebSearchConfiguration(selection: unknown): Promise<WebSearchConfiguration> {
    if (selection !== "auto" && selection !== "provider_native" && selection !== "deepseek" && !EXTERNAL_SEARCH_SERVICES.some(id => id === selection)) throw new ValidationError("Unknown web search provider");
    await this.store.saveSetting("direct_chat_web_search_provider", selection as WebSearchSelection);
    return this.getWebSearchConfiguration();
  }

  getExternalServiceCredentialStatus(service: ExternalServiceId): ExternalServiceCredentialStatus {
    return { service, configured: Boolean(this.store.getExternalServiceCredential(service)) };
  }

  async saveExternalServiceCredential(service: ExternalServiceId, apiKey: string): Promise<ExternalServiceCredentialStatus> {
    const normalized = apiKey.trim();
    if (normalized) await this.store.saveExternalServiceCredential(service, normalized);
    else await this.store.deleteExternalServiceCredential(service);
    return this.getExternalServiceCredentialStatus(service);
  }

  async testExternalServiceConnection(service: ExternalServiceId, signal?: AbortSignal): Promise<ExternalServiceConnectionTestResult> {
    const apiKey = this.store.getExternalServiceCredential(service);
    if (!apiKey) return { ok: false, service, error: `${WEB_SEARCH_PROVIDER_LABELS[service]} Key 未配置` };
    const startedAt = Date.now();
    try {
      await searchWebContext(service, apiKey, [{ role: "user", content: "web search" }], { signal, fetchImpl: this.webSearchFetchResolver ? this.webSearchFetchResolver(undefined, { provider: service, taskId: `search-test:${randomUUID()}`, connectionVersion: this.store.getExternalServiceCredentialVersion(service) }) : this.options.webSearchFetch });
      return { ok: true, service, durationMs: Date.now() - startedAt };
    } catch (error) {
      return { ok: false, service, error: error instanceof WebSearchError ? error.message : `${WEB_SEARCH_PROVIDER_LABELS[service]} 连接测试失败，请检查 Key 或网络` };
    }
  }

  getResearchMapSettings(): ResearchMapSettings {
    return { defaultFocusFromNode: this.store.getSetting(RESEARCH_MAP_DEFAULT_FOCUS_SETTING_KEY) === "true" };
  }

  getPersonalizationSettings(): PersonalizationSettings {
    const saved = this.store.getSetting("personalization");
    let preferences: PersonalizationPreferences | undefined;
    if (saved) {
      try {
        preferences = parsePersonalizationPreferences(JSON.parse(saved));
      } catch {
        preferences = undefined;
      }
    }
    return {
      preferences: preferences ?? createDefaultPersonalization(),
      onboardingCompleted: this.store.getSetting("personalization_onboarding_completed") === "true",
    };
  }

  getWeakMarkerSettings(): Required<WeakMarkerPreferences> {
    const saved = this.store.getSetting("weak_markers");
    if (!saved) return { ...DEFAULT_WEAK_MARKERS };
    try {
      return parseWeakMarkerPreferences(JSON.parse(saved)) ?? { ...DEFAULT_WEAK_MARKERS };
    } catch {
      return { ...DEFAULT_WEAK_MARKERS };
    }
  }

  async updateWeakMarkerSettings(input: unknown): Promise<Required<WeakMarkerPreferences>> {
    const preferences = parseWeakMarkerPreferences(input);
    if (!preferences) throw new ValidationError("请检查概念与启发开关（布尔值）以及弹窗解释模式（compact 或 detailed）。");
    await this.store.saveSetting("weak_markers", JSON.stringify(preferences));
    return preferences;
  }

  getVisualizationSettings(): VisualizationPreferences {
    const saved = this.store.getSetting(VISUALIZATION_SETTING_KEY);
    if (!saved) return { ...DEFAULT_VISUALIZATION_PREFERENCES };
    try {
      return parseVisualizationPreferences(JSON.parse(saved)) ?? { ...DEFAULT_VISUALIZATION_PREFERENCES };
    } catch {
      return { ...DEFAULT_VISUALIZATION_PREFERENCES };
    }
  }

  async updateVisualizationSettings(input: unknown): Promise<VisualizationPreferences> {
    const preferences = parseVisualizationPreferences(input);
    if (!preferences) throw new ValidationError("回答内可视化设置必须是包含布尔值 enabled 的对象。");
    await this.store.saveSetting(VISUALIZATION_SETTING_KEY, JSON.stringify(preferences));
    return preferences;
  }

  async updatePersonalizationSettings(input: unknown): Promise<PersonalizationSettings> {
    const preferences = parsePersonalizationPreferences(input);
    if (!preferences) throw new ValidationError("请检查学历、领域、背景说明（不超过 200 字）、领域认知水平及表达偏好设置。");
    await this.store.saveSetting("personalization", JSON.stringify(preferences));
    return this.completePersonalizationOnboarding();
  }

  async completePersonalizationOnboarding(): Promise<PersonalizationSettings> {
    await this.store.saveSetting("personalization_onboarding_completed", "true");
    return this.getPersonalizationSettings();
  }

  getFeatureGuideState(): FeatureGuideState {
    const saved = this.store.getSetting(FEATURE_GUIDES_SETTING_KEY);
    if (!saved) return createDefaultFeatureGuideState();
    try {
      return parseFeatureGuideState(JSON.parse(saved)) ?? createDefaultFeatureGuideState();
    } catch {
      return createDefaultFeatureGuideState();
    }
  }

  async markFeatureGuideSeen(id: unknown): Promise<FeatureGuideState> {
    if (!isFeatureGuideId(id)) {
      throw new ValidationError("Invalid feature guide id");
    }
    return this.enqueueFeatureGuideWrite(async () => {
      const current = this.getFeatureGuideState();
      if (current.seen[id]) {
        return current;
      }
      const now = new Date().toISOString();
      const mergedSeen: Partial<Record<FeatureGuideId, string>> = {};
      for (const guideId of FEATURE_GUIDE_IDS) {
        if (guideId === id) {
          mergedSeen[guideId] = now;
        } else if (current.seen[guideId]) {
          mergedSeen[guideId] = current.seen[guideId];
        }
      }
      const next: FeatureGuideState = {
        seen: mergedSeen,
        dismissedAll: current.dismissedAll,
      };
      await this.store.saveSetting(FEATURE_GUIDES_SETTING_KEY, JSON.stringify(next));
      return next;
    });
  }

  async updateFeatureGuideState(input: unknown): Promise<FeatureGuideState> {
    const parsed = parseFeatureGuideUpdateInput(input);
    if (!parsed) {
      throw new ValidationError("Feature guide update must be { dismissedAll: boolean } or { reset: true }");
    }
    return this.enqueueFeatureGuideWrite(async () => {
      const next: FeatureGuideState = "reset" in parsed
        ? createDefaultFeatureGuideState()
        : {
            seen: { ...this.getFeatureGuideState().seen },
            dismissedAll: parsed.dismissedAll,
          };
      await this.store.saveSetting(FEATURE_GUIDES_SETTING_KEY, JSON.stringify(next));
      return next;
    });
  }

  private enqueueFeatureGuideWrite<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.featureGuideWriteChain;
    const run = previous ? previous.then(operation, operation) : operation();
    const tail = run.then(() => undefined, () => undefined);
    this.featureGuideWriteChain = tail;
    void tail.finally(() => {
      if (this.featureGuideWriteChain === tail) {
        this.featureGuideWriteChain = undefined;
      }
    });
    return run;
  }

  async updateResearchMapSettings(input: { defaultFocusFromNode?: unknown }): Promise<ResearchMapSettings> {
    if (typeof input?.defaultFocusFromNode !== "boolean") {
      throw new ValidationError("defaultFocusFromNode must be a boolean");
    }
    await this.store.saveSetting(RESEARCH_MAP_DEFAULT_FOCUS_SETTING_KEY, String(input.defaultFocusFromNode));
    return { defaultFocusFromNode: input.defaultFocusFromNode };
  }

  private providerRuntimeResolver(): ProviderRuntimeResolver {
    const generation = this.chatGptPlan.generation;
    const codexGeneration = this.codexSubscription.generation;
    const assertChatGptProfile = (profile: ProviderProfile) => {
      const current = this.store.getProviderProfile(profile.id);
      if (!current?.enabled || !current.credentialConfigured || current.configurationVersion !== profile.configurationVersion) {
        throw new Error("ChatGPT 模型配置已变更或断开，请重新选择模型后提交。");
      }
    };
    const assertCodexProfile = (profile: ProviderProfile) => {
      const current = this.store.getProviderProfile(profile.id);
      if (!current?.enabled || !current.credentialConfigured || current.configurationVersion !== profile.configurationVersion) {
        throw new Error("Codex 模型连接已变更。");
      }
    };
    return new ProviderRuntimeResolver(DEFAULT_PROVIDER_REGISTRY,
      async (profileId) => this.providerCredentialResolver ? this.providerCredentialResolver(profileId) : this.store.getProviderCredential(profileId), undefined,
      {
        accessToken: async (profile) => {
          assertChatGptProfile(profile);
          return this.chatGptPlan.accessToken(generation);
        },
        refreshAccessToken: async (profile, failedToken) => {
          assertChatGptProfile(profile);
          return this.chatGptPlan.forceRefreshIfAccessToken(generation, failedToken);
        },
        onAuthenticationError: () => { if (generation === this.chatGptPlan.generation) this.chatGptPlan.authenticationFailed(); },
        fetchImpl: this.chatGptPlan.fetchImpl,
      },
      this.providerTransform,
      this.websiteModelPolicy ? () => this.websiteModelPolicy!.fetch : undefined,
      {
        credentials: async (profile) => {
          assertCodexProfile(profile);
          return this.codexSubscription.credentials(codexGeneration);
        },
        refreshCredentials: async (profile, failedToken) => {
          assertCodexProfile(profile);
          return this.codexSubscription.forceRefreshIfAccessToken(codexGeneration, failedToken);
        },
        fetchImpl: this.codexSubscription.fetchImpl,
        onAuthenticationError: () => { if (codexGeneration === this.codexSubscription.generation) this.codexSubscription.authenticationFailed(); },
      });
  }

  async resolveProviderRuntime(profile: ProviderProfile) {
    return this.providerRuntimeResolver().resolve(profile);
  }

  private thinkingCapabilityForProfile(profile: ProviderProfile): ThinkingCapability {
    if (["openai-chatgpt-plan", "openai-codex-subscription"].includes(profile.providerId)) {
      try {
        const cached = JSON.parse(this.store.getSetting(`model_catalog:${profile.id}`) ?? "null");
        if (cached?.version === profile.configurationVersion && cached.thinkingVersion === MODEL_CATALOG_THINKING_VERSION && cached.result?.ok) {
          return cached.result.thinkingCapabilities?.[profile.model] ?? unknownThinkingCapability();
        }
      } catch { /* Unknown is explicit; do not guess from a model name. */ }
      return unknownThinkingCapability();
    }
    return resolveThinkingCapability({ providerId: profile.providerId, apiMode: DEFAULT_PROVIDER_REGISTRY.get(profile.providerId).apiMode,
      baseUrl: profile.baseUrl, model: profile.model });
  }

  async ensureThinkingCatalog(selection?: ModelSelection): Promise<void> {
    if (["openai-chatgpt-plan", "openai-codex-subscription"].includes(this.modelExecutionIntent("chat", selection)?.provider ?? "")) await this.getModelCatalog();
  }

  private catalog?: ModelCatalog;
  getModelCatalog(refresh = false) {
    this.catalog ??= new ModelCatalog(this.store, profile => this.discoverProviderModels({ providerId: profile.providerId, baseUrl: profile.baseUrl, profileId: profile.id }));
    return this.catalog.read(refresh);
  }

  async validateSelection(selection: ModelSelection): Promise<ProviderProfile> {
    validateModelSelection(selection);
    const profile = this.store.getProviderProfile(selection.connectionId);
    if (!profile?.enabled || !profile.credentialConfigured) throw new ValidationError("所选模型连接不可用，请检查连接设置。");
    this.websiteModelPolicy?.assertAllowed({ ...profile, model: selection.modelId });
    if (["openai-chatgpt-plan", "openai-codex-subscription"].includes(profile.providerId)) {
      const catalog = await this.getModelCatalog();
      if (!catalog.connections.find(item => item.connectionId === profile.id)?.models.some(item => item.modelId === selection.modelId)) {
        throw new ValidationError("该订阅连接未提供所选模型，请刷新模型目录。");
      }
    }
    return { ...profile, model: selection.modelId };
  }

  async addManualModel(connectionId: string, modelId: string) {
    this.websiteModelPolicy?.assertEditable(connectionId);
    validateModelSelection({ connectionId, modelId });
    const profile = this.store.getProviderProfile(connectionId);
    if (!profile) throw new NotFoundError("Provider profile not found");
    if (["openai-chatgpt-plan", "openai-codex-subscription"].includes(profile.providerId)) throw new ValidationError("订阅模型以账号返回的目录为准。");
    const trimmed = modelId.trim();
    const manualModels = [...new Set([...(profile.manualModels ?? []), trimmed])];
    const enabledModels = [...new Set([...(profile.enabledModels ?? [profile.model].filter(Boolean)), trimmed])];
    await this.store.saveProviderProfile({
      ...profile,
      model: profile.model || trimmed,
      manualModels,
      enabledModels,
      updatedAt: new Date().toISOString(),
    });
    this.purposeGatewaysStale = true;
    return this.getModelCatalog();
  }

  getProviderCatalog(): ProviderDefinition[] { return DEFAULT_PROVIDER_REGISTRY.list(); }
  listProviderProfiles(): ProviderProfile[] { return this.store.listProviderProfiles(); }

  /**
   * 读取指定配置已保存的 API Key。只服务本地设置页回填暗文显示，
   * 由专用凭证端点向已认证客户端返回，不进入日志或其他响应。
   */
  getProviderCredentialView(id: string): ProviderCredentialView {
    const profile = this.store.getProviderProfile(id);
    if (!profile) throw new NotFoundError("Provider profile not found");
    if (["openai-chatgpt-plan", "openai-codex-subscription"].includes(profile.providerId)) throw new ValidationError("ChatGPT 订阅凭据不能读取，请使用本地连接状态。");
    const apiKey = this.store.getProviderCredential(id);
    if (!apiKey) throw new NotFoundError("Provider credential is not configured");
    return { apiKey };
  }

  /** 启用或停用整个供应商连接。 */
  async setProviderProfileEnabled(id: string, enabled: boolean): Promise<ProviderProfile> {
    this.websiteModelPolicy?.assertEditable(id);
    const profile = this.store.getProviderProfile(id);
    if (!profile) throw new NotFoundError("Provider profile not found");
    const next: ProviderProfile = { ...profile, enabled, updatedAt: new Date().toISOString() };
    await this.store.saveProviderProfile(next);
    this.purposeGatewaysStale = true;
    await this.rebuildDefaultGateway();
    return next;
  }

  /** 更新该供应商下启用的模型列表；启用后的模型自动出现在聊天模型选择器中。 */
  async setProviderProfileEnabledModels(id: string, enabledModels: string[]): Promise<ProviderProfile> {
    this.websiteModelPolicy?.assertEditable(id);
    const profile = this.store.getProviderProfile(id);
    if (!profile) throw new NotFoundError("Provider profile not found");
    const normalized = [...new Set(enabledModels.map((item) => item.trim()).filter(Boolean))];
    const nextModel = normalized[0] ?? profile.model;
    const next: ProviderProfile = {
      ...profile,
      model: nextModel,
      enabledModels: normalized,
      updatedAt: new Date().toISOString(),
    };
    await this.store.saveProviderProfile(next);
    this.purposeGatewaysStale = true;
    await this.rebuildDefaultGateway();
    return next;
  }

  /**
   * 网站模式下存在平台免费连接时，用户配置个人 API Key / 订阅后若默认对话路由尚未指定或仍指向平台，
   * 立即切换默认 chat 路由至该个人连接（不写死 modelId，自动跟随其已启用默认模型）。
   */
  private async promotePersonalChatRouteFromPlatform(profile: ProviderProfile): Promise<void> {
    if (profile.managedBy === "platform" || !profile.enabled || !profile.credentialConfigured) return;
    if (!this.store.listProviderProfiles().some((item) => item.managedBy === "platform")) return;
    const chatRoute = this.store.listModelPurposeRoutes().find((route) => route.purpose === "chat");
    const routedProfile = chatRoute ? this.store.getProviderProfile(chatRoute.profileId) : undefined;
    if (!chatRoute || !routedProfile || routedProfile.managedBy === "platform") {
      await this.store.setModelPurposeRoute("chat", profile.id);
    }
  }

  /**
   * 保存 ProviderProfile 并处理真实 API Key：
   * - apiKey 为非空字符串 → 写入独立凭证表，credentialConfigured = true
   * - apiKey 为空字符串   → 删除凭证，credentialConfigured = false
   * - apiKey 未提供       → 保留原凭证状态
   * 响应中永不包含明文 key。
   */
  async saveProviderProfileWithCredential(input: ProviderProfileInput): Promise<ProviderProfile> {
    if (input.id) this.websiteModelPolicy?.assertEditable(input.id);
    if (["openai-chatgpt-plan", "openai-codex-subscription"].includes(input.providerId)) {
      if (input.apiKey !== undefined) throw new ValidationError("ChatGPT 订阅使用浏览器授权，不接受 API Key 或 token。");
      const existingConnection = this.store.listProviderProfiles().find(profile => profile.providerId === input.providerId);
      const previouslyConfigured = Boolean(existingConnection?.credentialConfigured);
      input = { ...input, id: input.id ?? existingConnection?.id };
      const models = await (input.providerId === "openai-codex-subscription" ? this.codexSubscription : this.chatGptPlan).models();
      const targetModel = input.model?.trim() || input.enabledModels?.[0] || models[0]?.slug || "";
      if (!targetModel || !models.some((item) => item.slug === targetModel)) throw new ValidationError("请选择该 ChatGPT 账号实际可用的模型。");
      const enabledModels = input.enabledModels
        ? input.enabledModels.filter((slug) => models.some((item) => item.slug === slug))
        : existingConnection?.enabledModels ?? models.map((item) => item.slug);
      const profile = await this.saveProviderProfile({ ...input, model: targetModel, enabledModels }, true);
      if (!previouslyConfigured) await this.promotePersonalChatRouteFromPlatform(profile);
      this.purposeGatewaysStale = true;
      await this.rebuildDefaultGateway();
      return profile;
    }
    const hasApiKey = typeof input.apiKey === "string";
    const previousProfile = input.id ? this.store.getProviderProfile(input.id) : undefined;
    const previousConfigured = Boolean(previousProfile?.credentialConfigured);
    const previousKey = input.id ? this.store.getProviderCredential(input.id) : undefined;
    let credentialConfigured: boolean;
    if (hasApiKey) {
      credentialConfigured = input.apiKey!.trim().length > 0;
    } else {
      credentialConfigured = previousConfigured;
    }
    const apiKeySupplied = hasApiKey && input.apiKey!.trim().length > 0;
    const credentialChanged = hasApiKey && previousKey !== input.apiKey!.trim();
    const profile = await this.saveProviderProfile(input, credentialConfigured, credentialChanged, apiKeySupplied);
    if (hasApiKey) {
      if (credentialConfigured) {
        await this.store.saveProviderCredential(profile.id, input.apiKey!.trim());
      } else {
        await this.store.deleteProviderCredential(profile.id);
      }
    }
    if (profile.credentialConfigured) {
      await this.store.saveSetting("ai_configured", "true");
      await this.store.saveSetting("ai_consent", "true");
      if (!previousConfigured || credentialChanged) {
        await this.promotePersonalChatRouteFromPlatform(profile);
      }
    }
    // 配置内容或凭证变化可能使按用途的网关快照失效
    this.purposeGatewaysStale = true;
    await this.rebuildDefaultGateway();
    return profile;
  }

  async saveProviderProfile(input: ProviderProfileInput, credentialConfigured: boolean, credentialChanged = false, apiKeySupplied = credentialChanged): Promise<ProviderProfile> {
    if (input.id) this.websiteModelPolicy?.assertEditable(input.id);
    const definition = DEFAULT_PROVIDER_REGISTRY.get(input.providerId);
    const existing = input.id ? this.store.getProviderProfile(input.id) : undefined;
    if (input.id && !existing) throw new NotFoundError("Provider profile not found");
    if (existing && existing.providerId !== input.providerId) throw new ValidationError("Provider type cannot be changed");
    const displayName = (input.displayName?.trim() || definition.label);
    const rawEnabledModels = input.enabledModels !== undefined
      ? [...new Set(input.enabledModels.map((item) => item.trim()).filter(Boolean))]
      : undefined;
    const model = (input.model?.trim() || rawEnabledModels?.[0] || existing?.model || definition.defaultModel || "custom-model").trim();
    if (input.manualModels !== undefined && (!Array.isArray(input.manualModels) || input.manualModels.some(item => typeof item !== "string" || !item.trim()))) throw new ValidationError("Manual models must contain model names");
    if (!displayName || displayName.length > 80) throw new ValidationError("Provider display name must be 1-80 characters");
    if (!model || model.length > 200) throw new ValidationError("Provider model must be 1-200 characters");
    let baseUrl = definition.defaultBaseUrl;
    if (definition.id.startsWith("custom")) {
      const requested = input.baseUrl?.trim();
      if (!requested) throw new ValidationError("Custom provider base URL is required");
      baseUrl = await (this.options.providerBaseUrlValidator ?? validateExternalProviderBaseUrl)(requested);
      if (existing && existing.credentialConfigured && existing.baseUrl !== baseUrl && !apiKeySupplied && credentialConfigured) {
        throw new ValidationError("修改自定义接口地址时请重新填写 API Key。");
      }
    }
    const changed = !existing || existing.baseUrl !== baseUrl || existing.providerId !== input.providerId || credentialChanged;
    const now = new Date().toISOString();
    const defaultEnabled = existing?.enabledModels
      ?? (definition.models.length > 0 ? [...new Set([model, ...definition.models])] : [model]);
    const enabledModels = rawEnabledModels ?? defaultEnabled;
    const profile: ProviderProfile = {
      id: existing?.id ?? randomUUID(),
      providerId: definition.id,
      displayName,
      baseUrl,
      model,
      enabledModels,
      manualModels: [...new Set([...(existing?.manualModels ?? []), ...(input.manualModels ?? []), ...(definition.id.startsWith("custom") ? [model] : [])])].filter(Boolean),
      credentialConfigured,
      enabled: input.enabled ?? existing?.enabled ?? true,
      configurationVersion: existing ? existing.configurationVersion + (changed ? 1 : 0) : 1,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    await this.store.saveProviderProfile(profile);
    this.onProviderProfilesChanged?.();
    return profile;
  }

  async deleteProviderProfile(id: string): Promise<boolean> {
    this.websiteModelPolicy?.assertEditable(id);
    const deleted = await this.store.deleteProviderProfile(id);
    if (deleted) {
      this.purposeGatewaysStale = true;
      await this.rebuildDefaultGateway();
      this.onProviderProfilesChanged?.();
    }
    return deleted;
  }

  /**
   * 使用当前默认对话连接（chat 路由或首个已启用连接）与持久化凭证重建默认 ModelGateway。
   * 服务启动、连接增删改后调用，确保内存中的网关与持久化配置一致。
   */
  async rebuildDefaultGateway(): Promise<{ code: "disabled_profile" | "missing_credential" | "resolve_failed" | "demo_mode" } | undefined> {
    this.knowledgeCloud.clearSkipped();
    if (this.options.mvpDemoMode) {
      this.setModelGateway(undefined);
      this.modelGatewayError = undefined;
      return { code: "demo_mode" };
    }
    const profile = this.resolveDefaultChatProfile();
    if (!profile) {
      const anyProfile = this.store.listProviderProfiles()[0];
      this.setModelGateway(undefined);
      if (anyProfile && !anyProfile.enabled) {
        this.modelGatewayError = "模型供应商连接已停用，请在设置中启用。";
        return { code: "disabled_profile" };
      }
      if (anyProfile && !anyProfile.credentialConfigured) {
        this.modelGatewayError = ["openai-chatgpt-plan", "openai-codex-subscription"].includes(anyProfile.providerId)
          ? "ChatGPT 本地连接已断开，请在供应商与密钥中重新连接。"
          : "模型供应商缺少 API Key，请在供应商与密钥中补充凭据。";
        return { code: "missing_credential" };
      }
      this.modelGatewayError = "未配置可用的 AI 模型。请在设置「供应商与密钥」中添加供应商。";
      return { code: "disabled_profile" };
    }
    const resolver = this.providerRuntimeResolver();
    try {
      const runtime = await resolver.resolve(profile);
      this.setModelGateway(runtime.gateway, runtime.route);
      return undefined;
    } catch (error) {
      this.setModelGateway(undefined);
      this.modelGatewayError = error instanceof Error ? error.message : "模型配置解析失败";
      return { code: "resolve_failed" };
    }
  }

  /**
   * 服务启动恢复：从持久化状态重建模型网关。
   * 恢复失败不阻断服务启动。
   */
  async restoreModelGateway(): Promise<void> {
    await this.codexSubscription.initialize();
    const codex = await this.codexSubscription.view();
    for (const profile of this.store.listProviderProfiles().filter(item => item.providerId === "openai-codex-subscription")) {
      if (profile.credentialConfigured !== codex.configured) await this.store.saveProviderProfile({ ...profile, credentialConfigured: codex.configured,
        configurationVersion: profile.configurationVersion + 1, updatedAt: new Date().toISOString() });
    }
    const connection = await this.chatGptPlan.view();
    for (const profile of this.store.listProviderProfiles().filter((item) => item.providerId === "openai-chatgpt-plan")) {
      if (profile.credentialConfigured !== connection.configured) await this.store.saveProviderProfile({ ...profile,
        credentialConfigured: connection.configured, configurationVersion: profile.configurationVersion + 1, updatedAt: new Date().toISOString() });
    }
    await this.rebuildDefaultGateway();
    await this.refreshPurposeGateways();
    this.onProviderProfilesChanged?.();
  }

  /** 读取按用途的模型分配（chat / auxiliary / translation）。 */
  getModelRouting(): ModelRoutingView {
    return { routes: this.store.listModelPurposeRoutes().filter(route => MODEL_PURPOSES.includes(route.purpose)),
      translationThinking: (this.store.getSetting("translation_thinking") ?? "off") as ThinkingValue };
  }

  async ensureTranslationRouting(): Promise<void> {
    if (this.store.getSetting("translation_route_initialized") || this.store.listModelPurposeRoutes().some(route => route.purpose === "translation")) return;
    const profile = this.resolveDefaultChatProfile();
    if (!profile?.enabled || !profile.credentialConfigured) return;
    const catalog = await this.getModelCatalog();
    if (this.store.getSetting("translation_route_initialized") || this.store.listModelPurposeRoutes().some(route => route.purpose === "translation")) return;
    const connection = catalog.connections.find(item => item.connectionId === profile.id);
    const lightweightPattern = /(?:^|[-./_])(?:flash|mini|lite|haiku|turbo|nano)(?:$|[-./_])/i;
    const eligible = (connection?.models ?? []).filter((model) => {
      if (!model.enabled || !lightweightPattern.test(model.modelId)) return false;
      const capability = this.thinkingCapabilityForProfile({ ...profile, model: model.modelId });
      return capability.canDisable === true && capability.values.includes("off");
    });
    const ordered = [
      ...eligible.filter(model => model.modelId === "deepseek-flash"),
      ...eligible.filter(model => model.modelId !== "deepseek-flash"),
    ];
    for (const candidate of ordered) {
      try {
        await this.validateSelection({ connectionId: profile.id, modelId: candidate.modelId });
        this.store.saveTranslationRouting(profile.id, candidate.modelId, "off", true);
        this.purposeGatewaysStale = true;
        return;
      } catch {
        // Ignore ineligible/disallowed candidate and inspect remaining models in the same connection.
      }
    }
    this.store.saveTranslationRouting(null, undefined, "off", true);
  }

  private async resolveTranslationRoute(selection?: ModelSelection) {
    if (!selection) {
      await this.ensureTranslationRouting();
      if (!this.store.listModelPurposeRoutes().some(route => route.purpose === "translation")) throw new ValidationError("请先在模型设置中选择文档翻译模型。聊天模型不会自动用于翻译。");
    }
    const model = this.modelExecutionIntent("translation", selection);
    if (!model?.connectionId) throw new ValidationError("文档翻译模型连接不可用，请检查模型设置。");
    const profile = await this.validateSelection({ connectionId: model.connectionId, modelId: model.model });
    const capability = this.thinkingCapabilityForProfile({ ...profile, model: model.model });
    const savedValue = (this.store.getSetting("translation_thinking") ?? "off") as ThinkingValue;
    const value = capability.values.includes(savedValue)
      ? savedValue
      : selection
        ? (capability.canDisable && capability.values.includes("off") ? "off" : capability.defaultValue)
        : savedValue;
    if (!capability.values.includes(value)) throw new ValidationError("当前翻译模型不支持已保存的思考选项，请在模型设置中选择支持的选项。");
    return { model, thinking: { value, capability } };
  }

  /** 设置或清除某个用途（chat / auxiliary / translation）的模型分配。 */
  async setModelRouting(purpose: ModelPurpose, profileId: string | null, modelId?: string, thinking?: ThinkingValue): Promise<ModelRoutingView> {
    if (!MODEL_PURPOSES.includes(purpose)) throw new ValidationError(`Unknown model purpose: ${purpose}`);
    if (profileId) {
      const profile = this.store.getProviderProfile(profileId);
      if (!profile) throw new NotFoundError("Provider profile not found");
      if (!profile.credentialConfigured) throw new ValidationError("Provider credential is not configured");
      const chosenModel = modelId ?? profile.enabledModels?.[0] ?? profile.model;
      await this.validateSelection({ connectionId: profileId, modelId: chosenModel });
      if (purpose === "translation") {
        const capability = this.thinkingCapabilityForProfile({ ...profile, model: chosenModel });
        if (thinking !== undefined) validateThinkingValue(thinking);
        const value = thinking ?? (capability.canDisable ? "off" : capability.defaultValue);
        if (!capability.values.includes(value)) throw new ValidationError("此翻译模型不支持所选思考选项。");
        this.store.saveTranslationRouting(profileId, chosenModel, value);
        this.purposeGatewaysStale = true;
        return this.getModelRouting();
      }
      await this.store.setModelPurposeRoute(purpose, profileId, chosenModel);
    } else {
      if (purpose === "translation") this.store.saveTranslationRouting(null, undefined, "off");
      else await this.store.clearModelPurposeRoute(purpose);
    }
    if (purpose === "translation") await this.store.saveSetting("translation_route_initialized", "true");
    this.purposeGatewaysStale = true;
    if (purpose === "auxiliary") this.knowledgeCloud.clearSkipped();
    if (purpose === "chat") await this.rebuildDefaultGateway();
    return this.getModelRouting();
  }

  /** Rebuild explicit purpose gateways. Broken assignments stay broken and never fall back. */
  private async refreshPurposeGateways(): Promise<void> {
    const next = new Map<ModelPurpose, ModelGateway>();
    if (!this.options.mvpDemoMode) {
      const resolver = this.providerRuntimeResolver();
      for (const route of this.getModelRouting().routes) {
        const stored = this.store.getProviderProfile(route.profileId);
        const profile = stored ? { ...stored, model: route.modelId ?? stored.enabledModels?.[0] ?? stored.model } : undefined;
        if (!profile?.enabled || !profile.credentialConfigured) continue;
        try {
          const runtime = await resolver.resolve(profile);
          this.attachModelGateway(runtime.gateway);
          next.set(route.purpose, runtime.gateway);
        } catch { /* Other purpose routes remain independently available. */ }
      }
    }
    this.purposeGateways = next;
    this.purposeGatewaysStale = false;
  }

  /**
   * 按用途解析当前应使用的网关：
   * - chat / auxiliary 未显式指定时跟随默认对话模型；
   * - translation 必须显式指定（不静默回退到聊天模型）。
   */
  async gatewayForPurpose(purpose: ModelPurpose): Promise<ModelGateway | undefined> {
    if (this.purposeGatewaysStale) await this.refreshPurposeGateways();
    const assigned = this.store.listModelPurposeRoutes().some((route) => route.purpose === purpose);
    return this.purposeGateways.get(purpose) ?? (assigned || purpose === "translation" ? undefined : this.modelGateway);
  }

  private modelExecutionIntent<P extends ModelPurpose>(purpose: P, selection?: ModelSelection): (Omit<ResearchExecutionIntent["model"], "purpose"> & { purpose: P }) | undefined {
    const assignedRoute = this.store.listModelPurposeRoutes().find((route) => route.purpose === purpose);
    const stored = selection ? this.store.getProviderProfile(selection.connectionId) : assignedRoute
      ? this.store.getProviderProfile(assignedRoute.profileId)
      : this.resolveDefaultChatProfile();
    const profile = stored ? { ...stored, model: selection?.modelId ?? assignedRoute?.modelId ?? stored.enabledModels?.[0] ?? stored.model } : undefined;
    if (!profile?.enabled || !profile.credentialConfigured) return undefined;
    let definition: ProviderDefinition;
    try { definition = DEFAULT_PROVIDER_REGISTRY.get(profile.providerId); } catch { return undefined; }
    return {
      purpose,
      configurationSource: selection ? "node_selection" : assignedRoute ? "purpose_route" : "default_connection",
      configurationVersion: profile.configurationVersion,
      providerProfileId: profile.id,
      connectionId: profile.id,
      connectionName: profile.displayName,
      modelId: profile.model,
      provider: profile.providerId,
      model: profile.model,
      apiMode: definition.apiMode,
      baseUrlFingerprint: fingerprintBaseUrl(profile.baseUrl),
    };
  }

  /** 冻结模型路由是否仍与已保存连接一致（与 gatewayForExecutionIntent 的版本校验同口径，但不解析网关）。 */
  private isFrozenModelIntentCurrent(intent: ResearchExecutionIntent["model"]): boolean {
    if (intent.configurationSource === "injected_provider" || !intent.providerProfileId) return true;
    const stored = this.store.getProviderProfile(intent.providerProfileId);
    return Boolean(
      stored?.enabled
      && stored.credentialConfigured
      && stored.providerId === intent.provider
      && stored.configurationVersion === intent.configurationVersion
      && (!intent.baseUrlFingerprint || fingerprintBaseUrl(stored.baseUrl) === intent.baseUrlFingerprint),
    );
  }

  /** Resolve only the frozen route. A changed/deleted route is an explicit task failure. */
  private async gatewayForExecutionIntent(
    intent: Omit<ResearchExecutionIntent["model"], "purpose"> | undefined,
    legacyPurpose: ModelPurpose,
  ): Promise<ModelGateway | undefined> {
    if (!intent) return this.gatewayForPurpose(legacyPurpose);
    if (intent.configurationSource === "injected_provider") return this.modelGateway;
    if (!intent.providerProfileId || !intent.baseUrlFingerprint) return undefined;
    const route: ActiveModelRoute = {
      providerProfileId: intent.providerProfileId,
      providerId: intent.provider,
      apiMode: intent.apiMode,
      baseUrlFingerprint: intent.baseUrlFingerprint,
      model: intent.model,
      configurationVersion: intent.configurationVersion,
    };
    if (this.modelGatewayResolver) return this.modelGatewayResolver(route);
    const stored = this.store.getProviderProfile(intent.providerProfileId);
    const profile = stored ? { ...stored, model: intent.model } : undefined;
    if (!profile || profile.providerId !== intent.provider
      || profile.configurationVersion !== intent.configurationVersion
      || fingerprintBaseUrl(profile.baseUrl) !== intent.baseUrlFingerprint) return undefined;
    try {
      const resolver = this.providerRuntimeResolver();
      return (await resolver.resolve(profile)).gateway;
    } catch {
      return undefined;
    }
  }

  private async generationGatewayForExecutionIntent(
    intent: ResearchExecutionIntent | undefined,
    purpose: "chat" | "auxiliary",
  ): Promise<ModelGateway> {
    const gateway = await this.gatewayForExecutionIntent(intent?.model, purpose);
    if (!gateway) throw executionControlError("model_route_unavailable", "The frozen model route is unavailable");
    if (intent?.thinking.applied && !intent.thinking.control && gateway.thinkingSupported !== true) {
      throw executionControlError("thinking_unavailable", "The frozen model route no longer supports thinking");
    }
    this.attachModelGateway(gateway);
    return gateway;
  }

  async testProviderProfile(id: string): Promise<ProviderTestResult> {
    const profile = this.store.getProviderProfile(id);
    if (!profile) throw new NotFoundError("Provider profile not found");
    if (!profile.credentialConfigured) return { ok: false, error: "模型凭证未配置" };
    const resolver = this.providerRuntimeResolver();
    try {
      const runtime = await resolver.resolve(profile);
      const startedAt = performance.now();
      const result = await runtime.gateway.testConnectionFromContext(assembleConnectionTestContext());
      return result.ok ? { ...result, durationMs: Math.round(performance.now() - startedAt) } : result;
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "模型连接测试失败" };
    }
  }

  async testProviderProfileInput(input: ProviderProfileTestInput): Promise<ProviderTestResult> {
    return testProviderProfileStateless(input, {
      baseUrlValidator: this.options.providerBaseUrlValidator,
      providerTransform: this.providerTransform,
      fetch: this.websiteModelPolicy?.fetch,
    });
  }

  /**
   * 从供应商端点发现可调用模型列表。
   * apiKey 省略且提供 profileId 时使用该配置已保存的凭证；响应只含模型名、轻量能力标签与错误文案。
   */
  async discoverProviderModels(input: ProviderModelDiscoveryInput): Promise<ProviderModelDiscoveryResult> {
    let existingProfile: ProviderProfile | undefined;
    if (input.profileId) {
      const profile = this.store.getProviderProfile(input.profileId);
      if (!profile) throw new NotFoundError("Provider profile not found");
      if (profile.providerId !== input.providerId) throw new ValidationError("Provider connection does not match");
      const managed = this.websiteModelPolicy?.discovery(profile);
      if (managed) return managed;
      existingProfile = profile;
    }
    if (["openai-chatgpt-plan", "openai-codex-subscription"].includes(input.providerId)) {
      if (input.apiKey !== undefined) return { ok: false, error: "ChatGPT 订阅不接受 API Key 或 token。" };
      const models = await (input.providerId === "openai-codex-subscription" ? this.codexSubscription : this.chatGptPlan).models();
      return { ok: true, models: models.map((item) => item.slug), thinkingCapabilities: Object.fromEntries(models.filter(item => item.thinkingCapability).map(item => [item.slug, item.thinkingCapability!])), listSource: "provider" };
    }
    const definition = DEFAULT_PROVIDER_REGISTRY.get(input.providerId);
    let baseUrl = definition.defaultBaseUrl;
    if (definition.id.startsWith("custom")) {
      const requested = input.baseUrl?.trim();
      if (!requested) throw new ValidationError("Custom provider base URL is required");
      baseUrl = await (this.options.providerBaseUrlValidator ?? validateExternalProviderBaseUrl)(requested);
    }
    let apiKey = input.apiKey?.trim();
    if (!apiKey && input.profileId) {
      if (definition.id.startsWith("custom") && existingProfile && existingProfile.baseUrl !== baseUrl) {
        throw new ValidationError("修改自定义接口地址时请重新填写 API Key。");
      }
      apiKey = (this.providerCredentialResolver ? this.providerCredentialResolver(input.profileId) : this.store.getProviderCredential(input.profileId))?.trim() || undefined;
    }
    if (!apiKey) return { ok: false, error: "请先填写 API Key 后再获取模型列表" };
    return discoverProviderModelsViaGateway(definition, baseUrl, apiKey, { fetchImpl: this.websiteModelPolicy?.fetch ?? this.options.modelDiscoveryFetch });
  }


  async testAiConnection(): Promise<{ ok: true; model: string } | { ok: false; error: string }> {
    if (!this.modelGateway) return { ok: false, error: "Model gateway is not configured" };
    return this.modelGateway.testConnectionFromContext(assembleConnectionTestContext());
  }


  // ── Trash Cleanup (Issue 11) ──────────────────────────────────
  async cleanupTrash(retentionDays = 30): Promise<number> {
    const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000).toISOString();
    // 会话回收站（会话管理系统）：超期软删除会话彻底清理（级联整棵节点树）。
    const trashedSessions = this.store.listTrashedResearchSessions().filter((s) => s.trashedAt && s.trashedAt < cutoff);
    let count = 0;
    for (const session of trashedSessions) {
      await this.research.deleteSession(session.id);
      count++;
    }
    console.log(`[Cleanup] Permanently deleted ${count} items older than ${retentionDays} days`);
    return count;
  }

}

export async function testProviderProfileStateless(
  input: ProviderProfileTestInput,
  options: {
    baseUrlValidator?: (baseUrl: string) => Promise<string>;
    providerTransform?: (provider: import("@clew/model-gateway").ModelProvider, profile: ProviderProfile) => import("@clew/model-gateway").ModelProvider;
    fetch?: typeof fetch;
  } = {},
): Promise<ProviderTestResult> {
  if (["openai-chatgpt-plan", "openai-codex-subscription"].includes(input.providerId)) {
    return { ok: false, error: "请连接 ChatGPT 订阅并保存模型后测试。" };
  }
  const definition = DEFAULT_PROVIDER_REGISTRY.get(input.providerId);
  let baseUrl = definition.defaultBaseUrl;
  if (definition.id.startsWith("custom")) {
    const requested = input.baseUrl?.trim();
    if (!requested) throw new ValidationError("Custom provider base URL is required");
    try {
      baseUrl = await (options.baseUrlValidator ?? validateExternalProviderBaseUrl)(requested);
    } catch (error) {
      if (error instanceof ValidationError) throw error;
      throw new ValidationError(error instanceof Error ? error.message : "自定义供应商地址无效。");
    }
  }
  const profile: ProviderProfile = {
    id: `unsaved-test:${randomUUID()}`,
    providerId: definition.id,
    displayName: definition.label,
    baseUrl,
    model: input.model.trim() || definition.defaultModel,
    credentialConfigured: true,
    enabled: true,
    configurationVersion: 1,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  const resolver = new ProviderRuntimeResolver(
    DEFAULT_PROVIDER_REGISTRY,
    async () => input.apiKey,
    undefined,
    undefined,
    options.providerTransform,
    options.fetch ? () => options.fetch! : undefined,
  );
  try {
    const runtime = await resolver.resolve(profile);
    const startedAt = performance.now();
    const result = await runtime.gateway.testConnectionFromContext(assembleConnectionTestContext());
    return result.ok ? { ...result, durationMs: Math.round(performance.now() - startedAt) } : result;
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "模型连接测试失败" };
  }
}
