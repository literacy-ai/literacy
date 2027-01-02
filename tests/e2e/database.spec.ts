import fs from "node:fs";
import { pageRoute, test, expect, uniq, signIn, pageErrors, modKey } from "./fixtures";
import type { Page } from "@playwright/test";
import { editTitle, saveRules, selectTitle, viewOf } from "./dbHelpers";

// Like the settings and workspace specs, avoid WebKit recording the page on
// every input. Failure screenshots are still collected.
if (process.env.E2E_BROWSER === "webkit") test.use({ trace: "off" });

// ---------------------------------------------------------------------------
// Helpers: build a database with every property type through the API.

const SHOTS = `e2e-runs/${process.env.E2E_PORT ?? 3100}/shots`;
const iso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const now = new Date();
const dayInMonth = (n: number) => iso(new Date(now.getFullYear(), now.getMonth(), n));

const O = {
  todo: { id: "st_todo", name: "Not started", color: "gray" },
  doing: { id: "st_doing", name: "In progress", color: "blue" },
  done: { id: "st_done", name: "Done", color: "green" },
  high: { id: "pr_high", name: "High", color: "red" },
  low: { id: "pr_low", name: "Low", color: "gray" },
  design: { id: "tg_design", name: "Design", color: "purple" },
  eng: { id: "tg_eng", name: "Engineering", color: "blue" },
};

type Db = { id: string; title: string; rows: { id: string; title: string }[]; views: Record<string, string> };

async function api(page: Page, method: string, path: string, data?: unknown) {
  const res = await page.request.fetch(`/api/${path}`, { method, data });
  expect(res.ok(), `${method} ${path}: ${res.status()} ${await res.text().catch(() => "")}`).toBeTruthy();
  return res.json();
}

