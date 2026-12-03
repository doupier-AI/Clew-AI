import { useMemo, useState, type FormEvent } from "react";
import {
  type ModelCatalogConnection,
  type ModelCatalogEntry,
  type ProviderDefinition,
  type ProviderProfile,
  type ThinkingValue,
} from "@clew/capture-contracts";
import { useServices } from "../../app/services";
import { isWebsiteMode } from "../auth/website-session";
import { useWebsiteAccount } from "../auth/WebsiteSession";
import {
  ConfirmDialog,
  Icon,
  IconButton,
  PageHeader,
  Select,
  StatusBadge,
  Switch,
  type SelectOption,
} from "../../components/ui";
import { ChatGptPlanSettingsSection } from "./ChatGptPlanSettingsSection";
import { CodexSettingsSection } from "./CodexSettingsSection";
import { WebSearchSettingsSection } from "./WebSearchSettingsSection";
import { useAiModelSettingsData } from "./useAiModelSettingsData";

type SharedAiData = ReturnType<typeof useAiModelSettingsData>;

const THINKING_VALUE_LABELS: Record<ThinkingValue, string> = {
  off: "关闭",
  on: "开启",
  minimal: "极低",
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "极高",
  max: "最高",
  ultra: "极致",
  provider_default: "供应商默认",
};

function thinkingOptionLabel(value: ThinkingValue): string {
  return THINKING_VALUE_LABELS[value] ?? value;
}

const SUBSCRIPTION_PROVIDERS = new Set(["openai-chatgpt-plan", "openai-codex-subscription"]);

const PROVIDER_DISPLAY_LABELS: Record<string, string> = {
  deepseek: "DeepSeek",
  openai: "OpenAI",
  gemini: "Google Gemini",
  anthropic: "Anthropic",
  dashscope: "阿里云百炼",
  moonshot: "Kimi（月之暗面）",
  zhipu: "智谱 GLM",
  siliconflow: "硅基流动",
  custom: "自定义 OpenAI 兼容",
  "custom-anthropic": "自定义 Anthropic 兼容",
};

function providerLabel(definition: ProviderDefinition): string {
  return PROVIDER_DISPLAY_LABELS[definition.id] ?? definition.label;
}

function encodeModelChoice(connectionId: string, modelId: string): string {
  return JSON.stringify([connectionId, modelId]);
}

