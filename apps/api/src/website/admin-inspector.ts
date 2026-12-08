import { lstat } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import type {
  AdminAuditSessionSummary,
  AdminGlobalSearchResult,
  AdminSessionTreeExplanation,
  AdminSessionTreeNode,
  AdminSessionTreeResponse,
  AdminSessionTreeTurn,
  AdminUserProfileResponse,
  TelemetryAnomalyFlag,
  TelemetryEventType,
  TelemetryFundingSource,
  TelemetryTurnStatus,
} from "@clew/capture-contracts";
import { defaultDataPaths } from "../store.js";
import { WebsiteError, type WebsiteAccount, type WebsiteAccounts } from "./accounts.js";
import { MONEY_SCALE, type WebsiteBilling } from "./billing.js";
import type { WebsiteRuntimes } from "./runtimes.js";
import {
  DEFAULT_SLOW_LATENCY_MS,
  DEFAULT_SLOW_TTFT_MS,
  PROMPT_MAX_BYTES,
  RESPONSE_MAX_BYTES,
  formatMaskedAccountLabel,
  maskInlineEmails,
  sanitizeAuditMultilineText,
  sanitizeAuditText,
  summarizePrunedPrompt,
  type TelemetryTurnInput,
  type WebsiteTelemetry,
} from "./telemetry.js";

const MAX_TREE_NODES = 200;
const MAX_TREE_MESSAGES = 600;
const MAX_TREE_EXPLANATIONS = 300;

function safeJsonParse(raw: string | null | undefined): Record<string, any> | null {
  if (typeof raw !== "string" || !raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, any>)
      : null;
  } catch {
    return null;
  }
}

function safeDurationMs(startIso: string | null | undefined, endIso: string | null | undefined): number | null {
  if (!startIso || !endIso) return null;
  const s = Date.parse(startIso);
  const e = Date.parse(endIso);
  if (!Number.isFinite(s) || !Number.isFinite(e) || e < s) return null;
  return Math.round(e - s);
}

function resolveNodeKind(nodeId: string, sessionId: string, nodeJson: Record<string, any> | null): "root" | "focus" | "fork" | "divergent" {
  const raw = nodeJson?.nodeKind;
  if (raw === "root" || raw === "focus" || raw === "fork" || raw === "divergent") return raw;
  if (nodeJson?.forkOrigin) return "fork";
  if (!nodeJson?.parentNodeId && nodeId === sessionId) return "root";
  if (nodeJson?.originSelectionId) return "focus";
  return nodeId === sessionId ? "root" : "divergent";
}

function resolveFundingFromPhysical(rows: Array<Record<string, any>>): TelemetryFundingSource {
  for (const r of rows) {
    if (r.fundingSource === "platform" || r.fundingSource === "personal" || r.fundingSource === "subscription") {
      return r.fundingSource;
    }
  }
  return "unknown";
}

function summarizePhysicalForTask(
  rows: Array<Record<string, any>>,
  attemptStartIso?: string | null,
): {
  physicalRequestIds: string[];
  fundingSource: TelemetryFundingSource;
  firstByteAt: string | null;
  tokenSummary: AdminSessionTreeTurn["tokenSummary"];
} {
  if (rows.length === 0) {
    return { physicalRequestIds: [], fundingSource: "unknown", firstByteAt: null, tokenSummary: null };
  }
  const physicalRequestIds = rows
    .map((r) => (typeof r.physicalRequestId === "string" ? r.physicalRequestId : ""))
    .filter(Boolean);
  const fundingSource = resolveFundingFromPhysical(rows);
  let candidateRows = rows;
  if (attemptStartIso) {
    const startMs = Date.parse(attemptStartIso);
    if (Number.isFinite(startMs)) {
      const filtered = rows.filter((r) => {
        const ts = typeof r.createdAt === "string" ? Date.parse(r.createdAt) : Number.NaN;
        return Number.isFinite(ts) && ts >= startMs - 1_000;
      });
      if (filtered.length > 0) candidateRows = filtered;
    }
  }
  const firstByteAt = candidateRows
    .map((r) => (typeof r.firstByteAt === "string" ? r.firstByteAt : null))
    .filter((v): v is string => Boolean(v))
    .sort()[0] ?? null;

  let inputTokens = 0;
  let cacheHitTokens = 0;
  let outputTokens = 0;
  let userChargedCny = 0;
  let supplierSpendCny = 0;
  let hasTokens = false;

  for (const r of rows) {
    if (r.usage && typeof r.usage === "object") {
      hasTokens = true;
      inputTokens += typeof r.usage.inputTokens === "number" ? r.usage.inputTokens : 0;
      cacheHitTokens += typeof r.usage.inputCacheHitTokens === "number" ? r.usage.inputCacheHitTokens : 0;
      outputTokens += typeof r.usage.outputTokens === "number" ? r.usage.outputTokens : 0;
    }
    if (typeof r.userChargedCny === "number" && Number.isFinite(r.userChargedCny)) {
      userChargedCny += r.userChargedCny;
    }
    const sup = r.supplierBilledAmount?.cny ?? r.supplierUsageAmount?.cny;
    const supNum = sup !== undefined ? Number(sup) : 0;
    if (Number.isFinite(supNum) && supNum > 0) supplierSpendCny += supNum;
  }

  return {
    physicalRequestIds,
    fundingSource,
    firstByteAt,
    tokenSummary: hasTokens || userChargedCny > 0 || supplierSpendCny > 0
      ? {
          inputTokens,
          cacheHitTokens,
          outputTokens,
          userChargedCny: Math.round(userChargedCny * 1_000_000) / 1_000_000,
          supplierSpendCny: Math.round(supplierSpendCny * 1_000_000) / 1_000_000,
        }
      : null,
  };
}

type ShortLivedDbResult<T> =
  | { kind: "ok"; value: T }
  | { kind: "missing" }
  | { kind: "error"; error: unknown };

/** Open a user's clew.sqlite strictly read-only with bounded memory, distinguishing missing DB from real open/query errors. */
async function withShortLivedUserReadDbDetailed<T>(
  runtimes: WebsiteRuntimes,
  account: WebsiteAccount,
  fn: (db: DatabaseSync, tables: Set<string>) => T,
): Promise<ShortLivedDbResult<T>> {
  if (account.status === "deleted" || account.status === "deleting") return { kind: "missing" };
  let userDir: string;
  try {
    userDir = runtimes.directory(account);
  } catch (error) {
    return { kind: "error", error };
  }
  const dirInfo = await lstat(userDir).catch(() => undefined);
  if (!dirInfo) return { kind: "missing" };
  if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) return { kind: "error", error: new Error("invalid user directory") };
  const dbPath = defaultDataPaths(userDir).database;
  const dbInfo = await lstat(dbPath).catch(() => undefined);
  if (!dbInfo) return { kind: "missing" };
  if (dbInfo.isSymbolicLink() || !dbInfo.isFile()) return { kind: "error", error: new Error("invalid user database path") };

  let userDb: DatabaseSync | undefined;
  try {
    userDb = new DatabaseSync(dbPath, { readOnly: true, timeout: 3000 });
    userDb.exec("PRAGMA query_only = ON; PRAGMA cache_size = -1000; PRAGMA mmap_size = 0;");
    const tables = new Set(
      (userDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>)
        .map((r) => r.name),
    );
    return { kind: "ok", value: fn(userDb, tables) };
  } catch (error) {
    return { kind: "error", error };
  } finally {
    try {
      userDb?.close();
    } catch {
      // Ignore close error on already-failed handle.
    }
  }
}

/** Open a user's clew.sqlite strictly read-only with bounded memory, bypassing the 8-slot WebsiteRuntimes LRU pool. */
async function withShortLivedUserReadDb<T>(
  runtimes: WebsiteRuntimes,
  account: WebsiteAccount,
  fn: (db: DatabaseSync, tables: Set<string>) => T,
): Promise<T | null> {
  const res = await withShortLivedUserReadDbDetailed(runtimes, account, fn);
  return res.kind === "ok" ? res.value : null;
}

