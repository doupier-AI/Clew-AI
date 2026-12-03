import { act, renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ResearchDocumentView } from "@clew/capture-contracts";
import type { ApiClient } from "../../api/client";
import { ServicesProvider, type AppServices } from "../../app/services";
import { clearWebsiteDrafts } from "../auth/website-session";
import { notifySessionsChanged } from "../navigation/session-events";
import {
  invalidateCachedSessionNodes,
  lookupNodeSessionMapping,
} from "../research-session/node-view-cache";
import {
  clearApiDocumentCache,
  fetchDocumentViewDeduplicated,
  getCachedDocumentView,
  invalidateCachedDocumentView,
  prefetchDocumentView,
  setCachedDocumentView,
} from "./document-view-cache";
import { useDocumentSession } from "./useDocumentSession";

const createdAt = "2026-12-01T00:00:00.000Z";

function makeDocView(overrides: Partial<ResearchDocumentView> = {}): ResearchDocumentView {
  const docId = overrides.document?.id ?? "doc-1";
  const sessionId = overrides.document?.sessionId ?? "session-1";
  const snapshotId = overrides.currentContent?.id ?? `snap-${docId}`;
  const currentContent = overrides.currentContent ?? {
    id: snapshotId,
    sessionId,
    attachmentId: `att-${docId}`,
    mimeType: "text/plain" as const,
    title: `${docId}.txt`,
    createdAt,
    blocks: [
      {
        id: `block-${docId}`,
        ordinal: 0,
        text: `正文 ${docId}`,
        anchor: { kind: "text" as const, startLine: 1, endLine: 1, exact: `正文 ${docId}` },
      },
    ],
  };
  return {
    document: {
      id: docId,
      sessionId,
      rootNodeId: sessionId,
      attachmentId: `att-${docId}`,
      importTaskId: `import-${docId}`,
      originalSnapshotId: snapshotId,
      currentSnapshotId: snapshotId,
      translationMode: "none",
      translationGeneration: 0,
      status: "ready",
      createdAt,
      updatedAt: createdAt,
      ...overrides.document,
    },
    currentContent,
    originalContent: overrides.originalContent ?? currentContent,
    ...overrides,
  };
}

