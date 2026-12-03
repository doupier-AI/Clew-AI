import { EXTERNAL_SEARCH_SERVICES, WEB_SEARCH_PROVIDER_LABELS, type AiRouteConfigurationView, type ExternalServiceId, type WebSearchProviderId, type WebSearchSelection } from "@clew/capture-contracts";
import { supportsDeepSeekNativeWebSearch } from "@clew/model-gateway";

export function officialDeepSeekSearch(profile?: { providerId: string; baseUrl: string }): boolean {
  if (profile?.providerId !== "deepseek") return false;
  try {
    const url = new URL(profile.baseUrl);
    return url.protocol === "https:" && url.host === "api.deepseek.com" && !url.username && !url.password
      && !url.search && !url.hash && ["", "/v1"].includes(url.pathname.replace(/\/+$/, ""));
  } catch { return false; }
}

/** Resolve once at submission; execution only consumes the persisted decision. */
export function resolveWebSearchRoute(input: {
  selection: WebSearchSelection;
  provider: string;
  model: string;
  nativeAvailable: boolean;
  deepseekAvailable: boolean;
  configuredServices: readonly ExternalServiceId[];
}): NonNullable<AiRouteConfigurationView["webSearch"]> {
  const external = (provider: WebSearchProviderId): NonNullable<AiRouteConfigurationView["webSearch"]> => ({
    available: true, route: provider === "tavily" ? "tavily_context" : "external_context", searchProvider: provider, fallbackAvailable: false,
  });
  const nativeAvailable = input.nativeAvailable && (input.provider !== "deepseek"
    || (input.deepseekAvailable && supportsDeepSeekNativeWebSearch(input.model)));
  if (input.selection === "provider_native") return nativeAvailable
    ? { available: true, route: "provider_native", fallbackAvailable: false }
    : { available: false, fallbackAvailable: false, unavailableReason: "当前模型没有可用的原生搜索，请选择支持原生搜索的模型或第三方搜索服务。" };
  if (input.selection !== "auto") {
    const available = input.selection === "deepseek" ? input.deepseekAvailable : input.configuredServices.includes(input.selection);
    return available ? external(input.selection) : { available: false, fallbackAvailable: false,
      unavailableReason: input.selection === "deepseek" ? "DeepSeek Search 需要当前聊天路由使用已配置凭证的 DeepSeek 官方档案。" : `请先配置 ${WEB_SEARCH_PROVIDER_LABELS[input.selection]} 凭证。` };
  }
  const fallbackProvider = input.deepseekAvailable ? "deepseek" : EXTERNAL_SEARCH_SERVICES.find(id => input.configuredServices.includes(id));
  // Responses web_search is only supported for verified DeepSeek Pro models. Flash/Chat
  // ignore the tool; an older persisted capability probe cannot override this.
  if (nativeAvailable) return {
    available: true, route: "provider_native",
    fallbackAvailable: Boolean(fallbackProvider), ...(fallbackProvider ? { fallbackProvider } : {}),
  };
  return fallbackProvider ? external(fallbackProvider) : { available: false, fallbackAvailable: false,
    unavailableReason: "当前模型没有可用原生搜索，请在联网搜索设置中配置搜索服务。" };
}
