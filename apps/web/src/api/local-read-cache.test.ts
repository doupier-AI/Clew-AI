import type { ResearchContentView } from "@clew/capture-contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeNode, makeNodeView } from "../test/fakes";
import {
  clearWebsiteDrafts,
  setWebsiteModeForTests,
  setWebsiteOwner,
} from "../features/auth/website-session";
import {
  clearPartitionCache,
  deleteCachedNodeViews,
  deleteCachedSessionEntries,
  isLocalReadCacheAvailable,
  readCachedContentSnapshot,
  readCachedNodeView,
  resetLocalReadCacheForTests,
  writeCachedContentSnapshot,
  writeCachedNodeView,
} from "./local-read-cache";

function makeContentSnapshot(overrides: Partial<ResearchContentView> = {}): ResearchContentView {
  return {
    id: "snap-1",
    sessionId: "s-1",
    attachmentId: "att-1",
    title: "测试快照",
    mimeType: "text/markdown",
    createdAt: "2026-09-04T00:00:00.000Z",
    blocks: [
      {
        id: "b-1",
        ordinal: 0,
        text: "正文内容",
        anchor: { kind: "text", startLine: 1, endLine: 1, exact: "正文内容" },
      },
    ],
    ...overrides,
  };
}

function keyTypeRank(key: unknown): number {
  if (typeof key === "number") return 0;
  if (key instanceof Date) return 1;
  if (typeof key === "string") return 2;
  if (Array.isArray(key)) return 4;
  return 3;
}

function compareIdbKeys(a: unknown, b: unknown): number {
  const rankA = keyTypeRank(a);
  const rankB = keyTypeRank(b);
  if (rankA !== rankB) return rankA - rankB;
  if (typeof a === "number" && typeof b === "number") return a < b ? -1 : a > b ? 1 : 0;
  if (a instanceof Date && b instanceof Date) return a.getTime() - b.getTime();
  if (typeof a === "string" && typeof b === "string") return a < b ? -1 : a > b ? 1 : 0;
  if (Array.isArray(a) && Array.isArray(b)) {
    const len = Math.min(a.length, b.length);
    for (let i = 0; i < len; i += 1) {
      const cmp = compareIdbKeys(a[i], b[i]);
      if (cmp !== 0) return cmp;
    }
    return a.length - b.length;
  }
  return 0;
}

class MockIDBKeyRange {
  readonly lower: unknown;
  readonly upper: unknown;
  readonly lowerOpen: boolean;
  readonly upperOpen: boolean;

  constructor(lower: unknown, upper: unknown, lowerOpen: boolean, upperOpen: boolean) {
    this.lower = lower;
    this.upper = upper;
    this.lowerOpen = lowerOpen;
    this.upperOpen = upperOpen;
  }

  includes(key: unknown): boolean {
    if (this.lower !== undefined) {
      const cmp = compareIdbKeys(key, this.lower);
      if (this.lowerOpen ? cmp <= 0 : cmp < 0) return false;
    }
    if (this.upper !== undefined) {
      const cmp = compareIdbKeys(key, this.upper);
      if (this.upperOpen ? cmp >= 0 : cmp > 0) return false;
    }
    return true;
  }

  static bound(lower: unknown, upper: unknown, lowerOpen = false, upperOpen = false) {
    return new MockIDBKeyRange(lower, upper, lowerOpen, upperOpen);
  }

  static only(value: unknown) {
    return new MockIDBKeyRange(value, value, false, false);
  }

  static lowerBound(lower: unknown, open = false) {
    return new MockIDBKeyRange(lower, undefined, open, false);
  }

  static upperBound(upper: unknown, open = false) {
    return new MockIDBKeyRange(undefined, upper, false, open);
  }
}

function extractKey(record: Record<string, unknown>, keyPath: string[]): unknown[] {
  return keyPath.map((field) => record[field]);
}

