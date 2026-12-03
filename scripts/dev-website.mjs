import { spawn, spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { loadEnvFile } from "node:process";

const root = resolve(import.meta.dirname, "..");
try { loadEnvFile(resolve(root, ".env.development")); } catch (error) { if (error.code !== "ENOENT") throw error; }
const node = process.execPath;
const tsc = resolve(root, "node_modules/typescript/bin/tsc");
const initial = spawnSync(node, [tsc, "-b", "packages/model-gateway", "apps/api"], { cwd: root, stdio: "inherit", windowsHide: true });
if (initial.status !== 0) process.exit(initial.status ?? 1);
const env = { ...process.env, NODE_ENV: "development", CLEW_PORT: process.env.CLEW_PORT ?? "43111",
  CLEW_PUBLIC_ORIGIN: "http://127.0.0.1:5173", CLEW_BIND_HOST: "127.0.0.1",
  CLEW_WEBSITE_DATA_DIR: process.env.CLEW_WEBSITE_DATA_DIR ?? resolve(root, ".clew-website-data/development") };
env.CLEW_API_ORIGIN = `http://127.0.0.1:${env.CLEW_PORT}`;
const children = [
  spawn(node, [tsc, "-b", "packages/model-gateway", "apps/api", "--watch", "--preserveWatchOutput"], { cwd: root, env, stdio: "inherit", windowsHide: true }),
  spawn(node, ["--env-file-if-exists=.env.development", "--watch", "apps/api/dist/website-main.js"], { cwd: root, env, stdio: "inherit", windowsHide: true }),
  spawn(node, [resolve(root, "node_modules/vite/bin/vite.js"), "--host", "127.0.0.1", "--port", "5173", "--strictPort"], { cwd: resolve(root, "apps/web"), env, stdio: "inherit", windowsHide: true }),
];
let stopping = false;
function stop() { if (stopping) return; stopping = true; for (const child of children) child.kill("SIGTERM"); }
for (const child of children) { child.on("error", stop); child.on("exit", stop); }
process.once("SIGINT", stop); process.once("SIGTERM", stop);
