import { test, expect, apiPage, apiTree, dragRow, editor, modKey, newPage, openAppearance, openItemMenu, openPageMenu, sectionTitles, treeItem, uniq } from "./fixtures";

test("page layout history changes one field at a time and preserves a collaborator's edit", async ({ user: page }) => {
  const p = await newPage(page, { title: uniq("Layout") });
  const mod = await modKey(page);
  const root = page.locator(".lit-page");
  const menu = await openAppearance(page);
  await menu.locator(".lit-menu-item", { hasText: "Full width" }).click();
  await expect(root).toHaveClass(/lit-full-width/);
  await menu.locator(".lit-font-opt", { hasText: "Serif" }).click();
  await expect(root).toHaveClass(/lit-font-serif/);
  // Choosing the same font again must not create an empty undo step.
  await menu.locator(".lit-font-opt", { hasText: "Serif" }).click();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  expect((await page.request.patch(`/api/pages/${p.id}`, { data: { icon: "🚀" } })).ok()).toBeTruthy();
  await expect(page.locator(".lit-page-icon")).toContainText("🚀");

  await (await editor(page)).click();
  await page.keyboard.press(`${mod}+z`);
  await expect(root).not.toHaveClass(/lit-font-serif/);
  await expect(root).toHaveClass(/lit-full-width/);
  await page.keyboard.press(`${mod}+z`);
  await expect(root).not.toHaveClass(/lit-full-width/);
  await page.keyboard.press(`${mod}+Shift+z`);
  await page.keyboard.press(`${mod}+Shift+z`);
  await expect.poll(async () => (await (await page.request.get(`/api/pages/${p.id}`)).json()).page)
    .toMatchObject({ font: "serif", fullWidth: true, icon: "🚀" });
});

test("undo a cover before the first save completes and redo the same cover", async ({ user: page }) => {
  const p = await newPage(page, { title: uniq("Cover") });
  const mod = await modKey(page);
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const writes: (string | null)[] = [];
  await page.route(`**/api/pages/${p.id}`, async (route) => {
    if (route.request().method() === "PATCH") {
      writes.push(route.request().postDataJSON().cover);
      if (writes.length === 1) await held;
    }
    await route.continue();
  });
  const cover = page.locator(".lit-cover");
  try {
    await page.locator(".lit-page-header").hover();
    await page.locator(".lit-ghost-btn", { hasText: "Add cover" }).click();
    await expect(cover).toBeVisible();
    await page.keyboard.press(`${mod}+z`);
  } finally {
    release();
  }
  await expect(cover).toHaveCount(0);
  await page.keyboard.press(`${mod}+Shift+z`);
  await expect(cover).toBeVisible();
  await expect.poll(() => writes.length).toBe(3);
  expect(writes).toEqual([expect.stringMatching(/^cover:/), null, writes[0]]);
});

test("sidebar drag undo restores the old parent and exact sibling order while another page is open", async ({ user: page }) => {
  const tag = uniq("Move");
  const a = await apiPage(page, { title: `A ${tag}`, isPrivate: true });
  const b = await apiPage(page, { title: `B ${tag}`, isPrivate: true });
  const c = await apiPage(page, { title: `C ${tag}`, isPrivate: true });
  await page.goto(`/p/${a.id}`);
  const mod = await modKey(page);
  const order = async () => (await sectionTitles(page, "Private")).filter((title) => title.endsWith(tag));
  const parent = async () => (await apiTree(page)).find((n) => n.id === b.id)?.parentId;
  const item = (title: string) => treeItem(page, title, "Private");
  await expect.poll(order).toEqual([a.title, b.title, c.title]);
  await dragRow(page, item(b.title), item(a.title), "before");
  await expect.poll(async () => (await apiTree(page)).filter((n) => n.title.endsWith(tag))
    .sort((x, y) => x.position - y.position).map((n) => n.id)).toEqual([b.id, a.id, c.id]);
  await expect.poll(order).toEqual([b.title, a.title, c.title]);
  await dragRow(page, item(b.title), item(c.title), "inside");
  await expect.poll(parent).toBe(c.id);
  await page.keyboard.press(`${mod}+z`);
  await expect.poll(parent).toBeNull();
  await expect.poll(order).toEqual([b.title, a.title, c.title]);
  await page.keyboard.press(`${mod}+z`);
  await expect.poll(order).toEqual([a.title, b.title, c.title]);
  await page.keyboard.press(`${mod}+Shift+z`);
  await page.keyboard.press(`${mod}+Shift+z`);
  await expect.poll(parent).toBe(c.id);
});

