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
  accountType: "guest" | "email";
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

export interface WebsiteAccountListOptions {
  limit?: number;
  cursor?: string;
  status?: "active" | "disabled";
  query?: string;
  activity?: "all" | "active_only" | "zero_only";
  accountType?: "all" | "guest" | "email";
  platformAvailable?: boolean;
}

export interface WebsiteAccountPage {
  accounts: WebsiteAccountListItem[];
  total: number;
  nextCursor: string | null;
  hasMore: boolean;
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
    return this.database.prepare('SELECT a.user_id AS userId, a.data_key AS dataKey, a.role, a.status, CASE WHEN u.emailVerified THEN u.email ELSE NULL END AS email FROM website_accounts a JOIN "user" u ON u.id = a.user_id ORDER BY a.created_at DESC, a.user_id DESC').all() as unknown as Array<WebsiteAccount & { email: string | null }>;
  }
  setHasPersonalProvider(userId: string, hasPersonal: boolean): void {
    this.database.prepare("UPDATE website_accounts SET has_personal_provider = ? WHERE user_id = ?").run(hasPersonal ? 1 : 0, userId);
  }
  listPage(options: WebsiteAccountListOptions = {}): WebsiteAccountPage {
    const limit = options.limit ?? 50;
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
      throw new WebsiteError(400, "invalid_request", "limit 必须在 1 到 200 之间。");
    }
    if (options.status !== undefined && options.status !== "active" && options.status !== "disabled") {
      throw new WebsiteError(400, "invalid_request", "status 参数无效。");
    }
    if (options.activity !== undefined && options.activity !== "all" && options.activity !== "active_only" && options.activity !== "zero_only") {
      throw new WebsiteError(400, "invalid_request", "activity 参数无效。");
    }
    if (options.accountType !== undefined && options.accountType !== "all" && options.accountType !== "guest" && options.accountType !== "email") {
      throw new WebsiteError(400, "invalid_request", "accountType 参数无效。");
    }
    const cursor = options.cursor ? decodeAccountCursor(options.cursor) : undefined;
    const where: string[] = [];
    const params: Array<string | number> = [];
    if (options.status) {
      where.push("a.status = ?");
      params.push(options.status);
    }
    if (options.activity === "active_only") {
      where.push("COALESCE(c.request_count, 0) > 0");
    } else if (options.activity === "zero_only") {
      where.push("COALESCE(c.request_count, 0) = 0");
    }
    if (options.accountType === "email") {
      where.push("u.emailVerified = 1");
    } else if (options.accountType === "guest") {
      where.push("COALESCE(u.emailVerified, 0) = 0");
    }
    const q = options.query?.trim().toLowerCase();
    if (q) {
      where.push("(INSTR(LOWER(a.user_id), ?) > 0 OR (u.emailVerified = 1 AND INSTR(LOWER(u.email), ?) > 0))");
      params.push(q, q);
    }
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
      `SELECT COUNT(*) AS n FROM website_accounts a JOIN "user" u ON u.id = a.user_id ${callsAggSubquery} ${filterSql}`,
    ).get(...params) as { n: number }).n;

    const pageWhere = [...where];
    const pageParams = [...params];
    if (cursor) {
      pageWhere.push("(a.created_at < ? OR (a.created_at = ? AND a.user_id < ?))");
      pageParams.push(cursor.createdAt, cursor.createdAt, cursor.userId);
    }
    const pageSql = pageWhere.length ? `WHERE ${pageWhere.join(" AND ")}` : "";
    const rows = this.database.prepare(`
      SELECT
        a.user_id AS userId,
        a.data_key AS dataKey,
        a.role,
        a.status,
        a.created_at AS createdAt,
        COALESCE(a.has_personal_provider, 0) AS hasPersonalProvider,
        CASE WHEN u.emailVerified THEN u.email ELSE NULL END AS email,
        CASE WHEN u.emailVerified THEN 'email' ELSE 'guest' END AS accountType,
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
      JOIN "user" u ON u.id = a.user_id
      LEFT JOIN website_wallets w ON w.user_id = a.user_id
      LEFT JOIN website_trial_grants tg ON tg.user_id = a.user_id
      ${callsAggSubquery}
      ${pageSql}
      ORDER BY a.created_at DESC, a.user_id DESC
      LIMIT ?
    `).all(...pageParams, limit + 1) as Array<{
      userId: string;
      dataKey: string;
      role: "user" | "admin";
      status: "active" | "disabled" | "deleting" | "deleted";
      createdAt: string;
      hasPersonalProvider: number;
      email: string | null;
      accountType: "guest" | "email";
      requestCount: number;
      lastActiveAt: string | null;
      grantedMicro: number;
      chargedMicro: number;
      holdMicro: number;
      unknownCount: number;
      trialGrantDecision: TrialGrantDecision | null;
      deviceTag: string | null;
      fingerprintTag: string | null;
    }>;

    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const last = pageRows.at(-1);
    const nextCursor = hasMore && last ? encodeAccountCursor({ v: 1, createdAt: last.createdAt, userId: last.userId }) : null;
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
    return { accounts, total, nextCursor, hasMore };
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
