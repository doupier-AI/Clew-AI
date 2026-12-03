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
import { instrumentModelFetch, ModelGateway, ModelProviderHttpError, physicalUsage, type ModelProvider } from "@clew/model-gateway";
import type { ProviderProfile } from "@clew/capture-contracts";

const profile: ProviderProfile = { id: "website-platform", providerId: "deepseek", displayName: "Platform", baseUrl: "https://api.deepseek.com", model: "deepseek-flash", enabled: true, credentialConfigured: true, configurationVersion: 2, createdAt: "2026-01-01", updatedAt: "2026-01-01" };
const prices = { input: 2, cachedInput: 0.04, output: 8, search: 0.005 };
function setup(auditPath?: string, testRunId?: string) {
  const db = new DatabaseSync(":memory:"); db.exec('CREATE TABLE "user"(id TEXT PRIMARY KEY,email TEXT); INSERT INTO "user" VALUES (\'alice\',\'alice@example.com\');');
  const accounts = new WebsiteAccounts(db); accounts.ensure({ id: "alice", email: "alice@example.com", emailVerified: true });
  const billing = new WebsiteBilling(db, accounts, { auditPath, testRunId, instanceId: "test-instance" });
  billing.configure({ enabled: true, trialCny: 10, totalBudgetCny: 20 }); billing.ensureWallet("alice");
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
test("request-start prices freeze peak, holiday and weekend classification", () => {
  const schedule = { kind: "deepseek" as const, holidays: ["2026-10-01"], years: [2026] };
  const identity = { providerId: "deepseek", baseUrl: profile.baseUrl, model: profile.model };
  const peak = freezePrice(identity, { ...prices, schedule }, "2026-11-24T01:00:00Z");
  assert.equal(peak.period, "peak"); assert.equal(peak.prices.input, 2);
  for (const date of ["2026-11-24T04:00:00Z", "2026-11-28T01:00:00Z", "2026-10-01T01:00:00Z"]) {
    const price = freezePrice(identity, { ...prices, schedule }, date);
    assert.equal(price.period, "off_peak"); assert.equal(price.prices.input, "1");
  }
  assert.notEqual(freezePrice(identity, { ...prices, input: 3 }, peak.capturedAt).id, peak.id);
  assert.equal(peak.prices.input, 2);
  assert.throws(() => freezePrice(identity, { ...prices, schedule }, "2027-01-01T01:00:00Z"), /calendar/);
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

test("DeepSeek 2026/2027 holiday and compensatory workday calendar + CLEW_DEEPSEEK_CALENDAR_JSON override", () => {
  const identity = { providerId: "deepseek", baseUrl: profile.baseUrl, model: "deepseek-flash" };
  // Compensatory Sunday workday 2026-01-04 is peak during 09:00-12:00 / 14:00-18:00 UTC+8 and off_peak outside.
  const schedule2026 = { kind: "deepseek" as const, holidays: ["2026-01-01"], workdays: ["2026-01-04"], years: [2026] };
  assert.equal(freezePrice(identity, { ...prices, schedule: schedule2026 }, "2026-01-04T01:00:00Z").period, "peak");
  assert.equal(freezePrice(identity, { ...prices, schedule: schedule2026 }, "2026-01-04T05:00:00Z").period, "off_peak");
  assert.equal(freezePrice(identity, { ...prices, schedule: schedule2026 }, "2026-01-01T01:00:00Z").period, "off_peak");
  assert.throws(() => validatePrices({ ...prices, schedule: { kind: "deepseek", years: [2026], holidays: [], workdays: ["2026-02-29"] } }));
  assert.throws(() => validatePrices({ ...prices, schedule: { kind: "deepseek", years: [2026], holidays: [], workdays: "2026-01-04" as any } }));

  const prices2027 = officialDeepSeekPrices("https://api.deepseek.com", "deepseek-flash", "2027-02-05T01:00:00Z")!;
  assert.ok(prices2027);
  assert.ok(prices2027.schedule?.workdays?.includes("2026-01-04"));
  assert.ok(prices2027.schedule?.workdays?.includes("2027-01-31"));
  assert.equal(freezePrice(identity, { ...prices2027, effectiveFrom: undefined }, "2026-01-04T01:00:00Z").period, "peak");
  assert.equal(freezePrice(identity, prices2027, "2027-02-05T01:00:00Z").period, "off_peak");
  assert.equal(freezePrice(identity, prices2027, "2027-06-09T01:00:00Z").period, "off_peak");
  assert.equal(freezePrice(identity, prices2027, "2027-09-15T01:00:00Z").period, "off_peak");
  assert.equal(freezePrice(identity, prices2027, "2027-01-31T01:00:00Z").period, "peak");
  assert.equal(freezePrice(identity, prices2027, "2027-01-31T05:00:00Z").period, "off_peak");

  // Unconfigured 2028 is rejected unless explicitly configured via CLEW_DEEPSEEK_CALENDAR_JSON.
  assert.equal(officialDeepSeekPrices("https://api.deepseek.com", "deepseek-flash", "2028-01-01T01:00:00Z"), undefined);
  assert.throws(() => freezePrice(identity, prices2027, "2028-01-01T01:00:00Z"), /calendar/);

  const previous = process.env.CLEW_DEEPSEEK_CALENDAR_JSON;
  try {
    process.env.CLEW_DEEPSEEK_CALENDAR_JSON = JSON.stringify({
      years: [2028],
      holidays: ["2028-01-01"],
      workdays: ["2028-01-02"],
    });
    const prices2028 = officialDeepSeekPrices("https://api.deepseek.com", "deepseek-flash", "2028-01-01T01:00:00Z")!;
    assert.ok(prices2028);
    assert.deepEqual(prices2028.schedule?.years, [2026, 2027, 2028]);
    assert.equal(freezePrice(identity, prices2028, "2028-01-01T01:00:00Z").period, "off_peak");
    assert.equal(freezePrice(identity, prices2028, "2028-01-02T01:00:00Z").period, "peak");

    process.env.CLEW_DEEPSEEK_CALENDAR_JSON = JSON.stringify({ years: [2028], holidays: ["2028-02-30"] });
    assert.throws(() => officialDeepSeekPrices("https://api.deepseek.com", "deepseek-flash", "2028-01-01T01:00:00Z"), /holidays/);
  } finally {
    if (previous === undefined) delete process.env.CLEW_DEEPSEEK_CALENDAR_JSON;
    else process.env.CLEW_DEEPSEEK_CALENDAR_JSON = previous;
  }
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
