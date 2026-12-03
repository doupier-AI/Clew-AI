import { THINKING_VALUES, type ThinkingCapability, type ThinkingExecution, type ThinkingValue } from "@clew/capture-contracts";
import { isOfficialMimoEndpoint, type ModelCapabilityIdentity } from "./model-capabilities.js";

export function unknownThinkingCapability(): ThinkingCapability {
  return { status: "unknown", protocol: "unknown", values: ["provider_default"], defaultValue: "provider_default", canDisable: false,
    output: "none", source: "unverified", reason: "当前连接和模型的思考选项尚未确认，使用供应商默认行为。" };
}

/** Only an account's returned metadata establishes subscription effort choices. */
export function subscriptionThinkingCapability(entry: Record<string, any>): ThinkingCapability {
  const values = [...new Set<ThinkingValue>((Array.isArray(entry.supported_reasoning_levels) ? entry.supported_reasoning_levels : [])
    .flatMap((item: any) => {
      const value = item?.effort === "none" ? "off" : item?.effort;
      return THINKING_VALUES.includes(value) && value !== "provider_default" && value !== "on" ? [value] : [];
    }))];
  if (!values.length) return unknownThinkingCapability();
  const declaredDefault = entry.default_reasoning_level === "none" ? "off" : entry.default_reasoning_level;
  const balancedFallback = values.includes("medium")
    ? "medium"
    : values.includes("low")
      ? "low"
      : values.find((item) => item !== "off") ?? values[0];
  const defaultValue: ThinkingValue = values.includes(declaredDefault) && declaredDefault !== "off"
    ? declaredDefault
    : balancedFallback;
  return { status: "supported", protocol: "responses_reasoning", values, canDisable: values.includes("off"),
    defaultValue,
    output: entry.supports_reasoning_summaries === true && entry.supports_reasoning_summary_parameter === true ? "summary" : "none",
    source: "subscription_model_catalog", ...(!values.includes("off") ? { reason: "账号目录未提供关闭选项；低强度仍会思考。" } : {}) };
}

export function isAnthropicAdaptiveModel(model: string): boolean {
  const normalized = model.trim().toLowerCase();
  return /^claude-(?:fable|opus|sonnet|haiku)-5(?:[.-]|$)/.test(normalized)
    || /^claude-(?:opus|sonnet)-4-(?:6|7|8|9)(?:[.-]|$)/.test(normalized);
}

export function isAnthropicLegacyBudgetModel(model: string): boolean {
  const normalized = model.trim().toLowerCase();
  if (isAnthropicAdaptiveModel(normalized)) return false;
  return /^claude-(?:opus|sonnet|haiku)-4(?:[.-]|$)/.test(normalized) || /^claude-3-7-/.test(normalized);
}

export function isGeminiLevelModel(model: string): boolean {
  const normalized = model.trim().toLowerCase();
  return /^gemini-(?:3|4)(?:[.-]|$)/.test(normalized);
}

export function isGeminiLegacyProBudgetModel(model: string): boolean {
  const normalized = model.trim().toLowerCase();
  return /^gemini-2\.5-pro(?:[.-]|$)/.test(normalized);
}

export function isGeminiLegacyBudgetModel(model: string): boolean {
  const normalized = model.trim().toLowerCase();
  return /^gemini-2\.5(?:[.-]|$)/.test(normalized) && !isGeminiLegacyProBudgetModel(normalized);
}

