import { expect, test } from "@playwright/test";
import type { ResearchTurnAccepted } from "@clew/capture-contracts";
import { dismissOnboardingIfNeeded, pairAndOpen, trackBrowserIssues } from "./helpers";

test("imports an independent document, restores a citation draft, and asks from the persistent dual-column workspace", async ({ page }) => {
  const issues = trackBrowserIssues(page);
  await pairAndOpen(page, "/documents/new");
  await dismissOnboardingIfNeeded(page);
  await page.getByLabel("文档", { exact: true }).setInputFiles({
    name: "独立阅读.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("# 第一章 引言\n\n第一段：固定事实背景。\n\n第二段：用于文档引用卡片。", "utf8"),
  });
  await page.getByRole("button", { name: "导入", exact: true }).click();
  await expect(page).toHaveURL(/\/nodes\/[^/]+\/documents\/[^/]+$/);
  const docUrl = page.url();
  const [, rootNodeId, documentId] = new URL(docUrl).pathname.match(/^\/nodes\/([^/]+)\/documents\/([^/]+)$/)!;
  await expect(page.getByText("第二段：用于文档引用卡片。")).toBeVisible({ timeout: 15_000 });
  expect(await page.locator("[data-message-id]").count()).toBe(0);

  // Default desktop layout is persistent dual-column: left reading pane + hairline divider + right folder card
  await expect(page.locator(".folder-deck-viewport")).toHaveAttribute("data-doc-layout", "split");
  await expect(page.getByTestId("doc-reading-pane")).toBeVisible();
  await expect(page.getByTestId("doc-split-divider")).toBeVisible();
  await expect(page.getByTestId("doc-chat-column")).toBeVisible();
  await expect(page.locator(".doc-reading-column > .deck-turn-rail").getByRole("button", { name: "章节导航" })).toBeVisible();
  await expect(page.getByTestId("doc-reading-pane").getByRole("button", { name: "章节导航" })).toHaveCount(0);

  // Visiting `/nodes/:rootId` directly redirects to the canonical document page
  await page.goto(`/nodes/${rootNodeId}`);
  await expect(page).toHaveURL(new RegExp(`/nodes/${rootNodeId}/documents/${documentId}$`));
  await expect(page.getByText("第二段：用于文档引用卡片。")).toBeVisible();

  const target = "用于文档引用卡片";
  await page.locator('article[data-content-kind="snapshot"]').evaluate((element, exact) => {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const text = walker.currentNode.textContent ?? "";
      const offset = text.indexOf(exact);
      if (offset < 0) continue;
      const range = document.createRange();
      range.setStart(walker.currentNode, offset);
      range.setEnd(walker.currentNode, offset + exact.length);
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
      document.dispatchEvent(new Event("selectionchange"));
      element.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
      return;
    }
    throw new Error("document selection text unavailable");
  }, target);
  await page.getByRole("toolbar", { name: "选区操作" }).getByRole("button", { name: "引用", exact: true }).click();
  await expect(page.getByRole("group", { name: "引用卡片", exact: true })).toContainText("1 条引用");
  await page.getByLabel("输入消息", { exact: true }).fill("这段与全文有什么关系？");
  await page.reload();
  await expect(page.getByLabel("输入消息", { exact: true })).toHaveValue("这段与全文有什么关系？");
  await expect(page.getByRole("group", { name: "引用卡片", exact: true })).toContainText("1 条引用");

  const response = page.waitForResponse(
    (result) => result.request().method() === "POST" && /\/research-nodes\/[^/]+\/messages$/.test(new URL(result.url()).pathname),
  );
  await page.getByRole("button", { name: "发送", exact: true }).click();
  const accepted = (await (await response).json()) as ResearchTurnAccepted;
  expect(accepted.inputMessage.citations?.map((citation) => citation.text)).toEqual([target]);
  expect(accepted.inputMessage.materialReferences).toHaveLength(1);

  // Clicking self-document chip in the right chat card stays on the document URL and focuses left pane
  const selfDocChip = page.getByTestId("doc-chat-column").getByRole("button", { name: "独立阅读.txt", exact: true });
  await expect(selfDocChip).toBeVisible();
  await selfDocChip.click();
  await expect(page).toHaveURL(new RegExp(`/nodes/${rootNodeId}/documents/${documentId}$`));

  // Narrow viewport (<1160px) switches to top `[文档 | 问答]` segmented control and hides `.brain-orb-dock`
  await page.setViewportSize({ width: 390, height: 800 });
  await expect(page.locator(".folder-deck-viewport")).toHaveAttribute("data-doc-segmented", "true");
  const segTabs = page.getByRole("tablist", { name: "文档与问答视图切换" });
  await expect(segTabs).toBeVisible();
  await expect(page.getByText("第二段：用于文档引用卡片。")).toBeVisible();
  await segTabs.getByRole("tab", { name: "问答", exact: true }).click();
  await expect(page.getByLabel("输入消息", { exact: true })).toBeVisible();
  const orbDock = page.locator(".brain-orb-dock");
  if ((await orbDock.count()) > 0) {
    await expect(orbDock).toBeHidden();
  }
  await segTabs.getByRole("tab", { name: "文档", exact: true }).click();
  await expect(page.getByText("第二段：用于文档引用卡片。")).toBeVisible();
  expect(issues.issues).toEqual([]);
});

