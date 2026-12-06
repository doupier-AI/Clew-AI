import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { TrialGrantDecision } from "@clew/capture-contracts";
import type { WebsiteSecrets } from "./crypto.js";
import { WebsiteError } from "./accounts.js";
import { clientIpSubnet } from "./config.js";

export type { TrialGrantDecision };

export interface WebsiteAntiAbuseConfig {
  /** 是否启用四层防白嫖领额检测。 */
  enabled: boolean;
  /** 是否要求自托管 SHA-256 PoW 挑战才能领取免费体验额度。 */
  requirePow: boolean;
  /** 基础 PoW 前导零比特数（0..20）。 */
  powBaseDifficulty: number;
  /** 动态抬升后的最高 PoW 前导零比特数（0..20）。 */
  powMaxDifficulty: number;
  /** 是否启用 L1 冗余设备标识去重。 */
  dedupeDeviceNonce: boolean;
  /** 是否启用 L2 浏览器指纹去重。 */
  dedupeFingerprint: boolean;
  /** 单 IP 在滑动窗口内最多免费领额次数（0 表示不限制）。 */
  maxGrantsPerIp: number;
  /** 同 /24（IPv6 /56）网段在滑动窗口内最多免费领额次数（0 表示不限制）。 */
  maxGrantsPerSubnet: number;
  /** 滑动窗口小时数（1..720）。 */
  windowHours: number;
}

export const MAX_POW_DIFFICULTY = 20;
const LEGACY_MAX_POW_DIFFICULTY = 24;

export const DEFAULT_ANTI_ABUSE_CONFIG: WebsiteAntiAbuseConfig = {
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

export interface AntiAbuseChallengeContext {
  clientIp?: string;
  ipHmac?: string;
  subnetHmac?: string;
  deviceNonceHmac?: string;
  fingerprintHmac?: string;
  token?: string;
}

export interface AntiAbuseChallengeResult {
  ok: boolean;
  reason?: string;
}

/**
 * 服务端预留的人机/风控挑战校验抽象接口。
 * 默认使用零外网的 NoopAntiAbuseChallengeVerifier（大陆单机无外网依赖），
 * 后续按需接入自建或外部挑战服务时实现此接口即可，无需改写主流程。
 */
export interface AntiAbuseChallengeVerifier {
  readonly name: string;
  verify(context: AntiAbuseChallengeContext): Promise<AntiAbuseChallengeResult> | AntiAbuseChallengeResult;
}

export const NoopAntiAbuseChallengeVerifier: AntiAbuseChallengeVerifier = {
  name: "noop",
  verify() {
    return { ok: true };
  },
};

export interface TrialPowChallenge {
  required: true;
  challengeId: string;
  nonce: string;
  difficulty: number;
  expiresAt: string;
  ttlMs: number;
  signature: string;
}

export type TrialChallengeResponse =
  | { required: false; difficulty: 0 }
  | TrialPowChallenge;

export interface TrialPowSubmission {
  challengeId: string;
  nonce: string;
  solution: string;
  expiresAt: string;
  signature: string;
}

export interface AnonymousSignInAntiAbuseInput {
  deviceNonce?: string;
  fingerprint?: string;
  pow?: TrialPowSubmission;
  challengeToken?: string;
}

export interface TrialGrantEvaluation {
  decision: TrialGrantDecision;
  granted: boolean;
  powDifficulty: number;
  deviceNonceHmac: string | null;
  fingerprintHmac: string | null;
  ipHmac: string | null;
  subnetHmac: string | null;
  reason?: string;
}

const CHALLENGE_TTL_MS = 120_000;
const MAX_PENDING_CHALLENGES_PER_IP = 40;
const DEFAULT_CHALLENGE_RATE_WINDOW_MS = 60_000;
const DEFAULT_CHALLENGE_RATE_MAX = 30;
const DEFAULT_INVITE_RATE_WINDOW_MS = 60_000;
const DEFAULT_INVITE_RATE_MAX = 20;
const MAX_CHALLENGE_RATE_BUCKETS = 10_000;

export interface ChallengeRateLimitOptions {
  windowMs?: number;
  maxRequests?: number;
}

export function parseEnvDifficultyOverride(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > LEGACY_MAX_POW_DIFFICULTY) return undefined;
  return Math.min(MAX_POW_DIFFICULTY, parsed);
}