export function resolveThinkingCapability(identity: ModelCapabilityIdentity): ThinkingCapability {
  let url: URL;
  try { url = new URL(identity.baseUrl); } catch { return unknownThinkingCapability(); }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) return unknownThinkingCapability();
  const providerId = identity.providerId.trim().toLowerCase();
  const model = identity.model.trim().toLowerCase();
  if (providerId === "deepseek" && identity.apiMode === "openai_chat_completions"
    && url.hostname === "api.deepseek.com" && ["", "/", "/v1", "/v1/"].includes(url.pathname)
    && ["deepseek-flash", "deepseek-v4-flash", "deepseek-v4-pro"].includes(model)) {
    return { status: "supported", protocol: "thinking_type", values: ["off", "low", "high", "max"], defaultValue: "low", canDisable: true,
      output: "reasoning_content", source: "https://api-docs.deepseek.com/guides/thinking_mode" };
  }
  if (identity.apiMode === "openai_chat_completions" && isOfficialMimoEndpoint(identity.baseUrl)
    && ["mimo-v2.5", "mimo-v2.5-pro", "mimo-v2.6-flash"].includes(model)) {
    return { status: "supported", protocol: "thinking_type", values: ["off", "on"], defaultValue: "off", canDisable: true,
      output: "reasoning_content", source: "clew:xiaomi-mimo-official-protocol" };
  }
  if (identity.apiMode === "anthropic_messages" && (providerId === "anthropic" || providerId === "custom-anthropic")) {
    const officialHost = providerId === "anthropic" && url.hostname === "api.anthropic.com";
    if (officialHost || providerId === "custom-anthropic") {
      if (isAnthropicAdaptiveModel(model)) {
        return {
          status: "supported",
          protocol: "anthropic_adaptive",
          values: ["off", "low", "medium", "high", "xhigh", "max"],
          defaultValue: "medium",
          canDisable: true,
          output: "reasoning_content",
          source: "https://docs.anthropic.com/en/docs/build-with-claude/adaptive-thinking",
        };
      }
      if (isAnthropicLegacyBudgetModel(model)) {
        return {
          status: "supported",
          protocol: "anthropic_budget",
          values: ["off", "low", "medium", "high"],
          defaultValue: "medium",
          canDisable: true,
          output: "reasoning_content",
          source: "https://docs.anthropic.com/en/docs/build-with-claude/extended-thinking",
        };
      }
    }
  }
  if (identity.apiMode === "gemini_generate_content" && providerId === "gemini"
    && url.hostname === "generativelanguage.googleapis.com") {
    if (isGeminiLevelModel(model)) {
      const highTier = /^gemini-4-(?:argon|carbon)$/.test(model) || /^gemini-3\.1-pro/.test(model);
      return {
        status: "supported",
        protocol: "gemini_level",
        values: highTier ? ["off", "low", "medium", "high", "xhigh"] : ["off", "minimal", "low", "medium", "high"],
        defaultValue: "medium",
        canDisable: true,
        output: "reasoning_content",
        source: "https://ai.google.dev/gemini-api/docs/thinking",
      };
    }
    if (isGeminiLegacyProBudgetModel(model)) {
      return {
        status: "supported",
        protocol: "gemini_budget",
        values: ["low", "medium", "high"],
        defaultValue: "medium",
        canDisable: false,
        output: "reasoning_content",
        source: "https://ai.google.dev/gemini-api/docs/thinking",
        reason: "Gemini 2.5 Pro 不支持关闭思考；低强度仍会思考。",
      };
    }
    if (isGeminiLegacyBudgetModel(model)) {
      return {
        status: "supported",
        protocol: "gemini_budget",
        values: ["off", "low", "medium", "high"],
        defaultValue: "medium",
        canDisable: true,
        output: "reasoning_content",
        source: "https://ai.google.dev/gemini-api/docs/thinking",
      };
    }
  }
  if (providerId === "openai" && url.hostname === "api.openai.com" && url.pathname.replace(/\/$/, "") === "/v1") {
    if (identity.apiMode === "openai_responses") {
      if (/^o(?:3|4)(?:[.-]|$)/.test(model)) {
        return {
          status: "supported",
          protocol: "responses_reasoning",
          values: ["low", "medium", "high"],
          defaultValue: "medium",
          canDisable: false,
          output: "summary",
          source: "https://platform.openai.com/docs/guides/reasoning",
          reason: "o3 / o4 模型不支持关闭思考；低强度仍会思考。",
        };
      }
      if (/^gpt-5(?:[.-]|$)/.test(model)) {
        return {
          status: "supported",
          protocol: "responses_reasoning",
          values: ["off", "low", "medium", "high"],
          defaultValue: "medium",
          canDisable: true,
          output: "summary",
          source: "https://platform.openai.com/docs/guides/reasoning",
        };
      }
    }
    if (["openai_responses", "openai_chat_completions"].includes(identity.apiMode)
      && ["gpt-4.1", "gpt-4.1-mini", "gpt-4.1-nano", "gpt-4o", "gpt-4o-mini"].includes(model)) {
      return { status: "unsupported", protocol: "not_applicable", values: ["off"], defaultValue: "off", canDisable: true,
        output: "none", source: "https://developers.openai.com/api/docs/models/gpt-4.1", reason: "此模型不提供思考模式。" };
    }
  }
  return unknownThinkingCapability();
}

export const ANTHROPIC_LEGACY_BUDGET_TOKENS: Record<string, number> = {
  low: 4_096,
  medium: 10_240,
  high: 24_576,
};

export const ANTHROPIC_MIN_VISIBLE_OUTPUT_TOKENS = 1_024;
export const LOW_QUOTA_THINKING_DISABLE_THRESHOLD = 2_048;