export async function inspectAdminUserProfile(deps: {
  accounts: WebsiteAccounts;
  billing: WebsiteBilling;
  telemetry: WebsiteTelemetry;
  runtimes: WebsiteRuntimes;
  userId: string;
}): Promise<AdminUserProfileResponse> {
  const userId = deps.userId.trim();
  if (!userId || userId.length > 128) {
    throw new WebsiteError(400, "invalid_request", "userId 参数无效。");
  }
  const account = deps.accounts.get(userId);
  if (!account) {
    throw new WebsiteError(404, "not_found", "目标账号不存在。");
  }
  const db = deps.accounts.database;

  const accRow = db.prepare(`
    SELECT
      a.user_id AS userId,
      a.role,
      a.status,
      a.created_at AS createdAt,
      COALESCE(a.has_personal_provider, 0) AS hasPersonalProvider,
      CASE WHEN a.status NOT IN ('deleted','deleting') AND u.emailVerified THEN u.email ELSE NULL END AS email,
      CASE
        WHEN a.status IN ('deleted','deleting') THEN 'deleted'
        WHEN u.emailVerified THEN 'email'
        ELSE 'guest'
      END AS accountType
    FROM website_accounts a
    LEFT JOIN "user" u ON u.id = a.user_id
    WHERE a.user_id = ?
  `).get(userId) as {
    userId: string;
    role: "user" | "admin";
    status: "active" | "disabled" | "deleting" | "deleted";
    createdAt: string;
    hasPersonalProvider: number;
    email: string | null;
    accountType: "email" | "guest" | "deleted";
  };

  const callMeta = db.prepare(`
    SELECT MAX(CASE WHEN is_test = 0 THEN created_at END) AS lastActiveAt
    FROM website_calls WHERE user_id = ?
  `).get(userId) as { lastActiveAt: string | null } | undefined;

  let activeSessionsCount = 0;
  let latestSessionUpdatedAt: string | null = null;
  const hasSessionTable = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='session' LIMIT 1").get());
  if (hasSessionTable) {
    const sessRow = db.prepare(
      'SELECT COUNT(*) AS cnt, MAX("updatedAt") AS latest FROM "session" WHERE "userId" = ?',
    ).get(userId) as { cnt: number; latest: string | null } | undefined;
    activeSessionsCount = sessRow?.cnt ?? 0;
    latestSessionUpdatedAt = sessRow?.latest ?? null;
  }

  const delRow = db.prepare(
    "SELECT created_at AS createdAt, completed_at AS completedAt FROM website_deletions WHERE user_id = ?",
  ).get(userId) as { createdAt: string; completedAt: string | null } | undefined;

  const wallet = deps.billing.view(userId);

  const grantRow = db.prepare(`
    SELECT
      decision,
      granted_micro_cny AS grantedMicro,
      pow_difficulty AS powDifficulty,
      device_nonce_hmac AS deviceHmac,
      fingerprint_hmac AS fpHmac,
      created_at AS createdAt
    FROM website_trial_grants
    WHERE user_id = ?
  `).get(userId) as {
    decision: string;
    grantedMicro: number;
    powDifficulty: number;
    deviceHmac: string | null;
    fpHmac: string | null;
    createdAt: string;
  } | undefined;

  const inviteRow = db.prepare(`
    SELECT
      ic.invite_id AS inviteId,
      inv.label AS inviteLabel,
      inv.code_prefix AS codePrefix,
      ic.granted_micro_cny AS grantedMicro,
      ic.created_at AS claimedAt
    FROM website_invite_claims ic
    JOIN website_invites inv ON inv.id = ic.invite_id
    WHERE ic.user_id = ?
    ORDER BY ic.created_at DESC
    LIMIT 1
  `).get(userId) as {
    inviteId: string;
    inviteLabel: string;
    codePrefix: string;
    grantedMicro: number;
    claimedAt: string;
  } | undefined;

  const emailBonusRow = db.prepare(`
    SELECT granted_micro_cny AS grantedMicro, created_at AS claimedAt
    FROM website_email_bonus_claims
    WHERE user_id = ?
    LIMIT 1
  `).get(userId) as { grantedMicro: number; claimedAt: string } | undefined;

  // Find related accounts sharing same device_nonce_hmac or fingerprint_hmac
  const relatedMap = new Map<string, { matchDevice: boolean; matchFp: boolean }>();
  if (grantRow?.deviceHmac) {
    const devRows = db.prepare(
      "SELECT user_id FROM website_trial_grants WHERE device_nonce_hmac = ? AND user_id != ? LIMIT 30",
    ).all(grantRow.deviceHmac, userId) as Array<{ user_id: string }>;
    for (const r of devRows) {
      const entry = relatedMap.get(r.user_id) ?? { matchDevice: false, matchFp: false };
      entry.matchDevice = true;
      relatedMap.set(r.user_id, entry);
    }
  }
  if (grantRow?.fpHmac) {
    const fpRows = db.prepare(
      "SELECT user_id FROM website_trial_grants WHERE fingerprint_hmac = ? AND user_id != ? LIMIT 30",
    ).all(grantRow.fpHmac, userId) as Array<{ user_id: string }>;
    for (const r of fpRows) {
      const entry = relatedMap.get(r.user_id) ?? { matchDevice: false, matchFp: false };
      entry.matchFp = true;
      relatedMap.set(r.user_id, entry);
    }
  }

  const relatedAccounts: AdminUserProfileResponse["relatedAccounts"] = [];
  if (relatedMap.size > 0) {
    const ids = [...relatedMap.keys()];
    const placeholders = ids.map(() => "?").join(", ");
    const relRows = db.prepare(`
      SELECT
        a.user_id AS userId,
        a.status,
        a.created_at AS createdAt,
        CASE WHEN a.status NOT IN ('deleted','deleting') AND u.emailVerified THEN u.email ELSE NULL END AS email,
        CASE
          WHEN a.status IN ('deleted','deleting') THEN 'deleted'
          WHEN u.emailVerified THEN 'email'
          ELSE 'guest'
        END AS accountType,
        COALESCE(w.charged, 0) AS spentMicro,
        COALESCE(c.cnt, 0) AS requestCount
      FROM website_accounts a
      LEFT JOIN "user" u ON u.id = a.user_id
      LEFT JOIN website_wallets w ON w.user_id = a.user_id
      LEFT JOIN (
        SELECT user_id, COUNT(CASE WHEN is_test = 0 THEN 1 END) AS cnt FROM website_calls WHERE user_id IN (${placeholders}) GROUP BY user_id
      ) c ON c.user_id = a.user_id
      WHERE a.user_id IN (${placeholders})
      ORDER BY a.created_at DESC
    `).all(...ids, ...ids) as Array<{
      userId: string;
      status: string;
      createdAt: string;
      email: string | null;
      accountType: "email" | "guest" | "deleted";
      spentMicro: number;
      requestCount: number;
    }>;
    for (const r of relRows) {
      const m = relatedMap.get(r.userId)!;
      relatedAccounts.push({
        userId: r.userId,
        email: r.email,
        accountLabel: formatMaskedAccountLabel(r.userId, r.accountType, r.email),
        accountType: r.accountType,
        status: r.status,
        createdAt: r.createdAt,
        matchType: m.matchDevice && m.matchFp ? "both" : m.matchDevice ? "device" : "fingerprint",
        spentCny: r.spentMicro / MONEY_SCALE,
        requestCount: r.requestCount,
      });
    }
  }

  const usageSummaryFull = deps.billing.userUsageSummary(userId);
  const telemetrySummary = deps.telemetry.getUserTelemetrySummary(userId);
  const recentAdjustments = deps.billing.listWalletAdjustments({ userId, limit: 30 });
  const recentBillingAdjPage = deps.billing.listBillingAdjustments({ userId, page: 1, pageSize: 20 });

  // Merge activity series from usage dailySeries + telemetry dailyTurns
  const activityByDate = new Map<string, { date: string; requests: number; turns: number; spendCny: number }>();
  for (const d of usageSummaryFull.dailySeries) {
    activityByDate.set(d.date, { date: d.date, requests: d.requests, turns: 0, spendCny: d.spendCny });
  }
  for (const [date, turns] of telemetrySummary.dailyTurns) {
    const existing = activityByDate.get(date) ?? { date, requests: 0, turns: 0, spendCny: 0 };
    existing.turns = turns;
    activityByDate.set(date, existing);
  }
  const activitySeries = [...activityByDate.values()].sort((a, b) => a.date.localeCompare(b.date));

  // Optional short-lived read-only workspace snapshot (strictly zero credentials / zero attachment contents)
  const workspaceSummary = await withShortLivedUserReadDb(deps.runtimes, account, (userDb, tables) => {
    let sessionsTotal = 0;
    let sessionsActive = 0;
    let sessionsArchived = 0;
    let sessionsTrashed = 0;
    if (tables.has("research_sessions")) {
      const sRows = userDb.prepare("SELECT status, record_json FROM research_sessions").all() as Array<{ status: string; record_json: string }>;
      sessionsTotal = sRows.length;
      for (const sr of sRows) {
        const sj = safeJsonParse(sr.record_json);
        if (sj?.trashedAt) sessionsTrashed += 1;
        else if (sr.status === "archived" || sj?.status === "archived") sessionsArchived += 1;
        else sessionsActive += 1;
      }
    }

    let nodesTotal = 0;
    const nodesByKind: Record<string, number> = { root: 0, focus: 0, fork: 0, divergent: 0 };
    if (tables.has("research_nodes")) {
      const nRows = userDb.prepare("SELECT id, session_id, record_json FROM research_nodes").all() as Array<{ id: string; session_id: string; record_json: string }>;
      nodesTotal = nRows.length;
      for (const nr of nRows) {
        const kind = resolveNodeKind(nr.id, nr.session_id, safeJsonParse(nr.record_json));
        nodesByKind[kind] = (nodesByKind[kind] ?? 0) + 1;
      }
    }

    const safeCount = (table: string, where = ""): number => {
      if (!tables.has(table)) return 0;
      const r = userDb.prepare(`SELECT COUNT(*) AS n FROM ${table} ${where}`).get() as { n: number } | undefined;
      return r?.n ?? 0;
    };

    const personalProviders: NonNullable<AdminUserProfileResponse["workspaceSummary"]>["personalProviders"] = [];
    if (tables.has("provider_profiles")) {
      const pRows = userDb.prepare("SELECT id, provider_id, enabled, record_json FROM provider_profiles").all() as Array<{
        id: string; provider_id: string; enabled: number; record_json: string;
      }>;
      for (const pr of pRows) {
        const pj = safeJsonParse(pr.record_json) ?? {};
        if (pj.managedBy === "platform") continue;
        if (!pj.credentialConfigured) continue;
        personalProviders.push({
          id: sanitizeAuditText(pr.id, 80),
          providerId: sanitizeAuditText(pr.provider_id, 64),
          displayName: sanitizeAuditText(typeof pj.displayName === "string" ? pj.displayName : pr.provider_id, 80, { maskEmails: true }),
          model: sanitizeAuditText(typeof pj.model === "string" ? pj.model : "", 120),
          enabled: pr.enabled === 1,
        });
      }
    }

    const routes: NonNullable<AdminUserProfileResponse["workspaceSummary"]>["routes"] = [];
    if (tables.has("model_purpose_routes")) {
      const rRows = userDb.prepare("SELECT purpose, profile_id, model_id FROM model_purpose_routes").all() as Array<{
        purpose: string; profile_id: string; model_id: string;
      }>;
      for (const rr of rRows) {
        routes.push({
          purpose: sanitizeAuditText(rr.purpose, 40),
          profileId: sanitizeAuditText(rr.profile_id, 80),
          modelId: sanitizeAuditText(rr.model_id, 120),
        });
      }
    }

    return {
      available: true,
      sessionsTotal,
      sessionsActive,
      sessionsArchived,
      sessionsTrashed,
      nodesTotal,
      nodesByKind,
      messagesTotal: safeCount("research_messages"),
      documentsCount: safeCount("research_documents"),
      attachmentsCount: safeCount("research_attachments"),
      marksCount: safeCount("research_later_items"),
      knowledgeUnitsCount: safeCount("memory_knowledge", "WHERE status = 'active'"),
      personalProviders,
      routes,
    };
  });

  return {
    account: {
      userId: accRow.userId,
      email: accRow.email,
      accountLabel: formatMaskedAccountLabel(accRow.userId, accRow.accountType, accRow.email),
      accountType: accRow.accountType,
      role: accRow.role,
      status: accRow.status,
      createdAt: accRow.createdAt,
      lastActiveAt: callMeta?.lastActiveAt ?? null,
      hasPersonalProvider: accRow.hasPersonalProvider === 1,
      activeSessionsCount,
      latestSessionUpdatedAt,
      deletion: delRow ? { createdAt: delRow.createdAt, completedAt: delRow.completedAt } : null,
    },
    wallet: {
      grantedCny: wallet.grantedCny,
      spentCny: wallet.spentCny,
      reservedCny: wallet.reservedCny,
      availableCny: wallet.availableCny,
      reconciliationPending: wallet.reconciliationPending,
      platformAvailable: wallet.platformAvailable,
    },
    antiAbuse: grantRow
      ? {
          decision: grantRow.decision,
          grantedCny: grantRow.grantedMicro / MONEY_SCALE,
          powDifficulty: grantRow.powDifficulty,
          deviceTag: grantRow.deviceHmac ? grantRow.deviceHmac.slice(0, 6) : null,
          fingerprintTag: grantRow.fpHmac ? grantRow.fpHmac.slice(0, 6) : null,
          createdAt: grantRow.createdAt,
        }
      : null,
    inviteClaim: inviteRow
      ? {
          inviteId: inviteRow.inviteId,
          inviteLabel: inviteRow.inviteLabel,
          codePrefix: inviteRow.codePrefix,
          grantedCny: inviteRow.grantedMicro / MONEY_SCALE,
          claimedAt: inviteRow.claimedAt,
        }
      : null,
    emailBonus: emailBonusRow
      ? {
          grantedCny: emailBonusRow.grantedMicro / MONEY_SCALE,
          claimedAt: emailBonusRow.claimedAt,
        }
      : null,
    relatedAccounts,
    usageSummary: {
      totalRequests: usageSummaryFull.totalRequests,
      completedRequests: usageSummaryFull.completedRequests,
      failedRequests: usageSummaryFull.failedRequests,
      platformRequests: usageSummaryFull.platformRequests,
      personalRequests: usageSummaryFull.personalRequests,
      subscriptionRequests: usageSummaryFull.subscriptionRequests,
      infraRequests: usageSummaryFull.infraRequests,
      totalSupplierSpendCny: usageSummaryFull.totalSupplierSpendCny,
      totalUserChargedCny: usageSummaryFull.totalUserChargedCny,
      totalInputTokens: usageSummaryFull.totalInputTokens,
      totalCacheHitTokens: usageSummaryFull.totalCacheHitTokens,
      totalOutputTokens: usageSummaryFull.totalOutputTokens,
      weightedCacheHitRate: usageSummaryFull.weightedCacheHitRate,
      byPurpose: usageSummaryFull.byPurpose,
      byModel: usageSummaryFull.byModel,
    },
    workspaceSummary,
    recentAdjustments: recentAdjustments.map((adj) => ({
      id: adj.id,
      adminUserId: adj.adminUserId,
      deltaCny: adj.deltaCny,
      beforeGrantedCny: adj.beforeGrantedCny,
      afterGrantedCny: adj.afterGrantedCny,
      reason: adj.reason,
      createdAt: adj.createdAt,
    })),
    recentBillingAdjustments: recentBillingAdjPage.items.map((adj) => ({
      id: adj.id,
      requestId: adj.requestId,
      kind: adj.kind,
      reference: adj.reference,
      amountCny: adj.amountCny,
      createdAt: adj.createdAt,
    })),
    featureAdoption: telemetrySummary.featureAdoption,
    activitySeries,
  };
}

