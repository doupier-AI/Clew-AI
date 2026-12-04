import type { WebsitePrices } from "./pricing.js";
import { officialDeepSeekPrices } from "./deepseek-prices.js";

export interface OfficialPriceCatalogEntry {
  providerId: string;
  modelId: string;
  label: string;
  verifiedAt: string;
  sourceUrl: string;
  note?: string;
  prices: WebsitePrices;
}

const REFERENCE_USD_TO_CNY = "7.25";

function buildDeepSeekEntry(modelId: string, label: string): OfficialPriceCatalogEntry | undefined {
  const prices = officialDeepSeekPrices("https://api.deepseek.com", modelId, "2026-11-24T12:00:00.000Z");
  if (!prices) return undefined;
  return {
    providerId: "deepseek",
    modelId,
    label,
    verifiedAt: "2026-11-24",
    sourceUrl: "https://api-docs.deepseek.com/zh-cn/quick_start/pricing/",
    note: "周一至周五 9:00–12:00 / 14:00–18:00 高峰时段原价，其余时段含周末自动 5 折。",
    prices,
  };
}

/**
 * 内置主流模型官方公开参考价目表（带核对日期与官方价目页来源）。
 * 管理员一键填入后可按实时汇率或合同价微调；每次调用在发起时冻结单价，不受后续修改影响。
 */
