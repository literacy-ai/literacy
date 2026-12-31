import type { Page } from "@playwright/test";
import { api } from "./dbHelpers";
import { apiPage, apiTree, editor, expect, modKey, newPage, pageRoute, signIn, test, treeItem, uniq } from "./fixtures";

async function expectEmptyTable(page: Page, id: string) {
  await expect(page.locator(".lit-db-table-outer")).toBeVisible();
  await expect(page).toHaveURL(pageRoute(id));
  await expect(page.locator(".lit-new-hint, .lit-page-body .lit-editor")).toHaveCount(0);
  expect(await api(page, "GET", `databases/${id}`)).toMatchObject({
    schema: { pageId: id, views: [{ type: "table" }] }, rows: [],
  });
}

for (const nested of [false, true]) {
  test(`New database creates one table ${nested ? "inside the current page" : "in Private with no page open"}`, async ({ user: page }) => {
    const parent = nested ? await newPage(page, { title: uniq("Shared") }) : null;
    if (parent) await editor(page);
    else await expect(page.locator(".lit-empty-workspace")).toBeVisible();
    const before = new Set((await apiTree(page)).map(p => p.id));
    await page.keyboard.press(`${await modKey(page)}+p`);
    const palette = page.getByRole("dialog", { name: "Command palette" });
    await expect(palette.locator(".lit-qs-title").filter({ hasText: /^New (page|subpage|database|private page)$/ }))
      .toHaveText(["New page", "New database", "New private page"]);
    for (const label of ["New page", "New database"]) {
      const option = palette.getByRole("option").filter({ has: page.getByText(label, { exact: true }) });
      await expect(option.locator(".lit-command-destination")).toContainText(parent?.title ?? "Private");
    }
    const database = palette.getByRole("option", { name: /New database/ });
    for (const query of ["database", "create", "table", "db"]) {
      await palette.getByRole("combobox").fill(query);
      await expect(database).toBeVisible();
    }
    await expect(database).toHaveAttribute("aria-selected", "true");
    await page.keyboard.press("Enter");
    await expect(page.locator(".lit-db-table-outer")).toBeVisible();
    // Other tests add pages to this workspace, too.
    const mine = async () => (await apiTree(page)).filter(p => !before.has(p.id) && (parent ? p.parentId === parent.id : p.isPrivate));
    const added = await mine();
    expect(added).toMatchObject([{ parentId: parent?.id ?? null, isPrivate: !nested }]);
    await expectEmptyTable(page, added[0].id);
    const title = page.locator(".lit-title");
    await expect(title).toBeFocused();
    await title.fill("רשימת קריאה");
    await title.press("Home");
    await title.press("Enter");
    await expect(title).toHaveValue("רשימת קריאה");
    await page.keyboard.press(`${await modKey(page)}+p`);
    // On a database, both go beside it. They never become rows.
    await expect(palette.locator(".lit-qs-title").filter({ hasText: /^New (page|database|private page)$/ }))
      .toHaveText(["New page", "New database", "New private page"]);
    const beside = palette.getByRole("option").filter({ has: page.getByText("New page", { exact: true }) });
    await expect(beside.locator(".lit-command-destination")).toContainText(parent?.title ?? "Private");
    await beside.click();
    await expect(title).toHaveValue("");
    await expect(page.locator(".lit-db-table-outer")).toHaveCount(0);
    expect((await mine()).filter(p => p.id !== added[0].id))
      .toMatchObject([{ kind: "page", parentId: parent?.id ?? null, isPrivate: !nested }]);
    expect((await api(page, "GET", `databases/${added[0].id}`)).rows).toEqual([]);
  });
}

test("Database converts a fresh workspace subpage in place", async ({ user: page }) => {
  const parent = await newPage(page, { title: uniq("Projects") });
  const row = treeItem(page, parent.title, "Workspace");
  await row.hover();
  await row.getByTitle("Add a page inside").click();
  const button = page.locator(".lit-new-hint").getByRole("button", { name: "Database", exact: true });
  await expect(button).toBeInViewport({ ratio: 0.99 });
  const before = await apiTree(page);
  const id = new URL(page.url()).pathname.split("/")[2];
  const title = uniq("Tasks");
  // Click before the title's save timer fires.
  await page.locator(".lit-title").fill(title);
  await button.click();
  await expectEmptyTable(page, id);
  await expect.poll(async () => (await api(page, "GET", `pages/${id}`)).page).toMatchObject({
    id, title, parentId: parent.id, isPrivate: false, kind: "database",
  });
  expect(await apiTree(page)).toHaveLength(before.length);
  await page.reload();
  await expectEmptyTable(page, id);
  await expect(page.locator(".lit-title")).toHaveValue(title);
});

