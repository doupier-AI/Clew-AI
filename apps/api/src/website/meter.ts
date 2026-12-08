import { clampThinkingForBudgetCeiling, createAbortReason, estimatePromptTokenUnits, extractAbortReason, LOW_QUOTA_THINKING_DISABLE_THRESHOLD, observeModelProvider, instrumentModelFetch, ModelProviderHttpError, resolveModelBudgetLimits, sanitizeSensitiveText, type ModelProvider, type ModelProviderRequest, type ModelProviderResponse, type ModelProviderStreamEvent } from "@clew/model-gateway";
import { thinkingIsEnabled, type ProviderProfile } from "@clew/capture-contracts";
import { WebsiteError } from "./accounts.js";
import { WebsiteBilling, classifyQuotaCategory, money, usageCost, type AdmissionPlan, type Funding, type QuotaCallCategory, type WebsitePrices } from "./billing.js";
import { freezePrice, maxAffordableOutputTokens, priceEstimatedOutput, priceUsage, searchAmount, type FrozenPrice } from "./pricing.js";
import { officialDeepSeekPrices } from "./deepseek-prices.js";
import { randomUUID } from "node:crypto";
import type { PhysicalRequestRecord } from "@clew/model-gateway";

function billingTextUnits(value: string): number {
  let units = 0;
  for (const ch of value) {
    units += ch.codePointAt(0)! > 0x7f ? 0.75 : 0.28;
  }
  return units;
}

/**
 * 计费专用结构化输入估算器：直接消费 scope.request 中的结构化消息与工具声明，
 * 剔除 JSON.stringify 键名与转义膨胀噪音，统一事前封顶、预留与内存计量口径。
 * 严禁改动共享函数 estimatePromptTokenUnits。
 */
export function estimateBillingInputTokens(
  request: Pick<ModelProviderRequest, "chatMessages" | "envelope" | "tools"> & { prompt?: string },
): number {
  let units = 0;
  if (request.chatMessages?.length) {
    for (const msg of request.chatMessages) {
      units += 4 + billingTextUnits(msg.content ?? "");
      if (msg.reasoningContent) units += billingTextUnits(msg.reasoningContent);
      for (const call of msg.toolCalls ?? []) {
        units += 4 + billingTextUnits(call.name) + billingTextUnits(call.arguments);
      }
    }
  } else if (request.envelope?.messages.length) {
    for (const msg of request.envelope.messages) {
      units += 4 + billingTextUnits(msg.content ?? "");
      for (const call of msg.toolCalls ?? []) {
        units += 4 + billingTextUnits(call.name) + billingTextUnits(call.arguments);
      }
    }
  } else {
    units += billingTextUnits(request.prompt ?? "");
  }
  if (request.tools?.length) {
    for (const tool of request.tools) {
      const fn = tool.function;
      units += 16
        + billingTextUnits(fn.name ?? "")
        + billingTextUnits(fn.description ?? "")
        + billingTextUnits(JSON.stringify(fn.parameters ?? {}));
    }
  }
  return Math.max(1, Math.ceil(units * 1.1));
}

function estimateExpectedOutputTokens(category: QuotaCallCategory, inputTokens: number, requestedMaxTokens: number): number {
  if (category === "foreground_batch") {
    // 文档翻译整批输出通常与原文长度相近（中英互译约 1.15x），绝不按 16,000 固定上限虚高拦杀正常批次。
    const target = Math.max(512, Math.ceil(inputTokens * 1.15));
    return Math.min(requestedMaxTokens, target);
  }
  if (category === "background_auxiliary") {
    const target = Math.max(384, Math.min(2_048, Math.ceil(inputTokens * 0.5)));
    return Math.min(requestedMaxTokens, target);
  }
  return requestedMaxTokens;
}

/**
 * Applies Layer-2 quota ceiling (`tMax`) to a physical request while protecting against:
 * 1. Anthropic `max_tokens > budget_tokens` HTTP 400 collisions (`budget_tokens <= tMax - 1_024`),
 * 2. Shared thinking starving the visible body at low remaining quota (`tMax < 2_048`).
 */
