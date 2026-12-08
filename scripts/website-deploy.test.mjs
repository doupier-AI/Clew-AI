import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const bash = process.platform === "win32" ? "C:/Program Files/Git/bin/bash.exe" : "/bin/bash";
const digest = `registry.example/clew@sha256:${"a".repeat(64)}`;

function toPosixPath(value) {
  return value.replaceAll("\\", "/").replace(/^([A-Z]):/i, (_, drive) => `/${drive.toLowerCase()}`);
}

test("maintenance scripts run online hot backup without stopping app, keep release offline backup, and unify uid 1000", { skip: !existsSync(bash) }, async t => {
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
  await writeFile(join(bin, "id"), '#!/usr/bin/env bash\nif [[ "${CLEW_TEST_UID:-1000}" == "0" ]]; then echo 0; else echo 1000; fi\n', { mode: 0o700 });
  await writeFile(join(bin, "stat"), '#!/usr/bin/env bash\necho "${CLEW_TEST_STAT_OWNER:-0:0}"\n', { mode: 0o700 });
  await writeFile(join(bin, "chown"), '#!/usr/bin/env bash\nprintf "chown %s\\n" "$*" >> "$CLEW_TEST_EVENTS"\n', { mode: 0o700 });

  const events = join(root, "events");
  async function run(script, fail = "", extraEnv = {}) {
    await writeFile(events, "");
    const result = spawnSync(bash, ["--noprofile", "--norc", "-c", 'export PATH="$CLEW_TEST_BIN:$PATH"; bash "$1" "$2"', "test", `deploy/${script}.sh`, ...(script === "release" ? [digest] : [])], {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        CLEW_TEST_BIN: toPosixPath(bin),
        CLEW_TEST_EVENTS: toPosixPath(events),
        CLEW_BACKUP_PATH: toPosixPath(join(root, "backups")),
        CLEW_TEST_FAIL: fail,
        ...extraEnv,
      },
    });
    return { ...result, events: (await readFile(events, "utf8")).trim().split("\n").filter(Boolean) };
  }

  for (const file of ["maintenance.sh", "backup.sh", "release.sh"]) {
    const content = await readFile(join(root, "deploy", file), "utf8");
    assert.equal(/--user\s+0(?:\s|$|:)/.test(content), false, `${file} must never use --user 0`);
  }

  const success = await run("release");
  assert.equal(success.status, 0, success.stderr);
  assert.equal(success.events.filter(line => line.startsWith("stop ")).length, 1);
  const runLine = success.events.find(line => line.includes(" run "));
  assert.ok(runLine && runLine.includes(" run -T ") && runLine.includes("--user 1000:1000") && runLine.includes("scripts/website-backup.mjs backup /data /backups"));
  const upLine = success.events.find(line => line.includes(" up "));
  assert.ok(upLine && !/\s-T(?:\s|$)/.test(upLine), "docker compose up must never pass -T");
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

  const backup = await run("backup", "", { CLEW_TEST_UID: "0", CLEW_TEST_STAT_OWNER: "0:0" });
  assert.equal(backup.status, 0, backup.stderr);
  assert.equal(backup.events.some(line => line.startsWith("stop ") || line.includes(" start ")), false, "hourly backup must not stop or restart app");
  assert.ok(backup.events.some(line => line.startsWith("chown -R 1000:1000 ")), "root runner must normalize legacy root backup dir ownership to 1000:1000");
  const onlineRunLine = backup.events.find(line => line.includes(" run "));
  assert.ok(onlineRunLine && onlineRunLine.includes(" run -T ") && onlineRunLine.includes("--user 1000:1000") && onlineRunLine.includes("scripts/website-backup.mjs online-backup /data /backups"));

  // Once backup dir is already owned by 1000:1000, root runner skips redundant hourly recursive chown -R.
  const backupAlreadyOwned = await run("backup", "", { CLEW_TEST_UID: "0", CLEW_TEST_STAT_OWNER: "1000:1000" });
  assert.equal(backupAlreadyOwned.status, 0, backupAlreadyOwned.stderr);
  assert.equal(backupAlreadyOwned.events.some(line => line.startsWith("chown ")), false, "must skip chown -R when backup dir is already 1000:1000");

  // Also resolve CLEW_BACKUP_PATH from .env.production when shell env CLEW_BACKUP_PATH is unset.
  const envBackupDir = toPosixPath(join(root, "env-backups"));
  await writeFile(join(root, ".env.production"), `CLEW_BACKUP_PATH=${envBackupDir}\n`);
  const backupFromEnvFile = await run("backup", "", { CLEW_BACKUP_PATH: "", CLEW_TEST_UID: "1000" });
  assert.equal(backupFromEnvFile.status, 0, backupFromEnvFile.stderr);
  assert.ok(backupFromEnvFile.events.some(line => line.includes(`-v ${envBackupDir}:/backups`)), "maintenance.sh must read CLEW_BACKUP_PATH from .env.production");

  const locked = await run("release", "locked");
  assert.equal(locked.status, 1);
  assert.deepEqual(locked.events, []);
  const backupLocked = await run("backup", "locked");
  assert.equal(backupLocked.status, 1);
  assert.deepEqual(backupLocked.events, []);
});

