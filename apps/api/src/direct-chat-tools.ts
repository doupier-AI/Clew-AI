import type {
  KnownMessageToolName,
  MessageToolName,
  MessageToolResultReference,
  NativeWebSearchCall,
  NativeWebSearchCitation,
  NativeWebSearchSource,
  ProcessStepArtifact,
  ProcessStepCategory,
  ProcessStepDisplay,
  ResearchTaskRecord,
  WebSearchExecutionRoute,
  WebSearchProviderId,
  WebSearchUsage,
} from "@clew/capture-contracts";
import { sanitizeGroundingUrl } from "@clew/capture-contracts";
import { extractAbortReason, ModelProviderAbortedError, ModelProviderHttpError, resolveModelBudgetLimits, type ToolDefinition } from "@clew/model-gateway";
import { isLocalPolicyError, subscriptionAnswerFailure, subscriptionModelAccessFailed } from "./answer-errors.js";
import type { DirectChatProvider } from "./direct-chat.js";
import type { DirectChatTimeContext } from "./direct-chat-time-context.js";
import type { LearningMemoryService } from "./learning-memory.js";
import type { PreviewToolContext } from "./node-context-chat.js";

/**
 * 100% 跨轮字节静态的原生工具声明表（按固定顺序排列，确保 KV Cache 前缀永不击穿）。
 */
export const FIXED_DIRECT_CHAT_TOOLS: readonly ToolDefinition[] = Object.freeze([
  {
    type: "function",
    function: {
      name: "read_parent_rounds",
      description: "按序号回查焦点/解释节点的未读父链对话原文。仅在局部原文不足以辨认父链具体指代、前提或旧条件，且节点起点背景中存在父链轮次目录时按需调用。",
      parameters: {
        type: "object",
        properties: {
          rounds: {
            type: "array",
            items: { type: "integer", minimum: 1 },
            description: "需要回查的父链轮次序号数组（对应节点起点背景中的 [n] 编号）。",
          },
          reason: {
            type: "string",
            description: "简短说明缺失的具体信息或指代。",
          },
        },
        required: ["rounds"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "read_document_sections",
      description: "按章节编号或标题关键词查阅当前关联导入文档的其他章节原文（译文视图会自动附带原文语种对照）。仅在需要文档其他部分内容时按需调用。",
      parameters: {
        type: "object",
        properties: {
          sections: {
            type: "array",
            items: { type: "string" },
            description: "章节编号（如 '2'）或章节标题关键词数组。",
          },
          reason: {
            type: "string",
            description: "简短说明需要核查的内容。",
          },
        },
        required: ["sections"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "search_my_knowledge",
      description: "检索用户个人脑云中已掌握的知识单元（标题与摘要）。仅当节点起点背景中列有脑云主题目录且与当前问题明显相关、需要衔接用户已有基础时按需调用。",
      parameters: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "用于检索脑云知识单元的简洁关键词。",
          },
          cluster: {
            type: "string",
            description: "可选：限定检索的一级语义簇标题。",
          },
        },
        required: ["query"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "web_search",
      description: "联网检索实时资讯、最新动态、快速演进的技术栈与生态实践（如 AI 模型、开发框架、开源工具、API 变更与行业方案）、具体数据出处、人物/事件/标准细节或存在不确定性的外部事实。需要多维核实时可在同一步并行发起多个精炼查询。高度稳定的基础概念和纯本地材料问题无需调用。采用返回事实时需在陈述末尾附加【n】来源绑定标记。",
      parameters: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "精炼、可直接用于搜索引擎的查询语句（不携带用户私有长文档正文）。",
          },
        },
        required: ["query"],
        additionalProperties: false,
      },
    },
  },
]);

export interface ProcessToolDescriptor {
  readonly toolName: MessageToolName;
  readonly category: ProcessStepCategory;
  readonly icon: string;
  readonly activeLabel: string;
  readonly completedLabel: string;
  readonly unit: string;
  readonly summarizeArgs: (args: Record<string, unknown>) => string | undefined;
}

/**
 * 后端工具/过程描述符单一事实源：集中维护标签、类别、语义图标键、计量单位与参数摘要器，
 * 落库与 SSE 直接附带自描述 display，避免前端重复硬编码工具映射表。
 */
