import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { CaptureService, SqliteStore, TERM_PREVIEW_PROMPT_VERSION, termPreviewMarkerKey, type ResearchTermMarkerExtractionProvider } from "@clew/api";
import { buildTermMentionSelection } from "../apps/api/dist/term-preview.js";
import { ModelGateway } from "@clew/model-gateway";
import { deriveMessageBlocks, normalizeBodyContent, TERM_MARKER_EXTRACTION_PROMPT_VERSION, type ResearchTermEntityCandidate } from "@clew/capture-contracts";

type ExtractionInput = Parameters<ResearchTermMarkerExtractionProvider["extractTermMarkers"]>[0];
type Output = { currentTopicNames: string[]; entities: ResearchTermEntityCandidate[] };

function entity(input: ExtractionInput, name: string, texts = [name], extra: Partial<ResearchTermEntityCandidate> = {}): ResearchTermEntityCandidate {
  return {
    entityId: `e-${randomUUID()}`, name, aliases: texts, category: "entity", description: `${name} 在这段正文中的具体对象。`,
    explorationQuestion: `${name} 有哪些正文尚未讲清的具体机制？`,
    mentions: texts.map((text) => {
      const block = input.blocks.find((block) => block.text.includes(text))!;
      assert.ok(block, `Fixture mention ${text} is present`);
      const startOffset = block.text.indexOf(text);
      return { blockOrdinal: block.ordinal, text, startOffset, endOffset: startOffset + text.length };
    }),
    ...extra,
  };
}

function legacyOutput(group: ResearchTermEntityCandidate): string {
  return JSON.stringify({ currentTopicNames: [], mentions: group.mentions.map((mention) => ({
    ...mention, entityId: group.entityId, category: group.category,
    explorationQuestion: group.explorationQuestion, conceptNodeId: group.conceptNodeId,
  })) });
}

async function candidateFixture(h: Awaited<ReturnType<typeof harness>>, legacyTarget = false, previewBeforeCandidate = false) {
  const session = await h.session();
  h.extract((input) => legacyTarget ? legacyOutput(entity(input, "苹果公司", ["苹果"]))
    : { currentTopicNames: [], entities: [entity(input, "苹果公司", ["苹果"])] });
  const first = await h.answer(session.id, "苹果公司生产消费电子产品，其经营方法值得了解。");
  const branch = await h.service.nodeGrowth.createExplicitChildNode(session.id,
    { source: { kind: "direct" } }, randomUUID());
  h.extract((input) => ({ currentTopicNames: [], entities: [entity(input, "苹果候选", ["苹果"])] }));
  const later = await h.answer(branch.node.id, "苹果在这里的含义还需要结合语境确认。");
  const opened = await h.service.termPreviews.start(session.id, { messageId: first.turn.outputMessage.id, marker: first.result.markers[0]! }, randomUUID());
  await h.service.termPreviews.processTask(opened.preview.id);
  const target = await h.service.nodeGrowth.startChildNodeFromTermPreview(opened.preview.id, randomUUID());
  const independent = previewBeforeCandidate ? await h.service.termPreviews.start(branch.node.id,
    { messageId: later.turn.outputMessage.id, marker: later.result.markers[0]! }, randomUUID()) : undefined;
  if (independent) await h.service.termPreviews.processTask(independent.preview.id);
  const marker = { ...later.result.markers[0]!, conceptNodeId: target.node.id };
  await h.store.upsertResearchTermMarkerTask({ ...later.result, markers: [marker] });
  return { session, first, later, branch, opened, independent, target, marker, mention: { messageId: later.turn.outputMessage.id, marker } };
}

async function harness() {
  const root = await mkdtemp(join(tmpdir(), "clew-term-entities-"));
  const databasePath = join(root, "clew.sqlite");
  let store = new SqliteStore(databasePath);
  await store.init();
  let body = "";
  let previewContent = "这是保存为节点的完整实体解释。";
  let sameIdentity = false;
  let extract: (input: ExtractionInput) => Output | string | Promise<Output | string> = () => ({ currentTopicNames: [], entities: [] });
  const inputs: ExtractionInput[] = [];
  const contextGateway = new ModelGateway({ name: "entity-context", defaultModel: "entity-context",
    async complete() { return { model: "entity-context", content: JSON.stringify({ selectedRoundIds: [], lookupRoundIds: [],
      adoptOrigin: false, sufficient: true, missingInformation: [], rationale: "Use this test's local question" }) }; },
  });
  const construct = () => new CaptureService(store, join(root, "artifacts"), contextGateway, {
    autoRunRecentOrganization: false, autoRunResearchTasks: false, autoRunSubmittedResearchTasks: false,
    autoRunResearchImports: false,
    researchProvider: {
      provider: "entity-fixture", model: "entity-fixture",
      async resolveTaskRoute() { return { provider: "entity-fixture", model: "entity-fixture", thinkingEnabled: false, nativeWebSearchSupported: false }; },
      async *streamDirectChat(input) { yield input.messages.at(-1)?.content.includes('"source":"selected_answer"') ? previewContent : body; input.onDone({ model: "entity-fixture", finishReason: "stop" }); },
      async *generate() { yield previewContent; },
      async verifyTermIdentity() { return sameIdentity; },
    },
    termMarkerExtractionProvider: {
      provider: "entity-fixture", model: "entity-fixture",
      async extractTermMarkers(input) {
        inputs.push(structuredClone(input));
        const output = await extract(input);
        return typeof output === "string" ? output : JSON.stringify(output);
      },
    },
  });
  let service = construct();
  return {
    root, databasePath, inputs,
    get store() { return store; }, get service() { return service; },
    extract(next: typeof extract) { extract = next; },
    previewContent(next: string) { previewContent = next; },
    verifyIdentity(next: boolean) { sameIdentity = next; },
    async session() { return service.research.createSession("实体身份测试", randomUUID()); },
    async answer(nodeId: string, text: string, question = "具体介绍正文中的相关对象") {
      body = text;
      const turn = await service.research.submitMessageToNode(nodeId, question, randomUUID(), { webSearchMode: "off" });
      await service.research.processTask(turn.task.id);
      assert.equal(store.getResearchTask(turn.task.id)?.status, "completed", JSON.stringify(store.getResearchTask(turn.task.id)?.error));
      const task = store.getResearchTermMarkerTaskByMessage(turn.outputMessage.id);
      assert.ok(task, "Normal answer completion registers the formal extraction task");
      await service.termMarkers.processTask(task.id);
      return { turn, result: store.getResearchTermMarkerTask(task.id)! };
    },
    async restart(mutate?: (db: DatabaseSync) => void) {
      store.close();
      if (mutate) { const db = new DatabaseSync(databasePath); try { mutate(db); } finally { db.close(); } }
      store = new SqliteStore(databasePath);
      await store.init();
      service = construct();
    },
    async regenerate(taskId: string, text: string) {
      body = text;
      await service.research.regenerateTask(taskId);
      await service.research.processTask(taskId);
      const task = store.getResearchTask(taskId)!;
      const markers = store.getResearchTermMarkerTaskByMessage(task.outputMessageId)!;
      await service.termMarkers.processTask(markers.id);
      return store.getResearchTermMarkerTask(markers.id)!;
    },
    async close() { store.close(); await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); },
  };
}

test("partial extraction persists valid mentions and entities through the formal answer workflow", async (t) => {
  const h = await harness(); t.after(() => h.close()); const session = await h.session();
  const body = "Alpha 首处有效。\n\nAlpha 再次出现，Beta 独立有效，Gamma 需要丢弃。";
  h.extract((input) => JSON.stringify({ currentTopicNames: [], entities: [
    entity(input, "Alpha", ["Alpha"], { mentions: [
      { blockOrdinal: 9, text: "Alpha" },
      { blockOrdinal: 0, text: "Alpha" },
      { blockOrdinal: 1, text: "Alpha" },
    ] }),
    null,
    { ...entity(input, "Gamma"), description: 42 },
    entity(input, "Beta"),
  ] }));
  const { turn, result } = await h.answer(session.id, body);
  assert.equal(result.status, "completed");
  assert.equal(result.error, undefined);
  assert.deepEqual(result.validation, {
    entities: { received: 4, accepted: 2, discarded: 2, reasons: { invalid_entity: 2 } },
    mentions: { received: 5, accepted: 3, discarded: 2, reasons: { invalid_block: 1, invalid_entity: 1 } },
  });
  assert.deepEqual(result.markers.map((marker) => marker.text), ["Alpha", "Alpha", "Beta"]);
  const entries = h.store.listResearchTermEntities(session.id);
  assert.deepEqual(entries.map((entry) => entry.name).sort(), ["Alpha", "Beta"]);
  assert.equal(entries.find((entry) => entry.name === "Alpha")!.sourceKeys.filter((key) => key.startsWith("mention:")).length, 2,
    "Both valid mentions survive registration through position projection");
  const sidecars = h.store.listResearchSidecarRecords({ bodyVersionId: result.bodyVersionId, kind: "term-marker" });
  assert.equal(sidecars.length, 3);
  assert.ok(sidecars.every((record) => record.status === "ready"));
  assert.equal(h.store.getResearchTask(turn.task.id)!.status, "completed");
  assert.equal(h.store.getResearchMessage(turn.outputMessage.id)!.content, body);
  assert.equal(h.inputs.length, 1);
  await h.restart();
  assert.deepEqual(h.store.getResearchTermMarkerTask(result.id)!.markers, result.markers);
  assert.deepEqual(h.store.getResearchTermMarkerTask(result.id)!.validation, result.validation);
  assert.deepEqual(h.store.listResearchTermEntities(session.id), entries);
  const view = await h.service.getResearchNodeView(session.id);
  assert.equal(view.termDetections?.[turn.outputMessage.id]?.status, "ready");
  assert.equal(view.termDetections?.[turn.outputMessage.id]?.terms.length, 3);
});

test("malformed mention values are isolated inside an otherwise valid entity", async (t) => {
  const h = await harness(); t.after(() => h.close()); const session = await h.session();
  h.extract((input) => JSON.stringify({ currentTopicNames: [], entities: [
    { ...entity(input, "Alpha"), mentions: [null, [], "Alpha", 42, { blockOrdinal: 0, text: null }, { blockOrdinal: 0, text: "Alpha" }] },
    entity(input, "Beta"),
  ] }));
  const { result } = await h.answer(session.id, "Alpha 与 Beta 值得分别了解。");
  assert.equal(result.status, "completed");
  assert.deepEqual(result.markers.map((marker) => marker.text), ["Alpha", "Beta"]);
  assert.deepEqual(result.validation?.mentions, {
    received: 7, accepted: 2, discarded: 5, reasons: { invalid_mention: 4, invalid_text: 1 },
  });
});

test("invalid entity metadata does not discard unrelated entities", async (t) => {
  const fields = [
    { entityId: "!" }, { name: " " }, { aliases: [42] }, { category: "unknown" }, { description: null },
    { mentions: {} }, { existingEntityId: "not-in-input-directory" }, { conceptNodeId: "foreign-node" },
  ];
  for (const invalid of fields) {
    await t.test(JSON.stringify(invalid), async (t) => {
      const h = await harness(); t.after(() => h.close()); const session = await h.session();
      h.extract((input) => JSON.stringify({ currentTopicNames: [], entities: [
        { ...entity(input, "Alpha"), ...invalid }, entity(input, "Beta"),
      ] }));
      const { result } = await h.answer(session.id, "Alpha 与 Beta 值得分别了解。");
      assert.equal(result.status, "completed");
      assert.deepEqual(result.markers.map((marker) => marker.text), ["Beta"]);
      assert.equal(result.validation?.entities.discarded, 1);
      assert.deepEqual(h.store.listResearchTermEntities(session.id).map((entry) => entry.name), ["Beta"]);
    });
  }
});

test("duplicate local identities reject every affected group regardless of order", async (t) => {
  for (const reverse of [false, true]) {
    await t.test(`reverse=${reverse}`, async (t) => {
      const h = await harness(); t.after(() => h.close()); const session = await h.session();
      h.extract((input) => {
        const groups = [entity(input, "Alpha", undefined, { entityId: "duplicate" }),
          entity(input, "Gamma", undefined, { entityId: "duplicate" }), entity(input, "Beta")];
        return { currentTopicNames: [], entities: reverse ? groups.reverse() : groups };
      });
      const { result } = await h.answer(session.id, "Alpha、Beta、Gamma 值得分别了解。");
      assert.equal(result.status, "completed");
      assert.deepEqual(result.markers.map((marker) => marker.text), ["Beta"]);
      assert.deepEqual(result.validation?.entities, {
        received: 3, accepted: 1, discarded: 2, reasons: { duplicate_entity_id: 2 },
      });
      assert.equal(h.store.listResearchTermEntities(session.id).length, 1);
    });
  }
});

