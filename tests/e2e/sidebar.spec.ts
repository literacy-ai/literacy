import {
  test,
  expect,
  signIn,
  pageErrors,
  uniq,
  apiPage,
  apiTree,
  treeItem,
  sidebarSection,
  sectionTitles,
  openItemMenu,
  dragRow,
  editor,
} from "./fixtures";
import type { Page } from "@playwright/test";

/** After clicking something that creates a page: wait until the new, empty page has the title focused. */
async function expectFreshPage(page: Page, before: string) {
  await expect.poll(() => page.url()).not.toBe(before);
  await expect(page).toHaveURL(/\/p\/[a-z0-9]+$/);
  await expect(page.locator(".lit-title")).toHaveValue("");
  await expect(page.locator(".lit-title")).toBeFocused();
}

async function closeBoth(...pages: Page[]) {
  for (const p of pages) {
    expect(pageErrors(p), "browser errors during the test").toEqual([]);
    await p.context().close();
  }
}

test.describe("sidebar: creating pages", () => {
  test("the compose button creates a Private page and focuses its title @smoke", async ({ user: page }) => {
    await page.locator(".lit-sidebar .lit-sidebar-compose").click();
    await expect(page).toHaveURL(/\/p\/[a-z0-9]+$/);
    await expect(page.locator(".lit-title")).toBeFocused();
    const name = uniq("From compose");
    await page.keyboard.type(name);
    await expect(treeItem(page, name, "Private")).toBeVisible();
    await expect(treeItem(page, name, "Private")).toHaveClass(/lit-active/);

    const url = page.url();
    await page.locator(".lit-sidebar .lit-sidebar-compose").click();
    await expectFreshPage(page, url);
    const name2 = uniq("From compose again");
    await page.keyboard.type(name2);
    await expect(treeItem(page, name2, "Private")).toBeVisible();
  });

  test("section + creates private and workspace pages; private ones stay hidden from others", async ({ browser }) => {
    const a = await signIn(browser, "Alice Sidebar");
    const b = await signIn(browser, "Bob Sidebar");

    const priv = uniq("Secret plan");
    await sidebarSection(a, "Private").locator(".lit-section-head").hover();
    let url = a.url();
    await sidebarSection(a, "Private").locator(".lit-section-add").click();
    await expectFreshPage(a, url);
    await a.keyboard.type(priv);
    await expect(treeItem(a, priv, "Private")).toBeVisible();

    const shared = uniq("Team plan");
    await sidebarSection(a, "Workspace").locator(".lit-section-head").hover();
    url = a.url();
    await sidebarSection(a, "Workspace").locator(".lit-section-add").click();
    await expectFreshPage(a, url);
    await a.keyboard.type(shared);
    await expect(treeItem(a, shared, "Workspace")).toBeVisible();

    // Bob sees the workspace page appear live, never the private one.
    await expect(treeItem(b, shared, "Workspace")).toBeVisible({ timeout: 5000 });
    await expect(b.locator(".lit-sidebar")).not.toContainText(priv);
    const tree = await apiTree(b);
    expect(tree.map((n) => n.title)).not.toContain(priv);
    await closeBoth(a, b);
  });

  test("adding a child from another page leaves the parent draft unchanged", async ({ user: page }) => {
    const parent = await apiPage(page, { title: uniq("Meeting notes") });
    await apiPage(page, { parentId: parent.id, title: uniq("Existing child") });
    const other = await page.context().newPage();
    await other.goto(`/p/${parent.id}`);
    const ed = await editor(other);
    await ed.click();
    await other.keyboard.insertText("Keep this draft");
    const row = treeItem(page, parent.title, "Workspace");
    await row.hover();
    const before = page.url();
    await row.getByTitle("Add a page inside").click();
    await expectFreshPage(page, before);
    const title = uniq("New child");
    await page.locator(".lit-title").fill(title);
    await expect(treeItem(other, title, "Workspace")).toBeVisible();
    await expect(ed).toHaveText("Keep this draft");
    await other.reload();
    await expect(await editor(other)).toHaveText("Keep this draft");
    await expect(ed.locator(".lit-mention")).toHaveCount(0);
    expect((await apiTree(page)).filter(p => p.parentId === parent.id)).toHaveLength(2);
    await other.close();
  });

  test("subpages require an unlocked parent, edit access and the current workspace", async ({ browser }) => {
    const owner = await signIn(browser, uniq("Owner"));
    const viewer = await signIn(browser, uniq("Viewer"));
    const { user } = await (await viewer.request.get("/auth/me")).json();
    const parent = await apiPage(owner, { title: uniq("Protected"), isPrivate: true });
    const data = { parentId: parent.id, asSubpage: true };
    expect((await viewer.request.post("/api/pages", { data })).status()).toBe(404);
    const route = `/api/pages/${parent.id}`;
    await owner.request.post(`${route}/sharing/invite`, {
      data: { people: [{ userId: user.id }], level: "view" }, failOnStatusCode: true,
    });
    expect((await viewer.request.post("/api/pages", { data })).status()).toBe(403);
    const row = treeItem(owner, parent.title, "Shared");
    await expect(row.getByTitle("Add a page inside")).toHaveCount(1);
    await owner.request.patch(route, { data: { locked: true }, failOnStatusCode: true });
    expect((await owner.request.post("/api/pages", { data })).status()).toBe(423);
    await expect(row.getByTitle("Add a page inside")).toHaveCount(0);
    expect((await apiTree(owner)).filter(p => p.parentId === parent.id)).toHaveLength(0);
    await owner.request.patch(route, { data: { locked: false }, failOnStatusCode: true });
    const other = await (await owner.request.post("/api/workspaces", {
      data: { name: uniq("Elsewhere") }, failOnStatusCode: true,
    })).json();
    const wrongWorkspace = await owner.request.post("/api/pages", { headers: { "X-Workspace": other.id }, data });
    expect(wrongWorkspace.status()).toBe(400);
    await closeBoth(owner, viewer);
  });
});

