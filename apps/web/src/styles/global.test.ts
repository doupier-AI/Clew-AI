import { describe, expect, it } from "vitest";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const srcRoot = resolve(process.cwd(), "src");
const tokensCss = readFileSync(resolve(srcRoot, "styles/tokens.css"), "utf8");
const markdownCss = readFileSync(resolve(srcRoot, "styles/markdown.css"), "utf8");
const readingCss = readFileSync(resolve(srcRoot, "features/imports/reading-surface.css"), "utf8");
const mapCss = readFileSync(resolve(srcRoot, "features/navigation/map-fullscreen.css"), "utf8");

function collectFiles(dir: string, exts: string[]): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectFiles(full, exts));
    else if (exts.some((ext) => entry.name.endsWith(ext))) out.push(full);
  }
  return out;
}

describe("设计令牌、global.css 退役与 6 级 z-index 约束", () => {
  it("global.css 已彻底删除且 tokens.css 不含 Legacy Bridge 或自循环令牌", () => {
    expect(existsSync(resolve(srcRoot, "styles/global.css"))).toBe(false);
    expect(tokensCss).not.toMatch(/Legacy Bridge/);
    expect(tokensCss).not.toMatch(/--shadow-popover:\s*var\(--shadow-popover\)/);
    for (const token of ["--z-base", "--z-sticky", "--z-panel", "--z-dock", "--z-popover", "--z-modal"]) {
      expect(tokensCss).toContain(`${token}:`);
    }
    expect(tokensCss).toContain(".surface-dark {");
    expect(tokensCss).toContain("--space-bg: #202426;");
    expect(tokensCss).toContain("--space-surface: #272c2f;");
    expect(tokensCss).toContain("--space-fork-accent: #82afc9;");

    const radialCss = readFileSync(resolve(srcRoot, "styles/radial-view-transition.css"), "utf8");
    expect(radialCss).toContain('html[data-radial-transition-target="knowledge"] .brain-orb');
    expect(radialCss).not.toMatch(/^\s*\.brain-orb\s*\{[^}]*view-transition-name/m);
  });

  it("全站样式表无未定义 CSS 变量且 z-index 全部收敛至语义令牌", () => {
    const cssFiles = collectFiles(srcRoot, [".css"]);
    const tsFiles = collectFiles(srcRoot, [".ts", ".tsx"]);
    const defined = new Set<string>();
    for (const file of cssFiles) {
      const text = readFileSync(file, "utf8");
      for (const m of text.matchAll(/(--[a-zA-Z0-9-]+)\s*:/g)) defined.add(m[1]!);
    }
    for (const file of tsFiles) {
      const text = readFileSync(file, "utf8");
      for (const m of text.matchAll(/["'](--[a-zA-Z0-9-]+)["']/g)) defined.add(m[1]!);
    }

    const undefinedRefs: string[] = [];
    const numericZIndex: string[] = [];
    for (const file of cssFiles) {
      const rel = relative(srcRoot, file).replace(/\\/g, "/");
      const text = readFileSync(file, "utf8");
      for (const m of text.matchAll(/var\((--[a-zA-Z0-9-]+)/g)) {
        if (!defined.has(m[1]!)) undefinedRefs.push(`${rel}: ${m[1]}`);
      }
      if (!rel.endsWith("radial-view-transition.css")) {
        for (const m of text.matchAll(/z-index\s*:\s*-?\d+/g)) {
          numericZIndex.push(`${rel}: ${m[0]}`);
        }
      }
    }
    expect(undefinedRefs).toEqual([]);
    expect(numericZIndex).toEqual([]);
  });

  it("reading-surface.css 不限制 .reading 最大宽度", () => {
    const readingRule = readingCss.match(/(?:^|\r?\n)\.reading\s*\{([^}]*)\}/m)?.[1] ?? "";
    expect(readingRule).not.toMatch(/max-width:\s*var\(--measure\)/);
  });
});

describe("研究图谱纸墨样式与视觉参数（map-fullscreen.css）", () => {
  it("连线粗细与标题透明度直接从用户视觉变量派生，并编码双正式关系", () => {
    const edgeRule = mapCss.match(/(?:^|\r?\n)\.global-map__edge\s*\{([^}]*)\}/m)?.[1] ?? "";
    expect(edgeRule).toMatch(/stroke-width:\s*var\(--global-map-line-width/);

    const forkEdgeRule = mapCss.match(/(?:^|\r?\n)\.global-map__edge--fork\s*\{([^}]*)\}/m)?.[1] ?? "";
    expect(forkEdgeRule).toMatch(/stroke:\s*var\(--fork-edge\)/);
    expect(forkEdgeRule).toMatch(/stroke-dasharray:\s*5 3/);

    const titleRule = mapCss.match(/(?:^|\r?\n)\.global-map__node-title\s*\{([^}]*)\}/m)?.[1] ?? "";
    expect(titleRule).toMatch(/opacity:\s*var\(--global-map-title-opacity/);

    expect(mapCss).not.toMatch(/concept-reference|#2a78d6|--color-user/);
  });
});

describe("Markdown 列表间距", () => {
  it("折叠 AST 结构性空白，显式换行交给语义 br 节点", () => {
    const rootRule = markdownCss.match(/(?:^|\r?\n)\.markdown-content\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(rootRule).toMatch(/white-space:\s*normal/);
  });

  it("列表项无机械 margin，只有真实多段和嵌套列表获得关系型间距", () => {
    const itemRule = markdownCss.match(/\.markdown-content :where\(li\)\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(itemRule).toMatch(/margin:\s*0/);
    expect(markdownCss).toMatch(/\.markdown-content :where\(li > p\)\s*\{\s*margin:\s*0/);
    expect(markdownCss).toMatch(/\.markdown-content :where\(li > p \+ p\)\s*\{\s*margin-top:\s*var\(--markdown-space-flow\)/);
    expect(markdownCss).toMatch(/\.markdown-content :where\(li > ul, li > ol\)\s*\{\s*margin:\s*var\(--markdown-space-tight\) 0 0/);
  });
});
