import assert from "node:assert/strict";
import test from "node:test";
import { cp, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { websiteWorkspace } from "./start-website.mjs";

function git(cwd, args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "clew-website-launch-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const main = join(root, "main workspace"), worktree = join(root, "review workspace");
  await mkdir(join(main, "scripts"), { recursive: true });
  await mkdir(join(main, "apps/api/dist"), { recursive: true });
  await cp(new URL("./start-website.mjs", import.meta.url), join(main, "scripts/start-website.mjs"));
  await writeFile(join(main, "package.json"), '{"type":"module"}\n');
  await writeFile(join(main, ".gitignore"), ".env.development\n");
  await writeFile(join(main, "apps/api/dist/website-main.js"), 'console.log(JSON.stringify({cwd:process.cwd(),dataRoot:process.env.CLEW_WEBSITE_DATA_DIR,sentinel:process.env.CLEW_LAUNCH_SENTINEL}));\n');
  git(main, ["init"]); git(main, ["add", "."]);
  git(main, ["-c", "user.name=Clew Test", "-c", "user.email=test@example.invalid", "commit", "-m", "launch fixture"]);
  git(main, ["worktree", "add", "--detach", worktree, "HEAD"]);
  await writeFile(join(main, ".env.development"), "CLEW_WEBSITE_DATA_DIR=main-data\nCLEW_LAUNCH_SENTINEL=main\n");
  await writeFile(join(worktree, ".env.development"), "CLEW_WEBSITE_DATA_DIR=review-data\nCLEW_LAUNCH_SENTINEL=review\n");
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("CLEW_") && key !== "NODE_ENV"));
  function run(args = [], overrides = {}) {
    const result = spawnSync(process.execPath, [join(worktree, "scripts/start-website.mjs"), ...args], {
      cwd: root, env: { ...env, ...overrides }, encoding: "utf8", windowsHide: true,
    });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1));
  }
  return { root, main, worktree, run };
}

test("daily startup from a linked worktree selects main code, private config and data", async t => {
  const f = await fixture(t);
  assert.equal(websiteWorkspace(f.worktree), f.main);
  assert.deepEqual(f.run(), { cwd: f.main, dataRoot: join(f.main, "main-data"), sentinel: "main" });
  const explicit = join(f.root, "operator-selected-data");
  assert.equal(f.run([], { CLEW_WEBSITE_DATA_DIR: explicit }).dataRoot, explicit);
});

test("explicit isolated startup and production stay in their own checkout", async t => {
  const f = await fixture(t);
  assert.deepEqual(f.run(["--isolated"]), { cwd: f.worktree, dataRoot: join(f.worktree, "review-data"), sentinel: "review" });
  assert.deepEqual(f.run([], { NODE_ENV: "production" }), { cwd: f.worktree, dataRoot: join(f.worktree, ".clew-website-data", "production") });
  const standalone = join(f.root, "standalone");
  await mkdir(standalone);
  assert.equal(websiteWorkspace(standalone), resolve(standalone));
});

test("launch builds the selected main workspace before loading its website", async t => {
  const f = await fixture(t);
  const npm = join(f.root, "npm-fixture.cjs");
  await writeFile(npm, 'require("node:fs").writeFileSync("build-cwd.txt", process.cwd());\n');
  assert.equal(f.run(["--build"], { npm_execpath: npm }).cwd, f.main);
  const { readFile } = await import("node:fs/promises");
  assert.equal(await readFile(join(f.main, "build-cwd.txt"), "utf8"), f.main);
});
