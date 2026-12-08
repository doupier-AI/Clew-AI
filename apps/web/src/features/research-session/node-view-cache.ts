import type { ResearchNodeView, ResearchSessionNodeTreeItem } from "@clew/capture-contracts";
import type { ConditionalResearchNodeViewResult } from "../../api/client";
import {
  clearPartitionCache,
  deleteCachedNodeViews,
  deleteCachedSessionEntries,
  writeCachedNodeView,
} from "../../api/local-read-cache";
import { WEBSITE_DRAFTS_CLEARED_EVENT } from "../auth/website-session";
import { SESSIONS_CHANGED_EVENT, type SessionsChangedDetail } from "../navigation/session-events";

interface CachedNodeEntry {
  view: ResearchNodeView;
  etag?: string;
  updatedAt: number;
}

export interface NodeViewCacheApi {
  getResearchNodeView?: (nodeId: string) => Promise<ResearchNodeView>;
  getResearchNodeViewConditional?: (
    nodeId: string,
    ifNoneMatch?: string,
    signal?: AbortSignal,
  ) => Promise<ConditionalResearchNodeViewResult>;
  getResearchSessionNodeTree?: (sessionId: string) => Promise<ResearchSessionNodeTreeItem[]>;
}

export type PrefetchPriority = "high" | "low";

export interface PrefetchNodeOptions {
  priority?: PrefetchPriority;
}

export interface NodeSessionMapping {
  sessionId: string;
  documentId?: string;
}

interface CachedTreeEntry {
  items: ResearchSessionNodeTreeItem[];
  updatedAt: number;
}

interface InFlightNodeEntry {
  nodeId: string;
  promise: Promise<ResearchNodeView>;
  controller?: AbortController;
  promoted: boolean;
  isPrefetch: boolean;
}

interface QueuedPrefetchItem {
  nodeId: string;
  priority: PrefetchPriority;
  promise: Promise<ResearchNodeView | undefined>;
  resolve: (value: ResearchNodeView | undefined) => void;
}

interface NodeCacheBucket {
  views: Map<string, CachedNodeEntry>;
  inFlight: Map<string, InFlightNodeEntry>;
  prefetchQueue: QueuedPrefetchItem[];
  activePrefetch: InFlightNodeEntry | null;
  trees: Map<string, CachedTreeEntry>;
  inFlightTrees: Map<string, Promise<ResearchSessionNodeTreeItem[]>>;
  scrollPositions: Map<string, number>;
  nodeToSessionIndex: Map<string, NodeSessionMapping>;
  sessionDocumentIndex: Map<string, string>;
}

const MAX_CACHED_VIEWS = 48;
const MAX_CACHED_TREES = 24;
const MAX_SCROLL_ENTRIES = 96;
const MAX_INDEX_ENTRIES = 512;
const PREFETCH_FRESH_MS = 12_000;

/**
 * 按 API 客户端实例隔离的会话级内存 SWR 缓存。
 * 生产环境共用单例 API 客户端实现零骨架切卡与预取；测试环境每个用例自带独立 mock API，天然零串扰。
 */
let buckets = new WeakMap<object, NodeCacheBucket>();
const trackedApis = new Set<WeakRef<object>>();
const activePrefetchBuckets = new Set<NodeCacheBucket>();
let cacheGeneration = 0;
const sessionInvalidationListeners = new Set<(api: object, sessionId: string) => void>();

function cancelUnpromotedBucketPrefetches(bucket: NodeCacheBucket): void {
  for (const item of bucket.prefetchQueue) {
    item.resolve(undefined);
  }
  bucket.prefetchQueue = [];
  const active = bucket.activePrefetch;
  if (active && !active.promoted) {
    active.controller?.abort();
    if (bucket.inFlight.get(active.nodeId) === active) {
      bucket.inFlight.delete(active.nodeId);
    }
    bucket.activePrefetch = null;
  }
}

export function clearNodeViewCache(): void {
  cacheGeneration += 1;
  for (const bucket of activePrefetchBuckets) {
    cancelUnpromotedBucketPrefetches(bucket);
  }
  activePrefetchBuckets.clear();
  trackedApis.clear();
  buckets = new WeakMap<object, NodeCacheBucket>();
  void clearPartitionCache();
}

const SESSION_LIFECYCLE_INVALIDATION_KINDS = new Set<NonNullable<SessionsChangedDetail["kind"]>>([
  "archived",
  "unarchived",
  "trashed",
  "restored",
  "deleted",
]);

