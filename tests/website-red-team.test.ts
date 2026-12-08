import test from "node:test";
import assert from "node:assert/strict";
import { createServer, request as httpRequest } from "node:http";
import { createHash, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isPublicIpAddress, type ModelProvider } from "@clew/model-gateway";
import { createWebsiteServer } from "../apps/api/dist/website/server.js";
import { resolveClientIp, type WebsiteConfig } from "../apps/api/dist/website/config.js";
import { WebsiteSecrets } from "../apps/api/dist/website/crypto.js";
import { migrateWebsite, WEBSITE_SCHEMA_VERSION } from "../apps/api/dist/website/schema.js";
import { WebsiteAccounts } from "../apps/api/dist/website/accounts.js";
import { WebsiteBilling } from "../apps/api/dist/website/billing.js";
import { WebsiteMeter } from "../apps/api/dist/website/meter.js";
import { WebsiteTelemetry, sanitizeAuditMultilineText, sanitizeAuditText } from "../apps/api/dist/website/telemetry.js";
import { sanitizeHealthText } from "../apps/api/dist/website/system-health.js";
import { SqliteStore, defaultDataPaths } from "../apps/api/dist/store.js";
import { listenOnFetchSafePort } from "./test-http-server.js";

async function allocateOrigin(): Promise<{ port: number; origin: string }> {
  const reservation = createServer();
  const port = await listenOnFetchSafePort(reservation);
  await new Promise<void>((resolve) => reservation.close(() => resolve()));
  return { port, origin: `http://127.0.0.1:${port}` };
}

