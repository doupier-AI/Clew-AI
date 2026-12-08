import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { estimatePromptTokenUnits } from "./model-call.js";
import { ModelProviderAbortedError, ModelProviderHttpError, ModelProviderTimeoutError, type ModelProvider, type ModelProviderRequest, type ProviderUsage } from "./index.js";

export type PhysicalAbortReasonCode =
  | "user_cancel"
  | "idle_timeout"
  | "server_shutdown"
  | "account_disabled"
  | "budget_stopped";

export interface PhysicalAbortReason {
  readonly code: PhysicalAbortReasonCode;
  readonly detail?: string;
}

const VALID_ABORT_REASON_CODES = new Set<string>([
  "user_cancel",
  "idle_timeout",
  "server_shutdown",
  "account_disabled",
  "budget_stopped",
]);

const SAFE_SHORT_IDENTIFIER_RE = /^[a-zA-Z0-9._:-]{1,64}$/;

/**
 * 纯模式脱敏（保留换行、行首缩进、代码块结构与完整长度，不做空白折叠与截断）：
 * 供多行 Markdown 审计脱敏与单行 sanitizeSensitiveText 共用。
 */
export function redactSensitivePatterns(input: unknown): string {
  const raw = typeof input === "string"
    ? input
    : input instanceof Error
      ? input.message
      : input === undefined || input === null
        ? ""
        : String(input);
  return raw
    .replace(/(https?:\/\/)([^:@/\s]+):([^@/\s]+)@/gi, "$1[REDACTED]:[REDACTED]@")
    .replace(/([?&](?:key|api[_-]?key|token|access_token|refresh_token|secret|auth|password|passwd|sig|signature)=)[^&\s#"'<>]+/gi, "$1[REDACTED]")
    .replace(/(["'])(cookie|set-cookie|authorization|x-api-key|x-goog-api-key|api[_-]?key|secret|token|password|passwd|access_token|refresh_token|session_token)\1\s*:\s*(["'])[^"']*\3/gi, "$1$2$1: $3[REDACTED]$3")
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._\-+/=]+/gi, "$1 [REDACTED]")
    .replace(/\bsk-[A-Za-z0-9_-]{6,}/gi, "[REDACTED_KEY]")
    .replace(/\bAIza[0-9A-Za-z_-]{16,}/g, "[REDACTED_KEY]")
    .replace(/\btvly-[A-Za-z0-9_-]{8,}/gi, "[REDACTED_KEY]")
    .replace(/\bBSA[A-Za-z0-9_-]{12,}/g, "[REDACTED_KEY]")
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,}/g, "[REDACTED_JWT]")
    .replace(/\b(cookie|set-cookie|authorization)\s*[:=]\s*[^\r\n"'{}]+/gi, "$1=[REDACTED]")
    .replace(/\b(x-api-key|x-goog-api-key|api[_-]?key|secret|token|password|passwd|access_token|refresh_token|session_token)\s*[:=]\s*["']?[^\s,;'"}\]]+["']?/gi, "$1=[REDACTED]");
}

/**
 * 唯一脱敏真相源：供模型网关、计费审计、系统健康与 AI 体检包共用。
 * 覆盖 URL 凭据与查询参数、JSON 引号键值、Bearer/Basic、主流供应商 Key（sk-/AIza/tvly-/BSA）、JWT 与多段 Cookie/Authorization。
 */
export function sanitizeSensitiveText(input: unknown, maxLength = 200): string {
  const redacted = redactSensitivePatterns(input)
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (redacted.length <= maxLength) return redacted;
  return `${redacted.slice(0, maxLength - 3)}...`;
}

export function createAbortReason(code: PhysicalAbortReasonCode, detail?: string): Error & PhysicalAbortReason {
  const message = detail ?? code;
  let error: Error & PhysicalAbortReason;
  if (code === "idle_timeout") {
    error = new ModelProviderTimeoutError(message) as Error & PhysicalAbortReason;
  } else if (code === "user_cancel" || code === "server_shutdown" || code === "account_disabled") {
    error = new ModelProviderAbortedError(message) as Error & PhysicalAbortReason;
  } else {
    error = new Error(message) as Error & PhysicalAbortReason;
    error.name = "PhysicalAbortError";
  }
  (error as { code: PhysicalAbortReasonCode }).code = code;
  if (detail) (error as { detail?: string }).detail = detail;
  return error;
}

export function extractAbortReason(value: unknown, depth = 0): PhysicalAbortReason | undefined {
  if (!value || depth > 4 || typeof value !== "object") return undefined;
  const obj = value as { code?: unknown; name?: unknown; message?: unknown; detail?: unknown; cause?: unknown };
  if (typeof obj.code === "string" && VALID_ABORT_REASON_CODES.has(obj.code)) {
    const rawDetail = typeof obj.detail === "string" ? obj.detail : typeof obj.message === "string" ? obj.message : undefined;
    return {
      code: obj.code as PhysicalAbortReasonCode,
      ...(rawDetail ? { detail: sanitizeReasonDetail(rawDetail) } : {}),
    };
  }
  if (obj.name === "ModelProviderTimeoutError") {
    return {
      code: "idle_timeout",
      ...(typeof obj.message === "string" ? { detail: sanitizeReasonDetail(obj.message) } : {}),
    };
  }
  if (obj.cause !== undefined) {
    return extractAbortReason(obj.cause, depth + 1);
  }
  return undefined;
}

function sanitizeReasonDetail(raw: string): string {
  return sanitizeSensitiveText(raw, 120);
}

function httpRejectionReasonCode(status: number): string {
  switch (status) {
    case 400: return "provider_bad_request";
    case 401: return "provider_unauthorized";
    case 402: return "provider_insufficient_balance";
    case 403: return "provider_forbidden";
    case 404: return "provider_not_found";
    case 408: return "provider_timeout";
    case 413: return "provider_payload_too_large";
    case 422: return "provider_unprocessable";
    case 429: return "provider_rate_limited";
    case 451: return "provider_content_blocked";
    case 529: return "provider_overloaded";
    default: return status >= 500 ? "provider_server_error" : `provider_http_${status}`;
  }
}

export interface PhysicalRequestRecord {
  physicalRequestId: string;
  requestedModel: string;
  returnedModel?: string;
  endpoint: string;
  providerRequestId?: string;
  createdAt: string;
  completedAt?: string;
  firstByteAt?: string;
  firstContentAt?: string;
  workflowRunId?: string;
  workflowStepId?: string;
  purpose?: string;
  promptVersion?: string;
  retryCount?: number;
  status: "started" | "completed" | "rejected" | "unknown" | "local_rejected" | "budget_stopped" | "aborted_estimated";
  reasonCode?: string;
  reasonDetail?: string;
  httpStatus?: number;
  usage?: ProviderUsage;
  usageFinal?: boolean;
  outputTokenEstimate: number;
  budgetClampedMaxTokens?: number;
  budgetStopped?: boolean;
  nativeToolRequests?: Record<string, number>;
}

export interface PhysicalRequestObserver {
  start(
    record: PhysicalRequestRecord,
    input: {
      body: unknown;
      request: ModelProviderRequest;
      patchBody?: (mutator: (body: Record<string, unknown>) => void) => void;
    },
  ): void | Promise<void>;
  update(record: PhysicalRequestRecord): void | Promise<void>;
}

interface Scope { request: ModelProviderRequest; observer?: PhysicalRequestObserver }
const scopes = new AsyncLocalStorage<Scope>();

/** Async generators execute on next(), not when they are constructed. */
export function observeModelProvider(provider: ModelProvider, observer?: PhysicalRequestObserver): ModelProvider {
  return new Proxy(provider, { get(target, property) {
    if (property === "complete") return (request: ModelProviderRequest) => scopes.run({ request, observer: observer ?? scopes.getStore()?.observer }, () => target.complete(request));
    if (property === "completeStream" && target.completeStream) return (request: ModelProviderRequest) => {
      const scope: Scope = { request, observer: observer ?? scopes.getStore()?.observer };
      const iterator = scopes.run(scope, () => target.completeStream!(request)[Symbol.asyncIterator]());
      return {
        [Symbol.asyncIterator]() { return this; },
        next: () => scopes.run(scope, () => iterator.next()),
        return: () => scopes.run(scope, () => iterator.return?.() ?? Promise.resolve({ done: true as const, value: undefined })),
        throw: (error: unknown) => scopes.run(scope, () => iterator.throw ? iterator.throw(error) : Promise.reject(error)),
      };
    };
    const value = Reflect.get(target, property, target);
    return typeof value === "function" ? value.bind(target) : value;
  } });
}

type Json = Record<string, any>;
const count = (value: unknown): number | undefined => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

/** Normalize each protocol's own definitions. Anthropic input excludes both cache components. */
export function physicalUsage(value: Json, previous?: ProviderUsage): ProviderUsage | undefined {
  const source = value.response?.usage ?? value.message?.usage ?? value.usage ?? value.usageMetadata;
  if (!source || typeof source !== "object") return previous;
  const usage: ProviderUsage = { ...previous };
  if (source.promptTokenCount !== undefined) {
    usage.inputTokens = count(source.promptTokenCount);
    usage.inputCacheHitTokens = count(source.cachedContentTokenCount);
    const body = count(source.candidatesTokenCount), thinking = count(source.thoughtsTokenCount);
    if (body !== undefined || thinking !== undefined) usage.outputTokens = (body ?? 0) + (thinking ?? 0);
  } else if (source.cache_creation_input_tokens !== undefined || source.cache_read_input_tokens !== undefined || value.type === "message_start" || value.type === "message_delta") {
    if (source.input_tokens !== undefined) {
      usage.inputCacheMissTokens = count(source.input_tokens);
      usage.inputCacheHitTokens = count(source.cache_read_input_tokens) ?? 0;
      usage.inputCacheWriteTokens = count(source.cache_creation_input_tokens) ?? 0;
      usage.inputCacheWrite5mTokens = count(source.cache_creation?.ephemeral_5m_input_tokens);
      usage.inputCacheWrite1hTokens = count(source.cache_creation?.ephemeral_1h_input_tokens);
      usage.inputTokens = (usage.inputCacheMissTokens ?? 0) + usage.inputCacheHitTokens + usage.inputCacheWriteTokens;
    }
    if (source.output_tokens !== undefined) usage.outputTokens = count(source.output_tokens);
  } else {
    if (source.prompt_tokens !== undefined || source.input_tokens !== undefined) usage.inputTokens = count(source.prompt_tokens ?? source.input_tokens);
    if (source.completion_tokens !== undefined || source.output_tokens !== undefined) usage.outputTokens = count(source.completion_tokens ?? source.output_tokens);
    usage.inputCacheHitTokens = count(source.prompt_cache_hit_tokens ?? source.prompt_tokens_details?.cached_tokens ?? source.input_tokens_details?.cached_tokens) ?? usage.inputCacheHitTokens;
    usage.inputCacheMissTokens = count(source.prompt_cache_miss_tokens) ?? usage.inputCacheMissTokens;
  }
  const tools = source.server_tool_use;
  if (tools && typeof tools === "object") {
    usage.toolRequests = Object.fromEntries(Object.entries(tools).filter(([, v]) => count(v) !== undefined)) as Record<string, number>;
  }
  return usage;
}

function resolveTerminalFailure(
  abortReason: PhysicalAbortReason | undefined,
  sawSseError: boolean,
  hasFirstByte: boolean,
): { status: PhysicalRequestRecord["status"]; reasonCode: string; reasonDetail?: string } {
  if (abortReason?.code === "budget_stopped") {
    return { status: "budget_stopped", reasonCode: "budget_stopped", reasonDetail: abortReason.detail };
  }
  if (sawSseError) {
    return { status: "unknown", reasonCode: "stream_error_frame" };
  }
  if (abortReason?.code === "user_cancel") {
    return {
      status: "aborted_estimated",
      reasonCode: hasFirstByte ? "user_cancelled_mid_stream" : "user_cancelled_during_prefill",
      reasonDetail: abortReason.detail,
    };
  }
  if (abortReason?.code === "idle_timeout") {
    return { status: "aborted_estimated", reasonCode: "stream_idle_timeout", reasonDetail: abortReason.detail };
  }
  if (abortReason?.code === "server_shutdown") {
    return { status: "unknown", reasonCode: "server_shutdown", reasonDetail: abortReason.detail };
  }
  if (abortReason?.code === "account_disabled") {
    return { status: "unknown", reasonCode: "account_disabled", reasonDetail: abortReason.detail };
  }
  return { status: "unknown", reasonCode: "transport_or_stream_error" };
}

/** Wrap the actual HTTP transport, including adapter-internal stages and retries. */
export function instrumentModelFetch(fetchImpl: typeof fetch): typeof fetch {
  return async (input, init) => {
    const scope = scopes.getStore();
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (!scope || (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase() !== "POST"
      || !/(?:\/chat\/completions|\/responses|\/messages|:generateContent|:streamGenerateContent)$/.test(url.pathname)) return fetchImpl(input, init);
    let body: Json = {};
    if (typeof init?.body === "string") { try { body = JSON.parse(init.body); } catch { /* Adapter will report invalid input. */ } }
    const context = scope.request.context;
    const record: PhysicalRequestRecord = {
      physicalRequestId: randomUUID(), requestedModel: typeof body.model === "string" ? body.model : scope.request.model,
      endpoint: url.origin + url.pathname, createdAt: new Date().toISOString(), status: "started", outputTokenEstimate: 0,
      ...(scope.request.budgetClampedMaxTokens !== undefined ? { budgetClampedMaxTokens: scope.request.budgetClampedMaxTokens } : {}),
      workflowRunId: context?.workflowRunId, workflowStepId: context?.workflowStepId, purpose: context?.purpose,
      promptVersion: context?.promptVersion, retryCount: context?.retryCount,
    };
    scope.request.physicalRequestIds?.push(record.physicalRequestId);
    let bodyModified = false;
    const patchBody = (mutator: (mutableBody: Record<string, unknown>) => void) => {
      if (typeof init?.body !== "string") return;
      mutator(body);
      bodyModified = true;
    };
    const publish = () => scope.observer?.update({ ...record, usage: record.usage ? { ...record.usage } : undefined });
    try { await scope.observer?.start({ ...record }, { body, request: scope.request, patchBody }); }
    catch (error) {
      record.status = "local_rejected";
      record.completedAt = new Date().toISOString();
      record.reasonCode = error && typeof error === "object" && "code" in error && typeof (error as { code?: unknown }).code === "string"
        ? (error as { code: string }).code
        : "local_rejected";
      if (error instanceof ModelProviderHttpError && error.message) {
        record.reasonDetail = sanitizeReasonDetail(error.message);
      }
      await publish();
      throw error;
    }
    const effectiveInit = bodyModified && init ? { ...init, body: JSON.stringify(body) } : init;
    let finished = false;
    const finish = async (status: PhysicalRequestRecord["status"]) => {
      if (finished) return;
      record.status = status; record.completedAt = new Date().toISOString(); finished = true;
      await publish();
    };
    const abortBeforeSend = init?.signal?.aborted || scope.request.signal?.aborted;
    if (abortBeforeSend) {
      const reason = init?.signal?.reason ?? scope.request.signal?.reason;
      const parsed = extractAbortReason(reason);
      record.reasonCode = "aborted_before_stream";
      record.reasonDetail = parsed?.detail ?? "aborted_before_send";
      await finish("rejected");
      if (parsed?.code === "idle_timeout") {
        throw reason instanceof ModelProviderTimeoutError ? reason : createAbortReason("idle_timeout", parsed.detail);
      }
      if (parsed && (parsed.code === "user_cancel" || parsed.code === "server_shutdown" || parsed.code === "account_disabled")) {
        throw reason instanceof ModelProviderAbortedError ? reason : createAbortReason(parsed.code, parsed.detail);
      }
      if (reason instanceof ModelProviderAbortedError || reason instanceof ModelProviderTimeoutError) throw reason;
      if (reason instanceof Error && reason.name !== "AbortError") throw reason;
      throw new ModelProviderAbortedError("Model request aborted before sending");
    }
    let sawSseError = false;
    try {
      const response = await fetchImpl(input, effectiveInit);
      record.httpStatus = response.status;
      record.providerRequestId = response.headers.get("x-request-id") ?? response.headers.get("request-id") ?? undefined;
      if (!response.ok) {
        // Only explicit pre-generation rejection releases the reservation. A streamed error never enters here.
        record.reasonCode = httpRejectionReasonCode(response.status);
        record.reasonDetail = `HTTP ${response.status}`;
        await finish([400, 401, 402, 403, 404, 413, 422, 429, 451].includes(response.status) ? "rejected" : "unknown");
        return response;
      }
      if (!response.body) {
        record.reasonCode = "empty_response_body";
        await finish("unknown");
        return response;
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      const completedSearches = new Set<string>();
      const sse = response.headers.get("content-type")?.includes("text/event-stream") || body.stream === true || url.pathname.endsWith(":streamGenerateContent");
      const consume = (data: string, whole = false) => {
        if (data.trim() === "[DONE]") return;
        let value: Json;
        try { value = JSON.parse(data); } catch { return; }
        if (!value || typeof value !== "object") return;
        if (value.type === "error" || value.type === "response.failed" || (value.error && typeof value.error === "object")) {
          sawSseError = true;
          record.reasonCode = "stream_error_frame";
          // 远端供应商的 error.message 可能回显用户输入，仅允许记录稳定结构化错误类型/码。
          const errObj = (value.error ?? value.response?.error ?? {}) as Json;
          const safeType = typeof errObj.type === "string" && SAFE_SHORT_IDENTIFIER_RE.test(errObj.type.trim()) ? errObj.type.trim() : undefined;
          const safeCode = typeof errObj.code === "string" && SAFE_SHORT_IDENTIFIER_RE.test(errObj.code.trim()) ? errObj.code.trim() : undefined;
          const detail = safeType
            ?? safeCode
            ?? (typeof errObj.status === "number" && Number.isSafeInteger(errObj.status) ? `HTTP ${errObj.status}` : "stream_error");
          record.reasonDetail = sanitizeReasonDetail(detail);
        }
        const payload = value.response ?? value.message ?? value;
        if (typeof payload.model === "string") record.returnedModel = payload.model;
        if (typeof value.responseId === "string" && !record.providerRequestId) record.providerRequestId = value.responseId;
        record.usage = physicalUsage(value, record.usage);
        const output = Array.isArray(payload.output) ? payload.output : value.type === "response.output_item.done" ? [value.item] : [];
        output.forEach((item: Json, index: number) => {
          if (item?.type === "web_search_call" && item.status === "completed") completedSearches.add(typeof item.id === "string" ? item.id : `output:${index}`);
        });
        if (completedSearches.size) {
          record.nativeToolRequests = { web_search: completedSearches.size };
          // Official DeepSeek includes native tools in its token price. Other protocols keep an explicit tool line.
          if (url.hostname !== "api.deepseek.com") record.usage = { ...record.usage, toolRequests: { ...record.usage?.toolRequests, web_search: completedSearches.size } };
        }
        const terminal = whole || ["response.completed", "response.incomplete"].includes(value.type)
          || (value.type === "message_delta" && value.delta?.stop_reason)
          || (value.usage && Array.isArray(value.choices) && (value.choices.length === 0 || value.choices.some((choice: Json) => choice.finish_reason != null)))
          || value.candidates?.some((candidate: Json) => candidate.finishReason);
        if (terminal && record.usage?.inputTokens !== undefined && record.usage.outputTokens !== undefined) record.usageFinal = true;
        const delta = value.choices?.[0]?.delta;
        const toolArgDeltas: Array<string | undefined> = Array.isArray(delta?.tool_calls)
          ? delta.tool_calls.map((tc: Json) => typeof tc?.function?.arguments === "string" ? tc.function.arguments : undefined)
          : [];
        const geminiFragments: Array<string | undefined> = Array.isArray(value.candidates?.[0]?.content?.parts)
          ? value.candidates[0].content.parts.map((part: Json) =>
              typeof part?.text === "string" ? part.text : part?.functionCall ? JSON.stringify(part.functionCall) : undefined)
          : [];
        const fragments = [
          delta?.content,
          delta?.reasoning_content,
          ...toolArgDeltas,
          value.delta?.text,
          value.delta?.thinking,
          value.delta?.partial_json,
          typeof value.delta === "string" && /(?:output_text|reasoning|function_call_arguments).*delta/.test(value.type ?? "") ? value.delta : undefined,
          ...geminiFragments,
        ];
        for (const fragment of fragments) {
          if (typeof fragment === "string") {
            if (fragment.length > 0 && !record.firstContentAt) record.firstContentAt = new Date().toISOString();
            record.outputTokenEstimate += estimatePromptTokenUnits(fragment);
          }
        }
        if (whole && !record.firstContentAt) {
          const hasNonStreamContent = Boolean(
            payload.choices?.[0]?.message?.content
            || payload.choices?.[0]?.message?.reasoning_content
            || payload.output_text
            || (Array.isArray(payload.output) && payload.output.length > 0)
            || (Array.isArray(value.content) && value.content.length > 0),
          );
          if (hasNonStreamContent) record.firstContentAt = record.firstByteAt ?? new Date().toISOString();
        }
      };
      const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const chunk = await reader.read();
            if (!chunk.done && chunk.value && chunk.value.byteLength > 0 && !record.firstByteAt) {
              record.firstByteAt = new Date().toISOString();
            }
            buffer += decoder.decode(chunk.value, { stream: !chunk.done });
            if (sse) {
              buffer = buffer.replace(/\r\n/g, "\n");
              let end: number;
              while ((end = buffer.indexOf("\n\n")) >= 0) {
                const frame = buffer.slice(0, end); buffer = buffer.slice(end + 2);
                const data = frame.split("\n").filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
                if (data) consume(data);
              }
            }
            if (chunk.done) {
              if (buffer.trim()) consume(sse ? buffer.replace(/^data:\s*/, "") : buffer, !sse);
              if (record.usageFinal) {
                await finish("completed");
              } else {
                const abortReason = extractAbortReason(init?.signal?.reason) ?? extractAbortReason(scope.request.signal?.reason);
                if (!sawSseError && (abortReason?.code === "user_cancel" || abortReason?.code === "idle_timeout")) {
                  const resolved = resolveTerminalFailure(abortReason, false, Boolean(record.firstByteAt));
                  record.reasonCode = resolved.reasonCode;
                  if (resolved.reasonDetail) record.reasonDetail = resolved.reasonDetail;
                  await finish(resolved.status);
                } else {
                  if (!record.reasonCode) record.reasonCode = sawSseError ? "stream_error_frame" : "stream_ended_without_usage";
                  await finish("unknown");
                }
              }
              controller.close();
            } else {
              // Persist final usage before the adapter or business cancellation can see this frame.
              await publish();
              controller.enqueue(chunk.value);
            }
          } catch (error) {
            await reader.cancel().catch(() => undefined);
            if (!record.usageFinal) {
              const abortReason = extractAbortReason(error)
                ?? extractAbortReason(init?.signal?.reason)
                ?? extractAbortReason(scope.request.signal?.reason);
              const resolved = resolveTerminalFailure(abortReason, sawSseError, Boolean(record.firstByteAt));
              if (resolved.status === "budget_stopped") record.budgetStopped = true;
              if (!sawSseError || !record.reasonCode) record.reasonCode = resolved.reasonCode;
              if (resolved.reasonDetail && !record.reasonDetail) record.reasonDetail = resolved.reasonDetail;
              await finish(resolved.status);
            } else {
              await finish("completed");
            }
            controller.error(error);
          }
        },
        async cancel(reason) {
          try {
            await reader.cancel(reason);
          } finally {
            if (record.usageFinal) {
              await finish("completed");
            } else {
              const abortReason = extractAbortReason(reason)
                ?? extractAbortReason(init?.signal?.reason)
                ?? extractAbortReason(scope.request.signal?.reason);
              const resolved = resolveTerminalFailure(abortReason, sawSseError, Boolean(record.firstByteAt));
              if (resolved.status === "budget_stopped") record.budgetStopped = true;
              if (!sawSseError || !record.reasonCode) record.reasonCode = resolved.reasonCode;
              if (resolved.reasonDetail && !record.reasonDetail) record.reasonDetail = resolved.reasonDetail;
              await finish(resolved.status);
            }
          }
        },
      }, { highWaterMark: 0 });
      return new Response(stream, { status: response.status, statusText: response.statusText, headers: response.headers });
    } catch (error) {
      if (record.usageFinal) {
        await finish("completed");
      } else {
        const abortReason = extractAbortReason(error)
          ?? extractAbortReason(init?.signal?.reason)
          ?? extractAbortReason(scope.request.signal?.reason);
        const resolved = resolveTerminalFailure(abortReason, sawSseError, Boolean(record.firstByteAt));
        if (resolved.status === "budget_stopped") record.budgetStopped = true;
        record.reasonCode = resolved.reasonCode;
        if (resolved.reasonDetail) record.reasonDetail = resolved.reasonDetail;
        await finish(resolved.status);
      }
      throw error;
    }
  };
}
