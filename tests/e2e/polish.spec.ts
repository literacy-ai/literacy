import { test, expect, uniq, apiPage } from "./fixtures";
import type { Page } from "@playwright/test";

async function api(page: Page, method: string, path: string, data?: unknown) {
  const res = await page.request.fetch(`/api/${path}`, { method, data });
  expect(res.ok(), `${method} ${path}: ${res.status()}`).toBeTruthy();
  return res.json();
}

/** A database with a status board as its first view and a table second. */
async function boardDb(page: Page, rows: number) {
  const title = uniq("Polish DB");
  const db = await api(page, "POST", "pages", { kind: "database", title });
  const status = [
    { id: "st_todo", name: "Not started", color: "gray" },
    { id: "st_done", name: "Done", color: "green" },
  ];
  const view = (id: string, name: string, type: string, extra = {}) => ({ id, name, type, filters: [], sorts: [], hidden: [], widths: {}, order: [], ...extra });
  await api(page, "PATCH", `databases/${db.id}`, {
    properties: [
      { id: "title", name: "Name", type: "text" },
      { id: "status", name: "Status", type: "status", options: status },
    ],
    views: [view("v_board", "Board", "board", { groupBy: "status" }), view("v_table", "Table", "table")],
  });
  for (let i = 0; i < rows; i++) await api(page, "POST", "pages", { parentId: db.id, title: `Row ${i + 1}`, props: { status: "st_todo" } });
  return { id: db.id as string, title };
}

/** Client-side navigation, as a link in the editor does it. */
const go = (page: Page, id: string) =>
  page.evaluate((pageId) => window.dispatchEvent(new CustomEvent("literacy:navigate", { detail: { pageId } })), id);

test.describe("smooth navigation", () => {
  test("Back reopens a page where it was scrolled to", { tag: "@browsers" }, async ({ user: page }) => {
    const db = await boardDb(page, 40);
    const other = await apiPage(page, { title: uniq("Elsewhere") });
    await page.setViewportSize({ width: 1200, height: 600 });
    await page.goto(`/p/${db.id}`);
    await page.locator(".lit-db-tab", { hasText: "Table" }).click();
    await expect(page.locator(".lit-db-tr")).toHaveCount(40);
    const scroller = page.locator(".lit-scroller");
    await scroller.evaluate((el) => (el.scrollTop = 700));
    await expect.poll(() => scroller.evaluate((el) => el.scrollTop)).toBe(700);

    await go(page, other.id);
    await expect(page.locator(".lit-title")).toHaveValue(other.title);
    await page.goBack();
    await expect(page.locator(".lit-db-tr")).toHaveCount(40);
    await expect.poll(() => scroller.evaluate((el) => el.scrollTop)).toBe(700);

    // Opening it again from a link starts at the top.
    await go(page, other.id);
    await expect(page.locator(".lit-title")).toHaveValue(other.title);
    await go(page, db.id);
    await expect(page.locator(".lit-db-tr")).toHaveCount(40);
    expect(await scroller.evaluate((el) => el.scrollTop)).toBe(0);
  });
});
