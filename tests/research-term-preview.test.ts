import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { get as httpGet } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DEFAULT_PERSONALIZATION, TERM_MARKER_EXTRACTION_PROMPT_VERSION, deriveBodyVersion, deriveMessageBlocks, researchBodyVersionId, type ResearchMessageRecord, type ResearchNodeRecord, type ResearchTaskRecord, type TermMarker } from "@clew/capture-contracts";
import type { NodeGrowthAccepted, ResearchNodeView, ResearchTermPreviewAccepted, ResearchTermPreviewRecord } from "@clew/capture-contracts";
import {
  CaptureService,
  NodeContextChatService,
  ResearchSessionService,
  LocalAuth,
  TERM_PREVIEW_PROMPT_VERSION,
  type ResearchGenerationRequest,
  SqliteStore,
  MemoryStore,
  createApiServer,
  type ApiServerOptions,
  detectTermMarkers,
  termPreviewMarkerKey,
  type ResearchGenerationProvider,
  type ResearchTermMarkerExtractionProvider,
} from "@clew/api";
import { ChatGptPlanResponsesProvider, FakeProvider, ModelGateway, ModelProviderHttpError } from "@clew/model-gateway";
import { markdownStableVisibleText, projectMarkdownDocument, projectMarkdownSourceRange, resolveMarkdownVisibleRange } from "@clew/markdown-projection";
import { listenOnFetchSafePort } from "./test-http-server.js";
import { NodeGrowthService } from "../apps/api/dist/deep-research.js";
import { buildTermMentionSelection } from "../apps/api/dist/term-preview.js";

interface HarnessOptions {
  modelGateway?: ModelGateway;
  memoryStore?: boolean;
  provider?: ResearchGenerationProvider;
  termMarkerExtractionProvider?: ResearchTermMarkerExtractionProvider;
  autoRunResearchTasks?: boolean;
  sse?: ApiServerOptions["sse"];
}

test("insight keeps its kind through extraction, shared explanation, child creation, hide and restore", async t => {
  const requests: ResearchGenerationRequest[] = [];
  const insight = "模型能力增强可能使部分流程失去必要性";
  const answer = "只为弥补模型错误而增加的步骤可能减少；责任确认仍取决于操作后果。";
  let extractionCalls = 0;
  const h = await createHarness({ autoRunResearchTasks: false, provider: providerWithAnswer(answer, requests),
    termMarkerExtractionProvider: { provider: "kinds", model: "kinds", async extractTermMarkers(input) {
      extractionCalls++;
      return JSON.stringify({ currentTopicNames: [], entities: [
        { entityId: "rest", markerKind: "concept", name: "REST", aliases: [], category: "abbreviation", description: "接口风格",
          explorationQuestion: "REST 的约束是什么？", mentions: [{ blockOrdinal: 0, text: "REST" }] },
        { entityId: "impact", markerKind: "insight", name: insight, aliases: [], category: "concept", description: "能力变化与流程必要性",
          explorationQuestion: "哪些流程可省，哪些仍然必要？", mentions: [{ blockOrdinal: 0, text: insight }] },
      ].filter(e => input.blocks.some(b => b.text.includes(e.name))) });
    } },
  });
  t.after(() => h.close());
  await h.service.updateWeakMarkerSettings({ concept: true, insight: true });
  const source = await createCompletedAssistant(h, `REST 用于接口设计。${insight}。`, "哪些产品投入仍有价值？");
  const task = h.store.listResearchTasksByNode(source.node.id).find(t => t.outputMessageId === source.assistant.id)!;
  await h.service.termMarkers.enqueueForResearchTask(task, true);
  const extraction = await h.service.termMarkers.reviewForResearchTask(task);
  const marker = extraction!.markers.find(m => m.markerKind === "insight")!;
  assert.ok(marker); assert.equal(h.store.getResearchTermEntity(marker.entityId!)?.markerKind, "insight");
  const started = await h.service.termPreviews.start(source.node.id, { messageId: source.assistant.id, marker }, randomUUID());
  await h.service.termPreviews.processTask(started.preview.id);
  const previewContent = requests.at(-1)!.messages[0]!.content;
  assert.ok(previewContent.startsWith(`解释一下「${insight}」。`));
  assert.ok(previewContent.includes('<attachment title="选中位置及局部原文语境">'));
  assert.equal(previewContent.includes('"sourceBody"'), false, "T1 removes whole-body sourceBody from term preview");
  const grown = await h.service.nodeGrowth.startChildNodeFromTermPreview(started.preview.id, randomUUID());
  assert.equal(grown.node.termConcept?.markerKind, "insight");
  assert.equal(h.store.getResearchMessage(grown.task.outputMessageId)?.content, answer);
  await h.service.updateWeakMarkerSettings({ concept: false, insight: false });
  assert.deepEqual((await h.service.getResearchNodeView(source.node.id)).termDetections![source.assistant.id]!.terms, []);
  await assert.rejects(h.service.termPreviews.start(source.node.id, { messageId: source.assistant.id, marker }, randomUUID()), /已关闭/);
  assert.equal(h.store.getResearchNode(grown.node.id)?.id, grown.node.id);
  await h.service.updateWeakMarkerSettings({ concept: false, insight: true });
  const shown = (await h.service.getResearchNodeView(source.node.id)).termDetections![source.assistant.id]!.terms;
  assert.equal(shown.length, 1); assert.equal(shown[0]!.markerKind, "insight");
  const reopened = await h.service.termPreviews.start(source.node.id, { messageId: source.assistant.id, marker: shown[0]! }, randomUUID());
  assert.equal(reopened.preview.conceptNodeId, grown.node.id);
  assert.equal(reopened.preview.content, answer);
  assert.equal(requests.length, 1); assert.equal(extractionCalls, 1);
});

async function createHarness(options: HarnessOptions = {}) {
  const root = await mkdtemp(join(tmpdir(), "clew-term-preview-"));
  const store = options.memoryStore ? new MemoryStore() : new SqliteStore(join(root, "clew.sqlite"));
  await store.init();
  const auth = new LocalAuth(store);
  const token = `term-preview-${randomUUID()}`;
  await auth.registerTrustedToken(token, "term-preview-test");
  const provider = options.provider ? {
    ...options.provider,
    resolveTaskRoute: options.provider.resolveTaskRoute ?? (async () => ({
      provider: options.provider!.provider,
      model: options.provider!.model,
      thinkingEnabled: false,
      nativeWebSearchSupported: false,
    })),
    streamDirectChat: options.provider.streamDirectChat ?? (async function* (input) {
      const session = store.getResearchSession(input.task.sessionId);
      if (!session) throw new Error("Research session not found");
      yield* options.provider!.generate!({ session, messages: input.messages, taskId: input.task.id, webSearchMode: "off" });
      input.onDone({ model: options.provider!.model, finishReason: "stop" });
    }),
  } satisfies ResearchGenerationProvider : undefined;
  const service = new CaptureService(store, join(root, "artifacts"), options.modelGateway, {
    autoRunRecentOrganization: false,
    autoRunResearchTasks: options.autoRunResearchTasks ?? true,
    autoRunResearchImports: false,
    researchProvider: provider,
    termMarkerExtractionProvider: options.termMarkerExtractionProvider,
  });
  const server = createApiServer(service, auth, options.sse ? { sse: options.sse } : undefined);
  await listenOnFetchSafePort(server);
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Server did not bind");
  return {
    root, store, service, server, token, base: `http://127.0.0.1:${address.port}`,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
  };
}

function headers(token: string, key?: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    ...(key ? { "Idempotency-Key": key } : {}),
  };
}

async function postJson(base: string, token: string, path: string, body: unknown, key?: string): Promise<Response> {
  return fetch(`${base}${path}`, { method: "POST", headers: headers(token, key), body: JSON.stringify(body) });
}

async function waitForPreview(base: string, token: string, previewId: string, status: "completed" | "failed") {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const response = await fetch(`${base}/v1/research-term-preview-tasks/${previewId}`, { headers: headers(token) });
    assert.equal(response.status, 200);
    const preview = await response.json() as { status: string; [key: string]: unknown };
    if (preview.status === status) return preview;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Term preview did not reach ${status}`);
}

async function waitForTask(base: string, token: string, taskId: string, status: "completed" | "failed") {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const response = await fetch(`${base}/v1/research-tasks/${taskId}`, { headers: headers(token) });
    assert.equal(response.status, 200);
    const task = await response.json() as { status: string; [key: string]: unknown };
    if (task.status === status) return task;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Research task did not reach ${status}`);
}

function providerWithAnswer(answer: string, requests: ResearchGenerationRequest[]) : ResearchGenerationProvider {
  return {
    provider: "term-preview-provider",
    model: "term-preview-model",
    async *generate(request) {
      requests.push(structuredClone(request));
      yield answer.slice(0, Math.ceil(answer.length / 2));
      await new Promise<void>((resolve) => setImmediate(resolve));
      yield answer.slice(Math.ceil(answer.length / 2));
    },
  };
}

test("term preview marker identity is scoped to the current body version", () => {
  const messageId = "versioned-answer";
  const oldMarker = detectTermMarkers("REST is the old answer.", messageId).find((candidate) => candidate.text === "REST");
  const newMarker = detectTermMarkers("REST is the rewritten answer.", messageId).find((candidate) => candidate.text === "REST");
  assert.ok(oldMarker?.location);
  assert.ok(newMarker?.location);
  assert.notEqual(oldMarker.location.bodyVersionId, newMarker.location.bodyVersionId);
  assert.notEqual(termPreviewMarkerKey(messageId, oldMarker), termPreviewMarkerKey(messageId, newMarker));
});

function extractionProvider(entries: Array<{ text: string; entityId: string; occurrence?: number }>): ResearchTermMarkerExtractionProvider {
  return {
    provider: "term-marker-extraction-fake",
    model: "term-marker-extraction-1",
    async extractTermMarkers(input) {
      const mentions = entries.flatMap((entry) => {
        const occurrence = entry.occurrence ?? 0;
        for (const block of input.blocks) {
          let startOffset = -1;
          let from = 0;
          for (let index = 0; index <= occurrence; index += 1) {
            startOffset = block.text.indexOf(entry.text, from);
            if (startOffset < 0) break;
            from = startOffset + entry.text.length;
          }
          if (startOffset >= 0) return [{
            blockOrdinal: block.ordinal,
            startOffset,
            endOffset: startOffset + entry.text.length,
            text: entry.text,
            category: "abbreviation",
            entityId: entry.entityId,
            explorationQuestion: `How does ${entry.text} work in this context?`,
          }];
        }
        return [];
      });
      return JSON.stringify({ currentTopicNames: [], mentions });
    },
  };
}

async function waitForTermMarkerTask(store: SqliteStore, messageId: string) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const task = store.getResearchTermMarkerTaskByMessage(messageId);
    if (task?.status === "completed") return task;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Term marker extraction did not complete");
}

async function persistMarkerTask(store: SqliteStore, message: ResearchMessageRecord, markers: readonly TermMarker[]) {
  const bodyVersion = deriveBodyVersion({
    messageId: message.id, nodeId: message.nodeId ?? message.sessionId, content: message.content,
    origin: "backfill", createdAt: message.updatedAt,
  });
  await store.createResearchBodyVersion(bodyVersion);
  const blocks = deriveMessageBlocks(message.content);
  const located = markers.flatMap((marker) => {
    const block = blocks[marker.blockOrdinal];
    if (!block || block.text.slice(marker.startOffset, marker.endOffset) !== marker.text) return [];
    const startOffset = block.startOffset + marker.startOffset;
    const endOffset = block.startOffset + marker.endOffset;
    return [{ ...marker, location: {
      contentId: message.id, bodyVersionId: bodyVersion.id,
      sourceRange: { startOffset, endOffset }, exact: marker.text,
    } }];
  });
  return store.upsertResearchTermMarkerTask({
    id: `marker-task:${message.id}`, sessionId: message.sessionId, nodeId: message.nodeId ?? message.sessionId,
    messageId: message.id, bodyVersionId: bodyVersion.id, generationAttempt: 1, status: "completed",
    retryable: false, fullReviewRequested: true, processedBlockKeys: [], markers: located,
    promptVersion: TERM_MARKER_EXTRACTION_PROMPT_VERSION,
    attempts: 1, createdAt: message.createdAt, updatedAt: message.updatedAt, completedAt: message.updatedAt,
  });
}

async function createCompletedAssistant(harness: Awaited<ReturnType<typeof createHarness>>, content: string, question = "Explain the terms") {
  const session = await harness.service.research.createSession("Term preview session", randomUUID());
  const node = harness.store.getResearchNode(session.id);
  assert.ok(node);
  const now = new Date().toISOString();
  const inputMessage: ResearchMessageRecord = {
    id: randomUUID(), sessionId: session.id, nodeId: node.id, role: "user", content: question, status: "completed", createdAt: now, updatedAt: now,
  };
  const outputMessage: ResearchMessageRecord = {
    id: randomUUID(), sessionId: session.id, nodeId: node.id, role: "assistant", content, status: "completed", createdAt: now, updatedAt: now,
  };
  const task: ResearchTaskRecord = {
    id: randomUUID(), sessionId: session.id, nodeId: node.id, inputMessageId: inputMessage.id, outputMessageId: outputMessage.id,
    idempotencyKey: randomUUID(), status: "completed", retryable: false, promptVersion: "test", createdAt: now, updatedAt: now, completedAt: now,
  };
  await harness.store.createResearchTurnForNode(node, inputMessage, outputMessage, task);
  await persistMarkerTask(harness.store, outputMessage, detectTermMarkers(content, outputMessage.id));
  const view = await harness.service.getResearchNodeView(node.id);
  const assistant = view.messages.find((message: ResearchMessageRecord) => message.id === outputMessage.id);
  assert.ok(assistant);
  const markers = view.termDetections?.[assistant.id]?.terms ?? [];
  const marker = markers[0];
  assert.ok(marker);
  return { session, node, inputMessage, assistant, marker, markers };
}

async function appendCompletedAssistant(
  harness: Awaited<ReturnType<typeof createHarness>>,
  node: ResearchNodeRecord,
  content: string,
  confirmedEntityId?: string,
) {
  const now = new Date().toISOString();
  const inputMessage: ResearchMessageRecord = {
    id: randomUUID(), sessionId: node.sessionId, nodeId: node.id, role: "user", content: "Continue in this context", status: "completed", createdAt: now, updatedAt: now,
  };
  const outputMessage: ResearchMessageRecord = {
    id: randomUUID(), sessionId: node.sessionId, nodeId: node.id, role: "assistant", content, status: "completed", createdAt: now, updatedAt: now,
  };
  const task: ResearchTaskRecord = {
    id: randomUUID(), sessionId: node.sessionId, nodeId: node.id, inputMessageId: inputMessage.id, outputMessageId: outputMessage.id,
    idempotencyKey: randomUUID(), status: "completed", retryable: false, promptVersion: "test", createdAt: now, updatedAt: now, completedAt: now,
  };
  await harness.store.createResearchTurnForNode(node, inputMessage, outputMessage, task);
  await persistMarkerTask(harness.store, outputMessage, detectTermMarkers(content, outputMessage.id).map((marker) =>
    confirmedEntityId ? { ...marker, entityId: confirmedEntityId } : marker));
  const view = await harness.service.getResearchNodeView(node.id);
  const assistant = view.messages.find((message: ResearchMessageRecord) => message.id === outputMessage.id);
  assert.ok(assistant);
  const marker = view.termDetections?.[assistant.id]?.terms.find((candidate: TermMarker) => candidate.text === "REST");
  assert.ok(marker);
  return { assistant, marker };
}

test("opening a saved current-topic marker requires no new extraction or value review", async t => {
  let extractionCalls = 0;
  const harness = await createHarness({ autoRunResearchTasks: false,
    termMarkerExtractionProvider: { provider: "unused", model: "unused", async extractTermMarkers() {
      extractionCalls++; throw new Error("An open must only validate the saved source");
    } },
  });
  t.after(() => harness.close());
  const source = await createCompletedAssistant(harness, "REST describes an API design style.", "介绍一下 REST");
  const started = await harness.service.termPreviews.start(source.node.id, { messageId: source.assistant.id, marker: source.marker }, randomUUID());
  assert.equal(started.preview.messageId, source.assistant.id);
  assert.equal(extractionCalls, 0);
  assert.equal(harness.store.listChildNodes(source.node.id).length, 0);
});

test("cached current-topic previews grow from the saved position without another extraction", async t => {
  let extractionCalls = 0;
  const harness = await createHarness({ autoRunResearchTasks: false,
    termMarkerExtractionProvider: { provider: "unused", model: "unused", async extractTermMarkers() {
      extractionCalls++; throw new Error("Growth must only validate the saved source");
    } },
  });
  t.after(() => harness.close());
  const source = await createCompletedAssistant(harness, "REST describes an API design style.", "介绍一下 REST");
  const selection = buildTermMentionSelection(source.session, source.node, source.assistant, source.marker);
  const preview = await harness.store.createResearchTermPreview({
    id: randomUUID(), sessionId: source.session.id, nodeId: source.node.id, messageId: source.assistant.id,
    marker: source.marker, markerKey: termPreviewMarkerKey(source.assistant.id, source.marker),
    idempotencyKey: randomUUID(), selectionId: selection.id, status: "completed", retryable: false,
    content: "REST uses resource representations and a uniform interface.", promptVersion: TERM_PREVIEW_PROMPT_VERSION,
    createdAt: selection.createdAt, updatedAt: selection.createdAt, completedAt: selection.createdAt,
  }, selection);
  const response = await postJson(harness.base, harness.token, `/v1/research-term-previews/${preview.preview.id}/grow`, {}, randomUUID());
  assert.equal(response.status, 202);
  assert.equal(harness.store.listChildNodes(source.node.id).length, 1);
  assert.equal(extractionCalls, 0);
  const view = await harness.service.getResearchNodeView(source.node.id);
  assert.equal(view.termDetections?.[source.assistant.id]?.terms.length, source.markers.length);
});

test("concurrent opens reuse one position without another extraction and repeated growth reuses its node", async t => {
  const requests: ResearchGenerationRequest[] = [];
  let extractionCalls = 0;
  const harness = await createHarness({ autoRunResearchTasks: false,
    provider: providerWithAnswer("REST uses resource representations and a uniform interface.", requests),
    termMarkerExtractionProvider: { provider: "unused", model: "unused", async extractTermMarkers() {
      extractionCalls++; throw new Error("An open must only validate the saved source");
    } },
  });
  t.after(() => harness.close());
  const source = await createCompletedAssistant(harness, "REST describes one approach to API design.", "有哪些 API 设计方式？");
  const input = { messageId: source.assistant.id, marker: source.marker };
  const accepted = await Promise.all([harness.service.termPreviews.start(source.node.id, input, randomUUID()),
    harness.service.termPreviews.start(source.node.id, input, randomUUID())]);
  assert.equal(accepted[0]!.preview.id, accepted[1]!.preview.id);
  await harness.service.termPreviews.processTask(accepted[0]!.preview.id);
  const child = await harness.service.nodeGrowth.startChildNodeFromTermPreview(accepted[0]!.preview.id, randomUUID());
  const repeated = await harness.service.nodeGrowth.startChildNodeFromTermPreview(accepted[0]!.preview.id, randomUUID());
  assert.equal(repeated.node.id, child.node.id);
  assert.equal(extractionCalls, 0);
  assert.equal(requests.length, 1);
  assert.match(requests[0]!.messages[0]!.content, /有哪些 API 设计方式/);
});

