import type { Locator, Page } from "@playwright/test";
import { test, expect } from "./fixtures";
import { api, makeDb, O, openDb, popover, rowsOf } from "./dbHelpers";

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

test("the Group panel reorders groups by dragging while the order is manual", async ({ user: page }) => {
  const db = await makeDb(page);
  await openDb(page, db, "board");
  const menu = await groupMenu(page);
  const groupRow = (name: string) => menu.locator(`.lit-db-groupset-row[data-group="${name}"]`);

  // "No Status" stays first and has no handle. Every option has one.
  await expect(menu.getByRole("button", { name: /^Sort/ })).toContainText("Manual");
  await expect(groupRow("Not started").getByLabel("Reorder Not started")).toBeVisible();
  await expect(menu.locator(".lit-db-groupset-row .lit-db-vis-handle")).toHaveCount(3);

  await dragTo(page, groupRow("Done").getByLabel("Reorder Done"), groupRow("Not started"), "above");
  await expect.poll(async () => (await rowsOf(page, db.id)).schema.properties.find((p) => p.id === "status")!.options!.map((o) => o.id)).toEqual([
    O.done.id,
    O.todo.id,
    O.doing.id,
  ]);
  await expect.poll(() => colNames(page)).toEqual(["Done", "Not started", "In progress"]);
  await expect(menu.locator(".lit-db-groupset-row[data-option]")).toHaveText(["Done", "Not started", "In progress"]);

  // Sorted groups have no manual order to drag.
  await menu.getByRole("button", { name: /^Sort/ }).click();
  await popover(page).getByRole("button", { name: "Alphabetical", exact: true }).click();
  await expect(menu.locator(".lit-db-groupset-row .lit-db-vis-handle")).toHaveCount(0);
});

test("the \"No ...\" group moves like the others, in the Group panel and as a board column", async ({ user: page }) => {
  const db = await makeDb(page);
  const { schema } = await rowsOf(page, db.id);
  await api(page, "PATCH", `databases/${db.id}`, { views: schema.views.map((v) => (v.id === "v_board" ? { ...v, groupBy: "priority" } : v)) });
  await openDb(page, db, "board");
  const priority = async () => (await rowsOf(page, db.id)).schema.properties.find((p) => p.id === "priority") as { options: { id: string }[]; emptyGroupIndex?: number };
  const columns = () => page.locator(".lit-db-col[data-group]").evaluateAll((list) => list.map((c) => c.getAttribute("data-group")));
  await expect.poll(columns).toEqual(["No Priority", "High", "Low"]);
  await expect(page.locator('.lit-db-col[data-group="No Priority"] .lit-db-col-head')).toHaveAttribute("draggable", "true");

  const menu = await groupMenu(page);
  const groupRow = (name: string) => menu.locator(`.lit-db-groupset-row[data-group="${name}"]`);
  await expect(menu.locator(".lit-db-groupset-row .lit-db-vis-handle")).toHaveCount(3);
  await dragTo(page, groupRow("No Priority").getByLabel("Reorder No Priority"), groupRow("Low"), "below");
  await expect.poll(async () => (await priority()).emptyGroupIndex).toBe(2);
  expect((await priority()).options.map((o) => o.id)).toEqual([O.high.id, O.low.id]);
  await expect(menu.locator(".lit-db-groupset-row")).toHaveText(["High", "Low", "No Priority"]);
  await expect.poll(columns).toEqual(["High", "Low", "No Priority"]);

  // Moving an option past it keeps it where it is among the others.
  await dragTo(page, groupRow("High").getByLabel("Reorder High"), groupRow("No Priority"), "below");
  await expect.poll(async () => (await priority()).options.map((o) => o.id)).toEqual([O.low.id, O.high.id]);
  expect((await priority()).emptyGroupIndex).toBe(1);
  await expect.poll(columns).toEqual(["Low", "No Priority", "High"]);

  // Kept after a reload. Sorted by name, it goes first.
  await page.reload();
  await expect.poll(columns).toEqual(["Low", "No Priority", "High"]);
  const again = await groupMenu(page);
  await again.getByRole("button", { name: /^Sort/ }).click();
  await popover(page).getByRole("button", { name: "Alphabetical", exact: true }).click();
  await expect.poll(columns).toEqual(["No Priority", "High", "Low"]);
});
