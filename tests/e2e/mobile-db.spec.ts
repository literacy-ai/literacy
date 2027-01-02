import { test, expect, devices, type Browser, type Locator, type Page } from "@playwright/test";
import { watchErrors, pageErrors, uniq, startEmpty } from "./fixtures";

// Database views on an emulated phone (iPhone 15 on WebKit, Pixel 7 on Chromium):
// menus that don't raise the keyboard, buttons that show without hover, and
// editors that stay above the keyboard.

const BROWSER = process.env.E2E_BROWSER ?? "chromium";
type Phone = "iPhone 15" | "Pixel 7";
const PHONE: Phone = BROWSER === "webkit" ? "iPhone 15" : "Pixel 7";

test.skip(BROWSER === "firefox", "Firefox has no mobile emulation");

const sidebarButton = (page: Page) => page.getByRole("navigation", { name: "Quick actions" }).getByRole("button", { name: "Open sidebar" });

async function phoneUser(browser: Browser, phone: Phone, name: string) {
  // The preset names a browser; the run's browser (E2E_BROWSER) is used instead.
  const { defaultBrowserType: _, ...device } = devices[phone];
  const context = await browser.newContext({ ...device, baseURL: `http://localhost:${process.env.E2E_PORT ?? 3100}` });
  await startEmpty(context);
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  watchErrors(page);
  const res = await page.request.post("/auth/dev", { data: { name } });
  expect(res.ok()).toBeTruthy();
  await page.goto("/");
  await expect(sidebarButton(page)).toBeVisible();
  return page;
}

/** Things on screen that don't fit: page-level sideways scroll, or a menu/dialog/panel partly off screen. */
function misfits(page: Page) {
  return page.evaluate(() => {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const out: string[] = [];
    const sw = document.documentElement.scrollWidth;
    if (sw > vw) out.push(`page scrolls sideways: ${sw}px wide, screen ${vw}px`);
    for (const el of document.querySelectorAll<HTMLElement>(".lit-popover:not(.lit-sheet-backdrop), .lit-modal, .lit-db-peek, .lit-topbar")) {
      const cs = getComputedStyle(el);
      if (cs.display === "none" || cs.visibility === "hidden") continue;
      const b = el.getBoundingClientRect();
      if (!b.width || !b.height) continue;
      if (b.left < -1 || b.top < -1 || b.right > vw + 1 || b.bottom > vh + 1)
        out.push(`${el.className.toString().slice(0, 60)} at ${Math.round(b.left)},${Math.round(b.top)} to ${Math.round(b.right)},${Math.round(b.bottom)} (screen ${vw}x${vh})`);
    }
    return out;
  });
}

const settle = (page: Page) =>
  page.evaluate(() =>
    Promise.all(
      document
        .getAnimations()
        .filter((a) => a.effect?.getComputedTiming().iterations !== Infinity)
        .map((a) => a.finished.catch(() => {})),
    ),
  );

/** Close the top bottom sheet by tapping the dimmed page above it. */
async function closeSheet(page: Page) {
  const n = await page.locator(".lit-sheet").count();
  await page.locator(".lit-sheet-backdrop").last().tap({ position: { x: 20, y: 20 } });
  await expect(page.locator(".lit-sheet")).toHaveCount(n - 1);
}

/** A text field has focus (on a phone: the keyboard is up). */
const typing = (page: Page) =>
  page.evaluate(() => !!document.activeElement?.matches("input:not([type=checkbox]), textarea, [contenteditable=true]"));

/** The browser presets have no on-screen keyboard: shrink the visual viewport like one. */
const keyboard = (page: Page, height: number) =>
  page.evaluate((height) => {
    const viewport = window.visualViewport!;
    Object.defineProperties(viewport, { height: { value: height, configurable: true }, offsetTop: { value: 0, configurable: true } });
    viewport.dispatchEvent(new Event("resize"));
  }, height);

/** A screenshot for review, in e2e-runs/mobile-db/. */
const shot = (page: Page, name: string) => page.screenshot({ path: `e2e-runs/mobile-db/${BROWSER}-${name}.png` });

/** Opacity as seen: the element's times its ancestors'. */
const seen = (l: Locator) =>
  l.evaluate((el) => {
    let o = 1;
    for (let n: Element | null = el; n; n = n.parentElement) o *= Number(getComputedStyle(n).opacity);
    return o;
  });

async function size(l: Locator) {
  const b = (await l.boundingBox())!;
  return Math.min(b.width, b.height);
}

