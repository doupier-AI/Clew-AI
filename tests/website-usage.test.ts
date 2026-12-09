import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { WebsiteAccounts } from "../apps/api/dist/website/accounts.js";
import { WebsiteBilling } from "../apps/api/dist/website/billing.js";
import { officialDeepSeekPrices } from "../apps/api/dist/website/deepseek-prices.js";
import { WebsiteMeter } from "../apps/api/dist/website/meter.js";
import { listOfficialPriceCatalog } from "../apps/api/dist/website/price-catalog.js";
import { freezePrice, priceUsage, validatePrices } from "../apps/api/dist/website/pricing.js";
import { UsageAudit } from "../apps/api/dist/website/usage-audit.js";
import { createAbortReason, instrumentModelFetch, ModelGateway, ModelProviderAbortedError, ModelProviderHttpError, ModelProviderTimeoutError, physicalUsage, rethrowStreamError, sanitizeSensitiveText, type ModelProvider } from "@clew/model-gateway";
import { activityReasonCode } from "../apps/api/dist/direct-chat.js";
import { isFatalToolExecutionError } from "../apps/api/dist/direct-chat-tools.js";
import type { ProviderProfile } from "@clew/capture-contracts";

const profile: ProviderProfile = { id: "website-platform", providerId: "deepseek", displayName: "Platform", baseUrl: "https://api.deepseek.com", model: "deepseek-flash", enabled: true, credentialConfigured: true, configurationVersion: 2, createdAt: "2026-01-01", updatedAt: "2026-01-01" };
const prices = { input: 2, cachedInput: 0.04, output: 8, search: 0.005 };
function setup(auditPath?: string, testRunId?: string) {
  const db = new DatabaseSync(":memory:"); db.exec('CREATE TABLE "user"(id TEXT PRIMARY KEY,email TEXT); INSERT INTO "user" VALUES (\'alice\',\'alice@example.com\');');
  const accounts = new WebsiteAccounts(db); accounts.ensure({ id: "alice", email: "alice@example.com", emailVerified: true });
  const billing = new WebsiteBilling(db, accounts, { auditPath, testRunId, instanceId: "test-instance" });
  billing.configure({ enabled: true, trialCny: 10, totalBudgetCny: 20 }); billing.grantInitialTrial("alice");
  return { db, billing, meter: new WebsiteMeter(billing, "alice", () => new AbortController().signal, { model: profile.model, prices }) };
}

