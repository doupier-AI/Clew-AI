import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import {
  CaptureService,
  createApiServer,
  DocumentReadingService,
  documentTranslationExactLiterals,
  documentTranslationHasExactLiteral,
  documentTranslationRelevantGlossary,
  LATEST_SCHEMA_VERSION,
  LocalAuth,
  MemoryStore,
  NodeContextChatService,
  ResearchImportService,
  ResearchLaterService,
  ResearchSelectionService,
  ResearchSessionService,
  ResearchTermPreviewNotFoundError,
  ResearchValidationError,
  SqliteStore,
  type DocumentReadingProvider,
  type ResearchGenerationProvider,
} from "@clew/api";
import { DEFAULT_PERSONALIZATION, researchBodyVersionId, researchMessageMaterialReferences, type ResearchDocumentTranslationTaskRecord } from "@clew/capture-contracts";
import { ModelProviderHttpError } from "@clew/model-gateway";
import { validateDocumentMarkers } from "../apps/api/dist/document-reading.js";
import { normalizeMineruDocument } from "../apps/api/dist/document-assets.js";
import { listenOnFetchSafePort } from "./test-http-server.js";

test("document markers locate names and aliases at saved block positions without marking headings, links or code", () => {
  const snapshot: any = { id: "translated-body", blocks: [
    { id: "heading", ordinal: 0, text: "Transformer", structureKind: "heading", anchor: { kind: "pdf" } },
    { id: "body", ordinal: 1, text: "Transformer 与 Transformer。\r\n\r\n简称 TF。 [Transformer](https://example.com) `Transformer`", structureKind: "paragraph", anchor: { kind: "pdf" } },
    { id: "cell", ordinal: 2, text: "Transformer 的值", structureKind: "table-cell", anchor: { kind: "pdf" } },
  ] };
  const markers = validateDocumentMarkers(snapshot, JSON.stringify({ format: "names", focus: "open", entities: [{ name: "Transformer", aliases: ["TF"] }] }));
  assert.deepEqual(markers.map(marker => [marker.location?.contentId, marker.text]), [["body", "Transformer"], ["body", "Transformer"], ["body", "TF"], ["cell", "Transformer"]]);
  for (const marker of markers) {
    const block = snapshot.blocks.find((block: any) => block.id === marker.location?.contentId);
    assert.equal(block.text.slice(marker.startOffset, marker.endOffset), marker.text);
    assert.equal(marker.location?.bodyVersionId, snapshot.id);
  }
  assert.deepEqual(validateDocumentMarkers(snapshot, JSON.stringify({ format: "names", entities: [{ name: "Transformer", subject: true }] })), []);
  assert.deepEqual(validateDocumentMarkers(snapshot, JSON.stringify({ format: "names", entities: [{ name: "Transformer" }] }), { concept: false, insight: true }), []);
});

test("translation exposes every exact numeric literal to the model without changing its spelling", () => {
  assert.deepEqual(documentTranslationExactLiterals("WMT 2014 has 4.5 million, 36M, 32000 and 4.5 again."),
    ["2014", "4.5", "36", "32000"]);
  assert.equal(documentTranslationHasExactLiteral("引用 [35, 2, 5]", "35"), true);
  assert.equal(documentTranslationHasExactLiteral("规模为 3600 万", "36"), false);
  assert.equal(documentTranslationHasExactLiteral("比例为 4.50", "4.5"), false);
  assert.deepEqual(documentTranslationRelevantGlossary([
    { source: "attention", translation: "注意力" },
    { source: "training", translation: "训练" },
    { source: "unrelated", translation: "无关" },
  ], { text: "Attention layer" }, { text: "Introduction" }, { text: "Training regime" }), [
    { source: "attention", translation: "注意力" },
    { source: "training", translation: "训练" },
  ]);
});

async function waitFor<T>(read: () => T | undefined, ready: (value: T) => boolean): Promise<T> {
  for (let index = 0; index < 200; index++) {
    const value = read();
    if (value !== undefined && ready(value)) return value;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error("Timed out waiting for document task");
}

type ExplanationCall = { question: string; paragraph: string; start: number; end: number; original?: string; system: string };

async function harness(provider: DocumentReadingProvider, explanations: ExplanationCall[] = []) {
  const root = await mkdtemp(join(tmpdir(), "clew-document-reading-"));
  const store = new MemoryStore();
  await store.init();
  const research = new ResearchSessionService(store, { autoRunTasks: false, autoRunSubmittedTasks: false,
    nodeContext: new NodeContextChatService(store),
    provider: { provider: "mock", model: "chat", async *generate() { throw new Error("Unexpected legacy generation"); },
      async *streamDirectChat(input) {
        const raw = input.messages.at(-1)!.content;
        const attachIdx = raw.indexOf("\n\n<attachment");
        const question = (attachIdx >= 0 ? raw.slice(0, attachIdx) : raw.replace(/\n\n\[提交时间：[^\]]+\]$/, "")).trim();
        const match = raw.match(/<attachment title="[^"]+">\n([\s\S]*?)\n<\/attachment>/);
        const payload = match ? JSON.parse(match[1]!) : {};
        explanations.push({ ...payload, question, system: input.system });
        yield `回答：${question}`;
      } },
    fixedMaterialSnapshotId: node => node.id === node.sessionId ? store.getResearchDocumentBySession(node.sessionId)?.originalSnapshotId : undefined,
    savedDocumentSnapshotEligible: (snapshot, sessionId) => Boolean(snapshot.documentVersion
      && store.getResearchDocument(snapshot.documentVersion.documentId)?.sessionId === sessionId) });
  const imports = new ResearchImportService(store, root, { autoRunTasks: false, autoRunSubmittedTasks: false });
  const documents = new DocumentReadingService(store, research, imports, {
    provider, autoRunTasks: false, autoRunSubmittedTasks: false,
    markerModelRoute: () => ({ purpose: "auxiliary", configurationSource: "injected_provider", configurationVersion: 1,
      provider: "mock", model: "extract", apiMode: "openai_chat_completions" }),
  });
  return { root, store, research, imports, documents, selections: new ResearchSelectionService(store), async close() {
    await documents.shutdown(); await imports.shutdown(); await research.shutdown(); store.close(); await rm(root, { recursive: true, force: true });
  } };
}

function provider(options: { prefix?: () => string } = {}): DocumentReadingProvider {
  return {
    async translate(input) {
      const prefix = options.prefix?.() ?? "译：";
      return { text: `${prefix}${input.block.text}`, glossary: [{ source: "model", translation: "模型" }] };
    },
    async extractMarkers() { return JSON.stringify({ entities: [] }); },
  };
}

test("document reading keeps the parsed original as the formal body when translation is off", async () => {
  const h = await harness(provider());
  try {
    const created = await h.documents.create({ fileName: "paper.txt", mimeType: "text/plain",
      bytes: new TextEncoder().encode("alpha\n\nbeta"), translationMode: "none", idempotencyKey: "doc-none" });
    await h.imports.processTask(created.document.importTaskId);
    const attachment = h.store.getResearchAttachment(created.document.attachmentId)!;
    const original = h.store.getResearchContentSnapshot(attachment.contentSnapshotId!)!;
    await h.documents.handleImportCompleted(original);
    const view = h.documents.getView(created.document.id);
    assert.equal(view.document.originalSnapshotId, original.id);
    assert.equal(view.document.currentSnapshotId, original.id);
    assert.equal(view.currentContent?.blocks.map(block => block.text).join("|"), "alpha|beta");
    assert.equal(h.store.listResearchMessages(created.document.sessionId).length, 0);
  } finally { await h.close(); }
});

test("the first real root question binds the original document once while child nodes stay independent", async () => {
  const h = await harness(provider());
  try {
    const created = await h.documents.create({ fileName: "context.txt", mimeType: "text/plain",
      bytes: new TextEncoder().encode("root facts"), translationMode: "none", idempotencyKey: "doc-context" });
    await h.imports.processTask(created.document.importTaskId);
    const original = h.store.getResearchContentSnapshot(h.store.getResearchAttachment(created.document.attachmentId)!.contentSnapshotId!)!;
    await h.documents.handleImportCompleted(original);
    const first = await h.research.submitMessageToNode(created.document.rootNodeId, "根节点问题", randomUUID());
    assert.deepEqual(researchMessageMaterialReferences(first.inputMessage).map(reference => reference.contentSnapshotId), [original.id]);
    const now = new Date().toISOString();
    const child = await h.store.createResearchNode({ id: randomUUID(), sessionId: created.document.sessionId,
      parentNodeId: created.document.rootNodeId, displayName: "独立子节点", status: "active", createdAt: now, updatedAt: now }, randomUUID());
    const childTurn = await h.research.submitMessageToNode(child.id, "子节点问题", randomUUID());
    assert.deepEqual(researchMessageMaterialReferences(childTurn.inputMessage), []);
  } finally { await h.close(); }
});

