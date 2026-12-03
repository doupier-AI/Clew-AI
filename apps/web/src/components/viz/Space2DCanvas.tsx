import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
} from "react";
import { expandVizScene } from "./dsl-parser";
import { exportCanvasPng } from "./export-image";
import { resolveVizCanvasTheme, resolveVizColor, type VizCanvasTheme } from "./palette";
import {
  VIZ_LIMITS,
  type Viz2DPrimitiveNode,
  type VizColorToken,
  type VizRuntimeState,
  type VizSpace2DScene,
} from "./types";

export interface Space2DViewTransform {
  readonly panX: number;
  readonly panY: number;
  readonly zoom: number;
}

export const INITIAL_SPACE2D_VIEW: Space2DViewTransform = Object.freeze({
  panX: 0,
  panY: 0,
  zoom: 1,
});

interface MathPoint {
  readonly x: number;
  readonly y: number;
}

interface AreaRunPoint {
  readonly x: number;
  readonly y1: number;
  readonly y0: number;
}

interface EvaluatedArea {
  readonly kind: "area";
  readonly color: VizColorToken;
  readonly opacity: number;
  readonly stroke: boolean;
  readonly width: number;
  readonly runs: readonly (readonly AreaRunPoint[])[];
}

interface EvaluatedPolyline {
  readonly kind: "polyline";
  readonly color: VizColorToken;
  readonly opacity: number;
  readonly width: number;
  readonly dashed: boolean;
  readonly closed: boolean;
  readonly runs: readonly (readonly MathPoint[])[];
}

interface EvaluatedSegment {
  readonly kind: "segment";
  readonly color: VizColorToken;
  readonly opacity: number;
  readonly width: number;
  readonly dashed: boolean;
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
}

interface EvaluatedVector {
  readonly kind: "vector";
  readonly color: VizColorToken;
  readonly opacity: number;
  readonly width: number;
  readonly dashed: boolean;
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
  readonly label?: string;
}

interface EvaluatedPoint {
  readonly kind: "point";
  readonly color: VizColorToken;
  readonly opacity: number;
  readonly x: number;
  readonly y: number;
  readonly radius: number;
  readonly hollow: boolean;
  readonly label?: string;
  readonly labelOffset?: readonly [number, number];
}

interface EvaluatedText {
  readonly kind: "text";
  readonly color: VizColorToken;
  readonly opacity: number;
  readonly x: number;
  readonly y: number;
  readonly text: string;
  readonly size: number;
  readonly align: "left" | "center" | "right";
  readonly baseline: "top" | "middle" | "bottom";
}

export interface EvaluatedSpace2DScene {
  readonly xDomain: readonly [number, number];
  readonly yDomain: readonly [number, number];
  readonly areas: readonly EvaluatedArea[];
  readonly polylines: readonly EvaluatedPolyline[];
  readonly segments: readonly EvaluatedSegment[];
  readonly vectors: readonly EvaluatedVector[];
  readonly points: readonly EvaluatedPoint[];
  readonly texts: readonly EvaluatedText[];
  readonly attemptedCount: number;
  readonly validCount: number;
  readonly totalSamples: number;
}

export type EvaluateSpace2DResult =
  | { readonly ok: true; readonly data: EvaluatedSpace2DScene }
  | { readonly ok: false; readonly error: string };

interface PlotViewport {
  readonly width: number;
  readonly height: number;
  readonly plotLeft: number;
  readonly plotTop: number;
  readonly plotWidth: number;
  readonly plotHeight: number;
  readonly xMin: number;
  readonly xMax: number;
  readonly yMin: number;
  readonly yMax: number;
  toCanvasX(x: number): number;
  toCanvasY(y: number): number;
  fromCanvasX(px: number): number;
  fromCanvasY(py: number): number;
}

function clampOpacity(raw: number | undefined, fallback: number): number {
  if (raw === undefined || !Number.isFinite(raw)) return fallback;
  return Math.min(1, Math.max(0, raw));
}

function computeNiceTicks(min: number, max: number, targetCount: number): { step: number; values: number[] } {
  const span = max - min;
  if (!Number.isFinite(span) || span <= 0) return { step: 1, values: [] };
  const rawStep = span / Math.max(2, targetCount);
  const mag = Math.pow(10, Math.floor(Math.log10(rawStep)));
  const norm = rawStep / mag;
  let step: number;
  if (norm <= 1.5) step = 1 * mag;
  else if (norm <= 3.5) step = 2 * mag;
  else if (norm <= 7.5) step = 5 * mag;
  else step = 10 * mag;

  const start = Math.ceil(min / step - 1e-9) * step;
  const values: number[] = [];
  for (let i = 0; i < 40; i += 1) {
    const val = start + i * step;
    if (val > max + step * 1e-6) break;
    const normalized = Math.abs(val) < step * 1e-7 ? 0 : val;
    values.push(normalized);
  }
  return { step, values };
}

function formatAxisNumber(value: number, step: number): string {
  if (!Number.isFinite(value)) return "";
  if (Math.abs(value) < step * 1e-6) return "0";
  const abs = Math.abs(value);
  if (abs >= 1e5 || (abs > 0 && abs < 1e-3)) {
    return value.toExponential(1).replace(/\.0e/, "e");
  }
  const decimals = Math.max(0, Math.min(5, Math.ceil(-Math.log10(step)) + 1));
  return Number(value.toFixed(decimals)).toString();
}

