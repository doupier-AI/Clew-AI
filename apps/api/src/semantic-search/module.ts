import { createHash, randomUUID } from "node:crypto";
import {
  validateResearchSearchInput,
  type ResearchSearchInput,
  type ResearchSearchResponse,
} from "@clew/capture-contracts";
import { projectCurrentSearchUnits, type CurrentSearchSourceReader, type ProjectedSearchUnit } from "./projector.js";
import { rankResearchSearchCandidates, type ResearchSearchRankingCandidate } from "./ranking.js";
import { SemanticSearchSqliteStore } from "./store.js";

const KEYWORD_EMBEDDING_KEY = "keyword-only:v1";

export interface SemanticSearchModule {
  search(input: ResearchSearchInput): Promise<ResearchSearchResponse>;
  close(): Promise<void>;
}

export interface CreateKeywordSearchModuleOptions {
  reader: CurrentSearchSourceReader;
  searchStore: SemanticSearchSqliteStore;
  clock?: () => string;
  id?: () => string;
}

/** Production search uses only the existing SQLite keyword index. No model runtime is involved. */
export function createKeywordSearchModule(options: CreateKeywordSearchModuleOptions): SemanticSearchModule {
  return {
    async search(input) {
      validateResearchSearchInput(input);
      const units = projectCurrentSearchUnits(options.reader);
      const sourceKey = sourceKeyFor(units);
      const active = options.searchStore.getActiveGeneration("standard");
      if (active?.embeddingKey === KEYWORD_EMBEDDING_KEY) {
        if (active.sourceKey !== sourceKey) {
          const now = (options.clock ?? (() => new Date().toISOString()))();
          options.searchStore.syncGenerationUnits(
            active.id,
            units.map((unit) => ({ ...unit, generationId: active.id, vector: new Uint8Array(), embeddingKey: KEYWORD_EMBEDDING_KEY })),
            sourceKey,
            now,
          );
        }
      } else {
        const generationId = `keyword-search:${(options.id ?? randomUUID)()}`;
        const now = (options.clock ?? (() => new Date().toISOString()))();
        options.searchStore.createGeneration({ id: generationId, profile: "standard", embeddingKey: KEYWORD_EMBEDDING_KEY, sourceKey, createdAt: now });
        options.searchStore.replaceGenerationUnits(generationId, units.map(unit => ({ ...unit, generationId, vector: new Uint8Array(), embeddingKey: KEYWORD_EMBEDDING_KEY })));
        options.searchStore.activateGeneration(generationId, now);
      }
      const candidates = candidatesFromMatches(
        options.searchStore.searchActiveKeyword("standard", input.query, 100, input.insideNodeIds),
        units,
        input.insideNodeIds,
        input.query,
      );
      return { query: input.query.trim(), mode: "keyword-only", groups: applyResultLimit(rankResearchSearchCandidates({ keywordCandidates: candidates, semanticCandidates: [] }), input.limit ?? 50) };
    },
    async close() {},
  };
}

function sourceKeyFor(units: readonly ProjectedSearchUnit[]): string {
  const hash = createHash("sha256");
  for (const unit of [...units].sort((left, right) => left.id.localeCompare(right.id))) hash.update(`${unit.id}\0${unit.checksum}\0`);
  return hash.digest("hex");
}

function candidatesFromMatches(
  matches: ReadonlyArray<{ unitId: string; nodeId: string; searchText: string }>,
  currentUnits: readonly ProjectedSearchUnit[],
  insideNodeIds: readonly string[] | undefined,
  query: string,
): ResearchSearchRankingCandidate[] {
  const unitsById = new Map(currentUnits.map((unit) => [unit.id, unit]));
  const labels = nodeLabels(currentUnits);
  const inside = insideNodeIds ? new Set(insideNodeIds) : undefined;
  const candidates: ResearchSearchRankingCandidate[] = [];
  for (const match of matches) {
    const unit = unitsById.get(match.unitId);
    if (!unit || unit.nodeId !== match.nodeId) continue;
    candidates.push({
      unit,
      nodeLabel: labels.get(unit.nodeId) ?? unit.nodeId,
      scope: !inside || inside.has(unit.nodeId) ? "inside-current-scope" : "outside-current-scope",
      preview: searchPreview(match.searchText, query),
    });
  }
  return candidates;
}

function searchPreview(text: string, query: string): string {
  const maximum = 180;
  const normalizedQuery = query.trim().toLocaleLowerCase();
  const index = normalizedQuery ? text.toLocaleLowerCase().indexOf(normalizedQuery) : -1;
  const start = Math.max(0, index < 0 ? 0 : Math.min(index - 60, text.length - maximum));
  const excerpt = text.slice(start, start + maximum).trim();
  return `${start > 0 ? "…" : ""}${excerpt}${start + maximum < text.length ? "…" : ""}`;
}

function nodeLabels(units: readonly ProjectedSearchUnit[]): Map<string, string> {
  const labels = new Map<string, string>();
  for (const unit of units) {
    if (unit.field === "node-title" && unit.searchText.trim()) labels.set(unit.nodeId, unit.searchText.trim());
  }
  return labels;
}

function applyResultLimit(groups: ReturnType<typeof rankResearchSearchCandidates>, limit: number) {
  let remaining = limit;
  return groups.map((group) => {
    const nodes = group.nodes.slice(0, remaining);
    remaining -= nodes.length;
    return { ...group, nodes };
  }).filter((group) => group.nodes.length > 0);
}
