import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readdir, rm, readFile, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { backupWebsite, checkBackupDiskSpace, compactUsageAudit, isBackupDirectoryName, onlineBackupWebsite, pruneOldBackups, restoreWebsite } from "./website-backup-lib.mjs";
import { createWebsiteServer } from "../apps/api/dist/website/server.js";
import { UsageAudit } from "../apps/api/dist/website/usage-audit.js";
import { WebsiteHealthMonitor } from "../apps/api/dist/website/system-health.js";
import { WebsiteDeletions } from "../apps/api/dist/website/deletions.js";
import { acquireServiceLock } from "../apps/api/dist/service-lock.js";
import { normalizeMineruDocument } from "../apps/api/dist/document-assets.js";

test("restore preserves guest access, revokes bound sessions and applies post-backup deletions", async t => {
  const root = await mkdtemp(join(tmpdir(), "clew-restore-test-"));
  const source = join(root, "source");
  const config = { origin: "http://127.0.0.1:43111", dataRoot: source, secret: "synthetic-backup-secret-".repeat(3), production: false, adminEmails: [], host: "127.0.0.1", port: 43111 };
  let code;
  const image = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a1ioAAAAASUVORK5CYII=", "base64");
  let app = await createWebsiteServer(config, { autoRunTasks: false, sendOtp: async (_email, otp) => { code = otp; }, documentParser: { providerId: "mineru-local", async parse() {
    return { ...await normalizeMineruDocument({ pages: [{ blocks: [{ type: "image", content: [{ type: "image_body", image_path: "assets/one.png" }, { type: "image_caption", content: "Preserve this figure" }] }] }] }, "application/pdf", async () => image), parser: { provider: "mineru-local", adapterVersion: 3 } };
  } } });
  let open = true;
  t.after(async () => { if (open) await app.close(); await rm(root, { recursive: true, force: true }); });
  const signed = await app.auth.api.signInAnonymous({ returnHeaders: true });
  const headers = new Headers({ cookie: signed.headers.getSetCookie().map(value => value.split(";")[0]).join("; "), origin: config.origin });
  await app.auth.api.requestEmailChangeEmailOTP({ headers, body: { newEmail: "restore@example.com" } });
  await app.auth.api.changeEmailEmailOTP({ headers, body: { newEmail: "restore@example.com", otp: code } });
  const account = app.accounts.ensure((await app.auth.api.getSession({ headers })).user);
  const guest = await app.auth.api.signInAnonymous({ returnHeaders: true });
  const guestAccount = app.accounts.ensure(guest.response.user);
  const guestHeaders = new Headers({ cookie: guest.headers.getSetCookie().map(value => value.split(";")[0]).join("; "), origin: config.origin });
  await (await app.runtimes.get(guestAccount.userId)).store.saveSetting("restored-guest", "keep-my-records");
  const guestRuntime = await app.runtimes.get(guestAccount.userId);
  const reading = await guestRuntime.service.documents.create({ fileName: "figure.pdf", mimeType: "application/pdf", bytes: Buffer.from("%PDF-test"), translationMode: "none", idempotencyKey: "backup-figure" });
  await guestRuntime.service.researchImports.processTask(reading.document.importTaskId);
  const imageSnapshot = guestRuntime.store.getResearchContentSnapshot(guestRuntime.store.getResearchAttachment(reading.document.attachmentId).contentSnapshotId);
  assert.equal(imageSnapshot.resources.length, 1);
  app.billing.configure({ enabled: true, trialCny: 1, totalBudgetCny: 10 }); app.billing.ensureWallet(account.userId);
  await app.runtimes.setPersonalKey(account.userId, "synthetic-key");
  // Record a telemetry turn for the soon-to-be-deleted account before taking the backup snapshot.
  app.telemetry.recordTurn({
    userId: account.userId,
    sessionId: "s-del",
    nodeId: "n-del",
    taskId: "t-del-before-backup",
    purpose: "direct_chat",
    fundingSource: "personal",
    model: "deepseek-chat",
    submittedAt: new Date().toISOString(),
    status: "completed",
    promptText: "sensitive prompt before deletion",
    responseText: "sensitive answer before deletion",
  });
  app.telemetry.flush();
  const dataPath = (await app.runtimes.get(account.userId)).root;
  const lock = await acquireServiceLock(source, { instanceId: "test", pid: process.pid, runtimeVersion: "test" });
  await assert.rejects(backupWebsite(source, join(root, "backups")), /already in use/);
  await lock.release(); await app.close(); open = false;
  const snapshot = await backupWebsite(source, join(root, "backups"), "test-release");
  const statusFile = JSON.parse(await readFile(join(source, "backup-status.json"), "utf8"));
  assert.equal(statusFile.mode, "offline");
  assert.equal(statusFile.ok, true);
  assert.equal(statusFile.release, "test-release");
  app = await createWebsiteServer(config, { autoRunTasks: false }); open = true;
  const deletions = new WebsiteDeletions(join(source, "privacy"), app.accounts, app.runtimes, app.telemetry);
  await deletions.remove(account);
  assert.equal(app.telemetry.getTurnByTask(account.userId, "t-del-before-backup"), null);
  await app.close(); open = false;
  const restored = await restoreWebsite(snapshot.directory, join(root, "restored"), join(source, "privacy"));
  assert.equal(restored.release, "test-release");
  app = await createWebsiteServer({ ...config, dataRoot: restored.directory }, { autoRunTasks: false }); open = true;
  assert.equal(app.accounts.get(account.userId)?.status, "deleted");
  assert.equal(app.telemetry.getTurnByTask(account.userId, "t-del-before-backup"), null, "restored backup must replay deletion and purge telemetry_turns");
  assert.equal(app.database.prepare('SELECT COUNT(*) AS n FROM "user" WHERE id=?').get(account.userId).n, 0);
  assert.equal(await app.auth.api.getSession({ headers }), null);
  assert.equal((await app.auth.api.getSession({ headers: guestHeaders })).user.id, guestAccount.userId);
  assert.equal((await app.runtimes.get(guestAccount.userId)).store.getSetting("restored-guest"), "keep-my-records");
  const restoredRuntime = await app.runtimes.get(guestAccount.userId);
  assert.deepEqual((await restoredRuntime.service.researchImports.readResource(imageSnapshot.sessionId, imageSnapshot.id, imageSnapshot.resources[0].id)).bytes, image);
  assert.equal(app.billing.config().enabled, false);
  await assert.rejects(readFile(join(restored.directory, "users", account.dataKey, "clew.sqlite")), { code: "ENOENT" });
  await assert.rejects(readFile(join(dataPath, "clew.sqlite")), { code: "ENOENT" });
  await assert.rejects(restoreWebsite(snapshot.directory, restored.directory, join(source, "privacy")), /empty/);
  t.diagnostic(`Synthetic restore duration: ${restored.durationMs} ms; backup duration: ${snapshot.durationMs} ms`);
});

