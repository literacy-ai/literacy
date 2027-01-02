import { test, modKey, expect, apiPage, grantClipboard, treeItem, uniq } from "./fixtures";
import type { Page } from "@playwright/test";
import { api, makeDb, openDb, popover, rowsOf, viewOf } from "./dbHelpers";

const settings = async (page: Page) => {
  await page.locator(".lit-db-tools").getByTitle("View settings").click();
  const menu = popover(page);
  await expect(menu.getByText("View settings", { exact: true })).toBeVisible();
  return menu;
};

test.describe("layout options", () => {

  test("layout grid switches type; per-layout options save to the view @smoke", async ({ user: page }) => {
    const db = await makeDb(page);
    await openDb(page, db, "table");
    const layout = async () => {
      const m = await settings(page);
      await m.getByRole("button", { name: /^Layout/ }).click();
      return popover(page);
    };
    let l = await layout();
    await expect(l.getByRole("button", { name: "Table", pressed: true })).toBeVisible();
    for (const t of ["Show vertical lines", "Show page icon", "Wrap all columns"]) await expect(l.getByRole("switch", { name: t })).toBeVisible();
    await expect(l.getByRole("switch", { name: "Show vertical lines" })).toHaveAttribute("aria-checked", "true");
    await l.getByRole("switch", { name: "Show vertical lines" }).click();
    await l.getByRole("switch", { name: "Wrap all columns" }).click();
    await expect.poll(async () => viewOf(page, db.id, "v_table")).toMatchObject({ verticalLines: false, wrapAll: true });
    await expect(l.getByRole("switch", { name: "Show vertical lines" })).toHaveAttribute("aria-checked", "false");
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");

    await page.locator(".lit-db-tab", { hasText: "Board" }).click();
    l = await layout();
    for (const t of ["Card preview", "Card size", "Load limit"]) await expect(l.getByRole("button", { name: new RegExp(`^${t}`) })).toBeVisible();
    for (const t of ["Fit image", "Color columns", "Show page icon", "Wrap all properties"]) await expect(l.getByRole("switch", { name: t })).toBeVisible();
    await l.getByRole("button", { name: /^Card size/ }).click();
    await popover(page).getByRole("button", { name: "Large" }).click();
    await expect(l.getByRole("button", { name: /^Card size/ })).toContainText("Large");
    await l.getByRole("button", { name: /^Load limit/ }).click();
    await popover(page).getByRole("button", { name: "25 pages" }).click();
    await l.getByRole("switch", { name: "Color columns" }).click();
    await expect.poll(async () => viewOf(page, db.id, "v_board")).toMatchObject({ cardSize: "large", loadLimit: 25, colorColumns: false });
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");

    await page.locator(".lit-db-tab", { hasText: "Calendar" }).click();
    l = await layout();
    await l.getByRole("button", { name: /^Show calendar as/ }).click();
    await popover(page).getByRole("button", { name: "Week" }).click();
    await l.getByRole("switch", { name: "Show weekends" }).click();
    await l.getByRole("switch", { name: "Start week on Monday" }).click();
    await expect.poll(async () => viewOf(page, db.id, "v_cal")).toMatchObject({ calendarMode: "week", showWeekends: false, weekStartsMonday: true });

    // Changing the layout type from the grid.
    await l.getByRole("button", { name: "Gallery" }).click();
    await expect(page.locator(".lit-db-body-gallery")).toBeVisible();
    await expect.poll(async () => (await viewOf(page, db.id, "v_cal")).type).toBe("gallery");

    // A shared ?v= link opens its view, not the last one used.
    await page.goto(`/p/${db.id}?v=v_list`);
    await expect(page.locator(".lit-db-body-list")).toBeVisible();
  });
});

test.describe("property visibility", () => {
  test("search, shown and hidden sections, Hide all / Show all, drag to reorder", async ({ user: page }) => {
    const db = await makeDb(page);
    const { schema } = await rowsOf(page, db.id);
    await api(page, "PATCH", `databases/${db.id}`, { views: schema.views.map((v: any) => (v.id === "v_table" ? { ...v, hidden: ["notes"] } : v)) });
    await openDb(page, db, "table");
    const m = await settings(page);
    await m.getByRole("button", { name: /^Property visibility/ }).click();
    const pv = popover(page);
    await expect(pv.getByText("Shown in Table")).toBeVisible();
    await expect(pv.getByText("Hidden in Table")).toBeVisible();
    await expect(pv.locator(".lit-db-vis-section").nth(1).locator(".lit-db-visrow-name")).toHaveText(["Notes"]);
    await pv.getByPlaceholder("Search for a property...").fill("pri");
    await expect(pv.locator(".lit-db-visrow-name")).toHaveText(["Priority"]);
    await pv.getByPlaceholder("Search for a property...").fill("");
    // Eye toggle.
    await pv.getByRole("button", { name: "Hide Priority" }).click();
    await expect.poll(async () => (await viewOf(page, db.id, "v_table")).hidden).toEqual(["notes", "priority"]);
    await expect(page.locator(".lit-db-th", { hasText: "Priority" })).toHaveCount(0);
    await pv.getByRole("button", { name: "Show all" }).click();
    await expect.poll(async () => (await viewOf(page, db.id, "v_table")).hidden).toEqual([]);
    await pv.getByRole("button", { name: "Hide all" }).click();
    await expect.poll(async () => (await viewOf(page, db.id, "v_table")).hidden.length).toBe(13);
    await pv.getByRole("button", { name: "Show all" }).click();
    await expect.poll(async () => (await viewOf(page, db.id, "v_table")).hidden).toEqual([]);

    // Drag "Due" above "Status" by its handle.
    const handle = pv.getByLabel("Reorder Due");
    const target = pv.locator('[data-prop="status"]');
    await pv.locator('[data-prop="due"]').hover();
    const hb = (await handle.boundingBox())!;
    const tb = (await target.boundingBox())!;
    await page.mouse.move(hb.x + hb.width / 2, hb.y + hb.height / 2);
    await page.mouse.down();
    await page.mouse.move(hb.x + 4, tb.y + 10, { steps: 5 });
    await page.mouse.move(hb.x + 4, tb.y + 6, { steps: 3 });
    await page.mouse.up();
    await expect.poll(async () => (await viewOf(page, db.id, "v_table")).order.slice(0, 3)).toEqual(["title", "due", "status"]);
    await expect(page.locator(".lit-db-thead .lit-db-th-name").nth(1)).toHaveText("Due");
  });
});

