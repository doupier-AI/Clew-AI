import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { websiteConfig } from "./website/config.js";
import { createWebsiteServer } from "./website/server.js";
import { acquireServiceLock } from "./service-lock.js";

const config = await websiteConfig();
config.webRoot ??= resolve(dirname(fileURLToPath(import.meta.url)), "../../web/dist");
const lock = await acquireServiceLock(config.dataRoot, { instanceId: randomUUID(), pid: process.pid, runtimeVersion: process.env.CLEW_RELEASE_SHA ?? "development" });
const app = await createWebsiteServer(config).catch(async error => { await lock.release(); throw error; });
process.on("uncaughtExceptionMonitor", (error) => {
  app.healthMonitor.recordEvent({
    category: "uncaught_error",
    code: "uncaught_exception",
    message: error instanceof Error ? error.message : String(error),
  });
});
process.on("unhandledRejection", (reason) => {
  app.healthMonitor.recordEvent({
    category: "uncaught_error",
    code: "unhandled_rejection",
    message: reason instanceof Error ? reason.message : String(reason),
  });
});
await new Promise<void>((resolveListen, reject) => {
  app.server.once("error", reject);
  app.server.listen(config.port, config.host, resolveListen);
}).catch(async error => { await app.close(); await lock.release(); throw error; });
console.log(`Clew website ready at ${config.origin}`);
if (!config.smtp) console.log("Development login emails are stored in the private development-mail directory.");
let closing = false;
async function close() {
  if (closing) return;
  closing = true;
  await app.close(); await lock.release();
}
process.once("SIGINT", () => { void close(); });
process.once("SIGTERM", () => { void close(); });
