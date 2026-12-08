import { randomUUID } from "node:crypto";
import { DocumentParseError, type DocumentParser } from "../document-parser.js";
import type { WebsiteBilling } from "./billing.js";

export function meterDocumentParser(parser: DocumentParser, billing: WebsiteBilling, userId: string): DocumentParser {
  return { providerId: parser.providerId, async parse(input) {
    const operationId = randomUUID(), createdAt = new Date().toISOString();
    const identity = { userId, workflowRunId: input.taskId ?? input.attachment.id, workflowStepId: input.attachment.id,
      purpose: "document_parsing", fundingSource: "infrastructure", connectionId: parser.providerId ?? "document-parser",
      authorizationChannel: parser.providerId === "mineru-api" ? "api_key" : "local_process" };
    let event = { ...identity, physicalRequestId: operationId, requestedModel: parser.providerId ?? "document-parser", recordKind: "parser_operation", createdAt,
      status: "started", amountBasis: parser.providerId === "mineru-local" ? "local_compute" : "unknown_price" };
    const admission = billing.admitParserOperation(userId, parser.providerId, event);
    if (!admission.allowed) {
      throw new DocumentParseError(admission.message, { retryable: admission.retryable });
    }
    try {
      const result = await parser.parse({ ...input, audit: http => {
        input.audit?.(http);
        billing.recordServiceOperation({ ...identity, ...http, requestedModel: "mineru-api-http", recordKind: "http", parentOperationId: operationId, amountBasis: "included_in_parser_task" });
      } });
      event = { ...event, status: "completed", requestedModel: result.parser.provider,
        amountBasis: result.parser.provider === "mineru-local" ? "local_compute" : "unknown_price" };
      return result;
    } catch (error) {
      // 未真正发起解析或远端明确拒绝前标记 rejected，避免无效配置错误白占解析次数。
      if (error instanceof DocumentParseError && !error.retryable) {
        event = { ...event, status: "rejected" };
      }
      throw error;
    } finally {
      billing.recordServiceOperation({ ...event, status: event.status === "started" ? "unknown" : event.status,
        completedAt: new Date().toISOString(), durationMs: Date.now() - Date.parse(createdAt) });
    }
  } };
}