/**
 * 列出单个用户的全部会话（合并其 clew.sqlite 中超过 90 天的全部现存会话 + 中央遥测库中的已删会话残留）。
 */
export async function listAdminUserWorkspaceSessions(deps: {
  accounts: WebsiteAccounts;
  telemetry: WebsiteTelemetry;
  runtimes: WebsiteRuntimes;
  userId: string;
}): Promise<AdminAuditSessionSummary[]> {
  const userId = deps.userId.trim();
  const account = deps.accounts.get(userId);
  if (!account) throw new WebsiteError(404, "not_found", "目标账号不存在。");

  const accRow = deps.accounts.database.prepare(`
    SELECT a.status, u.email, COALESCE(u.emailVerified, 0) AS emailVerified
    FROM website_accounts a
    LEFT JOIN "user" u ON u.id = a.user_id
    WHERE a.user_id = ?
  `).get(userId) as { status: string; email: string | null; emailVerified: number } | undefined;

  const accountType: "email" | "guest" | "deleted" =
    account.status === "deleted" || account.status === "deleting"
      ? "deleted"
      : accRow?.emailVerified
        ? "email"
        : "guest";
  const accountLabel = formatMaskedAccountLabel(userId, accountType, accRow?.email);

  const bySession = new Map<string, AdminAuditSessionSummary>();

  // 1. Seed from telemetry sessions (captures anomalies & deleted sessions; mark hasLiveWorkspace=false until verified in clew.sqlite)
  const telPage = deps.telemetry.listSessions(deps.accounts.database, { userId, page: 1, pageSize: 100 });
  for (const item of telPage.items) {
    bySession.set(item.sessionId, { ...item, hasLiveWorkspace: false });
  }

  // 2. Hydrate ALL live sessions from this single user's clew.sqlite
  const liveSessions = await withShortLivedUserReadDb(deps.runtimes, account, (userDb, tables) => {
    if (!tables.has("research_sessions")) return [] as AdminAuditSessionSummary[];
    const sessions = userDb.prepare(
      "SELECT id, status, created_at, updated_at, record_json FROM research_sessions ORDER BY updated_at DESC LIMIT 200",
    ).all() as Array<{ id: string; status: string; created_at: string; updated_at: string; record_json: string }>;

    const nodeCountMap = new Map<string, number>();
    if (tables.has("research_nodes")) {
      for (const r of userDb.prepare("SELECT session_id, COUNT(*) AS n FROM research_nodes GROUP BY session_id").all() as Array<{ session_id: string; n: number }>) {
        nodeCountMap.set(r.session_id, r.n);
      }
    }
    const taskCountMap = new Map<string, number>();
    const sessionIds = sessions.map((s) => s.id);
    if (sessionIds.length > 0 && tables.has("research_tasks")) {
      const hasFlag = (raw: string | null | undefined, key: string): boolean => {
        if (!raw || !raw.includes(key)) return false;
        const parsed = safeJsonParse(raw);
        return Boolean(parsed?.[key]);
      };
      const sessionPlaceholders = sessionIds.map(() => "?").join(", ");
      const sql = tables.has("research_messages")
        ? `
          SELECT t.session_id, im.record_json AS in_json, om.record_json AS out_json
          FROM research_tasks t
          LEFT JOIN research_messages im ON im.id = t.input_message_id
          LEFT JOIN research_messages om ON om.id = t.output_message_id
          WHERE t.session_id IN (${sessionPlaceholders})
        `
        : `SELECT session_id, NULL AS in_json, NULL AS out_json FROM research_tasks WHERE session_id IN (${sessionPlaceholders})`;
      for (const r of userDb.prepare(sql).iterate(...sessionIds) as IterableIterator<{ session_id: string; in_json: string | null; out_json: string | null }>) {
        if (hasFlag(r.in_json, "isInheritedPrefix") || hasFlag(r.in_json, "termPreviewId") || hasFlag(r.out_json, "termPreviewId")) {
          continue;
        }
        taskCountMap.set(r.session_id, (taskCountMap.get(r.session_id) ?? 0) + 1);
      }
    }
    const expCountMap = new Map<string, number>();
    if (tables.has("research_term_previews")) {
      for (const r of userDb.prepare("SELECT session_id, COUNT(*) AS n FROM research_term_previews GROUP BY session_id").all() as Array<{ session_id: string; n: number }>) {
        expCountMap.set(r.session_id, (expCountMap.get(r.session_id) ?? 0) + r.n);
      }
    }
    if (tables.has("research_document_explanations")) {
      for (const r of userDb.prepare("SELECT session_id, COUNT(*) AS n FROM research_document_explanations GROUP BY session_id").all() as Array<{ session_id: string; n: number }>) {
        expCountMap.set(r.session_id, (expCountMap.get(r.session_id) ?? 0) + r.n);
      }
    }
    const latestMsgStmt = tables.has("research_messages")
      ? userDb.prepare("SELECT record_json FROM research_messages WHERE session_id = ? AND role = 'user' ORDER BY created_at DESC LIMIT 1")
      : null;

    const out: AdminAuditSessionSummary[] = [];
    for (const s of sessions) {
      const sj = safeJsonParse(s.record_json);
      const rawTitle = typeof sj?.title === "string" && sj.title.trim() ? sj.title.trim() : "";
      const latestMsgRow = latestMsgStmt?.get(s.id) as { record_json: string } | undefined;
      const latestMsgJson = safeJsonParse(latestMsgRow?.record_json);
      const rawLatestPrompt = typeof latestMsgJson?.content === "string" ? latestMsgJson.content : "";
      const directChatCount = taskCountMap.get(s.id) ?? 0;
      const explanationCount = expCountMap.get(s.id) ?? 0;
      const existing = bySession.get(s.id);
      out.push({
        sessionId: s.id,
        userId,
        accountLabel,
        accountType,
        title: sanitizeAuditText(rawTitle || rawLatestPrompt || "未命名会话", 80, { maskEmails: true }),
        turnCount: Math.max(directChatCount + explanationCount, existing?.turnCount ?? 0),
        directChatCount: Math.max(directChatCount, existing?.directChatCount ?? 0),
        explanationCount: Math.max(explanationCount, existing?.explanationCount ?? 0),
        nodeCount: Math.max(1, nodeCountMap.get(s.id) ?? existing?.nodeCount ?? 1),
        anomalyCount: existing?.anomalyCount ?? 0,
        anomalies: existing?.anomalies ?? [],
        models: existing?.models ?? [],
        fundingSources: existing?.fundingSources ?? [],
        firstSubmittedAt: s.created_at,
        lastSubmittedAt: existing?.lastSubmittedAt && existing.lastSubmittedAt > s.updated_at ? existing.lastSubmittedAt : s.updated_at,
        latestPromptPreview: sanitizeAuditText(rawLatestPrompt || existing?.latestPromptPreview || "", 96, { maskEmails: true }),
        hasLiveWorkspace: true,
        source: "workspace",
      });
    }
    return out;
  });

  if (liveSessions) {
    for (const item of liveSessions) {
      bySession.set(item.sessionId, item);
    }
  }

  return [...bySession.values()].sort((a, b) => b.lastSubmittedAt.localeCompare(a.lastSubmittedAt));
}

/**
 * 读取指定会话的完整真实节点树（主线 + focus + fork + divergent + 内嵌划词/文档解释 + 物理请求关联）：
 * - 优先短连接只读直查目标单用户 clew.sqlite（完全绕开 8 槽 LRU 池）；
 * - 若会话已删除或账号已注销，自动回退基于 admin-telemetry.sqlite 重建。
 */