test("translation publishes atomically, resumes progress, and a newer generation wins", async () => {
  let prefix = "初译：";
  const h = await harness(provider({ prefix: () => prefix }));
  try {
    const created = await h.documents.create({ fileName: "paper.md", mimeType: "text/markdown",
      bytes: new TextEncoder().encode("# Model\n\nValue 12 kg\n\n```ts\nconst x = 12\n```"), translationMode: "zh-CN", idempotencyKey: "doc-translate" });
    await h.imports.processTask(created.document.importTaskId);
    const original = h.store.getResearchContentSnapshot(h.store.getResearchAttachment(created.document.attachmentId)!.contentSnapshotId!)!;
    await h.documents.handleImportCompleted(original);
    const queued = h.store.getLatestResearchDocumentTranslationTask(created.document.id)!;
    assert.equal(h.documents.getView(created.document.id).currentContent?.id, original.id,
      "the original remains readable until the complete translation is published");
    await h.documents.resumeTasks();
    const first = await waitFor(() => h.store.getResearchDocumentTranslationTask(queued.id), task => task.status === "completed");
    const firstSnapshot = h.store.getResearchContentSnapshot(first.targetSnapshotId!)!;
    assert.equal(firstSnapshot.documentVersion?.sourceSnapshotId, original.id);
    assert.equal(firstSnapshot.blocks.at(-1)?.text.includes("const x = 12"), true, "code is preserved");

    prefix = "新译：";
    const oldCurrent = h.documents.getView(created.document.id).document.currentSnapshotId!;
    const stale = await h.documents.startTranslation(created.document.id, { retranslate: true });
    const latest = await h.documents.startTranslation(created.document.id, { retranslate: true });
    assert.equal(h.store.getResearchDocumentTranslationTask(stale.id)?.status, "superseded");
    await h.documents.resumeTasks();
    const completed = await waitFor(() => h.store.getResearchDocumentTranslationTask(latest.id), task => task.status === "completed");
    const view = h.documents.getView(created.document.id);
    assert.equal(view.document.currentSnapshotId, completed.targetSnapshotId);
    assert.notEqual(view.document.currentSnapshotId, oldCurrent);
    assert.ok(h.store.getResearchContentSnapshot(oldCurrent), "old body remains addressable for old sources");
    assert.match(view.currentContent!.blocks[0]!.text, /^新译：/);
  } finally { await h.close(); }
});

test("translated document selections submit as ordered citation cards while the original remains the fixed fact source", async () => {
  const calls: ExplanationCall[] = [];
  const h = await harness(provider(), calls);
  try {
    const created = await h.documents.create({ fileName: "citations.txt", mimeType: "text/plain",
      bytes: new TextEncoder().encode("alpha beta\n\ngamma delta"), translationMode: "zh-CN", idempotencyKey: "doc-citations" });
    await h.imports.processTask(created.document.importTaskId);
    const original = h.store.getResearchContentSnapshot(h.store.getResearchAttachment(created.document.attachmentId)!.contentSnapshotId!)!;
    await h.documents.handleImportCompleted(original);
    await h.documents.resumeTasks();
    const translated = await waitFor(() => h.documents.getView(created.document.id).currentContent,
      snapshot => snapshot.id !== original.id);
    const firstBlock = translated.blocks[0]!;
    const secondBlock = translated.blocks[1]!;
    const firstStart = firstBlock.text.indexOf("alpha");
    const secondStart = secondBlock.text.indexOf("gamma");
    const first = await h.selections.createSelection(created.document.sessionId, { nodeId: created.document.rootNodeId,
      anchor: { kind: "snapshot", contentSnapshotId: translated.id, blockId: firstBlock.id,
        startOffset: firstStart, endOffset: firstStart + 5, exact: "alpha",
        location: { contentId: firstBlock.id, bodyVersionId: translated.id,
          sourceRange: { startOffset: firstStart, endOffset: firstStart + 5 }, exact: "alpha" } } }, "citation-first");
    const second = await h.selections.createSelection(created.document.sessionId, { nodeId: created.document.rootNodeId,
      anchor: { kind: "snapshot", contentSnapshotId: translated.id, blockId: secondBlock.id,
        startOffset: secondStart, endOffset: secondStart + 5, exact: "gamma",
        location: { contentId: secondBlock.id, bodyVersionId: translated.id,
          sourceRange: { startOffset: secondStart, endOffset: secondStart + 5 }, exact: "gamma" } } }, "citation-second");
    const explanation = await h.documents.startExplanation(created.document.id, first.selection.id);
    await waitFor(() => h.store.getResearchDocumentExplanation(explanation.id), item => item.status === "completed");
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.question, "解释一下「alpha」。");
    assert.ok(calls[0]?.paragraph.includes(firstBlock.text));
    assert.equal(calls[0]?.original, "alpha beta");

    const turn = await h.research.submitMessageToNode(created.document.rootNodeId, "总体问题", randomUUID(), { citations: [
      { selectionId: first.selection.id, question: "第一处说明什么？" },
      { selectionId: second.selection.id },
    ] });
    assert.deepEqual(turn.inputMessage.citations?.map(citation => ({ selectionId: citation.selectionId, question: citation.question })), [
      { selectionId: first.selection.id, question: "第一处说明什么？" },
      { selectionId: second.selection.id, question: undefined },
    ]);
    assert.deepEqual(researchMessageMaterialReferences(turn.inputMessage).map(reference => reference.contentSnapshotId), [original.id]);

    const oldTranslationId = translated.id;
    const retranslation = await h.documents.startTranslation(created.document.id, { retranslate: true });
    await h.documents.resumeTasks();
    await waitFor(() => h.store.getResearchDocumentTranslationTask(retranslation.id), task => task.status === "completed");
    assert.ok(h.store.getResearchContentSnapshot(oldTranslationId));
    assert.equal(h.documents.getExplanation(explanation.id).snapshotId, oldTranslationId);
  } finally { await h.close(); }
});

test("document explanations use the shared selection prompt, coalesce concurrent opens and grow one child", async () => {
  const calls: ExplanationCall[] = [];
  const h = await harness(provider(), calls);
  try {
    const created = await h.documents.create({ fileName: "note.txt", mimeType: "text/plain",
      bytes: new TextEncoder().encode("source then source"), translationMode: "none", idempotencyKey: "doc-explain" });
    await h.imports.processTask(created.document.importTaskId);
    const snapshot = h.store.getResearchContentSnapshot(h.store.getResearchAttachment(created.document.attachmentId)!.contentSnapshotId!)!;
    await h.documents.handleImportCompleted(snapshot);
    const block = snapshot.blocks[0]!;
    const accepted = await h.selections.createSelection(created.document.sessionId, { nodeId: created.document.rootNodeId,
      anchor: { kind: "snapshot", contentSnapshotId: snapshot.id, blockId: block.id,
        startOffset: 12, endOffset: 18, exact: "source",
        location: { contentId: block.id, bodyVersionId: snapshot.id, sourceRange: { startOffset: 12, endOffset: 18 }, exact: "source" } } }, "selection");
    const [first, second] = await Promise.all([h.documents.startExplanation(created.document.id, accepted.selection.id),
      h.documents.startExplanation(created.document.id, accepted.selection.id)]);
    assert.equal(first.id, second.id);
    const explanation = await waitFor(() => h.store.getResearchDocumentExplanation(first.id), item => item.status === "completed");
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.paragraph, "source then source");
    assert.equal(calls[0]?.original, undefined);
    assert.match(calls[0]!.system, /紧凑精讲/);
    assert.match(calls[0]!.system, /严格忠于所给局部原文/);
    assert.match(calls[0]!.system, /运用可靠通用知识/);
    assert.equal(calls[0]?.question, "解释一下「source」。");
    assert.deepEqual([calls[0]?.start, calls[0]?.end], [12, 18]);
    const child = await h.documents.growExplanation(explanation.id, "grow-once");
    const reused = await h.documents.growExplanation(explanation.id, "grow-again");
    assert.equal(reused.id, child.id);
    assert.equal(child.parentNodeId, created.document.rootNodeId);
    assert.equal(h.store.listResearchMessagesByNode(child.id).at(-1)?.content, "回答：解释一下「source」。");
  } finally { await h.close(); }
});

test("document selections force thinking off on compact popups while keeping node search settings and parent thinking on growth", async t => {
  const h = await harness(provider());
  t.after(() => h.close());
  const created = await h.documents.create({ fileName: "manual.txt", mimeType: "text/plain",
    bytes: new TextEncoder().encode("API inside private project notes"), translationMode: "none", idempotencyKey: "document-search" });
  await h.imports.processTask(created.document.importTaskId);
  const snapshot = h.store.getResearchContentSnapshot(h.store.getResearchAttachment(created.document.attachmentId)!.contentSnapshotId!)!;
  await h.documents.handleImportCompleted(snapshot);
  const queries: string[] = [];
  const thinking: Array<string | undefined> = [];
  h.research.setProvider({
    provider: "model", model: "shared", async *generate() { throw new Error("Unexpected legacy generation"); },
    async resolveTaskRoute() { return { provider: "model", model: "shared", thinkingEnabled: true,
      thinkingCapability: { status: "supported", protocol: "thinking_type", values: ["off", "on"], defaultValue: "off",
        canDisable: true, output: "reasoning_content", source: "test" }, webSearchRoute: "external_context", searchProvider: "brave" }; },
    async prepareWebSearchContext(messages) {
      queries.push(messages[0]!.content);
      const source = { id: "api", title: "API", url: "https://example.org/api" };
      return { provider: "brave", call: { id: "lookup", status: "completed" }, context: "", sources: [source],
        entries: [{ source, content: "API 表示应用程序接口。" }] };
    },
    async *streamDirectChatStep(input) {
      thinking.push(input.task.executionIntent?.thinking.control?.value);
      if (input.stepIndex === 0) {
        await input.onToolCall?.({ toolCallId: "tc-doc-1", toolName: "web_search", args: { query: "API 概念定义" } });
        input.onDone({ finishReason: "tool_calls" });
        return;
      }
      yield "API 表示应用程序接口。【1】";
      input.onDone({ finishReason: "stop" });
    },
  });
  await h.store.updateResearchNodeComposerPreferences(created.document.rootNodeId, { thinking: "on", thinkingEnabled: true, webSearchMode: "required" });
  const { selection } = await h.selections.createSelection(created.document.sessionId, { nodeId: created.document.rootNodeId,
    anchor: { kind: "snapshot", contentSnapshotId: snapshot.id, blockId: snapshot.blocks[0]!.id, startOffset: 0, endOffset: 3, exact: "API" } }, "api");
  const started = await h.documents.startExplanation(created.document.id, selection.id);
  const answer = await waitFor(() => h.store.getResearchDocumentExplanation(started.id), item => item.status === "completed" || item.status === "failed");
  assert.equal(answer.status, "completed", answer.error?.message);
  assert.deepEqual(thinking, ["off", "off"]);
  assert.equal(started.executionIntent?.thinking.applied, false);
  assert.equal(queries.length, 1);
  assert.match(queries[0]!, /API/);
  assert.doesNotMatch(queries[0]!, /private project/);
  assert.equal(answer.searchStatus, "cited");
  assert.equal(answer.webSearch?.citations.length, 1);
  const child = await h.documents.growExplanation(answer.id, "grow");
  assert.equal(child.composerPreferences?.thinking, "on");
  assert.equal(child.composerPreferences?.thinkingEnabled, true);
  const message = h.store.listResearchMessagesByNode(child.id).at(-1)!;
  assert.equal(message.webSearch?.bodyVersionId, researchBodyVersionId(message.id, message.content));
  assert.deepEqual(message.webSearch?.citations, answer.webSearch?.citations);
});

