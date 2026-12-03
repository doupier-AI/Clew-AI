import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { researchBodyVersionId, type ResearchNodeView } from "@clew/capture-contracts";
import type { ApiClient } from "../../api/client";
import { ApiRequestError } from "../../api/errors";
import {
  readCachedNodeView,
  resetLocalReadCacheForTests,
  writeCachedNodeView,
} from "../../api/local-read-cache";
import { ServicesProvider, type AppServices } from "../../app/services";
import { makeMessage, makeNode, makeNodeView, makeTask } from "../../test/fakes";
import { setWebsiteModeForTests } from "../auth/website-session";
import { clearNodeViewCache, getCachedNodeEtag, getCachedNodeView } from "./node-view-cache";
import { useResearchNode } from "./useResearchNode";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}
function pendingView(): ResearchNodeView {
  const message = makeMessage({ id: "answer", role: "assistant", content: "REST 已定义。" });
  const task = makeTask({ id: "task", outputMessageId: message.id, status: "completed", generationAttempt: 1 });
  return makeNodeView({ messages: [message], tasks: [task], termDetections: { answer: {
    messageId: message.id, bodyVersionId: researchBodyVersionId(message.id, message.content), generationAttempt: 1,
    status: "pending", policy: "bounded_ai", terms: [], detectedAt: message.updatedAt,
    convergence: { termDensity: "full", nodeDepth: 0, contentLength: 10, reason: "none" }, suppressedCount: 0,
  } } });
}
function renderNode(api: Partial<ApiClient>, connectTaskEvents: AppServices["connectTaskEvents"] = vi.fn(() => ({ close: vi.fn(), syncNow: vi.fn(), mode: "streaming" as const, lastEventId: 0 }))) {
  const services = { api: api as ApiClient, connectTaskEvents } as unknown as AppServices;
  return renderHook(() => useResearchNode("node-1"), {
    wrapper: ({ children }) => <ServicesProvider services={services}>{children}</ServicesProvider>,
  });
}
function expectAttempt(state: ReturnType<typeof useResearchNode>["state"], attempt: number) {
  expect(state.kind).toBe("ready");
  if (state.kind === "ready") expect(state.view.tasks[0]?.generationAttempt).toBe(attempt);
}

