import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { migrateWebsite } from "./schema.js";
import type { TrialGrantDecision } from "./anti-abuse.js";

export interface WebsiteAccount { userId: string; dataKey: string; role: "user" | "admin"; status: "active" | "disabled" | "deleting" | "deleted"; }
export class WebsiteError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

export interface WebsiteAccountListItem extends WebsiteAccount {
  email: string | null;
  createdAt: string;
  lastActiveAt: string | null;
  requestCount: number;
  accountType: "guest" | "email" | "deleted";
  hasPersonalProvider: boolean;
  trialGrantDecision?: TrialGrantDecision | null;
  /** 设备信任码 HMAC 前 6 位（不可逆）：管理员用于比对是否同一浏览器存储。 */
  deviceTag?: string | null;
  /** 浏览器指纹 HMAC 前 6 位（不可逆）：管理员用于比对是否同一设备/浏览器。 */
  fingerprintTag?: string | null;
  wallet?: {
    grantedCny: number;
    spentCny: number;
    reservedCny: number;
    availableCny: number;
    reconciliationPending: boolean;
    platformAvailable: boolean;
  };
}

export type WebsiteAccountSortBy = "createdAt" | "lastActiveAt" | "requestCount" | "spentCny" | "availableCny";
export type WebsiteAccountSortDir = "asc" | "desc";

export interface WebsiteAccountListOptions {
  limit?: number;
  cursor?: string;
  page?: number;
  pageSize?: number;
  status?: "active" | "disabled" | "deleted" | "deleting";
  query?: string;
  /** Cross-ID matches resolved from taskId / requestId in usage-audit & telemetry. */
  matchedUserIds?: string[];
  activity?: "all" | "active_only" | "zero_only";
  accountType?: "all" | "guest" | "email" | "deleted";
  hasPersonalProvider?: "all" | "yes" | "no";
  trialDecision?: string;
  sortBy?: WebsiteAccountSortBy;
  sortDir?: WebsiteAccountSortDir;
  platformAvailable?: boolean;
}

export interface WebsiteAccountPage {
  accounts: WebsiteAccountListItem[];
  total: number;
  nextCursor: string | null;
  hasMore: boolean;
  page: number;
  pageSize: number;
  totalPages: number;
}

interface AccountCursor {
  v: 1;
  createdAt: string;
  userId: string;
}

function encodeAccountCursor(value: AccountCursor): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

function decodeAccountCursor(raw: string): AccountCursor {
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as Partial<AccountCursor>;
    if (parsed.v !== 1 || typeof parsed.createdAt !== "string" || !parsed.createdAt || typeof parsed.userId !== "string" || !parsed.userId) {
      throw new Error();
    }
    return { v: 1, createdAt: parsed.createdAt, userId: parsed.userId };
  } catch {
    throw new WebsiteError(400, "invalid_request", "分页游标无效。");
  }
}

