import { describe, expect, it } from "vitest";
import { projectMarkdownDocument } from "@clew/markdown-projection";

describe("Markdown document projection in the browser bundle", () => {
  it("uses the same UTF-16 source and visible ranges as Node", () => {
    const source = "## 中文\r\n\r\n- [x] 任务\r\n- `code`";
    const projection = projectMarkdownDocument(source);

    expect(projection.visibleText).toContain("中文");
    expect(projection.visibleText).toContain("任务");
    expect(projection.visibleText).toContain("code");
    expect(projection.blocks[0]?.sourceRange.start).toBe(0);
    expect(projection.blocks.at(-1)?.sourceRange.end).toBe(source.length);
    expect(projection.diagnostics).toEqual([]);
  });

  it("unwraps <div> wrappers around ```viz fences identically in the browser bundle", () => {
    const source = "<div style='margin: 12px 0;'>\n```viz\n<Space2D />\n```\n</div>";
    const projection = projectMarkdownDocument(source);
    const hasEmptyP = (node: typeof projection.root): boolean =>
      (node.tagName === "p" && node.children.length === 0) || node.children.some(hasEmptyP);
    const findCode = (node: typeof projection.root): typeof projection.root | undefined =>
      node.tagName === "code" ? node : node.children.map(findCode).find(Boolean);

    expect(findCode(projection.root)?.properties?.className).toEqual(["language-viz"]);
    expect(hasEmptyP(projection.root)).toBe(false);
    expect(projection.root.children.some((child) => child.kind === "text" && child.value === "\n")).toBe(false);
    expect(projection.diagnostics.map((item) => item.code)).toEqual(["raw-html-removed", "raw-html-removed"]);
  });
});
