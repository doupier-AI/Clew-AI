import type { ResearchContentView } from "@clew/capture-contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  readCachedContentSnapshot,
  readCachedNodeView,
  resetLocalReadCacheForTests,
  writeCachedContentSnapshot,
} from "../../api/local-read-cache";
import { makeNode, makeNodeView } from "../../test/fakes";
import { clearWebsiteDrafts, setWebsiteModeForTests } from "../auth/website-session";
import {
  cancelPrefetch,
  clearApiNodeCache,
  clearNodeViewCache,
  fetchNodeViewDeduplicated,
  getCachedNodeEtag,
  getCachedNodeView,
  getCachedSessionNodeTree,
  getSavedNodeScrollTop,
  invalidateCachedNodeEtag,
  invalidateCachedNodeView,
  invalidateCachedNodeViews,
  invalidateCachedSessionNodes,
  lookupNodeSessionMapping,
  prefetchNodeView,
  prefetchSessionNodeTree,
  registerNodeSessionMapping,
  saveNodeScrollTop,
  setCachedNodeView,
  setCachedSessionNodeTree,
} from "./node-view-cache";

describe("node-view-cache", () => {
  it("isolates cached views per api instance and deduplicates concurrent prefetches", async () => {
    const view1 = makeNodeView({ node: makeNode({ id: "n-1", sessionId: "s-1" }) });
    const getResearchNodeView = vi.fn(async () => view1);
    const apiA = { getResearchNodeView };
    const apiB = { getResearchNodeView: vi.fn(async () => view1) };

    const [p1, p2] = await Promise.all([
      prefetchNodeView(apiA, "n-1"),
      fetchNodeViewDeduplicated(apiA, "n-1"),
    ]);
    expect(getResearchNodeView).toHaveBeenCalledTimes(1);
    expect(p1?.node.id).toBe("n-1");
    expect(p2.node.id).toBe("n-1");
    expect(getCachedNodeView(apiA, "n-1")).toBe(view1);
    expect(getCachedNodeView(apiB, "n-1")).toBeUndefined();
  });

  it("remembers per-node scroll positions and invalidates session entries cleanly", () => {
    const api = {};
    const v1 = makeNodeView({ node: makeNode({ id: "n-1", sessionId: "s-1" }) });
    const v2 = makeNodeView({ node: makeNode({ id: "n-2", sessionId: "s-2" }) });
    setCachedNodeView(api, v1);
    setCachedNodeView(api, v2);
    saveNodeScrollTop(api, "n-1", 420);
    expect(getSavedNodeScrollTop(api, "n-1")).toBe(420);

    invalidateCachedSessionNodes(api, "s-1");
    expect(getCachedNodeView(api, "n-1")).toBeUndefined();
    expect(getCachedNodeView(api, "n-2")).toBe(v2);

    clearApiNodeCache(api);
    expect(getCachedNodeView(api, "n-2")).toBeUndefined();
    expect(getSavedNodeScrollTop(api, "n-1")).toBeUndefined();
  });

  it("maintains nodeToSessionIndex across views, trees, and explicit registrations without losing documentId", () => {
    const api = {};
    registerNodeSessionMapping(api, "s-doc", { sessionId: "s-doc", documentId: "doc-1" });
    setCachedSessionNodeTree(api, "s-doc", [
      { node: makeNode({ id: "s-doc", sessionId: "s-doc" }), label: "论文阅读" },
      { node: makeNode({ id: "child-1", sessionId: "s-doc", parentNodeId: "s-doc" }), label: "Codex" },
    ]);

    expect(lookupNodeSessionMapping(api, "s-doc")).toEqual({ sessionId: "s-doc", documentId: "doc-1" });
    expect(lookupNodeSessionMapping(api, "child-1")).toEqual({ sessionId: "s-doc", documentId: "doc-1" });

    // Invalidating multiple node views clears only targeted entries.
    const v1 = makeNodeView({ node: makeNode({ id: "child-1", sessionId: "s-doc" }) });
    const v2 = makeNodeView({ node: makeNode({ id: "child-2", sessionId: "s-doc" }) });
    setCachedNodeView(api, v1);
    setCachedNodeView(api, v2);
    invalidateCachedNodeViews(api, ["child-1"]);
    expect(getCachedNodeView(api, "child-1")).toBeUndefined();
    expect(getCachedNodeView(api, "child-2")).toBe(v2);
  });

  it("clears all cached views, trees, scrolls, mappings, and in-flight writes on clew:website-drafts-cleared", async () => {
    let resolveInFlight!: (value: ReturnType<typeof makeNodeView>) => void;
    const api = {
      getResearchNodeView: vi.fn(
        () => new Promise<ReturnType<typeof makeNodeView>>((resolve) => {
          resolveInFlight = resolve;
        }),
      ),
    };
    const v1 = makeNodeView({ node: makeNode({ id: "n-clear", sessionId: "s-clear" }) });
    setCachedNodeView(api, v1);
    setCachedSessionNodeTree(api, "s-clear", [{ node: makeNode({ id: "n-clear", sessionId: "s-clear" }), label: "根" }]);
    saveNodeScrollTop(api, "n-clear", 240);
    const pending = fetchNodeViewDeduplicated(api, "n-inflight");

    clearWebsiteDrafts();

    expect(getCachedNodeView(api, "n-clear")).toBeUndefined();
    expect(getCachedSessionNodeTree(api, "s-clear")).toBeUndefined();
    expect(getSavedNodeScrollTop(api, "n-clear")).toBeUndefined();
    expect(lookupNodeSessionMapping(api, "n-clear")).toBeUndefined();

    resolveInFlight(makeNodeView({ node: makeNode({ id: "n-inflight", sessionId: "s-old" }) }));
    await pending;
    expect(getCachedNodeView(api, "n-inflight")).toBeUndefined();
  });

  it("revalidates with cached weak ETag, keeps exact view reference on 304, and clears ETag on local mutations", async () => {
    const view1 = makeNodeView({ node: makeNode({ id: "n-etag", sessionId: "s-etag" }) });
    const view2 = makeNodeView({ node: makeNode({ id: "n-etag", sessionId: "s-etag" }) });
    const getResearchNodeView = vi.fn(async () => view2);
    const getResearchNodeViewConditional = vi.fn()
      .mockResolvedValueOnce({ status: 200 as const, view: view1, etag: 'W/"etag-1"' })
      .mockResolvedValueOnce({ status: 304 as const, etag: 'W/"etag-1"' })
      .mockResolvedValueOnce({ status: 200 as const, view: view2, etag: 'W/"etag-2"' });
    const api = { getResearchNodeView, getResearchNodeViewConditional };

    const first = await fetchNodeViewDeduplicated(api, "n-etag");
    expect(first).toBe(view1);
    expect(getCachedNodeEtag(api, "n-etag")).toBe('W/"etag-1"');
    expect(getResearchNodeViewConditional).toHaveBeenNthCalledWith(1, "n-etag", undefined);

    // Re-syncing the exact same object reference without etag preserves the stored ETag.
    setCachedNodeView(api, view1);
    expect(getCachedNodeEtag(api, "n-etag")).toBe('W/"etag-1"');

    // 304 returns the exact same cached view object reference.
    const second = await fetchNodeViewDeduplicated(api, "n-etag");
    expect(second).toBe(view1);
    expect(getResearchNodeViewConditional).toHaveBeenNthCalledWith(2, "n-etag", 'W/"etag-1"');
    expect(getCachedNodeEtag(api, "n-etag")).toBe('W/"etag-1"');

    // Committing a mutated view object reference clears the ETag, as does invalidateCachedNodeEtag.
    const mutated = { ...view1, messages: [] };
    setCachedNodeView(api, mutated);
    expect(getCachedNodeEtag(api, "n-etag")).toBeUndefined();

    setCachedNodeView(api, view1, 'W/"etag-1"');
    invalidateCachedNodeEtag(api, "n-etag");
    expect(getCachedNodeEtag(api, "n-etag")).toBeUndefined();

    const third = await fetchNodeViewDeduplicated(api, "n-etag");
    expect(third).toBe(view2);
    expect(getResearchNodeViewConditional).toHaveBeenNthCalledWith(3, "n-etag", undefined);
    expect(getCachedNodeEtag(api, "n-etag")).toBe('W/"etag-2"');
    expect(getResearchNodeView).not.toHaveBeenCalled();
  });

  it("falls back to getResearchNodeView if a cached entry is evicted mid-flight before 304 arrives", async () => {
    const view1 = makeNodeView({ node: makeNode({ id: "n-evict", sessionId: "s-evict" }) });
    const viewFallback = makeNodeView({ node: makeNode({ id: "n-evict", sessionId: "s-evict" }) });
    let resolveConditional!: (res: { status: 304; etag?: string }) => void;
    const getResearchNodeViewConditional = vi.fn(
      () => new Promise<{ status: 304; etag?: string }>((resolve) => {
        resolveConditional = resolve;
      }),
    );
    const getResearchNodeView = vi.fn(async () => viewFallback);
    const api = { getResearchNodeView, getResearchNodeViewConditional };

    setCachedNodeView(api, view1, 'W/"old"');
    const pending = fetchNodeViewDeduplicated(api, "n-evict");
    invalidateCachedNodeViews(api, ["n-evict"]);
    resolveConditional({ status: 304, etag: 'W/"old"' });

    const resolved = await pending;
    expect(resolved).toBe(viewFallback);
    expect(getResearchNodeView).toHaveBeenCalledTimes(1);
    expect(getCachedNodeView(api, "n-evict")).toBe(viewFallback);
  });
});

