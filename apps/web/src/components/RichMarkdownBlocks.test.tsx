import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MarkdownContent } from "./MarkdownContent";
import { CitationMarker } from "./CitationMarker";
import { projectMarkdownVisibleText } from "./markdown-projection";
import { clearMermaidSvgCacheForTests } from "./RichMarkdownBlocks";
import { exportMermaidPng, exportMermaidSvg, prepareMermaidSvgDataUrl } from "./viz/export-image";

const mermaidRender = vi.fn(async (id: string, source: string) => {
  if (source.includes("invalid-syntax")) throw new Error("parse");
  return {
    svg: `<svg id="${id}" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 180" onclick="evil()"><style>.node{fill:#fff}</style><style>@import url(https://evil.example/x.css)</style><script>evil()</script><foreignObject>bad</foreignObject><a href="https://evil.example"><text>unsafe link</text></a><text>${source.startsWith("sankey-beta") ? "clew_sankey_1" : "安全图形"}</text></svg>`,
  };
});
const mermaidInitialize = vi.fn();
const clipboardWriteText = vi.fn(async () => undefined);

function installClipboardSpy() {
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: clipboardWriteText },
  });
}

vi.mock("mermaid", () => ({
  default: { initialize: mermaidInitialize, render: mermaidRender },
}));

beforeEach(() => {
  mermaidRender.mockClear();
  mermaidInitialize.mockClear();
  clipboardWriteText.mockClear();
  clearMermaidSvgCacheForTests();
  delete document.documentElement.dataset.theme;
  installClipboardSpy();
});

