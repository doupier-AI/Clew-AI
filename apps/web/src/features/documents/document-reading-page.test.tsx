import { act, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AiConfigurationView,
  ResearchDocumentExplanationRecord,
  ResearchDocumentTranslationTaskRecord,
  ResearchDocumentView,
  ResearchSelectionInput,
  ResearchSelectionRecord,
  ResearchSessionNodeTreeItem,
} from "@clew/capture-contracts";
import type { ApiClient } from "../../api/client";
import { NetworkError } from "../../api/errors";
import type { DocumentExplanationEventStreamOptions } from "../../api/term-preview-events";
import { ServicesProvider, type AppServices } from "../../app/services";
import { makeAttachment, makeImportTask, makeMessage, makeNode, makeNodeView, makeSession } from "../../test/fakes";
import { loadComposerContext, saveComposerContext } from "../chat-composer/child-submission";
import { getSavedNodeScrollTop, saveNodeScrollTop } from "../research-session/node-view-cache";
import { ResearchSessionWorkspace } from "../research-session/ResearchSessionWorkspace";
import { useDocumentSession } from "./useDocumentSession";

Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { value: vi.fn(), writable: true });

let compactViewport = false;

function installMatchMedia() {
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: query === "(max-width: 1159px)" ? compactViewport : query === "(min-width: 961px)" ? !compactViewport : false,
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })) as unknown as typeof window.matchMedia;
}

beforeEach(() => {
  compactViewport = false;
  installMatchMedia();
});

afterEach(() => {
  Reflect.deleteProperty(window, "matchMedia");
  localStorage.clear();
});

const createdAt = "2026-11-24T00:00:00.000Z";

function aiConfig(): AiConfigurationView {
  return {
    consent: true,
    configured: true,
    mode: "real",
    provider: "openai",
    model: "gpt-5",
    providerProfileId: "profile-1",
    routes: {
      chat: {
        provider: "openai",
        model: "gpt-5",
        providerProfileId: "profile-1",
        thinkingSupported: false,
        webSearch: { available: true, route: "provider_native", fallbackAvailable: true },
      },
      auxiliary: {
        provider: "openai",
        model: "gpt-5",
        providerProfileId: "profile-1",
        configurationSource: "default_connection",
        thinkingSupported: false,
        webSearch: { available: true, route: "provider_native", fallbackAvailable: true },
      },
    },
  };
}

function view(): ResearchDocumentView {
  const currentContent = {
    id: "snapshot-original",
    sessionId: "session-1",
    attachmentId: "attachment-1",
    mimeType: "text/plain" as const,
    title: "paper.txt",
    createdAt,
    blocks: [
      {
        id: "block-1",
        ordinal: 0,
        text: "# 第一章 引言\nOriginal 12 kg",
        anchor: {
          kind: "markdown" as const,
          startLine: 1,
          endLine: 2,
          blockType: "heading" as const,
          heading: "第一章 引言",
          exact: "# 第一章 引言\nOriginal 12 kg",
        },
      },
    ],
  };
  return {
    document: {
      id: "document-1",
      sessionId: "session-1",
      rootNodeId: "session-1",
      attachmentId: "attachment-1",
      importTaskId: "import-1",
      originalSnapshotId: currentContent.id,
      currentSnapshotId: currentContent.id,
      translationMode: "zh-CN",
      translationGeneration: 1,
      status: "ready",
      createdAt,
      updatedAt: createdAt,
    },
    currentContent,
    originalContent: currentContent,
    translationTask: {
      id: "translation-1",
      documentId: "document-1",
      sessionId: "session-1",
      sourceSnapshotId: currentContent.id,
      generation: 1,
      status: "running",
      retryable: false,
      model: {
        purpose: "chat",
        provider: "test",
        model: "model",
        apiMode: "openai_chat_completions",
        configurationSource: "purpose_route",
        configurationVersion: 1,
      },
      completedBlockIds: [],
      translatedBlocks: [],
      glossary: [],
      progress: { completedBlocks: 0, totalBlocks: 1 },
      createdAt,
      updatedAt: createdAt,
    },
    markerTask: {
      id: "marker-1",
      documentId: "document-1",
      sessionId: "session-1",
      nodeId: "session-1",
      snapshotId: currentContent.id,
      status: "failed",
      retryable: true,
      markers: [],
      error: { code: "provider_error", message: "识别失败" },
      createdAt,
      updatedAt: createdAt,
    },
  };
}

function makeDocApi(overrides: Partial<ApiClient> = {}): ApiClient {
  const defaultSession = makeSession({ id: "session-1", title: "paper.txt", documentId: "document-1" });
  const defaultRoot = makeNode({ id: "session-1", sessionId: "session-1", displayName: "paper.txt" });
  return {
    getAiConfiguration: vi.fn(async () => aiConfig()),
    getResearchNodeView: vi.fn(async (nodeId: string) =>
      makeNodeView({
        node: nodeId === "session-1" ? defaultRoot : makeNode({ id: nodeId, sessionId: "session-1", parentNodeId: "session-1", displayName: `节点 ${nodeId}` }),
        session: defaultSession,
        messages: [],
        tasks: [],
      }),
    ),
    getResearchSessionNodeTree: vi.fn(async (): Promise<ResearchSessionNodeTreeItem[]> => [
      { node: defaultRoot, label: "paper.txt" },
    ]),
    listMemoryKnowledge: vi.fn(async () => []),
    getNodeMemoryOrigin: vi.fn(async () => null),
    ...overrides,
  } as unknown as ApiClient;
}

function renderWorkspace(
  api: ApiClient,
  initialEntry = "/nodes/session-1/documents/document-1",
  options?: { settingsOpen?: boolean; extraRoutes?: ReactNode },
) {
  const services = {
    api,
    connectImportEvents: vi.fn(() => ({ close: vi.fn(), syncNow: vi.fn(), mode: "closed" as const, lastEventId: 0 })),
  } as unknown as AppServices;
  return render(
    <ServicesProvider services={services}>
      <MemoryRouter initialEntries={[initialEntry]}>
        <Routes>
          <Route element={<ResearchSessionWorkspace settingsOpen={options?.settingsOpen} />}>
            <Route path="/nodes/:nodeId/documents/:documentId" element={null} />
            <Route path="/nodes/:nodeId" element={null} />
          </Route>
          {options?.extraRoutes}
        </Routes>
      </MemoryRouter>
    </ServicesProvider>,
  );
}

