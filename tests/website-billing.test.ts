import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { WebsiteSecrets } from "../apps/api/dist/website/crypto.js";
import { WebsiteAccounts } from "../apps/api/dist/website/accounts.js";
import { WebsiteBilling, money } from "../apps/api/dist/website/billing.js";
import { WebsiteMeter } from "../apps/api/dist/website/meter.js";
import { freezePrice, priceUsage } from "../apps/api/dist/website/pricing.js";
import { migrateWebsite, WEBSITE_SCHEMA_VERSION } from "../apps/api/dist/website/schema.js";
import type { ProviderProfile } from "@clew/capture-contracts";
import { ModelProviderHttpError, type ModelProvider } from "@clew/model-gateway";

function fixture() {
  const db = new DatabaseSync(":memory:");
  db.exec('CREATE TABLE "user"(id TEXT PRIMARY KEY,email TEXT);');
  const secrets = new WebsiteSecrets("unit-test-only-".repeat(5));
  const accounts = new WebsiteAccounts(db);
  const billing = new WebsiteBilling(db, accounts);
  billing.configure({ trialCny: 1, totalBudgetCny: 2, enabled: true });
  for (const id of ["alice", "bob"]) { db.prepare('INSERT INTO "user" VALUES (?,?)').run(id, `${id}@example.com`); accounts.ensure({ id, email: `${id}@example.com`, emailVerified: true }); billing.grantInitialTrial(id); }
  return { db, accounts, billing, secrets };
}
const profile = (id = "website-platform"): ProviderProfile => ({ id, providerId: "deepseek", displayName: "Test", baseUrl: "https://api.deepseek.com", model: "deepseek-flash", enabled: true, credentialConfigured: true, configurationVersion: 1, createdAt: "2026-01-01", updatedAt: "2026-01-01" });
const platform = { model: "deepseek-flash", prices: { input: 1, cachedInput: 0.1, output: 2, search: 0.01 } };

