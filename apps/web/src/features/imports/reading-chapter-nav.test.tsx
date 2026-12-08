import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ResearchChapterAnchor, ResearchContentBlock } from "@clew/capture-contracts";
import { ReadingChapterNav, resolveChapterTarget } from "./ReadingChapterNav";

function stubMatchMedia(wide: boolean) {
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: query.includes("min-width: 900px") ? wide : false,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
}

const mountedRoots: HTMLElement[] = [];

afterEach(() => {
  Reflect.deleteProperty(window, "matchMedia");
  for (const element of mountedRoots.splice(0)) element.remove();
});

function defaultChapters(): ResearchChapterAnchor[] {
  return [
    { ordinal: 0, title: "绪论", blockOrdinal: 0 },
    { ordinal: 1, title: "方法与材料", blockOrdinal: 3 },
    { ordinal: 2, title: "结论", blockOrdinal: 7 },
  ];
}

function blocks(): ResearchContentBlock[] {
  return Array.from({ length: 10 }, (_, ordinal) => ({
    id: `block-${ordinal}`,
    ordinal,
    text: `块${ordinal}`,
    anchor: { kind: "text", startLine: ordinal + 1, endLine: ordinal + 1, exact: `块${ordinal}` },
  }));
}

function renderNav(chapters: ResearchChapterAnchor[] = defaultChapters(), options: { wide?: boolean } = {}) {
  const { wide = true } = options;
  stubMatchMedia(wide);
  const wrapper = document.createElement("div");
  mountedRoots.push(wrapper);
  document.body.appendChild(wrapper);
  const blocksRoot = document.createElement("div");
  wrapper.appendChild(blocksRoot);
  for (let ordinal = 0; ordinal < 10; ordinal += 1) {
    const section = document.createElement("section");
    section.dataset.blockId = `block-${ordinal}`;
    section.scrollIntoView = vi.fn();
    blocksRoot.appendChild(section);
  }
  const reactRoot = document.createElement("div");
  wrapper.appendChild(reactRoot);
  const view = render(
    <ReadingChapterNav chapters={chapters} snapshotId="snapshot-current" blocks={blocks()} reducedMotion />,
    { container: reactRoot },
  );
  return { view, container: wrapper };
}

