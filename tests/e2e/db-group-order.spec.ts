import type { Locator, Page } from "@playwright/test";
import { test, expect } from "./fixtures";
import { api, makeDb, O, openDb, popover, rowsOf, saveRules, viewOf } from "./dbHelpers";

async function groupMenu(page: Page) {
  await page.locator(".lit-db-tools").getByTitle("View settings").click();
  await popover(page).getByRole("button", { name: /^Group/ }).click();
  await expect(popover(page).getByRole("button", { name: /^Group by/ })).toBeVisible();
  return popover(page);
}

async function dragTo(page: Page, handle: Locator, target: Locator, where: "above" | "below") {
  const from = (await handle.boundingBox())!;
  const to = (await target.boundingBox())!;
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(to.x + 20, to.y + (where === "above" ? 4 : to.height - 4), { steps: 8 });
  await page.mouse.up();
}

const colNames = (page: Page) => page.locator(".lit-db-col .lit-db-col-head .lit-db-tag-text").allInnerTexts();

const columns = (page: Page) => page.locator(".lit-db-col[data-group]").evaluateAll((list) => list.map((c) => c.getAttribute("data-group")));
const optionIds = async (page: Page, dbId: string, propId: string) =>
  (await rowsOf(page, dbId)).schema.properties.find((p) => p.id === propId)!.options!.map((o) => o.id);

async function setViews(page: Page, dbId: string, patch: Record<string, Record<string, unknown>>) {
  const { schema } = await rowsOf(page, dbId);
  await api(page, "PATCH", `databases/${dbId}`, { views: schema.views.map((v) => (patch[v.id] ? { ...v, ...patch[v.id] } : v)) });
}

test("the Group panel reorders one view's groups by dragging; other views and the options stay as they are", async ({ user: page }) => {
  const db = await makeDb(page);
  await setViews(page, db.id, { v_table: { groupBy: "status" } });
  await openDb(page, db, "board");
  const menu = await groupMenu(page);
  const groupRow = (name: string) => menu.locator(`.lit-db-groupset-row[data-group="${name}"]`);
  await expect(menu.getByRole("button", { name: /^Sort/ })).toContainText("Manual");
  await expect(menu.locator(".lit-db-groupset-row .lit-db-vis-handle")).toHaveCount(3);

  await dragTo(page, groupRow("Done").getByLabel("Reorder Done"), groupRow("Not started"), "above");
  await expect.poll(() => columns(page)).toEqual(["Done", "Not started", "In progress"]);
  await expect(menu.locator(".lit-db-groupset-row[data-option]")).toHaveText(["Done", "Not started", "In progress"]);
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await saveRules(page);
  await expect.poll(async () => (await viewOf(page, db.id, db.views.board)).groupOrder).toEqual([O.done.id, O.todo.id, O.doing.id]);
  expect(await optionIds(page, db.id, "status")).toEqual([O.todo.id, O.doing.id, O.done.id]);

  // The table grouped by the same property keeps the natural order.
  await openDb(page, db, "table");
  await expect(page.locator(".lit-db-section[data-group]")).toHaveCount(3);
  expect(await page.locator(".lit-db-section[data-group]").evaluateAll((l) => l.map((s) => s.getAttribute("data-group")))).toEqual(["Not started", "In progress", "Done"]);

  // Sorted by name, there is no manual order to drag.
  await openDb(page, db, "board");
  await expect.poll(() => columns(page)).toEqual(["Done", "Not started", "In progress"]);
  const again = await groupMenu(page);
  await again.getByRole("button", { name: /^Sort/ }).click();
  await popover(page).getByRole("button", { name: "A to Z", exact: true }).click();
  await expect(again.locator(".lit-db-groupset-row .lit-db-vis-handle")).toHaveCount(0);
  await expect.poll(() => columns(page)).toEqual(["Done", "In progress", "Not started"]);
});

test("board columns, including \"No ...\", can be dragged into the view's own order", async ({ user: page }) => {
  const db = await makeDb(page);
  await setViews(page, db.id, { v_board: { groupBy: "priority" } });
  await openDb(page, db, "board");
  await expect.poll(() => columns(page)).toEqual(["No Priority", "High", "Low"]);
  const head = (name: string) => page.locator(`.lit-db-col[data-group="${name}"] .lit-db-col-head`);
  await expect(head("No Priority")).toHaveAttribute("draggable", "true");
  await head("No Priority").dragTo(page.locator('.lit-db-col[data-group="Low"]'), { targetPosition: { x: 200, y: 20 } });
  await expect.poll(() => columns(page)).toEqual(["High", "Low", "No Priority"]);
  await saveRules(page);
  await expect.poll(async () => (await viewOf(page, db.id, db.views.board)).groupOrder).toEqual([O.high.id, O.low.id, ""]);
  expect(await optionIds(page, db.id, "priority")).toEqual([O.high.id, O.low.id]);
  await page.reload();
  await expect.poll(() => columns(page)).toEqual(["High", "Low", "No Priority"]);
});

test("groups of related pages and people can be ordered by hand, without touching the related database", async ({ user: page }) => {
  const projects = await makeDb(page);
  const tasks = await makeDb(page, { relationTo: projects.id });
  const [alpha, beta, gamma] = projects.rows;
  for (const [t, p] of [[tasks.rows[0], gamma], [tasks.rows[1], alpha], [tasks.rows[2], beta]] as const) {
    await api(page, "PATCH", `pages/${t.id}`, { props: { related: [p.id] } });
  }
  await setViews(page, tasks.id, { v_board: { groupBy: "related" } });
  await openDb(page, tasks, "board");
  const projectOrder = async () => (await rowsOf(page, projects.id)).rows.toSorted((a, b) => a.position - b.position).map((r) => r.id);
  const before = await projectOrder();
  await expect.poll(() => columns(page)).toEqual(["No Related", "Alpha task", "Beta task", "Gamma task"]);

  let menu = await groupMenu(page);
  let groupRow = (name: string) => menu.locator(`.lit-db-groupset-row[data-group="${name}"]`);
  await expect(menu.locator(".lit-db-groupset-row .lit-db-vis-handle")).toHaveCount(4);
  await dragTo(page, groupRow("Gamma task").getByLabel("Reorder Gamma task"), groupRow("Alpha task"), "above");
  await expect.poll(() => columns(page)).toEqual(["No Related", "Gamma task", "Alpha task", "Beta task"]);
  expect(await projectOrder()).toEqual(before);

  // People: "No Owner" and the assignee swap places.
  const me = (await (await page.request.get("/auth/me")).json()).user;
  await api(page, "PATCH", `pages/${tasks.rows[0].id}`, { props: { owner: [me.id] } });
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await menu.page().locator(".lit-db-tools").getByTitle("View settings").click();
  await popover(page).getByRole("button", { name: /^Group/ }).click();
  await popover(page).getByRole("button", { name: /^Group by/ }).click();
  await popover(page).getByRole("button", { name: "Owner", exact: true }).click();
  await expect.poll(() => columns(page)).toEqual(["No Owner", me.name]);
  await page.keyboard.press("Escape");
  menu = await groupMenu(page);
  groupRow = (name: string) => menu.locator(`.lit-db-groupset-row[data-group="${name}"]`);
  await dragTo(page, groupRow("No Owner").getByLabel("Reorder No Owner"), groupRow(me.name), "below");
  await expect.poll(() => columns(page)).toEqual([me.name, "No Owner"]);
});
