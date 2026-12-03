import { useCallback, useEffect, useState } from "react";
import type {
  ModelCatalogView,
  ModelPurpose,
  ModelRoutingView,
  ProviderDefinition,
  ProviderProfile,
  ProviderProfileInput,
  ThinkingValue,
} from "@clew/capture-contracts";
import { useServices } from "../../app/services";
import { WEBSITE_USAGE_EVENT } from "../auth/website-session";
import { notifyAiConfigurationChanged } from "../research-session/ai-configuration-events";

export type AiModelSettingsState =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | {
      kind: "ready";
      catalog: ProviderDefinition[];
      profiles: ProviderProfile[];
      modelCatalog: ModelCatalogView;
      routing: ModelRoutingView;
    };

/**
 * 共享模型与供应商设置数据钩子：
 * 供设置弹窗「模型」「供应商与密钥」「联网搜索」共用，统一管理供应商凭据、可用模型开关与三槽位分配。
 */
export function useAiModelSettingsData() {
  const { api } = useServices();
  const [state, setState] = useState<AiModelSettingsState>({ kind: "loading" });
  const [reloadNonce, setReloadNonce] = useState(0);
  const [pendingId, setPendingId] = useState<string | undefined>(undefined);
  const [refreshingCatalog, setRefreshingCatalog] = useState(false);
  const [actionError, setActionError] = useState<string | undefined>(undefined);

  const load = useCallback(async (refresh = false) => {
    setState((current) => (current.kind === "ready" ? current : { kind: "loading" }));
    try {
      const [catalog, profiles, modelCatalog, routing] = await Promise.all([
        api.getProviderCatalog(),
        api.listProviderProfiles(),
        api.getModelCatalog(refresh).catch(() => ({ connections: [] })),
        api.getModelRouting?.().catch(() => ({ routes: [] })) ?? Promise.resolve({ routes: [] }),
      ]);
      setState({ kind: "ready", catalog, profiles, modelCatalog, routing });
    } catch (error) {
      setState({ kind: "error", message: error instanceof Error ? error.message : "加载模型设置失败" });
    }
  }, [api]);

  useEffect(() => {
    void load(false);
  }, [load, reloadNonce]);

  const reload = useCallback(() => setReloadNonce((nonce) => nonce + 1), []);

  const notifyAiChanged = useCallback(() => {
    if (typeof window !== "undefined") {
      window.dispatchEvent(new Event(WEBSITE_USAGE_EVENT));
    }
    if (typeof api.getAiConfiguration !== "function") return;
    void api.getAiConfiguration().then(notifyAiConfigurationChanged).catch(() => undefined);
  }, [api]);

  const refreshCatalog = useCallback(async () => {
    setRefreshingCatalog(true);
    setActionError(undefined);
    try {
      const nextCatalog = await api.getModelCatalog(true);
      setState((current) => (current.kind === "ready" ? { ...current, modelCatalog: nextCatalog } : current));
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : "刷新模型目录失败，请重试");
    } finally {
      setRefreshingCatalog(false);
    }
  }, [api]);

  const runAction = useCallback(
    async (id: string, action: () => Promise<unknown>, refreshAfter = false) => {
      setActionError(undefined);
      setPendingId(id);
      try {
        await action();
        await load(refreshAfter);
        notifyAiChanged();
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : "操作失败，请重试";
        setActionError(message);
        throw cause;
      } finally {
        setPendingId(undefined);
      }
    },
    [load, notifyAiChanged],
  );

  const handleSaveProvider = useCallback(
    (input: ProviderProfileInput) => runAction(input.id ?? input.providerId, () => api.saveProviderProfile(input), true),
    [api, runAction],
  );

  const handleDeleteProvider = useCallback(
    (id: string) => runAction(id, () => api.deleteProviderProfile(id), false),
    [api, runAction],
  );

  const handleToggleProviderEnabled = useCallback(
    (profile: ProviderProfile) => runAction(profile.id, () => api.setProviderProfileEnabled(profile.id, !profile.enabled), false),
    [api, runAction],
  );

  const handleToggleModelEnabled = useCallback(
    async (connectionId: string, modelId: string, enabled: boolean) => {
      if (state.kind !== "ready") return;
      const connection = state.modelCatalog.connections.find((item) => item.connectionId === connectionId);
      if (!connection || connection.managedBy === "platform") return;
      const currentEnabled = connection.models.filter((item) => item.enabled).map((item) => item.modelId);
      const nextEnabled = enabled
        ? [...new Set([...currentEnabled, modelId])]
        : currentEnabled.filter((item) => item !== modelId);

      // Optimistic local update for crisp toggle feedback
      setState((current) => {
        if (current.kind !== "ready") return current;
        return {
          ...current,
          modelCatalog: {
            connections: current.modelCatalog.connections.map((conn) =>
              conn.connectionId !== connectionId
                ? conn
                : {
                    ...conn,
                    models: conn.models.map((item) =>
                      item.modelId === modelId ? { ...item, enabled } : item,
                    ),
                  },
            ),
          },
        };
      });

      setActionError(undefined);
      setPendingId(`${connectionId}:${modelId}`);
      try {
        await api.setProviderProfileEnabledModels(connectionId, nextEnabled);
        await load(false);
        notifyAiChanged();
      } catch (cause) {
        setActionError(cause instanceof Error ? cause.message : "更新模型状态失败，请重试");
        await load(false);
      } finally {
        setPendingId(undefined);
      }
    },
    [api, load, notifyAiChanged, state],
  );

  const handleAddManualModel = useCallback(
    async (connectionId: string, modelId: string) => {
      const trimmed = modelId.trim();
      if (!trimmed) return;
      await runAction(`manual:${connectionId}`, () => api.addManualModel({ connectionId, modelId: trimmed }), false);
    },
    [api, runAction],
  );

  const handleRoutingChange = useCallback(
    async (purpose: ModelPurpose, profileId: string | null, modelId?: string, thinking?: ThinkingValue) => {
      if (!api.setModelRouting) throw new Error("当前客户端不支持模型分配");
      setActionError(undefined);
      setPendingId(`routing:${purpose}`);
      try {
        const next = await (
          thinking === undefined
            ? api.setModelRouting(purpose, profileId, modelId)
            : api.setModelRouting(purpose, profileId, modelId, thinking)
        );
        setState((current) => (current.kind === "ready" ? { ...current, routing: next } : current));
        notifyAiChanged();
      } catch (cause) {
        setActionError(cause instanceof Error ? cause.message : "模型分配未保存，请重试");
        throw cause;
      } finally {
        setPendingId(undefined);
      }
    },
    [api, notifyAiChanged],
  );

  return {
    state,
    reload,
    notifyAiChanged,
    refreshCatalog,
    refreshingCatalog,
    pendingId,
    actionError,
    handleSaveProvider,
    handleDeleteProvider,
    handleToggleProviderEnabled,
    handleToggleModelEnabled,
    handleAddManualModel,
    handleRoutingChange,
  };
}