test("translation retry keeps completed blocks instead of restarting them", async () => {
  let calls = 0;
  let fail = true;
  const h = await harness({
    async translate(input) {
      calls++;
      if (fail && input.block.ordinal === 1) throw new Error("temporary");
      return { text: `译：${input.block.text}` };
    },
    async extractMarkers() { return JSON.stringify({ entities: [] }); },
  });
  try {
    const created = await h.documents.create({ fileName: "retry.txt", mimeType: "text/plain",
      bytes: new TextEncoder().encode("one\n\ntwo"), translationMode: "zh-CN", idempotencyKey: "doc-retry" });
    await h.imports.processTask(created.document.importTaskId);
    const snapshot = h.store.getResearchContentSnapshot(h.store.getResearchAttachment(created.document.attachmentId)!.contentSnapshotId!)!;
    await h.documents.handleImportCompleted(snapshot);
    await h.documents.resumeTasks();
    const failed = await waitFor(() => h.store.getLatestResearchDocumentTranslationTask(created.document.id), task => task.status === "failed");
    assert.deepEqual(failed.completedBlockIds, [snapshot.blocks[0]!.id]);
    const beforeRetry = calls;
    fail = false;
    await h.documents.retryTranslation(failed.id);
    const completed = await waitFor(() => h.store.getResearchDocumentTranslationTask(failed.id), task => task.status === "completed");
    assert.equal(completed.completedBlockIds.length, 2);
    assert.equal(calls - beforeRetry, 1, "retry translates only the remaining block");
  } finally { await h.close(); }
});

test("cross-block document explanation uses the whole saved selection as its question and context", async () => {
  const calls: ExplanationCall[] = [];
  const h = await harness(provider(), calls);
  try {
    const created = await h.documents.create({ fileName: "cross.txt", mimeType: "text/plain",
      bytes: new TextEncoder().encode("alpha\n\nbeta"), translationMode: "none", idempotencyKey: "doc-cross" });
    await h.imports.processTask(created.document.importTaskId);
    const snapshot = h.store.getResearchContentSnapshot(h.store.getResearchAttachment(created.document.attachmentId)!.contentSnapshotId!)!;
    await h.documents.handleImportCompleted(snapshot);
    const first = snapshot.blocks[0]!;
    const last = snapshot.blocks[1]!;
    const text = "alpha\n\nbeta";
    const accepted = await h.selections.createSelection(created.document.sessionId, { nodeId: created.document.rootNodeId,
      anchor: { kind: "snapshot", contentSnapshotId: snapshot.id, blockId: first.id, endBlockId: last.id,
        startOffset: 0, endOffset: text.length, exact: text,
        location: { contentId: first.id, bodyVersionId: snapshot.id,
          sourceRange: { startOffset: 0, endOffset: text.length }, exact: text } } }, "cross-selection");
    const started = await h.documents.startExplanation(created.document.id, accepted.selection.id);
    const completed = await waitFor(() => h.store.getResearchDocumentExplanation(started.id), item => item.status === "completed");
    assert.equal(completed.marker.text, text);
    assert.deepEqual(calls.map(({ question, paragraph }) => ({ question, paragraph })), [{ question: `解释一下「${text}」。`, paragraph: text }]);
  } finally { await h.close(); }
});

