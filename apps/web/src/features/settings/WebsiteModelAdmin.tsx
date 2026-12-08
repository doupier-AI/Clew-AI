import { useEffect, useState } from "react";
import type { ProviderDefinition } from "@clew/capture-contracts";
import { useServices } from "../../app/services";
import { websiteApi } from "../auth/website-session";
import { notifyAiConfigurationChanged } from "../research-session/ai-configuration-events";
import { ConfirmDialog, Icon, Select, StatusBadge, Switch } from "../../components/ui";

type Prices = Record<string, unknown> & {
  input: string | number;
  cachedInput: string | number;
  output: string | number;
  search: string | number;
};

interface Connection {
  id?: string;
  providerId: string;
  displayName: string;
  baseUrl: string;
  enabled: boolean;
  defaultModel: string;
  models: Array<{ modelId: string; prices: Prices }>;
}

interface DraftModel {
  rowKey: string;
  modelId: string;
  prices: Prices;
  tiersText: string;
  toolsText: string;
}

interface DraftConnection extends Omit<Connection, "models"> {
  models: DraftModel[];
}

let draftModelKeyCounter = 1;
function createDraftModel(model: { modelId: string; prices: Prices }): DraftModel {
  const prices = structuredClone(model.prices);
  return {
    rowKey: `model-row-${draftModelKeyCounter++}`,
    modelId: model.modelId,
    prices,
    tiersText: prices.tiers !== undefined ? JSON.stringify(prices.tiers) : "",
    toolsText: prices.tools !== undefined ? JSON.stringify(prices.tools) : "",
  };
}

function toDraftConnection(value: Connection): DraftConnection {
  return {
    ...structuredClone(value),
    models: value.models.map((item) => createDraftModel(item)),
  };
}

interface OfficialPriceEntry {
  providerId: string;
  modelId: string;
  label: string;
  verifiedAt: string;
  sourceUrl: string;
  note?: string;
  prices: Prices;
}

const emptyPrices = (): Prices => ({ input: "", cachedInput: "", output: "", search: "0", currency: "CNY" });

const CORE_PRICE_FIELDS = [
  ["input", "普通输入 / 百万 token"],
  ["cachedInput", "缓存读取 / 百万 token"],
  ["output", "输出 / 百万 token"],
  ["search", "独立搜索 / 次"],
] as const;

const ADVANCED_PRICE_FIELDS = [
  ["cacheWrite", "缓存写入 / 百万 token"],
  ["cacheWrite5m", "5 分钟缓存写入"],
  ["cacheWrite1h", "1 小时缓存写入"],
] as const;

