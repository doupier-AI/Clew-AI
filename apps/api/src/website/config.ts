import { randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile, stat } from "node:fs/promises";
import { isIPv4, isIPv6 } from "node:net";
import { join, resolve } from "node:path";
import type { WebsitePrices } from "./billing.js";
import { validatePrices } from "./pricing.js";
import { parseOnboardingMediaBaseUrl } from "../static-web.js";

export const WEBSITE_MODELS = ["deepseek-flash", "deepseek-v4-pro"] as const;

export interface WebsiteConfig {
  origin: string;
  dataRoot: string;
  secret: string;
  production: boolean;
  adminEmails: string[];
  port: number;
  host: string;
  trustedProxies?: string[];
  webRoot?: string;
  onboardingMediaBaseUrl?: string;
  icpNumber?: string;
  psbRecord?: string;
  platform?: { apiKey: string; model: string; prices: WebsitePrices };
  smtp?: { host: string; port: number; secure: boolean; user?: string; pass?: string; from: string };
}

function parseIpv6Bytes(ipv6: string): Uint8Array | null {
  if (!isIPv6(ipv6) || ipv6.includes("%")) return null;
  let normalized = ipv6;
  const tailStart = normalized.lastIndexOf(":");
  const tail = normalized.slice(tailStart + 1);
  if (tail && isIPv4(tail)) {
    const [a = 0, b = 0, c = 0, d = 0] = tail.split(".").map(Number);
    const high = ((a << 8) | b).toString(16);
    const low = ((c << 8) | d).toString(16);
    normalized = `${normalized.slice(0, tailStart + 1)}${high}:${low}`;
  }
  const halves = normalized.split("::");
  if (halves.length > 2) return null;
  let groups: string[];
  if (halves.length === 2) {
    const left = halves[0] ? halves[0].split(":") : [];
    const right = halves[1] ? halves[1].split(":") : [];
    const missing = 8 - left.length - right.length;
    if (missing < 0) return null;
    groups = [...left, ...Array<string>(missing).fill("0"), ...right];
  } else {
    groups = normalized.split(":");
  }
  if (groups.length !== 8) return null;
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 8; i++) {
    const value = Number.parseInt(groups[i]!, 16);
    bytes[i * 2] = (value >> 8) & 0xff;
    bytes[i * 2 + 1] = value & 0xff;
  }
  return bytes;
}

function isMappedIpv4Bytes(bytes: Uint8Array): boolean {
  return bytes.length === 16 && bytes.slice(0, 10).every(byte => byte === 0) && bytes[10] === 0xff && bytes[11] === 0xff;
}

function formatIpv6(bytes: Uint8Array): string {
  const groups: number[] = [];
  for (let i = 0; i < 8; i++) groups.push((bytes[i * 2]! << 8) | bytes[i * 2 + 1]!);
  let bestStart = -1;
  let bestLen = 0;
  let curStart = -1;
  let curLen = 0;
  for (let i = 0; i < 8; i++) {
    if (groups[i] === 0) {
      if (curStart === -1) curStart = i;
      curLen += 1;
      if (curLen > bestLen) {
        bestStart = curStart;
        bestLen = curLen;
      }
    } else {
      curStart = -1;
      curLen = 0;
    }
  }
  if (bestLen < 2) return groups.map(group => group.toString(16)).join(":");
  const left = groups.slice(0, bestStart).map(group => group.toString(16)).join(":");
  const right = groups.slice(bestStart + bestLen).map(group => group.toString(16)).join(":");
  return `${left}::${right}`;
}

function parseNormalizedIpBytes(raw: string): { family: 4 | 6; bytes: Uint8Array } | null {
  const candidate = raw.trim();
  if (!candidate) return null;
  if (isIPv4(candidate)) return { family: 4, bytes: Uint8Array.from(candidate.split(".").map(Number)) };
  const zoneIndex = candidate.indexOf("%");
  const withoutZone = zoneIndex === -1 ? candidate : candidate.slice(0, zoneIndex);
  const bytes = parseIpv6Bytes(withoutZone);
  if (!bytes) return null;
  if (isMappedIpv4Bytes(bytes)) return { family: 4, bytes: bytes.slice(12, 16) };
  return { family: 6, bytes };
}

