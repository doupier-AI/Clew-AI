import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CaptureService, LocalAuth, SqliteStore, createApiServer } from "@clew/api";
import type { ResearchSessionRecord, ResearchTaskRecord } from "@clew/capture-contracts";
import { listenOnFetchSafePort } from "./test-http-server.js";

async function harness() {
  const root = await mkdtemp(join(tmpdir(), "clew-chat-runs-"));
  const store = new SqliteStore(join(root, "clew.sqlite"));
  await store.init();
  const auth = new LocalAuth(store);
  const token = `chat-runs-${randomUUID()}`;
  await auth.registerTrustedToken(token, "chat-runs");
  const service = new CaptureService(store, join(root, "artifacts"), undefined, { autoRunResearchTasks: false });
  const server = createApiServer(service, auth);
  await listenOnFetchSafePort(server);
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("server did not bind");
  return {
    root, store, server, token, base: `http://127.0.0.1:${address.port}`,
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    },
  };
}

async function seedTask(store: SqliteStore, session: ResearchSessionRecord, promptVersion: string): Promise<ResearchTaskRecord> {
  const now = new Date().toISOString();
  const inputId = randomUUID();
  const outputId = randomUUID();
  const task: ResearchTaskRecord = {
    id: randomUUID(), sessionId: session.id, nodeId: session.id, inputMessageId: inputId, outputMessageId: outputId,
    idempotencyKey: randomUUID(), status: "queued", retryable: false, provider: "safe-provider", model: "safe-model",
    promptVersion, generationAttempt: 1, webSearchMode: "off", createdAt: now, updatedAt: now,
  };
  await store.createResearchTurn(
    session,
    { id: inputId, sessionId: session.id, nodeId: session.id, role: "user", content: "SECRET USER BODY", status: "completed", createdAt: now, updatedAt: now },
    { id: outputId, sessionId: session.id, nodeId: session.id, role: "assistant", content: "SECRET ASSISTANT BODY", status: "pending", createdAt: now, updatedAt: now },
    task,
  );
  return task;
}

test("formal chat run records include only compatible direct-chat tasks and strict allow-listed fields", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const session = await h.store.createResearchSession({
    id: randomUUID(), title: "secret session title", status: "active", isFavorite: false,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  }, randomUUID());
  const chat = await seedTask(h.store, session, "direct-chat-v0-compat");
  h.store.claimResearchTask(chat.id, "safe-provider", "safe-model", chat.promptVersion);
  await h.store.appendDirectChatActivity(chat.id, {
    stage: "requesting_model", status: "started", generationAttempt: 1, route: "disabled",
    usedFallback: false, callCount: 0, sourceCount: 0, elapsedMs: 0,
  });
  await h.store.appendDirectChatActivity(chat.id, {
    stage: "requesting_model", status: "completed", generationAttempt: 1, route: "disabled",
    usedFallback: false, callCount: 0, sourceCount: 0, elapsedMs: 12,
  });
  await h.store.appendDirectChatActivity(chat.id, {
    stage: "generating_answer", status: "started", generationAttempt: 1, route: "disabled",
    usedFallback: false, callCount: 0, sourceCount: 0, elapsedMs: 0,
  });
  await h.store.appendDirectChatActivity(chat.id, {
    stage: "generating_answer", status: "completed", generationAttempt: 1, route: "disabled",
    usedFallback: false, callCount: 0, sourceCount: 0, elapsedMs: 34,
  });
  for (const status of ["started", "completed"] as const) {
    await h.store.appendDirectChatActivity(chat.id, {
      stage: "calling_tool", status, generationAttempt: 1, route: "disabled", usedFallback: false,
      callCount: 0, sourceCount: 0, elapsedMs: 35, context: { summary: "SECRET SOURCE DECISION",
        sources: [{ nodeId: session.id, messageId: chat.outputMessageId, title: "SECRET SOURCE TITLE" }] },
    });
  }
  await h.store.completeResearchTask(chat.id, "stop", {
    provider: "safe-provider", model: "safe-model", accessChannel: "direct", webSearchRoute: "disabled", usedFallback: false,
  });
  const persisted = h.store.getResearchTask(chat.id)!;
  (h.store as unknown as { db(): import("node:sqlite").DatabaseSync }).db()
    .prepare("UPDATE research_tasks SET record_json = ? WHERE id = ?")
    .run(JSON.stringify({ ...persisted, error: { code: "SECRET_ERROR_CODE", message: "SECRET ERROR MESSAGE" } }), chat.id);
  await seedTask(h.store, session, "research-answer-v9");

  const headers = { Authorization: `Bearer ${h.token}` };
  const listResponse = await fetch(`${h.base}/v1/chat-run-records`, { headers });
  assert.equal(listResponse.status, 200);
  const list = await listResponse.json() as { items: Array<Record<string, unknown>> };
  assert.deepEqual(list.items.map((item) => item.id), [chat.id]);

  const detailResponse = await fetch(`${h.base}/v1/chat-run-records/${chat.id}`, { headers });
  assert.equal(detailResponse.status, 200);
  const detail = await detailResponse.json() as Record<string, unknown>;
  assert.deepEqual(Object.keys(detail).sort(), [
    "accessChannel", "activity", "actualModel", "completedAt", "createdAt", "durationMs", "generationAttempt", "id",
    "latestStage", "searchCallCount", "sessionState", "sourceCount", "startedAt", "status", "usedFallback", "webSearchRoute",
  ].sort());
  assert.deepEqual(Object.keys((detail.activity as Array<Record<string, unknown>>)[0]).sort(), [
    "elapsedMs", "route", "searchCallCount", "sourceCount", "stage", "status", "usedFallback",
  ].sort());
  const serialized = JSON.stringify(detail);
  for (const forbidden of ["SECRET USER BODY", "SECRET ASSISTANT BODY", "SECRET SOURCE DECISION", "SECRET SOURCE TITLE", "secret session title", "SECRET_ERROR_CODE", "SECRET ERROR MESSAGE", "promptVersion", "query", "url", "reasoning", "toolCallId", "toolOutput", "contextAssembly", "evidence", "citationAttribution"]) {
    assert.equal(serialized.toLowerCase().includes(forbidden.toLowerCase()), false, forbidden);
  }

  assert.equal((await fetch(`${h.base}/v1/chat-run-records?limit=0`, { headers })).status, 400);
  assert.equal((await fetch(`${h.base}/v1/chat-run-records?cursor=not-a-cursor`, { headers })).status, 400);

  const legacy = await fetch(`${h.base}/v1/chat-run-records/${randomUUID()}`, { headers });
  assert.equal(legacy.status, 404);
});