export async function inspectAdminSessionTree(deps: {
  accounts: WebsiteAccounts;
  billing: WebsiteBilling;
  telemetry: WebsiteTelemetry;
  runtimes: WebsiteRuntimes;
  userId: string;
  sessionId: string;
}): Promise<AdminSessionTreeResponse> {
  const userId = deps.userId.trim();
  const sessionId = deps.sessionId.trim();
  if (!userId || !sessionId) {
    throw new WebsiteError(400, "invalid_request", "请提供 userId 与 sessionId。");
  }
  const account = deps.accounts.get(userId);
  if (!account) {
    throw new WebsiteError(404, "not_found", "目标账号不存在。");
  }

  const accRow = deps.accounts.database.prepare(`
    SELECT a.status, u.email, COALESCE(u.emailVerified, 0) AS emailVerified
    FROM website_accounts a
    LEFT JOIN "user" u ON u.id = a.user_id
    WHERE a.user_id = ?
  `).get(userId) as { status: string; email: string | null; emailVerified: number } | undefined;
  const accountType: "email" | "guest" | "deleted" =
    account.status === "deleted" || account.status === "deleting"
      ? "deleted"
      : accRow?.emailVerified
        ? "email"
        : "guest";
  const accountLabel = formatMaskedAccountLabel(userId, accountType, accRow?.email);

  const liveTree = await withShortLivedUserReadDb(deps.runtimes, account, (userDb, tables) => {
    if (!tables.has("research_sessions")) return null;
    const sessionRow = userDb.prepare(
      "SELECT id, status, created_at, updated_at, record_json FROM research_sessions WHERE id = ? LIMIT 1",
    ).get(sessionId) as { id: string; status: string; created_at: string; updated_at: string; record_json: string } | undefined;
    if (!sessionRow) return null;
    const sessionJson = safeJsonParse(sessionRow.record_json) ?? {};
    const sessionStatus: AdminSessionTreeResponse["sessionStatus"] = sessionJson.trashedAt
      ? "trashed"
      : sessionRow.status === "archived" || sessionJson.status === "archived"
        ? "archived"
        : "active";

    let hasDocument = false;
    let documentTitle: string | null = null;
    if (tables.has("research_documents")) {
      const docRow = userDb.prepare(
        "SELECT attachment_id, record_json FROM research_documents WHERE session_id = ? LIMIT 1",
      ).get(sessionId) as { attachment_id?: string | null; record_json: string } | undefined;
      if (docRow) {
        hasDocument = true;
        const dj = safeJsonParse(docRow.record_json);
        const attachmentId = docRow.attachment_id || (typeof dj?.attachmentId === "string" ? dj.attachmentId : "");
        let rawDocTitle = "";
        if (attachmentId && tables.has("research_attachments")) {
          const attRow = userDb.prepare(
            "SELECT record_json FROM research_attachments WHERE id = ? LIMIT 1",
          ).get(attachmentId) as { record_json: string } | undefined;
          const aj = safeJsonParse(attRow?.record_json);
          if (typeof aj?.fileName === "string" && aj.fileName.trim()) {
            rawDocTitle = aj.fileName.trim();
          }
        }
        if (!rawDocTitle && typeof dj?.title === "string" && dj.title.trim()) {
          rawDocTitle = dj.title.trim();
        }
        if (rawDocTitle) {
          documentTitle = sanitizeAuditText(rawDocTitle, 160, { maskEmails: true });
        }
      }
    }

    let truncated = false;

    // Load nodes (bounded to protect 2 GiB / 768 MiB V8 heap)
    const nodeMap = new Map<string, AdminSessionTreeNode>();
    const rawNodeOriginSelectionIds = new Set<string>();
    const loadedNodesRaw: Array<{
      id: string;
      parent_node_id: string | null;
      origin_selection_id: string | null;
      status: string;
      created_at: string;
      updated_at: string;
      display_name: string | null;
      record_json: string;
    }> = [];
    if (tables.has("research_nodes")) {
      const nodeIter = userDb.prepare(
        "SELECT id, parent_node_id, origin_selection_id, status, created_at, updated_at, display_name, record_json FROM research_nodes WHERE session_id = ? ORDER BY created_at ASC LIMIT ?",
      ).iterate(sessionId, MAX_TREE_NODES + 1) as IterableIterator<{
        id: string;
        parent_node_id: string | null;
        origin_selection_id: string | null;
        status: string;
        created_at: string;
        updated_at: string;
        display_name: string | null;
        record_json: string;
      }>;
      for (const nr of nodeIter) {
        if (loadedNodesRaw.length >= MAX_TREE_NODES) {
          truncated = true;
          break;
        }
        loadedNodesRaw.push(nr);
        if (nr.origin_selection_id) rawNodeOriginSelectionIds.add(nr.origin_selection_id);
      }
    }

    // Load only selection excerpts referenced by loaded nodes
    const selectionTextById = new Map<string, string>();
    if (tables.has("research_selections") && rawNodeOriginSelectionIds.size > 0) {
      const selIds = [...rawNodeOriginSelectionIds];
      const selStmt = userDb.prepare("SELECT record_json FROM research_selections WHERE id = ? LIMIT 1");
      for (const selId of selIds) {
        const sr = selStmt.get(selId) as { record_json: string } | undefined;
        if (!sr) continue;
        const sj = safeJsonParse(sr.record_json);
        const exact = typeof sj?.text === "string" && sj.text.trim()
          ? sj.text
          : typeof sj?.anchor?.exact === "string" && sj.anchor.exact.trim()
            ? sj.anchor.exact
            : typeof sj?.quote?.exact === "string"
              ? sj.quote.exact
              : typeof sj?.exact === "string"
                ? sj.exact
                : "";
        if (exact.trim()) {
          selectionTextById.set(selId, sanitizeAuditText(exact.trim(), 180, { maskEmails: true }));
        }
      }
    }

    for (const nr of loadedNodesRaw) {
      const nj = safeJsonParse(nr.record_json);
      const kind = resolveNodeKind(nr.id, sessionId, nj);
      const rawTitle = nr.display_name?.trim()
        || (typeof nj?.displayName === "string" ? nj.displayName.trim() : "")
        || (nr.id === sessionId ? (typeof sessionJson.title === "string" ? sessionJson.title.trim() : "主线对话") : "");
      const forkAnchor = typeof nj?.forkOrigin?.sourceMessageId === "string"
        ? nj.forkOrigin.sourceMessageId
        : typeof nj?.forkOrigin?.anchorMessageId === "string"
          ? nj.forkOrigin.anchorMessageId
          : undefined;
      const forkOrigin = nj?.forkOrigin && typeof nj.forkOrigin === "object"
        ? {
            sourceNodeId: String(nj.forkOrigin.sourceNodeId ?? nr.parent_node_id ?? sessionId),
            ...(forkAnchor ? { anchorMessageId: forkAnchor } : {}),
          }
        : null;
      const originSelectionText = nr.origin_selection_id ? (selectionTextById.get(nr.origin_selection_id) ?? null) : null;
      nodeMap.set(nr.id, {
        nodeId: nr.id,
        parentNodeId: nr.parent_node_id ?? (typeof nj?.parentNodeId === "string" ? nj.parentNodeId : null),
        nodeKind: kind,
        title: sanitizeAuditText(rawTitle || (originSelectionText ? originSelectionText.slice(0, 32) : `节点 ${nr.id.slice(0, 8)}`), 120, { maskEmails: true }),
        status: nr.status || "active",
        createdAt: nr.created_at,
        updatedAt: nr.updated_at,
        forkOrigin,
        originSelectionText,
        turnCount: 0,
        explanationCount: 0,
        anomalyCount: 0,
        anomalies: [],
      });
    }

    if (!nodeMap.has(sessionId)) {
      nodeMap.set(sessionId, {
        nodeId: sessionId,
        parentNodeId: null,
        nodeKind: "root",
        title: sanitizeAuditText(typeof sessionJson.title === "string" && sessionJson.title.trim() ? sessionJson.title : "主线对话", 120, { maskEmails: true }),
        status: sessionRow.status,
        createdAt: sessionRow.created_at,
        updatedAt: sessionRow.updated_at,
        turnCount: 0,
        explanationCount: 0,
        anomalyCount: 0,
        anomalies: [],
      });
    }

    // Load messages (bounded stream to protect V8 heap)
    const msgById = new Map<string, { id: string; nodeId: string; role: string; status: string; createdAt: string; updatedAt: string; json: Record<string, any> }>();
    const msgsByNode = new Map<string, Array<{ id: string; nodeId: string; role: string; status: string; createdAt: string; updatedAt: string; json: Record<string, any> }>>();
    if (tables.has("research_messages")) {
      let msgCount = 0;
      const msgIter = userDb.prepare(
        "SELECT id, node_id, role, status, created_at, updated_at, record_json FROM research_messages WHERE session_id = ? ORDER BY created_at ASC, rowid ASC LIMIT ?",
      ).iterate(sessionId, MAX_TREE_MESSAGES + 1) as IterableIterator<{ id: string; node_id: string | null; role: string; status: string; created_at: string; updated_at: string; record_json: string }>;
      for (const mr of msgIter) {
        if (msgCount >= MAX_TREE_MESSAGES) {
          truncated = true;
          break;
        }
        msgCount += 1;
        const mj = safeJsonParse(mr.record_json) ?? {};
        const nid = mr.node_id || (typeof mj.nodeId === "string" ? mj.nodeId : sessionId);
        const rec = { id: mr.id, nodeId: nid, role: mr.role, status: mr.status, createdAt: mr.created_at, updatedAt: mr.updated_at, json: mj };
        msgById.set(mr.id, rec);
        let arr = msgsByNode.get(nid);
        if (!arr) { arr = []; msgsByNode.set(nid, arr); }
        arr.push(rec);
      }
    }

    // Load tasks (only those referencing loaded messages)
    const taskByOutputMsg = new Map<string, { id: string; status: string; createdAt: string; updatedAt: string; json: Record<string, any> }>();
    const taskByInputMsg = new Map<string, { id: string; status: string; createdAt: string; updatedAt: string; json: Record<string, any> }>();
    const allTaskIds: string[] = [];
    if (tables.has("research_tasks")) {
      const taskIter = userDb.prepare(
        "SELECT id, input_message_id, output_message_id, status, created_at, updated_at, record_json FROM research_tasks WHERE session_id = ? ORDER BY created_at ASC",
      ).iterate(sessionId) as IterableIterator<{ id: string; input_message_id: string; output_message_id: string; status: string; created_at: string; updated_at: string; record_json: string }>;
      for (const tr of taskIter) {
        if (!msgById.has(tr.output_message_id) && !msgById.has(tr.input_message_id)) continue;
        const tj = safeJsonParse(tr.record_json) ?? {};
        const rec = { id: tr.id, status: tr.status, createdAt: tr.created_at, updatedAt: tr.updated_at, json: tj };
        taskByOutputMsg.set(tr.output_message_id, rec);
        taskByInputMsg.set(tr.input_message_id, rec);
        allTaskIds.push(tr.id);
      }
    }

    // Load term previews & document explanations (bounded)
    const termPreviewsRaw: Array<{ id: string; nodeId: string; messageId: string; status: string; content: string; model: string | null; createdAt: string; updatedAt: string; startedAt: string | null; completedAt: string | null; json: Record<string, any> }> = [];
    if (tables.has("research_term_previews")) {
      const tpIter = userDb.prepare(
        "SELECT id, node_id, message_id, status, content, model, created_at, updated_at, started_at, completed_at, record_json FROM research_term_previews WHERE session_id = ? ORDER BY created_at ASC LIMIT ?",
      ).iterate(sessionId, MAX_TREE_EXPLANATIONS + 1) as IterableIterator<{
        id: string; node_id: string; message_id: string; status: string; content: string; model: string | null;
        created_at: string; updated_at: string; started_at: string | null; completed_at: string | null; record_json: string;
      }>;
      for (const tp of tpIter) {
        if (termPreviewsRaw.length >= MAX_TREE_EXPLANATIONS) {
          truncated = true;
          break;
        }
        termPreviewsRaw.push({
          id: tp.id,
          nodeId: tp.node_id,
          messageId: tp.message_id,
          status: tp.status,
          content: tp.content ?? "",
          model: tp.model,
          createdAt: tp.created_at,
          updatedAt: tp.updated_at,
          startedAt: tp.started_at,
          completedAt: tp.completed_at,
          json: safeJsonParse(tp.record_json) ?? {},
        });
        allTaskIds.push(tp.id);
      }
    }

    const docExplanationsRaw: Array<{ id: string; nodeId: string; status: string; createdAt: string; updatedAt: string; json: Record<string, any> }> = [];
    if (tables.has("research_document_explanations")) {
      const deIter = userDb.prepare(
        "SELECT id, node_id, status, created_at, updated_at, record_json FROM research_document_explanations WHERE session_id = ? ORDER BY created_at ASC LIMIT ?",
      ).iterate(sessionId, MAX_TREE_EXPLANATIONS + 1) as IterableIterator<{ id: string; node_id: string; status: string; created_at: string; updated_at: string; record_json: string }>;
      for (const de of deIter) {
        if (docExplanationsRaw.length >= MAX_TREE_EXPLANATIONS) {
          truncated = true;
          break;
        }
        docExplanationsRaw.push({
          id: de.id,
          nodeId: de.node_id,
          status: de.status,
          createdAt: de.created_at,
          updatedAt: de.updated_at,
          json: safeJsonParse(de.record_json) ?? {},
        });
        allTaskIds.push(de.id);
      }
    }

    return {
      sessionRow,
      sessionJson,
      sessionStatus,
      hasDocument,
      documentTitle,
      nodeMap,
      msgsByNode,
      msgById,
      taskByOutputMsg,
      taskByInputMsg,
      termPreviewsRaw,
      docExplanationsRaw,
      allTaskIds,
      truncated,
    };
  });

  if (!liveTree) {
    const fallback = deps.telemetry.getSessionFallbackTree(deps.accounts.database, userId, sessionId);
    if (!fallback) {
      throw new WebsiteError(404, "not_found", "未找到该会话的节点树或历史审计记录。");
    }
    // Enrich fallback turns with physicalRequestIds from usage-audit
    const taskIds: string[] = [];
    for (const turns of Object.values(fallback.turnsByNode)) {
      for (const t of turns) if (t.taskId) taskIds.push(t.taskId);
    }
    for (const exps of Object.values(fallback.nodeExplanationsByNode)) {
      for (const e of exps) if (e.taskId) taskIds.push(e.taskId);
    }
    if (taskIds.length > 0) {
      const physRows = deps.billing.requestsByRefs(userId, { workflowRunIds: taskIds, physicalRequestIds: [] }) as Array<Record<string, any>>;
      const byTask = new Map<string, Array<Record<string, any>>>();
      for (const pr of physRows) {
        if (typeof pr.workflowRunId === "string" && pr.workflowRunId) {
          (byTask.get(pr.workflowRunId) ?? (byTask.set(pr.workflowRunId, []), byTask.get(pr.workflowRunId)!)).push(pr);
        }
      }
      for (const turns of Object.values(fallback.turnsByNode)) {
        for (const t of turns) {
          const matched = t.taskId ? (byTask.get(t.taskId) ?? []) : [];
          if (matched.length > 0) {
            const sum = summarizePhysicalForTask(matched);
            t.physicalRequestIds = sum.physicalRequestIds;
            t.tokenSummary = sum.tokenSummary;
          }
        }
      }
      for (const exps of Object.values(fallback.nodeExplanationsByNode)) {
        for (const e of exps) {
          const matched = byTask.get(e.taskId) ?? [];
          if (matched.length > 0) {
            e.physicalRequestIds = summarizePhysicalForTask(matched).physicalRequestIds;
          }
        }
      }
    }
    return fallback;
  }

  // Batch lookup physical requests for all tasks & explanations in this session (single indexed query!)
  const physByTaskId = new Map<string, Array<Record<string, any>>>();
  if (liveTree.allTaskIds.length > 0) {
    const physRows = deps.billing.requestsByRefs(userId, { workflowRunIds: liveTree.allTaskIds, physicalRequestIds: [] }) as Array<Record<string, any>>;
    for (const pr of physRows) {
      if (typeof pr.workflowRunId === "string" && pr.workflowRunId) {
        const list = physByTaskId.get(pr.workflowRunId) ?? [];
        list.push(pr);
        physByTaskId.set(pr.workflowRunId, list);
      }
    }
  }

  const addNodeAnomaly = (node: AdminSessionTreeNode | undefined, anomalies: TelemetryAnomalyFlag[]) => {
    if (!node || anomalies.length === 0) return;
    node.anomalyCount += 1;
    for (const a of anomalies) {
      if (!node.anomalies.includes(a)) node.anomalies.push(a);
    }
  };

  // Build explanations map indexed by messageId and fallback nodeId
  const explanationsByMsgId = new Map<string, AdminSessionTreeExplanation[]>();
  const nodeExplanationsByNode: Record<string, AdminSessionTreeExplanation[]> = {};

  for (const tp of liveTree.termPreviewsRaw) {
    const pj = tp.json;
    const attempt = typeof pj.generationAttempt === "number" && pj.generationAttempt >= 1 ? pj.generationAttempt : 1;
    const submittedAt = tp.startedAt ?? tp.createdAt;
    const phys = summarizePhysicalForTask(physByTaskId.get(tp.id) ?? [], attempt > 1 ? submittedAt : undefined);
    const completedAt = tp.completedAt ?? tp.updatedAt;
    const latencyMs = safeDurationMs(submittedAt, completedAt);
    const ttftMs = safeDurationMs(submittedAt, phys.firstByteAt);
    const quotaStopped = pj.completionMetadata?.quotaStopped === true;
    const anomalies: TelemetryAnomalyFlag[] = [];
    if (attempt > 1) anomalies.push("regenerated");
    if (quotaStopped) anomalies.push("quota_stopped");
    if (tp.status === "failed") anomalies.push("failed");
    if ((latencyMs !== null && latencyMs >= DEFAULT_SLOW_LATENCY_MS) || (ttftMs !== null && ttftMs >= DEFAULT_SLOW_TTFT_MS)) {
      anomalies.push("slow");
    }
    const contentClean = sanitizeAuditMultilineText(tp.content, RESPONSE_MAX_BYTES, { maskEmails: true });
    const markerText = sanitizeAuditText(typeof pj.marker?.text === "string" ? pj.marker.text : "划词解释", 200, { maskEmails: true });
    const questionText = typeof pj.answerInput?.question === "string" && pj.answerInput.question.trim()
      ? sanitizeAuditText(pj.answerInput.question.trim(), 500, { maskEmails: true })
      : null;
    const rawModel = typeof pj.executionIntent?.model?.model === "string" ? pj.executionIntent.model.model : tp.model;
    const model = rawModel ? sanitizeAuditText(rawModel, 120, { maskEmails: true }) : null;
    const grownNodeId = typeof pj.conceptNodeId === "string" && pj.conceptNodeId
      ? pj.conceptNodeId
      : typeof pj.grownNodeId === "string" && pj.grownNodeId
        ? pj.grownNodeId
        : null;

    const exp: AdminSessionTreeExplanation = {
      id: tp.id,
      taskId: tp.id,
      generationAttempt: attempt,
      kind: "term_preview",
      nodeId: tp.nodeId,
      messageId: tp.messageId || null,
      markerText,
      questionText,
      content: contentClean.text,
      contentTruncated: contentClean.truncated,
      status: quotaStopped ? "quota_stopped" : tp.status,
      model,
      fundingSource: phys.fundingSource,
      submittedAt,
      completedAt,
      ttftMs,
      latencyMs,
      grownNodeId,
      anomalies,
      physicalRequestIds: phys.physicalRequestIds,
    };
    const node = liveTree.nodeMap.get(tp.nodeId);
    if (node) {
      node.explanationCount += 1;
      addNodeAnomaly(node, anomalies);
    }
    if (tp.messageId) {
      const list = explanationsByMsgId.get(tp.messageId) ?? [];
      list.push(exp);
      explanationsByMsgId.set(tp.messageId, list);
    } else {
      (nodeExplanationsByNode[tp.nodeId] ??= []).push(exp);
    }
  }

  for (const de of liveTree.docExplanationsRaw) {
    const ej = de.json;
    const phys = summarizePhysicalForTask(physByTaskId.get(de.id) ?? []);
    const submittedAt = typeof ej.startedAt === "string" ? ej.startedAt : de.createdAt;
    const completedAt = typeof ej.completedAt === "string" ? ej.completedAt : de.updatedAt;
    const latencyMs = safeDurationMs(submittedAt, completedAt);
    const ttftMs = safeDurationMs(submittedAt, phys.firstByteAt);
    const quotaStopped = ej.completionMetadata?.quotaStopped === true;
    const anomalies: TelemetryAnomalyFlag[] = [];
    if (quotaStopped) anomalies.push("quota_stopped");
    if (de.status === "failed") anomalies.push("failed");
    if ((latencyMs !== null && latencyMs >= DEFAULT_SLOW_LATENCY_MS) || (ttftMs !== null && ttftMs >= DEFAULT_SLOW_TTFT_MS)) {
      anomalies.push("slow");
    }
    const contentClean = sanitizeAuditMultilineText(typeof ej.content === "string" ? ej.content : "", RESPONSE_MAX_BYTES, { maskEmails: true });
    const markerText = sanitizeAuditText(typeof ej.marker?.text === "string" ? ej.marker.text : "文档解释", 200, { maskEmails: true });
    const rawModel = typeof ej.executionIntent?.model?.model === "string"
      ? ej.executionIntent.model.model
      : typeof ej.model?.model === "string"
        ? ej.model.model
        : typeof ej.model === "string"
          ? ej.model
          : null;
    const model = rawModel ? sanitizeAuditText(rawModel, 120, { maskEmails: true }) : null;
    const grownNodeId = typeof ej.conceptNodeId === "string" && ej.conceptNodeId
      ? ej.conceptNodeId
      : typeof ej.grownNodeId === "string" && ej.grownNodeId
        ? ej.grownNodeId
        : null;
    const docAttempt = typeof ej.generationAttempt === "number" && ej.generationAttempt >= 1 ? ej.generationAttempt : 1;

    const exp: AdminSessionTreeExplanation = {
      id: de.id,
      taskId: de.id,
      generationAttempt: docAttempt,
      kind: "document_explanation",
      nodeId: de.nodeId,
      messageId: null,
      markerText,
      questionText: null,
      content: contentClean.text,
      contentTruncated: contentClean.truncated,
      status: quotaStopped ? "quota_stopped" : de.status,
      model,
      fundingSource: phys.fundingSource,
      submittedAt,
      completedAt,
      ttftMs,
      latencyMs,
      grownNodeId,
      anomalies,
      physicalRequestIds: phys.physicalRequestIds,
    };
    const node = liveTree.nodeMap.get(de.nodeId);
    if (node) {
      node.explanationCount += 1;
      addNodeAnomaly(node, anomalies);
    }
    (nodeExplanationsByNode[de.nodeId] ??= []).push(exp);
  }

  // Pair messages into turns per node
  const turnsByNode: Record<string, AdminSessionTreeTurn[]> = {};
  const consumedExplanationMsgIds = new Set<string>();

  for (const [nodeId, msgs] of liveTree.msgsByNode) {
    const node = liveTree.nodeMap.get(nodeId);
    const nodeTurns: AdminSessionTreeTurn[] = [];
    let i = 0;
    while (i < msgs.length) {
      const cur = msgs[i]!;
      let userMsg: typeof cur | undefined;
      let assistantMsg: typeof cur | undefined;

      if (cur.role === "user") {
        userMsg = cur;
        if (msgs[i + 1]?.role === "assistant") {
          assistantMsg = msgs[i + 1];
          i += 2;
        } else {
          i += 1;
        }
      } else {
        assistantMsg = cur;
        i += 1;
      }

      const task = (assistantMsg ? liveTree.taskByOutputMsg.get(assistantMsg.id) : undefined)
        ?? (userMsg ? liveTree.taskByInputMsg.get(userMsg.id) : undefined);
      const taskJson = task?.json ?? {};
      const attempt = typeof taskJson.generationAttempt === "number" ? taskJson.generationAttempt : 1;
      const submittedAt = (typeof userMsg?.json?.submittedAt === "string" ? userMsg.json.submittedAt : null)
        ?? task?.createdAt
        ?? userMsg?.createdAt
        ?? assistantMsg?.createdAt
        ?? liveTree.sessionRow.created_at;
      const attemptStartIso = attempt > 1 && typeof taskJson.startedAt === "string" ? taskJson.startedAt : submittedAt;
      const phys = task
        ? summarizePhysicalForTask(physByTaskId.get(task.id) ?? [], attempt > 1 ? attemptStartIso : undefined)
        : { physicalRequestIds: [], fundingSource: "unknown" as TelemetryFundingSource, firstByteAt: null, tokenSummary: null };
      const completedAt = (typeof taskJson.completedAt === "string" ? taskJson.completedAt : null)
        ?? assistantMsg?.updatedAt
        ?? task?.updatedAt
        ?? null;
      const latencyMs = safeDurationMs(attemptStartIso, completedAt);
      const ttftMs = safeDurationMs(attemptStartIso, phys.firstByteAt);

      const quotaStopped = taskJson.completionMetadata?.quotaStopped === true;
      const rawStatus = task?.status ?? assistantMsg?.status ?? "completed";
      const status = quotaStopped ? "quota_stopped" : rawStatus;
      const toolsDegradedNotice = typeof assistantMsg?.json?.toolsDegradedNotice === "string" && assistantMsg.json.toolsDegradedNotice.trim()
        ? sanitizeAuditText(assistantMsg.json.toolsDegradedNotice, 240, { maskEmails: true })
        : null;
      const errorObj = taskJson.error && typeof taskJson.error === "object"
        ? {
            code: sanitizeAuditText(taskJson.error.code ?? "error", 64, { maskEmails: true }),
            message: sanitizeAuditText(taskJson.error.message ?? "", 320, { maskEmails: true }),
          }
        : null;
      const anomalies: TelemetryAnomalyFlag[] = [];
      if (rawStatus === "stopped") anomalies.push("stopped");
      if (attempt > 1) anomalies.push("regenerated");
      if (quotaStopped) anomalies.push("quota_stopped");
      if (rawStatus === "failed") anomalies.push("failed");
      if (toolsDegradedNotice) anomalies.push("tools_degraded");
      if ((latencyMs !== null && latencyMs >= DEFAULT_SLOW_LATENCY_MS) || (ttftMs !== null && ttftMs >= DEFAULT_SLOW_TTFT_MS)) {
        anomalies.push("slow");
      }

      const isInheritedPrefix = Boolean(userMsg?.json?.isInheritedPrefix || assistantMsg?.json?.isInheritedPrefix);
      const promptClean = sanitizeAuditMultilineText(typeof userMsg?.json?.content === "string" ? userMsg.json.content : "", PROMPT_MAX_BYTES, { maskEmails: true });
      const responseClean = sanitizeAuditMultilineText(typeof assistantMsg?.json?.content === "string" ? assistantMsg.json.content : "", RESPONSE_MAX_BYTES, { maskEmails: true });
      const rawModel = typeof taskJson.executionIntent?.model?.model === "string"
        ? taskJson.executionIntent.model.model
        : typeof taskJson.model === "string"
          ? taskJson.model
          : null;
      const model = rawModel ? sanitizeAuditText(rawModel, 120, { maskEmails: true }) : null;
      const purpose = assistantMsg?.json?.termPreviewId ? "term_preview" : "direct_chat";

      const attachedExplanations: AdminSessionTreeExplanation[] = [];
      if (assistantMsg && explanationsByMsgId.has(assistantMsg.id)) {
        attachedExplanations.push(...explanationsByMsgId.get(assistantMsg.id)!);
        consumedExplanationMsgIds.add(assistantMsg.id);
      }
      if (userMsg && explanationsByMsgId.has(userMsg.id)) {
        attachedExplanations.push(...explanationsByMsgId.get(userMsg.id)!);
        consumedExplanationMsgIds.add(userMsg.id);
      }

      if (!isInheritedPrefix && node) {
        node.turnCount += 1;
        addNodeAnomaly(node, anomalies);
      }

      nodeTurns.push({
        id: task ? `${task.id}:${attempt}` : (assistantMsg?.id ?? userMsg?.id ?? `${nodeId}:${nodeTurns.length}`),
        taskId: task?.id ?? null,
        nodeId,
        inputMessageId: userMsg?.id ?? null,
        outputMessageId: assistantMsg?.id ?? null,
        generationAttempt: attempt,
        purpose,
        fundingSource: phys.fundingSource,
        model,
        status,
        submittedAt,
        completedAt,
        ttftMs,
        latencyMs,
        promptText: promptClean.text,
        promptTruncated: promptClean.truncated,
        responseText: responseClean.text,
        responseTruncated: responseClean.truncated,
        isInheritedPrefix,
        toolsDegradedNotice,
        error: errorObj,
        anomalies,
        physicalRequestIds: phys.physicalRequestIds,
        tokenSummary: phys.tokenSummary,
        explanations: attachedExplanations,
      });
    }
    turnsByNode[nodeId] = nodeTurns;
  }

  // Any remaining unattached term previews go into nodeExplanationsByNode
  for (const [msgId, exps] of explanationsByMsgId) {
    if (consumedExplanationMsgIds.has(msgId)) continue;
    for (const exp of exps) {
      (nodeExplanationsByNode[exp.nodeId] ??= []).push(exp);
    }
  }

  const sessionTitle = typeof liveTree.sessionJson.title === "string" && liveTree.sessionJson.title.trim()
    ? sanitizeAuditText(liveTree.sessionJson.title.trim(), 140, { maskEmails: true })
    : liveTree.documentTitle || "未命名会话";

  return {
    sessionId,
    userId,
    accountLabel,
    accountType,
    title: sessionTitle,
    sessionStatus: liveTree.sessionStatus,
    source: "workspace_live",
    hasDocument: liveTree.hasDocument,
    documentTitle: liveTree.documentTitle,
    createdAt: liveTree.sessionRow.created_at,
    updatedAt: liveTree.sessionRow.updated_at,
    nodes: [...liveTree.nodeMap.values()],
    turnsByNode,
    nodeExplanationsByNode,
    ...(liveTree.truncated ? { truncated: true } : {}),
  };
}