export class WebsiteAccounts {
  constructor(readonly database: DatabaseSync, private readonly adminEmails: string[] = []) {
    migrateWebsite(database);
  }
  get(userId: string): WebsiteAccount | undefined {
    return this.database.prepare("SELECT user_id AS userId, data_key AS dataKey, role, status FROM website_accounts WHERE user_id = ?").get(userId) as unknown as WebsiteAccount | undefined;
  }
  ensure(user: { id: string; email: string; emailVerified: boolean }): WebsiteAccount {
    const role = user.emailVerified && this.adminEmails.includes(user.email.toLowerCase()) ? "admin" : "user";
    this.database.prepare("INSERT OR IGNORE INTO website_accounts(user_id,data_key,role,created_at) VALUES (?,?,?,?)")
      .run(user.id, randomUUID(), role, new Date().toISOString());
    this.database.prepare("UPDATE website_accounts SET role=? WHERE user_id=?").run(role, user.id);
    return this.requireActive(user.id);
  }
  requireActive(userId: string): WebsiteAccount {
    const account = this.get(userId);
    if (!account || account.status !== "active") throw new WebsiteError(403, "account_unavailable", "账号已停用或正在注销。");
    return account;
  }
  list(): Array<WebsiteAccount & { email: string | null }> {
    return this.database.prepare('SELECT a.user_id AS userId, a.data_key AS dataKey, a.role, a.status, CASE WHEN u.emailVerified THEN u.email ELSE NULL END AS email FROM website_accounts a LEFT JOIN "user" u ON u.id = a.user_id ORDER BY a.created_at DESC, a.user_id DESC').all() as unknown as Array<WebsiteAccount & { email: string | null }>;
  }
  setHasPersonalProvider(userId: string, hasPersonal: boolean): void {
    this.database.prepare("UPDATE website_accounts SET has_personal_provider = ? WHERE user_id = ?").run(hasPersonal ? 1 : 0, userId);
  }
  /** Resolve matching userIds by partial email, userId, deviceTag, or fingerprintTag (for cross-table search). */
  findUserIdsByQuery(rawQuery: string, limit = 200): string[] {
    const q = rawQuery.trim().toLowerCase();
    if (!q) return [];
    const rows = this.database.prepare(`
      SELECT a.user_id AS userId
      FROM website_accounts a
      LEFT JOIN "user" u ON u.id = a.user_id
      LEFT JOIN website_trial_grants tg ON tg.user_id = a.user_id
      WHERE INSTR(LOWER(a.user_id), ?) > 0
         OR (u.emailVerified = 1 AND INSTR(LOWER(u.email), ?) > 0)
         OR (tg.device_nonce_hmac IS NOT NULL AND INSTR(LOWER(substr(tg.device_nonce_hmac, 1, 6)), ?) > 0)
         OR (tg.fingerprint_hmac IS NOT NULL AND INSTR(LOWER(substr(tg.fingerprint_hmac, 1, 6)), ?) > 0)
      LIMIT ?
    `).all(q, q, q, q, limit) as Array<{ userId: string }>;
    return rows.map((r) => r.userId);
  }
  listPage(options: WebsiteAccountListOptions = {}): WebsiteAccountPage {
    const limit = options.pageSize ?? options.limit ?? 50;
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
      throw new WebsiteError(400, "invalid_request", "limit 必须在 1 到 200 之间。");
    }
    if (options.status !== undefined && !["active", "disabled", "deleted", "deleting"].includes(options.status)) {
      throw new WebsiteError(400, "invalid_request", "status 参数无效。");
    }
    if (options.activity !== undefined && !["all", "active_only", "zero_only"].includes(options.activity)) {
      throw new WebsiteError(400, "invalid_request", "activity 参数无效。");
    }
    if (options.accountType !== undefined && !["all", "guest", "email", "deleted"].includes(options.accountType)) {
      throw new WebsiteError(400, "invalid_request", "accountType 参数无效。");
    }
    if (options.hasPersonalProvider !== undefined && !["all", "yes", "no"].includes(options.hasPersonalProvider)) {
      throw new WebsiteError(400, "invalid_request", "hasPersonalProvider 参数无效。");
    }
    const sortBy: WebsiteAccountSortBy = options.sortBy ?? "createdAt";
    const sortDir: WebsiteAccountSortDir = options.sortDir ?? "desc";
    if (!["createdAt", "lastActiveAt", "requestCount", "spentCny", "availableCny"].includes(sortBy)) {
      throw new WebsiteError(400, "invalid_request", "sortBy 参数无效。");
    }
    if (sortDir !== "asc" && sortDir !== "desc") {
      throw new WebsiteError(400, "invalid_request", "sortDir 参数无效。");
    }
    const cursor = options.cursor ? decodeAccountCursor(options.cursor) : undefined;
    if (cursor && (sortBy !== "createdAt" || sortDir !== "desc")) {
      throw new WebsiteError(400, "invalid_request", "cursor 分页仅支持按创建时间倒序（sortBy=createdAt&sortDir=desc）。");
    }
    const where: string[] = [];
    const params: Array<string | number> = [];
    if (options.status === "deleted") {
      where.push("a.status IN ('deleted', 'deleting')");
    } else if (options.status) {
      where.push("a.status = ?");
      params.push(options.status);
    }
    if (options.activity === "active_only") {
      where.push("COALESCE(c.request_count, 0) > 0");
    } else if (options.activity === "zero_only") {
      where.push("COALESCE(c.request_count, 0) = 0");
    }
    if (options.accountType === "email") {
      where.push("a.status NOT IN ('deleted', 'deleting') AND u.emailVerified = 1");
    } else if (options.accountType === "guest") {
      where.push("a.status NOT IN ('deleted', 'deleting') AND COALESCE(u.emailVerified, 0) = 0");
    } else if (options.accountType === "deleted") {
      where.push("a.status IN ('deleted', 'deleting')");
    }
    if (options.hasPersonalProvider === "yes") {
      where.push("COALESCE(a.has_personal_provider, 0) = 1");
    } else if (options.hasPersonalProvider === "no") {
      where.push("COALESCE(a.has_personal_provider, 0) = 0");
    }
    if (options.trialDecision) {
      where.push("tg.decision = ?");
      params.push(options.trialDecision);
    }
    const q = options.query?.trim().toLowerCase();
    if (q) {
      const qClauses = [
        "INSTR(LOWER(a.user_id), ?) > 0",
        "(u.emailVerified = 1 AND INSTR(LOWER(u.email), ?) > 0)",
        "(tg.device_nonce_hmac IS NOT NULL AND INSTR(LOWER(substr(tg.device_nonce_hmac, 1, 6)), ?) > 0)",
        "(tg.fingerprint_hmac IS NOT NULL AND INSTR(LOWER(substr(tg.fingerprint_hmac, 1, 6)), ?) > 0)",
      ];
      params.push(q, q, q, q);
      if (options.matchedUserIds && options.matchedUserIds.length > 0) {
        const capped = options.matchedUserIds.slice(0, 200);
        qClauses.push(`a.user_id IN (${capped.map(() => "?").join(", ")})`);
        params.push(...capped);
      }
      where.push(`(${qClauses.join(" OR ")})`);
    }
    const needsCallsForFilter = options.activity === "active_only" || options.activity === "zero_only";
    const needsCallsForSort = sortBy === "lastActiveAt" || sortBy === "requestCount" || sortBy === "availableCny";
    const needsCallsJoinInPage = needsCallsForFilter || needsCallsForSort;
    const callsAggSubquery = `
      LEFT JOIN (
        SELECT
          user_id,
          COUNT(CASE WHEN is_test = 0 THEN 1 END) AS request_count,
          MAX(CASE WHEN is_test = 0 THEN created_at END) AS last_active_at,
          COALESCE(SUM(CASE WHEN source = 'platform' AND state != 'settled' THEN reserved ELSE 0 END), 0) AS hold_micro,
          COALESCE(SUM(CASE WHEN source = 'platform' AND state = 'unknown' THEN 1 ELSE 0 END), 0) AS unknown_count
        FROM website_calls
        GROUP BY user_id
      ) c ON c.user_id = a.user_id
    `;
    const filterSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const total = (this.database.prepare(
      `SELECT COUNT(*) AS n
       FROM website_accounts a
       LEFT JOIN "user" u ON u.id = a.user_id
       LEFT JOIN website_trial_grants tg ON tg.user_id = a.user_id
       ${needsCallsForFilter ? callsAggSubquery : ""}
       ${filterSql}`,
    ).get(...params) as { n: number }).n;

