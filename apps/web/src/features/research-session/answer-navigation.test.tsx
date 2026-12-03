import { describe, expect, it } from "vitest";
import { MarkdownContent } from "../../components/MarkdownContent";
import { render } from "@testing-library/react";
import { answerHeadingNavigation, answerTurnItems } from "./answer-navigation";
import { makeMessage } from "../../test/fakes";

describe("正文目录与轮次导航派生", () => {
  it.each([
    "```md\ncode\n\n## fake\n\ntail\n```\n\n# real",
    "```md\ncode\n\n## fake\n\ntail\n\n# fake2",
    "前言\n```md\ncode\n\n## fake\ntail\n```\n\n# real",
    "    ## indented fake\n\n# real",
    "    code\n\n    ## indented fake\n\n# real",
    "\t## indented fake\n\n# real",
  ])("完整 AST 识别围栏范围，代码段不能因段落边界变成标题：%s", (content) => {
    const items = answerHeadingNavigation({ id: "one", content }).items;
    expect(items.map((item) => item.title)).toEqual(content.endsWith("# real") ? ["real"] : []);
  });

  it("只识别实际 Markdown 标题，保留层级并隔离重复标题、消息和正文版本", () => {
    const content = "# 重复\n\n```md\n\n## 伪标题\n\n```\n\n> ### 引用标题\n\n| 表 | 值 |\n|---|---|\n| # 非标题 | 数据 |\n\n## 重复\n紧随正文\n\nSetext\n======";
    const first = answerHeadingNavigation({ id: "one", content });
    expect(first.items.map(({ title, level }) => [title, level])).toEqual([["重复", 1], ["引用标题", 3], ["重复", 2], ["Setext", 1]]);
    expect(new Set(first.items.map((item) => item.id)).size).toBe(4);
    const second = answerHeadingNavigation({ id: "two", content });
    expect(second.items.every((item) => !first.items.some((old) => old.id === item.id))).toBe(true);
    const regenerated = answerHeadingNavigation({ id: "one", content: content + "\n\n新正文" });
    expect(regenerated.versionId).not.toBe(first.versionId);
    expect(answerHeadingNavigation({ id: "one", content }).items).toEqual(first.items);

    const rendered = render(
      <MarkdownContent text={content} headingAnchors={first.anchorsFor(0)} headingLinks={first.links} />,
    );
    expect(rendered.container.querySelectorAll("h1,h2,h3,h4,h5,h6").length).toBeGreaterThanOrEqual(4);
  });

  it("answerTurnItems 按 user/assistant 成对配对生成轮次导航项", () => {
    const items = answerTurnItems([
      makeMessage({ id: "u1", role: "user", content: "第一问" }),
      makeMessage({ id: "a1", role: "assistant", content: "第一答" }),
      makeMessage({ id: "u2", role: "user", content: "第二问" }),
      makeMessage({ id: "a2", role: "assistant", content: "第二答" }),
    ]);
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ anchorMessageId: "u1", messageId: "a1", excerpt: "第一问" });
    expect(items[1]).toMatchObject({ anchorMessageId: "u2", messageId: "a2", excerpt: "第二问" });
  });
});
