import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  CaptureService,
  LocalAuth,
  SqliteStore,
  createApiServer,
  type WebsitePhysicalUsageRecord,
} from "@clew/api";
import {
  researchBodyVersionId,
  type AnswerUsageReceipt,
  type ModelCallRecord,
  type ResearchDocumentRecord,
  type ResearchNodeView,
  type ResearchSessionRecord,
  type ResearchTaskRecord,
  type TokenUsageLedgerPage,
  type TokenUsageOverviewResponse,
} from "@clew/capture-contracts";
import { WebsiteAccounts } from "../apps/api/dist/website/accounts.js";
import { WebsiteBilling, money } from "../apps/api/dist/website/billing.js";
import { freezePrice, priceUsage } from "../apps/api/dist/website/pricing.js";
import { migrateWebsite } from "../apps/api/dist/website/schema.js";
import { listenOnFetchSafePort } from "./test-http-server.js";

async function harness() {
  const root = await mkdtemp(join(tmpdir(), "clew-token-usage-"));
  const store = new SqliteStore(join(root, "clew.sqlite"));
  await store.init();
  const auth = new LocalAuth(store);
  const token = `token-usage-${randomUUID()}`;
  await auth.registerTrustedToken(token, "token-usage");
  const service = new CaptureService(store, join(root, "artifacts"), undefined, {
    autoRunResearchTasks: false,
    autoRunResearchImports: false,
    autoRunRecentOrganization: false,
  });
  const server = createApiServer(service, auth);
  await listenOnFetchSafePort(server);
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("server did not bind");
  return {
    root,
    store,
    service,
    server,
    token,
    base: `http://127.0.0.1:${address.port}`,
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

function makeModelCall(overrides: Partial<ModelCallRecord> & { createdAt: string; purpose: string }): ModelCallRecord {
  const { createdAt, purpose, ...rest } = overrides;
  return {
    id: randomUUID(),
    provider: "deepseek",
    model: "deepseek-chat",
    purpose,
    promptVersion: "v1",
    status: "completed",
    inputTokens: 1000,
    outputTokens: 200,
    cacheHitTokens: 100,
    estimatedCostUsd: 0.002,
    costStatus: "estimated",
    latencyMs: 320,
    retryCount: 0,
    createdAt,
    completedAt: createdAt,
    ...rest,
  };
}

test("local token usage overview, filtering, export redaction, and node receipts project accurately", async (t) => {
  const h = await harness();
  t.after(() => h.close());

  const headers = { Authorization: `Bearer ${h.token}` };

  // Empty export returns 404 without fabricating rows.
  assert.equal((await fetch(`${h.base}/v1/token-usage/export`, { headers })).status, 404);

  const nowIso = new Date().toISOString();
  const chatSession: ResearchSessionRecord = {
    id: randomUUID(),
    title: "SECRET NODE TITLE 谱滤波特征值",
    status: "active",
    isFavorite: false,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  await h.store.createResearchSession(chatSession, randomUUID());

  const inputId = randomUUID();
  const outputId = randomUUID();
  const taskId = randomUUID();
  const task: ResearchTaskRecord = {
    id: taskId,
    sessionId: chatSession.id,
    nodeId: chatSession.id,
    inputMessageId: inputId,
    outputMessageId: outputId,
    idempotencyKey: randomUUID(),
    status: "queued",
    retryable: false,
    provider: "deepseek",
    model: "deepseek-chat",
    promptVersion: "direct-chat-v1",
    generationAttempt: 1,
    webSearchMode: "on_demand",
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  await h.store.createResearchTurn(
    chatSession,
    { id: inputId, sessionId: chatSession.id, nodeId: chatSession.id, role: "user", content: "SECRET PROMPT QUESTION", status: "completed", createdAt: nowIso, updatedAt: nowIso },
    { id: outputId, sessionId: chatSession.id, nodeId: chatSession.id, role: "assistant", content: "SECRET ANSWER PROSE", status: "pending", createdAt: nowIso, updatedAt: nowIso },
    task,
  );
  h.store.claimResearchTask(taskId, "deepseek", "deepseek-chat", "direct-chat-v1");
  await h.store.appendDirectChatActivity(taskId, {
    stage: "generating_answer",
    status: "started",
    generationAttempt: 1,
    route: "provider_native",
    usedFallback: false,
    callCount: 0,
    sourceCount: 0,
    elapsedMs: 0,
  });
  await h.store.appendDirectChatActivity(taskId, {
    stage: "generating_answer",
    status: "completed",
    generationAttempt: 1,
    route: "provider_native",
    usedFallback: false,
    callCount: 1,
    sourceCount: 2,
    elapsedMs: 410,
  });
  await h.store.completeResearchTask(taskId, "stop", {
    provider: "deepseek",
    model: "deepseek-chat",
    accessChannel: "direct",
    webSearchRoute: "provider_native",
    usedFallback: false,
  });

  // Document session + translation task
  const docSession: ResearchSessionRecord = {
    id: randomUUID(),
    title: "SECRET DOC TITLE",
    status: "active",
    isFavorite: false,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  await h.store.createResearchSession(docSession, randomUUID());
  const imported = await h.service.researchImports.createImport(
    docSession.id,
    "paper.md",
    "text/markdown",
    Buffer.from("# Spectral\n\nBody"),
    randomUUID(),
  );
  const origSnapId = randomUUID();
  const docRecord: ResearchDocumentRecord = {
    id: randomUUID(),
    sessionId: docSession.id,
    rootNodeId: docSession.id,
    attachmentId: imported.attachment.id,
    importTaskId: imported.task.id,
    originalSnapshotId: origSnapId,
    translationMode: "zh-CN",
    translationGeneration: 1,
    status: "ready",
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  await h.store.createResearchDocument(docRecord);
  const transTaskId = randomUUID();
  await h.store.createResearchDocumentTranslation({
    id: transTaskId,
    documentId: docRecord.id,
    sessionId: docSession.id,
    sourceSnapshotId: origSnapId,
    generation: 1,
    idempotencyKey: randomUUID(),
    model: {
      purpose: "translation",
      apiMode: "openai_chat_completions",
      configurationSource: "default_connection",
      configurationVersion: 1,
      provider: "deepseek",
      model: "deepseek-chat",
    },
    promptVersion: "batch-v4",
    status: "completed",
    retryable: false,
    completedBlockIds: [],
    translatedBlocks: [],
    glossary: [],
    progress: { completedBlocks: 1, totalBlocks: 1 },
    createdAt: nowIso,
    updatedAt: nowIso,
  }, false);

  // Term marker task linked to assistant message
  const markerTaskId = randomUUID();
  await h.store.upsertResearchTermMarkerTask({
    id: markerTaskId,
    sessionId: chatSession.id,
    nodeId: chatSession.id,
    messageId: outputId,
    bodyVersionId: researchBodyVersionId(outputId, "SECRET ANSWER PROSE"),
    generationAttempt: 1,
    attempts: 1,
    fullReviewRequested: true,
    status: "completed",
    retryable: false,
    processedBlockKeys: [],
    markers: [],
    createdAt: nowIso,
    updatedAt: nowIso,
  });

  // Memory task linked to assistant message
  const memTask = h.store.memory!.enqueue({
    id: randomUUID(),
    source: {
      sessionId: chatSession.id,
      nodeId: chatSession.id,
      assistantMessageId: outputId,
      assistantVersion: "av-1",
      assistantUpdatedAt: nowIso,
      userMessageId: inputId,
      userVersion: "uv-1",
      userUpdatedAt: nowIso,
    },
    model: {
      purpose: "auxiliary",
      apiMode: "openai_chat_completions",
      configurationSource: "default_connection",
      configurationVersion: 1,
      provider: "deepseek",
      model: "deepseek-chat",
    },
    promptVersion: "memory-v1",
    status: "completed",
    createdAt: nowIso,
    updatedAt: nowIso,
  });

  const t0 = new Date(Date.now() - 3_000).toISOString();
  const t1 = new Date(Date.now() - 2_000).toISOString();
  const t2 = new Date(Date.now() - 1_000).toISOString();
  const t3 = new Date().toISOString();
  const yesterdayIso = new Date(Date.now() - 2 * 86_400_000).toISOString();

  // Save 7 calls spanning all 6 categories + subscription + unknown cost
  await h.store.saveModelCall(makeModelCall({
    workflowRunId: taskId,
    purpose: "direct_chat",
    inputTokens: 1200,
    outputTokens: 300,
    cacheHitTokens: 200,
    estimatedCostUsd: 0.004,
    createdAt: t0,
  }));
  await h.store.saveModelCall(makeModelCall({
    workflowRunId: taskId,
    purpose: "direct_chat",
    promptVersion: "web-search-query-v2",
    inputTokens: 200,
    outputTokens: 40,
    cacheHitTokens: 0,
    estimatedCostUsd: 0.001,
    createdAt: t1,
  }));
  await h.store.saveModelCall(makeModelCall({
    workflowRunId: markerTaskId,
    purpose: "term_marker_extraction",
    inputTokens: 600,
    outputTokens: 100,
    cacheHitTokens: 0,
    estimatedCostUsd: 0,
    costStatus: "unknown",
    createdAt: t2,
  }));
  await h.store.saveModelCall(makeModelCall({
    workflowRunId: memTask.id,
    purpose: "learning_memory",
    provider: "openai-codex-subscription",
    model: "gpt-5.3-codex",
    inputTokens: 500,
    outputTokens: 80,
    cacheHitTokens: 0,
    estimatedCostUsd: 0,
    costStatus: "unknown",
    createdAt: t3,
  }));
  await h.store.saveModelCall(makeModelCall({
    workflowRunId: chatSession.id,
    purpose: "term_preview",
    inputTokens: 400,
    outputTokens: 150,
    cacheHitTokens: 50,
    estimatedCostUsd: 0.002,
    createdAt: yesterdayIso,
  }));
  await h.store.saveModelCall(makeModelCall({
    workflowRunId: transTaskId,
    purpose: "document_translation",
    inputTokens: 900,
    outputTokens: 450,
    cacheHitTokens: 100,
    estimatedCostUsd: 0.003,
    createdAt: yesterdayIso,
  }));
  await h.store.saveModelCall(makeModelCall({
    purpose: "diagnostic",
    inputTokens: 100,
    outputTokens: 20,
    cacheHitTokens: 0,
    estimatedCostUsd: 0,
    costStatus: "unknown",
    createdAt: yesterdayIso,
  }));

  const overviewRes = await fetch(`${h.base}/v1/token-usage/overview?tzOffsetMinutes=0`, { headers });
  assert.equal(overviewRes.status, 200);
  const overview = await overviewRes.json() as TokenUsageOverviewResponse;
  assert.equal(overview.mode, "local");
  assert.equal(overview.quota, undefined);
  assert.equal(overview.daily.length, 30);
  assert.equal(overview.today.callCount, 4);
  assert.equal(overview.today.totalTokens, 1500 + 240 + 700 + 580);
  assert.equal(overview.today.subscriptionCallCount, 1);
  assert.equal(overview.today.unknownAmountCallCount, 1);
  assert.equal(overview.last7Days.callCount, 7);
  assert.equal(overview.last30Days.callCount, 7);

  const todayKey = new Date().toISOString().slice(0, 10);
  const pastKey = yesterdayIso.slice(0, 10);
  const todayBucket = overview.daily.find((day) => day.date === todayKey)!;
  const pastBucket = overview.daily.find((day) => day.date === pastKey)!;
  const emptyBucket = overview.daily.find((day) => day.callCount === 0)!;
  assert.equal(todayBucket.estimatedUsd, 0.005);
  assert.equal(todayBucket.byCategoryUsd?.chat, 0.005);
  assert.equal(todayBucket.byCategoryUsd?.weak_marker, 0);
  assert.equal(pastBucket.estimatedUsd, 0.005);
  assert.equal(pastBucket.byCategoryUsd?.explanation, 0.002);
  assert.equal(pastBucket.byCategoryUsd?.translation, 0.003);
  assert.equal(pastBucket.byCategoryUsd?.chat, 0);
  assert.equal(emptyBucket.byCategoryUsd?.chat, 0);

  // Filter calls by category & check document root documentId attribution
  const transCallsRes = await fetch(`${h.base}/v1/token-usage/calls?category=translation&tzOffsetMinutes=0`, { headers });
  assert.equal(transCallsRes.status, 200);
  const transCalls = await transCallsRes.json() as TokenUsageLedgerPage;
  assert.equal(transCalls.totalCount, 1);
  assert.equal(transCalls.items[0].category, "translation");
  assert.equal(transCalls.items[0].node?.nodeId, docSession.id);
  assert.equal(transCalls.items[0].node?.documentId, docRecord.id);

  // Validation checks
  assert.equal((await fetch(`${h.base}/v1/token-usage/calls?category=bogus`, { headers })).status, 400);
  assert.equal((await fetch(`${h.base}/v1/token-usage/calls?date=2026-99-99`, { headers })).status, 400);
  assert.equal((await fetch(`${h.base}/v1/token-usage/overview?tzOffsetMinutes=9999`, { headers })).status, 400);

  // Export strictly omits node & node titles + message prose
  const exportRes = await fetch(`${h.base}/v1/token-usage/export`, { headers });
  assert.equal(exportRes.status, 200);
  const exportText = await exportRes.text();
  assert.equal(exportText.includes("clew.token-usage.v1"), true);
  assert.equal(exportText.includes("SECRET NODE TITLE"), false);
  assert.equal(exportText.includes("SECRET DOC TITLE"), false);
  assert.equal(exportText.includes("SECRET PROMPT QUESTION"), false);
  assert.equal(exportText.includes("SECRET ANSWER PROSE"), false);

  // AnswerUsageReceipt on ResearchNodeView combines primary + 3 background calls
  const nodeViewRes = await fetch(`${h.base}/v1/research-nodes/${chatSession.id}`, { headers });
  assert.equal(nodeViewRes.status, 200);
  const nodeView = await nodeViewRes.json() as ResearchNodeView;
  const receipt: AnswerUsageReceipt | undefined = nodeView.answerReceipts?.[outputId];
  assert.ok(receipt, "expected receipt on assistant message");
  assert.equal(receipt.primaryCallCount, 1);
  assert.equal(receipt.backgroundCallCount, 3);
  assert.equal(receipt.calls.length, 4);
  assert.equal(receipt.inputTokens, 1200 + 200 + 600 + 500);
  assert.equal(receipt.outputTokens, 300 + 40 + 100 + 80);
  assert.equal(receipt.amountStatus, "estimated");
  assert.equal(receipt.hasUnknownAmount, true);
  assert.equal(receipt.hasSubscriptionCalls, true);
  assert.equal(receipt.calls[0].isBackground, false);
  assert.equal(receipt.calls[1].purpose, "web_search_query");
  assert.equal(receipt.calls[1].isBackground, true);
});

test("website mode deduplicates physical requests against model_calls and projects quota", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "clew-token-website-"));
  const db = new DatabaseSync(join(root, "accounts.sqlite"));
  db.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;");
  db.exec('CREATE TABLE "user"(id TEXT PRIMARY KEY,email TEXT);');
  migrateWebsite(db);
  const accounts = new WebsiteAccounts(db, []);
  const billing = new WebsiteBilling(db, accounts, { auditPath: join(root, "audit.sqlite") });
  billing.configure({ enabled: true, trialCny: 2, totalBudgetCny: 100 });
  const userId = "user-a";
  db.prepare('INSERT INTO "user" VALUES (?,?)').run(userId, "");
  accounts.ensure({ id: userId, email: "", emailVerified: false });
  billing.ensureWallet(userId);
  billing.grantInitialTrial(userId);

  const store = new SqliteStore(join(root, "user.sqlite"));
  await store.init();
  const auth = new LocalAuth(store);
  const token = randomUUID();
  await auth.registerTrustedToken(token, "website-token-usage");
  const service = new CaptureService(store, join(root, "artifacts"), undefined, {
    autoRunResearchTasks: false,
    autoRunResearchImports: false,
    autoRunRecentOrganization: false,
  });
  service.setTokenUsageExternalSource({
    mode: "website",
    listPhysicalRequests: () => billing.requests({ userId }) as WebsitePhysicalUsageRecord[],
    getQuota: () => billing.view(userId),
  });
  const server = createApiServer(service, auth);
  await listenOnFetchSafePort(server);
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("server did not bind");

  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    billing.close();
    db.close();
    store.close();
    await rm(root, { recursive: true, force: true });
  });

  const nowIso = new Date().toISOString();
  const physicalId = randomUUID();
  const prices = { input: "2", cachedInput: "0.2", output: "3", search: "0", currency: "CNY" };
  const frozen = freezePrice({ providerId: "deepseek", baseUrl: "https://api.deepseek.com", model: "deepseek-chat" }, prices, nowIso);
  const usage = { inputTokens: 10_000, inputCacheHitTokens: 4_000, outputTokens: 2_000 };
  const amount = priceUsage(usage, frozen.prices)!;

  billing.startPhysical(
    userId,
    {
      connectionId: "website-platform",
      connectionVersion: 1,
      providerId: "deepseek",
      authorizationChannel: "api_key",
      fundingSource: "platform",
      price: frozen,
      supplierPrice: frozen,
    },
    {
      physicalRequestId: physicalId,
      requestedModel: "deepseek-chat",
      endpoint: "https://api.deepseek.com/chat/completions",
      createdAt: nowIso,
      status: "started",
      outputTokenEstimate: 0,
      purpose: "direct_chat",
    },
    money(0.05),
  );
  billing.updatePhysical(
    {
      physicalRequestId: physicalId,
      requestedModel: "deepseek-chat",
      returnedModel: "deepseek-chat",
      endpoint: "https://api.deepseek.com/chat/completions",
      createdAt: nowIso,
      completedAt: nowIso,
      status: "completed",
      httpStatus: 200,
      usage,
      usageFinal: true,
      outputTokenEstimate: 2_000,
      purpose: "direct_chat",
    },
    amount,
    amount,
  );

  // Also write matching model_calls row referencing the same physicalRequestId -> MUST NOT double count!
  await store.saveModelCall(makeModelCall({
    physicalRequestIds: [physicalId],
    purpose: "direct_chat",
    inputTokens: 10_000,
    cacheHitTokens: 4_000,
    outputTokens: 2_000,
    estimatedCostUsd: 0.01,
    createdAt: nowIso,
  }));

  const headers = { Authorization: `Bearer ${token}` };
  const overviewRes = await fetch(`http://127.0.0.1:${address.port}/v1/token-usage/overview`, { headers });
  assert.equal(overviewRes.status, 200);
  const overview = await overviewRes.json() as TokenUsageOverviewResponse;
  assert.equal(overview.mode, "website");
  assert.ok(overview.quota, "expected website quota");
  assert.equal(overview.quota.grantedCny, 2);
  assert.equal(overview.today.callCount, 1);
  assert.equal(overview.today.settledCallCount, 1);
  assert.equal(overview.today.settledCny, Math.round((amount.microCny / 1_000_000) * 1_000_000) / 1_000_000);

  const listRes = await fetch(`http://127.0.0.1:${address.port}/v1/token-usage/calls`, { headers });
  const ledger = await listRes.json() as TokenUsageLedgerPage;
  assert.equal(ledger.totalCount, 1);
  assert.equal(ledger.items[0].id, physicalId);
  assert.equal(ledger.items[0].amountStatus, "settled");
  assert.equal(ledger.items[0].fundingSource, "platform");
});

test("receiptsForNode returns primary, marker, preview, memory, and website task_id IS NULL receipts without scanning unrelated tasks or model calls", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "clew-token-receipts-"));
  const accountsDb = new DatabaseSync(join(root, "accounts.sqlite"));
  accountsDb.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;");
  accountsDb.exec('CREATE TABLE "user"(id TEXT PRIMARY KEY,email TEXT);');
  migrateWebsite(accountsDb);
  const accounts = new WebsiteAccounts(accountsDb, []);
  const billing = new WebsiteBilling(accountsDb, accounts, { auditPath: join(root, "audit.sqlite") });
  billing.configure({ enabled: true, trialCny: 5, totalBudgetCny: 100 });
  const userId = "user-receipts";
  accountsDb.prepare('INSERT INTO "user" VALUES (?,?)').run(userId, "");
  accounts.ensure({ id: userId, email: "", emailVerified: false });
  billing.ensureWallet(userId);
  billing.grantInitialTrial(userId);

  const store = new SqliteStore(join(root, "user.sqlite"));
  await store.init();
  const service = new CaptureService(store, join(root, "artifacts"), undefined, {
    autoRunResearchTasks: false,
    autoRunResearchImports: false,
    autoRunRecentOrganization: false,
  });

  let fullPhysicalListCalls = 0;
  service.setTokenUsageExternalSource({
    mode: "website",
    listPhysicalRequests: () => {
      fullPhysicalListCalls += 1;
      return billing.requests({ userId }) as WebsitePhysicalUsageRecord[];
    },
    listPhysicalRequestsByRefs: (refs) => billing.requestsByRefs(userId, refs) as WebsitePhysicalUsageRecord[],
    getQuota: () => billing.view(userId),
  });

  t.after(async () => {
    await service.shutdown();
    billing.close();
    accountsDb.close();
    store.close();
    await rm(root, { recursive: true, force: true });
  });

  const nowIso = new Date().toISOString();
  const t0 = new Date(Date.now() - 4_000).toISOString();
  const t1 = new Date(Date.now() - 3_000).toISOString();
  const t2 = new Date(Date.now() - 2_000).toISOString();
  const t3 = new Date(Date.now() - 1_000).toISOString();

  const session: ResearchSessionRecord = {
    id: randomUUID(),
    title: "Session",
    status: "active",
    isFavorite: false,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  await store.createResearchSession(session, randomUUID());

  const inputId = randomUUID();
  const outputId = randomUUID();
  const taskId = randomUUID();
  const previewId = randomUUID();
  await store.createResearchTurn(
    session,
    { id: inputId, sessionId: session.id, nodeId: session.id, role: "user", content: "q", status: "completed", createdAt: nowIso, updatedAt: nowIso },
    { id: outputId, sessionId: session.id, nodeId: session.id, role: "assistant", content: "answer body", status: "completed", termPreviewId: previewId, createdAt: nowIso, updatedAt: nowIso },
    { id: taskId, sessionId: session.id, nodeId: session.id, inputMessageId: inputId, outputMessageId: outputId, idempotencyKey: randomUUID(), status: "completed", retryable: false, provider: "deepseek", model: "deepseek-chat", promptVersion: "direct-chat-v1", generationAttempt: 1, createdAt: nowIso, updatedAt: nowIso },
  );

  // Unrelated node and task in the same DB to ensure isolation.
  const otherSession: ResearchSessionRecord = {
    id: randomUUID(),
    title: "Other",
    status: "active",
    isFavorite: false,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  await store.createResearchSession(otherSession, randomUUID());
  const otherInputId = randomUUID();
  const otherOutputId = randomUUID();
  const otherTaskId = randomUUID();
  await store.createResearchTurn(
    otherSession,
    { id: otherInputId, sessionId: otherSession.id, nodeId: otherSession.id, role: "user", content: "oq", status: "completed", createdAt: nowIso, updatedAt: nowIso },
    { id: otherOutputId, sessionId: otherSession.id, nodeId: otherSession.id, role: "assistant", content: "oa", status: "completed", createdAt: nowIso, updatedAt: nowIso },
    { id: otherTaskId, sessionId: otherSession.id, nodeId: otherSession.id, inputMessageId: otherInputId, outputMessageId: otherOutputId, idempotencyKey: randomUUID(), status: "completed", retryable: false, provider: "deepseek", model: "deepseek-chat", promptVersion: "direct-chat-v1", generationAttempt: 1, createdAt: nowIso, updatedAt: nowIso },
  );

  const markerTaskId = randomUUID();
  await store.upsertResearchTermMarkerTask({
    id: markerTaskId,
    sessionId: session.id,
    nodeId: session.id,
    messageId: outputId,
    bodyVersionId: researchBodyVersionId(outputId, "answer body"),
    generationAttempt: 1,
    attempts: 1,
    fullReviewRequested: true,
    status: "completed",
    retryable: false,
    processedBlockKeys: [],
    markers: [],
    createdAt: nowIso,
    updatedAt: nowIso,
  });

  const memTask = store.memory!.enqueue({
    id: randomUUID(),
    source: {
      sessionId: session.id,
      nodeId: session.id,
      assistantMessageId: outputId,
      assistantVersion: "av-1",
      assistantUpdatedAt: nowIso,
      userMessageId: inputId,
      userVersion: "uv-1",
      userUpdatedAt: nowIso,
    },
    model: {
      purpose: "auxiliary",
      apiMode: "openai_chat_completions",
      configurationSource: "default_connection",
      configurationVersion: 1,
      provider: "deepseek",
      model: "deepseek-chat",
    },
    promptVersion: "memory-v1",
    status: "completed",
    createdAt: nowIso,
    updatedAt: nowIso,
  });

  const prices = { input: "2", cachedInput: "0.2", output: "3", search: "0", currency: "CNY" };
  const frozen = freezePrice({ providerId: "deepseek", baseUrl: "https://api.deepseek.com", model: "deepseek-chat" }, prices, nowIso);
  const recordPhysical = (physicalRequestId: string, workflowRunId: string | undefined, purpose: string, createdAt: string, inputTokens: number, outputTokens: number) => {
    const usage = { inputTokens, inputCacheHitTokens: 0, outputTokens };
    const amount = priceUsage(usage, frozen.prices)!;
    billing.startPhysical(userId, {
      connectionId: "website-platform",
      connectionVersion: 1,
      providerId: "deepseek",
      authorizationChannel: "api_key",
      fundingSource: "platform",
      price: frozen,
      supplierPrice: frozen,
    }, {
      physicalRequestId,
      ...(workflowRunId ? { workflowRunId } : {}),
      requestedModel: "deepseek-chat",
      endpoint: "https://api.deepseek.com/chat/completions",
      createdAt,
      status: "started",
      outputTokenEstimate: 0,
      purpose,
    }, money(0.05));
    billing.updatePhysical({
      physicalRequestId,
      ...(workflowRunId ? { workflowRunId } : {}),
      requestedModel: "deepseek-chat",
      returnedModel: "deepseek-chat",
      endpoint: "https://api.deepseek.com/chat/completions",
      createdAt,
      completedAt: createdAt,
      status: "completed",
      httpStatus: 200,
      usage,
      usageFinal: true,
      outputTokenEstimate: outputTokens,
      purpose,
    }, amount, amount);
  };

  // Primary call has task_id IS NULL on website billing, linked via physicalRequestId in local model_calls.
  const primaryPhysicalId = randomUUID();
  recordPhysical(primaryPhysicalId, undefined, "direct_chat", t0, 1000, 200);
  await store.saveModelCall(makeModelCall({
    workflowRunId: taskId,
    physicalRequestIds: [primaryPhysicalId],
    purpose: "direct_chat",
    inputTokens: 1000,
    outputTokens: 200,
    cacheHitTokens: 0,
    createdAt: t0,
  }));

  // Preview call recorded in website billing via workflowRunId = previewId.
  const previewPhysicalId = randomUUID();
  recordPhysical(previewPhysicalId, previewId, "term_preview", t1, 300, 90);

  // Marker and memory calls recorded in local model_calls.
  await store.saveModelCall(makeModelCall({
    workflowRunId: markerTaskId,
    purpose: "term_marker_extraction",
    inputTokens: 400,
    outputTokens: 50,
    cacheHitTokens: 0,
    costStatus: "unknown",
    estimatedCostUsd: 0,
    createdAt: t2,
  }));
  await store.saveModelCall(makeModelCall({
    workflowRunId: memTask.id,
    purpose: "learning_memory",
    inputTokens: 250,
    outputTokens: 40,
    cacheHitTokens: 0,
    costStatus: "unknown",
    estimatedCostUsd: 0,
    createdAt: t3,
  }));

  // Unrelated model call on otherTaskId.
  await store.saveModelCall(makeModelCall({
    workflowRunId: otherTaskId,
    purpose: "direct_chat",
    inputTokens: 9999,
    outputTokens: 9999,
    createdAt: nowIso,
  }));

  const fullEventsSpy = t.mock.method(store, "listResearchTaskEvents");
  const fullCallsSpy = t.mock.method(store, "listModelCalls");

  const view = await service.getResearchNodeView(session.id);

  assert.equal(fullEventsSpy.mock.callCount(), 0, "must not call listResearchTaskEvents during getResearchNodeView");
  assert.equal(fullCallsSpy.mock.callCount(), 0, "must not call full listModelCalls during getResearchNodeView");
  assert.equal(fullPhysicalListCalls, 0, "must not call full listPhysicalRequests when listPhysicalRequestsByRefs is available");

  const receipt = view.answerReceipts?.[outputId];
  assert.ok(receipt, "expected receipt on assistant message");
  assert.equal(receipt.calls.length, 4);
  assert.equal(receipt.primaryCallCount, 2);
  assert.equal(receipt.backgroundCallCount, 2);
  assert.equal(receipt.inputTokens, 1000 + 300 + 400 + 250);
  assert.equal(receipt.outputTokens, 200 + 90 + 50 + 40);
  assert.equal(receipt.amountStatus, "settled");
  assert.deepEqual(new Set(receipt.calls.map((c) => c.category)), new Set(["chat", "explanation", "weak_marker", "knowledge"]));
  assert.ok(receipt.calls.some((c) => c.id === primaryPhysicalId && c.amountStatus === "settled"));
  assert.ok(receipt.calls.some((c) => c.id === previewPhysicalId && c.category === "explanation" && !c.isBackground));
});

