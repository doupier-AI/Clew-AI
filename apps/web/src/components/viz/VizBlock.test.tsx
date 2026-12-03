import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MarkdownContent } from "../MarkdownContent";
import { projectMarkdownVisibleText } from "../markdown-projection";
import { parseVizDsl } from "./dsl-parser";
import { evaluateSpace2DScene, exportSpace2DPng } from "./Space2DCanvas";
import { resetViz3DHostForTests } from "./space3d-host";
import type { VizSpace2DScene } from "./types";

const clipboardWriteText = vi.fn(async () => undefined);

function installClipboardSpy() {
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: clipboardWriteText },
  });
}

function createMockCanvas2DContext(): CanvasRenderingContext2D {
  return {
    save: vi.fn(),
    restore: vi.fn(),
    setTransform: vi.fn(),
    fillRect: vi.fn(),
    strokeRect: vi.fn(),
    beginPath: vi.fn(),
    closePath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    arc: vi.fn(),
    rect: vi.fn(),
    clip: vi.fn(),
    stroke: vi.fn(),
    fill: vi.fn(),
    setLineDash: vi.fn(),
    strokeText: vi.fn(),
    fillText: vi.fn(),
    measureText: vi.fn(() => ({ width: 40 })),
  } as unknown as CanvasRenderingContext2D;
}

function collectNonDecoratedText(root: Element): string {
  const walk = (node: Node): string => {
    if (node.nodeType === Node.TEXT_NODE) return node.nodeValue ?? "";
    if (node.nodeType !== Node.ELEMENT_NODE) return "";
    const el = node as Element;
    if (el.matches("[data-markdown-decoration]")) return "";
    let out = "";
    for (const child of el.childNodes) out += walk(child);
    return out;
  };
  return walk(root);
}

const SAMPLE_CONVOLUTION_2D = `<Space2D title="卷积的几何过程" xDomain={[-4, 6]} yDomain={[-3.5, 4.5]} xLabel="τ/t" yLabel="value" grid>
  <Param name="shift" label="额外平移 shift" min={-2.5} max={2.5} value={0} />
  <Let name="ts" value="shift - 1.5 + mod(t * 0.75, 5.5)" />
  <Function y="2.7 + exp(-x^2)" color="1" label="f(τ)" />
  <Area y="exp(-x^2) * exp(-(x - ts)^2)" y0={0} color="2" opacity={0.28} label="乘积 f(τ)g(t-τ)" />
  <Repeat count={20} var="i">
    <Let name="xi" value="-4 + i * 0.5" />
    <Segment from={[xi, 0]} to={[xi, exp(-xi^2) * exp(-(xi - ts)^2)]} color="2" layer="乘积 f(τ)g(t-τ)" />
  </Repeat>
  <Point x={ts} y="-2.7 + sqrt(pi / 2) * exp(-(ts^2) / 2)" color="4" label="当前 t 处的卷积值" />
</Space2D>`;

const SAMPLE_STEPS_2D = `<Space2D title="分步几何演示" xDomain={[-3, 3]} yDomain={[-3, 3]} aspect="equal" grid>
  <Param name="r" label="半径 r" min={-1} max={3} value={1} step={0.5} />
  <Step title="第一步：基准圆" description="展示单位圆轨迹">
    <Curve x="r*cos(u)" y="r*sin(u)" domain={[0, 2*pi]} color="1" label="基准圆" />
  </Step>
  <Step title="第二步：方向向量" description="叠加切向量与标点">
    <Vector from={[0, 0]} to={[r, 0]} color="2" label="径向向量" />
    <Point x={r} y={0} color="accent" label="端点" />
  </Step>
</Space2D>`;

const SAMPLE_3D_PLACEHOLDER = `<Space3D title="黑洞嵌入曲面" xDomain={[-6, 6]} yDomain={[-6, 6]} zDomain={[0, 6]}>
  <Param name="rs" label="史瓦西半径" min={1} max={3} value={2} />
  <Surface x="u*cos(v)" y="u*sin(v)" z="2*sqrt(2*(u-rs))" uDomain={[rs, 6]} vDomain={[0, 2*pi]} color="1" label="Flamm 抛物面" />
</Space3D>`;

let getContextSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  clipboardWriteText.mockClear();
  installClipboardSpy();
  getContextSpy = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
    (() => createMockCanvas2DContext()) as unknown as typeof HTMLCanvasElement.prototype.getContext,
  );
});

afterEach(() => {
  getContextSpy.mockRestore();
  resetViz3DHostForTests();
});

describe("VizBlock 渲染、零 CLS 锁高、交互与降级契约", () => {
  it("流式未闭合围栏呈现锁高骨架占位，闭合后立即切换渲染且不改可见文本投影", async () => {
    const user = userEvent.setup();
    const unclosedMarkdown = '```viz\n<Space2D title="流式图">\n  <Function y="sin(x)" />';
    const { container, rerender } = render(<MarkdownContent text={unclosedMarkdown} isStreaming />);

    expect(screen.getByText("正在绘制可视化…")).toBeInTheDocument();
    // 首帧即存在锁高舞台 .clew-viz-card__stage
    expect(container.querySelector(".clew-viz-card__stage")).not.toBeNull();
    expect(container.querySelector("pre")).toBeNull();
    expect(container.querySelector(".markdown-viz__source-truth")?.textContent).toBe(
      '<Space2D title="流式图">\n  <Function y="sin(x)" />',
    );

    // 切换查看源码与 source-truth 严格互斥
    await user.click(screen.getByRole("button", { name: "查看源码" }));
    expect(container.querySelector("pre.clew-viz-card__source-view code")?.textContent).toBe(
      '<Space2D title="流式图">\n  <Function y="sin(x)" />',
    );
    expect(container.querySelector(".markdown-viz__source-truth")).toBeNull();

    // 围栏闭合后即便整条消息仍在 streaming 也立即可渲染
    const closedMarkdown = '```viz\n<Space2D title="流式图">\n  <Function y="sin(x)" />\n</Space2D>\n```\n续写说明';
    rerender(<MarkdownContent text={closedMarkdown} isStreaming />);
    expect(screen.queryByText("正在绘制可视化…")).not.toBeInTheDocument();
    expect(screen.getByRole("img", { name: "2D 数学可视化：流式图" })).toBeInTheDocument();
    expect(screen.getByText("续写说明")).toBeInTheDocument();
  });

  it("语法/预算失败呈现一行紧凑可折叠降级条，source-truth 与展开源码严格互斥且不改可见文本投影", async () => {
    const user = userEvent.setup();
    installClipboardSpy();
    const invalidSource = "<script>alert(1)</script>";
    const singleBlock = `\`\`\`viz\n${invalidSource}\n\`\`\``;
    const expectedSingleVisible = projectMarkdownVisibleText(singleBlock).text.trimEnd();
    const markdown = `前文\n\n${singleBlock}\n\n后文`;
    const beforeProjection = projectMarkdownVisibleText(markdown).text;

    const { container } = render(<MarkdownContent text={markdown} />);
    const fallback = container.querySelector(".markdown-viz--fallback");
    expect(fallback).not.toBeNull();
    expect(fallback?.getAttribute("data-expanded")).toBe("false");
    expect(container.querySelector("pre")).toBeNull();
    expect(container.querySelector(".markdown-viz__source-truth")?.textContent).toBe(invalidSource);
    const collapsedNonDecorated = collectNonDecoratedText(container.firstElementChild!);
    expect(collapsedNonDecorated).toBe(`前文\n${expectedSingleVisible}\n后文`);

    await user.click(screen.getByRole("button", { name: "查看源码" }));
    expect(fallback?.getAttribute("data-expanded")).toBe("true");
    expect(container.querySelector("pre code")?.textContent).toBe(invalidSource);
    expect(container.querySelector(".markdown-viz__source-truth")).toBeNull();
    expect(collectNonDecoratedText(container.firstElementChild!)).toBe(collapsedNonDecorated);
    expect(projectMarkdownVisibleText(markdown).text).toBe(beforeProjection);

    await user.click(screen.getByRole("button", { name: "复制 viz 源码" }));
    expect(clipboardWriteText).toHaveBeenCalledWith(invalidSource);
  });

  it("支持滑块、步骤切换、图层开关、查看源码与弹窗展开，且全链路不改变可见文本投影偏移", async () => {
    const user = userEvent.setup();
    const singleBlock = `\`\`\`viz\n${SAMPLE_STEPS_2D}\n\`\`\``;
    const markdown = `前文\n\n${singleBlock}\n\n后文`;
    const expectedProjection = projectMarkdownVisibleText(markdown).text;

    const { container } = render(<MarkdownContent text={markdown} />);
    expect(screen.getByRole("img", { name: "2D 数学可视化：分步几何演示" })).toBeInTheDocument();
    expect(container.querySelector(".clew-viz-card__stage")).not.toBeNull();
    expect(container.querySelector(".markdown-viz__source-truth")?.textContent).toBe(SAMPLE_STEPS_2D);
    const initialNonDecorated = collectNonDecoratedText(container.firstElementChild!);
    expect(initialNonDecorated).toBe(`前文\n${SAMPLE_STEPS_2D}\n后文`);
    expect(expectedProjection.match(/分步几何演示/g)).toHaveLength(1);

    // 步骤切换
    const step2Btn = screen.getByRole("button", { name: "第二步：方向向量" });
    expect(step2Btn).toHaveAttribute("aria-pressed", "false");
    await user.click(step2Btn);
    expect(step2Btn).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText("叠加切向量与标点")).toBeInTheDocument();

    // 参数滑块拖拽与重置
    const slider = screen.getByRole("slider", { name: "半径 r" }) as HTMLInputElement;
    expect(slider.value).toBe("1");
    fireEvent.change(slider, { target: { value: "2.5" } });
    expect(slider.value).toBe("2.5");
    const resetBtn = screen.getByRole("button", { name: "重置" });
    expect(resetBtn).toBeEnabled();
    await user.click(resetBtn);
    expect(slider.value).toBe("1");

    // 图层显隐切换
    const layerBtn = screen.getByRole("button", { name: "隐藏图层 基准圆" });
    await user.click(layerBtn);
    expect(screen.getByRole("button", { name: "显示图层 基准圆" })).toHaveAttribute("aria-pressed", "false");

    // 放大弹窗展开（带模态隔离标记、参数与图层侧栏，不改正文可见文本）
    await user.click(screen.getByRole("button", { name: "放大查看" }));
    const dialog = await screen.findByRole("dialog", { name: "分步几何演示" });
    expect(dialog.closest('[data-clew-modal-layer="true"]')).not.toBeNull();
    expect(within(dialog).getByText("参数")).toBeInTheDocument();
    expect(within(dialog).getByText("图层")).toBeInTheDocument();
    expect(collectNonDecoratedText(container.firstElementChild!)).toBe(initialNonDecorated);
    await user.click(within(dialog).getByRole("button", { name: "关闭大图" }));
    expect(screen.queryByRole("dialog", { name: "分步几何演示" })).not.toBeInTheDocument();

    // 切换源码视图时与 source-truth 严格互斥且不改非装饰可见文本
    await user.click(screen.getByRole("button", { name: "查看源码" }));
    expect(container.querySelector(".markdown-viz__source-truth")).toBeNull();
    expect(container.querySelector("pre.clew-viz-card__source-view code")?.textContent).toBe(SAMPLE_STEPS_2D);
    expect(collectNonDecoratedText(container.firstElementChild!)).toBe(initialNonDecorated);
    expect(projectMarkdownVisibleText(markdown).text).toBe(expectedProjection);
  });

  it("含 t 的卷积动画在离屏时暂停 rAF 且不塌陷舞台，prefers-reduced-motion 默认停在 t=0，支持 2× PNG 导出", async () => {
    let observerCallback: IntersectionObserverCallback | undefined;
    const OriginalIO = window.IntersectionObserver;
    class MockIntersectionObserver implements IntersectionObserver {
      readonly root = null;
      readonly rootMargin = "";
      readonly thresholds = [0.01];
      constructor(cb: IntersectionObserverCallback) {
        observerCallback = cb;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
      takeRecords(): IntersectionObserverEntry[] { return []; }
    }
    vi.stubGlobal("IntersectionObserver", MockIntersectionObserver);
    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(42);
    const cafSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});

    try {
      const { container, unmount } = render(<MarkdownContent text={`\`\`\`viz\n${SAMPLE_CONVOLUTION_2D}\n\`\`\``} />);
      const figure = container.querySelector<HTMLElement>(".clew-viz-card");
      const stage = container.querySelector<HTMLElement>(".clew-viz-card__stage");
      expect(figure?.dataset.vizInViewport).toBe("true");
      expect(stage).not.toBeNull();
      expect(rafSpy).toHaveBeenCalled();

      // 模拟滑出视口：停止 rAF 但绝不隐藏或塌陷 .clew-viz-card__stage
      observerCallback?.(
        [{ isIntersecting: false } as IntersectionObserverEntry],
        {} as IntersectionObserver,
      );
      await waitFor(() => expect(figure?.dataset.vizInViewport).toBe("false"));
      expect(cafSpy).toHaveBeenCalledWith(42);
      expect(stage).toBeVisible();
      expect(stage?.hasAttribute("hidden")).toBe(false);
      unmount();

      // prefers-reduced-motion: reduce 下默认停在 t = 0 且不自动启动 rAF
      rafSpy.mockClear();
      const origMatchMedia = window.matchMedia;
      window.matchMedia = vi.fn().mockImplementation((query: string) => ({
        matches: query.includes("prefers-reduced-motion"),
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })) as unknown as typeof window.matchMedia;
      try {
        render(<MarkdownContent text={`\`\`\`viz\n${SAMPLE_CONVOLUTION_2D}\n\`\`\``} />);
        expect(rafSpy).not.toHaveBeenCalled();
        expect(screen.getByText("0.0s")).toBeInTheDocument();
        expect(screen.getAllByRole("button", { name: "播放动画" }).length).toBeGreaterThan(0);
      } finally {
        window.matchMedia = origMatchMedia;
      }
    } finally {
      vi.stubGlobal("IntersectionObserver", OriginalIO);
      rafSpy.mockRestore();
      cafSpy.mockRestore();
    }

    // 验证 2× PNG 导出链路
    const parsed = parseVizDsl(SAMPLE_CONVOLUTION_2D);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok || parsed.scene.kind !== "space2d") return;

    const createdLinks: HTMLAnchorElement[] = [];
    const createdCanvases: HTMLCanvasElement[] = [];
    const origCreate = document.createElement.bind(document);
    const createSpy = vi.spyOn(document, "createElement").mockImplementation(((tag: string, opts?: ElementCreationOptions) => {
      const el = origCreate(tag, opts);
      if (tag.toLowerCase() === "a") {
        vi.spyOn(el as HTMLAnchorElement, "click").mockImplementation(() => {});
        createdLinks.push(el as HTMLAnchorElement);
      }
      if (tag.toLowerCase() === "canvas") {
        const c = el as HTMLCanvasElement;
        createdCanvases.push(c);
        c.toBlob = ((cb: BlobCallback) => cb(new Blob(["png"], { type: "image/png" }))) as HTMLCanvasElement["toBlob"];
      }
      return el;
    }) as typeof document.createElement);
    const createUrlSpy = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:viz-png-mock");
    const revokeUrlSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});

    try {
      const ok = await exportSpace2DPng(
        parsed.scene,
        { time: 1.2, params: { shift: 0 }, activeStep: 0, hiddenLayers: new Set() },
        { filename: "conv.png", width: 640, height: 360, scale: 2 },
      );
      expect(ok).toBe(true);
      expect(createdCanvases.at(-1)?.width).toBe(1280);
      expect(createdCanvases.at(-1)?.height).toBe(720);
      expect(createdLinks.at(-1)?.download).toBe("conv.png");
    } finally {
      createSpy.mockRestore();
      createUrlSpy.mockRestore();
      revokeUrlSpy.mockRestore();
    }
  });

  it("全部几何体产出 0 有效点时经绝对定位覆盖层报错（0px CLS），参数恢复有效后自动清除", () => {
    const dsl = `<Space2D title="奇点测试" xDomain={[-2, 2]} yDomain={[-2, 2]}>
      <Param name="a" label="半径平方 a" min={-2} max={4} value={-1} step={1} />
      <Function y="sqrt(a - x^2)" color="1" />
    </Space2D>`;

    const { container } = render(<MarkdownContent text={`\`\`\`viz\n${dsl}\n\`\`\``} />);
    const overlay = container.querySelector(".clew-viz-card__error-overlay");
    expect(overlay).not.toBeNull();
    expect(screen.getByRole("alert")).toHaveTextContent("未产出任何有效图形点");

    // 拖动参数到有效域后错误覆盖层自动消失
    const slider = screen.getByRole("slider", { name: "半径平方 a" });
    fireEvent.change(slider, { target: { value: "2" } });
    expect(container.querySelector(".clew-viz-card__error-overlay")).toBeNull();
  });

  it("2D 求值器正确处理 1/x 奇点断线与 4,000 总采样预算硬锁", () => {
    const singularityDsl = `<Space2D xDomain={[-2, 2]} yDomain={[-4, 4]}>
      <Function y="1 / x" samples={200} />
    </Space2D>`;
    const parsedSing = parseVizDsl(singularityDsl);
    expect(parsedSing.ok).toBe(true);
    if (parsedSing.ok && parsedSing.scene.kind === "space2d") {
      const evaluated = evaluateSpace2DScene(parsedSing.scene, {
        time: 0,
        params: {},
        activeStep: 0,
        hiddenLayers: new Set(),
      });
      expect(evaluated.ok).toBe(true);
      if (evaluated.ok) {
        // 1/x 在 x=0 两侧应拆成至少两段独立折线，不画竖直穿屏线
        expect(evaluated.data.polylines[0]!.runs.length).toBeGreaterThanOrEqual(2);
      }
    }

    const manyCurvesDsl = `<Space2D xDomain={[-2, 2]} yDomain={[-2, 2]}>
      <Repeat count={25} var="i">
        <Function y="sin(x + i * 0.2)" samples={360} />
      </Repeat>
    </Space2D>`;
    const parsedMany = parseVizDsl(manyCurvesDsl);
    expect(parsedMany.ok).toBe(true);
    if (parsedMany.ok && parsedMany.scene.kind === "space2d") {
      const evaluated = evaluateSpace2DScene(parsedMany.scene as VizSpace2DScene, {
        time: 0,
        params: {},
        activeStep: 0,
        hiddenLayers: new Set(),
      });
      expect(evaluated.ok).toBe(true);
      if (evaluated.ok) {
        expect(evaluated.data.totalSamples).toBeLessThanOrEqual(4_000);
        expect(evaluated.data.polylines).toHaveLength(25);
      }
    }
  });

  it("variant='insight' 紧凑模式精简内联按钮，围栏末尾附带引用角标不破坏 viz 渲染，且 <Space3D> 接入暗场内联与大弹窗", async () => {
    const user = userEvent.setup();
    const { container: compactContainer } = render(
      <MarkdownContent text={`\`\`\`viz\n${SAMPLE_STEPS_2D}\n\`\`\``} variant="insight" />,
    );
    expect(compactContainer.querySelector(".clew-viz-card--compact")).not.toBeNull();
    expect(within(compactContainer).queryByRole("button", { name: "导出 PNG" })).not.toBeInTheDocument();
    expect(within(compactContainer).getByRole("button", { name: "放大查看" })).toBeEnabled();

    // 围栏末尾附带引用角标
    const vizText = '```viz\n<Space2D title="带引用图"><Function y="x^2" /></Space2D>\n```';
    const start = vizText.indexOf("<Space2D");
    const end = vizText.indexOf("</Space2D>") + "</Space2D>".length;
    const { container: citedContainer } = render(
      <MarkdownContent
        text={vizText}
        sources={[{
          id: "src-viz-1",
          runId: "run-1",
          ordinal: 1,
          title: "数学教材",
          url: "https://example.com/math",
          createdAt: "2026-09-05T00:00:00.000Z",
        }]}
        citations={[{
          id: "cit-viz-1",
          messageId: "msg-1",
          runId: "run-1",
          sourceId: "src-viz-1",
          blockOrdinal: 0,
          renderedStartOffset: start,
          renderedEndOffset: end,
          markerOffset: end,
          displayIndex: 1,
          createdAt: "2026-09-05T00:00:00.000Z",
        }]}
      />,
    );
    expect(within(citedContainer).getByRole("img", { name: "2D 数学可视化：带引用图" })).toBeInTheDocument();
    expect(citedContainer.querySelector("sup[data-citation-marker]")).not.toBeNull();

    // V3 阶段 <Space3D> 正式接入暗场内联与大弹窗（无占位符、不劫持滚轮、锁高零 CLS、不改可见文本投影）
    const threeMarkdown = `前文\n\n\`\`\`viz\n${SAMPLE_3D_PLACEHOLDER}\n\`\`\`\n\n后文`;
    const expectedThreeProjection = projectMarkdownVisibleText(threeMarkdown).text;
    const { container: threeContainer } = render(<MarkdownContent text={threeMarkdown} />);
    const card = threeContainer.querySelector(".clew-viz-card--3d");
    expect(card).not.toBeNull();
    expect(card?.classList.contains("surface-dark")).toBe(true);
    expect(threeContainer.querySelector(".clew-viz-card__stage")).not.toBeNull();
    expect(within(threeContainer).queryByTestId("viz-space3d-placeholder")).not.toBeInTheDocument();
    expect(await within(threeContainer).findByTestId("viz-space3d-inline")).toBeInTheDocument();
    const canvas3D = within(threeContainer).getByRole("img", { name: "3D 数学可视化：黑洞嵌入曲面" });
    const wheelEv = new WheelEvent("wheel", { deltaY: 100, cancelable: true, bubbles: true });
    canvas3D.dispatchEvent(wheelEv);
    expect(wheelEv.defaultPrevented).toBe(false);
    expect(collectNonDecoratedText(threeContainer.firstElementChild!)).toBe(`前文\n${SAMPLE_3D_PLACEHOLDER}\n后文`);

    // 静态 3D 默认带旋转暂停切换按钮，展开大弹窗带 .surface-dark、参数与图层抽屉
    const rotateToggle = within(threeContainer).getByRole("button", { name: "暂停旋转" });
    await user.click(rotateToggle);
    expect(within(threeContainer).getByRole("button", { name: "自动旋转" })).toBeInTheDocument();

    await user.click(within(threeContainer).getByRole("button", { name: "放大查看" }));
    const modal3D = await screen.findByRole("dialog", { name: "黑洞嵌入曲面" });
    expect(modal3D.classList.contains("surface-dark")).toBe(true);
    expect(await within(modal3D).findByTestId("viz-space3d-modal")).toBeInTheDocument();
    expect(within(modal3D).getByText("参数")).toBeInTheDocument();
    expect(within(modal3D).getByText("图层")).toBeInTheDocument();
    expect(within(modal3D).getByRole("button", { name: "隐藏图层 Flamm 抛物面" })).toBeInTheDocument();
    expect(projectMarkdownVisibleText(threeMarkdown).text).toBe(expectedThreeProjection);

    await user.click(within(modal3D).getByRole("button", { name: "关闭大图" }));
    expect(screen.queryByRole("dialog", { name: "黑洞嵌入曲面" })).not.toBeInTheDocument();
  });
});
