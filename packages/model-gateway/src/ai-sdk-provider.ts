import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import {
  APICallError,
  InvalidResponseDataError,
  generateText,
  jsonSchema,
  streamText,
  tool,
  type LanguageModel,
  type LanguageModelUsage,
  type ModelMessage,
  type SystemModelMessage,
  type ToolChoice,
  type ToolSet,
} from "ai";
import {
  ModelProviderAbortedError,
  ModelProviderHttpError,
  ModelProviderTimeoutError,
  type ModelChatMessage,
  type ModelProvider,
  type ModelProviderRequest,
  type ModelProviderResponse,
  type ModelProviderStreamEvent,
  type OpenAiCompatibleProviderOptions,
  type ProviderUsage,
  type ToolDefinition,
} from "./index.js";
import { instrumentModelFetch } from "./physical-call.js";
import { aiSdkThinkingProviderOptions, thinkingRequestFields } from "./thinking-control.js";

function normalizeBaseUrl(url: string): string {
  return url.replace(/\/+$/, "");
}

export async function resolveProviderManagedOutputTokens(
  options: OpenAiCompatibleProviderOptions,
  request: ModelProviderRequest,
  fetchImpl: typeof fetch,
  signal: AbortSignal | undefined = request.signal,
): Promise<number | undefined> {
  if (!request.providerManagedBudget) return request.maxTokens;
  const base = normalizeBaseUrl(options.baseUrl ?? options.definition.defaultBaseUrl);
  const normalizedModel = request.model.trim().toLowerCase();
  try {
    if (
      new URL(base).hostname === "api.deepseek.com"
      && ["deepseek-flash", "deepseek-v4-flash", "deepseek-v4-flash-vision-exp", "deepseek-v4-pro"].includes(normalizedModel)
    ) {
      return 393216;
    }
  } catch {
    // ignore malformed URL here; main provider call will reject
  }
  if (options.definition.apiMode === "anthropic_messages") {
    const response = await fetchImpl(`${base}/models/${encodeURIComponent(request.model)}`, {
      headers: { "x-api-key": await options.apiKey() ?? "", "anthropic-version": "2023-06-01" },
      signal,
      redirect: "error",
    });
    if (!response.ok) {
      throw new ModelProviderHttpError(`${options.definition.label} HTTP ${response.status}`, response.status);
    }
    const info = await response.json() as { max_tokens?: number };
    if (!Number.isSafeInteger(info.max_tokens) || info.max_tokens! < 1) {
      throw new Error("供应商模型目录未提供 Messages 协议必需的最大输出长度，无法安全配置完整翻译请求。");
    }
    return info.max_tokens;
  }
  if (options.definition.apiMode === "gemini_generate_content") {
    const response = await fetchImpl(`${base}/models/${encodeURIComponent(request.model)}`, {
      headers: { "x-goog-api-key": await options.apiKey() ?? "" },
      signal,
      redirect: "error",
    });
    if (!response.ok) {
      throw new ModelProviderHttpError(`${options.definition.label} HTTP ${response.status}`, response.status);
    }
    const info = await response.json() as { outputTokenLimit?: number };
    if (Number.isSafeInteger(info.outputTokenLimit) && info.outputTokenLimit! > 0) {
      return info.outputTokenLimit;
    }
  }
  return undefined;
}

function safeParseJsonObject(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function createIdleTimer(timeoutMs: number, onTimeout: () => void): { reset: () => void; clear: () => void } {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return { reset() {}, clear() {} };
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const reset = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(onTimeout, timeoutMs);
    if (typeof timer === "object" && timer && typeof (timer as { unref?: () => void }).unref === "function") {
      (timer as { unref: () => void }).unref();
    }
  };
  const clear = () => {
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
  };
  reset();
  return { reset, clear };
}

function combinedAbortSignal(external: AbortSignal | undefined, idleController: AbortController): AbortSignal {
  if (!external) return idleController.signal;
  if (typeof AbortSignal.any === "function") return AbortSignal.any([external, idleController.signal]);
  if (external.aborted) {
    idleController.abort(external.reason);
    return idleController.signal;
  }
  external.addEventListener("abort", () => idleController.abort(external.reason), { once: true });
  return idleController.signal;
}