async function api(page: Page, method: string, path: string, data?: unknown) {
  const res = await page.request.fetch(`/api/${path}`, { method, data });
  expect(res.ok(), `${method} ${path}: ${res.status()}`).toBeTruthy();
  return res.json();
}

/** A database with every picker type and enough rows to fill more than a screen. */
async function makeDb(page: Page) {
  const db = await api(page, "POST", "pages", { kind: "database", title: uniq("Tasks") });
  const st = [
    { id: "st_todo", name: "Not started", color: "gray" },
    { id: "st_doing", name: "In progress", color: "blue" },
    { id: "st_done", name: "Done", color: "green" },
  ];
  const v = (id: string, name: string, type: string, extra = {}) => ({ id, name, type, filters: [], sorts: [], hidden: [], widths: {}, order: [], ...extra });
  await api(page, "PATCH", `databases/${db.id}`, {
    properties: [
      { id: "title", name: "Name", type: "text" },
      { id: "status", name: "Status", type: "status", options: st },
      { id: "due", name: "Due", type: "date" },
      { id: "notes", name: "Notes", type: "text" },
      { id: "estimate", name: "Estimate", type: "number", numberFormat: "number" },
      { id: "tags", name: "Tags", type: "multi_select", options: [{ id: "t1", name: "תיעוד", color: "purple" }] },
      { id: "owner", name: "Owner", type: "person" },
      { id: "link", name: "Related", type: "relation", relationDatabaseId: db.id },
      { id: "site", name: "Site", type: "url" },
    ],
    views: [
      v("v_table", "Table", "table"),
      v("v_board", "Board", "board", { groupBy: "status" }),
      v("v_list", "List", "list"),
      v("v_cal", "Calendar", "calendar", { dateProp: "due" }),
    ],
  });
  const d = new Date();
  const day = (n: number) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(n).padStart(2, "0")}`;
  const first = await api(page, "POST", "pages", {
    parentId: db.id,
    title: "Write the launch post",
    props: { status: "st_doing", due: { start: day(5) }, notes: "Draft first", estimate: 3 },
  });
  await api(page, "POST", "pages", {
    parentId: db.id,
    title: "Fix the signup form",
    props: { status: "st_todo", due: { start: day(12) }, estimate: 1, link: [first.id], site: "example.com/signup" },
  });
  for (let i = 1; i <= 14; i++) await api(page, "POST", "pages", { parentId: db.id, title: `Task ${i}`, props: { status: "st_todo" } });
  return db as { id: string; title: string };
}

const row = (page: Page, title: string) => page.locator(".lit-db-tr", { has: page.locator(".lit-db-title-text", { hasText: new RegExp(`^${title}$`) }) });
const cell = (page: Page, title: string, prop: string) => row(page, title).locator(`[data-cell$=":${prop}"]`);
const tab = (page: Page, name: string) => page.locator(".lit-db-tab", { hasText: name });

test.describe(`phone database: ${PHONE}`, () => {
  let page: Page;
  test.beforeEach(async ({ browser }, info) => {
    page = await phoneUser(browser, PHONE, `Phone db ${info.workerIndex}`);
  });
  test.afterEach(async () => {
    expect(pageErrors(page), "browser errors during the test").toEqual([]);
    await page.context().close();
  });

  test("pickers and menus open without the keyboard; a new property's name is selected", async () => {
    const db = await makeDb(page);
    await page.goto(`/p/${db.id}`);
    await expect(row(page, "Fix the signup form")).toBeVisible();
    const sheet = page.locator(".lit-sheet").last();

    // 1. Cell pickers: the choices show, no search field takes the keyboard.
    for (const prop of ["status", "tags", "owner", "link", "due"]) {
      const c = cell(page, "Fix the signup form", prop);
      await c.scrollIntoViewIfNeeded();
      await c.tap();
      await expect(sheet, prop).toBeVisible();
      await settle(page);
      expect(await typing(page), `${prop}: no field focused`).toBe(false);
      await closeSheet(page);
    }
    // Landscape: the date sheet still shows the month's days.
    const vp = page.viewportSize()!;
    await page.setViewportSize({ width: 852, height: 393 });
    const due = cell(page, "Fix the signup form", "due");
    await due.scrollIntoViewIfNeeded();
    await due.tap();
    await settle(page);
    expect(await typing(page)).toBe(false);
    await expect(sheet.locator(".lit-db-cal-pick-day").first()).toBeInViewport({ ratio: 1 });
    await closeSheet(page);
    await page.setViewportSize(vp);

    // Filter and sort property lists.
    for (const name of ["Filter", "Sort"]) {
      await page.locator(".lit-db-tools").getByRole("button", { name, exact: true }).tap();
      await expect(sheet).toBeVisible();
      await expect(sheet.locator(".lit-menu-item").first()).toBeInViewport();
      expect(await typing(page), name).toBe(false);
      await closeSheet(page);
    }

    // Property type list, then the new property: its name is selected, so typing replaces it (7).
    const add = page.locator(".lit-db-th-add");
    await add.scrollIntoViewIfNeeded();
    await add.tap();
    await expect(sheet.getByPlaceholder("Search for a property type...")).toBeVisible();
    expect(await typing(page)).toBe(false);
    await sheet.locator(".lit-menu-item", { hasText: /^Number$/ }).tap();
    const name = page.getByRole("textbox", { name: "Property name" });
    await expect(name).toBeFocused();
    await expect(name).toHaveValue("Number");
    expect(await name.evaluate((el: HTMLInputElement) => [el.selectionStart, el.selectionEnd])).toEqual([0, 6]);
    await page.keyboard.type("Pages");
    await expect(name).toHaveValue("Pages");
    await page.keyboard.press("Enter");
    await expect(page.locator(".lit-db-th", { hasText: "Pages" })).toHaveCount(1);

    // The card menu (its "…" button and a long press) opens without the keyboard too.
    await tab(page, "Board").tap();
    const card = page.locator(".lit-db-card", { hasText: "Fix the signup form" });
    await card.locator(".lit-db-card-more").tap();
    await expect(sheet.getByRole("button", { name: "Move to Trash" })).toBeVisible();
    expect(await typing(page)).toBe(false);
    await closeSheet(page);
    await card.click({ button: "right" });
    await expect(sheet.getByRole("button", { name: "Move to Trash" })).toBeVisible();
    expect(await typing(page)).toBe(false);
    await closeSheet(page);
  });

  test("delete property confirmation is a padded sheet with full-size buttons", async () => {
    const db = await makeDb(page);
    await page.goto(`/p/${db.id}`);
    const th = page.locator(".lit-db-th", { hasText: "Notes" });
    await th.scrollIntoViewIfNeeded();
    await th.tap();
    await page.locator(".lit-sheet .lit-menu-item", { hasText: "Delete property" }).tap();
    const confirm = page.locator(".lit-sheet.lit-db-confirm");
    await expect(confirm).toBeVisible();
    await settle(page);
    const vw = page.viewportSize()!.width;
    for (const b of [confirm.locator(".lit-db-confirm-danger"), confirm.locator(".lit-db-confirm-cancel")]) {
      const box = (await b.boundingBox())!;
      expect(box.height).toBeGreaterThanOrEqual(44);
      expect(box.x).toBeGreaterThanOrEqual(12);
      expect(box.x + box.width).toBeLessThanOrEqual(vw - 12);
    }
    // Cancel has a visible border, though the sheet is outside the database's styles.
    await expect(confirm.locator(".lit-db-confirm-cancel")).toHaveCSS("border-top-style", "solid");
    await expect(confirm.locator(".lit-db-confirm-cancel")).toHaveCSS("border-top-width", "1px");
    expect(await misfits(page)).toEqual([]);
    await shot(page, "confirm");
    await confirm.locator(".lit-db-confirm-cancel").tap();
    await expect(confirm).toHaveCount(0);
    await expect(page.locator(".lit-db-th", { hasText: "Notes" })).toHaveCount(1);
  });

  test("search keeps New on screen; the only-for-you bar keeps its buttons apart", async () => {
    const db = await makeDb(page);
    await page.goto(`/p/${db.id}`);
    for (const width of [page.viewportSize()!.width, 320]) {
      await page.setViewportSize({ width, height: 700 });
      await page.locator(".lit-db-tools").getByRole("button", { name: "Search", exact: true }).tap();
      const input = page.locator(".lit-db-search-input");
      await expect(input).toBeFocused();
      await expect(page.locator(".lit-db-new")).toBeInViewport({ ratio: 1 });
      expect(Math.round((await input.boundingBox())!.height)).toBe(36);
      expect((await input.boundingBox())!.width).toBeGreaterThan(width / 2);
      await page.keyboard.type("Task 1");
      await expect(page.locator(".lit-db-new")).toBeInViewport({ ratio: 1 });
      expect(await misfits(page)).toEqual([]);
      await shot(page, `search-${width}`);
      await input.fill("");
      await input.blur();
      await expect(input).toHaveCount(0);
    }

    // A sort only for this person shows the Reset / Save for everyone bar.
    await page.locator(".lit-db-tools").getByRole("button", { name: "Sort", exact: true }).tap();
    await page.locator(".lit-sheet .lit-menu-item", { hasText: "Estimate" }).tap();
    await closeSheet(page);
    const bar = page.locator(".lit-db-personal");
    await expect(bar).toBeVisible();
    const reset = (await bar.getByRole("button", { name: "Reset" }).boundingBox())!;
    const save = (await bar.getByRole("button", { name: "Save for everyone" }).boundingBox())!;
    const apart = save.y >= reset.y + reset.height || reset.y >= save.y + save.height || save.x >= reset.x + reset.width || reset.x >= save.x + save.width;
    expect(apart, "Reset and Save for everyone don't overlap").toBe(true);
    const vw = page.viewportSize()!.width;
    expect(save.x + save.width).toBeLessThanOrEqual(vw);
    expect(reset.x).toBeGreaterThanOrEqual(0);
    expect(await misfits(page)).toEqual([]);
    await shot(page, "personal-bar");
  });

  test("board, list and table buttons show without hover and are big enough to tap", async () => {
    const db = await makeDb(page);
    await page.goto(`/p/${db.id}`);
    // Templates arrow next to New.
    expect(await size(page.locator(".lit-db-new-arrow"))).toBeGreaterThanOrEqual(36);

    await tab(page, "Board").tap();
    const col = page.locator(".lit-db-col").first();
    for (const b of [col.locator(".lit-db-col-more"), col.locator(".lit-db-col-add"), col.locator(".lit-db-card-more").first()]) {
      expect(await seen(b)).toBe(1);
      expect(await size(b)).toBeGreaterThanOrEqual(32);
    }
    await shot(page, "board");
    const before = await col.locator(".lit-db-card").count();
    await col.locator(".lit-db-col-add").tap();
    await expect(col.locator(".lit-db-card")).toHaveCount(before + 1);
    await page.keyboard.press("Escape");

    // List: the row menu handle shows at the end of the title line.
    await tab(page, "List").tap();
    const handle = page.locator(".lit-db-listrow", { hasText: "Fix the signup form" }).locator(".lit-db-list-handle");
    expect(await seen(handle)).toBe(1);
    expect(await size(handle)).toBeGreaterThanOrEqual(36);
    await expect(handle).toBeInViewport({ ratio: 1 });
    await shot(page, "list");
    await handle.tap();
    await expect(page.locator(".lit-sheet").getByRole("button", { name: "Move to Trash" })).toBeVisible();
    await closeSheet(page);
    expect(await misfits(page)).toEqual([]);

    // Sort sheet: handle and remove button.
    await tab(page, "Table").tap();
    await page.locator(".lit-db-tools").getByRole("button", { name: "Sort", exact: true }).tap();
    await page.locator(".lit-sheet .lit-menu-item", { hasText: "Estimate" }).tap();
    await closeSheet(page);
    // With a sort, the Sort button shows or hides the bar; the sorts open from their chip there.
    const chip = page.locator(".lit-db-sort-chip");
    await expect(chip).toBeVisible();
    expect(await size(chip)).toBeGreaterThanOrEqual(32);
    await chip.tap();
    const sortRow = page.locator(".lit-sheet .lit-db-sortrow").first();
    await expect(sortRow).toBeVisible();
    expect(await size(sortRow.locator(".lit-db-sort-handle"))).toBeGreaterThanOrEqual(36);
    expect(await size(sortRow.getByRole("button", { name: "Remove sort" }))).toBeGreaterThanOrEqual(36);
    await expect(sortRow.getByRole("button", { name: "Remove sort" })).toBeInViewport({ ratio: 1 });
  });

  test("calendar: entries show their title, a day tap opens the new row, buttons fit a finger", async () => {
    const db = await makeDb(page);
    await page.goto(`/p/${db.id}`);
    await tab(page, "Calendar").tap();
    const cal = page.locator(".lit-db-body-calendar");
    const item = cal.locator(".lit-db-cal-item", { hasText: "Fix the signup" });
    await expect(item).toBeVisible();
    await expect(item.locator(".lit-db-card-props")).toBeHidden();
    expect((await item.innerText()).trim()).toMatch(/^Fix/);
    for (const b of [cal.getByTitle("Previous month"), cal.getByRole("button", { name: "Today" }), cal.getByTitle("Next month")]) {
      expect(await size(b)).toBeGreaterThanOrEqual(36);
    }

    await shot(page, "calendar");
    const d = new Date();
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-27`;
    const dayCell = cal.locator(`.lit-db-cal-day[data-day="${key}"]`);
    await dayCell.scrollIntoViewIfNeeded();
    await dayCell.tap({ position: { x: 10, y: 12 } });
    const peek = page.locator(".lit-db-peek");
    await expect(peek).toBeVisible();
    await expect(cal.locator(".lit-db-inline-title")).toHaveCount(0);
    await expect(page.locator(".lit-db-peek-title")).toBeFocused();
    await page.keyboard.type("Made on the 27th");
    await peek.locator(".lit-db-peek-btn").first().tap();
    await expect(peek).toHaveCount(0);
    await expect(cal.locator(".lit-db-cal-item", { hasText: "Made on the 27th" })).toHaveAttribute("data-days", key);
    expect(await misfits(page)).toEqual([]);
  });

  test("table: text editors stay above the keyboard; links and linked pages edit the cell first; the title stays put", async () => {
    const db = await makeDb(page);
    await page.goto(`/p/${db.id}`);
    const full = page.viewportSize()!.height;

    // 8. A low row's editor moves above the keyboard.
    const low = cell(page, "Task 14", "notes");
    await low.scrollIntoViewIfNeeded();
    await low.tap();
    const editor = page.locator(".lit-db-textpop textarea");
    await expect(editor).toBeFocused();
    const kb = Math.round(full * 0.5);
    await keyboard(page, kb);
    await expect.poll(async () => {
      const b = (await editor.boundingBox())!;
      return b.y >= 0 && b.y + b.height <= kb;
    }, { message: "editor above the keyboard" }).toBe(true);
    await shot(page, "editor-keyboard");
    await page.keyboard.type("Typed above the keyboard");
    await page.keyboard.press("Enter");
    await keyboard(page, full);
    await expect(low).toContainText("Typed above the keyboard");

    // Numbers keep the normal keyboard (iPhone's decimal pad has no minus): a negative number types in.
    const est = cell(page, "Task 3", "estimate");
    await est.scrollIntoViewIfNeeded();
    await est.tap();
    await expect(editor).not.toHaveAttribute("inputmode");
    await page.keyboard.type("-2.5");
    await page.keyboard.press("Enter");
    await expect(editor).toHaveCount(0);
    await expect(est).toContainText("-2.5");

    // A tap on a linked page or a link edits the cell; once selected, the link opens.
    const rel = cell(page, "Fix the signup form", "link");
    await rel.scrollIntoViewIfNeeded();
    await rel.locator(".lit-db-relation").tap();
    const sheet = page.locator(".lit-sheet");
    await expect(sheet.getByText("Linked pages")).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`/p/${db.id}`));
    await expect(sheet.getByRole("link", { name: "Open page" })).toHaveCount(1);
    await closeSheet(page);
    const site = cell(page, "Fix the signup form", "site");
    await site.scrollIntoViewIfNeeded();
    const popups: unknown[] = [];
    page.context().on("page", (p) => popups.push(p));
    await site.locator(".lit-db-link").tap();
    await expect(page.locator(".lit-db-textpop textarea")).toHaveValue("example.com/signup");
    await expect(page.locator(".lit-db-textpop textarea")).toHaveAttribute("inputmode", "url");
    expect(popups).toHaveLength(0);
    await page.keyboard.press("Escape");

    // 10. The title column stays put while the table scrolls sideways.
    const scroller = page.locator(".lit-db-table-scroll").first();
    const title = cell(page, "Task 1", "title");
    const x0 = (await title.boundingBox())!.x;
    await scroller.evaluate((el) => (el.scrollLeft = 300));
    await expect.poll(() => scroller.evaluate((el) => el.scrollLeft)).toBeGreaterThan(100);
    expect(Math.round((await title.boundingBox())!.x)).toBe(Math.round(x0));
    await expect(title).toContainText("Task 1");
    expect((await title.boundingBox())!.width).toBeLessThanOrEqual(page.viewportSize()!.width * 0.5);
    expect(await misfits(page)).toEqual([]);
  });
});
