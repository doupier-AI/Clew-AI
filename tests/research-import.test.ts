import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { PDFDocument, StandardFonts } from "pdf-lib";
import JSZip from "jszip";
import { CaptureService, LocalAuth, SqliteStore, createApiServer, normalizeMineruResult, type ApiServerOptions, type DocumentParser } from "@clew/api";
import { fetchLoopback, listenOnFetchSafePort } from "./test-http-server.js";

async function createHarness(
  autoRunResearchImports = true,
  documentParser: DocumentParser = { async parse() { throw new Error("No parser fixture for this input"); } },
  sse?: ApiServerOptions["sse"],
) {
  const root = await mkdtemp(join(tmpdir(), "clew-import-"));
  const databasePath = join(root, "clew.sqlite");
  const artifactRoot = join(root, "artifacts");
  const store = new SqliteStore(databasePath);
  await store.init();
  const auth = new LocalAuth(store);
  const token = `import-${randomUUID()}`;
  await auth.registerTrustedToken(token, "research-import-test");
  const service = new CaptureService(store, artifactRoot, undefined, {
    autoRunRecentOrganization: false,
    autoRunResearchTasks: false,
    autoRunResearchImports,
    documentParser,
  });
  const server = createApiServer(service, auth, sse ? { sse } : undefined);
  await listenOnFetchSafePort(server);
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Server did not bind");
  return {
    root, databasePath, artifactRoot, store, service, server, token,
    base: `http://127.0.0.1:${address.port}`,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
  };
}

function headers(token: string, key?: string, fileName?: string, contentType = "application/json") {
  return {
    Authorization: `Bearer ${token}`,
    "Content-Type": contentType,
    ...(key ? { "Idempotency-Key": key } : {}),
    ...(fileName ? { "X-File-Name": encodeURIComponent(fileName) } : {}),
  };
}

async function createSession(base: string, token: string) {
  const response = await fetchLoopback(`${base}/v1/research-sessions`, {
    method: "POST", headers: headers(token, randomUUID()), body: "{}",
  });
  assert.equal(response.status, 201);
  return response.json() as Promise<{ id: string }>;
}

async function upload(base: string, token: string, sessionId: string, key: string, fileName: string, mimeType: string, bytes: Uint8Array) {
  return fetchLoopback(`${base}/v1/research-sessions/${sessionId}/imports`, {
    method: "POST", headers: headers(token, key, fileName, mimeType), body: Buffer.from(bytes),
  });
}

async function waitForImport(base: string, token: string, sessionId: string, taskId: string, status: "completed" | "failed") {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const response = await fetchLoopback(`${base}/v1/research-sessions/${sessionId}/imports/${taskId}`, { headers: headers(token) });
    assert.equal(response.status, 200);
    const task = await response.json() as { status: string; [key: string]: unknown };
    if (task.status === status) return task;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Research import did not reach ${status}`);
}

async function makePdf(): Promise<Uint8Array> {
  const document = await PDFDocument.create();
  const font = await document.embedFont(StandardFonts.Helvetica);
  for (const [index, text] of ["Clew page one", "Clew page two"].entries()) {
    const page = document.addPage([300, 300]);
    page.drawText(text, { x: 20, y: 250, size: 14, font });
    assert.equal(index + 1, document.getPageCount());
  }
  return document.save({ useObjectStreams: false });
}

async function makeDocx(): Promise<Uint8Array> {
  const zip = new JSZip();
  zip.file("[Content_Types].xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`);
  zip.folder("_rels")!.file(".rels", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`);
  zip.folder("word")!.file("document.xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Clew DOCX heading</w:t></w:r></w:p><w:p><w:r><w:t>Persisted paragraph</w:t></w:r></w:p><w:sectPr/></w:body></w:document>`);
  return zip.generateAsync({ type: "uint8array" });
}

function assertNoPrivatePath(value: unknown, root: string) {
  const serialized = JSON.stringify(value);
  assert.doesNotMatch(serialized, /objectPath|object_key|storageKey/);
  assert.ok(!serialized.includes(root));
}

