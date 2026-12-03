import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  deriveBodyVersion,
  deriveMessageBlocks,
  normalizeBodyContent,
  TERM_MARKER_EXTRACTION_PROMPT_VERSION,
  termMarkerNewCandidateLimit,
  researchBodyVersionId,
  type ResearchMessageRecord,
  type ResearchNodeRecord,
  type ResearchSessionRecord,
  type ResearchTaskRecord,
  type WeakMarkerPreferences,
} from "@clew/capture-contracts";
import {
  CaptureService,
  ResearchTermMarkerExtractionService,
  SqliteStore,
  type ResearchTermMarkerExtractionProvider,
} from "@clew/api";
import { buildTermMentionSelection } from "../apps/api/dist/term-preview.js";

const NOW = "2026-08-31T00:00:00.000Z";

test("independent marker switches filter before registration, freeze retries and skip calls when both are off", async t => {
  for (const concept of [false, true]) for (const insight of [false, true]) {
    const h = await createHarness(); t.after(() => h.close());
    const body = "贝叶斯定理可以用于更新判断。模型能力增强可能使部分流程失去必要性。";
    await h.store.appendResearchTaskDelta(h.task.id, body); await h.store.completeResearchTask(h.task.id);
    await h.store.createResearchBodyVersion(deriveBodyVersion({ messageId: h.task.outputMessageId,
      nodeId: "node-1", content: body, origin: "generation", taskId: h.task.id, createdAt: NOW }));
    let preferences: WeakMarkerPreferences = { concept, insight };
    let calls = 0;
    const service = new ResearchTermMarkerExtractionService(h.store, { autoRunTasks: false,
      markerPreferences: () => preferences,
      provider: { provider: "switch-test", model: "switch-test", async extractTermMarkers(input) {
        calls++;
        assert.deepEqual(input.markerPreferences, { concept, insight });
        if (calls === 1) throw new Error("retry fixture");
        return JSON.stringify({ currentTopicNames: [], entities: [
          { entityId: "concept", markerKind: "concept", name: "贝叶斯定理", aliases: [], category: "concept",
            description: "条件概率更新规则", explorationQuestion: "先验如何影响后验？", mentions: [{ blockOrdinal: 0, text: "贝叶斯定理" }] },
          { entityId: "insight", markerKind: "insight", name: "模型能力增强可能使部分流程失去必要性", aliases: [], category: "concept",
            description: "模型改进对流程必要性的影响", explorationQuestion: "哪些流程仍有保留价值？",
            mentions: [{ blockOrdinal: 0, text: "模型能力增强可能使部分流程失去必要性" }] },
          { entityId: "invalid-kind", markerKind: "other", name: "更新判断", aliases: [], category: "concept",
            description: "无效类型", explorationQuestion: "如何更新？", mentions: [{ blockOrdinal: 0, text: "更新判断" }] },
        ] });
      } },
    });
    const first = await service.reviewForResearchTask(h.task);
    preferences = { concept: !concept, insight: !insight };
    const result = concept || insight ? await service.reviewForResearchTask(h.task) : first;
    assert.equal(result?.status, "completed");
    assert.equal(calls, concept || insight ? 2 : 0);
    const kinds = [concept && "concept", insight && "insight"].filter(Boolean);
    assert.deepEqual(result.markers.map(m => m.markerKind), kinds);
    assert.deepEqual(h.store.listResearchTermEntities(h.task.sessionId).map(e => e.markerKind).sort(), [...kinds].sort());
    const reopened = new SqliteStore(join(h.root, "clew.sqlite")); await reopened.init();
    assert.deepEqual(reopened.getResearchTermMarkerTask(result.id)?.markerPreferences, { concept, insight });
    assert.deepEqual(reopened.getResearchTermMarkerTask(result.id)?.markers, result.markers);
    reopened.close();
    assert.equal(h.store.getResearchMessage(h.task.outputMessageId)?.content, body);
  }
});

async function createHarness() {
  const root = await mkdtemp(join(tmpdir(), "clew-term-marker-extraction-"));
  const store = new SqliteStore(join(root, "clew.sqlite"));
  await store.init();
  const session: ResearchSessionRecord = {
    id: "session-1", title: "弱标记", status: "active", isFavorite: false, createdAt: NOW, updatedAt: NOW,
  };
  const node: ResearchNodeRecord = {
    id: "node-1", sessionId: session.id, status: "active", createdAt: NOW, updatedAt: NOW,
  };
  await store.createResearchSession(session, "session-key");
  await store.createResearchNode(node, "node-key");
  const input: ResearchMessageRecord = {
    id: "input-1", sessionId: session.id, nodeId: node.id, role: "user", content: "解释", status: "completed", createdAt: NOW, updatedAt: NOW,
  };
  const output: ResearchMessageRecord = {
    id: "message-1", sessionId: session.id, nodeId: node.id, role: "assistant", content: "", status: "pending", createdAt: NOW, updatedAt: NOW,
  };
  const task: ResearchTaskRecord = {
    id: "research-task-1", sessionId: session.id, nodeId: node.id, inputMessageId: input.id, outputMessageId: output.id,
    idempotencyKey: "turn-key", status: "queued", retryable: false, promptVersion: "test-v1", generationAttempt: 1, createdAt: NOW, updatedAt: NOW,
  };
  await store.createResearchTurnForNode(node, input, output, task);
  const claimed = store.claimResearchTask(task.id, "fake", "fake-1")!;
  return {
    root,
    store,
    task: claimed,
    async close() {
      store.close();
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
  };
}

function candidate(blockOrdinal: number, blockText: string, text: string, entityId: string, category = "concept") {
  const startOffset = blockText.indexOf(text);
  return { blockOrdinal, startOffset, endOffset: startOffset + text.length, text, entityId, category, explorationQuestion: `How does ${text} work?` };
}

test("concept and insight identities cannot be reused or merged across kinds at the same source range", async t => {
  const h = await createHarness(); t.after(() => h.close());
  const body = "这里讨论决策边界。";
  await h.store.appendResearchTaskDelta(h.task.id, body); await h.store.completeResearchTask(h.task.id);
  await h.store.createResearchBodyVersion(deriveBodyVersion({ messageId: h.task.outputMessageId,
    nodeId: "node-1", content: body, origin: "generation", taskId: h.task.id, createdAt: NOW }));
  let markerKind: "concept" | "insight" = "concept";
  let existingEntityId: string | undefined;
  const service = new ResearchTermMarkerExtractionService(h.store, { autoRunTasks: false,
    markerPreferences: () => ({ concept: true, insight: true }),
    provider: { provider: "identity-test", model: "identity-test", async extractTermMarkers() {
      return JSON.stringify({ currentTopicNames: [], entities: [{ entityId: "entry", markerKind, existingEntityId,
        name: "决策边界", aliases: [], category: "concept", description: "固定对象或当前任务中的具体议题",
        explorationQuestion: "边界依据是什么？", mentions: [{ blockOrdinal: 0, text: "决策边界" }] }] });
    } },
  });
  const first = await service.reviewForResearchTask(h.task);
  existingEntityId = first!.markers[0]!.entityId;
  markerKind = "insight";
  await service.enqueueForResearchTask(h.task, true);
  const rejected = await service.reviewForResearchTask(h.task);
  assert.equal(rejected?.validation?.entities.reasons.marker_kind_mismatch, 1);
  assert.deepEqual(rejected?.markers, []);
  existingEntityId = undefined;
  await service.enqueueForResearchTask(h.task, true);
  const distinct = await service.reviewForResearchTask(h.task);
  assert.notEqual(distinct!.markers[0]!.entityId, first!.markers[0]!.entityId);
  assert.deepEqual(h.store.listResearchTermEntities(h.task.sessionId).map(e => e.markerKind).sort(), ["concept", "insight"]);
});

test("legacy candidates do not infer a subject blacklist from every word in the question", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const body = "量子力学又称 Quantum Mechanics，涉及量子纠缠、测量问题和贝尔不等式。";
  await harness.store.appendResearchTaskDelta(harness.task.id, body);
  await harness.store.completeResearchTask(harness.task.id);
  await harness.store.createResearchBodyVersion(deriveBodyVersion({
    messageId: harness.task.outputMessageId, nodeId: "node-1", content: body,
    origin: "generation", taskId: harness.task.id, createdAt: NOW,
  }));
  const service = new ResearchTermMarkerExtractionService(harness.store, {
    autoRunTasks: false,
    parentContext: () => ({ currentNodeDepth: 0, currentQuestion: "介绍一下量子力学", conceptPath: [] }),
    concepts: () => [{ nodeId: "bell", name: "贝尔不等式", aliases: ["贝尔不等式"], category: "concept", description: "贝尔不等式约束局域隐变量模型的关联。" }],
    provider: {
      provider: "topic-review", model: "topic-review",
      async extractTermMarkers(input) {
        assert.equal(input.currentQuestion, "介绍一下量子力学");
        return JSON.stringify({ currentTopicNames: ["量子力学", "quantum mechanics"], mentions: [
          candidate(0, body, "量子力学", "qm"),
          candidate(0, body, "Quantum Mechanics", "qm-en"),
          { ...candidate(0, body, "量子纠缠", "entanglement"), explorationQuestion: "如何通过实验检验纠缠关联？" },
          { ...candidate(0, body, "测量问题", "measurement"), explorationQuestion: " " },
          { ...candidate(0, body, "贝尔不等式", "bell"), conceptNodeId: "bell", explorationQuestion: undefined },
        ] });
      },
    },
  });
  const result = await service.reviewForResearchTask(harness.task);
  assert.equal(result?.status, "completed");
  assert.deepEqual(result.markers.map((marker) => marker.text), ["量子力学", "Quantum Mechanics", "量子纠缠", "测量问题", "贝尔不等式"]);
  assert.equal(result.markers[2]!.explorationQuestion, "如何通过实验检验纠缠关联？");
  assert.equal(result.markers[4]!.conceptNodeId, "bell");
  assert.equal(harness.store.getResearchMessage(harness.task.outputMessageId)?.content, body);
});