function normalizeSourceMessages(request: ModelProviderRequest): ModelChatMessage[] {
  if (request.chatMessages?.length) {
    return request.chatMessages.map((msg) => ({ ...msg }));
  }
  if (request.envelope?.messages.length) {
    return request.envelope.messages.map((msg) => ({
      role: msg.role,
      content: msg.content ?? "",
      ...(msg.toolCallId ? { toolCallId: msg.toolCallId } : {}),
      ...(msg.toolCalls?.length
        ? {
            toolCalls: msg.toolCalls.map((tc) => ({
              id: tc.id,
              name: tc.name,
              arguments: tc.arguments,
            })),
          }
        : {}),
    }));
  }
  return [{ role: "user", content: request.prompt }];
}

function withByteLevelIdleReset(baseFetch: typeof fetch, onActivity: () => void): typeof fetch {
  return async (input, init) => {
    const response = await baseFetch(input, init);
    onActivity();
    if (!response.body) return response;
    const reader = response.body.getReader();
    const wrappedBody = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          onActivity();
          if (done) {
            controller.close();
          } else {
            controller.enqueue(value);
          }
        } catch (err) {
          controller.error(err);
        }
      },
      async cancel(reason) {
        await reader.cancel(reason).catch(() => undefined);
      },
    });
    return new Response(wrappedBody, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  };
}

function selectAnthropicCacheIndices(messages: readonly ModelChatMessage[]): Set<number> {
  const indices = new Set<number>();
  // Breakpoint 1 & 2: up to two leading system messages (static core prompt + frozen node preamble).
  let systemCount = 0;
  for (let i = 0; i < messages.length; i += 1) {
    if (messages[i]!.role !== "system") break;
    if (systemCount < 2) {
      indices.add(i);
      systemCount += 1;
    }
  }

  // Breakpoint 3: latest tool result in a multi-hop tool loop, or the last historical message before current user turn.
  const lastIdx = messages.length - 1;
  if (lastIdx >= 0) {
    if (messages[lastIdx]!.role === "tool") {
      indices.add(lastIdx);
    } else if (messages[lastIdx]!.role === "user") {
      for (let i = lastIdx - 1; i >= 0; i -= 1) {
        if (messages[i]!.role !== "system" && !indices.has(i)) {
          indices.add(i);
          break;
        }
      }
    }
  }
  return indices;
}

function toAiSdkPrompt(
  messages: readonly ModelChatMessage[],
  isAnthropic: boolean,
): { instructions?: SystemModelMessage[]; messages: ModelMessage[]; allowSystemInMessages: boolean } {
  const cacheIndices = isAnthropic ? selectAnthropicCacheIndices(messages) : new Set<number>();
  const toolNameById = new Map<string, string>();
  for (const msg of messages) {
    if (msg.role === "assistant" && msg.toolCalls) {
      for (const tc of msg.toolCalls) toolNameById.set(tc.id, tc.name);
    }
  }

  const anthropicCache = { anthropic: { cacheControl: { type: "ephemeral" as const } } };
  const instructions: SystemModelMessage[] = [];
  const converted: ModelMessage[] = [];
  let inLeadingSystem = true;
  let allowSystemInMessages = false;

  for (let idx = 0; idx < messages.length; idx += 1) {
    const msg = messages[idx]!;
    const withCache = isAnthropic && cacheIndices.has(idx);
    if (msg.role === "system") {
      const sysMsg: SystemModelMessage = {
        role: "system",
        content: msg.content,
        ...(withCache ? { providerOptions: anthropicCache } : {}),
      };
      if (inLeadingSystem) {
        instructions.push(sysMsg);
      } else {
        allowSystemInMessages = true;
        converted.push(sysMsg);
      }
      continue;
    }
    inLeadingSystem = false;
    if (msg.role === "user") {
      converted.push({
        role: "user",
        content: msg.content,
        ...(withCache ? { providerOptions: anthropicCache } : {}),
      });
    } else if (msg.role === "assistant") {
      if (msg.toolCalls?.length) {
        const parts: Array<
          | { type: "text"; text: string }
          | { type: "tool-call"; toolCallId: string; toolName: string; input: Record<string, unknown> }
        > = [];
        if (msg.content) parts.push({ type: "text", text: msg.content });
        for (const tc of msg.toolCalls) {
          parts.push({
            type: "tool-call",
            toolCallId: tc.id,
            toolName: tc.name,
            input: safeParseJsonObject(tc.arguments),
          });
        }
        converted.push({
          role: "assistant",
          content: parts,
          ...(withCache ? { providerOptions: anthropicCache } : {}),
        });
      } else {
        converted.push({
          role: "assistant",
          content: msg.content,
          ...(withCache ? { providerOptions: anthropicCache } : {}),
        });
      }
    } else {
      // role === "tool"
      const toolCallId = msg.toolCallId ?? `call_${idx}`;
      const toolName = msg.toolName ?? toolNameById.get(toolCallId) ?? "tool";
      converted.push({
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId,
            toolName,
            output: { type: "text", value: msg.content },
          },
        ],
        ...(withCache ? { providerOptions: anthropicCache } : {}),
      });
    }
  }

  return {
    ...(instructions.length ? { instructions } : {}),
    messages: converted.length ? converted : [{ role: "user", content: "" }],
    allowSystemInMessages,
  };
}