function parseTrustedProxyCidr(entry: string): { family: 4 | 6; bytes: Uint8Array; prefix: number } | null {
  if (!entry || entry.trim() !== entry || entry.includes("%")) return null;
  const slash = entry.indexOf("/");
  if (slash !== -1 && entry.indexOf("/", slash + 1) !== -1) return null;
  const address = slash === -1 ? entry : entry.slice(0, slash);
  if (isIPv4(address)) {
    const bytes = Uint8Array.from(address.split(".").map(Number));
    if (slash === -1) return { family: 4, bytes, prefix: 32 };
    const prefixPart = entry.slice(slash + 1);
    if (!/^\d+$/.test(prefixPart)) return null;
    const prefix = Number(prefixPart);
    return prefix >= 0 && prefix <= 32 ? { family: 4, bytes, prefix } : null;
  }
  const bytes = parseIpv6Bytes(address);
  if (!bytes) return null;
  let prefix = 128;
  if (slash !== -1) {
    const prefixPart = entry.slice(slash + 1);
    if (!/^\d+$/.test(prefixPart)) return null;
    prefix = Number(prefixPart);
    if (prefix < 0 || prefix > 128) return null;
  }
  if (isMappedIpv4Bytes(bytes) && prefix >= 96) {
    return { family: 4, bytes: bytes.slice(12, 16), prefix: prefix - 96 };
  }
  return { family: 6, bytes, prefix };
}

export function normalizeClientIp(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const parsed = parseNormalizedIpBytes(value);
  if (!parsed) return undefined;
  return parsed.family === 4 ? Array.from(parsed.bytes).join(".") : formatIpv6(parsed.bytes);
}

export function isValidTrustedProxyEntry(entry: string): boolean {
  return parseTrustedProxyCidr(entry) !== null;
}

export function matchesTrustedProxy(ip: string | undefined, trustedProxies?: readonly string[]): boolean {
  if (!ip || !trustedProxies?.length) return false;
  const parsed = parseNormalizedIpBytes(ip);
  if (!parsed) return false;
  for (const entry of trustedProxies) {
    const net = parseTrustedProxyCidr(entry);
    if (!net || net.family !== parsed.family) continue;
    let bitsRemaining = net.prefix;
    let matched = true;
    for (let i = 0; i < parsed.bytes.length && bitsRemaining > 0; i++) {
      const take = Math.min(8, bitsRemaining);
      const mask = (0xff << (8 - take)) & 0xff;
      if ((parsed.bytes[i]! & mask) !== (net.bytes[i]! & mask)) {
        matched = false;
        break;
      }
      bitsRemaining -= 8;
    }
    if (matched) return true;
  }
  return false;
}

/**
 * 与 Better Auth 的 trustedProxies 语义一致：仅当直连对端命中 trustedProxies 时，
 * 从右向左剥离 X-Forwarded-For 中的可信代理跳，取首个不可信的真实客户端 IP。
 */
export function resolveClientIp(
  remoteAddress: string | undefined,
  forwardedFor: string | undefined,
  trustedProxies?: readonly string[],
): string | undefined {
  const remoteIp = normalizeClientIp(remoteAddress);
  if (!remoteIp) return undefined;
  if (!forwardedFor || !matchesTrustedProxy(remoteIp, trustedProxies)) {
    return remoteIp;
  }
  const rawHops = forwardedFor.split(",");
  for (let i = rawHops.length - 1; i >= 0; i--) {
    const raw = rawHops[i]?.trim();
    if (!raw) continue;
    const candidate = normalizeClientIp(raw);
    if (!candidate) {
      // 遇到无法解析的非空代理跳时立即停止左移，防止绕过可信代理剥离并命中攻击者左侧伪造的 IP。
      return remoteIp;
    }
    if (!matchesTrustedProxy(candidate, trustedProxies)) {
      return candidate;
    }
  }
  return remoteIp;
}

/**
 * 将已规范化的客户端 IP 归组为网段标识：IPv4 按 /24，IPv6 按 /56。
 */
export function clientIpSubnet(ip: string | undefined): string | undefined {
  if (!ip) return undefined;
  const parsed = parseNormalizedIpBytes(ip);
  if (!parsed) return undefined;
  if (parsed.family === 4) {
    return `${parsed.bytes[0]}.${parsed.bytes[1]}.${parsed.bytes[2]}.0/24`;
  }
  const masked = new Uint8Array(16);
  for (let i = 0; i < 7; i++) masked[i] = parsed.bytes[i]!;
  return `${formatIpv6(masked)}/56`;
}

export function parseOptionalFilingRecord(raw: string | undefined, envName: string): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (/[\x00-\x1f\x7f]/.test(trimmed) || trimmed.length > 100) {
    throw new Error(`${envName} must be a single-line filing record of at most 100 characters`);
  }
  return trimmed;
}

