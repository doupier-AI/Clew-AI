import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { CaptureService, LocalAuth, MemoryStore, SqliteStore, ValidationError, createApiServer, type ClewStore } from "@clew/api";
import {
  DEFAULT_FEATURE_GUIDE_STATE,
  FEATURE_GUIDE_IDS,
  createDefaultFeatureGuideState,
  isFeatureGuideId,
  parseFeatureGuideState,
  parseFeatureGuideUpdateInput,
} from "@clew/capture-contracts";
import { createWebsiteServer } from "../apps/api/dist/website/server.js";
import type { WebsiteConfig } from "../apps/api/dist/website/config.js";
import { listenOnFetchSafePort } from "./test-http-server.js";

const serviceOptions = {
  autoRunResearchTasks: false,
  autoRunRecentOrganization: false,
  autoRunCapabilityProbes: false,
};

async function createSqliteHarness(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "clew-feature-guides-"));
  const dbPath = join(root, "clew.sqlite");
  const store = new SqliteStore(dbPath);
  await store.init();
  const service = new CaptureService(store, root, undefined, serviceOptions);
  t.after(async () => {
    await service.shutdown();
    store.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  return { root, dbPath, store, service };
}

test("feature-guides contracts validate IDs, persisted state, and strict update payloads", () => {
  assert.deepEqual(FEATURE_GUIDE_IDS, [
    "brain_cloud",
    "weak_marks",
    "parallel_fork",
    "document_reading",
    "research_map",
    "interactive_viz",
  ]);
  assert.deepEqual(DEFAULT_FEATURE_GUIDE_STATE, { seen: {}, dismissedAll: false });
  const freshA = createDefaultFeatureGuideState();
  const freshB = createDefaultFeatureGuideState();
  assert.notEqual(freshA, freshB);
  assert.notEqual(freshA.seen, freshB.seen);

  for (const id of FEATURE_GUIDE_IDS) {
    assert.equal(isFeatureGuideId(id), true);
  }
  for (const invalidId of ["", "unknown", "brain-cloud", "__proto__", "constructor", null, undefined, 123, {}]) {
    assert.equal(isFeatureGuideId(invalidId), false);
  }

  const parsedState = parseFeatureGuideState({
    seen: {
      interactive_viz: "2026-12-03T15:02:00.000Z",
      brain_cloud: "2026-12-03T15:00:00Z",
    },
    dismissedAll: true,
  });
  assert.deepEqual(parsedState, {
    seen: {
      brain_cloud: "2026-12-03T15:00:00Z",
      interactive_viz: "2026-12-03T15:02:00.000Z",
    },
    dismissedAll: true,
  });
  assert.deepEqual(Object.keys(parsedState!.seen), ["brain_cloud", "interactive_viz"]);

  for (const invalidState of [
    null,
    undefined,
    [],
    "string",
    {},
    { seen: {} },
    { dismissedAll: false },
    { seen: [], dismissedAll: false },
    { seen: null, dismissedAll: false },
    { seen: {}, dismissedAll: "false" },
    { seen: { unknown_guide: "2026-12-03T15:00:00.000Z" }, dismissedAll: false },
    { seen: { brain_cloud: "not-a-timestamp" }, dismissedAll: false },
    { seen: { brain_cloud: "2026-02-31T00:00:00.000Z" }, dismissedAll: false },
    { seen: { brain_cloud: 12345 }, dismissedAll: false },
  ]) {
    assert.equal(parseFeatureGuideState(invalidState), undefined);
  }

  assert.deepEqual(parseFeatureGuideUpdateInput({ dismissedAll: true }), { dismissedAll: true });
  assert.deepEqual(parseFeatureGuideUpdateInput({ dismissedAll: false }), { dismissedAll: false });
  assert.deepEqual(parseFeatureGuideUpdateInput({ reset: true }), { reset: true });

  for (const invalidUpdate of [
    null,
    undefined,
    [],
    {},
    { reset: false },
    { reset: "true" },
    { dismissedAll: "true" },
    { dismissedAll: true, reset: true },
    { dismissedAll: true, seen: {} },
    { reset: true, seen: {} },
    { seen: { brain_cloud: "2026-12-03T15:00:00.000Z" } },
    { seen: { brain_cloud: "2026-12-03T15:00:00.000Z" }, dismissedAll: false },
    { unknown: true },
  ]) {
    assert.equal(parseFeatureGuideUpdateInput(invalidUpdate), undefined);
  }
});

test("CaptureService persists feature-guides state in SqliteStore settings KV and handles malformed JSON", async (t) => {
  const h = await createSqliteHarness(t);

  assert.deepEqual(h.service.getFeatureGuideState(), { seen: {}, dismissedAll: false });

  await h.store.saveSetting("feature_guides", "{corrupted-json");
  assert.deepEqual(h.service.getFeatureGuideState(), { seen: {}, dismissedAll: false });

  await h.store.saveSetting("feature_guides", JSON.stringify({ seen: { bogus: "2026-12-03T00:00:00.000Z" }, dismissedAll: false }));
  assert.deepEqual(h.service.getFeatureGuideState(), { seen: {}, dismissedAll: false });

  const first = await h.service.markFeatureGuideSeen("brain_cloud");
  assert.equal(first.dismissedAll, false);
  const firstTimestamp = first.seen.brain_cloud;
  assert.ok(firstTimestamp && !Number.isNaN(Date.parse(firstTimestamp)));

  await delay(10);
  const second = await h.service.markFeatureGuideSeen("brain_cloud");
  assert.equal(second.seen.brain_cloud, firstTimestamp, "second seen call must be idempotent and keep original timestamp");

  const dismissed = await h.service.updateFeatureGuideState({ dismissedAll: true });
  assert.equal(dismissed.dismissedAll, true);
  assert.equal(dismissed.seen.brain_cloud, firstTimestamp, "dismissedAll update must preserve existing seen map");

  await assert.rejects(() => h.service.markFeatureGuideSeen("nonexistent"), ValidationError);
  await assert.rejects(() => h.service.updateFeatureGuideState({ seen: {}, dismissedAll: false }), ValidationError);

  const reopened = new SqliteStore(h.dbPath);
  await reopened.init();
  try {
    const reopenedService = new CaptureService(reopened, h.root, undefined, serviceOptions);
    assert.deepEqual(reopenedService.getFeatureGuideState(), {
      seen: { brain_cloud: firstTimestamp },
      dismissedAll: true,
    });
    const reset = await reopenedService.updateFeatureGuideState({ reset: true });
    assert.deepEqual(reset, { seen: {}, dismissedAll: false });
  } finally {
    reopened.close();
  }

  assert.deepEqual(h.service.getFeatureGuideState(), { seen: {}, dismissedAll: false });
});

test("CaptureService serializes concurrent seen and dismissedAll writes even across async store delays", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "clew-feature-guides-async-"));
  const inner = new MemoryStore();
  await inner.init();
  let failOnce = false;

  const delayedStore = new Proxy(inner, {
    get(target, prop, receiver) {
      if (prop === "saveSetting") {
        return async (key: string, value: string) => {
          await delay(15);
          if (failOnce) {
            failOnce = false;
            throw new Error("synthetic transient write failure");
          }
          await target.saveSetting(key, value);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as ClewStore;

  const service = new CaptureService(delayedStore, root, undefined, serviceOptions);
  t.after(async () => {
    await service.shutdown();
    inner.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  await Promise.all([
    service.markFeatureGuideSeen("brain_cloud"),
    service.updateFeatureGuideState({ dismissedAll: true }),
    service.markFeatureGuideSeen("weak_marks"),
  ]);

  const merged = service.getFeatureGuideState();
  assert.equal(merged.dismissedAll, true);
  assert.ok(merged.seen.brain_cloud, "concurrent dismissedAll write must not overwrite brain_cloud seen");
  assert.ok(merged.seen.weak_marks, "concurrent writes must preserve weak_marks seen");

  // Queue must remain healthy after an isolated transient store error.
  failOnce = true;
  await assert.rejects(() => service.markFeatureGuideSeen("parallel_fork"), /synthetic transient write failure/);
  const recovered = await service.markFeatureGuideSeen("parallel_fork");
  assert.ok(recovered.seen.parallel_fork);
  assert.equal(recovered.dismissedAll, true);
  assert.ok(recovered.seen.brain_cloud);
  assert.ok(recovered.seen.weak_marks);
});

test("feature-guides HTTP routes enforce auth, idempotent seen merge, concurrent updates, reset, and 400 validation", async (t) => {
  const h = await createSqliteHarness(t);
  const auth = new LocalAuth(h.store);
  const token = randomUUID();
  await auth.registerTrustedToken(token, "feature-guides-http-test");

  const serverWithoutMedia = createApiServer(h.service, auth);
  const portWithoutMedia = await listenOnFetchSafePort(serverWithoutMedia);
  t.after(() => new Promise<void>((resolve) => serverWithoutMedia.close(() => resolve())));
  const base = `http://127.0.0.1:${portWithoutMedia}`;
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

  // Local /v1/site strictly omits onboardingMediaBaseUrl when unconfigured.
  const localSiteUnconfigured = await (await fetch(`${base}/v1/site`)).json() as Record<string, unknown>;
  assert.deepEqual(localSiteUnconfigured, { authentication: "local" });
  assert.equal(Object.hasOwn(localSiteUnconfigured, "onboardingMediaBaseUrl"), false);

  // Auth enforcement
  assert.equal((await fetch(`${base}/v1/settings/feature-guides`)).status, 401);
  assert.equal((await fetch(`${base}/v1/settings/feature-guides/brain_cloud/seen`, { method: "POST" })).status, 401);
  assert.equal((await fetch(`${base}/v1/settings/feature-guides`, { method: "PUT", body: JSON.stringify({ dismissedAll: true }) })).status, 401);

  // Default state
  const initialRes = await fetch(`${base}/v1/settings/feature-guides`, { headers });
  assert.equal(initialRes.status, 200);
  assert.deepEqual(await initialRes.json(), { seen: {}, dismissedAll: false });

  // POST seen idempotency
  const seen1Res = await fetch(`${base}/v1/settings/feature-guides/brain_cloud/seen`, { method: "POST", headers });
  assert.equal(seen1Res.status, 200);
  const seen1 = await seen1Res.json() as { seen: Record<string, string>; dismissedAll: boolean };
  assert.equal(seen1.dismissedAll, false);
  const ts1 = seen1.seen.brain_cloud;
  assert.ok(ts1);

  await delay(10);
  const seen2Res = await fetch(`${base}/v1/settings/feature-guides/brain_cloud/seen`, { method: "POST", headers });
  assert.equal(seen2Res.status, 200);
  assert.deepEqual(await seen2Res.json(), { seen: { brain_cloud: ts1 }, dismissedAll: false });

  // Invalid guide ID & malformed URL encoding -> 400
  assert.equal((await fetch(`${base}/v1/settings/feature-guides/not_a_guide/seen`, { method: "POST", headers })).status, 400);
  assert.equal((await fetch(`${base}/v1/settings/feature-guides/%E0%A4%A/seen`, { method: "POST", headers })).status, 400);

  // Invalid PUT payloads -> 400 (never overwrite seen)
  for (const invalidBody of [
    {},
    null,
    { reset: false },
    { dismissedAll: "true" },
    { dismissedAll: true, reset: true },
    { dismissedAll: true, seen: {} },
    { seen: { weak_marks: "2026-12-03T00:00:00.000Z" } },
  ]) {
    const res = await fetch(`${base}/v1/settings/feature-guides`, {
      method: "PUT",
      headers,
      body: JSON.stringify(invalidBody),
    });
    assert.equal(res.status, 400);
  }
  assert.equal((await fetch(`${base}/v1/settings/feature-guides`, { method: "PUT", headers, body: "{bad-json" })).status, 400);

  // Concurrent POST seen + PUT dismissedAll over HTTP must not overwrite each other
  const [postForkRes, putDismissRes] = await Promise.all([
    fetch(`${base}/v1/settings/feature-guides/parallel_fork/seen`, { method: "POST", headers }),
    fetch(`${base}/v1/settings/feature-guides`, { method: "PUT", headers, body: JSON.stringify({ dismissedAll: true }) }),
  ]);
  assert.equal(postForkRes.status, 200);
  assert.equal(putDismissRes.status, 200);

  const afterConcurrent = await (await fetch(`${base}/v1/settings/feature-guides`, { headers })).json() as {
    seen: Record<string, string>;
    dismissedAll: boolean;
  };
  assert.equal(afterConcurrent.dismissedAll, true);
  assert.equal(afterConcurrent.seen.brain_cloud, ts1);
  assert.ok(afterConcurrent.seen.parallel_fork);

  // Re-enabling auto guides preserves seen
  const reenabledRes = await fetch(`${base}/v1/settings/feature-guides`, {
    method: "PUT",
    headers,
    body: JSON.stringify({ dismissedAll: false }),
  });
  assert.equal(reenabledRes.status, 200);
  const reenabled = await reenabledRes.json() as { seen: Record<string, string>; dismissedAll: boolean };
  assert.equal(reenabled.dismissedAll, false);
  assert.equal(reenabled.seen.brain_cloud, ts1);
  assert.equal(reenabled.seen.parallel_fork, afterConcurrent.seen.parallel_fork);

  // Explicit reset clears seen and sets dismissedAll: false
  const resetRes = await fetch(`${base}/v1/settings/feature-guides`, {
    method: "PUT",
    headers,
    body: JSON.stringify({ reset: true }),
  });
  assert.equal(resetRes.status, 200);
  assert.deepEqual(await resetRes.json(), { seen: {}, dismissedAll: false });
  assert.deepEqual(await (await fetch(`${base}/v1/settings/feature-guides`, { headers })).json(), { seen: {}, dismissedAll: false });

  // Local /v1/site with onboardingMediaBaseUrl strips trailing slash
  const serverWithMedia = createApiServer(h.service, auth, {
    onboardingMediaBaseUrl: "https://cdn.example.com/onboarding-media///",
  });
  const portWithMedia = await listenOnFetchSafePort(serverWithMedia);
  t.after(() => new Promise<void>((resolve) => serverWithMedia.close(() => resolve())));
  assert.deepEqual(await (await fetch(`http://127.0.0.1:${portWithMedia}/v1/site`)).json(), {
    authentication: "local",
    onboardingMediaBaseUrl: "https://cdn.example.com/onboarding-media",
  });
});

test("website server isolates feature-guides settings per user runtime", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "clew-website-guides-"));
  const reservation = createServer();
  const port = await listenOnFetchSafePort(reservation);
  await new Promise<void>((resolve) => reservation.close(() => resolve()));
  const origin = `http://127.0.0.1:${port}`;
  const config: WebsiteConfig = {
    origin,
    port,
    host: "127.0.0.1",
    dataRoot: root,
    secret: "test-feature-guides-secret-".repeat(3),
    production: false,
    adminEmails: [],
  };
  const app = await createWebsiteServer(config, { autoRunTasks: false });
  await new Promise<void>((resolve) => app.server.listen(port, "127.0.0.1", resolve));
  t.after(async () => {
    await app.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const req = (path: string, cookie = "", method = "GET", body?: unknown) =>
    fetch(`${origin}${path}`, {
      method,
      headers: { Cookie: cookie, Origin: origin, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  const signInGuest = async () => {
    const res = await req("/v1/auth/sign-in/anonymous", "", "POST", {});
    assert.equal(res.status, 200);
    const cookie = res.headers.getSetCookie().map((item) => item.split(";")[0]).join("; ");
    assert.ok(cookie);
    return cookie;
  };

  assert.equal((await req("/v1/settings/feature-guides")).status, 401);

  const aliceCookie = await signInGuest();
  const bobCookie = await signInGuest();

  const aliceSeen = await req("/v1/settings/feature-guides/document_reading/seen", aliceCookie, "POST", {});
  assert.equal(aliceSeen.status, 200);
  const aliceDismiss = await req("/v1/settings/feature-guides", aliceCookie, "PUT", { dismissedAll: true });
  assert.equal(aliceDismiss.status, 200);

  const bobState = await (await req("/v1/settings/feature-guides", bobCookie)).json();
  assert.deepEqual(bobState, { seen: {}, dismissedAll: false });

  const aliceState = await (await req("/v1/settings/feature-guides", aliceCookie)).json() as {
    seen: Record<string, string>;
    dismissedAll: boolean;
  };
  assert.equal(aliceState.dismissedAll, true);
  assert.ok(aliceState.seen.document_reading);
});
