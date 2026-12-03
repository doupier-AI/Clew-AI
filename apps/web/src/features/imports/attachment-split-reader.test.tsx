import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  researchBodyVersionId,
  type ResearchContentView,
  type ResearchSelectionRecord,
  type ResearchSessionView,
} from "@clew/capture-contracts";
import type { ApiClient } from "../../api/client";
import { ApiRequestError } from "../../api/errors";
import { resetLocalReadCacheForTests } from "../../api/local-read-cache";
import { ServicesProvider, type AppServices } from "../../app/services";
import { makeMessage, makeSession, makeTask } from "../../test/fakes";
import { setWebsiteModeForTests } from "../auth/website-session";
import { saveComposerContext } from "../chat-composer/child-submission";
import { AttachmentSplitReader, type AttachmentSplitReaderProps } from "./AttachmentSplitReader";

const now = "2026-09-04T00:00:00.000Z";

function makeSnapshot(overrides: Partial<ResearchContentView> = {}): ResearchContentView {
  return {
    id: "snap-1",
    sessionId: "session-1",
    attachmentId: "att-1",
    title: "实验笔记.md",
    mimeType: "text/markdown",
    createdAt: now,
    blocks: [
      {
        id: "b-1",
        ordinal: 0,
        text: "# 第一章\n方法说明。",
        anchor: { kind: "markdown", startLine: 1, endLine: 2, blockType: "heading", heading: "第一章", exact: "# 第一章\n方法说明。" },
      },
      {
        id: "b-2",
        ordinal: 1,
        text: "跨段可引用正文内容。",
        anchor: { kind: "markdown", startLine: 4, endLine: 4, blockType: "paragraph", exact: "跨段可引用正文内容。" },
      },
      {
        id: "b-3",
        ordinal: 2,
        text: "第三段延续结论。",
        anchor: { kind: "text", startLine: 6, endLine: 6, exact: "第三段延续结论。" },
      },
    ],
    ...overrides,
  };
}

function renderSplitReader(
  apiOverrides: Partial<ApiClient>,
  props: Partial<AttachmentSplitReaderProps> = {},
  initialEntry = "/nodes/node-2?previewSnapshot=snap-1",
) {
  const services = { api: apiOverrides as ApiClient } as unknown as AppServices;
  return render(
    <ServicesProvider services={services}>
      <MemoryRouter initialEntries={[initialEntry]}>
        <AttachmentSplitReader
          sessionId="session-1"
          nodeId="node-2"
          snapshotId="snap-1"
          sizeBytes={4096}
          onClose={vi.fn()}
          {...props}
        />
      </MemoryRouter>
    </ServicesProvider>,
  );
}

