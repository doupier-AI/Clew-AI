import * as markdownProjectionPkg from "@clew/markdown-projection";
import { render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MarkdownContent } from "./MarkdownContent";
import * as markdownProjection from "./markdown-projection";
import {
  projectMarkdownReact,
  projectMarkdownVisibleText,
  projectMarkdownVisibleTextFromProjection,
} from "./markdown-projection";

const mermaidRender = vi.fn(async (id: string) => ({
  svg: `<svg id="${id}" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 180"><text>安全图形</text></svg>`,
}));

vi.mock("mermaid", () => ({
  default: { initialize: vi.fn(), render: mermaidRender },
}));

function mockCanvas2D(): ReturnType<typeof vi.spyOn> {
  const ctx = {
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
  return vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
    (() => ctx) as unknown as typeof HTMLCanvasElement.prototype.getContext,
  );
}

let activeCanvasSpy: ReturnType<typeof vi.spyOn> | undefined;

afterEach(() => {
  activeCanvasSpy?.mockRestore();
  activeCanvasSpy = undefined;
  mermaidRender.mockClear();
});

describe("MarkdownContent formula and safety rendering", () => {
  it("解释位置与来源高亮重叠时保留完整原文、格式和两种定位标识", () => {
    const { container } = render(<MarkdownContent text="开头**原文内容**结尾"
      highlights={[{ start: 2, end: 6, exact: "原文内容" }]}
      explanationHighlights={[
        { start: 2, end: 5, exact: "原文内", explanationKey: "first", explanationStatus: "解释生成中" },
        { start: 3, end: 6, exact: "文内容", explanationKey: "second", explanationStatus: "解释已完成" },
      ]} />);
    expect(container.querySelector(".markdown-content")?.textContent).toBe("开头原文内容结尾");
    expect(container.querySelector("strong")?.textContent).toBe("原文内容");
    expect(container.querySelector("[data-selection-mark]")).not.toBeNull();
    expect(container.querySelector("[data-explanation-key=first]")).toHaveTextContent("原文内");
    expect(container.querySelector("[data-explanation-key=second]")).toHaveTextContent("容");
  });
  it("wraps a complete alias range across inline formatting in one selectable passive entrance", () => {
    const source = "😀\n**沃伦·巴菲特**（*Warren Buffett*）关注经营。";
    const text = "**沃伦·巴菲特**（*Warren Buffett*）";
    const startOffset = source.indexOf(text);
    const { container, rerender } = render(<MarkdownContent text={source} termMarkerMode="passive" terms={[{
      text, blockOrdinal: 0, startOffset, endOffset: startOffset + text.length, category: "entity",
    }]} />);
    const markers = container.querySelectorAll<HTMLElement>("[data-term-marker]");
    expect(markers).toHaveLength(1);
    expect(markers[0]?.textContent).toBe("沃伦·巴菲特（Warren Buffett）");
    expect(markers[0]?.querySelector("strong")?.textContent).toBe("沃伦·巴菲特");
    expect(markers[0]?.querySelector("em")?.textContent).toBe("Warren Buffett");
    expect(markers[0]).toHaveAttribute("data-term-text", text);
    const range = document.createRange(); range.selectNodeContents(markers[0]!);
    expect(range.toString()).toBe("沃伦·巴菲特（Warren Buffett）");
    expect(container.querySelector(".markdown-content")?.textContent).toBe(projectMarkdownVisibleText(source).text);
    rerender(<MarkdownContent text={source} termMarkerMode="passive" terms={[{
      text, blockOrdinal: 0, startOffset, endOffset: startOffset + text.length, category: "entity",
    }]} highlights={[{ start: 3, end: 9, exact: "沃伦·巴菲特" }]} />);
    expect(container.querySelectorAll("[data-term-marker]")).toHaveLength(1);
  });
  it("renders combined aliases in a table and later paragraph using the same stable visible offsets", () => {
    const source = "| 人物 | 观点 |\n| --- | --- |\n| **沃伦·巴菲特**（*Warren Buffett*） | 长期经营 |\n\n自然语言处理（NLP）值得研究。";
    const names = ["**沃伦·巴菲特**（*Warren Buffett*）", "自然语言处理（NLP）"];
    const { container } = render(<MarkdownContent text={source} termMarkerMode="passive" terms={names.map((text, index) => ({
      text, blockOrdinal: index, startOffset: source.indexOf(text), endOffset: source.indexOf(text) + text.length, category: "entity",
    }))} />);
    expect(Array.from(container.querySelectorAll("[data-term-marker]"), (element) => element.textContent)).toEqual(["沃伦·巴菲特（Warren Buffett）", "自然语言处理（NLP）"]);
    expect(container.querySelector("td [data-term-marker]")).not.toBeNull();
    expect(container.querySelectorAll("tr")).toHaveLength(2);
  });
  it.each(["interactive", "passive"] as const)("renders formatted heading aliases in %s mode without changing heading anchors or copied text", (mode) => {
    const text = "**沃伦·巴菲特**（*Warren Buffett*）";
    const source = `## ${text}\n\n[回到人物](#人物)`;
    const startOffset = source.indexOf(text);
    const { container } = render(<MarkdownContent text={source} termMarkerMode={mode}
      headingAnchors={new Map([[0, "answer-person"]])} headingLinks={new Map([["人物", "answer-person"]])}
      terms={[{ text, blockOrdinal: 0, startOffset, endOffset: startOffset + text.length, category: "entity" }]} />);
    const heading = screen.getByRole("heading", { level: 2 });
    const marker = heading.querySelector<HTMLElement>("[data-term-marker]")!;
    expect(heading).toHaveAttribute("id", "answer-person");
    expect(container.querySelectorAll("[data-term-marker]")).toHaveLength(1);
    expect(marker).toHaveAttribute("data-term-start-offset", String(startOffset));
    expect(marker.querySelector("strong")).toHaveTextContent("沃伦·巴菲特");
    expect(marker.querySelector("em")).toHaveTextContent("Warren Buffett");
    expect(marker.tagName).toBe(mode === "passive" ? "SPAN" : "BUTTON");
    marker.focus();
    expect(marker).toHaveFocus();
    expect(screen.getByRole("link", { name: "回到人物" })).toHaveAttribute("href", "#answer-person");
    const range = document.createRange(); range.selectNodeContents(heading);
    expect(range.toString()).toBe("沃伦·巴菲特（Warren Buffett）");
    expect(container.querySelector(".markdown-content")?.textContent).toBe(projectMarkdownVisibleText(source).text);
  });
  it("renders accessible inline and block formulas while preserving tables and code", () => {
    const { container } = render(<MarkdownContent text={[
      "行内公式 $E = mc^2$。",
      "",
      "$$",
      "\\int_0^1 x^2 \\, dx",
      "$$",
      "",
      "| 列 | 值 |",
      "| --- | --- |",
      "| 代码 | `const x = 1` |",
    ].join("\n")} />);

    expect(container.querySelectorAll(".katex")).toHaveLength(2);
    expect(container.querySelectorAll("math")).toHaveLength(2);
    expect(container.querySelectorAll('.katex-html[aria-hidden="true"]')).toHaveLength(2);
    expect(container.querySelector(".katex-display")).not.toBeNull();
    expect(container.querySelector("table")).not.toBeNull();
    expect(screen.getByText("const x = 1")).toBeInTheDocument();
  });

  it("keeps the rendered answer text on the shared projection for mixed Markdown", () => {
    const source = [
      "## 结论",
      "",
      "第一行  ",
      "第二行含 $E = mc^2$。",
      "",
      "- 列表",
      "",
      "| 列 | 值 |",
      "| --- | --- |",
      "| A | `code` |",
    ].join("\n");
    const { container } = render(<MarkdownContent text={source} />);

    expect(container.querySelector(".markdown-content")?.textContent).toBe(projectMarkdownVisibleText(source).text);
    expect(container.querySelector("h2")?.textContent).toBe("结论");
    expect(container.querySelector("table")).not.toBeNull();
    expect(container.querySelector("code")?.textContent).toBe("code");
    expect(container.querySelector(".katex")).not.toBeNull();
  });

  it("renders the Planck constant answer with LaTeX parentheses and brackets", () => {
    const source = String.raw`普朗克常量，符号 \(h\)，数值为

\[
h \approx 6.62607015\times10^{-34}\ \text{J·s}
\]

## 关键身份：\(h\) 还是 \(\hbar\)

- \(\hbar=\dfrac{h}{2\pi}\)：约化普朗克常量。
- 光子能量：\(E=h\nu\)。`;
    const term = "约化普朗克常量";
    const startOffset = source.indexOf(term);
    const { container } = render(<MarkdownContent text={source} termMarkerMode="passive" terms={[{
      text: term, blockOrdinal: 3, startOffset, endOffset: startOffset + term.length, category: "entity",
    }]} />);

    expect(container.querySelectorAll(".katex")).toHaveLength(6);
    expect(container.querySelectorAll("math")).toHaveLength(6);
    expect(container.querySelectorAll(".katex-display")).toHaveLength(1);
    expect(container.querySelectorAll("h2 .katex")).toHaveLength(2);
    expect(container.querySelectorAll("li .katex")).toHaveLength(2);
    expect(container.querySelector(".math-source-fallback")).toBeNull();
    expect(container.querySelector("[data-term-marker]")?.textContent).toBe(term);
    expect(container.querySelector(".markdown-content")?.textContent).toBe(projectMarkdownVisibleText(source).text);
  });

  it("keeps a whole insight marker around rendered Celsius math with its original source attributes", () => {
    const source = String.raw`如果有 \(+0.50\,℃\) 的固定偏差，重复测量不会消除它。`;
    const { container } = render(<MarkdownContent text={source} terms={[{
      text: source, blockOrdinal: 0, startOffset: 0, endOffset: source.length, category: "concept",
    }]} termMarkerMode="passive" />);
    const marker = container.querySelector("[data-term-marker]");
    expect(marker).toHaveAttribute("data-term-text", source);
    expect(marker).toHaveAttribute("data-term-start-offset", "0");
    expect(marker).toHaveAttribute("data-term-end-offset", String(source.length));
    expect(marker?.querySelector("math")).not.toBeNull();
    expect(marker?.querySelector("annotation")?.textContent).toBe(String.raw`+0.50\,℃`);
    expect(marker?.textContent).toBe(projectMarkdownVisibleText(source).text);
  });

  it("renders paper superscript footnote Unicode symbols without math-source-fallback", () => {
    const source = String.raw`Alice$^{\text{∗}}$, Bob$^{\text{†}}$, Carol$^{\text{‡}}$, Dave$^{\text{§}}$, Eve$^{\text{¶}}$ and $x^{∗} + y^{†} + z^{‡}$.`;
    const { container } = render(<MarkdownContent text={source} />);

    expect(container.querySelectorAll(".katex")).toHaveLength(6);
    expect(container.querySelectorAll("math")).toHaveLength(6);
    expect(container.querySelector(".math-source-fallback")).toBeNull();
    expect(container.querySelector(".markdown-content")?.textContent).toBe(projectMarkdownVisibleText(source).text);
  });

  it("typesets Unicode units and punctuation while preserving source annotations and nearby markers", () => {
    const source = String.raw`**标准差** \(s=0.02\,℃\)，\[T_{\mathrm{真}}=20\ \text{℃}。\] 标准差`;
    const startOffset = source.lastIndexOf("标准差");
    const { container } = render(<MarkdownContent text={source} terms={[{
      text: "标准差", blockOrdinal: 0, startOffset, endOffset: startOffset + 3, category: "concept",
    }]} termMarkerMode="passive" />);
    expect(container.querySelectorAll("math")).toHaveLength(2);
    expect(Array.from(container.querySelectorAll("annotation"), node => node.textContent)).toEqual([
      String.raw`s=0.02\,℃`, String.raw`T_{\mathrm{真}}=20\ \text{℃}。`,
    ]);
    expect(Array.from(container.querySelectorAll(".katex-html"), node => node.textContent).join("")).toContain("C");
    expect(container.querySelector(".math-source-fallback")).toBeNull();
    const marker = container.querySelector("[data-term-marker]");
    expect(marker).toHaveTextContent("标准差");
    expect(marker).toHaveAttribute("data-term-start-offset", String(startOffset));
    expect(container.querySelector(".markdown-content")?.textContent).toBe(projectMarkdownVisibleText(source).text);
  });

  it("keeps malformed formula source visible and copyable", () => {
    const source = "\\frac{1}{";
    const { container } = render(<MarkdownContent text={`$$\n${source}\n$$`} />);

    const fallback = container.querySelector(".math-source-fallback");
    expect(fallback).not.toBeNull();
    expect(fallback).toHaveTextContent(source);
  });

  it("maps a repeated weak marker from its source range instead of guessing the first visible match", () => {
    const source = "**REST** 与 REST";
    const secondStart = source.lastIndexOf("REST");
    const { container } = render(<MarkdownContent text={source} terms={[{
      text: "REST",
      blockOrdinal: 0,
      startOffset: secondStart,
      endOffset: secondStart + 4,
      category: "abbreviation",
    }]} />);

    expect(container.querySelector("strong [data-term-marker]")).toBeNull();
    expect(container.querySelectorAll("[data-term-marker]")).toHaveLength(1);
  });

  it("renders selectable formal weak markers with explicit activation semantics", () => {
    const { container } = render(<MarkdownContent text="REST API" termMarkerMode="passive" terms={[{
      text: "REST",
      blockOrdinal: 0,
      startOffset: 0,
      endOffset: 4,
      category: "abbreviation",
    }]} />);

    const marker = container.querySelector<HTMLElement>("[data-term-marker]");
    expect(marker?.tagName).toBe("SPAN");
    expect(marker).toHaveAttribute("tabindex", "0");
    expect(marker).not.toHaveAttribute("title");
    expect(marker).toHaveAttribute("role", "button");
    expect(marker).toHaveAttribute("aria-haspopup", "dialog");
    expect(marker).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByRole("button", { name: "解释术语 REST" })).toBe(marker);
    expect(container.querySelector(".markdown-content")?.textContent).toBe("REST API");
  });

  it("inserts sidecar citations by stable range across repeated text, code, and tables without changing copied text", () => {
    const source = [
      "重复结论与重复结论。",
      "",
      "代码：`const cited = true`",
      "",
      "| 结论 | 依据 |",
      "| --- | --- |",
      "| 稳定 | 可复核 |",
    ].join("\n");
    const repeatedStart = source.lastIndexOf("重复结论");
    const codeStart = source.indexOf("const cited = true");
    const tableStart = source.lastIndexOf("稳定");
    const sources = [
      { id: "source-1", runId: "run", ordinal: 1, title: "重复文字来源", url: "https://example.test/repeated", createdAt: "2026-08-31T00:00:00.000Z" },
      { id: "source-2", runId: "run", ordinal: 2, title: "代码来源", url: "https://example.test/code", createdAt: "2026-08-31T00:00:00.000Z" },
      { id: "source-3", runId: "run", ordinal: 3, title: "表格来源", url: "https://example.test/table", createdAt: "2026-08-31T00:00:00.000Z" },
    ];
    const citations = [
      { id: "citation-1", messageId: "message", runId: "run", sourceId: "source-1", blockOrdinal: 0, markerOffset: 0, renderedStartOffset: repeatedStart, renderedEndOffset: repeatedStart + 4, createdAt: "2026-08-31T00:00:00.000Z" },
      { id: "citation-2", messageId: "message", runId: "run", sourceId: "source-2", blockOrdinal: 1, markerOffset: 0, renderedStartOffset: codeStart, renderedEndOffset: codeStart + "const cited = true".length, createdAt: "2026-08-31T00:00:00.000Z" },
      { id: "citation-3", messageId: "message", runId: "run", sourceId: "source-3", blockOrdinal: 2, markerOffset: 0, renderedStartOffset: tableStart, renderedEndOffset: tableStart + 2, createdAt: "2026-08-31T00:00:00.000Z" },
    ];
    const { container } = render(<MarkdownContent text={source} sources={sources} citations={citations} />);

    const repeated = screen.getByLabelText("打开来源 1：重复文字来源");
    const code = screen.getByText("const cited = true", { selector: "code" });
    const codeCitation = screen.getByLabelText("打开来源 2：代码来源");
    const tableCitation = screen.getByLabelText("打开来源 3：表格来源");
    expect(repeated.closest("strong")).toBeNull();
    expect(codeCitation.previousElementSibling).toBe(code);
    expect(tableCitation.closest("td")).not.toBeNull();
    expect(container.querySelector(".markdown-content")?.textContent).toBe(projectMarkdownVisibleText(source).text);
  });

  it("keeps a citation at the end of its cited list item instead of trailing after the list", () => {
    const source = [
      "- **总参数量**：2.4 万亿（2.4T）参数，采用 MoE（混合专家）架构。",
      "- **上下文窗口**：支持 100 万 token。",
    ].join("\n");
    const firstClaimEnd = source.indexOf("\n");
    const sources = [{
      id: "source-1",
      runId: "run",
      ordinal: 1,
      title: "模型参数来源",
      url: "https://example.test/model",
      createdAt: "2026-09-05T00:00:00.000Z",
    }];
    const citations = [{
      id: "citation-1",
      messageId: "message",
      runId: "run",
      sourceId: "source-1",
      blockOrdinal: 0,
      markerOffset: firstClaimEnd,
      renderedStartOffset: source.indexOf("2.4 万亿"),
      renderedEndOffset: firstClaimEnd,
      createdAt: "2026-09-05T00:00:00.000Z",
    }];
    const { container } = render(<MarkdownContent text={source} sources={sources} citations={citations} />);

    const marker = screen.getByLabelText("打开来源 1：模型参数来源");
    const listItems = container.querySelectorAll("li");
    expect(listItems).toHaveLength(2);
    expect(marker.closest("li")).toBe(listItems[0]);
    expect(marker.parentElement).toBe(listItems[0]);
    expect(container.querySelector(".markdown-content")?.lastElementChild).toBe(container.querySelector("ul"));
    expect(container.querySelector(".markdown-content")?.textContent).toBe(projectMarkdownVisibleText(source).text);
  });

  it("renders local material citations as verified internal links beside web citations", () => {
    const text = "本地结论与网页结论。";
    const sources = [{
      id: "web-source", runId: "web-run", ordinal: 1, title: "网页来源", url: "https://example.test/web", createdAt: "2026-09-12T00:00:00.000Z",
    }];
    const citations = [{
      id: "web-citation", messageId: "message", runId: "web-run", sourceId: "web-source", blockOrdinal: 0, markerOffset: 0,
      renderedStartOffset: text.indexOf("网页"), renderedEndOffset: text.indexOf("网页") + 2, createdAt: "2026-09-12T00:00:00.000Z",
    }];
    const localCitations = [{
      id: "local-citation", taskId: "task-1", generationAttempt: 2, messageId: "message", bodyVersionId: "body:message:current",
      startOffset: 0, endOffset: 4, contentSnapshotId: "snapshot-1", materialTitle: "访谈记录.md", chunkId: "chunk-1",
      blockId: "block-1", blockOrdinal: 0, sourceStartOffset: 0, sourceEndOffset: 2,
      sourceAnchor: { kind: "markdown" as const, startLine: 1, endLine: 1, blockType: "paragraph" as const },
      renderedStartOffset: 0, renderedEndOffset: 4,
    }];

    render(<MarkdownContent text={text} sources={sources} citations={citations} localCitations={localCitations} localCitationSessionId="session-1" />);

    expect(screen.getByLabelText("打开来源 1：网页来源")).toHaveAttribute("href", "https://example.test/web");
    const local = screen.getByLabelText("打开本地材料 1：访谈记录.md");
    expect(local).toHaveAttribute("href", "/nodes/session-1?previewSnapshot=snapshot-1&materialTask=task-1&materialAttempt=2&materialCitation=local-citation");
    expect(local).not.toHaveAttribute("target");
    expect(local).toHaveAttribute("data-citation-kind", "local-material");
  });

  it("does not execute HTML or create script, SVG, data-image, remote-image, or formula links", () => {
    delete (globalThis as { __markdownExecuted?: boolean }).__markdownExecuted;
    const { container } = render(<MarkdownContent text={[
      "<script>globalThis.__markdownExecuted=true</script>",
      "<svg><script>globalThis.__markdownExecuted=true</script></svg>",
      "![data image](data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSkgLz4=)",
      "![remote image](https://example.com/tracker.png)",
      "$\\href{javascript:alert(1)}{危险链接}$",
    ].join("\n\n")} />);

    expect((globalThis as { __markdownExecuted?: boolean }).__markdownExecuted).toBeUndefined();
    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("svg")).toBeNull();
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("a")).toBeNull();
    expect(screen.getByText("[图片：data image]")).toBeInTheDocument();
    expect(screen.getByText("[图片：remote image]")).toBeInTheDocument();
  });

  it("renders a very long plain-text document without dropping content", () => {
    const source = `开头${"很长的正文".repeat(20_000)}结尾`;
    const { container } = render(<MarkdownContent text={source} />);
    expect(container.textContent?.startsWith("开头")).toBe(true);
    expect(container.textContent?.endsWith("结尾")).toBe(true);
    expect(container.textContent?.length).toBe(source.length);
  });

  it("creates scoped heading ids and rewrites local anchor links to the same message", () => {
    const { container } = render(<MarkdownContent
      anchorScope="message:42"
      text={"[跳到安装](#安装步骤)\n\n## 安装步骤\n\n正文"}
    />);

    expect(screen.getByRole("link", { name: "跳到安装" })).toHaveAttribute("href", "#message-42-安装步骤");
    expect(screen.getByRole("heading", { level: 2, name: "安装步骤" })).toHaveAttribute("id", "message-42-安装步骤");
    expect(container.querySelector("#message-42-安装步骤")).not.toBeNull();
  });

  it("maps weak markers inside GFM table cells to exact DOM cells without left-shift or drop", () => {
    const source = [
      "| 数据类型 | 说明 |",
      "| --- | --- |",
      "| **列表** | 有序可变序列 |",
      "| 字典 | 键值对映射 |",
    ].join("\n");
    const listStart = source.indexOf("列表");
    const dictStart = source.indexOf("字典");
    const { container } = render(
      <MarkdownContent
        text={source}
        termMarkerMode="passive"
        terms={[
          {
            text: "列表",
            blockOrdinal: 0,
            startOffset: listStart,
            endOffset: listStart + 2,
            category: "concept",
            explanationStatus: "completed",
          },
          {
            text: "字典",
            blockOrdinal: 0,
            startOffset: dictStart,
            endOffset: dictStart + 2,
            category: "concept",
          },
        ]}
      />,
    );

    const markers = Array.from(container.querySelectorAll<HTMLElement>("[data-term-marker]"));
    expect(markers).toHaveLength(2);
    expect(markers[0]!.textContent).toBe("列表");
    expect(markers[0]!.closest("td")?.textContent).toBe("列表");
    expect(markers[0]!.className).toContain("term-marker--explained");
    expect(markers[1]!.textContent).toBe("字典");
    expect(markers[1]!.closest("td")?.textContent).toBe("字典");
    expect(container.querySelectorAll("mark.explanation-mark")).toHaveLength(0);
  });

  it("memoizes projectMarkdownReactFromProjection when text, components, and headingAnchors are unchanged", () => {
    const spy = vi.spyOn(markdownProjection, "projectMarkdownReactFromProjection");
    try {
      const headingAnchors = new Map<number, string>([[0, "heading-1"]]);
      const { rerender } = render(
        <MarkdownContent text={"## 标题\n\n正文段落 $E=mc^2$。"} headingAnchors={headingAnchors} className="v1" />,
      );
      expect(spy).toHaveBeenCalledTimes(1);

      rerender(
        <MarkdownContent text={"## 标题\n\n正文段落 $E=mc^2$。"} headingAnchors={headingAnchors} className="v2" />,
      );
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });

  it("toggling isStreaming or variant keeps components.pre stable without remounting or re-projecting", () => {
    const spy = vi.spyOn(markdownProjection, "projectMarkdownReactFromProjection");
    try {
      const source = "```ts\nconst answer = 42;\n```";
      const { container, rerender } = render(
        <MarkdownContent text={source} isStreaming variant="message" />,
      );
      expect(spy).toHaveBeenCalledTimes(1);
      const codeBlockBefore = container.querySelector(".markdown-code-block");
      expect(codeBlockBefore).not.toBeNull();

      rerender(<MarkdownContent text={source} isStreaming={false} variant="message" />);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(container.querySelector(".markdown-code-block")).toBe(codeBlockBefore);

      rerender(<MarkdownContent text={source} isStreaming={false} variant="insight" />);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(container.querySelector(".markdown-code-block")).toBe(codeBlockBefore);
    } finally {
      spy.mockRestore();
    }
  });

  it("parses projectMarkdownDocument once across text, highlights, terms, and citations and preserves visible text parity", () => {
    const samples = [
      "普通段落\n第二行 **加粗** *斜体* [链接](https://example.test/x)。",
      "| 列一 | 列二 |\n| --- | ---: |\n| **列表** | `123` |\n| 字典 | $E=mc^2$ |",
      "正文引用[^1]与公式 $\\alpha + \\beta$。\n\n[^1]: 脚注内容",
      "<div>\n\n## 标题\n\n```ts\nconst x = 1;\n```\n\n<script>alert(1)</script>\n\n</div>",
    ];
    for (const sample of samples) {
      const doc = markdownProjectionPkg.projectMarkdownDocument(sample);
      expect(projectMarkdownVisibleTextFromProjection(doc).text).toBe(projectMarkdownReact(sample).visible.text);
    }

    const source = [
      "## 结论",
      "",
      "**核心概念**在表格中也成立：",
      "",
      "| 项 | 说明 |",
      "| --- | --- |",
      "| A | 关键结论 |",
    ].join("\n");
    const term = "核心概念";
    const termStart = source.indexOf(term);
    const citedStart = source.indexOf("关键结论");
    const visible = projectMarkdownVisibleText(source).text;
    const highlightStart = visible.indexOf("核心概念");

    const docSpy = vi.spyOn(markdownProjectionPkg, "projectMarkdownDocument");
    const visibleFromProjectionSpy = vi.spyOn(markdownProjection, "projectMarkdownVisibleTextFromProjection");
    const reactFromProjectionSpy = vi.spyOn(markdownProjection, "projectMarkdownReactFromProjection");
    try {
      const { container, rerender } = render(
        <MarkdownContent
          text={source}
          highlights={[{ start: highlightStart, end: highlightStart + term.length, exact: term }]}
          terms={[{ text: term, blockOrdinal: 1, startOffset: termStart, endOffset: termStart + term.length, category: "concept" }]}
          sources={[{ id: "src-1", runId: "run-1", ordinal: 1, title: "来源", url: "https://example.test/1", createdAt: "2026-09-01T00:00:00.000Z" }]}
          citations={[{ id: "cit-1", messageId: "msg-1", runId: "run-1", sourceId: "src-1", blockOrdinal: 2, markerOffset: 0, renderedStartOffset: citedStart, renderedEndOffset: citedStart + 4, createdAt: "2026-09-01T00:00:00.000Z" }]}
        />,
      );
      expect(docSpy).toHaveBeenCalledTimes(1);
      expect(visibleFromProjectionSpy).toHaveBeenCalledTimes(1);
      expect(reactFromProjectionSpy).toHaveBeenCalledTimes(1);
      expect(container.querySelector(".markdown-content")?.textContent).toBe(visible);

      rerender(
        <MarkdownContent
          text={source}
          className="updated"
          highlights={[]}
          terms={[{ text: term, blockOrdinal: 1, startOffset: termStart, endOffset: termStart + term.length, category: "concept" }]}
          sources={[{ id: "src-1", runId: "run-1", ordinal: 1, title: "来源", url: "https://example.test/1", createdAt: "2026-09-01T00:00:00.000Z" }]}
          citations={[{ id: "cit-1", messageId: "msg-1", runId: "run-1", sourceId: "src-1", blockOrdinal: 2, markerOffset: 0, renderedStartOffset: citedStart, renderedEndOffset: citedStart + 4, createdAt: "2026-09-01T00:00:00.000Z" }]}
        />,
      );
      expect(docSpy).toHaveBeenCalledTimes(1);
    } finally {
      docSpy.mockRestore();
      visibleFromProjectionSpy.mockRestore();
      reactFromProjectionSpy.mockRestore();
    }
  });

  it("renders owned documentImages with optional width/height attributes while preserving maxWidth: 100% and height: auto", () => {
    const documentImages = new Map([
      ["clew-resource/fig-1", { url: "/resources/fig-1", width: 640, height: 360 }],
      ["clew-resource/fig-legacy", { url: "/resources/fig-legacy" }],
    ]);
    const { container } = render(
      <MarkdownContent
        text={"![图一](clew-resource/fig-1)\n\n![旧图](clew-resource/fig-legacy)\n\n![外链](https://evil.invalid/a.png)"}
        documentImages={documentImages}
      />,
    );
    const images = Array.from(container.querySelectorAll("img"));
    expect(images).toHaveLength(2);

    expect(images[0]).toHaveAttribute("src", "/resources/fig-1");
    expect(images[0]).toHaveAttribute("alt", "图一");
    expect(images[0]).toHaveAttribute("width", "640");
    expect(images[0]).toHaveAttribute("height", "360");
    expect(images[0]!.style.maxWidth).toBe("100%");
    expect(images[0]!.style.height).toBe("auto");
    expect(images[0]!.style.width).toBe("");

    expect(images[1]).toHaveAttribute("src", "/resources/fig-legacy");
    expect(images[1]).toHaveAttribute("alt", "旧图");
    expect(images[1]).not.toHaveAttribute("width");
    expect(images[1]).not.toHaveAttribute("height");
    expect(screen.getByText("[图片：外链]")).toBeInTheDocument();
  });

  it("renders wrapped <div> ```viz scenes with step and param controls without fallback or empty paragraphs", () => {
    activeCanvasSpy = mockCanvas2D();
    const source = [
      "<div style='margin: 12px 0;'>",
      "```viz",
      `<Space2D title="卷积的滑动加权" xDomain={[-2, 4]} yDomain={[-1, 3]} grid>`,
      `  <Param name="shift" label="平移 shift" min={-1} max={2} value={0} step={0.5} />`,
      `  <Step title="1. 基准函数" description="展示 f(x)">`,
      `    <Function y="exp(-x^2)" color="1" label="f(x)" />`,
      `  </Step>`,
      `  <Step title="2. 平移卷积" description="展示重叠">`,
      `    <Function y="exp(-(x-shift)^2)" color="2" label="g(x-shift)" />`,
      `  </Step>`,
      `</Space2D>`,
      "```",
      "</div>",
    ].join("\n");
    const { container } = render(<MarkdownContent text={source} />);

    const card = container.querySelector('.clew-viz-card[data-viz-kind="space2d"]');
    expect(card).not.toBeNull();
    expect(container.querySelector(".markdown-viz--fallback")).toBeNull();
    expect(container.querySelector('[style*="margin: 12px 0"]')).toBeNull();
    expect(container.querySelector(".markdown-content > p")).toBeNull();
    expect(Array.from(container.querySelectorAll("p")).filter((node) => (node.textContent ?? "").trim() === "")).toHaveLength(0);
    expect(screen.getByRole("slider", { name: /平移 shift/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "1. 基准函数" })).toBeInTheDocument();
  });

  it("renders a streaming skeleton card when a wrapped ```viz fence is still unclosed", () => {
    activeCanvasSpy = mockCanvas2D();
    const source = [
      "<div style='margin: 12px 0;'>",
      "```viz",
      `<Space2D title="streaming">`,
    ].join("\n");
    const { container } = render(<MarkdownContent text={source} isStreaming />);

    expect(container.querySelector(".markdown-viz--streaming")).not.toBeNull();
    expect(screen.getByText("正在绘制可视化…")).toBeInTheDocument();
  });

  it("unwraps <div>/<center>/<details> around mermaid, tables, block math, and hr without stealing titleAnchorId", async () => {
    const source = [
      "<details><summary>",
      "```mermaid",
      "flowchart LR",
      "A-->B",
      "```",
      "</summary></details>",
      "",
      "<center>",
      "| 列一 | 列二 |",
      "| --- | --- |",
      "| 甲 | 乙 |",
      "</center>",
      "",
      "<div>",
      "$$",
      "E = mc^2",
      "$$",
      "</div>",
      "",
      "<div>",
      "---",
      "",
      "## 真正标题",
      "</div>",
    ].join("\n");
    const { container } = render(<MarkdownContent text={source} titleAnchorId="card-title" />);

    await waitFor(() => expect(container.querySelector(".markdown-mermaid__diagram svg")).not.toBeNull());
    expect(container.querySelectorAll("tr")).toHaveLength(2);
    expect(container.querySelector(".katex-display")).not.toBeNull();
    expect(container.querySelector("hr")).not.toBeNull();
    const title = container.querySelector("#card-title.slice-card__title");
    expect(title?.tagName).toBe("H2");
    expect(title?.textContent).toBe("真正标题");
  });

  it("drops block-level script, style, and svg-script payloads completely without leaking code text", () => {
    delete (globalThis as { __markdownExecuted?: boolean }).__markdownExecuted;
    const { container } = render(
      <MarkdownContent
        text={[
          "<script>globalThis.__markdownExecuted=true</script>",
          "<style>.x{color:red}</style>",
          "<svg><script>globalThis.__markdownExecuted=true</script></svg>",
          "安全正文",
        ].join("\n\n")}
      />,
    );

    expect((globalThis as { __markdownExecuted?: boolean }).__markdownExecuted).toBeUndefined();
    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("style")).toBeNull();
    expect(container.querySelector("svg")).toBeNull();
    expect(container.textContent).not.toContain("__markdownExecuted");
    expect(container.textContent).not.toContain(".x{color:red}");
    expect(container.textContent).toBe("安全正文");
  });

  it("keeps weak markers and selection highlights exact around dirty HTML wrappers and renders ```html fences verbatim", () => {
    const source = [
      "**前文锚点**说明。",
      "",
      "<div style='margin: 12px 0;'>",
      "```html",
      "<div><script>alert(1)</script></div>",
      "```",
      "</div>",
      "",
      "后文**核心概念**文本。",
    ].join("\n");
    const visible = projectMarkdownVisibleText(source).text;
    const highlightTarget = "前文锚点";
    const highlightStart = visible.indexOf(highlightTarget);
    const term = "核心概念";
    const termStart = source.indexOf(term);

    const { container } = render(
      <MarkdownContent
        text={source}
        termMarkerMode="passive"
        highlights={[{ start: highlightStart, end: highlightStart + highlightTarget.length, exact: highlightTarget }]}
        terms={[{ text: term, blockOrdinal: 2, startOffset: termStart, endOffset: termStart + term.length, category: "concept" }]}
      />,
    );

    expect(container.querySelector("[data-selection-mark]")?.textContent).toBe(highlightTarget);
    expect(container.querySelector("[data-term-marker]")?.textContent).toBe(term);
    expect(container.querySelector("pre code")?.textContent).toContain("<div><script>alert(1)</script></div>");
  });

  it("renders multi-line display math while falling back on unknownSymbol emoji and keeps highlights/markers aligned across entities and link URLs", () => {
    const { container: mathOk } = render(<MarkdownContent text={"$$\na + b \\\\ c + d\n$$"} />);
    expect(mathOk.querySelector(".katex-display")).not.toBeNull();
    expect(mathOk.querySelector(".math-source-fallback")).toBeNull();

    const { container: mathBad } = render(<MarkdownContent text={"$x+🧪$"} />);
    expect(mathBad.querySelector(".math-source-fallback")?.textContent).toBe("x+🧪");

    const source = "Alpha &amp; [Clew](https://example.com/Clew) 与 **核心锚点** 说明。";
    const visible = projectMarkdownVisibleText(source).text;
    const highlightTarget = "Clew";
    const highlightStart = visible.indexOf(highlightTarget);
    const term = "核心锚点";
    const termStart = source.indexOf(term);

    const { container: aligned } = render(
      <MarkdownContent
        text={source}
        termMarkerMode="passive"
        highlights={[{ start: highlightStart, end: highlightStart + highlightTarget.length, exact: highlightTarget }]}
        terms={[{ text: term, blockOrdinal: 0, startOffset: termStart, endOffset: termStart + term.length, category: "concept" }]}
      />,
    );
    expect(aligned.querySelector("[data-selection-mark]")?.textContent).toBe("Clew");
    expect(aligned.querySelector("[data-term-marker]")?.textContent).toBe(term);
  });
});