test("position conflicts discard only the contested mentions and preserve each entity's other locations", async (t) => {
  for (const contestedText of ["Java", "ava"]) {
    await t.test(contestedText === "Java" ? "same range" : "overlapping ranges", async (t) => {
      const h = await harness(); t.after(() => h.close()); const session = await h.session();
      h.extract((input) => ({ currentTopicNames: [], entities: [
        entity(input, "语言", ["Java", "Language", "Language"]),
        entity(input, "岛屿", [contestedText, "Island"]), entity(input, "Beta"),
      ] }));
      const { result } = await h.answer(session.id, "Java 的含义待定。Language 可继续了解。Island 可继续了解。Beta 独立。");
      assert.equal(result.status, "completed");
      assert.deepEqual(result.markers.map((marker) => marker.text), ["Language", "Island", "Beta"]);
      assert.deepEqual(result.validation?.mentions, {
        received: 6, accepted: 3, discarded: 3, reasons: { conflicting_location: 2, duplicate_location: 1 },
      });
      const entries = h.store.listResearchTermEntities(session.id);
      assert.equal(entries.length, 3);
      assert.ok(entries.every((entry) => entry.sourceKeys.filter((key) => key.startsWith("mention:")).length === 1));
      assert.equal(new Set(result.markers.map((marker) => marker.entityId)).size, 3);
    });
  }
});

test("supplied context cannot fall back to a unique homonym in the wrong block or search another block", async (t) => {
  const h = await harness(); t.after(() => h.close()); const session = await h.session();
  h.extract((input) => ({ currentTopicNames: [], entities: [
    entity(input, "岛屿", ["Java"], { mentions: [{ blockOrdinal: 0, text: "Java", suffix: " 是岛屿。" }] }),
    entity(input, "Beta", ["Beta"], { mentions: [{ blockOrdinal: 1, text: "Beta" }] }),
  ] }));
  const { result } = await h.answer(session.id, "Java 是编程语言。\n\nJava 是岛屿。Beta 值得了解。");
  assert.equal(result.status, "completed");
  assert.deepEqual(result.markers.map((marker) => [marker.text, marker.blockOrdinal]), [["Beta", 1]]);
  assert.equal(result.validation?.mentions.reasons.unresolved_location, 1);
});

test("empty model output and all-discarded candidates are distinct completed records and reuse their result", async (t) => {
  const h = await harness(); t.after(() => h.close()); const session = await h.session();
  const empty = await h.answer(session.id, "Alpha 值得了解。");
  h.extract((input) => ({ currentTopicNames: [], entities: [entity(input, "Alpha", undefined, {
    mentions: [{ blockOrdinal: 99, text: "Alpha" }],
  })] }));
  const discarded = await h.answer(session.id, "Alpha 值得了解。");
  assert.deepEqual(empty.result.validation, {
    entities: { received: 0, accepted: 0, discarded: 0, reasons: {} },
    mentions: { received: 0, accepted: 0, discarded: 0, reasons: {} },
  });
  assert.deepEqual(discarded.result.validation, {
    entities: { received: 1, accepted: 0, discarded: 1, reasons: { no_valid_mentions: 1 } },
    mentions: { received: 1, accepted: 0, discarded: 1, reasons: { invalid_block: 1 } },
  });
  for (const answer of [empty, discarded]) {
    assert.equal(answer.result.status, "completed");
    assert.equal(answer.result.retryable, false);
    assert.deepEqual(answer.result.markers, []);
    assert.deepEqual(await h.service.termMarkers.reviewForResearchTask(answer.turn.task), answer.result);
  }
  assert.equal(h.inputs.length, 2);
});

test("unsplittable output and provider failures still fail the extraction without affecting the answer", async (t) => {
  const cases = ["{", "null", "[]", "42", "{}",
    '{"currentTopicNames":[],"entities":{}}', new SyntaxError("Term entity extraction output was truncated"), new Error("provider unavailable")];
  for (const output of cases) {
    await t.test(String(output), async (t) => {
      const h = await harness(); t.after(() => h.close()); const session = await h.session();
      h.extract(() => { if (output instanceof Error) throw output; return output; });
      const { result, turn } = await h.answer(session.id, "Alpha 正文已经完成。");
      assert.equal(result.status, "failed");
      assert.equal(result.error?.code, output instanceof Error && !(output instanceof SyntaxError) ? "provider_error" : "invalid_output");
      assert.equal(result.validation, undefined);
      assert.deepEqual(result.markers, []);
      assert.deepEqual(h.store.listResearchTermEntities(session.id), []);
      assert.equal(h.store.listResearchSidecarRecords({ bodyVersionId: result.bodyVersionId, kind: "term-marker" }).length, 0);
      assert.equal(h.store.getResearchTask(turn.task.id)!.status, "completed");
      assert.equal(h.store.getResearchMessage(turn.outputMessage.id)!.content, "Alpha 正文已经完成。");
    });
  }
});

test("formal extraction groups Chinese, English and abbreviation mentions before registering one persistent entity", async (t) => {
  const h = await harness(); t.after(() => h.close());
  const session = await h.session();
  h.extract((input) => ({ currentTopicNames: [], entities: [entity(input, "自然语言处理", ["自然语言处理", "Natural Language Processing", "NLP"])] }));
  const { result } = await h.answer(session.id, "自然语言处理（Natural Language Processing，NLP）涵盖多种文本计算方法。", "有哪些文本计算领域可以继续了解？");
  assert.equal(result.status, "completed");
  assert.equal(result.promptVersion, TERM_MARKER_EXTRACTION_PROMPT_VERSION);
  const entries = h.store.listResearchTermEntities(session.id);
  assert.equal(entries.length, 1);
  assert.equal(entries[0]!.sourceKeys.filter((key) => key.startsWith("mention:")).length, 4, "Original names and the combined interaction range retain trusted sources");
  assert.equal(result.markers[0]!.text, "自然语言处理（Natural Language Processing，NLP）");
  assert.deepEqual(entries[0]!.aliases, ["自然语言处理", "Natural Language Processing", "NLP"]);
  assert.equal(result.markers[0]!.entityId, entries[0]!.id);
  assert.equal(entries[0]!.conceptNodeId, undefined);
  assert.equal(h.store.listResearchNodes(session.id).length, 1, "Extraction creates no node");
  assert.equal(h.store.listResearchTermPreviewsByNode(session.id).length, 0, "Extraction generates no explanation");
});

test("later answers and a restarted process reuse an alias identity before any preview or node exists", async (t) => {
  const h = await harness(); t.after(() => h.close());
  const session = await h.session();
  h.extract((input) => ({ currentTopicNames: [], entities: [entity(input, "沃伦·巴菲特", ["沃伦·巴菲特", "Warren Buffett"])] }));
  const first = await h.answer(session.id, "沃伦·巴菲特（Warren Buffett）建立了自己的投资实践。", "哪些投资者值得了解？");
  const id = first.result.markers[0]!.entityId!;
  await h.restart();
  h.extract((input) => {
    const prior = input.entities?.find((entry) => entry.id === id);
    assert.equal(prior?.name, "沃伦·巴菲特");
    assert.equal(prior.conceptNodeId, undefined);
    return { currentTopicNames: [], entities: [entity(input, prior.name, ["巴菲特"], { existingEntityId: prior.id })] };
  });
  const next = await h.answer(session.id, "巴菲特持有企业股权，选择依据需要结合其投资方法进一步理解。");
  assert.equal(next.result.status, "completed");
  assert.equal(next.result.markers[0]!.entityId, id);
  assert.ok(h.store.getResearchTermEntity(id)?.aliases.includes("巴菲特"));
  assert.equal(h.store.listResearchTermEntities(session.id).length, 1);
});

test("legacy answer-local alias groups without nodes recover a reusable identity and follow session deletion", async (t) => {
  const h = await harness(); t.after(() => h.close()); const session = await h.session();
  const body = "自然语言处理也写作 NLP，两者在这篇回答中指同一个领域。";
  const first = await h.answer(session.id, body);
  const markers = ["自然语言处理", "NLP"].map((text, index) => {
    const startOffset = body.indexOf(text);
    return { text, category: "concept" as const, entityId: `entity:${first.turn.outputMessage.id}:nlp`, mentionId: `old-${index}`,
      blockOrdinal: 0, startOffset, endOffset: startOffset + text.length,
      location: { contentId: first.turn.outputMessage.id, bodyVersionId: first.result.bodyVersionId, exact: text,
        sourceRange: { startOffset, endOffset: startOffset + text.length } } };
  });
  await h.store.upsertResearchTermMarkerTask({ ...first.result, promptVersion: "term-marker-extraction-v7", markers });
  await h.restart();
  const [recovered] = h.store.listResearchTermEntities(session.id);
  assert.ok(recovered);
  assert.equal(recovered.conceptNodeId, undefined);
  assert.deepEqual(recovered.aliases, ["自然语言处理", "NLP"]);
  assert.deepEqual(h.store.getResearchTermMarkerTask(first.result.id)?.markers.map((marker) => marker.entityId), [recovered.id, recovered.id]);
  h.extract((input) => ({ currentTopicNames: [], entities: [entity(input, "自然语言处理", ["NLP"], { existingEntityId: recovered.id })] }));
  const next = await h.answer(session.id, "NLP 的不同方法需要进一步研究。");
  assert.equal(next.result.markers[0]?.entityId, recovered.id);
  await h.store.deleteResearchSession(session.id);
  assert.equal(h.store.getResearchTermEntity(recovered.id), undefined);
});

test("session catalogs isolate identity and reject foreign or invented persistent IDs", async (t) => {
  const h = await harness(); t.after(() => h.close());
  const a = await h.session(); const b = await h.session();
  h.extract((input) => ({ currentTopicNames: [], entities: [entity(input, "贝叶斯网络")] }));
  const first = await h.answer(a.id, "贝叶斯网络使用图结构表达变量之间的依赖。");
  const foreignId = first.result.markers[0]!.entityId!;
  h.extract((input) => {
    assert.deepEqual(input.entities, []);
    return { currentTopicNames: [], entities: [entity(input, "贝叶斯网络", undefined, { existingEntityId: foreignId })] };
  });
  assert.deepEqual((await h.answer(b.id, "贝叶斯网络描述概率依赖。")).result.markers, []);
  assert.equal(h.store.listResearchTermEntities(b.id).length, 0);
  h.extract((input) => ({ currentTopicNames: [], entities: [entity(input, "贝叶斯网络", undefined, { existingEntityId: "invented-entity" })] }));
  assert.deepEqual((await h.answer(b.id, "贝叶斯网络还涉及条件概率。")).result.markers, []);
  h.extract((input) => ({ currentTopicNames: [], entities: [entity(input, "贝叶斯网络")] }));
  const own = await h.answer(b.id, "贝叶斯网络值得继续了解其推断算法。");
  assert.notEqual(own.result.markers[0]!.entityId, foreignId);
});

test("concurrent extractions in one session see the prior registration instead of creating parallel identities", async (t) => {
  const h = await harness(); t.after(() => h.close()); const session = await h.session();
  const first = await h.answer(session.id, "沃伦·巴菲特是这里提到的投资者。");
  const next = await h.answer(session.id, "Warren Buffett 的投资方法值得研究。");
  await h.store.upsertResearchTermMarkerTask({ ...first.result, status: "queued" });
  await h.store.upsertResearchTermMarkerTask({ ...next.result, status: "queued" });
  let release!: () => void; let started!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  const firstStarted = new Promise<void>((resolve) => { started = resolve; });
  let calls = 0;
  h.extract(async (input) => {
    calls += 1;
    if (calls === 1) { assert.deepEqual(input.entities, []); started(); await blocked; }
    else assert.equal(input.entities?.length, 1, "The second model call must observe the committed first entity");
    const text = input.blocks[0]!.text.includes("沃伦") ? "沃伦·巴菲特" : "Warren Buffett";
    return { currentTopicNames: [], entities: [entity(input, "沃伦·巴菲特", [text], { existingEntityId: input.entities?.[0]?.id })] };
  });
  const one = h.service.termMarkers.processTask(first.result.id);
  await firstStarted;
  const two = h.service.termMarkers.processTask(next.result.id);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(calls, 1);
  release();
  await Promise.all([one, two]);
  assert.equal(h.store.getResearchTermMarkerTask(first.result.id)?.markers[0]?.entityId,
    h.store.getResearchTermMarkerTask(next.result.id)?.markers[0]?.entityId);
  assert.equal(h.store.listResearchTermEntities(session.id).length, 1);
});

test("a superseded extraction claim cannot leave an entity from stale model output", async (t) => {
  const h = await harness(); t.after(() => h.close()); const session = await h.session();
  const first = await h.answer(session.id, "条件随机场描述结构化输出。");
  const queued = await h.store.upsertResearchTermMarkerTask({ ...first.result, status: "queued" });
  // 模型返回前替换生成尝试，旧结果不能登记身份。
  h.extract(async (input) => {
    const current = h.store.getResearchTermMarkerTask(queued.id)!;
    await h.store.upsertResearchTermMarkerTask({ ...current, status: "queued", generationAttempt: current.generationAttempt + 1 });
    return { currentTopicNames: [], entities: [entity(input, "条件随机场")] };
  });
  await h.service.termMarkers.processTask(queued.id);
  assert.equal(h.store.listResearchTermEntities(session.id).length, 0);
  assert.equal(h.store.getResearchTermMarkerTask(queued.id)?.status, "queued");
});

