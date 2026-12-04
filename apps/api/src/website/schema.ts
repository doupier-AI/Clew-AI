import type { DatabaseSync } from "node:sqlite";
export const WEBSITE_SCHEMA_VERSION = 7;
export function migrateWebsite(database: DatabaseSync): void {
  database.exec("CREATE TABLE IF NOT EXISTS website_migrations(version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)");
  const version = (database.prepare("SELECT COALESCE(MAX(version),0) AS version FROM website_migrations").get() as { version: number }).version;
  if (version > WEBSITE_SCHEMA_VERSION) throw new Error("Website data was created by a newer release; restore a compatible backup before rollback");
  if (version === WEBSITE_SCHEMA_VERSION) return;
  database.exec("BEGIN IMMEDIATE");
  try {
    if (version < 1) database.exec(`
      CREATE TABLE IF NOT EXISTS website_accounts (
        user_id TEXT PRIMARY KEY, data_key TEXT NOT NULL UNIQUE, role TEXT NOT NULL CHECK(role IN ('user','admin')),
        status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','disabled','deleting','deleted')), created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS website_claims (email_digest TEXT PRIMARY KEY, claimed_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS website_deletions (user_id TEXT PRIMARY KEY, data_key TEXT NOT NULL, created_at TEXT NOT NULL, completed_at TEXT);
      CREATE TABLE IF NOT EXISTS website_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE website_wallets(user_id TEXT PRIMARY KEY REFERENCES website_accounts(user_id), granted INTEGER NOT NULL, charged INTEGER NOT NULL);
      CREATE TABLE website_calls(id TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES website_accounts(user_id),source TEXT NOT NULL CHECK(source IN ('platform','personal')),
        model TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN ('started','settled','unknown')),reserved INTEGER NOT NULL,actual INTEGER,charged INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL,settled_at TEXT);
      CREATE INDEX website_calls_owner ON website_calls(user_id,source,state);
      INSERT INTO website_migrations VALUES (1,datetime('now'));
    `);
    if (version < 2) database.exec(`
      ALTER TABLE website_claims RENAME COLUMN email_digest TO subject_id;
      INSERT OR IGNORE INTO website_claims(subject_id,claimed_at)
        SELECT user_id,datetime('now') FROM website_wallets WHERE granted > 0;
      INSERT INTO website_migrations VALUES (2,datetime('now'));
    `);
    if (version < 3) database.exec(`
      ALTER TABLE website_calls ADD COLUMN is_test INTEGER NOT NULL DEFAULT 0;
      CREATE TABLE website_price_versions(id TEXT PRIMARY KEY,payload TEXT NOT NULL);
      CREATE TABLE website_physical_requests(id TEXT PRIMARY KEY,payload TEXT NOT NULL);
      CREATE TABLE website_usage_outbox(id TEXT PRIMARY KEY,request_id TEXT NOT NULL,payload TEXT NOT NULL,collected_at TEXT);
      CREATE TABLE website_billing_adjustments(id TEXT PRIMARY KEY,request_id TEXT NOT NULL,evidence TEXT NOT NULL,amount_cny TEXT NOT NULL,created_at TEXT NOT NULL);
      INSERT INTO website_migrations VALUES (3,datetime('now'));
    `);
    if (version < 4) {
      const columns = database.prepare("PRAGMA table_info(website_calls)").all() as { name: string }[];
      if (!columns.some(column => column.name === "supplier_actual")) database.exec("ALTER TABLE website_calls ADD COLUMN supplier_actual INTEGER");
      database.exec("INSERT INTO website_migrations VALUES (4,datetime('now'))");
    }
    if (version < 5) {
      const columns = database.prepare("PRAGMA table_info(website_calls)").all() as { name: string }[];
      if (!columns.some(column => column.name === "supplier_confirmed")) database.exec("ALTER TABLE website_calls ADD COLUMN supplier_confirmed INTEGER");
      database.exec("INSERT INTO website_migrations VALUES (5,datetime('now'))");
    }
    if (version < 6) database.exec(`
      CREATE INDEX IF NOT EXISTS website_usage_outbox_pending_idx
        ON website_usage_outbox(collected_at) WHERE collected_at IS NULL;
      DELETE FROM website_usage_outbox WHERE collected_at IS NOT NULL;
      INSERT INTO website_migrations VALUES (6,datetime('now'));
    `);
    if (version < 7) {
      const columns = database.prepare("PRAGMA table_info(website_calls)").all() as { name: string }[];
      if (!columns.some(column => column.name === "is_estimated")) {
        database.exec("ALTER TABLE website_calls ADD COLUMN is_estimated INTEGER NOT NULL DEFAULT 0");
      }
      database.exec("INSERT INTO website_migrations VALUES (7,datetime('now'))");
    }
    database.exec("COMMIT");
  } catch (error) { database.exec("ROLLBACK"); throw error; }
}