function handleSessionsChangedInvalidation(event: Event): void {
  const detail = (event as CustomEvent<SessionsChangedDetail | undefined>).detail;
  if (!detail?.kind || !SESSION_LIFECYCLE_INVALIDATION_KINDS.has(detail.kind)) return;
  const sessionIds = detail.sessionIds?.filter(Boolean) ?? [];
  if (sessionIds.length === 0) return;
  for (const sessionId of sessionIds) {
    let invalidatedAnyBucket = false;
    for (const ref of [...trackedApis]) {
      const api = ref.deref();
      if (!api) {
        trackedApis.delete(ref);
        continue;
      }
      invalidateCachedSessionNodes(api, sessionId);
      invalidatedAnyBucket = true;
    }
    if (!invalidatedAnyBucket) {
      void deleteCachedSessionEntries(sessionId);
    }
  }
}

if (typeof window !== "undefined") {
  window.addEventListener(WEBSITE_DRAFTS_CLEARED_EVENT, clearNodeViewCache);
  window.addEventListener(SESSIONS_CHANGED_EVENT, handleSessionsChangedInvalidation);
}

/**
 * 注册会话级缓存联动失效监听器（如文档 SWR 缓存随会话失效同步清理），避免模块间循环依赖。
 */
export function registerSessionCacheInvalidationListener(
  listener: (api: object, sessionId: string) => void,
): () => void {
  sessionInvalidationListeners.add(listener);
  return () => {
    sessionInvalidationListeners.delete(listener);
  };
}

function notifySessionCacheInvalidated(api: object, sessionId: string): void {
  for (const listener of sessionInvalidationListeners) {
    try {
      listener(api, sessionId);
    } catch {
      // 隔离单个监听器异常
    }
  }
}

function bucketFor(api: object): NodeCacheBucket {
  let bucket = buckets.get(api);
  if (!bucket) {
    bucket = {
      views: new Map(),
      inFlight: new Map(),
      prefetchQueue: [],
      activePrefetch: null,
      trees: new Map(),
      inFlightTrees: new Map(),
      scrollPositions: new Map(),
      nodeToSessionIndex: new Map(),
      sessionDocumentIndex: new Map(),
    };
    buckets.set(api, bucket);
    trackedApis.add(new WeakRef(api));
  }
  return bucket;
}

function setLru<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > limit) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export function registerNodeSessionMapping(
  api: object,
  nodeId: string,
  mapping: NodeSessionMapping,
): void {
  if (!nodeId || !mapping.sessionId) return;
  const bucket = bucketFor(api);
  const resolvedDocumentId =
    mapping.documentId ??
    bucket.sessionDocumentIndex.get(mapping.sessionId) ??
    (bucket.nodeToSessionIndex.get(nodeId)?.sessionId === mapping.sessionId
      ? bucket.nodeToSessionIndex.get(nodeId)?.documentId
      : undefined);
  if (resolvedDocumentId) {
    setLru(bucket.sessionDocumentIndex, mapping.sessionId, resolvedDocumentId, MAX_INDEX_ENTRIES);
  }
  setLru(
    bucket.nodeToSessionIndex,
    nodeId,
    resolvedDocumentId ? { sessionId: mapping.sessionId, documentId: resolvedDocumentId } : { sessionId: mapping.sessionId },
    MAX_INDEX_ENTRIES,
  );
}

export function lookupNodeSessionMapping(api: object, nodeId: string): NodeSessionMapping | undefined {
  if (!nodeId) return undefined;
  const bucket = buckets.get(api);
  if (!bucket) return undefined;
  const existing = bucket.nodeToSessionIndex.get(nodeId);
  if (!existing) return undefined;
  const documentId = existing.documentId ?? bucket.sessionDocumentIndex.get(existing.sessionId);
  return documentId ? { sessionId: existing.sessionId, documentId } : { sessionId: existing.sessionId };
}

export function getCachedNodeView(api: object, nodeId: string): ResearchNodeView | undefined {
  if (!nodeId) return undefined;
  const bucket = buckets.get(api);
  const entry = bucket?.views.get(nodeId);
  if (!entry) return undefined;
  // Touch LRU
  bucket!.views.delete(nodeId);
  bucket!.views.set(nodeId, entry);
  return entry.view;
}

export function peekCachedNodeView(api: object, nodeId: string): ResearchNodeView | undefined {
  if (!nodeId) return undefined;
  return buckets.get(api)?.views.get(nodeId)?.view;
}