function toAiSdkTools(defs: readonly ToolDefinition[] | undefined): ToolSet | undefined {
  if (!defs?.length) return undefined;
  const result: ToolSet = {};
  for (const def of defs) {
    result[def.function.name] = tool({
      description: def.function.description,
      inputSchema: jsonSchema(def.function.parameters as any),
    });
  }
  return result;
}

function toAiSdkToolChoice(choice: ModelProviderRequest["toolChoice"]): ToolChoice<ToolSet> | undefined {
  if (!choice) return undefined;
  if (choice === "auto" || choice === "required" || choice === "none") return choice;
  return { type: "tool", toolName: choice.toolName };
}

function convertAiSdkUsage(usage: LanguageModelUsage | undefined): ProviderUsage | undefined {
  if (!usage) return undefined;
  const inputTokens = typeof usage.inputTokens === "number" ? usage.inputTokens : undefined;
  const outputTokens = typeof usage.outputTokens === "number" ? usage.outputTokens : undefined;
  const raw = usage.raw && typeof usage.raw === "object" ? (usage.raw as Record<string, unknown>) : undefined;
  const rawCacheHit = typeof raw?.prompt_cache_hit_tokens === "number" ? raw.prompt_cache_hit_tokens : undefined;
  const rawCacheMiss = typeof raw?.prompt_cache_miss_tokens === "number" ? raw.prompt_cache_miss_tokens : undefined;
  const rawCachedDetails = raw?.prompt_tokens_details && typeof raw.prompt_tokens_details === "object"
    ? (raw.prompt_tokens_details as Record<string, unknown>).cached_tokens
    : raw?.input_tokens_details && typeof raw.input_tokens_details === "object"
      ? (raw.input_tokens_details as Record<string, unknown>).cached_tokens
      : undefined;
  const hasExplicitCacheRead = rawCacheHit !== undefined
    || typeof rawCachedDetails === "number"
    || typeof raw?.cache_read_input_tokens === "number"
    || (typeof usage.inputTokenDetails?.cacheReadTokens === "number" && usage.inputTokenDetails.cacheReadTokens > 0);
  const cacheHit = rawCacheHit
    ?? (hasExplicitCacheRead && typeof usage.inputTokenDetails?.cacheReadTokens === "number"
      ? usage.inputTokenDetails.cacheReadTokens
      : undefined);
  const cacheWrite = typeof usage.inputTokenDetails?.cacheWriteTokens === "number" && usage.inputTokenDetails.cacheWriteTokens > 0
    ? usage.inputTokenDetails.cacheWriteTokens
    : undefined;
  const cacheMiss = rawCacheMiss
    ?? (cacheHit !== undefined || cacheWrite !== undefined
      ? (typeof usage.inputTokenDetails?.noCacheTokens === "number"
          ? usage.inputTokenDetails.noCacheTokens
          : inputTokens !== undefined
            ? Math.max(0, inputTokens - (cacheHit ?? 0) - (cacheWrite ?? 0))
            : undefined)
      : undefined);
  if (inputTokens === undefined && outputTokens === undefined) return undefined;
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cacheHit !== undefined ? { inputCacheHitTokens: cacheHit } : {}),
    ...(cacheMiss !== undefined ? { inputCacheMissTokens: cacheMiss } : {}),
    ...(cacheWrite !== undefined ? { inputCacheWriteTokens: cacheWrite } : {}),
  };
}