function applyBudgetClamp(request: ModelProviderRequest, clampedMaxTokens: number): ModelProviderRequest {
  const clampedControl = clampThinkingForBudgetCeiling(request.thinkingControl, clampedMaxTokens);
  const effectiveThinking = clampedControl
    ? thinkingIsEnabled(clampedControl.value)
    : clampedMaxTokens < LOW_QUOTA_THINKING_DISABLE_THRESHOLD
      ? false
      : request.thinking;
  return {
    ...request,
    maxTokens: clampedMaxTokens,
    budgetClampedMaxTokens: clampedMaxTokens,
    ...(clampedControl !== undefined ? { thinkingControl: clampedControl } : {}),
    ...(effectiveThinking !== undefined ? { thinking: effectiveThinking } : {}),
    ...(request.appliedBudget
      ? {
          appliedBudget: {
            ...request.appliedBudget,
            maxOutputTokens: clampedMaxTokens,
            ...(effectiveThinking !== undefined ? { thinking: effectiveThinking } : {}),
          },
        }
      : {}),
  };
}

/**
 * 将第二层物理 `clampedMaxTokens` 直接写入待发送 HTTP JSON 请求体，
 * 覆盖多跳 tool call 与并发扣费下余额实时变化后的输出上限与思考预算。
 */
function patchBodyForBudgetClamp(body: Record<string, unknown>, clampedMaxTokens: number, endpoint: string): void {
  const clampNumber = (current: unknown): number =>
    typeof current === "number" && Number.isFinite(current) && current > 0
      ? Math.min(current, clampedMaxTokens)
      : clampedMaxTokens;

  if (endpoint.endsWith("/responses")) {
    body.max_output_tokens = clampNumber(body.max_output_tokens);
    if (clampedMaxTokens < LOW_QUOTA_THINKING_DISABLE_THRESHOLD && body.reasoning && typeof body.reasoning === "object") {
      delete body.reasoning;
    }
    return;
  }

  if (endpoint.includes(":generateContent") || endpoint.includes(":streamGenerateContent")) {
    const config = (body.generationConfig && typeof body.generationConfig === "object" && !Array.isArray(body.generationConfig))
      ? (body.generationConfig as Record<string, unknown>)
      : {};
    config.maxOutputTokens = clampNumber(config.maxOutputTokens);
    if (clampedMaxTokens < LOW_QUOTA_THINKING_DISABLE_THRESHOLD && config.thinkingConfig && typeof config.thinkingConfig === "object") {
      const thinkingConfig = config.thinkingConfig as Record<string, unknown>;
      if (typeof thinkingConfig.thinkingBudget === "number") {
        thinkingConfig.thinkingBudget = 0;
      } else {
        delete config.thinkingConfig;
      }
    }
    body.generationConfig = config;
    return;
  }

  if (endpoint.endsWith("/messages")) {
    const nextMax = clampNumber(body.max_tokens);
    body.max_tokens = nextMax;
    if (body.thinking && typeof body.thinking === "object" && !Array.isArray(body.thinking)) {
      const thinking = body.thinking as Record<string, unknown>;
      if (thinking.type === "enabled") {
        if (nextMax < LOW_QUOTA_THINKING_DISABLE_THRESHOLD || nextMax <= 1_024) {
          delete body.thinking;
        } else if (typeof thinking.budget_tokens === "number") {
          thinking.budget_tokens = Math.max(1_024, Math.min(thinking.budget_tokens, nextMax - 1_024));
        }
      }
    }
    return;
  }

  if (typeof body.max_completion_tokens === "number") {
    body.max_completion_tokens = clampNumber(body.max_completion_tokens);
  } else {
    body.max_tokens = clampNumber(body.max_tokens);
  }
  if (clampedMaxTokens < LOW_QUOTA_THINKING_DISABLE_THRESHOLD) {
    if (body.thinking && typeof body.thinking === "object") {
      body.thinking = { type: "disabled" };
    }
    if (typeof body.enable_thinking === "boolean") {
      body.enable_thinking = false;
    }
    if (typeof body.reasoning_effort === "string") {
      delete body.reasoning_effort;
    }
  }
}

const RESERVE_STEP_MAX_MICRO_CNY = 200;
const RESERVE_CHECK_INTERVAL_MS = 500;

interface StreamReserveTracker {
  lastReserved: number;
  knownCeiling: number;
  stepMicroCny: number;
  lastCheckAtMs: number;
}