describe("弱标记等待中的刷新归属", () => {
  it("旧旁路轮询不能把主动重新识别回退为上一次失败", async () => {
    const view = pendingView();
    view.termDetections!.answer!.extractionAttempt = 1;
    const late = deferred<ResearchNodeView>();
    const getResearchNodeView = vi.fn<ApiClient["getResearchNodeView"]>().mockResolvedValueOnce(view).mockReturnValue(late.promise);
    const { result, unmount } = renderNode({ getResearchNodeView });
    try {
      await waitFor(() => expect(getResearchNodeView).toHaveBeenCalledTimes(2));
      act(() => result.current.updateView(current => ({ ...current, termDetections: {
        answer: { ...current.termDetections!.answer!, status: "pending", extractionAttempt: 2 },
      } })));
      await act(async () => { late.resolve({ ...view, termDetections: { answer: { ...view.termDetections!.answer!, status: "failed" } } }); });
      expect(result.current.state.kind).toBe("ready");
      if (result.current.state.kind === "ready") {
        expect(result.current.state.view.termDetections!.answer!.extractionAttempt).toBe(2);
        expect(result.current.state.view.termDetections!.answer!.status).toBe("pending");
      }
    } finally { unmount(); }
  });

  it("重新生成后忽略已经发出的旧旁路轮询响应，即使正文完全相同", async () => {
    const view = pendingView(); const late = deferred<ResearchNodeView>();
    const getResearchNodeView = vi.fn<ApiClient["getResearchNodeView"]>().mockResolvedValueOnce(view).mockReturnValue(late.promise);
    const queued = { ...view.tasks[0]!, status: "queued" as const, generationAttempt: 2 };
    const { result, unmount } = renderNode({ getResearchNodeView, regenerateResearchTask: vi.fn().mockResolvedValue(queued) });
    try {
      await waitFor(() => expect(getResearchNodeView).toHaveBeenCalledTimes(2));
      await act(async () => { await result.current.regenerateTask(view.tasks[0]!); });
      expectAttempt(result.current.state, 2);
      await act(async () => { late.resolve(view); await late.promise; });
      expectAttempt(result.current.state, 2);
    } finally { unmount(); }
  });

  it("旧回答终态触发的延迟完整视图不能覆盖新的生成尝试", async () => {
    const view = pendingView(); const late = deferred<ResearchNodeView>();
    const queuedFirst = { ...view, tasks: [{ ...view.tasks[0]!, status: "queued" as const }], termDetections: {} };
    const getResearchNodeView = vi.fn<ApiClient["getResearchNodeView"]>().mockResolvedValueOnce(queuedFirst).mockReturnValue(late.promise);
    const connectTaskEvents = vi.fn<AppServices["connectTaskEvents"]>(() => ({ close: vi.fn(), syncNow: vi.fn(), mode: "streaming", lastEventId: 0 }));
    const queuedNext = { ...view.tasks[0]!, status: "queued" as const, generationAttempt: 2 };
    const { result, unmount } = renderNode({ getResearchNodeView, regenerateResearchTask: vi.fn().mockResolvedValue(queuedNext) }, connectTaskEvents);
    try {
      await waitFor(() => expect(connectTaskEvents).toHaveBeenCalledTimes(1));
      act(() => { connectTaskEvents.mock.calls[0]![0].onTask(view.tasks[0]!); });
      await waitFor(() => expect(getResearchNodeView).toHaveBeenCalledTimes(2));
      await act(async () => { await result.current.regenerateTask(view.tasks[0]!); });
      await act(async () => { late.resolve(view); await late.promise; });
      expectAttempt(result.current.state, 2);
    } finally { unmount(); }
  });

  it("旧回答的终态刷新不能移除等待期间新提交的追问", async () => {
    const view = pendingView(); const late = deferred<ResearchNodeView>();
    const initial = { ...view, tasks: [{ ...view.tasks[0]!, status: "queued" as const }], termDetections: {} };
    const getResearchNodeView = vi.fn<ApiClient["getResearchNodeView"]>().mockResolvedValueOnce(initial).mockReturnValue(late.promise);
    const connectTaskEvents = vi.fn<AppServices["connectTaskEvents"]>(() => ({ close: vi.fn(), syncNow: vi.fn(), mode: "streaming", lastEventId: 0 }));
    const { result, unmount } = renderNode({ getResearchNodeView }, connectTaskEvents);
    try {
      await waitFor(() => expect(connectTaskEvents).toHaveBeenCalledTimes(1));
      act(() => { connectTaskEvents.mock.calls[0]![0].onTask(view.tasks[0]!); });
      const followup = makeTask({ id: "followup", outputMessageId: "next-answer", status: "queued", generationAttempt: 1 });
      act(() => result.current.updateView((current) => ({ ...current, tasks: [...current.tasks, followup] })));
      await act(async () => { late.resolve(view); await late.promise; });
      expect(result.current.state.kind).toBe("ready");
      if (result.current.state.kind === "ready") expect(result.current.state.view.tasks).toContainEqual(followup);
    } finally { unmount(); }
  });

  it("termDetections 轮询按指数退避并在错误后继续恢复，隐藏页签暂停、恢复可见立即重采", async () => {
    vi.useFakeTimers();
    const view = pendingView();
    const completed = {
      ...view,
      termDetections: { answer: { ...view.termDetections!.answer!, status: "ready" as const } },
    };
    const getResearchNodeView = vi
      .fn<ApiClient["getResearchNodeView"]>()
      .mockResolvedValueOnce(view)
      .mockRejectedValueOnce(new Error("transient"))
      .mockResolvedValueOnce(view)
      .mockResolvedValue(completed);
    let visibility: DocumentVisibilityState = "visible";
    const originalDesc = Object.getOwnPropertyDescriptor(document, "visibilityState");
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });

    const { result, unmount } = renderNode({ getResearchNodeView });
    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(getResearchNodeView).toHaveBeenCalledTimes(1);

      // Initial poll at 200ms (throws transient error, does NOT permanently die)
      await act(async () => { await vi.advanceTimersByTimeAsync(200); });
      expect(getResearchNodeView).toHaveBeenCalledTimes(2);

      // Exponential backoff retry #2 at +500ms (499ms should not fire yet)
      await act(async () => { await vi.advanceTimersByTimeAsync(499); });
      expect(getResearchNodeView).toHaveBeenCalledTimes(2);
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect(getResearchNodeView).toHaveBeenCalledTimes(3);

      // Hidden tab pauses the +1000ms timer
      visibility = "hidden";
      await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
      await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
      expect(getResearchNodeView).toHaveBeenCalledTimes(3);

      // Returning visible polls immediately and settles completed state
      visibility = "visible";
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
        await Promise.resolve();
      });
      expect(getResearchNodeView).toHaveBeenCalledTimes(4);
      expect(result.current.state.kind).toBe("ready");
      if (result.current.state.kind === "ready") {
        expect(result.current.state.view.termDetections!.answer!.status).toBe("ready");
      }
    } finally {
      unmount();
      if (originalDesc) Object.defineProperty(document, "visibilityState", originalDesc);
      else Reflect.deleteProperty(document, "visibilityState");
      vi.useRealTimers();
    }
  });

  it("条件轮询在 304 时保留原 view 引用不触发重渲染，并在 markers 就绪后通过 200 更新", async () => {
    vi.useFakeTimers();
    const base = pendingView();
    const view = { ...base, node: makeNode({ id: "node-1" }) };
    const readyView = {
      ...view,
      termDetections: { answer: { ...view.termDetections!.answer!, status: "ready" as const } },
    };
    const getResearchNodeView = vi.fn<ApiClient["getResearchNodeView"]>();
    const getResearchNodeViewConditional = vi
      .fn<NonNullable<ApiClient["getResearchNodeViewConditional"]>>()
      .mockResolvedValueOnce({ status: 200, view, etag: 'W/"pending-1"' })
      .mockResolvedValueOnce({ status: 304, etag: 'W/"pending-1"' })
      .mockResolvedValueOnce({ status: 200, view: readyView, etag: 'W/"ready-2"' });
    const api = { getResearchNodeView, getResearchNodeViewConditional };

    let renders = 0;
    const services = {
      api: api as unknown as ApiClient,
      connectTaskEvents: vi.fn(() => ({ close: vi.fn(), syncNow: vi.fn(), mode: "streaming" as const, lastEventId: 0 })),
    } as unknown as AppServices;
    const { result, unmount } = renderHook(() => {
      renders += 1;
      return useResearchNode("node-1");
    }, {
      wrapper: ({ children }) => <ServicesProvider services={services}>{children}</ServicesProvider>,
    });

    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(getResearchNodeViewConditional).toHaveBeenCalledTimes(1);
      expect(getResearchNodeViewConditional).toHaveBeenNthCalledWith(1, "node-1", undefined);
      expect(result.current.state.kind).toBe("ready");
      const rendersAfterInitial = renders;
      const initialViewRef = result.current.state.kind === "ready" ? result.current.state.view : undefined;
      expect(initialViewRef).toBe(view);

      // First poll at +200ms gets 304: sends cached ETag, keeps exact view ref, triggers zero re-renders.
      await act(async () => { await vi.advanceTimersByTimeAsync(200); });
      expect(getResearchNodeViewConditional).toHaveBeenCalledTimes(2);
      expect(getResearchNodeViewConditional).toHaveBeenNthCalledWith(2, "node-1", 'W/"pending-1"');
      expect(renders).toBe(rendersAfterInitial);
      expect(result.current.state.kind === "ready" ? result.current.state.view : undefined).toBe(initialViewRef);

      // Second poll at +500ms receives 200 with ready markers and updates view + ETag.
      await act(async () => { await vi.advanceTimersByTimeAsync(500); });
      expect(getResearchNodeViewConditional).toHaveBeenCalledTimes(3);
      expect(getResearchNodeViewConditional).toHaveBeenNthCalledWith(3, "node-1", 'W/"pending-1"');
      expect(result.current.state.kind).toBe("ready");
      if (result.current.state.kind === "ready") {
        expect(result.current.state.view).toBe(readyView);
        expect(result.current.state.view.termDetections!.answer!.status).toBe("ready");
      }
      expect(getCachedNodeEtag(api, "node-1")).toBe('W/"ready-2"');
      expect(getResearchNodeView).not.toHaveBeenCalled();
    } finally {
      unmount();
      vi.useRealTimers();
    }
  });

  it("updateView 乐观修改后清空节点 ETag，避免后续请求发送过时 If-None-Match", async () => {
    vi.useFakeTimers();
    const view = { ...pendingView(), node: makeNode({ id: "node-1" }) };
    const updatedFromServer = {
      ...view,
      termDetections: { answer: { ...view.termDetections!.answer!, status: "ready" as const } },
    };
    const getResearchNodeView = vi.fn<ApiClient["getResearchNodeView"]>();
    const getResearchNodeViewConditional = vi
      .fn<NonNullable<ApiClient["getResearchNodeViewConditional"]>>()
      .mockResolvedValueOnce({ status: 200, view, etag: 'W/"etag-1"' })
      .mockResolvedValueOnce({ status: 200, view: updatedFromServer, etag: 'W/"etag-2"' });
    const api = { getResearchNodeView, getResearchNodeViewConditional };

    const { result, unmount } = renderNode(api);
    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(getCachedNodeEtag(api, "node-1")).toBe('W/"etag-1"');

      act(() => {
        result.current.updateView((current) => ({ ...current, attachments: [] }));
      });
      expect(getCachedNodeEtag(api, "node-1")).toBeUndefined();

      await act(async () => { await vi.advanceTimersByTimeAsync(200); });
      expect(getResearchNodeViewConditional).toHaveBeenNthCalledWith(2, "node-1", undefined);
      expect(getCachedNodeEtag(api, "node-1")).toBe('W/"etag-2"');
    } finally {
      unmount();
      vi.useRealTimers();
    }
  });
});

