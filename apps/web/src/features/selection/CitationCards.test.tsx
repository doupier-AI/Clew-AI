import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import type { ResearchMessageCitation, ResearchSelectionRecord } from "@clew/capture-contracts";
import type { ApiClient } from "../../api/client";
import { ServicesProvider, type AppServices } from "../../app/services";
import { MessageCitationCards } from "./CitationCards";

const now = "2026-12-01T12:00:00.000Z";

function makeCitation(overrides: Partial<ResearchMessageCitation> & { selectionId: string; text: string }): ResearchMessageCitation {
  return {
    sourceTitle: "模型回答",
    sourceNodeId: "node-1",
    anchor: {
      kind: "message",
      messageId: "msg-1",
      blockOrdinal: 0,
      startOffset: 0,
      endOffset: overrides.text.length,
      exact: overrides.text,
    },
    ...overrides,
  };
}

function makeSelection(citation: ResearchMessageCitation, status: "active" | "deleted" = "active"): ResearchSelectionRecord {
  return {
    id: citation.selectionId,
    sessionId: "session-1",
    nodeId: citation.sourceNodeId,
    text: citation.text,
    anchor: citation.anchor,
    status: status as ResearchSelectionRecord["status"],
    createdAt: now,
    updatedAt: now,
  };
}

function renderSentCitations(options: {
  citations: ResearchMessageCitation[];
  mainQuestion?: string;
  sourceRevision?: string;
  documentId?: string;
  currentSnapshotId?: string;
  getResearchSelection?: ApiClient["getResearchSelection"];
  onLocateSelection?: (selection: ResearchSelectionRecord) => boolean;
}) {
  let latestUrl = "";
  function LocationProbe() {
    const loc = useLocation();
    latestUrl = `${loc.pathname}${loc.search}`;
    return null;
  }

  const getResearchSelection =
    options.getResearchSelection ??
    vi.fn<ApiClient["getResearchSelection"]>().mockImplementation(async (_sessionId, selectionId) => {
      const matched = options.citations.find((item) => item.selectionId === selectionId);
      if (!matched) throw new Error("not found");
      return makeSelection(matched);
    });

  const renderElement = (propsOverride?: Partial<typeof options>) => {
    const merged = { ...options, ...propsOverride };
    return (
      <ServicesProvider
        services={{
          api: { getResearchSelection } as unknown as ApiClient,
        } as unknown as AppServices}
      >
        <MemoryRouter initialEntries={["/nodes/node-1"]}>
          <LocationProbe />
          <Routes>
            <Route
              path="*"
              element={
                <>
                  <MessageCitationCards
                    citations={merged.citations}
                    mainQuestion={merged.mainQuestion ?? ""}
                    sessionId="session-1"
                    nodeId="node-1"
                    sourceRevision={merged.sourceRevision}
                    documentId={merged.documentId}
                    currentSnapshotId={merged.currentSnapshotId}
                    onLocateSelection={merged.onLocateSelection}
                  />
                  <button type="button">外部按钮</button>
                </>
              }
            />
          </Routes>
        </MemoryRouter>
      </ServicesProvider>
    );
  };

  const view = render(renderElement());

  return {
    ...view,
    getResearchSelection,
    getLatestUrl: () => latestUrl,
    rerenderWith: (next: Partial<typeof options>) => view.rerender(renderElement(next)),
  };
}