test("subscription requests preserve physical usage without inventing API prices or wallet charges", async () => {
  const { db, billing } = setup();
  try {
    const subscription = { ...profile, id: "own-codex", providerId: "openai-codex-subscription", baseUrl: "https://chatgpt.com/backend-api/codex", model: "controlled-codex" };
    const meter = new WebsiteMeter(billing, "alice", () => new AbortController().signal, undefined, () => ({ source: "personal", authorizationChannel: "codex_subscription" }));
    const transport = instrumentModelFetch(async () => Response.json({ model: subscription.model, usage: { input_tokens: 11, output_tokens: 7 } }));
    const provider: ModelProvider = { name: subscription.providerId, physicalRequestsInstrumented: true, async complete(request) {
      await (await transport(subscription.baseUrl + "/responses", { method: "POST", body: JSON.stringify({ model: request.model }) })).json();
      return { content: "Connected", model: request.model, usage: { inputTokens: 11, outputTokens: 7 } };
    } };
    await new ModelGateway(meter.provider(provider, subscription), { model: subscription.model }).runDiagnosticPrompt({ system: "Reply", user: "Hello" }, { thinking: false, context: { purpose: "subscription-test" } });
    const [record] = billing.requests() as any[];
    assert.equal(record.fundingSource, "subscription"); assert.equal(record.authorizationChannel, "codex_subscription");
    assert.equal(record.amountBasis, "subscription"); assert.equal(record.price, undefined); assert.equal(record.supplierUsageAmount, undefined);
    assert.deepEqual(record.usage, { inputTokens: 11, outputTokens: 7 }); assert.equal(record.userChargedCny, 0);
    assert.equal(billing.view("alice").spentCny, 0); assert.equal(billing.view("alice").reservedCny, 0);
  } finally { billing.close(); db.close(); }
});
test("each adapter-internal HTTP request has an independent ID, frozen price and exactly one debit", async () => {
  const root = await mkdtemp(join(tmpdir(), "clew-usage-test-"));
  const file = join(root, "audit.sqlite");
  const { db, billing, meter } = setup(file);
  try {
    const transport = instrumentModelFetch(async () => Response.json({ model: profile.model, usage: { prompt_tokens: 100, completion_tokens: 10, prompt_cache_hit_tokens: 20 } }));
    const provider: ModelProvider = { name: "physical", physicalRequestsInstrumented: true, async complete(request) {
      for (let i = 0; i < 2; i++) await (await transport("https://api.deepseek.com/responses", { method: "POST", body: JSON.stringify({ model: request.model, input: `stage ${i}` }) })).json();
      return { content: "ok", model: request.model, usage: { inputTokens: 200, outputTokens: 20, inputCacheHitTokens: 40 } };
    } };
    let ids: string[] | undefined;
    const gateway = new ModelGateway(meter.provider(provider, profile), { model: profile.model, onCall(event) { ids = event.physicalRequestIds; } });
    await gateway.runDiagnosticPrompt({ system: "Translate", user: "Hello" }, { thinking: false, context: { workflowRunId: "task", workflowStepId: "batch" } });
    assert.equal(new Set(ids).size, 2);
    const expected = 2 * priceUsage({ inputTokens: 100, outputTokens: 10, inputCacheHitTokens: 20 }, prices)!.microCny;
    assert.equal(billing.view("alice").spentCny, expected / 1e6);
    billing.flushAudit(); billing.flushAudit();
    const records = billing.requests({ taskId: "task" }) as any[];
    assert.equal(records.length, 2);
    assert.deepEqual(new Set(records.map(r => r.physicalRequestId)), new Set(ids));
    assert.ok(records.every(r => r.status === "completed" && r.connectionVersion === 2 && r.price.id && r.supplierUsageAmount.original === "0.0002408"));
    const payload = JSON.stringify(records);
    assert.equal(payload.includes("Translate"), false); assert.equal(payload.includes("stage 0"), false);
  } finally { billing.close(); db.close(); await rm(root, { recursive: true, force: true }); }
});
test("final streamed usage persists before consumer cancellation; a streamed 402 is not a free rejection", async () => {
  for (const final of [true, false]) {
    const { db, billing, meter } = setup();
    try {
      const transport = instrumentModelFetch(async () => new Response(`data: ${JSON.stringify(final ? { type: "response.completed", response: { model: profile.model, usage: { input_tokens: 10, output_tokens: 5 } } } : { type: "error", error: { status: 402 } })}\n\n`, { headers: { "content-type": "text/event-stream" } }));
      const provider: ModelProvider = { name: "stream", physicalRequestsInstrumented: true, async complete(request) {
        const response = await transport("https://api.deepseek.com/responses", { method: "POST", body: JSON.stringify({ model: request.model, stream: true, input: "hello" }) });
        const reader = response.body!.getReader(); await reader.read(); await reader.cancel();
        throw new Error("consumer cancelled");
      } };
      await assert.rejects(meter.provider(provider, profile).complete({ prompt: "hello", model: profile.model }), /cancelled/);
      const [record] = billing.requests() as any[];
      assert.equal(record.status, final ? "completed" : "unknown");
      assert.equal(billing.view("alice").spentCny, final ? 0.00006 : 0);
      assert.equal(billing.view("alice").reconciliationPending, !final);
      assert.ok(billing.view("alice").availableCny > 0);
    } finally { billing.close(); db.close(); }
  }
});
test("HTTP 402 releases its reservation and test requests never debit a real wallet", async () => {
  for (const isTest of [false, true]) {
    const { db, billing, meter } = setup(undefined, isTest ? "probe-run" : undefined);
    try {
      const transport = instrumentModelFetch(async () => isTest ? Response.json({ usage: { prompt_tokens: 100, completion_tokens: 100 } }) : new Response("insufficient credit", { status: 402 }));
      const provider: ModelProvider = { name: "physical", physicalRequestsInstrumented: true, async complete(request) {
        const response = await transport("https://api.deepseek.com/chat/completions", { method: "POST", body: JSON.stringify({ model: request.model }) });
        if (response.ok) await response.json();
        return { model: request.model, content: "ok" };
      } };
      await meter.provider(provider, profile).complete({ model: profile.model, prompt: "hello" });
      assert.equal(billing.view("alice").spentCny, 0); assert.equal(billing.view("alice").reservedCny, 0);
      const [record] = billing.requests() as any[];
      assert.equal(record.status, isTest ? "completed" : "rejected");
      if (isTest) assert.equal(record.supplierUsageAmount.cny, "0.001");
    } finally { billing.close(); db.close(); }
  }
});
test("cache writes, currency conversion and rounding retain exact amounts", () => {
  const usage = physicalUsage({ usage: { input_tokens: 10, output_tokens: 3, cache_read_input_tokens: 20, cache_creation_input_tokens: 30, cache_creation: { ephemeral_5m_input_tokens: 20, ephemeral_1h_input_tokens: 10 } } })!;
  assert.equal(usage.inputTokens, 60); assert.equal(usage.inputCacheMissTokens, 10);
  const amount = priceUsage(usage, { input: "1", cachedInput: "0.1", output: "2", search: "0", cacheWrite5m: "1.25", cacheWrite1h: "2", currency: "USD", cnyPerUnit: "7.123" })!;
  assert.equal(amount.original, "0.000063"); assert.equal(amount.cny, "0.000448749");
  assert.equal(amount.microCny, 449); assert.equal(amount.roundingCny, "0.000000251");
  assert.equal(priceUsage(usage, prices), undefined);
});
test("request-start prices freeze peak and weekend classification while remaining compatible with legacy schedule metadata", () => {
  const legacySchedule = { kind: "deepseek" as const, holidays: ["2026-10-01"], years: [2026] };
  const identity = { providerId: "deepseek", baseUrl: profile.baseUrl, model: profile.model };
  const peak = freezePrice(identity, { ...prices, schedule: legacySchedule }, "2026-11-24T01:00:00Z");
  assert.equal(peak.period, "peak"); assert.equal(peak.prices.input, 2);
  assert.deepEqual(peak.prices.schedule, { kind: "deepseek" });
  for (const date of ["2026-11-24T04:00:00Z", "2026-11-28T01:00:00Z", "2027-01-02T01:00:00Z"]) {
    const price = freezePrice(identity, { ...prices, schedule: legacySchedule }, date);
    assert.equal(price.period, "off_peak"); assert.equal(price.prices.input, "1");
  }
  // 2026-10-01 (Thu) and 2027-01-01 (Fri) are weekdays: simplified Mon-Fri rule treats 09:00 UTC+8 as peak without holiday calendar lookup or year cutoff.
  assert.equal(freezePrice(identity, { ...prices, schedule: legacySchedule }, "2026-10-01T01:00:00Z").period, "peak");
  assert.equal(freezePrice(identity, { ...prices, schedule: legacySchedule }, "2027-01-01T01:00:00Z").period, "peak");
  assert.notEqual(freezePrice(identity, { ...prices, input: 3 }, peak.capturedAt).id, peak.id);
  assert.equal(peak.prices.input, 2);
});

test("unknown charges retain only their current hold; bill evidence, frozen-price settlement and refunds are atomic and idempotent", () => {
  const { db, billing } = setup();
  try {
    const record = { physicalRequestId: "uncertain", requestedModel: profile.model, endpoint: profile.baseUrl, createdAt: new Date().toISOString(), status: "started" as const, outputTokenEstimate: 0 };
    const price = freezePrice({ providerId: profile.providerId, baseUrl: profile.baseUrl, model: profile.model }, prices);
    billing.startPhysical("alice", { connectionId: profile.id, connectionVersion: 2, providerId: profile.providerId, fundingSource: "platform", authorizationChannel: "api_key", price }, record, 20_000);
    billing.reservePhysical(record, 40_000);
    billing.updatePhysical({ ...record, status: "unknown" });
    assert.equal((billing.requests()[0] as any).reservedCny, 0.04);
    assert.equal(billing.view("alice").availableCny, 9.96);
    const other = billing.admit("alice", "platform", profile.model, 10_000);
    billing.settle(other, 0);
    const bill = { eventId: "bill-only", evidence: "supplier invoice row 7", original: "0.03" };
    billing.reconcile(record.physicalRequestId, bill); billing.reconcile(record.physicalRequestId, bill);
    assert.equal(billing.view("alice").reservedCny, 0.04);
    assert.equal(billing.view("alice").spentCny, 0);
    const evidenced = { ...bill, eventId: "bill-with-usage", usage: { inputTokens: 1000, outputTokens: 1000 } };
    billing.reconcile(record.physicalRequestId, evidenced); billing.reconcile(record.physicalRequestId, evidenced);
    assert.equal(billing.view("alice").spentCny, 0.01);
    assert.equal(billing.view("alice").reservedCny, 0);
    assert.equal((billing.requests()[0] as any).platformDifferenceCny, 0.02);
    billing.reconcile(record.physicalRequestId, { ...bill, eventId: "corrected-bill", original: "0.04", usage: { inputTokens: 2000, outputTokens: 2000 } });
    assert.equal(billing.view("alice").spentCny, 0.01, "settled user prices are never retrospectively increased");
    const refund = { eventId: "refund-1", evidence: "verified duplicate content", amountCny: "0.004" };
    billing.refund(record.physicalRequestId, refund); billing.refund(record.physicalRequestId, refund);
    assert.equal(billing.view("alice").spentCny, 0.006);
    assert.equal((billing.requests()[0] as any).platformDifferenceCny, 0.034);
    assert.throws(() => billing.refund(record.physicalRequestId, { ...refund, amountCny: "0.005" }), /标识/);
    assert.throws(() => billing.refund(record.physicalRequestId, { ...refund, eventId: "too-much", amountCny: "0.007" }), /超过/);
  } finally { billing.close(); db.close(); }
});

