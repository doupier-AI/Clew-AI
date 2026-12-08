import type { DatabaseSync } from "node:sqlite";
export const WEBSITE_SCHEMA_VERSION = 14;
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
    if (version < 8) {
      const accountCols = database.prepare("PRAGMA table_info(website_accounts)").all() as { name: string }[];
      if (!accountCols.some(column => column.name === "has_personal_provider")) {
        database.exec("ALTER TABLE website_accounts ADD COLUMN has_personal_provider INTEGER NOT NULL DEFAULT 0");
      }
      database.exec("CREATE INDEX IF NOT EXISTS website_calls_user_created ON website_calls(user_id, created_at)");
      const physicalCols = new Set(
        (database.prepare("PRAGMA table_info(website_physical_requests)").all() as { name: string }[]).map(col => col.name),
      );
      const physicalAdditions: Array<[string, string]> = [
        ["instance_id", "TEXT"],
        ["user_id", "TEXT"],
        ["task_id", "TEXT"],
        ["model", "TEXT"],
        ["test_run_id", "TEXT"],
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
      for (const [col, type] of physicalAdditions) {
        if (!physicalCols.has(col)) {
          database.exec(`ALTER TABLE website_physical_requests ADD COLUMN ${col} ${type}`);
        }
      }
      database.exec(`
        CREATE INDEX IF NOT EXISTS website_physical_requests_created_idx ON website_physical_requests(created_at);
        CREATE INDEX IF NOT EXISTS website_physical_requests_user_idx ON website_physical_requests(user_id, created_at);
        CREATE INDEX IF NOT EXISTS website_physical_requests_task_idx ON website_physical_requests(user_id, task_id);
        CREATE INDEX IF NOT EXISTS website_physical_requests_cost_idx ON website_physical_requests(funding_source, test_run_id, record_kind, created_at);
        CREATE INDEX IF NOT EXISTS website_physical_requests_status_idx ON website_physical_requests(status, created_at);
        INSERT INTO website_migrations VALUES (8,datetime('now'));
      `);
    }
    if (version < 9) {
      database.exec(`
        CREATE TABLE IF NOT EXISTS website_trial_grants (
          user_id TEXT PRIMARY KEY REFERENCES website_accounts(user_id),
          device_nonce_hmac TEXT,
          fingerprint_hmac TEXT,
          ip_hmac TEXT,
          subnet_hmac TEXT,
          granted_micro_cny INTEGER NOT NULL DEFAULT 0,
          decision TEXT NOT NULL,
          pow_difficulty INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS website_trial_grants_device_idx ON website_trial_grants(device_nonce_hmac, created_at);
        CREATE INDEX IF NOT EXISTS website_trial_grants_fp_idx ON website_trial_grants(fingerprint_hmac, created_at);
        CREATE INDEX IF NOT EXISTS website_trial_grants_ip_idx ON website_trial_grants(ip_hmac, created_at);
        CREATE INDEX IF NOT EXISTS website_trial_grants_subnet_idx ON website_trial_grants(subnet_hmac, created_at);
        CREATE INDEX IF NOT EXISTS website_trial_grants_created_idx ON website_trial_grants(created_at);
        CREATE TABLE IF NOT EXISTS website_trial_challenges (
          challenge_id TEXT PRIMARY KEY,
          nonce TEXT NOT NULL,
          difficulty INTEGER NOT NULL,
          ip_hmac TEXT,
          subnet_hmac TEXT,
          expires_at TEXT NOT NULL,
          consumed_at TEXT,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS website_trial_challenges_expires_idx ON website_trial_challenges(expires_at);
        INSERT INTO website_migrations VALUES (9,datetime('now'));
      `);
    }
    if (version < 10) {
      database.exec(`
        CREATE TABLE IF NOT EXISTS website_wallet_adjustments (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL REFERENCES website_accounts(user_id),
          admin_user_id TEXT NOT NULL,
          delta_micro_cny INTEGER NOT NULL,
          before_granted INTEGER NOT NULL,
          after_granted INTEGER NOT NULL,
          reason TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS website_wallet_adjustments_user_idx ON website_wallet_adjustments(user_id, created_at);
        CREATE TABLE IF NOT EXISTS website_email_bonus_claims (
          email_hmac TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          granted_micro_cny INTEGER NOT NULL,
          created_at TEXT NOT NULL
        );
        INSERT INTO website_migrations VALUES (10,datetime('now'));
      `);
    }
    if (version < 11) {
      database.exec(`
        CREATE INDEX IF NOT EXISTS website_trial_challenges_ip_pending_idx
          ON website_trial_challenges(ip_hmac, consumed_at, created_at);
        DELETE FROM website_email_bonus_claims
        WHERE rowid NOT IN (
          SELECT MIN(rowid) FROM website_email_bonus_claims GROUP BY user_id
        );
        CREATE UNIQUE INDEX IF NOT EXISTS website_email_bonus_claims_user_uidx
          ON website_email_bonus_claims(user_id);
        INSERT INTO website_migrations VALUES (11,datetime('now'));
      `);
    }
    if (version < 12) {
      database.exec(`
        CREATE TABLE IF NOT EXISTS website_invites (
          id TEXT PRIMARY KEY,
          label TEXT NOT NULL,
          code_hmac TEXT NOT NULL UNIQUE,
          code_prefix TEXT NOT NULL,
          grant_micro_cny INTEGER NOT NULL CHECK(grant_micro_cny >= 0),
          max_uses INTEGER NOT NULL CHECK(max_uses >= 1),
          used_count INTEGER NOT NULL DEFAULT 0 CHECK(used_count >= 0),
          enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),
          expires_at TEXT,
          created_by_user_id TEXT NOT NULL,
          created_at TEXT NOT NULL,
          revoked_at TEXT
        );
        CREATE INDEX IF NOT EXISTS website_invites_created_idx ON website_invites(created_at DESC);
        CREATE TABLE IF NOT EXISTS website_invite_claims (
          id TEXT PRIMARY KEY,
          invite_id TEXT NOT NULL REFERENCES website_invites(id),
          user_id TEXT NOT NULL REFERENCES website_accounts(user_id),
          device_nonce_hmac TEXT,
          granted_micro_cny INTEGER NOT NULL,
          created_at TEXT NOT NULL,
          UNIQUE(invite_id, user_id)
        );
        CREATE INDEX IF NOT EXISTS website_invite_claims_invite_idx ON website_invite_claims(invite_id, created_at);
        CREATE UNIQUE INDEX IF NOT EXISTS website_invite_claims_device_uidx
          ON website_invite_claims(invite_id, device_nonce_hmac) WHERE device_nonce_hmac IS NOT NULL;
        INSERT INTO website_migrations VALUES (12,datetime('now'));
      `);
    }
    if (version < 13) {
      const claimCols = database.prepare("PRAGMA table_info(website_invite_claims)").all() as { name: string }[];
      if (!claimCols.some(column => column.name === "fingerprint_hmac")) {
        database.exec("ALTER TABLE website_invite_claims ADD COLUMN fingerprint_hmac TEXT");
      }
      database.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS website_invite_claims_fp_uidx
          ON website_invite_claims(invite_id, fingerprint_hmac) WHERE fingerprint_hmac IS NOT NULL;
        INSERT INTO website_migrations VALUES (13,datetime('now'));
      `);
    }
    if (version < 14) {
      const bonusCols = database.prepare("PRAGMA table_info(website_email_bonus_claims)").all() as { name: string }[];
      if (!bonusCols.some(column => column.name === "fingerprint_hmac")) {
        database.exec("ALTER TABLE website_email_bonus_claims ADD COLUMN fingerprint_hmac TEXT");
      }
      database.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS website_email_bonus_claims_fp_uidx
          ON website_email_bonus_claims(fingerprint_hmac) WHERE fingerprint_hmac IS NOT NULL;
        INSERT INTO website_migrations VALUES (14,datetime('now'));
      `);
    }
    database.exec("COMMIT");
  } catch (error) { try { database.exec("ROLLBACK"); } catch { /* preserve original error */ } throw error; }
}
