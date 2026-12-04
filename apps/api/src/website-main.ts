import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { sanitizeSensitiveText } from "@clew/model-gateway";
import { websiteConfig } from "./website/config.js";
import { createWebsiteServer } from "./website/server.js";
import { acquireServiceLock } from "./service-lock.js";

const config = await websiteConfig();
config.webRoot ??= resolve(dirname(fileURLToPath(import.meta.url)), "../../web/dist");
const lock = await acquireServiceLock(config.dataRoot, { instanceId: randomUUID(), pid: process.pid, runtimeVersion: process.env.CLEW_RELEASE_SHA ?? "development" });
const app = await createWebsiteServer(config).catch(async error => { await lock.release(); throw error; });
// 使用 uncaughtExceptionMonitor 只读观测（含 Node 24 默认抛出的 unhandledRejection），
// 绝不注册 unhandledRejection 监听器吞掉崩溃退出，确保容器由 Docker 干净重启自愈。
process.on("uncaughtExceptionMonitor", (error, origin) => {
  const safeName = error instanceof Error && /^[A-Za-z0-9_]{1,48}$/.test(error.name) ? error.name : "Error";
  console.error("Clew website fatal error", {
    origin,
    name: safeName,
    message: sanitizeSensitiveText(error, 200),
  });
  app.healthMonitor.recordEvent({
    category: "uncaught_error",
    code: origin === "unhandledRejection" ? "unhandled_rejection" : "uncaught_exception",
    message: `Fatal ${safeName}`,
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
