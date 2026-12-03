import { useEffect, useState } from "react";
import type { ChatGptPlanConnectionView, ChatGptPlanModelView, ProviderProfile } from "@clew/capture-contracts";
import { websiteApi } from "../auth/website-session";
import { useServices } from "../../app/services";
import { Select, StatusBadge } from "../../components/ui";

interface Authorization {
  transactionId: string;
  authorizationUrl?: string;
  verificationUrl?: string;
  userCode?: string;
  intervalMs?: number;
  connection: ChatGptPlanConnectionView;
}

export function CodexSettingsSection({
  profiles,
  onChanged,
}: {
  profiles: ProviderProfile[];
  onChanged(): void;
}) {
  const { api } = useServices();
  const profile = profiles.find((item) => item.providerId === "openai-codex-subscription");
  const [connection, setConnection] = useState<ChatGptPlanConnectionView>();
  const [authorization, setAuthorization] = useState<Authorization>();
  const [models, setModels] = useState<ChatGptPlanModelView[]>([]);
  const [model, setModel] = useState(profile?.model ?? "");
  const [callback, setCallback] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [catalogLoading, setCatalogLoading] = useState(false);

  async function refresh() {
    const state = await websiteApi<ChatGptPlanConnectionView>("/v1/chatgpt-codex/connection");
    setConnection(state);
    if (state.configured) {
      setCatalogLoading(true);
      try {
        const available = await websiteApi<ChatGptPlanModelView[]>("/v1/chatgpt-codex/models");
        if (!available.length) throw new Error("授权已连接，但未返回可选模型。请刷新模型目录。");
        setModels(available);
        setModel((value) => (available.some((item) => item.slug === value) ? value : available[0]?.slug ?? ""));
      } catch (cause) {
        setModels([]);
        setModel("");
        throw cause;
      } finally {
        setCatalogLoading(false);
      }
    } else {
      setModels([]);
    }
  }

  useEffect(() => {
    void refresh().catch((cause) => setError(cause.message));
  }, []);

  async function action(run: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await run();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Codex 连接操作失败。");
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    if (!authorization?.userCode) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let inFlight = false;
    const pollIntervalMs = Math.max(
      1000,
      Number.isFinite(authorization.intervalMs) ? (authorization.intervalMs as number) : 5000,
    );

    const clearPollTimer = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    };

    const schedule = (rawMs?: number) => {
      if (!live) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      clearPollTimer();
      const delay = Math.max(1000, Number.isFinite(rawMs) ? (rawMs as number) : pollIntervalMs);
      timer = setTimeout(() => {
        timer = undefined;
        void poll();
      }, delay);
    };

    const poll = async () => {
      if (!live || inFlight) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      inFlight = true;
      try {
        const result = await websiteApi<{
          pending: boolean;
          intervalMs?: number;
          connection: ChatGptPlanConnectionView;
        }>("/v1/chatgpt-codex/device/poll", "POST", { transactionId: authorization.transactionId });
        if (!live) return;
        setConnection(result.connection);
        if (result.pending) {
          schedule(result.intervalMs);
        } else {
          setAuthorization(undefined);
          await refresh();
          onChanged();
        }
      } catch (cause) {
        if (live) {
          setError(cause instanceof Error ? cause.message : "设备授权查询失败。");
          setAuthorization(undefined);
        }
      } finally {
        inFlight = false;
      }
    };

    const onVisibilityChange = () => {
      if (!live) return;
      if (document.visibilityState === "hidden") {
        clearPollTimer();
        return;
      }
      if (document.visibilityState === "visible" && timer === undefined && !inFlight) {
        void poll();
      }
    };

    document.addEventListener("visibilitychange", onVisibilityChange);
    schedule(authorization.intervalMs);
    return () => {
      live = false;
      document.removeEventListener("visibilitychange", onVisibilityChange);
      clearPollTimer();
    };
  }, [authorization?.transactionId]);

  const statusText = connection?.configured
    ? `已连接${connection.email ? `：${connection.email}` : ""}${connection.status === "reauthorization_required" ? "，需要重新授权" : ""}`
    : connection?.status === "connecting"
      ? "正在等待授权"
      : `尚未连接${connection?.status === "reauthorization_required" ? "，需要重新授权" : ""}`;

  const statusTone = connection?.status === "reauthorization_required"
    ? "danger"
    : connection?.configured
      ? "success"
      : connection?.status === "connecting"
        ? "accent"
        : "muted";

  return (
    <section className="settings-card" aria-label="Codex 订阅连接">
      <div className="settings-card__head">
        <div>
          <h3 className="settings-card__title">ChatGPT 订阅 · Codex 通道</h3>
          <p className="settings-card__desc">
            使用你自行授权的 ChatGPT 订阅。此连接独立保存，不使用平台免费额度；用量限制以订阅账号为准。
          </p>
        </div>
        <div role="status">
          <StatusBadge tone={statusTone} dot>{statusText}</StatusBadge>
        </div>
      </div>

      <div className="settings-row__inline">
        <button
          type="button"
          className="clew-ui-btn clew-ui-btn--secondary"
          disabled={busy}
          onClick={() =>
            void action(async () => {
              setAuthorization(await websiteApi<Authorization>("/v1/chatgpt-codex/authorization", "POST", {}));
              setCallback("");
            })
          }
        >
          浏览器授权
        </button>
        <button
          type="button"
          className="clew-ui-btn clew-ui-btn--secondary"
          disabled={busy}
          onClick={() =>
            void action(async () => {
              setAuthorization(await websiteApi<Authorization>("/v1/chatgpt-codex/device/start", "POST", {}));
              setCallback("");
            })
          }
        >
          设备码授权
        </button>
        {authorization ? (
          <button
            type="button"
            className="clew-ui-btn clew-ui-btn--ghost"
            disabled={busy}
            onClick={() =>
              void action(async () => {
                setConnection(await websiteApi<ChatGptPlanConnectionView>("/v1/chatgpt-codex/authorization", "DELETE"));
                setAuthorization(undefined);
                setCallback("");
              })
            }
          >
            取消授权
          </button>
        ) : null}
      </div>

      {authorization?.authorizationUrl ? (
        <div className="settings-stack">
          <p className="settings-note">
            <a href={authorization.authorizationUrl} target="_blank" rel="noreferrer">
              打开 ChatGPT 授权页面
            </a>
            {" — "}
            完成 ChatGPT 授权后，返回本页，把浏览器地址栏中的完整 localhost 回调地址粘贴到下方，再点“完成授权”。回调页面显示“无法访问”是正常的，本网站通过粘贴地址完成授权。
          </p>
          <form
            className="settings-row__inline"
            onSubmit={(event) => {
              event.preventDefault();
              void action(async () => {
                setConnection(
                  await websiteApi<ChatGptPlanConnectionView>("/v1/chatgpt-codex/authorization/complete", "POST", {
                    transactionId: authorization.transactionId,
                    callbackUrl: callback,
                  }),
                );
                setCallback("");
                setAuthorization(undefined);
                await refresh();
                onChanged();
              });
            }}
          >
            <label className="admin-field" style={{ flex: "1 1 260px" }}>
              <span className="admin-field__label">授权回调地址</span>
              <input
                className="settings-input settings-input--mono"
                type="password"
                autoComplete="off"
                value={callback}
                onChange={(event) => setCallback(event.target.value)}
                required
              />
            </label>
            <button type="submit" className="clew-ui-btn clew-ui-btn--primary" disabled={busy}>
              完成授权
            </button>
          </form>
        </div>
      ) : null}

      {authorization?.userCode ? (
        <p className="settings-banner">
          在{" "}
          <a href={authorization.verificationUrl} target="_blank" rel="noreferrer">
            ChatGPT 设备授权页
          </a>{" "}
          输入 <strong>{authorization.userCode}</strong>。授权后本页会自动更新。
        </p>
      ) : null}

      {connection?.configured ? (
        <div className="settings-rows">
          <div className="settings-row">
            <div className="settings-row__meta">
              <label className="settings-row__label" htmlFor="codex-model-select">Codex 模型</label>
              <p className="settings-row__hint">选择默认用于新聊天的订阅模型。</p>
            </div>
            <div className="settings-row__control">
              <div className="settings-row__inline">
                <Select
                  id="codex-model-select"
                  value={model}
                  disabled={busy || catalogLoading || !models.length}
                  placeholder={catalogLoading ? "正在读取模型目录…" : "模型目录尚未取得"}
                  options={models.map((item) => ({
                    value: item.slug,
                    label: item.displayName,
                  }))}
                  onChange={setModel}
                />
                <button
                  type="button"
                  className="clew-ui-btn clew-ui-btn--secondary"
                  disabled={busy || catalogLoading}
                  onClick={() => void action(refresh)}
                >
                  刷新模型目录
                </button>
              </div>
            </div>
          </div>

          <div className="settings-foot">
            <button
              type="button"
              className="clew-ui-btn clew-ui-btn--ghost"
              disabled={busy}
              onClick={() =>
                void action(async () => {
                  setConnection(await websiteApi<ChatGptPlanConnectionView>("/v1/chatgpt-codex/connection", "DELETE"));
                  setModels([]);
                  setAuthorization(undefined);
                  onChanged();
                })
              }
            >
              断开 Codex 连接
            </button>
            <div className="settings-foot__actions">
              <button
                type="button"
                className="clew-ui-btn clew-ui-btn--primary"
                disabled={busy || catalogLoading || !model}
                onClick={() =>
                  void action(async () => {
                    await api.saveProviderProfile({
                      id: profile?.id,
                      providerId: "openai-codex-subscription",
                      displayName: profile?.displayName ?? "我的 Codex 订阅",
                      model,
                      enabledModels: models.map((item) => item.slug),
                    });
                    onChanged();
                  })
                }
              >
                保存订阅连接
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {error ? <p className="settings-banner settings-banner--error" role="alert">{error}</p> : null}
    </section>
  );
}
