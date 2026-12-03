import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ComposerExtraContext, type ComposerMaterialItem } from "./ComposerExtraContext";
import type { CitationDraft } from "../selection/useSelectionCitation";

function makeItem(index: number, overrides: Partial<ComposerMaterialItem> = {}): ComposerMaterialItem {
  return {
    attachmentId: `att-${index}`,
    contentSnapshotId: `snap-${index}`,
    taskId: `task-${index}`,
    title: `资料_${index}.md`,
    mimeType: "text/markdown",
    sizeBytes: 24 * 1024,
    status: "ready",
    ...overrides,
  };
}

function makeCitation(index: number, overrides: Partial<CitationDraft> = {}): CitationDraft {
  return {
    id: `cite-${index}`,
    selectionId: `sel-${index}`,
    sourceNodeId: "node-1",
    sourceTitle: "系统回答",
    text: `第 ${index} 条引用摘录`,
    question: index === 1 ? "请解释收敛条件" : "",
    status: "ready",
    anchor: {
      kind: "message",
      messageId: "msg-1",
      blockOrdinal: 0,
      startOffset: 0,
      endOffset: 8,
      exact: `第 ${index} 条引用摘录`,
    },
    ...overrides,
  };
}

describe("ComposerExtraContext", () => {
  it("最多 5 份附件直接呈扇面卡展示，支持悬浮提示、点击预览与单卡移除", async () => {
    const user = userEvent.setup();
    const onPreview = vi.fn();
    const onRemove = vi.fn();
    const materials = [
      makeItem(1, { title: "论文.pdf", mimeType: "application/pdf" }),
      makeItem(2, { title: "表格.xlsx", mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }),
      makeItem(3, { title: "笔记.md" }),
    ];

    render(
      <ComposerExtraContext
        materials={materials}
        citations={[]}
        onPreviewMaterial={onPreview}
        onRemoveMaterial={onRemove}
      />,
    );

    const deck = screen.getByTestId("material-fan-deck");
    expect(within(deck).queryByRole("button", { name: /查看全部/ })).not.toBeInTheDocument();

    const pdfBtn = screen.getByRole("button", { name: "预览材料 论文.pdf" });
    fireEvent.mouseEnter(pdfBtn);
    const tip = await screen.findByRole("tooltip");
    expect(tip).toHaveTextContent("论文.pdf");
    expect(deck.contains(tip)).toBe(false);

    await user.click(pdfBtn);
    expect(onPreview).toHaveBeenCalledWith("snap-1", "论文.pdf");

    await user.click(screen.getByRole("button", { name: "移除材料 表格.xlsx" }));
    expect(onRemove).toHaveBeenCalledWith(expect.objectContaining({ title: "表格.xlsx" }));
  });

  it("超过 5 份附件折叠为 +N 清单浮层，且每行提供独立删除或取消按钮", async () => {
    const user = userEvent.setup();
    const onRemove = vi.fn();
    const onRetry = vi.fn();
    const onClearAll = vi.fn();
    const onPreview = vi.fn();
    const materials = [
      makeItem(1, { title: "ESL_Ch3.pdf", mimeType: "application/pdf" }),
      makeItem(2, { title: "SVD_Notes.md" }),
      makeItem(3, { title: "Lecture.docx" }),
      makeItem(4, { title: "Grid.xlsx" }),
      makeItem(5, { title: "Draft_5.md" }),
      makeItem(6, { title: "解析中.txt", contentSnapshotId: undefined, status: "running" }),
      makeItem(7, { title: "失败文档.pdf", contentSnapshotId: undefined, mimeType: "application/pdf", status: "failed" }),
    ];

    render(
      <ComposerExtraContext
        materials={materials}
        citations={[]}
        onPreviewMaterial={onPreview}
        onRetryMaterial={onRetry}
        onRemoveMaterial={onRemove}
        onClearMaterials={onClearAll}
      />,
    );

    const moreTrigger = screen.getByRole("button", { name: "查看全部 7 份已加入材料" });
    expect(moreTrigger).toHaveTextContent("+3");
    await user.click(moreTrigger);

    const dialog = await screen.findByRole("dialog", { name: "已加入对话的材料列表" });
    expect(dialog).toHaveTextContent("已加入材料（7）");

    // 显式单条移除/取消按钮覆盖已就绪、解析中与失败条目
    const removeReady = within(dialog).getByRole("button", { name: "移除材料 Draft_5.md" });
    const cancelRunning = within(dialog).getByRole("button", { name: "取消导入 解析中.txt" });
    const retryFailed = within(dialog).getByRole("button", { name: "重试导入 失败文档.pdf" });

    await user.click(removeReady);
    expect(onRemove).toHaveBeenCalledWith(expect.objectContaining({ title: "Draft_5.md" }));

    await user.click(cancelRunning);
    expect(onRemove).toHaveBeenCalledWith(expect.objectContaining({ title: "解析中.txt" }));

    await user.click(retryFailed);
    expect(onRetry).toHaveBeenCalledWith(expect.objectContaining({ title: "失败文档.pdf" }));

    await user.click(within(dialog).getByRole("button", { name: "全部移除" }));
    expect(onClearAll).toHaveBeenCalledTimes(1);
  });

  it("引用折叠胶囊随材料扇面向右让位，可展开审阅、跳转并清空", async () => {
    const user = userEvent.setup();
    const onJump = vi.fn();
    const onRemoveCitationCard = vi.fn();
    const onClearAllCitations = vi.fn();

    render(
      <ComposerExtraContext
        materials={[makeItem(1)]}
        citations={[makeCitation(1), makeCitation(2)]}
        onJumpToCitation={onJump}
        onRemoveCitationCard={onRemoveCitationCard}
        onRetryCitation={vi.fn()}
        onClearAllCitations={onClearAllCitations}
      />,
    );

    const topLeft = screen.getByTestId("material-fan-deck").parentElement!;
    expect(topLeft.children[0]).toBe(screen.getByTestId("material-fan-deck"));
    const citePill = screen.getByRole("button", { name: /查看 2 条引用/ });
    expect(topLeft.contains(citePill)).toBe(true);

    await user.click(citePill);
    const dialog = await screen.findByRole("dialog", { name: "已引用内容" });
    expect(dialog).toHaveTextContent("第 1 条引用摘录");
    expect(dialog).toHaveTextContent("请解释收敛条件");

    await user.click(within(dialog).getByRole("button", { name: "定位并编辑引用 1" }));
    expect(onJump).toHaveBeenCalledWith("cite-1");

    await user.click(screen.getByRole("button", { name: "移除全部引用" }));
    expect(onClearAllCitations).toHaveBeenCalledTimes(1);
  });
});
