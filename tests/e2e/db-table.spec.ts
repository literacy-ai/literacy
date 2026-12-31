// Table interactions: bulk edit, undo, calculations, properties, row templates and CSV export.
import fs from "node:fs";
import { test, expect, modKey, openPageMenu } from "./fixtures";
import type { Page } from "@playwright/test";
import { api, cell, contextMenu, makeDb, openDb, popover, row, rowsOf, selected, selectTitle, viewOf } from "./dbHelpers";

const picked = (page: Page) => page.locator(".lit-db-tr.lit-row-selected .lit-db-title-text");

async function pick(page: Page, title: string, prop: string) {
  if (prop === "title") return selectTitle(page, title);
  await cell(page, title, prop).click();
  await page.keyboard.press("Escape");
  await expect(page.locator(".lit-popover")).toHaveCount(0);
  await expect(selected(page)).toHaveAttribute("data-cell", new RegExp(`:${prop}$`));
}

async function patchView(page: Page, dbId: string, viewId: string, patch: Record<string, unknown>) {
  const { schema } = await rowsOf(page, dbId);
  await api(page, "PATCH", `databases/${dbId}`, { views: schema.views.map((v: any) => (v.id === viewId ? { ...v, ...patch } : v)) });
}

async function patchProp(page: Page, dbId: string, propId: string, patch: Record<string, unknown>) {
  const { schema } = await rowsOf(page, dbId);
  await api(page, "PATCH", `databases/${dbId}`, { properties: schema.properties.map((p: any) => (p.id === propId ? { ...p, ...patch } : p)) });
}

/** Open a header's menu. */
async function headerMenu(page: Page, name: string) {
  await page.locator(".lit-db-th", { hasText: name }).first().click();
  const menu = popover(page);
  await expect(menu.locator(".lit-db-name-row input")).toBeVisible();
  return menu;
}

test("clicking a row's title opens the row; the keyboard still renames it in the table", async ({ user: page }) => {
  const db = await makeDb(page);
  await openDb(page, db);
  const first = db.rows[0].title;
  // The title shows a hand cursor and needs no OPEN button.
  await row(page, first).hover();
  await expect(cell(page, first, "title")).toHaveCSS("cursor", "pointer");
  await expect(row(page, first).getByText("OPEN", { exact: true })).toHaveCount(0);
  await cell(page, first, "title").locator(".lit-db-title-text").click();
  const peek = page.locator(".lit-db-peek");
  await expect(peek).toBeVisible();
  await expect(peek).toContainText(first);
  await expect(page.locator(".lit-db-td.lit-editing")).toHaveCount(0);
  // A click on the empty part of the cell opens it too.
  await peek.getByTitle("Close (Esc)").click();
  await expect(peek).toHaveCount(0);
  const second = db.rows[1].title;
  const box = (await cell(page, second, "title").boundingBox())!;
  await page.mouse.click(box.x + box.width - 90, box.y + box.height / 2);
  await expect(peek).toContainText(second);
  await peek.getByTitle("Close (Esc)").click();
  await expect(peek).toHaveCount(0);
  // Renaming from the table: select a cell in the row, move to the title, press Enter.
  await pick(page, second, "status");
  await page.keyboard.press("ArrowLeft");
  await expect(selected(page)).toHaveAttribute("data-cell", /:title$/);
  await page.keyboard.press("Enter");
  await expect(page.locator(".lit-db-td.lit-editing")).toHaveCount(1);
  await page.keyboard.press(`${await modKey(page)}+a`);
  await page.keyboard.type("Renamed in the table");
  await page.keyboard.press("Enter");
  await expect(row(page, "Renamed in the table")).toHaveCount(1);
  await expect(peek).toHaveCount(0);
});