export const OFFICIAL_MODEL_PRICE_CATALOG: readonly OfficialPriceCatalogEntry[] = [
  ...[
    buildDeepSeekEntry("deepseek-flash", "DeepSeek Flash"),
    buildDeepSeekEntry("deepseek-v4-flash", "DeepSeek V4 Flash"),
    buildDeepSeekEntry("deepseek-v4-pro", "DeepSeek V4 Pro"),
  ].filter((item): item is OfficialPriceCatalogEntry => Boolean(item)),
  {
    providerId: "openai",
    modelId: "gpt-4.1-mini",
    label: "GPT-4.1 mini",
    verifiedAt: "2026-11-24",
    sourceUrl: "https://openai.com/api/pricing/",
    note: "美元官网定价，默认参考汇率 7.25（可自行调整）；原生 web_search $0.01/次（$10/1,000 次）。",
    prices: { input: "0.40", cachedInput: "0.10", output: "1.60", search: "0", tools: { web_search: "0.01" }, currency: "USD", cnyPerUnit: REFERENCE_USD_TO_CNY },
  },
  {
    providerId: "openai",
    modelId: "gpt-4.1",
    label: "GPT-4.1",
    verifiedAt: "2026-11-24",
    sourceUrl: "https://openai.com/api/pricing/",
    note: "美元官网定价，默认参考汇率 7.25（可自行调整）；原生 web_search $0.01/次（$10/1,000 次）。",
    prices: { input: "2.00", cachedInput: "0.50", output: "8.00", search: "0", tools: { web_search: "0.01" }, currency: "USD", cnyPerUnit: REFERENCE_USD_TO_CNY },
  },
  {
    providerId: "openai",
    modelId: "gpt-4o-mini",
    label: "GPT-4o mini",
    verifiedAt: "2026-11-24",
    sourceUrl: "https://openai.com/api/pricing/",
    note: "美元官网定价，默认参考汇率 7.25（可自行调整）；原生 web_search $0.01/次（$10/1,000 次）。",
    prices: { input: "0.15", cachedInput: "0.075", output: "0.60", search: "0", tools: { web_search: "0.01" }, currency: "USD", cnyPerUnit: REFERENCE_USD_TO_CNY },
  },
  {
    providerId: "gemini",
    modelId: "gemini-4-argon",
    label: "Gemini 4 Argon",
    verifiedAt: "2026-11-30",
    sourceUrl: "https://ai.google.dev/gemini-api/docs/pricing",
    note: "Google Gemini 4 旗舰推理档；输出含思考 token。",
    prices: {
      input: "2.00",
      cachedInput: "0.20",
      output: "12.00",
      search: "0",
      currency: "USD",
      cnyPerUnit: REFERENCE_USD_TO_CNY,
      tiers: [{ aboveInputTokens: 200_000, input: "4.00", cachedInput: "0.40", output: "18.00" }],
    },
  },
  {
    providerId: "gemini",
    modelId: "gemini-4-carbon",
    label: "Gemini 4 Carbon",
    verifiedAt: "2026-11-30",
    sourceUrl: "https://ai.google.dev/gemini-api/docs/pricing",
    note: "Google Gemini 4 均衡旗舰档；输出含思考 token。",
    prices: {
      input: "1.25",
      cachedInput: "0.125",
      output: "10.00",
      search: "0",
      currency: "USD",
      cnyPerUnit: REFERENCE_USD_TO_CNY,
      tiers: [{ aboveInputTokens: 200_000, input: "2.50", cachedInput: "0.25", output: "15.00" }],
    },
  },
  {
    providerId: "gemini",
    modelId: "gemini-4-neon",
    label: "Gemini 4 Neon",
    verifiedAt: "2026-11-30",
    sourceUrl: "https://ai.google.dev/gemini-api/docs/pricing",
    note: "Google Gemini 4 高速档；输出含思考 token。",
    prices: { input: "0.35", cachedInput: "0.035", output: "2.50", search: "0", currency: "USD", cnyPerUnit: REFERENCE_USD_TO_CNY },
  },
  {
    providerId: "gemini",
    modelId: "gemini-4-hydrogen",
    label: "Gemini 4 Hydrogen",
    verifiedAt: "2026-11-30",
    sourceUrl: "https://ai.google.dev/gemini-api/docs/pricing",
    note: "Google Gemini 4 轻量高吞吐档。",
    prices: { input: "0.10", cachedInput: "0.01", output: "0.40", search: "0", currency: "USD", cnyPerUnit: REFERENCE_USD_TO_CNY },
  },
  {
    providerId: "gemini",
    modelId: "gemini-3.1-pro",
    label: "Gemini 3.1 Pro",
    verifiedAt: "2026-11-30",
    sourceUrl: "https://ai.google.dev/gemini-api/docs/pricing",
    note: "含 >200k 输入上下文阶梯价；输出含思考 token。",
    prices: {
      input: "1.25",
      cachedInput: "0.125",
      output: "10.00",
      search: "0",
      currency: "USD",
      cnyPerUnit: REFERENCE_USD_TO_CNY,
      tiers: [{ aboveInputTokens: 200_000, input: "2.50", cachedInput: "0.25", output: "15.00" }],
    },
  },
  {
    providerId: "gemini",
    modelId: "gemini-3.8-flash",
    label: "Gemini 3.8 Flash",
    verifiedAt: "2026-11-30",
    sourceUrl: "https://ai.google.dev/gemini-api/docs/pricing",
    note: "Gemini 3.x 主力高速档；输出含思考 token。",
    prices: { input: "0.30", cachedInput: "0.03", output: "2.50", search: "0", currency: "USD", cnyPerUnit: REFERENCE_USD_TO_CNY },
  },
  {
    providerId: "gemini",
    modelId: "gemini-3.6-flash",
    label: "Gemini 3.6 Flash",
    verifiedAt: "2026-11-30",
    sourceUrl: "https://ai.google.dev/gemini-api/docs/pricing",
    note: "美元官网参考价；输出含思考 token。",
    prices: { input: "0.25", cachedInput: "0.025", output: "2.00", search: "0", currency: "USD", cnyPerUnit: REFERENCE_USD_TO_CNY },
  },
  {
    providerId: "gemini",
    modelId: "gemini-3.5-flash-lite",
    label: "Gemini 3.5 Flash-Lite",
    verifiedAt: "2026-11-30",
    sourceUrl: "https://ai.google.dev/gemini-api/docs/pricing",
    note: "轻量辅助与批量抽取高性价比档。",
    prices: { input: "0.10", cachedInput: "0.01", output: "0.40", search: "0", currency: "USD", cnyPerUnit: REFERENCE_USD_TO_CNY },
  },
  {
    providerId: "anthropic",
    modelId: "claude-fable-5-2",
    label: "Claude Fable 5.2",
    verifiedAt: "2026-11-30",
    sourceUrl: "https://www.anthropic.com/pricing",
    note: "Anthropic 最高档（1M 上下文 / 128K 输出），含 5 分钟 / 1 小时缓存写入单价、Adaptive Thinking，及原生 web_search_requests $0.01/次（$10/1,000 次）。",
    prices: {
      input: "8.00",
      cachedInput: "0.20",
      output: "40.00",
      search: "0",
      cacheWrite: "10.00",
      cacheWrite5m: "10.00",
      cacheWrite1h: "16.00",
      tools: { web_search_requests: "0.01" },
      currency: "USD",
      cnyPerUnit: REFERENCE_USD_TO_CNY,
    },
  },
  {
    providerId: "anthropic",
    modelId: "claude-opus-5-5",
    label: "Claude Opus 5.5",
    verifiedAt: "2026-11-30",
    sourceUrl: "https://www.anthropic.com/pricing",
    note: "Anthropic 旗舰（1M 上下文 / 128K 输出），含 5 分钟 / 1 小时缓存写入单价、Adaptive Thinking，及原生 web_search_requests $0.01/次（$10/1,000 次）。",
    prices: {
      input: "4.00",
      cachedInput: "0.20",
      output: "20.00",
      search: "0",
      cacheWrite: "5.00",
      cacheWrite5m: "5.00",
      cacheWrite1h: "8.00",
      tools: { web_search_requests: "0.01" },
      currency: "USD",
      cnyPerUnit: REFERENCE_USD_TO_CNY,
    },
  },
  {
    providerId: "anthropic",
    modelId: "claude-sonnet-5-5",
    label: "Claude Sonnet 5.5",
    verifiedAt: "2026-11-30",
    sourceUrl: "https://www.anthropic.com/pricing",
    note: "Anthropic 主力平衡档（1M 上下文 / 128K 输出），含 5 分钟 / 1 小时缓存写入单价、Adaptive Thinking，及原生 web_search_requests $0.01/次（$10/1,000 次）。",
    prices: {
      input: "2.00",
      cachedInput: "0.10",
      output: "10.00",
      search: "0",
      cacheWrite: "2.50",
      cacheWrite5m: "2.50",
      cacheWrite1h: "4.00",
      tools: { web_search_requests: "0.01" },
      currency: "USD",
      cnyPerUnit: REFERENCE_USD_TO_CNY,
    },
  },
  {
    providerId: "anthropic",
    modelId: "claude-haiku-5-5",
    label: "Claude Haiku 5.5",
    verifiedAt: "2026-11-30",
    sourceUrl: "https://www.anthropic.com/pricing",
    note: "Anthropic 高速轻量档，含 >100k 上下文阶梯价、Prompt Cache 读写单价，及原生 web_search_requests $0.01/次（$10/1,000 次）。",
    prices: {
      input: "0.10",
      cachedInput: "0.01",
      output: "0.50",
      search: "0",
      cacheWrite: "0.125",
      cacheWrite5m: "0.125",
      cacheWrite1h: "0.20",
      tools: { web_search_requests: "0.01" },
      currency: "USD",
      cnyPerUnit: REFERENCE_USD_TO_CNY,
      tiers: [{ aboveInputTokens: 100_000, input: "0.20", cachedInput: "0.02", output: "1.00" }],
    },
  },
  {
    providerId: "dashscope",
    modelId: "qwen-plus",
    label: "通义千问 Qwen-Plus",
    verifiedAt: "2026-11-24",
    sourceUrl: "https://help.aliyun.com/zh/model-studio/models",
    note: "人民币官网定价。",
    prices: { input: "0.80", cachedInput: "0.32", output: "2.00", search: "0", currency: "CNY" },
  },
  {
    providerId: "dashscope",
    modelId: "qwen-turbo",
    label: "通义千问 Qwen-Turbo",
    verifiedAt: "2026-11-24",
    sourceUrl: "https://help.aliyun.com/zh/model-studio/models",
    note: "人民币官网定价。",
    prices: { input: "0.30", cachedInput: "0.12", output: "0.60", search: "0", currency: "CNY" },
  },
  {
    providerId: "moonshot",
    modelId: "kimi-k2.5",
    label: "Kimi K2.5",
    verifiedAt: "2026-11-24",
    sourceUrl: "https://platform.moonshot.cn/docs/pricing/chat",
    note: "人民币官网定价。",
    prices: { input: "4.00", cachedInput: "1.00", output: "16.00", search: "0", currency: "CNY" },
  },
  {
    providerId: "zhipu",
    modelId: "glm-4.5-flash",
    label: "智谱 GLM-4.5 Flash",
    verifiedAt: "2026-11-24",
    sourceUrl: "https://bigmodel.cn/pricing",
    note: "人民币官网参考价（请按官网当期活动核对）。",
    prices: { input: "0.50", cachedInput: "0.10", output: "2.00", search: "0", currency: "CNY" },
  },
];

export function listOfficialPriceCatalog(providerId?: string): OfficialPriceCatalogEntry[] {
  const list = providerId
    ? OFFICIAL_MODEL_PRICE_CATALOG.filter((entry) => entry.providerId === providerId)
    : OFFICIAL_MODEL_PRICE_CATALOG;
  return list.map((entry) => structuredClone(entry));
}

export function findOfficialPrice(providerId: string, modelId: string): OfficialPriceCatalogEntry | undefined {
  const normalized = modelId.trim().toLowerCase();
  const match = OFFICIAL_MODEL_PRICE_CATALOG.find(
    (entry) => entry.providerId === providerId && entry.modelId.toLowerCase() === normalized,
  );
  return match ? structuredClone(match) : undefined;
}
