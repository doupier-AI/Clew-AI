import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ResearchMessageRecord } from "@clew/capture-contracts";
import { CaptureService, MemoryStore, ResearchSessionService, SqliteStore, type ResearchGenerationProvider } from "@clew/api";

const NOW = "2026-08-01T00:00:00.000Z";
const CONTENT = "First paragraph.\n\nSecond paragraph.\n\nThird paragraph.";

test("restart recovery: persisted body versions/fragments survive, backfill stays idempotent", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "clew-bodyver-restart-svc-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const dbPath = join(root, "clew.sqlite");
  const artifacts = join(root, "artifacts");

  // 第一阶段：服务启动并完成一次生成（真实路径落版本+片段）。
  let store = new SqliteStore(dbPath);
  await store.init();
  await store.createResearchSession({ id: "session-1", title: "T", status: "active", isFavorite: false, createdAt: NOW, updatedAt: NOW }, "k-s");
  await store.createResearchNode({ id: "node-1", sessionId: "session-1", status: "active", createdAt: NOW, updatedAt: NOW }, "k-n");
  const provider = {
    provider: "fake", model: "fake-1", promptVersion: "test",
    async *streamDirectChat() { yield CONTENT; },
  };
  let service = new CaptureService(store, artifacts, undefined, { autoRunRecentOrganization: false, researchProvider: provider as never });
  const accepted = await service.research.submitMessage("session-1", "研究一下", "restart-bodyver");
  for (let i = 0; i < 200; i++) {
    if (store.getResearchTask(accepted.task.id)?.status === "completed") break;
    await new Promise((r) => setTimeout(r, 5));
  }
  const versionId = store.getBodyVersionForMessage(accepted.outputMessage.id)!.id;
  const fragCount = store.listFragmentsByMessage(accepted.outputMessage.id).length;
  assert.ok(fragCount > 0);
  await service.shutdown();
  store.close();

  // 第二阶段：重启（新 SqliteStore + 新 CaptureService），数据完好，回填无操作。
  store = new SqliteStore(dbPath);
  await store.init();
  service = new CaptureService(store, artifacts, undefined, { autoRunRecentOrganization: false, autoRunResearchTasks: false });
  const outMsg = store.getResearchMessage(accepted.outputMessage.id)!;
  const back = store.getBodyVersionForMessage(accepted.outputMessage.id);
  assert.ok(back, "body version survives restart");
  assert.strictEqual(back.id, versionId);
  assert.strictEqual(store.listFragmentsByMessage(accepted.outputMessage.id).length, fragCount);
  const rerun = await service.backfillResearchBodyVersions();
  assert.strictEqual(rerun.created, 0, "backfill after restart must not recreate existing artifacts");
  // 节点视图在新旧两态下同时可用（按消息实际归属节点取视图）。
  const view = await service.getResearchNodeView(outMsg.nodeId ?? "node-1");
  assert.ok(view.bodyVersions?.[accepted.outputMessage.id], "bodyVersions present in node view");
  assert.strictEqual("content" in view.bodyVersions![accepted.outputMessage.id], false);
  assert.strictEqual(view.bodyVersions![accepted.outputMessage.id].id, versionId);
  assert.strictEqual(view.bodyVersions![accepted.outputMessage.id].contentHash, back.contentHash);
  assert.strictEqual(service.getResearchBodyVersionView(versionId).version.content, CONTENT);
  await service.shutdown();
  store.close();
});

test("interrupted generation is recoverable and backfill self-heals a completed message lacking artifacts", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "clew-bodyver-heal-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const dbPath = join(root, "clew.sqlite");
  let store = new SqliteStore(dbPath);
  await store.init();
  await store.createResearchSession({ id: "session-1", title: "T", status: "active", isFavorite: false, createdAt: NOW, updatedAt: NOW }, "k-s");
  await store.createResearchNode({ id: "node-1", sessionId: "session-1", status: "active", createdAt: NOW, updatedAt: NOW }, "k-n");
  // 模拟一条"历史遗留"：已完成但无版本（如旧版本写入，或回填前状态）。
  const db = (store as unknown as { db(): import("node:sqlite").DatabaseSync }).db();
  const message: ResearchMessageRecord = { id: "msg-legacy", sessionId: "session-1", nodeId: "node-1", role: "assistant", content: CONTENT, status: "completed", createdAt: NOW, updatedAt: NOW };
  db.prepare("INSERT INTO research_messages (id, session_id, node_id, branch_id, role, status, created_at, updated_at, record_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .run(message.id, message.sessionId, message.nodeId!, null, message.role, message.status, message.createdAt, message.updatedAt, JSON.stringify(message));
  store.close();

  // 重启后服务自愈：回填为缺版本的已完成消息补建。
  store = new SqliteStore(dbPath);
  await store.init();
  const service = new CaptureService(store, join(root, "artifacts"), undefined, { autoRunRecentOrganization: false, autoRunResearchTasks: false });
  const result = await service.backfillResearchBodyVersions();
  assert.strictEqual(result.created, 1);
  assert.ok(store.getBodyVersionForMessage("msg-legacy"), "backfill healed the missing version");
  assert.ok(store.listFragmentsByMessage("msg-legacy").length > 0);
  await service.shutdown();
  store.close();
});