test("online hot backup snapshots live WAL databases, skips empty user dirs, writes backup-status.json without self-inclusion, and restores cleanly", async t => {
  const root = await mkdtemp(join(tmpdir(), "clew-online-backup-test-"));
  const source = join(root, "source");
  const backupsDir = join(root, "backups");
  const config = { origin: "http://127.0.0.1:43112", dataRoot: source, secret: "synthetic-online-backup-secret-".repeat(2), production: false, adminEmails: [], host: "127.0.0.1", port: 43112 };
  const image = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a1ioAAAAASUVORK5CYII=", "base64");
  const prevAuditEnv = process.env.CLEW_USAGE_AUDIT_DB;
  delete process.env.CLEW_USAGE_AUDIT_DB;
  let app = await createWebsiteServer(config, {
    autoRunTasks: false,
    documentParser: {
      providerId: "mineru-local",
      async parse() {
        return {
          ...await normalizeMineruDocument({ pages: [{ blocks: [{ type: "image", content: [{ type: "image_body", image_path: "assets/live.png" }] }] }] }, "application/pdf", async () => image),
          parser: { provider: "mineru-local", adapterVersion: 3 },
        };
      },
    },
  });
  let open = true;
  let lock;
  t.after(async () => {
    if (prevAuditEnv !== undefined) process.env.CLEW_USAGE_AUDIT_DB = prevAuditEnv;
    await lock?.release().catch(() => undefined);
    if (open) await app.close();
    await rm(root, { recursive: true, force: true });
  });

  // Hold the live service lock just like a running production process.
  lock = await acquireServiceLock(source, { instanceId: "live-app", pid: process.pid, runtimeVersion: "live" });
  const guest = await app.auth.api.signInAnonymous({ returnHeaders: true });
  const guestAccount = app.accounts.ensure(guest.response.user);
  const guestHeaders = new Headers({ cookie: guest.headers.getSetCookie().map(value => value.split(";")[0]).join("; "), origin: config.origin });
  const guestRuntime = await app.runtimes.get(guestAccount.userId);
  await guestRuntime.store.saveSetting("online-hot-key", "persisted-under-wal");
  const reading = await guestRuntime.service.documents.create({ fileName: "live.pdf", mimeType: "application/pdf", bytes: Buffer.from("%PDF-live"), translationMode: "none", idempotencyKey: "online-hot-doc" });
  await guestRuntime.service.researchImports.processTask(reading.document.importTaskId);
  const imageSnapshot = guestRuntime.store.getResearchContentSnapshot(guestRuntime.store.getResearchAttachment(reading.document.attachmentId).contentSnapshotId);

  // Record a synthetic physical usage row into usage-audit.sqlite and a telemetry turn into admin-telemetry.sqlite while WAL is active.
  app.billing.recordServiceOperation({
    physicalRequestId: "online-audit-row-1",
    userId: guestAccount.userId,
    requestedModel: "mineru-api",
    createdAt: new Date().toISOString(),
    status: "completed",
    purpose: "document_parsing",
    fundingSource: "infrastructure",
    recordKind: "parser_operation",
  });
  app.telemetry.recordTurn({
    userId: guestAccount.userId,
    sessionId: "s-online",
    nodeId: "n-online",
    taskId: "t-online-hot-1",
    purpose: "direct_chat",
    fundingSource: "platform",
    model: "deepseek-chat",
    submittedAt: new Date().toISOString(),
    status: "completed",
    promptText: "online hot backup question",
    responseText: "online hot backup answer",
  });
  app.telemetry.flush();

  // Simulate an empty user directory (just created or concurrently removed) and pre-existing backup-status.json.
  await mkdir(join(source, "users", "00000000-0000-0000-0000-000000000000"), { recursive: true });
  await writeFile(join(source, "backup-status.json"), JSON.stringify({ stale: true }));

  // Keep WAL dirty while online backup executes.
  await guestRuntime.store.saveSetting("wal-dirty-before-backup", "yes");
  const snapshot = await onlineBackupWebsite(source, backupsDir, "online-release-v1");
  assert.equal(snapshot.mode, "online");
  assert.ok(snapshot.databaseCount >= 4, "must back up accounts.sqlite, usage-audit.sqlite, admin-telemetry.sqlite, and user DB");

  // Status written to /data/backup-status.json and backups/last-success.json, never copied inside snapshot.
  const dataStatus = JSON.parse(await readFile(join(source, "backup-status.json"), "utf8"));
  assert.equal(dataStatus.mode, "online");
  assert.equal(dataStatus.ok, true);
  assert.equal(dataStatus.release, "online-release-v1");
  assert.equal(dataStatus.databaseCount, snapshot.databaseCount);
  const lastSuccess = JSON.parse(await readFile(join(backupsDir, "last-success.json"), "utf8"));
  assert.equal(lastSuccess.mode, "online");
  assert.equal(lastSuccess.name, dataStatus.name);
  await assert.rejects(readFile(join(snapshot.directory, "backup-status.json")), { code: "ENOENT" });

  // Verify usage-audit.sqlite and admin-telemetry.sqlite in backup contain live WAL rows and pass quick_check.
  const auditCopy = new DatabaseSync(join(snapshot.directory, "usage-audit.sqlite"), { readOnly: true });
  try {
    assert.equal(auditCopy.prepare("PRAGMA quick_check").get()?.quick_check, "ok");
    const row = auditCopy.prepare("SELECT request_id FROM usage_requests WHERE request_id = ?").get("online-audit-row-1");
    assert.equal(row?.request_id, "online-audit-row-1");
  } finally {
    auditCopy.close();
  }
  const telemetryCopy = new DatabaseSync(join(snapshot.directory, "admin-telemetry.sqlite"), { readOnly: true });
  try {
    assert.equal(telemetryCopy.prepare("PRAGMA quick_check").get()?.quick_check, "ok");
    const row = telemetryCopy.prepare("SELECT task_id FROM telemetry_turns WHERE task_id = ?").get("t-online-hot-1");
    assert.equal(row?.task_id, "t-online-hot-1");
  } finally {
    telemetryCopy.close();
  }

  // Verify full restore from the online backup snapshot.
  await lock.release();
  lock = undefined;
  await app.close();
  open = false;

  const restored = await restoreWebsite(snapshot.directory, join(root, "restored"), join(source, "privacy"));
  assert.equal(restored.release, "online-release-v1");
  app = await createWebsiteServer({ ...config, dataRoot: restored.directory }, { autoRunTasks: false });
  open = true;
  assert.equal((await app.auth.api.getSession({ headers: guestHeaders })).user.id, guestAccount.userId);
  const restoredRuntime = await app.runtimes.get(guestAccount.userId);
  assert.equal(restoredRuntime.store.getSetting("online-hot-key"), "persisted-under-wal");
  assert.equal(restoredRuntime.store.getSetting("wal-dirty-before-backup"), "yes");
  assert.deepEqual((await restoredRuntime.service.researchImports.readResource(imageSnapshot.sessionId, imageSnapshot.id, imageSnapshot.resources[0].id)).bytes, image);
});

