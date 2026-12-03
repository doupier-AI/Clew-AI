import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import {
  MemoryStore,
  NodeContextChatService,
  ResearchSessionService,
  resolveDocumentSelectionLocalContext,
} from "@clew/api";
import {
  DEFAULT_PERSONALIZATION,
  type ResearchContentSnapshotRecord,
  type ResearchDocumentRecord,
  type ResearchSelectionRecord,
} from "@clew/capture-contracts";

const NOW = "2026-10-01T00:00:00.000Z";

async function saveSnapshot(store: MemoryStore, snapshot: ResearchContentSnapshotRecord): Promise<void> {
  const importTaskId = `import-${snapshot.id}`;
  await store.createResearchImport(
    {
      id: snapshot.attachmentId,
      sessionId: snapshot.sessionId,
      fileName: snapshot.title,
      mimeType: snapshot.mimeType,
      size: 100,
      checksum: snapshot.id,
      status: "processing",
      importTaskId,
      createdAt: NOW,
      updatedAt: NOW,
    },
    {
      id: importTaskId,
      sessionId: snapshot.sessionId,
      attachmentId: snapshot.attachmentId,
      idempotencyKey: `key-${snapshot.id}`,
      status: "queued",
      progress: { phase: "queued", completedUnits: 0, totalUnits: 1 },
      retryable: false,
      createdAt: NOW,
      updatedAt: NOW,
    },
    `${snapshot.id}.md`,
  );
  store.claimResearchImportTask(importTaskId);
  await store.completeResearchImport(importTaskId, snapshot);
}

