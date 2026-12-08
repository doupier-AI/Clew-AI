import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWebsiteServer } from "../apps/api/dist/website/server.js";
import { backfillTelemetryFromWorkspacesOnce } from "../apps/api/dist/website/admin-inspector.js";
import { UsageAudit } from "../apps/api/dist/website/usage-audit.js";

const fakeKey = (suffix: string) => ["sk", suffix].join("-");

function cookieHeader(response: Response): string {
  return response.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
}

async function reservePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

test("Admin overhaul: unified cross-ID search, deleted account accounting, 360 user profile, session node tree, multi-year rollups & backfill", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "clew-admin-overhaul-"));
  const port = await reservePort();
  const origin = `http://127.0.0.1:${port}`;
  let lastOtp = "";

  const fakePlatformKey = fakeKey("platform-admin-overhaul-123456");
  const fakePersonalSecret = fakeKey("personal-secret-must-never-leak-999");

  const app = await createWebsiteServer(
    {
      origin,
      dataRoot: root,
      secret: "synthetic-admin-overhaul-secret-".repeat(2),
      production: false,
      adminEmails: ["admin@example.com"],
      host: "127.0.0.1",
      port,
    },
    {
      autoRunTasks: true,
      sendOtp: async (_email, otp) => { lastOtp = otp; },
      antiAbuseDefaults: { enabled: false },
      physicalProvider: (profile: any) => ({
        name: "deepseek",
        defaultModel: profile.model,
        async complete(req: any) {
          return {
            text: "深度量子标题",
            model: req.model ?? profile.model,
            usage: { inputTokens: 40, outputTokens: 15 },
          };
        },
        async *completeStream(req: any) {
          yield {
            type: "delta",
            text: "## 结论\n\n| 字段 | 说明 |\n|---|---|\n| A | 正常 |",
          };
          yield {
            type: "done",
            model: req.model ?? profile.model,
            usage: { inputTokens: 200, inputCacheHitTokens: 120, outputTokens: 60 },
          };
        },
      }) as any,
      telemetryOptions: { flushIntervalMs: 60_000 },
    },
  );
  await new Promise<void>((resolve) => app.server.listen(port, "127.0.0.1", resolve));
  await app.waitForBackgroundBackfill();
  t.after(async () => {
    await app.close();
    await rm(root, { recursive: true, force: true });
  });

  const post = (path: string, cookie: string, body: unknown, extraHeaders: Record<string, string> = {}) =>
    fetch(`${origin}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: origin,
        ...(cookie ? { Cookie: cookie } : {}),
        ...extraHeaders,
      },
      body: JSON.stringify(body),
    });
  const get = (path: string, cookie?: string) =>
    fetch(`${origin}${path}`, { headers: { ...(cookie ? { Cookie: cookie } : {}) } });

  // 1. Admin account + platform model connection
  const adminSign = await post("/v1/auth/sign-in/anonymous", "", {});
  const adminCookie = cookieHeader(adminSign);
  assert.equal((await post("/v1/auth/email-otp/request-email-change", adminCookie, { newEmail: "admin@example.com" })).status, 200);
  assert.equal((await post("/v1/auth/email-otp/change-email", adminCookie, { newEmail: "admin@example.com", otp: lastOtp })).status, 200);

  const saveConnRes = await post("/v1/admin/model-connections", adminCookie, {
    providerId: "deepseek",
    displayName: "平台默认",
    baseUrl: "https://api.deepseek.com",
    enabled: true,
    defaultModel: "deepseek-flash",
    models: [{ modelId: "deepseek-flash", prices: { input: 2, cachedInput: 0.2, output: 8, search: 0, currency: "CNY" } }],
    apiKey: fakePlatformKey,
  });
  assert.equal(saveConnRes.status, 200);

  // 2. Create Alice (email + personal key) and Bob (to be deleted later)
  const aliceSign = await post("/v1/auth/sign-in/anonymous", "", {});
  const aliceCookie = cookieHeader(aliceSign);
  assert.equal((await post("/v1/auth/email-otp/request-email-change", aliceCookie, { newEmail: "alice@example.com" })).status, 200);
  assert.equal((await post("/v1/auth/email-otp/change-email", aliceCookie, { newEmail: "alice@example.com", otp: lastOtp })).status, 200);
  const aliceMe = await (await get("/v1/me", aliceCookie)).json() as { id: string };
  await app.runtimes.setPersonalKey(aliceMe.id, fakePersonalSecret);

  // Create Bob and delete him to verify deleted account accounting & LEFT JOIN visibility
  const bobSign = await post("/v1/auth/sign-in/anonymous", "", {});
  const bobCookie = cookieHeader(bobSign);
  const bobMe = await (await get("/v1/me", bobCookie)).json() as { id: string };
  const delBob = await fetch(`${origin}/v1/me`, {
    method: "DELETE",
    headers: { Origin: origin, Cookie: bobCookie, "Content-Type": "application/json" },
    body: JSON.stringify({ confirmation: "删除" }),
  });
  assert.equal(delBob.status, 200);

  // Verify Overview accountSummary + accountBreakdown and /v1/admin/accounts?status=deleted
  const overviewRes = await get("/v1/admin/billing", adminCookie);
  assert.equal(overviewRes.status, 200);
  const overview = await overviewRes.json() as {
    accountSummary: { total: number; active: number; disabled: number; deleted: number };
    accountBreakdown: { deleting: number; email: number; guest: number; withPersonalKey: number };
    inFlightCallsCount: number;
    emailBonusSummary: { claimsCount: number; totalGrantedCny: number };
  };
  assert.equal(overview.accountSummary.total, 3);
  assert.equal(overview.accountSummary.active, 2);
  assert.equal(overview.accountSummary.deleted, 1);
  assert.equal(overview.accountBreakdown.email, 2);
  assert.equal(overview.accountBreakdown.withPersonalKey, 1);

  const deletedAccsRes = await get("/v1/admin/accounts?status=deleted&page=1&pageSize=20", adminCookie);
  assert.equal(deletedAccsRes.status, 200);
  const deletedAccs = await deletedAccsRes.json() as {
    accounts: Array<{ userId: string; status: string; accountType: string }>;
    total: number;
    page: number;
    pageSize: number;
    totalPages: number;
  };
  assert.equal(deletedAccs.total, 1);
  assert.equal(deletedAccs.accounts[0]!.userId, bobMe.id);
  assert.equal(deletedAccs.accounts[0]!.status, "deleted");
  assert.equal(deletedAccs.accounts[0]!.accountType, "deleted");
  assert.equal(deletedAccs.page, 1);

  // 3. Alice runs a real chat turn + creates a child focus/fork + term preview
  const turnRes = await post(
    "/v1/research-sessions/first-turn",
    aliceCookie,
    { content: "请比较量子力学与广义相对论", webSearchMode: "off" },
    { "Idempotency-Key": "overhaul-turn-1" },
  );
  assert.equal(turnRes.status, 201);
  const turnBody = await turnRes.json() as { session: { id: string; rootNodeId?: string }; task: { id: string; nodeId?: string } };
  for (let i = 0; i < 40; i += 1) {
    const taskRes = await (await get(`/v1/research-tasks/${turnBody.task.id}`, aliceCookie)).json() as { status: string };
    if (taskRes.status === "completed") break;
    await new Promise((r) => setTimeout(r, 25));
  }
  app.telemetry.flush();

  // Seed a physical request linked to Alice's task so cross-ID resolution (requestId <-> taskId <-> userId) is exercised end-to-end
  const seededReqId = `phys-overhaul-${randomUUID().slice(0, 8)}`;
  app.billing.recordServiceOperation({
    physicalRequestId: seededReqId,
    workflowRunId: turnBody.task.id,
    userId: aliceMe.id,
    requestedModel: "deepseek-flash",
    resolvedModel: "deepseek-flash",
    purpose: "direct_chat",
    fundingSource: "personal",
    status: "completed",
    createdAt: new Date(Date.now() - 2000).toISOString(),
    firstByteAt: new Date(Date.now() - 1600).toISOString(),
    completedAt: new Date().toISOString(),
    usage: { inputTokens: 200, inputCacheHitTokens: 120, outputTokens: 60 },
  });

  // Seed a test probe request to verify category=all excludes test probes while testOnly=1 includes them
  const seededTestReqId = `phys-test-probe-${randomUUID().slice(0, 8)}`;
  app.billing.recordServiceOperation({
    physicalRequestId: seededTestReqId,
    workflowRunId: turnBody.task.id,
    userId: aliceMe.id,
    requestedModel: "deepseek-flash",
    resolvedModel: "deepseek-flash",
    testRunId: "probe-batch-1",
    purpose: "direct_chat",
    fundingSource: "platform",
    status: "completed",
    createdAt: new Date(Date.now() - 1500).toISOString(),
    completedAt: new Date().toISOString(),
    usage: { inputTokens: 100, outputTokens: 20 },
  });
  // Seed a background aux request on the same taskId to verify task group child rows respect category filter
  const seededBgReqId = `phys-bg-aux-${randomUUID().slice(0, 8)}`;
  app.billing.recordServiceOperation({
    physicalRequestId: seededBgReqId,
    workflowRunId: turnBody.task.id,
    userId: aliceMe.id,
    requestedModel: "deepseek-flash",
    resolvedModel: "deepseek-flash",
    purpose: "session_titling",
    fundingSource: "personal",
    status: "completed",
    createdAt: new Date(Date.now() - 1000).toISOString(),
    completedAt: new Date().toISOString(),
    usage: { inputTokens: 30, outputTokens: 10 },
  });

  // Check physical request created for that task + canonical AdminUsageSummary fields + category=all test exclusion
  const usageByTaskRes = await get(`/v1/admin/usage?taskId=${encodeURIComponent(turnBody.task.id)}&category=all&page=1&pageSize=20`, adminCookie);
  assert.equal(usageByTaskRes.status, 200);
  const usageByTask = await usageByTaskRes.json() as {
    requests: Array<{ physicalRequestId: string; userId: string; workflowRunId?: string; testRunId?: string }>;
    total: number;
    page: number;
    pageSize: number;
    totalPages: number;
    summary: {
      requests: number;
      completedRequests: number;
      supplierSpendCny: number;
      userChargedCny: number;
      platformDifferenceCny: number;
      inputTokens: number;
      cacheHitTokens: number;
      outputTokens: number;
      pendingCount: number;
    };
  };
  assert.ok(usageByTask.total >= 1);
  assert.equal(usageByTask.requests.some((r) => r.physicalRequestId === seededTestReqId), false, "category=all must exclude test probes");
  assert.equal(typeof usageByTask.summary.requests, "number");
  assert.equal(typeof usageByTask.summary.supplierSpendCny, "number");
  assert.equal(typeof usageByTask.summary.inputTokens, "number");
  assert.equal(typeof usageByTask.summary.pendingCount, "number");
  const physReqId = seededReqId;

  // Verify testOnly=1 returns the test probe
  const testOnlyRes = await (await get("/v1/admin/usage?testOnly=1&page=1&pageSize=20", adminCookie)).json() as {
    requests: Array<{ physicalRequestId: string }>;
  };
  assert.ok(testOnlyRes.requests.some((r) => r.physicalRequestId === seededTestReqId));

  // 4. Unified cross-ID search across Global Search (bidirectional!), Accounts, Conversations, and Usage!
  const globalSearchByReq = await (await get(`/v1/admin/search?q=${encodeURIComponent(physReqId)}`, adminCookie)).json() as {
    requests: Array<{ physicalRequestId: string; userId: string }>;
  };
  assert.ok(globalSearchByReq.requests.some((r) => r.physicalRequestId === physReqId));

  const globalSearchByEmail = await (await get(`/v1/admin/search?q=${encodeURIComponent("alice@example.com")}`, adminCookie)).json() as {
    accounts: Array<{ userId: string }>;
    sessions: Array<{ sessionId: string }>;
    tasks: Array<{ taskId: string }>;
    requests: Array<{ physicalRequestId: string }>;
  };
  assert.ok(globalSearchByEmail.accounts.some((a) => a.userId === aliceMe.id));
  assert.ok(globalSearchByEmail.sessions.some((s) => s.sessionId === turnBody.session.id));
  assert.ok(globalSearchByEmail.tasks.some((t) => t.taskId === turnBody.task.id));
  assert.ok(globalSearchByEmail.requests.some((r) => r.physicalRequestId === physReqId));

  const accountsByTask = await (await get(`/v1/admin/accounts?query=${encodeURIComponent(turnBody.task.id)}`, adminCookie)).json() as {
    accounts: Array<{ userId: string }>;
  };
  assert.deepEqual(accountsByTask.accounts.map((a) => a.userId), [aliceMe.id]);

  const accountsByReq = await (await get(`/v1/admin/accounts?query=${encodeURIComponent(physReqId)}`, adminCookie)).json() as {
    accounts: Array<{ userId: string }>;
  };
  assert.deepEqual(accountsByReq.accounts.map((a) => a.userId), [aliceMe.id]);

  // Verify non-default sort rejects invalid cursor with 400
  const invalidCursorRes = await get("/v1/admin/accounts?sortBy=spentCny&cursor=abc", adminCookie);
  assert.equal(invalidCursorRes.status, 400);

  const convByReq = await (await get(`/v1/admin/conversations?query=${encodeURIComponent(physReqId)}&page=1&pageSize=20`, adminCookie)).json() as {
    items: Array<{ taskId: string; userId: string }>;
    total: number;
  };
  assert.ok(convByReq.items.some((item) => item.taskId === turnBody.task.id));

  const convSessionsRes = await get(`/v1/admin/conversations?mode=sessions&query=${encodeURIComponent("alice@example.com")}&page=1&pageSize=20`, adminCookie);
  assert.equal(convSessionsRes.status, 200);
  const convSessions = await convSessionsRes.json() as {
    items: Array<{ sessionId: string; userId: string; turnCount: number }>;
    total: number;
  };
  assert.ok(convSessions.items.some((s) => s.sessionId === turnBody.session.id));

  const usageByEmail = await (await get(`/v1/admin/usage?q=${encodeURIComponent("alice@example.com")}&category=foreground_qa&page=1&pageSize=20`, adminCookie)).json() as {
    requests: Array<{ userId: string }>;
    total: number;
    summary: { requests: number };
  };
  assert.ok(usageByEmail.total >= 1);
  assert.ok(usageByEmail.requests.every((r) => r.userId === aliceMe.id));

  const usageGrouped = await (await get(`/v1/admin/usage?groupBy=task&category=foreground_qa&page=1&pageSize=20`, adminCookie)).json() as {
    groupBy: string;
    groups: Array<{
      taskId: string;
      startedAt: string;
      requestCount: number;
      completedCount: number;
      failedCount: number;
      totalInputTokens: number;
      totalSpendCny: number;
      requests: Array<{ physicalRequestId: string; purpose?: string }>;
    }>;
    total: number;
  };
  assert.equal(usageGrouped.groupBy, "task");
  const aliceGroup = usageGrouped.groups.find((g) => g.taskId === turnBody.task.id);
  assert.ok(aliceGroup, "Alice task group must be present");
  assert.equal(typeof aliceGroup.startedAt, "string");
  assert.equal(typeof aliceGroup.totalInputTokens, "number");
  assert.equal(typeof aliceGroup.totalSpendCny, "number");
  assert.equal(typeof aliceGroup.completedCount, "number");
  assert.equal(typeof aliceGroup.failedCount, "number");
  assert.equal(
    aliceGroup.requests.some((r) => r.physicalRequestId === seededBgReqId),
    false,
    "Task group expanded requests must respect category=foreground_qa filter",
  );

  // 5. Single-user 360° profile (zero secret leak!) & session node tree inspection
  const profileRes = await get(`/v1/admin/users/${encodeURIComponent(aliceMe.id)}/profile`, adminCookie);
  assert.equal(profileRes.status, 200);
  const profileText = await profileRes.text();
  assert.equal(profileText.includes(fakePersonalSecret), false, "User profile MUST NEVER expose personal API keys");
  assert.equal(profileText.includes(fakePlatformKey), false, "User profile MUST NEVER expose platform API keys");
  const profile = JSON.parse(profileText) as {
    account: { userId: string; accountType: string; hasPersonalProvider: boolean };
    workspaceSummary: { available: boolean; sessionsTotal: number; nodesTotal: number; personalProviders: Array<{ providerId: string }> } | null;
  };
  assert.equal(profile.account.userId, aliceMe.id);
  assert.equal(profile.account.hasPersonalProvider, true);
  assert.equal(profile.workspaceSummary?.available, true);
  assert.ok((profile.workspaceSummary?.sessionsTotal ?? 0) >= 1);
  assert.ok((profile.workspaceSummary?.nodesTotal ?? 0) >= 1);

  const userSessionsRes = await get(`/v1/admin/users/${encodeURIComponent(aliceMe.id)}/sessions`, adminCookie);
  assert.equal(userSessionsRes.status, 200);
  const userSessions = await userSessionsRes.json() as { sessions: Array<{ sessionId: string }> };
  assert.ok(userSessions.sessions.some((s) => s.sessionId === turnBody.session.id));

  // Seed real-schema child focus node + fork node + term_preview (conceptNodeId) + document/attachment (fileName)
  const aliceRuntime = await app.runtimes.get(aliceMe.id);
  const rootNodeId = turnBody.session.rootNodeId ?? turnBody.task.nodeId ?? aliceRuntime.store.listResearchNodes(turnBody.session.id)[0]!.id;
  const rootMsgs = aliceRuntime.store.listResearchMessages(turnBody.session.id);
  const assistantMsg = rootMsgs.find((m: any) => m.role === "assistant");
  assert.ok(assistantMsg, "Root assistant message must exist");
  const focusNodeId = `node-focus-${randomUUID().slice(0, 8)}`;
  const forkNodeId = `node-fork-${randomUUID().slice(0, 8)}`;
  const selId = `sel-${randomUUID().slice(0, 8)}`;
  const tpId = `tp-${randomUUID().slice(0, 8)}`;
  const attId = `att-${randomUUID().slice(0, 8)}`;
  const docId = `doc-${randomUUID().slice(0, 8)}`;
  const nowIso = new Date().toISOString();
  const aliceDb = (aliceRuntime.store as any).database;
  aliceDb.prepare("INSERT INTO research_selections(id, session_id, status, created_at, updated_at, record_json) VALUES (?,?,?,?,?,?)")
    .run(selId, turnBody.session.id, "active", nowIso, nowIso, JSON.stringify({
      id: selId, sessionId: turnBody.session.id, sourceNodeId: rootNodeId, sourceMessageId: assistantMsg.id,
      text: "量子力学与广义相对论", anchor: { exact: "量子力学与广义相对论" }, createdAt: nowIso,
    }));
  aliceDb.prepare("INSERT INTO research_nodes(id, session_id, parent_node_id, origin_selection_id, status, created_at, updated_at, record_json) VALUES (?,?,?,?,?,?,?,?)")
    .run(focusNodeId, turnBody.session.id, rootNodeId, selId, "active", nowIso, nowIso, JSON.stringify({
      id: focusNodeId, sessionId: turnBody.session.id, parentNodeId: rootNodeId, originSelectionId: selId,
      nodeKind: "focus", title: "量子焦点", status: "active", createdAt: nowIso, updatedAt: nowIso,
    }));
  aliceDb.prepare("INSERT INTO research_nodes(id, session_id, parent_node_id, origin_selection_id, status, created_at, updated_at, record_json) VALUES (?,?,?,?,?,?,?,?)")
    .run(forkNodeId, turnBody.session.id, rootNodeId, null, "active", nowIso, nowIso, JSON.stringify({
      id: forkNodeId, sessionId: turnBody.session.id, parentNodeId: rootNodeId,
      nodeKind: "fork", title: "对照分支", status: "active",
      forkOrigin: { sourceNodeId: rootNodeId, sourceMessageId: assistantMsg.id },
      createdAt: nowIso, updatedAt: nowIso,
    }));
  aliceDb.prepare(
    "INSERT INTO research_term_previews(id, session_id, node_id, message_id, selection_id, marker_key, idempotency_key, status, content, retryable, provider, model, prompt_version, created_at, updated_at, record_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
  ).run(tpId, turnBody.session.id, rootNodeId, assistantMsg.id, selId, "gr-key-1", `tp-idem-${tpId}`, "completed", "时空弯曲理论", 0, "deepseek", "deepseek-flash", "v1", nowIso, nowIso, JSON.stringify({
    id: tpId, sessionId: turnBody.session.id, nodeId: rootNodeId, messageId: assistantMsg.id,
    markerText: "广义相对论", content: "时空弯曲理论", status: "completed", conceptNodeId: focusNodeId,
    model: "deepseek-flash", createdAt: nowIso, updatedAt: nowIso,
  }));
  aliceDb.prepare("INSERT INTO research_attachments(id, session_id, status, object_key, created_at, updated_at, record_json) VALUES (?,?,?,?,?,?,?)")
    .run(attId, turnBody.session.id, "ready", `obj-${attId}`, nowIso, nowIso, JSON.stringify({ id: attId, sessionId: turnBody.session.id, fileName: "Relativity-Notes.pdf", createdAt: nowIso }));
  aliceDb.prepare("INSERT INTO research_documents(id, session_id, attachment_id, status, created_at, updated_at, record_json) VALUES (?,?,?,?,?,?,?)")
    .run(docId, turnBody.session.id, attId, "ready", nowIso, nowIso, JSON.stringify({ id: docId, sessionId: turnBody.session.id, attachmentId: attId, createdAt: nowIso, updatedAt: nowIso }));

  const treeRes = await get(
    `/v1/admin/sessions/tree?userId=${encodeURIComponent(aliceMe.id)}&sessionId=${encodeURIComponent(turnBody.session.id)}`,
    adminCookie,
  );
  assert.equal(treeRes.status, 200);
  const treeText = await treeRes.text();
  assert.equal(treeText.includes(fakePersonalSecret), false, "Session tree MUST NEVER expose API keys");
  const tree = JSON.parse(treeText) as {
    source: "workspace_live" | "telemetry_fallback";
    sessionId: string;
    hasDocument: boolean;
    documentTitle?: string | null;
    nodes: Array<{
      nodeId: string;
      nodeKind: string;
      originSelectionText?: string | null;
      forkOrigin?: { sourceNodeId: string; anchorMessageId: string } | null;
    }>;
    turnsByNode: Record<string, Array<{
      taskId: string | null;
      responseText: string;
      explanations: Array<{ id: string; grownNodeId?: string | null }>;
    }>>;
  };
  assert.equal(tree.source, "workspace_live");
  assert.equal(tree.sessionId, turnBody.session.id);
  assert.equal(tree.hasDocument, true);
  assert.equal(tree.documentTitle, "Relativity-Notes.pdf", "Document title must resolve via research_attachments.fileName");
  assert.ok(tree.nodes.length >= 3);
  assert.equal(tree.nodes[0]!.nodeKind, "root");
  const focusNode = tree.nodes.find((n) => n.nodeId === focusNodeId);
  assert.equal(focusNode?.originSelectionText, "量子力学与广义相对论", "Focus node must resolve originSelectionText from selection.text");
  const forkNode = tree.nodes.find((n) => n.nodeId === forkNodeId);
  assert.equal(forkNode?.forkOrigin?.anchorMessageId, assistantMsg.id, "Fork node must resolve anchorMessageId from forkOrigin.sourceMessageId");
  const rootTurns = tree.turnsByNode[tree.nodes[0]!.nodeId] ?? [];
  const mainTurn = rootTurns.find((t) => t.taskId === turnBody.task.id && t.responseText.includes("结论"));
  assert.ok(mainTurn);
  assert.equal(
    mainTurn.explanations.find((e) => e.id === tpId)?.grownNodeId,
    focusNodeId,
    "Term preview must resolve grownNodeId from conceptNodeId",
  );

  // 6. Manual backfill endpoint is removed (404); automatic background streaming backfill is idempotent & preserves full history
  const removedBackfillRes = await post("/v1/admin/telemetry/backfill", adminCookie, {});
  assert.equal(removedBackfillRes.status, 404, "Manual POST /v1/admin/telemetry/backfill must be removed");
  const backfillBody = await backfillTelemetryFromWorkspacesOnce({
    accounts: app.accounts,
    billing: app.billing,
    telemetry: app.telemetry,
    runtimes: app.runtimes,
    force: true,
  });
  assert.ok(backfillBody.scannedAccounts >= 1);
  assert.ok(backfillBody.rolledUpDays >= 1);

  // 7. Multi-year Cost Metrics & Operations Analytics endpoints + strict invalid date 400 validation
  const badCostDateRes = await get("/v1/admin/metrics/cost?range=custom&from=2026-01-01&to=2026-99-99", adminCookie);
  assert.equal(badCostDateRes.status, 400, "Invalid calendar date in costMetrics must return 400");
  const badAnalyticsDateRes = await get("/v1/admin/analytics?range=custom&from=2026-02-30&to=2026-03-01", adminCookie);
  assert.equal(badAnalyticsDateRes.status, 400, "Invalid calendar date in analytics must return 400");

  // 7b. Quota history route (/v1/admin/accounts/quota), refund zero/personal guards, and exact reconcile status transition
  const quotaHistRes = await get(`/v1/admin/accounts/quota?userId=${encodeURIComponent(aliceMe.id)}&limit=30`, adminCookie);
  assert.equal(quotaHistRes.status, 200);
  const quotaHist = await quotaHistRes.json() as { adjustments: unknown[] };
  assert.ok(Array.isArray(quotaHist.adjustments));

  const zeroRefundRes = await post("/v1/admin/billing/refund", adminCookie, {
    callId: seededReqId,
    eventId: `ref-zero-${randomUUID()}`,
    evidence: "zero test",
    amountCny: "0",
  });
  assert.equal(zeroRefundRes.status, 400, "Zero-amount refund must be rejected");

  // Seed a personal call and verify refund rejects non-platform channel
  const personalCallId = `call-personal-${randomUUID().slice(0, 8)}`;
  app.billing.admit(aliceMe.id, "personal", "deepseek-flash", 0, personalCallId, {
    physicalRequestId: personalCallId,
    userId: aliceMe.id,
    requestedModel: "deepseek-flash",
    fundingSource: "personal",
    status: "started",
  });
  app.billing.settle(personalCallId, 0, {
    physicalRequestId: personalCallId,
    userId: aliceMe.id,
    requestedModel: "deepseek-flash",
    fundingSource: "personal",
    status: "completed",
  } as any);
  const personalRefundRes = await post("/v1/admin/billing/refund", adminCookie, {
    callId: personalCallId,
    eventId: `ref-pers-${randomUUID()}`,
    evidence: "personal test",
    amountCny: "0.01",
  });
  assert.equal(personalRefundRes.status, 400, "Personal-channel refund must be rejected");

  // Seed an unknown platform call and verify exact reconcile with usage transitions status -> completed
  app.billing.configure({
    ...app.billing.config(),
    enabled: true,
    totalBudgetCny: 50,
    trialCny: 2,
  });
  app.billing.grantInitialTrial(aliceMe.id, 2_000_000);
  const unknownCallId = `call-unknown-${randomUUID().slice(0, 8)}`;
  app.billing.admit(aliceMe.id, "platform", "deepseek-flash", 50_000, unknownCallId, {
    physicalRequestId: unknownCallId,
    userId: aliceMe.id,
    requestedModel: "deepseek-flash",
    fundingSource: "platform",
    status: "unknown",
    createdAt: nowIso,
    price: {
      id: "price-test-1",
      prices: { input: 2, cachedInput: 0.2, output: 8, search: 0, currency: "CNY" },
    },
  });
  app.billing.settle(unknownCallId, undefined, {
    physicalRequestId: unknownCallId,
    userId: aliceMe.id,
    requestedModel: "deepseek-flash",
    fundingSource: "platform",
    status: "unknown",
  } as any);
  const recExactRes = await post("/v1/admin/billing/reconcile", adminCookie, {
    callId: unknownCallId,
    eventId: `rec-exact-${randomUUID()}`,
    original: "0.005",
    currency: "CNY",
    evidence: "DeepSeek 实单 #1001",
    usage: { inputTokens: 1000, outputTokens: 200 },
  });
  assert.equal(recExactRes.status, 200);
  const reconciledUsage = await (await get(`/v1/admin/usage?requestId=${encodeURIComponent(unknownCallId)}`, adminCookie)).json() as {
    requests: Array<{ status: string; completedAt?: string }>;
  };
  assert.equal(reconciledUsage.requests[0]?.status, "completed", "Exact reconcile with usage must transition status from unknown to completed");
  assert.ok(reconciledUsage.requests[0]?.completedAt, "Exact reconcile must populate completedAt");
  const costYearRes = await get("/v1/admin/metrics/cost?range=all&granularity=month&source=all", adminCookie);
  assert.equal(costYearRes.status, 200);
  const costYear = await costYearRes.json() as {
    range: string;
    granularity: string;
    series: Array<{ bucket: string }>;
    byFunding: Array<{ fundingSource: string }>;
    modelsList: string[];
  };
  assert.equal(costYear.range, "all");
  assert.equal(costYear.granularity, "month");
  assert.ok(Array.isArray(costYear.series));
  assert.ok(Array.isArray(costYear.modelsList));

  const analyticsYearRes = await get("/v1/admin/analytics?range=1y&granularity=month", adminCookie);
  assert.equal(analyticsYearRes.status, 200);
  const analyticsYear = await analyticsYearRes.json() as {
    range: string;
    granularity: string;
    series: Array<{ bucket: string }>;
    engagement: { mau: number; day30Retention: { cohortUsers: number } };
    antiAbuseDecisions: unknown[];
    callStatusBreakdown: unknown[];
  };
  assert.equal(analyticsYear.range, "1y");
  assert.equal(analyticsYear.granularity, "month");
  assert.ok(analyticsYear.series.length >= 12);
  assert.ok(typeof analyticsYear.engagement.mau === "number");
  assert.ok(Array.isArray(analyticsYear.antiAbuseDecisions));
  assert.ok(Array.isArray(analyticsYear.callStatusBreakdown));

  // 8. Invite claims & billing adjustments audit log
  const inviteRes = await post("/v1/admin/invites", adminCookie, { label: "验收邀请", grantCny: 2, maxUses: 5 });
  assert.equal(inviteRes.status, 201);
  const createdInvite = await inviteRes.json() as { invite: { id: string } };
  const claimsRes = await get(`/v1/admin/invites/${encodeURIComponent(createdInvite.invite.id)}/claims`, adminCookie);
  assert.equal(claimsRes.status, 200);
  const claimsBody = await claimsRes.json() as { claims: unknown[] };
  assert.deepEqual(claimsBody.claims, []);

  const adjRes = await get("/v1/admin/billing/adjustments?page=1&pageSize=20", adminCookie);
  assert.equal(adjRes.status, 200);
  const adjBody = await adjRes.json() as { items: unknown[]; total: number; page: number };
  assert.equal(adjBody.page, 1);
  assert.ok(Array.isArray(adjBody.items));

  // 9. Multi-year UsageAudit rollup accuracy test across 400 days
  const auditPath = join(root, "rollup-test.sqlite");
  const audit = new UsageAudit(auditPath);
  try {
    const oldReqId = randomUUID();
    const recentReqId = randomUUID();
    audit.collect({
      id: `e-${oldReqId}`,
      request_id: oldReqId,
      payload: JSON.stringify({
        physicalRequestId: oldReqId,
        instanceId: "inst",
        environment: "production",
        userId: "u-old",
        requestedModel: "deepseek-flash",
        purpose: "direct_chat",
        fundingSource: "platform",
        status: "completed",
        createdAt: "2025-02-15T10:00:00.000Z",
        firstByteAt: "2025-02-15T10:00:00.400Z",
        completedAt: "2025-02-15T10:00:02.000Z",
        usage: { inputTokens: 1000, inputCacheHitTokens: 600, outputTokens: 200 },
        supplierUsageAmount: { cny: "0.012" },
        userChargedCny: 0.012,
        revision: 1,
      }),
    });
    audit.collect({
      id: `e-${recentReqId}`,
      request_id: recentReqId,
      payload: JSON.stringify({
        physicalRequestId: recentReqId,
        instanceId: "inst",
        environment: "production",
        userId: "u-new",
        requestedModel: "deepseek-flash",
        purpose: "direct_chat",
        fundingSource: "platform",
        status: "completed",
        createdAt: "2026-12-01T10:00:00.000Z",
        firstByteAt: "2026-12-01T10:00:00.300Z",
        completedAt: "2026-12-01T10:00:01.500Z",
        usage: { inputTokens: 500, inputCacheHitTokens: 250, outputTokens: 100 },
        supplierUsageAmount: { cny: "0.008" },
        userChargedCny: 0.008,
        revision: 1,
      }),
    });
    const report = audit.costMetrics({ range: "all", granularity: "auto", source: "platform", now: new Date("2026-12-07T00:00:00.000Z") });
    assert.equal(report.granularity, "month");
    assert.equal(report.summary.requests, 2);
    assert.ok(Math.abs(report.summary.totalSpendCny - 0.02) < 1e-6);
    assert.equal(report.earliestDataDate, "2025-02-15");
    assert.ok(report.series.length >= 22);
    assert.equal(report.latencyStats.p50TtftMs, 300);
  } finally {
    audit.close();
  }
});
