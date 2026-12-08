import type { ResearchContentView, ResearchNodeView } from "@clew/capture-contracts";
import {
  clearLastWebsitePartitionKey,
  getCachePartitionKey,
  getLastWebsitePartitionKey,
  WEBSITE_DRAFTS_CLEARED_EVENT,
} from "../features/auth/website-session";

const DB_NAME = "clew-read-cache-v1";
const DB_VERSION = 1;
const STORE_NAME = "entries";
const INDEX_BY_PARTITION_KIND_UPDATED_AT = "byPartitionKindUpdatedAt";
const MAX_NODE_VIEWS_PER_PARTITION = 25;
const MAX_CONTENT_SNAPSHOTS_PER_PARTITION = 20;

type CacheEntryKind = "nodeView" | "contentSnapshot";

export interface CachedNodeViewEntry {
  view: ResearchNodeView;
  etag?: string;
}

interface NodeViewRecord {
  partition: string;
  kind: "nodeView";
  id: string;
  sessionId: string;
  updatedAt: number;
  payload: CachedNodeViewEntry;
}

interface ContentSnapshotRecord {
  partition: string;
  kind: "contentSnapshot";
  id: string;
  sessionId: string;
  updatedAt: number;
  payload: {
    snapshot: ResearchContentView;
  };
}

type LocalReadCacheRecord = NodeViewRecord | ContentSnapshotRecord;

let dbPromise: Promise<IDBDatabase | undefined> | undefined;
let openDb: IDBDatabase | undefined;
let dbGeneration = 0;
let lastTimestamp = 0;

function nextMonotonicTimestamp(): number {
  const now = Date.now();
  lastTimestamp = now > lastTimestamp ? now : lastTimestamp + 1;
  return lastTimestamp;
}

function getIndexedDbFactory(): IDBFactory | undefined {
  try {
    if (typeof indexedDB === "undefined" || indexedDB === null) return undefined;
    return indexedDB;
  } catch {
    return undefined;
  }
}

function boundRange(lower: unknown[], upper: unknown[]): IDBKeyRange {
  if (typeof IDBKeyRange !== "undefined" && typeof IDBKeyRange.bound === "function") {
    return IDBKeyRange.bound(lower, upper);
  }
  return {
    lower,
    upper,
    lowerOpen: false,
    upperOpen: false,
    includes: () => false,
  } as unknown as IDBKeyRange;
}

function clearOpenDbReference(target?: IDBDatabase): void {
  if (!target || openDb === target) {
    openDb = undefined;
    dbPromise = undefined;
  }
}

function getDatabase(): Promise<IDBDatabase | undefined> {
  const factory = getIndexedDbFactory();
  if (!factory) return Promise.resolve(undefined);
  if (dbPromise) return dbPromise;

  const generation = dbGeneration;
  let settledAsFailed = false;
  let opening: Promise<IDBDatabase | undefined> | undefined;
  const created = new Promise<IDBDatabase | undefined>((resolve) => {
    const fail = () => {
      settledAsFailed = true;
      if (opening !== undefined && dbPromise === opening) dbPromise = undefined;
      resolve(undefined);
    };

    try {
      const request = factory.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        try {
          const db = request.result;
          const store = db.objectStoreNames.contains(STORE_NAME)
            ? request.transaction!.objectStore(STORE_NAME)
            : db.createObjectStore(STORE_NAME, { keyPath: ["partition", "kind", "id"] });
          if (!store.indexNames.contains(INDEX_BY_PARTITION_KIND_UPDATED_AT)) {
            store.createIndex(INDEX_BY_PARTITION_KIND_UPDATED_AT, ["partition", "kind", "updatedAt"], { unique: false });
          }
        } catch {
          // Degrade silently when IDB schema upgrade fails.
        }
      };
      request.onsuccess = () => {
        const db = request.result;
        if (generation !== dbGeneration) {
          try {
            db.close();
          } catch {
            // Ignore close failures.
          }
          resolve(undefined);
          return;
        }
        openDb = db;
        db.onversionchange = () => {
          try {
            db.close();
          } catch {
            // Ignore close failures.
          }
          clearOpenDbReference(db);
        };
        db.onclose = () => {
          clearOpenDbReference(db);
        };
        resolve(db);
      };
      request.onerror = fail;
      request.onblocked = fail;
    } catch {
      fail();
    }
  });

  opening = created;
  if (!settledAsFailed && generation === dbGeneration) {
    dbPromise = opening;
  }
  return created;
}