function normalizeFinishReason(reason: string | undefined, hadToolCalls: boolean): string {
  if (hadToolCalls || reason === "tool-calls") return "tool_calls";
  if (reason === "length") return "length";
  if (reason === "content-filter") return "content_filter";
  return "stop";
}

function classifyProviderError(
  error: unknown,
  label: string,
  request: ModelProviderRequest,
  options: { idleAborted: boolean; timeoutMessage: string; abortedMessage: string },
): Error {
  if (error instanceof ModelProviderAbortedError || error instanceof ModelProviderTimeoutError || error instanceof ModelProviderHttpError) {
    return error;
  }
  if (request.signal?.aborted) {
    return new ModelProviderAbortedError(options.abortedMessage);
  }
  if (options.idleAborted || (error instanceof Error && error.cause instanceof ModelProviderTimeoutError)) {
    return new ModelProviderTimeoutError(options.timeoutMessage);
  }
  if (error instanceof Error && (error.name === "AbortError" || /aborted/i.test(error.message))) {
    return new ModelProviderAbortedError(options.abortedMessage);
  }
  if (APICallError.isInstance(error)) {
    const errDataType = (error.data as { error?: { type?: string }; type?: string } | undefined)?.error?.type
      ?? (error.data as { type?: string } | undefined)?.type;
    if (error.statusCode === undefined || errDataType === "response.failed") {
      return new Error(`${label} streaming failed`);
    }
    const status = error.statusCode;
    const bodyText = typeof error.responseBody === "string" ? error.responseBody : "";
    let dataText = "";
    if (error.data !== undefined) {
      try {
        dataText = JSON.stringify(error.data);
      } catch {
        dataText = "";
      }
    }
    const detail = `${error.message ?? ""} ${bodyText} ${dataText}`;
    const isLength =
      status === 413
      || /(?:context_length_exceeded|prompt_too_long|input_too_long|request_too_large|prompt is too long|maximum context length|input length exceeds|input exceeds the context window|exceeds the maximum number of tokens|token count exceeds|上下文长度|超过最大.*(?:长度|token)|输入过长|请求体过大|最大上下文)/i.test(detail);
    const isToolsUnsupported =
      (status === 400 || status === 422)
      && Boolean(request.tools?.length)
      && /(?:tools?\b.*not supported|does not support (?:tools|function)|tool_choice|unrecognized.*tools|unsupported.*tools|function calling.*not supported|invalid.*tools|不支持.*(?:工具|函数调用|function|tools?)|(?:工具|函数调用).*不支持)/i.test(detail);
    const code = isLength ? "context_length_exceeded" : isToolsUnsupported ? "tools_unsupported" : undefined;
    return new ModelProviderHttpError(`${label} request failed (HTTP ${status})`, status, code);
  }
  return error instanceof Error ? error : new Error(String(error));
}

/**
 * Unified Vercel AI SDK v7 model adapter.
 * Routes OpenAI Responses, Anthropic Messages, Google Gemini, and OpenAI-Compatible providers
 * through official `@ai-sdk/*` packages while preserving Clew's `instrumentModelFetch`
 * physical-request metering and 3-layer overage guard.
 */
export class AiSdkModelProvider implements ModelProvider {
  readonly physicalRequestsInstrumented = true;
  readonly name: string;
  readonly defaultModel: string;
  readonly pricing?: Record<string, { inputCacheHitPerMillion: number; inputCacheMissPerMillion: number; outputPerMillion: number }>;
  protected readonly fetchImpl: typeof fetch;

  constructor(protected readonly options: OpenAiCompatibleProviderOptions) {
    this.name = options.definition.id;
    this.defaultModel = options.definition.defaultModel;
    this.pricing = options.definition.pricing;
    this.fetchImpl = instrumentModelFetch(options.fetchImpl ?? fetch);
  }

  supportsThinking(model: string): boolean {
    return this.options.thinkingSupported?.(model) ?? false;
  }

