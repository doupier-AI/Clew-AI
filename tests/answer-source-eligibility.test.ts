import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CaptureService, LocalAuth, SqliteStore, createApiServer, type ResearchGenerationProvider } from "@clew/api";
import { researchBodyVersionId, type ResearchMessageRecord, type ResearchMessageStatus, type ResearchSelectionRecord } from "@clew/capture-contracts";
import { listenOnFetchSafePort } from "./test-http-server.js";

const BODY = "这是一份受控回答。正文正常完成后才可引用。";

async function harness() {
  const root = await mkdtemp(join(tmpdir(), "clew-answer-source-"));
  const store = new SqliteStore(join(root, "clew.sqlite"));
  await store.init();
  let calls = 0;
  let beforeRoute: (() => Promise<void>) | undefined;
  const provider: ResearchGenerationProvider = {
    provider: "source-test", model: "source-test",
    async resolveTaskRoute() {
      await beforeRoute?.();
      return { provider: "source-test", model: "source-test", thinkingEnabled: false };
    },
    async *generate() { throw new Error("Legacy generation must not run"); },
    async *streamDirectChat(input) { calls++; yield BODY; input.onDone({ finishReason: "stop" }); },
  };
  const service = new CaptureService(store, join(root, "artifacts"), undefined, {
    researchProvider: provider, autoRunResearchTasks: false, autoRunResearchImports: false, autoRunRecentOrganization: false,
  });
  const auth = new LocalAuth(store);
  const token = randomUUID();
  await auth.registerTrustedToken(token, "answer-source-test");
  const server = createApiServer(service, auth);
  await listenOnFetchSafePort(server);
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Server did not bind");
  const post = (path: string, body: unknown, key = randomUUID()) => fetch(`http://127.0.0.1:${address.port}${path}`, {
    method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "Idempotency-Key": key }, body: JSON.stringify(body),
  });
  return {
    store, service, post, calls: () => calls,
    beforeRoute(callback: () => Promise<void>) { beforeRoute = callback; },
    async close() { await new Promise<void>(resolve => server.close(() => resolve())); store.close(); await rm(root, { recursive: true, force: true }); },
  };
}

async function seed(h: Awaited<ReturnType<typeof harness>>, status: ResearchMessageStatus = "completed", overrides: Partial<Pick<ResearchMessageRecord, "role" | "content" | "termPreviewId">> = {}) {
  const session = await h.service.research.createSession(undefined, randomUUID());
  const now = new Date().toISOString();
  const input = { id: randomUUID(), nodeId: session.id, sessionId: session.id, role: "user" as const, content: "解释这句话", status: "completed" as const, createdAt: now, updatedAt: now };
  const output = { ...input, id: randomUUID(), role: "assistant" as const, content: BODY, status, ...overrides };
  const task = { id: randomUUID(), nodeId: session.id, sessionId: session.id, inputMessageId: input.id, outputMessageId: output.id,
    idempotencyKey: randomUUID(), status: status === "pending" ? "queued" as const : status, retryable: false, promptVersion: "direct-chat-v1", createdAt: now, updatedAt: now };
  await h.store.createResearchTurn(session, input, output, task);
  const anchor = { kind: "message" as const, messageId: output.id, blockOrdinal: 0, startOffset: 0, endOffset: BODY.length, exact: BODY };
  return { session, output, task, anchor };
}

function counts(h: Awaited<ReturnType<typeof harness>>, sessionId: string) {
  return {
    selections: h.store.listResearchSelections(sessionId).length, nodes: h.store.listResearchNodes(sessionId).length,
    messages: h.store.listResearchMessages(sessionId).length, tasks: h.store.listResearchTasks(sessionId).length, calls: h.calls(),
  };
}

async function rejectsSource(response: Response, code = "answer_source_not_completed") {
  assert.equal(response.status, 409, await response.clone().text());
  assert.equal((await response.json() as { error: { code: string } }).error.code, code);
}

for (const status of ["pending", "streaming", "paused", "stopped", "failed"] as const) {
  test(`${status} answer cannot create a selection or a child through HTTP`, async t => {
    const h = await harness(); t.after(() => h.close());
    const { session, output, anchor } = await seed(h, status);
    const before = counts(h, session.id);
    await rejectsSource(await h.post(`/v1/research-sessions/${session.id}/selections`, { anchor }));
    for (const firstQuestion of [undefined, { content: "继续解释" }]) {
      await rejectsSource(await h.post(`/v1/research-nodes/${session.id}/children`, { source: { kind: "message", messageId: output.id }, firstQuestion }));
    }
    assert.deepEqual(counts(h, session.id), before);
    assert.equal(h.store.getResearchMessage(output.id)?.content, BODY);
    assert.equal(h.store.getResearchMessage(output.id)?.status, status);
  });
}

