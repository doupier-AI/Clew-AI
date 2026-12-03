import { describe, expect, it } from "vitest";
import { researchBodyVersionId, type ResearchMessageRecord, type TermDetectionResult, type TermMarker } from "@clew/capture-contracts";
import { makeMessage, makeTask } from "../../test/fakes";
import { currentBodyTermMarkers, isTermDetectionPending } from "./term-marker-view";

function sidecarMarker(messageId: string, content: string, text: string): TermMarker {
  const startOffset = content.indexOf(text);
  return {
    mentionId: `mention:${text}`,
    entityId: `entity:${messageId}:${text}`,
    text,
    blockOrdinal: 0,
    startOffset,
    endOffset: startOffset + text.length,
    category: "concept",
    location: {
      contentId: messageId,
      bodyVersionId: researchBodyVersionId(messageId, content),
      sourceRange: { startOffset, endOffset: startOffset + text.length },
      exact: text,
    },
  };
}

function messageWith(content: string, status: ResearchMessageRecord["status"] = "completed") {
  return makeMessage({ id: "answer", role: "assistant", content, status });
}

describe("当前正文 sidecar 弱标记", () => {
  it("只返回与当前正文版本和绝对范围逐字一致的记录", () => {
    const content = "苹果是水果，苹果公司发布手机。";
    const valid = sidecarMarker("answer", content, "苹果公司");
    const stale = { ...sidecarMarker("answer", content, "水果"), location: { ...sidecarMarker("answer", content, "水果").location!, bodyVersionId: "body:answer:stale" } };
    const wrongRange = { ...sidecarMarker("answer", content, "手机"), location: { ...sidecarMarker("answer", content, "手机").location!, sourceRange: { startOffset: 0, endOffset: 2 } } };
    const message = messageWith(content);

    expect(currentBodyTermMarkers(message, [valid, stale, wrongRange], researchBodyVersionId(message.id, content))).toEqual([valid]);
  });

  it("不把无稳定位置的旧词法检测结果提升为可交互标记", () => {
    const content = "REST API";
    const legacy: TermMarker = { text: "REST", blockOrdinal: 0, startOffset: 0, endOffset: 4, category: "abbreviation" };
    expect(currentBodyTermMarkers(messageWith(content), [legacy])).toEqual([]);
  });

  it("流式正文只追加时保留已闭合提及，完成后的旧版本记录则失效", () => {
    const prefix = "REST 已定义。";
    const marker = sidecarMarker("answer", prefix, "REST");
    const appended = `${prefix}\n\n后续正文。`;
    expect(currentBodyTermMarkers(messageWith(appended, "streaming"), [marker])).toEqual([marker]);
    expect(currentBodyTermMarkers(messageWith(appended, "completed"), [marker])).toEqual([]);
  });
});


describe("弱标记等待归属", () => {
  const message = messageWith("REST 已定义。");
  const task = makeTask({ outputMessageId: message.id, status: "completed", generationAttempt: 2 });
  const detection: TermDetectionResult = {
    messageId: message.id, bodyVersionId: researchBodyVersionId(message.id, message.content), generationAttempt: 2,
    status: "pending", policy: "bounded_ai", terms: [], detectedAt: message.updatedAt,
    convergence: { termDensity: "full", nodeDepth: 0, contentLength: 10, reason: "none" }, suppressedCount: 0,
  };
  it("只对当前完成回答的真实排队或处理中抽取显示等待", () => {
    expect(isTermDetectionPending(message, task, detection)).toBe(true);
    expect(isTermDetectionPending(message, undefined, detection)).toBe(false);
    expect(isTermDetectionPending(message, task, undefined)).toBe(false);
    for (const status of ["ready", "failed", "unavailable"] as const) {
      expect(isTermDetectionPending(message, task, { ...detection, status })).toBe(false);
    }
    for (const status of ["queued", "streaming", "paused", "stopped", "failed"] as const) {
      expect(isTermDetectionPending(message, { ...task, status }, detection)).toBe(false);
    }
    for (const status of ["pending", "streaming", "stopped", "failed"] as const) {
      expect(isTermDetectionPending({ ...message, status }, task, detection)).toBe(false);
    }
  });
  it("拒绝其他消息、正文版本和相同正文的旧生成尝试", () => {
    expect(isTermDetectionPending(message, task, { ...detection, messageId: "other" })).toBe(false);
    expect(isTermDetectionPending(message, task, { ...detection, bodyVersionId: "old" })).toBe(false);
    expect(isTermDetectionPending(message, task, { ...detection, generationAttempt: 1 })).toBe(false);
    expect(isTermDetectionPending(message, task, { ...detection, generationAttempt: undefined })).toBe(false);
    expect(isTermDetectionPending(message, { ...task, outputMessageId: "other" }, detection)).toBe(false);
  });
});