test("compact extraction excludes the current subject group and aliases, preserving all related occurrences and stable IDs", async t => {
  const h = await createHarness(); t.after(() => h.close());
  const body = "费曼学习法（Feynman Technique）帮助检查理解。主动回忆检验记忆，主动回忆也能重建推导。\n\n费曼技巧是其别名；元认知检查把握程度。";
  await h.store.appendResearchTaskDelta(h.task.id, body); await h.store.completeResearchTask(h.task.id);
  await h.store.createResearchBodyVersion(deriveBodyVersion({ messageId: h.task.outputMessageId, nodeId: "node-1", content: body, origin: "generation", taskId: h.task.id, createdAt: NOW }));
  let subject = true, calls = 0;
  const service = new ResearchTermMarkerExtractionService(h.store, { autoRunTasks: false,
    parentContext: () => ({ currentNodeDepth: 0, currentQuestion: "什么是费曼学习法？", rootQuestion: "学习方法", conceptPath: ["元认知"] }),
    provider: { provider: "compact", model: "compact", async extractTermMarkers() { calls++; return JSON.stringify({ format: "names", entities: [
      { name: "费曼学习法", aliases: ["Feynman Technique", "费曼技巧"], subject }, { name: "主动回忆" }, { name: "元认知" },
    ] }); } },
  });
  const first = (await service.reviewForResearchTask(h.task))!;
  assert.equal(calls, 1);
  assert.deepEqual(first.markers.map(m=>m.text), ["主动回忆", "主动回忆", "元认知"]);
  assert.equal(first.validation?.entities.reasons.current_subject, 1);
  assert.notEqual(first.markers[0]!.mentionId, first.markers[1]!.mentionId);
  assert.ok(first.markers.every(m=>body.slice(m.location!.sourceRange.startOffset,m.location!.sourceRange.endOffset)===m.text));
  const identities = first.markers.map(m=>[m.mentionId,m.entityId]);
  await service.enqueueForResearchTask(h.task, true);
  const repeated = (await service.reviewForResearchTask(h.task))!;
  assert.deepEqual(repeated.markers.map(m=>[m.mentionId,m.entityId]), identities);
  // Exclusion is an output of this round's semantic grouping, never a persisted name blacklist.
  subject = false;
  await service.enqueueForResearchTask(h.task, true);
  const allowed = (await service.reviewForResearchTask(h.task))!;
  assert.ok(allowed.markers.some(m=>m.text.includes("费曼学习法")));
  assert.ok(allowed.markers.some(m=>m.text==="费曼技巧"));
});

test("compact names resolve inline Markdown, lists and tables but never headings, links, code or partial English words", async t => {
  const h = await createHarness(); t.after(() => h.close());
  const body = "# 主动回忆\n\n用**主动回忆**重建步骤，用主**动回**忆复述。\n\n- 主动回忆检验记忆。\n\n| 练习 | 机制 |\n| --- | --- |\n| 复述 | 主动回忆 |\n\n`主动回忆`与[主动回忆](https://example.org)是其他交互。REST 和 RESTful、FOREST 不同。";
  await h.store.appendResearchTaskDelta(h.task.id, body); await h.store.completeResearchTask(h.task.id);
  await h.store.createResearchBodyVersion(deriveBodyVersion({ messageId: h.task.outputMessageId, nodeId: "node-1", content: body, origin: "generation", taskId: h.task.id, createdAt: NOW }));
  const service = new ResearchTermMarkerExtractionService(h.store, { autoRunTasks: false,
    provider: { provider: "compact", model: "compact", async extractTermMarkers() { return JSON.stringify({ format: "names", entities: [{ name: "主动回忆" }, { name: "REST", category: "abbreviation" }] }); } },
  });
  const result = (await service.reviewForResearchTask(h.task))!;
  assert.deepEqual(result.markers.map(m=>m.text), ["主动回忆", "主**动回**忆", "主动回忆", "主动回忆", "REST"]);
  assert.ok(result.markers.every(m=>body.slice(m.location!.sourceRange.startOffset,m.location!.sourceRange.endOffset)===m.text));
});

test("compact homonyms require explicit locations and an excluded subject does not suppress a distinct meaning", async t => {
  const h = await createHarness(); t.after(() => h.close());
  const body = "Java 是编程语言。另一个 Java 是岛屿。元认知检查理解。";
  await h.store.appendResearchTaskDelta(h.task.id, body); await h.store.completeResearchTask(h.task.id);
  await h.store.createResearchBodyVersion(deriveBodyVersion({ messageId: h.task.outputMessageId, nodeId: "node-1", content: body, origin: "generation", taskId: h.task.id, createdAt: NOW }));
  let mentions: unknown;
  const service = new ResearchTermMarkerExtractionService(h.store, { autoRunTasks: false,
    provider: { provider: "compact", model: "compact", async extractTermMarkers() { return JSON.stringify({ format: "names", entities: [
      { name: "Java", subject: true }, { name: "Java", category: "entity", ...(mentions ? { mentions } : {}) }, { name: "元认知" },
    ] }); } },
  });
  const ambiguous = (await service.reviewForResearchTask(h.task))!;
  assert.deepEqual(ambiguous.markers.map(m=>m.text), ["元认知"]);
  mentions = [{ blockOrdinal: 0, text: "Java", prefix: "另一个 ", suffix: " 是岛屿。" }];
  await service.enqueueForResearchTask(h.task, true);
  const located = (await service.reviewForResearchTask(h.task))!;
  assert.deepEqual(located.markers.map(m=>m.text), ["Java", "元认知"]);
  assert.equal(located.markers[0]!.startOffset, body.lastIndexOf("Java"));
  mentions = [{ blockOrdinal: 0, text: "Java", prefix: "不存在的前文" }];
  await service.enqueueForResearchTask(h.task, true);
  const invalid = (await service.reviewForResearchTask(h.task))!;
  assert.deepEqual(invalid.markers.map(m=>m.text), ["元认知"]);
});

