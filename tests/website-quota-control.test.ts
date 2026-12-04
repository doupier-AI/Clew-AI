import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createPromptEnvelope, estimatePromptTokenUnits, ModelProviderHttpError, resolveThinkingCapability, type ModelProvider, type ModelProviderRequest } from "@clew/model-gateway";
import type { KnowledgeUnit, ProviderProfile } from "@clew/capture-contracts";
import {
  DocumentReadingService,
  KnowledgeCloudService,
  LearningMemoryService,
  ResearchImportService,
  ResearchSessionService,
  ResearchTermMarkerExtractionService,
  SqliteStore,
} from "@clew/api";
import { WebsiteAccounts } from "../apps/api/dist/website/accounts.js";
import { WebsiteBilling, MIN_MEANINGFUL_OUTPUT_TOKENS, classifyQuotaCategory, money } from "../apps/api/dist/website/billing.js";
import { estimateBillingInputTokens, WebsiteMeter } from "../apps/api/dist/website/meter.js";
import { explainUsagePricing, maxAffordableOutputTokens, priceUsage, type WebsitePrices } from "../apps/api/dist/website/pricing.js";
import { listOfficialPriceCatalog } from "../apps/api/dist/website/price-catalog.js";

function makeProfile(): ProviderProfile {
  const now = new Date().toISOString();
  return {
    id: "website-platform",
    managedBy: "platform",
    providerId: "deepseek",
    displayName: "平台模型",
    baseUrl: "https://api.deepseek.com",
    model: "deepseek-flash",
    enabledModels: ["deepseek-flash"],
    credentialConfigured: true,
    enabled: true,
    configurationVersion: 1,
    createdAt: now,
    updatedAt: now,
  };
}

function setupBilling(trialCny: number, allowOverrunLastTask = false) {
  const db = new DatabaseSync(":memory:");
  db.exec('CREATE TABLE "user"(id TEXT PRIMARY KEY,email TEXT,emailVerified INTEGER);');
  const accounts = new WebsiteAccounts(db, []);
  const billing = new WebsiteBilling(db, accounts);
  billing.configure({ trialCny, totalBudgetCny: 100, enabled: true, allowOverrunLastTask, guestAccessEnabled: true });
  db.prepare('INSERT INTO "user" VALUES (?,?,1)').run("user-1", "user-1@example.com");
  accounts.ensure({ id: "user-1", email: "user-1@example.com", emailVerified: true });
  billing.grantInitialTrial("user-1");
  return { db, accounts, billing };
}

test("pricing BigInt math: maxAffordableOutputTokens, tiered context pricing, and formula breakdown", () => {
  const basePrice: WebsitePrices = { input: "2", cachedInput: "0.04", output: "8", search: "0.005", currency: "CNY" };
  // 0.004 CNY = 4000 microCny; at 8 CNY/1M (= 8 microCny/token) => exact 500 tokens.
  assert.equal(maxAffordableOutputTokens(4_000, basePrice), 500);

  const usdTiered: WebsitePrices = {
    input: "1.25",
    cachedInput: "0.3125",
    output: "10.00",
    search: "0",
    currency: "USD",
    cnyPerUnit: "7.25",
    tiers: [{ aboveInputTokens: 200_000, input: "2.50", cachedInput: "0.625", output: "15.00" }],
  };
  // Below 200k => 10 * 7.25 = 72.5 microCny/token => 7250 microCny buys 100 tokens.
  assert.equal(maxAffordableOutputTokens(7_250, usdTiered, 50_000), 100);
  // Above 200k => 15 * 7.25 = 108.75 microCny/token => 10875 microCny buys 100 tokens.
  assert.equal(maxAffordableOutputTokens(10_875, usdTiered, 250_000), 100);

  const settled = priceUsage({ inputTokens: 250_000, inputCacheHitTokens: 50_000, outputTokens: 1_000 }, usdTiered);
  assert.ok(settled && settled.microCny > 0);
  const breakdown = explainUsagePricing({ inputTokens: 250_000, inputCacheHitTokens: 50_000, outputTokens: 1_000 }, usdTiered);
  assert.equal(breakdown?.tierAboveInputTokens, 200_000);
  assert.equal(breakdown?.lines.length, 3);
  assert.equal(breakdown?.totalCny, settled.cny);

  const catalog = listOfficialPriceCatalog();
  assert.ok(catalog.length >= 10);
  assert.ok(catalog.some((entry) => entry.providerId === "deepseek" && entry.modelId === "deepseek-flash"));
});

