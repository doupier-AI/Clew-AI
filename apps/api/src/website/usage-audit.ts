import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type {
  AdminCostTrendPoint,
  AdminResolvedGranularity,
  AdminTimeGranularity,
  AdminTimeRangePreset,
  AdminUsageCallFamily,
  AdminUsageSummary,
  AdminUsageTaskGroupRow,
} from "@clew/capture-contracts";

export const FOREGROUND_QA_PURPOSES = [
  "direct_chat",
  "chat",
  "research_chat",
  "term_preview",
  "document_explanation",
] as const;

export const DOCUMENT_OPS_PURPOSES = [
  "document_translation",
  "document_parsing",
  "import_chapter_parsing",
] as const;

export const BACKGROUND_AUX_PURPOSES = [
  "node_naming",
  "session_titling",
  "term_marker_extraction",
  "term_entity_verification",
  "knowledge_cloud_grouping",
  "learning_memory",
  "learning_memory_selection",
  "query_reformulation",
  "external_search",
  "deepseek-search",
  "deepseek-fetch",
  "connection_test",
] as const;

export interface UsageAuditFilters {
  instanceId?: string;
  userId?: string;
  taskId?: string;
  requestId?: string;
  model?: string;
  testRunId?: string;
  from?: string;
  to?: string;
  status?: string;
  purpose?: string;
  fundingSource?: string;
  category?: AdminUsageCallFamily;
  /** Unified smart query across request_id, task_id, user_id, model, plus resolvedUserIds. */
  q?: string;
  resolvedUserIds?: string[];
  /** "1" 时仅返回带测试批次的调用（真实模型验收探针等，不扣用户额度）。 */
  testOnly?: string;
}

export interface IndexedUsageColumns {
  createdAt: string | null;
  completedAt: string | null;
  firstByteAt: string | null;
  status: string | null;
  reasonCode: string | null;
  purpose: string | null;
  fundingSource: string | null;
  recordKind: string | null;
  inputTokens: number | null;
  cacheHitTokens: number | null;
  cacheWriteTokens: number | null;
  outputTokens: number | null;
  supplierMicroCny: number | null;
  userChargedMicroCny: number | null;
}

export interface CostMetricsSummary {
  requests: number;
  completedRequests: number;
  totalSpendCny: number;
  totalUserChargedCny: number;
  inputTokens: number;
  cacheHitTokens: number;
  cacheMissTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  weightedCacheHitRate: number;
  estimatedCacheSavingsCny: number;
}

export interface CostMetricsPurposeRow {
  purpose: string;
  requests: number;
  inputTokens: number;
  cacheHitTokens: number;
  cacheMissTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  cacheHitRate: number;
  spendCny: number;
  estimatedSavingsCny: number;
}

export interface CostMetricsModelRow {
  model: string;
  requests: number;
  inputTokens: number;
  cacheHitTokens: number;
  outputTokens: number;
  cacheHitRate: number;
  spendCny: number;
}

export interface CostMetricsDailyRow {
  date: string;
  requests: number;
  spendCny: number;
  userChargedCny: number;
  inputTokens: number;
  cacheHitTokens: number;
  outputTokens: number;
  cacheHitRate: number;
}

export interface CostMetricsTopAccountRow {
  userId: string;
  email: string | null;
  requests: number;
  inputTokens: number;
  cacheHitTokens: number;
  outputTokens: number;
  spendCny: number;
  userChargedCny: number;
}

export interface CostMetricsReport {
  days: number;
  range: AdminTimeRangePreset;
  granularity: AdminResolvedGranularity;
  earliestDataDate: string | null;
  source: "platform" | "personal" | "all";
  from: string;
  to: string;
  summary: CostMetricsSummary;
  byPurpose: CostMetricsPurposeRow[];
  byModel: CostMetricsModelRow[];
  byFunding: Array<{
    fundingSource: string;
    requests: number;
    spendCny: number;
    userChargedCny: number;
    inputTokens: number;
    outputTokens: number;
  }>;
  byStatus: Array<{ status: string; count: number }>;
  byReasonCode: Array<{ reasonCode: string; count: number }>;
  latencyStats: {
    p50LatencyMs: number | null;
    p95LatencyMs: number | null;
    p50TtftMs: number | null;
    p95TtftMs: number | null;
  };
  modelsList: string[];
  daily: CostMetricsDailyRow[];
  series: AdminCostTrendPoint[];
  topAccounts: CostMetricsTopAccountRow[];
}

export interface CostMetricsQueryOptions {
  days?: number;
  range?: AdminTimeRangePreset;
  from?: string;
  to?: string;
  granularity?: AdminTimeGranularity;
  source: "platform" | "personal" | "all";
  now?: Date;
}

export type UsagePageSummary = AdminUsageSummary;
export type UsageTaskGroupRow = AdminUsageTaskGroupRow<Record<string, any>>;

function safeNonNegInt(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function parseCnyMicros(amount: unknown): number | null {
  if (!amount || typeof amount !== "object") return null;
  const obj = amount as { microCny?: unknown; cny?: unknown };
  const exact = safeNonNegInt(obj.microCny);
  if (exact !== null) return exact;
  if (typeof obj.cny === "string" || typeof obj.cny === "number") {
    const parsed = Number(obj.cny);
    if (Number.isFinite(parsed) && parsed >= 0) return Math.round(parsed * 1_000_000);
  }
  return null;
}

function safeDurationMs(startIso: string | null | undefined, endIso: string | null | undefined): number | null {
  if (!startIso || !endIso) return null;
  const s = Date.parse(startIso);
  const e = Date.parse(endIso);
  if (!Number.isFinite(s) || !Number.isFinite(e) || e < s) return null;
  return Math.round(e - s);
}

function percentile(sortedAsc: number[], p: number): number | null {
  if (sortedAsc.length === 0) return null;
  const idx = Math.min(sortedAsc.length - 1, Math.max(0, Math.ceil((p / 100) * sortedAsc.length) - 1));
  return sortedAsc[idx] ?? null;
}

export function extractIndexedUsageColumns(data: Record<string, any>): IndexedUsageColumns {
  const usage = data.usage && typeof data.usage === "object" ? (data.usage as Record<string, unknown>) : undefined;
  const chargedCny = typeof data.userChargedCny === "number" && Number.isFinite(data.userChargedCny) && data.userChargedCny >= 0
    ? Math.round(data.userChargedCny * 1_000_000)
    : null;
  const supplierMicroCny = parseCnyMicros(data.supplierBilledAmount) ?? parseCnyMicros(data.supplierUsageAmount);
  const userChargedMicroCny = chargedCny ?? (data.fundingSource === "platform" ? parseCnyMicros(data.userSettlementAmount) : null);
  return {
    createdAt: typeof data.createdAt === "string" && data.createdAt ? data.createdAt : null,
    completedAt: typeof data.completedAt === "string" && data.completedAt ? data.completedAt : null,
    firstByteAt: typeof data.firstByteAt === "string" && data.firstByteAt ? data.firstByteAt : null,
    status: typeof data.status === "string" && data.status ? data.status : null,
    reasonCode: typeof data.reasonCode === "string" && data.reasonCode ? data.reasonCode : null,
    purpose: typeof data.purpose === "string" && data.purpose ? data.purpose : null,
    fundingSource: typeof data.fundingSource === "string" && data.fundingSource ? data.fundingSource : null,
    recordKind: typeof data.recordKind === "string" && data.recordKind ? data.recordKind : null,
    inputTokens: safeNonNegInt(usage?.inputTokens),
    cacheHitTokens: safeNonNegInt(usage?.inputCacheHitTokens),
    cacheWriteTokens: safeNonNegInt(usage?.inputCacheWriteTokens),
    outputTokens: safeNonNegInt(usage?.outputTokens),
    supplierMicroCny,
    userChargedMicroCny,
  };
}

export function buildUsageWhereClause(
  filters: UsageAuditFilters,
  idColumn: "request_id" | "id" = "request_id",
): { whereSql: string; params: Array<string | number>; clauses: string[] } {
  const exactColumns: Record<string, string> = {
    instanceId: "instance_id",
    userId: "user_id",
    taskId: "task_id",
    model: "model",
    testRunId: "test_run_id",
    status: "status",
    purpose: "purpose",
    fundingSource: "funding_source",
  };
  const clauses: string[] = [];
  const params: Array<string | number> = [];
  for (const [key, col] of Object.entries(exactColumns)) {
    const val = filters[key as keyof UsageAuditFilters];
    if (typeof val === "string" && val !== "") {
      clauses.push(`${col} = ?`);
      params.push(val);
    }
  }
  if (filters.requestId) {
    const req = filters.requestId.trim().toLowerCase();
    if (req) {
      clauses.push(`INSTR(LOWER(${idColumn}), ?) > 0`);
      params.push(req);
    }
  }
  if (filters.testOnly === "1" || filters.category === "test") {
    clauses.push("test_run_id IS NOT NULL");
  } else if (filters.category === "all") {
    clauses.push("test_run_id IS NULL");
  } else if (filters.category) {
    if (filters.category === "pending") {
      clauses.push("status = 'unknown'");
      clauses.push("test_run_id IS NULL");
    } else if (filters.category === "foreground_qa") {
      clauses.push("test_run_id IS NULL");
      clauses.push("record_kind IS NULL");
      clauses.push(`purpose IN (${FOREGROUND_QA_PURPOSES.map(() => "?").join(", ")})`);
      params.push(...FOREGROUND_QA_PURPOSES);
    } else if (filters.category === "document_ops") {
      clauses.push("test_run_id IS NULL");
      clauses.push(`(record_kind IN ('parser_operation', 'http') OR purpose IN (${DOCUMENT_OPS_PURPOSES.map(() => "?").join(", ")}))`);
      params.push(...DOCUMENT_OPS_PURPOSES);
    } else if (filters.category === "background_aux") {
      clauses.push("test_run_id IS NULL");
      clauses.push("record_kind IS NULL");
      clauses.push(`purpose IN (${BACKGROUND_AUX_PURPOSES.map(() => "?").join(", ")})`);
      params.push(...BACKGROUND_AUX_PURPOSES);
    }
  }
  const q = filters.q?.trim().toLowerCase();
  if (q) {
    const subClauses = [
      `INSTR(LOWER(${idColumn}), ?) > 0`,
      "INSTR(LOWER(COALESCE(task_id, '')), ?) > 0",
      "INSTR(LOWER(COALESCE(user_id, '')), ?) > 0",
      "INSTR(LOWER(COALESCE(model, '')), ?) > 0",
    ];
    params.push(q, q, q, q);
    if (filters.resolvedUserIds && filters.resolvedUserIds.length > 0) {
      const capped = filters.resolvedUserIds.slice(0, 200);
      subClauses.push(`user_id IN (${capped.map(() => "?").join(", ")})`);
      params.push(...capped);
    }
    clauses.push(`(${subClauses.join(" OR ")})`);
  }
  if (filters.from) {
    const normalizedFrom = /^\d{4}-\d{2}-\d{2}$/.test(filters.from) ? `${filters.from}T00:00:00.000Z` : filters.from;
    clauses.push("created_at >= ?");
    params.push(normalizedFrom);
  }
  if (filters.to) {
    const normalizedTo = /^\d{4}-\d{2}-\d{2}$/.test(filters.to) ? `${filters.to}T23:59:59.999Z` : filters.to;
    clauses.push("created_at <= ?");
    params.push(normalizedTo);
  }
  return {
    clauses,
    params,
    whereSql: clauses.length ? `WHERE ${clauses.join(" AND ")}` : "",
  };
}

function roundCny6(microCny: number): number {
  return Math.round(microCny) / 1_000_000;
}

export const MAX_ADMIN_RANGE_DAYS = 365 * 10;

export function parseStrictUtcDay(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return null;
  const ms = Date.parse(`${trimmed}T00:00:00.000Z`);
  if (!Number.isFinite(ms)) return null;
  const roundTrip = new Date(ms).toISOString().slice(0, 10);
  return roundTrip === trimmed ? trimmed : null;
}

function addUtcDays(dayUtc: string, offsetDays: number): string {
  const ms = Date.parse(`${dayUtc}T00:00:00.000Z`);
  return new Date(ms + offsetDays * 86_400_000).toISOString().slice(0, 10);
}

function utcWeekStart(dayUtc: string): string {
  const d = new Date(`${dayUtc}T00:00:00.000Z`);
  const dow = d.getUTCDay(); // 0=Sun..6=Sat
  const diff = dow === 0 ? -6 : 1 - dow;
  return new Date(d.getTime() + diff * 86_400_000).toISOString().slice(0, 10);
}

export function resolveTimeGranularity(daySpan: number, requested: AdminTimeGranularity = "auto"): AdminResolvedGranularity {
  if (requested === "day" || requested === "week" || requested === "month") return requested;
  if (daySpan <= 62) return "day";
  if (daySpan <= 270) return "week";
  return "month";
}

export function bucketKeyForDay(dayUtc: string, granularity: AdminResolvedGranularity): string {
  if (granularity === "month") return dayUtc.slice(0, 7);
  if (granularity === "week") return utcWeekStart(dayUtc);
  return dayUtc;
}

export function enumerateBucketKeys(fromDay: string, toDay: string, granularity: AdminResolvedGranularity): string[] {
  const keys: string[] = [];
  const seen = new Set<string>();
  const startMs = Date.parse(`${fromDay}T00:00:00.000Z`);
  const endMs = Date.parse(`${toDay}T00:00:00.000Z`);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || startMs > endMs) return keys;
  const maxDays = 365 * 10; // Safety bound: 10 years
  const spanDays = Math.min(maxDays, Math.floor((endMs - startMs) / 86_400_000));
  for (let i = 0; i <= spanDays; i += 1) {
    const day = new Date(startMs + i * 86_400_000).toISOString().slice(0, 10);
    const key = bucketKeyForDay(day, granularity);
    if (!seen.has(key)) {
      seen.add(key);
      keys.push(key);
    }
  }
  return keys;
}

