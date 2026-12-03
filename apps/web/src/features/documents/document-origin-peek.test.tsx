import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AiConfigurationView,
  ResearchDocumentView,
  ResearchSelectionRecord,
  ResearchSessionNodeTreeItem,
} from "@clew/capture-contracts";
import type { ApiClient } from "../../api/client";
import { ServicesProvider, type AppServices } from "../../app/services";
import { makeAttachment, makeMessage, makeNode, makeNodeView, makeSession } from "../../test/fakes";
import { ResearchSessionWorkspace } from "../research-session/ResearchSessionWorkspace";
import { buildPlainContextExcerpt, evaluateBlockPositionWithHysteresis } from "./DocumentOriginPeek";

Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { value: vi.fn(), writable: true });

const createdAt = "2026-12-01T00:00:00.000Z";

interface MockIOEntry {
  target: Element;
  boundingClientRect: DOMRectReadOnly;
  rootBounds: DOMRectReadOnly;
  isIntersecting: boolean;
  intersectionRatio: number;
}

class MockIntersectionObserver {
  static instances: MockIntersectionObserver[] = [];
  callback: IntersectionObserverCallback;
  options?: IntersectionObserverInit;
  observed = new Set<Element>();

  constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
    this.callback = callback;
    this.options = options;
    MockIntersectionObserver.instances.push(this);
  }

  observe(element: Element) {
    this.observed.add(element);
  }

  unobserve(element: Element) {
    this.observed.delete(element);
  }

  disconnect() {
    this.observed.clear();
  }

  takeRecords(): IntersectionObserverEntry[] {
    return [];
  }

  emit(entry: MockIOEntry) {
    this.callback([entry as unknown as IntersectionObserverEntry], this as unknown as IntersectionObserver);
  }
}

function makeRect(top: number, bottom: number, width = 500): DOMRectReadOnly {
  return {
    top,
    bottom,
    left: 0,
    right: width,
    width,
    height: Math.max(0, bottom - top),
    x: 0,
    y: top,
    toJSON: () => ({}),
  };
}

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

function makeTranslatedDocView(): ResearchDocumentView {
  const originalContent = {
    id: "snap-en",
    sessionId: "session-1",
    attachmentId: "att-1",
    mimeType: "text/markdown" as const,
    title: "2201.11903v6.pdf",
    createdAt,
    blocks: [
      {
        id: "b-en-1",
        ordinal: 0,
        text: "# Introduction\nChain-of-thought prompting unlocks **reasoning**.",
        format: "markdown" as const,
        anchor: { kind: "markdown" as const, startLine: 1, endLine: 2, blockType: "paragraph" as const, exact: "Chain-of-thought" },
      },
      {
        id: "b-en-2",
        ordinal: 1,
        text: "Large language models exhibit emergent abilities such as Codex code synthesis.",
        format: "markdown" as const,
        anchor: { kind: "markdown" as const, startLine: 4, endLine: 4, blockType: "paragraph" as const, exact: "Codex" },
      },
    ],
  };
  const currentContent = {
    id: "snap-zh",
    sessionId: "session-1",
    attachmentId: "att-1",
    mimeType: "text/markdown" as const,
    title: "2201.11903v6.pdf",
    createdAt,
    blocks: [
      {
        id: "b-zh-1",
        ordinal: 0,
        text: "# 引言\n思维链提示显著提升了**复杂推理**能力。",
        format: "markdown" as const,
        anchor: { kind: "markdown" as const, startLine: 1, endLine: 2, blockType: "paragraph" as const, exact: "思维链提示" },
      },
      {
        id: "b-zh-2",
        ordinal: 1,
        text: "大语言模型在达到规模阈值后呈现出显著的涌现能力，例如 Codex 代码合成表现。",
        format: "markdown" as const,
        anchor: { kind: "markdown" as const, startLine: 4, endLine: 4, blockType: "paragraph" as const, exact: "涌现能力" },
      },
    ],
  };
  return {
    document: {
      id: "doc-1",
      sessionId: "session-1",
      rootNodeId: "session-1",
      attachmentId: "att-1",
      importTaskId: "imp-1",
      originalSnapshotId: originalContent.id,
      currentSnapshotId: currentContent.id,
      translationMode: "zh-CN",
      translationGeneration: 1,
      status: "ready",
      createdAt,
      updatedAt: createdAt,
    },
    currentContent,
    originalContent,
    translationTask: {
      id: "tr-1",
      documentId: "doc-1",
      sessionId: "session-1",
      sourceSnapshotId: originalContent.id,
      generation: 1,
      status: "completed",
      retryable: false,
      model: {
        purpose: "chat",
        provider: "test",
        model: "model",
        apiMode: "openai_chat_completions",
        configurationSource: "purpose_route",
        configurationVersion: 1,
      },
      completedBlockIds: ["b-zh-1", "b-zh-2"],
      translatedBlocks: [],
      glossary: [],
      progress: { completedBlocks: 2, totalBlocks: 2 },
      createdAt,
      updatedAt: createdAt,
    },
  };
}

