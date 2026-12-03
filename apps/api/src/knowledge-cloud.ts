import { randomUUID } from "node:crypto";
import type { KnowledgeCloudLink, KnowledgeCloudView, KnowledgeUnit } from "@clew/capture-contracts";
import { KNOWLEDGE_CLOUD_PROMPT_VERSION, parseCloudGrouping, type CloudGroupingInput } from "@clew/model-gateway";
import type { ClewStore } from "./store.js";
import { isBackgroundQuotaSkippedError } from "./answer-errors.js";
import { layoutKnowledgeCloud } from "./knowledge-cloud-layout.js";

export interface KnowledgeCloudProvider { group(input: CloudGroupingInput, taskId: string): Promise<string>; }
export interface KnowledgeCloudOptions {
  failureRetryCooldownMs?: number;
  now?: () => number;
  maxGroupingBatchUnits?: number;
  maxGroupingBatchChars?: number;
  maxGroupingUnitsTotal?: number;
}
interface CloudCache {
  promptVersion: string;
  layoutVersion?: number;
  sources: Array<[string, string]>;
  layout: Pick<KnowledgeCloudView, "groups" | "nodes">;
  links: KnowledgeCloudLink[];
  updatedAt?: string;
  failure?: { sources: Array<[string, string]>; error: KnowledgeCloudView["error"]; failedAt?: number };
  skippedSources?: Array<[string, string]>;
}
const CACHE_KEY = "memory_cloud_mvp";
const DEFAULT_FAILURE_RETRY_COOLDOWN_MS = 5 * 60 * 1000;
const DEFAULT_MAX_GROUPING_BATCH_UNITS = 60;
const DEFAULT_MAX_GROUPING_BATCH_CHARS = 24_000;
const DEFAULT_MAX_GROUPING_UNITS_TOTAL = 300;
const MAX_UNIT_SUMMARY_PROMPT_CHARS = 400;
const MAX_PREVIOUS_GROUPS_IN_BATCH = 40;
const MAX_PREVIOUS_GROUP_IDS_IN_BATCH = 12;
const MAX_INFLIGHT_RESYNC_PASSES = 5;
const versions = (units: KnowledgeUnit[]): Array<[string, string]> => units.map(unit => [unit.id, unit.version] as [string, string]).sort((a, b) => a[0].localeCompare(b[0]));
const same = (left: Array<[string, string]>, right: Array<[string, string]>) => JSON.stringify(left) === JSON.stringify(right);

function isFailureInCooldown(failure: CloudCache["failure"], nowMs: number, cooldownMs: number): boolean {
  if (!failure || typeof failure.failedAt !== "number" || !Number.isFinite(failure.failedAt)) return false;
  return nowMs - failure.failedAt < cooldownMs;
}

