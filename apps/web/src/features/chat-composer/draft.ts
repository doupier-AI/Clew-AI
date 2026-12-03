/**
 * 节点草稿保存在本地，开始页草稿属于当前标签页。只保存文字与时间戳，
 * 绝不保存认证信息、Cookie 或令牌。
 */

import { websiteStorageKey } from "../auth/website-session";
export const draftStorageKey = () => websiteStorageKey("clew.web.draft.v1");
export const DRAFT_CLEARED_EVENT = "clew:draft-cleared";

interface DraftEntry {
  content: string;
  updatedAt: string;
}

interface DraftStoreV1 {
  version: 1;
  drafts: Record<string, DraftEntry>;
}

function emptyStore(): DraftStoreV1 {
  return { version: 1, drafts: {} };
}

function draftStorage(scope: string): Storage {
  return scope === "new" ? window.sessionStorage : window.localStorage;
}

function readStore(scope: string): DraftStoreV1 {
  try {
    if (typeof window === "undefined") return emptyStore();
    const raw = draftStorage(scope).getItem(draftStorageKey());
    if (!raw) return emptyStore();
    const parsed = JSON.parse(raw) as Partial<DraftStoreV1> | null;
    if (!parsed || parsed.version !== 1 || typeof parsed.drafts !== "object" || parsed.drafts === null) {
      return emptyStore();
    }
    const drafts: Record<string, DraftEntry> = {};
    for (const [scope, entry] of Object.entries(parsed.drafts)) {
      if (entry && typeof entry.content === "string" && typeof entry.updatedAt === "string") {
        drafts[scope] = { content: entry.content, updatedAt: entry.updatedAt };
      }
    }
    return { version: 1, drafts };
  } catch {
    return emptyStore();
  }
}

function writeStore(scope: string, store: DraftStoreV1): void {
  try {
    if (typeof window === "undefined") return;
    draftStorage(scope).setItem(draftStorageKey(), JSON.stringify(store));
  } catch {
    // 存储不可用（隐私模式、配额满）时静默降级，不影响输入
  }
}

export function loadDraft(scope: string): string {
  return readStore(scope).drafts[scope]?.content ?? "";
}

export function saveDraft(scope: string, content: string): void {
  const store = readStore(scope);
  if (content.trim().length > 0) {
    store.drafts[scope] = { content, updatedAt: new Date().toISOString() };
  } else {
    delete store.drafts[scope];
  }
  writeStore(scope, store);
}

export function clearDraft(scope: string, expectedKey = draftStorageKey(), submittedContent?: string): void {
  if (expectedKey !== draftStorageKey()) return;
  const store = readStore(scope);
  if (submittedContent !== undefined && store.drafts[scope]?.content.trim() !== submittedContent.trim()) return;
  if (scope in store.drafts) {
    delete store.drafts[scope];
    writeStore(scope, store);
    window.dispatchEvent(new CustomEvent(DRAFT_CLEARED_EVENT, { detail: { scope, key: expectedKey } }));
  }
}