function installNodeIdb(options: { beforeGet?: () => Promise<void> } = {}) {
  const records = new Map<string, Record<string, unknown>>();
  const keyStr = (k: unknown) => JSON.stringify(k);
  const cmpKey = (a: unknown, b: unknown): number => {
    if (typeof a === "number" && typeof b === "number") return a - b;
    if (typeof a === "string" && typeof b === "string") return a < b ? -1 : a > b ? 1 : 0;
    if (Array.isArray(a) && Array.isArray(b)) {
      for (let i = 0; i < Math.min(a.length, b.length); i += 1) {
        const c = cmpKey(a[i], b[i]);
        if (c !== 0) return c;
      }
      return a.length - b.length;
    }
    return 0;
  };
  class Range {
    constructor(readonly lower: unknown, readonly upper: unknown) {}
    includes(k: unknown) { return cmpKey(k, this.lower) >= 0 && cmpKey(k, this.upper) <= 0; }
    static bound(lower: unknown, upper: unknown) { return new Range(lower, upper); }
  }
  const open = vi.fn(() => {
    const req: Record<string, unknown> = { result: null, onsuccess: null };
    queueMicrotask(() => {
      const makeStore = (tx: Record<string, unknown>) => {
        const enqueue = (fn: () => Promise<void> | void) => {
          tx._pending = (tx._pending as number) + 1;
          void Promise.resolve().then(async () => {
            await fn();
            tx._pending = (tx._pending as number) - 1;
            if ((tx._pending as number) === 0) (tx.oncomplete as (() => void) | null)?.();
          });
        };
        const makeReq = () => ({ result: undefined as unknown, onsuccess: null as (() => void) | null, onerror: null });
        return {
          indexNames: { contains: () => true },
          createIndex: vi.fn(),
          index: () => ({
            count: () => {
              const r = makeReq();
              enqueue(() => { r.result = records.size; r.onsuccess?.(); });
              return r;
            },
            openCursor: () => {
              const r = makeReq();
              enqueue(() => { r.result = null; r.onsuccess?.(); });
              return r;
            },
          }),
          get: (key: unknown[]) => {
            const r = makeReq();
            enqueue(async () => {
              if (options.beforeGet) await options.beforeGet();
              const found = records.get(keyStr(key));
              r.result = found ? structuredClone(found) : undefined;
              r.onsuccess?.();
            });
            return r;
          },
          put: (value: Record<string, unknown>) => {
            const r = makeReq();
            enqueue(() => {
              records.set(keyStr([value.partition, value.kind, value.id]), structuredClone(value));
              r.onsuccess?.();
            });
            return r;
          },
          delete: (query: unknown) => {
            const r = makeReq();
            enqueue(() => {
              if (query instanceof Range) {
                for (const [k, v] of records) {
                  if (query.includes([v.partition, v.kind, v.id])) records.delete(k);
                }
              } else {
                records.delete(keyStr(query));
              }
              r.onsuccess?.();
            });
            return r;
          },
          openCursor: () => {
            const r = makeReq();
            enqueue(() => { r.result = null; r.onsuccess?.(); });
            return r;
          },
        };
      };
      req.result = {
        objectStoreNames: { contains: () => true },
        createObjectStore: vi.fn(),
        transaction: () => {
          const tx: Record<string, unknown> = { _pending: 0, oncomplete: null, onerror: null, onabort: null };
          tx.objectStore = () => makeStore(tx);
          return tx;
        },
        close: vi.fn(),
      };
      (req.onsuccess as (() => void) | null)?.();
    });
    return req;
  });
  vi.stubGlobal("indexedDB", { open, deleteDatabase: vi.fn() });
  vi.stubGlobal("IDBKeyRange", Range);
}

