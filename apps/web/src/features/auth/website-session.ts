let website = false;
let owner: string | undefined;
let lastOwner: string | undefined;
let pendingUsageSync = false;
export const WEBSITE_SESSION_EVENT = "clew:website-session-expired";
export const WEBSITE_USAGE_EVENT = "clew:website-usage-changed";
export const WEBSITE_DRAFTS_CLEARED_EVENT = "clew:website-drafts-cleared";
export function isWebsiteMode(): boolean { return website; }
export function setWebsiteOwner(id: string | undefined): void {
  website = true;
  owner = id;
  if (id) lastOwner = id;
}
export function setWebsiteModeForTests(enabled: boolean, testOwner?: string): void {
  website = enabled;
  owner = enabled ? testOwner : undefined;
  if (enabled && testOwner) {
    lastOwner = testOwner;
  } else if (!enabled) {
    lastOwner = undefined;
  }
}
export function getCachePartitionKey(): string | undefined {
  if (!website) return "local";
  return owner ? `user:${owner}` : undefined;
}
export function getLastWebsitePartitionKey(): string | undefined {
  return lastOwner ? `user:${lastOwner}` : undefined;
}
export function clearLastWebsitePartitionKey(): void {
  lastOwner = undefined;
}
export function websiteStorageKey(key: string): string { return website ? `clew.user:${owner ?? "signed-out"}:${key}` : key; }
export function websiteHeaders(headers?: HeadersInit): Headers {
  const value = new Headers(headers);
  if (owner) value.set("X-Clew-User", owner);
  return value;
}
export function consumePendingWebsiteUsageSync(): boolean {
  const pending = pendingUsageSync;
  pendingUsageSync = false;
  return pending;
}
export function clearPendingWebsiteUsageSync(): void {
  pendingUsageSync = false;
}
export function observeWebsiteResponse(response: Response): Response {
  if (website) {
    let pathname = "";
    try {
      if (response.url) pathname = new URL(response.url, "http://localhost").pathname;
    } catch {
      pathname = "";
    }
    if (
      response.status === 202
      || (response.status === 201 && pathname === "/v1/research-sessions/first-turn")
    ) {
      pendingUsageSync = true;
    }
    if (typeof window !== "undefined") {
      if (response.status === 401) window.dispatchEvent(new Event(WEBSITE_SESSION_EVENT));
      if (response.status === 402) {
        pendingUsageSync = false;
        window.dispatchEvent(new Event(WEBSITE_USAGE_EVENT));
      }
    }
  }
  return response;
}
export async function websiteApi<T>(path: string, method = "GET", body?: unknown): Promise<T> {
  const response = observeWebsiteResponse(await fetch(path, { method, credentials: "same-origin",
    headers: websiteHeaders({ "Content-Type": "application/json" }), ...(body === undefined ? {} : { body: JSON.stringify(body) }) }));
  let data: { error?: { message?: string }; message?: string } | undefined;
  try {
    data = await response.json() as { error?: { message?: string }; message?: string };
  } catch {
    if (!response.ok) throw new Error(`服务暂时不可用（HTTP ${response.status}），请稍后重试。`);
    throw new Error("服务返回格式异常，请稍后重试。");
  }
  if (!response.ok) throw new Error(data?.error?.message ?? data?.message ?? "操作失败，请稍后重试。");
  return data as T;
}
function shouldClearWebsiteStorageKey(key: string): boolean {
  return (
    key.startsWith("clew.user:")
    || key.startsWith("clew.web.draft")
    || key.startsWith("clew.web.start-chat")
    || key.startsWith("clew.web.composer-context:")
    || key.startsWith("clew.web.child-request:")
    || key.startsWith("clew.web.turn-request:")
    || key.startsWith("clew.web.doc-display-mode:")
    || key === "clew:website-usage-notice-dismissed"
    || key === "clew:website-email-bind-bonus-notice"
    || key === "clew:website-email-bonus-topbar-notice"
    || key === "clew:website-invite-notice"
    || key === "clew:session-collapsed"
    || key === "clew.webSearchActiveMode"
  );
}

export function clearWebsiteDrafts(previousOwnerId?: string): void {
  pendingUsageSync = false;
  if (typeof window !== "undefined") {
    const detail = previousOwnerId ? { previousOwnerId } : undefined;
    const event = typeof CustomEvent === "function"
      ? new CustomEvent(WEBSITE_DRAFTS_CLEARED_EVENT, { detail })
      : new Event(WEBSITE_DRAFTS_CLEARED_EVENT);
    window.dispatchEvent(event);
  }
  for (const getStorage of [() => localStorage, () => sessionStorage]) {
    try {
      const storage = getStorage();
      if (!storage) continue;
      for (const key of Object.keys(storage)) {
        if (shouldClearWebsiteStorageKey(key)) storage.removeItem(key);
      }
    } catch {
      // Ignore restricted/failing storage backends so the other storage still clears.
    }
  }
}
