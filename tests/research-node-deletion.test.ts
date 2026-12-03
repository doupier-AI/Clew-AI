import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { CaptureService, LocalAuth, SqliteStore, createApiServer, TERM_PREVIEW_PROMPT_VERSION, type ResearchGenerationProvider } from "@clew/api";
import { researchBodyVersionId, researchTermPreviewMarkerKey, type ResearchMessageRecord, type ResearchNodeRecord, type ResearchTaskRecord, type TermMarker } from "@clew/capture-contracts";
import { buildTermMentionSelection } from "../apps/api/dist/term-preview.js";
import { createKeywordSearchModule } from "../apps/api/dist/semantic-search/module.js";
import { SemanticSearchSqliteStore } from "../apps/api/dist/semantic-search/store.js";
import { listenOnFetchSafePort } from "./test-http-server.js";

async function setup(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "clew-node-deletion-"));
  const store = new SqliteStore(join(root, "test.sqlite"));
  await store.init();
  let modelCalls = 0;
  const provider: ResearchGenerationProvider = {
    provider: "deletion-test", model: "fake",
    async resolveTaskRoute() { return { provider: "deletion-test", model: "fake", thinkingEnabled: false }; },
    async *generate() { modelCalls++; yield "unexpected"; },
    async *streamDirectChat() { modelCalls++; yield "unexpected"; },
  };
  const service = new CaptureService(store, join(root, "artifacts"), undefined, {
    researchProvider: provider, autoRunResearchTasks: false, autoRunResearchImports: false, autoRunRecentOrganization: false,
  });
  const session = await service.research.createSession("保留主聊天", randomUUID());
  const parent = store.getResearchNode(session.id)!;
  const db = new DatabaseSync(join(root, "test.sqlite"));
  t.after(async () => { db.close(); store.close(); await rm(root, { recursive: true, force: true }); });
  async function child(node: ResearchNodeRecord, name: string) {
    const accepted = await service.nodeGrowth.createExplicitChildNode(node.id, { source: { kind: "direct" } }, randomUUID());
    return (await store.updateResearchNodeDisplayName(accepted.node.id, name))!;
  }
  async function turn(node: ResearchNodeRecord, content: string, status: ResearchTaskRecord["status"] = "completed") {
    const now = new Date().toISOString();
    const input: ResearchMessageRecord = { id: randomUUID(), sessionId: session.id, nodeId: node.id, role: "user", content: "解释问题", status: "completed", createdAt: now, updatedAt: now };
    const output: ResearchMessageRecord = { ...input, id: randomUUID(), role: "assistant", content, status: status === "queued" ? "pending" : status === "running" ? "streaming" : status };
    const task: ResearchTaskRecord = { id: randomUUID(), sessionId: session.id, nodeId: node.id, inputMessageId: input.id, outputMessageId: output.id, idempotencyKey: randomUUID(), status, retryable: false, promptVersion: "test", generationAttempt: 1, createdAt: now, updatedAt: now };
    await store.createResearchTurnForNode(node, input, output, task);
    return { input, output, task };
  }
  return { root, store, service, db, session, parent, child, turn, provider, calls: () => modelCalls };
}