test("a new page beside a shared database is shared, and needs edit access to the page around it", async ({ user: page, browser }) => {
  const top = await apiPage(page, { title: uniq("Shared table"), kind: "database" });
  await page.goto(`/p/${top.id}`);
  await expect(page.locator(".lit-db-table-outer")).toBeVisible();
  const palette = page.getByRole("dialog", { name: "Command palette" });
  await page.keyboard.press(`${await modKey(page)}+p`);
  await palette.getByRole("option").filter({ has: page.getByText("New page", { exact: true }) }).click();
  await expect(page).not.toHaveURL(pageRoute(top.id));
  const id = new URL(page.url()).pathname.split("/")[2];
  expect((await api(page, "GET", `pages/${id}`)).page).toMatchObject({ parentId: null, databaseId: null, isPrivate: false });

  // Someone who can only open the database can't add pages around it.
  const parent = await apiPage(page, { title: uniq("Closed"), isPrivate: true });
  const inner = await apiPage(page, { title: uniq("Open table"), kind: "database", parentId: parent.id });
  const other = await signIn(browser, uniq("Visitor"));
  const email = (await api(other, "GET", "bootstrap")).user.email;
  await api(page, "POST", `pages/${inner.id}/sharing/invite`, { people: [{ email }], level: "edit" });
  await other.goto(`/p/${inner.id}`);
  await expect(other.locator(".lit-db-table-outer")).toBeVisible();
  await other.keyboard.press(`${await modKey(other)}+p`);
  const theirs = other.getByRole("dialog", { name: "Command palette" });
  await expect(theirs.getByText("Copy page link", { exact: true })).toBeVisible();
  await expect(theirs.getByText("New private page", { exact: true })).toBeVisible();
  await expect(theirs.locator(".lit-qs-title").filter({ hasText: /^New (page|database)$/ })).toHaveCount(0);
  await other.context().close();
});

test("conversion refuses a late body edit or child without hiding either", async ({ user: page }) => {
  const note = await apiPage(page);
  const parent = await apiPage(page);
  const child = await apiPage(page, { parentId: parent.id });
  const body = `agent/pages/${note.id}/content`;
  await api(page, "PUT", body, { markdown: "Keep these notes" });
  for (const { id } of [note, parent]) {
    expect((await page.request.post(`/api/pages/${id}/database`)).status()).toBe(409);
    expect((await api(page, "GET", `pages/${id}`)).page.kind).toBe("page");
  }
  expect((await api(page, "GET", body)).markdown).toContain("Keep these notes");
  expect((await api(page, "GET", `pages/${child.id}`)).page.parentId).toBe(parent.id);
});

test("a second editor blocks conversion even before the first edit is saved", async ({ user: page }) => {
  const note = await newPage(page, { title: uniq("Notes") });
  const url = `/api/pages/${note.id}/database`;
  const other = await page.context().newPage();
  await editor(page);
  await other.goto(`/p/${note.id}`);
  const ed = await editor(other);
  expect((await page.request.post(url)).status()).toBe(409);
  await ed.click();
  await other.keyboard.type("In progress");
  await expect(await editor(page)).toContainText("In progress");
  await other.close();
  expect((await page.request.post(url)).status()).toBe(409);
  await expect(await editor(page)).toContainText("In progress");
});

test("only one conversion can succeed and only in the original workspace", async ({ page }) => {
  await page.request.post("/auth/dev", { data: { name: uniq("Two workspaces") }, failOnStatusCode: true });
  const { id } = await apiPage(page, { isPrivate: true });
  const url = `/api/pages/${id}/database`;
  const home = (await api(page, "GET", "bootstrap")).workspace.id;
  const other = await api(page, "POST", "workspaces", { name: uniq("Other") });
  const convert = (ws: string) => page.request.post(url, { headers: { "X-Workspace": ws } });
  expect((await convert(other.id)).status()).toBe(404);
  const results = await Promise.all([convert(home), convert(home)]);
  expect(results.map(r => r.status()).sort()).toEqual([200, 409]);
  // A command from a tab still showing the old page must not create a row.
  const stale = await page.request.post("/api/pages", {
    headers: { "X-Workspace": home }, data: { parentId: id, asSubpage: true, kind: "database" },
  });
  expect(stale.status()).toBe(409);
});