  private canEmitReasoning(request: ModelProviderRequest): boolean {
    if (request.thinkingControl) {
      const { value, capability } = request.thinkingControl;
      if (value === "off" || capability.protocol === "not_applicable") {
        return false;
      }
      if (capability.status === "supported" && capability.output === "none") {
        return false;
      }
      return true;
    }
    return request.thinking !== false;
  }

  private async resolveLanguageModel(
    request: ModelProviderRequest,
    sourceMessages: readonly ModelChatMessage[],
    maxOutputTokens: number | undefined,
    fetchOverride?: typeof fetch,
  ): Promise<{ model: LanguageModel; providerOptions?: Record<string, Record<string, unknown>> }> {
    const apiKey = await this.options.apiKey();
    if (!apiKey) throw new Error(`${this.options.definition.label} API key is not configured`);
    const baseURL = normalizeBaseUrl(this.options.baseUrl ?? this.options.definition.defaultBaseUrl);
    const { apiMode, id, label, capabilities } = this.options.definition;
    const thinkingProviderOptions = aiSdkThinkingProviderOptions(request.thinkingControl, maxOutputTokens);
    const activeFetch = fetchOverride ?? this.fetchImpl;

    if (apiMode === "anthropic_messages") {
      const anthropic = createAnthropic({
        apiKey,
        baseURL,
        fetch: activeFetch,
      });
      return {
        model: anthropic(request.model),
        ...(thinkingProviderOptions.anthropic ? { providerOptions: { anthropic: thinkingProviderOptions.anthropic } } : {}),
      };
    }

    if (apiMode === "gemini_generate_content") {
      const google = createGoogleGenerativeAI({
        apiKey,
        baseURL,
        fetch: activeFetch,
      });
      return {
        model: google(request.model),
        ...(thinkingProviderOptions.google ? { providerOptions: { google: thinkingProviderOptions.google } } : {}),
      };
    }

    if (apiMode === "openai_responses") {
      const openai = createOpenAI({
        apiKey,
        baseURL,
        fetch: activeFetch,
      });
      return {
        model: openai.responses(request.model),
        ...(thinkingProviderOptions.openai ? { providerOptions: { openai: thinkingProviderOptions.openai } } : {}),
      };
    }

    // Default: openai_chat_completions via @ai-sdk/openai-compatible
    // Capture intra-turn assistant reasoning_content indexed by assistant tool-call order for DeepSeek compliance.
    const intraTurnReasoningByToolCallId = new Map<string, string>();
    for (const msg of sourceMessages) {
      if (msg.role === "assistant" && msg.reasoningContent && msg.toolCalls?.length) {
        for (const tc of msg.toolCalls) {
          intraTurnReasoningByToolCallId.set(tc.id, msg.reasoningContent);
        }
      }
    }

    const compat = createOpenAICompatible({
      name: id || label,
      apiKey,
      baseURL,
      fetch: activeFetch,
      includeUsage: true,
      transformRequestBody: (args) => {
        const body: Record<string, unknown> = { ...args };
        // Apply verified thinking protocol fields (DeepSeek / MiMo / Chat reasoning_effort).
        if (request.thinkingControl) {
          Object.assign(body, thinkingRequestFields(request.thinkingControl, false, maxOutputTokens));
        } else if (request.thinking !== undefined && this.supportsThinking(request.model)) {
          body.thinking = { type: request.thinking ? "enabled" : "disabled" };
        }
        // Apply json_object response format when requested and supported.
        if (request.responseFormat?.type === "json_object" && capabilities.structuredJson) {
          body.response_format = { type: "json_object" };
        }
        // DeepSeek thinking + tool_calls: preserve intra-turn reasoning_content on assistant tool-call messages.
        if (intraTurnReasoningByToolCallId.size > 0 && Array.isArray(body.messages)) {
          body.messages = (body.messages as Array<Record<string, unknown>>).map((outbound) => {
            if (outbound.role === "assistant" && Array.isArray(outbound.tool_calls) && outbound.tool_calls.length > 0) {
              const firstId = (outbound.tool_calls[0] as { id?: string } | undefined)?.id;
              const reasoning = firstId ? intraTurnReasoningByToolCallId.get(firstId) : undefined;
              if (reasoning && outbound.reasoning_content === undefined) {
                return { ...outbound, reasoning_content: reasoning };
              }
            }
            return outbound;
          });
        }
        return body;
      },
    });
    return { model: compat.chatModel(request.model) };
  }