describe("MessageCitationCards（引用胶囊 + 悬停详情窗）", () => {
  it("移除【查看完整片段】、【返回来源】与折叠角标，仅展示引用胶囊与用户问题，悬停弹出完整内容与滚动容器", async () => {
    const longQuote = "第一句引用内容。".repeat(30);
    const citation = makeCitation({
      selectionId: "sel-1",
      text: longQuote,
      question: "请展开解释其中的核心逻辑",
    });

    const { container } = renderSentCitations({
      citations: [citation],
      mainQuestion: "先按照你描述的生成 5 个方案给我",
    });

    expect(screen.queryByText("查看完整片段")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "返回来源" })).not.toBeInTheDocument();
    expect(container.querySelector("details")).toBeNull();
    expect(container.querySelector("summary")).toBeNull();

    const capsule = screen.getByRole("button", { name: "1 条引用" });
    expect(capsule).toBeVisible();
    expect(screen.getByText("先按照你描述的生成 5 个方案给我")).toBeVisible();
    expect(screen.queryByRole("dialog", { name: "引用详情" })).not.toBeInTheDocument();

    fireEvent.mouseEnter(capsule.parentElement!);
    const dialog = await screen.findByRole("dialog", { name: "引用详情" });
    expect(dialog).toBeVisible();
    expect(dialog.querySelector(".sent-citations__popover-scroll")).not.toBeNull();
    expect(dialog).toHaveTextContent(longQuote);
    expect(dialog).toHaveTextContent("请展开解释其中的核心逻辑");
    expect(within(dialog).queryByRole("button", { name: "返回来源" })).not.toBeInTheDocument();
  });

  it("总体问题为空时，在用户问题气泡中清晰呈现单条或多条逐项问题", () => {
    const single = makeCitation({ selectionId: "sel-one", text: "单条摘录", question: "单独这句怎么理解？" });
    const { unmount } = renderSentCitations({ citations: [single], mainQuestion: "" });
    expect(screen.getByRole("button", { name: "1 条引用" })).toBeVisible();
    expect(screen.getByText("单独这句怎么理解？")).toBeVisible();
    unmount();

    const citations = [
      makeCitation({ selectionId: "sel-a", text: "Python 基础语法", question: "你能不能帮我制定一个计划，详细一点" }),
      makeCitation({ selectionId: "sel-b", text: "FastAPI 与 SQLite", question: "这些能不能也给我科普一下" }),
    ];

    renderSentCitations({ citations, mainQuestion: "" });

    expect(screen.getByRole("button", { name: "2 条引用" })).toBeVisible();
    expect(screen.getByText("你能不能帮我制定一个计划，详细一点")).toBeVisible();
    expect(screen.getByText("这些能不能也给我科普一下")).toBeVisible();
  });

  it("多条引用仅填总体问题时，详情窗展示各条共同参考与底部总体问题", async () => {
    const citations = [
      makeCitation({ selectionId: "sel-1", text: "参考片段一" }),
      makeCitation({ selectionId: "sel-2", text: "参考片段二" }),
    ];

    renderSentCitations({ citations, mainQuestion: "请综合对比这两段内容" });
    const capsule = screen.getByRole("button", { name: "2 条引用" });
    fireEvent.mouseEnter(capsule.parentElement!);

    const dialog = await screen.findByRole("dialog", { name: "引用详情" });
    expect(dialog).toHaveTextContent("参考片段一");
    expect(dialog).toHaveTextContent("参考片段二");
    expect(dialog).toHaveTextContent("共同参考");
    expect(dialog.querySelector("[data-citation-main-question]")).toHaveTextContent("请综合对比这两段内容");
  });

  it("仅 1 条引用时：点击引用胶囊或点击详细窗口均可直接返回原位，且无自定义回调时按规范路由跳转", async () => {
    const user = userEvent.setup();
    const citation = makeCitation({ selectionId: "sel-single", text: "核心原理片段" });
    const onLocateSelection = vi.fn().mockReturnValue(true);

    const { unmount } = renderSentCitations({
      citations: [citation],
      mainQuestion: "这段话怎么理解？",
      onLocateSelection,
    });

    const capsule = screen.getByRole("button", { name: "1 条引用" });
    await user.click(capsule);

    await waitFor(() => expect(onLocateSelection).toHaveBeenCalledTimes(1));
    expect(onLocateSelection.mock.calls[0]?.[0]?.id).toBe("sel-single");

    fireEvent.mouseEnter(capsule.parentElement!);
    const dialog = await screen.findByRole("dialog", { name: "引用详情" });
    await user.click(dialog.querySelector(".sent-citations__popover-scroll")!);

    await waitFor(() => expect(onLocateSelection).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole("dialog", { name: "引用详情" })).not.toBeInTheDocument();
    unmount();

    // Without onLocateSelection: navigates to backRouteForSelection URL
    const { getLatestUrl } = renderSentCitations({
      citations: [citation],
      mainQuestion: "默认路由返回",
    });
    await user.click(screen.getByRole("button", { name: "1 条引用" }));
    await waitFor(() => expect(getLatestUrl()).toBe("/nodes/node-1?sel=sel-single"));
  });

  it("鼠标从详情窗移回胶囊时不会在 180ms 后闪关", async () => {
    vi.useFakeTimers();
    try {
      const citation = makeCitation({ selectionId: "sel-hover", text: "稳定悬停测试" });
      renderSentCitations({ citations: [citation], mainQuestion: "提问" });

      const capsule = screen.getByRole("button", { name: "1 条引用" });
      const wrap = capsule.parentElement!;

      fireEvent.mouseEnter(wrap);
      const dialog = screen.getByRole("dialog", { name: "引用详情" });
      expect(dialog).toBeVisible();

      // Move from capsule -> popover
      fireEvent.mouseLeave(wrap, { relatedTarget: dialog });
      fireEvent.mouseEnter(dialog);

      // Move from popover -> back to capsule (separate React Fiber siblings!)
      fireEvent.mouseLeave(dialog, { relatedTarget: capsule });
      fireEvent.mouseEnter(wrap);

      act(() => {
        vi.advanceTimersByTime(300);
      });
      expect(screen.getByRole("dialog", { name: "引用详情" })).toBeVisible();
    } finally {
      vi.useRealTimers();
    }
  });

  it("多条引用（n > 1）时：点击胶囊不跳转且二次点击收起，外部点击可关闭，仅从详细窗口点击对应项跳转", async () => {
    const user = userEvent.setup();
    const citations = [
      makeCitation({ selectionId: "sel-1", text: "片段一", question: "问题一" }),
      makeCitation({ selectionId: "sel-2", text: "片段二", question: "问题二", sourceTitle: "论文.pdf" }),
    ];
    const onLocateSelection = vi.fn().mockReturnValue(true);

    renderSentCitations({
      citations,
      mainQuestion: "综合分析两段",
      onLocateSelection,
    });

    const capsule = screen.getByRole("button", { name: "2 条引用" });
    await user.click(capsule);

    expect(onLocateSelection).not.toHaveBeenCalled();
    const dialog = await screen.findByRole("dialog", { name: "引用详情" });
    expect(dialog).toBeVisible();
    expect(dialog).toHaveTextContent("片段一");
    expect(dialog).toHaveTextContent("片段二");

    // Second click on capsule closes pinned popover
    await user.click(capsule);
    expect(screen.queryByRole("dialog", { name: "引用详情" })).not.toBeInTheDocument();

    // Open again, then outside pointerdown closes it
    await user.click(capsule);
    expect(await screen.findByRole("dialog", { name: "引用详情" })).toBeVisible();
    fireEvent.pointerDown(screen.getByRole("button", { name: "外部按钮" }));
    expect(screen.queryByRole("dialog", { name: "引用详情" })).not.toBeInTheDocument();

    // Reopen and click item 2 -> jumps to sel-2
    await user.click(capsule);
    const reopened = await screen.findByRole("dialog", { name: "引用详情" });
    await user.click(reopened.querySelector<HTMLElement>('[data-citation-item="1"]')!);
    await waitFor(() => expect(onLocateSelection).toHaveBeenCalledTimes(1));
    expect(onLocateSelection.mock.calls[0]?.[0]?.id).toBe("sel-2");
    expect(screen.queryByRole("dialog", { name: "引用详情" })).not.toBeInTheDocument();
  });

  it("来源已删除时保留引用原文与问题并标明不可用，sourceRevision 更新不闪烁恢复，且单条/多条均不可跳转", async () => {
    const user = userEvent.setup();
    const citations = [
      makeCitation({ selectionId: "sel-ok", text: "有效片段", question: "有效问题" }),
      makeCitation({ selectionId: "sel-gone", text: "已删来源片段", question: "历史问题" }),
    ];
    const onLocateSelection = vi.fn().mockReturnValue(true);
    const deferredRefresh: { reject?: () => void } = {};
    let goneCount = 0;
    const getResearchSelection = vi.fn<ApiClient["getResearchSelection"]>().mockImplementation(async (_sid, id) => {
      if (id === "sel-gone") {
        goneCount += 1;
        if (goneCount === 2) {
          return new Promise<ResearchSelectionRecord>((_resolve, reject) => {
            deferredRefresh.reject = () => reject(new Error("404"));
          });
        }
        throw new Error("404");
      }
      return makeSelection(citations[0]!);
    });

    const { rerenderWith, unmount } = renderSentCitations({
      citations,
      mainQuestion: "对比检查",
      sourceRevision: "rev-1",
      getResearchSelection,
      onLocateSelection,
    });

    const capsule = screen.getByRole("button", { name: "2 条引用" });
    fireEvent.mouseEnter(capsule.parentElement!);
    const dialog = await screen.findByRole("dialog", { name: "引用详情" });

    const missingItem = dialog.querySelector<HTMLElement>('[data-citation-item="1"]')!;
    await waitFor(() => expect(missingItem).toHaveTextContent("来源已删除或不可用"));
    expect(missingItem).not.toHaveAttribute("aria-disabled");
    expect(missingItem).toHaveTextContent("已删来源片段");
    expect(missingItem).toHaveTextContent("历史问题");

    // Updating sourceRevision keeps missing state without flickering back to clickable
    rerenderWith({ sourceRevision: "rev-2" });
    expect(dialog.querySelector<HTMLElement>('[data-citation-item="1"]')!).toHaveTextContent("来源已删除或不可用");
    deferredRefresh.reject?.();

    await user.click(missingItem);
    expect(onLocateSelection).not.toHaveBeenCalled();

    const okItem = dialog.querySelector<HTMLElement>('[data-citation-item="0"]')!;
    await user.click(okItem);
    await waitFor(() => expect(onLocateSelection).toHaveBeenCalledTimes(1));
    expect(onLocateSelection.mock.calls[0]?.[0]?.id).toBe("sel-ok");
    unmount();

    // Single citation whose source is deleted after mount: clicking capsule discovers missing and reveals popover
    const singleCitation = makeCitation({ selectionId: "sel-late-gone", text: "后来删除的原文" });
    let failNow = false;
    const singleGet = vi.fn<ApiClient["getResearchSelection"]>().mockImplementation(async () => {
      if (failNow) throw new Error("404");
      return makeSelection(singleCitation);
    });
    const singleLocate = vi.fn().mockReturnValue(true);

    renderSentCitations({
      citations: [singleCitation],
      mainQuestion: "单条失效检查",
      getResearchSelection: singleGet,
      onLocateSelection: singleLocate,
    });
    const singleCapsule = screen.getByRole("button", { name: "1 条引用" });
    await waitFor(() => expect(singleGet).toHaveBeenCalledTimes(1));

    failNow = true;
    await user.click(singleCapsule);
    const revealed = await screen.findByRole("dialog", { name: "引用详情" });
    expect(revealed).toHaveTextContent("来源已删除或不可用");
    expect(revealed).toHaveTextContent("后来删除的原文");
    expect(singleLocate).not.toHaveBeenCalled();

    // Clicking detail window when single source is missing must not locate
    await user.click(revealed.querySelector(".sent-citations__popover-scroll")!);
    expect(singleLocate).not.toHaveBeenCalled();

    // Second click on missing single capsule toggles it closed
    await user.click(singleCapsule);
    expect(screen.queryByRole("dialog", { name: "引用详情" })).not.toBeInTheDocument();
  });

  it("连续切换点击多条引用时，过期慢请求不会劫持后一次定位", async () => {
    const user = userEvent.setup();
    const citations = [
      makeCitation({ selectionId: "sel-slow", text: "慢响应片段" }),
      makeCitation({ selectionId: "sel-fast", text: "快响应片段" }),
    ];
    let resolveSlow!: (value: ResearchSelectionRecord) => void;
    let clickCount = 0;
    const getResearchSelection = vi.fn<ApiClient["getResearchSelection"]>().mockImplementation(async (_sid, id) => {
      if (id === "sel-slow") {
        clickCount += 1;
        // 1st call is initial mount availability check; 2nd call is explicit click
        if (clickCount === 2) {
          return new Promise<ResearchSelectionRecord>((resolve) => {
            resolveSlow = resolve;
          });
        }
        return makeSelection(citations[0]!);
      }
      return makeSelection(citations[1]!);
    });
    const onLocateSelection = vi.fn().mockReturnValue(true);

    renderSentCitations({ citations, mainQuestion: "并发测试", getResearchSelection, onLocateSelection });
    const capsule = screen.getByRole("button", { name: "2 条引用" });
    await waitFor(() => expect(getResearchSelection).toHaveBeenCalledTimes(2));

    await user.click(capsule);
    await user.click((await screen.findByRole("dialog", { name: "引用详情" })).querySelector('[data-citation-item="0"]')!);

    await user.click(capsule);
    await user.click((await screen.findByRole("dialog", { name: "引用详情" })).querySelector('[data-citation-item="1"]')!);

    await waitFor(() => expect(onLocateSelection).toHaveBeenCalledTimes(1));
    expect(onLocateSelection.mock.calls[0]?.[0]?.id).toBe("sel-fast");

    // Stale slow response resolves afterwards -> must be ignored
    await act(async () => {
      resolveSlow(makeSelection(citations[0]!));
    });
    expect(onLocateSelection).toHaveBeenCalledTimes(1);
  });

  it("详情窗内划词选中文本时点击不会误触发跳转", async () => {
    const user = userEvent.setup();
    const citation = makeCitation({ selectionId: "sel-copy", text: "可供划词复制的引用原文" });
    const onLocateSelection = vi.fn().mockReturnValue(true);

    renderSentCitations({ citations: [citation], mainQuestion: "复制测试", onLocateSelection });
    const capsule = screen.getByRole("button", { name: "1 条引用" });
    fireEvent.mouseEnter(capsule.parentElement!);

    const dialog = await screen.findByRole("dialog", { name: "引用详情" });
    const quoteNode = dialog.querySelector("blockquote")!.firstChild!;
    const range = document.createRange();
    range.setStart(quoteNode, 0);
    range.setEnd(quoteNode, 6);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);

    fireEvent.click(dialog.querySelector(".sent-citations__popover-scroll")!);
    expect(onLocateSelection).not.toHaveBeenCalled();

    selection.removeAllRanges();
    await user.click(dialog.querySelector(".sent-citations__popover-scroll")!);
    await waitFor(() => expect(onLocateSelection).toHaveBeenCalledTimes(1));
  });

  it("键盘焦点离开时收起未固定浮窗，按 Escape 关闭并将焦点还回胶囊", async () => {
    const user = userEvent.setup();
    const citations = [
      makeCitation({ selectionId: "sel-1", text: "片段一" }),
      makeCitation({ selectionId: "sel-2", text: "片段二" }),
    ];

    renderSentCitations({ citations, mainQuestion: "键盘测试" });
    const capsule = screen.getByRole("button", { name: "2 条引用" });
    const outsideBtn = screen.getByRole("button", { name: "外部按钮" });

    // Simulate focus-visible opening on capsule, then blur to outside closes
    const origMatches = capsule.matches.bind(capsule);
    vi.spyOn(capsule, "matches").mockImplementation((selector) =>
      selector === ":focus-visible" ? true : origMatches(selector),
    );
    fireEvent.focus(capsule);
    expect(await screen.findByRole("dialog", { name: "引用详情" })).toBeVisible();

    fireEvent.blur(capsule, { relatedTarget: outsideBtn });
    expect(screen.queryByRole("dialog", { name: "引用详情" })).not.toBeInTheDocument();

    // Keyboard activation pins & moves focus into dialog, Escape closes and returns focus to capsule
    capsule.focus();
    await user.keyboard("{Enter}");
    const dialog = await screen.findByRole("dialog", { name: "引用详情" });
    expect(dialog).toBeVisible();
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));

    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: "引用详情" })).not.toBeInTheDocument();
    expect(document.activeElement).toBe(capsule);
  });
});
