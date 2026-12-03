import { useEffect, useState } from "react";
import type { AiConfigurationView, AiRouteConfigurationView, ModelSelection } from "@clew/capture-contracts";
import { useServices } from "../../app/services";
import { AI_CONFIGURATION_CHANGED_EVENT } from "./ai-configuration-events";

export type AiRouteCapabilityState =
  | { kind: "loading" }
  | { kind: "ready"; route: AiRouteConfigurationView; mode?: AiConfigurationView["mode"]; modelError?: string }
  | { kind: "failed" };

export function useAiRouteConfiguration(purpose: "chat" | "auxiliary", selection?: ModelSelection): AiRouteCapabilityState {
  const { api } = useServices();
  const [state, setState] = useState<AiRouteCapabilityState>({ kind: "loading" });

  useEffect(() => {
    let cancelled = false;
    const apply = (config: AiConfigurationView) => {
      if (cancelled) return;
      const route = config.routes[purpose];
      setState({ kind: "ready", route, mode: config.mode, modelError: config.modelError });
    };
    const refresh = () => {
      setState({ kind: "loading" });
      Promise.resolve().then(() => api.getAiConfiguration(selection)).then(apply).catch(() => {
        if (!cancelled) setState({ kind: "failed" });
      });
    };
    const onChanged = (event: Event) => {
      const detail = (event as CustomEvent<AiConfigurationView | undefined>).detail;
      if (!selection && detail?.routes) apply(detail);
      else refresh();
    };
    window.addEventListener(AI_CONFIGURATION_CHANGED_EVENT, onChanged);
    refresh();
    return () => {
      cancelled = true;
      window.removeEventListener(AI_CONFIGURATION_CHANGED_EVENT, onChanged);
    };
  }, [api, purpose, selection?.connectionId, selection?.modelId]);

  return state;
}