test("a body version replaced during extraction cannot register any candidate from the old output", async (t) => {
  const h = await harness(); t.after(() => h.close()); const session = await h.session();
  const first = await h.answer(session.id, "Alpha 原正文已经完成。");
  await h.service.termMarkers.enqueueForResearchTask(first.turn.task, true);
  h.extract(async (input) => {
    const message = h.store.getResearchMessage(first.turn.outputMessage.id)!;
    const db = new DatabaseSync(h.databasePath);
    try {
      db.prepare("UPDATE research_messages SET record_json = ? WHERE id = ?")
        .run(JSON.stringify({ ...message, content: "Beta 已经替换原正文。" }), message.id);
    } finally { db.close(); }
    await h.service.termMarkers.enqueueForResearchTask(first.turn.task, true);
    return { currentTopicNames: [], entities: [entity(input, "Alpha")] };
  });
  await h.service.termMarkers.processTask(first.result.id);
  const current = h.store.getResearchTermMarkerTask(first.result.id)!;
  assert.equal(current.status, "queued");
  assert.notEqual(current.bodyVersionId, first.result.bodyVersionId);
  assert.equal(current.validation, undefined);
  assert.deepEqual(current.markers, []);
  assert.deepEqual(h.store.listResearchTermEntities(session.id), []);
  assert.equal(h.store.getResearchTask(first.turn.task.id)!.status, "completed");
});

test("same-name different-meaning groups remain distinct and name equality never forces a merge", async (t) => {
  const h = await harness(); t.after(() => h.close());
  const session = await h.session();
  h.extract((input) => {
    const first = entity(input, "苹果", undefined, { description: "苹果公司，一家消费电子企业。" });
    // 真实模型可能在 text 多带空白、数值范围却仍覆盖名称本身；不能因此丢失同名实体。
    first.mentions[0]!.text = "苹果 ";
    const second = entity(input, "苹果", undefined, { description: "苹果，一种水果。" });
    const startOffset = input.blocks[0]!.text.lastIndexOf("苹果");
    second.mentions = [{ ...second.mentions[0]!, startOffset, endOffset: startOffset + 2 }];
    return { currentTopicNames: [], entities: [first, second] };
  });
  const answer = await h.answer(session.id, "苹果生产手机，餐桌上的苹果则是一种水果。");
  assert.equal(answer.result.markers.length, 2);
  assert.notEqual(answer.result.markers[0]!.entityId, answer.result.markers[1]!.entityId);
  assert.equal(h.store.listResearchTermEntities(session.id).length, 2);
  assert.notEqual(h.store.getResearchTermEntity(answer.result.markers[0]!.entityId!)?.description,
    h.store.getResearchTermEntity(answer.result.markers[1]!.entityId!)?.description);
});

test("interaction range text is not automatically promoted into a semantic alias", async (t) => {
  const h = await harness(); t.after(() => h.close()); const session = await h.session();
  h.extract((input) => ({ currentTopicNames: [], entities: [entity(input, "沃伦·巴菲特", ["沃伦·巴菲特（Warren Buffett）"], {
    aliases: ["Warren Buffett", "巴菲特"],
  })] }));
  await h.answer(session.id, "沃伦·巴菲特（Warren Buffett）以长期投资著称。");
  assert.deepEqual(h.store.listResearchTermEntities(session.id)[0]?.aliases, ["沃伦·巴菲特", "Warren Buffett", "巴菲特"]);
});

test("invalid ranges and node IDs cannot create identities, and truncated collections fail honestly", async (t) => {
  const h = await harness(); t.after(() => h.close()); const session = await h.session();
  h.extract((input) => ({ currentTopicNames: [], entities: [entity(input, "马尔可夫链", undefined, { conceptNodeId: "foreign-node" })] }));
  assert.deepEqual((await h.answer(session.id, "马尔可夫链描述状态转移。")).result.markers, []);
  h.extract((input) => ({ currentTopicNames: [], entities: [entity(input, "马尔可夫链", undefined, { mentions: [{ text: "不存在的名称", blockOrdinal: 0, startOffset: 0, endOffset: 6 }] })] }));
  assert.deepEqual((await h.answer(session.id, "马尔可夫链描述状态转移。")).result.markers, []);
  h.extract(() => '{"currentTopicNames":[],"entities":[{"entityId":"partial"');
  const failed = await h.answer(session.id, "马尔可夫链可以继续研究其稳定分布。");
  assert.equal(failed.result.status, "failed");
  assert.equal(failed.result.error?.code, "invalid_output");
  assert.deepEqual(failed.result.markers, []);
  assert.equal(h.store.listResearchTermEntities(session.id).length, 0);
  assert.equal(h.store.getResearchTask(failed.turn.task.id)?.status, "completed");
});

test("registered semantic identity survives node creation and restart without owning a position's node", async t => {
  const h = await harness(); t.after(() => h.close()); const session = await h.session();
  h.extract(input => ({ currentTopicNames: [], entities: [entity(input, "自然语言处理", ["自然语言处理", "NLP"])] }));
  const first = await h.answer(session.id, "自然语言处理（NLP）包含文本分析方法。");
  const originalId = first.result.markers[0]!.entityId!;
  const opened = await h.service.termPreviews.start(session.id, { messageId: first.turn.outputMessage.id, marker: first.result.markers[0]! }, randomUUID());
  await h.service.termPreviews.processTask(opened.preview.id);
  const grown = await h.service.nodeGrowth.startChildNodeFromTermPreview(opened.preview.id, randomUUID());
  await h.restart();
  assert.equal(h.store.getResearchTermEntity(originalId)?.conceptNodeId, undefined);
  h.extract(input => ({ currentTopicNames: [], entities: [entity(input, "自然语言处理", ["NLP"], { existingEntityId: originalId, conceptNodeId: grown.node.id })] }));
  const later = await h.answer(session.id, "NLP 的处理方法还可以继续了解。");
  assert.equal(later.result.markers[0]!.entityId, originalId);
  const next = await h.service.termPreviews.start(session.id, { messageId: later.turn.outputMessage.id, marker: later.result.markers[0]! }, randomUUID());
  assert.notEqual(next.preview.id, opened.preview.id);
  assert.equal(next.preview.status, "queued");
  assert.equal(next.preview.conceptNodeId, undefined);
  assert.equal(h.store.getResearchTermPreview(opened.preview.id)?.conceptNodeId, grown.node.id);
});

test("a grouped alias preview grows only from its own exact position without trusting client identity fields", async (t) => {
  const h = await harness(); t.after(() => h.close()); const session = await h.session();
  const body = "沃伦·巴菲特（Warren Buffett）以长期投资著称。";
  h.extract((input) => ({ currentTopicNames: [], entities: [entity(input, "沃伦·巴菲特", ["沃伦·巴菲特", "Warren Buffett"])] }));
  const first = await h.answer(session.id, body);
  const firstMarker = first.result.markers[0]!;
  h.extract((input) => ({ currentTopicNames: [], entities: [entity(input, "沃伦·巴菲特", ["Warren Buffett"], { existingEntityId: firstMarker.entityId })] }));
  const later = await h.answer(session.id, "Warren Buffett 关注企业长期经营。", "还有哪些判断方法？");
  const aliasMarker = later.result.markers[0]!;
  const accepted = await h.service.termPreviews.start(session.id, { messageId: first.turn.outputMessage.id, marker: firstMarker }, randomUUID());
  await h.service.termPreviews.processTask(accepted.preview.id);
  const alias = await h.service.termPreviews.start(session.id, { messageId: later.turn.outputMessage.id, marker: aliasMarker }, randomUUID());
  assert.notEqual(alias.preview.id, accepted.preview.id);
  await h.service.termPreviews.processTask(alias.preview.id);
  await assert.rejects(h.service.nodeGrowth.startChildNodeFromTermPreview(accepted.preview.id, randomUUID(), { messageId: later.turn.outputMessage.id, marker: aliasMarker }), /source position/);
  const grown = await h.service.nodeGrowth.startChildNodeFromTermPreview(alias.preview.id, randomUUID(), {
    messageId: later.turn.outputMessage.id, marker: { ...aliasMarker, entityId: "forged-client-identity" },
  });
  assert.equal(grown.selection?.text, "Warren Buffett");
  assert.equal(h.store.getResearchTermEntity(firstMarker.entityId!)?.conceptNodeId, undefined);
  assert.equal(h.store.getResearchTermPreview(alias.preview.id)?.conceptNodeId, grown.node.id);
});

test("valid-looking JSON reported as truncated by the provider cannot become a successful extraction", async () => {
  for (const finishReason of ["length", "max_tokens"]) {
    const gateway = new ModelGateway({ name: "truncated-fixture", async complete() {
      return { model: "fixture", content: '{"currentTopicNames":[],"entities":[]}', finishReason };
    } });
    await assert.rejects(gateway.extractTermMarkers({ phase: "full", blocks: [], coveredTerms: [], nodeDepth: 0 }), /truncated/);
  }
});

test("formal completion validates all candidates and preserves the selected entities and sidecars through restart", async (t) => {
  const h = await harness(); t.after(() => h.close()); const session = await h.session();
  const names = ["幂等键", "事务发件箱", "补偿事务", "两阶段提交", "写入栅栏", "版本向量", "混合逻辑时钟", "法定人数", "读修复", "反熵同步",
    "布隆过滤器", "一致性哈希", "跳跃哈希", "令牌桶", "漏桶", "指数退避", "熔断器", "背压", "尾延迟", "请求合并",
    "工作窃取", "多版本并发控制", "快照隔离", "可串行化", "谓词锁", "预写日志", "检查点", "日志压缩", "分段索引", "向量化执行"];
  const body = names.map((name, index) => `## 环节 ${index + 1}\n${name}在这个环节有尚未展开的具体机制，适合继续了解。`).join("\n\n");
  h.extract((input) => ({ currentTopicNames: [], entities: names.map((name) => entity(input, name)) }));
  const answer = await h.answer(session.id, body, "如何分析一个复杂系统中的各环节？");
  assert.equal(answer.result.status, "completed");
  assert.equal(answer.result.validation?.entities.accepted, 30);
  const selected = names;
  const verify = async () => {
    const view = await h.service.getResearchNodeView(session.id);
    const markers = view.termDetections![answer.turn.outputMessage.id]!.terms;
    assert.deepEqual(markers.map((marker) => marker.canonicalName), selected);
    assert.deepEqual(h.store.listResearchTermEntities(session.id).map((entry) => entry.name).sort(), [...selected].sort());
    assert.equal(new Set(markers.map((marker) => marker.entityId)).size, 30);
    assert.equal(h.store.getResearchTermMarkerTask(answer.result.id)?.selection, undefined);
    const sidecars = h.store.listResearchSidecarRecords({ bodyVersionId: answer.result.bodyVersionId, kind: "term-marker" });
    assert.deepEqual(sidecars.map((record) => record.location.sourceRange.startOffset).sort((a, b) => a - b),
      markers.map((marker) => marker.location!.sourceRange.startOffset));
    for (const marker of markers) assert.equal(body.slice(marker.location!.sourceRange.startOffset, marker.location!.sourceRange.endOffset), marker.text);
    assert.equal(h.store.getResearchMessage(answer.turn.outputMessage.id)?.content, body);
    assert.equal(h.store.listResearchNodes(session.id).length, 1);
  };
  await verify(); await h.restart(); await verify();
});

