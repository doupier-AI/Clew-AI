import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MarkNoteEditor, MARK_AUTO_COLLAPSE_MS } from "./MarkNoteEditor";

const RECT = { top: 200, bottom: 220, left: 100, right: 300 };

function renderEditor(props: {
  onAutoCollapse?: () => void;
  onSaveNote?: (note: string) => void;
  existingNote?: Promise<{ note?: string } | null>;
} = {}) {
  return render(
    <MarkNoteEditor
      rect={RECT}
      selectedText="本地优先会先把输入保存在本机"
      onAutoCollapse={props.onAutoCollapse ?? vi.fn()}
      onSaveNote={props.onSaveNote ?? vi.fn()}
      existingNote={props.existingNote}
    />,
  );
}

describe("MarkNoteEditor（修订二 #12）", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("展开为输入框：选区原文作浅色占位提示，输入值初始为空", () => {
    renderEditor();
    const input = screen.getByTestId("mark-note-input");
    expect(input).toHaveAttribute("placeholder", "本地优先会先把输入保存在本机");
    expect(input).toHaveValue("");
    expect(screen.getByTestId("mark-note-editor")).toHaveTextContent("已标记");
  });

  it("出现后自动聚焦输入框，不会在键盘用户输入时自动收起", () => {
    const onAutoCollapse = vi.fn();
    renderEditor({ onAutoCollapse });

    act(() => {
      vi.advanceTimersByTime(MARK_AUTO_COLLAPSE_MS * 5);
    });
    expect(screen.getByTestId("mark-note-input")).toHaveFocus();
    expect(onAutoCollapse).not.toHaveBeenCalled();
  });

  it("聚焦输入框取消计时，并锁定为 fixed 视口坐标", () => {
    const onAutoCollapse = vi.fn();
    renderEditor({ onAutoCollapse });

    fireEvent.focus(screen.getByTestId("mark-note-input"));
    act(() => {
      vi.advanceTimersByTime(MARK_AUTO_COLLAPSE_MS * 5);
    });
    expect(onAutoCollapse).not.toHaveBeenCalled();
    expect(screen.getByTestId("mark-note-editor").style.position).toBe("fixed");
  });

  it("已锁定的编辑器在视口缩小时重新钳制，不会推出边界", () => {
    Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 800 });
    Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: 800 });
    renderEditor();
    const editor = screen.getByTestId("mark-note-editor");
    vi.spyOn(editor, "getBoundingClientRect").mockReturnValue({ top: 600, left: 600, width: 240, height: 40 } as DOMRect);
    fireEvent.focus(screen.getByTestId("mark-note-input"));
    Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 320 });
    Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: 500 });
    fireEvent(window, new Event("resize"));
    expect(Number.parseFloat(editor.style.top)).toBeLessThanOrEqual(452);
    expect(Number.parseFloat(editor.style.left)).toBeLessThanOrEqual(72);
    expect(Number.parseFloat(editor.style.top)).toBeGreaterThanOrEqual(8);
    expect(Number.parseFloat(editor.style.left)).toBeGreaterThanOrEqual(8);
  });

  it("点击编辑器以外区域：以当前笔记内容保存并关闭", () => {
    const onSaveNote = vi.fn();
    renderEditor({ onSaveNote });

    fireEvent.change(screen.getByTestId("mark-note-input"), { target: { value: "这一段要反复验证" } });
    fireEvent.pointerDown(document.body);
    expect(onSaveNote).toHaveBeenCalledTimes(1);
    expect(onSaveNote).toHaveBeenCalledWith("这一段要反复验证");
  });

  it("空笔记同样触发保存回调（页面按纯标记处理，不再请求更新）", () => {
    const onSaveNote = vi.fn();
    renderEditor({ onSaveNote });

    fireEvent.pointerDown(document.body);
    expect(onSaveNote).toHaveBeenCalledWith("");
  });

  it("编辑器内部的 pointerdown 不触发保存", () => {
    const onSaveNote = vi.fn();
    renderEditor({ onSaveNote });

    fireEvent.pointerDown(screen.getByTestId("mark-note-input"));
    expect(onSaveNote).not.toHaveBeenCalled();
  });

  it("Escape 保存当前笔记，由页面关闭编辑器并归还焦点", () => {
    const onAutoCollapse = vi.fn();
    const onSaveNote = vi.fn();
    renderEditor({ onAutoCollapse, onSaveNote });

    fireEvent.focus(screen.getByTestId("mark-note-input"));
    fireEvent.keyDown(screen.getByTestId("mark-note-input"), { key: "Escape" });
    act(() => {
      vi.advanceTimersByTime(MARK_AUTO_COLLAPSE_MS * 5);
    });
    expect(screen.getByTestId("mark-note-editor")).toBeInTheDocument();
    expect(onAutoCollapse).not.toHaveBeenCalled();
    expect(onSaveNote).toHaveBeenCalledWith("");
  });

  it("重复标记：既有笔记解析完成后回填输入框", async () => {
    renderEditor({ existingNote: Promise.resolve({ note: "上次留下的笔记" }) });
    await act(async () => {});
    expect(screen.getByTestId("mark-note-input")).toHaveValue("上次留下的笔记");
  });

  it("重复标记：用户已动手输入时既有笔记不覆盖", async () => {
    const existing = new Promise<{ note?: string } | null>(() => {});
    renderEditor({ existingNote: existing });
    fireEvent.change(screen.getByTestId("mark-note-input"), { target: { value: "新写的" } });
    await act(async () => {});
    expect(screen.getByTestId("mark-note-input")).toHaveValue("新写的");
  });

  it("触屏粗指针环境挂载不抢占软键盘焦点，且外部触控滑动滚动不误关闭编辑器", () => {
    const originalMatchMedia = window.matchMedia;
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: vi.fn((query: string) => ({
        matches: query.includes("coarse"),
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    });
    const onSaveNote = vi.fn();
    const onAutoCollapse = vi.fn();
    try {
      renderEditor({ onSaveNote, onAutoCollapse });
      expect(screen.getByTestId("mark-note-input")).not.toHaveFocus();

      // 触控按在外部并拖动 > 8px（模拟页面滚动）：pointerup 后不应关闭
      fireEvent.pointerDown(document.body, { pointerType: "touch", pointerId: 11, clientX: 50, clientY: 100 });
      fireEvent.pointerMove(document.body, { pointerType: "touch", pointerId: 11, clientX: 50, clientY: 140 });
      fireEvent.pointerUp(document.body, { pointerType: "touch", pointerId: 11, clientX: 50, clientY: 140 });
      expect(onSaveNote).not.toHaveBeenCalled();

      // 触摸编辑器内部（如准备点击保存）应阻止 1 秒自动收起
      fireEvent.pointerDown(screen.getByTestId("mark-note-editor"), { pointerType: "touch", pointerId: 12, clientX: 120, clientY: 200 });
      act(() => {
        vi.advanceTimersByTime(MARK_AUTO_COLLAPSE_MS * 2);
      });
      expect(onAutoCollapse).not.toHaveBeenCalled();

      // 外部纯轻点（移动 <= 8px）：触发保存关闭
      fireEvent.pointerDown(document.body, { pointerType: "touch", pointerId: 13, clientX: 20, clientY: 20 });
      fireEvent.pointerUp(document.body, { pointerType: "touch", pointerId: 13, clientX: 22, clientY: 21 });
      expect(onSaveNote).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(window, "matchMedia", { configurable: true, value: originalMatchMedia });
    }
  });

  it("移动端 visualViewport 因软键盘缩窄时重新钳制 fixed 位置", () => {
    const originalVisualViewport = window.visualViewport;
    let vvHeight = 800;
    const listeners = new Map<string, Set<() => void>>();
    const mockVisualViewport = {
      get width() { return 390; },
      get height() { return vvHeight; },
      offsetLeft: 0,
      offsetTop: 0,
      addEventListener: (type: string, cb: () => void) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(cb);
      },
      removeEventListener: (type: string, cb: () => void) => {
        listeners.get(type)?.delete(cb);
      },
    };
    Object.defineProperty(window, "visualViewport", { configurable: true, value: mockVisualViewport });
    try {
      renderEditor();
      const editor = screen.getByTestId("mark-note-editor");
      vi.spyOn(editor, "getBoundingClientRect").mockReturnValue({ top: 620, left: 60, width: 220, height: 40 } as DOMRect);
      fireEvent.focus(screen.getByTestId("mark-note-input"));
      vvHeight = 420;
      act(() => {
        for (const cb of listeners.get("resize") ?? []) cb();
      });
      expect(Number.parseFloat(editor.style.top)).toBeLessThanOrEqual(420 - 40 - 8);
    } finally {
      Object.defineProperty(window, "visualViewport", { configurable: true, value: originalVisualViewport });
    }
  });
});
