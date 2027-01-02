import type { Page } from "@playwright/test";
import { test, expect, signIn, uniq, pageErrors } from "./fixtures";
import { api, makeDb, O, openDb, popover, rowByTitle, rowsOf, saveRules, viewOf } from "./dbHelpers";

const section = (page: Page, label: string) => page.locator(`.lit-db-section[data-group="${label}"]`);

async function groupMenu(page: Page) {
  await page.locator(".lit-db-tools").getByTitle("View settings").click();
  await popover(page).getByRole("button", { name: /^Group/ }).click();
  await expect(popover(page).getByRole("button", { name: /^Group by/ })).toBeVisible();
  return popover(page);
}

async function groupBy(page: Page, name: string) {
  const menu = await groupMenu(page);
  await menu.getByRole("button", { name: /^Group by/ }).click();
  await popover(page).getByRole("button", { name, exact: true }).click();
  await expect(menu.getByRole("button", { name: /^Group by/ })).toContainText(name);
  return menu;
}

test("tables save grouping per view, collapse independently and create rows in an empty group", async ({ user: page }) => {
  const db = await makeDb(page, { rows: 2 });
  await openDb(page, db);
  await expect(page.locator(".lit-db-section")).toHaveCount(0);
  const menu = await groupBy(page, "Status");
  const todo = section(page, "Not started");
  const done = section(page, "Done");
  await expect(done.locator(".lit-db-section-count")).toHaveText("0");
  const label = todo.locator(".lit-db-section-heading .lit-db-tag-text");
  await expect(label).toHaveText("Not started");
  expect(await label.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await menu.getByRole("button", { name: "Hide empty groups" }).click();
  await expect(done).toHaveCount(0);
  // Grouping is personal until saved, like filters and sorts.
  await expect(page.locator(".lit-db-personal")).toContainText("Filters, sorts and grouping only for you until reload");
  expect((await viewOf(page, db.id, db.views.table)).groupBy).toBeFalsy();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await saveRules(page);
  await expect.poll(async () => (await viewOf(page, db.id, db.views.table)).hideEmptyGroups).toBe(true);
  expect((await viewOf(page, db.id, db.views.table)).groupBy).toBe("status");
  await page.reload();
  await expect(page.locator(".lit-db-section")).toHaveCount(2);
  const heading = todo.locator(".lit-db-section-heading");
  await heading.press("Enter");
  await expect(heading).toHaveAttribute("aria-expanded", "false");
  await expect(todo.locator(".lit-db-section-count")).toHaveText("1");
  await expect(todo.locator(".lit-db-tr")).toHaveCount(0);
  await expect(section(page, "In progress")).toContainText("Beta task");
  await heading.press("Space");
  await expect(todo).toContainText("Alpha task");
  await (await groupMenu(page)).getByRole("button", { name: "Hide empty groups" }).click();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await done.locator(".lit-db-newrow").click();
  await page.keyboard.type("Launch");
  await page.keyboard.press("Enter");
  await expect.poll(async () => (await rowByTitle(page, db.id, "Launch"))?.props.status).toBe(O.done.id);
  await expect(done.locator(".lit-db-section-count")).toHaveText("1");
  await page.locator(".lit-db-tab", { hasText: "List" }).click();
  await expect(page.locator(".lit-db-listrow")).toHaveCount(3);
  await expect(page.locator(".lit-db-section")).toHaveCount(0);
  await page.locator(".lit-db-tab", { hasText: "Table" }).click();
  await expect(done).toContainText("Launch");
  await (await groupMenu(page)).getByRole("button", { name: "Remove grouping" }).click();
  await expect(page.locator(".lit-db-section")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(page.locator(".lit-popover")).toHaveCount(0);
  await saveRules(page);
  await expect.poll(async () => (await viewOf(page, db.id, db.views.table)).groupBy).toBeFalsy();
  expect((await viewOf(page, db.id, db.views.board)).groupBy).toBe("status");
});

test("readers can fold groups but cannot create rows or count inaccessible pages", async ({ browser, user: owner }) => {
  const db = await makeDb(owner);
  const { schema } = await rowsOf(owner, db.id);
  await api(owner, "PATCH", `databases/${db.id}`, {
    views: schema.views.map((v) => ({ ...v, groupBy: "priority", hideEmptyGroups: true })),
  });
  for (const [id, level] of [[db.id, "view"], [db.rows[2].id, "none"]]) {
    const result = await owner.request.put(`/api/pages/${id}/sharing/general`, { data: { level } });
    expect(result.ok()).toBe(true);
  }
  const page = await signIn(browser, uniq("Reader"));
  try {
    await openDb(page, db);
    for (const view of ["Table", "List"]) {
      if (view === "List") await page.locator(".lit-db-tab", { hasText: view }).click();
      await expect(page.locator(`.lit-db-body-${view.toLowerCase()} .lit-db-section`)).toHaveCount(2);
      const high = section(page, "High");
      await expect(high.locator(".lit-db-section-count")).toHaveText("1");
      await expect(high).toContainText("Alpha task");
      await expect(high).not.toContainText("Gamma task");
      await expect(page.locator(".lit-db-newrow, .lit-db-list-new, [title='Insert below']")).toHaveCount(0);
      await high.locator(".lit-db-section-heading").click();
      await expect(high.locator(".lit-db-section-heading")).toHaveAttribute("aria-expanded", "false");
    }
    expect(pageErrors(page)).toEqual([]);
  } finally {
    await page.context().close();
  }
});

test("grouped tables share one horizontal scrollbar, pinned to the window while any group is in view", async ({ user: page }) => {
  const db = await makeDb(page);
  // A long first group pushes the last group, and the end of the grouped table, out of view.
  for (let i = 0; i < 30; i++) await api(page, "POST", "pages", { parentId: db.id, title: `Filler ${i}`, props: { status: O.todo.id } });
  const setTable = async (extra: Record<string, unknown>) => {
    const { views } = (await rowsOf(page, db.id)).schema;
    await api(page, "PATCH", `databases/${db.id}`, { views: views.map((v: any) => (v.id === db.views.table ? { ...v, ...extra } : v)) });
  };
  await setTable({ groupBy: "status" });
  await openDb(page, db);
  await expect(page.locator(".lit-db-section")).toHaveCount(3);
  const bars = page.locator(".lit-db-hscroll");
  const bar = page.locator(".lit-db-sections > .lit-db-hscroll");
  const tables = page.locator(".lit-db-table-scroll");
  const scroller = page.locator(".lit-scroller");

  // One bar for all the groups, at the window's bottom edge although the last group is below it.
  await expect(bars).toHaveCount(1);
  await expect(bar).toBeVisible();
  await expect(section(page, "Done")).not.toBeInViewport();
  const sb = (await scroller.boundingBox())!;
  const bottomGap = async () => {
    const bb = (await bar.boundingBox())!;
    return Math.abs(bb.y + bb.height - (sb.y + sb.height));
  };
  expect(await bottomGap()).toBeLessThan(2);
  // Same scroll range as the tables.
  const range = (el: HTMLElement) => el.scrollWidth - el.clientWidth;
  const tw = await tables.first().evaluate(range);
  expect(tw).toBeGreaterThan(300);
  expect(Math.abs((await bar.evaluate(range)) - tw)).toBeLessThan(2);

  // The bar scrolls every group's table, and scrolling a table moves the bar.
  const lefts = () => tables.evaluateAll((els) => els.map((el) => el.scrollLeft));
  await bar.evaluate((el) => (el.scrollLeft = 300));
  await expect.poll(lefts).toEqual([300, 300, 300]);
  await tables.nth(1).evaluate((el) => (el.scrollLeft = 120));
  await expect.poll(() => bar.evaluate((el) => el.scrollLeft)).toBe(120);
  await expect.poll(lefts).toEqual([120, 120, 120]);
  const box = (await bar.boundingBox())!;
  await page.mouse.move(box.x + 60, box.y + box.height / 2);
  await page.mouse.wheel(250, 0);
  await expect.poll(async () => Math.min(...(await lefts()))).toBeGreaterThan(300);

  // Halfway down, still pinned to the window; past the end, it sits under the last group.
  await scroller.evaluate((el) => (el.scrollTop = 500));
  await expect.poll(bottomGap).toBeLessThan(2);
  await scroller.evaluate((el) => (el.scrollTop = el.scrollHeight));
  await expect.poll(async () => {
    const [bb, last] = [(await bar.boundingBox())!, (await section(page, "Done").boundingBox())!];
    return Math.abs(bb.y + bb.height - (last.y + last.height));
  }).toBeLessThan(2);
  expect(await bottomGap()).toBeGreaterThan(20);

  // Tables that fit show no bar.
  const { properties } = (await rowsOf(page, db.id)).schema;
  await setTable({ groupBy: "status", hidden: properties.map((p) => p.id).filter((id) => !["title", "status"].includes(id)) });
  await expect(page.locator(".lit-db-th", { hasText: "Priority" })).toHaveCount(0);
  await expect(bars).toHaveCount(1);
  await expect(bar).toBeHidden();
});

test("hidden groups stay listed below a grouped table or list and come back with a click", async ({ user: page }) => {
  const db = await makeDb(page);
  const { schema } = await rowsOf(page, db.id);
  const hide = { groupBy: "status", hiddenGroups: [O.done.id] };
  await api(page, "PATCH", `databases/${db.id}`, {
    views: schema.views.map((v) => (v.id === db.views.table || v.id === db.views.list ? { ...v, ...hide } : v)),
  });
  await openDb(page, db);
  const hidden = page.locator(".lit-db-sections-hidden");
  await expect(section(page, "Done")).toHaveCount(0);
  await expect(hidden).toContainText("Hidden groups");
  await expect(hidden.locator(".lit-db-sections-hidden-group")).toHaveText(["Done1"]);

  await hidden.getByRole("button", { name: /Done/ }).click();
  await expect(section(page, "Done")).toBeVisible();
  await expect(hidden).toHaveCount(0);

  // With every group hidden, the list is what's left to bring them back.
  await openDb(page, db, "list");
  await expect(hidden.locator(".lit-db-sections-hidden-group")).toHaveText(["Done1"]);
  const menu = await groupMenu(page);
  await menu.getByRole("button", { name: "Hide all" }).click();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await expect(page.locator(".lit-db-groups-empty")).toHaveText("All groups are hidden");
  await expect(hidden.locator(".lit-db-sections-hidden-group")).toHaveText(["Not started1", "In progress1", "Done1"]);
  await hidden.getByRole("button", { name: /Not started/ }).click();
  await expect(section(page, "Not started")).toBeVisible();
});

test("a group heading's ••• menu edits, recolors and hides the group; + adds a row to it; its count can calculate", async ({ user: page }) => {
  const db = await makeDb(page);
  const { schema } = await rowsOf(page, db.id);
  await api(page, "PATCH", `databases/${db.id}`, { views: schema.views.map((v) => (v.id === db.views.table ? { ...v, groupBy: "status" } : v)) });
  await openDb(page, db);
  const status = async () => (await rowsOf(page, db.id)).schema.properties.find((p) => p.id === "status")!.options!;
  const todo = section(page, "Not started");
  const more = (s: ReturnType<typeof section>) => s.locator(".lit-db-section-head").getByTitle("Hide, rename, and more");

  // Rename and recolor the option from the menu.
  await todo.locator(".lit-db-section-head").hover();
  await more(todo).click();
  let menu = popover(page);
  await expect(menu.getByRole("button", { name: "Edit groups" })).toBeVisible();
  await menu.getByRole("button", { name: "Red", exact: true }).click();
  await expect.poll(async () => (await status()).find((o) => o.id === O.todo.id)!.color).toBe("red");
  await more(todo).click();
  menu = popover(page);
  await menu.locator("input").fill("To do");
  await menu.locator("input").press("Enter");
  await expect.poll(async () => (await status()).find((o) => o.id === O.todo.id)!.name).toBe("To do");
  const renamed = section(page, "To do");

  // Edit groups opens the Group panel.
  await more(renamed).click();
  await popover(page).getByRole("button", { name: "Edit groups" }).click();
  await expect(popover(page).getByRole("button", { name: /^Group by/ })).toContainText("Status");
  await page.keyboard.press("Escape");

  // + on a folded group opens it and starts a row there.
  const doing = section(page, "In progress");
  await doing.locator(".lit-db-section-heading").click();
  await expect(doing.locator(".lit-db-tr")).toHaveCount(0);
  await doing.locator(".lit-db-section-head").hover();
  await doing.locator(".lit-db-section-head").getByTitle("New page").click();
  await page.keyboard.type("Started from the heading");
  await page.keyboard.press("Enter");
  await expect.poll(async () => (await rowByTitle(page, db.id, "Started from the heading"))?.props.status).toBe(O.doing.id);
  await expect(doing.locator(".lit-db-section-count")).toHaveText("2");

  // The count can show a calculation instead, or nothing.
  await doing.locator(".lit-db-section-count").click();
  await popover(page).getByRole("button", { name: "None", exact: true }).click();
  await expect(doing.locator(".lit-db-section-count")).toHaveText("");

  // Hide group: it moves to the hidden list.
  await more(renamed).click();
  await popover(page).getByRole("button", { name: "Hide group" }).click();
  await expect(renamed).toHaveCount(0);
  await expect(page.locator(".lit-db-sections-hidden")).toContainText("To do");
});

test("dragging a row into another group of a grouped table or list changes its value", async ({ user: page }) => {
  const db = await makeDb(page);
  const { schema } = await rowsOf(page, db.id);
  const group = (by: Record<string, string>, sorts: unknown[] = []) =>
    api(page, "PATCH", `databases/${db.id}`, { views: schema.views.map((v) => (by[v.id] ? { ...v, groupBy: by[v.id], sorts } : v)) });
  await group({ v_table: "status", v_list: "priority" });
  await openDb(page, db);
  const rowIn = (label: string, title: string) => section(page, label).locator(".lit-db-tr", { hasText: title });
  const props = async (title: string) => (await rowByTitle(page, db.id, title))!;

  // Onto a row in another group: it takes that group's value and lands at that spot.
  await rowIn("Not started", "Alpha task").locator(".lit-db-handle").dragTo(rowIn("In progress", "Beta task"), { targetPosition: { x: 100, y: 5 } });
  await expect.poll(async () => (await props("Alpha task")).props.status).toBe(O.doing.id);
  await expect(section(page, "In progress").locator(".lit-db-title-text")).toHaveText(["Alpha task", "Beta task"]);
  expect((await props("Alpha task")).position).toBeLessThan((await props("Beta task")).position);

  // Onto another group's heading: the end of that group.
  await rowIn("In progress", "Beta task").locator(".lit-db-handle").dragTo(section(page, "Done").locator(".lit-db-section-heading"));
  await expect.poll(async () => (await props("Beta task")).props.status).toBe(O.done.id);
  await expect(section(page, "Done").locator(".lit-db-title-text")).toHaveText(["Gamma task", "Beta task"]);
  await expect(page.locator(".lit-drop-into, .lit-drop-before, .lit-drop-after")).toHaveCount(0);

  // While sorted, rows still change group; they can't be reordered within one.
  await group({ v_table: "status", v_list: "priority" }, [{ propId: "title", dir: "desc" }]);
  await page.reload();
  await expect(section(page, "Done").locator(".lit-db-title-text")).toHaveText(["Gamma task", "Beta task"]);
  await rowIn("Done", "Gamma task").locator(".lit-db-handle").dragTo(section(page, "Not started").locator(".lit-db-section-heading"));
  await expect.poll(async () => (await props("Gamma task")).props.status).toBe(O.todo.id);
  await rowIn("Done", "Beta task").locator(".lit-db-handle").dragTo(section(page, "Done").locator(".lit-db-section-heading"));
  await expect(page.getByText("Remove sorts to reorder rows by dragging")).toHaveCount(0);
  expect((await props("Beta task")).props.status).toBe(O.done.id);

  // Lists too (still sorted): Alpha (High) onto the Low group's only item.
  await openDb(page, db, "list");
  const item = (label: string, title: string) => section(page, label).locator(".lit-db-listrow", { hasText: title });
  await item("High", "Alpha task").locator(".lit-db-list-handle").dragTo(item("Low", "Beta task"), { targetPosition: { x: 60, y: 3 } });
  await expect.poll(async () => (await props("Alpha task")).props.priority).toBe(O.low.id);
  await expect(section(page, "Low").locator(".lit-db-listrow")).toHaveCount(2);
});