test("compact expansion preserves full compound names and standalone shorter names without manufacturing conflicts", async t => {
  const h = await createHarness(); t.after(() => h.close());
  const body = "神经网络使用梯度下降调整参数。梯度表示损失函数对参数的局部变化，学习率控制每一步移动的幅度。网络也可以指其他结构。";
  await h.store.appendResearchTaskDelta(h.task.id, body); await h.store.completeResearchTask(h.task.id);
  await h.store.createResearchBodyVersion(deriveBodyVersion({ messageId: h.task.outputMessageId, nodeId: "node-1", content: body, origin: "generation", taskId: h.task.id, createdAt: NOW }));
  let reverse=false;
  const service = new ResearchTermMarkerExtractionService(h.store, { autoRunTasks: false,
    provider: { provider: "compact", model: "compact", async extractTermMarkers() {
      const entities=[{name:"神经网络",subject:true},{name:"梯度下降"},{name:"梯度"},{name:"损失函数"},{name:"学习率"},{name:"网络"}];
      return JSON.stringify({format:"names",entities:reverse?entities.reverse():entities});
    } },
  });
  for (reverse of [false,true]) {
    await service.enqueueForResearchTask(h.task,true);
    const result=(await service.reviewForResearchTask(h.task))!;
    assert.deepEqual(result.markers.map(m=>m.text),["梯度下降","梯度","损失函数","学习率","网络"]);
    assert.equal(result.markers[1]!.startOffset,body.lastIndexOf("梯度"));
    assert.equal(result.markers.at(-1)!.startOffset,body.lastIndexOf("网络"));
    assert.deepEqual(result.conflictingRanges,[]);
  }
});

test("compact extraction respects type switches and preserves a whole insight rather than truncating its conditions", async t => {
  for (const concept of [false,true]) for (const insight of [false,true]) {
    const h = await createHarness(); t.after(() => h.close());
    const body = "元认知检查理解。如果只重复熟悉材料，练习可能不能暴露理解漏洞。";
    const passage = "如果只重复熟悉材料，练习可能不能暴露理解漏洞";
    await h.store.appendResearchTaskDelta(h.task.id, body); await h.store.completeResearchTask(h.task.id);
    await h.store.createResearchBodyVersion(deriveBodyVersion({ messageId: h.task.outputMessageId, nodeId: "node-1", content: body, origin: "generation", taskId: h.task.id, createdAt: NOW }));
    let calls=0;
    const service = new ResearchTermMarkerExtractionService(h.store, { autoRunTasks: false, markerPreferences:()=>({concept,insight}),
      provider: { provider: "compact", model: "compact", async extractTermMarkers() { calls++; return JSON.stringify({ format: "names", entities: [{ name: "元认知" }, { name: passage, markerKind: "insight" }] }); } },
    });
    const result = (await service.reviewForResearchTask(h.task))!;
    assert.deepEqual(result.markers.map(m=>m.text), [...(concept?["元认知"]:[]), ...(insight?[passage]:[])]);
    assert.equal(calls, concept||insight ? 1:0);
  }
});

test("disabled insights do not consume a concept's automatic source positions", async t => {
  const h = await createHarness(); t.after(() => h.close());
  const body="主动回忆可能暴露理解漏洞。主动回忆也可用于复述。";
  await h.store.appendResearchTaskDelta(h.task.id,body); await h.store.completeResearchTask(h.task.id);
  await h.store.createResearchBodyVersion(deriveBodyVersion({messageId:h.task.outputMessageId,nodeId:"node-1",content:body,origin:"generation",taskId:h.task.id,createdAt:NOW}));
  const service=new ResearchTermMarkerExtractionService(h.store,{autoRunTasks:false,
    provider:{provider:"compact",model:"compact",async extractTermMarkers(){return JSON.stringify({format:"names",entities:[
      {name:"主动回忆"},{name:"主动回忆可能暴露理解漏洞",markerKind:"insight"},
    ]});}},
  });
  const result=(await service.reviewForResearchTask(h.task))!;
  assert.deepEqual(result.markers.map(m=>m.text),["主动回忆","主动回忆"]);
  assert.equal(result.validation?.entities.reasons.disabled_marker_kind,1);
});

test("application and open questions preserve tools even when an entity repeats a contradictory subject flag", async t => {
  const h = await createHarness(); t.after(() => h.close());
  const body="费曼学习法帮助检查解释，主动回忆帮助重建步骤。";
  await h.store.appendResearchTaskDelta(h.task.id,body); await h.store.completeResearchTask(h.task.id);
  await h.store.createResearchBodyVersion(deriveBodyVersion({messageId:h.task.outputMessageId,nodeId:"node-1",content:body,origin:"generation",taskId:h.task.id,createdAt:NOW}));
  let focus="apply";
  const service=new ResearchTermMarkerExtractionService(h.store,{autoRunTasks:false,
    provider:{provider:"compact",model:"compact",async extractTermMarkers(){return JSON.stringify({format:"names",focus,entities:[
      {name:"费曼学习法",subject:true},{name:"主动回忆"},
    ]});}},
  });
  for(focus of ["apply","open"]) {
    await service.enqueueForResearchTask(h.task,true);
    const result=(await service.reviewForResearchTask(h.task))!;
    assert.deepEqual(result.markers.map(m=>m.text),["费曼学习法","主动回忆"]);
  }
});

test("an explicit review resumes an interrupted marker task without recovering other work", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const body = "当前主题已经解释清楚。";
  await harness.store.appendResearchTaskDelta(harness.task.id, body);
  await harness.store.completeResearchTask(harness.task.id);
  await harness.store.createResearchBodyVersion(deriveBodyVersion({
    messageId: harness.task.outputMessageId, nodeId: "node-1", content: body,
    origin: "generation", taskId: harness.task.id, createdAt: NOW,
  }));
  let calls = 0;
  const service = new ResearchTermMarkerExtractionService(harness.store, {
    autoRunTasks: false,
    provider: { provider: "review", model: "review", async extractTermMarkers() {
      calls += 1;
      return JSON.stringify({ currentTopicNames: ["当前主题"], mentions: [] });
    } },
  });
  const queued = await service.enqueueForResearchTask(harness.task, true);
  assert.ok(harness.store.claimResearchTermMarkerTask(queued!.id));
  const result = await service.reviewForResearchTask(harness.task);
  assert.equal(result?.status, "completed");
  assert.equal(calls, 1);
});

test("heading spacing preserves the same four model-selected body and table terms", async (t) => {
  const terms = ["价值对齐", "盖梯尔问题", "言语行为理论", "决策论"];
  for (const separator of ["\n", "\n\n"]) {
    await t.test(separator === "\n" ? "adjacent lists" : "blank line before lists", async (t) => {
      const harness = await createHarness();
      t.after(() => harness.close());
      // Reduced from the philosophy answer. These are deterministic model candidates.
      const body = [
        "# 哲学在AI行业的应用",
        `### 1. AI伦理与对齐（Alignment）${separator}- **价值对齐**：如何让AI的目标与人类价值观一致？`,
        `### 2. 认识论（Epistemology）${separator}- **知识的定义**：这直接关联盖梯尔问题（Gettier Problem）`,
        `### 4. 语言哲学${separator}- **言语行为理论**（奥斯汀/塞尔）：AI生成的文本是述说还是施行？`,
        "| 方向 | 哲学资源 |\n| --- | --- |\n| AI安全 | 决策论、道德风险 |",
      ].join("\n\n");
      await harness.store.appendResearchTaskDelta(harness.task.id, body);
      await harness.store.completeResearchTask(harness.task.id);
      const version = deriveBodyVersion({
        messageId: harness.task.outputMessageId, nodeId: "node-1", content: body,
        origin: "generation", taskId: harness.task.id, createdAt: NOW,
      });
      await harness.store.createResearchBodyVersion(version);
      const blocks = deriveMessageBlocks(body);
      const service = new ResearchTermMarkerExtractionService(harness.store, {
        autoRunTasks: false,
        provider: {
          provider: "fake-extraction", model: "fake-1",
          async extractTermMarkers(input) {
            assert.equal(input.phase, "full");
            assert.deepEqual(input.blocks, blocks.map(({ ordinal, text }) => ({ ordinal, text })));
            return JSON.stringify({ currentTopicNames: [], mentions: terms.map((text, index) => {
              const block = input.blocks.find((block) => block.text.includes(text))!;
              return candidate(block.ordinal, block.text, text, `term-${index}`);
            }) });
          },
        },
      });
      const queued = await service.enqueueForResearchTask(harness.task, true);
      assert.ok(queued);
      await service.processTask(queued.id);

      const result = harness.store.getResearchTermMarkerTask(queued.id)!;
      assert.equal(result.status, "completed");
      assert.deepEqual(result.markers.map((marker) => marker.text), terms);
      for (const marker of result.markers) {
        const block = blocks[marker.blockOrdinal]!;
        assert.equal(block.text.slice(marker.startOffset, marker.endOffset), marker.text);
        assert.deepEqual(marker.location, {
          contentId: harness.task.outputMessageId,
          bodyVersionId: version.id,
          sourceRange: {
            startOffset: body.indexOf(marker.text), endOffset: body.indexOf(marker.text) + marker.text.length,
          },
          exact: marker.text,
        });
      }
      assert.equal(harness.store.listResearchSidecarRecords({ bodyVersionId: version.id, kind: "term-marker" }).length, 4);
      assert.equal(harness.store.getResearchMessage(harness.task.outputMessageId)?.content, body);
    });
  }
});