export function defaultAntiAbuseConfig(overrides?: Partial<WebsiteAntiAbuseConfig>): WebsiteAntiAbuseConfig {
  const envBase = parseEnvDifficultyOverride(process.env.CLEW_POW_BASE_DIFFICULTY);
  const envMax = parseEnvDifficultyOverride(process.env.CLEW_POW_MAX_DIFFICULTY);
  const base = Math.min(MAX_POW_DIFFICULTY, overrides?.powBaseDifficulty ?? envBase ?? DEFAULT_ANTI_ABUSE_CONFIG.powBaseDifficulty);
  const max = Math.max(base, Math.min(MAX_POW_DIFFICULTY, overrides?.powMaxDifficulty ?? envMax ?? DEFAULT_ANTI_ABUSE_CONFIG.powMaxDifficulty));
  return {
    ...DEFAULT_ANTI_ABUSE_CONFIG,
    ...overrides,
    powBaseDifficulty: base,
    powMaxDifficulty: max,
  };
}

export function normalizeAntiAbuseConfig(
  raw: Partial<WebsiteAntiAbuseConfig> | undefined,
  fallback: WebsiteAntiAbuseConfig = defaultAntiAbuseConfig(),
): WebsiteAntiAbuseConfig {
  const enabled = typeof raw?.enabled === "boolean" ? raw.enabled : fallback.enabled;
  const requirePow = typeof raw?.requirePow === "boolean" ? raw.requirePow : fallback.requirePow;
  const dedupeDeviceNonce = typeof raw?.dedupeDeviceNonce === "boolean" ? raw.dedupeDeviceNonce : fallback.dedupeDeviceNonce;
  const dedupeFingerprint = typeof raw?.dedupeFingerprint === "boolean" ? raw.dedupeFingerprint : fallback.dedupeFingerprint;
  // 向后兼容历史持久化配置（原上限 24 bit）：读取旧 JSON 时平滑夹紧到 MAX_POW_DIFFICULTY（20 bit）。
  const powBaseDifficulty = typeof raw?.powBaseDifficulty === "number" && Number.isInteger(raw.powBaseDifficulty) && raw.powBaseDifficulty >= 0 && raw.powBaseDifficulty <= LEGACY_MAX_POW_DIFFICULTY
    ? Math.min(MAX_POW_DIFFICULTY, raw.powBaseDifficulty)
    : fallback.powBaseDifficulty;
  const rawMax = typeof raw?.powMaxDifficulty === "number" && Number.isInteger(raw.powMaxDifficulty) && raw.powMaxDifficulty >= 0 && raw.powMaxDifficulty <= LEGACY_MAX_POW_DIFFICULTY
    ? Math.min(MAX_POW_DIFFICULTY, raw.powMaxDifficulty)
    : fallback.powMaxDifficulty;
  const powMaxDifficulty = Math.max(powBaseDifficulty, rawMax);
  const maxGrantsPerIp = typeof raw?.maxGrantsPerIp === "number" && Number.isInteger(raw.maxGrantsPerIp) && raw.maxGrantsPerIp >= 0 && raw.maxGrantsPerIp <= 10_000
    ? raw.maxGrantsPerIp
    : fallback.maxGrantsPerIp;
  const maxGrantsPerSubnet = typeof raw?.maxGrantsPerSubnet === "number" && Number.isInteger(raw.maxGrantsPerSubnet) && raw.maxGrantsPerSubnet >= 0 && raw.maxGrantsPerSubnet <= 50_000
    ? raw.maxGrantsPerSubnet
    : fallback.maxGrantsPerSubnet;
  const windowHours = typeof raw?.windowHours === "number" && Number.isInteger(raw.windowHours) && raw.windowHours >= 1 && raw.windowHours <= 720
    ? raw.windowHours
    : fallback.windowHours;
  return {
    enabled,
    requirePow,
    powBaseDifficulty,
    powMaxDifficulty,
    dedupeDeviceNonce,
    dedupeFingerprint,
    maxGrantsPerIp,
    maxGrantsPerSubnet,
    windowHours,
  };
}

