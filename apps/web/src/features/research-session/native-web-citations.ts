import {
  researchBodyVersionId,
  messageWebSearchResult,
  type ResearchCitationRecord,
  type ResearchGroundingSourceRecord,
  type ResearchMessageRecord,
} from "@clew/capture-contracts";
import { projectMarkdownDocument, projectMarkdownSourceRange } from "@clew/markdown-projection";
import type { RenderedCitationRecord } from "./citation-utils";

export function nativeWebCitationProjection(message: ResearchMessageRecord): {
  content: string;
  sources: ResearchGroundingSourceRecord[];
  citations: RenderedCitationRecord[];
} {
  return webSearchCitationProjection(message);
}

/** 当前统一联网旁路的正文/来源投影；旧 nativeWebSearch 记录由共享契约兼容读取。 */
export function webSearchCitationProjection(message: Pick<ResearchMessageRecord, "id" | "content" | "updatedAt" | "webSearch" | "nativeWebSearch">): {
  content: string;
  sources: ResearchGroundingSourceRecord[];
  citations: RenderedCitationRecord[];
} {
  const result = messageWebSearchResult(message);
  if (!result || result.bodyVersionId !== researchBodyVersionId(message.id, message.content)) {
    return { content: message.content, sources: [], citations: [] };
  }
  const now = message.updatedAt;
  const sources: ResearchGroundingSourceRecord[] = (Array.isArray(result.sources) ? result.sources : []).flatMap((source, index) => {
    const id = typeof source?.id === "string" && source.id.length <= 200 ? source.id : undefined;
    const url = safeHttpUrl(source?.url);
    if (!id || !url) return [];
    const title = typeof source.title === "string" ? source.title.trim().slice(0, 500) : "";
    return [{
      id,
      runId: `native:${message.id}:${result.generationAttempt}`,
      providerSourceId: id,
      ordinal: index + 1,
      title: title || new URL(url).hostname,
      url,
      createdAt: now,
    }];
  });
  const sourceIds = new Set(sources.map((source) => source.id));
  const citations = (Array.isArray(result.citations) ? result.citations : []).flatMap<RenderedCitationRecord>((citation) => {
    if (typeof citation?.id !== "string" || !citation.id || citation.id.length > 200
      || typeof citation.sourceId !== "string" || !sourceIds.has(citation.sourceId)
      || citation.startOffset === undefined || citation.endOffset === undefined
      || !Number.isSafeInteger(citation.startOffset) || !Number.isSafeInteger(citation.endOffset)
      || citation.startOffset < 0 || citation.endOffset <= citation.startOffset
      || citation.endOffset > message.content.length) return [];
    const record: ResearchCitationRecord = {
      id: citation.id,
      messageId: message.id,
      runId: `native:${message.id}:${result.generationAttempt}`,
      sourceId: citation.sourceId,
      blockOrdinal: 0,
      markerOffset: citation.endOffset,
      providerCitationId: citation.id,
      location: {
        contentId: message.id,
        bodyVersionId: result.bodyVersionId,
        sourceRange: { startOffset: citation.startOffset, endOffset: citation.endOffset },
        exact: message.content.slice(citation.startOffset, citation.endOffset),
      },
      createdAt: now,
    };
    return [{ ...record, renderedStartOffset: citation.startOffset, renderedEndOffset: citation.endOffset }];
  });
  return removeLegacyTavilyMarkers(message.content, sources, citations);
}

/** 兼容清洗旧 Tavily 回答：旧记录把内部 `【n】` 本身存成正文和引用范围。 */
function removeLegacyTavilyMarkers(
  content: string,
  sources: ResearchGroundingSourceRecord[],
  citations: RenderedCitationRecord[],
): { content: string; sources: ResearchGroundingSourceRecord[]; citations: RenderedCitationRecord[] } {
  const sourceOrdinal = new Map(sources.map((source) => [source.id, source.ordinal]));
  const removals = citations.flatMap((citation) => {
    const exact = content.slice(citation.renderedStartOffset, citation.renderedEndOffset);
    const match = /^【([1-9]\d*)】$/u.exec(exact);
    return match && Number(match[1]) === sourceOrdinal.get(citation.sourceId)
      ? [{ start: citation.renderedStartOffset, end: citation.renderedEndOffset, citationId: citation.id }]
      : [];
  }).sort((left, right) => left.start - right.start);
  if (!removals.length || removals.some((range, index) => index > 0 && range.start < removals[index - 1]!.end)) {
    return { content, sources, citations };
  }

  let cleanContent = "";
  let cursor = 0;
  for (const range of removals) {
    cleanContent += content.slice(cursor, range.start);
    cursor = range.end;
  }
  cleanContent += content.slice(cursor);
  const removedIds = new Set(removals.map((range) => range.citationId));
  const cleanOffset = (offset: number) => offset - removals.reduce(
    (total, range) => total + (range.end <= offset ? range.end - range.start : 0),
    0,
  );
  const projection = projectMarkdownDocument(cleanContent);
  const projectedCitations = citations.flatMap<RenderedCitationRecord>((citation) => {
    const location = citation.location;
    if (!location) return [];
    let start = cleanOffset(citation.renderedStartOffset);
    let end = cleanOffset(citation.renderedEndOffset);
    if (removedIds.has(citation.id)) {
      end = start;
      const lowerBound = Math.max(0, end - 512);
      while (start > lowerBound) {
        start -= codePointWidthBefore(cleanContent, start);
        if (projectMarkdownSourceRange(projection, { start, end })) break;
      }
    }
    if (end <= start || !projectMarkdownSourceRange(projection, { start, end })) return [];
    return [{
      ...citation,
      renderedStartOffset: start,
      renderedEndOffset: end,
      markerOffset: end,
      location: {
        ...location,
        sourceRange: { startOffset: start, endOffset: end },
        exact: cleanContent.slice(start, end),
      },
    }];
  });
  return { content: cleanContent, sources, citations: projectedCitations };
}

function codePointWidthBefore(value: string, offset: number): number {
  const trailing = value.charCodeAt(offset - 1);
  if (trailing >= 0xdc00 && trailing <= 0xdfff && offset >= 2) {
    const leading = value.charCodeAt(offset - 2);
    if (leading >= 0xd800 && leading <= 0xdbff) return 2;
  }
  return 1;
}

function safeHttpUrl(value: string): string | undefined {
  try {
    if (typeof value !== "string" || value.length > 8_192) return undefined;
    const parsed = new URL(value);
    if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || parsed.username || parsed.password) return undefined;
    return parsed.toString();
  } catch {
    return undefined;
  }
}