const GEMINI_LEGACY_BUDGET_TOKENS: Record<string, number> = {
  low: 2_048,
  medium: 8_192,
  high: 24_576,
};

export function anthropicBudgetForValue(value: ThinkingValue): number | undefined {
  if (value === "off" || value === "provider_default") return undefined;
  return ANTHROPIC_LEGACY_BUDGET_TOKENS[value] ?? 10_240;
}

/**
 * Hard protocol guard for `anthropic_budget`: guarantees `budget_tokens <= maxOutputTokens - 1_024`.
 * Steps down through lower supported tiers (`high -> medium -> low -> off`) when `maxOutputTokens`
 * is too tight to leave at least 1,024 visible output tokens.
 */
export function clampAnthropicBudgetThinking(
  control: ThinkingExecution,
  maxOutputTokens?: number,
): ThinkingExecution {
  const { value, capability } = control;
  if (
    capability.protocol !== "anthropic_budget"
    || !capability.values.includes(value)
    || value === "off"
    || value === "provider_default"
    || maxOutputTokens === undefined
    || !Number.isFinite(maxOutputTokens)
    || maxOutputTokens <= 0
  ) {
    return control;
  }
  const maxAllowedBudget = Math.floor(maxOutputTokens) - ANTHROPIC_MIN_VISIBLE_OUTPUT_TOKENS;
  const requestedBudget = anthropicBudgetForValue(value) ?? 10_240;
  if (requestedBudget <= maxAllowedBudget) return control;

  const orderedTiers: readonly ThinkingValue[] = ["high", "medium", "low"];
  const startIndex = orderedTiers.indexOf(value);
  const candidates: readonly ThinkingValue[] = startIndex >= 0 ? orderedTiers.slice(startIndex + 1) : ["medium", "low"];
  for (const candidate of candidates) {
    if (!capability.values.includes(candidate)) continue;
    const budget = anthropicBudgetForValue(candidate);
    if (budget !== undefined && budget <= maxAllowedBudget) {
      return { value: candidate, capability };
    }
  }
  if (capability.canDisable && capability.values.includes("off")) {
    return { value: "off", capability };
  }
  return control;
}

/**
 * Low-watermark ceiling guard (used by WebsiteMeter Layer-2 quota clamping):
 * - If `maxOutputTokens < 2_048`, disables thinking when supported (or drops to lowest supported tier)
 *   so shared reasoning cannot consume the entire clamped budget and produce an empty visible body.
 * - For `anthropic_budget`, enforces `budget_tokens <= maxOutputTokens - 1_024` (step down or disable).
 */
export function clampThinkingForBudgetCeiling(
  control: ThinkingExecution | undefined,
  maxOutputTokens: number | undefined,
): ThinkingExecution | undefined {
  if (!control || maxOutputTokens === undefined || !Number.isFinite(maxOutputTokens) || maxOutputTokens <= 0) {
    return control;
  }
  const { value, capability } = control;
  if (!capability.values.includes(value) || value === "off" || value === "provider_default" || capability.protocol === "not_applicable") {
    return control;
  }
  const ceiling = Math.floor(maxOutputTokens);
  if (ceiling < LOW_QUOTA_THINKING_DISABLE_THRESHOLD) {
    if (capability.canDisable && capability.values.includes("off")) {
      return { value: "off", capability };
    }
    const lowest = (["minimal", "low"] as const).find((tier) => capability.values.includes(tier));
    return lowest ? { value: lowest, capability } : control;
  }
  if (capability.protocol === "anthropic_budget") {
    return clampAnthropicBudgetThinking(control, ceiling);
  }
  return control;
}

/**
 * Provider-level thinking request fields (used by direct HTTP/OpenAI-compatible providers).
 * Hard protocol guard:
 * - Claude 5.x (anthropic_adaptive) NEVER emits legacy `budget_tokens`.
 * - Gemini 3.x/4.x (gemini_level) NEVER emits legacy numeric `thinkingBudget`.
 * - Claude legacy (anthropic_budget) enforces `budget_tokens <= maxOutputTokens - 1_024`.
 */
