import { useState } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import {
  ConfirmDialog,
  Dialog,
  PageHeader,
  SegmentedControl,
  Select,
  StatusBadge,
  Switch,
} from "./index";

describe("Stage 2.5 S0 共享 UI 基础件", () => {
  it("Dialog 支持可关闭与不可关闭模式，且 Select 按 Escape 只收起下拉不关闭外层弹窗", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();

    function Harness({ dismissible }: { dismissible: boolean }) {
      const [val, setVal] = useState("");
      return (
        <Dialog open dismissible={dismissible} title="测试弹窗" onClose={onClose}>
          <Select
            ariaLabel="角色下拉"
            value={val}
            options={[
              { value: "", label: "未选择" },
              { value: "eng", label: "软件工程师", group: "技术" },
              { value: "design", label: "设计师", group: "创作" },
            ]}
            onChange={setVal}
          />
        </Dialog>
      );
    }

    const view = render(<Harness dismissible />);
    const combo = screen.getByRole("combobox", { name: "角色下拉" });
    await user.click(combo);
    expect(screen.getByRole("listbox")).toBeVisible();

    // 按一次 Escape 只关闭下拉菜单，不关闭外层 Dialog
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();

    // 再按一次 Escape 关闭外层可关闭 Dialog
    await user.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledTimes(1);

    // 不可关闭模式下，Escape 与遮罩点击均不触发关闭，且不显示关闭按钮
    onClose.mockClear();
    view.rerender(<Harness dismissible={false} />);
    expect(screen.queryByRole("button", { name: "关闭弹窗" })).not.toBeInTheDocument();
    await user.keyboard("{Escape}");
    const scrim = document.querySelector(".clew-ui-dialog-scrim")!;
    fireEvent.mouseDown(scrim);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("ConfirmDialog 提供 alertdialog 语义并区分取消与危险确认", async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    render(
      <ConfirmDialog
        open
        title="彻底删除会话"
        description="删除后无法恢复。"
        confirmLabel="彻底删除"
        onConfirm={onConfirm}
        onCancel={onCancel}
      />,
    );
    expect(screen.getByRole("alertdialog", { name: "彻底删除会话" })).toBeVisible();
    await user.click(screen.getByRole("button", { name: "彻底删除" }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole("button", { name: "取消" }));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("SegmentedControl、Switch、StatusBadge 与 PageHeader 正常渲染并响应交互", async () => {
    const user = userEvent.setup();
    const onMode = vi.fn();
    const onToggle = vi.fn();
    render(
      <div>
        <PageHeader
          eyebrow="资料整理"
          title="标记与笔记"
          lead="管理所有已保存的阅读摘录。"
          actions={<StatusBadge tone="accent" dot>5 条</StatusBadge>}
          tabs={
            <SegmentedControl
              ariaLabel="风格"
              value="default"
              options={[
                { value: "default", label: "默认" },
                { value: "concise", label: "简洁" },
              ]}
              onChange={onMode}
            />
          }
        />
        <Switch ariaLabel="开启概念弱标记" checked={false} onChange={onToggle} />
      </div>,
    );

    expect(screen.getByRole("heading", { level: 1, name: "标记与笔记" })).toBeVisible();
    expect(screen.getByText("5 条")).toBeVisible();

    await user.click(screen.getByRole("radio", { name: "简洁" }));
    expect(onMode).toHaveBeenCalledWith("concise");

    await user.click(screen.getByRole("switch", { name: "开启概念弱标记" }));
    expect(onToggle).toHaveBeenCalledWith(true);
  });
});
