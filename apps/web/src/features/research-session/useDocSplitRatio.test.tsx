import { act, fireEvent, render, screen } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clampDocSplitRatio,
  DOC_SPLIT_RATIO_STORAGE_KEY,
  getDocSplitBounds,
  useDocSplitRatio,
} from "./useDocSplitRatio";

function SplitHarness({ stageWidth }: { stageWidth: number }) {
  const stageRef = useRef<HTMLDivElement>(null);
  const split = useDocSplitRatio({ splitStageRef: stageRef });

  return (
    <div
      ref={(el) => {
        stageRef.current = el;
        if (el) {
          el.getBoundingClientRect = () =>
            ({
              left: 100,
              top: 0,
              right: 100 + stageWidth,
              bottom: 700,
              width: stageWidth,
              height: 700,
              x: 100,
              y: 0,
              toJSON: () => ({}),
            }) as DOMRect;
          Object.defineProperty(el, "clientWidth", { configurable: true, value: stageWidth });
        }
      }}
      data-testid="stage"
    >
      <div
        data-testid="divider"
        role="separator"
        tabIndex={0}
        aria-valuemin={Math.round(split.bounds.min * 100)}
        aria-valuemax={Math.round(split.bounds.max * 100)}
        aria-valuenow={Math.round(split.splitRatio * 100)}
        data-dragging={split.dragging ? "true" : "false"}
        onPointerDown={split.handleDividerPointerDown}
        onPointerMove={split.handleDividerPointerMove}
        onPointerUp={split.handleDividerPointerEnd}
        onPointerCancel={split.handleDividerPointerEnd}
        onLostPointerCapture={split.handleDividerPointerEnd}
        onKeyDown={split.handleDividerKeyDown}
        onDoubleClick={split.handleDividerDoubleClick}
      />
    </div>
  );
}

afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("useDocSplitRatio", () => {
  it("严格按双侧 380px 像素最小宽计算动态边界，极窄容器锁定 50/50", () => {
    // 1280px 视口扣除侧栏与双轨后舞台约 884px -> 380 / 883 ≈ 0.4303
    const b1280 = getDocSplitBounds(884);
    expect(b1280.min).toBeCloseTo(380 / 883, 4);
    expect(b1280.max).toBeCloseTo(1 - 380 / 883, 4);
    expect(clampDocSplitRatio(0.2, 884)).toBeCloseTo(b1280.min, 4);
    expect(clampDocSplitRatio(0.9, 884)).toBeCloseTo(b1280.max, 4);

    // 761px 及以下容器只能锁 50/50
    expect(getDocSplitBounds(761)).toEqual({ min: 0.5, max: 0.5 });
    expect(clampDocSplitRatio(0.8, 760)).toBe(0.5);

    // 0px 兜底区间 [0.35, 0.65]
    expect(getDocSplitBounds(0)).toEqual({ min: 0.35, max: 0.65 });
  });

  it("拖拽期通过 rAF 写 --doc-split-ratio 且强制 380px 钳位，lostpointercapture 可安全退出拖拽态", () => {
    const rafCallbacks: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});

    render(<SplitHarness stageWidth={884} />);
    const stage = screen.getByTestId("stage");
    const divider = screen.getByTestId("divider");

    // 动态 ARIA 边界反映真实 884px 舞台（43%–57%）
    expect(divider).toHaveAttribute("aria-valuemin", "43");
    expect(divider).toHaveAttribute("aria-valuemax", "57");

    // 拖动至超出左 380px 极限（clientX = 120 -> 距左 20px），应被钳位在 43.04%
    fireEvent.pointerDown(divider, { button: 0, pointerId: 1, clientX: 542 });
    expect(divider).toHaveAttribute("data-dragging", "true");

    fireEvent.pointerMove(divider, { pointerId: 1, clientX: 120 });
    act(() => {
      rafCallbacks.splice(0).forEach((cb) => cb(16));
    });
    expect(Number(stage.style.getPropertyValue("--doc-split-ratio"))).toBeCloseTo(380 / 883, 3);

    // 触发 lostpointercapture 必须清理拖拽态并持久化最终比例
    fireEvent(divider, new Event("lostpointercapture", { bubbles: true }));
    expect(divider).toHaveAttribute("data-dragging", "false");
    expect(Number(localStorage.getItem(DOC_SPLIT_RATIO_STORAGE_KEY))).toBeCloseTo(380 / 883, 3);
    expect(divider).toHaveAttribute("aria-valuenow", "43");
  });

  it("从宽屏拖至 70% 后缩窗至 884px，首次按 ArrowLeft 立即生效且双击恢复 50%", () => {
    localStorage.setItem(DOC_SPLIT_RATIO_STORAGE_KEY, "0.7000");
    render(<SplitHarness stageWidth={884} />);
    const divider = screen.getByTestId("divider");

    // 渲染值被视觉边界钳位在 57%
    expect(divider).toHaveAttribute("aria-valuenow", "57");
    // 首按 ArrowLeft 基于已钳位值 57% 步进 -4% -> 53%（绝不死按）
    fireEvent.keyDown(divider, { key: "ArrowLeft" });
    expect(divider).toHaveAttribute("aria-valuenow", "53");

    fireEvent.doubleClick(divider);
    expect(divider).toHaveAttribute("aria-valuenow", "50");
  });
});
