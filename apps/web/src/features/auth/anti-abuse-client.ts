const DEVICE_NONCE_STORAGE_KEY = "clew.device.nonce.v1";
const DEVICE_IDB_NAME = "clew_device_meta_v1";
const DEVICE_IDB_STORE = "kv";
const DEVICE_IDB_KEY = "device_nonce";
const FINGERPRINT_TIMEOUT_MS = 3_000;
const IDB_TIMEOUT_MS = 1_500;
const DEFAULT_MAX_POW_SOLVE_MS = 15_000;
const MAX_CLIENT_POW_DIFFICULTY = 20;
const POW_BATCH_SIZE = 32;

export interface ClientTrialPowChallenge {
  required: boolean;
  challengeId?: string;
  nonce?: string;
  difficulty?: number;
  expiresAt?: string;
  ttlMs?: number;
  signature?: string;
}

export interface ClientTrialPowSubmission {
  challengeId: string;
  nonce: string;
  solution: string;
  expiresAt: string;
  signature: string;
}

export interface AnonymousSignInPayload {
  deviceNonce?: string;
  fingerprint?: string;
  pow?: ClientTrialPowSubmission;
  inviteCode?: string;
}

/**
 * 统一带超时兜底的 Promise 包装：
 * 1. 无论成功、失败或超时都清理定时器，杜绝定时器泄漏；
 * 2. 吞掉超时后才到达的迟到 rejection，杜绝 unhandledRejection。
 */
export function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise<T>((resolve) => {
    let settled = false;
    const timer = globalThis.setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve(fallback);
      }
    }, Math.max(0, ms));
    promise.then(
      (value) => {
        if (!settled) {
          settled = true;
          globalThis.clearTimeout(timer);
          resolve(value);
        }
      },
      () => {
        if (!settled) {
          settled = true;
          globalThis.clearTimeout(timer);
          resolve(fallback);
        }
      },
    );
  });
}

function generateDeviceNonce(): string {
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    const bytes = new Uint8Array(24);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  }
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID().replace(/-/g, "");
  }
  return `${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`.padEnd(32, "0");
}

function readLocalStorageNonce(): string | null {
  try {
    const value = typeof localStorage !== "undefined" ? localStorage.getItem(DEVICE_NONCE_STORAGE_KEY) : null;
    return value && value.trim().length >= 8 ? value.trim() : null;
  } catch {
    return null;
  }
}

function writeLocalStorageNonce(value: string): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(DEVICE_NONCE_STORAGE_KEY, value);
    }
  } catch {
    // 忽略隐私模式或配额限制
  }
}

