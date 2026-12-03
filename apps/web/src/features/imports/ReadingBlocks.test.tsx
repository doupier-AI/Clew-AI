import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { ResearchContentBlock } from "@clew/capture-contracts";
import { ReadingBlocks } from "./ReadingBlocks";
import { captureSelection, readContentContext, resolveBlockRange } from "../selection/selection-capture";

function cell(id: string, ordinal: number, text: string, row: number, column: number, extra: Partial<NonNullable<ResearchContentBlock["tableCell"]>> = {}): ResearchContentBlock {
  return { id, ordinal, text, format: "markdown", structureKind: "table-cell", anchor: { kind: "pdf", pageNumber: 1, exact: text },
    tableCell: { tableId: "table", row, column, rowSpan: 1, colSpan: 1, rows: 2, columns: 2, header: false, state: text ? "present" : "explicit-empty", ...extra } };
}

describe("parsed document reading", () => {
  it("keeps an owned image between table text runs without loading arbitrary source URLs", () => {
    const block = cell("image-cell", 0, "Before ![图片](clew-resource/image-one) after ![untrusted](https://attacker.invalid/x)", 0, 0);
    block.images = [{ resourceId: "image-one", inlineToken: "![图片](clew-resource/image-one)" }];
    const { container } = render(<ReadingBlocks blocks={[block]} resourceBaseUrl="/v1/research-sessions/owner/content/body/resources" />);
    const image = screen.getByRole("img");
    expect(image).toHaveAttribute("src", "/v1/research-sessions/owner/content/body/resources/image-one");
    const paragraph = image.closest("p")!;
    expect(paragraph.firstChild?.textContent).toBe("Before ");
    expect(image.nextSibling?.textContent).toContain(" after ");
    expect(container.querySelectorAll("img")).toHaveLength(1);
  });
  it("renders spans, math and empty cells without raw HTML and restores a selected cell", () => {
    const blocks = [cell("a", 0, "**Region**", 0, 0, { header: true, rowSpan: 2 }), cell("b", 1, "$m^2$", 0, 1), cell("c", 2, "", 1, 1)];
    const { container } = render(<article data-content-kind="snapshot" data-content-snapshot-id="snapshot"><ReadingBlocks blocks={blocks} highlight={{ blockId: "a", start: 2, end: 8 }} /></article>);
    expect(screen.getByRole("columnheader")).toHaveAttribute("rowspan", "2");
    expect(container.querySelector(".katex")).not.toBeNull();
    expect(container.querySelectorAll("td")).toHaveLength(2);
    expect(container.querySelector("[data-block-id='c'] [data-block-text]")?.textContent).toBe("");
    expect(container.querySelector("mark")?.textContent).toBe("Region");
    expect(container.querySelector("[data-block-id='a']")).toHaveAttribute("data-block-format", "markdown");
  });

  it("captures a real DOM range across table cells with stable source offsets", () => {
    const blocks = [cell("a", 0, "**North**", 0, 0), cell("b", 1, "100", 0, 1), cell("c", 2, "South", 1, 0), cell("d", 3, "200", 1, 1)];
    const { container } = render(<article data-content-kind="snapshot" data-content-snapshot-id="snapshot"><ReadingBlocks blocks={blocks} /></article>);
    const article = container.querySelector("article")!;
    const start = article.querySelector("[data-block-id='a'] strong")!.firstChild!;
    const end = article.querySelector("[data-block-id='b'] p")!.firstChild!;
    const range = document.createRange();
    range.setStart(start, 0); range.setEnd(end, 3);
    const context = readContentContext(article)!;
    const blockRange = resolveBlockRange(range, context)!;
    expect(blockRange).toBeDefined();
    const captured = captureSelection(blockRange, context);
    expect(captured.anchor).toMatchObject({ kind: "snapshot", blockId: "a", endBlockId: "b", contentSnapshotId: "snapshot",
      location: { contentId: "a", bodyVersionId: "snapshot", sourceRange: { startOffset: 0, endOffset: "**North**\n\n100".length } } });
    expect(captured.anchor?.exact).toBe("North\n100");
  });

  it("coexists selection highlight and weak markers in plain-text blocks without hiding sibling markers", () => {
    const raw = "系统采用 REST 风格接口，支持上下文无状态扩展与 Codex 协同。";
    const plainBlock: ResearchContentBlock = {
      id: "plain-1",
      ordinal: 0,
      text: raw,
      anchor: { kind: "text", startLine: 1, endLine: 1, exact: raw },
    };
    const restStart = raw.indexOf("REST");
    const codexStart = raw.indexOf("Codex");
    const extStart = raw.indexOf("无状态扩展");
    const terms = [
      { text: "REST", category: "concept" as const, blockOrdinal: 0, startOffset: restStart, endOffset: restStart + 4, hasNode: true },
      { text: "Codex", category: "concept" as const, blockOrdinal: 0, startOffset: codexStart, endOffset: codexStart + 5 },
    ];

    // Disjoint highlight ("无状态扩展") keeps both sibling weak markers visible
    const { container, rerender } = render(
      <ReadingBlocks blocks={[plainBlock]} terms={terms} highlight={{ blockId: "plain-1", start: extStart, end: extStart + 5 }} />,
    );
    expect(container.querySelector("mark[data-selection-mark]")?.textContent).toBe("无状态扩展");
    const markers = Array.from(container.querySelectorAll("[data-term-marker]")).map((el) => el.textContent);
    expect(markers).toEqual(["REST", "Codex"]);
    expect(container.querySelector('[data-term-text="REST"]')).toHaveClass("term-marker--has-node");

    // Highlight matching a weak marker ("REST") keeps both <mark> and [data-term-marker]
    rerender(<ReadingBlocks blocks={[plainBlock]} terms={terms} highlight={{ blockId: "plain-1", start: restStart, end: restStart + 4 }} />);
    expect(container.querySelector("mark[data-selection-mark]")?.textContent).toBe("REST");
    expect(container.querySelectorAll("[data-term-marker]")).toHaveLength(2);

    // Partial overlap with a weak marker preserves all characters and both highlight + markers
    rerender(<ReadingBlocks blocks={[plainBlock]} terms={terms} highlight={{ blockId: "plain-1", start: restStart + 2, end: restStart + 7 }} />);
    expect(container.querySelector("[data-block-text]")?.textContent).toBe(plainBlock.text);
    expect(container.querySelectorAll("mark[data-selection-mark]").length).toBeGreaterThan(0);
    expect(container.querySelectorAll("[data-term-marker]")).toHaveLength(2);
  });

  it("outputs HTML width/height attributes on standalone and inline document images when available and omits them on legacy snapshots", () => {
    const standaloneWithDims: ResearchContentBlock = {
      id: "standalone-dims",
      ordinal: 0,
      text: "[图片]",
      format: "markdown",
      structureKind: "image",
      anchor: { kind: "pdf", pageNumber: 1, exact: "[图片]" },
      images: [{ resourceId: "img-standalone-dims", width: 800, height: 600 }],
    };
    const standaloneLegacy: ResearchContentBlock = {
      id: "standalone-legacy",
      ordinal: 1,
      text: "[图片]",
      format: "markdown",
      structureKind: "image",
      anchor: { kind: "pdf", pageNumber: 1, exact: "[图片]" },
      images: [{ resourceId: "img-standalone-legacy" }],
    };
    const inlineWithDims = cell("inline-dims", 2, "Before ![图片](clew-resource/img-inline-dims) after", 0, 0);
    inlineWithDims.images = [{ resourceId: "img-inline-dims", inlineToken: "![图片](clew-resource/img-inline-dims)", width: 320, height: 180 }];
    const inlineLegacy = cell("inline-legacy", 3, "Legacy ![图片](clew-resource/img-inline-legacy)", 0, 1);
    inlineLegacy.images = [{ resourceId: "img-inline-legacy", inlineToken: "![图片](clew-resource/img-inline-legacy)" }];

    const { container } = render(
      <ReadingBlocks
        blocks={[standaloneWithDims, standaloneLegacy, inlineWithDims, inlineLegacy]}
        resourceBaseUrl="/v1/research-sessions/s1/content/snap1/resources"
      />,
    );

    const images = Array.from(container.querySelectorAll("img"));
    expect(images).toHaveLength(4);

    expect(images[0]).toHaveAttribute("src", "/v1/research-sessions/s1/content/snap1/resources/img-standalone-dims");
    expect(images[0]).toHaveAttribute("width", "800");
    expect(images[0]).toHaveAttribute("height", "600");

    expect(images[1]).toHaveAttribute("src", "/v1/research-sessions/s1/content/snap1/resources/img-standalone-legacy");
    expect(images[1]).not.toHaveAttribute("width");
    expect(images[1]).not.toHaveAttribute("height");

    expect(images[2]).toHaveAttribute("src", "/v1/research-sessions/s1/content/snap1/resources/img-inline-dims");
    expect(images[2]).toHaveAttribute("width", "320");
    expect(images[2]).toHaveAttribute("height", "180");
    expect(images[2]!.style.maxWidth).toBe("100%");
    expect(images[2]!.style.height).toBe("auto");
    expect(images[2]!.style.width).toBe("");

    expect(images[3]).toHaveAttribute("src", "/v1/research-sessions/s1/content/snap1/resources/img-inline-legacy");
    expect(images[3]).not.toHaveAttribute("width");
    expect(images[3]).not.toHaveAttribute("height");
  });
});
