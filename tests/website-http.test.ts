import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { createServer } from "node:http";
import { mkdtemp, rm, readFile, copyFile, mkdir, writeFile } from "node:fs/promises";
import { backup, DatabaseSync } from "node:sqlite";
import { setImmediate as nextTurn } from "node:timers/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { createWebsiteServer } from "../apps/api/dist/website/server.js";
import type { WebsiteConfig } from "../apps/api/dist/website/config.js";
import {
  clientIpSubnet,
  isValidTrustedProxyEntry,
  matchesTrustedProxy,
  normalizeClientIp,
  resolveClientIp,
  websiteConfig,
} from "../apps/api/dist/website/config.js";
import { WebsiteBilling, money } from "../apps/api/dist/website/billing.js";
import { UsageAudit } from "../apps/api/dist/website/usage-audit.js";
import { solveTrialPow, type TrialChallengeResponse } from "../apps/api/dist/website/anti-abuse.js";
import { listenOnFetchSafePort } from "./test-http-server.js";
import { researchBodyVersionId } from "@clew/capture-contracts";
import { CaptureService } from "../apps/api/dist/service.js";
import { normalizeMineruDocument } from "../apps/api/dist/document-assets.js";

async function websiteHarness(options: Parameters<typeof createWebsiteServer>[1] = {}, configure?: (config: WebsiteConfig) => void) {
  const root = await mkdtemp(join(tmpdir(), "clew-website-test-"));
  const reservation = createServer();
  const port = await listenOnFetchSafePort(reservation);
  await new Promise<void>(resolve => reservation.close(() => resolve()));
  const origin = `http://127.0.0.1:${port}`;
  const config: WebsiteConfig = { origin, port, host: "127.0.0.1", dataRoot: root, secret: "test-only-website-secret-".repeat(3), production: false, adminEmails: ["admin@example.com"] };
  configure?.(config);
  const mail = new Map<string, string>();
  const app = await createWebsiteServer(config, {
    autoRunTasks: false,
    antiAbuseDefaults: { powBaseDifficulty: 2, powMaxDifficulty: 4, maxGrantsPerIp: 50, maxGrantsPerSubnet: 100 },
    emailOtpCooldownMs: 0,
    sendOtp: async (email, otp) => { mail.set(email, otp); },
    ...options,
  });
  await new Promise<void>(resolve => app.server.listen(port, "127.0.0.1", resolve));
  function request(path: string, cookie = "", method = "GET", body?: unknown, extra: Record<string, string> = {}) {
    return fetch(`${origin}${path}`, { method, headers: { Cookie: cookie, Origin: origin, "Content-Type": "application/json", ...extra }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  }
  async function identity(response: Response, previousCookie = "") {
    assert.equal(response.status, 200, await response.clone().text());
    const cookie = response.headers.getSetCookie().map(value => value.split(";")[0]).join("; ") || previousCookie;
    assert.ok(cookie);
    const me = await request("/v1/me", cookie);
    assert.equal(me.status, 200, await me.clone().text());
    return { cookie, user: await me.json() as { id: string; email: string | null; guest: boolean; emailAvailable: boolean; role: string } };
  }
  async function guest(cookie = "", extra: Record<string, string> = {}) {
    if (cookie) return identity(await request("/v1/auth/sign-in/anonymous", cookie, "POST", {}, extra), cookie);
    const deviceNonce = randomUUID().replace(/-/g, "");
    const fingerprint = `fp-${randomUUID().slice(0, 12)}`;
    const challengeRes = await request("/v1/auth/trial-challenge", "", "POST", { hasFingerprint: true }, extra);
    let pow: unknown;
    if (challengeRes.status === 200) {
      const challenge = await challengeRes.json() as TrialChallengeResponse;
      if (challenge.required) {
        const solution = solveTrialPow(challenge);
        pow = {
          challengeId: challenge.challengeId,
          nonce: challenge.nonce,
          solution,
          expiresAt: challenge.expiresAt,
          signature: challenge.signature,
        };
      }
    }
    return identity(await request("/v1/auth/sign-in/anonymous", "", "POST", { deviceNonce, fingerprint, ...(pow ? { pow } : {}) }, extra), "");
  }
  async function bind(cookie: string, email: string) {
    const sent = await request("/v1/auth/email-otp/request-email-change", cookie, "POST", { newEmail: email });
    assert.equal(sent.status, 200, await sent.clone().text());
    assert.ok(mail.get(email));
    return identity(await request("/v1/auth/email-otp/change-email", cookie, "POST", { newEmail: email, otp: mail.get(email) }), cookie);
  }
  async function login(email: string, cookie = "") {
    if (!app.database.prepare('SELECT id FROM "user" WHERE email=?').get(email)) return bind((await guest(cookie)).cookie, email);
    const sent = await request("/v1/auth/email-otp/send-verification-otp", cookie, "POST", { email, type: "sign-in" });
    assert.equal(sent.status, 200, await sent.clone().text());
    assert.ok(mail.get(email));
    return identity(await request("/v1/auth/sign-in/email-otp", cookie, "POST", { email, otp: mail.get(email) }), cookie);
  }
  return { ...app, root, origin, config, request, guest, bind, login, mail, async dispose() { await app.close(); await rm(root, { recursive: true, force: true }); } };
}

test("Codex HTTP authorization is isolated by account and login session; cancellation and sign-out reject late callbacks", async t => {
  const h = await websiteHarness(); t.after(() => h.dispose());
  const alice = await h.login("codex-alice@example.com"), bob = await h.guest(), sameOwner = await h.login("codex-alice@example.com");
  assert.equal(sameOwner.user.id, alice.user.id);
  const start = await h.request("/v1/chatgpt-codex/authorization", alice.cookie, "POST", {});
  assert.equal(start.status, 200);
  const flow = await start.json() as { transactionId: string; authorizationUrl: string };
  const state = new URL(flow.authorizationUrl).searchParams.get("state")!;
  const callbackUrl = `http://localhost:1455/auth/callback?${new URLSearchParams({ code: "not-a-real-code", state })}`;
  for (const cookie of [bob.cookie, sameOwner.cookie]) {
    const result = await h.request("/v1/chatgpt-codex/authorization/complete", cookie, "POST", { transactionId: flow.transactionId, callbackUrl });
    assert.equal(result.status, 400);
    assert.equal((await h.request("/v1/chatgpt-codex/authorization", cookie, "DELETE")).status, cookie === sameOwner.cookie ? 400 : 200);
  }
  assert.equal((await (await h.request("/v1/chatgpt-codex/connection", alice.cookie)).json() as any).status, "connecting");
  assert.equal((await (await h.request("/v1/chatgpt-plan/connection", alice.cookie)).json() as any).configured, false);
  await h.request("/v1/chatgpt-codex/authorization", alice.cookie, "DELETE");
  assert.equal((await h.request("/v1/chatgpt-codex/authorization/complete", alice.cookie, "POST", { transactionId: flow.transactionId, callbackUrl })).status, 400);
  const second = await (await h.request("/v1/chatgpt-codex/authorization", alice.cookie, "POST", {})).json() as any;
  await h.request("/v1/auth/sign-out", alice.cookie, "POST", {});
  assert.equal((await h.request("/v1/chatgpt-codex/authorization/complete", alice.cookie, "POST", { transactionId: second.transactionId, callbackUrl })).status, 401);
  assert.notEqual((await (await h.request("/v1/chatgpt-codex/connection", sameOwner.cookie)).json() as any).status, "connecting");
});

test("document images require the owning account and snapshot, and recover from trash without changing their bytes", async t => {
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a1ioAAAAASUVORK5CYII=", "base64");
  const h = await websiteHarness({ documentParser: { providerId: "mineru-local", async parse() {
    return { ...await normalizeMineruDocument({ pages: [{ blocks: [{ type: "text", content: "Before" }, { type: "image", content: [{ type: "image_body", image_path: "assets/image.png" }, { type: "image_caption", content: "Caption" }] }, { type: "text", content: "After" }] }] }, "application/pdf", async () => png), parser: { provider: "mineru-local", adapterVersion: 3 } };
  } } }); t.after(() => h.dispose());
  const alice = await h.guest(), bob = await h.guest(), runtime = await h.runtimes.get(alice.user.id);
  const document = await runtime.service.documents.create({ fileName: "test.pdf", mimeType: "application/pdf", bytes: Buffer.from("%PDF-test"), translationMode: "none", idempotencyKey: randomUUID() });
  await runtime.service.researchImports.processTask(document.document.importTaskId);
  const snapshot = runtime.store.getResearchContentSnapshot(runtime.store.getResearchAttachment(document.document.attachmentId)!.contentSnapshotId!)!;
  const path = `/v1/research-sessions/${snapshot.sessionId}/content/${snapshot.id}/resources/${snapshot.resources![0].id}`;
  assert.deepEqual(Buffer.from(await (await h.request(path, alice.cookie)).arrayBuffer()), png);
  assert.equal((await h.request(path, bob.cookie)).status, 404);
  await runtime.store.trashResearchSession(snapshot.sessionId, new Date().toISOString());
  assert.equal((await h.request(path, alice.cookie)).status, 404);
  await runtime.store.restoreResearchSession(snapshot.sessionId);
  assert.deepEqual(Buffer.from(await (await h.request(path, alice.cookie)).arrayBuffer()), png);
  const audit = h.billing.requests({ userId: alice.user.id }) as any[];
  assert.ok(audit.some(event => event.purpose === "document_parsing" && event.status === "completed" && event.amountBasis === "local_compute"));
});

test("document continuation API isolates owners, preserves confirmed work and reuses one new generation", async t => {
  const h = await websiteHarness({}, config => { config.platform = { apiKey: "synthetic-translation-key", model: "deepseek-flash", prices: { input: 1, cachedInput: 0, output: 1, search: 0 } }; });
  t.after(() => h.dispose());
  const alice = await h.guest(), bob = await h.guest(), runtime = await h.runtimes.get(alice.user.id);
  const created = await runtime.service.documents.create({ fileName: "continuation.txt", mimeType: "text/plain", bytes: Buffer.from("Heading\n\nAlpha 12"), translationMode: "none", idempotencyKey: randomUUID() });
  await runtime.service.researchImports.processTask(created.document.importTaskId);
  const source = runtime.store.getResearchContentSnapshot(runtime.store.getResearchAttachment(created.document.attachmentId)!.contentSnapshotId!)!;
  await runtime.service.documents.handleImportCompleted(source);
  const initial = await runtime.service.documents.startTranslation(created.document.id);
  const old = { ...initial, status: "failed" as const, retryable: true, promptVersion: "document-translation-zh-v4.2",
    completedBlockIds: [source.blocks[0].id], translatedBlocks: [{ ...source.blocks[0], text: "已确认的标题" }], progress: { completedBlocks: 1, totalBlocks: source.blocks.length } };
  await runtime.store.saveResearchDocumentTranslationTask(old);
  const path = `/v1/document-sessions/${created.document.id}/translation`, body = { continueFromTaskId: old.id }, headers = { "Idempotency-Key": "continue-confirmed-work" };
  assert.equal((await h.request(path, bob.cookie, "POST", body, headers)).status, 404);
  assert.equal((await h.request(path, alice.cookie, "POST", { ...body, retranslate: true }, headers)).status, 400);
  const response = await h.request(path, alice.cookie, "POST", body, headers);
  assert.equal(response.status, 202); const accepted = await response.json() as any;
  assert.deepEqual(accepted.model, old.model); assert.deepEqual(accepted.translatedBlocks, old.translatedBlocks);
  assert.equal(accepted.continuedFromTaskId, old.id); assert.equal(accepted.generation, old.generation + 1);
  const repeated = await (await h.request(path, alice.cookie, "POST", body, headers)).json() as any;
  assert.equal(repeated.id, accepted.id);
  assert.equal((await h.request(path, alice.cookie, "POST", { continueFromTaskId: "foreign-task" }, headers)).status, 409);
  assert.equal(runtime.store.getResearchDocumentTranslationTask(old.id)?.promptVersion, "document-translation-zh-v4.2");
});

test("platform connections expose selectable models without keys and cannot be edited through personal endpoints", async t => {
  const h = await websiteHarness(); t.after(() => h.dispose());
  const admin = await h.login("admin@example.com"), alice = await h.guest(), bob = await h.guest();
  const input = { providerId: "openai", displayName: "Shared OpenAI", enabled: true, defaultModel: "gpt-4.1-mini", models: [{ modelId: "gpt-4.1-mini", prices: { input: "0.4", cachedInput: "0.1", output: "1.6", search: "0", currency: "USD", cnyPerUnit: "7" } }], apiKey: "synthetic-platform-openai" };
  assert.equal((await h.request("/v1/admin/model-connections", alice.cookie, "POST", input)).status, 403);
  const response = await h.request("/v1/admin/model-connections", admin.cookie, "POST", input);
  assert.equal(response.status, 200, await response.clone().text()); const connection = await response.json() as any;
  const runtime = await h.runtimes.get(alice.user.id);
  assert.equal(runtime.store.getProviderCredential(connection.id), undefined);
  const listed = await (await h.request("/v1/provider-profiles", alice.cookie)).text(); assert.ok(listed.includes(connection.id)); assert.equal(listed.includes(input.apiKey), false);
  assert.equal((await h.request(`/v1/provider-profiles/${connection.id}`, alice.cookie, "DELETE")).status, 403);
  assert.equal((await h.request(`/v1/provider-profiles/${connection.id}/credential`, alice.cookie)).status, 404);
  const personal = await h.request("/v1/provider-profiles", alice.cookie, "POST", { providerId: "openai", displayName: "Personal", model: "gpt-4.1-mini", apiKey: "synthetic-personal", activate: true });
  assert.equal(personal.status, 201, await personal.clone().text()); const owned = await personal.json() as any;
  assert.equal((await (await h.request("/v1/provider-profiles", bob.cookie)).text()).includes(owned.id), false);
  assert.equal((await h.request(`/v1/provider-profiles/${owned.id}/credential`, alice.cookie)).status, 404);
});

test("website model configuration uses the official Flash id and accepts the previous default", async t => {
  const root = await mkdtemp(join(tmpdir(), "clew-website-config-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = { CLEW_WEBSITE_DATA_DIR: root, CLEW_WEBSITE_SECRET: "synthetic-config-secret-".repeat(3),
    CLEW_PLATFORM_API_KEY: "synthetic-config-key", CLEW_PLATFORM_PRICES_CNY: JSON.stringify({ input: 1, cachedInput: 1, output: 1, search: 0.01 }) };
  for (const model of [undefined, "deepseek-flash", "deepseek-v4-flash", "deepseek-v4-pro"]) {
    const config = await websiteConfig({ ...env, CLEW_PLATFORM_MODEL: model });
    assert.equal(config.platform?.model, model === "deepseek-v4-pro" ? model : "deepseek-flash");
  }
  await assert.rejects(websiteConfig({ ...env, CLEW_PLATFORM_MODEL: "unsupported-model" }), /supported official DeepSeek model/);
});

test("website data and its development secret are anchored to the application, independent of the shell directory", async t => {
  const root = await mkdtemp(join(tmpdir(), "clew-website-root-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const first = await websiteConfig({}, root);
  assert.equal(first.dataRoot, join(root, ".clew-website-data", "development"));
  assert.equal((await websiteConfig({}, root)).secret, first.secret);
  assert.equal((await websiteConfig({ CLEW_WEBSITE_DATA_DIR: "custom-data" }, root)).dataRoot, join(root, "custom-data"));
  const absolute = join(root, "explicit-data");
  assert.equal((await websiteConfig({ CLEW_WEBSITE_DATA_DIR: absolute }, join(root, "another-workspace"))).dataRoot, absolute);
});

test("two website databases on the same browser host keep their accounts and cookies independent, even with the same secret", async t => {
  const a = await websiteHarness(), b = await websiteHarness();
  t.after(async () => { await a.dispose(); await b.dispose(); });
  const alice = await a.login("alice@example.com");
  const created = await a.request("/v1/research-sessions", alice.cookie, "POST", { title: "keep Alice's history" }, { "Idempotency-Key": randomUUID() });
  assert.equal(created.status, 201);
  const session = await created.json() as { id: string };
  const bob = await b.guest(alice.cookie);
  const name = (cookie: string) => cookie.slice(0, cookie.indexOf("="));
  assert.notEqual(name(alice.cookie), name(bob.cookie));
  const browserCookies = `${alice.cookie}; ${bob.cookie}`;
  assert.equal((await (await a.request("/v1/me", browserCookies)).json() as { id: string }).id, alice.user.id);
  assert.equal((await (await b.request("/v1/me", browserCookies)).json() as { id: string }).id, bob.user.id);
  assert.equal((await a.request(`/v1/research-sessions/${session.id}`, browserCookies)).status, 200);
  assert.equal((await b.request(`/v1/research-sessions/${session.id}`, browserCookies)).status, 404);
  const logout = await b.request("/v1/auth/sign-out", browserCookies, "POST", {});
  assert.equal(logout.status, 200);
  assert.ok(logout.headers.getSetCookie().every(cookie => !cookie.startsWith(`${name(alice.cookie)}=`)));
  assert.equal((await a.request("/v1/me", alice.cookie)).status, 200);
});

test("a website restart on another port keeps the same namespaced browser identity", async t => {
  const h = await websiteHarness();
  let restarted: Awaited<ReturnType<typeof createWebsiteServer>> | undefined;
  t.after(async () => { await restarted?.close(); await h.dispose(); });
  const alice = await h.login("restart-cookie@example.com");
  const reservation = createServer();
  const port = await listenOnFetchSafePort(reservation);
  await new Promise<void>(resolve => reservation.close(() => resolve()));
  await h.close();
  const origin = `http://127.0.0.1:${port}`;
  restarted = await createWebsiteServer({ ...h.config, port, origin }, { autoRunTasks: false });
  await new Promise<void>(resolve => restarted!.server.listen(port, "127.0.0.1", resolve));
  const me = await fetch(`${origin}/v1/me`, { headers: { Cookie: alice.cookie } });
  assert.equal(me.status, 200);
  assert.equal((await me.json() as { id: string }).id, alice.user.id);
  assert.equal(restarted.database.prepare('SELECT COUNT(*) AS n FROM "user"').get()?.n, 1);
});

function legacyCookie(cookie: string): string {
  return cookie.replace(/clew-[a-f0-9-]+\.session_token=/, "better-auth.session_token=");
}

test("valid legacy guest and email cookies migrate without changing accounts or rewriting the shared cookie", async t => {
  const h = await websiteHarness(); t.after(() => h.dispose());
  for (const account of [await h.guest(), await h.login("existing@example.com")]) {
    const oldCookie = legacyCookie(account.cookie);
    assert.notEqual(oldCookie, account.cookie);
    const me = await h.request("/v1/me", oldCookie);
    assert.equal(me.status, 200);
    assert.equal((await me.json() as { id: string }).id, account.user.id);
    const migrated = me.headers.getSetCookie();
    assert.equal(migrated.length, 1);
    assert.ok(migrated[0].startsWith(account.cookie + ";"));
    assert.match(migrated[0], /HttpOnly; SameSite=Lax; Max-Age=\d+/);
    assert.equal((await h.request("/v1/me", migrated[0].split(";")[0])).status, 200);
  }
  assert.equal(h.database.prepare('SELECT COUNT(*) AS n FROM "user"').get()?.n, 2);
});

test("legacy migration rejects foreign or forged cookies and never overrides an explicit scoped identity", async t => {
  const a = await websiteHarness(), b = await websiteHarness();
  t.after(async () => { await a.dispose(); await b.dispose(); });
  const first = await a.guest(), second = await a.guest();
  const legacy = legacyCookie(first.cookie);
  assert.equal((await b.request("/v1/me", legacy)).status, 401, "a valid signature alone cannot select a different database's user");
  assert.equal((await a.request("/v1/me", legacy + "tampered")).status, 401);
  const scoped = `${second.cookie}; ${legacy}`;
  assert.equal((await (await a.request("/v1/me", scoped)).json() as { id: string }).id, second.user.id);
  assert.equal((await a.request("/v1/me", `${second.cookie}tampered; ${legacy}`)).status, 401);
  const logout = await a.request("/v1/auth/sign-out", legacy, "POST", {});
  assert.equal(logout.status, 200);
  const sessionCookies = logout.headers.getSetCookie().filter(cookie => cookie.includes(".session_token="));
  assert.equal(sessionCookies.length, 1, "logout must replace the cookie emitted by migration");
  assert.match(sessionCookies[0], /Max-Age=0/i);
  assert.equal((await a.request("/v1/me", legacy)).status, 401, "logout must not resurrect the legacy session");
  assert.equal((await a.request("/v1/me", first.cookie)).status, 401);
  assert.equal((await a.request("/v1/me", second.cookie)).status, 200);
});

test("website guest sessions enforce identity, origin, admin access and owner-bound content", async t => {
  const h = await websiteHarness(); t.after(() => h.dispose());
  assert.equal((await h.request("/v1/research-sessions")).status, 401);
  assert.equal((await h.request("/v1/session", "", "POST", {})).status, 401);
  const a = await h.guest(), b = await h.guest();
  assert.equal(a.user.guest, true);
  assert.equal(a.user.email, null);
  assert.notEqual(a.user.id, b.user.id);
  assert.equal((await h.guest(a.cookie)).user.id, a.user.id);
  assert.equal(a.user.role, "user");
  assert.equal((await h.request("/v1/admin/accounts", a.cookie)).status, 403);
  assert.equal((await h.request("/v1/research-sessions", a.cookie, "POST", {}, { Origin: "https://evil.example" })).status, 403);
  const created = await h.request("/v1/research-sessions", a.cookie, "POST", { title: "Alice private material" }, { "Idempotency-Key": randomUUID() });
  assert.equal(created.status, 201, await created.clone().text());
  const session = await created.json() as { id: string };
  assert.equal((await h.request(`/v1/research-sessions/${session.id}`, a.cookie)).status, 200);
  for (const [method, path] of [["GET", `/v1/research-sessions/${session.id}`], ["GET", `/v1/research-nodes/${session.id}`], ["DELETE", `/v1/research-sessions/${session.id}`]]) {
    assert.equal((await h.request(path, b.cookie, method)).status, 404);
  }
  assert.deepEqual(await (await h.request("/v1/research-sessions", b.cookie)).json(), []);
  const runtime = await h.runtimes.get(a.user.id);
  await runtime.store.saveSetting("website-isolation-sentinel", "alice-only");
  assert.equal((await h.runtimes.get(b.user.id)).store.getSetting("website-isolation-sentinel"), undefined);
  const key = "test-only-personal-key-do-not-log";
  assert.equal((await h.request("/v1/account/provider", a.cookie, "PUT", { apiKey: key })).status, 200);
  assert.equal(runtime.store.getProviderCredential("website-personal"), key);
  const profile = runtime.store.getProviderProfile("website-personal")!;
  assert.equal(profile.model, "deepseek-flash");
  const catalog = await (await h.request("/v1/model-catalog", a.cookie)).json() as { connections: { connectionId: string; models: { modelId: string }[] }[] };
  const models = catalog.connections.find(connection => connection.connectionId === profile.id)!.models.map(model => model.modelId);
  assert.deepEqual(models, ["deepseek-flash", "deepseek-v4-pro"]);
  for (const model of models) assert.doesNotThrow(() => runtime.validateProfile({ ...profile, model }));
  assert.doesNotThrow(() => runtime.validateProfile({ ...profile, model: "another-personal-model" }), "personal models are no longer blocked by the website-only DeepSeek whitelist");
  assert.equal((await readFile(join(runtime.root, "clew.sqlite"))).includes(key), false);
  for (const path of ["/v1/provider-profiles/website-personal/credential", "/v1/auth/email-otp/get-verification-otp"]) {
    assert.equal((await h.request(path, a.cookie)).status, 404);
  }
  assert.equal((await h.request("/v1/chatgpt-plan/connection", a.cookie)).status, 200);
  assert.equal((await h.request("/v1/chatgpt-codex/connection", a.cookie)).status, 200);
  assert.equal((await h.request("/v1/auth/sign-out", a.cookie, "POST", {})).status, 200);
  assert.equal((await h.request("/v1/me", a.cookie)).status, 401);
  assert.equal((await h.request("/v1/me", b.cookie)).status, 200);
  assert.equal((await h.request("/v1/me", b.cookie, "GET", undefined, { "X-Clew-User": a.user.id })).status, 401);
  const admin = await h.login("admin@example.com");
  assert.equal(admin.user.role, "admin");
  assert.equal((await h.request("/v1/admin/accounts", admin.cookie, "PUT", { userId: b.user.id, disabled: true })).status, 200);
  assert.equal((await h.request("/v1/me", b.cookie)).status, 401);
});

test("opening an existing personal connection upgrades the old Flash default without replacing its key", async t => {
  const h = await websiteHarness(); t.after(() => h.dispose());
  const visitor = await h.guest();
  await h.runtimes.setPersonalKey(visitor.user.id, "synthetic-legacy-personal-key");
  const runtime = await h.runtimes.get(visitor.user.id);
  const previous = { ...runtime.store.getProviderProfile("website-personal")!, model: "deepseek-v4-flash" };
  await runtime.store.saveProviderProfile(previous);
  await h.runtimes.closeUser(visitor.user.id);
  const restored = await h.runtimes.get(visitor.user.id);
  const profile = restored.store.getProviderProfile("website-personal")!;
  assert.equal(profile.model, "deepseek-flash");
  assert.equal(profile.configurationVersion, previous.configurationVersion + 1);
  assert.equal(restored.store.getProviderCredential(profile.id), "synthetic-legacy-personal-key");
  assert.doesNotThrow(() => restored.validateProfile(profile));
  assert.throws(() => restored.validateProfile(previous), /模型配置已变更/);
  await h.runtimes.closeUser(visitor.user.id);
  assert.equal((await h.runtimes.get(visitor.user.id)).store.getProviderProfile("website-personal")?.configurationVersion, profile.configurationVersion);
});

test("guests work without SMTP; optional email actions report unavailable and never fake delivery", async t => {
  const h = await websiteHarness({ sendOtp: undefined }); t.after(() => h.dispose());
  const production = await websiteConfig({ NODE_ENV: "production", CLEW_PUBLIC_ORIGIN: "https://clew.example.com", CLEW_WEBSITE_DATA_DIR: h.root, CLEW_WEBSITE_SECRET: h.config.secret });
  assert.equal(production.smtp, undefined);
  const response = await h.request("/v1/auth/sign-in/anonymous", "", "POST", { id: "chosen-owner", email: "admin@example.com", role: "admin" });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { success: true });
  assert.ok(response.headers.getSetCookie().some(cookie => /HttpOnly/i.test(cookie)));
  const cookie = response.headers.getSetCookie().map(value => value.split(";")[0]).join("; ");
  const visitor = await h.guest(cookie);
  assert.equal(visitor.user.emailAvailable, false);
  assert.equal(visitor.user.role, "user");
  assert.notEqual(visitor.user.id, "chosen-owner");
  assert.equal(h.database.prepare('SELECT COUNT(*) AS n FROM "user"').get()?.n, 1);
  for (const [path, body] of [["/v1/auth/email-otp/request-email-change", { newEmail: "test@qq.com" }], ["/v1/auth/email-otp/send-verification-otp", { email: "test@qq.com", type: "sign-in" }]] as const) {
    const result = await h.request(path, cookie, "POST", body);
    assert.equal(result.status, 503);
    assert.equal((await result.json() as { error: { code: string } }).error.code, "email_unavailable");
  }
  await assert.rejects(readFile(join(h.root, "development-mail")), { code: "ENOENT" });
  assert.equal((await h.request("/v1/auth/sign-in/anonymous", "", "POST", {}, { Origin: "https://evil.example" })).status, 403);
  assert.equal((await h.request("/v1/me", cookie, "DELETE", { confirmation: "删除" })).status, 200);
  assert.equal((await h.request("/v1/me", cookie)).status, 401);
});

test("binding preserves guest data, key and balance; another browser recovers the same owner without merging", async t => {
  const h = await websiteHarness(); t.after(() => h.dispose());
  h.billing.configure({ enabled: true, trialCny: 1, totalBudgetCny: 10 });
  const visitor = await h.guest(), other = await h.guest();
  const created = await h.request("/v1/research-sessions", visitor.cookie, "POST", { title: "visitor history" }, { "Idempotency-Key": randomUUID() });
  assert.equal(created.status, 201);
  const chat = await created.json() as { id: string };
  const runtime = await h.runtimes.get(visitor.user.id);
  await h.runtimes.setPersonalKey(visitor.user.id, "synthetic-bound-key");
  const call = h.billing.admit(visitor.user.id, "platform", "chat", money(0.25)); h.billing.settle(call, money(0.25));
  const before = h.billing.view(visitor.user.id);
  const sent = await h.request("/v1/auth/email-otp/request-email-change", visitor.cookie, "POST", { newEmail: "admin@example.com" });
  assert.equal(sent.status, 200);
  assert.equal((await h.request("/v1/admin/accounts", visitor.cookie)).status, 403, "unverified mailbox never grants administration");
  const otp = h.mail.get("admin@example.com");
  assert.equal((await h.request("/v1/auth/email-otp/change-email", other.cookie, "POST", { newEmail: "admin@example.com", otp })).status, 400, "binding OTP belongs to the requesting visitor");
  const bound = await h.request("/v1/auth/email-otp/change-email", visitor.cookie, "POST", { newEmail: "admin@example.com", otp });
  assert.equal(bound.status, 200, await bound.clone().text());
  const me = await (await h.request("/v1/me", visitor.cookie)).json() as { id: string; guest: boolean; role: string };
  assert.equal(me.id, visitor.user.id); assert.equal(me.guest, false); assert.equal(me.role, "admin");
  assert.equal((await h.runtimes.get(me.id)).root, runtime.root);
  assert.deepEqual(h.billing.view(me.id), before);
  assert.equal((await h.request(`/v1/research-sessions/${chat.id}`, visitor.cookie)).status, 200);
  assert.equal((await h.request(`/v1/research-sessions/${chat.id}`, other.cookie)).status, 404);
  assert.equal((await h.request("/v1/auth/email-otp/request-email-change", visitor.cookie, "POST", { newEmail: "new@example.com" })).status, 409);
  assert.equal((await h.request("/v1/auth/email-otp/request-email-change", other.cookie, "POST", { newEmail: "admin@example.com" })).status, 409);
  const restored = await h.login("admin@example.com", other.cookie);
  assert.equal(restored.user.id, visitor.user.id);
  assert.equal((await h.request("/v1/me", other.cookie)).status, 401);
  assert.equal((await h.request(`/v1/research-sessions/${chat.id}`, restored.cookie)).status, 200);
  assert.equal((await h.runtimes.get(restored.user.id)).store.getProviderCredential("website-personal"), "synthetic-bound-key");
  assert.deepEqual(h.billing.view(restored.user.id), before);
  assert.equal(h.accounts.get(other.user.id)?.status, "active", "switching identity does not silently delete visitor data");
});

test("SMTP delivery failures return an error and leave visitor access intact", async t => {
  const h = await websiteHarness({ sendOtp: async email => { if (email === "delivery@example.com") throw new Error("synthetic-delivery-failure"); } }); t.after(() => h.dispose());
  const visitor = await h.guest(), other = await h.guest();
  const [sent, successful] = await Promise.all([
    h.request("/v1/auth/email-otp/request-email-change", visitor.cookie, "POST", { newEmail: "delivery@example.com" }),
    h.request("/v1/auth/email-otp/request-email-change", other.cookie, "POST", { newEmail: "delivered@example.com" }),
  ]);
  assert.equal(sent.status, 503);
  assert.equal(successful.status, 200, "another visitor's successful delivery is independent");
  assert.equal((await sent.text()).includes("synthetic-delivery-failure"), false);
  assert.equal((await h.request("/v1/me", visitor.cookie)).status, 200);
});

test("deleting an account removes files, sessions and credentials; new visits have a separate identity", async t => {
  const h = await websiteHarness(); t.after(() => h.dispose());
  h.billing.configure({ enabled: true, trialCny: 1, totalBudgetCny: 10 });
  const a = await h.login("deletion@example.com");
  assert.equal(h.billing.view(a.user.id).grantedCny, 1);
  await h.request("/v1/account/provider", a.cookie, "PUT", { apiKey: "test-key" });
  const runtime = await h.runtimes.get(a.user.id);
  const root = runtime.root;
  assert.equal((await h.request("/v1/me", a.cookie, "DELETE", { confirmation: "wrong@example.com" })).status, 400);
  assert.equal((await h.request("/v1/me", a.cookie, "DELETE", { confirmation: a.user.email })).status, 200);
  await assert.rejects(readFile(join(root, "clew.sqlite")), { code: "ENOENT" });
  assert.equal((await h.request("/v1/me", a.cookie)).status, 401);
  const again = await h.login(a.user.email!);
  assert.notEqual(again.user.id, a.user.id);
  assert.equal(h.billing.view(again.user.id).grantedCny, 1);
  assert.equal(h.database.prepare('SELECT COUNT(*) AS total FROM "user" WHERE id=?').get(a.user.id)?.total, 0);
  assert.ok((await readFile(join(h.root, "privacy", "deletions.jsonl"), "utf8")).includes(a.user.id));
});

test("official model requests, background purposes and imports use only the authenticated user's runtime", async t => {
  const paid: string[] = [];
  const h = await websiteHarness({ physicalProvider: profile => ({ name: "deepseek", defaultModel: profile.model,
    async complete() { throw new Error("test expects stream"); },
    async *completeStream(request) { assert.equal(request.model, "deepseek-flash"); paid.push(profile.id); yield { type: "delta", text: "owner-private-output" }; yield { type: "done", model: request.model, usage: { inputTokens: 1, outputTokens: 1 } }; },
  }) }, config => { config.platform = { apiKey: "test-platform-key", model: "deepseek-flash", prices: { input: 1, cachedInput: 1, output: 1, search: 0.01 } }; });
  t.after(() => h.dispose());
  h.billing.configure({ enabled: true, trialCny: 1, totalBudgetCny: 10 });
  const a = await h.login("owner@example.com"), b = await h.login("other@example.com");
  const result = await h.request("/v1/research-sessions/first-turn", a.cookie, "POST", { content: "isolation sentinel", webSearchMode: "off" }, { "Idempotency-Key": randomUUID() });
  assert.equal(result.status, 201, await result.clone().text());
  const accepted = await result.json() as { session: { id: string }; task: { id: string } };
  const runtime = await h.runtimes.get(a.user.id);
  await runtime.service.research.processTask(accepted.task.id);
  assert.equal(runtime.store.getResearchTask(accepted.task.id)?.status, "completed");
  assert.ok(paid.includes("website-platform"));
  await h.runtimes.get(b.user.id);
  for (const path of [`/v1/research-tasks/${accepted.task.id}`, `/v1/research-tasks/${accepted.task.id}/events`]) assert.equal((await h.request(path, b.cookie)).status, 404);
  const upload = await fetch(`${h.origin}/v1/research-sessions/${accepted.session.id}/imports`, { method: "POST", headers: { Cookie: a.cookie, Origin: h.origin, "Content-Type": "text/plain", "X-File-Name": "private.txt", "Idempotency-Key": randomUUID() }, body: "Private attachment body" });
  assert.equal(upload.status, 202, await upload.clone().text());
  const imported = await upload.json() as { task: { id: string } };
  await runtime.service.researchImports.processTask(imported.task.id);
  const task = runtime.store.getResearchImportTask(imported.task.id)!;
  assert.equal(task.status, "completed");
  assert.equal((await h.request(`/v1/research-sessions/${accepted.session.id}/imports/${task.id}`, b.cookie)).status, 404);
  const ownSearch = await h.request("/v1/semantic-search/search", a.cookie, "POST", { query: "sentinel" });
  const otherSearch = await h.request("/v1/semantic-search/search", b.cookie, "POST", { query: "sentinel" });
  assert.equal(ownSearch.status, 200, await ownSearch.clone().text());
  assert.ok((await ownSearch.text()).includes(accepted.session.id));
  assert.equal((await otherSearch.text()).includes(accepted.session.id), false);
  assert.equal(h.billing.view(b.user.id).spentCny, 0);
  assert.equal(runtime.store.getProviderCredential("website-platform"), undefined, "platform key never copied to user storage");
});

test("disabling an account aborts its live model and event stream before closing the content database", async t => {
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  let cancelled = false;
  const h = await websiteHarness({ physicalProvider: profile => ({ name: "deepseek", defaultModel: profile.model,
    async complete() { throw new Error("Expected stream"); },
    async *completeStream(request) {
      entered();
      yield { type: "delta", text: "partial" };
      await new Promise<void>(resolve => { if (request.signal?.aborted) resolve(); else request.signal?.addEventListener("abort", () => resolve(), { once: true }); });
      cancelled = true;
      request.signal?.throwIfAborted();
    },
  }) }, config => { config.platform = { apiKey: "synthetic-key", model: "deepseek-flash", prices: { input: 1, cachedInput: 1, output: 1, search: 0.01 } }; });
  t.after(() => h.dispose());
  h.billing.configure({ enabled: true, trialCny: 1, totalBudgetCny: 10 });
  const admin = await h.login("admin@example.com"), user = await h.login("running@example.com");
  const response = await h.request("/v1/research-sessions/first-turn", user.cookie, "POST", { content: "keep running", webSearchMode: "off" }, { "Idempotency-Key": randomUUID() });
  assert.equal(response.status, 201);
  const turn = await response.json() as { task: { id: string } };
  const runtime = await h.runtimes.get(user.user.id);
  const processing = runtime.service.research.processTask(turn.task.id);
  await started;
  const stream = await h.request(`/v1/research-tasks/${turn.task.id}/events`, user.cookie);
  assert.equal(stream.status, 200);
  const reader = stream.body!.getReader();
  await reader.read();
  assert.equal((await h.request("/v1/admin/accounts", admin.cookie, "PUT", { userId: user.user.id, disabled: true })).status, 200);
  await processing;
  assert.equal(cancelled, true);
  assert.equal(h.billing.view(user.user.id).reconciliationPending, true);
  assert.equal((await h.request("/v1/me", user.cookie)).status, 401);
  await reader.cancel().catch(() => undefined);
});

test("restart recovers queued work only after owner credentials and metering are ready", async t => {
  let calls = 0;
  const physicalProvider: NonNullable<Parameters<typeof createWebsiteServer>[1]>["physicalProvider"] = profile => ({
    name: "deepseek", defaultModel: profile.model,
    async complete() { throw new Error("Expected stream"); },
    async *completeStream(request) {
      calls += 1;
      yield { type: "delta", text: "Recovered private answer" };
      yield { type: "done", model: request.model, usage: { inputTokens: 2, outputTokens: 3 } };
    },
  });
  const h = await websiteHarness({ physicalProvider }, config => { config.platform = {
    apiKey: "synthetic-recovery-key", model: "deepseek-flash", prices: { input: 1, cachedInput: 1, output: 1, search: 0.01 },
  }; });
  let reopened: Awaited<ReturnType<typeof createWebsiteServer>> | undefined;
  t.after(async () => { await reopened?.close(); await h.dispose(); });
  h.billing.configure({ enabled: true, trialCny: 1, totalBudgetCny: 10 });
  const a = await h.login("restart@example.com");
  const response = await h.request("/v1/research-sessions/first-turn", a.cookie, "POST", { content: "queued before restart", webSearchMode: "off" }, { "Idempotency-Key": randomUUID() });
  assert.equal(response.status, 201);
  const accepted = await response.json() as { task: { id: string } };
  const runtime = await h.runtimes.get(a.user.id);
  assert.equal(runtime.store.getResearchTask(accepted.task.id)?.status, "queued");
  const file = join(runtime.root, "clew.sqlite");
  const snapshot = join(h.root, "queued.sqlite");
  const reader = new DatabaseSync(file, { readOnly: true });
  try { await backup(reader, snapshot); } finally { reader.close(); }
  await h.close();
  // Restore a consistent pre-shutdown queued state to simulate an interrupted process.
  await copyFile(snapshot, file); await rm(snapshot);
  const originalRestore = CaptureService.prototype.restoreModelGateway;
  CaptureService.prototype.restoreModelGateway = async function () { await nextTurn(); return originalRestore.call(this); };
  try { reopened = await createWebsiteServer(h.config, { physicalProvider }); }
  finally { CaptureService.prototype.restoreModelGateway = originalRestore; }
  const restored = await reopened.runtimes.get(a.user.id);
  await assert.doesNotReject(async () => {
    while (["queued", "running", "streaming"].includes(restored.store.getResearchTask(accepted.task.id)!.status)) await nextTurn();
    assert.equal(restored.store.getResearchTask(accepted.task.id)?.status, "completed");
  });
  assert.ok(calls > 0);
  assert.ok(reopened.billing.view(a.user.id).spentCny > 0);
  const records = reopened.database.prepare("SELECT COUNT(*) AS n FROM website_calls WHERE user_id=?").get(a.user.id);
  assert.equal(records?.n, calls, "every recovered physical call is metered for its owner");
});

test("quota_exhausted retry, quotaStopped regenerate, follow-up, and explanation retry recover seamlessly after configuring personal API key", async t => {
  const executed: Array<{ profileId: string; model: string }> = [];
  let failPersonalOnce = false;
  const h = await websiteHarness({
    physicalProvider: profile => ({
      name: profile.providerId,
      defaultModel: profile.model,
      async complete(request) {
        executed.push({ profileId: profile.id, model: request.model });
        return { content: `completed:${profile.id}:${request.model}`, model: request.model, usage: { inputTokens: 10, outputTokens: 20 } };
      },
      async *completeStream(request) {
        executed.push({ profileId: profile.id, model: request.model });
        if (failPersonalOnce && profile.managedBy !== "platform") {
          failPersonalOnce = false;
          throw new Error("synthetic personal upstream error");
        }
        if (profile.managedBy === "platform" && request.maxTokens && request.maxTokens < 1000) {
          yield { type: "delta", text: "截断前的平台回答" };
          yield { type: "done", model: request.model, finishReason: "length", usage: { inputTokens: 10, outputTokens: request.maxTokens } };
          return;
        }
        yield { type: "delta", text: `answer-from:${profile.id}:${request.model}` };
        yield { type: "done", model: request.model, finishReason: "stop", usage: { inputTokens: 10, outputTokens: 20 } };
      },
    }),
  }, config => {
    // Output price = 10 CNY/1M => 256 tokens need 0.00256 CNY.
    config.platform = { apiKey: "synthetic-platform-key", model: "deepseek-flash", prices: { input: 0, cachedInput: 0, output: 10, search: 0 } };
  });
  t.after(() => h.dispose());

  // 1) Strict mode with trialCny = 0.002 (< 256 tokens) => Layer 1 rejects immediately with quota_exhausted.
  h.billing.configure({ enabled: true, trialCny: 0.002, totalBudgetCny: 100, allowOverrunLastTask: false });
  const alice = await h.guest();
  const runtime = await h.runtimes.get(alice.user.id);
  const firstTurnRes = await h.request("/v1/research-sessions/first-turn", alice.cookie, "POST", {
    content: "额度不足时提问",
    webSearchMode: "off",
    thinking: "low",
    thinkingEnabled: true,
  }, { "Idempotency-Key": randomUUID() });
  assert.equal(firstTurnRes.status, 201, await firstTurnRes.clone().text());
  const firstTurn = await firstTurnRes.json() as { session: { id: string }; task: { id: string; executionIntent?: { frozenAt: string; model: { connectionId?: string } } } };
  const originalFrozenAt = firstTurn.task.executionIntent?.frozenAt;
  assert.equal(firstTurn.task.executionIntent?.model.connectionId, "website-platform");

  await runtime.service.research.processTask(firstTurn.task.id);
  const failedTask = runtime.store.getResearchTask(firstTurn.task.id)!;
  assert.equal(failedTask.status, "failed");
  assert.equal(failedTask.error?.code, "quota_exhausted");
  assert.match(failedTask.error?.message ?? "", /剩余免费体验额度不足以完成本次回答/);
  assert.equal(executed.length, 0, "Layer 1 must reject locally before any upstream call");

  // Retrying BEFORE configuring a personal API key must stay on platform and fail with quota_exhausted again.
  const retryBeforeKey = await h.request(`/v1/research-tasks/${firstTurn.task.id}/retry`, alice.cookie, "POST", {});
  assert.equal(retryBeforeKey.status, 202, await retryBeforeKey.clone().text());
  await runtime.service.research.processTask(firstTurn.task.id);
  assert.equal(runtime.store.getResearchTask(firstTurn.task.id)?.status, "failed");
  assert.equal(runtime.store.getResearchTask(firstTurn.task.id)?.error?.code, "quota_exhausted");
  assert.equal(executed.length, 0);

  // User configures a personal API key (different provider without DeepSeek thinking level "low") via Settings API.
  const savePersonalRes = await h.request("/v1/provider-profiles", alice.cookie, "POST", {
    providerId: "openai",
    displayName: "My OpenAI",
    model: "gpt-4.1-mini",
    apiKey: "synthetic-personal-openai-key",
  });
  assert.equal(savePersonalRes.status, 201, await savePersonalRes.clone().text());
  const personalA = await savePersonalRes.json() as { id: string };
  const providerSummary = await (await h.request("/v1/account/provider", alice.cookie)).json() as { source: string; configured: boolean };
  assert.equal(providerSummary.source, "personal");
  assert.equal(providerSummary.configured, true);

  // Clicking "重新生成" (POST /retry) WITHOUT manually changing the composer dropdown must reroute to personalA!
  const retryAfterKey = await h.request(`/v1/research-tasks/${firstTurn.task.id}/retry`, alice.cookie, "POST", {});
  assert.equal(retryAfterKey.status, 202, await retryAfterKey.clone().text());
  const queuedAfterKey = await retryAfterKey.json() as { executionIntent?: { frozenAt: string; model: { connectionId?: string; modelId?: string } } };
  assert.equal(queuedAfterKey.executionIntent?.model.connectionId, personalA.id);
  assert.equal(queuedAfterKey.executionIntent?.model.modelId, "gpt-4.1-mini");
  assert.equal(queuedAfterKey.executionIntent?.frozenAt, originalFrozenAt, "quota recovery retry preserves original frozenAt");

  await runtime.service.research.processTask(firstTurn.task.id);
  const recoveredTask = runtime.store.getResearchTask(firstTurn.task.id)!;
  assert.equal(recoveredTask.status, "completed");
  assert.equal(runtime.store.getResearchMessage(recoveredTask.outputMessageId)?.content, `answer-from:${personalA.id}:gpt-4.1-mini`);
  assert.equal(runtime.store.getResearchNode(firstTurn.session.id)?.composerPreferences?.modelSelection?.connectionId, personalA.id);
  assert.equal(h.billing.view(alice.user.id).spentCny, 0, "personal key retry must not consume platform balance");

  // 2) Explicit composer switch to a second personal connection before retrying a quota_exhausted task respects explicit choice,
  //    and a personal failure NEVER falls back to platform.
  const savePersonalBRes = await h.request("/v1/provider-profiles", alice.cookie, "POST", {
    providerId: "deepseek",
    displayName: "My DeepSeek",
    model: "deepseek-flash",
    apiKey: "synthetic-personal-deepseek-key",
  });
  assert.equal(savePersonalBRes.status, 201);
  const personalB = await savePersonalBRes.json() as { id: string };
  const secondTurnRes = await h.request(`/v1/research-nodes/${firstTurn.session.id}/messages`, alice.cookie, "POST", {
    content: "切回平台触发额度不足",
    webSearchMode: "off",
    modelSelection: { connectionId: "website-platform", modelId: "deepseek-flash" },
  }, { "Idempotency-Key": randomUUID() });
  assert.equal(secondTurnRes.status, 202, await secondTurnRes.clone().text());
  const secondTurn = await secondTurnRes.json() as { task: { id: string } };
  await runtime.service.research.processTask(secondTurn.task.id);
  assert.equal(runtime.store.getResearchTask(secondTurn.task.id)?.error?.code, "quota_exhausted");

  // User explicitly switches composer to personalB, then clicks retry -> must use personalB (not personalA).
  await runtime.service.updateResearchNodeComposerPreferences(firstTurn.session.id, {
    webSearchMode: "off",
    thinkingEnabled: false,
    modelSelection: { connectionId: personalB.id, modelId: "deepseek-flash" },
  });
  failPersonalOnce = true;
  assert.equal((await h.request(`/v1/research-tasks/${secondTurn.task.id}/retry`, alice.cookie, "POST", {})).status, 202);
  await runtime.service.research.processTask(secondTurn.task.id);
  const personalFailed = runtime.store.getResearchTask(secondTurn.task.id)!;
  assert.equal(personalFailed.status, "failed");
  assert.equal(personalFailed.error?.code, "provider_error");
  assert.equal(executed.at(-1)?.profileId, personalB.id);

  // Retrying personal failure must stay on personalB and NEVER fall back to website-platform.
  assert.equal((await h.request(`/v1/research-tasks/${secondTurn.task.id}/retry`, alice.cookie, "POST", {})).status, 202);
  await runtime.service.research.processTask(secondTurn.task.id);
  assert.equal(runtime.store.getResearchTask(secondTurn.task.id)?.status, "completed");
  assert.equal(executed.at(-1)?.profileId, personalB.id);

  // 3) Layer-2 quotaStopped completed turn + configuring personal API key + regenerate (and follow-up on exhausted node).
  h.billing.configure({ enabled: true, trialCny: 0.005, totalBudgetCny: 100, allowOverrunLastTask: false });
  const bob = await h.guest();
  const bobRuntime = await h.runtimes.get(bob.user.id);
  const bobTurnRes = await h.request("/v1/research-sessions/first-turn", bob.cookie, "POST", {
    content: "触发流式额度上限截断",
    webSearchMode: "off",
  }, { "Idempotency-Key": randomUUID() });
  assert.equal(bobTurnRes.status, 201);
  const bobTurn = await bobTurnRes.json() as { session: { id: string }; task: { id: string } };
  await bobRuntime.service.research.processTask(bobTurn.task.id);
  const bobStopped = bobRuntime.store.getResearchTask(bobTurn.task.id)!;
  assert.equal(bobStopped.status, "completed");
  assert.equal(bobStopped.completionMetadata?.quotaStopped, true);
  assert.equal(h.billing.view(bob.user.id).availableCny, 0);

  // Also test a selection explanation hitting quota_exhausted on Bob's exhausted account before configuring key.
  const selRes = await h.request(`/v1/research-sessions/${bobTurn.session.id}/selections`, bob.cookie, "POST", {
    anchor: { kind: "message", messageId: bobStopped.outputMessageId, blockOrdinal: 0, startOffset: 0, endOffset: 4, exact: "截断前的" },
  }, { "Idempotency-Key": randomUUID() });
  assert.equal(selRes.status, 201, await selRes.clone().text());
  const { selection } = await selRes.json() as { selection: { id: string } };
  const previewRes = await h.request(`/v1/research-nodes/${bobTurn.session.id}/selection-explanations`, bob.cookie, "POST", {
    selectionId: selection.id,
  }, { "Idempotency-Key": randomUUID() });
  assert.equal(previewRes.status, 202, await previewRes.clone().text());
  const { preview } = await previewRes.json() as { preview: { id: string } };
  await bobRuntime.service.termPreviews.processTask(preview.id);
  assert.equal(bobRuntime.store.getResearchTermPreview(preview.id)?.status, "failed");
  assert.equal(bobRuntime.store.getResearchTermPreview(preview.id)?.error?.code, "quota_exhausted");

  // Bob configures personal API key in Settings.
  const bobKeyRes = await h.request("/v1/provider-profiles", bob.cookie, "POST", {
    providerId: "deepseek",
    displayName: "Bob DeepSeek",
    model: "deepseek-flash",
    apiKey: "synthetic-bob-personal-key",
  });
  assert.equal(bobKeyRes.status, 201);
  const bobPersonal = await bobKeyRes.json() as { id: string };

  // Retrying the quota_exhausted selection explanation switches to Bob's personal key and completes.
  const retryPreviewRes = await h.request(`/v1/research-term-preview-tasks/${preview.id}/retry`, bob.cookie, "POST", {});
  assert.equal(retryPreviewRes.status, 202, await retryPreviewRes.clone().text());
  await bobRuntime.service.termPreviews.processTask(preview.id);
  assert.equal(bobRuntime.store.getResearchTermPreview(preview.id)?.status, "completed");
  assert.equal(executed.at(-1)?.profileId, bobPersonal.id);

  // Clicking "重新生成" (POST /regenerate) on a quotaStopped completed turn switches to Bob's personal key and completes.
  // Reset composer back to platform first to explicitly prove regenerate itself migrates off platform too.
  await bobRuntime.service.updateResearchNodeComposerPreferences(bobTurn.session.id, {
    webSearchMode: "off",
    thinkingEnabled: false,
    modelSelection: { connectionId: "website-platform", modelId: "deepseek-flash" },
  });
  const regenRes = await h.request(`/v1/research-tasks/${bobTurn.task.id}/regenerate`, bob.cookie, "POST", {});
  assert.equal(regenRes.status, 202, await regenRes.clone().text());
  await bobRuntime.service.research.processTask(bobTurn.task.id);
  const bobRegen = bobRuntime.store.getResearchTask(bobTurn.task.id)!;
  assert.equal(bobRegen.status, "completed");
  assert.equal(bobRegen.completionMetadata?.quotaStopped, undefined);
  assert.equal(bobRuntime.store.getResearchMessage(bobRegen.outputMessageId)?.content, `answer-from:${bobPersonal.id}:deepseek-flash`);
  assert.equal(bobRuntime.store.getResearchNode(bobTurn.session.id)?.composerPreferences?.modelSelection?.connectionId, bobPersonal.id);

  // 4) Follow-up question on a node whose latest turn hit quota_exhausted also migrates to the newly configured personal key.
  h.billing.configure({ enabled: true, trialCny: 0.002, totalBudgetCny: 100, allowOverrunLastTask: false });
  const carol = await h.guest();
  const carolRuntime = await h.runtimes.get(carol.user.id);
  const carolTurnRes = await h.request("/v1/research-sessions/first-turn", carol.cookie, "POST", {
    content: "首次触发免费额度上限",
    webSearchMode: "off",
  }, { "Idempotency-Key": randomUUID() });
  assert.equal(carolTurnRes.status, 201);
  const carolTurn = await carolTurnRes.json() as { session: { id: string }; task: { id: string } };
  await carolRuntime.service.research.processTask(carolTurn.task.id);
  assert.equal(carolRuntime.store.getResearchTask(carolTurn.task.id)?.error?.code, "quota_exhausted");
  const carolKeyRes = await h.request("/v1/provider-profiles", carol.cookie, "POST", {
    providerId: "deepseek",
    displayName: "Carol DeepSeek",
    model: "deepseek-flash",
    apiKey: "synthetic-carol-personal-key",
  });
  assert.equal(carolKeyRes.status, 201);
  const carolPersonal = await carolKeyRes.json() as { id: string };
  // Composer still sends the old platform modelSelection until updated; backend migrates it to carolPersonal.
  const followUpRes = await h.request(`/v1/research-nodes/${carolTurn.session.id}/messages`, carol.cookie, "POST", {
    content: "配置个人 API Key 后继续提问",
    webSearchMode: "off",
    modelSelection: { connectionId: "website-platform", modelId: "deepseek-flash" },
  }, { "Idempotency-Key": randomUUID() });
  assert.equal(followUpRes.status, 202, await followUpRes.clone().text());
  const followUp = await followUpRes.json() as { task: { id: string } };
  await carolRuntime.service.research.processTask(followUp.task.id);
  assert.equal(carolRuntime.store.getResearchTask(followUp.task.id)?.status, "completed");
  assert.equal(executed.at(-1)?.profileId, carolPersonal.id);
  assert.equal(carolRuntime.store.getResearchNode(carolTurn.session.id)?.composerPreferences?.modelSelection?.connectionId, carolPersonal.id);
});

test("WebsiteUserRuntime.close() tears down open idle research and import SSE streams in <200ms with zero leaked listeners", async t => {
  const h = await websiteHarness({}, config => {
    config.platform = { apiKey: "synthetic-key", model: "deepseek-flash", prices: { input: 1, cachedInput: 1, output: 1, search: 0.01 } };
  });
  t.after(() => h.dispose());
  h.billing.configure({ enabled: true, trialCny: 1, totalBudgetCny: 10 });

  const user = await h.guest();
  const runtime = await h.runtimes.get(user.user.id);
  const turnRes = await h.request("/v1/research-sessions/first-turn", user.cookie, "POST", {
    content: "idle website sse",
    webSearchMode: "off",
  }, { "Idempotency-Key": randomUUID() });
  assert.equal(turnRes.status, 201);
  const turn = await turnRes.json() as { session: { id: string }; task: { id: string } };

  const importRes = await fetch(`${h.origin}/v1/research-sessions/${turn.session.id}/imports`, {
    method: "POST",
    headers: { Cookie: user.cookie, Origin: h.origin, "Content-Type": "text/plain", "X-File-Name": "idle.txt", "Idempotency-Key": randomUUID() },
    body: "idle import body",
  });
  assert.equal(importRes.status, 202);
  const imported = await importRes.json() as { task: { id: string } };

  const [taskStream, importStream] = await Promise.all([
    h.request(`/v1/research-tasks/${turn.task.id}/events`, user.cookie),
    h.request(`/v1/research-sessions/${turn.session.id}/imports/${imported.task.id}/events`, user.cookie),
  ]);
  assert.equal(taskStream.status, 200);
  assert.equal(importStream.status, 200);

  const readUntilSnapshot = async (stream: Response) => {
    const reader = stream.body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    while (!text.includes("event: snapshot")) {
      const chunk = await reader.read();
      if (chunk.done) break;
      text += decoder.decode(chunk.value, { stream: true });
    }
    return { reader, text };
  };
  const [taskRead, importRead] = await Promise.all([readUntilSnapshot(taskStream), readUntilSnapshot(importStream)]);
  assert.ok(taskRead.text.startsWith("retry: 1000\n\n"));
  assert.ok(importRead.text.startsWith("retry: 1000\n\n"));

  const researchEvents = (runtime.service.research as unknown as { taskEvents: EventEmitter }).taskEvents;
  const importEvents = (runtime.service.researchImports as unknown as { taskEvents: EventEmitter }).taskEvents;
  assert.equal(researchEvents.listenerCount(turn.task.id), 1);
  assert.equal(importEvents.listenerCount(imported.task.id), 1);

  const closeStart = Date.now();
  await runtime.close();
  assert.ok(Date.now() - closeStart < 200, `WebsiteUserRuntime.close() took ${Date.now() - closeStart}ms`);
  assert.equal(researchEvents.listenerCount(turn.task.id), 0);
  assert.equal(importEvents.listenerCount(imported.task.id), 0);

  await taskRead.reader.cancel().catch(() => undefined);
  await importRead.reader.cancel().catch(() => undefined);
});

test("/v1/site reflects guestAccessEnabled and emailAvailable dynamically", async t => {
  const withEmail = await websiteHarness();
  t.after(() => withEmail.dispose());
  assert.deepEqual(await (await withEmail.request("/v1/site")).json(), {
    authentication: "guest",
    guestAccessEnabled: true,
    emailAvailable: true,
    platformAvailable: false,
  });
  withEmail.billing.configure({ enabled: false, trialCny: 0, totalBudgetCny: 0, guestAccessEnabled: false });
  assert.deepEqual(await (await withEmail.request("/v1/site")).json(), {
    authentication: "guest",
    guestAccessEnabled: false,
    emailAvailable: true,
    platformAvailable: false,
  });

  const withoutEmail = await websiteHarness({ sendOtp: undefined });
  t.after(() => withoutEmail.dispose());
  assert.deepEqual(await (await withoutEmail.request("/v1/site")).json(), {
    authentication: "guest",
    guestAccessEnabled: true,
    emailAvailable: false,
    platformAvailable: false,
  });
});

test("CLEW_TRUSTED_PROXIES helpers validate CIDR/IPv4/IPv6/mapped addresses and reject invalid entries", async t => {
  const root = await mkdtemp(join(tmpdir(), "clew-proxy-config-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  assert.equal(normalizeClientIp("127.0.0.1"), "127.0.0.1");
  assert.equal(normalizeClientIp("::ffff:127.0.0.1"), "127.0.0.1");
  assert.equal(normalizeClientIp("::ffff:7f00:1"), "127.0.0.1");
  assert.equal(normalizeClientIp("2001:0db8:0000:0000:0000:0000:0000:0001"), "2001:db8::1");
  assert.equal(normalizeClientIp("fe80::1%eth0"), "fe80::1");
  assert.equal(normalizeClientIp("not-an-ip"), undefined);

  assert.equal(isValidTrustedProxyEntry("127.0.0.1"), true);
  assert.equal(isValidTrustedProxyEntry("10.0.0.0/8"), true);
  assert.equal(isValidTrustedProxyEntry("2001:db8::/32"), true);
  assert.equal(isValidTrustedProxyEntry("::1/128"), true);
  assert.equal(isValidTrustedProxyEntry("::ffff:127.0.0.1"), true);
  assert.equal(isValidTrustedProxyEntry("::ffff:127.0.0.0/104"), true);
  for (const invalid of ["", " 127.0.0.1", "127.0.0.1/33", "127.0.0.1/-1", "127.0.0.1/", "::1/129", "proxy.local", "fe80::1%eth0"]) {
    assert.equal(isValidTrustedProxyEntry(invalid), false, `expected invalid proxy entry: ${invalid}`);
  }

  assert.equal(matchesTrustedProxy("::ffff:127.0.0.1", ["127.0.0.1"]), true);
  assert.equal(matchesTrustedProxy("127.0.0.1", ["::ffff:127.0.0.0/104"]), true);
  assert.equal(matchesTrustedProxy("10.24.5.6", ["10.0.0.0/8"]), true);
  assert.equal(matchesTrustedProxy("2001:db8:1::42", ["2001:db8::/32"]), true);
  assert.equal(matchesTrustedProxy("203.0.113.10", ["127.0.0.1", "10.0.0.0/8"]), false);

  const parsed = await websiteConfig({
    CLEW_WEBSITE_DATA_DIR: root,
    CLEW_WEBSITE_SECRET: "synthetic-proxy-secret-".repeat(3),
    CLEW_TRUSTED_PROXIES: " 127.0.0.1 , 10.0.0.0/8 , 2001:db8::/32 ",
  });
  assert.deepEqual(parsed.trustedProxies, ["127.0.0.1", "10.0.0.0/8", "2001:db8::/32"]);

  await assert.rejects(websiteConfig({
    CLEW_WEBSITE_DATA_DIR: root,
    CLEW_WEBSITE_SECRET: "synthetic-proxy-secret-".repeat(3),
    CLEW_TRUSTED_PROXIES: "127.0.0.1, bad-cidr/99",
  }), /Invalid CLEW_TRUSTED_PROXIES entry/);

  await assert.rejects(createWebsiteServer({
    origin: "http://127.0.0.1:43199",
    port: 43199,
    host: "127.0.0.1",
    dataRoot: root,
    secret: "synthetic-proxy-secret-".repeat(3),
    production: false,
    adminEmails: [],
    trustedProxies: ["not-a-proxy"],
  }, { autoRunTasks: false }), /Invalid trustedProxies entry/);
});

test("production auth rate limiting resolves direct peer IPs cleanly, strips spoofed forwarding headers, and enforces NAT-tolerant limits", async t => {
  const direct = await websiteHarness({}, config => {
    config.production = true;
    config.trustedProxies = [];
  });
  t.after(() => direct.dispose());

  // Direct loopback connection must NOT hit Better Auth's 3-req default wall or no-trusted-ip shared bucket.
  for (let i = 0; i < 30; i++) {
    const res = await direct.request("/v1/auth/sign-in/anonymous", "", "POST", {}, {
      "X-Forwarded-For": `203.0.113.${10 + i}`,
      "x-clew-client-ip": `198.51.100.${10 + i}`,
    });
    assert.equal(res.status, 200, `anonymous sign-in #${i + 1} should succeed under 30/60s limit`);
  }
  const blocked = await direct.request("/v1/auth/sign-in/anonymous", "", "POST", {}, {
    "X-Forwarded-For": "203.0.113.250",
    "x-clew-client-ip": "198.51.100.250",
  });
  assert.equal(blocked.status, 429, "spoofed X-Forwarded-For and x-clew-client-ip must NOT bypass direct-peer rate limit");
  const rateRows = direct.database.prepare('SELECT "key" FROM "rateLimit"').all() as Array<{ key: string }>;
  assert.ok(rateRows.some(row => row.key.startsWith("127.0.0.1|")));
  assert.equal(rateRows.some(row => row.key.includes("no-trusted-ip")), false);

  const untrustedProxy = await websiteHarness({ emailOtpCooldownMs: 0 }, config => {
    config.production = true;
    config.trustedProxies = ["10.0.0.0/8"];
  });
  t.after(() => untrustedProxy.dispose());

  for (let i = 0; i < 10; i++) {
    const res = await untrustedProxy.request("/v1/auth/email-otp/send-verification-otp", "", "POST", {
      email: "nobody@example.com",
      type: "sign-in",
    }, {
      "X-Forwarded-For": `203.0.113.${50 + i}`,
      "x-clew-client-ip": `198.51.100.${50 + i}`,
    });
    assert.equal(res.status, 200, `OTP send #${i + 1} should succeed under 10/60s limit`);
  }
  const untrustedBlocked = await untrustedProxy.request("/v1/auth/email-otp/send-verification-otp", "", "POST", {
    email: "nobody@example.com",
    type: "sign-in",
  }, {
    "X-Forwarded-For": "203.0.113.99",
    "x-clew-client-ip": "198.51.100.99",
  });
  assert.equal(untrustedBlocked.status, 429, "untrusted remote peer cannot spoof X-Forwarded-For or x-clew-client-ip");
});

test("production auth rate limiting strips trustedProxies right-to-left and ignores spoofed leftmost X-Forwarded-For", async t => {
  const proxied = await websiteHarness({ emailOtpCooldownMs: 0 }, config => {
    config.production = true;
    config.trustedProxies = ["127.0.0.1", "10.0.0.0/8"];
  });
  t.after(() => proxied.dispose());

  // 10 requests with spoofed leftmost 1.1.1.1 and real client 203.0.113.10 behind trusted hops.
  for (let i = 0; i < 10; i++) {
    const res = await proxied.request("/v1/auth/email-otp/send-verification-otp", "", "POST", {
      email: "user@example.com",
      type: "sign-in",
    }, {
      "X-Forwarded-For": i % 2 === 0 ? "1.1.1.1, 203.0.113.10" : "9.9.9.9, 203.0.113.10, 10.2.0.4, 127.0.0.1",
      "x-clew-client-ip": `198.51.100.${i + 1}`,
    });
    assert.equal(res.status, 200, `client 203.0.113.10 request #${i + 1} should share its real-IP bucket`);
  }
  const client10Limited = await proxied.request("/v1/auth/email-otp/send-verification-otp", "", "POST", {
    email: "user@example.com",
    type: "sign-in",
  }, {
    "X-Forwarded-For": "8.8.8.8, 203.0.113.10, 127.0.0.1",
    "x-clew-client-ip": "198.51.100.200",
  });
  assert.equal(client10Limited.status, 429);

  // Different real client IP 203.0.113.11 with the same spoofed leftmost 1.1.1.1 gets an independent bucket.
  const client11Res = await proxied.request("/v1/auth/email-otp/send-verification-otp", "", "POST", {
    email: "user@example.com",
    type: "sign-in",
  }, {
    "X-Forwarded-For": "1.1.1.1, 203.0.113.11",
  });
  assert.equal(client11Res.status, 200);

  const keys = (proxied.database.prepare('SELECT "key" FROM "rateLimit"').all() as Array<{ key: string }>).map(row => row.key);
  assert.ok(keys.includes("203.0.113.10|/email-otp/send-verification-otp"));
  assert.ok(keys.includes("203.0.113.11|/email-otp/send-verification-otp"));
  assert.equal(keys.some(key => key.includes("1.1.1.1") || key.includes("198.51.100") || key.includes("no-trusted-ip")), false);
});

test("decoupled guest vs email auth: closed-guest allows direct email signup, guest login-switch rejects unregistered email, disabled account drops session with 403, OTP cooldown enforces 429, and /sign-in/email-otp rate-limits at 15/60s", async t => {
  const h = await websiteHarness({}, config => {
    config.production = true;
    config.trustedProxies = ["127.0.0.1"];
  });
  t.after(() => h.dispose());

  // Bind an existing user + create an anonymous guest while guest access is open, then disable guest access.
  const bound = await h.login("registered@qq.com");
  const activeGuest = await h.guest();
  h.billing.configure({ enabled: true, trialCny: 0, totalBudgetCny: 50, guestAccessEnabled: false, emailBindBonusCny: 2 });
  const siteState = await (await h.request("/v1/site")).json() as {
    guestAccessEnabled: boolean;
    platformAvailable: boolean;
    emailBindBonusCny?: number;
  };
  assert.equal(siteState.guestAccessEnabled, false);
  assert.equal(siteState.platformAvailable, true);
  assert.equal(siteState.emailBindBonusCny, 2);

  // 1) Anonymous sign-in is rejected with 403 guest_access_disabled.
  const anon = await h.request("/v1/auth/sign-in/anonymous", "", "POST", {}, { "X-Forwarded-For": "203.0.113.20" });
  assert.equal(anon.status, 403);
  assert.equal((await anon.json() as { error: { code: string } }).error.code, "guest_access_disabled");

  // 2) Authenticated anonymous guest trying "登录已有账号" with an unregistered email is rejected (404 email_not_registered),
  //    never sends OTP, never creates a blank user, and preserves the guest session intact!
  const userCountBeforeGuestSwitch = h.database.prepare('SELECT COUNT(*) AS n FROM "user"').get()?.n;
  const guestSwitchSend = await h.request("/v1/auth/email-otp/send-verification-otp", activeGuest.cookie, "POST", {
    email: "not-registered-yet@qq.com",
    type: "sign-in",
  }, { "X-Forwarded-For": "203.0.113.20" });
  assert.equal(guestSwitchSend.status, 404);
  const guestSwitchErr = await guestSwitchSend.json() as { error: { code: string; message: string } };
  assert.equal(guestSwitchErr.error.code, "email_not_registered");
  assert.match(guestSwitchErr.error.message, /绑定邮箱保存当前记录/);
  assert.equal(h.mail.get("not-registered-yet@qq.com"), undefined);

  const guestSwitchVerify = await h.request("/v1/auth/sign-in/email-otp", activeGuest.cookie, "POST", {
    email: "not-registered-yet@qq.com",
    otp: "123456",
  }, { "X-Forwarded-For": "203.0.113.20" });
  assert.equal(guestSwitchVerify.status, 404);
  assert.equal((await guestSwitchVerify.json() as { error: { code: string } }).error.code, "email_not_registered");
  assert.equal(h.database.prepare('SELECT COUNT(*) AS n FROM "user"').get()?.n, userCountBeforeGuestSwitch);
  assert.equal((await h.request("/v1/me", activeGuest.cookie)).status, 200, "rejected guest switch must preserve original guest session");

  // 3) Unauthenticated new user CAN directly sign up via email OTP even when guestAccessEnabled=false,
  //    receiving emailBindBonusCny once.
  const directEmail = "brandnew@qq.com";
  const directSend = await h.request("/v1/auth/email-otp/send-verification-otp", "", "POST", {
    email: directEmail,
    type: "sign-in",
  }, { "X-Forwarded-For": "203.0.113.20" });
  assert.equal(directSend.status, 200);
  const directOtp = h.mail.get(directEmail);
  assert.ok(directOtp, "unauthenticated direct email signup must send OTP");

  const directVerify = await h.request("/v1/auth/sign-in/email-otp", "", "POST", {
    email: directEmail,
    otp: directOtp,
    fingerprint: "fp-direct-signup-01",
  }, { "X-Forwarded-For": "203.0.113.20" });
  assert.equal(directVerify.status, 200);
  const directCookie = directVerify.headers.getSetCookie().map(v => v.split(";")[0]).join("; ");
  assert.ok(directCookie);
  const directPayload = await directVerify.json() as { success: boolean; emailBindBonusCny?: number };
  assert.equal(directPayload.emailBindBonusCny, 2);
  const directMe = await (await h.request("/v1/me", directCookie)).json() as { id: string; email: string; guest: boolean };
  assert.equal(directMe.email, directEmail);
  assert.equal(directMe.guest, false);
  assert.equal(h.billing.view(directMe.id).grantedCny, 2);

  // 4) Existing legacy email account re-logging in while emailBindBonusCny > 0 must NEVER receive bonus!
  const reloginSend = await h.request("/v1/auth/email-otp/send-verification-otp", "", "POST", {
    email: "registered@qq.com",
    type: "sign-in",
  }, { "X-Forwarded-For": "203.0.113.20" });
  assert.equal(reloginSend.status, 200);
  const reloginRes = await h.request("/v1/auth/sign-in/email-otp", "", "POST", {
    email: "registered@qq.com",
    otp: h.mail.get("registered@qq.com"),
    fingerprint: "fp-relogin-existing-01",
  }, { "X-Forwarded-For": "203.0.113.20" });
  assert.equal(reloginRes.status, 200);
  const reloginBody = await reloginRes.json() as { emailBindBonusCny?: number };
  assert.equal(reloginBody.emailBindBonusCny, undefined, "existing email account re-login must never receive first-time email bonus");
  const reloginCookie = reloginRes.headers.getSetCookie().map(v => v.split(";")[0]).join("; ");
  const reloginMe = await (await h.request("/v1/me", reloginCookie)).json() as { id: string };
  assert.equal(reloginMe.id, bound.user.id);
  assert.equal(h.billing.view(bound.user.id).grantedCny, 0);

  // 5) Disabled account calling /sign-in/email-otp with a valid OTP must immediately delete newly created session row,
  //    emit ZERO Set-Cookie, and return 403 account_unavailable!
  //    (Use a clean harness with emailOtpCooldownMs: 0 so bind + immediate re-login on the same email tests disabled purge cleanly.)
  const hDisabled = await websiteHarness({ emailOtpCooldownMs: 0 });
  t.after(() => hDisabled.dispose());
  hDisabled.billing.configure({ enabled: true, trialCny: 0, totalBudgetCny: 50, guestAccessEnabled: true, emailBindBonusCny: 2 });
  const toDisableGuest = await hDisabled.guest();
  const toDisableBound = await hDisabled.bind(toDisableGuest.cookie, "will-disable@qq.com");
  hDisabled.accounts.disable(toDisableBound.user.id, true);
  hDisabled.billing.configure({ enabled: true, trialCny: 0, totalBudgetCny: 50, guestAccessEnabled: false, emailBindBonusCny: 2 });

  const disabledOtpSend = await hDisabled.request("/v1/auth/email-otp/send-verification-otp", "", "POST", {
    email: "will-disable@qq.com",
    type: "sign-in",
  });
  assert.equal(disabledOtpSend.status, 200);
  const disabledSignIn = await hDisabled.request("/v1/auth/sign-in/email-otp", "", "POST", {
    email: "will-disable@qq.com",
    otp: hDisabled.mail.get("will-disable@qq.com"),
  });
  assert.equal(disabledSignIn.status, 403);
  assert.equal((await disabledSignIn.json() as { error: { code: string } }).error.code, "account_unavailable");
  assert.equal(disabledSignIn.headers.getSetCookie().length, 0, "disabled account login must never emit Set-Cookie");
  assert.equal(
    (hDisabled.database.prepare('SELECT COUNT(*) AS n FROM "session" WHERE "userId" = ?').get(toDisableBound.user.id) as { n: number }).n,
    0,
    "disabled account login must immediately purge the newly created Better Auth session row",
  );

  // 5b) Red-team regressions (using real default 60s emailOtpCooldownMs):
  //     - /send-verification-otp enforces 60s cooldown including +tag alias and returns Retry-After.
  //     - /request-email-change enforces 60s cooldown and shares the cooldown bucket with /send-verification-otp (including Gmail dot/googlemail aliases).
  //     - Pre-DB IP rate limit stops silent unregistered-email enumeration with 429 email_auth_rate_limited.
  //     - Legacy better-auth.session_token cookie works directly on /v1/auth/email-otp/request-email-change & /v1/auth/sign-out without prior /v1/me.
  const redTeamH = await websiteHarness({ emailOtpCooldownMs: undefined, emailAuthRateLimit: { windowMs: 60_000, maxRequests: 10 } });
  t.after(() => redTeamH.dispose());
  redTeamH.billing.configure({ enabled: true, trialCny: 0, totalBudgetCny: 50, guestAccessEnabled: true, emailBindBonusCny: 2 });

  const otpSend1 = await redTeamH.request("/v1/auth/email-otp/send-verification-otp", "", "POST", {
    email: "cooldown-user@qq.com",
    type: "sign-in",
  });
  assert.equal(otpSend1.status, 200);
  const otpSendPlusHit = await redTeamH.request("/v1/auth/email-otp/send-verification-otp", "", "POST", {
    email: "cooldown-user+tag@qq.com",
    type: "sign-in",
  });
  assert.equal(otpSendPlusHit.status, 429, "default 60s per-email HMAC cooldown must throttle repeat send including +tag alias");
  assert.equal((await otpSendPlusHit.json() as { error: { code: string } }).error.code, "email_otp_cooldown");
  assert.ok(Number(otpSendPlusHit.headers.get("retry-after")) >= 1);

  const bindCooldownGuest = await redTeamH.guest();
  const bindSend1 = await redTeamH.request("/v1/auth/email-otp/request-email-change", bindCooldownGuest.cookie, "POST", {
    newEmail: "d.ot.user@gmail.com",
  });
  assert.equal(bindSend1.status, 200);
  const bindSend2 = await redTeamH.request("/v1/auth/email-otp/request-email-change", bindCooldownGuest.cookie, "POST", {
    newEmail: "dotuser@googlemail.com",
  });
  assert.equal(bindSend2.status, 429, "/request-email-change must enforce 60s cooldown across Gmail dot & googlemail aliases");
  assert.equal((await bindSend2.json() as { error: { code: string } }).error.code, "email_otp_cooldown");
  const crossRouteSend = await redTeamH.request("/v1/auth/email-otp/send-verification-otp", "", "POST", {
    email: "dot.user@gmail.com",
    type: "sign-in",
  });
  assert.equal(crossRouteSend.status, 429, "/send-verification-otp must share cooldown bucket with /request-email-change");
  assert.equal((await crossRouteSend.json() as { error: { code: string } }).error.code, "email_otp_cooldown");

  // Pre-DB IP rate limit blocks silent guest enumeration on 404 email_not_registered.
  const enumH = await websiteHarness({ emailAuthRateLimit: { windowMs: 60_000, maxRequests: 3 } }, config => {
    config.production = true;
    config.trustedProxies = ["127.0.0.1"];
  });
  t.after(() => enumH.dispose());
  const enumGuest = await enumH.guest("", { "X-Forwarded-For": "203.0.113.90" });
  for (let i = 0; i < 3; i++) {
    const probe = await enumH.request("/v1/auth/sign-in/email-otp", enumGuest.cookie, "POST", {
      email: `probe-${i}@qq.com`,
      otp: "000000",
    }, { "X-Forwarded-For": "203.0.113.90" });
    assert.equal(probe.status, 404);
  }
  const enumBlocked = await enumH.request("/v1/auth/sign-in/email-otp", enumGuest.cookie, "POST", {
    email: "probe-3@qq.com",
    otp: "000000",
  }, { "X-Forwarded-For": "203.0.113.90" });
  assert.equal(enumBlocked.status, 429, "pre-DB IP rate limit must throttle unregistered-email enumeration");
  assert.equal((await enumBlocked.json() as { error: { code: string } }).error.code, "email_auth_rate_limited");

  // Legacy cookie (better-auth.session_token) directly calling /request-email-change & /sign-out migrates without 401.
  const legacyH = await websiteHarness();
  t.after(() => legacyH.dispose());
  const legacyGuest = await legacyH.guest();
  const tokenVal = legacyGuest.cookie.split("=").slice(1).join("=");
  const legacyCookie = `better-auth.session_token=${tokenVal}`;
  const legacyReqChange = await legacyH.request("/v1/auth/email-otp/request-email-change", legacyCookie, "POST", {
    newEmail: "legacy-migrated@qq.com",
  });
  assert.equal(legacyReqChange.status, 200, "legacy cookie calling /request-email-change directly must migrate cleanly without 401");
  const legacySignOut = await legacyH.request("/v1/auth/sign-out", legacyCookie, "POST", {});
  assert.equal(legacySignOut.status, 200, "legacy cookie calling /sign-out directly must migrate cleanly without 401");

  // 6) /sign-in/email-otp allows 15 attempts/60s per client IP, blocking the 16th.
  for (let i = 0; i < 15; i++) {
    const attempt = await h.request("/v1/auth/sign-in/email-otp", "", "POST", {
      email: "registered@qq.com",
      otp: "000000",
    }, { "X-Forwarded-For": "203.0.113.21" });
    assert.notEqual(attempt.status, 429, `/sign-in/email-otp attempt #${i + 1} should not be rate-limited under 15/60s`);
  }
  const rateLimited = await h.request("/v1/auth/sign-in/email-otp", "", "POST", {
    email: "registered@qq.com",
    otp: "000000",
  }, { "X-Forwarded-For": "203.0.113.21" });
  assert.equal(rateLimited.status, 429);
});

test("startup recovery probes clew.sqlite read-only, skips zero-pending cold accounts, and warms only pending accounts", async (t) => {
  const { rm } = await import("node:fs/promises");
  const h = await websiteHarness({ autoRunTasks: false });
  let restarted: Awaited<ReturnType<typeof createWebsiteServer>> | undefined;
  let closedInitial = false;
  t.after(async () => {
    await restarted?.close();
    if (!closedInitial) await h.close();
    await rm(h.root, { recursive: true, force: true });
  });

  const brandNew = await h.guest(); // Never touched runtime: no clew.sqlite on disk yet.
  const cold = await h.guest();
  const pending = await h.guest();

  const coldRuntime = await h.runtimes.get(cold.user.id);
  await coldRuntime.service.research.createSession("冷账号无待办", randomUUID());

  const pendingRuntime = await h.runtimes.get(pending.user.id);
  const pendingSession = await pendingRuntime.service.research.createSession("重启待恢复", randomUUID());
  const pendingTurn = await pendingRuntime.service.research.submitMessageToNode(
    pendingSession.id,
    "恢复这个排队任务",
    randomUUID(),
    { webSearchMode: "off", thinkingEnabled: false },
  );
  assert.equal(pendingTurn.task.status, "queued");

  const pendingDbFile = join(pendingRuntime.root, "clew.sqlite");
  const snapshot = join(h.root, "pending-crash-snapshot.sqlite");
  const reader = new DatabaseSync(pendingDbFile, { readOnly: true });
  try { await backup(reader, snapshot); } finally { reader.close(); }

  await h.close();
  closedInitial = true;
  // Simulate ungraceful crash leaving queued work on disk for startup recovery probe.
  await copyFile(snapshot, pendingDbFile);
  await rm(snapshot);

  restarted = await createWebsiteServer(h.config, {
    autoRunTasks: true,
    recoveryConcurrency: 4,
    sendOtp: async (email, otp) => { h.mail.set(email, otp); },
    researchProvider: {
      provider: "direct-test",
      model: "mimo-test",
      supportsNativeWebSearch: true,
      async resolveTaskRoute() {
        return { provider: "direct-test", model: "mimo-test", thinkingEnabled: false, nativeWebSearchSupported: true };
      },
      async *generate() { yield "unused"; },
      async *streamDirectChat() { yield "recovered-body"; },
    },
  });

  // Wait up to 2s for recovered queued task to complete.
  let recoveredStatus: string | undefined;
  let recoveredContent = "";
  for (let i = 0; i < 100; i += 1) {
    if (restarted.runtimes.hasRuntime(pending.user.id)) {
      const rt = await restarted.runtimes.get(pending.user.id);
      const task = rt.store.getResearchTask(pendingTurn.task.id);
      recoveredStatus = task?.status;
      recoveredContent = rt.store.getResearchMessage(pendingTurn.outputMessage.id)?.content ?? "";
      if (recoveredStatus === "completed") break;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }

  assert.equal(restarted.runtimes.hasRuntime(brandNew.user.id), false, "account without clew.sqlite must remain unloaded");
  assert.equal(restarted.runtimes.hasRuntime(cold.user.id), false, "idle account with zero pending tasks must remain unloaded");
  assert.equal(restarted.runtimes.hasRuntime(pending.user.id), true, "account with queued work must be warmed on startup");
  assert.equal(recoveredStatus, "completed");
  assert.equal(recoveredContent, "recovered-body");
});

test("WebsiteRuntimes enforces LRU capacity and idle TTL while protecting active runtimes", async (t) => {
  const h = await websiteHarness({ maxActiveRuntimes: 1, idleTtlMs: 60_000, evictionIntervalMs: 60_000 });
  t.after(() => h.dispose());

  const alice = await h.guest();
  const bob = await h.guest();
  const carol = await h.guest();

  await h.runtimes.get(alice.user.id);
  assert.equal(h.runtimes.activeRuntimeCount(), 1);
  assert.equal(h.runtimes.hasRuntime(alice.user.id), true);

  // Loading bob exceeds maxActiveRuntimes: 1 and immediately evicts idle alice.
  const bobRuntime = await h.runtimes.get(bob.user.id);
  assert.equal(h.runtimes.hasRuntime(alice.user.id), false);
  assert.equal(h.runtimes.hasRuntime(bob.user.id), true);
  assert.equal(h.runtimes.activeRuntimeCount(), 1);

  // Hold bob non-idle via manage() while loading carol: bob must NOT be evicted mid-call.
  let releaseBob!: () => void;
  let bobStartedResolve!: () => void;
  const bobStarted = new Promise<void>((resolve) => { bobStartedResolve = resolve; });
  const activeWork = bobRuntime.manage(async () => {
    bobStartedResolve();
    await new Promise<void>((resolve) => { releaseBob = resolve; });
  });
  await bobStarted;
  assert.equal(bobRuntime.isIdle(), false);

  await h.runtimes.get(carol.user.id);
  assert.equal(h.runtimes.hasRuntime(bob.user.id), true, "active non-idle runtime must not be evicted");
  assert.equal(h.runtimes.hasRuntime(carol.user.id), true);
  assert.equal(h.runtimes.activeRuntimeCount(), 2);

  releaseBob();
  await activeWork;
  assert.equal(bobRuntime.isIdle(), true);
  const evictedAfterIdle = await h.runtimes.evictIdle(carol.user.id);
  assert.equal(evictedAfterIdle, 1);
  assert.equal(h.runtimes.hasRuntime(bob.user.id), false);
  assert.equal(h.runtimes.hasRuntime(carol.user.id), true);

  // Separate server with short idleTtlMs automatically evicts idle runtimes via timer.
  const hTtl = await websiteHarness({ maxActiveRuntimes: 8, idleTtlMs: 30, evictionIntervalMs: 15 });
  t.after(() => hTtl.dispose());
  const dave = await hTtl.guest();
  await hTtl.runtimes.get(dave.user.id);
  assert.equal(hTtl.runtimes.hasRuntime(dave.user.id), true);

  let evictedByTtl = false;
  for (let i = 0; i < 60; i += 1) {
    if (!hTtl.runtimes.hasRuntime(dave.user.id)) {
      evictedByTtl = true;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  assert.equal(evictedByTtl, true, "idle runtime should be evicted once idleTtlMs expires");
});

test("website-wide trash scanner purges only expired accounts without loading cold accounts and waits for in-flight cleanup on close", async (t) => {
  const { rm } = await import("node:fs/promises");
  const { SqliteStore } = await import("@clew/api");
  const h = await websiteHarness({ autoRunTasks: false, trashCleanupIntervalMs: 60_000, trashRetentionDays: 30 });
  let restarted: Awaited<ReturnType<typeof createWebsiteServer>> | undefined;
  let closedInitial = false;
  t.after(async () => {
    await restarted?.close();
    if (!closedInitial) await h.close();
    await rm(h.root, { recursive: true, force: true });
  });

  const expiredUser = await h.guest();
  const freshUser = await h.guest();

  const expiredRt = await h.runtimes.get(expiredUser.user.id);
  const expiredSession = await expiredRt.service.research.createSession("过期会话", randomUUID());
  await expiredRt.store.trashResearchSession(expiredSession.id, new Date(Date.now() - 40 * 86_400_000).toISOString());

  const freshRt = await h.runtimes.get(freshUser.user.id);
  const freshSession = await freshRt.service.research.createSession("近期回收", randomUUID());
  await freshRt.store.trashResearchSession(freshSession.id, new Date(Date.now() - 2 * 86_400_000).toISOString());

  const expiredDbPath = expiredRt.store.getDataFilePath();
  const freshDbPath = freshRt.store.getDataFilePath();
  const expiredAccount = h.accounts.get(expiredUser.user.id)!;

  await h.close();
  closedInitial = true;

  restarted = await createWebsiteServer(h.config, {
    autoRunTasks: false,
    trashCleanupIntervalMs: 25,
    trashRetentionDays: 30,
    sendOtp: async (email, otp) => { h.mail.set(email, otp); },
  });

  const cutoffIso = new Date(Date.now() - 30 * 86_400_000).toISOString();
  let purged = false;
  for (let i = 0; i < 80; i += 1) {
    if (!(await restarted.runtimes.hasExpiredTrash(expiredAccount, cutoffIso))) {
      purged = true;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(purged, true, "expired trashed session should be purged by website trash scanner");
  assert.equal(restarted.runtimes.hasRuntime(freshUser.user.id), false, "account without expired trash must not be warmed");

  // Also ensure server.close() waits for an in-flight cleanupTrash run before closing runtimes/SQLite.
  const rt = await restarted.runtimes.get(expiredUser.user.id);
  const s2 = await rt.service.research.createSession("关机等待过期会话", randomUUID());
  await rt.store.trashResearchSession(s2.id, new Date(Date.now() - 40 * 86_400_000).toISOString());

  let inFlightStarted!: () => void;
  const startedPromise = new Promise<void>((resolve) => { inFlightStarted = resolve; });
  let releaseCleanup!: () => void;
  const origCleanup = rt.service.cleanupTrash.bind(rt.service);
  let intercepted = false;
  rt.service.cleanupTrash = async (days?: number) => {
    if (!intercepted) {
      intercepted = true;
      inFlightStarted();
      await new Promise<void>((resolve) => { releaseCleanup = resolve; });
    }
    return origCleanup(days);
  };

  await startedPromise;
  let closeResolved = false;
  const closePromise = restarted.close().then(() => {
    restarted = undefined;
    closeResolved = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 35));
  assert.equal(closeResolved, false, "server.close() must await active trash sweep before closing SQLite");
  assert.ok(rt.store.getResearchSession(s2.id), "SQLite store must remain open while in-flight cleanupTrash is still running");

  releaseCleanup();
  await closePromise;
  assert.equal(closeResolved, true);

  // Verify final persisted DB state directly.
  const checkExpired = new SqliteStore(expiredDbPath);
  await checkExpired.init();
  assert.equal(checkExpired.getResearchSession(expiredSession.id), undefined);
  assert.equal(checkExpired.getResearchSession(s2.id), undefined);
  checkExpired.close();

  const checkFresh = new SqliteStore(freshDbPath);
  await checkFresh.init();
  assert.ok(checkFresh.getResearchSession(freshSession.id), "non-expired trashed session must stay intact");
  checkFresh.close();
});

test("admin /v1/admin/accounts and /v1/admin/usage support keyset cursor pagination, filtering, and validation", async (t) => {
  const h = await websiteHarness();
  t.after(() => h.dispose());

  const admin = await h.login("admin@example.com");
  const alpha = await h.login("alpha-user@example.com");
  const beta = await h.login("beta-user@example.com");
  const gamma = await h.login("gamma-user@example.com");
  const delta = await h.login("delta-user@example.com");
  h.accounts.disable(beta.user.id, true);

  // Default /v1/admin/accounts preserves array contract while adding total header.
  const legacyRes = await h.request("/v1/admin/accounts", admin.cookie);
  assert.equal(legacyRes.status, 200);
  assert.equal(legacyRes.headers.get("X-Total-Count"), "5");
  const legacyList = await legacyRes.json() as Array<{ userId: string }>;
  assert.equal(legacyList.length, 5);

  // Paginated cursor walk across all 5 accounts (limit=2 -> pages 2, 2, 1).
  const collectedAccountIds: string[] = [];
  let accountCursor: string | null = null;
  for (let pageIndex = 0; pageIndex < 3; pageIndex += 1) {
    const qs = new URLSearchParams({ limit: "2", paginated: "1" });
    if (accountCursor) qs.set("cursor", accountCursor);
    const res = await h.request(`/v1/admin/accounts?${qs.toString()}`, admin.cookie);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("X-Total-Count"), "5");
    const body = await res.json() as { accounts: Array<{ userId: string }>; total: number; nextCursor: string | null; hasMore: boolean };
    assert.equal(body.total, 5);
    collectedAccountIds.push(...body.accounts.map((a) => a.userId));
    if (pageIndex < 2) {
      assert.equal(body.accounts.length, 2);
      assert.equal(body.hasMore, true);
      assert.ok(body.nextCursor);
      assert.equal(res.headers.get("X-Next-Cursor"), body.nextCursor);
      accountCursor = body.nextCursor;
    } else {
      assert.equal(body.accounts.length, 1);
      assert.equal(body.hasMore, false);
      assert.equal(body.nextCursor, null);
    }
  }
  assert.equal(new Set(collectedAccountIds).size, 5);

  // Status & search query filters.
  const disabledRes = await h.request("/v1/admin/accounts?status=disabled", admin.cookie);
  assert.equal(disabledRes.status, 200);
  const disabledBody = await disabledRes.json() as { accounts: Array<{ userId: string }>; total: number; hasMore: boolean };
  assert.equal(disabledBody.total, 1);
  assert.deepEqual(disabledBody.accounts.map((a) => a.userId), [beta.user.id]);

  const queryRes = await h.request("/v1/admin/accounts?query=gam", admin.cookie);
  assert.equal(queryRes.status, 200);
  const queryBody = await queryRes.json() as { accounts: Array<{ userId: string }>; total: number };
  assert.equal(queryBody.total, 1);
  assert.deepEqual(queryBody.accounts.map((a) => a.userId), [gamma.user.id]);

  // Validation errors.
  assert.equal((await h.request("/v1/admin/accounts?limit=0", admin.cookie)).status, 400);
  assert.equal((await h.request("/v1/admin/accounts?status=bogus", admin.cookie)).status, 400);
  assert.equal((await h.request("/v1/admin/accounts?cursor=not-base64-json", admin.cookie)).status, 400);
  assert.equal((await h.request("/v1/admin/accounts?status=deleted", admin.cookie)).status, 200);

  // Usage audit pagination & filtering.
  const models = ["deepseek-flash", "deepseek-v4-pro", "deepseek-flash", "deepseek-v4-pro", "deepseek-flash"] as const;
  const users = [alpha.user.id, gamma.user.id, delta.user.id, alpha.user.id, gamma.user.id];
  for (let i = 0; i < models.length; i += 1) {
    const id = randomUUID();
    const createdAt = new Date(Date.now() + i * 10).toISOString();
    h.billing.admit(users[i]!, "personal", models[i]!, 0, id, {
      physicalRequestId: id,
      userId: users[i]!,
      fundingSource: "personal",
      requestedModel: models[i]!,
      endpoint: "/v1/chat/completions",
      createdAt,
      status: "started",
      outputTokenEstimate: 10,
    });
    h.billing.settle(id, 0, {
      physicalRequestId: id,
      requestedModel: models[i]!,
      endpoint: "/v1/chat/completions",
      createdAt,
      completedAt: createdAt,
      status: "completed",
      outputTokenEstimate: 10,
    });
  }

  const usageIds: string[] = [];
  let usageCursor: string | null = null;
  for (let pageIndex = 0; pageIndex < 3; pageIndex += 1) {
    const qs = new URLSearchParams({ limit: "2" });
    if (usageCursor) qs.set("cursor", usageCursor);
    const res = await h.request(`/v1/admin/usage?${qs.toString()}`, admin.cookie);
    assert.equal(res.status, 200);
    const body = await res.json() as { requests: Array<{ physicalRequestId: string }>; total: number; nextCursor: string | null; hasMore: boolean };
    assert.equal(body.total, 5);
    usageIds.push(...body.requests.map((r) => r.physicalRequestId));
    if (pageIndex < 2) {
      assert.equal(body.requests.length, 2);
      assert.equal(body.hasMore, true);
      assert.ok(body.nextCursor);
      usageCursor = body.nextCursor;
    } else {
      assert.equal(body.requests.length, 1);
      assert.equal(body.hasMore, false);
      assert.equal(body.nextCursor, null);
    }
  }
  assert.equal(new Set(usageIds).size, 5);

  const proRes = await h.request("/v1/admin/usage?model=deepseek-v4-pro&limit=10", admin.cookie);
  assert.equal(proRes.status, 200);
  const proBody = await proRes.json() as { requests: Array<{ requestedModel: string }>; total: number };
  assert.equal(proBody.total, 2);
  assert.ok(proBody.requests.every((r) => r.requestedModel === "deepseek-v4-pro"));

  assert.equal((await h.request("/v1/admin/usage?limit=0", admin.cookie)).status, 400);
  assert.equal((await h.request("/v1/admin/usage?limit=501", admin.cookie)).status, 400);
  assert.equal((await h.request("/v1/admin/usage?cursor=bogus", admin.cookie)).status, 400);
});

test("research node view emits weak ETag with Cache-Control: private, no-cache and honors RFC 9110 weak If-None-Match", async t => {
  const h = await websiteHarness();
  t.after(() => h.dispose());
  const alice = await h.guest();
  const runtime = await h.runtimes.get(alice.user.id);
  const now = new Date().toISOString();
  await runtime.store.createResearchSession({
    id: "s-etag",
    title: "ETag Test",
    status: "active",
    isFavorite: false,
    createdAt: now,
    updatedAt: now,
  }, "k-s-etag");
  const node = runtime.store.getResearchNode("s-etag")!;
  const content = "REST API is stateless.";
  await runtime.store.createResearchTurnForNode(
    node,
    { id: "m-in-1", sessionId: node.sessionId, nodeId: node.id, role: "user", content: "What is REST?", status: "completed", createdAt: now, updatedAt: now },
    { id: "m-out-1", sessionId: node.sessionId, nodeId: node.id, role: "assistant", content, status: "completed", createdAt: now, updatedAt: now },
    { id: "t-etag-1", sessionId: node.sessionId, nodeId: node.id, inputMessageId: "m-in-1", outputMessageId: "m-out-1", idempotencyKey: "k-t-etag-1", status: "completed", retryable: false, promptVersion: "direct-chat-v1", generationAttempt: 1, createdAt: now, updatedAt: now },
  );
  await runtime.store.upsertResearchTermMarkerTask({
    id: "mt-etag-1",
    sessionId: node.sessionId,
    nodeId: node.id,
    messageId: "m-out-1",
    bodyVersionId: researchBodyVersionId("m-out-1", content),
    generationAttempt: 1,
    attempts: 1,
    fullReviewRequested: true,
    status: "completed",
    retryable: false,
    processedBlockKeys: [],
    markers: [{ markerKind: "concept", text: "REST", blockOrdinal: 0, startOffset: 0, endOffset: 4, category: "concept" }],
    createdAt: now,
    updatedAt: now,
  });

  const first = await h.request(`/v1/research-nodes/${node.id}`, alice.cookie);
  assert.equal(first.status, 200);
  assert.equal(first.headers.get("cache-control"), "private, no-cache");
  assert.equal(first.headers.get("access-control-expose-headers"), "ETag");
  assert.match(first.headers.get("access-control-allow-headers") ?? "", /\bIf-None-Match\b/);
  const etag1 = first.headers.get("etag")!;
  assert.match(etag1, /^W\/"[A-Za-z0-9_-]{22}"$/);
  const view1 = await first.json() as any;
  assert.equal("content" in view1.bodyVersions["m-out-1"], false);
  assert.equal(view1.termDetections["m-out-1"].status, "ready");

  const exact304 = await h.request(`/v1/research-nodes/${node.id}`, alice.cookie, "GET", undefined, { "If-None-Match": etag1 });
  assert.equal(exact304.status, 304);
  assert.equal(exact304.headers.get("cache-control"), "private, no-cache");
  assert.equal(exact304.headers.get("etag"), etag1);
  assert.equal(await exact304.text(), "");

  const strongForm = etag1.slice(2);
  const weakCompare304 = await h.request(`/v1/research-nodes/${node.id}`, alice.cookie, "GET", undefined, { "If-None-Match": `"other", ${strongForm}` });
  assert.equal(weakCompare304.status, 304);
  assert.equal(await weakCompare304.text(), "");

  const prefUpdate = await h.request("/v1/settings/weak-markers", alice.cookie, "PUT", { concept: false, insight: false });
  assert.equal(prefUpdate.status, 200);
  const afterPref = await h.request(`/v1/research-nodes/${node.id}`, alice.cookie, "GET", undefined, { "If-None-Match": etag1 });
  assert.equal(afterPref.status, 200);
  const etag2 = afterPref.headers.get("etag")!;
  assert.notEqual(etag2, etag1);
  const view2 = await afterPref.json() as any;
  assert.equal(view2.termDetections["m-out-1"].status, "unavailable");

  const later = new Date(Date.now() + 1000).toISOString();
  await runtime.store.createResearchTurnForNode(
    node,
    { id: "m-in-2", sessionId: node.sessionId, nodeId: node.id, role: "user", content: "Next?", status: "completed", createdAt: later, updatedAt: later },
    { id: "m-out-2", sessionId: node.sessionId, nodeId: node.id, role: "assistant", content: "Follow-up answer.", status: "completed", createdAt: later, updatedAt: later },
    { id: "t-etag-2", sessionId: node.sessionId, nodeId: node.id, inputMessageId: "m-in-2", outputMessageId: "m-out-2", idempotencyKey: "k-t-etag-2", status: "completed", retryable: false, promptVersion: "direct-chat-v1", generationAttempt: 1, createdAt: later, updatedAt: later },
  );
  const afterMessage = await h.request(`/v1/research-nodes/${node.id}`, alice.cookie, "GET", undefined, { "If-None-Match": etag2 });
  assert.equal(afterMessage.status, 200);
  assert.notEqual(afterMessage.headers.get("etag"), etag2);
});

test("document image resource supports private no-cache ETag/304 while immediately returning 404 when session is trashed", async t => {
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a1ioAAAAASUVORK5CYII=", "base64");
  const h = await websiteHarness({
    documentParser: {
      providerId: "mineru-local",
      async parse() {
        return {
          ...await normalizeMineruDocument(
            { pages: [{ blocks: [{ type: "image", content: [{ type: "image_body", image_path: "assets/image.png" }] }] }] },
            "application/pdf",
            async () => png,
          ),
          parser: { provider: "mineru-local", adapterVersion: 3 },
        };
      },
    },
  });
  t.after(() => h.dispose());

  const alice = await h.guest();
  const runtime = await h.runtimes.get(alice.user.id);
  const document = await runtime.service.documents.create({
    fileName: "etag-image.pdf",
    mimeType: "application/pdf",
    bytes: Buffer.from("%PDF-test"),
    translationMode: "none",
    idempotencyKey: randomUUID(),
  });
  await runtime.service.researchImports.processTask(document.document.importTaskId);
  const snapshot = runtime.store.getResearchContentSnapshot(runtime.store.getResearchAttachment(document.document.attachmentId)!.contentSnapshotId!)!;
  const path = `/v1/research-sessions/${snapshot.sessionId}/content/${snapshot.id}/resources/${snapshot.resources![0].id}`;

  const first = await h.request(path, alice.cookie);
  assert.equal(first.status, 200);
  assert.equal(first.headers.get("cache-control"), "private, no-cache");
  assert.equal(first.headers.get("x-content-type-options"), "nosniff");
  const etag = first.headers.get("etag")!;
  assert.match(etag, /^"[A-Za-z0-9_-]{22}"$/);
  assert.deepEqual(Buffer.from(await first.arrayBuffer()), png);

  const cached304 = await h.request(path, alice.cookie, "GET", undefined, { "If-None-Match": etag });
  assert.equal(cached304.status, 304);
  assert.equal(cached304.headers.get("cache-control"), "private, no-cache");
  assert.equal(cached304.headers.get("etag"), etag);
  assert.equal(cached304.headers.get("x-content-type-options"), "nosniff");
  assert.equal(await cached304.text(), "");

  const weak304 = await h.request(path, alice.cookie, "GET", undefined, { "If-None-Match": `W/${etag}` });
  assert.equal(weak304.status, 304);

  await runtime.store.trashResearchSession(snapshot.sessionId, new Date().toISOString());
  const trashed = await h.request(path, alice.cookie, "GET", undefined, { "If-None-Match": etag });
  assert.equal(trashed.status, 404);

  await runtime.store.restoreResearchSession(snapshot.sessionId);
  const restored = await h.request(path, alice.cookie, "GET", undefined, { "If-None-Match": etag });
  assert.equal(restored.status, 304);
});

test("CLEW_ONBOARDING_MEDIA_BASE_URL validates origin/protocol, normalizes trailing slashes, drives /v1/site and static CSP", async t => {
  const root = await mkdtemp(join(tmpdir(), "clew-onboarding-media-config-"));
  const webRoot = join(root, "web");
  await mkdir(webRoot, { recursive: true });
  await writeFile(join(webRoot, "index.html"), "<!doctype html><html><body>Clew</body></html>", "utf8");
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

  const secret = "synthetic-onboarding-secret-".repeat(3);

  // Unset or blank leaves onboardingMediaBaseUrl strictly omitted.
  const unsetCfg = await websiteConfig({
    CLEW_WEBSITE_DATA_DIR: join(root, "unset"),
    CLEW_WEBSITE_SECRET: secret,
  });
  assert.equal(Object.hasOwn(unsetCfg, "onboardingMediaBaseUrl"), false);

  const blankCfg = await websiteConfig({
    CLEW_WEBSITE_DATA_DIR: join(root, "blank"),
    CLEW_WEBSITE_SECRET: secret,
    CLEW_ONBOARDING_MEDIA_BASE_URL: "   ",
  });
  assert.equal(Object.hasOwn(blankCfg, "onboardingMediaBaseUrl"), false);

  // Development allows HTTPS or loopback HTTP and strips trailing slashes.
  const devHttps = await websiteConfig({
    CLEW_WEBSITE_DATA_DIR: join(root, "dev-https"),
    CLEW_WEBSITE_SECRET: secret,
    CLEW_ONBOARDING_MEDIA_BASE_URL: "  https://cdn.example.com/clew/onboarding-media///  ",
  });
  assert.equal(devHttps.onboardingMediaBaseUrl, "https://cdn.example.com/clew/onboarding-media");

  const devLoopback = await websiteConfig({
    CLEW_WEBSITE_DATA_DIR: join(root, "dev-loopback"),
    CLEW_WEBSITE_SECRET: secret,
    CLEW_ONBOARDING_MEDIA_BASE_URL: "http://127.0.0.1:9000/guides/",
  });
  assert.equal(devLoopback.onboardingMediaBaseUrl, "http://127.0.0.1:9000/guides");

  // Production enforces HTTPS only (even loopback HTTP is rejected).
  const prodHttps = await websiteConfig({
    NODE_ENV: "production",
    CLEW_PUBLIC_ORIGIN: "https://clew.example.com",
    CLEW_WEBSITE_DATA_DIR: join(root, "prod-https"),
    CLEW_WEBSITE_SECRET: secret,
    CLEW_ONBOARDING_MEDIA_BASE_URL: "https://oss.example.com/",
  });
  assert.equal(prodHttps.onboardingMediaBaseUrl, "https://oss.example.com");

  await assert.rejects(websiteConfig({
    NODE_ENV: "production",
    CLEW_PUBLIC_ORIGIN: "https://clew.example.com",
    CLEW_WEBSITE_DATA_DIR: join(root, "prod-http-loopback"),
    CLEW_WEBSITE_SECRET: secret,
    CLEW_ONBOARDING_MEDIA_BASE_URL: "http://127.0.0.1:9000/guides",
  }), /CLEW_ONBOARDING_MEDIA_BASE_URL/);

  for (const badUrl of [
    "http://cdn.example.com/guides",
    "https://*.example.com/guides",
    "https://user:pass@cdn.example.com/guides",
    "https://@cdn.example.com/guides",
    "https://cdn.example.com/guides?v=1",
    "https://cdn.example.com/guides?",
    "https://cdn.example.com/guides#top",
    "https://cdn.example.com/guides#",
    "/onboarding-media",
  ]) {
    await assert.rejects(websiteConfig({
      CLEW_WEBSITE_DATA_DIR: join(root, "bad-url"),
      CLEW_WEBSITE_SECRET: secret,
      CLEW_ONBOARDING_MEDIA_BASE_URL: badUrl,
    }), /CLEW_ONBOARDING_MEDIA_BASE_URL|Invalid onboardingMediaOrigin/, `expected rejection for ${badUrl}`);
  }

  // Server propagates normalized base URL to /v1/site and origin to static-web CSP.
  const withMedia = await websiteHarness({}, config => {
    config.webRoot = webRoot;
    config.onboardingMediaBaseUrl = "https://cdn.example.com/clew/onboarding-media///";
  });
  t.after(() => withMedia.dispose());

  assert.deepEqual(await (await withMedia.request("/v1/site")).json(), {
    authentication: "guest",
    guestAccessEnabled: true,
    emailAvailable: true,
    platformAvailable: false,
    onboardingMediaBaseUrl: "https://cdn.example.com/clew/onboarding-media",
  });

  const indexRes = await withMedia.request("/");
  assert.equal(indexRes.status, 200);
  const csp = indexRes.headers.get("content-security-policy") ?? "";
  assert.ok(csp.includes("img-src 'self' data: https://cdn.example.com;"));
  assert.ok(csp.includes("media-src 'self' https://cdn.example.com;"));
  assert.equal(indexRes.headers.get("referrer-policy"), "no-referrer");

  // Direct createWebsiteServer also enforces production HTTPS check.
  await assert.rejects(createWebsiteServer({
    origin: "https://clew.example.com",
    port: 43198,
    host: "127.0.0.1",
    dataRoot: join(root, "direct-prod-http"),
    secret,
    production: true,
    adminEmails: [],
    onboardingMediaBaseUrl: "http://127.0.0.1:9000/guides",
  }, { autoRunTasks: false }), /CLEW_ONBOARDING_MEDIA_BASE_URL/);
});

test("CLEW_ICP_NUMBER and CLEW_PSB_RECORD omit blank values, reject control chars, and expose trimmed values on /v1/site", async t => {
  const root = await mkdtemp(join(tmpdir(), "clew-site-filing-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const secret = "s".repeat(48);

  const blankCfg = await websiteConfig({
    NODE_ENV: "production",
    CLEW_PUBLIC_ORIGIN: "https://clew.example.com",
    CLEW_WEBSITE_DATA_DIR: join(root, "blank"),
    CLEW_WEBSITE_SECRET: secret,
    CLEW_ICP_NUMBER: "   ",
    CLEW_PSB_RECORD: "",
  });
  assert.equal(Object.hasOwn(blankCfg, "icpNumber"), false);
  assert.equal(Object.hasOwn(blankCfg, "psbRecord"), false);

  const validCfg = await websiteConfig({
    NODE_ENV: "production",
    CLEW_PUBLIC_ORIGIN: "https://clew.example.com",
    CLEW_WEBSITE_DATA_DIR: join(root, "valid"),
    CLEW_WEBSITE_SECRET: secret,
    CLEW_ICP_NUMBER: "  京ICP备00000001号-1  ",
    CLEW_PSB_RECORD: "  京公网安备 11010502000001号  ",
  });
  assert.equal(validCfg.icpNumber, "京ICP备00000001号-1");
  assert.equal(validCfg.psbRecord, "京公网安备 11010502000001号");

  await assert.rejects(websiteConfig({
    NODE_ENV: "production",
    CLEW_PUBLIC_ORIGIN: "https://clew.example.com",
    CLEW_WEBSITE_DATA_DIR: join(root, "bad-icp"),
    CLEW_WEBSITE_SECRET: secret,
    CLEW_ICP_NUMBER: "line1\nline2",
  }), /CLEW_ICP_NUMBER/);

  await assert.rejects(websiteConfig({
    NODE_ENV: "production",
    CLEW_PUBLIC_ORIGIN: "https://clew.example.com",
    CLEW_WEBSITE_DATA_DIR: join(root, "bad-psb"),
    CLEW_WEBSITE_SECRET: secret,
    CLEW_PSB_RECORD: "a".repeat(101),
  }), /CLEW_PSB_RECORD/);

  const withFiling = await websiteHarness({}, config => {
    config.icpNumber = " 京ICP备00000001号-1 ";
    config.psbRecord = " 京公网安备 11010502000001号 ";
  });
  t.after(() => withFiling.dispose());

  assert.deepEqual(await (await withFiling.request("/v1/site")).json(), {
    authentication: "guest",
    guestAccessEnabled: true,
    emailAvailable: true,
    platformAvailable: false,
    icpNumber: "京ICP备00000001号-1",
    psbRecord: "京公网安备 11010502000001号",
  });
});

test("admin /v1/admin/accounts exposes single-JOIN metadata & filters, /v1/admin/usage returns latency/cacheHitRate, and /v1/admin/metrics/cost aggregates live spend", async (t) => {
  const h = await websiteHarness();
  t.after(() => h.dispose());

  const admin = await h.login("admin@example.com");
  const emailUser = await h.login("paying@example.com");
  const zeroGuest = await h.guest();

  // Set personal provider key on emailUser via /v1/account/provider to verify hasPersonalProvider sync.
  const putKey = await h.request("/v1/account/provider", emailUser.cookie, "PUT", {
    apiKey: "sk-personal-test-key-123",
  });
  assert.equal(putKey.status, 200);

  // Record a platform call for emailUser with frozen pricing + cache hits.
  const callId = randomUUID();
  const createdAt = new Date(Date.now() - 2500).toISOString();
  const completedAt = new Date().toISOString();
  const priceRes = await h.request("/v1/admin/model-prices/deepseek?model=deepseek-flash", admin.cookie);
  assert.equal(priceRes.status, 200);
  const pricePayload = await priceRes.json();
  const frozen = {
    id: "price-test-1",
    providerId: "deepseek",
    baseUrl: "https://api.deepseek.com",
    model: "deepseek-flash",
    capturedAt: createdAt,
    period: "fixed" as const,
    prices: pricePayload,
  };
  h.billing.configure({ enabled: true, trialCny: 2, totalBudgetCny: 20 });
  h.billing.grantInitialTrial(emailUser.user.id);
  h.billing.startPhysical(emailUser.user.id, {
    connectionId: "website-platform",
    connectionVersion: 1,
    providerId: "deepseek",
    authorizationChannel: "api_key",
    fundingSource: "platform",
    price: frozen,
    supplierPrice: frozen,
  }, {
    physicalRequestId: callId,
    requestedModel: "deepseek-flash",
    endpoint: "https://api.deepseek.com/chat/completions",
    createdAt,
    status: "started",
    purpose: "research_chat",
    outputTokenEstimate: 100,
  }, 10_000);
  h.billing.updatePhysical({
    physicalRequestId: callId,
    requestedModel: "deepseek-flash",
    endpoint: "https://api.deepseek.com/chat/completions",
    createdAt,
    completedAt,
    status: "completed",
    purpose: "research_chat",
    usageFinal: true,
    outputTokenEstimate: 100,
    usage: { inputTokens: 10_000, inputCacheHitTokens: 6_000, outputTokens: 200 },
  }, { original: "0.02", currency: "CNY", cny: "0.02", roundingCny: "0", microCny: 20_000 }, { original: "0.02", currency: "CNY", cny: "0.02", roundingCny: "0", microCny: 20_000 });

  // Verify /v1/admin/accounts returns enriched metadata and activity/accountType filters.
  const activeOnlyRes = await h.request("/v1/admin/accounts?activity=active_only", admin.cookie);
  assert.equal(activeOnlyRes.status, 200);
  const activeOnlyBody = await activeOnlyRes.json() as {
    accounts: Array<{ userId: string; requestCount: number; accountType: string; hasPersonalProvider: boolean; createdAt: string; lastActiveAt: string | null }>;
    total: number;
  };
  assert.equal(activeOnlyBody.total, 1);
  assert.equal(activeOnlyBody.accounts[0]!.userId, emailUser.user.id);
  assert.equal(activeOnlyBody.accounts[0]!.requestCount, 1);
  assert.equal(activeOnlyBody.accounts[0]!.accountType, "email");
  assert.equal(activeOnlyBody.accounts[0]!.hasPersonalProvider, true);
  assert.ok(activeOnlyBody.accounts[0]!.createdAt);
  assert.ok(activeOnlyBody.accounts[0]!.lastActiveAt);

  const guestRes = await h.request("/v1/admin/accounts?accountType=guest", admin.cookie);
  assert.equal(guestRes.status, 200);
  const guestBody = await guestRes.json() as { accounts: Array<{ userId: string; accountType: string; requestCount: number }>; total: number };
  assert.equal(guestBody.total, 1);
  assert.equal(guestBody.accounts[0]!.userId, zeroGuest.user.id);
  assert.equal(guestBody.accounts[0]!.accountType, "guest");
  assert.equal(guestBody.accounts[0]!.requestCount, 0);

  // Verify /v1/admin/usage filtering & pricingBreakdown field contract (unitPrice / subtotalCny).
  const usageRes = await h.request(`/v1/admin/usage?purpose=research_chat&status=completed&fundingSource=platform`, admin.cookie);
  assert.equal(usageRes.status, 200);
  const usageBody = await usageRes.json() as {
    requests: Array<{
      physicalRequestId: string;
      accountEmail: string | null;
      latencyMs: number | null;
      cacheHitRate: number | null;
      pricingBreakdown?: { lines: Array<{ unitPrice?: string; subtotalCny?: string }> };
    }>;
    total: number;
  };
  assert.equal(usageBody.total, 1);
  const row = usageBody.requests[0]!;
  assert.equal(row.physicalRequestId, callId);
  assert.equal(row.accountEmail, "paying@example.com");
  assert.ok(typeof row.latencyMs === "number" && row.latencyMs >= 0);
  assert.ok(Math.abs((row.cacheHitRate ?? 0) - 0.6) < 1e-6);
  assert.ok(row.pricingBreakdown?.lines.length);
  assert.ok(typeof row.pricingBreakdown!.lines[0]!.unitPrice === "string");
  assert.ok(typeof row.pricingBreakdown!.lines[0]!.subtotalCny === "string");

  // Verify /v1/admin/metrics/cost endpoint + 403 non-admin guard + 400 validation.
  assert.equal((await h.request("/v1/admin/metrics/cost?days=7", emailUser.cookie)).status, 403);
  assert.equal((await h.request("/v1/admin/metrics/cost?days=14", admin.cookie)).status, 400);
  const metricsRes = await h.request("/v1/admin/metrics/cost?days=7&source=platform", admin.cookie);
  assert.equal(metricsRes.status, 200);
  const metrics = await metricsRes.json() as {
    summary: { requests: number; weightedCacheHitRate: number; totalSpendCny: number };
    topAccounts: Array<{ userId: string; email: string | null }>;
  };
  assert.equal(metrics.summary.requests, 1);
  assert.ok(Math.abs(metrics.summary.weightedCacheHitRate - 0.6) < 1e-6);
  assert.equal(metrics.summary.totalSpendCny, 0.02);
  assert.equal(metrics.topAccounts[0]!.email, "paying@example.com");
});

test("GET /v1/admin/system/health enforces admin guard, reads backup-status.json read-only, bounds buffer at 500, and redacts secrets", async (t) => {
  const h = await websiteHarness();
  t.after(() => h.dispose());

  const admin = await h.login("admin@example.com");
  const regular = await h.login("member@example.com");

  // Non-admin receives 403.
  assert.equal((await h.request("/v1/admin/system/health", regular.cookie)).status, 403);

  // Stage /data/backup-status.json written by online-backup (outside /backups).
  const createdAt = new Date(Date.now() - 30 * 60_000).toISOString();
  await writeFile(join(h.root, "backup-status.json"), JSON.stringify({
    version: 1,
    mode: "online",
    name: "2026-12-04T08-00-00-000Z-abc",
    createdAt,
    durationMs: 142,
    ok: true,
    release: "sha-s4-test",
    databaseCount: 3,
  }));

  const fakeJsonKey = "json-secret-" + "9988776655";
  const fakeGemini = "AIza" + "SyFakeGeminiKeyForTest1234567";
  // Emit > 500 events with secret/Bearer/cookie/JSON/non-sk patterns to verify ring buffer cap & whitelist redaction.
  for (let i = 0; i < 515; i += 1) {
    h.healthMonitor.recordEvent({
      category: "upstream_error",
      code: "upstream_502",
      message: `err #${i} {"apiKey": "${fakeJsonKey}"} Authorization: Bearer secret-jwt-${i} sk-liveSecretKey999 Cookie: theme=dark; clew.session_token=session_abc_${i} ?key=${fakeGemini}`,
      route: `/v1/research/chat?token=leak_${i}`,
      statusCode: 502,
    });
  }

  const res = await h.request("/v1/admin/system/health", admin.cookie);
  assert.equal(res.status, 200);
  const snap = await res.json() as {
    process: { nodeVersion: string; uptimeSec: number; releaseSha: string };
    memory: { rssMb: number; heapUsedMb: number };
    runtimes: { active: number; max: number };
    disk: { totalBytes: number; availableBytes: number } | null;
    backup: { mode: string; durationMs: number; ok: boolean; databaseCount: number } | null;
    eventStats: { totalEvents: number; bufferSize: number; maxBufferSize: number; byCategory: Record<string, number> };
    recentEvents: Array<{ message: string; route?: string }>;
    checkupBundle: { schemaVersion: number; recentEvents: Array<{ message: string; route?: string }> };
  };

  assert.equal(snap.process.nodeVersion, process.version);
  assert.ok(snap.memory.rssMb > 0);
  assert.ok(snap.runtimes.max >= 1);
  assert.equal(snap.backup?.mode, "online");
  assert.equal(snap.backup?.durationMs, 142);
  assert.equal(snap.backup?.databaseCount, 3);
  assert.equal(snap.eventStats.maxBufferSize, 500);
  assert.equal(snap.eventStats.bufferSize, 500);
  assert.ok(snap.eventStats.totalEvents >= 515);
  assert.equal(snap.checkupBundle.schemaVersion, 1);

  const rawBundle = JSON.stringify(snap.checkupBundle);
  assert.equal(rawBundle.includes("secret-jwt"), false);
  assert.equal(rawBundle.includes("sk-liveSecretKey999"), false);
  assert.equal(rawBundle.includes(fakeJsonKey), false);
  assert.equal(rawBundle.includes(fakeGemini), false);
  assert.equal(rawBundle.includes("session_abc"), false);
  assert.equal(rawBundle.includes("leak_"), false);
  assert.ok(snap.recentEvents[0]!.message.includes("[REDACTED"));
  assert.equal(snap.recentEvents[0]!.route, "/v1/research/chat");

  // Corrupt createdAt in backup-status.json must produce ageHours: null (never 0).
  await writeFile(join(h.root, "backup-status.json"), JSON.stringify({
    version: 1,
    mode: "online",
    name: "snap-corrupt",
    createdAt: "not-a-valid-date",
    durationMs: 12,
    ok: true,
    release: "sha-corrupt",
    databaseCount: 1,
  }));
  const corruptRes = await h.request("/v1/admin/system/health", admin.cookie);
  assert.equal(corruptRes.status, 200);
  const corruptSnap = await corruptRes.json() as { backup: { ageHours: number | null } | null };
  assert.equal(corruptSnap.backup?.ageHours, null);
});

test("backfillHasPersonalProviderOnce isolates corrupt user SQLite without crashing website startup", async (t) => {
  const h = await websiteHarness();
  t.after(() => h.dispose());

  const broken = await h.login("broken-db@example.com");
  const healthy = await h.login("healthy-db@example.com");
  const putKey = await h.request("/v1/account/provider", healthy.cookie, "PUT", {
    apiKey: "sk-healthy-test-key",
  });
  assert.equal(putKey.status, 200);

  // Corrupt broken user's clew.sqlite and reset the backfill marker + column.
  await h.runtimes.closeUser(broken.user.id);
  const brokenAccount = h.accounts.get(broken.user.id)!;
  const brokenDir = h.runtimes.directory(brokenAccount);
  await mkdir(brokenDir, { recursive: true });
  await writeFile(join(brokenDir, "clew.sqlite"), "not-a-valid-sqlite-header");
  h.database.prepare("DELETE FROM website_settings WHERE key = 'backfilled_has_personal_provider_v1'").run();
  h.database.prepare("UPDATE website_accounts SET has_personal_provider = 0").run();

  // Must not throw despite broken user's corrupt SQLite, and must still backfill healthy user.
  await h.runtimes.backfillHasPersonalProviderOnce();
  const healthyRow = h.database.prepare("SELECT has_personal_provider FROM website_accounts WHERE user_id = ?").get(healthy.user.id) as { has_personal_provider: number };
  assert.equal(healthyRow.has_personal_provider, 1);
  const marker = h.database.prepare("SELECT value FROM website_settings WHERE key = 'backfilled_has_personal_provider_v1'").get();
  assert.equal(marker, undefined, "marker stays unset until all accounts succeed cleanly");
});

test("4-layer anti-abuse: L1 device, L2 fingerprint, L3 PoW (valid/invalid/replay), L4 IP & /24 subnet, atomic concurrent grants, HMAC-only storage, and no lazy /v1/me grant", async (t) => {
  let verifierMode: "ok" | "reject" | "throw" = "ok";
  const h = await websiteHarness({
    antiAbuseDefaults: {
      enabled: true,
      requirePow: true,
      powBaseDifficulty: 4,
      powMaxDifficulty: 8,
      dedupeDeviceNonce: true,
      dedupeFingerprint: true,
      maxGrantsPerIp: 2,
      maxGrantsPerSubnet: 3,
      windowHours: 24,
    },
    challengeRateLimit: { windowMs: 60_000, maxRequests: 60 },
    challengeVerifier: {
      name: "test-verifier",
      verify() {
        if (verifierMode === "throw") throw new Error("external verifier network down");
        return verifierMode === "reject" ? { ok: false, reason: "自定义风控拒绝发额" } : { ok: true };
      },
    },
  }, (config) => {
    config.trustedProxies = ["127.0.0.1"];
  });
  t.after(() => h.dispose());

  // Helper to solve PoW for a specific forwarded client IP.
  async function fetchChallengeAndSolve(ip: string, body: Record<string, unknown> = {}) {
    const res = await h.request("/v1/auth/trial-challenge", "", "POST", body, { "X-Forwarded-For": ip });
    assert.equal(res.status, 200);
    const challenge = await res.json() as TrialChallengeResponse;
    assert.equal(challenge.required, true);
    if (!challenge.required) throw new Error("expected required challenge");
    const solution = solveTrialPow(challenge);
    return {
      challenge,
      pow: {
        challengeId: challenge.challengeId,
        nonce: challenge.nonce,
        solution,
        expiresAt: challenge.expiresAt,
        signature: challenge.signature,
      },
    };
  }

  // Verify resolveClientIp & clientIpSubnet helpers for IPv4 /24 and IPv6 /56.
  assert.equal(resolveClientIp("127.0.0.1", "1.1.1.1, 203.0.113.42, 127.0.0.1", ["127.0.0.1"]), "203.0.113.42");
  assert.equal(clientIpSubnet("203.0.113.42"), "203.0.113.0/24");
  assert.equal(clientIpSubnet("2001:db8:abcd:1234::99"), "2001:db8:abcd:1200::/56");

  h.billing.configure({ enabled: true, trialCny: 1, totalBudgetCny: 100 });

  // /v1/site advertises anti-abuse challenge & fingerprint switch dynamically.
  const site = await (await h.request("/v1/site")).json() as {
    trialAntiAbuseEnabled: boolean;
    trialChallengeRequired: boolean;
    trialFingerprintEnabled?: boolean;
  };
  assert.equal(site.trialAntiAbuseEnabled, true);
  assert.equal(site.trialChallengeRequired, true);
  assert.equal(site.trialFingerprintEnabled, true);

  h.billing.configure({ enabled: true, trialCny: 1, totalBudgetCny: 100, antiAbuse: { dedupeFingerprint: false } });
  const siteNoFp = await (await h.request("/v1/site")).json() as Record<string, unknown>;
  assert.equal(Object.hasOwn(siteNoFp, "trialFingerprintEnabled"), false);
  h.billing.configure({ enabled: true, trialCny: 1, totalBudgetCny: 100, antiAbuse: { dedupeFingerprint: true } });

  // 1) Missing PoW still creates a ¥0 guest account (never blocks NAT/legitimate access) and explains why.
  const noPowRes = await h.request("/v1/auth/sign-in/anonymous", "", "POST", {
    deviceNonce: "device-no-pow-0001",
    fingerprint: "fp-no-pow-0001",
  }, { "X-Forwarded-For": "198.51.100.10" });
  assert.equal(noPowRes.status, 200);
  const noPowBody = await noPowRes.json() as { success: boolean; trialGrant: { grantedCny: number; decision: string; reason?: string } };
  assert.equal(noPowBody.success, true);
  assert.equal(noPowBody.trialGrant.grantedCny, 0);
  assert.equal(noPowBody.trialGrant.decision, "pow_invalid");
  assert.match(noPowBody.trialGrant.reason ?? "", /个人 API Key/);
  const noPowCookie = noPowRes.headers.getSetCookie().map(v => v.split(";")[0]).join("; ");
  const noPowMe = await (await h.request("/v1/me", noPowCookie)).json() as { id: string };
  assert.equal(h.billing.view(noPowMe.id).grantedCny, 0, "/v1/me must NEVER lazy-grant trialCny");
  const noPowUsage = await (await h.request("/v1/account/usage", noPowCookie)).json() as { grantedCny: number; trialGrant?: { decision: string; reason?: string } };
  assert.equal(noPowUsage.grantedCny, 0);
  assert.equal(noPowUsage.trialGrant?.decision, "pow_invalid");

  // 2) Valid PoW + fresh device + fresh fingerprint -> atomic grant of ¥1.
  const firstPow = await fetchChallengeAndSolve("203.0.113.10");
  assert.equal(firstPow.challenge.difficulty, 4);
  const firstRes = await h.request("/v1/auth/sign-in/anonymous", "", "POST", {
    deviceNonce: "raw-device-secret-1111",
    fingerprint: "raw-fp-secret-1111",
    pow: firstPow.pow,
  }, { "X-Forwarded-For": "203.0.113.10" });
  assert.equal(firstRes.status, 200);
  const firstBody = await firstRes.json() as { trialGrant: { grantedCny: number; decision: string } };
  assert.equal(firstBody.trialGrant.grantedCny, 1);
  assert.equal(firstBody.trialGrant.decision, "granted");
  const firstCookie = firstRes.headers.getSetCookie().map(v => v.split(";")[0]).join("; ");
  const firstMe = await (await h.request("/v1/me", firstCookie)).json() as { id: string };
  assert.equal(h.billing.view(firstMe.id).grantedCny, 1);

  // 3) Replaying the exact same PoW challenge fails with pow_invalid (one-time consumption), still creates a ¥0 guest.
  const replayRes = await h.request("/v1/auth/sign-in/anonymous", "", "POST", {
    deviceNonce: "fresh-device-after-replay",
    fingerprint: "fresh-fp-after-replay",
    pow: firstPow.pow,
  }, { "X-Forwarded-For": "203.0.113.10" });
  assert.equal(replayRes.status, 200);
  const replayBody = await replayRes.json() as { trialGrant: { grantedCny: number; decision: string } };
  assert.equal(replayBody.trialGrant.grantedCny, 0);
  assert.equal(replayBody.trialGrant.decision, "pow_invalid");

  // 4) Dynamic difficulty rises strictly from server-trusted signals (IP grants), ignoring client self-reported hasFingerprint.
  const raisedWithFp = await fetchChallengeAndSolve("203.0.113.10", { hasFingerprint: true });
  assert.equal(raisedWithFp.challenge.difficulty, 6);
  const raisedNoFp = await fetchChallengeAndSolve("203.0.113.10", { hasFingerprint: false });
  assert.equal(raisedNoFp.challenge.difficulty, 6, "server must not rely on untrusted client hasFingerprint field");

  // 5) L1 duplicate device nonce -> ¥0 new guest account (never reuses firstMe's identity).
  const dupDeviceRes = await h.request("/v1/auth/sign-in/anonymous", "", "POST", {
    deviceNonce: "raw-device-secret-1111",
    fingerprint: "completely-different-fp-2222",
    pow: raisedWithFp.pow,
  }, { "X-Forwarded-For": "203.0.113.10" });
  assert.equal(dupDeviceRes.status, 200);
  const dupDeviceBody = await dupDeviceRes.json() as { trialGrant: { grantedCny: number; decision: string } };
  assert.equal(dupDeviceBody.trialGrant.grantedCny, 0);
  assert.equal(dupDeviceBody.trialGrant.decision, "duplicate_device");
  const dupDeviceCookie = dupDeviceRes.headers.getSetCookie().map(v => v.split(";")[0]).join("; ");
  const dupDeviceMe = await (await h.request("/v1/me", dupDeviceCookie)).json() as { id: string };
  assert.notEqual(dupDeviceMe.id, firstMe.id, "device nonce must never take over or reuse an existing account");

  // 6) L2 duplicate browser fingerprint -> ¥0 new guest account.
  const dupFpPow = await fetchChallengeAndSolve("203.0.113.11");
  const dupFpRes = await h.request("/v1/auth/sign-in/anonymous", "", "POST", {
    deviceNonce: "completely-different-dev-3333",
    fingerprint: "raw-fp-secret-1111",
    pow: dupFpPow.pow,
  }, { "X-Forwarded-For": "203.0.113.11" });
  assert.equal(dupFpRes.status, 200);
  const dupFpBody = await dupFpRes.json() as { trialGrant: { grantedCny: number; decision: string } };
  assert.equal(dupFpBody.trialGrant.grantedCny, 0);
  assert.equal(dupFpBody.trialGrant.decision, "duplicate_fingerprint");

  // 7) L4 single-IP sliding window limit (maxGrantsPerIp = 2) and /24 subnet limit (maxGrantsPerSubnet = 3).
  const ipGrant2Pow = await fetchChallengeAndSolve("203.0.113.10");
  const ipGrant2 = await h.request("/v1/auth/sign-in/anonymous", "", "POST", {
    deviceNonce: "dev-ip-grant-2",
    fingerprint: "fp-ip-grant-2",
    pow: ipGrant2Pow.pow,
  }, { "X-Forwarded-For": "203.0.113.10" });
  assert.equal((await ipGrant2.json() as { trialGrant: { grantedCny: number } }).trialGrant.grantedCny, 1);

  const ipGrant3Pow = await fetchChallengeAndSolve("203.0.113.10");
  const ipGrant3 = await h.request("/v1/auth/sign-in/anonymous", "", "POST", {
    deviceNonce: "dev-ip-grant-3",
    fingerprint: "fp-ip-grant-3",
    pow: ipGrant3Pow.pow,
  }, { "X-Forwarded-For": "203.0.113.10" });
  const ipGrant3Body = await ipGrant3.json() as { trialGrant: { grantedCny: number; decision: string } };
  assert.equal(ipGrant3Body.trialGrant.grantedCny, 0);
  assert.equal(ipGrant3Body.trialGrant.decision, "ip_rate_limited");

  // Another IP in the same /24 gets the 3rd subnet grant, then a 4th in the same /24 hits subnet_rate_limited.
  const subGrant3Pow = await fetchChallengeAndSolve("203.0.113.99");
  const subGrant3 = await h.request("/v1/auth/sign-in/anonymous", "", "POST", {
    deviceNonce: "dev-sub-grant-3",
    fingerprint: "fp-sub-grant-3",
    pow: subGrant3Pow.pow,
  }, { "X-Forwarded-For": "203.0.113.99" });
  assert.equal((await subGrant3.json() as { trialGrant: { grantedCny: number } }).trialGrant.grantedCny, 1);

  const subGrant4Pow = await fetchChallengeAndSolve("203.0.113.120");
  const subGrant4 = await h.request("/v1/auth/sign-in/anonymous", "", "POST", {
    deviceNonce: "dev-sub-grant-4",
    fingerprint: "fp-sub-grant-4",
    pow: subGrant4Pow.pow,
  }, { "X-Forwarded-For": "203.0.113.120" });
  const subGrant4Body = await subGrant4.json() as { trialGrant: { grantedCny: number; decision: string } };
  assert.equal(subGrant4Body.trialGrant.grantedCny, 0);
  assert.equal(subGrant4Body.trialGrant.decision, "subnet_rate_limited");

  // 8) Concurrent sign-in/anonymous requests sharing one deviceNonce or one IP never over-grant.
  const concPows = await Promise.all([
    fetchChallengeAndSolve("198.51.100.77"),
    fetchChallengeAndSolve("198.51.100.77"),
    fetchChallengeAndSolve("198.51.100.77"),
    fetchChallengeAndSolve("198.51.100.77"),
  ]);
  const concResults = await Promise.all(concPows.map((item, idx) =>
    h.request("/v1/auth/sign-in/anonymous", "", "POST", {
      deviceNonce: "shared-concurrent-device-nonce",
      fingerprint: `conc-fp-${idx}`,
      pow: item.pow,
    }, { "X-Forwarded-For": "198.51.100.77" }).then(r => r.json() as Promise<{ trialGrant: { grantedCny: number } }>),
  ));
  const concGrantedCount = concResults.filter(r => r.trialGrant.grantedCny > 0).length;
  assert.equal(concGrantedCount, 1, "concurrent anonymous sign-ins with same deviceNonce must grant at most once");

  // 9) Reserved AntiAbuseChallengeVerifier hook can deny OR throw without ever returning 500 (gracefully creates ¥0 guest).
  verifierMode = "reject";
  const verifierPow = await fetchChallengeAndSolve("192.0.2.55");
  const verifierRes = await h.request("/v1/auth/sign-in/anonymous", "", "POST", {
    deviceNonce: "dev-verifier-test",
    fingerprint: "fp-verifier-test",
    pow: verifierPow.pow,
  }, { "X-Forwarded-For": "192.0.2.55" });
  assert.equal(verifierRes.status, 200);
  const verifierBody = await verifierRes.json() as { trialGrant: { grantedCny: number; decision: string; reason?: string } };
  assert.equal(verifierBody.trialGrant.grantedCny, 0);
  assert.equal(verifierBody.trialGrant.decision, "challenge_rejected");
  assert.equal(verifierBody.trialGrant.reason, "自定义风控拒绝发额");

  verifierMode = "throw";
  const throwingPow = await fetchChallengeAndSolve("192.0.2.56");
  const throwingRes = await h.request("/v1/auth/sign-in/anonymous", "", "POST", {
    deviceNonce: "dev-verifier-throw",
    fingerprint: "fp-verifier-throw",
    pow: throwingPow.pow,
  }, { "X-Forwarded-For": "192.0.2.56" });
  assert.equal(throwingRes.status, 200, "throwing external verifier must gracefully degrade to ¥0 guest instead of HTTP 500");
  const throwingBody = await throwingRes.json() as { trialGrant: { grantedCny: number; decision: string } };
  assert.equal(throwingBody.trialGrant.grantedCny, 0);
  assert.equal(throwingBody.trialGrant.decision, "challenge_rejected");
  verifierMode = "ok";

  // 10) Shared-NAT protection: when pending challenges hit cap (40), 41st returns 429 WITHOUT evicting the 1st in-flight challenge!
  const natIp = "198.51.100.200";
  const firstNatChallenge = await fetchChallengeAndSolve(natIp);
  for (let i = 1; i < 40; i += 1) {
    const r = await h.request("/v1/auth/trial-challenge", "", "POST", {}, { "X-Forwarded-For": natIp });
    assert.equal(r.status, 200);
  }
  const overflowRes = await h.request("/v1/auth/trial-challenge", "", "POST", {}, { "X-Forwarded-For": natIp });
  assert.equal(overflowRes.status, 429, "pending queue cap must reject new challenges with 429");
  assert.equal((await overflowRes.json() as { error: { code: string } }).error.code, "challenge_queue_full");
  const firstNatSignIn = await h.request("/v1/auth/sign-in/anonymous", "", "POST", {
    deviceNonce: "dev-nat-survivor",
    fingerprint: "fp-nat-survivor",
    pow: firstNatChallenge.pow,
  }, { "X-Forwarded-For": natIp });
  assert.equal(firstNatSignIn.status, 200);
  assert.equal((await firstNatSignIn.json() as { trialGrant: { decision: string } }).trialGrant.decision, "granted", "first NAT user's in-flight challenge must survive queue overflow");

  // 11) Privacy invariant: zero plaintext deviceNonce / fingerprint / IP / subnet persisted in SQLite.
  const grantsDump = JSON.stringify(h.database.prepare("SELECT * FROM website_trial_grants").all());
  const challengesDump = JSON.stringify(h.database.prepare("SELECT * FROM website_trial_challenges").all());
  for (const rawSecret of ["raw-device-secret-1111", "raw-fp-secret-1111", "203.0.113.10", "203.0.113.0/24", "198.51.100.77", natIp]) {
    assert.equal(grantsDump.includes(rawSecret), false, `website_trial_grants must never store plaintext ${rawSecret}`);
    assert.equal(challengesDump.includes(rawSecret), false, `website_trial_challenges must never store plaintext ${rawSecret}`);
  }
});

test("POST /v1/auth/trial-challenge enforces in-memory per-IP sliding-window rate limit before SQLite write lock", async (t) => {
  const h = await websiteHarness({
    challengeRateLimit: { windowMs: 60_000, maxRequests: 3 },
  }, (config) => {
    config.trustedProxies = ["127.0.0.1"];
  });
  t.after(() => h.dispose());
  h.billing.configure({ enabled: true, trialCny: 1, totalBudgetCny: 50 });

  for (let i = 0; i < 3; i += 1) {
    const r = await h.request("/v1/auth/trial-challenge", "", "POST", {}, { "X-Forwarded-For": "203.0.113.250" });
    assert.equal(r.status, 200);
  }
  const blocked = await h.request("/v1/auth/trial-challenge", "", "POST", {}, { "X-Forwarded-For": "203.0.113.250" });
  assert.equal(blocked.status, 429);
  assert.equal((await blocked.json() as { error: { code: string } }).error.code, "challenge_rate_limited");
  // Different IP is unaffected.
  const otherIp = await h.request("/v1/auth/trial-challenge", "", "POST", {}, { "X-Forwarded-For": "203.0.113.251" });
  assert.equal(otherIp.status, 200);
});

test("manual admin quota adjustment (audited, idempotent & charged-floor guarded) and lifetime-deduped email bind bonus", async (t) => {
  const h = await websiteHarness();
  t.after(() => h.dispose());

  const admin = await h.login("admin@example.com");
  const guestUser = await h.guest();

  // 1) Non-admin is forbidden (403) from reading or mutating /v1/admin/accounts/quota.
  assert.equal((await h.request("/v1/admin/accounts/quota", guestUser.cookie)).status, 403);
  assert.equal(
    (await h.request("/v1/admin/accounts/quota", guestUser.cookie, "POST", {
      userId: guestUser.user.id,
      deltaCny: 5,
      reason: "unauthorized",
      eventId: "unauth-1",
    })).status,
    403,
  );

  // 2) Admin adds +2.5 CNY, replays idempotently, rejects conflicting eventId, deducts -1.0, and rejects underflow below 0.
  const addRes = await h.request("/v1/admin/accounts/quota", admin.cookie, "POST", {
    userId: guestUser.user.id,
    deltaCny: 2.5,
    reason: "内测手动补偿",
    eventId: "quota-evt-1",
  });
  assert.equal(addRes.status, 200);
  const addBody = await addRes.json() as {
    adjustment: { deltaCny: number; beforeGrantedCny: number; afterGrantedCny: number; reason: string };
    wallet: { grantedCny: number; availableCny: number };
  };
  assert.equal(addBody.adjustment.deltaCny, 2.5);
  assert.equal(addBody.adjustment.beforeGrantedCny, 0);
  assert.equal(addBody.adjustment.afterGrantedCny, 2.5);
  assert.equal(addBody.wallet.grantedCny, 2.5);

  const replayAdd = await h.request("/v1/admin/accounts/quota", admin.cookie, "POST", {
    userId: guestUser.user.id,
    deltaCny: 2.5,
    reason: "内测手动补偿",
    eventId: "quota-evt-1",
  });
  assert.equal(replayAdd.status, 200);
  assert.equal(h.billing.view(guestUser.user.id).grantedCny, 2.5, "idempotent replay must not double-grant");

  const conflictAdd = await h.request("/v1/admin/accounts/quota", admin.cookie, "POST", {
    userId: guestUser.user.id,
    deltaCny: 3,
    reason: "内测手动补偿",
    eventId: "quota-evt-1",
  });
  assert.equal(conflictAdd.status, 409);

  const deductRes = await h.request("/v1/admin/accounts/quota", admin.cookie, "POST", {
    userId: guestUser.user.id,
    deltaCny: -1,
    reason: "修正多发金额",
    eventId: "quota-evt-2",
  });
  assert.equal(deductRes.status, 200);
  assert.equal(h.billing.view(guestUser.user.id).grantedCny, 1.5);

  const underflowRes = await h.request("/v1/admin/accounts/quota", admin.cookie, "POST", {
    userId: guestUser.user.id,
    deltaCny: -2,
    reason: "越界测试",
    eventId: "quota-evt-3",
  });
  assert.equal(underflowRes.status, 400);
  assert.equal(h.billing.view(guestUser.user.id).grantedCny, 1.5);

  const historyRes = await h.request(`/v1/admin/accounts/quota?userId=${encodeURIComponent(guestUser.user.id)}`, admin.cookie);
  assert.equal(historyRes.status, 200);
  const historyBody = await historyRes.json() as { adjustments: Array<{ id: string; deltaCny: number; beforeGrantedCny: number; afterGrantedCny: number }> };
  assert.equal(historyBody.adjustments.length, 2);
  assert.equal(historyBody.adjustments[0]!.id, "quota-evt-2");
  assert.equal(historyBody.adjustments[1]!.id, "quota-evt-1");

  // 3) Optional emailBindBonusCny defaults to 0; gated on platformAvailable in /v1/site & /v1/account/usage,
  //    and enforced by mainstream trusted domain, +tag-stripped email_hmac, user_id, and L2 fingerprint.
  assert.equal(h.billing.config().emailBindBonusCny, 0);
  const siteZeroBonus = await (await h.request("/v1/site")).json() as Record<string, unknown>;
  assert.equal(Object.hasOwn(siteZeroBonus, "emailBindBonusCny"), false);
  const zeroBonusGuest = await h.guest();
  await h.bind(zeroBonusGuest.cookie, "zero-bonus@qq.com");
  assert.equal(h.billing.view(zeroBonusGuest.user.id).grantedCny, 0);

  // Configure emailBindBonusCny = 1.5 while platform is still disabled -> /v1/site & /v1/account/usage MUST omit emailBindBonusCny!
  const cfgDisabledPut = await h.request("/v1/admin/billing", admin.cookie, "PUT", {
    ...h.billing.config(),
    enabled: false,
    totalBudgetCny: 50,
    emailBindBonusCny: 1.5,
  });
  assert.equal(cfgDisabledPut.status, 200);
  const sitePlatformOff = await (await h.request("/v1/site")).json() as { platformAvailable: boolean; emailBindBonusCny?: number };
  assert.equal(sitePlatformOff.platformAvailable, false);
  assert.equal(sitePlatformOff.emailBindBonusCny, undefined, "/v1/site must hide emailBindBonusCny when platformAvailable=false");

  // Enable platform billing with budget -> /v1/site & /v1/account/usage expose emailBindBonusCny = 1.5.
  h.billing.configure({ ...h.billing.config(), enabled: true, totalBudgetCny: 50, emailBindBonusCny: 1.5 });
  const sitePlatformOn = await (await h.request("/v1/site")).json() as { platformAvailable: boolean; emailBindBonusCny?: number };
  assert.equal(sitePlatformOn.platformAvailable, true);
  assert.equal(sitePlatformOn.emailBindBonusCny, 1.5);

  const bonusGuest1 = await h.guest();
  const bonusEmail = "lifetime-bonus@qq.com";
  const usageBeforeBind = await (await h.request("/v1/account/usage", bonusGuest1.cookie)).json() as { emailBindBonusCny?: number; platformAvailable: boolean };
  assert.equal(usageBeforeBind.platformAvailable, true);
  assert.equal(usageBeforeBind.emailBindBonusCny, 1.5);
  const sentOtp = await h.request("/v1/auth/email-otp/request-email-change", bonusGuest1.cookie, "POST", { newEmail: bonusEmail });
  assert.equal(sentOtp.status, 200);
  const bindRes = await h.request("/v1/auth/email-otp/change-email", bonusGuest1.cookie, "POST", {
    newEmail: bonusEmail,
    otp: h.mail.get(bonusEmail),
    fingerprint: "fp-bonus-device-1",
  });
  assert.equal(bindRes.status, 200);
  assert.equal((await bindRes.json() as { emailBindBonusCny?: number }).emailBindBonusCny, 1.5);
  assert.equal(h.billing.view(bonusGuest1.user.id).grantedCny, 1.5);

  // Verify email_hmac & fingerprint_hmac storage contains zero plaintext email or fingerprint.
  const bonusTableDump = JSON.stringify(h.database.prepare("SELECT * FROM website_email_bonus_claims").all());
  assert.equal(bonusTableDump.includes(bonusEmail), false, "website_email_bonus_claims must never store plaintext email");
  assert.equal(bonusTableDump.includes("fp-bonus-device-1"), false, "website_email_bonus_claims must never store plaintext fingerprint");

  // Another guest binding a different trusted email with the SAME L2 fingerprint succeeds with ¥0 bonus!
  const sameFpGuest = await h.guest();
  const sameFpEmail = "other-trusted@163.com";
  assert.equal((await h.request("/v1/auth/email-otp/request-email-change", sameFpGuest.cookie, "POST", { newEmail: sameFpEmail })).status, 200);
  const sameFpBind = await h.request("/v1/auth/email-otp/change-email", sameFpGuest.cookie, "POST", {
    newEmail: sameFpEmail,
    otp: h.mail.get(sameFpEmail),
    fingerprint: "fp-bonus-device-1",
  });
  assert.equal(sameFpBind.status, 200);
  assert.equal((await sameFpBind.json() as { emailBindBonusCny?: number }).emailBindBonusCny, undefined);
  assert.equal(h.billing.view(sameFpGuest.user.id).grantedCny, 0);

  // Another guest binding a custom/non-mainstream domain succeeds with ¥0 bonus!
  const customDomainGuest = await h.guest();
  await h.bind(customDomainGuest.cookie, "custom@example.com");
  assert.equal(h.billing.view(customDomainGuest.user.id).grantedCny, 0);

  // Delete bonusGuest1 -> admin quota adjustment on deleted account must be rejected with 409!
  const delRes = await h.request("/v1/me", bonusGuest1.cookie, "DELETE", { confirmation: bonusEmail });
  assert.equal(delRes.status, 200);
  const deletedQuotaRes = await h.request("/v1/admin/accounts/quota", admin.cookie, "POST", {
    userId: bonusGuest1.user.id,
    deltaCny: 1,
    reason: "deleted-check",
    eventId: "quota-deleted-1",
  });
  assert.equal(deletedQuotaRes.status, 409);

  // Create a fresh guest and bind the exact same email OR a +tag alias -> MUST NOT grant bonus again!
  const bonusGuest2 = await h.guest();
  await h.bind(bonusGuest2.cookie, "lifetime-bonus+retry@qq.com");
  assert.equal(h.billing.view(bonusGuest2.user.id).grantedCny, 0, "re-binding via +tag alias after deletion must never re-grant bonus");
});

test("failed platform task retries cleanly after platform API key rotation, admin connection test works, usage testOnly filters server-side, and users list exposes short device/fingerprint tags", async t => {
  const seenKeys: string[] = [];
  let failUpstream = true;
  const fakeRotatedKey = ["synthetic", "rotated", "platform", "key"].join("-");
  const h = await websiteHarness({
    physicalProvider: profile => ({
      name: profile.providerId,
      defaultModel: profile.model,
      async complete(request) {
        seenKeys.push(`${profile.id}:${request.model}`);
        if (failUpstream) throw new Error("upstream 401 unauthorized with Bearer secret-leak-token-999");
        return { content: "ok", model: request.model, usage: { inputTokens: 8, outputTokens: 4 } };
      },
      async *completeStream(request) {
        seenKeys.push(`${profile.id}:${request.model}`);
        if (failUpstream) throw new Error("upstream 401 unauthorized");
        yield { type: "delta", text: "旋转平台 Key 后重新生成成功" };
        yield { type: "done", model: request.model, finishReason: "stop", usage: { inputTokens: 10, outputTokens: 12 } };
      },
    }),
  }, config => {
    config.platform = { apiKey: "synthetic-initial-platform-key", model: "deepseek-flash", prices: { input: 2, cachedInput: 0.04, output: 8, search: 0.005 } };
  });
  t.after(() => h.dispose());

  h.billing.configure({ enabled: true, trialCny: 2.5, totalBudgetCny: 100 });
  const admin = await h.login("admin@example.com");
  const guest = await h.guest();

  // 1) Admin accounts list exposes irreversible 6-char deviceTag and fingerprintTag
  const usersRes = await h.request("/v1/admin/accounts?limit=20", admin.cookie);
  assert.equal(usersRes.status, 200);
  const usersBody = await usersRes.json() as { accounts: Array<{ userId: string; deviceTag?: string | null; fingerprintTag?: string | null }> };
  const guestRow = usersBody.accounts.find(a => a.userId === guest.user.id);
  assert.ok(guestRow);
  assert.match(guestRow.deviceTag ?? "", /^[0-9a-f]{6}$/);
  assert.match(guestRow.fingerprintTag ?? "", /^[0-9a-f]{6}$/);

  // 2) Platform connection test endpoint enforces 403 for non-admin, sanitizes failure error, and succeeds once key works
  const forbiddenTest = await h.request("/v1/admin/model-connections/test", guest.cookie, "POST", {
    id: "website-platform",
    providerId: "deepseek",
    model: "deepseek-flash",
  });
  assert.equal(forbiddenTest.status, 403);

  const failedConnTest = await h.request("/v1/admin/model-connections/test", admin.cookie, "POST", {
    id: "website-platform",
    providerId: "deepseek",
    model: "deepseek-flash",
  });
  assert.equal(failedConnTest.status, 200);
  const failedConnBody = await failedConnTest.json() as { ok: boolean; error?: string };
  assert.equal(failedConnBody.ok, false);
  assert.equal(failedConnBody.error?.includes("secret-leak-token-999"), false, "admin connection test must sanitize upstream secrets");

  // 3) User sends a turn with initial (broken) platform key -> fails
  const runtime = await h.runtimes.get(guest.user.id);
  const firstTurnRes = await h.request("/v1/research-sessions/first-turn", guest.cookie, "POST", {
    content: "平台 Key 过期时提问",
    webSearchMode: "off",
  }, { "Idempotency-Key": randomUUID() });
  assert.equal(firstTurnRes.status, 201, await firstTurnRes.clone().text());
  const firstTurn = await firstTurnRes.json() as { session: { id: string }; task: { id: string; executionIntent?: { frozenAt: string; model: { configurationVersion: number } } } };
  const initialVersion = firstTurn.task.executionIntent!.model.configurationVersion;
  const originalFrozenAt = firstTurn.task.executionIntent!.frozenAt;

  await runtime.service.research.processTask(firstTurn.task.id);
  assert.equal(runtime.store.getResearchTask(firstTurn.task.id)?.status, "failed");

  // 4) Admin rotates platform API key via /v1/admin/model-connections and tests connection
  failUpstream = false;
  const okConnTest = await h.request("/v1/admin/model-connections/test", admin.cookie, "POST", {
    id: "website-platform",
    providerId: "deepseek",
    model: "deepseek-flash",
    apiKey: fakeRotatedKey,
  });
  assert.equal(okConnTest.status, 200);
  const okConnBody = await okConnTest.json() as { ok: boolean; model?: string };
  assert.equal(okConnBody.ok, true);
  assert.equal(okConnBody.model, "deepseek-flash");

  const saveConnRes = await h.request("/v1/admin/model-connections", admin.cookie, "POST", {
    id: "website-platform",
    providerId: "deepseek",
    displayName: "平台免费体验",
    baseUrl: "https://api.deepseek.com",
    enabled: true,
    defaultModel: "deepseek-flash",
    models: [{ modelId: "deepseek-flash", prices: { input: 2, cachedInput: 0.04, output: 8, search: 0.005, currency: "CNY" } }],
    apiKey: fakeRotatedKey,
  });
  assert.equal(saveConnRes.status, 200, await saveConnRes.clone().text());

  // 5) Retrying the previously failed turn refreshes stale configurationVersion onto the rotated platform connection & succeeds!
  const retryRes = await h.request(`/v1/research-tasks/${firstTurn.task.id}/retry`, guest.cookie, "POST", {});
  assert.equal(retryRes.status, 202, await retryRes.clone().text());
  const retriedTask = await retryRes.json() as { executionIntent?: { frozenAt: string; model: { connectionId?: string; configurationVersion: number } } };
  assert.equal(retriedTask.executionIntent?.model.connectionId, "website-platform");
  assert.ok((retriedTask.executionIntent?.model.configurationVersion ?? 0) > initialVersion);
  assert.equal(retriedTask.executionIntent?.frozenAt, originalFrozenAt, "retry refresh preserves original frozenAt");

  await runtime.service.research.processTask(firstTurn.task.id);
  const finalTask = runtime.store.getResearchTask(firstTurn.task.id)!;
  assert.equal(finalTask.status, "completed", JSON.stringify(finalTask.error));
  assert.equal(runtime.store.getResearchMessage(finalTask.outputMessageId)?.content, "旋转平台 Key 后重新生成成功");

  // 6) Server-side usage filter testOnly=1 returns only rows with test_run_id IS NOT NULL
  const probeAudit = new UsageAudit(join(h.root, "usage-audit.sqlite"));
  try {
    const reqId = randomUUID();
    probeAudit.collect({
      id: `evt-${reqId}`,
      request_id: reqId,
      payload: JSON.stringify({
        physicalRequestId: reqId,
        instanceId: "probe-instance",
        environment: "development",
        userId: admin.user.id,
        requestedModel: "deepseek-flash",
        purpose: "direct_chat",
        fundingSource: "platform",
        status: "completed",
        createdAt: "2026-12-01T00:00:00.000Z",
        completedAt: "2026-12-01T00:00:01.000Z",
        testRunId: "probe-batch-42",
        revision: 1,
      }),
    });
  } finally {
    probeAudit.close();
  }
  const testOnlyRes = await h.request("/v1/admin/usage?testOnly=1&limit=20", admin.cookie);
  assert.equal(testOnlyRes.status, 200);
  const testOnlyBody = await testOnlyRes.json() as { requests: Array<{ testRunId?: string }>; total: number };
  assert.equal(testOnlyBody.total, 1);
  assert.equal(testOnlyBody.requests.length, 1);
  assert.equal(testOnlyBody.requests[0]!.testRunId, "probe-batch-42");
});