function formatBucketLabel(bucket: string, granularity: AdminResolvedGranularity): string {
  if (granularity === "week") return `${bucket} 周`;
  return bucket;
}

function estimateRowCacheSavingsMicroCny(hitTokens: number, totalInputTokens: number, pricesJson: string): number {
  if (hitTokens <= 0) return 0;
  try {
    const prices = JSON.parse(pricesJson) as {
      input?: unknown;
      cachedInput?: unknown;
      cnyPerUnit?: unknown;
      tiers?: Array<{ aboveInputTokens: number; input: unknown; cachedInput: unknown }>;
    } | null;
    if (!prices || typeof prices !== "object") return 0;
    const totalInput = totalInputTokens > 0 ? totalInputTokens : hitTokens;
    let inputRate = prices.input;
    let cachedRate = prices.cachedInput;
    if (Array.isArray(prices.tiers) && prices.tiers.length > 0) {
      const matched = [...prices.tiers].sort((a, b) => b.aboveInputTokens - a.aboveInputTokens).find((t) => totalInput > t.aboveInputTokens);
      if (matched) {
        inputRate = matched.input;
        cachedRate = matched.cachedInput;
      }
    }
    const diff = Number(inputRate) - Number(cachedRate);
    const fx = prices.cnyPerUnit !== undefined ? Number(prices.cnyPerUnit) : 1;
    if (!Number.isFinite(diff) || diff <= 0 || !Number.isFinite(fx) || fx <= 0) return 0;
    return Math.round((hitTokens / 1_000_000) * diff * fx * 1_000_000);
  } catch {
    return 0;
  }
}

function resolveDateWindow(
  earliestDataDate: string | null,
  options: CostMetricsQueryOptions,
): { range: AdminTimeRangePreset; days: number; fromIso: string; toIso: string; fromDay: string; toDay: string; granularity: AdminResolvedGranularity } {
  const now = options.now ?? new Date();
  const toIsoNow = now.toISOString();
  const todayUtc = toIsoNow.slice(0, 10);

  let range: AdminTimeRangePreset = options.range ?? (
    options.days === 1 ? "1d"
      : options.days === 7 ? "7d"
        : options.days === 30 ? "30d"
          : options.days === 90 ? "90d"
            : options.days === 180 ? "180d"
              : options.days === 365 ? "1y"
                : "7d"
  );

  let fromIso: string;
  let toIso: string = toIsoNow;
  let fromDay: string;
  let toDay: string = todayUtc;

  if ((options.from || options.to) && (range === "custom" || !options.range)) {
    range = "custom";
    const normToDay = parseStrictUtcDay(options.to) ?? todayUtc;
    const normFromDay = parseStrictUtcDay(options.from) ?? addUtcDays(normToDay, -29);
    fromDay = normFromDay <= normToDay ? normFromDay : normToDay;
    toDay = normFromDay <= normToDay ? normToDay : normFromDay;
    const minAllowedFrom = addUtcDays(toDay, -MAX_ADMIN_RANGE_DAYS);
    if (fromDay < minAllowedFrom) fromDay = minAllowedFrom;
    fromIso = `${fromDay}T00:00:00.000Z`;
    toIso = toDay === todayUtc ? toIsoNow : `${toDay}T23:59:59.999Z`;
  } else if (range === "1d") {
    fromIso = new Date(now.getTime() - 86_400_000).toISOString();
    fromDay = fromIso.slice(0, 10);
    toDay = todayUtc;
  } else if (range === "all") {
    fromDay = earliestDataDate && earliestDataDate <= todayUtc ? earliestDataDate : addUtcDays(todayUtc, -29);
    const minAllowedFrom = addUtcDays(todayUtc, -MAX_ADMIN_RANGE_DAYS);
    if (fromDay < minAllowedFrom) fromDay = minAllowedFrom;
    fromIso = `${fromDay}T00:00:00.000Z`;
    toDay = todayUtc;
  } else {
    const presetDays = range === "7d" ? 7
      : range === "30d" ? 30
        : range === "90d" ? 90
          : range === "180d" ? 180
            : range === "1y" ? 365
              : (options.days ?? 7);
    fromDay = addUtcDays(todayUtc, -(presetDays - 1));
    fromIso = `${fromDay}T00:00:00.000Z`;
    toDay = todayUtc;
  }

  const daySpan = Math.max(1, Math.round((Date.parse(`${toDay}T00:00:00.000Z`) - Date.parse(`${fromDay}T00:00:00.000Z`)) / 86_400_000) + 1);
  const resolvedDays = range === "1d" ? 1 : daySpan;
  const granularity = resolveTimeGranularity(daySpan, options.granularity ?? "auto");
  return { range, days: resolvedDays, fromIso, toIso, fromDay, toDay, granularity };
}

