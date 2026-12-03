import type { ResearchConceptEntry } from "@clew/capture-contracts";
import type { DeepResearchStore } from "./store.js";

/** 节点与首轮解释是事实源，目录可随时重建，兼容已有术语节点。 */
export function listResearchConcepts(store: DeepResearchStore, sessionId: string): ResearchConceptEntry[] {
  const session = store.getResearchSession(sessionId);
  if (!session || session.trashedAt) return [];
  const nodes = store.listResearchNodes(sessionId);
  const previews = nodes.flatMap((node) => store.listResearchTermPreviewsByNode(node.id));
  const concepts: ResearchConceptEntry[] = [];
  for (const node of nodes) {
    if (node.isFusionNode || !node.originSelectionId) continue;
    const firstTask = store.listResearchTasksByNode(node.id)[0];
    if (!firstTask || (!node.termConcept && !firstTask.promptVersion.startsWith("term-preview-"))) continue;
    const answer = store.getResearchMessageBody(firstTask.outputMessageId);
    const origin = store.getResearchSelection(node.originSelectionId);
    const preview = previews.find((candidate) => candidate.selectionId === node.originSelectionId)
      ?? previews.find((candidate) => candidate.conceptNodeId === node.id && candidate.status === "completed");
    const description = answer?.status === "completed" && answer.content.trim()
      ? answer.content : preview?.status === "completed" ? preview.content : undefined;
    const name = node.termConcept?.name ?? preview?.marker.text ?? origin?.text;
    if (!name || !description?.trim()) continue;
    concepts.push({
      nodeId: node.id,
      name,
      category: node.termConcept?.category ?? preview?.marker.category ?? "concept",
      markerKind: node.termConcept?.markerKind ?? preview?.marker.markerKind ?? "concept",
      aliases: [...new Set([name, ...previews.filter((candidate) => candidate.conceptNodeId === node.id).flatMap((candidate) => {
        const entity = candidate.marker.entityId ? store.getResearchTermEntity(candidate.marker.entityId) : undefined;
        return entity?.sessionId === sessionId ? [entity.name, ...entity.aliases] : [candidate.marker.text];
      })])],
      description,
    });
  }
  return concepts;
}