test("migrating email-era wallets to owner claims preserves grants and is replayable", () => {
  const { db, billing } = fixture();
  try {
    const call = billing.admit("alice", "platform", "chat", money(0.25)); billing.settle(call, money(0.25));
    db.exec("DELETE FROM website_claims; ALTER TABLE website_claims RENAME COLUMN subject_id TO email_digest; DELETE FROM website_migrations WHERE version>=2; ALTER TABLE website_calls DROP COLUMN is_test; DROP TABLE website_price_versions; DROP TABLE website_physical_requests; DROP TABLE website_usage_outbox; DROP TABLE website_billing_adjustments;");
    db.prepare("INSERT INTO website_claims VALUES (?,?)").run("legacy-email-digest", "2026-01-01");
    const accounts = new WebsiteAccounts(db);
    const migrated = new WebsiteBilling(db, accounts);
    migrated.configure({ enabled: true, trialCny: 5, totalBudgetCny: 10 });
    migrated.ensureWallet("alice"); migrated.ensureWallet("bob"); migrateWebsite(db);
    assert.equal(migrated.view("alice").grantedCny, 1);
    assert.equal(migrated.view("alice").spentCny, 0.25);
    assert.equal(migrated.view("bob").grantedCny, 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM website_claims WHERE subject_id IN ('alice','bob')").get()?.n, 2);
  } finally { db.close(); }
});

test("trial grant and settlement are atomic and idempotent; one shared pool covers concurrent reservations", () => {
  const { db, billing, accounts } = fixture();
  try {
    billing.ensureWallet("alice"); assert.equal(billing.view("alice").grantedCny, 1);
    const a = billing.admit("alice", "platform", "chat", money(0.7));
    const b = billing.admit("bob", "platform", "memory", money(0.8));
    assert.throws(() => billing.admit("alice", "platform", "chapters", money(0.4)), /免费体验/);
    billing.settle(a, money(0.1)); billing.settle(a, money(0.9));
    assert.equal(billing.view("alice").spentCny, 0.1);
    assert.equal(billing.globalAvailable(), money(1.1));
    billing.settle(b, money(1.4));
    assert.equal(billing.view("bob").spentCny, 1); // supplier overage is paid by the platform
    assert.equal(billing.globalAvailable(), money(0.5));
    const held = billing.admit("alice", "platform", "explanation", money(0.4));
    const restarted = new WebsiteBilling(db, accounts);
    assert.equal(restarted.view("alice").reconciliationPending, true);
    const remaining = restarted.admit("alice", "platform", "chat", 1);
    restarted.settle(remaining, 0);
    restarted.settle(held, money(0.2));
    assert.equal(restarted.view("alice").reconciliationPending, false);
    migrateWebsite(db);
    assert.equal((db.prepare("SELECT MAX(version) AS version FROM website_migrations").get() as { version: number }).version, WEBSITE_SCHEMA_VERSION);
    db.prepare("INSERT INTO website_migrations VALUES (?,datetime('now'))").run(WEBSITE_SCHEMA_VERSION + 1);
    assert.throws(() => migrateWebsite(db), /newer release/);
  } finally { db.close(); }
});

test("physical stream meters reasoning, final usage and search; exhausted budget aborts without personal-key fallback", async () => {
  const { db, billing } = fixture();
  try {
    let calls = 0, aborted = false;
    const provider: ModelProvider = { name: "test", async complete() { throw new Error("Must observe the stream"); }, async *completeStream(request) {
      calls += 1;
      request.signal?.addEventListener("abort", () => { aborted = true; });
      yield { type: "reasoning", text: "measured thinking" };
      yield { type: "delta", text: "answer" };
      yield { type: "done", model: request.model, usage: { inputTokens: 100, inputCacheHitTokens: 50, outputTokens: 40 } };
    } };
    const meter = new WebsiteMeter(billing, "alice", () => new AbortController().signal, platform);
    const p = meter.provider(provider, profile());
    const request = { prompt: "hello", model: platform.model };
    assert.equal((await p.complete(request)).content, "answer");
    assert.equal(billing.view("alice").spentCny, 0.000135);
    aborted = false;
    billing.configure({ enabled: true, trialCny: 1, totalBudgetCny: 0.00014 });
    // Strict default rejects locally with 0 upstream calls and 0 unknown holds when remaining platform budget < 256 tokens.
    await assert.rejects(p.complete(request), /平台免费预算/);
    assert.equal(aborted, false);
    assert.equal(calls, 1);
    assert.equal(billing.view("alice").reconciliationPending, false);
    const personal = meter.provider(provider, profile("website-personal"));
    assert.equal((await personal.complete(request)).content, "answer");
    assert.equal(calls, 2);
    let failedCalls = 0;
    const failure = meter.provider({ name: "test", async complete() { failedCalls++; throw new ModelProviderHttpError("Invalid key", 401); } }, profile("website-personal"));
    await assert.rejects(failure.complete(request), /Invalid key/);
    assert.equal(failedCalls, 1);
    assert.equal(billing.view("alice").spentCny, 0.000135);
  } finally { db.close(); }
});

test("standalone search is charged and bound to the same owner; credential ciphertext rejects another owner", async () => {
  const { db, billing, secrets } = fixture();
  try {
    const meter = new WebsiteMeter(billing, "bob", () => new AbortController().signal, platform);
    const search = meter.search(profile(), async () => new Response('{"results":[]}'));
    await search("https://api.deepseek.com/v1/tools/search", { method: "POST" });
    assert.equal(billing.view("bob").spentCny, 0.01);
    assert.equal(billing.view("alice").spentCny, 0);
    await assert.rejects(search("http://127.0.0.1/private"), /官方/);
    const encrypted = secrets.credentials("alice").seal("example-key", "provider:personal");
    assert.equal(secrets.credentials("alice").open(encrypted, "provider:personal"), "example-key");
    assert.throws(() => secrets.credentials("bob").open(encrypted, "provider:personal"));
    assert.throws(() => secrets.credentials("alice").open(encrypted, "provider:platform"));
  } finally { db.close(); }
});

test("splitting a stream into small chunks does not exhaust a balance that covers the same full answer", async () => {
  const { db, billing } = fixture();
  try {
    // Give enough budget to pass Layer 1 (>= 256 tokens at 2 CNY/1M => 512 microCny + 1 input = 513 microCny).
    // Streaming 400 single-character ASCII chunks (= 100 tokens, 200 microCny) would blow 520 microCny if each chunk rounded up to 1 token.
    billing.configure({ enabled: true, trialCny: 1, totalBudgetCny: 0.00052 });
    const provider: ModelProvider = { name: "test", async complete() { throw new Error("Expected stream"); }, async *completeStream(request) {
      for (let i = 0; i < 400; i += 1) yield { type: "delta", text: i % 5 === 0 ? "" : "a" };
      yield { type: "done", model: request.model, usage: { inputTokens: 1, outputTokens: 100 } };
    } };
    const meter = new WebsiteMeter(billing, "alice", () => new AbortController().signal, platform);
    const response = await meter.provider(provider, profile()).complete({ prompt: "q", model: platform.model });
    assert.equal(response.content.length, 320);
    assert.equal(billing.view("alice").spentCny, 0.000201);
    assert.equal(billing.view("alice").reconciliationPending, false);
  } finally { db.close(); }
});

test("planAdmission uses tiered model output ceiling when requestedMaxTokens is omitted", () => {
  const { db, billing } = fixture();
  try {
    // Output price = 10 CNY/1M; trial balance = 0.20 CNY => tMax = 20_000 tokens.
    billing.configure({ enabled: true, trialCny: 0.20, totalBudgetCny: 10 });
    db.prepare('INSERT INTO "user" VALUES (?,?)').run("carol", "carol@example.com");
    const accounts = new WebsiteAccounts(db);
    accounts.ensure({ id: "carol", email: "carol@example.com", emailVerified: true });
    billing.grantInitialTrial("carol");
    const prices = { input: "0", cachedInput: "0", output: "10", search: "0", currency: "CNY" as const };
    const largePlan = billing.planAdmission({
      userId: "carol",
      source: "platform",
      model: "deepseek-v4-pro",
      category: "foreground_stream",
      inputCost: 0,
      estimatedInputTokens: 10,
      estimatedOutputCost: 0,
      price: prices,
    });
    assert.equal(largePlan.clampedMaxTokens, 20_000);
    billing.settle(largePlan.id, 0);

    const legacyPlan = billing.planAdmission({
      userId: "carol",
      source: "platform",
      model: "gpt-4o",
      category: "foreground_stream",
      inputCost: 0,
      estimatedInputTokens: 10,
      estimatedOutputCost: 0,
      price: prices,
    });
    assert.equal(legacyPlan.clampedMaxTokens, undefined);
    billing.settle(legacyPlan.id, 0);
  } finally { db.close(); }
});

test("overview().unknown returns frozen currency and cnyPerUnit, and supports USD reconciliation", () => {
  const { db, billing } = fixture();
  try {
    const usdPrice = freezePrice(
      { providerId: "openai", baseUrl: "https://api.openai.com/v1", model: "gpt-4.1" },
      { input: "2.00", cachedInput: "0.50", output: "8.00", search: "0", currency: "USD", cnyPerUnit: "7.25" },
      "2026-11-28T08:00:00.000Z",
    );
    const usdRecord = {
      physicalRequestId: "usd-unknown-call",
      requestedModel: "gpt-4.1",
      endpoint: "https://api.openai.com/v1/responses",
      createdAt: "2026-11-28T08:00:00.000Z",
      status: "started" as const,
      outputTokenEstimate: 0,
    };
    billing.startPhysical(
      "alice",
      {
        connectionId: "platform-openai",
        connectionVersion: 1,
        providerId: "openai",
        authorizationChannel: "api_key",
        fundingSource: "platform",
        price: usdPrice,
      },
      usdRecord,
      money(0.1),
    );
    billing.updatePhysical({ ...usdRecord, status: "unknown" });

    // Also create a legacy unknown call without a website_physical_requests row to verify LEFT JOIN fallback.
    const legacyId = billing.admit("alice", "platform", "deepseek-flash", money(0.01));
    billing.settle(legacyId, undefined);

    const unknownList = billing.overview().unknown as Array<{
      id: string;
      currency?: string;
      cnyPerUnit?: string;
    }>;
    assert.equal(unknownList.length, 2);
    const usdUnknown = unknownList.find((item) => item.id === "usd-unknown-call");
    const legacyUnknown = unknownList.find((item) => item.id === legacyId);
    assert.equal(usdUnknown?.currency, "USD");
    assert.equal(usdUnknown?.cnyPerUnit, "7.25");
    assert.equal(legacyUnknown?.currency, "CNY");
    assert.equal(legacyUnknown?.cnyPerUnit, undefined);

    billing.reconcile("usd-unknown-call", {
      eventId: "usd-reconcile-1",
      evidence: "OpenAI invoice #2026-11-01",
      original: "0.02",
      currency: "USD",
      cnyPerUnit: "7.25",
      usage: { inputTokens: 1000, outputTokens: 1000 },
    });

    assert.equal(billing.overview().unknown.length, 1);
    const settledRecord = (billing.requests() as any[]).find((item) => item.physicalRequestId === "usd-unknown-call");
    assert.equal(settledRecord.supplierBilledAmount.currency, "USD");
    assert.equal(settledRecord.supplierBilledAmount.original, "0.02");
    assert.equal(settledRecord.supplierBilledAmount.cny, "0.145");
    assert.equal(settledRecord.userChargedCny, 0.0725);
  } finally { db.close(); }
});

test("website schema v5 -> v6 cleans collected outbox rows, flushAudit deletes flushed rows, and requestsByRefs hits task_id IS NULL via physicalRequestId", async () => {
  const root = await mkdtemp(join(tmpdir(), "clew-website-v6-"));
  const db = new DatabaseSync(join(root, "accounts.sqlite"));
  try {
    db.exec('CREATE TABLE "user"(id TEXT PRIMARY KEY,email TEXT);');
    migrateWebsite(db);
    assert.equal(WEBSITE_SCHEMA_VERSION, 12);

    db.prepare("INSERT INTO website_usage_outbox (id, request_id, payload, collected_at) VALUES (?, ?, ?, ?)")
      .run("out-collected", "req-old", JSON.stringify({ physicalRequestId: "req-old" }), "2026-11-01T00:00:00.000Z");
    db.prepare("INSERT INTO website_usage_outbox (id, request_id, payload, collected_at) VALUES (?, ?, ?, NULL)")
      .run("out-pending", "req-pending", JSON.stringify({ physicalRequestId: "req-pending" }));
    db.exec(`
      DROP INDEX IF EXISTS website_usage_outbox_pending_idx;
      DELETE FROM website_migrations WHERE version >= 6;
    `);

    migrateWebsite(db);
    assert.equal((db.prepare("SELECT MAX(version) AS version FROM website_migrations").get() as { version: number }).version, 12);
    const outboxIndexes = (db.prepare("PRAGMA index_list(website_usage_outbox)").all() as Array<{ name: string }>).map((row) => row.name);
    assert.ok(outboxIndexes.includes("website_usage_outbox_pending_idx"));
    const remainingOutbox = db.prepare("SELECT id FROM website_usage_outbox").all() as Array<{ id: string }>;
    assert.deepEqual(remainingOutbox.map((r) => r.id), ["out-pending"]);
    db.exec("DELETE FROM website_usage_outbox");

    const auditPath = join(root, "audit.sqlite");
    const accounts = new WebsiteAccounts(db);
    const billing = new WebsiteBilling(db, accounts, { auditPath });
    try {
      billing.configure({ enabled: true, trialCny: 2, totalBudgetCny: 10 });
      for (const uid of ["alice", "bob"]) {
        db.prepare('INSERT INTO "user" VALUES (?,?)').run(uid, `${uid}@example.com`);
        accounts.ensure({ id: uid, email: `${uid}@example.com`, emailVerified: true });
        billing.grantInitialTrial(uid);
      }

      const frozen = freezePrice(
        { providerId: "deepseek", baseUrl: "https://api.deepseek.com", model: "deepseek-chat" },
        { input: "1", cachedInput: "0.1", output: "2", search: "0", currency: "CNY" },
        "2026-11-28T08:00:00.000Z",
      );
      const recordCall = (userId: string, physicalRequestId: string, workflowRunId?: string) => {
        const record = {
          physicalRequestId,
          ...(workflowRunId ? { workflowRunId } : {}),
          requestedModel: "deepseek-chat",
          endpoint: "https://api.deepseek.com/chat/completions",
          createdAt: "2026-11-28T08:00:00.000Z",
          status: "started" as const,
          outputTokenEstimate: 0,
        };
        billing.startPhysical(userId, {
          connectionId: "website-platform",
          connectionVersion: 1,
          providerId: "deepseek",
          authorizationChannel: "api_key",
          fundingSource: "platform",
          price: frozen,
        }, record, money(0.01));
        const usage = { inputTokens: 100, inputCacheHitTokens: 0, outputTokens: 20 };
        const amount = priceUsage(usage, frozen.prices)!;
        billing.updatePhysical({ ...record, completedAt: "2026-11-28T08:00:01.000Z", status: "completed", usageFinal: true, usage }, amount, amount);
      };

      recordCall("alice", "req-by-task", "task-alice-1");
      recordCall("alice", "req-null-task", undefined);
      recordCall("alice", "req-unrelated", "task-alice-other");
      recordCall("bob", "req-bob", "task-alice-1");

      assert.equal((db.prepare("SELECT COUNT(*) AS n FROM website_usage_outbox").get() as { n: number }).n, 0, "flushAudit deletes collected outbox rows");

      const hits = billing.requestsByRefs("alice", {
        workflowRunIds: ["task-alice-1"],
        physicalRequestIds: ["req-null-task", "req-bob"],
      }) as Array<{ physicalRequestId: string }>;
      assert.deepEqual(new Set(hits.map((h) => h.physicalRequestId)), new Set(["req-by-task", "req-null-task"]));

      // Also verify fallback path without audit DB and index creation in UsageAudit.
      const auditDb = new DatabaseSync(auditPath, { readOnly: true });
      const auditIndexes = (auditDb.prepare("PRAGMA index_list(usage_requests)").all() as Array<{ name: string }>).map((row) => row.name);
      assert.ok(auditIndexes.includes("usage_user_task"));
      auditDb.close();

      const fallbackBilling = new WebsiteBilling(db, accounts);
      const fallbackHits = fallbackBilling.requestsByRefs("alice", {
        workflowRunIds: ["task-alice-1"],
        physicalRequestIds: ["req-null-task", "req-bob"],
      }) as Array<{ physicalRequestId: string }>;
      assert.deepEqual(new Set(fallbackHits.map((h) => h.physicalRequestId)), new Set(["req-by-task", "req-null-task"]));

      // Verify v7 is_estimated isolation: estimated settlement debits user wallet without consuming global totalBudgetCny.
      const beforeGlobalAvail = billing.globalAvailable();
      const beforeAliceAvail = billing.view("alice").availableCny;
      const estRecord = {
        physicalRequestId: "req-est-1",
        requestedModel: "deepseek-chat",
        endpoint: "https://api.deepseek.com/chat/completions",
        createdAt: "2026-11-28T09:00:00.000Z",
        status: "started" as const,
        outputTokenEstimate: 0,
      };
      billing.startPhysical("alice", {
        connectionId: "website-platform",
        connectionVersion: 1,
        providerId: "deepseek",
        authorizationChannel: "api_key",
        fundingSource: "platform",
        price: frozen,
      }, estRecord, money(0.5));
      billing.updatePhysical({ ...estRecord, completedAt: "2026-11-28T09:00:02.000Z", status: "aborted_estimated", reasonCode: "user_cancelled_mid_stream" }, undefined, undefined, money(0.6));
      assert.equal(billing.view("alice").availableCny, Number((beforeAliceAvail - 0.6).toFixed(6)));
      assert.equal(billing.view("alice").reservedCny, 0);
      assert.equal(billing.globalAvailable(), beforeGlobalAvail, "estimated abort must not inflate globalSpentMicroCny");
      assert.equal(billing.overview().estimatedSettledCny, 0.6);

      // Verify v7 -> v8 upgrade adds has_personal_provider + indexed physical request columns and backfills historical rows.
      db.exec(`
        DROP INDEX IF EXISTS website_calls_user_created;
        DROP INDEX IF EXISTS website_physical_requests_created_idx;
        DROP INDEX IF EXISTS website_physical_requests_user_idx;
        DROP INDEX IF EXISTS website_physical_requests_task_idx;
        DROP INDEX IF EXISTS website_physical_requests_cost_idx;
        DROP INDEX IF EXISTS website_physical_requests_status_idx;
        DELETE FROM website_migrations WHERE version >= 8;
        UPDATE website_physical_requests SET created_at = NULL, status = NULL, user_id = NULL WHERE id = 'req-by-task';
      `);
      migrateWebsite(db);
      assert.equal((db.prepare("SELECT MAX(version) AS version FROM website_migrations").get() as { version: number }).version, 12);
      const accountCols = (db.prepare("PRAGMA table_info(website_accounts)").all() as Array<{ name: string }>).map((c) => c.name);
      assert.ok(accountCols.includes("has_personal_provider"));
      const replayedBilling = new WebsiteBilling(db, accounts);
      try {
        const backfilled = db.prepare(
          "SELECT user_id, task_id, status, purpose, input_tokens FROM website_physical_requests WHERE id = 'req-by-task'",
        ).get() as { user_id: string; task_id: string; status: string; input_tokens: number };
        assert.equal(backfilled.user_id, "alice");
        assert.equal(backfilled.task_id, "task-alice-1");
        assert.equal(backfilled.status, "completed");
        assert.equal(backfilled.input_tokens, 100);
      } finally {
        replayedBilling.close();
      }

      // Verify v8 -> v9 migration replay and ensureWallet() never lazy-grants trialCny.
      db.exec(`
        DROP TABLE IF EXISTS website_trial_grants;
        DROP TABLE IF EXISTS website_trial_challenges;
        DELETE FROM website_migrations WHERE version >= 9;
      `);
      migrateWebsite(db);
      migrateWebsite(db);
      assert.equal((db.prepare("SELECT MAX(version) AS version FROM website_migrations").get() as { version: number }).version, 12);
      const v9Tables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map((r) => r.name));
      assert.ok(v9Tables.has("website_trial_grants"));
      assert.ok(v9Tables.has("website_trial_challenges"));

      // Verify v9 -> v10 -> v11 migration replay creates wallet adjustment, email-bonus tables,
      // deduplicates any pre-existing duplicate user_id bonus claims, and adds v11 indexes.
      db.exec(`
        DROP TABLE IF EXISTS website_wallet_adjustments;
        DROP TABLE IF EXISTS website_email_bonus_claims;
        DELETE FROM website_migrations WHERE version >= 10;
      `);
      migrateWebsite(db);
      migrateWebsite(db);
      assert.equal((db.prepare("SELECT MAX(version) AS version FROM website_migrations").get() as { version: number }).version, 12);
      const v10Tables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map((r) => r.name));
      assert.ok(v10Tables.has("website_wallet_adjustments"));
      assert.ok(v10Tables.has("website_email_bonus_claims"));

      // Simulate v10 -> v11 upgrade with duplicate user_id rows in website_email_bonus_claims.
      db.exec(`
        DROP INDEX IF EXISTS website_trial_challenges_ip_pending_idx;
        DROP INDEX IF EXISTS website_email_bonus_claims_user_uidx;
        DELETE FROM website_migrations WHERE version >= 11;
      `);
      db.prepare("INSERT INTO website_email_bonus_claims VALUES ('hmac-1', 'alice', 1000000, '2026-12-01T00:00:00.000Z')").run();
      db.prepare("INSERT INTO website_email_bonus_claims VALUES ('hmac-2', 'alice', 1000000, '2026-12-02T00:00:00.000Z')").run();
      migrateWebsite(db);
      migrateWebsite(db);
      assert.equal((db.prepare("SELECT MAX(version) AS version FROM website_migrations").get() as { version: number }).version, 12);
      assert.equal(
        (db.prepare("SELECT COUNT(*) AS n FROM website_email_bonus_claims WHERE user_id = 'alice'").get() as { n: number }).n,
        1,
        "v11 migration must deduplicate pre-existing duplicate user_id claims before creating unique index",
      );
      const v11ChallengeIdx = (db.prepare("PRAGMA index_list(website_trial_challenges)").all() as Array<{ name: string }>).map(r => r.name);
      assert.ok(v11ChallengeIdx.includes("website_trial_challenges_ip_pending_idx"));
      const v12Tables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map((r) => r.name));
      assert.ok(v12Tables.has("website_invites"));
      assert.ok(v12Tables.has("website_invite_claims"));

      db.prepare('INSERT INTO "user" VALUES (?,?)').run("lazy-check", "lazy@example.com");
      accounts.ensure({ id: "lazy-check", email: "lazy@example.com", emailVerified: true });
      billing.ensureWallet("lazy-check");
      assert.equal(billing.view("lazy-check").grantedCny, 0, "ensureWallet must only ensure an empty (0, 0) wallet row");
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM website_claims WHERE subject_id='lazy-check'").get()?.n, 0);
    } finally {
      billing.close();
    }
  } finally {
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("billing hardening: legacy config compatibility, cross-field PoW validation, quota charged lower bound, deleted account guard, and user-level email bonus dedup", () => {
  const { db, accounts, billing } = fixture();
  try {
    // 1) Legacy website_settings('billing') JSON with retired rate-guard fields and legacy 24-bit PoW loads safely.
    db.prepare("INSERT INTO website_settings VALUES ('billing', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(
      JSON.stringify({
        trialCny: 2,
        totalBudgetCny: 20,
        enabled: true,
        emailBindBonusCny: 1.5,
        maxConcurrentCallsPerUser: 3,
        maxHourlySpendCnyPerUser: 5,
        antiAbuse: {
          enabled: true,
          requirePow: true,
          powBaseDifficulty: 12,
          powMaxDifficulty: 24,
          dedupeDeviceNonce: true,
          dedupeFingerprint: true,
          maxGrantsPerIp: 3,
          maxGrantsPerSubnet: 12,
          windowHours: 24,
        },
      }),
    );
    const loaded = billing.config();
    assert.equal(loaded.trialCny, 2);
    assert.equal(loaded.emailBindBonusCny, 1.5);
    assert.equal(loaded.antiAbuse.powMaxDifficulty, 20, "legacy 24-bit PoW difficulty clamps cleanly to MAX_POW_DIFFICULTY (20)");
    assert.equal("maxConcurrentCallsPerUser" in loaded, false);
    assert.equal("maxHourlySpendCnyPerUser" in loaded, false);

    // 2) Partial antiAbuse update must reject merged powMaxDifficulty < powBaseDifficulty instead of silently raising max.
    billing.configure({
      enabled: true,
      trialCny: 2,
      totalBudgetCny: 20,
      emailBindBonusCny: 1.5,
      antiAbuse: { powBaseDifficulty: 12, powMaxDifficulty: 16 },
    });
    assert.throws(
      () => billing.configure({
        enabled: true,
        trialCny: 2,
        totalBudgetCny: 20,
        antiAbuse: { powBaseDifficulty: 18 },
      }),
      /最高 PoW 难度不能低于基础难度/,
    );
    assert.throws(
      () => billing.configure({
        enabled: true,
        trialCny: 2,
        totalBudgetCny: 20,
        antiAbuse: { powMaxDifficulty: 21 },
      }),
      /0 到 20/,
    );

    // 3) adjustWalletQuota enforces afterGranted >= charged and rejects deleted/deleting accounts.
    billing.adjustWalletQuota({
      userId: "alice",
      adminUserId: "admin",
      deltaCny: 4,
      reason: "topup-before-spend",
      eventId: "hardening-topup-1",
    });
    const callId = billing.admit("alice", "platform", "deepseek-flash", money(2));
    billing.settle(callId, money(2)); // alice now has granted=5, charged=2
    assert.throws(
      () => billing.adjustWalletQuota({
        userId: "alice",
        adminUserId: "admin",
        deltaCny: -3.5, // would make granted=1.5 < charged=2
        reason: "below-charged",
        eventId: "hardening-below-charged-1",
      }),
      /不能低于该账号已消费金额/,
    );
    // Deducting right down to charged (granted = 2, available = 0) is allowed.
    const exactFloor = billing.adjustWalletQuota({
      userId: "alice",
      adminUserId: "admin",
      deltaCny: -3,
      reason: "exact-charged-floor",
      eventId: "hardening-exact-floor-1",
    });
    assert.equal(exactFloor.wallet.grantedCny, 2);
    assert.equal(exactFloor.wallet.availableCny, 0);

    // Deleting/deleted account cannot be adjusted.
    db.exec('CREATE TABLE IF NOT EXISTS "session"("userId" TEXT);');
    accounts.beginDeletion("bob");
    assert.throws(
      () => billing.adjustWalletQuota({
        userId: "bob",
        adminUserId: "admin",
        deltaCny: 1,
        reason: "deleting-account",
        eventId: "hardening-deleting-1",
      }),
      /已注销或正在注销/,
    );

    // 4) grantEmailBindBonus enforces BOTH email_hmac and user_id lifetime uniqueness.
    const firstBonus = billing.grantEmailBindBonus({ userId: "alice", emailHmac: "email-hmac-A" });
    assert.equal(firstBonus.grantedCny, 1.5);
    assert.equal(firstBonus.alreadyClaimed, false);
    const secondDifferentEmailSameUser = billing.grantEmailBindBonus({ userId: "alice", emailHmac: "email-hmac-B" });
    assert.equal(secondDifferentEmailSameUser.grantedCny, 0);
    assert.equal(secondDifferentEmailSameUser.alreadyClaimed, true);
    assert.equal(billing.view("alice").grantedCny, 3.5);
  } finally {
    db.close();
  }
});