test("heading candidates are excluded after range repair while adjacent body candidates survive", async (t) => {
  const cases: Array<{ name: string; body: string }> = [
    ...[1, 2, 3, 4, 5, 6].map((level) => ({
      name: `ATX level ${level} and adjacent paragraph`, body: `${"#".repeat(level)} 标题词\n正文词`,
    })),
    { name: "pure heading", body: "## 标题词" },
    { name: "heading later in a block", body: "正文词\n## 标题词" },
    { name: "Setext heading", body: "标题词\n===\n正文词" },
    { name: "quoted heading", body: "> ## 标题词\n> 正文词" },
    { name: "list heading", body: "- ## 标题词\n  正文词" },
    { name: "indented heading and UTF-16 offsets", body: "😀 引言\n\n   ## 标题词\n正文词" },
    { name: "CRLF offsets", body: "引言\r\n\r\n## 标题词\r\n正文词" },
    { name: "CR offsets", body: "引言\r\r## 标题词\r正文词" },
    { name: "inline hash is body text", body: "正文中的 # 标题词与正文词" },
  ];
  for (const { name, body } of cases) {
    await t.test(name, async (t) => {
      const harness = await createHarness();
      t.after(() => harness.close());
      await harness.store.appendResearchTaskDelta(harness.task.id, body);
      await harness.store.completeResearchTask(harness.task.id);
      await harness.store.createResearchBodyVersion(deriveBodyVersion({
        messageId: harness.task.outputMessageId, nodeId: "node-1", content: body,
        origin: "generation", taskId: harness.task.id, createdAt: NOW,
      }));
      const service = new ResearchTermMarkerExtractionService(harness.store, {
        autoRunTasks: false,
        provider: {
          provider: "fake-extraction", model: "fake-1",
          async extractTermMarkers(input) {
            return JSON.stringify({ currentTopicNames: [], mentions: input.blocks.flatMap((block) =>
              ["标题词", "正文词"].filter((text) => block.text.includes(text)).map((text, index) => ({
                ...candidate(block.ordinal, block.text, text, `term-${block.ordinal}-${index}`),
                // Heading eligibility must use the repaired source range, not the supplied offsets.
                startOffset: 0, endOffset: 1,
              })),
            ) });
          },
        },
      });
      const queued = await service.enqueueForResearchTask(harness.task, true);
      assert.ok(queued);
      await service.processTask(queued.id);

      const result = harness.store.getResearchTermMarkerTask(queued.id)!;
      assert.equal(result.status, "completed");
      const expected = (name === "inline hash is body text" ? ["标题词", "正文词"] : ["正文词"])
        .filter((text) => body.includes(text));
      assert.deepEqual(result.markers.map((marker) => marker.text), expected);
      assert.equal(result.validation?.mentions.reasons.heading_location ?? 0, name === "inline hash is body text" ? 0 : 1);
      const normalized = normalizeBodyContent(body);
      for (const marker of result.markers) {
        const range = marker.location!.sourceRange;
        assert.equal(normalized.slice(range.startOffset, range.endOffset), marker.text);
        assert.equal(marker.location!.bodyVersionId, researchBodyVersionId(harness.task.outputMessageId, body));
      }
      assert.equal(harness.store.getResearchMessage(harness.task.outputMessageId)?.content, body);
    });
  }
});

test("heading-only entities are excluded while all valid body entities are registered", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const headings = Array.from({ length: termMarkerNewCandidateLimit(0) }, (_, index) => `## 章节${index}`);
  const body = [...headings, "正文介绍操作化的适用条件。"].join("\n\n");
  await harness.store.appendResearchTaskDelta(harness.task.id, body);
  await harness.store.completeResearchTask(harness.task.id);
  await harness.store.createResearchBodyVersion(deriveBodyVersion({
    messageId: harness.task.outputMessageId, nodeId: "node-1", content: body,
    origin: "generation", taskId: harness.task.id, createdAt: NOW,
  }));
  const service = new ResearchTermMarkerExtractionService(harness.store, {
    autoRunTasks: false,
    provider: { provider: "heading-regression", model: "fixture", async extractTermMarkers(input) {
      return JSON.stringify({ currentTopicNames: [], entities: input.blocks.map((block, index) => {
        const name = index < headings.length ? `章节${index}` : "操作化";
        return { entityId: `entity-${index}`, name, aliases: [], category: "concept", description: name,
          explorationQuestion: `${name}的适用条件是什么？`, mentions: [candidate(block.ordinal, block.text, name, `entity-${index}`)] };
      }) });
    } },
  });
  const result = await service.reviewForResearchTask(harness.task);
  assert.equal(result?.status, "completed");
  assert.deepEqual(result.markers.map(marker => marker.text), ["操作化"]);
  assert.deepEqual(harness.store.listResearchTermEntities(harness.task.sessionId).map(entity => entity.name), ["操作化"]);
  assert.equal(result.validation?.entities.accepted, 1);
  assert.equal(result.selection, undefined);
});

test("paragraph extraction keeps the body mention and rejects heading and cross-element ranges", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const body = "# 价值对齐\n价值对齐是目标。\n## 盖梯尔问题\n知识需要证成。\n\n";
  await harness.store.appendResearchTaskDelta(harness.task.id, body);
  const bodyStart = body.indexOf("\n价值对齐") + 1;
  const service = new ResearchTermMarkerExtractionService(harness.store, {
    autoRunTasks: false,
    provider: {
      provider: "fake-extraction", model: "fake-1",
      async extractTermMarkers(input) {
        assert.equal(input.phase, "paragraph");
        const block = input.blocks[0]!;
        return JSON.stringify({ currentTopicNames: [], mentions: [
          { ...candidate(block.ordinal, block.text, "价值对齐", "alignment"), prefix: "# ", suffix: "\n" },
          { ...candidate(block.ordinal, block.text, "价值对齐", "alignment"), prefix: "\n", suffix: "是目标。" },
          candidate(block.ordinal, block.text, "目标。\n## 盖梯尔问题", "overlap-start"),
          candidate(block.ordinal, block.text, "盖梯尔问题\n知识", "overlap-end"),
          candidate(block.ordinal, block.text, "目标。\n## 盖梯尔问题\n知识", "overlap-both"),
        ] });
      },
    },
  });
  const queued = await service.enqueueForResearchTask(harness.task, false);
  assert.ok(queued);
  await service.processTask(queued.id);

  const result = harness.store.getResearchTermMarkerTask(queued.id)!;
  assert.equal(result.status, "completed");
  assert.equal(result.markers.length, 1);
  assert.equal(result.markers[0]!.text, "价值对齐");
  assert.deepEqual(result.markers[0]!.location?.sourceRange, { startOffset: bodyStart, endOffset: bodyStart + 4 });
  assert.equal(harness.store.getResearchMessage(harness.task.outputMessageId)?.content, body);
});