test("formal term preview is persisted, grows once from the exact preview, and supports independent follow-up", async (t) => {
  const requests: ResearchGenerationRequest[] = [];
  const answer = "## REST\n\n" + "REST API explains how HTTP clients communicate with a service. ".repeat(30) + "\n\n必要条件必须保留在最后。";
  const mainAnswer = "REST API explains how HTTP clients communicate with a service.";
  let resolvePreviewSseConnected: (() => void) | undefined;
  const previewSseConnected = new Promise<void>((resolve) => {
    resolvePreviewSseConnected = resolve;
  });
  let gatedPreviewStream = false;
  const provider: ResearchGenerationProvider = {
    provider: "term-preview-provider",
    model: "term-preview-model",
    async *generate(request) {
      requests.push(structuredClone(request));
      const isPreview = Boolean(request.messages[0]?.content.includes("解释一下「"));
      const output = isPreview ? answer : mainAnswer;
      yield output.slice(0, Math.ceil(output.length / 2));
      if (isPreview && !gatedPreviewStream) {
        gatedPreviewStream = true;
        await previewSseConnected;
      } else {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      yield output.slice(Math.ceil(output.length / 2));
    },
  };
  const harness = await createHarness({ provider, modelGateway: new ModelGateway({ name: "context-fixture", defaultModel: "context-fixture",
    async complete() { return { model: "context-fixture", content: JSON.stringify({ selectedRoundIds: [], lookupRoundIds: [], adoptOrigin: false, sufficient: true, missingInformation: [], rationale: "This test uses the saved explanation only" }) }; },
  }, { model: "context-fixture" }), termMarkerExtractionProvider: extractionProvider([
    { text: "REST", entityId: "rest" },
  ]) });
  t.after(async () => {
    resolvePreviewSseConnected?.();
    await harness.close();
  });

  const sessionResponse = await postJson(harness.base, harness.token, "/v1/research-sessions", {}, randomUUID());
  assert.equal(sessionResponse.status, 201);
  const session = await sessionResponse.json() as { id: string };
  const turnResponse = await postJson(
    harness.base,
    harness.token,
    `/v1/research-sessions/${session.id}/messages`,
    { content: "Explain REST API and HTTP" },
    randomUUID(),
  );
  assert.equal(turnResponse.status, 202);
  const turn = await turnResponse.json() as { task: { id: string }; outputMessage: { id: string } };
  await waitForTask(harness.base, harness.token, turn.task.id, "completed");
  await waitForTermMarkerTask(harness.store, turn.outputMessage.id);

  const viewResponse = await fetch(`${harness.base}/v1/research-nodes/${session.id}`, { headers: headers(harness.token) });
  assert.equal(viewResponse.status, 200);
  const view = await viewResponse.json() as {
    messages: Array<{ id: string; role: string; status: string; content: string }>;
    termDetections?: Record<string, { terms: TermMarker[] }>;
  };
  const assistant = view.messages.find((message) => message.role === "assistant");
  assert.ok(assistant);
  const marker = view.termDetections?.[assistant.id]?.terms.find((candidate) => candidate.text === "REST");
  assert.ok(marker);

  const starts = await Promise.all([
    postJson(harness.base, harness.token, `/v1/research-nodes/${session.id}/term-previews`, { messageId: assistant.id, marker }, "preview-one"),
    postJson(harness.base, harness.token, `/v1/research-nodes/${session.id}/term-previews`, { messageId: assistant.id, marker }, "preview-two"),
  ]);
  assert.deepEqual(starts.map((response) => response.status), [202, 202]);
  const accepted = await starts[0].json() as { preview: { id: string; status: string }; selection: { id: string } };
  const repeated = await starts[1].json() as { preview: { id: string }; selection: { id: string } };
  assert.equal(repeated.preview.id, accepted.preview.id);
  assert.equal(repeated.selection.id, accepted.selection.id);

  const liveEventsResponse = await fetch(`${harness.base}/v1/research-term-preview-tasks/${accepted.preview.id}/events`, { headers: headers(harness.token) });
  assert.equal(liveEventsResponse.status, 200);
  const liveReader = liveEventsResponse.body!.getReader();
  const liveDecoder = new TextDecoder();
  let liveEvents = "";
  const firstEventChunk = await liveReader.read();
  if (!firstEventChunk.done) liveEvents += liveDecoder.decode(firstEventChunk.value, { stream: true });
  resolvePreviewSseConnected?.();
  while (true) {
    const nextEventChunk = await liveReader.read();
    if (nextEventChunk.done) break;
    liveEvents += liveDecoder.decode(nextEventChunk.value, { stream: true });
  }
  liveEvents += liveDecoder.decode();
  assert.match(liveEvents, /event: snapshot/);
  assert.match(liveEvents, /event: delta/);
  assert.match(liveEvents, /event: completed/);
  const liveSnapshotPayload = JSON.parse(liveEvents.match(/event: snapshot\ndata: ([^\n]+)\n/)![1]!) as { snapshotSeq?: number };
  assert.equal(typeof liveSnapshotPayload.snapshotSeq, "number");
  for (const match of liveEvents.matchAll(/event: delta\ndata: ([^\n]+)\n/g)) {
    const deltaPayload = JSON.parse(match[1]!) as Record<string, unknown>;
    assert.equal(Object.hasOwn(deltaPayload, "preview"), false, "term preview SSE delta must omit full preview");
    assert.equal(deltaPayload.target, "primary");
    assert.equal(typeof deltaPayload.offset, "number");
  }

  const completed = await waitForPreview(harness.base, harness.token, accepted.preview.id, "completed") as unknown as { content: string };
  assert.equal(completed.content, answer);
  assert.equal(requests.filter((request) => request.messages[0]?.content.includes("解释一下「")).length, 1);
  const previewPrompt = requests.find((request) => request.messages[0]?.content.includes("解释一下「"))?.messages[0]?.content ?? "";
  // 预览请求只生成干净正文，弱标记由独立任务处理。
  assert.doesNotMatch(previewPrompt, /层级越深|只根据给出的当前回答和父节点上下文作答/);
  assert.doesNotMatch(previewPrompt, /160–240 字|不得超过 280 字|320 字|绝对安全上限/);
  assert.ok(previewPrompt.startsWith(`解释一下「${marker.text}」。`));
  assert.doesNotMatch(previewPrompt, /只输出一个自然段/);
  assert.ok(previewPrompt.includes('<attachment title="选中位置及局部原文语境">'));
  assert.equal(previewPrompt.includes('"sourceBody"'), false);

  const eventsResponse = await fetch(`${harness.base}/v1/research-term-preview-tasks/${accepted.preview.id}/events`, { headers: headers(harness.token) });
  assert.equal(eventsResponse.status, 200);
  const events = await eventsResponse.text();
  assert.equal((events.match(/event: snapshot/g) ?? []).length, 1);
  assert.doesNotMatch(events, /event: delta|event: thinking_delta|event: completed/);
  const completedSnapshot = JSON.parse(events.match(/event: snapshot\ndata: ([^\n]+)\n/)![1]!) as {
    snapshotSeq: number;
    preview: { status: string; content: string };
  };
  assert.ok(completedSnapshot.snapshotSeq > 0);
  assert.equal(completedSnapshot.preview.status, "completed");
  assert.equal(completedSnapshot.preview.content, answer);

  await harness.store.updateResearchNodeComposerPreferences(session.id, { webSearchMode: "required", thinkingEnabled: true });
  const growResponse = await postJson(harness.base, harness.token, `/v1/research-term-previews/${accepted.preview.id}/grow`, {}, "term-grow-one");
  assert.equal(growResponse.status, 202);
  const grown = await growResponse.json() as { node: { id: string; originSelectionId?: string }; selection: { id: string }; outputMessage: { content: string; status: string }; task: { status: string } };
  assert.equal(grown.node.originSelectionId, grown.selection.id);
  assert.equal(grown.outputMessage.content, answer);
  assert.equal(grown.outputMessage.status, "completed");
  assert.equal(grown.task.status, "completed");
  const originSelection = harness.store.getResearchSelection(grown.selection.id);
  assert.equal(originSelection?.anchor.location?.bodyVersionId, marker.location?.bodyVersionId);
  assert.equal(requests.length, 2);
  assert.deepEqual(harness.store.getResearchNode(grown.node.id)?.composerPreferences, { webSearchMode: "on_demand", thinkingEnabled: false });

  // 已展开的 REST 被去重；抽取器未选择的 API/HTTP 保持原文。
  const childViewResponse = await fetch(`${harness.base}/v1/research-nodes/${grown.node.id}`, { headers: headers(harness.token) });
  assert.equal(childViewResponse.status, 200);
  const childView = await childViewResponse.json() as {
    messages: Array<{ id: string; role: string }>;
    termDetections?: Record<string, { terms: TermMarker[] }>;
  };
  const grownAssistant = childView.messages.find((message) => message.role === "assistant");
  assert.ok(grownAssistant);
  await waitForTermMarkerTask(harness.store, grownAssistant.id);
  assert.deepEqual(childView.termDetections?.[grownAssistant.id]?.terms, []);

  const repeatedGrow = await postJson(harness.base, harness.token, `/v1/research-term-previews/${accepted.preview.id}/grow`, {}, "term-grow-two");
  assert.equal(repeatedGrow.status, 202);
  const repeatedGrown = await repeatedGrow.json() as { node: { id: string }; outputMessage: { content: string } };
  assert.equal(repeatedGrown.node.id, grown.node.id);
  assert.equal(repeatedGrown.outputMessage.content, answer);
  const concurrent = await Promise.all(["term-grow-three", "term-grow-four"].map((key) =>
    postJson(harness.base, harness.token, `/v1/research-term-previews/${accepted.preview.id}/grow`, {}, key)));
  for (const response of concurrent) {
    assert.equal(response.status, 202);
    assert.equal((await response.json() as { node: { id: string } }).node.id, grown.node.id);
  }
  assert.equal(harness.store.listChildNodes(session.id).length, 1);
  const mapResponse = await fetch(`${harness.base}/v1/research-map`, { headers: headers(harness.token) });
  const map = await mapResponse.json() as { nodes: Array<{ node: { id: string } }> };
  assert.ok(map.nodes.some(({ node }) => node.id === grown.node.id));

  const followUp = await postJson(harness.base, harness.token, `/v1/research-nodes/${grown.node.id}/messages`, { content: "Continue inside this term child" }, randomUUID());
  assert.equal(followUp.status, 202);
  const followUpTurn = await followUp.json() as { task: { id: string }; outputMessage: { id: string } };
  await waitForTask(harness.base, harness.token, followUpTurn.task.id, "completed");
  await waitForTermMarkerTask(harness.store, followUpTurn.outputMessage.id);
  const followUpMessages = requests.at(-1)!.messages;
  assert.ok(followUpMessages.some((message) => message.content === answer));
  assert.ok(followUpMessages.some((message) => message.role === "user"
    && message.content.startsWith("Continue inside this term child")));
  assert.ok(!followUpMessages.some((message) => message.content === "Explain REST API and HTTP"));
});

test("popup growth inherits current thinking and model without changing existing child preferences", async (t) => {
  for (const thinking of ["off", "on", "low", "high", "max"] as const) {
    await t.test(thinking, async (t) => {
      const h = await createHarness({ provider: providerWithAnswer("REST explanation.", []), autoRunResearchTasks: false });
      t.after(() => h.close());
      const source = await createCompletedAssistant(h, "REST is an architectural style.");
      const preview = await h.service.termPreviews.start(source.node.id, { messageId: source.assistant.id, marker: source.marker }, randomUUID());
      await h.service.termPreviews.processTask(preview.preview.id);
      const modelSelection = { connectionId: "current-parent-connection", modelId: "deepseek-v4-pro" };
      await h.store.updateResearchNodeComposerPreferences(source.node.id, {
        webSearchMode: "required", thinking, thinkingEnabled: thinking !== "off", modelSelection,
      });
      const path = `/v1/research-term-previews/${preview.preview.id}/grow`;
      const key = `term-growth:${preview.preview.id}`;
      const response = await postJson(h.base, h.token, path, {}, key);
      assert.equal(response.status, 202);
      const grown = await response.json() as NodeGrowthAccepted;
      const expected = { webSearchMode: "on_demand", thinking, thinkingEnabled: thinking !== "off", modelSelection };
      assert.deepEqual(grown.node.composerPreferences, expected);
      assert.deepEqual(h.store.getResearchNode(grown.node.id)?.composerPreferences, expected);
      assert.equal(grown.outputMessage.content, "REST explanation.");

      const independent = { webSearchMode: "off" as const, thinking: "low" as const, thinkingEnabled: true,
        modelSelection: { connectionId: "child-subscription", modelId: "gpt-6-astra" } };
      await h.store.updateResearchNodeComposerPreferences(grown.node.id, independent);
      await h.store.updateResearchNodeComposerPreferences(source.node.id, {
        webSearchMode: "required", thinking: "high", thinkingEnabled: true,
        modelSelection: { connectionId: "changed-parent-connection", modelId: "deepseek-flash" },
      });
      for (const repeatKey of [key, randomUUID()]) {
        const repeat = await postJson(h.base, h.token, path, {}, repeatKey);
        assert.equal(repeat.status, 202);
        const reopened = await repeat.json() as NodeGrowthAccepted;
        assert.equal(reopened.node.id, grown.node.id);
        assert.deepEqual(reopened.node.composerPreferences, independent);
        assert.equal(reopened.outputMessage.content, grown.outputMessage.content);
      }
      assert.equal(h.store.listChildNodes(source.node.id).length, 1);
      assert.deepEqual(h.store.getResearchNode(grown.node.id)?.composerPreferences, independent);
    });
  }
});

test("popup growth reads parent preferences after the awaited marker review", async (t) => {
  const h = await createHarness({ provider: providerWithAnswer("REST explanation.", []), autoRunResearchTasks: false });
  t.after(() => h.close());
  const source = await createCompletedAssistant(h, "REST is an architectural style.");
  const preview = await h.service.termPreviews.start(source.node.id, { messageId: source.assistant.id, marker: source.marker }, randomUUID());
  await h.service.termPreviews.processTask(preview.preview.id);
  const modelSelection = { connectionId: "subscription-after-review", modelId: "gpt-6-astra" };
  const growth = new NodeGrowthService(h.store, {
    research: h.service.research,
    async reviewTermMarker() {
      await h.store.updateResearchNodeComposerPreferences(source.node.id, {
        webSearchMode: "required", thinking: "max", thinkingEnabled: true, modelSelection,
      });
      return source.marker;
    },
  });
  const grown = await growth.startChildNodeFromTermPreview(preview.preview.id, randomUUID(), { messageId: source.assistant.id, marker: source.marker });
  assert.deepEqual(grown.node.composerPreferences, {
    webSearchMode: "on_demand", thinking: "max", thinkingEnabled: true, modelSelection,
  });
});

test("formal term growth rejects archived, trashed, stale sources and conflicting creation keys", async (t) => {
  const harness = await createHarness({ provider: providerWithAnswer("A completed explanation.", []), autoRunResearchTasks: false });
  t.after(() => harness.close());
  const fixture = await createCompletedAssistant(harness, "REST is the architectural style used by this service.");
  const started = await harness.service.termPreviews.start(fixture.node.id, { messageId: fixture.assistant.id, marker: fixture.marker }, randomUUID());
  const path = `/v1/research-term-previews/${started.preview.id}/grow`;
  assert.equal((await postJson(harness.base, harness.token, path, {}, randomUUID())).status, 202);
  await harness.service.termPreviews.processTask(started.preview.id);

  await harness.store.updateResearchSession(fixture.session.id, { status: "archived" });
  assert.equal((await postJson(harness.base, harness.token, path, {}, randomUUID())).status, 400);
  await harness.store.updateResearchSession(fixture.session.id, { status: "active" });

  await harness.service.nodeGrowth.createExplicitChildNode(fixture.node.id, { source: { kind: "direct" } }, "occupied-key");
  assert.equal((await postJson(harness.base, harness.token, path, {}, "occupied-key")).status, 409);

  const sourceTask = harness.store.listResearchTasksByNode(fixture.node.id).find((task) => task.inputMessageId === fixture.inputMessage.id)!;
  await harness.store.regenerateResearchTask(sourceTask);
  assert.ok(harness.store.claimResearchTask(sourceTask.id));
  await harness.store.appendResearchTaskDelta(sourceTask.id, "The answer has been rewritten.");
  await harness.store.completeResearchTask(sourceTask.id);
  assert.equal((await postJson(harness.base, harness.token, path, {}, randomUUID())).status, 400);
  await harness.store.trashResearchSession(fixture.session.id, new Date().toISOString());
  assert.equal((await postJson(harness.base, harness.token, path, {}, randomUUID())).status, 400);
  assert.equal(harness.store.listChildNodes(fixture.node.id).length, 2);
});

test("term children preserve already explored concepts without automatically continuing the chain", async (t) => {
  const explanations: Record<string, string> = {
    REST: "REST 把每种资源交由 API 操作。",
    API: "API 使用 HTTP 的请求消息传递参数。",
    HTTP: "HTTP 规定请求与响应格式，客户端发出请求，服务器返回状态和数据。",
  };
  const requests: ResearchGenerationRequest[] = [];
  const extractionInputs: Parameters<ResearchTermMarkerExtractionProvider["extractTermMarkers"]>[0][] = [];
  const extractor = extractionProvider(Object.keys(explanations).map((text) => ({ text, entityId: text })));
  const harness = await createHarness({
    provider: {
      provider: "term-chain", model: "term-chain",
      async *generate(request) {
        requests.push(request);
        const term = request.messages[0]!.content.match(/解释一下「([^」]+)」/)?.[1];
        assert.ok(term && explanations[term]);
        yield explanations[term];
      },
    },
    termMarkerExtractionProvider: {
      ...extractor,
      async extractTermMarkers(input) {
        extractionInputs.push(input);
        return extractor.extractTermMarkers(input);
      },
    },
  });
  t.after(() => harness.close());
  const root = await createCompletedAssistant(harness, "REST 通过 API 暴露资源，HTTP 负责传输。");
  let view = await harness.service.getResearchNodeView(root.node.id);
  const conceptPath: string[] = [];
  for (const term of ["REST", "API", "HTTP"]) {
    const assistant = view.messages.find((message) => message.role === "assistant")!;
    const marker = view.termDetections![assistant.id]!.terms.find((candidate) => candidate.text === term);
    assert.ok(marker, `${term} remains explorable even if it appeared in an ancestor answer`);
    const started = await harness.service.termPreviews.start(view.node.id, { messageId: assistant.id, marker }, randomUUID());
    await waitForPreview(harness.base, harness.token, started.preview.id, "completed");
    const growthPath = `/v1/research-term-previews/${started.preview.id}/grow`;
    const response = await postJson(harness.base, harness.token, growthPath, { mention: { messageId: assistant.id, marker } }, `term-growth:${started.preview.id}`);
    assert.equal(response.status, 202);
    const grown = await response.json() as NodeGrowthAccepted;
    assert.equal(grown.outputMessage.content, explanations[term]);
    const repeated = await postJson(harness.base, harness.token, growthPath, {}, `term-growth:${started.preview.id}`);
    assert.equal((await repeated.json() as NodeGrowthAccepted).node.id, grown.node.id);
    await waitForTermMarkerTask(harness.store, grown.outputMessage.id);
    conceptPath.push(term);
    assert.deepEqual(extractionInputs.at(-1)?.conceptPath, conceptPath);
    assert.equal(extractionInputs.at(-1)?.rootQuestion, "Explain the terms");
    assert.equal(extractionInputs.at(-1)?.nodeDepth, conceptPath.length);
    view = await harness.service.getResearchNodeView(grown.node.id);
    await harness.service.getResearchNodeView(grown.node.id);
    assert.equal(harness.store.getResearchTermMarkerTaskByMessage(grown.outputMessage.id)?.attempts, 1);
    assert.ok(view.termDetections![grown.outputMessage.id]!.terms.some(candidate => candidate.text === term));
  }
  const leaf = view.messages.find((message) => message.role === "assistant")!;
  assert.equal(view.termDetections![leaf.id]!.status, "ready");
  assert.deepEqual(view.termDetections![leaf.id]!.terms.map(marker => marker.text), ["HTTP"]);
  assert.equal(requests.length, 3);
  assert.equal(extractionInputs.length, 3);
  assert.ok(requests.at(-1)!.messages[0]!.content.startsWith("解释一下「HTTP」。"));
});

test("opening an existing preview child registers markers once and extraction failure preserves its answer", async (t) => {
  let extractionCalls = 0;
  const harness = await createHarness({
    autoRunResearchTasks: false,
    provider: providerWithAnswer("REST 的解释正文。", []),
    termMarkerExtractionProvider: {
      provider: "failing-extractor", model: "failing-extractor",
      async extractTermMarkers() { extractionCalls += 1; throw new Error("provider unavailable"); },
    },
  });
  t.after(() => harness.close());
  const fixture = await createCompletedAssistant(harness, "REST 是一种围绕资源和统一接口组织网络服务的架构风格。");
  const started = await harness.service.termPreviews.start(fixture.node.id, { messageId: fixture.assistant.id, marker: fixture.marker }, randomUUID());
  await harness.service.termPreviews.processTask(started.preview.id);
  const legacyGrowth = new NodeGrowthService(harness.store, { research: harness.service.research, autoRunTasks: false });
  const grown = await legacyGrowth.startChildNodeFromTermPreview(started.preview.id, randomUUID());
  assert.equal(harness.store.getResearchTermMarkerTaskByMessage(grown.outputMessage.id), undefined);
  await harness.store.updateResearchSession(fixture.session.id, { status: "archived" });
  await harness.service.getResearchNodeView(grown.node.id);
  assert.equal(harness.store.getResearchTermMarkerTaskByMessage(grown.outputMessage.id), undefined);
  await harness.store.updateResearchSession(fixture.session.id, { status: "active" });
  const pending = await harness.service.getResearchNodeView(grown.node.id);
  assert.equal(pending.termDetections![grown.outputMessage.id]!.status, "pending");
  const markerTask = harness.store.getResearchTermMarkerTaskByMessage(grown.outputMessage.id)!;
  await harness.service.termMarkers.processTask(markerTask.id);
  const view = await harness.service.getResearchNodeView(grown.node.id);
  const detection = view.termDetections![grown.outputMessage.id]!;
  assert.equal(detection.status, "failed");
  assert.equal(detection.taskId, markerTask.id);
  assert.deepEqual(detection.error, {
    code: "provider_error",
    message: "可探索内容识别失败，请稍后重新识别。",
    settingsRequired: false,
  });
  assert.equal(detection.canRetry, true);
  assert.equal(view.messages.find((message) => message.id === grown.outputMessage.id)?.content, "REST 的解释正文。");
  assert.equal(view.tasks[0]?.status, "completed");
  await harness.service.getResearchNodeView(grown.node.id);
  assert.equal(harness.store.getResearchTermMarkerTask(markerTask.id)?.status, "failed");
  assert.equal(extractionCalls, 1);
});

test("repeated mentions expose each entrance and repeated opens of one position reuse its task", async (t) => {
  const harness = await createHarness({ autoRunResearchTasks: false });
  t.after(() => harness.close());
  const fixture = await createCompletedAssistant(
    harness,
    "REST appears in this explanation, and REST appears again with enough surrounding context for detection.",
  );
  const mentions = fixture.markers.filter((marker: TermMarker) => marker.text === "REST");
  assert.equal(mentions.length, 2);

  const first = await harness.service.termPreviews.start(
    fixture.node.id,
    { messageId: fixture.assistant.id, marker: mentions[0]! },
    "same-entity-first",
  );
  const second = await harness.service.termPreviews.start(
    fixture.node.id,
    { messageId: fixture.assistant.id, marker: mentions[0]! },
    "same-entity-second",
  );
  assert.equal(second.preview.id, first.preview.id);
});

test("same-named mentions in different messages keep independent previews without identity verification", async (t) => {
  const checks: Array<{ left: { context: string }; right: { context: string } }> = [];
  const provider: ResearchGenerationProvider = {
    provider: "term-identity-provider",
    model: "term-identity-model",
    async *generate() { yield "preview"; },
    async verifyTermIdentity(input) {
      checks.push(structuredClone(input));
      return true;
    },
  };
  const harness = await createHarness({ provider, autoRunResearchTasks: false });
  t.after(() => harness.close());

  const first = await createCompletedAssistant(harness, "REST is discussed as the architectural style used by this service.");
  const firstPreview = await harness.service.termPreviews.start(
    first.node.id,
    { messageId: first.assistant.id, marker: first.marker },
    "same-node-first-message",
  );
  const second = await appendCompletedAssistant(
    harness,
    first.node,
    "In this same service discussion, REST continues to describe that architectural style.",
  );
  const reused = await harness.service.termPreviews.start(
    first.node.id,
    { messageId: second.assistant.id, marker: second.marker },
    "same-node-second-message",
  );

  assert.notEqual(reused.preview.id, firstPreview.preview.id);
  assert.equal(checks.length, 0);
});

test("different source meanings get independent previews without a verification call", async (t) => {
  let checks = 0;
  const provider: ResearchGenerationProvider = {
    provider: "term-identity-provider",
    model: "term-identity-model",
    async *generate() { yield "preview"; },
    async verifyTermIdentity() {
      checks += 1;
      return false;
    },
  };
  const harness = await createHarness({ provider, autoRunResearchTasks: false });
  t.after(() => harness.close());

  const first = await createCompletedAssistant(harness, "REST is the architectural style used by this service.");
  const firstPreview = await harness.service.termPreviews.start(
    first.node.id,
    { messageId: first.assistant.id, marker: first.marker },
    "different-meaning-first",
  );
  const second = await appendCompletedAssistant(
    harness,
    first.node,
    "The speaker said REST to mean taking a break after the deployment.",
  );
  const independent = await harness.service.termPreviews.start(
    first.node.id,
    { messageId: second.assistant.id, marker: second.marker },
    "different-meaning-second",
  );

  assert.notEqual(independent.preview.id, firstPreview.preview.id);
  assert.equal(checks, 0);
});

test("unexpanded previews in different nodes keep their local explanations", async (t) => {
  let checks = 0;
  const provider: ResearchGenerationProvider = {
    provider: "term-identity-provider",
    model: "term-identity-model",
    async *generate() { yield "preview"; },
    async verifyTermIdentity() {
      checks += 1;
      return true;
    },
  };
  const harness = await createHarness({ provider, autoRunResearchTasks: false });
  t.after(() => harness.close());

  const root = await createCompletedAssistant(harness, "REST is the architectural style used by the root-node discussion.");
  const rootPreview = await harness.service.termPreviews.start(
    root.node.id,
    { messageId: root.assistant.id, marker: root.marker },
    "root-node-preview",
  );
  const now = new Date().toISOString();
  const child: ResearchNodeRecord = {
    id: randomUUID(), sessionId: root.session.id, parentNodeId: root.node.id, status: "active", createdAt: now, updatedAt: now,
  };
  await harness.store.createResearchNode(child, randomUUID());
  const childMessage = await appendCompletedAssistant(
    harness,
    child,
    "REST appears in this child node and needs an explanation fitted to the child context.",
  );
  const childPreview = await harness.service.termPreviews.start(
    child.id,
    { messageId: childMessage.assistant.id, marker: childMessage.marker },
    "child-node-preview",
  );

  assert.notEqual(childPreview.preview.id, rootPreview.preview.id);
  assert.equal(checks, 0);
});

test("extraction concept candidates preserve positions without reusing their explanations or nodes", async (t) => {
  const requests: ResearchGenerationRequest[] = [];
  let originalConceptNodeId: string | undefined;
  let identityChecks = 0;
  const extractionInputs: Parameters<ResearchTermMarkerExtractionProvider["extractTermMarkers"]>[0][] = [];
  const harness = await createHarness({
    autoRunResearchTasks: false,
    provider: {
      ...providerWithAnswer("REST is an architectural style for resource-oriented services.", requests),
      async verifyTermIdentity(input) {
        identityChecks += 1;
        return input.right.text === "Representational State Transfer"
          || (input.right.text === "REST" && input.right.context.includes("architecture"));
      },
    },
    termMarkerExtractionProvider: {
      provider: "concept-extraction", model: "concept-extraction",
      async extractTermMarkers(input) {
        extractionInputs.push(input);
        const block = input.blocks[0]!;
        const text = ["Representational State Transfer", "REST service"].find((name) => block.text.includes(name)) ?? "REST";
        const existing = input.concepts?.find((concept) => concept.nodeId === originalConceptNodeId);
        const startOffset = block.text.indexOf(text);
        return JSON.stringify({ currentTopicNames: [], mentions: [{
          text, category: "abbreviation", entityId: "rest", blockOrdinal: block.ordinal,
          explorationQuestion: "How is this meaning used in context?",
          startOffset, endOffset: startOffset + text.length,
          ...(!block.text.includes("taking a break") && existing ? { conceptNodeId: existing.nodeId } : {}),
        }] });
      },
    },
  });
  t.after(() => harness.close());
  const root = await createCompletedAssistant(harness, "REST describes this service architecture.");
  const initial = await harness.service.termPreviews.start(root.node.id, { messageId: root.assistant.id, marker: root.marker }, randomUUID());
  await harness.service.termPreviews.processTask(initial.preview.id);
  const concept = await harness.service.nodeGrowth.startChildNodeFromTermPreview(initial.preview.id, randomUUID());
  originalConceptNodeId = concept.node.id;
  const branch = await harness.service.nodeGrowth.createExplicitChildNode(root.node.id, { source: { kind: "direct" } }, randomUUID());

  for (const content of ["REST describes this architecture too.", "REST expands to Representational State Transfer in this service."]) {
    const source = await appendCompletedAssistant(harness, branch.node, content);
    const task = harness.store.listResearchTasksByNode(branch.node.id).find((item) => item.outputMessageId === source.assistant.id)!;
    const extraction = await harness.service.termMarkers.enqueueForResearchTask(task, true);
    await harness.service.termMarkers.processTask(extraction!.id);
    const marker = harness.store.getResearchTermMarkerTask(extraction!.id)!.markers[0]!;
    assert.equal(marker.conceptNodeId, concept.node.id, "The fixture deliberately retains the same original candidate");
    const preview = await harness.service.termPreviews.start(branch.node.id, { messageId: source.assistant.id, marker }, randomUUID());
    assert.equal(preview.preview.status, "queued");
    assert.equal(preview.preview.conceptNodeId, undefined);
    assert.equal(preview.preview.content, "");
    await harness.service.termPreviews.processTask(preview.preview.id);
    const opened = await harness.service.nodeGrowth.startChildNodeFromTermPreview(preview.preview.id, randomUUID(), { messageId: source.assistant.id, marker });
    assert.notEqual(opened.node.id, concept.node.id);
    assert.equal(opened.node.parentNodeId, branch.node.id);
    assert.equal(opened.selection?.nodeId, branch.node.id);
    await harness.service.nodeGrowth.startChildNodeFromTermPreview(preview.preview.id, randomUUID(), { messageId: source.assistant.id, marker });
  }
  assert.equal(requests.length, 3, "Each position requests its own explanation");
  assert.equal(identityChecks, 0, "Position ownership does not require a model identity check");
  assert.equal(extractionInputs.length, 2);
  assert.equal(extractionInputs[0]!.nameMatchedConceptNodeIds, undefined);
  const map = harness.service.nodeGrowth.getReadonlyGraphObservation();
  assert.equal(map.nodes.filter((item) => item.node.id === concept.node.id).length, 1);
  assert.deepEqual(map.appliedRelationshipKinds, ["parent-child", "fork"]);

  const related = await appendCompletedAssistant(harness, branch.node, "REST service is a running web service following this style.");
  const relatedTask = harness.store.listResearchTasksByNode(branch.node.id).find((item) => item.outputMessageId === related.assistant.id)!;
  const relatedExtraction = await harness.service.termMarkers.enqueueForResearchTask(relatedTask, true);
  await harness.service.termMarkers.processTask(relatedExtraction!.id);
  const relatedMarker = harness.store.getResearchTermMarkerTask(relatedExtraction!.id)!.markers[0]!;
  assert.equal(relatedMarker.conceptNodeId, concept.node.id, "the extraction proposed a related but distinct object");
  const corrected = await harness.service.termPreviews.start(branch.node.id, { messageId: related.assistant.id, marker: relatedMarker }, randomUUID());
  assert.equal(corrected.preview.conceptNodeId, undefined);
  await harness.service.termPreviews.processTask(corrected.preview.id);
  const separate = await harness.service.nodeGrowth.startChildNodeFromTermPreview(corrected.preview.id, randomUUID());
  assert.notEqual(separate.node.id, concept.node.id);
  assert.equal(identityChecks, 0);

  const homonym = await appendCompletedAssistant(harness, branch.node, "REST means taking a break in this sentence.");
  const homonymTask = harness.store.listResearchTasksByNode(branch.node.id).find((item) => item.outputMessageId === homonym.assistant.id)!;
  const queued = await harness.service.termMarkers.enqueueForResearchTask(homonymTask, true);
  await harness.service.termMarkers.processTask(queued!.id);
  const marker = harness.store.getResearchTermMarkerTask(queued!.id)!.markers[0]!;
  assert.equal(marker.conceptNodeId, undefined);
  const distinct = await harness.service.termPreviews.start(branch.node.id, { messageId: homonym.assistant.id, marker }, randomUUID());
  await harness.service.termPreviews.processTask(distinct.preview.id);
  const grown = await harness.service.nodeGrowth.startChildNodeFromTermPreview(distinct.preview.id, randomUUID());
  assert.notEqual(grown.node.id, concept.node.id);
});

test("concurrent growth from two branches preserves independent nodes and parents", async (t) => {
  const harness = await createHarness({
    autoRunResearchTasks: false,
    provider: {
      ...providerWithAnswer("REST is an architectural style.", []),
      async verifyTermIdentity(input) { return input.left.text === input.right.text; },
    },
  });
  t.after(() => harness.close());
  const root = await createCompletedAssistant(harness, "REST describes a service architecture.");
  const sibling = await harness.service.nodeGrowth.createExplicitChildNode(root.node.id, { source: { kind: "direct" } }, randomUUID());
  const second = await appendCompletedAssistant(harness, sibling.node, "REST also describes this service architecture.");
  const previews = [];
  for (const source of [{ nodeId: root.node.id, ...root }, { nodeId: sibling.node.id, ...second }]) {
    const accepted = await harness.service.termPreviews.start(source.nodeId, { messageId: source.assistant.id, marker: source.marker }, randomUUID());
    await harness.service.termPreviews.processTask(accepted.preview.id);
    previews.push(accepted.preview);
  }
  const results = await Promise.all(previews.map((preview) => harness.service.nodeGrowth.startChildNodeFromTermPreview(preview.id, randomUUID())));
  assert.notEqual(results[0]!.node.id, results[1]!.node.id);
  assert.equal(results[0]!.node.parentNodeId, root.node.id);
  assert.equal(results[1]!.node.parentNodeId, sibling.node.id);
  assert.equal(harness.store.listResearchNodes(root.session.id).length, 4);
  assert.equal(harness.store.listAllResearchEdges().every((edge) => edge.kind === "parent-child"), true);
  assert.equal(harness.store.getResearchTermPreview(previews[1]!.id)?.conceptNodeId, results[1]!.node.id);

  const restored = new SqliteStore(join(harness.root, "clew.sqlite"));
  await restored.init();
  try {
    assert.equal(restored.getResearchTermPreview(previews[1]!.id)?.conceptNodeId, results[1]!.node.id);
    assert.equal(restored.listAllResearchEdges().every((edge) => edge.kind === "parent-child"), true);
  } finally { restored.close(); }

  const other = await createCompletedAssistant(harness, "REST appears in a separate session.");
  const forged = await harness.service.termPreviews.start(other.node.id, {
    messageId: other.assistant.id, marker: { ...other.marker, conceptNodeId: results[0]!.node.id },
  }, randomUUID());
  assert.equal(forged.preview.conceptNodeId, undefined, "client-supplied bindings cannot cross session boundaries");
});

test("another position stays independent of a legacy node while its answer is regenerated", async (t) => {
  const harness = await createHarness({
    autoRunResearchTasks: false,
    provider: { ...providerWithAnswer("REST is an architectural style.", []), async verifyTermIdentity() { return true; } },
  });
  t.after(() => harness.close());
  const root = await createCompletedAssistant(harness, "REST describes a service architecture.");
  const initial = await harness.service.termPreviews.start(root.node.id, { messageId: root.assistant.id, marker: root.marker }, randomUUID());
  await harness.service.termPreviews.processTask(initial.preview.id);
  const preview = harness.store.getResearchTermPreview(initial.preview.id)!;
  const now = new Date().toISOString();
  const legacy: ResearchNodeRecord = {
    id: randomUUID(), sessionId: root.session.id, parentNodeId: root.node.id,
    originSelectionId: initial.selection.id, displayName: "Renamed legacy node", status: "active", createdAt: now, updatedAt: now,
  };
  const input: ResearchMessageRecord = { ...root.inputMessage, id: randomUUID(), nodeId: legacy.id };
  const output: ResearchMessageRecord = { ...root.assistant, id: randomUUID(), nodeId: legacy.id, content: preview.content };
  const task: ResearchTaskRecord = {
    id: randomUUID(), sessionId: root.session.id, nodeId: legacy.id, inputMessageId: input.id, outputMessageId: output.id,
    idempotencyKey: randomUUID(), status: "completed", retryable: false, promptVersion: preview.promptVersion, createdAt: now, updatedAt: now,
  };
  await harness.store.createResearchChildNode(root.node, legacy, initial.selection, input, output, task);
  const branch = await harness.service.nodeGrowth.createExplicitChildNode(root.node.id, { source: { kind: "direct" } }, randomUUID());
  const source = await appendCompletedAssistant(harness, branch.node, "REST describes this architecture too.");
  const linked = await harness.service.termPreviews.start(branch.node.id, { messageId: source.assistant.id, marker: source.marker }, randomUUID());
  assert.equal(linked.preview.conceptNodeId, undefined);
  assert.equal(linked.preview.content, "");
  await harness.service.termPreviews.processTask(linked.preview.id);
  const independentNode = await harness.service.nodeGrowth.startChildNodeFromTermPreview(linked.preview.id, randomUUID());
  assert.notEqual(independentNode.node.id, legacy.id);
  assert.equal(harness.store.getResearchMessage(output.id)?.content, preview.content);
  await harness.store.regenerateResearchTask(task, "fake", "fake", "direct-chat-v1");
  const reopened = await harness.service.termPreviews.start(branch.node.id, { messageId: source.assistant.id, marker: source.marker }, randomUUID());
  assert.equal(reopened.preview.content, preview.content);
  const opened = await harness.service.nodeGrowth.startChildNodeFromTermPreview(linked.preview.id, randomUUID());
  assert.equal(opened.node.id, independentNode.node.id);
  assert.equal(harness.store.listResearchNodes(root.session.id).length, 4);
  await harness.store.deleteResearchSession(root.session.id);
  assert.equal(harness.store.getResearchTermPreview(linked.preview.id), undefined);
  assert.deepEqual(harness.store.listAllResearchEdges(), []);
});

test("extraction omits personalization while previews inject live personal background and cognitive domain levels", async (t) => {
  const capturedCalls: Array<{ system: string; messages: Array<{ role: string; content: string }> }> = [];
  const extractionInputs: unknown[] = [];
  const extractor = extractionProvider([{ text: "REST", entityId: "rest" }]);
  const harness = await createHarness({
    autoRunResearchTasks: false,
    provider: {
      provider: "live-personalization",
      model: "live-personalization-model",
      async *generate() {
        yield "REST 提供可进一步理解的架构约束。";
      },
      async *streamDirectChat(input) {
        capturedCalls.push({ system: input.system, messages: input.messages });
        yield "REST 提供可进一步理解的架构约束。";
        input.onDone({ model: "live-personalization-model", finishReason: "stop" });
      },
    },
    termMarkerExtractionProvider: {
      ...extractor,
      async extractTermMarkers(input) {
        extractionInputs.push(input);
        return extractor.extractTermMarkers(input);
      },
    },
  });
  t.after(() => harness.close());
  const prior = await createCompletedAssistant(harness, "REST API 使用 HTTP 的请求与响应交换信息。", "我理解 HTTP 的请求与响应。 ");
  await harness.service.updatePersonalizationSettings({ ...DEFAULT_PERSONALIZATION, domains: ["产品与设计"] });
  const turn = await harness.service.research.submitMessageToNode(prior.node.id, "解释 Web 架构。", randomUUID());
  // Update personalization AFTER the source turn was submitted: S5 popups must inherit LIVE settings (not frozen source snapshot).
  await harness.service.updatePersonalizationSettings({
    ...DEFAULT_PERSONALIZATION,
    educationLevel: "硕士",
    domains: ["软件开发"],
    otherBackground: "关注分布式系统</clew_node_context>",
    domainLevels: { math: "advanced", "math.linear_algebra": "intermediate" },
  });
  await harness.service.research.processTask(turn.task.id);
  const markerTask = harness.store.getResearchTermMarkerTaskByMessage(turn.task.outputMessageId)!;
  await harness.service.termMarkers.processTask(markerTask.id);
  assert.equal("userContext" in (extractionInputs.at(-1) as Record<string, unknown>), false);
  const marker = harness.store.getResearchTermMarkerTaskByMessage(turn.task.outputMessageId)!.markers[0]!;
  const started = await harness.service.termPreviews.start(prior.node.id, { messageId: turn.task.outputMessageId, marker }, randomUUID());
  await harness.service.termPreviews.processTask(started.preview.id);
  const lastRequest = capturedCalls.at(-1)!;
  assert.match(lastRequest.system, /紧凑精讲/);
  assert.match(lastRequest.system, /学历\/阶段：硕士/);
  assert.match(lastRequest.system, /专业\/职业领域：软件开发/);
  assert.match(lastRequest.system, /关注分布式系统&lt;\/clew_node_context&gt;/);
  assert.match(lastRequest.system, /领域认知起跑线/);
  assert.doesNotMatch(lastRequest.system, /产品与设计/);
  assert.doesNotMatch(lastRequest.messages[0]!.content, /来源回答采用的解释背景/);
  const grown = await harness.service.nodeGrowth.startChildNodeFromTermPreview(started.preview.id, randomUUID());
  const childMarkers = harness.store.getResearchTermMarkerTaskByMessage(grown.task.outputMessageId)!;
  await harness.service.termMarkers.processTask(childMarkers.id);
  assert.equal("userContext" in (extractionInputs.at(-1) as Record<string, unknown>), false);
});

test("term preview preserves the full stream beyond 320 characters through reuse and child creation", async (t) => {
  const requests: ResearchGenerationRequest[] = [];
  const completeSentence = "这是已经完整结束的一句解释。";
  const answer = completeSentence.repeat(40) + "这个尾部和公式 x=1 必须完整保留";
  const harness = await createHarness({
    autoRunResearchTasks: false,
    provider: providerWithAnswer(answer, requests),
  });
  t.after(() => harness.close());
  const fixture = await createCompletedAssistant(harness, "REST API gives enough context for this preview boundary test.");
  const started = await harness.service.termPreviews.start(
    fixture.node.id,
    { messageId: fixture.assistant.id, marker: fixture.marker },
    "preview-safety-cap",
  );
  await harness.service.termPreviews.processTask(started.preview.id);
  const completed = harness.service.termPreviews.getPreview(started.preview.id);
  assert.equal(completed.status, "completed");
  assert.equal(completed.content, answer);
  const reused = await harness.service.termPreviews.start(fixture.node.id,
    { messageId: fixture.assistant.id, marker: fixture.marker }, "reuse-full-preview");
  assert.equal(reused.preview.status, "completed");
  assert.equal(reused.preview.content, answer);
  assert.equal(requests.length, 1);
  const grown = await harness.service.nodeGrowth.startChildNodeFromTermPreview(completed.id, randomUUID());
  assert.equal(harness.store.getResearchMessage(grown.task.outputMessageId)?.content, answer);
});

test("term preview failure keeps partial content, retries, and marks interrupted work after restart", async (t) => {
  const failingProvider: ResearchGenerationProvider = {
    provider: "term-preview-failing",
    model: "term-preview-failing-model",
    async *generate() {
      yield "partial preview";
      throw new Error("provider unavailable");
    },
  };
  const harness = await createHarness({ provider: failingProvider, autoRunResearchTasks: false });
  t.after(() => harness.close());
  const fixture = await createCompletedAssistant(harness, "REST API gives an HTTP integration example for this node.");
  const started = await harness.service.termPreviews.start(fixture.node.id, { messageId: fixture.assistant.id, marker: fixture.marker }, "failure-preview");
  await harness.service.termPreviews.processTask(started.preview.id);
  const failed = harness.service.termPreviews.getPreview(started.preview.id);
  assert.equal(failed.status, "failed");
  assert.equal(failed.retryable, true);
  assert.equal(failed.content, "partial preview");
  assert.equal(failed.error?.code, "provider_error");

  harness.service.research.setProvider({ ...failingProvider, async *streamDirectChat() { yield "recovered preview"; } });
  const retried = await harness.service.termPreviews.retryTask(started.preview.id);
  assert.equal(retried.status, "queued");
  await harness.service.termPreviews.processTask(started.preview.id);
  assert.equal(harness.service.termPreviews.getPreview(started.preview.id).content, "recovered preview");

  const databasePath = harness.store.getDataFilePath()!;
  const restartMarker = fixture.markers.find((marker: TermMarker) => marker.text === "HTTP");
  assert.ok(restartMarker);
  const interrupted = await harness.service.termPreviews.start(fixture.node.id, { messageId: fixture.assistant.id, marker: restartMarker }, "restart-preview");
  const claimed = harness.store.claimResearchTermPreview(interrupted.preview.id, "term-preview-failing", "term-preview-failing-model", TERM_PREVIEW_PROMPT_VERSION);
  assert.equal(claimed?.status, "running");
  await harness.store.appendResearchTermPreviewDelta(interrupted.preview.id, "saved before restart", claimed!.executionId);
  harness.store.close();

  const reopenedStore = new SqliteStore(databasePath);
  await reopenedStore.init();
  const reopened = new CaptureService(reopenedStore, join(harness.root, "artifacts-reopened"), undefined, {
    autoRunRecentOrganization: false,
    autoRunResearchTasks: false,
    researchProvider: failingProvider,
  });
  assert.equal(await reopened.termPreviews.resumeTasks(), 1);
  const restarted = reopened.termPreviews.getPreview(interrupted.preview.id);
  assert.equal(restarted.status, "failed");
  assert.equal(restarted.retryable, true);
  assert.equal(restarted.error?.code, "service_restarted");
  assert.equal(restarted.content, "saved before restart");
  reopenedStore.close();
});

test("same text with different answer-local identities in one answer gets separate previews without verification", async (t) => {
  let identityChecks = 0;
  const provider: ResearchGenerationProvider = {
    provider: "identity-split-provider",
    model: "identity-split-model",
    async *generate(request) {
      yield request.messages[0]?.content.includes("解释一下「")
        ? "preview"
        : "REST as an architectural style, while REST means taking a break.";
    },
    async verifyTermIdentity() {
      identityChecks += 1;
      return true;
    },
  };
  const harness = await createHarness({ provider, termMarkerExtractionProvider: extractionProvider([
    { text: "REST", entityId: "rest-style", occurrence: 0 },
    { text: "REST", entityId: "rest-break", occurrence: 1 },
  ]) });
  t.after(() => harness.close());

  const sessionResponse = await postJson(harness.base, harness.token, "/v1/research-sessions", {}, randomUUID());
  assert.equal(sessionResponse.status, 201);
  const session = await sessionResponse.json() as { id: string };
  const turnResponse = await postJson(
    harness.base,
    harness.token,
    `/v1/research-sessions/${session.id}/messages`,
    { content: "Explain the two meanings of REST" },
    randomUUID(),
  );
  assert.equal(turnResponse.status, 202);
  const turn = await turnResponse.json() as { task: { id: string }; outputMessage: { id: string } };
  await waitForTask(harness.base, harness.token, turn.task.id, "completed");
  await waitForTermMarkerTask(harness.store, turn.outputMessage.id);

  const viewResponse = await fetch(`${harness.base}/v1/research-nodes/${session.id}`, { headers: headers(harness.token) });
  assert.equal(viewResponse.status, 200);
  const view = await viewResponse.json() as {
    messages: Array<{ id: string; role: string }>;
    termDetections?: Record<string, { terms: TermMarker[] }>;
  };
  const assistant = view.messages.find((message) => message.role === "assistant");
  assert.ok(assistant);
  const mentions = view.termDetections?.[assistant.id]?.terms.filter((candidate) => candidate.text === "REST") ?? [];
  assert.equal(mentions.length, 2);
  assert.notEqual(mentions[0]?.entityId, mentions[1]?.entityId);

  const first = await postJson(harness.base, harness.token, `/v1/research-nodes/${session.id}/term-previews`, { messageId: assistant.id, marker: mentions[0] }, randomUUID());
  const second = await postJson(harness.base, harness.token, `/v1/research-nodes/${session.id}/term-previews`, { messageId: assistant.id, marker: mentions[1] }, randomUUID());
  assert.equal(first.status, 202);
  assert.equal(second.status, 202);
  const firstAccepted = await first.json() as { preview: { id: string } };
  const secondAccepted = await second.json() as { preview: { id: string } };
  assert.notEqual(secondAccepted.preview.id, firstAccepted.preview.id);
  // 同一回答内的复用只按回答内身份判断，不触发跨消息实体核验。
  assert.equal(identityChecks, 0);
});

test("an unavailable identity verifier cannot block independent position previews", async (t) => {
  let checks = 0;
  const provider: ResearchGenerationProvider = {
    provider: "term-identity-provider",
    model: "term-identity-model",
    async *generate() { yield "preview"; },
    async verifyTermIdentity() {
      checks += 1;
      throw new Error("verification provider unavailable");
    },
  };
  const harness = await createHarness({ provider, autoRunResearchTasks: false });
  t.after(() => harness.close());

  const first = await createCompletedAssistant(harness, "REST is the architectural style used by this service.");
  const firstPreview = await harness.service.termPreviews.start(
    first.node.id,
    { messageId: first.assistant.id, marker: first.marker },
    "verification-error-first",
  );
  const second = await appendCompletedAssistant(
    harness,
    first.node,
    "In this same service discussion, REST continues to describe that architectural style.",
  );
  const independent = await harness.service.termPreviews.start(
    first.node.id,
    { messageId: second.assistant.id, marker: second.marker },
    "verification-error-second",
  );

  // 核验失败一律视为不同实体：不复用、不污染新预览任务。
  assert.notEqual(independent.preview.id, firstPreview.preview.id);
  assert.equal(checks, 0);
});

test("same-node reuse is skipped entirely when no model is available for verification", async (t) => {
  const harness = await createHarness({ autoRunResearchTasks: false });
  t.after(() => harness.close());

  const first = await createCompletedAssistant(harness, "REST is the architectural style used by this service.");
  const firstPreview = await harness.service.termPreviews.start(
    first.node.id,
    { messageId: first.assistant.id, marker: first.marker },
    "model-missing-first",
  );
  const second = await appendCompletedAssistant(
    harness,
    first.node,
    "In this same service discussion, REST continues to describe that architectural style.",
  );
  const independent = await harness.service.termPreviews.start(
    first.node.id,
    { messageId: second.assistant.id, marker: second.marker },
    "model-missing-second",
  );

  // 模型不可用时不复用：为当前提及创建独立的预览任务（生成失败由任务自身承载）。
  assert.notEqual(independent.preview.id, firstPreview.preview.id);
});

test("body, markers, and completed preview survive a process restart", async (t) => {
  const previewAnswer = "REST API explains how HTTP clients communicate with a service.";
  const mainAnswer = "REST API explains how HTTP clients communicate with a service.";
  const provider: ResearchGenerationProvider = {
    provider: "restart-consistency-provider",
    model: "restart-consistency-model",
    async *generate(request) {
      yield request.messages[0]?.content.includes("解释一下「") ? previewAnswer : mainAnswer;
    },
  };
  const harness = await createHarness({ provider, termMarkerExtractionProvider: extractionProvider([
    { text: "REST", entityId: "rest" },
    { text: "HTTP", entityId: "http" },
  ]) });
  t.after(() => harness.close());

  const sessionResponse = await postJson(harness.base, harness.token, "/v1/research-sessions", {}, randomUUID());
  assert.equal(sessionResponse.status, 201);
  const session = await sessionResponse.json() as { id: string };
  const turnResponse = await postJson(
    harness.base,
    harness.token,
    `/v1/research-sessions/${session.id}/messages`,
    { content: "Explain REST API and HTTP" },
    randomUUID(),
  );
  assert.equal(turnResponse.status, 202);
  const turn = await turnResponse.json() as { task: { id: string }; outputMessage: { id: string } };
  await waitForTask(harness.base, harness.token, turn.task.id, "completed");
  await waitForTermMarkerTask(harness.store, turn.outputMessage.id);

  const viewResponse = await fetch(`${harness.base}/v1/research-nodes/${session.id}`, { headers: headers(harness.token) });
  assert.equal(viewResponse.status, 200);
  const view = await viewResponse.json() as {
    messages: Array<{ id: string; role: string }>;
    termDetections?: Record<string, { terms: TermMarker[] }>;
  };
  const assistant = view.messages.find((message) => message.role === "assistant");
  assert.ok(assistant);
  const marker = view.termDetections?.[assistant.id]?.terms.find((candidate) => candidate.text === "REST");
  assert.ok(marker);
  const startResponse = await postJson(harness.base, harness.token, `/v1/research-nodes/${session.id}/term-previews`, { messageId: assistant.id, marker }, randomUUID());
  assert.equal(startResponse.status, 202);
  const accepted = await startResponse.json() as { preview: { id: string } };
  const completed = await waitForPreview(harness.base, harness.token, accepted.preview.id, "completed") as unknown as { content: string };
  assert.equal(completed.content, previewAnswer);

  const persisted = harness.store.getResearchMessage(assistant.id);
  assert.ok(persisted);
  const persistedMarkers = harness.store.getResearchTermMarkerTaskByMessage(assistant.id)?.markers;
  assert.ok((persistedMarkers ?? []).length >= 2);
  const databasePath = harness.store.getDataFilePath()!;
  harness.store.close();

  const reopenedStore = new SqliteStore(databasePath);
  await reopenedStore.init();
  const restoredMessage = reopenedStore.getResearchMessage(assistant.id);
  assert.ok(restoredMessage);
  assert.equal(restoredMessage.content, persisted.content);
  assert.ok(!restoredMessage.content.includes("[["));
  assert.deepEqual(reopenedStore.getResearchTermMarkerTaskByMessage(assistant.id)?.markers, persistedMarkers);
  const restoredPreview = reopenedStore.getResearchTermPreview(accepted.preview.id);
  assert.equal(restoredPreview?.status, "completed");
  assert.equal(restoredPreview?.content, previewAnswer);
  reopenedStore.close();
});

test("streaming assistant messages can start a term preview; failed messages cannot", async (t) => {
  const harness = await createHarness({ autoRunResearchTasks: false });
  t.after(() => harness.close());
  const session = await harness.service.research.createSession("Streaming preview session", randomUUID());
  const node = harness.store.getResearchNode(session.id);
  assert.ok(node);
  const now = new Date().toISOString();
  const content = "REST is still being generated as a streaming answer.";
  const startOffset = content.indexOf("REST");
  const marker: TermMarker = {
    text: "REST", blockOrdinal: 0, startOffset, endOffset: startOffset + 4, category: "abbreviation", entityId: "rest",
  };
  const insertTurn = async (status: "streaming" | "failed") => {
    const inputMessage: ResearchMessageRecord = {
      id: randomUUID(), sessionId: session.id, nodeId: node.id, role: "user", content: "Explain the terms", status: "completed", createdAt: now, updatedAt: now,
    };
    const outputMessage: ResearchMessageRecord = {
      id: randomUUID(), sessionId: session.id, nodeId: node.id, role: "assistant", content, status, createdAt: now, updatedAt: now,
    };
    const task: ResearchTaskRecord = {
      id: randomUUID(), sessionId: session.id, nodeId: node.id, inputMessageId: inputMessage.id, outputMessageId: outputMessage.id,
      idempotencyKey: randomUUID(), status: status === "failed" ? "failed" : "running", retryable: false, promptVersion: "test", createdAt: now, updatedAt: now,
    };
    await harness.store.createResearchTurnForNode(node, inputMessage, outputMessage, task);
    await persistMarkerTask(harness.store, outputMessage, [marker]);
    return outputMessage;
  };

  // ADR-0029：流式期间提及闭合后上下文已固定，可以启动预览，不等待整篇完成。
  const streamingMessage = await insertTurn("streaming");
  const accepted = await harness.service.termPreviews.start(
    node.id,
    { messageId: streamingMessage.id, marker },
    "streaming-preview-start",
  );
  assert.equal(accepted.preview.status, "queued");
  assert.equal(accepted.preview.messageId, streamingMessage.id);

  const failedMessage = await insertTurn("failed");
  await assert.rejects(
    () => harness.service.termPreviews.start(node.id, { messageId: failedMessage.id, marker }, "failed-preview-start"),
    /streaming or completed/,
  );
});

test("an append-only generation handoff safely rebases the same closed term marker", async (t) => {
  const harness = await createHarness({ autoRunResearchTasks: false });
  t.after(() => harness.close());
  const session = await harness.service.research.createSession("Streaming marker rebase", randomUUID());
  const node = harness.store.getResearchNode(session.id);
  assert.ok(node);
  const now = new Date().toISOString();
  const partial = "REST API is being generated.";
  const content = `${partial} More content arrives later.`;
  for (const status of ["streaming", "completed"] as const) {
    const outputMessageId = randomUUID();
    const staleMarker = detectTermMarkers(partial, outputMessageId).find((candidate) => candidate.text === "REST");
    const currentMarker = detectTermMarkers(content, outputMessageId).find((candidate) => candidate.text === "REST");
    assert.ok(staleMarker?.location);
    assert.ok(currentMarker?.location);
    assert.notEqual(staleMarker.location.bodyVersionId, researchBodyVersionId(outputMessageId, content));
    const inputMessage: ResearchMessageRecord = {
      id: randomUUID(), sessionId: session.id, nodeId: node.id, role: "user", content: "Explain REST", status: "completed", createdAt: now, updatedAt: now,
    };
    const outputMessage: ResearchMessageRecord = {
      id: outputMessageId, sessionId: session.id, nodeId: node.id, role: "assistant", content, status, createdAt: now, updatedAt: now,
    };
    const task: ResearchTaskRecord = {
      id: randomUUID(), sessionId: session.id, nodeId: node.id, inputMessageId: inputMessage.id, outputMessageId,
      idempotencyKey: randomUUID(), status: status === "streaming" ? "running" : "completed", retryable: false, promptVersion: "test", createdAt: now, updatedAt: now,
    };
    await harness.store.createResearchTurnForNode(node, inputMessage, outputMessage, task);
    await persistMarkerTask(harness.store, outputMessage, [currentMarker]);

    const accepted = await harness.service.termPreviews.start(
      node.id,
      { messageId: outputMessageId, marker: staleMarker },
      `${status}-marker-rebase`,
    );
    assert.equal(accepted.preview.marker.location?.bodyVersionId, researchBodyVersionId(outputMessageId, content));
  }
});

test("a changed body version gets a separate preview even when the selected text is unchanged", async (t) => {
  const harness = await createHarness({ autoRunResearchTasks: false });
  t.after(() => harness.close());
  const session = await harness.service.research.createSession("Append-only preview reuse", randomUUID());
  const node = harness.store.getResearchNode(session.id);
  assert.ok(node);
  const now = new Date().toISOString();
  const partial = "REST is already closed.";
  const appended = `${partial} More text arrives later.`;
  const outputMessageId = randomUUID();
  const partialMarker = detectTermMarkers(partial, outputMessageId).find((candidate) => candidate.text === "REST");
  const appendedMarker = detectTermMarkers(appended, outputMessageId).find((candidate) => candidate.text === "REST");
  assert.ok(partialMarker?.location);
  assert.ok(appendedMarker?.location);
  const inputMessage: ResearchMessageRecord = {
    id: randomUUID(), sessionId: session.id, nodeId: node.id, role: "user", content: "Explain REST", status: "completed", createdAt: now, updatedAt: now,
  };
  const outputMessage: ResearchMessageRecord = {
    id: outputMessageId, sessionId: session.id, nodeId: node.id, role: "assistant", content: partial, status: "streaming", createdAt: now, updatedAt: now,
  };
  const task: ResearchTaskRecord = {
    id: randomUUID(), sessionId: session.id, nodeId: node.id, inputMessageId: inputMessage.id, outputMessageId,
    idempotencyKey: randomUUID(), status: "running", retryable: false, promptVersion: "test", createdAt: now, updatedAt: now,
  };
  await harness.store.createResearchTurnForNode(node, inputMessage, outputMessage, task);
  await persistMarkerTask(harness.store, outputMessage, [partialMarker]);
  const first = await harness.service.termPreviews.start(node.id, { messageId: outputMessageId, marker: partialMarker }, "append-preview-first");
  await harness.store.appendResearchTaskDelta(task.id, appended.slice(partial.length));
  await persistMarkerTask(harness.store, { ...outputMessage, content: appended }, [appendedMarker]);
  const second = await harness.service.termPreviews.start(node.id, { messageId: outputMessageId, marker: appendedMarker }, "append-preview-second");

  assert.notEqual(second.preview.id, first.preview.id);
  assert.deepEqual(harness.service.termPreviews.listForNode(node.id).map(preview => preview.id), [second.preview.id]);
});

test("a rewritten streaming body cannot rebase a stale term marker", async (t) => {
  const harness = await createHarness({ autoRunResearchTasks: false });
  t.after(() => harness.close());
  const session = await harness.service.research.createSession("Streaming marker rewrite", randomUUID());
  const node = harness.store.getResearchNode(session.id);
  assert.ok(node);
  const now = new Date().toISOString();
  const partial = "REST API is being generated.";
  const content = "REST API was rewritten before more content arrived.";
  const outputMessageId = randomUUID();
  const staleMarker = detectTermMarkers(partial, outputMessageId).find((candidate) => candidate.text === "REST");
  const currentMarker = detectTermMarkers(content, outputMessageId).find((candidate) => candidate.text === "REST");
  assert.ok(staleMarker?.location);
  assert.ok(currentMarker?.location);
  const inputMessage: ResearchMessageRecord = {
    id: randomUUID(), sessionId: session.id, nodeId: node.id, role: "user", content: "Explain REST", status: "completed", createdAt: now, updatedAt: now,
  };
  const outputMessage: ResearchMessageRecord = {
    id: outputMessageId, sessionId: session.id, nodeId: node.id, role: "assistant", content, status: "streaming", createdAt: now, updatedAt: now,
  };
  const task: ResearchTaskRecord = {
    id: randomUUID(), sessionId: session.id, nodeId: node.id, inputMessageId: inputMessage.id, outputMessageId,
    idempotencyKey: randomUUID(), status: "running", retryable: false, promptVersion: "test", createdAt: now, updatedAt: now,
  };
  await harness.store.createResearchTurnForNode(node, inputMessage, outputMessage, task);
  await persistMarkerTask(harness.store, outputMessage, [currentMarker]);

  await assert.rejects(
    () => harness.service.termPreviews.start(
      node.id,
      { messageId: outputMessageId, marker: staleMarker },
      "streaming-marker-rewrite",
    ),
    /no longer matches/,
  );
});

test("growth uses its own clicked position and repeated growth stays idempotent", async (t) => {
  const harness = await createHarness({ provider: providerWithAnswer("preview explanation", []), autoRunResearchTasks: false });
  t.after(() => harness.close());
  const first = await createCompletedAssistant(harness, "REST is the architectural style used by this service.");
  let started = await harness.service.termPreviews.start(
    first.node.id,
    { messageId: first.assistant.id, marker: first.marker },
    "mention-growth-preview",
  );
  await harness.service.termPreviews.processTask(started.preview.id);
  assert.equal(harness.service.termPreviews.getPreview(started.preview.id).status, "completed");

  // 同一对象在同一节点的后一条回答中再次被提及；用户在第二条上点击生长。
  const second = await appendCompletedAssistant(
    harness,
    first.node,
    "In this same service discussion, REST continues to describe that architectural style.",
    first.marker.entityId,
  );
  const firstPreview = started;
  started = await harness.service.termPreviews.start(first.node.id, { messageId: second.assistant.id, marker: second.marker }, randomUUID());
  await harness.service.termPreviews.processTask(started.preview.id);
  await assert.rejects(harness.service.nodeGrowth.startChildNodeFromTermPreview(firstPreview.preview.id, randomUUID(), { messageId: second.assistant.id, marker: second.marker }), /source position/);
  const growBody = { mention: { messageId: second.assistant.id, marker: second.marker } };
  // 真实客户端的生长幂等键按预览派生（`term-growth:{previewId}`），首次生长按同一约定建模。
  const growKey = `term-growth:${started.preview.id}`;
  const growResponse = await postJson(
    harness.base, harness.token, `/v1/research-term-previews/${started.preview.id}/grow`, growBody, growKey,
  );
  assert.equal(growResponse.status, 202);
  const grown = await growResponse.json() as {
    node: { id: string; originSelectionId?: string };
    selection: { id: string; anchor: { kind: string; messageId?: string; startOffset: number; endOffset: number; exact: string } };
  };
  // ADR-0029：子节点来源锚定用户实际点击的那次提及，而不是预览最初生成时的首次提及。
  assert.equal(grown.node.originSelectionId, grown.selection.id);
  assert.equal(grown.selection.anchor.kind, "message");
  assert.equal(grown.selection.anchor.messageId, second.assistant.id);
  assert.equal(grown.selection.anchor.startOffset, second.marker.startOffset);
  assert.equal(grown.selection.anchor.endOffset, second.marker.endOffset);
  const persistedSelection = harness.store.getResearchSelection(grown.selection.id);
  assert.ok(persistedSelection);

  // 同一提及重复生长（同幂等键、换幂等键、回落无 mention）都返回首次创建的子节点。
  for (const [body, key] of [
    [growBody, growKey],
    [growBody, "mention-grow-two"],
    [{}, "mention-grow-three"],
  ] as const) {
    const repeat = await postJson(harness.base, harness.token, `/v1/research-term-previews/${started.preview.id}/grow`, body, key);
    assert.equal(repeat.status, 202);
    const repeated = await repeat.json() as { node: { id: string } };
    assert.equal(repeated.node.id, grown.node.id);
  }

  // 点击提及必须与预览同文同类：不同类别不能伪装成同一对象的生长来源。
  const mismatched = await postJson(
    harness.base,
    harness.token,
    `/v1/research-term-previews/${started.preview.id}/grow`,
    { mention: { messageId: second.assistant.id, marker: { ...second.marker, category: "concept" } } },
    "mention-grow-mismatch",
  );
  assert.equal(mismatched.status, 400);
});


/** Build a confirmed S1 identity using the normal store registration boundary. */
async function entityMention(
  harness: Awaited<ReturnType<typeof createHarness>>, node: ResearchNodeRecord,
  text: string, entityId?: string, name = "沃伦·巴菲特",
) {
  const turn = await harness.service.research.submitMessageToNode(node.id, "哪些对象值得进一步了解？", randomUUID());
  harness.store.claimResearchTask(turn.task.id, "fixture", "fixture");
  const body = `${text} 的投资实践与企业经营有关，具体决策方法值得进一步了解。`;
  await harness.store.appendResearchTaskDelta(turn.task.id, body);
  await harness.store.completeResearchTask(turn.task.id);
  const message = harness.store.getResearchMessage(turn.outputMessage.id)!;
  const task = await persistMarkerTask(harness.store, message, [{ text, category: "entity", blockOrdinal: 0, startOffset: 0, endOffset: text.length }]);
  const running = { ...task, status: "running" as const };
  await harness.store.upsertResearchTermMarkerTask(running);
  const markers = harness.store.registerResearchTermEntities(running, [{
    name, aliases: ["沃伦·巴菲特", "Warren Buffett", "巴菲特", text], category: "entity",
    description: "只用于身份辨认，不能作为已完成解释。", existingEntityId: entityId, markers: task.markers,
  }]);
  assert.ok(markers);
  await harness.store.upsertResearchTermMarkerTask({ ...task, markers });
  return { messageId: message.id, marker: markers[0]! };
}


async function positionMention(h: Awaited<ReturnType<typeof createHarness>>, node: ResearchNodeRecord,
  question: string, body: string, markerKind: "concept" | "insight", entityId?: string) {
  const turn = await h.service.research.submitMessageToNode(node.id, question, randomUUID());
  h.store.claimResearchTask(turn.task.id, "fixture", "fixture");
  await h.store.appendResearchTaskDelta(turn.task.id, body);
  await h.store.completeResearchTask(turn.task.id);
  const message = h.store.getResearchMessage(turn.outputMessage.id)!;
  const startOffset = body.indexOf("方差");
  const task = await persistMarkerTask(h.store, message, [{ text: "方差", category: "concept", markerKind,
    blockOrdinal: 0, startOffset, endOffset: startOffset + 2 }]);
  const running = { ...task, status: "running" as const };
  await h.store.upsertResearchTermMarkerTask(running);
  const markers = h.store.registerResearchTermEntities(running, [{ name: "方差", aliases: [], markerKind,
    category: "concept", description: "用于抽取身份的目录信息", existingEntityId: entityId, markers: task.markers }]);
  assert.ok(markers);
  await h.store.updateResearchTermMarkerTask({ ...running, status: "completed", markers });
  return { messageId: message.id, marker: markers[0]!, question, body, turn };
}

async function openEntityPreview(harness: Awaited<ReturnType<typeof createHarness>>, nodeId: string,
  mention: { messageId: string; marker: TermMarker }, key: string = randomUUID()) {
  const response = await postJson(harness.base, harness.token, `/v1/research-nodes/${nodeId}/term-previews`, mention, key);
  assert.equal(response.status, 202, await response.clone().text());
  return await response.json() as ResearchTermPreviewAccepted;
}

test("same entity HTTP previews and nodes belong to each source position for concepts and insights", async t => {
  for (const markerKind of ["concept", "insight"] as const) await t.test(markerKind, async t => {
    const requests: ResearchGenerationRequest[] = [];
    const gate = previewGate();
    const h = await createHarness({ autoRunResearchTasks: false, provider: { provider: "positions", model: "positions",
      async *generate(request) {
        requests.push(structuredClone(request));
        const promptText = request.messages[0]!.content;
        yield promptText.includes("成绩") ? "成绩分散解释，完整保存。" : "同一物体重复测量解释，完整保存。";
        await gate.promise;
      },
      async verifyTermIdentity() { throw new Error("No click-time model deduplication is allowed"); },
    } }); t.after(() => h.close());
    await h.service.updateWeakMarkerSettings({ concept: true, insight: true });
    const session = await h.service.research.createSession("variance", randomUUID());
    const root = h.store.getResearchNode(session.id)!;
    const first = await positionMention(h, root, "两组成绩的分散程度如何比较？", "方差可以描述两组成绩各自的分散。", markerKind);
    const second = await positionMention(h, root, "同一物体重复测量为何波动？", "方差可以描述同一物体重复测量的波动。", markerKind, first.marker.entityId);
    assert.equal(first.marker.entityId, second.marker.entityId);
    const opened = await Promise.all([openEntityPreview(h, root.id, first), openEntityPreview(h, root.id, first), openEntityPreview(h, root.id, second)]);
    assert.equal(opened[0]!.preview.id, opened[1]!.preview.id);
    assert.notEqual(opened[0]!.preview.id, opened[2]!.preview.id);
    const tasks = [opened[0]!.preview, opened[2]!.preview];
    const work = tasks.map(preview => h.service.termPreviews.processTask(preview.id));
    while (requests.length < 2) await new Promise(resolve => setImmediate(resolve));
    for (const [index, mention] of [first, second].entries()) {
      const prompt = requests.find(request => request.taskId === tasks[index]!.id)!.messages[0]!.content;
      assert.ok(prompt.includes(mention.question));
      assert.ok(prompt.includes(mention.body));
      assert.ok(prompt.startsWith("解释一下「方差」。"));
      assert.doesNotMatch(prompt, /完整保存/);
      assert.equal((await openEntityPreview(h, root.id, mention)).preview.id, tasks[index]!.id);
      assert.equal(h.service.termPreviews.getPreview(tasks[index]!.id).status, "running");
    }
    gate.resolve(); await Promise.all(work);
    const nodes: NodeGrowthAccepted[] = [];
    for (const [index, mention] of [first, second].entries()) {
      const response = await postJson(h.base, h.token, `/v1/research-term-previews/${tasks[index]!.id}/grow`, { mention }, randomUUID());
      assert.equal(response.status, 202, await response.clone().text());
      const child = await response.json() as NodeGrowthAccepted; nodes.push(child);
      assert.equal(child.node.parentNodeId, root.id);
      assert.equal(child.selection?.anchor.kind === "message" && child.selection.anchor.messageId, mention.messageId);
      assert.equal(child.outputMessage.content, h.service.termPreviews.getPreview(tasks[index]!.id).content);
      assert.equal(child.outputMessage.termPreviewId, tasks[index]!.id);
      assert.equal(child.node.termConcept?.markerKind, markerKind);
      const repeat = await h.service.nodeGrowth.startChildNodeFromTermPreview(tasks[index]!.id, randomUUID(), mention);
      assert.equal(repeat.node.id, child.node.id);
    }
    assert.notEqual(nodes[0]!.node.id, nodes[1]!.node.id);
    assert.notEqual(nodes[0]!.outputMessage.content, nodes[1]!.outputMessage.content);
    await assert.rejects(h.service.nodeGrowth.startChildNodeFromTermPreview(tasks[0]!.id, randomUUID(), second), /source position/);
    await assert.rejects(h.store.bindResearchTermPreviewConcept(tasks[0]!.id, nodes[1]!.node.id), /source position/);
    assert.equal(h.store.getResearchTermEntity(first.marker.entityId!)!.conceptNodeId, undefined);
    h.store.close(); await h.store.init();
    for (const [index, mention] of [first, second].entries()) {
      const restored = await openEntityPreview(h, root.id, mention);
      assert.equal(restored.preview.id, tasks[index]!.id);
      assert.equal(restored.preview.conceptNodeId, nodes[index]!.node.id);
      assert.equal(restored.preview.content, nodes[index]!.outputMessage.content);
    }
    assert.equal(requests.length, 2);
  });
});

test("one position's failed task and concurrent retries cannot change a second position of the same entity", async t => {
  const requests: ResearchGenerationRequest[] = [];
  let failed = false;
  const h = await createHarness({ autoRunResearchTasks: false, provider: { provider: "positions", model: "positions",
    async *generate(request) {
      requests.push(structuredClone(request));
      const promptText = request.messages[0]!.content;
      if (promptText.includes("成绩")) {
        yield "成绩的解释开头。";
        if (!failed) { failed = true; throw new Error("Controlled failure for A"); }
        yield "成绩的解释完成。";
      } else yield "重复测量的完整解释。";
    },
  } }); t.after(() => h.close());
  const session = await h.service.research.createSession("independent retry", randomUUID());
  const root = h.store.getResearchNode(session.id)!;
  const first = await positionMention(h, root, "两组成绩如何分散？", "方差衡量成绩的分散。", "concept");
  const later = await positionMention(h, root, "重复测量波动多大？", "方差衡量重复测量的波动。", "concept", first.marker.entityId);
  const a = await openEntityPreview(h, root.id, first), b = await openEntityPreview(h, root.id, later);
  await Promise.all([h.service.termPreviews.processTask(a.preview.id), h.service.termPreviews.processTask(b.preview.id)]);
  const savedB = h.service.termPreviews.getPreview(b.preview.id);
  assert.equal(h.service.termPreviews.getPreview(a.preview.id).status, "failed");
  assert.equal(savedB.status, "completed");
  const retries = await Promise.all([0, 1, 2].map(async () => {
    const response = await postJson(h.base, h.token, `/v1/research-term-preview-tasks/${a.preview.id}/retry`, {});
    assert.equal(response.status, 202); return response.json();
  }));
  assert.ok(retries.every(preview => preview.id === a.preview.id && preview.status === "queued"));
  assert.deepEqual(h.service.termPreviews.getPreview(b.preview.id), savedB);
  h.store.close(); await h.store.init();
  await h.service.termPreviews.resumeTasks();
  const restored = await openEntityPreview(h, root.id, first);
  assert.equal(restored.preview.id, a.preview.id);
  assert.equal(restored.preview.content, "成绩的解释开头。成绩的解释完成。");
  assert.deepEqual(h.service.termPreviews.getPreview(b.preview.id), savedB);
  assert.equal(requests.length, 3);
  assert.equal(requests[0]!.messages[0]!.content, requests[2]!.messages[0]!.content, "Retry uses A's frozen input");
});


test("saved position tasks resolve their own IDs and node bindings after restart", async (t) => {
  let calls = 0;
  const harness = await createHarness({ autoRunResearchTasks: false, provider: { provider: "history", model: "history", async *generate() { calls++; yield "unexpected"; } } });
  t.after(() => harness.close());
  const session = await harness.service.research.createSession("historical shared", randomUUID());
  const node = harness.store.getResearchNode(session.id)!;
  const first = await entityMention(harness, node, "巴菲特");
  const later = await entityMention(harness, node, "Warren Buffett", first.marker.entityId);
  const previews: ResearchTermPreviewRecord[] = [];
  for (const [index, mention] of [first, later].entries()) {
    const message = harness.store.getResearchMessageBody(mention.messageId)!;
    const selection = buildTermMentionSelection(session, node, message, mention.marker);
    const preview: ResearchTermPreviewRecord = {
      id: randomUUID(), sessionId: session.id, nodeId: node.id, messageId: message.id, marker: mention.marker, entityId: mention.marker.entityId,
      markerKey: termPreviewMarkerKey(message.id, mention.marker), idempotencyKey: randomUUID(), selectionId: selection.id,
      status: "completed", retryable: false, content: index ? "最早完成的真实解释。" : "晚完成的重复解释。", promptVersion: "term-preview-v6",
      createdAt: `2026-10-01T00:00:0${index}.000Z`, updatedAt: `2026-10-01T00:00:0${4-index}.000Z`, completedAt: `2026-10-01T00:00:0${4-index}.000Z`,
    };
    await harness.store.createResearchTermPreview(preview, selection); previews.push(preview);
  }
  const shared = await openEntityPreview(harness, node.id, first);
  assert.equal(shared.preview.id, previews[0]!.id); assert.equal(shared.preview.content, "晚完成的重复解释。");
  assert.equal(shared.preview.entityId, harness.store.getResearchTermEntity(first.marker.entityId!)!.id);
  harness.store.close(); await harness.store.init();
  const get = await fetch(`${harness.base}/v1/research-term-preview-tasks/${previews[0]!.id}`, { headers: headers(harness.token) });
  assert.equal((await get.json() as ResearchTermPreviewRecord).id, shared.preview.id);
  // An old client using a duplicate task ID without mention still clicks its own saved source.
  const grow = await postJson(harness.base, harness.token, `/v1/research-term-previews/${previews[0]!.id}/grow`, {}, randomUUID());
  assert.equal(grow.status, 202, await grow.clone().text());
  const child = await grow.json() as NodeGrowthAccepted;
  assert.equal(child.selection?.anchor.kind === "message" && child.selection.anchor.messageId, first.messageId);
  assert.equal(child.outputMessage.content, shared.preview.content);
  const again = await openEntityPreview(harness, node.id, later);
  assert.equal(again.preview.id, previews[1]!.id);
  assert.equal(again.preview.conceptNodeId, undefined);
  assert.notEqual(again.preview.content, child.outputMessage.content);
  assert.equal(calls, 0);
});

test("an interrupted position task remains retryable while another position stays separate after restart", async (t) => {
  const requests: ResearchGenerationRequest[] = [];
  const harness = await createHarness({ autoRunResearchTasks: false, provider: providerWithAnswer("重启后完成的共享解释。", requests) });
  t.after(() => harness.close());
  const session = await harness.service.research.createSession("interrupt", randomUUID());
  const node = harness.store.getResearchNode(session.id)!;
  const first = await entityMention(harness, node, "巴菲特");
  const later = await entityMention(harness, node, "Warren Buffett", first.marker.entityId);
  const accepted = await openEntityPreview(harness, node.id, first);
  const child = await harness.service.nodeGrowth.startChildNodeFromTermPreview(accepted.preview.id, randomUUID());
  const claimed = harness.store.claimResearchTermPreview(accepted.preview.id, "old", "old", TERM_PREVIEW_PROMPT_VERSION);
  await harness.store.appendResearchTermPreviewDelta(accepted.preview.id, "服务中断前的部分内容。", claimed!.executionId);
  harness.store.close(); await harness.store.init();
  harness.store.failInterruptedResearchTasks();
  assert.equal(harness.store.getResearchTask(child.task.id)!.status, "streaming", "chat recovery leaves explanation ownership to its runner");
  await harness.service.termPreviews.resumeTasks();
  const interrupted = await openEntityPreview(harness, node.id, first);
  assert.equal(interrupted.preview.id, accepted.preview.id);
  assert.equal(interrupted.preview.error?.code, "service_restarted");
  assert.equal(interrupted.preview.status, "failed");
  assert.equal(harness.store.getResearchTask(child.task.id)!.error?.code, "service_restarted");
  assert.equal(harness.store.getResearchMessage(child.outputMessage.id)!.content, "服务中断前的部分内容。");
  const retry = await postJson(harness.base, harness.token, `/v1/research-term-preview-tasks/${accepted.preview.id}/retry`, {});
  assert.equal(retry.status, 202);
  await harness.service.termPreviews.processTask(accepted.preview.id);
  const completed = await openEntityPreview(harness, node.id, first);
  assert.equal(completed.preview.content, "重启后完成的共享解释。");
  const reopened = await harness.service.nodeGrowth.startChildNodeFromTermPreview(completed.preview.id, randomUUID());
  assert.equal(reopened.node.id, child.node.id);
  assert.equal(reopened.outputMessage.id, child.outputMessage.id);
  assert.equal(reopened.task.generationAttempt, 2);
  const separate = await openEntityPreview(harness, node.id, later);
  assert.notEqual(separate.preview.id, accepted.preview.id);
  assert.equal(separate.preview.status, "queued");
  assert.equal(requests.length, 1);
});


test("independent growth executors atomically reuse each position's node across SQLite connections", async t => {
  const h = await createHarness({ autoRunResearchTasks: false, provider: providerWithAnswer("保存的解释。", []) }); t.after(() => h.close());
  const session = await h.service.research.createSession("competing positions", randomUUID());
  const root = h.store.getResearchNode(session.id)!;
  const first = await entityMention(h, root, "巴菲特");
  const branch = await h.service.nodeGrowth.createExplicitChildNode(root.id, { source: { kind: "direct" } }, randomUUID());
  const second = await entityMention(h, branch.node, "Warren Buffett", first.marker.entityId);
  const previews = [await openEntityPreview(h, root.id, first), await openEntityPreview(h, branch.node.id, second)];
  for (const preview of previews) await h.service.termPreviews.processTask(preview.preview.id);
  const connection = new SqliteStore(h.store.getDataFilePath()); await connection.init();
  const other = new NodeGrowthService(connection, { research: h.service.research, autoRunTasks: false });
  const results = await Promise.all([
    h.service.nodeGrowth.startChildNodeFromTermPreview(previews[0]!.preview.id, randomUUID(), first),
    other.startChildNodeFromTermPreview(previews[0]!.preview.id, randomUUID(), first),
    other.startChildNodeFromTermPreview(previews[1]!.preview.id, randomUUID(), second),
    h.service.nodeGrowth.startChildNodeFromTermPreview(previews[1]!.preview.id, randomUUID(), second),
  ]);
  assert.equal(results[0]!.node.id, results[1]!.node.id);
  assert.equal(results[2]!.node.id, results[3]!.node.id);
  assert.notEqual(results[0]!.node.id, results[2]!.node.id);
  assert.equal(results[0]!.node.parentNodeId, root.id);
  assert.equal(results[2]!.node.parentNodeId, branch.node.id);
  assert.equal(h.store.listResearchNodes(session.id).length, 4);
  assert.equal(h.store.listAllResearchEdges().every(edge => edge.kind === "parent-child"), true);
  assert.equal(h.store.getResearchTermEntity(first.marker.entityId!)!.conceptNodeId, undefined);
  connection.close();
});

function previewGate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

test("S2 repair independent recovery preserves a live preview across service objects and SQLite connections", async (t) => {
  for (const separateConnection of [false, true]) {
    await t.test(separateConnection ? "second SQLite connection" : "shared store", async (t) => {
      const gate = previewGate();
      const entered = previewGate();
      let calls = 0;
      const provider: ResearchGenerationProvider = { provider: "ownership", model: "ownership", async *generate() {
        calls += 1;
        yield "同一执行器的开头。";
        entered.resolve();
        await gate.promise;
        yield "同一执行器的结尾。";
      } };
      const h = await createHarness({ provider, autoRunResearchTasks: false });
      t.after(() => h.close());
      const store = separateConnection ? new SqliteStore(h.store.getDataFilePath()) : h.store;
      if (separateConnection) await store.init();
      const second = new CaptureService(store, join(h.root, "artifacts"), undefined, {
        researchProvider: provider, autoRunRecentOrganization: false, autoRunResearchTasks: false,
        autoRunResearchImports: false,
      });
      const session = await h.service.research.createSession("live recovery", randomUUID());
      const mention = await entityMention(h, h.store.getResearchNode(session.id)!, "巴菲特");
      const accepted = await openEntityPreview(h, session.id, mention);
      const work = h.service.termPreviews.processTask(accepted.preview.id);
      try {
        await entered.promise;
        assert.equal(await second.termPreviews.resumeTasks(), 0);
        if (separateConnection) {
          store.close();
          await store.init();
          assert.equal(await second.termPreviews.resumeTasks(), 0, "Closing an observer connection must preserve the owner");
        }
        const reopened = await openEntityPreview(h, session.id, mention);
        assert.equal(reopened.preview.status, "running");
        const retry = await postJson(h.base, h.token, `/v1/research-term-preview-tasks/${accepted.preview.id}/retry`, {});
        assert.equal(retry.status, 202);
        assert.equal((await retry.json() as ResearchTermPreviewRecord).status, "running");
        await second.termPreviews.processTask(accepted.preview.id);
        assert.equal(calls, 1);
        gate.resolve();
        await work;
        assert.equal(second.termPreviews.getPreview(accepted.preview.id).content, "同一执行器的开头。同一执行器的结尾。");
        assert.equal(second.termPreviews.getPreview(accepted.preview.id).status, "completed");
      } finally {
        gate.resolve();
        await work;

        if (separateConnection) store.close();
      }
    });
  }
});

test("S2 repair closing and reopening SQLite fences old preview deltas, completion and failure after HTTP retry", async (t) => {
  for (const oldResult of ["delta", "completion", "failure"]) {
    await t.test(oldResult, async (t) => {
      const gates = [previewGate(), previewGate()];
      const entered = [previewGate(), previewGate()];
      let calls = 0;
      const provider: ResearchGenerationProvider = { provider: "fencing", model: "fencing", async *generate() {
        const index = calls++;
        yield `执行器${index + 1}的开头。`;
        entered[index]!.resolve();
        await gates[index]!.promise;
        if (index === 0 && oldResult === "failure") throw new Error("old provider failed");
        if (index === 1 || oldResult === "delta") yield `执行器${index + 1}的结尾。`;
      } };
      const h = await createHarness({ provider, autoRunResearchTasks: false });
      t.after(() => h.close());
      const session = await h.service.research.createSession("stale execution", randomUUID());
      const mention = await entityMention(h, h.store.getResearchNode(session.id)!, "巴菲特");
      const accepted = await openEntityPreview(h, session.id, mention);
      const oldWork = h.service.termPreviews.processTask(accepted.preview.id);
      let retryWork: Promise<void> | undefined;
      try {
        await entered[0]!.promise;
        h.store.close();
        await h.store.init();
        const second = new CaptureService(h.store, join(h.root, "artifacts"), undefined, {
          researchProvider: provider, autoRunRecentOrganization: false, autoRunResearchTasks: false,
          autoRunResearchImports: false,
        });

        assert.equal(await second.termPreviews.resumeTasks(), 1);
        assert.equal(second.termPreviews.getPreview(accepted.preview.id).error?.code, "service_restarted");
        const retry = await postJson(h.base, h.token, `/v1/research-term-preview-tasks/${accepted.preview.id}/retry`, {});
        assert.equal(retry.status, 202);
        // The original service object can start the new attempt even before its old callback returns.
        retryWork = h.service.termPreviews.processTask(accepted.preview.id);
        await entered[1]!.promise;
        const before = second.termPreviews.getPreview(accepted.preview.id);
        const events = second.termPreviews.getTaskEvents(accepted.preview.id);
        gates[0]!.resolve();
        await oldWork;
        assert.deepEqual(second.termPreviews.getPreview(accepted.preview.id), before);
        assert.deepEqual(second.termPreviews.getTaskEvents(accepted.preview.id), events);
        gates[1]!.resolve();
        await retryWork;
        assert.equal(second.termPreviews.getPreview(accepted.preview.id).status, "completed");
        assert.equal(second.termPreviews.getPreview(accepted.preview.id).content, "执行器2的开头。执行器2的结尾。");
        assert.equal(calls, 2);
      } finally {
        for (const gate of gates) gate.resolve();
        await Promise.allSettled([oldWork, retryWork]);
      }
    });
  }
});

test("S2 repair execution ownership is scoped to the task and isolated MemoryStore database", async (t) => {
  const first = await createHarness({ memoryStore: true, autoRunResearchTasks: false });
  const second = await createHarness({ memoryStore: true, autoRunResearchTasks: false });
  t.after(() => first.close());
  t.after(() => second.close());
  const session = await first.service.research.createSession("owned task", randomUUID());
  const node = first.store.getResearchNode(session.id)!;
  const mention = await entityMention(first, node, "巴菲特");
  const opened = await openEntityPreview(first, node.id, mention);
  const owner = first.store.claimResearchTermPreview(opened.preview.id, "fixture", "fixture", TERM_PREVIEW_PROMPT_VERSION)!;
  const otherMention = await entityMention(first, node, "芒格", undefined, "查理·芒格");
  const other = await openEntityPreview(first, node.id, otherMention);
  const otherOwner = first.store.claimResearchTermPreview(other.preview.id, "fixture", "fixture", TERM_PREVIEW_PROMPT_VERSION)!;
  const before = first.service.termPreviews.getTaskEvents(owner.id);
  assert.equal(await first.store.appendResearchTermPreviewDelta(owner.id, "wrong owner", otherOwner.executionId), false);
  assert.equal(await first.store.completeResearchTermPreview(owner.id, otherOwner.executionId), false);
  await first.store.failResearchTermPreview({ ...owner, executionId: otherOwner.executionId }, { code: "provider_error", message: "wrong owner" });
  assert.deepEqual(first.service.termPreviews.getTaskEvents(owner.id), before);
  assert.equal(first.store.getResearchTermPreview(owner.id)!.status, "running");
  assert.equal(await first.store.appendResearchTermPreviewDelta(otherOwner.id, "另一个任务仍在生成。", otherOwner.executionId), true);

  const secondSession = await second.service.research.createSession("independent database", randomUUID());
  const secondNode = second.store.getResearchNode(secondSession.id)!;
  const secondMention = await entityMention(second, secondNode, "巴菲特");
  const message = second.store.getResearchMessageBody(secondMention.messageId)!;
  const selection = buildTermMentionSelection(secondSession, secondNode, message, secondMention.marker);
  // An imported running record has identical task/execution IDs but belongs to another in-memory database.
  await second.store.createResearchTermPreview({
    ...owner, sessionId: secondSession.id, nodeId: secondNode.id, messageId: message.id,
    marker: secondMention.marker, entityId: secondMention.marker.entityId, selectionId: selection.id,
    markerKey: termPreviewMarkerKey(message.id, secondMention.marker),
  }, selection);
  assert.equal(await second.service.termPreviews.resumeTasks(), 1);
  assert.equal(second.store.getResearchTermPreview(owner.id)!.error?.code, "service_restarted");
  assert.equal(first.store.getResearchTermPreview(owner.id)!.status, "running");
  assert.equal(await first.store.appendResearchTermPreviewDelta(owner.id, "正确执行者的完整解释。", owner.executionId), true);
  assert.equal(await first.store.completeResearchTermPreview(owner.id, owner.executionId), true);
});

test("S2 repair a terminated process leaves a retryable preview and cannot retain execution ownership", async (t) => {
  const requests: ResearchGenerationRequest[] = [];
  const h = await createHarness({ autoRunResearchTasks: false, provider: providerWithAnswer("重启后的完整解释。", requests) });
  t.after(() => h.close());
  const session = await h.service.research.createSession("process restart", randomUUID());
  const mention = await entityMention(h, h.store.getResearchNode(session.id)!, "巴菲特");
  const accepted = await openEntityPreview(h, session.id, mention);
  execFileSync(process.execPath, ["--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { SqliteStore, TERM_PREVIEW_PROMPT_VERSION } from "@clew/api";
    const store = new SqliteStore(process.argv[1]);
    await store.init();
    const task = store.claimResearchTermPreview(process.argv[2], "fixture", "fixture", TERM_PREVIEW_PROMPT_VERSION);
    assert.ok(task?.executionId);
    assert.equal(await store.appendResearchTermPreviewDelta(task.id, "进程退出前的部分内容。", task.executionId), true);
    process.exit(0);
  `, h.store.getDataFilePath(), accepted.preview.id], { encoding: "utf8" });
  assert.equal(await h.service.termPreviews.resumeTasks(), 1);
  const interrupted = h.service.termPreviews.getPreview(accepted.preview.id);
  assert.equal(interrupted.error?.code, "service_restarted");
  assert.equal(interrupted.content, "进程退出前的部分内容。");
  const response = await postJson(h.base, h.token, `/v1/research-term-preview-tasks/${accepted.preview.id}/retry`, {});
  assert.equal(response.status, 202);
  await h.service.termPreviews.processTask(accepted.preview.id);
  assert.equal(h.service.termPreviews.getPreview(accepted.preview.id).content, "重启后的完整解释。");
  assert.equal(requests.length, 1);
});

for (const topicSwitch of [false, true]) test(`saved preview waits for a real question and preserves AI provenance (switch=${topicSwitch})`, async t => {
  const requests: ResearchGenerationRequest[] = [];
  const explanation = "REST 是一种网络架构风格。\n\n无状态要求每次请求携带理解它所需的信息，并不表示服务端不能保存资源。";
  const h = await createHarness({ autoRunResearchTasks: false, provider: providerWithAnswer(explanation, requests) });
  t.after(() => h.close());
  const source = await createCompletedAssistant(h, "REST describes an API design style.", "学习网络接口的基本设计");
  const mention = { messageId: source.assistant.id, marker: source.marker };
  const preview = await h.service.termPreviews.start(source.node.id, mention, randomUUID());
  await h.service.termPreviews.processTask(preview.preview.id);
  const grown = await h.service.nodeGrowth.startChildNodeFromTermPreview(preview.preview.id, randomUUID(), mention);
  const repeated = await h.service.nodeGrowth.createExplicitChildNode(source.node.id, { source: { kind: "weak_marker", previewId: preview.preview.id, ...mention } }, randomUUID());
  assert.equal(repeated.node.id, grown.node.id);
  assert.equal(h.store.listResearchTasksByNode(grown.node.id).length, 1);
  assert.equal(requests.length, 1);
  assert.equal(grown.outputMessage.content, explanation);
  assert.equal(grown.outputMessage.termPreviewId, preview.preview.id);
  assert.equal(grown.inputMessage.contextEligible, false);
  assert.equal(grown.inputMessage.termPreviewId, preview.preview.id);
  assert.equal(h.service.nodeContext!.getNodePreamble(grown.node.id), undefined);
  await assert.rejects(h.service.research.regenerateTask(grown.task.id), /Only the last answer/);
  const unrelated = await createCompletedAssistant(h, "REST belongs to another API.", "其他用户资料");
  await assert.rejects(h.service.nodeGrowth.startChildNodeFromTermPreview(preview.preview.id, randomUUID(), { messageId: unrelated.assistant.id, marker: unrelated.marker }), /preview session/);
  await assert.rejects(h.service.nodeGrowth.createExplicitChildNode(unrelated.node.id, { source: { kind: "weak_marker", previewId: preview.preview.id, ...mention } }, randomUUID()), /parent node/);
  const sibling = await h.service.nodeGrowth.createExplicitChildNode(source.node.id, { source: { kind: "direct" } }, randomUUID());
  await appendCompletedAssistant(h, sibling.node, "REST SIBLING_PRIVATE");
  const sourceTask = h.store.listResearchTasksByNode(source.node.id).find((task) => task.inputMessageId === source.inputMessage.id)!;
  await h.store.regenerateResearchTask(sourceTask);
  h.store.claimResearchTask(sourceTask.id);
  await h.store.appendResearchTaskDelta(sourceTask.id, "来源已被重新生成，不再包含原先的说明。");
  await h.store.completeResearchTask(sourceTask.id);
  assert.equal(h.store.getResearchMessage(grown.outputMessage.id)!.content, explanation);
  const main: any[] = [];
  const context = new NodeContextChatService(h.store);
  const research = new ResearchSessionService(h.store, { nodeContext: context, autoRunTasks: false, provider: {
    provider: "fixture", model: "fixture", async resolveTaskRoute() { return { provider: "fixture", model: "fixture", thinkingEnabled: false }; },
    async *generate() { throw new Error("unexpected generation"); },
    async *streamDirectChat(input) { main.push(input.messages); yield "这是本轮问题的回答。"; },
  } });
  const question = topicSwitch ? "换个完全无关的话题：为什么月亮有圆缺？" : "刚才解释说不保存会话状态不等于不能保存资源，能举例吗？";
  const first = await research.submitMessageToNode(grown.node.id, question, randomUUID());
  await research.processTask(first.task.id);
  assert.equal(research.getTask(first.task.id).status, "completed");
  const frozen = context.getNodePreamble(grown.node.id)!;
  assert.ok(frozen);
  assert.equal(frozen.nodeKind, "focus");
  assert.doesNotMatch(JSON.stringify(main[0]), /SIBLING_PRIVATE/);
  assert.ok(main[0].some((message: any) => message.role === "assistant" && message.content === explanation));
  assert.ok(main[0].some((message: any) => message.role === "user" && message.content.includes(question)));
  const second = await research.submitMessageToNode(grown.node.id, "再解释一下刚才的例子。", randomUUID());
  await research.processTask(second.task.id);
  assert.ok(main[1].some((message: any) => message.role === "assistant" && message.content === explanation));
  await assert.rejects(research.regenerateTask(first.task.id), /Only the last answer/);
  assert.equal(h.store.getResearchMessage(grown.outputMessage.id)!.content, explanation);
});


for (const markerKind of ["concept", "insight"] as const) {
  for (const order of ["preview-first", "selection-first", "node-first"] as const) {
    test(`exact ${markerKind} selection and preview share one child in ${order} order`, async (t) => {
      const calls: ResearchGenerationRequest[] = [];
      const explanation = "第一段已保存解释。\n\n第二段逐字保留，包括 **格式**。";
      const h = await createHarness({ autoRunResearchTasks: false, provider: providerWithAnswer(explanation, calls),
        termMarkerExtractionProvider: {
          provider: "entry-test", model: "entry-test",
          async extractTermMarkers() { return JSON.stringify({ entities: [{ entityId: "entry", name: "REST", aliases: [],
            markerKind, category: "abbreviation", description: "来源位置", mentions: [{ blockOrdinal: 0, text: "REST" }] }] }); },
        },
      });
      t.after(() => h.close());
      await h.service.updateWeakMarkerSettings({ concept: true, insight: true });
      const source = await createCompletedAssistant(h, "The **REST** architecture describes an API.");
      const sourceTask = h.store.listResearchTasksByNode(source.node.id).find((task) => task.inputMessageId === source.inputMessage.id)!;
      await h.service.termMarkers.enqueueForResearchTask(sourceTask, true);
      const extraction = await h.service.termMarkers.reviewForResearchTask(sourceTask);
      const marker = extraction!.markers[0]!;
      assert.equal(marker.markerKind, markerKind);
      const selection = await exactVisibleSelection(h, source, marker);
      const create = () => h.service.nodeGrowth.createExplicitChildNode(source.node.id,
        { source: { kind: "selection", selectionId: selection.id } }, randomUUID());
      let selectedNode: ResearchNodeRecord | undefined;
      let preview: ResearchTermPreviewAccepted;
      if (order === "selection-first") {
        selectedNode = (await create()).node;
        assert.equal(h.store.listResearchMessagesByNode(selectedNode.id).length, 2);
        assert.equal(h.store.listResearchTasksByNode(selectedNode.id)[0]!.status, "queued");
        assert.equal(calls.length, 0);
      }
      preview = await h.service.termPreviews.start(source.node.id, { messageId: source.assistant.id, marker }, randomUUID());
      if (order === "selection-first") {
        const pending = await create();
        assert.equal(pending.node.id, selectedNode!.id);
        assert.equal(h.store.listResearchMessagesByNode(pending.node.id).length, 2);
        assert.equal(calls.length, 0);
      }
      await h.service.termPreviews.processTask(preview.preview.id);
      if (order === "node-first") await h.service.nodeGrowth.startChildNodeFromTermPreview(preview.preview.id, randomUUID());
      const selected = await create();
      if (selectedNode) assert.equal(selected.node.id, selectedNode.id);
      const grown = await h.service.nodeGrowth.startChildNodeFromTermPreview(preview.preview.id, randomUUID());
      assert.equal(selected.node.id, grown.node.id);
      assert.equal(h.store.listChildNodes(source.node.id).length, 1);
      assert.equal(grown.outputMessage.content, explanation);
      assert.equal(grown.outputMessage.role, "assistant");
      assert.equal(grown.inputMessage.contextEligible, false);
      assert.equal(h.store.listResearchTasksByNode(grown.node.id).length, 1);
      assert.equal(calls.length, 1);
      const repeated = await Promise.all([create(), create(), h.service.nodeGrowth.startChildNodeFromTermPreview(preview.preview.id, randomUUID())]);
      assert.ok(repeated.every((result) => result.node.id === grown.node.id));
      assert.equal(h.store.listResearchMessagesByNode(grown.node.id).length, 2);
      assert.equal(h.store.listResearchTasksByNode(grown.node.id).length, 1);
      await h.service.updateWeakMarkerSettings({ concept: false, insight: false });
      const hiddenSelection = await create();
      assert.equal(hiddenSelection.node.id, grown.node.id);
      assert.equal(calls.length, 1);
    });
  }
}

async function exactVisibleSelection(
  h: Awaited<ReturnType<typeof createHarness>>,
  source: Awaited<ReturnType<typeof createCompletedAssistant>>,
  marker: TermMarker,
  adjustStart = 0,
  adjustEnd = 0,
) {
  const projection = projectMarkdownDocument(source.assistant.content);
  const mapped = projectMarkdownSourceRange(projection, {
    start: marker.location!.sourceRange.startOffset, end: marker.location!.sourceRange.endOffset,
  })!;
  const visibleRange = { start: mapped.visibleRange.start + adjustStart, end: mapped.visibleRange.end + adjustEnd };
  const exact = markdownStableVisibleText(projection).slice(visibleRange.start, visibleRange.end);
  const selected = resolveMarkdownVisibleRange(projection, visibleRange, exact)!;
  const block = deriveMessageBlocks(source.assistant.content)[marker.blockOrdinal]!;
  return (await h.service.researchSelections.createSelection(source.session.id, {
    nodeId: source.node.id,
    anchor: { kind: "message", messageId: source.assistant.id, blockOrdinal: marker.blockOrdinal,
      startOffset: selected.sourceRange.start - block.startOffset, endOffset: selected.sourceRange.end - block.startOffset,
      exact, location: { contentId: source.assistant.id, bodyVersionId: researchBodyVersionId(source.assistant.id, source.assistant.content),
        sourceRange: { startOffset: selected.sourceRange.start, endOffset: selected.sourceRange.end },
        visibleRange: { startOffset: visibleRange.start, endOffset: visibleRange.end }, exact } },
  }, randomUUID())).selection;
}

test("exact entry unification preserves larger and partial selections and other occurrences", async (t) => {
  const h = await createHarness({ autoRunResearchTasks: false, provider: providerWithAnswer("原样解释", []) });
  t.after(() => h.close());
  const source = await createCompletedAssistant(h, "REST describes an API. REST also appears here.");
  const preview = await h.service.termPreviews.start(source.node.id, { messageId: source.assistant.id, marker: source.marker }, randomUUID());
  await h.service.termPreviews.processTask(preview.preview.id);
  const grown = await h.service.nodeGrowth.startChildNodeFromTermPreview(preview.preview.id, randomUUID());
  for (const selection of [
    await exactVisibleSelection(h, source, source.marker, 0, 10),
    await exactVisibleSelection(h, source, source.marker, 1, 0),
    await exactVisibleSelection(h, source, source.markers.find((marker) => marker.text === "REST" && marker.startOffset > source.marker.endOffset)!),
  ]) {
    const child = await h.service.nodeGrowth.createExplicitChildNode(source.node.id,
      { source: { kind: "selection", selectionId: selection.id } }, randomUUID());
    assert.notEqual(child.node.id, grown.node.id);
    assert.equal(h.store.listResearchMessagesByNode(child.node.id).length, 2);
    assert.equal(h.store.listResearchTasksByNode(child.node.id).length, 1);
  }
  assert.equal(h.store.listChildNodes(source.node.id).length, 4);
});

test("an explanation updates its original message without changing an actual question's background or title", async (t) => {
  const calls: ResearchGenerationRequest[] = [];
  const title = "Python 中 all([]) 为 True、any([]) 为 False 的判定规则";
  const gateway = new ModelGateway(new FakeProvider([]));
  let namingCalls = 0;
  gateway.runDiagnosticPrompt = async (_prompt, options) => {
    const stage = options.context.workflowStepId;
    let content = "来源问答标题";
    if (stage === "relevance" || stage === "context_review") {
      content = JSON.stringify({ selectedRoundIds: [], adoptOrigin: false, sufficient: true, missingInformation: [] });
    }
    if (stage === "node_title") {
      namingCalls++;
      content = title;
    }
    return { content, model: "title-replay", reasoningObserved: false, reasoningCharacters: 0 };
  };
  const h = await createHarness({ autoRunResearchTasks: false, modelGateway: gateway,
    provider: providerWithAnswer("稍后保存的本处解释", calls) });
  t.after(() => h.close());
  const source = await createCompletedAssistant(h, "REST describes an API.");
  const selection = await exactVisibleSelection(h, source, source.marker);
  const child = await h.service.nodeGrowth.createExplicitChildNode(source.node.id,
    { source: { kind: "selection", selectionId: selection.id } }, randomUUID());
  const question = await h.service.research.submitMessageToNode(child.node.id,
    "换个问题，不沿用 REST。为什么 Python 中 all([]) 是 True、any([]) 是 False？", randomUUID());
  await h.service.research.processTask(question.task.id);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(h.store.getResearchTask(question.task.id)!.status, "completed");
  assert.equal(h.store.getResearchNode(child.node.id)!.displayName, title);
  assert.equal(namingCalls, 1);
  const firstContext = h.service.nodeContext!.getNodePreamble(child.node.id);
  const preview = await h.service.termPreviews.start(source.node.id, { messageId: source.assistant.id, marker: source.marker }, randomUUID());
  await h.service.termPreviews.processTask(preview.preview.id);
  assert.equal(h.store.listResearchMessagesByNode(child.node.id).length, 4);
  const grown = await h.service.nodeGrowth.startChildNodeFromTermPreview(preview.preview.id, randomUUID());
  assert.equal(grown.node.id, child.node.id);
  assert.equal(grown.outputMessage.content, "稍后保存的本处解释");
  assert.notEqual(grown.outputMessage.id, question.outputMessage.id);
  assert.equal(h.store.listResearchMessagesByNode(child.node.id).length, 4);
  assert.equal(h.store.getResearchNode(child.node.id)!.displayName, title);
  const reopened = await h.service.nodeGrowth.startChildNodeFromTermPreview(preview.preview.id, randomUUID());
  assert.equal(reopened.outputMessage.id, grown.outputMessage.id);
  assert.equal(calls.length, 2);
  assert.equal(namingCalls, 1);
  assert.deepEqual(h.service.nodeContext!.getNodePreamble(child.node.id), firstContext);
  assert.equal((await h.service.getResearchNodeView(child.node.id)).node.displayName, title);
  assert.equal(h.service.nodeGrowth.getReadonlyGraphObservation().nodes.find(entry => entry.node.id === child.node.id)!.label, title);
});


test("a selection created before marker extraction retains its visible source through a later Markdown preview", async (t) => {
  const h = await createHarness({ autoRunResearchTasks: false, provider: providerWithAnswer("格式不同但来源相同的解释", []) });
  t.after(() => h.close());
  const source = await createCompletedAssistant(h, "The **REST** architecture describes an API.");
  const selection = await exactVisibleSelection(h, source, source.marker);
  const pendingExtraction = h.store.getResearchTermMarkerTaskByMessage(source.assistant.id)!;
  await h.store.updateResearchTermMarkerTask({ ...pendingExtraction, status: "queued", markers: [] });
  const child = await h.service.nodeGrowth.createExplicitChildNode(source.node.id,
    { source: { kind: "selection", selectionId: selection.id } }, randomUUID());
  assert.equal(child.node.originSelectionId, selection.id);
  const formatted = { ...source.marker, text: "**REST**", startOffset: source.marker.startOffset - 2, endOffset: source.marker.endOffset + 2 };
  const task = await persistMarkerTask(h.store, source.assistant, [formatted]);
  const marker = task.markers[0]!;
  const preview = await h.service.termPreviews.start(source.node.id, { messageId: source.assistant.id, marker }, randomUUID());
  assert.equal(preview.selection.id, selection.id);
  assert.equal(preview.selection.text, "REST");
  assert.equal(preview.preview.marker.text, "REST");
  await h.service.termPreviews.processTask(preview.preview.id);
  const grown = await h.service.nodeGrowth.startChildNodeFromTermPreview(preview.preview.id, randomUUID());
  assert.equal(grown.node.id, child.node.id);
  assert.equal(grown.outputMessage.content, "格式不同但来源相同的解释");
  assert.equal(h.store.listChildNodes(source.node.id).length, 1);
});


test("selection and weak-marker child endpoints reject custom questions; quoting stays in the source chat", async t => {
  const h = await createHarness({ autoRunResearchTasks: false, provider: providerWithAnswer("已保存解释逐字保留", []) });
  t.after(() => h.close());
  const source = await createCompletedAssistant(h, "REST describes an API. REST also appears here.");
  const mention = { messageId: source.assistant.id, marker: source.marker };
  const preview = await h.service.termPreviews.start(source.node.id, mention, randomUUID());
  await h.service.termPreviews.processTask(preview.preview.id);
  const selection = await exactVisibleSelection(h, source, source.marker);
  const input = { source: { kind: "selection" as const, selectionId: selection.id }, firstQuestion: { content: "实际问题请说明适用条件" } };
  const key = randomUUID();
  await assert.rejects(h.service.nodeGrowth.createExplicitChildNode(source.node.id, input, key), /当前会话/);
  await assert.rejects(h.service.nodeGrowth.createExplicitChildNode(source.node.id, {
    source: { kind: "weak_marker", previewId: preview.preview.id, ...mention }, firstQuestion: input.firstQuestion,
  }, randomUUID()), /当前会话/);
  assert.equal(h.store.listChildNodes(source.node.id).length, 0);
  const question = await h.service.research.submitMessageToNode(source.node.id, "> REST\n\n实际问题请说明适用条件", key, { selectionId: selection.id });
  assert.equal(question.task.nodeId, source.node.id);
  const opened = await h.service.nodeGrowth.startChildNodeFromTermPreview(preview.preview.id, randomUUID());
  assert.equal(opened.outputMessage.content, "已保存解释逐字保留");
  assert.equal(h.store.listResearchTasksByNode(opened.node.id).length, 1);
  assert.equal(h.store.listResearchMessagesByNode(opened.node.id).filter(message => !message.termPreviewId && message.role === "user").length, 0);
  assert.equal(h.store.listChildNodes(source.node.id).length, 1);
});

test("concurrent selection and marker opens share live progress, one model call, node and original message", async t => {
  const calls: ResearchGenerationRequest[] = [];
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  const h = await createHarness({ autoRunResearchTasks: false, provider: {
    provider: "shared", model: "shared", async *generate(request) {
      calls.push(request); yield "共享解释的开头。"; entered(); await gate; yield "解释完成。";
    },
  } });
  t.after(() => h.close());
  const source = await createCompletedAssistant(h, "The **REST** architecture describes an API.");
  const selection = await exactVisibleSelection(h, source, source.marker);
  const [manual, marker] = await Promise.all([
    h.service.termPreviews.startSelection(source.node.id, selection.id, randomUUID()),
    h.service.termPreviews.start(source.node.id, { messageId: source.assistant.id, marker: source.marker }, randomUUID()),
  ]);
  assert.equal(manual.preview.id, marker.preview.id);
  const [a, b] = await Promise.all([
    h.service.nodeGrowth.startChildNodeFromTermPreview(manual.preview.id, randomUUID()),
    h.service.nodeGrowth.startChildNodeFromTermPreview(marker.preview.id, randomUUID()),
  ]);
  assert.equal(a.node.id, b.node.id); assert.equal(a.outputMessage.id, b.outputMessage.id);
  assert.equal(a.task.id, manual.preview.id); assert.equal(a.task.status, "queued");
  const explicit = await h.service.nodeGrowth.createExplicitChildNode(source.node.id, {
    source: { kind: "weak_marker", previewId: marker.preview.id, messageId: source.assistant.id, marker: source.marker },
  }, randomUUID());
  assert.equal(explicit.node.id, a.node.id, "the explicit child endpoint also reuses an explanation still in progress");
  await h.service.research.processTask(a.task.id);
  assert.equal(calls.length, 0, "the chat recovery runner must not execute an explanation");
  const running = h.service.termPreviews.processTask(manual.preview.id);
  await started;
  assert.equal(h.store.getResearchMessage(a.outputMessage.id)!.content, "共享解释的开头。");
  assert.equal(h.store.getResearchTask(a.task.id)!.status, "streaming");
  const reopened = await h.service.nodeGrowth.startChildNodeFromTermPreview(marker.preview.id, randomUUID());
  assert.equal(reopened.outputMessage.id, a.outputMessage.id);
  release(); await running;
  assert.equal(calls.length, 1);
  assert.equal(h.store.getResearchTask(a.task.id)!.status, "completed");
  assert.equal(h.store.getResearchMessage(a.outputMessage.id)!.content, "共享解释的开头。解释完成。");
  assert.equal(h.store.listChildNodes(source.node.id).length, 1);
  assert.equal(h.store.listResearchMessagesByNode(a.node.id).length, 2);
});

test("concurrent entrances spanning mixed Markdown formats share one explanation", async t => {
  const calls: ResearchGenerationRequest[] = [];
  const h = await createHarness({ autoRunResearchTasks: false, provider: providerWithAnswer("同一段的解释", calls) });
  t.after(() => h.close());
  const source = await createCompletedAssistant(h, "The **REST** and *API* interfaces are related.");
  const raw = "**REST** and *API*";
  const marker = (await persistMarkerTask(h.store, source.assistant, [{ ...source.marker, text: raw,
    startOffset: source.assistant.content.indexOf(raw), endOffset: source.assistant.content.indexOf(raw) + raw.length }])).markers[0]!;
  const selection = await exactVisibleSelection(h, source, marker);
  const [manual, weak] = await Promise.all([
    h.service.termPreviews.startSelection(source.node.id, selection.id, randomUUID()),
    h.service.termPreviews.start(source.node.id, { messageId: source.assistant.id, marker }, randomUUID()),
  ]);
  assert.equal(manual.preview.id, weak.preview.id);
  await Promise.all([h.service.termPreviews.processTask(manual.preview.id), h.service.termPreviews.processTask(weak.preview.id)]);
  const [a, b] = await Promise.all([
    h.service.nodeGrowth.startChildNodeFromTermPreview(manual.preview.id, randomUUID(), undefined, selection),
    h.service.nodeGrowth.startChildNodeFromTermPreview(weak.preview.id, randomUUID(), { messageId: source.assistant.id, marker }),
  ]);
  assert.equal(a.node.id, b.node.id);
  assert.equal(a.outputMessage.id, b.outputMessage.id);
  assert.equal(calls.length, 1);
});

test("failed and stopped explanations retry the same task and message without accepting stale output", async t => {
  let calls = 0, release!: () => void, entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  const h = await createHarness({ autoRunResearchTasks: false, provider: {
    provider: "retry", model: "retry", async *generate() {
      calls++;
      if (calls === 1) { yield "停止前的片段"; entered(); await gate; yield "不应继续写入"; }
      else if (calls === 2) { yield "失败的片段"; throw new Error("controlled failure"); }
      else yield "重试后的完整解释";
    },
  } });
  t.after(() => h.close());
  const source = await createCompletedAssistant(h, "REST describes an API.");
  const selection = await exactVisibleSelection(h, source, source.marker);
  const { preview } = await h.service.termPreviews.startSelection(source.node.id, selection.id, randomUUID());
  const child = await h.service.nodeGrowth.startChildNodeFromTermPreview(preview.id, randomUUID());
  const running = h.service.termPreviews.processTask(preview.id);
  await started;
  await h.service.research.stopTask(child.task.id);
  release(); await running;
  assert.equal(h.store.getResearchTask(child.task.id)!.status, "stopped");
  assert.equal(h.store.getResearchMessage(child.outputMessage.id)!.content, "停止前的片段");
  await h.service.research.retryTask(child.task.id);
  await h.service.termPreviews.processTask(preview.id);
  assert.equal(h.store.getResearchTask(child.task.id)!.status, "failed");
  await Promise.all([h.service.research.retryTask(child.task.id), h.service.research.retryTask(child.task.id)]);
  await Promise.all([h.service.termPreviews.processTask(preview.id), h.service.termPreviews.processTask(preview.id)]);
  const reopened = await h.service.nodeGrowth.startChildNodeFromTermPreview(preview.id, randomUUID());
  assert.equal(reopened.node.id, child.node.id); assert.equal(reopened.task.id, child.task.id);
  assert.equal(reopened.outputMessage.id, child.outputMessage.id);
  assert.equal(reopened.outputMessage.content, "重试后的完整解释");
  assert.equal(reopened.task.generationAttempt, 3); assert.equal(calls, 3);
  await assert.rejects(h.service.research.regenerateTask(child.task.id), /last answer/);
});

test("a saved formatted marker explanation is reused by both current entrances", async t => {
  const calls: ResearchGenerationRequest[] = [];
  const h = await createHarness({ autoRunResearchTasks: false, provider: providerWithAnswer("不应再次生成", calls) });
  t.after(() => h.close());
  const source = await createCompletedAssistant(h, "The **REST** architecture describes an API.");
  const selection = await exactVisibleSelection(h, source, source.marker);
  const formatted = { ...source.marker, text: "**REST**", startOffset: source.marker.startOffset - 2, endOffset: source.marker.endOffset + 2 };
  const marker = (await persistMarkerTask(h.store, source.assistant, [formatted])).markers[0]!;
  const originalSelection = buildTermMentionSelection(source.session, source.node, source.assistant, marker);
  const now = new Date().toISOString();
  const old: ResearchTermPreviewRecord = {
    id: randomUUID(), sessionId: source.session.id, nodeId: source.node.id, messageId: source.assistant.id,
    marker, entityId: marker.entityId, markerKey: termPreviewMarkerKey(source.assistant.id, marker),
    idempotencyKey: randomUUID(), selectionId: originalSelection.id, status: "completed", retryable: false,
    content: "已经保存的解释", promptVersion: TERM_PREVIEW_PROMPT_VERSION, createdAt: now, updatedAt: now, completedAt: now,
  };
  await h.store.createResearchTermPreview(old, originalSelection);
  const manual = await h.service.termPreviews.startSelection(source.node.id, selection.id, randomUUID());
  const weak = await h.service.termPreviews.start(source.node.id, { messageId: source.assistant.id, marker }, randomUUID());
  assert.equal(manual.preview.id, old.id); assert.equal(weak.preview.id, old.id);
  const child = await h.service.nodeGrowth.startChildNodeFromTermPreview(old.id, randomUUID(), undefined, selection);
  assert.equal(child.outputMessage.content, old.content);
  assert.equal(h.store.listResearchTermPreviewsByNode(source.node.id).length, 1);
  assert.equal(calls.length, 0);
});

test("manual explanation accepts an unmarked cross-paragraph selection and preserves its complete source context", async t => {
  const calls: ResearchGenerationRequest[] = [];
  const h = await createHarness({ autoRunResearchTasks: false, provider: providerWithAnswer("跨段解释", calls) });
  t.after(() => h.close());
  const source = await createCompletedAssistant(h, "REST is one example.\n\n第二段含 **加粗文字**，需要一起解释。", "解释段落之间的关系");
  const projection = projectMarkdownDocument(source.assistant.content);
  const text = markdownStableVisibleText(projection);
  const selected = resolveMarkdownVisibleRange(projection, { start: 0, end: text.length }, text)!;
  const { selection } = await h.service.researchSelections.createSelection(source.session.id, { nodeId: source.node.id,
    anchor: { kind: "message", messageId: source.assistant.id, blockOrdinal: 0, startOffset: selected.sourceRange.start,
      endOffset: selected.sourceRange.end, exact: text, location: { contentId: source.assistant.id,
        bodyVersionId: researchBodyVersionId(source.assistant.id, source.assistant.content), exact: text,
        sourceRange: { startOffset: selected.sourceRange.start, endOffset: selected.sourceRange.end }, visibleRange: { startOffset: 0, endOffset: text.length } } },
  }, randomUUID());
  const response = await postJson(h.base, h.token, `/v1/research-nodes/${source.node.id}/selection-explanations`, { selectionId: selection.id }, randomUUID());
  assert.equal(response.status, 202);
  const accepted = await response.json() as ResearchTermPreviewAccepted;
  assert.equal(h.store.listChildNodes(source.node.id).length, 0);
  const readView = async () => {
    const result = await fetch(`${h.base}/v1/research-nodes/${source.node.id}`, { headers: { Authorization: `Bearer ${h.token}` } });
    assert.equal(result.status, 200);
    return result.json() as Promise<ResearchNodeView>;
  };
  const waiting = (await readView()).termPreviews;
  assert.equal(waiting?.length, 1);
  assert.equal(waiting[0]!.id, accepted.preview.id);
  assert.equal(waiting[0]!.status, "queued");
  assert.equal(waiting[0]!.marker.location?.exact, text);
  assert.equal(calls.length, 0, "restoring the source indicator must not generate an explanation");
  await h.service.termPreviews.processTask(accepted.preview.id);
  const rawPrompt = calls[0]!.messages[0]!.content;
  const attachmentMatch = rawPrompt.match(/<attachment title="选中位置及局部原文语境">\n([\s\S]*?)\n<\/attachment>/);
  assert.ok(attachmentMatch);
  const material = JSON.parse(attachmentMatch[1]!);
  assert.equal(material.selected, text);
  assert.equal("sourceBody" in material, false, "T1 removes whole-body sourceBody in favor of bounded local context");
  assert.match(material.paragraph, /第二段含 \*\*加粗文字\*\*/);
  assert.equal(material.sourceQuestion, "解释段落之间的关系");
  assert.equal(h.store.getResearchTermPreview(accepted.preview.id)!.content, "跨段解释");
  assert.equal((await readView()).termPreviews?.[0]?.content, "跨段解释");
  assert.equal((await readView()).termPreviews?.[0]?.status, "completed");
  assert.equal(h.store.listChildNodes(source.node.id).length, 0, "viewing an explanation does not create a node");
  const enter = await postJson(h.base, h.token, `/v1/research-term-previews/${accepted.preview.id}/grow`, {}, randomUUID());
  assert.equal(enter.status, 202);
  const child = await enter.json() as NodeGrowthAccepted;
  assert.equal(child.outputMessage.content, "跨段解释");
  assert.equal(child.task.id, accepted.preview.id);
  assert.equal(calls.length, 1);
});


test("three position-scoped previews share chat execution, keep citations on growth, and do not add parent turns", async t => {
  const queries: string[] = [];
  let answerCalls = 0;
  const h = await createHarness({ autoRunResearchTasks: false, provider: {
    provider: "preview-search", model: "shared",
    async resolveTaskRoute() { return { provider: "preview-search", model: "shared", thinkingEnabled: false, webSearchRoute: "external_context", searchProvider: "brave" }; },
    async *generate() { throw new Error("unexpected legacy generator"); },
    async prepareWebSearchContext(messages) {
      const query = messages[0]!.content; queries.push(query);
      const source = { id: "document", title: "API 规范", url: "https://example.org/api" };
      return { provider: "brave", context: "", call: { id: "lookup-1", status: "completed" }, sources: [source], entries: [{ source, content: "API 表示应用程序接口。" }] };
    },
    async *streamDirectChatStep(input) {
      answerCalls++;
      const isApiQuestion = input.messages.some((m) => m.role === "user" && m.content.startsWith("解释一下「API」。"));
      const hasWebResult = input.messages.some((m) => m.role === "tool");
      if (isApiQuestion && !hasWebResult && input.tools?.length) {
        yield "我先去核对一下。";
        await input.onToolCall?.({ toolCallId: "tc-api", toolName: "web_search", args: { query: "API 定义" } });
        input.onDone({ finishReason: "tool_calls" });
        return;
      }
      yield isApiQuestion && hasWebResult ? "API 表示应用程序接口。【1】" : "本处解释。";
      input.onDone({ finishReason: "stop" });
    },
  }});
  t.after(() => h.close());
  const f = await createCompletedAssistant(h, "REST API 通过 HTTP 工作。");
  await h.store.updateResearchNodeComposerPreferences(f.node.id, { webSearchMode: "on_demand", thinkingEnabled: false });
  const before = h.store.listResearchMessageBodiesByNode(f.node.id);
  const previews = await Promise.all(["REST", "API", "HTTP"].map(async text => {
    const marker = f.markers.find(term => term.text === text)!;
    const accepted = await h.service.termPreviews.start(f.node.id, { messageId: f.assistant.id, marker }, randomUUID());
    await h.service.termPreviews.processTask(accepted.preview.id);
    return h.service.termPreviews.getPreview(accepted.preview.id);
  }));
  assert.deepEqual(previews.map(p => p.searchStatus), ["not_searched", "cited", "not_searched"]);
  assert.deepEqual(queries, ["API 定义"]); assert.equal(answerCalls, 4);
  assert.deepEqual(h.store.listResearchMessageBodiesByNode(f.node.id), before);
  const saved = previews[1]!;
  assert.equal(saved.content, "API 表示应用程序接口。");
  assert.equal(saved.webSearch?.citations.length, 1);
  await h.store.updateResearchNodeComposerPreferences(f.node.id, { webSearchMode: "off", thinkingEnabled: false });
  const repeat = await h.service.termPreviews.start(f.node.id, { messageId: f.assistant.id, marker: saved.marker }, randomUUID());
  assert.equal(repeat.preview.id, saved.id);
  const child = await h.service.nodeGrowth.startChildNodeFromTermPreview(saved.id, randomUUID());
  const message = h.store.getResearchMessage(child.outputMessage.id)!;
  assert.equal(message.content, saved.content);
  assert.deepEqual(message.webSearch?.citations, saved.webSearch?.citations);
  assert.notEqual(message.webSearch?.bodyVersionId, saved.webSearch?.bodyVersionId);
  assert.equal(child.task.completionMetadata?.searchStatus, "cited");
  assert.equal(answerCalls, 4);
  const next = await h.service.research.submitMessageToNode(f.node.id, "继续原问题", randomUUID());
  await h.service.research.processTask(next.task.id);
  assert.equal(h.store.listResearchMessageBodiesByNode(f.node.id).length, before.length + 2);
});

test("subscription native tool search serves required and on-demand marker previews, preserves sources on growth, and surfaces quota failure", async t => {
  let quotaExceeded = false;
  const nativeQueries: string[] = [];
  const gateway = new ModelGateway(new ChatGptPlanResponsesProvider({ accessToken: () => "controlled-preview", fetchImpl: async (_input, init) => {
    const body = JSON.parse(String(init?.body));
    const hasToolOutput = Array.isArray(body.input) && body.input.some((item: { type?: string }) => item.type === "function_call_output");
    if (quotaExceeded) {
      return new Response(`data: ${JSON.stringify({ type: "error", code: "subscription_sharing_usage_limit_exceeded", message: "private quota details" })}\n\n`);
    }
    if (!hasToolOutput) {
      const args = JSON.stringify({ query: "API 定义" });
      const frames = [
        { type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: "fc_1", call_id: "call_api_1", name: "web_search", arguments: "" } },
        { type: "response.function_call_arguments.done", item_id: "fc_1", output_index: 0, call_id: "call_api_1", name: "web_search", arguments: args },
        { type: "response.completed", response: { model: body.model, output: [{ type: "function_call", id: "fc_1", call_id: "call_api_1", name: "web_search", arguments: args }] } },
      ];
      return new Response(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join(""));
    }
    const frames = [
      { type: "response.output_text.delta", delta: "API 表示应用程序接口。【1】" },
      { type: "response.completed", response: { model: body.model } },
    ];
    return new Response(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join(""));
  } }), { model: "gpt-controlled" });
  const h = await createHarness({ autoRunResearchTasks: false, provider: {
    provider: "openai-chatgpt-plan", model: "gpt-controlled",
    async resolveTaskRoute() { return { provider: "openai-chatgpt-plan", model: "gpt-controlled", thinkingEnabled: false, webSearchRoute: "external_context", searchProvider: "tavily" }; },
    async *generate() { throw new Error("unexpected legacy generator"); },
    async prepareWebSearchContext(messages) {
      nativeQueries.push(messages[0]!.content);
      const source = { id: "api-spec", title: "接口规范", url: "https://example.org/api" };
      return {
        provider: "tavily",
        call: { id: "preview-search", status: "completed" },
        sources: [source],
        entries: [{ source, content: "API 表示应用程序接口。" }],
        context: "API 表示应用程序接口。",
      };
    },
    async *streamDirectChatStep(input) {
      yield* gateway.streamDirectChatStep(input.messages, {
        tools: input.tools,
        toolChoice: input.toolChoice,
        onToolCall: input.onToolCall,
        onDone: input.onDone,
        signal: input.signal,
      });
    },
  } });
  t.after(h.close);
  for (const mode of ["required", "on_demand"] as const) {
    const source = await createCompletedAssistant(h, "REST API 通过 HTTP 工作。");
    await h.store.updateResearchNodeComposerPreferences(source.node.id, { webSearchMode: mode, thinkingEnabled: false });
    const before = h.store.listResearchMessageBodiesByNode(source.node.id);
    const marker = source.markers.find(marker => marker.text === "API")!;
    const started = await h.service.termPreviews.start(source.node.id, { messageId: source.assistant.id, marker }, randomUUID());
    await h.service.termPreviews.processTask(started.preview.id);
    const preview = h.service.termPreviews.getPreview(started.preview.id);
    assert.equal(preview.status, "completed", JSON.stringify({ error: preview.error }));
    assert.equal(preview.searchStatus, "cited");
    assert.equal(preview.content, "API 表示应用程序接口。");
    assert.equal(preview.webSearch?.citations.length, 1);
    assert.deepEqual(h.store.listResearchMessageBodiesByNode(source.node.id), before);
    const child = await h.service.nodeGrowth.startChildNodeFromTermPreview(preview.id, randomUUID());
    const saved = h.store.getResearchMessage(child.outputMessage.id)!;
    assert.equal(saved.content, preview.content);
    assert.deepEqual(saved.webSearch?.citations, preview.webSearch?.citations);
  }
  quotaExceeded = true;
  const source = await createCompletedAssistant(h, "REST API 通过 HTTP 工作。");
  await h.store.updateResearchNodeComposerPreferences(source.node.id, { webSearchMode: "on_demand", thinkingEnabled: false });
  const started = await h.service.termPreviews.start(source.node.id, { messageId: source.assistant.id, marker: source.markers.find(marker => marker.text === "API")! }, randomUUID());
  await h.service.termPreviews.processTask(started.preview.id);
  const failed = h.service.termPreviews.getPreview(started.preview.id);
  assert.equal(failed.status, "failed");
  assert.match(failed.error!.message, /ChatGPT 订阅用量已达上限/);
  assert.doesNotMatch(failed.error!.message, /private quota details|未找到/);
  assert.equal(nativeQueries.length, 2);
});

test("explicit direct child node creation preserves first-question citations independently from node origin", async t => {
  const h = await createHarness({ autoRunResearchTasks: false, provider: providerWithAnswer("新节点回答。", []) });
  t.after(() => h.close());
  const source = await createCompletedAssistant(h, "REST describes an HTTP resource architecture.");
  const selection = await exactVisibleSelection(h, source, source.marker);

  const created = await h.service.nodeGrowth.createExplicitChildNode(
    source.node.id,
    {
      source: { kind: "direct" },
      firstQuestion: {
        content: "为什么它按资源建模？",
        citations: [{ selectionId: selection.id, question: "对比 RPC" }],
      },
    },
    randomUUID(),
  );
  assert.equal(created.node.originSelectionId, undefined);
  assert.equal(created.firstTurn?.inputMessage.mainQuestion, "为什么它按资源建模？");
  assert.equal(created.firstTurn?.inputMessage.citations?.length, 1);
  assert.equal(created.firstTurn?.inputMessage.citations?.[0]?.selectionId, selection.id);
  assert.equal(created.firstTurn?.inputMessage.citations?.[0]?.question, "对比 RPC");

  const cardQuestionOnly = await h.service.nodeGrowth.createExplicitChildNode(
    source.node.id,
    {
      source: { kind: "direct" },
      firstQuestion: {
        content: "",
        citations: [{ selectionId: selection.id, question: "仅卡片内追问" }],
      },
    },
    randomUUID(),
  );
  assert.equal(cardQuestionOnly.node.originSelectionId, undefined);
  assert.equal(cardQuestionOnly.firstTurn?.inputMessage.citations?.[0]?.question, "仅卡片内追问");
});

test("compact term previews force thinking off even when parent node uses default balanced or high thinking, and stay safe on unknown/mandatory-thinking models", async (t) => {
  const cases = [
    {
      name: "deepseek_balanced_default",
      capability: { status: "supported" as const, protocol: "thinking_type" as const, values: ["off" as const, "low" as const, "high" as const, "max" as const], defaultValue: "low" as const, canDisable: true, output: "reasoning_content" as const, source: "test" },
      parentPrefs: { webSearchMode: "on_demand" as const, thinking: "high" as const, thinkingEnabled: true },
      expectedValue: "off" as const,
      expectedApplied: false,
    },
    {
      name: "unknown_provider_default",
      capability: { status: "unknown" as const, protocol: "unknown" as const, values: ["provider_default" as const], defaultValue: "provider_default" as const, canDisable: false, output: "none" as const, source: "unverified" },
      parentPrefs: { webSearchMode: "on_demand" as const, thinkingEnabled: false },
      expectedValue: "provider_default" as const,
      expectedApplied: false,
    },
    {
      name: "mandatory_subscription_thinking",
      capability: { status: "supported" as const, protocol: "responses_reasoning" as const, values: ["low" as const, "medium" as const, "high" as const], defaultValue: "medium" as const, canDisable: false, output: "summary" as const, source: "subscription_model_catalog" },
      parentPrefs: { webSearchMode: "on_demand" as const, thinking: "high" as const, thinkingEnabled: true },
      expectedValue: "low" as const,
      expectedApplied: true,
    },
  ];
  for (const item of cases) {
    await t.test(item.name, async (t) => {
      const baseProvider = providerWithAnswer("REST explanation.", []);
      const h = await createHarness({
        autoRunResearchTasks: false,
        provider: {
          ...baseProvider,
          async resolveTaskRoute() {
            return { provider: "fixture", model: "fixture", thinkingEnabled: false, thinkingCapability: item.capability };
          },
        },
      });
      t.after(() => h.close());
      const source = await createCompletedAssistant(h, "REST is an architectural style.");
      await h.store.updateResearchNodeComposerPreferences(source.node.id, item.parentPrefs);
      const accepted = await h.service.termPreviews.start(
        source.node.id,
        { messageId: source.assistant.id, marker: source.marker },
        randomUUID(),
      );
      assert.equal(accepted.preview.executionIntent?.thinking.control?.value, item.expectedValue);
      assert.equal(accepted.preview.executionIntent?.thinking.applied, item.expectedApplied);
    });
  }
});

test("term preview streams thinking_delta/reset_body/delta, supports one-way deep expand with atomic swap and lossless failure rollback, and rejects expand after growth", async (t) => {
  let failExpansion = false;
  let callIndex = 0;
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
  const provider: ResearchGenerationProvider = {
    provider: "s5-stream",
    model: "s5-stream-model",
    async resolveTaskRoute() {
      return { provider: "s5-stream", model: "s5-stream-model", thinkingEnabled: true, thinkingCapability: capability };
    },
    async *generate() {
      yield "REST is an architectural style.";
    },
    async *streamDirectChatStep(input) {
      callIndex += 1;
      const systemText = input.messages.filter((m) => m.role === "system").map((m) => m.content).join("\n\n");
      seenSystems.push(systemText);
      if (input.purpose !== "term_preview") {
        yield "REST is an architectural style.";
        input.onDone({ model: "s5-stream-model", finishReason: "stop" });
        return;
      }
      if (failExpansion) {
        await input.onThinking?.("准备深度展开思考…", "reasoning_content");
        yield "部分展开内容";
        throw new Error("simulated expansion upstream failure");
      }
      if (systemText.includes("完整详讲")) {
        if (input.stepIndex === 0) {
          await input.onThinking?.("先分析核心机制", "reasoning_content");
          yield "我先查一下过渡废话";
          await input.onToolCall?.({ toolCallId: "tc-1", toolName: "web_search", args: { query: "REST" } });
          input.onDone({ model: "s5-stream-model", finishReason: "tool-calls" });
          return;
        }
        await input.onThinking?.("再组织完整详讲", "reasoning_content");
        yield "完整详讲第一段。";
        yield "完整详讲第二段。";
        input.onDone({ model: "s5-stream-model", finishReason: "stop" });
        return;
      }
      yield "紧凑精讲原版内容。";
      input.onDone({ model: "s5-stream-model", finishReason: "stop" });
    },
  };
  const h = await createHarness({ autoRunResearchTasks: false, provider });
  t.after(() => h.close());
  const source = await createCompletedAssistant(h, "REST is an architectural style.");

  // 1. Default compact mode forces thinking off and renders compact guidance.
  const started = await h.service.termPreviews.start(
    source.node.id,
    { messageId: source.assistant.id, marker: source.marker },
    randomUUID(),
  );
  assert.equal(started.preview.mode, "compact");
  assert.equal(started.preview.executionIntent?.thinking.control?.value, "off");
  assert.equal(started.preview.executionIntent?.thinking.applied, false);
  await h.service.termPreviews.processTask(started.preview.id);
  const compactDone = h.service.termPreviews.getPreview(started.preview.id);
  assert.equal(compactDone.status, "completed");
  assert.equal(compactDone.mode, "compact");
  assert.equal(compactDone.content, "紧凑精讲原版内容。");

  // 2. Expansion failure rolls back cleanly without losing compact content.
  failExpansion = true;
  const expandQueued = await h.service.termPreviews.expandPreview(compactDone.id);
  assert.equal(expandQueued.status, "completed");
  assert.equal(expandQueued.content, "紧凑精讲原版内容。", "must not clear compact content before expansion");
  assert.equal(expandQueued.expanding?.status, "queued");
  assert.equal(expandQueued.expanding?.executionIntent?.thinking.control?.value, "low");
  assert.equal(expandQueued.expanding?.executionIntent?.thinking.applied, true);
  await h.service.termPreviews.processTask(compactDone.id);
  const afterFailure = h.service.termPreviews.getPreview(compactDone.id);
  assert.equal(afterFailure.status, "completed");
  assert.equal(afterFailure.mode, "compact");
  assert.equal(afterFailure.content, "紧凑精讲原版内容。");
  assert.equal(afterFailure.expanding, undefined);
  assert.ok(afterFailure.expansionError?.message);

  // 3. Successful expansion streams thinking_delta + reset_body + delta and atomically swaps to detailed.
  failExpansion = false;
  const expandRetry = await h.service.termPreviews.expandPreview(compactDone.id);
  assert.equal(expandRetry.expanding?.status, "queued");
  assert.equal(expandRetry.content, "紧凑精讲原版内容。");
  // Growing while expansion is in progress must fail with 409 conflict.
  const growDuringExpand = await fetch(`${h.base}/v1/research-term-previews/${compactDone.id}/grow`, {
    method: "POST",
    headers: { ...headers(h.token), "Idempotency-Key": randomUUID() },
    body: "{}",
  });
  assert.equal(growDuringExpand.status, 409);

  const liveExpandRes = await fetch(`${h.base}/v1/research-term-preview-tasks/${compactDone.id}/events`, {
    headers: headers(h.token),
  });
  assert.equal(liveExpandRes.status, 200);
  const liveExpandReader = liveExpandRes.body!.getReader();
  const liveExpandDecoder = new TextDecoder();
  let liveSseBody = "";
  const initialExpandChunk = await liveExpandReader.read();
  if (!initialExpandChunk.done) liveSseBody += liveExpandDecoder.decode(initialExpandChunk.value, { stream: true });

  await h.service.termPreviews.processTask(compactDone.id);
  while (true) {
    const nextChunk = await liveExpandReader.read();
    if (nextChunk.done) break;
    liveSseBody += liveExpandDecoder.decode(nextChunk.value, { stream: true });
  }
  liveSseBody += liveExpandDecoder.decode();
  assert.match(liveSseBody, /event: thinking_delta/);
  assert.match(liveSseBody, /event: reset_body/);
  assert.match(liveSseBody, /event: delta/);
  assert.match(liveSseBody, /event: completed/);
  for (const match of liveSseBody.matchAll(/event: (?:delta|thinking_delta)\ndata: ([^\n]+)\n/g)) {
    const payload = JSON.parse(match[1]!) as Record<string, unknown>;
    assert.equal(Object.hasOwn(payload, "preview"), false, "expanding delta/thinking_delta must omit full preview");
    assert.equal(payload.target, "expanding");
    assert.equal(typeof payload.offset, "number");
  }

  const expanded = h.service.termPreviews.getPreview(compactDone.id);
  assert.equal(expanded.status, "completed");
  assert.equal(expanded.mode, "detailed");
  assert.equal(expanded.content, "完整详讲第一段。完整详讲第二段。");
  assert.equal(expanded.reasoning, "先分析核心机制再组织完整详讲");
  assert.equal(expanded.expanding, undefined);
  assert.equal(expanded.expansionError, undefined);

  const sseResponse = await fetch(`${h.base}/v1/research-term-preview-tasks/${compactDone.id}/events`, {
    headers: headers(h.token),
  });
  assert.equal(sseResponse.status, 200);
  const sseBody = await sseResponse.text();
  assert.equal((sseBody.match(/event: snapshot/g) ?? []).length, 1);
  assert.doesNotMatch(sseBody, /event: reset_body|event: completed|event: delta|event: thinking_delta/);
  const expandedSnapshot = JSON.parse(sseBody.match(/event: snapshot\ndata: ([^\n]+)\n/)![1]!) as {
    snapshotSeq: number;
    preview: { status: string; mode: string; content: string; reasoning?: string };
  };
  assert.ok(expandedSnapshot.snapshotSeq > 0);
  assert.equal(expandedSnapshot.preview.status, "completed");
  assert.equal(expandedSnapshot.preview.mode, "detailed");
  assert.equal(expandedSnapshot.preview.content, "完整详讲第一段。完整详讲第二段。");
  assert.equal(expandedSnapshot.preview.reasoning, "先分析核心机制再组织完整详讲");
  assert.ok(seenSystems.some((text) => text.includes("完整详讲")));

  // 4. Once grown into a focus child node, HTTP /expand strictly returns 409 and never mutates the child node.
  const source2 = await createCompletedAssistant(h, "REST is an architectural style.");
  const compact2 = await h.service.termPreviews.start(
    source2.node.id,
    { messageId: source2.assistant.id, marker: source2.marker },
    randomUUID(),
  );
  await h.service.termPreviews.processTask(compact2.preview.id);
  const grown = await h.service.nodeGrowth.startChildNodeFromTermPreview(compact2.preview.id, randomUUID());
  assert.ok(grown.node.id);
  const expandAfterGrow = await fetch(`${h.base}/v1/research-term-preview-tasks/${compact2.preview.id}/expand`, {
    method: "POST",
    headers: headers(h.token),
    body: "{}",
  });
  assert.equal(expandAfterGrow.status, 409);
  const conflictPayload = await expandAfterGrow.json() as { error: { code: string } };
  assert.equal(conflictPayload.error.code, "already_grown");
  assert.equal(h.store.getResearchMessage(grown.outputMessage.id)?.content, "紧凑精讲原版内容。");
  assert.ok(callIndex >= 3);
});

test("global weak-marker explanationMode=detailed starts popups directly in detailed mode with balanced thinking", async (t) => {
  const capability = {
    status: "supported" as const,
    protocol: "thinking_type" as const,
    values: ["off" as const, "low" as const, "high" as const, "max" as const],
    defaultValue: "low" as const,
    canDisable: true,
    output: "reasoning_content" as const,
    source: "test",
  };
  const baseProvider = providerWithAnswer("完整详讲直出。", []);
  const h = await createHarness({
    autoRunResearchTasks: false,
    provider: {
      ...baseProvider,
      async resolveTaskRoute() {
        return { provider: "fixture", model: "fixture", thinkingEnabled: true, thinkingCapability: capability };
      },
    },
  });
  t.after(() => h.close());
  await h.service.updateWeakMarkerSettings({ concept: true, insight: false, explanationMode: "detailed" });
  const source = await createCompletedAssistant(h, "REST is an architectural style.");
  const accepted = await h.service.termPreviews.start(
    source.node.id,
    { messageId: source.assistant.id, marker: source.marker },
    randomUUID(),
  );
  assert.equal(accepted.preview.mode, "detailed");
  assert.equal(accepted.preview.executionIntent?.thinking.control?.value, "low");
  assert.equal(accepted.preview.executionIntent?.thinking.applied, true);
});

test("term preview SSE emits retry: 1000, named ping/reconnect, and tears down on disconnect in <200ms", async (t) => {
  const h = await createHarness({
    autoRunResearchTasks: false,
    provider: providerWithAnswer("闲置 SSE 测试。", []),
    sse: { redrainMs: 1_000, pingIntervalMs: 40, maxLifetimeMs: 170 },
  });
  t.after(() => h.close());
  const source = await createCompletedAssistant(h, "REST is an architectural style.");
  const accepted = await h.service.termPreviews.start(
    source.node.id,
    { messageId: source.assistant.id, marker: source.marker },
    randomUUID(),
  );
  const sseText = await (await fetch(`${h.base}/v1/research-term-preview-tasks/${accepted.preview.id}/events`, {
    headers: headers(h.token),
  })).text();
  assert.ok(sseText.startsWith("retry: 1000\n\n"));
  assert.match(sseText, /event: ping\ndata: \{\}\n\n/);
  assert.doesNotMatch(sseText, /: keep-alive/);
  assert.ok(sseText.endsWith("event: reconnect\ndata: {}\n\n"));

  const longH = await createHarness({
    autoRunResearchTasks: false,
    provider: providerWithAnswer("长连接断开测试。", []),
    sse: { redrainMs: 5_000, pingIntervalMs: 5_000, maxLifetimeMs: 30_000 },
  });
  t.after(() => longH.close());
  const longSource = await createCompletedAssistant(longH, "REST is an architectural style.");
  const longAccepted = await longH.service.termPreviews.start(
    longSource.node.id,
    { messageId: longSource.assistant.id, marker: longSource.marker },
    randomUUID(),
  );
  const taskEvents = (longH.service.research as unknown as { taskEvents: EventEmitter }).taskEvents;
  await new Promise<void>((resolve, reject) => {
    const req = httpGet(`${longH.base}/v1/research-term-preview-tasks/${longAccepted.preview.id}/events`, {
      agent: false,
      headers: { Authorization: `Bearer ${longH.token}` },
    }, (res) => {
      let seen = "";
      res.on("data", (chunk: Buffer) => {
        seen += chunk.toString("utf8");
        if (!seen.includes("event: snapshot")) return;
        assert.equal(taskEvents.listenerCount(longAccepted.preview.id), 1);
        const start = Date.now();
        req.destroy();
        const poll = () => {
          if (taskEvents.listenerCount(longAccepted.preview.id) === 0) {
            assert.ok(Date.now() - start < 200, `teardown took ${Date.now() - start}ms`);
            resolve();
            return;
          }
          if (Date.now() - start >= 200) {
            reject(new Error("term preview SSE did not tear down within 200ms"));
            return;
          }
          setTimeout(poll, 5);
        };
        setTimeout(poll, 5);
      });
    });
    req.on("error", (err) => {
      if ((err as NodeJS.ErrnoException).code === "ECONNRESET") return;
      reject(err);
    });
  });
});

test("term preview freezes visualization on initial/expand and preserves frozen snapshot across general & quota_exhausted retries", async (t) => {
  let failCode: "quota_exhausted" | undefined;
  let activeConnectionId = "platform-conn";
  const observedPrompts: Array<{ sys0: string; sys1: string }> = [];

  const h = await createHarness({
    autoRunResearchTasks: false,
    provider: {
      provider: "viz-preview-test",
      model: "viz-preview-model",
      async resolveTaskRoute(_deep, _thinking, selection) {
        const connectionId = selection?.connectionId ?? activeConnectionId;
        return {
          provider: "viz-preview-test",
          model: "viz-preview-model",
          thinkingEnabled: false,
          modelIntent: {
            purpose: "chat",
            configurationSource: selection ? "node_selection" : "default_connection",
            configurationVersion: 1,
            providerProfileId: connectionId,
            connectionId,
            provider: "viz-preview-test",
            model: "viz-preview-model",
            apiMode: "openai_chat_completions",
          },
        };
      },
      async *generate() { throw new Error("unused"); },
      async *streamDirectChatStep(input) {
        const sysMsgs = input.messages.filter((m) => m.role === "system");
        observedPrompts.push({ sys0: sysMsgs[0]?.content ?? "", sys1: sysMsgs[1]?.content ?? "" });
        if (failCode === "quota_exhausted") {
          throw new ModelProviderHttpError("免费体验额度已用完", 402, "quota_exhausted");
        }
        yield "弹窗解释内容。";
        input.onDone({ model: "viz-preview-model", finishReason: "stop" });
      },
    },
  });
  t.after(() => h.close());

  assert.ok(TERM_PREVIEW_PROMPT_VERSION.startsWith("term-preview-"));
  // Ensure platform profile exists for quota recovery detection
  await h.store.saveProviderProfile({
    id: "platform-conn",
    managedBy: "platform",
    providerId: "deepseek",
    displayName: "Platform",
    baseUrl: "https://api.deepseek.com",
    model: "viz-preview-model",
    credentialConfigured: true,
    enabled: true,
    configurationVersion: 1,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });

  const source = await createCompletedAssistant(h, "REST API 通过 HTTP 通信。");
  const restMarker = source.markers.find((m) => m.text === "REST")!;
  const apiMarker = source.markers.find((m) => m.text === "API")!;

  // 1. Default OFF: compact explanation freezes visualization=false and omits Mermaid/viz wording
  const compactAccepted = await h.service.termPreviews.start(
    source.node.id,
    { messageId: source.assistant.id, marker: restMarker },
    randomUUID(),
  );
  assert.deepEqual(compactAccepted.preview.executionIntent?.visualization, { enabled: false });
  await h.service.termPreviews.processTask(compactAccepted.preview.id);
  assert.doesNotMatch(observedPrompts.at(-1)!.sys0, /```viz|```mermaid/i);
  assert.doesNotMatch(observedPrompts.at(-1)!.sys1, /Mermaid|viz/i);

  // 2. Turn visualization ON -> expandPreview freezes latest ON and uses detailed+viz guidance
  await h.service.updateVisualizationSettings({ enabled: true });
  const expanding = await h.service.termPreviews.expandPreview(compactAccepted.preview.id);
  assert.deepEqual(expanding.expanding?.executionIntent?.visualization, { enabled: true });
  // Turn OFF before running expansion -> still runs with frozen ON
  await h.service.updateVisualizationSettings({ enabled: false });
  await h.service.termPreviews.processTask(compactAccepted.preview.id);
  assert.match(observedPrompts.at(-1)!.sys0, /```viz/);
  assert.match(observedPrompts.at(-1)!.sys1, /```mermaid/);

  // 3. quota_exhausted retry preserves original frozen visualization=true even after live toggle turned OFF
  await h.service.updateVisualizationSettings({ enabled: true });
  failCode = "quota_exhausted";
  activeConnectionId = "platform-conn";
  const quotaPreview = await h.service.termPreviews.start(
    source.node.id,
    { messageId: source.assistant.id, marker: apiMarker },
    randomUUID(),
  );
  const frozenAt = quotaPreview.preview.executionIntent!.frozenAt;
  assert.deepEqual(quotaPreview.preview.executionIntent?.visualization, { enabled: true });
  await h.service.termPreviews.processTask(quotaPreview.preview.id);
  assert.equal(h.store.getResearchTermPreview(quotaPreview.preview.id)?.error?.code, "quota_exhausted");

  // Switch to personal connection and turn visualization OFF before retry
  activeConnectionId = "personal-conn";
  await h.service.updateVisualizationSettings({ enabled: false });
  failCode = undefined;
  const retried = await h.service.termPreviews.retryTask(quotaPreview.preview.id);
  assert.equal(retried.executionIntent?.model.connectionId, "personal-conn");
  assert.equal(retried.executionIntent?.frozenAt, frozenAt);
  assert.deepEqual(retried.executionIntent?.visualization, { enabled: true });
  await h.service.termPreviews.processTask(retried.id);
  assert.match(observedPrompts.at(-1)!.sys0, /```viz/);
});

test("term preview anchor tools: poteto cross-round recall, priorMentions, zero-tool simple concept, maxToolSteps none-cap, required web step-0 auto, and brain cloud block", async (t) => {
  const seenHops: Array<{
    stepIndex: number;
    toolChoice: unknown;
    system0: string;
    system1: string;
    userContent: string;
    toolMessages: string[];
    assistantReasoning?: string;
  }> = [];
  let scenario: "poteto" | "ast" | "max_steps" | "required_web" | "brain_cloud" = "poteto";
  let snapshotDuringTool: ReturnType<CaptureService["termPreviews"]["getTaskSnapshot"]> | undefined;
  let previewIdUnderTest = "";
  let recordUpdatedAtBeforeTool = "";
  let recordUpdatedAtDuringTool = "";

  const h = await createHarness({
    autoRunResearchTasks: false,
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
            values: ["off", "low", "high"],
            defaultValue: "low",
            canDisable: true,
            output: "reasoning_content",
            source: "test",
          },
          webSearchRoute: "external_context",
          searchProvider: "tavily",
        };
      },
      async prepareWebSearchContext(messages) {
        return {
          provider: "tavily",
          call: { id: "web-1", status: "completed", query: messages[0]?.content ?? "poteto" },
          sources: [{ id: "src-1", title: "Lauren Tan React Core", url: "https://example.com/poteto" }],
          context: "Lauren Tan (@poteto) worked on React Core and React Compiler.",
        };
      },
      async *generate() { throw new Error("unused"); },
      async *streamDirectChatStep(input) {
        const sys = input.messages.filter((m) => m.role === "system");
        const firstUser = input.messages.find((m) => m.role === "user");
        const toolMsgs = input.messages.filter((m) => m.role === "tool").map((m) => m.content);
        const lastAssistant = [...input.messages].reverse().find((m) => m.role === "assistant");
        seenHops.push({
          stepIndex: input.stepIndex,
          toolChoice: input.toolChoice,
          system0: sys[0]?.content ?? "",
          system1: sys[1]?.content ?? "",
          userContent: firstUser?.content ?? "",
          toolMessages: toolMsgs,
          assistantReasoning: lastAssistant?.reasoningContent,
        });

        if (scenario === "poteto") {
          if (input.stepIndex === 0) {
            recordUpdatedAtBeforeTool = h.store.getResearchTermPreview(previewIdUnderTest)?.updatedAt ?? "";
            await input.onToolCall?.({ toolCallId: "tc-parent-1", toolName: "read_parent_rounds", args: { rounds: [1], reason: "核实 poteto 身份" } });
            input.onDone({ model: "deepseek-flash", finishReason: "tool_calls" });
            return;
          }
          recordUpdatedAtDuringTool = h.store.getResearchTermPreview(previewIdUnderTest)?.updatedAt ?? "";
          assert.ok(toolMsgs.some((text) => text.includes("Lauren Tan (@poteto)")));
          yield "poteto 指前文第 1 轮介绍的前 React Core 成员 Lauren Tan（@poteto）。";
          input.onDone({ model: "deepseek-flash", finishReason: "stop" });
          return;
        }

        if (scenario === "ast") {
          yield "AST 是抽象语法树，用于静态分析代码结构。";
          input.onDone({ model: "deepseek-flash", finishReason: "stop" });
          return;
        }

        if (scenario === "max_steps") {
          if (input.stepIndex < 2) {
            await input.onToolCall?.({ toolCallId: `tc-loop-${input.stepIndex}`, toolName: "read_parent_rounds", args: { rounds: [1] } });
            input.onDone({ model: "deepseek-flash", finishReason: "tool_calls" });
            return;
          }
          assert.equal(input.toolChoice, "none", "compact mode step 2 (3rd hop) MUST enforce toolChoice: none");
          yield "末跳强制收口回答。";
          input.onDone({ model: "deepseek-flash", finishReason: "stop" });
          return;
        }

        if (scenario === "required_web") {
          if (input.stepIndex === 0) {
            assert.equal(input.toolChoice, "auto", "webRequired with preview directory MUST NOT force web_search on step 0");
            await input.onToolCall?.({ toolCallId: "tc-req-1", toolName: "read_parent_rounds", args: { rounds: [1] } });
            input.onDone({ model: "deepseek-flash", finishReason: "tool_calls" });
            return;
          }
          if (input.stepIndex === 1) {
            await input.onToolCall?.({ toolCallId: "tc-req-2", toolName: "web_search", args: { query: "Lauren Tan poteto React" } });
            input.onDone({ model: "deepseek-flash", finishReason: "tool_calls" });
            return;
          }
          yield "结合前文与检索结果，poteto 是 Lauren Tan。【1】";
          input.onDone({ model: "deepseek-flash", finishReason: "stop" });
          return;
        }

        if (scenario === "brain_cloud") {
          if (input.stepIndex === 0) {
            await input.onToolCall?.({ toolCallId: "tc-bc-1", toolName: "search_my_knowledge", args: { query: "poteto" } });
            input.onDone({ model: "deepseek-flash", finishReason: "tool_calls" });
            return;
          }
          assert.ok(toolMsgs.some((text) => text.includes("脑云中暂无可检索的已掌握知识单元")));
          yield "脑云不可用，基于原文回答。";
          input.onDone({ model: "deepseek-flash", finishReason: "stop" });
        }
      },
    },
    termMarkerExtractionProvider: {
      provider: "extract",
      model: "extract",
      async extractTermMarkers(input) {
        const text = input.blocks.map((b) => b.text).join("\n");
        const entities: unknown[] = [];
        if (text.includes("poteto")) {
          entities.push({
            entityId: "ent-poteto",
            markerKind: "concept",
            name: "poteto",
            aliases: [],
            category: "entity",
            description: "前端工程师",
            mentions: [{ blockOrdinal: 0, text: "poteto" }],
          });
        }
        if (text.includes("AST")) {
          entities.push({
            entityId: "ent-ast",
            markerKind: "concept",
            name: "AST",
            aliases: [],
            category: "abbreviation",
            description: "抽象语法树",
            mentions: [{ blockOrdinal: 0, text: "AST" }],
          });
        }
        return JSON.stringify({ currentTopicNames: [], entities });
      },
    },
  });
  t.after(() => h.close());

  // Seed two-round root conversation: Round 1 introduces Lauren Tan (@poteto); Round 2 references poteto + AST.
  const session = await h.service.research.createSession("AI 工程护栏讨论", randomUUID());
  const now1 = "2026-10-05T00:01:00.000Z";
  const now2 = "2026-10-05T00:02:00.000Z";
  await h.store.createResearchTurn(
    session,
    { id: "r1-u", sessionId: session.id, nodeId: session.id, role: "user", content: "介绍一下前端圈聊工程护栏的 poteto", status: "completed", createdAt: now1, updatedAt: now1 },
    { id: "r1-a", sessionId: session.id, nodeId: session.id, role: "assistant", content: "Lauren Tan (@poteto) 是前 React Core / React Compiler 核心成员，提出用 lint 护栏约束 AI coding。", status: "completed", createdAt: now1, updatedAt: now1 },
    { id: "r1-t", sessionId: session.id, nodeId: session.id, inputMessageId: "r1-u", outputMessageId: "r1-a", idempotencyKey: randomUUID(), status: "completed", retryable: false, promptVersion: "test", createdAt: now1, updatedAt: now1 },
  );
  const round2Text = "你上一轮听到 poteto 讲的规则很关键，比如用 AST 做静态约束检查。";
  await h.store.createResearchTurn(
    session,
    { id: "r2-u", sessionId: session.id, nodeId: session.id, role: "user", content: "怎么把这些约束落地？", status: "completed", createdAt: now2, updatedAt: now2 },
    { id: "r2-a", sessionId: session.id, nodeId: session.id, role: "assistant", content: round2Text, status: "completed", createdAt: now2, updatedAt: now2 },
    { id: "r2-t", sessionId: session.id, nodeId: session.id, inputMessageId: "r2-u", outputMessageId: "r2-a", idempotencyKey: randomUUID(), status: "completed", retryable: false, promptVersion: "test", createdAt: now2, updatedAt: now2 },
  );
  const task2 = h.store.getResearchTask("r2-t")!;
  await h.service.getResearchNodeView(session.id);
  await h.service.termMarkers.enqueueForResearchTask(task2, true);
  const extracted = await h.service.termMarkers.reviewForResearchTask(task2);
  assert.equal(extracted?.status, "completed");
  const potetoMarker = extracted!.markers.find((m) => m.text === "poteto")!;
  const astMarker = extracted!.markers.find((m) => m.text === "AST")!;
  assert.equal(potetoMarker.category, "entity");
  assert.equal(astMarker.category, "abbreviation");

  // Capture live activity event and in-memory snapshot overlay during poteto tool call
  const observedActivities: Array<{ target: string; label?: string }> = [];
  const origAppendActivity = h.store.appendResearchTermPreviewActivity.bind(h.store);
  h.store.appendResearchTermPreviewActivity = async (id, execId, label) => {
    const ok = await origAppendActivity(id, execId, label);
    if (ok) {
      observedActivities.push({ target: "recorded", label });
      if (label) {
        snapshotDuringTool = h.service.termPreviews.getTaskSnapshot(id);
      }
    }
    return ok;
  };

  // 1) CUJ 1: poteto weak marker recalls round 1 via read_parent_rounds, emits transient activity, persists terminal processSteps
  scenario = "poteto";
  const potetoStarted = await h.service.termPreviews.start(session.id, { messageId: "r2-a", marker: potetoMarker }, randomUUID());
  previewIdUnderTest = potetoStarted.preview.id;
  assert.equal(potetoStarted.preview.executionIntent?.thinking.applied, false);
  assert.equal(potetoStarted.preview.executionIntent?.thinking.control?.value, "off");
  await h.service.termPreviews.processTask(potetoStarted.preview.id);

  const potetoDone = h.store.getResearchTermPreview(potetoStarted.preview.id)!;
  assert.equal(potetoDone.status, "completed");
  assert.match(potetoDone.content, /Lauren Tan/);
  assert.equal(seenHops.length, 2);
  assert.match(seenHops[0]!.system1, /【可按需回查的同节点前序与祖先轮次目录/);
  assert.equal(seenHops[0]!.system1.match(/<clew_node_context>/g)?.length, 1);
  assert.match(seenHops[0]!.userContent, /"category":"entity"/);
  assert.equal(seenHops[0]!.userContent.includes('"markerKind"'), false);
  assert.match(seenHops[0]!.userContent, /选中词在前文或文档目录中的出现坐标/);
  assert.match(seenHops[0]!.userContent, /"rounds":\[1\]/);
  assert.deepEqual(observedActivities.map((a) => a.label), ["回查父链", undefined]);
  assert.equal(snapshotDuringTool?.preview.activeToolLabel, "回查父链");
  assert.equal(recordUpdatedAtBeforeTool, recordUpdatedAtDuringTool, "activity must not rewrite research_term_previews.record_json");
  assert.ok(potetoDone.processSteps?.some((s) => s.kind === "tool_call" && s.toolName === "read_parent_rounds" && s.status === "completed"));
  assert.ok(potetoDone.processSteps?.some((s) => s.kind === "tool_result" && s.toolName === "read_parent_rounds" && s.status === "completed"));
  // Terminal prune removes transient activity events
  const remainingEvents = h.service.termPreviews.getTaskEvents(potetoStarted.preview.id, 0);
  assert.equal(remainingEvents.some((ev) => ev.type === "activity"), false);
  // Snapshot after completion has no lingering activeToolLabel
  assert.equal(h.service.termPreviews.getTaskSnapshot(potetoStarted.preview.id).preview.activeToolLabel, undefined);
  // Must NOT write settings.node_preamble:<nodeId>
  assert.equal(h.service.nodeContext?.getNodePreamble(session.id), undefined);

  // 2) CUJ 3: Simple local concept AST completes in 1 hop with 0 tools & empty processSteps
  seenHops.length = 0;
  scenario = "ast";
  const astStarted = await h.service.termPreviews.start(session.id, { messageId: "r2-a", marker: astMarker }, randomUUID());
  await h.service.termPreviews.processTask(astStarted.preview.id);
  const astDone = h.store.getResearchTermPreview(astStarted.preview.id)!;
  assert.equal(seenHops.length, 1);
  assert.equal(astDone.processSteps, undefined);
  assert.equal(astDone.executionIntent?.thinking.applied, false);
  assert.match(seenHops[0]!.userContent, /"category":"abbreviation"/);
  assert.equal(seenHops[0]!.userContent.includes("preview_prior_mentions"), false);

  // 3) Pure manual selection omits category; manual selection matching extracted marker recovers category
  seenHops.length = 0;
  scenario = "ast";
  const manualPhrase = "静态约束检查";
  const manualStart = round2Text.indexOf(manualPhrase);
  const manualSel = await h.service.researchSelections.createSelection(session.id, {
    nodeId: session.id,
    anchor: {
      kind: "message",
      messageId: "r2-a",
      blockOrdinal: 0,
      startOffset: manualStart,
      endOffset: manualStart + manualPhrase.length,
      exact: manualPhrase,
      location: {
        contentId: "r2-a",
        bodyVersionId: researchBodyVersionId("r2-a", round2Text),
        sourceRange: { startOffset: manualStart, endOffset: manualStart + manualPhrase.length },
        exact: manualPhrase,
      },
    },
  }, randomUUID());
  const manualStarted = await h.service.termPreviews.startSelection(session.id, manualSel.selection.id, randomUUID());
  await h.service.termPreviews.processTask(manualStarted.preview.id);
  assert.equal(seenHops[0]!.userContent.includes('"category"'), false, "pure manual selection must omit category");

  // Manual selection landing on extracted weak marker recovers real category
  seenHops.length = 0;
  scenario = "max_steps";
  const potetoIdx = round2Text.indexOf("poteto");
  const potetoManualSel = await h.service.researchSelections.createSelection(session.id, {
    nodeId: session.id,
    anchor: {
      kind: "message",
      messageId: "r2-a",
      blockOrdinal: 0,
      startOffset: potetoIdx,
      endOffset: potetoIdx + "poteto".length,
      exact: "poteto",
      location: {
        contentId: "r2-a",
        bodyVersionId: researchBodyVersionId("r2-a", round2Text),
        sourceRange: { startOffset: potetoIdx, endOffset: potetoIdx + "poteto".length },
        exact: "poteto",
      },
    },
  }, randomUUID());
  // Use a separate selection to test maxToolSteps=3 cap (since poteto position already has a completed preview)
  const capPhrase = "规则很关键";
  const capIdx = round2Text.indexOf(capPhrase);
  const capSel = await h.service.researchSelections.createSelection(session.id, {
    nodeId: session.id,
    anchor: {
      kind: "message",
      messageId: "r2-a",
      blockOrdinal: 0,
      startOffset: capIdx,
      endOffset: capIdx + capPhrase.length,
      exact: capPhrase,
      location: {
        contentId: "r2-a",
        bodyVersionId: researchBodyVersionId("r2-a", round2Text),
        sourceRange: { startOffset: capIdx, endOffset: capIdx + capPhrase.length },
        exact: capPhrase,
      },
    },
  }, randomUUID());
  const capStarted = await h.service.termPreviews.startSelection(session.id, capSel.selection.id, randomUUID());
  await h.service.termPreviews.processTask(capStarted.preview.id);
  assert.equal(seenHops.length, 3);
  assert.equal(seenHops[2]!.toolChoice, "none");

  // Reuse potetoManualSel check: startSelection resolves to the extracted marker's real category (reusing poteto preview which has category: "entity")
  const reusedPoteto = await h.service.termPreviews.startSelection(session.id, potetoManualSel.selection.id, randomUUID());
  assert.equal(reusedPoteto.preview.marker.category, "entity");

  // 4) webSearchMode: "required" with directory does not force web_search on step 0
  await h.store.updateResearchNodeComposerPreferences(session.id, { thinkingEnabled: false, webSearchMode: "required" });
  seenHops.length = 0;
  scenario = "required_web";
  const reqPhrase = "你上一轮听到";
  const reqIdx = round2Text.indexOf(reqPhrase);
  const reqSel = await h.service.researchSelections.createSelection(session.id, {
    nodeId: session.id,
    anchor: {
      kind: "message",
      messageId: "r2-a",
      blockOrdinal: 0,
      startOffset: reqIdx,
      endOffset: reqIdx + reqPhrase.length,
      exact: reqPhrase,
      location: {
        contentId: "r2-a",
        bodyVersionId: researchBodyVersionId("r2-a", round2Text),
        sourceRange: { startOffset: reqIdx, endOffset: reqIdx + reqPhrase.length },
        exact: reqPhrase,
      },
    },
  }, randomUUID());
  const reqStarted = await h.service.termPreviews.startSelection(session.id, reqSel.selection.id, randomUUID());
  await h.service.termPreviews.processTask(reqStarted.preview.id);
  assert.equal(seenHops.length, 3);
  assert.equal(seenHops[0]!.toolChoice, "auto");
  assert.equal(h.store.getResearchTermPreview(reqStarted.preview.id)?.searchStatus, "cited");

  // 5) Mis-calling search_my_knowledge returns standard empty receipt
  await h.store.updateResearchNodeComposerPreferences(session.id, { thinkingEnabled: false, webSearchMode: "off" });
  seenHops.length = 0;
  scenario = "brain_cloud";
  const bcPhrase = "静态约束";
  const bcIdx = round2Text.indexOf(bcPhrase);
  const bcSel = await h.service.researchSelections.createSelection(session.id, {
    nodeId: session.id,
    anchor: {
      kind: "message",
      messageId: "r2-a",
      blockOrdinal: 0,
      startOffset: bcIdx,
      endOffset: bcIdx + bcPhrase.length,
      exact: bcPhrase,
      location: {
        contentId: "r2-a",
        bodyVersionId: researchBodyVersionId("r2-a", round2Text),
        sourceRange: { startOffset: bcIdx, endOffset: bcIdx + bcPhrase.length },
        exact: bcPhrase,
      },
    },
  }, randomUUID());
  const bcStarted = await h.service.termPreviews.startSelection(session.id, bcSel.selection.id, randomUUID());
  await h.service.termPreviews.processTask(bcStarted.preview.id);
  assert.equal(h.store.getResearchTermPreview(bcStarted.preview.id)?.status, "completed");
});

