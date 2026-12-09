import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AddressInfo } from "node:net";
import { createWebsiteServer } from "../apps/api/dist/website/server.js";
import { WebsiteDeletions } from "../apps/api/dist/website/deletions.js";
import {
  PROMPT_MAX_BYTES,
  RESPONSE_MAX_BYTES,
  WebsiteTelemetry,
  maskEmailForAdmin,
  sanitizeAuditMultilineText,
  sanitizeAuditText,
  truncateUtf8,
} from "../apps/api/dist/website/telemetry.js";
import { migrateWebsite } from "../apps/api/dist/website/schema.js";
import { hmacDeviceNonce, hmacFingerprint } from "../apps/api/dist/website/anti-abuse.js";
import { WebsiteSecrets } from "../apps/api/dist/website/crypto.js";

const fakeKey = (suffix: string) => ["sk", suffix].join("-");

function cookieHeader(response: Response): string {
  return response.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
}

async function createHttpServer(dataRoot: string, options: {
  adminEmails?: string[];
  sendOtp?: (email: string, otp: string) => Promise<void>;
  researchProvider?: any;
  telemetryOptions?: any;
} = {}) {
  const secret = "synthetic-telemetry-secret-key-".repeat(2);
  let origin = "http://127.0.0.1:0";
  const fakeMockLeak = fakeKey("mock-leak-999999999");
  const fakePersonal = fakeKey("user-personal-key-987654321");
  const fakePasted = fakeKey("user-pasted-key-123456");

  const app = await createWebsiteServer(
    {
      origin: "http://127.0.0.1:43199",
      dataRoot,
      secret,
      production: false,
      adminEmails: options.adminEmails ?? ["admin@example.com"],
      host: "127.0.0.1",
      port: 0,
    },
    {
      autoRunTasks: true,
      sendOtp: options.sendOtp,
      researchProvider: options.researchProvider,
      antiAbuseDefaults: { enabled: false },
      telemetryOptions: options.telemetryOptions,
    },
  );
  await new Promise<void>((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  const port = (app.server.address() as AddressInfo).port;
  origin = `http://127.0.0.1:${port}`;
  // Re-bind host check to actual ephemeral port by rebuilding? Wait: server validates against config.origin.
  // So we can pass Host: 127.0.0.1:43199 and Origin: http://127.0.0.1:43199 directly via http.request or create server on reserved port!
  return { app, port, origin };
}

async function reservePort(): Promise<number> {
  const { createServer } = await import("node:http");
  const srv = createServer();
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const port = (srv.address() as AddressInfo).port;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

test("WebsiteTelemetry: PRAGMA auto_vacuum=INCREMENTAL, micro-batch flush, graceful close flush, truncation & sanitization, retention prune, and EXPLAIN QUERY PLAN", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "clew-telemetry-unit-"));
  const dbPath = join(root, "admin-telemetry.sqlite");
  let reopened: WebsiteTelemetry | undefined;
  const telemetry = new WebsiteTelemetry(dbPath, {
    retentionDays: 90,
    flushIntervalMs: 60_000,
    flushBatchSize: 50,
    maxTurnQueue: 20,
    slowLatencyMs: 5_000,
  });
  t.after(async () => {
    telemetry.close();
    reopened?.close();
    await rm(root, { recursive: true, force: true });
  });

  // 1. Verify SQLite PRAGMAs
  const autoVacuum = (telemetry.db.prepare("PRAGMA auto_vacuum").get() as { auto_vacuum: number }).auto_vacuum;
  assert.equal(autoVacuum, 2, "auto_vacuum must be INCREMENTAL (2)");
  const journalMode = (telemetry.db.prepare("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode;
  assert.equal(journalMode.toLowerCase(), "wal");
  const cacheSize = (telemetry.db.prepare("PRAGMA cache_size").get() as { cache_size: number }).cache_size;
  assert.equal(cacheSize, -2000);

  // 2. Micro-batch buffering + sanitization + UTF-8 safe truncation
  const fakeLive = fakeKey("live-secret1234567890");
  const fakeProj = fakeKey("proj-abc123456789");
  const fakeMulti = fakeKey("secret1234567890");
  const hugePrompt = "中".repeat(7000) + ` ${fakeLive} Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature12345`;
  const hugeResponse = "答".repeat(13000) + "\nCLEW_WEBSITE_SECRET=super-secret-value\ncookie: clew-abc.session_token=tok12345";
  const nowIso = "2026-12-04T10:00:00.000Z";
  telemetry.recordTurn({
    userId: "u-1",
    sessionId: "s-1",
    nodeId: "n-1",
    taskId: "t-1",
    generationAttempt: 1,
    purpose: "direct_chat",
    fundingSource: "platform",
    model: "deepseek-chat",
    submittedAt: nowIso,
    firstByteAt: "2026-12-04T10:00:01.000Z",
    completedAt: "2026-12-04T10:00:08.000Z",
    status: "completed",
    promptText: hugePrompt,
    responseText: hugeResponse,
    isToolsDegraded: true,
  });
  // Still buffered before flush
  assert.equal(telemetry.pendingCount().turns, 1);

  // Also test sanitization on shorter prompt/response directly (including P0-2 underscore-prefixed env vars & emails)
  telemetry.recordTurn({
    userId: "u-2",
    sessionId: "s-2",
    nodeId: "n-2",
    taskId: "t-secret",
    generationAttempt: 2,
    purpose: "direct_chat",
    fundingSource: "personal",
    model: "gpt-4.1-mini",
    submittedAt: "2026-12-04T11:00:00.000Z",
    completedAt: "2026-12-04T11:00:02.000Z",
    status: "stopped",
    promptText: `Here is my key ${fakeProj}, CLEW_WEBSITE_SECRET=topsecret999, CLEW_SMTP_PASSWORD=realSmtpPwd42, CLEW_PLATFORM_API_KEY=pk_live_1234567890abcd, CUSTOM_DB_PASSWORD=dbPass777, contact bob@corp.cn and authorization: Bearer secretTok123`,
    responseText: "Cookie: clew-xyz.session_token=mySessionSecret and eyJhbGciOiJIUzI1NiJ9.eyJ1c2VyIjoiYSJ9.sigValue12345 reply to carol@corp.cn",
    isStopped: true,
  });

  // Record an expired turn (> 90 days old) and expired event
  telemetry.recordTurn({
    userId: "u-old",
    sessionId: "s-old",
    nodeId: "n-old",
    taskId: "t-old",
    purpose: "direct_chat",
    fundingSource: "platform",
    model: "deepseek-chat",
    submittedAt: "2026-08-01T00:00:00.000Z",
    completedAt: "2026-08-01T00:00:02.000Z",
    status: "completed",
    promptText: "old question",
    responseText: "old answer",
  });
  telemetry.recordEvent({ userId: "u-old", eventType: "research_map", occurredAt: "2026-08-01T00:00:00.000Z" });
  telemetry.recordDailyActive("u-1", nowIso);
  telemetry.recordDailyActive("u-1", nowIso); // deduplicated in memory

  // 3. Graceful close() must flush all queued items before closing DB!
  telemetry.close();

  // Re-open to inspect persisted records
  reopened = new WebsiteTelemetry(dbPath, { retentionDays: 90, flushIntervalMs: 60_000 });

  const t1 = reopened.getTurnByTask("u-1", "t-1");
  assert.ok(t1, "t-1 must be flushed on close()");
  assert.equal(t1.promptTruncated, true);
  assert.equal(t1.responseTruncated, true);
  assert.ok(Buffer.byteLength(t1.promptText, "utf8") <= PROMPT_MAX_BYTES);
  assert.ok(Buffer.byteLength(t1.responseText, "utf8") <= RESPONSE_MAX_BYTES);
  assert.ok(t1.anomalies.includes("tools_degraded"));
  assert.ok(t1.anomalies.includes("slow"));

  const tSecret = reopened.getTurnByTask("u-2", "t-secret");
  assert.ok(tSecret);
  assert.ok(!tSecret.promptText.includes(fakeProj), "API key must be redacted");
  assert.ok(!tSecret.promptText.includes("topsecret999"), "env secret must be redacted");
  assert.ok(!tSecret.promptText.includes("realSmtpPwd42"), "CLEW_SMTP_PASSWORD must be redacted");
  assert.ok(!tSecret.promptText.includes("pk_live_1234567890abcd"), "CLEW_PLATFORM_API_KEY must be redacted");
  assert.ok(!tSecret.promptText.includes("dbPass777"), "CUSTOM_DB_PASSWORD must be redacted");
  assert.ok(!tSecret.promptText.includes("bob@corp.cn"), "Inline email in prompt must be masked");
  assert.ok(!tSecret.promptText.includes("secretTok123"), "Bearer token must be redacted");
  assert.ok(!tSecret.responseText.includes("mySessionSecret"), "session cookie must be redacted");
  assert.ok(!tSecret.responseText.includes("eyJhbGciOiJIUzI1NiJ9"), "JWT must be redacted");
  assert.ok(!tSecret.responseText.includes("carol@corp.cn"), "Inline email in response must be masked");
  assert.ok(tSecret.anomalies.includes("stopped"));
  assert.ok(tSecret.anomalies.includes("regenerated"));

  // 4. Verify 90-day hot-body pruning (retains metadata rows & events forever, prunes >90d bodies in bounded batches)
  const pruned = reopened.pruneExpired(new Date("2026-12-04T12:00:00.000Z"));
  assert.equal(pruned.deletedTurns, 0, "Metadata rows must NEVER be auto-deleted by age");
  assert.equal(pruned.deletedEvents, 0, "Events must NEVER be auto-deleted by age");
  assert.equal(pruned.prunedBodies, 1, "Expired (>90d) turn body must be pruned");
  const prunedOldTurn = reopened.getTurnByTask("u-old", "t-old");
  assert.ok(prunedOldTurn, "Historical turn (>90d) metadata row must remain until account deletion");
  assert.equal(prunedOldTurn.bodyPruned, true, "Pruned turn must set bodyPruned=true");
  assert.equal(prunedOldTurn.responseText, "", "Pruned turn responseText must be cleared");
  assert.equal(prunedOldTurn.responseTruncated, true);
  assert.ok(prunedOldTurn.promptText.length <= 121, "Pruned turn promptText must be summarized");
  const recentTurn = reopened.getTurnByTask("u-1", "t-1");
  assert.ok(recentTurn, "recent turn must remain");
  assert.equal(recentTurn.bodyPruned, false, "recent turn body must NOT be pruned");
  assert.ok(recentTurn.responseText.length > 0, "recent turn responseText must stay intact");

  // Re-running pruneExpired must be idempotent (0 newly pruned bodies)
  const prunedAgain = reopened.pruneExpired(new Date("2026-12-04T12:00:00.000Z"));
  assert.equal(prunedAgain.prunedBodies, 0);

  // Explicit retentionDays: 0 disables automatic body pruning
  const optOutDbPath = join(root, "opt-out-telemetry.sqlite");
  const optOut = new WebsiteTelemetry(optOutDbPath, { retentionDays: 0, flushIntervalMs: 60_000 });
  try {
    assert.equal(optOut.retentionDays, 0);
    optOut.recordTurn({
      userId: "u-keep",
      sessionId: "s-keep",
      nodeId: "n-keep",
      taskId: "t-keep",
      purpose: "direct_chat",
      fundingSource: "platform",
      model: "deepseek-chat",
      submittedAt: "2025-01-01T00:00:00.000Z",
      status: "completed",
      promptText: "very old prompt",
      responseText: "very old response body kept intact",
    });
    optOut.flush({ force: true });
    const optOutPruned = optOut.pruneExpired(new Date("2026-12-04T12:00:00.000Z"));
    assert.equal(optOutPruned.prunedBodies, 0);
    assert.equal(optOut.getTurnByTask("u-keep", "t-keep")?.responseText, "very old response body kept intact");
  } finally {
    optOut.close();
  }

  reopened.deleteUserTurns("u-old");
  assert.equal(reopened.getTurnByTask("u-old", "t-old"), null, "Account deletion must immediately erase user turns");
  assert.ok(reopened.getTurnByTask("u-1", "t-1"), "Other users' turns must remain after account deletion");
  reopened.pruneExpired(new Date("2026-12-04T12:00:00.000Z"));

  // 5. Verify EXPLAIN QUERY PLAN for hot queries on telemetry_turns & telemetry_events
  const explain = (sql: string, ...params: Array<string | number>): string =>
    (reopened.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>)
      .map((r) => r.detail)
      .join(" | ");
  const queries: Array<[string, string, string, Array<string | number>]> = [
    ["turns by submitted_at range", "telemetry_turns", "SELECT id FROM telemetry_turns WHERE submitted_at >= ? AND submitted_at <= ?", ["2026-12-01T00:00:00.000Z", "2026-12-05T00:00:00.000Z"]],
    ["turns by user_id", "telemetry_turns", "SELECT id FROM telemetry_turns WHERE user_id = ? ORDER BY submitted_at DESC", ["u-1"]],
    ["turns by user_id + task_id", "telemetry_turns", "SELECT id FROM telemetry_turns WHERE user_id = ? AND task_id = ?", ["u-1", "t-1"]],
    ["turns by funding_source", "telemetry_turns", "SELECT id FROM telemetry_turns WHERE funding_source = ? ORDER BY submitted_at DESC", ["platform"]],
    ["turns by is_failed anomaly", "telemetry_turns", "SELECT id FROM telemetry_turns WHERE is_failed = 1 ORDER BY submitted_at DESC", []],
    ["turns body prune batch", "telemetry_turns", "SELECT id, prompt_text FROM telemetry_turns WHERE body_pruned = 0 AND submitted_at < ? ORDER BY submitted_at ASC LIMIT 200", ["2026-09-05T00:00:00.000Z"]],
    ["events by occurred_at range", "telemetry_events", "SELECT event_type FROM telemetry_events WHERE occurred_at >= ? AND occurred_at <= ?", ["2026-12-01T00:00:00.000Z", "2026-12-05T00:00:00.000Z"]],
    ["events by day_utc range", "telemetry_events", "SELECT DISTINCT user_id, day_utc FROM telemetry_events WHERE day_utc >= ? AND day_utc <= ?", ["2026-12-01", "2026-12-04"]],
  ];
  for (const [name, table, sql, params] of queries) {
    const plan = explain(sql, ...params);
    assert.equal(new RegExp(`\\bSCAN\\s+${table}\\b`, "i").test(plan), false, `Query "${name}" must not full-table SCAN ${table}: ${plan}`);
    assert.match(plan, /\bSEARCH\b/i, `Query "${name}" must use index SEARCH: ${plan}`);
  }

  // 6. Verify surrogate-pair safe UTF-8 truncation, redact-before-truncate, code indentation preservation, and email masking
  const emojis = "😀".repeat(10); // 40 UTF-8 bytes
  const truncatedEmoji = truncateUtf8(emojis, 10);
  assert.equal(truncatedEmoji.truncated, true);
  assert.equal(truncatedEmoji.text, "😀😀"); // 8 bytes, no broken surrogate!
  assert.equal(maskEmailForAdmin("alice@example.com"), "al***@example.com");
  assert.equal(maskEmailForAdmin("a@b.cn"), "a***@b.cn");
  const codeBlock = `\`\`\`python\ndef greet():\n    if True:\n        return "${fakeMulti}"\n\`\`\`\n  - nested item for alice@corp.cn`;
  const multi = sanitizeAuditMultilineText(codeBlock, 400, { maskEmails: true });
  assert.ok(!multi.text.includes(fakeMulti), "Secret inside code block must be redacted");
  assert.ok(!multi.text.includes("alice@corp.cn"), "Email in multiline text must be masked");
  assert.ok(multi.text.includes("    if True:\n        return "), "Python 4-space/8-space indentation must be preserved");
  assert.ok(multi.text.includes("  - nested item"), "Markdown nested list indentation must be preserved");
  const boundaryJwt = "prefix-text-here eyJhbGciOiJIUzI1NiJ9.eyJ1c2VyIjoiYSJ9.sigValue1234567890";
  const safeShort = sanitizeAuditText(boundaryJwt, 32, { maskEmails: true });
  assert.ok(!safeShort.includes("eyJhbGci"), "JWT crossing maxLength boundary must be redacted BEFORE truncation");
});

test("WebsiteTelemetry: 5-layer denoised funnel, retention, exhausted->personal conversion, and empty DB zero-division safety", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "clew-telemetry-analytics-"));

  const accountsDb = new DatabaseSync(":memory:");
  accountsDb.exec('CREATE TABLE "user"(id TEXT PRIMARY KEY, email TEXT, emailVerified INTEGER DEFAULT 0, isAnonymous INTEGER DEFAULT 1);');
  migrateWebsite(accountsDb);
  const telemetry = new WebsiteTelemetry(join(root, "admin-telemetry.sqlite"), { flushIntervalMs: 60_000 });
  t.after(async () => {
    telemetry.close();
    accountsDb.close();
    await rm(root, { recursive: true, force: true });
  });

  const now = new Date("2026-12-04T15:00:00.000Z");

  // 1. Empty DB must never divide by zero or return NaN
  const emptyReport = telemetry.analytics(accountsDb, { days: 7, now });
  assert.equal(emptyReport.funnel.totalAccounts, 0);
  assert.equal(emptyReport.funnel.estimatedUniqueDevices, 0);
  assert.equal(emptyReport.engagement.singleTurnBounceRate, null);
  assert.equal(emptyReport.engagement.nextDayRetention.rate, null);
  assert.equal(emptyReport.engagement.day7Retention.rate, null);
  assert.equal(emptyReport.engagement.exhaustedToPersonalKey.rate, null);
  for (const feat of emptyReport.featureAdoption) {
    assert.equal(feat.adoptionRate, 0);
  }

  // 2. Seed realistic 5-layer funnel + retention data
  const secrets = new WebsiteSecrets("synthetic-analytics-secret-".repeat(2));
  const insertAcc = (
    userId: string,
    createdAt: string,
    opts: { email?: string; hasPersonal?: boolean; device?: string; fp?: string; granted?: number; charged?: number } = {},
  ) => {
    accountsDb.prepare('INSERT INTO "user"(id, email, emailVerified, isAnonymous) VALUES (?,?,?,?)')
      .run(userId, opts.email ?? `${userId}@guest.local`, opts.email ? 1 : 0, opts.email ? 0 : 1);
    accountsDb.prepare("INSERT INTO website_accounts(user_id, data_key, role, status, created_at, has_personal_provider) VALUES (?,?,?,?,?,?)")
      .run(userId, `00000000-0000-4000-8000-${userId.padEnd(12, "0").slice(0, 12)}`, "user", "active", createdAt, opts.hasPersonal ? 1 : 0);
    if (opts.device || opts.fp) {
      accountsDb.prepare("INSERT INTO website_trial_grants(user_id, device_nonce_hmac, fingerprint_hmac, granted_micro_cny, decision, pow_difficulty, created_at) VALUES (?,?,?,?,?,?,?)")
        .run(userId, opts.device ? hmacDeviceNonce(secrets, opts.device) : null, opts.fp ? hmacFingerprint(secrets, opts.fp) : null, opts.granted ?? 0, "granted", 0, createdAt);
    }
    if (opts.granted !== undefined) {
      accountsDb.prepare("INSERT INTO website_wallets(user_id, granted, charged) VALUES (?,?,?)")
        .run(userId, opts.granted, opts.charged ?? 0);
    }
  };

  // Device A creates 2 guest accounts (same fingerprint) -> counts as 1 unique device
  insertAcc("u1", "2026-12-02T08:00:00.000Z", { device: "dev-token-001", fp: "fp-browser-A", granted: 1_000_000, charged: 1_000_000, hasPersonal: true });
  insertAcc("u2", "2026-12-02T09:00:00.000Z", { device: "dev-token-002", fp: "fp-browser-A", granted: 0, charged: 0 });
  // Device B creates 1 email user (exhausted free quota, not converted)
  insertAcc("u3", "2026-12-03T08:00:00.000Z", { email: "bob@example.com", device: "dev-token-003", fp: "fp-browser-B", granted: 1_000_000, charged: 1_000_000, hasPersonal: false });
  // User from 8 days ago for D7 retention check
  insertAcc("u4", "2026-11-26T08:00:00.000Z", { device: "dev-token-004", fp: "fp-browser-C" });

  // u1 asks 2 questions across 2 consecutive days (D1 retained + multi-turn)
  telemetry.recordTurn({ userId: "u1", sessionId: "s1", nodeId: "n1", taskId: "t1", purpose: "direct_chat", fundingSource: "platform", model: "deepseek-chat", submittedAt: "2026-12-02T10:00:00.000Z", status: "completed", promptText: "q1", responseText: "a1" });
  telemetry.recordTurn({ userId: "u1", sessionId: "s1", nodeId: "n1", taskId: "t2", purpose: "direct_chat", fundingSource: "personal", model: "deepseek-chat", submittedAt: "2026-12-03T10:00:00.000Z", status: "completed", promptText: "q2", responseText: "a2" });
  telemetry.recordEvent({ userId: "u1", eventType: "visualization", occurredAt: "2026-12-03T10:00:00.000Z" });
  // u3 asks 1 question on Dec 3 (single-turn bounce, NOT D1 retained on Dec 4)
  telemetry.recordTurn({ userId: "u3", sessionId: "s3", nodeId: "n3", taskId: "t3", purpose: "direct_chat", fundingSource: "platform", model: "deepseek-chat", submittedAt: "2026-12-03T12:00:00.000Z", status: "completed", promptText: "q3", responseText: "a3" });
  // u4 active on Nov 26 AND Dec 3 (exact D7 retained!) and active today Dec 4 (DAU = 1)
  telemetry.recordDailyActive("u4", "2026-11-26T09:00:00.000Z");
  telemetry.recordDailyActive("u4", "2026-12-03T09:00:00.000Z");
  telemetry.recordDailyActive("u4", "2026-12-04T09:00:00.000Z");
  // u5 is an old returning user first active 40 days ago who returns on Dec 3 -> must NOT pollute recent D1 cohort!
  telemetry.recordDailyActive("u5", "2026-10-20T09:00:00.000Z");
  telemetry.recordDailyActive("u5", "2026-12-03T09:00:00.000Z");

  const report = telemetry.analytics(accountsDb, { days: 7, now });
  assert.equal(report.funnel.totalAccounts, 3, "3 accounts created in last 7 days (u1, u2, u3)");
  assert.equal(report.funnel.estimatedUniqueDevices, 2, "u1 & u2 share fp-browser-A -> 2 unique devices");
  assert.equal(report.funnel.activeQuestionUsers, 2, "u1 and u3 asked questions");
  assert.equal(report.funnel.multiTurnUsers, 1, "only u1 asked >= 2 questions");
  assert.equal(report.funnel.emailOrPersonalKeyUsers, 2, "u1 has personal key, u3 has email");
  assert.equal(report.funnel.emailUsers, 1);
  assert.equal(report.funnel.personalKeyUsers, 1);

  assert.equal(report.engagement.dau, 1, "u4 active on 2026-12-04");
  assert.equal(report.engagement.wau, 4, "u1, u3, u4, u5 active in last 7 days");
  assert.equal(report.engagement.singleTurnBounceRate, 0.5, "1 single-turn (u3) / 2 question users (u1, u3)");
  assert.equal(report.engagement.nextDayRetention.cohortUsers, 2, "u1 (Dec 2) and u3 (Dec 3) in D1 cohort; returning u5 excluded");
  assert.equal(report.engagement.nextDayRetention.retainedUsers, 1, "u1 retained on Dec 3");
  assert.equal(report.engagement.nextDayRetention.rate, 0.5);
  assert.equal(report.engagement.day7Retention.cohortUsers, 1, "u4 first active Nov 26");
  assert.equal(report.engagement.day7Retention.retainedUsers, 1, "u4 active on Dec 3 (D7)");
  assert.equal(report.engagement.day7Retention.rate, 1);
  assert.equal(report.engagement.exhaustedToPersonalKey.exhaustedUsers, 2);
  assert.equal(report.engagement.exhaustedToPersonalKey.convertedUsers, 1);
  assert.equal(report.engagement.exhaustedToPersonalKey.rate, 0.5);

  const vizAdoption = report.featureAdoption.find((f) => f.eventType === "visualization");
  assert.ok(vizAdoption);
  assert.equal(vizAdoption.users, 1);
  assert.equal(vizAdoption.events, 1);
});