export function WebsiteModelAdmin({ onChanged, refreshSignal }: { onChanged: () => Promise<void>; refreshSignal?: number }) {
  const { api } = useServices();
  const [connections, setConnections] = useState<Connection[]>([]);
  const [catalog, setCatalog] = useState<ProviderDefinition[]>([]);
  const [priceCatalog, setPriceCatalog] = useState<OfficialPriceEntry[]>([]);
  const [draft, setDraft] = useState<DraftConnection>();
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [deleteTarget, setDeleteTarget] = useState<Connection | null>(null);
  const [appliedCatalogMeta, setAppliedCatalogMeta] = useState<Record<string, OfficialPriceEntry>>({});
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; text: string } | null>(null);

  async function refresh() {
    setConnections(await websiteApi<Connection[]>("/v1/admin/model-connections"));
  }

  useEffect(() => {
    void Promise.all([
      refresh(),
      api.getProviderCatalog().then((all) => setCatalog(all.filter((item) => item.authMode !== "chatgpt_oauth"))),
      websiteApi<OfficialPriceEntry[]>("/v1/admin/model-prices/catalog").then(setPriceCatalog).catch(() => []),
    ]).catch((cause) => setError(cause instanceof Error ? cause.message : "加载平台连接失败。"));
  }, [api, refreshSignal]);

  const edit = (value: Connection) => {
    setDraft(toDraftConnection(value));
    setKey("");
    setMessage("");
    setError("");
    setAppliedCatalogMeta({});
    setTestResult(null);
  };

  async function testConnection(target: DraftConnection) {
    const model = target.defaultModel || target.models.find((item) => item.modelId.trim())?.modelId.trim() || "";
    setTesting(true);
    setTestResult(null);
    try {
      const result = await websiteApi<{ ok: true; model: string; durationMs?: number } | { ok: false; error: string }>(
        "/v1/admin/model-connections/test",
        "POST",
        { id: target.id, providerId: target.providerId, baseUrl: target.baseUrl, model, apiKey: key || undefined },
      );
      setTestResult(result.ok
        ? { ok: true, text: `连接正常 · ${result.model}${result.durationMs !== undefined ? ` · ${result.durationMs}ms` : ""}` }
        : { ok: false, text: `连接失败：${result.error}` });
    } catch (cause) {
      setTestResult({ ok: false, text: cause instanceof Error ? cause.message : "连接测试失败。" });
    } finally {
      setTesting(false);
    }
  }

  function updatePrice(rowKey: string, name: string, value: unknown) {
    setDraft((current) =>
      current && {
        ...current,
        models: current.models.map((model) =>
          model.rowKey !== rowKey
            ? model
            : {
                ...model,
                prices: {
                  ...model.prices,
                  [name]: value === "" && !["input", "cachedInput", "output", "search"].includes(name) ? undefined : value,
                },
              },
        ),
      },
    );
  }

  function updateDraftModelText(rowKey: string, field: "tiersText" | "toolsText", value: string) {
    setDraft((current) =>
      current && {
        ...current,
        models: current.models.map((model) =>
          model.rowKey !== rowKey ? model : { ...model, [field]: value },
        ),
      },
    );
  }

  function applyCatalogEntry(rowKey: string, entry: OfficialPriceEntry) {
    setDraft((current) => {
      if (!current) return current;
      const target = current.models.find((item) => item.rowKey === rowKey);
      const prevModelId = target?.modelId ?? "";
      const nextModelId = prevModelId.trim() || entry.modelId;
      const clonedPrices = structuredClone(entry.prices);
      return {
        ...current,
        defaultModel: current.defaultModel || nextModelId,
        models: current.models.map((model) =>
          model.rowKey === rowKey
            ? {
                ...model,
                modelId: nextModelId,
                prices: clonedPrices,
                tiersText: clonedPrices.tiers !== undefined ? JSON.stringify(clonedPrices.tiers) : "",
                toolsText: clonedPrices.tools !== undefined ? JSON.stringify(clonedPrices.tools) : "",
              }
            : model,
        ),
      };
    });
    setAppliedCatalogMeta((curr) => ({ ...curr, [rowKey]: entry }));
  }

  const handleDelete = async (target: Connection) => {
    if (!target.id) return;
    setBusy(true);
    setMessage("");
    setError("");
    try {
      await websiteApi(`/v1/admin/model-connections/${encodeURIComponent(target.id)}`, "DELETE");
      if (draft?.id === target.id) setDraft(undefined);
      await refresh();
      await onChanged();
      notifyAiConfigurationChanged(await api.getAiConfiguration());
      setMessage(`已删除平台连接「${target.displayName}」。`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "删除失败。");
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="settings-card" aria-label="平台模型与定价">
      <div className="settings-card__head">
        <div>
          <h2 className="settings-card__title">平台供应商与开放模型定价</h2>
          <p className="settings-card__desc">
            平台凭据由管理员统一托管，用户只能使用此处开放的模型。每次请求在发起瞬间冻结单价，后续修改定价绝不追扣历史调用。
          </p>
        </div>
        <button
          type="button"
          className="clew-ui-btn clew-ui-btn--primary"
          disabled={busy || !catalog.length}
          onClick={() => {
            const first = catalog.find((item) => item.id === "deepseek") ?? catalog[0]!;
            edit({
              providerId: first.id,
              displayName: `${first.label} 平台通道`,
              baseUrl: first.defaultBaseUrl,
              enabled: true,
              defaultModel: first.defaultModel || "",
              models: [{ modelId: first.defaultModel || "", prices: emptyPrices() }],
            });
          }}
        >
          <Icon name="plus" size={14} />
          <span>添加平台连接</span>
        </button>
      </div>

      {connections.length > 0 ? (
        <div className="settings-conn-list">
          {connections.map((connection) => (
            <div key={connection.id} className="settings-conn-row">
              <div className="settings-conn-row__main">
                <div className="settings-conn-row__title-line">
                  <span className={`provider-status-dot${connection.enabled ? " is-active" : ""}`} aria-hidden="true" />
                  <p className="settings-conn-row__name">{connection.displayName}</p>
                  <StatusBadge tone={connection.enabled ? "success" : "muted"} dot={connection.enabled}>
                    {connection.enabled ? "已开放" : "已停用"}
                  </StatusBadge>
                </div>
                <p className="settings-conn-row__meta">
                  {connection.providerId} · 默认 {connection.defaultModel} · 开放 {connection.models.map((m) => m.modelId).join("、")}
                </p>
              </div>
              <div className="settings-conn-row__actions">
                <button
                  type="button"
                  className="clew-ui-btn clew-ui-btn--secondary"
                  disabled={busy}
                  onClick={() => edit(connection)}
                >
                  配置定价
                </button>
                <button
                  type="button"
                  className="clew-ui-btn clew-ui-btn--danger-outline"
                  disabled={busy}
                  aria-label={`删除平台连接 ${connection.displayName}`}
                  onClick={() => setDeleteTarget(connection)}
                >
                  <Icon name="trash" size={14} />
                  <span>删除</span>
                </button>
              </div>
            </div>
          ))}
        </div>
      ) : (
        <div className="settings-empty-box">
          <p className="settings-note">尚未配置平台模型连接。点击右上角「添加平台连接」，并可一键载入主流模型官方公开参考价。</p>
        </div>
      )}

      {draft ? (
        <form
          className="settings-stack"
          onSubmit={(event) => {
            event.preventDefault();
            const normalizedModels: Array<{ modelId: string; prices: Prices }> = [];
            for (const model of draft.models) {
              const nextPrices: Prices = { ...model.prices };
              const trimmedTiers = model.tiersText.trim();
              if (!trimmedTiers) {
                delete nextPrices.tiers;
              } else {
                try {
                  const parsed = JSON.parse(trimmedTiers);
                  if (!Array.isArray(parsed)) throw new Error("not array");
                  nextPrices.tiers = parsed;
                } catch {
                  setError(`模型「${model.modelId || "未命名"}」的长上下文阶梯价必须是有效的 JSON 数组。`);
                  return;
                }
              }
              const trimmedTools = model.toolsText.trim();
              if (!trimmedTools) {
                delete nextPrices.tools;
              } else {
                try {
                  const parsed = JSON.parse(trimmedTools);
                  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not object");
                  nextPrices.tools = parsed;
                } catch {
                  setError(`模型「${model.modelId || "未命名"}」的独立工具费用必须是有效的 JSON 对象。`);
                  return;
                }
              }
              normalizedModels.push({ modelId: model.modelId, prices: nextPrices });
            }
            setBusy(true);
            setMessage("");
            setError("");
            void (async () => {
              try {
                await websiteApi("/v1/admin/model-connections", "POST", {
                  ...draft,
                  models: normalizedModels,
                  apiKey: key || undefined,
                });
                setKey("");
                setDraft(undefined);
                await refresh();
                await onChanged();
                notifyAiConfigurationChanged(await api.getAiConfiguration());
                setMessage("平台连接与定价已保存。");
              } catch (cause) {
                setError(cause instanceof Error ? cause.message : "保存失败。");
              } finally {
                setBusy(false);
              }
            })();
          }}
        >
          <div className="admin-form-grid">
            <div className="admin-field">
              <span className="admin-field__label">供应商</span>
              <Select
                ariaLabel="供应商"
                value={draft.providerId}
                disabled={Boolean(draft.id)}
                options={catalog.map((item) => ({ value: item.id, label: item.label }))}
                onChange={(next) => {
                  const item = catalog.find((entry) => entry.id === next);
                  if (item) setDraft({ ...draft, providerId: item.id, baseUrl: item.defaultBaseUrl });
                }}
              />
            </div>
            <label className="admin-field">
              <span className="admin-field__label">平台连接名称</span>
              <input
                className="settings-input"
                required
                value={draft.displayName}
                onChange={(event) => setDraft({ ...draft, displayName: event.target.value })}
              />
            </label>
            {draft.providerId.startsWith("custom") ? (
              <label className="admin-field">
                <span className="admin-field__label">服务地址（Base URL）</span>
                <input
                  className="settings-input settings-input--mono"
                  type="url"
                  required
                  value={draft.baseUrl}
                  onChange={(event) => setDraft({ ...draft, baseUrl: event.target.value })}
                />
              </label>
            ) : null}
            <label className="admin-field">
              <span className="admin-field__label">平台 API Key{draft.id ? "（留空保留现有凭据）" : ""}</span>
              <input
                className="settings-input settings-input--mono"
                type="password"
                autoComplete="new-password"
                required={!draft.id}
                value={key}
                onChange={(event) => setKey(event.target.value)}
              />
            </label>
            <div className="admin-field">
              <span className="admin-field__label">开放状态</span>
              <div className="settings-row__inline">
                <Switch
                  checked={draft.enabled}
                  ariaLabel="开放此连接"
                  onChange={(checked) => setDraft({ ...draft, enabled: checked })}
                />
                <span className="settings-note">{draft.enabled ? "已开放给用户" : "已停用"}</span>
              </div>
            </div>
          </div>
          {draft.id === "website-platform" ? (
            <p className="settings-note">
              环境变量 CLEW_PLATFORM_API_KEY 只在首次启动时导入一次；之后以这里保存的 Key 为准，单独修改 .env 不会生效。更换 Key 后可先点「测试连接」验证再保存。
            </p>
          ) : null}

          {draft.models.map((model, index) => {
            const providerCatalog = priceCatalog.filter((entry) => entry.providerId === draft.providerId);
            const selectableCatalog = providerCatalog.length > 0 ? providerCatalog : priceCatalog;
            const appliedMeta = appliedCatalogMeta[model.rowKey]
              ?? priceCatalog.find((entry) => entry.providerId === draft.providerId && entry.modelId === model.modelId);
            const currency = String(model.prices.currency ?? "CNY");

            return (
              <div key={model.rowKey} className="admin-model-fieldset">
                <div className="admin-model-fieldset__head">
                  <h3 className="admin-model-fieldset__title">开放模型 {index + 1}</h3>
                  <button
                    type="button"
                    className="clew-ui-btn clew-ui-btn--ghost"
                    disabled={draft.models.length === 1}
                    onClick={() => {
                      setDraft({ ...draft, models: draft.models.filter((item) => item.rowKey !== model.rowKey) });
                      setAppliedCatalogMeta((curr) => {
                        const next = { ...curr };
                        delete next[model.rowKey];
                        return next;
                      });
                    }}
                  >
                    移除此模型
                  </button>
                </div>

                {/* 一键载入官方参考价 */}
                {selectableCatalog.length > 0 ? (
                  <div className="admin-catalog-bar">
                    <div className="admin-field" style={{ flex: "1 1 240px" }}>
                      <span className="admin-field__label">一键载入官方公开参考价</span>
                      <Select
                        ariaLabel={`为模型 ${index + 1} 选择官方参考价`}
                        value=""
                        placeholder="选择内置官方价目表快速填入…"
                        options={selectableCatalog.map((entry) => ({
                          value: `${entry.providerId}:${entry.modelId}`,
                          label: `${entry.label}（${entry.modelId} · 核对 ${entry.verifiedAt}）`,
                        }))}
                        onChange={(next) => {
                          const picked = selectableCatalog.find(
                            (entry) => `${entry.providerId}:${entry.modelId}` === next,
                          );
                          if (picked) applyCatalogEntry(model.rowKey, picked);
                        }}
                      />
                    </div>
                    {appliedMeta ? (
                      <div className="admin-catalog-bar__meta">
                        核对日期：{appliedMeta.verifiedAt} ·{" "}
                        <a href={appliedMeta.sourceUrl} target="_blank" rel="noreferrer">
                          官方价目页
                        </a>
                        {appliedMeta.note ? ` · ${appliedMeta.note}` : ""}
                      </div>
                    ) : null}
                  </div>
                ) : null}

                <div className="admin-form-grid">
                  <label className="admin-field">
                    <span className="admin-field__label">模型 ID</span>
                    <input
                      className="settings-input settings-input--mono"
                      required
                      value={model.modelId}
                      onChange={(event) =>
                        setDraft({
                          ...draft,
                          defaultModel: draft.defaultModel === model.modelId ? event.target.value : draft.defaultModel,
                          models: draft.models.map((item) => (item.rowKey === model.rowKey ? { ...item, modelId: event.target.value } : item)),
                        })
                      }
                    />
                  </label>
                  {CORE_PRICE_FIELDS.map(([name, label]) => (
                    <label key={name} className="admin-field">
                      <span className="admin-field__label">{label}</span>
                      <input
                        className="settings-input"
                        type="number"
                        min="0"
                        step="any"
                        required
                        value={String(model.prices[name] ?? "")}
                        onChange={(event) => updatePrice(model.rowKey, name, event.target.value)}
                      />
                    </label>
                  ))}
                  <div className="admin-field">
                    <span className="admin-field__label">原币种</span>
                    <Select
                      ariaLabel="原币种"
                      value={currency}
                      options={[
                        { value: "CNY", label: "CNY（人民币）" },
                        { value: "USD", label: "USD（美元）" },
                      ]}
                      onChange={(nextCurrency) => {
                        updatePrice(model.rowKey, "currency", nextCurrency);
                        if (nextCurrency !== "CNY" && !model.prices.cnyPerUnit) {
                          updatePrice(model.rowKey, "cnyPerUnit", "7.25");
                        }
                      }}
                    />
                  </div>
                  {currency !== "CNY" ? (
                    <label className="admin-field">
                      <span className="admin-field__label">每 1 {currency} 折合人民币（元）</span>
                      <input
                        className="settings-input"
                        type="number"
                        min="0"
                        step="any"
                        required
                        value={String(model.prices.cnyPerUnit ?? "")}
                        onChange={(event) => updatePrice(model.rowKey, "cnyPerUnit", event.target.value)}
                      />
                    </label>
                  ) : null}
                </div>

                {model.prices.schedule ? (
                  <p className="settings-note">已启用工作日峰谷定价规则（周一至周五 9:00–12:00 / 14:00–18:00 原价，其余时段含周末自动 5 折）。</p>
                ) : null}
                {Array.isArray(model.prices.tiers) && model.prices.tiers.length > 0 ? (
                  <p className="settings-note">
                    已启用长上下文阶梯定价（{model.prices.tiers.length} 档，例如超过 {(model.prices.tiers[0] as { aboveInputTokens?: number }).aboveInputTokens?.toLocaleString()} 输入 token 自动切换阶梯单价）。
                  </p>
                ) : null}

                <details className="admin-advanced-details">
                  <summary>高级定价选项（缓存写入 / 长上下文阶梯 / 生效时间 / 工具费）</summary>
                  <div className="admin-form-grid">
                    {ADVANCED_PRICE_FIELDS.map(([name, label]) => (
                      <label key={name} className="admin-field">
                        <span className="admin-field__label">{label}</span>
                        <input
                          className="settings-input"
                          type="number"
                          min="0"
                          step="any"
                          value={String(model.prices[name] ?? "")}
                          onChange={(event) => updatePrice(model.rowKey, name, event.target.value)}
                        />
                      </label>
                    ))}
                    <label className="admin-field">
                      <span className="admin-field__label">价格生效时间（ISO 8601）</span>
                      <input
                        className="settings-input settings-input--mono"
                        placeholder="留空立即生效"
                        value={String(model.prices.effectiveFrom ?? "")}
                        onChange={(event) => updatePrice(model.rowKey, "effectiveFrom", event.target.value)}
                      />
                    </label>
                    <label className="admin-field">
                      <span className="admin-field__label">长上下文阶梯价（JSON 数组）</span>
                      <input
                        className="settings-input settings-input--mono"
                        placeholder='[{"aboveInputTokens":200000,"input":"2.5","cachedInput":"0.625","output":"15"}]'
                        value={model.tiersText}
                        onChange={(event) => updateDraftModelText(model.rowKey, "tiersText", event.target.value)}
                        onBlur={(event) => {
                          const trimmed = event.target.value.trim();
                          if (!trimmed) {
                            updatePrice(model.rowKey, "tiers", undefined);
                            return;
                          }
                          try {
                            const parsed = JSON.parse(trimmed);
                            if (!Array.isArray(parsed)) throw new Error("not array");
                            updatePrice(model.rowKey, "tiers", parsed);
                            setError("");
                          } catch {
                            setError("长上下文阶梯价必须是有效的 JSON 数组。");
                          }
                        }}
                      />
                    </label>
                    <label className="admin-field">
                      <span className="admin-field__label">独立工具费用（JSON 对象）</span>
                      <input
                        className="settings-input settings-input--mono"
                        value={model.toolsText}
                        placeholder='{"web_search":"0.01"}'
                        onChange={(event) => updateDraftModelText(model.rowKey, "toolsText", event.target.value)}
                        onBlur={(event) => {
                          const trimmed = event.target.value.trim();
                          if (!trimmed) {
                            updatePrice(model.rowKey, "tools", undefined);
                            return;
                          }
                          try {
                            const parsed = JSON.parse(trimmed);
                            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not object");
                            updatePrice(model.rowKey, "tools", parsed);
                            setError("");
                          } catch {
                            setError("独立工具费用必须是有效的 JSON 对象。");
                          }
                        }}
                      />
                    </label>
                  </div>
                </details>
              </div>
            );
          })}

          <div className="settings-row__inline">
            <button
              type="button"
              className="clew-ui-btn clew-ui-btn--secondary"
              onClick={() => setDraft({ ...draft, models: [...draft.models, createDraftModel({ modelId: "", prices: emptyPrices() })] })}
            >
              <Icon name="plus" size={14} />
              <span>添加开放模型</span>
            </button>
            <div className="admin-field" style={{ minWidth: "220px" }}>
              <span className="admin-field__label">默认开放模型</span>
              <Select
                ariaLabel="默认开放模型"
                value={draft.defaultModel}
                placeholder="请选择"
                options={draft.models
                  .filter((model) => Boolean(model.modelId))
                  .map((model) => ({ value: model.modelId, label: model.modelId }))}
                onChange={(next) => setDraft({ ...draft, defaultModel: next })}
              />
            </div>
          </div>

          <div className="settings-foot">
            {testResult ? (
              <StatusBadge tone={testResult.ok ? "success" : "danger"} dot>
                <span role="status">{testResult.text}</span>
              </StatusBadge>
            ) : null}
            <div className="settings-foot__actions">
              <button
                type="button"
                className="clew-ui-btn clew-ui-btn--secondary"
                disabled={busy || testing}
                onClick={() => void testConnection(draft)}
              >
                {testing ? "测试中…" : "测试连接"}
              </button>
              <button
                type="button"
                className="clew-ui-btn clew-ui-btn--ghost"
                disabled={busy}
                onClick={() => {
                  setDraft(undefined);
                  setKey("");
                  setTestResult(null);
                }}
              >
                取消
              </button>
              <button type="submit" className="clew-ui-btn clew-ui-btn--primary" disabled={busy}>
                保存平台连接与定价
              </button>
            </div>
          </div>
        </form>
      ) : null}

      {message ? <p className="settings-banner settings-banner--ok" role="status">{message}</p> : null}
      {error ? <p className="settings-banner settings-banner--error" role="alert">{error}</p> : null}

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        title={`删除平台连接「${deleteTarget?.displayName ?? ""}」？`}
        description="删除后用户将无法再通过该平台连接发起免费调用，历史计费与对账流水完整保留。"
        confirmLabel="确认删除"
        cancelLabel="取消"
        tone="danger"
        busy={busy}
        onCancel={() => setDeleteTarget(null)}
        onConfirm={() => {
          const target = deleteTarget;
          setDeleteTarget(null);
          if (target) void handleDelete(target);
        }}
      />
    </section>
  );
}