let originalIO: typeof IntersectionObserver | undefined;

beforeEach(() => {
  MockIntersectionObserver.instances = [];
  originalIO = globalThis.IntersectionObserver;
  globalThis.IntersectionObserver = MockIntersectionObserver as unknown as typeof IntersectionObserver;
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: query === "(min-width: 961px)",
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })) as unknown as typeof window.matchMedia;
});

afterEach(() => {
  if (originalIO) globalThis.IntersectionObserver = originalIO;
  else Reflect.deleteProperty(globalThis, "IntersectionObserver");
  Reflect.deleteProperty(window, "matchMedia");
  localStorage.clear();
});

function emitObservedBlock(blockId: string, targetRect: DOMRectReadOnly, rootRect: DOMRectReadOnly) {
  for (const instance of MockIntersectionObserver.instances) {
    for (const el of instance.observed) {
      if (el.getAttribute("data-block-id") === blockId) {
        const overlap = Math.max(0, Math.min(targetRect.bottom, rootRect.bottom) - Math.max(targetRect.top, rootRect.top));
        act(() => {
          instance.emit({
            target: el,
            boundingClientRect: targetRect,
            rootBounds: rootRect,
            isIntersecting: overlap > 0,
            intersectionRatio: targetRect.height > 0 ? overlap / targetRect.height : 0,
          });
        });
      }
    }
  }
}

describe("DocumentOriginPeek 纯逻辑与迟滞死区", () => {
  it("纯文本上下文提取剥离 Markdown 语法并精准框定目标词（G12）", () => {
    const doc = makeTranslatedDocView();
    const block = doc.currentContent!.blocks[0]!;
    const blockText = doc.currentContent!.blocks[0]!.text;
    const startOffset = blockText.indexOf("复杂推理");
    const selection: ResearchSelectionRecord = {
      id: "sel-md",
      sessionId: "session-1",
      text: "复杂推理",
      status: "active",
      createdAt,
      updatedAt: createdAt,
      anchor: { kind: "snapshot", contentSnapshotId: "snap-zh", blockId: "b-zh-1", startOffset, endOffset: startOffset + 4, exact: "复杂推理" },
    };
    const excerpt = buildPlainContextExcerpt(selection, block);
    expect(excerpt.match).toBe("复杂推理");
    expect(excerpt.before).not.toContain("**");
    expect(excerpt.before).not.toContain("#");
    expect(excerpt.after).toContain("能力");
  });

  it("边缘迟滞死区防止临界抖动，并拒绝零尺寸隐藏元素", () => {
    const root = makeRect(0, 600);
    expect(evaluateBlockPositionWithHysteresis(makeRect(0, 0, 0), root, "in-view")).toBe("hidden");
    expect(evaluateBlockPositionWithHysteresis(makeRect(-120, -20), root, "in-view")).toBe("above");
    expect(evaluateBlockPositionWithHysteresis(makeRect(640, 720), root, "in-view")).toBe("below");
    // Leaving "above" requires clearly entering viewport past hysteresis (>=36px overlap), preventing 1px flicker:
    expect(evaluateBlockPositionWithHysteresis(makeRect(-70, 14), root, "above")).toBe("above");
    expect(evaluateBlockPositionWithHysteresis(makeRect(-40, 48), root, "above")).toBe("in-view");
    // Leaving "below" similarly requires >=36px reveal:
    expect(evaluateBlockPositionWithHysteresis(makeRect(586, 670), root, "below")).toBe("below");
    expect(evaluateBlockPositionWithHysteresis(makeRect(550, 640), root, "below")).toBe("in-view");
    // Ultra-short element (<12px tall) still exits "above"/"below" cleanly when fully inside viewport:
    expect(evaluateBlockPositionWithHysteresis(makeRect(100, 108), root, "above")).toBe("in-view");
  });
});