test("WebsiteTelemetry + HTTP + Short-lived Diagnostics + Deletion Replay Consistency", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "clew-telemetry-http-"));
  const port = await reservePort();
  const origin = `http://127.0.0.1:${port}`;
  let lastOtp = "";

  const fakeMockLeak = fakeKey("mock-leak-999999999");
  const fakePersonal = fakeKey("user-personal-key-987654321");
  const fakePasted = fakeKey("user-pasted-key-123456");

  const app = await createWebsiteServer(
    {
      origin,
      dataRoot: root,
      secret: "synthetic-http-telemetry-secret-".repeat(2),
      production: false,
      adminEmails: ["admin@example.com"],
      host: "127.0.0.1",
      port,
    },
    {
      autoRunTasks: true,
      sendOtp: async (_email, otp) => { lastOtp = otp; },
      antiAbuseDefaults: { enabled: false },
      physicalProvider: (profile: any) => ({
        name: "deepseek",
        defaultModel: profile.model,
        async complete(req: any) {
          return {
            text: "合成标题",
            model: req.model ?? profile.model,
            usage: { inputTokens: 20, outputTokens: 10 },
          };
        },
        async *completeStream(req: any) {
          yield {
            type: "delta",
            text: `已收到问题，附带可视化：\n\`\`\`mermaid\ngraph TD\n  A-->B\n\`\`\`\n请勿泄露 ${fakeMockLeak}`,
          };
          yield {
            type: "done",
            model: req.model ?? profile.model,
            usage: { inputTokens: 120, inputCacheHitTokens: 80, outputTokens: 40 },
          };
        },
      }) as any,
      telemetryOptions: { flushIntervalMs: 60_000 },
    },
  );
  await new Promise<void>((resolve) => app.server.listen(port, "127.0.0.1", resolve));
  t.after(async () => {
    await app.close();
    await rm(root, { recursive: true, force: true });
  });

  const post = (path: string, cookie: string, body: unknown, extraHeaders: Record<string, string> = {}) =>
    fetch(`${origin}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: origin,
        ...(cookie ? { Cookie: cookie } : {}),
        ...extraHeaders,
      },
      body: JSON.stringify(body),
    });
  const get = (path: string, cookie?: string) =>
    fetch(`${origin}${path}`, {
      headers: { ...(cookie ? { Cookie: cookie } : {}) },
    });

  // 1. Create admin account (bind admin@example.com)
  const adminSign = await post("/v1/auth/sign-in/anonymous", "", {});
  assert.equal(adminSign.status, 200);
  const adminCookie = cookieHeader(adminSign);
  assert.equal((await post("/v1/auth/email-otp/request-email-change", adminCookie, { newEmail: "admin@example.com" })).status, 200);
  assert.equal((await post("/v1/auth/email-otp/change-email", adminCookie, { newEmail: "admin@example.com", otp: lastOtp })).status, 200);

  // 2. Create normal user (bind alice@example.com)
  const userSign = await post("/v1/auth/sign-in/anonymous", "", {});
  assert.equal(userSign.status, 200);
  const userCookie = cookieHeader(userSign);
  assert.equal((await post("/v1/auth/email-otp/request-email-change", userCookie, { newEmail: "alice@example.com" })).status, 200);
  assert.equal((await post("/v1/auth/email-otp/change-email", userCookie, { newEmail: "alice@example.com", otp: lastOtp })).status, 200);
  const userMe = await (await get("/v1/me", userCookie)).json() as { id: string; email: string };
  assert.equal(userMe.email, "alice@example.com");

  // 3. Security guard: unauthenticated -> 401; non-admin -> 403 on all 3 new admin endpoints
  for (const path of [
    "/v1/admin/analytics?days=7",
    "/v1/admin/conversations",
    `/v1/admin/diagnostics/export?userId=${userMe.id}&taskId=fake`,
  ]) {
    assert.equal((await get(path)).status, 401, `Unauthenticated ${path} must be 401`);
    assert.equal((await get(path, userCookie)).status, 403, `Non-admin ${path} must be 403`);
  }

  // 4. Input validation: malicious/invalid params -> 400 / 404
  assert.equal((await get("/v1/admin/analytics?days=99", adminCookie)).status, 400);
  assert.equal((await get("/v1/admin/conversations?limit=500", adminCookie)).status, 400);
  assert.equal((await get("/v1/admin/conversations?cursor=not-valid-cursor", adminCookie)).status, 400);
  assert.equal((await get("/v1/admin/conversations?anomaly=bogus", adminCookie)).status, 400);
  assert.equal((await get("/v1/admin/diagnostics/export?userId=../etc/passwd&taskId=t1", adminCookie)).status, 400);
  assert.equal((await get("/v1/admin/diagnostics/export?userId=nonexistent-user&taskId=t1", adminCookie)).status, 404);

  // 5. User submits a real chat turn + visits research map & knowledge cloud
  await app.runtimes.setPersonalKey(userMe.id, fakePersonal);
  const turnResp = await post(
    "/v1/research-sessions/first-turn",
    userCookie,
    { content: `请帮我分析量子纠缠，联系我 alice@example.com，顺便测试 ${fakePasted}`, webSearchMode: "off" },
    { "Idempotency-Key": "telemetry-turn-1" },
  );
  assert.equal(turnResp.status, 201);
  const turnBody = await turnResp.json() as { session: { id: string }; task: { id: string } };

  // Wait for task completion
  for (let i = 0; i < 40; i += 1) {
    const taskRes = await (await get(`/v1/research-tasks/${turnBody.task.id}`, userCookie)).json() as { status: string };
    if (taskRes.status === "completed") break;
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.equal((await get("/v1/research-map", userCookie)).status, 200);
  assert.equal((await get("/v1/memory/cloud", userCookie)).status, 200);

  // 6. Admin queries /v1/admin/conversations -> sees turn, masked email (ZERO plaintext email), redacted secret
  const convRes = await get(`/v1/admin/conversations?userId=${encodeURIComponent(userMe.id)}&limit=10`, adminCookie);
  assert.equal(convRes.status, 200);
  const convJson = await convRes.json() as any;
  assert.equal(convJson.items.length, 1);
  const item = convJson.items[0];
  assert.equal(item.taskId, turnBody.task.id);
  assert.equal(item.fundingSource, "personal");
  assert.equal(item.accountLabel, "al***@example.com");
  assert.ok(!JSON.stringify(convJson).includes("alice@example.com"), "Conversations API must NEVER leak plaintext email anywhere in payload");
  assert.ok(!item.promptText.includes(fakePasted), "User pasted API key must be redacted");
  assert.ok(!item.responseText.includes(fakeMockLeak), "Response API key must be redacted");

  // Seed a physical request record linked to turnBody.task.id in usage-audit.sqlite (including a synthetic secret in reasonDetail to prove redaction).
  app.billing.recordServiceOperation({
    physicalRequestId: "phys-diag-1",
    workflowRunId: turnBody.task.id,
    userId: userMe.id,
    requestedModel: "deepseek-chat",
    resolvedModel: "deepseek-chat",
    purpose: "direct_chat",
    fundingSource: "personal",
    authorizationChannel: "api_key",
    providerId: "deepseek",
    createdAt: new Date(Date.now() - 2_000).toISOString(),
    firstByteAt: new Date(Date.now() - 1_500).toISOString(),
    completedAt: new Date().toISOString(),
    status: "completed",
    reasonDetail: "upstream note Bearer secret-bearer-xyz999 and alice@example.com",
    usage: { inputTokens: 120, inputCacheHitTokens: 80, outputTokens: 40 },
    userChargedCny: 0,
  });

  // 7. Evict user runtime completely so activeRuntimeCount === 0, then call /v1/admin/diagnostics/export
  //    Verify it bypasses WebsiteRuntimes LRU pool AND returns full sanitized execution snapshot!
  await app.runtimes.closeUser(userMe.id);
  assert.equal(app.runtimes.hasRuntime(userMe.id), false);
  const beforeActive = app.runtimes.activeRuntimeCount();

  const diagRes = await get(
    `/v1/admin/diagnostics/export?userId=${encodeURIComponent(userMe.id)}&taskId=${encodeURIComponent(turnBody.task.id)}`,
    adminCookie,
  );
  assert.equal(diagRes.status, 200);
  assert.equal(app.runtimes.hasRuntime(userMe.id), false, "diagnostics/export MUST bypass WebsiteRuntimes LRU pool");
  assert.equal(app.runtimes.activeRuntimeCount(), beforeActive, "diagnostics/export MUST NOT grow active runtimes");

  const diagJson = await diagRes.json() as any;
  const diagText = JSON.stringify(diagJson);
  assert.equal(diagJson.schemaVersion, 1);
  assert.equal(diagJson.userDatabaseAvailable, true);
  assert.equal(diagJson.account.accountLabel, "al***@example.com");
  assert.equal(diagJson.executionSnapshot?.taskId, turnBody.task.id);
  assert.equal(diagJson.executionSnapshot?.status, "completed");
  assert.ok(Array.isArray(diagJson.physicalRequests) && diagJson.physicalRequests.length >= 1, "Diagnostic bundle must include usage-audit physicalRequests");
  assert.equal(diagJson.physicalRequests[0].physicalRequestId, "phys-diag-1");
  assert.ok(!diagText.includes("secret-bearer-xyz999"), "Diagnostic bundle must redact Bearer token in physicalRequest reasonDetail");
  assert.ok(!diagText.includes("alice@example.com"), "Diagnostic bundle must never leak plaintext email");
  assert.ok(!diagText.includes(fakePersonal), "Diagnostic bundle must never leak personal API key");
  assert.ok(!diagText.includes(fakePasted), "Diagnostic bundle must never leak pasted API key");
  assert.ok(!diagText.includes(fakeMockLeak), "Diagnostic bundle must never leak response API key");

  // Also verify lookup by physicalRequestId resolves taskId and still bypasses LRU pool
  const diagByPhysRes = await get(
    `/v1/admin/diagnostics/export?userId=${encodeURIComponent(userMe.id)}&physicalRequestId=phys-diag-1`,
    adminCookie,
  );
  assert.equal(diagByPhysRes.status, 200);
  const diagByPhysJson = await diagByPhysRes.json() as any;
  assert.equal(diagByPhysJson.lookup.taskId, turnBody.task.id);
  assert.equal(diagByPhysJson.executionSnapshot?.taskId, turnBody.task.id);
  assert.equal(app.runtimes.hasRuntime(userMe.id), false);

  // 8. Admin queries /v1/admin/analytics -> sees visualization, research_map, knowledge_cloud, direct_chat adoption
  const analyticsRes = await get("/v1/admin/analytics?days=7", adminCookie);
  assert.equal(analyticsRes.status, 200);
  const analyticsJson = await analyticsRes.json() as any;
  assert.ok(analyticsJson.funnel.totalAccounts >= 2);
  assert.ok(analyticsJson.funnel.activeQuestionUsers >= 1);
  assert.ok(analyticsJson.featureAdoption.find((f: any) => f.eventType === "visualization").events >= 1);
  assert.ok(analyticsJson.featureAdoption.find((f: any) => f.eventType === "research_map").events >= 1);
  assert.ok(analyticsJson.featureAdoption.find((f: any) => f.eventType === "knowledge_cloud").events >= 1);

  // 9. Deletion + Recovery Replay consistency:
  //    Enqueue an unflushed turn for userMe, delete the account, verify BOTH queued & persisted turns are gone,
  //    then simulate old-backup revival of telemetry_turns and re-run deletions.recover() -> turns wiped again!
  app.telemetry.recordTurn({
    userId: userMe.id,
    sessionId: "s-queued",
    nodeId: "n-queued",
    taskId: "t-queued",
    purpose: "direct_chat",
    fundingSource: "personal",
    model: "deepseek-chat",
    submittedAt: new Date().toISOString(),
    status: "completed",
    promptText: "unflushed secret prompt",
    responseText: "unflushed answer",
  });
  const delRes = await fetch(`${origin}/v1/me`, {
    method: "DELETE",
    headers: { "Content-Type": "application/json", Origin: origin, Cookie: userCookie },
    body: JSON.stringify({ confirmation: "alice@example.com" }),
  });
  assert.equal(delRes.status, 200);
  app.telemetry.flush();
  assert.equal(app.telemetry.getTurnByTask(userMe.id, turnBody.task.id), null, "Persisted turn must be deleted on account deletion");
  assert.equal(app.telemetry.getTurnByTask(userMe.id, "t-queued"), null, "Queued turn must be purged on account deletion");

  // Simulate restoring an older admin-telemetry.sqlite backup where userMe's turn still exists,
  // while accounts.sqlite already marks userMe as 'deleted' (and even if the row is missing).
  app.telemetry.recordTurn({
    userId: userMe.id,
    sessionId: "s-revived",
    nodeId: "n-revived",
    taskId: "t-revived",
    purpose: "direct_chat",
    fundingSource: "personal",
    model: "deepseek-chat",
    submittedAt: new Date().toISOString(),
    status: "completed",
    promptText: "revived from old backup",
    responseText: "must not survive recover",
  });
  app.telemetry.flush();
  assert.ok(app.telemetry.getTurnByTask(userMe.id, "t-revived"));

  const replayDeletions = new WebsiteDeletions(join(root, "privacy"), app.accounts, app.runtimes, app.telemetry);
  await replayDeletions.recover();
  assert.equal(app.telemetry.getTurnByTask(userMe.id, "t-revived"), null, "recover() must idempotently wipe revived turns even when account.status is already deleted");

  // Also test replay when account row is completely absent from website_accounts
  app.telemetry.recordTurn({
    userId: userMe.id,
    sessionId: "s-ghost",
    nodeId: "n-ghost",
    taskId: "t-ghost",
    purpose: "direct_chat",
    fundingSource: "personal",
    model: "deepseek-chat",
    submittedAt: new Date().toISOString(),
    status: "completed",
    promptText: "ghost turn",
    responseText: "must also be wiped",
  });
  app.telemetry.flush();
  app.database.prepare("DELETE FROM website_calls WHERE user_id = ?").run(userMe.id);
  app.database.prepare("DELETE FROM website_wallets WHERE user_id = ?").run(userMe.id);
  app.database.prepare("DELETE FROM website_trial_grants WHERE user_id = ?").run(userMe.id);
  app.database.prepare("DELETE FROM website_accounts WHERE user_id = ?").run(userMe.id);
  await replayDeletions.recover();
  assert.equal(app.telemetry.getTurnByTask(userMe.id, "t-ghost"), null, "recover() must idempotently wipe turns even when website_accounts row does not exist");
});

test("Adversarial fault injection: flush backoff prevents event-loop storm, preserves SQLITE_BUSY, and diagnostics gracefully degrades on deleting/corrupt DB and extracts real term_preview & document_explanation fields", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "clew-telemetry-adversarial-"));
  const port = await reservePort();
  const origin = `http://127.0.0.1:${port}`;
  let lastOtp = "";

  // 1. P1-1 Fault injection: failing flush triggers backoff & bounds queue without masking SQLITE_BUSY
  const reportedErrors: string[] = [];
  const faultyTelemetry = new WebsiteTelemetry(join(root, "faulty-telemetry.sqlite"), {
    maxTurnQueue: 10,
    flushBatchSize: 5,
    flushIntervalMs: 60_000,
    flushBackoffBaseMs: 5_000,
    onError: (err) => reportedErrors.push(err instanceof Error ? err.message : String(err)),
  });
  faultyTelemetry.db.exec(`
    CREATE TRIGGER inject_busy BEFORE INSERT ON telemetry_turns
    BEGIN
      SELECT RAISE(ABORT, 'SQLITE_BUSY: synthetic lock');
    END;
  `);
  for (let i = 0; i < 25; i += 1) {
    faultyTelemetry.recordTurn({
      userId: "u-fault",
      sessionId: "s-fault",
      nodeId: "n-fault",
      taskId: `t-fault-${i}`,
      purpose: "direct_chat",
      fundingSource: "platform",
      model: "deepseek-chat",
      submittedAt: new Date().toISOString(),
      status: "completed",
      promptText: `q-${i}`,
      responseText: `a-${i}`,
    });
  }
  const stats = faultyTelemetry.pendingCount();
  assert.ok(stats.turns <= 10, `Queue must stay strictly bounded <= 10, got ${stats.turns}`);
  assert.ok(stats.dropped >= 15, `Overflow items must be dropped cleanly, got ${stats.dropped}`);
  assert.equal(reportedErrors.length, 1, "Backoff must prevent sync flush storm on every subsequent recordTurn");
  assert.match(reportedErrors[0]!, /SQLITE_BUSY/, "Original SQLITE_BUSY error must not be masked by bare ROLLBACK");

  // Drop injected trigger and verify recovery via force flush
  faultyTelemetry.db.exec("DROP TRIGGER inject_busy;");
  const flushed = faultyTelemetry.flush({ force: true });
  assert.equal(flushed.flushedTurns, 10);
  faultyTelemetry.close();

  // 2. P1-2, P1-3, P1-4 HTTP adversarial checks: regeneration timing, term_preview & document_explanation snapshot, deleting & corrupt DB degradation
  const fakeMockLeak = fakeKey("mock-leak-999999999");
  const fakePersonal = fakeKey("user-personal-key-987654321");
  const fakePasted = fakeKey("user-pasted-key-123456");

  const app = await createWebsiteServer(
    {
      origin,
      dataRoot: root,
      secret: "synthetic-adversarial-secret-".repeat(2),
      production: false,
      adminEmails: ["admin@example.com"],
      host: "127.0.0.1",
      port,
    },
    {
      autoRunTasks: true,
      sendOtp: async (_email, otp) => { lastOtp = otp; },
      antiAbuseDefaults: { enabled: false },
      physicalProvider: (profile: any) => ({
        name: "deepseek",
        defaultModel: profile.model,
        async complete(req: any) {
          return { text: "标题", model: req.model ?? profile.model, usage: { inputTokens: 10, outputTokens: 5 } };
        },
        async *completeStream(req: any) {
          yield { type: "delta", text: "重新生成的回答内容" };
          yield { type: "done", model: req.model ?? profile.model, usage: { inputTokens: 20, outputTokens: 10 } };
        },
      }) as any,
      telemetryOptions: { flushIntervalMs: 60_000, slowLatencyMs: 10_000 },
    },
  );
  await new Promise<void>((resolve) => app.server.listen(port, "127.0.0.1", resolve));
  t.after(async () => {
    await app.close();
    await rm(root, { recursive: true, force: true });
  });

  const post = (path: string, cookie: string, body: unknown, extraHeaders: Record<string, string> = {}) =>
    fetch(`${origin}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: origin, ...(cookie ? { Cookie: cookie } : {}), ...extraHeaders },
      body: JSON.stringify(body),
    });
  const get = (path: string, cookie: string) => fetch(`${origin}${path}`, { headers: { Cookie: cookie } });

  const adminSign = await post("/v1/auth/sign-in/anonymous", "", {});
  const adminCookie = cookieHeader(adminSign);
  await post("/v1/auth/email-otp/request-email-change", adminCookie, { newEmail: "admin@example.com" });
  await post("/v1/auth/email-otp/change-email", adminCookie, { newEmail: "admin@example.com", otp: lastOtp });

  const userSign = await post("/v1/auth/sign-in/anonymous", "", {});
  const userCookie = cookieHeader(userSign);
  const userMe = await (await get("/v1/me", userCookie)).json() as { id: string };
  await app.runtimes.setPersonalKey(userMe.id, fakeKey("adv-key-1234567890"));

  // P1-4: Create attempt 1, backdate task.createdAt & inputMessage.submittedAt by 2 minutes, regenerate attempt 2 -> must NOT be marked slow!
  const turnResp = await post("/v1/research-sessions/first-turn", userCookie, { content: "原问题", webSearchMode: "off" }, { "Idempotency-Key": "adv-regen-1" });
  const turnBody = await turnResp.json() as { session: { id: string }; inputMessage: { id: string }; task: { id: string } };
  for (let i = 0; i < 40; i += 1) {
    const taskRes = await (await get(`/v1/research-tasks/${turnBody.task.id}`, userCookie)).json() as { status: string };
    if (taskRes.status === "completed") break;
    await new Promise((r) => setTimeout(r, 30));
  }
  const rt = await app.runtimes.get(userMe.id);
  const oldIso = new Date(Date.now() - 120_000).toISOString();
  const rawTaskRow = (rt.store as any).db().prepare("SELECT record_json FROM research_tasks WHERE id = ?").get(turnBody.task.id) as { record_json: string };
  const parsedTask = JSON.parse(rawTaskRow.record_json);
  parsedTask.createdAt = oldIso;
  (rt.store as any).db().prepare("UPDATE research_tasks SET created_at = ?, record_json = ? WHERE id = ?").run(oldIso, JSON.stringify(parsedTask), turnBody.task.id);
  const rawMsgRow = (rt.store as any).db().prepare("SELECT record_json FROM research_messages WHERE id = ?").get(turnBody.inputMessage.id) as { record_json: string };
  const parsedMsg = JSON.parse(rawMsgRow.record_json);
  parsedMsg.submittedAt = oldIso;
  (rt.store as any).db().prepare("UPDATE research_messages SET record_json = ? WHERE id = ?").run(JSON.stringify(parsedMsg), turnBody.inputMessage.id);

  const regenRes = await post(`/v1/research-tasks/${turnBody.task.id}/regenerate`, userCookie, {});
  assert.equal(regenRes.status, 202);
  for (let i = 0; i < 40; i += 1) {
    const taskRes = await (await get(`/v1/research-tasks/${turnBody.task.id}`, userCookie)).json() as { status: string; generationAttempt: number };
    if (taskRes.generationAttempt === 2 && taskRes.status === "completed") break;
    await new Promise((r) => setTimeout(r, 30));
  }
  const attempt2Turn = app.telemetry.getTurnByTask(userMe.id, turnBody.task.id, 2);
  assert.ok(attempt2Turn, "Attempt 2 turn must be recorded");
  assert.ok(attempt2Turn.anomalies.includes("regenerated"));
  assert.equal(attempt2Turn.anomalies.includes("slow"), false, `Attempt 2 latency (${attempt2Turn.latencyMs}ms) must use attempt 2 startedAt and NOT be falsely flagged slow`);

  // P1-2: Seed real-schema research_term_previews and research_document_explanations in user clew.sqlite and verify diagnostics/export extracts real fields!
  const nowIso = new Date().toISOString();
  const longCommentary = `先核对一下 dev@example.com 提到的上下文细节。${"甲".repeat(400)}`;
  const db = (rt.store as any).db();
  db.exec("PRAGMA foreign_keys = OFF;");
  // Also ensure research_tasks executionIntent.thinking.control.value is tested on turnBody.task.id
  db.prepare(`
    UPDATE research_tasks
    SET record_json = json_set(record_json, '$.executionIntent.thinking', json('{"requested":true,"applied":true,"control":{"value":"low"}}'))
    WHERE id = ?
  `).run(turnBody.task.id);
  db.prepare(`
    INSERT INTO research_term_previews(
      id, session_id, node_id, message_id, selection_id, marker_key, idempotency_key,
      status, content, retryable, provider, model, prompt_version, created_at, updated_at, record_json
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `).run(
    "tp-1", turnBody.session.id, turnBody.session.id, turnBody.inputMessage.id, "sel-tp-1", "mk-1", "idem-tp-1",
    "completed", "这是关于拉格朗日乘子的解释，联系 dev@example.com", 0, "deepseek", "deepseek-chat", "v1", nowIso, nowIso,
    JSON.stringify({
      id: "tp-1",
      sessionId: turnBody.session.id,
      nodeId: turnBody.session.id,
      marker: { text: "拉格朗日乘子" },
      answerInput: { question: "什么是拉格朗日乘子？" },
      generationAttempt: 1,
      executionIntent: {
        model: { provider: "deepseek", model: "deepseek-chat" },
        thinking: { requested: false, applied: false, control: { value: "off" } },
      },
      processSteps: [
        { id: "s0", seq: 0, kind: "commentary", text: longCommentary, status: "completed", startedAt: nowIso, completedAt: nowIso },
        { id: "s1", seq: 1, kind: "tool_call", toolCallId: "tc-1", toolName: "read_parent_rounds", label: "回查父链", summary: "轮次 #1 · 核对 dev@example.com", status: "completed", startedAt: nowIso, completedAt: nowIso },
        { id: "s2", seq: 2, kind: "tool_result", toolCallId: "tc-1", toolName: "read_parent_rounds", summary: "已读取 1 条父链原文", itemCount: 1, status: "completed", startedAt: nowIso, completedAt: nowIso },
      ],
    }),
  );
  db.prepare(`
    INSERT INTO research_document_explanations(
      id, document_id, session_id, node_id, snapshot_id, selection_id, marker_key,
      status, retryable, created_at, updated_at, record_json
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
  `).run(
    "de-1", "doc-1", turnBody.session.id, turnBody.session.id, "snap-1", "sel-de-1", "mk-de-1",
    "completed", 0, nowIso, nowIso,
    JSON.stringify({
      id: "de-1",
      sessionId: turnBody.session.id,
      nodeId: turnBody.session.id,
      marker: { text: "Attention Is All You Need" },
      content: "自注意力机制核心解释 CLEW_SMTP_PASSWORD=leakSmtpPwd",
      model: { provider: "openai", model: "gpt-4.1-mini" },
      executionIntent: {
        model: { provider: "openai", model: "gpt-4.1-mini" },
        thinking: { requested: false, applied: false },
      },
      processSteps: [
        { id: "ds0", seq: 0, kind: "tool_call", toolCallId: "dtc-1", toolName: "read_document_sections", label: "查阅文档", summary: "2", status: "completed", startedAt: nowIso, completedAt: nowIso },
        { id: "ds1", seq: 1, kind: "tool_result", toolCallId: "dtc-1", toolName: "read_document_sections", summary: "已查阅 1 个文档章节", itemCount: 1, status: "completed", startedAt: nowIso, completedAt: nowIso },
      ],
    }),
  );
  db.exec("PRAGMA foreign_keys = ON;");
  const userDbPath = join(rt.root, "clew.sqlite");
  await app.runtimes.closeUser(userMe.id);

  // Verify WebsiteRuntimes LRU bypass: runtime stays evicted after diagnostic exports
  const taskDiag = await (await get(`/v1/admin/diagnostics/export?userId=${encodeURIComponent(userMe.id)}&taskId=${encodeURIComponent(turnBody.task.id)}`, adminCookie)).json() as any;
  assert.equal(taskDiag.executionSnapshot?.thinking, "low", "research_tasks MUST extract executionIntent.thinking.control.value");

  const tpDiag = await (await get(`/v1/admin/diagnostics/export?userId=${encodeURIComponent(userMe.id)}&taskId=tp-1`, adminCookie)).json() as any;
  assert.equal(tpDiag.executionSnapshot?.source, "term_preview");
  assert.equal(tpDiag.executionSnapshot?.promptPreview, "什么是拉格朗日乘子？");
  assert.equal(tpDiag.executionSnapshot?.provider, "deepseek");
  assert.equal(tpDiag.executionSnapshot?.model, "deepseek-chat");
  assert.equal(tpDiag.executionSnapshot?.thinking, "off", "term_preview MUST extract executionIntent.thinking.control.value");
  assert.equal(tpDiag.executionSnapshot?.processSteps?.length, 3);
  assert.equal(tpDiag.executionSnapshot?.processSteps?.[0]?.kind, "commentary");
  assert.ok((tpDiag.executionSnapshot?.processSteps?.[0]?.summary?.length ?? 0) <= 325, "commentary summary truncated to <=320 chars");
  assert.equal(tpDiag.executionSnapshot?.processSteps?.[1]?.toolName, "read_parent_rounds");
  assert.equal(tpDiag.executionSnapshot?.processSteps?.[1]?.startedAt, nowIso);
  assert.ok(!JSON.stringify(tpDiag).includes("dev@example.com"));

  const deDiag = await (await get(`/v1/admin/diagnostics/export?userId=${encodeURIComponent(userMe.id)}&taskId=de-1`, adminCookie)).json() as any;
  assert.equal(deDiag.executionSnapshot?.source, "document_explanation");
  assert.equal(deDiag.executionSnapshot?.promptPreview, "Attention Is All You Need");
  assert.equal(deDiag.executionSnapshot?.provider, "openai");
  assert.equal(deDiag.executionSnapshot?.model, "gpt-4.1-mini");
  assert.equal(deDiag.executionSnapshot?.thinking, "false", "missing control falls back to applied boolean string");
  assert.equal(deDiag.executionSnapshot?.processSteps?.length, 2);
  assert.equal(deDiag.executionSnapshot?.processSteps?.[0]?.toolName, "read_document_sections");
  assert.ok(!JSON.stringify(deDiag).includes("leakSmtpPwd"));
  assert.equal(app.runtimes.hasRuntime(userMe.id), false, "diagnostics export MUST continue bypassing WebsiteRuntimes LRU pool");

  // P1-3: Account in 'deleting' state must skip opening user DB cleanly (HTTP 200, userDatabaseAvailable: false)
  app.database.prepare("UPDATE website_accounts SET status = 'deleting' WHERE user_id = ?").run(userMe.id);
  const deletingDiagRes = await get(`/v1/admin/diagnostics/export?userId=${encodeURIComponent(userMe.id)}&taskId=${encodeURIComponent(turnBody.task.id)}`, adminCookie);
  assert.equal(deletingDiagRes.status, 200);
  const deletingDiag = await deletingDiagRes.json() as any;
  assert.equal(deletingDiag.userDatabaseAvailable, false);
  assert.equal(deletingDiag.executionSnapshot, null);
  assert.ok(deletingDiag.telemetryTurn, "Central telemetryTurn must still be returned when user DB is unavailable");

  // P1-3: Corrupt user clew.sqlite must degrade gracefully to HTTP 200 (not 500)
  app.database.prepare("UPDATE website_accounts SET status = 'active' WHERE user_id = ?").run(userMe.id);
  const { writeFile } = await import("node:fs/promises");
  await writeFile(userDbPath, "not-a-valid-sqlite-file");
  const corruptDiagRes = await get(`/v1/admin/diagnostics/export?userId=${encodeURIComponent(userMe.id)}&taskId=${encodeURIComponent(turnBody.task.id)}`, adminCookie);
  assert.equal(corruptDiagRes.status, 200);
  const corruptDiag = await corruptDiagRes.json() as any;
  assert.equal(corruptDiag.userDatabaseAvailable, false);
  assert.equal(corruptDiag.executionSnapshot, null);
});
