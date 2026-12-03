import type { ModelDisplayCapabilities, ProviderApiMode } from "@clew/capture-contracts";
import { resolveThinkingCapability } from "./thinking-control.js";

export type ThinkingProtocol = "openai_compatible" | "none";

export interface ModelCapabilityIdentity {
  providerId: string;
  apiMode: ProviderApiMode;
  baseUrl: string;
  model: string;
}

export interface ModelThinkingCapability {
  thinkingSupported: boolean;
  protocol: ThinkingProtocol;
}

export const OFFICIAL_MIMO_OPENAI_BASE_URL = "https://api.xiaomimimo.com/v1";

function parsedBaseUrl(value: string): URL | undefined {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) return undefined;
    url.pathname = url.pathname.replace(/\/+$/, "") || "/";
    return url;
  } catch {
    return undefined;
  }
}

function exactEndpoint(hostname: string, paths: readonly string[]): (url: URL) => boolean {
  return (url) => url.hostname.toLowerCase() === hostname && paths.includes(url.pathname.toLowerCase());
}

export function isOfficialMimoEndpoint(value: string): boolean {
  const url = parsedBaseUrl(value);
  if (!url || url.pathname.toLowerCase() !== "/v1") return false;
  const host = url.hostname.toLowerCase();
  return host === "api.xiaomimimo.com" || /^token-plan-[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.xiaomimimo\.com$/.test(host);
}

const DEEPSEEK_NATIVE_WEB_EXCLUDED_MODELS = new Set([
  "deepseek-flash",
  "deepseek-v4-flash",
  "deepseek-v4-flash-vision-exp",
  "deepseek-chat",
]);

/**
 * 判定 DeepSeek 模型是否支持 Responses 原生联网搜索（单一事实源）。
 * 排除会静默忽略 web_search 工具的 flash/chat 家族，仅放行已确认的官方 Pro 型号。
 */
export function supportsDeepSeekNativeWebSearch(model: string): boolean {
  const normalized = model.trim().toLowerCase();
  if (!normalized) return false;
  if (DEEPSEEK_NATIVE_WEB_EXCLUDED_MODELS.has(normalized) || /(?:^|-)(?:flash|chat)(?:-|$)/i.test(normalized)) {
    return false;
  }
  return /^deepseek-v(?:[4-9]|[1-9]\d+)(?:\.\d+)?-pro(?:$|[-.])/i.test(normalized);
}

/** 静态规则判定模型是否具备供应商原生联网搜索能力（零探测请求）。 */
export function supportsNativeWebSearch(identity: ModelCapabilityIdentity): boolean {
  const url = parsedBaseUrl(identity.baseUrl);
  if (!url) return false;
  const providerId = identity.providerId.trim().toLowerCase();
  if (providerId === "deepseek") {
    return exactEndpoint("api.deepseek.com", ["/", "/v1"])(url) && supportsDeepSeekNativeWebSearch(identity.model);
  }
  if (providerId === "openai") {
    return identity.apiMode === "openai_responses" && exactEndpoint("api.openai.com", ["/v1"])(url);
  }
  if (providerId === "openai-chatgpt-plan" || providerId === "openai-codex-subscription") {
    return exactEndpoint("api.openai.com", ["/v1"])(url) || url.hostname.toLowerCase() === "chatgpt.com";
  }
  return false;
}

/**
 * 静态轻量能力标签：仅识别「视觉理解（小眼睛）」与「图片生成（相册）」。
 * 优先采用供应商元数据（如 OpenRouter architecture），缺省时按主流模型族静态规则匹配。
 */
export function resolveModelDisplayCapabilities(
  providerId: string,
  modelId: string,
  metadata?: { inputModalities?: readonly string[]; outputModalities?: readonly string[] },
): ModelDisplayCapabilities {
  const id = modelId.trim().toLowerCase();
  const provider = providerId.trim().toLowerCase();
  const metaVision = metadata?.inputModalities?.some((item) => item.toLowerCase().includes("image"));
  const metaImageGen = metadata?.outputModalities?.some((item) => item.toLowerCase().includes("image"));

  const imageGeneration = metaImageGen ?? (
    /(?:^|[/:-])(?:dall-e|gpt-image|imagen|cogview|wanx|flux|stable-diffusion|sdxl|kolors|janus|midjourney|recraft|ideogram|seedream)/.test(id)
    || /image-generation|image-preview|image-gen/.test(id)
  );

  const vision = metaVision ?? (
    !imageGeneration && (
      /(?:vision|-vl\b|vl-|vl\d|qvq|omni|pixtral|llava|internvl|minicpm-v|step-1v|glm-4v|glm-4\.5v|glm-4\.6v)/.test(id)
      || (["openai", "openai-chatgpt-plan", "openai-codex-subscription"].includes(provider)
        && /(?:^|\/)(?:gpt-4o|gpt-4\.1|gpt-4\.5|gpt-5|gpt-6|o3|o4|chatgpt-4o)/.test(id))
      || ((provider === "anthropic" || provider === "custom-anthropic" || /(?:^|\/)claude-/.test(id))
        && /(?:^|\/)claude-(?:3|4|5|fable|sonnet|opus|haiku)/.test(id))
      || ((provider === "gemini" || /(?:^|\/)gemini-/.test(id))
        && /(?:^|\/)gemini-(?:1\.5|2|3|4)/.test(id))
      || /(?:^|\/)kimi-k2\.5/.test(id)
    )
  );

  return { vision: Boolean(vision), imageGeneration: Boolean(imageGeneration) };
}

/** 解析当前模型是否支持思考控制（直接基于静态规则与官方协议）。 */
export function resolveModelThinkingCapability(identity: ModelCapabilityIdentity): ModelThinkingCapability {
  const control = resolveThinkingCapability(identity);
  if (control.status === "supported") {
    return { thinkingSupported: true, protocol: "openai_compatible" };
  }
  const url = parsedBaseUrl(identity.baseUrl);
  const model = identity.model.trim().toLowerCase();
  const providerId = identity.providerId.trim().toLowerCase();
  if (url && identity.apiMode === "openai_chat_completions") {
    if (providerId === "deepseek" && exactEndpoint("api.deepseek.com", ["/", "/v1"])(url)
      && ["deepseek-v4-pro", "deepseek-flash", "deepseek-v4-flash"].includes(model)) {
      return { thinkingSupported: true, protocol: "openai_compatible" };
    }
    if (isOfficialMimoEndpoint(url.toString()) && ["mimo-v2.5", "mimo-v2.5-pro", "mimo-v2.6-flash"].includes(model)) {
      return { thinkingSupported: true, protocol: "openai_compatible" };
    }
  }
  return { thinkingSupported: false, protocol: "none" };
}