export function thinkingRequestFields(
  control?: ThinkingExecution,
  responses = false,
  maxOutputTokens?: number,
): Record<string, unknown> {
  if (!control) return {};
  const { value, capability } = control;
  if (!capability.values.includes(value)) throw new Error("thinking_unavailable");
  if (value === "provider_default" || capability.protocol === "not_applicable") return {};
  if (capability.protocol === "thinking_type" && !responses) return {
    thinking: { type: value === "off" ? "disabled" : "enabled" },
    ...(value !== "off" && value !== "on" ? { reasoning_effort: value } : {}),
  };
  if (capability.protocol === "anthropic_adaptive") {
    if (value === "off") return { thinking: { type: "disabled" } };
    const effort = value === "on" ? "medium" : value;
    return {
      thinking: { type: "adaptive", display: "summarized" },
      output_config: { effort },
    };
  }
  if (capability.protocol === "anthropic_budget") {
    const effective = clampAnthropicBudgetThinking(control, maxOutputTokens);
    if (effective.value === "off") return { thinking: { type: "disabled" } };
    return { thinking: { type: "enabled", budget_tokens: ANTHROPIC_LEGACY_BUDGET_TOKENS[effective.value] ?? 10_240 } };
  }
  if (capability.protocol === "gemini_level") {
    if (value === "off") {
      return capability.values.includes("minimal")
        ? { thinkingConfig: { thinkingLevel: "MINIMAL", includeThoughts: false } }
        : { thinkingConfig: { includeThoughts: false } };
    }
    const level = (value === "on" ? "medium" : value).toUpperCase();
    return { thinkingConfig: { thinkingLevel: level, includeThoughts: true } };
  }
  if (capability.protocol === "gemini_budget") {
    if (value === "off") return { thinkingConfig: { thinkingBudget: 0, includeThoughts: false } };
    return { thinkingConfig: { thinkingBudget: GEMINI_LEGACY_BUDGET_TOKENS[value] ?? 8_192, includeThoughts: true } };
  }
  const effort = value === "off" ? "none" : value === "on" ? "high" : value;
  if (capability.protocol === "responses_reasoning" || responses) return {
    reasoning: { effort, ...(value !== "off" && capability.output === "summary" ? { summary: "auto" } : {}) },
  };
  if (capability.protocol === "chat_reasoning_effort") return { reasoning_effort: effort };
  throw new Error("thinking_unavailable");
}

/** Provider options formatted for Vercel AI SDK v7 (`@ai-sdk/anthropic`, `@ai-sdk/google`, `@ai-sdk/openai`). */
export function aiSdkThinkingProviderOptions(
  control?: ThinkingExecution,
  maxOutputTokens?: number,
): { anthropic?: Record<string, unknown>; google?: Record<string, unknown>; openai?: Record<string, unknown> } {
  if (!control) return {};
  const { value, capability } = control;
  if (!capability.values.includes(value)) throw new Error("thinking_unavailable");
  if (value === "provider_default" || capability.protocol === "not_applicable") return {};

  if (capability.protocol === "anthropic_adaptive") {
    if (value === "off") return { anthropic: { thinking: { type: "disabled" } } };
    const effort = (value === "on" ? "medium" : value) as "low" | "medium" | "high" | "xhigh" | "max";
    return {
      anthropic: {
        thinking: { type: "adaptive", display: "summarized" },
        effort,
      },
    };
  }
  if (capability.protocol === "anthropic_budget") {
    const effective = clampAnthropicBudgetThinking(control, maxOutputTokens);
    if (effective.value === "off") return { anthropic: { thinking: { type: "disabled" } } };
    return {
      anthropic: {
        thinking: { type: "enabled", budgetTokens: ANTHROPIC_LEGACY_BUDGET_TOKENS[effective.value] ?? 10_240 },
      },
    };
  }
  if (capability.protocol === "gemini_level") {
    if (value === "off") {
      return {
        google: {
          thinkingConfig: capability.values.includes("minimal")
            ? { thinkingLevel: "minimal", includeThoughts: false }
            : { includeThoughts: false },
        },
      };
    }
    const thinkingLevel = (value === "on" ? "medium" : value) as "minimal" | "low" | "medium" | "high" | "xhigh";
    return { google: { thinkingConfig: { thinkingLevel, includeThoughts: true } } };
  }
  if (capability.protocol === "gemini_budget") {
    if (value === "off") return { google: { thinkingConfig: { thinkingBudget: 0, includeThoughts: false } } };
    return { google: { thinkingConfig: { thinkingBudget: GEMINI_LEGACY_BUDGET_TOKENS[value] ?? 8_192, includeThoughts: true } } };
  }
  if (capability.protocol === "responses_reasoning") {
    const effort = value === "off" ? "none" : value === "on" ? "high" : value;
    return {
      openai: {
        reasoningEffort: effort,
        ...(value !== "off" && capability.output === "summary" ? { reasoningSummary: "auto" } : {}),
      },
    };
  }
  return {};
}
