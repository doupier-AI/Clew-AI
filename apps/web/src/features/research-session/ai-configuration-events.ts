import type { AiConfigurationView } from "@clew/capture-contracts";

export const AI_CONFIGURATION_CHANGED_EVENT = "clew:ai-configuration-changed";

export function notifyAiConfigurationChanged(config: AiConfigurationView): void {
  window.dispatchEvent(new CustomEvent<AiConfigurationView>(AI_CONFIGURATION_CHANGED_EVENT, { detail: config }));
}
