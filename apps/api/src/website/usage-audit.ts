import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";

/** Append/update projection only. This database never debits a wallet. */
export class UsageAudit {
  private readonly db: DatabaseSync;
  constructor(path: string) {
    const file = resolve(path); mkdirSync(dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS usage_events(event_id TEXT PRIMARY KEY, request_id TEXT NOT NULL, payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS usage_requests(request_id TEXT PRIMARY KEY, event_id TEXT NOT NULL, instance_id TEXT NOT NULL, environment TEXT NOT NULL, user_id TEXT NOT NULL, task_id TEXT, model TEXT NOT NULL, test_run_id TEXT, payload TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS usage_task ON usage_requests(task_id,model);
      CREATE INDEX IF NOT EXISTS usage_owner ON usage_requests(user_id,instance_id);
      CREATE INDEX IF NOT EXISTS usage_user_task ON usage_requests(user_id,task_id);`);
  }
  collect(event: { id: string; request_id: string; payload: string }): void {
    const data = JSON.parse(event.payload);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const inserted = this.db.prepare("INSERT OR IGNORE INTO usage_events VALUES (?,?,?)").run(event.id, event.request_id, event.payload);
      if (inserted.changes) this.db.prepare(`INSERT INTO usage_requests VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(request_id) DO UPDATE SET event_id=excluded.event_id,payload=excluded.payload
        WHERE COALESCE(json_extract(excluded.payload,'$.revision'),0) >= COALESCE(json_extract(usage_requests.payload,'$.revision'),0)`)
        .run(event.request_id, event.id, data.instanceId, data.environment, data.userId, data.workflowRunId ?? null, data.requestedModel, data.testRunId ?? null, event.payload);
      this.db.exec("COMMIT");
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }
  list(filters: { instanceId?: string; userId?: string; taskId?: string; model?: string; testRunId?: string } = {}): unknown[] {
    const columns = { instanceId: "instance_id", userId: "user_id", taskId: "task_id", model: "model", testRunId: "test_run_id" };
    const entries = Object.entries(filters).filter(([, value]) => value !== undefined) as [keyof typeof columns, string][];
    return (this.db.prepare(`SELECT payload FROM usage_requests ${entries.length ? `WHERE ${entries.map(([key]) => `${columns[key]}=?`).join(" AND ")}` : ""} ORDER BY rowid DESC`).all(...entries.map(([, value]) => value)) as { payload: string }[]).map(row => JSON.parse(row.payload));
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
    filters: { instanceId?: string; userId?: string; taskId?: string; model?: string; testRunId?: string } = {},
    options: { limit: number; cursorRowId?: number },
  ): { items: unknown[]; total: number; lastRowId: number | null; hasMore: boolean } {
    const columns = { instanceId: "instance_id", userId: "user_id", taskId: "task_id", model: "model", testRunId: "test_run_id" };
    const entries = Object.entries(filters).filter(([, value]) => value !== undefined) as [keyof typeof columns, string][];
    const where = entries.map(([key]) => `${columns[key]}=?`);
    const params: Array<string | number> = entries.map(([, value]) => value);
    const filterSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const total = (this.db.prepare(`SELECT COUNT(*) AS n FROM usage_requests ${filterSql}`).get(...params) as { n: number }).n;

    const pageWhere = [...where];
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
  close(): void { this.db.close(); }
}
