// Helpers for database specs: build a database with every property type through the API, open views.
import { expect } from "./fixtures";
import { uniq } from "./fixtures";
import type { Page } from "@playwright/test";

export const iso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
export const now = new Date();
export const dayInMonth = (n: number) => iso(new Date(now.getFullYear(), now.getMonth(), n));

export const O = {
  todo: { id: "st_todo", name: "Not started", color: "gray" },
  doing: { id: "st_doing", name: "In progress", color: "blue" },
  done: { id: "st_done", name: "Done", color: "green" },
  high: { id: "pr_high", name: "High", color: "red" },
  low: { id: "pr_low", name: "Low", color: "gray" },
  design: { id: "tg_design", name: "Design", color: "purple" },
  eng: { id: "tg_eng", name: "Engineering", color: "blue" },
};

export type Db = { id: string; title: string; rows: { id: string; title: string }[]; views: Record<string, string> };

export async function api(page: Page, method: string, path: string, data?: unknown) {
  const res = await page.request.fetch(`/api/${path}`, { method, data });
  expect(res.ok(), `${method} ${path}: ${res.status()} ${await res.text().catch(() => "")}`).toBeTruthy();
  return res.json();
}

/** A database with all property types, 5 views and a few rows. */
export async function makeDb(page: Page, opts: { rows?: number; relationTo?: string } = {}): Promise<Db> {
  const title = uniq("DB");
  const db = await api(page, "POST", "pages", { kind: "database", title });
  const properties = [
    { id: "title", name: "Name", type: "text" },
    { id: "status", name: "Status", type: "status", options: [O.todo, O.doing, O.done] },
    { id: "priority", name: "Priority", type: "select", options: [O.high, O.low] },
    { id: "tags", name: "Tags", type: "multi_select", options: [O.design, O.eng] },
    { id: "due", name: "Due", type: "date" },
    { id: "estimate", name: "Estimate", type: "number", numberFormat: "number" },
    { id: "done", name: "Done", type: "checkbox" },
    { id: "notes", name: "Notes", type: "text" },
    { id: "link", name: "Link", type: "url" },
    { id: "mail", name: "Mail", type: "email" },
    { id: "phone", name: "Phone", type: "phone" },
    { id: "owner", name: "Owner", type: "person" },
    { id: "related", name: "Related", type: "relation", relationDatabaseId: opts.relationTo ?? db.id },
    { id: "created", name: "Created", type: "created_time" },
  ];
  const v = (id: string, name: string, type: string, extra: Record<string, unknown> = {}) => ({
    id,
    name,
    type,
    filters: [],
    sorts: [],
    hidden: [],
    widths: {},
    order: [],
    ...extra,
  });
  await api(page, "PATCH", `databases/${db.id}`, {
    properties,
    views: [
      v("v_table", "Table", "table"),
      v("v_board", "Board", "board", { groupBy: "status" }),
      v("v_list", "List", "list"),
      v("v_cal", "Calendar", "calendar", { dateProp: "due" }),
      v("v_gallery", "Gallery", "gallery"),
    ],
  });
  const seed = [
    { title: "Alpha task", props: { status: O.todo.id, priority: O.high.id, tags: [O.design.id], due: { start: dayInMonth(5) }, estimate: 3 } },
    { title: "Beta task", props: { status: O.doing.id, priority: O.low.id, tags: [O.eng.id], due: { start: dayInMonth(12) }, estimate: 1 } },
    { title: "Gamma task", props: { status: O.done.id, priority: O.high.id, tags: [O.design.id, O.eng.id], due: { start: dayInMonth(20) }, estimate: 8 } },
  ].slice(0, opts.rows ?? 3);
  const rows = [];
  for (const r of seed) rows.push(await api(page, "POST", "pages", { parentId: db.id, ...r }));
  return { id: db.id, title, rows, views: { table: "v_table", board: "v_board", list: "v_list", calendar: "v_cal", gallery: "v_gallery" } };
}

export async function openDb(page: Page, db: Db, view: keyof Db["views"] = "table") {
  await page.addInitScript(([id, vid]) => localStorage.setItem(`lit-db-view:${id}`, vid), [db.id, db.views[view]] as const);
  await page.goto(`/p/${db.id}`);
  await expect(page.locator(`.lit-db-body-${view === "calendar" ? "calendar" : view}`)).toBeVisible();
}

export async function rowsOf(page: Page, dbId: string) {
  return (await api(page, "GET", `databases/${dbId}`)) as {
    schema: { properties: { id: string; name: string; type: string; options?: { id: string; name: string }[] }[]; views: any[] };
    rows: { id: string; title: string; props: Record<string, any>; position: number; icon: string | null }[];
    templates: { id: string; title: string }[];
  };
}
export async function rowByTitle(page: Page, dbId: string, title: string) {
  const d = await rowsOf(page, dbId);
  return d.rows.find((r) => r.title === title);
}

export const row = (page: Page, title: string) => page.locator(".lit-db-tr", { has: page.locator(".lit-db-title-text", { hasText: title }) });
export const cell = (page: Page, title: string, prop: string) => row(page, title).locator(`[data-cell$=":${prop}"]`);
export const selected = (page: Page) => page.locator(".lit-db-td.lit-selected");

/** A click on a title opens its row. Select the title cell from the Status cell beside it. */
export async function selectTitle(page: Page, title: string) {
  await cell(page, title, "status").click();
  await page.keyboard.press("Escape");
  await expect(page.locator(".lit-popover")).toHaveCount(0);
  await page.keyboard.press("ArrowLeft");
  await expect(selected(page)).toHaveAttribute("data-cell", /:title$/);
}

/** Rename in the table: select the title cell, then Enter opens its editor. */
export async function editTitle(page: Page, title: string) {
  await selectTitle(page, title);
  await page.keyboard.press("Enter");
  await expect(page.locator(".lit-db-textpop textarea")).toBeFocused();
}
export const popover = (page: Page) => page.locator(".lit-popover").last();
export const tableTitles = (page: Page) => page.locator(".lit-db-tbody .lit-db-title-text").allInnerTexts();

export async function saveRules(page: Page) {
  const save = page.getByRole("button", { name: "Save for everyone" });
  await save.click();
  await expect(save).toHaveCount(0);
}

/** The view's saved settings, from the server. */
export async function viewOf(page: Page, dbId: string, viewId: string) {
  const d = await rowsOf(page, dbId);
  return d.schema.views.find((v: { id: string }) => v.id === viewId);
}

/** Right-click a locator and return the menu that opens. */
export async function contextMenu(page: Page, target: import("@playwright/test").Locator) {
  await target.click({ button: "right" });
  const menu = page.locator(".lit-popover").last();
  await expect(menu).toBeVisible();
  return menu;
}