test("term preview terminal processSteps lifecycle: detailed multi-hop reasoning pass-through, expansion rollback/atomic replace, failure/stop finalization, and retry reset", async (t) => {
  let modeBehavior: "compact_with_tool" | "expand_fail" | "expand_ok_zero_tool" | "fail_after_tool" | "stop_mid_tool" = "compact_with_tool";
  const seenAssistantReasonings: Array<string | undefined> = [];
  let releaseToolHang: (() => void) | undefined;

  const h = await createHarness({
    autoRunResearchTasks: false,
    provider: {
      provider: "deepseek",
      model: "deepseek-reasoner",
      async resolveTaskRoute(_deep, thinking) {
        return {
          provider: "deepseek",
          model: "deepseek-reasoner",
          thinkingEnabled: thinking,
          thinkingCapability: {
            status: "supported",
            protocol: "thinking_type",
            values: ["off", "high"],
            defaultValue: "high",
            canDisable: true,
            output: "reasoning_content",
            source: "test",
          },
        };
      },
      async *generate() { throw new Error("unused"); },
      async *streamDirectChatStep(input) {
        const lastAssistant = [...input.messages].reverse().find((m) => m.role === "assistant");
        if (input.stepIndex > 0) seenAssistantReasonings.push(lastAssistant?.reasoningContent);

        if (modeBehavior === "compact_with_tool") {
          if (input.stepIndex === 0) {
            // Even when compact omits preview.onThinking, protocol-level hopReasoningText MUST still be captured!
            await input.onThinking?.("隐式紧凑思考内容", "reasoning_content");
            await input.onToolCall?.({ toolCallId: "tc-c1", toolName: "read_parent_rounds", args: { rounds: [1] } });
            input.onDone({ model: "deepseek-reasoner", finishReason: "tool_calls" });
            return;
          }
          yield "紧凑原版解释。";
          input.onDone({ model: "deepseek-reasoner", finishReason: "stop" });
          return;
        }

        if (modeBehavior === "expand_fail") {
          if (input.stepIndex === 0) {
            await input.onThinking?.("展开第一步思考", "reasoning_content");
            await input.onToolCall?.({ toolCallId: "tc-e1", toolName: "read_parent_rounds", args: { rounds: [1] } });
            input.onDone({ model: "deepseek-reasoner", finishReason: "tool_calls" });
            return;
          }
          throw new Error("simulated expansion failure");
        }

        if (modeBehavior === "expand_ok_zero_tool") {
          await input.onThinking?.("详讲最终思考", "reasoning_content");
          yield "完整详讲零工具替换版。";
          input.onDone({ model: "deepseek-reasoner", finishReason: "stop" });
          return;
        }

        if (modeBehavior === "fail_after_tool") {
          if (input.stepIndex === 0) {
            await input.onToolCall?.({ toolCallId: "tc-f1", toolName: "read_parent_rounds", args: { rounds: [1] } });
            input.onDone({ model: "deepseek-reasoner", finishReason: "tool_calls" });
            return;
          }
          throw new Error("simulated failure after tool");
        }

        if (modeBehavior === "stop_mid_tool") {
          if (input.stepIndex === 0) {
            await input.onToolCall?.({ toolCallId: "tc-s1", toolName: "web_search", args: { query: "slow" } });
            input.onDone({ model: "deepseek-reasoner", finishReason: "tool_calls" });
            return;
          }
          yield "should not reach";
          input.onDone({ model: "deepseek-reasoner", finishReason: "stop" });
        }
      },
      async prepareWebSearchContext(_messages, signal) {
        await new Promise<void>((resolve, reject) => {
          releaseToolHang = resolve;
          signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
        return { provider: "tavily", call: { id: "w-stop", status: "completed" }, sources: [], context: "" };
      },
    },
  });
  t.after(() => {
    releaseToolHang?.();
    return h.close();
  });

  const source = await createCompletedAssistant(h, "REST API 与 HTTP 协议语义在服务端通信中非常常见。");
  const restMarker = source.markers.find((m) => m.text === "REST")!;
  const apiMarker = source.markers.find((m) => m.text === "API")!;
  const httpMarker = source.markers.find((m) => m.text === "HTTP")!;

  // 1) Compact completes with tool + verifies unconditional hopReasoningText capture even without preview.onThinking
  modeBehavior = "compact_with_tool";
  const p1 = await h.service.termPreviews.start(source.node.id, { messageId: source.assistant.id, marker: restMarker }, randomUUID());
  await h.service.termPreviews.processTask(p1.preview.id);
  const done1 = h.store.getResearchTermPreview(p1.preview.id)!;
  assert.equal(seenAssistantReasonings[0], "隐式紧凑思考内容", "hopReasoningText MUST pass through even when onThinking is omitted");
  assert.equal(done1.processSteps?.length, 2);
  const originalSteps = structuredClone(done1.processSteps);

  // 2) Expansion failure preserves original compact content & processSteps, while multi-hop detailed preserves reasoningContent
  modeBehavior = "expand_fail";
  await h.service.termPreviews.expandPreview(p1.preview.id);
  await h.service.termPreviews.processTask(p1.preview.id);
  const rolledBack = h.store.getResearchTermPreview(p1.preview.id)!;
  assert.equal(rolledBack.mode, "compact");
  assert.equal(rolledBack.content, "紧凑原版解释。");
  assert.deepEqual(rolledBack.processSteps, originalSteps, "failed expansion MUST keep original compact processSteps intact");
  assert.equal(seenAssistantReasonings[1], "展开第一步思考", "detailed multi-hop MUST preserve reasoningContent");

  // 3) Expansion success atomically replaces processSteps (even when expanded run uses 0 tools -> undefined)
  modeBehavior = "expand_ok_zero_tool";
  await h.service.termPreviews.expandPreview(p1.preview.id);
  await h.service.termPreviews.processTask(p1.preview.id);
  const expanded = h.store.getResearchTermPreview(p1.preview.id)!;
  assert.equal(expanded.mode, "detailed");
  assert.equal(expanded.content, "完整详讲零工具替换版。");
  assert.equal(expanded.processSteps, undefined, "successful zero-tool expansion atomically clears previous compact processSteps");

  // 4) Primary failure persists completed/finalized processSteps, and retry clears them
  modeBehavior = "fail_after_tool";
  const p2 = await h.service.termPreviews.start(source.node.id, { messageId: source.assistant.id, marker: apiMarker }, randomUUID());
  await h.service.termPreviews.processTask(p2.preview.id);
  const failed2 = h.store.getResearchTermPreview(p2.preview.id)!;
  assert.equal(failed2.status, "failed");
  assert.equal(failed2.processSteps?.length, 2);
  const retried2 = await h.service.termPreviews.retryTask(p2.preview.id);
  assert.equal(retried2.processSteps, undefined, "retryTask MUST clear stale processSteps");

  // 5) Stopping mid-tool finalizes hanging running tool_call step to "stopped" with completedAt
  await h.store.updateResearchNodeComposerPreferences(source.node.id, { thinkingEnabled: false, webSearchMode: "on_demand" });
  modeBehavior = "stop_mid_tool";
  const p3 = await h.service.termPreviews.start(source.node.id, { messageId: source.assistant.id, marker: httpMarker }, randomUUID());
  const runPromise = h.service.termPreviews.processTask(p3.preview.id);
  for (let i = 0; i < 100 && !releaseToolHang; i += 1) {
    await new Promise((r) => setTimeout(r, 5));
  }
  await h.service.termPreviews.stopTask(p3.preview.id);
  await runPromise;
  const stopped3 = h.store.getResearchTermPreview(p3.preview.id)!;
  assert.equal(stopped3.status, "failed");
  assert.equal(stopped3.error?.code, "cancelled");
  assert.ok(stopped3.processSteps?.some((s) => s.kind === "tool_call" && s.toolName === "web_search" && s.status === "stopped" && Boolean(s.completedAt)));
});