export function getCachedNodeEtag(api: object, nodeId: string): string | undefined {
  if (!nodeId) return undefined;
  return buckets.get(api)?.views.get(nodeId)?.etag;
}

export function invalidateCachedNodeEtag(api: object, nodeId: string): void {
  if (!nodeId) return;
  const entry = buckets.get(api)?.views.get(nodeId);
  if (entry) entry.etag = undefined;
}

export function setCachedNodeView(
  api: object,
  view: ResearchNodeView,
  etag?: string,
  options?: { persist?: boolean },
): void {
  if (!view?.node?.id) return;
  const bucket = bucketFor(api);
  const existing = bucket.views.get(view.node.id);
  // Preserve ETag when syncing the exact same view reference without passing etag (e.g. useResearchNode effect);
  // clear stale ETag whenever a new/mutated view object reference is committed.
  const resolvedEtag = etag !== undefined
    ? etag
    : existing?.view === view
      ? existing.etag
      : undefined;
  setLru(bucket.views, view.node.id, { view, etag: resolvedEtag, updatedAt: Date.now() }, MAX_CACHED_VIEWS);
  if (options?.persist !== false) {
    void writeCachedNodeView(view, resolvedEtag);
  }
  const sessionId = view.session?.id ?? view.node.sessionId;
  if (!sessionId) return;
  const mapping: NodeSessionMapping = view.session?.documentId
    ? { sessionId, documentId: view.session.documentId }
    : { sessionId };
  registerNodeSessionMapping(api, sessionId, mapping);
  registerNodeSessionMapping(api, view.node.id, mapping);
  for (const child of view.childNodes ?? []) {
    registerNodeSessionMapping(api, child.id, mapping);
  }
}

export function invalidateCachedNodeView(api: object, nodeId: string): void {
  if (!nodeId) return;
  cancelPrefetch(api, nodeId);
  const bucket = buckets.get(api);
  if (bucket) {
    bucket.views.delete(nodeId);
    bucket.inFlight.delete(nodeId);
    bucket.nodeToSessionIndex.delete(nodeId);
  }
  void deleteCachedNodeViews([nodeId]);
}

export function invalidateCachedNodeViews(api: object, nodeIds: readonly string[]): void {
  const ids = nodeIds.filter(Boolean);
  if (ids.length === 0) return;
  for (const nodeId of ids) {
    cancelPrefetch(api, nodeId);
  }
  const bucket = buckets.get(api);
  if (bucket) {
    for (const nodeId of ids) {
      bucket.views.delete(nodeId);
      bucket.inFlight.delete(nodeId);
      bucket.nodeToSessionIndex.delete(nodeId);
    }
  }
  void deleteCachedNodeViews(ids);
}

export function invalidateCachedSessionNodes(api: object, sessionId: string): void {
  if (!sessionId) return;
  const bucket = buckets.get(api);
  if (bucket) {
    bucket.trees.delete(sessionId);
    bucket.inFlightTrees.delete(sessionId);
    const matchesSession = (nodeId: string): boolean => {
      if (nodeId === sessionId) return true;
      const viewEntry = bucket.views.get(nodeId);
      if (viewEntry?.view.session.id === sessionId) return true;
      return lookupNodeSessionMapping(api, nodeId)?.sessionId === sessionId;
    };
    const toCancel: string[] = [];
    for (const item of bucket.prefetchQueue) {
      if (matchesSession(item.nodeId)) toCancel.push(item.nodeId);
    }
    if (bucket.activePrefetch && matchesSession(bucket.activePrefetch.nodeId)) {
      toCancel.push(bucket.activePrefetch.nodeId);
    }
    for (const id of toCancel) {
      cancelPrefetch(api, id);
    }
    for (const [id, entry] of bucket.views) {
      if (entry.view.session.id === sessionId) {
        bucket.views.delete(id);
      }
    }
    for (const [id, mapping] of bucket.nodeToSessionIndex) {
      if (id === sessionId || mapping.sessionId === sessionId) {
        bucket.nodeToSessionIndex.delete(id);
      }
    }
    bucket.sessionDocumentIndex.delete(sessionId);
  }
  notifySessionCacheInvalidated(api, sessionId);
  void deleteCachedSessionEntries(sessionId);
}

export function clearApiNodeCache(api: object): void {
  const bucket = buckets.get(api);
  if (bucket) {
    cancelUnpromotedBucketPrefetches(bucket);
    activePrefetchBuckets.delete(bucket);
  }
  buckets.delete(api);
}

