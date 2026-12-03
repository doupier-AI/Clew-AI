// Integration smoke only: import -> persisted snapshot -> selection -> model input.
// No model quality scoring and no calls to an answer model.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { SqliteStore, ResearchSessionService, ResearchImportService, ResearchSelectionService } from "../apps/api/dist/index.js";
import { researchContentText } from "../packages/capture-contracts/dist/index.js";

const files = process.argv.slice(2);
if (!files.length) throw new Error("Usage: node scripts/probe-mineru-import.mjs file.pdf [file.docx]");
const temporary = await mkdtemp(join(tmpdir(), "clew-mineru-smoke-"));
const store = new SqliteStore(join(temporary, "content.sqlite"));
await store.init();
const reports = [];
const output = resolve("logs/mineru-integration");
await mkdir(output, { recursive: true });
try {
  let messages;
  const research = new ResearchSessionService(store, { autoRunTasks: false, provider: {
    provider: "integration-stub", model: "integration-stub", async *generate() { throw new Error("Legacy path"); },
    async *streamDirectChat(input) { messages = input.messages; yield "integration complete"; },
  } });
  const imports = new ResearchImportService(store, join(temporary, "objects"), { autoRunTasks: false });
  const selections = new ResearchSelectionService(store);
  const session = await research.createSession(undefined, randomUUID());
  for (const file of files) {
    const start = Date.now();
    const mimeType = file.toLowerCase().endsWith(".pdf") ? "application/pdf" : "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
    const accepted = await imports.createImport(session.id, basename(file), mimeType, await readFile(file), randomUUID());
    await imports.processTask(accepted.task.id);
    const task = store.getResearchImportTask(accepted.task.id);
    assert.equal(task.status, "completed", JSON.stringify(task.error));
    const snapshot = store.getResearchContentSnapshot(store.getResearchAttachment(accepted.attachment.id).contentSnapshotId);
    const block = snapshot.blocks.find(block => block.text.trim());
    const { selection } = await selections.createSelection(session.id, { anchor: {
      kind: "snapshot", contentSnapshotId: snapshot.id, blockId: block.id, startOffset: 0, endOffset: block.text.length, exact: block.text,
      location: { contentId: block.id, bodyVersionId: snapshot.id, exact: block.text, sourceRange: { startOffset: 0, endOffset: block.text.length } },
    } }, randomUUID());
    assert.equal(selection.status, "active");
    const turn = await research.submitMessageToNode(session.id, "概括这份材料", randomUUID(), { contentSnapshotIds: [snapshot.id], webSearchMode: "off" });
    await research.processTask(turn.task.id);
    assert.equal(store.getResearchTask(turn.task.id).status, "completed");
    const payload = JSON.parse(messages.at(-1).content);
    assert.equal(payload.materials.at(-1).content.text, researchContentText(snapshot.blocks));
    await writeFile(join(output, `${basename(file)}.snapshot.json`), JSON.stringify(snapshot, null, 2));
    const report = { file: basename(file), status: task.status, parser: snapshot.parser, blocks: snapshot.blocks.length,
      tableCells: snapshot.blocks.filter(block => block.tableCell).length, selection: selection.status,
      modelInputPreserved: true, elapsedMs: Date.now() - start };
    reports.push(report);
    console.log(JSON.stringify(report));
  }
  await writeFile(join(output, "result.json"), JSON.stringify(reports, null, 2));
} finally { store.close(); await rm(temporary, { recursive: true, force: true }); }
