import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { backupWebsite, onlineBackupWebsite, restoreWebsite } from "./website-backup-lib.mjs";
import { createWebsiteServer } from "../apps/api/dist/website/server.js";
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
