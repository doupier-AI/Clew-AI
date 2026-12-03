import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { MemoryStore, ResearchSelectionService, ResearchSessionService, type ResearchGenerationProvider } from "@clew/api";
import { citedMessageContent, validateResearchMessageInput, type ResearchSelectionAnchor } from "@clew/capture-contracts";
import { directChatSearchMessages } from "../apps/api/dist/direct-chat.js";
import { boundedTavilyQuery } from "../apps/api/dist/direct-chat-web-search.js";
import { webSearchQuery } from "../apps/api/dist/web-search-context.js";

async function harness() {
  const store = new MemoryStore(); await store.init();
  const calls: Parameters<NonNullable<ResearchGenerationProvider["streamDirectChat"]>>[0][] = [];
  const provider: ResearchGenerationProvider = {
    provider: "citation-test", model: "citation-test",
    async resolveTaskRoute() { return { provider: "citation-test", model: "citation-test", thinkingEnabled: false }; },
    async *generate() { throw new Error("legacy path"); },
    async *streamDirectChat(input) { calls.push(input); yield `回答片段${calls.length}，另一个重复词。`; input.onDone({ finishReason: "stop" }); },
  };
  const service = new ResearchSessionService(store, { provider, autoRunTasks: false });
  const session = await service.createSession(undefined, randomUUID());
  const selections = new ResearchSelectionService(store);
  const select = async (anchor: ResearchSelectionAnchor) => (await selections.createSelection(session.id, { anchor }, randomUUID())).selection;
  async function material(title: string, text: string) {
    const now = new Date().toISOString(), attachmentId = randomUUID(), taskId = randomUUID(), snapshotId = randomUUID(), blockId = randomUUID();
    await store.createResearchImport({ id: attachmentId, sessionId: session.id, fileName: title, mimeType: "text/plain", size: text.length,
      checksum: "fixture", status: "processing", importTaskId: taskId, createdAt: now, updatedAt: now },
    { id: taskId, sessionId: session.id, attachmentId, idempotencyKey: randomUUID(), status: "queued", retryable: false,
      progress: { phase: "queued", completedUnits: 0, totalUnits: 1 }, createdAt: now, updatedAt: now }, `${attachmentId}.txt`);
    store.claimResearchImportTask(taskId);
    await store.completeResearchImport(taskId, { id: snapshotId, attachmentId, sessionId: session.id, title, mimeType: "text/plain", createdAt: now,
      blocks: [{ id: blockId, ordinal: 0, text, anchor: { kind: "text", startLine: 1, endLine: 1, exact: text } }] });
    return { attachmentId, snapshotId, blockId, select: (exact: string, startOffset = text.indexOf(exact)) => select({ kind: "snapshot", contentSnapshotId: snapshotId, blockId, startOffset, endOffset: startOffset + exact.length, exact }) };
  }
  async function answer(question: string) {
    const turn = await service.submitMessageToNode(session.id, question, randomUUID()); await service.processTask(turn.task.id);
    const text = store.getResearchMessage(turn.outputMessage.id)!.content;
    return { turn, selection: await select({ kind: "message", messageId: turn.outputMessage.id, blockOrdinal: 0, startOffset: 0, endOffset: 5, exact: text.slice(0, 5) }) };
  }
  return { store, service, session, selections, select, calls, material, answer, provider };
}

test("citation message validation admits a main or per-card question, rejects whitespace and mixed protocols", () => {
  for (const input of [
    { content: "主问题" }, { content: "主问题", citations: [{ selectionId: "a" }] },
    { content: "", citations: [{ selectionId: "a", question: "  局部问题 " }] },
    { content: "主问题", citations: [{ selectionId: "a", question: "局部问题" }, { selectionId: "b" }] },
  ]) assert.doesNotThrow(() => validateResearchMessageInput(input));
  for (const input of [
    { content: "" }, { content: " \n\t", citations: [] }, { content: "", citations: [{ selectionId: "a", question: " \n " }] },
    { content: "主问题", citations: [{ selectionId: "" }] }, { content: "主问题", citations: [{ selectionId: "a", question: 3 }] },
    { content: "主问题", selectionId: "a", citations: [] },
  ]) assert.throws(() => validateResearchMessageInput(input));
});