describe("文档阅读工作区（统一双栏会话壳层）", () => {
  it("旧任务的新方式续译明确提交原任务身份，并复用网络失败后的幂等键", async () => {
    const current = view();
    current.canContinueTranslationWithLatestMethod = true;
    Object.assign(current.translationTask!, { status: "failed", retryable: true });
    const startDocumentTranslation = vi
      .fn()
      .mockRejectedValueOnce(new Error("网络中断"))
      .mockResolvedValue(current.translationTask);
    const retryDocumentTranslation = vi.fn();
    const api = makeDocApi({
      getDocumentSession: vi.fn(async () => current),
      startDocumentTranslation,
      retryDocumentTranslation,
    });
    renderWorkspace(api);
    await userEvent.click(await screen.findByRole("button", { name: "使用新方式继续翻译" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "使用新方式继续翻译" })).toBeEnabled());
    await userEvent.click(screen.getByRole("button", { name: "使用新方式继续翻译" }));
    expect(startDocumentTranslation).toHaveBeenCalledTimes(2);
    expect(startDocumentTranslation.mock.calls[0]).toEqual(startDocumentTranslation.mock.calls[1]);
    expect(startDocumentTranslation.mock.calls[0][1]).toEqual({
      continueFromTaskId: "translation-1",
      idempotencyKey: expect.any(String),
    });
    expect(retryDocumentTranslation).not.toHaveBeenCalled();
  });

  it("length_limit 失败后允许使用当前/新选模型继续翻译而不隐藏入口", async () => {
    const current = view();
    current.canContinueTranslationWithLatestMethod = true;
    Object.assign(current.translationTask!, {
      protocol: "batch-v4",
      promptVersion: "v4.3",
      status: "failed",
      retryable: true,
      error: {
        code: "length_limit",
        message: "当前模型未能一次输出完整译文，可切换输出更长的模型后继续翻译，或重试未完成部分。",
      },
    });
    const startDocumentTranslation = vi.fn(async () => ({ ...current.translationTask!, status: "queued" as const }));
    const retryDocumentTranslation = vi.fn();
    const api = makeDocApi({
      getDocumentSession: vi.fn(async () => current),
      startDocumentTranslation,
      retryDocumentTranslation,
    });
    renderWorkspace(api);

    expect(await screen.findByText(/使用当前翻译模型继续翻译会保留已确认内容，只处理剩余内容。/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "使用当前模型继续翻译" }));
    await waitFor(() => expect(startDocumentTranslation).toHaveBeenCalledWith("document-1", {
      continueFromTaskId: "translation-1",
      idempotencyKey: expect.any(String),
    }));
    expect(retryDocumentTranslation).not.toHaveBeenCalled();
  });

  it("展示批次与内容两种进度，失败后继续同一任务且不会发起整篇重译", async () => {
    const current = view();
    Object.assign(current.translationTask!, {
      protocol: "batch-v4",
      status: "failed",
      retryable: true,
      batches: [
        { id: "batch-1", blockIds: ["done"], contextBlockIds: [] },
        { id: "batch-2", blockIds: ["pending"], contextBlockIds: [] },
      ],
      completedBlockIds: ["done"],
      progress: { completedBlocks: 1, totalBlocks: 2 },
      error: { code: "validation_failed", message: "数字变化，合格译文已保存。" },
    });
    const retryDocumentTranslation = vi.fn(async () => ({ ...current.translationTask!, status: "queued" as const }));
    const startDocumentTranslation = vi.fn();
    const api = makeDocApi({
      getDocumentSession: vi.fn(async () => current),
      retryDocumentTranslation,
      startDocumentTranslation,
    });
    renderWorkspace(api);
    expect(await screen.findByText(/按小节批量翻译：已完成 1\/2 批/)).toBeInTheDocument();
    expect(screen.getByText(/内容进度：1\/2/)).toBeInTheDocument();
    expect(screen.getByText(/数字变化/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "继续未完成翻译" }));
    await waitFor(() => expect(retryDocumentTranslation).toHaveBeenCalledWith("translation-1"));
    expect(startDocumentTranslation).not.toHaveBeenCalled();
  });

  it("桌面端默认双栏、外左章节导航、中线拖拽、双向三态折叠与单栏拉宽、整卡拖放与弱标记重试", async () => {
    const user = userEvent.setup();
    const current = view();
    const getDocumentSession = vi.fn(async () => current);
    const retryDocumentMarkers = vi.fn(async () => ({ ...current.markerTask!, status: "queued" as const, retryable: false }));
    const createResearchImport = vi.fn(async () => ({
      attachment: makeAttachment({ id: "att-drop", sessionId: "session-1", fileName: "extra.txt", status: "ready", importTaskId: "imp-drop" }),
      task: makeImportTask({ id: "imp-drop", sessionId: "session-1", attachmentId: "att-drop", status: "queued" }),
    }));
    const api = makeDocApi({ getDocumentSession, retryDocumentMarkers, createResearchImport });
    renderWorkspace(api);

    expect(await screen.findByText(/Original 12 kg/)).toBeInTheDocument();
    expect(screen.getByText(/完成前继续显示当前正文/)).toBeInTheDocument();
    expect(screen.getByText(/逐块翻译（旧任务）/)).toBeInTheDocument();

    // Default desktop dual-column layout: left reading pane (no data-live-card="active"), center divider, right active card
    const workspaceRoot = document.querySelector(".folder-deck-viewport")!;
    expect(workspaceRoot).toHaveAttribute("data-doc-layout", "split");
    const leftPane = screen.getByTestId("doc-reading-pane");
    expect(leftPane.closest('[data-live-card="active"]')).toBeNull();
    const chatColumn = screen.getByTestId("doc-chat-column");
    expect(chatColumn.querySelector('[data-live-card="active"]')).not.toBeNull();
    expect(screen.getByText("围绕当前文档提问")).toBeInTheDocument();

    // Outer-left chapter nav lives inside `.doc-reading-column > .deck-turn-rail` (outside `.doc-reading-pane`)
    const docColumnRail = document.querySelector(".doc-reading-column > .deck-turn-rail")!;
    const chapterBtn = screen.getByRole("button", { name: "章节导航" });
    expect(docColumnRail).toContainElement(chapterBtn);
    expect(leftPane).not.toContainElement(chapterBtn);

    // Center hairline divider supports keyboard adjustment & double-click reset to 50%
    const divider = screen.getByTestId("doc-split-divider");
    expect(divider).toHaveAttribute("role", "separator");
    expect(divider).toHaveAttribute("aria-valuenow", "50");
    fireEvent.keyDown(divider, { key: "ArrowRight" });
    expect(divider).toHaveAttribute("aria-valuenow", "54");
    fireEvent.doubleClick(divider);
    expect(divider).toHaveAttribute("aria-valuenow", "50");

    // In split mode, MiniTree sits on split-stage right edge (outside `.doc-chat-column`)
    const splitStage = document.querySelector(".deck-split-stage")!;
    expect(splitStage).toContainElement(screen.getByLabelText("当前会话节点树"));
    expect(chatColumn).not.toContainElement(screen.getByLabelText("当前会话节点树"));

    // Fold right Q&A -> `doc-only` solo reading mode with bilateral resize handles
    await user.click(screen.getByRole("button", { name: "收起问答栏" }));
    expect(workspaceRoot).toHaveAttribute("data-doc-layout", "doc-only");
    expect(screen.queryByTestId("doc-split-divider")).not.toBeInTheDocument();
    const docResizeHandles = screen.getAllByRole("separator");
    const docRightHandle = docResizeHandles.find((el) => el.getAttribute("data-resize-side") === "right")!;
    expect(docRightHandle).toHaveAttribute("aria-valuenow", "820");
    fireEvent.keyDown(docRightHandle, { key: "ArrowRight" });
    expect(docRightHandle).toHaveAttribute("aria-valuenow", "860");
    fireEvent.keyDown(docRightHandle, { key: "Home" });
    expect(docRightHandle).toHaveAttribute("aria-valuenow", "820");

    // Clicking MiniTree in `doc-only` auto-expands right Q&A pane (D2 explicit cross-pane action)
    await user.click(within(screen.getByLabelText("当前会话节点树")).getByRole("button", { name: /paper\.txt/ }));
    expect(workspaceRoot).toHaveAttribute("data-doc-layout", "split");

    // Fold left document -> `chat-only` focused chat mode with bilateral resize handles
    await user.click(screen.getByRole("button", { name: "收起文档栏" }));
    expect(workspaceRoot).toHaveAttribute("data-doc-layout", "chat-only");
    expect(screen.queryByTestId("doc-split-divider")).not.toBeInTheDocument();
    expect(screen.getAllByRole("separator").some((el) => el.getAttribute("data-resize-side") === "left")).toBe(true);

    // Expand left document back to `split`
    await user.click(screen.getByRole("button", { name: "展开文档栏" }));
    expect(workspaceRoot).toHaveAttribute("data-doc-layout", "split");

    // Whole-card file drag-and-drop on left pane forwards files to upload handler
    const file = new File(["hello"], "extra.txt", { type: "text/plain" });
    const surface = leftPane.querySelector(".doc-reading-pane__surface")!;
    fireEvent.dragEnter(surface, { dataTransfer: { types: ["Files"], files: [file] } });
    expect(screen.getByText("松开鼠标，加入本轮附件卡")).toBeInTheDocument();
    fireEvent.drop(surface, { dataTransfer: { types: ["Files"], files: [file] } });
    await waitFor(() => expect(createResearchImport).toHaveBeenCalledTimes(1));

    // Outer-left chapter nav opens deterministic rule outline & marker retry works
    await user.click(chapterBtn);
    expect(screen.getByTestId("reading-chapter-nav")).toHaveAttribute("data-chapter-source", "rule");
    await user.click(screen.getByRole("button", { name: "重新识别" }));
    await waitFor(() => expect(retryDocumentMarkers).toHaveBeenCalledWith("document-1"));
  });

  it("同文档根与子节点无卸载切换保留左栏 DOM 引用与折叠记忆，在子节点划词引用左文档归属根会话且草稿入子节点（G4/G6）", async () => {
    const user = userEvent.setup();
    const doc1 = view();
    doc1.translationTask!.status = "completed";
    doc1.currentContent = {
      id: "snapshot-original",
      sessionId: "session-1",
      attachmentId: "attachment-1",
      mimeType: "text/plain",
      title: "paper.txt",
      createdAt,
      blocks: [{ id: "block-1", ordinal: 0, text: "上下文注意力机制原理说明。", anchor: { kind: "text", startLine: 1, endLine: 1, exact: "上下文注意力机制原理说明。" } }],
    };
    doc1.originalContent = doc1.currentContent;

    const rootNode = makeNode({ id: "session-1", sessionId: "session-1", displayName: "paper.txt" });
    const childNode = makeNode({ id: "child-1", sessionId: "session-1", parentNodeId: "session-1", displayName: "注意力拆解" });
    const session1 = makeSession({ id: "session-1", title: "paper.txt", documentId: "document-1" });

    const createResearchSelection = vi.fn(async (_sessionId: string, _input: ResearchSelectionInput, _key: string) => ({
      selection: {
        id: "sel-from-child",
        sessionId: "session-1",
        nodeId: "session-1",
        text: "注意力机制",
        status: "active" as const,
        createdAt,
        updatedAt: createdAt,
        anchor: { kind: "snapshot" as const, contentSnapshotId: "snapshot-original", blockId: "block-1", startOffset: 3, endOffset: 8, exact: "注意力机制" },
      },
    }));

    const api = makeDocApi({
      getDocumentSession: vi.fn(async () => doc1),
      getResearchNodeView: vi.fn(async (nodeId: string) =>
        makeNodeView({
          node: nodeId === "child-1" ? childNode : rootNode,
          session: session1,
          childNodes: nodeId === "session-1" ? [childNode] : [],
          messages: [],
          tasks: [],
        }),
      ),
      getResearchSessionNodeTree: vi.fn(async () => [
        { node: rootNode, label: "paper.txt" },
        { node: childNode, label: "注意力拆解" },
      ]),
      createResearchSelection,
    });

    let currentPath = "";
    function PathProbe() {
      currentPath = useLocation().pathname;
      return null;
    }

    render(
      <ServicesProvider services={{ api } as AppServices}>
        <MemoryRouter initialEntries={["/nodes/session-1/documents/document-1"]}>
          <PathProbe />
          <Routes>
            <Route element={<ResearchSessionWorkspace />}>
              <Route path="/nodes/:nodeId/documents/:documentId" element={null} />
              <Route path="/nodes/:nodeId" element={null} />
            </Route>
          </Routes>
        </MemoryRouter>
      </ServicesProvider>,
    );

    const leftPaneBefore = await screen.findByTestId("doc-reading-pane");
    expect(await screen.findByText("上下文注意力机制原理说明。")).toBeInTheDocument();

    // Manually fold left doc -> chat-only, then hop to child node: manual fold state MUST be preserved!
    await user.click(screen.getByRole("button", { name: "收起文档栏" }));
    const workspaceRoot = document.querySelector(".folder-deck-viewport")!;
    expect(workspaceRoot).toHaveAttribute("data-doc-layout", "chat-only");

    const miniTree = screen.getByLabelText("当前会话节点树");
    await user.click(within(miniTree).getByRole("button", { name: /注意力拆解/ }));
    await waitFor(() => expect(currentPath).toBe("/nodes/child-1"));
    expect(workspaceRoot).toHaveAttribute("data-doc-layout", "chat-only");

    // Expand left doc -> verify the EXACT SAME DOM element stayed mounted throughout!
    await user.click(screen.getByRole("button", { name: "展开文档栏" }));
    expect(workspaceRoot).toHaveAttribute("data-doc-layout", "split");
    expect(screen.getByTestId("doc-reading-pane")).toBe(leftPaneBefore);

    // Select text in left main document while active node is child-1, then click 引用
    const originalGetClientRects = Range.prototype.getClientRects;
    Range.prototype.getClientRects = (() => [
      { top: 100, left: 40, width: 100, height: 20, right: 140, bottom: 120, x: 40, y: 100, toJSON: () => ({}) } as DOMRect,
    ]) as unknown as typeof Range.prototype.getClientRects;
    try {
      const article = leftPaneBefore.querySelector('article[data-content-kind="snapshot"]')!;
      const blockText = article.querySelector("[data-block-text]")!;
      const textNode = blockText.firstChild!;
      const range = document.createRange();
      range.setStart(textNode, 3);
      range.setEnd(textNode, 8);
      range.getBoundingClientRect = () => ({ top: 100, bottom: 120, left: 40, right: 140, width: 100, height: 20, x: 40, y: 100, toJSON: () => ({}) } as DOMRect);
      const domSelection = window.getSelection()!;
      domSelection.removeAllRanges();
      domSelection.addRange(range);
      fireEvent(document, new Event("selectionchange"));
      fireEvent.mouseUp(article);

      const citeBtn = await within(await screen.findByRole("toolbar", { name: "选区操作" })).findByRole("button", { name: "引用" });
      await user.click(citeBtn);

      await waitFor(() => expect(createResearchSelection).toHaveBeenCalledTimes(1));
      // G4: snapshot selection MUST belong to rootNodeId ("session-1"), NOT child-1!
      expect(createResearchSelection.mock.calls[0]![1]).toMatchObject({
        nodeId: "session-1",
        anchor: { kind: "snapshot", contentSnapshotId: "snapshot-original", exact: "注意力机制" },
      });
      // While citation card lands in active child node's composer draft (`draftScope: "child-1"`).
      await waitFor(() => expect(loadComposerContext("child-1").citations?.[0]?.selectionId).toBe("sel-from-child"));
      expect(loadComposerContext("session-1").citations).toBeUndefined();
      expect(screen.getByRole("group", { name: "引用卡片" })).toHaveTextContent("1 条引用");

      // Return to parent doc root via parent tab -> STILL exact same DOM element!
      const parentTab = document.querySelector<HTMLButtonElement>('[data-live-card="parent"] button')!;
      await user.click(parentTab);
      await waitFor(() => expect(currentPath).toBe("/nodes/session-1/documents/document-1"));
      expect(screen.getByTestId("doc-reading-pane")).toBe(leftPaneBefore);
    } finally {
      if (originalGetClientRects) Range.prototype.getClientRects = originalGetClientRects;
      else Reflect.deleteProperty(Range.prototype, "getClientRects");
    }
  });

  it("完成翻译后在左栏页头直接提供「译文 / 双语 / 原文」三态切换并按文档持久化，双语展示不可选原文且标题剥离 # 号", async () => {
    const user = userEvent.setup();
    const current = view();
    current.originalContent = {
      id: "snapshot-original",
      sessionId: "session-1",
      attachmentId: "attachment-1",
      mimeType: "text/plain",
      title: "paper.txt",
      createdAt,
      blocks: [
        { id: "block-h", ordinal: 0, text: "# Original Heading", structureKind: "heading", anchor: { kind: "markdown", startLine: 1, endLine: 1, blockType: "heading", heading: "Original Heading", exact: "# Original Heading" } },
        { id: "block-1", ordinal: 1, text: "Original paragraph", anchor: { kind: "text", startLine: 2, endLine: 2, exact: "Original paragraph" } },
      ],
    };
    current.currentContent = {
      id: "snapshot-zh",
      sessionId: "session-1",
      attachmentId: "attachment-1",
      mimeType: "text/plain",
      title: "paper.txt",
      createdAt,
      blocks: [
        { id: "block-h", ordinal: 0, text: "# 中文标题", structureKind: "heading", anchor: { kind: "markdown", startLine: 1, endLine: 1, blockType: "heading", heading: "中文标题", exact: "# 中文标题" } },
        { id: "block-1", ordinal: 1, text: "中文译文段落", anchor: { kind: "text", startLine: 2, endLine: 2, exact: "中文译文段落" } },
      ],
    };
    current.document.currentSnapshotId = "snapshot-zh";
    current.translationTask!.status = "completed";
    const api = makeDocApi({ getDocumentSession: vi.fn(async () => current) });

    const first = renderWorkspace(api);
    expect(await screen.findByText("中文译文段落")).toBeInTheDocument();
    expect(screen.queryByText("Original paragraph")).not.toBeInTheDocument();

    const modeGroup = screen.getByRole("radiogroup", { name: "正文显示模式" });
    expect(within(modeGroup).getByRole("radio", { name: "译文" })).toHaveAttribute("aria-checked", "true");

    await user.click(within(modeGroup).getByRole("radio", { name: "双语" }));
    expect(screen.getByText("中文译文段落")).toBeInTheDocument();
    const bilingualOrigs = screen.getAllByLabelText("对应原文");
    expect(bilingualOrigs[0]).toHaveTextContent("Original Heading");
    expect(bilingualOrigs[0].textContent).not.toContain("#");
    expect(bilingualOrigs[0]).toHaveClass("reading__bilingual-orig--heading");
    expect(bilingualOrigs[1]).toHaveTextContent("Original paragraph");
    expect(bilingualOrigs[1]).toHaveClass("reading__bilingual-orig");
    expect(localStorage.getItem("clew.web.doc-display-mode:document-1")).toBe("bilingual");

    await user.click(within(modeGroup).getByRole("radio", { name: "原文" }));
    expect(screen.getByText("Original paragraph")).toBeInTheDocument();
    expect(screen.queryByText("中文译文段落")).not.toBeInTheDocument();
    expect(localStorage.getItem("clew.web.doc-display-mode:document-1")).toBe("original");
    first.unmount();

    // Re-mounting restores persisted "original" mode automatically for this documentId.
    renderWorkspace(api);
    expect(await screen.findByText("Original paragraph")).toBeInTheDocument();
    expect(screen.queryByText("中文译文段落")).not.toBeInTheDocument();
  });

  it("视口 <1160px 自动切换为顶部 [文档 | 问答] 分段切换，不渲染桌面分隔线", async () => {
    compactViewport = true;
    installMatchMedia();
    const user = userEvent.setup();
    const current = view();
    current.translationTask!.status = "completed";
    const api = makeDocApi({ getDocumentSession: vi.fn(async () => current) });
    renderWorkspace(api);

    expect(await screen.findByText(/Original 12 kg/)).toBeInTheDocument();
    const workspaceRoot = document.querySelector(".folder-deck-viewport")!;
    expect(workspaceRoot).toHaveAttribute("data-doc-segmented", "true");
    expect(screen.queryByTestId("doc-split-divider")).not.toBeInTheDocument();

    const segTabs = screen.getByRole("tablist", { name: "文档与问答视图切换" });
    const docTab = within(segTabs).getByRole("tab", { name: "文档" });
    const chatTab = within(segTabs).getByRole("tab", { name: "问答" });
    expect(docTab).toHaveAttribute("aria-selected", "true");
    expect(chatTab).toHaveAttribute("aria-selected", "false");
    expect(document.querySelector(".doc-chat-column")).toHaveClass("is-pane-hidden");

    await user.click(chatTab);
    expect(chatTab).toHaveAttribute("aria-selected", "true");
    expect(document.querySelector(".doc-reading-column")).toHaveClass("is-pane-hidden");
    expect(document.querySelector(".doc-chat-column")).not.toHaveClass("is-pane-hidden");
  });

  it("带 ?sel= 返回文档根卡时精确高亮来源片段，且设置弹窗打开（settingsOpen）时禁止后台壳层改写 URL 查询参数（G13）", async () => {
    const current = view();
    current.currentContent = {
      id: "snapshot-original",
      sessionId: "session-1",
      attachmentId: "attachment-1",
      mimeType: "text/plain",
      title: "paper.txt",
      createdAt,
      blocks: [{ id: "block-1", ordinal: 0, text: "Original 12 kg", anchor: { kind: "text", startLine: 1, endLine: 1, exact: "Original 12 kg" } }],
    };
    current.originalContent = current.currentContent;
    const selection: ResearchSelectionRecord = {
      id: "sel-1",
      sessionId: "session-1",
      text: "12 kg",
      status: "active",
      createdAt,
      updatedAt: createdAt,
      anchor: { kind: "snapshot", contentSnapshotId: "snapshot-original", blockId: "block-1", startOffset: 9, endOffset: 14, exact: "12 kg" },
    };
    const getResearchSelection = vi.fn(async () => selection);
    const api = makeDocApi({ getDocumentSession: vi.fn(async () => current), getResearchSelection });

    let latestSearch = "";
    function SearchProbe() {
      latestSearch = useLocation().search;
      return null;
    }

    // With settingsOpen=true: background shell MUST NOT strip ?sel= (G13)
    const first = render(
      <ServicesProvider services={{ api } as AppServices}>
        <MemoryRouter initialEntries={["/nodes/session-1/documents/document-1?sel=sel-1"]}>
          <SearchProbe />
          <Routes>
            <Route element={<ResearchSessionWorkspace settingsOpen />}>
              <Route path="/nodes/:nodeId/documents/:documentId" element={null} />
            </Route>
          </Routes>
        </MemoryRouter>
      </ServicesProvider>,
    );
    expect(await screen.findByText("12 kg", { selector: "mark" })).toBeInTheDocument();
    expect(latestSearch).toBe("?sel=sel-1");
    first.unmount();

    // With settingsOpen=false: ?sel= highlights and strips cleanly via replace
    render(
      <ServicesProvider services={{ api } as AppServices}>
        <MemoryRouter initialEntries={["/nodes/session-1/documents/document-1?sel=sel-1"]}>
          <SearchProbe />
          <Routes>
            <Route element={<ResearchSessionWorkspace settingsOpen={false} />}>
              <Route path="/nodes/:nodeId/documents/:documentId" element={null} />
            </Route>
          </Routes>
        </MemoryRouter>
      </ServicesProvider>,
    );
    expect(await screen.findByText("12 kg", { selector: "mark" })).toBeInTheDocument();
    await waitFor(() => expect(latestSearch).toBe(""));
    expect(getResearchSelection).toHaveBeenCalledWith("session-1", "sel-1");
  });

  it("点击文档弱标记并在解释浮窗点击长成子节点，调用 growDocumentExplanation 并跳转子节点", async () => {
    const user = userEvent.setup();
    const current = view();
    current.currentContent = {
      id: "snapshot-original",
      sessionId: "session-1",
      attachmentId: "attachment-1",
      mimeType: "text/plain",
      title: "paper.txt",
      createdAt,
      blocks: [{ id: "block-1", ordinal: 0, text: "Original 12 kg", anchor: { kind: "text", startLine: 1, endLine: 1, exact: "Original 12 kg" } }],
    };
    current.originalContent = current.currentContent;
    current.markerTask = {
      id: "marker-1",
      documentId: "document-1",
      sessionId: "session-1",
      nodeId: "session-1",
      snapshotId: "snapshot-original",
      status: "completed",
      retryable: false,
      markers: [{ text: "Original", category: "concept", blockOrdinal: 0, startOffset: 0, endOffset: 8 }],
      createdAt,
      updatedAt: createdAt,
    };
    const explanation: ResearchDocumentExplanationRecord = {
      id: "exp-1",
      documentId: "document-1",
      sessionId: "session-1",
      nodeId: "session-1",
      snapshotId: "snapshot-original",
      selectionId: "sel-1",
      markerKey: "key-1",
      marker: { text: "Original", category: "concept", blockOrdinal: 0, startOffset: 0, endOffset: 8 },
      status: "completed",
      content: "Original 指初始对照组输入。",
      retryable: false,
      model: { purpose: "chat", provider: "test", model: "model", apiMode: "openai_chat_completions", configurationSource: "purpose_route", configurationVersion: 1 },
      createdAt,
      updatedAt: createdAt,
    };
    const childRecord = makeNode({ id: "child-1", sessionId: "session-1", parentNodeId: "session-1", displayName: "Original 概念" });
    const growDocumentExplanation = vi.fn(async () => childRecord);
    const api = makeDocApi({
      getDocumentSession: vi.fn(async () => current),
      createResearchSelection: vi.fn(async () => ({
        selection: {
          id: "sel-1",
          sessionId: "session-1",
          text: "Original",
          status: "active" as const,
          anchor: { kind: "snapshot" as const, contentSnapshotId: "snapshot-original", blockId: "block-1", startOffset: 0, endOffset: 8, exact: "Original" },
          createdAt,
          updatedAt: createdAt,
        },
      })),
      startDocumentExplanation: vi.fn(async () => explanation),
      getDocumentExplanation: vi.fn(async () => explanation),
      growDocumentExplanation,
    });
    let currentPathname = "";
    function PathProbe() {
      currentPathname = useLocation().pathname;
      return null;
    }
    render(
      <ServicesProvider services={{ api } as AppServices}>
        <MemoryRouter initialEntries={["/nodes/session-1/documents/document-1"]}>
          <PathProbe />
          <Routes>
            <Route element={<ResearchSessionWorkspace />}>
              <Route path="/nodes/:nodeId/documents/:documentId" element={null} />
              <Route path="/nodes/:nodeId" element={null} />
            </Route>
          </Routes>
        </MemoryRouter>
      </ServicesProvider>,
    );

    const marker = await screen.findByText("Original");
    await user.click(marker);
    expect(await screen.findByText(/Original 指初始对照组输入/)).toBeInTheDocument();
    await user.click(screen.getByTestId("term-preview-grow"));
    await waitFor(() => expect(growDocumentExplanation).toHaveBeenCalledWith("exp-1", expect.any(String)));
    await waitFor(() => expect(currentPathname).toBe("/nodes/child-1"));
  });

  it("存在快照引用钉时不陷入无限更新循环", async () => {
    const current = view();
    const originalGetClientRects = Range.prototype.getClientRects;
    Range.prototype.getClientRects = (() => [
      { top: 10, left: 20, width: 40, height: 18, right: 60, bottom: 28, x: 20, y: 10, toJSON: () => ({}) } as DOMRect,
    ]) as unknown as typeof Range.prototype.getClientRects;
    try {
      saveComposerContext("session-1", {
        citations: [
          {
            id: "cite-1",
            text: "Original",
            sourceTitle: "paper.txt",
            sourceNodeId: "session-1",
            question: "确认水滴钉稳定性",
            status: "ready",
            selectionId: "sel-1",
            anchor: {
              kind: "snapshot",
              contentSnapshotId: "snapshot-original",
              blockId: "block-1",
              startOffset: 0,
              endOffset: 8,
              exact: "Original",
            },
          },
        ],
      });
      const api = makeDocApi({ getDocumentSession: vi.fn(async () => current) });
      renderWorkspace(api);
      expect(await screen.findByRole("button", { name: "编辑引用 1 的问题" })).toBeInTheDocument();
    } finally {
      if (originalGetClientRects) Range.prototype.getClientRects = originalGetClientRects;
      else Reflect.deleteProperty(Range.prototype, "getClientRects");
    }
  });

  it("文档重译旧版快照通过 ?previewSnapshot=&sel= 落入左栏 [主文档 | 历史版本快照 ×] 展示正文已更新提示，且可切回主文档或关闭标签", async () => {
    const user = userEvent.setup();
    const current = view();
    current.document.currentSnapshotId = "snapshot-v2";
    current.currentContent = {
      id: "snapshot-v2",
      sessionId: "session-1",
      attachmentId: "attachment-1",
      mimeType: "text/plain",
      title: "paper.txt",
      createdAt,
      blocks: [{ id: "block-v2", ordinal: 0, text: "新版重译正文。", anchor: { kind: "text", startLine: 1, endLine: 1, exact: "新版重译正文。" } }],
    };
    const oldSnapshot = {
      id: "snapshot-v1",
      sessionId: "session-1",
      attachmentId: "attachment-1",
      mimeType: "text/plain" as const,
      title: "paper.txt",
      createdAt,
      blocks: [{ id: "block-v1", ordinal: 0, text: "旧版译文片段内容。", anchor: { kind: "text" as const, startLine: 1, endLine: 1, exact: "旧版译文片段内容。" } }],
    };
    const oldSelection: ResearchSelectionRecord = {
      id: "sel-old",
      sessionId: "session-1",
      text: "旧版译文片段",
      status: "active",
      createdAt,
      updatedAt: createdAt,
      anchor: {
        kind: "snapshot",
        contentSnapshotId: "snapshot-v1",
        blockId: "block-v1",
        startOffset: 0,
        endOffset: 6,
        exact: "旧版译文片段",
      },
    };
    const api = makeDocApi({
      getDocumentSession: vi.fn(async () => current),
      getResearchContent: vi.fn(async () => oldSnapshot),
      getResearchSelection: vi.fn(async () => oldSelection),
    });

    renderWorkspace(api, "/nodes/session-1/documents/document-1?previewSnapshot=snapshot-v1&sel=sel-old");

    const leftPane = await screen.findByTestId("doc-reading-pane");
    const reader = await within(leftPane).findByTestId("attachment-split-reader");
    expect(reader).toHaveTextContent("正文已更新；这里显示的是创建该引用、解释或节点时保存的原文片段与位置");
    expect(await within(leftPane).findByText("旧版译文片段", { selector: "mark[data-selection-mark]" })).toBeInTheDocument();

    const mainTab = within(leftPane).getByRole("tab", { name: "主文档" });
    const historyTab = within(leftPane).getByRole("tab", { name: "历史版本快照" });
    expect(historyTab).toHaveAttribute("aria-selected", "true");
    expect(mainTab).toHaveAttribute("aria-selected", "false");

    await user.click(mainTab);
    expect(mainTab).toHaveAttribute("aria-selected", "true");
    expect(historyTab).toHaveAttribute("aria-selected", "false");

    await user.click(within(leftPane).getByRole("button", { name: "关闭附件 历史版本快照" }));
    expect(within(leftPane).queryByRole("tab", { name: "历史版本快照" })).not.toBeInTheDocument();
    // P1-1 regression guard: closing historical snapshot tab MUST clear urlRestoredSelection so no ghost banner pops on main doc!
    expect(within(leftPane).queryByText(/正文已更新；来源位于早期正文版本/)).not.toBeInTheDocument();
  });

  it("在专注对话态点击补充附件芯片自动展开左栏并切入左栏附件标签页（D2）", async () => {
    const user = userEvent.setup();
    const current = view();
    current.translationTask!.status = "completed";
    const session1 = makeSession({ id: "session-1", title: "paper.txt", documentId: "document-1" });
    const rootNode = makeNode({ id: "session-1", sessionId: "session-1", displayName: "paper.txt" });
    const msg = makeMessage({
      id: "m-1",
      role: "user",
      content: "结合补充材料分析",
      materialReferences: [
        { contentSnapshotId: "snap-extra", attachmentId: "att-extra", title: "补充材料.md", includedCharacters: 40, totalCharacters: 40 },
      ],
    });
    const api = makeDocApi({
      getDocumentSession: vi.fn(async () => current),
      getResearchNodeView: vi.fn(async () =>
        makeNodeView({
          node: rootNode,
          session: session1,
          messages: [msg],
          tasks: [],
          attachments: [
            makeAttachment({ id: "att-extra", sessionId: "session-1", fileName: "补充材料.md", mimeType: "text/markdown", status: "ready", importTaskId: "imp-extra", contentSnapshotId: "snap-extra" }),
          ],
        }),
      ),
      getResearchContent: vi.fn(async () => ({
        id: "snap-extra",
        sessionId: "session-1",
        attachmentId: "att-extra",
        title: "补充材料.md",
        mimeType: "text/markdown" as const,
        totalCharacters: 20,
        contentSource: "markdown_file" as const,
        createdAt,
        blocks: [{ id: "extra-b1", ordinal: 0, text: "补充对照正文内容", anchor: { kind: "text" as const, startLine: 1, endLine: 1, exact: "补充对照正文内容" } }],
      })),
    });

    renderWorkspace(api);
    await screen.findByText(/Original 12 kg/);

    // Collapse left document -> chat-only
    await user.click(screen.getByRole("button", { name: "收起文档栏" }));
    const workspaceRoot = document.querySelector(".folder-deck-viewport")!;
    expect(workspaceRoot).toHaveAttribute("data-doc-layout", "chat-only");

    // Clicking supplementary attachment auto-expands left pane to `split` and displays it in left tab!
    await user.click(await screen.findByRole("link", { name: "补充材料.md" }));
    expect(workspaceRoot).toHaveAttribute("data-doc-layout", "split");
    const leftPane = screen.getByTestId("doc-reading-pane");
    expect(await within(leftPane).findByTestId("attachment-split-reader")).toHaveTextContent("补充对照正文内容");
  });

  it("点击继续未完成翻译与整篇重译时立即清除旧错并展示提交中反馈", async () => {
    const user = userEvent.setup();
    const current = view();
    Object.assign(current.translationTask!, {
      status: "failed",
      retryable: true,
      progress: { totalBlocks: 2, completedBlocks: 1 },
      completedBlockIds: ["block-1"],
      error: { code: "provider_error", message: "上次翻译超时" },
    });

    let resolveRetry!: (value: ResearchDocumentTranslationTaskRecord) => void;
    let firstRetry = true;
    const retryDocumentTranslation = vi.fn(() => {
      if (firstRetry) {
        firstRetry = false;
        return Promise.reject(new NetworkError());
      }
      return new Promise<ResearchDocumentTranslationTaskRecord>((resolve) => {
        resolveRetry = resolve;
      });
    });

    let resolveRetranslate!: (value: ResearchDocumentTranslationTaskRecord) => void;
    const startDocumentTranslation = vi.fn(
      () =>
        new Promise<ResearchDocumentTranslationTaskRecord>((resolve) => {
          resolveRetranslate = resolve;
        }),
    );

    const api = makeDocApi({
      getDocumentSession: vi.fn(async () => current),
      retryDocumentTranslation,
      startDocumentTranslation,
    });

    renderWorkspace(api);

    const continueBtn = await screen.findByRole("button", { name: "继续未完成翻译" });
    await user.click(continueBtn);
    expect(await screen.findByText(/无法连接 Clew 服务/)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "继续未完成翻译" }));
    expect(screen.queryByText(/无法连接 Clew 服务/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "正在提交…" })).toBeDisabled();
    expect(screen.getByText("正在提交翻译请求…")).toBeInTheDocument();
    resolveRetry(current.translationTask!);
    await waitFor(() => expect(screen.queryByText("正在提交翻译请求…")).not.toBeInTheDocument());

    await user.click(screen.getByRole("button", { name: "翻译选项" }));
    await user.click(screen.getByRole("menuitem", { name: "整篇重译" }));
    expect(screen.getByText("正在提交翻译请求…")).toBeInTheDocument();
    resolveRetranslate(current.translationTask!);
    await waitFor(() => expect(screen.queryByText("正在提交翻译请求…")).not.toBeInTheDocument());
  });

  it("往返重新挂载文档阅读页时从持久化 explanations 自动恢复弱标记橙点，无需再次点击请求", async () => {
    const user = userEvent.setup();
    const current = view();
    current.currentContent = {
      id: "snapshot-zh",
      sessionId: "session-1",
      attachmentId: "attachment-1",
      mimeType: "text/plain",
      title: "2201.11903v6.pdf",
      createdAt,
      blocks: [
        {
          id: "block-1",
          ordinal: 0,
          text: "Codex 展示了涌现能力。",
          anchor: { kind: "text", startLine: 1, endLine: 1, exact: "Codex 展示了涌现能力。" },
        },
      ],
    };
    current.originalContent = current.currentContent;
    current.document.currentSnapshotId = "snapshot-zh";
    current.translationTask!.status = "completed";
    const codexMarker = {
      text: "Codex",
      category: "concept" as const,
      blockOrdinal: 0,
      startOffset: 0,
      endOffset: 5,
      location: { contentId: "block-1", bodyVersionId: "snapshot-zh", sourceRange: { startOffset: 0, endOffset: 5 }, exact: "Codex" },
    };
    const emergentMarker = {
      text: "涌现能力",
      category: "concept" as const,
      blockOrdinal: 0,
      startOffset: 9,
      endOffset: 13,
      location: { contentId: "block-1", bodyVersionId: "snapshot-zh", sourceRange: { startOffset: 9, endOffset: 13 }, exact: "涌现能力" },
    };
    current.markerTask = {
      id: "marker-1",
      documentId: "document-1",
      sessionId: "session-1",
      nodeId: "session-1",
      snapshotId: "snapshot-zh",
      status: "completed",
      retryable: false,
      markers: [codexMarker, emergentMarker],
      createdAt,
      updatedAt: createdAt,
    };
    current.explanations = [
      {
        id: "exp-codex",
        documentId: "document-1",
        sessionId: "session-1",
        nodeId: "session-1",
        snapshotId: "snapshot-zh",
        selectionId: "sel-codex",
        markerKey: "snapshot-zh:block-1:0:5:Codex",
        marker: codexMarker,
        status: "completed",
        content: "Codex 是代码生成模型。",
        conceptNodeId: "child-codex",
        retryable: false,
        model: { purpose: "chat", provider: "test", model: "model", apiMode: "openai_chat_completions", configurationSource: "purpose_route", configurationVersion: 1 },
        createdAt,
        updatedAt: createdAt,
      },
      {
        id: "exp-emergent",
        documentId: "document-1",
        sessionId: "session-1",
        nodeId: "session-1",
        snapshotId: "snapshot-zh",
        selectionId: "sel-emergent",
        markerKey: "snapshot-zh:block-1:9:13:涌现能力",
        marker: emergentMarker,
        status: "completed",
        content: "涌现能力指随规模突现的能力。",
        retryable: false,
        model: { purpose: "chat", provider: "test", model: "model", apiMode: "openai_chat_completions", configurationSource: "purpose_route", configurationVersion: 1 },
        createdAt,
        updatedAt: createdAt,
      },
    ];
    const startDocumentExplanation = vi.fn();
    const api = makeDocApi({ getDocumentSession: vi.fn(async () => current), startDocumentExplanation });

    renderWorkspace(api);

    const codexEl = await screen.findByText("Codex");
    const emergentEl = screen.getByText("涌现能力");
    await waitFor(() => {
      expect(codexEl).toHaveClass("term-marker--explained", "term-marker--has-node");
      expect(emergentEl).toHaveClass("term-marker--explained");
    });
    expect(emergentEl).not.toHaveClass("term-marker--has-node");

    await user.click(codexEl);
    expect(await screen.findByText(/Codex 是代码生成模型/)).toBeInTheDocument();
    expect(startDocumentExplanation).not.toHaveBeenCalled();
  });

  it("翻译模型设置链接携带 backgroundLocation，且切回已访问文档时命中 SWR 热缓存零骨架呈现", async () => {
    const user = userEvent.setup();
    const docA = view();
    docA.translationTask!.status = "completed";
    const docB = view();
    docB.document = { ...docB.document, id: "document-2", sessionId: "session-2", rootNodeId: "session-2" };
    docB.currentContent = {
      ...docB.currentContent!,
      id: "snapshot-doc-2",
      sessionId: "session-2",
      title: "second.txt",
      blocks: [{ id: "block-b", ordinal: 0, text: "第二篇文档正文", anchor: { kind: "text", startLine: 1, endLine: 1, exact: "第二篇文档正文" } }],
    };
    docB.originalContent = docB.currentContent;
    docB.translationTask!.status = "completed";

    let resolveSecondFetchA!: (value: ResearchDocumentView) => void;
    let docAFetchCount = 0;
    const getDocumentSession = vi.fn((id: string) => {
      if (id === "document-1") {
        docAFetchCount += 1;
        if (docAFetchCount === 1) return Promise.resolve(docA);
        return new Promise<ResearchDocumentView>((resolve) => {
          resolveSecondFetchA = resolve;
        });
      }
      return Promise.resolve(docB);
    });
    const api = makeDocApi({ getDocumentSession });

    let capturedSettingsState: unknown;
    function SettingsProbe() {
      capturedSettingsState = useLocation().state;
      return <p>设置弹窗</p>;
    }

    const firstRender = renderWorkspace(api, "/nodes/session-1/documents/document-1", {
      extraRoutes: <Route path="/settings/:section" element={<SettingsProbe />} />,
    });

    expect(await screen.findByText(/Original 12 kg/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "翻译选项" }));
    await user.click(screen.getByRole("menuitem", { name: "翻译模型设置" }));
    expect(await screen.findByText("设置弹窗")).toBeInTheDocument();
    expect(capturedSettingsState).toMatchObject({
      backgroundLocation: expect.objectContaining({ pathname: "/nodes/session-1/documents/document-1" }),
    });
    firstRender.unmount();

    const secondRender = renderWorkspace(api, "/nodes/session-2/documents/document-2");
    expect(await screen.findByText("第二篇文档正文")).toBeInTheDocument();
    secondRender.unmount();

    renderWorkspace(api, "/nodes/session-1/documents/document-1");
    expect(screen.getByText(/Original 12 kg/)).toBeInTheDocument();
    expect(screen.queryByText("正在读取文档…")).not.toBeInTheDocument();
    resolveSecondFetchA(docA);
  });

  it("服务端解除解释的 conceptNodeId 后，弱标记橙点即时解绑（有 → 无）", async () => {
    const marker = {
      text: "Codex",
      category: "concept" as const,
      blockOrdinal: 0,
      startOffset: 0,
      endOffset: 5,
      location: { contentId: "block-1", bodyVersionId: "snapshot-zh", sourceRange: { startOffset: 0, endOffset: 5 }, exact: "Codex" },
    };
    const makeDoc = (withChild: boolean): ResearchDocumentView => {
      const base = view();
      base.currentContent = {
        id: "snapshot-zh",
        sessionId: "session-1",
        attachmentId: "attachment-1",
        mimeType: "text/plain",
        title: "paper.txt",
        createdAt,
        blocks: [{ id: "block-1", ordinal: 0, text: "Codex 能力说明。", anchor: { kind: "text", startLine: 1, endLine: 1, exact: "Codex 能力说明。" } }],
      };
      base.originalContent = base.currentContent;
      base.document.currentSnapshotId = "snapshot-zh";
      base.translationTask!.status = "completed";
      base.markerTask = {
        id: "marker-1",
        documentId: "document-1",
        sessionId: "session-1",
        nodeId: "session-1",
        snapshotId: "snapshot-zh",
        status: "completed",
        retryable: false,
        markers: [marker],
        createdAt,
        updatedAt: createdAt,
      };
      base.explanations = [
        {
          id: "exp-codex",
          documentId: "document-1",
          sessionId: "session-1",
          nodeId: "session-1",
          snapshotId: "snapshot-zh",
          selectionId: "sel-codex",
          markerKey: "snapshot-zh:block-1:0:5:Codex",
          marker,
          status: "completed",
          content: "Codex 说明",
          ...(withChild ? { conceptNodeId: "child-codex" } : {}),
          retryable: false,
          model: { purpose: "chat", provider: "test", model: "model", apiMode: "openai_chat_completions", configurationSource: "purpose_route", configurationVersion: 1 },
          createdAt,
          updatedAt: withChild ? "2026-11-24T00:00:00.000Z" : "2026-11-24T00:01:00.000Z",
        },
      ];
      return base;
    };

    const getDocumentSession = vi
      .fn<() => Promise<ResearchDocumentView>>()
      .mockResolvedValueOnce(makeDoc(true))
      .mockResolvedValueOnce(makeDoc(false));
    const api = makeDocApi({ getDocumentSession });

    const first = renderWorkspace(api);
    const codexFirst = await screen.findByText("Codex");
    await waitFor(() => expect(codexFirst).toHaveClass("term-marker--has-node"));
    first.unmount();

    renderWorkspace(api);
    const codexSecond = screen.getByText("Codex");
    await waitFor(() => expect(codexSecond).not.toHaveClass("term-marker--has-node"));
    expect(codexSecond).toHaveClass("term-marker--explained");
  });

  it("同壳跨会话切换防串屏（文档 A → 普通聊天 C 零 404/零旧节点树；文档 A chat-only → 文档 B 重置双栏与滚位）", async () => {
    const user = userEvent.setup();
    const docA = view();
    docA.translationTask!.status = "completed";
    const docB = view();
    docB.document = { ...docB.document, id: "document-2", sessionId: "session-2", rootNodeId: "session-2" };
    docB.currentContent = {
      ...docB.currentContent!,
      id: "snapshot-doc-2",
      sessionId: "session-2",
      title: "second.txt",
      blocks: [{ id: "block-b", ordinal: 0, text: "文档 B 正文内容。", anchor: { kind: "text", startLine: 1, endLine: 1, exact: "文档 B 正文内容。" } }],
    };
    docB.originalContent = docB.currentContent;
    docB.translationTask!.status = "completed";

    const sessA = makeSession({ id: "session-1", title: "paper.txt", documentId: "document-1" });
    const rootA = makeNode({ id: "session-1", sessionId: "session-1", displayName: "paper.txt" });
    const childA = makeNode({ id: "child-a", sessionId: "session-1", parentNodeId: "session-1", displayName: "文档 A 子节点" });
    const sessB = makeSession({ id: "session-2", title: "second.txt", documentId: "document-2" });
    const rootB = makeNode({ id: "session-2", sessionId: "session-2", displayName: "second.txt" });
    const sessC = makeSession({ id: "chat-c", title: "普通聊天 C" });
    const rootC = makeNode({ id: "chat-c", sessionId: "chat-c", displayName: "普通聊天 C" });

    const msgWithAtt = makeMessage({
      id: "m-att",
      role: "user",
      content: "查看补充材料",
      materialReferences: [
        { contentSnapshotId: "snap-extra-a", attachmentId: "att-extra-a", title: "文档A补充.md", includedCharacters: 20, totalCharacters: 20 },
      ],
    });
    const getResearchContent = vi.fn(async (sid: string, snapId: string) => ({
      id: snapId,
      sessionId: sid,
      attachmentId: "att-extra-a",
      title: "文档A补充.md",
      mimeType: "text/markdown" as const,
      totalCharacters: 20,
      contentSource: "markdown_file" as const,
      createdAt,
      blocks: [{ id: "extra-b", ordinal: 0, text: "文档 A 补充附件内容", anchor: { kind: "text" as const, startLine: 1, endLine: 1, exact: "文档 A 补充附件内容" } }],
    }));

    const api = makeDocApi({
      getDocumentSession: vi.fn(async (id: string) => (id === "document-2" ? docB : docA)),
      getResearchContent,
      getResearchNodeView: vi.fn(async (id: string) => {
        if (id === "chat-c") return makeNodeView({ node: rootC, session: sessC, messages: [], tasks: [] });
        if (id === "session-2") return makeNodeView({ node: rootB, session: sessB, messages: [], tasks: [] });
        return makeNodeView({
          node: rootA,
          session: sessA,
          childNodes: [childA],
          messages: [msgWithAtt],
          tasks: [],
          attachments: [
            makeAttachment({ id: "att-extra-a", sessionId: "session-1", fileName: "文档A补充.md", mimeType: "text/markdown", status: "ready", importTaskId: "imp-a", contentSnapshotId: "snap-extra-a" }),
          ],
        });
      }),
      getResearchSessionNodeTree: vi.fn(async (sid: string): Promise<ResearchSessionNodeTreeItem[]> => {
        if (sid === "chat-c") return [{ node: rootC, label: "普通聊天 C" }];
        if (sid === "session-2") return [{ node: rootB, label: "second.txt" }];
        return [
          { node: rootA, label: "paper.txt" },
          { node: childA, label: "文档 A 子节点" },
        ];
      }),
    });

    function ShellNavButtons() {
      const nav = useNavigate();
      return (
        <div>
          <button type="button" onClick={() => nav("/nodes/chat-c")}>切普通聊天C</button>
          <button type="button" onClick={() => nav("/nodes/session-2/documents/document-2")}>切文档B</button>
        </div>
      );
    }

    render(
      <ServicesProvider services={{ api } as AppServices}>
        <MemoryRouter initialEntries={["/nodes/session-1/documents/document-1"]}>
          <ShellNavButtons />
          <Routes>
            <Route element={<ResearchSessionWorkspace />}>
              <Route path="/nodes/:nodeId/documents/:documentId" element={null} />
              <Route path="/nodes/:nodeId" element={null} />
            </Route>
          </Routes>
        </MemoryRouter>
      </ServicesProvider>,
    );

    // 1) Open attachment in Doc A, scroll Doc A, then fold to chat-only
    expect(await screen.findByText(/Original 12 kg/)).toBeInTheDocument();
    const docAScroller = document.querySelector<HTMLElement>(".doc-reading-scroll")!;
    docAScroller.scrollTop = 720;
    await user.click(await screen.findByRole("link", { name: "文档A补充.md" }));
    expect(await screen.findByTestId("attachment-split-reader")).toHaveTextContent("文档 A 补充附件内容");
    expect(getResearchContent).toHaveBeenCalledTimes(1);
    expect(getResearchContent).toHaveBeenLastCalledWith("session-1", "snap-extra-a");

    await user.click(screen.getByRole("button", { name: "收起文档栏" }));
    expect(document.querySelector(".folder-deck-viewport")).toHaveAttribute("data-doc-layout", "chat-only");

    // 2) Switch in the SAME shell to Ordinary Chat C -> zero doc pane, zero stale attachment request, zero Doc A tree leak!
    await user.click(screen.getByRole("button", { name: "切普通聊天C" }));
    expect(await screen.findByRole("heading", { name: "普通聊天 C" })).toBeInTheDocument();
    expect(screen.queryByTestId("doc-reading-pane")).not.toBeInTheDocument();
    expect(screen.queryByTestId("attachment-split-reader")).not.toBeInTheDocument();
    // Critical G6 regression guard: AttachmentSplitReader MUST NOT fire getResearchContent("chat-c", "snap-extra-a")!
    expect(getResearchContent).toHaveBeenCalledTimes(1);
    const miniTreeC = screen.getByLabelText("当前会话节点树");
    expect(within(miniTreeC).queryByText("文档 A 子节点")).not.toBeInTheDocument();

    // 3) Switch in the SAME shell to Doc B -> resets to split AND scrollTop resets cleanly to 0!
    await user.click(screen.getByRole("button", { name: "切文档B" }));
    expect(await screen.findByText("文档 B 正文内容。")).toBeInTheDocument();
    expect(document.querySelector(".folder-deck-viewport")).toHaveAttribute("data-doc-layout", "split");
    expect(document.querySelector<HTMLElement>(".doc-reading-scroll")!.scrollTop).toBe(0);
  });

  it("纯读态（doc-only）划词引用左文档自动展开右栏，且在纯读态点击节点树切换节点不覆写隐藏右栏已存 scrollTop（D2/G9）", async () => {
    const user = userEvent.setup();
    const doc1 = view();
    doc1.translationTask!.status = "completed";
    doc1.currentContent = {
      id: "snapshot-original",
      sessionId: "session-1",
      attachmentId: "attachment-1",
      mimeType: "text/plain",
      title: "paper.txt",
      createdAt,
      blocks: [{ id: "block-1", ordinal: 0, text: "深度阅读重点段落说明。", anchor: { kind: "text", startLine: 1, endLine: 1, exact: "深度阅读重点段落说明。" } }],
    };
    doc1.originalContent = doc1.currentContent;
    const rootNode = makeNode({ id: "session-1", sessionId: "session-1", displayName: "paper.txt" });
    const childNode = makeNode({ id: "child-1", sessionId: "session-1", parentNodeId: "session-1", displayName: "子节点一" });
    const session1 = makeSession({ id: "session-1", title: "paper.txt", documentId: "document-1" });

    const api = makeDocApi({
      getDocumentSession: vi.fn(async () => doc1),
      getResearchNodeView: vi.fn(async (id: string) =>
        makeNodeView({
          node: id === "child-1" ? childNode : rootNode,
          session: session1,
          childNodes: id === "session-1" ? [childNode] : [],
          messages: [],
          tasks: [],
        }),
      ),
      getResearchSessionNodeTree: vi.fn(async () => [
        { node: rootNode, label: "paper.txt" },
        { node: childNode, label: "子节点一" },
      ]),
      createResearchSelection: vi.fn(async () => ({
        selection: {
          id: "sel-auto-expand",
          sessionId: "session-1",
          nodeId: "session-1",
          text: "重点段落",
          status: "active" as const,
          createdAt,
          updatedAt: createdAt,
          anchor: { kind: "snapshot" as const, contentSnapshotId: "snapshot-original", blockId: "block-1", startOffset: 4, endOffset: 8, exact: "重点段落" },
        },
      })),
    });

    const originalGetClientRects = Range.prototype.getClientRects;
    Range.prototype.getClientRects = (() => [
      { top: 100, left: 40, width: 80, height: 20, right: 120, bottom: 120, x: 40, y: 100, toJSON: () => ({}) } as DOMRect,
    ]) as unknown as typeof Range.prototype.getClientRects;

    try {
      renderWorkspace(api);
      expect(await screen.findByText("深度阅读重点段落说明。")).toBeInTheDocument();

      // Fold right pane -> doc-only, then cite text in left doc -> auto-expands back to split!
      await user.click(screen.getByRole("button", { name: "收起问答栏" }));
      const viewport = document.querySelector(".folder-deck-viewport")!;
      expect(viewport).toHaveAttribute("data-doc-layout", "doc-only");

      const article = screen.getByTestId("doc-reading-pane").querySelector('article[data-content-kind="snapshot"]')!;
      const textNode = article.querySelector("[data-block-text]")!.firstChild!;
      const range = document.createRange();
      range.setStart(textNode, 4);
      range.setEnd(textNode, 8);
      range.getBoundingClientRect = () => ({ top: 100, bottom: 120, left: 40, right: 120, width: 80, height: 20, x: 40, y: 100, toJSON: () => ({}) } as DOMRect);
      const sel = window.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(range);
      fireEvent(document, new Event("selectionchange"));
      fireEvent.mouseUp(article);

      const citeBtn = await within(await screen.findByRole("toolbar", { name: "选区操作" })).findByRole("button", { name: "引用" });
      await user.click(citeBtn);
      expect(viewport).toHaveAttribute("data-doc-layout", "split");

      // G9 regression guard: record scrollTop=640 for root, fold into doc-only, then jump to child via MiniTree -> root's saved scrollTop MUST stay 640 (never overwritten with 0)!
      await user.click(screen.getByRole("button", { name: "收起问答栏" }));
      expect(viewport).toHaveAttribute("data-doc-layout", "doc-only");
      saveNodeScrollTop(api, "session-1", 640);

      await user.click(within(screen.getByLabelText("当前会话节点树")).getByRole("button", { name: /子节点一/ }));
      expect(viewport).toHaveAttribute("data-doc-layout", "split");
      expect(getSavedNodeScrollTop(api, "session-1")).toBe(640);
    } finally {
      if (originalGetClientRects) Range.prototype.getClientRects = originalGetClientRects;
      else Reflect.deleteProperty(Range.prototype, "getClientRects");
    }
  });

  it("文档阅读弹窗通过同构 SSE 实时流式呈现并支持单向深度展开（替代 300ms 轮询）", async () => {
    const user = userEvent.setup();
    const current = view();
    current.currentContent!.blocks[0]!.text = "Original 12 kg";
    current.markerTask = {
      ...current.markerTask!,
      status: "completed",
      retryable: false,
      error: undefined,
      markers: [{ text: "Original", category: "concept", blockOrdinal: 0, startOffset: 0, endOffset: 8 }],
    };
    const runningExplanation: ResearchDocumentExplanationRecord = {
      id: "doc-exp-stream",
      documentId: "document-1",
      sessionId: "session-1",
      nodeId: "session-1",
      snapshotId: "snapshot-original",
      selectionId: "sel-stream",
      markerKey: "key-stream",
      marker: { text: "Original", category: "concept", blockOrdinal: 0, startOffset: 0, endOffset: 8 },
      mode: "compact",
      status: "running",
      content: "文档流式首段",
      retryable: false,
      model: { purpose: "chat", provider: "test", model: "model", apiMode: "openai_chat_completions", configurationSource: "purpose_route", configurationVersion: 1 },
      createdAt,
      updatedAt: createdAt,
    };
    const completedCompact: ResearchDocumentExplanationRecord = {
      ...runningExplanation,
      status: "completed",
      content: "文档紧凑完整版。",
      updatedAt: "2026-11-24T00:00:01.000Z",
    };
    const expandingRecord: ResearchDocumentExplanationRecord = {
      ...completedCompact,
      expanding: { status: "running", content: "文档详讲流式正文", reasoning: "文档展开思考", updatedAt: "2026-11-24T00:00:02.000Z" },
      updatedAt: "2026-11-24T00:00:02.000Z",
    };
    const completedDetailed: ResearchDocumentExplanationRecord = {
      ...completedCompact,
      mode: "detailed",
      content: "文档完整详讲终稿。",
      reasoning: "文档展开思考",
      expanding: undefined,
      updatedAt: "2026-11-24T00:00:03.000Z",
    };

    const streams: DocumentExplanationEventStreamOptions[] = [];
    const getDocumentExplanation = vi.fn(async () => completedCompact);
    const expandDocumentExplanation = vi.fn(async () => expandingRecord);
    const api = makeDocApi({
      getDocumentSession: vi.fn(async () => current),
      createResearchSelection: vi.fn(async () => ({
        selection: {
          id: "sel-stream",
          sessionId: "session-1",
          text: "Original",
          status: "active" as const,
          anchor: { kind: "snapshot" as const, contentSnapshotId: "snapshot-original", blockId: "block-1", startOffset: 0, endOffset: 8, exact: "Original" },
          createdAt,
          updatedAt: createdAt,
        },
      })),
      startDocumentExplanation: vi.fn(async () => runningExplanation),
      getDocumentExplanation,
      expandDocumentExplanation,
    });

    const services = {
      api,
      connectImportEvents: vi.fn(() => ({ close: vi.fn(), syncNow: vi.fn(), mode: "closed" as const, lastEventId: 0 })),
      connectDocumentExplanationEvents: vi.fn((options: DocumentExplanationEventStreamOptions) => {
        streams.push(options);
        return { close: vi.fn(), syncNow: vi.fn(), mode: "streaming" as const, lastEventId: 0 };
      }),
    } as unknown as AppServices;

    render(
      <ServicesProvider services={services}>
        <MemoryRouter initialEntries={["/nodes/session-1/documents/document-1"]}>
          <Routes>
            <Route element={<ResearchSessionWorkspace />}>
              <Route path="/nodes/:nodeId/documents/:documentId" element={null} />
              <Route path="/nodes/:nodeId" element={null} />
            </Route>
          </Routes>
        </MemoryRouter>
      </ServicesProvider>,
    );

    const markerEl = await screen.findByText("Original");
    await user.click(markerEl);
    const popover = await screen.findByTestId("term-preview-popover");
    expect(popover).toHaveTextContent("文档流式首段");
    expect(streams).toHaveLength(1);
    expect(getDocumentExplanation).not.toHaveBeenCalled();

    // Push completed compact event over SSE
    await waitFor(() => {
      streams[0]!.onEvent({ id: 1, type: "completed", explanation: completedCompact, createdAt: completedCompact.updatedAt });
      streams[0]!.onTask(completedCompact);
    });
    expect(await within(popover).findByTestId("term-preview-expand")).toBeInTheDocument();

    // Trigger one-way deep expand -> opens new SSE stream and upgrades atomically
    await user.click(within(popover).getByTestId("term-preview-expand"));
    await waitFor(() => expect(expandDocumentExplanation).toHaveBeenCalledWith("doc-exp-stream"));
    await waitFor(() => expect(streams).toHaveLength(2));
    expect(popover).toHaveTextContent("文档详讲流式正文");
    expect(within(popover).getByTestId("explain-thinking")).toBeInTheDocument();

    await waitFor(() => {
      streams[1]!.onEvent({ id: 2, type: "completed", explanation: completedDetailed, createdAt: completedDetailed.updatedAt });
      streams[1]!.onTask(completedDetailed);
    });
    expect(popover).toHaveTextContent("文档完整详讲终稿。");
    expect(within(popover).queryByTestId("term-preview-expand")).not.toBeInTheDocument();
  });

  it("useDocumentSession 待处理轮询支持指数退避、临时错误退避恢复、隐藏页签暂停与可见恢复", async () => {
    vi.useFakeTimers();
    let visibility: DocumentVisibilityState = "visible";
    const originalDesc = Object.getOwnPropertyDescriptor(document, "visibilityState");
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });

    const initial = view();
    initial.translationTask!.progress = { completedBlocks: 0, totalBlocks: 2 };
    const progressed = view();
    progressed.translationTask!.progress = { completedBlocks: 1, totalBlocks: 2 };
    const finished = view();
    finished.translationTask!.status = "completed";
    finished.translationTask!.progress = { completedBlocks: 2, totalBlocks: 2 };
    finished.markerTask!.status = "completed";

    const getDocumentSession = vi
      .fn<ApiClient["getDocumentSession"]>()
      .mockResolvedValueOnce(initial) // t=0 initial load
      .mockResolvedValueOnce(initial) // t=600 unchanged -> backs off to 1200ms
      .mockRejectedValueOnce(new NetworkError("temporary")) // t=1800 transient error -> backs off to 2000ms
      .mockResolvedValueOnce(progressed) // t=3800 progress changed -> resets to 600ms
      .mockResolvedValueOnce(finished); // visible resume settles completed

    const services = { api: makeDocApi({ getDocumentSession }) } as unknown as AppServices;
    const { result, unmount } = renderHook(() => useDocumentSession("document-1"), {
      wrapper: ({ children }) => <ServicesProvider services={services}>{children}</ServicesProvider>,
    });

    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(getDocumentSession).toHaveBeenCalledTimes(1);

      // 1st poll at 600ms
      await act(async () => { await vi.advanceTimersByTimeAsync(599); });
      expect(getDocumentSession).toHaveBeenCalledTimes(1);
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect(getDocumentSession).toHaveBeenCalledTimes(2);

      // Progress unchanged -> backed off to 1200ms; fails transiently
      await act(async () => { await vi.advanceTimersByTimeAsync(1199); });
      expect(getDocumentSession).toHaveBeenCalledTimes(2);
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect(getDocumentSession).toHaveBeenCalledTimes(3);

      // Transient error retries at +2000ms -> returns progressed
      await act(async () => { await vi.advanceTimersByTimeAsync(1999); });
      expect(getDocumentSession).toHaveBeenCalledTimes(3);
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect(getDocumentSession).toHaveBeenCalledTimes(4);

      // Hide tab before 600ms timer fires -> polling pauses completely
      visibility = "hidden";
      await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
      await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
      expect(getDocumentSession).toHaveBeenCalledTimes(4);

      // Restore visibility -> polls immediately and settles completed
      visibility = "visible";
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
        await Promise.resolve();
      });
      expect(getDocumentSession).toHaveBeenCalledTimes(5);
      expect(result.current.view?.translationTask?.status).toBe("completed");
    } finally {
      unmount();
      if (originalDesc) Object.defineProperty(document, "visibilityState", originalDesc);
      else Reflect.deleteProperty(document, "visibilityState");
      vi.useRealTimers();
    }
  });

  it("DocumentReadingPane 在 visibilitychange 与 online 时以 { force: false } 同步活跃解释流", async () => {
    const current = view();
    current.translationTask!.status = "completed";
    current.markerTask!.status = "completed";
    current.explanations = [
      {
        id: "doc-exp-active",
        documentId: "document-1",
        sessionId: "session-1",
        nodeId: "session-1",
        snapshotId: "snapshot-original",
        selectionId: "sel-1",
        markerKey: "k-1",
        marker: { text: "Original", category: "concept", blockOrdinal: 0, startOffset: 0, endOffset: 8 },
        mode: "compact",
        status: "running",
        content: "生成中",
        retryable: false,
        model: { purpose: "chat", provider: "test", model: "model", apiMode: "openai_chat_completions", configurationSource: "purpose_route", configurationVersion: 1 },
        createdAt,
        updatedAt: createdAt,
      },
    ];
    const syncNow = vi.fn();
    const api = makeDocApi({ getDocumentSession: vi.fn(async () => current) });
    const services = {
      api,
      connectImportEvents: vi.fn(() => ({ close: vi.fn(), syncNow: vi.fn(), mode: "closed" as const, lastEventId: 0 })),
      connectDocumentExplanationEvents: vi.fn(() => ({ close: vi.fn(), syncNow, mode: "streaming" as const, lastEventId: 0 })),
    } as unknown as AppServices;

    render(
      <ServicesProvider services={services}>
        <MemoryRouter initialEntries={["/nodes/session-1/documents/document-1"]}>
          <Routes>
            <Route element={<ResearchSessionWorkspace />}>
              <Route path="/nodes/:nodeId/documents/:documentId" element={null} />
            </Route>
          </Routes>
        </MemoryRouter>
      </ServicesProvider>,
    );

    await waitFor(() => expect(services.connectDocumentExplanationEvents).toHaveBeenCalledTimes(1));
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("online"));
    expect(syncNow).toHaveBeenCalledTimes(2);
    expect(syncNow).toHaveBeenNthCalledWith(1, { force: false });
    expect(syncNow).toHaveBeenNthCalledWith(2, { force: false });
  });

  it("DocumentReadingPane 检测到解释 delta 偏移缺口时单次触发 syncNow({ force: true }) 并通过追平 snapshot 恢复", async () => {
    const user = userEvent.setup();
    const current = view();
    current.translationTask!.status = "completed";
    current.currentContent!.blocks[0]!.text = "Original 12 kg";
    current.markerTask = {
      ...current.markerTask!,
      status: "completed",
      retryable: false,
      error: undefined,
      markers: [{ text: "Original", category: "concept", blockOrdinal: 0, startOffset: 0, endOffset: 8 }],
    };
    const runningExplanation: ResearchDocumentExplanationRecord = {
      id: "doc-exp-gap",
      documentId: "document-1",
      sessionId: "session-1",
      nodeId: "session-1",
      snapshotId: "snapshot-original",
      selectionId: "sel-gap",
      markerKey: "k-gap",
      marker: { text: "Original", category: "concept", blockOrdinal: 0, startOffset: 0, endOffset: 8 },
      mode: "compact",
      status: "running",
      content: "A",
      retryable: false,
      model: { purpose: "chat", provider: "test", model: "model", apiMode: "openai_chat_completions", configurationSource: "purpose_route", configurationVersion: 1 },
      createdAt,
      updatedAt: createdAt,
    };
    current.explanations = [runningExplanation];

    let streamOpts!: DocumentExplanationEventStreamOptions;
    const syncNow = vi.fn();
    const api = makeDocApi({ getDocumentSession: vi.fn(async () => current) });
    const services = {
      api,
      connectImportEvents: vi.fn(() => ({ close: vi.fn(), syncNow: vi.fn(), mode: "closed" as const, lastEventId: 0 })),
      connectDocumentExplanationEvents: vi.fn((options: DocumentExplanationEventStreamOptions) => {
        streamOpts = options;
        return { close: vi.fn(), syncNow, mode: "streaming" as const, lastEventId: 0 };
      }),
    } as unknown as AppServices;

    render(
      <ServicesProvider services={services}>
        <MemoryRouter initialEntries={["/nodes/session-1/documents/document-1"]}>
          <Routes>
            <Route element={<ResearchSessionWorkspace />}>
              <Route path="/nodes/:nodeId/documents/:documentId" element={null} />
            </Route>
          </Routes>
        </MemoryRouter>
      </ServicesProvider>,
    );

    await waitFor(() => expect(services.connectDocumentExplanationEvents).toHaveBeenCalledTimes(1));
    const markerEl = await screen.findByText("Original");
    await user.click(markerEl);
    const popover = await screen.findByTestId("term-preview-popover");
    expect(popover).toHaveTextContent("A");

    // 连续收到两条缺口 delta，只能合并触发一次 syncNow({ force: true })
    act(() => {
      streamOpts.onEvent({
        id: 2,
        type: "delta",
        explanationId: runningExplanation.id,
        target: "primary",
        delta: "CD",
        offset: 2,
        updatedAt: "2026-11-24T00:00:01.000Z",
        createdAt: "2026-11-24T00:00:01.000Z",
      });
      streamOpts.onEvent({
        id: 3,
        type: "delta",
        explanationId: runningExplanation.id,
        target: "primary",
        delta: "EF",
        offset: 4,
        updatedAt: "2026-11-24T00:00:02.000Z",
        createdAt: "2026-11-24T00:00:02.000Z",
      });
    });
    expect(syncNow).toHaveBeenCalledTimes(1);
    expect(syncNow).toHaveBeenCalledWith({ force: true });

    // 下发追平 snapshot 清除 gapSyncingRef 后再推后续增量
    act(() => {
      streamOpts.onEvent({
        type: "snapshot",
        snapshotSeq: 3,
        explanation: { ...runningExplanation, content: "ABCD", updatedAt: "2026-11-24T00:00:03.000Z" },
        createdAt: "2026-11-24T00:00:03.000Z",
      });
      streamOpts.onEvent({
        id: 4,
        type: "delta",
        explanationId: runningExplanation.id,
        target: "primary",
        delta: "E",
        offset: 4,
        updatedAt: "2026-11-24T00:00:04.000Z",
        createdAt: "2026-11-24T00:00:04.000Z",
      });
    });

    await waitFor(() => expect(popover).toHaveTextContent("ABCDE"));
  });
});