function installSimpleIdb() {
  const records = new Map<string, Record<string, unknown>>();
  const keyStr = (k: unknown) => JSON.stringify(k);
  const cmpKey = (a: unknown, b: unknown): number => {
    if (typeof a === "number" && typeof b === "number") return a - b;
    if (typeof a === "string" && typeof b === "string") return a < b ? -1 : a > b ? 1 : 0;
    if (Array.isArray(a) && Array.isArray(b)) {
      for (let i = 0; i < Math.min(a.length, b.length); i += 1) {
        const c = cmpKey(a[i], b[i]);
        if (c !== 0) return c;
      }
      return a.length - b.length;
    }
    return 0;
  };
  class Range {
    constructor(readonly lower: unknown, readonly upper: unknown) {}
    includes(k: unknown) {
      return cmpKey(k, this.lower) >= 0 && cmpKey(k, this.upper) <= 0;
    }
    static bound(lower: unknown, upper: unknown) {
      return new Range(lower, upper);
    }
  }

  let chain = Promise.resolve();
  const deleteDatabase = vi.fn();
  const open = vi.fn(() => {
    const req: Record<string, unknown> = { result: null, onsuccess: null, onupgradeneeded: null, transaction: null };
    queueMicrotask(() => {
      const makeStore = (tx: Record<string, unknown>) => {
        const enqueue = (fn: () => void) => {
          tx._pending = (tx._pending as number) + 1;
          chain = chain.then(() => {
            fn();
            tx._pending = (tx._pending as number) - 1;
            if ((tx._pending as number) === 0) (tx.oncomplete as (() => void) | null)?.();
          });
        };
        const makeReq = () => ({ result: undefined as unknown, onsuccess: null as (() => void) | null, onerror: null });
        const openCursorFor = (keysOf: (r: Record<string, unknown>) => unknown[], range?: Range) => {
          const curReq = makeReq();
          enqueue(() => {
            const list = Array.from(records.values())
              .filter((r) => !range || range.includes(keysOf(r)))
              .sort((a, b) => cmpKey(keysOf(a), keysOf(b)));
            let idx = 0;
            const emit = () => {
              if (idx >= list.length) { curReq.result = null; curReq.onsuccess?.(); return; }
              const val = list[idx]!;
              const pk = [val.partition, val.kind, val.id];
              curReq.result = {
                value: structuredClone(val),
                delete: () => {
                  const delReq = makeReq();
                  enqueue(() => { records.delete(keyStr(pk)); delReq.onsuccess?.(); });
                  return delReq;
                },
                continue: () => { idx += 1; enqueue(emit); },
              };
              curReq.onsuccess?.();
            };
            emit();
          });
          return curReq;
        };
        return {
          indexNames: { contains: () => true },
          createIndex: vi.fn(),
          index: () => ({
            count: (range?: Range) => {
              const r = makeReq();
              enqueue(() => {
                r.result = Array.from(records.values()).filter((v) => !range || range.includes([v.partition, v.kind, v.updatedAt])).length;
                r.onsuccess?.();
              });
              return r;
            },
            openCursor: (range?: Range) => openCursorFor((v) => [v.partition, v.kind, v.updatedAt], range),
          }),
          get: (key: unknown[]) => {
            const r = makeReq();
            enqueue(() => {
              const found = records.get(keyStr(key));
              r.result = found ? structuredClone(found) : undefined;
              r.onsuccess?.();
            });
            return r;
          },
          put: (value: Record<string, unknown>) => {
            const r = makeReq();
            enqueue(() => {
              records.set(keyStr([value.partition, value.kind, value.id]), structuredClone(value));
              r.onsuccess?.();
            });
            return r;
          },
          delete: (query: unknown) => {
            const r = makeReq();
            enqueue(() => {
              if (query instanceof Range) {
                for (const [k, v] of records) {
                  if (query.includes([v.partition, v.kind, v.id])) records.delete(k);
                }
              } else {
                records.delete(keyStr(query));
              }
              r.onsuccess?.();
            });
            return r;
          },
          openCursor: (range?: Range) => openCursorFor((v) => [v.partition, v.kind, v.id], range),
        };
      };
      const db = {
        objectStoreNames: { contains: () => true },
        createObjectStore: vi.fn(),
        transaction: () => {
          const tx: Record<string, unknown> = { _pending: 0, oncomplete: null, onerror: null, onabort: null };
          tx.objectStore = () => makeStore(tx);
          return tx;
        },
        close: vi.fn(),
      };
      req.result = db;
      (req.onsuccess as (() => void) | null)?.();
    });
    return req;
  });

  vi.stubGlobal("indexedDB", { open, deleteDatabase });
  vi.stubGlobal("IDBKeyRange", Range);
  return { deleteDatabase, records };
}

