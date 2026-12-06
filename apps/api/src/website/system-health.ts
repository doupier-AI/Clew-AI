import { readFile, statfs } from "node:fs/promises";
import { join } from "node:path";
import { sanitizeSensitiveText } from "@clew/model-gateway";

export type HealthEventCategory =
  | "lifecycle"
  | "http_5xx"
  | "upstream_error"
  | "sqlite_busy"
  | "uncaught_error";

export interface SystemHealthEvent {
  id: number;
  at: string;
  category: HealthEventCategory;
  code: string;
  message: string;
  route?: string;
  statusCode?: number;
}

export interface BackupStatusSummary {
  version: number;
  mode: "online" | "offline" | string;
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
  lastSuccessName?: string;
  lastSuccessAt?: string;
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
  backup: BackupStatusSummary | null;
  proxyHealth: {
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
    byCategory: Record<HealthEventCategory, number>;
  };
  recentEvents: SystemHealthEvent[];
  checkupBundle: {
    schemaVersion: 1;
    generatedAt: string;
    process: SystemHealthSnapshot["process"];
    memory: SystemHealthSnapshot["memory"];
    runtimes: SystemHealthSnapshot["runtimes"];
    disk: SystemHealthSnapshot["disk"];
    backup: BackupStatusSummary | null;
    proxyHealth: SystemHealthSnapshot["proxyHealth"];
    billing: SystemHealthSnapshot["billing"];
    eventStats: SystemHealthSnapshot["eventStats"];
    recentEvents: SystemHealthEvent[];
  };
}

const MAX_HEALTH_EVENTS = 500;
const UNTRUSTED_PROXY_EVENT_COOLDOWN_MS = 5 * 60_000;

export function sanitizeHealthText(input: unknown, maxLength = 200): string {
  const raw = typeof input === "string"
    ? input
    : input instanceof Error
      ? input.message
      : input === undefined || input === null
        ? ""
        : String(input);
  const pathRedacted = raw.replace(
    /(?:[\\/][A-Za-z0-9._-]+)*[\\/]users[\\/][0-9a-f-]{8,}(?:[\\/][^\s,;)]*)?/gi,
    "/users/[REDACTED]",
  );
  return sanitizeSensitiveText(pathRedacted, maxLength);
}

function sanitizeRoute(raw: string | undefined): string | undefined {
  if (!raw || typeof raw !== "string") return undefined;
  const pathname = raw.split("?")[0]?.split("#")[0] ?? "";
  const clean = sanitizeHealthText(pathname, 120);
  return clean || undefined;
}

function roundMb(bytes: number): number {
  return Math.round((bytes / (1024 * 1024)) * 10) / 10;
}

export class WebsiteHealthMonitor {
  private readonly events: SystemHealthEvent[] = [];
  private nextId = 1;
  private totalEvents = 0;
  private untrustedForwardedCount = 0;
  private lastUntrustedForwardedAt?: string;
  private lastUntrustedProxyEventMs = 0;
  private readonly byCategory: Record<HealthEventCategory, number> = {
    lifecycle: 0,
    http_5xx: 0,
    upstream_error: 0,
    sqlite_busy: 0,
    uncaught_error: 0,
  };

  constructor(private readonly dataRoot: string) {}

  recordUntrustedProxyHeader(route?: string): void {
    const nowMs = Date.now();
    this.untrustedForwardedCount += 1;
    this.lastUntrustedForwardedAt = new Date(nowMs).toISOString();
    if (nowMs - this.lastUntrustedProxyEventMs >= UNTRUSTED_PROXY_EVENT_COOLDOWN_MS) {
      this.lastUntrustedProxyEventMs = nowMs;
      this.recordEvent({
        category: "lifecycle",
        code: "untrusted_forwarded_header",
        message: "检测到含 X-Forwarded-For 的请求未命中 CLEW_TRUSTED_PROXIES 白名单，已忽略其代理头。请核对反代网段配置。",
        route,
      });
    }
  }

  recordEvent(input: {
    category: HealthEventCategory;
    code: string;
    message: string;
    route?: string;
    statusCode?: number;
  }): SystemHealthEvent {
    const event: SystemHealthEvent = {
      id: this.nextId++,
      at: new Date().toISOString(),
      category: input.category,
      code: sanitizeHealthText(input.code, 64) || "unknown",
      message: sanitizeHealthText(input.message, 200) || "(no detail)",
      ...(input.route ? { route: sanitizeRoute(input.route) } : {}),
      ...(typeof input.statusCode === "number" && Number.isFinite(input.statusCode)
        ? { statusCode: Math.trunc(input.statusCode) }
        : {}),
    };
    this.totalEvents += 1;
    this.byCategory[input.category] = (this.byCategory[input.category] ?? 0) + 1;
    if (this.events.length >= MAX_HEALTH_EVENTS) {
      this.events.shift();
    }
    this.events.push(event);
    return event;
  }

  private async readDiskStats(): Promise<SystemHealthSnapshot["disk"]> {
    try {
      const stats = await statfs(this.dataRoot);
      const bsize = Number(stats.bsize);
      const totalBytes = Number(stats.blocks) * bsize;
      const availableBytes = Number(stats.bavail) * bsize;
      const freeBytes = Number(stats.bfree) * bsize;
      if (!Number.isFinite(totalBytes) || totalBytes <= 0) return null;
      const usedPercent = Math.max(0, Math.min(100, Math.round(((totalBytes - availableBytes) / totalBytes) * 1000) / 10));
      return { totalBytes, availableBytes, freeBytes, usedPercent };
    } catch {
      return null;
    }
  }

