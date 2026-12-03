import { useCallback, useEffect, useRef, useState } from "react";
import { useServices } from "../../app/services";
import { Switch } from "../../components/ui";
import { FeatureGuidePlayer, useFeatureGuides } from "../guides";

export interface VisualizationSettingsProps {
  /** 窄屏设置弹窗点击返回分类列表时递增，用于主动收起并卸载内联演示视频。 */
  paneLeaveSeq?: number;
}

/**
 * 设置页「偏好 → 回答内可视化」面板：
 * - 单开关即时生效（立即 PUT /v1/settings/visualization，在途防连点，失败回滚报错）；
 * - 首次从关闭切换到开启且落盘成功时，通过显式局部状态 showGuide 原地展开 16:10 演示视频并标为 seen；
 * - 收起、拨回关闭、切 tab、关闭弹窗或窄屏返回分类列表（paneLeaveSeq 变化）均立即卸载 <video>。
 */
export function VisualizationSettings({ paneLeaveSeq = 0 }: VisualizationSettingsProps) {
  const { api } = useServices();
  const { consumeInlineGuide } = useFeatureGuides();

  const [enabled, setEnabled] = useState<boolean>();
  const [saving, setSaving] = useState(false);
  const [loadError, setLoadError] = useState<string>();
  const [saveError, setSaveError] = useState<string>();
  const [showGuide, setShowGuide] = useState(false);

  const mountedRef = useRef(true);
  const savingRef = useRef(false);
  const loadSeqRef = useRef(0);
  const paneLeaveSeqRef = useRef(paneLeaveSeq);
  paneLeaveSeqRef.current = paneLeaveSeq;
  const prevPaneLeaveSeqRef = useRef(paneLeaveSeq);
  const guideContainerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const load = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    setLoadError(undefined);
    try {
      const result = await api.getVisualizationSettings();
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      setEnabled(Boolean(result.enabled));
    } catch {
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      setLoadError("读取回答内可视化设置失败，请重试。");
    }
  }, [api]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (prevPaneLeaveSeqRef.current !== paneLeaveSeq) {
      prevPaneLeaveSeqRef.current = paneLeaveSeq;
      setShowGuide(false);
    }
  }, [paneLeaveSeq]);

  useEffect(() => {
    if (!showGuide) return;
    const container = guideContainerRef.current;
    if (container && typeof container.scrollIntoView === "function") {
      container.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
  }, [showGuide]);

  const handleToggle = useCallback(
    async (next: boolean) => {
      if (enabled === undefined || savingRef.current) return;
      const previous = enabled;
      const seqAtStart = paneLeaveSeqRef.current;

      savingRef.current = true;
      setSaving(true);
      setSaveError(undefined);
      setEnabled(next);
      if (!next) {
        setShowGuide(false);
      }

      try {
        const updated = await api.updateVisualizationSettings({ enabled: next });
        if (!mountedRef.current) return;
        const confirmed = Boolean(updated.enabled);
        setEnabled(confirmed);
        if (!confirmed) {
          setShowGuide(false);
        } else if (!previous && paneLeaveSeqRef.current === seqAtStart) {
          try {
            if (consumeInlineGuide("interactive_viz")) {
              setShowGuide(true);
            }
          } catch {
            // 引导状态异常不得阻塞主开关生效
          }
        }
      } catch {
        if (!mountedRef.current) return;
        setEnabled(previous);
        setSaveError("保存回答内可视化设置失败，已恢复原状态，请稍后重试。");
      } finally {
        savingRef.current = false;
        if (mountedRef.current) {
          setSaving(false);
        }
      }
    },
    [api, consumeInlineGuide, enabled],
  );

  if (enabled === undefined) {
    return (
      <section className="settings-stack" aria-labelledby="visualization-heading">
        <div className="settings-card">
          <h3 id="visualization-heading" className="settings-card__title">回答内可视化</h3>
          {loadError ? (
            <>
              <p className="settings-banner settings-banner--error" role="alert">{loadError}</p>
              <div>
                <button type="button" className="clew-ui-btn clew-ui-btn--secondary" onClick={() => void load()}>
                  重新读取可视化设置
                </button>
              </div>
            </>
          ) : (
            <p className="settings-note" role="status">正在读取回答内可视化设置…</p>
          )}
        </div>
      </section>
    );
  }

  return (
    <section className="settings-stack" aria-labelledby="visualization-heading">
      <div className="settings-card">
        <div className="settings-card__head">
          <div>
            <h3 id="visualization-heading" className="settings-card__title">回答内可视化</h3>
            <p className="settings-card__desc">
              按需在主回答与「完整详讲」弹窗中生成流程图、结构图及 2D/3D 可交互演示；关闭时回答更精炼轻快，已有历史图表仍始终正常展示。
            </p>
          </div>
        </div>

        <div className="settings-rows">
          <div className="settings-row settings-row--switch">
            <div className="settings-row__meta">
              <span className="settings-row__label">在回答中按需生成可视化图表</span>
              <p id="visualization-enabled-hint" className="settings-row__hint">
                开启后，遇到流程架构、函数曲线、几何物理或动态演进问题时将自动配图，支持参数调节与全屏展开；切换后立即对后续新提问、主动重生成与深度展开生效。
              </p>
            </div>
            <div className="settings-row__control settings-row__control--end">
              <Switch
                checked={enabled}
                ariaLabel="在回答中按需生成可视化图表"
                ariaDescribedBy="visualization-enabled-hint"
                disabled={saving}
                onChange={(checked) => void handleToggle(checked)}
              />
            </div>
          </div>
        </div>

        {saveError ? (
          <p className="settings-banner settings-banner--error" role="alert">
            {saveError}
          </p>
        ) : null}

        {showGuide ? (
          <div ref={guideContainerRef} className="viz-settings-guide" data-testid="viz-inline-guide">
            <FeatureGuidePlayer
              guideId="interactive_viz"
              variant="inline"
              onDismiss={() => setShowGuide(false)}
            />
          </div>
        ) : null}

        <p className="settings-note">
          此开关仅影响新生成的回答与解释，不会隐藏历史对话中的已有图表；之后也可随时在「偏好 → 功能介绍」中回看交互式可视化演示。
        </p>
      </div>
    </section>
  );
}