test("adjacent confirmed aliases merge including single-mention output, formatting, UTF16 and CRLF", async (t) => {
  for (const sample of [
    { body: "沃伦·巴菲特（Warren Buffett）重视企业经营。", text: "沃伦·巴菲特", expected: "沃伦·巴菲特（Warren Buffett）" },
    { body: "沃伦·巴菲特 (Warren Buffett) 重视企业经营。", text: "Warren Buffett", expected: "沃伦·巴菲特 (Warren Buffett)" },
    { body: "😀\n**沃伦·巴菲特**（*Warren Buffett*）重视企业经营。", text: "沃伦·巴菲特", expected: "**沃伦·巴菲特**（*Warren Buffett*）" },
    { body: "😀\r\n**沃伦·巴菲特**（*Warren Buffett*）重视企业经营。", text: "沃伦·巴菲特", expected: "**沃伦·巴菲特**（*Warren Buffett*）" },
    { body: "## **沃伦·巴菲特**（*Warren Buffett*）\n重视企业经营。", text: "沃伦·巴菲特", expected: undefined },
    { body: "沃伦·巴菲特\n（Warren Buffett）重视企业经营。", text: "沃伦·巴菲特", expected: "沃伦·巴菲特\n（Warren Buffett）" },
    { body: "| 人物 | 观点 |\n| --- | --- |\n| **沃伦·巴菲特**（*Warren Buffett*） | 长期经营 |", text: "沃伦·巴菲特", expected: "**沃伦·巴菲特**（*Warren Buffett*）" },
    { body: "- **沃伦·巴菲特**（*Warren Buffett*）关注经营。\n- 后一项保持独立。", text: "沃伦·巴菲特", expected: "**沃伦·巴菲特**（*Warren Buffett*）" },
  ]) await t.test(sample.body, async (t) => {
    const h = await harness(); t.after(() => h.close()); const session = await h.session();
    h.extract((input) => ({ currentTopicNames: [], entities: [entity(input, "沃伦·巴菲特", [sample.text], { aliases: ["沃伦·巴菲特", "Warren Buffett"] })] }));
    const answer = await h.answer(session.id, sample.body);
    assert.equal(answer.result.status, "completed");
    if (sample.expected === undefined) {
      assert.deepEqual(answer.result.markers, []);
      assert.deepEqual(h.store.listResearchTermEntities(session.id), []);
      return;
    }
    assert.equal(answer.result.markers.length, 1);
    const marker = answer.result.markers[0]!;
    assert.equal(marker.text, sample.expected);
    const content = normalizeBodyContent(h.store.getResearchMessage(answer.turn.outputMessage.id)!.content);
    assert.equal(content.slice(marker.location!.sourceRange.startOffset, marker.location!.sourceRange.endOffset), sample.expected);
    const open = await h.service.termPreviews.start(session.id, { messageId: answer.turn.outputMessage.id, marker }, randomUUID());
    assert.equal(open.preview.answerInput?.question, `解释一下「${sample.expected}」。`);
    await h.service.termPreviews.processTask(open.preview.id);
    const grown = await h.service.nodeGrowth.startChildNodeFromTermPreview(open.preview.id, randomUUID(), { messageId: answer.turn.outputMessage.id, marker });
    assert.equal(grown.node.termConcept?.name, "沃伦·巴菲特");
    assert.equal(grown.selection?.text, sample.expected);
    const originState = JSON.parse(h.store.getSetting(`node_context:${grown.node.id}`)!);
    assert.equal(originState.origin.kind, "weak_marker");
    assert.equal(originState.origin.excerpt, sample.expected);
    assert.equal(originState.origin.startOffset, sample.body.indexOf(sample.expected));
    assert.equal(originState.origin.readingContext, sample.body);
    assert.equal(originState.originRound.assistant, sample.body);
    assert.equal(h.store.getResearchMessage(answer.turn.outputMessage.id)!.content, sample.body);
    const view = await h.service.getResearchNodeView(session.id);
    assert.deepEqual(view.termDetections![answer.turn.outputMessage.id]!.terms, answer.result.markers);
    assert.deepEqual(h.store.getResearchTermEntity(marker.entityId!)!.aliases, ["沃伦·巴菲特", "Warren Buffett"]);
    await h.restart();
    const again = await h.service.termPreviews.start(session.id, { messageId: answer.turn.outputMessage.id, marker }, randomUUID());
    assert.equal(again.preview.id, open.preview.id);
    assert.equal(again.preview.conceptNodeId, grown.node.id);
    const first = await h.service.research.submitMessageToNode(grown.node.id, "这里的经营观点是什么意思？", randomUUID());
    await h.service.research.processTask(first.task.id);
    assert.equal(h.store.getResearchTask(first.task.id)?.status, "completed");
    const prepared = JSON.parse(h.store.getSetting(`node_context:${grown.node.id}`)!);
    assert.equal(prepared.context.adoptedOrigin.excerpt, sample.expected);
    assert.equal(prepared.context.adoptedOrigin.readingContext, sample.body);
    assert.equal(prepared.originRound.assistant, sample.body);
  });
});

test("every valid body position excludes headings and code and keeps homonym identities across containers", async (t) => {
  const h = await harness(); t.after(() => h.close()); const session = await h.session();
  const body = "# Java\n`Java` 是示例代码。\n\n- Java\n- JVM\n\n## 后面的章节\nJava 编程语言有其他细节。\n\n| 地理 | 别称 |\n| --- | --- |\n| Java | 爪哇岛 |";
  h.extract((input) => {
    const mentions = (text: string, select: (block: string) => boolean) => input.blocks.filter((block) => select(block.text)).map((block) => ({
      blockOrdinal: block.ordinal, text, startOffset: block.text.indexOf(text), endOffset: block.text.indexOf(text) + text.length,
    }));
    return { currentTopicNames: [], entities: [
      entity(input, "Java 编程语言", ["Java"], { mentions: [
        ...mentions("Java", (block) => block.startsWith("# Java")),
        { blockOrdinal: 0, text: "Java", startOffset: body.indexOf("`Java`") + 1, endOffset: body.indexOf("`Java`") + 5 },
        ...mentions("Java", (block) => block.startsWith("-")),
        ...mentions("JVM", (block) => block.startsWith("-")),
        ...mentions("Java", (block) => block.includes("编程语言有")),
      ], aliases: ["Java", "JVM"] }),
      entity(input, "爪哇岛", ["Java", "爪哇岛"], { mentions: [
        ...mentions("Java", (block) => block.startsWith("|")), ...mentions("爪哇岛", (block) => block.startsWith("|")),
      ] }),
    ] };
  });
  const answer = await h.answer(session.id, body);
  assert.equal(answer.result.status, "completed");
  assert.equal(answer.result.markers.length, 5);
  assert.deepEqual(answer.result.markers.map((marker) => marker.text), ["Java", "JVM", "Java", "Java", "爪哇岛"]);
  assert.equal(new Set(answer.result.markers.map((marker) => marker.entityId)).size, 2);
  assert.equal(answer.result.markers[0]!.location!.sourceRange.startOffset, body.indexOf("- Java") + 2);
  assert.ok(answer.result.markers[3]!.location!.sourceRange.startOffset > body.indexOf("| ---"));
});

test("adjacent identical names with explicitly different identities never merge", async (t) => {
  const h = await harness(); t.after(() => h.close()); const session = await h.session();
  const body = "Java（Java）在这里分别指编程语言和印度尼西亚的岛屿。";
  h.extract((input) => ({ currentTopicNames: [], entities: [
    entity(input, "Java 编程语言", ["Java"], { aliases: ["Java"], mentions: [{ blockOrdinal: 0, text: "Java", startOffset: 0, endOffset: 4 }] }),
    entity(input, "爪哇岛", ["Java"], { aliases: ["Java"], mentions: [{ blockOrdinal: 0, text: "Java", startOffset: 5, endOffset: 9 }] }),
  ] }));
  const answer = await h.answer(session.id, body);
  assert.equal(answer.result.status, "completed");
  assert.deepEqual(answer.result.markers.map((marker) => [marker.text, marker.startOffset, marker.endOffset]), [["Java", 0, 4], ["Java", 5, 9]]);
  const previews = await Promise.all(answer.result.markers.map((marker) => h.service.termPreviews.start(session.id, { messageId: answer.turn.outputMessage.id, marker }, randomUUID())));
  assert.notEqual(previews[0]!.preview.id, previews[1]!.preview.id);
});

test("saved preview sources stay separate from a newly merged display range", async (t) => {
  const h = await harness(); t.after(() => h.close()); const session = await h.session();
  const body = "沃伦·巴菲特（Warren Buffett）长期投资。";
  h.extract((input) => ({ currentTopicNames: [], entities: [entity(input, "沃伦·巴菲特", ["沃伦·巴菲特"], { aliases: ["沃伦·巴菲特", "Warren Buffett"] })] }));
  const answer = await h.answer(session.id, body);
  const combined = answer.result.markers[0]!;
  const oldMarker = { ...combined, text: "沃伦·巴菲特", endOffset: "沃伦·巴菲特".length, mentionId: "old-chinese-mention",
    location: { ...combined.location!, exact: "沃伦·巴菲特", sourceRange: { startOffset: 0, endOffset: "沃伦·巴菲特".length } } };
  await h.store.upsertResearchTermMarkerTask({ ...answer.result, markers: [oldMarker] });
  const selection = buildTermMentionSelection(session, h.store.getResearchNode(session.id)!, h.store.getResearchMessageBody(answer.turn.outputMessage.id)!, oldMarker);
  const saved = await h.store.createResearchTermPreview({
    id: randomUUID(), idempotencyKey: randomUUID(), sessionId: session.id, nodeId: session.id, messageId: answer.turn.outputMessage.id,
    entityId: combined.entityId, marker: oldMarker, markerKey: termPreviewMarkerKey(answer.turn.outputMessage.id, oldMarker), selectionId: selection.id,
    status: "completed", content: "沃伦·巴菲特是一位以长期持有优质企业著称的投资者。", retryable: false,
    promptVersion: TERM_PREVIEW_PROMPT_VERSION, createdAt: selection.createdAt, updatedAt: selection.createdAt, completedAt: selection.createdAt,
  }, selection);
  await h.store.upsertResearchTermMarkerTask({ ...answer.result, markers: [combined, oldMarker] });
  const view = await h.service.getResearchNodeView(session.id);
  assert.deepEqual(view.termDetections![answer.turn.outputMessage.id]!.terms.map((marker) => marker.text), [combined.text]);
  const grown = await h.service.nodeGrowth.startChildNodeFromTermPreview(saved.preview.id, randomUUID());
  assert.equal(grown.selection?.text, oldMarker.text);
  const current = view.termDetections![answer.turn.outputMessage.id]!.terms[0]!;
  await assert.rejects(h.service.nodeGrowth.startChildNodeFromTermPreview(saved.preview.id, randomUUID(), { messageId: answer.turn.outputMessage.id, marker: current }), /source position/);
  const separate = await h.service.termPreviews.start(session.id, { messageId: answer.turn.outputMessage.id, marker: current }, randomUUID());
  await h.service.termPreviews.processTask(separate.preview.id);
  const expanded = await h.service.nodeGrowth.startChildNodeFromTermPreview(separate.preview.id, randomUUID());
  assert.notEqual(expanded.node.id, grown.node.id);
  assert.equal(expanded.selection?.text, combined.text);
  await h.restart();
  const oldTask = h.service.termPreviews.getPreview(saved.preview.id);
  assert.equal(oldTask.conceptNodeId, grown.node.id);
  assert.deepEqual(h.store.getResearchTermEntity(combined.entityId!)!.aliases, ["沃伦·巴菲特", "Warren Buffett"]);
});

test("a malformed late candidate beyond 24 is isolated while incomplete JSON still fails", async (t) => {
  const h = await harness(); t.after(() => h.close()); const session = await h.session();
  const names = Array.from({ length: 31 }, (_, index) => `Mechanism${String(index).padStart(2, "0")}`);
  h.extract((input) => {
    const entities = names.map((name) => entity(input, name));
    entities.at(-1)!.mentions[0]!.blockOrdinal = 999;
    return { currentTopicNames: [], entities };
  });
  const answer = await h.answer(session.id, names.join("、"));
  assert.equal(answer.result.status, "completed");
  assert.equal(answer.result.validation?.entities.accepted, 30);
  assert.equal(answer.result.validation?.mentions.reasons.invalid_block, 1, "Invalid late candidates remain isolated");
  assert.deepEqual(answer.result.markers.map((marker) => marker.text), names.slice(0, 30));
  const registered = h.store.listResearchTermEntities(session.id);
  assert.equal(registered.length, 30);
  const view = await h.service.getResearchNodeView(session.id);
  assert.equal(view.termDetections![answer.turn.outputMessage.id]!.status, "ready");
  h.extract(() => '{"currentTopicNames":[],"entities":[');
  const incomplete = await h.answer(session.id, names.join("、"));
  assert.equal(incomplete.result.error?.code, "invalid_output");
  assert.deepEqual(h.store.listResearchTermEntities(session.id), registered);
});

