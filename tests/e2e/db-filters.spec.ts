import { test, expect, signIn, uniq } from "./fixtures";
import type { Page } from "@playwright/test";
import { api, iso, makeDb, O, openDb, popover, rowByTitle, rowsOf, saveRules, tableTitles, type Db } from "./dbHelpers";

const filterPop = (page: Page) => page.locator(".lit-db-filterpop");
const chip = (page: Page, name: string) => page.locator(".lit-db-filterbar .lit-db-chip", { hasText: name });

/** Toolbar Filter -> property: adds a filter and opens its editor. */
async function addFilter(page: Page, prop: string) {
  const bar = page.locator(".lit-db-filterbar .lit-db-chip-add");
  if (await bar.isVisible()) await bar.click();
  else await page.locator(".lit-db-tools").getByTitle("Filter", { exact: true }).click();
  await popover(page).getByRole("button", { name: prop, exact: true }).click();
  await expect(filterPop(page)).toBeVisible();
}

async function pickOp(page: Page, label: string) {
  await filterPop(page).getByRole("button", { name: "Operator" }).click();
  await popover(page).getByRole("button", { name: label, exact: true }).click();
}

async function setFilters(page: Page, db: Db, filters: unknown[], viewId = "v_table") {
  const { schema } = await rowsOf(page, db.id);
  await api(page, "PATCH", `databases/${db.id}`, { views: schema.views.map((v: any) => (v.id === viewId ? { ...v, filters } : v)) });
}

const day = (n: number) => {
  const d = new Date();
  return iso(new Date(d.getFullYear(), d.getMonth(), d.getDate() + n));
};

