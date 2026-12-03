import { DatabaseSync } from "node:sqlite";

/** Read only after the website has drained. Local outbox evidence wins over a stale audit projection. */
export function readProbeUsage(databasePath, auditPath, testRunId) {
  const local = new DatabaseSync(databasePath, { readOnly: true });
  let requests, pendingAuditEvents;
  try {
    requests = local.prepare("SELECT payload FROM website_physical_requests").all()
      .map(row => JSON.parse(row.payload)).filter(row => row.testRunId === testRunId);
    pendingAuditEvents = local.prepare("SELECT COUNT(*) AS count FROM website_usage_outbox WHERE collected_at IS NULL").get().count;
  } finally { local.close(); }
  let auditAvailable = false, audit;
  try {
    audit = new DatabaseSync(auditPath, { readOnly: true });
    const merged = new Map(audit.prepare("SELECT payload FROM usage_requests WHERE test_run_id=?").all(testRunId)
      .map(row => { const value = JSON.parse(row.payload); return [value.physicalRequestId, value]; }));
    for (const request of requests) {
      const previous = merged.get(request.physicalRequestId);
      if (!previous || (request.revision ?? 0) >= (previous.revision ?? 0)) merged.set(request.physicalRequestId, request);
    }
    requests = [...merged.values()]; auditAvailable = true;
  } catch { /* Retain the local database until collection can be retried. */ }
  finally { audit?.close(); }
  return { requests, pendingAuditEvents, auditAvailable };
}