function createReserveTracker(billing: WebsiteBilling, userId: string, initialReserved: number): StreamReserveTracker {
  const remaining = Math.max(0, Math.min(money(billing.view(userId).availableCny), billing.globalAvailable()));
  return {
    lastReserved: initialReserved,
    knownCeiling: initialReserved + remaining,
    stepMicroCny: Math.max(1, Math.min(RESERVE_STEP_MAX_MICRO_CNY, Math.floor(remaining / 4))),
    lastCheckAtMs: Date.now(),
  };
}

function refreshReserveTracker(
  tracker: StreamReserveTracker,
  billing: WebsiteBilling,
  userId: string,
  estimatedTotal: number,
  nowMs: number,
): void {
  tracker.lastReserved = estimatedTotal;
  tracker.lastCheckAtMs = nowMs;
  const remaining = Math.max(0, Math.min(money(billing.view(userId).availableCny), billing.globalAvailable()));
  tracker.knownCeiling = estimatedTotal + remaining;
  tracker.stepMicroCny = Math.max(1, Math.min(RESERVE_STEP_MAX_MICRO_CNY, Math.floor(remaining / 4)));
}

function shouldFlushReserve(
  tracker: StreamReserveTracker,
  estimatedTotal: number,
  nowMs: number,
  allowPersonalOverrun = false,
): boolean {
  if (estimatedTotal <= tracker.lastReserved) return false;
  if (nowMs - tracker.lastCheckAtMs >= RESERVE_CHECK_INTERVAL_MS) return true;
  if (allowPersonalOverrun && estimatedTotal > tracker.knownCeiling) {
    // 宽松模式允许单次任务在个人余额归零后继续，避免超额后每个 chunk 都触发 BEGIN IMMEDIATE；
    // 全站预算保护继续由上方 500ms 间隔兜底。
    return false;
  }
  return (
    estimatedTotal > tracker.knownCeiling
    || estimatedTotal - tracker.lastReserved >= tracker.stepMicroCny
  );
}

/** Every physical request, including retries and background work, enters this boundary. */
export class WebsiteMeter {
  constructor(private readonly billing: WebsiteBilling, private readonly userId: string,
    private readonly validate: (profile: ProviderProfile) => AbortSignal,
    private readonly platform?: { model: string; prices: WebsitePrices },
    private readonly access?: (profile: ProviderProfile, model: string) => { source: Funding; prices?: WebsitePrices; authorizationChannel: "api_key" | "chatgpt_plan" | "codex_subscription" },
    private readonly validateExternal?: (provider: string, version: number) => AbortSignal) {}