function trimLru(store: IDBObjectStore, partition: string, kind: CacheEntryKind, limit: number): void {
  const index = store.index(INDEX_BY_PARTITION_KIND_UPDATED_AT);
  const range = boundRange([partition, kind, 0], [partition, kind, Infinity]);
  const countRequest = index.count(range);
  countRequest.onsuccess = () => {
    let excess = countRequest.result - limit;
    if (excess <= 0) return;
    const cursorRequest = index.openCursor(range, "next");
    cursorRequest.onsuccess = () => {
      const cursor = cursorRequest.result;
      if (!cursor || excess <= 0) return;
      cursor.delete();
      excess -= 1;
      if (excess > 0) cursor.continue();
    };
  };
}

async function readRecord<T extends CacheEntryKind>(
  partition: string,
  kind: T,
  id: string,
): Promise<Extract<LocalReadCacheRecord, { kind: T }> | undefined> {
  const db = await getDatabase();
  if (!db || getCachePartitionKey() !== partition) return undefined;
  return new Promise((resolve) => {
    let result: Extract<LocalReadCacheRecord, { kind: T }> | undefined;
    let settled = false;
    const finish = (value: Extract<LocalReadCacheRecord, { kind: T }> | undefined) => {
      if (settled) return;
      settled = true;
      resolve(getCachePartitionKey() === partition ? value : undefined);
    };

    try {
      const tx = db.transaction(STORE_NAME, "readwrite");
      const store = tx.objectStore(STORE_NAME);
      const req = store.get([partition, kind, id]);
      req.onsuccess = () => {
        const raw = req.result as LocalReadCacheRecord | undefined;
        if (!raw || raw.partition !== partition || raw.kind !== kind || raw.id !== id) return;
        result = raw as Extract<LocalReadCacheRecord, { kind: T }>;
        try {
          const existingUpdatedAt = typeof raw.updatedAt === "number" ? raw.updatedAt : 0;
          const touchedAt = Math.max(nextMonotonicTimestamp(), existingUpdatedAt + 1);
          lastTimestamp = Math.max(lastTimestamp, touchedAt);
          const putReq = store.put({ ...raw, updatedAt: touchedAt });
          putReq.onerror = (event) => {
            event.preventDefault?.();
          };
        } catch {
          // Ignore LRU touch errors so cached read still returns.
        }
      };
      tx.oncomplete = () => finish(result);
      tx.onerror = () => finish(result);
      tx.onabort = () => finish(result);
    } catch {
      clearOpenDbReference(db);
      finish(undefined);
    }
  });
}

async function runWriteTransaction(
  partition: string,
  run: (store: IDBObjectStore) => void,
  allowPartitionChange = false,
): Promise<void> {
  const db = await getDatabase();
  if (!db) return;
  if (!allowPartitionChange && getCachePartitionKey() !== partition) return;
  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    try {
      const tx = db.transaction(STORE_NAME, "readwrite");
      const store = tx.objectStore(STORE_NAME);
      tx.oncomplete = finish;
      tx.onerror = finish;
      tx.onabort = finish;
      run(store);
    } catch {
      clearOpenDbReference(db);
      finish();
    }
  });
}

async function writeRecord(record: LocalReadCacheRecord, limit: number): Promise<void> {
  await runWriteTransaction(record.partition, (store) => {
    store.put(record);
    trimLru(store, record.partition, record.kind, limit);
  });
}

/** Check whether persistent read-only cache is available for the current account partition. */
export function isLocalReadCacheAvailable(): boolean {
  return Boolean(getIndexedDbFactory() && getCachePartitionKey() !== undefined);
}

/** Read a cached ResearchNodeView + optional ETag for the active account partition. */
export async function readCachedNodeView(nodeId: string): Promise<CachedNodeViewEntry | undefined> {
  if (!nodeId) return undefined;
  const partition = getCachePartitionKey();
  if (!partition) return undefined;
  const record = await readRecord(partition, "nodeView", nodeId);
  if (!record || record.payload?.view?.node?.id !== nodeId) return undefined;
  return record.payload.etag !== undefined
    ? { view: record.payload.view, etag: record.payload.etag }
    : { view: record.payload.view };
}

/** Persist a ResearchNodeView + optional ETag into the active account partition with LRU trimming. */
export async function writeCachedNodeView(view: ResearchNodeView, etag?: string): Promise<void> {
  if (!view?.node?.id) return;
  const partition = getCachePartitionKey();
  if (!partition) return;
  const sessionId = view.session?.id ?? view.node.sessionId ?? "";
  await writeRecord(
    {
      partition,
      kind: "nodeView",
      id: view.node.id,
      sessionId,
      updatedAt: nextMonotonicTimestamp(),
      payload: etag !== undefined ? { view, etag } : { view },
    },
    MAX_NODE_VIEWS_PER_PARTITION,
  );
}