  async complete(request: ModelProviderRequest): Promise<ModelProviderResponse> {
    const sourceMessages = normalizeSourceMessages(request);
    const isAnthropic = this.options.definition.apiMode === "anthropic_messages";
    const { instructions, messages, allowSystemInMessages } = toAiSdkPrompt(sourceMessages, isAnthropic);
    const tools = toAiSdkTools(request.tools);
    const toolChoice = tools ? toAiSdkToolChoice(request.toolChoice) : undefined;

    const idleController = new AbortController();
    const timeoutMs = request.timeoutMs ?? 120_000;
    const timeoutMessage = `${this.options.definition.label} request timed out`;
    const abortedMessage = `${this.options.definition.label} request aborted`;
    const idle = createIdleTimer(timeoutMs, () => {
      idleController.abort(new ModelProviderTimeoutError(timeoutMessage));
    });
    const abortSignal = combinedAbortSignal(request.signal, idleController);

    try {
      const maxOutputTokens = request.providerManagedBudget
        ? (request.budgetClampedMaxTokens ?? await resolveProviderManagedOutputTokens(this.options, request, this.fetchImpl, abortSignal))
        : (request.budgetClampedMaxTokens ?? request.appliedBudget?.maxOutputTokens ?? request.maxTokens);
      const { model, providerOptions } = await this.resolveLanguageModel(request, sourceMessages, maxOutputTokens);

      const result = await generateText({
        model,
        ...(instructions ? { instructions } : {}),
        ...(allowSystemInMessages ? { allowSystemInMessages: true } : {}),
        messages,
        ...(tools ? { tools } : {}),
        ...(toolChoice ? { toolChoice } : {}),
        ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
        ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
        ...(providerOptions ? { providerOptions: providerOptions as any } : {}),
        maxRetries: 0,
        abortSignal,
      });
      const reasoning = this.canEmitReasoning(request)
        ? (Array.isArray(result.reasoning)
            ? result.reasoning.map((part) => ("text" in part && typeof part.text === "string" ? part.text : "")).join("")
            : (typeof result.reasoningText === "string" ? result.reasoningText : ""))
        : "";
      return {
        content: result.text ?? "",
        model: result.response?.modelId ?? request.model,
        usage: convertAiSdkUsage(result.usage),
        finishReason: normalizeFinishReason(result.finishReason, (result.toolCalls?.length ?? 0) > 0),
        ...(reasoning ? { reasoning } : {}),
      };
    } catch (error) {
      throw classifyProviderError(error, this.options.definition.label, request, {
        idleAborted: idleController.signal.aborted,
        timeoutMessage,
        abortedMessage,
      });
    } finally {
      idle.clear();
    }
  }

