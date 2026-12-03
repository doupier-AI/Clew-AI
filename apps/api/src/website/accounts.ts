import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { migrateWebsite } from "./schema.js";

export interface WebsiteAccount { userId: string; dataKey: string; role: "user" | "admin"; status: "active" | "disabled" | "deleting" | "deleted"; }
export class WebsiteError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

export interface WebsiteAccountListItem extends WebsiteAccount {
  email: string | null;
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
  listPage(options: { limit?: number; cursor?: string; status?: "active" | "disabled"; query?: string } = {}): WebsiteAccountPage {
    const limit = options.limit ?? 50;
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
      throw new WebsiteError(400, "invalid_request", "limit 必须在 1 到 200 之间。");
    }
    if (options.status !== undefined && options.status !== "active" && options.status !== "disabled") {
      throw new WebsiteError(400, "invalid_request", "status 参数无效。");
    }
    const cursor = options.cursor ? decodeAccountCursor(options.cursor) : undefined;
    const where: string[] = [];
    const params: Array<string | number> = [];
    if (options.status) {
      where.push("a.status = ?");
      params.push(options.status);
    }
    const q = options.query?.trim().toLowerCase();
    if (q) {
      where.push("(INSTR(LOWER(a.user_id), ?) > 0 OR (u.emailVerified = 1 AND INSTR(LOWER(u.email), ?) > 0))");
      params.push(q, q);
    }
    const filterSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const total = (this.database.prepare(`SELECT COUNT(*) AS n FROM website_accounts a JOIN "user" u ON u.id = a.user_id ${filterSql}`).get(...params) as { n: number }).n;

    const pageWhere = [...where];
    const pageParams = [...params];
    if (cursor) {
      pageWhere.push("(a.created_at < ? OR (a.created_at = ? AND a.user_id < ?))");
      pageParams.push(cursor.createdAt, cursor.createdAt, cursor.userId);
    }
    const pageSql = pageWhere.length ? `WHERE ${pageWhere.join(" AND ")}` : "";
    const rows = this.database.prepare(
      `SELECT a.user_id AS userId, a.data_key AS dataKey, a.role, a.status, a.created_at AS createdAt, CASE WHEN u.emailVerified THEN u.email ELSE NULL END AS email FROM website_accounts a JOIN "user" u ON u.id = a.user_id ${pageSql} ORDER BY a.created_at DESC, a.user_id DESC LIMIT ?`,
    ).all(...pageParams, limit + 1) as unknown as Array<WebsiteAccountListItem & { createdAt: string }>;

    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const last = pageRows.at(-1);
    const nextCursor = hasMore && last ? encodeAccountCursor({ v: 1, createdAt: last.createdAt, userId: last.userId }) : null;
    const accounts = pageRows.map(({ createdAt: _createdAt, ...item }) => item);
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