test("completed body can be cited before background artifacts and create exactly one first turn", async t => {
  const h = await harness(); t.after(() => h.close());
  const { session, output, anchor } = await seed(h);
  assert.equal(h.store.getBodyVersionForMessage(output.id), undefined);
  const response = await h.post(`/v1/research-sessions/${session.id}/selections`, { anchor });
  assert.equal(response.status, 201);
  const { selection } = await response.json() as { selection: ResearchSelectionRecord };
  const childKey = randomUUID();
  const request = { source: { kind: "selection", selectionId: selection.id }, firstQuestion: { content: "继续解释" } };
  const child = await h.post(`/v1/research-nodes/${session.id}/children`, request, childKey);
  assert.equal(child.status, 201, await child.clone().text());
  const accepted = await child.json() as { node: { id: string }; firstTurn: { task: { id: string } } };
  const repeated = await h.post(`/v1/research-nodes/${session.id}/children`, request, childKey);
  assert.deepEqual(await repeated.json(), accepted);
  assert.equal(h.store.listResearchTasksByNode(accepted.node.id).length, 1);
  assert.equal(h.store.listResearchMessagesByNode(accepted.node.id).filter(message => message.role === "user").length, 1);
  const quote = await h.post(`/v1/research-nodes/${session.id}/messages`, { content: `> ${BODY}\n\n解释`, selectionId: selection.id });
  assert.equal(quote.status, 202, await quote.clone().text());
  assert.equal(h.calls(), 0);
});

for (const status of ["pending", "streaming", "paused", "stopped", "failed"] as const) {
  test(`saved reference is rejected after regeneration reaches ${status}, including identical body text`, async t => {
    const h = await harness(); t.after(() => h.close());
    const { session, output, task, anchor } = await seed(h);
    await h.service.getResearchNodeView(session.id);
    const key = randomUUID();
    const response = await h.post(`/v1/research-sessions/${session.id}/selections`, { anchor }, key);
    const { selection } = await response.json() as { selection: ResearchSelectionRecord };
    await h.store.regenerateResearchTask(task);
    if (status !== "pending") {
      const running = h.store.claimResearchTask(task.id)!;
      await h.store.appendResearchTaskDelta(task.id, BODY);
      if (status === "paused") await h.store.pauseResearchTask(task.id);
      if (status === "stopped") await h.store.stopResearchTask(task.id);
      if (status === "failed") await h.store.failResearchTask(running, { code: "provider_error", message: "Controlled failure" });
    }
    assert.equal(h.store.getResearchMessage(output.id)?.status, status);
    const before = counts(h, session.id);
    await rejectsSource(await h.post(`/v1/research-sessions/${session.id}/selections`, { anchor }, key));
    for (const path of [`/v1/research-nodes/${session.id}/messages`, `/v1/research-sessions/${session.id}/messages`]) {
      await rejectsSource(await h.post(path, { content: `> ${BODY}\n\n保留我的问题`, selectionId: selection.id }));
    }
    for (const firstQuestion of [undefined, { content: "保留我的问题" }]) {
      await rejectsSource(await h.post(`/v1/research-nodes/${session.id}/children`, { source: { kind: "selection", selectionId: selection.id }, firstQuestion }));
    }
    assert.deepEqual(counts(h, session.id), before);
  });
}

for (const kind of ["selection", "message"] as const) for (const withQuestion of [false, true]) {
  test(`${kind} source is checked again after async child preparation (first question: ${withQuestion})`, async t => {
    const h = await harness(); t.after(() => h.close());
    const { session, output, task, anchor } = await seed(h);
    const response = await h.post(`/v1/research-sessions/${session.id}/selections`, { anchor });
    const { selection } = await response.json() as { selection: ResearchSelectionRecord };
    let changed = false;
    h.beforeRoute(async () => {
      if (changed) return;
      changed = true;
      await h.store.regenerateResearchTask(task);
      h.store.claimResearchTask(task.id);
      await h.store.appendResearchTaskDelta(task.id, BODY);
      await h.store.stopResearchTask(task.id);
    });
    const before = counts(h, session.id);
    await rejectsSource(await h.post(`/v1/research-nodes/${session.id}/children`, {
      source: kind === "message" ? { kind, messageId: output.id } : { kind, selectionId: selection.id },
      ...(withQuestion ? { firstQuestion: { content: "不应留下节点或任务" } } : {}),
    }));
    assert.equal(changed, true);
    assert.deepEqual(counts(h, session.id), before);
  });
}