describe("富 Markdown 块", () => {
  it("把正文显式软换行渲染为语义 br，不依赖保留结构性空白", () => {
    const { container } = render(<MarkdownContent text={"第一行\n第二行"} />);
    expect(container.querySelector("p > br")).not.toBeNull();
    expect(container.querySelector("p")).toHaveTextContent(/第一行\s+第二行/);
  });

  it("保留连续段落、紧凑与嵌套列表以及多级标题的原生结构", () => {
    const { container } = render(<MarkdownContent text={`## 主章节

第一段。

第二段。

- 并列一
- 并列二
  - 子项

### 子章节

1. 第一步
2. 第二步`} />);
    expect(screen.getByRole("heading", { level: 2, name: "主章节" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 3, name: "子章节" })).toBeInTheDocument();
    expect(container.querySelectorAll("p")).toHaveLength(2);
    expect(container.querySelectorAll("ul")).toHaveLength(2);
    expect(container.querySelector("ul ul")).not.toBeNull();
    expect(container.querySelectorAll("ol > li")).toHaveLength(2);
  });

  it("代码块显示语言、使用安全 AST 样式标记并提供键盘可聚焦复制反馈", async () => {
    const user = userEvent.setup();
    installClipboardSpy();
    const { container } = render(<MarkdownContent text={'```ts\nconst answer = "safe";\n```'} />);
    expect(screen.getByText("ts")).toBeInTheDocument();
    expect(container.querySelector(".syntax-token--keyword")).toHaveTextContent("const");
    const copy = screen.getByRole("button", { name: "复制代码" });
    copy.focus();
    await user.keyboard("{Enter}");
    expect(await screen.findByRole("button", { name: "已复制" })).toHaveFocus();
    expect(clipboardWriteText).toHaveBeenCalledWith('const answer = "safe";');
  });

  it("未知语言保持纯文本，不生成高亮节点", () => {
    const { container } = render(<MarkdownContent text={'```unknown\n<not-executed>\n```'} />);
    expect(container.querySelector(".syntax-token")).toBeNull();
    expect(container.querySelector("code")).toHaveTextContent("<not-executed>");
  });

  it("来源选区高亮跨代码空行并保留语法着色和复制原文", async () => {
    const source = '```python\nx = 1\n\nprint(x)\n```';
    const visible = projectMarkdownVisibleText(source).text;
    const user = userEvent.setup();
    installClipboardSpy();
    const { container } = render(<MarkdownContent text={source} highlights={[{ start: 0, end: visible.length, exact: visible }]} />);
    expect([...container.querySelectorAll('code [data-selection-mark]')].map(node => node.textContent).join('')).toBe('x = 1\n\nprint(x)');
    expect(container.querySelector('.syntax-token--number')).toHaveTextContent('1');
    await user.click(screen.getByRole('button', { name: '复制代码' }));
    expect(clipboardWriteText).toHaveBeenCalledWith('x = 1\n\nprint(x)');
  });

  it("宽表格保留语义并提供可聚焦横向滚动区和数字对齐", () => {
    const { container } = render(<MarkdownContent text={`| 项目 | 数量 | 很长的说明 |
| --- | ---: | --- |
| A | 12345 | 一段需要换行的长文本 |`} />);
    const region = screen.getByRole("region", { name: "可横向滚动的表格" });
    expect(region).toHaveAttribute("tabindex", "0");
    expect(region.querySelector("table")).not.toBeNull();
    expect(screen.getByRole("columnheader", { name: "数量" })).toBeInTheDocument();
    expect(container.querySelector("td.markdown-table__numeric")).toHaveTextContent("12345");
  });

  it.each([
    ["flowchart LR\nA-->B\nclick A callback", "点击指令"],
    ["flowchart LR\nA[<b>HTML</b>]", "HTML"],
    ['flowchart LR\nA[第一行<br onclick="alert(1)">第二行]', "带属性 br 标签"],
    [`flowchart LR\nA[${"x".repeat(20_100)}]`, "超长源码"],
  ])("Mermaid 拒绝恶意或超限源码并呈现紧凑折叠降级条：%s", async (source) => {
    const user = userEvent.setup();
    installClipboardSpy();
    const { container } = render(<MarkdownContent text={`\`\`\`mermaid\n${source}\n\`\`\``} />);
    await waitFor(() => expect(container.querySelector(".markdown-mermaid--fallback")).not.toBeNull());
    expect(mermaidRender).not.toHaveBeenCalled();
    // 默认收起源码，仅在 .markdown-mermaid__source-truth 中保真偏移
    expect(container.querySelector("pre")).toBeNull();
    expect(container.querySelector(".markdown-mermaid__source-truth")?.textContent).toBe(source);

    await user.click(screen.getByRole("button", { name: "查看源码" }));
    expect(container.querySelector("pre code")?.textContent).toBe(source);
    expect(container.querySelector(".markdown-mermaid__source-truth")).toBeNull();
    await user.click(screen.getByRole("button", { name: "复制 Mermaid 源码" }));
    expect(clipboardWriteText).toHaveBeenCalledWith(source);
  });

  it("Mermaid 无效语法降级为紧凑折叠条，点开后可查看与复制源码", async () => {
    const user = userEvent.setup();
    installClipboardSpy();
    const { container } = render(<MarkdownContent text={'```mermaid\ninvalid-syntax\n```'} />);
    expect(await screen.findByText("图表语法无效或渲染失败")).toBeInTheDocument();
    expect(container.querySelector(".markdown-mermaid--fallback")).not.toBeNull();
    expect(container.querySelector("pre")).toBeNull();
    expect(container.querySelector(".markdown-mermaid__source-truth")?.textContent).toBe("invalid-syntax");

    await user.click(screen.getByRole("button", { name: "查看源码" }));
    expect(container.querySelector("pre code")?.textContent).toBe("invalid-syntax");
    expect(container.querySelector(".markdown-mermaid__source-truth")).toBeNull();
    await user.click(screen.getByRole("button", { name: "复制 Mermaid 源码" }));
    expect(clipboardWriteText).toHaveBeenCalledWith("invalid-syntax");
  });

  it.each([
    ["flowchart", "flowchart LR\nA[第一行<br/>第二行]-->B[收尾<br>换行]"],
    ["sequenceDiagram", "sequenceDiagram\nAlice->>Bob: 第一行<br/>第二行"],
    ["stateDiagram-v2", "stateDiagram-v2\n[*] --> Running\nRunning: 运行中<br/>等待响应"],
  ])("Mermaid 放行无属性 <br/> 原样交给渲染器并在 htmlLabels:false 下零 foreignObject（%s）", async (_kind, source) => {
    const { container } = render(<MarkdownContent text={`\`\`\`mermaid\n${source}\n\`\`\``} />);
    await waitFor(() => expect(container.querySelector('svg[aria-label="Mermaid 图表"]')).not.toBeNull());
    expect(mermaidInitialize).toHaveBeenCalledWith(expect.objectContaining({ securityLevel: "strict", htmlLabels: false }));
    // 严禁把 <br/> 替换为字面 \n，必须原样传给 Mermaid 11
    expect(mermaidRender).toHaveBeenCalledWith(expect.stringMatching(/^clew-mermaid-/), source);
    expect(container.querySelector("foreignObject")).toBeNull();
  });

  it("流式未闭合围栏显示中性占位，闭合后（含单换行续写）立即可渲染", async () => {
    const user = userEvent.setup();
    const unclosedMarkdown = "```mermaid\nflowchart LR\nA-->B";
    const { container, rerender } = render(<MarkdownContent text={unclosedMarkdown} isStreaming />);
    expect(screen.getByText("正在绘制图表…")).toBeInTheDocument();
    expect(mermaidRender).not.toHaveBeenCalled();
    expect(container.querySelector("pre")).toBeNull();
    expect(container.querySelector(".markdown-mermaid__source-truth")?.textContent).toBe("flowchart LR\nA-->B");

    await user.click(screen.getByRole("button", { name: "查看源码" }));
    expect(container.querySelector("pre code")?.textContent).toBe("flowchart LR\nA-->B");
    expect(container.querySelector(".markdown-mermaid__source-truth")).toBeNull();

    // 围栏闭合后紧跟单换行续写正文，即便整条消息仍在 streaming 也应立即渲染
    const closedWithSingleNewlineFollowup = "```mermaid\nflowchart LR\nA-->B\n```\n紧跟在围栏后的说明文字";
    rerender(<MarkdownContent text={closedWithSingleNewlineFollowup} isStreaming />);
    await waitFor(() => expect(container.querySelector('svg[aria-label="Mermaid 图表"]')).not.toBeNull());
    expect(screen.queryByText("正在绘制图表…")).not.toBeInTheDocument();
    expect(screen.getByText("紧跟在围栏后的说明文字")).toBeInTheDocument();
  });

  it("围栏末尾附带引用角标时不会破坏 Mermaid 语言识别与渲染", async () => {
    const text = "```mermaid\nflowchart LR\nA-->B\n```";
    const start = text.indexOf("flowchart LR");
    const end = text.indexOf("A-->B") + "A-->B".length;
    const { container } = render(
      <MarkdownContent
        text={text}
        sources={[{
          id: "src-1",
          runId: "run-1",
          ordinal: 1,
          title: "架构说明",
          url: "https://example.com/arch",
          createdAt: "2026-09-05T00:00:00.000Z",
        }]}
        citations={[{
          id: "cit-1",
          messageId: "msg-1",
          runId: "run-1",
          sourceId: "src-1",
          blockOrdinal: 0,
          renderedStartOffset: start,
          renderedEndOffset: end,
          markerOffset: end,
          displayIndex: 1,
          createdAt: "2026-09-05T00:00:00.000Z",
        }]}
      />,
    );
    await waitFor(() => expect(container.querySelector('svg[aria-label="Mermaid 图表"]')).not.toBeNull());
    expect(container.querySelector('sup[data-citation-marker]')).not.toBeNull();
  });

  it("Mermaid 支持放大弹窗缩放、SVG 导出与 CSP 兼容 data: URL PNG 导出，且不改可见文本投影", async () => {
    const user = userEvent.setup();
    const source = "flowchart LR\nA-->B";
    const markdown = `前文\n\n\`\`\`mermaid\n${source}\n\`\`\`\n\n后文`;
    const beforeProjection = projectMarkdownVisibleText(markdown).text;

    const { container } = render(<MarkdownContent text={markdown} />);
    await waitFor(() => expect(container.querySelector('svg[aria-label="Mermaid 图表"]')).not.toBeNull());

    // 1. 放大查看弹窗支持真实矢量缩放与复位，且渲染在 Portal 中不污染正文可见投影
    await user.click(screen.getByRole("button", { name: "放大查看" }));
    const dialog = await screen.findByRole("dialog", { name: "图表预览" });
    expect(dialog.closest('[data-clew-modal-layer="true"]')).not.toBeNull();
    expect(within(dialog).getByText("Mermaid")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "适应画布" })).toBeInTheDocument();
    expect(within(dialog).getByText("100%")).toBeInTheDocument();
    const panZoomLayer = dialog.querySelector<HTMLElement>(".viz-modal__panzoom-content");
    expect(panZoomLayer).toHaveClass("viz-modal__panzoom-content--vector");
    expect(panZoomLayer?.style.getPropertyValue("--viz-natural-w")).toBe("320px");
    expect(panZoomLayer?.style.getPropertyValue("--viz-natural-h")).toBe("180px");
    expect(panZoomLayer?.style.getPropertyValue("--viz-scale")).toBe("1");
    expect(panZoomLayer?.style.transform).not.toContain("scale(");
    await user.click(within(dialog).getByRole("button", { name: "放大" }));
    expect(within(dialog).getByText("120%")).toBeInTheDocument();
    expect(panZoomLayer?.style.getPropertyValue("--viz-scale")).toBe("1.2");
    expect(panZoomLayer?.style.transform).not.toContain("scale(");
    await user.click(within(dialog).getByRole("button", { name: "复位缩放" }));
    expect(within(dialog).getByText("100%")).toBeInTheDocument();
    expect(projectMarkdownVisibleText(markdown).text).toBe(beforeProjection);
    await user.click(within(dialog).getByRole("button", { name: "关闭大图" }));
    expect(screen.queryByRole("dialog", { name: "图表预览" })).not.toBeInTheDocument();

    // 2. prepareMermaidSvgDataUrl 写入显式数值宽高并生成 data: URL（严禁 blob:）
    const svgHtml = container.querySelector(".markdown-mermaid__diagram")?.innerHTML ?? "";
    const prepared = prepareMermaidSvgDataUrl(svgHtml);
    expect(prepared).toBeDefined();
    expect(prepared!.width).toBe(320);
    expect(prepared!.height).toBe(180);
    expect(prepared!.dataUrl.startsWith("data:image/svg+xml;charset=utf-8,")).toBe(true);
    expect(prepared!.dataUrl.startsWith("blob:")).toBe(false);

    // 3. exportMermaidSvg & exportMermaidPng 全链路校验（Image.src 必须为 data: URL）
    const createdLinks: HTMLAnchorElement[] = [];
    const origCreateElement = document.createElement.bind(document);
    const createElementSpy = vi.spyOn(document, "createElement").mockImplementation(((tagName: string, options?: ElementCreationOptions) => {
      const el = origCreateElement(tagName, options);
      if (tagName.toLowerCase() === "a") {
        vi.spyOn(el as HTMLAnchorElement, "click").mockImplementation(() => {});
        createdLinks.push(el as HTMLAnchorElement);
      }
      if (tagName.toLowerCase() === "canvas") {
        const canvas = el as HTMLCanvasElement;
        vi.spyOn(canvas, "getContext").mockReturnValue({
          fillStyle: "",
          fillRect: vi.fn(),
          drawImage: vi.fn(),
        } as unknown as CanvasRenderingContext2D);
        canvas.toBlob = ((cb: BlobCallback) => cb(new Blob(["png"], { type: "image/png" }))) as HTMLCanvasElement["toBlob"];
      }
      return el;
    }) as typeof document.createElement);
    const seenImageSrcs: string[] = [];
    const OriginalImage = window.Image;
    class MockImage {
      decoding = "async";
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(value: string) {
        seenImageSrcs.push(value);
        queueMicrotask(() => this.onload?.());
      }
    }
    vi.stubGlobal("Image", MockImage);
    const createObjectUrlSpy = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:clew-download-mock");
    const revokeObjectUrlSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    try {
      expect(exportMermaidSvg(svgHtml, "demo.svg")).toBe(true);
      expect(createdLinks.at(-1)?.download).toBe("demo.svg");

      const pngOk = await exportMermaidPng(svgHtml, { filename: "demo.png", scale: 2, background: "#ffffff" });
      expect(pngOk).toBe(true);
      expect(seenImageSrcs).toHaveLength(1);
      expect(seenImageSrcs[0]!.startsWith("data:image/svg+xml;charset=utf-8,")).toBe(true);
      expect(seenImageSrcs[0]!.startsWith("blob:")).toBe(false);
      expect(createdLinks.at(-1)?.download).toBe("demo.png");
    } finally {
      vi.stubGlobal("Image", OriginalImage);
      createElementSpy.mockRestore();
      createObjectUrlSpy.mockRestore();
      revokeObjectUrlSpy.mockRestore();
    }
  });

  it("Mermaid 使用严格模式、净化 SVG，并支持查看与复制唯一源码", async () => {
    const user = userEvent.setup();
    installClipboardSpy();
    const source = "flowchart LR\nA-->B";
    const { container } = render(<MarkdownContent text={`\`\`\`mermaid\n${source}\n\`\`\``} />);
    await waitFor(() => expect(container.querySelector('svg[aria-label="Mermaid 图表"]')).not.toBeNull());
    expect(mermaidInitialize).toHaveBeenCalledWith(expect.objectContaining({ securityLevel: "strict", htmlLabels: false }));
    expect(container.querySelector("script, foreignObject, a, image")).toBeNull();
    expect(container.querySelector("svg")?.hasAttribute("onclick")).toBe(false);
    expect(container.querySelector("style")).toHaveTextContent(".node{fill:#fff}");
    expect(container.innerHTML).not.toContain("evil.example/x.css");

    await user.click(screen.getByRole("button", { name: "查看源码" }));
    expect(screen.getByRole("button", { name: "查看图表" })).toBeInTheDocument();
    expect(container.querySelector("pre code")?.textContent).toBe(source);
    await user.click(screen.getByRole("button", { name: "复制 Mermaid 源码" }));
    expect(clipboardWriteText).toHaveBeenCalledWith(source);
  });

  it("Mermaid 装饰不会改变 Markdown 可见文字的稳定投影", () => {
    const source = "flowchart LR\nA-->B";
    const text = `前文\n\n\`\`\`mermaid\n${source}\n\`\`\`\n\n后文`;
    const projection = projectMarkdownVisibleText(text).text;
    expect(projection.match(/flowchart LR/g)).toHaveLength(1);
    expect(projection).toContain("前文");
    expect(projection).toContain("后文");
  });

  it.each([
    ["类图", "classDiagram\nclass IVaccinable {\n<<interface>>\n+vaccinate() void\n}\nAnimal <|-- Dog", "classDiagram\nclass IVaccinable {\n<<interface>>\n+vaccinate() void\n}\nAnimal <|-- Dog"],
    ["桑基图", "sankey-beta\n\n流量来源,搜索引擎,40\n\n搜索引擎,注册,10", "sankey-beta\nclew_sankey_1,clew_sankey_2,40\nclew_sankey_2,clew_sankey_3,10"],
    ["XY 图", 'xychart-beta\nx-axis [1月, 2月, "第三,季度"]\nbar "注册用户" [25, 38, 52]\nline \'日活用户\' [8, 12, 20]', 'xychart-beta\nx-axis ["1月", "2月", "第三,季度"]\nbar [25, 38, 52]\nline [8, 12, 20]'],
  ])("Mermaid 兼容模型常见的%s源码", async (_name, source, renderedSource) => {
    const { container } = render(<MarkdownContent text={`\`\`\`mermaid\n${source}\n\`\`\``} />);
    await waitFor(() => expect(container.querySelector('svg[aria-label="Mermaid 图表"]')).not.toBeNull());
    expect(mermaidRender).toHaveBeenCalledWith(expect.stringMatching(/^clew-mermaid-/), renderedSource);
    if (_name === "桑基图") expect(container.querySelector('svg[aria-label="Mermaid 图表"]')).toHaveTextContent("流量来源");
  });

  it("Mermaid 根据当前主题生成配色并在主题切换后重新渲染", async () => {
    document.documentElement.dataset.theme = "dark";
    const { container } = render(<MarkdownContent text={'```mermaid\nflowchart LR\nA-->B\n```'} />);
    await waitFor(() => expect(container.querySelector('svg[aria-label="Mermaid 图表"]')).not.toBeNull());
    expect(mermaidInitialize).toHaveBeenLastCalledWith(expect.objectContaining({
      theme: "base",
      themeVariables: expect.objectContaining({ darkMode: true }),
    }));

    document.documentElement.dataset.theme = "light";
    await waitFor(() => expect(mermaidInitialize).toHaveBeenLastCalledWith(expect.objectContaining({
      themeVariables: expect.objectContaining({
        darkMode: false,
        fontSize: "14px",
        primaryColor: "#f7f9fa",
        primaryBorderColor: "#cdd4d8",
        gridColor: "#dce1e4",
      }),
    })));
  });

  it("Mermaid 净化后写入显式自然宽高并为节点卡片补齐温和圆角，不误伤标签底框", async () => {
    mermaidRender.mockImplementationOnce(async (id: string) => ({
      svg: `<svg id="${id}" xmlns="http://www.w3.org/2000/svg" width="100%" viewBox="0 0 460 220" style="max-width:460px"><g class="node"><rect class="basic label-container" x="0" y="0" width="120" height="44" rx="0" ry="0"/><g class="label"><rect class="background" style="stroke:none"/><text>节点</text></g></g><g class="cluster"><rect x="0" y="0" width="200" height="100"/></g></svg>`,
    }));
    const { container } = render(<MarkdownContent text={"```mermaid\nflowchart LR\nA[节点]-->B\n```"} />);
    await waitFor(() => expect(container.querySelector('svg[aria-label="Mermaid 图表"]')).not.toBeNull());
    const svg = container.querySelector('svg[aria-label="Mermaid 图表"]')!;
    expect(svg.getAttribute("width")).toBe("460");
    expect(svg.getAttribute("height")).toBe("220");
    expect(svg.hasAttribute("style")).toBe(false);
    const nodeCard = svg.querySelector(".node rect.basic");
    expect(nodeCard?.getAttribute("rx")).toBe("8");
    expect(nodeCard?.getAttribute("ry")).toBe("8");
    expect(svg.querySelector(".node rect.background")?.hasAttribute("rx")).toBe(false);
    expect(svg.querySelector(".cluster rect")?.getAttribute("rx")).toBe("10");
  });

  it("variant='insight' 紧凑模式自动隐藏内联导出按钮并保留放大弹窗入口", async () => {
    const { container } = render(<MarkdownContent text={'```mermaid\nflowchart LR\nA-->B\n```'} variant="insight" />);
    await waitFor(() => expect(container.querySelector('svg[aria-label="Mermaid 图表"]')).not.toBeNull());
    expect(container.querySelector(".markdown-mermaid--compact")).not.toBeNull();
    expect(screen.queryByRole("button", { name: "导出 SVG" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "导出 PNG" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "放大查看" })).toBeEnabled();
  });

  it("Mermaid 首次渲染缓存高度与 SVG 模板，同主题重挂零渲染同步命中，清缓存后保留 minHeight 占位，且同页重复源码与放大弹窗绝不共享 SVG DOM ID", async () => {
    const user = userEvent.setup();
    const uniqueSource = "flowchart LR\nCacheStart-->CacheEnd";
    const markdown = `\`\`\`mermaid\n${uniqueSource}\n\`\`\``;
    const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains("markdown-mermaid__diagram") && this.querySelector("svg")) {
        return {
          x: 0,
          y: 0,
          width: 480,
          height: 264.4,
          top: 0,
          right: 480,
          bottom: 264.4,
          left: 0,
          toJSON: () => ({}),
        } as DOMRect;
      }
      return {
        x: 0,
        y: 0,
        width: 0,
        height: 0,
        top: 0,
        right: 0,
        bottom: 0,
        left: 0,
        toJSON: () => ({}),
      } as DOMRect;
    });

    try {
      // 1. 首次渲染调用 mermaid.render()，并缓存测量高度（264px）与 SVG 模板
      const first = render(<MarkdownContent text={markdown} />);
      await waitFor(() => expect(first.container.querySelector('svg[aria-label="Mermaid 图表"]')).not.toBeNull());
      expect(mermaidRender).toHaveBeenCalledTimes(1);
      const firstId = first.container.querySelector('svg[aria-label="Mermaid 图表"]')?.getAttribute("id");
      expect(firstId).toMatch(/^clew-mermaid-/);
      expect(first.container.querySelector<HTMLElement>(".markdown-mermaid__diagram")?.style.minHeight).toBe("");
      first.unmount();

      // 2. 同源码同主题重挂：同步命中 SVG 模板缓存，不二次调用 mermaid.render() 且分配全新唯一 ID
      mermaidRender.mockClear();
      const cachedRemount = render(<MarkdownContent text={markdown} />);
      const cachedDiagram = cachedRemount.container.querySelector<HTMLElement>(".markdown-mermaid__diagram");
      const cachedSvg = cachedDiagram?.querySelector('svg[aria-label="Mermaid 图表"]');
      expect(cachedSvg).not.toBeNull();
      expect(cachedDiagram?.getAttribute("aria-busy")).toBe("false");
      expect(cachedDiagram?.style.minHeight).toBe("");
      const cachedId = cachedSvg?.getAttribute("id");
      expect(cachedId).toMatch(/^clew-mermaid-/);
      expect(cachedId).not.toBe(firstId);
      expect(mermaidRender).not.toHaveBeenCalled();
      cachedRemount.unmount();

      // 3. 清空 SVG 模板缓存（保留高度缓存）后重挂：异步返回前即命中高度缓存以 minHeight: 264px 占位，返回后清除
      clearMermaidSvgCacheForTests();
      let resolveRemount: ((value: { svg: string }) => void) | undefined;
      mermaidRender.mockImplementationOnce(
        (id: string) =>
          new Promise<{ svg: string }>((resolve) => {
            resolveRemount = (val) => resolve({ svg: val.svg.replace("__ID__", id) });
          }),
      );
      const second = render(<MarkdownContent text={markdown} />);
      const pendingDiagram = second.container.querySelector<HTMLElement>(".markdown-mermaid__diagram");
      expect(pendingDiagram).not.toBeNull();
      expect(pendingDiagram?.getAttribute("aria-busy")).toBe("true");
      expect(pendingDiagram?.style.minHeight).toBe("264px");

      await waitFor(() => expect(resolveRemount).toBeTypeOf("function"));
      expect(pendingDiagram?.style.minHeight).toBe("264px");

      resolveRemount!({ svg: '<svg id="__ID__" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 180"><text>重挂图形</text></svg>' });
      await waitFor(() => expect(second.container.querySelector('svg[aria-label="Mermaid 图表"]')).not.toBeNull());
      expect(second.container.querySelector<HTMLElement>(".markdown-mermaid__diagram")?.style.minHeight).toBe("");
      second.unmount();

      // 4. 同页两份相同 Mermaid 源码与放大弹窗绝不共享 SVG DOM ID
      const duplicated = render(<MarkdownContent text={`${markdown}\n\n${markdown}`} />);
      await waitFor(() => expect(duplicated.container.querySelectorAll('svg[aria-label="Mermaid 图表"]')).toHaveLength(2));
      const svgs = Array.from(duplicated.container.querySelectorAll('svg[aria-label="Mermaid 图表"]'));
      const ids = svgs.map((svg) => svg.getAttribute("id"));
      expect(ids[0]).toMatch(/^clew-mermaid-/);
      expect(ids[1]).toMatch(/^clew-mermaid-/);
      expect(ids[0]).not.toBe(ids[1]);

      await user.click(screen.getAllByRole("button", { name: "放大查看" })[0]!);
      const dialog = await screen.findByRole("dialog", { name: "图表预览" });
      const modalSvgId = dialog.querySelector('svg[aria-label="Mermaid 图表"]')?.getAttribute("id");
      expect(modalSvgId).toMatch(/^clew-mermaid-/);
      expect(modalSvgId).not.toBe(ids[0]);
      expect(modalSvgId).not.toBe(ids[1]);
    } finally {
      rectSpy.mockRestore();
    }
  });

  it("Mermaid 同主题复用 initialize 状态并在 IntersectionObserver 进入视口范围前延迟渲染（模板缓存命中时直接呈现）", async () => {
    const callbacks: Array<{ cb: IntersectionObserverCallback; options?: IntersectionObserverInit }> = [];
    const OriginalIO = window.IntersectionObserver;
    class MockIntersectionObserver implements IntersectionObserver {
      readonly root = null;
      readonly rootMargin: string;
      readonly thresholds = [0];
      constructor(cb: IntersectionObserverCallback, options?: IntersectionObserverInit) {
        this.rootMargin = options?.rootMargin ?? "";
        callbacks.push({ cb, options });
      }
      observe() {}
      unobserve() {}
      disconnect() {}
      takeRecords(): IntersectionObserverEntry[] { return []; }
    }
    vi.stubGlobal("IntersectionObserver", MockIntersectionObserver);

    try {
      const firstMd = "```mermaid\nflowchart LR\nLazyA-->LazyB\n```";
      const secondMd = "```mermaid\nflowchart LR\nLazyC-->LazyD\n```";
      const first = render(<MarkdownContent text={firstMd} />);
      expect(callbacks).toHaveLength(1);
      expect(callbacks[0]?.options?.rootMargin).toBe("600px 0px");
      expect(mermaidRender).not.toHaveBeenCalled();

      callbacks[0]!.cb(
        [{ isIntersecting: true } as IntersectionObserverEntry],
        {} as IntersectionObserver,
      );
      await waitFor(() => expect(first.container.querySelector('svg[aria-label="Mermaid 图表"]')).not.toBeNull());
      expect(mermaidInitialize).toHaveBeenCalledTimes(1);
      expect(mermaidRender).toHaveBeenCalledTimes(1);
      first.unmount();

      // 缓存命中的同一源码即使在 IntersectionObserver 存在且尚未触发时也应直接同步呈现
      const cached = render(<MarkdownContent text={firstMd} />);
      expect(cached.container.querySelector('svg[aria-label="Mermaid 图表"]')).not.toBeNull();
      expect(callbacks).toHaveLength(1);
      cached.unmount();

      // 同主题第二张新图进入视口后不重复调用 mermaid.initialize
      const second = render(<MarkdownContent text={secondMd} />);
      expect(callbacks).toHaveLength(2);
      callbacks[1]!.cb(
        [{ isIntersecting: true } as IntersectionObserverEntry],
        {} as IntersectionObserver,
      );
      await waitFor(() => expect(second.container.querySelector('svg[aria-label="Mermaid 图表"]')).not.toBeNull());
      expect(mermaidInitialize).toHaveBeenCalledTimes(1);
      expect(mermaidRender).toHaveBeenCalledTimes(2);
    } finally {
      vi.stubGlobal("IntersectionObserver", OriginalIO);
    }
  });

  it("支持 Go / Rust / Java / C / C++ / C# / Dockerfile / TOML 及常见别名代码高亮且不抛异常", async () => {
    const user = userEvent.setup();
    const cases: Array<{ fence: string; code: string; expectedLang: string; expectedToken: string }> = [
      { fence: "go", code: "package main\nfunc main() { return }", expectedLang: "go", expectedToken: "package" },
      { fence: "rust", code: "pub fn run() -> i32 { let x = 42; x }", expectedLang: "rust", expectedToken: "fn" },
      { fence: "java", code: "public class App { int v = 7; }", expectedLang: "java", expectedToken: "public" },
      { fence: "c", code: "#include <stdio.h>\nint main() { return 0; }", expectedLang: "c", expectedToken: "int" },
      { fence: "c++", code: "namespace demo { constexpr int N = 3; }", expectedLang: "c++", expectedToken: "namespace" },
      { fence: "c#", code: "public record Item(string Name);", expectedLang: "c#", expectedToken: "record" },
      { fence: "dockerfile", code: "FROM node:24-alpine\nRUN npm ci", expectedLang: "dockerfile", expectedToken: "FROM" },
      { fence: "toml", code: "# config\nenabled = true\nport = 8080", expectedLang: "toml", expectedToken: "true" },
    ];
    for (const item of cases) {
      installClipboardSpy();
      const { container, unmount } = render(<MarkdownContent text={`\`\`\`${item.fence}\n${item.code}\n\`\`\``} />);
      const wrapper = container.querySelector(".markdown-code-block");
      expect(wrapper).toHaveAttribute("data-language", item.expectedLang);
      const tokens = Array.from(container.querySelectorAll(".syntax-token")).map((el) => el.textContent);
      expect(tokens).toContain(item.expectedToken);
      await user.click(screen.getByRole("button", { name: "复制代码" }));
      expect(clipboardWriteText).toHaveBeenCalledWith(item.code);
      unmount();
    }
  });

  it("Mermaid 拒绝 YAML frontmatter 注入 themeCSS/securityLevel，且 CitationMarker 移出时绝不误调 window.close 并拦截 javascript: 链接", async () => {
    const injectedSource = "---\nconfig:\n  securityLevel: loose\n  themeCSS: 'body{background:url(//evil.example/x)}'\n---\nflowchart LR\nA-->B";
    const { container, unmount } = render(<MarkdownContent text={`\`\`\`mermaid\n${injectedSource}\n\`\`\``} />);
    await waitFor(() => {
      expect(container.querySelector('svg[aria-label="Mermaid 图表"]')).toBeNull();
    });
    expect(container.textContent).toContain("图表包含不允许的");
    unmount();

    const closeSpy = vi.spyOn(window, "close").mockImplementation(() => {});
    try {
      const citation = {
        id: "cit-1",
        runId: "run-1",
        sourceId: "src-1",
        messageId: "msg-1",
        blockOrdinal: 0,
        markerOffset: 4,
        createdAt: "2026-12-07T00:00:00.000Z",
      };
      const rendered = render(
        <CitationMarker
          index={1}
          citation={citation}
          source={{
            id: "src-1",
            runId: "run-1",
            ordinal: 1,
            title: "安全来源",
            url: "https://example.com/article",
            snippet: "摘要",
            createdAt: "2026-12-07T00:00:00.000Z",
          }}
        />,
      );
      const link = rendered.getByRole("link", { name: /打开来源 1/ });
      fireEvent.mouseEnter(link);
      fireEvent.mouseLeave(link);
      expect(closeSpy).not.toHaveBeenCalled();
      rendered.unmount();

      // javascript: URL MUST be neutralized to local anchor, never rendered as href="javascript:..."
      const unsafeRendered = render(
        <CitationMarker
          index={2}
          citation={{ ...citation, id: "cit-2", sourceId: "src-2" }}
          source={{
            id: "src-2",
            runId: "run-1",
            ordinal: 2,
            title: "恶意协议",
            url: "javascript:alert(1)",
            snippet: "恶意链接",
            createdAt: "2026-12-07T00:00:00.000Z",
          }}
        />,
      );
      const unsafeLink = unsafeRendered.getByRole("link", { name: /查看来源 2/ });
      expect(unsafeLink.getAttribute("href")).toBe("#grounding-source-src-2");
      unsafeRendered.unmount();
    } finally {
      closeSpy.mockRestore();
    }
  });
});