test("NodeContextChatService freezes preamble once per node and supports read_parent_rounds on focus nodes", async (t) => {
  const store = new MemoryStore();
  await store.init();
  t.after(() => store.close());

  const contextService = new NodeContextChatService(store);
  const research = new ResearchSessionService(store, {
    nodeContext: contextService,
    autoRunTasks: false,
    autoRunSubmittedTasks: false,
    provider: {
      provider: "test",
      model: "test-model",
      async resolveTaskRoute() {
        return { provider: "test", model: "test-model", thinkingEnabled: false };
      },
      async *generate() {
        throw new Error("legacy generate unused");
      },
      async *streamDirectChat() {
        yield "父节点回答：REST 通过资源 URI 和无状态 HTTP 方法交互。";
      },
    },
  });

  const session = await research.createSession("API 架构讨论", randomUUID());
  const turn = await research.submitMessageToNode(session.id, "什么是 REST？", randomUUID(), { webSearchMode: "off" });
  await research.processTask(turn.task.id);

  // Root node preamble is v3, deterministic, frozen by default, and supports diff-only preference refresh.
  const rootPreamble1 = await contextService.ensureNodePreamble(
    session.id,
    {
      ...DEFAULT_PERSONALIZATION,
      educationLevel: "大学本科",
      domains: ["产品与设计"],
      domainLevels: { math: "basic", "math.linear_algebra": "advanced" },
      style: "professional",
      detail: "concise",
    },
    { allowRefreshPersonalization: true },
  );
  assert.equal(rootPreamble1.version, 3);
  assert.match(rootPreamble1.renderedText, /大学本科/);
  assert.match(rootPreamble1.renderedText, /产品与设计/);
  const rootPreamble2 = await contextService.ensureNodePreamble(session.id, {
    ...DEFAULT_PERSONALIZATION,
    educationLevel: "硕士",
    domains: ["软件开发"],
    style: "friendly",
    detail: "detailed",
  });
  assert.deepEqual(rootPreamble2, rootPreamble1, "Frozen node preamble must not mutate without allowRefreshPersonalization");

  // Unchanged personalization with allowRefreshPersonalization returns existing record untouched (100% KV Cache).
  const rootPreambleSame = await contextService.ensureNodePreamble(
    session.id,
    {
      ...DEFAULT_PERSONALIZATION,
      educationLevel: "大学本科",
      domains: ["产品与设计"],
      domainLevels: { "math.linear_algebra": "advanced", math: "basic" },
      style: "professional",
      detail: "concise",
    },
    { allowRefreshPersonalization: true },
  );
  assert.deepEqual(rootPreambleSame, rootPreamble1);

  // Changed personalization with allowRefreshPersonalization rebuilds ONLY personalization & renderedText.
  const rootPreambleRefreshed = await contextService.ensureNodePreamble(
    session.id,
    {
      ...DEFAULT_PERSONALIZATION,
      educationLevel: "硕士",
      domains: ["软件开发"],
      style: "friendly",
      detail: "detailed",
    },
    { allowRefreshPersonalization: true },
  );
  assert.equal(rootPreambleRefreshed.version, 3);
  assert.equal(rootPreambleRefreshed.frozenAt, rootPreamble1.frozenAt);
  assert.deepEqual(rootPreambleRefreshed.brainCloudDirectory, rootPreamble1.brainCloudDirectory);
  assert.match(rootPreambleRefreshed.renderedText, /硕士/);
  assert.match(rootPreambleRefreshed.renderedText, /软件开发/);
  assert.doesNotMatch(rootPreambleRefreshed.renderedText, /产品与设计/);

  // Legacy v2 preamble in store is automatically ignored by getNodePreamble and rebuilt to v3.
  await store.saveSetting(`node_preamble:${session.id}`, JSON.stringify({ ...rootPreambleRefreshed, version: 2 }));
  assert.equal(contextService.getNodePreamble(session.id), undefined);
  const rebuilt = await contextService.ensureNodePreamble(session.id, {
    ...DEFAULT_PERSONALIZATION,
    educationLevel: "博士",
  });
  assert.equal(rebuilt.version, 3);
  assert.match(rebuilt.renderedText, /博士/);

  // Divergent child gets lightweight parent topic hint and ZERO parent full history.
  const divergent = await store.createExplicitResearchChildNode(
    {
      id: "div-child",
      sessionId: session.id,
      parentNodeId: session.id,
      nodeKind: "divergent",
      status: "active",
      createdAt: NOW,
      updatedAt: NOW,
    },
    randomUUID(),
  );
  const divPreamble = await contextService.ensureNodePreamble(divergent.node.id);
  assert.equal(divPreamble.nodeKind, "divergent");
  assert.equal(divPreamble.divergentHint?.parentNodeLabel, "API 架构讨论");
  assert.equal(divPreamble.parentRoundsDirectory, undefined);

  // Focus child can read parent rounds on demand via readParentRounds().
  const parentAnswerText = store.getResearchMessage(turn.outputMessage.id)!.content;
  const selStart = parentAnswerText.indexOf("无状态 HTTP 方法");
  assert.ok(selStart >= 0);
  const selection: ResearchSelectionRecord = {
    id: "sel-1",
    sessionId: session.id,
    nodeId: session.id,
    text: "无状态 HTTP 方法",
    status: "active",
    anchor: {
      kind: "message",
      messageId: turn.outputMessage.id,
      blockOrdinal: 0,
      startOffset: selStart,
      endOffset: selStart + "无状态 HTTP 方法".length,
      exact: "无状态 HTTP 方法",
    },
    createdAt: NOW,
    updatedAt: NOW,
  };
  await store.createResearchSelection(selection, randomUUID());
  const focus = await store.createExplicitResearchChildNode(
    {
      id: "focus-child",
      sessionId: session.id,
      parentNodeId: session.id,
      nodeKind: "focus",
      originSelectionId: selection.id,
      status: "active",
      createdAt: NOW,
      updatedAt: NOW,
    },
    randomUUID(),
  );
  const focusPreamble = await contextService.ensureNodePreamble(focus.node.id);
  assert.equal(focusPreamble.nodeKind, "focus");
  assert.equal(focusPreamble.focusOrigin?.kind, "chat");
  assert.equal(focusPreamble.focusOrigin?.selectedText, "无状态 HTTP 方法");
  assert.equal(focusPreamble.focusOrigin?.sourceQuestion, "什么是 REST？");

  const readResult = contextService.readParentRounds(focus.node.id, [1]);
  assert.equal(readResult.items.length, 1);
  assert.match(readResult.text, /什么是 REST/);
  assert.match(readResult.text, /无状态 HTTP 方法/);
});