test("research import persists TXT and Markdown snapshots without exposing local paths", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const session = await createSession(harness.base, harness.token);

  const textResponse = await upload(harness.base, harness.token, session.id, "txt-key", "notes.txt", "text/plain", Buffer.from("first line\nsecond line\n\nfinal block"));
  assert.equal(textResponse.status, 202);
  const textAccepted = await textResponse.json() as { attachment: { id: string; contentSnapshotId?: string }; task: { id: string } };
  assertNoPrivatePath(textAccepted, harness.root);
  await waitForImport(harness.base, harness.token, session.id, textAccepted.task.id, "completed");

  const markdownResponse = await upload(harness.base, harness.token, session.id, "md-key", "guide.md", "text/markdown", Buffer.from("# Heading\n\nIntro paragraph\n- one\n  continuation\n- two\n\n```ts\nconst ready = true;\n```"));
  assert.equal(markdownResponse.status, 202);
  const markdownAccepted = await markdownResponse.json() as typeof textAccepted;
  await waitForImport(harness.base, harness.token, session.id, markdownAccepted.task.id, "completed");

  const viewResponse = await fetch(`${harness.base}/v1/research-sessions/${session.id}`, { headers: headers(harness.token) });
  const view = await viewResponse.json() as { attachments: Array<{ id: string; contentSnapshotId?: string }>; importTasks: unknown[] };
  assert.equal(view.attachments.length, 2);
  assert.equal(view.importTasks.length, 2);
  assertNoPrivatePath(view, harness.root);

  const textAttachment = view.attachments.find((item) => item.id === textAccepted.attachment.id)!;
  const contentResponse = await fetch(`${harness.base}/v1/research-sessions/${session.id}/content/${textAttachment.contentSnapshotId}`, { headers: headers(harness.token) });
  assert.equal(contentResponse.status, 200);
  const content = await contentResponse.json() as { blocks: Array<{ text: string; anchor: { kind: string; startLine: number } }> };
  assert.equal(content.blocks[0].anchor.kind, "text");
  assert.equal(content.blocks[0].anchor.startLine, 1);
  assertNoPrivatePath(content, harness.root);

  const mdAttachment = view.attachments.find((item) => item.id === markdownAccepted.attachment.id)!;
  const mdContent = await (await fetch(`${harness.base}/v1/research-sessions/${session.id}/content/${mdAttachment.contentSnapshotId}`, { headers: headers(harness.token) })).json() as { blocks: Array<{ text: string; anchor: { kind: string; blockType: string; heading?: string } }> };
  assert.deepEqual(mdContent.blocks.map((block) => block.anchor.blockType), ["heading", "paragraph", "list", "code"]);
  assert.match(mdContent.blocks[2].text, /continuation/);
  assert.equal(mdContent.blocks[0].anchor.heading, "Heading");
});

test("research import routes DOCX and PDF through the document parser and persists their anchors", async (t) => {
  const calls: string[] = [];
  const harness = await createHarness(true, { async parse(input) {
    calls.push(input.attachment.mimeType);
    assert.equal(input.signal.aborted, false);
    assert.ok(input.bytes.byteLength > 0);
    const raw = input.attachment.mimeType === "application/pdf"
      ? { pages: [0, 1].map(page_idx => ({ page_idx, blocks: [{ type: "text", content: `PDF page ${page_idx + 1}` }] })) }
      : { pages: [{ page_idx: 0, blocks: [{ type: "doc_title", content: "Clew DOCX heading" }, { type: "text", content: "Persisted paragraph" }] }] };
    return { blocks: normalizeMineruResult(raw, input.attachment.mimeType), parser: { provider: "mineru-local", engineVersion: "4.2.3", adapterVersion: 1 } };
  } });
  t.after(() => harness.close());
  const session = await createSession(harness.base, harness.token);
  const fixtures = [
    { key: "docx-key", name: "document.docx", mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", bytes: await makeDocx(), kind: "docx" },
    { key: "pdf-key", name: "document.pdf", mime: "application/pdf", bytes: await makePdf(), kind: "pdf" },
  ];
  for (const fixture of fixtures) {
    const response = await upload(harness.base, harness.token, session.id, fixture.key, fixture.name, fixture.mime, fixture.bytes);
    assert.equal(response.status, 202);
    const accepted = await response.json() as { task: { id: string }; attachment: { id: string } };
    await waitForImport(harness.base, harness.token, session.id, accepted.task.id, "completed");
    const attachment = harness.store.getResearchAttachment(accepted.attachment.id)!;
    const snapshot = harness.store.getResearchContentSnapshot(attachment.contentSnapshotId!)!;
    assert.equal(snapshot.parser?.engineVersion, "4.2.3");
    assert.ok(snapshot.blocks.length >= 2);
    assert.equal(snapshot.blocks[0].anchor.kind, fixture.kind);
    if (fixture.kind === "docx") {
      assert.equal(snapshot.blocks[0].anchor.kind === "docx" && snapshot.blocks[0].anchor.blockType, "heading");
      assert.equal(snapshot.blocks[1].anchor.kind === "docx" && snapshot.blocks[1].anchor.heading, "Clew DOCX heading");
    }
    if (fixture.kind === "pdf") assert.deepEqual(snapshot.blocks.map((block) => "pageNumber" in block.anchor ? block.anchor.pageNumber : 0), [1, 2]);
  }
  assert.deepEqual(calls, fixtures.map(fixture => fixture.mime));
});

test("research import is session-scoped idempotent and rejects a conflicting file", async (t) => {
  const harness = await createHarness(false);
  t.after(() => harness.close());
  const session = await createSession(harness.base, harness.token);
  const bytes = Buffer.from("same persisted file");
  const responses = await Promise.all([
    upload(harness.base, harness.token, session.id, "same-key", "same.txt", "text/plain", bytes),
    upload(harness.base, harness.token, session.id, "same-key", "same.txt", "text/plain", bytes),
  ]);
  assert.deepEqual(responses.map((response) => response.status), [202, 202]);
  const accepted = await Promise.all(responses.map((response) => response.json() as Promise<{ attachment: { id: string }; task: { id: string } }>));
  assert.equal(accepted[0].attachment.id, accepted[1].attachment.id);
  assert.equal(accepted[0].task.id, accepted[1].task.id);
  assert.equal(harness.store.listResearchAttachments(session.id).length, 1);

  const conflict = await upload(harness.base, harness.token, session.id, "same-key", "other.txt", "text/plain", Buffer.from("different"));
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json() as { error: { code: string } }).error.code, "idempotency_conflict");
});