/** A database with all property types, 5 views and a few rows. */
async function makeDb(page: Page, opts: { rows?: number; relationTo?: string } = {}): Promise<Db> {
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

async function openDb(page: Page, db: Db, view: keyof Db["views"] = "table") {
  await page.addInitScript(([id, vid]) => localStorage.setItem(`lit-db-view:${id}`, vid), [db.id, db.views[view]] as const);
  await page.goto(`/p/${db.id}`);
  await expect(page.locator(`.lit-db-body-${view === "calendar" ? "calendar" : view}`)).toBeVisible();
}

async function rowsOf(page: Page, dbId: string) {
  return (await api(page, "GET", `databases/${dbId}`)) as {
    schema: { properties: { id: string; name: string; type: string; options?: { id: string; name: string }[] }[]; views: any[] };
    rows: { id: string; title: string; props: Record<string, any>; position: number; icon: string | null }[];
    templates: { id: string; title: string }[];
  };
}
async function rowByTitle(page: Page, dbId: string, title: string) {
  const d = await rowsOf(page, dbId);
  return d.rows.find((r) => r.title === title);
}

const row = (page: Page, title: string) => page.locator(".lit-db-tr", { has: page.locator(".lit-db-title-text", { hasText: title }) });
const cell = (page: Page, title: string, prop: string) => row(page, title).locator(`[data-cell$=":${prop}"]`);
const selected = (page: Page) => page.locator(".lit-db-td.lit-selected");
const popover = (page: Page) => page.locator(".lit-popover").last();
const tableTitles = (page: Page) => page.locator(".lit-db-tbody .lit-db-title-text").allInnerTexts();

// ---------------------------------------------------------------------------

test.describe("database table", () => {
  test("inline editors work for every property type and persist @smoke", { tag: "@browsers" }, async ({ browser, user: page }) => {
    const target = await makeDb(page, { rows: 2 }); // relation target
    const db = await makeDb(page, { rows: 1, relationTo: target.id });
    await openDb(page, db);
    const ed = () => page.locator(".lit-db-textpop textarea");

    // title (a click opens the row; Enter on the selected title edits it in the table)
    await editTitle(page, "Alpha task");
    await expect(ed()).toBeFocused();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.type("Alpha renamed");
    await page.keyboard.press("Enter");
    await expect(cell(page, "Alpha renamed", "title")).toBeVisible();
    const T = "Alpha renamed";

    // text with a line break (Shift+Enter)
    await cell(page, T, "notes").click();
    await page.keyboard.type("Line one");
    await page.keyboard.press("Shift+Enter");
    await page.keyboard.type("two");
    await page.keyboard.press("Enter");
    await expect(cell(page, T, "notes")).toContainText("Line one");

    // number
    await cell(page, T, "estimate").click();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.type("1234.5");
    await page.keyboard.press("Enter");
    await expect(cell(page, T, "estimate")).toHaveText(/1,?234\.5/);

    // select: create a new option
    await cell(page, T, "priority").click();
    await page.keyboard.type("Urgent");
    await expect(popover(page)).toContainText("Create");
    await page.keyboard.press("Enter");
    await expect(page.locator(".lit-db-pop")).toHaveCount(0);
    await expect(cell(page, T, "priority")).toHaveText("Urgent");

    // multi-select: add one, keep the other
    await cell(page, T, "tags").click();
    await popover(page).locator(".lit-db-pickrow", { hasText: "Engineering" }).click();
    await page.keyboard.press("Escape");
    await expect(cell(page, T, "tags").locator(".lit-db-tag")).toHaveText(["Design", "Engineering"]);

    // status
    await cell(page, T, "status").click();
    await popover(page).locator(".lit-db-pickrow", { hasText: "Done" }).click();
    await expect(cell(page, T, "status")).toHaveText("Done");

    // date: pick a day in the month grid, then turn on an end date
    await cell(page, T, "due").click();
    await popover(page).locator(`[data-day="${dayInMonth(15)}"]`).click();
    await expect(cell(page, T, "due")).toContainText(String(15));
    await popover(page).getByText("End date").click();
    await popover(page).locator(`[data-day="${dayInMonth(17)}"]`).click();
    await page.keyboard.press("Escape");
    await expect(cell(page, T, "due")).toContainText("→");
    // typed date
    await cell(page, T, "due").click();
    const typed = popover(page).locator(".lit-db-datefield-input").first();
    await typed.fill(`${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-14`);
    await typed.press("Enter");
    await expect(cell(page, T, "due")).toContainText("14");

    // checkbox
    await cell(page, T, "done").click();
    await expect(cell(page, T, "done").locator(".lit-db-checkbox")).toHaveClass(/lit-checked/);

    // url, email, phone
    for (const [prop, value] of [
      ["link", "example.com/page"],
      ["mail", "ada@example.com"],
      ["phone", "+1 555 0100"],
    ]) {
      await cell(page, T, prop).click();
      await page.keyboard.type(value);
      await page.keyboard.press("Enter");
      await expect(cell(page, T, prop).locator("a")).toHaveText(value);
    }
    await expect(cell(page, T, "link").locator("a")).toHaveAttribute("href", "https://example.com/page");

    // person
    await cell(page, T, "owner").click();
    await popover(page).locator(".lit-db-pickrow").first().click();
    await page.keyboard.press("Escape");
    await expect(cell(page, T, "owner").locator(".lit-db-person")).toHaveCount(1);

    // A self-relation searches other rows in the same database.
    await cell(page, T, "related").click();
    const search = popover(page).getByPlaceholder("Link or search a page...");
    await search.fill("bEtA");
    await expect(popover(page).locator(".lit-db-pickrow", { hasText: "Gamma task" })).toHaveCount(0);
    // Enter that ends an IME composition picks nothing.
    await search.dispatchEvent("keydown", { key: "Enter", isComposing: true });
    await expect(cell(page, T, "related")).not.toContainText("Beta task");
    await popover(page).locator(".lit-db-pickrow", { hasText: "Beta task" }).click();
    await page.keyboard.press("Escape");
    await expect(cell(page, T, "related")).toContainText("Beta task");

    // created time is read-only
    await cell(page, T, "created").click();
    await expect(page.locator(".lit-db-pop")).toHaveCount(0);

    // Everything reached the server.
    await expect
      .poll(async () => {
        const r = await rowByTitle(page, db.id, T);
        return r && [r.props.notes, r.props.estimate, r.props.tags?.length, r.props.status, r.props.done, r.props.link, r.props.owner?.length, r.props.related?.length];
      })
      .toEqual(["Line one\ntwo", 1234.5, 2, O.done.id, true, "example.com/page", 1, 1]);

    await page.reload();
    await expect(cell(page, T, "priority")).toHaveText("Urgent");
    await expect(cell(page, T, "tags").locator(".lit-db-tag")).toHaveText(["Design", "Engineering"]);
    await expect(cell(page, T, "due")).toContainText("→");
    await expect(cell(page, T, "related")).toContainText("Beta task");
    await expect(cell(page, T, "mail").locator("a")).toHaveText("ada@example.com");
  });

  test("arrow keys and Tab move between cells, Enter edits and saves", { tag: "@browsers" }, async ({ user: page }) => {
    const db = await makeDb(page);
    await openDb(page, db);

    // Enter edits (a click on a title opens the row); Esc leaves the editor and keeps the cell selected.
    await editTitle(page, "Alpha task");
    await expect(page.locator(".lit-db-textpop")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator(".lit-db-textpop")).toHaveCount(0);
    await expect(selected(page)).toHaveAttribute("data-cell", `${db.rows[0].id}:title`);

    // Arrows move the selection.
    await page.keyboard.press("ArrowDown");
    await expect(selected(page)).toHaveAttribute("data-cell", `${db.rows[1].id}:title`);
    await page.keyboard.press("ArrowRight");
    await expect(selected(page)).toHaveAttribute("data-cell", `${db.rows[1].id}:status`);
    await page.keyboard.press("ArrowUp");
    await expect(selected(page)).toHaveAttribute("data-cell", `${db.rows[0].id}:status`);
    await page.keyboard.press("ArrowLeft");
    await page.keyboard.press("ArrowLeft"); // clamps at the first column
    await expect(selected(page)).toHaveAttribute("data-cell", `${db.rows[0].id}:title`);

    // Tab moves right (and wraps), Shift+Tab moves left.
    await page.keyboard.press("Tab");
    await expect(selected(page)).toHaveAttribute("data-cell", `${db.rows[0].id}:status`);
    await page.keyboard.press("Shift+Tab");
    await expect(selected(page)).toHaveAttribute("data-cell", `${db.rows[0].id}:title`);

    // Enter edits, Enter commits and keeps the selection.
    await page.keyboard.press("Enter");
    await expect(page.locator(".lit-db-textpop textarea")).toBeFocused();
    await page.keyboard.type(" (edited)");
    await page.keyboard.press("Enter");
    await expect(cell(page, "Alpha task (edited)", "title")).toBeVisible();
    await expect(selected(page)).toHaveAttribute("data-cell", `${db.rows[0].id}:title`);

    // Typing on a selected cell replaces its value.
    for (let i = 0; i < 7; i++) await page.keyboard.press("ArrowRight"); // -> notes
    await expect(selected(page)).toHaveAttribute("data-cell", `${db.rows[0].id}:notes`);
    await page.keyboard.type("typed");
    await expect(page.locator(".lit-db-textpop textarea")).toHaveValue("typed");
    // Tab commits and moves to the next cell.
    await page.keyboard.press("Tab");
    await expect(cell(page, "Alpha task (edited)", "notes")).toHaveText("typed");
    await expect(selected(page)).toHaveAttribute("data-cell", `${db.rows[0].id}:link`);

    // Typing on a select cell opens the picker with the query.
    for (let i = 0; i < 6; i++) await page.keyboard.press("ArrowLeft"); // -> priority
    await expect(selected(page)).toHaveAttribute("data-cell", `${db.rows[0].id}:priority`);
    await page.keyboard.type("Lo");
    await expect(page.locator(".lit-db-pickinput")).toHaveValue("Lo");
    await page.keyboard.press("Enter");
    await expect(cell(page, "Alpha task (edited)", "priority")).toHaveText("Low");
    await expect(selected(page)).toHaveAttribute("data-cell", `${db.rows[0].id}:priority`);

    // Typing on a date cell starts the date field with it.
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ArrowRight"); // due
    await page.keyboard.type("2");
    await expect(page.locator(".lit-db-datefield-input").first()).toHaveValue("2");
    await page.keyboard.press("Escape");
    await expect(selected(page)).toHaveAttribute("data-cell", `${db.rows[0].id}:due`);
    await page.keyboard.press("ArrowLeft");
    await page.keyboard.press("ArrowLeft"); // back to priority

    // Delete clears the value.
    await page.keyboard.press("Backspace");
    await expect(cell(page, "Alpha task (edited)", "priority")).toHaveText("");
    await page.keyboard.press("ArrowRight"); // tags
    await page.keyboard.press("Delete");
    await expect(cell(page, "Alpha task (edited)", "tags").locator(".lit-db-tag")).toHaveCount(0);

    // Space toggles a checkbox.
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ArrowRight"); // done
    await expect(selected(page)).toHaveAttribute("data-cell", `${db.rows[0].id}:done`);
    await page.keyboard.press(" ");
    await expect(cell(page, "Alpha task (edited)", "done").locator(".lit-db-checkbox")).toHaveClass(/lit-checked/);

    // Esc clears the selection.
    await page.keyboard.press("Escape");
    await expect(selected(page)).toHaveCount(0);

    await expect
      .poll(async () => {
        const r = await rowByTitle(page, db.id, "Alpha task (edited)");
        return r && [r.props.notes, r.props.priority ?? null, r.props.tags, r.props.done, r.props.due];
      })
      .toEqual(["typed", null, [], true, { start: dayInMonth(5) }]);
  });

  test("dragging a row reorders it and persists", { tag: "@browsers" }, async ({ user: page }) => {
    const db = await makeDb(page);
    await openDb(page, db);
    expect(await tableTitles(page)).toEqual(["Alpha task", "Beta task", "Gamma task"]);
    await row(page, "Gamma task").hover();
    const top = (await row(page, "Alpha task").boundingBox())!;
    await row(page, "Gamma task").locator(".lit-db-handle").dragTo(row(page, "Alpha task"), { targetPosition: { x: 100, y: 5 } });
    await expect.poll(() => tableTitles(page)).toEqual(["Gamma task", "Alpha task", "Beta task"]);
    expect(top).toBeTruthy();
    await expect.poll(async () => (await rowsOf(page, db.id)).rows.map((r) => r.title)).toEqual(["Gamma task", "Alpha task", "Beta task"]);
    await page.reload();
    await expect.poll(() => tableTitles(page)).toEqual(["Gamma task", "Alpha task", "Beta task"]);
  });

  test("new rows from the table, gutter + and row menu", async ({ user: page }) => {
    const db = await makeDb(page);
    await openDb(page, db);
    await page.locator(".lit-db-newrow").click();
    await expect(page.locator(".lit-db-textpop textarea")).toBeFocused();
    await page.keyboard.type("From new row");
    await page.keyboard.press("Enter");
    await expect(page.locator(".lit-db-tr")).toHaveCount(4);
    await expect.poll(() => tableTitles(page)).toEqual(["Alpha task", "Beta task", "Gamma task", "From new row"]);

    // + in the gutter inserts below.
    await row(page, "Alpha task").hover();
    await row(page, "Alpha task").locator(".lit-db-gutter-btn").click();
    await page.keyboard.type("Inserted");
    await page.keyboard.press("Enter");
    await expect.poll(() => tableTitles(page)).toEqual(["Alpha task", "Inserted", "Beta task", "Gamma task", "From new row"]);

    // Row menu: duplicate and delete.
    await row(page, "Beta task").hover();
    await row(page, "Beta task").locator(".lit-db-handle").click();
    await popover(page).getByRole("button", { name: /^Duplicate/ }).click();
    await expect(page.locator(".lit-db-tr")).toHaveCount(6);
    await row(page, "Inserted").hover();
    await row(page, "Inserted").locator(".lit-db-handle").click();
    await popover(page).locator(".lit-menu-label", { hasText: /^Move to Trash$/ }).click();
    await expect(row(page, "Inserted")).toHaveCount(0);
    await page.reload();
    await expect(page.locator(".lit-db-tr")).toHaveCount(5);
    await expect(row(page, "Inserted")).toHaveCount(0);
  });
});

test.describe("database table: scrollbar, ranges, fill, row selection", () => {
  const rangeBox = (page: Page) => page.locator(".lit-db-range");
  /** The cell selection as the user sees it: one selected cell, or the range box's cells. */
  async function boxOf(page: Page, from: [string, string], to: [string, string]) {
    const a = (await cell(page, from[0], from[1]).boundingBox())!;
    const b = (await cell(page, to[0], to[1]).boundingBox())!;
    return { x: a.x, y: a.y, right: b.x + b.width, bottom: b.y + b.height };
  }
  async function expectRange(page: Page, from: [string, string], to: [string, string]) {
    const want = await boxOf(page, from, to);
    await expect(rangeBox(page)).toBeVisible();
    const got = (await rangeBox(page).boundingBox())!;
    expect(Math.abs(got.x - want.x)).toBeLessThan(2);
    expect(Math.abs(got.y - want.y)).toBeLessThan(2);
    expect(Math.abs(got.x + got.width - want.right)).toBeLessThan(2);
    expect(Math.abs(got.y + got.height - want.bottom)).toBeLessThan(3);
  }
  /** Select one cell with the keyboard-friendly path: click (opens the editor), then Esc. */
  async function pick(page: Page, title: string, prop: string) {
    if (prop === "title") return selectTitle(page, title);
    await cell(page, title, prop).click();
    await page.keyboard.press("Escape");
    await expect(page.locator(".lit-popover")).toHaveCount(0);
    await expect(selected(page)).toHaveAttribute("data-cell", new RegExp(`:${prop}$`));
  }
  // The system clipboard through real Cmd+C / Cmd+V in a scratch text field (works in every browser,
  // no clipboard permissions needed). Focus goes back to the table afterwards.
  async function scratch(page: Page, value: string, key: "c" | "v") {
    const mod = await modKey(page);
    await page.evaluate((v) => {
      const ta = document.createElement("textarea");
      ta.id = "e2e-scratch";
      ta.value = v;
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
    }, value);
    await page.keyboard.press(`${mod}+${key}`);
    const out = await page.evaluate(() => {
      const ta = document.getElementById("e2e-scratch") as HTMLTextAreaElement;
      const v = ta.value;
      ta.remove();
      return v;
    });
    await page.locator(".lit-db-table-outer").focus();
    return out;
  }
  const readClipboard = (page: Page) => scratch(page, "", "v");
  const writeClipboard = (page: Page, text: string) => scratch(page, text, "c");

  test("the horizontal scrollbar sticks to the bottom of the window and scrolls with the table", { tag: "@browsers" }, async ({ user: page }) => {
    const db = await makeDb(page);
    for (let i = 0; i < 30; i++) await api(page, "POST", "pages", { parentId: db.id, title: `Filler ${i}` });
    await openDb(page, db);
    await expect(page.locator(".lit-db-tr")).toHaveCount(33);
    const bar = page.locator(".lit-db-hscroll");
    const body = page.locator(".lit-db-table-scroll");
    const scroller = page.locator(".lit-scroller");

    // The table is taller than the window: the bar sits at the window's bottom edge, not under the last row.
    await expect(bar).toBeVisible();
    await expect(page.locator(".lit-db-newrow")).not.toBeInViewport();
    const sb = (await scroller.boundingBox())!;
    const bb = (await bar.boundingBox())!;
    expect(Math.abs(bb.y + bb.height - (sb.y + sb.height))).toBeLessThan(2);
    expect(bb.height).toBeGreaterThan(5);
    // The table's own scrollbar is hidden (it would sit under the last row).
    expect(await body.evaluate((el) => el.offsetHeight - el.clientHeight)).toBe(0);
    // Same scroll range as the table.
    const [bw, tw] = await Promise.all([
      bar.evaluate((el) => el.scrollWidth - el.clientWidth),
      body.evaluate((el) => el.scrollWidth - el.clientWidth),
    ]);
    expect(bw).toBeGreaterThan(300);
    expect(Math.abs(bw - tw)).toBeLessThan(2);

    // Scrolling the bar scrolls the table and its header; scrolling the table moves the bar.
    await bar.evaluate((el) => (el.scrollLeft = 400));
    await expect.poll(() => body.evaluate((el) => el.scrollLeft)).toBe(400);
    await expect.poll(() => page.locator(".lit-db-thead").evaluate((el) => el.style.transform)).toBe("translateX(-400px)");
    await body.evaluate((el) => (el.scrollLeft = 120));
    await expect.poll(() => bar.evaluate((el) => el.scrollLeft)).toBe(120);
    // Real input on the bar (it is on screen without scrolling down) scrolls the table.
    const box = (await bar.boundingBox())!;
    await page.mouse.move(box.x + 60, box.y + box.height / 2);
    await page.mouse.wheel(250, 0);
    await expect.poll(() => body.evaluate((el) => el.scrollLeft)).toBeGreaterThan(300);

    // Scrolling down keeps the header at the top. Scrolling sideways keeps frozen columns in place.
    await scroller.evaluate((el) => (el.scrollTop = 900));
    await expect.poll(async () => Math.abs((await page.locator(".lit-db-thead-sticky").boundingBox())!.y - sb.y)).toBeLessThan(2);
    await scroller.evaluate((el) => (el.scrollTop = 0));
    await body.evaluate((el) => (el.scrollLeft = 0));
    const freeze = async (freezeTo?: string) => {
      const { views } = (await rowsOf(page, db.id)).schema;
      await api(page, "PATCH", `databases/${db.id}`, { views: views.map((v: any) => (v.id === db.views.table ? { ...v, freezeTo } : v)) });
    };
    await freeze("priority");
    await expect(page.locator(".lit-db-th.lit-frozen")).toHaveCount(3);
    const frozen = [cell(page, "Alpha task", "priority"), page.locator(".lit-db-th", { hasText: "Priority" })];
    const left = async () => Promise.all(frozen.map(async (el) => Math.round((await el.boundingBox())!.x)));
    const before = await left();
    await body.evaluate((el) => (el.scrollLeft = 400));
    await expect.poll(async () => (await cell(page, "Alpha task", "tags").boundingBox())!.x).toBeLessThan(before[0]);
    expect(await left()).toEqual(before);
    await freeze();
    await expect(page.locator(".lit-db-th.lit-frozen")).toHaveCount(0);

    // Scrolled to the end of the table, the bar rests right under it.
    await scroller.evaluate((el) => (el.scrollTop = el.scrollHeight));
    const foot = (await page.locator(".lit-db-tfoot").boundingBox())!;
    const end = (await bar.boundingBox())!;
    expect(end.y).toBeGreaterThanOrEqual(foot.y + foot.height - 1);
    expect(end.y - (foot.y + foot.height)).toBeLessThan(16);

    // A table that fits has no bar.
    const all = (await rowsOf(page, db.id)).schema.properties.map((p) => p.id).filter((id) => id !== "title" && id !== "status");
    const views = (await rowsOf(page, db.id)).schema.views.map((v: any) => (v.id === db.views.table ? { ...v, hidden: all } : v));
    await api(page, "PATCH", `databases/${db.id}`, { views });
    await expect(page.locator(".lit-db-th")).toHaveCount(3, { timeout: 4000 });
    await expect(bar).toBeHidden();
  });

  test("Shift+arrows, Shift+click and dragging select ranges; copy, paste and Delete work on them", { tag: "@browsers" }, async ({ user: page }) => {
    const db = await makeDb(page);
    await api(page, "PATCH", `pages/${db.rows[0].id}`, { props: { notes: "First note" } });
    await openDb(page, db);
    const mod = await modKey(page);

    // Shift+arrows grow the range from the active cell.
    await pick(page, "Alpha task", "title");
    await page.keyboard.press("Shift+ArrowDown");
    await page.keyboard.press("Shift+ArrowRight");
    await expectRange(page, ["Alpha task", "title"], ["Beta task", "status"]);
    await expect(selected(page)).toHaveCount(0); // the range box replaces the single-cell outline

    // Copy: tab-separated, what the cells show.
    await page.keyboard.press(`${mod}+c`);
    await expect(page.locator(".lit-db-table-outer")).toBeFocused();
    expect(await readClipboard(page)).toBe("Alpha task\tNot started\nBeta task\tIn progress");

    // Shift+Arrow back shrinks it; Cmd+Shift+Down goes to the last row.
    await page.keyboard.press("Shift+ArrowLeft");
    await expectRange(page, ["Alpha task", "title"], ["Beta task", "title"]);
    await page.keyboard.press(`${mod}+Shift+ArrowDown`);
    await expectRange(page, ["Alpha task", "title"], ["Gamma task", "title"]);
    // A plain arrow collapses it.
    await page.keyboard.press("ArrowRight");
    await expect(rangeBox(page)).toHaveCount(0);
    await expect(selected(page)).toHaveAttribute("data-cell", `${db.rows[0].id}:status`);

    // Shift+click extends from the active cell without opening an editor.
    await cell(page, "Gamma task", "priority").click({ modifiers: ["Shift"] });
    await expectRange(page, ["Alpha task", "status"], ["Gamma task", "priority"]);
    await expect(page.locator(".lit-popover")).toHaveCount(0);

    // Dragging across cells selects them, without opening an editor.
    await cell(page, "Beta task", "link").scrollIntoViewIfNeeded();
    const from = (await cell(page, "Alpha task", "notes").boundingBox())!;
    const to = (await cell(page, "Beta task", "link").boundingBox())!;
    await page.mouse.move(from.x + 20, from.y + 10);
    await page.mouse.down();
    await page.mouse.move(to.x + 20, to.y + 10, { steps: 6 });
    await page.mouse.up();
    await expectRange(page, ["Alpha task", "notes"], ["Beta task", "link"]);
    await expect(page.locator(".lit-popover")).toHaveCount(0);

    // Paste one value into a range: every cell gets it.
    await writeClipboard(page, "https://example.com");
    await page.keyboard.press(`${mod}+v`);
    await expect(cell(page, "Beta task", "notes")).toHaveText("https://example.com");
    await expect(cell(page, "Alpha task", "link")).toContainText("example.com");
    await expect.poll(async () => (await rowByTitle(page, db.id, "Beta task"))?.props.link).toBe("https://example.com");

    // Paste a grid from the active cell: values are parsed per property type; unknown options are
    // created, and lines past the last row become new rows.
    await pick(page, "Alpha task", "priority");
    await writeClipboard(page, "Low\tDesign, Research\n\"Medium\"\tEngineering\nHigh\t\nLow\tDesign");
    await page.keyboard.press(`${mod}+v`);
    await expect(page.locator(".lit-db-tr")).toHaveCount(4);
    await expectRange(page, ["Alpha task", "priority"], ["Untitled", "tags"]);
    await expect.poll(async () => {
      const d = await rowsOf(page, db.id);
      const name = (prop: string, id: string) => d.schema.properties.find((p) => p.id === prop)!.options!.find((o) => o.id === id)?.name;
      return d.rows.map((r) => [r.title, name("priority", r.props.priority), (r.props.tags ?? []).map((t: string) => name("tags", t))]);
    }).toEqual([
      ["Alpha task", "Low", ["Design", "Research"]],
      ["Beta task", "Medium", ["Engineering"]],
      ["Gamma task", "High", []],
      ["", "Low", ["Design"]],
    ]);
    await expect(cell(page, "Beta task", "priority")).toHaveText("Medium");

    // Delete clears every cell of the range (one request for all rows).
    const batch: string[] = [];
    page.on("request", (r) => r.method() === "PATCH" && batch.push(r.url()));
    await page.keyboard.press("Delete");
    await expect(cell(page, "Alpha task", "priority")).toHaveText("");
    await expect(cell(page, "Gamma task", "tags").locator(".lit-db-tag")).toHaveCount(0);
    await expect.poll(async () => (await rowsOf(page, db.id)).rows.map((r) => [r.props.priority ?? null, r.props.tags ?? []])).toEqual([
      [null, []],
      [null, []],
      [null, []],
      [null, []],
    ]);
    expect(batch.filter((u) => u.endsWith(`/api/databases/${db.id}/rows`))).toHaveLength(1);

    // Cut = copy + clear.
    await pick(page, "Alpha task", "notes");
    await page.keyboard.press(`${mod}+x`);
    await expect(cell(page, "Alpha task", "notes")).toHaveText("");
    expect(await readClipboard(page)).toBe("https://example.com");

    // Ticked rows copy as whole rows, and only those.
    for (const title of ["Alpha task", "Gamma task"]) {
      await row(page, title).hover();
      await row(page, title).locator(".lit-db-rowcheck").click();
    }
    await page.keyboard.press(`${mod}+c`);
    expect((await readClipboard(page)).trim().split(/\r?\n/).map((line) => line.split("\t")[0])).toEqual(["Alpha task", "Gamma task"]);
  });

  test("Cmd+D fills down and Cmd+R fills right, across property types", async ({ user: page }) => {
    const db = await makeDb(page);
    await api(page, "PATCH", `pages/${db.rows[0].id}`, { props: { notes: "Spec", link: "" } });
    await openDb(page, db);
    const mod = await modKey(page);

    // Fill down a block: the first row's values go into the rows below, column by column.
    await pick(page, "Alpha task", "status");
    await page.keyboard.press("Shift+ArrowRight");
    await page.keyboard.press(`${mod}+Shift+ArrowDown`);
    await page.keyboard.press(`${mod}+d`);
    await expect(cell(page, "Gamma task", "status")).toHaveText("Not started");
    await expect(cell(page, "Beta task", "priority")).toHaveText("High");
    await expect.poll(async () => (await rowsOf(page, db.id)).rows.map((r) => [r.props.status, r.props.priority])).toEqual([
      [O.todo.id, O.high.id],
      [O.todo.id, O.high.id],
      [O.todo.id, O.high.id],
    ]);
    // The title fills too.
    await pick(page, "Alpha task", "title");
    await page.keyboard.press("Shift+ArrowDown");
    await page.keyboard.press(`${mod}+d`);
    await expect(page.locator(".lit-db-tbody .lit-db-title-text")).toHaveText(["Alpha task", "Alpha task", "Gamma task"]);
    const first = page.locator(".lit-db-tr").first();

    // One cell: Cmd+D copies the cell above it.
    await pick(page, "Gamma task", "estimate");
    await page.keyboard.press(`${mod}+d`);
    await expect.poll(async () => (await rowsOf(page, db.id)).rows[2].props.estimate).toBe(1);

    // Fill right: the left column's value goes into the columns to its right, converted by type.
    // Select -> multi-select creates the option by name; text -> URL copies the text.
    await pick(page, "Gamma task", "priority");
    await page.keyboard.press("Shift+ArrowRight");
    await page.keyboard.press(`${mod}+r`);
    await expect(cell(page, "Gamma task", "tags").locator(".lit-db-tag")).toHaveText(["High"]);
    await expect.poll(async () => {
      const d = await rowsOf(page, db.id);
      const tags = d.schema.properties.find((p) => p.id === "tags")!.options!;
      return (d.rows[2].props.tags as string[]).map((id) => tags.find((o) => o.id === id)?.name);
    }).toEqual(["High"]);
    const d = await rowsOf(page, db.id);
    expect(d.schema.properties.find((p) => p.id === "tags")!.options!.map((o) => o.name)).toEqual(["Design", "Engineering", "High"]);
    // One cell: Cmd+R copies the cell to its left.
    await first.locator('[data-cell$=":link"]').click();
    await page.keyboard.press("Escape");
    await page.keyboard.press(`${mod}+r`);
    await expect.poll(async () => (await rowsOf(page, db.id)).rows[0].props.link).toBe("Spec");
    // Nothing to fill from: no change, no error.
    await first.locator('[data-cell$=":title"]').click();
    await page.keyboard.press("Escape");
    await page.keyboard.press(`${mod}+r`);
    await page.keyboard.press(`${mod}+ArrowUp`);
    await page.keyboard.press(`${mod}+d`);
    await expect(page.locator(".lit-db-tbody .lit-db-title-text").first()).toHaveText("Alpha task");
  });

});

test.describe("side peek and row pages", () => {
  test("OPEN shows the row in a side peek; edits persist; expand to full page", async ({ user: page }) => {
    const db = await makeDb(page);
    await openDb(page, db);
    await row(page, "Beta task").hover();
    await row(page, "Beta task").locator(".lit-db-title-text").click();
    const peek = page.locator(".lit-db-peek");
    await expect(peek).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`[?&]p=${db.rows[1].id}`));
    await expect(peek.locator(".lit-db-peek-title")).toHaveValue("Beta task");
    await expect(peek.locator(".lit-db-rowprop", { hasText: "Status" })).toContainText("In progress");
    // Peek is a right-side panel, the table stays visible.
    await expect.poll(async () => Math.round(((await peek.boundingBox())?.x ?? 0) + ((await peek.boundingBox())?.width ?? 0))).toBe(1440); // after the slide-in
    expect((await peek.boundingBox())!.width).toBe(720);
    await expect(peek.locator(".lit-db-peek-title")).toBeFocused();
    await expect(page.locator(".lit-db-table-outer")).toBeVisible();

    // Edit the title in the peek: the table updates live.
    await peek.locator(".lit-db-peek-title").fill("Beta renamed");
    await expect(cell(page, "Beta renamed", "title")).toBeVisible();
    // Edit a property in the peek.
    await peek.locator(".lit-db-rowprop", { hasText: "Priority" }).locator(".lit-db-rowprop-value").click();
    await popover(page).locator(".lit-db-pickrow", { hasText: "High" }).click();
    await expect(cell(page, "Beta renamed", "priority")).toHaveText("High");
    // Write page content in the peek editor.
    const ed = peek.locator(".lit-editor:not(.lit-loading) .bn-editor");
    await expect(ed).toBeVisible();
    await ed.click();
    await page.keyboard.type("Notes written in the peek.");
    await page.waitForTimeout(1500); // content save debounce

    // Next / previous page buttons walk the rows in view order.
    await peek.getByTitle("Next page").click();
    await expect(peek.locator(".lit-db-peek-title")).toHaveValue("Gamma task");
    await expect(peek.getByTitle("Next page")).toBeDisabled();
    await peek.getByTitle("Previous page").click();
    await expect(peek.locator(".lit-db-peek-title")).toHaveValue("Beta renamed");
    // Ctrl+Shift+J moves to the next row and Ctrl+Shift+K to the previous one.
    await page.keyboard.press("Control+Shift+J");
    await expect(peek.locator(".lit-db-peek-title")).toHaveValue("Gamma task");
    await page.keyboard.press("Control+Shift+K");
    await expect(peek.locator(".lit-db-peek-title")).toHaveValue("Beta renamed");

    // With the right half covered, switch rows from the visible title cell.
    await cell(page, "Alpha task", "title").hover();
    await row(page, "Alpha task").locator(".lit-db-title-text").click();
    await expect(peek.locator(".lit-db-peek-title")).toHaveValue("Alpha task");

    // Esc leaves the focused title, then closes the panel.
    await expect(peek.locator(".lit-db-peek-title")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(peek).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(peek).toHaveCount(0);
    await expect(page).not.toHaveURL(/\?p=/);

    // Reload with the peek open keeps it open; expand opens the full page with properties and content.
    await page.goto(`/p/${db.id}?p=${db.rows[1].id}`);
    await expect(peek.locator(".lit-db-peek-title")).toHaveValue("Beta renamed");
    await expect(peek.locator(".bn-editor")).toContainText("Notes written in the peek.");
    await peek.getByTitle("Open as full page").click();
    await expect(page).toHaveURL(pageRoute(db.rows[1].id));
    await expect(page.locator(".lit-db-peek")).toHaveCount(0);
    await expect(page.locator(".lit-title")).toHaveValue("Beta renamed");
    await expect(page.locator(".lit-db-rowprops .lit-db-rowprop", { hasText: "Priority" })).toContainText("High");
    await expect(page.locator(".lit-editor .bn-editor")).toContainText("Notes written in the peek.");

    // Row page properties are editable on the full page too.
    await page.locator(".lit-db-rowprop", { hasText: "Estimate" }).locator(".lit-db-rowprop-value").click();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.type("42");
    await page.keyboard.press("Enter");
    await expect(page.locator(".lit-db-rowprop", { hasText: "Estimate" })).toContainText("42");
    await expect.poll(async () => (await rowByTitle(page, db.id, "Beta renamed"))?.props.estimate).toBe(42);
  });

  test("clicking cards, list rows, gallery cards and calendar items opens the peek", async ({ user: page }) => {
    const db = await makeDb(page);
    for (const [view, sel] of [
      ["board", ".lit-db-card"],
      ["list", ".lit-db-listrow"],
      ["gallery", ".lit-db-gcard"],
      ["calendar", ".lit-db-cal-item"],
    ] as const) {
      await openDb(page, db, view);
      await page.locator(sel, { hasText: "Gamma task" }).first().click();
      await expect(page.locator(".lit-db-peek .lit-db-peek-title")).toHaveValue("Gamma task");
      await page.locator(".lit-db-peek").getByTitle("Close (Esc)").click();
      await expect(page.locator(".lit-db-peek")).toHaveCount(0);
    }
  });
});

