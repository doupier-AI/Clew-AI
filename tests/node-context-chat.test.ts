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

  // Create mid focus child node anchored on root round 30 at minute 30
  const rootSel: ResearchSelectionRecord = {
    id: "sel-root-30",
    sessionId: "root-anc",
    nodeId: "root-anc",
    text: "根回答 30",
    status: "active",
    anchor: { kind: "message", messageId: rootOriginMsgId, blockOrdinal: 0, startOffset: 0, endOffset: 6, exact: "根回答 30" },
    createdAt: iso(30),
    updatedAt: iso(30),
  };
  await store.createResearchSelection(rootSel, randomUUID());
  await store.createExplicitResearchChildNode(
    { id: "mid-node", sessionId: "root-anc", parentNodeId: "root-anc", nodeKind: "focus", originSelectionId: rootSel.id, status: "active", createdAt: iso(30), updatedAt: iso(30) },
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
    contextReader: {
      readParentRounds: (entries, maxChars) => contextService.readParentRounds("dyn-doc-sess", entries, maxChars),
      readDocumentSections: (sections, maxChars) => contextService.readDocumentSections("dyn-doc-sess", sections, maxChars),
    },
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

test("buildPreviewToolContext enforces 4-node-kind isolation (divergent stop, fork no live mother leak, unfrozen focus index cutoff, doc focus empty ancestors)", async (t) => {
  const store = new MemoryStore();
  await store.init();
  t.after(() => store.close());

  const contextService = new NodeContextChatService(store);
  const t0 = Date.parse("2026-10-02T00:00:00.000Z");
  const iso = (offsetMin: number) => new Date(t0 + offsetMin * 60_000).toISOString();

  await store.createResearchSession(
    { id: "iso-sess", title: "节点隔离验证", status: "active", isFavorite: false, createdAt: iso(0), updatedAt: iso(0) },
    randomUUID(),
  );
  const seedTurn = async (nodeId: string, uId: string, aId: string, question: string, answer: string, ts: string, status: "completed" | "stopped" | "streaming" = "completed") => {
    const node = store.getResearchNode(nodeId)!;
    await store.createResearchTurnForNode(
      node,
      { id: uId, sessionId: "iso-sess", nodeId, role: "user", content: question, status: "completed", createdAt: ts, updatedAt: ts },
      { id: aId, sessionId: "iso-sess", nodeId, role: "assistant", content: answer, status, createdAt: ts, updatedAt: ts },
      { id: `task-${aId}`, sessionId: "iso-sess", nodeId, inputMessageId: uId, outputMessageId: aId, idempotencyKey: randomUUID(), status: status === "streaming" ? "streaming" : status, retryable: false, promptVersion: "test", createdAt: ts, updatedAt: ts },
    );
  };

  // Root turns: r1 (minute 1), r2 (minute 2), plus r3 added later with SKEWED earlier timestamp (minute 0.5)
  await seedTurn("iso-sess", "ru1", "ra1", "介绍 poteto", "第一轮：Lauren Tan (@poteto) 是前 React Core 成员。", iso(1));
  await seedTurn("iso-sess", "ru2", "ra2", "谈谈架构护栏", "第二轮：你上一轮听到 poteto 讲的规则很关键。", iso(2));

  // 1) root -> divergent -> focus: divergent collects own rounds and STOPS before root
  await store.createExplicitResearchChildNode(
    { id: "div-node", sessionId: "iso-sess", parentNodeId: "iso-sess", nodeKind: "divergent", status: "active", createdAt: iso(3), updatedAt: iso(3) },
    randomUUID(),
  );
  await seedTurn("div-node", "du1", "da1", "发散轮 1", "发散内容 A", iso(4));
  await seedTurn("div-node", "du2", "da2", "发散轮 2", "发散内容 B", iso(5));

  const divOwnCtx = contextService.buildPreviewToolContext({ kind: "message", nodeId: "div-node", messageId: "da2", selectedText: "发散内容" });
  assert.ok(divOwnCtx?.parentRoundsDirectoryText);
  assert.doesNotMatch(divOwnCtx.parentRoundsDirectoryText, /介绍 poteto/);
  assert.match(divOwnCtx.parentRoundsDirectoryText, /发散轮 1/);
  assert.match(divOwnCtx.parentRoundsDirectoryText, /发散轮 2/);
  // Must NOT persist node_preamble
  assert.equal(contextService.getNodePreamble("div-node"), undefined);

  const divSel: ResearchSelectionRecord = {
    id: "sel-div-2",
    sessionId: "iso-sess",
    nodeId: "div-node",
    text: "发散内容 B",
    status: "active",
    anchor: { kind: "message", messageId: "da2", blockOrdinal: 0, startOffset: 0, endOffset: 6, exact: "发散内容 B" },
    createdAt: iso(5),
    updatedAt: iso(5),
  };
  await store.createResearchSelection(divSel, randomUUID());
  await store.createExplicitResearchChildNode(
    { id: "div-focus", sessionId: "iso-sess", parentNodeId: "div-node", nodeKind: "focus", originSelectionId: divSel.id, status: "active", createdAt: iso(6), updatedAt: iso(6) },
    randomUUID(),
  );
  await seedTurn("div-focus", "dfu1", "dfa1", "发散焦点问题", "发散焦点回答", iso(7));

  const divFocusCtx = contextService.buildPreviewToolContext({ kind: "message", nodeId: "div-focus", messageId: "dfa1" });
  assert.ok(divFocusCtx?.parentRoundsDirectoryText);
  assert.match(divFocusCtx.parentRoundsDirectoryText, /发散轮 1/);
  assert.match(divFocusCtx.parentRoundsDirectoryText, /发散轮 2/);
  assert.match(divFocusCtx.parentRoundsDirectoryText, /发散焦点问题/);
  assert.doesNotMatch(divFocusCtx.parentRoundsDirectoryText, /介绍 poteto/, "divergent ancestor must halt traversal before root");

  const divFocusPreamble = await contextService.ensureNodePreamble("div-focus");
  assert.deepEqual(divFocusPreamble.parentRoundsDirectory?.map((e) => e.messageId), ["da1", "da2"]);

  // 2) Unfrozen multi-layer focus: root -> mid-focus (anchored at ra1) -> leaf-focus, plus skewed-timestamp post-anchor root round ra3
  const rootSel1: ResearchSelectionRecord = {
    id: "sel-root-1",
    sessionId: "iso-sess",
    nodeId: "iso-sess",
    text: "Lauren Tan",
    status: "active",
    anchor: { kind: "message", messageId: "ra1", blockOrdinal: 0, startOffset: 4, endOffset: 14, exact: "Lauren Tan" },
    createdAt: iso(2),
    updatedAt: iso(2),
  };
  await store.createResearchSelection(rootSel1, randomUUID());
  await store.createExplicitResearchChildNode(
    { id: "mid-focus", sessionId: "iso-sess", parentNodeId: "iso-sess", nodeKind: "focus", originSelectionId: rootSel1.id, status: "active", createdAt: iso(8), updatedAt: iso(8) },
    randomUUID(),
  );
  await seedTurn("mid-focus", "mfu1", "mfa1", "中层焦点 1", "中层焦点回答 1", iso(9));
  // Post-anchor turn on root whose timestamp (iso(3)) is EARLIER than leaf-focus anchor mfa1 (iso(9)) —
  // cross-layer timestamp cutoff would leak it, while deterministic per-hop originIndex excludes it!
  await seedTurn("iso-sess", "ru3-mid-ts", "ra3-mid-ts", "父节点分叉后早期时间戳轮", "绝不应被中层焦点读到", iso(3));

  const midFocusSel: ResearchSelectionRecord = {
    id: "sel-mid-1",
    sessionId: "iso-sess",
    nodeId: "mid-focus",
    text: "中层焦点回答 1",
    status: "active",
    anchor: { kind: "message", messageId: "mfa1", blockOrdinal: 0, startOffset: 0, endOffset: 8, exact: "中层焦点回答 1" },
    createdAt: iso(9),
    updatedAt: iso(9),
  };
  await store.createResearchSelection(midFocusSel, randomUUID());
  await store.createExplicitResearchChildNode(
    { id: "leaf-focus-unfrozen", sessionId: "iso-sess", parentNodeId: "mid-focus", nodeKind: "focus", originSelectionId: midFocusSel.id, status: "active", createdAt: iso(10), updatedAt: iso(10) },
    randomUUID(),
  );
  await seedTurn("leaf-focus-unfrozen", "lfu1", "lfa1", "叶子焦点 1", "叶子焦点回答 1", iso(11));

  const leafUnfrozenCtx = contextService.buildPreviewToolContext({ kind: "message", nodeId: "leaf-focus-unfrozen", messageId: "lfa1" });
  assert.ok(leafUnfrozenCtx?.parentRoundsDirectoryText);
  assert.match(leafUnfrozenCtx.parentRoundsDirectoryText, /介绍 poteto/);
  assert.match(leafUnfrozenCtx.parentRoundsDirectoryText, /中层焦点 1/);
  assert.match(leafUnfrozenCtx.parentRoundsDirectoryText, /叶子焦点 1/);
  assert.doesNotMatch(leafUnfrozenCtx.parentRoundsDirectoryText, /谈谈架构护栏/, "post-anchor root turn ra2 excluded");
  assert.doesNotMatch(leafUnfrozenCtx.parentRoundsDirectoryText, /父节点分叉后早期时间戳轮/, "post-anchor root turn earlier than leaf timestamp excluded by per-hop index");

  // 3) Root -> Focus1 (mid-focus) -> Fork (unfrozen!) -> Focus2: Fork inherits mfa1 via isInheritedPrefix, mid-focus later adds mfa2; Fork & Focus2 MUST NOT leak mfa2!
  await store.createExplicitResearchChildNode(
    {
      id: "fork-node",
      sessionId: "iso-sess",
      parentNodeId: "mid-focus",
      nodeKind: "fork",
      forkOrigin: {
        sourceNodeId: "mid-focus",
        sourceMessageId: "mfa1",
        sourceBodyVersionId: "v1",
        sourceNodeLabel: "中层焦点",
        forkedTurnCount: 1,
        forkedAt: iso(12),
      },
      status: "active",
      createdAt: iso(12),
      updatedAt: iso(12),
    },
    randomUUID(),
  );
  // Materialize inherited prefix on fork-node + fork's own turn
  await store.createResearchTurnForNode(
    store.getResearchNode("fork-node")!,
    { id: "fork-inh-u1", sessionId: "iso-sess", nodeId: "fork-node", role: "user", content: "中层焦点 1", status: "completed", isInheritedPrefix: true, inheritedFrom: { nodeId: "mid-focus", messageId: "mfu1" }, createdAt: iso(9), updatedAt: iso(9) },
    { id: "fork-inh-a1", sessionId: "iso-sess", nodeId: "fork-node", role: "assistant", content: "中层焦点回答 1", status: "completed", isInheritedPrefix: true, inheritedFrom: { nodeId: "mid-focus", messageId: "mfa1" }, createdAt: iso(9), updatedAt: iso(9) },
    { id: "task-fork-inh", sessionId: "iso-sess", nodeId: "fork-node", inputMessageId: "fork-inh-u1", outputMessageId: "fork-inh-a1", idempotencyKey: randomUUID(), status: "completed", retryable: false, promptVersion: "test", createdAt: iso(9), updatedAt: iso(9) },
  );
  // Mother node (mid-focus) adds a live post-fork round mfa2
  await seedTurn("mid-focus", "mfu2", "mfa2", "母节点分叉后新轮", "绝不能泄漏到 fork", iso(13));
  // Fork adds its own turn
  await seedTurn("fork-node", "fu1", "fa1", "分支自己的问题", "分支自己的回答", iso(14));

  const forkCtx = contextService.buildPreviewToolContext({ kind: "message", nodeId: "fork-node", messageId: "fa1" });
  assert.ok(forkCtx?.parentRoundsDirectoryText);
  assert.match(forkCtx.parentRoundsDirectoryText, /介绍 poteto/, "unfrozen fork falls back to upper ancestors above mother node");
  assert.match(forkCtx.parentRoundsDirectoryText, /中层焦点 1/);
  assert.match(forkCtx.parentRoundsDirectoryText, /分支自己的问题/);
  assert.doesNotMatch(forkCtx.parentRoundsDirectoryText, /母节点分叉后新轮/, "fork MUST NEVER scan mother node live messages");
  const forkReadAll = forkCtx.readParentRounds([1, 2, 3]);
  assert.equal(forkReadAll.items.length, 3);
  assert.deepEqual(forkReadAll.items.map((item) => item.entry), [1, 2, 3]);

  // 4) Document-origin focus node: ancestors empty (zero chat turns leaked from root), snapshot bound
  await saveSnapshot(store, {
    id: "iso-doc-snap",
    sessionId: "iso-sess",
    attachmentId: "iso-att",
    mimeType: "text/markdown",
    title: "Spec <v1>\nGuide",
    blocks: [
      { id: "db0", ordinal: 0, text: "# Sec <1>", structureKind: "heading", anchor: { kind: "text", startLine: 1, endLine: 1, exact: "# Sec <1>" } },
      { id: "db1", ordinal: 1, text: "AlphaMetric is defined as 42.", structureKind: "paragraph", anchor: { kind: "text", startLine: 2, endLine: 2, exact: "AlphaMetric is defined as 42." } },
    ],
    createdAt: iso(15),
  });
  const docSel: ResearchSelectionRecord = {
    id: "sel-doc-iso",
    sessionId: "iso-sess",
    nodeId: "iso-sess",
    text: "AlphaMetric",
    status: "active",
    anchor: { kind: "snapshot", contentSnapshotId: "iso-doc-snap", blockId: "db1", startOffset: 0, endOffset: 11, exact: "AlphaMetric" },
    createdAt: iso(15),
    updatedAt: iso(15),
  };
  await store.createResearchSelection(docSel, randomUUID());
  await store.createExplicitResearchChildNode(
    { id: "doc-focus", sessionId: "iso-sess", parentNodeId: "iso-sess", nodeKind: "focus", originSelectionId: docSel.id, status: "active", createdAt: iso(16), updatedAt: iso(16) },
    randomUUID(),
  );
  await seedTurn("doc-focus", "docfu1", "docfa1", "文档焦点 <首轮>", "文档焦点回答", iso(17));
  const docFocusCtx = contextService.buildPreviewToolContext({ kind: "message", nodeId: "doc-focus", messageId: "docfa1" });
  assert.ok(docFocusCtx?.parentRoundsDirectoryText);
  assert.doesNotMatch(docFocusCtx.parentRoundsDirectoryText, /介绍 poteto/, "document-origin focus must not inherit root chat rounds");
  // XML/newline escaping in both round title and document/section titles
  assert.match(docFocusCtx.parentRoundsDirectoryText, /&lt;首轮&gt;/);
  assert.ok(docFocusCtx.documentDirectoryText);
  assert.match(docFocusCtx.documentDirectoryText, /Spec &lt;v1&gt; Guide/);
  assert.match(docFocusCtx.documentDirectoryText, /Sec &lt;1&gt;/);
  assert.equal(docFocusCtx.documentDirectoryText.includes("<v1>"), false);

  // 5) Eligible states & fail-closed: stopped non-empty included, streaming origin excluded, missing messageId -> undefined
  await seedTurn("iso-sess", "ru-stop", "ra-stop", "已停止问题", "已停止但有有效正文", iso(18), "stopped");
  await seedTurn("iso-sess", "ru-stream", "ra-stream", "流式问题", "流式部分内容", iso(19), "streaming");
  const streamCtx = contextService.buildPreviewToolContext({ kind: "message", nodeId: "iso-sess", messageId: "ra-stream" });
  assert.ok(streamCtx?.parentRoundsDirectoryText);
  assert.match(streamCtx.parentRoundsDirectoryText, /已停止问题/, "stopped non-empty round is eligible");
  assert.doesNotMatch(streamCtx.parentRoundsDirectoryText, /流式问题/, "streaming origin round is excluded");
  assert.equal(contextService.buildPreviewToolContext({ kind: "message", nodeId: "iso-sess", messageId: "non-existent" }), undefined);
});

test("buildPreviewToolContext enforces priorMentions specificity, word boundaries, TOCTOU guards, and shared cross-call read budget", async (t) => {
  const store = new MemoryStore();
  await store.init();
  t.after(() => store.close());

  const contextService = new NodeContextChatService(store);
  const t0 = Date.parse("2026-10-03T00:00:00.000Z");
  const iso = (offsetMin: number) => new Date(t0 + offsetMin * 60_000).toISOString();

  await store.createResearchSession(
    { id: "pm-sess", title: "命中坐标与预算", status: "active", isFavorite: false, createdAt: iso(0), updatedAt: iso(0) },
    randomUUID(),
  );
  const seed = async (i: number, q: string, a: string) => {
    await store.createResearchTurn(
      store.getResearchSession("pm-sess")!,
      { id: `pm-u-${i}`, sessionId: "pm-sess", nodeId: "pm-sess", role: "user", content: q, status: "completed", createdAt: iso(i), updatedAt: iso(i) },
      { id: `pm-a-${i}`, sessionId: "pm-sess", nodeId: "pm-sess", role: "assistant", content: a, status: "completed", createdAt: iso(i), updatedAt: iso(i) },
      { id: `pm-t-${i}`, sessionId: "pm-sess", nodeId: "pm-sess", inputMessageId: `pm-u-${i}`, outputMessageId: `pm-a-${i}`, idempotencyKey: randomUUID(), status: "completed", retryable: false, promptVersion: "test", createdAt: iso(i), updatedAt: iso(i) },
    );
  };

  await seed(1, "谁是 @poteto？", `Lauren Tan (@poteto) 分享了 React 工程护栏。${"甲".repeat(300)}`);
  await seed(2, "聊聊 potetoes 菜谱", `这里只出现 potetoes 和 mypoteto，且包含高频词 React。${"乙".repeat(300)}`);
  await seed(3, "React 架构", "第三轮提到了 React 和拉格朗日乘子。");
  await seed(4, "React 状态", "第四轮继续聊 React 与 2026。");
  await seed(5, "React 性能", "第五轮继续聊 React。");
  await seed(6, "回顾", "你前面听到 Poteto 和 React、拉格朗日乘子、AI、2026。");

  // 1) ASCII case-insensitive word-boundary: matches round 1 (@poteto), skips round 2 (potetoes/mypoteto) and origin round 6 (Poteto)
  const potetoCtx = contextService.buildPreviewToolContext(
    { kind: "message", nodeId: "pm-sess", messageId: "pm-a-6", selectedText: "poteto" },
    { maxTotalReadChars: 420 },
  );
  assert.deepEqual(potetoCtx?.priorMentions, { rounds: [1] });

  // 2) >3 hits omitted ("React" appears in rounds 1, 2, 3, 4, 5 -> 5 hits > 3)
  const highFreqCtx = contextService.buildPreviewToolContext({ kind: "message", nodeId: "pm-sess", messageId: "pm-a-6", selectedText: "React" });
  assert.equal(highFreqCtx?.priorMentions, undefined);

  // 3) CJK >= 2 matches, short tokens ("AI", "龙") and pure digits ("2026") omitted
  const cjkCtx = contextService.buildPreviewToolContext({ kind: "message", nodeId: "pm-sess", messageId: "pm-a-6", selectedText: "拉格朗日" });
  assert.deepEqual(cjkCtx?.priorMentions, { rounds: [3] });
  assert.equal(contextService.buildPreviewToolContext({ kind: "message", nodeId: "pm-sess", messageId: "pm-a-6", selectedText: "AI" })?.priorMentions, undefined);
  assert.equal(contextService.buildPreviewToolContext({ kind: "message", nodeId: "pm-sess", messageId: "pm-a-6", selectedText: "2026" })?.priorMentions, undefined);
  assert.equal(contextService.buildPreviewToolContext({ kind: "message", nodeId: "pm-sess", messageId: "pm-a-6", selectedText: "龙" })?.priorMentions, undefined);

  // 4) Shared cross-call total read budget (420 chars total): first read consumes ~370+, second read hits total budget ceiling
  const firstRead = potetoCtx!.readParentRounds([1], 8_000);
  assert.equal(firstRead.items.length, 1);
  assert.match(firstRead.text, /Lauren Tan/);
  const secondRead = potetoCtx!.readParentRounds([2], 8_000);
  assert.equal(secondRead.items.length, 0);
  assert.match(secondRead.text, /累计读取原文已达字符上限/);

  // 5) Document anchor priorMentions excludes currentBlockOrdinal section & TOCTOU blocks reads once session is trashed
  await saveSnapshot(store, {
    id: "pm-doc-snap",
    sessionId: "pm-sess",
    attachmentId: "pm-att",
    mimeType: "text/markdown",
    title: "Metrics.md",
    blocks: [
      { id: "d0", ordinal: 0, text: "# 第一章 概述", structureKind: "heading", anchor: { kind: "text", startLine: 1, endLine: 1, exact: "# 第一章 概述" } },
      { id: "d1", ordinal: 1, text: "导言部分无特殊定义。", structureKind: "paragraph", anchor: { kind: "text", startLine: 2, endLine: 2, exact: "导言部分无特殊定义。" } },
      { id: "d2", ordinal: 2, text: "# 第二章 定义", structureKind: "heading", anchor: { kind: "text", startLine: 3, endLine: 3, exact: "# 第二章 定义" } },
      { id: "d3", ordinal: 3, text: "核心指标 ZetaScore 定义为吞吐与延迟之比。", structureKind: "paragraph", anchor: { kind: "text", startLine: 4, endLine: 4, exact: "核心指标 ZetaScore 定义为吞吐与延迟之比。" } },
      { id: "d4", ordinal: 4, text: "# 第三章 结论", structureKind: "heading", anchor: { kind: "text", startLine: 5, endLine: 5, exact: "# 第三章 结论" } },
      { id: "d5", ordinal: 5, text: "前文提到的 ZetaScore 表现稳定。", structureKind: "paragraph", anchor: { kind: "text", startLine: 6, endLine: 6, exact: "前文提到的 ZetaScore 表现稳定。" } },
    ],
    createdAt: iso(7),
  });
  await store.createResearchDocument({
    id: "pm-doc",
    sessionId: "pm-sess",
    rootNodeId: "pm-sess",
    attachmentId: "pm-att",
    importTaskId: "import-pm-doc-snap",
    originalSnapshotId: "pm-doc-snap",
    currentSnapshotId: "pm-doc-snap",
    translationMode: "none",
    translationGeneration: 0,
    status: "ready",
    createdAt: iso(7),
    updatedAt: iso(7),
  });

  const docCtx = contextService.buildPreviewToolContext({
    kind: "document",
    documentId: "pm-doc",
    snapshotId: "pm-doc-snap",
    selectedText: "ZetaScore",
    currentBlockOrdinal: 5,
  });
  assert.deepEqual(docCtx?.priorMentions, { sections: ["2"] });
  assert.equal(docCtx?.readParentRounds([1]).items.length, 0);
  const secRead = docCtx!.readDocumentSections(["2"]);
  assert.equal(secRead.items.length, 1);
  assert.match(secRead.text, /吞吐与延迟之比/);

  // TOCTOU: trash session after context creation -> subsequent reads fail closed
  await store.trashResearchSession("pm-sess", iso(8));
  const blockedRoundRead = highFreqCtx!.readParentRounds([1]);
  assert.equal(blockedRoundRead.items.length, 0);
  assert.match(blockedRoundRead.text, /当前会话已不可用/);
  const blockedDocRead = docCtx!.readDocumentSections(["2"]);
  assert.equal(blockedDocRead.items.length, 0);
  assert.match(blockedDocRead.text, /当前会话已不可用/);
});
