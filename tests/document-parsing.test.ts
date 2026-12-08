import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import JSZip from "jszip";
import { documentImageDimensions, normalizeMineruDocument, safeAssetReference } from "../apps/api/dist/document-assets.js";
import {
  formatPdfPageRanges,
  parsePdfPageRanges,
  parsePdfPageSelectionHeaders,
  researchContentText,
  type ResearchAttachmentRecord,
  type ResearchPdfPageSelection,
} from "@clew/capture-contracts";
import { SqliteStore, DocumentReadingService, ResearchSessionService, ResearchImportService, ResearchSelectionService, OfficialMineruParser, LocalMineruParser,
  DocumentParseError, normalizeMineruResult, type DocumentParseInput, type DocumentParser } from "@clew/api";

const table = '<table><tr><th rowspan="2"><b>Region</b></th><th colspan="2">Output (m<sup>2</sup>)</th></tr><tr><th>2024</th><th>2025</th></tr><tr><td>North</td><td>10</td><td></td></tr><tr><td>South</td><td>20</td></tr></table>';
const raw = { metadata: { producer: { name: "mineru", version: "4.2.3" } }, pages: [{ page_idx: 0, blocks: [
  { type: "doc_title", content: [{ type: "text", content: "Research" }], bbox: [0, 0, 1, 0.1] },
  { type: "text", content: [{ type: "text", content: "Area " }, { type: "equation_inline", content: "a^2" }, { type: "text", content: " ends." }] },
  { type: "table", content: [{ type: "table_caption", content: "Measured values" }, { type: "table_body", content: table }, { type: "table_footnote", content: "Blank is unreported." }] },
  { type: "equation_interline", content: [{ type: "equation", content: "E=mc^2" }] },
  { type: "image", content: [{ type: "image_body", content: "SHOULD NOT READ IMAGE" }, { type: "image_caption", content: "Figure 1" }] },
  { type: "page_footer", content: "FOOTER" },
] }, { page_idx: 1, blocks: [{ type: "text", content: "Last paragraph." }] }] };

async function temporary(t: TestContext, close: () => void = () => {}) {
  const path = await mkdtemp(join(tmpdir(), "clew-document-parser-"));
  t.after(async () => { close(); await rm(path, { recursive: true, force: true }); });
  return path;
}

function input(workDirectory: string): DocumentParseInput {
  const now = new Date().toISOString();
  const attachment: ResearchAttachmentRecord = { id: randomUUID(), sessionId: randomUUID(), fileName: "private-name.pdf", mimeType: "application/pdf",
    size: 9, checksum: "test", status: "processing", importTaskId: randomUUID(), createdAt: now, updatedAt: now };
  return { attachment, bytes: Buffer.from("%PDF-test"), workDirectory, signal: new AbortController().signal };
}

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a1ioAAAAASUVORK5CYII=", "base64");
const illustrated = { pages: [{ blocks: [
  { type: "text", content: "Before" },
  { type: "image", content: [{ type: "image_caption", content: "Figure 1 above" }, { type: "image_body", image_path: "assets/figure.png", content: "" }, { type: "image_footnote", content: "Below" }] },
  { type: "table", content: [{ type: "table_body", content: '<table><tr><th>Diagram</th></tr><tr><td><img src="assets/figure.png">result</td></tr></table>' }] },
  { type: "text", content: "After" },
] }] };

test("new image imports preserve caption order and table-image position, deduplicate assets, and reject missing or unsafe resources", async () => {
  const parsed = await normalizeMineruDocument(illustrated, "application/pdf", async reference => { assert.equal(reference, "assets/figure.png"); return png; });
  assert.equal(parsed.assets?.length, 1);
  const token = `![图片](clew-resource/${parsed.assets![0].id})`;
  assert.deepEqual(parsed.blocks.map(block => block.text), ["Before", "Figure 1 above", "[图片]", "Below", "Diagram", `${token}result`, "After"]);
  assert.equal(parsed.blocks[1].captionFor?.id, parsed.blocks[2].id);
  assert.equal(parsed.blocks[5].images?.[0].resourceId, parsed.blocks[2].images?.[0].resourceId);
  assert.ok(researchContentText(parsed.blocks).includes(`${token}result</td>`));
  const reversed = await normalizeMineruDocument({ pages: [{ blocks: [{ type: "table", content: [{ type: "table_body", content: '<table><tr><td>before<img src="assets/figure.png">after</td></tr></table>' }, { type: "table_caption", content: "Caption after table" }] }] }] }, "application/pdf", async () => png);
  assert.equal(reversed.blocks[0].text, `before![图片](clew-resource/${reversed.assets![0].id})after`);
  assert.equal(reversed.blocks[1].captionFor?.id, reversed.blocks[0].tableCell?.tableId);
  await assert.rejects(normalizeMineruDocument(illustrated, "application/pdf", async () => { throw new Error("missing"); }), /缺失/);
  for (const path of ["../secret", "a/../../secret", "C:/secret", "https://host/image", "\\\\server\\image", "/absolute"]) assert.throws(() => safeAssetReference(path));
});