test("an absent supplier price stays unknown even when the user settlement price is known", () => {
  const { db, billing } = setup();
  try {
    const record = { physicalRequestId: "unknown-supplier", requestedModel: profile.model, endpoint: profile.baseUrl, createdAt: new Date().toISOString(), status: "started" as const, outputTokenEstimate: 0 };
    billing.startPhysical("alice", { connectionId: profile.id, connectionVersion: 2, providerId: profile.providerId, fundingSource: "platform", authorizationChannel: "api_key" }, record, 100);
    billing.updatePhysical({ ...record, status: "completed", usageFinal: true }, priceUsage({ inputTokens: 100, outputTokens: 100 }, prices));
    const saved = billing.requests()[0] as any;
    assert.equal(saved.supplierUsageAmount, undefined); assert.equal(saved.platformDifferenceCny, undefined);
    assert.equal(billing.view("alice").spentCny, 0.001);
  } finally { billing.close(); db.close(); }
});

test("invalid request-start price is audited as not sent and malformed prices are rejected", async () => {
  const { db, billing } = setup(); let sent = false;
  try {
    const meter = new WebsiteMeter(billing, "alice", () => new AbortController().signal, { model: profile.model, prices: { ...prices, effectiveFrom: "9999-01-01T00:00:00Z" } });
    const transport = instrumentModelFetch(async () => { sent = true; return Response.json({}); });
    const provider: ModelProvider = { name: "test", physicalRequestsInstrumented: true, async complete(request) { await transport(`${profile.baseUrl}/chat/completions`, { method: "POST", body: JSON.stringify({ model: request.model }) }); return { model: request.model, content: "" }; } };
    await assert.rejects(meter.provider(provider, profile).complete({ prompt: "", model: profile.model }), /effective/);
    assert.equal(sent, false); assert.equal((billing.requests()[0] as any).status, "local_rejected");
    for (const invalid of [{ tools: [] }, { currency: 10 }, { effectiveFrom: "bad" }, { schedule: { kind: "deepseek", years: [], holidays: ["2026-99-99"] } }, { input: "1e1000000" }]) assert.throws(() => validatePrices({ ...prices, ...invalid } as any));
  } finally { billing.close(); db.close(); }
});

test("durable audit accepts repeated and out-of-order events without changing newer balances or requests", async () => {
  const root = await mkdtemp(join(tmpdir(), "clew-audit-order-")), file = join(root, "audit.sqlite");
  let audit = new UsageAudit(file);
  try {
    const data = { physicalRequestId: "r", instanceId: "one", environment: "test", userId: "alice", requestedModel: profile.model, workflowRunId: "task" };
    const final = { id: "final", request_id: "r", payload: JSON.stringify({ ...data, status: "completed", revision: 3, userChargedCny: 0.01 }) };
    audit.collect(final); audit.collect({ id: "started", request_id: "r", payload: JSON.stringify({ ...data, status: "started", revision: 1 }) });
    audit.close(); audit = new UsageAudit(file); audit.collect(final);
    assert.equal(audit.list().length, 1); assert.equal((audit.list()[0] as any).userChargedCny, 0.01);
  } finally { audit.close(); await rm(root, { recursive: true, force: true }); }
});

test("native Responses search counts completed tool IDs once and official DeepSeek adds no per-tool surcharge", async () => {
  for (const deepseek of [true, false]) {
    const { db, billing } = setup();
    try {
      const modelProfile = { ...profile, providerId: deepseek ? "deepseek" : "openai", baseUrl: deepseek ? "https://api.deepseek.com" : "https://api.openai.com" };
      const meter = new WebsiteMeter(billing, "alice", () => new AbortController().signal, { model: profile.model, prices: { ...prices, tools: { web_search: "0.01" } } });
      const item = { type: "web_search_call", id: "search-one", status: "completed" };
      const transport = instrumentModelFetch(async () => new Response(`data: ${JSON.stringify({ type: "response.output_item.done", item })}\n\ndata: ${JSON.stringify({ type: "response.completed", response: { usage: { input_tokens: 100, output_tokens: 100 }, output: [item] } })}\n\n`, { headers: { "content-type": "text/event-stream" } }));
      const provider: ModelProvider = { name: "responses", physicalRequestsInstrumented: true, async complete(request) { await (await transport(`${modelProfile.baseUrl}/responses`, { method: "POST", body: JSON.stringify({ model: request.model, stream: true }) })).text(); return { model: request.model, content: "done" }; } };
      await meter.provider(provider, modelProfile).complete({ prompt: "", model: profile.model });
      assert.equal(billing.view("alice").spentCny, deepseek ? 0.001 : 0.011);
      assert.equal((billing.requests()[0] as any).nativeToolRequests.web_search, 1);
    } finally { billing.close(); db.close(); }
  }
});