  private async readBackupStatus(nowMs: number): Promise<BackupStatusSummary | null> {
    try {
      const raw = await readFile(join(this.dataRoot, "backup-status.json"), "utf8");
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (typeof parsed.createdAt !== "string" || typeof parsed.mode !== "string") return null;
      const createdMs = Date.parse(parsed.createdAt);
      const ageHours = Number.isFinite(createdMs)
        ? Math.max(0, Math.round(((nowMs - createdMs) / 3_600_000) * 100) / 100)
        : null;
      return {
        version: typeof parsed.version === "number" ? parsed.version : 1,
        mode: sanitizeHealthText(parsed.mode, 24),
        name: typeof parsed.name === "string" ? sanitizeHealthText(parsed.name, 80) : "",
        createdAt: sanitizeHealthText(parsed.createdAt, 40),
        durationMs: typeof parsed.durationMs === "number" && Number.isFinite(parsed.durationMs) ? Math.max(0, Math.round(parsed.durationMs)) : 0,
        ok: parsed.ok === true,
        release: typeof parsed.release === "string" ? sanitizeHealthText(parsed.release, 64) : "unknown",
        databaseCount: typeof parsed.databaseCount === "number" && Number.isFinite(parsed.databaseCount) ? Math.max(0, Math.round(parsed.databaseCount)) : 0,
        ageHours,
        ...(typeof parsed.sizeBytes === "number" && Number.isFinite(parsed.sizeBytes) && parsed.sizeBytes >= 0 ? { sizeBytes: Math.round(parsed.sizeBytes) } : {}),
        ...(parsed.skipped === true ? { skipped: true } : {}),
        ...(typeof parsed.errorCode === "string" && parsed.errorCode ? { errorCode: sanitizeHealthText(parsed.errorCode, 48) } : {}),
        ...(typeof parsed.error === "string" && parsed.error ? { error: sanitizeHealthText(parsed.error, 200) } : {}),
        ...(typeof parsed.availableBytes === "number" && Number.isFinite(parsed.availableBytes) && parsed.availableBytes >= 0 ? { availableBytes: Math.round(parsed.availableBytes) } : {}),
        ...(typeof parsed.requiredBytes === "number" && Number.isFinite(parsed.requiredBytes) && parsed.requiredBytes >= 0 ? { requiredBytes: Math.round(parsed.requiredBytes) } : {}),
        ...(typeof parsed.lastSuccessName === "string" && parsed.lastSuccessName ? { lastSuccessName: sanitizeHealthText(parsed.lastSuccessName, 80) } : {}),
        ...(typeof parsed.lastSuccessAt === "string" && parsed.lastSuccessAt ? { lastSuccessAt: sanitizeHealthText(parsed.lastSuccessAt, 40) } : {}),
      };
    } catch {
      return null;
    }
  }

  async snapshot(deps: {
    activeRuntimes: number;
    maxRuntimes: number;
    billing: SystemHealthSnapshot["billing"];
    trustedProxiesConfigured?: boolean;
  }): Promise<SystemHealthSnapshot> {
    const now = new Date();
    const generatedAt = now.toISOString();
    const mem = process.memoryUsage();
    const processInfo: SystemHealthSnapshot["process"] = {
      uptimeSec: Math.round(process.uptime()),
      nodeVersion: process.version,
      pid: process.pid,
      releaseSha: sanitizeHealthText(
        process.env.CLEW_RELEASE_SHA ?? process.env.CLEW_IMAGE_SHA ?? process.env.GIT_SHA ?? "development",
        64,
      ),
    };
    const memory: SystemHealthSnapshot["memory"] = {
      rssMb: roundMb(mem.rss),
      heapUsedMb: roundMb(mem.heapUsed),
      heapTotalMb: roundMb(mem.heapTotal),
      externalMb: roundMb(mem.external),
    };
    const runtimes = {
      active: deps.activeRuntimes,
      max: deps.maxRuntimes,
    };
    const [disk, backup] = await Promise.all([
      this.readDiskStats(),
      this.readBackupStatus(now.getTime()),
    ]);
    const eventStats: SystemHealthSnapshot["eventStats"] = {
      totalEvents: this.totalEvents,
      bufferSize: this.events.length,
      maxBufferSize: MAX_HEALTH_EVENTS,
      byCategory: { ...this.byCategory },
    };
    const recentEvents = this.events.slice(-50).reverse();
    const proxyHealth: SystemHealthSnapshot["proxyHealth"] = {
      trustedProxiesConfigured: deps.trustedProxiesConfigured === true,
      untrustedForwardedCount: this.untrustedForwardedCount,
      ...(this.lastUntrustedForwardedAt ? { lastUntrustedForwardedAt: this.lastUntrustedForwardedAt } : {}),
    };
    const checkupBundle: SystemHealthSnapshot["checkupBundle"] = {
      schemaVersion: 1,
      generatedAt,
      process: processInfo,
      memory,
      runtimes,
      disk,
      backup,
      proxyHealth,
      billing: deps.billing,
      eventStats,
      recentEvents: this.events.slice(-20).reverse(),
    };
    return {
      generatedAt,
      process: processInfo,
      memory,
      runtimes,
      disk,
      backup,
      proxyHealth,
      billing: deps.billing,
      eventStats,
      recentEvents,
      checkupBundle,
    };
  }
}