describe("useResearchNode IndexedDB hot cache hydration", () => {
  afterEach(() => {
    clearNodeViewCache();
    resetLocalReadCacheForTests();
    setWebsiteModeForTests(false);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("IDB 命中先渲染视图并携带保存的 ETag 发起 304 零正文重校验", async () => {
    installNodeIdb();
    const idbMessage = makeMessage({ id: "m-idb", role: "assistant", content: "缓存正文" });
    const idbView = makeNodeView({
      node: makeNode({ id: "node-1", sessionId: "session-1" }),
      messages: [idbMessage],
    });
    await writeCachedNodeView(idbView, 'W/"idb-etag-1"');

    const networkDeferred = deferred<{ status: 304; etag?: string }>();
    const getResearchNodeView = vi.fn<ApiClient["getResearchNodeView"]>();
    const getResearchNodeViewConditional = vi
      .fn<NonNullable<ApiClient["getResearchNodeViewConditional"]>>()
      .mockReturnValueOnce(networkDeferred.promise);
    const api = { getResearchNodeView, getResearchNodeViewConditional };

    const { result, unmount } = renderNode(api);
    try {
      // IDB hit immediately hydrates UI before network returns, and attaches saved ETag to conditional request.
      await waitFor(() => expect(result.current.state.kind).toBe("ready"));
      if (result.current.state.kind === "ready") {
        expect(result.current.state.view.messages[0]?.content).toBe("缓存正文");
      }
      await waitFor(() => {
        expect(getResearchNodeViewConditional).toHaveBeenCalledWith("node-1", 'W/"idb-etag-1"');
      });

      await act(async () => {
        networkDeferred.resolve({ status: 304, etag: 'W/"idb-etag-1"' });
        await networkDeferred.promise;
      });
      expect(result.current.state.kind).toBe("ready");
      if (result.current.state.kind === "ready") {
        expect(result.current.state.view.messages[0]?.content).toBe("缓存正文");
      }
      expect(getResearchNodeView).not.toHaveBeenCalled();
    } finally {
      unmount();
    }
  });

  it("慢 IDB 在快网络 200 之后返回时必须丢弃，绝不覆写更新的网络状态", async () => {
    let gateRead = false;
    const idbReadGate = deferred<void>();
    installNodeIdb({
      beforeGet: async () => {
        if (gateRead) await idbReadGate.promise;
      },
    });

    const staleIdbView = makeNodeView({
      node: makeNode({ id: "node-1", sessionId: "session-1" }),
      messages: [makeMessage({ id: "m-old", role: "assistant", content: "过期旧缓存" })],
    });
    await writeCachedNodeView(staleIdbView, 'W/"old-etag"');
    gateRead = true;

    const freshNetworkView = makeNodeView({
      node: makeNode({ id: "node-1", sessionId: "session-1" }),
      messages: [makeMessage({ id: "m-fresh", role: "assistant", content: "服务端最新正文" })],
    });
    const getResearchNodeViewConditional = vi
      .fn<NonNullable<ApiClient["getResearchNodeViewConditional"]>>()
      .mockResolvedValueOnce({ status: 200, view: freshNetworkView, etag: 'W/"fresh-etag"' });
    const api = { getResearchNodeView: vi.fn(), getResearchNodeViewConditional };

    const { result, unmount } = renderNode(api);
    try {
      await waitFor(() => expect(result.current.state.kind).toBe("ready"));
      if (result.current.state.kind === "ready") {
        expect(result.current.state.view).toBe(freshNetworkView);
      }
      expect(getCachedNodeEtag(api, "node-1")).toBe('W/"fresh-etag"');

      // Release delayed IDB read AFTER network 200 already resolved
      await act(async () => {
        idbReadGate.resolve();
        await idbReadGate.promise;
        await new Promise((r) => setTimeout(r, 10));
      });

      expect(result.current.state.kind).toBe("ready");
      if (result.current.state.kind === "ready") {
        expect(result.current.state.view).toBe(freshNetworkView);
        expect(result.current.state.view.messages[0]?.content).toBe("服务端最新正文");
      }
      expect(getCachedNodeEtag(api, "node-1")).toBe('W/"fresh-etag"');
    } finally {
      idbReadGate.resolve();
      unmount();
    }
  });

  it("IDB 预水合后若服务端返回 404，必须清除 IDB 缓存并切入错误态", async () => {
    installNodeIdb();
    const staleIdbView = makeNodeView({
      node: makeNode({ id: "node-1", sessionId: "session-1" }),
      messages: [makeMessage({ id: "m-deleted", role: "assistant", content: "已删除会话内容" })],
    });
    await writeCachedNodeView(staleIdbView, 'W/"stale-404"');

    const networkDeferred = deferred<{ status: 200; view: ResearchNodeView; etag?: string }>();
    const getResearchNodeViewConditional = vi
      .fn<NonNullable<ApiClient["getResearchNodeViewConditional"]>>()
      .mockReturnValueOnce(networkDeferred.promise);
    const api = { getResearchNodeView: vi.fn(), getResearchNodeViewConditional };

    const { result, unmount } = renderNode(api);
    try {
      await waitFor(() => expect(result.current.state.kind).toBe("ready"));

      await act(async () => {
        networkDeferred.reject(new ApiRequestError(404, "not_found", "Session deleted"));
        await networkDeferred.promise.catch(() => undefined);
      });

      await waitFor(() => expect(result.current.state.kind).toBe("error"));
      expect(getCachedNodeView(api, "node-1")).toBeUndefined();
      await waitFor(async () => {
        expect(await readCachedNodeView("node-1")).toBeUndefined();
      });
    } finally {
      unmount();
    }
  });
});