test("ancestor and current concepts remain eligible while optional bindings still require ownership", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const body = "湮灭部分与产生部分相互配合，同时涉及新的对象。";
  await harness.store.appendResearchTaskDelta(harness.task.id, body);
  await harness.store.completeResearchTask(harness.task.id);
  await harness.store.createResearchBodyVersion(deriveBodyVersion({
    messageId: harness.task.outputMessageId, nodeId: "node-1", content: body,
    origin: "generation", taskId: harness.task.id, createdAt: NOW,
  }));
  let calls = 0;
  const service = new ResearchTermMarkerExtractionService(harness.store, {
    autoRunTasks: false,
    parentContext: () => ({ currentNodeDepth: 2, conceptPath: ["湮灭部分", "产生部分"] }),
    concepts: () => [
      { nodeId: "annihilation", name: "湮灭部分", aliases: ["湮灭部分"], category: "concept", description: "场算符的湮灭部分。" },
      { nodeId: "node-1", name: "产生部分", aliases: ["产生部分"], category: "concept", description: "场算符的产生部分。" },
    ],
    provider: {
      provider: "fake", model: "fake",
      async extractTermMarkers(input) {
        calls += 1;
        assert.equal(input.nameMatchedConceptNodeIds, undefined);
        assert.equal(input.concepts?.[0]?.description, "场算符的湮灭部分。");
        return JSON.stringify({ currentTopicNames: [], mentions: [
          { ...candidate(0, body, "湮灭部分", "annihilation"), conceptNodeId: "annihilation" },
          { ...candidate(0, body, "产生部分", "creation"), conceptNodeId: "annihilation" },
          { ...candidate(0, body, "新的对象", "unknown"), conceptNodeId: "foreign-node" },
        ] });
      },
    },
  });
  const task = await service.enqueueForResearchTask(harness.task, true);
  await service.processTask(task!.id);
  const markers = harness.store.getResearchTermMarkerTask(task!.id)!.markers;
  assert.equal(calls, 1);
  assert.equal(markers.length, 2);
  assert.equal(markers[0]!.conceptNodeId, "annihilation");
  assert.deepEqual(markers[0]!.reviewedConceptNodeIds, ["annihilation", "node-1"]);
  assert.equal(harness.store.getResearchMessage(harness.task.outputMessageId)?.content, body);
});

test("closed paragraphs are extracted incrementally without changing the clean body", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const calls: Array<{ phase: string; blocks: Array<{ ordinal: number; text: string }> }> = [];
  const provider: ResearchTermMarkerExtractionProvider = {
    provider: "fake-extraction",
    model: "fake-1",
    async extractTermMarkers(input) {
      calls.push({ phase: input.phase, blocks: input.blocks });
      const block = input.blocks[0]!;
      const text = block.text.includes("本地优先") ? "本地优先" : "恢复机制";
      return JSON.stringify({ currentTopicNames: [], mentions: [candidate(block.ordinal, block.text, text, `entity-${block.ordinal}`)] });
    },
  };
  const service = new ResearchTermMarkerExtractionService(harness.store, { provider, autoRunTasks: false });
  const body = "本地优先强调数据控制。\n\n恢复机制仍在生成";
  await harness.store.appendResearchTaskDelta(harness.task.id, body);
  const queued = await service.enqueueForResearchTask(harness.task, false);
  assert.ok(queued);
  await service.processTask(queued.id);

  assert.deepEqual(calls.map((call) => [call.phase, call.blocks.map((block) => block.ordinal)]), [["paragraph", [0]]]);
  const message = harness.store.getResearchMessage(harness.task.outputMessageId)!;
  assert.equal(message.content, body);
  assert.doesNotMatch(message.content, /\[\[(?:concept|entity|abbreviation|notation):/);
  assert.deepEqual(harness.store.getResearchTermMarkerTaskByMessage(message.id)?.markers.map((marker) => marker.text), ["本地优先"]);
  assert.equal(harness.store.getResearchTermMarkerTaskByMessage(message.id)?.status, "completed");
});

test("a completion review queued during paragraph extraction cannot be overwritten by the stale claim", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const body = "第一段已经闭合。\n\n第二段是最终正文。";
  await harness.store.appendResearchTaskDelta(harness.task.id, body);
  await harness.store.completeResearchTask(harness.task.id);
  await harness.store.createResearchBodyVersion(deriveBodyVersion({
    messageId: harness.task.outputMessageId,
    nodeId: "node-1",
    content: body,
    origin: "generation",
    taskId: harness.task.id,
    createdAt: NOW,
  }));
  let releaseFirst!: () => void;
  const firstBlocked = new Promise<void>((resolve) => { releaseFirst = resolve; });
  let firstStarted!: () => void;
  const firstCallStarted = new Promise<void>((resolve) => { firstStarted = resolve; });
  const phases: string[] = [];
  let callCount = 0;
  const provider: ResearchTermMarkerExtractionProvider = {
    provider: "fake-extraction",
    model: "fake-1",
    async extractTermMarkers(input) {
      phases.push(input.phase);
      callCount += 1;
      if (callCount === 1) {
        firstStarted();
        await firstBlocked;
      }
      return '{"currentTopicNames":[],"mentions":[]}';
    },
  };
  const service = new ResearchTermMarkerExtractionService(harness.store, { provider, autoRunTasks: false });
  const incremental = await service.enqueueForResearchTask(harness.task, false);
  assert.ok(incremental);
  const firstRun = service.processTask(incremental.id);
  await firstCallStarted;

  const completion = await service.enqueueForResearchTask(harness.task, true);
  assert.equal(completion?.fullReviewRequested, true);
  releaseFirst();
  await firstRun;
  const queued = harness.store.getResearchTermMarkerTask(incremental.id);
  assert.equal(queued?.status, "queued");
  assert.equal(queued?.fullReviewRequested, true);

  await service.processTask(incremental.id);
  assert.equal(phases.at(-1), "full");
  assert.equal(phases.filter((phase) => phase === "full").length, 1);
  assert.equal(harness.store.getResearchTermMarkerTask(incremental.id)?.status, "completed");
});

test("restart requeues an interrupted extraction and append-only growth rebases stable ranges", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  await harness.store.appendResearchTaskDelta(harness.task.id, "旧段落已经闭合。\n\n");
  const provider: ResearchTermMarkerExtractionProvider = {
    provider: "fake-extraction",
    model: "fake-1",
    async extractTermMarkers(input) {
      const block = input.blocks[0]!;
      const text = block.text.includes("新段落") ? "新段落" : "旧段落";
      return JSON.stringify({ currentTopicNames: [], mentions: [candidate(block.ordinal, block.text, text, "paragraph")] });
    },
  };
  const firstService = new ResearchTermMarkerExtractionService(harness.store, { provider, autoRunTasks: false });
  const interrupted = await firstService.enqueueForResearchTask(harness.task, false);
  assert.ok(interrupted);
  assert.equal(harness.store.claimResearchTermMarkerTask(interrupted.id)?.status, "running");

  const restarted = new ResearchTermMarkerExtractionService(harness.store, { provider, autoRunTasks: false });
  assert.equal(await restarted.resumeTasks(), 2);
  assert.equal(harness.store.getResearchTermMarkerTask(interrupted.id)?.status, "completed");
  assert.deepEqual(harness.store.getResearchTermMarkerTaskByMessage(harness.task.outputMessageId)?.markers.map((marker) => marker.text), ["旧段落"]);

  await harness.store.appendResearchTaskDelta(harness.task.id, "新段落已经闭合。\n\n");
  const changed = await restarted.enqueueForResearchTask(harness.task, false);
  assert.ok(changed);
  await restarted.processTask(changed.id);
  assert.deepEqual(harness.store.getResearchTermMarkerTaskByMessage(harness.task.outputMessageId)?.markers.map((marker) => marker.text), ["旧段落", "新段落"]);
  assert.ok(harness.store.getResearchTermMarkerTaskByMessage(harness.task.outputMessageId)?.markers.every((marker) =>
    marker.location?.bodyVersionId === researchBodyVersionId(harness.task.outputMessageId, "旧段落已经闭合。\n\n新段落已经闭合。\n\n")));
});