test("regenerated same-position homonyms never inherit stale preview identity or content, including after restart", async (t) => {
  for (const scenario of ["unbound", "bound", "legacy-marker-location"] as const) {
    const bound = scenario !== "unbound";
    await t.test(scenario, async (t) => {
      const h = await harness(); t.after(() => h.close()); const session = await h.session();
      let name = "苹果公司";
      h.extract((input) => ({ currentTopicNames: [], entities: [entity(input, name, ["苹果"], { description: name })] }));
      h.previewContent("苹果公司是一家生产手机和电脑的科技企业。");
      const first = await h.answer(session.id, "苹果是一家生产手机的公司，其发展历史值得研究。");
      const company = first.result.markers[0]!;
      const old = await h.service.termPreviews.start(session.id, { messageId: first.turn.outputMessage.id, marker: company }, randomUUID());
      await h.service.termPreviews.processTask(old.preview.id);
      const grown = bound ? await h.service.nodeGrowth.startChildNodeFromTermPreview(old.preview.id, randomUUID()) : undefined;
      if (scenario === "legacy-marker-location") await h.restart((db) => {
        const record = JSON.parse((db.prepare("SELECT record_json FROM research_term_previews WHERE id = ?").get(old.preview.id) as { record_json: string }).record_json);
        delete record.marker.location;
        db.prepare("UPDATE research_term_previews SET record_json = ? WHERE id = ?").run(JSON.stringify(record), old.preview.id);
      });
      name = "苹果水果";
      const current = await h.regenerate(first.turn.task.id, "苹果是一种常见水果，其种植与成熟过程值得研究。");
      const fruit = current.markers[0]!;
      assert.notEqual(fruit.location!.bodyVersionId, company.location!.bodyVersionId);
      assert.notEqual(fruit.entityId, company.entityId);
      for (const restart of [false, true]) {
        if (restart) await h.restart();
        await h.service.getResearchNodeView(session.id);
        const identity = h.store.getResearchTermEntity(fruit.entityId!)!;
        assert.equal(identity.id, fruit.entityId, "Ordinary reading must not persist a redirect to the old company");
        assert.equal(identity.name, "苹果水果");
        assert.equal(identity.conceptNodeId, undefined);
        assert.ok(!h.store.getResearchTermEntity(company.entityId!)!.aliases.includes("苹果水果"));
        const marker = h.store.getResearchTermMarkerTask(current.id)!.markers[0]!;
        assert.equal(marker.entityId, fruit.entityId);
        h.previewContent("苹果是一种水果，其生长过程可以继续研究。");
        const opened = await h.service.termPreviews.start(session.id, { messageId: first.turn.outputMessage.id, marker }, randomUUID());
        assert.notEqual(opened.preview.id, old.preview.id);
        assert.equal(opened.preview.conceptNodeId, undefined);
        assert.doesNotMatch(opened.preview.content, /科技企业/);
        assert.equal(h.store.getResearchTermPreview(old.preview.id)!.conceptNodeId, grown?.node.id);
      }
    });
  }
});

test("growth rejects a different persisted homonym even when its text and category match, before and after restart", async (t) => {
  const h = await harness(); t.after(() => h.close()); const session = await h.session();
  const body = "苹果是一家生产手机的公司。餐桌上的苹果是一种水果。";
  h.extract((input) => {
    const company = entity(input, "苹果公司", ["苹果"]);
    const fruit = entity(input, "苹果水果", ["苹果"]);
    const startOffset = body.lastIndexOf("苹果");
    fruit.mentions = [{ ...fruit.mentions[0]!, startOffset, endOffset: startOffset + 2 }];
    return { currentTopicNames: [], entities: [company, fruit] };
  });
  const answer = await h.answer(session.id, body);
  const [company, fruit] = answer.result.markers;
  assert.notEqual(company!.entityId, fruit!.entityId);
  const preview = await h.service.termPreviews.start(session.id, { messageId: answer.turn.outputMessage.id, marker: company! }, randomUUID());
  await h.service.termPreviews.processTask(preview.preview.id);
  const beforeSelections = h.store.listResearchSelections(session.id).length;
  for (const restart of [false, true]) {
    if (restart) await h.restart();
    await assert.rejects(h.service.nodeGrowth.startChildNodeFromTermPreview(preview.preview.id, randomUUID(), {
      messageId: answer.turn.outputMessage.id, marker: fruit!,
    }), /does not match the preview source position/);
    assert.equal(h.store.listResearchNodes(session.id).length, 1);
    assert.equal(h.store.listResearchSelections(session.id).length, beforeSelections);
    assert.equal(h.store.getResearchTermEntity(fruit!.entityId!)!.conceptNodeId, undefined);
  }
});

test("re-extracted node candidates cannot reuse another position's task or merge registered identities", async t => {
  const h = await harness(); t.after(() => h.close()); const session = await h.session();
  h.extract(input => ({ currentTopicNames: [], entities: [entity(input, "自然语言处理")] }));
  const first = await h.answer(session.id, "自然语言处理是这里值得研究的领域。");
  const opened = await h.service.termPreviews.start(session.id, { messageId: first.turn.outputMessage.id, marker: first.result.markers[0]! }, randomUUID());
  await h.service.termPreviews.processTask(opened.preview.id);
  const grown = await h.service.nodeGrowth.startChildNodeFromTermPreview(opened.preview.id, randomUUID());
  h.extract(input => ({ currentTopicNames: [], entities: [entity(input, "自然语言处理", undefined, { existingEntityId: first.result.markers[0]!.entityId, conceptNodeId: grown.node.id })] }));
  const later = await h.answer(session.id, "自然语言处理的具体机制可以继续了解。");
  const task = { ...later.result, promptVersion: "term-marker-extraction-v7" };
  await h.store.upsertResearchTermMarkerTask(task);
  let calls = 0; h.service.research.verifyTermIdentity = async () => { calls++; return true; };
  const current = await h.service.termPreviews.start(session.id, { messageId: later.turn.outputMessage.id, marker: later.result.markers[0]! }, randomUUID());
  assert.equal(calls, 0); assert.notEqual(current.preview.id, opened.preview.id);
  assert.equal(current.preview.status, "queued"); assert.equal(current.preview.conceptNodeId, undefined);
  assert.equal(h.store.getResearchTermEntity(first.result.markers[0]!.entityId!)?.conceptNodeId, undefined);
});

test("separate flat extraction identities retain their own previews and grow from the actual local mention", async (t) => {
  const h = await harness(); t.after(() => h.close()); const session = await h.session();
  h.extract((input) => legacyOutput(entity(input, "REST")));
  const first = await h.answer(session.id, "REST is the architectural style discussed here.");
  const preview = await h.service.termPreviews.start(session.id, { messageId: first.turn.outputMessage.id, marker: first.result.markers[0]! }, randomUUID());
  await h.service.termPreviews.processTask(preview.preview.id);
  const later = await h.answer(session.id, "REST continues to describe the same architectural style.");
  assert.notEqual(later.result.markers[0]!.entityId, first.result.markers[0]!.entityId);
  assert.equal(h.store.getResearchTermEntity(later.result.markers[0]!.entityId!)!.identitySource, "legacy");
  h.verifyIdentity(true);
  const reused = await h.service.termPreviews.start(session.id, { messageId: later.turn.outputMessage.id, marker: later.result.markers[0]! }, randomUUID());
  assert.notEqual(reused.preview.id, preview.preview.id);
  assert.notEqual(h.store.getResearchTermEntity(later.result.markers[0]!.entityId!)!.id, h.store.getResearchTermEntity(first.result.markers[0]!.entityId!)!.id);
  await h.service.termPreviews.processTask(reused.preview.id);
  await h.restart();
  const current = h.store.getResearchTermMarkerTask(later.result.id)!.markers[0]!;
  const grown = await h.service.nodeGrowth.startChildNodeFromTermPreview(reused.preview.id, randomUUID(), { messageId: later.turn.outputMessage.id, marker: current });
  assert.equal(grown.selection?.anchor.kind, "message");
  assert.equal(grown.selection?.anchor.kind === "message" && grown.selection.anchor.messageId, later.turn.outputMessage.id);
  assert.equal(h.store.getResearchTermPreview(reused.preview.id)?.conceptNodeId, grown.node.id);
  assert.equal(h.store.getResearchTermEntity(later.result.markers[0]!.entityId!)!.conceptNodeId, undefined);
});

test("S2 repair confirmed cross-answer homonyms retain separate previews and nodes despite contradictory legacy verification", async (t) => {
  for (const timing of ["preview only", "node before extraction", "node after extraction", "unconfirmed modern node proposal", "existing records without provenance"]) {
    await t.test(timing, async (t) => {
      const h = await harness(); t.after(() => h.close()); const session = await h.session();
      h.extract((input) => ({ currentTopicNames: [], entities: [entity(input,
        input.blocks[0]!.text.includes("水果") ? "苹果水果" : "苹果公司", ["苹果"])] }));
      const first = await h.answer(session.id, "苹果公司经营消费电子产品，其产品策略值得进一步分析。");
      const opened = await h.service.termPreviews.start(session.id, { messageId: first.turn.outputMessage.id, marker: first.result.markers[0]! }, randomUUID());
      await h.service.termPreviews.processTask(opened.preview.id);
      let companyNode: string | undefined;
      if (timing === "node before extraction") {
        companyNode = (await h.service.nodeGrowth.startChildNodeFromTermPreview(opened.preview.id, randomUUID())).node.id;
      }
      const second = await h.answer(session.id, "苹果是一种水果，其生长周期值得进一步分析。");
      if (timing === "node after extraction" || timing === "unconfirmed modern node proposal") {
        companyNode = (await h.service.nodeGrowth.startChildNodeFromTermPreview(opened.preview.id, randomUUID())).node.id;
      }
      if (timing === "unconfirmed modern node proposal") {
        await h.store.upsertResearchTermMarkerTask({ ...second.result, markers: second.result.markers.map((marker) => ({ ...marker, conceptNodeId: companyNode })) });
      }
      if (timing === "existing records without provenance") {
        await h.restart((db) => {
          const rows = db.prepare("SELECT id, record_json FROM research_term_entities").all() as Array<{ id: string; record_json: string }>;
          for (const row of rows) {
            const record = JSON.parse(row.record_json);
            delete record.identitySource;
            db.prepare("UPDATE research_term_entities SET record_json = ? WHERE id = ?").run(JSON.stringify(record), row.id);
          }
        });
      }
      let checks = 0;
      h.service.research.verifyTermIdentity = async () => { checks += 1; return timing !== "unconfirmed modern node proposal"; };
      const fruit = await h.service.termPreviews.start(session.id, { messageId: second.turn.outputMessage.id, marker: second.result.markers[0]! }, randomUUID());
      assert.equal(checks, 0);
      assert.notEqual(fruit.preview.id, opened.preview.id);
      assert.equal(fruit.preview.content, "");
      assert.equal(h.store.listResearchTermEntities(session.id).length, 2);
      assert.equal(h.store.getResearchTermEntity(second.result.markers[0]!.entityId!)!.id, second.result.markers[0]!.entityId);
      assert.notEqual(h.store.getResearchTermEntity(first.result.markers[0]!.entityId!)!.id, h.store.getResearchTermEntity(second.result.markers[0]!.entityId!)!.id);
      if (companyNode) {
        await assert.rejects(h.store.bindResearchTermPreviewConcept(fruit.preview.id, companyNode), /source position/);
      }
      await h.service.termPreviews.processTask(fruit.preview.id);
      const grown = await h.service.nodeGrowth.startChildNodeFromTermPreview(fruit.preview.id, randomUUID());
      assert.notEqual(grown.node.id, companyNode);
      assert.equal(checks, 0);
      await h.restart();
      assert.equal(h.store.listResearchTermEntities(session.id).length, 2);
      if (timing !== "existing records without provenance") {
        assert.ok(h.store.listResearchTermEntities(session.id).every((record) => record.identitySource === "extraction"));
      }
    });
  }
});

test("legacy restoration rejects foreign, missing and non-concept node bindings", async (t) => {
  const h = await harness(); t.after(() => h.close());
  const other = await h.session();
  const session = await h.session();
  const answer = await h.answer(session.id, "自然语言处理包含文本计算方法。");
  for (const nodeId of [other.id, "missing-node", session.id]) {
    const text = "自然语言处理";
    await h.store.upsertResearchTermMarkerTask({ ...answer.result, promptVersion: "term-marker-extraction-v7", markers: [{
      text, category: "concept", blockOrdinal: 0, startOffset: 0, endOffset: text.length, entityId: `legacy-${nodeId}`, conceptNodeId: nodeId,
      location: { contentId: answer.turn.outputMessage.id, bodyVersionId: answer.result.bodyVersionId, exact: text, sourceRange: { startOffset: 0, endOffset: text.length } },
    }] });
    await h.restart();
    const catalog = h.store.listResearchTermEntities(session.id);
    const marker = h.store.getResearchTermMarkerTask(answer.result.id)!.markers[0]!;
    assert.equal(marker.conceptNodeId, undefined);
    assert.equal(h.store.getResearchTermEntity(marker.entityId!)!.conceptNodeId, undefined);
    assert.ok(catalog.every((entry) => !entry.conceptNodeId));
  }
});

test("an existing cache key cannot bypass an inconsistent exact selection selector", async (t) => {
  const h = await harness(); t.after(() => h.close()); const session = await h.session();
  h.extract((input) => ({ currentTopicNames: [], entities: [entity(input, "自然语言处理")] }));
  const answer = await h.answer(session.id, "自然语言处理包含文本计算方法。");
  const marker = answer.result.markers[0]!;
  const preview = await h.service.termPreviews.start(session.id, { messageId: answer.turn.outputMessage.id, marker }, randomUUID());
  await h.service.termPreviews.processTask(preview.preview.id);
  await h.restart((db) => {
    const selection = JSON.parse((db.prepare("SELECT record_json FROM research_selections WHERE id = ?").get(preview.selection.id) as { record_json: string }).record_json);
    selection.anchor.exact = "不是保存的原文";
    db.prepare("UPDATE research_selections SET record_json = ? WHERE id = ?").run(JSON.stringify(selection), selection.id);
  });
  await assert.rejects(h.service.termPreviews.start(session.id, { messageId: answer.turn.outputMessage.id, marker }, randomUUID()), /source no longer matches/);
});

