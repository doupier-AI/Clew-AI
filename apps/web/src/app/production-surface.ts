/**
 * 当前正式产品表面的唯一入口矩阵。
 */
export const PRODUCTION_ROUTE_PATHS = [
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
] as const;