test("full extraction preserves ancestor mentions and every valid group before creating sidecars", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const body = "祖先概念、Alpha、Beta、Gamma、Delta、Epsilon共同构成这一段完整说明。";
  await harness.store.appendResearchTaskDelta(harness.task.id, body);
  await harness.store.completeResearchTask(harness.task.id);
  const version = deriveBodyVersion({
    messageId: harness.task.outputMessageId, nodeId: "node-1", content: body, origin: "generation", taskId: harness.task.id, createdAt: NOW,
  });
  await harness.store.createResearchBodyVersion(version);
  let fullTerms = ["祖先概念", "Alpha", "Beta", "Gamma", "Delta", "Epsilon"];
  const provider: ResearchTermMarkerExtractionProvider = {
    provider: "fake-extraction",
    model: "fake-1",
    async extractTermMarkers(input) {
      if (input.phase === "paragraph") return JSON.stringify({ currentTopicNames: [], mentions: [] });
      const block = input.blocks[0]!;
      return JSON.stringify({ currentTopicNames: [], mentions: fullTerms.map((text, index) => candidate(block.ordinal, block.text, text, `term-${index}`)) });
    },
  };
  const service = new ResearchTermMarkerExtractionService(harness.store, {
    provider,
    autoRunTasks: false,
    parentContext: () => ({ currentNodeDepth: 2, ancestors: [{ coveredTerms: ["祖先概念"] }] }),
  });
  const queued = await service.enqueueForResearchTask(harness.task, true);
  assert.ok(queued);
  await service.processTask(queued.id);

  const task = harness.store.getResearchTermMarkerTask(queued.id)!;
  assert.equal(task.status, "completed");
  assert.equal(task.promptVersion, TERM_MARKER_EXTRACTION_PROMPT_VERSION);
  assert.equal(task.markers.length, 6);
  assert.equal(task.validation?.entities.accepted, 6);
  assert.equal(task.selection, undefined);
  assert.ok(task.markers.every((marker) => marker.location?.bodyVersionId === version.id));
  const sidecars = harness.store.listResearchSidecarRecords({ bodyVersionId: version.id, kind: "term-marker" });
  assert.equal(sidecars.length, task.markers.length);
  assert.ok(sidecars.every((record) => record.status === "ready" && record.source.kind === "model"));
  assert.equal(harness.store.getResearchMessage(harness.task.outputMessageId)?.content, body);

  fullTerms = ["Alpha"];
  const reviewedAgain = await service.enqueueForResearchTask(harness.task, true);
  assert.ok(reviewedAgain);
  await service.processTask(reviewedAgain.id);
  assert.deepEqual(harness.store.getResearchTermMarkerTaskByMessage(harness.task.outputMessageId)?.markers.map((marker) => marker.text), ["Alpha"]);
  assert.equal(harness.store.listResearchSidecarRecords({ bodyVersionId: version.id, kind: "term-marker" }).length, 1,
    "a later full review replaces stale term-marker sidecars instead of accumulating them");
});

test("formal full extraction keeps every returned valid group at depth nine in one call", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const terms = ["T0", "T1", "T2", "T3", "T4", "T5", "T6", "T7", "T8", "T9"];
  const body = terms.join(" ");
  await harness.store.appendResearchTaskDelta(harness.task.id, body);
  await harness.store.completeResearchTask(harness.task.id);
  await harness.store.createResearchBodyVersion(deriveBodyVersion({
    messageId: harness.task.outputMessageId, nodeId: "node-1", content: body, origin: "generation", taskId: harness.task.id, createdAt: NOW,
  }));
  const calls: Array<{ phase: string; blockCount: number }> = [];
  const service = new ResearchTermMarkerExtractionService(harness.store, {
    autoRunTasks: false,
    parentContext: () => ({ currentNodeDepth: 9, ancestors: [] }),
    provider: {
      provider: "fake-extraction",
      model: "fake-1",
      async extractTermMarkers(input) {
        calls.push({ phase: input.phase, blockCount: input.blocks.length });
        const block = input.blocks[0]!;
        return JSON.stringify({ currentTopicNames: [], mentions: terms.map((text, index) => candidate(block.ordinal, block.text, text, `term-${index === 1 ? 0 : index}`)) });
      },
    },
  });

  const queued = await service.enqueueForResearchTask(harness.task, true);
  assert.ok(queued);
  await service.processTask(queued.id);

  assert.deepEqual(calls, [{ phase: "full", blockCount: 1 }]);
  assert.deepEqual(harness.store.getResearchTermMarkerTask(queued.id)?.markers.map((marker) => marker.text), ["T0 T1", ...terms.slice(2)]);
  assert.equal(harness.store.getResearchMessage(harness.task.outputMessageId)?.content, body);
});

test("all valid groups register regardless of output order, saved identity or prior explanation", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  await harness.store.createResearchNode({ id: "known", sessionId: "session-1", status: "active", createdAt: NOW, updatedAt: NOW }, "known-node");
  const body = "预备概念、方法甲、已有概念、表单如何减少漏项都有进一步理解的空间。";
  await harness.store.appendResearchTaskDelta(harness.task.id, body);
  await harness.store.completeResearchTask(harness.task.id);
  await harness.store.createResearchBodyVersion(deriveBodyVersion({
    messageId: harness.task.outputMessageId, nodeId: "node-1", content: body, origin: "generation", taskId: harness.task.id, createdAt: NOW,
  }));
  let seed = true;
  const service = new ResearchTermMarkerExtractionService(harness.store, {
    autoRunTasks: false,
    parentContext: () => ({ currentNodeDepth: 6 }),
    concepts: () => [{ nodeId: "known", name: "已有概念", aliases: ["已有概念"], category: "concept", description: "已展开的概念。" }],
    provider: { provider: "ranked", model: "ranked", async extractTermMarkers(input) {
      const names = seed ? ["预备概念"] : ["不存在的词", "表单如何减少漏项", "预备概念", "方法甲", "已有概念"];
      return JSON.stringify({ currentTopicNames: [], entities: names.map((name, index) => ({
        entityId: `e${index}`, name, aliases: [name], category: "concept", description: `${name} 的独立语境。`,
        explorationQuestion: `${name} 有什么尚未说明的机制？`,
        existingEntityId: input.entities?.find((entry) => entry.name === name)?.id,
        ...(name === "已有概念" ? { conceptNodeId: "known" } : {}),
        mentions: [{ blockOrdinal: 0, text: name }],
      })) });
    } },
  });
  await service.reviewForResearchTask(harness.task);
  const existingId = harness.store.listResearchTermEntities("session-1")[0]!.id;
  seed = false;
  const queued = await service.enqueueForResearchTask(harness.task, true);
  await service.processTask(queued!.id);
  const result = harness.store.getResearchTermMarkerTask(queued!.id)!;
  assert.deepEqual(new Set(result.markers.map((marker) => marker.text)), new Set(["表单如何减少漏项", "预备概念", "方法甲", "已有概念"]));
  assert.equal(result.markers.find((marker) => marker.text === "预备概念")?.entityId, existingId);
  assert.equal(result.validation?.entities.accepted, 4);
  assert.equal(result.validation?.mentions.reasons.unresolved_location, 1);
  assert.equal(result.selection, undefined);
  assert.ok(harness.store.listResearchTermEntities("session-1").some((entry) => entry.name === "方法甲"));
  assert.equal(harness.store.getResearchMessage(harness.task.outputMessageId)?.content, body);
});

test("paragraph calls preserve repeated positions and full extraction uses its complete output", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const body = "Alpha 与 Beta。\n\nAlpha 与 Gamma。\n\n";
  await harness.store.appendResearchTaskDelta(harness.task.id, body);
  await harness.store.completeResearchTask(harness.task.id);
  await harness.store.createResearchBodyVersion(deriveBodyVersion({
    messageId: harness.task.outputMessageId, nodeId: "node-1", content: body, origin: "generation", taskId: harness.task.id, createdAt: NOW,
  }));
  const service = new ResearchTermMarkerExtractionService(harness.store, {
    autoRunTasks: false, parentContext: () => ({ currentNodeDepth: 6 }),
    provider: { provider: "ranked", model: "ranked", async extractTermMarkers(input) {
      const names = input.phase === "full" ? ["Gamma", "Beta", "Alpha"] : input.blocks[0]!.ordinal === 0 ? ["Alpha", "Beta"] : ["Alpha", "Gamma"];
      return JSON.stringify({ currentTopicNames: [], entities: names.map((name, index) => ({
        entityId: `e${index}`, name, aliases: [name], category: "concept", description: `${name} 的具体含义。`,
        existingEntityId: input.entities?.find((entry) => entry.name === name)?.id,
        explorationQuestion: `${name} 的机制是什么？`,
        mentions: [{ blockOrdinal: input.blocks.find((block) => block.text.includes(name))!.ordinal, text: name }],
      })) });
    } },
  });
  const queued = await service.enqueueForResearchTask(harness.task, false);
  await service.processTask(queued!.id);
  assert.deepEqual(harness.store.getResearchTermMarkerTask(queued!.id)!.markers.map((marker) => marker.text), ["Alpha", "Beta", "Alpha", "Gamma"]);
  assert.equal(harness.store.getResearchTermMarkerTask(queued!.id)!.selection, undefined);
  const full = await service.reviewForResearchTask(harness.task);
  assert.deepEqual(new Set(full!.markers.map((marker) => marker.text)), new Set(["Gamma", "Beta", "Alpha"]));
});