test.describe("sidebar: drag and drop", () => {
  test("drop before, after and inside reorders and nests pages @smoke", { tag: "@browsers" }, async ({ user: page }) => {
    const tag = uniq("dnd");
    const [a, b, c] = [
      await apiPage(page, { title: `A ${tag}` }),
      await apiPage(page, { title: `B ${tag}` }),
      await apiPage(page, { title: `C ${tag}` }),
    ];
    await page.goto(`/p/${a.id}`);
    const order = async () => (await sectionTitles(page, "Workspace")).filter((t) => t.endsWith(tag));
    await expect.poll(order).toEqual([a.title, b.title, c.title]);

    // C before A
    await dragRow(page, treeItem(page, c.title), treeItem(page, a.title), "before");
    await expect.poll(order).toEqual([c.title, a.title, b.title]);
    // C after B
    await dragRow(page, treeItem(page, c.title), treeItem(page, b.title), "after");
    await expect.poll(order).toEqual([a.title, b.title, c.title]);
    // A inside C: A becomes C's child, C expands.
    await dragRow(page, treeItem(page, a.title), treeItem(page, c.title), "inside");
    await expect.poll(async () => (await apiTree(page)).find((n) => n.id === a.id)?.parentId).toBe(c.id);
    await expect.poll(order).toEqual([b.title, c.title, a.title]);
    const [cBox, aBox] = [await treeItem(page, c.title).locator(".lit-tree-title").boundingBox(), await treeItem(page, a.title).locator(".lit-tree-title").boundingBox()];
    expect(aBox!.x).toBeGreaterThan(cBox!.x);
    // Order survives a reload.
    await page.reload();
    await expect.poll(order).toEqual([b.title, c.title, a.title]);
  });

  test("root reordering lands in the right place even with hidden templates and other users' private pages", async ({ browser }) => {
    const a = await signIn(browser, "Alice Order");
    const b = await signIn(browser, "Bob Order");
    const tag = uniq("ord");
    const p1 = await apiPage(a, { title: `One ${tag}` });
    // Pages the dragging user cannot see sit between the visible ones.
    await apiPage(b, { title: `Bob private ${tag}`, isPrivate: true });
    await apiPage(a, { title: `Template ${tag}`, isTemplate: true });
    const p2 = await apiPage(a, { title: `Two ${tag}` });
    const p3 = await apiPage(a, { title: `Three ${tag}` });
    await a.goto(`/p/${p1.id}`);
    const order = async () => (await sectionTitles(a, "Workspace")).filter((t) => t.endsWith(tag));
    await expect.poll(order).toEqual([p1.title, p2.title, p3.title]);
    await dragRow(a, treeItem(a, p3.title), treeItem(a, p2.title), "before");
    await expect.poll(order).toEqual([p1.title, p3.title, p2.title]);
    await dragRow(a, treeItem(a, p1.title), treeItem(a, p2.title), "after");
    await expect.poll(order).toEqual([p3.title, p2.title, p1.title]);
    await closeBoth(a, b);
  });

  test("dragging onto the Private and Workspace headers changes visibility", async ({ browser }) => {
    const a = await signIn(browser, "Alice Drag");
    const b = await signIn(browser, "Bob Drag");
    const p = await apiPage(a, { title: uniq("Mover") });
    // Private sits above a long Workspace list and Playwright can't scroll mid-drag:
    // put the page first in Workspace so both ends of the drag are on screen.
    const roots = ((await (await a.request.get("/api/bootstrap")).json()).tree as { id: string; parentId: string | null; isPrivate: boolean }[])
      .filter((n) => !n.parentId && !n.isPrivate && n.id !== p.id);
    if (roots.length) await a.request.post(`/api/pages/${p.id}/move`, { data: { parentId: null, beforeId: roots[0].id } });
    await a.goto(`/p/${p.id}`);
    await expect(treeItem(b, p.title, "Workspace")).toBeVisible();

    await treeItem(a, p.title, "Workspace").dragTo(sidebarSection(a, "Private").locator(".lit-section-head"));
    await a.getByRole("button", { name: "Move to Private", exact: true }).click();
    await expect(treeItem(a, p.title, "Private")).toBeVisible();
    await expect(treeItem(b, p.title)).toBeHidden({ timeout: 5000 });

    // (A long Workspace list would need scrolling mid-drag, which Playwright cannot do; fold it.)
    const workspace = sidebarSection(a, "Workspace");
    const toggle = workspace.locator(".lit-section-title");
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await treeItem(a, p.title, "Private").dragTo(workspace.locator(".lit-section-head"));
    // Moving the open page reveals it. A second click would collapse the section again.
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await expect(treeItem(a, p.title, "Workspace")).toBeVisible();
    // Dropped on the header: first in the section.
    expect((await sectionTitles(a, "Workspace"))[0]).toBe(p.title);
    await expect(treeItem(b, p.title, "Workspace")).toBeVisible({ timeout: 5000 });
    await closeBoth(a, b);
  });
});