  provider(provider: ModelProvider, profile: ProviderProfile): ModelProvider {
    const meter = this;
    async function* stream(request: ModelProviderRequest): AsyncIterable<ModelProviderStreamEvent> {
      const lifetime = meter.validate(profile);
      const source = meter.source(profile);
      const category = classifyQuotaCategory(request.context?.purpose, request.responseFormat?.type);
      const access = meter.access?.(profile, request.model);
      const initialPrices = access?.prices ?? (source === "platform" ? meter.platform?.prices : undefined);
      const defaultModelMaxOutput = resolveModelBudgetLimits({
        providerId: profile.providerId,
        baseUrl: profile.baseUrl,
        model: request.model,
      }).maxOutputTokens;
      const requestedMax = request.appliedBudget?.maxOutputTokens ?? request.maxTokens;
      const effectiveCap = requestedMax ?? defaultModelMaxOutput;

      // 事前计算物理 max_tokens 封顶（仅 foreground_stream 在严格模式下触发）
      let effectiveRequest = request;
      let precomputedClamp: number | undefined;
      if (source === "platform" && initialPrices && category === "foreground_stream" && !meter.billing.config().allowOverrunLastTask) {
        try {
          const cfg = meter.billing.config();
          const frozenPreview = freezePrice({ providerId: profile.providerId, baseUrl: profile.baseUrl, model: request.model }, initialPrices);
          const estInput = estimateBillingInputTokens(request);
          const estInputCost = priceUsage({ inputTokens: estInput, outputTokens: 0 }, frozenPreview.prices)?.microCny ?? 0;
          const userAvail = money(meter.billing.view(meter.userId).availableCny);
          const globalAvail = meter.billing.globalAvailable();
          const effectiveAvail = cfg.enabled ? Math.min(userAvail, globalAvail) : 0;
          if (effectiveAvail > estInputCost) {
            const tMax = maxAffordableOutputTokens(effectiveAvail - estInputCost, frozenPreview.prices, estInput);
            if (tMax >= 256 && tMax < effectiveCap) {
              precomputedClamp = tMax;
              effectiveRequest = applyBudgetClamp(request, tMax);
            }
          }
        } catch {
          // 无效或未生效的价格由 start() 统一校验并记录 local_rejected 审计事件。
        }
      }

      if (provider.physicalRequestsInstrumented) {
        const estimates = new Map<string, { price?: FrozenPrice; supplierPrice?: FrozenPrice; inputCost: number; estimatedInputTokens: number; plan?: AdmissionPlan; reserveTracker?: StreamReserveTracker }>();
        let latestClampedMaxTokens: number | undefined;
        const observed = observeModelProvider(provider, {
          start(record, { request: observedRequest, patchBody }) {
            let recorded = false;
            try {
            meter.validate(profile);
            const startAccess = meter.access?.(profile, record.requestedModel);
            const official = meter.access ? officialDeepSeekPrices(profile.baseUrl, record.requestedModel, record.createdAt) : undefined;
            const prices = startAccess?.prices ?? (source === "platform" ? meter.platform?.prices : official);
            if (source === "platform" && (!prices || (!startAccess && record.requestedModel !== meter.platform?.model))) throw new ModelProviderHttpError("平台模型或价格配置不可用。", 402, "platform_model_unavailable");
            const price = prices ? freezePrice({ providerId: profile.providerId, baseUrl: profile.baseUrl, model: record.requestedModel }, prices, record.createdAt) : undefined;
            const supplierPrice = official ? freezePrice({ providerId: profile.providerId, baseUrl: profile.baseUrl, model: record.requestedModel }, official, record.createdAt) : price;
            const estimatedInputTokens = estimateBillingInputTokens(observedRequest);
            const inputCost = price ? priceUsage({ inputTokens: estimatedInputTokens, outputTokens: 0 }, price.prices)?.microCny ?? 0 : 0;
            const expectedOutputTokens = estimateExpectedOutputTokens(category, estimatedInputTokens, effectiveCap);
            const estimatedOutputCost = price ? priceEstimatedOutput(expectedOutputTokens, price.prices, estimatedInputTokens)?.microCny ?? 0 : 0;
            recorded = true;
            const fundingSource = startAccess?.authorizationChannel && startAccess.authorizationChannel !== "api_key" ? "subscription" : source;
            const plan = meter.billing.startPhysical(meter.userId, { connectionId: profile.id, connectionVersion: profile.configurationVersion,
              providerId: profile.providerId, authorizationChannel: startAccess?.authorizationChannel ?? "api_key", fundingSource, price, supplierPrice }, record, inputCost, {
              category,
              estimatedInputTokens,
              estimatedOutputCost,
              requestedMaxTokens: effectiveCap,
            });
            if (plan.clampedMaxTokens !== undefined) {
              latestClampedMaxTokens = plan.clampedMaxTokens;
              patchBody?.((mutableBody) => patchBodyForBudgetClamp(mutableBody, plan.clampedMaxTokens!, record.endpoint));
            }
            const reserveTracker = fundingSource === "platform" && price
              ? createReserveTracker(meter.billing, meter.userId, inputCost)
              : undefined;
            estimates.set(record.physicalRequestId, { price, supplierPrice, inputCost, estimatedInputTokens, plan, reserveTracker });
            } catch (error) {
              if (!recorded) {
                const reasonCode = error instanceof ModelProviderHttpError
                  ? (error.code ?? `local_http_${error.status}`)
                  : error instanceof WebsiteError
                    ? error.code
                    : "local_rejected";
                const reasonDetail = (error instanceof ModelProviderHttpError || error instanceof WebsiteError)
                  ? sanitizeSensitiveText(error.message, 120)
                  : undefined;
                meter.billing.rejectPhysical(meter.userId, { connectionId: profile.id, connectionVersion: profile.configurationVersion,
                  providerId: profile.providerId, authorizationChannel: profile.providerId === "openai-codex-subscription" ? "codex_subscription" : profile.providerId === "openai-chatgpt-plan" ? "chatgpt_plan" : "api_key",
                  fundingSource: ["openai-codex-subscription", "openai-chatgpt-plan"].includes(profile.providerId) ? "subscription" : source }, { ...record, reasonCode, ...(reasonDetail ? { reasonDetail } : {}) });
              }
              throw error;
            }
          },
          update(record) {
            const entry = estimates.get(record.physicalRequestId);
            const amount = record.usageFinal && record.usage && entry?.price ? priceUsage(record.usage, entry.price.prices) : undefined;
            const supplierAmount = record.usageFinal && record.usage && entry?.supplierPrice ? priceUsage(record.usage, entry.supplierPrice.prices) : undefined;
            const estOutputCost = entry?.price ? priceEstimatedOutput(Math.ceil(record.outputTokenEstimate), entry.price.prices, entry.estimatedInputTokens)?.microCny ?? 0 : 0;
            const estimatedTotal = (entry?.inputCost ?? 0) + estOutputCost;
            meter.billing.updatePhysical(record, amount, supplierAmount, estimatedTotal);
            if (record.status === "started" && !record.usageFinal && entry?.price && entry.reserveTracker) {
              const nowMs = Date.now();
              const allowPersonalOverrun = entry.plan?.allowPersonalOverrun ?? false;
              if (shouldFlushReserve(entry.reserveTracker, estimatedTotal, nowMs, allowPersonalOverrun)) {
                meter.billing.reservePhysical(record, estimatedTotal, allowPersonalOverrun);
                refreshReserveTracker(entry.reserveTracker, meter.billing, meter.userId, estimatedTotal, nowMs);
              }
            }
          },
        });
        const controller = new AbortController();
        const signal = AbortSignal.any([lifetime, controller.signal, ...(effectiveRequest.signal ? [effectiveRequest.signal] : [])]);
        let completed = false;
        let failed = false;
        let streamIterator: AsyncIterator<ModelProviderStreamEvent> | undefined;
        try {
          if (observed.completeStream) {
            streamIterator = observed.completeStream({ ...effectiveRequest, signal })[Symbol.asyncIterator]();
            while (true) {
              const step = await streamIterator.next();
              if (step.done) break;
              const event = step.value;
              if (event.type === "done" && (precomputedClamp !== undefined || latestClampedMaxTokens !== undefined) && event.finishReason === "length") {
                yield { ...event, budgetStopped: true };
              } else {
                yield event;
              }
            }
          } else {
            const result = await observed.complete({ ...effectiveRequest, signal });
            if (result.reasoning) yield { type: "reasoning", text: result.reasoning };
            yield { type: "delta", text: result.content };
            yield {
              type: "done",
              model: result.model,
              usage: result.usage,
              finishReason: result.finishReason,
              ...((precomputedClamp !== undefined || latestClampedMaxTokens !== undefined) && result.finishReason === "length" ? { budgetStopped: true } : {}),
            };
          }
          completed = true;
        } catch (error) {
          failed = true;
          throw error;
        } finally {
          // 显式手动推进异步迭代器，确保消费方提前 break 时先以 user_cancel 中止信号，再关闭底层流（避免 for-await 先 unwind 导致 signal.aborted 为 false）。
          if (!completed) {
            if (failed) controller.abort();
            else controller.abort(createAbortReason("user_cancel", "meter stream closed"));
          }
          if (!completed && streamIterator?.return) {
            try { await streamIterator.return(); } catch { /* ignore cleanup error */ }
          }
        }
        return;
      }

      // Controlled in-memory providers have no HTTP transport. Apply the same 3-category budget admission & clamp!
      const price = initialPrices;
      if (source === "platform" && (!price || (!access && request.model !== meter.platform?.model))) throw new ModelProviderHttpError("平台模型或价格配置不可用。", 402, "platform_model_unavailable");
      const inputTokens = estimateBillingInputTokens(request);
      const inputCost = price ? priceUsage({ inputTokens, outputTokens: 0 }, price)?.microCny ?? 0 : 0;
      const expectedOutputTokens = estimateExpectedOutputTokens(category, inputTokens, effectiveCap);
      const estimatedOutputCost = price ? priceEstimatedOutput(expectedOutputTokens, price, inputTokens)?.microCny ?? 0 : 0;
      const plan = meter.billing.planAdmission({
        userId: meter.userId,
        source,
        model: request.model,
        category,
        inputCost,
        estimatedInputTokens: inputTokens,
        estimatedOutputCost,
        requestedMaxTokens: effectiveCap,
        price,
      });
      const id = plan.id;
      const inMemoryReserveTracker = source === "platform" && price
        ? createReserveTracker(meter.billing, meter.userId, inputCost)
        : undefined;
      const effectiveInMemoryRequest: ModelProviderRequest = plan.clampedMaxTokens !== undefined
        ? applyBudgetClamp(request, plan.clampedMaxTokens)
        : request;
      const controller = new AbortController();
      const signal = AbortSignal.any([lifetime, controller.signal, ...(effectiveInMemoryRequest.signal ? [effectiveInMemoryRequest.signal] : [])]);
      let actual: number | undefined;
      let settleEstimated = false;
      let outputEstimate = 0;
      let searches = 0;
      let received = false;
      let dispatched = false;
      let completed = false;
      let failed = false;
      let inMemoryIterator: AsyncIterator<ModelProviderStreamEvent> | undefined;
      const searchIds = new Set<string>();
      try {
        if (signal.aborted) {
          actual = 0;
          signal.throwIfAborted();
        }
        dispatched = true;
        const events: AsyncIterable<ModelProviderStreamEvent> = provider.completeStream ? provider.completeStream({ ...effectiveInMemoryRequest, signal }) : (async function* () {
          const result = await provider.complete({ ...effectiveInMemoryRequest, signal });
          if (result.reasoning) yield { type: "reasoning" as const, text: result.reasoning };
          yield { type: "delta" as const, text: result.content };
          yield { type: "done" as const, model: result.model, usage: result.usage, finishReason: result.finishReason };
        })();
        inMemoryIterator = events[Symbol.asyncIterator]();
        while (true) {
          const step = await inMemoryIterator.next();
          if (step.done) break;
          const event = step.value;
          received = true;
          signal.throwIfAborted();
          if (event.type === "delta" || event.type === "reasoning") outputEstimate += estimatePromptTokenUnits(event.text);
          if (event.type === "search_call" || event.type === "native_web_search") {
            if (!searchIds.has(event.call.id)) { searchIds.add(event.call.id); searches += 1; }
          }
          if (event.type === "done") {
            searches = Math.max(searches, event.searchUsage?.searchRequests ?? 0);
            const tokens = price && event.usage ? usageCost(event.usage, price) : undefined;
            actual = source === "personal" ? undefined : tokens;
            // Settle before the successful terminal event becomes visible to callers.
            meter.billing.settle(id, actual);
            yield (plan.clampedMaxTokens !== undefined && event.finishReason === "length")
              ? { ...event, budgetStopped: true }
              : event;
          } else {
            if (price && inMemoryReserveTracker) {
              const outputCost = priceEstimatedOutput(Math.ceil(outputEstimate), price, inputTokens)?.microCny ?? 0;
              const estimatedTotal = inputCost + outputCost;
              const nowMs = Date.now();
              if (shouldFlushReserve(inMemoryReserveTracker, estimatedTotal, nowMs, plan.allowPersonalOverrun)) {
                meter.billing.reserve(id, estimatedTotal, plan.allowPersonalOverrun);
                refreshReserveTracker(inMemoryReserveTracker, meter.billing, meter.userId, estimatedTotal, nowMs);
              }
            }
            yield event;
          }
        }
        completed = true;
      } catch (error) {
        failed = true;
        const abortReason = extractAbortReason(error) ?? extractAbortReason(signal.reason) ?? extractAbortReason(effectiveInMemoryRequest.signal?.reason);
        if (error instanceof ModelProviderHttpError && error.code === "budget_stopped") {
          const outputCost = price ? priceEstimatedOutput(Math.ceil(outputEstimate), price, inputTokens)?.microCny ?? 0 : 0;
          actual = inputCost + outputCost;
          settleEstimated = source !== "personal";
        } else if (!received && error instanceof ModelProviderHttpError && [400, 401, 402, 403, 404, 413, 422, 429, 451].includes(error.status)) {
          actual = 0;
        } else if (!dispatched) {
          actual = 0;
        } else if (abortReason?.code === "user_cancel" || abortReason?.code === "idle_timeout") {
          const outputCost = price ? priceEstimatedOutput(Math.ceil(outputEstimate), price, inputTokens)?.microCny ?? 0 : 0;
          actual = source === "personal" ? 0 : inputCost + outputCost;
          settleEstimated = source !== "personal";
        }
        throw error;
      } finally {
        if (!completed) {
          if (failed) controller.abort();
          else controller.abort(createAbortReason("user_cancel", "meter stream closed"));
        }
        if (!completed && inMemoryIterator?.return) {
          try { await inMemoryIterator.return(); } catch { /* ignore cleanup error */ }
        }
        meter.billing.settle(id, actual, undefined, undefined, settleEstimated ? { estimated: true } : undefined);
      }
    }
    return new Proxy(provider, { get(target, property) {
      if (["generateGroundedResearch", "agentChat"].includes(String(property)) && typeof Reflect.get(target, property) === "function") return async (...args: any[]) => {
        const request: ModelProviderRequest = property === "agentChat" ? args[2]?.request ?? { prompt: "", model: args[2]?.model ?? profile.model } : args[0];
        let result: any;
        const adapter: ModelProvider = { name: target.name, physicalRequestsInstrumented: target.physicalRequestsInstrumented,
          async complete(input) {
            result = property === "agentChat" ? await Reflect.get(target, property).call(target, args[0], args[1], { ...args[2], request: input, signal: input.signal })
              : await Reflect.get(target, property).call(target, { ...args[0], ...input });
            return { content: result.content ?? result.message?.content ?? "", model: result.model ?? input.model, usage: result.usage, finishReason: result.finishReason };
          } };
        await meter.provider(adapter, profile).complete(request); return result;
      };
      if (property === "completeStream") return stream;
      if (property === "complete") return async (request: ModelProviderRequest): Promise<ModelProviderResponse> => {
        const result: ModelProviderResponse = { content: "", model: request.model };
        for await (const event of stream(request)) {
          if (event.type === "delta") result.content += event.text;
          if (event.type === "reasoning") result.reasoning = (result.reasoning ?? "") + event.text;
          if (event.type === "done") Object.assign(result, { model: event.model, usage: event.usage, finishReason: event.finishReason });
        }
        return result;
      };
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    } });
  }