test.describe("database board", () => {
  test("groups by status, drags cards between columns, adds groups and cards @smoke", { tag: "@browsers" }, async ({ user: page }) => {
    const db = await makeDb(page);
    await openDb(page, db, "board");
    const col = (name: string) => page.locator(".lit-db-col", { has: page.locator(".lit-db-col-head", { hasText: name }) });
    await expect(col("Not started").locator(".lit-db-card")).toHaveText([/Alpha task/]);
    await expect(col("In progress").locator(".lit-db-card")).toHaveText([/Beta task/]);
    await expect(col("In progress").locator(".lit-db-col-count")).toHaveText("1");

    await page.locator(".lit-db-card", { hasText: "Alpha task" }).dragTo(col("Done").locator(".lit-db-col-body"));
    await expect(col("Done").locator(".lit-db-card")).toHaveCount(2);
    await expect(col("Not started").locator(".lit-db-card")).toHaveCount(0);
    await expect.poll(async () => (await rowByTitle(page, db.id, "Alpha task"))?.props.status).toBe(O.done.id);

    // Drop above another card in the same column orders it.
    await page.locator(".lit-db-card", { hasText: "Alpha task" }).dragTo(col("Done").locator(".lit-db-card", { hasText: "Gamma task" }), {
      targetPosition: { x: 50, y: 4 },
    });
    await expect(col("Done").locator(".lit-db-card")).toHaveText([/Alpha task/, /Gamma task/]);

    // New card in a column.
    await col("In progress").locator(".lit-db-col-new").click();
    await page.keyboard.type("Card from board");
    await page.keyboard.press("Enter");
    await expect(col("In progress").locator(".lit-db-card")).toHaveCount(2);
    await expect.poll(async () => (await rowByTitle(page, db.id, "Card from board"))?.props.status).toBe(O.doing.id);

    // Reorder columns by dragging a column header: the view keeps its own order, the options stay.
    await col("Done").locator(".lit-db-col-head").dragTo(col("Not started").locator(".lit-db-col-head"), { targetPosition: { x: 4, y: 10 } });
    await expect(page.locator(".lit-db-col-head .lit-db-tag-text")).toHaveText(["Done", "Not started", "In progress"]);
    await saveRules(page);
    await expect.poll(async () => (await viewOf(page, db.id, db.views.board)).groupOrder).toEqual([O.done.id, O.todo.id, O.doing.id]);
    expect((await rowsOf(page, db.id)).schema.properties.find((p) => p.id === "status")?.options?.map((o) => o.name)).toEqual(["Not started", "In progress", "Done"]);

    // Add a group.
    await page.getByText("Add group").click();
    await page.keyboard.type("Blocked");
    await page.keyboard.press("Enter");
    await expect(col("Blocked")).toBeVisible();

    await page.reload();
    await expect(col("Done").locator(".lit-db-card")).toHaveText([/Alpha task/, /Gamma task/]);
    await expect(page.locator(".lit-db-col-head .lit-db-tag-text")).toHaveText(["Done", "Not started", "In progress", "Blocked"]);
    await expect(col("In progress").locator(".lit-db-card")).toHaveCount(2);
  });
});

