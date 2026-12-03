import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DocumentReadingService, documentTranslationRelevantGlossary, MemoryStore, SqliteStore, ResearchImportService, ResearchSessionService, normalizeMineruResult, type DocumentReadingProvider } from "@clew/api";
import { ModelGateway, DeepSeekProvider, DEFAULT_PROVIDER_REGISTRY, type ModelCallEvent, type ModelProvider, type ModelProviderStreamDone } from "@clew/model-gateway";
import { TranslationLengthError, joinTranslatedUnits, translationUnits, splitTranslationBatch, protectTranslationItem, restoreTranslationItem } from "../apps/api/dist/document-translation.js";

async function setup(t: test.TestContext, translateBatch: NonNullable<DocumentReadingProvider["translateBatch"]>, content = "# A\n\nAlpha 12 kg\n\nBeta 34 kg\n\n# B\n\nGamma 56 kg") {
  const root = await mkdtemp(join(tmpdir(), "clew-batch-")), store = new MemoryStore(); await store.init();
  const research = new ResearchSessionService(store, { autoRunTasks: false });
  const imports = new ResearchImportService(store, root, { autoRunTasks: false });
  const documents = new DocumentReadingService(store, research, imports, { autoRunTasks: false, autoRunSubmittedTasks: false,
    provider: { translateBatch, translate: async () => { throw new Error("v3 must not run"); }, extractMarkers: async () => "{}" } });
  t.after(async () => { await documents.shutdown(); await imports.shutdown(); await research.shutdown(); store.close(); await rm(root, { recursive: true, force: true }); });
  const view = await documents.create({ fileName: "batch.md", mimeType: "text/markdown", bytes: Buffer.from(content), translationMode: "zh-CN", idempotencyKey: randomUUID() });
  await imports.processTask(view.document.importTaskId);
  const source = store.getResearchContentSnapshot(store.getResearchAttachment(view.document.attachmentId)!.contentSnapshotId!)!;
  await documents.handleImportCompleted(source);
  return { store, imports, documents, source, id: view.document.id };
}
async function terminal(h: Awaited<ReturnType<typeof setup>>) {
  for (let i = 0; i < 300; i++) {
    const task = h.store.getLatestResearchDocumentTranslationTask(h.id)!;
    if (!["queued", "running"].includes(task.status)) return task;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error("Translation never settled");
}

test("batch translation accepts reordered IDs, saves valid items, and automatically corrects only invalid items", async t => {
  const sent: string[][] = [], attempts: number[] = []; let partial = true;
  const h = await setup(t, async input => {
    const pending = input.items.filter(item => !item.readOnly); sent.push(pending.map(item => item.id)); attempts.push(input.retryCount);
    if (partial) { partial = false; return { output: { items: [{ id: pending[0].id, text: `译 ${pending[0].text}` },
      { id: pending[1].id, text: "missing number" }, { id: pending[2].id, text: pending[2].text }, { id: pending[2].id, text: "duplicate" }] } }; }
    return { output: { items: pending.reverse().map(item => ({ id: item.id, text: `译 ${item.text}` })) } };
  });
  await h.documents.resumeTasks(); const done = await terminal(h);
  assert.equal(done.status, "completed");
  assert.equal(sent[1].includes(h.source.blocks[0].id), false);
  assert.deepEqual(attempts, [0, 1, 0], "Only the repeated batch is charged as a retry; the next section is a first attempt");
  const translated = h.store.getResearchContentSnapshot(done.targetSnapshotId!)!;
  assert.deepEqual(translated.blocks.map(block => block.id), h.source.blocks.map(block => block.id));
  assert.deepEqual(translated.blocks.map(block => block.text), h.source.blocks.map(block => `译 ${block.text}`));
});

test("batch numeric validation rejects a missing repeated value without rejecting a translated month", async t => {
  let incomplete = true;
  const h = await setup(t, async input => {
    assert.equal(input.promptVersion, "document-translation-zh-v4.2");
    assert.deepEqual(input.items[0].requiredExactLiterals, input.retryCount === 0 ? undefined : ["12", "12", "2", "2023"]);
    return { output: { items: input.items.filter(item => !item.readOnly).map(item => ({ id: item.id,
      text: incomplete ? "甲 12 千克，乙同重，2023 年 8 月 2 日。" : "甲 12 千克，乙 12 千克，2023 年 8 月 2 日。" })) } };
  }, "A 12 kg and B 12 kg, 2 Aug 2023.");
  const queued = h.store.getLatestResearchDocumentTranslationTask(h.id)!;
  await h.store.saveResearchDocumentTranslationTask({ ...queued, promptVersion: "document-translation-zh-v4.2" });
  await h.documents.resumeTasks();
  const failed = await terminal(h); assert.equal(failed.status, "failed"); assert.equal(failed.completedBlockIds.length, 0);
  assert.equal(failed.error?.code, "validation_failed");
  assert.deepEqual(failed.validationIssues?.map(issue => issue.reason), ["number_changed"]);
  incomplete = false; await h.documents.retryTranslation(failed.id);
  assert.equal((await terminal(h)).status, "completed");
});

test("literal references preserve exact formulas, repeated numbers, code and images and reject foreign or duplicate references", () => {
  const raw = { id: "a", kind: "paragraph" as const, text: "A 12, B 12; $d _ { k } ,$ and `x[1]` ![图片](clew-resource/a). Literal ⟦keep:0:0⟧" };
  const protectedItem = protectTranslationItem(raw, 0);
  assert.equal(restoreTranslationItem(protectedItem, `译 ${protectedItem.text}`), `译 ${raw.text}`);
  assert.equal(protectedItem.preservedLiterals?.filter(item => item.source === "12").length, 2);
  assert.ok(protectedItem.preservedLiterals?.some(item => item.source === "$d _ { k } ,$"));
  const token = protectedItem.preservedLiterals![0].token;
  assert.throws(() => restoreTranslationItem(protectedItem, protectedItem.text.replace(token, "12")), /protected_literal_changed/);
  assert.throws(() => restoreTranslationItem(protectedItem, protectedItem.text + token), /protected_literal_changed/);
  assert.throws(() => restoreTranslationItem(protectedItem, protectedItem.text.replace(token, "⟦keep:9:0⟧")), /protected_literal_changed/);
});

test("unchanged invalid output stops with specific diagnostics; manual continuation never retranslates saved items", async t => {
  let heal = false; const calls: string[][] = [];
  const h = await setup(t, async input => {
    const items = input.items.filter(item => !item.readOnly); calls.push(items.map(item => item.id));
    if (!heal) return { output: { items: calls.length === 1 ? [{ id: items[0].id, text: "译文" }] : items.flatMap(item => [
      { id: item.id, text: item.text }, { id: item.id, text: item.text },
    ]) } };
    return { output: { items: items.map(item => ({ id: item.id, text: `译 ${item.text}` })) } };
  }, "Heading\n\nAlpha 12\n\nBeta 34");
  await h.documents.resumeTasks(); const failed = await terminal(h);
  assert.equal(failed.status, "failed"); assert.equal(calls.length, 2);
  assert.equal(failed.error?.code, "validation_failed"); assert.match(failed.error!.message, /重复位置/);
  assert.deepEqual(failed.validationIssues?.map(issue => issue.reason), ["duplicate_id", "duplicate_id"]);
  assert.equal(failed.completedBlockIds.length, 1);
  assert.equal(h.documents.getView(h.id).currentContent?.id, h.source.id);
  heal = true; await h.documents.retryTranslation(failed.id);
  assert.equal((await terminal(h)).status, "completed");
  assert.ok(calls.slice(1).every(ids => !ids.includes(failed.completedBlockIds[0])));
});

test("a first response with no valid items gets correction context and can recover without manual retry", async t => {
  let calls = 0;
  const h = await setup(t, async input => {
    calls++;
    if (calls === 1) return { output: { items: [] } };
    assert.ok(input.items.every(item => item.correction === "missing_item"));
    return { output: { items: input.items.map(item => ({ id: item.id, text: `译 ${item.text}` })) } };
  }, "Alpha 12 kg");
  await h.documents.resumeTasks(); assert.equal((await terminal(h)).status, "completed");
  assert.equal(calls, 2);
});

test("network failure is reported separately and does not trigger speculative paid retries", async t => {
  let calls = 0;
  const h = await setup(t, async () => { calls++; throw Object.assign(new Error("private provider response"), { status: 429 }); });
  await h.documents.resumeTasks(); const failed = await terminal(h);
  assert.equal(calls, 1); assert.equal(failed.error?.code, "provider_error");
  assert.match(failed.error!.message, /HTTP 429/); assert.doesNotMatch(failed.error!.message, /private provider response/);
});

test("explicit continuation upgrades the method, freezes the original connection and reuses confirmed work idempotently", async t => {
  const sent: Array<{ version: string; ids: string[] }> = [];
  const h = await setup(t, async input => {
    const items = input.items.filter(item => !item.readOnly);
    sent.push({ version: input.promptVersion, ids: items.map(item => item.id) });
    return { output: { items: items.map(item => ({ id: item.id,
      text: input.promptVersion === "document-translation-zh-v4.2" && /12/.test(item.text) ? "改写了数字" : `译 ${item.text}` })) } };
  }, "Heading\n\nAlpha 12 kg");
  const queued = h.store.getLatestResearchDocumentTranslationTask(h.id)!;
  await h.store.saveResearchDocumentTranslationTask({ ...queued, promptVersion: "document-translation-zh-v4.2" });
  await h.documents.resumeTasks(); const failed = await terminal(h);
  assert.equal(failed.status, "failed"); assert.equal(failed.completedBlockIds.length, 1);
  assert.equal(h.documents.getView(h.id).canContinueTranslationWithLatestMethod, true);
  await assert.rejects(h.documents.startTranslation(h.id, { continueFromTaskId: "another-document-task", idempotencyKey: "foreign" }));
  const [first, duplicate] = await Promise.all([1, 2].map(() => h.documents.startTranslation(h.id, { continueFromTaskId: failed.id, idempotencyKey: "continue" })));
  assert.equal(first.id, duplicate.id); assert.equal(first.generation, failed.generation + 1);
  assert.equal(first.continuedFromTaskId, failed.id); assert.deepEqual(first.model, failed.model);
  assert.deepEqual(first.translatedBlocks, failed.translatedBlocks); assert.deepEqual(first.completedBlockIds, failed.completedBlockIds);
  assert.equal(first.promptVersion, "document-translation-zh-v4.3");
  assert.equal((await h.documents.startTranslation(h.id, { continueFromTaskId: failed.id, idempotencyKey: "second-click" })).id, first.id);
  await assert.rejects(h.documents.retryTranslation(failed.id), /superseded/);
  await h.documents.resumeTasks(); const done = await terminal(h);
  assert.equal(done.status, "completed"); assert.equal(done.id, first.id);
  assert.equal(h.store.getResearchDocumentTranslationTask(failed.id)?.promptVersion, "document-translation-zh-v4.2");
  assert.ok(sent.filter(call => call.version === "document-translation-zh-v4.3").every(call => !call.ids.includes(failed.completedBlockIds[0])));
  assert.equal(h.documents.getView(h.id).canContinueTranslationWithLatestMethod, false);
});

test("only confirmed length errors split pending source boundaries and duplicate submissions do not start a generation", async t => {
  let first = true; const calls: number[] = [], attempts: number[] = [];
  const h = await setup(t, async input => {
    const pending = input.items.filter(item => !item.readOnly); calls.push(pending.length); attempts.push(input.retryCount);
    if (first) { first = false; throw new TranslationLengthError("length"); }
    return { output: { items: pending.map(item => ({ id: item.id, text: `译 ${item.text}` })) } };
  }, "one\n\ntwo\n\nthree\n\nfour");
  const original = h.store.getLatestResearchDocumentTranslationTask(h.id)!;
  const duplicate = await h.documents.startTranslation(h.id, { idempotencyKey: "another-http-request" });
  assert.equal(duplicate.id, original.id);
  const [a, b] = await Promise.all([1, 2].map(() => h.documents.startTranslation(h.id, { idempotencyKey: "explicit-retranslation", retranslate: true })));
  assert.equal(a.id, b.id); assert.equal(a.generation, original.generation + 1);
  assert.equal((await h.documents.startTranslation(h.id, { idempotencyKey: "another-http-request", retranslate: true })).id, original.id);
  await h.documents.resumeTasks(); assert.equal((await terminal(h)).status, "completed");
  assert.deepEqual(calls, [4, 2, 2]);
  assert.deepEqual(attempts, [0, 1, 1]);
  assert.equal(h.store.getLatestResearchDocumentTranslationTask(h.id)?.batches?.length, 2);
});

test("cancellation rejects a late complete batch without publishing or destroying the original", async t => {
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const wait = new Promise<void>(resolve => { release = resolve; });
  const h = await setup(t, async input => { entered(); await wait; return { output: { items: input.items.map(item => ({ id: item.id, text: item.text })) } }; });
  await h.documents.resumeTasks(); await started;
  await h.documents.cancelTranslation(h.store.getLatestResearchDocumentTranslationTask(h.id)!.id); release(); await h.documents.shutdown();
  assert.equal(h.store.getLatestResearchDocumentTranslationTask(h.id)?.status, "cancelled");
  assert.equal(h.documents.getView(h.id).currentContent?.id, h.source.id);
});

test("Flash translation uses the published output capacity, frozen thinking off, and no chat deadline", async () => {
  let body: Record<string, any> | undefined; const events: ModelCallEvent[] = [];
  const provider = new DeepSeekProvider({ definition: DEFAULT_PROVIDER_REGISTRY.get("deepseek"), apiKey: () => "test", fetchImpl: async (_url, init) => {
    body = JSON.parse(String(init?.body));
    return new Response('data: {"model":"deepseek-flash","choices":[{"delta":{"content":"{\\"items\\":[]}"},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":5}}\n\ndata: [DONE]\n\n', { headers: { "Content-Type": "text/event-stream" } });
  } });
  const gateway = new ModelGateway(provider, { model: "deepseek-flash", onCall: event => { events.push(event); } });
  const result = await gateway.runTranslationPrompt({ system: "Return JSON", user: "all paragraphs" }, { signal: new AbortController().signal, context: { purpose: "document_translation" } });
  assert.equal(result.content, '{"items":[]}'); assert.equal(body?.max_tokens, 393216); assert.deepEqual(body?.thinking, { type: "disabled" });
  assert.equal(events[0].appliedBudget, undefined); assert.equal(events[0].physicalRequestIds?.length, 1);
  assert.equal(DEFAULT_PROVIDER_REGISTRY.get("deepseek").apiMode, "openai_chat_completions");
});

test("unparseable JSON commits nothing and a resumed task keeps its frozen prompt and confirmed blocks", async t => {
  let invalid = true; const versions: string[] = [], sent: string[][] = [];
  const h = await setup(t, async input => {
    versions.push(input.promptVersion!); sent.push(input.items.filter(item => !item.readOnly).map(item => item.id));
    if (invalid) return { output: 'broken {"items":[' };
    return { output: { items: input.items.filter(item => !item.readOnly).map(item => ({ id: item.id, text: `译 ${item.text}` })) } };
  });
  await h.documents.resumeTasks(); const failed = await terminal(h);
  assert.equal(failed.status, "failed"); assert.equal(failed.completedBlockIds.length, 0);
  // Simulate process loss after a block commit, without publishing a partial snapshot.
  const block = h.source.blocks[0];
  await h.store.saveResearchDocumentTranslationTask({ ...failed, status: "running", promptVersion: "document-translation-zh-v4", completedBlockIds: [block.id], translatedBlocks: [{ ...block, text: `译 ${block.text}` }] });
  await h.documents.resumeTasks();
  const recovered = h.store.getLatestResearchDocumentTranslationTask(h.id)!;
  assert.equal(recovered.error?.code, "service_restarted"); invalid = false;
  await h.documents.retryTranslation(recovered.id); const done = await terminal(h);
  assert.equal(done.status, "completed"); assert.equal(versions.at(-1), "document-translation-zh-v4");
  assert.ok(sent.slice(1).every(ids => !ids.includes(block.id)));
});

test("superseded results cannot replace a newer translation or its source references", async t => {
  let entered!: () => void, release!: () => void; let first = true;
  const started = new Promise<void>(resolve => { entered = resolve; }), wait = new Promise<void>(resolve => { release = resolve; });
  const h = await setup(t, async input => {
    const old = first; first = false;
    if (old) { entered(); await wait; }
    return { output: { items: input.items.filter(item => !item.readOnly).map(item => ({ id: item.id, text: `${old ? "旧" : "新"} ${item.text}` })) } };
  }, "Alpha\n\nBeta");
  await h.documents.resumeTasks(); await started;
  const old = h.store.getLatestResearchDocumentTranslationTask(h.id)!;
  const next = await h.documents.startTranslation(h.id, { retranslate: true, idempotencyKey: "new-generation" });
  await h.documents.resumeTasks(); assert.equal((await terminal(h)).id, next.id);
  release(); await h.documents.shutdown();
  assert.equal(h.documents.getView(h.id).currentContent?.documentVersion?.generation, next.generation);
  assert.ok(h.documents.getView(h.id).currentContent?.blocks.every(block => block.text.startsWith("新")));
  assert.ok(h.store.getResearchContentSnapshot(h.source.id));
  assert.notEqual(h.store.getResearchDocumentTranslationTask(old.id)?.status, "completed");
});

test("page-broken clauses stay in the same batch, preserve every source character, and do not split formulas", () => {
  const block: any = { id: "body", ordinal: 0, structureKind: "paragraph", source: { nativeRef: "/page/1" }, text: "As shown in Table 1, A is faster than B when the sequence", anchor: { kind: "pdf", pageNumber: 1, exact: "" } };
  const units = translationUnits(block, 2);
  assert.deepEqual(units.map(unit => unit.text), ["As shown in Table 1, ", "A is faster than B ", "when the sequence"]);
  assert.equal(units.map(unit => unit.text).join(""), block.text);
  assert.deepEqual(translationUnits(block, 1), [block]);
  const math = { ...block, text: "where $x, y$ are values, and $z$" };
  assert.ok(translationUnits(math, 2).some(unit => unit.text.includes("$x, y$")));
  assert.equal(translationUnits(math, 2).map(unit => unit.text).join(""), math.text);
});

test("splitting a large table repeats its headers only as context and preserves original cell identities", () => {
  const blocks = Array.from({ length: 6 }, (_, index) => ({ id: String(index), ordinal: index, text: `cell ${index}`, format: "text", tableCell: { tableId: "t", row: Math.floor(index / 2), column: index % 2, rowSpan: 1, colSpan: 1, header: index < 2 } })) as any;
  const parts = splitTranslationBatch({ id: "all", blockIds: blocks.map((b: any) => b.id), contextBlockIds: [] }, blocks, new Set(["2", "3", "4", "5"]));
  assert.deepEqual(parts.map(part => part.blockIds), [["2", "3"], ["4", "5"]]);
  assert.ok(parts.every(part => part.contextBlockIds.join() === "0,1"));
});

test("a partially translated source block survives a database restart without retranslating confirmed clauses", async t => {
  const root = await mkdtemp(join(tmpdir(), "clew-clauses-"));
  let store = new SqliteStore(join(root, "content.sqlite")); await store.init();
  let research = new ResearchSessionService(store, { autoRunTasks: false });
  let imports = new ResearchImportService(store, root, { autoRunTasks: false, documentParser: { async parse() {
    return { blocks: normalizeMineruResult([{ type: "text", text: "As shown in Table 1, A is faster than B when the sequence", page_idx: 0 }], "application/pdf"),
      parser: { provider: "mineru-local", adapterVersion: 3 } };
  } } });
  const calls: string[][] = [];
  let allowCompletion = false;
  const provider: DocumentReadingProvider = { translate: async () => { throw new Error("legacy protocol"); }, extractMarkers: async () => "{}",
    translateBatch: async input => {
      const items = input.items.filter(item => !item.readOnly); calls.push(items.map(item => item.id));
      return { output: { items: (allowCompletion ? items : calls.length === 1 ? items.slice(0, 1) : []).map(item => ({ id: item.id, text: `译 ${item.text}` })) } };
    } };
  const service = () => new DocumentReadingService(store, research, imports, { autoRunTasks: false, autoRunSubmittedTasks: false, provider });
  let documents = service();
  t.after(async () => { await documents.shutdown(); await imports.shutdown(); await research.shutdown(); store.close(); await rm(root, { recursive: true, force: true }); });
  const view = await documents.create({ fileName: "clauses.pdf", mimeType: "application/pdf", bytes: Buffer.from("%PDF-controlled"), translationMode: "zh-CN", idempotencyKey: randomUUID() });
  await imports.processTask(view.document.importTaskId);
  const source = store.getResearchContentSnapshot(store.getResearchAttachment(view.document.attachmentId)!.contentSnapshotId!)!;
  await documents.handleImportCompleted(source); await documents.resumeTasks();
  for (let i = 0; i < 300 && store.getLatestResearchDocumentTranslationTask(view.document.id)?.status !== "failed"; i++) await new Promise(resolve => setTimeout(resolve, 5));
  await documents.shutdown();
  const partial = store.getLatestResearchDocumentTranslationTask(view.document.id)!;
  assert.equal(partial.translatedItems?.length, 1); assert.equal(partial.completedBlockIds.length, 0);
  await imports.shutdown(); await research.shutdown(); store.close();
  store = new SqliteStore(join(root, "content.sqlite")); await store.init();
  research = new ResearchSessionService(store, { autoRunTasks: false });
  imports = new ResearchImportService(store, root, { autoRunTasks: false }); documents = service();
  allowCompletion = true;
  await documents.resumeTasks(); await documents.retryTranslation(partial.id);
  for (let i = 0; i < 300 && store.getLatestResearchDocumentTranslationTask(view.document.id)?.status !== "completed"; i++) await new Promise(resolve => setTimeout(resolve, 5));
  const done = store.getLatestResearchDocumentTranslationTask(view.document.id)!;
  assert.equal(done.status, "completed"); assert.equal(done.id, partial.id);
  assert.equal(calls.length, 3); assert.ok(calls.slice(1).every(ids => !ids.includes(partial.translatedItems![0].id)));
  const target = store.getResearchContentSnapshot(done.targetSnapshotId!)!;
  assert.equal(target.blocks[0].id, source.blocks[0].id);
  assert.equal(target.blocks[0].text, translationUnits(source.blocks[0], 2).map(unit => `译 ${unit.text}`.trim()).join(" "));
});

test("joinTranslatedUnits omits spaces across CJK text/punctuation boundaries while keeping ASCII spaces", () => {
  assert.equal(joinTranslatedUnits(["我们继续前进，", "结果更稳定。"]), "我们继续前进，结果更稳定。");
  assert.equal(joinTranslatedUnits(["第一句。", "第二句！"]), "第一句。第二句！");
  assert.equal(joinTranslatedUnits(["「中文", "引言」"]), "「中文引言」");
  assert.equal(joinTranslatedUnits(["Hello,", "world."]), "Hello, world.");
  assert.equal(joinTranslatedUnits(["译 A", "B 译"]), "译 A B 译");
  assert.equal(joinTranslatedUnits(["译 ,", "后"]), "译 , 后");
  assert.equal(joinTranslatedUnits(["译", "Alpha"]), "译 Alpha");
});

test("v4.3 length_limit enables continuation on updated route, preserves partial work, and forbids personal-to-platform fallback", async (t) => {
  const mkRoute = (connectionId: string, model: string, label: string) => ({
    model: {
      provider: "deepseek",
      model,
      label,
      connectionId,
      configurationSource: "injected_provider" as const,
      configurationVersion: 1,
      apiMode: "openai_chat_completions" as const,
      purpose: "translation" as const,
    },
  });

  // 1) Partial confirmed work + length_limit failure at v4.3 allows continuation on longer model from platform or personal->personal.
  const root1 = await mkdtemp(join(tmpdir(), "clew-length-cont-"));
  const store1 = new MemoryStore();
  await store1.init();
  const research1 = new ResearchSessionService(store1, {
    autoRunTasks: false,
    isPlatformConnection: (id) => id === "platform-conn",
  });
  const imports1 = new ResearchImportService(store1, root1, { autoRunTasks: false });
  let activeRoute = mkRoute("platform-conn", "short-model", "Short");
  let failOnSecondBatch = true;
  const translatedBatchModels: string[] = [];
  const documents1 = new DocumentReadingService(store1, research1, imports1, {
    autoRunTasks: false,
    autoRunSubmittedTasks: false,
    translationRoute: async () => activeRoute,
    provider: {
      translate: async () => { throw new Error("v3 must not run"); },
      extractMarkers: async () => "{}",
      translateBatch: async (input) => {
        translatedBatchModels.push(input.model.model);
        const pending = input.items.filter((item) => !item.readOnly);
        if (failOnSecondBatch && pending.some((item) => item.text.includes("Gamma"))) {
          throw new TranslationLengthError("output truncated");
        }
        return { output: { items: pending.map((item) => ({ id: item.id, text: `译 ${item.text}` })) } };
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

  const view1 = await documents1.create({
    fileName: "length-limit.md",
    mimeType: "text/markdown",
    bytes: Buffer.from("# A\n\nAlpha 12 kg\n\n# B\n\nGamma 56 kg"),
    translationMode: "zh-CN",
    idempotencyKey: randomUUID(),
  });
  await imports1.processTask(view1.document.importTaskId);
  const src1 = store1.getResearchContentSnapshot(store1.getResearchAttachment(view1.document.attachmentId)!.contentSnapshotId!)!;
  await documents1.handleImportCompleted(src1);
  await documents1.resumeTasks();
  for (let i = 0; i < 300 && store1.getLatestResearchDocumentTranslationTask(view1.document.id)?.status !== "failed"; i++) {
    await new Promise((r) => setTimeout(r, 5));
  }
  const failedPartial = store1.getLatestResearchDocumentTranslationTask(view1.document.id)!;
  assert.equal(failedPartial.status, "failed");
  assert.equal(failedPartial.error?.code, "length_limit");
  assert.ok(failedPartial.completedBlockIds.length >= 2);
  assert.equal(documents1.getView(view1.document.id).canContinueTranslationWithLatestMethod, true);

  failOnSecondBatch = false;
  activeRoute = mkRoute("personal-conn", "long-model", "Long Personal");
  const continued = await documents1.startTranslation(view1.document.id, {
    continueFromTaskId: failedPartial.id,
    idempotencyKey: randomUUID(),
  });
  assert.equal(continued.model.model, "long-model");
  assert.equal(continued.model.connectionId, "personal-conn");
  assert.deepEqual(continued.completedBlockIds, failedPartial.completedBlockIds);
  await documents1.resumeTasks();
  for (let i = 0; i < 300 && store1.getLatestResearchDocumentTranslationTask(view1.document.id)?.status !== "completed"; i++) {
    await new Promise((r) => setTimeout(r, 5));
  }
  const done1 = store1.getLatestResearchDocumentTranslationTask(view1.document.id)!;
  assert.equal(done1.status, "completed");
  assert.equal(translatedBatchModels.at(-1), "long-model");

  // 2) Zero completed blocks + length_limit from a personal connection MUST NOT fall back to platform connection;
  // platform->platform upgrade and personal->personal upgrade are permitted.
  const root2 = await mkdtemp(join(tmpdir(), "clew-length-guard-"));
  const store2 = new MemoryStore();
  await store2.init();
  const research2 = new ResearchSessionService(store2, {
    autoRunTasks: false,
    isPlatformConnection: (id) => id === "platform-conn",
  });
  const imports2 = new ResearchImportService(store2, root2, { autoRunTasks: false });
  let guardRoute = mkRoute("personal-conn", "personal-short", "Personal Short");
  const documents2 = new DocumentReadingService(store2, research2, imports2, {
    autoRunTasks: false,
    autoRunSubmittedTasks: false,
    translationRoute: async () => guardRoute,
    provider: {
      translate: async () => { throw new Error("v3 must not run"); },
      extractMarkers: async () => "{}",
      translateBatch: async () => { throw new TranslationLengthError("too long"); },
    },
  });
  t.after(async () => {
    await documents2.shutdown();
    await imports2.shutdown();
    await research2.shutdown();
    store2.close();
    await rm(root2, { recursive: true, force: true });
  });

  const view2 = await documents2.create({
    fileName: "guard.md",
    mimeType: "text/markdown",
    bytes: Buffer.from("Only paragraph."),
    translationMode: "zh-CN",
    idempotencyKey: randomUUID(),
  });
  await imports2.processTask(view2.document.importTaskId);
  const src2 = store2.getResearchContentSnapshot(store2.getResearchAttachment(view2.document.attachmentId)!.contentSnapshotId!)!;
  await documents2.handleImportCompleted(src2);
  await documents2.resumeTasks();
  for (let i = 0; i < 300 && store2.getLatestResearchDocumentTranslationTask(view2.document.id)?.status !== "failed"; i++) {
    await new Promise((r) => setTimeout(r, 5));
  }
  const personalFailed = store2.getLatestResearchDocumentTranslationTask(view2.document.id)!;
  assert.equal(personalFailed.completedBlockIds.length, 0);
  assert.equal(personalFailed.error?.code, "length_limit");
  assert.equal(documents2.getView(view2.document.id).canContinueTranslationWithLatestMethod, true);

  // Switch candidate route to platform connection -> MUST keep original personal connection.
  guardRoute = mkRoute("platform-conn", "platform-free", "Platform Free");
  const blockedFallback = await documents2.startTranslation(view2.document.id, {
    continueFromTaskId: personalFailed.id,
    idempotencyKey: randomUUID(),
  });
  assert.equal(blockedFallback.model.connectionId, "personal-conn");
  assert.equal(blockedFallback.model.model, "personal-short");

  // Finish failing blockedFallback, then switch candidate to another personal model -> allowed!
  await documents2.resumeTasks();
  for (let i = 0; i < 300 && store2.getLatestResearchDocumentTranslationTask(view2.document.id)?.status !== "failed"; i++) {
    await new Promise((r) => setTimeout(r, 5));
  }
  const secondPersonalFailed = store2.getLatestResearchDocumentTranslationTask(view2.document.id)!;
  guardRoute = mkRoute("personal-conn-2", "personal-longer", "Personal Longer");
  const personalToPersonal = await documents2.startTranslation(view2.document.id, {
    continueFromTaskId: secondPersonalFailed.id,
    idempotencyKey: randomUUID(),
  });
  assert.equal(personalToPersonal.model.connectionId, "personal-conn-2");
  assert.equal(personalToPersonal.model.model, "personal-longer");
});

test("translation glossary enforces ASCII word boundaries and caps relevant entries at 50", () => {
  const filtered = documentTranslationRelevantGlossary(
    [
      { source: "AI", translation: "人工智能" },
      { source: "in", translation: "在" },
      { source: "模型", translation: "model" },
    ],
    { text: "WAIT for the main system within bounds" },
  );
  assert.deepEqual(filtered, []);

  const matched = documentTranslationRelevantGlossary(
    [
      { source: "AI", translation: "人工智能" },
      { source: "in", translation: "在" },
      { source: "核心模型", translation: "core model" },
    ],
    { text: "AI is used in 核心模型研究." },
  );
  assert.equal(matched.length, 3);

  const manyGlossary = Array.from({ length: 65 }, (_, i) => ({
    source: `TERM_${i}`,
    translation: `术语_${i}`,
  }));
  const largeContext = manyGlossary.map((entry) => entry.source).join(" ");
  assert.equal(documentTranslationRelevantGlossary(manyGlossary, { text: largeContext }).length, 50);
});

test("ModelGateway.runTranslationPrompt uses chunk-idle timeout (120s default) instead of fixed request deadline", async () => {
  const receivedTimeouts: Array<number | undefined> = [];
  const streamingProvider: ModelProvider = {
    name: "mock-stream",
    async complete() { throw new Error("should stream"); },
    async *completeStream(request) {
      receivedTimeouts.push(request.timeoutMs);
      yield { type: "delta", text: '{"items":' };
      yield { type: "delta", text: "[]}" };
      yield { type: "done", model: "deepseek-flash", finishReason: "stop" } satisfies ModelProviderStreamDone;
    },
  };
  const streamingGateway = new ModelGateway(streamingProvider, { model: "deepseek-flash" });
  const ok = await streamingGateway.runTranslationPrompt(
    { system: "Return JSON", user: "blocks" },
    { signal: new AbortController().signal, context: { purpose: "document_translation" } },
  );
  assert.equal(ok.content, '{"items":[]}');
  assert.equal(receivedTimeouts[0], 120_000);

  // Slow continuous chunk stream (3 x 35ms = 105ms total) succeeds when idle timeout is 65ms.
  const drippingProvider = new DeepSeekProvider({
    definition: DEFAULT_PROVIDER_REGISTRY.get("deepseek"),
    apiKey: () => "test",
    fetchImpl: async () => new Response(new ReadableStream({
      async start(controller) {
        const enc = new TextEncoder();
        controller.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"{\\"items\\":"}}]}\n\n'));
        await new Promise((r) => setTimeout(r, 35));
        controller.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"[]}"}}]}\n\n'));
        await new Promise((r) => setTimeout(r, 35));
        controller.enqueue(enc.encode('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'));
        controller.close();
      },
    }), { headers: { "Content-Type": "text/event-stream" } }),
  });
  const dripGateway = new ModelGateway(drippingProvider, { model: "deepseek-flash" });
  const dripRes = await dripGateway.runTranslationPrompt(
    { system: "Return JSON", user: "blocks" },
    { signal: new AbortController().signal, context: { purpose: "document_translation" }, timeoutMs: 65 },
  );
  assert.equal(dripRes.content, '{"items":[]}');

  // Stalled stream with no bytes arriving longer than timeoutMs aborts cleanly.
  const stalledProvider = new DeepSeekProvider({
    definition: DEFAULT_PROVIDER_REGISTRY.get("deepseek"),
    apiKey: () => "test",
    fetchImpl: async (_url, init) => new Response(new ReadableStream({
      start(controller) {
        init?.signal?.addEventListener("abort", () => controller.error(init.signal?.reason ?? new Error("aborted")), { once: true });
      },
    }), { headers: { "Content-Type": "text/event-stream" } }),
  });
  const stalledGateway = new ModelGateway(stalledProvider, { model: "deepseek-flash" });
  await assert.rejects(
    stalledGateway.runTranslationPrompt(
      { system: "Return JSON", user: "blocks" },
      { signal: new AbortController().signal, context: { purpose: "document_translation" }, timeoutMs: 40 },
    ),
    /timed out|abort/i,
  );

  // Provider without completeStream preserves timeoutMs: 0.
  let nonStreamTimeout: number | undefined;
  const nonStreamProvider: ModelProvider = {
    name: "mock-nonstream",
    async complete(request) {
      nonStreamTimeout = request.timeoutMs;
      return { content: '{"items":[]}', model: "deepseek-flash", finishReason: "stop" };
    },
  };
  await new ModelGateway(nonStreamProvider, { model: "deepseek-flash" }).runTranslationPrompt(
    { system: "Return JSON", user: "blocks" },
    { signal: new AbortController().signal, context: { purpose: "document_translation" } },
  );
  assert.equal(nonStreamTimeout, 0);
});