test("DeepSeek official pricing simplifies to Mon-Fri peak/off-peak without holiday arrays and works seamlessly in 2028+", () => {
  const identity = { providerId: "deepseek", baseUrl: profile.baseUrl, model: "deepseek-flash" };
  const simple = officialDeepSeekPrices("https://api.deepseek.com", "deepseek-flash", "2028-06-01T01:00:00Z")!;
  assert.ok(simple);
  assert.deepEqual(simple.schedule, { kind: "deepseek" });
  assert.equal("holidays" in (simple.schedule ?? {}), false);
  assert.equal("workdays" in (simple.schedule ?? {}), false);
  assert.equal("years" in (simple.schedule ?? {}), false);

  // 2028-06-01 (Thu) 09:00 UTC+8 = peak; 13:00 UTC+8 = off_peak; 2028-06-03 (Sat) 09:00 UTC+8 = off_peak
  assert.equal(freezePrice(identity, simple, "2028-06-01T01:00:00Z").period, "peak");
  assert.equal(freezePrice(identity, simple, "2028-06-01T05:00:00Z").period, "off_peak");
  assert.equal(freezePrice(identity, simple, "2028-06-03T01:00:00Z").period, "off_peak");
  assert.equal(freezePrice(identity, simple, "2028-06-04T01:00:00Z").period, "off_peak");

  // Legacy payloads containing calendar arrays still validate strictly if provided.
  assert.throws(() => validatePrices({ ...prices, schedule: { kind: "deepseek", years: [2026], holidays: [], workdays: ["2026-02-29"] } }));
  assert.throws(() => validatePrices({ ...prices, schedule: { kind: "deepseek", years: [2026], holidays: [], workdays: "2026-01-04" as any } }));
  const legacyPrices = { ...simple, effectiveFrom: undefined, schedule: { kind: "deepseek" as const, holidays: ["2026-01-01"], workdays: ["2026-01-04"], years: [2026] } };
  const frozenLegacy = freezePrice(identity, legacyPrices, "2026-01-05T01:00:00Z");
  assert.equal(frozenLegacy.period, "peak");
  assert.deepEqual(frozenLegacy.prices.schedule, { kind: "deepseek" });
});

test("official price catalog defines DeepSeek $0 tools, OpenAI/Anthropic $0.01 search pricing, and preserves proxy reservation holds", async () => {
  const ds = officialDeepSeekPrices("https://api.deepseek.com", "deepseek-flash", "2026-11-24T12:00:00.000Z")!;
  assert.deepEqual(ds.tools, { web_search: "0", web_search_requests: "0", web_fetch_requests: "0" });

  const openaiEntries = listOfficialPriceCatalog("openai");
  assert.equal(openaiEntries.length, 3);
  for (const entry of openaiEntries) {
    assert.equal(entry.prices.tools?.web_search, "0.01");
  }
  const anthropicEntries = listOfficialPriceCatalog("anthropic");
  assert.equal(anthropicEntries.length, 4);
  for (const entry of anthropicEntries) {
    assert.equal(entry.prices.tools?.web_search_requests, "0.01");
  }
  for (const providerId of ["dashscope", "moonshot", "zhipu"]) {
    for (const entry of listOfficialPriceCatalog(providerId)) {
      assert.equal(entry.prices.tools, undefined);
    }
  }

  const openaiAmount = priceUsage({ inputTokens: 0, outputTokens: 0, toolRequests: { web_search: 2 } }, openaiEntries[0]!.prices)!;
  assert.equal(openaiAmount.original, "0.02");
  assert.equal(openaiAmount.cny, "0.145");
  const anthropicAmount = priceUsage({ inputTokens: 0, outputTokens: 0, toolRequests: { web_search_requests: 1 } }, anthropicEntries[0]!.prices)!;
  assert.equal(anthropicAmount.original, "0.01");
  assert.equal(anthropicAmount.cny, "0.0725");

  // Proxy without tool pricing must leave tool price undefined so reservation stays held as unknown.
  const { db, billing } = setup();
  try {
    const proxyProfile = { ...profile, providerId: "custom", baseUrl: "https://proxy.example/v1", model: "gpt-4.1-mini" };
    const proxyPriceWithoutTools = { input: "0.40", cachedInput: "0.10", output: "1.60", search: "0", currency: "USD", cnyPerUnit: "7.25" };
    const meter = new WebsiteMeter(billing, "alice", () => new AbortController().signal, { model: proxyProfile.model, prices: proxyPriceWithoutTools });
    const item = { type: "web_search_call", id: "proxy-search-1", status: "completed" };
    const transport = instrumentModelFetch(async () => new Response(
      `data: ${JSON.stringify({ type: "response.completed", response: { usage: { input_tokens: 10, output_tokens: 5 }, output: [item] } })}\n\n`,
      { headers: { "content-type": "text/event-stream" } },
    ));
    const provider: ModelProvider = {
      name: "proxy",
      physicalRequestsInstrumented: true,
      async complete(request) {
        await (await transport(`${proxyProfile.baseUrl}/responses`, { method: "POST", body: JSON.stringify({ model: request.model, stream: true }) })).text();
        return { model: request.model, content: "done" };
      },
    };
    await meter.provider(provider, proxyProfile).complete({ prompt: "hello", model: proxyProfile.model });
    assert.equal(billing.view("alice").reconciliationPending, true);
    assert.ok(billing.view("alice").reservedCny > 0);
  } finally { billing.close(); db.close(); }
});

test("HTTP 413 and 451 release reservation as rejected while 408 and 529 remain unknown", async () => {
  for (const [status, expectRejected] of [[413, true], [451, true], [408, false], [529, false]] as const) {
    // 1. Instrumented HTTP path (physical-call.ts)
    {
      const { db, billing, meter } = setup();
      try {
        const transport = instrumentModelFetch(async () => new Response("error", { status }));
        const provider: ModelProvider = {
          name: "physical",
          physicalRequestsInstrumented: true,
          async complete(request) {
            const response = await transport("https://api.deepseek.com/chat/completions", { method: "POST", body: JSON.stringify({ model: request.model, input: "hello" }) });
            if (!response.ok) throw new ModelProviderHttpError(`HTTP ${status}`, status);
            return { model: request.model, content: "ok" };
          },
        };
        await assert.rejects(meter.provider(provider, profile).complete({ model: profile.model, prompt: "hello" }));
        const [record] = billing.requests() as any[];
        assert.equal(record.status, expectRejected ? "rejected" : "unknown");
        assert.equal(billing.view("alice").reconciliationPending, !expectRejected);
        assert.equal(billing.view("alice").reservedCny === 0, expectRejected);
      } finally { billing.close(); db.close(); }
    }

    // 2. Controlled in-memory provider path (meter.ts)
    {
      const { db, billing, meter } = setup();
      try {
        const provider: ModelProvider = {
          name: "in-memory",
          async complete() { throw new ModelProviderHttpError(`HTTP ${status}`, status); },
        };
        await assert.rejects(meter.provider(provider, profile).complete({ model: profile.model, prompt: "hello" }));
        assert.equal(billing.view("alice").reconciliationPending, !expectRejected);
        assert.equal(billing.view("alice").reservedCny === 0, expectRejected);
      } finally { billing.close(); db.close(); }
    }
  }
});

