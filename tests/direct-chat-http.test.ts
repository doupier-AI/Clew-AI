import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { get as httpGet } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CaptureService, LocalAuth, SqliteStore, createApiServer, type ResearchGenerationProvider, type ResearchTermMarkerExtractionProvider } from "@clew/api";
import { ModelGateway } from "@clew/model-gateway";
import { applyIdempotentTextDelta, type ResearchTaskEvent, type ResearchTurnAccepted } from "@clew/capture-contracts";
import { listenOnFetchSafePort } from "./test-http-server.js";

const provider: ResearchGenerationProvider = {
  provider: "direct-http",
  model: "mimo-http",
  supportsNativeWebSearch: true,
  async resolveTaskRoute() {
    return { provider: "direct-http", model: "mimo-http", thinkingEnabled: false, nativeWebSearchSupported: true };
  },
  async *generate() { throw new Error("legacy chat must not run"); },
  async *streamDirectChat(input) {
    if (input.task.webSearchMode === "required") {
      await input.onWebSearch?.({ id: "http-search-1", status: "in_progress" });
      await input.onWebSearch?.({ id: "http-search-1", status: "completed", query: "latest" });
    }
    yield "hello ";
    yield (input.messages.at(-1)?.content ?? "").replace(/\n\n\[提交时间：[^\]]+\]$/, "");
    if (input.task.webSearchMode === "required") {
      input.onCitation?.(
        { id: "http-source", title: "HTTP source", url: "https://example.com/http?api_key=hidden&keep=yes#token=fragment" },
        { id: "http-citation", sourceId: "http-source", startOffset: 0, endOffset: 5 },
      );
    }
    input.onDone({ finishReason: "stop" });
  },
};

test("first-turn retries are atomic and bound to their request; stale stops cannot affect another attempt", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "clew-direct-isolation-"));
  const file = join(root, "clew.sqlite");
  const store = new SqliteStore(file);
  await store.init();
  const auth = new LocalAuth(store);
  const token = randomUUID();
  await auth.registerTrustedToken(token, "isolation");
  const service = new CaptureService(store, join(root, "artifacts"), undefined, { researchProvider: provider, autoRunResearchTasks: false });
  const server = createApiServer(service, auth);
  await listenOnFetchSafePort(server);
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("missing HTTP port");
  context.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  const post = (path: string, body: object, key = randomUUID()) => fetch(`http://127.0.0.1:${address.port}/v1/${path}`, {
    method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "Idempotency-Key": key }, body: JSON.stringify(body),
  });
  const key = randomUUID();
  const first = (content: string) => post("research-sessions/first-turn", { content }, key);
  const failure = context.mock.method(store as unknown as { insertResearchTask(): void }, "insertResearchTask", () => { throw new Error("controlled insert failure"); });
  assert.equal((await first("原问题")).status, 500);
  assert.equal(store.listResearchSessions().length, 0);
  assert.equal(store.listAllResearchNodes().length, 0);
  failure.mock.restore();
  const responses = await Promise.all([first("原问题"), first("原问题")]);
  assert.deepEqual(responses.map(response => response.status), [201, 201]);
  const [turn, repeat] = await Promise.all(responses.map(async response => await response.json() as ResearchTurnAccepted));
  assert.equal(turn.task.id, repeat.task.id);
  assert.equal(store.listResearchSessions().length, 1);
  const reader = new SqliteStore(file);
  await reader.init();
  try {
    assert.deepEqual(reader.listResearchMessagesByNode(turn.session.id).map(message => message.id), [turn.inputMessage.id, turn.outputMessage.id]);
    assert.deepEqual(reader.listResearchTasksByNode(turn.session.id).map(task => task.id), [turn.task.id]);
  } finally { reader.close(); }
  assert.equal((await first("换了问题")).status, 409);
  assert.equal((await post("research-sessions/first-turn", { content: "原问题", webSearchMode: "required" }, key)).status, 409);
  const normalKey = randomUUID();
  const children = await Promise.all(["A", "B"].map(async displayName => {
    const now = new Date().toISOString();
    return store.createResearchNode({ id: randomUUID(), sessionId: turn.session.id, parentNodeId: turn.session.id, displayName, status: "active", createdAt: now, updatedAt: now }, randomUUID());
  }));
  const toNode = (nodeId: string) => post(`research-nodes/${nodeId}/messages`, { content: "同一提交" }, normalKey);
  const outcomes = await Promise.all(children.map(child => toNode(child.id)));
  assert.deepEqual(outcomes.map(response => response.status).sort(), [202, 409]);
  const owner = children[outcomes.findIndex(response => response.ok)];
  assert.equal((await toNode(owner.id)).status, 202);
  assert.equal(children.flatMap(child => store.listResearchTasksByNode(child.id)).length, 1);
  const stop = (body: object) => post(`research-tasks/${turn.task.id}/stop`, body);
  assert.equal((await stop({})).status, 400);
  assert.equal((await stop({ generationAttempt: 1 })).status, 200);
  const next = await service.research.regenerateTask(turn.task.id);
  assert.equal(next.generationAttempt, 2);
  assert.equal(next.outputMessageId, turn.outputMessage.id);
  const staleStop = await stop({ generationAttempt: 1 });
  assert.equal(staleStop.status, 409);
  assert.equal((await staleStop.json()).error.code, "generation_attempt_changed");
  assert.equal(store.getResearchTask(turn.task.id)?.status, "queued");
  assert.equal((await stop({ generationAttempt: 2 })).status, 200);
  assert.equal(store.listResearchTasksByNode(owner.id)[0].status, "queued");
});