afterEach(() => {
  saveComposerContext("node-2", { citations: [], citation: undefined });
  window.getSelection()?.removeAllRanges();
  resetLocalReadCacheForTests();
  setWebsiteModeForTests(false);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("AttachmentSplitReader", () => {
  it("渲染统一浅纸阅读卡片、本地规则目录与可划词正文，且不再暴露独立阅读页入口链接", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    const getResearchContent = vi.fn().mockResolvedValue(makeSnapshot());

    renderSplitReader({ getResearchContent }, { onClose });

    expect(await screen.findByText(/方法说明/)).toBeInTheDocument();
    const article = screen.getByRole("article", { name: "实验笔记.md 正文" });
    expect(article).toHaveClass("reading-sheet");
    expect(article.closest(".reading-unit-shell")).not.toBeNull();
    expect(article).toHaveAttribute("data-content-kind", "snapshot");
    expect(article).toHaveAttribute("data-content-snapshot-id", "snap-1");

    expect(screen.queryByRole("link", { name: "独立阅读页" })).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "章节导航" }));
    const nav = screen.getByTestId("reading-chapter-nav");
    expect(nav).toHaveAttribute("data-chapter-source", "rule");
    expect(nav).toHaveTextContent("第一章");

    await user.click(screen.getByRole("button", { name: "关闭附件预览" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("预留的 xlsx 表格预览禁止划词并标明 non-selectable", async () => {
    const getResearchContent = vi.fn().mockResolvedValue(
      makeSnapshot({
        title: "指标汇总.xlsx",
        mimeType: "text/plain",
        blocks: [{ id: "b-1", ordinal: 0, text: "| 指标 | 数值 |\n|---|---|\n| AUC | 0.92 |", anchor: { kind: "text", startLine: 1, endLine: 3, exact: "AUC" } }],
      }),
    );

    renderSplitReader({ getResearchContent });

    expect(await screen.findByText(/表格预览暂不支持划词引用/)).toBeInTheDocument();
    const article = screen.getByRole("article", { name: "指标汇总.xlsx 正文" });
    expect(article).toHaveClass("reading-sheet--non-selectable");
    expect(article).not.toHaveAttribute("data-content-kind");
  });

  it("附件读取返回 404 时显示诚实不可用提示", async () => {
    renderSplitReader({
      getResearchContent: vi.fn().mockRejectedValue(new ApiRequestError(404, "not_found", "missing")),
    });

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent("这份附件内容不存在或已被移除。");
    });
  });

  it("协议 1：支持 ?sel= 跨块精准定位高亮、平滑滚动，并在划过现有 mark 时保护选区不塌陷", async () => {
    const scrollIntoView = vi.fn();
    HTMLElement.prototype.scrollIntoView = scrollIntoView;
    const snap = makeSnapshot({
      blocks: [
        { id: "b-1", ordinal: 0, text: "第一段前半部分内容", anchor: { kind: "text", startLine: 1, endLine: 1, exact: "第一段前半部分内容" } },
        { id: "b-2", ordinal: 1, text: "第二段后半部分内容", anchor: { kind: "text", startLine: 3, endLine: 3, exact: "第二段后半部分内容" } },
      ],
    });
    const combined = "第一段前半部分内容\n\n第二段后半部分内容";
    const startOffset = combined.indexOf("前半部分内容");
    const endOffset = combined.indexOf("第二段后半") + "第二段后半".length;
    const selection: ResearchSelectionRecord = {
      id: "sel-cross",
      sessionId: "session-1",
      text: combined.slice(startOffset, endOffset),
      status: "active",
      createdAt: now,
      updatedAt: now,
      anchor: {
        kind: "snapshot",
        contentSnapshotId: "snap-1",
        blockId: "b-1",
        endBlockId: "b-2",
        startOffset,
        endOffset,
        exact: combined.slice(startOffset, endOffset),
        location: {
          contentId: "b-1",
          bodyVersionId: "snap-1",
          sourceRange: { startOffset, endOffset },
          exact: combined.slice(startOffset, endOffset),
        },
      },
    };
    const getResearchContent = vi.fn().mockResolvedValue(snap);
    const getResearchSelection = vi.fn().mockResolvedValue(selection);
    const services = { api: { getResearchContent, getResearchSelection } as unknown as ApiClient } as unknown as AppServices;

    const { rerender } = render(
      <ServicesProvider services={services}>
        <MemoryRouter initialEntries={["/nodes/node-2?previewSnapshot=snap-1&sel=sel-cross"]}>
          <AttachmentSplitReader
            sessionId="session-1"
            nodeId="node-2"
            snapshotId="snap-1"
            dismissRestoreSignal={0}
            onClose={vi.fn()}
          />
        </MemoryRouter>
      </ServicesProvider>,
    );

    await waitFor(() => {
      const marks = document.querySelectorAll("mark[data-selection-mark]");
      expect(marks).toHaveLength(2);
      expect(marks[0]).toHaveTextContent("前半部分内容");
      expect(marks[1]).toHaveTextContent("第二段后半");
    });
    expect(getResearchSelection).toHaveBeenCalledWith("session-1", "sel-cross");
    expect(scrollIntoView).toHaveBeenCalledWith({ behavior: "smooth", block: "center" });

    // Range intersecting existing mark must NOT dismiss highlight (prevents collapsing selection mid-drag)
    const firstMark = document.querySelector("mark[data-selection-mark]")!;
    const intersectingRange = document.createRange();
    intersectingRange.selectNodeContents(firstMark);
    const domSel = window.getSelection()!;
    domSel.removeAllRanges();
    domSel.addRange(intersectingRange);

    rerender(
      <ServicesProvider services={services}>
        <MemoryRouter initialEntries={["/nodes/node-2?previewSnapshot=snap-1&sel=sel-cross"]}>
          <AttachmentSplitReader
            sessionId="session-1"
            nodeId="node-2"
            snapshotId="snap-1"
            dismissRestoreSignal={1}
            onClose={vi.fn()}
          />
        </MemoryRouter>
      </ServicesProvider>,
    );
    expect(document.querySelectorAll("mark[data-selection-mark]")).toHaveLength(2);

    // Non-intersecting selection dismisses restore highlight cleanly
    domSel.removeAllRanges();
    rerender(
      <ServicesProvider services={services}>
        <MemoryRouter initialEntries={["/nodes/node-2?previewSnapshot=snap-1&sel=sel-cross"]}>
          <AttachmentSplitReader
            sessionId="session-1"
            nodeId="node-2"
            snapshotId="snap-1"
            dismissRestoreSignal={2}
            onClose={vi.fn()}
          />
        </MemoryRouter>
      </ServicesProvider>,
    );
    await waitFor(() => expect(document.querySelectorAll("mark[data-selection-mark]")).toHaveLength(0));
  });

  it("协议 1 降级：选区锚点无法定位时呈现 SelectionRestoreFallback 降级卡片", async () => {
    const selection: ResearchSelectionRecord = {
      id: "sel-missing",
      sessionId: "session-1",
      text: "已不存在的旧原文片段",
      status: "active",
      createdAt: now,
      updatedAt: now,
      anchor: {
        kind: "snapshot",
        contentSnapshotId: "snap-1",
        blockId: "b-deleted",
        startOffset: 0,
        endOffset: 9,
        exact: "已不存在的旧原文片段",
      },
    };
    renderSplitReader(
      {
        getResearchContent: vi.fn().mockResolvedValue(makeSnapshot()),
        getResearchSelection: vi.fn().mockResolvedValue(selection),
      },
      {},
      "/nodes/node-2?previewSnapshot=snap-1&sel=sel-missing",
    );

    expect(await screen.findByText("已不存在的旧原文片段")).toBeInTheDocument();
    expect(screen.getByTestId("selection-restore-fallback")).toHaveTextContent("原选区位置未能精确恢复，原文已保留");
  });

  it("协议 2：支持 ?searchBlock=&searchStart=&searchEnd=&searchVersion= 跨对话搜索命中高亮与版本校验", async () => {
    const scrollIntoView = vi.fn();
    HTMLElement.prototype.scrollIntoView = scrollIntoView;
    const snap = makeSnapshot();

    const { unmount } = renderSplitReader(
      { getResearchContent: vi.fn().mockResolvedValue(snap) },
      {},
      "/nodes/node-2?previewSnapshot=snap-1&searchBlock=b-2&searchStart=2&searchEnd=7&searchVersion=snap-1",
    );

    const mark = await screen.findByText("可引用正文", { selector: "mark[data-selection-mark]" });
    expect(mark).toBeInTheDocument();
    expect(scrollIntoView).toHaveBeenCalledWith({ behavior: "smooth", block: "center" });
    unmount();

    // Version mismatch must not highlight wrong text and must display honest status notice
    renderSplitReader(
      { getResearchContent: vi.fn().mockResolvedValue(snap) },
      {},
      "/nodes/node-2?previewSnapshot=snap-1&searchBlock=b-2&searchStart=2&searchEnd=7&searchVersion=snap-old",
    );
    expect(await screen.findByRole("status")).toHaveTextContent("正文版本已更新，无法定位到搜索时的原文位置。");
    expect(document.querySelector("mark[data-selection-mark]")).toBeNull();
  });

  it("协议 3：支持 ?materialTask=&materialAttempt=&materialCitation= 本地材料侧边引用复检高亮与失效提示", async () => {
    const snap = makeSnapshot();
    const reportBody = "研究结论引用了本地材料中的方法说明。";
    const assistantMsg = makeMessage({ id: "msg-out", role: "assistant", status: "completed", content: reportBody });
    const bodyVersionId = researchBodyVersionId(assistantMsg.id, assistantMsg.content);
    const validTask = makeTask({
      id: "task-mat",
      generationAttempt: 2,
      outputMessageId: assistantMsg.id,
      status: "completed",
      materialResearch: {
        generationAttempt: 2,
        status: "completed",
        materialIds: ["att-1"],
        citations: [
          {
            id: "cit-1",
            taskId: "task-mat",
            generationAttempt: 2,
            messageId: assistantMsg.id,
            bodyVersionId,
            startOffset: 0,
            endOffset: 4,
            contentSnapshotId: "snap-1",
            materialTitle: "实验笔记.md",
            chunkId: "chunk-1",
            blockId: "b-2",
            blockOrdinal: 1,
            sourceStartOffset: 0,
            sourceEndOffset: 5,
            sourceAnchor: { kind: "markdown", startLine: 4, endLine: 4, blockType: "paragraph" },
          },
        ],
      },
    } as never);
    const sessionView: ResearchSessionView = {
      session: makeSession({ id: "session-1", title: "会话" }),
      messages: [assistantMsg],
      tasks: [validTask],
      attachments: [],
      importTasks: [],
      branches: [],
    };

    const { unmount } = renderSplitReader(
      {
        getResearchContent: vi.fn().mockResolvedValue(snap),
        getResearchSessionView: vi.fn().mockResolvedValue(sessionView),
      },
      {},
      "/nodes/node-2?previewSnapshot=snap-1&materialTask=task-mat&materialAttempt=2&materialCitation=cit-1",
    );

    expect(await screen.findByText("跨段可引用", { selector: "mark[data-selection-mark]" })).toBeInTheDocument();
    unmount();

    // Tampered attempt fails strict verification honestly
    renderSplitReader(
      {
        getResearchContent: vi.fn().mockResolvedValue(snap),
        getResearchSessionView: vi.fn().mockResolvedValue(sessionView),
      },
      {},
      "/nodes/node-2?previewSnapshot=snap-1&materialTask=task-mat&materialAttempt=9&materialCitation=cit-1",
    );
    expect(await screen.findByRole("status")).toHaveTextContent("引用已失效，无法定位当前材料中的原文。");
    expect(document.querySelector("mark[data-selection-mark]")).toBeNull();
  });

  it("协议 4：渲染 FloatingCitationPins 水滴编号钉并支持独立划词标记（MarkNoteEditor）", async () => {
    const user = userEvent.setup();
    const originalGetClientRects = Range.prototype.getClientRects;
    const originalGetBoundingClientRect = Range.prototype.getBoundingClientRect;
    Range.prototype.getClientRects = (() => [
      { top: 12, left: 20, width: 48, height: 18, right: 68, bottom: 30, x: 20, y: 12, toJSON: () => ({}) } as DOMRect,
    ]) as unknown as typeof Range.prototype.getClientRects;
    Range.prototype.getBoundingClientRect = (() =>
      ({ top: 12, left: 20, width: 48, height: 18, right: 68, bottom: 30, x: 20, y: 12, toJSON: () => ({}) }) as DOMRect) as typeof Range.prototype.getBoundingClientRect;

    try {
      saveComposerContext("node-2", {
        citations: [
          {
            id: "cite-snap-1",
            text: "跨段可引用正文内容。",
            sourceTitle: "实验笔记.md",
            sourceNodeId: "node-2",
            question: "确认水滴钉",
            status: "ready",
            selectionId: "sel-pin",
            anchor: {
              kind: "snapshot",
              contentSnapshotId: "snap-1",
              blockId: "b-2",
              startOffset: 0,
              endOffset: 10,
              exact: "跨段可引用正文内容。",
            },
          },
        ],
      });

      const onOpenCitationEditor = vi.fn();
      const createResearchSelection = vi.fn().mockResolvedValue({
        selection: {
          id: "sel-mark",
          sessionId: "session-1",
          text: "第三段延续结论。",
          status: "active",
          createdAt: now,
          updatedAt: now,
          anchor: { kind: "snapshot", contentSnapshotId: "snap-1", blockId: "b-3", startOffset: 0, endOffset: 8, exact: "第三段延续结论。" },
        },
      });
      const createResearchLaterItem = vi.fn().mockResolvedValue({
        item: { id: "later-1", sessionId: "session-1", selectionId: "sel-mark", summary: "第三段延续结论。", priority: 3, status: "pending", note: "", createdAt: now, updatedAt: now },
        selection: { id: "sel-mark", sessionId: "session-1", text: "第三段延续结论。", status: "active", createdAt: now, updatedAt: now, anchor: { kind: "snapshot", contentSnapshotId: "snap-1", blockId: "b-3", startOffset: 0, endOffset: 8, exact: "第三段延续结论。" } },
        sourceTitle: "实验笔记.md",
      });
      const updateResearchLaterItem = vi.fn().mockResolvedValue({});

      renderSplitReader(
        {
          getResearchContent: vi.fn().mockResolvedValue(makeSnapshot()),
          createResearchSelection,
          createResearchLaterItem,
          updateResearchLaterItem,
        },
        { onOpenCitationEditor, enableSelectionActions: true },
      );

      const pin = await screen.findByRole("button", { name: "编辑引用 1 的问题" });
      await user.click(pin);
      expect(onOpenCitationEditor).toHaveBeenCalledWith("cite-snap-1", expect.any(Object));

      // Trigger selection inside block b-3 -> click "标记" -> MarkNoteEditor opens & saves note
      const b3Text = screen.getByText("第三段延续结论。").firstChild as Text;
      const range = document.createRange();
      range.setStart(b3Text, 0);
      range.setEnd(b3Text, b3Text.data.length);
      const sel = window.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(range);
      fireEvent.mouseUp(document);

      const markBtn = await screen.findByTestId("floating-capsule-mark");
      await user.click(markBtn);
      const noteInput = await screen.findByTestId("mark-note-input");
      await user.type(noteInput, "记录一条侧栏笔记");
      await user.click(screen.getByRole("button", { name: "保存" }));

      await waitFor(() => {
        expect(updateResearchLaterItem).toHaveBeenCalledWith("later-1", { note: "记录一条侧栏笔记" });
      });
    } finally {
      if (originalGetClientRects) Range.prototype.getClientRects = originalGetClientRects;
      else Reflect.deleteProperty(Range.prototype, "getClientRects");
      if (originalGetBoundingClientRect) Range.prototype.getBoundingClientRect = originalGetBoundingClientRect;
      else Reflect.deleteProperty(Range.prototype, "getBoundingClientRect");
    }
  });

  it("协议 5：展示旧快照版本比对提示条（正文已更新）", async () => {
    renderSplitReader(
      { getResearchContent: vi.fn().mockResolvedValue(makeSnapshot({ id: "snap-old" })) },
      { snapshotId: "snap-old", documentCurrentSnapshotId: "snap-new" },
    );

    expect(await screen.findByRole("status")).toHaveTextContent(
      "正文已更新；这里显示的是创建该引用、解释或节点时保存的原文片段与位置，不会猜测它在新正文中的对应位置。",
    );
  });

  it("二次打开同一 (sessionId, snapshotId) 命中本地只读热缓存且零网络请求，不同会话仍保持隔离（G6）", async () => {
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
          const enqueue = (fn: () => void) => {
            tx._pending = (tx._pending as number) + 1;
            queueMicrotask(() => {
              fn();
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
              enqueue(() => {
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

    const onLoadedTitle1 = vi.fn();
    const getResearchContent1 = vi.fn().mockResolvedValue(makeSnapshot({ id: "snap-1", sessionId: "session-1", title: "实验笔记.md" }));
    const first = renderSplitReader({ getResearchContent: getResearchContent1 }, { onLoadedTitle: onLoadedTitle1 });
    expect(await screen.findByText(/跨段可引用正文内容/)).toBeInTheDocument();
    expect(getResearchContent1).toHaveBeenCalledTimes(1);
    expect(onLoadedTitle1).toHaveBeenCalledWith("snap-1", "实验笔记.md", "att-1");
    await waitFor(() => expect(records.size).toBe(1));
    first.unmount();

    // Second open of same (sessionId, snapshotId) serves straight from IDB with 0 network fetches
    const onLoadedTitle2 = vi.fn();
    const getResearchContent2 = vi.fn().mockRejectedValue(new Error("should not fetch from network"));
    const second = renderSplitReader({ getResearchContent: getResearchContent2 }, { onLoadedTitle: onLoadedTitle2 });
    expect(await screen.findByText(/跨段可引用正文内容/)).toBeInTheDocument();
    expect(getResearchContent2).not.toHaveBeenCalled();
    expect(onLoadedTitle2).toHaveBeenCalledWith("snap-1", "实验笔记.md", "att-1");
    second.unmount();

    // Different sessionId with same snapshotId must NOT cross-hit cache
    const getResearchContent3 = vi.fn().mockResolvedValue(
      makeSnapshot({
        id: "snap-1",
        sessionId: "session-other",
        title: "另一个会话材料.md",
        blocks: [{ id: "b-other", ordinal: 0, text: "独立会话正文。", anchor: { kind: "text", startLine: 1, endLine: 1, exact: "独立会话正文。" } }],
      }),
    );
    renderSplitReader(
      { getResearchContent: getResearchContent3 },
      { sessionId: "session-other", snapshotId: "snap-1" },
    );
    expect(await screen.findByText(/独立会话正文/)).toBeInTheDocument();
    expect(getResearchContent3).toHaveBeenCalledTimes(1);
    expect(getResearchContent3).toHaveBeenCalledWith("session-other", "snap-1");
  });
});
