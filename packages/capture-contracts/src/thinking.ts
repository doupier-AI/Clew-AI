export const THINKING_VALUES = ["off", "on", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "provider_default"] as const;
export type ThinkingValue = typeof THINKING_VALUES[number];
export type ThinkingProtocol =
  | "thinking_type"
  | "responses_reasoning"
  | "chat_reasoning_effort"
  | "anthropic_adaptive"
  | "anthropic_budget"
  | "gemini_level"
  | "gemini_budget"
  | "not_applicable"
  | "unknown";
export interface ThinkingCapability {
  status: "supported" | "unsupported" | "unknown";
  protocol: ThinkingProtocol;
  values: ThinkingValue[];
  defaultValue: ThinkingValue;
  canDisable: boolean;
  output: "reasoning_content" | "summary" | "none";
  source: string;
  reason?: string;
}
export interface ThinkingExecution {
  value: ThinkingValue;
  capability: ThinkingCapability;
}
export const THINKING_LABELS: Record<ThinkingValue, string> = {
  off: "关闭", on: "开启", minimal: "最低", low: "低", medium: "中", high: "高",
  xhigh: "很高", max: "最高", ultra: "超高", provider_default: "供应商默认（能力未确认）",
};
export function validateThinkingValue(value: unknown): asserts value is ThinkingValue {
  if (!THINKING_VALUES.includes(value as ThinkingValue)) throw new Error("Invalid thinking option");
}
export function normalizeThinkingValue(value: ThinkingValue | undefined, capability: ThinkingCapability): ThinkingValue {
  return value && capability.values.includes(value) ? value : capability.defaultValue;
}
export function thinkingIsEnabled(value: ThinkingValue): boolean {
  return value !== "off" && value !== "provider_default";
}