test("AI-selected unique text repairs inaccurate offsets while ambiguous mentions are discarded locally", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const body = "Transformer 与 RNN；重复词和重复词。";
  let includeAmbiguous = true;
  await harness.store.appendResearchTaskDelta(harness.task.id, body);
  await harness.store.completeResearchTask(harness.task.id);
  await harness.store.createResearchBodyVersion(deriveBodyVersion({
    messageId: harness.task.outputMessageId, nodeId: "node-1", content: body, origin: "generation", taskId: harness.task.id, createdAt: NOW,
  }));
  const service = new ResearchTermMarkerExtractionService(harness.store, {
    autoRunTasks: false,
    provider: {
      provider: "fake-extraction",
      model: "fake-1",
      async extractTermMarkers() {
        return JSON.stringify({ currentTopicNames: [], mentions: [
          { ...candidate(0, body, "Transformer", "transformer"), startOffset: 3, endOffset: 14 },
          { ...candidate(0, body, "RNN", "rnn", "abbreviation"), startOffset: 15, endOffset: 18 },
          ...(includeAmbiguous ? [{ ...candidate(0, body, "重复词", "duplicate"), startOffset: 1, endOffset: 4 }] : []),
        ] });
      },
    },
  });

  const queued = await service.enqueueForResearchTask(harness.task, true);
  assert.ok(queued);
  await service.processTask(queued.id);

  const completed = harness.store.getResearchTermMarkerTask(queued.id)!;
  assert.equal(completed.status, "completed");
  assert.equal(completed.error, undefined);
  assert.deepEqual(completed.markers.map((marker) => marker.text), ["Transformer", "RNN"]);
  assert.equal(completed.validation?.mentions.reasons.unresolved_location, 1);
  assert.equal(harness.store.getResearchMessage(harness.task.outputMessageId)?.content, body);
  includeAmbiguous = false;
  await service.enqueueForResearchTask(harness.task, true);
  await service.processTask(queued.id);
  assert.equal(harness.store.getResearchTermMarkerTask(queued.id)?.status, "completed");
  assert.deepEqual(harness.store.getResearchTermMarkerTask(queued.id)?.markers.map((marker) => marker.text), ["Transformer", "RNN"]);
});

test("paragraph extraction keeps earlier conflict exclusions when later blocks are valid", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const body = "Alpha（Beta）值得了解。Gamma 独立有效。\n\nDelta 也有效。\n\n";
  await harness.store.appendResearchTaskDelta(harness.task.id, body);
  const service = new ResearchTermMarkerExtractionService(harness.store, {
    autoRunTasks: false,
    provider: {
      provider: "fake-extraction", model: "fake-1",
      async extractTermMarkers(input) {
        assert.equal(input.phase, "paragraph");
        const block = input.blocks[0]!;
        const group = (entityId: string, name: string, texts: string[]) => ({
          entityId, name, aliases: texts, category: "entity", description: `${name} 是正文中的独立对象。`,
          explorationQuestion: `${name} 的机制是什么？`,
          mentions: texts.map((text) => ({ blockOrdinal: block.ordinal, text })),
        });
        return JSON.stringify({ currentTopicNames: [], entities: block.ordinal === 0
          ? [group("a", "Alpha", ["Alpha", "Beta"]), group("b", "Other", ["Beta"]), group("c", "Gamma", ["Gamma"])]
          : [group("d", "Delta", ["Delta"])] });
      },
    },
  });
  const queued = await service.enqueueForResearchTask(harness.task, false);
  assert.ok(queued);
  await service.processTask(queued.id);
  const result = harness.store.getResearchTermMarkerTask(queued.id)!;
  assert.equal(result.status, "completed");
  assert.deepEqual(result.markers.map((marker) => marker.text), ["Alpha", "Gamma", "Delta"]);
  assert.deepEqual(result.conflictingRanges, [{ startOffset: 6, endOffset: 10 }]);
  assert.equal(result.validation?.mentions.discarded, 0, "Validation counts still describe the latest parsed output");
  assert.equal(harness.store.getResearchMessage(harness.task.outputMessageId)!.content, body);
});

test("named mentions reject paraphrases and attached grammar before selection, while keeping actual aliases and formatted terms", async t => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const body = "概率会随证据改变。后验概率来自条件化。偏差—**方差**权衡也叫 Bias–variance tradeoff。";
  await harness.store.appendResearchTaskDelta(harness.task.id, body);
  await harness.store.completeResearchTask(harness.task.id);
  await harness.store.createResearchBodyVersion(deriveBodyVersion({ messageId: harness.task.outputMessageId, nodeId: "node-1", content: body, origin: "generation", taskId: harness.task.id, createdAt: NOW }));
  const service = new ResearchTermMarkerExtractionService(harness.store, {
    autoRunTasks: false, parentContext: () => ({ currentNodeDepth: 6 }),
    provider: { provider: "names", model: "names", async extractTermMarkers() {
      return JSON.stringify({ currentTopicNames: [], entities: [
        { name: "贝叶斯更新", aliases: [], texts: ["概率会随证据改变"] },
        { name: "后验概率", aliases: [], texts: ["后验概率来自", "后验概率"] },
        { name: "偏差—方差权衡", aliases: ["Bias–variance tradeoff"], texts: ["偏差—**方差**权衡", "Bias–variance tradeoff"] },
      ].map((entry, index) => ({ entityId: `e${index}`, name: entry.name, aliases: entry.aliases, category: "concept", description: "用于检验名称与范围。",
        explorationQuestion: "这个对象的机制和条件是什么？", mentions: entry.texts.map(text => ({ blockOrdinal: 0, text })) })) });
    } },
  });
  const result = await service.reviewForResearchTask(harness.task);
  assert.equal(result!.status, "completed");
  assert.deepEqual(result!.markers.map(marker => marker.text), ["后验概率", "偏差—**方差**权衡", "Bias–variance tradeoff"]);
  assert.equal(result!.validation!.mentions.reasons.not_entity_name, 2);
  assert.equal(result!.selection, undefined);
  assert.ok(!harness.store.listResearchTermEntities("session-1").some(entity => entity.name === "贝叶斯更新"));
});

test("semantic rejection cannot restore a range contested by different original identities", async t => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const body = "Java 是编程语言。ETag 用于缓存校验。";
  await harness.store.appendResearchTaskDelta(harness.task.id, body);
  await harness.store.completeResearchTask(harness.task.id);
  await harness.store.createResearchBodyVersion(deriveBodyVersion({ messageId: harness.task.outputMessageId, nodeId: "node-1", content: body, origin: "generation", taskId: harness.task.id, createdAt: NOW }));
  const semanticReviewSource = [
    { entityId: "language", name: "Java", description: "编程语言" },
    { entityId: "island", name: "Java", description: "岛屿" },
    { entityId: "etag", name: "ETag", description: "缓存校验标识" },
  ].map(entity => ({ ...entity, aliases: [], category: "concept", explorationQuestion: "它的机制是什么？", mentions: [{ blockOrdinal: 0, text: entity.name }] }));
  const service = new ResearchTermMarkerExtractionService(harness.store, { autoRunTasks: false,
    provider: { provider: "review", model: "review", async extractTermMarkers() {
      return JSON.stringify({ currentTopicNames: [], semanticReviewSource, entities: [semanticReviewSource[0], semanticReviewSource[2]] });
    } },
  });
  const result = await service.reviewForResearchTask(harness.task);
  assert.equal(result!.status, "completed");
  assert.deepEqual(result!.markers.map(marker => marker.text), ["ETag"]);
  assert.equal(result!.conflictingRanges!.length, 1);
  assert.ok(!harness.store.listResearchTermEntities("session-1").some(entity => entity.name === "Java"));
});

