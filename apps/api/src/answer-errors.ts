import { LOCAL_POLICY_ERROR_CODES, type LocalPolicyErrorCode, type ResearchTaskError } from "@clew/capture-contracts";
import { ChatGptPlanHttpError, ChatGptPlanStreamError, CodexProtocolError, ModelProviderHttpError } from "@clew/model-gateway";
import { ChatGptPlanConnectionError } from "./chatgpt-plan-connection.js";

/** Carry only the already-public failure from the shared runner into a preview. */
export class AnswerExecutionError extends Error {
  constructor(readonly failure: ResearchTaskError) { super(failure.message); }
}

const LOCAL_POLICY_CODE_SET = new Set<string>(LOCAL_POLICY_ERROR_CODES);

export const LOCAL_POLICY_FAILURE_MAPPING: Record<
  LocalPolicyErrorCode,
  { code: ResearchTaskError["code"]; fallbackMessage: string; fatalInTools: boolean }
> = {
  quota_exhausted: {
    code: "quota_exhausted",
    fallbackMessage: "免费体验额度已用完或不足本次回答，请在设置中配置个人 API Key。",
    fatalInTools: true,
  },
  budget_stopped: {
    code: "quota_exhausted",
    fallbackMessage: "免费体验额度已用完，本次生成已停止，请在设置中配置个人 API Key。",
    fatalInTools: true,
  },
  background_quota_skipped: {
    code: "quota_exhausted",
    fallbackMessage: "免费体验额度不足，已跳过后台辅助任务。",
    fatalInTools: true,
  },
  platform_model_unavailable: {
    code: "quota_exhausted",
    fallbackMessage: "平台模型或价格配置暂不可用，请在设置中配置个人 API Key。",
    fatalInTools: true,
  },
};

export function extractLocalPolicyErrorCode(error: unknown): LocalPolicyErrorCode | undefined {
  if (error instanceof ModelProviderHttpError && error.code && LOCAL_POLICY_CODE_SET.has(error.code)) {
    return error.code as LocalPolicyErrorCode;
  }
  const code = (error as { code?: unknown } | undefined)?.code;
  if (typeof code === "string" && LOCAL_POLICY_CODE_SET.has(code)) {
    return code as LocalPolicyErrorCode;
  }
  return undefined;
}

export function isLocalPolicyError(error: unknown): boolean {
  const status = (error as { status?: unknown } | undefined)?.status;
  return extractLocalPolicyErrorCode(error) !== undefined
    || (error instanceof ModelProviderHttpError && error.status === 402)
    || status === 402;
}

export function subscriptionAnswerFailure(error: unknown): ResearchTaskError | undefined {
  const localPolicyCode = extractLocalPolicyErrorCode(error);
  if (localPolicyCode && error instanceof ModelProviderHttpError && error.status === 402) {
    const mapped = LOCAL_POLICY_FAILURE_MAPPING[localPolicyCode];
    return {
      code: mapped.code,
      message: error.message || mapped.fallbackMessage,
    };
  }
  if (error instanceof ChatGptPlanConnectionError) return { code: "model_route_unavailable", message: error.message };
  if (error instanceof CodexProtocolError) {
    if (
      error.status === 401
      || ["invalid_grant", "invalid_refresh_token", "refresh_token_reused", "unauthorized"].includes(error.code ?? "")
      || /重新授权|连接已变更或失效/.test(error.message)
    ) {
      return {
        code: "model_route_unavailable",
        message: "Codex 订阅授权不可用，请在模型设置中检查账号并重新连接。",
      };
    }
    if (error.status === 429) {
      return {
        code: "provider_error",
        message: "Codex 订阅请求受到限流，请稍后重试。",
      };
    }
    return {
      code: "provider_error",
      message: error.message || "Codex 订阅请求失败，请稍后重试。",
    };
  }
  if (!(error instanceof ChatGptPlanHttpError || error instanceof ChatGptPlanStreamError)) return undefined;
  if (error.code === "subscription_sharing_usage_limit_exceeded") return {
    code: "provider_error", message: "ChatGPT 订阅用量已达上限，请等待额度恢复或选择其他模型渠道后重新提交。",
  };
  if ((error instanceof ChatGptPlanHttpError && error.status === 401)
    || error.code === "subscription_sharing_invalid_user" || error.code === "subscription_sharing_user_not_eligible") return {
    code: "model_route_unavailable", message: "ChatGPT 订阅授权不可用，请在模型设置中检查账号并重新连接。",
  };
  if (error.code === "subscription_sharing_unsupported_capability" || error.code === "subscription_sharing_route_not_supported") return {
    code: "web_search_unavailable", message: "当前 ChatGPT 订阅账号或模型不支持所请求的能力，请选择其他搜索服务或模型。",
  };
  if (error.code === "web_search_unconfirmed") return {
    code: "web_search_unavailable", message: "ChatGPT 没有完成可确认的原生搜索，请重试或选择其他搜索服务。",
  };
  if (error instanceof ChatGptPlanHttpError && error.status === 429) return {
    code: "provider_error", message: "ChatGPT 订阅请求受到限流，请稍后重试。",
  };
  return undefined;
}

export function subscriptionModelAccessFailed(error: unknown): boolean {
  const failure = subscriptionAnswerFailure(error);
  return Boolean(failure && failure.code !== "web_search_unavailable");
}

/** 识别平台免费额度拦截后台辅助任务时抛出的静默跳过错误，避免写入误导性失败态。 */
export function isBackgroundQuotaSkippedError(error: unknown): boolean {
  const details = error as { code?: string; cause?: { code?: string } } | undefined;
  return details?.code === "background_quota_skipped" || details?.cause?.code === "background_quota_skipped";
}