/** Delete cached node views by nodeId in the active account partition. */
export async function deleteCachedNodeViews(nodeIds: readonly string[]): Promise<void> {
  const ids = nodeIds.filter(Boolean);
  if (ids.length === 0) return;
  const partition = getCachePartitionKey();
  if (!partition) return;
  await runWriteTransaction(partition, (store) => {
    for (const id of ids) {
      store.delete([partition, "nodeView", id]);
    }
  });
}

/** Delete all cached node views and content snapshots belonging to a session in the active partition. */
export async function deleteCachedSessionEntries(sessionId: string): Promise<void> {
  if (!sessionId) return;
  const partition = getCachePartitionKey();
  if (!partition) return;
  await runWriteTransaction(partition, (store) => {
    const range = boundRange([partition], [partition, "\uffff", "\uffff"]);
    const cursorRequest = store.openCursor(range);
    cursorRequest.onsuccess = () => {
      const cursor = cursorRequest.result;
      if (!cursor) return;
      const record = cursor.value as Partial<LocalReadCacheRecord> | undefined;
      if (record?.sessionId === sessionId) {
        cursor.delete();
      }
      cursor.continue();
    };
  });
}

/** Read an immutable cached ResearchContentView scoped by `(sessionId, snapshotId)` in the active partition. */
export async function readCachedContentSnapshot(
  sessionId: string,
  snapshotId: string,
): Promise<ResearchContentView | undefined> {
  if (!sessionId || !snapshotId) return undefined;
  const partition = getCachePartitionKey();
  if (!partition) return undefined;
  const record = await readRecord(partition, "contentSnapshot", `${sessionId}:${snapshotId}`);
  if (!record || record.sessionId !== sessionId || record.payload?.snapshot?.id !== snapshotId) {
    return undefined;
  }
  return record.payload.snapshot;
}

/** Persist an immutable ResearchContentView scoped by `(sessionId, snapshotId)` with LRU trimming. */
export async function writeCachedContentSnapshot(
  sessionId: string,
  snapshotId: string,
  snapshot: ResearchContentView,
): Promise<void> {
  if (!sessionId || !snapshotId || !snapshot?.id) return;
  const partition = getCachePartitionKey();
  if (!partition) return;
  await writeRecord(
    {
      partition,
      kind: "contentSnapshot",
      id: `${sessionId}:${snapshotId}`,
      sessionId,
      updatedAt: nextMonotonicTimestamp(),
      payload: { snapshot },
    },
    MAX_CONTENT_SNAPSHOTS_PER_PARTITION,
  );
}

/** Delete a single cached ResearchContentView scoped by `(sessionId, snapshotId)` in the active partition. */
export async function deleteCachedContentSnapshot(sessionId: string, snapshotId: string): Promise<void> {
  if (!sessionId || !snapshotId) return;
  const partition = getCachePartitionKey();
  if (!partition) return;
  await runWriteTransaction(partition, (store) => {
    store.delete([partition, "contentSnapshot", `${sessionId}:${snapshotId}`]);
  });
}

/** Delete all cached entries for a partition via IDBKeyRange transaction without deleting the database. */
export async function clearPartitionCache(partition?: string): Promise<void> {
  const target = partition ?? getCachePartitionKey();
  if (!target) return;
  await runWriteTransaction(
    target,
    (store) => {
      store.delete(boundRange([target], [target, "\uffff", "\uffff"]));
    },
    partition !== undefined,
  );
}

/** Reset cached DB handle/promise for unit tests without ever calling deleteDatabase(). */
export function resetLocalReadCacheForTests(): void {
  dbGeneration += 1;
  const current = openDb;
  openDb = undefined;
  dbPromise = undefined;
  lastTimestamp = 0;
  if (current) {
    try {
      current.close();
    } catch {
      // Ignore close failures.
    }
  }
}

if (typeof window !== "undefined") {
  window.addEventListener(WEBSITE_DRAFTS_CLEARED_EVENT, (event: Event) => {
    const detail = (event as CustomEvent<{ previousOwnerId?: string }>).detail;
    const explicitPrev = typeof detail?.previousOwnerId === "string" && detail.previousOwnerId.trim()
      ? `user:${detail.previousOwnerId.trim()}`
      : undefined;
    const current = getCachePartitionKey();
    const last = getLastWebsitePartitionKey();
    clearLastWebsitePartitionKey();
    const targets = new Set<string>();
    if (explicitPrev) {
      targets.add(explicitPrev);
      // 显式换号清理时仅清理被替换/退出的旧账号分区，不误清刚切入的新账号或本地分区。
      if (last && last !== current) targets.add(last);
    } else {
      if (current) targets.add(current);
      if (last && last !== current) targets.add(last);
    }
    for (const partition of targets) {
      void clearPartitionCache(partition);
    }
  });
}