test.describe("table row menu", () => {
  // the undo needs the copy's id, which the server's answer brings; pressed earlier, it waits.
  test("Cmd+Z right after Duplicate, before the server answers, still removes the copy", async ({ user: page }) => {
    const db = await makeDb(page);
    await openDb(page, db);
    const mod = await modKey(page);
    await expect(page.locator(".lit-db-tr")).toHaveCount(3);
    // The server makes the copy at once (a live event shows it), but its answer arrives late.
    let answered = false;
    await page.route(/\/duplicate$/, async (route) => {
      const response = await route.fetch();
      await new Promise((r) => setTimeout(r, 1500));
      answered = true;
      await route.fulfill({ response });
    });
    const m = await contextMenu(page, cell(page, "Alpha task", "notes"));
    await m.getByRole("button", { name: /^Duplicate/ }).click();
    await expect(page.locator(".lit-db-tr")).toHaveCount(4);
    await page.locator(".lit-db-table-outer").focus();
    await page.keyboard.press(`${mod}+z`);
    expect(answered).toBe(false);
    await expect(page.locator(".lit-db-tr")).toHaveCount(3);
    await expect.poll(async () => (await rowsOf(page, db.id)).rows.length).toBe(3);
    // Redo brings the copy back, and undo takes it away again.
    await page.keyboard.press(`${mod}+Shift+z`);
    await expect(page.locator(".lit-db-tr")).toHaveCount(4);
    await page.keyboard.press(`${mod}+z`);
    await expect(page.locator(".lit-db-tr")).toHaveCount(3);
  });
});

test.describe("table bulk edit and undo", () => {
  test("selected rows: the selection bar sets a property on all, Cmd+/ Edit property too, and the bar deletes", async ({ user: page }) => {
    const db = await makeDb(page);
    await openDb(page, db);
    const check = (title: string) => row(page, title).locator(".lit-db-rowcheck");
    await row(page, "Alpha task").hover();
    await check("Alpha task").click();
    await check("Gamma task").click({ modifiers: ["Shift"] });
    const bar = page.locator(".lit-db-selbar");
    await expect(bar).toBeVisible();
    await expect(bar.locator(".lit-db-selbar-count")).toHaveText("3 selected");
    // Quick buttons for the first shown properties.
    await expect(bar.locator(".lit-db-selbar-btn span")).toHaveText(["Status", "Priority", "Tags"]);
    await bar.locator(".lit-db-selbar-btn", { hasText: "Priority" }).click();
    await popover(page).locator(".lit-db-pickrow", { hasText: "Low" }).click();
    // Picking one option closes the picker; the rows stay selected.
    await expect(page.locator(".lit-popover")).toHaveCount(0);
    await expect(picked(page)).toHaveCount(3);
    await expect.poll(async () => (await rowsOf(page, db.id)).rows.map((r) => r.props.priority)).toEqual(["pr_low", "pr_low", "pr_low"]);

    // Cmd+Z undoes the bulk edit as one step.
    const mod = await modKey(page);
    await page.locator(".lit-db-table-outer").focus();
    await page.keyboard.press(`${mod}+z`);
    await expect.poll(async () => (await rowsOf(page, db.id)).rows.map((r) => r.props.priority)).toEqual(["pr_high", "pr_low", "pr_high"]);

    // Cmd+/ with the rows selected: Edit property > Done sets every checkbox.
    await expect(picked(page)).toHaveCount(3);
    await page.keyboard.press(`${mod}+/`);
    // The pointer can already be over Edit property when the menu opens,
    // making the submenu the last popover.
    const menu = page.locator(".lit-db-rowmenu");
    await expect(menu).toContainText("3 pages selected");
    await expect(menu.getByPlaceholder("Search actions…")).toHaveCount(0);
    await expect(menu.locator(".lit-menu-item .lit-menu-label")).toHaveText(["Edit property", "Duplicate", "Move to Trash"]);
    await page.keyboard.type("edit");
    const search = menu.getByPlaceholder("Search actions…");
    await expect(search).toHaveValue("edit");
    // The search box owns text editing: Delete must not remove the selected rows.
    await search.press("Home");
    await search.press("Delete");
    await expect(search).toHaveValue("dit");
    await expect(page.locator(".lit-db-tr")).toHaveCount(3);
    await search.fill("edit");
    await menu.getByText("Edit property").hover();
    await popover(page).getByRole("button", { name: "Done", exact: true }).click();
    await expect(bar).toHaveCount(0);
    await expect.poll(async () => (await rowsOf(page, db.id)).rows.map((r) => r.props.done)).toEqual([true, true, true]);

    // A text property: type a value, Enter applies it to every selected row.
    await row(page, "Alpha task").hover();
    await check("Alpha task").click();
    await check("Gamma task").click({ modifiers: ["Shift"] });
    await expect(bar.locator(".lit-db-selbar-count")).toHaveText("3 selected");
    await page.keyboard.press(`${mod}+/`);
    await menu.getByText("Edit property").hover();
    await popover(page).getByRole("button", { name: "Notes", exact: true }).click();
    await page.keyboard.type("Shared note");
    await page.keyboard.press("Enter");
    await expect.poll(async () => (await rowsOf(page, db.id)).rows.map((r) => r.props.notes)).toEqual(["Shared note", "Shared note", "Shared note"]);

    // The bar's trash deletes the selection.
    await row(page, "Alpha task").hover();
    await check("Alpha task").click();
    await check("Beta task").click();
    await bar.getByRole("button", { name: "Delete" }).click();
    await expect(page.locator(".lit-db-tr")).toHaveCount(1);
    await expect(bar).toHaveCount(0);
  });

  test("Cmd+Z and Cmd+Shift+Z undo and redo cell edits, fills and row deletes", async ({ user: page }) => {
    const db = await makeDb(page);
    await openDb(page, db);
    const mod = await modKey(page);
    // A cell edit.
    await cell(page, "Alpha task", "notes").click();
    await page.keyboard.type("First");
    await page.keyboard.press("Enter");
    await expect(cell(page, "Alpha task", "notes")).toHaveText("First");
    await page.keyboard.press(`${mod}+z`);
    await expect(cell(page, "Alpha task", "notes")).toHaveText("");
    await page.keyboard.press(`${mod}+Shift+z`);
    await expect(cell(page, "Alpha task", "notes")).toHaveText("First");
    // A fill down (one step for every filled cell).
    await pick(page, "Alpha task", "notes");
    await page.keyboard.press("Shift+ArrowDown");
    await page.keyboard.press("Shift+ArrowDown");
    await page.keyboard.press(`${mod}+d`);
    await expect(cell(page, "Gamma task", "notes")).toHaveText("First");
    await page.keyboard.press(`${mod}+z`);
    await expect(cell(page, "Beta task", "notes")).toHaveText("");
    await expect(cell(page, "Gamma task", "notes")).toHaveText("");
    await expect(cell(page, "Alpha task", "notes")).toHaveText("First");
    // Deleting selected rows, then undo brings both back.
    await row(page, "Beta task").hover();
    await row(page, "Beta task").locator(".lit-db-rowcheck").click();
    await row(page, "Gamma task").locator(".lit-db-rowcheck").click();
    await page.keyboard.press("Delete");
    await expect(page.locator(".lit-db-tr")).toHaveCount(1);
    await page.keyboard.press(`${mod}+z`);
    await expect(page.locator(".lit-db-tr")).toHaveCount(3);
    await expect.poll(async () => (await rowsOf(page, db.id)).rows.length).toBe(3);
    // The server agrees after a reload.
    await page.reload();
    await expect(page.locator(".lit-db-tr")).toHaveCount(3);
    await expect(cell(page, "Alpha task", "notes")).toHaveText("First");
  });
});

