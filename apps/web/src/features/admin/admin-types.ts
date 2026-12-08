import type {
  AdminCostTrendPoint,
  AdminResolvedGranularity,
  AdminTimeGranularity,
  AdminTimeRangePreset,
  AdminUsageCallFamily,
  TrialGrantDecision,
} from "@clew/capture-contracts";

export type AdminTabId =
  | "overview"
  | "analytics"
  | "conversations"
  | "usage"
  | "accounts"
  | "user"
  | "policy"
  | "models"
  | "health";

export interface AdminNavParams {
  tab: AdminTabId;
  userId?: string;
  sessionId?: string;
  nodeId?: string;
  taskId?: string;
  requestId?: string;
  category?: AdminUsageCallFamily;
  q?: string;
}

export type AdminNavigateFn = (target: AdminNavParams) => void;

export interface AntiAbuseConfig {
  enabled: boolean;
  requirePow: boolean;
  powBaseDifficulty: number;
  powMaxDifficulty: number;
  dedupeDeviceNonce: boolean;
  dedupeFingerprint: boolean;
  maxGrantsPerIp: number;
  maxGrantsPerSubnet: number;
  windowHours: number;
}

export const DEFAULT_ADMIN_ANTI_ABUSE: AntiAbuseConfig = {
  enabled: true,
  requirePow: false,
  powBaseDifficulty: 10,
  powMaxDifficulty: 14,
  dedupeDeviceNonce: true,
  dedupeFingerprint: true,
  maxGrantsPerIp: 0,
  maxGrantsPerSubnet: 0,
  windowHours: 24,
};

export interface UnknownBillingCall {
  id: string;
  userId: string;
  model: string;
  reservedCny: number;
  createdAt?: string;
  currency?: string;
  cnyPerUnit?: string | number;
}

export interface AdminBillingOverview {
  configured: boolean;
  model?: string;
  connections?: Array<{ id: string; enabled: boolean; models: Array<{ modelId: string }> }>;
  config: {
    trialCny: number;
    totalBudgetCny: number;
    enabled: boolean;
    allowOverrunLastTask?: boolean;
    guestAccessEnabled?: boolean;
    antiAbuse?: AntiAbuseConfig;
    emailBindBonusCny?: number;
  };
  availableCny: number;
  spentCny?: number;
  estimatedSettledCny?: number;
  inFlightCallsCount?: number;
  emailBonusSummary?: {
    claimsCount: number;
    totalGrantedCny: number;
  };
  dailyTrend?: Array<{
    date: string;
    requests: number;
    spentCny: number;
    userChargedCny: number;
  }>;
  accountSummary?: {
    total: number;
    active: number;
    disabled: number;
    deleted?: number;
  };
  accountBreakdown?: {
    deleting: number;
    email: number;
    guest: number;
    withPersonalKey: number;
  };
  unknown: UnknownBillingCall[];
}

export interface CostMetricsReportData {
  days: number;
  range?: AdminTimeRangePreset;
  granularity?: AdminResolvedGranularity;
  earliestDataDate?: string | null;
  source: "platform" | "personal" | "all";
  from: string;
  to: string;
  summary: {
    requests: number;
    completedRequests: number;
    totalSpendCny: number;
    totalUserChargedCny: number;
    inputTokens: number;
    cacheHitTokens: number;
    cacheMissTokens: number;
    cacheWriteTokens: number;
    outputTokens: number;
    weightedCacheHitRate: number;
    estimatedCacheSavingsCny: number;
  };
  byPurpose: Array<{
    purpose: string;
    requests: number;
    inputTokens: number;
    cacheHitTokens: number;
    cacheMissTokens: number;
    cacheWriteTokens: number;
    outputTokens: number;
    cacheHitRate: number;
    spendCny: number;
    estimatedSavingsCny: number;
  }>;
  byModel: Array<{
    model: string;
    requests: number;
    inputTokens: number;
    cacheHitTokens: number;
    outputTokens: number;
    cacheHitRate: number;
    spendCny: number;
  }>;
  byFunding?: Array<{
    fundingSource: string;
    requests: number;
    spendCny: number;
    userChargedCny: number;
    inputTokens: number;
    outputTokens: number;
  }>;
  byStatus?: Array<{ status: string; count: number }>;
  byReasonCode?: Array<{ reasonCode: string; count: number }>;
  latencyStats?: {
    p50LatencyMs: number | null;
    p95LatencyMs: number | null;
    p50TtftMs: number | null;
    p95TtftMs: number | null;
  };
  modelsList?: string[];
  daily: Array<{
    date: string;
    requests: number;
    spendCny: number;
    userChargedCny: number;
    inputTokens: number;
    cacheHitTokens: number;
    outputTokens: number;
    cacheHitRate: number;
  }>;
  series?: AdminCostTrendPoint[];
  topAccounts: Array<{
    userId: string;
    email: string | null;
    requests: number;
    inputTokens: number;
    cacheHitTokens: number;
    outputTokens: number;
    spendCny: number;
    userChargedCny: number;
  }>;
}

