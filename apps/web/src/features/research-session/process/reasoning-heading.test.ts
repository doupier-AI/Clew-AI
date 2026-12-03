import { describe, expect, it } from "vitest";
import { extractLiveReasoningHeading } from "./reasoning-heading";

describe("extractLiveReasoningHeading", () => {
  it("waits for newline closure during streaming so half-word bold chunks never flash", () => {
    expect(extractLiveReasoningHeading("**检查", false)).toBeUndefined();
    expect(extractLiveReasoningHeading("**检查条件**", false)).toBeUndefined();
    expect(extractLiveReasoningHeading("**检查条件**\n", false)).toBe("检查条件");
    // Only when completed is the final un-terminated line inspected.
    expect(extractLiveReasoningHeading("**检查条件**", true)).toBe("检查条件");
    expect(extractLiveReasoningHeading("**检查", true)).toBeUndefined();
  });

  it("ignores inline bold prefixes like **注意**：正文 and multi-bold prose lines", () => {
    expect(extractLiveReasoningHeading("**注意**：正文内容在这里继续展开。\n", false)).toBeUndefined();
    expect(extractLiveReasoningHeading("**注意**：正文", true)).toBeUndefined();
    expect(extractLiveReasoningHeading("**A** 和 **B** 需要对比\n", false)).toBeUndefined();
    expect(extractLiveReasoningHeading("**A** 和 **B**\n", false)).toBeUndefined();
  });

  it("ignores headings and numbered lines inside fenced code blocks (``` and ~~~)", () => {
    const pyCode = [
      "```python",
      "# comment inside python code",
      "## another comment",
      "**not a bold heading**",
      "1. fake section",
      "```",
      "",
    ].join("\n");
    expect(extractLiveReasoningHeading(pyCode, false)).toBeUndefined();
    expect(extractLiveReasoningHeading(pyCode, true)).toBeUndefined();

    const tildeCode = [
      "### 真实小节",
      "~~~bash",
      "# shell comment",
      "~~~",
      "",
    ].join("\n");
    expect(extractLiveReasoningHeading(tildeCode, false)).toBe("真实小节");

    // Unclosed code fence during live streaming still suppresses inner comments.
    const unclosedFence = "### 开始分析\n```ts\n# inner comment\n";
    expect(extractLiveReasoningHeading(unclosedFence, false)).toBe("开始分析");
  });

  it("extracts short numbered sections while filtering long or sentence-like list prose", () => {
    expect(extractLiveReasoningHeading("8. 未解问题\n", false)).toBe("8. 未解问题");
    expect(extractLiveReasoningHeading("2、核心原理\n", false)).toBe("2、核心原理");
    expect(extractLiveReasoningHeading("1.2 边界条件核验\n", false)).toBe("1.2 边界条件核验");
    expect(extractLiveReasoningHeading("三、方案对比\n", false)).toBe("三、方案对比");

    // >36 characters numbered prose -> filtered out
    const longNumbered = "1. 这是一条明显超过三十六个字符限制的普通编号列表散文用来描述复杂的背景与过程\n";
    expect(extractLiveReasoningHeading(longNumbered, false)).toBeUndefined();

    // Sentence/clause punctuation in numbered list items -> filtered out
    expect(extractLiveReasoningHeading("1. 先检查缓存键，再校验顺序。\n", false)).toBeUndefined();
    expect(extractLiveReasoningHeading("2. 为什么要这样做？\n", false)).toBeUndefined();
    expect(extractLiveReasoningHeading("3. 这一点非常关键！\n", false)).toBeUndefined();
    expect(extractLiveReasoningHeading("4. 第一项条件；第二项条件\n", false)).toBeUndefined();
    expect(extractLiveReasoningHeading("5. Check cache key, then validate.\n", false)).toBeUndefined();
  });

  it("extracts Markdown headings, handles CRLF, and returns the latest closed heading", () => {
    const stream = [
      "先通读一遍用户问题，确认需要回答的核心重点。",
      "### 拆解问题维度",
      "这里是一段普通思考散文，没有结构化标题。",
      "**核对区间并集算法**",
      "正在验证并发工具重叠边界...",
      "### 半截未闭合标题",
    ].join("\r\n");

    // While streaming, the trailing unclosed line is skipped; latest closed heading wins.
    expect(extractLiveReasoningHeading(stream, false)).toBe("核对区间并集算法");
    // Once completed, the final closed-form Markdown heading is recognized.
    expect(extractLiveReasoningHeading(stream, true)).toBe("半截未闭合标题");
  });

  it("strips light inline markdown inside headings and returns undefined for pure prose", () => {
    expect(extractLiveReasoningHeading("## **`KV Cache`** 前缀稳定性：\n", false)).toBe(
      "KV Cache 前缀稳定性",
    );
    expect(
      extractLiveReasoningHeading(
        "用户问的是两个概念的差异，我先回忆一下定义，再检查有没有最新变化。\n另外还要确保不编造出处。\n",
        true,
      ),
    ).toBeUndefined();
    expect(extractLiveReasoningHeading("- 无序列表条目不应作为标题\n", true)).toBeUndefined();
  });
});
