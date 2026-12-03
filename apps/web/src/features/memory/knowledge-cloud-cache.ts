import type { KnowledgeCloudView, KnowledgeUnit } from "@clew/capture-contracts";
import { WEBSITE_DRAFTS_CLEARED_EVENT } from "../auth/website-session";

export interface CachedKnowledgeCloudData {
  units: KnowledgeUnit[];
  cloud?: KnowledgeCloudView;
  updatedAt: number;
}

let buckets = new WeakMap<object, CachedKnowledgeCloudData>();
let inFlight = new WeakMap<object, Promise<void>>();
let cacheGeneration = 0;
const PREFETCH_FRESH_MS = 10_000;

export function clearKnowledgeCloudCache(): void {
  cacheGeneration += 1;
  buckets = new WeakMap<object, CachedKnowledgeCloudData>();
  inFlight = new WeakMap<object, Promise<void>>();
}

if (typeof window !== "undefined") {
  window.addEventListener(WEBSITE_DRAFTS_CLEARED_EVENT, clearKnowledgeCloudCache);
}

export function getCachedKnowledgeCloud(api: object): CachedKnowledgeCloudData | undefined {
  return buckets.get(api);
}

export function setCachedKnowledgeCloud(
  api: object,
  data: { units: KnowledgeUnit[]; cloud?: KnowledgeCloudView },
): void {
  const previous = buckets.get(api);
  buckets.set(api, {
    units: data.units,
    cloud: data.cloud ?? previous?.cloud,
    updatedAt: Date.now(),
  });
}

export function prefetchKnowledgeCloud(api: {
  listMemoryKnowledge?: () => Promise<KnowledgeUnit[]>;
  getKnowledgeCloud?: (retry?: boolean) => Promise<KnowledgeCloudView>;
}): void {
  if (typeof api.listMemoryKnowledge !== "function") return;
  const existing = buckets.get(api);
  if (existing?.cloud && Date.now() - existing.updatedAt < PREFETCH_FRESH_MS) return;
  if (inFlight.has(api)) return;

  const generation = cacheGeneration;
  const activeInFlight = inFlight;
  const task = Promise.all([
    api.listMemoryKnowledge(),
    typeof api.getKnowledgeCloud === "function"
      ? api.getKnowledgeCloud().catch(() => undefined)
      : Promise.resolve(undefined),
  ])
    .then(([units, cloud]) => {
      if (generation === cacheGeneration) setCachedKnowledgeCloud(api, { units, cloud });
    })
    .catch(() => undefined)
    .finally(() => {
      if (activeInFlight.get(api) === task) activeInFlight.delete(api);
    });
  activeInFlight.set(api, task);
}