test("deleting a subtree keeps its parent, sibling, attachment and saved explanation; reopening rebuilds a node without a model call", async t => {
  const h = await setup(t);
  const source = await h.turn(h.parent, "REST describes an API style.");
  const marker: TermMarker = { text: "REST", category: "concept", blockOrdinal: 0, startOffset: 0, endOffset: 4,
    location: { contentId: source.output.id, bodyVersionId: researchBodyVersionId(source.output.id, source.output.content), exact: "REST", sourceRange: { startOffset: 0, endOffset: 4 } } };
  const selection = buildTermMentionSelection(h.session, h.parent, source.output, marker);
  const saved = await h.store.createResearchTermPreview({
    id: randomUUID(), sourceKind: "selection", sessionId: h.session.id, nodeId: h.parent.id, messageId: source.output.id,
    marker, markerKey: researchTermPreviewMarkerKey(source.output.id, marker), idempotencyKey: randomUUID(), selectionId: selection.id,
    status: "completed", retryable: false, content: "保存过的完整解释", promptVersion: TERM_PREVIEW_PROMPT_VERSION,
    createdAt: selection.createdAt, updatedAt: selection.createdAt, completedAt: selection.createdAt,
  }, selection);
  const grown = await h.service.nodeGrowth.startChildNodeFromTermPreview(saved.preview.id, "grow-again");
  const child = grown.node;
  const grandchild = await h.child(child, "待删除的孙节点");
  const sibling = await h.child(h.parent, "保留兄弟节点");
  const nested = await h.turn(grandchild, "独有删除测试词");
  const kept = await h.turn(sibling, "保留的兄弟回答");
  const attachment = { id: "attachment", sessionId: h.session.id, status: "ready", fileName: "保留.txt", createdAt: selection.createdAt, updatedAt: selection.createdAt };
  h.db.prepare("INSERT INTO research_attachments (id, session_id, status, object_key, created_at, updated_at, record_json) VALUES (?, ?, ?, ?, ?, ?, ?)").run(attachment.id, attachment.sessionId, attachment.status, "research-imports/keep", attachment.createdAt, attachment.updatedAt, JSON.stringify(attachment));
  await h.store.saveSetting("direct_chat_request:deleted", JSON.stringify({ sessionId: h.session.id, taskId: nested.task.id }));
  await h.store.saveSetting("explicit_child_request:deleted", JSON.stringify({ nodeId: child.id }));
  const search = createKeywordSearchModule({ reader: h.store, searchStore: new SemanticSearchSqliteStore(h.db) });
  assert.equal((await search.search({ query: "独有删除测试词" })).groups.length, 1);

  const preview = h.service.research.previewNodeDeletion(child.id);
  assert.deepEqual(new Set(preview.nodes.map(node => node.id)), new Set([child.id, grandchild.id]));
  const result = await h.service.research.deleteNodeSubtree(child.id, preview.nodes.map(node => node.id));
  assert.equal(result.parentNodeId, h.parent.id);
  for (const id of [child.id, grandchild.id]) assert.equal(h.store.getResearchNode(id), undefined);
  assert.equal(h.store.getResearchMessage(nested.output.id), undefined);
  assert.equal(h.store.getResearchTask(nested.task.id), undefined);
  assert.ok(h.store.getResearchMessage(source.output.id));
  assert.ok(h.store.getResearchMessage(kept.output.id));
  assert.equal(h.store.getSetting("direct_chat_request:deleted"), undefined);
  assert.equal(h.store.getSetting("explicit_child_request:deleted"), undefined);
  assert.equal(h.db.prepare("SELECT count(*) AS n FROM research_attachments").get()?.n, 1);
  assert.deepEqual(h.db.prepare("PRAGMA foreign_key_check").all(), []);
  assert.deepEqual((await search.search({ query: "独有删除测试词" })).groups, []);
  const retained = h.store.getResearchTermPreview(saved.preview.id)!;
  assert.equal(retained.content, saved.preview.content);
  assert.equal(retained.conceptNodeId, undefined);
  assert.ok(h.store.getResearchSelection(selection.id));
  assert.ok(!h.store.listAllResearchEdges().some(edge => [child.id, grandchild.id].includes(edge.fromNodeId) || [child.id, grandchild.id].includes(edge.toNodeId)));
  const regrown = await h.service.nodeGrowth.startChildNodeFromTermPreview(saved.preview.id, "grow-again");
  assert.notEqual(regrown.node.id, child.id);
  assert.equal(regrown.outputMessage.content, saved.preview.content);
  assert.equal(h.calls(), 0);
});

test("deletion rechecks the confirmed scope and busy state atomically, and cannot bypass session lifecycle", async t => {
  const h = await setup(t);
  const child = await h.child(h.parent, "子节点");
  const first = h.service.research.previewNodeDeletion(child.id);
  const added = await h.child(child, "确认后新增");
  await assert.rejects(h.service.research.deleteNodeSubtree(child.id, first.nodes.map(node => node.id)), { code: "node_deletion_changed" });
  assert.ok(h.store.getResearchNode(child.id)); assert.ok(h.store.getResearchNode(added.id));
  const ids = [child.id, added.id];
  await assert.rejects(h.service.research.deleteNodeSubtree(child.id, [child.id, child.id]), { code: "node_deletion_changed" });
  const pending = await h.turn(added, "", "queued");
  await assert.rejects(h.service.research.deleteNodeSubtree(child.id, ids), { code: "node_deletion_busy" });
  await h.store.stopResearchTask(pending.task.id);
  assert.throws(() => h.service.research.previewNodeDeletion(h.parent.id), { code: "invalid_request" });
  await h.store.updateResearchSession(h.session.id, { status: "archived" });
  await assert.rejects(h.service.research.deleteNodeSubtree(child.id, ids), { code: "session_archived" });
  await h.store.updateResearchSession(h.session.id, { status: "active" });
  await h.store.trashResearchSession(h.session.id, new Date().toISOString());
  await assert.rejects(h.service.research.deleteNodeSubtree(child.id, ids), { code: "session_in_trash" });
  await h.store.restoreResearchSession(h.session.id);
  await h.service.research.deleteNodeSubtree(child.id, ids);
  assert.ok(h.store.getResearchNode(h.parent.id));
});