function openDeviceIdb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  let timedOut = false;
  const openTask = new Promise<IDBDatabase | null>((resolve) => {
    try {
      const request = indexedDB.open(DEVICE_IDB_NAME, 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(DEVICE_IDB_STORE)) {
          db.createObjectStore(DEVICE_IDB_STORE);
        }
      };
      request.onsuccess = () => {
        if (timedOut) {
          try { request.result.close(); } catch { /* ignore */ }
          resolve(null);
          return;
        }
        resolve(request.result);
      };
      request.onerror = () => resolve(null);
      request.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return withTimeout(openTask, IDB_TIMEOUT_MS, null).then((db) => {
    if (!db) timedOut = true;
    return db;
  });
}

async function readIdbNonce(): Promise<string | null> {
  const db = await openDeviceIdb();
  if (!db) return null;
  const readTask = new Promise<string | null>((resolve) => {
    try {
      const tx = db.transaction(DEVICE_IDB_STORE, "readonly");
      const req = tx.objectStore(DEVICE_IDB_STORE).get(DEVICE_IDB_KEY);
      req.onsuccess = () => {
        const value = typeof req.result === "string" ? req.result.trim() : "";
        resolve(value.length >= 8 ? value : null);
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  try {
    return await withTimeout(readTask, IDB_TIMEOUT_MS, null);
  } finally {
    try { db.close(); } catch { /* ignore */ }
  }
}

async function writeIdbNonce(value: string): Promise<void> {
  const db = await openDeviceIdb();
  if (!db) return;
  const writeTask = new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(DEVICE_IDB_STORE, "readwrite");
      tx.objectStore(DEVICE_IDB_STORE).put(value, DEVICE_IDB_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
  try {
    await withTimeout(writeTask, IDB_TIMEOUT_MS, undefined);
  } finally {
    try { db.close(); } catch { /* ignore */ }
  }
}

/**
 * L1 冗余设备标识：localStorage + IndexedDB 双写/单边清除互补恢复。
 * 仅用于服务端防白嫖领额检测，绝不用于恢复或接管旧账号会话。
 */
export async function getOrCreateDeviceNonce(): Promise<string> {
  const fromLocal = readLocalStorageNonce();
  const fromIdb = await readIdbNonce();
  if (fromLocal && fromIdb) {
    return fromLocal;
  }
  if (fromLocal && !fromIdb) {
    await writeIdbNonce(fromLocal);
    return fromLocal;
  }
  if (!fromLocal && fromIdb) {
    writeLocalStorageNonce(fromIdb);
    return fromIdb;
  }
  const fresh = generateDeviceNonce();
  writeLocalStorageNonce(fresh);
  await writeIdbNonce(fresh);
  return fresh;
}

/**
 * L2 浏览器指纹：动态 import() 懒加载纯 MIT @fingerprintjs/fingerprintjs@^5.0.0。
 * 仅在首次创建匿名访客且启用防白嫖指纹去重时加载，不影响首屏包体积；失败或超时优雅降级不阻塞进入。
 */
export async function collectBrowserFingerprint(timeoutMs = FINGERPRINT_TIMEOUT_MS): Promise<string | undefined> {
  const task = (async () => {
    const mod = await import("@fingerprintjs/fingerprintjs");
    const loader = mod.default ?? mod;
    // 显式关闭内置海外 npm-monitoring 统计上报，避免触发 CSP 告警与无意义外联。
    const agent = await loader.load({ monitoring: false } as Parameters<typeof loader.load>[0]);
    const result = await agent.get();
    return typeof result?.visitorId === "string" && result.visitorId.trim().length >= 6
      ? result.visitorId.trim()
      : undefined;
  })();
  return withTimeout(task, timeoutMs, undefined);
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

/**
 * L3 自托管动态难度 WebCrypto SHA-256 PoW 求解器（纯浏览器原生 API，零外网依赖）。
 * 具备过期时间检查与墙钟耗时上限，避免低端设备或高难度下长期阻塞首屏与跨标签页身份锁。
 */
export async function solveTrialPowChallenge(
  challenge: { challengeId: string; nonce: string; difficulty: number; expiresAt: string; ttlMs?: number; signature: string },
  options: { maxSolveMs?: number } = {},
): Promise<ClientTrialPowSubmission | undefined> {
  if (typeof crypto === "undefined" || !crypto.subtle || typeof crypto.subtle.digest !== "function") {
    return undefined;
  }
  const maxSolveMs = Math.max(1, options.maxSolveMs ?? DEFAULT_MAX_POW_SOLVE_MS);
  // 严禁拿服务端 UTC 墙钟 expiresAt 直接与客户端本地 Date.now() 对比，避免用户设备时钟快 ≥2 分钟导致永久判过期；
  // 优先使用单调时钟 performance.now() 计算相对截止时间，并显式拦截 ttlMs <= 0。
  if (typeof challenge.ttlMs === "number" && Number.isFinite(challenge.ttlMs) && challenge.ttlMs <= 0) {
    return undefined;
  }
  const nowMonotonic = () => (typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now());
  const relativeBudgetMs = typeof challenge.ttlMs === "number" && Number.isFinite(challenge.ttlMs)
    ? Math.min(maxSolveMs, challenge.ttlMs)
    : maxSolveMs;
  const deadlineMs = nowMonotonic() + relativeBudgetMs;
  if (nowMonotonic() >= deadlineMs) {
    return undefined;
  }
  const difficulty = Math.max(0, Math.min(MAX_CLIENT_POW_DIFFICULTY, Math.floor(challenge.difficulty)));
  const encoder = new TextEncoder();
  // 与服务端 MAX_POW_DIFFICULTY = 20 数学对齐：difficulty=20 时上限 2^24（16x 期望迭代），受单调时钟 deadline 兜底。
  const maxIterations = Math.max(50_000, 1 << Math.min(difficulty + 4, 24));
  const prefix = `${challenge.challengeId}:${challenge.nonce}:`;

  for (let base = 0; base < maxIterations; base += POW_BATCH_SIZE) {
    if (nowMonotonic() >= deadlineMs) {
      return undefined;
    }
    const batchSolutions: string[] = [];
    const tasks: Array<Promise<ArrayBuffer>> = [];
    const limit = Math.min(POW_BATCH_SIZE, maxIterations - base);
    for (let offset = 0; offset < limit; offset++) {
      const solution = (base + offset).toString(36);
      batchSolutions.push(solution);
      tasks.push(crypto.subtle.digest("SHA-256", encoder.encode(`${prefix}${solution}`)));
    }
    const digests = await Promise.all(tasks);
    for (let i = 0; i < digests.length; i++) {
      if (hasLeadingZeroBits(new Uint8Array(digests[i]!), difficulty)) {
        return {
          challengeId: challenge.challengeId,
          nonce: challenge.nonce,
          solution: batchSolutions[i]!,
          expiresAt: challenge.expiresAt,
          signature: challenge.signature,
        };
      }
    }
  }
  return undefined;
}

/**
 * 为首次建立匿名访客收集防白嫖上下文（L1 + 可选 L2 + 可选 L3）。
 * 任何环节失败或超时都优雅降级，确保正常用户总能建号进入（至多 0 元体验额度）。
 */
export async function prepareAnonymousSignInPayload(options: {
  antiAbuseEnabled: boolean;
  challengeRequired: boolean;
  fingerprintEnabled?: boolean;
  inviteCode?: string;
  fetchImpl?: typeof fetch;
  collectFingerprintImpl?: () => Promise<string | undefined>;
}): Promise<AnonymousSignInPayload> {
  const inviteCode = typeof options.inviteCode === "string" && options.inviteCode.trim()
    ? options.inviteCode.trim()
    : undefined;
  const fpCollector = options.collectFingerprintImpl ?? collectBrowserFingerprint;
  if (inviteCode) {
    // 专属邀请链接通道：彻底解耦公网 trialAntiAbuseEnabled / trialFingerprintEnabled（避免 trialCny=0 时静默失效），
    // 无条件并行采集 L1 deviceNonce 与 L2 浏览器指纹用于同设备/同环境去重；免算 PoW、不启用 IP 限额。
    const [deviceNonce, fingerprint] = await Promise.all([
      getOrCreateDeviceNonce().catch(() => undefined),
      fpCollector().catch(() => undefined),
    ]);
    return {
      inviteCode,
      ...(deviceNonce ? { deviceNonce } : {}),
      ...(fingerprint ? { fingerprint } : {}),
    };
  }
  if (!options.antiAbuseEnabled) {
    return {};
  }
  const shouldCollectFingerprint = options.fingerprintEnabled === true;
  const [deviceNonce, fingerprint] = await Promise.all([
    getOrCreateDeviceNonce().catch(() => undefined),
    shouldCollectFingerprint ? fpCollector().catch(() => undefined) : Promise.resolve(undefined),
  ]);

  let pow: ClientTrialPowSubmission | undefined;
  if (options.challengeRequired) {
    try {
      const fetchFn = options.fetchImpl ?? fetch;
      const res = await fetchFn("/v1/auth/trial-challenge", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      if (res.ok) {
        const challenge = await res.json() as ClientTrialPowChallenge;
        if (
          challenge.required
          && typeof challenge.challengeId === "string"
          && typeof challenge.nonce === "string"
          && typeof challenge.difficulty === "number"
          && typeof challenge.expiresAt === "string"
          && typeof challenge.signature === "string"
        ) {
          pow = await solveTrialPowChallenge({
            challengeId: challenge.challengeId,
            nonce: challenge.nonce,
            difficulty: challenge.difficulty,
            expiresAt: challenge.expiresAt,
            ...(typeof challenge.ttlMs === "number" ? { ttlMs: challenge.ttlMs } : {}),
            signature: challenge.signature,
          });
        }
      }
    } catch {
      // PoW 获取/求解失败不阻断匿名访客建号（服务端允许建 0 额访客号）
    }
  }

  return {
    ...(deviceNonce ? { deviceNonce } : {}),
    ...(fingerprint ? { fingerprint } : {}),
    ...(pow ? { pow } : {}),
  };
}
