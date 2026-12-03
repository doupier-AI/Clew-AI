import { DEFAULT_COMPOSER_PREFERENCES, thinkingIsEnabled, type ComposerPreferences, type ResearchTurnAccepted } from "@clew/capture-contracts";

import { websiteStorageKey } from "../auth/website-session";

export type SubmitTurnOptions = ComposerPreferences & { citations?: import("@clew/capture-contracts").ResearchMessageCitationInput[]; selectionId?: string; contentSnapshotIds?: string[]; contentSnapshotId?: string; knowledgeBaseIds?: string[] };
export type SubmitTurnFn = (content: string, idempotencyKey: string, options: SubmitTurnOptions) => Promise<ResearchTurnAccepted>;

export interface TurnSubmitterOptions {
  submit: SubmitTurnFn;
  scope?: string;
  /** 可注入的幂等键生成器，默认 crypto.randomUUID。 */
  generateKey?: () => string;
}

const pendingByScope = new Map<string, Promise<ResearchTurnAccepted>>();
const pendingListeners = new Set<() => void>();
export function subscribeTurnSubmission(listener: () => void): () => void {
  pendingListeners.add(listener);
  return () => { pendingListeners.delete(listener); };
}
export function isTurnSubmissionPending(scope: string): boolean {
  return pendingByScope.has(websiteStorageKey(`clew.web.turn-request:${scope}`));
}
function notifyPending(): void { for (const listener of pendingListeners) listener(); }

function defaultGenerateKey(): string {
  return globalThis.crypto.randomUUID();
}

/**
 * 单次提交的幂等键管理：
 * - 提交进行中重复调用共享同一个请求，双击不会产生两个任务；
 * - 请求失败（网络结果不确定）时保留原幂等键，重试必须复用；
 * - 后端确认成功后才作废该键，用户下一次明确发送会生成新键。
 */
export class TurnSubmitter {
  private key: string | undefined;
  private signature?: string;
  private readonly storageKey?: string;
  private pending: Promise<ResearchTurnAccepted> | undefined;
  private readonly submit: SubmitTurnFn;
  private readonly generateKey: () => string;

  constructor(options: TurnSubmitterOptions) {
    this.submit = options.submit;
    this.storageKey = options.scope ? websiteStorageKey(`clew.web.turn-request:${options.scope}`) : undefined;
    this.generateKey = options.generateKey ?? defaultGenerateKey;
  }

  get submitting(): boolean {
    return this.pending !== undefined;
  }

  send(content: string, options?: { citations?: import("@clew/capture-contracts").ResearchMessageCitationInput[]; idempotencyKey?: string; selectionId?: string; contentSnapshotIds?: readonly string[]; contentSnapshotId?: string; knowledgeBaseIds?: readonly string[] } & Partial<ComposerPreferences>): Promise<ResearchTurnAccepted> {
    if (this.pending) return this.pending;
    const shared = this.storageKey ? pendingByScope.get(this.storageKey) : undefined;
    if (shared) return shared;
    const nextOptions: SubmitTurnOptions = {
      webSearchMode: options?.webSearchMode ?? (options?.allowWebSearch === undefined
        ? DEFAULT_COMPOSER_PREFERENCES.webSearchMode
        : options.allowWebSearch ? "required" : "off"),
      ...(options?.modelSelection ? { modelSelection: { ...options.modelSelection } } : {}),
      thinkingEnabled: options?.thinking !== undefined
        ? thinkingIsEnabled(options.thinking)
        : options?.thinkingEnabled ?? DEFAULT_COMPOSER_PREFERENCES.thinkingEnabled,
      ...(options?.thinking ? { thinking: options.thinking } : {}),
      ...(options?.citations !== undefined ? { citations: options.citations.map(({ selectionId, question }) => ({ selectionId, ...(question?.trim() ? { question: question.trim() } : {}) })) } : {}),
      ...(options?.selectionId ? { selectionId: options.selectionId } : {}),
      ...(options?.contentSnapshotIds?.length ? { contentSnapshotIds: [...options.contentSnapshotIds] } : {}),
      ...(options?.contentSnapshotId ? { contentSnapshotId: options.contentSnapshotId } : {}),
      ...(options?.knowledgeBaseIds?.length ? { knowledgeBaseIds: [...options.knowledgeBaseIds] } : {}),
    };
    const signature = JSON.stringify({ content, options: nextOptions });
    if (this.storageKey) {
      try {
        const saved = JSON.parse(localStorage.getItem(this.storageKey) ?? "null");
        if (saved?.signature === signature) { this.signature = signature; this.key = saved.key; }
      } catch { /* Optional browser persistence. */ }
    }
    const key = options?.idempotencyKey ?? (this.key && this.signature === signature ? this.key : this.generateKey());
    this.key = key;
    this.signature = signature;
    if (this.storageKey) {
      try { localStorage.setItem(this.storageKey, JSON.stringify({ signature, key })); } catch { /* Optional browser persistence. */ }
    }
    const request = this.submit(content, key, nextOptions);
    this.pending = request;
    if (this.storageKey) { pendingByScope.set(this.storageKey, request); notifyPending(); }
    const settle = (clearKey: boolean) => {
      if (this.pending === request) {
        this.pending = undefined;
        if (this.storageKey && pendingByScope.get(this.storageKey) === request) {
          pendingByScope.delete(this.storageKey);
          notifyPending();
        }
        if (clearKey) {
          if (this.storageKey) {
            try { if (JSON.parse(localStorage.getItem(this.storageKey) ?? "null")?.key === key) localStorage.removeItem(this.storageKey); } catch { /* Optional browser persistence. */ }
          }
          this.key = undefined;
        }
      }
    };
    request.then(
      () => settle(true),
      () => settle(false),
    );
    return request;
  }
}
