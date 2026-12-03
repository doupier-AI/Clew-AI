import { THINKING_LABELS, normalizeThinkingValue, thinkingIsEnabled, type ThinkingValue, type ModelSelection } from "@clew/capture-contracts";
import { ModelSelector } from "./ModelSelector";
import { useServices } from "../../app/services";
import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { Icon, Select } from "../../components/ui";
import { useAiRouteConfiguration } from "./useAiRouteConfiguration";

const THINKING_DESCRIPTIONS: Partial<Record<ThinkingValue, string>> = {
  off: "直接作答，响应最快",
  minimal: "极简思考，仅保留基本推理",
  low: "轻度推理与简要核验",
  medium: "均衡推理深度与响应速度",
  high: "深入推演复杂因果问题",
  xhigh: "极高强度推理与多步验证",
  max: "最高强度推理预算",
  ultra: "旗舰全深度推理",
  on: "开启思考过程",
  provider_default: "沿用模型供应商默认策略",
};

export function ModelStatusIndicator({
  variant = "status",
  disabled = false,
  busy = false,
  onSavingChange,
  selection,
  onChange,
  thinking,
  onThinkingChange,
}: {
  variant?: "status" | "picker" | "composer";
  disabled?: boolean;
  selection?: ModelSelection;
  busy?: boolean;
  onSavingChange?: (saving: boolean) => void;
  thinking?: ThinkingValue;
  onThinkingChange?: (thinking: ThinkingValue) => void | Promise<void>;
  onChange?: (selection: ModelSelection, thinking?: ThinkingValue) => void | Promise<void>;
}) {
  const { api } = useServices();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const changeSaving = (value: boolean) => {
    if (mounted.current) setSaving(value);
    onSavingChange?.(value);
  };
  const state = useAiRouteConfiguration("chat", selection);
  const route =
    state.kind === "ready" &&
    (!selection || (state.route.model === selection.modelId && state.route.providerProfileId === selection.connectionId))
      ? state.route
      : undefined;
  const value =
    selection ??
    (route?.providerProfileId && route.model ? { connectionId: route.providerProfileId, modelId: route.model } : undefined);
  const label =
    state.kind === "ready" && state.mode === "demo"
      ? "本地演示模式｜非真实 AI｜未联网检索"
      : !route?.model && state.kind === "ready" && state.modelError
        ? `模型不可用：${state.modelError}`
        : value
          ? `${value.modelId} · ${route?.connectionName ?? route?.provider ?? "已选连接"}`
          : route?.model
            ? `${route.model} · ${route.provider ?? ""}`
            : "选择模型";
  const compactModelName =
    state.kind === "ready" && state.mode === "demo"
      ? "演示模式"
      : !route?.model && state.kind === "ready" && state.modelError
        ? "模型不可用"
        : value?.modelId ?? route?.model ?? "选择模型";
  const capability = route?.thinkingCapability;
  const selectedThinking = capability ? normalizeThinkingValue(thinking, capability) : undefined;

  const [thinkingOpen, setThinkingOpen] = useState(false);
  const thinkingId = useId();
  const thinkingTriggerRef = useRef<HTMLButtonElement>(null);
  const thinkingPopoverRef = useRef<HTMLDivElement>(null);
  const [thinkingPosition, setThinkingPosition] = useState<CSSProperties>({ position: "fixed", bottom: 72, left: 16 });
  const thinkingLocked = disabled || busy || saving || !capability || capability.values.length < 2;

  useEffect(() => {
    if (thinkingLocked) setThinkingOpen(false);
  }, [thinkingLocked]);

  useLayoutEffect(() => {
    if (!thinkingOpen) return;
    const place = () => {
      const rect = thinkingTriggerRef.current?.getBoundingClientRect();
      if (!rect) return;
      const margin = 12;
      const gap = 8;
      const width = Math.min(236, window.innerWidth - margin * 2);
      const below = window.innerHeight - rect.bottom - gap - margin;
      const above = rect.top - gap - margin;
      const openBelow = above < 190 && below > above;
      setThinkingPosition({
        position: "fixed",
        width,
        left: Math.max(margin, Math.min(rect.left, window.innerWidth - width - margin)),
        ...(openBelow
          ? { top: rect.bottom + gap, maxHeight: Math.max(120, below) }
          : { bottom: Math.max(margin, window.innerHeight - rect.top + gap), maxHeight: Math.max(120, above) }),
      });
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [thinkingOpen]);

  useEffect(() => {
    if (!thinkingOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (thinkingTriggerRef.current?.contains(target) || thinkingPopoverRef.current?.contains(target)) return;
      setThinkingOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        setThinkingOpen(false);
        thinkingTriggerRef.current?.focus({ preventScroll: true });
      }
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [thinkingOpen]);

  async function selectThinkingValue(nextValue: ThinkingValue): Promise<void> {
    if (!onThinkingChange) return;
    setThinkingOpen(false);
    changeSaving(true);
    setError(undefined);
    try {
      await onThinkingChange(nextValue);
    } catch {
      if (mounted.current) setError("思考选项未保存，请重试。");
    } finally {
      changeSaving(false);
    }
  }

  return (
    <div className={variant === "composer" ? "model-thinking-controls model-thinking-controls--composer" : "model-thinking-controls"}>
      <ModelSelector
        value={value}
        label={label}
        compact={variant === "composer"}
        compactLabel={compactModelName}
        disabled={disabled || !onChange}
        busy={busy || saving}
        onChange={async (nextSelection) => {
          changeSaving(true);
          setError(undefined);
          try {
            const config = await api.getAiConfiguration(nextSelection);
            if (!mounted.current) return;
            const nextCapability = config.routes.chat.thinkingCapability;
            await onChange?.(nextSelection, nextCapability ? normalizeThinkingValue(thinking, nextCapability) : undefined);
          } finally {
            changeSaving(false);
          }
        }}
      />
      {onThinkingChange ? (
        variant === "composer" ? (
          <div className="thinking-popover-wrap">
            <button
              ref={thinkingTriggerRef}
              type="button"
              className={`tool-icon-btn tool-toggle-btn thinking-chip-btn${selectedThinking && thinkingIsEnabled(selectedThinking) ? " is-toggled" : ""}`}
              aria-label={selectedThinking ? `思考强度，${THINKING_LABELS[selectedThinking]}` : "思考强度"}
              aria-expanded={thinkingOpen}
              aria-controls={thinkingId}
              disabled={thinkingLocked}
              title={
                capability?.reason ??
                (capability && capability.values.length < 2
                  ? "当前模型不支持调整思考强度"
                  : selectedThinking
                    ? `深度思考：${THINKING_LABELS[selectedThinking]}`
                    : "调整思考强度")
              }
              onClick={() => setThinkingOpen((open) => !open)}
            >
              <Icon name="lightbulb" size={15} />
            </button>
            {thinkingOpen && capability && typeof document !== "undefined"
              ? createPortal(
                  <div
                    ref={thinkingPopoverRef}
                    id={thinkingId}
                    className="tool-popover thinking-popover"
                    style={thinkingPosition}
                    role="dialog"
                    aria-label="深度思考档位"
                  >
                    <div className="tool-popover__title">
                      <span>深度思考档位</span>
                      <span>Reasoning</span>
                    </div>
                    <div className="tool-popover__list">
                      {capability.values.map((option) => {
                        const activeOption = option === selectedThinking;
                        return (
                          <button
                            key={option}
                            type="button"
                            className={`tool-option${activeOption ? " is-selected" : ""}`}
                            aria-pressed={activeOption}
                            onClick={() => void selectThinkingValue(option)}
                          >
                            <span className="tool-option__main">
                              <span className="tool-option__label">{THINKING_LABELS[option]}</span>
                              <span className="tool-option__desc">{THINKING_DESCRIPTIONS[option] ?? ""}</span>
                            </span>
                            <span className="tool-option__check" aria-hidden="true" />
                          </button>
                        );
                      })}
                    </div>
                  </div>,
                  document.body,
                )
              : null}
            {state.kind === "failed" ? <span className="sr-only" role="status">无法读取思考能力</span> : null}
            {error ? <span className="composer-inline-error" role="alert">{error}</span> : null}
          </div>
        ) : (
          <div className="thinking-control" title={capability?.reason}>
            <span className="thinking-control__label">思考</span>
            <Select
              ariaLabel="思考模式"
              value={selectedThinking ?? "provider_default"}
              disabled={thinkingLocked}
              options={
                capability
                  ? capability.values.map((option) => ({
                      value: option,
                      label: THINKING_LABELS[option],
                    }))
                  : [{ value: "provider_default", label: "读取能力中…" }]
              }
              onChange={(next) => {
                void selectThinkingValue(next as ThinkingValue);
              }}
            />
            {capability?.reason ? (
              <span className="thinking-control__hint" role="status">
                {capability.reason}
              </span>
            ) : null}
            {state.kind === "failed" ? <span role="status">无法读取思考能力</span> : null}
            {error ? <span role="alert">{error}</span> : null}
          </div>
        )
      ) : null}
    </div>
  );
}