test("existing message, task and SSE endpoints expose one direct-chat attempt consistently", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "clew-direct-http-"));
  const store = new SqliteStore(join(root, "clew.sqlite"));
  await store.init();
  const auth = new LocalAuth(store);
  const token = `direct-${randomUUID()}`;
  await auth.registerTrustedToken(token, "direct-http-test");
  const markerCalls: Array<{ phase: string; blocks: Array<{ ordinal: number; text: string }> }> = [];
  const termMarkerExtractionProvider: ResearchTermMarkerExtractionProvider = {
    provider: "direct-http-extraction",
    model: "mimo-http",
    async extractTermMarkers(input) {
      markerCalls.push({ phase: input.phase, blocks: input.blocks });
      const block = input.blocks[0]!;
      const startOffset = block.text.indexOf("hello");
      return JSON.stringify({ currentTopicNames: [], mentions: [{
        blockOrdinal: block.ordinal,
        startOffset,
        endOffset: startOffset + 5,
        text: "hello",
        entityId: "hello",
        explorationQuestion: "How is the greeting used?",
        category: "concept",
      }] });
    },
  };
  let resolveFirstTurnConnected: (() => void) | undefined;
  const firstTurnSseConnected = new Promise<void>((resolve) => {
    resolveFirstTurnConnected = resolve;
  });
  let resolveOnlineConnected: (() => void) | undefined;
  const onlineSseConnected = new Promise<void>((resolve) => {
    resolveOnlineConnected = resolve;
  });
  let gatedFirstWorldTurn = false;
  let gatedOnlineTurn = false;
  const liveProvider: ResearchGenerationProvider = {
    ...provider,
    async *streamDirectChat(input) {
      if (!gatedFirstWorldTurn && input.task.webSearchMode === "off") {
        gatedFirstWorldTurn = true;
        yield "hello ";
        await firstTurnSseConnected;
        yield (input.messages.at(-1)?.content ?? "").replace(/\n\n\[提交时间：[^\]]+\]$/, "");
        input.onDone({ finishReason: "stop" });
        return;
      }
      if (!gatedOnlineTurn && input.task.webSearchMode === "required") {
        gatedOnlineTurn = true;
        await onlineSseConnected;
      }
      yield* provider.streamDirectChat!(input);
    },
  };
  const service = new CaptureService(store, join(root, "artifacts"), undefined, {
    researchProvider: liveProvider,
    termMarkerExtractionProvider,
    autoRunRecentOrganization: false,
  });
  const server = createApiServer(service, auth);
  await listenOnFetchSafePort(server);
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("server did not bind");
  const base = `http://127.0.0.1:${address.port}`;
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  t.after(async () => {
    resolveFirstTurnConnected?.();
    resolveOnlineConnected?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
    await rm(root, { recursive: true, force: true });
  });

  const sessionResponse = await fetch(`${base}/v1/research-sessions`, {
    method: "POST", headers: { ...headers, "Idempotency-Key": randomUUID() }, body: "{}",
  });
  assert.equal(sessionResponse.status, 201);
  const session = await sessionResponse.json() as { id: string };
  const idempotencyKey = randomUUID();
  const send = () => fetch(`${base}/v1/research-nodes/${session.id}/messages`, {
    method: "POST",
    headers: { ...headers, "Idempotency-Key": idempotencyKey },
    body: JSON.stringify({ content: "world", webSearchMode: "off", thinkingEnabled: true }),
  });
  const acceptedResponse = await send();
  assert.equal(acceptedResponse.status, 202);
  const accepted = await acceptedResponse.json() as { task: { id: string; status: string; webSearchMode: string }; outputMessage: { id: string } };
  assert.equal(accepted.task.webSearchMode, "off");
  const duplicate = await (await send()).json() as typeof accepted;
  assert.equal(duplicate.task.id, accepted.task.id);

  // Subscribe to SSE while task is actively streaming to capture live delta delivery before terminal pruning.
  const liveSseResponse = await fetch(`${base}/v1/research-tasks/${accepted.task.id}/events`, { headers });
  assert.equal(liveSseResponse.status, 200);
  const liveReader = liveSseResponse.body!.getReader();
  const decoder = new TextDecoder();
  let liveSse = "";
  const firstChunk = await liveReader.read();
  if (!firstChunk.done) liveSse += decoder.decode(firstChunk.value, { stream: true });
  resolveFirstTurnConnected?.();
  while (true) {
    const nextChunk = await liveReader.read();
    if (nextChunk.done) break;
    liveSse += decoder.decode(nextChunk.value, { stream: true });
  }
  liveSse += decoder.decode();
  assert.ok((liveSse.match(/event: delta/g) ?? []).length >= 1, "live SSE stream must deliver coalesced delta events");
  const liveSnapshotMatch = liveSse.match(/event: snapshot\ndata: ([^\n]+)\n/);
  assert.ok(liveSnapshotMatch);
  const liveSnapshot = JSON.parse(liveSnapshotMatch[1]!) as Extract<ResearchTaskEvent, { type: "snapshot" }>;
  assert.equal(typeof liveSnapshot.snapshotSeq, "number");
  let assembledLiveContent = liveSnapshot.message.content;
  const liveDeltaPayloads = [...liveSse.matchAll(/event: delta\ndata: ([^\n]+)\n/g)].map(
    (match) => JSON.parse(match[1]!) as Extract<ResearchTaskEvent, { type: "delta" }>,
  );
  for (const deltaEvent of liveDeltaPayloads) {
    assert.equal(Object.hasOwn(deltaEvent, "message"), false, "delta SSE payload must omit full message");
    assert.equal(deltaEvent.taskId, accepted.task.id);
    assert.equal(deltaEvent.messageId, accepted.outputMessage.id);
    assert.equal(typeof deltaEvent.offset, "number");
    assert.equal(typeof deltaEvent.updatedAt, "string");
    const applied = applyIdempotentTextDelta(assembledLiveContent, deltaEvent.offset, deltaEvent.delta);
    assert.equal(applied.gap, false);
    assembledLiveContent = applied.text;
  }
  assert.equal(assembledLiveContent, "hello world");
  const streamedActivities = Array.from(liveSse.matchAll(/event: activity\ndata: ([^\n]+)\n/g))
    .map((m) => (JSON.parse(m[1]!) as Extract<ResearchTaskEvent, { type: "activity" }>).activity);
  assert.ok(streamedActivities.length >= 1);
  assert.equal((liveSnapshot.task.activityEvents?.length ?? 0) + streamedActivities.length, 4);
  assert.match(liveSse, /event: completed/);
  assert.doesNotMatch(liveSse, /event: execution|event: citation_candidate/);

  let task: { status: string; finishReason?: string; activityEvents?: Array<Record<string, unknown>> } | undefined;
  for (let index = 0; index < 100; index += 1) {
    task = await (await fetch(`${base}/v1/research-tasks/${accepted.task.id}`, { headers })).json() as typeof task;
    if (task?.status === "completed") break;
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(task?.status, "completed");
  assert.equal(task?.finishReason, "stop");
  assert.deepEqual(task?.activityEvents?.map(({ stage, status, route }) => ({ stage, status, route })), [
    { stage: "requesting_model", status: "started", route: "disabled" },
    { stage: "requesting_model", status: "completed", route: "disabled" },
    { stage: "generating_answer", status: "started", route: "disabled" },
    { stage: "generating_answer", status: "completed", route: "disabled" },
  ]);

  let view: { messages: Array<{ id: string; content: string }>; termDetections?: Record<string, { status?: string; policy?: string; terms: Array<{ text: string }> }> } | undefined;
  for (let index = 0; index < 100; index += 1) {
    view = await (await fetch(`${base}/v1/research-nodes/${session.id}`, { headers })).json() as typeof view;
    if (view?.termDetections?.[accepted.outputMessage.id]?.status !== "pending") break;
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
  assert.ok(view);
  assert.equal(view.messages.find((message) => message.id === accepted.outputMessage.id)?.content, "hello world");
  assert.deepEqual(markerCalls.map((call) => call.phase), ["full"]);
  assert.equal(markerCalls[0]?.blocks.length, 1);
  assert.equal(view.termDetections?.[accepted.outputMessage.id]?.status, "ready");
  assert.equal(view.termDetections?.[accepted.outputMessage.id]?.policy, "bounded_ai");
  assert.deepEqual(view.termDetections?.[accepted.outputMessage.id]?.terms.map((term) => term.text), ["hello"]);
  // Connecting to an already-terminal task sends only an atomic snapshot with snapshotSeq and replays zero <= snapshotSeq events.
  const sse = await (await fetch(`${base}/v1/research-tasks/${accepted.task.id}/events`, { headers })).text();
  assert.equal((sse.match(/event: snapshot/g) ?? []).length, 1);
  assert.equal((sse.match(/event: delta/g) ?? []).length, 0);
  assert.equal((sse.match(/event: process_step_delta/g) ?? []).length, 0);
  assert.equal((sse.match(/event: activity/g) ?? []).length, 0);
  assert.equal((sse.match(/event: completed/g) ?? []).length, 0);
  assert.doesNotMatch(sse, /event: execution|event: citation_candidate/);
  const terminalSnapshot = JSON.parse(sse.match(/event: snapshot\ndata: ([^\n]+)\n/)![1]!) as Extract<ResearchTaskEvent, { type: "snapshot" }>;
  assert.ok(terminalSnapshot.snapshotSeq > 0);
  assert.equal(terminalSnapshot.task.status, "completed");
  assert.equal(terminalSnapshot.task.activityEvents?.length, 4);
  assert.equal(terminalSnapshot.message.content, "hello world");

  const onlineResponse = await fetch(`${base}/v1/research-nodes/${session.id}/messages`, {
    method: "POST",
    headers: { ...headers, "Idempotency-Key": randomUUID() },
    body: JSON.stringify({ content: "latest", webSearchMode: "required", thinkingEnabled: false }),
  });
  assert.equal(onlineResponse.status, 202);
  const online = await onlineResponse.json() as typeof accepted;
  const liveOnlineRes = await fetch(`${base}/v1/research-tasks/${online.task.id}/events`, { headers });
  assert.equal(liveOnlineRes.status, 200);
  const onlineReader = liveOnlineRes.body!.getReader();
  let liveOnlineSse = "";
  const firstOnlineChunk = await onlineReader.read();
  if (!firstOnlineChunk.done) liveOnlineSse += decoder.decode(firstOnlineChunk.value, { stream: true });
  resolveOnlineConnected?.();
  while (true) {
    const nextOnlineChunk = await onlineReader.read();
    if (nextOnlineChunk.done) break;
    liveOnlineSse += decoder.decode(nextOnlineChunk.value, { stream: true });
  }
  liveOnlineSse += decoder.decode();
  assert.equal((liveOnlineSse.match(/event: search_call/g) ?? []).length, 2);
  assert.equal((liveOnlineSse.match(/event: search_citation/g) ?? []).length, 1);
  assert.ok((liveOnlineSse.match(/event: activity/g) ?? []).length >= 4);
  assert.match(liveOnlineSse, /event: completed/);
  assert.doesNotMatch(liveOnlineSse, /event: execution|event: citation_candidate/);
  assert.doesNotMatch(liveOnlineSse, /private query|reasoning|source snippet|"query"|"snippet"/i);
  const activityIds = [...liveOnlineSse.matchAll(/id: (\d+)\nevent: activity/g)].map((match) => Number(match[1]));
  assert.ok(activityIds.length > 1);

  for (let index = 0; index < 100; index += 1) {
    const current = await (await fetch(`${base}/v1/research-tasks/${online.task.id}`, { headers })).json() as { status: string };
    if (current.status === "completed") break;
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
  const onlineSse = await (await fetch(`${base}/v1/research-tasks/${online.task.id}/events`, { headers })).text();
  assert.equal((onlineSse.match(/event: snapshot/g) ?? []).length, 1);
  assert.doesNotMatch(onlineSse, /event: search_call|event: search_citation|event: activity|event: completed|event: execution|event: citation_candidate/);
  const onlineSnapshot = JSON.parse(onlineSse.match(/event: snapshot\ndata: ([^\n]+)\n/)![1]!) as Extract<ResearchTaskEvent, { type: "snapshot" }>;
  assert.ok(onlineSnapshot.snapshotSeq > activityIds[0]!);
  assert.equal(onlineSnapshot.task.webSearch?.calls.length, 1);
  assert.equal(onlineSnapshot.task.webSearch?.calls[0]?.status, "completed");
  assert.equal(onlineSnapshot.message.webSearch?.sources.length, 1);
  assert.equal(onlineSnapshot.message.webSearch?.citations.length, 1);

  const eventReads = t.mock.method(store, "listResearchTaskEvents");
  const resumedSse = await (await fetch(`${base}/v1/research-tasks/${online.task.id}/events?after=${activityIds[0]}`, { headers })).text();
  const cursors = eventReads.mock.calls.filter(call => call.arguments[0] === online.task.id).map(call => call.arguments[1] ?? 0);
  eventReads.mock.restore();
  assert.equal(cursors.filter(cursor => cursor === 0).length, 0, "snapshotSeq cursor alignment avoids full-history event table scans");
  assert.ok(cursors.includes(onlineSnapshot.snapshotSeq));
  assert.equal((resumedSse.match(new RegExp(`id: ${activityIds[0]}\\n`, "g")) ?? []).length, 0, "reconnect cursor must not replay the acknowledged activity event");
  const onlineView = await (await fetch(`${base}/v1/research-nodes/${session.id}`, { headers })).json() as { messages: Array<{ id: string; webSearch?: { sources: unknown[]; citations: unknown[] } }> };
  const onlineMessage = onlineView.messages.find((message) => message.id === online.outputMessage.id);
  assert.equal(onlineMessage?.webSearch?.sources.length, 1);
  assert.equal(onlineMessage?.webSearch?.citations.length, 1);
  assert.equal((onlineMessage?.webSearch?.sources[0] as { url?: string } | undefined)?.url, "https://example.com/http?keep=yes");

  const legacyQuery = "legacy full private query must stay at rest";
  await store.saveNativeWebSearchResult(accepted.task.id, {
    provider: "deepseek",
    generationAttempt: 1,
    bodyVersionId: "legacy-body-version",
    status: "completed",
    calls: [{ id: "legacy-call", status: "completed", query: legacyQuery }],
    sources: [],
    citations: [],
  });
  assert.equal(store.getResearchTask(accepted.task.id)?.nativeWebSearch?.calls[0]?.query, legacyQuery);
  const database = (store as unknown as { db(): { prepare(sql: string): { get(id: string): { record_json: string }; run(...values: unknown[]): void } } }).db();
  const persistedTask = JSON.parse(database.prepare("SELECT record_json FROM research_tasks WHERE id = ?").get(accepted.task.id).record_json);
  persistedTask.activityEvents = [{ stage: "requesting_model", status: "completed", generationAttempt: 1, route: "disabled", usedFallback: false, callCount: 0, sourceCount: 0, elapsedMs: 1, query: "smuggled query", snippet: "smuggled snippet", reasoning: "smuggled reasoning" }];
  database.prepare("UPDATE research_tasks SET record_json = ? WHERE id = ?").run(JSON.stringify(persistedTask), accepted.task.id);
  const insertActivity = database.prepare("INSERT INTO research_task_events (task_id, event_type, created_at, data_json) VALUES (?, 'activity', ?, ?)");
  insertActivity.run(accepted.task.id, new Date().toISOString(), JSON.stringify({
    activity: { stage: "requesting_model", status: "completed", generationAttempt: 1, route: "disabled", usedFallback: false, callCount: 0, sourceCount: 0, elapsedMs: 2, query: "event private query", snippet: "event private snippet", reasoning: "event private reasoning" },
  }));
  insertActivity.run(accepted.task.id, new Date().toISOString(), JSON.stringify({
    activity: { stage: "invented", status: "completed", generationAttempt: 1, route: "disabled", usedFallback: false, callCount: 0, sourceCount: 0, elapsedMs: -1, query: "invalid private marker" },
  }));
  insertActivity.run(accepted.task.id, new Date().toISOString(), JSON.stringify({
    activity: { stage: "calling_tool", status: "completed", generationAttempt: 1, route: "disabled", usedFallback: false, callCount: 0, sourceCount: 0, elapsedMs: 3,
      context: { summary: "已核对原文。", reasoning: "private nested reasoning", sources: [{ nodeId: session.id, messageId: accepted.outputMessage.id,
        title: "真实来源", bodyVersionId: "frozen-body", query: "private nested query" }] } },
  }));
  const publicTask = await (await fetch(`${base}/v1/research-tasks/${accepted.task.id}`, { headers })).text();
  const publicNode = await (await fetch(`${base}/v1/research-nodes/${session.id}`, { headers })).text();
  const publicSession = await (await fetch(`${base}/v1/research-sessions/${session.id}`, { headers })).text();
  const publicSse = await (await fetch(`${base}/v1/research-tasks/${accepted.task.id}/events`, { headers })).text();
  for (const output of [publicTask, publicNode, publicSession, publicSse]) {
    assert.doesNotMatch(output, /legacy full private query|smuggled query|smuggled snippet|smuggled reasoning|event private|invalid private marker|private nested/);
    assert.match(output, /已核对原文/);
    assert.match(output, /frozen-body/);
    assert.doesNotMatch(output, /event: execution|event: citation_candidate/);
  }
  const projectedTask = JSON.parse(publicTask) as { activityEvents?: Array<Record<string, unknown>> };
  const injectedProjection = projectedTask.activityEvents?.find((event) => event.elapsedMs === 2);
  assert.deepEqual(Object.keys(injectedProjection ?? {}).sort(), [
    "callCount", "elapsedMs", "generationAttempt", "route", "sourceCount", "stage", "status", "usedFallback",
  ]);
});

test("explicit research children persist without a model call and chat in an isolated node context", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "clew-explicit-child-"));
  const store = new SqliteStore(join(root, "clew.sqlite"));
  await store.init();
  const auth = new LocalAuth(store);
  const token = `child-${randomUUID()}`;
  await auth.registerTrustedToken(token, "explicit-child-test");
  const seenContexts: string[][] = [];
  const childProvider: ResearchGenerationProvider = {
    ...provider,
    async *streamDirectChat(input) {
      seenContexts.push(input.messages.map((message) => message.content));
      yield input.task.nodeId === input.task.sessionId ? "root answer" : "child answer";
      input.onDone({ finishReason: "stop" });
    },
  };
  const contextGateway = new ModelGateway({
    name: "node-context-http-fixture",
    defaultModel: "fixture",
    async complete(request) {
      const user = request.envelope?.messages.find(message => message.role === "user")?.content ?? "{}";
      const data = JSON.parse(user);
      const content = data.titleCatalog || data.readOriginals
        ? JSON.stringify({ selectedRoundIds: (data.readOriginals ?? data.titleCatalog).map((entry: { id?: string; roundId?: string }) => entry.id ?? entry.roundId),
          sufficient: true, adoptOrigin: Boolean(data.origin), rationale: "采用当前来源路径" })
        : "来源问答标题";
      return { content, model: "fixture", finishReason: "stop" };
    },
  });
  const service = new CaptureService(store, join(root, "artifacts"), contextGateway, {
    researchProvider: childProvider,
    autoRunRecentOrganization: false,
  });
  const server = createApiServer(service, auth);
  await listenOnFetchSafePort(server);
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("server did not bind");
  const base = `http://127.0.0.1:${address.port}`;
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
    await rm(root, { recursive: true, force: true });
  });

  const session = await (await fetch(`${base}/v1/research-sessions`, {
    method: "POST", headers: { ...headers, "Idempotency-Key": randomUUID() }, body: "{}",
  })).json() as { id: string };
  const rootTurn = await (await fetch(`${base}/v1/research-nodes/${session.id}/messages`, {
    method: "POST", headers: { ...headers, "Idempotency-Key": randomUUID() }, body: JSON.stringify({ content: "root question", webSearchMode: "off" }),
  })).json() as { task: { id: string }; outputMessage: { id: string } };
  for (let index = 0; index < 100; index += 1) {
    const task = await (await fetch(`${base}/v1/research-tasks/${rootTurn.task.id}`, { headers })).json() as { status: string };
    if (task.status === "completed") break;
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(seenContexts.length, 1);
  const rootBeforeExplicitCreation = await (await fetch(`${base}/v1/research-nodes/${session.id}`, { headers })).json() as { childNodes: unknown[] };
  assert.deepEqual(rootBeforeExplicitCreation.childNodes, [], "ordinary chat must not create a child implicitly");

  const creationKey = `explicit-child:direct:${rootTurn.outputMessage.id}`;
  const create = () => fetch(`${base}/v1/research-nodes/${session.id}/children`, {
    method: "POST",
    headers: { ...headers, "Idempotency-Key": creationKey },
    body: JSON.stringify({ source: { kind: "direct" } }),
  });
  const createdResponse = await create();
  assert.equal(createdResponse.status, 201);
  const created = await createdResponse.json() as { node: { id: string; parentNodeId: string; nodeKind?: string; composerPreferences: { webSearchMode: string; thinkingEnabled: boolean } } };
  const duplicate = await (await create()).json() as typeof created;
  assert.equal(duplicate.node.id, created.node.id);
  assert.equal(created.node.parentNodeId, session.id);
  assert.equal(created.node.nodeKind, "divergent");
  assert.deepEqual(created.node.composerPreferences, { webSearchMode: "on_demand", thinkingEnabled: false });
  assert.equal(seenContexts.length, 1, "creating or retrying the object must not call a model");

  const emptyChild = await (await fetch(`${base}/v1/research-nodes/${created.node.id}`, { headers })).json() as { messages: unknown[]; tasks: unknown[]; childNodes: unknown[] };
  assert.deepEqual(emptyChild.messages, []);
  assert.deepEqual(emptyChild.tasks, []);

  const selection = await (await fetch(`${base}/v1/research-sessions/${session.id}/selections`, {
    method: "POST",
    headers: { ...headers, "Idempotency-Key": `selection:${rootTurn.outputMessage.id}` },
    body: JSON.stringify({
      nodeId: session.id,
      anchor: { kind: "message", messageId: rootTurn.outputMessage.id, blockOrdinal: 0, startOffset: 0, endOffset: 11, exact: "root answer" },
    }),
  })).json() as { selection: { id: string } };
  const selectionChildResponse = await fetch(`${base}/v1/research-nodes/${session.id}/children`, {
    method: "POST",
    headers: { ...headers, "Idempotency-Key": `explicit-child:selection:${selection.selection.id}` },
    body: JSON.stringify({ source: { kind: "selection", selectionId: selection.selection.id } }),
  });
  assert.equal(selectionChildResponse.status, 201);
  const selectionChild = await selectionChildResponse.json() as { node: { id: string; originSelectionId: string } };
  assert.equal(selectionChild.node.originSelectionId, selection.selection.id);
  assert.equal(seenContexts.length, 2, "selection-based explanation child starts its unified explanation turn");
  const conflictingReplay = await fetch(`${base}/v1/research-nodes/${session.id}/children`, {
    method: "POST",
    headers: { ...headers, "Idempotency-Key": creationKey },
    body: JSON.stringify({ source: { kind: "direct" }, firstQuestion: { content: "conflicting question" } }),
  });
  assert.equal(conflictingReplay.status, 409);
  assert.equal((await conflictingReplay.json() as { error: { code: string } }).error.code, "idempotency_key_conflict");
  const wrongParentSource = await fetch(`${base}/v1/research-nodes/${created.node.id}/children`, {
    method: "POST",
    headers: { ...headers, "Idempotency-Key": `wrong-parent:${selection.selection.id}` },
    body: JSON.stringify({ source: { kind: "selection", selectionId: selection.selection.id } }),
  });
  assert.equal(wrongParentSource.status, 400, "a source owned by another node must not create an orphaned relationship");
  const rootView = await (await fetch(`${base}/v1/research-nodes/${session.id}`, { headers })).json() as { childNodes: Array<{ id: string }> };
  assert.deepEqual(rootView.childNodes.map((node) => node.id), [created.node.id, selectionChild.node.id]);

  const mapResponse = await fetch(`${base}/v1/research-map?includeAssociationHints=true&includeTemporaryFusions=true&relationshipKind=fused-from`, { headers });
  assert.equal(mapResponse.status, 200);
  const map = await mapResponse.json() as {
    nodes: Array<{ node: { id: string; parentNodeId?: string; isFusionNode?: boolean }; role: string; candidateCount: number }>;
    edges: Array<{ edge: { fromNodeId: string; toNodeId: string; kind: string } }>;
    appliedRelationshipKinds: string[];
  };
  assert.deepEqual(new Set(map.nodes.map((item) => item.node.id)), new Set([session.id, created.node.id, selectionChild.node.id]));
  assert.ok(map.nodes.every((item) => !item.node.isFusionNode && item.role === "research" && item.candidateCount === 0));
  assert.deepEqual(
    new Set(map.edges.map((item) => `${item.edge.fromNodeId}:${item.edge.toNodeId}:${item.edge.kind}`)),
    new Set([
      `${session.id}:${created.node.id}:parent-child`,
      `${session.id}:${selectionChild.node.id}:parent-child`,
    ]),
  );
  assert.deepEqual(map.appliedRelationshipKinds, ["parent-child", "fork"]);

  const childTurn = await (await fetch(`${base}/v1/research-nodes/${created.node.id}/messages`, {
    method: "POST", headers: { ...headers, "Idempotency-Key": randomUUID() }, body: JSON.stringify({ content: "child question", webSearchMode: "off" }),
  })).json() as { task: { id: string } };
  for (let index = 0; index < 100; index += 1) {
    const task = await (await fetch(`${base}/v1/research-tasks/${childTurn.task.id}`, { headers })).json() as { status: string };
    if (task.status === "completed") break;
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
  const latestMessages = seenContexts.at(-1)!;
  assert.ok(latestMessages.some((text) => text.includes("child question")));
  const childTask = service.research.getTask(childTurn.task.id);
  assert.equal(childTask.status, "completed");

  const archived = await fetch(`${base}/v1/research-sessions/${session.id}`, { method: "PATCH", headers, body: JSON.stringify({ status: "archived" }) });
  assert.equal(archived.status, 200);
  const archivedWrite = await fetch(`${base}/v1/research-nodes/${created.node.id}/messages`, {
    method: "POST", headers: { ...headers, "Idempotency-Key": randomUUID() }, body: JSON.stringify({ content: "must fail" }),
  });
  assert.equal(archivedWrite.status, 409);
  const archivedChildren = await fetch(`${base}/v1/research-nodes/${session.id}/children`, { headers });
  assert.equal(archivedChildren.status, 200, "archived research remains readable");
  assert.deepEqual((await archivedChildren.json() as Array<{ id: string }>).map((node) => node.id), [created.node.id, selectionChild.node.id]);
  await fetch(`${base}/v1/research-sessions/${session.id}`, { method: "PATCH", headers, body: JSON.stringify({ status: "active" }) });
  assert.equal((await fetch(`${base}/v1/research-sessions/${session.id}/trash`, { method: "PUT", headers, body: "{}" })).status, 200);
  assert.equal((await fetch(`${base}/v1/research-nodes/${created.node.id}`, { headers })).status, 404);
  assert.equal((await fetch(`${base}/v1/research-nodes/${session.id}/children`, { headers })).status, 404);
  assert.equal((await fetch(`${base}/v1/research-sessions/${session.id}/restore`, { method: "PUT", headers, body: "{}" })).status, 200);
  const restoredChild = await fetch(`${base}/v1/research-nodes/${created.node.id}`, { headers });
  assert.equal(restoredChild.status, 200, await restoredChild.text());
  const restoredChildren = await fetch(`${base}/v1/research-nodes/${session.id}/children`, { headers });
  assert.equal(restoredChildren.status, 200);
  assert.deepEqual((await restoredChildren.json() as Array<{ id: string }>).map((node) => node.id), [created.node.id, selectionChild.node.id]);
});