  async *completeStream(request: ModelProviderRequest): AsyncIterable<ModelProviderStreamEvent> {
    const sourceMessages = normalizeSourceMessages(request);
    const isAnthropic = this.options.definition.apiMode === "anthropic_messages";
    const { instructions, messages, allowSystemInMessages } = toAiSdkPrompt(sourceMessages, isAnthropic);
    const tools = toAiSdkTools(request.tools);
    const toolChoice = tools ? toAiSdkToolChoice(request.toolChoice) : undefined;
    const allowReasoning = this.canEmitReasoning(request);

    const idleController = new AbortController();
    const idleTimeoutMs = request.timeoutMs ?? 120_000;
    const timeoutMessage = `${this.options.definition.label} stream idle timed out`;
    const abortedMessage = `${this.options.definition.label} stream aborted`;
    const idle = createIdleTimer(idleTimeoutMs, () => {
      idleController.abort(new ModelProviderTimeoutError(timeoutMessage));
    });
    const abortSignal = combinedAbortSignal(request.signal, idleController);
    const streamingFetch = withByteLevelIdleReset(this.fetchImpl, () => idle.reset());

    let returnedModel = request.model;
    let finalUsage: ProviderUsage | undefined;
    let rawFinishReason: string | undefined;
    let toolCallCount = 0;
    let sawContentOrReasoning = false;

    try {
      const maxOutputTokens = request.providerManagedBudget
        ? (request.budgetClampedMaxTokens ?? await resolveProviderManagedOutputTokens(this.options, request, this.fetchImpl, abortSignal))
        : (request.budgetClampedMaxTokens ?? request.appliedBudget?.maxOutputTokens ?? request.maxTokens);
      const { model, providerOptions } = await this.resolveLanguageModel(request, sourceMessages, maxOutputTokens, streamingFetch);

      const result = streamText({
        model,
        ...(instructions ? { instructions } : {}),
        ...(allowSystemInMessages ? { allowSystemInMessages: true } : {}),
        messages,
        ...(tools ? { tools } : {}),
        ...(toolChoice ? { toolChoice } : {}),
        ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
        ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
        ...(providerOptions ? { providerOptions: providerOptions as any } : {}),
        maxRetries: 0,
        abortSignal,
      });

      for await (const part of result.fullStream) {
        idle.reset();
        if (part.type === "text-delta") {
          if (part.text) {
            sawContentOrReasoning = true;
            yield { type: "delta", text: part.text };
          }
        } else if (part.type === "reasoning-delta") {
          if (part.text && allowReasoning) {
            sawContentOrReasoning = true;
            yield { type: "reasoning", text: part.text };
          }
        } else if (part.type === "tool-call") {
          toolCallCount += 1;
          sawContentOrReasoning = true;
          const args = part.input && typeof part.input === "object" && !Array.isArray(part.input)
            ? (part.input as Record<string, unknown>)
            : {};
          yield {
            type: "tool_call",
            toolCallId: part.toolCallId,
            toolName: part.toolName,
            args,
            rawArgs: JSON.stringify(args),
          };
        } else if (part.type === "finish-step") {
          if (part.response?.modelId) returnedModel = part.response.modelId;
          finalUsage = convertAiSdkUsage(part.usage) ?? finalUsage;
          if (part.finishReason && part.finishReason !== "error") rawFinishReason = part.finishReason;
        } else if (part.type === "finish") {
          finalUsage = convertAiSdkUsage(part.totalUsage) ?? finalUsage;
          if (part.finishReason && part.finishReason !== "error") rawFinishReason = part.finishReason;
        } else if (part.type === "error") {
          const isMissingFinishReason =
            InvalidResponseDataError.isInstance(part.error)
            && /ended without a finish reason/i.test(part.error.message)
            && sawContentOrReasoning;
          if (isMissingFinishReason) {
            rawFinishReason = toolCallCount > 0 ? "tool-calls" : "stop";
            continue;
          }
          if (part.error instanceof Error && !APICallError.isInstance(part.error) && !InvalidResponseDataError.isInstance(part.error)) {
            if (request.signal?.aborted) throw new ModelProviderAbortedError(abortedMessage);
            if (idleController.signal.aborted) throw new ModelProviderTimeoutError(timeoutMessage);
          }
          if (APICallError.isInstance(part.error) && part.error.responseBody === undefined) {
            throw new Error(`${this.options.definition.label} streaming failed`);
          }
          if (part.error && typeof part.error === "object" && !APICallError.isInstance(part.error)) {
            const name = part.error instanceof Error ? part.error.name : "";
            if (!name || name === "Error" || /response\.failed/i.test(String((part.error as { message?: string }).message ?? ""))) {
              throw new Error(`${this.options.definition.label} streaming failed`);
            }
          }
          throw part.error;
        } else if (part.type === "abort") {
          if (idleController.signal.aborted && !request.signal?.aborted) {
            throw new ModelProviderTimeoutError(timeoutMessage);
          }
          throw new ModelProviderAbortedError(abortedMessage);
        }
      }

      if (request.signal?.aborted) {
        throw new ModelProviderAbortedError(abortedMessage);
      }

      yield {
        type: "done",
        model: returnedModel,
        usage: finalUsage,
        finishReason: normalizeFinishReason(rawFinishReason, toolCallCount > 0),
      };
    } catch (error) {
      throw classifyProviderError(error, this.options.definition.label, request, {
        idleAborted: idleController.signal.aborted,
        timeoutMessage,
        abortedMessage,
      });
    } finally {
      idle.clear();
    }
  }
}
