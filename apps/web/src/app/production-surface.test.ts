import { describe, expect, it } from "vitest";
import { PRODUCTION_ROUTE_PATHS } from "./production-surface";

describe("正式产品表面矩阵", () => {
  it("包含聊天、文档阅读、图谱、标记、知识云与设置入口", () => {
    expect(PRODUCTION_ROUTE_PATHS).toEqual([
      "/",
      "/research/new",
      "/documents/new",
      "/nodes/:nodeId/documents/:documentId",
      "/research/:sessionId",
      "/nodes/:nodeId",
      "/map",
      "/marks",
      "/knowledge",
      "/archive",
      "/trash",
      "/run-records",
      "/run-records/:runId",
      "/settings/ai-model",
      "/settings/:section",
      "/admin",
    ]);
  });
});