/**
 * 顶栏全局跨实体搜索：一次输入同时检索账号（email/userId/设备/指纹）、会话、任务（taskId）与物理请求（requestId）。
 */
export function runAdminGlobalSearch(deps: {
  accounts: WebsiteAccounts;
  billing: WebsiteBilling;
  telemetry: WebsiteTelemetry;
  query: string;
}): AdminGlobalSearchResult {
  const q = deps.query.trim();
  if (!q) {
    return { query: "", accounts: [], sessions: [], tasks: [], requests: [] };
  }
  if (q.length > 128) {
    throw new WebsiteError(400, "invalid_request", "搜索关键词过长。");
  }

  // Bidirectional cross-entity resolution: account <-> requests <-> tasks/sessions
  const resolvedAccountUserIds = deps.accounts.findUserIdsByQuery(q, 50);
  const requestsRaw = deps.billing.searchRequests(q, 8, resolvedAccountUserIds);
  const resolvedTaskIds = [...new Set(requestsRaw.map((r) => r.taskId).filter((id): id is string => Boolean(id)))];
  const telMatches = deps.telemetry.searchTasksAndSessions(deps.accounts.database, q, 8, {
    resolvedUserIds: resolvedAccountUserIds,
    resolvedTaskIds,
  });

  const crossUserIds = [
    ...new Set([
      ...resolvedAccountUserIds,
      ...requestsRaw.map((r) => r.userId),
      ...telMatches.tasks.map((t) => t.userId),
      ...telMatches.sessions.map((s) => s.userId),
    ]),
  ];

  const accountPage = deps.accounts.listPage({
    query: q,
    matchedUserIds: crossUserIds,
    limit: 8,
    page: 1,
  });

  // Resolve emails for request results (exclude deleted/deleting accounts!)
  const reqUserIds = [...new Set(requestsRaw.map((r) => r.userId).filter(Boolean))];
  const emailById = new Map<string, string>();
  if (reqUserIds.length > 0) {
    const placeholders = reqUserIds.map(() => "?").join(", ");
    const eRows = deps.accounts.database.prepare(
      `SELECT u.id, u.email
       FROM "user" u
       JOIN website_accounts a ON a.user_id = u.id
       WHERE a.status NOT IN ('deleted', 'deleting') AND u.emailVerified != 0 AND u.id IN (${placeholders})`,
    ).all(...reqUserIds) as Array<{ id: string; email: string }>;
    for (const r of eRows) emailById.set(r.id, r.email);
  }

  const lowerQ = q.toLowerCase();
  return {
    query: q,
    accounts: accountPage.accounts.map((acc) => {
      let matchedBy = "userId";
      if (acc.email?.toLowerCase().includes(lowerQ)) matchedBy = "email";
      else if (acc.deviceTag?.toLowerCase().includes(lowerQ)) matchedBy = "deviceTag";
      else if (acc.fingerprintTag?.toLowerCase().includes(lowerQ)) matchedBy = "fingerprintTag";
      else if (!acc.userId.toLowerCase().includes(lowerQ)) matchedBy = "关联调用/任务";
      return {
        userId: acc.userId,
        email: acc.email,
        accountLabel: formatMaskedAccountLabel(acc.userId, acc.accountType, acc.email),
        accountType: acc.accountType,
        status: acc.status,
        requestCount: acc.requestCount,
        spentCny: acc.wallet?.spentCny ?? 0,
        createdAt: acc.createdAt,
        matchedBy,
      };
    }),
    sessions: telMatches.sessions,
    tasks: telMatches.tasks,
    requests: requestsRaw.map((r) => ({
      ...r,
      accountEmail: emailById.get(r.userId) ?? null,
    })),
  };
}