test("Layer 1 (strict foreground_stream): rejects locally with 0 upstream calls when T_max < 256", async () => {
  // Output price = 10 CNY / 1M (= 10 microCny/token). 256 tokens need 2560 microCny = 0.00256 CNY.
  // Give 0.002 CNY (2000 microCny) -> T_max < 256 -> local 402 rejection!
  const { db, billing } = setupBilling(0.002, false);
  let upstreamCalls = 0;
  const fakeProvider: ModelProvider = {
    name: "deepseek",
    async *completeStream() {
      upstreamCalls++;
      yield { type: "delta", text: "should not run" };
      yield { type: "done", model: "deepseek-flash" };
    },
    async complete() {
      upstreamCalls++;
      return { content: "should not run", model: "deepseek-flash" };
    },
  };
  const prices: WebsitePrices = { input: "2", cachedInput: "0.04", output: "10", search: "0", currency: "CNY" };
  const meter = new WebsiteMeter(billing, "user-1", () => new AbortController().signal, { model: "deepseek-flash", prices });
  const wrapped = meter.provider(fakeProvider, makeProfile());
  await assert.rejects(
    async () => {
      for await (const _ of wrapped.completeStream!({ prompt: "hello", model: "deepseek-flash", maxTokens: 4000, context: { purpose: "direct_chat" } })) {
        // should reject before yielding
      }
    },
    (error: unknown) => error instanceof Error && (error as { status?: number; code?: string }).status === 402 && (error as { code?: string }).code === "quota_exhausted",
  );
  assert.equal(upstreamCalls, 0, "Layer 1 must reject locally with zero upstream spend");
  assert.equal(billing.overview().unknown.length, 0);
  db.close();
});

test("Layer 2 (strict foreground_stream): clamps maxTokens to T_max and flags budgetStopped when provider stops at length", async () => {
  // Output price = 10 CNY/1M (= 10 microCny/token), input = 0.
  // Balance = 0.005 CNY (5000 microCny) -> T_max = 500 tokens (>= 256, < 4000).
  const { db, billing } = setupBilling(0.005, false);
  let observedMaxTokens: number | undefined;
  const fakeProvider: ModelProvider = {
    name: "deepseek",
    async *completeStream(req: ModelProviderRequest) {
      observedMaxTokens = req.maxTokens;
      yield { type: "delta", text: "截断前的完整中文回答" };
      yield { type: "done", model: "deepseek-flash", finishReason: "length", usage: { inputTokens: 10, outputTokens: 500 } };
    },
    async complete() { return { content: "", model: "deepseek-flash" }; },
  };
  const prices: WebsitePrices = { input: "0", cachedInput: "0", output: "10", search: "0", currency: "CNY" };
  const meter = new WebsiteMeter(billing, "user-1", () => new AbortController().signal, { model: "deepseek-flash", prices });
  const wrapped = meter.provider(fakeProvider, makeProfile());
  let sawBudgetStopped = false;
  for await (const event of wrapped.completeStream!({ prompt: "hello", model: "deepseek-flash", maxTokens: 4000, context: { purpose: "direct_chat" } })) {
    if (event.type === "done" && event.budgetStopped) sawBudgetStopped = true;
  }
  assert.equal(observedMaxTokens, 500);
  assert.equal(sawBudgetStopped, true);
  assert.equal(billing.view("user-1").availableCny, 0);
  assert.equal(billing.overview().unknown.length, 0, "Clean max_tokens stop must settle accurately with 0 unknown calls");
  db.close();
});

