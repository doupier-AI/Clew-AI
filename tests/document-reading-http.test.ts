import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { get as httpGet, request as httpRequest } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CaptureService, LocalAuth, SqliteStore, createApiServer, type ResearchGenerationProvider } from "@clew/api";
import type { ResearchDocumentView } from "@clew/capture-contracts";
import { listenOnFetchSafePort } from "./test-http-server.js";

test("document-reading HTTP routes create one root, persist progress, retry markers, and enforce lifecycle", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "clew-document-http-"));
  const store = new SqliteStore(join(root, "clew.sqlite"));
  await store.init();
  const auth = new LocalAuth(store);
  const token = randomUUID();
  await auth.registerTrustedToken(token, "document-http");
  const service = new CaptureService(store, join(root, "artifacts"), undefined, {
    autoRunResearchImports: false,
    autoRunResearchTasks: false,
    autoRunSubmittedResearchTasks: false,
    deferBackgroundRecovery: true,
  });
  const server = createApiServer(service, auth);
  await listenOnFetchSafePort(server);
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("missing HTTP port");
  const base = `http://127.0.0.1:${address.port}`;
  const authorized = { Authorization: `Bearer ${token}` };
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await service.shutdown();
    store.close();
    await rm(root, { recursive: true, force: true });
  });

  const unauthorized = await fetch(`${base}/v1/document-sessions/unknown`);
  assert.equal(unauthorized.status, 401);
  const createdResponse = await fetch(`${base}/v1/document-sessions`, {
    method: "POST",
    headers: { ...authorized, "Content-Type": "text/plain", "X-File-Name": encodeURIComponent("paper.txt"),
      "X-Translation-Mode": "none", "Idempotency-Key": "document-http-create" },
    body: "alpha\n\nbeta",
  });
  assert.equal(createdResponse.status, 202);
  const created = await createdResponse.json() as ResearchDocumentView;
  assert.equal(created.document.rootNodeId, created.document.sessionId);
  assert.equal(store.listResearchMessages(created.document.sessionId).length, 0);

  await service.researchImports.processTask(created.document.importTaskId);
  const attachment = store.getResearchAttachment(created.document.attachmentId)!;
  const original = store.getResearchContentSnapshot(attachment.contentSnapshotId!)!;
  await service.documents.handleImportCompleted(original);
  const readResponse = await fetch(`${base}/v1/document-sessions/${created.document.id}`, { headers: authorized });
  assert.equal(readResponse.status, 200);
  const ready = await readResponse.json() as ResearchDocumentView;
  assert.equal(ready.currentContent?.id, original.id);

  const progressResponse = await fetch(`${base}/v1/document-sessions/${created.document.id}/progress`, {
    method: "PUT", headers: { ...authorized, "Content-Type": "application/json" },
    body: JSON.stringify({ snapshotId: original.id, blockId: original.blocks[1]!.id, blockOrdinal: 1, scrollTop: 240 }),
  });
  assert.equal(progressResponse.status, 200);
  assert.equal((await progressResponse.json() as { scrollTop: number }).scrollTop, 240);

  const marker = store.getResearchDocumentMarkerTask(created.document.id, original.id)!;
  await store.saveResearchDocumentMarkerTask({ ...marker, status: "failed", retryable: true,
    error: { code: "provider_error", message: "temporary" }, updatedAt: new Date().toISOString() });
  const markerRetry = await fetch(`${base}/v1/document-sessions/${created.document.id}/markers/retry`, {
    method: "POST", headers: { ...authorized, "Content-Type": "application/json" }, body: "{}",
  });
  assert.equal(markerRetry.status, 202);

  await service.research.updateSession(created.document.sessionId, { status: "archived" });
  assert.equal((await fetch(`${base}/v1/document-sessions/${created.document.id}`, { headers: authorized })).status, 200,
    "archived document bodies remain readable");
  const blockedTranslation = await fetch(`${base}/v1/document-sessions/${created.document.id}/translation`, {
    method: "POST", headers: { ...authorized, "Content-Type": "application/json", "Idempotency-Key": "archived-translation" }, body: "{}",
  });
  assert.equal(blockedTranslation.status, 409);
  await service.research.updateSession(created.document.sessionId, { status: "active" });
  await service.research.trashSession(created.document.sessionId);
  assert.equal((await fetch(`${base}/v1/document-sessions/${created.document.id}`, { headers: authorized })).status, 404);
});

