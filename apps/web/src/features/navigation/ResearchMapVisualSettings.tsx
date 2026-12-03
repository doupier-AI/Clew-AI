import { useEffect } from "react";
import { Button, Icon, SegmentedControl, Switch, type SegmentedOption } from "../../components/ui";
import { DEFAULT_MAP_PHYSICS, type MapPhysicsSettings } from "./research-map-physics";

export const MAP_VISUAL_SETTINGS_STORAGE_KEY = "clew.web.map-visual-settings";

export interface MapVisualSettings {
  colorMode: "project" | "node-type" | "lifecycle";
  showArrows: boolean;
  nodeScale: number;
  titleOpacity: number;
  lineWidth: number;
  physics: Readonly<MapPhysicsSettings>;
  showIsolates: boolean;
}

export const DEFAULT_MAP_VISUAL_SETTINGS: MapVisualSettings = {
  colorMode: "project",
  showArrows: false,
  nodeScale: 1,
  titleOpacity: .65,
  lineWidth: .7,
  physics: DEFAULT_MAP_PHYSICS,
  showIsolates: true,
};

function clampFinite(value: unknown, min: number, max: number, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(min, Math.min(max, value))
    : fallback;
}

function isColorMode(value: unknown): value is MapVisualSettings["colorMode"] {
  return value === "project" || value === "node-type" || value === "lifecycle";
}

export function sanitizeMapVisualSettings(raw: unknown): MapVisualSettings {
  if (!raw || typeof raw !== "object") return DEFAULT_MAP_VISUAL_SETTINGS;
  const input = raw as Record<string, unknown>;
  const rawPhysics = input.physics && typeof input.physics === "object"
    ? (input.physics as Record<string, unknown>)
    : {};
  return {
    colorMode: isColorMode(input.colorMode) ? input.colorMode : DEFAULT_MAP_VISUAL_SETTINGS.colorMode,
    showArrows: typeof input.showArrows === "boolean" ? input.showArrows : DEFAULT_MAP_VISUAL_SETTINGS.showArrows,
    nodeScale: clampFinite(input.nodeScale, 0.1, 2, DEFAULT_MAP_VISUAL_SETTINGS.nodeScale),
    titleOpacity: clampFinite(input.titleOpacity, 0, 1, DEFAULT_MAP_VISUAL_SETTINGS.titleOpacity),
    lineWidth: clampFinite(input.lineWidth, 0.2, 3, DEFAULT_MAP_VISUAL_SETTINGS.lineWidth),
    showIsolates: typeof input.showIsolates === "boolean" ? input.showIsolates : DEFAULT_MAP_VISUAL_SETTINGS.showIsolates,
    physics: {
      center: clampFinite(rawPhysics.center, 0, 1, DEFAULT_MAP_PHYSICS.center),
      repel: clampFinite(rawPhysics.repel, 0, 50, DEFAULT_MAP_PHYSICS.repel),
      link: clampFinite(rawPhysics.link, 0, 1, DEFAULT_MAP_PHYSICS.link),
      distance: clampFinite(rawPhysics.distance, 30, 260, DEFAULT_MAP_PHYSICS.distance),
    },
  };
}

export function loadMapVisualSettings(): MapVisualSettings {
  if (typeof window === "undefined") return DEFAULT_MAP_VISUAL_SETTINGS;
  try {
    const raw = window.localStorage.getItem(MAP_VISUAL_SETTINGS_STORAGE_KEY);
    if (!raw) return DEFAULT_MAP_VISUAL_SETTINGS;
    return sanitizeMapVisualSettings(JSON.parse(raw));
  } catch {
    return DEFAULT_MAP_VISUAL_SETTINGS;
  }
}

export function saveMapVisualSettings(settings: MapVisualSettings): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(MAP_VISUAL_SETTINGS_STORAGE_KEY, JSON.stringify(sanitizeMapVisualSettings(settings)));
  } catch {
    // 忽略隐私模式或配额限制导致的写入异常
  }
}