test("image bytes survive reopening and shared body versions, enforce session ownership and trash, and leave with the attachment", async t => {
  let store: SqliteStore;
  const root = await temporary(t, () => store?.close());
  const path = join(root, "images.sqlite"); store = new SqliteStore(path); await store.init();
  const research = new ResearchSessionService(store, { autoRunTasks: false });
  const imports = new ResearchImportService(store, join(root, "objects"), { autoRunTasks: false, documentParser: { async parse() {
    return { ...await normalizeMineruDocument(illustrated, "application/pdf", async () => png), parser: { provider: "mineru-local", adapterVersion: 2 } };
  } } });
  const documents = new DocumentReadingService(store, research, imports, { autoRunTasks: false });
  const view = await documents.create({ fileName: "illustrated.pdf", mimeType: "application/pdf", bytes: Buffer.from("%PDF-test"), idempotencyKey: randomUUID(), translationMode: "none" });
  await imports.processTask(view.document.importTaskId);
  const snapshot = store.getResearchContentSnapshot(store.getResearchAttachment(view.document.attachmentId)!.contentSnapshotId!)!;
  await documents.handleImportCompleted(snapshot);
  const translated = { ...snapshot, id: randomUUID(), documentVersion: { documentId: view.document.id, kind: "translation" as const, generation: 1, language: "zh-CN" as const, sourceSnapshotId: snapshot.id } };
  await store.saveResearchDocumentSnapshot(translated); const resourceId = snapshot.resources![0].id;
  await documents.shutdown(); await imports.shutdown(); await research.shutdown(); store.close(); store = new SqliteStore(path); await store.init();
  const reopened = new ResearchImportService(store, join(root, "objects"), { autoRunTasks: false });
  assert.deepEqual((await reopened.readResource(snapshot.sessionId, snapshot.id, resourceId)).bytes, png);
  assert.deepEqual((await reopened.readResource(snapshot.sessionId, translated.id, resourceId)).bytes, png);
  const another = await new ResearchSessionService(store, { autoRunTasks: false }).createSession(undefined, randomUUID());
  await assert.rejects(reopened.readResource(another.id, translated.id, resourceId));
  await store.trashResearchSession(snapshot.sessionId, new Date().toISOString());
  await assert.rejects(reopened.readResource(snapshot.sessionId, snapshot.id, resourceId));
  await store.restoreResearchSession(snapshot.sessionId);
  assert.deepEqual((await reopened.readResource(snapshot.sessionId, translated.id, resourceId)).bytes, png);
  await assert.rejects(
    reopened.deleteAttachment(snapshot.sessionId, snapshot.attachmentId),
    (err: unknown) => err instanceof Error && (err as { code?: string }).code === "attachment_busy",
  );
  await store.trashResearchSession(snapshot.sessionId, new Date().toISOString());
  await reopened.permanentlyDeleteSession(snapshot.sessionId);
  await assert.rejects(access(join(root, "objects", "parsing", snapshot.attachmentId)), { code: "ENOENT" });
  await assert.rejects(reopened.readResource(snapshot.sessionId, translated.id, resourceId));
});

test("MinerU middle result preserves order, table spans, empty versus missing cells, formulas and source positions", () => {
  const blocks = normalizeMineruResult(raw, "application/pdf");
  assert.equal(blocks[0].text, "## Research");
  assert.deepEqual(blocks[0].source?.bbox, [0, 0, 1, 0.1]);
  assert.match(blocks[1].text, /Area \$a\^2\$ ends\./);
  const cells = blocks.filter(block => block.tableCell);
  assert.equal(cells.length, 10);
  assert.equal(cells[0].tableCell?.rowSpan, 2);
  assert.equal(cells[1].tableCell?.colSpan, 2);
  assert.match(cells[1].text, /\^\{\\text\{2\}\}/);
  assert.equal(cells.find(block => block.tableCell?.row === 2 && block.tableCell.column === 2)?.tableCell?.state, "explicit-empty");
  assert.equal(cells.find(block => block.tableCell?.row === 3 && block.tableCell.column === 2)?.tableCell?.state, "not-emitted");
  const lastAnchor = blocks.at(-1)!.anchor;
  assert.equal(lastAnchor.kind === "pdf" && lastAnchor.pageNumber, 2);
  const content = researchContentText(blocks);
  assert.match(content, /rowspan="2"/);
  assert.match(content, /colspan="2"/);
  assert.match(content, /E=mc\^2/);
  assert.match(content, /Figure 1/);
  assert.doesNotMatch(content, /SHOULD NOT READ IMAGE/);
  assert.match(content, /FOOTER/);
  assert.match(content, /parser did not emit this cell/);
});

test("publication footers and single-column footnotes retain content, order and their own source locations", () => {
  const blocks = normalizeMineruResult({ pages: [{ blocks: [
    { type: "text", content: "Body" },
    { type: "page_footnote", content: "Second note", bbox: [0.1, 0.8, 0.7, 0.9] },
    { type: "page_footnote", content: "First note", bbox: [0.1, 0.7, 0.7, 0.8] },
    { type: "footer", content: "Conference 2026" },
    { type: "page_number", content: "1" },
    { type: "chart", bbox: [0.1, 0.2, 0.9, 0.6], content: [
      { type: "chart_caption", content: "Title", bbox: [0.1, 0.1, 0.5, 0.15] },
      { type: "chart_body", image_path: "figure.png", bbox: [0.1, 0.2, 0.9, 0.6] },
    ] },
  ] }] }, "application/pdf", () => "image-resource");
  assert.deepEqual(blocks.map(block => block.text), ["Body", "First note", "Second note", "Conference 2026", "Title", "[图片]"]);
  assert.equal(blocks[1].structureKind, "footnote");
  assert.equal(blocks[1].source?.nativeRef, "/pages/0/blocks/2");
  assert.deepEqual(blocks[4].source?.bbox, [0.1, 0.1, 0.5, 0.15]);
  const columns = normalizeMineruResult({ pages: [{ blocks: [
    { type: "page_footnote", content: "Left column", bbox: [0.1, 0.8, 0.4, 0.9] },
    { type: "page_footnote", content: "Right column", bbox: [0.6, 0.7, 0.9, 0.8] },
  ] }] }, "application/pdf");
  assert.deepEqual(columns.map(block => block.text), ["Left column", "Right column"]);
});

