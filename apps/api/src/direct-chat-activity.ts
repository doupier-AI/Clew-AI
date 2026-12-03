import type { DirectChatActivityContext } from "@clew/capture-contracts";

const CONTEXT_STAGES = new Set<string>(["calling_tool"]);

/** Both persistence and HTTP/SSE reconstruct this deliberately limited public detail. */
export function projectDirectChatActivityContext(stage: string, value: unknown): DirectChatActivityContext | undefined {
  if (!CONTEXT_STAGES.has(stage) || !value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const candidate = value as Record<string, unknown>;
  if (!Array.isArray(candidate.sources)) return undefined;
  const sources: DirectChatActivityContext["sources"] = [];
  for (const entry of candidate.sources) {
    if (!entry || typeof entry !== "object") continue;
    const { nodeId, messageId, title, bodyVersionId } = entry as Record<string, unknown>;
    if (typeof nodeId === "string" && nodeId && typeof messageId === "string" && messageId && typeof title === "string") {
      sources.push({ nodeId, messageId, title, ...(typeof bodyVersionId === "string" ? { bodyVersionId } : {}) });
    }
  }
  return {
    ...(typeof candidate.summary === "string" && candidate.summary.trim() ? { summary: candidate.summary } : {}),
    sources,
  };
}