export function validateAntiAbuseConfigInput(raw: Partial<WebsiteAntiAbuseConfig>): void {
  if (raw.enabled !== undefined && typeof raw.enabled !== "boolean") {
    throw new WebsiteError(400, "invalid_request", "防白嫖开关参数无效。");
  }
  if (raw.requirePow !== undefined && typeof raw.requirePow !== "boolean") {
    throw new WebsiteError(400, "invalid_request", "PoW 挑战开关参数无效。");
  }
  if (raw.dedupeDeviceNonce !== undefined && typeof raw.dedupeDeviceNonce !== "boolean") {
    throw new WebsiteError(400, "invalid_request", "设备标识去重开关参数无效。");
  }
  if (raw.dedupeFingerprint !== undefined && typeof raw.dedupeFingerprint !== "boolean") {
    throw new WebsiteError(400, "invalid_request", "浏览器指纹去重开关参数无效。");
  }
  if (raw.powBaseDifficulty !== undefined && (!Number.isInteger(raw.powBaseDifficulty) || raw.powBaseDifficulty < 0 || raw.powBaseDifficulty > MAX_POW_DIFFICULTY)) {
    throw new WebsiteError(400, "invalid_request", `基础 PoW 难度必须为 0 到 ${MAX_POW_DIFFICULTY} 的整数。`);
  }
  if (raw.powMaxDifficulty !== undefined && (!Number.isInteger(raw.powMaxDifficulty) || raw.powMaxDifficulty < 0 || raw.powMaxDifficulty > MAX_POW_DIFFICULTY)) {
    throw new WebsiteError(400, "invalid_request", `最高 PoW 难度必须为 0 到 ${MAX_POW_DIFFICULTY} 的整数。`);
  }
  if (raw.powBaseDifficulty !== undefined && raw.powMaxDifficulty !== undefined && raw.powMaxDifficulty < raw.powBaseDifficulty) {
    throw new WebsiteError(400, "invalid_request", "最高 PoW 难度不能低于基础难度。");
  }
  if (raw.maxGrantsPerIp !== undefined && (!Number.isInteger(raw.maxGrantsPerIp) || raw.maxGrantsPerIp < 0 || raw.maxGrantsPerIp > 10_000)) {
    throw new WebsiteError(400, "invalid_request", "单 IP 领额上限必须为 0 到 10000 的整数。");
  }
  if (raw.maxGrantsPerSubnet !== undefined && (!Number.isInteger(raw.maxGrantsPerSubnet) || raw.maxGrantsPerSubnet < 0 || raw.maxGrantsPerSubnet > 50_000)) {
    throw new WebsiteError(400, "invalid_request", "同网段领额上限必须为 0 到 50000 的整数。");
  }
  if (raw.windowHours !== undefined && (!Number.isInteger(raw.windowHours) || raw.windowHours < 1 || raw.windowHours > 720)) {
    throw new WebsiteError(400, "invalid_request", "限额统计窗口必须为 1 到 720 小时。");
  }
}

export function trialGrantDecisionReason(decision: TrialGrantDecision): string | undefined {
  switch (decision) {
    case "duplicate_device":
      return "当前设备已领取过免费体验额度，本次访客账号初始额度为 ¥0；你可以配置个人 API Key 或绑定已有邮箱账号继续使用。";
    case "duplicate_fingerprint":
      return "当前浏览器环境已领取过免费体验额度，本次访客账号初始额度为 ¥0；你可以配置个人 API Key 或绑定已有邮箱账号继续使用。";
    case "pow_invalid":
      return "安全校验未通过或已过期，本次访客账号初始额度为 ¥0；你可以配置个人 API Key 或绑定已有邮箱账号继续使用。";
    case "ip_rate_limited":
      return "当前网络出口近期领取体验额度次数已达上限，本次访客账号初始额度为 ¥0；你可以配置个人 API Key 或绑定已有邮箱账号继续使用。";
    case "subnet_rate_limited":
      return "当前所在网络区域近期领取体验额度次数已达上限，本次访客账号初始额度为 ¥0；你可以配置个人 API Key 或绑定已有邮箱账号继续使用。";
    case "challenge_rejected":
      return "未能通过免费额度领取校验，本次访客账号初始额度为 ¥0；你可以配置个人 API Key 或绑定已有邮箱账号继续使用。";
    default:
      return undefined;
  }
}