test("explicit research child source and parent edge survive a service restart", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "clew-explicit-child-restart-"));
  const databasePath = join(root, "clew.sqlite");
  let store = new SqliteStore(databasePath);
  await store.init();
  const token = `child-restart-${randomUUID()}`;
  let auth = new LocalAuth(store);
  await auth.registerTrustedToken(token, "explicit-child-restart-test");
  let service = new CaptureService(store, join(root, "artifacts"), undefined, {
    researchProvider: provider,
    autoRunRecentOrganization: false,
  });
  let server = createApiServer(service, auth);
  await listenOnFetchSafePort(server);
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  const serverBase = () => {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("server did not bind");
    return `http://127.0.0.1:${address.port}`;
  };
  const closeServer = async () => {
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  t.after(async () => {
    await closeServer();
    store.close();
    await rm(root, { recursive: true, force: true });
  });

  const session = await (await fetch(`${serverBase()}/v1/research-sessions`, {
    method: "POST", headers: { ...headers, "Idempotency-Key": randomUUID() }, body: "{}",
  })).json() as { id: string };
  const turn = await (await fetch(`${serverBase()}/v1/research-nodes/${session.id}/messages`, {
    method: "POST",
    headers: { ...headers, "Idempotency-Key": randomUUID() },
    body: JSON.stringify({ content: "persist the source", webSearchMode: "off" }),
  })).json() as { task: { id: string }; outputMessage: { id: string } };
  let taskStatus = "queued";
  for (let index = 0; index < 100; index += 1) {
    const task = await (await fetch(`${serverBase()}/v1/research-tasks/${turn.task.id}`, { headers })).json() as { status: string };
    taskStatus = task.status;
    if (taskStatus === "completed") break;
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(taskStatus, "completed");
  const createdResponse = await fetch(`${serverBase()}/v1/research-nodes/${session.id}/children`, {
    method: "POST",
    headers: { ...headers, "Idempotency-Key": `restart-child:${turn.outputMessage.id}` },
    body: JSON.stringify({ source: { kind: "direct" } }),
  });
  assert.equal(createdResponse.status, 201);
  const created = await createdResponse.json() as { node: { id: string; nodeKind?: string } };

  await closeServer();
  store.close();
  store = new SqliteStore(databasePath);
  await store.init();
  auth = new LocalAuth(store);
  service = new CaptureService(store, join(root, "artifacts"), undefined, {
    researchProvider: provider,
    autoRunRecentOrganization: false,
  });
  server = createApiServer(service, auth);
  await listenOnFetchSafePort(server);

  const childViewResponse = await fetch(`${serverBase()}/v1/research-nodes/${created.node.id}`, { headers });
  assert.equal(childViewResponse.status, 200);
  const childView = await childViewResponse.json() as { node: { parentNodeId: string; nodeKind?: string } };
  assert.equal(childView.node.parentNodeId, session.id);
  assert.equal(childView.node.nodeKind, "divergent");
  const children = await (await fetch(`${serverBase()}/v1/research-nodes/${session.id}/children`, { headers })).json() as Array<{ id: string }>;
  assert.deepEqual(children.map((node) => node.id), [created.node.id]);
  assert.ok(store.listResearchEdgesByNode(created.node.id).some((edge) => edge.kind === "parent-child"
    && edge.fromNodeId === session.id && edge.toNodeId === created.node.id));
});

