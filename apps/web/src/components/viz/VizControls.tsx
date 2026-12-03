import { Icon } from "../ui";
import { resolveVizColor } from "./palette";
import type { VizLayerMeta, VizParamDef, VizStepMeta, VizSurfaceMode } from "./types";

const SPEED_OPTIONS = [0.5, 1, 2] as const;

function formatParamValue(value: number, step: number, unit?: string): string {
  const decimals = step >= 1 ? 0 : Math.min(4, Math.max(1, Math.ceil(-Math.log10(step))));
  const formatted = Number(value.toFixed(decimals)).toString();
  return unit ? `${formatted}${unit}` : formatted;
}

export interface VizTimelineBarProps {
  time: number;
  duration: number;
  playing: boolean;
  speed: number;
  onTogglePlay: () => void;
  onSeek: (nextTime: number) => void;
  onCycleSpeed: () => void;
  onResetTime: () => void;
  compact?: boolean;
}

export function VizTimelineBar({
  time,
  duration,
  playing,
  speed,
  onTogglePlay,
  onSeek,
  onCycleSpeed,
  onResetTime,
  compact = false,
}: VizTimelineBarProps) {
  const safeDuration = Math.max(0.5, duration);
  const sliderValue = Math.min(safeDuration, Math.max(0, time % safeDuration));
  return (
    <div className="clew-viz-timeline" role="group" aria-label="动画时间轴控制">
      <button
        type="button"
        className="clew-viz-icon-btn clew-viz-icon-btn--accent"
        aria-label={playing ? "暂停动画" : "播放动画"}
        title={playing ? "暂停" : "播放"}
        onClick={onTogglePlay}
      >
        <Icon name={playing ? "pause" : "play"} size={13} />
      </button>
      <input
        type="range"
        className="clew-viz-slider clew-viz-timeline__scrubber"
        aria-label="动画时间 t"
        min={0}
        max={safeDuration}
        step={0.05}
        value={Number(sliderValue.toFixed(2))}
        onChange={(event) => onSeek(Number(event.currentTarget.value))}
      />
      <span className="clew-viz-timeline__readout" aria-live="off">
        {time.toFixed(1)}s
      </span>
      {!compact ? (
        <button
          type="button"
          className="clew-viz-pill-btn"
          aria-label={`切换播放倍速，当前 ${speed}x`}
          title="切换倍速"
          onClick={onCycleSpeed}
        >
          {speed}×
        </button>
      ) : null}
      <button
        type="button"
        className="clew-viz-icon-btn"
        aria-label="重置时间"
        title="重置时间"
        onClick={onResetTime}
      >
        <Icon name="refresh" size={13} />
      </button>
    </div>
  );
}

export function nextVizSpeed(current: number): number {
  const idx = SPEED_OPTIONS.indexOf(current as (typeof SPEED_OPTIONS)[number]);
  return SPEED_OPTIONS[(idx + 1) % SPEED_OPTIONS.length]!;
}

export interface VizParamListProps {
  params: readonly VizParamDef[];
  values: Readonly<Record<string, number>>;
  onChange: (name: string, value: number) => void;
  onResetAll: () => void;
  layout?: "inline" | "sidebar";
}

export function VizParamList({
  params,
  values,
  onChange,
  onResetAll,
  layout = "inline",
}: VizParamListProps) {
  if (params.length === 0) return null;
  const isDirty = params.some((p) => Math.abs((values[p.name] ?? p.value) - p.value) > 1e-9);

  if (layout === "sidebar") {
    return (
      <section className="clew-viz-sidebar-section" aria-label="参数调节">
        <div className="clew-viz-sidebar-section__head">
          <h3 className="clew-viz-sidebar-section__title">参数</h3>
          <button
            type="button"
            className="clew-viz-text-btn"
            disabled={!isDirty}
            onClick={onResetAll}
          >
            重置参数
          </button>
        </div>
        <div className="clew-viz-sidebar-params">
          {params.map((param) => {
            const current = values[param.name] ?? param.value;
            return (
              <label key={param.name} className="clew-viz-param-field">
                <span className="clew-viz-param-field__meta">
                  <span className="clew-viz-param-field__label">{param.label}</span>
                  <span className="clew-viz-param-field__value">
                    {formatParamValue(current, param.step, param.unit)}
                  </span>
                </span>
                <input
                  type="range"
                  className="clew-viz-slider"
                  aria-label={param.label}
                  min={param.min}
                  max={param.max}
                  step={param.step}
                  value={current}
                  onChange={(event) => onChange(param.name, Number(event.currentTarget.value))}
                />
              </label>
            );
          })}
        </div>
      </section>
    );
  }

  return (
    <div className="clew-viz-params-row" role="group" aria-label="参数滑块">
      <div className="clew-viz-params-row__list">
        {params.map((param) => {
          const current = values[param.name] ?? param.value;
          return (
            <label key={param.name} className="clew-viz-param-inline">
              <span className="clew-viz-param-inline__label">{param.label}</span>
              <input
                type="range"
                className="clew-viz-slider clew-viz-param-inline__slider"
                aria-label={param.label}
                min={param.min}
                max={param.max}
                step={param.step}
                value={current}
                onChange={(event) => onChange(param.name, Number(event.currentTarget.value))}
              />
              <span className="clew-viz-param-inline__value">
                {formatParamValue(current, param.step, param.unit)}
              </span>
            </label>
          );
        })}
      </div>
      <button
        type="button"
        className="clew-viz-text-btn"
        disabled={!isDirty}
        onClick={onResetAll}
      >
        重置
      </button>
    </div>
  );
}

