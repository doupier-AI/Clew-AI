import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { MessageProcessStep, ResearchMessageRecord, ResearchTaskRecord } from "@clew/capture-contracts";
import { LATEST_SCHEMA_VERSION, ResearchSessionService, SqliteStore } from "@clew/api";

const NOW = "2026-10-01T00:00:00.000Z";
const LATER = "2026-10-01T00:00:02.000Z";

async function makeStore(t: test.TestContext): Promise<{ store: SqliteStore; databasePath: string }> {
  const root = await mkdtemp(join(tmpdir(), "clew-process-steps-"));
  const databasePath = join(root, "clew.sqlite");
  const store = new SqliteStore(databasePath);
  await store.init();
  t.after(async () => {
    store.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  await store.createResearchSession(
    { id: "session-1", title: "T", status: "active", isFavorite: false, createdAt: NOW, updatedAt: NOW },
    "session-key",
  );
  return { store, databasePath };
}

async function seedTurn(
  store: SqliteStore,
  suffix = "1",
): Promise<{ input: ResearchMessageRecord; output: ResearchMessageRecord; task: ResearchTaskRecord }> {
  const input: ResearchMessageRecord = {
    id: `input-${suffix}`,
    sessionId: "session-1",
    nodeId: "session-1",
    role: "user",
    content: "问题",
    status: "completed",
    createdAt: NOW,
    updatedAt: NOW,
  };
  const output: ResearchMessageRecord = {
    id: `output-${suffix}`,
    sessionId: "session-1",
    nodeId: "session-1",
    role: "assistant",
    content: "",
    status: "pending",
    createdAt: NOW,
    updatedAt: NOW,
  };
  const task: ResearchTaskRecord = {
    id: `task-${suffix}`,
    sessionId: "session-1",
    nodeId: "session-1",
    inputMessageId: input.id,
    outputMessageId: output.id,
    idempotencyKey: `turn-key-${suffix}`,
    status: "queued",
    retryable: false,
    promptVersion: "direct-chat-v20-static-prefix",
    thinkingEnabled: true,
    createdAt: NOW,
    updatedAt: NOW,
  };
  const accepted = await store.createResearchTurn(store.getResearchSession("session-1")!, input, output, task);
  return { input: accepted.inputMessage, output: accepted.outputMessage, task: accepted.task };
}

test("v63 migration drops legacy research_reasoning_records, adds research_message_process_steps/node_kind/is_inherited_prefix, and replays idempotently", async (t) => {
  const { store, databasePath } = await makeStore(t);
  await seedTurn(store);
  store.close();

  const legacy = new DatabaseSync(databasePath);
  legacy.exec(`
    PRAGMA foreign_keys = OFF;
    DROP TABLE IF EXISTS research_message_process_steps;
    CREATE TABLE IF NOT EXISTS research_reasoning_records (
      id TEXT PRIMARY KEY,
      message_id TEXT NOT NULL,
      content TEXT NOT NULL
    );
    INSERT INTO settings (key, value) VALUES ('node_context_enabled', 'true');
    DELETE FROM schema_migrations WHERE version >= 63;
  `);
  legacy.close();

  const migrated = new SqliteStore(databasePath);
  await migrated.init();
  const db = new DatabaseSync(databasePath);
  assert.equal(
    (db.prepare("SELECT MAX(version) AS v FROM schema_migrations").get() as { v: number }).v,
    LATEST_SCHEMA_VERSION,
  );
  assert.equal(
    db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='research_reasoning_records'").get(),
    undefined,
    "legacy research_reasoning_records table must be dropped in v63",
  );
  assert.ok(
    db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='research_message_process_steps'").get(),
    "research_message_process_steps table must exist in v63",
  );
  assert.equal(migrated.getSetting("node_context_enabled"), undefined, "obsolete node_context settings must be cleaned");
  db.prepare("DELETE FROM schema_migrations WHERE version = 63").run();
  db.close();
  migrated.close();

  const replayed = new SqliteStore(databasePath);
  await replayed.init();
  const checked = new DatabaseSync(databasePath);
  assert.equal(
    (checked.prepare("SELECT MAX(version) AS v FROM schema_migrations").get() as { v: number }).v,
    LATEST_SCHEMA_VERSION,
  );
  checked.close();
  replayed.close();
});

test("process_steps persist chronologically, support commentary demotion, and stay strictly excluded from body projections", async (t) => {
  const { store } = await makeStore(t);
  const { output, task } = await seedTurn(store, "steps");

  store.claimResearchTask(task.id);
  await store.appendProcessStepDelta(task.id, "step-r0", 0, "reasoning_content", "先思考");
  await store.appendProcessStepDelta(task.id, "step-r0", 0, "reasoning_content", "再验证");
  const liveSteps = store.listMessageProcessSteps(output.id);
  assert.equal(liveSteps.length, 1);
  assert.equal(liveSteps[0]?.kind, "reasoning");
  await store.upsertProcessStep(task.id, {
    id: "step-r0",
    seq: 0,
    kind: "reasoning",
    reasoningKind: "reasoning_content",
    text: "先思考再验证",
    status: "completed",
    startedAt: NOW,
    completedAt: LATER,
  });

  // Simulate optimistic text streaming followed by demotion to commentary when a tool_call arrives.
  await store.appendResearchTaskDelta(task.id, "我先查一下资料。");
  const commentaryStep: Extract<MessageProcessStep, { kind: "commentary" }> = {
    id: "step-c1",
    seq: 1,
    kind: "commentary",
    text: "我先查一下资料。",
    status: "completed",
    startedAt: NOW,
    completedAt: LATER,
  };
  await store.demoteBodyToCommentary(task.id, commentaryStep);
  assert.equal(store.getResearchMessage(output.id)?.content, "", "demotion must clear optimistic body atomically");

  await store.upsertProcessStep(task.id, {
    id: "step-tc2",
    seq: 2,
    kind: "tool_call",
    toolCallId: "tc-1",
    toolName: "web_search",
    label: "联网检索",
    summary: "Clew KV Cache",
    status: "completed",
    startedAt: NOW,
    completedAt: LATER,
  });
  await store.upsertProcessStep(task.id, {
    id: "step-tr3",
    seq: 3,
    kind: "tool_result",
    toolCallId: "tc-1",
    toolName: "web_search",
    summary: "找到 1 条结果",
    itemCount: 1,
    references: [{ title: "KV Cache Note", url: "https://example.org/kv" }],
    status: "completed",
    startedAt: NOW,
    completedAt: LATER,
  });

  await store.appendResearchTaskDelta(task.id, "这是最终纯净正文。");
  await store.completeResearchTask(task.id);

  const hydrated = store.getResearchMessage(output.id)!;
  assert.equal(hydrated.content, "这是最终纯净正文。");
  assert.deepEqual(
    hydrated.processSteps?.map((s) => s.kind),
    ["reasoning", "commentary", "tool_call", "tool_result"],
  );

  // Pure body projections MUST exclude processSteps, reasoning, and commentary.
  for (const body of [
    store.getResearchMessageBody(output.id),
    store.listResearchMessageBodies("session-1").find((m) => m.id === output.id),
    store.listResearchMessageBodiesByNode("session-1").find((m) => m.id === output.id),
  ]) {
    assert.ok(body);
    assert.equal(body.content, "这是最终纯净正文。");
    assert.equal(Object.hasOwn(body, "processSteps"), false);
    assert.doesNotMatch(JSON.stringify(body), /先思考再验证|我先查一下资料|web_search/);
  }

  // Regenerating clears previous processSteps cleanly.
  await store.regenerateResearchTask(store.getResearchTask(task.id)!);
  assert.equal(store.listMessageProcessSteps(output.id).length, 0);

  // Deleting session cascades process_steps without orphans.
  assert.equal(await store.deleteResearchSession("session-1"), true);
  assert.equal(store.listMessageProcessSteps(output.id).length, 0);
});

test("process_step_delta emits monotonic offsets, appendResearchTaskDelta omits processSteps, pause finalizes running steps, and upsert guards running state", async (t) => {
  const { store } = await makeStore(t);
  const { output, task } = await seedTurn(store, "p0-fixes");

  // Guard: upsertProcessStep ignores non-running (queued) tasks.
  await store.upsertProcessStep(task.id, {
    id: "step-ignored-queued",
    seq: 0,
    kind: "stage",
    title: "不应写入",
    status: "running",
    startedAt: NOW,
  });
  assert.equal(store.listMessageProcessSteps(output.id).length, 0);

  store.claimResearchTask(task.id);
  await store.appendProcessStepDelta(task.id, "step-r0", 0, "reasoning_content", "ABC");
  await store.appendProcessStepDelta(task.id, "step-r0", 0, "reasoning_content", "DEFG");
  await store.appendProcessStepDelta(task.id, "step-r0", 0, "reasoning_content", "HI");

  const deltaEvents = store.listResearchTaskEvents(task.id).filter(
    (event): event is Extract<typeof event, { type: "process_step_delta" }> => event.type === "process_step_delta",
  );
  assert.deepEqual(
    deltaEvents.map((e) => ({ delta: e.delta, offset: e.offset })),
    [
      { delta: "ABC", offset: 0 },
      { delta: "DEFG", offset: 3 },
      { delta: "HI", offset: 7 },
    ],
  );

  // Add a running stage step as well, then append a body delta and verify delta.message omits processSteps.
  await store.upsertProcessStep(task.id, {
    id: "step-stage-1",
    seq: 1,
    kind: "stage",
    stageKey: "check_sources",
    title: "核对来源",
    status: "running",
    display: { category: "verify", icon: "check", activeLabel: "核对来源", completedLabel: "来源已核对", unit: "条" },
    startedAt: NOW,
  });
  await store.appendResearchTaskDelta(task.id, "正文片段");
  const bodyDeltaEvent = store.listResearchTaskEvents(task.id).find((event) => event.type === "delta");
  assert.ok(bodyDeltaEvent && bodyDeltaEvent.type === "delta");
  assert.equal(bodyDeltaEvent.delta, "正文片段");
  assert.equal(bodyDeltaEvent.offset, 0);
  assert.equal(bodyDeltaEvent.taskId, task.id);
  assert.equal(bodyDeltaEvent.messageId, output.id);
  assert.equal(Object.hasOwn(bodyDeltaEvent, "message"), false, "lightweight delta event must not carry full message or processSteps");

  // Body projection excludes stage steps and artifacts.
  const bodyProjection = store.getResearchMessageBody(output.id)!;
  assert.equal(Object.hasOwn(bodyProjection, "processSteps"), false);
  assert.doesNotMatch(JSON.stringify(bodyProjection), /核对来源|ABCDEFGHI/);

  // pauseResearchTask must finalize all running steps to stopped with completedAt.
  const paused = await store.pauseResearchTask(task.id);
  assert.equal(paused.status, "paused");
  const afterPause = store.listMessageProcessSteps(output.id);
  assert.equal(afterPause.length, 2);
  for (const step of afterPause) {
    assert.equal(step.status, "stopped", `step ${step.id} must be stopped on pause`);
    assert.ok(step.completedAt, `step ${step.id} must record completedAt on pause`);
  }

  // Guard: upsertProcessStep must refuse to overwrite stopped steps once task is paused or stopped.
  await store.upsertProcessStep(task.id, {
    id: "step-r0",
    seq: 0,
    kind: "reasoning",
    reasoningKind: "reasoning_content",
    text: "ABCDEFGHI",
    status: "completed",
    startedAt: NOW,
    completedAt: LATER,
  });
  assert.equal(store.listMessageProcessSteps(output.id).find((s) => s.id === "step-r0")?.status, "stopped");

  await store.stopResearchTask(task.id);
  await store.upsertProcessStep(task.id, {
    id: "step-after-stop",
    seq: 2,
    kind: "stage",
    title: "停止后写入",
    status: "completed",
    startedAt: NOW,
    completedAt: LATER,
  });
  assert.equal(store.listMessageProcessSteps(output.id).some((s) => s.id === "step-after-stop"), false);
});

test("ResearchSessionService pub/sub wakes listeners immediately for process_step_delta, upsertProcessStep, demoteBodyToCommentary, pauseResearchTask, setMessageToolsDegradedNotice, and stopResearchTask, and AbortSignal cancels cleanly", async (t) => {
  const { store } = await makeStore(t);
  const service = new ResearchSessionService(store, { autoRunTasks: false, autoRunSubmittedTasks: false });
  t.after(() => service.shutdown());
  const { task } = await seedTurn(store, "pubsub");
  store.claimResearchTask(task.id);

  const expectImmediateWake = async (targetTaskId: string, action: () => Promise<unknown>): Promise<void> => {
    const start = Date.now();
    const wait = service.waitForTaskEvent(targetTaskId, 3_000);
    await action();
    await wait;
    assert.ok(Date.now() - start < 1_000, "task event waiter must wake via pub/sub instead of waiting for timeout");
  };

  await expectImmediateWake(task.id, () => store.appendProcessStepDelta(task.id, "step-w0", 0, "reasoning_content", "思考中"));
  await expectImmediateWake(task.id, () => store.upsertProcessStep(task.id, {
    id: "step-w0",
    seq: 0,
    kind: "reasoning",
    reasoningKind: "reasoning_content",
    text: "思考中",
    status: "completed",
    startedAt: NOW,
    completedAt: LATER,
  }));
  await expectImmediateWake(task.id, () => store.demoteBodyToCommentary(task.id, {
    id: "step-w1",
    seq: 1,
    kind: "commentary",
    text: "过渡说明",
    status: "completed",
    startedAt: NOW,
    completedAt: LATER,
  }));
  await expectImmediateWake(task.id, () => store.setMessageToolsDegradedNotice(task.id, "search tools degraded"));
  await expectImmediateWake(task.id, () => store.stopResearchTask(task.id));

  const pausedTurn = await seedTurn(store, "pubsub-pause");
  store.claimResearchTask(pausedTurn.task.id);
  await expectImmediateWake(pausedTurn.task.id, () => store.pauseResearchTask(pausedTurn.task.id));

  const taskEvents = (service as unknown as { taskEvents: EventEmitter }).taskEvents;
  const preAborted = new AbortController();
  preAborted.abort();
  const preStart = Date.now();
  await service.waitForTaskEvent(pausedTurn.task.id, 5_000, preAborted.signal);
  assert.ok(Date.now() - preStart < 100);
  assert.equal(taskEvents.listenerCount(pausedTurn.task.id), 0);

  const midAbort = new AbortController();
  const midStart = Date.now();
  const pendingWait = service.waitForTaskEvent(pausedTurn.task.id, 5_000, midAbort.signal);
  assert.equal(taskEvents.listenerCount(pausedTurn.task.id), 1);
  midAbort.abort();
  await pendingWait;
  assert.ok(Date.now() - midStart < 100);
  assert.equal(taskEvents.listenerCount(pausedTurn.task.id), 0);
});