export async function websiteConfig(env: NodeJS.ProcessEnv = process.env, applicationRoot = resolve(import.meta.dirname, "../../../..")): Promise<WebsiteConfig> {
  const production = env.NODE_ENV === "production";
  const port = Number(env.CLEW_PORT ?? "43110");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid CLEW_PORT");
  const origin = new URL(env.CLEW_PUBLIC_ORIGIN ?? `http://127.0.0.1:${port}`);
  if (origin.username || origin.password || origin.pathname !== "/" || origin.search || origin.hash
    || !["http:", "https:"].includes(origin.protocol)
    || (production && origin.protocol !== "https:")
    || (!production && origin.protocol === "http:" && !["localhost", "127.0.0.1"].includes(origin.hostname))) {
    throw new Error("CLEW_PUBLIC_ORIGIN must be an HTTPS origin (loopback HTTP is allowed in development)");
  }
  const dataRoot = resolve(applicationRoot, env.CLEW_WEBSITE_DATA_DIR || `.clew-website-data/${production ? "production" : "development"}`);
  // Never adopt the old single-user database or its plaintext credentials.
  for (const old of ["clew.sqlite", "collector.sqlite", "clew.db", "collector.db", "capture.sqlite"]) {
    if (await stat(join(dataRoot, old)).then(() => true, () => false)) throw new Error("Website requires a new, dedicated data directory");
  }
  await mkdir(dataRoot, { recursive: true, mode: 0o700 });
  let secret = env.CLEW_WEBSITE_SECRET;
  if (!secret && production) throw new Error("CLEW_WEBSITE_SECRET is required in production");
  if (!secret) {
    const file = join(dataRoot, "development-secret");
    secret = await readFile(file, "utf8").catch(() => "");
    if (!secret) {
      secret = randomBytes(48).toString("base64url");
      await writeFile(file, secret, { flag: "wx", mode: 0o600 });
    }
  }
  const smtp = env.CLEW_SMTP_HOST ? {
    host: env.CLEW_SMTP_HOST, port: Number(env.CLEW_SMTP_PORT ?? "465"),
    secure: (env.CLEW_SMTP_PORT ?? "465") === "465", user: env.CLEW_SMTP_USER,
    pass: env.CLEW_SMTP_PASSWORD, from: env.CLEW_SMTP_FROM ?? "",
  } : undefined;
  if (smtp && (!smtp.from || !Number.isInteger(smtp.port))) throw new Error("Configured SMTP requires a valid port and CLEW_SMTP_FROM");
  const configuredModel = env.CLEW_PLATFORM_MODEL ?? WEBSITE_MODELS[0];
  const model = configuredModel === "deepseek-v4-flash" ? WEBSITE_MODELS[0] : configuredModel;
  if (!WEBSITE_MODELS.some(id => id === model)) throw new Error("CLEW_PLATFORM_MODEL must be a supported official DeepSeek model");
  let platform: WebsiteConfig["platform"];
  if (env.CLEW_PLATFORM_API_KEY) {
    const raw = JSON.parse(env.CLEW_PLATFORM_PRICES_CNY ?? "null") as WebsitePrices | null;
    if (!raw) throw new Error("Set verified CLEW_PLATFORM_PRICES_CNY: input/cachedInput/output per million tokens, search per request");
    validatePrices(raw);
    platform = { apiKey: env.CLEW_PLATFORM_API_KEY, model, prices: raw };
  }
  const trustedProxies = (env.CLEW_TRUSTED_PROXIES ?? "")
    .split(",")
    .map(value => value.trim())
    .filter(Boolean);
  for (const entry of trustedProxies) {
    if (!isValidTrustedProxyEntry(entry)) {
      throw new Error(`Invalid CLEW_TRUSTED_PROXIES entry: ${entry}`);
    }
  }
  const onboardingMediaBaseUrl = parseOnboardingMediaBaseUrl(env.CLEW_ONBOARDING_MEDIA_BASE_URL, {
    production,
  });
  const icpNumber = parseOptionalFilingRecord(env.CLEW_ICP_NUMBER, "CLEW_ICP_NUMBER");
  const psbRecord = parseOptionalFilingRecord(env.CLEW_PSB_RECORD, "CLEW_PSB_RECORD");
  return { origin: origin.origin, dataRoot, secret, production, port,
    host: env.CLEW_BIND_HOST ?? "127.0.0.1", webRoot: env.CLEW_WEB_ROOT, trustedProxies,
    adminEmails: (env.CLEW_ADMIN_EMAILS ?? "").split(",").map(value => value.trim().toLowerCase()).filter(Boolean), smtp, platform,
    ...(onboardingMediaBaseUrl ? { onboardingMediaBaseUrl } : {}),
    ...(icpNumber ? { icpNumber } : {}),
    ...(psbRecord ? { psbRecord } : {}) };
}