test("user_cancel and idle_timeout settle as aborted_estimated without burning globalBudget, pre-send aborts are free rejected, and server_shutdown remains unknown", async () => {
  // 1. Pre-send abort -> rejected (aborted_before_stream), zero cost
  {
    const { db, billing, meter } = setup();
    try {
      let dispatched = false;
      const transport = instrumentModelFetch(async () => { dispatched = true; return Response.json({}); });
      const provider: ModelProvider = {
        name: "physical",
        physicalRequestsInstrumented: true,
        async complete(request) {
          await transport("https://api.deepseek.com/chat/completions", { method: "POST", body: JSON.stringify({ model: request.model }), signal: request.signal });
          return { model: request.model, content: "" };
        },
      };
      const controller = new AbortController();
      controller.abort(createAbortReason("user_cancel", "cancelled before dispatch"));
      await assert.rejects(meter.provider(provider, profile).complete({ model: profile.model, prompt: "hello", signal: controller.signal }));
      assert.equal(dispatched, false);
      const [record] = billing.requests() as any[];
      assert.equal(record.status, "rejected");
      assert.equal(record.reasonCode, "aborted_before_stream");
      assert.equal(billing.view("alice").spentCny, 0);
      assert.equal(billing.view("alice").reservedCny, 0);
    } finally { billing.close(); db.close(); }
  }

  // 2. Post-send prefill cancel -> aborted_estimated (user_cancelled_during_prefill), debits user input reserve, spares globalAvailable
  {
    const { db, billing, meter } = setup();
    try {
      const beforeGlobal = billing.globalAvailable();
      const transport = instrumentModelFetch(async (_input, init) => {
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new Error("aborted")), { once: true });
        });
      });
      const provider: ModelProvider = {
        name: "physical",
        physicalRequestsInstrumented: true,
        async complete(request) {
          await transport("https://api.deepseek.com/chat/completions", { method: "POST", body: JSON.stringify({ model: request.model }), signal: request.signal });
          return { model: request.model, content: "" };
        },
      };
      const controller = new AbortController();
      const pending = meter.provider(provider, profile).complete({ model: profile.model, prompt: "长提示词".repeat(100), signal: controller.signal });
      setTimeout(() => controller.abort(createAbortReason("user_cancel", "user stopped during prefill")), 15);
      await assert.rejects(pending);
      const [record] = billing.requests() as any[];
      assert.equal(record.status, "aborted_estimated");
      assert.equal(record.reasonCode, "user_cancelled_during_prefill");
      assert.equal(record.userSettlementAmount?.estimated, true);
      assert.ok(billing.view("alice").spentCny > 0, "prefill cancel must debit user balance");
      assert.equal(billing.view("alice").reservedCny, 0);
      assert.equal(billing.view("alice").reconciliationPending, false);
      assert.equal(billing.globalAvailable(), beforeGlobal, "estimated settlement must not burn totalBudgetCny");
    } finally { billing.close(); db.close(); }
  }

  // 3. Mid-stream cancel & idle_timeout -> aborted_estimated with firstByteAt/firstContentAt; usageFinal race wins as completed
  for (const kind of ["user_cancel", "idle_timeout", "usage_final_race", "server_shutdown"] as const) {
    const { db, billing, meter } = setup();
    try {
      const transport = instrumentModelFetch(async () => {
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: "中文回答" } }] })}\n\n`));
            if (kind === "usage_final_race") {
              controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ finish_reason: "stop", delta: {} }], usage: { prompt_tokens: 100, completion_tokens: 10 } })}\n\n`));
              controller.close();
            }
          },
        });
        return new Response(stream, { headers: { "content-type": "text/event-stream" } });
      });
      const provider: ModelProvider = {
        name: "physical",
        physicalRequestsInstrumented: true,
        async complete(request) {
          const response = await transport("https://api.deepseek.com/chat/completions", { method: "POST", body: JSON.stringify({ model: request.model, stream: true }), signal: request.signal });
          const reader = response.body!.getReader();
          await reader.read();
          if (kind === "usage_final_race") {
            await reader.read();
            await reader.cancel(createAbortReason("user_cancel", "late cancel after usage"));
            return { model: request.model, content: "中文回答" };
          }
          const reason = kind === "idle_timeout"
            ? new ModelProviderTimeoutError("stream idle timed out")
            : createAbortReason(kind, `${kind} triggered`);
          await reader.cancel(reason);
          throw reason;
        },
      };
      if (kind === "usage_final_race") {
        await meter.provider(provider, profile).complete({ model: profile.model, prompt: "hello" });
      } else {
        await assert.rejects(meter.provider(provider, profile).complete({ model: profile.model, prompt: "hello" }));
      }
      const [record] = billing.requests() as any[];
      assert.ok(record.firstByteAt);
      assert.ok(record.firstContentAt);
      if (kind === "usage_final_race") {
        assert.equal(record.status, "completed");
        assert.equal(billing.view("alice").reconciliationPending, false);
        assert.ok(billing.view("alice").spentCny > 0);
      } else if (kind === "server_shutdown") {
        assert.equal(record.status, "unknown");
        assert.equal(record.reasonCode, "server_shutdown");
        assert.equal(billing.view("alice").reconciliationPending, true);
      } else {
        assert.equal(record.status, "aborted_estimated");
        assert.equal(record.reasonCode, kind === "idle_timeout" ? "stream_idle_timeout" : "user_cancelled_mid_stream");
        assert.equal(billing.view("alice").reconciliationPending, false);
        assert.ok(billing.view("alice").spentCny > 0);
      }
    } finally { billing.close(); db.close(); }
  }
});

test("billing.reconcile quick resolutions (settle_estimated & release_zero) release unknown holds idempotently", () => {
  const { db, billing } = setup();
  try {
    const price = freezePrice({ providerId: profile.providerId, baseUrl: profile.baseUrl, model: profile.model }, prices);
    const makeUnknown = (id: string, reserved: number) => {
      const record = { physicalRequestId: id, requestedModel: profile.model, endpoint: profile.baseUrl, createdAt: new Date().toISOString(), status: "started" as const, outputTokenEstimate: 0 };
      billing.startPhysical("alice", { connectionId: profile.id, connectionVersion: 2, providerId: profile.providerId, fundingSource: "platform", authorizationChannel: "api_key", price }, record, reserved);
      billing.updatePhysical({ ...record, status: "unknown" });
    };
    makeUnknown("u-est", 50_000);
    makeUnknown("u-zero", 30_000);
    assert.equal(billing.view("alice").reservedCny, 0.08);
    assert.equal(billing.view("alice").reconciliationPending, true);

    billing.reconcile("u-est", { eventId: "ev-est", evidence: "confirmed partial", resolution: "settle_estimated" });
    billing.reconcile("u-est", { eventId: "ev-est", evidence: "confirmed partial", resolution: "settle_estimated" });
    assert.equal(billing.view("alice").spentCny, 0.05);
    assert.equal(billing.view("alice").reservedCny, 0.03);

    billing.reconcile("u-zero", { eventId: "ev-zero", evidence: "no upstream charge", resolution: "release_zero" });
    billing.reconcile("u-zero", { eventId: "ev-zero", evidence: "no upstream charge", resolution: "release_zero" });
    assert.equal(billing.view("alice").spentCny, 0.05);
    assert.equal(billing.view("alice").reservedCny, 0);
    assert.equal(billing.view("alice").reconciliationPending, false);
    assert.throws(() => billing.reconcile("u-zero", { eventId: "ev-zero", evidence: "other", resolution: "settle_estimated" }), /标识/);
  } finally { billing.close(); db.close(); }
});

