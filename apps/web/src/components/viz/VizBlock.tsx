import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Icon } from "../ui";
import { useMarkdownRenderContext } from "../markdown-projection";
import { createInitialVizParams, parseVizDsl } from "./dsl-parser";
import {
  exportSpace2DPng,
  INITIAL_SPACE2D_VIEW,
  Space2DCanvas,
  type Space2DViewTransform,
} from "./Space2DCanvas";
import type { Space3DViewHandle } from "./Space3DView";

const Space3DInlineView = lazy(() =>
  import("./Space3DView").then((module) => ({ default: module.Space3DInlineView })),
);
const Space3DModalView = lazy(() =>
  import("./Space3DView").then((module) => ({ default: module.Space3DModalView })),
);
import {
  nextVizSpeed,
  VizLayerControls,
  VizParamList,
  VizStepControls,
  VizTimelineBar,
} from "./VizControls";
import { VizModal } from "./VizModal";
import type { VizRuntimeState, VizScene } from "./types";

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined"
    && typeof window.matchMedia === "function"
    && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

async function copyVizSource(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

function VizCopyButton({ text, label = "复制 viz 源码" }: { text: string; label?: string }) {
  const [feedback, setFeedback] = useState<"idle" | "copied" | "failed">("idle");
  const accessibleLabel = feedback === "copied" ? "已复制" : feedback === "failed" ? "复制失败" : label;
  return (
    <button
      type="button"
      className="markdown-code-action"
      aria-label={accessibleLabel}
      title={accessibleLabel}
      data-feedback={feedback}
      onClick={() => void copyVizSource(text).then((ok) => {
        setFeedback(ok ? "copied" : "failed");
        window.setTimeout(() => setFeedback("idle"), 1_500);
      })}
    >
      {feedback === "copied" ? <Icon name="check" size={14} /> : <Icon name="copy" size={14} />}
    </button>
  );
}

export interface VizBlockProps {
  source: string;
  unclosed?: boolean;
  trailing?: readonly ReactNode[];
}

export function VizBlock({ source, unclosed = false, trailing = [] }: VizBlockProps) {
  const { isStreaming, compact } = useMarkdownRenderContext();
  const waitingForFenceClose = Boolean(isStreaming && unclosed);
  const parsed = useMemo(
    () => (waitingForFenceClose ? undefined : parseVizDsl(source)),
    [source, waitingForFenceClose],
  );
  const [showSource, setShowSource] = useState(false);

  if (waitingForFenceClose) {
    const streamingCard = (
      <figure
        className={`clew-viz-card markdown-viz markdown-viz--streaming${compact ? " clew-viz-card--compact" : ""}`}
        role="status"
        aria-live="polite"
      >
        <div className="clew-viz-card__toolbar" data-markdown-decoration="true" data-viz-interactive="true">
          <span className="clew-viz-card__title-group">
            <span className="markdown-mermaid__pulse" aria-hidden="true" />
            <span className="clew-viz-card__title">正在绘制可视化…</span>
          </span>
          <div className="clew-viz-card__actions">
            <button
              type="button"
              className="clew-viz-card__action-btn"
              aria-expanded={showSource}
              onClick={() => setShowSource((value) => !value)}
            >
              {showSource ? "收起源码" : "查看源码"}
            </button>
            <VizCopyButton text={source} />
          </div>
        </div>
        <div className="clew-viz-card__stage">
          {!showSource ? (
            <div className="clew-viz-card__skeleton" data-markdown-decoration="true" aria-hidden="true">
              <div className="clew-viz-card__skeleton-grid" />
              <span className="clew-viz-card__skeleton-label">正在构建可视化场景…</span>
            </div>
          ) : (
            <pre className="clew-viz-card__source-view" tabIndex={0}>
              <code className="language-viz">{source}</code>
            </pre>
          )}
        </div>
        {!showSource ? (
          <span className="markdown-viz__source-truth" aria-hidden="true">{source}</span>
        ) : null}
      </figure>
    );
    return trailing.length > 0 ? <>{streamingCard}{trailing}</> : streamingCard;
  }

  if (!parsed || !parsed.ok) {
    const errorMessage = parsed && !parsed.ok ? parsed.error : "viz 可视化解析失败";
    const fallbackCard = (
      <div className="markdown-viz markdown-viz--fallback" data-expanded={showSource ? "true" : "false"}>
        <div className="markdown-viz__fallback-bar" data-markdown-decoration="true">
          <span className="markdown-viz__fallback-summary">
            <Icon name="alert" size={14} />
            <span className="markdown-viz__error">{errorMessage}</span>
          </span>
          <div className="clew-viz-card__actions">
            <button
              type="button"
              className="clew-viz-card__action-btn"
              aria-expanded={showSource}
              onClick={() => setShowSource((value) => !value)}
            >
              {showSource ? "收起源码" : "查看源码"}
            </button>
            <VizCopyButton text={source} />
          </div>
        </div>
        {showSource ? (
          <pre tabIndex={0}><code className="language-viz">{source}</code></pre>
        ) : (
          <span className="markdown-viz__source-truth" aria-hidden="true">{source}</span>
        )}
      </div>
    );
    return trailing.length > 0 ? <>{fallbackCard}{trailing}</> : fallbackCard;
  }

  return (
    <VizSceneCard
      scene={parsed.scene}
      source={source}
      compact={compact}
      trailing={trailing}
    />
  );
}

interface VizSceneCardProps {
  scene: VizScene;
  source: string;
  compact: boolean;
  trailing: readonly ReactNode[];
}

function VizSceneCard({ scene, source, compact, trailing }: VizSceneCardProps) {
  const cardRef = useRef<HTMLElement>(null);
  const measuredSizeRef = useRef<{ width: number; height: number }>({ width: 760, height: 420 });
  const space3dInlineRef = useRef<Space3DViewHandle>(null);
  const space3dModalRef = useRef<Space3DViewHandle>(null);
  const [params, setParams] = useState<Record<string, number>>(() => createInitialVizParams(scene));
  const [activeStep, setActiveStep] = useState(0);
  const [hiddenLayers, setHiddenLayers] = useState<ReadonlySet<string>>(() => new Set());
  const [time, setTime] = useState(0);
  const [speed, setSpeed] = useState(scene.speed);
  const [playing, setPlaying] = useState(() => scene.usesTime && !prefersReducedMotion());
  const [autoRotating3D, setAutoRotating3D] = useState(
    () => scene.kind === "space3d" && !scene.usesTime && scene.autoRotate && !prefersReducedMotion(),
  );
  const [inline3DMoved, setInline3DMoved] = useState(false);
  const [inlineWebglFallback, setInlineWebglFallback] = useState(false);
  const [modalWebglFallback, setModalWebglFallback] = useState(false);
  const [inViewport, setInViewport] = useState(true);
  const [showSource, setShowSource] = useState(false);
  const [modalOpen, setModalOpen] = useState(false);
  const [modalView, setModalView] = useState<Space2DViewTransform>(INITIAL_SPACE2D_VIEW);
  const [runtimeError, setRuntimeError] = useState<string | undefined>(undefined);
  const [exportingPng, setExportingPng] = useState(false);

  // 当编译后的场景变更时重置参数与视图状态
  useEffect(() => {
    setParams(createInitialVizParams(scene));
    setActiveStep(0);
    setHiddenLayers(new Set());
    setTime(0);
    setSpeed(scene.speed);
    setPlaying(scene.usesTime && !prefersReducedMotion());
    setAutoRotating3D(scene.kind === "space3d" && !scene.usesTime && scene.autoRotate && !prefersReducedMotion());
    setInline3DMoved(false);
    setInlineWebglFallback(false);
    setModalWebglFallback(false);
    setRuntimeError(undefined);
    setModalView(INITIAL_SPACE2D_VIEW);
  }, [scene]);

  // 视口离屏停帧守卫（绝不隐藏节点或塌陷容器高度）
  useEffect(() => {
    const el = cardRef.current;
    if (!el || typeof IntersectionObserver === "undefined") {
      setInViewport(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        if (entry) setInViewport(entry.isIntersecting);
      },
      { threshold: 0.01 },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // 响应系统 prefers-reduced-motion 动态变化
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    const onChange = () => {
      if (media.matches) {
        setPlaying(false);
        setAutoRotating3D(false);
      }
    };
    media.addEventListener?.("change", onChange);
    return () => media.removeEventListener?.("change", onChange);
  }, []);

  // 2D/3D 时间轴动画帧循环：仅在引用 t、播放中、未切源码且可见（或在弹窗中）时运行
  const shouldTick = scene.usesTime && playing && !showSource && (modalOpen || inViewport);
  useEffect(() => {
    if (!shouldTick) return;
    let rafId = 0;
    let lastTs = 0;
    const stepFrame = (ts: number) => {
      if (lastTs > 0) {
        const dt = Math.min(0.05, Math.max(0, (ts - lastTs) / 1_000));
        setTime((prev) => {
          const next = prev + dt * speed;
          if (!scene.loop && next >= scene.duration) {
            setPlaying(false);
            return scene.duration;
          }
          return next;
        });
      }
      lastTs = ts;
      rafId = window.requestAnimationFrame(stepFrame);
    };
    rafId = window.requestAnimationFrame(stepFrame);
    return () => window.cancelAnimationFrame(rafId);
  }, [scene.duration, scene.loop, shouldTick, speed]);

  const runtimeState = useMemo<VizRuntimeState>(
    () => ({ time, params, activeStep, hiddenLayers }),
    [activeStep, hiddenLayers, params, time],
  );

  const handleParamChange = useCallback((name: string, value: number) => {
    setParams((prev) => ({ ...prev, [name]: value }));
  }, []);

  const handleResetParams = useCallback(() => {
    setParams(createInitialVizParams(scene));
  }, [scene]);

  const handleToggleLayer = useCallback((layerId: string) => {
    setHiddenLayers((prev) => {
      const next = new Set(prev);
      if (next.has(layerId)) next.delete(layerId);
      else next.add(layerId);
      return next;
    });
  }, []);

  const handleMeasure = useCallback((size: { width: number; height: number }) => {
    measuredSizeRef.current = size;
  }, []);

  const handleExportPng = useCallback(() => {
    if (exportingPng) return;
    const sanitized = scene.title ? scene.title.replace(/[\\/:*?"<>|]+/g, "-") : undefined;
    if (scene.kind === "space2d") {
      setExportingPng(true);
      const { width, height } = measuredSizeRef.current;
      const filename = sanitized ? `${sanitized}.png` : "clew-viz-2d.png";
      void exportSpace2DPng(scene, runtimeState, {
        filename,
        width: Math.max(640, width),
        height: Math.max(360, height),
        scale: 2,
        view: modalOpen ? modalView : INITIAL_SPACE2D_VIEW,
      }).finally(() => {
        setExportingPng(false);
      });
      return;
    }
    const targetHandle = modalOpen ? space3dModalRef.current : space3dInlineRef.current;
    if (!targetHandle) return;
    setExportingPng(true);
    const filename = sanitized ? `${sanitized}.png` : "clew-viz-3d.png";
    void targetHandle.exportPng(filename).finally(() => {
      setExportingPng(false);
    });
  }, [exportingPng, modalOpen, modalView, runtimeState, scene]);

  const is3D = scene.kind === "space3d";
  const surface = is3D ? "dark" : "light";
  const showStatic3DRotateToggle = is3D && !scene.usesTime && scene.autoRotate;
  const showInlineLayers = !compact && scene.legend && scene.layers.length > 0;
  const hasInlineControls = scene.usesTime || scene.steps.length > 0 || scene.params.length > 0 || showInlineLayers;
  const hasModalSidebar = scene.params.length > 0 || (scene.legend && scene.layers.length > 0);
  const hasModalFooter = scene.usesTime || scene.steps.length > 0;
  const isModalViewMoved = modalView.panX !== 0 || modalView.panY !== 0 || modalView.zoom !== 1;
  const inlinePngDisabled = exportingPng || Boolean(runtimeError) || (is3D && inlineWebglFallback);
  const modalPngDisabled = exportingPng || Boolean(runtimeError) || (is3D && modalWebglFallback);

  const card = (
    <figure
      ref={cardRef}
      className={[
        "clew-viz-card",
        "markdown-viz",
        compact ? "clew-viz-card--compact" : "",
        is3D ? "clew-viz-card--3d surface-dark" : "clew-viz-card--2d",
      ].filter(Boolean).join(" ")}
      data-viz-kind={scene.kind}
      data-viz-in-viewport={inViewport ? "true" : "false"}
    >
      <div className="clew-viz-card__toolbar" data-markdown-decoration="true" data-viz-interactive="true">
        <span className="clew-viz-card__title-group">
          <span className="clew-viz-card__badge">{is3D ? "3D" : "2D"}</span>
          <span className="clew-viz-card__title">{scene.title || (is3D ? "三维可视化" : "二维函数与几何")}</span>
        </span>
        <div className="clew-viz-card__actions">
          {scene.usesTime ? (
            <button
              type="button"
              className="markdown-code-action"
              aria-label={playing ? "暂停动画" : "播放动画"}
              title={playing ? "暂停动画" : "播放动画"}
              onClick={() => setPlaying((value) => !value)}
            >
              <Icon name={playing ? "pause" : "play"} size={14} />
            </button>
          ) : showStatic3DRotateToggle ? (
            <button
              type="button"
              className="markdown-code-action"
              aria-label={autoRotating3D ? "暂停旋转" : "自动旋转"}
              title={autoRotating3D ? "暂停自动旋转" : "开启自动旋转"}
              onClick={() => setAutoRotating3D((value) => !value)}
            >
              <Icon name={autoRotating3D ? "pause" : "play"} size={14} />
            </button>
          ) : null}
          {is3D && inline3DMoved ? (
            <button
              type="button"
              className="clew-viz-card__action-btn"
              aria-label="复位视角"
              title="复位默认视角"
              onClick={() => space3dInlineRef.current?.resetCamera()}
            >
              复位
            </button>
          ) : null}
          <button
            type="button"
            className="clew-viz-card__action-btn"
            aria-expanded={showSource}
            onClick={() => setShowSource((value) => !value)}
          >
            {showSource ? "查看图形" : "查看源码"}
          </button>
          <button
            type="button"
            className="markdown-code-action"
            aria-label="放大查看"
            title="放大查看"
            onClick={() => {
              setModalView(INITIAL_SPACE2D_VIEW);
              setModalOpen(true);
            }}
          >
            <Icon name="expand" size={14} />
          </button>
          {!compact ? (
            <button
              type="button"
              className="clew-viz-card__action-btn"
              aria-label="导出 PNG"
              title="导出 2× 高清 PNG"
              disabled={inlinePngDisabled}
              onClick={handleExportPng}
            >
              PNG
            </button>
          ) : null}
          <VizCopyButton text={source} />
        </div>
      </div>

      {/* 首帧即锁定高度；离屏停帧、WebGL 释放、错误覆盖层与源码切换均 0px CLS */}
      <div className="clew-viz-card__stage">
        <div
          className="clew-viz-card__canvas-layer"
          data-markdown-decoration="true"
          data-viz-interactive="true"
          hidden={showSource}
        >
          {scene.kind === "space2d" ? (
            <Space2DCanvas
              scene={scene}
              runtimeState={runtimeState}
              compact={compact}
              onRuntimeError={setRuntimeError}
              onMeasure={handleMeasure}
            />
          ) : (
            <Suspense fallback={<div className="clew-viz-card__stage-loading" aria-hidden="true" />}>
              <Space3DInlineView
                ref={space3dInlineRef}
                scene={scene}
                runtimeState={runtimeState}
                active={inViewport && !showSource && !modalOpen}
                playing={playing}
                autoRotate={autoRotating3D}
                compact={compact}
                onAutoRotateChange={setAutoRotating3D}
                onCameraMovedChange={setInline3DMoved}
                onRuntimeError={setRuntimeError}
                onWebGLFallbackChange={setInlineWebglFallback}
                onRequestShowSource={() => setShowSource(true)}
              />
            </Suspense>
          )}
        </div>

        {runtimeError && !showSource ? (
          <div
            className="clew-viz-card__error-overlay"
            role="alert"
            data-markdown-decoration="true"
            data-viz-interactive="true"
          >
            <Icon name="alert" size={16} />
            <p className="clew-viz-card__error-text">{runtimeError}</p>
            <div className="clew-viz-card__error-actions">
              {scene.params.length > 0 ? (
                <button type="button" className="clew-viz-pill-btn" onClick={handleResetParams}>
                  重置参数
                </button>
              ) : null}
              <button type="button" className="clew-viz-pill-btn" onClick={() => setShowSource(true)}>
                查看源码
              </button>
            </div>
          </div>
        ) : null}

        {showSource ? (
          <pre className="clew-viz-card__source-view" tabIndex={0}>
            <code className="language-viz">{source}</code>
          </pre>
        ) : null}
      </div>

      {!showSource ? (
        <span className="markdown-viz__source-truth" aria-hidden="true">{source}</span>
      ) : null}

      {hasInlineControls ? (
        <div className="clew-viz-card__controls" data-markdown-decoration="true" data-viz-interactive="true">
          {scene.usesTime ? (
            <VizTimelineBar
              time={time}
              duration={scene.duration}
              playing={playing}
              speed={speed}
              compact={compact}
              onTogglePlay={() => setPlaying((value) => !value)}
              onSeek={(nextTime) => setTime(nextTime)}
              onCycleSpeed={() => setSpeed((current) => nextVizSpeed(current))}
              onResetTime={() => setTime(0)}
            />
          ) : null}
          {scene.steps.length > 0 ? (
            <VizStepControls
              steps={scene.steps}
              activeStep={activeStep}
              onSelectStep={setActiveStep}
              compact={compact}
            />
          ) : null}
          {scene.params.length > 0 ? (
            <VizParamList
              params={scene.params}
              values={params}
              onChange={handleParamChange}
              onResetAll={handleResetParams}
              layout="inline"
            />
          ) : null}
          {showInlineLayers ? (
            <VizLayerControls
              layers={scene.layers}
              hiddenLayers={hiddenLayers}
              surface={surface}
              onToggleLayer={handleToggleLayer}
              layout="inline"
            />
          ) : null}
        </div>
      ) : null}

      <VizModal
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        title={scene.title || (is3D ? "3D 可视化" : "2D 可视化")}
        darkSurface={is3D}
        toolbarActions={
          <>
            {scene.usesTime ? (
              <button
                type="button"
                className="viz-modal__tool-btn"
                aria-label={playing ? "暂停动画" : "播放动画"}
                onClick={() => setPlaying((value) => !value)}
              >
                <Icon name={playing ? "pause" : "play"} size={13} />
                <span>{playing ? "暂停" : "播放"}</span>
              </button>
            ) : null}
            {scene.kind === "space2d" ? (
              <button
                type="button"
                className="viz-modal__tool-btn"
                aria-label="复位视角"
                disabled={!isModalViewMoved}
                onClick={() => setModalView(INITIAL_SPACE2D_VIEW)}
              >
                1:1
              </button>
            ) : (
              <button
                type="button"
                className="viz-modal__tool-btn"
                aria-label="复位视角"
                disabled={modalWebglFallback}
                onClick={() => space3dModalRef.current?.resetCamera()}
              >
                1:1
              </button>
            )}
            <button
              type="button"
              className="viz-modal__tool-btn"
              aria-label="导出 PNG"
              disabled={modalPngDisabled}
              onClick={handleExportPng}
            >
              <Icon name="download" size={13} />
              <span>PNG</span>
            </button>
            <VizCopyButton text={source} />
          </>
        }
        sidebar={
          hasModalSidebar ? (
            <div className="clew-viz-modal-sidebar">
              <VizParamList
                params={scene.params}
                values={params}
                onChange={handleParamChange}
                onResetAll={handleResetParams}
                layout="sidebar"
              />
              {scene.legend ? (
                <VizLayerControls
                  layers={scene.layers}
                  hiddenLayers={hiddenLayers}
                  surface={surface}
                  onToggleLayer={handleToggleLayer}
                  layout="sidebar"
                />
              ) : null}
            </div>
          ) : undefined
        }
        footer={
          hasModalFooter ? (
            <div className="clew-viz-modal-footer">
              {scene.usesTime ? (
                <VizTimelineBar
                  time={time}
                  duration={scene.duration}
                  playing={playing}
                  speed={speed}
                  onTogglePlay={() => setPlaying((value) => !value)}
                  onSeek={(nextTime) => setTime(nextTime)}
                  onCycleSpeed={() => setSpeed((current) => nextVizSpeed(current))}
                  onResetTime={() => setTime(0)}
                />
              ) : null}
              {scene.steps.length > 0 ? (
                <VizStepControls
                  steps={scene.steps}
                  activeStep={activeStep}
                  onSelectStep={setActiveStep}
                />
              ) : null}
            </div>
          ) : undefined
        }
      >
        <div className="clew-viz-modal-canvas-wrap">
          {scene.kind === "space2d" ? (
            <Space2DCanvas
              scene={scene}
              runtimeState={runtimeState}
              allowPanZoom
              viewTransform={modalView}
              onViewTransformChange={setModalView}
              onRuntimeError={setRuntimeError}
            />
          ) : modalOpen ? (
            <Suspense fallback={<div className="clew-viz-card__stage-loading" aria-hidden="true" />}>
              <Space3DModalView
                ref={space3dModalRef}
                scene={scene}
                runtimeState={runtimeState}
                onRuntimeError={setRuntimeError}
                onWebGLFallbackChange={setModalWebglFallback}
              />
            </Suspense>
          ) : null}
          {runtimeError ? (
            <div className="clew-viz-card__error-overlay" role="alert">
              <Icon name="alert" size={16} />
              <p className="clew-viz-card__error-text">{runtimeError}</p>
            </div>
          ) : null}
        </div>
      </VizModal>
    </figure>
  );

  return trailing.length > 0 ? <>{card}{trailing}</> : card;
}