function splitKnowledgeIntoBatches(
  units: CloudGroupingInput["knowledge"],
  maxUnits: number,
  maxChars: number,
): Array<CloudGroupingInput["knowledge"]> {
  const batches: Array<CloudGroupingInput["knowledge"]> = [];
  let current: CloudGroupingInput["knowledge"] = [];
  let currentChars = 0;
  for (const unit of units) {
    const unitChars = unit.id.length + unit.title.length + unit.summary.length + 32;
    if (current.length > 0 && (current.length >= maxUnits || currentChars + unitChars > maxChars)) {
      batches.push(current);
      current = [];
      currentChars = 0;
    }
    current.push(unit);
    currentChars += unitChars;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

/** A single derived cache, rebuilt on demand. Never changes knowledge or chat state. */
export class KnowledgeCloudService {
  private cache: CloudCache;
  private running?: Promise<void>;
  private closed = false;
  private readonly now: () => number;
  private readonly failureRetryCooldownMs: number;
  private readonly maxBatchUnits: number;
  private readonly maxBatchChars: number;
  private readonly maxUnitsTotal: number;
  isIdle(): boolean { return !this.running; }
  async shutdown(): Promise<void> { this.closed = true; await this.running?.catch(() => undefined); }
  constructor(
    private readonly store: ClewStore,
    private readonly provider: KnowledgeCloudProvider,
    options: KnowledgeCloudOptions = {},
  ) {
    this.now = options.now ?? (() => Date.now());
    this.failureRetryCooldownMs = Math.max(0, options.failureRetryCooldownMs ?? DEFAULT_FAILURE_RETRY_COOLDOWN_MS);
    this.maxBatchUnits = Math.max(1, options.maxGroupingBatchUnits ?? DEFAULT_MAX_GROUPING_BATCH_UNITS);
    this.maxBatchChars = Math.max(256, options.maxGroupingBatchChars ?? DEFAULT_MAX_GROUPING_BATCH_CHARS);
    this.maxUnitsTotal = Math.max(1, options.maxGroupingUnitsTotal ?? DEFAULT_MAX_GROUPING_UNITS_TOTAL);
    const saved = store.getSetting(CACHE_KEY);
    let cache: CloudCache | undefined;
    try { if (saved) cache = JSON.parse(saved) as CloudCache; } catch { /* A derived cache can be rebuilt. */ }
    this.cache = cache?.promptVersion === KNOWLEDGE_CLOUD_PROMPT_VERSION ? cache : { promptVersion: KNOWLEDGE_CLOUD_PROMPT_VERSION, sources: [], layout: { groups: [], nodes: [] }, links: [] };
    if (this.cache.layoutVersion !== 3) {
      this.cache = { ...this.cache, layoutVersion: 3, layout: layoutKnowledgeCloud(this.cache.layout.groups, undefined, this.cache.links) };
      void this.store.saveSetting(CACHE_KEY, JSON.stringify(this.cache)).catch(() => undefined);
    }
  }
  clearSkipped(): void {
    if (!this.cache.skippedSources) return;
    this.cache = { ...this.cache, skippedSources: undefined };
    void this.store.saveSetting(CACHE_KEY, JSON.stringify(this.cache)).catch(() => undefined);
  }
  view(retry = false): KnowledgeCloudView {
    const units = this.store.memory?.list() ?? [];
    const source = versions(units);
    const nowMs = this.now();
    if (retry) {
      this.cache.failure = undefined;
      this.cache.skippedSources = undefined;
    } else if (
      this.cache.failure
      && same(source, this.cache.failure.sources)
      && !isFailureInCooldown(this.cache.failure, nowMs, this.failureRetryCooldownMs)
    ) {
      this.cache.failure = undefined;
    }
    const skipped = Boolean(this.cache.skippedSources && same(source, this.cache.skippedSources));
    if (units.length && !same(source, this.cache.sources) && !this.running && !same(source, this.cache.failure?.sources ?? []) && !skipped) void this.refresh().catch(() => undefined);
    const active = new Set(units.map(unit => unit.id));
    const groups = this.cache.layout.groups.map(group => ({ ...group, knowledgeIds: group.knowledgeIds.filter(id => active.has(id)) })).filter(group => group.knowledgeIds.length);
    const grouped = new Set(groups.flatMap(group => group.knowledgeIds));
    const missing = units.filter(unit => !grouped.has(unit.id)).map(unit => unit.id);
    const projected = layoutKnowledgeCloud([...groups, ...(missing.length ? [{ id: "pending", title: "待分组", knowledgeIds: missing }] : [])], this.cache.layout, this.cache.links);
    const failure = this.cache.failure && same(source, this.cache.failure.sources) ? this.cache.failure : undefined;
    const current = new Map(source);
    const unchanged = new Set(this.cache.sources.filter(([id, version]) => current.get(id) === version).map(([id]) => id));
    const links = this.cache.links.filter(link => unchanged.has(link.sourceId) && unchanged.has(link.targetId));
    return { ...projected, links, status: !units.length ? "empty" : failure ? "failed" : same(source, this.cache.sources) || skipped ? "ready" : "updating",
      ...(this.cache.updatedAt ? { updatedAt: this.cache.updatedAt } : {}), ...(failure ? { error: failure.error } : {}) };
  }
  refresh(): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (this.running) return this.running;
    this.running = this.run().finally(() => { this.running = undefined; });
    return this.running;
  }
  private async run(): Promise<void> {
    for (let pass = 0; pass < MAX_INFLIGHT_RESYNC_PASSES && !this.closed; pass++) {
      const knowledge = this.store.memory?.list() ?? [];
      const sources = versions(knowledge);
      if (!knowledge.length) {
        this.cache = {
          promptVersion: KNOWLEDGE_CLOUD_PROMPT_VERSION,
          layoutVersion: 3,
          sources,
          layout: { groups: [], nodes: [] },
          links: [],
          updatedAt: new Date(this.now()).toISOString(),
        };
        await this.store.saveSetting(CACHE_KEY, JSON.stringify(this.cache));
        return;
      }

      const cachedVersions = new Map(this.cache.sources);
      const changedUnits = knowledge.filter(unit => cachedVersions.get(unit.id) !== unit.version);
      const unchangedUnits = knowledge.filter(unit => cachedVersions.get(unit.id) === unit.version);
      const selectedUnits = knowledge.length <= this.maxUnitsTotal
        ? knowledge
        : [...changedUnits, ...unchangedUnits].slice(0, this.maxUnitsTotal);
      const selectedIds = new Set(selectedUnits.map(unit => unit.id));
      const overflowUnits = knowledge.filter(unit => !selectedIds.has(unit.id));

      const promptUnits = selectedUnits.map(({ id, title, summary }) => ({
        id,
        title,
        summary: summary.length > MAX_UNIT_SUMMARY_PROMPT_CHARS ? `${summary.slice(0, MAX_UNIT_SUMMARY_PROMPT_CHARS)}…` : summary,
      }));
      const batches = splitKnowledgeIntoBatches(promptUnits, this.maxBatchUnits, this.maxBatchChars);
      const singleBatch = batches.length <= 1 && overflowUnits.length === 0;

      const accumulatedGroups = new Map<string, { id: string; title: string; knowledgeIds: string[] }>();
      const accumulatedLinks: KnowledgeCloudLink[] = [];
      const seenLinks = new Set<string>();
      const seedPreviousGroups = this.cache.layout.groups.map(({ id, title, knowledgeIds }) => ({
        id,
        title,
        knowledgeIds: singleBatch ? knowledgeIds : knowledgeIds.slice(0, MAX_PREVIOUS_GROUP_IDS_IN_BATCH),
      }));
      const basePreviousGroups = singleBatch ? seedPreviousGroups : seedPreviousGroups.slice(0, MAX_PREVIOUS_GROUPS_IN_BATCH);

      let stale = false;
      try {
        for (const batch of batches) {
          const mergedPrevious = [...basePreviousGroups];
          for (const created of accumulatedGroups.values()) {
            if (!mergedPrevious.some(item => item.id === created.id)) {
              mergedPrevious.push({
                id: created.id,
                title: created.title,
                knowledgeIds: singleBatch ? created.knowledgeIds : created.knowledgeIds.slice(0, MAX_PREVIOUS_GROUP_IDS_IN_BATCH),
              });
            }
          }
          const input: CloudGroupingInput = {
            knowledge: batch,
            previousGroups: singleBatch ? mergedPrevious : mergedPrevious.slice(0, MAX_PREVIOUS_GROUPS_IN_BATCH),
          };
          const raw = await this.provider.group(input, randomUUID());
          if (this.closed) return;
          let result: ReturnType<typeof parseCloudGrouping>;
          try { result = parseCloudGrouping(raw, input); } catch { throw new Error("invalid_output"); }
          // An in-flight grouping must not resurrect forgotten knowledge or label new knowledge from an older input.
          if (!same(sources, versions(this.store.memory?.list() ?? []))) {
            stale = true;
            break;
          }
          for (const group of result.groups) {
            const id = group.id ?? randomUUID();
            const existing = accumulatedGroups.get(id);
            if (existing) {
              existing.title = group.title;
              existing.knowledgeIds.push(...group.knowledgeIds);
            } else {
              accumulatedGroups.set(id, { id, title: group.title, knowledgeIds: [...group.knowledgeIds] });
            }
          }
          for (const link of result.links) {
            const key = JSON.stringify([link.sourceId, link.targetId].sort());
            if (!seenLinks.has(key)) {
              seenLinks.add(key);
              accumulatedLinks.push(link);
            }
          }
        }
        if (stale) continue;

        if (overflowUnits.length > 0) {
          const overflowIds = new Set(overflowUnits.map(unit => unit.id));
          const retainedOverflowIds = new Set<string>();
          for (const cachedGroup of this.cache.layout.groups) {
            const members = cachedGroup.knowledgeIds.filter(id => overflowIds.has(id));
            if (!members.length) continue;
            for (const id of members) retainedOverflowIds.add(id);
            const existing = accumulatedGroups.get(cachedGroup.id);
            if (existing) existing.knowledgeIds.push(...members);
            else accumulatedGroups.set(cachedGroup.id, { id: cachedGroup.id, title: cachedGroup.title, knowledgeIds: members });
          }
          const ungroupedOverflow = overflowUnits.filter(unit => !retainedOverflowIds.has(unit.id)).map(unit => unit.id);
          if (ungroupedOverflow.length) {
            accumulatedGroups.set("overflow", { id: "overflow", title: "其他知识", knowledgeIds: ungroupedOverflow });
          }
        }

        const groups = [...accumulatedGroups.values()];
        this.cache = {
          promptVersion: KNOWLEDGE_CLOUD_PROMPT_VERSION,
          layoutVersion: 3,
          sources,
          layout: layoutKnowledgeCloud(groups, this.cache.layout, accumulatedLinks),
          links: accumulatedLinks,
          updatedAt: new Date(this.now()).toISOString(),
        };
        await this.store.saveSetting(CACHE_KEY, JSON.stringify(this.cache));
        return;
      } catch (error) {
        if (this.closed) return;
        if (isBackgroundQuotaSkippedError(error)) {
          this.cache = { ...this.cache, failure: undefined, skippedSources: sources };
        } else {
          const code = error instanceof Error && (error.message === "invalid_output" || error.message === "model_unavailable") ? error.message : "model_failed";
          this.cache = { ...this.cache, skippedSources: undefined, failure: { sources, error: code, failedAt: this.now() } };
        }
        await this.store.saveSetting(CACHE_KEY, JSON.stringify(this.cache));
        return;
      }
    }
  }
}