test("two attachments and two answers form one ordered turn; saved quotes reach the model once and search receives every question", async t => {
  const h = await harness(); t.after(() => h.store.close());
  const a = await h.answer("第一轮"), b = await h.answer("第二轮");
  const fileA = await h.material("附件 A.txt", "同样文字，未选片段，同样文字。完整文件秘密 A");
  const fileB = await h.material("附件 B.txt", "附件 B 的实验条件。完整文件秘密 B");
  const selected = [await fileA.select("同样文字", 10), a.selection, await fileB.select("附件 B 的实验条件"), b.selection];
  // The second occurrence must keep its exact source offsets.
  assert.equal(selected[0]!.anchor.startOffset, 10);
  const citations = selected.map((selection, index) => ({ selectionId: selection.id, ...(index !== 2 ? { question: `逐项问题 ${index + 1}` } : {}), text: "客户端伪造原文" }));
  const turn = await h.service.submitMessageToNode(h.session.id, "总体比较问题", randomUUID(), { citations });
  assert.equal(h.calls.length, 2, "adding and submitting references does not run the answer before the saved task");
  const saved = h.store.getResearchMessage(turn.inputMessage.id)!;
  assert.deepEqual(saved.citations?.map(card => card.text), selected.map(selection => selection.text));
  assert.equal(saved.mainQuestion, "总体比较问题");
  assert.equal(saved.content, citedMessageContent(saved.mainQuestion!, saved.citations!));
  const search = directChatSearchMessages(h.store.listResearchMessageBodies(h.session.id), turn.task).at(-1)!.content;
  assert.equal(search, "逐项问题 1\n\n逐项问题 2\n\n逐项问题 4\n\n总体比较问题");
  await h.service.processTask(turn.task.id);
  const input = h.calls.at(-1)!.messages.at(-1)!.content;
  assert.ok(input.startsWith(saved.content));
  assert.match(input, /\[提交时间：[^\]]+\]$/);
  for (const selection of selected) {
    assert.equal(input.split(selection.text).length - 1, 1);
    assert.equal(input.includes(selection.id), false);
  }
  assert.doesNotMatch(input, /完整文件秘密|客户端伪造原文/);
  assert.deepEqual(h.service.getSession(h.session.id).messages.find(message => message.id === saved.id)?.citations, saved.citations);
});

test("only card questions work; identical retries reuse the saved turn and changed references or questions conflict", async t => {
  const h = await harness(); t.after(() => h.store.close());
  const file = await h.material("文件", "片段甲和片段乙");
  const a = await file.select("片段甲"), b = await file.select("片段乙");
  const key = randomUUID(), citations = [{ selectionId: a.id, question: "甲问题" }, { selectionId: b.id, question: "乙问题" }];
  const turn = await h.service.submitMessage(h.session.id, "", key, { citations });
  assert.equal(turn.inputMessage.mainQuestion, "");
  assert.equal((await h.service.submitMessage(h.session.id, "", key, { citations })).task.id, turn.task.id);
  await assert.rejects(h.service.submitMessage(h.session.id, "", key, { citations: [citations[1]!, citations[0]!] }), { code: "idempotency_key_conflict" });
  await assert.rejects(h.service.submitMessage(h.session.id, "", key, { citations: [{ ...citations[0]!, question: "改问题" }] }), { code: "idempotency_key_conflict" });
  await h.store.deleteResearchAttachment(h.session.id, file.attachmentId);
  assert.equal((await h.service.submitMessage(h.session.id, "", key, { citations })).task.id, turn.task.id);
  assert.deepEqual(h.store.getResearchMessage(turn.inputMessage.id), turn.inputMessage);
  await h.service.processTask(turn.task.id);
  const actualPrompt = h.calls.at(-1)!.messages.at(-1)!.content;
  assert.ok(actualPrompt.startsWith(turn.inputMessage.content));
  assert.match(actualPrompt, /\[提交时间：[^\]]+\]$/);
});

test("external query preparation retains later card questions without using quoted source text", () => {
  const searchQuestions = ["甲问题".repeat(800), "请搜索乙实验条件", "请核实丙问题的来源", "总体比较问题"];
  const messages = [{ role: "assistant" as const, content: "刚才回答中被引用的原文，不应作为搜索词" }, { role: "user" as const, content: searchQuestions.join("\n\n"), searchQuestions }];
  for (const query of [boundedTavilyQuery(messages), webSearchQuery(messages)]) {
    assert.ok(query.includes(searchQuestions[0]!));
    assert.match(query, /乙实验条件/);
    assert.match(query, /丙问题的来源/);
    assert.match(query, /总体比较问题/);
    assert.doesNotMatch(query, /被引用的原文/);
  }
});