test("TokenUsageService preserves aborted_estimated status and estimated settlement amount without degrading to unknown", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  h.service.setTokenUsageExternalSource({
    mode: "website",
    listPhysicalRequests: () => [
      {
        physicalRequestId: "phys-aborted-est-1",
        requestedModel: "deepseek-flash",
        createdAt: new Date().toISOString(),
        completedAt: new Date().toISOString(),
        purpose: "direct_chat",
        status: "aborted_estimated",
        reasonCode: "user_cancelled_mid_stream",
        fundingSource: "platform",
        amountBasis: "estimated_settlement",
        userSettlementAmount: { cny: "0.0042", microCny: 4200 },
        userChargedCny: 0.0042,
        reservedCny: 0,
      },
    ],
    getQuota: () => ({
      grantedCny: 1,
      spentCny: 0.0042,
      reservedCny: 0,
      availableCny: 0.9958,
      reconciliationPending: false,
      platformAvailable: true,
    }),
  });
  const res = await fetch(`${h.base}/v1/token-usage/calls`, { headers: { Authorization: `Bearer ${h.token}` } });
  assert.equal(res.status, 200);
  const page = await res.json() as TokenUsageLedgerPage;
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0]!.status, "aborted_estimated");
  assert.equal(page.items[0]!.amountStatus, "settled");
  assert.equal(page.items[0]!.amountCny, 0.0042);
});
