import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { CaptureService, LocalAuth, MemoryStore, createApiServer } from "@clew/api";
import { createStaticWebHandler } from "../apps/api/dist/static-web.js";
import { listenOnFetchSafePort } from "./test-http-server.js";

const DEFAULT_EXPECTED_CSP = [
  "default-src 'self'",
  "base-uri 'none'",
  "connect-src 'self'",
  "font-src 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "img-src 'self' data:",
  "object-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
].join("; ");

async function startServer(t: TestContext, options: { withWebRoot?: boolean; onboardingMediaBaseUrl?: string } = {}) {
  const root = await mkdtemp(join(tmpdir(), "clew-static-web-"));
  const webRoot = join(root, "web");
  const assetsRoot = join(webRoot, "assets");
  await mkdir(assetsRoot, { recursive: true });
  await writeFile(join(webRoot, "index.html"), "<!doctype html><html><body><div id=\"root\">Clew WebUI</div></body></html>", "utf8");
  await writeFile(join(assetsRoot, "app-ABC123.js"), "globalThis.__clewLoaded = true;", "utf8");
  await writeFile(join(root, "secret.txt"), "must not be served", "utf8");

  const store = new MemoryStore();
  await store.init();
  const auth = new LocalAuth(store);
  const service = new CaptureService(store, join(root, "artifacts"), undefined, {
    autoRunRecentOrganization: false,
  });
  const server = createApiServer(service, auth, {
    ...(options.withWebRoot === false ? {} : { webRoot }),
    ...(options.onboardingMediaBaseUrl !== undefined ? { onboardingMediaBaseUrl: options.onboardingMediaBaseUrl } : {}),
  });
  await listenOnFetchSafePort(server);
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Clew test server did not bind");

  t.after(async () => {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    store.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  return { baseUrl: `http://127.0.0.1:${address.port}` };
}

test("production server serves the WebUI shell and immutable assets from the API origin", async (t) => {
  const { baseUrl } = await startServer(t);

  const shell = await fetch(`${baseUrl}/`);
  assert.equal(shell.status, 200);
  assert.match(shell.headers.get("content-type") ?? "", /^text\/html\b/);
  assert.equal(shell.headers.get("cache-control"), "no-cache");
  assert.equal(shell.headers.get("x-content-type-options"), "nosniff");
  assert.equal(shell.headers.get("referrer-policy"), "no-referrer");
  assert.match(shell.headers.get("content-security-policy") ?? "", /default-src 'self'/);
  assert.equal(shell.headers.get("content-security-policy"), DEFAULT_EXPECTED_CSP);
  assert.match(await shell.text(), /Clew WebUI/);

  const asset = await fetch(`${baseUrl}/assets/app-ABC123.js`);
  assert.equal(asset.status, 200);
  assert.match(asset.headers.get("content-type") ?? "", /^text\/javascript\b/);
  assert.equal(asset.headers.get("cache-control"), "public, max-age=31536000, immutable");
  assert.equal(await asset.text(), "globalThis.__clewLoaded = true;");

  const head = await fetch(`${baseUrl}/assets/app-ABC123.js`, { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");
  assert.equal(head.headers.get("content-length"), String(Buffer.byteLength("globalThis.__clewLoaded = true;")));
});

test("browser routes fall back to the SPA shell without weakening API authentication", async (t) => {
  const { baseUrl } = await startServer(t);

  const browserRoute = await fetch(`${baseUrl}/research/session-123`, {
    headers: { Accept: "text/html" },
  });
  assert.equal(browserRoute.status, 200);
  assert.match(await browserRoute.text(), /Clew WebUI/);

  const api = await fetch(`${baseUrl}/v1/research-sessions`, {
    headers: { Accept: "text/html" },
  });
  assert.equal(api.status, 401);
  assert.match(api.headers.get("content-type") ?? "", /^application\/json\b/);
  assert.deepEqual(await api.json(), {
    error: { code: "unauthorized", message: "Clew browser session is required" },
  });

  const health = await fetch(`${baseUrl}/health`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), {
    status: "ok",
    instanceId: "default",
    runtimeVersion: "development",
  });
});

test("static delivery rejects missing files and paths outside the configured Web root", async (t) => {
  const { baseUrl } = await startServer(t);

  const missing = await fetch(`${baseUrl}/assets/missing.js`);
  assert.equal(missing.status, 404);
  assert.deepEqual(await missing.json(), {
    error: { code: "not_found", message: "Web asset not found" },
  });

  const traversal = await fetch(`${baseUrl}/%2e%2e%2fsecret.txt`);
  assert.equal(traversal.status, 404);
  assert.deepEqual(await traversal.json(), {
    error: { code: "not_found", message: "Web asset not found" },
  });
});

test("embedded API servers keep the JSON root response when no Web root is configured", async (t) => {
  const { baseUrl } = await startServer(t, { withWebRoot: false });

  const response = await fetch(`${baseUrl}/`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { name: "Clew Local API", ui: "web" });
});

test("static web CSP dynamically allows validated HTTPS/loopback onboarding media origins and preserves no-referrer", async (t) => {
  const { baseUrl } = await startServer(t, {
    onboardingMediaBaseUrl: "https://cdn.example.com/clew/onboarding-media/",
  });

  const shell = await fetch(`${baseUrl}/`);
  assert.equal(shell.status, 200);
  assert.equal(shell.headers.get("referrer-policy"), "no-referrer");
  const csp = shell.headers.get("content-security-policy") ?? "";
  assert.ok(csp.includes("img-src 'self' data: https://cdn.example.com;"));
  assert.ok(csp.includes("media-src 'self' https://cdn.example.com;"));
  assert.equal(csp.includes("/clew/onboarding-media"), false, "CSP must only allow the media origin, not a path");

  const asset = await fetch(`${baseUrl}/assets/app-ABC123.js`);
  assert.equal(asset.status, 200);
  assert.equal(asset.headers.get("content-security-policy"), csp);
  assert.equal(asset.headers.get("referrer-policy"), "no-referrer");

  const loopback = await startServer(t, {
    onboardingMediaBaseUrl: "http://127.0.0.1:9000/guides/",
  });
  const loopbackShell = await fetch(`${loopback.baseUrl}/`);
  assert.equal(loopbackShell.status, 200);
  const loopbackCsp = loopbackShell.headers.get("content-security-policy") ?? "";
  assert.ok(loopbackCsp.includes("img-src 'self' data: http://127.0.0.1:9000;"));
  assert.ok(loopbackCsp.includes("media-src 'self' http://127.0.0.1:9000;"));
});

test("createStaticWebHandler rejects wildcard, non-loopback HTTP, path/query/hash/userinfo, and CSP injection origins", () => {
  const root = tmpdir();
  assert.doesNotThrow(() => createStaticWebHandler(root));
  assert.doesNotThrow(() => createStaticWebHandler(root, { onboardingMediaOrigin: undefined }));
  assert.doesNotThrow(() => createStaticWebHandler(root, { onboardingMediaOrigin: "https://cdn.example.com" }));
  assert.doesNotThrow(() => createStaticWebHandler(root, { onboardingMediaOrigin: "https://cdn.example.com:8443" }));
  assert.doesNotThrow(() => createStaticWebHandler(root, { onboardingMediaOrigin: "http://localhost:9000" }));
  assert.doesNotThrow(() => createStaticWebHandler(root, { onboardingMediaOrigin: "http://127.0.0.1:9000" }));

  const rejectedOrigins = [
    "",
    "   ",
    "*",
    "https://*",
    "https://*.example.com",
    "http://cdn.example.com",
    "http://localhost.evil.com",
    "http://192.168.1.10:8080",
    "https://cdn.example.com/",
    "https://cdn.example.com/onboarding-media",
    "https://cdn.example.com?foo=bar",
    "https://cdn.example.com?",
    "https://cdn.example.com#frag",
    "https://cdn.example.com#",
    "https://user:pass@cdn.example.com",
    "https://@cdn.example.com",
    " https://cdn.example.com ",
    "https://cdn.example.com; script-src 'unsafe-inline'",
    "https://cdn.example.com 'unsafe-inline'",
    "javascript:alert(1)",
    "data:text/html,hi",
  ];
  for (const invalid of rejectedOrigins) {
    assert.throws(
      () => createStaticWebHandler(root, { onboardingMediaOrigin: invalid }),
      /Invalid onboardingMediaOrigin/,
      `expected invalid onboardingMediaOrigin to throw: ${JSON.stringify(invalid)}`,
    );
  }
});
