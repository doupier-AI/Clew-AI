import { createHash } from "node:crypto";
import { sanitizeGroundingUrl, type NativeWebSearchCall, type NativeWebSearchCitation, type NativeWebSearchSource } from "@clew/capture-contracts";

/** Shared Responses metadata decoding for API-key and subscription transports. */
export function nativeWebSearchCallFromItem(item: any, fallbackStatus: NativeWebSearchCall["status"]): NativeWebSearchCall | undefined {
  if (item?.type !== "web_search_call" || typeof item.id !== "string" || !item.id || item.id.length > 200) return undefined;
  if (item.status === "failed" || item.status === "incomplete") return undefined;
  const status = typeof item.status === "string" ? item.status === "completed" ? "completed" : "in_progress" : fallbackStatus;
  const rawQuery = typeof item?.action?.query === "string"
    ? item.action.query
    : Array.isArray(item?.action?.queries) ? item.action.queries.filter((value: unknown): value is string => typeof value === "string").join(" · ") : undefined;
  const query = rawQuery?.slice(0, 2_000);
  return { id: item.id, status, ...(query ? { query } : {}) };
}

/** Ranges locate annotations in generated text (sometimes only a source link),
 * not the bounds of a factual excerpt from the webpage. */
export function nativeCitationFromAnnotation(annotation: any, offset = 0): { source: NativeWebSearchSource; citation: NativeWebSearchCitation } | undefined {
  if (annotation?.type !== "url_citation" || typeof annotation.url !== "string" || annotation.url.length > 8_192) return undefined;
  try { const parsed = new URL(annotation.url); if (parsed.username || parsed.password) return undefined; } catch { return undefined; }
  const url = sanitizeGroundingUrl(annotation.url);
  if (!url) return undefined;
  const sourceId = `url:${createHash("sha256").update(url).digest("hex").slice(0, 24)}`;
  const title = typeof annotation.title === "string" && annotation.title.trim() ? annotation.title.trim().slice(0, 500) : new URL(url).hostname;
  const exact = Number.isSafeInteger(annotation.start_index) && Number.isSafeInteger(annotation.end_index) && annotation.start_index >= 0 && annotation.end_index > annotation.start_index;
  const startOffset = annotation.start_index + offset;
  const endOffset = annotation.end_index + offset;
  return {
    source: { id: sourceId, title, url },
    citation: {
      id: typeof annotation.id === "string" && annotation.id && annotation.id.length <= 200 ? annotation.id : `${sourceId}:${exact ? `${startOffset}:${endOffset}` : "coarse"}`,
      sourceId,
      ...(exact ? { startOffset, endOffset } : {}),
    },
  };
}
