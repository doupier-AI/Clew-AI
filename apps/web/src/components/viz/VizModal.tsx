import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { Dialog, IconButton } from "../ui";

export interface VizModalProps {
  open: boolean;
  onClose: () => void;
  title: string;
  /** 可选左上角类型徽标（如 Mermaid），与内联卡片视觉保持一致 */
  badge?: string;
  /** 暗场视觉皮肤（供 3D 弹窗复用 `.surface-dark`） */
  darkSurface?: boolean;
  /** 启用平移与缩放交互画布（适用于 Mermaid 矢量图） */
  panZoom?: boolean;
  /** 矢量内容固有尺寸：用于真实矢量宽高缩放与初始/适应视图，避免 CSS scale 导致 SVG 模糊 */
  contentSize?: { width: number; height: number };
  /** 顶栏附加操作按钮（如导出 SVG/PNG、复制源码、播放控制） */
  toolbarActions?: ReactNode;
  /** 右侧图层/参数侧栏（供 V2/V3 复用） */
  sidebar?: ReactNode;
  /** 底部控制条（供 V2/V3 步骤与时间轴复用） */
  footer?: ReactNode;
  children: ReactNode;
}

const MIN_SCALE = 0.25;
const MAX_SCALE = 5;
const STAGE_PADDING = 36;

interface PanZoomView {
  scale: number;
  offset: { x: number; y: number };
}

function clampScale(next: number): number {
  return Math.min(MAX_SCALE, Math.max(MIN_SCALE, Number(next.toFixed(3))));
}

function computeTopAlignedOffsetY(stageH: number, contentH: number, scale: number): number {
  const scaledH = contentH * scale;
  if (stageH <= 0 || scaledH <= stageH - STAGE_PADDING * 2) return 0;
  return Math.round((scaledH - stageH) / 2 + STAGE_PADDING);
}

function computeInitialView(
  stageEl: HTMLDivElement | null,
  contentSize?: { width: number; height: number },
): PanZoomView {
  if (!stageEl || !contentSize || contentSize.width <= 0 || contentSize.height <= 0) {
    return { scale: 1, offset: { x: 0, y: 0 } };
  }
  const stageW = stageEl.clientWidth;
  const stageH = stageEl.clientHeight;
  if (stageW <= 0 || stageH <= 0) {
    return { scale: 1, offset: { x: 0, y: 0 } };
  }
  const availW = Math.max(120, stageW - STAGE_PADDING * 2);
  // 宽图按画布宽度适配，纵长流程图保持 100% 清晰可读字号并顶对齐，杜绝点开后反而变小变糊
  const scale = contentSize.width > availW
    ? clampScale(Math.max(0.55, availW / contentSize.width))
    : 1;
  return {
    scale,
    offset: {
      x: 0,
      y: computeTopAlignedOffsetY(stageH, contentSize.height, scale),
    },
  };
}

function computeFitView(
  stageEl: HTMLDivElement | null,
  contentSize?: { width: number; height: number },
): PanZoomView {
  if (!stageEl || !contentSize || contentSize.width <= 0 || contentSize.height <= 0) {
    return { scale: 1, offset: { x: 0, y: 0 } };
  }
  const stageW = stageEl.clientWidth;
  const stageH = stageEl.clientHeight;
  if (stageW <= 0 || stageH <= 0) {
    return { scale: 1, offset: { x: 0, y: 0 } };
  }
  const availW = Math.max(120, stageW - STAGE_PADDING * 2);
  const availH = Math.max(120, stageH - STAGE_PADDING * 2);
  const scale = clampScale(Math.min(availW / contentSize.width, availH / contentSize.height, 1.5));
  return { scale, offset: { x: 0, y: 0 } };
}

/**
 * 可视化共用大图弹窗壳：
 * 复用全站 `Dialog`（自带 `data-clew-modal-layer="true"` 模态隔离、焦点圈定与 Esc 关闭），
 * 为 Mermaid 提供真实矢量无损缩放 + 拖拽平移画布，并为 V2/V3 预留 `.surface-dark`、侧栏与底栏插槽。
 */