function hmacWithPurpose(secrets: WebsiteSecrets, purpose: string, value: string): string {
  return createHmac("sha256", secrets.derive(purpose)).update(value).digest("hex");
}

function normalizeToken(raw: unknown, minLen: number, maxLen: number): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (trimmed.length < minLen || trimmed.length > maxLen) return undefined;
  if (/[\x00-\x1f\x7f]/.test(trimmed)) return undefined;
  return trimmed;
}

export function hmacDeviceNonce(secrets: WebsiteSecrets, raw: unknown): string | null {
  const token = normalizeToken(raw, 8, 128);
  return token ? hmacWithPurpose(secrets, "anti-abuse:device", token) : null;
}

export function hmacFingerprint(secrets: WebsiteSecrets, raw: unknown): string | null {
  const token = normalizeToken(raw, 6, 128);
  return token ? hmacWithPurpose(secrets, "anti-abuse:fingerprint", token) : null;
}

export function hmacInviteCode(secrets: WebsiteSecrets, raw: unknown): string | null {
  const token = normalizeToken(raw, 8, 128);
  return token ? hmacWithPurpose(secrets, "anti-abuse:invite", token) : null;
}

export function hmacClientIp(secrets: WebsiteSecrets, ip: string | undefined): string | null {
  if (!ip) return null;
  return hmacWithPurpose(secrets, "anti-abuse:ip", ip);
}

export function hmacClientSubnet(secrets: WebsiteSecrets, ip: string | undefined): string | null {
  const subnet = clientIpSubnet(ip);
  if (!subnet) return null;
  return hmacWithPurpose(secrets, "anti-abuse:subnet", subnet);
}

export function hmacEmail(secrets: WebsiteSecrets, email: string): string {
  return hmacWithPurpose(secrets, "anti-abuse:email", email.trim().toLowerCase());
}

export function hasLeadingZeroBits(bytes: Uint8Array, difficulty: number): boolean {
  if (difficulty <= 0) return true;
  if (difficulty > bytes.length * 8) return false;
  const fullBytes = Math.floor(difficulty / 8);
  const remBits = difficulty % 8;
  for (let i = 0; i < fullBytes; i++) {
    if (bytes[i] !== 0) return false;
  }
  if (remBits > 0) {
    const mask = (0xff << (8 - remBits)) & 0xff;
    if ((bytes[fullBytes]! & mask) !== 0) return false;
  }
  return true;
}

export function computeTrialPowDigest(challengeId: string, nonce: string, solution: string): Uint8Array {
  return createHash("sha256").update(`${challengeId}:${nonce}:${solution}`, "utf8").digest();
}

export function solveTrialPow(challenge: Pick<TrialPowChallenge, "challengeId" | "nonce" | "difficulty">, maxIterations = 2_000_000): string {
  for (let i = 0; i < maxIterations; i++) {
    const solution = i.toString(36);
    if (hasLeadingZeroBits(computeTrialPowDigest(challenge.challengeId, challenge.nonce, solution), challenge.difficulty)) {
      return solution;
    }
  }
  throw new Error(`Failed to solve trial PoW at difficulty ${challenge.difficulty} within ${maxIterations} iterations`);
}

export function parseAnonymousAntiAbuseInput(body: Record<string, unknown>): AnonymousSignInAntiAbuseInput {
  const deviceNonce = normalizeToken(body.deviceNonce, 8, 128);
  const fingerprint = normalizeToken(body.fingerprint, 6, 128);
  const challengeToken = normalizeToken(body.challengeToken, 1, 2048);
  let pow: TrialPowSubmission | undefined;
  if (body.pow && typeof body.pow === "object" && !Array.isArray(body.pow)) {
    const rawPow = body.pow as Record<string, unknown>;
    const challengeId = normalizeToken(rawPow.challengeId, 8, 128);
    const nonce = normalizeToken(rawPow.nonce, 8, 128);
    const solution = normalizeToken(rawPow.solution, 1, 64);
    const expiresAt = normalizeToken(rawPow.expiresAt, 10, 64);
    const signature = normalizeToken(rawPow.signature, 16, 128);
    if (challengeId && nonce && solution && expiresAt && signature) {
      pow = { challengeId, nonce, solution, expiresAt, signature };
    }
  }
  return {
    ...(deviceNonce ? { deviceNonce } : {}),
    ...(fingerprint ? { fingerprint } : {}),
    ...(pow ? { pow } : {}),
    ...(challengeToken ? { challengeToken } : {}),
  };
}

