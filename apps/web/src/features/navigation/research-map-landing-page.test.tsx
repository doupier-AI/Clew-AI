import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApiClient } from "../../api/client";
import { clearRadialEntries } from "../../app/radial-view-transition";
import { ServicesProvider, type AppServices } from "../../app/services";
import { makeGraphObservation, makeGraphObservationNode } from "../../test/fakes";
import { ResearchMapLandingPage } from "./ResearchMapLandingPage";
import { MAP_VISUAL_SETTINGS_STORAGE_KEY } from "./ResearchMapVisualSettings";

afterEach(() => {
  localStorage.clear();
  clearRadialEntries();
});

function renderPage(api: Partial<ApiClient>, entry: string | { pathname: string; state?: unknown } = "/map") {
  const services = { api: { listProjects: async () => [], ...api }, connectTaskEvents: vi.fn() } as unknown as AppServices;
  return render(<ServicesProvider services={services}><MemoryRouter initialEntries={[entry]}><Routes><Route path="map" element={<ResearchMapLandingPage />} /><Route path="map/focus/:focusNodeId" element={<ResearchMapLandingPage />} /><Route path="nodes/:nodeId" element={<p>原节点页</p>} /><Route path="/" element={<p>研究首页</p>} /></Routes></MemoryRouter></ServicesProvider>);
}

