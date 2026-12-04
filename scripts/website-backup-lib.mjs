import { cp, mkdir, readdir, readFile, rename, writeFile, rm, stat } from "node:fs/promises";
import { resolve, join, relative, isAbsolute, dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { DatabaseSync, backup } from "node:sqlite";
import { acquireServiceLock } from "../apps/api/dist/service-lock.js";

const OMIT = new Set([
  "service.lock",
  "service-lock.sqlite",
  "service-lock.sqlite-journal",
  "development-mail",
  "development-secret",
  "backup-status.json",
]);
const CENTRAL_DATABASES = ["accounts.sqlite", "usage-audit.sqlite", "admin-telemetry.sqlite"];
const BACKUP_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

function within(root, target) {
  const offset = relative(resolve(root), resolve(target));
  return offset && !offset.startsWith("..") && !isAbsolute(offset);
}

function isTransientBackupFile(name) {
  return name.startsWith("backup-status.json.tmp");
}

function isSqliteArtifact(name) {
  return /\.(?:sqlite|sqlite-wal|sqlite-shm|sqlite-journal)$/i.test(name);
}

async function validateTree(root, { allowMissing = false } = {}) {
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (error) {
    if (allowMissing && error?.code === "ENOENT") return;
    throw error;
  }
  for (const item of entries) {
    if (item.isSymbolicLink()) throw new Error("Backups cannot follow symbolic links");
    if (item.isDirectory()) {
      await validateTree(join(root, item.name), { allowMissing: allowMissing || item.name === "users" });
    }
  }
}

async function listDatabaseFiles(root) {
  const databases = [{ relativePath: "accounts.sqlite", fullPath: join(root, "accounts.sqlite"), optional: false }];
  for (const fileName of CENTRAL_DATABASES.slice(1)) {
    const fullPath = join(root, fileName);
    const exists = await stat(fullPath).then(info => info.isFile(), error => {
      if (error?.code === "ENOENT") return false;
      throw error;
    });
    if (exists) databases.push({ relativePath: fileName, fullPath, optional: true });
  }
  const usersDir = join(root, "users");
  const userDirs = await readdir(usersDir, { withFileTypes: true }).catch(error => {
    if (error?.code === "ENOENT") return [];
    throw error;
  });
  for (const item of userDirs) {
    if (!item.isDirectory()) continue;
    const userDir = join(usersDir, item.name);
    const entries = await readdir(userDir, { withFileTypes: true }).catch(error => {
      if (error?.code === "ENOENT") return [];
      throw error;
    });
    for (const entry of entries) {
      if (entry.isFile() && entry.name.endsWith(".sqlite")) {
        databases.push({
          relativePath: join("users", item.name, entry.name),
          fullPath: join(userDir, entry.name),
          optional: true,
        });
      }
    }
  }
  return databases;
}

async function checkDatabases(root) {
  const databases = await listDatabaseFiles(root);
  for (const { fullPath } of databases) {
    const db = new DatabaseSync(fullPath, { readOnly: true });
    try {
      if (db.prepare("PRAGMA quick_check").get()?.quick_check !== "ok" || db.prepare("PRAGMA foreign_key_check").all().length) {
        throw new Error(`Backup database integrity check failed: ${fullPath}`);
      }
    } finally {
      db.close();
    }
  }
  return databases.length;
}

async function copyContents(source, target, omit = OMIT) {
  await mkdir(target, { recursive: true, mode: 0o700 });
  for (const item of await readdir(source)) {
    if (omit.has(item) || isTransientBackupFile(item)) continue;
    await cp(join(source, item), join(target, item), { recursive: true, errorOnExist: true, force: false, preserveTimestamps: true });
  }
}

async function copyNonSqliteTree(source, target, omit = OMIT, { allowMissing = false, isUsersBranch = false } = {}) {
  await mkdir(target, { recursive: true, mode: 0o700 });
  let entries;
  try {
    entries = await readdir(source, { withFileTypes: true });
  } catch (error) {
    if (allowMissing && error?.code === "ENOENT") return;
    throw error;
  }
  for (const item of entries) {
    if (omit.has(item.name) || isTransientBackupFile(item.name)) continue;
    if (item.isSymbolicLink()) throw new Error("Backups cannot follow symbolic links");
    const srcPath = join(source, item.name);
    const destPath = join(target, item.name);
    if (item.isDirectory()) {
      await copyNonSqliteTree(srcPath, destPath, new Set(), {
        allowMissing: allowMissing || item.name === "users",
        isUsersBranch: isUsersBranch || item.name === "users",
      });
      continue;
    }
    if (item.isFile() && isSqliteArtifact(item.name)) continue;
    try {
      await cp(srcPath, destPath, { errorOnExist: true, force: false, preserveTimestamps: true });
    } catch (error) {
      if ((allowMissing || isUsersBranch) && error?.code === "ENOENT") continue;
      throw error;
    }
  }
}

async function backupSingleDatabase(srcPath, destPath, { optional = false } = {}) {
  await mkdir(dirname(destPath), { recursive: true, mode: 0o700 });
  const maxAttempts = 5;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    let db;
    try {
      await stat(srcPath);
      db = new DatabaseSync(srcPath, { timeout: 5000 });
      db.exec("PRAGMA query_only = ON;");
      await backup(db, destPath, { rate: 100 });
      return true;
    } catch (error) {
      if (optional && error?.code === "ENOENT") {
        await rm(destPath, { force: true }).catch(() => undefined);
        return false;
      }
      const message = error instanceof Error ? error.message : String(error);
      const isBusy = (error?.code === "ERR_SQLITE_ERROR" && /locked|busy/i.test(message)) || error?.code === "SQLITE_BUSY";
      if (isBusy && attempt < maxAttempts) {
        await rm(destPath, { force: true }).catch(() => undefined);
        await delay(attempt * 80);
        continue;
      }
      throw error;
    } finally {
      try {
        db?.close();
      } catch {
        // Ignore close failures on already-aborted handles.
      }
    }
  }
  return false;
}

