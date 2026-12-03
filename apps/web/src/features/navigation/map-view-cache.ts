import type { ProjectRecord, ResearchGraphObservation } from "@clew/capture-contracts";
import { WEBSITE_DRAFTS_CLEARED_EVENT } from "../auth/website-session";
import { registerNodeSessionMapping } from "../research-session/node-view-cache";
import type { MapPoint } from "./research-map-geometry";

interface MapCacheBucket {
  projects?: ProjectRecord[];
  observation?: ResearchGraphObservation;
  positions?: Map<string, MapPoint>;
  inFlightProjects?: Promise<ProjectRecord[]>;
  inFlightObservation?: Promise<ResearchGraphObservation>;
  updatedAt: number;
}

const PREFETCH_FRESH_MS = 10_000;
let buckets = new WeakMap<object, MapCacheBucket>();
let cacheGeneration = 0;

export function clearMapViewCache(): void {
  cacheGeneration += 1;
  buckets = new WeakMap<object, MapCacheBucket>();
}

if (typeof window !== "undefined") {
  window.addEventListener(WEBSITE_DRAFTS_CLEARED_EVENT, clearMapViewCache);
}

function bucketFor(api: object): MapCacheBucket {
  let bucket = buckets.get(api);
  if (!bucket) {
    bucket = { updatedAt: 0 };
    buckets.set(api, bucket);
  }
  return bucket;
}

export function getCachedMapData(api: object): {
  projects?: ProjectRecord[];
  observation?: ResearchGraphObservation;
  positions?: ReadonlyMap<string, MapPoint>;
} {
  const bucket = buckets.get(api);
  if (!bucket) return {};
  return {
    projects: bucket.projects,
    observation: bucket.observation,
    positions: bucket.positions,
  };
}

export function setCachedMapProjects(api: object, projects: ProjectRecord[]): void {
  const bucket = bucketFor(api);
  bucket.projects = projects;
  bucket.updatedAt = Date.now();
}

export function setCachedMapObservation(api: object, observation: ResearchGraphObservation): void {
  const bucket = bucketFor(api);
  bucket.observation = observation;
  bucket.updatedAt = Date.now();
  for (const item of observation.nodes) {
    if (item.node.id && item.node.sessionId) {
      registerNodeSessionMapping(api, item.node.id, { sessionId: item.node.sessionId });
    }
  }
}

export function setCachedMapPositions(api: object, positions: ReadonlyMap<string, MapPoint>): void {
  const bucket = bucketFor(api);
  const merged = new Map<string, MapPoint>(
    bucket.positions ? [...bucket.positions.entries()].map(([id, point]) => [id, { x: point.x, y: point.y }]) : [],
  );
  for (const [id, point] of positions.entries()) {
    if (Number.isFinite(point.x) && Number.isFinite(point.y)) {
      merged.set(id, { x: point.x, y: point.y });
    }
  }
  bucket.positions = merged;
}

export function clearCachedMapPositions(api: object): void {
  const bucket = buckets.get(api);
  if (bucket) bucket.positions = undefined;
}

export function prefetchMapData(api: {
  listProjects?: () => Promise<ProjectRecord[]>;
  getResearchMap?: (input: Record<string, never>) => Promise<ResearchGraphObservation>;
}): void {
  const bucket = bucketFor(api);
  const generation = cacheGeneration;
  const fresh = Date.now() - bucket.updatedAt < PREFETCH_FRESH_MS;
  if (typeof api.listProjects === "function" && (!bucket.projects || !fresh) && !bucket.inFlightProjects) {
    const req = api
      .listProjects()
      .then((list) => {
        const sorted = [...list].sort((a, b) => a.name.localeCompare(b.name, "zh-CN") || a.id.localeCompare(b.id));
        if (generation === cacheGeneration) setCachedMapProjects(api, sorted);
        return sorted;
      })
      .finally(() => {
        if (bucket.inFlightProjects === req) bucket.inFlightProjects = undefined;
      });
    bucket.inFlightProjects = req;
    void req.catch(() => undefined);
  }
  if (typeof api.getResearchMap === "function" && (!bucket.observation || !fresh) && !bucket.inFlightObservation) {
    const req = api
      .getResearchMap({})
      .then((obs) => {
        if (generation === cacheGeneration) setCachedMapObservation(api, obs);
        return obs;
      })
      .finally(() => {
        if (bucket.inFlightObservation === req) bucket.inFlightObservation = undefined;
      });
    bucket.inFlightObservation = req;
    void req.catch(() => undefined);
  }
}