test("chat run record export uses the same strict projection and reports current session lifecycle", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const now = new Date().toISOString();
  const session = await h.store.createResearchSession({ id: randomUUID(), title: "private", status: "archived", isFavorite: true, createdAt: now, updatedAt: now }, randomUUID());
  const chat = await seedTask(h.store, session, "direct-chat-v1");
  await h.store.stopResearchTask(chat.id);
  await h.store.trashResearchSession(session.id, new Date().toISOString());

  const response = await fetch(`${h.base}/v1/chat-run-records/export`, { headers: { Authorization: `Bearer ${h.token}` } });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-disposition") ?? "", /clew-chat-run-records-/);
  const lines = (await response.text()).trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.equal(lines[0].formatVersion, "clew.chat-run-records.v1");
  assert.equal((lines[1].record as Record<string, unknown>).sessionState, "trashed");
  assert.equal(lines.at(-1)?.complete, true);
  assert.equal(JSON.stringify(lines).includes("private"), false);
});

test("chat run records preserve activity and execution telemetry after D6 terminal delta pruning", async () => {
  const { ChatRunRecordsService, MemoryStore, ResearchSessionService } = await import("@clew/api");
  const store = new MemoryStore();
  await store.init();
  try {
    const research = new ResearchSessionService(store, { autoRunTasks: false, autoRunSubmittedTasks: false });
    const session = await research.createSession("Telemetry retention", randomUUID());

    const runScenario = async (outcome: "completed" | "failed" | "stopped") => {
      const turn = await research.submitMessageToNode(session.id, `prompt-${outcome}`, randomUUID(), {
        webSearchMode: "off",
        thinkingEnabled: false,
      });
      store.claimResearchTask(turn.task.id, "test-provider", "test-model", "direct-chat-v1");
      await store.appendDirectChatActivity(turn.task.id, {
        stage: "requesting_model",
        status: "started",
        generationAttempt: 1,
        route: "disabled",
        usedFallback: false,
        callCount: 0,
        sourceCount: 0,
        elapsedMs: 15,
      });
      await store.appendResearchTaskExecutionEvent(turn.task.id, { stage: "drafting", status: "completed" });
      await store.appendProcessStepDelta(turn.task.id, `step-${outcome}`, 1, "summary", "reasoning chunk");
      await store.appendResearchTaskDelta(turn.task.id, "body chunk");

      if (outcome === "completed") {
        await store.completeResearchTask(turn.task.id, "stop");
      } else if (outcome === "failed") {
        await store.failResearchTask(store.getResearchTask(turn.task.id)!, { code: "provider_error", message: "failed" });
      } else {
        await store.stopResearchTask(turn.task.id);
      }

      const events = store.listResearchTaskEvents(turn.task.id);
      assert.equal(events.some((event) => event.type === "delta" || event.type === "process_step_delta"), false);
      assert.ok(events.some((event) => event.type === "activity"));
      assert.ok(events.some((event) => event.type === "execution"));
      assert.ok(events.some((event) => event.type === outcome));
      return turn.task.id;
    };

    const completedId = await runScenario("completed");
    const failedId = await runScenario("failed");
    const stoppedId = await runScenario("stopped");

    const records = new ChatRunRecordsService(store);
    const list = records.list({ limit: 10 });
    assert.equal(list.items.length, 3);
    for (const id of [completedId, failedId, stoppedId]) {
      const detail = records.get(id);
      assert.ok(detail);
      assert.equal(detail.activity.length, 1);
      assert.equal(detail.activity[0]?.stage, "requesting_model");
      assert.equal(detail.latestStage, "requesting_model");
    }
    assert.equal(records.all().length, 3);
  } finally {
    store.close();
  }
});