function formatCrosshairCoord(value: number, span: number): string {
  if (!Number.isFinite(value)) return "—";
  if (Math.abs(value) < span * 1e-6) return "0";
  const decimals = span >= 100 ? 1 : span >= 10 ? 2 : 3;
  return Number(value.toFixed(decimals)).toString();
}

function computePlotViewport(
  width: number,
  height: number,
  baseX: readonly [number, number],
  baseY: readonly [number, number],
  aspect: "auto" | "equal",
  compact: boolean,
  view: Space2DViewTransform,
  paddingOverride?: number,
): PlotViewport {
  const padTop = paddingOverride ?? (compact ? 14 : 20);
  const padRight = paddingOverride ?? (compact ? 16 : 24);
  const padBottom = paddingOverride ?? (compact ? 24 : 30);
  const padLeft = paddingOverride ?? (compact ? 34 : 42);
  const plotLeft = padLeft;
  const plotTop = padTop;
  const plotWidth = Math.max(16, width - padLeft - padRight);
  const plotHeight = Math.max(16, height - padTop - padBottom);

  const zoom = Math.min(20, Math.max(0.15, view.zoom));
  const baseXCenter = (baseX[0] + baseX[1]) * 0.5 + view.panX;
  const baseYCenter = (baseY[0] + baseY[1]) * 0.5 + view.panY;
  let xHalf = ((baseX[1] - baseX[0]) * 0.5) / zoom;
  let yHalf = ((baseY[1] - baseY[0]) * 0.5) / zoom;

  if (aspect === "equal") {
    const pxPerX = plotWidth / (xHalf * 2);
    const pxPerY = plotHeight / (yHalf * 2);
    const unified = Math.min(pxPerX, pxPerY);
    xHalf = plotWidth / (unified * 2);
    yHalf = plotHeight / (unified * 2);
  }

  const xMin = baseXCenter - xHalf;
  const xMax = baseXCenter + xHalf;
  const yMin = baseYCenter - yHalf;
  const yMax = baseYCenter + yHalf;

  return {
    width,
    height,
    plotLeft,
    plotTop,
    plotWidth,
    plotHeight,
    xMin,
    xMax,
    yMin,
    yMax,
    toCanvasX: (x) => plotLeft + ((x - xMin) / (xMax - xMin)) * plotWidth,
    toCanvasY: (y) => plotTop + ((yMax - y) / (yMax - yMin)) * plotHeight,
    fromCanvasX: (px) => xMin + ((px - plotLeft) / plotWidth) * (xMax - xMin),
    fromCanvasY: (py) => yMax - ((py - plotTop) / plotHeight) * (yMax - yMin),
  };
}

/**
 * 纯数学求值器：在浏览器和 jsdom 环境下均可独立运行与单测，
 * 硬守 2D 总采样 ≤ 4,000、单曲线 ≤ 360、奇点/NaN 断线与 0 有效点降级报错。
 */