test.describe("table columns", () => {
  test("calculations per column: Count, Percent, Sum, dates and checkboxes; saved per view", async ({ user: page }) => {
    const db = await makeDb(page);
    await api(page, "PATCH", `pages/${db.rows[0].id}`, { props: { done: true } });
    await openDb(page, db);
    const foot = (prop: string) => page.locator(`.lit-db-calc[data-calc="${prop}"]`);
    // The title column counts; others show "Calculate" on hover.
    await expect(foot("title")).toHaveText(/count\s*3/i);
    await page.locator(".lit-db-tfoot").hover();
    await expect(foot("estimate")).toContainText("Calculate");

    // Footer menu: None, Count ›, Percent ›, More options › (numbers).
    await foot("estimate").click();
    const menu = popover(page);
    await expect(menu.locator(".lit-menu-label")).toHaveText(["None", "Count", "Percent", "More options"]);
    await menu.getByText("More options").hover();
    await expect(popover(page).locator(".lit-menu-label")).toHaveText(["Sum", "Average", "Median", "Min", "Max", "Range"]);
    await popover(page).getByText("Sum").click();
    await expect(foot("estimate")).toHaveText(/sum\s*12/i);

    // Header menu > Calculate works too.
    const hm = await headerMenu(page, "Estimate");
    await hm.getByText("Calculate").hover();
    await popover(page).getByText("More options").hover();
    await popover(page).getByText("Average").click();
    await expect(foot("estimate")).toHaveText(/average\s*4/i);

    // Percent not empty on a text column; Count unique on tags; Earliest on dates; Checked on a checkbox.
    const set = async (prop: string, group: string, fn: string) => {
      await foot(prop).scrollIntoViewIfNeeded();
      await foot(prop).click();
      await popover(page).getByText(group, { exact: true }).hover();
      await popover(page).getByRole("button", { name: fn, exact: true }).click();
    };
    await set("priority", "Percent", "Percent not empty");
    await expect(foot("priority")).toHaveText(/not empty\s*100%/i);
    await set("tags", "Count", "Count values");
    await expect(foot("tags")).toHaveText(/values\s*4/i);
    await set("tags", "Count", "Count unique values");
    await expect(foot("tags")).toHaveText(/unique\s*2/i);
    await set("due", "More options", "Earliest date");
    await expect(foot("due")).toContainText(/earliest/i);
    await set("done", "Percent", "Percent checked");
    await expect(foot("done")).toHaveText(/checked\s*33\.3%/i);
    // None turns off the title count.
    await foot("title").click();
    await popover(page).getByText("None").click();
    await expect(foot("title").locator(".lit-db-calc-value")).toHaveCount(0);

    await expect.poll(async () => (await viewOf(page, db.id, db.views.table)).calcs).toEqual({
      estimate: "average",
      priority: "percent_not_empty",
      tags: "count_unique",
      due: "earliest",
      done: "percent_checked",
      title: "none",
    });
    await page.reload();
    await expect(foot("estimate")).toHaveText(/average\s*4/i);
    // Filters change what is counted.
    await patchView(page, db.id, db.views.table, { filters: [{ propId: "priority", op: "is", value: "pr_high" }] });
    await expect(foot("estimate")).toHaveText(/average\s*5\.5/i);
  });
});

