import { renderHook, act, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type {
  ResearchSelectionAccepted,
  ResearchSelectionAnchor,
  ResearchSelectionInput,
} from "@clew/capture-contracts";
import type { ApiClient } from "../../api/client";
import { ServicesProvider } from "../../app/services";
import type { AppServices } from "../../app/services";
import { makeSelection } from "../../test/fakes";
import { useSelectionCitation } from "./useSelectionCitation";
import { loadComposerContext, saveComposerContext } from "../chat-composer/child-submission";
import { setWebsiteOwner } from "../auth/website-session";
import { clearDraft, loadDraft, saveDraft } from "../chat-composer/draft";

function makeAnchor(): ResearchSelectionAnchor {
  return {
    kind: "message",
    messageId: "m-out",
    blockOrdinal: 0,
    startOffset: 0,
    endOffset: 6,
    exact: "一段选区文字",
  };
}

function renderCitationHook(api: Partial<ApiClient>, options: { sessionId?: string; nodeId?: string } = {}) {
  const services = { api: api as ApiClient } as unknown as AppServices;
  return renderHook(
    () =>
      useSelectionCitation({
        sessionId: options.sessionId ?? "session-1",
        nodeId: options.nodeId,
      }),
    {
      wrapper: ({ children }) => <ServicesProvider services={services}>{children}</ServicesProvider>,
    },
  );
}

describe("useSelectionCitation", () => {
  it("capture 创建选区记录后返回引用数据", async () => {
    const createResearchSelection = vi.fn(
      async (_sessionId: string, _input: ResearchSelectionInput, _key: string): Promise<ResearchSelectionAccepted> => ({
        selection: makeSelection({ id: "sel-1", text: "一段选区文字" }),
      }),
    );
    const { result } = renderCitationHook({ createResearchSelection });

    expect(result.current.citation).toBeNull();

    act(() => {
      result.current.capture(makeAnchor(), "一段选区文字");
    });

    await waitFor(() => expect(result.current.citation).not.toBeNull());
    expect(result.current.citation?.text).toBe("一段选区文字");
    expect(result.current.citation?.selectionId).toBe("sel-1");
    expect(result.current.citation?.anchor).toEqual(makeAnchor());
    expect(createResearchSelection).toHaveBeenCalledTimes(1);
  });

  it("同一锚点不重复创建（幂等）", async () => {
    const createResearchSelection = vi.fn(async () => ({
      selection: makeSelection({ id: "sel-1" }),
    }));
    const { result } = renderCitationHook({ createResearchSelection });

    act(() => {
      result.current.capture(makeAnchor(), "一段选区文字");
    });
    act(() => {
      result.current.capture(makeAnchor(), "一段选区文字");
    });

    await waitFor(() => expect(result.current.citation).not.toBeNull());
    expect(createResearchSelection).toHaveBeenCalledTimes(1);
  });

  it("remove 清除引用；显式再次 capture 同一锚点可重新引用（修订一 #9）", async () => {
    const createResearchSelection = vi.fn(async () => ({
      selection: makeSelection({ id: "sel-1" }),
    }));
    const { result } = renderCitationHook({ createResearchSelection });

    act(() => {
      result.current.capture(makeAnchor(), "一段选区文字");
    });
    await waitFor(() => expect(result.current.citation).not.toBeNull());

    act(() => {
      result.current.remove();
    });
    expect(result.current.citation).toBeNull();

    // 捕获改为显式后，移除后再次点击【引用】即是用户意图：允许重新创建
    // （幂等键不变，服务端返回既有记录）
    act(() => {
      result.current.capture(makeAnchor(), "一段选区文字");
    });
    await waitFor(() => expect(result.current.citation).not.toBeNull());
    expect(createResearchSelection).toHaveBeenCalledTimes(2);
  });

  it("clear 重置所有状态，允许同一锚点重新创建", async () => {
    const createResearchSelection = vi.fn(async () => ({
      selection: makeSelection({ id: "sel-1" }),
    }));
    const { result } = renderCitationHook({ createResearchSelection });

    act(() => {
      result.current.capture(makeAnchor(), "一段选区文字");
    });
    await waitFor(() => expect(result.current.citation).not.toBeNull());

    act(() => {
      result.current.remove();
    });
    expect(result.current.citation).toBeNull();

    // clear 后，同一锚点可以重新创建
    act(() => {
      result.current.clear();
    });

    act(() => {
      result.current.capture(makeAnchor(), "一段选区文字");
    });
    await waitFor(() => expect(createResearchSelection).toHaveBeenCalledTimes(2));
  });

  it("不同锚点各自独立创建", async () => {
    const createResearchSelection = vi.fn(async (_s: string, input: ResearchSelectionInput) => ({
      selection: makeSelection({ id: `sel-${input.anchor.startOffset}`, text: input.anchor.exact }),
    }));
    const { result } = renderCitationHook({ createResearchSelection });

    const anchor1 = makeAnchor();
    const anchor2: ResearchSelectionAnchor = { ...makeAnchor(), startOffset: 10, endOffset: 16, exact: "另一段文字" };

    act(() => {
      result.current.capture(anchor1, "一段选区文字");
    });
    await waitFor(() => expect(result.current.citation?.selectionId).toBe("sel-0"));

    act(() => {
      result.current.capture(anchor2, "另一段文字");
    });
    await waitFor(() => expect(result.current.citation?.selectionId).toBe("sel-10"));
    expect(createResearchSelection).toHaveBeenCalledTimes(2);
  });

  it("节点页传入 nodeId 时，创建选区携带该节点归属", async () => {
    const createResearchSelection = vi.fn(
      async (_sessionId: string, _input: ResearchSelectionInput, _key: string) => ({
        selection: makeSelection({ id: "sel-1" }),
      }),
    );
    const { result } = renderCitationHook({ createResearchSelection }, { nodeId: "node-child-1" });

    act(() => {
      result.current.capture(makeAnchor(), "一段选区文字");
    });

    await waitFor(() => expect(createResearchSelection).toHaveBeenCalledTimes(1));
    const [, input] = createResearchSelection.mock.calls[0];
    expect(input).toEqual({ anchor: makeAnchor(), nodeId: "node-child-1" });
  });

  it("子节点划词引用文档快照时，选区归属固定为文档根/会话（G4），草稿仍落在当前子节点", async () => {
    const createResearchSelection = vi.fn(
      async (_sessionId: string, _input: ResearchSelectionInput, _key: string) => ({
        selection: makeSelection({ id: "sel-snap-1", nodeId: "session-root" }),
      }),
    );
    const services = { api: { createResearchSelection } as unknown as ApiClient } as unknown as AppServices;
    const { result } = renderHook(
      () =>
        useSelectionCitation({
          sessionId: "session-root",
          nodeId: "node-child-1",
          draftScope: "node-child-1",
        }),
      {
        wrapper: ({ children }) => <ServicesProvider services={services}>{children}</ServicesProvider>,
      },
    );
    const snapAnchor: ResearchSelectionAnchor = {
      kind: "snapshot",
      contentSnapshotId: "snap-doc-1",
      blockId: "block-1",
      startOffset: 0,
      endOffset: 5,
      exact: "文档快照句",
    };

    act(() => {
      result.current.capture(snapAnchor, "文档快照句", "paper.pdf");
    });

    await waitFor(() => expect(result.current.cards[0]?.status).toBe("ready"));
    expect(createResearchSelection).toHaveBeenCalledTimes(1);
    const [sessionId, input] = createResearchSelection.mock.calls[0]!;
    expect(sessionId).toBe("session-root");
    expect(input).toEqual({ anchor: snapAnchor, nodeId: "session-root" });
    expect(result.current.cards[0]).toMatchObject({
      sourceNodeId: "session-root",
      sourceTitle: "paper.pdf",
      selectionId: "sel-snap-1",
    });
    expect(loadComposerContext("node-child-1").citations?.[0]?.selectionId).toBe("sel-snap-1");
    expect(loadComposerContext("session-root").citations).toBeUndefined();
    act(() => result.current.clear());
  });
});

describe("persistent multi-citation drafts", () => {
  function durable(api: Partial<ApiClient>, nodeId = "node-a") {
    return renderHook(({ nodeId }) => useSelectionCitation({ sessionId: "session", nodeId, draftScope: nodeId }), {
      initialProps: { nodeId }, wrapper: ({ children }) => <ServicesProvider services={{ api: api as ApiClient } as AppServices}>{children}</ServicesProvider>,
    });
  }

  it("keeps all card edits across mounts when browser storage writes fail", async () => {
    const write = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("quota"); });
    const api = { createResearchSelection: vi.fn(async () => ({ selection: makeSelection({ id: "quota-selection", text: "原文" }) })) };
    const hook = durable(api, "quota-node");
    let id = "";
    act(() => { id = hook.result.current.capture(makeAnchor(), "原文"); hook.result.current.editQuestion(id, "不能丢失的问题"); });
    await waitFor(() => expect(hook.result.current.cards[0]?.status).toBe("ready"));
    hook.unmount();
    const restored = durable(api, "quota-node");
    expect(restored.result.current.cards[0]).toMatchObject({ question: "不能丢失的问题", selectionId: "quota-selection" });
    write.mockRestore();
    act(() => restored.result.current.remove());
  });

  it("shows pending cards immediately, preserves every question, retries failures and ignores removed late responses", async () => {
    const pending: Array<(value: ResearchSelectionAccepted) => void> = [];
    const createResearchSelection = vi.fn(() => new Promise<ResearchSelectionAccepted>(resolve => pending.push(resolve)));
    const hook = durable({ createResearchSelection });
    let first = "", second = "";
    act(() => { first = hook.result.current.capture(makeAnchor(), "甲"); });
    expect(hook.result.current.cards[0]?.status).toBe("saving");
    act(() => {
      hook.result.current.editQuestion(first, "甲问题");
      second = hook.result.current.capture({ ...makeAnchor(), startOffset: 12, endOffset: 18 }, "乙");
      hook.result.current.editQuestion(second, "乙问题");
    });
    act(() => hook.result.current.remove(first));
    await act(async () => pending[0]!({ selection: makeSelection({ id: "a", text: "甲" }) }));
    expect(hook.result.current.cards.map(card => card.id)).toEqual([second]);
    await act(async () => pending[1]!({ selection: makeSelection({ id: "b", text: "乙" }) }));
    expect(hook.result.current.cards[0]).toMatchObject({ question: "乙问题", status: "ready", selectionId: "b" });
    hook.unmount();
    const restored = durable({ createResearchSelection });
    expect(restored.result.current.cards[0]).toMatchObject({ question: "乙问题", selectionId: "b" });
    expect(createResearchSelection).toHaveBeenCalledTimes(2);
  });

  it("failed selections stay editable and retryable; switching nodes keeps late saves in the original draft", async () => {
    let resolve!: (value: ResearchSelectionAccepted) => void;
    const createResearchSelection = vi.fn().mockRejectedValueOnce(new Error("offline")).mockImplementationOnce(() => new Promise<ResearchSelectionAccepted>(done => { resolve = done; }));
    const hook = durable({ createResearchSelection });
    let id = "";
    act(() => { id = hook.result.current.capture(makeAnchor(), "原文"); });
    await waitFor(() => expect(hook.result.current.cards[0]?.status).toBe("error"));
    act(() => { hook.result.current.editQuestion(id, "保留问题"); hook.result.current.retry(id); });
    hook.rerender({ nodeId: "node-b" });
    expect(hook.result.current.cards).toEqual([]);
    await act(async () => resolve({ selection: makeSelection({ id: "saved", text: "原文" }) }));
    expect(hook.result.current.cards).toEqual([]);
    hook.rerender({ nodeId: "node-a" });
    expect(hook.result.current.cards[0]).toMatchObject({ question: "保留问题", selectionId: "saved", status: "ready" });
  });

  it("isolates accounts and rejects an old account's late response; restores legacy single-citation drafts", async () => {
    setWebsiteOwner("account-a");
    saveDraft("node-a", "A 总体问题");
    saveComposerContext("node-a", { citation: { selectionId: "legacy", anchor: makeAnchor(), text: "旧引用" } });
    let resolve!: (value: ResearchSelectionAccepted) => void;
    const hook = durable({ createResearchSelection: () => new Promise(done => { resolve = done; }) });
    expect(hook.result.current.cards[0]?.selectionId).toBe("legacy");
    act(() => hook.result.current.capture({ ...makeAnchor(), startOffset: 10 }, "待保存引用"));
    setWebsiteOwner("account-b"); hook.rerender({ nodeId: "node-a" });
    expect(hook.result.current.cards).toEqual([]);
    expect(loadDraft("node-a")).toBe("");
    saveDraft("node-a", "B 总体问题");
    await act(async () => resolve({ selection: makeSelection({ id: "late" }) }));
    expect(loadComposerContext("node-a").citations).toBeUndefined();
    expect(loadDraft("node-a")).toBe("B 总体问题");
    setWebsiteOwner("account-a"); hook.rerender({ nodeId: "node-a" });
    expect(loadDraft("node-a")).toBe("A 总体问题");
    expect(hook.result.current.cards[0]?.selectionId).toBe("legacy");
    expect(hook.result.current.cards[1]?.status).toBe("error");
    clearDraft("node-a");
  });
});
