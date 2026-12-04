import type { KnownCallPurpose, TokenUsageCallStatus, TrialGrantDecision } from "@clew/capture-contracts";

export const CALL_PURPOSE_LABELS: Record<KnownCallPurpose, string> = {
  direct_chat: "直接对话",
  chat: "对话问答",
  research_chat: "研究问答",
  term_preview: "划词解释",
  document_explanation: "文档解释",
  document_translation: "文档翻译",
  node_naming: "节点命名",
  session_titling: "标题生成",
  term_marker_extraction: "术语提取",
  term_entity_verification: "术语核验",
  knowledge_cloud_grouping: "知识云图",
  learning_memory: "记忆提炼",
  learning_memory_selection: "记忆检索",
  query_reformulation: "检索改写",
  external_search: "外部检索",
  document_parsing: "文档解析",
  connection_test: "连通测试",
};

export const CALL_STATUS_META: Record<
  TokenUsageCallStatus,
  { label: string; tone: "success" | "danger" | "accent" | "neutral" }
> = {
  completed: { label: "已完成", tone: "success" },
  budget_stopped: { label: "额度封顶停止", tone: "accent" },
  aborted_estimated: { label: "已取消（按估结算）", tone: "accent" },
  local_rejected: { label: "本地拦截", tone: "neutral" },
  rejected: { label: "上游拒收", tone: "neutral" },
  failed: { label: "失败", tone: "danger" },
  unknown: { label: "待核对", tone: "danger" },
  started: { label: "进行中", tone: "accent" },
};

export function formatCallPurpose(purpose?: string | null, fallback = "—"): string {
  if (!purpose) return fallback;
  return (CALL_PURPOSE_LABELS as Record<string, string | undefined>)[purpose] ?? purpose;
}

export function getCallStatusMeta(status: string): { label: string; tone: "success" | "danger" | "accent" | "neutral" } {
  return (CALL_STATUS_META as Record<string, { label: string; tone: "success" | "danger" | "accent" | "neutral" } | undefined>)[status]
    ?? { label: status, tone: "neutral" };
}

export const TRIAL_GRANT_DECISION_META: Record<
  TrialGrantDecision,
  { label: string; tone: "success" | "danger" | "accent" | "neutral" }
> = {
  granted: { label: "已发体验额", tone: "success" },
  disabled_or_zero: { label: "未开放赠送", tone: "neutral" },
  already_claimed: { label: "已领取过", tone: "neutral" },
  pow_invalid: { label: "PoW 未通过", tone: "danger" },
  duplicate_device: { label: "重复设备", tone: "accent" },
  duplicate_fingerprint: { label: "重复指纹", tone: "accent" },
  ip_rate_limited: { label: "IP 窗口限额", tone: "accent" },
  subnet_rate_limited: { label: "网段窗口限额", tone: "accent" },
  challenge_rejected: { label: "挑战校验拒绝", tone: "danger" },
};

export function getTrialGrantDecisionMeta(decision?: string | null): { label: string; tone: "success" | "danger" | "accent" | "neutral" } | null {
  if (!decision) return null;
  return (TRIAL_GRANT_DECISION_META as Record<string, { label: string; tone: "success" | "danger" | "accent" | "neutral" } | undefined>)[decision]
    ?? { label: decision, tone: "neutral" };
}