export function VizModal({
  open,
  onClose,
  title,
  badge,
  darkSurface = false,
  panZoom = false,
  contentSize,
  toolbarActions,
  sidebar,
  footer,
  children,
}: VizModalProps) {
  const [view, setView] = useState<PanZoomView>({ scale: 1, offset: { x: 0, y: 0 } });
  const [dragging, setDragging] = useState(false);
  const stageRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef(view);
  viewRef.current = view;
  const dragRef = useRef<{ pointerId: number; startX: number; startY: number; originX: number; originY: number } | null>(null);

  const hasNaturalSize = Boolean(contentSize && contentSize.width > 0 && contentSize.height > 0);
  const contentWidth = contentSize?.width ?? 0;
  const contentHeight = contentSize?.height ?? 0;

  useLayoutEffect(() => {
    if (!open || !panZoom) return;
    setDragging(false);
    dragRef.current = null;
    setView(computeInitialView(stageRef.current, hasNaturalSize ? { width: contentWidth, height: contentHeight } : undefined));
  }, [contentHeight, contentWidth, hasNaturalSize, open, panZoom]);

  const zoomAt = useCallback((factor: number, anchorX = 0, anchorY = 0) => {
    setView((current) => {
      const nextScale = clampScale(current.scale * factor);
      if (nextScale === current.scale) return current;
      const ratio = nextScale / current.scale;
      return {
        scale: nextScale,
        offset: {
          x: anchorX - (anchorX - current.offset.x) * ratio,
          y: anchorY - (anchorY - current.offset.y) * ratio,
        },
      };
    });
  }, []);

  const resetView = useCallback(() => {
    const stageH = stageRef.current?.clientHeight ?? 0;
    setView({
      scale: 1,
      offset: {
        x: 0,
        y: hasNaturalSize ? computeTopAlignedOffsetY(stageH, contentHeight, 1) : 0,
      },
    });
  }, [contentHeight, hasNaturalSize]);

  const fitView = useCallback(() => {
    setView(computeFitView(stageRef.current, hasNaturalSize ? { width: contentWidth, height: contentHeight } : undefined));
  }, [contentHeight, contentWidth, hasNaturalSize]);

  useEffect(() => {
    if (!open || !panZoom) return;
    const stageEl = stageRef.current;
    if (!stageEl) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const rect = stageEl.getBoundingClientRect();
      const anchorX = rect.width > 0 ? event.clientX - (rect.left + rect.width / 2) : 0;
      const anchorY = rect.height > 0 ? event.clientY - (rect.top + rect.height / 2) : 0;
      const factor = event.deltaY < 0 ? 1.12 : 1 / 1.12;
      zoomAt(factor, anchorX, anchorY);
    };
    stageEl.addEventListener("wheel", onWheel, { passive: false });
    return () => stageEl.removeEventListener("wheel", onWheel);
  }, [open, panZoom, zoomAt]);

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!panZoom || event.button !== 0) return;
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originX: viewRef.current.offset.x,
      originY: viewRef.current.offset.y,
    };
    setDragging(true);
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // jsdom or synthetic events without active pointer capture
    }
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    setView((current) => ({
      ...current,
      offset: {
        x: drag.originX + (event.clientX - drag.startX),
        y: drag.originY + (event.clientY - drag.startY),
      },
    }));
  };

  const handlePointerEnd = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    dragRef.current = null;
    setDragging(false);
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    } catch {
      // ignore
    }
  };

  const panZoomStyle: CSSProperties = hasNaturalSize
    ? ({
        transform: `translate(${Math.round(view.offset.x)}px, ${Math.round(view.offset.y)}px)`,
        "--viz-natural-w": `${contentWidth}px`,
        "--viz-natural-h": `${contentHeight}px`,
        "--viz-scale": String(view.scale),
      } as CSSProperties)
    : {
        transform: `translate(${Math.round(view.offset.x)}px, ${Math.round(view.offset.y)}px) scale(${view.scale})`,
      };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      size="lg"
      ariaLabel={title}
      className={["viz-modal", darkSurface ? "surface-dark viz-modal--dark" : ""].filter(Boolean).join(" ")}
    >
      <div className="viz-modal__header">
        <div className="viz-modal__title-group">
          {badge ? <span className="viz-modal__badge">{badge}</span> : null}
          <h2 className="viz-modal__title">{title}</h2>
        </div>
        <div className="viz-modal__controls">
          {panZoom ? (
            <div className="viz-modal__zoom-group" role="group" aria-label="缩放控制">
              <button
                type="button"
                className="viz-modal__tool-btn"
                aria-label="缩小"
                title="缩小"
                onClick={() => zoomAt(1 / 1.2)}
              >
                −
              </button>
              <span className="viz-modal__zoom-readout" aria-live="polite">
                {Math.round(view.scale * 100)}%
              </span>
              <button
                type="button"
                className="viz-modal__tool-btn"
                aria-label="放大"
                title="放大"
                onClick={() => zoomAt(1.2)}
              >
                +
              </button>
              {hasNaturalSize ? (
                <button
                  type="button"
                  className="viz-modal__tool-btn"
                  aria-label="适应画布"
                  title="适应画布全览"
                  onClick={fitView}
                >
                  适应
                </button>
              ) : null}
              <button
                type="button"
                className="viz-modal__tool-btn"
                aria-label="复位缩放"
                title="1:1 原始清晰度"
                onClick={resetView}
              >
                1:1
              </button>
            </div>
          ) : null}
          {toolbarActions ? <div className="viz-modal__actions">{toolbarActions}</div> : null}
          <IconButton icon="close" size="sm" aria-label="关闭大图" onClick={onClose} />
        </div>
      </div>

      <div className="viz-modal__body">
        {panZoom ? (
          <div
            ref={stageRef}
            className={`viz-modal__stage viz-modal__stage--panzoom${dragging ? " is-dragging" : ""}`}
            data-viz-interactive="true"
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerEnd}
            onPointerCancel={handlePointerEnd}
          >
            <div
              className={`viz-modal__panzoom-content${hasNaturalSize ? " viz-modal__panzoom-content--vector" : ""}`}
              style={panZoomStyle}
            >
              {children}
            </div>
          </div>
        ) : (
          <div className="viz-modal__stage" data-viz-interactive="true">
            {children}
          </div>
        )}
        {sidebar ? <aside className="viz-modal__sidebar">{sidebar}</aside> : null}
      </div>

      {footer ? <div className="viz-modal__footer">{footer}</div> : null}
    </Dialog>
  );
}
