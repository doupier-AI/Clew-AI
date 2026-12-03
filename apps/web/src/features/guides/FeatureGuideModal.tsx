import { useId, useRef } from "react";
import { Button, Dialog, IconButton } from "../../components/ui";
import { FeatureGuidePlayer } from "./FeatureGuidePlayer";
import { useFeatureGuides } from "./FeatureGuideProvider";
import { getFeatureGuideMeta } from "./guide-catalog";

/**
 * 全站唯一的功能介绍居中弹窗：
 * - 挂载在 AppRoutes 内 ActivePathnameContext.Provider 之下，覆盖工作区与沉浸式空间；
 * - 暗场空间引导（brain_cloud / research_map）自动挂 .surface-dark；
 * - 桌面视口高度反算确保 1280×720 与 1366×768 下首屏零滚动完整展示；
 * - 主按钮先关闭本弹窗再执行 onPrimaryAction，避免双层弹窗叠加；×/Esc/遮罩关闭不执行回调。
 */
export function FeatureGuideModal() {
  const { activeGuide, dismissActiveGuide, confirmActiveGuide, setDismissedAll } = useFeatureGuides();
  const titleId = useId();
  const descId = useId();
  const primaryButtonRef = useRef<HTMLButtonElement>(null);

  if (!activeGuide) return null;

  const meta = getFeatureGuideMeta(activeGuide.id);
  const primaryLabel = activeGuide.primaryLabel ?? meta.defaultPrimaryLabel;

  return (
    <Dialog
      open
      dismissible
      onClose={dismissActiveGuide}
      ariaLabelledBy={titleId}
      ariaDescribedBy={descId}
      initialFocusRef={primaryButtonRef}
      className={meta.darkSurface ? "feature-guide-modal surface-dark" : "feature-guide-modal"}
    >
      <div className="feature-guide-modal__head">
        <div className="feature-guide-modal__copy">
          <h2 id={titleId} className="feature-guide-modal__title">
            {meta.title}
          </h2>
          <p id={descId} className="feature-guide-modal__desc">
            {meta.tagline}
          </p>
        </div>
        <IconButton
          icon="close"
          size="sm"
          aria-label="关闭功能介绍"
          onClick={dismissActiveGuide}
        />
      </div>

      <div className="feature-guide-modal__body">
        <FeatureGuidePlayer
          guideId={activeGuide.id}
          variant="modal"
          className="feature-guide-modal__player"
        />
      </div>

      <footer className="feature-guide-modal__foot">
        <Button
          variant="ghost"
          size="sm"
          className="feature-guide-modal__mute"
          onClick={() => {
            void setDismissedAll(true);
            dismissActiveGuide();
          }}
        >
          不再自动提示其余引导
        </Button>

        <Button
          ref={primaryButtonRef}
          variant="primary"
          onClick={confirmActiveGuide}
        >
          {primaryLabel}
        </Button>
      </footer>
    </Dialog>
  );
}