test("deep document explanation child keeps left pane mounted and returns accurately to original position", async ({ page }) => {
  const issues = trackBrowserIssues(page);
  await pairAndOpen(page, "/documents/new");
  await dismissOnboardingIfNeeded(page);

  const paragraphs = Array.from({ length: 90 }, (_, i) =>
    i === 44
      ? `第 ${i + 1} 段：在更大模型规模下，思维链提示呈现显著的涌现能力现象，用于验证深处返回定位。`
      : `第 ${i + 1} 段：用于拉长文档高度并制造多屏滚动偏移的正文填充段落，确保返回父文档时必须跨越多个视口高度准确落位。`,
  );
  await page.getByLabel("文档", { exact: true }).setInputFiles({
    name: "长文档定位回归.txt",
    mimeType: "text/plain",
    buffer: Buffer.from(`# 长文档回归\n\n${paragraphs.join("\n\n")}`, "utf8"),
  });
  await page.getByRole("button", { name: "导入", exact: true }).click();
  await expect(page).toHaveURL(/\/nodes\/[^/]+\/documents\/[^/]+$/);

  const targetBlock = page.locator("article[data-content-kind='snapshot'] [data-block-text]").filter({ hasText: "涌现能力现象" });
  await expect(targetBlock).toBeAttached({ timeout: 15_000 });
  await targetBlock.scrollIntoViewIfNeeded();
  await page.evaluate(() => {
    (window as unknown as { __docPaneRef?: Element | null }).__docPaneRef = document.querySelector('[data-testid="doc-reading-pane"]');
  });

  await targetBlock.evaluate((element, exact) => {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const text = walker.currentNode.textContent ?? "";
      const offset = text.indexOf(exact);
      if (offset < 0) continue;
      const range = document.createRange();
      range.setStart(walker.currentNode, offset);
      range.setEnd(walker.currentNode, offset + exact.length);
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
      document.dispatchEvent(new Event("selectionchange"));
      element.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
      return;
    }
    throw new Error("target text unavailable");
  }, "涌现能力");

  await page.getByRole("toolbar", { name: "选区操作" }).getByRole("button", { name: "解释", exact: true }).click();
  await expect(page.getByTestId("term-preview-grow")).toBeVisible({ timeout: 15_000 });
  await page.getByTestId("term-preview-grow").click();
  await expect(page).toHaveURL(/\/nodes\/[^/]+$/);

  // Left reading pane MUST stay mounted (exact same DOM node reference, zero skeleton flash)
  const sameNodeOnChild = await page.evaluate(
    () => document.querySelector('[data-testid="doc-reading-pane"]') === (window as unknown as { __docPaneRef?: Element | null }).__docPaneRef,
  );
  expect(sameNodeOnChild).toBe(true);

  // S4: Scroll left document to top so target block (涌现能力) is OFF-SCREEN below, then switch/return:
  // left scrollTop MUST stay at 0 (no forced scroll!), bottom directional peek (↓) pops, and clicking it locates & disappears.
  await page.locator(".doc-reading-scroll").evaluate((el) => {
    el.scrollTop = 0;
  });
  const peekDownOnChild = page.getByTestId("doc-origin-peek");
  await expect(peekDownOnChild).toBeVisible({ timeout: 5_000 });
  await expect(peekDownOnChild).toHaveAttribute("data-peek-direction", "down");
  await expect(peekDownOnChild).toContainText("涌现能力");

  // Return to parent document root via parent folder tab: URL has NO ?sel=, scrollTop stays at 0, bottom peek pops!
  await page.locator('[data-live-card="parent"] button').first().click();
  await expect(page).toHaveURL(/\/nodes\/[^/]+\/documents\/[^/]+$/);
  expect(new URL(page.url()).search).toBe("");

  const sameNodeOnReturn = await page.evaluate(
    () => document.querySelector('[data-testid="doc-reading-pane"]') === (window as unknown as { __docPaneRef?: Element | null }).__docPaneRef,
  );
  expect(sameNodeOnReturn).toBe(true);
  expect(await page.locator(".doc-reading-scroll").evaluate((el) => el.scrollTop)).toBeLessThan(80);

  const peekDownOnReturn = page.getByTestId("doc-origin-peek");
  await expect(peekDownOnReturn).toBeVisible({ timeout: 5_000 });
  await expect(peekDownOnReturn).toHaveAttribute("data-peek-direction", "down");

  // Clicking the directional peek scrolls smoothly to "涌现能力", brings it into viewport, and dismisses the peek!
  await peekDownOnReturn.locator(".doc-origin-peek__body").click();

  const restoredMark = page.locator("article[data-content-kind='snapshot'] mark[data-selection-mark]");
  await expect(restoredMark).toHaveText("涌现能力", { timeout: 15_000 });

  await expect
    .poll(
      async () => {
        return page.evaluate(() => {
          const scroller = document.querySelector(".doc-reading-scroll");
          const mark = document.querySelector("article[data-content-kind='snapshot'] mark[data-selection-mark]");
          if (!scroller || !mark) return { inView: false, scrollTop: 0 };
          const sr = scroller.getBoundingClientRect();
          const mr = mark.getBoundingClientRect();
          return {
            inView: mr.top >= sr.top && mr.bottom <= sr.bottom,
            scrollTop: scroller.scrollTop,
          };
        });
      },
      { timeout: 5_000 },
    )
    .toEqual(expect.objectContaining({ inView: true }));

  await expect(page.getByTestId("doc-origin-peek")).toHaveCount(0);

  const finalScrollTop = await page.locator(".doc-reading-scroll").evaluate((el) => el.scrollTop);
  expect(finalScrollTop).toBeGreaterThan(1000);

  // Scroll all the way to the bottom past block 45 -> top directional peek (↑) pops!
  await page.locator(".doc-reading-scroll").evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  // Enter child node while scrolled past target -> top peek (↑) appears without scrolling left doc
  const bottomScrollBeforeHop = await page.locator(".doc-reading-scroll").evaluate((el) => el.scrollTop);
  await page.getByLabel("当前会话节点树").getByRole("button", { name: /涌现能力/ }).click();
  await expect(page).toHaveURL(/\/nodes\/[^/]+$/);
  const peekUp = page.getByTestId("doc-origin-peek");
  await expect(peekUp).toBeVisible({ timeout: 5_000 });
  await expect(peekUp).toHaveAttribute("data-peek-direction", "up");
  expect(await page.locator(".doc-reading-scroll").evaluate((el) => el.scrollTop)).toBeGreaterThan(bottomScrollBeforeHop - 50);

  // Return to root again for mobile scroll guard
  await page.locator('[data-live-card="parent"] button').first().click();
  await expect(page).toHaveURL(/\/nodes\/[^/]+\/documents\/[^/]+$/);

  // P1-3 regression guard: at narrow 390x800 viewport, long documents MUST keep internal `.doc-reading-scroll` scrolling with segmented bar pinned at top.
  await page.setViewportSize({ width: 390, height: 800 });
  await expect(page.locator(".folder-deck-viewport")).toHaveAttribute("data-doc-segmented", "true");
  const mobileScrollMetrics = await page.evaluate(() => {
    const scroller = document.querySelector(".doc-reading-scroll");
    const segBar = document.querySelector(".doc-segmented-bar");
    if (!scroller || !segBar) return null;
    const scRect = scroller.getBoundingClientRect();
    const barRect = segBar.getBoundingClientRect();
    return {
      clientHeight: scroller.clientHeight,
      scrollHeight: scroller.scrollHeight,
      scrollerBottom: scRect.bottom,
      barTop: barRect.top,
    };
  });
  expect(mobileScrollMetrics).not.toBeNull();
  expect(mobileScrollMetrics!.clientHeight).toBeLessThan(800);
  expect(mobileScrollMetrics!.scrollHeight).toBeGreaterThan(mobileScrollMetrics!.clientHeight + 200);
  expect(mobileScrollMetrics!.barTop).toBeGreaterThanOrEqual(0);
  expect(issues.issues).toEqual([]);
});

