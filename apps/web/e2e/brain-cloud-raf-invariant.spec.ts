import { expect, test } from "@playwright/test";
import type { KnowledgeCloudView, KnowledgeUnit } from "@clew/capture-contracts";
import { dismissOnboardingIfNeeded, pairAndOpen, trackBrowserIssues } from "./helpers";

interface RafProbeSnapshot {
  pendingCount: number;
  maxPending: number;
  maxCallbacksInSameFrame: number;
  totalCallbacks: number;
  framesObserved: number;
}

declare global {
  interface Window {
    __clewRafProbe?: {
      snapshot(): RafProbeSnapshot;
      resetWindow(): void;
    };
  }
}

const SAMPLE_UNITS: KnowledgeUnit[] = [
  {
    id: "k-precision",
    title: "精确率与召回率",
    summary: "精确率衡量预测为正的样本中有多少真阳性，召回率衡量所有真阳性中被检出的比例。",
    version: "v1",
    status: "active",
    taskId: "task-1",
    promptVersion: "v1",
    createdAt: "2026-12-01T00:00:00Z",
    source: {
      sessionId: "s-1",
      nodeId: "n-1",
      assistantMessageId: "a-1",
      assistantVersion: "v1",
      assistantUpdatedAt: "2026-12-01T00:00:00Z",
      userMessageId: "u-1",
      userVersion: "v1",
      userUpdatedAt: "2026-12-01T00:00:00Z",
    },
  },
  {
    id: "k-roc",
    title: "ROC 与 AUC 权衡",
    summary: "通过阈值扫描比较真正率与假正率，衡量排序能力。",
    version: "v1",
    status: "active",
    taskId: "task-2",
    promptVersion: "v1",
    createdAt: "2026-12-02T00:00:00Z",
    source: {
      sessionId: "s-1",
      nodeId: "n-2",
      assistantMessageId: "a-2",
      assistantVersion: "v1",
      assistantUpdatedAt: "2026-12-02T00:00:00Z",
      userMessageId: "u-2",
      userVersion: "v1",
      userUpdatedAt: "2026-12-02T00:00:00Z",
    },
  },
  {
    id: "k-f1",
    title: "F1 调和平均",
    summary: "在类别不平衡场景下同时约束精确率与召回率的单指标概括。",
    version: "v1",
    status: "active",
    taskId: "task-3",
    promptVersion: "v1",
    createdAt: "2026-12-03T00:00:00Z",
    source: {
      sessionId: "s-1",
      nodeId: "n-3",
      assistantMessageId: "a-3",
      assistantVersion: "v1",
      assistantUpdatedAt: "2026-12-03T00:00:00Z",
      userMessageId: "u-3",
      userVersion: "v1",
      userUpdatedAt: "2026-12-03T00:00:00Z",
    },
  },
  {
    id: "k-l2",
    title: "L2 权重衰减",
    summary: "通过惩罚参数平方范数抑制过拟合，平滑决策边界。",
    version: "v1",
    status: "active",
    taskId: "task-4",
    promptVersion: "v1",
    createdAt: "2026-12-04T00:00:00Z",
    source: {
      sessionId: "s-2",
      nodeId: "n-4",
      assistantMessageId: "a-4",
      assistantVersion: "v1",
      assistantUpdatedAt: "2026-12-04T00:00:00Z",
      userMessageId: "u-4",
      userVersion: "v1",
      userUpdatedAt: "2026-12-04T00:00:00Z",
    },
  },
  {
    id: "k-dropout",
    title: "Dropout 集成效应",
    summary: "训练时随机屏蔽神经元相当于对共享权重子网络做近似集成。",
    version: "v1",
    status: "active",
    taskId: "task-5",
    promptVersion: "v1",
    createdAt: "2026-12-05T00:00:00Z",
    source: {
      sessionId: "s-2",
      nodeId: "n-5",
      assistantMessageId: "a-5",
      assistantVersion: "v1",
      assistantUpdatedAt: "2026-12-05T00:00:00Z",
      userMessageId: "u-5",
      userVersion: "v1",
      userUpdatedAt: "2026-12-05T00:00:00Z",
    },
  },
  {
    id: "k-bias-variance",
    title: "偏差与方差分解",
    summary: "泛化误差可拆分为模型表达不足导致的偏差与数据扰动导致的方差。",
    version: "v1",
    status: "active",
    taskId: "task-6",
    promptVersion: "v1",
    createdAt: "2026-12-06T00:00:00Z",
    source: {
      sessionId: "s-2",
      nodeId: "n-6",
      assistantMessageId: "a-6",
      assistantVersion: "v1",
      assistantUpdatedAt: "2026-12-06T00:00:00Z",
      userMessageId: "u-6",
      userVersion: "v1",
      userUpdatedAt: "2026-12-06T00:00:00Z",
    },
  },
];