interface ResearchMapVisualSettingsProps {
  open: boolean;
  settings: MapVisualSettings;
  nodeCount: number;
  edgeCount: number;
  onChange: (settings: MapVisualSettings) => void;
  onResetLayout: () => void;
  onClose: () => void;
  onPhysicsAdjustment?: (active: boolean) => void;
}

const COLOR_MODE_OPTIONS: ReadonlyArray<SegmentedOption<MapVisualSettings["colorMode"]>> = [
  { value: "project", label: "项目" },
  { value: "node-type", label: "节点类型" },
  { value: "lifecycle", label: "生命周期" },
];

const FORCE_CONTROLS: ReadonlyArray<{ key: keyof MapPhysicsSettings; label: string; help: string; min: number; max: number; step: number }> = [
  { key: "center", label: "图谱向心力", help: "越大，向中心的作用越强。0 为关闭。", min: 0, max: 1, step: .01 },
  { key: "repel", label: "节点间的排斥力", help: "越大，节点相互推开的作用越强。0 为关闭，节点仍会避免彼此重叠。", min: 0, max: 50, step: .1 },
  { key: "link", label: "连线约束强度", help: "越大，连线越趋近目标长度：过长时拉近，过短时推开。0 为关闭。", min: 0, max: 1, step: .01 },
  { key: "distance", label: "目标连线长度", help: "设置连线希望达到的长度；实际距离还受向心力、斥力和节点碰撞影响。", min: 30, max: 260, step: 1 },
];