test.describe("database list, gallery, calendar", () => {
  test("calendar shows rows on their day, drags to another day, creates on a day", async ({ user: page }) => {
    const db = await makeDb(page);
    await openDb(page, db, "calendar");
    const day = (n: number) => page.locator(`.lit-db-cal-day[data-day="${dayInMonth(n)}"]`);
    // Items are bars over the days they cover (not inside a day's cell).
    const items = (n: number) => page.locator(`.lit-db-cal-item[data-days~="${dayInMonth(n)}"] .lit-db-cal-item-title`);
    await expect(items(5)).toHaveText(["Alpha task"]);
    await expect(items(12)).toHaveText(["Beta task"]);
    await expect(page.locator(".lit-db-cal-title")).toHaveText(now.toLocaleDateString("en-US", { month: "long", year: "numeric" }));

    await items(5).dragTo(day(9));
    await expect(items(9)).toHaveText(["Alpha task"]);
    await expect.poll(async () => (await rowByTitle(page, db.id, "Alpha task"))?.props.due).toEqual({ start: dayInMonth(9) });

    await day(22).hover();
    await day(22).locator(".lit-db-cal-add").click();
    await page.keyboard.type("Calendar event");
    await page.keyboard.press("Enter");
    await expect(items(22)).toHaveText(["Calendar event"]);

    // Month navigation.
    await page.getByTitle("Next month").click();
    await expect(day(9)).toHaveCount(0);
    await page.locator(".lit-db-cal-today").click();
    await expect(day(9)).toBeVisible();

    await page.reload();
    await expect(items(9)).toHaveText(["Alpha task"]);
    await expect(items(22)).toHaveText(["Calendar event"]);
  });
});