test("Layer 3 (strict streaming fallback): aborts non-compliant stream and settles cleanly without unknown hold", async () => {
  // Output price = 10 CNY/1M, balance = 0.003 CNY (3000 microCny -> T_max = 300).
  // Non-compliant provider ignores maxTokens=300 and emits >300 CJK chars (1 token/char).
  const { db, billing } = setupBilling(0.003, false);
  const fakeProvider: ModelProvider = {
    name: "deepseek",
    async *completeStream() {
      yield { type: "delta", text: "中".repeat(200) };
      yield { type: "delta", text: "文".repeat(200) };
      yield { type: "done", model: "deepseek-flash", usage: { inputTokens: 0, outputTokens: 400 } };
    },
    async complete() { return { content: "", model: "deepseek-flash" }; },
  };
  const prices: WebsitePrices = { input: "0", cachedInput: "0", output: "10", search: "0", currency: "CNY" };
  const meter = new WebsiteMeter(billing, "user-1", () => new AbortController().signal, { model: "deepseek-flash", prices });
  const wrapped = meter.provider(fakeProvider, makeProfile());
  await assert.rejects(
    async () => {
      for await (const _ of wrapped.completeStream!({ prompt: "hi", model: "deepseek-flash", maxTokens: 4000, context: { purpose: "direct_chat" } })) {
        // stream until Layer 3 aborts
      }
    },
    (error: unknown) => error instanceof Error && (error as { code?: string }).code === "budget_stopped",
  );
  assert.equal(billing.view("user-1").availableCny, 0);
  assert.equal(billing.overview().unknown.length, 0, "Layer 3 budget stop must NEVER create an unknown hold");
  db.close();
});

test("Permissive mode (allowOverrunLastTask = true): allows final foreground stream without clamp, stops next batch, and still blocks background auxiliary", async () => {
  // Balance = 0.001 CNY (1000 microCny) -> too small for strict mode, allowed for ONE foreground task in permissive mode!
  const { db, billing } = setupBilling(0.001, true);
  let observedMaxTokens: number | undefined;
  let bgCalls = 0;
  const prices: WebsitePrices = { input: "2", cachedInput: "0.04", output: "10", search: "0", currency: "CNY" };
  const meter = new WebsiteMeter(billing, "user-1", () => new AbortController().signal, { model: "deepseek-flash", prices });

  // 1) Silent background auxiliary task MUST NOT enjoy overrun privilege even when allowOverrunLastTask = true!
  assert.equal(classifyQuotaCategory("term_marker_extraction"), "background_auxiliary");
  const bgWrapped = meter.provider({
    name: "deepseek",
    async complete() { bgCalls++; return { content: "{}", model: "deepseek-flash" }; },
  }, makeProfile());
  await assert.rejects(
    () => bgWrapped.complete({ prompt: "analyze ".repeat(200), model: "deepseek-flash", maxTokens: 2000, context: { purpose: "term_marker_extraction" } }),
    (error: unknown) => error instanceof Error && (error as { code?: string }).code === "background_quota_skipped",
  );
  assert.equal(bgCalls, 0);

  // 2) Foreground batch 1 (translation) is admitted with full maxTokens when balance > 0; wallet drops to 0.
  assert.equal(classifyQuotaCategory("document_translation"), "foreground_batch");
  const batchWrapped = meter.provider({
    name: "deepseek",
    async complete(req) {
      observedMaxTokens = req.maxTokens;
      return { content: '{"items":[]}', model: "deepseek-flash", usage: { inputTokens: 500, outputTokens: 500 } };
    },
  }, makeProfile());
  await batchWrapped.complete({ prompt: "translate batch 1", model: "deepseek-flash", maxTokens: 8000, context: { purpose: "document_translation" } });
  assert.equal(observedMaxTokens, 8000, "Translation batch must NEVER have maxTokens clamped");
  assert.equal(billing.view("user-1").availableCny, 0, "Wallet settles to 0 (never negative)");

  // 3) Batch 2 immediately stops because wallet is now 0!
  await assert.rejects(
    () => batchWrapped.complete({ prompt: "translate batch 2", model: "deepseek-flash", maxTokens: 8000, context: { purpose: "document_translation" } }),
    (error: unknown) => error instanceof Error && (error as { code?: string }).code === "quota_exhausted",
  );
  assert.equal(MIN_MEANINGFUL_OUTPUT_TOKENS, 256);
  assert.equal(money(0.001), 1000);
  db.close();
});