export class WebsiteAntiAbuse {
  private readonly challengeKey: Buffer;
  private readonly challengeRateWindowMs: number;
  private readonly challengeRateMax: number;
  private readonly challengeRateBuckets = new Map<string, number[]>();
  private readonly inviteRateWindowMs: number;
  private readonly inviteRateMax: number;
  private readonly inviteRateBuckets = new Map<string, number[]>();
  constructor(
    private readonly database: DatabaseSync,
    private readonly secrets: WebsiteSecrets,
    readonly verifier: AntiAbuseChallengeVerifier = NoopAntiAbuseChallengeVerifier,
    options: {
      challengeRateLimit?: ChallengeRateLimitOptions;
      inviteRateLimit?: ChallengeRateLimitOptions;
    } = {},
  ) {
    this.challengeKey = secrets.derive("anti-abuse:trial-challenge");
    this.challengeRateWindowMs = Math.max(1_000, options.challengeRateLimit?.windowMs ?? DEFAULT_CHALLENGE_RATE_WINDOW_MS);
    this.challengeRateMax = Math.max(1, options.challengeRateLimit?.maxRequests ?? DEFAULT_CHALLENGE_RATE_MAX);
    this.inviteRateWindowMs = Math.max(1_000, options.inviteRateLimit?.windowMs ?? DEFAULT_INVITE_RATE_WINDOW_MS);
    this.inviteRateMax = Math.max(1, options.inviteRateLimit?.maxRequests ?? DEFAULT_INVITE_RATE_MAX);
  }

  private enforceWindowBucket(
    buckets: Map<string, number[]>,
    key: string,
    windowMs: number,
    maxRequests: number,
    nowMs: number,
    code: string,
    message: string,
  ): void {
    const cutoff = nowMs - windowMs;
    const existing = buckets.get(key);
    const active = existing ? existing.filter((ts) => ts > cutoff) : [];
    if (active.length >= maxRequests) {
      buckets.set(key, active);
      throw new WebsiteError(429, code, message);
    }
    active.push(nowMs);
    buckets.set(key, active);
    if (buckets.size > MAX_CHALLENGE_RATE_BUCKETS) {
      for (const [bucketKey, timestamps] of buckets) {
        if (timestamps.length === 0 || timestamps[timestamps.length - 1]! <= cutoff) {
          buckets.delete(bucketKey);
        }
        if (buckets.size <= MAX_CHALLENGE_RATE_BUCKETS) break;
      }
      if (buckets.size > MAX_CHALLENGE_RATE_BUCKETS) {
        const oldestKey = buckets.keys().next().value;
        if (oldestKey !== undefined) buckets.delete(oldestKey);
      }
    }
  }

  /**
   * 内存按 IP 滑动窗口限流：在进入 SQLite BEGIN IMMEDIATE 写锁前拦截高频发题洪水。
   */
  private enforceChallengeRateLimit(ipKey: string, nowMs: number): void {
    this.enforceWindowBucket(
      this.challengeRateBuckets,
      ipKey,
      this.challengeRateWindowMs,
      this.challengeRateMax,
      nowMs,
      "challenge_rate_limited",
      "安全校验请求过于频繁，请稍后再试。",
    );
  }

  /**
   * 邀请口令核销/门禁独立滑动窗口限流（按 IP 与账号分别计数，绝不触碰 SQLite）。
   */
  enforceInviteRateLimit(input: { clientIp?: string; userId?: string; now?: Date }): void {
    const nowMs = (input.now ?? new Date()).getTime();
    const keys: string[] = [];
    if (input.clientIp) keys.push(`ip:${hmacClientIp(this.secrets, input.clientIp) ?? input.clientIp}`);
    if (input.userId) keys.push(`user:${input.userId}`);
    if (!keys.length) keys.push("unknown");
    const cutoff = nowMs - this.inviteRateWindowMs;
    // 先检查全部维度再记账，避免某一维度 429 时提前污染另一维度配额。
    for (const key of keys) {
      const existing = this.inviteRateBuckets.get(key);
      const active = existing ? existing.filter((ts) => ts > cutoff) : [];
      if (active.length >= this.inviteRateMax) {
        this.inviteRateBuckets.set(key, active);
        throw new WebsiteError(429, "invite_rate_limited", "邀请链接验证过于频繁，请稍后再试。");
      }
    }
    for (const key of keys) {
      this.enforceWindowBucket(
        this.inviteRateBuckets,
        key,
        this.inviteRateWindowMs,
        this.inviteRateMax,
        nowMs,
        "invite_rate_limited",
        "邀请链接验证过于频繁，请稍后再试。",
      );
    }
  }