test("a split scientific literal merges only within its explicit spanning column group", () => {
  const blocks = normalizeMineruResult([{ type: "table", table_body: '<table><tr><td>Model</td><td colspan="2">Cost</td></tr><tr><td>Base</td><td>3.3 ·</td><td>10<sup>18</sup></td></tr><tr><td>Big</td><td>2.3 ·</td><td>10<sup>19</sup></td></tr></table>' }], "application/pdf");
  const values = blocks.filter(block => block.tableCell?.row && block.tableCell.column === 1);
  assert.deepEqual(values.map(block => [block.text, block.tableCell!.colSpan]), [["3.3 · 10$^{\\text{18}}$", 2], ["2.3 · 10$^{\\text{19}}$", 2]]);
  const separate = normalizeMineruResult([{ type: "table", table_body: '<table><tr><td>A</td><td>B</td></tr><tr><td>3.3 ·</td><td>10<sup>18</sup></td></tr></table>' }], "application/pdf");
  assert.equal(separate.length, 4);
});

test("official content-list adapts HTML semantics without retaining active HTML or loading images", () => {
  const blocks = normalizeMineruResult([
    { type: "text", text: "Section", text_level: 1, page_idx: 1, bbox: [1, 2, 800, 60] },
    { type: "table", table_body: '<table><tr><td><p></p><p>x<sub>1</sub></p><script>secret()</script><img src="https://unsafe.test/a" /></td></tr></table>', page_idx: 1 },
    { type: "equation", text: "$$x=1$$", page_idx: 2 },
  ], "application/pdf");
  assert.equal(blocks[0].structureKind, "heading");
  assert.equal(blocks[0].source?.coordinateSystem, "normalized-0-1000-top-left");
  assert.ok(blocks[1].text.startsWith("\n"), "an emitted empty first line is preserved");
  assert.match(blocks[1].text, /_\{\\text\{1\}\}/);
  assert.doesNotMatch(researchContentText(blocks), /script|secret|unsafe/);
  assert.equal(blocks[2].text, "$$\nx=1\n$$");
});

test("structured import survives reopening, resolves rich-text selections and supplies the complete table to Direct Chat", async t => {
  let store: SqliteStore;
  const root = await temporary(t, () => store?.close());
  const path = join(root, "test.sqlite");
  store = new SqliteStore(path);
  await store.init();
  const research = new ResearchSessionService(store, { autoRunTasks: false });
  const session = await research.createSession(undefined, randomUUID());
  const parser: DocumentParser = { async parse(input) {
    await mkdir(input.workDirectory, { recursive: true });
    await writeFile(join(input.workDirectory, "raw.json"), JSON.stringify(raw));
    return { blocks: normalizeMineruResult(raw, input.attachment.mimeType),
    parser: { provider: "mineru-local", engineVersion: "4.2.3", adapterVersion: 1 } }; } };
  const imports = new ResearchImportService(store, join(root, "objects"), { autoRunTasks: false, documentParser: parser });
  const accepted = await imports.createImport(session.id, "paper.pdf", "application/pdf", Buffer.from("%PDF-test"), randomUUID());
  await imports.processTask(accepted.task.id);
  const snapshotId = store.getResearchAttachment(accepted.attachment.id)!.contentSnapshotId!;
  assert.equal(store.getResearchImportTask(accepted.task.id)?.status, "completed");
  store.close();
  store = new SqliteStore(path);
  await store.init();
  const snapshot = store.getResearchContentSnapshot(snapshotId)!;
  assert.equal(snapshot.parser?.engineVersion, "4.2.3");
  const block = snapshot.blocks.find(block => block.text === "**Region**")!;
  const selections = new ResearchSelectionService(store);
  const { selection } = await selections.createSelection(session.id, { anchor: { kind: "snapshot", contentSnapshotId: snapshotId,
    blockId: block.id, startOffset: 0, endOffset: block.text.length, exact: "Region",
    location: { contentId: block.id, bodyVersionId: snapshotId, sourceRange: { startOffset: 0, endOffset: block.text.length },
      visibleRange: { startOffset: 0, endOffset: 6 }, exact: "Region" } } }, randomUUID());
  assert.equal(selection.status, "active");
  assert.equal(selections.getSelection(session.id, selection.id).status, "active");
  let supplied = "";
  const chat = new ResearchSessionService(store, { autoRunTasks: false, provider: { provider: "test", model: "test",
    async *generate() { throw new Error("Legacy path"); },
    async *streamDirectChat(input) { supplied = input.messages.at(-1)!.content; yield "done"; },
  } });
  const turn = await chat.submitMessageToNode(session.id, "对比这些数据", randomUUID(), { contentSnapshotIds: [snapshotId], webSearchMode: "off" });
  await chat.processTask(turn.task.id);
  assert.equal(store.getResearchTask(turn.task.id)?.status, "completed");
  assert.ok(supplied.includes(researchContentText(snapshot.blocks)));
  assert.match(supplied, /rowspan/);
  const reopenedImports = new ResearchImportService(store, join(root, "objects"), { autoRunTasks: false });
  await reopenedImports.deleteAttachment(session.id, accepted.attachment.id);
  assert.equal(store.getResearchContentSnapshot(snapshotId), undefined);
  await assert.rejects(access(join(root, "objects", "parsing", accepted.attachment.id)), { code: "ENOENT" });
});