export function computeCostMetricsFromTable(
  db: DatabaseSync,
  tableName: "usage_requests" | "website_physical_requests",
  options: CostMetricsQueryOptions,
): CostMetricsReport {
  const earliestRow = db.prepare(
    `SELECT MIN(created_at) AS min_at FROM ${tableName} WHERE test_run_id IS NULL AND record_kind IS NULL AND created_at IS NOT NULL`,
  ).get() as { min_at: string | null } | undefined;
  const earliestDataDate = earliestRow?.min_at ? earliestRow.min_at.slice(0, 10) : null;
  const win = resolveDateWindow(earliestDataDate, options);

  const dates = enumerateBucketKeys(win.fromDay, win.toDay, "day");
  const bucketKeys = enumerateBucketKeys(win.fromDay, win.toDay, win.granularity);

  const clauses = [
    "test_run_id IS NULL",
    "record_kind IS NULL",
    "created_at >= ?",
    "created_at <= ?",
  ];
  const params: Array<string> = [win.fromIso, win.toIso];
  if (options.source === "platform") {
    clauses.push("funding_source = 'platform'");
  } else if (options.source === "personal") {
    clauses.push("funding_source IN ('personal', 'subscription')");
  }

  // 流式游标聚合，避免长区间 payload 进入堆内存。
  const stmt = db.prepare(`
    SELECT
      user_id,
      model,
      purpose,
      funding_source,
      status,
      reason_code,
      created_at,
      completed_at,
      first_byte_at,
      input_tokens,
      cache_hit_tokens,
      cache_write_tokens,
      output_tokens,
      supplier_micro_cny,
      user_charged_micro_cny,
      CASE WHEN COALESCE(cache_hit_tokens, 0) > 0 THEN json_extract(payload, '$.price.prices') ELSE NULL END AS cache_prices_json
    FROM ${tableName}
    WHERE ${clauses.join(" AND ")}
  `);
  const rows = stmt.iterate(...params) as IterableIterator<{
    user_id: string;
    model: string;
    purpose: string | null;
    funding_source: string | null;
    status: string | null;
    reason_code: string | null;
    created_at: string;
    completed_at: string | null;
    first_byte_at: string | null;
    input_tokens: number | null;
    cache_hit_tokens: number | null;
    cache_write_tokens: number | null;
    output_tokens: number | null;
    supplier_micro_cny: number | null;
    user_charged_micro_cny: number | null;
    cache_prices_json: string | null;
  }>;

  let requests = 0;
  let completedRequests = 0;
  let totalSpendMicro = 0;
  let totalUserChargedMicro = 0;
  let inputTokens = 0;
  let cacheHitTokens = 0;
  let cacheMissTokens = 0;
  let cacheWriteTokens = 0;
  let outputTokens = 0;
  let estimatedSavingsMicro = 0;

  const byPurposeMap = new Map<string, {
    purpose: string;
    requests: number;
    inputTokens: number;
    cacheHitTokens: number;
    cacheMissTokens: number;
    cacheWriteTokens: number;
    outputTokens: number;
    spendMicro: number;
    savingsMicro: number;
  }>();
  const byModelMap = new Map<string, {
    model: string;
    requests: number;
    inputTokens: number;
    cacheHitTokens: number;
    outputTokens: number;
    spendMicro: number;
  }>();
  const byFundingMap = new Map<string, {
    fundingSource: string;
    requests: number;
    spendMicro: number;
    userChargedMicro: number;
    inputTokens: number;
    outputTokens: number;
  }>();
  const byStatusMap = new Map<string, number>();
  const byReasonMap = new Map<string, number>();
  const dailyMap = new Map(dates.map((date) => [date, {
    date,
    requests: 0,
    spendMicro: 0,
    userChargedMicro: 0,
    inputTokens: 0,
    cacheHitTokens: 0,
    outputTokens: 0,
  }]));
  const seriesMap = new Map(bucketKeys.map((bucket) => [bucket, {
    bucket,
    requests: 0,
    completedRequests: 0,
    failedRequests: 0,
    spendMicro: 0,
    userChargedMicro: 0,
    inputTokens: 0,
    cacheHitTokens: 0,
    outputTokens: 0,
    savingsMicro: 0,
    latencySumMs: 0,
    latencyCount: 0,
    ttftSumMs: 0,
    ttftCount: 0,
  }]));
  const accountMap = new Map<string, {
    userId: string;
    requests: number;
    inputTokens: number;
    cacheHitTokens: number;
    outputTokens: number;
    spendMicro: number;
    userChargedMicro: number;
  }>();
  const latencySamples: number[] = [];
  const ttftSamples: number[] = [];
  const MAX_PERCENTILE_SAMPLES = 20_000;

  for (const row of rows) {
    requests += 1;
    const isCompleted = row.status === "completed" || row.status === "budget_stopped" || row.status === "aborted_estimated";
    const isFailed = row.status === "failed" || row.status === "rejected" || row.status === "unknown";
    if (isCompleted) completedRequests += 1;

    const statusKey = row.status || "unknown";
    byStatusMap.set(statusKey, (byStatusMap.get(statusKey) ?? 0) + 1);
    if (row.reason_code) {
      byReasonMap.set(row.reason_code, (byReasonMap.get(row.reason_code) ?? 0) + 1);
    }

    const rowInput = row.input_tokens ?? 0;
    const rowHit = row.cache_hit_tokens ?? 0;
    const rowWrite = row.cache_write_tokens ?? 0;
    const rowMiss = Math.max(0, rowInput - rowHit - rowWrite);
    const rowOutput = row.output_tokens ?? 0;
    const rowSpendMicro = row.supplier_micro_cny ?? 0;
    const rowUserMicro = row.user_charged_micro_cny ?? 0;
    const rowSavingsMicro = row.cache_prices_json ? estimateRowCacheSavingsMicroCny(rowHit, rowInput, row.cache_prices_json) : 0;

    const latMs = row.status !== "local_rejected" ? safeDurationMs(row.created_at, row.completed_at) : null;
    const ttftMs = row.status !== "local_rejected" ? safeDurationMs(row.created_at, row.first_byte_at) : null;
    if (latMs !== null && latencySamples.length < MAX_PERCENTILE_SAMPLES) latencySamples.push(latMs);
    if (ttftMs !== null && ttftSamples.length < MAX_PERCENTILE_SAMPLES) ttftSamples.push(ttftMs);

    totalSpendMicro += rowSpendMicro;
    totalUserChargedMicro += rowUserMicro;
    inputTokens += rowInput;
    cacheHitTokens += rowHit;
    cacheMissTokens += rowMiss;
    cacheWriteTokens += rowWrite;
    outputTokens += rowOutput;
    estimatedSavingsMicro += rowSavingsMicro;

    const purposeKey = row.purpose || "unknown";
    let pBucket = byPurposeMap.get(purposeKey);
    if (!pBucket) {
      pBucket = { purpose: purposeKey, requests: 0, inputTokens: 0, cacheHitTokens: 0, cacheMissTokens: 0, cacheWriteTokens: 0, outputTokens: 0, spendMicro: 0, savingsMicro: 0 };
      byPurposeMap.set(purposeKey, pBucket);
    }
    pBucket.requests += 1;
    pBucket.inputTokens += rowInput;
    pBucket.cacheHitTokens += rowHit;
    pBucket.cacheMissTokens += rowMiss;
    pBucket.cacheWriteTokens += rowWrite;
    pBucket.outputTokens += rowOutput;
    pBucket.spendMicro += rowSpendMicro;
    pBucket.savingsMicro += rowSavingsMicro;

    const modelKey = row.model || "unknown";
    let mBucket = byModelMap.get(modelKey);
    if (!mBucket) {
      mBucket = { model: modelKey, requests: 0, inputTokens: 0, cacheHitTokens: 0, outputTokens: 0, spendMicro: 0 };
      byModelMap.set(modelKey, mBucket);
    }
    mBucket.requests += 1;
    mBucket.inputTokens += rowInput;
    mBucket.cacheHitTokens += rowHit;
    mBucket.outputTokens += rowOutput;
    mBucket.spendMicro += rowSpendMicro;

    const fundingKey = row.funding_source || "unknown";
    let fBucket = byFundingMap.get(fundingKey);
    if (!fBucket) {
      fBucket = { fundingSource: fundingKey, requests: 0, spendMicro: 0, userChargedMicro: 0, inputTokens: 0, outputTokens: 0 };
      byFundingMap.set(fundingKey, fBucket);
    }
    fBucket.requests += 1;
    fBucket.spendMicro += rowSpendMicro;
    fBucket.userChargedMicro += rowUserMicro;
    fBucket.inputTokens += rowInput;
    fBucket.outputTokens += rowOutput;

    const dayKey = row.created_at.slice(0, 10);
    const dBucket = dailyMap.get(dayKey);
    if (dBucket) {
      dBucket.requests += 1;
      dBucket.spendMicro += rowSpendMicro;
      dBucket.userChargedMicro += rowUserMicro;
      dBucket.inputTokens += rowInput;
      dBucket.cacheHitTokens += rowHit;
      dBucket.outputTokens += rowOutput;
    }

    const bKey = bucketKeyForDay(dayKey, win.granularity);
    const sBucket = seriesMap.get(bKey);
    if (sBucket) {
      sBucket.requests += 1;
      if (isCompleted) sBucket.completedRequests += 1;
      if (isFailed) sBucket.failedRequests += 1;
      sBucket.spendMicro += rowSpendMicro;
      sBucket.userChargedMicro += rowUserMicro;
      sBucket.inputTokens += rowInput;
      sBucket.cacheHitTokens += rowHit;
      sBucket.outputTokens += rowOutput;
      sBucket.savingsMicro += rowSavingsMicro;
      if (latMs !== null) {
        sBucket.latencySumMs += latMs;
        sBucket.latencyCount += 1;
      }
      if (ttftMs !== null) {
        sBucket.ttftSumMs += ttftMs;
        sBucket.ttftCount += 1;
      }
    }

    let aBucket = accountMap.get(row.user_id);
    if (!aBucket) {
      aBucket = { userId: row.user_id, requests: 0, inputTokens: 0, cacheHitTokens: 0, outputTokens: 0, spendMicro: 0, userChargedMicro: 0 };
      accountMap.set(row.user_id, aBucket);
    }
    aBucket.requests += 1;
    aBucket.inputTokens += rowInput;
    aBucket.cacheHitTokens += rowHit;
    aBucket.outputTokens += rowOutput;
    aBucket.spendMicro += rowSpendMicro;
    aBucket.userChargedMicro += rowUserMicro;
  }

  latencySamples.sort((a, b) => a - b);
  ttftSamples.sort((a, b) => a - b);

  const distinctModels = (db.prepare(
    `SELECT DISTINCT model FROM ${tableName} WHERE model IS NOT NULL AND model != '' ORDER BY model ASC LIMIT 200`,
  ).all() as Array<{ model: string }>).map((r) => r.model);

  return {
    days: win.days,
    range: win.range,
    granularity: win.granularity,
    earliestDataDate,
    source: options.source,
    from: win.fromIso,
    to: win.toIso,
    summary: {
      requests,
      completedRequests,
      totalSpendCny: roundCny6(totalSpendMicro),
      totalUserChargedCny: roundCny6(totalUserChargedMicro),
      inputTokens,
      cacheHitTokens,
      cacheMissTokens,
      cacheWriteTokens,
      outputTokens,
      weightedCacheHitRate: inputTokens > 0 ? cacheHitTokens / inputTokens : 0,
      estimatedCacheSavingsCny: roundCny6(estimatedSavingsMicro),
    },
    byPurpose: [...byPurposeMap.values()]
      .sort((a, b) => b.spendMicro - a.spendMicro || b.inputTokens - a.inputTokens)
      .map((entry) => ({
        purpose: entry.purpose,
        requests: entry.requests,
        inputTokens: entry.inputTokens,
        cacheHitTokens: entry.cacheHitTokens,
        cacheMissTokens: entry.cacheMissTokens,
        cacheWriteTokens: entry.cacheWriteTokens,
        outputTokens: entry.outputTokens,
        cacheHitRate: entry.inputTokens > 0 ? entry.cacheHitTokens / entry.inputTokens : 0,
        spendCny: roundCny6(entry.spendMicro),
        estimatedSavingsCny: roundCny6(entry.savingsMicro),
      })),
    byModel: [...byModelMap.values()]
      .sort((a, b) => b.spendMicro - a.spendMicro || b.requests - a.requests)
      .map((entry) => ({
        model: entry.model,
        requests: entry.requests,
        inputTokens: entry.inputTokens,
        cacheHitTokens: entry.cacheHitTokens,
        outputTokens: entry.outputTokens,
        cacheHitRate: entry.inputTokens > 0 ? entry.cacheHitTokens / entry.inputTokens : 0,
        spendCny: roundCny6(entry.spendMicro),
      })),
    byFunding: [...byFundingMap.values()]
      .sort((a, b) => b.spendMicro - a.spendMicro || b.requests - a.requests)
      .map((entry) => ({
        fundingSource: entry.fundingSource,
        requests: entry.requests,
        spendCny: roundCny6(entry.spendMicro),
        userChargedCny: roundCny6(entry.userChargedMicro),
        inputTokens: entry.inputTokens,
        outputTokens: entry.outputTokens,
      })),
    byStatus: [...byStatusMap.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([status, count]) => ({ status, count })),
    byReasonCode: [...byReasonMap.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 20)
      .map(([reasonCode, count]) => ({ reasonCode, count })),
    latencyStats: {
      p50LatencyMs: percentile(latencySamples, 50),
      p95LatencyMs: percentile(latencySamples, 95),
      p50TtftMs: percentile(ttftSamples, 50),
      p95TtftMs: percentile(ttftSamples, 95),
    },
    modelsList: distinctModels,
    daily: dates.slice(-60).map((date) => {
      const entry = dailyMap.get(date)!;
      return {
        date,
        requests: entry.requests,
        spendCny: roundCny6(entry.spendMicro),
        userChargedCny: roundCny6(entry.userChargedMicro),
        inputTokens: entry.inputTokens,
        cacheHitTokens: entry.cacheHitTokens,
        outputTokens: entry.outputTokens,
        cacheHitRate: entry.inputTokens > 0 ? entry.cacheHitTokens / entry.inputTokens : 0,
      };
    }),
    series: bucketKeys.map((bucket) => {
      const entry = seriesMap.get(bucket)!;
      return {
        bucket,
        label: formatBucketLabel(bucket, win.granularity),
        requests: entry.requests,
        completedRequests: entry.completedRequests,
        failedRequests: entry.failedRequests,
        spendCny: roundCny6(entry.spendMicro),
        userChargedCny: roundCny6(entry.userChargedMicro),
        inputTokens: entry.inputTokens,
        cacheHitTokens: entry.cacheHitTokens,
        outputTokens: entry.outputTokens,
        cacheHitRate: entry.inputTokens > 0 ? entry.cacheHitTokens / entry.inputTokens : 0,
        estimatedSavingsCny: roundCny6(entry.savingsMicro),
        avgLatencyMs: entry.latencyCount > 0 ? Math.round(entry.latencySumMs / entry.latencyCount) : null,
        avgTtftMs: entry.ttftCount > 0 ? Math.round(entry.ttftSumMs / entry.ttftCount) : null,
      };
    }),
    topAccounts: [...accountMap.values()]
      .sort((a, b) => b.spendMicro - a.spendMicro || b.requests - a.requests)
      .slice(0, 10)
      .map((entry) => ({
        userId: entry.userId,
        email: null,
        requests: entry.requests,
        inputTokens: entry.inputTokens,
        cacheHitTokens: entry.cacheHitTokens,
        outputTokens: entry.outputTokens,
        spendCny: roundCny6(entry.spendMicro),
        userChargedCny: roundCny6(entry.userChargedMicro),
      })),
  };
}

