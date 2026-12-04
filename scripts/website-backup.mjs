import { backupWebsite, onlineBackupWebsite, restoreWebsite } from "./website-backup-lib.mjs";
const [command, ...args] = process.argv.slice(2);
if (command === "backup" && args.length === 2) console.log(JSON.stringify(await backupWebsite(args[0], args[1], process.env.CLEW_RELEASE_SHA)));
else if (command === "online-backup" && args.length === 2) console.log(JSON.stringify(await onlineBackupWebsite(args[0], args[1], process.env.CLEW_RELEASE_SHA)));
else if (command === "restore" && args.length === 3) console.log(JSON.stringify(await restoreWebsite(args[0], args[1], args[2])));
else { console.error("Usage: website-backup.mjs backup <stopped-data-dir> <backup-root> | online-backup <live-data-dir> <backup-root> | restore <backup-dir> <empty-target-dir> <current-privacy-dir>"); process.exitCode = 2; }