export const DIRECT_CHAT_TOOL_DESCRIPTORS: Readonly<Record<KnownMessageToolName, ProcessToolDescriptor>> = Object.freeze({
  read_parent_rounds: Object.freeze<ProcessToolDescriptor>({
    toolName: "read_parent_rounds",
    category: "lookup",
    icon: "quote",
    activeLabel: "回查父链",
    completedLabel: "回查父链",
    unit: "轮",
    summarizeArgs: (args) => {
      const rounds = Array.isArray(args.rounds) ? args.rounds.filter((n) => Number.isSafeInteger(n)) : [];
      const reason = typeof args.reason === "string" ? args.reason.trim() : "";
      const prefix = rounds.length ? `轮次 #${rounds.join("、#")}` : "父链原文";
      return reason ? `${prefix} · ${reason.slice(0, 60)}` : prefix;
    },
  }),
  read_document_sections: Object.freeze<ProcessToolDescriptor>({
    toolName: "read_document_sections",
    category: "lookup",
    icon: "file-text",
    activeLabel: "查阅文档",
    completedLabel: "查阅文档",
    unit: "节",
    summarizeArgs: (args) => {
      const sections = Array.isArray(args.sections)
        ? args.sections.filter((s): s is string => typeof s === "string" && Boolean(s.trim()))
        : [];
      return sections.length ? sections.slice(0, 4).join("、") : "文档章节";
    },
  }),
  search_my_knowledge: Object.freeze<ProcessToolDescriptor>({
    toolName: "search_my_knowledge",
    category: "knowledge",
    icon: "sparkles",
    activeLabel: "查阅脑云",
    completedLabel: "查阅脑云",
    unit: "条",
    summarizeArgs: (args) => {
      const query = typeof args.query === "string" ? args.query.trim() : "";
      const cluster = typeof args.cluster === "string" ? args.cluster.trim() : "";
      if (cluster && query) return `${cluster} · ${query.slice(0, 48)}`;
      return (query || cluster || "已掌握知识").slice(0, 60);
    },
  }),
  web_search: Object.freeze<ProcessToolDescriptor>({
    toolName: "web_search",
    category: "lookup",
    icon: "globe",
    activeLabel: "联网检索",
    completedLabel: "联网检索",
    unit: "条",
    summarizeArgs: (args) => {
      const query = typeof args.query === "string" ? args.query.trim() : "";
      return query ? query.slice(0, 72) : "实时资料";
    },
  }),
});

export function isKnownMessageToolName(name: string): name is KnownMessageToolName {
  return Object.prototype.hasOwnProperty.call(DIRECT_CHAT_TOOL_DESCRIPTORS, name);
}

export function resolveProcessToolDescriptor(toolName: string): ProcessToolDescriptor {
  if (isKnownMessageToolName(toolName)) {
    return DIRECT_CHAT_TOOL_DESCRIPTORS[toolName];
  }
  return {
    toolName,
    category: "custom",
    icon: "layers",
    activeLabel: toolName,
    completedLabel: toolName,
    unit: "项",
    summarizeArgs: () => undefined,
  };
}

export function buildToolStepDisplay(
  descriptor: ProcessToolDescriptor,
  detail?: string,
): ProcessStepDisplay {
  return {
    category: descriptor.category,
    icon: descriptor.icon,
    activeLabel: descriptor.activeLabel,
    completedLabel: descriptor.completedLabel,
    ...(detail ? { detail } : {}),
    unit: descriptor.unit,
  };
}

export interface ToolExecutionOutcome {
  toolOutputText: string;
  status: "completed" | "failed" | "empty";
  summary: string;
  itemCount?: number;
  references?: MessageToolResultReference[];
  artifacts?: ProcessStepArtifact[];
}

export function isFatalToolExecutionError(error: unknown): boolean {
  if (error instanceof ModelProviderAbortedError) return true;
  const abortReason = extractAbortReason(error);
  if (abortReason && abortReason.code !== "idle_timeout") return true;
  if (isLocalPolicyError(error)) return true;
  if (error instanceof ModelProviderHttpError && error.status === 401) return true;
  if (subscriptionModelAccessFailed(error) || Boolean(subscriptionAnswerFailure(error))) return true;
  return false;
}

