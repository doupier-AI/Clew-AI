import { useCallback, useEffect, useRef, useState } from "react";
import type { ChatGptPlanConnectionView, ChatGptPlanModelView, ProviderProfile } from "@clew/capture-contracts";
import { useServices } from "../../app/services";
import { useWebsiteAccount } from "../auth/WebsiteSession";
import { websiteApi } from "../auth/website-session";
import { Select, StatusBadge, type StatusBadgeTone } from "../../components/ui";

const STATUS_LABELS: Record<ChatGptPlanConnectionView["status"], string> = {
  disconnected: "未连接",
  connecting: "等待浏览器授权",
  connected: "已连接",
  cancelled: "授权已取消",
  failed: "连接失败",
  reauthorization_required: "需要重新授权",
};

const STATUS_TONES: Record<ChatGptPlanConnectionView["status"], StatusBadgeTone> = {
  disconnected: "muted",
  connecting: "accent",
  connected: "success",
  cancelled: "muted",
  failed: "danger",
  reauthorization_required: "danger",
};

export function ChatGptPlanSettingsSection({
  editingProfile,
  onChanged,
  onCancelEdit,
}: {
  editingProfile?: ProviderProfile;
  onChanged: () => void;
  onCancelEdit: () => void;
}) {
  const { api } = useServices();
  const website = Boolean(useWebsiteAccount());
  const [callbackUrl, setCallbackUrl] = useState("");
  const [connection, setConnection] = useState<ChatGptPlanConnectionView>();
  const [models, setModels] = useState<ChatGptPlanModelView[]>([]);
  const [model, setModel] = useState(editingProfile?.model ?? "");
  const [displayName, setDisplayName] = useState(editingProfile?.displayName ?? "");
  const [authorizationUrl, setAuthorizationUrl] = useState<string>();
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<string>();
  const [error, setError] = useState<string>();
  const popup = useRef<Window | null>(null);
  const authorizationAttempt = useRef(0);
  const onChangedRef = useRef(onChanged);
  onChangedRef.current = onChanged;

  useEffect(() => {
    if (!api.getChatGptPlanConnection) return;
    let active = true;
    api
      .getChatGptPlanConnection()
      .then((view) => {
        if (active) setConnection(view);
      })
      .catch(() => {
        if (active) setError("无法读取 ChatGPT 本地连接，请刷新页面重试。");
      });
    return () => {
      active = false;
    };
  }, [api]);

  const loadModels = useCallback(async () => {
    setError(undefined);
    try {
      const available = await api.getChatGptPlanModels();
      setModels(available);
      setModel((current) => (available.some((item) => item.slug === current) ? current : ""));
    } catch (cause) {
      setModels([]);
      setError(cause instanceof Error ? cause.message : "获取账号模型失败，请重试。");
      setConnection(await api.getChatGptPlanConnection());
    }
  }, [api]);

  useEffect(() => {
    if (connection?.status === "connected") void loadModels();
    else setModels([]);
  }, [connection?.status, loadModels]);

  useEffect(() => {
    if (connection?.status !== "connecting") return;
    let active = true;
    let timer: number | undefined;
    let errorCount = 0;
    let inFlight = false;
    const NORMAL_POLL_MS = 1_000;
    const ERROR_BACKOFF_MS = [2_000, 4_000, 8_000] as const;
    const MAX_POLL_FAILURES = 5;

    const clearPollTimer = () => {
      if (timer !== undefined) {
        window.clearTimeout(timer);
        timer = undefined;
      }
    };

    const schedule = (delayMs: number) => {
      if (!active) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      clearPollTimer();
      timer = window.setTimeout(() => {
        timer = undefined;
        void poll();
      }, delayMs);
    };

    const poll = async () => {
      if (!active || inFlight) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      inFlight = true;
      try {
        const next = await api.getChatGptPlanConnection();
        if (!active) return;
        errorCount = 0;
        setError(undefined);
        setConnection(next);
        if (next.status !== "connecting") {
          setAuthorizationUrl(undefined);
          popup.current?.close();
          popup.current = null;
          onChangedRef.current();
          return;
        }
        schedule(NORMAL_POLL_MS);
      } catch {
        if (!active) return;
        setError("无法读取授权进度，可取消后重试。");
        errorCount += 1;
        if (errorCount < MAX_POLL_FAILURES) {
          const delay = ERROR_BACKOFF_MS[Math.min(errorCount - 1, ERROR_BACKOFF_MS.length - 1)]!;
          schedule(delay);
        }
      } finally {
        inFlight = false;
      }
    };

    const onVisibilityChange = () => {
      if (!active) return;
      if (document.visibilityState === "hidden") {
        clearPollTimer();
        return;
      }
      if (document.visibilityState === "visible" && timer === undefined && !inFlight && errorCount < MAX_POLL_FAILURES) {
        void poll();
      }
    };

    document.addEventListener("visibilitychange", onVisibilityChange);
    schedule(NORMAL_POLL_MS);
    return () => {
      active = false;
      document.removeEventListener("visibilitychange", onVisibilityChange);
      clearPollTimer();
    };
  }, [api, connection?.status]);

  if (!api.getChatGptPlanConnection) return null;

  const run = async (action: () => Promise<void>) => {
    setPending(true);
    setError(undefined);
    setMessage(undefined);
    try {
      await action();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "操作失败，请重试。");
    } finally {
      setPending(false);
    }
  };

  const connect = () => {
    const attempt = ++authorizationAttempt.current;
    popup.current = window.open("about:blank", "_blank");
    if (popup.current) popup.current.opener = null;
    setConnection((current) => ({ ...current, configured: current?.configured ?? false, status: "connecting" }));
    void run(async () => {
      try {
        const started = await api.startChatGptPlanAuthorization();
        if (attempt !== authorizationAttempt.current) return;
        setConnection(started.connection);
        setAuthorizationUrl(started.authorizationUrl);
        if (popup.current && !popup.current.closed) popup.current.location.href = started.authorizationUrl;
      } catch (cause) {
        if (attempt !== authorizationAttempt.current) return;
        popup.current?.close();
        popup.current = null;
        setConnection(await api.getChatGptPlanConnection());
        throw cause;
      }
    });
  };

  const save = () =>
    run(async () => {
      if (!models.some((item) => item.slug === model)) throw new Error("请先选择账号当前可用的模型。");
      await api.saveProviderProfile({
        id: editingProfile?.id,
        providerId: "openai-chatgpt-plan",
        model,
        enabledModels: models.map((item) => item.slug),
        displayName: displayName.trim() || "ChatGPT 订阅",
      });
      setMessage("订阅连接已保存，可在「模型」页启用模型或在聊天页随时切换。");
      onChangedRef.current();
    });

  return (
    <section className="settings-card" aria-label="ChatGPT 订阅连接">
      <div className="settings-card__head">
        <div>
          <h3 className="settings-card__title">ChatGPT 订阅{website ? " · 原有授权通道" : ""}</h3>
          <p className="settings-card__desc">
            使用 ChatGPT 账号在浏览器中授权，与 API Key 接入分开。可用模型和额度由该账号决定。
          </p>
        </div>
        <div role="status">
          {connection ? (
            <StatusBadge tone={STATUS_TONES[connection.status]} dot>
              {STATUS_LABELS[connection.status]}
              {connection.email ? ` · ${connection.email}` : ""}
            </StatusBadge>
          ) : (
            <StatusBadge tone="muted">读取连接状态…</StatusBadge>
          )}
        </div>
      </div>

      {connection?.message ? <p className="settings-note">{connection.message}</p> : null}

      <div className="settings-row__inline">
        {connection?.status === "connecting" ? (
          <button
            type="button"
            className="clew-ui-btn clew-ui-btn--secondary"
            onClick={() =>
              void run(async () => {
                ++authorizationAttempt.current;
                setConnection(await api.cancelChatGptPlanAuthorization());
                setAuthorizationUrl(undefined);
                popup.current?.close();
                popup.current = null;
              })
            }
          >
            取消授权
          </button>
        ) : (
          <button
            type="button"
            className="clew-ui-btn clew-ui-btn--secondary"
            disabled={pending || !connection}
            onClick={connect}
          >
            {connection?.configured || connection?.status === "reauthorization_required"
              ? "重新连接 ChatGPT"
              : "连接 ChatGPT 订阅"}
          </button>
        )}
        {connection?.configured ? (
          <button
            type="button"
            className="clew-ui-btn clew-ui-btn--ghost"
            disabled={pending}
            onClick={() =>
              void run(async () => {
                ++authorizationAttempt.current;
                setConnection(await api.disconnectChatGptPlan());
                setModels([]);
                setAuthorizationUrl(undefined);
                popup.current?.close();
                popup.current = null;
                onChangedRef.current();
              })
            }
          >
            断开本地连接
          </button>
        ) : null}
        {authorizationUrl ? (
          <a
            className="clew-ui-btn clew-ui-btn--secondary"
            href={authorizationUrl}
            target="_blank"
            rel="noopener noreferrer"
          >
            打开授权页面
          </a>
        ) : null}
      </div>

      {website && connection?.status === "connecting" && authorizationUrl ? (
        <form
          className="settings-stack"
          onSubmit={(event) => {
            event.preventDefault();
            void run(async () => {
              setConnection(
                await websiteApi<ChatGptPlanConnectionView>("/v1/chatgpt-plan/authorization/complete", "POST", {
                  callbackUrl,
                }),
              );
              setCallbackUrl("");
              setAuthorizationUrl(undefined);
              onChangedRef.current();
            });
          }}
        >
          <p className="settings-note">
            授权后复制浏览器中的完整 localhost 或 127.0.0.1 回调地址。此通道的授权与 Codex 通道分别保存。
          </p>
          <div className="settings-row__inline">
            <label className="admin-field" style={{ flex: "1 1 240px" }}>
              <span className="admin-field__label">原有通道回调地址</span>
              <input
                className="settings-input settings-input--mono"
                type="password"
                autoComplete="off"
                value={callbackUrl}
                onChange={(event) => setCallbackUrl(event.target.value)}
                required
              />
            </label>
            <button type="submit" className="clew-ui-btn clew-ui-btn--primary" disabled={pending}>
              完成原有通道授权
            </button>
          </div>
        </form>
      ) : null}

      {connection?.configured ? (
        <p className="settings-note">断开只移除 Clew 的本地授权，不会取消 ChatGPT 订阅。重新授权后请重新提交旧任务。</p>
      ) : null}

      {connection?.status === "connected" ? (
        <div className="settings-rows">
          <div className="settings-row">
            <div className="settings-row__meta">
              <label className="settings-row__label" htmlFor="chatgpt-plan-model">账号可用模型</label>
              <p className="settings-row__hint">
                {editingProfile ? `编辑「${editingProfile.displayName}」。` : "同一账号使用一份订阅连接。"}
                保存后可在聊天页面或后台任务分配中选择其他可用模型。
              </p>
            </div>
            <div className="settings-row__control">
              <div className="settings-row__inline">
                <Select
                  id="chatgpt-plan-model"
                  value={model}
                  disabled={pending}
                  placeholder="请选择模型"
                  options={models.map((item) => ({
                    value: item.slug,
                    label: `${item.displayName}（${item.slug}）`,
                  }))}
                  onChange={setModel}
                />
                <button
                  type="button"
                  className="clew-ui-btn clew-ui-btn--secondary"
                  disabled={pending}
                  onClick={() => void run(loadModels)}
                >
                  刷新账号模型
                </button>
              </div>
            </div>
          </div>

          <div className="settings-row">
            <div className="settings-row__meta">
              <label className="settings-row__label" htmlFor="chatgpt-plan-name">订阅连接名称</label>
              <p className="settings-row__hint">此渠道当前支持文本流式回答，其他能力以页面显示为准。</p>
            </div>
            <div className="settings-row__control">
              <input
                id="chatgpt-plan-name"
                className="settings-input"
                value={displayName}
                placeholder="例如：我的 ChatGPT"
                onChange={(event) => setDisplayName(event.target.value)}
              />
            </div>
          </div>

          <div className="settings-foot">
            <div className="settings-foot__actions">
              <button
                type="button"
                className="clew-ui-btn clew-ui-btn--primary"
                disabled={pending || !model}
                onClick={() => void save()}
              >
                保存订阅连接
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {message ? <p role="status" className="settings-banner settings-banner--ok">{message}</p> : null}
      {error ? <p role="alert" className="settings-banner settings-banner--error">{error}</p> : null}
    </section>
  );
}
