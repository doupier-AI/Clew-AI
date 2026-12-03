import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  MARKDOWN_PROJECTION_CONFIG,
  markdownStableVisibleText,
  projectMarkdownSourceRange,
  projectMarkdownDocument,
  resolveMarkdownVisibleRange,
  type MarkdownProjectionNode,
} from "@clew/markdown-projection";

describe("unified Markdown document projection", () => {
  it("a source range after a line break excludes the preceding generated newline", () => {
    const source = "😀\n**沃伦·巴菲特**（*Warren Buffett*）关注经营。";
    const start = source.indexOf("**"); const end = source.indexOf("）") + 1;
    const mapped = projectMarkdownSourceRange(projectMarkdownDocument(source), { start, end });
    assert.equal(mapped?.exact, "沃伦·巴菲特（Warren Buffett）");
    assert.deepEqual(mapped?.visibleRange, { start: 3, end: 25 });
  });
  it("projects GFM structures into one sanitized tree with source and visible ranges", () => {
    const source = [
      "# 中文标题",
      "",
      "- [x] **任务**与[链接](https://example.com)",
      "- 转义\\*星号\\*",
      "",
      "> 引用",
      "",
      "| 列一 | 列二 |",
      "| --- | --- |",
      "| 甲 | `code` |",
      "",
      "```ts",
      "const answer = 42;",
      "```",
    ].join("\n");
    const projection = projectMarkdownDocument(source);

    assert.equal(projection.source, source);
    assert.match(projection.visibleText, /中文标题/);
    assert.match(projection.visibleText, /任务与链接/);
    assert.match(projection.visibleText, /转义\*星号\*/);
    assert.match(projection.visibleText, /甲\s+code/);
    assert.match(projection.visibleText, /const answer = 42;/);
    assert.equal(projection.diagnostics.length, 0);
    assert.equal(findElement(projection.root, "a")?.properties?.href, "https://example.com");
    assert.equal(findElement(projection.root, "input")?.properties?.checked, true);
    assert.ok(projection.blocks.length >= 5);
    assert.deepEqual(projection.blocks.map((block) => block.ordinal), projection.blocks.map((_, index) => index));
    for (const block of projection.blocks) {
      assert.equal(block.id, `block:${block.ordinal}`);
      assert.ok(block.sourceRange.start >= 0 && block.sourceRange.end <= source.length);
      assert.ok(block.visibleRange.start >= 0 && block.visibleRange.end <= projection.visibleText.length);
    }
  });

  it("keeps UTF-16 offsets exact across CRLF/LF and exposes normalized visible output", () => {
    const lf = projectMarkdownDocument("## 标题\n第一行\n第二行");
    const crlfSource = "## 标题\r\n第一行\r\n第二行";
    const crlf = projectMarkdownDocument(crlfSource);

    assert.equal(lf.visibleText, crlf.visibleText);
    assert.equal(crlf.blocks[0]?.sourceRange.start, 0);
    assert.equal(crlf.blocks.at(-1)?.sourceRange.end, crlfSource.length);
    const secondLine = findText(crlf.root, "第二行");
    assert.deepEqual(secondLine?.sourceRange, {
      start: crlfSource.indexOf("第二行"),
      end: crlfSource.length,
    });
  });

  it("removes raw HTML and unsafe URLs without executing content", () => {
    delete (globalThis as { __markdownExecuted?: boolean }).__markdownExecuted;
    const source = "安全<script>globalThis.__markdownExecuted=true</script>[危险](javascript:alert(1))";
    const projection = projectMarkdownDocument(source);

    assert.equal((globalThis as { __markdownExecuted?: boolean }).__markdownExecuted, undefined);
    assert.doesNotMatch(projection.visibleText, /<\/?script/i);
    assert.match(projection.visibleText, /安全.*危险/);
    assert.equal(findElement(projection.root, "a")?.properties?.href, undefined);
    assert.deepEqual(projection.diagnostics.map((diagnostic) => diagnostic.code), [
      "raw-html-removed",
      "raw-html-removed",
      "unsafe-url-removed",
    ]);
  });

  it("renders formulas through the shared safe pipeline and diagnoses source fallback", () => {
    const valid = projectMarkdownDocument("行内 $E=mc^2$\n\n$$\n\\frac{1}{2}\n$$");
    assert.equal(findElement(valid.root, "math")?.tagName, "math");
    assert.equal(valid.diagnostics.length, 0);

    const source = "\\frac{1}{";
    const invalid = projectMarkdownDocument(`$$\n${source}\n$$`);
    const fallback = findElementByClass(invalid.root, "math-source-fallback");
    assert.ok(fallback);
    assert.match(invalid.visibleText, /frac/);
    assert.deepEqual(invalid.diagnostics.map((diagnostic) => diagnostic.code), ["math-render-failed"]);
  });

  it("publishes the single GFM, line-break, and safety configuration", () => {
    assert.deepEqual(MARKDOWN_PROJECTION_CONFIG, {
      version: 1,
      dialect: "gfm",
      softBreaks: "line-break",
      rawHtml: "remove",
      mdx: false,
      math: "katex",
      sanitizeSchema: "github-safe-v1",
    });
  });

  it("renders LaTeX delimiters in paragraphs, lists, quotes, headings, and tables", () => {
    const formula = String.raw`a_{i_j} + *b* < c`;
    for (const source of [
      `行内 \\(${formula}\\)。`,
      `## \\(${formula}\\)`,
      `- \\(${formula}\\)`,
      `> \\[\n> ${formula}\n> \\]`,
      `- \\[\n  ${formula}\n  \\]`,
      `| 公式 |\n| --- |\n| \\(${formula}\\) |`,
    ]) {
      const projection = projectMarkdownDocument(source);
      assert.deepEqual(projection.diagnostics, [], source);
      assert.equal(findElement(projection.root, "annotation")?.children[0]?.value?.trim(), formula, source);
      assert.equal(findElement(projection.root, "em"), undefined, source);
      assert.equal(Boolean(findElementByClass(projection.root, "katex-display")), source.includes("\\["));
    }
  });

  it("preserves aligned formula line breaks and escaped backslashes", () => {
    const formula = String.raw`\begin{aligned}
a &= b \\
c &= d
\end{aligned}`;
    const projection = projectMarkdownDocument(`\\[\n${formula}\n\\]`);
    assert.deepEqual(projection.diagnostics, []);
    assert.equal(findElement(projection.root, "annotation")?.children[0]?.value?.trim(), formula);

    const escapedCloser = String.raw`\(a\\) + b\)`;
    const escaped = projectMarkdownDocument(escapedCloser);
    assert.equal(findElement(escaped.root, "annotation")?.children[0]?.value, String.raw`a\\) + b`);
  });

  it("leaves code, escaped delimiters, link destinations, and unfinished formulas as text", () => {
    const literal = String.raw`\(x\) and \[y\]`;
    for (const source of [
      `\`${literal}\``,
      `\`\`\`latex\n${literal}\n\`\`\``,
      `    ${literal}`,
      String.raw`\\(literal\\) and \\[literal\\]`,
      String.raw`[link](https://example.test/\(x\))`,
      String.raw`未完成 \(\hbar`,
      "\\[\nE=mc^2",
    ]) {
      const projection = projectMarkdownDocument(source);
      assert.equal(findElement(projection.root, "math"), undefined, source);
      assert.deepEqual(projection.diagnostics, [], source);
      assert.ok(projection.visibleText.length > 0, source);
      if (source.includes("`")) assert.ok(projection.visibleText.includes(literal));
    }
    assert.ok(findElement(projectMarkdownDocument(String.raw`未完成 \(\hbar\)`).root, "math"));
  });

  it("keeps invalid LaTeX formulas visible using the existing safe fallback", () => {
    for (const formula of [String.raw`\frac{1}{`, String.raw`\href{https://example.test}{link}`]) {
      for (const source of [`\\(${formula}\\)`, `\\[${formula}\\]`]) {
        const projection = projectMarkdownDocument(source);
        assert.deepEqual(projection.diagnostics.map((item) => item.code), ["math-render-failed"]);
        assert.equal(findElementByClass(projection.root, "math-source-fallback")?.tagName, "span");
        assert.equal(projection.visibleText, formula);
        assert.equal(findElement(projection.root, "a"), undefined);
      }
    }
  });

  it("retains original block and following text offsets across UTF-16 and CRLF", () => {
    const formula = String.raw`\(\hbar\)`;
    const source = `😀 **前文** ${formula}\r\n\r\n**后文** 与后文。`;
    const projection = projectMarkdownDocument(source);
    assert.equal(projection.source, source);
    assert.deepEqual(projection.blocks[0]?.sourceRange, { start: 0, end: source.indexOf("\r\n") });
    for (const start of [source.indexOf("前文"), source.indexOf("后文"), source.lastIndexOf("后文")]) {
      const range = { start, end: start + 2 };
      const mapped = projectMarkdownSourceRange(projection, range);
      assert.equal(mapped?.exact, source.slice(start, start + 2));
      assert.deepEqual(resolveMarkdownVisibleRange(projection, mapped!.visibleRange, mapped!.exact)?.sourceRange, range);
    }
  });
  it("projects a multiline document at the 20 MiB import boundary", () => {
    const maxBytes = 20 * 1024 * 1024;
    const line = `${"long".repeat(255)}x\n`;
    const source = line.repeat(Math.ceil(maxBytes / line.length)).slice(0, maxBytes);
    const projection = projectMarkdownDocument(source);

    assert.equal(Buffer.byteLength(source, "utf8"), maxBytes);
    assert.equal(projection.source.length, source.length);
    assert.match(projection.visibleText, /^long/);
    assert.equal(projection.diagnostics.some((diagnostic) => diagnostic.code === "parse-failed"), false);
  });

  it("maps formatting, repeated text, tables, and code without guessing", () => {
    const source = [
      "**重复文本**与重复文本。",
      "",
      "| 列 | 值 |",
      "| --- | --- |",
      "| A | `code` |",
    ].join("\n");
    const projection = projectMarkdownDocument(source);
    const firstSource = { start: source.indexOf("重复文本"), end: source.indexOf("重复文本") + 4 };
    const secondStart = source.indexOf("重复文本", firstSource.end);
    const first = projectMarkdownSourceRange(projection, firstSource);
    const second = projectMarkdownSourceRange(projection, { start: secondStart, end: secondStart + 4 });

    assert.equal(first?.exact, "重复文本");
    assert.equal(second?.exact, "重复文本");
    assert.notDeepEqual(first?.visibleRange, second?.visibleRange);
    assert.deepEqual(resolveMarkdownVisibleRange(projection, first!.visibleRange, "重复文本")?.sourceRange, firstSource);
    const codeStart = source.indexOf("code");
    const code = projectMarkdownSourceRange(projection, { start: codeStart, end: codeStart + 4 });
    assert.equal(code?.exact, "code");
    assert.deepEqual(resolveMarkdownVisibleRange(projection, code!.visibleRange, "code")?.sourceRange, {
      start: codeStart,
      end: codeStart + 4,
    });
  });

  it("keeps an exclusive source end before a generated list boundary", () => {
    const source = [
      "- **总参数量**：2.4 万亿（2.4T）参数。",
      "- **上下文窗口**：支持 100 万 token。",
    ].join("\n");
    const end = source.indexOf("\n");
    const projection = projectMarkdownDocument(source);
    const mapped = projectMarkdownSourceRange(projection, {
      start: source.indexOf("2.4 万亿"),
      end,
    });

    assert.equal(mapped?.exact, "2.4 万亿（2.4T）参数。");
    assert.equal(projection.visibleText.slice(mapped!.visibleRange.start, mapped!.visibleRange.end), mapped?.exact);
  });

  it("unwraps <div> wrappers around ```viz fences without empty paragraphs or orphan newlines", () => {
    const vizBlock = "```viz\n<Space2D title=\"测试\">\n  <Function y=\"x\" />\n</Space2D>\n```";
    for (const source of [
      `<div style='margin: 12px 0;'>\n${vizBlock}\n</div>`,
      `<div style='margin: 12px 0;'>\n\n${vizBlock}\n\n</div>`,
    ]) {
      const projection = projectMarkdownDocument(source);
      const pre = findElement(projection.root, "pre");
      const code = findElement(projection.root, "code");
      assert.ok(pre, source);
      assert.ok(code, source);
      assert.deepEqual(code.properties?.className, ["language-viz"]);
      assert.deepEqual(pre.sourceRange, {
        start: source.indexOf("```viz"),
        end: source.indexOf(vizBlock) + vizBlock.length,
      });
      assert.equal(findElement(projection.root, "p"), undefined, source);
      assert.equal(projection.root.children.some((child) => child.kind === "text" && child.value === "\n"), false, source);
      assert.equal(projection.diagnostics.length, 2, source);
      assert.deepEqual(
        projection.diagnostics.map((item) => item.code),
        ["raw-html-removed", "raw-html-removed"],
      );
      assert.equal(source.slice(projection.diagnostics[0]!.sourceRange.start, projection.diagnostics[0]!.sourceRange.end), "<div style='margin: 12px 0;'>");
      assert.equal(source.slice(projection.diagnostics[1]!.sourceRange.start, projection.diagnostics[1]!.sourceRange.end), "</div>");
    }
  });

  it("isolates standalone HTML tags from tables, hr, lists, blockquotes, consecutive divs, and multiline opening tags", () => {
    const tableSource = "<div>\n| a | b |\n| - | - |\n| 1 | 2 |\n</div>\n后文";
    const tableProj = projectMarkdownDocument(tableSource);
    assert.equal(findAllElements(tableProj.root, "tr").length, 2);
    assert.equal(findAllElements(tableProj.root, "p").length, 1);
    assert.equal(findText(tableProj.root, "后文")?.value, "后文");

    const hrDashProj = projectMarkdownDocument("<div>\n---\n正文\n</div>");
    assert.ok(findElement(hrDashProj.root, "hr"));
    assert.equal(findElement(hrDashProj.root, "h2"), undefined);
    assert.equal(findText(hrDashProj.root, "正文")?.value, "正文");

    const hrEqProj = projectMarkdownDocument("<div>\n===\n正文\n</div>");
    assert.equal(findElement(hrEqProj.root, "h1"), undefined);
    assert.equal(findText(hrEqProj.root, "正文")?.value, "正文");

    for (const listSource of [
      "<div>\n- a\n- b\n</div>",
      "- <div>\n  正文\n  </div>",
      "<div>\n2. a\n3. b\n</div>",
    ]) {
      const listProj = projectMarkdownDocument(listSource);
      const items = findAllElements(listProj.root, "li");
      assert.ok(items.length >= 1, listSource);
      for (const item of items) {
        assert.equal(findElement(item, "br"), undefined, listSource);
      }
    }

    const quoteProj = projectMarkdownDocument("<div>\n> quote\n</div>\n后文");
    assert.ok(findElement(quoteProj.root, "blockquote"));
    assert.equal(findElement(findElement(quoteProj.root, "blockquote")!, "p")?.children[0]?.value, "quote");
    assert.equal(quoteProj.blocks.at(-1)?.visibleRange ? quoteProj.visibleText.slice(quoteProj.blocks.at(-1)!.visibleRange.start, quoteProj.blocks.at(-1)!.visibleRange.end) : "", "后文");

    const quotedVizProj = projectMarkdownDocument("> <div style='margin: 12px 0;'>\n> ```viz\n> <Space2D />\n> ```\n> </div>");
    const quotedCode = findElement(quotedVizProj.root, "code");
    assert.deepEqual(quotedCode?.properties?.className, ["language-viz"]);

    const twoDivsProj = projectMarkdownDocument("<div>\n第一行\n</div>\n<div>\n第二行\n</div>");
    assert.equal(findAllElements(twoDivsProj.root, "p").length, 2);
    assert.equal(findElement(twoDivsProj.root, "br"), undefined);

    const multilineTagProj = projectMarkdownDocument("<div\n class=\"note\">\n这是**重要**公式\n</div>");
    assert.equal(findElement(multilineTagProj.root, "br"), undefined);
    assert.equal(findElement(multilineTagProj.root, "blockquote"), undefined);
    assert.equal(findElement(multilineTagProj.root, "strong")?.children[0]?.value, "重要");
    assert.equal(multilineTagProj.visibleText, "这是重要公式");
  });

  it("drops dangerous HTML blocks without leaking code, protects prose/pseudo-tags, and runs in linear time", () => {
    for (const source of [
      "<script>alert(1)</script>",
      "<SCRIPT type=\"text/javascript\">\nconst a = 1;\n\nalert(2);\n</SCRIPT>",
      "<STYLE media=\"all\">\n.a { color: red; }\n\n.b { display: none; }\n</STYLE>",
      "<svg viewBox=\"0 0 10 10\" />",
      "<SVG width=\"10\"><svg>inner</svg>outer</SVG>",
      "<svg>\n  <svg>\n    inner\n  </svg>\n  <script>alert(3)</script>\n</svg>",
      "<!-- multi\n\nline comment -->",
    ]) {
      const projection = projectMarkdownDocument(source);
      assert.equal(projection.visibleText, "", source);
      assert.equal(projection.root.children.some((child) => child.kind === "text" && child.value === "\n"), false, source);
      assert.ok(projection.diagnostics.some((item) => item.code === "raw-html-removed"), source);
    }

    const listUnclosed = projectMarkdownDocument("- <script>\n- ok\n\n<script>\nalert(2)\n</script>");
    assert.equal(findAllElements(listUnclosed.root, "li").length, 2);
    assert.doesNotMatch(listUnclosed.visibleText, /alert\(2\)/);
    assert.match(listUnclosed.visibleText, /ok/);

    const quoteUnclosed = projectMarkdownDocument("> <script>\n- item\n\n<script>\nalert(99)\n</script>");
    assert.equal(findElement(quoteUnclosed.root, "blockquote"), undefined);
    assert.equal(findAllElements(quoteUnclosed.root, "li").length, 1);
    assert.doesNotMatch(quoteUnclosed.visibleText, /alert\(99\)/);
    assert.equal(quoteUnclosed.root.children.some((child) => child.kind === "text" && child.value === "\n"), false);
    assert.equal(findText(quoteUnclosed.root, "item")?.value, "item");

    const proseScript = projectMarkdownDocument("<script> 标签用于引入 JS\n\n- item 1\n- item 2\n\n```viz\n<Space2D />\n```");
    assert.match(proseScript.visibleText, /标签用于引入 JS/);
    assert.equal(findAllElements(proseScript.root, "li").length, 2);
    assert.deepEqual(findElement(proseScript.root, "code")?.properties?.className, ["language-viz"]);

    const proseSvg = projectMarkdownDocument("<svg> 是矢量图\n\n> quote");
    assert.match(proseSvg.visibleText, /是矢量图/);
    assert.ok(findElement(proseSvg.root, "blockquote"));

    const inlineMixedScript = projectMarkdownDocument("<script>alert(1)</script>同行文字");
    assert.match(inlineMixedScript.visibleText, /同行文字$/);

    const inlineMixedComment = projectMarkdownDocument("<!-- note --> 同行文字");
    assert.match(inlineMixedComment.visibleText, /同行文字$/);

    const pseudoTags = projectMarkdownDocument("<https://example.com>\n\n<user@example.com>\n\n<100>\n\n<x+y>\n\n```html\n<div>\n<script>alert(1)</script>\n</div>\n```");
    assert.equal(findElement(pseudoTags.root, "a")?.properties?.href, "https://example.com");
    assert.match(pseudoTags.visibleText, /<100>/);
    assert.match(pseudoTags.visibleText, /<x\+y>/);
    assert.match(pseudoTags.visibleText, /<script>alert\(1\)<\/script>/);
    assert.equal(pseudoTags.diagnostics.length, 0);

    for (const prefix of ["<script>\n\n", "<svg>\n\n"]) {
      const adversarial = prefix.repeat(2000) + (prefix.startsWith("<script") ? "</script> x" : "</svg> x");
      const startedAt = performance.now();
      const projection = projectMarkdownDocument(adversarial);
      const elapsedMs = performance.now() - startedAt;
      assert.ok(elapsedMs < 200, `${prefix.trim()} took ${elapsedMs.toFixed(1)}ms`);
      assert.equal(projection.diagnostics.some((item) => item.code === "parse-failed"), false);
    }

    const nestedMultilineSelfClosingSvg = projectMarkdownDocument("<svg>\n  <svg\n    x=\"1\" />\n  a > b\n</svg>\n\n正文未被吞");
    assert.equal(nestedMultilineSelfClosingSvg.visibleText, "正文未被吞");

    const nestedMultilineQuotedAttrSvg = projectMarkdownDocument("<svg>\n  <svg title=\"line1\n  line2\">\n    inner\n  </svg>\n  leaked_svg_text\n</svg>");
    assert.equal(nestedMultilineQuotedAttrSvg.visibleText, "");

    for (const abruptComment of ["<!-->\nhello", "<!--->\nhello"]) {
      const projection = projectMarkdownDocument(abruptComment);
      assert.equal(projection.visibleText, "hello", abruptComment);
    }
  });

  it("keeps source and visible offsets round-tripping accurately around dirty HTML wrappers", () => {
    const source = [
      "**前文锚点**说明。",
      "",
      "<div style='margin: 12px 0;'>",
      "```viz",
      "<Space2D title=\"Demo\" />",
      "```",
      "</div>",
      "",
      "中间**核心结论**文本。",
      "",
      "<div\n class=\"note\">",
      "结尾*高亮片段*。",
      "</div>",
    ].join("\n");
    const projection = projectMarkdownDocument(source);
    for (const target of ["前文锚点", "核心结论", "高亮片段"]) {
      const start = source.indexOf(target);
      const range = { start, end: start + target.length };
      const mapped = projectMarkdownSourceRange(projection, range);
      assert.equal(mapped?.exact, target, target);
      assert.deepEqual(
        resolveMarkdownVisibleRange(projection, mapped!.visibleRange, mapped!.exact)?.sourceRange,
        range,
        target,
      );
    }
  });

  it("round-trips ranges accurately across HTML entities, repeated link-URL text, and fence language tags", () => {
    const entitySource = "A &amp; B &lt;tag&gt; &#39;q&#x27; &#x4E2D; &#x1F600; end";
    const entityProj = projectMarkdownDocument(entitySource);
    for (const target of ["B", "q", "end"]) {
      const start = entitySource.lastIndexOf(target);
      const range = { start, end: start + target.length };
      const mapped = projectMarkdownSourceRange(entityProj, range);
      assert.equal(mapped?.exact, target, target);
      assert.deepEqual(resolveMarkdownVisibleRange(entityProj, mapped!.visibleRange, mapped!.exact)?.sourceRange, range, target);
    }
    assert.equal(findElement(entityProj.root, "tag"), undefined);

    const linkSource = "[Clew](https://example.com/Clew) and Clew.";
    const linkProj = projectMarkdownDocument(linkSource);
    const linkLabelStart = linkSource.indexOf("Clew");
    const trailingStart = linkSource.lastIndexOf("Clew");
    for (const start of [linkLabelStart, trailingStart]) {
      const range = { start, end: start + 4 };
      const mapped = projectMarkdownSourceRange(linkProj, range);
      assert.equal(mapped?.exact, "Clew");
      assert.deepEqual(resolveMarkdownVisibleRange(linkProj, mapped!.visibleRange, mapped!.exact)?.sourceRange, range);
    }

    const codeSource = "```ts\nts\n```\n\ntail ts.";
    const codeProj = projectMarkdownDocument(codeSource);
    const insideCodeStart = codeSource.indexOf("\nts\n") + 1;
    const afterCodeStart = codeSource.lastIndexOf("ts");
    for (const start of [insideCodeStart, afterCodeStart]) {
      const range = { start, end: start + 2 };
      const mapped = projectMarkdownSourceRange(codeProj, range);
      assert.equal(mapped?.exact, "ts");
      assert.deepEqual(resolveMarkdownVisibleRange(codeProj, mapped!.visibleRange, mapped!.exact)?.sourceRange, range);
    }
  });

  it("projects GFM footnote non-monotonic source ranges consistently across cached calls", () => {
    const source = [
      "开头段落引入[^1]概念。",
      "",
      "[^1]: **核心术语**，用于验证脚注回跳。",
      "",
      "尾部正文继续讨论主题。",
    ].join("\n");
    const projection = projectMarkdownDocument(source);
    const stableText = markdownStableVisibleText(projection);
    assert.ok(stableText.includes("核心术语"));
    // Remark GFM reorders [^1] definition after the trailing paragraph, making sourceRange non-monotonic.
    assert.ok(stableText.indexOf("尾部正文") < stableText.indexOf("核心术语"));

    const targets = ["开头段落", "核心术语", "尾部正文"];
    for (const target of targets) {
      const start = source.indexOf(target);
      const range = { start, end: start + target.length };
      const first = projectMarkdownSourceRange(projection, range);
      const second = projectMarkdownSourceRange(projection, range);
      assert.equal(first?.exact, target, target);
      assert.deepEqual(second, first, `repeated projection for ${target} must stay identical`);
      assert.equal(stableText.slice(first!.visibleRange.start, first!.visibleRange.end), target);
      assert.deepEqual(resolveMarkdownVisibleRange(projection, first!.visibleRange, target)?.sourceRange, range);
    }
  });

  it("caches projectMarkdownDocument results in a bounded 32-entry LRU and skips >100k inputs", () => {
    const first = projectMarkdownDocument("LRU cache probe 0");
    assert.equal(projectMarkdownDocument("LRU cache probe 0"), first);
    for (let i = 1; i <= 32; i += 1) {
      projectMarkdownDocument(`LRU cache filler ${i}`);
    }
    // Probe 0 was evicted after 32 newer distinct entries; re-parsing yields a fresh object.
    assert.notEqual(projectMarkdownDocument("LRU cache probe 0"), first);

    const oversized = "x".repeat(100_001);
    const largeA = projectMarkdownDocument(oversized);
    const largeB = projectMarkdownDocument(oversized);
    assert.notEqual(largeA, largeB);
  });
});

function findAllElements(node: MarkdownProjectionNode, tagName: string): MarkdownProjectionNode[] {
  const result: MarkdownProjectionNode[] = [];
  if (node.tagName === tagName) result.push(node);
  for (const child of node.children) {
    result.push(...findAllElements(child, tagName));
  }
  return result;
}

function findText(node: MarkdownProjectionNode, value: string): MarkdownProjectionNode | undefined {
  if (node.value === value) return node;
  for (const child of node.children) {
    const found = findText(child, value);
    if (found) return found;
  }
  return undefined;
}

function findElement(node: MarkdownProjectionNode, tagName: string): MarkdownProjectionNode | undefined {
  if (node.tagName === tagName) return node;
  for (const child of node.children) {
    const found = findElement(child, tagName);
    if (found) return found;
  }
  return undefined;
}

function findElementByClass(node: MarkdownProjectionNode, className: string): MarkdownProjectionNode | undefined {
  const classNames = Array.isArray(node.properties?.className) ? node.properties.className : [];
  if (classNames.includes(className)) return node;
  for (const child of node.children) {
    const found = findElementByClass(child, className);
    if (found) return found;
  }
  return undefined;
}