export interface VizStepControlsProps {
  steps: readonly VizStepMeta[];
  activeStep: number;
  onSelectStep: (index: number) => void;
  compact?: boolean;
}

export function VizStepControls({
  steps,
  activeStep,
  onSelectStep,
  compact = false,
}: VizStepControlsProps) {
  if (steps.length === 0) return null;
  const current = steps[Math.min(steps.length - 1, Math.max(0, activeStep))]!;
  const hasAnyDescription = steps.some((step) => Boolean(step.description));

  return (
    <div className="clew-viz-steps" role="group" aria-label="分步演示控制">
      <div className="clew-viz-steps__tabs">
        {steps.map((step) => {
          const active = step.index === current.index;
          return (
            <button
              key={step.index}
              type="button"
              className={`clew-viz-step-btn${active ? " is-active" : ""}`}
              aria-pressed={active}
              onClick={() => onSelectStep(step.index)}
            >
              {step.title}
            </button>
          );
        })}
      </div>
      {hasAnyDescription && !compact ? (
        <p className="clew-viz-steps__caption" title={current.description ?? ""}>
          {current.description ?? "\u00a0"}
        </p>
      ) : null}
    </div>
  );
}

export interface VizLayerControlsProps {
  layers: readonly VizLayerMeta[];
  hiddenLayers: ReadonlySet<string>;
  surface: VizSurfaceMode;
  onToggleLayer: (layerId: string) => void;
  layout?: "inline" | "sidebar";
}

export function VizLayerControls({
  layers,
  hiddenLayers,
  surface,
  onToggleLayer,
  layout = "inline",
}: VizLayerControlsProps) {
  if (layers.length === 0) return null;

  if (layout === "sidebar") {
    return (
      <section className="clew-viz-sidebar-section" aria-label="图层显隐控制">
        <div className="clew-viz-sidebar-section__head">
          <h3 className="clew-viz-sidebar-section__title">图层</h3>
        </div>
        <div className="clew-viz-sidebar-layers">
          {layers.map((layer) => {
            const visible = !hiddenLayers.has(layer.id);
            const swatch = resolveVizColor(layer.color, surface);
            return (
              <button
                key={layer.id}
                type="button"
                className={`clew-viz-layer-row${visible ? "" : " is-hidden"}`}
                aria-pressed={visible}
                aria-label={`${visible ? "隐藏" : "显示"}图层 ${layer.label}`}
                onClick={() => onToggleLayer(layer.id)}
              >
                <span className="clew-viz-layer-dot" style={{ backgroundColor: swatch }} aria-hidden="true" />
                <span className="clew-viz-layer-row__label">{layer.label}</span>
                <Icon name={visible ? "eye" : "eye-off"} size={14} />
              </button>
            );
          })}
        </div>
      </section>
    );
  }

  return (
    <div className="clew-viz-layers-row" role="group" aria-label="图例与图层开关">
      {layers.map((layer) => {
        const visible = !hiddenLayers.has(layer.id);
        const swatch = resolveVizColor(layer.color, surface);
        return (
          <button
            key={layer.id}
            type="button"
            className={`clew-viz-layer-chip${visible ? "" : " is-hidden"}`}
            aria-pressed={visible}
            aria-label={`${visible ? "隐藏" : "显示"}图层 ${layer.label}`}
            onClick={() => onToggleLayer(layer.id)}
          >
            <span className="clew-viz-layer-dot" style={{ backgroundColor: swatch }} aria-hidden="true" />
            <span className="clew-viz-layer-chip__label">{layer.label}</span>
          </button>
        );
      })}
    </div>
  );
}
