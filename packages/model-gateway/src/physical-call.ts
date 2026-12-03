import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { estimatePromptTokenUnits } from "./model-call.js";
import type { ModelProvider, ModelProviderRequest, ProviderUsage } from "./index.js";

export interface PhysicalRequestRecord {
  physicalRequestId: string;
  requestedModel: string;
  returnedModel?: string;
  endpoint: string;
  providerRequestId?: string;
  createdAt: string;
  completedAt?: string;
  workflowRunId?: string;
  workflowStepId?: string;
  purpose?: string;
  promptVersion?: string;
  retryCount?: number;
  status: "started" | "completed" | "rejected" | "unknown" | "local_rejected" | "budget_stopped";
  httpStatus?: number;
  usage?: ProviderUsage;
  usageFinal?: boolean;
  outputTokenEstimate: number;
  budgetClampedMaxTokens?: number;
  budgetStopped?: boolean;
  nativeToolRequests?: Record<string, number>;
}
export interface PhysicalRequestObserver {
  start(record: PhysicalRequestRecord, input: { body: unknown; request: ModelProviderRequest }): void | Promise<void>;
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
    const publish = () => scope.observer?.update({ ...record, usage: record.usage ? { ...record.usage } : undefined });
    try { await scope.observer?.start({ ...record }, { body, request: scope.request }); }
    catch (error) { record.status = "local_rejected"; record.completedAt = new Date().toISOString(); await publish(); throw error; }
    let finished = false;
    const finish = async (status: PhysicalRequestRecord["status"]) => {
      if (finished) return;
      record.status = status; record.completedAt = new Date().toISOString(); finished = true;
      await publish();
    };
    try {
      const response = await fetchImpl(input, init);
      record.httpStatus = response.status;
      record.providerRequestId = response.headers.get("x-request-id") ?? response.headers.get("request-id") ?? undefined;
      if (!response.ok) {
        // Only explicit pre-generation rejection releases the reservation. A streamed error never enters here.
        await finish([400, 401, 402, 403, 404, 413, 422, 429, 451].includes(response.status) ? "rejected" : "unknown");
        return response;
      }
      if (!response.body) { await finish("unknown"); return response; }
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
        for (const fragment of fragments) if (typeof fragment === "string") record.outputTokenEstimate += estimatePromptTokenUnits(fragment);
      };
      const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const chunk = await reader.read();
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
              await finish(record.usageFinal ? "completed" : "unknown");
              controller.close();
            } else {
              // Persist final usage before the adapter or business cancellation can see this frame.
              await publish();
              controller.enqueue(chunk.value);
            }
          } catch (error) {
            await reader.cancel().catch(() => undefined);
            const budgetStopped = error instanceof Error && (error as { code?: string }).code === "budget_stopped";
            if (budgetStopped) record.budgetStopped = true;
            await finish(budgetStopped ? "budget_stopped" : record.usageFinal ? "completed" : "unknown");
            controller.error(error);
          }
        },
        async cancel(reason) {
          try { await reader.cancel(reason); } finally { await finish(record.usageFinal ? "completed" : "unknown"); }
        },
      }, { highWaterMark: 0 });
      return new Response(stream, { status: response.status, statusText: response.statusText, headers: response.headers });
    } catch (error) { await finish(record.usageFinal ? "completed" : "unknown"); throw error; }
  };
}
