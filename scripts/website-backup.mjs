import { backupWebsite, compactUsageAudit, onlineBackupWebsite, restoreWebsite } from "./website-backup-lib.mjs";
const [command, ...args] = process.argv.slice(2);
try {
  if (command === "backup" && args.length === 2) console.log(JSON.stringify(await backupWebsite(args[0], args[1], process.env.CLEW_RELEASE_SHA)));
  else if (command === "online-backup" && args.length === 2) console.log(JSON.stringify(await onlineBackupWebsite(args[0], args[1], process.env.CLEW_RELEASE_SHA)));
  else if (command === "restore" && args.length === 3) console.log(JSON.stringify(await restoreWebsite(args[0], args[1], args[2])));
  else if (command === "compact-usage-audit" && args.length === 1) console.log(JSON.stringify(await compactUsageAudit(args[0])));
  else { console.error("Usage: website-backup.mjs backup <stopped-data-dir> <backup-root> | online-backup <live-data-dir> <backup-root> | restore <backup-dir> <empty-target-dir> <current-privacy-dir> | compact-usage-audit <stopped-data-dir>"); process.exitCode = 2; }
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`[clew-backup] ${new Date().toISOString()} ERROR (${command ?? "unknown"}): ${message}`);
  process.exitCode = 1;
}