test.describe("sidebar: item menu", () => {
  test("rename from the ••• menu updates the sidebar, title and breadcrumb @smoke", async ({ user: page }) => {
    const p = await apiPage(page, { title: uniq("Old name") });
    await page.goto(`/p/${p.id}`);
    const menu = await openItemMenu(page, treeItem(page, p.title));
    await menu.locator(".lit-menu-item", { hasText: "Rename" }).click();
    const input = page.locator(".lit-rename input");
    await expect(input).toBeFocused();
    await expect(input).toHaveValue(p.title);
    const name = uniq("New name");
    await input.fill(name);
    await input.press("Enter");
    await expect(page.locator(".lit-rename")).toHaveCount(0);
    await expect(treeItem(page, name)).toBeVisible();
    await expect(page.locator(".lit-title")).toHaveValue(name);
    await expect(page.locator(".lit-crumbs")).toContainText(name);
    await page.reload();
    await expect(page.locator(".lit-title")).toHaveValue(name);

    // Escape cancels.
    const menu2 = await openItemMenu(page, treeItem(page, name));
    await menu2.locator(".lit-menu-item", { hasText: "Rename" }).click();
    await page.locator(".lit-rename input").fill("Should not stick");
    await page.keyboard.press("Escape");
    await expect(page.locator(".lit-rename")).toHaveCount(0);
    await expect(treeItem(page, name)).toBeVisible();
  });

  test("reordering Favorites is personal and leaves the page tree alone", async ({ browser }) => {
    const a = await signIn(browser, uniq("Order"));
    const b = await signIn(browser, uniq("Other"));
    const x = await apiPage(a, { title: uniq("First") });
    const y = await apiPage(a, { title: uniq("Second") });
    for (const item of [x, y]) expect((await a.request.post(`/api/favorites/${item.id}`)).ok()).toBeTruthy();
    await a.reload();
    const fav = (title: string) => treeItem(a, title, "Favorites");
    await expect(fav(x.title)).toBeVisible();
    const tree = await apiTree(a);
    await dragRow(a, fav(y.title), fav(x.title), "before");
    await expect.poll(() => sectionTitles(a, "Favorites")).toEqual([y.title, x.title]);
    await a.reload();
    await expect.poll(() => sectionTitles(a, "Favorites")).toEqual([y.title, x.title]);
    expect((await b.request.patch(`/api/favorites/${x.id}`, { data: { target: y.id, after: false } })).status()).toBe(404);
    expect(await apiTree(a)).toEqual(tree);
    await closeBoth(a, b);
  });

  test("favorites: add from the ••• menu, open, remove; another user's favorites are separate", async ({ browser }) => {
    const a = await signIn(browser, uniq("Alice Fav"));
    const b = await signIn(browser, uniq("Bob Fav"));
    const p = await apiPage(a, { title: uniq("Starred") });
    await a.goto("/");
    const empty = sidebarSection(a, "Favorites").getByText("Star a page to keep it here", { exact: true });
    await expect(empty).toBeVisible();
    const menu = await openItemMenu(a, treeItem(a, p.title, "Workspace"));
    await menu.locator(".lit-menu-item", { hasText: "Add to Favorites" }).click();
    const fav = treeItem(a, p.title, "Favorites");
    await expect(fav).toBeVisible();
    await expect(empty).toBeHidden();
    await fav.click();
    await expect(a).toHaveURL(new RegExp(p.id));
    await expect(a.locator(".lit-topbar [title='Remove from Favorites']")).toBeVisible();

    // Bob sees an empty section. His list stays independent of Alice’s.
    await b.reload();
    await expect(treeItem(b, p.title, "Workspace")).toBeVisible();
    await expect(sidebarSection(b, "Favorites").getByText("Star a page to keep it here", { exact: true })).toBeVisible();
    await expect(sidebarSection(b, "Favorites").locator(".lit-tree-item")).toHaveCount(0);

    // Removing from the top bar star updates the sidebar.
    await a.locator(".lit-topbar [title='Remove from Favorites']").click();
    await expect(sidebarSection(a, "Favorites").locator(".lit-tree-item")).toHaveCount(0);
    await expect(empty).toBeVisible();
    await closeBoth(a, b);
  });
});