describe("ResearchMapLandingPage", () => {
  it("requests one complete observation and keeps filter state out of history", async () => {
    const getResearchMap = vi.fn(async () => makeGraphObservation({ nodes: [makeGraphObservationNode("a", "节点 A")] }));
    renderPage({ getResearchMap }); await screen.findByTestId("global-map-canvas");
    expect(getResearchMap).toHaveBeenCalledWith({}); expect(window.history.state?.usr?.mapSceneV2).toBeUndefined();
  });
  it("uses the retained bottom-left map icon button and Escape to leave the map", async () => {
    renderPage({ getResearchMap: async () => makeGraphObservation({ nodes: [makeGraphObservationNode("a", "节点 A")] }) });
    await screen.findByTestId("global-map-canvas"); await userEvent.setup().click(screen.getByRole("button", { name: "退出研究图谱" }));
    expect(screen.getByText("研究首页")).toBeVisible();
  });
  it("returns to the originating route when leaving the map from radial entry state", async () => {
    renderPage(
      { getResearchMap: async () => makeGraphObservation({ nodes: [makeGraphObservationNode("a", "节点 A")] }) },
      { pathname: "/map", state: { radialReturnTo: "/nodes/n-prev" } },
    );
    await screen.findByTestId("global-map-canvas");
    await userEvent.setup().keyboard("{Escape}");
    expect(screen.getByText("原节点页")).toBeVisible();
  });
  it("keeps visual settings and live forces in an independent right-side panel", async () => {
    renderPage({ getResearchMap: async () => makeGraphObservation({ nodes: [makeGraphObservationNode("a", "节点 A")] }) });
    await screen.findByTestId("global-map-canvas");
    const user = userEvent.setup();
    expect(screen.queryByRole("button", { name: "更多地图功能" })).not.toBeInTheDocument();
    const trigger = screen.getByRole("button", { name: "图谱呈现与布局" });
    await user.click(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    const panel = screen.getByRole("region", { name: "图谱呈现与布局" });
    expect(panel).toHaveTextContent("呈现");
    expect(panel).toHaveTextContent("布局");
    expect(screen.getByLabelText("显示关系箭头")).not.toBeChecked();
    await user.click(screen.getByLabelText("显示关系箭头"));
    expect(screen.getByLabelText("显示关系箭头")).toBeChecked();
    expect(screen.getByLabelText("图谱向心力")).toHaveValue("0.35");
    expect(screen.getByLabelText("连线约束强度")).toHaveValue("0.32");
    expect(screen.getByLabelText("目标连线长度")).toHaveValue("100");
    fireEvent.change(screen.getByLabelText("节点间的排斥力"), { target: { value: "26" } });
    expect(screen.getByLabelText("节点间的排斥力")).toHaveValue("26");
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("region", { name: "图谱呈现与布局" })).not.toBeInTheDocument();
    const closedTrigger = screen.getByRole("button", { name: "图谱呈现与布局" });
    expect(closedTrigger).toHaveAttribute("aria-expanded", "false");
    await waitFor(() => expect(closedTrigger).toHaveFocus());
  });

  it("uses keyword search on the map without exposing retired candidates, fusion or semantic-search settings", async () => {
    const searchResearch = vi.fn(async () => ({
      query: "向量",
      mode: "keyword-only" as const,
      groups: [
        {
          scope: "inside-current-scope" as const,
          nodes: [
            {
              nodeId: "a",
              nodeLabel: "向量数据库选型",
              matches: [{ field: "node-title" as const, preview: "向量数据库选型", locator: { kind: "node-title" as const, nodeId: "a" } }],
            },
          ],
        },
      ],
    }));
    renderPage({
      getResearchMap: async () => makeGraphObservation({
        nodes: [
          makeGraphObservationNode("a", "向量数据库选型"),
          makeGraphObservationNode("b", "本地检索评估"),
        ],
      }),
      searchResearch,
    }, "/map");
    await screen.findByTestId("global-map-canvas");
    expect(screen.queryByRole("button", { name: /关联候选/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /临时融合/ })).not.toBeInTheDocument();
    expect(screen.queryByText("融合来源")).not.toBeInTheDocument();

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "搜索研究内容" }));
    expect(screen.queryByRole("link", { name: "语义搜索设置" })).not.toBeInTheDocument();
    await user.type(screen.getByRole("searchbox", { name: "搜索全部研究内容" }), "向量");
    await user.click(screen.getByRole("button", { name: "搜索" }));
    expect(await screen.findByText("找到 1 个相关节点")).toBeVisible();
    expect(screen.getByText("关键词搜索")).toBeVisible();
    expect(searchResearch).toHaveBeenCalledWith({ query: "向量", insideNodeIds: ["a", "b"] });
  });

  it("opens right-side search/filter/visual panels mutually exclusively and follows Esc priority (panel -> focus -> leave)", async () => {
    const user = userEvent.setup();
    renderPage(
      {
        getResearchMap: async () => makeGraphObservation({
          nodes: [
            makeGraphObservationNode("root", "主线讨论"),
            makeGraphObservationNode("fork-1", "未命名分支", {
              nodeKind: "fork",
              forkOrigin: { sourceNodeId: "root", sourceMessageId: "m-1", sourceBodyVersionId: "v-1", forkedTurnCount: 3 },
            }),
          ],
          edges: [
            { edge: { id: "edge:fork", kind: "fork", fromNodeId: "root", toNodeId: "fork-1", createdAt: "2026-08-13T00:00:00.000Z", status: "active", forkMetadata: { sourceMessageId: "m-1", sourceBodyVersionId: "v-1", forkedTurnCount: 3 } }, connectivity: "default" },
          ],
        }),
      },
      { pathname: "/map", state: { radialReturnTo: "/nodes/n-prev" } },
    );
    await screen.findByTestId("global-map-canvas");

    // Mutually exclusive panels: opening visual closes filters, opening search closes visual.
    await user.click(screen.getByRole("button", { name: "筛选地图" }));
    expect(screen.getByRole("button", { name: "筛选地图" })).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("项目：全部项目")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "图谱呈现与布局" }));
    expect(screen.getByRole("button", { name: "筛选地图" })).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("项目：全部项目")).not.toBeInTheDocument();
    expect(screen.getByRole("region", { name: "图谱呈现与布局" })).toBeVisible();
    expect(screen.getByLabelText("图谱图例")).toHaveTextContent("平行分支");

    // Esc 1: closes open panel first without leaving map.
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("region", { name: "图谱呈现与布局" })).not.toBeInTheDocument();
    expect(screen.getByTestId("global-map-canvas")).toBeVisible();

    // Click fork node to focus -> focus status pill shows Fork badge and turn count.
    fireEvent.click(within(screen.getByTestId("global-map-canvas")).getByRole("button", { name: /^未命名分支，/ }));
    const focusBar = await screen.findByLabelText("当前专注节点");
    expect(focusBar).toHaveTextContent("分支");
    expect(focusBar).toHaveTextContent("承接前 3 轮");

    // Esc 2: exits focus without leaving map.
    await user.keyboard("{Escape}");
    expect(screen.queryByLabelText("当前专注节点")).not.toBeInTheDocument();
    expect(screen.getByTestId("global-map-canvas")).toBeVisible();

    // Esc 3: leaves map to originating route.
    await user.keyboard("{Escape}");
    expect(screen.getByText("原节点页")).toBeVisible();
  });

  it("renders dark-graphite surface-dark, persists visual settings, and keeps GlobalResearchMap mounted across 0-match filters", async () => {
    const user = userEvent.setup();
    const api: Partial<ApiClient> = {
      getResearchMap: async () => makeGraphObservation({
        nodes: [makeGraphObservationNode("a", "节点 A")],
      }),
    };
    const firstRender = renderPage(api);
    const canvas = await screen.findByTestId("global-map-canvas");
    expect(firstRender.container.querySelector(".map-landing.surface-dark")).not.toBeNull();

    // Persist visual settings and verify reload + reset to defaults
    await user.click(screen.getByRole("button", { name: "图谱呈现与布局" }));
    await user.click(screen.getByLabelText("显示关系箭头"));
    expect(JSON.parse(localStorage.getItem(MAP_VISUAL_SETTINGS_STORAGE_KEY) ?? "{}").showArrows).toBe(true);
    await user.click(screen.getByRole("button", { name: "重置默认" }));
    expect(JSON.parse(localStorage.getItem(MAP_VISUAL_SETTINGS_STORAGE_KEY) ?? "{}").showArrows).toBe(false);

    // 0-match filter must NOT unmount GlobalResearchMap
    await user.click(screen.getByRole("button", { name: "筛选地图" }));
    await user.type(screen.getByLabelText("开始日期"), "2099-01-01");
    expect(await screen.findByText(/当前筛选没有匹配的研究节点/)).toBeVisible();
    expect(screen.getByTestId("global-map-canvas")).toBe(canvas);

    await user.click(screen.getAllByRole("button", { name: "清除筛选" })[0]!);
    expect(screen.queryByText(/当前筛选没有匹配的研究节点/)).not.toBeInTheDocument();
    expect(screen.getByTestId("global-map-canvas")).toBe(canvas);
  });

  it("renders a quiet dark-field loading indicator without skeleton cards during cold entry", async () => {
    let resolveProjects!: (value: []) => void;
    const projectsPromise = new Promise<[]>((resolve) => {
      resolveProjects = resolve;
    });
    const rendered = renderPage({
      listProjects: () => projectsPromise,
      getResearchMap: async () => makeGraphObservation({ nodes: [makeGraphObservationNode("a", "节点 A")] }),
    });
    expect(rendered.container.querySelector(".map-landing.surface-dark[aria-busy='true']")).not.toBeNull();
    expect(rendered.container.querySelector(".map-landing__state-card")).toBeNull();
    expect(rendered.container.querySelector(".skeleton-stack")).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent("正在展开研究图谱");
    expect(screen.getByRole("button", { name: "退出研究图谱" })).toBeVisible();

    resolveProjects([]);
    await screen.findByTestId("global-map-canvas");
  });
});
