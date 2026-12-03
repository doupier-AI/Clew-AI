import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SiteRuntimeProvider } from "../auth/WebsiteSession";
import { FeatureGuidePlayer, resolveFeatureGuideMedia } from "./index";

function stubReducedMotion(reduce: boolean) {
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: query.includes("prefers-reduced-motion") ? reduce : false,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
}

afterEach(() => {
  Reflect.deleteProperty(window, "matchMedia");
  vi.restoreAllMocks();
});

describe("resolveFeatureGuideMedia 媒体契约与开发/生产隔离", () => {
  it("生产未配远端基址返回 undefined；开发未配回退 /onboarding-media；配置基址自动剥离尾斜杠", () => {
    expect(resolveFeatureGuideMedia("brain_cloud", undefined, { isDev: false })).toBeUndefined();
    expect(resolveFeatureGuideMedia("brain_cloud", "", { isDev: false })).toBeUndefined();
    expect(resolveFeatureGuideMedia("brain_cloud", undefined, { isDev: true })).toEqual({
      webmUrl: "/onboarding-media/brain_cloud.v1.webm",
      mp4Url: "/onboarding-media/brain_cloud.v1.mp4",
      posterUrl: "/onboarding-media/brain_cloud.v1-poster.webp",
    });
    expect(
      resolveFeatureGuideMedia("interactive_viz", "https://cdn.example.com/onboarding///", { isDev: false }),
    ).toEqual({
      webmUrl: "https://cdn.example.com/onboarding/interactive_viz.v1.webm",
      mp4Url: "https://cdn.example.com/onboarding/interactive_viz.v1.mp4",
      posterUrl: "https://cdn.example.com/onboarding/interactive_viz.v1-poster.webp",
    });
  });
});

describe("FeatureGuidePlayer 16:10 播放器交互与二级降级", () => {
  it("生产无媒体基址时直接渲染纯排版功能说明卡，零 <video> 零 <img> 挂载", () => {
    stubReducedMotion(false);
    const { container } = render(
      <SiteRuntimeProvider onboardingMediaBaseUrl={undefined}>
        <FeatureGuidePlayer guideId="brain_cloud" isDevFallback={false} />
      </SiteRuntimeProvider>,
    );

    expect(container.querySelector("video")).toBeNull();
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("source")).toBeNull();
    const card = screen.getByTestId("feature-guide-fallback-card");
    expect(card).toHaveTextContent("三维脑云");
    expect(card.querySelectorAll("li").length).toBeGreaterThanOrEqual(2);
  });

  it("末位 <source> 报错切入 WebP 封面 <img>，封面 404 再二级降级为纯说明卡；首位 WebM 报错不提前降级", () => {
    stubReducedMotion(true);
    const { container } = render(
      <FeatureGuidePlayer
        guideId="weak_marks"
        mediaBaseUrl="https://cdn.example.com/guides"
      />,
    );

    const video = container.querySelector("video");
    expect(video).not.toBeNull();
    expect(video?.hasAttribute("controls")).toBe(false);
    expect(video?.hasAttribute("loop")).toBe(false);

    const sources = container.querySelectorAll("source");
    expect(sources).toHaveLength(2);
    expect(sources[0]).toHaveAttribute("src", "https://cdn.example.com/guides/weak_marks.v1.webm");
    expect(sources[1]).toHaveAttribute("src", "https://cdn.example.com/guides/weak_marks.v1.mp4");

    // WebM 失败不提前切降级，等待浏览器回退 MP4
    fireEvent.error(sources[0]!);
    expect(container.querySelector("video")).not.toBeNull();

    // 末位 MP4 source 失败且无可用源 -> 切入独立 <img src={posterUrl} />
    Object.defineProperty(video!, "networkState", {
      configurable: true,
      value: HTMLMediaElement.NETWORK_NO_SOURCE,
    });
    fireEvent.error(sources[1]!);

    expect(container.querySelector("video")).toBeNull();
    const posterImg = screen.getByRole("img", { name: "弱标记与划词深挖功能示意图" });
    expect(posterImg).toHaveAttribute("src", "https://cdn.example.com/guides/weak_marks.v1-poster.webp");

    // 封面图 404 -> 二级降级为纯排版功能说明卡
    fireEvent.error(posterImg);
    expect(container.querySelector("img")).toBeNull();
    expect(screen.getByTestId("feature-guide-fallback-card")).toHaveTextContent("弱标记与划词深挖");
  });

  it("prefers-reduced-motion: reduce 时默认不自动播，手动点击可播放；play() reject 保持暂停安全态", async () => {
    stubReducedMotion(true);
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, "play").mockRejectedValue(new DOMException("Autoplay blocked", "NotAllowedError"));
    const user = userEvent.setup();

    render(
      <FeatureGuidePlayer
        guideId="parallel_fork"
        mediaBaseUrl="https://cdn.example.com/guides"
      />,
    );

    expect(playSpy).not.toHaveBeenCalled();
    const playBtn = screen.getByRole("button", { name: "播放" });
    await user.click(playBtn);
    expect(playSpy).toHaveBeenCalledTimes(1);
    // play() rejected -> 播放态严格由真实 onPlay 驱动，保持暂停态
    expect(screen.getByRole("button", { name: "播放" })).toBeInTheDocument();
  });

  it("支持画布点击播停、真实事件驱动播放态、进度条拖动与播完尾帧重播浮层", async () => {
    stubReducedMotion(false);
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    const pauseSpy = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    const user = userEvent.setup();

    const { container } = render(
      <FeatureGuidePlayer
        guideId="document_reading"
        mediaBaseUrl="https://cdn.example.com/guides"
      />,
    );

    const video = container.querySelector("video") as HTMLVideoElement;
    expect(playSpy).toHaveBeenCalledTimes(1);

    Object.defineProperty(video, "duration", { configurable: true, value: 12 });
    fireEvent.loadedMetadata(video);
    fireEvent.play(video);
    expect(screen.getByRole("button", { name: "暂停" })).toBeInTheDocument();

    // 点击视频画面触发暂停
    await user.click(video);
    expect(pauseSpy).toHaveBeenCalledTimes(1);
    fireEvent.pause(video);
    expect(screen.getByRole("button", { name: "播放" })).toBeInTheDocument();

    // 拖动进度条更新 currentTime 与时间读数
    const slider = screen.getByRole("slider", { name: "播放进度" });
    fireEvent.change(slider, { target: { value: "5" } });
    expect(video.currentTime).toBe(5);
    expect(screen.getByText("00:05 / 00:12")).toBeInTheDocument();

    // 播完停在尾帧并在画布中央浮出「重新播放」按钮
    fireEvent.ended(video);
    const replayButtons = screen.getAllByRole("button", { name: "重新播放" });
    expect(replayButtons).toHaveLength(2);
    playSpy.mockClear();
    await user.click(replayButtons[0]!);
    expect(video.currentTime).toBe(0);
    expect(playSpy).toHaveBeenCalledTimes(1);
  });

  it("variant=inline 传入 onDismiss 时渲染清晰的收起按钮（对齐下游 interactive_viz 契约）", async () => {
    stubReducedMotion(true);
    const onDismiss = vi.fn();
    const user = userEvent.setup();

    render(
      <FeatureGuidePlayer
        guideId="interactive_viz"
        variant="inline"
        mediaBaseUrl={null}
        onDismiss={onDismiss}
      />,
    );

    expect(screen.getByText("功能演示 · 交互式可视化解释")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "收起功能演示" }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });
});
