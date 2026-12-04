import { describe, expect, it } from "vitest";
import { KNOWN_CALL_PURPOSES, TRIAL_GRANT_DECISIONS, type TokenUsageCallStatus } from "@clew/capture-contracts";
import {
  CALL_PURPOSE_LABELS,
  CALL_STATUS_META,
  TRIAL_GRANT_DECISION_META,
  formatCallPurpose,
  getCallStatusMeta,
  getTrialGrantDecisionMeta,
} from "./usage-labels";

describe("管理台用途与状态字典与共享契约对齐", () => {
  it("所有 KNOWN_CALL_PURPOSES 均有中文展示名且不含历史拼写错配", () => {
    for (const purpose of KNOWN_CALL_PURPOSES) {
      expect(CALL_PURPOSE_LABELS[purpose]).toBeTruthy();
      expect(formatCallPurpose(purpose)).toBe(CALL_PURPOSE_LABELS[purpose]);
    }
    expect(formatCallPurpose("session_titling")).toBe("标题生成");
    expect(formatCallPurpose("term_marker_extraction")).toBe("术语提取");
    expect(formatCallPurpose("term_entity_verification")).toBe("术语核验");
    expect(formatCallPurpose("knowledge_cloud_grouping")).toBe("知识云图");
    expect(formatCallPurpose("learning_memory")).toBe("记忆提炼");
    expect(formatCallPurpose("learning_memory_selection")).toBe("记忆检索");
    expect(formatCallPurpose("query_reformulation")).toBe("检索改写");
    expect(formatCallPurpose("document_parsing")).toBe("文档解析");
    expect(formatCallPurpose("chat")).toBe("对话问答");
    expect(formatCallPurpose("unknown_future_purpose")).toBe("unknown_future_purpose");
    expect(formatCallPurpose(undefined, "—")).toBe("—");
  });

  it("所有 TokenUsageCallStatus 均有对应展示元数据", () => {
    const allStatuses: TokenUsageCallStatus[] = [
      "completed",
      "started",
      "failed",
      "rejected",
      "local_rejected",
      "unknown",
      "budget_stopped",
      "aborted_estimated",
    ];
    for (const status of allStatuses) {
      expect(CALL_STATUS_META[status].label).toBeTruthy();
      expect(getCallStatusMeta(status)).toEqual(CALL_STATUS_META[status]);
    }
  });

  it("所有 TRIAL_GRANT_DECISIONS 均有中文展示标签", () => {
    for (const decision of TRIAL_GRANT_DECISIONS) {
      expect(TRIAL_GRANT_DECISION_META[decision].label).toBeTruthy();
      expect(getTrialGrantDecisionMeta(decision)).toEqual(TRIAL_GRANT_DECISION_META[decision]);
    }
    expect(getTrialGrantDecisionMeta(null)).toBeNull();
  });
});
