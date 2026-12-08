import { useEffect, useRef } from "react";
import * as echarts from "echarts/core";
import { BarChart, LineChart } from "echarts/charts";
import {
  DataZoomComponent,
  GridComponent,
  LegendComponent,
  TooltipComponent,
} from "echarts/components";
import { CanvasRenderer } from "echarts/renderers";
import type { EChartsCoreOption } from "echarts/core";

echarts.use([
  BarChart,
  LineChart,
  GridComponent,
  TooltipComponent,
  LegendComponent,
  DataZoomComponent,
  CanvasRenderer,
]);

export const ADMIN_CHART_PALETTE = {
  accent: "#e7793b",
  accentSoft: "rgba(231, 121, 59, 0.16)",
  fork: "#4b7088",
  forkSoft: "rgba(75, 112, 136, 0.16)",
  success: "#3f6f52",
  successSoft: "rgba(63, 111, 82, 0.16)",
  danger: "#b2493c",
  muted: "#6e7172",
  ink: "#23282a",
  line: "#e4e8ea",
  surface: "#ffffff",
  plum: "#85709a",
} as const;

export interface AdminEChartProps {
  option: EChartsCoreOption;
  height?: number;
  ariaLabel: string;
  empty?: boolean;
  emptyText?: string;
}

function canRenderCanvas(): boolean {
  if (typeof window === "undefined" || typeof document === "undefined") return false;
  if (typeof navigator !== "undefined" && /jsdom/i.test(navigator.userAgent)) return false;
  try {
    const canvas = document.createElement("canvas");
    return Boolean(canvas && typeof canvas.getContext === "function" && canvas.getContext("2d"));
  } catch {
    return false;
  }
}

export function AdminEChart({
  option,
  height = 280,
  ariaLabel,
  empty = false,
  emptyText = "当前区间暂无可绘制的数据。",
}: AdminEChartProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const instanceRef = useRef<echarts.ECharts | null>(null);

  useEffect(() => {
    if (empty || !canRenderCanvas()) return;
    const el = containerRef.current;
    if (!el) return;

    const chart = echarts.init(el, undefined, { renderer: "canvas" });
    instanceRef.current = chart;

    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(() => {
        chart.resize();
      });
      observer.observe(el);
    }
    const onResize = () => chart.resize();
    window.addEventListener("resize", onResize);

    return () => {
      window.removeEventListener("resize", onResize);
      observer?.disconnect();
      chart.dispose();
      instanceRef.current = null;
    };
  }, [empty]);

  useEffect(() => {
    if (empty || !instanceRef.current) return;
    instanceRef.current.setOption(option, { notMerge: true, lazyUpdate: true });
  }, [option, empty]);

  if (empty) {
    return (
      <div className="adm-chart-empty" style={{ height }} role="status">
        <span>{emptyText}</span>
      </div>
    );
  }

  return (
    <div
      ref={containerRef}
      className="adm-chart-canvas"
      style={{ height }}
      role="img"
      aria-label={ariaLabel}
    />
  );
}