export interface WorkspaceBackfillResult {
  scannedAccounts: number;
  failedAccounts: number;
  insertedTurns: number;
  insertedEvents: number;
  rolledUpDays: number;
  stampedComplete: boolean;
}

const activeBackfillByTelemetry = new WeakMap<WebsiteTelemetry, Promise<WorkspaceBackfillResult>>();

/**
 * 一次性幂等历史数据回填（端口就绪 & WAL 恢复后后台异步运行，逐库短只读连接，绕开 8 槽 LRU 池）：
 * 1. 单飞互斥 + AbortSignal 优雅退出，绝不阻塞 HTTP /health 与事件循环；
 * 2. 流式遍历任务并按主键按需读取当条任务的 2 条消息，严禁全量将 research_messages 载入 V8 堆；
 * 3. 全历史对话/划词/文档解释全部脱敏补录进 admin-telemetry.sqlite（已取消 90 天窗口截断），
 *    并同步聚合进永久日聚合表 `telemetry_daily_metrics` / `telemetry_daily_feature_stats`；
 * 4. 已注销/正在注销账号实时复查一律跳过；仅在全部账号 0 失败且未中止时才盖章 `workspace_backfill_v2`。
 */
export function backfillTelemetryFromWorkspacesOnce(deps: {
  accounts: WebsiteAccounts;
  billing: WebsiteBilling;
  telemetry: WebsiteTelemetry;
  runtimes: WebsiteRuntimes;
  force?: boolean;
  now?: Date;
  signal?: AbortSignal;
}): Promise<WorkspaceBackfillResult> {
  const inflight = activeBackfillByTelemetry.get(deps.telemetry);
  if (inflight) return inflight;

  const task = runWorkspaceBackfillInternal(deps).finally(() => {
    activeBackfillByTelemetry.delete(deps.telemetry);
  });
  activeBackfillByTelemetry.set(deps.telemetry, task);
  return task;
}

