import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApiClient } from "../../api/client";
import { clearRadialEntries } from "../../app/radial-view-transition";
import { ServicesProvider, type AppServices } from "../../app/services";
import { KnowledgePage } from "../../features/memory/KnowledgePage";
import { AppShell } from "./AppShell";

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

function LocationEcho({ label }: { label: string }) {
  const location = useLocation();
  return <p>{label}:{location.pathname}</p>;
}

function renderShell(initialEntry = "/") {
  const services = {
    api: {
      listResearchSessions: async () => [],
      listProjects: async () => [],
      listMemoryKnowledge: async () => [],
      getKnowledgeCloud: async () => ({ status: "ready", groups: [], nodes: [], links: [] }),
    } as unknown as ApiClient,
    connectTaskEvents: vi.fn(),
  } as unknown as AppServices;
  return render(
    <ServicesProvider services={services}>
      <MemoryRouter initialEntries={[initialEntry]}>
        <Routes>
          <Route element={<AppShell />}>
            <Route index element={<p>主页内容</p>} />
            <Route path="nodes/:nodeId" element={<LocationEcho label="会话内容" />} />
            <Route path="map" element={<LocationEcho label="图谱内容" />} />
            <Route path="knowledge" element={<KnowledgePage />} />
          </Route>
        </Routes>
      </MemoryRouter>
    </ServicesProvider>,
  );
}

afterEach(() => {
  Reflect.deleteProperty(window, "matchMedia");
  localStorage.clear();
  clearRadialEntries();
});

describe("AppShell 正式 DirectChat 壳层", () => {
  it("宽屏显示固定深石墨会话侧栏、跳转链接、脑云球与主内容", async () => {
    stubMatchMedia(true);
    renderShell();

    expect(await screen.findByRole("complementary", { name: "会话列表" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "跳到主要内容" })).toHaveAttribute("href", "#main-content");
    expect(screen.getByText("主页内容")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "打开三维脑云" })).toHaveAttribute("href", "/knowledge");
    expect(screen.queryByRole("button", { name: "打开会话列表" })).not.toBeInTheDocument();
  });

  it("正式壳层开放底栏五图标工具入口及归档/设置分组菜单", async () => {
    stubMatchMedia(true);
    const user = userEvent.setup();
    renderShell("/nodes/node-1");

    expect(await screen.findByRole("link", { name: "研究图谱" })).toHaveAttribute("href", "/map");
    expect(screen.getByRole("link", { name: "标记与笔记" })).toHaveAttribute("href", "/marks");
    expect(screen.getByRole("link", { name: "Token 与运行记录" })).toHaveAttribute("href", "/run-records");

    await user.click(screen.getByRole("button", { name: "归档与回收站" }));
    expect(screen.getByRole("menuitem", { name: "已归档" })).toHaveAttribute("href", "/archive");
    expect(screen.getByRole("menuitem", { name: "回收站" })).toHaveAttribute("href", "/trash");

    expect(screen.getByRole("link", { name: "设置" })).toHaveAttribute("href", "/settings/personalization");
    expect(screen.queryByText(/语义搜索|临时融合|深度研究/)).not.toBeInTheDocument();
  });

  it("窄屏渲染轻薄移动顶栏与可见会话侧栏入口按钮，支持点击/右滑打开及左滑/Escape 关闭并归还焦点", async () => {
    stubMatchMedia(false);
    const user = userEvent.setup();
    renderShell();

    const toggle = screen.getByRole("button", { name: "打开会话列表" });
    expect(toggle).toHaveClass("mobile-app-bar__menu");
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("complementary", { name: "会话列表" })).not.toBeInTheDocument();

    fireEvent.touchStart(window, { touches: [{ clientX: 12, clientY: 220 }] });
    fireEvent.touchEnd(window, { changedTouches: [{ clientX: 84, clientY: 226 }] });
    expect(await screen.findByRole("complementary", { name: "会话列表" })).toBeInTheDocument();
    expect(toggle).toHaveAttribute("aria-expanded", "true");

    fireEvent.touchStart(window, { touches: [{ clientX: 180, clientY: 220 }] });
    fireEvent.touchEnd(window, { changedTouches: [{ clientX: 72, clientY: 222 }] });
    expect(screen.queryByRole("complementary", { name: "会话列表" })).not.toBeInTheDocument();
    expect(toggle).toHaveFocus();

    await user.click(toggle);
    expect(await screen.findByRole("complementary", { name: "会话列表" })).toBeInTheDocument();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("complementary", { name: "会话列表" })).not.toBeInTheDocument();
    expect(toggle).toHaveFocus();
  });

  it("窄屏在 /map 与 /knowledge 沉浸页不渲染移动顶栏", async () => {
    stubMatchMedia(false);
    const mapView = renderShell("/map");
    expect(await screen.findByText("图谱内容:/map")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "打开会话列表" })).not.toBeInTheDocument();
    mapView.unmount();

    renderShell("/knowledge");
    expect(await screen.findByRole("heading", { name: "脑云" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "打开会话列表" })).not.toBeInTheDocument();
  });

  it("脑云球在工作区与 /knowledge 间常驻不卸载并支持双向进出与 Esc 退出，在 /map 隐藏", async () => {
    stubMatchMedia(true);
    const user = userEvent.setup();
    renderShell("/nodes/node-42");

    expect(await screen.findByText("会话内容:/nodes/node-42")).toBeInTheDocument();
    const orbBefore = screen.getByRole("link", { name: "打开三维脑云" });
    expect(orbBefore).toBeInTheDocument();

    await user.click(orbBefore);
    expect(await screen.findByRole("heading", { name: "脑云" })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "返回聊天" })).not.toBeInTheDocument();
    const orbInKnowledge = screen.getByRole("link", { name: "退出三维脑云" });
    expect(orbInKnowledge).toBe(orbBefore);
    expect(orbInKnowledge).toHaveAttribute("href", "/nodes/node-42");

    await user.click(orbInKnowledge);
    expect(await screen.findByText("会话内容:/nodes/node-42")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "打开三维脑云" })).toBe(orbBefore);

    // 再次进入 /knowledge，验证全局 Esc 退出返回原页面
    await user.click(screen.getByRole("link", { name: "打开三维脑云" }));
    expect(await screen.findByRole("heading", { name: "脑云" })).toBeInTheDocument();
    await user.keyboard("{Escape}");
    expect(await screen.findByText("会话内容:/nodes/node-42")).toBeInTheDocument();

    await user.click(screen.getByRole("link", { name: "研究图谱" }));
    expect(await screen.findByText("图谱内容:/map")).toBeInTheDocument();
    expect(screen.queryByRole("complementary", { name: "会话列表" })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /三维脑云/ })).not.toBeInTheDocument();
  });
});
