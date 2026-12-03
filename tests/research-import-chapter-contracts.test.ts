import assert from "node:assert/strict";
import test from "node:test";
import {
  IMPORT_CHAPTER_MAX_COUNT,
  IMPORT_CHAPTER_TITLE_MAX_CHARACTERS,
  attachResearchChapterLocations,
  deriveImportRuleChapters,
  type ResearchContentBlock,
} from "@clew/capture-contracts";

function block(ordinal: number, text: string, anchor: ResearchContentBlock["anchor"]): ResearchContentBlock {
  return { id: `b${ordinal}`, ordinal, text, anchor };
}

function textBlocks(paragraphs: string[]): ResearchContentBlock[] {
  return paragraphs.map((text, ordinal) => block(ordinal, text, { kind: "text", startLine: 1, endLine: 1, exact: text }));
}

function markdownHeadingBlocks(titles: string[]): ResearchContentBlock[] {
  const blocks: ResearchContentBlock[] = [];
  titles.forEach((title, index) => {
    blocks.push(block(index * 2, `## ${title}`, { kind: "markdown", startLine: index * 2 + 1, endLine: index * 2 + 1, blockType: "heading", heading: title, exact: `## ${title}` }));
    blocks.push(block(index * 2 + 1, `第${index + 1}章正文段落。`, { kind: "markdown", startLine: index * 2 + 2, endLine: index * 2 + 2, blockType: "paragraph", heading: title, exact: "正文" }));
  });
  return blocks;
}

test("deriveImportRuleChapters 空快照与无文本返回空数组", () => {
  assert.deepEqual(deriveImportRuleChapters([]), []);
  assert.deepEqual(deriveImportRuleChapters(textBlocks(["", "  "])), []);
});

test("deriveImportRuleChapters 原文标题块成为章节锚点", () => {
  const blocks = markdownHeadingBlocks(["绪论", "方法", "结论"]);
  const chapters = deriveImportRuleChapters(blocks);
  assert.deepEqual(chapters.map((chapter) => chapter.title), ["绪论", "方法", "结论"]);
  assert.deepEqual(chapters.map((chapter) => chapter.blockOrdinal), [0, 2, 4]);
  assert.deepEqual(chapters.map((chapter) => chapter.ordinal), [0, 1, 2]);
});

test("旧章节锚点可从快照惰性派生稳定位置而不复制正文事实", () => {
  const blocks = textBlocks(["重复段落", "重复段落"]);
  const chapters = attachResearchChapterLocations({ id: "snapshot-v1", blocks }, [
    { ordinal: 0, title: "第二处", blockOrdinal: 1 },
  ]);
  assert.deepEqual(chapters[0]?.location, {
    contentId: "b1",
    bodyVersionId: "snapshot-v1",
    sourceRange: { startOffset: 0, endOffset: 4 },
    exact: "重复段落",
  });
});

test("deriveImportRuleChapters 标题过多时均匀抽样且保留首尾", () => {
  const titles = Array.from({ length: IMPORT_CHAPTER_MAX_COUNT * 2 }, (_, index) => `标题${index}`);
  const chapters = deriveImportRuleChapters(markdownHeadingBlocks(titles));
  assert.ok(chapters.length <= IMPORT_CHAPTER_MAX_COUNT);
  assert.equal(chapters[0].title, "标题0");
  assert.equal(chapters[chapters.length - 1].title, `标题${titles.length - 1}`);
  const ordinals = chapters.map((chapter) => chapter.blockOrdinal);
  assert.deepEqual(ordinals, [...ordinals].sort((a, b) => a - b));
});

test("deriveImportRuleChapters 单一标题退化为段落结构首句锚点", () => {
  const textAnchor = (ordinal: number) => ({ kind: "text" as const, startLine: ordinal + 1, endLine: ordinal + 1, exact: `第${ordinal}段` });
  const blocks: ResearchContentBlock[] = [
    block(0, "## 唯一标题", { kind: "markdown", startLine: 1, endLine: 1, blockType: "heading", heading: "唯一标题", exact: "## 唯一标题" }),
    block(1, `第一段开头句。${"这是第一段足够长的正文。".repeat(120)}`, textAnchor(1)),
    block(2, `第二段开头句。${"这是第二段足够长的正文。".repeat(120)}`, textAnchor(2)),
  ];
  const chapters = deriveImportRuleChapters(blocks);
  assert.ok(chapters.length >= 2);
  assert.equal(chapters[0].blockOrdinal, 0);
  assert.equal(chapters[0].title, "唯一标题");
  assert.match(chapters[1].title, /第一段开头句|第二段开头句/);
});

test("deriveImportRuleChapters 无标题段落按结构均分、首句为标题、块序严格递增", () => {
  const paragraphs = Array.from({ length: 12 }, (_, index) => `第${index + 1}段开头句。这是第${index + 1}段的其余内容，${"扩展".repeat(200)}`);
  const chapters = deriveImportRuleChapters(textBlocks(paragraphs));
  assert.ok(chapters.length >= 2);
  assert.ok(chapters.length <= 8);
  assert.equal(chapters[0].blockOrdinal, 0);
  const ordinals = chapters.map((chapter) => chapter.blockOrdinal);
  assert.deepEqual(ordinals, [...ordinals].sort((a, b) => a - b));
  assert.ok(new Set(ordinals).size === ordinals.length);
  for (const chapter of chapters) {
    assert.ok(chapter.title.length >= 1 && chapter.title.length <= IMPORT_CHAPTER_TITLE_MAX_CHARACTERS + 1);
    assert.match(paragraphs[chapter.blockOrdinal], /^第\d+段开头句/);
  }
});

test("deriveImportRuleChapters 标题与首句收口到长度上限", () => {
  const longTitle = "超".repeat(IMPORT_CHAPTER_TITLE_MAX_CHARACTERS + 30);
  const chapters = deriveImportRuleChapters(markdownHeadingBlocks([longTitle, "短标题"]));
  assert.ok(chapters[0].title.length <= IMPORT_CHAPTER_TITLE_MAX_CHARACTERS);
  assert.ok(chapters[0].title.endsWith("…"));
});