test("research task SSE emits retry: 1000, named ping/reconnect, wakes on pause, and tears down in <200ms on disconnect", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "clew-direct-sse-"));
  const store = new SqliteStore(join(root, "clew.sqlite"));
  await store.init();
  const auth = new LocalAuth(store);
  const token = `sse-${randomUUID()}`;
  await auth.registerTrustedToken(token, "direct-sse-test");
  let enteredStream!: () => void;
  const streamingStarted = new Promise<void>((resolve) => { enteredStream = resolve; });
  const streamingProvider: ResearchGenerationProvider = {
    ...provider,
    async *streamDirectChat(input) {
      yield "partial-before-pause";
      enteredStream();
      await new Promise<void>((resolve) => {
        if (input.signal?.aborted) resolve();
        else input.signal?.addEventListener("abort", () => resolve(), { once: true });
      });
    },
  };
  const service = new CaptureService(store, join(root, "artifacts"), undefined, {
    researchProvider: streamingProvider,
    autoRunResearchTasks: false,
    autoRunSubmittedResearchTasks: false,
    autoRunRecentOrganization: false,
  });

  // 1) Idle stream: retry: 1000, named ping (no `: keep-alive`), maxLifetimeMs -> event: reconnect
  const shortServer = createApiServer(service, auth, {
    sse: { redrainMs: 1_000, pingIntervalMs: 40, maxLifetimeMs: 170 },
  });
  await listenOnFetchSafePort(shortServer);
  const shortAddr = shortServer.address();
  if (!shortAddr || typeof shortAddr === "string") throw new Error("missing short server port");
  const shortBase = `http://127.0.0.1:${shortAddr.port}`;
  t.after(async () => {
    shortServer.closeAllConnections();
    await new Promise<void>((resolve) => shortServer.close(() => resolve()));
  });

  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  const created = await (await fetch(`${shortBase}/v1/research-sessions/first-turn`, {
    method: "POST",
    headers: { ...headers, "Idempotency-Key": randomUUID() },
    body: JSON.stringify({ content: "idle sse", webSearchMode: "off" }),
  })).json() as ResearchTurnAccepted;

  const idleBody = await (await fetch(`${shortBase}/v1/research-tasks/${created.task.id}/events`, { headers })).text();
  assert.ok(idleBody.startsWith("retry: 1000\n\n"), `expected retry: 1000 at start, got: ${idleBody.slice(0, 40)}`);
  assert.match(idleBody, /event: snapshot\n/);
  assert.match(idleBody, /event: ping\ndata: \{\}\n\n/);
  assert.doesNotMatch(idleBody, /: keep-alive/);
  assert.ok(idleBody.endsWith("event: reconnect\ndata: {}\n\n"), `expected reconnect at end, got: ${idleBody.slice(-80)}`);

  // 2) Long-lived stream with 5s redrain: pause wakes immediately (<500ms), pushes paused snapshot, and closes.
  const longServer = createApiServer(service, auth, {
    sse: { redrainMs: 5_000, pingIntervalMs: 5_000, maxLifetimeMs: 30_000 },
  });
  await listenOnFetchSafePort(longServer);
  const longAddr = longServer.address();
  if (!longAddr || typeof longAddr === "string") throw new Error("missing long server port");
  const longBase = `http://127.0.0.1:${longAddr.port}`;
  t.after(async () => {
    longServer.closeAllConnections();
    await new Promise<void>((resolve) => longServer.close(() => resolve()));
    await service.shutdown();
    store.close();
    await rm(root, { recursive: true, force: true });
  });

  const pauseTurn = await (await fetch(`${longBase}/v1/research-sessions/first-turn`, {
    method: "POST",
    headers: { ...headers, "Idempotency-Key": randomUUID() },
    body: JSON.stringify({ content: "pause sse", webSearchMode: "off" }),
  })).json() as ResearchTurnAccepted;
  const runPromise = service.research.processTask(pauseTurn.task.id);
  await streamingStarted;

  const pauseResponse = await fetch(`${longBase}/v1/research-tasks/${pauseTurn.task.id}/events`, { headers });
  assert.equal(pauseResponse.status, 200);
  const reader = pauseResponse.body!.getReader();
  const decoder = new TextDecoder();
  let pauseChunks = "";
  while (!pauseChunks.includes("partial-before-pause")) {
    const part = await reader.read();
    if (part.done) break;
    pauseChunks += decoder.decode(part.value, { stream: true });
  }
  assert.ok(pauseChunks.includes("retry: 1000\n\n"));

  const pauseStart = Date.now();
  const pauseHttp = await fetch(`${longBase}/v1/research-tasks/${pauseTurn.task.id}/pause`, {
    method: "POST",
    headers,
    body: "{}",
  });
  assert.equal(pauseHttp.status, 200);
  while (true) {
    const part = await reader.read();
    if (part.done) break;
    pauseChunks += decoder.decode(part.value, { stream: true });
  }
  assert.ok(Date.now() - pauseStart < 500, `pause SSE should close via pub/sub, took ${Date.now() - pauseStart}ms`);
  assert.doesNotMatch(pauseChunks, /: keep-alive|event: reconnect/);
  const snapshotMatches = [...pauseChunks.matchAll(/event: snapshot\ndata: ([^\n]+)\n/g)];
  assert.ok(snapshotMatches.length >= 2);
  const finalSnapshot = JSON.parse(snapshotMatches.at(-1)![1]!) as { task: { status: string }; message: { status: string; content: string } };
  assert.equal(finalSnapshot.task.status, "paused");
  assert.equal(finalSnapshot.message.status, "paused");
  assert.equal(finalSnapshot.message.content, "partial-before-pause");
  await runPromise;

  // 3) Client TCP disconnect tears down suspended SSE waiter in <200ms with 0 leaked listeners.
  const taskEvents = (service.research as unknown as { taskEvents: EventEmitter }).taskEvents;
  await new Promise<void>((resolve, reject) => {
    const req = httpGet(`${longBase}/v1/research-tasks/${created.task.id}/events`, {
      agent: false,
      headers: { Authorization: `Bearer ${token}` },
    }, (res) => {
      let seen = "";
      res.on("data", (chunk: Buffer) => {
        seen += chunk.toString("utf8");
        if (!seen.includes("event: snapshot")) return;
        assert.equal(taskEvents.listenerCount(created.task.id), 1);
        const closeStart = Date.now();
        req.destroy();
        const checkCleaned = () => {
          if (taskEvents.listenerCount(created.task.id) === 0) {
            assert.ok(Date.now() - closeStart < 200, `teardown took ${Date.now() - closeStart}ms`);
            resolve();
            return;
          }
          if (Date.now() - closeStart >= 200) {
            reject(new Error("SSE listener did not tear down within 200ms"));
            return;
          }
          setTimeout(checkCleaned, 5);
        };
        setTimeout(checkCleaned, 5);
      });
    });
    req.on("error", (err) => {
      if ((err as NodeJS.ErrnoException).code === "ECONNRESET") return;
      reject(err);
    });
  });
});