/** Append/update projection only. This database never debits a wallet. */
export class UsageAudit {
  readonly db: DatabaseSync;
  constructor(path: string) {
    const file = resolve(path); mkdirSync(dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    // PRAGMA auto_vacuum = INCREMENTAL 必须在首次建表前设置才能在新库生效（遵守 L3-a，严禁在线清理阻塞锁库）。
    this.db.exec("PRAGMA auto_vacuum = INCREMENTAL;");
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA cache_size=-2000; PRAGMA mmap_size=0;
      CREATE TABLE IF NOT EXISTS usage_events(event_id TEXT PRIMARY KEY, request_id TEXT NOT NULL, payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS usage_requests(request_id TEXT PRIMARY KEY, event_id TEXT NOT NULL, instance_id TEXT NOT NULL, environment TEXT NOT NULL, user_id TEXT NOT NULL, task_id TEXT, model TEXT NOT NULL, test_run_id TEXT, payload TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS usage_task ON usage_requests(task_id,model);
      CREATE INDEX IF NOT EXISTS usage_owner ON usage_requests(user_id,instance_id);
      CREATE INDEX IF NOT EXISTS usage_user_task ON usage_requests(user_id,task_id);`);
    this.ensureIndexedColumns();
    this.ensureRollupTables();
  }

  private ensureIndexedColumns(): void {
    const cols = new Set(
      (this.db.prepare("PRAGMA table_info(usage_requests)").all() as { name: string }[]).map((col) => col.name),
    );
    const additions: Array<[string, string]> = [
      ["created_at", "TEXT"],
      ["completed_at", "TEXT"],
      ["first_byte_at", "TEXT"],
      ["status", "TEXT"],
      ["reason_code", "TEXT"],
      ["purpose", "TEXT"],
      ["funding_source", "TEXT"],
      ["record_kind", "TEXT"],
      ["input_tokens", "INTEGER"],
      ["cache_hit_tokens", "INTEGER"],
      ["cache_write_tokens", "INTEGER"],
      ["output_tokens", "INTEGER"],
      ["supplier_micro_cny", "INTEGER"],
      ["user_charged_micro_cny", "INTEGER"],
    ];
    for (const [name, type] of additions) {
      if (!cols.has(name)) this.db.exec(`ALTER TABLE usage_requests ADD COLUMN ${name} ${type}`);
    }
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS usage_created_idx ON usage_requests(created_at);
      CREATE INDEX IF NOT EXISTS usage_cost_idx ON usage_requests(funding_source, test_run_id, record_kind, created_at);
      CREATE INDEX IF NOT EXISTS usage_status_idx ON usage_requests(status, created_at);
      CREATE INDEX IF NOT EXISTS usage_user_created_idx ON usage_requests(user_id, created_at);
    `);
    const unindexed = this.db.prepare("SELECT request_id, payload FROM usage_requests WHERE created_at IS NULL AND status IS NULL").all() as Array<{ request_id: string; payload: string }>;
    if (unindexed.length > 0) {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        const update = this.db.prepare(`
          UPDATE usage_requests SET
            created_at=?, completed_at=?, first_byte_at=?, status=?, reason_code=?, purpose=?, funding_source=?, record_kind=?,
            input_tokens=?, cache_hit_tokens=?, cache_write_tokens=?, output_tokens=?, supplier_micro_cny=?, user_charged_micro_cny=?
          WHERE request_id=?
        `);
        for (const row of unindexed) {
          const idx = extractIndexedUsageColumns(JSON.parse(row.payload) as Record<string, any>);
          update.run(
            idx.createdAt, idx.completedAt, idx.firstByteAt, idx.status, idx.reasonCode, idx.purpose, idx.fundingSource, idx.recordKind,
            idx.inputTokens, idx.cacheHitTokens, idx.cacheWriteTokens, idx.outputTokens, idx.supplierMicroCny, idx.userChargedMicroCny,
            row.request_id,
          );
        }
        this.db.exec("COMMIT");
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    }
  }

  private ensureRollupTables(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS usage_daily_rollups (
        day_utc TEXT NOT NULL,
        funding_source TEXT NOT NULL,
        purpose TEXT NOT NULL,
        model TEXT NOT NULL,
        requests INTEGER NOT NULL DEFAULT 0,
        completed_requests INTEGER NOT NULL DEFAULT 0,
        failed_requests INTEGER NOT NULL DEFAULT 0,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        cache_hit_tokens INTEGER NOT NULL DEFAULT 0,
        cache_miss_tokens INTEGER NOT NULL DEFAULT 0,
        cache_write_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        supplier_micro_cny INTEGER NOT NULL DEFAULT 0,
        user_charged_micro_cny INTEGER NOT NULL DEFAULT 0,
        estimated_savings_micro_cny INTEGER NOT NULL DEFAULT 0,
        latency_sum_ms INTEGER NOT NULL DEFAULT 0,
        latency_count INTEGER NOT NULL DEFAULT 0,
        ttft_sum_ms INTEGER NOT NULL DEFAULT 0,
        ttft_count INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (day_utc, funding_source, purpose, model)
      );
      CREATE INDEX IF NOT EXISTS usage_daily_rollups_day_idx ON usage_daily_rollups(day_utc);
      CREATE TABLE IF NOT EXISTS usage_rollup_dirty_days (
        day_utc TEXT PRIMARY KEY
      );
      CREATE TABLE IF NOT EXISTS usage_rollup_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
    const backfilled = this.db.prepare("SELECT value FROM usage_rollup_meta WHERE key = 'backfilled_v1'").get() as { value: string } | undefined;
    if (!backfilled) {
      const days = this.db.prepare(
        "SELECT DISTINCT substr(created_at, 1, 10) AS day_utc FROM usage_requests WHERE test_run_id IS NULL AND record_kind IS NULL AND created_at IS NOT NULL",
      ).all() as Array<{ day_utc: string }>;
      if (days.length > 0) {
        this.db.exec("BEGIN IMMEDIATE");
        try {
          const markDirty = this.db.prepare("INSERT OR IGNORE INTO usage_rollup_dirty_days(day_utc) VALUES (?)");
          for (const d of days) {
            if (d.day_utc && /^\d{4}-\d{2}-\d{2}$/.test(d.day_utc)) markDirty.run(d.day_utc);
          }
          this.db.prepare("INSERT OR REPLACE INTO usage_rollup_meta(key, value) VALUES ('backfilled_v1', ?)").run(new Date().toISOString());
          this.db.exec("COMMIT");
        } catch (error) {
          this.db.exec("ROLLBACK");
          throw error;
        }
      } else {
        this.db.prepare("INSERT OR REPLACE INTO usage_rollup_meta(key, value) VALUES ('backfilled_v1', ?)").run(new Date().toISOString());
      }
    }
  }

  /** 将所有脏日期重算并刷入永久日聚合表（精确无漂移，兼容退款与账单核对回改历史日期）。 */
  syncDirtyRollups(): number {
    const dirtyRows = this.db.prepare("SELECT day_utc FROM usage_rollup_dirty_days ORDER BY day_utc ASC").all() as Array<{ day_utc: string }>;
    if (dirtyRows.length === 0) return 0;

    const selectDay = this.db.prepare(`
      SELECT
        funding_source,
        purpose,
        model,
        status,
        created_at,
        completed_at,
        first_byte_at,
        input_tokens,
        cache_hit_tokens,
        cache_write_tokens,
        output_tokens,
        supplier_micro_cny,
        user_charged_micro_cny,
        CASE WHEN COALESCE(cache_hit_tokens, 0) > 0 THEN json_extract(payload, '$.price.prices') ELSE NULL END AS cache_prices_json
      FROM usage_requests
      WHERE test_run_id IS NULL AND record_kind IS NULL AND created_at >= ? AND created_at <= ?
    `);
    const deleteDay = this.db.prepare("DELETE FROM usage_daily_rollups WHERE day_utc = ?");
    const insertRow = this.db.prepare(`
      INSERT INTO usage_daily_rollups(
        day_utc, funding_source, purpose, model,
        requests, completed_requests, failed_requests,
        input_tokens, cache_hit_tokens, cache_miss_tokens, cache_write_tokens, output_tokens,
        supplier_micro_cny, user_charged_micro_cny, estimated_savings_micro_cny,
        latency_sum_ms, latency_count, ttft_sum_ms, ttft_count
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `);
    const clearDirty = this.db.prepare("DELETE FROM usage_rollup_dirty_days WHERE day_utc = ?");

    let synced = 0;
    for (const { day_utc: day } of dirtyRows) {
      const fromIso = `${day}T00:00:00.000Z`;
      const toIso = `${day}T23:59:59.999Z`;
      const buckets = new Map<string, {
        funding: string;
        purpose: string;
        model: string;
        requests: number;
        completed: number;
        failed: number;
        input: number;
        hit: number;
        miss: number;
        write: number;
        output: number;
        supplierMicro: number;
        userMicro: number;
        savingsMicro: number;
        latSum: number;
        latCount: number;
        ttftSum: number;
        ttftCount: number;
      }>();

      const iter = selectDay.iterate(fromIso, toIso) as IterableIterator<{
        funding_source: string | null;
        purpose: string | null;
        model: string | null;
        status: string | null;
        created_at: string;
        completed_at: string | null;
        first_byte_at: string | null;
        input_tokens: number | null;
        cache_hit_tokens: number | null;
        cache_write_tokens: number | null;
        output_tokens: number | null;
        supplier_micro_cny: number | null;
        user_charged_micro_cny: number | null;
        cache_prices_json: string | null;
      }>;

      for (const row of iter) {
        const funding = row.funding_source || "unknown";
        const purpose = row.purpose || "unknown";
        const model = row.model || "unknown";
        const key = `${funding}\0${purpose}\0${model}`;
        let b = buckets.get(key);
        if (!b) {
          b = {
            funding, purpose, model,
            requests: 0, completed: 0, failed: 0,
            input: 0, hit: 0, miss: 0, write: 0, output: 0,
            supplierMicro: 0, userMicro: 0, savingsMicro: 0,
            latSum: 0, latCount: 0, ttftSum: 0, ttftCount: 0,
          };
          buckets.set(key, b);
        }
        const inp = row.input_tokens ?? 0;
        const hit = row.cache_hit_tokens ?? 0;
        const wrt = row.cache_write_tokens ?? 0;
        const miss = Math.max(0, inp - hit - wrt);
        const out = row.output_tokens ?? 0;
        const lat = row.status !== "local_rejected" ? safeDurationMs(row.created_at, row.completed_at) : null;
        const ttft = row.status !== "local_rejected" ? safeDurationMs(row.created_at, row.first_byte_at) : null;
        b.requests += 1;
        if (row.status === "completed" || row.status === "budget_stopped" || row.status === "aborted_estimated") b.completed += 1;
        if (row.status === "failed" || row.status === "rejected" || row.status === "unknown") b.failed += 1;
        b.input += inp;
        b.hit += hit;
        b.miss += miss;
        b.write += wrt;
        b.output += out;
        b.supplierMicro += row.supplier_micro_cny ?? 0;
        b.userMicro += row.user_charged_micro_cny ?? 0;
        b.savingsMicro += row.cache_prices_json ? estimateRowCacheSavingsMicroCny(hit, inp, row.cache_prices_json) : 0;
        if (lat !== null) { b.latSum += lat; b.latCount += 1; }
        if (ttft !== null) { b.ttftSum += ttft; b.ttftCount += 1; }
      }

      this.db.exec("BEGIN IMMEDIATE");
      try {
        deleteDay.run(day);
        for (const b of buckets.values()) {
          insertRow.run(
            day, b.funding, b.purpose, b.model,
            b.requests, b.completed, b.failed,
            b.input, b.hit, b.miss, b.write, b.output,
            b.supplierMicro, b.userMicro, b.savingsMicro,
            b.latSum, b.latCount, b.ttftSum, b.ttftCount,
          );
        }
        clearDirty.run(day);
        this.db.exec("COMMIT");
        synced += 1;
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    }
    return synced;
  }

  collect(event: { id: string; request_id: string; payload: string }): void {
    const data = JSON.parse(event.payload);
    const idx = extractIndexedUsageColumns(data);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      // usage_events 仅作 event_id 幂等去重锚点，不再冗余复制整份 JSON payload（空串兼容既有 NOT NULL 列）。
      const inserted = this.db.prepare("INSERT OR IGNORE INTO usage_events(event_id, request_id, payload) VALUES (?,?,?)").run(event.id, event.request_id, "");
      if (inserted.changes) {
        this.db.prepare(`
          INSERT INTO usage_requests(
            request_id, event_id, instance_id, environment, user_id, task_id, model, test_run_id, payload,
            created_at, completed_at, first_byte_at, status, reason_code, purpose, funding_source, record_kind,
            input_tokens, cache_hit_tokens, cache_write_tokens, output_tokens, supplier_micro_cny, user_charged_micro_cny
          ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
          ON CONFLICT(request_id) DO UPDATE SET
            event_id=excluded.event_id,
            payload=excluded.payload,
            created_at=excluded.created_at,
            completed_at=excluded.completed_at,
            first_byte_at=excluded.first_byte_at,
            status=excluded.status,
            reason_code=excluded.reason_code,
            purpose=excluded.purpose,
            funding_source=excluded.funding_source,
            record_kind=excluded.record_kind,
            input_tokens=excluded.input_tokens,
            cache_hit_tokens=excluded.cache_hit_tokens,
            cache_write_tokens=excluded.cache_write_tokens,
            output_tokens=excluded.output_tokens,
            supplier_micro_cny=excluded.supplier_micro_cny,
            user_charged_micro_cny=excluded.user_charged_micro_cny
          WHERE COALESCE(json_extract(excluded.payload,'$.revision'),0) >= COALESCE(json_extract(usage_requests.payload,'$.revision'),0)`)
          .run(
            event.request_id, event.id, data.instanceId, data.environment, data.userId, data.workflowRunId ?? null, data.requestedModel, data.testRunId ?? null, event.payload,
            idx.createdAt, idx.completedAt, idx.firstByteAt, idx.status, idx.reasonCode, idx.purpose, idx.fundingSource, idx.recordKind,
            idx.inputTokens, idx.cacheHitTokens, idx.cacheWriteTokens, idx.outputTokens, idx.supplierMicroCny, idx.userChargedMicroCny,
          );
        if (!data.testRunId && !idx.recordKind && idx.createdAt && idx.createdAt.length >= 10) {
          this.db.prepare("INSERT OR IGNORE INTO usage_rollup_dirty_days(day_utc) VALUES (?)").run(idx.createdAt.slice(0, 10));
        }
      }
      this.db.exec("COMMIT");
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }

  list(filters: UsageAuditFilters = {}): unknown[] {
    const { whereSql, params } = buildUsageWhereClause(filters, "request_id");
    return (this.db.prepare(`SELECT payload FROM usage_requests ${whereSql} ORDER BY rowid DESC`).all(...params) as { payload: string }[]).map(row => JSON.parse(row.payload));
  }

  listByRefs(userId: string, workflowRunIds: readonly string[], physicalRequestIds: readonly string[]): unknown[] {
    const runIds = [...new Set(workflowRunIds.filter((id) => typeof id === "string" && id.length > 0))];
    const reqIds = [...new Set(physicalRequestIds.filter((id) => typeof id === "string" && id.length > 0))];
    if (!userId || (runIds.length === 0 && reqIds.length === 0)) return [];
    const byRequestId = new Map<string, { rowId: number; payload: string }>();
    const collect = (column: "task_id" | "request_id", ids: readonly string[]) => {
      for (let start = 0; start < ids.length; start += 500) {
        const chunk = ids.slice(start, start + 500);
        const placeholders = chunk.map(() => "?").join(", ");
        const rows = this.db.prepare(
          `SELECT rowid AS row_id, request_id, payload FROM usage_requests WHERE user_id = ? AND ${column} IN (${placeholders})`,
        ).all(userId, ...chunk) as Array<{ row_id: number; request_id: string; payload: string }>;
        for (const row of rows) {
          byRequestId.set(row.request_id, { rowId: row.row_id, payload: row.payload });
        }
      }
    };
    if (runIds.length > 0) collect("task_id", runIds);
    if (reqIds.length > 0) collect("request_id", reqIds);
    return [...byRequestId.values()]
      .sort((a, b) => b.rowId - a.rowId)
      .map((entry) => JSON.parse(entry.payload));
  }

  summarizeFiltered(filters: UsageAuditFilters = {}): AdminUsageSummary {
    const { whereSql, params } = buildUsageWhereClause(filters, "request_id");
    const row = this.db.prepare(`
      SELECT
        COUNT(*) AS total_requests,
        COALESCE(SUM(CASE WHEN status IN ('completed', 'budget_stopped', 'aborted_estimated') THEN 1 ELSE 0 END), 0) AS completed_requests,
        COALESCE(SUM(COALESCE(supplier_micro_cny, 0)), 0) AS supplier_micro,
        COALESCE(SUM(COALESCE(user_charged_micro_cny, 0)), 0) AS user_micro,
        COALESCE(SUM(CASE WHEN funding_source = 'platform' AND test_run_id IS NULL AND supplier_micro_cny IS NOT NULL THEN supplier_micro_cny - COALESCE(user_charged_micro_cny, 0) ELSE 0 END), 0) AS diff_micro,
        COALESCE(SUM(COALESCE(input_tokens, 0)), 0) AS input_tokens,
        COALESCE(SUM(COALESCE(cache_hit_tokens, 0)), 0) AS cache_hit_tokens,
        COALESCE(SUM(COALESCE(output_tokens, 0)), 0) AS output_tokens,
        COALESCE(SUM(CASE WHEN status = 'unknown' THEN 1 ELSE 0 END), 0) AS unknown_count
      FROM usage_requests
      ${whereSql}
    `).get(...params) as {
      total_requests: number;
      completed_requests: number;
      supplier_micro: number;
      user_micro: number;
      diff_micro: number;
      input_tokens: number;
      cache_hit_tokens: number;
      output_tokens: number;
      unknown_count: number;
    };
    return {
      requests: row.total_requests ?? 0,
      completedRequests: row.completed_requests ?? 0,
      supplierSpendCny: roundCny6(row.supplier_micro ?? 0),
      userChargedCny: roundCny6(row.user_micro ?? 0),
      platformDifferenceCny: roundCny6(row.diff_micro ?? 0),
      inputTokens: row.input_tokens ?? 0,
      cacheHitTokens: row.cache_hit_tokens ?? 0,
      outputTokens: row.output_tokens ?? 0,
      pendingCount: row.unknown_count ?? 0,
    };
  }

  listPage(
    filters: UsageAuditFilters = {},
    options: { limit: number; cursorRowId?: number; page?: number },
  ): { items: unknown[]; total: number; lastRowId: number | null; hasMore: boolean; page: number; pageSize: number; totalPages: number } {
    const { whereSql, params, clauses } = buildUsageWhereClause(filters, "request_id");
    const total = (this.db.prepare(`SELECT COUNT(*) AS n FROM usage_requests ${whereSql}`).get(...params) as { n: number }).n;
    const totalPages = Math.max(1, Math.ceil(total / options.limit));

    if (options.page !== undefined && options.cursorRowId === undefined) {
      const page = Math.min(Math.max(1, options.page), totalPages);
      const offset = (page - 1) * options.limit;
      const rows = this.db.prepare(
        `SELECT rowid AS row_id, payload FROM usage_requests ${whereSql} ORDER BY rowid DESC LIMIT ? OFFSET ?`,
      ).all(...params, options.limit, offset) as Array<{ row_id: number; payload: string }>;
      const hasMore = page < totalPages;
      return {
        items: rows.map((row) => JSON.parse(row.payload)),
        total,
        lastRowId: hasMore ? (rows.at(-1)?.row_id ?? null) : null,
        hasMore,
        page,
        pageSize: options.limit,
        totalPages,
      };
    }

    const pageWhere = [...clauses];
    const pageParams = [...params];
    if (options.cursorRowId !== undefined) {
      pageWhere.push("rowid < ?");
      pageParams.push(options.cursorRowId);
    }
    const pageSql = pageWhere.length ? `WHERE ${pageWhere.join(" AND ")}` : "";
    const rows = this.db.prepare(`SELECT rowid AS row_id, payload FROM usage_requests ${pageSql} ORDER BY rowid DESC LIMIT ?`)
      .all(...pageParams, options.limit + 1) as Array<{ row_id: number; payload: string }>;
    const hasMore = rows.length > options.limit;
    const pageRows = hasMore ? rows.slice(0, options.limit) : rows;
    return {
      items: pageRows.map((row) => JSON.parse(row.payload)),
      total,
      lastRowId: hasMore ? (pageRows.at(-1)?.row_id ?? null) : null,
      hasMore,
      page: 1,
      pageSize: options.limit,
      totalPages,
    };
  }

  listGroupedByTask(
    filters: UsageAuditFilters = {},
    options: { page: number; pageSize: number },
  ): { groups: UsageTaskGroupRow[]; total: number; page: number; pageSize: number; totalPages: number } {
    const { whereSql, params, clauses } = buildUsageWhereClause(filters, "request_id");
    const countRow = this.db.prepare(
      `SELECT COUNT(DISTINCT COALESCE(NULLIF(task_id, ''), request_id)) AS n FROM usage_requests ${whereSql}`,
    ).get(...params) as { n: number };
    const total = countRow?.n ?? 0;
    const totalPages = Math.max(1, Math.ceil(total / options.pageSize));
    const page = Math.min(Math.max(1, options.page), totalPages);
    const offset = (page - 1) * options.pageSize;

    const groupRows = this.db.prepare(`
      SELECT
        COALESCE(NULLIF(task_id, ''), request_id) AS group_key,
        MAX(task_id) AS task_id,
        MAX(user_id) AS user_id,
        MIN(created_at) AS first_created_at,
        MAX(created_at) AS last_created_at,
        COUNT(*) AS request_count,
        COALESCE(SUM(CASE WHEN status IN ('completed', 'budget_stopped', 'aborted_estimated') THEN 1 ELSE 0 END), 0) AS completed_count,
        COALESCE(SUM(CASE WHEN status IN ('failed', 'rejected', 'unknown') THEN 1 ELSE 0 END), 0) AS failed_count,
        COALESCE(SUM(COALESCE(input_tokens, 0)), 0) AS input_tokens,
        COALESCE(SUM(COALESCE(cache_hit_tokens, 0)), 0) AS cache_hit_tokens,
        COALESCE(SUM(COALESCE(output_tokens, 0)), 0) AS output_tokens,
        COALESCE(SUM(COALESCE(supplier_micro_cny, 0)), 0) AS supplier_micro,
        COALESCE(SUM(COALESCE(user_charged_micro_cny, 0)), 0) AS user_micro,
        MAX(rowid) AS latest_rowid
      FROM usage_requests
      ${whereSql}
      GROUP BY group_key
      ORDER BY latest_rowid DESC
      LIMIT ? OFFSET ?
    `).all(...params, options.pageSize, offset) as Array<{
      group_key: string;
      task_id: string | null;
      user_id: string;
      first_created_at: string | null;
      last_created_at: string | null;
      request_count: number;
      completed_count: number;
      failed_count: number;
      input_tokens: number;
      cache_hit_tokens: number;
      output_tokens: number;
      supplier_micro: number;
      user_micro: number;
      latest_rowid: number;
    }>;

    if (groupRows.length === 0) {
      return { groups: [], total, page, pageSize: options.pageSize, totalPages };
    }

    const taskGroupIds = [...new Set(groupRows.map((g) => g.task_id).filter((id): id is string => Boolean(id)))];
    const standaloneReqIds = [...new Set(groupRows.filter((g) => !g.task_id).map((g) => g.group_key))];
    const keyMatchers: string[] = [];
    const detailParams: Array<string | number> = [];
    if (taskGroupIds.length > 0) {
      keyMatchers.push(`task_id IN (${taskGroupIds.map(() => "?").join(", ")})`);
      detailParams.push(...taskGroupIds);
    }
    if (standaloneReqIds.length > 0) {
      keyMatchers.push(`((task_id IS NULL OR task_id = '') AND request_id IN (${standaloneReqIds.map(() => "?").join(", ")}))`);
      detailParams.push(...standaloneReqIds);
    }
    const detailClauses = [`(${keyMatchers.join(" OR ")})`, ...clauses];
    detailParams.push(...params);
    const detailRows = this.db.prepare(`
      SELECT COALESCE(NULLIF(task_id, ''), request_id) AS group_key, payload
      FROM usage_requests
      WHERE ${detailClauses.join(" AND ")}
      ORDER BY rowid DESC
    `).all(...detailParams) as Array<{ group_key: string; payload: string }>;

    const detailsByKey = new Map<string, Array<Record<string, any>>>();
    for (const d of detailRows) {
      let arr = detailsByKey.get(d.group_key);
      if (!arr) {
        arr = [];
        detailsByKey.set(d.group_key, arr);
      }
      arr.push(JSON.parse(d.payload) as Record<string, any>);
    }

    const groups: UsageTaskGroupRow[] = groupRows.map((g) => {
      const reqs = detailsByKey.get(g.group_key) ?? [];
      const purposes = [...new Set(reqs.map((r) => String(r.purpose || r.recordKind || "unknown")))];
      const models = [...new Set(reqs.map((r) => String(r.returnedModel || r.requestedModel || "unknown")))];
      const fundingSources = [...new Set(reqs.map((r) => String(r.fundingSource || "unknown")))];
      const statuses = [...new Set(reqs.map((r) => String(r.status || "unknown")))];
      const hasAnomalyStatus = g.failed_count > 0 || statuses.some((s) => s !== "completed");
      return {
        groupKey: g.group_key,
        taskId: g.task_id || null,
        userId: g.user_id,
        startedAt: g.first_created_at ?? "",
        lastCreatedAt: g.last_created_at ?? "",
        requestCount: g.request_count,
        completedCount: g.completed_count,
        failedCount: g.failed_count,
        purposes,
        models,
        fundingSources,
        statuses,
        totalInputTokens: g.input_tokens,
        totalCacheHitTokens: g.cache_hit_tokens,
        totalOutputTokens: g.output_tokens,
        totalSpendCny: roundCny6(g.supplier_micro),
        totalUserChargedCny: roundCny6(g.user_micro),
        hasAnomalyStatus,
        requests: reqs,
      };
    });

    return { groups, total, page, pageSize: options.pageSize, totalPages };
  }

  /** Cross-ID helper: find matching userIds from a partial/exact taskId or requestId. */
  findUserIdsByTaskOrRequest(q: string, limit = 100): string[] {
    const clean = q.trim().toLowerCase();
    if (!clean || clean.length < 3) return [];
    const rows = this.db.prepare(`
      SELECT DISTINCT user_id
      FROM usage_requests
      WHERE test_run_id IS NULL
        AND (INSTR(LOWER(request_id), ?) > 0 OR INSTR(LOWER(COALESCE(task_id, '')), ?) > 0)
      LIMIT ?
    `).all(clean, clean, limit) as Array<{ user_id: string }>;
    return rows.map((r) => r.user_id).filter(Boolean);
  }

  /** Cross-ID helper: find matching taskIds from a partial/exact requestId. */
  findTaskIdsByRequestId(q: string, limit = 100): string[] {
    const clean = q.trim().toLowerCase();
    if (!clean || clean.length < 3) return [];
    const rows = this.db.prepare(`
      SELECT DISTINCT task_id
      FROM usage_requests
      WHERE test_run_id IS NULL AND task_id IS NOT NULL AND task_id != '' AND INSTR(LOWER(request_id), ?) > 0
      LIMIT ?
    `).all(clean, limit) as Array<{ task_id: string }>;
    return rows.map((r) => r.task_id).filter(Boolean);
  }

  /** Global command search across physical requests (supports requestId, taskId, model, userId, resolvedUserIds). */
  searchRequests(q: string, limit = 8, resolvedUserIds: string[] = []): Array<{
    physicalRequestId: string;
    userId: string;
    taskId: string | null;
    model: string;
    purpose: string | null;
    fundingSource: string | null;
    status: string;
    userChargedCny: number;
    createdAt: string | null;
    matchedBy: string;
  }> {
    const clean = q.trim().toLowerCase();
    if (!clean) return [];
    const subClauses = [
      "INSTR(LOWER(request_id), ?) > 0",
      "INSTR(LOWER(COALESCE(task_id, '')), ?) > 0",
      "INSTR(LOWER(COALESCE(model, '')), ?) > 0",
      "INSTR(LOWER(COALESCE(user_id, '')), ?) > 0",
    ];
    const params: Array<string | number> = [clean, clean, clean, clean];
    if (resolvedUserIds.length > 0) {
      const capped = resolvedUserIds.slice(0, 100);
      subClauses.push(`user_id IN (${capped.map(() => "?").join(", ")})`);
      params.push(...capped);
    }
    params.push(limit);
    const rows = this.db.prepare(`
      SELECT request_id, user_id, task_id, model, purpose, funding_source, status, user_charged_micro_cny, created_at
      FROM usage_requests
      WHERE test_run_id IS NULL AND (${subClauses.join(" OR ")})
      ORDER BY rowid DESC
      LIMIT ?
    `).all(...params) as Array<{
      request_id: string;
      user_id: string;
      task_id: string | null;
      model: string;
      purpose: string | null;
      funding_source: string | null;
      status: string | null;
      user_charged_micro_cny: number | null;
      created_at: string | null;
    }>;
    return rows.map((r) => ({
      physicalRequestId: r.request_id,
      userId: r.user_id,
      taskId: r.task_id,
      model: r.model,
      purpose: r.purpose,
      fundingSource: r.funding_source,
      status: r.status ?? "unknown",
      userChargedCny: roundCny6(r.user_charged_micro_cny ?? 0),
      createdAt: r.created_at,
      matchedBy: r.request_id.toLowerCase().includes(clean)
        ? "requestId"
        : (r.task_id ?? "").toLowerCase().includes(clean)
          ? "taskId"
          : r.model.toLowerCase().includes(clean)
            ? "model"
            : "account",
    }));
  }

  /** Single-user aggregate usage summary for User 360° profile. */
  userUsageSummary(userId: string): {
    totalRequests: number;
    completedRequests: number;
    failedRequests: number;
    platformRequests: number;
    personalRequests: number;
    subscriptionRequests: number;
    infraRequests: number;
    totalSupplierSpendCny: number;
    totalUserChargedCny: number;
    totalInputTokens: number;
    totalCacheHitTokens: number;
    totalOutputTokens: number;
    weightedCacheHitRate: number;
    byPurpose: Array<{ purpose: string; requests: number; spendCny: number; inputTokens: number; outputTokens: number }>;
    byModel: Array<{ model: string; requests: number; spendCny: number }>;
    dailySeries: Array<{ date: string; requests: number; spendCny: number }>;
  } {
    const totals = this.db.prepare(`
      SELECT
        COUNT(*) AS total_requests,
        COALESCE(SUM(CASE WHEN status IN ('completed', 'budget_stopped', 'aborted_estimated') THEN 1 ELSE 0 END), 0) AS completed_requests,
        COALESCE(SUM(CASE WHEN status IN ('failed', 'rejected', 'unknown') THEN 1 ELSE 0 END), 0) AS failed_requests,
        COALESCE(SUM(CASE WHEN funding_source = 'platform' THEN 1 ELSE 0 END), 0) AS platform_requests,
        COALESCE(SUM(CASE WHEN funding_source = 'personal' THEN 1 ELSE 0 END), 0) AS personal_requests,
        COALESCE(SUM(CASE WHEN funding_source = 'subscription' THEN 1 ELSE 0 END), 0) AS subscription_requests,
        COALESCE(SUM(CASE WHEN funding_source = 'infrastructure' OR record_kind IS NOT NULL THEN 1 ELSE 0 END), 0) AS infra_requests,
        COALESCE(SUM(COALESCE(supplier_micro_cny, 0)), 0) AS supplier_micro,
        COALESCE(SUM(COALESCE(user_charged_micro_cny, 0)), 0) AS user_micro,
        COALESCE(SUM(COALESCE(input_tokens, 0)), 0) AS input_tokens,
        COALESCE(SUM(COALESCE(cache_hit_tokens, 0)), 0) AS cache_hit_tokens,
        COALESCE(SUM(COALESCE(output_tokens, 0)), 0) AS output_tokens
      FROM usage_requests
      WHERE user_id = ? AND test_run_id IS NULL
    `).get(userId) as Record<string, number>;

    const byPurpose = (this.db.prepare(`
      SELECT
        COALESCE(purpose, record_kind, 'unknown') AS purpose,
        COUNT(*) AS requests,
        COALESCE(SUM(COALESCE(supplier_micro_cny, 0)), 0) AS spend_micro,
        COALESCE(SUM(COALESCE(input_tokens, 0)), 0) AS input_tokens,
        COALESCE(SUM(COALESCE(output_tokens, 0)), 0) AS output_tokens
      FROM usage_requests
      WHERE user_id = ? AND test_run_id IS NULL
      GROUP BY COALESCE(purpose, record_kind, 'unknown')
      ORDER BY spend_micro DESC, requests DESC
    `).all(userId) as Array<{ purpose: string; requests: number; spend_micro: number; input_tokens: number; output_tokens: number }>)
      .map((r) => ({
        purpose: r.purpose,
        requests: r.requests,
        spendCny: roundCny6(r.spend_micro),
        inputTokens: r.input_tokens,
        outputTokens: r.output_tokens,
      }));

    const byModel = (this.db.prepare(`
      SELECT
        COALESCE(model, 'unknown') AS model,
        COUNT(*) AS requests,
        COALESCE(SUM(COALESCE(supplier_micro_cny, 0)), 0) AS spend_micro
      FROM usage_requests
      WHERE user_id = ? AND test_run_id IS NULL
      GROUP BY COALESCE(model, 'unknown')
      ORDER BY spend_micro DESC, requests DESC
    `).all(userId) as Array<{ model: string; requests: number; spend_micro: number }>)
      .map((r) => ({
        model: r.model,
        requests: r.requests,
        spendCny: roundCny6(r.spend_micro),
      }));

    const dailySeries = (this.db.prepare(`
      SELECT
        substr(created_at, 1, 10) AS date,
        COUNT(*) AS requests,
        COALESCE(SUM(COALESCE(supplier_micro_cny, 0)), 0) AS spend_micro
      FROM usage_requests
      WHERE user_id = ? AND test_run_id IS NULL AND created_at IS NOT NULL
      GROUP BY date
      ORDER BY date ASC
    `).all(userId) as Array<{ date: string; requests: number; spend_micro: number }>)
      .map((r) => ({
        date: r.date,
        requests: r.requests,
        spendCny: roundCny6(r.spend_micro),
      }));

    const inputTokens = totals?.input_tokens ?? 0;
    const cacheHitTokens = totals?.cache_hit_tokens ?? 0;
    return {
      totalRequests: totals?.total_requests ?? 0,
      completedRequests: totals?.completed_requests ?? 0,
      failedRequests: totals?.failed_requests ?? 0,
      platformRequests: totals?.platform_requests ?? 0,
      personalRequests: totals?.personal_requests ?? 0,
      subscriptionRequests: totals?.subscription_requests ?? 0,
      infraRequests: totals?.infra_requests ?? 0,
      totalSupplierSpendCny: roundCny6(totals?.supplier_micro ?? 0),
      totalUserChargedCny: roundCny6(totals?.user_micro ?? 0),
      totalInputTokens: inputTokens,
      totalCacheHitTokens: cacheHitTokens,
      totalOutputTokens: totals?.output_tokens ?? 0,
      weightedCacheHitRate: inputTokens > 0 ? cacheHitTokens / inputTokens : 0,
      byPurpose,
      byModel,
      dailySeries,
    };
  }

  /** Status & reason breakdown across a time window (for Analytics / Overview). */
  callStatusBreakdown(fromIso: string, toIso: string): Array<{ status: string; reasonCode: string | null; count: number }> {
    return (this.db.prepare(`
      SELECT COALESCE(status, 'unknown') AS status, reason_code, COUNT(*) AS count
      FROM usage_requests
      WHERE test_run_id IS NULL AND created_at >= ? AND created_at <= ?
      GROUP BY status, reason_code
      ORDER BY count DESC
      LIMIT 30
    `).all(fromIso, toIso) as Array<{ status: string; reason_code: string | null; count: number }>).map((r) => ({
      status: r.status,
      reasonCode: r.reason_code,
      count: r.count,
    }));
  }

  /** Foreground Q&A request counts by user (covers pre-telemetry / multi-year permanent usage). */
  historicalForegroundQuestionCountsByUser(fromIso: string, toIso: string): Map<string, number> {
    const out = new Map<string, number>();
    const placeholders = FOREGROUND_QA_PURPOSES.map(() => "?").join(", ");
    const rows = this.db.prepare(`
      SELECT user_id, COUNT(*) AS n
      FROM usage_requests
      WHERE test_run_id IS NULL
        AND record_kind IS NULL
        AND status != 'local_rejected'
        AND purpose IN (${placeholders})
        AND created_at >= ? AND created_at <= ?
      GROUP BY user_id
    `).all(...FOREGROUND_QA_PURPOSES, fromIso, toIso) as Array<{ user_id: string; n: number }>;
    for (const r of rows) {
      if (r.user_id && r.n > 0) out.set(r.user_id, r.n);
    }
    return out;
  }

  /** Earliest usage day per user (calibrates true first-active day across full history). */
  firstUsageDayByUser(toIso: string): Map<string, string> {
    const out = new Map<string, string>();
    const rows = this.db.prepare(`
      SELECT user_id, MIN(substr(created_at, 1, 10)) AS first_day
      FROM usage_requests
      WHERE test_run_id IS NULL AND created_at IS NOT NULL AND created_at <= ?
      GROUP BY user_id
    `).all(toIso) as Array<{ user_id: string; first_day: string | null }>;
    for (const r of rows) {
      if (r.user_id && r.first_day) out.set(r.user_id, r.first_day);
    }
    return out;
  }

  /** Historical daily active user counts derived from usage_requests (covers pre-telemetry history!). */
  historicalDailyUsageActivity(fromDay: string, toDay: string): Map<string, { users: Set<string>; requests: number }> {
    const out = new Map<string, { users: Set<string>; requests: number }>();
    const iter = this.db.prepare(`
      SELECT substr(created_at, 1, 10) AS day_utc, user_id, COUNT(*) AS n
      FROM usage_requests
      WHERE test_run_id IS NULL AND created_at >= ? AND created_at <= ?
      GROUP BY day_utc, user_id
    `).iterate(`${fromDay}T00:00:00.000Z`, `${toDay}T23:59:59.999Z`) as IterableIterator<{ day_utc: string; user_id: string; n: number }>;
    for (const row of iter) {
      let bucket = out.get(row.day_utc);
      if (!bucket) {
        bucket = { users: new Set(), requests: 0 };
        out.set(row.day_utc, bucket);
      }
      bucket.users.add(row.user_id);
      bucket.requests += row.n;
    }
    return out;
  }

  /**
   * 长期多年度成本与缓存指标查询：
   * - 1 天滚动 24 小时走实时表精确计算；
   * - 7 天 / 30 天 / 90 天 / 半年 / 1 年 / 全部 / 自定义区间优先读永久日聚合表 `usage_daily_rollups`
   *   （毫秒级支撑数年数据，仅同步脏日），再补足轻量分组/Top10/状态与延迟分位数。
   */
  costMetrics(options: CostMetricsQueryOptions): CostMetricsReport {
    this.syncDirtyRollups();
    const earliestRollup = this.db.prepare("SELECT MIN(day_utc) AS min_day FROM usage_daily_rollups").get() as { min_day: string | null } | undefined;
    const earliestDataDate = earliestRollup?.min_day ?? null;
    const win = resolveDateWindow(earliestDataDate, options);

    if (win.range === "1d") {
      return computeCostMetricsFromTable(this.db, "usage_requests", options);
    }

    const bucketKeys = enumerateBucketKeys(win.fromDay, win.toDay, win.granularity);
    const dates = enumerateBucketKeys(win.fromDay, win.toDay, "day");

    const whereClauses = ["day_utc >= ?", "day_utc <= ?"];
    const whereParams: string[] = [win.fromDay, win.toDay];
    if (options.source === "platform") {
      whereClauses.push("funding_source = 'platform'");
    } else if (options.source === "personal") {
      whereClauses.push("funding_source IN ('personal', 'subscription')");
    }

    const rollupRows = this.db.prepare(`
      SELECT
        day_utc, funding_source, purpose, model,
        requests, completed_requests, failed_requests,
        input_tokens, cache_hit_tokens, cache_miss_tokens, cache_write_tokens, output_tokens,
        supplier_micro_cny, user_charged_micro_cny, estimated_savings_micro_cny,
        latency_sum_ms, latency_count, ttft_sum_ms, ttft_count
      FROM usage_daily_rollups
      WHERE ${whereClauses.join(" AND ")}
    `).all(...whereParams) as Array<{
      day_utc: string;
      funding_source: string;
      purpose: string;
      model: string;
      requests: number;
      completed_requests: number;
      failed_requests: number;
      input_tokens: number;
      cache_hit_tokens: number;
      cache_miss_tokens: number;
      cache_write_tokens: number;
      output_tokens: number;
      supplier_micro_cny: number;
      user_charged_micro_cny: number;
      estimated_savings_micro_cny: number;
      latency_sum_ms: number;
      latency_count: number;
      ttft_sum_ms: number;
      ttft_count: number;
    }>;

    let requests = 0;
    let completedRequests = 0;
    let totalSpendMicro = 0;
    let totalUserChargedMicro = 0;
    let inputTokens = 0;
    let cacheHitTokens = 0;
    let cacheMissTokens = 0;
    let cacheWriteTokens = 0;
    let outputTokens = 0;
    let estimatedSavingsMicro = 0;

    const byPurposeMap = new Map<string, {
      purpose: string;
      requests: number;
      inputTokens: number;
      cacheHitTokens: number;
      cacheMissTokens: number;
      cacheWriteTokens: number;
      outputTokens: number;
      spendMicro: number;
      savingsMicro: number;
    }>();
    const byModelMap = new Map<string, {
      model: string;
      requests: number;
      inputTokens: number;
      cacheHitTokens: number;
      outputTokens: number;
      spendMicro: number;
    }>();
    const byFundingMap = new Map<string, {
      fundingSource: string;
      requests: number;
      spendMicro: number;
      userChargedMicro: number;
      inputTokens: number;
      outputTokens: number;
    }>();
    const dailyMap = new Map(dates.slice(-60).map((date) => [date, {
      date,
      requests: 0,
      spendMicro: 0,
      userChargedMicro: 0,
      inputTokens: 0,
      cacheHitTokens: 0,
      outputTokens: 0,
    }]));
    const seriesMap = new Map(bucketKeys.map((bucket) => [bucket, {
      bucket,
      requests: 0,
      completedRequests: 0,
      failedRequests: 0,
      spendMicro: 0,
      userChargedMicro: 0,
      inputTokens: 0,
      cacheHitTokens: 0,
      outputTokens: 0,
      savingsMicro: 0,
      latencySumMs: 0,
      latencyCount: 0,
      ttftSumMs: 0,
      ttftCount: 0,
    }]));

    for (const r of rollupRows) {
      requests += r.requests;
      completedRequests += r.completed_requests;
      totalSpendMicro += r.supplier_micro_cny;
      totalUserChargedMicro += r.user_charged_micro_cny;
      inputTokens += r.input_tokens;
      cacheHitTokens += r.cache_hit_tokens;
      cacheMissTokens += r.cache_miss_tokens;
      cacheWriteTokens += r.cache_write_tokens;
      outputTokens += r.output_tokens;
      estimatedSavingsMicro += r.estimated_savings_micro_cny;

      let p = byPurposeMap.get(r.purpose);
      if (!p) {
        p = { purpose: r.purpose, requests: 0, inputTokens: 0, cacheHitTokens: 0, cacheMissTokens: 0, cacheWriteTokens: 0, outputTokens: 0, spendMicro: 0, savingsMicro: 0 };
        byPurposeMap.set(r.purpose, p);
      }
      p.requests += r.requests;
      p.inputTokens += r.input_tokens;
      p.cacheHitTokens += r.cache_hit_tokens;
      p.cacheMissTokens += r.cache_miss_tokens;
      p.cacheWriteTokens += r.cache_write_tokens;
      p.outputTokens += r.output_tokens;
      p.spendMicro += r.supplier_micro_cny;
      p.savingsMicro += r.estimated_savings_micro_cny;

      let m = byModelMap.get(r.model);
      if (!m) {
        m = { model: r.model, requests: 0, inputTokens: 0, cacheHitTokens: 0, outputTokens: 0, spendMicro: 0 };
        byModelMap.set(r.model, m);
      }
      m.requests += r.requests;
      m.inputTokens += r.input_tokens;
      m.cacheHitTokens += r.cache_hit_tokens;
      m.outputTokens += r.output_tokens;
      m.spendMicro += r.supplier_micro_cny;

      let f = byFundingMap.get(r.funding_source);
      if (!f) {
        f = { fundingSource: r.funding_source, requests: 0, spendMicro: 0, userChargedMicro: 0, inputTokens: 0, outputTokens: 0 };
        byFundingMap.set(r.funding_source, f);
      }
      f.requests += r.requests;
      f.spendMicro += r.supplier_micro_cny;
      f.userChargedMicro += r.user_charged_micro_cny;
      f.inputTokens += r.input_tokens;
      f.outputTokens += r.output_tokens;

      const d = dailyMap.get(r.day_utc);
      if (d) {
        d.requests += r.requests;
        d.spendMicro += r.supplier_micro_cny;
        d.userChargedMicro += r.user_charged_micro_cny;
        d.inputTokens += r.input_tokens;
        d.cacheHitTokens += r.cache_hit_tokens;
        d.outputTokens += r.output_tokens;
      }

      const bKey = bucketKeyForDay(r.day_utc, win.granularity);
      const s = seriesMap.get(bKey);
      if (s) {
        s.requests += r.requests;
        s.completedRequests += r.completed_requests;
        s.failedRequests += r.failed_requests;
        s.spendMicro += r.supplier_micro_cny;
        s.userChargedMicro += r.user_charged_micro_cny;
        s.inputTokens += r.input_tokens;
        s.cacheHitTokens += r.cache_hit_tokens;
        s.outputTokens += r.output_tokens;
        s.savingsMicro += r.estimated_savings_micro_cny;
        s.latencySumMs += r.latency_sum_ms;
        s.latencyCount += r.latency_count;
        s.ttftSumMs += r.ttft_sum_ms;
        s.ttftCount += r.ttft_count;
      }
    }

    // Top 10 accounts & status/reason/latency stats via covered indexed queries on usage_requests (zero payload parsing!)
    const reqClauses = ["test_run_id IS NULL", "record_kind IS NULL", "created_at >= ?", "created_at <= ?"];
    const reqParams: string[] = [win.fromIso, win.toIso];
    if (options.source === "platform") {
      reqClauses.push("funding_source = 'platform'");
    } else if (options.source === "personal") {
      reqClauses.push("funding_source IN ('personal', 'subscription')");
    }
    const reqWhere = reqClauses.join(" AND ");

    const topAccountRows = this.db.prepare(`
      SELECT
        user_id,
        COUNT(*) AS requests,
        COALESCE(SUM(COALESCE(input_tokens, 0)), 0) AS input_tokens,
        COALESCE(SUM(COALESCE(cache_hit_tokens, 0)), 0) AS cache_hit_tokens,
        COALESCE(SUM(COALESCE(output_tokens, 0)), 0) AS output_tokens,
        COALESCE(SUM(COALESCE(supplier_micro_cny, 0)), 0) AS spend_micro,
        COALESCE(SUM(COALESCE(user_charged_micro_cny, 0)), 0) AS user_micro
      FROM usage_requests
      WHERE ${reqWhere}
      GROUP BY user_id
      ORDER BY spend_micro DESC, requests DESC
      LIMIT 10
    `).all(...reqParams) as Array<{
      user_id: string;
      requests: number;
      input_tokens: number;
      cache_hit_tokens: number;
      output_tokens: number;
      spend_micro: number;
      user_micro: number;
    }>;

    const byStatus = (this.db.prepare(`
      SELECT COALESCE(status, 'unknown') AS status, COUNT(*) AS count
      FROM usage_requests
      WHERE ${reqWhere}
      GROUP BY status
      ORDER BY count DESC
    `).all(...reqParams) as Array<{ status: string; count: number }>);

    const byReasonCode = (this.db.prepare(`
      SELECT reason_code AS reasonCode, COUNT(*) AS count
      FROM usage_requests
      WHERE ${reqWhere} AND reason_code IS NOT NULL AND reason_code != ''
      GROUP BY reason_code
      ORDER BY count DESC
      LIMIT 20
    `).all(...reqParams) as Array<{ reasonCode: string; count: number }>);

    const latencySampleRows = this.db.prepare(`
      SELECT created_at, completed_at, first_byte_at
      FROM usage_requests
      WHERE ${reqWhere} AND completed_at IS NOT NULL AND status != 'local_rejected'
      ORDER BY created_at DESC
      LIMIT 5000
    `).all(...reqParams) as Array<{ created_at: string; completed_at: string | null; first_byte_at: string | null }>;
    const latSamples: number[] = [];
    const ttftSamples: number[] = [];
    for (const row of latencySampleRows) {
      const l = safeDurationMs(row.created_at, row.completed_at);
      if (l !== null) latSamples.push(l);
      const t = safeDurationMs(row.created_at, row.first_byte_at);
      if (t !== null) ttftSamples.push(t);
    }
    latSamples.sort((a, b) => a - b);
    ttftSamples.sort((a, b) => a - b);

    const modelsList = (this.db.prepare(
      "SELECT DISTINCT model FROM usage_requests WHERE test_run_id IS NULL AND model IS NOT NULL AND model != '' ORDER BY model ASC LIMIT 200",
    ).all() as Array<{ model: string }>).map((r) => r.model);

    return {
      days: win.days,
      range: win.range,
      granularity: win.granularity,
      earliestDataDate,
      source: options.source,
      from: win.fromIso,
      to: win.toIso,
      summary: {
        requests,
        completedRequests,
        totalSpendCny: roundCny6(totalSpendMicro),
        totalUserChargedCny: roundCny6(totalUserChargedMicro),
        inputTokens,
        cacheHitTokens,
        cacheMissTokens,
        cacheWriteTokens,
        outputTokens,
        weightedCacheHitRate: inputTokens > 0 ? cacheHitTokens / inputTokens : 0,
        estimatedCacheSavingsCny: roundCny6(estimatedSavingsMicro),
      },
      byPurpose: [...byPurposeMap.values()]
        .sort((a, b) => b.spendMicro - a.spendMicro || b.inputTokens - a.inputTokens)
        .map((entry) => ({
          purpose: entry.purpose,
          requests: entry.requests,
          inputTokens: entry.inputTokens,
          cacheHitTokens: entry.cacheHitTokens,
          cacheMissTokens: entry.cacheMissTokens,
          cacheWriteTokens: entry.cacheWriteTokens,
          outputTokens: entry.outputTokens,
          cacheHitRate: entry.inputTokens > 0 ? entry.cacheHitTokens / entry.inputTokens : 0,
          spendCny: roundCny6(entry.spendMicro),
          estimatedSavingsCny: roundCny6(entry.savingsMicro),
        })),
      byModel: [...byModelMap.values()]
        .sort((a, b) => b.spendMicro - a.spendMicro || b.requests - a.requests)
        .map((entry) => ({
          model: entry.model,
          requests: entry.requests,
          inputTokens: entry.inputTokens,
          cacheHitTokens: entry.cacheHitTokens,
          outputTokens: entry.outputTokens,
          cacheHitRate: entry.inputTokens > 0 ? entry.cacheHitTokens / entry.inputTokens : 0,
          spendCny: roundCny6(entry.spendMicro),
        })),
      byFunding: [...byFundingMap.values()]
        .sort((a, b) => b.spendMicro - a.spendMicro || b.requests - a.requests)
        .map((entry) => ({
          fundingSource: entry.fundingSource,
          requests: entry.requests,
          spendCny: roundCny6(entry.spendMicro),
          userChargedCny: roundCny6(entry.userChargedMicro),
          inputTokens: entry.inputTokens,
          outputTokens: entry.outputTokens,
        })),
      byStatus,
      byReasonCode,
      latencyStats: {
        p50LatencyMs: percentile(latSamples, 50),
        p95LatencyMs: percentile(latSamples, 95),
        p50TtftMs: percentile(ttftSamples, 50),
        p95TtftMs: percentile(ttftSamples, 95),
      },
      modelsList,
      daily: [...dailyMap.values()].map((entry) => ({
        date: entry.date,
        requests: entry.requests,
        spendCny: roundCny6(entry.spendMicro),
        userChargedCny: roundCny6(entry.userChargedMicro),
        inputTokens: entry.inputTokens,
        cacheHitTokens: entry.cacheHitTokens,
        outputTokens: entry.outputTokens,
        cacheHitRate: entry.inputTokens > 0 ? entry.cacheHitTokens / entry.inputTokens : 0,
      })),
      series: bucketKeys.map((bucket) => {
        const entry = seriesMap.get(bucket)!;
        return {
          bucket,
          label: formatBucketLabel(bucket, win.granularity),
          requests: entry.requests,
          completedRequests: entry.completedRequests,
          failedRequests: entry.failedRequests,
          spendCny: roundCny6(entry.spendMicro),
          userChargedCny: roundCny6(entry.userChargedMicro),
          inputTokens: entry.inputTokens,
          cacheHitTokens: entry.cacheHitTokens,
          outputTokens: entry.outputTokens,
          cacheHitRate: entry.inputTokens > 0 ? entry.cacheHitTokens / entry.inputTokens : 0,
          estimatedSavingsCny: roundCny6(entry.savingsMicro),
          avgLatencyMs: entry.latencyCount > 0 ? Math.round(entry.latencySumMs / entry.latencyCount) : null,
          avgTtftMs: entry.ttftCount > 0 ? Math.round(entry.ttftSumMs / entry.ttftCount) : null,
        };
      }),
      topAccounts: topAccountRows.map((entry) => ({
        userId: entry.user_id,
        email: null,
        requests: entry.requests,
        inputTokens: entry.input_tokens,
        cacheHitTokens: entry.cache_hit_tokens,
        outputTokens: entry.output_tokens,
        spendCny: roundCny6(entry.spend_micro),
        userChargedCny: roundCny6(entry.user_micro),
      })),
    };
  }

  close(): void { this.db.close(); }
}
