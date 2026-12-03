import { useState } from "react";
import type { FeatureGuideId } from "@clew/capture-contracts";
import { Button, Icon, StatusBadge, Switch } from "../../components/ui";
import { FeatureGuidePlayer } from "./FeatureGuidePlayer";
import { useFeatureGuides } from "./FeatureGuideProvider";
import { FEATURE_GUIDE_CATALOG } from "./guide-catalog";

/**
 * 设置页「偏好 → 功能介绍」面板：
 * - 顶部提供「自动展示首次功能引导」总开关（双向绑定 !dismissedAll）与「重置引导记录」按钮；
 * - 下方列出全部 6 项功能演示卡片，按需单实例原地展开 <FeatureGuidePlayer />，
 *   切卡或收起立即卸载前一个视频节点。
 */
export function FeatureGuidesSettingsPanel() {
  const { status, state, setDismissedAll, resetAll } = useFeatureGuides();
  const [expandedId, setExpandedId] = useState<FeatureGuideId | null>(null);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

  const controlsDisabled = busy || status !== "ready";

  async function handleToggleAutoShow(nextAutoShow: boolean) {
    if (controlsDisabled) return;
    setBusy(true);
    setFeedback(null);
    const ok = await setDismissedAll(!nextAutoShow);
    setBusy(false);
    setFeedback(
      ok
        ? {
            kind: "ok",
            text: nextAutoShow ? "已开启首次功能引导自动提示。" : "已关闭自动提示，随时可在此回看演示。",
          }
        : {
            kind: "error",
            text: "保存引导偏好失败，请稍后重试。",
          },
    );
  }

  async function handleReset() {
    if (controlsDisabled) return;
    setBusy(true);
    setFeedback(null);
    const ok = await resetAll();
    setBusy(false);
    setFeedback(
      ok
        ? {
            kind: "ok",
            text: "已重置全部引导记录，下次首次使用对应功能时将重新提示。",
          }
        : {
            kind: "error",
            text: "重置引导记录失败，请稍后重试。",
          },
    );
  }

  return (
    <section className="settings-stack" aria-labelledby="feature-guides-heading">
      <div className="settings-card">
        <div className="settings-card__head">
          <div>
            <h3 id="feature-guides-heading" className="settings-card__title">
              引导提示偏好
            </h3>
            <p className="settings-card__desc">
              控制首次进入新功能时是否自动弹出简短演示；无论是否开启，都可在下方随时重看。
            </p>
          </div>
        </div>

        <div className="settings-rows">
          <div className="settings-row settings-row--switch">
            <div className="settings-row__meta">
              <span className="settings-row__label">自动展示首次功能引导</span>
              <p id="feature-guides-auto-hint" className="settings-row__hint">
                首次使用三维脑云、弱标记、平行分支、精读文档、研究图谱或交互式可视化时展示一次，不重复打扰。
              </p>
            </div>
            <div className="settings-row__control settings-row__control--end">
              <Switch
                checked={!state.dismissedAll}
                ariaLabel="自动展示首次功能引导"
                ariaDescribedBy="feature-guides-auto-hint"
                disabled={controlsDisabled}
                onChange={(checked) => void handleToggleAutoShow(checked)}
              />
            </div>
          </div>

          <div className="settings-row settings-row--switch">
            <div className="settings-row__meta">
              <span className="settings-row__label">重置引导记录</span>
              <p className="settings-row__hint">
                清除全部已看过记录并重新开启自动展示，适合重新完整体验各功能入口。
              </p>
            </div>
            <div className="settings-row__control settings-row__control--end">
              <Button
                variant="secondary"
                size="sm"
                disabled={controlsDisabled}
                onClick={() => void handleReset()}
              >
                <Icon name="refresh" size={13} />
                <span>重置引导记录</span>
              </Button>
            </div>
          </div>
        </div>

        {status === "loading" ? (
          <p className="settings-note" role="status">
            正在读取功能引导状态…
          </p>
        ) : null}
        {status === "error" ? (
          <p className="settings-note" role="status">
            暂时无法读取云端引导记录，下方功能演示仍可直接观看。
          </p>
        ) : null}
        {feedback ? (
          <p
            className={`settings-banner ${feedback.kind === "ok" ? "settings-banner--ok" : "settings-banner--error"}`}
            role={feedback.kind === "ok" ? "status" : "alert"}
          >
            {feedback.text}
          </p>
        ) : null}
      </div>

      <div className="feature-guide-settings-list" aria-label="功能演示列表">
        {FEATURE_GUIDE_CATALOG.map((meta) => {
          const isExpanded = expandedId === meta.id;
          const hasSeen = Boolean(state.seen[meta.id]);

          return (
            <article
              key={meta.id}
              className={`settings-card feature-guide-settings-card${isExpanded ? " is-expanded" : ""}`}
              data-guide-card={meta.id}
            >
              <div className="feature-guide-settings-card__row">
                <div className="feature-guide-settings-card__copy">
                  <div className="feature-guide-settings-card__title-line">
                    <h4 className="feature-guide-settings-card__title">{meta.title}</h4>
                    {hasSeen ? <StatusBadge tone="muted">已看过</StatusBadge> : null}
                  </div>
                  <p className="feature-guide-settings-card__tagline">{meta.tagline}</p>
                </div>

                <Button
                  variant={isExpanded ? "ghost" : "secondary"}
                  size="sm"
                  aria-expanded={isExpanded}
                  onClick={() => setExpandedId((current) => (current === meta.id ? null : meta.id))}
                >
                  {isExpanded ? (
                    <span>收起演示</span>
                  ) : (
                    <>
                      <Icon name="play" size={12} />
                      <span>观看演示</span>
                    </>
                  )}
                </Button>
              </div>

              {isExpanded ? (
                <div
                  className={
                    meta.darkSurface
                      ? "feature-guide-settings-card__player surface-dark"
                      : "feature-guide-settings-card__player"
                  }
                >
                  <FeatureGuidePlayer key={meta.id} guideId={meta.id} variant="inline" />
                </div>
              ) : null}
            </article>
          );
        })}
      </div>
    </section>
  );
}