test.describe("views, filters, sorts, search", () => {
  test("filter chips, multi-sort and search", async ({ user: page }) => {
    const db = await makeDb(page);
    await openDb(page, db);

    // Filter: Priority is High.
    await page.locator(".lit-db-tools").getByTitle("Filter", { exact: true }).click();
    await popover(page).getByRole("button", { name: "Priority" }).click();
    await popover(page).locator(".lit-db-pickrow", { hasText: "High" }).click();
    await page.keyboard.press("Escape");
    await expect.poll(() => tableTitles(page)).toEqual(["Alpha task", "Gamma task"]);
    await expect(page.locator(".lit-db-chip", { hasText: "Priority" })).toContainText("High");

    // A new row in a filtered view gets the filter's value so it stays visible.
    await page.locator(".lit-db-newrow").click();
    await page.keyboard.type("Filtered new");
    await page.keyboard.press("Enter");
    await expect.poll(() => tableTitles(page)).toEqual(["Alpha task", "Gamma task", "Filtered new"]);
    await expect.poll(async () => (await rowByTitle(page, db.id, "Filtered new"))?.props.priority).toBe(O.high.id);

    // Text filter: Name contains "gam".
    await page.locator(".lit-db-chip-add").click();
    await popover(page).getByRole("button", { name: "Name" }).click();
    await popover(page).locator("input.lit-input").fill("gam");
    await page.keyboard.press("Escape");
    await expect.poll(() => tableTitles(page)).toEqual(["Gamma task"]);
    await saveRules(page);
    await page.reload();
    await expect.poll(() => tableTitles(page)).toEqual(["Gamma task"]);

    // Remove both filters.
    for (let i = 0; i < 2; i++) {
      await page.locator(".lit-db-filterbar .lit-db-chip:not(.lit-db-chip-add)").first().click();
      await popover(page).getByTitle("More actions").click();
      await popover(page).getByRole("button", { name: "Delete filter" }).click();
    }
    await expect.poll(() => tableTitles(page)).toEqual(["Alpha task", "Beta task", "Gamma task", "Filtered new"]);

    // Multi-sort: Priority asc, then Estimate desc.
    await page.locator(".lit-db-tools").getByTitle("Sort", { exact: true }).click();
    await popover(page).getByRole("button", { name: "Priority" }).click();
    await popover(page).getByText("Add sort").click();
    await page.locator(".lit-popover").last().getByRole("button", { name: "Estimate" }).click();
    await page.locator(".lit-db-sortrow").nth(1).getByRole("button", { name: "Sort direction" }).click();
    await popover(page).getByRole("button", { name: "Descending" }).click();
    await page.keyboard.press("Escape");
    await expect.poll(() => tableTitles(page)).toEqual(["Gamma task", "Alpha task", "Filtered new", "Beta task"]);
    await expect(page.locator(".lit-db-chip").first()).toContainText("2 sorts");
    await saveRules(page);
    await page.reload();
    await expect.poll(() => tableTitles(page)).toEqual(["Gamma task", "Alpha task", "Filtered new", "Beta task"]);

    // Search.
    await page.locator(".lit-db-tools").getByTitle("Search").click();
    await page.keyboard.type("beta");
    await expect.poll(() => tableTitles(page)).toEqual(["Beta task"]);
    await page.keyboard.press("Escape");
    await expect.poll(() => tableTitles(page)).toHaveLength(4);
  });
});