  private signChallenge(challengeId: string, nonce: string, difficulty: number, expiresAt: string): string {
    return createHmac("sha256", this.challengeKey)
      .update(`${challengeId}:${nonce}:${difficulty}:${expiresAt}`)
      .digest("base64url");
  }

  private verifySignature(challengeId: string, nonce: string, difficulty: number, expiresAt: string, provided: string): boolean {
    const expected = this.signChallenge(challengeId, nonce, difficulty, expiresAt);
    const a = Buffer.from(expected, "utf8");
    const b = Buffer.from(provided, "utf8");
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  }

  private cleanupExpiredChallenges(nowIso: string): void {
    this.database.prepare("DELETE FROM website_trial_challenges WHERE expires_at < ?").run(nowIso);
  }

  private countRecentGrantsByColumn(column: "ip_hmac" | "subnet_hmac", hmac: string, windowStartIso: string): number {
    const row = this.database.prepare(
      `SELECT COUNT(*) AS n FROM website_trial_grants WHERE ${column} = ? AND granted_micro_cny > 0 AND created_at >= ?`,
    ).get(hmac, windowStartIso) as { n: number };
    return row.n;
  }

  private hasGrantedByColumn(column: "device_nonce_hmac" | "fingerprint_hmac", hmac: string): boolean {
    const row = this.database.prepare(
      `SELECT 1 AS hit FROM website_trial_grants WHERE ${column} = ? AND granted_micro_cny > 0 LIMIT 1`,
    ).get(hmac) as { hit: number } | undefined;
    return Boolean(row?.hit);
  }

  issueChallenge(input: {
    clientIp?: string;
    config: WebsiteAntiAbuseConfig;
    billingEnabled: boolean;
    trialCny: number;
    now?: Date;
  }): TrialChallengeResponse {
    const now = input.now ?? new Date();
    const ipHmac = hmacClientIp(this.secrets, input.clientIp);
    // 先在内存中执行按 IP 滑动窗口限流，拦截高频请求不进入 SQLite BEGIN IMMEDIATE 写锁。
    this.enforceChallengeRateLimit(ipHmac ?? "unknown", now.getTime());

    if (!input.billingEnabled || input.trialCny <= 0 || !input.config.enabled || !input.config.requirePow) {
      return { required: false, difficulty: 0 };
    }
    const nowIso = now.toISOString();
    const expiresAt = new Date(now.getTime() + CHALLENGE_TTL_MS).toISOString();
    const windowStartIso = new Date(now.getTime() - input.config.windowHours * 3_600_000).toISOString();
    const subnetHmac = hmacClientSubnet(this.secrets, input.clientIp);

    this.database.exec("BEGIN IMMEDIATE");
    try {
      this.cleanupExpiredChallenges(nowIso);
      const ipGrants = ipHmac ? this.countRecentGrantsByColumn("ip_hmac", ipHmac, windowStartIso) : 0;
      const subnetGrants = subnetHmac ? this.countRecentGrantsByColumn("subnet_hmac", subnetHmac, windowStartIso) : 0;
      let pendingForIp = 0;
      if (ipHmac) {
        pendingForIp = (this.database.prepare(
          "SELECT COUNT(*) AS n FROM website_trial_challenges WHERE ip_hmac = ? AND consumed_at IS NULL AND expires_at >= ?",
        ).get(ipHmac, nowIso) as { n: number }).n;
        // 严禁删除同 NAT 出口下其他正常用户在途的未消费挑战：满额时直接拒发新题，保护在途挑战完整可用。
        if (pendingForIp >= MAX_PENDING_CHALLENGES_PER_IP) {
          throw new WebsiteError(429, "challenge_queue_full", "当前网络出口待校验请求较多，请稍后再试。");
        }
      }
      // 动态难度严格依赖服务端可信信号（同 IP / 网段近期领额与在途队列），不盲信客户端自报字段。
      const pendingPenalty = pendingForIp >= 5 ? 2 : 0;
      const rawDifficulty = input.config.powBaseDifficulty + ipGrants * 2 + Math.floor(subnetGrants / 3) + pendingPenalty;
      const difficulty = Math.max(0, Math.min(MAX_POW_DIFFICULTY, input.config.powMaxDifficulty, rawDifficulty));
      const challengeId = randomUUID();
      const nonce = randomBytes(16).toString("hex");
      const signature = this.signChallenge(challengeId, nonce, difficulty, expiresAt);

      this.database.prepare(`
        INSERT INTO website_trial_challenges(challenge_id, nonce, difficulty, ip_hmac, subnet_hmac, expires_at, consumed_at, created_at)
        VALUES (?,?,?,?,?,?,NULL,?)
      `).run(challengeId, nonce, difficulty, ipHmac, subnetHmac, expiresAt, nowIso);
      this.database.exec("COMMIT");
      return {
        required: true,
        challengeId,
        nonce,
        difficulty,
        expiresAt,
        ttlMs: CHALLENGE_TTL_MS,
        signature,
      };
    } catch (error) {
      try { this.database.exec("ROLLBACK"); } catch { /* preserve original error */ }
      throw error;
    }
  }