test("resolveDocumentSelectionLocalContext preserves section heading, tableHeaders, and translated original block, and readDocumentSections fetches sibling sections", async (t) => {
  const store = new MemoryStore();
  await store.init();
  t.after(() => store.close());

  await store.createResearchSession(
    { id: "doc-session", title: "实验论文", status: "active", isFavorite: false, createdAt: NOW, updatedAt: NOW },
    randomUUID(),
  );
  await saveSnapshot(store, {
    id: "snap-orig",
    sessionId: "doc-session",
    attachmentId: "att-orig",
    mimeType: "text/markdown",
    title: "Paper.md",
    blocks: [
      { id: "b0", ordinal: 0, text: "# Chapter 1: Latency", structureKind: "heading", anchor: { kind: "text", startLine: 1, endLine: 1, exact: "# Chapter 1: Latency" } },
      { id: "b1h", ordinal: 1, text: "P99 Latency", structureKind: "table-cell", tableCell: { tableId: "t1", row: 0, column: 1, rowSpan: 1, colSpan: 1, rows: 2, columns: 2, header: true, state: "present" }, anchor: { kind: "text", startLine: 2, endLine: 2, exact: "P99 Latency" } },
      { id: "b1", ordinal: 2, text: "Clew achieves 12ms", structureKind: "table-cell", tableCell: { tableId: "t1", row: 1, column: 1, rowSpan: 1, colSpan: 1, rows: 2, columns: 2, header: false, state: "present" }, anchor: { kind: "text", startLine: 3, endLine: 3, exact: "Clew achieves 12ms" } },
      { id: "b2", ordinal: 3, text: "# Chapter 2: Caching", structureKind: "heading", anchor: { kind: "text", startLine: 5, endLine: 5, exact: "# Chapter 2: Caching" } },
      { id: "b3", ordinal: 4, text: "Static prefix caching saves 80% input cost.", structureKind: "paragraph", anchor: { kind: "text", startLine: 6, endLine: 6, exact: "Static prefix caching saves 80% input cost." } },
    ],
    createdAt: NOW,
  });
  await saveSnapshot(store, {
    id: "snap-zh",
    sessionId: "doc-session",
    attachmentId: "att-zh",
    mimeType: "text/markdown",
    title: "Paper.md",
    blocks: [
      { id: "b0", ordinal: 0, text: "# 第一章：延迟", structureKind: "heading", anchor: { kind: "text", startLine: 1, endLine: 1, exact: "# 第一章：延迟" } },
      { id: "b1h", ordinal: 1, text: "P99 延迟", structureKind: "table-cell", tableCell: { tableId: "t1", row: 0, column: 1, rowSpan: 1, colSpan: 1, rows: 2, columns: 2, header: true, state: "present" }, anchor: { kind: "text", startLine: 2, endLine: 2, exact: "P99 延迟" } },
      { id: "b1", ordinal: 2, text: "Clew 达到 12ms", structureKind: "table-cell", tableCell: { tableId: "t1", row: 1, column: 1, rowSpan: 1, colSpan: 1, rows: 2, columns: 2, header: false, state: "present" }, anchor: { kind: "text", startLine: 3, endLine: 3, exact: "Clew 达到 12ms" } },
      { id: "b2", ordinal: 3, text: "# 第二章：缓存", structureKind: "heading", anchor: { kind: "text", startLine: 5, endLine: 5, exact: "# 第二章：缓存" } },
      { id: "b3", ordinal: 4, text: "静态前缀缓存可节省 80% 输入成本。", structureKind: "paragraph", anchor: { kind: "text", startLine: 6, endLine: 6, exact: "静态前缀缓存可节省 80% 输入成本。" } },
    ],
    createdAt: NOW,
  });

  const doc: ResearchDocumentRecord = {
    id: "doc-1",
    sessionId: "doc-session",
    rootNodeId: "doc-session",
    attachmentId: "att-orig",
    importTaskId: "import-snap-orig",
    originalSnapshotId: "snap-orig",
    currentSnapshotId: "snap-zh",
    translationMode: "zh-CN",
    translationGeneration: 1,
    status: "ready",
    createdAt: NOW,
    updatedAt: NOW,
  };
  await store.createResearchDocument(doc);

  const sel: ResearchSelectionRecord = {
    id: "sel-doc",
    sessionId: "doc-session",
    nodeId: "doc-session",
    text: "12ms",
    status: "active",
    anchor: {
      kind: "snapshot",
      contentSnapshotId: "snap-zh",
      blockId: "b1",
      startOffset: 8,
      endOffset: 12,
      exact: "12ms",
    },
    createdAt: NOW,
    updatedAt: NOW,
  };
  await store.createResearchSelection(sel, randomUUID());

  const local = resolveDocumentSelectionLocalContext(store, sel, doc);
  assert.match(local.section ?? "", /第一章：延迟/);
  assert.ok(local.tableHeaders?.some((h) => h.includes("P99")));
  assert.ok(local.original?.includes("Clew achieves 12ms"));

  const contextService = new NodeContextChatService(store);
  await contextService.ensureNodePreamble("doc-session");
  const fetched = contextService.readDocumentSections("doc-session", ["第二章"]);
  assert.equal(fetched.items.length, 1);
  assert.match(fetched.text, /节省 80%/);
});

