import { cp, lstat, mkdir, readdir, readFile, rename, rm, stat, statfs, writeFile } from "node:fs/promises";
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

export const DEFAULT_BACKUP_KEEP = 28;
export const DEFAULT_BACKUP_RETENTION_DAYS = 7;
export const DEFAULT_ORPHAN_GRACE_MS = 60 * 60 * 1000;
export const DEFAULT_MIN_FREE_BYTES = 2 * 1024 * 1024 * 1024;
export const DEFAULT_SIZE_MULTIPLIER = 3;

const BACKUP_DIR_NAME_RE =
  /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isBackupDirectoryName(name) {
  return typeof name === "string" && BACKUP_DIR_NAME_RE.test(name);
}

function parseBackupNameTimestamp(name) {
  const match = typeof name === "string" ? BACKUP_DIR_NAME_RE.exec(name) : null;
  if (!match) return null;
  const iso = `${match[1]}T${match[2]}:${match[3]}:${match[4]}.${match[5]}Z`;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : null;
}

function parsePositiveInt(raw, fallback) {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : fallback;
}

function parsePositiveNumber(raw, fallback) {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseNonNegativeInt(raw, fallback) {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

function formatMiB(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function within(root, target) {
  const offset = relative(resolve(root), resolve(target));
  return Boolean(offset && !offset.startsWith("..") && !isAbsolute(offset));
}

function isTransientBackupFile(name) {
  return name.startsWith("backup-status.json.tmp");
}

function isSqliteArtifact(name) {
  return /\.(?:sqlite|sqlite-wal|sqlite-shm|sqlite-journal)$/i.test(name);
}

function isEnospcError(error) {
  if (!error) return false;
  if (error.code === "ENOSPC") return true;
  const message = error instanceof Error ? error.message : String(error);
  return /\bENOSPC\b|no space left on device|database or disk is full/i.test(message);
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

async function directorySizeBytes(root) {
  let total = 0;
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") return 0;
    throw error;
  }
  for (const item of entries) {
    if (item.isSymbolicLink()) continue;
    const fullPath = join(root, item.name);
    if (item.isDirectory()) {
      total += await directorySizeBytes(fullPath);
    } else if (item.isFile()) {
      const info = await lstat(fullPath).catch(() => undefined);
      if (info && info.isFile() && Number.isFinite(info.size)) {
        total += info.size;
      }
    }
  }
  return total;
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

async function readJsonSafe(filePath) {
  try {
    return JSON.parse(await readFile(filePath, "utf8"));
  } catch {
    return undefined;
  }
}

async function readExistingBackupStatus(source) {
  const parsed = await readJsonSafe(join(source, "backup-status.json"));
  return parsed && typeof parsed === "object" ? parsed : undefined;
}

async function writeBackupStatus(source, status) {
  const statusPath = join(source, "backup-status.json");
  const payload = {
    version: 1,
    mode: status.mode,
    name: status.name ?? "",
    createdAt: status.createdAt,
    durationMs: status.durationMs ?? 0,
    ok: status.ok !== false,
    release: status.release,
    databaseCount: status.databaseCount ?? 0,
    ...(typeof status.sizeBytes === "number" && Number.isFinite(status.sizeBytes) ? { sizeBytes: status.sizeBytes } : {}),
    ...(status.skipped === true ? { skipped: true } : {}),
    ...(typeof status.errorCode === "string" && status.errorCode ? { errorCode: status.errorCode } : {}),
    ...(typeof status.error === "string" && status.error ? { error: status.error } : {}),
    ...(typeof status.availableBytes === "number" && Number.isFinite(status.availableBytes) ? { availableBytes: status.availableBytes } : {}),
    ...(typeof status.requiredBytes === "number" && Number.isFinite(status.requiredBytes) ? { requiredBytes: status.requiredBytes } : {}),
    ...(typeof status.lastSuccessName === "string" && status.lastSuccessName ? { lastSuccessName: status.lastSuccessName } : {}),
    ...(typeof status.lastSuccessAt === "string" && status.lastSuccessAt ? { lastSuccessAt: status.lastSuccessAt } : {}),
  };
  await writeJsonAtomic(statusPath, payload);
}

async function recordBackupFailureStatus(source, { mode, release, durationMs, skipped = false, errorCode, error, availableBytes, requiredBytes, nowMs = Date.now() }) {
  try {
    const prev = await readExistingBackupStatus(source);
    const lastSuccessName = prev?.ok === true && typeof prev.name === "string"
      ? prev.name
      : typeof prev?.lastSuccessName === "string"
        ? prev.lastSuccessName
        : undefined;
    const lastSuccessAt = prev?.ok === true && typeof prev.createdAt === "string"
      ? prev.createdAt
      : typeof prev?.lastSuccessAt === "string"
        ? prev.lastSuccessAt
        : undefined;
    await writeBackupStatus(source, {
      mode,
      name: "",
      createdAt: new Date(nowMs).toISOString(),
      durationMs,
      ok: false,
      release,
      databaseCount: 0,
      skipped,
      errorCode,
      error,
      availableBytes,
      requiredBytes,
      lastSuccessName,
      lastSuccessAt,
    });
  } catch {
    // Never mask primary backup error if disk is completely full when writing backup-status.json.
  }
}

async function findExistingStatfsTarget(targetPath) {
  let current = resolve(targetPath);
  for (;;) {
    try {
      await stat(current);
      return current;
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
      const parent = dirname(current);
      if (parent === current) return current;
      current = parent;
    }
  }
}

async function resolvePreviousBackupSizeBytes(backupRoot) {
  try {
    const raw = await readFile(join(backupRoot, "last-success.json"), "utf8");
    const parsed = JSON.parse(raw);
    if (typeof parsed?.sizeBytes === "number" && Number.isFinite(parsed.sizeBytes) && parsed.sizeBytes > 0) {
      return parsed.sizeBytes;
    }
    if (typeof parsed?.name === "string" && isBackupDirectoryName(parsed.name)) {
      const candidate = resolve(backupRoot, parsed.name);
      if (within(backupRoot, candidate)) {
        const info = await lstat(candidate).catch(() => undefined);
        if (info && info.isDirectory() && !info.isSymbolicLink()) {
          const meta = await readJsonSafe(join(candidate, "backup.json"));
          if (typeof meta?.sizeBytes === "number" && Number.isFinite(meta.sizeBytes) && meta.sizeBytes > 0) {
            return meta.sizeBytes;
          }
          const measured = await directorySizeBytes(candidate);
          if (measured > 0) return measured;
        }
      }
    }
  } catch {
    // Fall back to scanning backupRoot for the latest complete tool backup.
  }

  let entries;
  try {
    entries = await readdir(backupRoot, { withFileTypes: true });
  } catch {
    return 0;
  }
  const complete = [];
  for (const item of entries) {
    if (!item.isDirectory() || item.isSymbolicLink() || !isBackupDirectoryName(item.name)) continue;
    const candidate = resolve(backupRoot, item.name);
    if (!within(backupRoot, candidate)) continue;
    const meta = await readJsonSafe(join(candidate, "backup.json"));
    if (meta?.version !== 1 || meta?.complete !== true) continue;
    const createdMs = Date.parse(meta.createdAt);
    const ts = Number.isFinite(createdMs) ? createdMs : (parseBackupNameTimestamp(item.name) ?? 0);
    complete.push({ candidate, ts, sizeBytes: meta.sizeBytes });
  }
  complete.sort((a, b) => b.ts - a.ts);
  const latest = complete[0];
  if (!latest) return 0;
  if (typeof latest.sizeBytes === "number" && Number.isFinite(latest.sizeBytes) && latest.sizeBytes > 0) {
    return latest.sizeBytes;
  }
  return await directorySizeBytes(latest.candidate).catch(() => 0);
}

export async function checkBackupDiskSpace(backupRoot, options = {}) {
  const minFreeBytes = parseNonNegativeInt(
    options.minFreeBytes ?? process.env.CLEW_BACKUP_MIN_FREE_BYTES,
    DEFAULT_MIN_FREE_BYTES,
  );
  const sizeMultiplier = parsePositiveNumber(
    options.sizeMultiplier ?? process.env.CLEW_BACKUP_SIZE_MULTIPLIER,
    DEFAULT_SIZE_MULTIPLIER,
  );
  const previousBackupBytes = typeof options.previousBackupBytes === "number" && Number.isFinite(options.previousBackupBytes) && options.previousBackupBytes >= 0
    ? options.previousBackupBytes
    : await resolvePreviousBackupSizeBytes(backupRoot);
  const requiredBytes = Math.max(minFreeBytes, Math.ceil(previousBackupBytes * sizeMultiplier));

  const statfsFn = options.statfsImpl ?? statfs;
  const probePath = options.statfsImpl ? backupRoot : await findExistingStatfsTarget(backupRoot);
  const fsStats = await statfsFn(probePath);
  const bsize = Number(fsStats.bsize);
  const bavail = Number(fsStats.bavail);
  const availableBytes = bsize * bavail;

  if (!Number.isFinite(availableBytes) || availableBytes < 0) {
    return { ok: true, availableBytes: null, requiredBytes, minFreeBytes, previousBackupBytes, sizeMultiplier };
  }

  if (availableBytes < requiredBytes) {
    const reason = `Insufficient disk space for backup: available ${formatMiB(availableBytes)} < required ${formatMiB(requiredBytes)} (floor ${formatMiB(minFreeBytes)}, last backup ${formatMiB(previousBackupBytes)} x ${sizeMultiplier})`;
    return { ok: false, availableBytes, requiredBytes, minFreeBytes, previousBackupBytes, sizeMultiplier, reason };
  }
  return { ok: true, availableBytes, requiredBytes, minFreeBytes, previousBackupBytes, sizeMultiplier };
}

async function latestDirectoryActivityMs(dirPath, dirStat) {
  let latest = dirStat.mtimeMs;
  const entries = await readdir(dirPath, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const childStat = await lstat(join(dirPath, entry.name)).catch(() => undefined);
    if (childStat && childStat.mtimeMs > latest) {
      latest = childStat.mtimeMs;
    }
  }
  return latest;
}

export async function pruneOldBackups(backupRoot, currentName, options = {}) {
  backupRoot = resolve(backupRoot);
  const nowMs = typeof options.nowMs === "number" && Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const keepCount = Math.max(
    1,
    parsePositiveInt(options.keepCount ?? process.env.CLEW_BACKUP_KEEP, DEFAULT_BACKUP_KEEP),
  );
  const retentionMs = typeof options.retentionMs === "number" && Number.isFinite(options.retentionMs) && options.retentionMs > 0
    ? options.retentionMs
    : parsePositiveNumber(options.retentionDays ?? process.env.CLEW_BACKUP_RETENTION_DAYS, DEFAULT_BACKUP_RETENTION_DAYS) * 24 * 60 * 60 * 1000;
  const orphanGraceMs = parseNonNegativeInt(
    options.orphanGraceMs ?? process.env.CLEW_BACKUP_ORPHAN_GRACE_MS,
    DEFAULT_ORPHAN_GRACE_MS,
  );
  const logError = options.onError ?? ((msg) => console.error(msg));

  const completeBackups = [];
  const orphanBackups = [];

  for (const item of await readdir(backupRoot, { withFileTypes: true })) {
    if (!item.isDirectory() || item.isSymbolicLink()) continue;
    if (!isBackupDirectoryName(item.name)) continue;

    const candidate = resolve(backupRoot, item.name);
    if (!within(backupRoot, candidate)) continue;

    const dirStat = await lstat(candidate).catch(() => undefined);
    if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) continue;

    const metadata = await readJsonSafe(join(candidate, "backup.json"));
    const isComplete = metadata && typeof metadata === "object" && metadata.version === 1 && metadata.complete === true;
    if (isComplete) {
      const parsedCreated = typeof metadata.createdAt === "string" ? Date.parse(metadata.createdAt) : Number.NaN;
      const createdMs = Number.isFinite(parsedCreated)
        ? parsedCreated
        : (parseBackupNameTimestamp(item.name) ?? dirStat.mtimeMs);
      completeBackups.push({ name: item.name, path: candidate, createdMs });
    } else {
      if (item.name === currentName) continue;
      const lastActivityMs = await latestDirectoryActivityMs(candidate, dirStat);
      orphanBackups.push({ name: item.name, path: candidate, lastActivityMs });
    }
  }

  // Sort complete backups newest first (tie-break by name descending).
  completeBackups.sort((a, b) => (b.createdMs - a.createdMs) || b.name.localeCompare(a.name));

  const removedComplete = [];
  const removedOrphans = [];
  const failedRemovals = [];

  // Always retain at least index 0 (newest complete backup) AND currentName.
  const cutoffMs = nowMs - retentionMs;
  for (let index = 0; index < completeBackups.length; index += 1) {
    const entry = completeBackups[index];
    if (index === 0 || entry.name === currentName) continue;
    const exceedsCount = index >= keepCount;
    const exceedsAge = entry.createdMs < cutoffMs;
    if (!exceedsCount && !exceedsAge) continue;
    try {
      await rm(entry.path, { recursive: true, force: true });
      removedComplete.push(entry.name);
    } catch (error) {
      failedRemovals.push(entry.name);
      logError(`[clew-backup] Failed to prune old backup ${entry.name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // Clean up incomplete / orphan backup directories once past the safety grace period.
  for (const orphan of orphanBackups) {
    if (nowMs - orphan.lastActivityMs < orphanGraceMs) continue;
    try {
      await rm(orphan.path, { recursive: true, force: true });
      removedOrphans.push(orphan.name);
    } catch (error) {
      failedRemovals.push(orphan.name);
      logError(`[clew-backup] Failed to prune orphan backup ${orphan.name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  return {
    keptComplete: completeBackups.length - removedComplete.length,
    removedComplete,
    removedOrphans,
    failedRemovals,
  };
}

function assertSeparatePaths(source, backupRoot) {
  if (source === backupRoot || within(source, backupRoot) || within(backupRoot, source)) {
    throw new Error("Backup directory must be outside the live data directory");
  }
}

export async function backupWebsite(source, backupRoot, release = "development", options = {}) {
  source = resolve(source);
  backupRoot = resolve(backupRoot);
  assertSeparatePaths(source, backupRoot);
  await stat(join(source, "accounts.sqlite"));

  const started = typeof options.nowMs === "number" ? options.nowMs : Date.now();
  const spaceCheck = await checkBackupDiskSpace(backupRoot, options);
  if (!spaceCheck.ok) {
    const durationMs = Math.max(0, (typeof options.nowMs === "number" ? options.nowMs : Date.now()) - started);
    await recordBackupFailureStatus(source, {
      mode: "offline",
      release,
      durationMs,
      skipped: true,
      errorCode: "insufficient_disk_space",
      error: spaceCheck.reason,
      availableBytes: spaceCheck.availableBytes,
      requiredBytes: spaceCheck.requiredBytes,
      nowMs: options.nowMs,
    });
    console.error(`[clew-backup] ${new Date().toISOString()} SKIPPED (offline): ${spaceCheck.reason}`);
    const err = new Error(spaceCheck.reason);
    err.code = "BACKUP_INSUFFICIENT_SPACE";
    throw err;
  }

  const lock = await acquireServiceLock(source, { instanceId: randomUUID(), pid: process.pid, runtimeVersion: "backup" });
  const name = new Date(started).toISOString().replace(/[:.]/g, "-") + "-" + randomUUID();
  const target = join(backupRoot, name);
  let committed = false;
  try {
    await validateTree(source);
    await checkDatabases(source);
    await mkdir(backupRoot, { recursive: true, mode: 0o700 });
    await mkdir(target, { mode: 0o700 });
    await copyContents(source, target);
    const databaseCount = await checkDatabases(target);
    const sizeBytes = await directorySizeBytes(target);
    const createdAt = new Date().toISOString();
    const durationMs = Math.max(0, Date.now() - started);
    await writeJsonAtomic(join(target, "backup.json"), { version: 1, mode: "offline", complete: true, createdAt, release, durationMs, databaseCount, sizeBytes });
    await writeBackupStatus(source, { mode: "offline", name, createdAt, durationMs, ok: true, release, databaseCount, sizeBytes });
    await writeJsonAtomic(join(backupRoot, "last-success.json"), { name, mode: "offline", createdAt, release, durationMs, sizeBytes });
    committed = true;
    try {
      await pruneOldBackups(backupRoot, name, options);
    } catch (pruneError) {
      console.error(`[clew-backup] ${new Date().toISOString()} WARN prune failed after committed offline backup ${name}: ${pruneError instanceof Error ? pruneError.message : String(pruneError)}`);
    }
    return { directory: target, durationMs, mode: "offline", databaseCount, sizeBytes };
  } catch (error) {
    if (!committed) {
      await rm(target, { recursive: true, force: true }).catch(() => undefined);
      const durationMs = Math.max(0, Date.now() - started);
      const errorCode = isEnospcError(error) ? "enospc" : (typeof error?.code === "string" ? error.code : "backup_failed");
      const message = error instanceof Error ? error.message : String(error);
      await recordBackupFailureStatus(source, {
        mode: "offline",
        release,
        durationMs,
        skipped: false,
        errorCode,
        error: message,
      });
      console.error(`[clew-backup] ${new Date().toISOString()} FAILED (offline, ${errorCode}): ${message}`);
    }
    throw error;
  } finally {
    await lock.release();
  }
}

export async function onlineBackupWebsite(source, backupRoot, release = "development", options = {}) {
  source = resolve(source);
  backupRoot = resolve(backupRoot);
  assertSeparatePaths(source, backupRoot);
  await stat(join(source, "accounts.sqlite"));

  const started = typeof options.nowMs === "number" ? options.nowMs : Date.now();
  const spaceCheck = await checkBackupDiskSpace(backupRoot, options);
  if (!spaceCheck.ok) {
    const durationMs = Math.max(0, (typeof options.nowMs === "number" ? options.nowMs : Date.now()) - started);
    await recordBackupFailureStatus(source, {
      mode: "online",
      release,
      durationMs,
      skipped: true,
      errorCode: "insufficient_disk_space",
      error: spaceCheck.reason,
      availableBytes: spaceCheck.availableBytes,
      requiredBytes: spaceCheck.requiredBytes,
      nowMs: options.nowMs,
    });
    console.error(`[clew-backup] ${new Date().toISOString()} SKIPPED (online): ${spaceCheck.reason}`);
    const err = new Error(spaceCheck.reason);
    err.code = "BACKUP_INSUFFICIENT_SPACE";
    throw err;
  }

  const name = new Date(started).toISOString().replace(/[:.]/g, "-") + "-" + randomUUID();
  const target = join(backupRoot, name);
  let committed = false;
  try {
    await validateTree(source, { allowMissing: true });
    await mkdir(backupRoot, { recursive: true, mode: 0o700 });
    await mkdir(target, { mode: 0o700 });
    if (options.beforeCopyHook) {
      await options.beforeCopyHook(target);
    }
    await copyNonSqliteTree(source, target, OMIT);
    const databases = await listDatabaseFiles(source);
    let databaseCount = 0;
    for (const dbFile of databases) {
      const copied = await backupSingleDatabase(dbFile.fullPath, join(target, dbFile.relativePath), { optional: dbFile.optional });
      if (copied) databaseCount += 1;
    }
    await checkDatabases(target);
    const sizeBytes = await directorySizeBytes(target);
    const createdAt = new Date().toISOString();
    const durationMs = Math.max(0, Date.now() - started);
    await writeJsonAtomic(join(target, "backup.json"), { version: 1, mode: "online", complete: true, createdAt, release, durationMs, databaseCount, sizeBytes });
    await writeBackupStatus(source, { mode: "online", name, createdAt, durationMs, ok: true, release, databaseCount, sizeBytes });
    await writeJsonAtomic(join(backupRoot, "last-success.json"), { name, mode: "online", createdAt, release, durationMs, sizeBytes });
    committed = true;
    try {
      await pruneOldBackups(backupRoot, name, options);
    } catch (pruneError) {
      console.error(`[clew-backup] ${new Date().toISOString()} WARN prune failed after committed online backup ${name}: ${pruneError instanceof Error ? pruneError.message : String(pruneError)}`);
    }
    return { directory: target, durationMs, mode: "online", databaseCount, sizeBytes };
  } catch (error) {
    if (!committed) {
      await rm(target, { recursive: true, force: true }).catch(() => undefined);
      const durationMs = Math.max(0, Date.now() - started);
      const errorCode = isEnospcError(error) ? "enospc" : (typeof error?.code === "string" ? error.code : "backup_failed");
      const message = error instanceof Error ? error.message : String(error);
      await recordBackupFailureStatus(source, {
        mode: "online",
        release,
        durationMs,
        skipped: false,
        errorCode,
        error: message,
      });
      console.error(`[clew-backup] ${new Date().toISOString()} FAILED (online, ${errorCode}): ${message}`);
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