export function evaluateSpace2DScene(
  scene: VizSpace2DScene,
  state: VizRuntimeState,
): EvaluateSpace2DResult {
  const expanded = expandVizScene<Viz2DPrimitiveNode>(scene, state);
  if (!expanded.ok) return expanded;

  const rootScope: Record<string, number> = Object.create(null) as Record<string, number>;
  for (const param of scene.params) {
    const val = Object.prototype.hasOwnProperty.call(state.params, param.name)
      ? state.params[param.name]!
      : param.value;
    rootScope[param.name] = Number.isFinite(val) ? val : param.value;
  }
  rootScope.t = Number.isFinite(state.time) ? state.time : 0;

  const x0 = scene.xDomain[0].evaluate(rootScope);
  const x1 = scene.xDomain[1].evaluate(rootScope);
  const y0 = scene.yDomain[0].evaluate(rootScope);
  const y1 = scene.yDomain[1].evaluate(rootScope);
  if (!Number.isFinite(x0) || !Number.isFinite(x1) || !Number.isFinite(y0) || !Number.isFinite(y1) || x1 <= x0 || y1 <= y0) {
    return { ok: false, error: "坐标轴范围求值无效（要求 min < max）" };
  }
  const xSpan = x1 - x0;
  const ySpan = y1 - y0;
  const yClipLimit = Math.max(Math.abs(y0), Math.abs(y1), ySpan) * 25 + 1e4;

  // 计算 2D 总采样预算均摊比例（硬锁 ≤ 4,000）
  let requestedSamplesTotal = 0;
  for (const item of expanded.primitives) {
    if (item.node.kind === "function2d" || item.node.kind === "curve2d" || item.node.kind === "area2d") {
      requestedSamplesTotal += Math.min(item.node.samples, VIZ_LIMITS.maxCurveSamples);
    }
  }
  const sampleScale = requestedSamplesTotal > VIZ_LIMITS.max2dTotalSamples
    ? VIZ_LIMITS.max2dTotalSamples / requestedSamplesTotal
    : 1;
  let remainingSamples: number = VIZ_LIMITS.max2dTotalSamples;

  const allocateSamples = (requested: number): number => {
    const capped = Math.min(requested, VIZ_LIMITS.maxCurveSamples);
    const scaled = Math.max(12, Math.floor(capped * sampleScale));
    const granted = Math.min(scaled, remainingSamples);
    remainingSamples = Math.max(0, remainingSamples - granted);
    return granted;
  };

  const areas: EvaluatedArea[] = [];
  const polylines: EvaluatedPolyline[] = [];
  const segments: EvaluatedSegment[] = [];
  const vectors: EvaluatedVector[] = [];
  const points: EvaluatedPoint[] = [];
  const texts: EvaluatedText[] = [];

  let attemptedCount = 0;
  let validCount = 0;
  let totalSamples = 0;

  for (const { node, scope } of expanded.primitives) {
    attemptedCount += 1;
    const opacityRaw = node.opacity ? node.opacity.evaluate(scope) : undefined;

    if (node.kind === "area2d") {
      const dMin = node.domain ? node.domain[0].evaluate(scope) : x0;
      const dMax = node.domain ? node.domain[1].evaluate(scope) : x1;
      if (!Number.isFinite(dMin) || !Number.isFinite(dMax) || dMax <= dMin) continue;
      const count = allocateSamples(node.samples);
      if (count < 2) continue;
      totalSamples += count;

      const evalScope: Record<string, number> = Object.assign(Object.create(null), scope);
      const runs: AreaRunPoint[][] = [];
      let current: AreaRunPoint[] = [];
      for (let i = 0; i < count; i += 1) {
        const xv = dMin + ((dMax - dMin) * i) / (count - 1);
        evalScope.x = xv;
        const top = node.y.evaluate(evalScope);
        const bot = node.y0.evaluate(evalScope);
        if (
          Number.isFinite(top)
          && Number.isFinite(bot)
          && Math.abs(top) <= yClipLimit
          && Math.abs(bot) <= yClipLimit
        ) {
          current.push({ x: xv, y1: top, y0: bot });
        } else if (current.length > 0) {
          if (current.length >= 2) runs.push(current);
          current = [];
        }
      }
      if (current.length >= 2) runs.push(current);
      if (runs.length > 0) {
        validCount += 1;
        areas.push({
          kind: "area",
          color: node.color,
          opacity: clampOpacity(opacityRaw, 0.24),
          stroke: node.stroke,
          width: node.width,
          runs,
        });
      }
      continue;
    }

    if (node.kind === "function2d") {
      const dMin = node.domain ? node.domain[0].evaluate(scope) : x0;
      const dMax = node.domain ? node.domain[1].evaluate(scope) : x1;
      if (!Number.isFinite(dMin) || !Number.isFinite(dMax) || dMax <= dMin) continue;
      const count = allocateSamples(node.samples);
      if (count < 2) continue;
      totalSamples += count;

      const evalScope: Record<string, number> = Object.assign(Object.create(null), scope);
      const runs: MathPoint[][] = [];
      let current: MathPoint[] = [];
      let prevX = Number.NaN;
      let prevY = Number.NaN;
      const jumpThreshold = ySpan * 0.65;

      for (let i = 0; i < count; i += 1) {
        const xv = dMin + ((dMax - dMin) * i) / (count - 1);
        evalScope.x = xv;
        const yv = node.y.evaluate(evalScope);
        if (!Number.isFinite(yv) || Math.abs(yv) > yClipLimit) {
          if (current.length > 0) {
            runs.push(current);
            current = [];
          }
          prevX = Number.NaN;
          prevY = Number.NaN;
          continue;
        }

        if (current.length > 0 && Number.isFinite(prevY)) {
          const dy = Math.abs(yv - prevY);
          if (dy > jumpThreshold) {
            // 探测中点判断是真间断/渐近线还是连续陡坡
            const midX = (prevX + xv) * 0.5;
            evalScope.x = midX;
            const midY = node.y.evaluate(evalScope);
            const lo = Math.min(prevY, yv);
            const hi = Math.max(prevY, yv);
            const isDiscontinuous = !Number.isFinite(midY)
              || Math.abs(midY) > yClipLimit
              || midY < lo - ySpan * 0.15
              || midY > hi + ySpan * 0.15
              || Math.abs(midY - prevY) > jumpThreshold
              || Math.abs(yv - midY) > jumpThreshold;
            if (isDiscontinuous) {
              runs.push(current);
              current = [{ x: xv, y: yv }];
              prevX = xv;
              prevY = yv;
              continue;
            }
            // 连续陡坡，插入中点平滑曲线
            current.push({ x: midX, y: midY });
          }
        }
        current.push({ x: xv, y: yv });
        prevX = xv;
        prevY = yv;
      }
      if (current.length > 0) runs.push(current);
      if (runs.some((run) => run.length >= 1)) {
        validCount += 1;
        polylines.push({
          kind: "polyline",
          color: node.color,
          opacity: clampOpacity(opacityRaw, 1),
          width: node.width,
          dashed: node.dashed,
          closed: false,
          runs,
        });
      }
      continue;
    }

    if (node.kind === "curve2d") {
      const uMin = node.domain[0].evaluate(scope);
      const uMax = node.domain[1].evaluate(scope);
      if (!Number.isFinite(uMin) || !Number.isFinite(uMax) || uMax === uMin) continue;
      const count = allocateSamples(node.samples);
      if (count < 2) continue;
      totalSamples += count;

      const evalScope: Record<string, number> = Object.assign(Object.create(null), scope);
      const runs: MathPoint[][] = [];
      let current: MathPoint[] = [];
      const xClipLimit = Math.max(Math.abs(x0), Math.abs(x1), xSpan) * 25 + 1e4;
      for (let i = 0; i < count; i += 1) {
        const uv = uMin + ((uMax - uMin) * i) / (count - 1);
        evalScope[node.paramVar] = uv;
        const xv = node.x.evaluate(evalScope);
        const yv = node.y.evaluate(evalScope);
        if (
          Number.isFinite(xv)
          && Number.isFinite(yv)
          && Math.abs(xv) <= xClipLimit
          && Math.abs(yv) <= yClipLimit
        ) {
          current.push({ x: xv, y: yv });
        } else if (current.length > 0) {
          runs.push(current);
          current = [];
        }
      }
      if (current.length > 0) runs.push(current);
      if (runs.some((run) => run.length >= 1)) {
        validCount += 1;
        polylines.push({
          kind: "polyline",
          color: node.color,
          opacity: clampOpacity(opacityRaw, 1),
          width: node.width,
          dashed: node.dashed,
          closed: node.closed,
          runs,
        });
      }
      continue;
    }

    if (node.kind === "segment2d") {
      const sx1 = node.from[0].evaluate(scope);
      const sy1 = node.from[1].evaluate(scope);
      const sx2 = node.to[0].evaluate(scope);
      const sy2 = node.to[1].evaluate(scope);
      if (Number.isFinite(sx1) && Number.isFinite(sy1) && Number.isFinite(sx2) && Number.isFinite(sy2)) {
        validCount += 1;
        segments.push({
          kind: "segment",
          color: node.color,
          opacity: clampOpacity(opacityRaw, 1),
          width: node.width,
          dashed: node.dashed,
          x1: sx1,
          y1: sy1,
          x2: sx2,
          y2: sy2,
        });
      }
      continue;
    }

    if (node.kind === "vector2d") {
      const vx1 = node.from[0].evaluate(scope);
      const vy1 = node.from[1].evaluate(scope);
      let vx2: number;
      let vy2: number;
      if (node.to) {
        vx2 = node.to[0].evaluate(scope);
        vy2 = node.to[1].evaluate(scope);
      } else {
        vx2 = vx1 + node.dir![0].evaluate(scope);
        vy2 = vy1 + node.dir![1].evaluate(scope);
      }
      if (Number.isFinite(vx1) && Number.isFinite(vy1) && Number.isFinite(vx2) && Number.isFinite(vy2)) {
        validCount += 1;
        vectors.push({
          kind: "vector",
          color: node.color,
          opacity: clampOpacity(opacityRaw, 1),
          width: node.width,
          dashed: node.dashed,
          x1: vx1,
          y1: vy1,
          x2: vx2,
          y2: vy2,
          label: node.label,
        });
      }
      continue;
    }

    if (node.kind === "point2d") {
      const px = node.x.evaluate(scope);
      const py = node.y.evaluate(scope);
      if (Number.isFinite(px) && Number.isFinite(py)) {
        validCount += 1;
        points.push({
          kind: "point",
          color: node.color,
          opacity: clampOpacity(opacityRaw, 1),
          x: px,
          y: py,
          radius: node.radius,
          hollow: node.hollow,
          label: node.showLabel ? node.label : undefined,
          labelOffset: node.labelOffset,
        });
      }
      continue;
    }

    if (node.kind === "text2d") {
      const tx = node.x.evaluate(scope);
      const ty = node.y.evaluate(scope);
      if (Number.isFinite(tx) && Number.isFinite(ty)) {
        validCount += 1;
        texts.push({
          kind: "text",
          color: node.color,
          opacity: clampOpacity(opacityRaw, 1),
          x: tx,
          y: ty,
          text: node.text,
          size: node.size,
          align: node.align,
          baseline: node.baseline,
        });
      }
    }
  }

  if (attemptedCount > 0 && validCount === 0) {
    return { ok: false, error: "当前表达式或参数未产出任何有效图形点" };
  }

  return {
    ok: true,
    data: {
      xDomain: [x0, x1],
      yDomain: [y0, y1],
      areas,
      polylines,
      segments,
      vectors,
      points,
      texts,
      attemptedCount,
      validCount,
      totalSamples,
    },
  };
}