test.describe("database filters", () => {
  test("another editor sees changes to layout but only explicitly saved rules", async ({ user: page, browser }) => {
    const db = await makeDb(page);
    const other = await signIn(browser, uniq("Other editor"));
    try {
      await setFilters(page, db, [{ propId: "title", op: "contains", value: "task" }]);
      await openDb(other, db);
      await openDb(page, db);
      const original = ["Alpha task", "Beta task", "Gamma task"];
      const filtered = ["Gamma task", "Alpha task"];
      await expect.poll(() => tableTitles(other)).toEqual(original);
      await addFilter(page, "Estimate");
      await pickOp(page, "≥");
      await filterPop(page).locator("input.lit-input").fill("3");
      await page.keyboard.press("Escape");
      await page.locator(".lit-db-th", { hasText: "Estimate" }).click();
      await popover(page).getByText("Sort", { exact: true }).click();
      await popover(page).getByRole("button", { name: "Descending" }).click();
      await expect.poll(() => tableTitles(page)).toEqual(filtered);

      // A layout edit goes to the server, without carrying the draft with it.
      await page.locator(".lit-db-th", { hasText: "Priority" }).click();
      await popover(page).getByText("Hide in view").click();
      await expect(other.locator(".lit-db-th", { hasText: "Priority" })).toHaveCount(0);
      await expect.poll(() => tableTitles(other)).toEqual(original);
      expect((await rowsOf(other, db.id)).schema.views[0]).toMatchObject({
        filters: [{ propId: "title", op: "contains", value: "task" }], sorts: [], hidden: ["priority"],
      });
      await saveRules(page);
      await expect.poll(() => tableTitles(other)).toEqual(filtered);

      // Removing a shared filter also starts a personal change. Reset restores the saved view.
      await chip(page, "Estimate:").click();
      await filterPop(page).getByTitle("More actions").click();
      await popover(page).getByRole("button", { name: "Delete filter" }).click();
      await expect.poll(() => tableTitles(page)).toHaveLength(3);
      await page.getByRole("button", { name: "Reset", exact: true }).click();
      await expect.poll(() => tableTitles(page)).toEqual(filtered);
      await expect.poll(() => tableTitles(other)).toEqual(filtered);
      await expect(page.getByText("Save for everyone")).toHaveCount(0);
    } finally {
      await other.context().close();
    }
  });

  test("relative dates: Today, Is relative to today, Is between, exact dates", async ({ user: page }) => {
    const db = await makeDb(page, { rows: 0 });
    for (const [title, n] of [
      ["Ten ago", -10],
      ["Yesterday row", -1],
      ["Today row", 0],
      ["Tomorrow row", 1],
      ["Ten ahead", 10],
    ] as const)
      await api(page, "POST", "pages", { parentId: db.id, title, props: { due: { start: day(n) } } });
    await openDb(page, db);

    await addFilter(page, "Due");
    await filterPop(page).getByRole("button", { name: "Date" }).click();
    await popover(page).getByRole("button", { name: "Today", exact: true }).click();
    await expect.poll(() => tableTitles(page)).toEqual(["Today row"]);
    await page.keyboard.press("Escape");
    await expect(chip(page, "Due")).toContainText("Due: Today");
    await saveRules(page);
    expect((await rowsOf(page, db.id)).schema.views.find((v: any) => v.id === "v_table").filters[0]).toEqual({ propId: "due", op: "is", value: "today" });

    // Is on or after Tomorrow.
    await pickOpOnChip(page, "Due", "Is on or after");
    await filterPop(page).getByRole("button", { name: "Date" }).click();
    await popover(page).getByRole("button", { name: "Tomorrow", exact: true }).click();
    await expect.poll(() => tableTitles(page)).toEqual(["Tomorrow row", "Ten ahead"]);

    // Is relative to today: Past 1 week by default, then Next 2 weeks, then This day.
    await pickOp(page, "Is relative to today");
    await expect.poll(() => tableTitles(page)).toEqual(["Yesterday row", "Today row"]);
    await filterPop(page).getByRole("button", { name: "Direction" }).click();
    await popover(page).getByRole("button", { name: "Next", exact: true }).click();
    await filterPop(page).getByLabel("Number").fill("2");
    await expect.poll(() => tableTitles(page)).toEqual(["Today row", "Tomorrow row", "Ten ahead"]);
    await expect(filterPop(page).getByRole("button", { name: "Unit" })).toHaveText("weeks");
    await page.keyboard.press("Escape");
    await expect(chip(page, "Due")).toContainText("Due: Next 2 weeks");
    await chip(page, "Due").click();
    await filterPop(page).getByRole("button", { name: "Direction" }).click();
    await popover(page).getByRole("button", { name: "This", exact: true }).click();
    await expect(filterPop(page).getByLabel("Number")).toHaveCount(0);
    await filterPop(page).getByRole("button", { name: "Unit" }).click();
    await popover(page).getByRole("button", { name: "day", exact: true }).click();
    await expect.poll(() => tableTitles(page)).toEqual(["Today row"]);
    await page.keyboard.press("Escape");
    await expect(chip(page, "Due")).toContainText("Due: This day");

    // Is between Yesterday and an exact date (tomorrow).
    await pickOpOnChip(page, "Due", "Is between");
    await filterPop(page).getByRole("button", { name: "Start date" }).click();
    await popover(page).getByRole("button", { name: "Yesterday", exact: true }).click();
    await filterPop(page).getByRole("button", { name: "End date" }).click();
    await popover(page).getByRole("button", { name: "Exact date", exact: true }).click();
    await filterPop(page).locator('input[type="date"]').fill(day(1));
    await expect.poll(() => tableTitles(page)).toEqual(["Yesterday row", "Today row", "Tomorrow row"]);
    await page.keyboard.press("Escape");
    await expect(chip(page, "Due")).toContainText("Due: Yesterday →");

    // A new row in an "Is Today" view gets today's date.
    await setFilters(page, db, [{ propId: "due", op: "is", value: "today" }]);
    await page.reload();
    await page.locator(".lit-db-newrow").click();
    await page.keyboard.type("Made today");
    await page.keyboard.press("Enter");
    await expect.poll(async () => (await rowByTitle(page, db.id, "Made today"))?.props.due).toEqual({ start: day(0) });
  });

  test("select, status, multi-select and person filters pick several values; Me is the viewer", async ({ user: page }) => {
    const db = await makeDb(page);
    const boot = await api(page, "GET", "bootstrap");
    await api(page, "PATCH", `pages/${db.rows[1].id}`, { props: { owner: [boot.user.id] } });
    await openDb(page, db);

    await addFilter(page, "Priority");
    await filterPop(page).locator(".lit-db-pickrow", { hasText: "Low" }).click();
    await expect.poll(() => tableTitles(page)).toEqual(["Beta task"]);
    await filterPop(page).locator(".lit-db-pickrow", { hasText: "High" }).click();
    await expect.poll(() => tableTitles(page)).toEqual(["Alpha task", "Beta task", "Gamma task"]);
    await pickOp(page, "Is not");
    await filterPop(page).locator(".lit-db-pickrow", { hasText: "Low" }).click();
    await expect.poll(() => tableTitles(page)).toEqual(["Beta task"]);
    await page.keyboard.press("Escape");
    await expect(chip(page, "Priority")).toContainText("Priority: Not High");

    // Status: a whole group.
    await setFilters(page, db, []);
    await page.reload();
    await addFilter(page, "Status");
    const done = filterPop(page).getByRole("checkbox", { name: "Done", exact: true });
    await expect(done).not.toBeChecked();
    await filterPop(page).locator(".lit-db-pickrow", { hasText: "Complete" }).click();
    await expect.poll(() => tableTitles(page)).toEqual(["Gamma task"]);
    await expect(done).toBeChecked();
    await filterPop(page).getByRole("button", { name: "Clear selection" }).click();
    await expect(done).not.toBeChecked();
    await expect.poll(() => tableTitles(page)).toEqual(["Alpha task", "Beta task", "Gamma task"]);
    await filterPop(page).locator(".lit-db-pickrow", { hasText: "Complete" }).click();
    await filterPop(page).locator(".lit-db-pickrow", { hasText: "Not started" }).click();
    await expect.poll(() => tableTitles(page)).toEqual(["Alpha task", "Gamma task"]);
    await page.keyboard.press("Escape");
    await expect(chip(page, "Status")).toContainText("Status: Complete, Not started");

    // Multi-select: contains any of the picks; search narrows the list.
    await setFilters(page, db, []);
    await page.reload();
    await addFilter(page, "Tags");
    await filterPop(page).locator("input.lit-input").fill("eng");
    await expect(filterPop(page).locator(".lit-db-pickrow")).toHaveCount(1);
    await filterPop(page).locator(".lit-db-pickrow", { hasText: "Engineering" }).click();
    await expect.poll(() => tableTitles(page)).toEqual(["Beta task", "Gamma task"]);
    await page.keyboard.press("Escape");

    // New rows get every picked multi-select value, and one select value.
    await setFilters(page, db, [
      { propId: "tags", op: "contains", value: [O.design.id, O.eng.id] },
      { propId: "priority", op: "is", value: [O.low.id, O.high.id] },
    ]);
    await page.reload();
    await page.locator(".lit-db-newrow").click();
    await page.keyboard.type("Defaults row");
    await page.keyboard.press("Enter");
    await expect.poll(async () => (await rowByTitle(page, db.id, "Defaults row"))?.props.priority).toBe(O.low.id);
    expect((await rowByTitle(page, db.id, "Defaults row"))?.props.tags).toEqual([O.design.id, O.eng.id]);

    // Person: "Me" first in the list, matches the viewer.
    await setFilters(page, db, []);
    await page.reload();
    await addFilter(page, "Owner");
    await expect(filterPop(page).locator(".lit-db-pickrow .lit-db-pickrow-title").first()).toHaveText("Me");
    await filterPop(page).locator(".lit-db-pickrow").first().click();
    await expect.poll(() => tableTitles(page)).toEqual(["Beta task"]);
    await page.keyboard.press("Escape");
    await expect(chip(page, "Owner")).toContainText("Owner: Me");
    await saveRules(page);
    expect((await rowsOf(page, db.id)).schema.views.find((v: any) => v.id === "v_table").filters[0]).toEqual({ propId: "owner", op: "contains", value: ["me"] });
    await page.locator(".lit-db-newrow").click();
    await page.keyboard.type("Mine");
    await page.keyboard.press("Enter");
    await expect.poll(() => tableTitles(page)).toEqual(["Beta task", "Mine"]);
    // The title is shown before it is saved: wait for the saved row.
    await expect.poll(async () => (await rowByTitle(page, db.id, "Mine"))?.props.owner).toEqual([boot.user.id]);

    // The is_checked alias works like "is" true.
    await api(page, "PATCH", `pages/${db.rows[0].id}`, { props: { done: true } });
    await setFilters(page, db, [{ propId: "done", op: "is_checked" }]);
    await page.reload();
    await expect.poll(() => tableTitles(page)).toEqual(["Alpha task"]);
  });
});

async function pickOpOnChip(page: Page, name: string, op: string) {
  if (!(await filterPop(page).isVisible())) await chip(page, name).click();
  await pickOp(page, op);
}
