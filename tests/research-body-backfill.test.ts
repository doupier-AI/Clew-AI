import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { deriveBodyVersion, deriveFragmentsFromBlocks, type ResearchMessageRecord, type ResearchSliceRecord } from "@clew/capture-contracts";
import { CaptureService, SqliteStore } from "@clew/api";

const NOW = "2026-08-01T00:00:00.000Z";
const CONTENT = "First paragraph.\n\nSecond paragraph.\n\nThird paragraph.";

async function createStore() {
  const root = await mkdtemp(join(tmpdir(), "clew-bodyver-svc-"));
  const dbPath = join(root, "clew.sqlite");
  const store = new SqliteStore(dbPath);
  await store.init();
  return { store, dbPath, close: async () => { store.close(); await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } };
}

function seedMessage(store: SqliteStore, messageId: string, content = CONTENT, role: "assistant" | "user" = "assistant", status: "completed" | "generating" = "completed") {
  const db = (store as unknown as { db(): import("node:sqlite").DatabaseSync }).db();
  const message: ResearchMessageRecord = { id: messageId, sessionId: "session-1", nodeId: "node-1", role, content, status: status as ResearchMessageRecord["status"], createdAt: NOW, updatedAt: NOW };
  db.prepare("INSERT INTO research_messages (id, session_id, node_id, branch_id, role, status, created_at, updated_at, record_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .run(message.id, message.sessionId, message.nodeId!, null, message.role, message.status, message.createdAt, message.updatedAt, JSON.stringify(message));
  return message;
}

function formalSlices(store: SqliteStore, messageId: string): ResearchSliceRecord[] {
  const slices: ResearchSliceRecord[] = [0, 1, 2].map((i) => ({
    id: `slice:node-1:${messageId}:${i}`, nodeId: "node-1", messageId, ordinal: i,
    title: `t${i}`, normalizedConcepts: [], sourceRefs: [], isProvisional: false, createdAt: NOW,
  }));
  void store.replaceSlicesForMessage(messageId, slices);
  return slices;
}

test("startup backfill derives body versions for completed assistant messages without calling a model", async (t) => {
  const harness = await createStore();
  t.after(() => harness.close());
  const { store } = harness;
  await store.createResearchSession({ id: "session-1", title: "T", status: "active", isFavorite: false, createdAt: NOW, updatedAt: NOW }, "k-s");
  await store.createResearchNode({ id: "node-1", sessionId: "session-1", status: "active", createdAt: NOW, updatedAt: NOW }, "k-n");
  seedMessage(store, "msg-formal");
  formalSlices(store, "msg-formal");
  seedMessage(store, "msg-plain");
  seedMessage(store, "msg-user", "a question", "user");
  seedMessage(store, "msg-pending", "", "assistant", "generating");

  // CaptureService 构造即触发 setImmediate 回填；此处直接调用保证确定性。
  const service = new CaptureService(store, join(await mkdtemp(join(tmpdir(), "clew-bodyver-art-")), "artifacts"), undefined, { autoRunRecentOrganization: false, autoRunResearchTasks: false });
  let providerCalled = 0;
  void providerCalled; // 无模型 provider 注入；若回填误调模型会抛错（无 generate）。
  const first = await service.backfillResearchBodyVersions();
  assert.ok(first.created >= 2, `expected at least msg-formal + msg-plain, got ${first.created}`);

  assert.ok(store.getBodyVersionForMessage("msg-formal"));
  assert.ok(store.getBodyVersionForMessage("msg-plain"));
  assert.strictEqual(store.getBodyVersionForMessage("msg-user"), undefined);
  assert.strictEqual(store.getBodyVersionForMessage("msg-pending"), undefined);

  // 有正式切片 → 正式片段；无切片 → 临时片段。
  const formalFrags = store.listFragmentsByMessage("msg-formal");
  assert.ok(formalFrags.length > 0 && formalFrags.every((f) => f.isProvisional === false));
  const plainFrags = store.listFragmentsByMessage("msg-plain");
  assert.ok(plainFrags.length > 0 && plainFrags.every((f) => f.isProvisional === true));
});

test("backfill is idempotent — repeated runs create no duplicates and same ids", async (t) => {
  const harness = await createStore();
  t.after(() => harness.close());
  const { store } = harness;
  await store.createResearchSession({ id: "session-1", title: "T", status: "active", isFavorite: false, createdAt: NOW, updatedAt: NOW }, "k-s");
  await store.createResearchNode({ id: "node-1", sessionId: "session-1", status: "active", createdAt: NOW, updatedAt: NOW }, "k-n");
  seedMessage(store, "msg-1");
  const service = new CaptureService(store, join(await mkdtemp(join(tmpdir(), "clew-bodyver-art-")), "artifacts"), undefined, { autoRunRecentOrganization: false, autoRunResearchTasks: false });

  const first = await service.backfillResearchBodyVersions();
  const versionId = store.getBodyVersionForMessage("msg-1")!.id;
  const fragIds = store.listFragmentsByMessage("msg-1").map((f) => f.id);
  const second = await service.backfillResearchBodyVersions();
  assert.strictEqual(first.created, 1);
  assert.strictEqual(second.created, 0, "second run must not create anything");
  assert.strictEqual(store.getBodyVersionForMessage("msg-1")!.id, versionId);
  assert.deepStrictEqual(store.listFragmentsByMessage("msg-1").map((f) => f.id), fragIds);
});

test("getResearchNodeView returns slices and bodyVersions together (coexistence)", async (t) => {
  const harness = await createStore();
  t.after(() => harness.close());
  const { store } = harness;
  await store.createResearchSession({ id: "session-1", title: "T", status: "active", isFavorite: false, createdAt: NOW, updatedAt: NOW }, "k-s");
  await store.createResearchNode({ id: "node-1", sessionId: "session-1", status: "active", createdAt: NOW, updatedAt: NOW }, "k-n");
  seedMessage(store, "msg-1");
  formalSlices(store, "msg-1");
  const service = new CaptureService(store, join(await mkdtemp(join(tmpdir(), "clew-bodyver-art-")), "artifacts"), undefined, { autoRunRecentOrganization: false, autoRunResearchTasks: false });

  const view = await service.getResearchNodeView("node-1");
  assert.ok(view.slices?.["msg-1"], "slices present");
  assert.ok(view.bodyVersions?.["msg-1"], "bodyVersions present");
  assert.strictEqual("content" in view.bodyVersions!["msg-1"], false, "node view bodyVersions summary omits content");
  const expectedVersion = deriveBodyVersion({ messageId: "msg-1", nodeId: "node-1", content: CONTENT, origin: "backfill", createdAt: NOW });
  assert.strictEqual(view.bodyVersions!["msg-1"].id, expectedVersion.id);
  assert.strictEqual(view.bodyVersions!["msg-1"].contentHash, expectedVersion.contentHash);
  assert.strictEqual(store.getBodyVersion(view.bodyVersions!["msg-1"].id)?.content, CONTENT);
  const frags = store.listFragmentsByMessage("msg-1");
  assert.ok(frags.length > 0);
});

test("getResearchNodeView replaces a stale body artifact when the completed message has been regenerated", async (t) => {
  const harness = await createStore();
  t.after(() => harness.close());
  const { store, dbPath } = harness;
  await store.createResearchSession({ id: "session-1", title: "T", status: "active", isFavorite: false, createdAt: NOW, updatedAt: NOW }, "k-s");
  await store.createResearchNode({ id: "node-1", sessionId: "session-1", status: "active", createdAt: NOW, updatedAt: NOW }, "k-n");
  const original = seedMessage(store, "msg-regenerated", "旧的已完成正文。");
  const staleVersion = deriveBodyVersion({
    messageId: original.id,
    nodeId: "node-1",
    content: original.content,
    origin: "generation",
    createdAt: NOW,
  });
  await store.createResearchBodyVersion(staleVersion);
  await store.createSemanticFragments(deriveFragmentsFromBlocks(staleVersion));

  const regenerated: ResearchMessageRecord = {
    ...original,
    content: "新的已完成正文。",
    updatedAt: "2026-08-02T00:00:00.000Z",
  };
  (store as unknown as { db(): import("node:sqlite").DatabaseSync }).db().prepare(
    "UPDATE research_messages SET updated_at = ?, record_json = ? WHERE id = ?",
  ).run(regenerated.updatedAt, JSON.stringify(regenerated), regenerated.id);
  assert.strictEqual(store.getResearchMessage(regenerated.id)?.content, regenerated.content, "fixture must expose the regenerated current message body");

  const service = new CaptureService(store, join(await mkdtemp(join(tmpdir(), "clew-bodyver-art-")), "artifacts"), undefined, { autoRunRecentOrganization: false, autoRunResearchTasks: false });
  const view = await service.getResearchNodeView("node-1");

  const expectedRegenerated = deriveBodyVersion({
    messageId: regenerated.id,
    nodeId: "node-1",
    content: regenerated.content,
    origin: "backfill",
    createdAt: NOW,
  });
  assert.strictEqual(view.messages.find((message) => message.id === regenerated.id)?.content, regenerated.content);
  assert.strictEqual(view.bodyVersions?.[regenerated.id]?.id, expectedRegenerated.id);
  assert.strictEqual(view.bodyVersions?.[regenerated.id]?.contentHash, expectedRegenerated.contentHash);
  assert.strictEqual("content" in (view.bodyVersions?.[regenerated.id] ?? {}), false);
  assert.notStrictEqual(view.bodyVersions?.[regenerated.id]?.id, staleVersion.id);
  assert.strictEqual(store.getBodyVersionForMessage(regenerated.id)?.content, regenerated.content);
  assert.strictEqual(store.getBodyVersion(staleVersion.id)?.content, original.content, "the historical body locator remains stable");

  const restored: ResearchMessageRecord = {
    ...regenerated,
    content: original.content,
    updatedAt: "2026-08-03T00:00:00.000Z",
  };
  (store as unknown as { db(): import("node:sqlite").DatabaseSync }).db().prepare(
    "UPDATE research_messages SET updated_at = ?, record_json = ? WHERE id = ?",
  ).run(restored.updatedAt, JSON.stringify(restored), restored.id);
  const restoredView = await service.getResearchNodeView("node-1");
  assert.strictEqual(restoredView.bodyVersions?.[restored.id]?.id, staleVersion.id, "reusing an identical historical body keeps its stable locator");

  store.close();
  const reopened = new SqliteStore(dbPath);
  await reopened.init();
  const restartedService = new CaptureService(reopened, join(await mkdtemp(join(tmpdir(), "clew-bodyver-art-")), "artifacts"), undefined, { autoRunRecentOrganization: false, autoRunResearchTasks: false });
  const restartedView = await restartedService.getResearchNodeView("node-1");
  assert.strictEqual(restartedView.bodyVersions?.[restored.id]?.id, staleVersion.id, "restart must read the current restored body instead of the newer-but-stale persisted row");
  assert.strictEqual(restartedView.bodyVersions?.[restored.id]?.contentHash, staleVersion.contentHash);
  assert.strictEqual(restartedService.getResearchBodyVersionView(restartedView.bodyVersions![restored.id]!.id).version.content, restored.content);
  assert.strictEqual(reopened.getBodyVersion(staleVersion.id)?.content, original.content, "restart must retain the historical body locator");
  reopened.close();
});

test("generation path persists body version + formal fragments on task completion", async (t) => {
  const harness = await createStore();
  t.after(() => harness.close());
  const { store } = harness;
  await store.createResearchSession({ id: "session-1", title: "T", status: "active", isFavorite: false, createdAt: NOW, updatedAt: NOW }, "k-s");
  await store.createResearchNode({ id: "node-1", sessionId: "session-1", status: "active", createdAt: NOW, updatedAt: NOW }, "k-n");

  // 确定性 provider：产出三段自由正文，正式切片/片段由服务层按段落块确定性派生。
  const provider = {
    provider: "fake", model: "fake-1", promptVersion: "test",
    async writeBody() { return "First paragraph.\n\nSecond paragraph.\n\nThird paragraph."; },
    async *generate() { yield "unused"; },
  };
  const service = new CaptureService(store, join(await mkdtemp(join(tmpdir(), "clew-bodyver-art-")), "artifacts"), undefined, { autoRunRecentOrganization: false, researchProvider: provider as never });

  // 通过研究服务的公开入口发起一轮研究，驱动真实 processTask。
  const accepted = await service.research.submitMessage("session-1", "研究一下", "bodyver-turn");
  const taskId = accepted.task.id;
  // 等待任务完成（autoRunResearchTasks 默认开启）。
  for (let i = 0; i < 50; i++) {
    const task = store.getResearchTask(taskId);
    if (task?.status === "completed") break;
    await new Promise((r) => setImmediate(r));
  }
  const task = store.getResearchTask(taskId);
  assert.strictEqual(task?.status, "completed");
  const version = store.getBodyVersionForMessage(accepted.outputMessage.id);
  assert.ok(version, "body version persisted on generation completion");
  assert.strictEqual(version.origin, "generation");
  const frags = store.listFragmentsByMessage(accepted.outputMessage.id);
  assert.ok(frags.length > 0 && frags.every((f) => f.isProvisional === false), "formal fragments from slices");
});

test("body_versions_backfilled_v1 skips startup full-DB rescan while explicit backfillResearchBodyVersions remains unconditional", async (t) => {
  const harness = await createStore();
  t.after(() => harness.close());
  const { store } = harness;
  await store.createResearchSession({ id: "session-1", title: "T", status: "active", isFavorite: false, createdAt: NOW, updatedAt: NOW }, "k-s");
  await store.createResearchNode({ id: "node-1", sessionId: "session-1", status: "active", createdAt: NOW, updatedAt: NOW }, "k-n");
  seedMessage(store, "msg-initial");

  const artifactsDir = join(await mkdtemp(join(tmpdir(), "clew-bodyver-art-")), "artifacts");
  const waitUntilIdle = async (service: CaptureService) => {
    for (let i = 0; i < 100 && !service.isBackgroundIdle(); i += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.equal(service.isBackgroundIdle(), true);
  };

  const scanSpy1 = t.mock.method(store, "listResearchSessions");
  const firstService = new CaptureService(store, artifactsDir, undefined, { autoRunRecentOrganization: false, autoRunResearchTasks: false });
  await waitUntilIdle(firstService);
  assert.ok(scanSpy1.mock.callCount() >= 1, "initial startup without setting performs backfill scan");
  assert.equal(store.getSetting("body_versions_backfilled_v1"), "1");
  assert.ok(store.getBodyVersionForMessage("msg-initial"));
  await firstService.shutdown();
  scanSpy1.mock.restore();

  const scanSpy2 = t.mock.method(store, "listResearchSessions");
  const secondService = new CaptureService(store, artifactsDir, undefined, { autoRunRecentOrganization: false, autoRunResearchTasks: false });
  await waitUntilIdle(secondService);
  assert.equal(scanSpy2.mock.callCount(), 0, "subsequent startup with body_versions_backfilled_v1 skips full-DB scan");
  scanSpy2.mock.restore();

  seedMessage(store, "msg-explicit", "Explicit backfill target.");
  assert.equal(store.getBodyVersionForMessage("msg-explicit"), undefined);
  const explicit = await secondService.backfillResearchBodyVersions();
  assert.equal(explicit.created, 1, "explicit backfillResearchBodyVersions remains unconditional");
  assert.ok(store.getBodyVersionForMessage("msg-explicit"));
  await secondService.shutdown();
});