test("supports citing left document from an explanation child and immediately clears weak-marker orange dot after deleting child", async ({ page }) => {
  const issues = trackBrowserIssues(page);
  await pairAndOpen(page, "/documents/new");
  await dismissOnboardingIfNeeded(page);

  await page.getByLabel("文档", { exact: true }).setInputFiles({
    name: "架构概览.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("# 接口设计\n\n系统采用 REST 风格接口，支持上下文无状态扩展。", "utf8"),
  });
  await page.getByRole("button", { name: "导入", exact: true }).click();
  await expect(page).toHaveURL(/\/nodes\/[^/]+\/documents\/[^/]+$/);
  const [, rootNodeId, documentId] = new URL(page.url()).pathname.match(/^\/nodes\/([^/]+)\/documents\/([^/]+)$/)!;

  // Wait for weak marker `REST` on the left document pane and capture live DOM reference
  const restMarker = page.locator('article[data-content-kind="snapshot"] [data-term-marker]', { hasText: "REST" }).first();
  await expect(restMarker).toBeVisible({ timeout: 15_000 });
  await page.evaluate(() => {
    (window as unknown as { __docPaneRef?: Element | null }).__docPaneRef = document.querySelector('[data-testid="doc-reading-pane"]');
  });

  // Grow weak marker `REST` into an explanation child node
  await restMarker.click();
  await expect(page.getByTestId("term-preview-grow")).toBeVisible({ timeout: 15_000 });
  await page.getByTestId("term-preview-grow").click();
  await expect(page).toHaveURL(/\/nodes\/[^/]+$/);
  const childNodeId = new URL(page.url()).pathname.match(/^\/nodes\/([^/]+)$/)![1]!;
  expect(childNodeId).not.toBe(rootNodeId);

  // Left document pane stays mounted with the exact same DOM node & orange dot appears immediately
  expect(
    await page.evaluate(
      () => document.querySelector('[data-testid="doc-reading-pane"]') === (window as unknown as { __docPaneRef?: Element | null }).__docPaneRef,
    ),
  ).toBe(true);
  await expect(restMarker).toHaveClass(/term-marker--has-node/);

  // Inside the child node, select text in the LEFT document, cite it, and ask a question in the child node
  await page.locator('article[data-content-kind="snapshot"]').evaluate((element, exact) => {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const text = walker.currentNode.textContent ?? "";
      const offset = text.indexOf(exact);
      if (offset < 0) continue;
      const range = document.createRange();
      range.setStart(walker.currentNode, offset);
      range.setEnd(walker.currentNode, offset + exact.length);
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
      document.dispatchEvent(new Event("selectionchange"));
      element.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
      return;
    }
    throw new Error("child cite target unavailable");
  }, "无状态扩展");
  await page.getByRole("toolbar", { name: "选区操作" }).getByRole("button", { name: "引用", exact: true }).click();
  await expect(page.getByRole("group", { name: "引用卡片", exact: true })).toContainText("1 条引用");
  await page.getByLabel("输入消息", { exact: true }).fill("在子节点里结合左侧正文继续追问");

  const childSend = page.waitForResponse(
    (result) =>
      result.request().method() === "POST" &&
      new URL(result.url()).pathname === `/v1/research-nodes/${encodeURIComponent(childNodeId)}/messages`,
  );
  await page.getByRole("button", { name: "发送", exact: true }).click();
  const childAccepted = (await (await childSend).json()) as ResearchTurnAccepted;
  expect(childAccepted.inputMessage.citations?.map((c) => c.text)).toEqual(["无状态扩展"]);
  await expect(page.getByText("回答完毕。")).toBeVisible({ timeout: 15_000 });

  // G8: clicking the single citation capsule stays on the child node & highlights in-place in left pane
  const sentCitationCapsule = page.getByTestId("doc-chat-column").locator("[data-citation-capsule]").first();
  await expect(sentCitationCapsule).toContainText("1 条引用", { timeout: 10_000 });
  await sentCitationCapsule.click();
  await expect(page).toHaveURL(new RegExp(`/nodes/${childNodeId}$`));
  await expect(page.locator('article[data-content-kind="snapshot"] mark[data-selection-mark]')).toHaveText("无状态扩展");

  // Delete the explanation child node from the right folder card -> returns to root & immediately unbinds left orange dot
  await page.getByRole("button", { name: "删除节点", exact: true }).click();
  const dialog = page.getByRole("alertdialog", { name: "永久删除节点" });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "永久删除", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/nodes/${rootNodeId}/documents/${documentId}$`));

  expect(
    await page.evaluate(
      () => document.querySelector('[data-testid="doc-reading-pane"]') === (window as unknown as { __docPaneRef?: Element | null }).__docPaneRef,
    ),
  ).toBe(true);
  await expect(restMarker).not.toHaveClass(/term-marker--has-node/);
  expect(issues.issues).toEqual([]);
});