function createAbortError(): Error {
  if (typeof DOMException !== "undefined") {
    return new DOMException("The operation was aborted.", "AbortError");
  }
  const err = new Error("The operation was aborted.");
  err.name = "AbortError";
  return err;
}

function fetchNodeViewFromServer(
  api: NodeViewCacheApi,
  nodeId: string,
  options: { sendIfNoneMatch?: boolean; signal?: AbortSignal } = {},
): Promise<ResearchNodeView> {
  const generation = cacheGeneration;
  if (typeof api.getResearchNodeViewConditional !== "function") {
    if (typeof api.getResearchNodeView !== "function") {
      return Promise.reject(new Error("getResearchNodeView is unavailable"));
    }
    return api.getResearchNodeView(nodeId).then((view) => {
      if (options.signal?.aborted) {
        throw createAbortError();
      }
      if (generation === cacheGeneration) setCachedNodeView(api, view);
      return view;
    });
  }

  const knownEtag = options.sendIfNoneMatch === false ? undefined : getCachedNodeEtag(api, nodeId);
  const conditionalPromise = options.signal
    ? api.getResearchNodeViewConditional(nodeId, knownEtag, options.signal)
    : api.getResearchNodeViewConditional(nodeId, knownEtag);
  return conditionalPromise.then((result) => {
    if (options.signal?.aborted) {
      throw createAbortError();
    }
    if (result.status === 304) {
      const currentEntry = buckets.get(api)?.views.get(nodeId);
      const canReuseCached =
        generation === cacheGeneration
        && currentEntry !== undefined
        && knownEtag !== undefined
        && currentEntry.etag === knownEtag;
      if (canReuseCached) {
        const cached = getCachedNodeView(api, nodeId);
        if (cached) {
          setCachedNodeView(api, cached, result.etag ?? knownEtag);
          return cached;
        }
      }
      if (typeof api.getResearchNodeView === "function") {
        return api.getResearchNodeView(nodeId).then((view) => {
          if (options.signal?.aborted) {
            throw createAbortError();
          }
          if (generation === cacheGeneration) setCachedNodeView(api, view);
          return view;
        });
      }
      const fallbackPromise = options.signal
        ? api.getResearchNodeViewConditional!(nodeId, undefined, options.signal)
        : api.getResearchNodeViewConditional!(nodeId, undefined);
      return fallbackPromise.then((fallback) => {
        if (options.signal?.aborted) {
          throw createAbortError();
        }
        if (fallback.status !== 200) {
          throw new Error(`Unexpected 304 without cached node view for ${nodeId}`);
        }
        if (generation === cacheGeneration) setCachedNodeView(api, fallback.view, fallback.etag);
        return fallback.view;
      });
    }
    if (generation === cacheGeneration) {
      setCachedNodeView(api, result.view, result.etag);
    }
    return result.view;
  });
}

function drainPrefetchQueue(api: NodeViewCacheApi, bucket: NodeCacheBucket): void {
  const generation = cacheGeneration;
  while (!bucket.activePrefetch && bucket.prefetchQueue.length > 0) {
    if (generation !== cacheGeneration || buckets.get(api) !== bucket) {
      activePrefetchBuckets.delete(bucket);
      return;
    }
    const next = bucket.prefetchQueue.shift()!;
    const existing = bucket.views.get(next.nodeId);
    if (existing && Date.now() - existing.updatedAt < PREFETCH_FRESH_MS) {
      next.resolve(existing.view);
      continue;
    }
    const pending = bucket.inFlight.get(next.nodeId);
    if (pending) {
      void pending.promise.then(next.resolve, () => next.resolve(undefined));
      continue;
    }

    const controller = new AbortController();
    let requestPromise: Promise<ResearchNodeView>;
    try {
      requestPromise = fetchNodeViewFromServer(api, next.nodeId, { signal: controller.signal });
    } catch (error) {
      requestPromise = Promise.reject(error);
    }
    const entry: InFlightNodeEntry = {
      nodeId: next.nodeId,
      promise: requestPromise,
      controller,
      promoted: false,
      isPrefetch: true,
    };
    bucket.inFlight.set(next.nodeId, entry);
    bucket.activePrefetch = entry;
    activePrefetchBuckets.add(bucket);

    const resolveOnAbort = () => {
      next.resolve(undefined);
    };
    controller.signal.addEventListener("abort", resolveOnAbort, { once: true });

    const cleanup = () => {
      controller.signal.removeEventListener("abort", resolveOnAbort);
      if (bucket.inFlight.get(next.nodeId) === entry) {
        bucket.inFlight.delete(next.nodeId);
      }
      if (bucket.activePrefetch === entry) {
        bucket.activePrefetch = null;
        if (bucket.prefetchQueue.length === 0) {
          activePrefetchBuckets.delete(bucket);
        }
        if (generation === cacheGeneration && buckets.get(api) === bucket) {
          drainPrefetchQueue(api, bucket);
        }
      }
    };

    void requestPromise.then(
      (view) => {
        cleanup();
        next.resolve(controller.signal.aborted ? undefined : view);
      },
      () => {
        cleanup();
        next.resolve(undefined);
      },
    );
    break;
  }

  if (!bucket.activePrefetch && bucket.prefetchQueue.length === 0) {
    activePrefetchBuckets.delete(bucket);
  }
}