function resolveContextReadBudgetChars(
  task: ResearchTaskRecord,
  provider: Pick<DirectChatProvider, "provider" | "model"> & { contextWindowTokens?: number },
  explicitContextWindowTokens?: number,
): number {
  const modelIntent = task.executionIntent?.model;
  const contextWindow = explicitContextWindowTokens
    ?? provider.contextWindowTokens
    ?? resolveModelBudgetLimits({
      providerId: modelIntent?.provider ?? provider.provider,
      model: modelIntent?.model ?? task.model ?? provider.model,
    }).contextWindowTokens;
  if (contextWindow >= 200_000) return 24_000;
  if (contextWindow >= 128_000) return 16_000;
  return 8_000;
}

export type RawToolExecutionResult =
  | {
      kind: "direct";
      outcome: ToolExecutionOutcome;
      fatalIfAllWebSearchFailError?: unknown;
    }
  | {
      kind: "web_native";
      route: "provider_native";
      usedFallback: boolean;
      engine?: string;
      usage?: WebSearchUsage;
      calls: NativeWebSearchCall[];
      retrieved: string;
      located: Array<{ source: NativeWebSearchSource; citation: NativeWebSearchCitation }>;
    }
  | {
      kind: "web_external";
      query: string;
      route: Exclude<WebSearchExecutionRoute, "disabled" | "provider_native">;
      usedFallback: boolean;
      providerId: WebSearchProviderId;
      engine: string;
      usage?: WebSearchUsage;
      calls: NativeWebSearchCall[];
      rawEntries: Array<{ source: NativeWebSearchSource; content: string }>;
    }
  | {
      kind: "web_fallback_empty";
      route?: Exclude<WebSearchExecutionRoute, "disabled">;
      usedFallback: boolean;
      providerId?: WebSearchProviderId;
      engine?: string;
      usage?: WebSearchUsage;
      calls: NativeWebSearchCall[];
      outcome: ToolExecutionOutcome;
      fatalIfAllWebSearchFailError?: unknown;
    };

export function mergeWebSearchUsage(
  current: WebSearchUsage | undefined,
  incoming: WebSearchUsage | undefined,
): WebSearchUsage | undefined {
  if (!incoming) return current;
  if (!current) return { ...incoming };
  const merged: WebSearchUsage = { ...current };
  if (incoming.searchRequests !== undefined) {
    merged.searchRequests = (merged.searchRequests ?? 0) + incoming.searchRequests;
  }
  if (incoming.resultCount !== undefined) {
    merged.resultCount = (merged.resultCount ?? 0) + incoming.resultCount;
  }
  if (incoming.credits !== undefined) {
    merged.credits = (merged.credits ?? 0) + incoming.credits;
  }
  return merged;
}

export interface DirectChatToolExecutorOptions {
  nodeId: string;
  task: ResearchTaskRecord;
  timeContext: DirectChatTimeContext;
  provider: DirectChatProvider;
  contextWindowTokens?: number;
  contextReader?: Pick<PreviewToolContext, "readParentRounds" | "readDocumentSections">;
  maxContextReadChars?: number;
  memory?: LearningMemoryService;
  webSearchMode: "off" | "on_demand" | "required";
  onWebSearchStarted?: (route: WebSearchExecutionRoute, usedFallback: boolean, providerId?: WebSearchProviderId) => void | Promise<void>;
  onWebSearchCall?: (call: NativeWebSearchCall) => void | Promise<void>;
  onWebSourcesAdded?: (entries: Array<{ ordinal: number; source: NativeWebSearchSource }>, engine?: string, usage?: WebSearchUsage) => void;
}

export class DirectChatToolExecutor {
  private readonly webSources: NativeWebSearchSource[] = [];
  private readonly webSourceOrdinalByUrl = new Map<string, number>();
  private webSearchUsed = false;

  constructor(private readonly options: DirectChatToolExecutorOptions) {}

  get collectedWebSources(): readonly NativeWebSearchSource[] {
    return this.webSources;
  }

  get didUseWebSearch(): boolean {
    return this.webSearchUsed;
  }

