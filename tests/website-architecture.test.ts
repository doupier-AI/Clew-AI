import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { LOCAL_POLICY_ERROR_CODES } from "@clew/capture-contracts";
import { ModelProviderHttpError } from "@clew/model-gateway";
import {
  LOCAL_POLICY_FAILURE_MAPPING,
  isLocalPolicyError,
  subscriptionAnswerFailure,
} from "../apps/api/dist/answer-errors.js";
import { migrateWebsite, WEBSITE_SCHEMA_VERSION } from "../apps/api/dist/website/schema.js";
import { UsageAudit } from "../apps/api/dist/website/usage-audit.js";
import { PUBLIC_ROUTE_POLICIES } from "../apps/api/dist/website/server.js";

const REPO_ROOT = resolve(import.meta.dirname, "..");

async function loadArchitectureLint() {
  const mod = await import(pathToFileURL(join(REPO_ROOT, "scripts", "check-architecture.mjs")).href) as {
    runArchitectureChecks: (root?: string) => Array<{ code: string; file: string; line: number; message: string }>;
  };
  return mod.runArchitectureChecks;
}

test("L1 contract: every LOCAL_POLICY_ERROR_CODES entry is exhaustively mapped in answer-errors.ts", () => {
  assert.deepEqual(
    Object.keys(LOCAL_POLICY_FAILURE_MAPPING).sort(),
    [...LOCAL_POLICY_ERROR_CODES].sort(),
    "LOCAL_POLICY_FAILURE_MAPPING must cover every LOCAL_POLICY_ERROR_CODES entry",
  );
  for (const code of LOCAL_POLICY_ERROR_CODES) {
    const err = new ModelProviderHttpError(`synthetic ${code}`, 402, code);
    assert.equal(isLocalPolicyError(err), true, `isLocalPolicyError must recognize ${code}`);
    const failure = subscriptionAnswerFailure(err);
    assert.ok(failure, `subscriptionAnswerFailure must map ${code}`);
    assert.equal(failure.code, LOCAL_POLICY_FAILURE_MAPPING[code].code);
    assert.equal(failure.message, `synthetic ${code}`);
  }
  // Upstream 429/500 provider errors must never be misclassified as local policy errors.
  assert.equal(isLocalPolicyError(new ModelProviderHttpError("upstream 429", 429, "rate_limited")), false);
  assert.equal(subscriptionAnswerFailure(new ModelProviderHttpError("upstream 429", 429, "rate_limited")), undefined);
});

test("L2 contract: PUBLIC_ROUTE_POLICIES covers all public endpoints and forbids unthrottled DB writes", () => {
  for (const required of ["/health", "/v1/site", "/v1/auth/trial-challenge", "/v1/auth/sign-in/anonymous"]) {
    assert.ok(PUBLIC_ROUTE_POLICIES[required], `missing public route policy for ${required}`);
  }
  for (const [pathname, policy] of Object.entries(PUBLIC_ROUTE_POLICIES)) {
    if (policy.writesDb) {
      assert.ok(
        policy.rateLimit === "better-auth" || policy.rateLimit === "custom",
        `public DB-writing route ${pathname} must have rate limiting (got ${policy.rateLimit})`,
      );
    }
  }
});