function startDeduplicatedNodeFetch(api: NodeViewCacheApi, nodeId: string): Promise<ResearchNodeView> {
  const bucket = bucketFor(api);
  const pending = bucket.inFlight.get(nodeId);
  if (pending) {
    pending.promoted = true;
    return pending.promise;
  }

  const queuedIndex = bucket.prefetchQueue.findIndex((item) => item.nodeId === nodeId);
  const queuedItem = queuedIndex !== -1 ? bucket.prefetchQueue.splice(queuedIndex, 1)[0] : undefined;
  if (!bucket.activePrefetch && bucket.prefetchQueue.length === 0) {
    activePrefetchBuckets.delete(bucket);
  }

  const request = fetchNodeViewFromServer(api, nodeId);
  const entry: InFlightNodeEntry = {
    nodeId,
    promise: request,
    promoted: true,
    isPrefetch: false,
  };
  bucket.inFlight.set(nodeId, entry);
  const cleanup = () => {
    if (bucket.inFlight.get(nodeId) === entry) {
      bucket.inFlight.delete(nodeId);
    }
  };
  void request.then(cleanup, cleanup);
  if (queuedItem) {
    void request.then(queuedItem.resolve, () => queuedItem.resolve(undefined));
  }
  return request;
}

export function fetchNodeViewFresh(
  api: NodeViewCacheApi,
  nodeId: string,
  options: { sendIfNoneMatch?: boolean } = {},
): Promise<ResearchNodeView> {
  return fetchNodeViewFromServer(api, nodeId, options);
}

export function prefetchNodeView(
  api: NodeViewCacheApi,
  nodeId: string,
  options: PrefetchNodeOptions = {},
): Promise<ResearchNodeView | undefined> {
  if (!nodeId || (typeof api.getResearchNodeView !== "function" && typeof api.getResearchNodeViewConditional !== "function")) {
    return Promise.resolve(undefined);
  }
  const priority: PrefetchPriority = options.priority ?? "high";
  const bucket = bucketFor(api);
  const existing = bucket.views.get(nodeId);
  if (existing && Date.now() - existing.updatedAt < PREFETCH_FRESH_MS) {
    return Promise.resolve(existing.view);
  }
  const pending = bucket.inFlight.get(nodeId);
  if (pending) {
    return pending.promise.catch(() => undefined);
  }

  const existingIndex = bucket.prefetchQueue.findIndex((item) => item.nodeId === nodeId);
  if (existingIndex !== -1) {
    const existingItem = bucket.prefetchQueue[existingIndex]!;
    if (priority === "low") {
      return existingItem.promise;
    }
    const nextQueue: QueuedPrefetchItem[] = [existingItem];
    existingItem.priority = "high";
    for (let i = 0; i < bucket.prefetchQueue.length; i += 1) {
      if (i === existingIndex) continue;
      const other = bucket.prefetchQueue[i]!;
      if (other.priority === "high") {
        other.resolve(undefined);
      } else {
        nextQueue.push(other);
      }
    }
    bucket.prefetchQueue = nextQueue;
    activePrefetchBuckets.add(bucket);
    drainPrefetchQueue(api, bucket);
    return existingItem.promise;
  }

  if (priority === "high" && bucket.prefetchQueue.length > 0) {
    const remaining: QueuedPrefetchItem[] = [];
    for (const other of bucket.prefetchQueue) {
      if (other.priority === "high") {
        other.resolve(undefined);
      } else {
        remaining.push(other);
      }
    }
    bucket.prefetchQueue = remaining;
  }

  let resolvePromise!: (value: ResearchNodeView | undefined) => void;
  const promise = new Promise<ResearchNodeView | undefined>((resolve) => {
    resolvePromise = resolve;
  });
  const item: QueuedPrefetchItem = {
    nodeId,
    priority,
    promise,
    resolve: resolvePromise,
  };
  if (priority === "high") {
    bucket.prefetchQueue.unshift(item);
  } else {
    bucket.prefetchQueue.push(item);
  }
  activePrefetchBuckets.add(bucket);
  drainPrefetchQueue(api, bucket);
  return promise;
}