function makeBackupDirName(isoTimestamp) {
  return `${isoTimestamp.replace(/[:.]/g, "-")}-${randomUUID()}`;
}

test("pruneOldBackups enforces count ceiling, always keeps at least 1 complete backup, cleans aged orphans, and never touches non-tool dirs or symlinks", async t => {
  const root = await mkdtemp(join(tmpdir(), "clew-prune-test-"));
  const backupsDir = join(root, "backups");
  const outsideDir = join(root, "outside-precious");
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

  await mkdir(backupsDir, { recursive: true });
  await mkdir(outsideDir, { recursive: true });
  await writeFile(join(outsideDir, "precious.txt"), "do-not-delete");

  const nowMs = Date.parse("2026-12-06T12:00:00.000Z");
  const hourMs = 60 * 60 * 1000;
  const dayMs = 24 * hourMs;

  // 1) Create 5 recent complete backups (within 7 days) + keepCount=3 -> must keep newest 3, remove oldest 2.
  const completeNames = [];
  for (let i = 5; i >= 1; i -= 1) {
    const createdAt = new Date(nowMs - i * hourMs).toISOString();
    const name = makeBackupDirName(createdAt);
    assert.equal(isBackupDirectoryName(name), true);
    const dir = join(backupsDir, name);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "backup.json"), JSON.stringify({ version: 1, mode: "online", complete: true, createdAt, release: "r1", durationMs: 100, databaseCount: 1 }));
    completeNames.push(name);
  }

  // 2) Create orphan/incomplete tool-named directories:
  //    - old missing backup.json (2h ago -> past 1h grace -> must delete)
  //    - old corrupt backup.json (3h ago -> past 1h grace -> must delete)
  //    - old incomplete complete:false (2h ago -> past 1h grace -> must delete)
  //    - fresh missing backup.json (10m ago -> inside 1h grace -> must keep!)
  const oldOrphanMissing = makeBackupDirName(new Date(nowMs - 2 * hourMs).toISOString());
  const oldOrphanCorrupt = makeBackupDirName(new Date(nowMs - 3 * hourMs).toISOString());
  const oldOrphanIncomplete = makeBackupDirName(new Date(nowMs - 2 * hourMs).toISOString());
  const freshOrphanWriting = makeBackupDirName(new Date(nowMs - 10 * 60 * 1000).toISOString());

  for (const [name, content, ageMs] of [
    [oldOrphanMissing, null, 2 * hourMs],
    [oldOrphanCorrupt, "{not-valid-json", 3 * hourMs],
    [oldOrphanIncomplete, JSON.stringify({ version: 1, complete: false, createdAt: new Date(nowMs - 2 * hourMs).toISOString() }), 2 * hourMs],
    [freshOrphanWriting, null, 10 * 60 * 1000],
  ]) {
    const dir = join(backupsDir, name);
    await mkdir(dir, { recursive: true });
    const ts = new Date(nowMs - ageMs);
    if (content !== null) {
      const metaPath = join(dir, "backup.json");
      await writeFile(metaPath, content);
      await utimes(metaPath, ts, ts);
    }
    await utimes(dir, ts, ts);
  }

  // 3) Create non-matching directories and a tool-named symlink pointing outside backupRoot.
  const customDir = join(backupsDir, "manual-keep");
  await mkdir(customDir, { recursive: true });
  await writeFile(join(customDir, "keep.txt"), "stay");
  const symlinkName = makeBackupDirName(new Date(nowMs - 30 * dayMs).toISOString());
  await symlink(outsideDir, join(backupsDir, symlinkName), process.platform === "win32" ? "junction" : "dir");

  const result = await pruneOldBackups(backupsDir, completeNames.at(-1), {
    nowMs,
    keepCount: 3,
    retentionMs: 7 * dayMs,
    orphanGraceMs: hourMs,
  });

  assert.equal(result.keptComplete, 3);
  assert.deepEqual(result.removedComplete.sort(), [completeNames[0], completeNames[1]].sort());
  assert.deepEqual(result.removedOrphans.sort(), [oldOrphanMissing, oldOrphanCorrupt, oldOrphanIncomplete].sort());
  assert.equal(result.failedRemovals.length, 0);

  const remaining = new Set(await readdir(backupsDir));
  assert.equal(remaining.has(completeNames[2]), true);
  assert.equal(remaining.has(completeNames[3]), true);
  assert.equal(remaining.has(completeNames[4]), true);
  assert.equal(remaining.has(freshOrphanWriting), true, "orphan within grace period must not be deleted");
  assert.equal(remaining.has("manual-keep"), true, "non-tool-named directory must never be touched");
  assert.equal(remaining.has(symlinkName), true, "symlink inside backupRoot must never be deleted");
  assert.equal(await readFile(join(outsideDir, "precious.txt"), "utf8"), "do-not-delete", "external symlink target must stay intact");

  // 4) Even when ALL remaining complete backups are older than retentionMs (e.g. 15 days old), at least the newest 1 MUST remain!
  const farFutureMs = nowMs + 20 * dayMs;
  const ageResult = await pruneOldBackups(backupsDir, "", {
    nowMs: farFutureMs,
    keepCount: 28,
    retentionMs: 7 * dayMs,
    orphanGraceMs: hourMs,
  });
  assert.equal(ageResult.keptComplete, 1, "at least 1 newest complete backup must always survive");
  const afterAge = new Set(await readdir(backupsDir));
  assert.equal(afterAge.has(completeNames[4]), true, "the newest complete backup must be preserved");
  assert.equal(afterAge.has(completeNames[2]), false);
  assert.equal(afterAge.has(completeNames[3]), false);
  assert.equal(afterAge.has(freshOrphanWriting), false, "previously fresh orphan is cleaned once past grace period");
});