test("provider failure and empty model output degrade to no markers without keyword fallback", async (t) => {
  const failing = await createHarness();
  t.after(() => failing.close());
  const body = "REST API 与 HTTP 都只是正文中的候选词，不得由规则自动补标。";
  await failing.store.appendResearchTaskDelta(failing.task.id, body);
  await failing.store.completeResearchTask(failing.task.id);
  await failing.store.createResearchBodyVersion(deriveBodyVersion({
    messageId: failing.task.outputMessageId, nodeId: "node-1", content: body, origin: "generation", taskId: failing.task.id, createdAt: NOW,
  }));
  const errorService = new ResearchTermMarkerExtractionService(failing.store, {
    autoRunTasks: false,
    provider: { provider: "fake", model: "fake", async extractTermMarkers() { throw new Error("offline"); } },
  });
  const failedTask = await errorService.enqueueForResearchTask(failing.task, true);
  assert.ok(failedTask);
  await errorService.processTask(failedTask.id);
  assert.equal(failing.store.getResearchTermMarkerTask(failedTask.id)?.status, "failed");
  assert.deepEqual(failing.store.getResearchTermMarkerTaskByMessage(failing.task.outputMessageId)?.markers, []);
  assert.equal(failing.store.getResearchMessage(failing.task.outputMessageId)?.content, body);
  errorService.setProvider({ provider: "recovered", model: "fake", async extractTermMarkers() { return '{"currentTopicNames":[],"mentions":[]}'; } });
  assert.ok(await errorService.resumeTasks() > 0);
  assert.equal(failing.store.getResearchTermMarkerTask(failedTask.id)?.status, "completed");
  assert.equal(failing.store.getResearchMessage(failing.task.outputMessageId)?.content, body);

  const empty = await createHarness();
  t.after(() => empty.close());
  await empty.store.appendResearchTaskDelta(empty.task.id, `${body}\n\n第二段已闭合。`);
  const emptyService = new ResearchTermMarkerExtractionService(empty.store, {
    autoRunTasks: false,
    provider: { provider: "fake", model: "fake", async extractTermMarkers() { return '{"currentTopicNames":[],"mentions":[]}'; } },
  });
  const emptyTask = await emptyService.enqueueForResearchTask(empty.task, false);
  assert.ok(emptyTask);
  await emptyService.processTask(emptyTask.id);
  assert.deepEqual(empty.store.getResearchTermMarkerTaskByMessage(empty.task.outputMessageId)?.markers, []);
});


test("node marker wait projection follows current extraction identity, terminal state and independent switches", async t => {
  const h = await createHarness(); t.after(() => h.close());
  await h.store.appendResearchTaskDelta(h.task.id, "REST 是接口设计风格。");
  await h.store.completeResearchTask(h.task.id);
  const service = new CaptureService(h.store, join(h.root, "artifacts"), undefined, {
    autoRunResearchTasks: false, autoRunSubmittedResearchTasks: false,
    autoRunResearchImports: false, autoRunRecentOrganization: false,
  });
  const queued = (await service.termMarkers.enqueueForResearchTask(h.task, true))!;
  const read = async () => (await service.getResearchNodeView("node-1")).termDetections![h.task.outputMessageId]!;
  assert.equal((await read()).status, "pending");
  assert.equal((await read()).bodyVersionId, queued.bodyVersionId);
  assert.equal((await read()).generationAttempt, queued.generationAttempt);
  for (const status of ["running", "completed", "failed"] as const) {
    await h.store.updateResearchTermMarkerTask({ ...queued, status });
    const result = await read();
    assert.equal(result.status, status === "running" ? "pending" : status === "completed" ? "ready" : "failed");
    assert.deepEqual(result.terms, []); // Zero results still have a persisted terminal state.
  }
  await h.store.updateResearchTermMarkerTask(queued);
  for (const frozen of [{ concept: false, insight: false }, { concept: true, insight: false }, { concept: false, insight: true }]) {
    await h.store.updateResearchTermMarkerTask({ ...queued, markerPreferences: frozen });
    for (const current of [{ concept: false, insight: false }, { concept: true, insight: false }, { concept: false, insight: true }]) {
      await service.updateWeakMarkerSettings(current);
      assert.equal((await read()).status, (frozen.concept && current.concept) || (frozen.insight && current.insight) ? "pending" : "unavailable");
    }
  }
  await service.updateWeakMarkerSettings({ concept: true, insight: true });
  const readTask = h.store.getResearchTermMarkerTaskByMessage.bind(h.store);
  try {
    for (const invalid of [{ bodyVersionId: "obsolete" }, { generationAttempt: 0 }, { nodeId: "other" }, { sessionId: "other" }]) {
      h.store.getResearchTermMarkerTaskByMessage = () => ({ ...queued, ...invalid });
      assert.equal((await read()).status, "unavailable");
      assert.deepEqual((await read()).terms, []);
    }
  } finally { h.store.getResearchTermMarkerTaskByMessage = readTask; }
  assert.equal(h.store.getResearchTask(h.task.id)?.status, "completed");
  assert.equal(h.store.getResearchMessage(h.task.outputMessageId)?.content, "REST 是接口设计风格。");
});

test("term-marker extraction supports ASCII case-insensitive fallback with word boundaries, prefers longer overlapping spans, and caps preview context excerpts at 120 chars", async (t) => {
  const h = await createHarness();
  t.after(() => h.close());

  const prefix200 = "p".repeat(200);
  const suffix200 = "s".repeat(200);
  const body = [
    `${prefix200} We apply gradient descent here, then REST and rest separately. ${suffix200}`,
    "We inspect Deep Neural Network while Neural Network elsewhere stands alone. Machine Learning outperforms simple learning.",
  ].join("\n\n");
  await h.store.appendResearchTaskDelta(h.task.id, body);
  await h.store.completeResearchTask(h.task.id);
  await h.store.createResearchBodyVersion(deriveBodyVersion({
    messageId: h.task.outputMessageId,
    nodeId: "node-1",
    content: body,
    origin: "generation",
    taskId: h.task.id,
    createdAt: NOW,
  }));

  const service = new CaptureService(h.store, join(h.root, "artifacts"), undefined, {
    autoRunResearchTasks: false,
    autoRunSubmittedResearchTasks: false,
    autoRunResearchImports: false,
    autoRunRecentOrganization: false,
    termMarkerExtractionProvider: {
      provider: "mock",
      model: "mock",
      modelRoute: () => ({
        provider: "mock",
        model: "mock",
        configurationSource: "injected_provider",
        configurationVersion: 1,
        apiMode: "openai_chat_completions",
        purpose: "auxiliary",
      }),
      async extractTermMarkers() {
        return JSON.stringify({
          format: "names",
          currentTopicNames: [],
          entities: [
            { name: "Gradient Descent", category: "concept" },
            { name: "REST", category: "abbreviation" },
            {
              name: "Deep Neural Network",
              category: "concept",
              mentions: [{ blockOrdinal: 1, text: "Deep Neural Network" }],
            },
            { name: "Neural Network", category: "concept" },
            { name: "Machine Learning", category: "concept" },
            { name: "Learning", category: "concept" },
          ],
        });
      },
    },
  });

  const queued = (await service.termMarkers.enqueueForResearchTask(h.task, true))!;
  await service.termMarkers.processTask(queued.id);
  const completed = h.store.getResearchTermMarkerTaskByMessage(h.task.outputMessageId)!;
  assert.equal(completed.status, "completed");

  const texts = completed.markers.map((m) => [m.blockOrdinal, m.text]);
  assert.deepEqual(texts, [
    [0, "gradient descent"],
    [0, "REST"],
    [1, "Deep Neural Network"],
    [1, "Neural Network"],
    [1, "Machine Learning"],
  ]);
  // Verify exact source slice on case-insensitive fallback match & longer-span suppression:
  const gdMarker = completed.markers.find((m) => m.text === "gradient descent")!;
  assert.equal(deriveMessageBlocks(body)[0]!.text.slice(gdMarker.startOffset, gdMarker.endOffset), "gradient descent");
  // "Deep Neural Network" (block 1 start) suppresses overlapping automatic "Neural Network",
  // whereas standalone "Neural Network" ("while Neural Network elsewhere") is retained:
  assert.equal(completed.markers.filter((m) => m.canonicalName === "Neural Network").length, 1);

  // Verify MAX_CONTEXT_EXCERPT_CHARACTERS = 120 caps prefix/suffix selection context when building a mention selection:
  const selection = buildTermMentionSelection(
    h.store.getResearchSession("session-1")!,
    h.store.getResearchNode("node-1")!,
    h.store.getResearchMessageBody(h.task.outputMessageId)!,
    gdMarker,
  );
  assert.equal(selection.anchor.kind, "message");
  if (selection.anchor.kind === "message") {
    assert.equal(selection.anchor.prefix?.length, 120);
    assert.equal(selection.anchor.suffix?.length, 120);
  }
});