    const totalPages = Math.max(1, Math.ceil(total / limit));
    const dirSql = sortDir === "asc" ? "ASC" : "DESC";
    const orderByMap: Record<WebsiteAccountSortBy, string> = {
      createdAt: `a.created_at ${dirSql}, a.user_id ${dirSql}`,
      lastActiveAt: `COALESCE(c.last_active_at, '') ${dirSql}, a.created_at DESC, a.user_id DESC`,
      requestCount: `COALESCE(c.request_count, 0) ${dirSql}, a.created_at DESC, a.user_id DESC`,
      spentCny: `COALESCE(w.charged, 0) ${dirSql}, a.created_at DESC, a.user_id DESC`,
      availableCny: `MAX(0, COALESCE(w.granted, 0) - COALESCE(w.charged, 0) - COALESCE(c.hold_micro, 0)) ${dirSql}, a.created_at DESC, a.user_id DESC`,
    };
    const orderSql = orderByMap[sortBy];

    type RawAccountRow = {
      userId: string;
      dataKey: string;
      role: "user" | "admin";
      status: "active" | "disabled" | "deleting" | "deleted";
      createdAt: string;
      hasPersonalProvider: number;
      email: string | null;
      accountType: "guest" | "email" | "deleted";
      requestCount: number;
      lastActiveAt: string | null;
      grantedMicro: number;
      chargedMicro: number;
      holdMicro: number;
      unknownCount: number;
      trialGrantDecision: TrialGrantDecision | null;
      deviceTag: string | null;
      fingerprintTag: string | null;
    };

