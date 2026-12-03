import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CaptureService, LocalAuth, SqliteStore, createApiServer } from "@clew/api";
import type { ResearchSearchResponse } from "@clew/capture-contracts";
import { createKeywordSearchModule } from "../apps/api/dist/semantic-search/module.js";
import { SemanticSearchSqliteStore } from "../apps/api/dist/semantic-search/store.js";
import { listenOnFetchSafePort } from "./test-http-server.js";

test("keyword search stays authenticated and retired knowledge/model endpoints cannot execute", async t => {
  const root = await mkdtemp(join(tmpdir(), "clew-keyword-http-"));
  const store = new SqliteStore(join(root, "clew.sqlite")); await store.init();
  const auth = new LocalAuth(store); const token = randomUUID(); await auth.registerTrustedToken(token, "test");
  const service = new CaptureService(store, join(root, "artifacts"), undefined, { autoRunRecentOrganization: false, autoRunResearchTasks: false });
  let calls = 0;
  const server = createApiServer(service, auth, { semanticSearch: { async search(input) { calls++; return { query: input.query, mode: "keyword-only", groups: [] }; } } });
  await listenOnFetchSafePort(server); const address = server.address();
  if (!address || typeof address === "string") throw new Error("missing address");
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); store.close(); await rm(root, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${address.port}`;
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  assert.equal((await fetch(base + "/v1/semantic-search/search", { method: "POST", body: "{}" })).status, 401);
  const result = await fetch(base + "/v1/semantic-search/search", { method: "POST", headers, body: JSON.stringify({ query: "量子纠缠" }) });
  assert.equal(result.status, 200); assert.equal((await result.json()).mode, "keyword-only");
  assert.equal((await fetch(base + "/v1/semantic-search/search", { method: "POST", headers, body: JSON.stringify({ query: " " }) })).status, 400);
  for (const path of ["/v1/knowledge-bases", "/v1/knowledge-bases/parser-commands", "/v1/semantic-search/status", "/v1/semantic-search/commands"]) {
    for (const method of ["GET", "POST"]) assert.equal((await fetch(base + path, { method, headers, ...(method === "POST" ? { body: "{}" } : {}) })).status, 404);
  }
  const rejected = await fetch(base + "/v1/research-sessions/first-turn", { method: "POST", headers: { ...headers, "Idempotency-Key": randomUUID() }, body: JSON.stringify({ content: "旧知识库问题", knowledgeBaseIds: ["old"] }) });
  assert.equal(rejected.status, 400); assert.equal(store.listResearchSessions().length, 0); assert.equal(calls, 1);
});

test("HTTP keyword search uses dual-quota grouping without starving inside-current-scope and syncs incrementally", async t => {
  const root = await mkdtemp(join(tmpdir(), "clew-keyword-dual-http-"));
  const dbPath = join(root, "clew.sqlite");
  const store = new SqliteStore(dbPath);
  await store.init();
  const auth = new LocalAuth(store);
  const token = randomUUID();
  await auth.registerTrustedToken(token, "test");
  const service = new CaptureService(store, join(root, "artifacts"), undefined, {
    autoRunRecentOrganization: false,
    autoRunResearchTasks: false,
  });
  const searchStore = new SemanticSearchSqliteStore((store as unknown as { db(): import("node:sqlite").DatabaseSync }).db());
  const semanticSearch = createKeywordSearchModule({ reader: store, searchStore });
  const server = createApiServer(service, auth, { semanticSearch });
  await listenOnFetchSafePort(server);
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("missing address");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
    await rm(root, { recursive: true, force: true });
  });

  const now = "2026-10-01T00:00:00.000Z";
  // Seed 110 concise outside sessions matching "双配额检索词" plus 1 inside session with sparser text.
  for (let i = 0; i < 110; i += 1) {
    const sid = `out-${i}`;
    await store.createResearchSession({ id: sid, title: "双配额检索词", status: "active", isFavorite: false, createdAt: now, updatedAt: now }, `k-${sid}`);
  }
  await store.createResearchSession(
    { id: "in-session", title: `包含 双配额检索词 以及大量背景说明 ${"背景".repeat(8)}`, status: "active", isFavorite: false, createdAt: now, updatedAt: now },
    "k-in-session",
  );

  const base = `http://127.0.0.1:${address.port}`;
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  const res1 = await fetch(`${base}/v1/semantic-search/search`, {
    method: "POST",
    headers,
    body: JSON.stringify({ query: "双配额检索词", insideNodeIds: ["in-session"], limit: 50 }),
  });
  assert.equal(res1.status, 200);
  const body1 = await res1.json() as ResearchSearchResponse;
  assert.deepEqual(body1.groups.map((g) => g.scope), ["inside-current-scope", "outside-current-scope"]);
  assert.deepEqual(body1.groups[0]!.nodes.map((n) => n.nodeId), ["in-session"]);
  assert.equal(body1.groups[1]!.nodes.length, 49);

  const genBefore = searchStore.getActiveGeneration("standard")!.id;
  const untouchedRowidBefore = ((store as unknown as { db(): import("node:sqlite").DatabaseSync }).db()
    .prepare("SELECT rowid FROM semantic_search_units WHERE node_id = 'out-0'").get() as { rowid: number }).rowid;

  // Edit only in-session title and re-search -> incremental sync preserves generation ID & untouched unit rowids!
  await store.updateResearchSession("in-session", { title: "更新后的 双配额检索词 节点" });
  const res2 = await fetch(`${base}/v1/semantic-search/search`, {
    method: "POST",
    headers,
    body: JSON.stringify({ query: "双配额检索词", insideNodeIds: ["in-session"], limit: 50 }),
  });
  assert.equal(res2.status, 200);
  const body2 = await res2.json() as ResearchSearchResponse;
  assert.equal(body2.groups[0]!.nodes[0]!.nodeLabel, "更新后的 双配额检索词 节点");
  assert.equal(searchStore.getActiveGeneration("standard")!.id, genBefore);
  const untouchedRowidAfter = ((store as unknown as { db(): import("node:sqlite").DatabaseSync }).db()
    .prepare("SELECT rowid FROM semantic_search_units WHERE node_id = 'out-0'").get() as { rowid: number }).rowid;
  assert.equal(untouchedRowidAfter, untouchedRowidBefore);
});