const SAMPLE_CLOUD: KnowledgeCloudView = {
  status: "ready",
  groups: [
    { id: "g-eval", title: "分类评估指标", knowledgeIds: ["k-precision", "k-roc", "k-f1"], center: [-3.5, 0.5, 0], radius: 3.2 },
    { id: "g-reg", title: "泛化与正则化", knowledgeIds: ["k-l2", "k-dropout", "k-bias-variance"], center: [3.5, -0.5, 0.4], radius: 3.2 },
  ],
  nodes: [
    { knowledgeId: "k-precision", groupId: "g-eval", position: [-4.6, 1.1, 0.4] },
    { knowledgeId: "k-roc", groupId: "g-eval", position: [-3.1, -0.4, -0.8] },
    { knowledgeId: "k-f1", groupId: "g-eval", position: [-2.4, 1.3, 0.9] },
    { knowledgeId: "k-l2", groupId: "g-reg", position: [2.8, -1.0, 0.2] },
    { knowledgeId: "k-dropout", groupId: "g-reg", position: [4.2, 0.3, 1.1] },
    { knowledgeId: "k-bias-variance", groupId: "g-reg", position: [3.6, -0.8, -0.9] },
  ],
  links: [
    { sourceId: "k-precision", targetId: "k-f1", strength: "strong" },
    { sourceId: "k-precision", targetId: "k-roc", strength: "strong" },
    { sourceId: "k-l2", targetId: "k-bias-variance", strength: "strong" },
    { sourceId: "k-dropout", targetId: "k-bias-variance", strength: "weak" },
    { sourceId: "k-roc", targetId: "k-bias-variance", strength: "weak" },
  ],
};

async function installRafProbe(page: import("@playwright/test").Page) {
  await page.addInitScript(() => {
    const nativeRaf = window.requestAnimationFrame.bind(window);
    const nativeCaf = window.cancelAnimationFrame.bind(window);
    const pendingIds = new Set<number>();
    let maxPending = 0;
    let maxCallbacksInSameFrame = 0;
    let currentFrameTs = -1;
    let currentFrameCount = 0;
    let totalCallbacks = 0;
    let framesObserved = 0;

    window.requestAnimationFrame = ((callback: FrameRequestCallback): number => {
      const wrapped: FrameRequestCallback = (timestamp: number) => {
        pendingIds.delete(id);
        totalCallbacks += 1;
        if (timestamp === currentFrameTs) {
          currentFrameCount += 1;
        } else {
          currentFrameTs = timestamp;
          currentFrameCount = 1;
          framesObserved += 1;
        }
        if (currentFrameCount > maxCallbacksInSameFrame) {
          maxCallbacksInSameFrame = currentFrameCount;
        }
        callback(timestamp);
      };
      const id = nativeRaf(wrapped);
      pendingIds.add(id);
      if (pendingIds.size > maxPending) {
        maxPending = pendingIds.size;
      }
      return id;
    }) as typeof window.requestAnimationFrame;

    window.cancelAnimationFrame = ((id: number): void => {
      pendingIds.delete(id);
      nativeCaf(id);
    }) as typeof window.cancelAnimationFrame;

    window.__clewRafProbe = {
      snapshot() {
        return {
          pendingCount: pendingIds.size,
          maxPending,
          maxCallbacksInSameFrame,
          totalCallbacks,
          framesObserved,
        };
      },
      resetWindow() {
        maxPending = pendingIds.size;
        maxCallbacksInSameFrame = 0;
        currentFrameTs = -1;
        currentFrameCount = 0;
        totalCallbacks = 0;
        framesObserved = 0;
      },
    };
  });
}

async function waitForAnimationFrames(page: import("@playwright/test").Page, count: number) {
  await page.evaluate(
    (target) =>
      new Promise<void>((resolve) => {
        let remaining = target;
        const tick = () => {
          remaining -= 1;
          if (remaining <= 0) resolve();
          else window.requestAnimationFrame(tick);
        };
        window.requestAnimationFrame(tick);
      }),
    count,
  );
}