test("Layer 2 (strict foreground_stream): low-quota clamp disables shared thinking (<2048) and guards Anthropic budget_tokens <= tMax - 1024", async () => {
  // 1) DeepSeek low-quota clamp (tMax = 500 < 2048) disables thinking to avoid empty-body burn
  {
    const { db, billing } = setupBilling(0.005, false);
    const deepseekCap = resolveThinkingCapability({
      providerId: "deepseek",
      apiMode: "openai_chat_completions",
      baseUrl: "https://api.deepseek.com",
      model: "deepseek-flash",
    });
    let captured: ModelProviderRequest | undefined;
    const fakeProvider: ModelProvider = {
      name: "deepseek",
      async *completeStream(req: ModelProviderRequest) {
        captured = req;
        yield { type: "delta", text: "低余额可见正文" };
        yield { type: "done", model: "deepseek-flash", finishReason: "length", usage: { inputTokens: 0, outputTokens: 500 } };
      },
      async complete() { return { content: "", model: "deepseek-flash" }; },
    };
    const prices: WebsitePrices = { input: "0", cachedInput: "0", output: "10", search: "0", currency: "CNY" };
    const meter = new WebsiteMeter(billing, "user-1", () => new AbortController().signal, { model: "deepseek-flash", prices });
    const wrapped = meter.provider(fakeProvider, makeProfile());
    let sawBudgetStopped = false;
    for await (const event of wrapped.completeStream!({
      prompt: "hello",
      model: "deepseek-flash",
      maxTokens: 64_000,
      thinking: true,
      thinkingControl: { value: "low", capability: deepseekCap },
      appliedBudget: { maxOutputTokens: 64_000, thinking: true },
      context: { purpose: "direct_chat" },
    })) {
      if (event.type === "done" && event.budgetStopped) sawBudgetStopped = true;
    }
    assert.equal(captured?.maxTokens, 500);
    assert.equal(captured?.thinkingControl?.value, "off");
    assert.equal(captured?.thinking, false);
    assert.equal(captured?.appliedBudget?.thinking, false);
    assert.equal(sawBudgetStopped, true);
    db.close();
  }

  // 2) Anthropic legacy budget: tMax = 8_000 steps medium (10_240) -> low (4_096); tMax = 4_000 disables thinking to prevent HTTP 400
  const anthropicCap = resolveThinkingCapability({
    providerId: "anthropic",
    apiMode: "anthropic_messages",
    baseUrl: "https://api.anthropic.com/v1",
    model: "claude-sonnet-4-5",
  });
  const anthropicProfile: ProviderProfile = {
    ...makeProfile(),
    providerId: "anthropic",
    baseUrl: "https://api.anthropic.com/v1",
    model: "claude-sonnet-4-5",
    enabledModels: ["claude-sonnet-4-5"],
  };
  for (const [trialCny, expectedMax, expectedThinking] of [
    [0.08, 8_000, "low"],
    [0.04, 4_000, "off"],
  ] as const) {
    const { db, billing } = setupBilling(trialCny, false);
    let captured: ModelProviderRequest | undefined;
    const fakeProvider: ModelProvider = {
      name: "anthropic",
      async *completeStream(req: ModelProviderRequest) {
        captured = req;
        yield { type: "delta", text: "ok" };
        yield { type: "done", model: "claude-sonnet-4-5", finishReason: "stop", usage: { inputTokens: 0, outputTokens: 100 } };
      },
      async complete() { return { content: "ok", model: "claude-sonnet-4-5" }; },
    };
    const prices: WebsitePrices = { input: "0", cachedInput: "0", output: "10", search: "0", currency: "CNY" };
    const meter = new WebsiteMeter(billing, "user-1", () => new AbortController().signal, { model: "claude-sonnet-4-5", prices });
    const wrapped = meter.provider(fakeProvider, anthropicProfile);
    for await (const _ of wrapped.completeStream!({
      prompt: "hello",
      model: "claude-sonnet-4-5",
      maxTokens: 32_000,
      thinking: true,
      thinkingControl: { value: "medium", capability: anthropicCap },
      appliedBudget: { maxOutputTokens: 32_000, thinking: true },
      context: { purpose: "direct_chat" },
    })) { /* consume */ }
    assert.equal(captured?.maxTokens, expectedMax);
    assert.equal(captured?.thinkingControl?.value, expectedThinking);
    assert.equal(captured?.thinking, expectedThinking !== "off");
    db.close();
  }
});