    const selectColumnsSql = needsCallsJoinInPage
      ? `
        SELECT
          a.user_id AS userId,
          a.data_key AS dataKey,
          a.role,
          a.status,
          a.created_at AS createdAt,
          COALESCE(a.has_personal_provider, 0) AS hasPersonalProvider,
          CASE WHEN a.status NOT IN ('deleted','deleting') AND u.emailVerified THEN u.email ELSE NULL END AS email,
          CASE
            WHEN a.status IN ('deleted','deleting') THEN 'deleted'
            WHEN u.emailVerified THEN 'email'
            ELSE 'guest'
          END AS accountType,
          COALESCE(c.request_count, 0) AS requestCount,
          c.last_active_at AS lastActiveAt,
          COALESCE(w.granted, 0) AS grantedMicro,
          COALESCE(w.charged, 0) AS chargedMicro,
          COALESCE(c.hold_micro, 0) AS holdMicro,
          COALESCE(c.unknown_count, 0) AS unknownCount,
          tg.decision AS trialGrantDecision,
          substr(tg.device_nonce_hmac, 1, 6) AS deviceTag,
          substr(tg.fingerprint_hmac, 1, 6) AS fingerprintTag
        FROM website_accounts a
        LEFT JOIN "user" u ON u.id = a.user_id
        LEFT JOIN website_wallets w ON w.user_id = a.user_id
        LEFT JOIN website_trial_grants tg ON tg.user_id = a.user_id
        ${callsAggSubquery}
      `
      : `
        SELECT
          a.user_id AS userId,
          a.data_key AS dataKey,
          a.role,
          a.status,
          a.created_at AS createdAt,
          COALESCE(a.has_personal_provider, 0) AS hasPersonalProvider,
          CASE WHEN a.status NOT IN ('deleted','deleting') AND u.emailVerified THEN u.email ELSE NULL END AS email,
          CASE
            WHEN a.status IN ('deleted','deleting') THEN 'deleted'
            WHEN u.emailVerified THEN 'email'
            ELSE 'guest'
          END AS accountType,
          0 AS requestCount,
          NULL AS lastActiveAt,
          COALESCE(w.granted, 0) AS grantedMicro,
          COALESCE(w.charged, 0) AS chargedMicro,
          0 AS holdMicro,
          0 AS unknownCount,
          tg.decision AS trialGrantDecision,
          substr(tg.device_nonce_hmac, 1, 6) AS deviceTag,
          substr(tg.fingerprint_hmac, 1, 6) AS fingerprintTag
        FROM website_accounts a
        LEFT JOIN "user" u ON u.id = a.user_id
        LEFT JOIN website_wallets w ON w.user_id = a.user_id
        LEFT JOIN website_trial_grants tg ON tg.user_id = a.user_id
      `;

    let pageRows: RawAccountRow[];
    let hasMore: boolean;
    let nextCursor: string | null;
    let resolvedPage = 1;

    if (options.page !== undefined && !cursor) {
      resolvedPage = Math.min(Math.max(1, options.page), totalPages);
      const offset = (resolvedPage - 1) * limit;
      pageRows = this.database.prepare(`
        ${selectColumnsSql}
        ${filterSql}
        ORDER BY ${orderSql}
        LIMIT ? OFFSET ?
      `).all(...params, limit, offset) as RawAccountRow[];
      hasMore = resolvedPage < totalPages;
      const last = pageRows.at(-1);
      nextCursor = hasMore && last && sortBy === "createdAt" && sortDir === "desc"
        ? encodeAccountCursor({ v: 1, createdAt: last.createdAt, userId: last.userId })
        : null;
    } else {
      const pageWhere = [...where];
      const pageParams = [...params];
      if (cursor) {
        pageWhere.push("(a.created_at < ? OR (a.created_at = ? AND a.user_id < ?))");
        pageParams.push(cursor.createdAt, cursor.createdAt, cursor.userId);
      }
      const pageSql = pageWhere.length ? `WHERE ${pageWhere.join(" AND ")}` : "";
      const rows = this.database.prepare(`
        ${selectColumnsSql}
        ${pageSql}
        ORDER BY ${orderSql}
        LIMIT ?
      `).all(...pageParams, limit + 1) as RawAccountRow[];
      hasMore = rows.length > limit;
      pageRows = hasMore ? rows.slice(0, limit) : rows;
      const last = pageRows.at(-1);
      nextCursor = hasMore && last && sortBy === "createdAt" && sortDir === "desc"
        ? encodeAccountCursor({ v: 1, createdAt: last.createdAt, userId: last.userId })
        : null;
    }