async function runWorkspaceBackfillInternal(deps: {
  accounts: WebsiteAccounts;
  billing: WebsiteBilling;
  telemetry: WebsiteTelemetry;
  runtimes: WebsiteRuntimes;
  force?: boolean;
  now?: Date;
  signal?: AbortSignal;
}): Promise<WorkspaceBackfillResult> {
  const markerKey = "workspace_backfill_v2";
  if (!deps.force && deps.telemetry.getMeta(markerKey)) {
    return { scannedAccounts: 0, failedAccounts: 0, insertedTurns: 0, insertedEvents: 0, rolledUpDays: 0, stampedComplete: true };
  }

  const now = deps.now ?? new Date();
  const retentionCutoffIso = deps.telemetry.retentionDays > 0
    ? new Date(now.getTime() - deps.telemetry.retentionDays * 86_400_000).toISOString()
    : null;
  const initialAccounts = deps.accounts.list().filter((acc) => acc.status === "active" || acc.status === "disabled");

  let scannedAccounts = 0;
  let failedAccounts = 0;
  let insertedTurns = 0;
  let insertedEvents = 0;
  const BATCH_FLUSH_SIZE = 200;

  // Permanent all-time daily rollup accumulators across all historical workspaces
  const dayActiveUsers = new Map<string, Set<string>>();
  const dayTurnsByUser = new Map<string, Map<string, number>>();
  const dayAnomalies = new Map<string, { anomaly: number; failed: number; slow: number }>();
  const dayFeatureUsers = new Map<string, Map<string, { users: Set<string>; events: number }>>();

  const trackDayUser = (day: string, userId: string) => {
    if (!day || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return;
    let s = dayActiveUsers.get(day);
    if (!s) { s = new Set(); dayActiveUsers.set(day, s); }
    s.add(userId);
  };
  const trackDayAnomaly = (day: string, isFailed: boolean, isSlow: boolean) => {
    if (!day || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return;
    const a = dayAnomalies.get(day) ?? { anomaly: 0, failed: 0, slow: 0 };
    a.anomaly += 1;
    if (isFailed) a.failed += 1;
    if (isSlow) a.slow += 1;
    dayAnomalies.set(day, a);
  };
  const trackDayFeature = (day: string, eventType: TelemetryEventType, userId: string) => {
    if (eventType === "daily_active" || !day || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return;
    let m = dayFeatureUsers.get(day);
    if (!m) { m = new Map(); dayFeatureUsers.set(day, m); }
    let entry = m.get(eventType);
    if (!entry) { entry = { users: new Set(), events: 0 }; m.set(eventType, entry); }
    entry.users.add(userId);
    entry.events += 1;
  };

  const flushBatchForUser = (
    userId: string,
    turnsBatch: TelemetryTurnInput[],
    eventsBatch: Array<{ id: string; userId: string; eventType: TelemetryEventType; occurredAt: string }>,
  ) => {
    if (turnsBatch.length > 0) {
      const taskIds = [...new Set(turnsBatch.map((t) => t.taskId).filter(Boolean))];
      if (taskIds.length > 0) {
        const physRows = deps.billing.requestsByRefs(userId, {
          workflowRunIds: taskIds,
          physicalRequestIds: [],
        }) as Array<Record<string, any>>;
        const byTask = new Map<string, Array<Record<string, any>>>();
        for (const pr of physRows) {
          if (typeof pr.workflowRunId === "string" && pr.workflowRunId) {
            const arr = byTask.get(pr.workflowRunId) ?? [];
            arr.push(pr);
            byTask.set(pr.workflowRunId, arr);
          }
        }
        for (const t of turnsBatch) {
          const matched = byTask.get(t.taskId);
          if (matched && matched.length > 0) {
            const sum = summarizePhysicalForTask(
              matched,
              (t.generationAttempt ?? 1) > 1 ? t.submittedAt : undefined,
            );
            t.fundingSource = sum.fundingSource;
            if (!t.firstByteAt && sum.firstByteAt) t.firstByteAt = sum.firstByteAt;
          }
        }
      }
      insertedTurns += deps.telemetry.insertBackfilledTurns(turnsBatch);
      turnsBatch.length = 0;
    }
    if (eventsBatch.length > 0) {
      insertedEvents += deps.telemetry.insertBackfilledEvents(eventsBatch);
      eventsBatch.length = 0;
    }
  };

  for (const snapshotAccount of initialAccounts) {
    if (deps.signal?.aborted) break;
    // Yield to event loop between users so HTTP traffic & SSE streams stay responsive.
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (deps.signal?.aborted) break;

    // 实时复核账号状态，绝不读取并发注销中/已注销账号
    const freshAccount = deps.accounts.get(snapshotAccount.userId);
    if (!freshAccount || freshAccount.status === "deleted" || freshAccount.status === "deleting") continue;
    if (deps.telemetry.isDeletedUser(freshAccount.userId)) continue;

    const dbResult = await withShortLivedUserReadDbDetailed(deps.runtimes, freshAccount, (userDb, tables) => {
      const turnsBatch: TelemetryTurnInput[] = [];
      const eventsBatch: Array<{ id: string; userId: string; eventType: TelemetryEventType; occurredAt: string }> = [];

      const maybeFlush = () => {
        if (turnsBatch.length >= BATCH_FLUSH_SIZE || eventsBatch.length >= BATCH_FLUSH_SIZE * 4) {
          flushBatchForUser(freshAccount.userId, turnsBatch, eventsBatch);
        }
      };

      const sessionTitleById = new Map<string, string>();
      if (tables.has("research_sessions")) {
        for (const sr of userDb.prepare("SELECT id, record_json FROM research_sessions").iterate() as IterableIterator<{ id: string; record_json: string }>) {
          const sj = safeJsonParse(sr.record_json);
          if (typeof sj?.title === "string" && sj.title.trim()) {
            sessionTitleById.set(sr.id, sj.title.trim());
          }
        }
      }

      const nodeMetaById = new Map<string, { title: string | null; kind: string; parentNodeId: string | null; createdAt: string }>();
      if (tables.has("research_nodes")) {
        for (const nr of userDb.prepare("SELECT id, session_id, parent_node_id, display_name, created_at, record_json FROM research_nodes").iterate() as IterableIterator<{
          id: string; session_id: string; parent_node_id: string | null; display_name: string | null; created_at: string; record_json: string;
        }>) {
          const nj = safeJsonParse(nr.record_json);
          const kind = resolveNodeKind(nr.id, nr.session_id, nj);
          nodeMetaById.set(nr.id, {
            title: nr.display_name?.trim() || (typeof nj?.displayName === "string" ? nj.displayName.trim() : null),
            kind,
            parentNodeId: nr.parent_node_id ?? (typeof nj?.parentNodeId === "string" ? nj.parentNodeId : null),
            createdAt: nr.created_at,
          });
          const day = nr.created_at?.slice(0, 10) ?? "";
          if (kind === "focus" || kind === "fork" || kind === "divergent") {
            const evType: TelemetryEventType = kind === "focus" ? "node_focus" : kind === "fork" ? "node_fork" : "node_divergent";
            trackDayUser(day, freshAccount.userId);
            trackDayFeature(day, evType, freshAccount.userId);
            eventsBatch.push({ id: `bf:${evType}:${nr.id}`, userId: freshAccount.userId, eventType: evType, occurredAt: nr.created_at });
            maybeFlush();
          }
        }
      }

      if (tables.has("research_documents")) {
        for (const dr of userDb.prepare("SELECT id, created_at FROM research_documents").iterate() as IterableIterator<{ id: string; created_at: string }>) {
          const day = dr.created_at?.slice(0, 10) ?? "";
          trackDayUser(day, freshAccount.userId);
          trackDayFeature(day, "document_import", freshAccount.userId);
          eventsBatch.push({ id: `bf:document_import:${dr.id}`, userId: freshAccount.userId, eventType: "document_import", occurredAt: dr.created_at });
          maybeFlush();
        }
      }
      if (tables.has("research_document_translation_tasks")) {
        for (const tr of userDb.prepare("SELECT id, created_at FROM research_document_translation_tasks").iterate() as IterableIterator<{ id: string; created_at: string }>) {
          const day = tr.created_at?.slice(0, 10) ?? "";
          trackDayUser(day, freshAccount.userId);
          trackDayFeature(day, "document_translation", freshAccount.userId);
          eventsBatch.push({ id: `bf:document_translation:${tr.id}`, userId: freshAccount.userId, eventType: "document_translation", occurredAt: tr.created_at });
          maybeFlush();
        }
      }

      // 流式遍历 research_tasks，并按主键按需读取当条任务的 input/output 消息（绝不整表载入 research_messages）
      if (tables.has("research_tasks") && tables.has("research_messages")) {
        const msgByIdStmt = userDb.prepare("SELECT record_json FROM research_messages WHERE id = ? LIMIT 1");
        const taskIter = userDb.prepare(
          "SELECT id, session_id, node_id, input_message_id, output_message_id, status, created_at, updated_at, record_json FROM research_tasks",
        ).iterate() as IterableIterator<{
          id: string; session_id: string; node_id: string | null; input_message_id: string; output_message_id: string;
          status: string; created_at: string; updated_at: string; record_json: string;
        }>;
        for (const tr of taskIter) {
          if (deps.signal?.aborted) break;
          if (!["completed", "stopped", "failed"].includes(tr.status)) continue;
          const inRow = msgByIdStmt.get(tr.input_message_id) as { record_json: string } | undefined;
          const outRow = msgByIdStmt.get(tr.output_message_id) as { record_json: string } | undefined;
          const inputMsg = safeJsonParse(inRow?.record_json);
          const outputMsg = safeJsonParse(outRow?.record_json);
          // 跳过继承前缀消息以及由划词/文档解释生长复制产生的记账任务（交由下方权威表统一入库，防双倍计数与主键抢占）
          if (!inputMsg || inputMsg.isInheritedPrefix || inputMsg.termPreviewId || outputMsg?.termPreviewId) continue;

          const tj = safeJsonParse(tr.record_json) ?? {};
          const attempt = typeof tj.generationAttempt === "number" && Number.isInteger(tj.generationAttempt) && tj.generationAttempt >= 1
            ? tj.generationAttempt
            : 1;
          const submittedAt = attempt > 1
            ? (typeof tj.startedAt === "string" ? tj.startedAt : tr.updated_at)
            : (typeof inputMsg.submittedAt === "string" ? inputMsg.submittedAt : tr.created_at);
          const completedAt = typeof tj.completedAt === "string" ? tj.completedAt : tr.updated_at;
          const day = submittedAt.slice(0, 10);
          const quotaStopped = tj.completionMetadata?.quotaStopped === true;
          const status: TelemetryTurnStatus = quotaStopped
            ? "quota_stopped"
            : tr.status === "failed" ? "failed" : tr.status === "stopped" ? "stopped" : "completed";
          const responseText = typeof outputMsg?.content === "string" ? outputMsg.content : "";
          const promptText = typeof inputMsg.content === "string" ? inputMsg.content : "";
          const latencyMs = safeDurationMs(submittedAt, completedAt);
          const isSlow = latencyMs !== null && latencyMs >= DEFAULT_SLOW_LATENCY_MS;
          const isToolsDegraded = Boolean(outputMsg?.toolsDegradedNotice);
          const hasAnomaly = status !== "completed" || attempt > 1 || isToolsDegraded || isSlow;

          trackDayUser(day, freshAccount.userId);
          let uTurns = dayTurnsByUser.get(day);
          if (!uTurns) { uTurns = new Map(); dayTurnsByUser.set(day, uTurns); }
          uTurns.set(freshAccount.userId, (uTurns.get(freshAccount.userId) ?? 0) + 1);
          if (hasAnomaly) trackDayAnomaly(day, status === "failed", isSlow);

          trackDayFeature(day, "direct_chat", freshAccount.userId);
          const usedWebSearch = Boolean(outputMsg?.webSearch?.calls?.length || outputMsg?.nativeWebSearch?.calls?.length);
          if (usedWebSearch) trackDayFeature(day, "web_search", freshAccount.userId);
          const usedViz = /(?:^|\n)```(?:viz|mermaid)\b/i.test(responseText);
          if (usedViz) trackDayFeature(day, "visualization", freshAccount.userId);

          const nid = tr.node_id || (typeof tj.nodeId === "string" ? tj.nodeId : tr.session_id);
          const nodeMeta = nodeMetaById.get(nid);
          const pruneBody = Boolean(retentionCutoffIso && submittedAt < retentionCutoffIso);
          turnsBatch.push({
            id: `${tr.id}:${attempt}`,
            userId: freshAccount.userId,
            sessionId: tr.session_id,
            nodeId: nid,
            taskId: tr.id,
            generationAttempt: attempt,
            purpose: "direct_chat",
            fundingSource: "unknown",
            model: typeof tj.executionIntent?.model?.model === "string"
              ? tj.executionIntent.model.model
              : typeof tj.model === "string" ? tj.model : "unknown",
            submittedAt,
            completedAt,
            latencyMs,
            status,
            promptText: pruneBody ? summarizePrunedPrompt(promptText) : promptText,
            responseText: pruneBody ? "" : responseText,
            isStopped: tr.status === "stopped",
            isRegenerated: attempt > 1,
            isQuotaStopped: quotaStopped,
            isFailed: tr.status === "failed",
            isToolsDegraded,
            isSlow,
            sessionTitle: sessionTitleById.get(tr.session_id) ?? null,
            nodeTitle: nodeMeta?.title ?? null,
            nodeKind: nodeMeta?.kind ?? (nid === tr.session_id ? "root" : null),
            parentNodeId: nodeMeta?.parentNodeId ?? null,
            sourceMessageId: tr.output_message_id,
            isBackfilled: true,
            bodyPruned: pruneBody,
          });
          eventsBatch.push({
            id: `daily:${freshAccount.userId}:${day}`,
            userId: freshAccount.userId,
            eventType: "daily_active",
            occurredAt: submittedAt,
          });
          eventsBatch.push({
            id: `ev:direct_chat:${tr.id}:${attempt}`,
            userId: freshAccount.userId,
            eventType: "direct_chat",
            occurredAt: submittedAt,
          });
          if (usedWebSearch) {
            eventsBatch.push({ id: `ev:web_search:${tr.id}:${attempt}`, userId: freshAccount.userId, eventType: "web_search", occurredAt: completedAt });
          }
          if (usedViz) {
            eventsBatch.push({ id: `ev:visualization:${tr.id}:${attempt}`, userId: freshAccount.userId, eventType: "visualization", occurredAt: completedAt });
          }
          maybeFlush();
        }
      }

      // Term previews（权威来源，保留原始父节点与划词锚点）
      if (!deps.signal?.aborted && tables.has("research_term_previews")) {
        const tpIter = userDb.prepare(
          "SELECT id, session_id, node_id, message_id, status, content, model, created_at, updated_at, started_at, completed_at, record_json FROM research_term_previews",
        ).iterate() as IterableIterator<{
          id: string; session_id: string; node_id: string; message_id: string; status: string; content: string; model: string | null;
          created_at: string; updated_at: string; started_at: string | null; completed_at: string | null; record_json: string;
        }>;
        for (const tp of tpIter) {
          if (deps.signal?.aborted) break;
          if (!["completed", "failed"].includes(tp.status)) continue;
          const pj = safeJsonParse(tp.record_json) ?? {};
          const attempt = typeof pj.generationAttempt === "number" && pj.generationAttempt >= 1 ? pj.generationAttempt : 1;
          const submittedAt = tp.started_at ?? tp.created_at;
          const completedAt = tp.completed_at ?? tp.updated_at;
          const day = submittedAt.slice(0, 10);
          const quotaStopped = pj.completionMetadata?.quotaStopped === true;
          const status: TelemetryTurnStatus = quotaStopped ? "quota_stopped" : tp.status === "failed" ? "failed" : "completed";
          const latencyMs = safeDurationMs(submittedAt, completedAt);
          const isSlow = latencyMs !== null && latencyMs >= DEFAULT_SLOW_LATENCY_MS;
          const hasAnomaly = status !== "completed" || attempt > 1 || isSlow;

          trackDayUser(day, freshAccount.userId);
          let uTurns = dayTurnsByUser.get(day);
          if (!uTurns) { uTurns = new Map(); dayTurnsByUser.set(day, uTurns); }
          uTurns.set(freshAccount.userId, (uTurns.get(freshAccount.userId) ?? 0) + 1);
          if (hasAnomaly) trackDayAnomaly(day, status === "failed", isSlow);
          trackDayFeature(day, "term_preview", freshAccount.userId);

          const nodeMeta = nodeMetaById.get(tp.node_id);
          const tpPrompt = (typeof pj.answerInput?.question === "string" && pj.answerInput.question.trim())
            ? pj.answerInput.question.trim()
            : (typeof pj.marker?.text === "string" ? pj.marker.text : "");
          const pruneBody = Boolean(retentionCutoffIso && submittedAt < retentionCutoffIso);
          turnsBatch.push({
            id: `${tp.id}:${attempt}`,
            userId: freshAccount.userId,
            sessionId: tp.session_id,
            nodeId: tp.node_id,
            taskId: tp.id,
            generationAttempt: attempt,
            purpose: "term_preview",
            fundingSource: "unknown",
            model: typeof pj.executionIntent?.model?.model === "string" ? pj.executionIntent.model.model : (tp.model ?? "unknown"),
            submittedAt,
            completedAt,
            latencyMs,
            status,
            promptText: pruneBody ? summarizePrunedPrompt(tpPrompt) : tpPrompt,
            responseText: pruneBody ? "" : (tp.content ?? ""),
            isRegenerated: attempt > 1,
            isQuotaStopped: quotaStopped,
            isFailed: tp.status === "failed",
            isSlow,
            sessionTitle: sessionTitleById.get(tp.session_id) ?? null,
            nodeTitle: nodeMeta?.title ?? null,
            nodeKind: nodeMeta?.kind ?? null,
            parentNodeId: nodeMeta?.parentNodeId ?? null,
            sourceMessageId: tp.message_id,
            markerText: typeof pj.marker?.text === "string" ? pj.marker.text : null,
            isBackfilled: true,
            bodyPruned: pruneBody,
          });
          eventsBatch.push({ id: `daily:${freshAccount.userId}:${day}`, userId: freshAccount.userId, eventType: "daily_active", occurredAt: submittedAt });
          eventsBatch.push({ id: `ev:term_preview:${tp.id}:${attempt}`, userId: freshAccount.userId, eventType: "term_preview", occurredAt: submittedAt });
          maybeFlush();
        }
      }

      // Document explanations（权威来源）
      if (!deps.signal?.aborted && tables.has("research_document_explanations")) {
        const deIter = userDb.prepare(
          "SELECT id, session_id, node_id, status, created_at, updated_at, record_json FROM research_document_explanations",
        ).iterate() as IterableIterator<{ id: string; session_id: string; node_id: string; status: string; created_at: string; updated_at: string; record_json: string }>;
        for (const de of deIter) {
          if (deps.signal?.aborted) break;
          if (!["completed", "failed"].includes(de.status)) continue;
          const ej = safeJsonParse(de.record_json) ?? {};
          const attempt = typeof ej.generationAttempt === "number" && ej.generationAttempt >= 1 ? ej.generationAttempt : 1;
          const submittedAt = typeof ej.startedAt === "string" ? ej.startedAt : de.created_at;
          const completedAt = typeof ej.completedAt === "string" ? ej.completedAt : de.updated_at;
          const day = submittedAt.slice(0, 10);
          const quotaStopped = ej.completionMetadata?.quotaStopped === true;
          const status: TelemetryTurnStatus = quotaStopped ? "quota_stopped" : de.status === "failed" ? "failed" : "completed";
          const latencyMs = safeDurationMs(submittedAt, completedAt);
          const isSlow = latencyMs !== null && latencyMs >= DEFAULT_SLOW_LATENCY_MS;
          const hasAnomaly = status !== "completed" || attempt > 1 || isSlow;

          trackDayUser(day, freshAccount.userId);
          let uTurns = dayTurnsByUser.get(day);
          if (!uTurns) { uTurns = new Map(); dayTurnsByUser.set(day, uTurns); }
          uTurns.set(freshAccount.userId, (uTurns.get(freshAccount.userId) ?? 0) + 1);
          if (hasAnomaly) trackDayAnomaly(day, status === "failed", isSlow);
          trackDayFeature(day, "term_preview", freshAccount.userId);

          const nodeMeta = nodeMetaById.get(de.node_id);
          const dePrompt = typeof ej.marker?.text === "string" ? ej.marker.text : "";
          const pruneBody = Boolean(retentionCutoffIso && submittedAt < retentionCutoffIso);
          turnsBatch.push({
            id: `${de.id}:${attempt}`,
            userId: freshAccount.userId,
            sessionId: de.session_id,
            nodeId: de.node_id,
            taskId: de.id,
            generationAttempt: attempt,
            purpose: "document_explanation",
            fundingSource: "unknown",
            model: typeof ej.executionIntent?.model?.model === "string"
              ? ej.executionIntent.model.model
              : typeof ej.model?.model === "string"
                ? ej.model.model
                : typeof ej.model === "string" ? ej.model : "unknown",
            submittedAt,
            completedAt,
            latencyMs,
            status,
            promptText: pruneBody ? summarizePrunedPrompt(dePrompt) : dePrompt,
            responseText: pruneBody ? "" : (typeof ej.content === "string" ? ej.content : ""),
            isRegenerated: attempt > 1,
            isQuotaStopped: quotaStopped,
            isFailed: de.status === "failed",
            isSlow,
            sessionTitle: sessionTitleById.get(de.session_id) ?? null,
            nodeTitle: nodeMeta?.title ?? null,
            nodeKind: nodeMeta?.kind ?? null,
            parentNodeId: nodeMeta?.parentNodeId ?? null,
            markerText: typeof ej.marker?.text === "string" ? ej.marker.text : null,
            isBackfilled: true,
            bodyPruned: pruneBody,
          });
          eventsBatch.push({ id: `daily:${freshAccount.userId}:${day}`, userId: freshAccount.userId, eventType: "daily_active", occurredAt: submittedAt });
          eventsBatch.push({ id: `ev:document_explanation:${de.id}`, userId: freshAccount.userId, eventType: "term_preview", occurredAt: submittedAt });
          maybeFlush();
        }
      }

      flushBatchForUser(freshAccount.userId, turnsBatch, eventsBatch);
      return true;
    });

    if (dbResult.kind === "ok") {
      scannedAccounts += 1;
    } else if (dbResult.kind === "error") {
      failedAccounts += 1;
      console.warn("Workspace telemetry backfill failed for user; will retry on next boot", {
        userId: freshAccount.userId.slice(0, 12),
        error: dbResult.error instanceof Error ? dbResult.error.message : String(dbResult.error),
      });
    }
  }

  // Persist permanent all-time daily rollups across all scanned historical days
  const allDays = new Set<string>([...dayActiveUsers.keys(), ...dayTurnsByUser.keys(), ...dayFeatureUsers.keys()]);
  const metricsBatch: Array<{
    dayUtc: string;
    dau: number;
    turns: number;
    activeQuestionUsers: number;
    singleTurnUsers: number;
    anomalyTurns: number;
    failedTurns: number;
    slowTurns: number;
  }> = [];
  const featuresBatch: Array<{ dayUtc: string; eventType: string; users: number; events: number }> = [];

  for (const day of allDays) {
    const uTurns = dayTurnsByUser.get(day);
    let turns = 0;
    let singleTurnUsers = 0;
    if (uTurns) {
      for (const cnt of uTurns.values()) {
        turns += cnt;
        if (cnt === 1) singleTurnUsers += 1;
      }
    }
    const anom = dayAnomalies.get(day);
    metricsBatch.push({
      dayUtc: day,
      dau: dayActiveUsers.get(day)?.size ?? 0,
      turns,
      activeQuestionUsers: uTurns?.size ?? 0,
      singleTurnUsers,
      anomalyTurns: anom?.anomaly ?? 0,
      failedTurns: anom?.failed ?? 0,
      slowTurns: anom?.slow ?? 0,
    });
    const fMap = dayFeatureUsers.get(day);
    if (fMap) {
      for (const [evType, stat] of fMap) {
        featuresBatch.push({ dayUtc: day, eventType: evType, users: stat.users.size, events: stat.events });
      }
    }
  }
  if (!deps.signal?.aborted && (metricsBatch.length > 0 || featuresBatch.length > 0)) {
    deps.telemetry.upsertDailyRollupRows(metricsBatch, featuresBatch);
  }

  const stampedComplete = failedAccounts === 0 && !deps.signal?.aborted;
  if (stampedComplete) {
    deps.telemetry.setMeta(markerKey, now.toISOString());
  }

  return {
    scannedAccounts,
    failedAccounts,
    insertedTurns,
    insertedEvents,
    rolledUpDays: allDays.size,
    stampedComplete,
  };
}
