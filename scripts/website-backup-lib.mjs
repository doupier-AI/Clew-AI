import { cp, mkdir, readdir, readFile, writeFile, rm, stat } from "node:fs/promises";
import { resolve, join, relative, isAbsolute } from "node:path";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { acquireServiceLock } from "../apps/api/dist/service-lock.js";

const OMIT = new Set(["service.lock", "service-lock.sqlite", "service-lock.sqlite-journal", "development-mail", "development-secret"]);
function within(root, target) { const offset = relative(resolve(root), resolve(target)); return offset && !offset.startsWith("..") && !isAbsolute(offset); }
async function validateTree(root) {
  for (const item of await readdir(root, { withFileTypes: true })) {
    if (item.isSymbolicLink()) throw new Error("Backups cannot follow symbolic links");
    if (item.isDirectory()) await validateTree(join(root, item.name));
  }
}
async function checkDatabases(root) {
  const databases = [join(root, "accounts.sqlite")];
  for (const item of await readdir(join(root, "users"), { withFileTypes: true }).catch(error => { if (error.code === "ENOENT") return []; throw error; })) {
    if (item.isDirectory()) databases.push(join(root, "users", item.name, "clew.sqlite"));
  }
  for (const file of databases) {
    const db = new DatabaseSync(file, { readOnly: true });
    try { if (db.prepare("PRAGMA quick_check").get()?.quick_check !== "ok" || db.prepare("PRAGMA foreign_key_check").all().length) throw new Error("Backup database integrity check failed"); }
    finally { db.close(); }
  }
}
async function copyContents(source, target, omit = OMIT) {
  await mkdir(target, { recursive: true, mode: 0o700 });
  for (const item of await readdir(source)) if (!omit.has(item)) await cp(join(source, item), join(target, item), { recursive: true, errorOnExist: true, force: false, preserveTimestamps: true });
}
export async function backupWebsite(source, backupRoot, release = "development") {
  source = resolve(source); backupRoot = resolve(backupRoot);
  if (source === backupRoot || within(source, backupRoot)) throw new Error("Backup directory must be outside the live data directory");
  await stat(join(source, "accounts.sqlite"));
  const lock = await acquireServiceLock(source, { instanceId: randomUUID(), pid: process.pid, runtimeVersion: "backup" });
  const name = new Date().toISOString().replace(/[:.]/g, "-") + "-" + randomUUID();
  const target = join(backupRoot, name);
  const started = Date.now();
  try {
    await validateTree(source); await checkDatabases(source); await mkdir(backupRoot, { recursive: true, mode: 0o700 });
    await mkdir(target, { mode: 0o700 });
    await copyContents(source, target);
    await checkDatabases(target);
    await writeFile(join(target, "backup.json"), JSON.stringify({ version: 1, complete: true, createdAt: new Date().toISOString(), release, durationMs: Date.now() - started }), { mode: 0o600 });
    await writeFile(join(backupRoot, "last-success.json"), JSON.stringify({ name, createdAt: new Date().toISOString(), release }), { mode: 0o600 });
    // Only prune directories created by this tool, under the checked backup root.
    for (const item of await readdir(backupRoot, { withFileTypes: true })) {
      if (!item.isDirectory() || item.isSymbolicLink() || item.name === name) continue;
      const old = resolve(backupRoot, item.name);
      if (!within(backupRoot, old)) throw new Error("Invalid backup path");
      const metadata = await readFile(join(old, "backup.json"), "utf8").then(JSON.parse, () => undefined);
      if (metadata?.version === 1 && metadata.complete && Date.parse(metadata.createdAt) < Date.now() - 7 * 24 * 60 * 60 * 1000) await rm(old, { recursive: true });
    }
    return { directory: target, durationMs: Date.now() - started };
  } finally { await lock.release(); }
}
export async function restoreWebsite(backup, target, currentPrivacy) {
  backup = resolve(backup); target = resolve(target); currentPrivacy = resolve(currentPrivacy);
  if (backup === target || within(backup, target) || within(target, backup) || within(target, currentPrivacy)) throw new Error("Restore requires separate backup, empty target and current privacy journal");
  const metadata = JSON.parse(await readFile(join(backup, "backup.json"), "utf8"));
  if (metadata.version !== 1 || !metadata.complete) throw new Error("Backup is not complete");
  const entries = await readdir(target).catch(error => { if (error.code === "ENOENT") return []; throw error; });
  if (entries.length) throw new Error("Restore target must be empty; never overwrite live data");
  await validateTree(backup); await checkDatabases(backup);
  await validateTree(currentPrivacy);
  const started = Date.now();
  await copyContents(backup, target, new Set([...OMIT, "backup.json", "privacy"]));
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