    if (!needsCallsJoinInPage && pageRows.length > 0) {
      const ids = pageRows.map((row) => row.userId);
      const placeholders = ids.map(() => "?").join(", ");
      const aggRows = this.database.prepare(`
        SELECT
          user_id,
          COUNT(CASE WHEN is_test = 0 THEN 1 END) AS request_count,
          MAX(CASE WHEN is_test = 0 THEN created_at END) AS last_active_at,
          COALESCE(SUM(CASE WHEN source = 'platform' AND state != 'settled' THEN reserved ELSE 0 END), 0) AS hold_micro,
          COALESCE(SUM(CASE WHEN source = 'platform' AND state = 'unknown' THEN 1 ELSE 0 END), 0) AS unknown_count
        FROM website_calls
        WHERE user_id IN (${placeholders})
        GROUP BY user_id
      `).all(...ids) as Array<{
        user_id: string;
        request_count: number;
        last_active_at: string | null;
        hold_micro: number;
        unknown_count: number;
      }>;
      const aggByUser = new Map(aggRows.map((r) => [r.user_id, r]));
      for (const row of pageRows) {
        const agg = aggByUser.get(row.userId);
        if (agg) {
          row.requestCount = agg.request_count;
          row.lastActiveAt = agg.last_active_at;
          row.holdMicro = agg.hold_micro;
          row.unknownCount = agg.unknown_count;
        }
      }
    }

    const platformAvailable = options.platformAvailable ?? false;
    const accounts: WebsiteAccountListItem[] = pageRows.map((row) => ({
      userId: row.userId,
      dataKey: row.dataKey,
      role: row.role,
      status: row.status,
      email: row.email,
      createdAt: row.createdAt,
      lastActiveAt: row.lastActiveAt,
      requestCount: row.requestCount,
      accountType: row.accountType,
      hasPersonalProvider: row.hasPersonalProvider === 1,
      trialGrantDecision: row.trialGrantDecision ?? null,
      deviceTag: row.deviceTag ?? null,
      fingerprintTag: row.fingerprintTag ?? null,
      wallet: {
        grantedCny: row.grantedMicro / 1_000_000,
        spentCny: row.chargedMicro / 1_000_000,
        reservedCny: row.holdMicro / 1_000_000,
        availableCny: Math.max(0, row.grantedMicro - row.chargedMicro - row.holdMicro) / 1_000_000,
        reconciliationPending: row.unknownCount > 0,
        platformAvailable,
      },
    }));
    return { accounts, total, nextCursor, hasMore, page: resolvedPage, pageSize: limit, totalPages };
  }
  disable(userId: string, disabled: boolean): void {
    this.database.prepare("UPDATE website_accounts SET status = ? WHERE user_id = ? AND status IN ('active','disabled')").run(disabled ? "disabled" : "active", userId);
    if (disabled) this.revokeSessions(userId);
  }
  revokeSessions(userId: string): void { this.database.prepare('DELETE FROM "session" WHERE "userId" = ?').run(userId); }
  claimTrial(userId: string): boolean {
    const user = this.database.prepare('SELECT id FROM "user" WHERE id = ?').get(userId);
    if (!user) return false;
    return this.database.prepare("INSERT OR IGNORE INTO website_claims VALUES (?,?)").run(userId, new Date().toISOString()).changes === 1;
  }
  beginDeletion(userId: string): WebsiteAccount {
    const account = this.get(userId);
    if (!account) throw new WebsiteError(404, "not_found", "账号不存在。");
    this.database.exec("BEGIN IMMEDIATE");
    try {
      this.database.prepare("UPDATE website_accounts SET status = 'deleting' WHERE user_id = ?").run(userId);
      this.database.prepare("INSERT OR IGNORE INTO website_deletions(user_id,data_key,created_at) VALUES (?,?,?)").run(userId, account.dataKey, new Date().toISOString());
      this.revokeSessions(userId);
      this.database.exec("COMMIT");
    } catch (error) { this.database.exec("ROLLBACK"); throw error; }
    return account;
  }
  finishDeletion(userId: string): void {
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const user = this.database.prepare('SELECT email FROM "user" WHERE id=?').get(userId) as { email: string } | undefined;
      if (user) this.database.prepare('DELETE FROM "verification" WHERE identifier=? OR identifier LIKE ?').run(`sign-in-otp-${user.email}`, `change-email-otp-${userId}:%`);
      this.revokeSessions(userId);
      this.database.prepare('DELETE FROM "account" WHERE "userId" = ?').run(userId);
      this.database.prepare('DELETE FROM "user" WHERE id = ?').run(userId);
      this.database.prepare("UPDATE website_accounts SET status = 'deleted' WHERE user_id = ?").run(userId);
      this.database.prepare("UPDATE website_deletions SET completed_at = ? WHERE user_id = ?").run(new Date().toISOString(), userId);
      this.database.exec("COMMIT");
    } catch (error) { this.database.exec("ROLLBACK"); throw error; }
  }
}
