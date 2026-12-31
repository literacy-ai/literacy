import { test, expect, apiPage, pageErrors, treeItem, uniq } from "./fixtures";

const saved = async (page: import("@playwright/test").Page, id: string) =>
  (await (await page.request.get(`/api/pages/${id}`)).json()).page.title;

test("a title typed offline is saved once the connection is back, even from another page", async ({ user: page }) => {
  const [first, second] = [await apiPage(page, { title: uniq("Draft"), isPrivate: true }), await apiPage(page, { title: uniq("Other"), isPrivate: true })];
  // Offline, only a page opened before can be shown.
  await page.goto(`/p/${second.id}`);
  await expect(page.locator(".lit-title")).toHaveValue(second.title);
  await treeItem(page, first.title, "Private").click();
  const title = page.locator(".lit-title");
  await expect(title).toHaveValue(first.title);
  await page.waitForTimeout(500);

  await page.context().setOffline(true);
  const name = uniq("Renamed");
  await title.fill(name);
  await page.waitForTimeout(800);
  await treeItem(page, second.title, "Private").click();
  await expect(title).toHaveValue(second.title);
  await expect(treeItem(page, name, "Private")).toBeVisible();
  expect(await saved(page, first.id)).toBe(first.title);

  await page.context().setOffline(false);
  await expect.poll(() => saved(page, first.id)).toBe(name);
  pageErrors(page).length = 0; // the failed requests above
});

test("a title is sent again after server errors, and a refused one says why", async ({ user: page }) => {
  const p = await apiPage(page, { title: uniq("Draft"), isPrivate: true });
  await page.goto(`/p/${p.id}`);
  const title = page.locator(".lit-title");
  await expect(title).toHaveValue(p.title);
  let status = 503;
  await page.route(`**/api/pages/${p.id}`, (r) => r.request().method() === "PATCH" && status
    ? r.fulfill({ status, json: { error: status === 503 ? "Down" : "This page is locked" } }) : r.fallback());
  const name = uniq("Renamed");
  await title.fill(name);
  await title.blur();
  await expect(page.locator(".lit-toast")).toContainText("Could not save the title. Trying again…");
  await expect(title).toHaveValue(name);
  status = 0;
  await expect.poll(() => saved(page, p.id)).toBe(name);

  status = 423;
  await title.fill("Refused");
  await title.blur();
  await expect(page.locator(".lit-toast").last()).toContainText("This page is locked");
  await expect(title).toHaveValue(name);
  expect(await saved(page, p.id)).toBe(name);
  pageErrors(page).length = 0; // the failed requests above
});

test("cells edited offline are saved in order once back, and a refused edit goes back", async ({ user: page }) => {
  const db = await apiPage(page, { title: uniq("Plan"), kind: "database", isPrivate: true });
  // A click on a title opens its row: the title is edited from the Notes cell beside it.
  const props = await page.request.patch(`/api/databases/${db.id}`, {
    data: { properties: [{ id: "title", name: "Name", type: "text" }, { id: "notes", name: "Notes", type: "text" }] },
  });
  expect(props.ok()).toBe(true);
  const row = await (await page.request.post(`/api/databases/${db.id}/rows`, { data: { title: "Before" } })).json();
  await page.goto(`/p/${db.id}`);
  const cell = page.locator('.lit-db-tr [data-cell$=":title"]').first();
  const notes = page.locator('.lit-db-tr [data-cell$=":notes"]').first();
  const field = page.locator(".lit-db-textpop textarea");
  const editTitle = async () => {
    await notes.click();
    await page.keyboard.press("Escape");
    await expect(field).toHaveCount(0);
    await page.keyboard.press("ArrowLeft");
    await page.keyboard.press("Enter");
  };
  const type = async (text: string) => {
    await editTitle();
    await field.fill(text);
    await field.press("Enter");
    await expect(cell).toContainText(text);
  };
  await expect(cell).toContainText("Before");
  await page.context().setOffline(true);
  await type("One");
  await type("Two");
  await page.waitForTimeout(1500);
  await expect(cell).toContainText("Two");
  await expect(page.locator(".lit-toast")).toHaveCount(0);
  await page.context().setOffline(false);
  await expect.poll(() => saved(page, row.id)).toBe("Two");
  await expect(cell).toContainText("Two");

  await page.route(`**/api/pages/${row.id}`, (r) => r.request().method() === "PATCH"
    ? r.fulfill({ status: 423, json: { error: "This page is locked" } }) : r.fallback());
  await editTitle();
  await field.fill("Refused");
  await field.press("Enter");
  await expect(page.locator(".lit-toast")).toContainText("This page is locked");
  await expect(cell).toContainText("Two");
  pageErrors(page).length = 0; // the failed requests above
});