test.describe("database extras", () => {
  test("View settings > Edit properties lists every property, opens its panel, and adds new ones", async ({ user: page }) => {
    const db = await makeDb(page);
    await openDb(page, db);
    await page.getByRole("button", { name: "View settings" }).click();
    await popover(page).getByText("Edit properties").click();
    const panel = page.locator(".lit-db-editprops");
    await expect(panel.locator(".lit-db-panel-head")).toHaveText("Edit properties");
    await expect(panel.locator(".lit-menu-item .lit-menu-label")).toContainText(["Name", "Status", "Priority", "Tags", "Due", "Estimate", "Done", "Notes", "New property"]);
    await panel.getByPlaceholder("Search for a property...").fill("pri");
    await expect(panel.locator(".lit-menu-item .lit-menu-label")).toHaveText(["Priority", "New property"]);
    await panel.getByText("Priority", { exact: true }).click();
    const edit = popover(page);
    await expect(edit.locator(".lit-db-name-row input")).toHaveValue("Priority");
    await expect(edit.locator(".lit-db-optrow .lit-db-tag")).toHaveText(["High", "Low"]);
    await page.keyboard.press("Escape");
    await panel.getByText("New property").click();
    await popover(page).getByRole("button", { name: "Number", exact: true }).click();
    await expect(popover(page).locator(".lit-db-name-row input")).toBeFocused();
    await page.keyboard.press(`${await modKey(page)}+a`);
    await page.keyboard.type("Budget");
    await page.keyboard.press("Enter");
    await expect.poll(async () => (await rowsOf(page, db.id)).schema.properties.map((p) => p.name)).toContain("Budget");
  });

  test('templates menu: "Templates for", a ••• menu per template, Set as default used by New', async ({ user: page }) => {
    const db = await makeDb(page);
    const t = await api(page, "POST", "pages", { parentId: db.id, title: "Bug report", isTemplate: true, props: { priority: "pr_high" } });
    await openDb(page, db);
    await page.locator(".lit-db-new-arrow").click();
    const menu = popover(page);
    await expect(menu.locator(".lit-menu-label-row")).toHaveText(`Templates for ${db.title}`);
    await expect(menu.locator(".lit-db-tplrow .lit-menu-label")).toHaveText(["Bug report", /^Empty page/]);
    // Until a template is the default, Empty page is.
    await expect(menu.locator(".lit-db-tpl-default")).toHaveCount(1);
    await expect(menu.locator(".lit-db-tplrow", { hasText: "Empty page" }).locator(".lit-db-tpl-default")).toHaveText("Default");
    await menu.getByRole("button", { name: "Template options: Bug report" }).click();
    const more = popover(page);
    await expect(more.locator(".lit-menu-label")).toHaveText(["Set as default", "Edit", "Duplicate", "Delete"]);
    await more.getByText("Set as default").hover();
    await expect(popover(page).locator(".lit-menu-label")).toHaveText(["For all views", "For this view"]);
    await popover(page).getByText("For all views").click();
    await expect.poll(async () => (await rowsOf(page, db.id)).schema.views.every((v: any) => v.defaultTemplate === t.id)).toBe(true);
    await expect(menu.locator(".lit-db-tplrow", { hasText: "Bug report" }).locator(".lit-db-tpl-default")).toHaveText("Default");
    await page.keyboard.press("Escape");
    await expect(page.locator(".lit-popover")).toHaveCount(0);
    // "New" now uses the default template.
    await page.locator(".lit-db-new-main").click();
    const peek = page.locator(".lit-db-peek");
    await expect(peek.locator(".lit-db-peek-title")).toHaveValue("Bug report");
    await expect(peek.locator(".lit-db-rowprop", { hasText: "Priority" })).toContainText("High");
    await page.goto(`/p/${db.id}`);
    // Duplicate, then Delete the copy.
    await page.locator(".lit-db-new-arrow").click();
    await popover(page).getByRole("button", { name: "Template options: Bug report" }).click();
    await popover(page).getByText("Duplicate", { exact: true }).click();
    await expect.poll(async () => (await rowsOf(page, db.id)).templates.length).toBe(2);
    await expect(popover(page).locator(".lit-db-tplrow")).toHaveCount(3);
  });

  test("every way to add a row starts from the default template, and Empty page can be the default again", async ({ user: page }) => {
    const db = await makeDb(page);
    const t = await api(page, "POST", "pages", { parentId: db.id, title: "Bug report", isTemplate: true, props: { priority: "pr_high" } });
    await api(page, "POST", `agent/pages/${t.id}/blocks`, { markdown: "Steps to reproduce" });
    await api(page, "PATCH", `databases/${db.id}`, { views: (await rowsOf(page, db.id)).schema.views.map((v: any) => ({ ...v, defaultTemplate: t.id })) });
    const fromTemplate = async (before: Set<string>) => {
      let added: { id: string; title: string; props: Record<string, any> } | undefined;
      await expect.poll(async () => (added = (await rowsOf(page, db.id)).rows.find((r) => !before.has(r.id)))?.title).toBe("Bug report");
      expect(added!.props.priority).toBe("pr_high");
      await expect.poll(async () => JSON.stringify(await api(page, "GET", `agent/pages/${added!.id}`))).toContain("Steps to reproduce");
      return added!.id;
    };
    const ids = async () => new Set((await rowsOf(page, db.id)).rows.map((r) => r.id));

    // The table's "New page" row, like the New button.
    await openDb(page, db);
    let before = await ids();
    await page.locator(".lit-db-newrow").click();
    await page.keyboard.press("Escape");
    before.add(await fromTemplate(before));
    // A board column's "+".
    await openDb(page, db, "board");
    await page.locator(".lit-db-col").first().hover();
    await page.locator(".lit-db-col").first().locator(".lit-db-col-add").click();
    await fromTemplate(before);

    // "Empty page" has its own ••• to make it the default again, for all views.
    await openDb(page, db);
    await page.locator(".lit-db-new-arrow").click();
    const menu = popover(page);
    await menu.getByRole("button", { name: "Empty page options" }).click();
    await expect(popover(page).locator(".lit-menu-label")).toHaveText(["Set as default"]);
    await popover(page).getByText("Set as default").hover();
    await popover(page).getByText("For all views").click();
    await expect.poll(async () => (await rowsOf(page, db.id)).schema.views.every((v: any) => !v.defaultTemplate)).toBe(true);
    await expect(menu.locator(".lit-db-tplrow", { hasText: "Empty page" }).locator(".lit-db-tpl-default")).toHaveText("Default");
    await page.keyboard.press("Escape");
    await expect(page.locator(".lit-popover")).toHaveCount(0);
    before = await ids();
    await page.locator(".lit-db-newrow").click();
    await page.keyboard.press("Escape");
    await expect.poll(async () => (await rowsOf(page, db.id)).rows.filter((r) => !before.has(r.id)).map((r) => [r.title, r.props.priority ?? null]))
      .toEqual([["", null]]);
  });

  test("Filter and Sort work alike: add the first rule from a menu, then show or hide the bar", async ({ user: page }) => {
    const db = await makeDb(page);
    await openDb(page, db);
    const tool = (name: string) => page.locator(".lit-db-tools").getByTitle(name, { exact: true });
    const bar = page.locator(".lit-db-filterbar:not(.lit-db-personal)");
    // No rules: each button opens its "add" menu, and a second click closes it.
    for (const name of ["Filter", "Sort"]) {
      await tool(name).click();
      await expect(page.locator(".lit-popover")).toHaveCount(1);
      await expect(tool(name)).toHaveAttribute("aria-expanded", "true");
      await tool(name).click();
      await expect(page.locator(".lit-popover")).toHaveCount(0);
      await expect(bar).toHaveCount(0);
    }
    // A first sort added from the menu shows in the bar.
    await tool("Sort").click();
    await popover(page).getByRole("button", { name: "Status", exact: true }).click();
    await expect(page.locator(".lit-db-sort-chip")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator(".lit-popover")).toHaveCount(0);

    // With sorts, Sort shows and hides the bar. Hiding it also closes the sort menu opened at its chip.
    await tool("Sort").click();
    await expect(bar).toHaveCount(0);
    await expect(tool("Sort")).toHaveAttribute("aria-expanded", "false");
    await tool("Sort").click();
    await expect(page.locator(".lit-db-sort-chip")).toBeVisible();
    await expect(page.locator(".lit-popover")).toHaveCount(0);
    await page.locator(".lit-db-sort-chip").click();
    await expect(page.locator(".lit-popover")).toHaveCount(1);
    await tool("Sort").click();
    await expect(page.locator(".lit-popover")).toHaveCount(0);
    await expect(bar).toHaveCount(0);

    // Filter has no filters yet: it opens the menu to add one, even though sorts exist.
    await tool("Filter").click();
    await expect(page.locator(".lit-popover")).toHaveCount(1);
    await tool("Filter").click();
    await expect(page.locator(".lit-popover")).toHaveCount(0);

    // With filters, Filter shows and hides the bar too, closing a filter's menu with it.
    const views = (await rowsOf(page, db.id)).schema.views.map((v: any) => v.type !== "table" ? v
      : { ...v, sorts: [{ propId: "status", dir: "desc" }], filters: [{ id: "f1", propId: "priority", op: "is", value: "pr_high" }] });
    await api(page, "PATCH", `databases/${db.id}`, { views });
    await page.reload();
    await tool("Filter").click();
    await expect(bar).toBeVisible();
    await page.locator(".lit-db-filterbar .lit-db-chip", { hasText: "Priority" }).click();
    await expect(page.locator(".lit-popover")).toHaveCount(1);
    await tool("Filter").click();
    await expect(page.locator(".lit-popover")).toHaveCount(0);
    await expect(bar).toHaveCount(0);

    // Closed stays closed: after opening another page and coming back (as when switching page
    // tabs), and after a reload.
    const other = await api(page, "POST", "pages", { title: "Elsewhere" });
    await page.goto(`/p/${other.id}`);
    await page.goBack();
    await expect(page.locator(".lit-db-tools")).toBeVisible();
    await expect(bar).toHaveCount(0);
    await expect(tool("Filter")).toHaveAttribute("aria-expanded", "false");
    await page.reload();
    await expect(tool("Sort")).toHaveAttribute("aria-expanded", "false");
    await expect(bar).toHaveCount(0);
    // Opened again, it stays open.
    await tool("Sort").click();
    await expect(page.locator(".lit-db-sort-chip")).toBeVisible();
    await page.reload();
    await expect(page.locator(".lit-db-sort-chip")).toBeVisible();
  });

  test("board, list and gallery cards: Shift-click toggles only the clicked card", async ({ user: page }) => {
    const db = await makeDb(page);
    const mod = await modKey(page);
    await page.addInitScript(() => localStorage.setItem("lit:page-tabs", "on"));
    for (const view of ["board", "list", "gallery"] as const) {
      await openDb(page, db, view);
      const card = (title: string) => page.locator(`.lit-db-body-${view} [data-row]`, { hasText: title }).first();
      const sel = page.locator(`.lit-db-body-${view} .lit-card-selected`);
      await card("Alpha task").click({ modifiers: ["Shift"] });
      await expect(sel).toHaveCount(1);
      await expect(page.locator(".lit-db-peek")).toHaveCount(0);
      await card("Gamma task").click({ modifiers: ["Shift"] });
      await expect(sel).toHaveCount(2);
      await expect(card("Beta task")).not.toHaveClass(/lit-card-selected/);
      await card("Alpha task").click({ modifiers: ["Shift"] });
      await expect(sel).toHaveCount(1);
      await expect(sel).toContainText("Gamma task");
      await card("Alpha task").click({ modifiers: ["Shift"] });
      // Right-click on a selected card: the menu is for both.
      await card("Gamma task").click({ button: "right" });
      await expect(popover(page)).toContainText("2 pages selected");
      await page.keyboard.press("Escape");
      // Cmd+/ opens the same menu.
      await page.keyboard.press(`${mod}+/`);
      await expect(popover(page)).toContainText("2 pages selected");
      await page.keyboard.press("Escape");
      await expect(sel).toHaveCount(2);
      // Esc clears.
      await page.keyboard.press("Escape");
      await expect(sel).toHaveCount(0);
    }
    // Delete only the two selected cards, then undo the deletion.
    await openDb(page, db, "list");
    const card = (title: string) => page.locator(".lit-db-body-list [data-row]", { hasText: title }).first();
    await card("Alpha task").click({ modifiers: ["Shift"] });
    await card("Gamma task").click({ modifiers: ["Shift"] });
    await card("Beta task").click({ modifiers: [mod] });
    await expect(page.getByRole("tab", { name: "Beta task" })).toHaveAttribute("aria-selected", "false");
    await expect(page.locator(".lit-db-body-list .lit-card-selected")).toHaveCount(2);
    await page.keyboard.press("Delete");
    await expect(page.locator(".lit-db-body-list [data-row]")).toHaveCount(1);
    await expect(card("Beta task")).toBeVisible();
    await page.keyboard.press(`${mod}+z`);
    await expect(page.locator(".lit-db-body-list [data-row]")).toHaveCount(3);
  });
});

