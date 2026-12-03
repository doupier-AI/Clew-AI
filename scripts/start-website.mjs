import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { resolve, join } from "node:path";
import { pathToFileURL } from "node:url";
import { loadEnvFile } from "node:process";

export function websiteWorkspace(root, { isolated = false, production = false } = {}) {
  root = resolve(root);
  if (isolated || production || !existsSync(join(root, ".git"))) return root;
  const result = spawnSync("git", ["-C", root, "worktree", "list", "--porcelain", "-z"], { encoding: "utf8", windowsHide: true });
  const first = result.stdout?.split("\0").find(field => field.startsWith("worktree "));
  if (result.status !== 0 || !first) throw new Error("Cannot locate the main Clew workspace; use dev:website for this worktree or check its Git registration.");
  return resolve(first.slice("worktree ".length));
}

export async function startWebsite(root, { isolated = false, build = false } = {}) {
  const workspace = websiteWorkspace(root, { isolated, production: process.env.NODE_ENV === "production" });
  process.chdir(workspace);
  if (process.env.NODE_ENV !== "production") {
    try { loadEnvFile(join(workspace, ".env.development")); } catch (error) { if (error.code !== "ENOENT") throw error; }
  }
  process.env.CLEW_WEBSITE_DATA_DIR = resolve(workspace, process.env.CLEW_WEBSITE_DATA_DIR
    || `.clew-website-data/${process.env.NODE_ENV === "production" ? "production" : "development"}`);
  console.log(`Clew workspace: ${workspace}`);
  console.log(`Clew website data: ${process.env.CLEW_WEBSITE_DATA_DIR}`);
  if (build) {
    if (!process.env.npm_execpath) throw new Error("Use npm run launch to build and start Clew.");
    const result = spawnSync(process.execPath, [process.env.npm_execpath, "run", "build"], { cwd: workspace, stdio: "inherit", windowsHide: true });
    if (result.error) throw result.error;
    if (result.status !== 0) { process.exitCode = result.status ?? 1; return; }
  }
  await import(pathToFileURL(join(workspace, "apps/api/dist/website-main.js")).href);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  await startWebsite(resolve(import.meta.dirname, ".."), { isolated: process.argv.includes("--isolated"), build: process.argv.includes("--build") });
}