function decodeModelChoice(value: string): { connectionId: string; modelId: string } | undefined {
  if (!value) return undefined;
  try {
    const parsed = JSON.parse(value);
    if (Array.isArray(parsed) && typeof parsed[0] === "string" && typeof parsed[1] === "string") {
      return { connectionId: parsed[0], modelId: parsed[1] };
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function ModelCapabilityIcons({ entry }: { entry: ModelCatalogEntry }) {
  const vision = entry.capabilities?.vision === true;
  const imageGeneration = entry.capabilities?.imageGeneration === true;
  if (!vision && !imageGeneration) return null;
  return (
    <span className="model-cap-icons">
      {vision ? (
        <span className="model-cap-icon" title="支持视觉理解" aria-label="支持视觉理解">
          <Icon name="eye" size={14} />
        </span>
      ) : null}
      {imageGeneration ? (
        <span className="model-cap-icon" title="支持图片生成" aria-label="支持图片生成">
          <Icon name="image" size={14} />
        </span>
      ) : null}
    </span>
  );
}

/**
 * 「模型」面板（对标 Explore 模型管理 + Hermes 模型页）：
 * 1. 上方：对话默认模型 + 辅助模型（通用辅助模型 + 文档翻译模型）
 * 2. 下方：按已配置供应商分组的可用模型开关列表（带视觉小眼睛 / 生图相册图标），开关启用即自动出现在聊天选择器
 */
export function ModelsSettingsPanel({
  data,
  onGoToProviders,
}: {
  data: SharedAiData;
  onGoToProviders?: () => void;
}) {
  const [search, setSearch] = useState("");
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [manualOpen, setManualOpen] = useState<Record<string, boolean>>({});
  const [manualInput, setManualInput] = useState<Record<string, string>>({});
  const [routingError, setRoutingError] = useState<string>();

  const ready = data.state.kind === "ready" ? data.state : undefined;

  const activeConnections = useMemo<ModelCatalogConnection[]>(() => {
    if (!ready) return [];
    return ready.modelCatalog.connections.filter((conn) => conn.enabled && conn.credentialConfigured);
  }, [ready]);

  const enabledModelOptions = useMemo<SelectOption[]>(() => {
    const list: SelectOption[] = [];
    for (const conn of activeConnections) {
      for (const entry of conn.models) {
        if (!entry.enabled) continue;
        list.push({
          value: encodeModelChoice(conn.connectionId, entry.modelId),
          label: `${entry.modelId} · ${conn.displayName}`,
          group: conn.displayName,
        });
      }
    }
    return list;
  }, [activeConnections]);

  if (data.state.kind === "loading") {
    return (
      <div className="settings-card" role="status">
        <p className="settings-note">正在读取模型配置…</p>
      </div>
    );
  }

  if (data.state.kind === "error") {
    return (
      <div className="settings-card">
        <p className="settings-banner settings-banner--error" role="alert">{data.state.message}</p>
        <div>
          <button type="button" className="clew-ui-btn clew-ui-btn--secondary" onClick={data.reload}>
            重试
          </button>
        </div>
      </div>
    );
  }

  const chatRoute = data.state.routing.routes.find((r) => r.purpose === "chat");
  const auxiliaryRoute = data.state.routing.routes.find((r) => r.purpose === "auxiliary");
  const translationRoute = data.state.routing.routes.find((r) => r.purpose === "translation");

  const firstEnabledOption = enabledModelOptions[0]?.value ?? "";
  const chatValue = chatRoute
    ? encodeModelChoice(chatRoute.profileId, chatRoute.modelId ?? activeConnections.find((c) => c.connectionId === chatRoute.profileId)?.models.find((m) => m.enabled)?.modelId ?? "")
    : firstEnabledOption;
  const auxiliaryValue = auxiliaryRoute
    ? encodeModelChoice(auxiliaryRoute.profileId, auxiliaryRoute.modelId ?? "")
    : "";
  const translationValue = translationRoute
    ? encodeModelChoice(translationRoute.profileId, translationRoute.modelId ?? "")
    : "";

  const translationEntry = translationRoute
    ? activeConnections
        .find((c) => c.connectionId === translationRoute.profileId)
        ?.models.find((m) => m.modelId === translationRoute.modelId)
    : undefined;
  const translationThinkingCap = translationEntry?.thinkingCapability;
  const translationThinkingValues = translationThinkingCap && translationThinkingCap.values.length > 1
    ? translationThinkingCap.values
    : undefined;
  const currentTranslationThinking: ThinkingValue = data.state.routing.translationThinking ?? "off";

  const query = search.trim().toLowerCase();

  const applyRoute = async (purpose: "chat" | "auxiliary" | "translation", rawValue: string) => {
    setRoutingError(undefined);
    try {
      if (!rawValue) {
        await data.handleRoutingChange(purpose, null);
        return;
      }
      const decoded = decodeModelChoice(rawValue);
      if (!decoded) return;
      await data.handleRoutingChange(purpose, decoded.connectionId, decoded.modelId);
    } catch (cause) {
      setRoutingError(cause instanceof Error ? cause.message : "模型分配未保存，请重试");
    }
  };

  return (
    <div className="settings-stack">
      {/* 1. 对话与辅助模型 */}
      <section className="settings-card" aria-label="对话与辅助模型">
        <div className="settings-card__head">
          <div>
            <h3 className="settings-card__title">对话与辅助模型</h3>
            <p className="settings-card__desc">
              下方开启的模型都会直接出现在聊天页的模型选择器中，随时切换；这里只需指定新会话默认值与辅助模型。
            </p>
          </div>
        </div>

        <div className="settings-rows">
          <div className="settings-row">
            <div className="settings-row__meta">
              <span className="settings-row__label">默认对话模型</span>
              <p className="settings-row__hint">新建会话时默认使用；对话过程中可随时在输入框左下角切换其他已启用模型。</p>
            </div>
            <div className="settings-row__control">
              <Select
                id="model-slot-chat"
                ariaLabel="默认对话模型"
                value={chatValue}
                placeholder="请先配置供应商并启用模型"
                options={enabledModelOptions}
                disabled={enabledModelOptions.length === 0 || data.pendingId === "routing:chat"}
                onChange={(next) => void applyRoute("chat", next)}
              />
            </div>
          </div>

          <div className="settings-row">
            <div className="settings-row__meta">
              <span className="settings-row__label">通用辅助模型</span>
              <p className="settings-row__hint">用于会话标题、章节上下文、弱标记抽取、脑云聚类与学习记忆等后台任务。</p>
            </div>
            <div className="settings-row__control">
              <Select
                id="model-slot-auxiliary"
                ariaLabel="通用辅助模型"
                value={auxiliaryValue}
                options={[
                  { value: "", label: "跟随默认对话模型" },
                  ...enabledModelOptions,
                ]}
                disabled={enabledModelOptions.length === 0 || data.pendingId === "routing:auxiliary"}
                onChange={(next) => void applyRoute("auxiliary", next)}
              />
            </div>
          </div>

          <div className="settings-row">
            <div className="settings-row__meta">
              <span className="settings-row__label">文档翻译模型</span>
              <p className="settings-row__hint">精读文档整篇翻译专用；建议选择高并发、关闭思考的轻量模型以节省费用。</p>
            </div>
            <div className="settings-row__control">
              <div className="settings-row__inline">
                <div style={{ flex: "1 1 200px", minWidth: 0 }}>
                  <Select
                    id="model-slot-translation"
                    ariaLabel="文档翻译模型"
                    value={translationValue}
                    options={[
                      { value: "", label: "未配置（使用前需指定）" },
                      ...enabledModelOptions,
                    ]}
                    disabled={enabledModelOptions.length === 0 || data.pendingId === "routing:translation"}
                    onChange={(next) => void applyRoute("translation", next)}
                  />
                </div>
                {translationRoute && translationThinkingValues ? (
                  <div style={{ flex: "0 0 132px" }}>
                    <Select
                      id="model-slot-translation-thinking"
                      ariaLabel="翻译思考档位"
                      value={translationThinkingValues.includes(currentTranslationThinking) ? currentTranslationThinking : translationThinkingValues[0]!}
                      options={translationThinkingValues.map((value) => ({
                        value,
                        label: `思考：${thinkingOptionLabel(value)}`,
                      }))}
                      disabled={data.pendingId === "routing:translation"}
                      onChange={(next) =>
                        void data.handleRoutingChange(
                          "translation",
                          translationRoute.profileId,
                          translationRoute.modelId,
                          next as ThinkingValue,
                        )
                      }
                    />
                  </div>
                ) : null}
              </div>
            </div>
          </div>
        </div>

        {routingError ? <p className="settings-banner settings-banner--error" role="alert">{routingError}</p> : null}
      </section>

      {/* 2. 按供应商分组的全部可用模型列表 */}
      <section className="settings-card" aria-label="全部可用模型">
        <div className="settings-card__head">
          <div>
            <h3 className="settings-card__title">全部模型</h3>
            <p className="settings-card__desc">按供应商勾选要启用的模型，开启后即可在对话模型选择器中随时切换。</p>
          </div>
          <div className="settings-row__inline">
            <button
              type="button"
              className="clew-ui-btn clew-ui-btn--secondary"
              disabled={data.refreshingCatalog}
              onClick={() => void data.refreshCatalog()}
            >
              <Icon name="refresh" size={14} />
              <span>{data.refreshingCatalog ? "刷新中…" : "刷新目录"}</span>
            </button>
            {onGoToProviders ? (
              <button
                type="button"
                className="clew-ui-btn clew-ui-btn--ghost"
                onClick={onGoToProviders}
              >
                <Icon name="key" size={14} />
                <span>管理供应商</span>
              </button>
            ) : null}
          </div>
        </div>

        {activeConnections.length === 0 ? (
          <div className="settings-empty-box">
            <p className="settings-note">尚未接入任何模型供应商。先前往「供应商与密钥」粘贴 API Key 或连接订阅账号。</p>
            {onGoToProviders ? (
              <div>
                <button type="button" className="clew-ui-btn clew-ui-btn--primary" onClick={onGoToProviders}>
                  前往供应商与密钥
                </button>
              </div>
            ) : null}
          </div>
        ) : (
          <>
            <div className="settings-search-box">
              <Icon name="search" size={14} className="settings-search-box__icon" />
              <input
                type="search"
                className="settings-input settings-search-box__input"
                aria-label="搜索模型名称或供应商"
                placeholder="搜索模型名称或供应商…"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
              />
            </div>

            <div className="model-provider-groups">
              {activeConnections.map((conn) => {
                const matchesConn = `${conn.displayName} ${conn.providerId}`.toLowerCase().includes(query);
                const visibleModels = query
                  ? conn.models.filter((item) => matchesConn || item.modelId.toLowerCase().includes(query))
                  : conn.models;
                if (query && visibleModels.length === 0 && !matchesConn) return null;
                const enabledCount = conn.models.filter((item) => item.enabled).length;
                const isCollapsed = Boolean(collapsed[conn.connectionId]) && !query;
                const isPlatform = conn.managedBy === "platform";
                const isSubscription = SUBSCRIPTION_PROVIDERS.has(conn.providerId);

                return (
                  <div key={conn.connectionId} className="model-provider-group">
                    <div className="model-provider-group__head">
                      <button
                        type="button"
                        className="model-provider-group__toggle"
                        aria-expanded={!isCollapsed}
                        onClick={() =>
                          setCollapsed((current) => ({ ...current, [conn.connectionId]: !isCollapsed }))
                        }
                      >
                        <Icon
                          name="chevron-down"
                          size={14}
                          className={`model-provider-group__chevron${isCollapsed ? " is-collapsed" : ""}`}
                        />
                        <span className="model-provider-group__name">{conn.displayName}</span>
                        <span className="model-provider-group__count">
                          已启用 {enabledCount} / {conn.models.length}
                        </span>
                        {isPlatform ? <StatusBadge tone="accent">平台免费额度</StatusBadge> : null}
                      </button>

                      {!isPlatform && !isSubscription ? (
                        <button
                          type="button"
                          className="clew-ui-btn clew-ui-btn--ghost clew-ui-btn--sm"
                          onClick={() =>
                            setManualOpen((current) => ({
                              ...current,
                              [conn.connectionId]: !current[conn.connectionId],
                            }))
                          }
                        >
                          <Icon name="plus" size={13} />
                          <span>添加模型</span>
                        </button>
                      ) : null}
                    </div>

                    {manualOpen[conn.connectionId] ? (
                      <form
                        className="model-manual-add"
                        onSubmit={(event) => {
                          event.preventDefault();
                          const modelName = (manualInput[conn.connectionId] ?? "").trim();
                          if (!modelName) return;
                          void data.handleAddManualModel(conn.connectionId, modelName).then(() => {
                            setManualInput((current) => ({ ...current, [conn.connectionId]: "" }));
                            setManualOpen((current) => ({ ...current, [conn.connectionId]: false }));
                          });
                        }}
                      >
                        <input
                          className="settings-input settings-input--mono"
                          placeholder="输入供应商支持的模型 ID，例如 deepseek-v4-pro"
                          aria-label={`为 ${conn.displayName} 手动添加模型 ID`}
                          value={manualInput[conn.connectionId] ?? ""}
                          onChange={(event) =>
                            setManualInput((current) => ({ ...current, [conn.connectionId]: event.target.value }))
                          }
                        />
                        <button
                          type="submit"
                          className="clew-ui-btn clew-ui-btn--secondary"
                          disabled={!(manualInput[conn.connectionId] ?? "").trim() || data.pendingId === `manual:${conn.connectionId}`}
                        >
                          添加并启用
                        </button>
                      </form>
                    ) : null}

                    {conn.message ? <p className="settings-note">{conn.message}</p> : null}

                    {!isCollapsed ? (
                      <div className="model-toggle-list" role="list" aria-label={`${conn.displayName} 可用模型`}>
                        {visibleModels.length === 0 ? (
                          <p className="settings-note">暂未拉取到可用模型，可点右上角「刷新目录」或「添加模型」。</p>
                        ) : (
                          visibleModels.map((entry) => (
                            <div key={entry.modelId} className="model-toggle-row" role="listitem">
                              <div className="model-toggle-row__info">
                                <span className="model-toggle-row__id">{entry.modelId}</span>
                                <ModelCapabilityIcons entry={entry} />
                                {entry.source === "manual" ? (
                                  <span className="model-toggle-row__tag">手动</span>
                                ) : null}
                              </div>
                              <div className="model-toggle-row__ctrl">
                                {isPlatform ? (
                                  <StatusBadge tone="success" dot>已开放</StatusBadge>
                                ) : (
                                  <Switch
                                    checked={entry.enabled}
                                    ariaLabel={`启用模型 ${entry.modelId}`}
                                    disabled={data.pendingId === `${conn.connectionId}:${entry.modelId}`}
                                    onChange={(next) =>
                                      void data.handleToggleModelEnabled(conn.connectionId, entry.modelId, next)
                                    }
                                  />
                                )}
                              </div>
                            </div>
                          ))
                        )}
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          </>
        )}

        {data.actionError ? <p className="settings-banner settings-banner--error" role="alert">{data.actionError}</p> : null}
      </section>
    </div>
  );
}

/**
 * 「供应商与密钥」面板（对标 Hermes 提供方/API 密钥 + Explore 密钥管理）：
 * - 按内置供应商列出清晰行：状态点 + 供应商名 + 行内 API Key 输入/保存 + 外层直接可见的删除按钮
 * - 支持「+ 添加自定义供应商」与「第三方账号登录」（ChatGPT 订阅 / Codex 通道）
 * - 彻底移除「设为当前」「编辑页」「⋯ 菜单」「重新检测」
 */
export function ProvidersSettingsPanel({
  data,
  onGoToModels,
}: {
  data: SharedAiData;
  onGoToModels?: () => void;
}) {
  const { api } = useServices();
  const website = Boolean(useWebsiteAccount()) || isWebsiteMode();
  const [search, setSearch] = useState("");
  const [keyDrafts, setKeyDrafts] = useState<Record<string, string>>({});
  const [keyVisible, setKeyVisible] = useState<Record<string, boolean>>({});
  const [savedNotice, setSavedNotice] = useState<Record<string, string>>({});
  const [deleteTarget, setDeleteTarget] = useState<ProviderProfile | null>(null);
  const [customOpen, setCustomOpen] = useState(false);
  const [customProviderId, setCustomProviderId] = useState<"custom" | "custom-anthropic">("custom");
  const [customName, setCustomName] = useState("");
  const [customBaseUrl, setCustomBaseUrl] = useState("");
  const [customModel, setCustomModel] = useState("");
  const [customApiKey, setCustomApiKey] = useState("");
  const [customSaving, setCustomSaving] = useState(false);
  const [customError, setCustomError] = useState<string>();

  if (data.state.kind === "loading") {
    return (
      <div className="settings-card" role="status">
        <p className="settings-note">正在读取供应商配置…</p>
      </div>
    );
  }

  if (data.state.kind === "error") {
    return (
      <div className="settings-card">
        <p className="settings-banner settings-banner--error" role="alert">{data.state.message}</p>
        <div>
          <button type="button" className="clew-ui-btn clew-ui-btn--secondary" onClick={data.reload}>
            重试
          </button>
        </div>
      </div>
    );
  }

  const { catalog, profiles } = data.state;
  const builtinDefinitions = catalog.filter(
    (def) => def.authMode !== "chatgpt_oauth" && !def.id.startsWith("custom"),
  );
  const query = search.trim().toLowerCase();
  const filteredBuiltins = builtinDefinitions.filter((def) => {
    if (!query) return true;
    return `${providerLabel(def)} ${def.label} ${def.id}`.toLowerCase().includes(query);
  });

  const userProfilesByProvider = new Map<string, ProviderProfile>();
  for (const p of profiles) {
    if (p.managedBy === "platform" || SUBSCRIPTION_PROVIDERS.has(p.providerId) || p.providerId.startsWith("custom")) continue;
    if (!userProfilesByProvider.has(p.providerId)) userProfilesByProvider.set(p.providerId, p);
  }
  const customProfiles = profiles.filter((p) => p.managedBy !== "platform" && p.providerId.startsWith("custom"));
  const platformProfiles = profiles.filter((p) => p.managedBy === "platform");

  const handleRevealKey = async (profile: ProviderProfile) => {
    const currentlyVisible = Boolean(keyVisible[profile.id]);
    if (currentlyVisible) {
      setKeyVisible((curr) => ({ ...curr, [profile.id]: false }));
      return;
    }
    if (!website && !keyDrafts[profile.id] && typeof api.getProviderCredential === "function") {
      try {
        const stored = await api.getProviderCredential(profile.id);
        if (stored) setKeyDrafts((curr) => ({ ...curr, [profile.id]: stored }));
      } catch {
        // Ignore if endpoint unavailable in website mode
      }
    }
    setKeyVisible((curr) => ({ ...curr, [profile.id]: true }));
  };

  const handleSaveBuiltin = async (def: ProviderDefinition, existing?: ProviderProfile) => {
    const keyId = existing?.id ?? def.id;
    const rawKey = (keyDrafts[keyId] ?? "").trim();
    if (!rawKey) return;
    setSavedNotice((curr) => ({ ...curr, [def.id]: "" }));
    try {
      await data.handleSaveProvider({
        id: existing?.id,
        providerId: def.id,
        displayName: existing?.displayName ?? providerLabel(def),
        model: existing?.model ?? def.defaultModel,
        apiKey: rawKey,
      });
      setKeyDrafts((curr) => ({ ...curr, [keyId]: "" }));
      setSavedNotice((curr) => ({ ...curr, [def.id]: "已保存并拉取模型" }));
    } catch {
      // Error surfaced via data.actionError
    }
  };

  const handleSaveCustomKey = async (profile: ProviderProfile) => {
    const rawKey = (keyDrafts[profile.id] ?? "").trim();
    if (!rawKey) return;
    try {
      await data.handleSaveProvider({
        id: profile.id,
        providerId: profile.providerId,
        displayName: profile.displayName,
        baseUrl: profile.baseUrl,
        model: profile.model,
        apiKey: rawKey,
      });
      setKeyDrafts((curr) => ({ ...curr, [profile.id]: "" }));
      setSavedNotice((curr) => ({ ...curr, [profile.id]: "已更新密钥" }));
    } catch {
      // Error surfaced via data.actionError
    }
  };

  const handleAddCustom = async (event: FormEvent) => {
    event.preventDefault();
    setCustomError(undefined);
    const displayName = customName.trim();
    const baseUrl = customBaseUrl.trim();
    const apiKey = customApiKey.trim();
    if (!displayName || !baseUrl || !apiKey) {
      setCustomError("请填写供应商名称、服务地址与 API Key。");
      return;
    }
    setCustomSaving(true);
    try {
      let resolvedModel = customModel.trim();
      let enabledModels: string[] | undefined;
      if (!resolvedModel && typeof api.discoverProviderModels === "function") {
        const discovered = await api.discoverProviderModels({
          providerId: customProviderId,
          baseUrl,
          apiKey,
        });
        if (!discovered.ok) {
          setCustomError(
            discovered.error || "未能连接接口拉取模型列表，请检查地址与 Key 或手动填写初始模型 ID。",
          );
          return;
        }
        if (discovered.models.length === 0) {
          setCustomError("接口未返回可用模型列表，请手动填写初始模型 ID 后再保存。");
          return;
        }
        resolvedModel = discovered.models[0]!;
        enabledModels = discovered.models;
      }
      await data.handleSaveProvider({
        providerId: customProviderId,
        displayName,
        baseUrl,
        ...(resolvedModel ? { model: resolvedModel } : {}),
        ...(enabledModels ? { enabledModels } : {}),
        apiKey,
      });
      setCustomName("");
      setCustomBaseUrl("");
      setCustomModel("");
      setCustomApiKey("");
      setCustomOpen(false);
    } catch (cause) {
      setCustomError(cause instanceof Error ? cause.message : "添加自定义供应商失败");
    } finally {
      setCustomSaving(false);
    }
  };

  return (
    <div className="settings-stack">
      {/* 1. 平台开放连接提示（网站模式若有） */}
      {platformProfiles.length > 0 ? (
        <section className="settings-card" aria-label="平台免费体验连接">
          <div className="settings-card__head">
            <div>
              <h3 className="settings-card__title">平台免费体验</h3>
              <p className="settings-card__desc">由网站管理员配置并开放给所有体验用户，消耗个人免费体验额度。</p>
            </div>
            {onGoToModels ? (
              <button type="button" className="clew-ui-btn clew-ui-btn--ghost" onClick={onGoToModels}>
                查看开放模型
              </button>
            ) : null}
          </div>
          <div className="provider-key-list">
            {platformProfiles.map((p) => (
              <div key={p.id} className="provider-key-row">
                <div className="provider-key-row__identity">
                  <span className={`provider-status-dot${p.enabled ? " is-active" : ""}`} aria-hidden="true" />
                  <div>
                    <span className="provider-key-row__name">{p.displayName}</span>
                    <span className="provider-key-row__sub">{p.providerId}</span>
                  </div>
                </div>
                <StatusBadge tone={p.enabled ? "success" : "muted"} dot={p.enabled}>
                  {p.enabled ? "平台已开放" : "已停用"}
                </StatusBadge>
              </div>
            ))}
          </div>
        </section>
      ) : null}

      {/* 2. 供应商密钥列表（对标 Hermes 图三） */}
      <section className="settings-card" aria-label="供应商密钥">
        <div className="settings-card__head">
          <div>
            <h3 className="settings-card__title">供应商密钥</h3>
            <p className="settings-card__desc">
              直接粘贴对应供应商的 API Key 并保存，Clew 会自动拉取可用模型列表，随后可在「模型」页按需启用。
            </p>
          </div>
          <button
            type="button"
            className="clew-ui-btn clew-ui-btn--secondary"
            onClick={() => {
              setCustomOpen((open) => !open);
              setCustomError(undefined);
            }}
          >
            <Icon name="plus" size={14} />
            <span>添加自定义供应商</span>
          </button>
        </div>

        {customOpen ? (
          <form className="provider-custom-form" onSubmit={(event) => void handleAddCustom(event)}>
            <div className="admin-form-grid">
              <label className="admin-field">
                <span className="admin-field__label">协议类型</span>
                <Select
                  ariaLabel="协议类型"
                  value={customProviderId}
                  options={[
                    { value: "custom", label: "OpenAI 兼容接口" },
                    { value: "custom-anthropic", label: "Anthropic 兼容接口" },
                  ]}
                  onChange={(value) => setCustomProviderId(value as "custom" | "custom-anthropic")}
                />
              </label>
              <label className="admin-field">
                <span className="admin-field__label">显示名称</span>
                <input
                  className="settings-input"
                  required
                  placeholder="例如：OpenRouter / 公司网关"
                  value={customName}
                  onChange={(event) => setCustomName(event.target.value)}
                />
              </label>
              <label className="admin-field">
                <span className="admin-field__label">服务地址（Base URL）</span>
                <input
                  className="settings-input settings-input--mono"
                  type="url"
                  required
                  placeholder="https://openrouter.ai/api/v1"
                  value={customBaseUrl}
                  onChange={(event) => setCustomBaseUrl(event.target.value)}
                />
              </label>
              <label className="admin-field">
                <span className="admin-field__label">初始模型 ID（可选）</span>
                <input
                  className="settings-input settings-input--mono"
                  placeholder="留空将自动从接口拉取"
                  value={customModel}
                  onChange={(event) => setCustomModel(event.target.value)}
                />
              </label>
            </div>
            <label className="admin-field">
              <span className="admin-field__label">API Key</span>
              <input
                className="settings-input settings-input--mono"
                type="password"
                autoComplete="new-password"
                required
                placeholder="粘贴 API Key"
                value={customApiKey}
                onChange={(event) => setCustomApiKey(event.target.value)}
              />
            </label>
            {customError ? <p className="settings-banner settings-banner--error" role="alert">{customError}</p> : null}
            <div className="settings-row__inline" style={{ justifyContent: "flex-end" }}>
              <button type="button" className="clew-ui-btn clew-ui-btn--ghost" onClick={() => setCustomOpen(false)}>
                取消
              </button>
              <button
                type="submit"
                className="clew-ui-btn clew-ui-btn--primary"
                disabled={customSaving || data.pendingId === customProviderId}
              >
                {customSaving ? "保存中…" : "保存自定义供应商"}
              </button>
            </div>
          </form>
        ) : null}

        <div className="settings-search-box">
          <Icon name="search" size={14} className="settings-search-box__icon" />
          <input
            type="search"
            className="settings-input settings-search-box__input"
            aria-label="搜索供应商"
            placeholder="搜索供应商…"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </div>

        <div className="provider-key-list" role="list" aria-label="内置供应商列表">
          {filteredBuiltins.map((def) => {
            const existing = userProfilesByProvider.get(def.id);
            const keyId = existing?.id ?? def.id;
            const configured = Boolean(existing?.credentialConfigured);
            const draft = keyDrafts[keyId] ?? "";
            const busy = data.pendingId === keyId;
            const notice = savedNotice[def.id];
            const label = providerLabel(def);

            return (
              <div key={def.id} className="provider-key-row" role="listitem">
                <div className="provider-key-row__identity">
                  <span
                    className={`provider-status-dot${configured && existing?.enabled ? " is-active" : ""}`}
                    aria-hidden="true"
                  />
                  <div>
                    <span className="provider-key-row__name">{label}</span>
                    {notice ? (
                      <span className="provider-key-row__ok">{notice}</span>
                    ) : configured ? (
                      <span className="provider-key-row__sub">已配置密钥</span>
                    ) : null}
                  </div>
                </div>

                <form
                  className="provider-key-row__controls"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void handleSaveBuiltin(def, existing);
                  }}
                >
                  <div className="settings-key-wrap">
                    <input
                      className="settings-input settings-input--mono"
                      type={keyVisible[keyId] ? "text" : "password"}
                      autoComplete="new-password"
                      aria-label={`${label} API Key`}
                      placeholder={configured ? "已保存密钥 · 粘贴新密钥可覆盖" : `粘贴 ${label} 密钥`}
                      value={draft}
                      disabled={busy}
                      onChange={(event) => setKeyDrafts((curr) => ({ ...curr, [keyId]: event.target.value }))}
                    />
                    {!website && configured ? (
                      <span className="settings-key-wrap__toggle">
                        <IconButton
                          icon={keyVisible[keyId] ? "eye-off" : "eye"}
                          size="sm"
                          aria-label={keyVisible[keyId] ? `隐藏 ${label} 密钥` : `显示 ${label} 已保存密钥`}
                          onClick={() => existing && void handleRevealKey(existing)}
                        />
                      </span>
                    ) : null}
                  </div>
                  <button
                    type="submit"
                    className="clew-ui-btn clew-ui-btn--secondary"
                    disabled={busy || !draft.trim()}
                  >
                    {busy ? "保存中…" : "保存"}
                  </button>
                  {existing ? (
                    <button
                      type="button"
                      className="clew-ui-btn clew-ui-btn--danger-outline"
                      disabled={busy}
                      aria-label={`删除 ${label}`}
                      onClick={() => setDeleteTarget(existing)}
                    >
                      <Icon name="trash" size={14} />
                      <span>删除</span>
                    </button>
                  ) : null}
                </form>
              </div>
            );
          })}

          {customProfiles.map((profile) => {
            const draft = keyDrafts[profile.id] ?? "";
            const busy = data.pendingId === profile.id;
            return (
              <div key={profile.id} className="provider-key-row" role="listitem">
                <div className="provider-key-row__identity">
                  <span
                    className={`provider-status-dot${profile.credentialConfigured && profile.enabled ? " is-active" : ""}`}
                    aria-hidden="true"
                  />
                  <div>
                    <span className="provider-key-row__name">{profile.displayName}</span>
                    <span className="provider-key-row__sub">{profile.baseUrl}</span>
                  </div>
                </div>
                <form
                  className="provider-key-row__controls"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void handleSaveCustomKey(profile);
                  }}
                >
                  <input
                    className="settings-input settings-input--mono"
                    type="password"
                    autoComplete="new-password"
                    aria-label={`${profile.displayName} API Key`}
                    placeholder="已保存 · 粘贴新密钥可覆盖"
                    value={draft}
                    disabled={busy}
                    onChange={(event) => setKeyDrafts((curr) => ({ ...curr, [profile.id]: event.target.value }))}
                  />
                  <button
                    type="submit"
                    className="clew-ui-btn clew-ui-btn--secondary"
                    disabled={busy || !draft.trim()}
                  >
                    更新
                  </button>
                  <button
                    type="button"
                    className="clew-ui-btn clew-ui-btn--danger-outline"
                    disabled={busy}
                    aria-label={`删除 ${profile.displayName}`}
                    onClick={() => setDeleteTarget(profile)}
                  >
                    <Icon name="trash" size={14} />
                    <span>删除</span>
                  </button>
                </form>
              </div>
            );
          })}
        </div>

        {data.actionError ? <p className="settings-banner settings-banner--error" role="alert">{data.actionError}</p> : null}
      </section>

      {/* 3. 第三方账号登录（ChatGPT 订阅 / Codex 通道） */}
      <div className="settings-stack">
        <h3 className="settings-section-label">第三方账号登录</h3>
        {website ? (
          <CodexSettingsSection
            profiles={profiles}
            onChanged={() => {
              data.reload();
              data.notifyAiChanged();
            }}
          />
        ) : null}
        <ChatGptPlanSettingsSection
          editingProfile={profiles.find((p) => p.providerId === "openai-chatgpt-plan")}
          onChanged={() => {
            data.reload();
            data.notifyAiChanged();
          }}
          onCancelEdit={() => undefined}
        />
      </div>

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        title={`删除供应商「${deleteTarget?.displayName ?? ""}」？`}
        description="删除后将同时移除该供应商已保存的 API Key 与相关模型分配，已保存的对话记录不受影响。"
        confirmLabel="确认删除"
        cancelLabel="取消"
        tone="danger"
        busy={Boolean(deleteTarget && data.pendingId === deleteTarget.id)}
        onCancel={() => setDeleteTarget(null)}
        onConfirm={() => {
          const target = deleteTarget;
          setDeleteTarget(null);
          if (target) void data.handleDeleteProvider(target.id);
        }}
      />
    </div>
  );
}

/** 「联网搜索」面板（供设置弹窗使用） */
export function WebSearchSettingsPanel({ data }: { data: SharedAiData }) {
  const ready = data.state.kind === "ready" ? data.state : undefined;
  const routeKey = ready
    ? `${ready.routing.routes.map((r) => `${r.purpose}:${r.profileId}:${r.modelId ?? ""}`).join("|")}:${ready.profiles.length}`
    : "loading";
  return (
    <WebSearchSettingsSection
      modelRouteKey={routeKey}
      onChanged={() => {
        data.reload();
        data.notifyAiChanged();
      }}
    />
  );
}

/**
 * 独立兼容挂载入口（供单测直接挂载，实际产品路由通过 SettingsModal 承载）。
 */
export function AiModelSettingsPage() {
  const data = useAiModelSettingsData();
  const [tab, setTab] = useState<"models" | "providers" | "web-search">("models");
  return (
    <div className="settings-standalone">
      <PageHeader
        eyebrow="设置 · AI"
        title="模型与供应商"
        lead="管理供应商密钥、按供应商启用可用模型，并指定默认对话与辅助模型。"
      />
      <div className="settings-row__inline">
        <button
          type="button"
          className={`clew-ui-btn ${tab === "models" ? "clew-ui-btn--primary" : "clew-ui-btn--secondary"}`}
          onClick={() => setTab("models")}
        >
          模型
        </button>
        <button
          type="button"
          className={`clew-ui-btn ${tab === "providers" ? "clew-ui-btn--primary" : "clew-ui-btn--secondary"}`}
          onClick={() => setTab("providers")}
        >
          供应商与密钥
        </button>
        <button
          type="button"
          className={`clew-ui-btn ${tab === "web-search" ? "clew-ui-btn--primary" : "clew-ui-btn--secondary"}`}
          onClick={() => setTab("web-search")}
        >
          联网搜索
        </button>
      </div>
      {tab === "models" ? (
        <ModelsSettingsPanel data={data} onGoToProviders={() => setTab("providers")} />
      ) : tab === "providers" ? (
        <ProvidersSettingsPanel data={data} onGoToModels={() => setTab("models")} />
      ) : (
        <WebSearchSettingsPanel data={data} />
      )}
    </div>
  );
}