test("a node candidate keeps registered duplicates independent through opening and restart", async (t) => {
  const h = await harness(); t.after(() => h.close()); const session = await h.session();
  h.extract((input) => ({ currentTopicNames: [], entities: [entity(input, "自然语言处理")] }));
  const first = await h.answer(session.id, "自然语言处理是值得研究的领域。");
  const preview = await h.service.termPreviews.start(session.id, { messageId: first.turn.outputMessage.id, marker: first.result.markers[0]! }, randomUUID());
  await h.service.termPreviews.processTask(preview.preview.id);
  const grown = await h.service.nodeGrowth.startChildNodeFromTermPreview(preview.preview.id, randomUUID());
  h.extract((input) => legacyOutput(entity(input, "自然语言处理")));
  const later = await h.answer(session.id, "自然语言处理还可以继续了解具体机制。");
  const duplicateId = later.result.markers[0]!.entityId!;
  assert.notEqual(duplicateId, first.result.markers[0]!.entityId);
  await h.store.upsertResearchTermMarkerTask({ ...later.result, promptVersion: "term-marker-extraction-v7", markers: later.result.markers.map((marker) => ({ ...marker, conceptNodeId: grown.node.id })) });
  assert.equal(h.store.listResearchTermEntities(session.id).length, 2);
  assert.equal(h.store.getResearchTermEntity(duplicateId)!.conceptNodeId, undefined);
  let checks = 0;
  h.service.research.verifyTermIdentity = async () => { checks += 1; return true; };
  h.extract((input) => legacyOutput(entity(input, "自然语言处理", undefined, { conceptNodeId: grown.node.id })));
  const reused = await h.service.termPreviews.start(session.id, { messageId: later.turn.outputMessage.id, marker: later.result.markers[0]! }, randomUUID());
  assert.equal(checks, 0);
  assert.notEqual(reused.preview.id, preview.preview.id);
  assert.equal(reused.preview.conceptNodeId, undefined);
  for (const restart of [false, true]) {
    if (restart) await h.restart();
    assert.equal(h.store.listResearchTermEntities(session.id).length, 2);
    const recovered = h.store.getResearchTermEntity(duplicateId)!;
    assert.equal(recovered.conceptNodeId, undefined);
    assert.equal(recovered.id, h.store.getResearchTermMarkerTask(later.result.id)!.markers[0]!.entityId);
  }
});

test("a source rewrite before the creation transaction cannot persist a preview for the superseded body", async (t) => {
  const h = await harness(); t.after(() => h.close()); const session = await h.session();
  h.extract((input) => ({ currentTopicNames: [], entities: [entity(input, "苹果公司", ["苹果"])] }));
  const first = await h.answer(session.id, "苹果是一家生产手机的公司。");
  const saved = await h.service.termPreviews.start(session.id, { messageId: first.turn.outputMessage.id, marker: first.result.markers[0]! }, randomUUID());
  await h.service.termPreviews.processTask(saved.preview.id);
  await h.service.nodeGrowth.startChildNodeFromTermPreview(saved.preview.id, randomUUID());
  h.extract((input) => legacyOutput(input.blocks[0]!.text.includes("香蕉")
    ? entity(input, "香蕉") : entity(input, "苹果水果", ["苹果"])));
  const later = await h.answer(session.id, "苹果是一种需要了解生长过程的水果。");
  await h.store.upsertResearchTermMarkerTask({ ...later.result, markers: later.result.markers.map((marker) => ({ ...marker, reviewedConceptNodeIds: [] })) });
  let rewritten = false;
  const create = h.store.createResearchTermPreview.bind(h.store);
  h.store.createResearchTermPreview = async (...args) => {
    if (!rewritten) { rewritten = true; await h.regenerate(later.turn.task.id, "香蕉是一种热带水果，其生长过程值得研究。"); }
    return create(...args);
  };
  const before = h.store.listResearchTermPreviewsByNode(session.id).length;
  await assert.rejects(h.service.termPreviews.start(session.id, { messageId: later.turn.outputMessage.id, marker: later.result.markers[0]! }, randomUUID()), /source no longer matches/);
  assert.equal(rewritten, true);
  assert.equal(h.store.listResearchTermPreviewsByNode(session.id).length, before);
});

test("unfamiliar saved node proposals keep their local explanation and source through restart", async t => {
  const h = await harness(); t.after(() => h.close()); const session = await h.session();
  h.extract(input => ({ currentTopicNames: [], entities: [entity(input, "REST", undefined, { category: "abbreviation" })] }));
  const first = await h.answer(session.id, "REST is the architectural style used by this application.");
  const original = await h.service.termPreviews.start(session.id, { messageId: first.turn.outputMessage.id, marker: first.result.markers[0]! }, randomUUID());
  await h.service.termPreviews.processTask(original.preview.id);
  const oldNode = await h.service.nodeGrowth.startChildNodeFromTermPreview(original.preview.id, randomUUID());
  h.extract(input => ({ currentTopicNames: [], entities: [entity(input, "REST service", undefined, { category: "abbreviation", conceptNodeId: oldNode.node.id })] }));
  const second = await h.answer(session.id, "REST service is a running service following this style.");
  const mention = { messageId: second.turn.outputMessage.id, marker: second.result.markers[0]! };
  let checks = 0; h.service.research.verifyTermIdentity = async () => { checks++; return true; };
  h.previewContent("A running service has its own current explanation.");
  const independent = await h.service.termPreviews.start(session.id, mention, randomUUID());
  assert.equal(independent.preview.status, "queued"); assert.equal(independent.preview.conceptNodeId, undefined);
  await h.service.termPreviews.processTask(independent.preview.id);
  await h.restart();
  const grown = await h.service.nodeGrowth.startChildNodeFromTermPreview(independent.preview.id, randomUUID(), mention);
  assert.notEqual(grown.node.id, oldNode.node.id); assert.equal(grown.selection?.text, "REST service");
  assert.equal(grown.outputMessage.content, "A running service has its own current explanation.");
  assert.equal(checks, 0); assert.equal(h.store.listResearchTermEntities(session.id).length, 2);
  assert.equal(h.store.getResearchTermEntity(second.result.markers[0]!.entityId!)?.conceptNodeId, undefined);
  assert.equal(h.store.getResearchTermPreview(original.preview.id)?.conceptNodeId, oldNode.node.id);
});

test("exact context selectors resolve repeated homonyms without model offsets or cross-object guessing", async (t) => {
  const h = await harness(); t.after(() => h.close()); const session = await h.session();
  const body = "😀 Java 是编程语言。另一个 Java 是岛屿。Java 是编程语言。";
  h.extract((input) => JSON.stringify({ currentTopicNames: [], entities: [
    { ...entity(input, "Java 语言", ["Java"]), mentions: [{ blockOrdinal: 0, text: "Java", prefix: "😀 ", suffix: " 是编程语言。" }] },
    { ...entity(input, "爪哇岛", ["Java"]), mentions: [{ blockOrdinal: 0, text: "Java", prefix: "另一个 ", suffix: " 是岛屿。", startOffset: 3, endOffset: 7 }] },
  ] }));
  const answer = await h.answer(session.id, body);
  assert.equal(answer.result.status, "completed");
  assert.equal(answer.result.markers.length, 2);
  assert.equal(new Set(answer.result.markers.map((marker) => marker.entityId)).size, 2);
  assert.deepEqual(answer.result.markers.map((marker) => marker.startOffset), [3, body.indexOf("Java", 7)]);
  for (const marker of answer.result.markers) {
    assert.equal(body.slice(marker.location!.sourceRange.startOffset, marker.location!.sourceRange.endOffset), "Java");
  }
  assert.equal(h.inputs.length, 1);
});

test("name equality does not bind separate source positions to a saved node", async t => {
  const h = await harness(); t.after(() => h.close()); const session = await h.session();
  h.extract(input => ({ currentTopicNames: [], entities: [entity(input, "REST")] }));
  const first = await h.answer(session.id, "REST is an architectural style.");
  const preview = await h.service.termPreviews.start(session.id, { messageId: first.turn.outputMessage.id, marker: first.result.markers[0]! }, randomUUID());
  await h.service.termPreviews.processTask(preview.preview.id);
  const grown = await h.service.nodeGrowth.startChildNodeFromTermPreview(preview.preview.id, randomUUID());
  const later = await h.answer(session.id, "REST means taking a break in this sentence.");
  for (const restart of [false, true]) {
    if (restart) await h.restart();
    assert.equal(h.store.listResearchTermEntities(session.id).length, 2);
    const marker = h.store.getResearchTermMarkerTask(later.result.id)!.markers[0]!;
    assert.equal(h.store.getResearchTermEntity(marker.entityId!)!.conceptNodeId, undefined);
    assert.notEqual(marker.entityId, first.result.markers[0]!.entityId);
    assert.equal(h.store.getResearchTermPreview(preview.preview.id)?.conceptNodeId, grown.node.id);
  }
});

test("recorded v8 Java response preserves the valid language mention and discards the ambiguous island location", async (t) => {
  const h = await harness(); t.after(() => h.close()); const session = await h.session();
  const body = "Java 可以指运行在虚拟机上的编程语言，其类型系统和内存模型值得进一步研究。另一个 Java 是印度尼西亚的爪哇岛，其火山地貌与人口分布属于不同的研究对象。这里尚未展开两者的机制与成因。";
  const raw = "{\"currentTopicNames\":[\"名称相同但含义不同的研究对象\",\"同名异义研究对象\"],\"entities\":[{\"entityId\":\"1\",\"name\":\"Java 编程语言\",\"aliases\":[\"Java\"],\"category\":\"concept\",\"description\":\"运行在虚拟机上的编程语言，与同名的爪哇岛是不同研究对象\",\"explorationQuestion\":\"Java 的类型系统和内存模型有哪些值得研究的具体机制？\",\"mentions\":[{\"blockOrdinal\":0,\"startOffset\":0,\"endOffset\":4,\"text\":\"Java\"}]},{\"entityId\":\"2\",\"name\":\"爪哇岛\",\"aliases\":[\"Java\"],\"category\":\"entity\",\"description\":\"印度尼西亚的岛屿，与同名的编程语言是不同研究对象\",\"explorationQuestion\":\"爪哇岛的火山地貌与人口分布之间有怎样的关联？\",\"mentions\":[{\"blockOrdinal\":0,\"startOffset\":34,\"endOffset\":38,\"text\":\"Java\"}]}]}";
  h.extract(() => raw);
  const answer = await h.answer(session.id, body, "列举名称相同但含义不同、值得分别了解的研究对象。");
  assert.equal(answer.result.status, "completed");
  assert.equal(answer.result.error, undefined);
  assert.deepEqual(answer.result.markers.map((marker) => [marker.text, marker.startOffset]), [["Java", 0]]);
  assert.deepEqual(h.store.listResearchTermEntities(session.id).map((entry) => entry.name), ["Java 编程语言"]);
  assert.equal(h.store.getResearchTask(answer.turn.task.id)!.status, "completed");
  assert.equal(h.inputs.length, 1);
});

test("ambiguous or inconsistent context selectors discard only affected mentions even with a plausible numeric range", async (t) => {
  const body = "Java 是编程语言。另一个 Java 是岛屿。Java 是编程语言。";
  for (const selector of [
    { prefix: "", suffix: " 是编程语言。" },
    { prefix: "不存在的上下文", suffix: " 是编程语言。" },
    { prefix: 42, suffix: " 是编程语言。" },
    { prefix: null, suffix: " 是编程语言。" },
  ]) {
    await t.test(JSON.stringify(selector), async (t) => {
      const h = await harness(); t.after(() => h.close()); const session = await h.session();
      h.extract((input) => JSON.stringify({ currentTopicNames: [], entities: [
        entity(input, "岛屿"),
        { ...entity(input, "Java 语言", ["Java"]), mentions: [{ blockOrdinal: 0, text: "Java", startOffset: 0, endOffset: 4, ...selector }] },
      ] }));
      const answer = await h.answer(session.id, body);
      assert.equal(answer.result.status, "completed");
      assert.equal(answer.result.error, undefined);
      assert.deepEqual(answer.result.markers.map((marker) => marker.text), ["岛屿"]);
      assert.deepEqual(h.store.listResearchTermEntities(session.id).map((entry) => entry.name), ["岛屿"]);
      assert.equal(h.store.getResearchTask(answer.turn.task.id)!.status, "completed");
    });
  }
});

