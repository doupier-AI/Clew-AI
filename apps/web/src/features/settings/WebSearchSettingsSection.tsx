import { useEffect, useMemo, useState } from "react";
import {
  EXTERNAL_SEARCH_SERVICES,
  WEB_SEARCH_PROVIDER_LABELS,
  type ExternalServiceId,
  type WebSearchConfiguration,
  type WebSearchSelection,
} from "@clew/capture-contracts";
import { useServices } from "../../app/services";
import { isWebsiteMode } from "../auth/website-session";
import { SegmentedControl, Select, StatusBadge, type SelectOption } from "../../components/ui";
import {
  loadActiveWebSearchStrategy,
  saveActiveWebSearchStrategy,
  type ActiveWebSearchStrategy,
} from "../chat-composer/web-search-mode-preference";

const STRATEGY_OPTIONS = [
  { value: "required", label: "每次联网搜索（推荐）" },
  { value: "on_demand", label: "按需联网搜索" },
] as const;

export function WebSearchSettingsSection({
  onChanged,
  modelRouteKey,
}: {
  onChanged: () => void;
  modelRouteKey: string;
}) {
  const { api } = useServices();
  const [configuration, setConfiguration] = useState<WebSearchConfiguration>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  const [activeStrategy, setActiveStrategy] = useState<ActiveWebSearchStrategy>(() => loadActiveWebSearchStrategy());
  const supported = typeof api.getWebSearchConfiguration === "function";

  useEffect(() => {
    if (!supported) return;
    let cancelled = false;
    setError("");
    void api
      .getWebSearchConfiguration()
      .then((value) => {
        if (!cancelled) setConfiguration(value);
      })
      .catch(() => {
        if (!cancelled) setError("无法读取联网搜索设置");
      });
    return () => {
      cancelled = true;
    };
  }, [api, supported, reload, modelRouteKey]);

  const providerOptions = useMemo<SelectOption[]>(
    () => [
      { value: "auto", label: "自动（按模型选择）" },
      {
        value: "provider_native",
        label: configuration?.nativeSearch?.label ?? "当前模型原生搜索（含 ChatGPT 订阅）",
        group: "模型供应商搜索",
      },
      { value: "deepseek", label: "DeepSeek Search", group: "模型供应商搜索" },
      ...EXTERNAL_SEARCH_SERVICES.map((id) => ({
        value: id,
        label: WEB_SEARCH_PROVIDER_LABELS[id],
        group: "第三方搜索",
      })),
    ],
    [configuration?.nativeSearch?.label],
  );

  if (!supported) return null;

  const select = async (selection: WebSearchSelection) => {
    setPending(true);
    setError("");
    try {
      const saved = await api.saveWebSearchConfiguration(selection);
      setConfiguration((current) =>
        current
          ? {
              ...current,
              selection: saved.selection,
              deepseekAvailable: saved.deepseekAvailable,
              nativeSearch: saved.nativeSearch,
            }
          : saved,
      );
      onChanged();
    } catch {
      setError("搜索服务选择未保存，请重试");
    } finally {
      setPending(false);
    }
  };

  return (
    <section className="settings-stack" aria-label="联网搜索设置">
      <div className="settings-card">
        <div className="settings-card__head">
          <div>
            <h3 className="settings-card__title">搜索路由与策略</h3>
            <p className="settings-card__desc">
              自动模式优先使用模型原生搜索；DeepSeek Flash 使用 DeepSeek Search；其余模型按顺序使用已配置的第三方服务。
            </p>
          </div>
        </div>

        <div className="settings-rows">
          <div className="settings-row">
            <div className="settings-row__meta">
              <span className="settings-row__label">搜索服务</span>
              <p className="settings-row__hint">手动选择后使用指定服务；原生搜索跟随每个节点实际选择的模型。</p>
            </div>
            <div className="settings-row__control">
              <Select
                id="web-search-provider"
                ariaLabel="搜索服务"
                value={configuration?.selection ?? "auto"}
                options={providerOptions}
                disabled={!configuration || pending}
                onChange={(next) => void select(next as WebSearchSelection)}
              />
            </div>
          </div>

          <div className="settings-row">
            <div className="settings-row__meta">
              <span className="settings-row__label">开启联网按钮时的搜索策略</span>
              <p className="settings-row__hint">选择每次提问强制联网，或交由模型自行判断是否需要搜索。</p>
            </div>
            <div className="settings-row__control">
              <SegmentedControl
                value={activeStrategy}
                options={STRATEGY_OPTIONS}
                ariaLabel="开启联网按钮时的搜索策略"
                onChange={(next) => {
                  setActiveStrategy(next);
                  saveActiveWebSearchStrategy(next);
                }}
              />
            </div>
          </div>
        </div>

        <div className="settings-stack" style={{ gap: "6px" }}>
          <p className="settings-note">
            ChatGPT 原生搜索复用已连接的订阅账号，无需 API Key。
            {configuration?.nativeSearch?.available
              ? `${configuration.nativeSearch.label}当前可用。`
              : configuration?.nativeSearch?.unavailableReason ?? ""}
          </p>
          <p className="settings-note">
            DeepSeek Search 复用当前聊天模型档案的 Key。
            {configuration
              ? configuration.deepseekAvailable
                ? "当前可用。"
                : "需使用已配置凭证的 DeepSeek 官方档案。"
              : ""}
          </p>
        </div>

        {!configuration && !error ? <p className="settings-note" role="status">正在读取搜索设置…</p> : null}
        {error ? (
          <div className="settings-row__inline" role="alert">
            <p className="settings-banner settings-banner--error">{error}</p>
            <button
              type="button"
              className="clew-ui-btn clew-ui-btn--secondary"
              onClick={() => setReload((value) => value + 1)}
            >
              重新读取
            </button>
          </div>
        ) : null}
      </div>

      {configuration ? (
        <div className="settings-card">
          <div className="settings-card__head">
            <div>
              <h3 className="settings-card__title">第三方搜索凭证</h3>
              <p className="settings-card__desc">
                {isWebsiteMode()
                  ? "Key 仅加密保存在你的账号配置中，不会回传或明文显示。"
                  : "Key 只保存在本机服务中，不会回传或明文显示。"}
              </p>
            </div>
          </div>
          <div>
            {EXTERNAL_SEARCH_SERVICES.map((service) => (
              <SearchCredential
                key={service}
                service={service}
                configured={configuration.services.some((item) => item.service === service && item.configured)}
                onChanged={(configured) => {
                  setConfiguration((current) =>
                    current
                      ? {
                          ...current,
                          services: current.services.map((item) =>
                            item.service === service ? { ...item, configured } : item,
                          ),
                        }
                      : current,
                  );
                  onChanged();
                }}
              />
            ))}
          </div>
        </div>
      ) : null}
    </section>
  );
}

