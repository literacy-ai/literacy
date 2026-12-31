import { test, modKey, expect, signIn, uniq } from "./fixtures";
import type { Page } from "@playwright/test";
import { api, dayInMonth, makeDb, O, openDb, popover, rowByTitle, rowsOf, saveRules, viewOf, type Db } from "./dbHelpers";

/** Change one view's settings through the API. */
async function patchView(page: Page, db: Db, viewId: string, patch: Record<string, unknown>) {
  const { schema } = await rowsOf(page, db.id);
  await api(page, "PATCH", `databases/${db.id}`, { views: schema.views.map((v: any) => (v.id === viewId ? { ...v, ...patch } : v)) });
}

const col = (page: Page, name: string) => page.locator(`.lit-db-col[data-group="${name}"]`);
const colNames = async (page: Page) => {
  // The board is drawn a moment after the page loads (its code loads on demand).
  await page.locator(".lit-db-board-scroll").waitFor();
  return page.locator(".lit-db-col:not(.lit-db-col-ghost):not(.lit-db-col-hidden)").evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.group));
};
const card = (page: Page, title: string) => page.locator(".lit-db-card", { hasText: title });

test.describe("board grouping", () => {
  test("relation columns respect target access, swap just the dragged link and create related rows", async ({ user: owner, browser }) => {
    const target = await api(owner, "POST", "pages", { title: "Projects", kind: "database" });
    const ids = [];
    for (const title of ["North", "South", "Hidden project", "Hidden too"]) {
      const row = await api(owner, "POST", "pages", { parentId: target.id, title });
      ids.push(row.id);
      if (title.startsWith("Hidden")) await api(owner, "PUT", `pages/${row.id}/sharing/general`, { level: "none" });
    }
    const db = await makeDb(owner, { relationTo: target.id });
    const related = [[ids[0], ids[2], ids[3]], [ids[1]], []];
    for (const [i, row] of db.rows.entries()) await api(owner, "PATCH", "pages/" + row.id, { props: { related: related[i] } });
    const page = await signIn(browser, uniq("Relation editor"));
    try {
      await openDb(page, db, "board");
      await page.getByTitle("View settings").click();
      await popover(page).getByRole("button", { name: /^Group/ }).click();
      await popover(page).getByRole("button", { name: /^Group by/ }).click();
      await popover(page).getByRole("button", { name: "Related", exact: true }).click();
      await page.keyboard.press("Escape");
      await page.keyboard.press("Escape");
      await expect(col(page, "North")).toContainText("Alpha task");
      await expect(col(page, "South")).toContainText("Beta task");
      await expect(col(page, "No Related")).toContainText("Gamma task");
      const unknown = col(page, "Unavailable page");
      await expect(unknown.locator(".lit-db-card")).toHaveCount(1);
      await expect(unknown.locator(".lit-db-card")).toHaveAttribute("draggable", "false");
      await expect(unknown.locator(".lit-db-col-add")).toHaveCount(0);
      await expect(page.locator(".lit-db-board")).not.toContainText(/Hidden project|Hidden too/);
      const action = await api(page, "PATCH", `agent/databases/${db.id}/views/${db.views.board}`, { groupBy: "Related" });
      expect(action.view.groupBy).toBe("Related");
      const query = await api(page, "POST", `agent/databases/${db.id}/query`, { view: db.views.board });
      expect(query.rows.find((r: any) => r.id === db.rows[0].id).properties.Related).toEqual([{ id: ids[0], title: "North" }]);
      const links = async () => (await rowByTitle(owner, db.id, "Alpha task"))?.props.related;
      await col(page, "North").locator(".lit-db-card").dragTo(col(page, "South").locator(".lit-db-col-body"));
      await expect.poll(links).toEqual([ids[2], ids[3], ids[1]]);
      await page.keyboard.press(`${await modKey(page)}+z`);
      await expect.poll(links).toEqual(related[0]);
      await col(page, "North").locator(".lit-db-card").dragTo(col(page, "No Related").locator(".lit-db-col-body"));
      await expect.poll(links).toEqual([ids[2], ids[3]]);
      await col(page, "South").hover();
      await col(page, "South").locator(".lit-db-col-add").click();
      await expect.poll(async () => (await rowsOf(owner, db.id)).rows.filter(r => r.props.related?.includes(ids[1])).length).toBe(2);
      await page.reload();
      await expect(col(page, "South")).toContainText("Beta task");
    } finally {
      await page.context().close();
    }
  });

  test("groups by checkbox, person, text, multi-select and date; dragging sets values", async ({ user: page }) => {
    const db = await makeDb(page);
    const me = (await api(page, "GET", "bootstrap")).user.id;
    // Alpha: done + owner me + notes "Red"; Beta: notes "Blue".
    await api(page, "PATCH", `pages/${db.rows[0].id}`, { props: { done: true, owner: [me], notes: "Red" } });
    await api(page, "PATCH", `pages/${db.rows[1].id}`, { props: { notes: "Blue" } });

    // Checkbox: Checked / Unchecked.
    await patchView(page, db, db.views.board, { groupBy: "done" });
    await openDb(page, db, "board");
    expect(await colNames(page)).toEqual(["Checked", "Unchecked"]);
    await expect(col(page, "Checked").locator(".lit-db-card")).toHaveText([/Alpha task/]);
    await card(page, "Beta task").dragTo(col(page, "Checked").locator(".lit-db-col-body"));
    await expect.poll(async () => (await rowByTitle(page, db.id, "Beta task"))?.props.done).toBe(true);

    // Person: one group per person, plus "No Owner" while some cards have none.
    await patchView(page, db, db.views.board, { groupBy: "owner" });
    await page.reload();
    expect(await colNames(page)).toEqual(["No Owner", expect.stringMatching(/^Tester/)]);
    const meCol = page.locator(".lit-db-col").nth(1);
    await card(page, "Gamma task").dragTo(meCol.locator(".lit-db-col-body"));
    await expect.poll(async () => (await rowByTitle(page, db.id, "Gamma task"))?.props.owner).toEqual([me]);

    // Text: a group per distinct value, alphabetical.
    await patchView(page, db, db.views.board, { groupBy: "notes" });
    await page.reload();
    expect(await colNames(page)).toEqual(["No Notes", "Blue", "Red"]);
    await card(page, "Gamma task").dragTo(col(page, "Blue").locator(".lit-db-col-body"));
    await expect.poll(async () => (await rowByTitle(page, db.id, "Gamma task"))?.props.notes).toBe("Blue");

    // Multi-select: a card shows in each of its options; dragging swaps the option it came from.
    await patchView(page, db, db.views.board, { groupBy: "tags" });
    await page.reload();
    expect(await colNames(page)).toEqual(["No Tags", "Design", "Engineering"]);
    await expect(col(page, "Design").locator(".lit-db-card")).toHaveText([/Alpha task/, /Gamma task/]);
    await expect(col(page, "Engineering").locator(".lit-db-card")).toHaveText([/Beta task/, /Gamma task/]);
    await col(page, "Engineering").locator(".lit-db-card", { hasText: "Beta task" }).dragTo(col(page, "Design").locator(".lit-db-col-body"));
    await expect.poll(async () => (await rowByTitle(page, db.id, "Beta task"))?.props.tags).toEqual([O.design.id]);

    // Date by day: dragging moves the date; by month the value can't change.
    await patchView(page, db, db.views.board, { groupBy: "due", dateGrouping: "day" });
    await page.reload();
    const d = (n: number) => new Date(`${dayInMonth(n)}T00:00:00`).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" });
    expect(await colNames(page)).toEqual([d(5), d(12), d(20)]);
    await card(page, "Alpha task").dragTo(col(page, d(20)).locator(".lit-db-col-body"));
    await expect.poll(async () => (await rowByTitle(page, db.id, "Alpha task"))?.props.due).toEqual({ start: dayInMonth(20) });
    await patchView(page, db, db.views.board, { dateGrouping: "month" });
    await page.reload();
    const month = new Date(`${dayInMonth(1)}T00:00:00`).toLocaleDateString("en-US", { month: "long", year: "numeric" });
    expect(await colNames(page)).toEqual([month]);

    // Relative: today's rows are under "Today".
    const today = new Date();
    const iso = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
    await api(page, "PATCH", `pages/${db.rows[0].id}`, { props: { due: { start: iso } } });
    await patchView(page, db, db.views.board, { dateGrouping: "relative" });
    await page.reload();
    // The seeded due dates can also fall on today, regardless of the card order after dragging.
    const due = [iso, dayInMonth(12), dayInMonth(20)];
    const expected = db.rows.filter((_, i) => due[i] === iso);
    const todayCards = col(page, "Today").locator(".lit-db-card");
    await expect(todayCards).toHaveCount(expected.length);
    for (const row of expected) await expect(todayCards.filter({ hasText: row.title })).toHaveCount(1);
  });

  test("group menu renames, recolors, hides, shows and deletes an option", async ({ user: page }) => {
    const db = await makeDb(page);
    await openDb(page, db, "board");
    const head = col(page, "In progress").locator(".lit-db-col-head");
    await head.hover();
    await head.getByTitle("Hide, rename, and more").click();
    const menu = popover(page);
    await menu.locator("input").fill("Doing");
    await menu.getByRole("button", { name: "Purple" }).click();
    await page.keyboard.press("Escape");
    await expect.poll(async () => (await rowsOf(page, db.id)).schema.properties.find((p) => p.id === "status")?.options?.find((o) => o.id === O.doing.id)).toMatchObject({
      name: "Doing",
      color: "purple",
    });
    await expect(col(page, "Doing")).toHaveClass(/lit-c-purple/);

    // Hide: the group moves to "Hidden groups" with its count; Show group brings it back.
    await col(page, "Doing").locator(".lit-db-col-head").hover();
    await col(page, "Doing").getByTitle("Hide, rename, and more").click();
    await popover(page).getByRole("button", { name: "Hide group" }).click();
    const hiddenCol = page.locator(".lit-db-col-hidden");
    await expect(hiddenCol).toContainText("Hidden groups");
    await expect(hiddenCol.locator(".lit-db-hidden-group", { hasText: "Doing" })).toContainText("1");
    expect(await colNames(page)).toEqual(["Not started", "Done"]);
    // Hiding a group is personal until saved. Showing it again clears the personal notice.
    expect((await viewOf(page, db.id, db.views.board)).hiddenGroups ?? []).toEqual([]);
    const personal = page.locator(".lit-db-personal");
    await expect(personal).toBeVisible();
    await hiddenCol.locator(".lit-db-hidden-group", { hasText: "Doing" }).click();
    await popover(page).getByRole("button", { name: "Show group" }).click();
    await expect(hiddenCol).toHaveCount(0);
    await expect(personal).toHaveCount(0);
    expect(await colNames(page)).toEqual(["Not started", "Doing", "Done"]);
    await col(page, "Doing").locator(".lit-db-col-head").hover();
    await col(page, "Doing").getByTitle("Hide, rename, and more").click();
    await popover(page).getByRole("button", { name: "Hide group" }).click();
    await saveRules(page);
    await expect.poll(async () => (await viewOf(page, db.id, db.views.board)).hiddenGroups).toEqual([O.doing.id]);
    await hiddenCol.locator(".lit-db-hidden-group", { hasText: "Doing" }).click();
    await popover(page).getByRole("button", { name: "Show group" }).click();
    await expect(hiddenCol).toHaveCount(0);

    // Delete asks first.
    await col(page, "Done").locator(".lit-db-col-head").hover();
    await col(page, "Done").getByTitle("Hide, rename, and more").click();
    await popover(page).getByRole("button", { name: "Delete" }).click();
    await expect(popover(page)).toContainText("Are you sure you want to delete this option?");
    await popover(page).getByRole("button", { name: "Delete" }).click();
    await expect.poll(async () => (await rowsOf(page, db.id)).schema.properties.find((p) => p.id === "status")?.options?.map((o) => o.name)).toEqual([
      "Not started",
      "Doing",
    ]);
    await expect(col(page, "No Status").locator(".lit-db-card")).toHaveText([/Gamma task/]);
  });
});