test("node deletion HTTP requires authentication and the exact confirmed subtree", async t => {
  const h = await setup(t);
  const child = await h.child(h.parent, "通过接口删除");
  const auth = new LocalAuth(h.store); const token = randomUUID(); await auth.registerTrustedToken(token, "deletion-test");
  const server = createApiServer(h.service, auth); await listenOnFetchSafePort(server);
  const address = server.address(); if (!address || typeof address === "string") throw new Error("missing address");
  const base = `http://127.0.0.1:${address.port}/v1/research-nodes/${child.id}`;
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  try {
    assert.equal((await fetch(base, { method: "DELETE" })).status, 401);
    assert.equal((await fetch(base + "/deletion-preview")).status, 401);
    const preview = await (await fetch(base + "/deletion-preview", { headers })).json();
    assert.deepEqual(preview.nodes, [{ id: child.id, name: "通过接口删除" }]);
    assert.equal((await fetch(base, { method: "DELETE", headers, body: "{}" })).status, 400);
    assert.equal((await fetch(base, { method: "DELETE", headers, body: JSON.stringify({ confirmedNodeIds: [h.parent.id] }) })).status, 409);
    const deleted = await fetch(base, { method: "DELETE", headers, body: JSON.stringify({ confirmedNodeIds: [child.id] }) });
    assert.equal(deleted.status, 200); assert.deepEqual(await deleted.json(), preview);
    assert.equal((await fetch(base, { headers })).status, 404);
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
});

test("a submission waiting for its model route cannot save messages after its target node was deleted", async t => {
  const h = await setup(t);
  const child = await h.child(h.parent, "提交中的节点");
  let enter!: () => void; let release!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  h.provider.resolveTaskRoute = async () => { enter(); await gate; return { provider: "deletion-test", model: "fake", thinkingEnabled: false }; };
  const submission = h.service.research.submitMessageToNode(child.id, "迟到的问题", randomUUID());
  const rejected = assert.rejects(submission, /node was deleted/);
  await entered;
  await h.service.research.deleteNodeSubtree(child.id, [child.id]);
  release();
  await rejected;
  assert.deepEqual(h.store.listResearchMessagesByNode(child.id), []);
  assert.deepEqual(h.store.listResearchTasksByNode(child.id), []);
  assert.equal(h.calls(), 0);
});

test("deleting a document explanation child node unlinks conceptNodeId and refreshes explanation updatedAt", async t => {
  const h = await setup(t);
  const created = await h.service.documents.create({
    fileName: "unlink-ts.txt",
    mimeType: "text/plain",
    bytes: new TextEncoder().encode("Codex enables emergent ability."),
    translationMode: "none",
    idempotencyKey: "doc-unlink-updated-at",
  });
  await h.service.researchImports.processTask(created.document.importTaskId);
  const snapshot = h.store.getResearchContentSnapshot(
    h.store.getResearchAttachment(created.document.attachmentId)!.contentSnapshotId!,
  )!;
  await h.service.documents.handleImportCompleted(snapshot);
  const block = snapshot.blocks[0]!;
  const { selection } = await h.service.researchSelections.createSelection(
    created.document.sessionId,
    {
      nodeId: created.document.rootNodeId,
      anchor: {
        kind: "snapshot",
        contentSnapshotId: snapshot.id,
        blockId: block.id,
        startOffset: 0,
        endOffset: 5,
        exact: "Codex",
      },
    },
    "sel-codex-unlink",
  );
  const now = new Date().toISOString();
  const explanationId = randomUUID();
  await h.store.saveResearchDocumentExplanation({
    id: explanationId,
    documentId: created.document.id,
    sessionId: created.document.sessionId,
    nodeId: created.document.rootNodeId,
    snapshotId: snapshot.id,
    selectionId: selection.id,
    markerKey: `doc:${snapshot.id}:${block.id}:0:5:Codex`,
    marker: { text: "Codex", category: "concept", blockOrdinal: 0, startOffset: 0, endOffset: 5 },
    status: "completed",
    content: "Codex 解释正文。",
    retryable: false,
    model: {
      purpose: "chat",
      configurationSource: "injected_provider",
      configurationVersion: 1,
      provider: "deletion-test",
      model: "fake",
      apiMode: "openai_chat_completions",
    },
    createdAt: now,
    updatedAt: now,
    completedAt: now,
  });
  const child = await h.service.documents.growExplanation(explanationId, "grow-unlink-ts");
  const before = h.store.getResearchDocumentExplanation(explanationId)!;
  assert.equal(before.conceptNodeId, child.id);

  await h.service.research.deleteNodeSubtree(child.id, [child.id]);
  const after = h.store.getResearchDocumentExplanation(explanationId)!;
  assert.equal(after.conceptNodeId, undefined);
  assert.ok(after.updatedAt > before.updatedAt, `expected updatedAt ${after.updatedAt} > ${before.updatedAt}`);
  const row = h.db.prepare("SELECT updated_at FROM research_document_explanations WHERE id = ?").get(explanationId) as { updated_at: string };
  assert.equal(row.updated_at, after.updatedAt);
});
