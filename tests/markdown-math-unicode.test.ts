import assert from "node:assert/strict";
import { describe, it } from "node:test";
import katex from "katex";
import { MARKDOWN_MATH_OPTIONS, projectMarkdownDocument, projectMarkdownSourceRange, resolveMarkdownVisibleRange, type MarkdownProjectionNode } from "@clew/markdown-projection";
import { markdownMathUnicodeCases } from "./fixtures/markdown-math-unicode-cases.js";
const flatten = (node: MarkdownProjectionNode): MarkdownProjectionNode[] => [node, ...node.children.flatMap(flatten)];
const classes = (node: MarkdownProjectionNode) => Array.isArray(node.properties?.className) ? node.properties.className : [];
const rendered = (source: string) => flatten(projectMarkdownDocument(source).root);
describe("Unicode learning formulas", () => {
  for (const [index, item] of markdownMathUnicodeCases.entries()) {
    it(index + ": " + item.model + " " + item.id + " preserves the original formula while typesetting", () => {
      const projection = projectMarkdownDocument(item.original);
      assert.equal(projection.source, item.original);
      assert.deepEqual(projection.diagnostics, []);
      const nodes = flatten(projection.root);
      assert.equal(nodes.filter(node => node.tagName === "math").length, 1);
      assert.equal(nodes.find(node => node.tagName === "annotation")?.children[0]?.value?.trim(), item.original.slice(2, -2).trim());
      assert.equal(nodes.some(node => classes(node).includes("math-source-fallback")), false);
    });
  }
  it("uses equivalent Celsius glyphs in math, text, roman, fractions and subscripts", () => {
    const expansions = [
      [String.raw`0.02\,℃`, String.raw`0.02\,{}^{\circ}\mathrm{C}`],
      [String.raw`0.02\ \text{℃}`, String.raw`0.02\ \text{\textdegree C}`],
      [String.raw`\mathrm{℃}`, String.raw`\mathrm{{}^{\circ}\mathrm{C}}`],
      [String.raw`\frac{℃}{s}`, String.raw`\frac{{}^{\circ}\mathrm{C}}{s}`],
      [String.raw`x_{℃}`, String.raw`x_{{}^{\circ}\mathrm{C}}`],
    ];
    const stripAnnotation = (value: string) => value.replace(/<annotation[\s\S]*?<\/annotation>/g, "");
    for (const [original, equivalent] of expansions) {
      assert.equal(stripAnnotation(katex.renderToString(original!, { ...MARKDOWN_MATH_OPTIONS, throwOnError: true })), stripAnnotation(katex.renderToString(equivalent!, { ...MARKDOWN_MATH_OPTIONS, throwOnError: true })));
    }
  });
  it("typesets paper footnote Unicode symbols in both text and math mode without fallback", () => {
    const cases = [
      String.raw`$^{\text{∗}}$`,
      String.raw`$^{\text{†}}$`,
      String.raw`$^{\text{‡}}$`,
      String.raw`$^{\text{§}}$`,
      String.raw`$^{\text{¶}}$`,
      String.raw`$x^{∗} + y^{†} + z^{‡} + a^{§} + b^{¶}$`,
      String.raw`$∗ \quad † \quad ‡ \quad § \quad ¶$`,
    ];
    for (const source of cases) {
      const projection = projectMarkdownDocument(source);
      assert.deepEqual(projection.diagnostics, [], source);
      const nodes = flatten(projection.root);
      assert.equal(nodes.filter(node => node.tagName === "math").length, 1, source);
      assert.equal(nodes.some(node => classes(node).includes("math-source-fallback")), false, source);
    }
  });
  it("keeps unknown symbols, malformed input and trust-requiring commands as complete inert source", () => {
    for (const formula of [String.raw`\frac{1}{`, String.raw`\notACommand{℃}`, "x+🧪", String.raw`\href{https://example.test}{℃}`, String.raw`\htmlClass{unsafe}{℃}`, String.raw`\includegraphics{https://example.test/a.png}`]) {
      const p = projectMarkdownDocument("\\(" + formula + "\\)");
      assert.equal(p.visibleText, formula);
      assert.deepEqual(p.diagnostics.map(x => x.code), ["math-render-failed"]);
      assert.equal(flatten(p.root).some(x => ["math", "a", "img"].includes(x.tagName ?? "")), false);
    }
  });
  it("does not let global macro definitions change another formula or later document", () => {
    const p = projectMarkdownDocument(String.raw`\(\gdef℃{0}℃\) \(1℃\)`);
    assert.deepEqual(p.diagnostics, []);
    assert.equal(flatten(p.root).filter(n => n.tagName === "math").length, 2);
    assert.ok(flatten(p.root).some(n => n.value === "C"));
    assert.ok(rendered(String.raw`\(1℃\)`).some(n => n.value === "C"));
    projectMarkdownDocument(String.raw`\(\gdef\leaked{99}\leaked\)`);
    assert.deepEqual(projectMarkdownDocument(String.raw`\(\leaked\)`).diagnostics.map(n => n.code), ["math-render-failed"]);
  });
  it("maps an enclosing insight across a complete formula and rejects partial generated glyphs", () => {
    for (const item of markdownMathUnicodeCases) {
      const source = "说明 " + item.original + " 仍需区分随机误差。";
      const p = projectMarkdownDocument(source);
      const mapped = projectMarkdownSourceRange(p, { start: 0, end: source.length });
      assert.ok(mapped, item.original);
      assert.equal(mapped.exact, p.visibleText);
      assert.deepEqual(resolveMarkdownVisibleRange(p, mapped.visibleRange, mapped.exact)?.sourceRange, { start: 0, end: source.length });
      const formula = projectMarkdownSourceRange(p, { start: 3, end: 3 + item.original.length });
      assert.ok(formula);
      const partial = { start: formula.visibleRange.start + 1, end: formula.visibleRange.end };
      assert.equal(resolveMarkdownVisibleRange(p, partial, p.visibleText.slice(partial.start, partial.end)), undefined);
      assert.equal(projectMarkdownSourceRange(p, { start: 5, end: 6 }), undefined);
    }
  });

  it("normalizes rehype-katex 0.16 class names to match bundled KaTeX 0.18 CSS", () => {
    const projection = projectMarkdownDocument(String.raw`有效自由度记为 $\mathrm{df}(\lambda) = \sum_i \frac{\sigma_i^2}{\sigma_i^2 + \lambda}$。`);
    const nodes = flatten(projection.root);
    const allClasses = new Set(nodes.flatMap(classes));
    assert.equal(allClasses.has("katex-base"), true);
    assert.equal(allClasses.has("katex-strut"), true);
    assert.equal(allClasses.has("katex-sizing"), true);
    assert.equal(allClasses.has("sizing"), false);
    assert.equal(allClasses.has("base"), false);
    assert.equal(allClasses.has("strut"), false);
  });

  it("preserves repeated source ranges next to formulas across UTF-16 and CRLF", () => {
    for (const item of markdownMathUnicodeCases) {
      const source = "😀 **锚点** " + item.original + "\r\n\r\n**锚点** 与锚点。";
      const p = projectMarkdownDocument(source);
      for (const start of [source.indexOf("锚点"), source.indexOf("锚点", source.indexOf("锚点") + 2), source.lastIndexOf("锚点")]) {
        const range = { start, end: start + 2 };
        const m = projectMarkdownSourceRange(p, range);
        assert.equal(m?.exact, "锚点");
        assert.deepEqual(resolveMarkdownVisibleRange(p, m!.visibleRange, m!.exact)?.sourceRange, range);
      }
    }
  });

  it("ignores harmless KaTeX strict codes while continuing to reject unknownSymbol and unsafe trust commands", () => {
    const harmlessCases = [
      String.raw`$$a + b \\ c + d$$`, // newLineInDisplayMode
      "$$\na = 1 % inline comment\n+ 2\n$$", // commentAtEndOfLine
      String.raw`$a + \mathrm{x}\hspace{1em} b$`, // mathVsTextUnits / spacing
      "$x + 中文$", // unicodeTextInMathMode
    ];
    for (const source of harmlessCases) {
      const projection = projectMarkdownDocument(source);
      assert.deepEqual(projection.diagnostics, [], source);
      const nodes = flatten(projection.root);
      assert.equal(nodes.some((node) => node.tagName === "math"), true, source);
      assert.equal(nodes.some((node) => classes(node).includes("math-source-fallback")), false, source);
    }

    // Security red lines remain enforced: unknownSymbol ("x+🧪") & trust commands must still reject.
    for (const unsafeFormula of ["x+🧪", String.raw`\href{https://example.test}{ok}`, String.raw`\includegraphics{https://example.test/x.png}`]) {
      const p = projectMarkdownDocument(`$${unsafeFormula}$`);
      assert.equal(p.visibleText, unsafeFormula);
      assert.deepEqual(p.diagnostics.map((d) => d.code), ["math-render-failed"]);
    }
  });
});