interface MockIdbOptions {
  openBehavior?: "throw" | "error" | "blocked";
  transactionThrow?: Error;
  putError?: Error;
}

function installMockIndexedDb(options: MockIdbOptions = {}) {
  interface StoreState {
    keyPath: string[];
    indexes: Map<string, string[]>;
    records: Array<{ key: unknown[]; value: Record<string, unknown> }>;
  }

  const databases = new Map<string, Map<string, StoreState>>();
  let chain = Promise.resolve();

  const makeFactory = () => {
    const deleteDatabase = vi.fn(() => {
      throw new Error("deleteDatabase must never be called");
    });

    const open = vi.fn((name: string) => {
      if (options.openBehavior === "throw") {
        throw new Error("IDB disabled");
      }
      const req: Record<string, unknown> = {
        result: undefined,
        error: null,
        transaction: null,
        onsuccess: null,
        onerror: null,
        onupgradeneeded: null,
        onblocked: null,
      };

      queueMicrotask(() => {
        if (options.openBehavior === "error") {
          req.error = new Error("open failed");
          (req.onerror as ((ev: unknown) => void) | null)?.({});
          return;
        }
        if (options.openBehavior === "blocked") {
          (req.onblocked as ((ev: unknown) => void) | null)?.({});
          return;
        }

        let stores = databases.get(name);
        const needsUpgrade = !stores;
        if (!stores) {
          stores = new Map();
          databases.set(name, stores);
        }

        const makeStoreHandle = (storeName: string, tx: Record<string, unknown>) => {
          const getState = () => stores!.get(storeName)!;
          const schedule = (task: () => Promise<void> | void) => {
            tx._pending = (tx._pending as number) + 1;
            chain = chain.then(async () => {
              if (tx._aborted) return;
              try {
                await task();
              } finally {
                tx._pending = (tx._pending as number) - 1;
                if ((tx._pending as number) === 0 && !tx._aborted) {
                  (tx.oncomplete as ((ev: unknown) => void) | null)?.({});
                }
              }
            });
          };

          const makeRequest = () => ({
            result: undefined as unknown,
            error: null as unknown,
            onsuccess: null as ((ev: unknown) => void) | null,
            onerror: null as ((ev: unknown) => void) | null,
          });

          const matchEntries = (keyPath: string[], query?: unknown) => {
            const state = getState();
            const matched = state.records
              .map((entry) => ({
                indexKey: extractKey(entry.value, keyPath),
                primaryKey: entry.key,
                value: entry.value,
              }))
              .filter((entry) => {
                if (query === undefined) return true;
                if (query instanceof MockIDBKeyRange) {
                  return query.includes(entry.indexKey);
                }
                return compareIdbKeys(entry.indexKey, query) === 0;
              })
              .sort((a, b) => compareIdbKeys(a.indexKey, b.indexKey) || compareIdbKeys(a.primaryKey, b.primaryKey));
            return matched;
          };

          const openCursorFor = (keyPath: string[], query?: unknown, direction: IDBCursorDirection = "next") => {
            const cursorReq = makeRequest();
            schedule(() => {
              let items = matchEntries(keyPath, query);
              if (direction === "prev" || direction === "prevunique") items = [...items].reverse();
              let idx = 0;

              const emit = () => {
                if (idx >= items.length) {
                  cursorReq.result = null;
                  cursorReq.onsuccess?.({});
                  return;
                }
                const current = items[idx]!;
                const cursor = {
                  key: current.indexKey,
                  primaryKey: current.primaryKey,
                  value: structuredClone(current.value),
                  delete: () => {
                    const delReq = makeRequest();
                    schedule(() => {
                      const state = getState();
                      state.records = state.records.filter((r) => compareIdbKeys(r.key, current.primaryKey) !== 0);
                      delReq.onsuccess?.({});
                    });
                    return delReq;
                  },
                  continue: () => {
                    idx += 1;
                    schedule(() => emit());
                  },
                };
                cursorReq.result = cursor;
                cursorReq.onsuccess?.({});
              };
              emit();
            });
            return cursorReq;
          };

          return {
            get indexNames() {
              const names = Array.from(getState().indexes.keys());
              return { contains: (n: string) => names.includes(n) };
            },
            createIndex: (indexName: string, keyPath: string | string[]) => {
              getState().indexes.set(indexName, Array.isArray(keyPath) ? keyPath : [keyPath]);
            },
            index: (indexName: string) => {
              const indexKeyPath = getState().indexes.get(indexName)!;
              return {
                count: (query?: unknown) => {
                  const countReq = makeRequest();
                  schedule(() => {
                    countReq.result = matchEntries(indexKeyPath, query).length;
                    countReq.onsuccess?.({});
                  });
                  return countReq;
                },
                openCursor: (query?: unknown, direction?: IDBCursorDirection) =>
                  openCursorFor(indexKeyPath, query, direction),
              };
            },
            get: (key: unknown) => {
              const getReq = makeRequest();
              schedule(() => {
                const found = getState().records.find((r) => compareIdbKeys(r.key, key) === 0);
                getReq.result = found ? structuredClone(found.value) : undefined;
                getReq.onsuccess?.({});
              });
              return getReq;
            },
            put: (value: Record<string, unknown>) => {
              const putReq = makeRequest();
              schedule(() => {
                if (options.putError) {
                  putReq.error = options.putError;
                  let defaultPrevented = false;
                  putReq.onerror?.({ preventDefault: () => { defaultPrevented = true; } });
                  if (!defaultPrevented) {
                    tx._aborted = true;
                    (tx.onerror as ((ev: unknown) => void) | null)?.({});
                    (tx.onabort as ((ev: unknown) => void) | null)?.({});
                  }
                  return;
                }
                const state = getState();
                const pk = extractKey(value, state.keyPath);
                const existingIdx = state.records.findIndex((r) => compareIdbKeys(r.key, pk) === 0);
                const cloned = structuredClone(value);
                if (existingIdx >= 0) {
                  state.records[existingIdx] = { key: pk, value: cloned };
                } else {
                  state.records.push({ key: pk, value: cloned });
                }
                putReq.result = pk;
                putReq.onsuccess?.({});
              });
              return putReq;
            },
            delete: (query: unknown) => {
              const delReq = makeRequest();
              schedule(() => {
                const state = getState();
                state.records = state.records.filter((r) => {
                  if (query instanceof MockIDBKeyRange) {
                    return !query.includes(r.key);
                  }
                  return compareIdbKeys(r.key, query) !== 0;
                });
                delReq.onsuccess?.({});
              });
              return delReq;
            },
            openCursor: (query?: unknown, direction?: IDBCursorDirection) =>
              openCursorFor(getState().keyPath, query, direction),
          };
        };

        const db: Record<string, unknown> = {
          get objectStoreNames() {
            const names = Array.from(stores!.keys());
            return { contains: (n: string) => names.includes(n) };
          },
          createObjectStore: (storeName: string, opts: { keyPath: string | string[] }) => {
            stores!.set(storeName, {
              keyPath: Array.isArray(opts.keyPath) ? opts.keyPath : [opts.keyPath],
              indexes: new Map(),
              records: [],
            });
            return makeStoreHandle(storeName, { _pending: 0, _aborted: false });
          },
          transaction: (storeName: string) => {
            if (options.transactionThrow) {
              throw options.transactionThrow;
            }
            const tx: Record<string, unknown> = {
              _pending: 0,
              _aborted: false,
              oncomplete: null,
              onerror: null,
              onabort: null,
              objectStore: (name: string) => makeStoreHandle(name, tx),
            };
            // Ensure empty transactions settle cleanly if nothing was queued.
            queueMicrotask(() => {
              if ((tx._pending as number) === 0 && !tx._aborted) {
                (tx.oncomplete as ((ev: unknown) => void) | null)?.({});
              }
            });
            void storeName;
            return tx;
          },
          close: vi.fn(),
          onversionchange: null,
          onclose: null,
        };

        req.result = db;
        if (needsUpgrade) {
          const upgradeTx = {
            objectStore: (storeName: string) => makeStoreHandle(storeName, { _pending: 0, _aborted: false }),
          };
          req.transaction = upgradeTx;
          (req.onupgradeneeded as ((ev: unknown) => void) | null)?.({});
          req.transaction = null;
        }
        (req.onsuccess as ((ev: unknown) => void) | null)?.({});
      });

      return req;
    });

    return { open, deleteDatabase };
  };

  const factory = makeFactory();
  vi.stubGlobal("indexedDB", factory);
  vi.stubGlobal("IDBKeyRange", MockIDBKeyRange);

  return {
    indexedDB: factory,
    dumpStore: (dbName = "clew-read-cache-v1", storeName = "entries") =>
      databases.get(dbName)?.get(storeName)?.records.map((r) => r.value) ?? [],
  };
}