export function cancelPrefetch(api: object, nodeId: string): void {
  if (!nodeId) return;
  const bucket = buckets.get(api);
  if (!bucket) return;

  const queuedIndex = bucket.prefetchQueue.findIndex((item) => item.nodeId === nodeId);
  if (queuedIndex !== -1) {
    const [removed] = bucket.prefetchQueue.splice(queuedIndex, 1);
    removed!.resolve(undefined);
  }

  const entry = bucket.inFlight.get(nodeId);
  if (entry && entry.isPrefetch && !entry.promoted) {
    entry.controller?.abort();
    if (bucket.inFlight.get(nodeId) === entry) {
      bucket.inFlight.delete(nodeId);
    }
    if (bucket.activePrefetch === entry) {
      bucket.activePrefetch = null;
      drainPrefetchQueue(api, bucket);
    }
  }

  if (!bucket.activePrefetch && bucket.prefetchQueue.length === 0) {
    activePrefetchBuckets.delete(bucket);
  }
}

export function fetchNodeViewDeduplicated(
  api: NodeViewCacheApi,
  nodeId: string,
): Promise<ResearchNodeView> {
  return startDeduplicatedNodeFetch(api, nodeId);
}

export function getCachedSessionNodeTree(api: object, sessionId: string): ResearchSessionNodeTreeItem[] | undefined {
  if (!sessionId) return undefined;
  return buckets.get(api)?.trees.get(sessionId)?.items;
}

export function setCachedSessionNodeTree(api: object, sessionId: string, items: ResearchSessionNodeTreeItem[]): void {
  if (!sessionId) return;
  const bucket = bucketFor(api);
  setLru(bucket.trees, sessionId, { items, updatedAt: Date.now() }, MAX_CACHED_TREES);
  registerNodeSessionMapping(api, sessionId, { sessionId });
  for (const item of items) {
    registerNodeSessionMapping(api, item.node.id, { sessionId: item.node.sessionId || sessionId });
  }
}

export function prefetchSessionNodeTree(
  api: { getResearchSessionNodeTree?: (sessionId: string) => Promise<ResearchSessionNodeTreeItem[]> },
  sessionId: string,
): Promise<ResearchSessionNodeTreeItem[] | undefined> {
  if (!sessionId || typeof api.getResearchSessionNodeTree !== "function") {
    return Promise.resolve(undefined);
  }
  const bucket = bucketFor(api);
  const existing = bucket.trees.get(sessionId);
  if (existing && Date.now() - existing.updatedAt < PREFETCH_FRESH_MS) {
    return Promise.resolve(existing.items);
  }
  const pending = bucket.inFlightTrees.get(sessionId);
  if (pending) {
    return pending.catch(() => undefined);
  }
  const generation = cacheGeneration;
  const request = api.getResearchSessionNodeTree(sessionId).then((result) => {
    const items = Array.isArray(result) ? result : [];
    if (
      generation === cacheGeneration
      && buckets.get(api) === bucket
      && bucket.inFlightTrees.get(sessionId) === request
    ) {
      setCachedSessionNodeTree(api, sessionId, items);
    }
    return items;
  });
  bucket.inFlightTrees.set(sessionId, request);
  const cleanup = () => {
    if (bucket.inFlightTrees.get(sessionId) === request) {
      bucket.inFlightTrees.delete(sessionId);
    }
  };
  void request.then(cleanup, cleanup);
  return request.catch(() => undefined);
}

export function getSavedNodeScrollTop(api: object, nodeId: string): number | undefined {
  if (!nodeId) return undefined;
  return buckets.get(api)?.scrollPositions.get(nodeId);
}

export function saveNodeScrollTop(api: object, nodeId: string, scrollTop: number): void {
  if (!nodeId || !Number.isFinite(scrollTop)) return;
  const bucket = bucketFor(api);
  setLru(bucket.scrollPositions, nodeId, Math.max(0, scrollTop), MAX_SCROLL_ENTRIES);
}