function wrapperFor(api: Partial<ApiClient>) {
  const services = { api: api as ApiClient } as unknown as AppServices;
  return function Wrapper({ children }: { children: ReactNode }) {
    return createElement(ServicesProvider, { services, children });
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("document-view-cache", () => {
  it("isolates cached views per api instance, deduplicates concurrent requests, and updates node-session index", async () => {
    const docView = makeDocView({
      document: {
        id: "doc-1",
        sessionId: "s-1",
        rootNodeId: "s-1",
        attachmentId: "att-1",
        importTaskId: "imp-1",
        originalSnapshotId: "snap-1",
        currentSnapshotId: "snap-1",
        translationMode: "none",
        translationGeneration: 0,
        status: "ready",
        createdAt,
        updatedAt: createdAt,
      },
      explanations: [
        {
          id: "exp-1",
          documentId: "doc-1",
          sessionId: "s-1",
          nodeId: "s-1",
          snapshotId: "snap-1",
          selectionId: "sel-1",
          markerKey: "k-1",
          marker: { text: "Codex", category: "concept", blockOrdinal: 0, startOffset: 0, endOffset: 5 },
          status: "completed",
          content: "说明",
          conceptNodeId: "child-codex",
          retryable: false,
          model: {
            purpose: "chat",
            provider: "test",
            model: "model",
            apiMode: "openai_chat_completions",
            configurationSource: "purpose_route",
            configurationVersion: 1,
          },
          createdAt,
          updatedAt: createdAt,
        },
      ],
    });
    const getDocumentSession = vi.fn(async () => docView);
    const apiA = { getDocumentSession };
    const apiB = { getDocumentSession: vi.fn(async () => docView) };

    const [p1, p2] = await Promise.all([
      prefetchDocumentView(apiA, "doc-1"),
      fetchDocumentViewDeduplicated(apiA, "doc-1"),
    ]);

    expect(getDocumentSession).toHaveBeenCalledTimes(1);
    expect(p1?.document.id).toBe("doc-1");
    expect(p2.document.id).toBe("doc-1");
    expect(getCachedDocumentView(apiA, "doc-1")).toBe(docView);
    expect(getCachedDocumentView(apiB, "doc-1")).toBeUndefined();
    expect(lookupNodeSessionMapping(apiA, "s-1")).toEqual({ sessionId: "s-1", documentId: "doc-1" });
    expect(lookupNodeSessionMapping(apiA, "child-codex")).toEqual({ sessionId: "s-1", documentId: "doc-1" });

    // Stable document within 12s freshness window hits cache without re-fetching.
    await prefetchDocumentView(apiA, "doc-1");
    expect(getDocumentSession).toHaveBeenCalledTimes(1);
  });

  it("bypasses the 12s freshness shortcut when the cached document has active importing, translation, marker, or explanation tasks", async () => {
    const runningExplanationView = makeDocView({
      explanations: [
        {
          id: "exp-running",
          documentId: "doc-1",
          sessionId: "session-1",
          nodeId: "session-1",
          snapshotId: "snap-doc-1",
          selectionId: "sel-1",
          markerKey: "k-1",
          marker: { text: "Term", category: "concept", blockOrdinal: 0, startOffset: 0, endOffset: 4 },
          status: "running",
          content: "",
          retryable: false,
          model: {
            purpose: "chat",
            provider: "test",
            model: "model",
            apiMode: "openai_chat_completions",
            configurationSource: "purpose_route",
            configurationVersion: 1,
          },
          createdAt,
          updatedAt: createdAt,
        },
      ],
    });
    const completedView = makeDocView({ explanations: [] });
    const getDocumentSession = vi
      .fn<() => Promise<ResearchDocumentView>>()
      .mockResolvedValueOnce(runningExplanationView)
      .mockResolvedValueOnce(completedView);
    const api = { getDocumentSession };

    await prefetchDocumentView(api, "doc-1");
    expect(getDocumentSession).toHaveBeenCalledTimes(1);

    // Active explanation task -> must bypass 12s shortcut and re-fetch immediately.
    const refreshed = await prefetchDocumentView(api, "doc-1");
    expect(getDocumentSession).toHaveBeenCalledTimes(2);
    expect(refreshed).toBe(completedView);

    // Now idle -> 12s shortcut applies.
    await prefetchDocumentView(api, "doc-1");
    expect(getDocumentSession).toHaveBeenCalledTimes(2);
  });

  it("invalidates cached documents when session cache invalidates and drops stale in-flight writes", async () => {
    let resolveInFlight!: (value: ResearchDocumentView) => void;
    const staleView = makeDocView();
    const api = {
      getDocumentSession: vi.fn(
        () =>
          new Promise<ResearchDocumentView>((resolve) => {
            resolveInFlight = resolve;
          }),
      ),
    };

    const req = fetchDocumentViewDeduplicated(api, "doc-1");
    invalidateCachedDocumentView(api, "doc-1");
    resolveInFlight(staleView);
    await req;
    expect(getCachedDocumentView(api, "doc-1")).toBeUndefined();

    setCachedDocumentView(api, staleView);
    expect(getCachedDocumentView(api, "doc-1")).toBe(staleView);

    invalidateCachedSessionNodes(api, "session-1");
    expect(getCachedDocumentView(api, "doc-1")).toBeUndefined();

    setCachedDocumentView(api, staleView);
    clearApiDocumentCache(api);
    expect(getCachedDocumentView(api, "doc-1")).toBeUndefined();

    // Global website drafts clear wipes all cached documents and drops stale in-flight writes.
    setCachedDocumentView(api, staleView);
    expect(getCachedDocumentView(api, "doc-1")).toBe(staleView);
    const lateReq = fetchDocumentViewDeduplicated(api, "doc-late");
    clearWebsiteDrafts();
    expect(getCachedDocumentView(api, "doc-1")).toBeUndefined();
    resolveInFlight(makeDocView({ document: { ...staleView.document, id: "doc-late" } }));
    await lateReq;
    expect(getCachedDocumentView(api, "doc-late")).toBeUndefined();
  });
});

describe("useDocumentSession", () => {
  it("hydrates synchronously from warm cache and prevents slow cross-document responses from overwriting the active document", async () => {
    let resolveSlowA!: (value: ResearchDocumentView) => void;
    const docAInitial = makeDocView({
      document: {
        id: "doc-a",
        sessionId: "s-a",
        rootNodeId: "s-a",
        attachmentId: "att-a",
        importTaskId: "imp-a",
        originalSnapshotId: "snap-a",
        currentSnapshotId: "snap-a",
        translationMode: "none",
        translationGeneration: 0,
        status: "ready",
        createdAt,
        updatedAt: createdAt,
      },
    });
    const docB = makeDocView({
      document: {
        id: "doc-b",
        sessionId: "s-b",
        rootNodeId: "s-b",
        attachmentId: "att-b",
        importTaskId: "imp-b",
        originalSnapshotId: "snap-b",
        currentSnapshotId: "snap-b",
        translationMode: "none",
        translationGeneration: 0,
        status: "ready",
        createdAt,
        updatedAt: createdAt,
      },
    });
    const api = {
      getDocumentSession: vi.fn((id: string) => {
        if (id === "doc-a") {
          return new Promise<ResearchDocumentView>((resolve) => {
            resolveSlowA = resolve;
          });
        }
        return Promise.resolve(docB);
      }),
    };
    setCachedDocumentView(api, docAInitial);

    const { result, rerender } = renderHook(({ docId }) => useDocumentSession(docId), {
      initialProps: { docId: "doc-a" },
      wrapper: wrapperFor(api),
    });

    // Warm cache renders immediately on frame 0 without waiting for network.
    expect(result.current.view?.document.id).toBe("doc-a");

    // Switch to doc-b while doc-a revalidation is still in flight.
    rerender({ docId: "doc-b" });
    await waitFor(() => expect(result.current.view?.document.id).toBe("doc-b"));

    // Late resolution from doc-a must NOT overwrite doc-b.
    await act(async () => {
      resolveSlowA({
        ...docAInitial,
        document: { ...docAInitial.document, updatedAt: "2026-12-01T01:00:00.000Z" },
      });
      await Promise.resolve();
    });
    expect(result.current.view?.document.id).toBe("doc-b");
  });

  it("polls serially with setTimeout(600) without overlapping requests and invalidates on lifecycle session events", async () => {
    vi.useFakeTimers();
    let resolvePoll!: (value: ResearchDocumentView) => void;
    const importingView = makeDocView({
      document: {
        id: "doc-poll",
        sessionId: "s-poll",
        rootNodeId: "s-poll",
        attachmentId: "att-poll",
        importTaskId: "imp-poll",
        originalSnapshotId: "snap-poll",
        currentSnapshotId: "snap-poll",
        translationMode: "none",
        translationGeneration: 0,
        status: "importing",
        createdAt,
        updatedAt: createdAt,
      },
    });
    const readyView = makeDocView({
      document: {
        ...importingView.document,
        status: "ready",
      },
    });
    let callCount = 0;
    const getDocumentSession = vi.fn(() => {
      callCount += 1;
      if (callCount === 1) return Promise.resolve(importingView);
      if (callCount === 2) {
        return new Promise<ResearchDocumentView>((resolve) => {
          resolvePoll = resolve;
        });
      }
      return Promise.resolve(readyView);
    });
    const api = { getDocumentSession };

    const { result } = renderHook(() => useDocumentSession("doc-poll"), {
      wrapper: wrapperFor(api),
    });

    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current.view?.document.status).toBe("importing");
    expect(getDocumentSession).toHaveBeenCalledTimes(1);

    // After 600ms (DOCUMENT_POLL_BACKOFF_MS[0]), exactly one poll fires.
    await act(async () => {
      vi.advanceTimersByTime(600);
      await Promise.resolve();
    });
    expect(getDocumentSession).toHaveBeenCalledTimes(2);

    // Even if another 2000ms elapses while poll #2 is still pending, no overlapping poll fires.
    await act(async () => {
      vi.advanceTimersByTime(2000);
      await Promise.resolve();
    });
    expect(getDocumentSession).toHaveBeenCalledTimes(2);

    // Resolving poll #2 with readyView stops polling.
    await act(async () => {
      resolvePoll(readyView);
      await Promise.resolve();
    });
    expect(result.current.view?.document.status).toBe("ready");
    await act(async () => {
      vi.advanceTimersByTime(1500);
      await Promise.resolve();
    });
    expect(getDocumentSession).toHaveBeenCalledTimes(2);

    // Trashing the session invalidates the document cache.
    expect(getCachedDocumentView(api, "doc-poll")).toBe(readyView);
    act(() => {
      notifySessionsChanged({ sessionIds: ["s-poll"], kind: "trashed" });
    });
    expect(getCachedDocumentView(api, "doc-poll")).toBeUndefined();
  });

  it("drops stale out-of-order initial/poll responses that resolve after updateView or refresh", async () => {
    let resolveSlowInitial!: (value: ResearchDocumentView) => void;
    const staleWithChild = makeDocView({
      document: {
        id: "doc-race",
        sessionId: "s-race",
        rootNodeId: "s-race",
        attachmentId: "att-race",
        importTaskId: "imp-race",
        originalSnapshotId: "snap-race",
        currentSnapshotId: "snap-race",
        translationMode: "none",
        translationGeneration: 0,
        status: "ready",
        createdAt,
        updatedAt: createdAt,
      },
      explanations: [
        {
          id: "exp-1",
          documentId: "doc-race",
          sessionId: "s-race",
          nodeId: "s-race",
          snapshotId: "snap-race",
          selectionId: "sel-1",
          markerKey: "k-1",
          marker: { text: "REST", category: "concept", blockOrdinal: 0, startOffset: 0, endOffset: 4 },
          status: "completed",
          content: "说明",
          conceptNodeId: "child-deleted",
          retryable: false,
          model: {
            purpose: "chat",
            provider: "test",
            model: "model",
            apiMode: "openai_chat_completions",
            configurationSource: "purpose_route",
            configurationVersion: 1,
          },
          createdAt,
          updatedAt: createdAt,
        },
      ],
    });
    const freshUnbound = makeDocView({
      document: staleWithChild.document,
      currentContent: staleWithChild.currentContent,
      originalContent: staleWithChild.originalContent,
      explanations: [{ ...staleWithChild.explanations![0]!, conceptNodeId: undefined, updatedAt: "2026-12-01T00:05:00.000Z" }],
    });
    setCachedDocumentView({}, staleWithChild);

    let call = 0;
    const api = {
      getDocumentSession: vi.fn(() => {
        call += 1;
        if (call === 1) {
          return new Promise<ResearchDocumentView>((resolve) => {
            resolveSlowInitial = resolve;
          });
        }
        return Promise.resolve(freshUnbound);
      }),
    };
    setCachedDocumentView(api, staleWithChild);

    const { result } = renderHook(() => useDocumentSession("doc-race"), { wrapper: wrapperFor(api) });
    expect(result.current.view?.explanations?.[0]?.conceptNodeId).toBe("child-deleted");

    // Optimistic update + refresh complete BEFORE slow initial load resolves.
    act(() => {
      result.current.updateView((current) => ({
        ...current,
        explanations: current.explanations?.map((e) => ({ ...e, conceptNodeId: undefined })),
      }));
    });
    await act(async () => {
      await result.current.refresh();
    });
    expect(result.current.view?.explanations?.[0]?.conceptNodeId).toBeUndefined();

    // Slow initial load resolves late with stale conceptNodeId -> MUST be ignored!
    await act(async () => {
      resolveSlowInitial(staleWithChild);
      await Promise.resolve();
    });
    expect(result.current.view?.explanations?.[0]?.conceptNodeId).toBeUndefined();
    expect(getCachedDocumentView(api, "doc-race")?.explanations?.[0]?.conceptNodeId).toBeUndefined();
  });
});