test("pruneOldBackups enforces GFS tiered retention (all within 24h + 1 newest per UTC day for >24h..7d, default cap 10)", async t => {
  const root = await mkdtemp(join(tmpdir(), "clew-gfs-prune-test-"));
  const backupsDir = join(root, "backups");
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  await mkdir(backupsDir, { recursive: true });

  const nowMs = Date.parse("2026-12-06T12:00:00.000Z");
  const hourMs = 60 * 60 * 1000;
  const createdByIso = new Map();

  // Simulate 4 backups/day (00:00, 06:00, 12:00, 18:00) over 8 days -> 32 backups total.
  for (let offsetHours = 0; offsetHours <= 8 * 24; offsetHours += 6) {
    const iso = new Date(nowMs - offsetHours * hourMs).toISOString();
    const name = makeBackupDirName(iso);
    const dir = join(backupsDir, name);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "backup.json"), JSON.stringify({
      version: 1,
      mode: "online",
      complete: true,
      createdAt: iso,
      release: "r-gfs",
      durationMs: 50,
      databaseCount: 1,
    }));
    createdByIso.set(iso, name);
  }

  const newestName = createdByIso.get("2026-12-06T12:00:00.000Z");
  const result = await pruneOldBackups(backupsDir, newestName, { nowMs });

  // Within last 24h: Dec 6 12:00, 06:00, 00:00 + Dec 5 18:00, 12:00 = 5 snapshots.
  // Older (>24h .. 7d): 1 newest per UTC day -> Dec 4 18:00, Dec 3 18:00, Dec 2 18:00, Dec 1 18:00, Nov 30 18:00 = 5 snapshots.
  // Total kept = 10 (default DEFAULT_BACKUP_KEEP = 10).
  assert.equal(result.keptComplete, 10);
  const remaining = new Set(await readdir(backupsDir));
  const expectedKeptIsos = [
    "2026-12-06T12:00:00.000Z",
    "2026-12-06T06:00:00.000Z",
    "2026-12-06T00:00:00.000Z",
    "2026-12-05T18:00:00.000Z",
    "2026-12-05T12:00:00.000Z",
    "2026-12-04T18:00:00.000Z",
    "2026-12-03T18:00:00.000Z",
    "2026-12-02T18:00:00.000Z",
    "2026-12-01T18:00:00.000Z",
    "2026-11-30T18:00:00.000Z",
  ];
  for (const iso of expectedKeptIsos) {
    assert.equal(remaining.has(createdByIso.get(iso)), true, `expected GFS snapshot ${iso} to be kept`);
  }
  // Older intra-day duplicates (e.g. Dec 5 06:00, Dec 4 12:00) and >7d snapshots (Nov 29 12:00) must be pruned.
  assert.equal(remaining.has(createdByIso.get("2026-12-05T06:00:00.000Z")), false);
  assert.equal(remaining.has(createdByIso.get("2026-12-04T12:00:00.000Z")), false);
  assert.equal(remaining.has(createdByIso.get("2026-11-29T12:00:00.000Z")), false);
});

