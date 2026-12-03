import { expect, test } from "@playwright/test";
import type { ResearchContentView, ResearchNodeView } from "@clew/capture-contracts";
import { apiJson, dismissOnboardingIfNeeded, pairAndOpen, trackBrowserIssues } from "./helpers";

const MATERIAL_TEXT = "Clew 会将导入内容保存在本机，并让用户明确决定何时把材料交给模型。";

test("本地材料通过右侧分栏预览，支持搜索块定位与失效材料引用诚实提示，且旧材料研究 API 保持 410 退役", async ({ page }) => {
  const issues = trackBrowserIssues(page);
  await pairAndOpen(page, "/research/new");
  await dismissOnboardingIfNeeded(page);

  await page.locator(".direct-composer input[type=file]").setInputFiles({
    name: "r4-local-material.txt",
    mimeType: "text/plain",
    buffer: Buffer.from(MATERIAL_TEXT),
  });
  await page.waitForURL(/\/nodes\/[^/]+$/);
  const sessionId = new URL(page.url()).pathname.split("/").at(-1)!;

  let snapshotId = "";
  await expect.poll(async () => {
    const view = await apiJson<ResearchNodeView>(page, `/v1/research-nodes/${sessionId}`);
    snapshotId = view.attachments?.[0]?.contentSnapshotId ?? "";
    return view.attachments?.[0]?.status;
  }, { timeout: 15_000 }).toBe("ready");

  const content = await apiJson<ResearchContentView>(page, `/v1/research-sessions/${sessionId}/content/${snapshotId}`);
  const firstBlock = content.blocks[0]!;
  const target = "保存在本机";
  const start = firstBlock.text.indexOf(target);
  expect(start).toBeGreaterThanOrEqual(0);

  // 1. Cross-chat search block deep link opens AttachmentSplitReader and highlights exact range
  const searchUrl = `/nodes/${sessionId}?previewSnapshot=${encodeURIComponent(snapshotId)}&searchBlock=${encodeURIComponent(firstBlock.id)}&searchStart=${start}&searchEnd=${start + target.length}&searchVersion=${encodeURIComponent(snapshotId)}`;
  await page.goto(searchUrl);
  const splitReader = page.getByTestId("attachment-split-reader");
  await expect(splitReader).toBeVisible();
  await expect(splitReader.locator("mark[data-selection-mark]")).toHaveText(target);

  // 2. Closing split reader clears URL preview/search params
  await splitReader.getByRole("button", { name: "关闭附件预览" }).click();
  await expect(splitReader).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp(`/nodes/${sessionId}$`));

  // 3. Invalid sidecar local material citation degrades honestly without guessing highlight
  const invalidCitationUrl = `/nodes/${sessionId}?previewSnapshot=${encodeURIComponent(snapshotId)}&materialTask=missing-task&materialAttempt=1&materialCitation=missing-cit`;
  await page.goto(invalidCitationUrl);
  await expect(splitReader).toBeVisible();
  await expect(splitReader.getByRole("status")).toContainText("引用已失效，无法定位当前材料中的原文。");
  await expect(splitReader.locator("mark[data-selection-mark]")).toHaveCount(0);

  // 4. Retired material-research endpoint remains 410 deep_research_removed
  const retired = await page.request.post(`/v1/research-nodes/${sessionId}/material-research`, { data: {} });
  expect(retired.status()).toBe(410);
  expect(await retired.json()).toMatchObject({ error: { code: "deep_research_removed" } });

  expect(issues.issues, issues.issues.join("\n")).toEqual([]);
});