export function ResearchMapVisualSettings({
  open,
  settings,
  nodeCount,
  edgeCount,
  onChange,
  onResetLayout,
  onClose,
  onPhysicsAdjustment,
}: ResearchMapVisualSettingsProps) {
  const update = <Key extends keyof MapVisualSettings>(key: Key, value: MapVisualSettings[Key]) => onChange({ ...settings, [key]: value });

  useEffect(() => {
    if (!open) return;
    const release = () => onPhysicsAdjustment?.(false);
    window.addEventListener("pointerup", release);
    window.addEventListener("pointercancel", release);
    window.addEventListener("blur", release);
    return () => {
      window.removeEventListener("pointerup", release);
      window.removeEventListener("pointercancel", release);
      window.removeEventListener("blur", release);
      release();
    };
  }, [open, onPhysicsAdjustment]);

  if (!open) return null;

  return (
    <aside id="map-visual-settings-panel" className="map-visual-settings" role="region" aria-labelledby="map-visual-settings-title">
      <header className="map-visual-settings__header">
        <div>
          <h2 id="map-visual-settings-title">图谱呈现与布局</h2>
          <p>{nodeCount} 个节点 · {edgeCount} 条关系</p>
        </div>
        <button type="button" className="map-panel-close" aria-label="关闭图谱呈现与布局" onClick={onClose}>
          <Icon name="close" size={14} />
        </button>
      </header>

      <fieldset className="map-visual-settings__group">
        <legend>呈现</legend>
        <div className="map-visual-settings__row map-visual-settings__row--stacked">
          <span className="map-visual-settings__field-label" id="map-color-mode-label">颜色模式</span>
          <SegmentedControl
            size="sm"
            ariaLabel="颜色模式"
            value={settings.colorMode}
            options={COLOR_MODE_OPTIONS}
            onChange={(value) => update("colorMode", value)}
            className="map-visual-settings__segmented"
          />
        </div>
        <div className="map-visual-settings__row map-visual-settings__row--switch">
          <label htmlFor="map-show-arrows">显示关系箭头</label>
          <Switch
            id="map-show-arrows"
            checked={settings.showArrows}
            ariaLabel="显示关系箭头"
            onChange={(checked) => update("showArrows", checked)}
          />
        </div>
        <div className="map-visual-settings__row">
          <label htmlFor="map-node-scale">节点大小</label>
          <output htmlFor="map-node-scale">{Math.round(settings.nodeScale * 100)}%</output>
          <input id="map-node-scale" type="range" min="0.1" max="2" step="0.05" value={settings.nodeScale} onChange={(event) => update("nodeScale", Number(event.target.value))} />
        </div>
        <div className="map-visual-settings__row">
          <label htmlFor="map-title-opacity">标题透明度</label>
          <output htmlFor="map-title-opacity">{Math.round(settings.titleOpacity * 100)}%</output>
          <input id="map-title-opacity" type="range" min="0" max="1" step="0.05" value={settings.titleOpacity} onChange={(event) => update("titleOpacity", Number(event.target.value))} />
        </div>
        <div className="map-visual-settings__row">
          <label htmlFor="map-line-width">连线粗细</label>
          <output htmlFor="map-line-width">{settings.lineWidth.toFixed(2)}px</output>
          <input id="map-line-width" type="range" min="0.2" max="3" step="0.1" value={settings.lineWidth} onChange={(event) => update("lineWidth", Number(event.target.value))} />
        </div>
      </fieldset>

      <fieldset className="map-visual-settings__group">
        <legend>物理布局</legend>
        {FORCE_CONTROLS.map(({ key, label, help, min, max, step }) => (
          <div className="map-visual-settings__row" key={key}>
            <label htmlFor={`map-force-${key}`}>{label}</label>
            <output htmlFor={`map-force-${key}`}>{settings.physics[key].toFixed(key === "distance" ? 0 : 2)}</output>
            <input
              id={`map-force-${key}`}
              type="range"
              min={min}
              max={max}
              step={step}
              value={settings.physics[key]}
              aria-describedby={`map-force-${key}-help`}
              onPointerDown={() => onPhysicsAdjustment?.(true)}
              onChange={(event) => update("physics", { ...settings.physics, [key]: Number(event.target.value) })}
            />
            <small id={`map-force-${key}-help`} className="map-visual-settings__force-help">{help}</small>
          </div>
        ))}
        <div className="map-visual-settings__row map-visual-settings__row--switch">
          <label htmlFor="map-show-isolates">显示孤立节点</label>
          <Switch
            id="map-show-isolates"
            checked={settings.showIsolates}
            ariaLabel="显示孤立节点"
            onChange={(checked) => update("showIsolates", checked)}
          />
        </div>
        <div className="map-visual-settings__actions">
          <Button
            variant="secondary"
            size="sm"
            className="map-visual-settings__reset"
            onClick={() => {
              saveMapVisualSettings(DEFAULT_MAP_VISUAL_SETTINGS);
              onChange(DEFAULT_MAP_VISUAL_SETTINGS);
            }}
          >
            重置默认
          </Button>
          <Button variant="secondary" size="sm" className="map-visual-settings__reset" onClick={onResetLayout}>
            重置本次布局
          </Button>
        </div>
      </fieldset>

      <section className="map-visual-settings__legend" aria-label="图谱图例">
        <h3>图例</h3>
        <div className="map-visual-settings__legend-grid">
          <span className="map-legend-item">
            <span className="map-legend-swatch map-legend-swatch--node" aria-hidden="true" />
            普通节点
          </span>
          <span className="map-legend-item">
            <span className="map-legend-swatch map-legend-swatch--root" aria-hidden="true" />
            根节点
          </span>
          <span className="map-legend-item">
            <span className="map-legend-swatch map-legend-swatch--fork" aria-hidden="true" />
            平行分支
          </span>
          <span className="map-legend-item">
            <span className="map-legend-swatch map-legend-swatch--focus" aria-hidden="true" />
            当前专注
          </span>
          <span className="map-legend-item">
            <span className="map-legend-line map-legend-line--parent-child" aria-hidden="true" />
            父子下钻
          </span>
          <span className="map-legend-item">
            <span className="map-legend-line map-legend-line--fork" aria-hidden="true" />
            平行分支连线
          </span>
        </div>
      </section>
    </aside>
  );
}
