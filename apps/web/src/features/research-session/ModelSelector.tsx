import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { Link, useLocation } from "react-router-dom";
import type { ModelCatalogView, ModelSelection } from "@clew/capture-contracts";
import { useServices } from "../../app/services";
import { Icon } from "../../components/ui";

export function ModelSelector({ value, label, compactLabel, compact = false, disabled = false, busy = false, onChange }: {
  value?: ModelSelection; label: string; compactLabel?: string; compact?: boolean; disabled?: boolean;
  busy?: boolean;
  onChange: (selection: ModelSelection) => void | Promise<void>;
}) {
  const { api } = useServices();
  const location = useLocation();
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState<CSSProperties>({ position: "fixed", top: 16, left: 16 });
  const [catalog, setCatalog] = useState<ModelCatalogView>();
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();

  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const rect = trigger.current?.getBoundingClientRect();
      if (!rect) return;
      const margin = 12, gap = 6;
      const width = Math.min(256, window.innerWidth - margin * 2);
      const anchorTop = Math.max(margin, Math.min(rect.top, window.innerHeight - margin));
      const anchorBottom = Math.max(margin, Math.min(rect.bottom, window.innerHeight - margin));
      const below = window.innerHeight - anchorBottom - gap - margin;
      const above = anchorTop - gap - margin;
      const desiredHeight = Math.min(360, window.innerHeight * 0.55);
      const upwards = below < desiredHeight && above > below;
      setPosition({
        position: "fixed",
        width,
        maxWidth: width,
        left: Math.max(margin, Math.min(rect.left, window.innerWidth - width - margin)),
        top: upwards ? "auto" : anchorBottom + gap,
        bottom: upwards ? window.innerHeight - anchorTop + gap : "auto",
        maxHeight: Math.max(120, Math.min(desiredHeight, upwards ? above : below)),
      });
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open]);

  useEffect(() => { if (disabled) setOpen(false); }, [disabled]);

  useEffect(() => {
    if (!open) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        setOpen(false);
      }
    };
    window.addEventListener("keydown", escape, true);
    return () => window.removeEventListener("keydown", escape, true);
  }, [open]);

  async function load(refresh = false) {
    setLoading(true);
    setError(undefined);
    try {
      setCatalog(await api.getModelCatalog(refresh));
    } catch {
      setError("模型列表读取失败，请重试。");
    } finally {
      setLoading(false);
    }
  }

  async function select(selection: ModelSelection) {
    setSaving(true);
    setError(undefined);
    try {
      await onChange(selection);
      setOpen(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "模型选择未保存，请重试。");
    } finally {
      setSaving(false);
    }
  }

  const visibleGroups = (catalog?.connections ?? [])
    .filter((connection) => connection.enabled && connection.credentialConfigured)
    .map((connection) => ({
      connection,
      models: connection.models.filter((model) => model.enabled !== false),
    }))
    .filter((group) => group.models.length > 0);

  return (
    <div className={`model-status-wrap model-status-wrap--picker${compact ? " model-status-wrap--compact" : ""}`}>
      <button
        ref={trigger}
        type="button"
        className={compact ? "model-status model-status--picker tool-chip-btn composer-model-btn" : "model-status model-status--picker"}
        aria-label={`选择模型，${label}`}
        title={compact ? label : undefined}
        aria-expanded={open}
        aria-controls={id}
        disabled={disabled || busy || saving}
        onClick={() => {
          const next = !open;
          setOpen(next);
          if (next) void load();
        }}
      >
        <span className="model-status__label">{compact ? compactLabel ?? label : label}</span>
        <span className="model-status__chevron" aria-hidden="true">
          <Icon name="chevron-down" size={compact ? 12 : 13} />
        </span>
      </button>

      {open ? createPortal(
        <>
          <button
            type="button"
            className="model-status__menu-overlay"
            aria-label="关闭模型切换菜单"
            onClick={() => setOpen(false)}
          />
          <div
            id={id}
            style={position}
            className="model-picker-menu"
            role="dialog"
            aria-label="选择模型"
          >
            <div className="model-picker-menu__list">
              {loading && visibleGroups.length === 0 ? (
                <p className="model-picker-menu__empty" role="status">读取中…</p>
              ) : null}

              {visibleGroups.map(({ connection, models }) => (
                <section key={connection.connectionId} className="model-picker-menu__group" aria-label={connection.displayName}>
                  <div className="model-picker-menu__group-label">{connection.displayName}</div>
                  {models.map((model) => {
                    const selected = value?.connectionId === connection.connectionId && value.modelId === model.modelId;
                    return (
                      <button
                        type="button"
                        key={model.modelId}
                        className={`model-picker-menu__item${selected ? " is-active" : ""}`}
                        aria-pressed={selected}
                        disabled={disabled || busy || saving}
                        onClick={() => void select({ connectionId: connection.connectionId, modelId: model.modelId })}
                      >
                        <span className="model-picker-menu__name">{model.modelId}</span>
                        <span className="model-picker-menu__meta">
                          {model.capabilities?.vision ? (
                            <span className="model-picker-menu__cap" title="支持视觉理解" aria-label="支持视觉理解">
                              <Icon name="eye" size={12} />
                            </span>
                          ) : null}
                          {model.capabilities?.imageGeneration ? (
                            <span className="model-picker-menu__cap" title="支持图片生成" aria-label="支持图片生成">
                              <Icon name="image" size={12} />
                            </span>
                          ) : null}
                          {selected ? (
                            <span className="model-picker-menu__check" aria-hidden="true">
                              <Icon name="check" size={13} />
                            </span>
                          ) : null}
                        </span>
                      </button>
                    );
                  })}
                </section>
              ))}

              {!loading && visibleGroups.length === 0 ? (
                <p className="model-picker-menu__empty">暂无已启用模型</p>
              ) : null}
            </div>

            {error ? <p role="alert" className="model-picker-menu__error">{error}</p> : null}

            <div className="model-picker-menu__foot">
              <Link
                className="model-picker-menu__settings-link"
                to="/settings/models"
                state={location.pathname === "/settings" || location.pathname.startsWith("/settings/") ? location.state : { backgroundLocation: location }}
                onClick={() => setOpen(false)}
              >
                管理模型…
              </Link>
            </div>
          </div>
        </>,
        document.body,
      ) : null}

      {!open && error ? <p role="alert" className="model-status__menu-error">{error}</p> : null}
    </div>
  );
}
