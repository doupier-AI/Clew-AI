// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { SiteFooter } from "./SiteFooter";

afterEach(cleanup);

describe("SiteFooter 与《使用说明与隐私提示》弹窗", () => {
  it("渲染页脚隐私提示按钮，点击打开零外链弹窗并支持关闭与 Escape 退出", () => {
    render(<SiteFooter icpNumber="京ICP备2026000001号" />);

    const trigger = screen.getByRole("button", { name: "使用说明与隐私提示" });
    expect(trigger).toBeTruthy();

    fireEvent.click(trigger);

    const dialog = screen.getByRole("dialog", { name: "使用说明与隐私提示" });
    expect(dialog).toBeTruthy();
    expect(dialog.textContent).toContain("直至你主动删除或注销账号");
    expect(dialog.textContent).toContain("90 天");
    expect(dialog.textContent).toContain("永久注销账号");
    expect(dialog.textContent).toContain("高敏感个人隐私信息");
    // 弹窗内部零外链
    expect(dialog.querySelectorAll("a").length).toBe(0);

    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "使用说明与隐私提示" })).toBeNull();

    // 重新打开并通过「我知道了」按钮关闭
    fireEvent.click(trigger);
    expect(screen.getByRole("dialog", { name: "使用说明与隐私提示" })).toBeTruthy();
    expect(document.querySelector(".privacy-notice-scrim")).toBeTruthy();
    // 模拟 SettingsModal 的 Escape 守卫：当 .privacy-notice-scrim 打开时父级设置弹窗不得同时关闭
    let parentClosed = false;
    const parentEscapeGuard = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (document.querySelector(".clew-dialog-backdrop, .model-picker-menu, .privacy-notice-scrim")) return;
      parentClosed = true;
    };
    window.addEventListener("keydown", parentEscapeGuard);
    try {
      fireEvent.keyDown(window, { key: "Escape" });
      expect(parentClosed).toBe(false);
      expect(screen.queryByRole("dialog", { name: "使用说明与隐私提示" })).toBeNull();
    } finally {
      window.removeEventListener("keydown", parentEscapeGuard);
    }

    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("button", { name: "我知道了" }));
    expect(screen.queryByRole("dialog", { name: "使用说明与隐私提示" })).toBeNull();
  });
});