  /**
   * Convenience sequential helper (executePure -> commitExecution).
   * Multi-tool hops should call `executePure` concurrently, then `commitExecution` in original call order.
   */
  async execute(
    toolName: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<ToolExecutionOutcome> {
    const raw = await this.executePure(toolName, args, signal);
    const outcome = await this.commitExecution(raw);
    if ((raw.kind === "web_fallback_empty" || raw.kind === "direct") && raw.fatalIfAllWebSearchFailError !== undefined) {
      throw raw.fatalIfAllWebSearchFailError;
    }
    return outcome;
  }

  /**
   * Phase 1 (side-effect-free pure IO): safe to run concurrently via Promise.allSettled.
   * Never mutates `this.webSources`, `this.webSourceOrdinalByUrl`, `this.webSearchUsed`,
   * or shared runner callbacks (`onWebSearchStarted` / `onWebSearchCall` / `onWebSourcesAdded`).
   */
  async executePure(
    toolName: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<RawToolExecutionResult> {
    if (!isKnownMessageToolName(toolName)) {
      return {
        kind: "direct",
        outcome: {
          toolOutputText: `未知工具「${toolName}」，请勿重复调用；直接基于现有信息回答。`,
          status: "failed",
          summary: `未知工具 ${toolName}`,
        },
      };
    }

    if (toolName === "read_parent_rounds") {
      const rounds = Array.isArray(args.rounds)
        ? args.rounds.map((v) => Number(v)).filter((n) => Number.isSafeInteger(n) && n >= 1)
        : [];
      if (!this.options.contextReader || !rounds.length) {
        return {
          kind: "direct",
          outcome: {
            toolOutputText: "当前节点没有可回查的父链原文，请直接基于现有内容回答。",
            status: "empty",
            summary: "无更多父链原文可回查",
            itemCount: 0,
          },
        };
      }
      const dynamicMaxChars = resolveContextReadBudgetChars(this.options.task, this.options.provider, this.options.contextWindowTokens);
      const cap = this.options.maxContextReadChars;
      const maxChars = cap !== undefined && Number.isFinite(cap) && cap > 0
        ? Math.min(dynamicMaxChars, Math.trunc(cap))
        : dynamicMaxChars;
      const res = this.options.contextReader.readParentRounds(rounds, maxChars);
      return {
        kind: "direct",
        outcome: {
          toolOutputText: res.text,
          status: res.items.length ? "completed" : "empty",
          summary: res.items.length ? `已读取 ${res.items.length} 条父链原文` : "未匹配到可读父链原文",
          itemCount: res.items.length,
          references: res.items.map((item) => ({
            title: item.title,
            nodeId: item.nodeId,
            messageId: item.messageId,
          })),
        },
      };
    }

    if (toolName === "read_document_sections") {
      const sections = Array.isArray(args.sections)
        ? args.sections.map((v) => String(v)).filter((s) => Boolean(s.trim()))
        : [];
      if (!this.options.contextReader || !sections.length) {
        return {
          kind: "direct",
          outcome: {
            toolOutputText: "当前节点未关联文档或未提供章节名称，请直接基于现有片段回答。",
            status: "empty",
            summary: "无可读文档章节",
            itemCount: 0,
          },
        };
      }
      const dynamicMaxChars = resolveContextReadBudgetChars(this.options.task, this.options.provider, this.options.contextWindowTokens);
      const cap = this.options.maxContextReadChars;
      const maxChars = cap !== undefined && Number.isFinite(cap) && cap > 0
        ? Math.min(dynamicMaxChars, Math.trunc(cap))
        : dynamicMaxChars;
      const res = this.options.contextReader.readDocumentSections(sections, maxChars);
      return {
        kind: "direct",
        outcome: {
          toolOutputText: res.text,
          status: res.items.length ? "completed" : "empty",
          summary: res.items.length ? `已查阅 ${res.items.length} 个文档章节` : "未匹配到指定文档章节",
          itemCount: res.items.length,
          references: res.items.map((item) => ({
            title: item.title,
            sectionTitle: item.sectionTitle,
          })),
        },
      };
    }

    if (toolName === "search_my_knowledge") {
      const query = typeof args.query === "string" ? args.query.trim() : "";
      const cluster = typeof args.cluster === "string" ? args.cluster.trim() : undefined;
      if (!this.options.memory || !query) {
        return {
          kind: "direct",
          outcome: {
            toolOutputText: "脑云中暂无可检索的已掌握知识单元。",
            status: "empty",
            summary: "未找到相关脑云知识",
            itemCount: 0,
          },
        };
      }
      const matches = this.options.memory.search(query, cluster, 5);
      if (!matches.length) {
        return {
          kind: "direct",
          outcome: {
            toolOutputText: `脑云中未找到与「${query}」相关的已掌握知识单元，请正常从基础清晰解答。`,
            status: "empty",
            summary: "脑云中暂无匹配知识",
            itemCount: 0,
          },
        };
      }
      const text = matches
        .map((unit, idx) => `${idx + 1}. ${unit.title}\n${unit.summary}`)
        .join("\n\n");
      return {
        kind: "direct",
        outcome: {
          toolOutputText: `用户脑云中与当前问题相关的已掌握知识单元（仅作背景衔接与减少重复讲解参考，不作为外部事实证据）：\n\n${text}`,
          status: "completed",
          summary: `已关联 ${matches.length} 条脑云知识`,
          itemCount: matches.length,
          references: matches.map((unit) => ({ title: unit.title })),
        },
      };
    }

    // web_search
    return this.executeWebSearchPure(args, signal);
  }

  /**
   * Phase 2 (deterministic reduction): must be called sequentially in original tool-call order.
   * Assigns monotonic deduplicated citation ordinals【n】, renders `toolOutputText`, and emits usage/callbacks.
   */
  async commitExecution(raw: RawToolExecutionResult): Promise<ToolExecutionOutcome> {
    if (raw.kind === "direct") {
      return raw.outcome;
    }

    if (raw.kind === "web_fallback_empty") {
      if (raw.route) {
        await this.options.onWebSearchStarted?.(raw.route, raw.usedFallback, raw.providerId);
      }
      for (const call of raw.calls) {
        await this.options.onWebSearchCall?.(call);
      }
      if (raw.usage) {
        this.options.onWebSourcesAdded?.([], raw.engine, raw.usage);
      }
      return raw.outcome;
    }

    const addWebSource = (
      source: NativeWebSearchSource,
      addedEntries: Array<{ ordinal: number; source: NativeWebSearchSource }>,
    ): { ordinal: number; safeSource: NativeWebSearchSource } | undefined => {
      const safeUrl = sanitizeGroundingUrl(source.url);
      if (!safeUrl) return undefined;
      const safeSource: NativeWebSearchSource = {
        id: source.id,
        title: source.title?.trim() || new URL(safeUrl).hostname,
        url: safeUrl,
      };
      let ordinal = this.webSourceOrdinalByUrl.get(safeUrl);
      if (!ordinal) {
        this.webSources.push(safeSource);
        ordinal = this.webSources.length;
        this.webSourceOrdinalByUrl.set(safeUrl, ordinal);
        addedEntries.push({ ordinal, source: safeSource });
      }
      return { ordinal, safeSource };
    };

    if (raw.kind === "web_native") {
      await this.options.onWebSearchStarted?.(raw.route, raw.usedFallback);
      for (const call of raw.calls) {
        await this.options.onWebSearchCall?.(call);
      }

      const addedEntries: Array<{ ordinal: number; source: NativeWebSearchSource }> = [];
      const ordinalByRawSourceId = new Map<string, number>();
      const references: MessageToolResultReference[] = [];
      const sourceLines: string[] = [];
      const seenOrdinals = new Set<number>();
      for (const { source } of raw.located) {
        const added = addWebSource(source, addedEntries);
        if (!added) continue;
        ordinalByRawSourceId.set(source.id, added.ordinal);
        if (!seenOrdinals.has(added.ordinal)) {
          seenOrdinals.add(added.ordinal);
          references.push({ title: added.safeSource.title, url: added.safeSource.url });
          sourceLines.push(`【${added.ordinal}】${added.safeSource.title}\nURL: ${added.safeSource.url}`);
        }
      }

      if (addedEntries.length || raw.usage) {
        this.options.onWebSourcesAdded?.(addedEntries, raw.engine, raw.usage);
      }

      this.webSearchUsed = true;
      const markers = new Map<number, Set<number>>();
      for (const { citation } of raw.located) {
        const ordinal = ordinalByRawSourceId.get(citation.sourceId);
        if (!ordinal || citation.endOffset === undefined) continue;
        const atEnd = markers.get(citation.endOffset) ?? new Set<number>();
        atEnd.add(ordinal);
        markers.set(citation.endOffset, atEnd);
      }
      let annotated = raw.retrieved;
      for (const [end, ordinals] of [...markers].sort(([a], [b]) => b - a)) {
        annotated = annotated.slice(0, end) + [...ordinals].map((n) => `【${n}】`).join("") + annotated.slice(end);
      }

      return {
        toolOutputText: [
          ...sourceLines,
          "以下综合资料保留完整检索正文；【n】位于供应商原引用标注处，对应上方来源。采用其中事实时，请在对应句末附上绑定标记【n】。未标注的文字不自动归属于任一来源。",
          `原生搜索综合资料（搜索模型整理，非网页原文）：\n${annotated}`,
        ].join("\n\n"),
        status: "completed",
        summary: `已检索到 ${seenOrdinals.size} 条网页来源`,
        itemCount: seenOrdinals.size,
        references,
      };
    }

    // raw.kind === "web_external"
    await this.options.onWebSearchStarted?.(raw.route, raw.usedFallback, raw.providerId);
    for (const call of raw.calls) {
      await this.options.onWebSearchCall?.(call);
    }

    const addedEntries: Array<{ ordinal: number; source: NativeWebSearchSource }> = [];
    const formattedItems: string[] = [];
    const references: MessageToolResultReference[] = [];

    for (const entry of raw.rawEntries) {
      const added = addWebSource(entry.source, addedEntries);
      if (!added) continue;
      references.push({ title: added.safeSource.title, url: added.safeSource.url });
      const snippet = entry.content?.trim();
      formattedItems.push(
        `[${added.ordinal}] ${added.safeSource.title}\nURL: ${added.safeSource.url}${snippet ? `\n摘要：${snippet}` : ""}`,
      );
    }

    if (addedEntries.length || raw.usage) {
      this.options.onWebSourcesAdded?.(addedEntries, raw.engine, raw.usage);
    }

    this.webSearchUsed = true;
    return {
      toolOutputText: `以下为「${raw.query}」的网页检索结果。采用其中事实时，请在对应句末附上绑定标记【n】（n 为下方序号）：\n\n${formattedItems.join("\n\n")}`,
      status: "completed",
      summary: `已检索到 ${formattedItems.length} 条网页来源`,
      itemCount: formattedItems.length,
      references,
    };
  }

  private async executeWebSearchPure(args: Record<string, unknown>, signal: AbortSignal): Promise<RawToolExecutionResult> {
    const query = typeof args.query === "string" ? args.query.trim() : "";
    if (!query) {
      return {
        kind: "direct",
        outcome: {
          toolOutputText: "缺少搜索查询词，请提供明确查询词或基于已有信息回答。",
          status: "empty",
          summary: "缺少检索词",
          itemCount: 0,
        },
      };
    }
    if (this.options.webSearchMode === "off") {
      return {
        kind: "direct",
        outcome: {
          toolOutputText: "当前节点已关闭联网搜索。请勿编造实时数据或外部来源，基于已有知识诚实作答。",
          status: "empty",
          summary: "当前节点已关闭联网",
          itemCount: 0,
        },
      };
    }

    const frozen = this.options.task.executionIntent?.webSearch;
    const activeRoutes: Array<{ route: Exclude<WebSearchExecutionRoute, "disabled">; fallback: boolean }> = [];
    const primaryRoute = frozen?.route && frozen.route !== "disabled" ? frozen.route : undefined;
    if (primaryRoute) {
      activeRoutes.push({ route: primaryRoute, fallback: false });
      if (frozen?.fallbackRoute && frozen.fallbackRoute !== primaryRoute) {
        activeRoutes.push({ route: frozen.fallbackRoute, fallback: true });
      }
    } else if (this.options.provider.prepareWebSearchContext || this.options.provider.prepareTavilyContext) {
      activeRoutes.push({
        route: this.options.provider.prepareWebSearchContext && frozen?.searchProvider ? "external_context" : "tavily_context",
        fallback: false,
      });
    } else if (this.options.provider.supportsNativeWebSearch && this.options.provider.streamDirectChat) {
      activeRoutes.push({ route: "provider_native", fallback: false });
    }

    if (!activeRoutes.length) {
      if (this.options.webSearchMode === "required") {
        return {
          kind: "direct",
          fatalIfAllWebSearchFailError: new Error("web_search_unavailable"),
          outcome: {
            toolOutputText: "当前未配置可用的外部联网搜索服务（如 Tavily、博查、Brave、Exa 或 DeepSeek Search）。",
            status: "failed",
            summary: "未配置外部搜索服务",
            itemCount: 0,
          },
        };
      }
      return {
        kind: "direct",
        outcome: {
          toolOutputText: "当前未配置可用的外部联网搜索服务（如 Tavily、博查、Brave、Exa 或 DeepSeek Search）。请基于已有知识如实作答，并向用户说明未联网核实最新信息。",
          status: "empty",
          summary: "未配置外部搜索服务",
          itemCount: 0,
        },
      };
    }

    let lastError: unknown;
    let accumulatedUsage: WebSearchUsage | undefined;
    const attemptedCalls: NativeWebSearchCall[] = [];
    let lastStartedRoute: Exclude<WebSearchExecutionRoute, "disabled"> | undefined;
    let lastUsedFallback = false;
    let lastProviderId: WebSearchProviderId | undefined;
    let lastEngine: string | undefined;

    for (const candidate of activeRoutes) {
      signal.throwIfAborted();
      if (candidate.route === "provider_native") {
        if (!this.options.provider.streamDirectChat) {
          lastError = new Error("web_search_unavailable");
          continue;
        }
        lastStartedRoute = "provider_native";
        lastUsedFallback = candidate.fallback;
        lastProviderId = undefined;
        try {
          const nativeCitations: Array<{ source: NativeWebSearchSource; citation: NativeWebSearchCitation }> = [];
          const nativeCalls: NativeWebSearchCall[] = [];
          let retrieved = "";
          let confirmed = false;
          let nativeEngine: string | undefined;
          let nativeUsage: WebSearchUsage | undefined;
          for await (const delta of this.options.provider.streamDirectChat({
            system: "检索给定的公开线索。每个引用所覆盖的文字本身应写出网页支持的完整事实，包括对象与限定条件。",
            messages: [{ role: "user", content: query }],
            task: this.options.task,
            timeContext: this.options.timeContext,
            signal,
            route: "provider_native",
            retrievalOnly: true,
            onDone: (done) => {
              nativeEngine = done.searchEngine;
              nativeUsage = done.searchUsage;
            },
            onWebSearch: async (call) => {
              if (call.status === "completed") confirmed = true;
              nativeCalls.push(call);
            },
            onCitation: (source, citation) => {
              nativeCitations.push({ source, citation });
            },
          })) {
            signal.throwIfAborted();
            retrieved += delta;
          }
          attemptedCalls.push(...nativeCalls);
          accumulatedUsage = mergeWebSearchUsage(accumulatedUsage, nativeUsage);
          if (nativeEngine) lastEngine = nativeEngine;
          if (!confirmed) throw new Error("native_search_unconfirmed");

          const located = nativeCitations.filter(({ source, citation }) => {
            const { startOffset: start, endOffset: end } = citation;
            return citation.sourceId === source.id
              && Boolean(sanitizeGroundingUrl(source.url))
              && start !== undefined
              && end !== undefined
              && Number.isSafeInteger(start)
              && Number.isSafeInteger(end)
              && start >= 0
              && end > start
              && end <= retrieved.length;
          });

          if (!located.length || !retrieved.trim()) {
            lastError = new Error("Web answer did not contain a verifiable source binding");
            continue;
          }

          return {
            kind: "web_native",
            route: "provider_native",
            usedFallback: candidate.fallback,
            ...(nativeEngine ? { engine: nativeEngine } : {}),
            ...(accumulatedUsage ? { usage: accumulatedUsage } : {}),
            calls: [...attemptedCalls],
            retrieved,
            located,
          };
        } catch (error) {
          signal.throwIfAborted();
          // System-level credential/quota/subscription failures must abort the hop immediately.
          if (isFatalToolExecutionError(error)) throw error;
          lastError = error;
          continue;
        }
      }

      // External search route (`external_context` or `tavily_context`)
      const providerId: WebSearchProviderId | undefined =
        (candidate.fallback ? frozen?.fallbackProvider : frozen?.searchProvider)
        ?? (candidate.route === "tavily_context" ? "tavily" : undefined);
      const canCallExternal = Boolean(
        (providerId && this.options.provider.prepareWebSearchContext)
        || (providerId === "tavily" && this.options.provider.prepareTavilyContext)
        || this.options.provider.prepareTavilyContext,
      );
      if (!canCallExternal) {
        lastError = new Error("web_search_unavailable");
        continue;
      }

      const effectiveProvider: WebSearchProviderId = providerId ?? "tavily";
      const route: Exclude<WebSearchExecutionRoute, "disabled" | "provider_native"> =
        effectiveProvider === "tavily" ? "tavily_context" : "external_context";
      lastStartedRoute = route;
      lastUsedFallback = candidate.fallback;
      lastProviderId = effectiveProvider;
      lastEngine = effectiveProvider;

      try {
        const messages = [{ role: "user" as const, content: query }];
        const prepared = this.options.provider.prepareWebSearchContext && providerId
          ? await this.options.provider.prepareWebSearchContext(
            messages,
            signal,
            this.options.timeContext,
            this.options.task,
            effectiveProvider,
            { preformattedQuery: true },
          )
          : await this.options.provider.prepareTavilyContext!(
            messages,
            signal,
            this.options.timeContext,
            { preformattedQuery: true },
          );

        attemptedCalls.push(prepared.call);
        accumulatedUsage = mergeWebSearchUsage(accumulatedUsage, prepared.usage);

        const rawEntries = (prepared.entries?.length
          ? prepared.entries
          : prepared.sources.map((source) => ({ source, content: prepared.sources.length === 1 ? prepared.context : "" }))
        ).filter((entry) => Boolean(sanitizeGroundingUrl(entry.source.url)));

        if (!rawEntries.length) {
          lastError = new Error("Web answer did not contain a verifiable source binding");
          continue;
        }

        return {
          kind: "web_external",
          query,
          route,
          usedFallback: candidate.fallback,
          providerId: effectiveProvider,
          engine: effectiveProvider,
          ...(accumulatedUsage ? { usage: accumulatedUsage } : {}),
          calls: [...attemptedCalls],
          rawEntries,
        };
      } catch (error) {
        signal.throwIfAborted();
        if (isFatalToolExecutionError(error)) throw error;
        lastError = error;
      }
    }

    const requiredFailureError = this.options.webSearchMode === "required"
      ? (lastError ?? new Error("Web answer did not contain a verifiable source binding"))
      : undefined;
    return {
      kind: "web_fallback_empty",
      ...(lastStartedRoute ? { route: lastStartedRoute } : {}),
      usedFallback: lastUsedFallback,
      ...(lastProviderId ? { providerId: lastProviderId } : {}),
      ...(lastEngine ? { engine: lastEngine } : {}),
      ...(accumulatedUsage ? { usage: accumulatedUsage } : {}),
      calls: [...attemptedCalls],
      ...(requiredFailureError !== undefined ? { fatalIfAllWebSearchFailError: requiredFailureError } : {}),
      outcome: {
        toolOutputText: lastError
          ? (this.options.webSearchMode === "required"
            ? "本次联网搜索失败，请勿编造外部事实；若同一步的其他检索提供了有效来源，请仅基于这些有效来源作答。"
            : "本次联网搜索暂不可用。请基于已有知识如实作答，不要编造实时信息或来源链接。")
          : `未检索到与「${query}」直接相关的可靠网页结果。可换关键词重试或如实说明无法查证。`,
        status: lastError ? "failed" : "empty",
        summary: lastError
          ? (this.options.webSearchMode === "required" ? "联网检索失败" : "联网检索失败，已回退离线回答")
          : "未检索到相关网页",
        itemCount: 0,
      },
    };
  }
}
