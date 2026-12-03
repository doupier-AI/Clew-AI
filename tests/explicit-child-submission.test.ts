import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { CaptureService, LocalAuth, SqliteStore, createApiServer, type ResearchGenerationProvider } from "@clew/api";
import { ModelGateway, ModelProviderHttpError } from "@clew/model-gateway";
import type { CreateExplicitResearchChildInput, ExplicitResearchChildAccepted, ResearchTurnAccepted } from "@clew/capture-contracts";
import { listenOnFetchSafePort } from "./test-http-server.js";

async function harness(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "clew-child-submission-"));
  const dbPath = join(root, "clew.sqlite");
  const store = new SqliteStore(dbPath);
  await store.init();
  const calls: { taskId: string; messages: string[] }[] = [];
  const provider: ResearchGenerationProvider = {
    provider: "child-contract", model: "controlled", supportsNativeWebSearch: true,
    async resolveTaskRoute() { return { provider: "child-contract", model: "controlled", thinkingEnabled: false, nativeWebSearchSupported: true }; },
    async *generate() { throw new Error("legacy runner must not execute"); },
    async *streamDirectChat(input) {
      calls.push({ taskId: input.task.id, messages: input.messages.map(message => message.content) });
      if (input.task.webSearchMode === "required") await input.onWebSearch?.({ id: "controlled-search", status: "completed", query: "controlled" });
      if (input.messages.at(-1)?.content.includes("FAIL_ONCE") && (input.task.generationAttempt ?? 1) === 1) throw new ModelProviderHttpError("controlled failure", 400);
      yield "回答来源中的可验证结论。";
      if (input.task.webSearchMode === "required") input.onCitation?.({ id: "controlled-source", title: "controlled", url: "https://example.com/controlled" }, { id: "controlled-citation", sourceId: "controlled-source", startOffset: 0, endOffset: 2 });
      input.onDone({ finishReason: "stop" });
    },
  };
  const gateway = new ModelGateway({ name: "child-context-contract", defaultModel: "controlled", async complete(request) {
    const data = JSON.parse(request.envelope?.messages.find(message => message.role === "user")?.content ?? "{}");
    const content = data.titleCatalog || data.readOriginals
      ? JSON.stringify({ selectedRoundIds: [], adoptOrigin: Boolean(data.origin), sufficient: true, missingInformation: [] }) : "首次实际问题标题";
    return { content, model: "controlled", finishReason: "stop" };
  } });
  const service = new CaptureService(store, join(root, "artifacts"), gateway, {
    researchProvider: provider, autoRunResearchTasks: false, autoRunResearchImports: false, autoRunRecentOrganization: false,
  });
  const auth = new LocalAuth(store);
  const token = randomUUID();
  await auth.registerTrustedToken(token, "test");
  const server = createApiServer(service, auth);
  await listenOnFetchSafePort(server);
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no server");
  const post = async (parent: string, input: CreateExplicitResearchChildInput, key = randomUUID()) => {
    const response = await fetch(`http://127.0.0.1:${address.port}/v1/research-nodes/${parent}/children`, {
      method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "Idempotency-Key": key }, body: JSON.stringify(input),
    });
    return { status: response.status, body: await response.json() as ExplicitResearchChildAccepted & { error?: { code: string } } };
  };
  const session = await service.research.createSession("首问合同", randomUUID());
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  return { root, dbPath, store, service, session, calls, post };
}

test("direct creation and first question are atomic, replayable after reopen, and distinguish changed requests", async t => {
  const h = await harness(t);
  const empty = await h.post(h.session.id, { source: { kind: "direct" } });
  assert.equal(empty.status, 201);
  assert.equal(empty.body.node.displayName, "新节点");
  assert.equal(empty.body.firstTurn, undefined);
  assert.deepEqual(h.store.listResearchMessagesByNode(empty.body.node.id), []);
  assert.equal(h.calls.length, 0);
  const key = randomUUID();
  const input: CreateExplicitResearchChildInput = { source: { kind: "direct" }, firstQuestion: { content: "子节点实际问题", webSearchMode: "required", thinkingEnabled: false } };
  const responses = await Promise.all([h.post(empty.body.node.id, input, key), h.post(empty.body.node.id, input, key)]);
  const accepted = responses[0]!.body;
  assert.ok(responses.every(response => response.status === 201 && response.body.node.id === accepted.node.id && response.body.firstTurn!.task.id === accepted.firstTurn!.task.id));
  assert.equal(h.store.listChildNodes(empty.body.node.id).length, 1);
  assert.equal(h.store.listResearchMessagesByNode(accepted.node.id).length, 2);
  assert.equal(accepted.firstTurn!.task.webSearchMode, "required");
  assert.equal(accepted.firstTurn!.inputMessage.content, "子节点实际问题");
  assert.equal(accepted.firstTurn!.outputMessage.content, "");
  const otherConnection = new SqliteStore(h.dbPath);
  await otherConnection.init();
  const request = JSON.parse(otherConnection.getSetting(`explicit_child_request:${h.session.id}:${key}`)!).request;
  assert.equal(otherConnection.findExplicitResearchChildRequest(h.session.id, key, request)!.firstTurn!.task.id, accepted.firstTurn!.task.id);
  otherConnection.close();
  assert.equal((await h.post(h.session.id, input, key)).status, 409);
  assert.equal((await h.post(empty.body.node.id, { ...input, firstQuestion: { content: "换了问题" } }, key)).status, 409);
  assert.equal((await h.post(empty.body.node.id, { source: { kind: "direct" }, firstQuestion: { content: "  " } })).status, 400);
  await h.service.research.processTask(accepted.firstTurn!.task.id);
  assert.equal(h.store.getResearchTask(accepted.firstTurn!.task.id)!.status, "completed", JSON.stringify(h.store.getResearchTask(accepted.firstTurn!.task.id)!.error));
  assert.equal(h.store.getResearchNode(accepted.node.id)!.displayName, "首次实际问题标题");
  assert.equal((await h.post(empty.body.node.id, input, key)).body.firstTurn!.task.id, accepted.firstTurn!.task.id);
  assert.equal(h.calls.length, 1);
  await h.service.research.trashSession(h.session.id);
  await h.service.research.deleteSession(h.session.id);
  assert.equal(h.store.getSetting(`explicit_child_request:${h.session.id}:${key}`), undefined);
});