test("changed completed body rejects the old selection even before persisted body artifacts are refreshed", async t => {
  const h = await harness(); t.after(() => h.close());
  const { session, task, anchor } = await seed(h);
  await h.service.getResearchNodeView(session.id);
  const response = await h.post(`/v1/research-sessions/${session.id}/selections`, { anchor });
  const { selection } = await response.json() as { selection: ResearchSelectionRecord };
  await h.store.regenerateResearchTask(task);
  h.store.claimResearchTask(task.id);
  await h.store.appendResearchTaskDelta(task.id, `${BODY}修改后的新正文。`);
  await h.store.completeResearchTask(task.id);
  const before = counts(h, session.id);
  await rejectsSource(await h.post(`/v1/research-nodes/${session.id}/messages`, { content: "保留我的问题", selectionId: selection.id }), "selection_source_changed");
  await rejectsSource(await h.post(`/v1/research-nodes/${session.id}/children`, { source: { kind: "selection", selectionId: selection.id } }), "selection_source_changed");
  assert.deepEqual(counts(h, session.id), before);
  // New selections bind the newly completed body even if its sidecar still describes the prior answer.
  const freshResponse = await h.post(`/v1/research-sessions/${session.id}/selections`, { anchor });
  assert.equal(freshResponse.status, 201);
  const fresh = await freshResponse.json() as { selection: ResearchSelectionRecord };
  assert.equal(fresh.selection.anchor.location?.bodyVersionId, researchBodyVersionId(task.outputMessageId, `${BODY}修改后的新正文。`));
  const accepted = await h.post(`/v1/research-nodes/${session.id}/messages`, { content: "引用新完成正文", selectionId: fresh.selection.id });
  assert.equal(accepted.status, 202, await accepted.clone().text());
});

test("completed saved explanation and ready material remain valid sources alongside a stopped answer", async t => {
  const h = await harness(); t.after(() => h.close());
  const saved = await seed(h, "completed", { termPreviewId: "saved-explanation" });
  const selected = await h.post(`/v1/research-sessions/${saved.session.id}/selections`, { anchor: saved.anchor });
  assert.equal(selected.status, 201);
  const explanation = await selected.json() as { selection: ResearchSelectionRecord };
  const explanationChild = await h.post(`/v1/research-nodes/${saved.session.id}/children`, { source: { kind: "selection", selectionId: explanation.selection.id }, firstQuestion: { content: "继续解释" } });
  assert.equal(explanationChild.status, 201, await explanationChild.clone().text());

  const { session } = await seed(h, "stopped");
  const imported = await h.service.researchImports.createImport(session.id, "完成材料.txt", "text/plain", Buffer.from(BODY), randomUUID());
  await h.service.researchImports.processTask(imported.task.id);
  const snapshot = h.store.getResearchContentSnapshot(h.store.getResearchAttachment(imported.attachment.id)!.contentSnapshotId!)!;
  const response = await h.post(`/v1/research-sessions/${session.id}/selections`, { anchor: {
    kind: "snapshot", contentSnapshotId: snapshot.id, blockId: snapshot.blocks[0]!.id, startOffset: 0, endOffset: BODY.length, exact: BODY,
  } });
  assert.equal(response.status, 201);
  const { selection } = await response.json() as { selection: ResearchSelectionRecord };
  const materialChild = await h.post(`/v1/research-nodes/${session.id}/children`, { source: { kind: "selection", selectionId: selection.id }, firstQuestion: { content: "解释材料" } });
  assert.equal(materialChild.status, 201, await materialChild.clone().text());
  const quote = await h.post(`/v1/research-nodes/${session.id}/messages`, { content: `> ${BODY}\n\n解释材料`, selectionId: selection.id });
  assert.equal(quote.status, 202, await quote.clone().text());
  assert.equal(h.calls(), 0);
});

for (const overrides of [{ role: "user" as const }, { content: " \n " }]) {
  test(`completed ${overrides.role ? "user message" : "empty body"} cannot be an answer source`, async t => {
    const h = await harness(); t.after(() => h.close());
    const { session, output, anchor } = await seed(h, "completed", overrides);
    const before = counts(h, session.id);
    await rejectsSource(await h.post(`/v1/research-sessions/${session.id}/selections`, { anchor }));
    await rejectsSource(await h.post(`/v1/research-nodes/${session.id}/children`, { source: { kind: "message", messageId: output.id } }));
    assert.deepEqual(counts(h, session.id), before);
  });
}