for (const operation of ["cancel", "shutdown"] as const) test(`${operation} aborts the parser and refuses its late result`, async t => {
  let store: SqliteStore;
  const root = await temporary(t, () => store?.close());
  store = new SqliteStore(join(root, "test.sqlite"));
  await store.init();
  const session = await new ResearchSessionService(store, { autoRunTasks: false }).createSession(undefined, randomUUID());
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  let signal: AbortSignal | undefined;
  const parser: DocumentParser = { async parse(input) {
    signal = input.signal; entered();
    await new Promise<void>(resolve => input.signal.addEventListener("abort", () => resolve(), { once: true }));
    return { blocks: normalizeMineruResult(raw, input.attachment.mimeType), parser: { provider: "mineru-local", engineVersion: "4.2.3", adapterVersion: 1 } };
  } };
  const imports = new ResearchImportService(store, join(root, "objects"), { autoRunTasks: false, documentParser: parser });
  const accepted = await imports.createImport(session.id, "paper.pdf", "application/pdf", Buffer.from("%PDF-test"), randomUUID());
  const running = imports.processTask(accepted.task.id);
  await started;
  if (operation === "cancel") await imports.cancelTask(session.id, accepted.task.id);
  else await imports.shutdown();
  await running;
  assert.equal(signal?.aborted, true);
  assert.equal(store.getResearchImportTask(accepted.task.id)?.status, operation === "cancel" ? "cancelled" : "failed");
  if (operation === "shutdown") {
    assert.equal(store.getResearchImportTask(accepted.task.id)?.error?.code, "service_restarted");
    assert.equal(store.getResearchImportTask(accepted.task.id)?.retryable, true);
    assert.equal(await imports.resumeTasks(), 0);
  }
  assert.equal(store.getResearchAttachment(accepted.attachment.id)?.contentSnapshotId, undefined);
});

test("official API uploads once, resumes the same batch after interruption, and never sends its token to signed storage", async t => {
  const workDirectory = await temporary(t);
  const request = input(workDirectory);
  const zip = new JSZip();
  zip.file("output/paper_content_list.json", JSON.stringify([{ type: "table", table_body: table, page_idx: 0 }]));
  zip.file("../../never-extract.txt", "never extract");
  const zipBytes = await zip.generateAsync({ type: "uint8array" });
  let posts = 0, uploads = 0, polls = 0;
  let interruptRemaining = 4;
  const progress: number[] = [];
  const audit: Parameters<NonNullable<DocumentParseInput["audit"]>>[0][] = [];
  request.audit = event => { audit.push(event); };
  request.onProgress = async completed => { progress.push(completed); };
  const mock: typeof fetch = async (url, init) => {
    const address = String(url);
    const headers = new Headers(init?.headers);
    if (address.startsWith("https://mineru.net/api/")) assert.equal(headers.get("Authorization"), "Bearer private-token");
    else assert.equal(headers.has("Authorization"), false);
    if (address.endsWith("/file-urls/batch")) {
      posts++;
      assert.deepEqual(JSON.parse(String(init?.body)), { files: [{ name: "document.pdf", data_id: request.attachment.id, is_ocr: false }], model_version: "vlm", enable_formula: true, enable_table: true });
      return Response.json({ code: 0, data: { batch_id: "batch-1", file_urls: ["https://storage.example/upload?signature=private"] } });
    }
    if (address.includes("/upload?")) { uploads++; assert.equal(init?.method, "PUT"); assert.deepEqual(init?.body, Buffer.from(request.bytes)); return new Response(); }
    if (address.endsWith("/batch/batch-1")) {
      polls++;
      if (interruptRemaining > 0) { interruptRemaining--; throw new Error("network interruption"); }
      return Response.json({ code: 0, data: { extract_result: [{ data_id: request.attachment.id,
        state: polls === 5 ? "running" : "done", extract_progress: { extracted_pages: 1, total_pages: 2 }, full_zip_url: "https://storage.example/result.zip" }] } });
    }
    if (address.endsWith("result.zip")) return new Response(Buffer.from(zipBytes));
    throw new Error("Unexpected URL");
  };
  await assert.rejects(
    new OfficialMineruParser({ token: "private-token", fetch: mock, wait: async () => undefined }).parse(request),
    /network interruption/,
  );
  const parsed = await new OfficialMineruParser({ token: "private-token", fetch: mock, wait: async () => undefined }).parse(request);
  assert.equal(posts, 1); assert.equal(uploads, 1); assert.equal(polls, 6);
  assert.deepEqual(progress, [1]);
  assert.equal(parsed.parser.provider, "mineru-api");
  assert.equal(parsed.parser.engineVersion, undefined, "cloud model version must not be mislabeled 4.2.3");
  assert.match(researchContentText(parsed.blocks), /colspan="2"/);
  assert.doesNotMatch(JSON.stringify(parsed), /private-token|signature=|batch-1/);
  const checkpoint = JSON.parse(await readFile(join(workDirectory, "official-task.json"), "utf8"));
  assert.equal(checkpoint.batchId, "batch-1");
  assert.equal(checkpoint.uploadUrl, undefined);
  const starts = audit.filter(event => event.status === "started");
  const terminals = audit.filter(event => event.status !== "started");
  assert.equal(starts.length, 9); assert.equal(terminals.length, 9);
  assert.equal(new Set(starts.map(event => event.physicalRequestId)).size, 9);
  assert.deepEqual(terminals.map(event => event.physicalRequestId), starts.map(event => event.physicalRequestId));
  assert.equal(terminals.filter(event => event.status === "unknown").length, 4);
  assert.doesNotMatch(JSON.stringify(audit), /private-token|signature|batch-1|result\.zip/);
});

test("ambiguous official submission is not automatically duplicated, while definite auth rejection can be retried", async t => {
  const ambiguous = input(await temporary(t));
  let calls = 0;
  const parser = new OfficialMineruParser({ token: "token", fetch: async () => { calls++; throw new Error("connection lost"); } });
  await assert.rejects(parser.parse(ambiguous), /connection lost/);
  await assert.rejects(parser.parse(ambiguous), /尚未确认/);
  assert.equal(calls, 1);
  const rejected = input(await temporary(t));
  const auth = new OfficialMineruParser({ token: "token", fetch: async () => { calls++; return new Response(null, { status: 401 }); } });
  await assert.rejects(auth.parse(rejected), /认证失败/);
  await assert.rejects(auth.parse(rejected), /认证失败/);
  assert.equal(calls, 3);
});