test("S11 SSE streams keep 800-chunk 15 KB answers O(N) and align snapshotSeq across mid-stream reconnects without duplication", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "clew-s11-http-"));
  const store = new SqliteStore(join(root, "clew.sqlite"));
  await store.init();
  const auth = new LocalAuth(store);
  const token = randomUUID();
  await auth.registerTrustedToken(token, "s11-http");

  const chunkText = "0123456789abcdefghij"; // 20 chars * 800 = 16,000 chars
  let releaseSecondHalf: (() => void) | undefined;
  const secondHalfGate = new Promise<void>((resolve) => {
    releaseSecondHalf = resolve;
  });

  const gatedProvider: ResearchGenerationProvider = {
    provider: "s11-large",
    model: "s11-model",
    async resolveTaskRoute() {
      return { provider: "s11-large", model: "s11-model", thinkingEnabled: false, nativeWebSearchSupported: false };
    },
    async *generate() { throw new Error("unused"); },
    async *streamDirectChat(input) {
      let i = 0;
      for (let b = 0; b < 40; b += 1) {
        for (let j = 0; j < 20; j += 1) {
          yield chunkText;
          i += 1;
        }
        if (b === 5) await secondHalfGate;
        else await new Promise((resolve) => setTimeout(resolve, 5));
      }
      assert.equal(i, 800);
      input.onDone({ finishReason: "stop" });
    },
  };

  const service = new CaptureService(store, join(root, "artifacts"), undefined, {
    researchProvider: gatedProvider,
    autoRunRecentOrganization: false,
  });
  const server = createApiServer(service, auth);
  await listenOnFetchSafePort(server);
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("missing port");
  const base = `http://127.0.0.1:${addr.port}`;
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  t.after(async () => {
    releaseSecondHalf?.();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await service.shutdown();
    store.close();
    await rm(root, { recursive: true, force: true });
  });

  const created = await (await fetch(`${base}/v1/research-sessions/first-turn`, {
    method: "POST",
    headers: { ...headers, "Idempotency-Key": randomUUID() },
    body: JSON.stringify({ content: "长流式测试", webSearchMode: "off" }),
  })).json() as ResearchTurnAccepted;

  // 1) Connect first SSE stream, read snapshot + initial deltas, then abort mid-stream.
  const abortController = new AbortController();
  const res1 = await fetch(`${base}/v1/research-tasks/${created.task.id}/events`, {
    headers,
    signal: abortController.signal,
  });
  const reader1 = res1.body!.getReader();
  const decoder = new TextDecoder();
  let sse1 = "";
  while (!sse1.includes("event: delta")) {
    const part = await reader1.read();
    if (part.done) break;
    sse1 += decoder.decode(part.value, { stream: true });
  }
  abortController.abort();
  await reader1.cancel().catch(() => undefined);

  const snap1 = JSON.parse(sse1.match(/event: snapshot\ndata: ([^\n]+)\n/)![1]!) as Extract<ResearchTaskEvent, { type: "snapshot" }>;
  let content = snap1.message.content;
  let lastId = snap1.snapshotSeq;
  for (const match of sse1.matchAll(/id: (\d+)\nevent: delta\ndata: ([^\n]+)\n/g)) {
    const evId = Number(match[1]);
    if (evId <= lastId) continue;
    lastId = evId;
    const payload = JSON.parse(match[2]!) as Extract<ResearchTaskEvent, { type: "delta" }>;
    assert.equal(Object.hasOwn(payload, "message"), false);
    const applied = applyIdempotentTextDelta(content, payload.offset, payload.delta);
    assert.equal(applied.gap, false);
    content = applied.text;
  }

  // 2) Reconnect with ?after=lastId, then release second half and stream to completion.
  const res2 = await fetch(`${base}/v1/research-tasks/${created.task.id}/events?after=${lastId}`, { headers });
  const reader2 = res2.body!.getReader();
  let sse2 = "";
  while (!sse2.includes("event: snapshot")) {
    const part = await reader2.read();
    if (part.done) break;
    sse2 += decoder.decode(part.value, { stream: true });
  }
  releaseSecondHalf?.();
  while (true) {
    const part = await reader2.read();
    if (part.done) break;
    sse2 += decoder.decode(part.value, { stream: true });
  }
  sse2 += decoder.decode();

  const snap2 = JSON.parse(sse2.match(/event: snapshot\ndata: ([^\n]+)\n/)![1]!) as Extract<ResearchTaskEvent, { type: "snapshot" }>;
  assert.ok(snap2.snapshotSeq >= lastId);
  // Apply snapshot2 and then deltas > snap2.snapshotSeq
  content = snap2.message.content;
  let cursor = snap2.snapshotSeq;
  for (const match of sse2.matchAll(/id: (\d+)\nevent: delta\ndata: ([^\n]+)\n/g)) {
    const evId = Number(match[1]);
    assert.ok(evId > snap2.snapshotSeq, `SSE must never replay delta id ${evId} <= snapshotSeq ${snap2.snapshotSeq}`);
    if (evId <= cursor) continue;
    cursor = evId;
    const payload = JSON.parse(match[2]!) as Extract<ResearchTaskEvent, { type: "delta" }>;
    const applied = applyIdempotentTextDelta(content, payload.offset, payload.delta);
    assert.equal(applied.gap, false);
    content = applied.text;
  }
  const expectedContent = chunkText.repeat(800);
  assert.equal(content, expectedContent);
  assert.ok(Buffer.byteLength(sse1 + sse2, "utf8") < 120_000, `SSE wire payload must be O(N), got ${Buffer.byteLength(sse1 + sse2, "utf8")} bytes`);
});
