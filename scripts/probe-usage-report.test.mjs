import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readProbeUsage } from "./probe-usage-report.mjs";

test("probe reports preserve uncollected terminal usage and never double-count an older audit projection", async t => {
  const root = await mkdtemp(join(tmpdir(), "clew-probe-usage-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "accounts.sqlite"), auditPath = join(root, "audit.sqlite");
  const final = { physicalRequestId: "physical", testRunId: "run", revision: 3, status: "completed", usage: { inputTokens: 7, outputTokens: 2 } };
  const local = new DatabaseSync(path);
  local.exec("CREATE TABLE website_physical_requests(payload TEXT); CREATE TABLE website_usage_outbox(collected_at TEXT)");
  local.prepare("INSERT INTO website_physical_requests VALUES (?)").run(JSON.stringify(final));
  local.prepare("INSERT INTO website_usage_outbox VALUES (NULL)").run(); local.close();
  const unavailable = readProbeUsage(path, auditPath, "run");
  assert.deepEqual(unavailable, { requests: [final], pendingAuditEvents: 1, auditAvailable: false });
  const audit = new DatabaseSync(auditPath);
  audit.exec("CREATE TABLE usage_requests(test_run_id TEXT,payload TEXT)");
  audit.prepare("INSERT INTO usage_requests VALUES (?,?)").run("run", JSON.stringify({ ...final, revision: 1, status: "started", usage: undefined }));
  audit.close();
  assert.deepEqual(readProbeUsage(path, auditPath, "run"), { requests: [final], pendingAuditEvents: 1, auditAvailable: true });
});