test("different semantic groups discard all conflicting occurrences without choosing an identity", async (t) => {
  const h = await harness(); t.after(() => h.close()); const session = await h.session();
  h.extract((input) => JSON.stringify({ currentTopicNames: [], entities: [
    { ...entity(input, "Java 语言", ["Java"]), mentions: [{ blockOrdinal: 0, text: "Java", prefix: "", suffix: " 是编程语言。" }] },
    { ...entity(input, "爪哇岛", ["Java"]), mentions: [{ blockOrdinal: 0, text: "Java", prefix: "", suffix: " 是编程语言。" }] },
  ] }));
  const answer = await h.answer(session.id, "Java 是编程语言。另一个 Java 是岛屿。");
  assert.equal(answer.result.status, "completed");
  assert.equal(answer.result.error, undefined);
  assert.equal(answer.result.validation?.mentions.reasons.conflicting_location, 2);
  assert.deepEqual(h.store.listResearchTermEntities(session.id), []);
});

test("conflicting ranges stay excluded through alias expansion, merging, persistence and node views", async (t) => {
  const samples = [
    { name: "adjacent alias", body: "Alpha（Beta）值得了解。Gamma 独立有效。", conflict: "Beta" },
    { name: "preceding alias", body: "Beta（Alpha）值得了解。Gamma 独立有效。", conflict: "Beta" },
    { name: "overlapping alias", body: "Alpha（Beta）值得了解。Gamma 独立有效。", conflict: "eta" },
    { name: "another valid occurrence", body: "Alpha（Beta）值得了解。\n\nBeta 另一处合法。Gamma 独立有效。", conflict: "Beta", later: true },
    { name: "absolute normalized offsets", body: "😀 引言。\r\n\r\nAlpha（Beta）值得了解。Gamma 独立有效。", conflict: "Beta" },
    { name: "merge connector", body: "Alpha，Beta 值得了解。Gamma 独立有效。", conflict: "，", punctuation: true },
    { name: "closing bracket", body: "Alpha（Beta）值得了解。Gamma 独立有效。", conflict: "）", punctuation: true },
    { name: "uncontested aliases", body: "Alpha（Beta）值得了解。Gamma 独立有效。" },
  ];
  for (const sample of samples) for (const reverse of [false, true]) {
    await t.test(`${sample.name}, reverse=${reverse}`, async (t) => {
      const h = await harness(); t.after(() => h.close()); const session = await h.session();
      h.extract((input) => {
        const alpha = entity(input, "Alpha", sample.conflict ? ["Alpha", "Beta"] : ["Alpha"], { aliases: ["Alpha", "Beta"] });
        if (sample.later) alpha.mentions.push({ blockOrdinal: 1, text: "Beta" });
        const groups = [alpha, entity(input, "Gamma")];
        if (sample.conflict) {
          groups.push(entity(input, "Other", [sample.conflict]));
          if (sample.punctuation) groups.push(entity(input, "Another", [sample.conflict]));
        }
        return { currentTopicNames: [], entities: reverse ? groups.reverse() : groups };
      });
      const { turn, result } = await h.answer(session.id, sample.body);
      assert.equal(result.status, "completed");
      assert.equal(result.error, undefined);
      assert.equal(result.validation?.mentions.reasons.conflicting_location ?? 0, sample.conflict ? 2 : 0);
      const expectedTexts = [sample.conflict ? "Alpha" : "Alpha（Beta）", ...(sample.later || sample.punctuation ? ["Beta"] : []), "Gamma"];
      assert.deepEqual(result.markers.map((marker) => marker.text), expectedTexts);
      const content = normalizeBodyContent(sample.body);
      const rejectedText = sample.punctuation ? sample.conflict : "Beta";
      const rejectedStart = content.indexOf(rejectedText!);
      const rejectedEnd = rejectedStart + rejectedText!.length;
      if (sample.conflict) assert.ok(result.conflictingRanges?.some((range) =>
        range.startOffset === rejectedStart && range.endOffset === rejectedEnd), "The complete rejected source range remains attached to this body version");
      else assert.deepEqual(result.conflictingRanges, []);
      const assertRange = (start: number, end: number) => {
        if (sample.conflict) assert.ok(end <= rejectedStart || start >= rejectedEnd, "No final range may overlap a discarded mention");
      };
      const entries = h.store.listResearchTermEntities(session.id);
      assert.deepEqual(entries.map((entry) => entry.name).sort(), ["Alpha", "Gamma"]);
      const alpha = entries.find((entry) => entry.name === "Alpha")!;
      assert.deepEqual(alpha.aliases, ["Alpha", "Beta"], "A conflict rejects an occurrence, not the semantic alias");
      for (const marker of result.markers) {
        const range = marker.location!.sourceRange;
        assert.equal(content.slice(range.startOffset, range.endOffset), marker.text);
        assertRange(range.startOffset, range.endOffset);
        assert.equal(entries.find((entry) => entry.id === marker.entityId)!.name, marker.canonicalName);
        assert.ok(entries.find((entry) => entry.id === marker.entityId)!.sourceKeys.includes(
          `mention:${turn.outputMessage.id}:${result.bodyVersionId}:${marker.blockOrdinal}:${marker.startOffset}:${marker.endOffset}`));
      }
      const blocks = deriveMessageBlocks(content);
      for (const entry of entries) for (const key of entry.sourceKeys) {
        if (!key.startsWith("mention:")) continue;
        assert.ok(key.startsWith(`mention:${turn.outputMessage.id}:${result.bodyVersionId}:`));
        const [ordinal, start, end] = key.split(":").slice(-3).map(Number);
        assertRange(blocks[ordinal!]!.startOffset + start!, blocks[ordinal!]!.startOffset + end!);
      }
      if (sample.later) assert.ok(alpha.sourceKeys.includes(
        `mention:${turn.outputMessage.id}:${result.bodyVersionId}:1:0:4`), "The other valid Beta occurrence remains registered");
      const sidecars = h.store.listResearchSidecarRecords({ bodyVersionId: result.bodyVersionId, kind: "term-marker" });
      assert.equal(sidecars.length, expectedTexts.length);
      assert.deepEqual(sidecars.map((record) => record.location.exact).sort(), [...expectedTexts].sort());
      for (const record of sidecars) {
        assert.equal(record.status, "ready");
        assertRange(record.location.sourceRange.startOffset, record.location.sourceRange.endOffset);
      }
      const detection = (await h.service.getResearchNodeView(session.id)).termDetections![turn.outputMessage.id]!;
      assert.equal(detection.status, "ready");
      assert.deepEqual(detection.terms, result.markers);
      await h.restart();
      assert.deepEqual(h.store.getResearchTermMarkerTask(result.id), result);
      assert.deepEqual(h.store.listResearchTermEntities(session.id), entries);
      assert.deepEqual(h.store.listResearchSidecarRecords({ bodyVersionId: result.bodyVersionId, kind: "term-marker" }), sidecars);
      assert.deepEqual((await h.service.getResearchNodeView(session.id)).termDetections![turn.outputMessage.id], detection);
      assert.equal(h.store.getResearchTask(turn.task.id)!.status, "completed");
      assert.equal(h.store.getResearchMessage(turn.outputMessage.id)!.content, sample.body);
      assert.equal(h.inputs.length, 1, "No additional model call is needed");
    });
  }
});

test("recorded v9 unique literal mention is discarded when its supplied context does not match", async (t) => {
  const h = await harness(); t.after(() => h.close()); const session = await h.session();
  const body = "巴菲特重视企业的持续经营能力，他的持有原则与企业选择方法值得进一步研究。这里还没有展开这些方法怎样落实到实际分析。";
  // The exact failed group from the first context-selector probe. Its text occurs once.
  h.extract(() => "{\"currentTopicNames\":[\"价值投资实践研究对象\",\"巴菲特的持有原则与企业选择方法\"],\"entities\":[{\"entityId\":\"2\",\"name\":\"持续经营能力\",\"aliases\":[],\"category\":\"concept\",\"description\":\"正文提到巴菲特重视的企业属性，是评估企业选择方法时的关键考量\",\"explorationQuestion\":\"如何评估一家企业的持续经营能力，有哪些具体指标或信号？\",\"mentions\":[{\"blockOrdinal\":0,\"text\":\"持续经营能力\",\"prefix\":\"他的持有原则与企业选择方法值得进一步研究。这里还没有展开这些方法怎样落实到实际分析。\"}]}]}");
  const answer = await h.answer(session.id, body, "继续列出价值投资实践中可以研究的对象，不重复概述价值投资。");
  assert.equal(answer.result.status, "completed");
  assert.deepEqual(answer.result.markers, []);
  assert.equal(h.store.listResearchTermEntities(session.id).length, 0);
  assert.equal(h.inputs.length, 1);
});

test("overlapping literal occurrences are ambiguous without a verified selector", async (t) => {
  const h = await harness(); t.after(() => h.close()); const session = await h.session();
  h.extract((input) => ({ currentTopicNames: [], entities: [entity(input, "aa", ["aa"], {
    mentions: [{ blockOrdinal: 0, text: "aa" }],
  })] }));
  const answer = await h.answer(session.id, "aaa");
  assert.equal(answer.result.status, "completed");
  assert.equal(answer.result.validation?.mentions.reasons.unresolved_location, 1);
  assert.deepEqual(h.store.listResearchTermEntities(session.id), []);
});

test("invalid required mention locations preserve unrelated grouped and flat candidates", async (t) => {
  const cases = [
    { name: "out-of-input-block", fields: { blockOrdinal: 9 } },
    { name: "missing-block", fields: { blockOrdinal: undefined } },
    { name: "wrong-block-type", fields: { blockOrdinal: "0" } },
    { name: "negative-block", fields: { blockOrdinal: -1 } },
    { name: "fractional-block", fields: { blockOrdinal: 0.5 } },
    { name: "null-block", fields: { blockOrdinal: null } },
    { name: "missing-text", fields: { text: undefined } },
    { name: "empty-text", fields: { text: " " } },
    { name: "wrong-text-type", fields: { text: 42 } },
  ];
  for (const format of ["grouped", "flat"]) {
    for (const existing of [false, true]) {
      for (const scenario of cases) {
        await t.test(`${format}, ${existing ? "existing identity" : "new identity"}, ${scenario.name}`, async (t) => {
          const h = await harness(); t.after(() => h.close()); const session = await h.session();
          const body = "Alpha 模型（A）和 Beta 模型具有不同的结构，具体机制值得继续了解。";
          h.extract((input) => ({ currentTopicNames: [], entities: [entity(input, "Alpha 模型", ["Alpha"])] }));
          const prior = existing ? await h.answer(session.id, body) : undefined;
          const before = h.store.listResearchTermEntities(session.id);
          h.extract((input) => {
            const alpha = entity(input, "Alpha 模型", ["Alpha"], { existingEntityId: before[0]?.id });
            const aliasOffset = body.indexOf("（") + 1;
            alpha.aliases.push("A");
            alpha.mentions.push({ blockOrdinal: 0, text: "A", startOffset: aliasOffset, endOffset: aliasOffset + 1 });
            const beta = entity(input, "Beta 模型", ["Beta"]);
            const groups = [alpha, { ...beta, mentions: [{ ...beta.mentions[0]!, ...scenario.fields }] }];
            return JSON.stringify(format === "grouped" ? { currentTopicNames: [], entities: groups } : {
              currentTopicNames: [], mentions: groups.flatMap((group) => group.mentions.map((mention) => ({
                ...mention, entityId: group.entityId, category: group.category, explorationQuestion: group.explorationQuestion,
              }))),
            });
          });
          const answer = prior ?? await h.answer(session.id, body);
          if (prior) {
            await h.service.termMarkers.enqueueForResearchTask(prior.turn.task, true);
            await h.service.termMarkers.processTask(prior.result.id);
          }
          const completed = h.store.getResearchTermMarkerTask(answer.result.id)!;
          assert.equal(completed.status, "completed");
          assert.equal(completed.error, undefined);
          assert.equal(completed.retryable, false);
          const expectedTexts = format === "grouped" || existing ? ["Alpha 模型（A）"] : ["Alpha", "A"];
          assert.deepEqual(completed.markers.map((marker) => marker.text), expectedTexts);
          assert.equal(completed.validation?.mentions.accepted, 2);
          assert.equal(completed.validation?.mentions.discarded, 1);
          const registered = h.store.listResearchTermEntities(session.id);
          assert.equal(registered.length, 1);
          assert.ok(registered[0]!.aliases.includes("A"));
          if (existing) assert.equal(registered[0]!.id, before[0]!.id);
          const view = await h.service.getResearchNodeView(session.id);
          assert.equal(view.termDetections?.[answer.turn.outputMessage.id]?.status, "ready");
          assert.equal(view.termDetections?.[answer.turn.outputMessage.id]?.terms.length, expectedTexts.length);
          assert.equal(h.store.getResearchTask(answer.turn.task.id)!.status, "completed");
          assert.equal(h.store.getResearchMessage(answer.turn.outputMessage.id)!.content, body);
          await h.restart();
          assert.deepEqual(h.store.listResearchTermEntities(session.id), registered);
        });
      }
    }
  }
});