test("Layer 2 (strict foreground_stream): aligns default clamp baseline with tiered model output budget (64k vs 16k)", async () => {
  // Output price = 10 CNY/1M (= 10 microCny/token). Balance = 0.20 CNY => tMax = 20_000 tokens.
  // For deepseek-flash (64k tier), 20_000 < 64_000 triggers clamp even when request.maxTokens is omitted.
  const { db, billing } = setupBilling(0.20, false);
  let observedMaxTokens: number | undefined;
  const fakeProvider: ModelProvider = {
    name: "deepseek",
    async *completeStream(req: ModelProviderRequest) {
      observedMaxTokens = req.maxTokens;
      yield { type: "delta", text: "ok" };
      yield { type: "done", model: "deepseek-flash", finishReason: "stop", usage: { inputTokens: 0, outputTokens: 100 } };
    },
    async complete() { return { content: "ok", model: "deepseek-flash" }; },
  };
  const prices: WebsitePrices = { input: "0", cachedInput: "0", output: "10", search: "0", currency: "CNY" };
  const meter = new WebsiteMeter(billing, "user-1", () => new AbortController().signal, { model: "deepseek-flash", prices });
  const wrapped = meter.provider(fakeProvider, makeProfile());
  for await (const _ of wrapped.completeStream!({ prompt: "hello", model: "deepseek-flash", context: { purpose: "direct_chat" } })) { /* consume */ }
  assert.equal(observedMaxTokens, 20_000);
  db.close();
});

test("Layer 2 (instrumented physical provider precomputedClamp): disables low-quota thinking (<2048) and guards Anthropic budget", async () => {
  const { db, billing } = setupBilling(0.005, false);
  const deepseekCap = resolveThinkingCapability({
    providerId: "deepseek",
    apiMode: "openai_chat_completions",
    baseUrl: "https://api.deepseek.com",
    model: "deepseek-flash",
  });
  let observedReq: ModelProviderRequest | undefined;
  const instrumentedProvider: ModelProvider = {
    name: "deepseek",
    physicalRequestsInstrumented: true,
    async *completeStream(req: ModelProviderRequest) {
      observedReq = req;
      yield { type: "delta", text: "instrumented clamp ok" };
      yield { type: "done", model: "deepseek-flash", finishReason: "length", usage: { inputTokens: 0, outputTokens: 500 } };
    },
    async complete() { return { content: "ok", model: "deepseek-flash" }; },
  };
  const prices: WebsitePrices = { input: "0", cachedInput: "0", output: "10", search: "0", currency: "CNY" };
  const meter = new WebsiteMeter(billing, "user-1", () => new AbortController().signal, { model: "deepseek-flash", prices });
  const wrapped = meter.provider(instrumentedProvider, makeProfile());
  let sawBudgetStopped = false;
  for await (const event of wrapped.completeStream!({
    prompt: "hello",
    model: "deepseek-flash",
    maxTokens: 64_000,
    thinking: true,
    thinkingControl: { value: "low", capability: deepseekCap },
    appliedBudget: { maxOutputTokens: 64_000, thinking: true },
    context: { purpose: "direct_chat" },
  })) {
    if (event.type === "done" && event.budgetStopped) sawBudgetStopped = true;
  }
  assert.equal(observedReq?.maxTokens, 500);
  assert.equal(observedReq?.budgetClampedMaxTokens, 500);
  assert.equal(observedReq?.thinkingControl?.value, "off");
  assert.equal(observedReq?.thinking, false);
  assert.equal(observedReq?.appliedBudget?.thinking, false);
  assert.equal(sawBudgetStopped, true);
  db.close();
});