test("official cancellation stops polling and local setup failures disclose no machine path", async t => {
  const request = input(await temporary(t));
  const controller = new AbortController();
  request.signal = controller.signal;
  let polls = 0;
  const parser = new OfficialMineruParser({ token: "token", fetch: async (url) => {
    if (String(url).endsWith("/file-urls/batch")) return Response.json({ code: 0, data: { batch_id: "cancel", file_urls: ["https://storage.example/upload"] } });
    if (String(url).endsWith("/upload")) return new Response();
    polls++; return Response.json({ code: 0, data: { extract_result: [{ state: "pending", data_id: request.attachment.id }] } });
  }, wait: async () => { controller.abort(); } });
  await assert.rejects(parser.parse(request), error => error instanceof Error && error.name === "AbortError");
  assert.equal(polls, 1);
  await assert.rejects(new LocalMineruParser({ python: join(request.workDirectory, "absent-python") }).parse({ ...request, signal: new AbortController().signal }), error => {
    assert.ok(error instanceof Error); assert.match(error.message, /本地环境不可用/); assert.ok(!error.message.includes(request.workDirectory)); return true;
  });
});

test("PDF page range parsing, formatting, and header validation handle ranges, CJK punctuation, and invalid inputs", () => {
  const ok = parsePdfPageRanges("1，4～5、8—15, 4", { totalPages: 15 });
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.deepEqual(ok.pages, [1, 4, 5, 8, 9, 10, 11, 12, 13, 14, 15]);
    assert.equal(ok.normalizedDisplay, "1, 4-5, 8-15");
    assert.equal(ok.normalizedWire, "1,4-5,8-15");
  }
  assert.equal(formatPdfPageRanges([15, 1, 5, 4, 8, 9, 10]), "1, 4-5, 8-10, 15");
  assert.equal(formatPdfPageRanges([1, 4, 5], { spaced: false }), "1,4-5");

  const empty = parsePdfPageRanges("   ", { totalPages: 10 });
  assert.equal(empty.ok, false);
  if (!empty.ok) assert.equal(empty.code, "empty");

  const outOfBounds = parsePdfPageRanges("1, 16", { totalPages: 15 });
  assert.equal(outOfBounds.ok, false);
  if (!outOfBounds.ok) {
    assert.equal(outOfBounds.code, "out_of_bounds");
    assert.deepEqual(outOfBounds.validPages, [1]);
  }

  const reversed = parsePdfPageRanges("10-5", { totalPages: 15 });
  assert.equal(reversed.ok, false);
  if (!reversed.ok) assert.equal(reversed.code, "reversed_range");

  const badHeader = () => parsePdfPageSelectionHeaders({
    mimeType: "application/pdf",
    sourcePagesHeader: "1,4-5",
    pageRangesHeader: "1,4-5",
  });
  assert.throws(badHeader, /cannot both be set/);

  assert.throws(() => parsePdfPageSelectionHeaders({
    mimeType: "text/plain",
    sourcePagesHeader: "1-2",
  }), /only supported for PDF/);

  const parsedHeader = parsePdfPageSelectionHeaders({
    mimeType: "application/pdf",
    sourcePagesHeader: "1,4-5",
    totalPagesHeader: "12",
  });
  assert.deepEqual(parsedHeader, {
    selectedPages: [1, 4, 5],
    pageRanges: "1,4-5",
    mode: "pre-trimmed",
    totalPages: 12,
  });
});

test("normalizeMineruResult and OfficialMineruParser preserve true original PDF page numbers across pre-trimmed and parser-filter modes", async t => {
  const twoPageRaw = {
    pages: [
      { page_idx: 0, blocks: [{ type: "text", content: "Page A" }] },
      { page_idx: 1, blocks: [{ type: "text", content: "Page B" }] },
    ],
  };
  const preTrimmed: ResearchPdfPageSelection = { selectedPages: [2, 8], pageRanges: "2,8", mode: "pre-trimmed", totalPages: 15 };
  const mappedTrimmed = normalizeMineruResult(twoPageRaw, "application/pdf", undefined, preTrimmed);
  assert.deepEqual(mappedTrimmed.map(b => b.anchor.kind === "pdf" ? b.anchor.pageNumber : -1), [2, 8]);

  const parserPreservedRaw = {
    pages: [
      { page_idx: 1, blocks: [{ type: "text", content: "Original 2" }] },
      { page_idx: 7, blocks: [{ type: "text", content: "Original 8" }] },
    ],
  };
  const parserFilter: ResearchPdfPageSelection = { selectedPages: [2, 8], pageRanges: "2,8", mode: "parser-filter", totalPages: 15 };
  const mappedFilterOriginal = normalizeMineruResult(parserPreservedRaw, "application/pdf", undefined, parserFilter);
  assert.deepEqual(mappedFilterOriginal.map(b => b.anchor.kind === "pdf" ? b.anchor.pageNumber : -1), [2, 8]);
  const mappedFilterSubset = normalizeMineruResult(twoPageRaw, "application/pdf", undefined, parserFilter);
  assert.deepEqual(mappedFilterSubset.map(b => b.anchor.kind === "pdf" ? b.anchor.pageNumber : -1), [2, 8]);

  const zip = new JSZip();
  zip.file("content_list.json", JSON.stringify([
    { type: "text", text: "Slice first", page_idx: 0 },
    { type: "text", text: "Slice second", page_idx: 1 },
  ]));
  const zipBytes = await zip.generateAsync({ type: "uint8array" });

  // parser-filter passes page_ranges to MinerU Official API
  const filterReq = input(await temporary(t));
  filterReq.attachment = { ...filterReq.attachment, pdfPages: parserFilter };
  let filterBatchBody: any;
  const filterParsed = await new OfficialMineruParser({
    token: "tok",
    wait: async () => undefined,
    fetch: async (url, init) => {
      const address = String(url);
      if (address.endsWith("/file-urls/batch")) {
        filterBatchBody = JSON.parse(String(init?.body));
        return Response.json({ code: 0, data: { batch_id: "b-filter", file_urls: ["https://storage.example/up"] } });
      }
      if (address.endsWith("/up")) return new Response();
      if (address.endsWith("/batch/b-filter")) {
        return Response.json({ code: 0, data: { extract_result: [{ data_id: filterReq.attachment.id, state: "done", full_zip_url: "https://storage.example/res.zip" }] } });
      }
      if (address.endsWith("res.zip")) return new Response(Buffer.from(zipBytes));
      throw new Error(`Unexpected URL ${address}`);
    },
  }).parse(filterReq);
  assert.equal(filterBatchBody.files[0].page_ranges, "2,8");
  assert.deepEqual(filterParsed.blocks.map(b => b.anchor.kind === "pdf" ? b.anchor.pageNumber : -1), [2, 8]);

  // pre-trimmed omits page_ranges (whole trimmed PDF is parsed) and still maps page numbers back to [2, 8]
  const trimmedReq = input(await temporary(t));
  trimmedReq.attachment = { ...trimmedReq.attachment, pdfPages: preTrimmed };
  let trimmedBatchBody: any;
  const trimmedParsed = await new OfficialMineruParser({
    token: "tok",
    wait: async () => undefined,
    fetch: async (url, init) => {
      const address = String(url);
      if (address.endsWith("/file-urls/batch")) {
        trimmedBatchBody = JSON.parse(String(init?.body));
        return Response.json({ code: 0, data: { batch_id: "b-trim", file_urls: ["https://storage.example/up"] } });
      }
      if (address.endsWith("/up")) return new Response();
      if (address.endsWith("/batch/b-trim")) {
        return Response.json({ code: 0, data: { extract_result: [{ data_id: trimmedReq.attachment.id, state: "done", full_zip_url: "https://storage.example/res.zip" }] } });
      }
      if (address.endsWith("res.zip")) return new Response(Buffer.from(zipBytes));
      throw new Error(`Unexpected URL ${address}`);
    },
  }).parse(trimmedReq);
  assert.equal(trimmedBatchBody.files[0].page_ranges, undefined);
  assert.deepEqual(trimmedParsed.blocks.map(b => b.anchor.kind === "pdf" ? b.anchor.pageNumber : -1), [2, 8]);
});

