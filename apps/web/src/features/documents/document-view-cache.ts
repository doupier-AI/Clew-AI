import type { ResearchDocumentView } from "@clew/capture-contracts";
import { isRadialTransitionActive, onRadialTransitionIdle } from "../../app/radial-view-transition";
import { WEBSITE_DRAFTS_CLEARED_EVENT } from "../auth/website-session";
import {
  registerNodeSessionMapping,
  registerSessionCacheInvalidationListener,
} from "../research-session/node-view-cache";

interface CachedDocumentEntry {
  view: ResearchDocumentView;
  updatedAt: number;
}

interface DocumentCacheBucket {
  views: Map<string, CachedDocumentEntry>;
  inFlight: Map<string, Promise<ResearchDocumentView>>;
  versions: Map<string, number>;
  deferredPrefetches: Set<string>;
}

const MAX_CACHED_DOCUMENTS = 24;
const PREFETCH_FRESH_MS = 12_000;

/**
 * 按 API 客户端实例隔离的文档级内存 SWR 缓存。
 * 生产环境共用单例 API 客户端实现零骨架复访与预取；测试环境每个用例自带独立 mock API，天然零串扰。
 */
let buckets = new WeakMap<object, DocumentCacheBucket>();
let cacheGeneration = 0;

export function clearDocumentViewCache(): void {
  cacheGeneration += 1;
  buckets = new WeakMap<object, DocumentCacheBucket>();
}

if (typeof window !== "undefined") {
  window.addEventListener(WEBSITE_DRAFTS_CLEARED_EVENT, clearDocumentViewCache);
}

function bucketFor(api: object): DocumentCacheBucket {
  let bucket = buckets.get(api);
  if (!bucket) {
    bucket = {
      views: new Map(),
      inFlight: new Map(),
      versions: new Map(),
      deferredPrefetches: new Set(),
    };
    buckets.set(api, bucket);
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

/** 判断文档是否存在任一活跃后台任务（导入、翻译、弱标记、任一解释进行中）。 */
export function hasActiveDocumentTasks(view: ResearchDocumentView | undefined): boolean {
  if (!view) return false;
  if (hasPendingDocumentStatus(view)) return true;
  return Boolean(
    view.explanations?.some((entry) => entry.status === "queued" || entry.status === "running"),
  );
}

/** 判断文档主状态是否仍在轮询期（导入、翻译或弱标记进行中）。 */
export function hasPendingDocumentStatus(view: ResearchDocumentView | undefined): boolean {
  if (!view) return false;
  const importPending =
    view.document.status === "importing" &&
    view.importTask?.status !== "failed" &&
    view.importTask?.status !== "cancelled";
  return (
    importPending ||
    view.translationTask?.status === "queued" ||
    view.translationTask?.status === "running" ||
    view.markerTask?.status === "queued" ||
    view.markerTask?.status === "running"
  );
}

export function getCachedDocumentView(api: object, documentId: string): ResearchDocumentView | undefined {
  if (!documentId) return undefined;
  const bucket = buckets.get(api);
  const entry = bucket?.views.get(documentId);
  if (!entry) return undefined;
  // Touch LRU
  bucket!.views.delete(documentId);
  bucket!.views.set(documentId, entry);
  return entry.view;
}

export function setCachedDocumentView(api: object, view: ResearchDocumentView): void {
  if (!view.document?.id) return;
  const bucket = bucketFor(api);
  bucket.versions.set(view.document.id, (bucket.versions.get(view.document.id) ?? 0) + 1);
  setLru(bucket.views, view.document.id, { view, updatedAt: Date.now() }, MAX_CACHED_DOCUMENTS);
  const mapping = { sessionId: view.document.sessionId, documentId: view.document.id };
  registerNodeSessionMapping(api, view.document.sessionId, mapping);
  registerNodeSessionMapping(api, view.document.rootNodeId, mapping);
  for (const explanation of view.explanations ?? []) {
    if (explanation.conceptNodeId) {
      registerNodeSessionMapping(api, explanation.conceptNodeId, mapping);
    }
  }
}

export function invalidateCachedDocumentView(api: object, documentId: string): void {
  if (!documentId) return;
  const bucket = buckets.get(api);
  if (!bucket) return;
  bucket.versions.set(documentId, (bucket.versions.get(documentId) ?? 0) + 1);
  bucket.views.delete(documentId);
  bucket.inFlight.delete(documentId);
}

export function invalidateCachedDocumentsForSession(api: object, sessionId: string): void {
  if (!sessionId) return;
  const bucket = buckets.get(api);
  if (!bucket) return;
  const matchingDocIds: string[] = [];
  for (const [docId, entry] of bucket.views) {
    if (entry.view.document.sessionId === sessionId) {
      matchingDocIds.push(docId);
    }
  }
  for (const docId of matchingDocIds) {
    invalidateCachedDocumentView(api, docId);
  }
}

export function clearApiDocumentCache(api: object): void {
  buckets.delete(api);
}

function startDeduplicatedDocumentRequest(
  api: { getDocumentSession: (documentId: string) => Promise<ResearchDocumentView> },
  bucket: DocumentCacheBucket,
  documentId: string,
): Promise<ResearchDocumentView> {
  const pending = bucket.inFlight.get(documentId);
  if (pending) return pending;

  const generation = cacheGeneration;
  const requestVersion = bucket.versions.get(documentId) ?? 0;
  const request = api.getDocumentSession(documentId).then((view) => {
    if (generation === cacheGeneration && (bucket.versions.get(documentId) ?? 0) === requestVersion) {
      setCachedDocumentView(api, view);
    }
    return view;
  });
  bucket.inFlight.set(documentId, request);
  const cleanup = () => {
    if (bucket.inFlight.get(documentId) === request) {
      bucket.inFlight.delete(documentId);
    }
  };
  void request.then(cleanup, cleanup);
  return request;
}

export function prefetchDocumentView(
  api: { getDocumentSession?: (documentId: string) => Promise<ResearchDocumentView> },
  documentId: string,
): Promise<ResearchDocumentView | undefined> {
  if (!documentId || typeof api.getDocumentSession !== "function") {
    return Promise.resolve(undefined);
  }
  const bucket = bucketFor(api);
  const existing = bucket.views.get(documentId);
  const activeTasks = hasActiveDocumentTasks(existing?.view);
  if (existing && !activeTasks && Date.now() - existing.updatedAt < PREFETCH_FRESH_MS) {
    return Promise.resolve(existing.view);
  }
  if (existing && isRadialTransitionActive()) {
    if (!bucket.deferredPrefetches.has(documentId)) {
      bucket.deferredPrefetches.add(documentId);
      onRadialTransitionIdle(() => {
        bucket.deferredPrefetches.delete(documentId);
        void prefetchDocumentView(api, documentId);
      });
    }
    return Promise.resolve(existing.view);
  }
  const request = startDeduplicatedDocumentRequest(
    api as { getDocumentSession: (documentId: string) => Promise<ResearchDocumentView> },
    bucket,
    documentId,
  );
  return request.catch(() => undefined);
}

export function fetchDocumentViewDeduplicated(
  api: { getDocumentSession: (documentId: string) => Promise<ResearchDocumentView> },
  documentId: string,
): Promise<ResearchDocumentView> {
  const bucket = bucketFor(api);
  return startDeduplicatedDocumentRequest(api, bucket, documentId);
}

registerSessionCacheInvalidationListener((api, sessionId) => {
  invalidateCachedDocumentsForSession(api, sessionId);
});