test("research import validates authorization, formats, content, empty body, and idempotency key", async (t) => {
  const harness = await createHarness(false);
  t.after(() => harness.close());
  const session = await createSession(harness.base, harness.token);
  const unauthorized = await upload(harness.base, "wrong", session.id, "key", "a.txt", "text/plain", Buffer.from("text"));
  assert.equal(unauthorized.status, 401);
  const unsupported = await upload(harness.base, harness.token, session.id, "key", "a.png", "image/png", Buffer.from("png"));
  assert.equal(unsupported.status, 415);
  assert.equal((await unsupported.json() as { error: { code: string } }).error.code, "unsupported_file_type");
  const invalidPdf = await upload(harness.base, harness.token, session.id, "pdf", "a.pdf", "application/pdf", Buffer.from("not pdf"));
  assert.equal(invalidPdf.status, 422);
  assert.equal((await invalidPdf.json() as { error: { code: string } }).error.code, "invalid_file_content");
  const empty = await upload(harness.base, harness.token, session.id, "empty", "a.txt", "text/plain", new Uint8Array());
  assert.equal(empty.status, 400);
  assert.equal((await empty.json() as { error: { code: string } }).error.code, "empty_file");
  const missingKey = await upload(harness.base, harness.token, session.id, "", "a.txt", "text/plain", Buffer.from("text"));
  assert.equal(missingKey.status, 400);

  const malformedFileName = await fetch(`${harness.base}/v1/research-sessions/${session.id}/imports`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${harness.token}`,
      "Content-Type": "text/plain",
      "Idempotency-Key": "malformed-file-name",
      "X-File-Name": "%",
    },
    body: "text",
  });
  assert.equal(malformedFileName.status, 400);
  assert.equal((await malformedFileName.json() as { error: { code: string } }).error.code, "invalid_file_name");

  const bomb = new JSZip();
  bomb.file("[Content_Types].xml", "x");
  bomb.folder("word")!.file("document.xml", "a".repeat(21 * 1024 * 1024));
  const bombResponse = await upload(
    harness.base,
    harness.token,
    session.id,
    "docx-bomb",
    "bomb.docx",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    await bomb.generateAsync({ type: "uint8array", compression: "DEFLATE", compressionOptions: { level: 9 } }),
  );
  assert.equal(bombResponse.status, 202);
  const bombAccepted = await bombResponse.json() as { task: { id: string } };
  await harness.service.researchImports.processTask(bombAccepted.task.id);
  const bombTask = await waitForImport(harness.base, harness.token, session.id, bombAccepted.task.id, "failed");
  assert.equal((bombTask.error as { code: string }).code, "parse_failed");
  assert.match((bombTask.error as { message: string }).message, /DOCX.*(100 MiB|压缩率)/);
  assert.doesNotMatch((bombTask.error as { message: string }).message, /无法读取该文件的文本内容/);
});

test("research import exposes persisted progress events, cancellation, retry, and restart recovery", async (t) => {
  const harness = await createHarness(false);
  t.after(() => harness.close());
  const session = await createSession(harness.base, harness.token);
  const response = await upload(harness.base, harness.token, session.id, "cancel-key", "cancel.txt", "text/plain", Buffer.from("cancel me"));
  const accepted = await response.json() as { task: { id: string } };
  const cancel = await fetch(`${harness.base}/v1/research-sessions/${session.id}/imports/${accepted.task.id}/cancel`, { method: "POST", headers: headers(harness.token), body: "{}" });
  assert.equal(cancel.status, 200);
  assert.equal((await cancel.json() as { status: string }).status, "cancelled");
  const events = await (await fetch(`${harness.base}/v1/research-sessions/${session.id}/imports/${accepted.task.id}/events`, { headers: headers(harness.token) })).text();
  assert.equal((events.match(/event: snapshot/g) ?? []).length, 1);
  assert.doesNotMatch(events, /event: cancelled/);
  const cancelSnapshot = JSON.parse(events.match(/event: snapshot\ndata: ([^\n]+)\n/)![1]!) as {
    snapshotSeq: number;
    task: { status: string };
    attachment: { status: string };
  };
  assert.ok(cancelSnapshot.snapshotSeq > 0);
  assert.equal(cancelSnapshot.task.status, "cancelled");
  assert.equal(cancelSnapshot.attachment.status, "cancelled");

  const failedResponse = await upload(harness.base, harness.token, session.id, "retry-key", "broken.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", Buffer.from("PKbroken"));
  const failedAccepted = await failedResponse.json() as { task: { id: string } };
  await harness.service.researchImports.processTask(failedAccepted.task.id);
  await waitForImport(harness.base, harness.token, session.id, failedAccepted.task.id, "failed");
  const retry = await fetch(`${harness.base}/v1/research-sessions/${session.id}/imports/${failedAccepted.task.id}/retry`, { method: "POST", headers: headers(harness.token), body: "{}" });
  assert.equal(retry.status, 202);
  assert.equal((await retry.json() as { status: string }).status, "queued");

  const queuedResponse = await upload(harness.base, harness.token, session.id, "restart-key", "restart.txt", "text/plain", Buffer.from("survives restart"));
  const queuedAccepted = await queuedResponse.json() as { task: { id: string }; attachment: { id: string } };
  const objectKey = harness.store.getResearchAttachmentObjectKey(queuedAccepted.attachment.id)!;
  assert.equal((await readFile(join(harness.artifactRoot, "research-imports", objectKey), "utf8")), "survives restart");
  const orphan = join(harness.artifactRoot, "research-imports", "orphan.bin");
  await writeFile(orphan, "orphaned before restart");
  await new Promise((resolve) => setTimeout(resolve, 10));
  harness.store.close();
  const reopened = new SqliteStore(harness.databasePath);
  await reopened.init();
  const restartedService = new CaptureService(reopened, harness.artifactRoot, undefined, {
    autoRunRecentOrganization: false, autoRunResearchTasks: false, autoRunResearchImports: false,
  });
  assert.ok((await restartedService.researchImports.resumeTasks()) >= 1);
  assert.equal(restartedService.researchImports.getTask(session.id, queuedAccepted.task.id).status, "completed");
  await assert.rejects(() => readFile(orphan), /ENOENT/);
  assert.equal((await readFile(join(harness.artifactRoot, "research-imports", objectKey), "utf8")), "survives restart");
  reopened.close();
});

test("R2 material lifecycle is scoped, model-free, deletion-safe, and preserves sent quote text", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const session = await createSession(harness.base, harness.token);
  const other = await createSession(harness.base, harness.token);

  const uploaded = await upload(
    harness.base,
    harness.token,
    session.id,
    "r2-lifecycle-key",
    "R2 notes.txt",
    "text/plain",
    Buffer.from("stable source text\n\nsecond paragraph"),
  );
  assert.equal(uploaded.status, 202);
  const accepted = await uploaded.json() as {
    attachment: { id: string; checksum?: string };
    task: { id: string; idempotencyKey?: string };
  };
  assert.equal(accepted.attachment.checksum, undefined);
  assert.equal(accepted.task.idempotencyKey, undefined);
  const completed = await waitForImport(harness.base, harness.token, session.id, accepted.task.id, "completed");
  assert.equal(completed.idempotencyKey, undefined);

  const internalAttachment = harness.store.getResearchAttachment(accepted.attachment.id)!;
  const snapshotId = internalAttachment.contentSnapshotId!;
  const snapshot = harness.store.getResearchContentSnapshot(snapshotId)!;
  const objectKey = harness.store.getResearchAttachmentObjectKey(internalAttachment.id)!;
  const objectPath = join(harness.artifactRoot, "research-imports", objectKey);
  assert.equal((await readFile(objectPath, "utf8")).includes("stable source text"), true);

  const sessionView = await (await fetch(`${harness.base}/v1/research-sessions/${session.id}`, { headers: headers(harness.token) })).json() as {
    attachments: Array<{ checksum?: string }>;
    importTasks: Array<{ idempotencyKey?: string }>;
  };
  assert.equal(sessionView.attachments[0]?.checksum, undefined);
  assert.equal(sessionView.importTasks[0]?.idempotencyKey, undefined);
  assert.equal((await fetch(`${harness.base}/v1/research-sessions/${other.id}/content/${snapshotId}`, { headers: headers(harness.token) })).status, 404);
  assert.equal((await fetch(`${harness.base}/v1/research-sessions/${other.id}/imports/${accepted.task.id}`, { headers: headers(harness.token) })).status, 404);

  const firstBlock = snapshot.blocks[0]!;
  const exact = "stable source";
  const selectionResponse = await fetch(`${harness.base}/v1/research-sessions/${session.id}/selections`, {
    method: "POST",
    headers: headers(harness.token, randomUUID()),
    body: JSON.stringify({
      anchor: {
        kind: "snapshot",
        contentSnapshotId: snapshot.id,
        blockId: firstBlock.id,
        startOffset: 0,
        endOffset: exact.length,
        exact,
      },
    }),
  });
  assert.equal(selectionResponse.status, 201);
  const selected = await selectionResponse.json() as { selection: { id: string } };
  assert.equal((await fetch(`${harness.base}/v1/research-sessions/${other.id}/selections/${selected.selection.id}`, { headers: headers(harness.token) })).status, 404);

  const markedResponse = await fetch(`${harness.base}/v1/research-later-items`, {
    method: "POST",
    headers: headers(harness.token, randomUUID()),
    body: JSON.stringify({ selectionId: selected.selection.id }),
  });
  assert.equal(markedResponse.status, 201);
  const marked = await markedResponse.json() as { item: { id: string } };

  const visibleMessage = `> ${exact}\n\nWhat follows from this?`;
  const messageResponse = await fetch(`${harness.base}/v1/research-sessions/${session.id}/messages`, {
    method: "POST",
    headers: headers(harness.token, randomUUID()),
    body: JSON.stringify({ content: visibleMessage, selectionId: selected.selection.id, webSearchMode: "off", thinkingEnabled: false }),
  });
  assert.equal(messageResponse.status, 202);
  const messageAccepted = await messageResponse.json() as { task: { id: string; generationAttempt: number } };
  const inputMessage = harness.store.listResearchMessages(session.id).find((message) => message.role === "user" && message.content === visibleMessage)!;
  assert.deepEqual(inputMessage.selectionReference, { selectionId: selected.selection.id });
  assert.equal((await fetch(`${harness.base}/v1/research-tasks/${messageAccepted.task.id}/stop`, { method: "POST", headers: headers(harness.token), body: JSON.stringify({ generationAttempt: messageAccepted.task.generationAttempt }) })).status, 200);

  const archived = await fetch(`${harness.base}/v1/research-sessions/${session.id}`, {
    method: "PATCH", headers: headers(harness.token), body: JSON.stringify({ status: "archived" }),
  });
  assert.equal(archived.status, 200);
  assert.equal((await fetch(`${harness.base}/v1/research-sessions/${session.id}/content/${snapshot.id}`, { headers: headers(harness.token) })).status, 200);
  assert.equal((await upload(harness.base, harness.token, session.id, "archived-upload", "blocked.txt", "text/plain", Buffer.from("blocked"))).status, 409);
  assert.equal((await fetch(`${harness.base}/v1/research-sessions/${session.id}/selections`, {
    method: "POST",
    headers: headers(harness.token, randomUUID()),
    body: JSON.stringify({ anchor: {
      kind: "snapshot", contentSnapshotId: snapshot.id, blockId: firstBlock.id,
      startOffset: 0, endOffset: exact.length, exact,
    } }),
  })).status, 409);
  assert.equal((await fetch(`${harness.base}/v1/research-sessions/${session.id}/attachments/${accepted.attachment.id}`, { method: "DELETE", headers: headers(harness.token) })).status, 409);

  await fetch(`${harness.base}/v1/research-sessions/${session.id}`, {
    method: "PATCH", headers: headers(harness.token), body: JSON.stringify({ status: "active" }),
  });
  const deleted = await fetch(`${harness.base}/v1/research-sessions/${session.id}/attachments/${accepted.attachment.id}`, { method: "DELETE", headers: headers(harness.token) });
  assert.equal(deleted.status, 204);
  await assert.rejects(() => readFile(objectPath), /ENOENT/);
  assert.equal(harness.store.getResearchContentSnapshot(snapshot.id), undefined);
  assert.equal(harness.store.getResearchSelection(selected.selection.id), undefined);
  assert.equal(harness.store.getResearchLaterItem(marked.item.id), undefined);
  const preservedMessage = harness.store.getResearchMessage(inputMessage.id)!;
  assert.equal(preservedMessage.content, visibleMessage);
  assert.deepEqual(preservedMessage.selectionReference, { selectionId: selected.selection.id });
  assert.equal((await fetch(`${harness.base}/v1/research-sessions/${session.id}/selections/${selected.selection.id}`, { headers: headers(harness.token) })).status, 404);

  await fetch(`${harness.base}/v1/research-sessions/${session.id}/trash`, { method: "PUT", headers: headers(harness.token), body: "{}" });
  assert.equal((await fetch(`${harness.base}/v1/research-sessions/${session.id}`, { headers: headers(harness.token) })).status, 404);
  assert.equal((await fetch(`${harness.base}/v1/research-sessions/${session.id}/content/${snapshot.id}`, { headers: headers(harness.token) })).status, 404);
  assert.equal((await fetch(`${harness.base}/v1/research-sessions/${session.id}/restore`, { method: "PUT", headers: headers(harness.token), body: "{}" })).status, 200);

  const finalUpload = await upload(harness.base, harness.token, session.id, "permanent-delete", "last.txt", "text/plain", Buffer.from("remove me permanently"));
  const finalAccepted = await finalUpload.json() as { attachment: { id: string }; task: { id: string } };
  await waitForImport(harness.base, harness.token, session.id, finalAccepted.task.id, "completed");
  const finalObjectKey = harness.store.getResearchAttachmentObjectKey(finalAccepted.attachment.id)!;
  const finalObjectPath = join(harness.artifactRoot, "research-imports", finalObjectKey);
  await fetch(`${harness.base}/v1/research-sessions/${session.id}/trash`, { method: "PUT", headers: headers(harness.token), body: "{}" });
  assert.equal((await fetch(`${harness.base}/v1/research-sessions/${session.id}`, { method: "DELETE", headers: headers(harness.token) })).status, 200);
  await assert.rejects(() => readFile(finalObjectPath), /ENOENT/);
});

test("R2 rejects deletion while an import is queued and succeeds after physical cancellation", async (t) => {
  const harness = await createHarness(false);
  t.after(() => harness.close());
  const session = await createSession(harness.base, harness.token);
  const uploaded = await upload(harness.base, harness.token, session.id, "busy-delete", "busy.txt", "text/plain", Buffer.from("busy material"));
  const accepted = await uploaded.json() as { attachment: { id: string }; task: { id: string } };
  const objectKey = harness.store.getResearchAttachmentObjectKey(accepted.attachment.id)!;
  const objectPath = join(harness.artifactRoot, "research-imports", objectKey);

  const busy = await fetch(`${harness.base}/v1/research-sessions/${session.id}/attachments/${accepted.attachment.id}`, { method: "DELETE", headers: headers(harness.token) });
  assert.equal(busy.status, 409);
  assert.equal((await busy.json() as { error: { code: string } }).error.code, "attachment_busy");
  assert.equal((await fetch(`${harness.base}/v1/research-sessions/${session.id}/imports/${accepted.task.id}/cancel`, { method: "POST", headers: headers(harness.token), body: "{}" })).status, 200);
  assert.equal((await fetch(`${harness.base}/v1/research-sessions/${session.id}/attachments/${accepted.attachment.id}`, { method: "DELETE", headers: headers(harness.token) })).status, 204);
  await assert.rejects(() => readFile(objectPath), /ENOENT/);
});

test("R2 rejects deletion while a queued chat is using the material snapshot", async (t) => {
  const harness = await createHarness(true);
  t.after(() => harness.close());
  const session = await createSession(harness.base, harness.token);
  const uploaded = await upload(harness.base, harness.token, session.id, "chat-busy-delete", "context.txt", "text/plain", Buffer.from("provider must receive this material"));
  const accepted = await uploaded.json() as { attachment: { id: string }; task: { id: string } };
  await waitForImport(harness.base, harness.token, session.id, accepted.task.id, "completed");
  const attachment = harness.store.getResearchAttachment(accepted.attachment.id)!;

  const submitted = await fetchLoopback(`${harness.base}/v1/research-sessions/${session.id}/messages`, {
    method: "POST",
    headers: headers(harness.token, randomUUID()),
    body: JSON.stringify({ content: "summarize", webSearchMode: "off", thinkingEnabled: false, contentSnapshotIds: [attachment.contentSnapshotId] }),
  });
  assert.equal(submitted.status, 202);
  const turn = await submitted.json() as { inputMessage: { materialReferences?: Array<{ contentSnapshotId: string }> } };
  assert.equal(turn.inputMessage.materialReferences?.[0]?.contentSnapshotId, attachment.contentSnapshotId);

  const busy = await fetch(`${harness.base}/v1/research-sessions/${session.id}/attachments/${attachment.id}`, { method: "DELETE", headers: headers(harness.token) });
  assert.equal(busy.status, 409);
  assert.equal((await busy.json() as { error: { code: string } }).error.code, "attachment_busy");
});

test("research import SSE wakes immediately via pub/sub, keeps claimResearchImportTask synchronous, and emits retry/ping/reconnect", async (t) => {
  // 1) Pub/sub wakeup (<500ms even with 5s redrainMs) + synchronous claimResearchImportTask
  const pubsubHarness = await createHarness(
    false,
    { async parse() { throw new Error("unused"); } },
    { redrainMs: 5_000, pingIntervalMs: 5_000, maxLifetimeMs: 20_000 },
  );
  t.after(() => pubsubHarness.close());
  const session = await createSession(pubsubHarness.base, pubsubHarness.token);
  const uploaded = await upload(pubsubHarness.base, pubsubHarness.token, session.id, "sse-pubsub", "live.txt", "text/plain", Buffer.from("live import content"));
  assert.equal(uploaded.status, 202);
  const accepted = await uploaded.json() as { task: { id: string } };

  const sseResponse = await fetch(`${pubsubHarness.base}/v1/research-sessions/${session.id}/imports/${accepted.task.id}/events`, {
    headers: headers(pubsubHarness.token),
  });
  assert.equal(sseResponse.status, 200);
  const reader = sseResponse.body!.getReader();
  const decoder = new TextDecoder();
  let streamText = "";
  while (!streamText.includes("event: snapshot")) {
    const chunk = await reader.read();
    if (chunk.done) break;
    streamText += decoder.decode(chunk.value, { stream: true });
  }
  assert.ok(streamText.startsWith("retry: 1000\n\n"));

  const start = Date.now();
  await pubsubHarness.service.researchImports.processTask(accepted.task.id);
  while (true) {
    const chunk = await reader.read();
    if (chunk.done) break;
    streamText += decoder.decode(chunk.value, { stream: true });
  }
  assert.ok(Date.now() - start < 500, `import SSE must wake via pub/sub, took ${Date.now() - start}ms`);
  assert.match(streamText, /event: progress/);
  assert.match(streamText, /event: completed/);
  assert.doesNotMatch(streamText, /: keep-alive|event: reconnect/);

  // Synchronous claimResearchImportTask check + AbortSignal cleanup check
  const syncUpload = await upload(pubsubHarness.base, pubsubHarness.token, session.id, "sse-sync-claim", "claim.txt", "text/plain", Buffer.from("claim sync"));
  const syncAccepted = await syncUpload.json() as { task: { id: string } };
  const importEvents = (pubsubHarness.service.researchImports as unknown as { taskEvents: EventEmitter }).taskEvents;
  const controller = new AbortController();
  const wait = pubsubHarness.service.researchImports.waitForTaskEvent(syncAccepted.task.id, 5_000, controller.signal);
  assert.equal(importEvents.listenerCount(syncAccepted.task.id), 1);
  const claimed = pubsubHarness.store.claimResearchImportTask(syncAccepted.task.id);
  assert.equal(claimed && typeof (claimed as unknown as Promise<unknown>).then === "function", false, "claimResearchImportTask must stay synchronous");
  assert.equal(claimed?.status, "running");
  await wait;
  assert.equal(importEvents.listenerCount(syncAccepted.task.id), 0);

  const abortController = new AbortController();
  const abortedWait = pubsubHarness.service.researchImports.waitForTaskEvent(syncAccepted.task.id, 5_000, abortController.signal);
  assert.equal(importEvents.listenerCount(syncAccepted.task.id), 1);
  abortController.abort();
  await abortedWait;
  assert.equal(importEvents.listenerCount(syncAccepted.task.id), 0);

  // 2) Idle import stream emits named ping and reconnect at maxLifetimeMs without : keep-alive
  const idleHarness = await createHarness(
    false,
    { async parse() { throw new Error("unused"); } },
    { redrainMs: 1_000, pingIntervalMs: 40, maxLifetimeMs: 170 },
  );
  t.after(() => idleHarness.close());
  const idleSession = await createSession(idleHarness.base, idleHarness.token);
  const idleUpload = await upload(idleHarness.base, idleHarness.token, idleSession.id, "sse-idle", "idle.txt", "text/plain", Buffer.from("idle import"));
  const idleAccepted = await idleUpload.json() as { task: { id: string } };
  const idleBody = await (await fetch(`${idleHarness.base}/v1/research-sessions/${idleSession.id}/imports/${idleAccepted.task.id}/events`, {
    headers: headers(idleHarness.token),
  })).text();
  assert.ok(idleBody.startsWith("retry: 1000\n\n"));
  assert.match(idleBody, /event: ping\ndata: \{\}\n\n/);
  assert.doesNotMatch(idleBody, /: keep-alive/);
  assert.ok(idleBody.endsWith("event: reconnect\ndata: {}\n\n"));
});

test("DOCX decompression allows legitimate 22 MiB archives under 100 MiB while surfacing >100 MiB and entry-count limits explicitly", async (t) => {
  const harness = await createHarness(false, {
    async parse(input) {
      return {
        blocks: [
          {
            id: "docx-large-ok",
            ordinal: 0,
            text: `Parsed ${input.attachment.fileName}`,
            format: "markdown",
            anchor: { kind: "docx", paragraphIndex: 0, blockType: "paragraph", exact: `Parsed ${input.attachment.fileName}` },
          },
        ],
        assets: [],
        parser: { provider: "mineru-local", adapterVersion: 2 },
      };
    },
  });
  t.after(() => harness.close());
  const session = await createSession(harness.base, harness.token);

  // 1) Archive whose total decompressed bytes are ~22 MiB (> previous 20 MiB cap, <= 100 MiB, low compression ratio) succeeds.
  const payload = Buffer.alloc(22 * 1024 * 1024);
  let seed = 0x12345678;
  for (let i = 0; i < payload.length; i += 16) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    payload.writeUInt32LE(seed, i);
  }
  const legitimateZip = new JSZip();
  legitimateZip.file("[Content_Types].xml", "<Types/>");
  legitimateZip.folder("word")!.file("document.xml", "<w:document><w:body><w:p><w:r><w:t>Large DOCX OK</w:t></w:r></w:p></w:body></w:document>");
  legitimateZip.folder("word")!.file("media/asset.bin", payload);
  const legitimateBytes = await legitimateZip.generateAsync({ type: "uint8array", compression: "DEFLATE", compressionOptions: { level: 1 } });
  const okUpload = await upload(
    harness.base,
    harness.token,
    session.id,
    "docx-22mb-ok",
    "legit-22mb.docx",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    legitimateBytes,
  );
  assert.equal(okUpload.status, 202);
  const okAccepted = await okUpload.json() as { task: { id: string } };
  await harness.service.researchImports.processTask(okAccepted.task.id);
  const okTask = await waitForImport(harness.base, harness.token, session.id, okAccepted.task.id, "completed");
  assert.equal(okTask.status, "completed");

  // 2) Single entry exceeding 100 MiB fails with explicit DocumentParseError message (not generic retry copy).
  const over100Zip = new JSZip();
  over100Zip.file("[Content_Types].xml", "<Types/>");
  over100Zip.folder("word")!.file("document.xml", Buffer.alloc(101 * 1024 * 1024, 0x61));
  const over100Bytes = await over100Zip.generateAsync({ type: "uint8array", compression: "DEFLATE", compressionOptions: { level: 9 } });
  const over100Upload = await upload(
    harness.base,
    harness.token,
    session.id,
    "docx-over-100mb",
    "over-100mb.docx",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    over100Bytes,
  );
  assert.equal(over100Upload.status, 202);
  const over100Accepted = await over100Upload.json() as { task: { id: string } };
  await harness.service.researchImports.processTask(over100Accepted.task.id);
  const over100Task = await waitForImport(harness.base, harness.token, session.id, over100Accepted.task.id, "failed");
  assert.equal((over100Task.error as { code: string }).code, "parse_failed");
  assert.match((over100Task.error as { message: string }).message, /超过 100 MiB 安全上限/);
  assert.equal(over100Task.retryable, false);

  // 3) Entry count exceeding 2000 fails with explicit DocumentParseError entry-count message.
  const manyEntriesZip = new JSZip();
  manyEntriesZip.file("[Content_Types].xml", "<Types/>");
  for (let i = 0; i < 2_005; i += 1) {
    manyEntriesZip.file(`word/item-${i}.xml`, "x");
  }
  const manyEntriesBytes = await manyEntriesZip.generateAsync({ type: "uint8array", compression: "STORE" });
  const manyUpload = await upload(
    harness.base,
    harness.token,
    session.id,
    "docx-too-many-entries",
    "many.docx",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    manyEntriesBytes,
  );
  assert.equal(manyUpload.status, 202);
  const manyAccepted = await manyUpload.json() as { task: { id: string } };
  await harness.service.researchImports.processTask(manyAccepted.task.id);
  const manyTask = await waitForImport(harness.base, harness.token, session.id, manyAccepted.task.id, "failed");
  assert.equal((manyTask.error as { code: string }).code, "parse_failed");
  assert.match((manyTask.error as { message: string }).message, /条目数量超过安全上限/);
  assert.equal(manyTask.retryable, false);
});