test("a transaction failure leaves no child, messages, relation or receipt, then the same request succeeds", async t => {
  const h = await harness(t);
  const key = randomUUID();
  const input: CreateExplicitResearchChildInput = { source: { kind: "direct" }, firstQuestion: { content: "可原子回滚的问题" } };
  const store = h.store as any;
  const original = store.insertResearchTask;
  store.insertResearchTask = () => { throw new Error("controlled insert failure"); };
  const failed = await h.post(h.session.id, input, key);
  assert.equal(failed.status, 500);
  assert.equal(h.store.listChildNodes(h.session.id).length, 0);
  assert.equal(h.store.listResearchMessages(h.session.id).length, 0);
  assert.equal(h.store.listAllResearchEdges().length, 0);
  assert.equal(h.store.getSetting(`explicit_child_request:${h.session.id}:${key}`), undefined);
  store.insertResearchTask = original;
  const accepted = await h.post(h.session.id, input, key);
  assert.equal(accepted.status, 201);
  assert.equal(h.store.listResearchMessagesByNode(accepted.body.node.id).length, 2);
});

test("quoted questions cannot create children; direct child questions retain explicit materials and retry identity", async t => {
  const h = await harness(t);
  const importText = async (name: string, text: string) => {
    const imported = await h.service.researchImports.createImport(h.session.id, name, "text/plain", Buffer.from(text), randomUUID());
    await h.service.researchImports.processTask(imported.task.id);
    return h.store.getResearchAttachment(imported.attachment.id)!.contentSnapshotId!;
  };
  const historical = await importText("历史.txt", "父附件唯一内容旧系统321");
  const explicit = await importText("本轮.txt", "本轮显式附件唯一内容913");
  const parent = await h.service.research.submitMessageToNode(h.session.id, "父节点问题", randomUUID(), { contentSnapshotIds: [historical] });
  await h.service.research.processTask(parent.task.id);
  const answer = h.store.getResearchMessage(parent.outputMessage.id)!;
  const selected = await h.service.researchSelections.createSelection(h.session.id, { anchor: { kind: "message", messageId: answer.id, blockOrdinal: 0, startOffset: 0, endOffset: answer.content.length, exact: answer.content } }, randomUUID());
  const rejected = await h.post(h.session.id, { source: { kind: "selection", selectionId: selected.selection.id }, firstQuestion: { content: "FAIL_ONCE 实际问题", contentSnapshotIds: [explicit] } });
  assert.equal(rejected.status, 400);
  assert.equal(h.store.listChildNodes(h.session.id).length, 0);
  const accepted = await h.post(h.session.id, { source: { kind: "direct" }, firstQuestion: { content: "FAIL_ONCE 实际问题", contentSnapshotIds: [explicit] } });
  assert.equal(accepted.status, 201);
  const turn = accepted.body.firstTurn!;
  assert.deepEqual(turn.inputMessage.materialReferences!.map(ref => ref.contentSnapshotId), [explicit]);
  assert.equal(turn.inputMessage.selectionReference, undefined);
  await h.service.research.processTask(turn.task.id);
  assert.equal(h.store.getResearchTask(turn.task.id)!.status, "failed");
  const modelInput = JSON.stringify(h.calls.at(-1));
  assert.match(modelInput, /本轮显式附件唯一内容913/);
  assert.doesNotMatch(modelInput, /父附件唯一内容旧系统321/);
  const retry = await h.service.research.retryTask(turn.task.id);
  await h.service.research.processTask(retry.id);
  assert.equal(h.store.getResearchTask(turn.task.id)!.status, "completed");
  assert.equal(h.store.getResearchTask(turn.task.id)!.generationAttempt, 2);
  assert.equal(h.store.listResearchMessagesByNode(accepted.body.node.id).length, 2);
  assert.equal(h.store.listChildNodes(h.session.id).length, 1);
  assert.equal(h.store.getResearchNode(accepted.body.node.id)!.originSelectionId, undefined);
  assert.equal((await h.post(h.session.id, { source: { kind: "direct" }, firstQuestion: { content: "坏附件", contentSnapshotIds: ["missing"] } })).status, 400);
  assert.equal(h.store.listChildNodes(h.session.id).length, 1);
});
