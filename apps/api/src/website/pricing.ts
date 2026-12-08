import { createHash } from "node:crypto";
import type { ProviderUsage } from "@clew/model-gateway";
import { WebsiteError } from "./accounts.js";

const invalidPrice = (message: string) => new WebsiteError(400, "invalid_price", message);

export interface WebsitePriceTier {
  /** 单次请求输入 token 严格大于此阈值时生效（如 128000 / 200000）。 */
  aboveInputTokens: number;
  input: number | string;
  cachedInput: number | string;
  output: number | string;
}

export interface WebsitePrices {
  /** Original-currency price per million tokens; strings preserve exact decimal prices. */
  input: number | string;
  cachedInput: number | string;
  output: number | string;
  /** Independent search/fetch price per successful request. Never a native model tool surcharge. */
  search: number | string;
  cacheWrite?: number | string;
  cacheWrite5m?: number | string;
  cacheWrite1h?: number | string;
  tools?: Record<string, number | string>;
  currency?: string;
  cnyPerUnit?: number | string;
  effectiveFrom?: string;
  /** 可选超长上下文阶梯价，按 aboveInputTokens 升序匹配最高满足档。 */
  tiers?: WebsitePriceTier[];
  schedule?: { kind: "deepseek"; holidays?: string[]; workdays?: string[]; years?: number[] };
}
export interface FrozenPrice {
  id: string;
  providerId: string;
  baseUrl: string;
  model: string;
  capturedAt: string;
  period: "fixed" | "peak" | "off_peak";
  prices: WebsitePrices;
}
type Decimal = { n: bigint; scale: number };
function decimal(value: string | number): Decimal {
  const text = String(value);
  const match = /^(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(text);
  if ((typeof value !== "string" && typeof value !== "number") || !match || !Number.isFinite(Number(text))) throw invalidPrice("Price must be a finite non-negative decimal");
  const fraction = match[2] ?? "", exponent = Number(match[3] ?? 0);
  if (!Number.isSafeInteger(exponent) || exponent < -324 || exponent > 308) throw invalidPrice("Price exponent exceeds numeric precision");
  const scale = fraction.length - exponent;
  return { n: BigInt(match[1] + fraction) * (scale < 0 ? 10n ** BigInt(-scale) : 1n), scale: Math.max(0, scale) };
}
function add(a: Decimal, b: Decimal): Decimal {
  const scale = Math.max(a.scale, b.scale);
  return { n: a.n * 10n ** BigInt(scale - a.scale) + b.n * 10n ** BigInt(scale - b.scale), scale };
}
function multiply(a: Decimal, b: Decimal): Decimal { return { n: a.n * b.n, scale: a.scale + b.scale }; }
function format(value: Decimal): string {
  const digits = value.n.toString().padStart(value.scale + 1, "0");
  return value.scale ? `${digits.slice(0, -value.scale)}.${digits.slice(-value.scale)}`.replace(/\.?0+$/, "") : digits;
}
export function isIsoDateList(dates: unknown): dates is string[] {
  return (
    Array.isArray(dates) &&
    dates.every(
      (date) =>
        typeof date === "string" &&
        /^\d{4}-\d{2}-\d{2}$/.test(date) &&
        Number.isFinite(Date.parse(date)) &&
        new Date(date).toISOString().slice(0, 10) === date,
    )
  );
}
export function validatePrices(prices: WebsitePrices): void {
  if (!prices || typeof prices !== "object" || Array.isArray(prices)) throw invalidPrice("Model price is required");
  for (const key of ["input", "cachedInput", "output", "search"] as const) if (prices[key] === undefined) throw invalidPrice(`Missing price: ${key}`);
  if (prices.tools !== undefined && (!prices.tools || typeof prices.tools !== "object" || Array.isArray(prices.tools))) throw invalidPrice("Tool prices must be an object");
  if (prices.currency !== undefined && (typeof prices.currency !== "string" || !/^[A-Z]{3}$/.test(prices.currency))) throw invalidPrice("Currency must be a three-letter code");
  if (prices.effectiveFrom !== undefined && (typeof prices.effectiveFrom !== "string" || !Number.isFinite(Date.parse(prices.effectiveFrom)))) throw invalidPrice("Price effective time must be valid");
  if (prices.tiers !== undefined) {
    if (!Array.isArray(prices.tiers)) throw invalidPrice("Price tiers must be an array");
    for (const tier of prices.tiers) {
      if (!tier || typeof tier !== "object" || !Number.isSafeInteger(tier.aboveInputTokens) || tier.aboveInputTokens <= 0) {
        throw invalidPrice("Price tier threshold must be a positive integer");
      }
      decimal(tier.input);
      decimal(tier.cachedInput);
      decimal(tier.output);
    }
  }
  if (
    prices.schedule !== undefined &&
    (!prices.schedule ||
      typeof prices.schedule !== "object" ||
      prices.schedule.kind !== "deepseek" ||
      (prices.schedule.years !== undefined && (
        !Array.isArray(prices.schedule.years) ||
        prices.schedule.years.length === 0 ||
        !prices.schedule.years.every(Number.isSafeInteger)
      )) ||
      (prices.schedule.holidays !== undefined && !isIsoDateList(prices.schedule.holidays)) ||
      (prices.schedule.workdays !== undefined && !isIsoDateList(prices.schedule.workdays)))
  ) {
    throw invalidPrice("DeepSeek price calendar is invalid");
  }
  for (const value of [prices.input, prices.cachedInput, prices.output, prices.search, prices.cacheWrite, prices.cacheWrite5m, prices.cacheWrite1h, ...Object.values(prices.tools ?? {})]) if (value !== undefined) decimal(value);
  if (prices.currency && prices.currency !== "CNY" && prices.cnyPerUnit === undefined) throw invalidPrice("Non-CNY prices require an explicit exchange rate");
  if (prices.cnyPerUnit !== undefined && decimal(prices.cnyPerUnit).n === 0n) throw invalidPrice("Exchange rate must be positive");
}
export function freezePrice(identity: { providerId: string; baseUrl: string; model: string }, prices: WebsitePrices, at = new Date().toISOString()): FrozenPrice {
  validatePrices(prices);
  if (prices.effectiveFrom && Date.parse(at) < Date.parse(prices.effectiveFrom)) throw invalidPrice("Price is not effective yet");
  const fixed = structuredClone(prices);
  let period: FrozenPrice["period"] = "fixed";
  if (prices.schedule) {
    const local = new Date(new Date(at).getTime() + 8 * 3600_000);
    const day = local.getUTCDay(), hour = local.getUTCHours();
    const isWeekday = day >= 1 && day <= 5;
    const peak = isWeekday && ((hour >= 9 && hour < 12) || (hour >= 14 && hour < 18));
    period = peak ? "peak" : "off_peak";
    fixed.schedule = { kind: "deepseek" };
    if (!peak) {
      for (const key of ["input", "cachedInput", "output"] as const) fixed[key] = format(multiply(decimal(fixed[key]), decimal("0.5")));
      if (fixed.tiers) {
        for (const tier of fixed.tiers) {
          tier.input = format(multiply(decimal(tier.input), decimal("0.5")));
          tier.cachedInput = format(multiply(decimal(tier.cachedInput), decimal("0.5")));
          tier.output = format(multiply(decimal(tier.output), decimal("0.5")));
        }
      }
    }
  }
  const baseUrl = new URL(identity.baseUrl); baseUrl.search = ""; baseUrl.hash = "";
  const normalized = { ...identity, baseUrl: baseUrl.href, period, prices: fixed };
  return { ...normalized, id: createHash("sha256").update(JSON.stringify(normalized)).digest("hex"), capturedAt: at };
}

function resolveTieredUnits(inputTokens: number, price: WebsitePrices): { input: number | string; cachedInput: number | string; output: number | string; tierAboveInputTokens?: number } {
  if (!price.tiers?.length) return { input: price.input, cachedInput: price.cachedInput, output: price.output };
  const matched = [...price.tiers]
    .sort((a, b) => b.aboveInputTokens - a.aboveInputTokens)
    .find((tier) => inputTokens > tier.aboveInputTokens);
  if (!matched) return { input: price.input, cachedInput: price.cachedInput, output: price.output };
  return { input: matched.input, cachedInput: matched.cachedInput, output: matched.output, tierAboveInputTokens: matched.aboveInputTokens };
}

/**
 * 精确反算剩余微元余额最多可购买的输出 token 数量（严格使用 BigInt 十进制算术，无浮点漂移）。
 * 1 token 成本（微元） = outputPerMillion * cnyPerUnit。
 */
export function maxAffordableOutputTokens(availableMicroCny: number, price: WebsitePrices, estimatedInputTokens = 0): number {
  if (!Number.isFinite(availableMicroCny) || availableMicroCny <= 0) return 0;
  const units = resolveTieredUnits(estimatedInputTokens, price);
  const rate = multiply(decimal(units.output), decimal(price.cnyPerUnit ?? 1));
  if (rate.n === 0n) return Number.MAX_SAFE_INTEGER;
  const tokens = (BigInt(Math.floor(availableMicroCny)) * (10n ** BigInt(rate.scale))) / rate.n;
  return tokens > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(tokens);
}

export interface UsagePricingBreakdownLine {
  label: string;
  quantity: number;
  unitLabel: string;
  unitPrice: string;
  currency: string;
  subtotalCny: string;
}

export interface UsagePricingBreakdown {
  currency: string;
  cnyPerUnit: string;
  tierAboveInputTokens?: number;
  lines: UsagePricingBreakdownLine[];
  totalCny: string;
  microCny: number;
}

export interface UsageAmount { original: string; currency: string; cny: string; microCny: number; roundingCny: string; estimated?: boolean }

export function amountFromMicroCny(microCny: number, estimated = false): UsageAmount {
  const safe = Number.isSafeInteger(microCny) && microCny >= 0 ? microCny : Math.max(0, Math.round(microCny));
  const cny = format({ n: BigInt(safe), scale: 6 });
  return {
    original: cny,
    currency: "CNY",
    cny,
    microCny: safe,
    roundingCny: "0",
    ...(estimated ? { estimated: true } : {}),
  };
}

export function priceEstimatedOutput(
  outputTokens: number,
  price: WebsitePrices,
  estimatedInputTokens = 0,
): UsageAmount | undefined {
  if (!Number.isSafeInteger(outputTokens) || outputTokens < 0) return undefined;
  const units = resolveTieredUnits(Math.max(0, estimatedInputTokens), price);
  const amount = outputTokens === 0
    ? { n: 0n, scale: 0 }
    : multiply(decimal(outputTokens), { ...decimal(units.output), scale: decimal(units.output).scale + 6 });
  return convertAmount(amount, price);
}

export function priceUsage(usage: ProviderUsage, price: WebsitePrices): UsageAmount | undefined {
  if (usage.inputTokens === undefined || usage.outputTokens === undefined) return undefined;
  const counts = [usage.inputTokens, usage.outputTokens, usage.inputCacheHitTokens ?? 0, usage.inputCacheWriteTokens ?? 0, usage.inputCacheWrite5mTokens ?? 0, usage.inputCacheWrite1hTokens ?? 0, ...Object.values(usage.toolRequests ?? {})];
  if (counts.some(n => !Number.isSafeInteger(n) || n < 0)) return undefined;
  const hit = usage.inputCacheHitTokens ?? 0, write = usage.inputCacheWriteTokens ?? 0;
  if (hit + write > usage.inputTokens) return undefined;
  const units = resolveTieredUnits(usage.inputTokens, price);
  let amount: Decimal = { n: 0n, scale: 0 };
  const tokens = (quantity: number, unit: string | number | undefined) => {
    if (!quantity) return true;
    if (unit === undefined) return false;
    amount = add(amount, multiply(decimal(quantity), { ...decimal(unit), scale: decimal(unit).scale + 6 }));
    return true;
  };
  tokens(usage.inputTokens - hit - write, units.input);
  tokens(hit, units.cachedInput);
  tokens(usage.outputTokens, units.output);
  const shortWrite = usage.inputCacheWrite5mTokens ?? 0, longWrite = usage.inputCacheWrite1hTokens ?? 0;
  if (shortWrite + longWrite > write || !tokens(shortWrite, price.cacheWrite5m ?? price.cacheWrite) || !tokens(longWrite, price.cacheWrite1h ?? price.cacheWrite) || !tokens(write - shortWrite - longWrite, price.cacheWrite)) return undefined;
  for (const [tool, count] of Object.entries(usage.toolRequests ?? {})) {
    if (!count) continue;
    const unit = price.tools?.[tool];
    if (unit === undefined) return undefined;
    amount = add(amount, multiply(decimal(count), decimal(unit)));
  }
  return convertAmount(amount, price);
}

/** 为管理员对账与计费审计提供透明、可逐项核验的计算公式拆解。 */
export function explainUsagePricing(usage: ProviderUsage, price: WebsitePrices): UsagePricingBreakdown | undefined {
  const settled = priceUsage(usage, price);
  if (!settled || usage.inputTokens === undefined || usage.outputTokens === undefined) return undefined;
  const hit = usage.inputCacheHitTokens ?? 0;
  const write = usage.inputCacheWriteTokens ?? 0;
  const miss = usage.inputTokens - hit - write;
  const units = resolveTieredUnits(usage.inputTokens, price);
  const currency = price.currency ?? "CNY";
  const rate = decimal(price.cnyPerUnit ?? 1);
  const lines: UsagePricingBreakdownLine[] = [];
  const pushTokenLine = (label: string, quantity: number, unit: string | number | undefined) => {
    if (!quantity || unit === undefined) return;
    const raw = multiply(decimal(quantity), { ...decimal(unit), scale: decimal(unit).scale + 6 });
    const cny = multiply(raw, rate);
    lines.push({ label, quantity, unitLabel: "百万 token", unitPrice: String(unit), currency, subtotalCny: format(cny) });
  };
  pushTokenLine("普通输入", miss, units.input);
  pushTokenLine("缓存读取", hit, units.cachedInput);
  const shortWrite = usage.inputCacheWrite5mTokens ?? 0;
  const longWrite = usage.inputCacheWrite1hTokens ?? 0;
  pushTokenLine("5 分钟缓存写入", shortWrite, price.cacheWrite5m ?? price.cacheWrite);
  pushTokenLine("1 小时缓存写入", longWrite, price.cacheWrite1h ?? price.cacheWrite);
  pushTokenLine("缓存写入", write - shortWrite - longWrite, price.cacheWrite);
  pushTokenLine("输出（含推理）", usage.outputTokens, units.output);
  for (const [tool, count] of Object.entries(usage.toolRequests ?? {})) {
    if (!count) continue;
    const unit = price.tools?.[tool];
    if (unit === undefined) continue;
    const cny = multiply(multiply(decimal(count), decimal(unit)), rate);
    lines.push({ label: `工具调用 (${tool})`, quantity: count, unitLabel: "次", unitPrice: String(unit), currency, subtotalCny: format(cny) });
  }
  return {
    currency,
    cnyPerUnit: String(price.cnyPerUnit ?? 1),
    ...(units.tierAboveInputTokens ? { tierAboveInputTokens: units.tierAboveInputTokens } : {}),
    lines,
    totalCny: settled.cny,
    microCny: settled.microCny,
  };
}

function convertAmount(amount: Decimal, price: WebsitePrices): UsageAmount {
  const cny = multiply(amount, decimal(price.cnyPerUnit ?? 1));
  const micros = multiply(cny, decimal(1_000_000));
  const divisor = 10n ** BigInt(micros.scale);
  const rounded = (micros.n + divisor - 1n) / divisor;
  const microCny = Number(rounded);
  if (!Number.isSafeInteger(microCny)) throw new Error("Settlement exceeds wallet precision");
  const scale = Math.max(cny.scale, 6);
  const rounding = { n: rounded * 10n ** BigInt(scale - 6) - cny.n * 10n ** BigInt(scale - cny.scale), scale };
  return { original: format(amount), currency: price.currency ?? "CNY", cny: format(cny), microCny, roundingCny: format(rounding) };
}
export function billAmount(original: string, currency = "CNY", cnyPerUnit?: string): UsageAmount {
  const price = { input: 0, cachedInput: 0, output: 0, search: 0, currency, cnyPerUnit };
  validatePrices(price);
  return convertAmount(decimal(original), price);
}
export function searchAmount(price: WebsitePrices): UsageAmount { return convertAmount(decimal(price.search), price); }