  async verifyExternalChallenge(input: {
    clientIp?: string;
    antiAbuseInput: AnonymousSignInAntiAbuseInput;
  }): Promise<AntiAbuseChallengeResult> {
    const context: AntiAbuseChallengeContext = {
      clientIp: input.clientIp,
      ipHmac: hmacClientIp(this.secrets, input.clientIp) ?? undefined,
      subnetHmac: hmacClientSubnet(this.secrets, input.clientIp) ?? undefined,
      deviceNonceHmac: hmacDeviceNonce(this.secrets, input.antiAbuseInput.deviceNonce) ?? undefined,
      fingerprintHmac: hmacFingerprint(this.secrets, input.antiAbuseInput.fingerprint) ?? undefined,
      token: input.antiAbuseInput.challengeToken,
    };
    try {
      const result = await this.verifier.verify(context);
      return result && typeof result.ok === "boolean"
        ? result
        : { ok: false, reason: trialGrantDecisionReason("challenge_rejected") };
    } catch {
      return { ok: false, reason: trialGrantDecisionReason("challenge_rejected") };
    }
  }

  /**
   * 必须在已开启的 SQLite `BEGIN IMMEDIATE` 事务内调用：
   * 原子校验并一次性消费 PoW 挑战，随后按 L1/L2/L4 实时判定本次新建访客是否应发放免费体验额度。
   */
  evaluateInTransaction(input: {
    clientIp?: string;
    antiAbuseInput: AnonymousSignInAntiAbuseInput;
    verifierResult: AntiAbuseChallengeResult;
    config: WebsiteAntiAbuseConfig;
    billingEnabled: boolean;
    trialCny: number;
    now?: Date;
  }): TrialGrantEvaluation {
    const now = input.now ?? new Date();
    const nowIso = now.toISOString();
    const deviceNonceHmac = hmacDeviceNonce(this.secrets, input.antiAbuseInput.deviceNonce);
    const fingerprintHmac = hmacFingerprint(this.secrets, input.antiAbuseInput.fingerprint);
    const ipHmac = hmacClientIp(this.secrets, input.clientIp);
    const subnetHmac = hmacClientSubnet(this.secrets, input.clientIp);

    const makeResult = (decision: TrialGrantDecision, powDifficulty = 0): TrialGrantEvaluation => ({
      decision,
      granted: decision === "granted",
      powDifficulty,
      deviceNonceHmac,
      fingerprintHmac,
      ipHmac,
      subnetHmac,
      ...(trialGrantDecisionReason(decision) ? { reason: trialGrantDecisionReason(decision) } : {}),
    });

    if (!input.billingEnabled || input.trialCny <= 0) {
      return makeResult("disabled_or_zero", 0);
    }

    if (!input.config.enabled) {
      return makeResult("granted", 0);
    }

    if (!input.verifierResult.ok) {
      return {
        ...makeResult("challenge_rejected", 0),
        ...(input.verifierResult.reason ? { reason: input.verifierResult.reason } : {}),
      };
    }

    let powDifficulty = 0;
    if (input.config.requirePow) {
      const pow = input.antiAbuseInput.pow;
      if (!pow) return makeResult("pow_invalid", 0);
      this.cleanupExpiredChallenges(nowIso);
      const row = this.database.prepare(
        "SELECT challenge_id, nonce, difficulty, ip_hmac, expires_at, consumed_at FROM website_trial_challenges WHERE challenge_id = ?",
      ).get(pow.challengeId) as {
        challenge_id: string;
        nonce: string;
        difficulty: number;
        ip_hmac: string | null;
        expires_at: string;
        consumed_at: string | null;
      } | undefined;
      if (!row || row.consumed_at !== null || row.nonce !== pow.nonce || row.expires_at !== pow.expiresAt) {
        return makeResult("pow_invalid", 0);
      }
      if (row.ip_hmac && ipHmac && row.ip_hmac !== ipHmac) {
        return makeResult("pow_invalid", row.difficulty);
      }
      if (Date.parse(row.expires_at) < now.getTime()) {
        return makeResult("pow_invalid", row.difficulty);
      }
      if (!this.verifySignature(row.challenge_id, row.nonce, row.difficulty, row.expires_at, pow.signature)) {
        return makeResult("pow_invalid", row.difficulty);
      }
      const digest = computeTrialPowDigest(row.challenge_id, row.nonce, pow.solution);
      if (!hasLeadingZeroBits(digest, row.difficulty)) {
        return makeResult("pow_invalid", row.difficulty);
      }
      const consumed = this.database.prepare(
        "UPDATE website_trial_challenges SET consumed_at = ? WHERE challenge_id = ? AND consumed_at IS NULL AND expires_at >= ?",
      ).run(nowIso, row.challenge_id, nowIso);
      if (consumed.changes !== 1) {
        return makeResult("pow_invalid", row.difficulty);
      }
      powDifficulty = row.difficulty;
    }

    // L1: 冗余设备标识去重
    if (input.config.dedupeDeviceNonce && deviceNonceHmac && this.hasGrantedByColumn("device_nonce_hmac", deviceNonceHmac)) {
      return makeResult("duplicate_device", powDifficulty);
    }

    // L2: 浏览器指纹去重
    if (input.config.dedupeFingerprint && fingerprintHmac && this.hasGrantedByColumn("fingerprint_hmac", fingerprintHmac)) {
      return makeResult("duplicate_fingerprint", powDifficulty);
    }

    // L4: 单 IP 与 /24 (IPv6 /56) 滑动窗口限额
    const windowStartIso = new Date(now.getTime() - input.config.windowHours * 3_600_000).toISOString();
    if (input.config.maxGrantsPerIp > 0 && ipHmac) {
      const recentIp = this.countRecentGrantsByColumn("ip_hmac", ipHmac, windowStartIso);
      if (recentIp >= input.config.maxGrantsPerIp) {
        return makeResult("ip_rate_limited", powDifficulty);
      }
    }
    if (input.config.maxGrantsPerSubnet > 0 && subnetHmac) {
      const recentSubnet = this.countRecentGrantsByColumn("subnet_hmac", subnetHmac, windowStartIso);
      if (recentSubnet >= input.config.maxGrantsPerSubnet) {
        return makeResult("subnet_rate_limited", powDifficulty);
      }
    }

    return makeResult("granted", powDifficulty);
  }

  recordGrantInTransaction(userId: string, evaluation: TrialGrantEvaluation, grantedMicroCny: number, nowIso: string): void {
    this.database.prepare(`
      INSERT OR IGNORE INTO website_trial_grants(
        user_id, device_nonce_hmac, fingerprint_hmac, ip_hmac, subnet_hmac,
        granted_micro_cny, decision, pow_difficulty, created_at
      ) VALUES (?,?,?,?,?,?,?,?,?)
    `).run(
      userId,
      evaluation.deviceNonceHmac,
      evaluation.fingerprintHmac,
      evaluation.ipHmac,
      evaluation.subnetHmac,
      grantedMicroCny,
      evaluation.decision,
      evaluation.powDifficulty,
      nowIso,
    );
  }
}