function SearchCredential({
  service,
  configured,
  onChanged,
}: {
  service: ExternalServiceId;
  configured: boolean;
  onChanged: (configured: boolean) => void;
}) {
  const { api } = useServices();
  const label = WEB_SEARCH_PROVIDER_LABELS[service];
  const [key, setKey] = useState("");
  const [pending, setPending] = useState<"save" | "clear" | "test">();
  const [feedback, setFeedback] = useState<{ error: boolean; message: string }>();

  const perform = async (action: "save" | "clear" | "test") => {
    setPending(action);
    setFeedback(undefined);
    try {
      if (action === "test") {
        const result = await api.testExternalServiceConnection(service);
        setFeedback(
          result.ok
            ? { error: false, message: `${label} 连接成功：${result.durationMs / 1000}s` }
            : { error: true, message: result.error },
        );
      } else {
        const status = await api.saveExternalServiceCredential(service, action === "clear" ? "" : key.trim());
        setKey("");
        onChanged(status.configured);
        setFeedback({ error: false, message: `${label} Key ${status.configured ? "已保存" : "已清除"}` });
      }
    } catch {
      setFeedback({ error: true, message: `${label} 操作失败，请重试` });
    } finally {
      setPending(undefined);
    }
  };

  return (
    <section className="settings-cred-item" aria-label={`${label} 联网凭证`}>
      <div className="settings-cred-item__head">
        <h4 className="settings-cred-item__title">{label}</h4>
        <StatusBadge tone={configured ? "success" : "muted"} dot={configured}>
          {configured ? "已配置" : "未配置"}
        </StatusBadge>
      </div>
      <div className="settings-cred-item__bar">
        <label className="sr-only" htmlFor={`${service}-api-key-input`}>{label} API Key</label>
        <input
          id={`${service}-api-key-input`}
          className="settings-input settings-input--mono"
          type="password"
          autoComplete="off"
          value={key}
          placeholder={configured ? "输入新 Key 以替换" : `输入 ${label} API Key`}
          disabled={Boolean(pending)}
          onChange={(event) => setKey(event.target.value)}
        />
        <button
          type="button"
          className="clew-ui-btn clew-ui-btn--secondary"
          disabled={Boolean(pending) || !key.trim()}
          onClick={() => void perform("save")}
        >
          {pending === "save" ? "保存中…" : "保存 Key"}
        </button>
        <button
          type="button"
          className="clew-ui-btn clew-ui-btn--secondary"
          disabled={Boolean(pending) || !configured}
          onClick={() => void perform("test")}
        >
          {pending === "test" ? "测试中…" : "测试连接"}
        </button>
        <button
          type="button"
          className="clew-ui-btn clew-ui-btn--ghost"
          disabled={Boolean(pending) || !configured}
          onClick={() => void perform("clear")}
        >
          {pending === "clear" ? "清除中…" : "清除 Key"}
        </button>
      </div>
      {feedback ? (
        <p className={`settings-banner ${feedback.error ? "settings-banner--error" : "settings-banner--ok"}`} role={feedback.error ? "alert" : "status"}>
          {feedback.message}
        </p>
      ) : null}
    </section>
  );
}