function drawTextWithHalo(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  fillStyle: string,
  haloStyle: string,
): void {
  ctx.save();
  ctx.lineJoin = "round";
  ctx.lineWidth = 3.2;
  ctx.strokeStyle = haloStyle;
  ctx.strokeText(text, x, y);
  ctx.fillStyle = fillStyle;
  ctx.fillText(text, x, y);
  ctx.restore();
}

export function drawSpace2DScene(
  ctx: CanvasRenderingContext2D,
  scene: VizSpace2DScene,
  data: EvaluatedSpace2DScene,
  viewport: PlotViewport,
  theme: VizCanvasTheme,
  hoverCanvasPos?: { readonly x: number; readonly y: number } | null,
): void {
  const { width, height, plotLeft, plotTop, plotWidth, plotHeight, xMin, xMax, yMin, yMax } = viewport;
  const plotRight = plotLeft + plotWidth;
  const plotBottom = plotTop + plotHeight;

  // 1. 亮纸面底色
  ctx.save();
  ctx.fillStyle = theme.surface;
  ctx.fillRect(0, 0, width, height);

  const xTicks = computeNiceTicks(xMin, xMax, Math.max(4, Math.floor(plotWidth / 76)));
  const yTicks = computeNiceTicks(yMin, yMax, Math.max(4, Math.floor(plotHeight / 54)));

  // 2. 网格线
  if (scene.grid) {
    ctx.save();
    ctx.strokeStyle = theme.grid;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (const xv of xTicks.values) {
      const px = Math.round(viewport.toCanvasX(xv)) + 0.5;
      if (px < plotLeft - 0.5 || px > plotRight + 0.5) continue;
      ctx.moveTo(px, plotTop);
      ctx.lineTo(px, plotBottom);
    }
    for (const yv of yTicks.values) {
      const py = Math.round(viewport.toCanvasY(yv)) + 0.5;
      if (py < plotTop - 0.5 || py > plotBottom + 0.5) continue;
      ctx.moveTo(plotLeft, py);
      ctx.lineTo(plotRight, py);
    }
    ctx.stroke();
    ctx.restore();
  }

  // 3. 坐标轴、刻度与轴标签
  if (scene.axes) {
    const xAxisInView = yMin <= 0 && yMax >= 0;
    const yAxisInView = xMin <= 0 && xMax >= 0;
    const axisY = xAxisInView ? Math.round(viewport.toCanvasY(0)) + 0.5 : plotBottom + 0.5;
    const axisX = yAxisInView ? Math.round(viewport.toCanvasX(0)) + 0.5 : plotLeft + 0.5;

    ctx.save();
    ctx.strokeStyle = theme.axis;
    ctx.fillStyle = theme.axis;
    ctx.lineWidth = 1.2;

    // X 轴线与箭头
    ctx.beginPath();
    ctx.moveTo(plotLeft, axisY);
    ctx.lineTo(plotRight, axisY);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(plotRight + 2, axisY);
    ctx.lineTo(plotRight - 5, axisY - 3.5);
    ctx.lineTo(plotRight - 5, axisY + 3.5);
    ctx.closePath();
    ctx.fill();

    // Y 轴线与箭头
    ctx.beginPath();
    ctx.moveTo(axisX, plotBottom);
    ctx.lineTo(axisX, plotTop);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(axisX, plotTop - 2);
    ctx.lineTo(axisX - 3.5, plotTop + 5);
    ctx.lineTo(axisX + 3.5, plotTop + 5);
    ctx.closePath();
    ctx.fill();

    // 刻度文字
    ctx.font = '11px ui-monospace, "Cascadia Mono", Menlo, Consolas, monospace';
    ctx.fillStyle = theme.tickText;

    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    const xTickY = Math.min(height - 14, axisY + 6);
    for (const xv of xTicks.values) {
      if (xAxisInView && yAxisInView && Math.abs(xv) < xTicks.step * 1e-6) continue;
      const px = viewport.toCanvasX(xv);
      if (px < plotLeft + 10 || px > plotRight - 14) continue;
      ctx.beginPath();
      ctx.moveTo(px, axisY - 3);
      ctx.lineTo(px, axisY + 3);
      ctx.stroke();
      drawTextWithHalo(ctx, formatAxisNumber(xv, xTicks.step), px, xTickY, theme.tickText, theme.halo);
    }

    ctx.textAlign = "right";
    ctx.textBaseline = "middle";
    const yTickX = Math.max(30, axisX - 7);
    for (const yv of yTicks.values) {
      if (xAxisInView && yAxisInView && Math.abs(yv) < yTicks.step * 1e-6) continue;
      const py = viewport.toCanvasY(yv);
      if (py < plotTop + 12 || py > plotBottom - 10) continue;
      ctx.beginPath();
      ctx.moveTo(axisX - 3, py);
      ctx.lineTo(axisX + 3, py);
      ctx.stroke();
      drawTextWithHalo(ctx, formatAxisNumber(yv, yTicks.step), yTickX, py, theme.tickText, theme.halo);
    }

    // 轴名称
    ctx.font = 'italic 600 12px "Source Serif 4", Georgia, serif';
    if (scene.xLabel) {
      ctx.textAlign = "right";
      ctx.textBaseline = "bottom";
      drawTextWithHalo(ctx, scene.xLabel, plotRight - 4, Math.max(plotTop + 14, axisY - 7), theme.labelText, theme.halo);
    }
    if (scene.yLabel) {
      ctx.textAlign = "left";
      ctx.textBaseline = "top";
      drawTextWithHalo(ctx, scene.yLabel, Math.min(plotRight - 44, axisX + 8), plotTop + 2, theme.labelText, theme.halo);
    }
    ctx.restore();
  }

  // 4. 图元绘制（裁剪至绘图区内）
  ctx.save();
  ctx.beginPath();
  ctx.rect(plotLeft, plotTop, plotWidth, plotHeight);
  ctx.clip();

  // Pass 1: Area
  for (const area of data.areas) {
    const color = resolveVizColor(area.color, "light");
    ctx.save();
    for (const run of area.runs) {
      ctx.beginPath();
      const first = run[0]!;
      ctx.moveTo(viewport.toCanvasX(first.x), viewport.toCanvasY(first.y1));
      for (let i = 1; i < run.length; i += 1) {
        const pt = run[i]!;
        ctx.lineTo(viewport.toCanvasX(pt.x), viewport.toCanvasY(pt.y1));
      }
      for (let i = run.length - 1; i >= 0; i -= 1) {
        const pt = run[i]!;
        ctx.lineTo(viewport.toCanvasX(pt.x), viewport.toCanvasY(pt.y0));
      }
      ctx.closePath();
      ctx.globalAlpha = area.opacity;
      ctx.fillStyle = color;
      ctx.fill();

      if (area.stroke) {
        ctx.globalAlpha = Math.min(1, area.opacity + 0.55);
        ctx.strokeStyle = color;
        ctx.lineWidth = area.width;
        ctx.beginPath();
        ctx.moveTo(viewport.toCanvasX(first.x), viewport.toCanvasY(first.y1));
        for (let i = 1; i < run.length; i += 1) {
          const pt = run[i]!;
          ctx.lineTo(viewport.toCanvasX(pt.x), viewport.toCanvasY(pt.y1));
        }
        ctx.stroke();
      }
    }
    ctx.restore();
  }

  // Pass 2: Function & Curve polylines
  for (const poly of data.polylines) {
    const color = resolveVizColor(poly.color, "light");
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = poly.width;
    ctx.globalAlpha = poly.opacity;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    if (poly.dashed) ctx.setLineDash([6, 4]);
    for (const run of poly.runs) {
      if (run.length === 1) {
        const pt = run[0]!;
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.arc(viewport.toCanvasX(pt.x), viewport.toCanvasY(pt.y), Math.max(1.5, poly.width * 0.75), 0, Math.PI * 2);
        ctx.fill();
        continue;
      }
      ctx.beginPath();
      ctx.moveTo(viewport.toCanvasX(run[0]!.x), viewport.toCanvasY(run[0]!.y));
      for (let i = 1; i < run.length; i += 1) {
        ctx.lineTo(viewport.toCanvasX(run[i]!.x), viewport.toCanvasY(run[i]!.y));
      }
      if (poly.closed) ctx.closePath();
      ctx.stroke();
    }
    ctx.restore();
  }

  // Pass 3: Segments
  for (const seg of data.segments) {
    const color = resolveVizColor(seg.color, "light");
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = seg.width;
    ctx.globalAlpha = seg.opacity;
    ctx.lineCap = "round";
    if (seg.dashed) ctx.setLineDash([5, 4]);
    ctx.beginPath();
    ctx.moveTo(viewport.toCanvasX(seg.x1), viewport.toCanvasY(seg.y1));
    ctx.lineTo(viewport.toCanvasX(seg.x2), viewport.toCanvasY(seg.y2));
    ctx.stroke();
    ctx.restore();
  }

  // Pass 4: Vectors (with arrowheads)
  for (const vec of data.vectors) {
    const color = resolveVizColor(vec.color, "light");
    const px1 = viewport.toCanvasX(vec.x1);
    const py1 = viewport.toCanvasY(vec.y1);
    const px2 = viewport.toCanvasX(vec.x2);
    const py2 = viewport.toCanvasY(vec.y2);
    const dx = px2 - px1;
    const dy = py2 - py1;
    const len = Math.hypot(dx, dy);

    ctx.save();
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineWidth = vec.width;
    ctx.globalAlpha = vec.opacity;
    ctx.lineCap = "round";
    if (vec.dashed) ctx.setLineDash([5, 4]);

    if (len < 1) {
      ctx.beginPath();
      ctx.arc(px1, py1, Math.max(2, vec.width), 0, Math.PI * 2);
      ctx.fill();
    } else {
      const headLen = Math.min(11, Math.max(6, len * 0.25));
      const headWidth = headLen * 0.48;
      const ux = dx / len;
      const uy = dy / len;
      const shaftEndX = px2 - ux * (headLen * 0.75);
      const shaftEndY = py2 - uy * (headLen * 0.75);

      ctx.beginPath();
      ctx.moveTo(px1, py1);
      ctx.lineTo(shaftEndX, shaftEndY);
      ctx.stroke();

      ctx.setLineDash([]);
      ctx.beginPath();
      ctx.moveTo(px2, py2);
      ctx.lineTo(px2 - ux * headLen - uy * headWidth, py2 - uy * headLen + ux * headWidth);
      ctx.lineTo(px2 - ux * headLen + uy * headWidth, py2 - uy * headLen - ux * headWidth);
      ctx.closePath();
      ctx.fill();
    }

    if (vec.label) {
      ctx.font = '600 12px "Inter", system-ui, sans-serif';
      ctx.textAlign = "left";
      ctx.textBaseline = "bottom";
      const lx = Math.min(plotRight - 60, Math.max(plotLeft + 4, (px1 + px2) * 0.5 + 6));
      const ly = Math.min(plotBottom - 6, Math.max(plotTop + 14, (py1 + py2) * 0.5 - 6));
      drawTextWithHalo(ctx, vec.label, lx, ly, color, theme.halo);
    }
    ctx.restore();
  }

  // Pass 5: Text annotations
  for (const item of data.texts) {
    const color = resolveVizColor(item.color, "light");
    const px = viewport.toCanvasX(item.x);
    const py = viewport.toCanvasY(item.y);
    ctx.save();
    ctx.globalAlpha = item.opacity;
    ctx.font = `500 ${item.size}px "Inter", system-ui, sans-serif`;
    ctx.textAlign = item.align;
    ctx.textBaseline = item.baseline;
    drawTextWithHalo(ctx, item.text, px, py, color, theme.halo);
    ctx.restore();
  }

  // Pass 6: Points & their labels
  for (const pt of data.points) {
    const color = resolveVizColor(pt.color, "light");
    const px = viewport.toCanvasX(pt.x);
    const py = viewport.toCanvasY(pt.y);
    ctx.save();
    ctx.globalAlpha = pt.opacity;
    ctx.beginPath();
    ctx.arc(px, py, pt.radius, 0, Math.PI * 2);
    if (pt.hollow) {
      ctx.fillStyle = theme.surface;
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = color;
      ctx.stroke();
    } else {
      ctx.fillStyle = color;
      ctx.fill();
      ctx.lineWidth = 1.8;
      ctx.strokeStyle = theme.halo;
      ctx.stroke();
    }
    if (pt.label) {
      ctx.font = '600 11.5px "Inter", system-ui, sans-serif';
      const offX = pt.labelOffset?.[0] ?? 9;
      const offY = pt.labelOffset?.[1] ?? -8;
      const textWidth = typeof ctx.measureText === "function" ? ctx.measureText(pt.label).width : pt.label.length * 7;
      const flipLeft = px + offX + textWidth > plotRight - 4;
      ctx.textAlign = flipLeft ? "right" : "left";
      ctx.textBaseline = "middle";
      const labelX = flipLeft ? Math.max(plotLeft + 4, px - Math.abs(offX)) : px + offX;
      const labelY = Math.min(plotBottom - 10, Math.max(plotTop + 10, py + offY));
      drawTextWithHalo(ctx, pt.label, labelX, labelY, theme.labelText, theme.halo);
    }
    ctx.restore();
  }

  // 5. 鼠标悬停十字准星
  if (
    hoverCanvasPos
    && hoverCanvasPos.x >= plotLeft
    && hoverCanvasPos.x <= plotRight
    && hoverCanvasPos.y >= plotTop
    && hoverCanvasPos.y <= plotBottom
  ) {
    ctx.save();
    ctx.strokeStyle = theme.crosshair;
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(hoverCanvasPos.x, plotTop);
    ctx.lineTo(hoverCanvasPos.x, plotBottom);
    ctx.moveTo(plotLeft, hoverCanvasPos.y);
    ctx.lineTo(plotRight, hoverCanvasPos.y);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = theme.axis;
    ctx.beginPath();
    ctx.arc(hoverCanvasPos.x, hoverCanvasPos.y, 2.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  ctx.restore(); // end clip
  ctx.restore();
}

export interface ExportSpace2DPngOptions {
  readonly filename?: string;
  readonly width?: number;
  readonly height?: number;
  readonly scale?: number;
  readonly view?: Space2DViewTransform;
}

/** 将 2D 场景以 2× 高清分辨率渲染至离屏 Canvas 并下载为 PNG。 */
export async function exportSpace2DPng(
  scene: VizSpace2DScene,
  state: VizRuntimeState,
  options: ExportSpace2DPngOptions = {},
): Promise<boolean> {
  const evaluated = evaluateSpace2DScene(scene, state);
  if (!evaluated.ok) return false;

  const logicalW = Math.max(320, Math.round(options.width ?? 760));
  const logicalH = Math.max(240, Math.round(options.height ?? 420));
  const scale = Math.max(1, Math.min(3, options.scale ?? 2));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(logicalW * scale);
  canvas.height = Math.round(logicalH * scale);
  const ctx = canvas.getContext("2d");
  if (!ctx) return false;

  const theme = resolveVizCanvasTheme("light");
  const viewport = computePlotViewport(
    logicalW,
    logicalH,
    evaluated.data.xDomain,
    evaluated.data.yDomain,
    scene.aspect,
    false,
    options.view ?? INITIAL_SPACE2D_VIEW,
    scene.padding,
  );
  ctx.setTransform(scale, 0, 0, scale, 0, 0);
  drawSpace2DScene(ctx, scene, evaluated.data, viewport, theme, null);
  return exportCanvasPng(canvas, options.filename ?? "clew-viz-2d.png");
}

export interface Space2DCanvasProps {
  scene: VizSpace2DScene;
  runtimeState: VizRuntimeState;
  compact?: boolean;
  /** 仅在放大弹窗内启用拖拽平移与滚轮缩放；内联模式绝不拦截页面滚轮。 */
  allowPanZoom?: boolean;
  viewTransform?: Space2DViewTransform;
  onViewTransformChange?: (next: Space2DViewTransform) => void;
  onRuntimeError?: (error: string | undefined) => void;
  onMeasure?: (size: { width: number; height: number }) => void;
}

export function Space2DCanvas({
  scene,
  runtimeState,
  compact = false,
  allowPanZoom = false,
  viewTransform = INITIAL_SPACE2D_VIEW,
  onViewTransformChange,
  onRuntimeError,
  onMeasure,
}: Space2DCanvasProps) {
  const wrapperRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [size, setSize] = useState<{ width: number; height: number }>({
    width: compact ? 360 : 640,
    height: compact ? 220 : 360,
  });
  const [hoverPos, setHoverPos] = useState<{ x: number; y: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    originPanX: number;
    originPanY: number;
    unitsPerPxX: number;
    unitsPerPxY: number;
  } | null>(null);

  useEffect(() => {
    const el = wrapperRef.current;
    if (!el) return;
    const syncSize = (w: number, h: number) => {
      if (w > 0 && h > 0) {
        const next = { width: Math.round(w), height: Math.round(h) };
        setSize((prev) => (prev.width === next.width && prev.height === next.height ? prev : next));
        onMeasure?.(next);
      }
    };
    const rect = el.getBoundingClientRect();
    syncSize(rect.width, rect.height);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const box = entries[0]?.contentRect;
      if (box) syncSize(box.width, box.height);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [onMeasure]);

  const evaluated = useMemo(() => evaluateSpace2DScene(scene, runtimeState), [scene, runtimeState]);

  useEffect(() => {
    onRuntimeError?.(evaluated.ok ? undefined : evaluated.error);
  }, [evaluated, onRuntimeError]);

  const viewport = useMemo(() => {
    if (!evaluated.ok) return null;
    return computePlotViewport(
      size.width,
      size.height,
      evaluated.data.xDomain,
      evaluated.data.yDomain,
      scene.aspect,
      compact,
      viewTransform,
      scene.padding,
    );
  }, [compact, evaluated, scene.aspect, scene.padding, size.height, size.width, viewTransform]);

  useEffect(() => {
    if (!evaluated.ok || !viewport) return;
    const canvas = canvasRef.current;
    if (!canvas || size.width <= 0 || size.height <= 0) return;

    const dpr = Math.min(typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1, 2);
    const targetW = Math.max(1, Math.round(size.width * dpr));
    const targetH = Math.max(1, Math.round(size.height * dpr));
    if (canvas.width !== targetW) canvas.width = targetW;
    if (canvas.height !== targetH) canvas.height = targetH;

    let ctx: CanvasRenderingContext2D | null = null;
    try {
      ctx = canvas.getContext("2d");
    } catch {
      ctx = null;
    }
    if (!ctx) return;

    const theme = resolveVizCanvasTheme("light");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    drawSpace2DScene(ctx, scene, evaluated.data, viewport, theme, hoverPos);
  }, [evaluated, hoverPos, scene, size.height, size.width, viewport]);

  const hoverCoords = useMemo(() => {
    if (!hoverPos || !viewport) return null;
    if (
      hoverPos.x < viewport.plotLeft
      || hoverPos.x > viewport.plotLeft + viewport.plotWidth
      || hoverPos.y < viewport.plotTop
      || hoverPos.y > viewport.plotTop + viewport.plotHeight
    ) {
      return null;
    }
    const x = viewport.fromCanvasX(hoverPos.x);
    const y = viewport.fromCanvasY(hoverPos.y);
    return {
      x: formatCrosshairCoord(x, viewport.xMax - viewport.xMin),
      y: formatCrosshairCoord(y, viewport.yMax - viewport.yMin),
    };
  }, [hoverPos, viewport]);

  const handlePointerMove = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    setHoverPos({ x, y });

    if (allowPanZoom && dragRef.current && dragRef.current.pointerId === event.pointerId && onViewTransformChange) {
      const dx = event.clientX - dragRef.current.startX;
      const dy = event.clientY - dragRef.current.startY;
      onViewTransformChange({
        ...viewTransform,
        panX: dragRef.current.originPanX - dx * dragRef.current.unitsPerPxX,
        panY: dragRef.current.originPanY + dy * dragRef.current.unitsPerPxY,
      });
    }
  };

  const handlePointerLeave = () => {
    if (!dragRef.current) setHoverPos(null);
  };

  const handlePointerDown = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (!allowPanZoom || event.button !== 0 || !viewport || !onViewTransformChange) return;
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originPanX: viewTransform.panX,
      originPanY: viewTransform.panY,
      unitsPerPxX: (viewport.xMax - viewport.xMin) / viewport.plotWidth,
      unitsPerPxY: (viewport.yMax - viewport.yMin) / viewport.plotHeight,
    };
    setDragging(true);
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // jsdom or synthetic pointer event
    }
  };

  const handlePointerUp = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (!dragRef.current || dragRef.current.pointerId !== event.pointerId) return;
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

  const handleWheel = (event: ReactWheelEvent<HTMLCanvasElement>) => {
    if (!allowPanZoom || !onViewTransformChange) return;
    event.preventDefault();
    const factor = event.deltaY < 0 ? 1.14 : 1 / 1.14;
    const nextZoom = Math.min(20, Math.max(0.15, Number((viewTransform.zoom * factor).toFixed(4))));
    onViewTransformChange({ ...viewTransform, zoom: nextZoom });
  };

  return (
    <div
      ref={wrapperRef}
      className={`clew-viz-2d${allowPanZoom ? " clew-viz-2d--interactive" : ""}${dragging ? " is-dragging" : ""}`}
    >
      <canvas
        ref={canvasRef}
        className="clew-viz-2d__canvas"
        role="img"
        aria-label={scene.title ? `2D 数学可视化：${scene.title}` : "2D 数学可视化"}
        onPointerMove={handlePointerMove}
        onPointerLeave={handlePointerLeave}
        onPointerDown={allowPanZoom ? handlePointerDown : undefined}
        onPointerUp={allowPanZoom ? handlePointerUp : undefined}
        onPointerCancel={allowPanZoom ? handlePointerUp : undefined}
        onWheel={allowPanZoom ? handleWheel : undefined}
      />
      {hoverCoords ? (
        <div className="clew-viz-card__crosshair" aria-hidden="true">
          <span>{scene.xLabel || "x"}: {hoverCoords.x}</span>
          <span>{scene.yLabel || "y"}: {hoverCoords.y}</span>
        </div>
      ) : null}
    </div>
  );
}