test("background_quota_skipped silently skips weak markers (chat & document), learning memory, and knowledge cloud without failed states or polling loops", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "clew-bg-quota-skip-"));
  const dbPath = join(root, "clew.sqlite");
  const store = new SqliteStore(dbPath);
  await store.init();
  t.after(async () => {
    store.close();
    await rm(root, { recursive: true, force: true });
  });

  const quotaSkippedError = () => new ModelProviderHttpError("免费体验额度不足，已跳过后台辅助任务。", 402, "background_quota_skipped");

  // 1) Chat weak marker extraction silently completes with no error instead of recording failed.
  const research = new ResearchSessionService(store, { autoRunTasks: false, autoRunSubmittedTasks: false });
  const accepted = await research.startDirectChat("请解释反向传播", "k-bg-1", { webSearchMode: "off" });
  const now = new Date().toISOString();
  await store.claimResearchTask(accepted.task.id);
  await store.appendResearchTaskDelta(accepted.task.id, "反向传播通过链式法则计算梯度。");
  await store.completeResearchTask(accepted.task.id);

  const termMarkers = new ResearchTermMarkerExtractionService(store, {
    autoRunTasks: false,
    autoRunSubmittedTasks: false,
    provider: {
      provider: "deepseek",
      model: "deepseek-flash",
      extractTermMarkers: async () => { throw quotaSkippedError(); },
    },
  });
  const completedChatTask = store.getResearchTask(accepted.task.id)!;
  const markerTask = await termMarkers.enqueueForResearchTask(completedChatTask, true);
  assert.ok(markerTask);
  await termMarkers.processTask(markerTask.id);
  const settledMarker = store.getResearchTermMarkerTask(markerTask.id)!;
  assert.equal(settledMarker.status, "completed");
  assert.equal(settledMarker.error, undefined);
  assert.equal(settledMarker.retryable, false);

  // 2) Learning memory recognition silently completes without writing failed status.
  const followUp = await research.submitMessageToNode(
    accepted.session.id,
    "也就是说梯度是沿着计算图从输出层逐层反向相乘得到的。",
    "k-bg-2",
    { webSearchMode: "off" },
  );
  const memory = new LearningMemoryService(
    store,
    {
      model: () => ({
        purpose: "auxiliary",
        configurationSource: "purpose_route",
        configurationVersion: 1,
        providerProfileId: "website-platform",
        connectionId: "website-platform",
        modelId: "deepseek-flash",
        provider: "deepseek",
        model: "deepseek-flash",
        apiMode: "openai_chat_completions",
      }),
      recognize: async () => { throw quotaSkippedError(); },
    },
    false,
    undefined,
    false,
  );
  memory.enqueue(followUp.task);
  const memTask = store.memory!.tasks(accepted.session.id)[0]!;
  assert.ok(memTask);
  await memory.process(memTask.id);
  const settledMemory = store.memory!.task(memTask.id)!;
  assert.equal(settledMemory.status, "completed");
  assert.equal(settledMemory.error, undefined);

  // 3) Document weak marker extraction silently completes without failed banner.
  const imports = new ResearchImportService(store, join(root, "artifacts"), { autoRunTasks: false, autoRunSubmittedTasks: false });
  const documents = new DocumentReadingService(store, research, imports, {
    autoRunTasks: false,
    autoRunSubmittedTasks: false,
    markerModelRoute: () => ({
      purpose: "auxiliary",
      configurationSource: "purpose_route",
      configurationVersion: 1,
      providerProfileId: "website-platform",
      connectionId: "website-platform",
      modelId: "deepseek-flash",
      provider: "deepseek",
      model: "deepseek-flash",
      apiMode: "openai_chat_completions",
    }),
    provider: {
      extractMarkers: async () => { throw quotaSkippedError(); },
      translate: async (input) => ({ text: input.block.text, glossary: [] }),
    },
  });
  const docCreated = await documents.create({
    fileName: "notes.txt",
    mimeType: "text/plain",
    bytes: new TextEncoder().encode("牛顿第二定律说明力等于质量乘以加速度。"),
    translationMode: "none",
    idempotencyKey: "k-doc-1",
  });
  await imports.processTask(docCreated.document.importTaskId);
  const attachment = store.getResearchAttachment(docCreated.document.attachmentId)!;
  const original = store.getResearchContentSnapshot(attachment.contentSnapshotId!)!;
  await documents.handleImportCompleted(original);
  const docAfterImport = store.getResearchDocument(docCreated.document.id)!;
  assert.ok(docAfterImport.currentSnapshotId);
  const docMarkerTask = store.getResearchDocumentMarkerTask(docAfterImport.id, docAfterImport.currentSnapshotId)!;
  assert.ok(docMarkerTask);
  await (documents as unknown as { processMarkers: (id: string, docId: string, snapId: string) => Promise<void> })
    .processMarkers(docMarkerTask.id, docAfterImport.id, docAfterImport.currentSnapshotId);
  const settledDocMarker = store.getResearchDocumentMarkerTask(docAfterImport.id, docAfterImport.currentSnapshotId)!;
  assert.equal(settledDocMarker.status, "completed");
  assert.equal(settledDocMarker.error, undefined);
  assert.equal(settledDocMarker.retryable, false);

  // 4) Knowledge cloud grouping silently skips without failed status or repeated auto-refresh loops, and resumes after clearSkipped().
  const rawDb = new DatabaseSync(dbPath);
  const sampleUnit: KnowledgeUnit = {
    id: "ku-1",
    version: "v1",
    title: "反向传播",
    summary: "链式法则求导",
    status: "active",
    taskId: memTask.id,
    promptVersion: "fixture",
    createdAt: now,
    source: {
      sessionId: accepted.session.id,
      nodeId: accepted.session.id,
      assistantMessageId: accepted.outputMessage.id,
      assistantVersion: "v1",
      assistantUpdatedAt: now,
      userMessageId: followUp.inputMessage.id,
      userVersion: "v1",
      userUpdatedAt: now,
    },
  };
  rawDb.prepare("INSERT INTO memory_knowledge (id,task_id,node_id,status,record_json) VALUES (?,?,?,'active',?)")
    .run(sampleUnit.id, sampleUnit.taskId, sampleUnit.source.nodeId, JSON.stringify(sampleUnit));
  rawDb.close();

  let cloudCalls = 0;
  let shouldSkip = true;
  const cloud = new KnowledgeCloudService(store, {
    group: async (input) => {
      cloudCalls += 1;
      if (shouldSkip) throw quotaSkippedError();
      return JSON.stringify({ groups: [{ id: null, title: "深度学习", knowledgeIds: input.knowledge.map((k) => k.id) }], links: [] });
    },
  });
  await cloud.refresh();
  const skippedView = cloud.view();
  assert.equal(skippedView.status, "ready");
  assert.equal(skippedView.error, undefined);
  assert.equal(cloudCalls, 1, "viewing a skipped cloud must not trigger an infinite refresh loop");

  // Calling view() again stays silent and does not re-call provider.
  assert.equal(cloud.view().status, "ready");
  assert.equal(cloudCalls, 1);

  // Once user adds personal API key / clears skipped flag, cloud resumes grouping cleanly.
  shouldSkip = false;
  cloud.clearSkipped();
  await cloud.refresh();
  const groupedView = cloud.view();
  assert.equal(groupedView.status, "ready");
  assert.equal(groupedView.groups[0]?.title, "深度学习");
  assert.equal(cloudCalls, 2);
});

