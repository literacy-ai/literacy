import type { Locator, Page } from "@playwright/test";
import { apiPage, apiTree, expect, sectionTitles, signIn, test, treeItem, uniq } from "./fixtures";

test.use({ freshUser: true });

async function hoverWhileDragging(page: Page, row: Locator, offset: number) {
  const box = (await row.boundingBox())!;
  await page.mouse.move(box.x + 64, box.y + offset);
  await page.mouse.move(box.x + 65, box.y + offset);
}

const indicators = (page: Page) => page.locator(".lit-tree-item[class*=lit-drop-]");

test("dropping directly on the line between two rows reorders and persists", { tag: "@browsers" }, async ({ user: page }) => {
  const tag = uniq("seam");
  const a = await apiPage(page, { title: `A ${tag}`, isPrivate: true });
  const b = await apiPage(page, { title: `B ${tag}`, isPrivate: true });
  const c = await apiPage(page, { title: `C ${tag}`, isPrivate: true });
  await page.goto(`/p/${c.id}`);
  const order = async () => (await sectionTitles(page, "Private")).filter(t => t.endsWith(tag));
  await expect.poll(order).toEqual([a.title, b.title, c.title]);
  await treeItem(page, c.title, "Private").hover();
  await page.mouse.down();
  await hoverWhileDragging(page, treeItem(page, b.title, "Private"), -1);
  await expect(indicators(page)).toHaveClass(/lit-drop-(after|before)/);
  const saved = page.waitForResponse(r => r.url().endsWith(`/pages/${c.id}/move`));
  await page.mouse.up();
  expect((await saved).ok()).toBeTruthy();
  await expect.poll(order).toEqual([a.title, c.title, b.title]);
  await page.reload();
  await expect.poll(order).toEqual([a.title, c.title, b.title]);
});

test("a view-only parent and the hidden parent of a shared page are not drop targets", async ({ browser, user: owner }) => {
  const reader = await signIn(browser, uniq("Reader"));
  try {
    const { user } = await (await reader.request.get("/auth/me")).json();
    const parent = await apiPage(owner, { title: uniq("Hidden"), isPrivate: true });
    const child = await apiPage(owner, { title: uniq("Shared child"), parentId: parent.id });
    await owner.request.post(`/api/pages/${child.id}/sharing/invite`, {
      data: { people: [{ userId: user.id }], level: "view" }, failOnStatusCode: true,
    });
    const source = await apiPage(reader, { title: uniq("Personal"), isPrivate: true });
    await reader.goto(`/p/${source.id}`);
    const target = treeItem(reader, child.title, "Shared");
    await expect(target).toBeVisible();
    const moves: string[] = [];
    reader.on("request", req => { if (req.url().endsWith("/move")) moves.push(req.url()); });
    await treeItem(reader, source.title, "Private").hover();
    await reader.mouse.down();
    await hoverWhileDragging(reader, target, 3);
    await expect(indicators(reader)).toHaveCount(0);
    await hoverWhileDragging(reader, target, 14);
    await expect(indicators(reader)).toHaveCount(0);
    await reader.mouse.up();
    expect((await apiTree(reader)).find(n => n.id === source.id)).toMatchObject({ parentId: null, isPrivate: true });
    expect(moves).toEqual([]);
  } finally {
    await reader.context().close();
  }
});
