import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { CaptureService, SqliteStore, LocalAuth, createApiServer, LATEST_SCHEMA_VERSION, LearningMemoryService, isMeaninglessMemoryInput, matchKnowledge, memoryKeywords, type LearningMemoryProvider, type ResearchGenerationProvider } from "@clew/api";
import { parseLearningKnowledge } from "@clew/model-gateway";
import type { MemoryModel, ResearchTaskRecord } from "@clew/capture-contracts";
import { researchBodyVersionId, deriveMessageBlocks } from "@clew/capture-contracts";
import { listenOnFetchSafePort } from "./test-http-server.js";

const model: MemoryModel = { purpose: "auxiliary", configurationSource: "injected_provider", configurationVersion: 1, provider: "test", model: "memory-test", apiMode: "openai_chat_completions" };
const knowledge = JSON.stringify({ units: [{ title: "精确率与召回率", summary: "精确率是预测为正的样本中实际为正的比例；召回率是实际为正的样本中被找出的比例。" }] });
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; }
async function harness(t: TestContext, recognize: LearningMemoryProvider["recognize"] = async () => knowledge, select?: LearningMemoryProvider["select"]) {
  const root = await mkdtemp(join(tmpdir(), "clew-memory-test-"));
  const store = new SqliteStore(join(root, "clew.sqlite")); await store.init();
  const received: string[] = [];
  const receivedMessages: Array<Array<{ role: string; content: string }>> = [];
  let fail = false;
  const provider: ResearchGenerationProvider = { provider: "test", model: "chat-test", async *generate() { throw new Error("retired"); },
    async *streamDirectChat(input) {
      received.push(input.messages.at(-1)!.content);
      receivedMessages.push(input.messages.map((m) => ({ role: m.role, content: m.content })));
      if (fail) { yield "失败前用户已经看见的解释。"; throw new Error("offline"); }
      yield "精确率关注查得准，召回率关注查得全。";
      input.onDone({ finishReason: "stop" });
    } };
  const service = new CaptureService(store, join(root, "artifacts"), undefined, { researchProvider: provider,
    memoryProvider: { model: () => model, recognize, select }, autoRunResearchTasks: false });
  t.after(async () => { await service.shutdown().catch(() => undefined); store.close(); await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  const session = await service.research.createSession("学习", randomUUID());
  const submit = (content: string, nodeId = session.id, key = randomUUID()) => service.research.submitMessageToNode(nodeId, content, key, { webSearchMode: "off" });
  const first = await submit("精确率和召回率有什么区别？"); await service.research.processTask(first.task.id);
  const understanding = async () => {
    const turn = await submit("预测为正的十个有八个真正例，精确率是 80%；实际十六个正例找出八个，召回率是 50%。");
    return { turn, task: store.memory.tasks(session.id).at(-1)! };
  };
  return { root, store, service, session, received, receivedMessages, provider, submit, first, understanding, fail: (value: boolean) => { fail = value; } };
}

test("memory runs independently, atomically saves units and consumes notifications only once", async t => {
  const gate = deferred<string>();
  const h = await harness(t, () => gate.promise);
  assert.equal(h.store.memory.tasks().length, 0, "no previous assistant means no recognition");
  const { turn, task } = await h.understanding();
  const pending = h.service.memory.process(task.id);
  await h.service.research.processTask(turn.task.id);
  assert.equal(h.store.getResearchTask(turn.task.id)?.status, "completed");
  assert.equal(h.store.memory.task(task.id)?.status, "running");
  assert.deepEqual(h.service.memory.notifications(h.session.id, false), []);
  gate.resolve(knowledge); await pending;
  assert.equal(h.store.memory.task(task.id)?.status, "completed");
  const [unit] = h.service.memory.list(); assert.ok(unit);
  assert.equal("terms" in unit, false, "saving knowledge must not queue a knowledge-specific extraction");
  assert.equal(unit.source.assistantMessageId, h.first.outputMessage.id);
  assert.equal(unit.source.userMessageId, turn.inputMessage.id);
  assert.equal(h.service.memory.detail(unit.id).sourceStatus, "available");
  assert.equal("terms" in h.service.memory.detail(unit.id).knowledge, false, "browsing knowledge is read-only");
  assert.equal(h.service.memory.list("召回率").length, 1);
  assert.equal(h.service.memory.list("不存在").length, 0);
  assert.equal(h.service.memory.notifications(h.session.id, false).length, 1);
  assert.equal(h.service.memory.notifications(h.session.id, false).length, 0);
  h.service.memory.enqueue(turn.task); await h.service.memory.process(task.id); h.service.memory.retry(task.id);
  assert.equal(h.service.memory.list().length, 1);
  assert.equal(h.store.memory.tasks().length, 1);
  assert.doesNotMatch(h.store.getResearchMessage(turn.outputMessage.id)!.content, /units|summary|clew_learning/);
});

test("empty, invalid and failed output are different terminal results; retry preserves identity", async t => {
  let output = "broken";
  const h = await harness(t, async () => output);
  const { turn, task } = await h.understanding();
  await h.service.memory.process(task.id);
  assert.equal(h.store.memory.task(task.id)?.error, "invalid_output");
  assert.equal(h.service.memory.list().length, 0);
  output = '{"units":[]}'; h.service.memory.retry(task.id); await h.service.memory.process(task.id);
  assert.equal(h.store.memory.task(task.id)?.status, "completed");
  assert.equal(h.service.memory.notifications(h.session.id, false).length, 0);
  await h.service.research.processTask(turn.task.id);
  const next = await h.submit("我理解精确率了"); const nextTask = h.store.memory.tasks().at(-1)!;
  output = knowledge; await h.service.memory.process(nextTask.id); await h.service.research.processTask(next.task.id);
  assert.equal(h.service.memory.list().length, 1);
  assert.throws(() => parseLearningKnowledge('{"units":[{"title":"x","summary":"y","score":1}]}'));
  assert.equal(parseLearningKnowledge(JSON.stringify({ units: Array.from({ length: 30 }, (_, i) => ({ title: `t${i}`, summary: "正文" })) })).length, 30);
});

test("trashing source invalidates in-flight recognition; source trash/deletion cannot expose original text", async t => {
  const gate = deferred<string>(); const h = await harness(t, () => gate.promise);
  const { turn, task } = await h.understanding(); const pending = h.service.memory.process(task.id);
  await h.service.research.processTask(turn.task.id);
  await h.service.research.trashSession(h.session.id);
  gate.resolve(knowledge); await pending;
  assert.equal(h.store.memory.task(task.id)?.status, "invalidated"); assert.equal(h.service.memory.list().length, 0);
  await h.service.research.restoreSession(h.session.id);
  const next = await h.understanding();
  await h.service.memory.process(next.task.id);
  const unit = h.service.memory.list()[0]!;
  await h.service.research.processTask(next.turn.task.id);
  await h.service.research.trashSession(h.session.id);
  assert.equal(h.service.memory.detail(unit.id).sourceStatus, "trashed");
  assert.throws(() => h.service.memory.view(h.session.id));
  await h.service.research.deleteSession(h.session.id);
  assert.equal(h.service.memory.detail(unit.id).sourceStatus, "deleted");
  assert.equal(h.service.memory.list().length, 1);
  assert.equal(h.store.getResearchMessage(next.task.source.userMessageId), undefined);
});

test("context freezes on submission, failure retries reuse it, regeneration refreshes and forgetting filters all new calls", async t => {
  const h = await harness(t);
  const { turn, task } = await h.understanding(); await h.service.research.processTask(turn.task.id);
  const beforeSave = await h.submit("精确率如何影响 F1？");
  assert.equal(beforeSave.task.executionIntent?.memoryKnowledge, undefined);
  assert.deepEqual(await h.service.memory.select(h.session.id, "精确率如何影响 F1？"), []);
  assert.deepEqual(h.service.memory.search("精确率"), []);
  await h.service.memory.process(task.id);
  const unit = h.service.memory.list()[0]!;
  await h.service.research.processTask(beforeSave.task.id);
  assert.doesNotMatch(h.received.at(-1)!, /learning_memory/);
  const adopted = await h.submit("精确率如何影响 F1？");
  assert.equal(adopted.task.executionIntent?.memoryKnowledge, undefined);
  assert.deepEqual((await h.service.memory.select(h.session.id, "精确率如何影响 F1？")).map(item => item.id), [unit.id]);
  assert.deepEqual(h.service.memory.search("精确率").map(item => item.id), [unit.id]);
  h.fail(true); await h.service.research.processTask(adopted.task.id);
  assert.equal(h.store.getResearchTask(adopted.task.id)?.status, "failed");
  const retry = await h.service.research.retryTask(adopted.task.id);
  assert.deepEqual(retry.executionIntent, adopted.task.executionIntent);
  h.fail(false); await h.service.research.processTask(retry.id);
  assert.equal(h.store.getResearchTask(retry.id)?.status, "completed");
  const unrelated = await h.submit("火山爆发的成因是什么？");
  assert.equal(unrelated.task.executionIntent?.memoryKnowledge, undefined);
  assert.deepEqual(await h.service.memory.select(h.session.id, "火山爆发的成因是什么？"), []);
  assert.deepEqual(h.service.memory.search("火山爆发"), []);
  await h.service.research.processTask(unrelated.task.id);
  const pending = await h.submit("请从头解释精确率");
  assert.deepEqual((await h.service.memory.select(h.session.id, "请从头解释精确率")).map(item => item.id), [unit.id]);
  assert.deepEqual(h.service.memory.search("精确率").map(item => item.id), [unit.id]);
  h.service.memory.forget(unit.id);
  assert.deepEqual(await h.service.memory.select(h.session.id, "请从头解释精确率"), []);
  assert.deepEqual(h.service.memory.search("精确率"), []);
  await h.service.research.processTask(pending.task.id);
  assert.doesNotMatch(h.received.at(-1)!, /learning_memory/);
  const regenerated = await h.service.research.regenerateTask(pending.task.id);
  assert.equal(regenerated.executionIntent?.memoryKnowledge, undefined);
  await h.service.memory.process(task.id); h.service.memory.enqueue(turn.task);
  assert.equal(h.service.memory.list().length, 0, "forgotten source never resurrects");
  await h.service.research.processTask(regenerated.id);
  assert.equal(h.store.getResearchTask(regenerated.id)?.status, "completed");
  const newExpression = await h.understanding();
  await h.service.memory.process(newExpression.task.id);
  assert.equal(h.service.memory.list().length, 1, "a future real expression may create a new unit on the same topic");
});

test("independent conversation atomically owns the selected knowledge as a normal opening turn and is idempotent", async t => {
  const h = await harness(t); const { turn, task } = await h.understanding();
  await h.service.research.processTask(turn.task.id); await h.service.memory.process(task.id);
  const unit = h.service.memory.list()[0]!;
  const key = randomUUID(); const session = await h.service.memory.createConversation(unit.id, key);
  assert.notEqual(session.id, h.session.id);
  assert.equal((await h.service.memory.createConversation(unit.id, key)).id, session.id);
  const opening = h.store.listResearchMessageBodiesByNode(session.id);
  assert.deepEqual(opening.map(message => message.role), ["user", "assistant"]);
  assert.match(opening[0]!.content, /从已掌握的知识/);
  assert.equal(opening[1]!.content, unit.summary);
  const savedTask = h.store.listResearchTasksByNode(session.id)[0]!;
  assert.equal(savedTask.promptVersion, "knowledge-origin-v1");
  assert.equal(savedTask.status, "completed");
  assert.equal(h.store.listResearchTasksByNode(session.id).length, 1);
  assert.ok(h.store.getResearchTermMarkerTaskByMessage(opening[1]!.id), "opening the conversation queues normal marker extraction");
  assert.equal(h.store.getResearchNode(session.id)?.parentNodeId, undefined);
  assert.equal(h.service.memory.view(session.id).origin?.id, unit.id);
  const next = await h.submit("接下来该学什么？", session.id);
  assert.equal(next.task.executionIntent?.memoryKnowledge, undefined);
  assert.equal((await h.service.memory.select(session.id, "接下来该学什么？"))[0]?.id, unit.id);
  await h.service.research.processTask(next.task.id);
  assert.match(h.receivedMessages.at(-1)!.map((m) => m.content).join("\n"), /精确率/);
  assert.equal(h.service.memory.list().length, 1);
});

test("new-schema replay and restart recover only persisted pending tasks, never duplicate completed knowledge", async t => {
  const h = await harness(t); const { task } = await h.understanding();
  h.store.memory.claim(task.id); h.store.close();
  const reopened = new SqliteStore(join(h.root, "clew.sqlite")); await reopened.init();
  t.after(() => reopened.close());
  assert.equal(reopened.memory.task(task.id)?.status, "queued");
  const service = new CaptureService(reopened, join(h.root, "artifacts"), undefined, { memoryProvider: { model: () => model, recognize: async () => knowledge }, autoRunResearchTasks: false });
  await service.memory.process(task.id); await service.memory.process(task.id);
  assert.equal(service.memory.list().length, 1);
  reopened.close();
  const db = new DatabaseSync(join(h.root, "clew.sqlite"));
  db.exec("DELETE FROM schema_migrations WHERE version = 55"); db.close();
  const replay = new SqliteStore(join(h.root, "clew.sqlite")); await replay.init(); t.after(() => replay.close());
  assert.equal(replay.memory.list().length, 1);
  const check = new DatabaseSync(join(h.root, "clew.sqlite"), { readOnly: true });
  assert.equal(check.prepare("SELECT MAX(version) AS version FROM schema_migrations").get()!.version, LATEST_SCHEMA_VERSION); check.close(); replay.close();
});

test("memory HTTP authenticates, enforces source lifecycle, and exposes only conversation roots on the map", async t => {
  const h = await harness(t); const { turn, task } = await h.understanding();
  await h.service.research.processTask(turn.task.id); await h.service.memory.process(task.id);
  const auth = new LocalAuth(h.store); const token = randomUUID(); await auth.registerTrustedToken(token, "memory-test");
  const server = createApiServer(h.service, auth); await listenOnFetchSafePort(server);
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address(); if (!address || typeof address === "string") throw new Error("no server");
  const base = `http://127.0.0.1:${address.port}`;
  assert.equal((await fetch(`${base}/v1/memory/knowledge`)).status, 401);
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "Idempotency-Key": randomUUID() };
  const units = await (await fetch(`${base}/v1/memory/knowledge?query=${encodeURIComponent("召回率")}`, { headers })).json() as Array<{ id: string }>;
  assert.equal(units.length, 1);
  const url = `${base}/v1/memory/knowledge/${units[0]!.id}/conversations`;
  const session = await (await fetch(url, { method: "POST", headers, body: "{}" })).json() as { id: string };
  assert.equal((await (await fetch(url, { method: "POST", headers, body: "{}" })).json() as { id: string }).id, session.id);
  const map = await (await fetch(`${base}/v1/research-map`, { headers })).json();
  assert.match(JSON.stringify(map), new RegExp(session.id)); assert.doesNotMatch(JSON.stringify(map), new RegExp(units[0]!.id));
  await h.service.research.trashSession(h.session.id);
  const detail = await (await fetch(`${base}/v1/memory/knowledge/${units[0]!.id}`, { headers })).json() as { sourceStatus: string };
  assert.equal(detail.sourceStatus, "trashed");
  assert.equal((await fetch(`${base}/v1/research-nodes/${h.session.id}/memory`, { headers })).status, 404);
  assert.equal((await fetch(`${base}/v1/memory/knowledge/${units[0]!.id}`, { method: "DELETE", headers })).status, 200);
  assert.equal((await fetch(`${base}/v1/memory/knowledge/${units[0]!.id}`, { headers })).status, 404);
});


test("fresh saves during initial page load are notified, historical saves are not replayed", async t => {
  const h = await harness(t); const { task } = await h.understanding();
  await h.service.memory.process(task.id);
  assert.equal(h.service.memory.notifications(h.session.id, true, "2000-01-01T00:00:00.000Z").length, 1);
  assert.equal(h.service.memory.notifications(h.session.id, false).length, 0);
});

test("recognition provider failure does not change the ordinary answer or create a success notice", async t => {
  const h = await harness(t, async () => { throw new Error("provider unavailable"); });
  const { turn, task } = await h.understanding();
  await Promise.all([h.service.memory.process(task.id), h.service.research.processTask(turn.task.id)]);
  assert.equal(h.store.memory.task(task.id)?.status, "failed");
  assert.equal(h.store.memory.task(task.id)?.error, "model_failed");
  assert.equal(h.store.getResearchTask(turn.task.id)?.status, "completed");
  assert.equal(h.service.memory.notifications(h.session.id, false).length, 0);
});


test("modal words do not retrieve unrelated knowledge", () => {
  const units = [{ id: "unrelated", title: "封装", summary: "接口约定不变时内部实现可以替换；返回值含义变化时不能视为对调用方没有影响。" }];
  assert.deepEqual(matchKnowledge(units as import("@clew/capture-contracts").KnowledgeUnit[], "请解释 F1 如何综合精确率和召回率，以及为什么其中一项很低时不能只看算术平均。"), []);
});


test("recognition uses the nearest visible assistant body, including a failed partial answer", async t => {
  const h = await harness(t);
  const failed = await h.submit("继续解释"); h.fail(true); await h.service.research.processTask(failed.task.id); h.fail(false);
  assert.equal(h.store.getResearchTask(failed.task.id)?.status, "failed");
  const next = await h.submit("我对这段解释的理解是……");
  const recognition = h.store.memory.tasks().find(task => task.source.userMessageId === next.inputMessage.id)!;
  assert.equal(recognition.source.assistantMessageId, failed.outputMessage.id);
});


test("semantic selection, not lexical overlap, freezes allowed identities and filters forgotten in-flight results", async t => {
  let mode = "valid"; let selectedId = "";
  const pending = deferred<string>();
  const h = await harness(t, async () => JSON.stringify({ units: [{ title: "卷积的滑动窗口模型", summary: "将一个函数翻转后平移，对重叠部分逐点相乘并求和。" }] }), async input => {
    assert.equal(input.question, "给我讲解一下什么是互相关");
    assert.equal(input.knowledge[0]!.id, selectedId);
    return mode === "pending" ? pending.promise : JSON.stringify({ ids: [mode === "foreign" ? "outside-catalog" : selectedId] });
  });
  const { task, turn } = await h.understanding(); await h.service.research.processTask(turn.task.id); await h.service.memory.process(task.id);
  selectedId = h.service.memory.list()[0]!.id;
  const session = await h.service.research.createSession("新问题", randomUUID());
  const selected = await h.service.memory.select(session.id, "给我讲解一下什么是互相关");
  assert.deepEqual(selected.map((unit) => unit.id), [selectedId]);
  assert.equal(selected[0]?.title, "卷积的滑动窗口模型");
  mode = "foreign";
  assert.deepEqual(await h.service.memory.select(session.id, "给我讲解一下什么是互相关"), []);
  mode = "pending";
  const choosing = h.service.memory.select(session.id, "给我讲解一下什么是互相关");
  h.service.memory.forget(selectedId); pending.resolve(JSON.stringify({ ids: [selectedId] }));
  assert.deepEqual(await choosing, []);
});

test("knowledge conversation markers use ordinary previews and create a child with the actual conversation source", async t => {
  const h = await harness(t, async () => JSON.stringify({ units: [{ title: "训练模型的分工", summary: "奖励模型提供评分，策略模型据此调整。" }] }));
  const { task, turn } = await h.understanding(); await h.service.research.processTask(turn.task.id); await h.service.memory.process(task.id);
  const unit = h.service.memory.list()[0]!;
  h.provider.generate = async function* () { yield "奖励模型学习偏好并为回答评分。"; };
  h.service.termMarkers.setProvider({ provider: "test", model: "test", async extractTermMarkers() {
    return JSON.stringify({ currentTopicNames: [], entities: [{ entityId: "reward", name: "奖励模型", aliases: ["奖励模型"], category: "concept", description: "为策略提供评分的模型", explorationQuestion: "评分如何训练？", mentions: [{ blockOrdinal: 0, text: "奖励模型" }] }] });
  } });
  const session = await h.service.memory.createConversation(unit.id, randomUUID());
  const answer = h.store.listResearchMessageBodiesByNode(session.id).find(message => message.role === "assistant");
  assert.ok(answer, "the knowledge summary must belong to the conversation");
  const extraction = h.store.getResearchTermMarkerTaskByMessage(answer.id); assert.ok(extraction);
  await h.service.termMarkers.processTask(extraction.id);
  const state = h.store.getResearchTermMarkerTaskByMessage(answer.id)!;
  assert.equal(state.status, "completed"); assert.equal(state.markers.length, 1);
  const marker = state.markers[0]!;
  assert.equal(marker.location?.contentId, answer.id);
  assert.equal(marker.location?.bodyVersionId, researchBodyVersionId(answer.id, answer.content));
  assert.notEqual(marker.location?.contentId, unit.source.assistantMessageId);
  const block = deriveMessageBlocks(unit.summary)[marker.blockOrdinal]!;
  assert.equal(block.text.slice(marker.startOffset, marker.endOffset), marker.text);
  const mention = { messageId: answer.id, marker };
  const accepted = await h.service.termPreviews.start(session.id, mention, randomUUID());
  await h.service.termPreviews.processTask(accepted.preview.id);
  const completed = h.service.termPreviews.getPreview(accepted.preview.id);
  assert.equal(completed.status, "completed");
  const child = await h.service.nodeGrowth.startChildNodeFromTermPreview(completed.id, randomUUID(), mention);
  assert.equal(child.node.sessionId, session.id);
  assert.equal(child.node.parentNodeId, session.id);
  assert.equal(child.outputMessage.content, completed.content);
  assert.ok(child.selection);
  assert.equal(child.selection.anchor.kind, "message");
  if (child.selection.anchor.kind === "message") assert.equal(child.selection.anchor.messageId, answer.id);
  assert.equal(child.selection.anchor.location?.contentId, answer.id);
  assert.ok(h.store.getResearchTermMarkerTaskByMessage(child.outputMessage.id), "child continues the normal exploration chain");
  const reused = await h.service.termPreviews.start(session.id, mention, randomUUID());
  assert.equal(reused.preview.id, completed.id);
  assert.equal(reused.preview.conceptNodeId, child.node.id);
  assert.equal("terms" in h.store.memory.get(unit.id)!, false);
});

test("filters trivial noise before queueing recognition while keeping explicit understanding phrases", async t => {
  for (const noise of ["", "...", "嗯", "好的", "谢谢", "ok", "thanks"]) {
    assert.equal(isMeaninglessMemoryInput(noise), true, `expected noise: ${noise}`);
  }
  for (const meaningful of ["明白了", "懂了", "清楚", "got it", "原来如此，梯度指向最快上升方向"]) {
    assert.equal(isMeaninglessMemoryInput(meaningful), false, `expected meaningful: ${meaningful}`);
  }

  const h = await harness(t);
  const beforeCount = h.store.memory.tasks().length;
  const t1 = await h.submit("好的");
  await h.service.research.processTask(t1.task.id);
  const t2 = await h.submit("...");
  await h.service.research.processTask(t2.task.id);
  assert.equal(h.store.memory.tasks().length, beforeCount);

  const t3 = await h.submit("明白了");
  assert.equal(h.store.memory.tasks().length, beforeCount + 1);
  await h.service.research.processTask(t3.task.id);
  const t4 = await h.submit("got it");
  assert.equal(h.store.memory.tasks().length, beforeCount + 2);
  await h.service.research.processTask(t4.task.id);
});

test("single-character CJK domain concepts are indexed and retrieved", () => {
  for (const term of ["熵", "群", "环", "栈", "图"]) {
    assert.equal(memoryKeywords(`请解释什么是${term}`).includes(term), true, `missing CJK token ${term}`);
  }
  const units = [
    { id: "entropy", title: "香农熵定义", summary: "度量随机变量不确定性的平均信息量。" },
    { id: "stack", title: "栈数据结构", summary: "后进先出（LIFO）的线性结构。" },
    { id: "other", title: "HTTP 状态码", summary: "描述服务端处理请求的响应语义。" },
  ] as import("@clew/capture-contracts").KnowledgeUnit[];
  assert.deepEqual(matchKnowledge(units, "为什么熵越高不确定性越大？").map(u => u.id), ["entropy"]);
  assert.deepEqual(matchKnowledge(units, "栈和队列的区别").map(u => u.id), ["stack"]);
});

test("expanded CN/EN follow-up anaphora attaches localContext during selection", async t => {
  const contexts: Array<string | undefined> = [];
  const h = await harness(t, async () => knowledge, async (input) => {
    contexts.push(input.localContext);
    return JSON.stringify({ ids: [] });
  });
  const { task, turn } = await h.understanding();
  await h.service.research.processTask(turn.task.id);
  await h.service.memory.process(task.id);

  await h.service.memory.select(h.session.id, "能再展开讲讲它吗？");
  await h.service.memory.select(h.session.id, "Could you elaborate on this?");
  await h.service.memory.select(h.session.id, "独立全新问题：TCP 握手几次？");
  assert.equal(contexts.length, 3);
  assert.ok(contexts[0]?.includes("精确率"));
  assert.ok(contexts[1]?.includes("精确率"));
  assert.equal(contexts[2], undefined);
});

test("select caps oversized catalogs and batches provider calls safely", async t => {
  const h = await harness(t);
  const db = new DatabaseSync(join(h.root, "clew.sqlite"));
  for (let i = 0; i < 6; i++) {
    const unit = {
      id: `u-${i}`,
      version: "v1",
      title: `群与熵概念 ${i}`,
      summary: `关于概念 ${i} 的学习笔记`,
      status: "active",
      taskId: `task-${i}`,
      promptVersion: "fixture",
      createdAt: `2026-11-06T00:00:0${i}Z`,
      source: { sessionId: h.session.id, nodeId: h.session.id, assistantMessageId: "a", assistantVersion: "v1", assistantUpdatedAt: "t", userMessageId: "u", userVersion: "v1", userUpdatedAt: "t" },
    };
    db.prepare("INSERT INTO memory_knowledge (id,task_id,node_id,status,record_json) VALUES (?,?,?,'active',?)")
      .run(unit.id, unit.taskId, h.session.id, JSON.stringify(unit));
  }
  db.close();

  const batchSizes: number[] = [];
  const batchedMemory = new LearningMemoryService(
    h.store,
    {
      model: () => model,
      recognize: async () => knowledge,
      select: async (input) => {
        batchSizes.push(input.knowledge.length);
        return JSON.stringify({ ids: [input.knowledge[0]!.id] });
      },
    },
    false,
    undefined,
    false,
    { maxSelectBatchSize: 2, maxSelectCandidates: 4 },
  );

  const selected = await batchedMemory.select(h.session.id, "请复习群与熵概念");
  assert.deepEqual(batchSizes, [2, 2]);
  assert.equal(selected.length, 2);
});
