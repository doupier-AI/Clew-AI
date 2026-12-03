import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  CaptureService,
  LocalAuth,
  MemoryStore,
  createApiServer,
} from "@clew/api";
import { listenOnFetchSafePort } from "./test-http-server.js";

async function createHarness() {
  const root = await mkdtemp(join(tmpdir(), "clew-production-surface-"));
  const store = new MemoryStore();
  await store.init();
  const auth = new LocalAuth(store);
  const token = `production-surface-${randomUUID()}`;
  await auth.registerTrustedToken(token, "production surface test");
  const service = new CaptureService(store, join(root, "artifacts"), undefined, {
    autoRunRecentOrganization: false,
    autoRunResearchTasks: false,
    autoRunResearchImports: false,
  });
  const server = createApiServer(service, auth);
  await listenOnFetchSafePort(server);
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("server did not bind");
  return {
    service,
    store,
    token,
    origin: `http://127.0.0.1:${address.port}`,
    async close() {

      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

test("formal API runtime rejects retired research surfaces while preserving shared local-model controls", async (t) => {
  const h = await createHarness();
  t.after(h.close);
  const authorization = { Authorization: `Bearer ${h.token}`, "Content-Type": "application/json" };
  const blocked: Array<[string, string]> = [
    ["GET", "/v1/run-records"],
    ["GET", "/v1/research-temporary-fusions"],
    ["PUT", "/v1/settings/fusion"],
    ["POST", "/v1/research-selections/legacy/deep-research"],
    ["GET", "/v1/research-branches/legacy"],
    ["POST", "/v1/research-nodes/legacy/fusion-proposals/scan"],
    ["GET", "/v1/research-nodes/node-a/association-hints"],
    ["POST", "/v1/research-association-hints/hint-a/dismiss"],
  ];
  for (const [method, pathname] of blocked) {
    const response = await fetch(`${h.origin}${pathname}`, {
      method,
      headers: authorization,
      ...(method === "GET" ? {} : { body: "{}" }),
    });
    const retiredResearch = pathname.endsWith("/deep-research");
    assert.equal(response.status, retiredResearch ? 410 : 404, `${method} ${pathname}`);
    assert.equal((await response.json() as { error: { code: string } }).error.code, retiredResearch ? "deep_research_removed" : "not_found");
  }

  assert.equal((await fetch(`${h.origin}/v1/chat-run-records`, { headers: authorization })).status, 200);
  assert.equal((await fetch(`${h.origin}/v1/research-sessions`, { headers: authorization })).status, 200);
  assert.equal((await fetch(`${h.origin}/v1/research-later-items`, { headers: authorization })).status, 200);

  const session = await h.service.research.createSession("P6 根会话", randomUUID());
  const now = new Date().toISOString();
  const fusionNode = await h.store.createResearchNode({
    id: randomUUID(),
    sessionId: session.id,
    isFusionNode: true,
    status: "active",
    createdAt: now,
    updatedAt: now,
  }, randomUUID());
  await h.store.createResearchEdge({
    id: randomUUID(),
    kind: "fused-from",
    fromNodeId: session.id,
    toNodeId: fusionNode.id,
    status: "active",
    createdAt: now,
  });
  const mapResponse = await fetch(`${h.origin}/v1/research-map?includeAssociationHints=true&includeTemporaryFusions=true&relationshipKind=fused-from`, { headers: authorization });
  assert.equal(mapResponse.status, 200);
  const map = await mapResponse.json() as Record<string, unknown> & {
    nodes: Array<{ node: { id: string; isFusionNode?: boolean }; role: string; candidateCount: number; fusionEvidenceHealth: string }>;
    edges: Array<{ edge: { kind: string } }>;
    appliedRelationshipKinds: string[];
  };
  assert.deepEqual(map.nodes.map((item) => item.node.id), [session.id]);
  assert.ok(map.nodes.every((item) => !item.node.isFusionNode && item.role === "research" && item.candidateCount === 0 && item.fusionEvidenceHealth === "not-applicable"));
  assert.ok(map.edges.every((item) => item.edge.kind === "parent-child"));
  assert.deepEqual(map.appliedRelationshipKinds, ["parent-child", "fork"]);
  assert.equal("associationHints" in map, false);
  assert.equal("temporaryFusions" in map, false);
  assert.equal("temporaryFusionCount" in map, false);
});