export interface SystemHealthSnapshot {
  generatedAt: string;
  process: {
    uptimeSec: number;
    nodeVersion: string;
    pid: number;
    releaseSha: string;
  };
  memory: {
    rssMb: number;
    heapUsedMb: number;
    heapTotalMb: number;
    externalMb: number;
  };
  runtimes: {
    active: number;
    max: number;
  };
  disk: {
    totalBytes: number;
    availableBytes: number;
    freeBytes: number;
    usedPercent: number;
  } | null;
  backup: {
    version: number;
    mode: string;
    name: string;
    createdAt: string;
    durationMs: number;
    ok: boolean;
    release: string;
    databaseCount: number;
    ageHours: number | null;
    sizeBytes?: number;
    skipped?: boolean;
    errorCode?: string;
    error?: string;
    availableBytes?: number;
    requiredBytes?: number;
  } | null;
  proxyHealth?: {
    trustedProxiesConfigured: boolean;
    untrustedForwardedCount: number;
    lastUntrustedForwardedAt?: string;
  };
  billing: {
    enabled: boolean;
    configured: boolean;
    globalAvailableCny: number;
    spentCny: number;
    estimatedSettledCny: number;
    unknownCount: number;
  };
  eventStats: {
    totalEvents: number;
    bufferSize: number;
    maxBufferSize: number;
    byCategory: Record<string, number>;
  };
  recentEvents: Array<{
    id: number;
    at: string;
    category: string;
    code: string;
    message: string;
    route?: string;
    statusCode?: number;
  }>;
  checkupBundle: Record<string, unknown>;
}

export interface AdminAccountRow {
  userId: string;
  email: string | null;
  role: "user" | "admin";
  status: "active" | "disabled" | "deleting" | "deleted";
  createdAt?: string;
  lastActiveAt?: string | null;
  requestCount?: number;
  accountType?: "guest" | "email" | "deleted";
  hasPersonalProvider?: boolean;
  trialGrantDecision?: TrialGrantDecision | null;
  deviceTag?: string | null;
  fingerprintTag?: string | null;
  wallet?: {
    grantedCny: number;
    spentCny: number;
    reservedCny: number;
    availableCny: number;
    reconciliationPending?: boolean;
    platformAvailable?: boolean;
  };
}

export interface WalletAdjustmentRow {
  id: string;
  userId: string;
  adminUserId: string;
  deltaCny: number;
  beforeGrantedCny: number;
  afterGrantedCny: number;
  reason: string;
  createdAt: string;
}

export function formatCny(value: number | null | undefined, maxFractionDigits = 6): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "0";
  return value.toLocaleString("zh-CN", { maximumFractionDigits: maxFractionDigits });
}

export function formatCnyFixed(value: number | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "0.00";
  if (Math.abs(value) >= 1) return value.toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 4 });
  if (value === 0) return "0.00";
  return value.toLocaleString("zh-CN", { maximumFractionDigits: 6 });
}

export function formatCompactNumber(value: number | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "0";
  if (Math.abs(value) >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  if (Math.abs(value) >= 10_000) return `${(value / 1_000).toFixed(1)}K`;
  return value.toLocaleString("zh-CN");
}

export function formatPercent(rate: number | null | undefined): string {
  if (rate === null || rate === undefined || !Number.isFinite(rate)) return "—";
  return `${(rate * 100).toFixed(1)}%`;
}

export function formatMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return "—";
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)}s`;
  return `${Math.round(ms)}ms`;
}

export function formatDateTime(iso?: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 19);
  return d.toLocaleString("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}

export function formatDateShort(iso?: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 16);
  return d.toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

export function formatTimeShort(iso?: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 19);
  return d.toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}

export function formatBillingAdjustmentKind(kind: string): {
  label: string;
  tone: "accent" | "neutral";
} {
  if (kind === "user_refund" || kind === "refund") {
    return { label: "退款调整", tone: "accent" };
  }
  if (kind === "supplier_bill") {
    return { label: "实单核对", tone: "neutral" };
  }
  if (kind === "admin_release_zero") {
    return { label: "归零释放", tone: "neutral" };
  }
  if (kind === "admin_settle_estimated") {
    return { label: "估算结清", tone: "neutral" };
  }
  return { label: kind, tone: "neutral" };
}

export function getPurposeFamily(purpose?: string | null, recordKind?: string | null): {
  family: "foreground_qa" | "document_ops" | "background_aux" | "other";
  label: string;
  tone: "accent" | "fork" | "neutral";
} {
  if (
    recordKind === "parser_operation" ||
    recordKind === "http" ||
    purpose === "document_translation" ||
    purpose === "document_parsing" ||
    purpose === "import_chapter_parsing"
  ) {
    return { family: "document_ops", label: "文档与解析", tone: "fork" };
  }
  if (purpose === "direct_chat" || purpose === "chat" || purpose === "research_chat" || purpose === "term_preview" || purpose === "document_explanation") {
    return { family: "foreground_qa", label: "前台问答", tone: "accent" };
  }
  if (
    purpose === "node_naming" ||
    purpose === "session_titling" ||
    purpose === "term_marker_extraction" ||
    purpose === "term_entity_verification" ||
    purpose === "knowledge_cloud_grouping" ||
    purpose === "learning_memory" ||
    purpose === "learning_memory_selection" ||
    purpose === "query_reformulation" ||
    purpose === "external_search" ||
    purpose === "deepseek-search" ||
    purpose === "deepseek-fetch" ||
    purpose === "connection_test"
  ) {
    return { family: "background_aux", label: "后台辅助", tone: "neutral" };
  }
  return { family: "other", label: "其他", tone: "neutral" };
}

export function getGranularityLabel(granularity?: AdminTimeGranularity | AdminResolvedGranularity): string {
  if (granularity === "day") return "按日";
  if (granularity === "week") return "按周";
  if (granularity === "month") return "按月";
  return "自动";
}