test.describe("sidebar: recents", () => {
  test("Recents lists visited pages newest first and View all opens search", async ({ user: page }) => {
    const x = await apiPage(page, { title: uniq("Visited X") });
    const y = await apiPage(page, { title: uniq("Visited Y") });
    await page.goto(`/p/${x.id}`);
    await expect(page.locator(".lit-title")).toHaveValue(x.title);
    await page.locator(".lit-sidebar .lit-tree-item", { hasText: y.title }).first().click();
    await expect(page.locator(".lit-title")).toHaveValue(y.title);
    await expect.poll(async () => (await sectionTitles(page, "Recents")).slice(0, 2)).toEqual([y.title, x.title]);
    await page.getByRole("button", { name: "Collapse Recents" }).click();
    await expect(treeItem(page, x.title, "Recents")).toBeHidden();
    await page.getByRole("button", { name: "Expand Recents" }).click();
    await treeItem(page, x.title, "Recents").click();
    await expect(page).toHaveURL(new RegExp(x.id));
    await sidebarSection(page, "Recents").locator(".lit-tree-add", { hasText: "View all" }).click();
    await expect(page.locator(".lit-qs")).toBeVisible();
  });
});

test.describe("sidebar: picking a page", () => {
  test("direct navigation reveals a branch past More in a collapsed section", async ({ user: page }) => {
    await apiPage(page, { title: uniq("First"), isPrivate: true, position: 1 });
    const root = await apiPage(page, { title: uniq("Hidden"), isPrivate: true, position: 2 });
    const child = await apiPage(page, { title: uniq("Nested"), parentId: root.id });
    await page.evaluate(() => {
      localStorage.setItem("lit:section:Private", "1");
      localStorage.setItem("lit:section-opts", JSON.stringify({ private: { show: 1 } }));
    });
    await page.goto(`/p/${child.id}`);
    await expect(treeItem(page, child.title, "Private")).toBeInViewport();
    await expect(sidebarSection(page, "Private").locator(".lit-section-more-row")).toBeVisible();
  });
});