test.describe("database collaboration", () => {
  test("a second user sees cell edits, new rows, schema and view changes live @smoke", async ({ browser }) => {
    const a = await signIn(browser, "Ann Tables");
    const b = await signIn(browser, "Ben Tables");
    const db = await makeDb(a);
    await openDb(a, db);
    await openDb(b, db);

    // Cell edit.
    await cell(a, "Alpha task", "notes").click();
    await a.keyboard.type("Live text");
    await a.keyboard.press("Enter");
    await expect(cell(b, "Alpha task", "notes")).toHaveText("Live text", { timeout: 4000 });

    // Select edit.
    await cell(a, "Beta task", "status").click();
    await popover(a).locator(".lit-db-pickrow", { hasText: "Done" }).click();
    await expect(cell(b, "Beta task", "status")).toHaveText("Done", { timeout: 4000 });

    // New row.
    await a.locator(".lit-db-newrow").click();
    await a.keyboard.type("Row from Ann");
    await a.keyboard.press("Enter");
    await expect(cell(b, "Row from Ann", "title")).toBeVisible({ timeout: 4000 });

    // Schema: rename a property.
    await a.locator(".lit-db-th", { hasText: "Estimate" }).click();
    await popover(a).locator(".lit-db-name-row input").fill("Points");
    await popover(a).locator(".lit-db-name-row input").press("Enter");
    await expect(b.locator(".lit-db-th", { hasText: "Points" })).toBeVisible({ timeout: 4000 });

    // Row reorder by B shows for A.
    await row(b, "Gamma task").hover();
    await row(b, "Gamma task").locator(".lit-db-handle").dragTo(row(b, "Alpha task"), { targetPosition: { x: 100, y: 5 } });
    await expect.poll(() => tableTitles(a), { timeout: 4000 }).toEqual(["Gamma task", "Alpha task", "Beta task", "Row from Ann"]);

    // Deleting a row by B, while A has it open in the peek, closes A's peek.
    await row(a, "Row from Ann").hover();
    await row(a, "Row from Ann").locator(".lit-db-title-text").click();
    await expect(a.locator(".lit-db-peek")).toBeVisible();
    await row(b, "Row from Ann").hover();
    await row(b, "Row from Ann").locator(".lit-db-handle").click();
    await popover(b).locator(".lit-menu-label", { hasText: /^Move to Trash$/ }).click();
    await expect(a.locator(".lit-db-peek")).toHaveCount(0, { timeout: 4000 });
    await expect(row(a, "Row from Ann")).toHaveCount(0);

    // A new view appears for B.
    await a.locator(".lit-db-tab-add").click();
    await popover(a).getByRole("button", { name: "List" }).click();
    await expect(b.locator(".lit-db-tab", { hasText: "List 1" })).toBeVisible({ timeout: 4000 });

    expect(pageErrors(a)).toEqual([]);
    expect(pageErrors(b)).toEqual([]);
    await a.context().close();
    await b.context().close();
  });
});