test("Undo skips moves that changed who can see a page", async ({ user: page }) => {
  const p = await newPage(page, { title: uniq("Visibility") });
  await page.locator(".lit-page-header").hover();
  await page.locator(".lit-ghost-btn", { hasText: "Add cover" }).click();
  await expect(page.locator(".lit-cover")).toBeVisible();
  const menu = await openPageMenu(page);
  await menu.locator(".lit-menu-item", { has: page.locator(".lit-menu-label", { hasText: /^Move to$/ }) }).click();
  await page.locator(".lit-qs .lit-qs-item", { hasText: "Private (top level)" }).click();
  await page.getByRole("button", { name: "Move to Private", exact: true }).click();
  await expect(page.locator(".lit-toast", { hasText: "Moved to Private" })).toBeVisible();
  await (await openPageMenu(page)).getByRole("textbox", { name: "Search actions" }).fill("undo");
  await page.locator(".lit-page-actions .lit-menu-item", { hasText: "Undo" }).click();
  await expect(page.locator(".lit-cover")).toHaveCount(0);
  await expect(treeItem(page, p.title, "Private")).toBeVisible();
  await expect.poll(async () => (await (await page.request.get(`/api/pages/${p.id}`)).json()).page)
    .toMatchObject({ isPrivate: true, cover: null });
});

test("server rejects stale metadata and a replay that would grant access through a new parent", async ({ user: page }) => {
  const p = await apiPage(page, { title: uniq("Stale"), isPrivate: true, icon: "🚀" });
  const target = await apiPage(page, { title: uniq("Workspace") });
  const url = `/api/pages/${p.id}`;
  const edit = await page.request.patch(url, { data: { icon: null, expected: { icon: "🌱" } } });
  expect(edit.status()).toBe(409);
  const move = await page.request.post(`${url}/move`, {
    data: { parentId: target.id, history: "replay", expectedPrivate: true, expectedParent: null },
  });
  expect(move.status()).toBe(409);
  expect((await (await page.request.get(url)).json()).page).toMatchObject({ icon: "🚀", isPrivate: true, parentId: null });
});

test("a trash toast, the page menu and shortcuts share a single undo history", async ({ user: page }) => {
  const target = await apiPage(page, { title: uniq("Trashed") });
  await newPage(page, { title: uniq("Open") });
  const mod = await modKey(page);
  const row = treeItem(page, target.title, "Workspace");
  const menu = await openItemMenu(page, row);
  await menu.locator(".lit-menu-item", { hasText: "Move to Trash" }).click();
  await expect(row).toHaveCount(0);
  await page.locator(".lit-toast", { hasText: "Moved to Trash" }).getByRole("button", { name: "Undo" }).click();
  await expect(row).toBeVisible();
  await page.keyboard.press(`${mod}+Shift+z`);
  await expect(row).toHaveCount(0);
  await (await openPageMenu(page)).getByRole("textbox", { name: "Search actions" }).fill("undo");
  await page.locator(".lit-page-actions .lit-menu-item", { hasText: "Undo" }).click();
  await expect(row).toBeVisible();
});

test("redo cannot trash a restored page with new child edits or undo a different deletion", async ({ user: page }) => {
  const p = await apiPage(page, { title: uniq("Restored") });
  const child = await apiPage(page, { title: uniq("Child"), parentId: p.id });
  const url = `/api/pages/${p.id}`;
  const { deletedAt } = await (await page.request.delete(url, { data: { history: true } })).json();
  const restore = () => page.request.post(`${url}/restore`, { data: { history: true, expectedDeletedAt: deletedAt } });
  const { afterRestore } = await (await restore()).json();
  expect(afterRestore.count).toBe(2);
  expect((await page.request.patch(`/api/pages/${child.id}`, { data: { title: "New work" } })).ok()).toBeTruthy();
  expect((await page.request.delete(url, { data: { afterRestore } })).status()).toBe(409);
  expect((await (await page.request.get(`/api/pages/${child.id}`)).json()).page).toMatchObject({ title: "New work", deletedAt: null });
  expect((await page.request.delete(url)).ok()).toBeTruthy();
  expect((await restore()).status()).toBe(409);
});

test("undo a removed favorite at its old position and reverse a shortcut reorder", async ({ user: page }) => {
  const tag = uniq("Favorite");
  const a = await apiPage(page, { title: `A ${tag}` });
  const b = await apiPage(page, { title: `B ${tag}` });
  for (const p of [a, b]) expect((await page.request.post(`/api/favorites/${p.id}`)).ok()).toBeTruthy();
  await page.goto(`/p/${a.id}`);
  const mod = await modKey(page);
  const favorites = async () => (await sectionTitles(page, "Favorites")).filter((title) => title.endsWith(tag));
  await expect.poll(favorites).toEqual([a.title, b.title]);
  await page.locator(".lit-topbar-fav").click();
  await expect.poll(favorites).toEqual([b.title]);
  await page.keyboard.press(`${mod}+z`);
  await expect.poll(favorites).toEqual([a.title, b.title]);
  await dragRow(page, treeItem(page, b.title, "Favorites"), treeItem(page, a.title, "Favorites"), "before");
  await expect.poll(favorites).toEqual([b.title, a.title]);
  await page.keyboard.press(`${mod}+z`);
  await expect.poll(favorites).toEqual([a.title, b.title]);
});
