import { test, expect, signIn, pageErrors, uniq, apiPage, apiTree, editor, treeItem, openPageMenu } from "./fixtures";
import type { Page } from "@playwright/test";

async function openTrash(page: Page) {
  await page.locator(".lit-sidebar .lit-side-btn", { hasText: "Trash" }).click();
  const panel = page.locator(".lit-trash");
  await expect(panel).toBeVisible();
  await expect(panel.locator("input")).toBeFocused();
  return panel;
}
const trashItem = (page: Page, title: string) => page.locator(".lit-trash-item", { hasText: title });

test.describe("trash", () => {
  test("trashed pages are listed with their path, filter by title, and restore to their place @smoke", async ({ user: page }) => {
    const parent = await apiPage(page, { title: uniq("Trash home") });
    const child = await apiPage(page, { title: uniq("Binned"), parentId: parent.id });
    await page.request.delete(`/api/pages/${child.id}`);
    await page.goto(`/p/${parent.id}`);
    const panel = await openTrash(page);
    const item = trashItem(page, child.title);
    await expect(item).toBeVisible();
    await expect(item.locator(".lit-trash-path")).toHaveText(parent.title);

    await panel.locator("input").fill(child.title.split(" ")[1]);
    await expect(panel.locator(".lit-trash-item")).toHaveCount(1);
    await panel.locator("input").fill("no such page zzzz");
    await expect(panel.locator(".lit-empty-note")).toHaveText("No matches");
    await panel.locator("input").fill("");

    await item.hover();
    await item.locator("[title='Restore']").click();
    await expect(page.locator(".lit-toast", { hasText: "Page restored" })).toBeVisible();
    await expect(trashItem(page, child.title)).toHaveCount(0);
    await expect.poll(async () => (await apiTree(page)).find((n) => n.id === child.id)?.parentId).toBe(parent.id);
    await page.keyboard.press("Escape");
    const row = treeItem(page, parent.title);
    await row.hover();
    await row.locator(".lit-tree-toggle").click();
    await expect(treeItem(page, child.title)).toBeVisible();
  });

  test("a trashed page opens read-only with a banner and can be restored from it", async ({ user: page }) => {
    const p = await apiPage(page, { title: uniq("Read only") });
    await page.goto(`/p/${p.id}`);
    const ed = await editor(page);
    await ed.click();
    await page.keyboard.type("Keep me safe");
    await page.waitForTimeout(1500);
    await page.request.delete(`/api/pages/${p.id}`);
    await page.goto("/");
    await openTrash(page);
    await trashItem(page, p.title).click();
    await expect(page).toHaveURL(new RegExp(p.id));
    await expect(page.locator(".lit-deleted-banner")).toContainText("This page is in Trash");
    await expect(page.locator(".lit-title")).toHaveAttribute("readonly", "");
    await expect(page.locator(".lit-editor .bn-editor")).toHaveAttribute("contenteditable", "false");
    await expect(page.locator(".lit-editor .bn-editor")).toContainText("Keep me safe");
    await page.locator(".lit-deleted-banner .lit-banner-btn", { hasText: "Restore page" }).click();
    await expect(page.locator(".lit-deleted-banner")).toHaveCount(0);
    await expect(treeItem(page, p.title)).toBeVisible();
    await expect(page.locator(".lit-editor .bn-editor")).toHaveAttribute("contenteditable", "true");
  });

  test("trashing a parent takes its sub-pages along; restoring brings them back", async ({ user: page }) => {
    const parent = await apiPage(page, { title: uniq("Family") });
    const kid = await apiPage(page, { title: uniq("Kid"), parentId: parent.id });
    await page.goto(`/p/${parent.id}`);
    const menu = await openPageMenu(page);
    await menu.locator(".lit-menu-item", { hasText: "Move to Trash" }).click();
    await expect(treeItem(page, parent.title)).toBeHidden();
    await openTrash(page);
    await expect(trashItem(page, parent.title)).toBeVisible();
    await expect(trashItem(page, kid.title)).toHaveCount(0); // listed once, under its parent
    await trashItem(page, parent.title).hover();
    await trashItem(page, parent.title).locator("[title='Restore']").click();
    await expect.poll(async () => (await apiTree(page)).map((n) => n.id)).toEqual(expect.arrayContaining([parent.id, kid.id]));
  });

  test("restoring a sub-page whose parent is still in Trash puts it at the top level", async ({ user: page }) => {
    const parent = await apiPage(page, { title: uniq("Gone parent") });
    const kid = await apiPage(page, { title: uniq("Orphan"), parentId: parent.id });
    await page.request.delete(`/api/pages/${kid.id}`);
    await page.request.delete(`/api/pages/${parent.id}`);
    await page.goto("/");
    await openTrash(page);
    await trashItem(page, kid.title).hover();
    await trashItem(page, kid.title).locator("[title='Restore']").click();
    await expect(treeItem(page, kid.title, "Workspace")).toBeVisible();
    expect((await apiTree(page)).find((n) => n.id === kid.id)?.parentId).toBeNull();
  });

  test("Delete from Trash asks in a dialog first, then removes the page for good @smoke", async ({ user: page }) => {
    const p = await apiPage(page, { title: uniq("Forever") });
    await page.request.delete(`/api/pages/${p.id}`);
    await page.goto("/");
    const panel = await openTrash(page);
    const item = trashItem(page, p.title);
    await item.hover();
    await item.locator("[title='Delete from Trash']").click();
    const dialog = page.getByRole("alertdialog");
    await expect(dialog).toContainText("Are you sure you want to delete this page from Trash?");
    // Cancel (and Escape) keep the page and the panel.
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(panel).toBeVisible();
    await expect(item).toBeVisible();
    await item.hover();
    await item.locator("[title='Delete from Trash']").click();
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(panel).toBeVisible();
    expect((await page.request.get(`/api/pages/${p.id}`)).status()).toBe(200);

    await item.hover();
    await item.locator("[title='Delete from Trash']").click();
    await dialog.getByRole("button", { name: "Yes. Delete this page" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(item).toHaveCount(0);
    await expect(panel).toBeVisible();
    expect((await page.request.get(`/api/pages/${p.id}`)).status()).toBe(404);
  });

  test("restoring shows a toast whose Undo puts the page back in Trash", async ({ user: page }) => {
    const p = await apiPage(page, { title: uniq("Undo restore") });
    await page.request.delete(`/api/pages/${p.id}`);
    await page.goto("/");
    await openTrash(page);
    const item = trashItem(page, p.title);
    await item.hover();
    await item.locator("[title='Restore']").click();
    const toast = page.locator(".lit-toast", { hasText: "Page restored" });
    await expect(item).toHaveCount(0);
    await toast.getByRole("button", { name: "Undo" }).click();
    await expect.poll(async () => (await (await page.request.get(`/api/pages/${p.id}`)).json()).page.deletedAt).toBeTruthy();
    await page.keyboard.press("Escape");
    await openTrash(page);
    await expect(item).toBeVisible();
  });

  test("the trash updates live and hides other users' private pages", async ({ browser }) => {
    const a = await signIn(browser, "Alice Trash");
    const b = await signIn(browser, "Bob Trash");
    const shared = await apiPage(b, { title: uniq("Bob shared bin") });
    const priv = await apiPage(b, { title: uniq("Bob private bin"), isPrivate: true });
    // The new row moves the Trash button. Wait for Alice's sidebar to update
    // before clicking so the pointer cannot land on the row above it.
    await expect(treeItem(a, shared.title)).toBeVisible();
    // Let the panel's first load finish (an invalidation during a query's very first fetch is
    // folded into that fetch by react-query, so it could show the list from before the delete).
    await Promise.all([a.waitForResponse((r) => r.url().includes("/api/trash")), openTrash(a)]);
    await b.request.delete(`/api/pages/${shared.id}`);
    await b.request.delete(`/api/pages/${priv.id}`);
    await expect(trashItem(a, shared.title)).toBeVisible({ timeout: 5000 });
    await expect(trashItem(a, priv.title)).toHaveCount(0);
    await openTrash(b);
    await expect(trashItem(b, priv.title)).toBeVisible();
    for (const p of [a, b]) {
      expect(pageErrors(p)).toEqual([]);
      await p.context().close();
    }
  });
});

test("Empty Trash confirms an unfiltered list, removes subpages and leaves later arrivals and live tabs alone", async ({ browser }) => {
  const page = await signIn(browser, uniq("Empty Trash"));
  try {
    // Give this destructive test its own workspace, independent of every other test.
    const created = await page.request.post("/api/workspaces", { data: { name: uniq("Bin") } });
    expect(created.ok()).toBe(true);
    const keep = await apiPage(page, { title: uniq("Keep") });
    const parent = await apiPage(page, { title: uniq("Folder") });
    const child = await apiPage(page, { title: uniq("Child"), parentId: parent.id });
    const other = await apiPage(page, { title: uniq("Another page") });
    const late = await apiPage(page, { title: uniq("Later") });
    await page.addInitScript(() => localStorage.setItem("lit:page-tabs", "on"));
    await page.goto(`/p/${keep.id}`);
    const tabs = page.getByRole("tablist", { name: "Page tabs" }).getByRole("tab");
    for (const p of [parent, other]) await treeItem(page, p.title, "Workspace").click({ button: "middle" });
    await expect(tabs).toHaveCount(3);
    for (const p of [parent, other]) expect((await page.request.delete(`/api/pages/${p.id}`)).ok()).toBe(true);
    const panel = await openTrash(page);
    const empty = panel.getByRole("button", { name: "Empty Trash" });
    const dialog = page.getByRole("alertdialog");
    await expect(panel.locator(".lit-trash-item")).toHaveCount(2);
    await panel.locator("input").fill(other.title);
    await expect(empty).toBeDisabled();
    await panel.locator("input").clear();
    await empty.click();
    await expect(dialog).toContainText("2 items and their subpages");
    await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(panel.locator(".lit-trash-item")).toHaveCount(2);
    await empty.click();
    await page.request.delete(`/api/pages/${late.id}`);
    await expect(panel.locator(".lit-trash-item")).toHaveCount(3);
    await expect(dialog).toContainText("2 items and their subpages");
    await dialog.getByRole("button", { name: "Empty Trash" }).click();
    await expect(panel.locator(".lit-trash-item")).toHaveCount(1);
    await expect(trashItem(page, late.title)).toBeVisible();
    await expect(tabs).toHaveCount(1);
    await expect(page).toHaveURL(new RegExp(keep.id));
    for (const p of [parent, other, child]) expect((await page.request.get(`/api/pages/${p.id}`)).status()).toBe(404);
    await empty.click();
    await expect(dialog).toContainText("1 item and its subpages");
    await dialog.getByRole("button", { name: "Empty Trash" }).click();
    await expect(panel.getByText("No pages in Trash")).toBeVisible();
    await expect(empty).toBeHidden();
    expect(pageErrors(page)).toEqual([]);
  } finally {
    await page.context().close();
  }
});

test("Empty Trash rejects stale, private and cross-workspace items without a partial deletion", async ({ browser }) => {
  const owner = await signIn(browser, uniq("Bin owner"));
  const other = await signIn(browser, uniq("Bin member"));
  try {
    const moveToTrash = async (page: Page) => {
      const p = await apiPage(page, { title: uniq("Private"), isPrivate: true });
      const result = await page.request.delete(`/api/pages/${p.id}`, { data: { history: true } });
      return { id: p.id, deletedAt: (await result.json()).deletedAt };
    };
    const mine = await moveToTrash(owner);
    const theirs = await moveToTrash(other);
    const empty = (items: typeof mine[]) => owner.request.post("/api/trash/empty", { data: { items } });
    expect((await empty([])).status()).toBe(400);
    expect((await empty([mine, theirs])).status()).toBe(409);
    expect((await other.request.get(`/api/pages/${theirs.id}`)).status()).toBe(200);
    const stale = await moveToTrash(owner);
    await owner.request.post(`/api/pages/${stale.id}/restore`);
    expect((await empty([mine, stale])).status()).toBe(409);
    await owner.request.delete(`/api/pages/${stale.id}`);
    expect((await empty([mine, stale])).status()).toBe(409);
    expect((await owner.request.get(`/api/pages/${mine.id}`)).status()).toBe(200);
    const created = await owner.request.post("/api/workspaces", { data: { name: uniq("Isolated bin") } });
    expect(created.ok()).toBe(true);
    const isolated = await moveToTrash(owner);
    expect((await empty([mine, isolated])).status()).toBe(409);
    expect((await empty([isolated])).ok()).toBe(true);
    expect((await owner.request.get(`/api/pages/${mine.id}`)).status()).toBe(200);
  } finally {
    await owner.context().close();
    await other.context().close();
  }
});

test("Empty Trash checks separately trashed children before deleting a parent", async ({ user: page }) => {
  const parent = await apiPage(page, { title: uniq("Nested bin") });
  const child = await apiPage(page, { title: uniq("Nested item"), parentId: parent.id });
  const trash = async (id: string) => {
    const res = await page.request.delete(`/api/pages/${id}`, { data: { history: true } });
    return { id, deletedAt: (await res.json()).deletedAt };
  };
  const first = await trash(child.id);
  const second = await trash(parent.id);
  const empty = (items: typeof first[]) => page.request.post("/api/trash/empty", { data: { items } });
  expect((await empty([second])).status()).toBe(409);
  const both = await empty([first, second]);
  expect(both.ok()).toBe(true);
  expect((await both.json()).deleted.sort()).toEqual([parent.id, child.id].sort());
});