test("saved concept candidates never redirect position previews regardless of an identity verifier's answer", async t => {
  for (const legacyTarget of [false, true]) for (const sameIdentity of [false, true]) await t.test(`flat=${legacyTarget}, verifier=${sameIdentity}`, async t => {
    const h = await harness(); t.after(() => h.close()); const f = await candidateFixture(h, legacyTarget);
    let checks = 0; h.service.research.verifyTermIdentity = async () => { checks++; return sameIdentity; };
    const current = await h.service.termPreviews.start(f.branch.node.id, f.mention, randomUUID());
    assert.equal(current.preview.status, "queued"); assert.notEqual(current.preview.id, f.opened.preview.id);
    assert.equal(current.preview.conceptNodeId, undefined); assert.equal(checks, 0);
    await h.service.termPreviews.processTask(current.preview.id); await h.restart();
    const restored = await h.service.termPreviews.start(f.branch.node.id, f.mention, randomUUID());
    assert.equal(restored.preview.id, current.preview.id);
    const grown = await h.service.nodeGrowth.startChildNodeFromTermPreview(current.preview.id, randomUUID(), f.mention);
    assert.notEqual(grown.node.id, f.target.node.id); assert.equal(grown.node.parentNodeId, f.branch.node.id);
    assert.equal(grown.selection?.anchor.kind === "message" && grown.selection.anchor.messageId, f.mention.messageId);
    assert.equal(h.store.listResearchTermEntities(f.session.id).length, 2);
  });
});

test("request-only, missing, foreign and non-concept proposals cannot choose another position's node", async t => {
  for (const invalid of ["request only", "missing", "foreign", "non-concept"]) await t.test(invalid, async t => {
    const h = await harness(); t.after(() => h.close()); const f = await candidateFixture(h);
    const foreign = await h.session();
    const marker = { ...f.marker, conceptNodeId: invalid === "missing" ? "missing-node" : invalid === "foreign" ? foreign.id : invalid === "non-concept" ? f.branch.node.id : undefined };
    await h.store.upsertResearchTermMarkerTask({ ...f.later.result, markers: [marker] });
    const current = await h.service.termPreviews.start(f.branch.node.id, { ...f.mention, marker: invalid === "request only" ? f.marker : marker }, randomUUID());
    assert.equal(current.preview.status, "queued"); assert.equal(current.preview.conceptNodeId, undefined);
    assert.notEqual(current.preview.id, f.opened.preview.id);
    assert.equal(h.store.listResearchTermEntities(f.session.id).length, 2);
  });
});

test("a candidate saved after a completed preview cannot redirect growth or task reads", async t => {
  for (const legacyTarget of [false, true]) await t.test(`flat=${legacyTarget}`, async t => {
    const h = await harness(); t.after(() => h.close()); const f = await candidateFixture(h, legacyTarget, true);
    let checks = 0; h.service.research.verifyTermIdentity = async () => { checks++; return true; };
    const grown = await h.service.nodeGrowth.startChildNodeFromTermPreview(f.independent!.preview.id, randomUUID(), f.mention);
    assert.notEqual(grown.node.id, f.target.node.id); assert.equal(grown.node.parentNodeId, f.branch.node.id);
    assert.equal(grown.outputMessage.content, h.store.getResearchTermPreview(f.independent!.preview.id)!.content);
    await h.restart();
    const repeated = await h.service.nodeGrowth.startChildNodeFromTermPreview(f.independent!.preview.id, randomUUID(), f.mention);
    assert.equal(repeated.node.id, grown.node.id);
    assert.equal(h.service.termPreviews.getPreview(f.independent!.preview.id).id, f.independent!.preview.id);
    assert.equal(h.service.termPreviews.getPreview(f.opened.preview.id).conceptNodeId, f.target.node.id);
    assert.equal(checks, 0);
  });
});

test("preview and growth transactions reject changed source bodies, markers and session availability", async t => {
  for (const entry of ["preview", "growth"]) for (const change of ["source body", "marker identity", "marker removed", "archived", "trashed"]) await t.test(`${entry}, ${change}`, async t => {
    const h = await harness(); t.after(() => h.close()); const f = await candidateFixture(h, false, entry === "growth");
    const beforePreviews = h.store.listResearchTermPreviewsByNode(f.branch.node.id).length;
    const beforeNodes = h.store.listResearchNodes(f.session.id).length;
    const beforeSelections = h.store.listResearchSelections(f.session.id).length;
    const mutate = async () => {
      if (change === "source body") await h.regenerate(f.later.turn.task.id, "苹果的新语境已经替换了之前的正文。");
      if (change === "marker identity" || change === "marker removed") {
        const task = h.store.getResearchTermMarkerTask(f.later.result.id)!;
        await h.store.upsertResearchTermMarkerTask({ ...task, markers: change === "marker removed" ? [] : task.markers.map(marker => ({ ...marker, entityId: "missing-identity" })) });
      }
      if (change === "archived") await h.store.updateResearchSession(f.session.id, { status: "archived" });
      if (change === "trashed") await h.store.trashResearchSession(f.session.id, new Date().toISOString());
    };
    if (entry === "preview") {
      const create = h.store.createResearchTermPreview.bind(h.store);
      h.store.createResearchTermPreview = async (...args) => { await mutate(); return create(...args); };
      await assert.rejects(h.service.termPreviews.start(f.branch.node.id, f.mention, randomUUID()), /source|session|available/i);
    } else {
      const create = h.store.createResearchChildNode.bind(h.store);
      h.store.createResearchChildNode = async (...args) => { await mutate(); return create(...args); };
      await assert.rejects(h.service.nodeGrowth.startChildNodeFromTermPreview(f.independent!.preview.id, randomUUID(), f.mention), /source|session|available/i);
    }
    assert.equal(h.store.listResearchTermPreviewsByNode(f.branch.node.id).length, beforePreviews);
    assert.equal(h.store.listResearchNodes(f.session.id).length, beforeNodes);
    assert.equal(h.store.listResearchSelections(f.session.id).length, beforeSelections);
  });
});

test("opening a bound local node revalidates its source in the binding transaction", async t => {
  for (const change of ["source body", "marker identity", "marker removed", "archived", "trashed"]) await t.test(change, async t => {
    const h = await harness(); t.after(() => h.close()); const f = await candidateFixture(h, false, true);
    const grown = await h.service.nodeGrowth.startChildNodeFromTermPreview(f.independent!.preview.id, randomUUID(), f.mention);
    const beforeNodes = h.store.listResearchNodes(f.session.id).length;
    const beforeEdges = h.store.listAllResearchEdges();
    const bind = h.store.bindResearchTermPreviewConcept.bind(h.store);
    h.store.bindResearchTermPreviewConcept = async (...args) => {
      if (change === "source body") await h.regenerate(f.later.turn.task.id, "苹果的新语境已经替换了之前的正文。");
      if (change === "marker identity" || change === "marker removed") {
        const task = h.store.getResearchTermMarkerTask(f.later.result.id)!;
        await h.store.upsertResearchTermMarkerTask({ ...task, markers: change === "marker removed" ? [] : task.markers.map(marker => ({ ...marker, entityId: "missing-identity" })) });
      }
      if (change === "archived") await h.store.updateResearchSession(f.session.id, { status: "archived" });
      if (change === "trashed") await h.store.trashResearchSession(f.session.id, new Date().toISOString());
      return bind(...args);
    };
    await assert.rejects(h.service.nodeGrowth.startChildNodeFromTermPreview(f.independent!.preview.id, randomUUID(), f.mention), /source|session|position/i);
    assert.equal(h.store.listResearchNodes(f.session.id).length, beforeNodes);
    assert.deepEqual(h.store.listAllResearchEdges(), beforeEdges);
    assert.equal(h.store.getResearchMessage(grown.outputMessage.id)?.content, grown.outputMessage.content);
  });
});

test("direct preview creation and binding cannot assign another position's node even when a local task exists", async t => {
  for (const existingPreview of [false, true]) await t.test(`existing=${existingPreview}`, async t => {
    const h = await harness(); t.after(() => h.close()); const f = await candidateFixture(h, false, existingPreview);
    const selection = buildTermMentionSelection(f.session, f.branch.node, h.store.getResearchMessageBody(f.mention.messageId)!, f.marker);
    const preview = { ...f.opened.preview, id: randomUUID(), idempotencyKey: randomUUID(), nodeId: f.branch.node.id,
      messageId: f.mention.messageId, marker: f.marker, entityId: f.marker.entityId, selectionId: selection.id,
      markerKey: termPreviewMarkerKey(f.mention.messageId, f.marker), status: "completed" as const, conceptNodeId: f.target.node.id, content: f.target.outputMessage.content };
    const beforeSelections = h.store.listResearchSelections(f.session.id);
    const beforePreviews = h.store.listResearchTermPreviewsByNode(f.branch.node.id);
    await assert.rejects(h.store.createResearchTermPreview(preview, selection), /existing node/);
    if (f.independent) await assert.rejects(h.store.bindResearchTermPreviewConcept(f.independent.preview.id, f.target.node.id), /source position/);
    assert.deepEqual(h.store.listResearchSelections(f.session.id), beforeSelections);
    assert.deepEqual(h.store.listResearchTermPreviewsByNode(f.branch.node.id), beforePreviews);
  });
});

test("creation transactions check persisted identity and position before returning an already-saved preview", async t => {
  const h = await harness(); t.after(() => h.close()); const f = await candidateFixture(h, false, true);
  const beforeSelections = h.store.listResearchSelections(f.session.id);
  const beforePreviews = h.store.listResearchTermPreviewsByNode(f.branch.node.id);
  const create = h.store.createResearchTermPreview.bind(h.store);
  h.store.createResearchTermPreview = async (...args) => {
    const task = h.store.getResearchTermMarkerTask(f.later.result.id)!;
    await h.store.upsertResearchTermMarkerTask({ ...task, markers: task.markers.map(marker => ({ ...marker, entityId: f.first.result.markers[0]!.entityId })) });
    return create(...args);
  };
  await assert.rejects(h.service.termPreviews.start(f.branch.node.id, f.mention, randomUUID()), /source|identity/);
  assert.deepEqual(h.store.listResearchSelections(f.session.id), beforeSelections);
  assert.deepEqual(h.store.listResearchTermPreviewsByNode(f.branch.node.id), beforePreviews);
});

test("all extracted positions of one entity own separate tasks and nodes through the production view", async t => {
  const h = await harness(); t.after(() => h.close()); const session = await h.session();
  const body = "方差描述两组成绩的分散。\n\n方差描述同一物体重复测量的波动。";
  h.extract(input => ({ currentTopicNames: [], entities: [entity(input, "方差", ["方差"], { mentions: [
    { blockOrdinal: 0, text: "方差" }, { blockOrdinal: 1, text: "方差" },
  ] })] }));
  const source = await h.answer(session.id, body);
  assert.equal(source.result.markers.length, 2);
  const [first, second] = source.result.markers;
  assert.ok(first && second);
  const previews = await Promise.all([first, second].map(marker => h.service.termPreviews.start(session.id, { messageId: source.turn.outputMessage.id, marker }, randomUUID())));
  assert.equal(previews[0]!.preview.entityId, previews[1]!.preview.entityId);
  assert.notEqual(previews[0]!.preview.id, previews[1]!.preview.id);
  for (const preview of previews) await h.service.termPreviews.processTask(preview.preview.id);
  const nodes = await Promise.all(previews.map(preview => h.service.nodeGrowth.startChildNodeFromTermPreview(preview.preview.id, randomUUID())));
  assert.notEqual(nodes[0]!.node.id, nodes[1]!.node.id);
  assert.equal(nodes[0]!.selection?.anchor.kind === "message" && nodes[0]!.selection.anchor.blockOrdinal, 0);
  assert.equal(nodes[1]!.selection?.anchor.kind === "message" && nodes[1]!.selection.anchor.blockOrdinal, 1);
  const view = await h.service.getResearchNodeView(session.id);
  assert.equal(view.termDetections![source.turn.outputMessage.id]!.terms.length, 2, "The production view preserves both extracted positions");
});

test("adjacent repeated insights preserve both ranges without merging them into one passage", async t => {
  const h = await harness(); t.after(() => h.close()); const session = await h.session();
  await h.service.updateWeakMarkerSettings({ concept: false, insight: true });
  const text = "结果更稳定仍需核对系统偏差";
  const body = `${text} ${text}`;
  h.extract(input => ({ currentTopicNames: [text], entities: [entity(input, text, [text], {
    markerKind: "insight", explorationQuestion: undefined,
    mentions: [{ blockOrdinal: 0, text, prefix: "", suffix: " " }, { blockOrdinal: 0, text, prefix: " ", suffix: "" }],
  })] }));
  const source = await h.answer(session.id, body);
  assert.equal(source.result.markers.length, 2);
  assert.deepEqual(source.result.markers.map(marker => marker.startOffset), [0, text.length + 1]);
  assert.equal(new Set(source.result.markers.map(marker => marker.entityId)).size, 1);
  const view = await h.service.getResearchNodeView(session.id);
  assert.deepEqual(view.termDetections![source.turn.outputMessage.id]!.terms, source.result.markers);
});