test("UsageAudit upgrades legacy table, backfills indexed columns, filters without json_extract, and costMetrics excludes tests & parser ops", async () => {
  const root = await mkdtemp(join(tmpdir(), "clew-usage-audit-v8-"));
  try {
    const auditPath = join(root, "usage-audit.sqlite");
    const legacyDb = new DatabaseSync(auditPath);
    legacyDb.exec(`
      CREATE TABLE usage_events(event_id TEXT PRIMARY KEY, request_id TEXT NOT NULL, payload TEXT NOT NULL);
      CREATE TABLE usage_requests(request_id TEXT PRIMARY KEY, event_id TEXT NOT NULL, instance_id TEXT NOT NULL, environment TEXT NOT NULL, user_id TEXT NOT NULL, task_id TEXT, model TEXT NOT NULL, test_run_id TEXT, payload TEXT NOT NULL);
    `);
    const nowIso = new Date().toISOString();
    const frozen = freezePrice({ providerId: "deepseek", baseUrl: "https://api.deepseek.com", model: "deepseek-chat" }, { input: "2", cachedInput: "0.2", output: "8", search: "0", currency: "CNY" }, nowIso);
    const legacyPayload = {
      physicalRequestId: "req-legacy-1",
      instanceId: "inst-1",
      environment: "production",
      userId: "alice",
      requestedModel: "deepseek-chat",
      fundingSource: "platform",
      purpose: "research_chat",
      status: "completed",
      createdAt: nowIso,
      completedAt: nowIso,
      usage: { inputTokens: 1_000_000, inputCacheHitTokens: 800_000, outputTokens: 100_000 },
      price: frozen,
      supplierUsageAmount: { cny: "1.36" },
      userSettlementAmount: { cny: "1.36" },
      userChargedCny: 1.36,
    };
    legacyDb.prepare("INSERT INTO usage_requests VALUES (?,?,?,?,?,?,?,?,?)")
      .run("req-legacy-1", "ev-1", "inst-1", "production", "alice", null, "deepseek-chat", null, JSON.stringify(legacyPayload));
    legacyDb.close();

    const db = new DatabaseSync(":memory:");
    db.exec('CREATE TABLE "user"(id TEXT PRIMARY KEY,email TEXT); INSERT INTO "user" VALUES (\'alice\',\'alice@example.com\');');
    const accounts = new WebsiteAccounts(db);
    accounts.ensure({ id: "alice", email: "alice@example.com", emailVerified: true });
    const billing = new WebsiteBilling(db, accounts, { auditPath, instanceId: "inst-1" });
    try {
      billing.configure({ enabled: true, trialCny: 10, totalBudgetCny: 50 });
      billing.grantInitialTrial("alice");

      // Add a MinerU parser record (must be excluded from costMetrics) and a test_run_id probe (also excluded).
      billing.recordServiceOperation({
        physicalRequestId: "mineru-op-1",
        userId: "alice",
        requestedModel: "mineru",
        recordKind: "parser_operation",
        fundingSource: "infrastructure",
        status: "completed",
        createdAt: nowIso,
        completedAt: nowIso,
        supplierUsageAmount: { cny: "0.5" },
      });
      const probeAudit = new UsageAudit(auditPath);
      probeAudit.collect({
        id: "ev-probe",
        request_id: "probe-1",
        payload: JSON.stringify({
          physicalRequestId: "probe-1",
          instanceId: "inst-1",
          environment: "production",
          userId: "alice",
          requestedModel: "deepseek-chat",
          testRunId: "canary-1",
          fundingSource: "platform",
          purpose: "research_chat",
          status: "completed",
          createdAt: nowIso,
          completedAt: nowIso,
          usage: { inputTokens: 500_000, inputCacheHitTokens: 0, outputTokens: 10_000 },
          supplierUsageAmount: { cny: "1.0" },
        }),
      });
      probeAudit.close();

      // Indexed date/status/purpose filtering works on backfilled + new rows.
      const today = nowIso.slice(0, 10);
      const filtered = billing.requestsPage({ from: today, to: today, status: "completed", purpose: "research_chat", fundingSource: "platform" });
      assert.equal(filtered.total, 2);

      // costMetrics(platform) includes only real platform LLM call (req-legacy-1), excluding probe-1 & mineru-op-1.
      const report = billing.costMetrics({ days: 7, source: "platform" });
      assert.equal(report.summary.requests, 1);
      assert.equal(report.summary.inputTokens, 1_000_000);
      assert.equal(report.summary.cacheHitTokens, 800_000);
      assert.equal(report.summary.cacheMissTokens, 200_000);
      assert.equal(report.summary.weightedCacheHitRate, 0.8);
      assert.ok(Math.abs(report.summary.totalSpendCny - 1.36) < 1e-6);
      assert.ok(Math.abs(report.summary.estimatedCacheSavingsCny - 1.44) < 1e-6);
      assert.equal(report.byPurpose.length, 1);
      assert.equal(report.byPurpose[0]!.purpose, "research_chat");
      assert.equal(report.topAccounts[0]!.userId, "alice");
      assert.equal(report.topAccounts[0]!.email, "alice@example.com");

      // days=1 uses rolling 24h window across UTC midnight (e.g. at 00:05Z, a call 6h earlier must still be counted).
      const baseNow = new Date(nowIso);
      const crossMidnightNow = new Date(Date.UTC(baseNow.getUTCFullYear(), baseNow.getUTCMonth(), baseNow.getUTCDate() + 10, 0, 5, 0, 0));
      const sixHoursAgo = new Date(crossMidnightNow.getTime() - 6 * 60 * 60 * 1000).toISOString();
      const rollingAudit = new UsageAudit(auditPath);
      try {
        rollingAudit.collect({
          id: "ev-rolling-24h",
          request_id: "req-rolling-24h",
          payload: JSON.stringify({
            physicalRequestId: "req-rolling-24h",
            instanceId: "inst-1",
            environment: "production",
            userId: "alice",
            requestedModel: "deepseek-chat",
            fundingSource: "platform",
            purpose: "session_titling",
            status: "completed",
            createdAt: sixHoursAgo,
            completedAt: sixHoursAgo,
            usage: { inputTokens: 1_000_000, inputCacheHitTokens: 500_000, outputTokens: 10_000 },
            price: frozen,
            supplierUsageAmount: { cny: "1.18" },
            userChargedCny: 1.18,
          }),
        });
      } finally {
        rollingAudit.close();
      }
      const rolling1d = billing.costMetrics({ days: 1, source: "platform", now: crossMidnightNow });
      assert.equal(rolling1d.summary.requests, 1);
      assert.equal(rolling1d.byPurpose[0]!.purpose, "session_titling");
      assert.ok(Math.abs(rolling1d.summary.estimatedCacheSavingsCny - 0.9) < 1e-6);
    } finally {
      billing.close();
      db.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("sanitizeSensitiveText redacts JSON keys, multi-segment cookies, non-sk provider keys, JWTs, and URL secrets", () => {
  const fakeSk = "sk-" + "liveSecretKey999888777";
  const fakeGemini = "AIza" + "SyAbCdEfGhIjKlMnOpQrStUvWxYz";
  const fakeTavily = "tvly-" + "dev-1234567890abcdef";
  const fakeBrave = "BSA" + "1234567890abcdef";
  const fakeJwt = "eyJhbGciOiJIUzI1NiJ9" + ".eyJzdWIiOiIxMjM0NTY3ODkwIn0" + ".sig12345678";
  const input = [
    `{"apiKey": "json-secret-value-1", "cookie": "theme=dark; clew.session_token=json-cookie-secret", "safe": "ok"}`,
    `Cookie: theme=dark; clew.session_token=header-cookie-secret; lang=zh`,
    `https://admin:hunter2@proxy.internal/v1?key=${fakeGemini}&token=url-tok-secret`,
    `keys: ${fakeSk} ${fakeTavily} ${fakeBrave} ${fakeJwt}`,
  ].join("\n");
  const out = sanitizeSensitiveText(input, 600);
  for (const leaked of [
    "json-secret-value-1",
    "json-cookie-secret",
    "header-cookie-secret",
    "hunter2",
    "url-tok-secret",
    fakeSk,
    fakeGemini,
    fakeTavily,
    fakeBrave,
    fakeJwt,
  ]) {
    assert.equal(out.includes(leaked), false, `must redact ${leaked}`);
  }
  assert.ok(out.includes('"safe": "ok"'), "non-sensitive JSON fields remain readable");
});

test("PhysicalAbortError preserves ModelProviderAbortedError vs ModelProviderTimeoutError across rethrow, tool-loop, activity, SSE whitelist, and started-call reconcile guard", async () => {
  // 1. user_cancel / server_shutdown / account_disabled are ModelProviderAbortedError; idle_timeout is ModelProviderTimeoutError (NOT AbortedError).
  for (const code of ["user_cancel", "server_shutdown", "account_disabled"] as const) {
    const err = createAbortReason(code, `${code} detail`);
    assert.ok(err instanceof ModelProviderAbortedError, `${code} must be ModelProviderAbortedError`);
    assert.equal(err instanceof ModelProviderTimeoutError, false);
    assert.throws(() => rethrowStreamError(err), (thrown: unknown) => thrown instanceof ModelProviderAbortedError);
    assert.equal(isFatalToolExecutionError(err), true);
    assert.equal(activityReasonCode(err), "stopped");
  }

  const idleErr = createAbortReason("idle_timeout", "stream idle timed out");
  assert.ok(idleErr instanceof ModelProviderTimeoutError, "idle_timeout must be ModelProviderTimeoutError");
  assert.equal(idleErr instanceof ModelProviderAbortedError, false, "idle_timeout must NOT be misclassified as ModelProviderAbortedError");
  assert.throws(() => rethrowStreamError(idleErr), (thrown: unknown) => thrown instanceof ModelProviderTimeoutError);
  assert.equal(isFatalToolExecutionError(idleErr), false);
  assert.equal(activityReasonCode(idleErr), "timeout");

  const budgetErr = createAbortReason("budget_stopped", "budget hit");
  assert.equal(isFatalToolExecutionError(budgetErr), true);

  // 2. Untrusted remote SSE error.message must never be persisted into reasonDetail (whitelist type/code only).
  const { db, billing, meter } = setup();
  try {
    const transport = instrumentModelFetch(async () => {
      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: "error", error: { type: "server_error", message: "Echoed user private prompt: medical secret" } })}\n\n`));
          controller.close();
        },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    });
    const provider: ModelProvider = {
      name: "physical",
      physicalRequestsInstrumented: true,
      async complete(request) {
        const res = await transport("https://api.deepseek.com/chat/completions", { method: "POST", body: JSON.stringify({ model: request.model, stream: true }), signal: request.signal });
        const reader = res.body!.getReader();
        while (!(await reader.read()).done) { /* drain */ }
        return { model: request.model, content: "" };
      },
    };
    await meter.provider(provider, profile).complete({ model: profile.model, prompt: "hello" });
    const [sseRecord] = billing.requests() as any[];
    assert.equal(sseRecord.status, "unknown");
    assert.equal(sseRecord.reasonCode, "stream_error_frame");
    assert.equal(sseRecord.reasonDetail, "server_error");
    assert.equal(JSON.stringify(sseRecord).includes("medical secret"), false);

    // 3. reconcile quick resolution rejects calls still in `started` state with 409 call_in_progress.
    const startedRec = { physicalRequestId: "in-flight-1", requestedModel: profile.model, endpoint: profile.baseUrl, createdAt: new Date().toISOString(), status: "started" as const, outputTokenEstimate: 0 };
    billing.startPhysical("alice", { connectionId: profile.id, connectionVersion: 2, providerId: profile.providerId, fundingSource: "platform", authorizationChannel: "api_key" }, startedRec, 10_000);
    assert.throws(
      () => billing.reconcile("in-flight-1", { eventId: "ev-in-flight", evidence: "premature", resolution: "release_zero" }),
      (err: any) => err?.status === 409 && err?.code === "call_in_progress",
    );
  } finally {
    billing.close();
    db.close();
  }
});

test("500-chunk streaming answer keeps usage_events constant (<=5/req) with empty payloads, preserves Layer-3 cutoff, and restores reservedCny on crash recovery", async () => {
  const root = await mkdtemp(join(tmpdir(), "clew-usage-amp-"));
  const auditPath = join(root, "usage-audit.sqlite");
  try {
    // Part 1: 500 SSE chunks on a physical instrumented stream must NOT amplify usage_events or usage_events.payload.
    const { db, billing, meter } = setup(auditPath);
    let closed = false;
    try {
      const transport = instrumentModelFetch(async () => {
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            for (let i = 0; i < 500; i += 1) {
              const frame = { choices: [{ delta: { content: "测" }, finish_reason: null }] };
              controller.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`));
            }
            const doneFrame = {
              choices: [{ delta: {}, finish_reason: "stop" }],
              usage: { prompt_tokens: 100, completion_tokens: 500 },
            };
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(doneFrame)}\n\n`));
            controller.enqueue(encoder.encode("data: [DONE]\n\n"));
            controller.close();
          },
        });
        return new Response(stream, { headers: { "content-type": "text/event-stream" } });
      });
      const provider: ModelProvider = {
        name: "deepseek",
        physicalRequestsInstrumented: true,
        async complete(request) {
          const res = await transport("https://api.deepseek.com/chat/completions", {
            method: "POST",
            body: JSON.stringify({ model: request.model, stream: true }),
            signal: request.signal,
          });
          const reader = res.body!.getReader();
          while (!(await reader.read()).done) { /* drain */ }
          return { model: request.model, content: "测".repeat(500), usage: { inputTokens: 100, outputTokens: 500 } };
        },
      };
      await meter.provider(provider, profile).complete({ prompt: "长文测试", model: profile.model, context: { purpose: "direct_chat" } });
      billing.flushAudit();

      const records = billing.requests() as any[];
      assert.equal(records.length, 1);
      assert.equal(records[0].status, "completed");

      const auditDb = new DatabaseSync(auditPath, { readOnly: true });
      try {
        const autoVacuum = (auditDb.prepare("PRAGMA auto_vacuum").get() as { auto_vacuum: number }).auto_vacuum;
        assert.equal(autoVacuum, 2, "fresh usage-audit.sqlite must enable PRAGMA auto_vacuum = INCREMENTAL (2)");
        const evStats = auditDb.prepare(
          "SELECT COUNT(*) AS count, COALESCE(SUM(LENGTH(payload)), 0) AS payloadBytes FROM usage_events",
        ).get() as { count: number; payloadBytes: number };
        assert.ok(evStats.count >= 1 && evStats.count <= 5, `expected constant usage_events <= 5 for 500 chunks, got ${evStats.count}`);
        assert.equal(evStats.payloadBytes, 0, "usage_events.payload must stay empty to prevent write amplification");
      } finally {
        auditDb.close();
      }

      // Part 2: Mid-flight reserve followed by process crash recovery must backfill latest website_calls.reserved into reservedCny.
      const crashRecord = {
        physicalRequestId: "crash-mid-stream-1",
        requestedModel: profile.model,
        endpoint: profile.baseUrl,
        createdAt: new Date().toISOString(),
        status: "started" as const,
        outputTokenEstimate: 0,
      };
      billing.startPhysical(
        "alice",
        { connectionId: profile.id, connectionVersion: 2, providerId: profile.providerId, fundingSource: "platform", authorizationChannel: "api_key" },
        crashRecord,
        10_000,
      );
      // Multiple streaming reserve increases write only website_calls.reserved (not usage_events).
      for (let step = 1; step <= 50; step += 1) {
        billing.reservePhysical(crashRecord, 10_000 + step * 1_000);
      }
      assert.equal(billing.view("alice").reservedCny, 0.06);
      billing.close();
      closed = true;

      // Simulate restart: new WebsiteBilling constructor transitions started -> unknown and backfills reservedCny = 0.06.
      const accounts2 = new WebsiteAccounts(db);
      const restarted = new WebsiteBilling(db, accounts2, { auditPath, instanceId: "test-instance-2" });
      try {
        assert.equal(restarted.view("alice").reservedCny, 0.06);
        const crashAudited = (restarted.requests() as any[]).find((item) => item.physicalRequestId === "crash-mid-stream-1");
        assert.ok(crashAudited);
        assert.equal(crashAudited.status, "unknown");
        assert.equal(crashAudited.reservedCny, 0.06, "crash recovery must backfill latest website_calls.reserved");
      } finally {
        restarted.close();
      }
    } finally {
      if (!closed) billing.close();
      db.close();
    }

    // Part 3: Strict Layer-3 budget cutoff still aborts a 500-chunk stream accurately when balance runs out mid-stream.
    const dbCut = new DatabaseSync(":memory:");
    dbCut.exec('CREATE TABLE "user"(id TEXT PRIMARY KEY,email TEXT); INSERT INTO "user" VALUES (\'bob\',\'bob@example.com\');');
    const accountsCut = new WebsiteAccounts(dbCut);
    accountsCut.ensure({ id: "bob", email: "bob@example.com", emailVerified: true });
    const billingCut = new WebsiteBilling(dbCut, accountsCut, { instanceId: "cutoff-test" });
    try {
      // Balance = 0.0025 CNY (2,500 microCny), output price = 8 CNY / 1M (8 microCny / token -> ~312 output tokens max).
      billingCut.configure({ enabled: true, trialCny: 0.0025, totalBudgetCny: 10, allowOverrunLastTask: false });
      billingCut.grantInitialTrial("bob");
      const meterCut = new WebsiteMeter(billingCut, "bob", () => new AbortController().signal, { model: profile.model, prices });
      let yieldedChunks = 0;
      const runawayProvider: ModelProvider = {
        name: "deepseek",
        async *completeStream() {
          for (let i = 0; i < 500; i += 1) {
            yieldedChunks += 1;
            yield { type: "delta", text: "字字" };
          }
          yield { type: "done", model: profile.model, usage: { inputTokens: 10, outputTokens: 1000 } };
        },
        async complete() { return { content: "", model: profile.model }; },
      };
      await assert.rejects(
        async () => {
          for await (const _ of meterCut.provider(runawayProvider, profile).completeStream!({ prompt: "hi", model: profile.model, maxTokens: 4000, context: { purpose: "direct_chat" } })) {
            // drain until Layer-3 cutoff
          }
        },
        (error: unknown) => error instanceof Error && (error as { code?: string }).code === "budget_stopped",
      );
      assert.ok(yieldedChunks < 500, `Layer-3 cutoff must stop stream before 500 chunks (stopped at ${yieldedChunks})`);
      assert.equal(billingCut.view("bob").availableCny, 0);
      assert.equal(billingCut.overview().unknown.length, 0);
    } finally {
      billingCut.close();
      dbCut.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
