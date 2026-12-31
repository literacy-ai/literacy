import { MAX_BLOCK_DEPTH } from "../../server/docLimits";
import { apiPage, editor, expect, modKey, test } from "./fixtures";

test("a rejected indent keeps the editor and draft open until Undo restores a saveable page", async ({ user: page }) => {
  const { id } = await apiPage(page, { title: "Nested outline" });
  const path = `/api/agent/pages/${id}/content`;
  const paragraph = (content: string, children: unknown[] = []) => ({ type: "paragraph", content, children });
  let blocks = [paragraph("First sibling"), paragraph("Last sibling")];
  for (let i = 1; i < MAX_BLOCK_DEPTH; i++) blocks = [paragraph("Section " + i, blocks)];
  const seed = await page.request.put(path, { data: { blocks } });
  expect(seed.ok(), await seed.text()).toBeTruthy();
  await page.goto(`/p/${id}`);
  const ed = await editor(page);
  const last = ed.getByText("Last sibling", { exact: true });
  await last.click();
  await page.keyboard.press("Tab");
  await expect(page.locator(".lit-toast")).toContainText("nested too deeply");
  await expect(last).toBeVisible();
  const savedDraft = () => page.evaluate(id => Object.keys(sessionStorage).some(k => k.startsWith("lit:pending:") && k.endsWith(":" + id)), id);
  expect(await savedDraft()).toBe(true);
  const synced = () => page.evaluate(id => (window as any).literacyDebug.collab.stats().docs.find((d: any) => d.pageId === id)?.synced, id);
  expect(await synced()).toBe(false);
  await page.keyboard.press(`${await modKey(page)}+z`);
  await expect.poll(synced).toBe(true);
  await expect.poll(savedDraft).toBe(false);
  await expect(last).toBeVisible();
  await page.reload();
  await expect((await editor(page)).getByText("Last sibling", { exact: true })).toBeVisible();
});