test.describe("cards, list and gallery", () => {
  test("list: drag the handle to reorder, click it for the menu; gallery cards reorder by drag", async ({ user: page }) => {
    const db = await makeDb(page);
    await openDb(page, db, "list");
    const titles = () => page.locator(".lit-db-listrow-title").allInnerTexts();
    await expect.poll(titles).toEqual(["Alpha task", "Beta task", "Gamma task"]);
    const gamma = page.locator(".lit-db-listrow", { hasText: "Gamma task" });
    await gamma.hover();
    await gamma.locator(".lit-db-list-handle").dragTo(page.locator(".lit-db-listrow", { hasText: "Alpha task" }), { targetPosition: { x: 60, y: 3 } });
    await expect.poll(titles).toEqual(["Gamma task", "Alpha task", "Beta task"]);
    await page.keyboard.press(`${await modKey(page)}+z`);
    await expect.poll(titles).toEqual(["Alpha task", "Beta task", "Gamma task"]);
    await page.keyboard.press(`${await modKey(page)}+Shift+z`);
    await expect.poll(titles).toEqual(["Gamma task", "Alpha task", "Beta task"]);
    await page.reload();
    await expect.poll(titles).toEqual(["Gamma task", "Alpha task", "Beta task"]);

    await gamma.hover();
    await gamma.locator(".lit-db-list-handle").click();
    await expect(popover(page)).toContainText("Copy link");
    await page.keyboard.press("Escape");

    // Page icons can be hidden.
    await expect(page.locator(".lit-db-listrow-icon")).toHaveCount(3);
    await patchView(page, db, db.views.list, { showIcon: false });
    await page.reload();
    await expect(page.locator(".lit-db-listrow-icon")).toHaveCount(0);

    // Sorted: dragging is refused with a note.
    await patchView(page, db, db.views.list, { sorts: [{ propId: "title", dir: "asc" }] });
    await page.reload();
    await page.locator(".lit-db-listrow", { hasText: "Gamma task" }).hover();
    await page.locator(".lit-db-listrow", { hasText: "Gamma task" }).locator(".lit-db-list-handle").dragTo(page.locator(".lit-db-listrow", { hasText: "Alpha task" }));
    await expect(page.getByText("Remove sorts to reorder by dragging")).toBeVisible();

    await openDb(page, db, "gallery");
    const gtitles = () => page.locator(".lit-db-gcard:not(.lit-db-gcard-new) .lit-db-card-title").allInnerTexts();
    await expect.poll(gtitles).toEqual(["Gamma task", "Alpha task", "Beta task"]);
    await page.locator(".lit-db-gcard", { hasText: "Beta task" }).dragTo(page.locator(".lit-db-gcard", { hasText: "Gamma task" }), { targetPosition: { x: 5, y: 60 } });
    await expect.poll(gtitles).toEqual(["Beta task", "Gamma task", "Alpha task"]);
    await page.keyboard.press(`${await modKey(page)}+z`);
    await expect.poll(gtitles).toEqual(["Gamma task", "Alpha task", "Beta task"]);
    await page.keyboard.press(`${await modKey(page)}+Shift+z`);
    await expect.poll(gtitles).toEqual(["Beta task", "Gamma task", "Alpha task"]);
  });
});