async function writeJsonAtomic(filePath, payload) {
  const tempPath = `${filePath}.tmp-${process.pid}-${randomUUID()}`;
  try {
    await writeFile(tempPath, JSON.stringify(payload), { mode: 0o600 });
    await rename(tempPath, filePath);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function writeBackupStatus(source, status) {
  const statusPath = join(source, "backup-status.json");
  await writeJsonAtomic(statusPath, {
    version: 1,
    mode: status.mode,
    name: status.name,
    createdAt: status.createdAt,
    durationMs: status.durationMs,
    ok: true,
    release: status.release,
    databaseCount: status.databaseCount,
  });
}

async function pruneOldBackups(backupRoot, currentName) {
  // Only prune directories created by this tool, under the checked backup root.
  for (const item of await readdir(backupRoot, { withFileTypes: true })) {
    if (!item.isDirectory() || item.isSymbolicLink() || item.name === currentName) continue;
    const old = resolve(backupRoot, item.name);
    if (!within(backupRoot, old)) throw new Error("Invalid backup path");
    const metadata = await readFile(join(old, "backup.json"), "utf8").then(JSON.parse, () => undefined);
    if (metadata?.version === 1 && metadata.complete && Date.parse(metadata.createdAt) < Date.now() - BACKUP_RETENTION_MS) {
      await rm(old, { recursive: true });
    }
  }
}

export async function backupWebsite(source, backupRoot, release = "development") {
  source = resolve(source); backupRoot = resolve(backupRoot);
  if (source === backupRoot || within(source, backupRoot)) throw new Error("Backup directory must be outside the live data directory");
  await stat(join(source, "accounts.sqlite"));
  const lock = await acquireServiceLock(source, { instanceId: randomUUID(), pid: process.pid, runtimeVersion: "backup" });
  const name = new Date().toISOString().replace(/[:.]/g, "-") + "-" + randomUUID();
  const target = join(backupRoot, name);
  const started = Date.now();
  let committed = false;
  try {
    await validateTree(source);
    await checkDatabases(source);
    await mkdir(backupRoot, { recursive: true, mode: 0o700 });
    await mkdir(target, { mode: 0o700 });
    await copyContents(source, target);
    const databaseCount = await checkDatabases(target);
    const createdAt = new Date().toISOString();
    const durationMs = Date.now() - started;
    await writeJsonAtomic(join(target, "backup.json"), { version: 1, mode: "offline", complete: true, createdAt, release, durationMs, databaseCount });
    await writeBackupStatus(source, { mode: "offline", name, createdAt, durationMs, release, databaseCount });
    await writeJsonAtomic(join(backupRoot, "last-success.json"), { name, mode: "offline", createdAt, release, durationMs });
    committed = true;
    await pruneOldBackups(backupRoot, name);
    return { directory: target, durationMs, mode: "offline", databaseCount };
  } catch (error) {
    if (!committed) {
      await rm(target, { recursive: true, force: true }).catch(() => undefined);
    }
    throw error;
  } finally {
    await lock.release();
  }
}

export async function onlineBackupWebsite(source, backupRoot, release = "development") {
  source = resolve(source); backupRoot = resolve(backupRoot);
  if (source === backupRoot || within(source, backupRoot)) throw new Error("Backup directory must be outside the live data directory");
  await stat(join(source, "accounts.sqlite"));
  const name = new Date().toISOString().replace(/[:.]/g, "-") + "-" + randomUUID();
  const target = join(backupRoot, name);
  const started = Date.now();
  let committed = false;
  try {
    await validateTree(source, { allowMissing: true });
    await mkdir(backupRoot, { recursive: true, mode: 0o700 });
    await mkdir(target, { mode: 0o700 });
    await copyNonSqliteTree(source, target, OMIT);
    const databases = await listDatabaseFiles(source);
    let databaseCount = 0;
    for (const dbFile of databases) {
      const copied = await backupSingleDatabase(dbFile.fullPath, join(target, dbFile.relativePath), { optional: dbFile.optional });
      if (copied) databaseCount += 1;
    }
    await checkDatabases(target);
    const createdAt = new Date().toISOString();
    const durationMs = Date.now() - started;
    await writeJsonAtomic(join(target, "backup.json"), { version: 1, mode: "online", complete: true, createdAt, release, durationMs, databaseCount });
    await writeBackupStatus(source, { mode: "online", name, createdAt, durationMs, release, databaseCount });
    await writeJsonAtomic(join(backupRoot, "last-success.json"), { name, mode: "online", createdAt, release, durationMs });
    committed = true;
    await pruneOldBackups(backupRoot, name);
    return { directory: target, durationMs, mode: "online", databaseCount };
  } catch (error) {
    if (!committed) {
      await rm(target, { recursive: true, force: true }).catch(() => undefined);
    }
    throw error;
  }
}

export async function restoreWebsite(backupDir, target, currentPrivacy) {
  backupDir = resolve(backupDir); target = resolve(target); currentPrivacy = resolve(currentPrivacy);
  if (backupDir === target || within(backupDir, target) || within(target, backupDir) || within(target, currentPrivacy)) throw new Error("Restore requires separate backup, empty target and current privacy journal");
  const metadata = JSON.parse(await readFile(join(backupDir, "backup.json"), "utf8"));
  if (metadata.version !== 1 || !metadata.complete) throw new Error("Backup is not complete");
  const entries = await readdir(target).catch(error => { if (error.code === "ENOENT") return []; throw error; });
  if (entries.length) throw new Error("Restore target must be empty; never overwrite live data");
  await validateTree(backupDir); await checkDatabases(backupDir);
  await validateTree(currentPrivacy);
  const started = Date.now();
  await copyContents(backupDir, target, new Set([...OMIT, "backup.json", "privacy"]));
  await cp(currentPrivacy, join(target, "privacy"), { recursive: true, errorOnExist: true, force: false });
  // Bound accounts can log in again. Preserve active guests' browser credentials:
  // revoking their only identity would make their restored records inaccessible.
  const database = new DatabaseSync(join(target, "accounts.sqlite"));
  try {
    database.exec(`DELETE FROM "session" WHERE "userId" NOT IN (
      SELECT u.id FROM "user" u JOIN website_accounts a ON a.user_id=u.id WHERE u.emailVerified=0 AND a.status='active'
    ); DELETE FROM "verification";`);
    const config = database.prepare("SELECT value FROM website_settings WHERE key='billing'").get();
    if (config) database.prepare("UPDATE website_settings SET value=? WHERE key='billing'").run(JSON.stringify({ ...JSON.parse(config.value), enabled: false }));
  } finally { database.close(); }
  await checkDatabases(target);
  return { directory: target, release: metadata.release, durationMs: Date.now() - started };
}
