import { describe, expect, it } from "vitest";
import { messageWebSearchResult, researchBodyVersionId, type ResearchMessageRecord } from "@clew/capture-contracts";
import { nativeWebCitationProjection, webSearchCitationProjection } from "./native-web-citations";

function message(content = "官方更新已发布。", bodyVersionId?: string): ResearchMessageRecord {
  const base: ResearchMessageRecord = {
    id: "message-1", sessionId: "session-1", role: "assistant", content, status: "completed",
    createdAt: "2026-09-03T00:00:00.000Z", updatedAt: "2026-09-03T00:00:01.000Z",
  };
  return {
    ...base,
    nativeWebSearch: {
      provider: "openai", generationAttempt: 1, status: "completed", calls: [],
      bodyVersionId: bodyVersionId ?? researchBodyVersionId(base.id, base.content),
      sources: [
        { id: "source-1", title: "OpenAI", url: "https://openai.com/news" },
        { id: "source-unsafe", title: "Unsafe", url: "javascript:alert(1)" },
      ],
      citations: [
        { id: "citation-1", sourceId: "source-1", startOffset: 0, endOffset: 4 },
        { id: "citation-invalid", sourceId: "source-1" },
        { id: "citation-unsafe", sourceId: "source-unsafe", startOffset: 0, endOffset: 2 },
      ],
    },
  };
}

describe("nativeWebCitationProjection", () => {
  it("projects only exact provider ranges while retaining the source entrance", () => {
    const projected = nativeWebCitationProjection(message());
    expect(projected.content).toBe("官方更新已发布。");
    expect(projected.sources).toHaveLength(1);
    expect(projected.citations).toHaveLength(1);
    expect(projected.citations[0]).toMatchObject({
      id: "citation-1", sourceId: "source-1", renderedStartOffset: 0, renderedEndOffset: 4,
      location: { exact: "官方更新" },
    });
  });

  it("hides stale markers and sources when the body version no longer matches", () => {
    expect(nativeWebCitationProjection(message("正文已变化", "body:message-1:stale"))).toEqual({ content: "正文已变化", sources: [], citations: [] });
  });

  it("projects the current unified result and keeps legacy native records compatible", () => {
    const current = message();
    current.webSearch = {
      route: "provider_native", provider: "openai", generationAttempt: 1,
      bodyVersionId: researchBodyVersionId(current.id, current.content), status: "completed", usedFallback: false,
      calls: [], sources: [{ id: "source-2", title: "Native source", url: "https://example.com/search" }],
      citations: [{ id: "citation-2", sourceId: "source-2", startOffset: 0, endOffset: 4 }],
    };
    const projected = webSearchCitationProjection(current);
    expect(projected.sources).toMatchObject([{ id: "source-2", title: "Native source" }]);
    expect(projected.citations).toMatchObject([{ id: "citation-2", sourceId: "source-2" }]);
    expect(nativeWebCitationProjection(message())).toEqual(webSearchCitationProjection(message()));
  });

  it("removes legacy Tavily body markers while keeping a clickable sidecar boundary", () => {
    const legacy = message("官方更新已发布。【1】");
    legacy.nativeWebSearch!.bodyVersionId = researchBodyVersionId(legacy.id, legacy.content);
    legacy.nativeWebSearch!.citations = [{ id: "citation-1", sourceId: "source-1", startOffset: 8, endOffset: 11 }];
    const projected = nativeWebCitationProjection(legacy);
    expect(projected.content).toBe("官方更新已发布。");
    expect(projected.content).not.toContain("【1】");
    expect(projected.citations).toHaveLength(1);
    expect(projected.citations[0]!.renderedEndOffset).toBe(projected.content.length);
  });
});

it("legacy native web projection never exposes stored full queries", () => {
  const legacyMessage: ResearchMessageRecord = {
    id: "legacy-message", sessionId: "session-1", role: "assistant", content: "legacy", status: "completed",
    createdAt: "2026-09-03T00:00:00.000Z", updatedAt: "2026-09-03T00:00:01.000Z",
    nativeWebSearch: {
      provider: "deepseek",
      generationAttempt: 1,
      bodyVersionId: "legacy",
      status: "completed",
      calls: [{ id: "legacy-call", status: "completed", query: "private legacy query" }],
      sources: [],
      citations: [],
    },
  };
  expect(messageWebSearchResult(legacyMessage)?.calls).toEqual([{ id: "legacy-call", status: "completed" }]);
});
