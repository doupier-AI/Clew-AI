import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { dismissOnboardingIfNeeded, pairAndOpen } from "./helpers";

async function child(page: Page, parentId: string): Promise<string> {
  const response = await page.request.post(`/v1/research-nodes/${parentId}/children`, {
    headers: { "Idempotency-Key": randomUUID() }, data: { source: { kind: "direct" } },
  });
  expect(response.status()).toBe(201);
  return (await response.json()).node.id;
}

test("删除节点先确认整棵子树，取消保留，确认后返回父节点并保留兄弟节点", async ({ page }) => {
  await pairAndOpen(page, "/research/new");
  await dismissOnboardingIfNeeded(page);
  const created = await page.request.post("/v1/research-sessions", { headers: { "Idempotency-Key": randomUUID() }, data: {} });
  const rootId = (await created.json()).id;
  const nodeId = await child(page, rootId);
  const descendantId = await child(page, nodeId);
  const siblingId = await child(page, rootId);
  await page.goto(`/nodes/${rootId}`);
  await expect(page.getByRole("button", { name: "删除节点" })).toHaveCount(0);
  await page.goto(`/nodes/${nodeId}`);

  await page.getByRole("button", { name: "删除节点" }).click();
  const confirmDialog = page.getByRole("alertdialog", { name: "永久删除节点" });
  await expect(confirmDialog).toBeVisible();
  await expect(confirmDialog).toContainText("共 2 个节点");
  await confirmDialog.getByRole("button", { name: "取消" }).click();
  await expect(confirmDialog).toHaveCount(0);
  await expect(page.getByRole("button", { name: "删除节点" })).toBeEnabled();
  expect((await page.request.get(`/v1/research-nodes/${descendantId}`)).status()).toBe(200);

  const deletion = page.waitForResponse(response => response.url().endsWith(`/v1/research-nodes/${nodeId}`) && response.request().method() === "DELETE");
  await page.getByRole("button", { name: "删除节点" }).click();
  await expect(confirmDialog).toBeVisible();
  await expect(confirmDialog).toContainText("共 2 个节点");
  await confirmDialog.getByRole("button", { name: "永久删除" }).click();
  const response = await deletion;
  expect(response.status()).toBe(200);
  expect(new Set(response.request().postDataJSON().confirmedNodeIds)).toEqual(new Set([nodeId, descendantId]));
  await expect(page).toHaveURL(new RegExp(`/nodes/${rootId}$`));
  expect((await page.request.get(`/v1/research-nodes/${nodeId}`)).status()).toBe(404);
  expect((await page.request.get(`/v1/research-nodes/${descendantId}`)).status()).toBe(404);
  expect((await page.request.get(`/v1/research-nodes/${siblingId}`)).status()).toBe(200);
  await expect(page.locator(`.mini-tree [data-tree-node-id="${nodeId}"]`)).toHaveCount(0);
  await expect(page.locator(`.mini-tree [data-tree-node-id="${descendantId}"]`)).toHaveCount(0);
  await expect(page.locator(`.mini-tree [data-tree-node-id="${siblingId}"]`)).toBeVisible();
});