afterEach(() => {
  resetLocalReadCacheForTests();
  setWebsiteModeForTests(false);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("local-read-cache", () => {
  it("isolates nodeView and contentSnapshot partitions across local, user:alice, user:bob, and signed-out states", async () => {
    installMockIndexedDb();

    // Local mode (!website) uses partition "local"
    expect(isLocalReadCacheAvailable()).toBe(true);
    const localView = makeNodeView({ node: makeNode({ id: "shared-node", sessionId: "s-1", displayName: "Local" }) });
    await writeCachedNodeView(localView, 'W/"local-1"');
    await writeCachedContentSnapshot("s-1", "snap-1", makeContentSnapshot({ id: "snap-1", sessionId: "s-1", title: "Local Snap" }));

    // Website mode signed out (!owner) must NEVER read or write persistent cache
    setWebsiteModeForTests(true, undefined);
    expect(isLocalReadCacheAvailable()).toBe(false);
    expect(await readCachedNodeView("shared-node")).toBeUndefined();
    expect(await readCachedContentSnapshot("s-1", "snap-1")).toBeUndefined();
    await writeCachedNodeView(makeNodeView({ node: makeNode({ id: "signed-out-node", sessionId: "s-0" }) }), 'W/"0"');
    await writeCachedContentSnapshot("s-0", "snap-0", makeContentSnapshot({ id: "snap-0", sessionId: "s-0" }));

    // Alice signs in -> cannot see local or bob entries
    setWebsiteModeForTests(true, "alice");
    expect(isLocalReadCacheAvailable()).toBe(true);
    expect(await readCachedNodeView("shared-node")).toBeUndefined();
    expect(await readCachedNodeView("signed-out-node")).toBeUndefined();
    const aliceView = makeNodeView({ node: makeNode({ id: "shared-node", sessionId: "s-1", displayName: "Alice" }) });
    await writeCachedNodeView(aliceView, 'W/"alice-1"');
    await writeCachedContentSnapshot("s-1", "snap-1", makeContentSnapshot({ id: "snap-1", sessionId: "s-1", title: "Alice Snap" }));

    // Bob signs in -> cannot see Alice's or local entries
    setWebsiteModeForTests(true, "bob");
    expect(await readCachedNodeView("shared-node")).toBeUndefined();
    expect(await readCachedContentSnapshot("s-1", "snap-1")).toBeUndefined();
    const bobView = makeNodeView({ node: makeNode({ id: "shared-node", sessionId: "s-1", displayName: "Bob" }) });
    await writeCachedNodeView(bobView, 'W/"bob-1"');

    // Back to Alice -> still has Alice's entries untouched
    setWebsiteModeForTests(true, "alice");
    const aliceHit = await readCachedNodeView("shared-node");
    expect(aliceHit?.view.node.displayName).toBe("Alice");
    expect(aliceHit?.etag).toBe('W/"alice-1"');
    expect((await readCachedContentSnapshot("s-1", "snap-1"))?.title).toBe("Alice Snap");

    // Back to local -> still has local entries untouched
    setWebsiteModeForTests(false);
    const localHit = await readCachedNodeView("shared-node");
    expect(localHit?.view.node.displayName).toBe("Local");
    expect((await readCachedContentSnapshot("s-1", "snap-1"))?.title).toBe("Local Snap");
  });

  it("evicts least-recently-used entries at 25 nodeViews and 20 contentSnapshots per partition", async () => {
    const env = installMockIndexedDb();
    setWebsiteModeForTests(true, "alice");

    // Write 25 nodeViews (n-1 .. n-25)
    for (let i = 1; i <= 25; i += 1) {
      await writeCachedNodeView(
        makeNodeView({ node: makeNode({ id: `n-${i}`, sessionId: `s-${i}` }) }),
        `W/"e-${i}"`,
      );
    }

    // Touch n-1 so n-2 becomes the true LRU
    expect((await readCachedNodeView("n-1"))?.etag).toBe('W/"e-1"');

    // Writing 26th nodeView evicts n-2, keeps n-1 and n-3..n-26
    await writeCachedNodeView(
      makeNodeView({ node: makeNode({ id: "n-26", sessionId: "s-26" }) }),
      'W/"e-26"',
    );
    expect(await readCachedNodeView("n-2")).toBeUndefined();
    expect(await readCachedNodeView("n-1")).toBeDefined();
    expect(await readCachedNodeView("n-26")).toBeDefined();
    expect(env.dumpStore().filter((r) => r.kind === "nodeView")).toHaveLength(25);

    // Write 20 contentSnapshots (snap-1 .. snap-20)
    for (let i = 1; i <= 20; i += 1) {
      await writeCachedContentSnapshot(
        "s-snap",
        `snap-${i}`,
        makeContentSnapshot({ id: `snap-${i}`, sessionId: "s-snap", title: `Snap ${i}` }),
      );
    }
    // Touch snap-1 so snap-2 becomes LRU
    expect((await readCachedContentSnapshot("s-snap", "snap-1"))?.title).toBe("Snap 1");

    // Writing 21st contentSnapshot evicts snap-2, keeps snap-1 and snap-3..snap-21
    await writeCachedContentSnapshot(
      "s-snap",
      "snap-21",
      makeContentSnapshot({ id: "snap-21", sessionId: "s-snap", title: "Snap 21" }),
    );
    expect(await readCachedContentSnapshot("s-snap", "snap-2")).toBeUndefined();
    expect((await readCachedContentSnapshot("s-snap", "snap-1"))?.title).toBe("Snap 1");
    expect((await readCachedContentSnapshot("s-snap", "snap-21"))?.title).toBe("Snap 21");
    expect(env.dumpStore().filter((r) => r.kind === "contentSnapshot")).toHaveLength(20);
  });

  it("clears outgoing user partition on WEBSITE_DRAFTS_CLEARED_EVENT even after setWebsiteOwner(undefined) and never calls deleteDatabase", async () => {
    const env = installMockIndexedDb();

    setWebsiteModeForTests(true, "bob");
    await writeCachedNodeView(makeNodeView({ node: makeNode({ id: "b-1", sessionId: "sb-1" }) }));

    setWebsiteOwner("alice");
    await writeCachedNodeView(makeNodeView({ node: makeNode({ id: "a-1", sessionId: "sa-1" }) }));
    await writeCachedContentSnapshot("sa-1", "snap-a", makeContentSnapshot({ id: "snap-a", sessionId: "sa-1" }));

    // Replicate WebsiteSession.tsx order: setWebsiteOwner(undefined) right before clearWebsiteDrafts()
    setWebsiteOwner(undefined);
    clearWebsiteDrafts();

    await vi.waitFor(() => {
      expect(env.dumpStore().filter((r) => r.partition === "user:alice")).toHaveLength(0);
    });
    expect(env.dumpStore().filter((r) => r.partition === "user:bob")).toHaveLength(1);
    expect(env.indexedDB.deleteDatabase).not.toHaveBeenCalled();

    // Direct delete helpers also isolate by session & node without calling deleteDatabase
    setWebsiteOwner("bob");
    await writeCachedNodeView(makeNodeView({ node: makeNode({ id: "b-2", sessionId: "sb-2" }) }));
    await writeCachedContentSnapshot("sb-1", "snap-b1", makeContentSnapshot({ id: "snap-b1", sessionId: "sb-1" }));
    await writeCachedContentSnapshot("sb-2", "snap-b2", makeContentSnapshot({ id: "snap-b2", sessionId: "sb-2" }));

    await deleteCachedSessionEntries("sb-1");
    expect(await readCachedNodeView("b-1")).toBeUndefined();
    expect(await readCachedContentSnapshot("sb-1", "snap-b1")).toBeUndefined();
    expect(await readCachedNodeView("b-2")).toBeDefined();
    expect(await readCachedContentSnapshot("sb-2", "snap-b2")).toBeDefined();

    await deleteCachedNodeViews(["b-2"]);
    expect(await readCachedNodeView("b-2")).toBeUndefined();

    await clearPartitionCache();
    expect(env.dumpStore()).toHaveLength(0);
    expect(env.indexedDB.deleteDatabase).not.toHaveBeenCalled();
  });

  it("degrades silently without throwing when indexedDB is absent, blocked, or throws QuotaExceededError", async () => {
    // 1. indexedDB absent (jsdom default)
    expect(isLocalReadCacheAvailable()).toBe(false);
    await expect(writeCachedNodeView(makeNodeView({ node: makeNode({ id: "n-1" }) }))).resolves.toBeUndefined();
    await expect(readCachedNodeView("n-1")).resolves.toBeUndefined();
    await expect(deleteCachedNodeViews(["n-1"])).resolves.toBeUndefined();
    await expect(deleteCachedSessionEntries("s-1")).resolves.toBeUndefined();
    await expect(writeCachedContentSnapshot("s-1", "snap-1", makeContentSnapshot())).resolves.toBeUndefined();
    await expect(readCachedContentSnapshot("s-1", "snap-1")).resolves.toBeUndefined();
    await expect(clearPartitionCache()).resolves.toBeUndefined();

    // 2. indexedDB.open throws synchronously (e.g. Safari private mode)
    installMockIndexedDb({ openBehavior: "throw" });
    await expect(writeCachedNodeView(makeNodeView({ node: makeNode({ id: "n-2" }) }))).resolves.toBeUndefined();
    await expect(readCachedNodeView("n-2")).resolves.toBeUndefined();

    // 3. indexedDB.open fires onerror / onblocked
    resetLocalReadCacheForTests();
    installMockIndexedDb({ openBehavior: "error" });
    await expect(readCachedNodeView("n-3")).resolves.toBeUndefined();

    resetLocalReadCacheForTests();
    installMockIndexedDb({ openBehavior: "blocked" });
    await expect(clearPartitionCache("local")).resolves.toBeUndefined();

    // 4. db.transaction throws / QuotaExceededError on put
    resetLocalReadCacheForTests();
    installMockIndexedDb({ transactionThrow: new DOMException("Quota exceeded", "QuotaExceededError") });
    await expect(writeCachedNodeView(makeNodeView({ node: makeNode({ id: "n-4" }) }))).resolves.toBeUndefined();
    await expect(readCachedNodeView("n-4")).resolves.toBeUndefined();

    resetLocalReadCacheForTests();
    installMockIndexedDb({ putError: new DOMException("Quota exceeded", "QuotaExceededError") });
    await expect(writeCachedNodeView(makeNodeView({ node: makeNode({ id: "n-5" }) }))).resolves.toBeUndefined();
  });
});