test("L3 dynamic EXPLAIN QUERY PLAN: hot-path queries on growth tables must use indexes and never full-table SCAN", async () => {
  const db = new DatabaseSync(":memory:");
  const tempRoot = await mkdtemp(join(tmpdir(), "clew-arch-plan-"));
  const audit = new UsageAudit(join(tempRoot, "usage-audit.sqlite"));
  try {
    db.exec('CREATE TABLE "user"(id TEXT PRIMARY KEY, email TEXT, emailVerified INTEGER DEFAULT 0, isAnonymous INTEGER DEFAULT 1);');
    migrateWebsite(db);
    assert.equal(WEBSITE_SCHEMA_VERSION, 14);

    // Verify Schema v11-v14 unique & composite indexes exist.
    const challengeIndexes = (db.prepare("PRAGMA index_list(website_trial_challenges)").all() as Array<{ name: string }>).map(r => r.name);
    assert.ok(challengeIndexes.includes("website_trial_challenges_ip_pending_idx"));
    const bonusIndexes = db.prepare("PRAGMA index_list(website_email_bonus_claims)").all() as Array<{ name: string; unique: number }>;
    const userUniqueIdx = bonusIndexes.find(r => r.name === "website_email_bonus_claims_user_uidx");
    assert.ok(userUniqueIdx && userUniqueIdx.unique === 1, "website_email_bonus_claims(user_id) must have a UNIQUE index");
    const bonusFpUniqueIdx = bonusIndexes.find(r => r.name === "website_email_bonus_claims_fp_uidx");
    assert.ok(bonusFpUniqueIdx && bonusFpUniqueIdx.unique === 1, "website_email_bonus_claims(fingerprint_hmac) must have a partial UNIQUE index");
    const inviteClaimIndexes = db.prepare("PRAGMA index_list(website_invite_claims)").all() as Array<{ name: string; unique: number }>;
    const inviteFpUniqueIdx = inviteClaimIndexes.find(r => r.name === "website_invite_claims_fp_uidx");
    assert.ok(inviteFpUniqueIdx && inviteFpUniqueIdx.unique === 1, "website_invite_claims(invite_id, fingerprint_hmac) must have a partial UNIQUE index");

    const explain = (target: DatabaseSync, sql: string, ...params: Array<string | number>): string => {
      const rows = target.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>;
      return rows.map((r) => r.detail).join(" | ");
    };

    const centralQueries: Array<{ name: string; table: string; sql: string; params: Array<string | number> }> = [
      {
        name: "trial_challenges pending count by ip_hmac",
        table: "website_trial_challenges",
        sql: "SELECT COUNT(*) AS n FROM website_trial_challenges WHERE ip_hmac = ? AND consumed_at IS NULL AND expires_at >= ?",
        params: ["ip-hmac", "2026-12-04T00:00:00.000Z"],
      },
      {
        name: "trial_challenges expired cleanup",
        table: "website_trial_challenges",
        sql: "DELETE FROM website_trial_challenges WHERE expires_at < ?",
        params: ["2026-12-04T00:00:00.000Z"],
      },
      {
        name: "trial_challenges lookup by challenge_id",
        table: "website_trial_challenges",
        sql: "SELECT challenge_id, nonce, difficulty, ip_hmac, expires_at, consumed_at FROM website_trial_challenges WHERE challenge_id = ?",
        params: ["cid-1"],
      },
      {
        name: "trial_grants L1 device dedup",
        table: "website_trial_grants",
        sql: "SELECT 1 AS hit FROM website_trial_grants WHERE device_nonce_hmac = ? AND granted_micro_cny > 0 LIMIT 1",
        params: ["dev-hmac"],
      },
      {
        name: "trial_grants L2 fingerprint dedup",
        table: "website_trial_grants",
        sql: "SELECT 1 AS hit FROM website_trial_grants WHERE fingerprint_hmac = ? AND granted_micro_cny > 0 LIMIT 1",
        params: ["fp-hmac"],
      },
      {
        name: "trial_grants L4 IP sliding window count",
        table: "website_trial_grants",
        sql: "SELECT COUNT(*) AS n FROM website_trial_grants WHERE ip_hmac = ? AND granted_micro_cny > 0 AND created_at >= ?",
        params: ["ip-hmac", "2026-12-03T00:00:00.000Z"],
      },
      {
        name: "trial_grants L4 subnet sliding window count",
        table: "website_trial_grants",
        sql: "SELECT COUNT(*) AS n FROM website_trial_grants WHERE subnet_hmac = ? AND granted_micro_cny > 0 AND created_at >= ?",
        params: ["subnet-hmac", "2026-12-03T00:00:00.000Z"],
      },
      {
        name: "email_bonus_claims lookup by user_id",
        table: "website_email_bonus_claims",
        sql: "SELECT 1 AS hit FROM website_email_bonus_claims WHERE user_id = ? LIMIT 1",
        params: ["user-1"],
      },
      {
        name: "email_bonus_claims lookup by fingerprint_hmac",
        table: "website_email_bonus_claims",
        sql: "SELECT 1 AS hit FROM website_email_bonus_claims WHERE fingerprint_hmac = ? AND fingerprint_hmac IS NOT NULL LIMIT 1",
        params: ["fp-hmac"],
      },
      {
        name: "wallet_adjustments list by user_id",
        table: "website_wallet_adjustments",
        sql: "SELECT id FROM website_wallet_adjustments WHERE user_id = ? ORDER BY created_at DESC LIMIT ?",
        params: ["user-1", 20],
      },
      {
        name: "website_calls hold sum by user/source/state",
        table: "website_calls",
        sql: "SELECT COALESCE(SUM(reserved),0) AS total FROM website_calls WHERE user_id = ? AND source = 'platform' AND state != 'settled'",
        params: ["user-1"],
      },
      {
        name: "website_physical_requests costMetrics platform window",
        table: "website_physical_requests",
        sql: "SELECT user_id FROM website_physical_requests WHERE test_run_id IS NULL AND record_kind IS NULL AND created_at >= ? AND created_at <= ? AND funding_source = 'platform'",
        params: ["2026-12-01T00:00:00.000Z", "2026-12-04T23:59:59.999Z"],
      },
      {
        name: "website_invites lookup by code_hmac",
        table: "website_invites",
        sql: "SELECT id FROM website_invites WHERE code_hmac = ?",
        params: ["invite-hmac"],
      },
      {
        name: "website_invite_claims lookup by (invite_id, user_id)",
        table: "website_invite_claims",
        sql: "SELECT 1 AS hit FROM website_invite_claims WHERE invite_id = ? AND user_id = ? LIMIT 1",
        params: ["inv-1", "user-1"],
      },
      {
        name: "website_invite_claims lookup by (invite_id, device_nonce_hmac)",
        table: "website_invite_claims",
        sql: "SELECT 1 AS hit FROM website_invite_claims WHERE invite_id = ? AND device_nonce_hmac = ? LIMIT 1",
        params: ["inv-1", "dev-hmac"],
      },
      {
        name: "website_invite_claims lookup by (invite_id, fingerprint_hmac)",
        table: "website_invite_claims",
        sql: "SELECT 1 AS hit FROM website_invite_claims WHERE invite_id = ? AND fingerprint_hmac = ? LIMIT 1",
        params: ["inv-1", "fp-hmac"],
      },
    ];

    for (const q of centralQueries) {
      const plan = explain(db, q.sql, ...q.params);
      assert.equal(
        new RegExp(`\\bSCAN\\s+${q.table}\\b`, "i").test(plan),
        false,
        `Query "${q.name}" unexpectedly performed full-table SCAN on ${q.table}: ${plan}`,
      );
      assert.match(plan, /\bSEARCH\b/i, `Query "${q.name}" must use index SEARCH: ${plan}`);
    }

    // Verify UsageAudit hot queries also use index SEARCH.
    const auditDb = new DatabaseSync(join(tempRoot, "usage-audit.sqlite"), { readOnly: true });
    try {
      const auditCostPlan = explain(
        auditDb,
        "SELECT user_id FROM usage_requests WHERE test_run_id IS NULL AND record_kind IS NULL AND created_at >= ? AND created_at <= ? AND funding_source = 'platform'",
        "2026-12-01T00:00:00.000Z",
        "2026-12-04T23:59:59.999Z",
      );
      assert.equal(/\bSCAN\s+usage_requests\b/i.test(auditCostPlan), false, `UsageAudit costMetrics scanned full table: ${auditCostPlan}`);
      assert.match(auditCostPlan, /\bSEARCH\b/i);

      const auditRefPlan = explain(
        auditDb,
        "SELECT rowid, request_id, payload FROM usage_requests WHERE user_id = ? AND task_id IN (?)",
        "user-1",
        "task-1",
      );
      assert.equal(/\bSCAN\s+usage_requests\b/i.test(auditRefPlan), false, `UsageAudit listByRefs scanned full table: ${auditRefPlan}`);
      assert.match(auditRefPlan, /\bSEARCH\b/i);
    } finally {
      auditDb.close();
    }
  } finally {
    audit.close();
    db.close();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("L1-L7 architecture lint passes on live repository and catches synthetic violations for every rule", async () => {
  const runArchitectureChecks = await loadArchitectureLint();
  const repoIssues = runArchitectureChecks(REPO_ROOT);
  assert.deepEqual(repoIssues, [], `Live repository must have zero architecture lint issues: ${JSON.stringify(repoIssues)}`);

  // Negative self-test: construct a minimal synthetic repo containing violations of every rule L1-L7.
  const fakeRoot = await mkdtemp(join(tmpdir(), "clew-arch-lint-fixture-"));
  try {
    await mkdir(join(fakeRoot, "apps/api/src/website"), { recursive: true });
    await mkdir(join(fakeRoot, "apps/web/src/features/auth"), { recursive: true });
    await mkdir(join(fakeRoot, "apps/web/src/features/memory"), { recursive: true });
    await mkdir(join(fakeRoot, "apps/web/src/components/viz"), { recursive: true });

    await writeFile(join(fakeRoot, "apps/api/src/bad-caller.ts"), `
      export function badHandler(error: any) {
        if (error.status === 429) return "rate";
        if (error.status === 402) return "quota";
      }
      export const badSql = "VACUUM;";
    `);
    await writeFile(join(fakeRoot, "apps/api/src/website/diagnostics.ts"), `
      export async function badExport(deps: { runtimes: { get: (id: string) => Promise<unknown> } }) {
        return deps.runtimes.get("user-1");
      }
    `);
    await writeFile(join(fakeRoot, "apps/api/src/website/bad-policy.ts"), `
      export function fail() {
        throw new ModelProviderHttpError("local limit", 429, "local_rate");
      }
      export const badQuery = "SELECT * FROM usage_requests WHERE json_extract(payload, '$.status') = 'ok'";
      export const badWallet = "UPDATE website_wallets SET granted = granted + 100 WHERE user_id = ?";
      export const badJournal = "privacy/deletions.jsonl";
    `);
    await writeFile(join(fakeRoot, "apps/api/src/website/schema.ts"), `
      export const ddl = \`
        CREATE TABLE IF NOT EXISTS website_trial_bad (
          user_id TEXT PRIMARY KEY,
          ip TEXT,
          fingerprint TEXT
        );
        CREATE TABLE IF NOT EXISTS website_bad_claims (
          subject_id TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
      \`;
    `);
    await writeFile(join(fakeRoot, "apps/api/src/website/server.ts"), `
      export const PUBLIC_ROUTE_POLICIES = {
        "/health": { method: "GET", rateLimit: "read-only-static", writesDb: false },
        "/v1/site": { method: "GET", rateLimit: "read-only-static", writesDb: false },
        "/v1/auth/trial-challenge": { method: "POST", rateLimit: "read-only-static", writesDb: true },
        "/v1/auth/sign-in/anonymous": { method: "POST", rateLimit: "better-auth", writesDb: true },
      };
      createServer(async (request: any, response: any) => {
        if (url.pathname === "/v1/public-leak") return;
        const session = await getSession(request, response);
        if (url.pathname === "/v1/me" && request.method === "GET") {
          billing.grantInitialTrial(session.user.id);
        }
      });
    `);
    await writeFile(join(fakeRoot, "apps/web/src/features/auth/bad-auth.ts"), `
      export async function badRace(task: Promise<string>) {
        return Promise.race([task, new Promise((r) => setTimeout(() => r(""), 1000))]);
      }
      export function badIdb() {
        return indexedDB.open("bad_db", 1);
      }
      export const externalUrl = "https://challenges.cloudflare.com/turnstile/v0/api.js";
    `);
    await writeFile(join(fakeRoot, "apps/web/src/features/memory/bad-scene.ts"), `
      export class BadScene {
        private frame = 0;
        schedule() {
          if (this.frame === 0) this.frame = requestAnimationFrame(this.animate);
        }
        private animate = () => {
          this.frame = 0;
          this.frame = requestAnimationFrame(this.animate);
        };
      }
    `);
    await writeFile(join(fakeRoot, "apps/web/src/components/viz/BadOrbitView.tsx"), `
      import { OrbitControls } from "three/addons/controls/OrbitControls.js";
      export function mount(camera: any, dom: HTMLElement) {
        const controls = new OrbitControls(camera, dom);
        let id = 0;
        const loop = () => { id = requestAnimationFrame(loop); };
        controls.addEventListener("change", () => { if (!id) id = requestAnimationFrame(loop); });
      }
    `);
    await writeFile(join(fakeRoot, "apps/web/src/components/viz/GoodHost.ts"), `
      export class GoodHost {
        private rafId = 0;
        ensureScheduled() {
          if (this.rafId !== 0) return;
          this.rafId = requestAnimationFrame(() => {
            this.rafId = 0;
            this.ensureScheduled();
          });
        }
      }
    `);

    const fakeIssues = runArchitectureChecks(fakeRoot);
    const codes = new Set(fakeIssues.map((i) => i.code));
    assert.ok(
      !fakeIssues.some((i) => i.file.endsWith("GoodHost.ts")),
      `Single-entry class scheduler must not trigger L7: ${JSON.stringify(fakeIssues.filter((i) => i.file.endsWith("GoodHost.ts")))}`,
    );
    for (const expectedCode of [
      "L1-local-provider-error-status",
      "L1-raw-error-status-branch",
      "L2-unthrottled-public-write",
      "L2-unregistered-public-route",
      "L3-online-vacuum",
      "L3-unindexed-json-extract",
      "L3-plaintext-pii-column",
      "L3-diagnostics-lru-bypass",
      "L4-wallet-unauthorized-writer",
      "L4-deletions-journal-single-writer",
      "L4-get-route-wallet-grant",
      "L4-claims-table-missing-unique",
      "L5-external-overseas-origin",
      "L6-raw-promise-race-timeout",
      "L6-unbounded-idb-open",
      "L7-scene-raw-raf",
      "L7-orbit-controls-raw-raf",
      "L7-class-raf-split-schedule",
    ]) {
      assert.ok(codes.has(expectedCode), `Expected architecture lint to detect ${expectedCode}, got: ${[...codes].join(", ")}`);
    }
  } finally {
    await rm(fakeRoot, { recursive: true, force: true });
  }
});