function buildPngHeader(width: number, height: number): Buffer {
  const buf = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

function buildGifHeader(width: number, height: number, version: "GIF87a" | "GIF89a" = "GIF89a"): Buffer {
  const buf = Buffer.alloc(13);
  buf.write(version, 0, "ascii");
  buf.writeUInt16LE(width, 6);
  buf.writeUInt16LE(height, 8);
  return buf;
}

function buildWebpVp8x(width: number, height: number): Buffer {
  const buf = Buffer.alloc(30);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(22, 4);
  buf.write("WEBP", 8, "ascii");
  buf.write("VP8X", 12, "ascii");
  buf.writeUInt32LE(10, 16);
  const w = width - 1;
  const h = height - 1;
  buf[24] = w & 0xff;
  buf[25] = (w >> 8) & 0xff;
  buf[26] = (w >> 16) & 0xff;
  buf[27] = h & 0xff;
  buf[28] = (h >> 8) & 0xff;
  buf[29] = (h >> 16) & 0xff;
  return buf;
}

function buildWebpVp8l(width: number, height: number): Buffer {
  const buf = Buffer.alloc(25);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(17, 4);
  buf.write("WEBP", 8, "ascii");
  buf.write("VP8L", 12, "ascii");
  buf.writeUInt32LE(5, 16);
  buf[20] = 0x2f;
  const bits = (((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14)) >>> 0;
  buf.writeUInt32LE(bits, 21);
  return buf;
}

function buildWebpVp8(width: number, height: number): Buffer {
  const buf = Buffer.alloc(30);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(22, 4);
  buf.write("WEBP", 8, "ascii");
  buf.write("VP8 ", 12, "ascii");
  buf.writeUInt32LE(10, 16);
  buf[20] = 0x00; // keyframe
  buf[23] = 0x9d;
  buf[24] = 0x01;
  buf[25] = 0x2a;
  buf.writeUInt16LE(width & 0x3fff, 26);
  buf.writeUInt16LE(height & 0x3fff, 28);
  return buf;
}

function buildJpegHeader(
  width: number,
  height: number,
  options: { sofMarker?: 0xc0 | 0xc1 | 0xc2; orientation?: number; endian?: "II" | "MM" } = {},
): Buffer {
  const chunks: Buffer[] = [Buffer.from([0xff, 0xd8])];
  if (options.orientation !== undefined) {
    const endian = options.endian ?? "II";
    const le = endian === "II";
    const tiff = Buffer.alloc(26);
    tiff.write(endian, 0, "ascii");
    if (le) {
      tiff.writeUInt16LE(42, 2);
      tiff.writeUInt32LE(8, 4);
      tiff.writeUInt16LE(1, 8);
      tiff.writeUInt16LE(0x0112, 10);
      tiff.writeUInt16LE(3, 12);
      tiff.writeUInt32LE(1, 14);
      tiff.writeUInt16LE(options.orientation, 18);
    } else {
      tiff.writeUInt16BE(42, 2);
      tiff.writeUInt32BE(8, 4);
      tiff.writeUInt16BE(1, 8);
      tiff.writeUInt16BE(0x0112, 10);
      tiff.writeUInt16BE(3, 12);
      tiff.writeUInt32BE(1, 14);
      tiff.writeUInt16BE(options.orientation, 18);
    }
    const exifHeader = Buffer.from([0x45, 0x78, 0x69, 0x66, 0x00, 0x00]);
    const app1Len = 2 + exifHeader.length + tiff.length;
    const app1 = Buffer.alloc(2 + app1Len);
    app1[0] = 0xff;
    app1[1] = 0xe1;
    app1.writeUInt16BE(app1Len, 2);
    exifHeader.copy(app1, 4);
    tiff.copy(app1, 4 + exifHeader.length);
    chunks.push(app1);
  }
  const sof = Buffer.alloc(13);
  sof[0] = 0xff;
  sof[1] = options.sofMarker ?? 0xc0;
  sof.writeUInt16BE(11, 2);
  sof[4] = 8;
  sof.writeUInt16BE(height, 5);
  sof.writeUInt16BE(width, 7);
  sof[9] = 1;
  chunks.push(sof, Buffer.from([0xff, 0xd9]));
  return Buffer.concat(chunks);
}

test("documentImageDimensions extracts natural dimensions for PNG, JPEG (including EXIF rotation), GIF, and WebP and degrades safely on malformed headers", async t => {
  assert.deepEqual(documentImageDimensions(png), { width: 1, height: 1 });
  assert.deepEqual(documentImageDimensions(buildPngHeader(640, 480)), { width: 640, height: 480 });
  assert.deepEqual(documentImageDimensions(buildGifHeader(320, 240, "GIF89a")), { width: 320, height: 240 });
  assert.deepEqual(documentImageDimensions(buildGifHeader(120, 90, "GIF87a")), { width: 120, height: 90 });
  assert.deepEqual(documentImageDimensions(buildWebpVp8x(1024, 768)), { width: 1024, height: 768 });
  assert.deepEqual(documentImageDimensions(buildWebpVp8l(500, 300)), { width: 500, height: 300 });
  assert.deepEqual(documentImageDimensions(buildWebpVp8(800, 600)), { width: 800, height: 600 });
  assert.deepEqual(documentImageDimensions(buildJpegHeader(800, 600)), { width: 800, height: 600 });
  assert.deepEqual(documentImageDimensions(buildJpegHeader(1200, 900, { sofMarker: 0xc2 })), { width: 1200, height: 900 });
  assert.deepEqual(documentImageDimensions(buildJpegHeader(800, 600, { orientation: 1, endian: "II" })), { width: 800, height: 600 });
  assert.deepEqual(documentImageDimensions(buildJpegHeader(800, 600, { orientation: 6, endian: "II" })), { width: 600, height: 800 });
  assert.deepEqual(documentImageDimensions(buildJpegHeader(800, 600, { orientation: 8, endian: "MM" })), { width: 600, height: 800 });

  // Truncated / malformed headers never throw and return undefined.
  const truncatedJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
  assert.equal(documentImageDimensions(Buffer.alloc(0)), undefined);
  assert.equal(documentImageDimensions(Buffer.from("not-an-image")), undefined);
  assert.equal(documentImageDimensions(buildPngHeader(640, 480).subarray(0, 20)), undefined);
  assert.equal(documentImageDimensions(truncatedJpeg), undefined);

  // normalizeMineruDocument populates asset & block image dimensions, and malformed image bytes do not abort import.
  const rotatedJpeg = buildJpegHeader(800, 600, { orientation: 6, endian: "II" });
  const parsed = await normalizeMineruDocument(illustrated, "application/pdf", async () => rotatedJpeg);
  assert.equal(parsed.assets?.[0]?.width, 600);
  assert.equal(parsed.assets?.[0]?.height, 800);
  assert.equal(parsed.blocks[2]?.images?.[0]?.width, 600);
  assert.equal(parsed.blocks[2]?.images?.[0]?.height, 800);
  assert.equal(parsed.blocks[5]?.images?.[0]?.width, 600);
  assert.equal(parsed.blocks[5]?.images?.[0]?.height, 800);

  // ResearchImportService persists block image dimensions even when a parser omits asset.width/height,
  // and gracefully completes when a valid-magic image has truncated dimension headers.
  let store: SqliteStore;
  const root = await temporary(t, () => store?.close());
  store = new SqliteStore(join(root, "dimensions.sqlite"));
  await store.init();
  const research = new ResearchSessionService(store, { autoRunTasks: false });
  const session = await research.createSession(undefined, randomUUID());
  const customResourceId = randomUUID();
  const brokenResourceId = randomUUID();
  const webpBytes = buildWebpVp8l(640, 360);
  const imports = new ResearchImportService(store, join(root, "objects"), {
    autoRunTasks: false,
    documentParser: {
      async parse() {
        return {
          blocks: [
            {
              id: "img-block-ok",
              ordinal: 0,
              text: "[图片]",
              format: "markdown",
              structureKind: "image",
              anchor: { kind: "pdf", pageNumber: 1, exact: "[图片]" },
              images: [{ resourceId: customResourceId }],
            },
            {
              id: "img-block-truncated",
              ordinal: 1,
              text: "[图片]",
              format: "markdown",
              structureKind: "image",
              anchor: { kind: "pdf", pageNumber: 1, exact: "[图片]" },
              images: [{ resourceId: brokenResourceId }],
            },
          ],
          assets: [
            { id: customResourceId, bytes: webpBytes, mimeType: "image/webp", checksum: "unused" },
            { id: brokenResourceId, bytes: truncatedJpeg, mimeType: "image/jpeg", checksum: "unused" },
          ],
          parser: { provider: "mineru-local", adapterVersion: 2 },
        };
      },
    },
  });
  const accepted = await imports.createImport(session.id, "dims.pdf", "application/pdf", Buffer.from("%PDF-test"), randomUUID());
  await imports.processTask(accepted.task.id);
  const snapshotId = store.getResearchAttachment(accepted.attachment.id)!.contentSnapshotId!;
  const snapshot = store.getResearchContentSnapshot(snapshotId)!;
  assert.deepEqual(snapshot.blocks[0]?.images?.[0], { resourceId: customResourceId, width: 640, height: 360 });
  assert.deepEqual(snapshot.blocks[1]?.images?.[0], { resourceId: brokenResourceId });
  assert.deepEqual(Object.keys(snapshot.resources![0]!).sort(), ["checksum", "id", "mimeType", "size"]);
  await imports.shutdown();
  await research.shutdown();
});

test("official API retries transient 5xx, 429, network, and request-timeout poll failures with exponential backoff while guarding batch submission and total poll deadline", async (t) => {
  const zip = new JSZip();
  zip.file("output/paper_content_list.json", JSON.stringify([{ type: "text", text: "Recovered after poll retry.", page_idx: 0 }]));
  const zipBytes = await zip.generateAsync({ type: "uint8array" });

  // 1. Consecutive 502 + 429 + network failure within retry limit (<= 3) recovers with exponential backoff.
  const workDirRecover = await temporary(t);
  const delays: number[] = [];
  let polls = 0;
  const recoveringParser = new OfficialMineruParser({
    token: "private-token",
    wait: async (_signal, delayMs = 0) => { delays.push(delayMs); },
    fetch: async (url) => {
      const address = String(url);
      if (address.endsWith("/file-urls/batch")) {
        return Response.json({ code: 0, data: { batch_id: "batch-retry", file_urls: ["https://storage.example/upload?sig=1"] } });
      }
      if (address.includes("/upload?")) return new Response();
      if (address.endsWith("/batch/batch-retry")) {
        polls += 1;
        if (polls === 1) return new Response(null, { status: 502 });
        if (polls === 2) return new Response(null, { status: 429 });
        if (polls === 3) throw new Error("socket hang up");
        return Response.json({
          code: 0,
          data: { extract_result: [{ state: "done", full_zip_url: "https://storage.example/result.zip" }] },
        });
      }
      if (address.endsWith("result.zip")) return new Response(Buffer.from(zipBytes));
      throw new Error(`Unexpected URL ${address}`);
    },
  });
  const recovered = await recoveringParser.parse(input(workDirRecover));
  assert.equal(polls, 4);
  assert.deepEqual(delays, [1_000, 2_000, 4_000]);
  assert.match(researchContentText(recovered.blocks), /Recovered after poll retry/);

  // 2. Non-transient 401 during polling fails immediately without retrying; POST /file-urls/batch never retries on 503.
  const workDirAuth = await temporary(t);
  let authPolls = 0;
  const authParser = new OfficialMineruParser({
    token: "private-token",
    wait: async () => { throw new Error("should not wait on 401"); },
    fetch: async (url) => {
      const address = String(url);
      if (address.endsWith("/file-urls/batch")) {
        return Response.json({ code: 0, data: { batch_id: "batch-auth", file_urls: ["https://storage.example/upload?sig=2"] } });
      }
      if (address.includes("/upload?")) return new Response();
      authPolls += 1;
      return new Response(null, { status: 401 });
    },
  });
  await assert.rejects(authParser.parse(input(workDirAuth)), (err) => err instanceof DocumentParseError && /认证失败/.test(err.message));
  assert.equal(authPolls, 1);

  const workDirBatch503 = await temporary(t);
  let submitAttempts = 0;
  const submitParser = new OfficialMineruParser({
    token: "private-token",
    wait: async () => { throw new Error("must not retry ambiguous batch submission"); },
    fetch: async () => {
      submitAttempts += 1;
      return new Response(null, { status: 503 });
    },
  });
  await assert.rejects(submitParser.parse(input(workDirBatch503)), (err) => err instanceof DocumentParseError && /HTTP 503/.test(err.message));
  assert.equal(submitAttempts, 1);

  // 3. Per-request timeout aborts hung poll request and exhausts retries with DocumentParseError.
  const workDirReqTimeout = await temporary(t);
  let hungPolls = 0;
  const hungParser = new OfficialMineruParser({
    token: "private-token",
    requestTimeoutMs: 25,
    maxPollTransientRetries: 1,
    wait: async () => undefined,
    fetch: async (url, init) => {
      const address = String(url);
      if (address.endsWith("/file-urls/batch")) {
        return Response.json({ code: 0, data: { batch_id: "batch-timeout", file_urls: ["https://storage.example/upload?sig=3"] } });
      }
      if (address.includes("/upload?")) return new Response();
      hungPolls += 1;
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new Error("aborted")), { once: true });
      });
    },
  });
  await assert.rejects(hungParser.parse(input(workDirReqTimeout)), (err) => err instanceof DocumentParseError && /请求超时/.test(err.message));
  assert.equal(hungPolls, 2);

  // 4. Total poll deadline rejects when pending exceeds pollTimeoutMs.
  const workDirPollDeadline = await temporary(t);
  const deadlineParser = new OfficialMineruParser({
    token: "private-token",
    pollTimeoutMs: 30,
    fetch: async (url) => {
      const address = String(url);
      if (address.endsWith("/file-urls/batch")) {
        return Response.json({ code: 0, data: { batch_id: "batch-deadline", file_urls: ["https://storage.example/upload?sig=4"] } });
      }
      if (address.includes("/upload?")) return new Response();
      return Response.json({ code: 0, data: { extract_result: [{ state: "running" }] } });
    },
  });
  await assert.rejects(deadlineParser.parse(input(workDirPollDeadline)), (err) => err instanceof DocumentParseError && /轮询超时/.test(err.message));
});

test("LocalMineruParser terminates hanging subprocess on timeout and throws DocumentParseError", async (t) => {
  const workDir = await temporary(t);
  const scriptPath = join(workDir, "hang.mjs");
  await writeFile(scriptPath, 'setInterval(() => {}, 1000);\n', "utf8");
  const parser = new LocalMineruParser({
    python: process.execPath,
    scriptPath,
    timeoutMs: 80,
    forceKillGraceMs: 40,
  });
  const startedAt = Date.now();
  await assert.rejects(
    parser.parse(input(workDir)),
    (err) => err instanceof DocumentParseError && /超时/.test(err.message),
  );
  assert.ok(Date.now() - startedAt < 5_000, "timeout must terminate hanging local parser promptly");
});