describe("阅读单元本地规则章节导航", () => {
  it("优先校验稳定位置，并在位置失效时拒绝猜测其他块", () => {
    const currentBlocks = blocks();
    const stable = resolveChapterTarget(
      {
        ordinal: 1,
        title: "方法与材料",
        blockOrdinal: 7,
        location: {
          contentId: "block-7",
          bodyVersionId: "snapshot-current",
          sourceRange: { startOffset: 0, endOffset: 2 },
          exact: "块7",
        },
      },
      "snapshot-current",
      currentBlocks,
    );
    expect(stable).toEqual({ kind: "stable", blockId: "block-7", blockOrdinal: 7 });

    const stale = resolveChapterTarget(
      {
        ordinal: 1,
        title: "方法与材料",
        blockOrdinal: 3,
        location: {
          contentId: "block-7",
          bodyVersionId: "snapshot-old",
          sourceRange: { startOffset: 0, endOffset: 2 },
          exact: "块7",
        },
      },
      "snapshot-current",
      currentBlocks,
    );
    expect(stale).toEqual({ kind: "unavailable" });
  });

  it("宽屏默认展示紧凑左上角入口，展开后只呈本地原文结构目录且无 AI 重试", async () => {
    const user = userEvent.setup();
    const { container } = renderNav();
    const entry = screen.getByTestId("reading-chapter-entry");
    expect(entry).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByTestId("reading-chapter-nav")).not.toBeInTheDocument();

    await user.click(entry);
    const nav = screen.getByTestId("reading-chapter-nav");
    expect(nav).toHaveAttribute("data-chapter-source", "rule");
    expect(nav).toHaveTextContent("原文结构");
    expect(screen.queryByTestId("chapter-retry")).not.toBeInTheDocument();

    const item = within(nav).getByRole("button", { name: "方法与材料" });
    await user.click(item);
    const target = container.querySelector('[data-block-id="block-3"]') as HTMLElement;
    expect(target.scrollIntoView).toHaveBeenCalled();
  });

  it("窄屏点击入口展开目录，Escape 关闭并归还焦点", async () => {
    const user = userEvent.setup();
    renderNav(defaultChapters(), { wide: false });
    const entry = screen.getByTestId("reading-chapter-entry");
    expect(entry).toHaveAttribute("aria-expanded", "false");

    await user.click(entry);
    const nav = screen.getByTestId("reading-chapter-nav");
    expect(within(nav).getByRole("button", { name: "方法与材料" })).toBeInTheDocument();
    await user.keyboard("{Escape}");
    expect(screen.queryByTestId("reading-chapter-nav")).not.toBeInTheDocument();
    expect(entry).toHaveFocus();
  });

  it("窄屏点击章节滚动并自动关闭浮层，无章节时不渲染入口", async () => {
    const user = userEvent.setup();
    const { container, view } = renderNav(defaultChapters(), { wide: false });
    await user.click(screen.getByTestId("reading-chapter-entry"));
    await user.click(screen.getByRole("button", { name: "绪论" }));
    expect(screen.queryByTestId("reading-chapter-nav")).not.toBeInTheDocument();
    const target = container.querySelector('[data-block-id="block-0"]') as HTMLElement;
    expect(target.scrollIntoView).toHaveBeenCalled();
    view.unmount();

    renderNav([]);
    expect(screen.queryByTestId("reading-chapter-entry")).not.toBeInTheDocument();
  });

  it("在外部 textarea/input 敲空格或点击非阅读容器元素时，不触发左文档章节 getBoundingClientRect 回流", async () => {
    const user = userEvent.setup();
    stubMatchMedia(true);
    const wrapper = document.createElement("div");
    mountedRoots.push(wrapper);
    document.body.appendChild(wrapper);

    const scrollContainer = document.createElement("div");
    vi.spyOn(scrollContainer, "getBoundingClientRect").mockReturnValue({
      top: 0,
      bottom: 600,
      left: 0,
      right: 400,
      width: 400,
      height: 600,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect);
    const blocksRoot = document.createElement("div");
    scrollContainer.appendChild(blocksRoot);
    wrapper.appendChild(scrollContainer);

    const blockSpies: ReturnType<typeof vi.spyOn>[] = [];
    for (let ordinal = 0; ordinal < 10; ordinal += 1) {
      const section = document.createElement("section");
      section.dataset.blockId = `block-${ordinal}`;
      section.scrollIntoView = vi.fn();
      blocksRoot.appendChild(section);
      blockSpies.push(vi.spyOn(section, "getBoundingClientRect").mockReturnValue({
        top: ordinal * 100,
        bottom: ordinal * 100 + 80,
        left: 0,
        right: 400,
        width: 400,
        height: 80,
        x: 0,
        y: ordinal * 100,
        toJSON: () => ({}),
      } as DOMRect));
    }

    const externalTextarea = document.createElement("textarea");
    const externalButton = document.createElement("button");
    wrapper.appendChild(externalTextarea);
    wrapper.appendChild(externalButton);

    const reactRoot = document.createElement("div");
    wrapper.appendChild(reactRoot);
    render(
      <ReadingChapterNav
        chapters={defaultChapters()}
        snapshotId="snapshot-current"
        blocks={blocks()}
        reducedMotion
        scrollContainerRef={{ current: scrollContainer }}
        scopeRef={{ current: blocksRoot }}
      />,
      { container: reactRoot },
    );

    // Click chapter "结论" to activate stickyOrdinal.
    await user.click(screen.getByTestId("reading-chapter-entry"));
    await user.click(screen.getByRole("button", { name: "结论" }));

    for (const spy of blockSpies) spy.mockClear();
    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      cb(0);
      return 1;
    });

    try {
      externalTextarea.focus();
      fireEvent.keyDown(externalTextarea, { key: " " });
      fireEvent.keyDown(externalTextarea, { key: "ArrowDown" });
      fireEvent.pointerDown(externalTextarea);
      fireEvent.pointerDown(externalButton);
      fireEvent.keyDown(externalButton, { key: " " });

      for (const spy of blockSpies) {
        expect(spy).not.toHaveBeenCalled();
      }

      // Clicking inside the reading container releases stickyOrdinal and recalculates normally.
      fireEvent.pointerDown(blocksRoot);
      expect(blockSpies[0]).toHaveBeenCalled();
    } finally {
      rafSpy.mockRestore();
    }
  });
});