test("脑云三维空间在真实 OrbitControls 拖动/缩放/聚焦过渡连招下 rAF 严格单轨不分裂且离场无残留", async ({ page }) => {
  await installRafProbe(page);
  const browser = trackBrowserIssues(page);

  await page.route(/\/v1\/memory\/knowledge(?:\/[^/?]+)?(?:\?.*)?$/, async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/v1/memory/knowledge") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(SAMPLE_UNITS),
      });
      return;
    }
    const id = decodeURIComponent(url.pathname.slice("/v1/memory/knowledge/".length));
    const unit = SAMPLE_UNITS.find((item) => item.id === id) ?? SAMPLE_UNITS[0]!;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ knowledge: unit, sourceStatus: "available" }),
    });
  });

  await page.route("**/v1/memory/cloud", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(SAMPLE_CLOUD),
    });
  });

  await pairAndOpen(page, "/research/new");
  await dismissOnboardingIfNeeded(page);

  await page.goto("/knowledge");
  await expect(page.getByRole("heading", { name: "脑云", exact: true })).toBeVisible();
  const canvas = page.locator("canvas.brain-cloud__canvas");
  await expect(canvas).toBeVisible();
  await expect(page.locator(".brain-cloud__canvas-error")).toHaveCount(0);

  // 等待首屏场景就绪并重置窗口统计（排除初始挂载和路由切入噪声）
  await waitForAnimationFrames(page, 6);
  await page.evaluate(() => window.__clewRafProbe?.resetWindow());

  const box = await canvas.boundingBox();
  expect(box).not.toBeNull();
  const cx = box!.x + box!.width * 0.5;
  const cy = box!.y + box!.height * 0.5;

  // 1. 两次真实鼠标拖动旋转（触发 OrbitControls 阻尼与连续同步 change 事件）
  await page.mouse.move(cx, cy);
  await page.mouse.down();
  await page.mouse.move(cx + 140, cy - 55, { steps: 8 });
  await page.mouse.up();
  await waitForAnimationFrames(page, 8);

  await page.mouse.move(cx, cy);
  await page.mouse.down();
  await page.mouse.move(cx - 120, cy + 65, { steps: 8 });
  await page.mouse.up();

  // 2. 滚轮缩放
  await page.mouse.wheel(0, -240);
  await page.mouse.wheel(0, 180);
  await waitForAnimationFrames(page, 8);

  // 3. 打开查找抽屉并点击节点，触发 950ms 聚焦相机过渡 + 浮动知识卡锚定循环
  await page.getByRole("button", { name: "查找知识" }).click();
  await page.locator('button[data-knowledge-id="k-precision"]').click();
  const closeDialogBtn = page.getByRole("button", { name: "关闭知识详情" });
  await expect(closeDialogBtn).toBeVisible();
  await waitForAnimationFrames(page, 10);
  await closeDialogBtn.click();
  await expect(closeDialogBtn).toHaveCount(0);

  // 4. 点击「回到总览」触发 950ms 总览过渡，再推进 12 帧（若存在 2^N 分裂此时已飙至数千/帧）
  await page.getByRole("button", { name: "回到总览" }).click();
  await waitForAnimationFrames(page, 12);

  const duringInteraction = await page.evaluate(() => window.__clewRafProbe!.snapshot());
  // 合法并发源至多为 KnowledgeCloudScene(1) + BrainOrbDock(0~1) + useKnowledgeCardAnchor(0~1) + 探针自身等待帧(1) = <= 4；
  // 留 2 帧余量定上限 <= 6，而 2^N rAF 分裂在以上连招后会飙升到数百至数千。
  expect(duringInteraction.framesObserved).toBeGreaterThanOrEqual(20);
  expect(duringInteraction.maxPending, `rAF pending count spiked: ${JSON.stringify(duringInteraction)}`).toBeLessThanOrEqual(6);
  expect(
    duringInteraction.maxCallbacksInSameFrame,
    `same-frame rAF callbacks spiked (possible rAF fork): ${JSON.stringify(duringInteraction)}`,
  ).toBeLessThanOrEqual(6);
  expect(duringInteraction.pendingCount).toBeLessThanOrEqual(3);

  // 5. SPA 内离开脑云空间后确认场景循环彻底销毁，无残留泄漏
  await page.getByRole("link", { name: "退出三维脑云" }).click();
  await expect(page).not.toHaveURL(/\/knowledge$/);
  await waitForAnimationFrames(page, 6);
  const afterLeave = await page.evaluate(() => window.__clewRafProbe!.snapshot());
  expect(afterLeave.pendingCount, `leaked rAF after leaving /knowledge: ${JSON.stringify(afterLeave)}`).toBeLessThanOrEqual(2);

  // 过滤 Chromium 无头 WebGL 驱动的 ReadPixels 性能提示（warning 级），其余 error/warning/pageerror/requestfailed 一律拦截。
  const unexpectedIssues = browser.issues.filter(
    (entry) => !/^\[?\.WebGL-[^\]]*\]?GL Driver Message \(OpenGL, Performance, .*GPU stall due to ReadPixels/i.test(entry),
  );
  expect(unexpectedIssues, `unexpected browser errors: ${unexpectedIssues.join(" | ")}`).toEqual([]);
});
