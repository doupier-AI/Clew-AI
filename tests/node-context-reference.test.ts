import assert from "node:assert/strict";
import test from "node:test";
import { referenceReadingContext } from "@clew/api";

test("referenceReadingContext extracts bounded local window around selected block without leaking the entire document", () => {
  const farAway = "无关的远处段落内容，不应进入弹窗局部语境。".repeat(30);
  const full = [
    farAway,
    "紧邻上一段：介绍注意力机制的基本背景。",
    "目标段落：KV Cache 通过复用静态前缀显著降低首字延迟。",
    "紧邻下一段：因此系统提示词应跨轮保持字节不变。",
    "末尾远处噪声。".repeat(30),
  ].join("\n\n");

  const startOffset = full.indexOf("KV Cache");
  const excerpt = referenceReadingContext(full, startOffset, startOffset + "KV Cache".length);
  assert.ok(excerpt.includes("KV Cache 通过复用静态前缀"));
  assert.ok(excerpt.includes("紧邻上一段"));
  assert.ok(excerpt.includes("紧邻下一段"));
  assert.equal(excerpt.includes("无关的远处段落内容"), false, "local context must not leak entire full article");
  assert.equal(excerpt.includes("末尾远处噪声"), false);
});