describe("node-view-cache persistent IDB propagation", () => {
  afterEach(() => {
    resetLocalReadCacheForTests();
    setWebsiteModeForTests(false);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("propagates setCachedNodeView, persist:false, node/session invalidation, and clearNodeViewCache to local-read-cache", async () => {
    const idb = installSimpleIdb();
    const api = {};
    const freshApiWithEmptyL1 = {};
    setWebsiteModeForTests(true, "alice");

    const v1 = makeNodeView({ node: makeNode({ id: "n-1", sessionId: "s-1" }) });
    const v2 = makeNodeView({ node: makeNode({ id: "n-2", sessionId: "s-1" }) });
    const v3 = makeNodeView({ node: makeNode({ id: "n-3", sessionId: "s-2" }) });
    const snap1: ResearchContentView = {
      id: "snap-1",
      sessionId: "s-1",
      attachmentId: "att-1",
      title: "doc",
      mimeType: "text/plain",
      createdAt: "2026-09-04T00:00:00.000Z",
      blocks: [],
    };

    setCachedNodeView(api, v1, 'W/"1"');
    setCachedNodeView(api, v2, 'W/"2"');
    setCachedNodeView(api, v3, 'W/"3"');
    await writeCachedContentSnapshot("s-1", "snap-1", snap1);

    // persist: false seeds L1 only without writing to IDB
    const vTransient = makeNodeView({ node: makeNode({ id: "n-l1-only", sessionId: "s-2" }) });
    setCachedNodeView(api, vTransient, 'W/"temp"', { persist: false });
    expect(getCachedNodeView(api, "n-l1-only")).toBe(vTransient);

    await vi.waitFor(async () => {
      expect((await readCachedNodeView("n-1"))?.etag).toBe('W/"1"');
    });
    expect(await readCachedNodeView("n-l1-only")).toBeUndefined();

    // Invalidation works even when called with an api instance that has no L1 bucket yet
    invalidateCachedNodeView(freshApiWithEmptyL1, "n-1");
    await vi.waitFor(async () => {
      expect(await readCachedNodeView("n-1")).toBeUndefined();
    });
    expect(await readCachedNodeView("n-2")).toBeDefined();

    // Session invalidation removes both nodeViews and contentSnapshots for s-1 while keeping s-2
    invalidateCachedSessionNodes(api, "s-1");
    await vi.waitFor(async () => {
      expect(await readCachedNodeView("n-2")).toBeUndefined();
      expect(await readCachedContentSnapshot("s-1", "snap-1")).toBeUndefined();
    });
    expect(await readCachedNodeView("n-3")).toBeDefined();

    // Bob's partition remains isolated when Alice runs clearNodeViewCache()
    setWebsiteModeForTests(true, "bob");
    const bobView = makeNodeView({ node: makeNode({ id: "n-bob", sessionId: "s-bob" }) });
    setCachedNodeView(api, bobView, 'W/"bob"');
    await vi.waitFor(async () => {
      expect(await readCachedNodeView("n-bob")).toBeDefined();
    });

    setWebsiteModeForTests(true, "alice");
    clearNodeViewCache();
    await vi.waitFor(async () => {
      expect(await readCachedNodeView("n-3")).toBeUndefined();
    });

    setWebsiteModeForTests(true, "bob");
    expect(await readCachedNodeView("n-bob")).toBeDefined();

    invalidateCachedNodeViews(api, ["n-bob"]);
    await vi.waitFor(async () => {
      expect(await readCachedNodeView("n-bob")).toBeUndefined();
    });
    expect(idb.deleteDatabase).not.toHaveBeenCalled();
  });
});

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("node-view-cache prefetch queue, cancellation, promotion, and tree prefetch", () => {
  afterEach(() => {
    clearNodeViewCache();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("enforces global concurrency = 1 per api, prioritizes high over low, and supersedes older queued high intents", async () => {
    const d1 = createDeferred<ReturnType<typeof makeNodeView>>();
    const d2 = createDeferred<ReturnType<typeof makeNodeView>>();
    const d4 = createDeferred<ReturnType<typeof makeNodeView>>();
    const calls: string[] = [];
    const getResearchNodeView = vi.fn((nodeId: string) => {
      calls.push(nodeId);
      if (nodeId === "n-1") return d1.promise;
      if (nodeId === "n-2") return d2.promise;
      if (nodeId === "n-4") return d4.promise;
      return Promise.resolve(makeNodeView({ node: makeNode({ id: nodeId, sessionId: "s-1" }) }));
    });
    const api = { getResearchNodeView };

    // 1st request starts immediately; subsequent queued calls must not dispatch concurrently.
    const p1 = prefetchNodeView(api, "n-1", { priority: "low" });
    const p2 = prefetchNodeView(api, "n-2", { priority: "low" });
    const p3 = prefetchNodeView(api, "n-3", { priority: "high" });
    expect(calls).toEqual(["n-1"]);

    // Newer "high" supersedes older unstarted queued "high" ("n-3") and jumps ahead of "low" ("n-2").
    const p4 = prefetchNodeView(api, "n-4", { priority: "high" });
    expect(calls).toEqual(["n-1"]);
    await expect(p3).resolves.toBeUndefined();

    const v1 = makeNodeView({ node: makeNode({ id: "n-1", sessionId: "s-1" }) });
    d1.resolve(v1);
    await expect(p1).resolves.toBe(v1);
    await vi.waitFor(() => {
      expect(calls).toEqual(["n-1", "n-4"]);
    });

    const v4 = makeNodeView({ node: makeNode({ id: "n-4", sessionId: "s-1" }) });
    d4.resolve(v4);
    await expect(p4).resolves.toBe(v4);
    await vi.waitFor(() => {
      expect(calls).toEqual(["n-1", "n-4", "n-2"]);
    });

    const v2 = makeNodeView({ node: makeNode({ id: "n-2", sessionId: "s-1" }) });
    d2.resolve(v2);
    await expect(p2).resolves.toBe(v2);
    expect(calls).not.toContain("n-3");
  });

  it("upgrades queued low-priority entries to high priority when explicitly prefetched", async () => {
    const d1 = createDeferred<ReturnType<typeof makeNodeView>>();
    const d2 = createDeferred<ReturnType<typeof makeNodeView>>();
    const d3 = createDeferred<ReturnType<typeof makeNodeView>>();
    const calls: string[] = [];
    const api = {
      getResearchNodeView: vi.fn((nodeId: string) => {
        calls.push(nodeId);
        if (nodeId === "n-1") return d1.promise;
        if (nodeId === "n-2") return d2.promise;
        return d3.promise;
      }),
    };

    const p1 = prefetchNodeView(api, "n-1", { priority: "low" });
    const p2 = prefetchNodeView(api, "n-2", { priority: "low" });
    const p3 = prefetchNodeView(api, "n-3", { priority: "low" });
    const p3Upgraded = prefetchNodeView(api, "n-3", { priority: "high" });
    expect(p3Upgraded).toBe(p3);
    expect(calls).toEqual(["n-1"]);

    d1.resolve(makeNodeView({ node: makeNode({ id: "n-1", sessionId: "s-1" }) }));
    await p1;
    await vi.waitFor(() => {
      expect(calls).toEqual(["n-1", "n-3"]);
    });

    d3.resolve(makeNodeView({ node: makeNode({ id: "n-3", sessionId: "s-1" }) }));
    await p3;
    await vi.waitFor(() => {
      expect(calls).toEqual(["n-1", "n-3", "n-2"]);
    });

    d2.resolve(makeNodeView({ node: makeNode({ id: "n-2", sessionId: "s-1" }) }));
    await p2;
  });

  it("cancelPrefetch aborts unpromoted in-flight prefetch, removes queued items, advances the queue, and skips stale cache writes", async () => {
    const signals = new Map<string, AbortSignal | undefined>();
    const d1 = createDeferred<{ status: 200; view: ReturnType<typeof makeNodeView>; etag?: string }>();
    const d3 = createDeferred<{ status: 200; view: ReturnType<typeof makeNodeView>; etag?: string }>();
    const calls: string[] = [];
    const api = {
      getResearchNodeViewConditional: vi.fn((nodeId: string, _etag?: string, signal?: AbortSignal) => {
        calls.push(nodeId);
        signals.set(nodeId, signal);
        return nodeId === "n-1" ? d1.promise : d3.promise;
      }),
    };

    const p1 = prefetchNodeView(api, "n-1", { priority: "high" });
    const p2 = prefetchNodeView(api, "n-2", { priority: "low" });
    const p3 = prefetchNodeView(api, "n-3", { priority: "low" });

    expect(calls).toEqual(["n-1"]);
    expect(signals.get("n-1")?.aborted).toBe(false);

    // Cancelling a queued item resolves it to undefined without dispatching it.
    cancelPrefetch(api, "n-2");
    await expect(p2).resolves.toBeUndefined();

    // Cancelling the active unpromoted prefetch aborts it and immediately drains n-3.
    cancelPrefetch(api, "n-1");
    expect(signals.get("n-1")?.aborted).toBe(true);
    await expect(p1).resolves.toBeUndefined();
    expect(calls).toEqual(["n-1", "n-3"]);

    // Even if the aborted request later resolves, it must not populate cache.
    d1.resolve({
      status: 200,
      view: makeNodeView({ node: makeNode({ id: "n-1", sessionId: "s-1" }) }),
      etag: 'W/"stale-1"',
    });
    await Promise.resolve();
    expect(getCachedNodeView(api, "n-1")).toBeUndefined();

    const v3 = makeNodeView({ node: makeNode({ id: "n-3", sessionId: "s-1" }) });
    d3.resolve({ status: 200, view: v3, etag: 'W/"3"' });
    await expect(p3).resolves.toBe(v3);
    expect(getCachedNodeView(api, "n-3")).toBe(v3);
  });

  it("fetchNodeViewDeduplicated promotes an in-flight or queued prefetch so cancelPrefetch will not abort it", async () => {
    const signals = new Map<string, AbortSignal | undefined>();
    const d1 = createDeferred<{ status: 200; view: ReturnType<typeof makeNodeView>; etag?: string }>();
    const d2 = createDeferred<{ status: 200; view: ReturnType<typeof makeNodeView>; etag?: string }>();
    const api = {
      getResearchNodeViewConditional: vi.fn((nodeId: string, _etag?: string, signal?: AbortSignal) => {
        signals.set(nodeId, signal);
        return nodeId === "n-1" ? d1.promise : d2.promise;
      }),
    };

    const prefetchPromise = prefetchNodeView(api, "n-1", { priority: "high" });
    const queuedPrefetch = prefetchNodeView(api, "n-2", { priority: "low" });
    const navPromise = fetchNodeViewDeduplicated(api, "n-1");

    expect(api.getResearchNodeViewConditional).toHaveBeenCalledTimes(1);
    cancelPrefetch(api, "n-1");
    expect(signals.get("n-1")?.aborted).toBe(false);

    // Real navigation for a queued node launches immediately without waiting behind n-1.
    const navQueued = fetchNodeViewDeduplicated(api, "n-2");
    expect(api.getResearchNodeViewConditional).toHaveBeenCalledTimes(2);
    cancelPrefetch(api, "n-2");

    const v1 = makeNodeView({ node: makeNode({ id: "n-1", sessionId: "s-1" }) });
    const v2 = makeNodeView({ node: makeNode({ id: "n-2", sessionId: "s-1" }) });
    d1.resolve({ status: 200, view: v1, etag: 'W/"1"' });
    d2.resolve({ status: 200, view: v2, etag: 'W/"2"' });

    await expect(navPromise).resolves.toBe(v1);
    await expect(prefetchPromise).resolves.toBe(v1);
    await expect(navQueued).resolves.toBe(v2);
    await expect(queuedPrefetch).resolves.toBe(v2);
    expect(getCachedNodeView(api, "n-1")).toBe(v1);
    expect(getCachedNodeView(api, "n-2")).toBe(v2);
  });

  it("prefetchSessionNodeTree deduplicates, respects 12s freshness, and swallows errors", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-01T00:00:00.000Z"));
    const items = [{ node: makeNode({ id: "s-1", sessionId: "s-1" }), label: "Root" }];
    const dTree = createDeferred<typeof items>();
    const getResearchSessionNodeTree = vi.fn()
      .mockReturnValueOnce(dTree.promise)
      .mockResolvedValueOnce(items)
      .mockRejectedValueOnce(new Error("network down"));
    const api = { getResearchSessionNodeTree };

    const p1 = prefetchSessionNodeTree(api, "s-1");
    const p2 = prefetchSessionNodeTree(api, "s-1");
    expect(getResearchSessionNodeTree).toHaveBeenCalledTimes(1);

    dTree.resolve(items);
    await expect(p1).resolves.toEqual(items);
    await expect(p2).resolves.toEqual(items);
    expect(getCachedSessionNodeTree(api, "s-1")).toEqual(items);

    // Within 12s freshness window: returns cached tree without re-fetching.
    vi.advanceTimersByTime(11_000);
    await expect(prefetchSessionNodeTree(api, "s-1")).resolves.toEqual(items);
    expect(getResearchSessionNodeTree).toHaveBeenCalledTimes(1);

    // After 12s freshness expires: re-fetches once.
    vi.advanceTimersByTime(2_000);
    await expect(prefetchSessionNodeTree(api, "s-1")).resolves.toEqual(items);
    expect(getResearchSessionNodeTree).toHaveBeenCalledTimes(2);

    // Errors after invalidation are swallowed cleanly.
    invalidateCachedSessionNodes(api, "s-1");
    await expect(prefetchSessionNodeTree(api, "s-1")).resolves.toBeUndefined();
    expect(getResearchSessionNodeTree).toHaveBeenCalledTimes(3);
  });
});