test("weak-marker failure is retryable and a service interruption preserves translation progress for explicit retry", async () => {
  let markerFails = true;
  const h = await harness({
    async translate(input) { return { text: `译：${input.block.text}` }; },
    async extractMarkers() {
      if (markerFails) throw new Error("temporary marker failure");
      return JSON.stringify({ format: "names", focus: "open", entities: [{ name: "one" }] });
    },
  });
  try {
    const created = await h.documents.create({ fileName: "marker.txt", mimeType: "text/plain",
      bytes: new TextEncoder().encode("one\n\ntwo"), translationMode: "none", idempotencyKey: "doc-marker-retry" });
    await h.imports.processTask(created.document.importTaskId);
    const snapshot = h.store.getResearchContentSnapshot(h.store.getResearchAttachment(created.document.attachmentId)!.contentSnapshotId!)!;
    await h.documents.handleImportCompleted(snapshot);
    await h.documents.resumeTasks();
    const failedMarker = await waitFor(() => h.store.getResearchDocumentMarkerTask(created.document.id, snapshot.id), task => task.status === "failed");
    assert.equal(failedMarker.retryable, true);
    markerFails = false;
    await h.documents.retryMarkers(created.document.id);
    const completedMarker = await waitFor(() => h.store.getResearchDocumentMarkerTask(created.document.id, snapshot.id), task => task.status === "completed");
    assert.equal(completedMarker.retryable, false);
    assert.equal(completedMarker.markers.length, 1);
    assert.equal(completedMarker.markers[0].location?.contentId, snapshot.blocks[0].id);
    assert.equal(completedMarker.markers[0].location?.bodyVersionId, snapshot.id);

    const translation = await h.documents.startTranslation(created.document.id, { retranslate: true });
    await h.store.saveResearchDocumentTranslationTask({ ...translation, status: "running", completedBlockIds: [snapshot.blocks[0]!.id],
      translatedBlocks: [{ ...snapshot.blocks[0]!, text: "译：one" }], progress: { completedBlocks: 1, totalBlocks: 2 },
      startedAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
    await h.documents.resumeTasks();
    const interrupted = h.store.getResearchDocumentTranslationTask(translation.id)!;
    assert.equal(interrupted.status, "failed");
    assert.equal(interrupted.retryable, true);
    assert.deepEqual(interrupted.completedBlockIds, [snapshot.blocks[0]!.id]);
  } finally { await h.close(); }
});

test("translation rejects output that drops a source number and keeps the old readable body", async () => {
  const h = await harness({
    async translate() { return { text: "数值变成了120千克" }; },
    async extractMarkers() { return JSON.stringify({ entities: [] }); },
  });
  try {
    const created = await h.documents.create({ fileName: "numbers.txt", mimeType: "text/plain",
      bytes: new TextEncoder().encode("Value 12 kg"), translationMode: "zh-CN", idempotencyKey: "doc-number" });
    await h.imports.processTask(created.document.importTaskId);
    const original = h.store.getResearchContentSnapshot(h.store.getResearchAttachment(created.document.attachmentId)!.contentSnapshotId!)!;
    await h.documents.handleImportCompleted(original);
    await h.documents.resumeTasks();
    const failed = await waitFor(() => h.store.getLatestResearchDocumentTranslationTask(created.document.id), task => task.status === "failed");
    assert.equal(failed.retryable, true);
    assert.equal(h.documents.getView(created.document.id).currentContent?.id, original.id);
  } finally { await h.close(); }
});

test("document-reading schema migration replays missing tables without lowering a newer database", async () => {
  const root = await mkdtemp(join(tmpdir(), "clew-document-schema-"));
  const path = join(root, "clew.sqlite");
  try {
    const initial = new SqliteStore(path);
    await initial.init();
    initial.close();
    const raw = new DatabaseSync(path);
    raw.exec("DROP TABLE research_document_marker_tasks; DELETE FROM schema_migrations WHERE version >= 58;");
    raw.close();

    const replayed = new SqliteStore(path);
    await replayed.init();
    replayed.close();
    const checked = new DatabaseSync(path);
    const rows = checked.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (
      'research_documents', 'research_document_versions', 'research_document_translation_tasks',
      'research_document_reading_progress', 'research_document_marker_tasks', 'research_document_explanations'
    ) ORDER BY name`).all() as Array<{ name: string }>;
    const names = rows.map(row => row.name);
    assert.deepEqual(names, ["research_document_explanations", "research_document_marker_tasks", "research_document_reading_progress",
      "research_document_translation_tasks", "research_document_versions", "research_documents"]);
    assert.equal((checked.prepare("SELECT MAX(version) AS version FROM schema_migrations").get() as { version: number }).version, LATEST_SCHEMA_VERSION);
    checked.close();
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("document reading view includes persisted explanations for current snapshot and unlinks deleted concept nodes", async () => {
  const h = await harness(provider());
  try {
    const created = await h.documents.create({
      fileName: "persisted-explanations.txt",
      mimeType: "text/plain",
      bytes: new TextEncoder().encode("Codex enables emergent ability."),
      translationMode: "none",
      idempotencyKey: "doc-persisted-explanations",
    });
    await h.imports.processTask(created.document.importTaskId);
    const snapshot = h.store.getResearchContentSnapshot(
      h.store.getResearchAttachment(created.document.attachmentId)!.contentSnapshotId!,
    )!;
    await h.documents.handleImportCompleted(snapshot);
    const block = snapshot.blocks[0]!;
    const selection = (
      await h.selections.createSelection(
        created.document.sessionId,
        {
          nodeId: created.document.rootNodeId,
          anchor: {
            kind: "snapshot",
            contentSnapshotId: snapshot.id,
            blockId: block.id,
            startOffset: 0,
            endOffset: 5,
            exact: "Codex",
            location: {
              contentId: block.id,
              bodyVersionId: snapshot.id,
              sourceRange: { startOffset: 0, endOffset: 5 },
              exact: "Codex",
            },
          },
        },
        "sel-codex",
      )
    ).selection;

    const started = await h.documents.startExplanation(created.document.id, selection.id);
    const completed = await waitFor(
      () => h.store.getResearchDocumentExplanation(started.id),
      (item) => item.status === "completed",
    );
    const viewAfterExplain = h.documents.getView(created.document.id);
    assert.equal(viewAfterExplain.explanations?.length, 1);
    assert.equal(viewAfterExplain.explanations?.[0]?.id, completed.id);
    assert.equal(viewAfterExplain.explanations?.[0]?.status, "completed");
    assert.equal(viewAfterExplain.explanations?.[0]?.conceptNodeId, undefined);

    const child = await h.documents.growExplanation(completed.id, "grow-codex");
    const viewAfterGrow = h.documents.getView(created.document.id);
    assert.equal(viewAfterGrow.explanations?.[0]?.conceptNodeId, child.id);

    await h.store.deleteResearchNodeSubtree(child.id, [child.id]);
    const viewAfterDelete = h.documents.getView(created.document.id);
    assert.equal(viewAfterDelete.explanations?.length, 1);
    assert.equal(viewAfterDelete.explanations?.[0]?.conceptNodeId, undefined);
  } finally {
    await h.close();
  }
});

test("growExplanation aligns termPreviewId, strips selectionReference, triggers weak-marker enqueue, rejects regenerate, and guards retry/stop without cross-table 404", async () => {
  const root = await mkdtemp(join(tmpdir(), "clew-document-grow-align-"));
  const store = new MemoryStore();
  await store.init();
  const service = new CaptureService(store, join(root, "artifacts"), undefined, {
    autoRunResearchTasks: false,
    autoRunSubmittedResearchTasks: false,
    autoRunResearchImports: false,
    autoRunRecentOrganization: false,
    deferBackgroundRecovery: true,
    researchProvider: {
      provider: "mock",
      model: "chat",
      async resolveTaskRoute() { return { provider: "mock", model: "chat", thinkingEnabled: false }; },
      async *streamDirectChat(input) {
        yield `关于 ${input.messages.at(-1)!.content} 的详细解释内容，包含足够长度以便弱标记识别顺利入队处理。`;
      },
    },
  });
  try {
    const created = await service.documents.create({
      fileName: "align.txt",
      mimeType: "text/plain",
      bytes: new TextEncoder().encode("Codex enables emergent ability."),
      translationMode: "none",
      idempotencyKey: "doc-grow-align",
    });
    await service.researchImports.processTask(created.document.importTaskId);
    const snapshot = store.getResearchContentSnapshot(
      store.getResearchAttachment(created.document.attachmentId)!.contentSnapshotId!,
    )!;
    await service.documents.handleImportCompleted(snapshot);
    const block = snapshot.blocks[0]!;
    const { selection } = await service.researchSelections.createSelection(
      created.document.sessionId,
      {
        nodeId: created.document.rootNodeId,
        anchor: {
          kind: "snapshot",
          contentSnapshotId: snapshot.id,
          blockId: block.id,
          startOffset: 0,
          endOffset: 5,
          exact: "Codex",
        },
      },
      "sel-codex-align",
    );
    const started = await service.documents.startExplanation(created.document.id, selection.id);
    const explanation = await waitFor(
      () => store.getResearchDocumentExplanation(started.id),
      (item) => item.status === "completed",
    );

    const child = await service.documents.growExplanation(explanation.id, "grow-codex-align");
    const messages = store.listResearchMessagesByNode(child.id);
    const tasks = store.listResearchTasksByNode(child.id);
    assert.equal(messages.length, 2);
    assert.equal(tasks.length, 1);
    const inputMessage = messages.find((m) => m.role === "user")!;
    const outputMessage = messages.find((m) => m.role === "assistant")!;
    const initialTask = tasks[0]!;

    assert.equal(inputMessage.termPreviewId, explanation.id);
    assert.equal(inputMessage.selectionReference, undefined);
    assert.equal(inputMessage.content, "解释一下「Codex」。");
    assert.equal(outputMessage.termPreviewId, explanation.id);

    // Enqueued weak-marker extraction immediately after growth.
    const markerTask = store.getResearchTermMarkerTaskByMessage(outputMessage.id);
    assert.ok(markerTask, "growExplanation must enqueue weak-marker extraction for the grown answer");

    // Initial explanation turn cannot be regenerated.
    await assert.rejects(
      () => service.research.regenerateTask(initialTask.id),
      (error: unknown) => error instanceof ResearchValidationError && /Only the last answer/.test(error.message),
    );

    // retryTask / stopTask must NOT forward document explanation ID to termPreviews (which throws 404).
    await assert.rejects(
      () => service.research.retryTask(initialTask.id),
      (error: unknown) => !(error instanceof ResearchTermPreviewNotFoundError) && error instanceof ResearchValidationError,
    );
    const stopped = await service.research.stopTask(initialTask.id);
    assert.equal(stopped.id, initialTask.id);
    assert.equal(stopped.status, "completed");
  } finally {
    await service.shutdown();
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("snapshot selections created from a child node stay owned by rootNodeId, remain explainable, and survive child deletion along with marks", async () => {
  const h = await harness(provider());
  const later = new ResearchLaterService(h.store);
  try {
    const created = await h.documents.create({
      fileName: "ownership.txt",
      mimeType: "text/plain",
      bytes: new TextEncoder().encode("Emergent abilities appear at scale."),
      translationMode: "none",
      idempotencyKey: "doc-snapshot-ownership",
    });
    await h.imports.processTask(created.document.importTaskId);
    const snapshot = h.store.getResearchContentSnapshot(
      h.store.getResearchAttachment(created.document.attachmentId)!.contentSnapshotId!,
    )!;
    await h.documents.handleImportCompleted(snapshot);

    const now = new Date().toISOString();
    const child = await h.store.createResearchNode(
      {
        id: randomUUID(),
        sessionId: created.document.sessionId,
        parentNodeId: created.document.rootNodeId,
        displayName: "子节点",
        status: "active",
        createdAt: now,
        updatedAt: now,
      },
      randomUUID(),
    );

    const block = snapshot.blocks[0]!;
    const { selection } = await h.selections.createSelection(
      created.document.sessionId,
      {
        nodeId: child.id,
        anchor: {
          kind: "snapshot",
          contentSnapshotId: snapshot.id,
          blockId: block.id,
          startOffset: 0,
          endOffset: 18,
          exact: "Emergent abilities",
        },
      },
      "child-created-doc-selection",
    );
    assert.equal(selection.nodeId, created.document.rootNodeId, "snapshot selection must belong to rootNodeId");

    const mark = await later.createItem({ selectionId: selection.id }, "mark-doc-from-child");
    assert.equal(mark.item.nodeId, created.document.rootNodeId, "document mark must belong to rootNodeId");

    const explanation = await h.documents.startExplanation(created.document.id, selection.id);
    await waitFor(() => h.store.getResearchDocumentExplanation(explanation.id), (item) => item.status === "completed");

    await h.store.deleteResearchNodeSubtree(child.id, [child.id]);
    assert.equal(h.store.getResearchNode(child.id), undefined);
    assert.ok(h.store.getResearchSelection(selection.id), "deleting child must not cascade-delete document selection");
    assert.ok(h.store.getResearchLaterItem(mark.item.id), "deleting child must not cascade-delete document mark");
    assert.ok(h.store.getResearchDocumentExplanation(explanation.id), "deleting child must not cascade-delete document explanation");
  } finally {
    await h.close();
  }
});

test("translated document snapshot preserves natural image width and height on standalone and inline image blocks", async () => {
  const root = await mkdtemp(join(tmpdir(), "clew-document-reading-image-dims-"));
  const store = new MemoryStore();
  await store.init();
  const png640x480 = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png640x480, 0);
  png640x480.writeUInt32BE(13, 8);
  png640x480.write("IHDR", 12, "ascii");
  png640x480.writeUInt32BE(640, 16);
  png640x480.writeUInt32BE(480, 20);
  const illustratedRaw = {
    pages: [
      {
        blocks: [
          { type: "text", content: "Overview paragraph" },
          {
            type: "image",
            content: [{ type: "image_body", image_path: "assets/chart.png", content: "" }],
          },
          {
            type: "table",
            content: [{ type: "table_body", content: '<table><tr><td><img src="assets/chart.png">Summary</td></tr></table>' }],
          },
        ],
      },
    ],
  };
  const research = new ResearchSessionService(store, { autoRunTasks: false, autoRunSubmittedTasks: false });
  const imports = new ResearchImportService(store, root, {
    autoRunTasks: false,
    autoRunSubmittedTasks: false,
    documentParser: {
      async parse() {
        return {
          ...await normalizeMineruDocument(illustratedRaw, "application/pdf", async () => png640x480),
          parser: { provider: "mineru-local", adapterVersion: 2 },
        };
      },
    },
  });
  const documents = new DocumentReadingService(store, research, imports, {
    provider: provider(),
    autoRunTasks: false,
    autoRunSubmittedTasks: false,
  });
  try {
    const created = await documents.create({
      fileName: "illustrated.pdf",
      mimeType: "application/pdf",
      bytes: Buffer.from("%PDF-test"),
      translationMode: "zh-CN",
      idempotencyKey: "doc-image-dims-translation",
    });
    await imports.processTask(created.document.importTaskId);
    const original = store.getResearchContentSnapshot(
      store.getResearchAttachment(created.document.attachmentId)!.contentSnapshotId!,
    )!;
    assert.equal(original.blocks[1]?.images?.[0]?.width, 640);
    assert.equal(original.blocks[1]?.images?.[0]?.height, 480);
    assert.equal(original.blocks[2]?.images?.[0]?.width, 640);
    assert.equal(original.blocks[2]?.images?.[0]?.height, 480);

    await documents.handleImportCompleted(original);
    await documents.resumeTasks();
    const translated = await waitFor(
      () => documents.getView(created.document.id).currentContent,
      (snapshot) => snapshot.id !== original.id,
    );
    assert.equal(translated.blocks[1]?.images?.[0]?.width, 640);
    assert.equal(translated.blocks[1]?.images?.[0]?.height, 480);
    assert.equal(translated.blocks[2]?.images?.[0]?.width, 640);
    assert.equal(translated.blocks[2]?.images?.[0]?.height, 480);
  } finally {
    await documents.shutdown();
    await imports.shutdown();
    await research.shutdown();
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("document explanations stream SSE events (thinking_delta/reset_body/delta), inject live personalization, support one-way expand with rollback, and reject expand after growth", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "clew-doc-sse-"));
  const store = new SqliteStore(join(root, "clew.sqlite"));
  await store.init();
  let failExpand = false;
  let waitForLiveExpandSse: Promise<void> | undefined;
  let resolveLiveExpandSse: (() => void) | undefined;
  const seenSystems: string[] = [];
  const capability = {
    status: "supported" as const,
    protocol: "thinking_type" as const,
    values: ["off" as const, "low" as const, "high" as const, "max" as const],
    defaultValue: "low" as const,
    canDisable: true,
    output: "reasoning_content" as const,
    source: "test",
  };
  const service = new CaptureService(store, root, undefined, {
    autoRunResearchTasks: false,
    autoRunSubmittedResearchTasks: false,
    autoRunResearchImports: false,
    autoRunRecentOrganization: false,
    researchProvider: {
      provider: "doc-sse-test",
      model: "doc-sse-model",
      async resolveTaskRoute() {
        return { provider: "doc-sse-test", model: "doc-sse-model", thinkingEnabled: true, thinkingCapability: capability };
      },
      async *generate() {
        yield "ok";
      },
      async *streamDirectChatStep(input) {
        const systemText = input.messages.filter((m) => m.role === "system").map((m) => m.content).join("\n\n");
        seenSystems.push(systemText);
        if (failExpand) {
          await input.onThinking?.("文档展开失败前思考", "reasoning_content");
          yield "临时展开失败片段";
          throw new Error("simulated doc expand failure");
        }
        if (systemText.includes("完整详讲")) {
          if (input.stepIndex === 0) {
            if (waitForLiveExpandSse) await waitForLiveExpandSse;
            await input.onThinking?.("文档思考第一步", "reasoning_content");
            yield "过渡前缀废话";
            await input.onToolCall?.({ toolCallId: "doc-tc-1", toolName: "web_search", args: { query: "Transformer" } });
            input.onDone({ model: "doc-sse-model", finishReason: "tool-calls" });
            return;
          }
          await input.onThinking?.("文档思考第二步", "reasoning_content");
          yield "文档详讲正文一。";
          yield "文档详讲正文二。";
          input.onDone({ model: "doc-sse-model", finishReason: "stop" });
          return;
        }
        yield "文档紧凑精讲原版。";
        input.onDone({ model: "doc-sse-model", finishReason: "stop" });
      },
    },
  });
  const auth = new LocalAuth(store);
  const token = randomUUID();
  await auth.registerTrustedToken(token, "doc-sse-test");
  const server = createApiServer(service, auth);
  await listenOnFetchSafePort(server);
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await service.shutdown();
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const authHeaders = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

  await service.updatePersonalizationSettings({
    ...DEFAULT_PERSONALIZATION,
    educationLevel: "博士",
    domains: ["人工智能"],
    domainLevels: { math: "advanced" },
  });

  const created = await service.documents.create({
    fileName: "paper.txt",
    mimeType: "text/plain",
    bytes: new TextEncoder().encode("Transformer architecture enables parallel attention."),
    translationMode: "none",
    idempotencyKey: "doc-sse-create",
  });
  await service.researchImports.processTask(created.document.importTaskId);
  const snapshot = store.getResearchContentSnapshot(store.getResearchAttachment(created.document.attachmentId)!.contentSnapshotId!)!;
  await service.documents.handleImportCompleted(snapshot);
  const block = snapshot.blocks[0]!;
  const sel = await service.researchSelections.createSelection(created.document.sessionId, {
    nodeId: created.document.rootNodeId,
    anchor: {
      kind: "snapshot",
      contentSnapshotId: snapshot.id,
      blockId: block.id,
      startOffset: 0,
      endOffset: 11,
      exact: "Transformer",
      location: { contentId: block.id, bodyVersionId: snapshot.id, sourceRange: { startOffset: 0, endOffset: 11 }, exact: "Transformer" },
    },
  }, "doc-sel-1");

  const started = await service.documents.startExplanation(created.document.id, sel.selection.id);
  assert.equal(started.mode, "compact");
  assert.equal(started.executionIntent?.thinking.control?.value, "off");
  const compactDone = await waitFor(() => store.getResearchDocumentExplanation(started.id), (item) => item.status === "completed");
  assert.equal(compactDone.content, "文档紧凑精讲原版。");
  assert.match(seenSystems[0]!, /学历\/阶段：博士/);
  assert.match(seenSystems[0]!, /人工智能/);
  assert.match(seenSystems[0]!, /紧凑精讲/);

  // 1. Expansion failure rolls back preserving original compact content.
  failExpand = true;
  const expandFailRes = await fetch(`${base}/v1/document-explanations/${started.id}/expand`, {
    method: "POST",
    headers: authHeaders,
    body: "{}",
  });
  assert.equal(expandFailRes.status, 202);
  const rolledBack = await waitFor(
    () => store.getResearchDocumentExplanation(started.id),
    (item) => !item.expanding && Boolean(item.expansionError),
  );
  assert.equal(rolledBack.status, "completed");
  assert.equal(rolledBack.mode, "compact");
  assert.equal(rolledBack.content, "文档紧凑精讲原版。");

  // 2. Successful one-way expansion emits isomorphic lightweight SSE events and atomically upgrades to detailed.
  failExpand = false;
  waitForLiveExpandSse = new Promise<void>((resolve) => {
    resolveLiveExpandSse = resolve;
  });
  const expandOkRes = await fetch(`${base}/v1/document-explanations/${started.id}/expand`, {
    method: "POST",
    headers: authHeaders,
    body: "{}",
  });
  assert.equal(expandOkRes.status, 202);
  const liveSseRes = await fetch(`${base}/v1/document-explanations/${started.id}/events`, { headers: authHeaders });
  assert.equal(liveSseRes.status, 200);
  const liveReader = liveSseRes.body!.getReader();
  const liveDecoder = new TextDecoder();
  let liveSseText = "";
  while (!liveSseText.includes("event: snapshot")) {
    const part = await liveReader.read();
    if (part.done) break;
    liveSseText += liveDecoder.decode(part.value, { stream: true });
  }
  resolveLiveExpandSse?.();
  while (true) {
    const part = await liveReader.read();
    if (part.done) break;
    liveSseText += liveDecoder.decode(part.value, { stream: true });
  }
  liveSseText += liveDecoder.decode();
  assert.match(liveSseText, /event: thinking_delta/);
  assert.match(liveSseText, /event: reset_body/);
  assert.match(liveSseText, /event: delta/);
  assert.match(liveSseText, /event: completed/);
  for (const match of liveSseText.matchAll(/event: (?:delta|thinking_delta)\ndata: ([^\n]+)\n/g)) {
    const payload = JSON.parse(match[1]!) as Record<string, unknown>;
    assert.equal(Object.hasOwn(payload, "explanation"), false, "explanation delta/thinking_delta must omit full explanation");
    assert.equal(payload.target, "expanding");
    assert.equal(typeof payload.offset, "number");
  }

  const expanded = await waitFor(
    () => store.getResearchDocumentExplanation(started.id),
    (item) => item.mode === "detailed" && !item.expanding,
  );
  assert.equal(expanded.content, "文档详讲正文一。文档详讲正文二。");
  assert.equal(expanded.reasoning, "文档思考第一步文档思考第二步");

  // Connecting after completion delivers only a single snapshot with snapshotSeq and zero historical replay.
  const sseRes = await fetch(`${base}/v1/document-explanations/${started.id}/events`, { headers: authHeaders });
  assert.equal(sseRes.status, 200);
  const sseText = await sseRes.text();
  assert.equal((sseText.match(/event: snapshot/g) ?? []).length, 1);
  assert.doesNotMatch(sseText, /event: thinking_delta|event: reset_body|event: delta|event: completed/);
  const completedSnapshot = JSON.parse(sseText.match(/event: snapshot\ndata: ([^\n]+)\n/)![1]!) as {
    snapshotSeq: number;
    explanation: { mode: string; content: string; reasoning?: string };
  };
  assert.ok(completedSnapshot.snapshotSeq > 0);
  assert.equal(completedSnapshot.explanation.mode, "detailed");
  assert.equal(completedSnapshot.explanation.content, "文档详讲正文一。文档详讲正文二。");
  assert.equal(completedSnapshot.explanation.reasoning, "文档思考第一步文档思考第二步");

  // 3. Second selection grown into a child node must reject HTTP /expand with 409 already_grown.
  const sel2 = await service.researchSelections.createSelection(created.document.sessionId, {
    nodeId: created.document.rootNodeId,
    anchor: {
      kind: "snapshot",
      contentSnapshotId: snapshot.id,
      blockId: block.id,
      startOffset: 12,
      endOffset: 24,
      exact: "architecture",
      location: { contentId: block.id, bodyVersionId: snapshot.id, sourceRange: { startOffset: 12, endOffset: 24 }, exact: "architecture" },
    },
  }, "doc-sel-2");
  const started2 = await service.documents.startExplanation(created.document.id, sel2.selection.id);
  await waitFor(() => store.getResearchDocumentExplanation(started2.id), (item) => item.status === "completed");
  await service.documents.growExplanation(started2.id, "doc-grow-2");
  const rejectExpandRes = await fetch(`${base}/v1/document-explanations/${started2.id}/expand`, {
    method: "POST",
    headers: authHeaders,
    body: "{}",
  });
  assert.equal(rejectExpandRes.status, 409);
  const rejectBody = await rejectExpandRes.json() as { error: { code: string } };
  assert.equal(rejectBody.error.code, "already_grown");
});

test("long-document weak-marker extraction batches blocks, scopes results per batch, classifies failures, and preserves partial quota results", async (t) => {
  const waitForMarkerStatus = async (store: MemoryStore, docId: string, snapshotId: string) => {
    for (let i = 0; i < 300; i += 1) {
      const task = store.getResearchDocumentMarkerTask(docId, snapshotId);
      if (task && !["queued", "running"].includes(task.status)) return task;
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error("marker task never settled");
  };

  // 1) > 24 blocks splits into multiple extractMarkers batches, scopes names per batch, deduplicates & sorts.
  const root1 = await mkdtemp(join(tmpdir(), "clew-doc-marker-batch-"));
  const store1 = new MemoryStore();
  await store1.init();
  const research1 = new ResearchSessionService(store1, { autoRunTasks: false });
  const imports1 = new ResearchImportService(store1, root1, { autoRunTasks: false });
  const batchOrdinals: number[][] = [];
  let batchResponseMode: "ok" | "invalid" | "context_limit" | "quota_skip_on_second" = "ok";
  let currentMarkerModel = {
    provider: "deepseek",
    model: "deepseek-chat",
    connectionId: "c1",
    configurationSource: "injected_provider" as const,
    configurationVersion: 1,
    apiMode: "openai_chat_completions" as const,
    purpose: "auxiliary" as const,
  };
  const documents1 = new DocumentReadingService(store1, research1, imports1, {
    autoRunTasks: false,
    autoRunSubmittedTasks: false,
    markerModelRoute: () => currentMarkerModel,
    provider: {
      translate: async () => { throw new Error("unused"); },
      extractMarkers: async (input) => {
        batchOrdinals.push(input.blocks.map((b) => b.ordinal));
        if (batchResponseMode === "invalid") return "{bad json";
        if (batchResponseMode === "context_limit") {
          throw Object.assign(new Error("maximum context length exceeded"), { code: "context_length_exceeded" });
        }
        if (batchResponseMode === "quota_skip_on_second" && batchOrdinals.length === 2) {
          throw Object.assign(new Error("quota skipped"), { code: "background_quota_skipped" });
        }
        // Only mention Alpha in batch 1 and Zeta in batch 2 even though Alpha appears in block 28 too.
        if (input.blocks.some((b) => b.ordinal === 0)) {
          return JSON.stringify({ format: "names", entities: [{ name: "Alpha", category: "concept" }] });
        }
        return JSON.stringify({ format: "names", entities: [{ name: "Zeta", category: "concept" }] });
      },
    },
  });
  t.after(async () => {
    await documents1.shutdown();
    await imports1.shutdown();
    await research1.shutdown();
    store1.close();
    await rm(root1, { recursive: true, force: true });
  });

  const blocks = Array.from({ length: 30 }, (_, i) =>
    i === 0 ? "Alpha introduces batch zero." : i === 28 ? "Alpha and Zeta close the document." : `Block ${i} filler.`,
  ).join("\n\n");
  const view1 = await documents1.create({
    fileName: "long.md",
    mimeType: "text/markdown",
    bytes: Buffer.from(blocks),
    translationMode: "none",
    idempotencyKey: randomUUID(),
  });
  await imports1.processTask(view1.document.importTaskId);
  const snap1 = store1.getResearchContentSnapshot(store1.getResearchAttachment(view1.document.attachmentId)!.contentSnapshotId!)!;
  await documents1.handleImportCompleted(snap1);
  await documents1.resumeTasks();
  const doneMarkers = await waitForMarkerStatus(store1, view1.document.id, snap1.id);
  assert.equal(doneMarkers.status, "completed");
  assert.equal(batchOrdinals.length, 2);
  assert.equal(batchOrdinals[0]!.length, 24);
  assert.equal(batchOrdinals[1]!.length, 6);
  // Alpha was returned only by batch 1 so allowedOrdinals prevents matching block 28's Alpha.
  assert.deepEqual(doneMarkers.markers.map((m) => [m.blockOrdinal, m.text]), [[0, "Alpha"], [28, "Zeta"]]);

  // 2) Retry refreshes markerModelRoute and handles > 12,000 char batching + invalid_output + context_length_exceeded + quota partial preservation.
  const longText = `${"Alpha ".padEnd(5_000, "x")}\n\n${"Beta ".padEnd(5_000, "y")}\n\n${"Gamma ".padEnd(5_000, "z")}`;
  const view2 = await documents1.create({
    fileName: "chars.md",
    mimeType: "text/markdown",
    bytes: Buffer.from(longText),
    translationMode: "none",
    idempotencyKey: randomUUID(),
  });
  await imports1.processTask(view2.document.importTaskId);
  const snap2 = store1.getResearchContentSnapshot(store1.getResearchAttachment(view2.document.attachmentId)!.contentSnapshotId!)!;
  batchOrdinals.length = 0;
  batchResponseMode = "invalid";
  await documents1.handleImportCompleted(snap2);
  await documents1.resumeTasks();
  const invalidFailed = await waitForMarkerStatus(store1, view2.document.id, snap2.id);
  assert.equal(invalidFailed.status, "failed");
  assert.equal(invalidFailed.error?.code, "invalid_output");
  assert.equal(invalidFailed.retryable, true);

  currentMarkerModel = {
    provider: "deepseek",
    model: "deepseek-v3-refreshed",
    connectionId: "c2",
    configurationSource: "injected_provider" as const,
    configurationVersion: 1,
    apiMode: "openai_chat_completions" as const,
    purpose: "auxiliary" as const,
  };
  batchResponseMode = "context_limit";
  const retriedTask = await documents1.retryMarkers(view2.document.id);
  assert.equal(retriedTask.modelRoute?.model, "deepseek-v3-refreshed");
  await documents1.resumeTasks();
  const contextFailed = await waitForMarkerStatus(store1, view2.document.id, snap2.id);
  assert.equal(contextFailed.status, "failed");
  assert.equal(contextFailed.error?.code, "context_length_exceeded");

  batchOrdinals.length = 0;
  batchResponseMode = "quota_skip_on_second";
  await documents1.retryMarkers(view2.document.id);
  await documents1.resumeTasks();
  const partialQuotaDone = await waitForMarkerStatus(store1, view2.document.id, snap2.id);
  assert.equal(partialQuotaDone.status, "completed");
  assert.ok(batchOrdinals.length >= 2, "15k chars across 3 blocks must split at 12,000 chars");
  assert.deepEqual(partialQuotaDone.markers.map((m) => m.text), ["Alpha"]);
});

test("document explanationEvents are evicted after TTL, reset on retry, and cleaned on shutdown", async () => {
  const root = await mkdtemp(join(tmpdir(), "clew-document-reading-ttl-"));
  const store = new MemoryStore();
  await store.init();
  let shouldFail = false;
  const research = new ResearchSessionService(store, {
    autoRunTasks: false,
    autoRunSubmittedTasks: false,
    provider: {
      provider: "mock",
      model: "chat",
      async *generate() { throw new Error("Unexpected legacy generation"); },
      async *streamDirectChat() {
        if (shouldFail) throw new Error("transient explanation failure");
        yield "TTL 解释正文";
      },
    },
    fixedMaterialSnapshotId: (node) => node.id === node.sessionId ? store.getResearchDocumentBySession(node.sessionId)?.originalSnapshotId : undefined,
    savedDocumentSnapshotEligible: (snapshot, sessionId) => Boolean(snapshot.documentVersion
      && store.getResearchDocument(snapshot.documentVersion.documentId)?.sessionId === sessionId),
  });
  const imports = new ResearchImportService(store, root, { autoRunTasks: false, autoRunSubmittedTasks: false });
  const documents = new DocumentReadingService(store, research, imports, {
    provider: provider(),
    autoRunTasks: false,
    autoRunSubmittedTasks: false,
    explanationEventsTtlMs: 35,
  });
  try {
    const created = await documents.create({
      fileName: "ttl-notes.txt",
      mimeType: "text/plain",
      bytes: Buffer.from("Transformer scaling law.", "utf8"),
      translationMode: "none",
      idempotencyKey: "ttl-doc",
    });
    await imports.processTask(created.document.importTaskId);
    const snapshot = store.getResearchContentSnapshot(
      store.getResearchAttachment(created.document.attachmentId)!.contentSnapshotId!,
    )!;
    await documents.handleImportCompleted(snapshot);
    const block = snapshot.blocks[0]!;
    const selections = new ResearchSelectionService(store);
    const accepted = await selections.createSelection(created.document.sessionId, {
      nodeId: created.document.rootNodeId,
      anchor: {
        kind: "snapshot",
        contentSnapshotId: snapshot.id,
        blockId: block.id,
        startOffset: 0,
        endOffset: 11,
        exact: "Transformer",
      },
    }, "ttl-sel");

    shouldFail = true;
    const explanation = await documents.startExplanation(created.document.id, accepted.selection.id);
    await waitFor(() => store.getResearchDocumentExplanation(explanation.id), (item) => item.status === "failed");
    assert.ok(documents.getExplanationEvents(explanation.id).some((ev) => ev.type === "failed"));

    shouldFail = false;
    await documents.retryExplanation(explanation.id);
    await waitFor(() => store.getResearchDocumentExplanation(explanation.id), (item) => item.status === "completed");
    assert.ok(documents.getExplanationEvents(explanation.id).some((ev) => ev.type === "completed"));

    await new Promise((resolve) => setTimeout(resolve, 65));
    assert.deepEqual(documents.getExplanationEvents(explanation.id), [], "completed explanation events should be evicted after TTL");

    // Expanding into detailed mode resets TTL tracking and evicts again after completion.
    await documents.expandExplanation(explanation.id);
    await waitFor(() => store.getResearchDocumentExplanation(explanation.id), (item) => item.mode === "detailed");
    assert.ok(documents.getExplanationEvents(explanation.id).some((ev) => ev.type === "completed"));

    await new Promise((resolve) => setTimeout(resolve, 65));
    assert.deepEqual(documents.getExplanationEvents(explanation.id), [], "expanded explanation events should also evict after TTL");

    // Trigger a fresh failed/completed cycle on a second selection and shut down before TTL fires.
    const secondAccepted = await selections.createSelection(created.document.sessionId, {
      nodeId: created.document.rootNodeId,
      anchor: {
        kind: "snapshot",
        contentSnapshotId: snapshot.id,
        blockId: block.id,
        startOffset: 12,
        endOffset: 19,
        exact: "scaling",
      },
    }, "ttl-sel-2");
    const explanation2 = await documents.startExplanation(created.document.id, secondAccepted.selection.id);
    await waitFor(() => store.getResearchDocumentExplanation(explanation2.id), (item) => item.status === "completed");
    assert.ok(documents.getExplanationEvents(explanation2.id).length > 0);
  } finally {
    await documents.shutdown();
    await imports.shutdown();
    await research.shutdown();
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("document explanation freezes visualization on start/expand and preserves frozen snapshot on quota_exhausted retry", async () => {
  const root = await mkdtemp(join(tmpdir(), "clew-doc-viz-freeze-"));
  const store = new MemoryStore();
  await store.init();
  let visualizationEnabled = true;
  let activeConnectionId = "platform-conn";
  let failQuota = true;
  const observedSystemPrompts: string[] = [];

  const provider: ResearchGenerationProvider = {
    provider: "doc-viz-test",
    model: "doc-viz-model",
    async resolveTaskRoute(_deep, _thinking, selection) {
      const connectionId = selection?.connectionId ?? activeConnectionId;
      return {
        provider: "doc-viz-test",
        model: "doc-viz-model",
        thinkingEnabled: false,
        modelIntent: {
          purpose: "chat",
          configurationSource: selection ? "node_selection" : "default_connection",
          configurationVersion: 1,
          providerProfileId: connectionId,
          connectionId,
          provider: "doc-viz-test",
          model: "doc-viz-model",
          apiMode: "openai_chat_completions",
        },
      };
    },
    async *generate() { throw new Error("unused"); },
    async *streamDirectChatStep(input) {
      observedSystemPrompts.push(input.messages[0]?.content ?? "");
      if (failQuota) {
        throw new ModelProviderHttpError("免费体验额度已用完", 402, "quota_exhausted");
      }
      yield "文档划词解释内容。";
      input.onDone({ model: "doc-viz-model", finishReason: "stop" });
    },
  };

  const research = new ResearchSessionService(store, {
    provider,
    visualization: () => ({ enabled: visualizationEnabled }),
    isPlatformConnection: (id) => id === "platform-conn",
    autoRunTasks: false,
    autoRunSubmittedTasks: false,
  });
  const imports = new ResearchImportService(store, join(root, "imports"), {
    autoRunTasks: false,
    autoRunSubmittedTasks: false,
  });
  const documents = new DocumentReadingService(store, research, imports, {
    autoRunTasks: false,
    autoRunSubmittedTasks: false,
  });
  try {
    const created = await documents.create({
      fileName: "viz-freeze.txt",
      mimeType: "text/plain",
      bytes: Buffer.from("Fourier transform decomposes signals.", "utf8"),
      translationMode: "none",
      idempotencyKey: "doc-viz-freeze",
    });
    await imports.processTask(created.document.importTaskId);
    const snapshot = store.getResearchContentSnapshot(
      store.getResearchAttachment(created.document.attachmentId)!.contentSnapshotId!,
    )!;
    await documents.handleImportCompleted(snapshot);
    const block = snapshot.blocks[0]!;
    const selections = new ResearchSelectionService(store);
    const accepted = await selections.createSelection(created.document.sessionId, {
      nodeId: created.document.rootNodeId,
      anchor: {
        kind: "snapshot",
        contentSnapshotId: snapshot.id,
        blockId: block.id,
        startOffset: 0,
        endOffset: 7,
        exact: "Fourier",
      },
    }, "doc-viz-sel");

    // 1. Start explanation with visualization=true, fails with quota_exhausted
    const explanation = await documents.startExplanation(created.document.id, accepted.selection.id);
    const originalFrozenAt = explanation.executionIntent!.frozenAt;
    assert.deepEqual(explanation.executionIntent?.visualization, { enabled: true });
    await waitFor(() => store.getResearchDocumentExplanation(explanation.id), (item) => item.status === "failed");
    assert.equal(store.getResearchDocumentExplanation(explanation.id)?.error?.code, "quota_exhausted");

    // 2. Switch to personal connection and toggle visualization OFF -> quota_exhausted retry MUST preserve visualization=true
    activeConnectionId = "personal-conn";
    visualizationEnabled = false;
    failQuota = false;
    const retried = await documents.retryExplanation(explanation.id);
    assert.equal(retried.executionIntent?.model.connectionId, "personal-conn");
    assert.equal(retried.executionIntent?.frozenAt, originalFrozenAt);
    assert.deepEqual(retried.executionIntent?.visualization, { enabled: true });
    await waitFor(() => store.getResearchDocumentExplanation(explanation.id), (item) => item.status === "completed");
    assert.match(observedSystemPrompts.at(-1)!, /```viz/);

    // 3. expandExplanation freezes latest toggle (currently false)
    const expanded = await documents.expandExplanation(explanation.id);
    assert.deepEqual(expanded.expanding?.executionIntent?.visualization, { enabled: false });
    await waitFor(() => store.getResearchDocumentExplanation(explanation.id), (item) => item.mode === "detailed");
    assert.doesNotMatch(observedSystemPrompts.at(-1)!, /```viz|```mermaid/i);
  } finally {
    await documents.shutdown();
    await imports.shutdown();
    await research.shutdown();
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("document explanation anchor tools: read_document_sections with original comparison, priorMentions, category recovery, zero-write activity, terminal processSteps, and growExplanation task ID alignment", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "clew-doc-anchor-tools-"));
  const store = new MemoryStore();
  await store.init();

  let runBehavior: "doc_recall" | "manual_plain" | "fail_after_tool" = "doc_recall";
  const seenHops: Array<{ stepIndex: number; system1: string; userContent: string; toolMessages: string[] }> = [];
  let snapshotDuringTool: ReturnType<DocumentReadingService["getExplanationSnapshot"]> | undefined;
  let activeExplId = "";
  let saveCallsDuringActivity = 0;
  let insideActivity = false;

  const origSaveExpl = store.saveResearchDocumentExplanation.bind(store);
  store.saveResearchDocumentExplanation = async (record) => {
    if (insideActivity) saveCallsDuringActivity += 1;
    return origSaveExpl(record);
  };

  const nodeContext = new NodeContextChatService(store);
  const research = new ResearchSessionService(store, {
    autoRunTasks: false,
    autoRunSubmittedTasks: false,
    nodeContext,
    provider: {
      provider: "deepseek",
      model: "deepseek-flash",
      async resolveTaskRoute(_deep, thinking) {
        return {
          provider: "deepseek",
          model: "deepseek-flash",
          thinkingEnabled: thinking,
          thinkingCapability: {
            status: "supported",
            protocol: "thinking_type",
            values: ["off", "low"],
            defaultValue: "low",
            canDisable: true,
            output: "reasoning_content",
            source: "test",
          },
        };
      },
      async *generate() { throw new Error("unused"); },
      async *streamDirectChatStep(input) {
        const sys = input.messages.filter((m) => m.role === "system");
        const firstUser = input.messages.find((m) => m.role === "user");
        const toolMsgs = input.messages.filter((m) => m.role === "tool").map((m) => m.content);
        seenHops.push({
          stepIndex: input.stepIndex,
          system1: sys[1]?.content ?? "",
          userContent: firstUser?.content ?? "",
          toolMessages: toolMsgs,
        });

        if (runBehavior === "doc_recall") {
          if (input.stepIndex === 0) {
            insideActivity = true;
            await input.onToolCall?.({ toolCallId: "tc-doc-1", toolName: "read_document_sections", args: { sections: ["2"] } });
            input.onDone({ model: "deepseek-flash", finishReason: "tool_calls" });
            return;
          }
          insideActivity = false;
          assert.ok(toolMsgs.some((text) => text.includes("吞吐量除以延迟") && text.includes("throughput divided by latency")));
          yield "ZetaScore 在第 2 章定义为吞吐量除以延迟。";
          input.onDone({ model: "deepseek-flash", finishReason: "stop" });
          return;
        }

        if (runBehavior === "manual_plain") {
          yield "局部通用概念说明。";
          input.onDone({ model: "deepseek-flash", finishReason: "stop" });
          return;
        }

        if (runBehavior === "fail_after_tool") {
          if (input.stepIndex === 0) {
            await input.onToolCall?.({ toolCallId: "tc-doc-fail", toolName: "read_document_sections", args: { sections: ["2"] } });
            input.onDone({ model: "deepseek-flash", finishReason: "tool_calls" });
            return;
          }
          throw new Error("simulated doc tool failure");
        }
      },
    },
  });
  const imports = new ResearchImportService(store, root, { autoRunTasks: false, autoRunSubmittedTasks: false });
  const documents = new DocumentReadingService(store, research, imports, {
    provider: provider(),
    autoRunTasks: false,
    autoRunSubmittedTasks: false,
  });
  const selections = new ResearchSelectionService(store);
  t.after(async () => {
    await documents.shutdown();
    await imports.shutdown();
    await research.shutdown();
    store.close();
    await rm(root, { recursive: true, force: true });
  });

  // Seed translated document + original English snapshot
  const created = await documents.create({
    fileName: "metrics.md",
    mimeType: "text/markdown",
    bytes: new TextEncoder().encode("# Chapter 1 Intro\n\nBackground text.\n\n# Chapter 2 Metric\n\nZetaScore is defined as throughput divided by latency.\n\n# Chapter 3 Summary\n\nEarlier ZetaScore stays stable under load."),
    translationMode: "none",
    idempotencyKey: "doc-anchor-create",
  });
  await imports.processTask(created.document.importTaskId);
  const origSnap = store.getResearchContentSnapshot(store.getResearchAttachment(created.document.attachmentId)!.contentSnapshotId!)!;
  await documents.handleImportCompleted(origSnap);

  // Create translated zh snapshot sharing block structure
  const zhSnap = {
    ...origSnap,
    id: `snap-zh-${randomUUID()}`,
    documentVersion: {
      documentId: created.document.id,
      kind: "translation" as const,
      generation: 1,
      language: "zh-CN" as const,
      sourceSnapshotId: origSnap.id,
    },
    blocks: [
      { ...origSnap.blocks[0]!, text: "# 第一章 引言" },
      { ...origSnap.blocks[1]!, text: "背景说明。" },
      { ...origSnap.blocks[2]!, text: "# 第二章 指标定义" },
      { ...origSnap.blocks[3]!, text: "ZetaScore 定义为吞吐量除以延迟。" },
      { ...origSnap.blocks[4]!, text: "# 第三章 总结" },
      { ...origSnap.blocks[5]!, text: "前文提到的 ZetaScore 在高负载下保持稳定。" },
    ],
  };
  await store.saveResearchDocumentSnapshot(zhSnap);
  await store.saveResearchDocument({
    ...store.getResearchDocument(created.document.id)!,
    originalSnapshotId: origSnap.id,
    currentSnapshotId: zhSnap.id,
    translationMode: "zh-CN",
    translationGeneration: 1,
  });

  // Save extracted document marker task marking ZetaScore in Chapter 3 as category: "abbreviation"
  const ch3Block = zhSnap.blocks[5]!;
  const zetaStart = ch3Block.text.indexOf("ZetaScore");
  const now = new Date().toISOString();
  await store.saveResearchDocumentMarkerTask({
    id: randomUUID(),
    documentId: created.document.id,
    sessionId: created.document.sessionId,
    nodeId: created.document.rootNodeId,
    snapshotId: zhSnap.id,
    status: "completed",
    retryable: false,
    markers: [{
      text: "ZetaScore",
      category: "abbreviation",
      markerKind: "concept",
      mentionId: "doc-mention-zeta",
      blockOrdinal: ch3Block.ordinal,
      startOffset: zetaStart,
      endOffset: zetaStart + "ZetaScore".length,
      location: { contentId: ch3Block.id, bodyVersionId: zhSnap.id, sourceRange: { startOffset: zetaStart, endOffset: zetaStart + "ZetaScore".length }, exact: "ZetaScore" },
    }],
    createdAt: now,
    updatedAt: now,
    completedAt: now,
  });

  // Spy on pushExplanationEvent to inspect live activity event and snapshot overlay
  const origPushEvent = (documents as unknown as { pushExplanationEvent: (...args: unknown[]) => void }).pushExplanationEvent.bind(documents);
  const seenActivityEvents: Array<{ target: string; activeToolLabel?: string }> = [];
  (documents as unknown as { pushExplanationEvent: (id: string, payload: Record<string, unknown>) => void }).pushExplanationEvent = (id, payload) => {
    origPushEvent(id, payload);
    if (payload.type === "activity") {
      seenActivityEvents.push({ target: String(payload.target), activeToolLabel: payload.activeToolLabel as string | undefined });
      if (payload.activeToolLabel && id === activeExplId) {
        snapshotDuringTool = documents.getExplanationSnapshot(id);
      }
    }
  };

  // 1) Extracted weak marker selection in Chapter 3 -> recovers category "abbreviation", injects priorMentions { sections: ["2"] }, calls read_document_sections with original comparison, 0 DB writes on activity, persists terminal processSteps
  const selZeta = await selections.createSelection(created.document.sessionId, {
    nodeId: created.document.rootNodeId,
    anchor: {
      kind: "snapshot",
      contentSnapshotId: zhSnap.id,
      blockId: ch3Block.id,
      startOffset: zetaStart,
      endOffset: zetaStart + "ZetaScore".length,
      exact: "ZetaScore",
      location: { contentId: ch3Block.id, bodyVersionId: zhSnap.id, sourceRange: { startOffset: zetaStart, endOffset: zetaStart + "ZetaScore".length }, exact: "ZetaScore" },
    },
  }, "sel-zeta");

  runBehavior = "doc_recall";
  const explZeta = await documents.startExplanation(created.document.id, selZeta.selection.id);
  activeExplId = explZeta.id;
  assert.equal(explZeta.marker.category, "abbreviation");
  assert.equal(explZeta.marker.mentionId, "doc-mention-zeta");
  await waitFor(() => store.getResearchDocumentExplanation(explZeta.id), (item) => item.status === "completed");
  const doneZeta = store.getResearchDocumentExplanation(explZeta.id)!;

  assert.match(doneZeta.content, /吞吐量除以延迟/);
  assert.equal(seenHops.length, 2);
  assert.match(seenHops[0]!.system1, /【当前关联文档章节目录/);
  assert.match(seenHops[0]!.userContent, /"category":"abbreviation"/);
  assert.equal(seenHops[0]!.userContent.includes('"markerKind"'), false);
  assert.match(seenHops[0]!.userContent, /"sections":\["2"\]/);
  assert.deepEqual(seenActivityEvents, [
    { target: "primary", activeToolLabel: "查阅文档" },
    { target: "primary", activeToolLabel: undefined },
  ]);
  assert.equal(snapshotDuringTool?.explanation.activeToolLabel, "查阅文档");
  assert.equal(saveCallsDuringActivity, 0, "document explanation activity MUST perform zero SQLite writes");
  assert.ok(doneZeta.processSteps?.some((s) => s.kind === "tool_call" && s.toolName === "read_document_sections" && s.status === "completed"));
  assert.ok(doneZeta.processSteps?.some((s) => s.kind === "tool_result" && s.toolName === "read_document_sections" && s.status === "completed"));
  assert.equal(documents.getExplanationSnapshot(explZeta.id).explanation.activeToolLabel, undefined);

  // 2) growExplanation aligns task.id === explanation.id
  const grownNode = await documents.growExplanation(explZeta.id, "grow-zeta-1");
  const grownTasks = store.listResearchTasksByNode(grownNode.id);
  assert.equal(grownTasks.length, 1);
  assert.equal(grownTasks[0]!.id, explZeta.id, "growExplanation MUST set task.id === explanation.id for diagnostics linkage");

  // 3) Pure manual selection omits category; failure persists finalized processSteps; retry clears processSteps
  seenHops.length = 0;
  runBehavior = "fail_after_tool";
  const plainWord = "高负载";
  const plainStart = ch3Block.text.indexOf(plainWord);
  const selPlain = await selections.createSelection(created.document.sessionId, {
    nodeId: created.document.rootNodeId,
    anchor: {
      kind: "snapshot",
      contentSnapshotId: zhSnap.id,
      blockId: ch3Block.id,
      startOffset: plainStart,
      endOffset: plainStart + plainWord.length,
      exact: plainWord,
      location: { contentId: ch3Block.id, bodyVersionId: zhSnap.id, sourceRange: { startOffset: plainStart, endOffset: plainStart + plainWord.length }, exact: plainWord },
    },
  }, "sel-plain");
  const explPlain = await documents.startExplanation(created.document.id, selPlain.selection.id);
  await waitFor(() => store.getResearchDocumentExplanation(explPlain.id), (item) => item.status === "failed");
  const failedPlain = store.getResearchDocumentExplanation(explPlain.id)!;
  assert.equal(seenHops[0]!.userContent.includes('"category"'), false, "pure manual document selection must omit category");
  assert.equal(failedPlain.processSteps?.length, 2);

  runBehavior = "manual_plain";
  const retriedPlain = await documents.retryExplanation(explPlain.id);
  assert.equal(retriedPlain.processSteps, undefined, "retryExplanation MUST clear stale processSteps");
  await waitFor(() => store.getResearchDocumentExplanation(explPlain.id), (item) => item.status === "completed");
  assert.equal(store.getResearchDocumentExplanation(explPlain.id)?.processSteps, undefined);
});