test("focus node parentRoundsDirectory truncates future ancestor turns after origin anchor and retains origin + recent 40 rounds chronologically", async (t) => {
  const store = new MemoryStore();
  await store.init();
  t.after(() => store.close());

  const contextService = new NodeContextChatService(store);
  const t0 = Date.parse("2026-10-01T00:00:00.000Z");
  const iso = (offsetMin: number) => new Date(t0 + offsetMin * 60_000).toISOString();

  await store.createResearchSession(
    { id: "root-anc", title: "新研究会话", status: "active", isFavorite: false, createdAt: iso(0), updatedAt: iso(0) },
    randomUUID(),
  );

  // Seed 30 rounds on root (minutes 1..30)
  let rootOriginMsgId = "";
  for (let i = 1; i <= 30; i += 1) {
    const uId = `root-u-${i}`;
    const aId = `root-a-${i}`;
    const ts = iso(i);
    await store.createResearchTurn(
      store.getResearchSession("root-anc")!,
      { id: uId, sessionId: "root-anc", nodeId: "root-anc", role: "user", content: `根问题 ${i}`, status: "completed", createdAt: ts, updatedAt: ts },
      { id: aId, sessionId: "root-anc", nodeId: "root-anc", role: "assistant", content: `根回答 ${i}`, status: "completed", createdAt: ts, updatedAt: ts },
      { id: `root-t-${i}`, sessionId: "root-anc", nodeId: "root-anc", inputMessageId: uId, outputMessageId: aId, idempotencyKey: randomUUID(), status: "completed", retryable: false, promptVersion: "test", createdAt: ts, updatedAt: ts },
    );
    if (i === 30) rootOriginMsgId = aId;
  }

  // Create mid child node at minute 30
  await store.createExplicitResearchChildNode(
    { id: "mid-node", sessionId: "root-anc", parentNodeId: "root-anc", nodeKind: "divergent", status: "active", createdAt: iso(30), updatedAt: iso(30) },
    randomUUID(),
  );
  // Seed 15 rounds on mid-node (minutes 31..45), plus 2 future rounds after anchor (minutes 50, 51)
  let originMsgId = "";
  for (let i = 1; i <= 17; i += 1) {
    const uId = `mid-u-${i}`;
    const aId = `mid-a-${i}`;
    const ts = iso(i <= 15 ? 30 + i : 35 + i);
    await store.createResearchTurnForNode(
      store.getResearchNode("mid-node")!,
      { id: uId, sessionId: "root-anc", nodeId: "mid-node", role: "user", content: `中层问题 ${i}`, status: "completed", createdAt: ts, updatedAt: ts },
      { id: aId, sessionId: "root-anc", nodeId: "mid-node", role: "assistant", content: `中层回答 ${i} ${"详".repeat(200)}`, status: "completed", createdAt: ts, updatedAt: ts },
      { id: `mid-t-${i}`, sessionId: "root-anc", nodeId: "mid-node", inputMessageId: uId, outputMessageId: aId, idempotencyKey: randomUUID(), status: "completed", retryable: false, promptVersion: "test", createdAt: ts, updatedAt: ts },
    );
    if (i === 15) originMsgId = aId;
  }

  // Future round on root added AFTER mid-node's origin (minute 60 > 45)
  await store.createResearchTurn(
    store.getResearchSession("root-anc")!,
    { id: "root-u-future", sessionId: "root-anc", nodeId: "root-anc", role: "user", content: "未来根问题", status: "completed", createdAt: iso(60), updatedAt: iso(60) },
    { id: "root-a-future", sessionId: "root-anc", nodeId: "root-anc", role: "assistant", content: "未来根回答", status: "completed", createdAt: iso(60), updatedAt: iso(60) },
    { id: "root-t-future", sessionId: "root-anc", nodeId: "root-anc", inputMessageId: "root-u-future", outputMessageId: "root-a-future", idempotencyKey: randomUUID(), status: "completed", retryable: false, promptVersion: "test", createdAt: iso(60), updatedAt: iso(60) },
  );
  assert.ok(rootOriginMsgId);

  const selection: ResearchSelectionRecord = {
    id: "sel-anchor",
    sessionId: "root-anc",
    nodeId: "mid-node",
    text: "中层回答 15",
    status: "active",
    anchor: { kind: "message", messageId: originMsgId, blockOrdinal: 0, startOffset: 0, endOffset: 7, exact: "中层回答 15" },
    createdAt: iso(45),
    updatedAt: iso(45),
  };
  await store.createResearchSelection(selection, randomUUID());
  await store.createExplicitResearchChildNode(
    { id: "leaf-focus", sessionId: "root-anc", parentNodeId: "mid-node", nodeKind: "focus", originSelectionId: selection.id, status: "active", createdAt: iso(46), updatedAt: iso(46) },
    randomUUID(),
  );

  const preamble = await contextService.ensureNodePreamble("leaf-focus");
  const dir = preamble.parentRoundsDirectory ?? [];
  assert.equal(dir.length, 40);
  // Future turns (mid 16, mid 17, root-future) MUST be excluded!
  assert.equal(dir.some((e) => e.messageId === "mid-a-16" || e.messageId === "mid-a-17" || e.messageId === "root-a-future"), false);
  // Oldest 5 root rounds (1..5) trimmed; keeps root 6..30 (25) + mid 1..15 (15) = 40 in ascending chronological order!
  assert.equal(dir[0]!.messageId, "root-a-6");
  assert.equal(dir[0]!.entry, 1);
  assert.equal(dir[39]!.messageId, originMsgId);
  assert.equal(dir[39]!.entry, 40);
  assert.equal(dir[39]!.isOriginRound, true);
  assert.deepEqual(dir.map((e) => e.entry), Array.from({ length: 40 }, (_, idx) => idx + 1));

  // readParentRounds enforces symmetric character limit & truncation notice
  const truncated = contextService.readParentRounds("leaf-focus", [38, 39, 40], 300);
  assert.ok(truncated.text.includes("…（父链轮次内容过长已截断）"));
  assert.ok(truncated.text.length <= 300);

  // Divergent child treats DEFAULT_RESEARCH_SESSION_TITLE ("新研究会话") as unnamed and falls back to first own user snippet
  await store.createExplicitResearchChildNode(
    { id: "div-from-default-root", sessionId: "root-anc", parentNodeId: "root-anc", nodeKind: "divergent", status: "active", createdAt: iso(61), updatedAt: iso(61) },
    randomUUID(),
  );
  const divDefaultPreamble = await contextService.ensureNodePreamble("div-from-default-root");
  assert.equal(divDefaultPreamble.divergentHint?.parentNodeLabel, "根问题 1");
});

