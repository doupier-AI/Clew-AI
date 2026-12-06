import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";

export interface UsageAuditFilters {
  instanceId?: string;
  userId?: string;
  taskId?: string;
  model?: string;
  testRunId?: string;
  from?: string;
  to?: string;
  status?: string;
  purpose?: string;
  fundingSource?: string;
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
  days: 1 | 7 | 30;
  source: "platform" | "personal" | "all";
  from: string;
  to: string;
  summary: CostMetricsSummary;
  byPurpose: CostMetricsPurposeRow[];
  byModel: CostMetricsModelRow[];
  daily: CostMetricsDailyRow[];
  topAccounts: CostMetricsTopAccountRow[];
}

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

export function buildUsageWhereClause(filters: UsageAuditFilters): { whereSql: string; params: Array<string | number>; clauses: string[] } {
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
    if (val !== undefined && val !== "") {
      clauses.push(`${col} = ?`);
      params.push(val);
    }
  }
  if (filters.testOnly === "1") clauses.push("test_run_id IS NOT NULL");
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

export function computeCostMetricsFromTable(
  db: DatabaseSync,
  tableName: "usage_requests" | "website_physical_requests",
  options: { days: 1 | 7 | 30; source: "platform" | "personal" | "all"; now?: Date },
): CostMetricsReport {
  const now = options.now ?? new Date();
  const toIso = now.toISOString();
  let dates: string[];
  let fromIso: string;
  if (options.days === 1) {
    // 近 1 天采用滚动 24 小时窗口，避免 UTC 凌晨刚过时只统计几分钟数据。
    fromIso = new Date(now.getTime() - 86_400_000).toISOString();
    dates = [...new Set([fromIso.slice(0, 10), toIso.slice(0, 10)])];
  } else {
    dates = [];
    for (let i = options.days - 1; i >= 0; i -= 1) {
      dates.push(new Date(now.getTime() - i * 86_400_000).toISOString().slice(0, 10));
    }
    fromIso = `${dates[0]}T00:00:00.000Z`;
  }

  const clauses = [
    "test_run_id IS NULL",
    "record_kind IS NULL",
    "created_at >= ?",
    "created_at <= ?",
  ];
  const params: Array<string> = [fromIso, toIso];
  if (options.source === "platform") {
    clauses.push("funding_source = 'platform'");
  } else if (options.source === "personal") {
    clauses.push("funding_source IN ('personal', 'subscription')");
  }

  // 仅按需提取极小的 $.price.prices 子节点并用 iterate() 流式游标聚合，避免将 30 天整条 payload 拖入 768MB 堆。
  const stmt = db.prepare(`
    SELECT
      user_id,
      model,
      purpose,
      status,
      created_at,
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
    status: string | null;
    created_at: string;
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
  const dailyMap = new Map(dates.map((date) => [date, {
    date,
    requests: 0,
    spendMicro: 0,
    userChargedMicro: 0,
    inputTokens: 0,
    cacheHitTokens: 0,
    outputTokens: 0,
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

  for (const row of rows) {
    requests += 1;
    if (row.status === "completed" || row.status === "budget_stopped" || row.status === "aborted_estimated") {
      completedRequests += 1;
    }
    const rowInput = row.input_tokens ?? 0;
    const rowHit = row.cache_hit_tokens ?? 0;
    const rowWrite = row.cache_write_tokens ?? 0;
    const rowMiss = Math.max(0, rowInput - rowHit - rowWrite);
    const rowOutput = row.output_tokens ?? 0;
    const rowSpendMicro = row.supplier_micro_cny ?? 0;
    const rowUserMicro = row.user_charged_micro_cny ?? 0;
    const rowSavingsMicro = row.cache_prices_json ? estimateRowCacheSavingsMicroCny(rowHit, rowInput, row.cache_prices_json) : 0;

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

  return {
    days: options.days,
    source: options.source,
    from: fromIso,
    to: toIso,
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
    daily: dates.map((date) => {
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
  private readonly db: DatabaseSync;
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

  collect(event: { id: string; request_id: string; payload: string }): void {
    const data = JSON.parse(event.payload);
    const idx = extractIndexedUsageColumns(data);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      // usage_events 仅作 event_id 幂等去重锚点，不再冗余复制整份 JSON payload（空串兼容既有 NOT NULL 列）。
      const inserted = this.db.prepare("INSERT OR IGNORE INTO usage_events(event_id, request_id, payload) VALUES (?,?,?)").run(event.id, event.request_id, "");
      if (inserted.changes) this.db.prepare(`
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
      this.db.exec("COMMIT");
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }
  list(filters: UsageAuditFilters = {}): unknown[] {
    const { whereSql, params } = buildUsageWhereClause(filters);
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
  listPage(
    filters: UsageAuditFilters = {},
    options: { limit: number; cursorRowId?: number },
  ): { items: unknown[]; total: number; lastRowId: number | null; hasMore: boolean } {
    const { whereSql, params, clauses } = buildUsageWhereClause(filters);
    const total = (this.db.prepare(`SELECT COUNT(*) AS n FROM usage_requests ${whereSql}`).get(...params) as { n: number }).n;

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
    };
  }
  costMetrics(options: { days: 1 | 7 | 30; source: "platform" | "personal" | "all"; now?: Date }): CostMetricsReport {
    return computeCostMetricsFromTable(this.db, "usage_requests", options);
  }
  close(): void { this.db.close(); }
}
