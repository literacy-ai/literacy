import { test, expect } from "./fixtures";
import { contextMenu, makeDb, openDb } from "./dbHelpers";

test("board context menus distinguish cards, group counts, visible and hidden groups", async ({ user: page }) => {
  const db = await makeDb(page);
  await openDb(page, db, "board");
  const col = page.locator('.lit-db-col[data-group="In progress"]');
  const menu = await contextMenu(page, col.locator(".lit-db-card"));
  await expect(menu.getByPlaceholder("Search actions…")).toBeVisible();
  await expect(page.locator(".lit-popover")).toHaveCount(1);
  await page.keyboard.press("Escape");
  await contextMenu(page, col.locator(".lit-db-col-count"));
  await expect(menu.getByText("Count all", { exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  // The center of the header can hit the count button with wider system fonts.
  await contextMenu(page, col.locator(".lit-db-col-head .lit-db-tag"));
  await menu.getByText("Hide group", { exact: true }).click();
  await contextMenu(page, page.locator('.lit-db-hidden-group[data-group="In progress"]'));
  await menu.getByText("Show group", { exact: true }).click();
  await expect(col).toBeVisible();
});