  transport(profile: ProviderProfile, taskId: string, fetchImpl: typeof fetch): typeof fetch {
    return async (input, init) => {
      let response: Response | undefined;
      const adapter: ModelProvider = { name: profile.providerId, physicalRequestsInstrumented: true, complete: async request => {
        const upstream = await instrumentModelFetch(fetchImpl)(input, { ...init, signal: request.signal });
        const bytes = await upstream.arrayBuffer();
        response = new Response(bytes, { status: upstream.status, headers: upstream.headers });
        return { content: "", model: request.model };
      } };
      await this.provider(adapter, profile).complete({ model: profile.model, prompt: "", signal: init?.signal ?? undefined, context: { workflowRunId: taskId, purpose: "connection_test" } });
      return response!;
    };
  }

  search(profile: ProviderProfile | undefined, fetchImpl: typeof fetch = fetch, context?: { provider: string; taskId: string; connectionVersion?: number }): typeof fetch {
    return async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (context && context.provider !== "deepseek") {
        const lifetime = this.validateExternal?.(context.provider, context.connectionVersion ?? 0) ?? (profile ? this.validate(profile) : undefined);
        if (!lifetime) throw new ModelProviderHttpError("搜索连接不可用。", 403);
        const endpoints: Record<string, string> = { tavily: "https://api.tavily.com/search", exa: "https://api.exa.ai/search", bocha: "https://api.bocha.cn/v1/web-search", brave: "https://api.search.brave.com/res/v1/web/search" };
        if (url.origin + url.pathname !== endpoints[context.provider]) throw new ModelProviderHttpError("搜索服务地址与已选连接不匹配。", 400);
        const record: PhysicalRequestRecord = { physicalRequestId: randomUUID(), requestedModel: `${context.provider}-search`, endpoint: url.origin + url.pathname,
          createdAt: new Date().toISOString(), status: "started", outputTokenEstimate: 0, workflowRunId: context.taskId, purpose: "external_search" };
        this.billing.startPhysical(this.userId, { connectionId: `external:${context.provider}`, connectionVersion: context.connectionVersion ?? 0,
          providerId: context.provider, authorizationChannel: "api_key", fundingSource: "personal" }, record, 0);
        try {
          const response = await fetchImpl(input, { ...init, signal: AbortSignal.any([lifetime, ...(init?.signal ? [init.signal] : [])]) });
          record.httpStatus = response.status; record.providerRequestId = response.headers.get("x-request-id") ?? undefined;
          const bytes = await response.arrayBuffer(); record.status = response.ok ? "completed" : "unknown";
          return new Response(bytes, { status: response.status, headers: response.headers });
        } finally { if (record.status === "started") record.status = "unknown"; record.completedAt = new Date().toISOString(); this.billing.updatePhysical(record); }
      }
      if (!profile) throw new ModelProviderHttpError("搜索模型连接不可用。", 403);
      const lifetime = this.validate(profile);
      if (url.origin !== "https://api.deepseek.com" || !["/v1/tools/search", "/v1/tools/fetch"].includes(url.pathname)) throw new ModelProviderHttpError("此计量通道只支持官方 DeepSeek Search/Fetch。", 400);
      const source = this.source(profile);
      const access = this.access?.(profile, profile.model);
      const createdAt = new Date().toISOString(), model = url.pathname.endsWith("/fetch") ? "deepseek-fetch" : "deepseek-search";
      const official = this.access ? officialDeepSeekPrices(profile.baseUrl, profile.model, createdAt) : undefined;
      const prices = access?.prices ?? this.platform?.prices ?? official;
      if (source === "platform" && !prices) throw new ModelProviderHttpError("搜索价格未配置。", 402);
      const identity = { providerId: "deepseek", baseUrl: url.origin, model };
      const price = prices ? freezePrice(identity, prices, createdAt) : undefined;
      const supplierPrice = official ? freezePrice(identity, official, createdAt) : price;
      const record: PhysicalRequestRecord = { physicalRequestId: randomUUID(), requestedModel: model, endpoint: url.origin + url.pathname,
        createdAt, status: "started", outputTokenEstimate: 0, purpose: model, workflowRunId: context?.taskId };
      this.billing.startPhysical(this.userId, { connectionId: profile.id, connectionVersion: profile.configurationVersion,
        providerId: "deepseek", authorizationChannel: "api_key", fundingSource: source, price, supplierPrice }, record, price ? searchAmount(price.prices).microCny : 0);
      let amount: ReturnType<typeof searchAmount> | undefined, supplierAmount: ReturnType<typeof searchAmount> | undefined;
      try {
        const response = await fetchImpl(input, { ...init, signal: AbortSignal.any([lifetime, ...(init?.signal ? [init.signal] : [])]) });
        record.httpStatus = response.status; record.providerRequestId = response.headers.get("x-request-id") ?? undefined;
        // Consume while the owner lifetime is still attached, including cancellation/deletion.
        const bytes = await response.arrayBuffer();
        record.status = response.ok ? "completed" : "rejected";
        record.usage = { inputTokens: 0, outputTokens: 0, toolRequests: { [model]: response.ok ? 1 : 0 } }; record.usageFinal = true;
        if (response.ok) { amount = price ? searchAmount(price.prices) : undefined; supplierAmount = supplierPrice ? searchAmount(supplierPrice.prices) : undefined; }
        return new Response(bytes, { status: response.status, headers: response.headers });
      } finally { record.completedAt = new Date().toISOString(); if (record.status === "started") record.status = "unknown"; this.billing.updatePhysical(record, amount, supplierAmount); }
    };
  }
  private source(profile: ProviderProfile): Funding {
    if (this.access) return this.access(profile, profile.model).source;
    if (profile.id === "website-platform") return "platform";
    if (profile.id === "website-personal") return "personal";
    throw new ModelProviderHttpError("网站模型连接不可用。", 403);
  }
}