test.describe("row page order and CSV export", () => {
  test("Export as CSV downloads the open view: shown properties, filters and sorts, formatted values", async ({ user: page }) => {
    const db = await makeDb(page);
    await api(page, "PATCH", `pages/${db.rows[0].id}`, { title: 'Alpha, "quoted"', props: { estimate: 1234.5, done: true } });
    await patchProp(page, db.id, "estimate", { numberFormat: "number_with_commas" });
    await patchView(page, db.id, db.views.table, {
      hidden: ["tags", "due", "notes"],
      filters: [{ propId: "priority", op: "is", value: "pr_high" }],
      sorts: [{ propId: "title", dir: "desc" }],
    });
    await openDb(page, db);
    const menu = await openPageMenu(page);
    await menu.getByRole("button", { name: "Export", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Export" });
    await dialog.locator("select").selectOption("csv");
    const [download] = await Promise.all([page.waitForEvent("download"), dialog.getByRole("button", { name: "Export", exact: true }).click()]);
    expect(download.suggestedFilename().normalize("NFC")).toBe(`${db.title} (Table).csv`);
    const text = fs.readFileSync((await download.path())!, "utf8").replace(/^\uFEFF/, "");
    const lines = text.split("\r\n");
    expect(lines[0].startsWith("Name,Status,Priority,Estimate,Done")).toBe(true);
    expect(lines).toHaveLength(3);
    expect(lines[1].startsWith("Gamma task,")).toBe(true);
    expect(lines[2]).toContain('"Alpha, ""quoted"""');
    expect(lines[2]).toContain('"1,234.5"');
    expect(lines[2]).toContain("Yes");
  });
});
