import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const bash = process.platform === "win32" ? "C:/Program Files/Git/bin/bash.exe" : "/bin/bash";
const digest = `registry.example/clew@sha256:${"a".repeat(64)}`;

test("maintenance scripts keep the app stopped between backup and release and recover only before migration", { skip: !existsSync(bash) }, async t => {
  const root = await mkdtemp(join(tmpdir(), "clew-deploy-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await cp(resolve("deploy"), join(root, "deploy"), { recursive: true });
  const bin = join(root, "bin");
  await mkdir(bin);
  await writeFile(join(bin, "docker"), `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$CLEW_TEST_EVENTS"
case "$*" in
  *' ps '*) echo app-container;;
  inspect*) echo previous-image;;
  *' run '*) [[ "$CLEW_TEST_FAIL" != backup ]] || exit 1;;
  *' up '*) [[ "$CLEW_TEST_FAIL" != release ]] || exit 1;;
esac
exit 0
`, { mode: 0o700 });
  // Exercise the lock-denied path without claiming to test Linux flock on Windows.
  await writeFile(join(bin, "flock"), '#!/usr/bin/env bash\n[[ "$CLEW_TEST_FAIL" != locked ]]\n', { mode: 0o700 });
  await writeFile(join(bin, "install"), '#!/usr/bin/env bash\nmkdir -p "${@: -1}"\n', { mode: 0o700 });
  const events = join(root, "events");
  async function run(script, fail = "") {
    await writeFile(events, "");
    const result = spawnSync(bash, ["--noprofile", "--norc", "-c", 'export PATH="$CLEW_TEST_BIN:$PATH"; bash "$1" "$2"', "test", `deploy/${script}.sh`, ...(script === "release" ? [digest] : [])], {
      cwd: root, encoding: "utf8", env: { ...process.env, CLEW_TEST_BIN: bin.replaceAll("\\", "/").replace(/^([A-Z]):/i, (_, drive) => `/${drive.toLowerCase()}`), CLEW_TEST_EVENTS: events.replaceAll("\\", "/"),
        CLEW_BACKUP_PATH: join(root, "backups").replaceAll("\\", "/"), CLEW_TEST_FAIL: fail },
    });
    return { ...result, events: (await readFile(events, "utf8")).trim().split("\n").filter(Boolean) };
  }
  const success = await run("release");
  assert.equal(success.status, 0, success.stderr);
  assert.equal(success.events.filter(line => line.startsWith("stop ")).length, 1);
  assert.ok(success.events.findIndex(line => line.startsWith("stop ")) < success.events.findIndex(line => line.includes(" run ")));
  assert.ok(success.events.findIndex(line => line.includes(" run ")) < success.events.findIndex(line => line.includes(" up ")));
  assert.equal(success.events.some(line => line.includes(" start ")), false);
  const backupFailure = await run("release", "backup");
  assert.equal(backupFailure.status, 1);
  assert.equal(backupFailure.events.some(line => line.includes(" up ")), false);
  assert.ok(backupFailure.events.at(-1).endsWith("start app"));
  const releaseFailure = await run("release", "release");
  assert.equal(releaseFailure.status, 1);
  assert.equal(releaseFailure.events.some(line => line.includes(" start ")), false, "never reopen migrated data with the old image");
  const backup = await run("backup");
  assert.equal(backup.status, 0, backup.stderr);
  assert.ok(backup.events.at(-1).endsWith("start app"));
  const locked = await run("release", "locked");
  assert.equal(locked.status, 1);
  assert.deepEqual(locked.events, []);
});
