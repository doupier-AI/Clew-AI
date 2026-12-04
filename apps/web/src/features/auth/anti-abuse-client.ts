const DEVICE_NONCE_STORAGE_KEY = "clew.device.nonce.v1";
const DEVICE_IDB_NAME = "clew_device_meta_v1";
const DEVICE_IDB_STORE = "kv";
const DEVICE_IDB_KEY = "device_nonce";
const FINGERPRINT_TIMEOUT_MS = 3_000;
const POW_BATCH_SIZE = 32;

export interface ClientTrialPowChallenge {
  required: boolean;
  challengeId?: string;
  nonce?: string;
  difficulty?: number;
  expiresAt?: string;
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
  return new Promise((resolve) => {
    try {
      const request = indexedDB.open(DEVICE_IDB_NAME, 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(DEVICE_IDB_STORE)) {
          db.createObjectStore(DEVICE_IDB_STORE);
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
      request.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function readIdbNonce(): Promise<string | null> {
  const db = await openDeviceIdb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(DEVICE_IDB_STORE, "readonly");
      const req = tx.objectStore(DEVICE_IDB_STORE).get(DEVICE_IDB_KEY);
      req.onsuccess = () => {
        const value = typeof req.result === "string" ? req.result.trim() : "";
        db.close();
        resolve(value.length >= 8 ? value : null);
      };
      req.onerror = () => {
        db.close();
        resolve(null);
      };
    } catch {
      try { db.close(); } catch { /* ignore */ }
      resolve(null);
    }
  });
}

async function writeIdbNonce(value: string): Promise<void> {
  const db = await openDeviceIdb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(DEVICE_IDB_STORE, "readwrite");
      tx.objectStore(DEVICE_IDB_STORE).put(value, DEVICE_IDB_KEY);
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        resolve();
      };
      tx.onabort = () => {
        db.close();
        resolve();
      };
    } catch {
      try { db.close(); } catch { /* ignore */ }
      resolve();
    }
  });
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
 * 仅在首次创建匿名访客且启用防白嫖时加载，不影响首屏包体积；失败优雅降级不阻塞进入。
 */
export async function collectBrowserFingerprint(): Promise<string | undefined> {
  try {
    const task = (async () => {
      const mod = await import("@fingerprintjs/fingerprintjs");
      const loader = mod.default ?? mod;
      const agent = await loader.load();
      const result = await agent.get();
      return typeof result?.visitorId === "string" && result.visitorId.trim().length >= 6
        ? result.visitorId.trim()
        : undefined;
    })();
    const timeout = new Promise<undefined>((resolve) => {
      globalThis.setTimeout(() => resolve(undefined), FINGERPRINT_TIMEOUT_MS);
    });
    return await Promise.race([task, timeout]);
  } catch {
    return undefined;
  }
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
 */
export async function solveTrialPowChallenge(
  challenge: { challengeId: string; nonce: string; difficulty: number; expiresAt: string; signature: string },
): Promise<ClientTrialPowSubmission | undefined> {
  if (typeof crypto === "undefined" || !crypto.subtle || typeof crypto.subtle.digest !== "function") {
    return undefined;
  }
  const difficulty = Math.max(0, Math.min(24, Math.floor(challenge.difficulty)));
  const encoder = new TextEncoder();
  const maxIterations = Math.max(50_000, 1 << Math.min(difficulty + 6, 22));
  const prefix = `${challenge.challengeId}:${challenge.nonce}:`;

  for (let base = 0; base < maxIterations; base += POW_BATCH_SIZE) {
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
 * 为首次建立匿名访客收集防白嫖上下文（L1 + L2 + L3）。
 * 任何环节失败都优雅降级，确保正常用户总能建号进入（至多 0 元体验额度）。
 */
export async function prepareAnonymousSignInPayload(options: {
  antiAbuseEnabled: boolean;
  challengeRequired: boolean;
  fetchImpl?: typeof fetch;
}): Promise<AnonymousSignInPayload> {
  if (!options.antiAbuseEnabled) {
    return {};
  }
  const [deviceNonce, fingerprint] = await Promise.all([
    getOrCreateDeviceNonce().catch(() => undefined),
    collectBrowserFingerprint().catch(() => undefined),
  ]);

  let pow: ClientTrialPowSubmission | undefined;
  if (options.challengeRequired) {
    try {
      const fetchFn = options.fetchImpl ?? fetch;
      const res = await fetchFn("/v1/auth/trial-challenge", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ hasFingerprint: Boolean(fingerprint) }),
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