test("estimateBillingInputTokens computes structured multi-protocol input + tools without altering shared estimatePromptTokenUnits", () => {
  // Guard invariant: shared estimatePromptTokenUnits keeps its 1.0 / 0.25 weights untouched.
  assert.equal(estimatePromptTokenUnits("中a"), 1.25);

  const promptOnly = estimateBillingInputTokens({ prompt: "中文测试abcd" });
  // 4 CJK * 0.75 + 4 ASCII * 0.28 = 3.0 + 1.12 = 4.12; * 1.1 = 4.532 -> ceil = 5
  assert.equal(promptOnly, 5);

  const withTools = estimateBillingInputTokens({
    chatMessages: [
      { role: "system", content: "系统指令" },
      { role: "user", content: "请搜索", toolCalls: [{ id: "tc-1", name: "web_search", arguments: '{"q":"clew"}' }] },
    ],
    tools: [
      {
        type: "function",
        function: {
          name: "web_search",
          description: "Search web pages",
          parameters: { type: "object", properties: { q: { type: "string" } } },
        },
      },
    ],
  });
  const withoutTools = estimateBillingInputTokens({
    chatMessages: [
      { role: "system", content: "系统指令" },
      { role: "user", content: "请搜索", toolCalls: [{ id: "tc-1", name: "web_search", arguments: '{"q":"clew"}' }] },
    ],
  });
  assert.ok(withTools > withoutTools, "tool declarations must be included in billing input estimate");

  const fromEnvelope = estimateBillingInputTokens({
    prompt: "",
    envelope: createPromptEnvelope({
      purpose: "direct_chat",
      promptVersion: "v1",
      messages: [
        { role: "system", content: "系统指令" },
        { role: "user", content: "请搜索" },
      ],
      outputContract: { format: "text", contractVersion: "1", minimumBodyTokens: 64 },
    }),
  });
  assert.ok(fromEnvelope > 5);
});