test("diagnose.sh is strictly read-only, summarizes system & backup state, and redacts secrets from logs", { skip: !existsSync(bash) }, async t => {
  const root = await mkdtemp(join(tmpdir(), "clew-diagnose-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await cp(resolve("deploy"), join(root, "deploy"), { recursive: true });
  const diagnoseScript = await readFile(join(root, "deploy", "diagnose.sh"), "utf8");
  for (const forbidden of [/\bdocker\s+(?:stop|start|restart|rm|kill)\b/, /\bchown\b/, /\brm\s+-rf\b/, /\bwebsite-backup\.mjs\b/]) {
    assert.equal(forbidden.test(diagnoseScript), false, `diagnose.sh must stay read-only (${forbidden})`);
  }

  const dataDir = join(root, "data");
  const backupDir = join(root, "backups");
  await mkdir(dataDir);
  await mkdir(join(dataDir, "users", "u1"), { recursive: true });
  await writeFile(join(dataDir, "accounts.sqlite"), "accounts-db-placeholder");
  await writeFile(join(dataDir, "usage-audit.sqlite"), "usage-audit-db-placeholder");
  await writeFile(join(dataDir, "usage-audit.sqlite-wal"), "wal-placeholder");
  await writeFile(join(dataDir, "admin-telemetry.sqlite"), "telemetry-db-placeholder");
  await writeFile(join(dataDir, "users", "u1", "clew.sqlite"), "user-db-placeholder");
  await mkdir(backupDir);
  await writeFile(join(dataDir, "backup-status.json"), JSON.stringify({ mode: "online", ok: true, databaseCount: 3 }));
  await writeFile(join(backupDir, "last-success.json"), JSON.stringify({ name: "snap-1", mode: "online" }));
  const oldSnap = "2026-12-01T00-17-00-000Z-11111111-1111-4111-8111-111111111111";
  const newSnap = "2026-12-05T18-17-00-000Z-22222222-2222-4222-8222-222222222222";
  await mkdir(join(backupDir, oldSnap));
  await mkdir(join(backupDir, newSnap));
  await mkdir(join(backupDir, "manual-non-backup-dir"));
  const backupLogFile = join(root, "clew-backup.log");
  await writeFile(backupLogFile, "sample backup log line\n");
  await writeFile(join(root, ".env.production"), `CLEW_DATA_PATH=${toPosixPath(dataDir)}\nCLEW_BACKUP_PATH=${toPosixPath(backupDir)}\nCLEW_WEBSITE_SECRET=super-secret-never-print\n`);

  const bin = join(root, "bin");
  await mkdir(bin);
  const fakeSk = "sk-" + "1234567890abcdef12345678";
  const fakeGemini = "AIza" + "SyTestDiagnoseKey1234567890";
  const fakeTavily = "tvly-" + "dev-9876543210abcdef";
  await writeFile(join(bin, "docker"), `#!/usr/bin/env bash
if [[ "$*" == *" ps "* ]]; then
  if [[ "$*" == *"-q app"* ]]; then echo cid-app;
  elif [[ "$*" == *"-q caddy"* ]]; then echo cid-caddy;
  else echo "NAME STATUS"; fi
elif [[ "$1" == "inspect" ]]; then
  echo "Status=running ExitCode=0 OOMKilled=false RestartCount=1 StartedAt=2026-12-04T00:00:00Z Health=healthy"
elif [[ "$*" == *" logs "* ]]; then
  echo "Authorization: Bearer my-secret-jwt-token"
  echo "Failed upstream header Bearer another-secret-bearer"
  echo "Cookie: theme=dark; clew.session_token=secret-cookie-value; extra=second-cookie-secret"
  echo '{"apiKey": "secret-json-key-val", "ok": true}'
  echo "Upstream key error ${fakeSk} ${fakeGemini} ${fakeTavily} ?key=query-secret-val"
fi
`, { mode: 0o700 });
  await writeFile(join(bin, "free"), '#!/usr/bin/env bash\necho "Mem: 1950 900 400"\n', { mode: 0o700 });
  await writeFile(join(bin, "df"), '#!/usr/bin/env bash\necho "/dev/vda1 40G 8G 32G 20% /"\n', { mode: 0o700 });
  await writeFile(join(bin, "dmesg"), '#!/usr/bin/env bash\necho "[123] Out of memory: Killed process 999 (node)"\n', { mode: 0o700 });

  const result = spawnSync(bash, ["--noprofile", "--norc", "-c", 'export PATH="$CLEW_TEST_BIN:$PATH"; bash deploy/diagnose.sh'], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, CLEW_TEST_BIN: toPosixPath(bin), CLEW_BACKUP_LOG_PATH: toPosixPath(backupLogFile) },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /OOMKilled=false/);
  assert.match(result.stdout, /sqlite_accounts\.sqlite:/);
  assert.match(result.stdout, /sqlite_usage-audit\.sqlite:.*wal=/);
  assert.match(result.stdout, /sqlite_admin-telemetry\.sqlite:/);
  assert.match(result.stdout, /users_dir_size:/);
  assert.match(result.stdout, /"databaseCount":3/);
  assert.match(result.stdout, /"name":"snap-1"/);
  assert.match(result.stdout, /backup_dir_size:/);
  assert.match(result.stdout, /backup_dir_count: 2/);
  assert.match(result.stdout, /backup_oldest: 2026-12-01T00-17-00-000Z/);
  assert.match(result.stdout, /backup_newest: 2026-12-05T18-17-00-000Z/);
  assert.match(result.stdout, /backup_log_size:/);
  assert.match(result.stdout, /Killed process 999/);
  assert.match(result.stdout, /Authorization: \[REDACTED\]/);
  assert.match(result.stdout, /Bearer \[REDACTED\]/);
  assert.match(result.stdout, /Cookie: \[REDACTED\]/);
  assert.match(result.stdout, /\[REDACTED_KEY\]/);
  assert.equal(result.stdout.includes("super-secret-never-print"), false);
  assert.equal(result.stdout.includes("my-secret-jwt-token"), false);
  assert.equal(result.stdout.includes("another-secret-bearer"), false);
  assert.equal(result.stdout.includes("secret-cookie-value"), false);
  assert.equal(result.stdout.includes("second-cookie-secret"), false);
  assert.equal(result.stdout.includes("secret-json-key-val"), false);
  assert.equal(result.stdout.includes("query-secret-val"), false);
  assert.equal(result.stdout.includes(fakeSk), false);
  assert.equal(result.stdout.includes(fakeGemini), false);
  assert.equal(result.stdout.includes(fakeTavily), false);
});

test("ssh bash -s safety: maintenance.sh and ops manual use -T </dev/null only on docker compose run and never pass -T to up/build", { skip: !existsSync(bash) }, async t => {
  const maintenanceContent = await readFile(resolve("deploy/maintenance.sh"), "utf8");
  const maintenanceRunLines = maintenanceContent
    .split(/\r?\n/)
    .filter(line => /compose\[@\]\}"\s+run\b|\bdocker\s+compose\b.*\brun\b/.test(line));
  assert.equal(maintenanceRunLines.length, 2, "maintenance.sh must have both stopped and online docker compose run calls");
  for (const line of maintenanceRunLines) {
    assert.match(line, /\brun\s+-T\b/, `maintenance.sh run must include -T: ${line}`);
    assert.match(line, /<\/dev\/null(?:\s|$|;)/, `maintenance.sh run must redirect stdin from /dev/null: ${line}`);
  }
  const releaseContent = await readFile(resolve("deploy/release.sh"), "utf8");
  const releaseUpLines = releaseContent.split(/\r?\n/).filter(l => /\bup\b|\bbuild\b/.test(l) && /compose|docker/.test(l));
  assert.ok(releaseUpLines.length >= 1, "release.sh must have docker compose up command");
  for (const line of releaseUpLines) {
    assert.equal(/(?:^|\s)-T(?:\s|$)/.test(line), false, `release.sh up/build must never include -T: ${line}`);
    assert.match(line, /<\/dev\/null(?:\s|$|;)/, `release.sh up/build must redirect stdin from /dev/null: ${line}`);
  }

  // Runtime check: when deploy/backup.sh is invoked inside `bash -s` with a stdin-draining mock docker,
  // `</dev/null` prevents docker compose run from swallowing subsequent lines of the piped script.
  const root = await mkdtemp(join(tmpdir(), "clew-ssh-stdin-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await cp(resolve("deploy"), join(root, "deploy"), { recursive: true });
  const bin = join(root, "bin");
  await mkdir(bin);
  await writeFile(join(bin, "docker"), `#!/usr/bin/env bash
case "$*" in
  *' ps '*) echo app-container;;
  *' run '*)
    # Attempt to read stdin just like docker compose run would if stdin were inherited from bash -s.
    IFS= read -r leaked || true
    if [[ -n "\${leaked:-}" ]]; then echo "LEAKED_STDIN:$leaked" >&2; exit 9; fi
    ;;
esac
exit 0
`, { mode: 0o700 });
  await writeFile(join(bin, "flock"), "#!/usr/bin/env bash\nexit 0\n", { mode: 0o700 });
  await writeFile(join(bin, "install"), '#!/usr/bin/env bash\nmkdir -p "${@: -1}"\n', { mode: 0o700 });
  await writeFile(join(bin, "id"), "#!/usr/bin/env bash\necho 1000\n", { mode: 0o700 });

  const pipedScript = [
    'export PATH="$CLEW_TEST_BIN:$PATH"',
    "bash deploy/backup.sh",
    "echo AFTER_BACKUP_OK",
  ].join("\n") + "\n";
  const bashSResult = spawnSync(bash, ["-s"], {
    cwd: root,
    input: pipedScript,
    encoding: "utf8",
    env: {
      ...process.env,
      CLEW_TEST_BIN: toPosixPath(bin),
      CLEW_BACKUP_PATH: toPosixPath(join(root, "backups")),
    },
  });
  assert.equal(bashSResult.status, 0, bashSResult.stderr);
  assert.match(bashSResult.stdout, /AFTER_BACKUP_OK/, "subsequent lines in bash -s must execute after deploy/backup.sh");

  // Private ops manual regression check (skipped cleanly in CI / clean clones where docs/ is excluded).
  const manualPath = resolve("docs/线上运维与迭代手册.md");
  if (existsSync(manualPath)) {
    const manual = await readFile(manualPath, "utf8");
    const blockRegex = /@'\r?\n([\s\S]*?)\r?\n'@[^\r\n]*\|\s*ssh[^\r\n]*bash\s+-s/g;
    const blocks = [...manual.matchAll(blockRegex)].map(match => match[1]);
    assert.ok(blocks.length >= 3, `Expected at least 3 ssh bash -s blocks in ops manual, found ${blocks.length}`);
    let sawRun = 0;
    let sawUp = 0;
    let sawBuild = 0;
    for (const block of blocks) {
      // Normalize backslash line continuations (including commented lines `# ... \`) into single logical commands.
      const logicalLines = block
        .replace(/\\\r?\n\s*(?:#\s*)?/g, " ")
        .split(/\r?\n/)
        .map(line => line.replace(/^\s*#\s*/, "").trim())
        .filter(Boolean);
      for (const cmd of logicalLines) {
        if (/\bdocker\s+compose\b.*\brun\b/.test(cmd)) {
          sawRun += 1;
          assert.match(cmd, /\brun\s+-T\b/, `ops manual bash -s docker compose run must include -T: ${cmd}`);
          assert.match(cmd, /<\/dev\/null(?:\s|$|;)/, `ops manual bash -s docker compose run must include </dev/null: ${cmd}`);
        }
        if (/\bdocker\s+compose\b.*\bup\b/.test(cmd)) {
          sawUp += 1;
          assert.equal(/(?:^|\s)-T(?:\s|$)/.test(cmd), false, `ops manual bash -s docker compose up must NOT include -T: ${cmd}`);
          assert.match(cmd, /<\/dev\/null(?:\s|$|;)/, `ops manual bash -s docker compose up must include </dev/null: ${cmd}`);
        }
        if (/\bdocker\s+build\b/.test(cmd)) {
          sawBuild += 1;
          assert.equal(/(?:^|\s)-T(?:\s|$)/.test(cmd), false, `ops manual bash -s docker build must NOT include -T: ${cmd}`);
          assert.match(cmd, /<\/dev\/null(?:\s|$|;)/, `ops manual bash -s docker build must include </dev/null: ${cmd}`);
        }
        if (/\bbash\s+(?:[^\s]*\/)?deploy\/backup\.sh\b/.test(cmd)) {
          assert.match(cmd, /<\/dev\/null(?:\s|$|;)/, `ops manual bash -s deploy/backup.sh call must include </dev/null: ${cmd}`);
        }
      }
    }
    assert.ok(sawRun >= 2, `Expected >=2 docker compose run commands in ssh bash -s blocks, got ${sawRun}`);
    assert.ok(sawUp >= 2, `Expected >=2 docker compose up commands in ssh bash -s blocks, got ${sawUp}`);
    assert.ok(sawBuild >= 1, `Expected >=1 docker build command in ssh bash -s blocks, got ${sawBuild}`);
  }
});

test("GitHub Actions release-image workflow builds immutable linux/amd64 images without leaking private registry endpoints or rolling latest tags", async () => {
  const workflowPath = resolve(".github/workflows/release-image.yml");
  assert.equal(existsSync(workflowPath), true, ".github/workflows/release-image.yml must exist");
  const workflow = await readFile(workflowPath, "utf8");
  assert.match(workflow, /runs-on:\s*ubuntu-latest/);
  assert.match(workflow, /platforms:\s*linux\/amd64/);
  assert.match(workflow, /provenance:\s*false/);
  assert.match(workflow, /sbom:\s*false/);
  assert.match(workflow, /CLEW_RELEASE_SHA=\$\{\{\s*github\.sha\s*\}\}/);
  assert.match(workflow, /secrets\.ACR_IMAGE/);
  assert.match(workflow, /secrets\.ACR_USERNAME/);
  assert.match(workflow, /secrets\.ACR_PASSWORD/);
  assert.equal(/:latest\b/.test(workflow), false, "release-image workflow must never publish rolling :latest tags");
  assert.equal(/aliyuncs\.com|clew\.fun|\b101\.201\./.test(workflow), false, "public workflow must never hardcode private domains, IPs, or registry hosts");
});