test("disk space guard skips backup cleanly with status alert, ENOSPC cleans up partial dir, and restore works on both legacy and new backups", async t => {
  const root = await mkdtemp(join(tmpdir(), "clew-disk-guard-test-"));
  const source = join(root, "source");
  const backupsDir = join(root, "backups");
  const config = { origin: "http://127.0.0.1:43118", dataRoot: source, secret: "synthetic-disk-guard-secret-".repeat(2), production: false, adminEmails: [], host: "127.0.0.1", port: 43118 };
  let app = await createWebsiteServer(config, { autoRunTasks: false });
  let open = true;
  t.after(async () => {
    if (open) await app.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const guest = await app.auth.api.signInAnonymous({ returnHeaders: true });
  const guestAccount = app.accounts.ensure(guest.response.user);
  await (await app.runtimes.get(guestAccount.userId)).store.saveSetting("disk-guard-key", "safe-value");
  await app.close();
  open = false;

  // Reject live source inside backupRoot.
  await assert.rejects(onlineBackupWebsite(source, root), /outside the live data directory/);

  // 1) Take a real baseline online backup (succeeds with abundant mocked disk space).
  const firstSnap = await onlineBackupWebsite(source, backupsDir, "rel-new", {
    statfsImpl: async () => ({ bsize: 4096, blocks: 10_000_000, bavail: 5_000_000, bfree: 5_000_000 }),
  });
  assert.ok(firstSnap.sizeBytes > 0, "new backup must record sizeBytes");
  const firstMeta = JSON.parse(await readFile(join(firstSnap.directory, "backup.json"), "utf8"));
  assert.equal(firstMeta.sizeBytes, firstSnap.sizeBytes);
  const beforeEntries = (await readdir(backupsDir)).sort();

  // 2) Low disk space (below fixed 2 GiB floor) -> skips, exits with error, creates NO partial dir, writes alert to backup-status.json!
  await assert.rejects(
    onlineBackupWebsite(source, backupsDir, "rel-skipped", {
      minFreeBytes: 2 * 1024 * 1024 * 1024,
      statfsImpl: async () => ({ bsize: 4096, blocks: 10_000_000, bavail: 100_000, bfree: 100_000 }), // ~409 MiB < 2 GiB
    }),
    (err) => err?.code === "BACKUP_INSUFFICIENT_SPACE" && /Insufficient disk space/i.test(err.message),
  );
  assert.deepEqual((await readdir(backupsDir)).sort(), beforeEntries, "skipped backup must leave zero half-baked directories");

  const skipStatus = JSON.parse(await readFile(join(source, "backup-status.json"), "utf8"));
  assert.equal(skipStatus.ok, false);
  assert.equal(skipStatus.skipped, true);
  assert.equal(skipStatus.errorCode, "insufficient_disk_space");
  assert.match(skipStatus.error, /Insufficient disk space/i);
  assert.equal(skipStatus.lastSuccessName, firstSnap.directory.split(/[\\/]/).at(-1));
  assert.ok(skipStatus.availableBytes < skipStatus.requiredBytes);

  // Verify WebsiteHealthMonitor reads the backward-compatible warning fields for /v1/admin/system/health.
  const monitor = new WebsiteHealthMonitor(source);
  const health = await monitor.snapshot({
    activeRuntimes: 0,
    maxRuntimes: 8,
    billing: { enabled: false, configured: false, globalAvailableCny: 0, spentCny: 0, estimatedSettledCny: 0, unknownCount: 0 },
  });
  assert.equal(health.backup?.ok, false);
  assert.equal(health.backup?.skipped, true);
  assert.equal(health.backup?.errorCode, "insufficient_disk_space");
  assert.match(health.backup?.error ?? "", /Insufficient disk space/i);

  // 3) Dynamic 3x previous backup size threshold: even above minFreeBytes (1000 B), must block when available < prevSize * 3!
  const dynamicCheck = await checkBackupDiskSpace(backupsDir, {
    minFreeBytes: 1024,
    sizeMultiplier: 3,
    statfsImpl: async () => ({ bsize: 1, blocks: firstSnap.sizeBytes * 10, bavail: firstSnap.sizeBytes * 2, bfree: firstSnap.sizeBytes * 2 }),
  });
  assert.equal(dynamicCheck.ok, false);
  assert.equal(dynamicCheck.requiredBytes, firstSnap.sizeBytes * 3);

  // 4) Mid-backup ENOSPC must immediately remove the half-written directory and record enospc status.
  await assert.rejects(
    onlineBackupWebsite(source, backupsDir, "rel-enospc", {
      statfsImpl: async () => ({ bsize: 4096, blocks: 10_000_000, bavail: 5_000_000, bfree: 5_000_000 }),
      beforeCopyHook: async (targetDir) => {
        await writeFile(join(targetDir, "partial.bin"), "half-written");
        const err = new Error("ENOSPC: no space left on device");
        err.code = "ENOSPC";
        throw err;
      },
    }),
    { code: "ENOSPC" },
  );
  assert.deepEqual((await readdir(backupsDir)).sort(), beforeEntries, "mid-backup ENOSPC must clean up partial snapshot directory");
  const enospcStatus = JSON.parse(await readFile(join(source, "backup-status.json"), "utf8"));
  assert.equal(enospcStatus.ok, false);
  assert.equal(enospcStatus.errorCode, "enospc");

  // 5) Restore compatibility: both new backup (with sizeBytes) and legacy v1 backup (without sizeBytes) restore cleanly.
  const restoredNew = await restoreWebsite(firstSnap.directory, join(root, "restored-new"), join(source, "privacy"));
  assert.equal(restoredNew.release, "rel-new");
  const legacyDir = join(backupsDir, makeBackupDirName("2026-12-05T00:00:00.000Z"));
  await mkdir(legacyDir, { recursive: true });
  const { sizeBytes: _omit, ...legacyMeta } = firstMeta;
  // Copy snapshot contents without sizeBytes to simulate a pre-upgrade legacy v1 backup.
  for (const name of await readdir(firstSnap.directory)) {
    if (name === "backup.json") continue;
    const { cp: fsCp } = await import("node:fs/promises");
    await fsCp(join(firstSnap.directory, name), join(legacyDir, name), { recursive: true });
  }
  await writeFile(join(legacyDir, "backup.json"), JSON.stringify(legacyMeta));
  const restoredLegacy = await restoreWebsite(legacyDir, join(root, "restored-legacy"), join(source, "privacy"));
  assert.equal(restoredLegacy.release, "rel-new");
});

test("compactUsageAudit losslessly preserves usage_requests and latest event_id anchors, reclaims bloated usage_events space, and respects service lock & disk space guard", async t => {
  const root = await mkdtemp(join(tmpdir(), "clew-compact-audit-test-"));
  const dataDir = join(root, "data");
  await mkdir(dataDir, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

  const dbPath = join(dataDir, "usage-audit.sqlite");
  // Simulate a legacy bloated usage-audit.sqlite (auto_vacuum = 0, 5 real billing records, 2,500 redundant ~2KB intermediate usage_events).
  const bloatedPayload = JSON.stringify({
    physicalRequestId: "req-placeholder",
    instanceId: "prod-1",
    environment: "production",
    userId: "user-1",
    requestedModel: "deepseek-chat",
    status: "started",
    padding: "x".repeat(2000),
  });
  const seedDb = new DatabaseSync(dbPath);
  const expectedRequests = new Map();
  try {
    seedDb.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE usage_events(event_id TEXT PRIMARY KEY, request_id TEXT NOT NULL, payload TEXT NOT NULL);
      CREATE TABLE usage_requests(request_id TEXT PRIMARY KEY, event_id TEXT NOT NULL, instance_id TEXT NOT NULL, environment TEXT NOT NULL, user_id TEXT NOT NULL, task_id TEXT, model TEXT NOT NULL, test_run_id TEXT, payload TEXT NOT NULL);
    `);
    seedDb.exec("BEGIN IMMEDIATE");
    const insertEvent = seedDb.prepare("INSERT INTO usage_events(event_id, request_id, payload) VALUES (?,?,?)");
    const insertReq = seedDb.prepare("INSERT INTO usage_requests(request_id, event_id, instance_id, environment, user_id, task_id, model, test_run_id, payload) VALUES (?,?,?,?,?,?,?,?,?)");
    for (let r = 1; r <= 5; r += 1) {
      const requestId = `req-prod-${r}`;
      for (let e = 1; e <= 500; e += 1) {
        insertEvent.run(`ev-noise-${r}-${e}`, requestId, bloatedPayload);
      }
      const finalEventId = `ev-final-${r}`;
      const finalPayload = JSON.stringify({
        physicalRequestId: requestId,
        instanceId: "prod-1",
        environment: "production",
        userId: `user-${r}`,
        requestedModel: "deepseek-chat",
        status: "completed",
        revision: 501,
        userChargedCny: 0.01 * r,
      });
      insertEvent.run(finalEventId, requestId, finalPayload);
      insertReq.run(requestId, finalEventId, "prod-1", "production", `user-${r}`, `task-${r}`, "deepseek-chat", null, finalPayload);
      expectedRequests.set(requestId, { eventId: finalEventId, payload: finalPayload });
    }
    seedDb.exec("COMMIT");
    seedDb.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  } finally {
    seedDb.close();
  }

  // 1) Must refuse to run while live server holds service lock.
  const activeLock = await acquireServiceLock(dataDir, { instanceId: "live-server-test", pid: process.pid, runtimeVersion: "test-live" });
  try {
    await assert.rejects(compactUsageAudit(dataDir), /already in use by another service/);
  } finally {
    await activeLock.release();
  }

  // 2) Must refuse to run when disk space is below guard threshold.
  await assert.rejects(
    compactUsageAudit(dataDir, {
      minFreeBytes: 64 * 1024 * 1024,
      statfsImpl: async () => ({ bsize: 4096, blocks: 1000, bavail: 100, bfree: 100 }),
    }),
    { code: "COMPACT_INSUFFICIENT_SPACE" },
  );

  // 3) Run offline compaction and verify zero billing loss + massive size reclamation + incremental auto_vacuum.
  const report = await compactUsageAudit(dataDir);
  assert.equal(report.integrityCheck, "ok");
  assert.equal(report.autoVacuum, 2, "compaction must activate PRAGMA auto_vacuum = INCREMENTAL (2)");
  assert.equal(report.usageRequestsBefore, 5);
  assert.equal(report.usageRequestsAfter, 5);
  assert.equal(report.usageEventsBefore, 2505);
  assert.equal(report.usageEventsAfter, 5);
  assert.equal(report.usageEventsPayloadBytesAfter, 0);
  assert.ok(report.beforeBytes > 4_000_000, `expected bloated DB > 4 MB before compaction, got ${report.beforeBytes}`);
  assert.ok(report.afterBytes < report.beforeBytes * 0.1, `expected >90% compaction (${report.beforeBytes} -> ${report.afterBytes})`);
  assert.ok(report.reclaimedBytes > 3_500_000);

  // 4) Verify every usage_requests row is byte-for-byte identical and preserved event_id anchors remain idempotent.
  const verifyDb = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = verifyDb.prepare("SELECT request_id, event_id, payload FROM usage_requests ORDER BY request_id").all();
    assert.equal(rows.length, 5);
    for (const row of rows) {
      const expected = expectedRequests.get(row.request_id);
      assert.ok(expected);
      assert.equal(row.event_id, expected.eventId);
      assert.equal(row.payload, expected.payload);
    }
  } finally {
    verifyDb.close();
  }

  const audit = new UsageAudit(dbPath);
  try {
    // Replaying an already-committed final event_id is ignored (idempotent).
    audit.collect({
      id: "ev-final-1",
      request_id: "req-prod-1",
      payload: JSON.stringify({
        physicalRequestId: "req-prod-1",
        instanceId: "prod-1",
        environment: "production",
        userId: "user-1",
        requestedModel: "deepseek-chat",
        status: "completed",
        revision: 999,
        userChargedCny: 999,
      }),
    });
    const r1 = audit.list().find((item) => item.physicalRequestId === "req-prod-1");
    assert.equal(r1.userChargedCny, 0.01, "preserved event_id anchor must block duplicate replay");

    // New events continue working with empty usage_events.payload.
    audit.collect({
      id: "ev-new-6",
      request_id: "req-prod-6",
      payload: JSON.stringify({
        physicalRequestId: "req-prod-6",
        instanceId: "prod-1",
        environment: "production",
        userId: "user-6",
        requestedModel: "deepseek-chat",
        status: "completed",
        revision: 1,
        userChargedCny: 0.06,
      }),
    });
    assert.equal(audit.list().length, 6);
  } finally {
    audit.close();
  }
});

test("pre-check aged orphan cleanup unblocks disk-space guard while preserving fresh and nested-active dirs (P2-11)", async () => {
  const root = await mkdtemp(join(tmpdir(), "clew-backup-orphan-precheck-"));
  const data = join(root, "data");
  const backups = join(root, "backups");
  await mkdir(data, { recursive: true });
  await mkdir(backups, { recursive: true });
  const accDb = new DatabaseSync(join(data, "accounts.sqlite"));
  accDb.exec("PRAGMA journal_mode = WAL; CREATE TABLE ok(id INTEGER PRIMARY KEY); INSERT INTO ok VALUES (1);");
  accDb.close();

  const oldTime = new Date(Date.now() - 3 * 60 * 60 * 1000);

  // 1) Truly aged incomplete orphan directory (>1h old, no backup.json) -> MUST be pruned before disk check.
  const orphanName = "2026-12-01T00-00-00-000Z-11111111-2222-3333-4444-555555555555";
  const orphanDir = join(backups, orphanName);
  await mkdir(orphanDir, { recursive: true });
  await writeFile(join(orphanDir, "partial.bin"), Buffer.alloc(64 * 1024, 0x41));
  await utimes(join(orphanDir, "partial.bin"), oldTime, oldTime);
  await utimes(orphanDir, oldTime, oldTime);

  // 2) Fresh incomplete directory (< orphanGraceMs) -> MUST NOT be deleted.
  const freshDir = join(backups, "2026-12-06T00-00-00-000Z-22222222-3333-4444-5555-666666666666");
  await mkdir(freshDir, { recursive: true });
  await writeFile(join(freshDir, "writing.bin"), Buffer.alloc(1024, 0x42));

  // 3) Directory whose top-level mtime is old (>3h) but depth-2 users/<dataKey>/clew.sqlite was JUST written -> MUST NOT be deleted!
  const nestedActiveDir = join(backups, "2026-12-06T00-00-01-000Z-33333333-4444-5555-6666-777777777777");
  const nestedUserDir = join(nestedActiveDir, "users", "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee");
  await mkdir(nestedUserDir, { recursive: true });
  await writeFile(join(nestedUserDir, "clew.sqlite"), Buffer.alloc(1024, 0x43));
  await utimes(join(nestedActiveDir, "users"), oldTime, oldTime);
  await utimes(nestedActiveDir, oldTime, oldTime);

  // Simulate filesystem that stays below minFreeBytes ONLY while orphanDir still exists!
  let statfsCalls = 0;
  const result = await onlineBackupWebsite(data, backups, "sha-orphan-precheck", {
    minFreeBytes: 2 * 1024 * 1024 * 1024,
    statfsImpl: async () => {
      statfsCalls += 1;
      const stillExists = await stat(orphanDir).then(() => true, () => false);
      const availBytes = stillExists ? 512 * 1024 * 1024 : 5 * 1024 * 1024 * 1024;
      return { bsize: 4096, bavail: Math.floor(availBytes / 4096) };
    },
  });

  assert.equal(result.mode, "online");
  assert.ok(statfsCalls >= 1, "mocked statfsImpl must actually be invoked");
  assert.equal(await stat(orphanDir).then(() => true, () => false), false, "aged orphan dir must be cleaned BEFORE disk-space check");
  assert.equal(await stat(freshDir).then(() => true, () => false), true, "fresh incomplete dir within grace period must be preserved");
  assert.equal(await stat(nestedActiveDir).then(() => true, () => false), true, "dir with fresh depth-2 users/<dataKey>/clew.sqlite write must be preserved");
  await rm(root, { recursive: true, force: true });
});
