import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { CaptureService, LocalAuth, MemoryStore, createApiServer } from "@clew/api";
import { listenOnFetchSafePort } from "./test-http-server.js";

async function startServer(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "clew-local-session-"));
  const store = new MemoryStore();
  await store.init();
  const auth = new LocalAuth(store);
  const service = new CaptureService(store, join(root, "artifacts"), undefined, { autoRunRecentOrganization: false });
  const server = createApiServer(service, auth);
  const port = await listenOnFetchSafePort(server);
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  return { baseUrl: `http://127.0.0.1:${port}`, auth };
}

test("fresh browsers create independent local sessions without a code and reuse their cookie", async (t) => {
  const { baseUrl, auth } = await startServer(t);
  assert.equal((await fetch(`${baseUrl}/v1/research-sessions`)).status, 401);
  const cookies: string[] = [];
  for (let browser = 0; browser < 2; browser += 1) {
    const response = await fetch(`${baseUrl}/v1/session`, { method: "POST", headers: { Origin: baseUrl } });
    assert.equal(response.status, 204);
    assert.equal(await response.text(), "");
    assert.equal(response.headers.get("cache-control"), "no-store");
    const setCookie = response.headers.get("set-cookie")!;
    assert.match(setCookie, /^clew_session=[A-Za-z0-9_-]{43}; HttpOnly; SameSite=Strict; Path=\//);
    const cookie = setCookie.split(";")[0];
    cookies.push(cookie);
    assert.equal(auth.isAuthorized(cookie.slice("clew_session=".length)), true);
    assert.equal((await fetch(`${baseUrl}/v1/research-sessions`, { headers: { Cookie: cookie } })).status, 200);
    const reopened = await fetch(`${baseUrl}/v1/session`, { method: "POST", headers: { Cookie: cookie } });
    assert.equal(reopened.headers.get("set-cookie"), setCookie);
  }
  assert.notEqual(cookies[0], cookies[1]);
  const expired = await fetch(`${baseUrl}/v1/session`, { method: "POST", headers: { Cookie: "clew_session=expired" } });
  assert.equal(expired.status, 204);
  assert.doesNotMatch(expired.headers.get("set-cookie")!, /clew_session=expired/);
});

test("automatic sessions reject foreign origins and hosts", async (t) => {
  const { baseUrl } = await startServer(t);
  const deniedHeaders: Record<string, string>[] = [
    { Origin: "https://example.com" },
    { Origin: "null" },
    { Origin: "http://127.0.0.1:1" },
    { Host: "example.com" },
  ];
  for (const headers of deniedHeaders) {
    // Fetch normalizes Host; use the HTTP transport to exercise the received header.
    await new Promise<void>((resolve, reject) => {
      const request = httpRequest(`${baseUrl}/v1/session`, { method: "POST", headers }, (response) => {
        response.resume();
        try {
          assert.equal(response.statusCode, 403, JSON.stringify(headers));
          assert.equal(response.headers["set-cookie"], undefined);
          resolve();
        } catch (error) { reject(error); }
      });
      request.once("error", reject);
      request.end();
    });
  }
  const response = await fetch(`${baseUrl}/v1/session`, { method: "POST" });
  const cookie = response.headers.get("set-cookie")!.split(";")[0];
  for (const path of ["/v1/launcher/shutdown", "/v1/pairings", "/v1/pairings/exchange"]) {
    assert.equal((await fetch(`${baseUrl}${path}`, { method: "POST", headers: { Cookie: cookie } })).status, 404);
  }
});

test("local CORS supports PATCH, PDF/translation custom headers, and IPv6 loopback origins without loosening foreign origins", async (t) => {
  const { baseUrl } = await startServer(t);
  const port = new URL(baseUrl).port;
  const ipv6Host = `[::1]:${port}`;
  const ipv6Origin = `http://[::1]:${port}`;

  const sendRaw = (method: string, path: string, headers: Record<string, string>) =>
    new Promise<{ statusCode: number; headers: Record<string, string | string[] | undefined> }>((resolve, reject) => {
      const req = httpRequest(`${baseUrl}${path}`, { method, headers }, (response) => {
        response.resume();
        resolve({ statusCode: response.statusCode ?? 0, headers: response.headers });
      });
      req.once("error", reject);
      req.end();
    });

  const preflight = await sendRaw("OPTIONS", "/v1/research-sessions", { Host: ipv6Host, Origin: ipv6Origin });
  assert.equal(preflight.statusCode, 204);
  assert.equal(preflight.headers["access-control-allow-origin"], ipv6Origin);
  assert.match(String(preflight.headers["access-control-allow-methods"] ?? ""), /\bPATCH\b/);
  const allowHeaders = String(preflight.headers["access-control-allow-headers"] ?? "");
  assert.match(allowHeaders, /\bX-PDF-Page-Ranges\b/);
  assert.match(allowHeaders, /\bX-PDF-Source-Pages\b/);
  assert.match(allowHeaders, /\bX-Translation-Mode\b/);
  assert.match(allowHeaders, /\bX-Clew-User\b/);

  const sessionRes = await sendRaw("POST", "/v1/session", { Host: ipv6Host, Origin: ipv6Origin });
  assert.equal(sessionRes.statusCode, 204);
  assert.equal(sessionRes.headers["access-control-allow-origin"], ipv6Origin);

  // Wrong port IPv6 loopback and public origins must still be rejected.
  const denied: Array<Record<string, string>> = [
    { Host: ipv6Host, Origin: "http://[::1]:1" },
    { Origin: "https://evil.example" },
  ];
  for (const headers of denied) {
    const res = await sendRaw("POST", "/v1/session", headers);
    assert.equal(res.statusCode, 403);
    assert.equal(res.headers["access-control-allow-origin"], undefined);
  }
});

test("GET and PUT /v1/settings/visualization default to disabled, persist toggles, and reject invalid payloads with 400", async (t) => {
  const { baseUrl } = await startServer(t);
  const sessionRes = await fetch(`${baseUrl}/v1/session`, { method: "POST", headers: { Origin: baseUrl } });
  assert.equal(sessionRes.status, 204);
  const cookie = sessionRes.headers.get("set-cookie")!.split(";")[0]!;

  const initialRes = await fetch(`${baseUrl}/v1/settings/visualization`, { headers: { Cookie: cookie } });
  assert.equal(initialRes.status, 200);
  assert.deepEqual(await initialRes.json(), { enabled: false });

  const enableRes = await fetch(`${baseUrl}/v1/settings/visualization`, {
    method: "PUT",
    headers: { Cookie: cookie, "Content-Type": "application/json" },
    body: JSON.stringify({ enabled: true }),
  });
  assert.equal(enableRes.status, 200);
  assert.deepEqual(await enableRes.json(), { enabled: true });

  const reloadedRes = await fetch(`${baseUrl}/v1/settings/visualization`, { headers: { Cookie: cookie } });
  assert.equal(reloadedRes.status, 200);
  assert.deepEqual(await reloadedRes.json(), { enabled: true });

  const disableRes = await fetch(`${baseUrl}/v1/settings/visualization`, {
    method: "PUT",
    headers: { Cookie: cookie, "Content-Type": "application/json" },
    body: JSON.stringify({ enabled: false }),
  });
  assert.equal(disableRes.status, 200);
  assert.deepEqual(await disableRes.json(), { enabled: false });

  for (const invalidPayload of [{}, { enabled: "true" }, { enabled: 1 }, [], { enabled: true, extra: "nope" }]) {
    const badRes = await fetch(`${baseUrl}/v1/settings/visualization`, {
      method: "PUT",
      headers: { Cookie: cookie, "Content-Type": "application/json" },
      body: JSON.stringify(invalidPayload),
    });
    assert.equal(badRes.status, 400, JSON.stringify(invalidPayload));
  }
});