async function redTeamHarness(
  options: Parameters<typeof createWebsiteServer>[1] = {},
  configure?: (config: WebsiteConfig) => void,
) {
  const root = await mkdtemp(join(tmpdir(), "clew-red-team-"));
  const { port, origin } = await allocateOrigin();
  const config: WebsiteConfig = {
    origin,
    port,
    host: "127.0.0.1",
    dataRoot: root,
    secret: "red-team-only-website-secret-".repeat(3),
    production: false,
    adminEmails: ["admin@example.com"],
  };
  configure?.(config);
  const mail = new Map<string, string>();
  const app = await createWebsiteServer(config, {
    autoRunTasks: false,
    sendOtp: async (email, otp) => { mail.set(email, otp); },
    ...options,
  });
  await new Promise<void>((resolve) => app.server.listen(port, "127.0.0.1", resolve));

  function request(path: string, cookie = "", method = "GET", body?: unknown, extra: Record<string, string> = {}) {
    return fetch(`${origin}${path}`, {
      method,
      headers: {
        Cookie: cookie,
        Origin: origin,
        "Content-Type": "application/json",
        ...extra,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  async function loginAdmin(email = "admin@example.com") {
    const anon = await request("/v1/auth/sign-in/anonymous", "", "POST", { deviceNonce: `admin-${randomUUID()}` });
    assert.equal(anon.status, 200);
    const cookie = anon.headers.getSetCookie().map((v) => v.split(";")[0]).join("; ");
    const reqChange = await request("/v1/auth/email-otp/request-email-change", cookie, "POST", { newEmail: email });
    assert.equal(reqChange.status, 200, await reqChange.clone().text());
    const otp = mail.get(email);
    assert.ok(otp);
    const done = await request("/v1/auth/email-otp/change-email", cookie, "POST", { newEmail: email, otp });
    assert.equal(done.status, 200, await done.clone().text());
    const nextCookie = done.headers.getSetCookie().map((v) => v.split(";")[0]).join("; ") || cookie;
    const me = await (await request("/v1/me", nextCookie)).json() as { id: string; role: string; email: string };
    return { cookie: nextCookie, user: me };
  }

  async function dispose() {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }

  return { ...app, root, origin, config, mail, request, loginAdmin, dispose };
}

test("Battlefield 1: real a7355d00 (Schema v6) data directory upgrades cleanly to v12 with FK checks, backfills, deletion replay, and second-boot idempotency", async () => {
  const root = await mkdtemp(join(tmpdir(), "clew-v6-upgrade-"));
  const secret = "synthetic-v6-upgrade-secret-".repeat(3);
  const secrets = new WebsiteSecrets(secret);
  const guestId = "v6-guest-user-1";
  const guestDataKey = randomUUID();
  const emailUserId = "v6-email-user-2";
  const emailDataKey = randomUUID();
  const deletedUserId = "v6-deleted-user-3";
  const deletedDataKey = randomUUID();

  try {
    // 1) Construct exact a7355d00 Schema v6 accounts.sqlite (NO v7-v12 columns/tables).
    const accountsPath = join(root, "accounts.sqlite");
    const v6Db = new DatabaseSync(accountsPath);
    try {
      v6Db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
      v6Db.exec(`
        CREATE TABLE "user" (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          email TEXT NOT NULL UNIQUE,
          emailVerified INTEGER NOT NULL DEFAULT 0,
          image TEXT,
          createdAt TEXT NOT NULL,
          updatedAt TEXT NOT NULL,
          isAnonymous INTEGER DEFAULT 1
        );
        CREATE TABLE "session" (
          id TEXT PRIMARY KEY,
          expiresAt TEXT NOT NULL,
          token TEXT NOT NULL UNIQUE,
          createdAt TEXT NOT NULL,
          updatedAt TEXT NOT NULL,
          ipAddress TEXT,
          userAgent TEXT,
          userId TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE
        );
        CREATE TABLE website_migrations(version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
        CREATE TABLE website_accounts (
          user_id TEXT PRIMARY KEY,
          data_key TEXT NOT NULL UNIQUE,
          role TEXT NOT NULL CHECK(role IN ('user','admin')),
          status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','disabled','deleting','deleted')),
          created_at TEXT NOT NULL
        );
        CREATE TABLE website_claims (subject_id TEXT PRIMARY KEY, claimed_at TEXT NOT NULL);
        CREATE TABLE website_deletions (user_id TEXT PRIMARY KEY, data_key TEXT NOT NULL, created_at TEXT NOT NULL, completed_at TEXT);
        CREATE TABLE website_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE website_wallets(user_id TEXT PRIMARY KEY REFERENCES website_accounts(user_id), granted INTEGER NOT NULL, charged INTEGER NOT NULL);
        CREATE TABLE website_calls(
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL REFERENCES website_accounts(user_id),
          source TEXT NOT NULL CHECK(source IN ('platform','personal')),
          model TEXT NOT NULL,
          state TEXT NOT NULL CHECK(state IN ('started','settled','unknown')),
          reserved INTEGER NOT NULL,
          actual INTEGER,
          charged INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          settled_at TEXT,
          is_test INTEGER NOT NULL DEFAULT 0,
          supplier_actual INTEGER,
          supplier_confirmed INTEGER
        );
        CREATE INDEX website_calls_owner ON website_calls(user_id,source,state);
        CREATE TABLE website_price_versions(id TEXT PRIMARY KEY,payload TEXT NOT NULL);
        CREATE TABLE website_physical_requests(id TEXT PRIMARY KEY,payload TEXT NOT NULL);
        CREATE TABLE website_usage_outbox(id TEXT PRIMARY KEY,request_id TEXT NOT NULL,payload TEXT NOT NULL,collected_at TEXT);
        CREATE INDEX website_usage_outbox_pending_idx ON website_usage_outbox(collected_at) WHERE collected_at IS NULL;
        CREATE TABLE website_billing_adjustments(id TEXT PRIMARY KEY,request_id TEXT NOT NULL,evidence TEXT NOT NULL,amount_cny TEXT NOT NULL,created_at TEXT NOT NULL);
      `);
      for (let v = 1; v <= 6; v += 1) {
        v6Db.prepare("INSERT INTO website_migrations VALUES (?, datetime('now'))").run(v);
      }
      // Bind secret identity just like a7355d00.
      const now = "2026-12-04T04:00:00.000Z";
      const secretId = createHash("sha256").update(secrets.derive("data-identity")).digest("hex");
      v6Db.prepare("INSERT INTO website_settings VALUES (?, ?)").run("secret_identity", secretId);
      v6Db.prepare("INSERT INTO website_settings VALUES (?, ?)").run(
        "billing",
        JSON.stringify({ trialCny: 0.5, totalBudgetCny: 20, enabled: true, allowOverrunLastTask: false, guestAccessEnabled: true }),
      );

      v6Db.prepare('INSERT INTO "user"(id, name, email, emailVerified, createdAt, updatedAt, isAnonymous) VALUES (?,?,?,?,?,?,?)')
        .run(guestId, "Guest", "guest-v6@anonymous.invalid", 0, now, now, 1);
      v6Db.prepare('INSERT INTO "user"(id, name, email, emailVerified, createdAt, updatedAt, isAnonymous) VALUES (?,?,?,?,?,?,?)')
        .run(emailUserId, "Alice", "alice-v6@example.com", 1, now, now, 0);

      v6Db.prepare("INSERT INTO website_accounts(user_id, data_key, role, status, created_at) VALUES (?,?,?,?,?)")
        .run(guestId, guestDataKey, "user", "active", now);
      v6Db.prepare("INSERT INTO website_accounts(user_id, data_key, role, status, created_at) VALUES (?,?,?,?,?)")
        .run(emailUserId, emailDataKey, "user", "active", now);
      v6Db.prepare("INSERT INTO website_accounts(user_id, data_key, role, status, created_at) VALUES (?,?,?,?,?)")
        .run(deletedUserId, deletedDataKey, "user", "deleted", now);

      v6Db.prepare("INSERT INTO website_wallets(user_id, granted, charged) VALUES (?,?,?)").run(guestId, 500_000, 100_000);
      v6Db.prepare("INSERT INTO website_wallets(user_id, granted, charged) VALUES (?,?,?)").run(emailUserId, 500_000, 0);
      v6Db.prepare("INSERT INTO website_claims(subject_id, claimed_at) VALUES (?,?)").run(guestId, now);
      v6Db.prepare("INSERT INTO website_calls(id, user_id, source, model, state, reserved, actual, charged, created_at, settled_at, is_test, supplier_actual, supplier_confirmed) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)")
        .run("v6-call-1", guestId, "platform", "deepseek-chat", "settled", 100_000, 100_000, 100_000, now, now, 0, 100_000, null);
      v6Db.prepare("INSERT INTO website_physical_requests(id, payload) VALUES (?, ?)").run(
        "v6-call-1",
        JSON.stringify({
          physicalRequestId: "v6-call-1",
          instanceId: "v6-prod",
          userId: guestId,
          taskId: "v6-task-1",
          requestedModel: "deepseek-chat",
          createdAt: now,
          completedAt: now,
          status: "completed",
          purpose: "direct_chat",
          fundingSource: "platform",
          usage: { inputTokens: 1200, outputTokens: 300, inputCacheHitTokens: 200 },
          supplierAmount: { microCny: 100_000, cny: "0.1" },
          userSettlementAmount: { microCny: 100_000, cny: "0.1" },
        }),
      );
    } finally {
      v6Db.close();
    }

    // 2) Construct exact a7355d00 legacy 9-column usage-audit.sqlite + bloated usage_events.
    const auditDb = new DatabaseSync(join(root, "usage-audit.sqlite"));
    try {
      auditDb.exec(`
        CREATE TABLE usage_events (id TEXT PRIMARY KEY, request_id TEXT NOT NULL, payload TEXT NOT NULL, received_at TEXT NOT NULL);
        CREATE TABLE usage_requests (
          request_id TEXT PRIMARY KEY,
          instance_id TEXT NOT NULL,
          environment TEXT NOT NULL,
          user_id TEXT NOT NULL,
          task_id TEXT,
          model TEXT NOT NULL,
          test_run_id TEXT,
          updated_at TEXT NOT NULL,
          payload TEXT NOT NULL
        );
      `);
      const legacyPayload = JSON.stringify({
        physicalRequestId: "v6-call-1",
        instanceId: "v6-prod",
        environment: "production",
        userId: guestId,
        taskId: "v6-task-1",
        requestedModel: "deepseek-chat",
        createdAt: "2026-12-04T04:00:00.000Z",
        completedAt: "2026-12-04T04:00:02.000Z",
        status: "completed",
        purpose: "direct_chat",
        fundingSource: "platform",
        usage: { inputTokens: 1200, outputTokens: 300 },
        supplierAmount: { microCny: 100_000, cny: "0.1" },
        userSettlementAmount: { microCny: 100_000, cny: "0.1" },
      });
      auditDb.prepare("INSERT INTO usage_events VALUES (?,?,?,?)").run("v6-ev-1", "v6-call-1", legacyPayload, "2026-12-04T04:00:02.000Z");
      auditDb.prepare("INSERT INTO usage_requests VALUES (?,?,?,?,?,?,?,?,?)")
        .run("v6-call-1", "v6-prod", "production", guestId, "v6-task-1", "deepseek-chat", null, "2026-12-04T04:00:02.000Z", legacyPayload);
    } finally {
      auditDb.close();
    }

    // 3) Create per-user clew.sqlite for emailUserId with a configured personal provider (must backfill has_personal_provider=1).
    const emailUserDir = join(root, "users", emailDataKey);
    await mkdir(emailUserDir, { recursive: true });
    const emailStore = new SqliteStore(defaultDataPaths(emailUserDir).database, secrets.credentials(emailUserId));
    await emailStore.init();
    emailStore.replaceProviderCredential({
      id: "website-personal",
      providerId: "deepseek",
      displayName: "我的 DeepSeek",
      baseUrl: "https://api.deepseek.com",
      model: "deepseek-chat",
      enabled: true,
      credentialConfigured: true,
      configurationVersion: 1,
      createdAt: "2026-12-04T04:00:00.000Z",
      updatedAt: "2026-12-04T04:00:00.000Z",
    }, "synthetic-personal-v6-key");
    emailStore.close();

    // 4) Write privacy/deletions.jsonl for deletedUserId to verify replay on brand-new admin-telemetry.sqlite.
    await mkdir(join(root, "privacy"), { recursive: true });
    await writeFile(
      join(root, "privacy", "deletions.jsonl"),
      `${JSON.stringify({ userId: deletedUserId, dataKey: deletedDataKey, createdAt: "2026-12-04T04:10:00.000Z" })}\n`,
      "utf8",
    );

    // 5) Boot HEAD server on the v6 data directory!
    const { port, origin } = await allocateOrigin();
    const app1 = await createWebsiteServer({
      origin,
      port,
      host: "127.0.0.1",
      dataRoot: root,
      secret,
      production: false,
      adminEmails: [],
    }, { autoRunTasks: false });
    try {
      const version = (app1.database.prepare("SELECT MAX(version) AS v FROM website_migrations").get() as { v: number }).v;
      assert.equal(version, WEBSITE_SCHEMA_VERSION);
      assert.equal((app1.database.prepare("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check, "ok");
      assert.deepEqual(app1.database.prepare("PRAGMA foreign_key_check").all(), []);

      // Legacy v6 billing config upgraded safely with Plan A non-aggressive defaults.
      const cfg = app1.billing.config();
      assert.equal(cfg.trialCny, 0.5);
      assert.equal(cfg.antiAbuse.maxGrantsPerIp, 0, "upgraded v6 config must default maxGrantsPerIp to 0 (NAT-safe)");
      assert.equal(cfg.antiAbuse.requirePow, false, "upgraded v6 config must default requirePow to false");
      assert.equal(cfg.antiAbuse.dedupeDeviceNonce, true);

      // Existing guest wallet & v7/v8 backfills preserved.
      const guestView = app1.billing.view(guestId);
      assert.equal(guestView.grantedCny, 0.5);
      assert.equal(guestView.spentCny, 0.1);
      assert.equal(guestView.availableCny, 0.4);

      const emailAcc = app1.database.prepare("SELECT has_personal_provider FROM website_accounts WHERE user_id = ?").get(emailUserId) as { has_personal_provider: number };
      assert.equal(emailAcc.has_personal_provider, 1, "personal provider backfill must mark existing v6 user");

      const physRow = app1.database.prepare("SELECT status, purpose, funding_source, input_tokens FROM website_physical_requests WHERE id = 'v6-call-1'").get() as {
        status: string;
        purpose: string;
        funding_source: string;
        input_tokens: number;
      };
      assert.equal(physRow.status, "completed");
      assert.equal(physRow.purpose, "direct_chat");
      assert.equal(physRow.funding_source, "platform");
      assert.equal(physRow.input_tokens, 1200);

      // UsageAudit legacy 9-col rows backfilled & queryable.
      const auditPage = app1.billing.requestsPage({ purpose: "direct_chat", fundingSource: "platform" }, { limit: 10 });
      assert.equal(auditPage.total, 1);

      // admin-telemetry.sqlite initialized & deletion journal replayed cleanly.
      const deletedMarker = app1.telemetry.db.prepare("SELECT user_id FROM telemetry_deleted_users WHERE user_id = ?").get(deletedUserId);
      assert.ok(deletedMarker, "deletions.jsonl replay must record deleted user in admin-telemetry.sqlite");
    } finally {
      await app1.close();
    }

    // 6) Second boot idempotency check.
    const nextOrigin = await allocateOrigin();
    const app2 = await createWebsiteServer({
      origin: nextOrigin.origin,
      port: nextOrigin.port,
      host: "127.0.0.1",
      dataRoot: root,
      secret,
      production: false,
      adminEmails: [],
    }, { autoRunTasks: false });
    try {
      assert.equal(app2.billing.view(guestId).availableCny, 0.4);
      assert.deepEqual(app2.database.prepare("PRAGMA foreign_key_check").all(), []);
    } finally {
      await app2.close();
    }

    // 7) Downgrade guard: simulating older release opening v12 DB fails loudly.
    const checkDb = new DatabaseSync(accountsPath);
    try {
      const currentVersion = (checkDb.prepare("SELECT MAX(version) AS v FROM website_migrations").get() as { v: number }).v;
      assert.ok(currentVersion > 6, "v6 release would refuse to open v12 DB");
      checkDb.prepare("INSERT INTO website_migrations VALUES (999, datetime('now'))").run();
      assert.throws(() => migrateWebsite(checkDb), /newer release/);
    } finally {
      checkDb.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Battlefield 2: P0-1 uncheckpointed WAL / corrupt user DB cannot crash boot, and P1-4 concurrent closeUser/shutdown never breaks teardown", async () => {
  const root = await mkdtemp(join(tmpdir(), "clew-crash-recovery-"));
  const secret = "synthetic-crash-recovery-secret-".repeat(3);
  const secrets = new WebsiteSecrets(secret);
  const walUserId = "user-wal-dirty";
  const walDataKey = randomUUID();
  const corruptUserId = "user-corrupt-db";
  const corruptDataKey = randomUUID();

  try {
    // Seed accounts.sqlite with 2 active users: one with dirty uncheckpointed WAL + one with garbage corrupt DB file.
    const db = new DatabaseSync(join(root, "accounts.sqlite"));
    try {
      db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
      db.exec(`
        CREATE TABLE "user" (id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE, emailVerified INTEGER NOT NULL DEFAULT 0, image TEXT, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL, isAnonymous INTEGER DEFAULT 1);
        CREATE TABLE "session" (id TEXT PRIMARY KEY, expiresAt TEXT NOT NULL, token TEXT NOT NULL UNIQUE, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL, ipAddress TEXT, userAgent TEXT, userId TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE);
      `);
      migrateWebsite(db);
      const secretId = createHash("sha256").update(secrets.derive("data-identity")).digest("hex");
      db.prepare("INSERT INTO website_settings VALUES (?, ?)").run("secret_identity", secretId);
      const now = new Date().toISOString();
      for (const [uid, dk] of [[walUserId, walDataKey], [corruptUserId, corruptDataKey]] as const) {
        db.prepare('INSERT INTO "user"(id, name, email, emailVerified, createdAt, updatedAt, isAnonymous) VALUES (?,?,?,?,?,?,?)')
          .run(uid, "User", `${uid}@anonymous.invalid`, 0, now, now, 1);
        db.prepare("INSERT INTO website_accounts(user_id, data_key, role, status, created_at) VALUES (?,?,?,?,?)")
          .run(uid, dk, "user", "active", now);
        db.prepare("INSERT INTO website_wallets(user_id, granted, charged) VALUES (?,?,?)").run(uid, 0, 0);
      }
    } finally {
      db.close();
    }

    // Create an authentic uncheckpointed crash snapshot: open staging DB with wal_autocheckpoint=0,
    // persist crash_marker + a real queued research_task ONLY in -wal, copy clew.sqlite + clew.sqlite-wal
    // WITHOUT -shm into walDir while staging handle is still open so readonly open hits SQLITE_READONLY_RECOVERY (264).
    const stagingDir = join(root, "_wal-staging");
    await mkdir(stagingDir, { recursive: true });
    const stagingDbPath = defaultDataPaths(stagingDir).database;
    const walStore = new SqliteStore(stagingDbPath, secrets.credentials(walUserId));
    try {
      await walStore.init();
      const walRawDb = (walStore as unknown as { database: DatabaseSync }).database;
      walRawDb.exec("PRAGMA wal_checkpoint(TRUNCATE); PRAGMA wal_autocheckpoint = 0;");
      await walStore.saveSetting("crash_marker", "alive");
      const taskNow = new Date().toISOString();
      await walStore.createResearchSession(
        { id: "wal-sess-1", title: "WAL Recovery Session", status: "active", isFavorite: false, createdAt: taskNow, updatedAt: taskNow },
        "wal-sess-key-1",
      );
      const rootNode = walStore.getResearchNode("wal-sess-1")!;
      await walStore.createResearchTurnForNode(
        rootNode,
        { id: "wal-msg-in", sessionId: "wal-sess-1", nodeId: rootNode.id, role: "user", content: "hi", status: "completed", createdAt: taskNow, updatedAt: taskNow },
        { id: "wal-msg-out", sessionId: "wal-sess-1", nodeId: rootNode.id, role: "assistant", content: "", status: "pending", createdAt: taskNow, updatedAt: taskNow },
        {
          id: "wal-task-1",
          sessionId: "wal-sess-1",
          nodeId: rootNode.id,
          inputMessageId: "wal-msg-in",
          outputMessageId: "wal-msg-out",
          idempotencyKey: "wal-turn-key-1",
          status: "queued",
          generationAttempt: 1,
          retryable: false,
          provider: "deepseek",
          model: "deepseek-chat",
          promptVersion: "v1",
          createdAt: taskNow,
          updatedAt: taskNow,
        },
        { request: "wal-req-hash" },
      );

      const walDir = join(root, "users", walDataKey);
      await mkdir(walDir, { recursive: true });
      await copyFile(stagingDbPath, defaultDataPaths(walDir).database);
      await copyFile(`${stagingDbPath}-wal`, `${defaultDataPaths(walDir).database}-wal`);
    } finally {
      walStore.close();
    }
    await rm(stagingDir, { recursive: true, force: true });

    // Create a totally corrupted DB file for the second user.
    const corruptDir = join(root, "users", corruptDataKey);
    await mkdir(corruptDir, { recursive: true });
    await writeFile(defaultDataPaths(corruptDir).database, Buffer.from("NOT A VALID SQLITE FILE CORRUPT"));

    // Boot server with autoRunTasks: true so recoverPendingAccounts() actually runs during startup!
    // MUST NOT crash or boot-loop on SQLITE_READONLY_RECOVERY or corrupt DB!
    const { port, origin } = await allocateOrigin();
    const app = await createWebsiteServer({
      origin,
      port,
      host: "127.0.0.1",
      dataRoot: root,
      secret,
      production: false,
      adminEmails: [],
    }, { autoRunTasks: true });
    try {
      // Valid user DB recovered cleanly via RW open during startup recovery!
      const recoveredRuntime = await app.runtimes.get(walUserId);
      assert.equal(recoveredRuntime.store.getSetting("crash_marker"), "alive");
      const recoveredTask = recoveredRuntime.store.getResearchTask("wal-task-1");
      assert.ok(recoveredTask, "uncheckpointed WAL research task must be recovered after boot");
      assert.notEqual(recoveredTask.status, "queued", "startup recovery with autoRunTasks=true must actually pick up & process WAL-recovered queued task");

      // P1-4: Concurrent disable + closeUser while another runtime creation is in flight must not throw or leave zombie entries.
      const raceUserId = "user-race-close";
      const raceDataKey = randomUUID();
      const now = new Date().toISOString();
      app.database.prepare('INSERT INTO "user"(id, name, email, emailVerified, createdAt, updatedAt, isAnonymous) VALUES (?,?,?,?,?,?,?)')
        .run(raceUserId, "Race", `${raceUserId}@anonymous.invalid`, 0, now, now, 1);
      app.database.prepare("INSERT INTO website_accounts(user_id, data_key, role, status, created_at) VALUES (?,?,?,?,?)")
        .run(raceUserId, raceDataKey, "user", "active", now);
      app.database.prepare("INSERT INTO website_wallets(user_id, granted, charged) VALUES (?,?,?)").run(raceUserId, 0, 0);

      const getPromise = app.runtimes.get(raceUserId).catch(() => undefined);
      app.accounts.disable(raceUserId, true);
      await assert.doesNotReject(() => app.runtimes.closeUser(raceUserId, "account_disabled"));
      await getPromise;
      assert.equal(app.runtimes.hasRuntime(raceUserId), false, "closed runtime must not linger in loaded/runtimes map");
    } finally {
      // Concurrent get + full server close must cleanly finish teardown.
      await assert.doesNotReject(() => app.close());
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Battlefield 3: Plan A invite links (new-guest-only, L1+L2 fingerprint dedup, closed guest gate, HMAC-only storage, concurrent last-slot race, revoke/expiry, unified rate limit) + untrusted proxy health warning + platform save/test security + linear-time PEM redaction", async (t) => {
  const h = await redTeamHarness({
    inviteRateLimit: { maxRequests: 40, windowMs: 60_000 },
    physicalProvider: (profile) => ({
      name: profile.providerId,
      defaultModel: profile.model,
      async complete(req) {
        return { content: "pong", model: req.model, usage: { inputTokens: 5, outputTokens: 2 } };
      },
      async *completeStream(req) {
        yield { type: "delta", text: "pong" };
        yield { type: "done", model: req.model, finishReason: "stop", usage: { inputTokens: 5, outputTokens: 2 } };
      },
    }),
  }, (config) => {
    config.trustedProxies = []; // Direct mode: any X-Forwarded-For is untrusted!
    config.platform = {
      apiKey: "synthetic-platform-key-v1",
      model: "deepseek-flash",
      prices: { input: 2, cachedInput: 0.04, output: 8, search: 0.005 },
    };
  });
  t.after(() => h.dispose());

  // Admin login + enable strict public anti-abuse & close public guest door to prove invite channel bypasses both!
  const admin = await h.loginAdmin();
  h.billing.configure({
    enabled: true,
    trialCny: 0.2,
    totalBudgetCny: 100,
    guestAccessEnabled: false,
    antiAbuse: {
      enabled: true,
      requirePow: true,
      powBaseDifficulty: 8,
      powMaxDifficulty: 12,
      dedupeDeviceNonce: true,
      dedupeFingerprint: true,
      maxGrantsPerIp: 1,
      maxGrantsPerSubnet: 1,
      windowHours: 24,
    },
  });

  // 1) Untrusted X-Forwarded-For triggers proxyHealth diagnostic warning while being stripped.
  const blockedPublic = await h.request("/v1/auth/sign-in/anonymous", "", "POST", {
    deviceNonce: "public-blocked-1234",
  }, { "X-Forwarded-For": "203.0.113.88" });
  assert.equal(blockedPublic.status, 403, "public anonymous guest must be rejected when guestAccessEnabled=false");
  const health = await (await h.request("/v1/admin/system/health", admin.cookie)).json() as {
    proxyHealth: { trustedProxiesConfigured: boolean; untrustedForwardedCount: number; lastUntrustedForwardedAt?: string };
    eventStats: { byCategory: Record<string, number> };
  };
  assert.equal(health.proxyHealth.trustedProxiesConfigured, false);
  assert.ok(health.proxyHealth.untrustedForwardedCount >= 1);
  assert.ok(health.proxyHealth.lastUntrustedForwardedAt);

  // 2) Admin creates a resume invite link (¥3, maxUses=2). Non-admin gets 403.
  const createRes = await h.request("/v1/admin/invites", admin.cookie, "POST", {
    label: "2026 春招简历专属",
    grantCny: 3,
    maxUses: 2,
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  });
  assert.equal(createRes.status, 201, await createRes.clone().text());
  const created = await createRes.json() as {
    invite: { id: string; codePrefix: string; grantCny: number; maxUses: number; usedCount: number; active: boolean };
    code: string;
    shareUrl: string;
  };
  assert.ok(created.code.startsWith("clw_"));
  assert.ok(created.shareUrl.includes(`?invite=${encodeURIComponent(created.code)}`));

  // Verify ZERO plaintext invite code in SQLite.
  const rawInviteRow = h.database.prepare("SELECT code_hmac, code_prefix FROM website_invites WHERE id = ?").get(created.invite.id) as { code_hmac: string; code_prefix: string };
  assert.notEqual(rawInviteRow.code_hmac, created.code);
  assert.equal(rawInviteRow.code_hmac.includes(created.code), false);
  assert.equal(rawInviteRow.code_prefix, created.code.slice(0, 10));

  // 3) Interviewer 1 opens with inviteCode (NO PoW, same company IP, guestAccessEnabled=false!) -> enters with ¥3!
  const int1Res = await h.request("/v1/auth/sign-in/anonymous", "", "POST", {
    inviteCode: created.code,
    deviceNonce: "interviewer-laptop-001",
    fingerprint: "fp-interviewer-chrome-001",
  });
  assert.equal(int1Res.status, 200, await int1Res.clone().text());
  const int1Body = await int1Res.json() as { trialGrant?: { decision: string; grantedCny: number }; invite?: { status: string; grantedCny: number } };
  assert.equal(int1Body.trialGrant?.decision, "invite_granted");
  assert.equal(int1Body.trialGrant?.grantedCny, 3);
  assert.equal(int1Body.invite?.status, "redeemed");
  const int1Cookie = int1Res.headers.getSetCookie().map((v) => v.split(";")[0]).join("; ");

  // Verify fingerprint_hmac is persisted in website_invite_claims (zero plaintext fingerprint).
  const claimRow1 = h.database.prepare(
    "SELECT device_nonce_hmac, fingerprint_hmac FROM website_invite_claims WHERE invite_id = ? LIMIT 1",
  ).get(created.invite.id) as { device_nonce_hmac: string | null; fingerprint_hmac: string | null };
  assert.ok(claimRow1.device_nonce_hmac && claimRow1.device_nonce_hmac !== "interviewer-laptop-001");
  assert.ok(claimRow1.fingerprint_hmac && claimRow1.fingerprint_hmac !== "fp-interviewer-chrome-001");

  // Non-admin cannot access /v1/admin/invites.
  assert.equal((await h.request("/v1/admin/invites", int1Cookie)).status, 403);

  // 4) Same device clears cookies and replays the SAME invite while guestAccessEnabled=false ->
  // MUST be rejected with 403 + specific reason, ZERO Set-Cookie, ZERO new user rows, used_count stays 1!
  const usersBeforeReplay = (h.database.prepare('SELECT COUNT(*) AS n FROM "user"').get() as { n: number }).n;
  const replayRes = await h.request("/v1/auth/sign-in/anonymous", "", "POST", {
    inviteCode: created.code,
    deviceNonce: "interviewer-laptop-001",
  });
  assert.equal(replayRes.status, 403, "already_claimed replay must be blocked when guestAccessEnabled=false");
  assert.equal(replayRes.headers.getSetCookie().length, 0, "rejected closed-guest invite must never issue Set-Cookie");
  const replayErr = await replayRes.json() as { error?: { code?: string; message?: string } };
  assert.equal(replayErr.error?.code, "guest_access_disabled");
  assert.match(replayErr.error?.message ?? "", /已领取过/);
  assert.equal((h.database.prepare('SELECT COUNT(*) AS n FROM "user"').get() as { n: number }).n, usersBeforeReplay);

  // 4b) L2 fingerprint dedup: interviewer opens incognito (brand new deviceNonce!) with the SAME fingerprint while guestAccessEnabled=false ->
  // MUST ALSO be rejected with 403, ZERO Set-Cookie, ZERO new user rows, used_count stays 1!
  const fpReplayRes = await h.request("/v1/auth/sign-in/anonymous", "", "POST", {
    inviteCode: created.code,
    deviceNonce: "interviewer-incognito-brand-new-nonce",
    fingerprint: "fp-interviewer-chrome-001",
  });
  assert.equal(fpReplayRes.status, 403, "L2 fingerprint replay must be blocked when guestAccessEnabled=false");
  assert.equal(fpReplayRes.headers.getSetCookie().length, 0, "rejected L2 fingerprint replay must never issue Set-Cookie");
  const fpReplayErr = await fpReplayRes.json() as { error?: { code?: string; message?: string } };
  assert.equal(fpReplayErr.error?.code, "guest_access_disabled");
  assert.match(fpReplayErr.error?.message ?? "", /浏览器环境已领取过/);
  assert.equal((h.database.prepare('SELECT COUNT(*) AS n FROM "user"').get() as { n: number }).n, usersBeforeReplay);

  // 5) Concurrent race on the LAST remaining slot (maxUses=2, currently used=1) under Plan A defaults (requirePow=false, maxGrantsPerIp=0, guestAccessEnabled=false):
  // 5 distinct interviewers race -> strictly 1 wins with 200 + ¥3; all 4 losers MUST get 403, ZERO Set-Cookie, ZERO public trialCny, ZERO orphan rows!
  h.billing.configure({
    enabled: true,
    trialCny: 0.2,
    totalBudgetCny: 100,
    guestAccessEnabled: false,
    antiAbuse: {
      enabled: true,
      requirePow: false,
      powBaseDifficulty: 10,
      powMaxDifficulty: 14,
      dedupeDeviceNonce: true,
      dedupeFingerprint: true,
      maxGrantsPerIp: 0,
      maxGrantsPerSubnet: 0,
      windowHours: 24,
    },
  });
  const usersBeforeRace = (h.database.prepare('SELECT COUNT(*) AS n FROM "user"').get() as { n: number }).n;
  const accountsBeforeRace = (h.database.prepare("SELECT COUNT(*) AS n FROM website_accounts").get() as { n: number }).n;
  const raceResults = await Promise.all(
    Array.from({ length: 5 }, (_, idx) =>
      h.request("/v1/auth/sign-in/anonymous", "", "POST", {
        inviteCode: created.code,
        deviceNonce: `interviewer-race-laptop-00${idx}`,
      }).then(async (r) => ({
        status: r.status,
        cookies: r.headers.getSetCookie(),
        body: await r.json() as { invite?: { status: string; grantedCny: number }; trialGrant?: { grantedCny: number }; error?: { code?: string; message?: string } },
      })),
    ),
  );
  const winners = raceResults.filter((r) => r.status === 200 && r.body.invite?.status === "redeemed");
  const losers = raceResults.filter((r) => r.status !== 200);
  assert.equal(winners.length, 1, "strictly one concurrent request may claim the final invite slot");
  assert.equal(losers.length, 4, "all 4 concurrent losers under guestAccessEnabled=false must be rejected");
  for (const loser of losers) {
    assert.equal(loser.status, 403);
    assert.equal(loser.cookies.length, 0, "concurrent loser under guestAccessEnabled=false must never receive Set-Cookie");
    assert.equal(loser.body.error?.code, "guest_access_disabled");
  }
  assert.equal((h.database.prepare('SELECT COUNT(*) AS n FROM "user"').get() as { n: number }).n, usersBeforeRace + 1, "losers must not leave orphan Better Auth user rows");
  assert.equal((h.database.prepare("SELECT COUNT(*) AS n FROM website_accounts").get() as { n: number }).n, accountsBeforeRace + 1, "losers must not leave orphan website_accounts rows");
  const listAfterRace = await (await h.request("/v1/admin/invites", admin.cookie)).json() as { invites: Array<{ id: string; usedCount: number; active: boolean }> };
  const invRow = listAfterRace.invites.find((i) => i.id === created.invite.id);
  assert.equal(invRow?.usedCount, 2);
  assert.equal(invRow?.active, false);

  // 6) Retired POST /v1/invites/redeem returns 404, already-logged-in user never stacks quota or burns used_count,
  // then test revoke, expiry, billing_disabled, L2 fingerprint replay under open guest, and unified invite rate limiting.
  const create2 = await (await h.request("/v1/admin/invites", admin.cookie, "POST", {
    label: "二面通道",
    grantCny: 2,
    maxUses: 5,
  })).json() as { invite: { id: string }; code: string };
  const retiredRedeemRes = await h.request("/v1/invites/redeem", int1Cookie, "POST", {
    code: create2.code,
    deviceNonce: "interviewer-laptop-001",
  });
  assert.equal(retiredRedeemRes.status, 404, "POST /v1/invites/redeem must be removed (404)");
  // Already-logged-in user posting inviteCode to /v1/auth/sign-in/anonymous is idempotent no-op: no extra quota, used_count stays 0!
  const signedInInviteAttempt = await h.request("/v1/auth/sign-in/anonymous", int1Cookie, "POST", {
    inviteCode: create2.code,
    deviceNonce: "interviewer-laptop-001",
    fingerprint: "fp-interviewer-chrome-001",
  });
  assert.equal(signedInInviteAttempt.status, 200);
  const usageUnchanged = await (await h.request("/v1/account/usage", int1Cookie)).json() as { grantedCny: number };
  assert.equal(usageUnchanged.grantedCny, 3, "existing logged-in account must never receive stacked invite quota");
  const invitesAfterSignedInAttempt = await (await h.request("/v1/admin/invites", admin.cookie)).json() as { invites: Array<{ id: string; usedCount: number }> };
  assert.equal(invitesAfterSignedInAttempt.invites.find((i) => i.id === create2.invite.id)?.usedCount, 0, "logged-in invite attempt must not consume used_count");

  // Revoke invite2 -> disabled & blocked from entering closed guest door.
  const revokeRes = await h.request(`/v1/admin/invites/${encodeURIComponent(create2.invite.id)}`, admin.cookie, "PATCH", { enabled: false });
  assert.equal(revokeRes.status, 200);
  const revokedEntry = await h.request("/v1/auth/sign-in/anonymous", "", "POST", {
    inviteCode: create2.code,
    deviceNonce: "interviewer-after-revoke-01",
  });
  assert.equal(revokedEntry.status, 403, "revoked invite must not bypass closed guestAccessEnabled=false");

  // Expired invite -> rejected with 403 under closed guest gate.
  const expiredInvite = await (await h.request("/v1/admin/invites", admin.cookie, "POST", {
    label: "过期通道",
    grantCny: 1,
    maxUses: 5,
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  })).json() as { invite: { id: string }; code: string };
  h.database.prepare("UPDATE website_invites SET expires_at = ? WHERE id = ?").run("2020-01-01T00:00:00.000Z", expiredInvite.invite.id);
  const expiredGate = await h.request("/v1/auth/sign-in/anonymous", "", "POST", {
    inviteCode: expiredInvite.code,
    deviceNonce: "interviewer-expired-01",
  });
  assert.equal(expiredGate.status, 403);
  assert.match((await expiredGate.json() as { error?: { message?: string } }).error?.message ?? "", /已过期/);

  // Closed guest gate + billing.enabled=false -> MUST reject with 403 (never create guest account when billing is off).
  await h.request(`/v1/admin/invites/${encodeURIComponent(create2.invite.id)}`, admin.cookie, "PATCH", { enabled: true });
  h.billing.configure({ enabled: false, trialCny: 0.2, totalBudgetCny: 100, guestAccessEnabled: false });
  const closedBillingOff = await h.request("/v1/auth/sign-in/anonymous", "", "POST", {
    inviteCode: create2.code,
    deviceNonce: "interviewer-closed-billing-off",
  });
  assert.equal(closedBillingOff.status, 403, "closed guest gate must reject invite when billing.enabled=false");
  assert.equal(closedBillingOff.headers.getSetCookie().length, 0);

  // Open guest + billing disabled -> does not consume invite slot.
  h.billing.configure({ enabled: false, trialCny: 0.2, totalBudgetCny: 100, guestAccessEnabled: true });
  const disabledBillingGuest = await h.request("/v1/auth/sign-in/anonymous", "", "POST", {
    inviteCode: create2.code,
    deviceNonce: "interviewer-billing-off-01",
  });
  const disabledBillingBody = await disabledBillingGuest.json() as { invite?: { status: string } };
  assert.equal(disabledBillingBody.invite?.status, "billing_disabled");
  const invitesAfterBillingOff = await (await h.request("/v1/admin/invites", admin.cookie)).json() as { invites: Array<{ id: string; usedCount: number }> };
  assert.equal(invitesAfterBillingOff.invites.find((i) => i.id === create2.invite.id)?.usedCount, 0, "billing_disabled must not burn invite slot");

  // Already-claimed replay under OPEN guest with anti-abuse disabled (both L1 deviceNonce AND L2 fingerprint!) -> must NOT leak public trialCny!
  h.billing.configure({ enabled: true, trialCny: 0.5, totalBudgetCny: 100, guestAccessEnabled: true, antiAbuse: { enabled: false, requirePow: false, powBaseDifficulty: 10, powMaxDifficulty: 14, dedupeDeviceNonce: false, dedupeFingerprint: false, maxGrantsPerIp: 0, maxGrantsPerSubnet: 0, windowHours: 24 } });
  const replayOpenRes = await h.request("/v1/auth/sign-in/anonymous", "", "POST", {
    inviteCode: created.code,
    deviceNonce: "interviewer-laptop-001",
  });
  assert.equal(replayOpenRes.status, 200);
  const replayOpenBody = await replayOpenRes.json() as { trialGrant?: { grantedCny: number; decision: string }; invite?: { status: string } };
  assert.equal(replayOpenBody.invite?.status, "already_claimed");
  assert.equal(replayOpenBody.trialGrant?.grantedCny, 0, "already_claimed L1 invite replay must never fall through and leak public trialCny");

  const fpReplayOpenRes = await h.request("/v1/auth/sign-in/anonymous", "", "POST", {
    inviteCode: created.code,
    deviceNonce: "interviewer-open-incognito-02",
    fingerprint: "fp-interviewer-chrome-001",
  });
  assert.equal(fpReplayOpenRes.status, 200);
  const fpReplayOpenBody = await fpReplayOpenRes.json() as { trialGrant?: { grantedCny: number; decision: string }; invite?: { status: string; reason?: string } };
  assert.equal(fpReplayOpenBody.invite?.status, "already_claimed");
  assert.match(fpReplayOpenBody.invite?.reason ?? "", /浏览器环境已领取过/);
  assert.equal(fpReplayOpenBody.trialGrant?.grantedCny, 0, "already_claimed L2 fingerprint invite replay must never leak public trialCny");

  // 6b) Concurrent L2 same-fingerprint incognito race (maxUses=10) under BOTH closed & open guest modes:
  // Strictly 1 winner, ZERO HTTP 500 (no uncaught UNIQUE constraint failed), used_count === 1, zero orphans when closed, zero trialCny leak when open!
  const fpRaceClosedInvite = await (await h.request("/v1/admin/invites", admin.cookie, "POST", {
    label: "L2并发关门测试",
    grantCny: 2,
    maxUses: 10,
  })).json() as { invite: { id: string }; code: string };
  h.billing.configure({ enabled: true, trialCny: 0.5, totalBudgetCny: 100, guestAccessEnabled: false });
  const usersBeforeFpClosedRace = (h.database.prepare('SELECT COUNT(*) AS n FROM "user"').get() as { n: number }).n;
  const accountsBeforeFpClosedRace = (h.database.prepare("SELECT COUNT(*) AS n FROM website_accounts").get() as { n: number }).n;
  const fpClosedRace = await Promise.all(
    Array.from({ length: 5 }, (_, idx) =>
      h.request("/v1/auth/sign-in/anonymous", "", "POST", {
        inviteCode: fpRaceClosedInvite.code,
        deviceNonce: `fp-race-closed-dev-${idx}`,
        fingerprint: "fp-shared-incognito-race-closed",
      }).then(async (r) => ({
        status: r.status,
        cookies: r.headers.getSetCookie(),
        body: await r.json() as { invite?: { status: string; grantedCny: number }; error?: { code?: string; message?: string } },
      })),
    ),
  );
  assert.equal(fpClosedRace.some((r) => r.status >= 500), false, "L2 concurrent race must never throw 500 UNIQUE constraint error");
  assert.equal(fpClosedRace.filter((r) => r.status === 200 && r.body.invite?.status === "redeemed").length, 1);
  const fpClosedLosers = fpClosedRace.filter((r) => r.status !== 200);
  assert.equal(fpClosedLosers.length, 4);
  for (const loser of fpClosedLosers) {
    assert.equal(loser.status, 403);
    assert.equal(loser.cookies.length, 0);
    assert.equal(loser.body.error?.code, "guest_access_disabled");
  }
  assert.equal((h.database.prepare('SELECT COUNT(*) AS n FROM "user"').get() as { n: number }).n, usersBeforeFpClosedRace + 1);
  assert.equal((h.database.prepare("SELECT COUNT(*) AS n FROM website_accounts").get() as { n: number }).n, accountsBeforeFpClosedRace + 1);
  assert.equal((h.database.prepare("SELECT used_count FROM website_invites WHERE id = ?").get(fpRaceClosedInvite.invite.id) as { used_count: number }).used_count, 1);

  const fpRaceOpenInvite = await (await h.request("/v1/admin/invites", admin.cookie, "POST", {
    label: "L2并发开门测试",
    grantCny: 2,
    maxUses: 10,
  })).json() as { invite: { id: string }; code: string };
  h.billing.configure({
    enabled: true,
    trialCny: 0.5,
    totalBudgetCny: 100,
    guestAccessEnabled: true,
    antiAbuse: { enabled: false, requirePow: false, powBaseDifficulty: 10, powMaxDifficulty: 14, dedupeDeviceNonce: false, dedupeFingerprint: false, maxGrantsPerIp: 0, maxGrantsPerSubnet: 0, windowHours: 24 },
  });
  const fpOpenRace = await Promise.all(
    Array.from({ length: 5 }, (_, idx) =>
      h.request("/v1/auth/sign-in/anonymous", "", "POST", {
        inviteCode: fpRaceOpenInvite.code,
        deviceNonce: `fp-race-open-dev-${idx}`,
        fingerprint: "fp-shared-incognito-race-open",
      }).then(async (r) => ({
        status: r.status,
        body: await r.json() as { invite?: { status: string; grantedCny: number }; trialGrant?: { grantedCny: number } },
      })),
    ),
  );
  assert.equal(fpOpenRace.every((r) => r.status === 200), true, "open-guest L2 concurrent race must never return 500");
  assert.equal(fpOpenRace.filter((r) => r.body.invite?.status === "redeemed" && r.body.trialGrant?.grantedCny === 2).length, 1);
  assert.equal(fpOpenRace.filter((r) => r.body.invite?.status === "already_claimed" && r.body.trialGrant?.grantedCny === 0).length, 4);
  assert.equal((h.database.prepare("SELECT used_count FROM website_invites WHERE id = ?").get(fpRaceOpenInvite.invite.id) as { used_count: number }).used_count, 1);

  // Unified invite sliding-window rate limit on POST /v1/auth/sign-in/anonymous with inviteCode && !current
  // MUST trigger 429 even when guestAccessEnabled=true (not only when guestAccessEnabled=false)!
  let sawInvite429 = false;
  for (let i = 0; i < 45; i += 1) {
    const r = await h.request("/v1/auth/sign-in/anonymous", "", "POST", {
      inviteCode: `clw_bruteforce_attempt_${i}_000000`,
      deviceNonce: `bruteforce-dev-${i}-0000`,
    });
    if (r.status === 429) {
      const body = await r.json() as { error?: { code?: string } };
      assert.equal(body.error?.code, "invite_rate_limited");
      sawInvite429 = true;
      break;
    }
  }
  assert.equal(sawInvite429, true, "POST /v1/auth/sign-in/anonymous with inviteCode must enforce unified sliding-window 429 rate limit even when guestAccessEnabled=true");

  // 7) Platform connection test security & hygiene (P1-3 + P2-1 + P2-2).
  const http5xxBefore = (await (await h.request("/v1/admin/system/health", admin.cookie)).json() as { eventStats: { byCategory: Record<string, number> } }).eventStats.byCategory.http_5xx ?? 0;

  // Invalid private baseUrl in save & test must return HTTP 400 (NOT 500, zero http_5xx!).
  const badSave = await h.request("/v1/admin/model-connections", admin.cookie, "POST", {
    providerId: "custom",
    displayName: "内网测试",
    baseUrl: "http://127.0.0.1:8080/v1",
    enabled: true,
    defaultModel: "gpt-test",
    models: [{ modelId: "gpt-test", prices: { input: 1, cachedInput: 0.5, output: 2, search: 0, currency: "CNY" } }],
    apiKey: "synthetic-custom-key",
  });
  assert.equal(badSave.status, 400);

  const badTest = await h.request("/v1/admin/model-connections/test", admin.cookie, "POST", {
    providerId: "custom",
    model: "gpt-test",
    baseUrl: "http://169.254.169.254/latest/meta-data",
    apiKey: "synthetic-custom-key",
  });
  assert.equal(badTest.status, 400);

  // Unresolvable custom host (DNS ENOTFOUND) in test MUST return HTTP 400 (NOT 500, zero http_5xx!).
  const dnsMissTest = await h.request("/v1/admin/model-connections/test", admin.cookie, "POST", {
    providerId: "custom",
    model: "gpt-test",
    baseUrl: "https://nonexistent-clew-redteam-host.invalid/v1",
    apiKey: "synthetic-custom-key",
  });
  assert.equal(dnsMissTest.status, 400, "DNS lookup failure on custom baseUrl must map to 400 invalid_base_url");

  // Save a legitimate custom connection using a public IP literal (skips DNS in offline sandbox) and verify:
  // 1) POST /v1/admin/model-connections (save) blocks changing baseUrl without re-entering apiKey!
  // 2) POST /v1/admin/model-connections/test blocks changing baseUrl without re-entering apiKey!
  // 3) Normalized equivalent URL (e.g. :443 + trailing slash) does NOT falsely trigger 400!
  const savedCustomRes = await h.request("/v1/admin/model-connections", admin.cookie, "POST", {
    providerId: "custom",
    displayName: "Custom Platform",
    baseUrl: "https://1.1.1.1/v1",
    enabled: true,
    defaultModel: "m1",
    models: [{ modelId: "m1", prices: { input: 1, cachedInput: 0.5, output: 2, search: 0, currency: "CNY" } }],
    apiKey: "stored-vendor-a-secret",
  });
  assert.equal(savedCustomRes.status, 200, await savedCustomRes.clone().text());
  const savedCustom = await savedCustomRes.json() as { id: string; baseUrl: string };

  const saveExfilAttempt = await h.request("/v1/admin/model-connections", admin.cookie, "POST", {
    id: savedCustom.id,
    providerId: "custom",
    displayName: "Custom Platform",
    baseUrl: "https://8.8.8.8/v1",
    enabled: true,
    defaultModel: "m1",
    models: [{ modelId: "m1", prices: { input: 1, cachedInput: 0.5, output: 2, search: 0, currency: "CNY" } }],
  });
  assert.equal(saveExfilAttempt.status, 400, "connections.save must reject changing custom baseUrl without a new apiKey");

  // Attempting to test stored key against a DIFFERENT baseUrl MUST be rejected with 400!
  const exfilAttempt = await h.request("/v1/admin/model-connections/test", admin.cookie, "POST", {
    id: savedCustom.id,
    providerId: "custom",
    model: "m1",
    baseUrl: "https://8.8.8.8/v1",
  });
  assert.equal(exfilAttempt.status, 400, "reusing stored platform key with modified baseUrl must be rejected");

  // Normalized equivalent baseUrl (:443 + trailing slash) must succeed without falsely triggering key-change rejection.
  const equivalentUrlTest = await h.request("/v1/admin/model-connections/test", admin.cookie, "POST", {
    id: savedCustom.id,
    providerId: "custom",
    model: "m1",
    baseUrl: "https://1.1.1.1:443/v1/",
  });
  assert.equal(equivalentUrlTest.status, 200, await equivalentUrlTest.clone().text());
  assert.equal((await equivalentUrlTest.json() as { ok: boolean }).ok, true);

  // Valid stateless platform test MUST NOT spin up admin runtime or pollute website_calls / usage-audit!
  assert.equal(h.runtimes.hasRuntime(admin.user.id), false);
  const callsBefore = (h.database.prepare("SELECT COUNT(*) AS n FROM website_calls").get() as { n: number }).n;
  const okTest = await h.request("/v1/admin/model-connections/test", admin.cookie, "POST", {
    id: "website-platform",
    providerId: "deepseek",
    model: "deepseek-flash",
  });
  assert.equal(okTest.status, 200);
  assert.equal((await okTest.json() as { ok: boolean }).ok, true);
  assert.equal(h.runtimes.hasRuntime(admin.user.id), false, "stateless platform connection test must not instantiate admin runtime");
  assert.equal((h.database.prepare("SELECT COUNT(*) AS n FROM website_calls").get() as { n: number }).n, callsBefore, "platform connection test must not pollute website_calls");

  const http5xxAfter = (await (await h.request("/v1/admin/system/health", admin.cookie)).json() as { eventStats: { byCategory: Record<string, number> } }).eventStats.byCategory.http_5xx ?? 0;
  assert.equal(http5xxAfter, http5xxBefore, "invalid baseUrl 400s must never increment http_5xx health alert");

  // 8) Redaction boundary injection (P3-1) + ReDoS linearity + Error/trailing-hyphen/truncation-boundary checks.
  const pemBegin = ["-----BEGIN", "RSA PRIVATE KEY-----"].join(" ");
  const pemEnd = ["-----END", "RSA PRIVATE KEY-----"].join(" ");
  const pemText = `header\n${pemBegin}\nMIIEpAIBAAKCAQEAsecretbase64line\n${pemEnd}\nfooter`;
  const cleanedPem = sanitizeAuditMultilineText(pemText, 4096).text;
  assert.equal(cleanedPem.includes("MIIEpAIBAAKCAQEAsecretbase64line"), false);
  assert.match(cleanedPem, /\[REDACTED_PRIVATE_KEY\]/);

  // ReDoS adversarial check: 20,000 repeated unclosed BEGIN headers (~640 KB) MUST finish linearly (< 300ms).
  const redosPayload = `${pemBegin}\n`.repeat(20_000);
  const redosStart = performance.now();
  const redosCleaned = sanitizeAuditMultilineText(redosPayload, 4096).text;
  const redosElapsed = performance.now() - redosStart;
  assert.ok(redosElapsed < 300, `PEM scrubber must run in linear O(N) time (took ${redosElapsed.toFixed(1)}ms)`);
  assert.equal(redosCleaned, "[REDACTED_PRIVATE_KEY]");

  // Error object input to sanitizeAuditText must also be pre-scrubbed before truncation.
  const boundaryGhp = `${"a".repeat(25)} ${["ghp", "1234567890abcdef123456"].join("_")}`;
  const cleanedBoundary = sanitizeAuditText(boundaryGhp, 36);
  assert.equal(cleanedBoundary.includes("ghp_"), false, "secret straddling truncation boundary must be scrubbed before slicing");
  const cleanedErrorBoundary = sanitizeAuditText(new Error(boundaryGhp), 36);
  assert.equal(cleanedErrorBoundary.includes("ghp_"), false, "Error message secret straddling truncation boundary must be scrubbed");

  // Invite token ending with hyphen `-` (base64url char) must be fully redacted!
  const hyphenInvite = "clw_abcd1234567890xy-";
  const cleanedHyphenInvite = sanitizeAuditText(`https://clew.fun/?invite=${hyphenInvite}`, 200);
  assert.equal(cleanedHyphenInvite.includes("clw_"), false, "clw_ invite ending with '-' must be completely redacted");
  assert.match(cleanedHyphenInvite, /\[REDACTED_INVITE\]/);

  const cleanedInvite = sanitizeAuditText(`https://clew.fun/?invite=${created.code}`, 200);
  assert.equal(cleanedInvite.includes(created.code), false);
  assert.match(cleanedInvite, /\[REDACTED_INVITE\]/);

  const cleanedHealthPath = sanitizeHealthText("ENOSPC copying /backups/2026/users/11111111-2222-3333-4444-555555555555/clew.sqlite");
  assert.equal(cleanedHealthPath.includes("11111111-2222-3333-4444-555555555555"), false);

  // Truncation-boundary /users/<uuid> path MUST be scrubbed BEFORE maxLength slicing!
  const longHealthPath = `${"E".repeat(185)} /data/users/11111111-2222-3333-4444-555555555555/clew.sqlite`;
  const cleanedLongHealth = sanitizeHealthText(longHealthPath, 200);
  assert.equal(cleanedLongHealth.includes("11111111"), false, "UUID straddling sanitizeHealthText maxLength must be redacted before truncation");
});

test("Battlefield 4: Key rotation matrix (in-place + delete-and-readd across resume, term preview, doc explanation, translation) + strict funding boundary + P2-4/P2-5 meter + P2-7 terminal callback safety", async (t) => {
  let failUpstream = true;
  const h = await redTeamHarness({
    documentParser: {
      providerId: "mineru-local",
      async parse() {
        const text = "Hello transformer architecture in research documents.";
        return {
          blocks: [
            {
              id: "blk-1",
              ordinal: 0,
              text,
              anchor: { kind: "pdf" as const, pageNumber: 1, exact: text },
            },
          ],
          parser: { provider: "mineru-local" as const, adapterVersion: 3 },
        };
      },
    },
    physicalProvider: (profile) => ({
      name: profile.providerId,
      defaultModel: profile.model,
      async complete(req) {
        if (failUpstream) throw new Error("upstream 401 expired key");
        return { content: `ok:${profile.id}:${req.model}`, model: req.model, usage: { inputTokens: 8, outputTokens: 6 } };
      },
      async *completeStream(req) {
        if (failUpstream) throw new Error("upstream 401 expired key");
        if (req.context?.purpose === "document_translation") {
          const userMsg = req.envelope?.messages.find((m) => m.role === "user")?.content ?? req.prompt;
          const parsed = JSON.parse(userMsg) as { items: Array<{ id: string; readOnly?: boolean }> };
          const payload = JSON.stringify({
            items: parsed.items.filter((i) => !i.readOnly).map((i) => ({ id: i.id, text: "研究文档中的 Transformer 架构。" })),
            glossary: [],
          });
          yield { type: "delta", text: payload };
          yield { type: "done", model: req.model, finishReason: "stop", usage: { inputTokens: 10, outputTokens: 8 } };
          return;
        }
        yield { type: "delta", text: `ok:${profile.id}:${req.model} transformer architecture` };
        yield { type: "done", model: req.model, finishReason: "stop", usage: { inputTokens: 10, outputTokens: 8 } };
      },
    }),
  }, (config) => {
    config.platform = {
      apiKey: "synthetic-platform-key-old",
      model: "deepseek-flash",
      prices: { input: 2, cachedInput: 0.04, output: 8, search: 0.005 },
    };
  });
  t.after(() => h.dispose());

  h.billing.configure({ enabled: true, trialCny: 5, totalBudgetCny: 100 });
  const admin = await h.loginAdmin();
  const guestRes = await h.request("/v1/auth/sign-in/anonymous", "", "POST", { deviceNonce: `rot-guest-${randomUUID()}` });
  const guestCookie = guestRes.headers.getSetCookie().map((v) => v.split(";")[0]).join("; ");
  const guestMe = await (await h.request("/v1/me", guestCookie)).json() as { id: string };
  const runtime = await h.runtimes.get(guestMe.id);

  // 0) In-place platform key rotation (configurationVersion increments while keeping website-platform ID).
  const inPlaceTurn = await (await h.request("/v1/research-sessions/first-turn", guestCookie, "POST", {
    content: "原地轮换提问",
    webSearchMode: "off",
  }, { "Idempotency-Key": randomUUID() })).json() as { session: { id: string }; task: { id: string } };
  await runtime.service.research.processTask(inPlaceTurn.task.id);
  assert.equal(runtime.store.getResearchTask(inPlaceTurn.task.id)?.status, "failed");
  const versionBeforeInPlace = runtime.store.getResearchTask(inPlaceTurn.task.id)!.executionIntent!.model.configurationVersion;

  failUpstream = false;
  const rotateInPlaceRes = await h.request("/v1/admin/model-connections", admin.cookie, "POST", {
    id: "website-platform",
    providerId: "deepseek",
    displayName: "平台免费体验",
    baseUrl: "https://api.deepseek.com",
    enabled: true,
    defaultModel: "deepseek-flash",
    models: [{ modelId: "deepseek-flash", prices: { input: 2, cachedInput: 0.04, output: 8, search: 0.005, currency: "CNY" } }],
    apiKey: "synthetic-platform-key-in-place-v2",
  });
  assert.equal(rotateInPlaceRes.status, 200);
  const inPlaceRetryRes = await h.request(`/v1/research-tasks/${inPlaceTurn.task.id}/retry`, guestCookie, "POST", {});
  assert.equal(inPlaceRetryRes.status, 202, await inPlaceRetryRes.clone().text());
  await runtime.service.research.processTask(inPlaceTurn.task.id);
  const inPlaceRetried = runtime.store.getResearchTask(inPlaceTurn.task.id)!;
  assert.equal(inPlaceRetried.status, "completed");
  assert.equal(inPlaceRetried.executionIntent?.model.connectionId, "website-platform");
  assert.ok(inPlaceRetried.executionIntent!.model.configurationVersion > versionBeforeInPlace, "in-place rotation must bump frozen configurationVersion");

  // 1) Create a failed chat turn, a paused turn, a completed answer for term preview, and a document session with translation + explanation!
  failUpstream = true;
  const turn1 = await (await h.request("/v1/research-sessions/first-turn", guestCookie, "POST", {
    content: "测试删建轮换提问",
    webSearchMode: "off",
  }, { "Idempotency-Key": randomUUID() })).json() as { session: { id: string }; task: { id: string; nodeId?: string } };
  const rootNodeId = turn1.task.nodeId ?? turn1.session.id;
  await runtime.service.research.processTask(turn1.task.id);
  assert.equal(runtime.store.getResearchTask(turn1.task.id)?.status, "failed");

  const pausedTurnRes = await h.request(`/v1/research-nodes/${rootNodeId}/messages`, guestCookie, "POST", {
    content: "暂停测试问题",
    webSearchMode: "off",
  }, { "Idempotency-Key": randomUUID() });
  assert.equal(pausedTurnRes.status, 202, await pausedTurnRes.clone().text());
  const pausedTurn = await pausedTurnRes.json() as { task: { id: string } };
  await runtime.service.research.pauseTask(pausedTurn.task.id);
  assert.equal(runtime.store.getResearchTask(pausedTurn.task.id)?.status, "paused");

  // Create document session (import completes synchronously via processTask, translation fails on expired key).
  await runtime.service.setModelRouting("translation", "website-platform", "deepseek-flash", "off");
  const docView = await runtime.service.documents.create({
    fileName: "paper.pdf",
    mimeType: "application/pdf",
    bytes: Buffer.from("%PDF-1.4 red-team"),
    translationMode: "zh-CN",
    idempotencyKey: `doc-rot-${randomUUID()}`,
  });
  await runtime.service.researchImports.processTask(docView.document.importTaskId);
  const docAfterImport = runtime.service.documents.getView(docView.document.id);
  assert.ok(docAfterImport.document.originalSnapshotId);
  const failedTransTask = docAfterImport.translationTask ?? await runtime.service.documents.startTranslation(docView.document.id);
  // Wait for translation task to fail against expired key.
  await runtime.service.documents.resumeTasks();
  for (let i = 0; i < 40; i += 1) {
    const st = runtime.store.getResearchDocumentTranslationTask(failedTransTask.id)?.status;
    if (st === "failed") break;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(runtime.store.getResearchDocumentTranslationTask(failedTransTask.id)?.status, "failed");

  // Seed a document selection and fail a document explanation on the old platform connection.
  const docSelNow = new Date().toISOString();
  const docSelection = (await runtime.store.createResearchSelection({
    id: randomUUID(),
    sessionId: docView.document.sessionId,
    nodeId: docView.document.rootNodeId,
    status: "active",
    text: "transformer",
    anchor: {
      kind: "snapshot",
      contentSnapshotId: docAfterImport.document.originalSnapshotId!,
      blockId: "blk-1",
      startOffset: 6,
      endOffset: 17,
      exact: "transformer",
    },
    createdAt: docSelNow,
    updatedAt: docSelNow,
  }, `doc-sel-${randomUUID()}`)).selection;
  const docExpl = await runtime.service.documents.startExplanation(docView.document.id, docSelection.id);
  for (let i = 0; i < 40; i += 1) {
    const st = runtime.store.getResearchDocumentExplanation(docExpl.id)?.status;
    if (st === "failed") break;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(runtime.store.getResearchDocumentExplanation(docExpl.id)?.status, "failed");

  // 2) Delete-and-readd platform connection (creates new platform-<uuid> ID, deletes website-platform).
  failUpstream = false;
  assert.equal((await h.request("/v1/admin/model-connections/website-platform", admin.cookie, "DELETE")).status, 200);
  const newConn = await (await h.request("/v1/admin/model-connections", admin.cookie, "POST", {
    providerId: "deepseek",
    displayName: "新平台 DeepSeek",
    baseUrl: "https://api.deepseek.com",
    enabled: true,
    defaultModel: "deepseek-flash",
    models: [{ modelId: "deepseek-flash", prices: { input: 2, cachedInput: 0.04, output: 8, search: 0.005, currency: "CNY" } }],
    apiKey: "synthetic-platform-key-new",
  })).json() as { id: string };
  assert.ok(newConn.id.startsWith("platform-"));

  // Sync happens transparently on next HTTP request; verify retryTask, resumeTask, follow-up, term preview, doc explanation, and doc translation ALL recover onto newConn.id!
  const retryRes = await h.request(`/v1/research-tasks/${turn1.task.id}/retry`, guestCookie, "POST", {});
  assert.equal(retryRes.status, 202, await retryRes.clone().text());
  await runtime.service.research.processTask(turn1.task.id);
  const retriedTask = runtime.store.getResearchTask(turn1.task.id)!;
  assert.equal(retriedTask.status, "completed");
  assert.equal(retriedTask.executionIntent?.model.connectionId, newConn.id);

  const resumeRes = await h.request(`/v1/research-tasks/${pausedTurn.task.id}/resume`, guestCookie, "POST", {});
  assert.equal(resumeRes.status, 202, await resumeRes.clone().text());
  await runtime.service.research.processTask(pausedTurn.task.id);
  const resumedTask = runtime.store.getResearchTask(pausedTurn.task.id)!;
  assert.equal(resumedTask.status, "completed");
  assert.equal(resumedTask.executionIntent?.model.connectionId, newConn.id);

  // Follow-up turn on old node whose composerPreferences still referenced deleted website-platform -> recovers smoothly!
  const followUpRes = await h.request(`/v1/research-nodes/${rootNodeId}/messages`, guestCookie, "POST", {
    content: "删建换 Key 后追问",
    webSearchMode: "off",
  }, { "Idempotency-Key": randomUUID() });
  assert.equal(followUpRes.status, 202, await followUpRes.clone().text());
  const followUpTurn = await followUpRes.json() as { task: { id: string } };
  await runtime.service.research.processTask(followUpTurn.task.id);

  // P2-7 + delete-and-readd on Term Preview: install a THROWING terminal listener, start a preview on old node (inPlaceTurn.session.id whose node prefs still pointed to deleted website-platform!), verify it recovers onto newConn AND stays "completed" even when listener throws!
  runtime.service.setTermPreviewTerminalListener(() => {
    throw new Error("simulated telemetry callback boom");
  });
  const inPlaceMsgId = inPlaceRetried.outputMessageId;
  const inPlaceMsg = runtime.store.getResearchMessageBody(inPlaceMsgId)!;
  const termStart = inPlaceMsg.content.indexOf("transformer");
  const termSel = (await runtime.service.researchSelections.createSelection(
    inPlaceTurn.session.id,
    {
      nodeId: inPlaceTurn.session.id,
      anchor: {
        kind: "message",
        messageId: inPlaceMsgId,
        blockOrdinal: 0,
        startOffset: termStart,
        endOffset: termStart + "transformer".length,
        exact: "transformer",
      },
    },
    `term-sel-${randomUUID()}`,
  )).selection;
  const startedPreview = await runtime.service.termPreviews.startSelection(inPlaceTurn.session.id, termSel.id, `tp-${randomUUID()}`);
  await runtime.service.termPreviews.processTask(startedPreview.preview.id);
  const completedPreview = runtime.store.getResearchTermPreview(startedPreview.preview.id)!;
  assert.equal(completedPreview.status, "completed", "throwing onPreviewTerminal must never flip completed preview to failed (P2-7)");
  assert.equal(completedPreview.executionIntent?.model.connectionId, newConn.id, "term preview startAt on old node must fallback to new platform connection");
  runtime.service.setTermPreviewTerminalListener(undefined);

  // P2-7 + delete-and-readd on Document Explanation retry: throwing onDocumentExplanationTerminal MUST keep status === "completed"!
  runtime.service.setDocumentExplanationTerminalListener(() => {
    throw new Error("simulated doc explanation telemetry boom");
  });
  await runtime.service.documents.retryExplanation(docExpl.id);
  for (let i = 0; i < 40; i += 1) {
    const st = runtime.store.getResearchDocumentExplanation(docExpl.id)?.status;
    if (st === "completed" || st === "failed") break;
    await new Promise((r) => setTimeout(r, 25));
  }
  const completedDocExpl = runtime.store.getResearchDocumentExplanation(docExpl.id)!;
  assert.equal(completedDocExpl.status, "completed", "doc explanation retry after delete-and-readd + throwing callback must stay completed");
  assert.equal(completedDocExpl.executionIntent?.model.connectionId, newConn.id);
  runtime.service.setDocumentExplanationTerminalListener(undefined);

  // Delete-and-readd on Document Translation retry: even though translation route pointed to deleted website-platform, retryTranslation falls back to newConn (same platform funding)!
  await runtime.service.documents.retryTranslation(failedTransTask.id);
  for (let i = 0; i < 40; i += 1) {
    const st = runtime.store.getResearchDocumentTranslationTask(failedTransTask.id)?.status;
    if (st === "completed" || st === "failed") break;
    await new Promise((r) => setTimeout(r, 25));
  }
  const completedTrans = runtime.store.getResearchDocumentTranslationTask(failedTransTask.id)!;
  assert.equal(completedTrans.status, "completed", "platform translation retry must recover onto replacement platform connection");
  assert.equal(completedTrans.model.connectionId, newConn.id);

  // 3) Strict funding boundary (P2-3): user configures personal key, admin deletes ALL platform connections -> retrying a failed PLATFORM task MUST NOT silently bill user's personal key!
  await h.runtimes.setPersonalKey(guestMe.id, "synthetic-user-paid-personal-key");
  // Force a failed platform task (with non-quota provider_error) on newConn, then delete newConn.
  failUpstream = true;
  const platTurnRes = await h.request(`/v1/research-nodes/${rootNodeId}/messages`, guestCookie, "POST", {
    content: "平台边界测试",
    webSearchMode: "off",
    modelSelection: { connectionId: newConn.id, modelId: "deepseek-flash" },
  }, { "Idempotency-Key": randomUUID() });
  assert.equal(platTurnRes.status, 202, await platTurnRes.clone().text());
  const platTurn = await platTurnRes.json() as { task: { id: string } };
  await runtime.service.research.processTask(platTurn.task.id);
  assert.equal(runtime.store.getResearchTask(platTurn.task.id)?.status, "failed");
  assert.equal((await h.request(`/v1/admin/model-connections/${encodeURIComponent(newConn.id)}`, admin.cookie, "DELETE")).status, 200);
  failUpstream = false;

  const boundaryRetryRes = await h.request(`/v1/research-tasks/${platTurn.task.id}/retry`, guestCookie, "POST", {});
  assert.equal(boundaryRetryRes.status, 202);
  const boundaryTaskBeforeRun = runtime.store.getResearchTask(platTurn.task.id)!;
  assert.notEqual(
    boundaryTaskBeforeRun.executionIntent?.model.connectionId,
    "website-personal",
    "failed platform task must NEVER silently cross onto user's paid personal API key",
  );

  // 4) P2-4 StreamReserveTracker no per-chunk thrash in allowOverrunLastTask=true + P2-5 early break vs parser failure (BOTH instrumented & in-memory paths!).
  const meterDb = new DatabaseSync(":memory:");
  try {
    meterDb.exec('CREATE TABLE "user"(id TEXT PRIMARY KEY, email TEXT, emailVerified INTEGER DEFAULT 0, isAnonymous INTEGER DEFAULT 1);');
    migrateWebsite(meterDb);
    const accounts = new WebsiteAccounts(meterDb, []);
    const billing = new WebsiteBilling(meterDb, accounts);
    billing.configure({ enabled: true, trialCny: 0.0001, totalBudgetCny: 10, allowOverrunLastTask: true });
    meterDb.prepare('INSERT INTO "user"(id, email) VALUES (?, ?)').run("u-meter", "m@example.com");
    meterDb.prepare('INSERT INTO "user"(id, email) VALUES (?, ?)').run("u-meter-2", "m2@example.com");
    accounts.ensure({ id: "u-meter", email: "m@example.com", emailVerified: false });
    accounts.ensure({ id: "u-meter-2", email: "m2@example.com", emailVerified: false });
    assert.equal(billing.grantInitialTrial("u-meter"), true);
    assert.equal(billing.grantInitialTrial("u-meter-2", 5_000_000), true);

    let reserveCalls = 0;
    const origReserve = billing.reserve.bind(billing);
    billing.reserve = ((...args: Parameters<typeof billing.reserve>) => {
      reserveCalls += 1;
      return origReserve(...args);
    }) as typeof billing.reserve;

    const meter = new WebsiteMeter(
      billing,
      "u-meter",
      () => new AbortController().signal,
      { model: "deepseek-chat", prices: { input: 2, cachedInput: 0.04, output: 8, search: 0 } },
    );
    const fakeProfile = {
      id: "website-platform",
      managedBy: "platform" as const,
      providerId: "deepseek",
      displayName: "P",
      baseUrl: "https://api.deepseek.com",
      model: "deepseek-chat",
      enabled: true,
      credentialConfigured: true,
      configurationVersion: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const fastChunksProvider: ModelProvider = {
      name: "deepseek",
      defaultModel: "deepseek-chat",
      async complete() { return { content: "x", model: "deepseek-chat" }; },
      async *completeStream() {
        for (let i = 0; i < 40; i += 1) {
          yield { type: "delta", text: "这是一段用来测试宽松模式流式预留节流的长输出文本内容。" };
        }
        yield { type: "done", model: "deepseek-chat", finishReason: "stop", usage: { inputTokens: 10, outputTokens: 400 } };
      },
    };
    const metered = meter.provider(fastChunksProvider, fakeProfile);
    for await (const _ev of metered.completeStream!({ model: "deepseek-chat", prompt: "hi", context: { purpose: "direct_chat" } })) {
      // consume all 40 chunks synchronously (<500ms)
    }
    assert.ok(reserveCalls <= 3, `allowOverrunLastTask must not thrash billing.reserve on every chunk (got ${reserveCalls} calls for 40 chunks)`);

    // P2-5: test BOTH instrumented AND in-memory paths for:
    // (a) parser error -> MUST NOT abort with user_cancel
    // (b) early consumer break -> MUST already have signal.aborted===true with code==="user_cancel" INSIDE underlying generator's finally!
    const meter2 = new WebsiteMeter(
      billing,
      "u-meter-2",
      () => new AbortController().signal,
      { model: "deepseek-chat", prices: { input: 2, cachedInput: 0.04, output: 8, search: 0 } },
    );
    for (const instrumented of [true, false]) {
      let observedFailReason: unknown;
      const parserFailProvider: ModelProvider = {
        name: "deepseek",
        defaultModel: "deepseek-chat",
        physicalRequestsInstrumented: instrumented,
        async complete() { return { content: "x", model: "deepseek-chat" }; },
        async *completeStream(req) {
          req.signal?.addEventListener("abort", () => {
            observedFailReason = req.signal?.reason;
          });
          yield { type: "delta", text: "partial" };
          throw new Error("InvalidResponseDataError: malformed JSON chunk");
        },
      };
      await assert.rejects(async () => {
        for await (const _ev of meter2.provider(parserFailProvider, fakeProfile).completeStream!({ model: "deepseek-chat", prompt: "hi", context: { purpose: "direct_chat" } })) {
          // iterate until provider throws
        }
      }, /InvalidResponseDataError/);
      assert.notEqual(
        (observedFailReason as { code?: unknown } | undefined)?.code,
        "user_cancel",
        `instrumented=${instrumented}: non-abort parser failure must never abort with user_cancel`,
      );

      let abortedInsideFinally = false;
      let reasonInsideFinally: unknown;
      const earlyBreakProvider: ModelProvider = {
        name: "deepseek",
        defaultModel: "deepseek-chat",
        physicalRequestsInstrumented: instrumented,
        async complete() { return { content: "x", model: "deepseek-chat" }; },
        async *completeStream(req) {
          try {
            yield { type: "delta", text: "chunk-1" };
            yield { type: "delta", text: "chunk-2" };
          } finally {
            abortedInsideFinally = Boolean(req.signal?.aborted);
            reasonInsideFinally = req.signal?.reason;
          }
        },
      };
      for await (const _ev of meter2.provider(earlyBreakProvider, fakeProfile).completeStream!({ model: "deepseek-chat", prompt: "hi", context: { purpose: "direct_chat" } })) {
        break; // consumer breaks after first chunk!
      }
      assert.equal(abortedInsideFinally, true, `instrumented=${instrumented}: early break must abort signal BEFORE unwinding underlying stream iterator`);
      assert.equal(
        (reasonInsideFinally as { code?: unknown } | undefined)?.code,
        "user_cancel",
        `instrumented=${instrumented}: early break must tag abort reason as user_cancel`,
      );
    }

    billing.close();
  } finally {
    meterDb.close();
  }
});

test("Battlefield 5: P1-6 WebsiteTelemetry.pruneExpired reclaims SQLite freelist pages after deleteUserTurns even when zero expired rows are deleted", async () => {
  const root = await mkdtemp(join(tmpdir(), "clew-telemetry-reclaim-"));
  const dbPath = join(root, "admin-telemetry.sqlite");
  const telemetry = new WebsiteTelemetry(dbPath, {
    retentionDays: 90,
    flushIntervalMs: 60_000,
    pruneIntervalMs: 60_000,
  });
  try {
    const bigBody = "用于测试 SQLite 增量空页回收的大段文本内容。".repeat(400);
    for (let i = 0; i < 40; i += 1) {
      telemetry.recordTurn({
        userId: "user-to-delete",
        sessionId: "s-1",
        nodeId: "n-1",
        taskId: `t-${i}`,
        generationAttempt: 1,
        purpose: "direct_chat",
        fundingSource: "platform",
        model: "deepseek-chat",
        submittedAt: new Date().toISOString(),
        completedAt: new Date().toISOString(),
        status: "completed",
        promptText: bigBody,
        responseText: bigBody,
      });
    }
    telemetry.flush({ force: true });

    // Delete all turns via account deletion (NOT expiration!) -> creates significant freelist.
    const removed = telemetry.deleteUserTurns("user-to-delete");
    assert.equal(removed, 40);
    const freeBefore = (telemetry.db.prepare("PRAGMA freelist_count;").get() as { freelist_count: number }).freelist_count;
    assert.ok(freeBefore > 20, `expected non-trivial freelist after deleting 40 large turns, got ${freeBefore}`);

    // Now run pruneExpired() — zero rows are >90d expired, yet incremental_vacuum MUST still reclaim freelist!
    const pruned = telemetry.pruneExpired();
    assert.equal(pruned.deletedTurns, 0);
    assert.ok(pruned.reclaimedPages > 0, "pruneExpired must reclaim freelist pages even when deletedTurns === 0");
    const freeAfter = (telemetry.db.prepare("PRAGMA freelist_count;").get() as { freelist_count: number }).freelist_count;
    assert.ok(freeAfter < freeBefore, `expected freelist to drop (${freeBefore} -> ${freeAfter})`);
  } finally {
    telemetry.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("Pre-release P0-1 regression: Sec-Fetch-Site cross-site allows top-level HTML navigation while blocking /v1 API, plus IPv6 SSRF & right-to-left XFF", async () => {
  // 1) IPv6 SSRF hardening (IPv4-mapped, NAT64, loopback, ULA, link-local vs public)
  assert.equal(isPublicIpAddress("::ffff:127.0.0.1"), false);
  assert.equal(isPublicIpAddress("::ffff:7f00:1"), false);
  assert.equal(isPublicIpAddress("::ffff:10.0.0.1"), false);
  assert.equal(isPublicIpAddress("::ffff:169.254.169.254"), false);
  assert.equal(isPublicIpAddress("64:ff9b::127.0.0.1"), false);
  assert.equal(isPublicIpAddress("64:ff9b::7f00:1"), false);
  assert.equal(isPublicIpAddress("::1"), false);
  assert.equal(isPublicIpAddress("fe80::1"), false);
  assert.equal(isPublicIpAddress("fc00::1"), false);
  assert.equal(isPublicIpAddress("::ffff:1.1.1.1"), true);
  assert.equal(isPublicIpAddress("2606:4700:4700::1111"), true);

  // 2) Right-to-left XFF parsing rejects forged client hops placed before an unparseable/spoofed entry
  assert.equal(
    resolveClientIp("172.18.0.2", "1.1.1.1, garbage-hop, 198.51.100.7", ["172.16.0.0/12"]),
    "198.51.100.7",
  );
  assert.equal(
    resolveClientIp("172.18.0.2", "1.1.1.1, garbage-hop", ["172.16.0.0/12"]),
    "172.18.0.2",
  );

  // 3) Sec-Fetch-Site: cross-site top-level HTML navigate MUST succeed (never 403 landing),
  //    while cross-site /v1/* API requests MUST be rejected with 403.
  //    Use raw node:http so Undici's forbidden-header sanitization never strips Sec-Fetch-Mode/Dest.
  const rawReq = (originUrl: string, method: string, path: string, headers: Record<string, string>, body?: string) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      const target = new URL(path, originUrl);
      const req = httpRequest(
        {
          hostname: target.hostname,
          port: target.port,
          path: target.pathname + target.search,
          method,
          headers: { host: target.host, ...headers },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
        },
      );
      req.on("error", reject);
      if (body) req.write(body);
      req.end();
    });

  const h = await redTeamHarness();
  try {
    const landing = await rawReq(h.origin, "GET", "/", {
      "Sec-Fetch-Site": "cross-site",
      "Sec-Fetch-Mode": "navigate",
      "Sec-Fetch-Dest": "document",
    });
    assert.notEqual(landing.status, 403, `cross-site top-level HTML navigation must never return 403 (got ${landing.status}: ${landing.body})`);

    const crossApiGet = await rawReq(h.origin, "GET", "/v1/site", {
      "Sec-Fetch-Site": "cross-site",
      "Sec-Fetch-Mode": "cors",
      "Sec-Fetch-Dest": "empty",
    });
    assert.equal(crossApiGet.status, 403, "cross-site GET /v1/* API must return 403");

    const crossApiNavigate = await rawReq(h.origin, "GET", "/v1/site", {
      "Sec-Fetch-Site": "cross-site",
      "Sec-Fetch-Mode": "navigate",
      "Sec-Fetch-Dest": "document",
    });
    assert.equal(crossApiNavigate.status, 403, "cross-site navigate to /v1/* API must still return 403");

    const crossApiPost = await rawReq(
      h.origin,
      "POST",
      "/v1/auth/sign-in/anonymous",
      {
        "Content-Type": "application/json",
        "Sec-Fetch-Site": "cross-site",
        "Sec-Fetch-Mode": "cors",
        "Sec-Fetch-Dest": "empty",
      },
      "{}",
    );
    assert.equal(crossApiPost.status, 403, "cross-site POST /v1/* API must return 403");
  } finally {
    await h.close();
  }
});