test("document explanation SSE emits retry: 1000, named ping/reconnect, forwards AbortSignal, and exits gracefully if trashed mid-stream", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "clew-document-sse-"));
  const store = new SqliteStore(join(root, "clew.sqlite"));
  await store.init();
  const auth = new LocalAuth(store);
  const token = randomUUID();
  await auth.registerTrustedToken(token, "document-sse");
  let releaseStream!: () => void;
  const gate = new Promise<void>((resolve) => { releaseStream = resolve; });
  let entered!: () => void;
  const startedRunning = new Promise<void>((resolve) => { entered = resolve; });
  const provider: ResearchGenerationProvider = {
    provider: "doc-sse",
    model: "doc-sse-model",
    async resolveTaskRoute() {
      return { provider: "doc-sse", model: "doc-sse-model", thinkingEnabled: false, nativeWebSearchSupported: false };
    },
    async *generate() { throw new Error("unused"); },
    async *streamDirectChat() {
      entered();
      await gate;
      yield "done";
    },
  };
  const service = new CaptureService(store, join(root, "artifacts"), undefined, {
    autoRunResearchImports: false,
    autoRunResearchTasks: false,
    autoRunSubmittedResearchTasks: false,
    deferBackgroundRecovery: true,
    researchProvider: provider,
  });

  const shortServer = createApiServer(service, auth, {
    sse: { redrainMs: 1_000, pingIntervalMs: 40, maxLifetimeMs: 170 },
  });
  await listenOnFetchSafePort(shortServer);
  const shortAddr = shortServer.address();
  if (!shortAddr || typeof shortAddr === "string") throw new Error("missing short HTTP port");
  const shortBase = `http://127.0.0.1:${shortAddr.port}`;

  const longServer = createApiServer(service, auth, {
    sse: { redrainMs: 5_000, pingIntervalMs: 5_000, maxLifetimeMs: 30_000 },
  });
  await listenOnFetchSafePort(longServer);
  const longAddr = longServer.address();
  if (!longAddr || typeof longAddr === "string") throw new Error("missing long HTTP port");
  const longBase = `http://127.0.0.1:${longAddr.port}`;

  t.after(async () => {
    releaseStream();
    shortServer.closeAllConnections();
    longServer.closeAllConnections();
    await new Promise<void>((resolve) => shortServer.close(() => resolve()));
    await new Promise<void>((resolve) => longServer.close(() => resolve()));
    await service.shutdown();
    store.close();
    await rm(root, { recursive: true, force: true });
  });

  const created = await service.documents.create({
    fileName: "sse.txt",
    mimeType: "text/plain",
    bytes: new TextEncoder().encode("Transformer architecture enables parallel attention."),
    translationMode: "none",
    idempotencyKey: "doc-sse-init",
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
  }, "doc-sse-sel");
  const explanation = await service.documents.startExplanation(created.document.id, sel.selection.id);
  await startedRunning;

  // 1) Idle stream emits retry: 1000, named ping, no : keep-alive, and event: reconnect
  const authorized = { Authorization: `Bearer ${token}` };
  const idleSse = await (await fetch(`${shortBase}/v1/document-explanations/${explanation.id}/events`, { headers: authorized })).text();
  assert.ok(idleSse.startsWith("retry: 1000\n\n"));
  assert.match(idleSse, /event: ping\ndata: \{\}\n\n/);
  assert.doesNotMatch(idleSse, /: keep-alive/);
  assert.ok(idleSse.endsWith("event: reconnect\ndata: {}\n\n"));

  // 2) waitForExplanationEvent forwards AbortSignal & HTTP client disconnect cleans up in <200ms
  const eventKey = `doc-explanation:${explanation.id}`;
  const taskEvents = (service.research as unknown as { taskEvents: EventEmitter }).taskEvents;
  const directAbort = new AbortController();
  const directWait = service.documents.waitForExplanationEvent(explanation.id, 5_000, directAbort.signal);
  assert.equal(taskEvents.listenerCount(eventKey), 1);
  directAbort.abort();
  await directWait;
  assert.equal(taskEvents.listenerCount(eventKey), 0);

  await new Promise<void>((resolve, reject) => {
    const req = httpGet(`${longBase}/v1/document-explanations/${explanation.id}/events`, {
      agent: false,
      headers: authorized,
    }, (res) => {
      let seen = "";
      res.on("data", (chunk: Buffer) => {
        seen += chunk.toString("utf8");
        if (!seen.includes("event: snapshot")) return;
        assert.equal(taskEvents.listenerCount(eventKey), 1);
        const start = Date.now();
        req.destroy();
        const poll = () => {
          if (taskEvents.listenerCount(eventKey) === 0) {
            assert.ok(Date.now() - start < 200, `teardown took ${Date.now() - start}ms`);
            resolve();
            return;
          }
          if (Date.now() - start >= 200) {
            reject(new Error("document explanation SSE did not tear down within 200ms"));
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

  // 3) Trashing session mid-stream after headers are sent closes stream gracefully without crashing.
  const trashResponse = await fetch(`${longBase}/v1/document-explanations/${explanation.id}/events`, { headers: authorized });
  assert.equal(trashResponse.status, 200);
  const reader = trashResponse.body!.getReader();
  const decoder = new TextDecoder();
  let trashedText = "";
  while (!trashedText.includes("event: snapshot")) {
    const chunk = await reader.read();
    if (chunk.done) break;
    trashedText += decoder.decode(chunk.value, { stream: true });
  }
  await service.research.trashSession(created.document.sessionId);
  releaseStream();
  while (true) {
    const chunk = await reader.read();
    if (chunk.done) break;
    trashedText += decoder.decode(chunk.value, { stream: true });
  }
  assert.ok(trashedText.includes("retry: 1000\n\n"));
});

test("POST /v1/document-sessions returns HTTP 413 file_too_large when upload exceeds 20 MiB", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "clew-document-http-413-"));
  const store = new SqliteStore(join(root, "clew.sqlite"));
  await store.init();
  const auth = new LocalAuth(store);
  const token = randomUUID();
  await auth.registerTrustedToken(token, "document-http-413");
  const service = new CaptureService(store, join(root, "artifacts"), undefined, {
    autoRunResearchImports: false,
    autoRunResearchTasks: false,
    autoRunSubmittedResearchTasks: false,
    deferBackgroundRecovery: true,
  });
  const server = createApiServer(service, auth);
  await listenOnFetchSafePort(server);
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("missing HTTP port");
  const base = `http://127.0.0.1:${address.port}`;
  t.after(async () => {
    await service.shutdown();
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await store.close();
    await rm(root, { recursive: true, force: true });
  });

  const oversizedLimit = 20 * 1024 * 1024 + 1;
  // 1) Declared Content-Length exceeding 20 MiB triggers immediate 413 file_too_large.
  const declared413 = await new Promise<{ status: number; body: { error?: { code?: string; message?: string } } }>((resolve, reject) => {
    const req = httpRequest(`${base}/v1/document-sessions`, {
      method: "POST",
      agent: false,
      headers: {
        Authorization: `Bearer ${token}`,
        Connection: "close",
        "Content-Type": "application/pdf",
        "Content-Length": String(oversizedLimit),
        "X-File-Name": encodeURIComponent("oversized.pdf"),
        "Idempotency-Key": randomUUID(),
      },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
      res.on("end", () => {
        resolve({
          status: res.statusCode ?? 0,
          body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as { error?: { code?: string; message?: string } },
        });
      });
    });
    req.on("error", (err) => {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ECONNRESET" || code === "EPIPE") return;
      reject(err);
    });
    req.end();
  });
  assert.equal(declared413.status, 413);
  assert.equal(declared413.body.error?.code, "file_too_large");

  // 2) Chunked upload without Content-Length exceeding 20 MiB also returns 413 file_too_large.
  const chunk = Buffer.alloc(1024 * 1024);
  const streamed413 = await new Promise<{ status: number; body: { error?: { code?: string; message?: string } } }>((resolve, reject) => {
    let responseStarted = false;
    let settled = false;
    const req = httpRequest(`${base}/v1/document-sessions`, {
      method: "POST",
      agent: false,
      headers: {
        Authorization: `Bearer ${token}`,
        Connection: "close",
        "Content-Type": "application/pdf",
        "Transfer-Encoding": "chunked",
        "X-File-Name": encodeURIComponent("streamed-oversized.pdf"),
        "Idempotency-Key": randomUUID(),
      },
    }, (res) => {
      responseStarted = true;
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(Buffer.from(c)));
      res.on("end", () => {
        if (settled) return;
        settled = true;
        resolve({
          status: res.statusCode ?? 0,
          body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as { error?: { code?: string; message?: string } },
        });
      });
    });
    req.on("error", (err) => {
      if (settled) return;
      const code = (err as NodeJS.ErrnoException).code;
      if (responseStarted && (code === "ECONNRESET" || code === "EPIPE")) return;
      settled = true;
      reject(err);
    });
    void (async () => {
      for (let i = 0; i < 20 && !responseStarted && !settled && !req.destroyed; i += 1) {
        await new Promise<void>((writeDone) => {
          req.write(chunk, () => writeDone());
        });
      }
      if (!responseStarted && !settled && !req.destroyed) {
        req.end(Buffer.from([0x25]));
      }
    })();
  });
  assert.equal(streamed413.status, 413);
  assert.equal(streamed413.body.error?.code, "file_too_large");
});

test("document explanation SSE delivers lightweight deltas, monotonic seq across retry, and snapshot-only on terminal", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "clew-document-s11-http-"));
  const store = new SqliteStore(join(root, "clew.sqlite"));
  await store.init();
  const auth = new LocalAuth(store);
  const token = randomUUID();
  await auth.registerTrustedToken(token, "doc-s11");

  let shouldFailFirst = true;
  let releaseLiveStream: (() => void) | undefined;
  const liveStreamGate = new Promise<void>((resolve) => {
    releaseLiveStream = resolve;
  });

  const service = new CaptureService(store, join(root, "artifacts"), undefined, {
    autoRunResearchImports: false,
    autoRunResearchTasks: false,
    autoRunSubmittedResearchTasks: false,
    deferBackgroundRecovery: true,
    researchProvider: {
      provider: "doc-s11",
      model: "doc-s11-model",
      async resolveTaskRoute() {
        return { provider: "doc-s11", model: "doc-s11-model", thinkingEnabled: false };
      },
      async *generate() { yield "ok"; },
      async *streamDirectChatStep(input) {
        if (shouldFailFirst) {
          yield "失败前片段";
          throw new Error("first attempt fails");
        }
        await liveStreamGate;
        yield "第一段";
        yield "第二段";
        input.onDone({ model: "doc-s11-model", finishReason: "stop" });
      },
    },
  });
  const server = createApiServer(service, auth);
  await listenOnFetchSafePort(server);
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const base = `http://127.0.0.1:${addr.port}`;
  const authHeaders = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  t.after(async () => {
    releaseLiveStream?.();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await service.shutdown();
    store.close();
    await rm(root, { recursive: true, force: true });
  });

  const created = await service.documents.create({
    fileName: "s11.txt",
    mimeType: "text/plain",
    bytes: Buffer.from("Transformer scaling law.", "utf8"),
    translationMode: "none",
    idempotencyKey: "doc-s11-create",
  });
  await service.researchImports.processTask(created.document.importTaskId);
  const snapshot = store.getResearchContentSnapshot(store.getResearchAttachment(created.document.attachmentId)!.contentSnapshotId!)!;
  await service.documents.handleImportCompleted(snapshot);
  const block = snapshot.blocks[0]!;
  const sel = await service.researchSelections.createSelection(created.document.sessionId, {
    nodeId: created.document.rootNodeId,
    anchor: { kind: "snapshot", contentSnapshotId: snapshot.id, blockId: block.id, startOffset: 0, endOffset: 11, exact: "Transformer" },
  }, "doc-s11-sel");

  const first = await service.documents.startExplanation(created.document.id, sel.selection.id);
  for (let i = 0; i < 100; i += 1) {
    if (store.getResearchDocumentExplanation(first.id)?.status === "failed") break;
    await new Promise((r) => setTimeout(r, 5));
  }
  const seqAfterFailure = service.documents.getExplanationSnapshot(first.id).snapshotSeq;
  assert.ok(seqAfterFailure >= 2);

  // Retry must preserve monotonic bucket seq rather than resetting back to 1
  shouldFailFirst = false;
  await service.documents.retryExplanation(first.id);
  const snapshotAfterRetry = service.documents.getExplanationSnapshot(first.id);
  assert.ok(snapshotAfterRetry.snapshotSeq > seqAfterFailure, "retry must advance monotonic snapshotSeq");

  const sseRes = await fetch(`${base}/v1/document-explanations/${first.id}/events`, { headers: authHeaders });
  const reader = sseRes.body!.getReader();
  const decoder = new TextDecoder();
  let liveText = "";
  while (!liveText.includes("event: snapshot")) {
    const part = await reader.read();
    if (part.done) break;
    liveText += decoder.decode(part.value, { stream: true });
  }
  releaseLiveStream?.();
  while (true) {
    const part = await reader.read();
    if (part.done) break;
    liveText += decoder.decode(part.value, { stream: true });
  }
  liveText += decoder.decode();
  const deltas = [...liveText.matchAll(/event: delta\ndata: ([^\n]+)\n/g)].map((m) => JSON.parse(m[1]!) as { offset: number; delta: string; explanationId: string; target: string });
  assert.equal(deltas.length, 2);
  assert.deepEqual(
    deltas.map((d) => ({ offset: d.offset, delta: d.delta, explanationId: d.explanationId, target: d.target, hasExplanation: Object.hasOwn(d, "explanation") })),
    [
      { offset: 0, delta: "第一段", explanationId: first.id, target: "primary", hasExplanation: false },
      { offset: 3, delta: "第二段", explanationId: first.id, target: "primary", hasExplanation: false },
    ],
  );

  // Connecting after completion delivers only snapshot with snapshotSeq
  const terminalSse = await (await fetch(`${base}/v1/document-explanations/${first.id}/events`, { headers: authHeaders })).text();
  assert.equal((terminalSse.match(/event: snapshot/g) ?? []).length, 1);
  assert.doesNotMatch(terminalSse, /event: delta|event: completed/);
  const terminalSnap = JSON.parse(terminalSse.match(/event: snapshot\ndata: ([^\n]+)\n/)![1]!) as { snapshotSeq: number; explanation: { status: string; content: string } };
  assert.ok(terminalSnap.snapshotSeq > seqAfterFailure);
  assert.equal(terminalSnap.explanation.status, "completed");
  assert.equal(terminalSnap.explanation.content, "第一段第二段");
});