test.describe("view tabs", () => {
  test("undo and redo adding, duplicating and deleting a view restore its original identity", async ({ user: page }) => {
    const db = await makeDb(page);
    await openDb(page, db, "table");
    const mod = await modKey(page);
    const ids = () => page.locator(".lit-db-tab[data-view]").evaluateAll(tabs => tabs.map(t => t.getAttribute("data-view")));
    const original = await ids();
    await page.getByTitle("Add a view").click();
    await popover(page).getByRole("button", { name: "Board" }).click();
    await expect(page.locator(".lit-db-tab.lit-active")).toHaveText("Board 1");
    await page.keyboard.press("Escape");
    const added = await ids();
    await page.locator(".lit-db-tab.lit-active").click();
    await popover(page).getByText("Duplicate view").click();
    await expect.poll(async () => (await ids()).length).toBe(7);
    const duplicate = await ids();
    await page.locator(".lit-db-tab.lit-active").click();
    await popover(page).getByText("Delete view").click();
    await expect.poll(ids).toEqual(added);
    for (const expected of [duplicate, added, original]) {
      await page.keyboard.press(`${mod}+z`);
      await expect.poll(ids).toEqual(expected);
    }
    for (const expected of [added, duplicate, added]) {
      await page.keyboard.press(`${mod}+Shift+z`);
      await expect.poll(ids).toEqual(expected);
    }
    await expect.poll(async () => (await rowsOf(page, db.id)).schema.views.map(v => v.id)).toEqual(added);
  });
});

test("wrapped text cells keep their line breaks", async ({ user: page }) => {
  const db = await makeDb(page, { rows: 1 });
  const { schema } = await rowsOf(page, db.id);
  await api(page, "PATCH", `databases/${db.id}`, { views: schema.views.map((v) => (v.id === "v_table" ? { ...v, wrapAll: true } : v)) });
  await api(page, "PATCH", `pages/${db.rows[0].id}`, { props: { notes: "- First point\n- Second point" } });
  await openDb(page, db);
  const text = page.locator('[data-cell$=":notes"] .lit-db-text');
  await expect(text).toHaveText("- First point\n- Second point", { useInnerText: true });
  expect(await text.evaluate((el) => el.getBoundingClientRect().height)).toBeGreaterThan(30);
});

test("the address names the view shown, so Copy link and links in pages open that view", async ({ user: page }) => {
  const db = await makeDb(page);
  await openDb(page, db, "table");
  await expect(page).toHaveURL(new RegExp(`/p/${db.id}[^?]*\\?v=v_table$`));

  // Switching views replaces the address without adding Back steps.
  const steps = await page.evaluate(() => history.length);
  await page.locator(".lit-db-tab", { hasText: "Board" }).click();
  await expect(page.locator(".lit-db-body-board")).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`\\?v=v_board$`));
  expect(await page.evaluate(() => history.length)).toBe(steps);
  await page.reload();
  await expect(page.locator(".lit-db-body-board")).toBeVisible();

  // Cmd+L copies the link to the view shown.
  await grantClipboard(page);
  await page.locator(".lit-db-body-board").click({ position: { x: 5, y: 5 } });
  await page.keyboard.press(`${await modKey(page)}+KeyL`);
  await expect(page.locator(".lit-toast", { hasText: "Copied page link to clipboard" })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(page.url());

  // A link to a view in a page opens it in the app, not in a new window.
  const host = await apiPage(page, { title: uniq("Host") });
  await api(page, "POST", `agent/pages/${host.id}/blocks`, { markdown: `See [the list view](/p/${db.id}?v=v_list).` });
  await page.goto(`/p/${host.id}`);
  await page.getByRole("link", { name: "the list view" }).click();
  await expect(page.locator(".lit-db-body-list")).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/p/${db.id}[^?]*\\?v=v_list$`));
  expect(page.context().pages()).toHaveLength(1);

  // Followed from the side peek while the database stays open: it switches to that view.
  await page.locator(".lit-db-tab", { hasText: "Table" }).click();
  await expect(page).toHaveURL(new RegExp(`\\?v=v_table$`));
  await treeItem(page, host.title, "Workspace").click({ modifiers: ["Alt"] });
  await page.locator(".lit-page-peek").getByRole("link", { name: "the list view" }).click();
  await expect(page.locator(".lit-db-body-list")).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`\\?v=v_list$`));

  // A plain link to the open database isn't a new step.
  const before = await page.evaluate(() => history.length);
  await treeItem(page, db.title, "Workspace").click();
  await expect(page).toHaveURL(new RegExp(`\\?v=v_list$`));
  expect(await page.evaluate(() => history.length)).toBe(before);
});