test.describe("database performance", () => {
  // Compare the same pixel count on all runners. At 2x, Desktop Safari's
  // software renderer in CI paints four times as many pixels as the others.
  test.use({ deviceScaleFactor: 1 });

  test("1,000 rows: fast first render, smooth scroll, quick interactions", async ({ user: page }) => {
    test.setTimeout(180_000);
    const db = await makeDb(page, { rows: 0 });
    const statuses = [O.todo.id, O.doing.id, O.done.id];
    const t0 = Date.now();
    for (let i = 0; i < 1000; i += 25) {
      await Promise.all(
        Array.from({ length: 25 }, (_, k) => {
          const n = i + k;
          return api(page, "POST", "pages", {
            parentId: db.id,
            title: `Row ${String(n).padStart(4, "0")}`,
            props: {
              status: statuses[n % 3],
              priority: n % 2 ? O.high.id : O.low.id,
              tags: n % 4 ? [O.design.id] : [O.design.id, O.eng.id],
              due: { start: dayInMonth((n % 27) + 1) },
              estimate: n % 13,
              done: n % 5 === 0,
              notes: `Some notes for row ${n}`,
            },
          });
        }),
      );
    }
    const createMs = Date.now() - t0;

    // Time to first render of the table (navigation start -> first row painted).
    await page.addInitScript(([id, vid]) => localStorage.setItem(`lit-db-view:${id}`, vid), [db.id, db.views.table] as const);
    const nav0 = Date.now();
    await page.goto(`/p/${db.id}`);
    await expect(page.locator(".lit-db-tr").first()).toBeVisible();
    const firstRowMs = Date.now() - nav0;
    await expect(page.locator(".lit-db-calc-value")).toHaveText("1000");
    const rendered = await page.locator(".lit-db-tr").count();
    expect(rendered).toBeLessThan(120); // virtualized

    // Scroll smoothness: scroll the whole table with the wheel and record frame times.
    await page.evaluate(() => {
      (window as any).__frames = [];
      let last = performance.now();
      const tick = (t: number) => {
        (window as any).__frames.push(t - last);
        last = t;
        if ((window as any).__frames.length < 100000) requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
    await page.mouse.move(700, 600);
    for (let i = 0; i < 120; i++) {
      await page.mouse.wheel(0, 300);
      await page.waitForTimeout(16);
    }
    const frames: number[] = await page.evaluate(() => (window as any).__frames.slice(2));
    const sorted = [...frames].sort((x, y) => x - y);
    const p95 = sorted[Math.floor(sorted.length * 0.95)];
    const worst = sorted[sorted.length - 1];
    const long = frames.filter((f) => f > 50).length;
    // The last rows are reachable and rendered.
    await page.locator(".lit-scroller").evaluate((el) => (el.scrollTop = el.scrollHeight));
    await expect(row(page, "Row 0999")).toBeVisible();

    // Interaction latency: click a cell -> editor visible; keyboard move -> selection moved.
    await page.locator(".lit-scroller").evaluate((el) => (el.scrollTop = 0));
    await expect(row(page, "Row 0003")).toBeVisible();
    const clickMs = await page.evaluate(async () => {
      const el = document.querySelector<HTMLElement>(".lit-db-tr:nth-child(4) [data-cell$=':notes']")!;
      const t = performance.now();
      el.click();
      while (!document.querySelector(".lit-db-textpop textarea")) await new Promise((r) => requestAnimationFrame(r));
      return performance.now() - t;
    });
    await page.keyboard.press("Escape");
    const keyMs = await page.evaluate(async () => {
      const before = document.querySelector(".lit-selected")?.getAttribute("data-cell");
      const t = performance.now();
      document.querySelector(".lit-db-table-outer")!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
      while (document.querySelector(".lit-selected")?.getAttribute("data-cell") === before) await new Promise((r) => requestAnimationFrame(r));
      return performance.now() - t;
    });
    // Holding ArrowDown through 200 rows keeps up and scrolls with the selection.
    const holdMs = await page.evaluate(async () => {
      const outer = document.querySelector(".lit-db-table-outer")!;
      const t = performance.now();
      for (let i = 0; i < 200; i++) {
        outer.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
        await new Promise((r) => requestAnimationFrame(r));
      }
      return (performance.now() - t) / 200;
    });
    await expect(selected(page)).toBeInViewport();

    // Typing into a cell.
    await page.keyboard.type("x");
    const typeMs = await page.evaluate(async () => {
      const ta = document.querySelector<HTMLTextAreaElement>(".lit-db-textpop textarea")!;
      const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
      const t = performance.now();
      setValue.call(ta, ta.value + "y");
      ta.dispatchEvent(new Event("input", { bubbles: true }));
      while (!ta.value.endsWith("y")) await new Promise((r) => requestAnimationFrame(r));
      await new Promise((r) => requestAnimationFrame(r));
      return performance.now() - t;
    });
    await page.keyboard.press("Escape");

    // Fill down across all 1,000 rows (Cmd+Shift+Down, then Cmd+D): applied at once, saved in one request.
    const mod = await modKey(page);
    await page.locator(".lit-scroller").evaluate((el) => (el.scrollTop = 0));
    await row(page, "Row 0000").locator('[data-cell$=":notes"]').click();
    await page.keyboard.press("Escape");
    await page.keyboard.press(`${mod}+Shift+ArrowDown`);
    await expect(page.locator(".lit-db-range")).toBeVisible();
    await page.locator(".lit-scroller").evaluate((el) => (el.scrollTop = 0));
    const fillReqs: string[] = [];
    const onReq = (r: import("@playwright/test").Request) => r.url().includes(`/api/databases/${db.id}`) && fillReqs.push(`${r.method()} ${r.url()}`);
    page.on("request", onReq);
    const f0 = Date.now();
    await page.keyboard.press(`${mod}+d`);
    await expect(row(page, "Row 0002").locator('[data-cell$=":notes"]')).toHaveText("Some notes for row 0");
    const fillShownMs = Date.now() - f0;
    await expect.poll(async () => (await rowsOf(page, db.id)).rows.filter((r) => r.props.notes !== "Some notes for row 0").length, { timeout: 15_000 }).toBe(0);
    const fillSavedMs = Date.now() - f0;
    page.off("request", onReq);
    expect(fillReqs.filter((r) => r.startsWith("PATCH"))).toEqual([`PATCH ${page.url().split("/p/")[0]}/api/databases/${db.id}/rows`]);
    await page.keyboard.press("Escape");

    // Board view with 1,000 cards.
    const b0 = Date.now();
    await page.locator(".lit-db-tab", { hasText: "Board" }).click();
    await expect(page.locator(".lit-db-card").first()).toBeVisible();
    const boardMs = Date.now() - b0;
    // Columns show 50 cards, then "Load more".
    const firstCol = page.locator(".lit-db-col").first();
    await expect(firstCol.locator(".lit-db-col-count")).toHaveText("334");
    await expect(firstCol.locator(".lit-db-card")).toHaveCount(50);
    await firstCol.locator(".lit-db-loadmore").click();
    await expect(firstCol.locator(".lit-db-card")).toHaveCount(100);
    // List view too.
    await page.locator(".lit-db-tab", { hasText: "List" }).click();
    await expect(page.locator(".lit-db-listrow")).toHaveCount(50);
    await page.locator(".lit-db-loadmore").click();
    await expect(page.locator(".lit-db-listrow")).toHaveCount(100);

    const report = {
      createRowsMs: createMs,
      tableFirstRowMs: firstRowMs,
      renderedRows: rendered,
      scrollFrames: frames.length,
      scrollP95FrameMs: Math.round(p95 * 10) / 10,
      scrollWorstFrameMs: Math.round(worst * 10) / 10,
      scrollFramesOver50ms: long,
      clickToEditorMs: Math.round(clickMs),
      arrowKeyMs: Math.round(keyMs),
      arrowKeyHoldPerStepMs: Math.round(holdMs * 10) / 10,
      typeMs: Math.round(typeMs),
      fillDown1000ShownMs: fillShownMs,
      fillDown1000SavedMs: fillSavedMs,
      boardSwitchMs: boardMs,
    };
    console.log("PERF", JSON.stringify(report));
    test.info().annotations.push({ type: "perf", description: JSON.stringify(report) });
    fs.mkdirSync(SHOTS, { recursive: true });
    fs.writeFileSync(`${SHOTS}/../perf.json`, JSON.stringify(report, null, 2));

    expect(firstRowMs).toBeLessThan(3000);
    expect(boardMs).toBeLessThan(3000);
    expect(fillShownMs).toBeLessThan(1000);
  });
});

test.describe("database live rows", () => {
  /** GETs of the whole database (`/api/databases/<id>`) made by a page, from now on. */
  function dbFetches(page: Page, dbId: string) {
    const list: string[] = [];
    page.on("request", (r) => {
      if (r.method() === "GET" && new URL(r.url()).pathname === `/api/databases/${dbId}`) list.push(r.url());
    });
    return list;
  }

  /** Two users with the same database open, past the initial load (and the socket's first refetch). */
  async function twoUsers(browser: import("@playwright/test").Browser, setup?: (a: Page, db: Db) => Promise<void>) {
    const a = await signIn(browser, "Ann Rows");
    const b = await signIn(browser, "Ben Rows");
    const db = await makeDb(a);
    await setup?.(a, db);
    await openDb(a, db);
    await openDb(b, db);
    await expect(row(a, "Alpha task")).toBeVisible();
    await expect(row(b, "Alpha task")).toBeVisible();
    await a.waitForTimeout(800);
    return { a, b, db, fetchesA: dbFetches(a, db.id), fetchesB: dbFetches(b, db.id) };
  }

  async function done(a: Page, b: Page) {
    expect(pageErrors(a)).toEqual([]);
    expect(pageErrors(b)).toEqual([]);
    await a.context().close();
    await b.context().close();
  }

  test("batch row update endpoint: one request, all rows live for the other user", async ({ browser }) => {
    const { a, b, db, fetchesA, fetchesB } = await twoUsers(browser);
    const [alpha, beta, gamma] = db.rows;
    const res = await api(a, "PATCH", `databases/${db.id}/rows`, {
      rows: [
        { id: alpha.id, props: { notes: "Batch one", created: 5, nope: "x" } },
        { id: beta.id, title: "Beta renamed", props: { status: O.done.id } },
        { id: gamma.id, props: { estimate: 42 } },
        { id: "notarowofthisdb0", props: { notes: "ignored" } },
      ],
    });
    expect(res.rows.map((r: { id: string }) => r.id).sort()).toEqual([alpha.id, beta.id, gamma.id].sort());
    // Merged, not replaced; computed and unknown properties dropped.
    const a1 = res.rows.find((r: { id: string }) => r.id === alpha.id);
    expect(a1.props).toMatchObject({ notes: "Batch one", status: O.todo.id, estimate: 3 });
    expect(a1.props.created).toBeUndefined();
    expect(a1.props.nope).toBeUndefined();

    for (const p of [a, b]) {
      await expect(cell(p, "Alpha task", "notes")).toHaveText("Batch one", { timeout: 4000 });
      await expect(cell(p, "Beta renamed", "status")).toHaveText("Done", { timeout: 4000 });
      await expect(cell(p, "Gamma task", "estimate")).toHaveText("42", { timeout: 4000 });
    }
    // The renamed title is searchable.
    await expect
      .poll(async () => ((await api(a, "GET", "search?q=Beta%20renamed")) as { id: string }[]).map((r) => r.id))
      .toContain(beta.id);

    // Too many rows in one request.
    const big = await a.request.fetch(`/api/databases/${db.id}/rows`, {
      method: "PATCH",
      data: { rows: Array.from({ length: 5001 }, () => ({ id: alpha.id, props: {} })) },
    });
    expect(big.status()).toBe(400);

    expect(fetchesA).toEqual([]);
    expect(fetchesB).toEqual([]);
    await done(a, b);
  });

  test("a remote change never undoes this user's edit still in flight", async ({ browser }) => {
    const { a, b, db } = await twoUsers(browser);
    const alpha = db.rows[0];
    // A's row writes reach the server 1s late, one after the other in order, so events about
    // other changes arrive while A's edits are still in flight.
    let queue = Promise.resolve();
    await a.route(`**/api/pages/${alpha.id}`, (route) => {
      if (route.request().method() !== "PATCH") return route.continue();
      queue = queue.then(() => new Promise((r) => setTimeout(r, 1000))).then(() => route.continue());
      return queue;
    });
    // Record every value A's Notes cell for Alpha shows.
    await a.evaluate(() => {
      const seen: string[] = ((window as any).__notes = []);
      const tick = () => {
        const tr = [...document.querySelectorAll(".lit-db-tr")].find((t) => t.querySelector(".lit-db-title-text")?.textContent === "Alpha task");
        const v = tr?.querySelector("[data-cell$=':notes']")?.textContent ?? "";
        if (seen[seen.length - 1] !== v) seen.push(v);
        requestAnimationFrame(tick);
      };
      tick();
    });

    await cell(a, "Alpha task", "notes").click();
    await a.keyboard.type("first");
    await a.keyboard.press("Enter");
    await a.waitForTimeout(200);
    await cell(a, "Alpha task", "notes").click();
    await a.keyboard.press("ControlOrMeta+a");
    await a.keyboard.type("second");
    await a.keyboard.press("Enter");
    await expect(cell(a, "Alpha task", "notes")).toHaveText("second");
    // B edits another property of the same row before A's edits reached the server.
    await cell(b, "Alpha task", "status").click();
    await popover(b).locator(".lit-db-pickrow", { hasText: "Done" }).click();
    expect(await cell(b, "Alpha task", "notes").textContent(), "B changed the row before A's edits landed").not.toBe("second");
    await expect(cell(a, "Alpha task", "status")).toHaveText("Done", { timeout: 4000 });
    await expect(cell(a, "Alpha task", "notes")).toHaveText("second");

    // After every write landed, both show both changes; the server agrees.
    await a.waitForTimeout(2500);
    for (const p of [a, b]) {
      await expect(cell(p, "Alpha task", "notes")).toHaveText("second");
      await expect(cell(p, "Alpha task", "status")).toHaveText("Done");
    }
    const server = (await rowsOf(a, db.id)).rows.find((r) => r.id === alpha.id)!;
    expect(server.props).toMatchObject({ notes: "second", status: O.done.id });
    const seen: string[] = await a.evaluate(() => (window as any).__notes);
    const i = seen.indexOf("second");
    expect(i, `values shown: ${JSON.stringify(seen)}`).toBeGreaterThan(-1);
    expect(seen.slice(i), `values shown: ${JSON.stringify(seen)}`).toEqual(["second"]);
    await a.unroute(`**/api/pages/${alpha.id}`);
    await done(a, b);
  });

  test("sorted and filtered views re-sort and re-filter on remote changes", async ({ browser }) => {
    const { a, b, db, fetchesA } = await twoUsers(browser, async (a, db) => {
      const { schema } = await rowsOf(a, db.id);
      await api(a, "PATCH", `databases/${db.id}`, {
        views: schema.views.map((v: { id: string }) =>
          v.id === db.views.table ? { ...v, sorts: [{ propId: "estimate", dir: "asc" }], filters: [{ propId: "status", op: "is_not", value: O.done.id }] } : v,
        ),
      });
    });
    const [alpha, beta, gamma] = db.rows;
    // Estimates: Alpha 3, Beta 1, Gamma 8 (done, filtered out).
    await expect.poll(() => tableTitles(a)).toEqual(["Beta task", "Alpha task"]);

    await api(b, "PATCH", `pages/${beta.id}`, { props: { estimate: 10 } });
    await expect.poll(() => tableTitles(a), { timeout: 4000 }).toEqual(["Alpha task", "Beta task"]);

    await api(b, "PATCH", `pages/${gamma.id}`, { props: { status: O.todo.id } });
    await expect.poll(() => tableTitles(a), { timeout: 4000 }).toEqual(["Alpha task", "Gamma task", "Beta task"]);

    await api(b, "PATCH", `databases/${db.id}/rows`, { rows: [{ id: alpha.id, props: { status: O.done.id } }, { id: beta.id, props: { estimate: 0 } }] });
    await expect.poll(() => tableTitles(a), { timeout: 4000 }).toEqual(["Beta task", "Gamma task"]);

    expect(fetchesA).toEqual([]);
    await done(a, b);
  });
});

test("Backspace in an empty picker search removes the last chosen person or tag", async ({ user: page }) => {
  const db = await makeDb(page, { rows: 1 });
  const me = (await (await page.request.get("/auth/me")).json()).user as { id: string };
  const T = db.rows[0].title;
  await api(page, "PATCH", `pages/${db.rows[0].id}`, { props: { owner: [me.id] } });
  await openDb(page, db);
  const propsOf = async () => (await rowByTitle(page, db.id, T))!.props;

  await cell(page, T, "owner").click();
  const people = popover(page);
  await expect(people.locator(".lit-db-pickhead .lit-db-person")).toHaveCount(1);
  await people.locator(".lit-db-pickinput").type("x");
  await page.keyboard.press("Backspace"); // the typed "x" only
  await expect(people.locator(".lit-db-pickhead .lit-db-person")).toHaveCount(1);
  await page.keyboard.press("Backspace");
  await expect(people.locator(".lit-db-pickhead .lit-db-person")).toHaveCount(0);
  await expect.poll(async () => (await propsOf()).owner ?? []).toEqual([]);
  await page.keyboard.press("Escape");

  await cell(page, T, "tags").click();
  await expect(popover(page).locator(".lit-db-pickhead .lit-db-tag")).toHaveCount(1);
  await page.keyboard.press("Backspace");
  await expect.poll(async () => (await propsOf()).tags ?? []).toEqual([]);
});