describe("方向性原文上下文小视窗与 ?sel= 语义拆分（D5 / G11 / G12）", () => {
  it("支持上方顶弹 ↑、下方底弹 ↓、视口内不弹仅脉冲、点击定位消失、点 × 关闭与切附件 Tab 禁弹", async () => {
    const user = userEvent.setup();
    const doc = makeTranslatedDocView();
    const rootNode = makeNode({ id: "session-1", sessionId: "session-1", displayName: "2201.11903v6.pdf" });
    const childNode = makeNode({
      id: "child-emergent",
      sessionId: "session-1",
      parentNodeId: "session-1",
      nodeKind: "focus",
      displayName: "涌现能力",
      originSelectionId: "sel-emergent",
    });
    const session = makeSession({ id: "session-1", title: "2201.11903v6.pdf", documentId: "doc-1" });
    const emergentBlockText = doc.currentContent!.blocks[1]!.text;
    const emergentStart = emergentBlockText.indexOf("涌现能力");
    const emergentSelection: ResearchSelectionRecord = {
      id: "sel-emergent",
      sessionId: "session-1",
      nodeId: "session-1",
      text: "涌现能力",
      status: "active",
      createdAt,
      updatedAt: createdAt,
      anchor: {
        kind: "snapshot",
        contentSnapshotId: "snap-zh",
        blockId: "b-zh-2",
        startOffset: emergentStart,
        endOffset: emergentStart + 4,
        exact: "涌现能力",
      },
    };
    const msgWithAtt = makeMessage({
      id: "m-att",
      role: "user",
      content: "查看补充材料",
      materialReferences: [
        { contentSnapshotId: "snap-extra", attachmentId: "att-extra", title: "附录.md", includedCharacters: 12, totalCharacters: 12 },
      ],
    });
    const api = {
      getAiConfiguration: vi.fn(async () => aiConfig()),
      getDocumentSession: vi.fn(async () => doc),
      getResearchNodeView: vi.fn(async (id: string) =>
        makeNodeView({
          node: id === "child-emergent" ? childNode : rootNode,
          session,
          childNodes: id === "session-1" ? [childNode] : [],
          messages: id === "child-emergent" ? [msgWithAtt] : [],
          tasks: [],
          attachments: [
            makeAttachment({
              id: "att-extra",
              sessionId: "session-1",
              fileName: "附录.md",
              mimeType: "text/markdown",
              status: "ready",
              importTaskId: "imp-extra",
              contentSnapshotId: "snap-extra",
            }),
          ],
        }),
      ),
      getResearchSessionNodeTree: vi.fn(async (): Promise<ResearchSessionNodeTreeItem[]> => [
        { node: rootNode, label: "2201.11903v6.pdf" },
        { node: childNode, label: "涌现能力", originText: "涌现能力" },
      ]),
      getResearchSelection: vi.fn(async () => emergentSelection),
      getResearchContent: vi.fn(async () => ({
        id: "snap-extra",
        sessionId: "session-1",
        attachmentId: "att-extra",
        title: "附录.md",
        mimeType: "text/markdown" as const,
        totalCharacters: 12,
        contentSource: "markdown_file" as const,
        createdAt,
        blocks: [{ id: "ext-1", ordinal: 0, text: "附录正文", anchor: { kind: "text" as const, startLine: 1, endLine: 1, exact: "附录正文" } }],
      })),
      listMemoryKnowledge: vi.fn(async () => []),
      getNodeMemoryOrigin: vi.fn(async () => null),
    } as unknown as ApiClient;

    let latestLocation = { pathname: "", search: "" };
    function LocationProbe() {
      const loc = useLocation();
      latestLocation = { pathname: loc.pathname, search: loc.search };
      return null;
    }

    render(
      <ServicesProvider services={{ api } as AppServices}>
        <MemoryRouter initialEntries={["/nodes/session-1/documents/doc-1"]}>
          <LocationProbe />
          <Routes>
            <Route element={<ResearchSessionWorkspace />}>
              <Route path="/nodes/:nodeId/documents/:documentId" element={null} />
              <Route path="/nodes/:nodeId" element={null} />
            </Route>
          </Routes>
        </MemoryRouter>
      </ServicesProvider>,
    );

    expect(await screen.findByText(/大语言模型在达到规模阈值后/)).toBeInTheDocument();
    expect(screen.queryByTestId("doc-origin-peek")).not.toBeInTheDocument();

    // 1) Enter child node -> target block BELOW viewport => bottom peek (`↓`)
    await user.click(within(screen.getByLabelText("当前会话节点树")).getByRole("button", { name: /涌现能力/ }));
    await waitFor(() => expect(latestLocation.pathname).toBe("/nodes/child-emergent"));
    await waitFor(() => expect(api.getResearchSelection).toHaveBeenCalledWith("session-1", "sel-emergent"));

    const rootRect = makeRect(0, 500);
    emitObservedBlock("b-zh-2", makeRect(620, 680), rootRect);

    const peekDown = await screen.findByTestId("doc-origin-peek");
    expect(peekDown).toHaveAttribute("data-peek-direction", "down");
    expect(peekDown).toHaveAttribute("data-peek-kind", "same");
    expect(peekDown).toHaveTextContent("↓");
    expect(peekDown).toHaveTextContent("涌现能力");
    // G12: strictly plain-text inside peek (no nested block-id, selection-mark, or term-marker)
    expect(peekDown.querySelector("[data-block-id], [data-selection-mark], [data-term-marker]")).toBeNull();

    // 2) Target block ABOVE viewport => top peek (`↑`)
    emitObservedBlock("b-zh-2", makeRect(-120, -40), rootRect);
    const peekUp = screen.getByTestId("doc-origin-peek");
    expect(peekUp).toHaveAttribute("data-peek-direction", "up");
    expect(peekUp).toHaveTextContent("↑");

    // 3) Click peek -> locks hidden & scrolls mark into view, stays gone once block enters viewport
    await user.click(peekUp.querySelector<HTMLButtonElement>(".doc-origin-peek__body")!);
    expect(screen.queryByTestId("doc-origin-peek")).not.toBeInTheDocument();
    emitObservedBlock("b-zh-2", makeRect(180, 240), rootRect);
    expect(screen.queryByTestId("doc-origin-peek")).not.toBeInTheDocument();

    // 4) Scroll block out of view again -> peek re-appears; switching to attachment tab hides peek cleanly
    emitObservedBlock("b-zh-2", makeRect(640, 700), rootRect);
    expect(await screen.findByTestId("doc-origin-peek")).toBeInTheDocument();
    await user.click(await screen.findByRole("link", { name: "附录.md" }));
    expect(await screen.findByTestId("attachment-split-reader")).toBeInTheDocument();
    expect(screen.queryByTestId("doc-origin-peek")).not.toBeInTheDocument();

    // Return to main document tab & dismiss peek with `×`
    await user.click(screen.getByRole("tab", { name: "主文档" }));
    emitObservedBlock("b-zh-2", makeRect(640, 700), rootRect);
    expect(await screen.findByTestId("doc-origin-peek")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "关闭原文出处提示" }));
    expect(screen.queryByTestId("doc-origin-peek")).not.toBeInTheDocument();

    // 5) Return to root via parent tab -> G11: URL MUST NOT contain `?sel=`, and if target is ALREADY in view -> NO peek, only in-place pulse!
    await user.click(document.querySelector<HTMLButtonElement>('[data-live-card="parent"] button')!);
    await waitFor(() => expect(latestLocation.pathname).toBe("/nodes/session-1/documents/doc-1"));
    expect(latestLocation.search).toBe("");

    emitObservedBlock("b-zh-2", makeRect(160, 220), rootRect);
    expect(screen.queryByTestId("doc-origin-peek")).not.toBeInTheDocument();
    const inPlaceMark = document.querySelector<HTMLElement>("article[data-content-kind='snapshot'] mark[data-selection-mark]");
    expect(inPlaceMark).not.toBeNull();
    expect(inPlaceMark).toHaveTextContent("涌现能力");
    expect(inPlaceMark).toHaveClass("is-return-flash");
  });

  it("跨语种（译文 ↔ 原文）保持当前语种并提示点击切换定位；仅过期历史快照点击打开左栏历史快照 Tab（D5 / G11）", async () => {
    const user = userEvent.setup();
    const doc = makeTranslatedDocView();
    const rootNode = makeNode({ id: "session-1", sessionId: "session-1", displayName: "2201.11903v6.pdf" });
    const enChild = makeNode({
      id: "child-en",
      sessionId: "session-1",
      parentNodeId: "session-1",
      nodeKind: "focus",
      displayName: "Codex (EN)",
      originSelectionId: "sel-en",
    });
    const oldChild = makeNode({
      id: "child-old",
      sessionId: "session-1",
      parentNodeId: "session-1",
      nodeKind: "focus",
      displayName: "旧版术语",
      originSelectionId: "sel-old",
    });
    const session = makeSession({ id: "session-1", title: "2201.11903v6.pdf", documentId: "doc-1" });

    const enSelection: ResearchSelectionRecord = {
      id: "sel-en",
      sessionId: "session-1",
      nodeId: "session-1",
      text: "Codex",
      status: "active",
      createdAt,
      updatedAt: createdAt,
      anchor: { kind: "snapshot", contentSnapshotId: "snap-en", blockId: "b-en-2", startOffset: 57, endOffset: 62, exact: "Codex" },
    };
    const oldSelection: ResearchSelectionRecord = {
      id: "sel-old",
      sessionId: "session-1",
      nodeId: "session-1",
      text: "旧版译法",
      status: "active",
      createdAt,
      updatedAt: createdAt,
      anchor: { kind: "snapshot", contentSnapshotId: "snap-v0", blockId: "b-v0-1", startOffset: 0, endOffset: 4, exact: "旧版译法" },
    };

    const api = {
      getAiConfiguration: vi.fn(async () => aiConfig()),
      getDocumentSession: vi.fn(async () => doc),
      getResearchNodeView: vi.fn(async (id: string) =>
        makeNodeView({
          node: id === "child-en" ? enChild : id === "child-old" ? oldChild : rootNode,
          session,
          childNodes: id === "session-1" ? [enChild, oldChild] : [],
          messages: [],
          tasks: [],
        }),
      ),
      getResearchSessionNodeTree: vi.fn(async (): Promise<ResearchSessionNodeTreeItem[]> => [
        { node: rootNode, label: "2201.11903v6.pdf" },
        { node: enChild, label: "Codex (EN)" },
        { node: oldChild, label: "旧版术语" },
      ]),
      getResearchSelection: vi.fn(async (_sid: string, selId: string) => (selId === "sel-old" ? oldSelection : enSelection)),
      getResearchContent: vi.fn(async () => ({
        id: "snap-v0",
        sessionId: "session-1",
        attachmentId: "att-1",
        title: "2201.11903v6.pdf",
        mimeType: "text/plain" as const,
        totalCharacters: 16,
        contentSource: "markdown_file" as const,
        createdAt,
        blocks: [{ id: "b-v0-1", ordinal: 0, text: "旧版译法示例段落。", anchor: { kind: "text" as const, startLine: 1, endLine: 1, exact: "旧版译法示例段落。" } }],
      })),
      listMemoryKnowledge: vi.fn(async () => []),
      getNodeMemoryOrigin: vi.fn(async () => null),
    } as unknown as ApiClient;

    render(
      <ServicesProvider services={{ api } as AppServices}>
        <MemoryRouter initialEntries={["/nodes/child-en"]}>
          <Routes>
            <Route element={<ResearchSessionWorkspace />}>
              <Route path="/nodes/:nodeId/documents/:documentId" element={null} />
              <Route path="/nodes/:nodeId" element={null} />
            </Route>
          </Routes>
        </MemoryRouter>
      </ServicesProvider>,
    );

    // Currently viewing translated Chinese (`译文`), while child originated from English (`snap-en`).
    expect(await screen.findByText(/大语言模型在达到规模阈值后/)).toBeInTheDocument();
    const modeGroup = screen.getByRole("radiogroup", { name: "正文显示模式" });
    expect(within(modeGroup).getByRole("radio", { name: "译文" })).toHaveAttribute("aria-checked", "true");

    // Counterpart block `b-zh-2` below viewport => cross-language peek without forcing displayMode switch or historical tab!
    emitObservedBlock("b-zh-2", makeRect(620, 680), makeRect(0, 500));
    const crossPeek = await screen.findByTestId("doc-origin-peek");
    expect(crossPeek).toHaveAttribute("data-peek-kind", "cross-language");
    expect(crossPeek).toHaveTextContent("源自原文，点击切换并定位");
    expect(screen.queryByRole("tab", { name: "历史版本快照" })).not.toBeInTheDocument();

    // Clicking cross-language peek switches to `原文` and highlights `Codex`!
    await user.click(within(crossPeek).getByRole("button", { name: /源自原文/ }));
    expect(await screen.findByText(/Large language models exhibit/)).toBeInTheDocument();
    expect(within(modeGroup).getByRole("radio", { name: "原文" })).toHaveAttribute("aria-checked", "true");
    expect(await screen.findByText("Codex", { selector: "mark[data-selection-mark]" })).toBeInTheDocument();

    // Now switch to child originating from expired historical snapshot `snap-v0`
    await user.click(within(screen.getByLabelText("当前会话节点树")).getByRole("button", { name: /旧版术语/ }));
    const histPeek = await screen.findByTestId("doc-origin-peek");
    expect(histPeek).toHaveAttribute("data-peek-kind", "historical");
    expect(histPeek).toHaveTextContent("源自早期正文版本，点击查看快照");

    // Clicking historical peek opens `[主文档 | 历史版本快照 ×]` tab in left pane!
    await user.click(within(histPeek).getByRole("button", { name: /源自早期正文版本/ }));
    const leftPane = screen.getByTestId("doc-reading-pane");
    expect(await within(leftPane).findByRole("tab", { name: "历史版本快照" })).toHaveAttribute("aria-selected", "true");
    expect(await within(leftPane).findByTestId("attachment-split-reader")).toHaveTextContent("旧版译法示例段落");
  });

  it("外部 ?sel= 在 fallback 与 version_mismatch 态均剥离参数，且剥离后不反抢 readingProgress 滚动（G11）", async () => {
    const doc = makeTranslatedDocView();
    doc.readingProgress = {
      documentId: "doc-1",
      sessionId: "session-1",
      snapshotId: "snap-zh",
      scrollTop: 480,
      updatedAt: createdAt,
    };
    const rootNode = makeNode({ id: "session-1", sessionId: "session-1", displayName: "2201.11903v6.pdf" });
    const session = makeSession({ id: "session-1", title: "2201.11903v6.pdf", documentId: "doc-1" });
    const missingBlockSelection: ResearchSelectionRecord = {
      id: "sel-fallback",
      sessionId: "session-1",
      nodeId: "session-1",
      text: "已不存在片段",
      status: "active",
      createdAt,
      updatedAt: createdAt,
      anchor: { kind: "snapshot", contentSnapshotId: "snap-zh", blockId: "block-gone", startOffset: 0, endOffset: 6, exact: "已不存在片段" },
    };

    const api = {
      getAiConfiguration: vi.fn(async () => aiConfig()),
      getDocumentSession: vi.fn(async () => doc),
      getResearchNodeView: vi.fn(async () => makeNodeView({ node: rootNode, session, messages: [], tasks: [] })),
      getResearchSessionNodeTree: vi.fn(async () => [{ node: rootNode, label: "2201.11903v6.pdf" }]),
      getResearchSelection: vi.fn(async () => missingBlockSelection),
      listMemoryKnowledge: vi.fn(async () => []),
      getNodeMemoryOrigin: vi.fn(async () => null),
    } as unknown as ApiClient;

    let latestSearch = "";
    function SearchProbe() {
      latestSearch = useLocation().search;
      return null;
    }

    render(
      <ServicesProvider services={{ api } as AppServices}>
        <MemoryRouter initialEntries={["/nodes/session-1/documents/doc-1?sel=sel-fallback"]}>
          <SearchProbe />
          <Routes>
            <Route element={<ResearchSessionWorkspace />}>
              <Route path="/nodes/:nodeId/documents/:documentId" element={null} />
            </Route>
          </Routes>
        </MemoryRouter>
      </ServicesProvider>,
    );

    expect(await screen.findByText(/大语言模型在达到规模阈值后/)).toBeInTheDocument();
    // Fallback banner appears AND ?sel= is stripped via replace!
    expect(await screen.findByText(/已不存在片段/)).toBeInTheDocument();
    await waitFor(() => expect(latestSearch).toBe(""));
    // Crucially: stripping ?sel= MUST NOT retroactively jump scrollTop to readingProgress (480)!
    const scroller = document.querySelector<HTMLElement>(".doc-reading-scroll")!;
    expect(scroller.scrollTop).toBe(0);
    // And user manual scroll stays untouched
    scroller.scrollTop = 125;
    fireEvent.scroll(scroller);
    expect(scroller.scrollTop).toBe(125);
  });

  it("删除文档解释子节点返回根卡时清空已删节点来源，不误弹小视窗；且 version_mismatch 态同样剥离 ?sel=", async () => {
    const user = userEvent.setup();
    const doc = makeTranslatedDocView();
    const rootNode = makeNode({ id: "session-1", sessionId: "session-1", displayName: "2201.11903v6.pdf" });
    const childNode = makeNode({
      id: "child-del",
      sessionId: "session-1",
      parentNodeId: "session-1",
      nodeKind: "focus",
      displayName: "待删节点",
      originSelectionId: "sel-del",
    });
    const session = makeSession({ id: "session-1", title: "2201.11903v6.pdf", documentId: "doc-1" });
    const blockText = doc.currentContent!.blocks[1]!.text;
    const start = blockText.indexOf("涌现能力");
    const delSelection: ResearchSelectionRecord = {
      id: "sel-del",
      sessionId: "session-1",
      nodeId: "session-1",
      text: "涌现能力",
      status: "active",
      createdAt,
      updatedAt: createdAt,
      anchor: { kind: "snapshot", contentSnapshotId: "snap-zh", blockId: "b-zh-2", startOffset: start, endOffset: start + 4, exact: "涌现能力" },
    };
    const oldSelection: ResearchSelectionRecord = {
      id: "sel-old-ver",
      sessionId: "session-1",
      nodeId: "session-1",
      text: "早期版本片段",
      status: "active",
      createdAt,
      updatedAt: createdAt,
      anchor: { kind: "snapshot", contentSnapshotId: "snap-legacy-v0", blockId: "b-legacy", startOffset: 0, endOffset: 6, exact: "早期版本片段" },
    };

    const api = {
      getAiConfiguration: vi.fn(async () => aiConfig()),
      getDocumentSession: vi.fn(async () => doc),
      getResearchNodeView: vi.fn(async (id: string) =>
        makeNodeView({
          node: id === "child-del" ? childNode : rootNode,
          session,
          childNodes: id === "session-1" ? [childNode] : [],
          messages: [],
          tasks: [],
        }),
      ),
      getResearchSessionNodeTree: vi.fn(async (): Promise<ResearchSessionNodeTreeItem[]> => [
        { node: rootNode, label: "2201.11903v6.pdf" },
        { node: childNode, label: "待删节点", originText: "涌现能力" },
      ]),
      getResearchSelection: vi.fn(async (_sid: string, selId: string) => (selId === "sel-old-ver" ? oldSelection : delSelection)),
      previewResearchNodeDeletion: vi.fn(async () => ({
        sessionId: "session-1",
        rootNodeId: "child-del",
        parentNodeId: "session-1",
        nodes: [{ id: "child-del", name: "待删节点", depth: 0 }],
        drilldownNodes: [],
        forkNodes: [],
      })),
      deleteResearchNodeSubtree: vi.fn(async () => ({
        sessionId: "session-1",
        parentNodeId: "session-1",
        nodes: [{ id: "child-del", name: "待删节点" }],
      })),
      listMemoryKnowledge: vi.fn(async () => []),
      getNodeMemoryOrigin: vi.fn(async () => null),
    } as unknown as ApiClient;

    let latestLoc = { pathname: "", search: "" };
    function LocProbe() {
      const loc = useLocation();
      latestLoc = { pathname: loc.pathname, search: loc.search };
      return null;
    }

    const first = render(
      <ServicesProvider services={{ api } as AppServices}>
        <MemoryRouter initialEntries={["/nodes/child-del"]}>
          <LocProbe />
          <Routes>
            <Route element={<ResearchSessionWorkspace />}>
              <Route path="/nodes/:nodeId/documents/:documentId" element={null} />
              <Route path="/nodes/:nodeId" element={null} />
            </Route>
          </Routes>
        </MemoryRouter>
      </ServicesProvider>,
    );

    expect(await screen.findByText(/大语言模型在达到规模阈值后/)).toBeInTheDocument();
    emitObservedBlock("b-zh-2", makeRect(620, 680), makeRect(0, 500));
    expect(await screen.findByTestId("doc-origin-peek")).toBeInTheDocument();

    // Delete child node -> returns to root and MUST NOT show a ghost origin peek for the deleted child!
    await user.click(screen.getByRole("button", { name: "删除节点" }));
    const confirmDialog = await screen.findByRole("alertdialog", { name: "永久删除节点" });
    await user.click(within(confirmDialog).getByRole("button", { name: "永久删除" }));

    await waitFor(() => expect(latestLoc.pathname).toBe("/nodes/session-1/documents/doc-1"));
    expect(latestLoc.search).toBe("");
    emitObservedBlock("b-zh-2", makeRect(620, 680), makeRect(0, 500));
    expect(screen.queryByTestId("doc-origin-peek")).not.toBeInTheDocument();
    first.unmount();

    // External ?sel= with version_mismatch strips ?sel= cleanly too (G11)
    render(
      <ServicesProvider services={{ api } as AppServices}>
        <MemoryRouter initialEntries={["/nodes/session-1/documents/doc-1?sel=sel-old-ver"]}>
          <LocProbe />
          <Routes>
            <Route element={<ResearchSessionWorkspace />}>
              <Route path="/nodes/:nodeId/documents/:documentId" element={null} />
            </Route>
          </Routes>
        </MemoryRouter>
      </ServicesProvider>,
    );

    expect(await screen.findByText(/正文已更新；来源位于早期正文版本/)).toBeInTheDocument();
    await waitFor(() => expect(latestLoc.search).toBe(""));
  });

  it("同会话内旧 ?sel=sel-A 保留高亮后，触发新 ?sel=sel-B 在异步加载完成前不会被旧状态提前剥离（P1-1）", async () => {
    const user = userEvent.setup();
    const doc = makeTranslatedDocView();
    const rootNode = makeNode({ id: "session-1", sessionId: "session-1", displayName: "2201.11903v6.pdf" });
    const session = makeSession({ id: "session-1", title: "2201.11903v6.pdf", documentId: "doc-1" });
    const blockText = doc.currentContent!.blocks[1]!.text;
    const startA = blockText.indexOf("涌现能力");
    const selA: ResearchSelectionRecord = {
      id: "sel-A",
      sessionId: "session-1",
      nodeId: "session-1",
      text: "涌现能力",
      status: "active",
      createdAt,
      updatedAt: createdAt,
      anchor: { kind: "snapshot", contentSnapshotId: "snap-zh", blockId: "b-zh-2", startOffset: startA, endOffset: startA + 4, exact: "涌现能力" },
    };
    const selB: ResearchSelectionRecord = {
      id: "sel-B",
      sessionId: "session-1",
      nodeId: "session-1",
      text: "Codex",
      status: "active",
      createdAt,
      updatedAt: createdAt,
      anchor: { kind: "snapshot", contentSnapshotId: "snap-zh", blockId: "b-zh-2", startOffset: blockText.indexOf("Codex"), endOffset: blockText.indexOf("Codex") + 5, exact: "Codex" },
    };

    let resolveSelB!: (value: ResearchSelectionRecord) => void;
    const api = {
      getAiConfiguration: vi.fn(async () => aiConfig()),
      getDocumentSession: vi.fn(async () => doc),
      getResearchNodeView: vi.fn(async () => makeNodeView({ node: rootNode, session, messages: [], tasks: [] })),
      getResearchSessionNodeTree: vi.fn(async () => [{ node: rootNode, label: "2201.11903v6.pdf" }]),
      getResearchSelection: vi.fn((_sid: string, selId: string) => {
        if (selId === "sel-A") return Promise.resolve(selA);
        return new Promise<ResearchSelectionRecord>((resolve) => {
          resolveSelB = resolve;
        });
      }),
      listMemoryKnowledge: vi.fn(async () => []),
      getNodeMemoryOrigin: vi.fn(async () => null),
    } as unknown as ApiClient;

    let latestSearch = "";
    function NavAndProbe() {
      const loc = useLocation();
      const nav = useNavigate();
      latestSearch = loc.search;
      return (
        <button type="button" onClick={() => nav("/nodes/session-1/documents/doc-1?sel=sel-B")}>
          跳到新选区B
        </button>
      );
    }

    render(
      <ServicesProvider services={{ api } as AppServices}>
        <MemoryRouter initialEntries={["/nodes/session-1/documents/doc-1?sel=sel-A"]}>
          <NavAndProbe />
          <Routes>
            <Route element={<ResearchSessionWorkspace />}>
              <Route path="/nodes/:nodeId/documents/:documentId" element={null} />
            </Route>
          </Routes>
        </MemoryRouter>
      </ServicesProvider>,
    );

    expect(await screen.findByText("涌现能力", { selector: "mark[data-selection-mark]" })).toBeInTheDocument();
    await waitFor(() => expect(latestSearch).toBe(""));

    // Navigate to ?sel=sel-B while sel-B is still in flight -> ?sel=sel-B MUST remain in URL!
    await user.click(screen.getByRole("button", { name: "跳到新选区B" }));
    expect(latestSearch).toBe("?sel=sel-B");
    expect(screen.queryByText("涌现能力", { selector: "mark[data-selection-mark]" })).not.toBeInTheDocument();

    // Once sel-B resolves, Codex highlights and THEN ?sel=sel-B strips cleanly!
    act(() => {
      resolveSelB(selB);
    });
    expect(await screen.findByText("Codex", { selector: "mark[data-selection-mark]" })).toBeInTheDocument();
    await waitFor(() => expect(latestSearch).toBe(""));
  });
});