test("read_document_sections scales character limit dynamically by model context window without changing static tool schemas", async (t) => {
  const store = new MemoryStore();
  await store.init();
  t.after(() => store.close());

  const contextService = new NodeContextChatService(store);
  const longSection = "段落内容。".repeat(4_000); // 20,000 chars
  await store.createResearchSession(
    { id: "dyn-doc-sess", title: "动态预算", status: "active", isFavorite: false, createdAt: NOW, updatedAt: NOW },
    randomUUID(),
  );
  await saveSnapshot(store, {
    id: "snap-dyn",
    sessionId: "dyn-doc-sess",
    attachmentId: "att-dyn",
    mimeType: "text/markdown",
    title: "Long.md",
    blocks: [
      { id: "h1", ordinal: 0, text: "# 第一章 长章节", structureKind: "heading", anchor: { kind: "text", startLine: 1, endLine: 1, exact: "# 第一章 长章节" } },
      { id: "p1", ordinal: 1, text: longSection, structureKind: "paragraph", anchor: { kind: "text", startLine: 2, endLine: 2, exact: longSection } },
    ],
    createdAt: NOW,
  });
  await store.createResearchDocument({
    id: "doc-dyn",
    sessionId: "dyn-doc-sess",
    rootNodeId: "dyn-doc-sess",
    attachmentId: "att-dyn",
    importTaskId: "import-snap-dyn",
    originalSnapshotId: "snap-dyn",
    currentSnapshotId: "snap-dyn",
    translationMode: "none",
    translationGeneration: 0,
    status: "ready",
    createdAt: NOW,
    updatedAt: NOW,
  });

  await contextService.ensureNodePreamble("dyn-doc-sess");
  assert.ok(contextService.readDocumentSections("dyn-doc-sess", ["1"]).text.length < 8_200);
  assert.ok(contextService.readDocumentSections("dyn-doc-sess", ["1"], 24_000).text.length > 19_000);

  const { DirectChatToolExecutor } = await import("@clew/api");
  const makeExecutor = (provider: string, model: string) => new DirectChatToolExecutor({
    nodeId: "dyn-doc-sess",
    task: {
      id: "task-1",
      sessionId: "dyn-doc-sess",
      nodeId: "dyn-doc-sess",
      inputMessageId: "u1",
      outputMessageId: "a1",
      idempotencyKey: "k1",
      status: "streaming",
      retryable: false,
      promptVersion: "v1",
      createdAt: NOW,
      updatedAt: NOW,
      executionIntent: {
        schemaVersion: 1,
        frozenAt: NOW,
        taskMode: "chat",
        model: {
          purpose: "chat",
          configurationSource: "default_connection",
          configurationVersion: 1,
          provider,
          model,
          apiMode: "openai_chat_completions",
        },
        webSearch: { mode: "off", requestedBackend: "disabled", fallbackPolicy: "disabled", availableAtSubmission: false },
        thinking: { requested: false, applied: false },
      },
    },
    timeContext: { frozenAt: NOW, timeZone: "UTC", date: "2026-10-01", dateTime: "2026-10-01 00:00:00" },
    provider: { provider, model },
    nodeContext: contextService,
    webSearchMode: "off",
  });

  const controller = new AbortController();
  const conservative = await makeExecutor("custom", "unknown-proxy-model").execute("read_document_sections", { sections: ["1"] }, controller.signal);
  const window128k = await makeExecutor("deepseek", "deepseek-v4-pro").execute("read_document_sections", { sections: ["1"] }, controller.signal);
  const window200k = await makeExecutor("openai", "gpt-5.2").execute("read_document_sections", { sections: ["1"] }, controller.signal);

  assert.ok(conservative.toolOutputText.length < 8_200);
  assert.ok(window128k.toolOutputText.length > 15_500 && window128k.toolOutputText.length < 16_200);
  assert.ok(window200k.toolOutputText.length > 19_500);
});