test("multi-citation question with native web_search keeps private quotes in user message and searches only model-supplied query", async t => {
  const h = await harness();
  t.after(() => h.store.close());
  const file = await h.material("秘密材料", "第一段私有原文。第二段私有原文。");
  const a = await file.select("第一段私有原文"), b = await file.select("第二段私有原文");
  const questions = ["甲问题是什么", "乙问题是什么", "总体问题是什么"];
  const queries: string[] = [];
  let sawUserPrompt = "";
  const source = { id: "source", title: "公开来源", url: "https://example.org/source" };
  h.provider.resolveTaskRoute = async () => ({
    provider: "citation-test",
    model: "citation-test",
    thinkingEnabled: false,
    webSearchRoute: "external_context",
    searchProvider: "tavily",
  });
  h.provider.prepareWebSearchContext = async (messages) => {
    queries.push(messages[0]!.content);
    return { provider: "tavily", sources: [source], entries: [{ source, content: "公开事实" }], context: "公开事实【1】", call: { id: "search", status: "completed" } };
  };
  let step = 0;
  h.provider.streamDirectChatStep = async function* (input) {
    step += 1;
    if (step === 1) {
      sawUserPrompt = input.messages.find((m) => m.role === "user" && m.content.includes("第一段私有原文"))?.content ?? "";
      await input.onToolCall?.({ toolCallId: "tc-1", toolName: "web_search", args: { query: questions.join(" ") } });
      input.onDone({ finishReason: "tool_calls" });
      return;
    }
    yield "公开事实【1】";
    input.onDone({ finishReason: "stop" });
  };
  const turn = await h.service.submitMessage(h.session.id, questions[2]!, randomUUID(), {
    webSearchMode: "required",
    citations: [{ selectionId: a.id, question: questions[0] }, { selectionId: b.id, question: questions[1] }],
  });
  await h.service.processTask(turn.task.id);
  assert.equal(h.service.getTask(turn.task.id).status, "completed");
  assert.equal(queries.length, 1);
  for (const question of questions) assert.ok(queries[0]!.includes(question));
  assert.doesNotMatch(queries[0]!, /私有原文|秘密材料/);
  assert.match(sawUserPrompt, /第一段私有原文/);
  assert.match(sawUserPrompt, /第二段私有原文/);
});

test("any stale, unfinished, deleted or foreign citation rejects the whole request and names the failed card", async t => {
  const h = await harness(); t.after(() => h.store.close());
  const a = await h.answer("来源一"), b = await h.answer("来源二");
  const before = h.store.listResearchMessages(h.session.id).length;
  await h.service.regenerateTask(b.turn.task.id);
  assert.equal(h.selections.getSelection(h.session.id, b.selection.id).status, "stale");
  await assert.rejects(h.service.submitMessage(h.session.id, "问题", randomUUID(), { citations: [{ selectionId: a.selection.id }, { selectionId: b.selection.id }] }), error => {
    assert.match((error as Error).message, /第 2 张/); return (error as { code: string }).code === "citation_source_changed";
  });
  assert.equal(h.store.listResearchMessages(h.session.id).length, before);
  const foreign = await h.service.createSession(undefined, randomUUID());
  await assert.rejects(h.service.submitMessage(foreign.id, "问题", randomUUID(), { citations: [{ selectionId: a.selection.id }] }), { code: "citation_source_changed" });
  assert.equal(h.store.listResearchMessages(foreign.id).length, 0);
  await assert.rejects(h.service.submitMessage(h.session.id, " ", randomUUID(), { citations: [{ selectionId: a.selection.id, question: "\n" }] }));
});

test("citation validity is checked again inside the message transaction after asynchronous preparation", async t => {
  const h = await harness(); t.after(() => h.store.close());
  const file = await h.material("文件", "选中原文"); const selection = await file.select("选中原文");
  const original = h.store.createResearchTurnForNode.bind(h.store);
  t.mock.method(h.store, "createResearchTurnForNode", async (...args: Parameters<typeof original>) => {
    await h.store.deleteResearchAttachment(h.session.id, file.attachmentId);
    return original(...args);
  });
  await assert.rejects(h.service.submitMessage(h.session.id, "问题", randomUUID(), { citations: [{ selectionId: selection.id }] }), { code: "citation_source_changed" });
  assert.equal(h.store.listResearchMessages(h.session.id).length, 0);
  assert.equal(h.store.listResearchTasks(h.session.id).length, 0);
});