test("processTask queues pendingRerun while active without spinning and reruns cleanly after cleanup", async (t) => {
  const store = new MemoryStore();
  await store.init();
  t.after(() => store.close());

  let calls = 0;
  let markEntered!: () => void;
  const firstEntered = new Promise<void>((resolve) => { markEntered = resolve; });
  let releaseCleanup!: () => void;
  const cleanupGate = new Promise<void>((resolve) => { releaseCleanup = resolve; });

  const provider: ResearchGenerationProvider = {
    provider: "fake",
    model: "fake-1",
    async *streamDirectChat() {
      const attempt = ++calls;
      if (attempt === 1) {
        yield "partial-before-pause";
        markEntered();
        await cleanupGate;
        return;
      }
      yield "resumed-complete-body";
    },
  };

  const sessions = new ResearchSessionService(store, { provider, autoRunTasks: false, autoRunSubmittedTasks: true });
  t.after(() => sessions.shutdown());
  const session = await sessions.createSession("pendingRerun", randomUUID());
  const accepted = await sessions.submitMessage(session.id, "测试并发恢复", randomUUID(), { webSearchMode: "off" });

  await firstEntered;
  await sessions.pauseTask(accepted.task.id);
  await sessions.resumeTask(accepted.task.id);

  // Scheduled re-entry while attempt 1 is still finishing must queue pendingRerun instead of spinning.
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(calls, 1, "active task must not spin or start attempt 2 before attempt 1 exits finally");

  releaseCleanup();
  for (let i = 0; i < 200; i++) {
    if (store.getResearchTask(accepted.task.id)?.status === "completed") break;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(calls, 2);
  assert.equal(store.getResearchTask(accepted.task.id)?.status, "completed");
  assert.equal(store.getResearchMessage(accepted.outputMessage.id)?.content, "resumed-complete-body");
});

test("resumeTasks bounds concurrency to 4 and isolates throwing tasks", async (t) => {
  const store = new MemoryStore();
  await store.init();
  t.after(() => store.close());

  let active = 0;
  let maxActive = 0;
  const provider: ResearchGenerationProvider = {
    provider: "fake",
    model: "fake-1",
    async *streamDirectChat() {
      active++;
      maxActive = Math.max(maxActive, active);
      try {
        await new Promise((resolve) => setTimeout(resolve, 20));
        yield "ok";
      } finally {
        active--;
      }
    },
  };

  const sessions = new ResearchSessionService(store, { provider, autoRunTasks: false, autoRunSubmittedTasks: false });
  t.after(() => sessions.shutdown());

  const taskIds: string[] = [];
  for (let i = 0; i < 7; i++) {
    const session = await sessions.createSession(`resume-${i}`, randomUUID());
    const turn = await sessions.submitMessage(session.id, `问题 ${i}`, randomUUID(), { webSearchMode: "off" });
    taskIds.push(turn.task.id);
  }

  const total = await sessions.resumeTasks();
  assert.equal(total, 7);
  assert.equal(maxActive, 4, "resumeTasks must cap worker pool concurrency at 4");
  for (const id of taskIds) {
    assert.equal(store.getResearchTask(id)?.status, "completed");
  }

  // Isolate a throwing task so remaining queued tasks still resume cleanly.
  const isolationStore = new MemoryStore();
  await isolationStore.init();
  t.after(() => isolationStore.close());
  const isolationSessions = new ResearchSessionService(isolationStore, { provider, autoRunTasks: false, autoRunSubmittedTasks: false });
  t.after(() => isolationSessions.shutdown());

  const batch: string[] = [];
  for (let i = 0; i < 4; i++) {
    const session = await isolationSessions.createSession(`isolate-${i}`, randomUUID());
    const turn = await isolationSessions.submitMessage(session.id, `隔离 ${i}`, randomUUID(), { webSearchMode: "off" });
    batch.push(turn.task.id);
  }
  const originalProcessTask = isolationSessions.processTask.bind(isolationSessions);
  isolationSessions.processTask = async (id: string) => {
    if (id === batch[0]) throw new Error("boom");
    return originalProcessTask(id);
  };
  const attempted = await isolationSessions.resumeTasks();
  assert.equal(attempted, 4);
  for (const id of batch.slice(1)) {
    assert.equal(isolationStore.getResearchTask(id)?.status, "completed");
  }
});
