import fs from "node:fs";
import { test, expect, devices, type Browser, type Locator, type Page } from "@playwright/test";
import { watchErrors, pageErrors, uniq, editor, docText, visualShot, apiTree, startEmpty } from "./fixtures";

// The phone layout: every flow is driven by taps on an emulated
// phone, and every screen is checked for sideways scrolling and for menus or
// dialogs that stick out of the screen. Screenshots of each screen go to
// e2e-runs/mobile/.

const BROWSER = process.env.E2E_BROWSER ?? "chromium";
const SHOTS = "e2e-runs/mobile";
fs.mkdirSync(SHOTS, { recursive: true });

type Phone = "iPhone 15" | "Pixel 7";
// One phone per browser: Safari's on WebKit, Chrome's on Chromium.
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
    const boxes = [
      ".lit-popover:not(.lit-sheet-backdrop)",
      ".lit-modal",
      ".lit-toast",
      ".lit-inbox-panel",
      ".lit-db-peek",
      ".lit-threads",
      ".lit-drawer-open .lit-sidebar",
      ".lit-phone-actions",
      ".lit-topbar",
      ".bn-suggestion-menu",
      ".bn-formatting-toolbar",
      ".bn-thread",
      ".mantine-Menu-dropdown",
      ".mantine-Popover-dropdown",
    ];
    for (const el of document.querySelectorAll<HTMLElement>(boxes.join(","))) {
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

/** Wait for the screen to settle and fit, then save a screenshot. */
async function check(page: Page, shot: string) {
  // Let menus finish fading or sliding in (spinners and other endless animations aside).
  await page.evaluate(() =>
    Promise.all(
      document
        .getAnimations()
        .filter((a) => a.effect?.getComputedTiming().iterations !== Infinity)
        .map((a) => a.finished.catch(() => {})),
    ),
  );
  await expect.poll(() => misfits(page), { message: `${shot}: fits the phone screen` }).toEqual([]);
  await visualShot(page, `${SHOTS}/${current.prefix}-${shot}.png`);
}
/** Screenshot name prefix of the running test: browser and phone. */
const current = { prefix: "" };

/** A swipe made of touch events (Playwright has no touch drag). */
async function swipe(target: Locator, dx: number, dy: number, end: "touchend" | "touchcancel" = "touchend", fromX?: number) {
  const box = (await target.boundingBox())!;
  const x = fromX ?? box.x + box.width / 2;
  const y = box.y + Math.min(box.height / 2, 40);
  const at = (i: number) => [{ identifier: 0, clientX: x + (dx * i) / 5, clientY: y + (dy * i) / 5 }];
  await target.dispatchEvent("touchstart", { touches: at(0), changedTouches: at(0), targetTouches: at(0) });
  for (let i = 1; i <= 5; i++) await target.dispatchEvent("touchmove", { touches: at(i), changedTouches: at(i), targetTouches: at(i) });
  await target.dispatchEvent(end, { touches: [], changedTouches: at(5), targetTouches: [] });
}

const drawerOpen = (page: Page) => page.locator(".lit-app.lit-drawer-open");
async function openDrawer(page: Page) {
  await sidebarButton(page).tap();
  await expect(drawerOpen(page)).toHaveCount(1);
  await expect.poll(async () => (await page.locator(".lit-sidebar").boundingBox())?.x).toBe(0);
}
async function expectDrawerClosed(page: Page) {
  await expect(drawerOpen(page)).toHaveCount(0);
  await expect.poll(async () => { const b = await page.locator(".lit-sidebar").boundingBox(); return b ? b.x + b.width : 0; }).toBeLessThanOrEqual(0);
}
/** Close the top bottom sheet by tapping the dimmed page above it. */
async function closeSheet(page: Page) {
  const n = await page.locator(".lit-sheet").count();
  await page.locator(".lit-sheet-backdrop").last().tap({ position: { x: 20, y: 20 } });
  await expect(page.locator(".lit-sheet")).toHaveCount(n - 1);
}

async function api(page: Page, method: string, path: string, data?: unknown) {
  const res = await page.request.fetch(`/api/${path}`, { method, data });
  expect(res.ok(), `${method} ${path}: ${res.status()}`).toBeTruthy();
  return res.json();
}

test("narrow and rotated phones keep page controls, settings and search usable", { tag: "@browsers" }, async ({ browser }) => {
  const page = await phoneUser(browser, "iPhone 15", uniq("Phone"));
  try {
    await page.setViewportSize({ width: 320, height: 568 });
    const parent = await api(page, "POST", "pages", { title: "Parent", isPrivate: true });
    const child = await api(page, "POST", "pages", { title: "הערות לטיול ברכבת", parentId: parent.id });
    await api(page, "POST", "pages", { title: "הערות לטיול באוטובוס", parentId: parent.id });
    await page.goto(`/p/${child.id}`);
    const title = page.locator(".lit-crumb[aria-current] > span:last-child");
    await expect(title).toHaveCSS("direction", "rtl");
    await expect.poll(() => title.evaluate(el => el.clientWidth)).toBeGreaterThan(60);
    await page.context().setOffline(true);
    await expect(page.locator(".lit-topbar .lit-offline")).toBeVisible();
    expect(await page.locator(".lit-topbar").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await page.context().setOffline(false);
    await page.locator(".lit-topbar [title='Style, export, and more…']").tap();
    await expect(page.locator(".lit-sheet").getByText("Version history")).toBeVisible();
    await closeSheet(page);

    await openDrawer(page);
    await page.locator(".lit-sidebar-bottom").getByRole("button", { name: "Settings", exact: true }).tap();
    const settings = page.getByRole("searchbox", { name: "Search settings" });
    await settings.tap();
    await settings.fill("preferences");
    await settings.press("Enter");
    await expect(settings).not.toBeFocused();
    await expect(page.getByRole("tabpanel", { name: "Preferences" })).toBeVisible();
    const panel = page.locator(".lit-ws-content");
    await panel.evaluate(el => el.scrollTop = el.scrollHeight);
    expect(await panel.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
    await page.locator("#lit-ws-tab-account").tap();
    await expect.poll(() => panel.evaluate(el => el.scrollTop)).toBe(0);
    await page.locator(".lit-ws-close").tap();
    await page.locator(".lit-sidebar .lit-side-searchbox").tap();
    const qs = page.locator(".lit-qs");
    const query = qs.getByRole("combobox");
    // The whole placeholder must fit without scrolling, even on a 320px screen.
    expect(await query.evaluate((el: HTMLInputElement) => {
      const ctx = document.createElement("canvas").getContext("2d")!;
      ctx.font = getComputedStyle(el).font;
      return ctx.measureText(el.placeholder).width <= el.clientWidth;
    })).toBe(true);
    const keyboard = (height: number, top = 0) => page.evaluate(([height, top]) => {
      const viewport = window.visualViewport!;
      Object.defineProperties(viewport, {
        height: { value: height, configurable: true }, offsetTop: { value: top, configurable: true },
      });
      viewport.dispatchEvent(new Event("resize"));
    }, [height, top]);
    // An iPhone 16 in landscape leaves 734px between the safe areas and 129px above the keyboard.
    await page.setViewportSize({ width: 734, height: 393 });
    await query.fill("הערות לטיול");
    await keyboard(129);
    await expect(qs.locator(".lit-qs-footer")).toBeHidden();
    await expect(qs.locator(".lit-qs-item").nth(1)).toBeInViewport({ ratio: 1 });
    await page.setViewportSize({ width: 852, height: 393 });
    await keyboard(184, 22);
    await expect(qs.locator(".lit-qs-footer")).toBeVisible();
    await expect.poll(() => qs.evaluate(el => {
      const r = el.getBoundingClientRect();
      return r.top >= 22 && r.bottom <= 206;
    })).toBe(true);
    await expect(qs.locator(".lit-qs-item").first()).toBeInViewport();
    await qs.getByLabel("Show filters").tap();
    await expect(query).not.toBeFocused();
    await keyboard(393);
    await expect(qs.locator(".lit-qs-filters")).toBeVisible();
    await qs.getByRole("button", { name: "Cancel" }).tap();
    await expect(qs).toHaveCount(0);
    await page.locator(".lit-topbar [title='View all comments']").tap();
    await expect(page.locator(".lit-threads")).toHaveCSS("width", "852px");
    await page.getByRole("button", { name: "Close comments" }).tap();
    await page.getByRole("button", { name: "Parent pages" }).tap();
    await expect(page.locator(".lit-sheet").getByText("Parent")).toBeVisible();
    await expect.poll(() => misfits(page)).toEqual([]);
    expect(pageErrors(page)).toEqual([]);
  } finally {
    await page.context().close();
  }
});

/** A small database with a table, board, list, calendar and gallery view. */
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
      { id: "done", name: "Done", type: "checkbox" },
    ],
    views: [
      v("v_table", "Table", "table"),
      v("v_board", "Board", "board", { groupBy: "status" }),
      v("v_list", "List", "list"),
      v("v_cal", "Calendar", "calendar", { dateProp: "due" }),
      v("v_gallery", "Gallery", "gallery"),
    ],
  });
  const d = new Date();
  const day = (n: number) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(n).padStart(2, "0")}`;
  const rows = [
    { title: "Write the launch post", props: { status: "st_doing", due: { start: day(5) }, notes: "Draft first", estimate: 3 } },
    { title: "Fix the signup form", props: { status: "st_todo", due: { start: day(12) }, estimate: 1 } },
    { title: "Ship the beta", props: { status: "st_done", due: { start: day(20) }, estimate: 8 } },
  ];
  for (const r of rows) await api(page, "POST", "pages", { parentId: db.id, ...r });
  return db as { id: string; title: string };
}

test.describe(`phone: ${PHONE}`, () => {
  let page: Page;
  test.beforeEach(async ({ browser }, info) => {
    current.prefix = `${BROWSER}-${PHONE.replace(/\s+/g, "")}`;
    page = await phoneUser(browser, PHONE, `Phone ${info.workerIndex}`);
  });
  test.afterEach(async () => {
    expect(pageErrors(page), "browser errors during the test").toEqual([]);
    await page.context().close();
  });

  test("phone actions: open the drawer, search, and create one private root page while reading", { tag: "@browsers" }, async () => {
    const note = await api(page, "POST", "pages", { title: uniq("Field notes"), isPrivate: true });
    const actions = page.locator(".lit-phone-actions");
    const button = (name: string) => actions.getByRole("button", { name, exact: true });
    await expect(page.locator(".lit-empty-workspace")).toBeVisible();
    await expect(actions).toBeInViewport({ ratio: 1 });
    await expect(page.getByRole("button", { name: "Open sidebar" })).toHaveCount(1);
    await button("Open sidebar").tap();
    await expect(drawerOpen(page)).toHaveCount(1);
    await expect(actions).toBeHidden();
    await page.keyboard.press("Escape");
    await expectDrawerClosed(page);

    await button("Search").tap();
    const search = page.locator(".lit-qs");
    await expect(search).toBeVisible();
    await expect(actions).toBeHidden();
    await search.getByRole("combobox").fill(note.title);
    await search.locator(".lit-qs-item", { hasText: note.title }).first().tap();
    await expect(page).toHaveURL(new RegExp(`/p/${note.id}`));
    await expect(actions).toBeInViewport({ ratio: 1 });
    const ed = await editor(page);
    await expect(page.getByRole("button", { name: "Open sidebar" })).toHaveCount(1);
    await expect(sidebarButton(page)).toBeVisible();
    await ed.tap();
    await expect(actions).toBeHidden();
    await ed.blur();
    await expect(actions).toBeVisible();

    const before = new Set((await apiTree(page)).map(p => p.id));
    await button("New private page").tap();
    await expect(page).not.toHaveURL(new RegExp(`/p/${note.id}`));
    const created = (await apiTree(page)).filter(p => !before.has(p.id));
    expect(created).toMatchObject([{ parentId: null, isPrivate: true }]);
    await expect(page).toHaveURL(new RegExp(`/p/${created[0].id}`));
  });

  test("page: create, type title and text, slash menu, formatting, comment, page menu, share", { tag: "@browsers" }, async () => {
    await openDrawer(page);
    await page.locator(".lit-sidebar .lit-sidebar-compose").tap();
    await expect(page).toHaveURL(/\/p\//);
    await expectDrawerClosed(page);

    const title = uniq("Phone page");
    await page.locator(".lit-title").tap();
    await page.keyboard.type(title);
    await expect(page.locator('.lit-topbar .lit-crumb[aria-current="page"]')).toBeVisible();
    await expect(page.locator('.lit-topbar .lit-crumb[aria-current="page"]')).toContainText(title);
    await expect(page.locator(".lit-private-chip svg")).toBeVisible();

    // (.first(): comment boxes are editors too.)
    const ed = (await editor(page)).first();
    await ed.tap();
    await page.keyboard.type("Written on a phone, with taps.");
    await page.keyboard.press("Enter");
    await page.keyboard.type("/");
    const menu = page.locator(".bn-suggestion-menu");
    await expect(menu).toBeVisible();
    await check(page, "slash-menu");
    await page.keyboard.type("head");
    await menu.locator(".bn-suggestion-menu-item", { hasText: /^Heading 1/ }).tap();
    await page.keyboard.type("A heading");
    await expect(ed.locator("h1")).toHaveText("A heading");
    await check(page, "page");

    // Select the first line: the formatting toolbar fits and adds a comment.
    await ed.getByText("Written on a phone").tap();
    await page.keyboard.press("End");
    await page.keyboard.press("Shift+Home");
    const toolbar = page.locator(".bn-formatting-toolbar");
    await expect(toolbar).toBeVisible();
    await check(page, "formatting-toolbar");
    await toolbar.locator("[data-test='addcomment'], button[aria-label*='omment']").first().tap();
    const composer = page.locator(".bn-comment-editor .bn-editor[contenteditable='true']").last();
    await expect(composer).toBeVisible();
    await check(page, "comment-composer");
    await composer.tap();
    await page.keyboard.type("Checked on a phone");
    await page.getByRole("button", { name: "Send" }).tap();
    await expect(ed.locator(".bn-thread-mark")).toContainText("Written on a phone");
    expect(await docText(ed)).toContain("Written on a phone, with taps.");

    // All comments: a full-screen panel.
    await page.locator(".lit-topbar [title='View all comments']").tap();
    const threads = page.locator(".lit-threads");
    await expect(threads).toContainText("Checked on a phone");
    await check(page, "comments");
    await threads.locator(".lit-threads-head .lit-threads-close").tap();
    await expect(threads).toHaveCount(0);

    // Page menu and share menu: bottom sheets.
    await page.locator(".lit-topbar [title='Style, export, and more…']").tap();
    await expect(page.locator(".lit-sheet .lit-menu-item", { hasText: "Copy link" })).toBeVisible();
    await check(page, "page-menu");
    await closeSheet(page);
    await page.locator(".lit-topbar-btn", { hasText: "Share" }).tap();
    await expect(page.locator(".lit-sheet.lit-share")).toBeVisible();
    await check(page, "share");
    await closeSheet(page);
  });

  test("comments: a tap on commented text opens a sheet to read, edit and reply, above the keyboard", { tag: "@browsers" }, async () => {
    // A page shaped like a design doc: many questions, some with long discussions.
    const md = ["Design questions, by section."];
    for (let s = 0; s < 3; s++) {
      md.push(`## Section ${s}`);
      for (let q = 1; q <= 6; q++) md.push(`Question S${s}Q${q} about how this part should work, and what we do when it doesn't?`);
    }
    const note = await api(page, "POST", "pages", { title: uniq("Design"), isPrivate: true });
    await api(page, "POST", `agent/pages/${note.id}/blocks`, { markdown: md.join("\n\n") });
    const long = "For now, no. Let's add this to the things we revisit after the first playtest, since it depends on how long a run lasts.";
    const thread = async (quote: string, ...texts: string[]) => {
      const { threadId } = await api(page, "POST", `agent/pages/${note.id}/comments`, { quote, text: texts[0] });
      for (const text of texts.slice(1)) await api(page, "POST", `agent/pages/${note.id}/comments/${threadId}/replies`, { text });
    };
    await thread("S0Q2", `First: ${long}`, "Agreed.", long, "One more.", long);
    await thread("S1Q3", "Short question?");
    await thread("S2Q6", "At the very end of the page.");
    await page.goto(`/p/${note.id}`);
    // (.first(): comment boxes are editors too.)
    const ed = (await editor(page).then((e) => e.first()));
    const mark = (key: string) => ed.locator(".bn-thread-mark").filter({ hasText: key });
    await expect(mark("S0Q2")).toBeVisible();
    const sheet = page.locator(".lit-thread-sheet");
    const settle = () => page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => {}))));
    const screenBottom = () => page.evaluate(() => (window.visualViewport ? window.visualViewport.offsetTop + window.visualViewport.height : innerHeight));
    /** The commented text sits on screen, under the top bar and above the sheet. */
    const textAboveSheet = async (key: string) => {
      await expect.poll(async () => {
        const m = (await mark(key).boundingBox())!;
        const top = (await page.locator(".lit-topbar").boundingBox())!;
        const s = (await sheet.boundingBox())!;
        return m.y >= top.y + top.height && m.y + m.height <= s.y;
      }, { message: `${key}: text above the sheet` }).toBe(true);
    };
    const keyboard = (height: number) => page.evaluate((height) => {
      const viewport = window.visualViewport!;
      Object.defineProperties(viewport, { height: { value: height, configurable: true }, offsetTop: { value: 0, configurable: true } });
      viewport.dispatchEvent(new Event("resize"));
    }, height);
    const full = page.viewportSize()!.height;

    // 1. A tap on the text opens the sheet. The cursor doesn't go into the page (no keyboard).
    await mark("S0Q2").tap();
    await expect(sheet).toBeVisible();
    await settle();
    expect(await ed.evaluate((el) => el.contains(document.activeElement))).toBe(false);
    await expect(page.locator(".lit-phone-actions")).toBeHidden();
    await textAboveSheet("S0Q2");
    await expect(sheet.locator(".lit-thread-sheet-quote")).toHaveText("S0Q2");
    expect((await sheet.boundingBox())!.height).toBeLessThanOrEqual(full * 0.6 + 1);
    await check(page, "comment-sheet");
    // The comments scroll inside the sheet; the reply box stays in it.
    const list = sheet.locator(".bn-thread-comments");
    expect(await list.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
    const reply = sheet.locator(".bn-thread-composer .bn-editor[contenteditable='true']");
    await expect(reply).toBeInViewport({ ratio: 1 });

    // 2. The first comment's buttons are reachable and big enough for a finger: edit it.
    const first = sheet.locator(".lit-comment").first();
    for (const b of await first.locator(".lit-comment-actions button").all()) {
      const box = (await b.boundingBox())!;
      expect(Math.min(box.width, box.height), await b.getAttribute("aria-label") ?? "").toBeGreaterThanOrEqual(36);
    }
    await first.getByRole("button", { name: "More actions" }).tap();
    await page.getByRole("menuitem", { name: /Edit/ }).tap();
    await keyboard(Math.round(full * 0.55));
    // While editing, its Save button stays on screen and the reply box steps aside.
    const save = first.getByRole("button", { name: "Save" });
    await expect.poll(async () => { const b = await save.boundingBox(); return !!b && b.y + b.height <= (await screenBottom()); }).toBe(true);
    await expect(sheet.locator(".bn-thread-composer")).toBeHidden();
    await page.keyboard.press("End");
    await page.keyboard.type(" (checked)");
    await save.tap();
    await expect(first).toContainText("(checked)");
    await keyboard(full);

    // 3. Reply with the keyboard open: the sheet sits on the keyboard, the reply box above it.
    await reply.tap();
    await keyboard(Math.round(full * 0.55));
    await expect.poll(async () => { const b = (await sheet.boundingBox())!; return Math.round(b.y + b.height); }).toBe(Math.round(full * 0.55));
    await expect.poll(async () => { const b = (await reply.boundingBox())!; return b.y >= 0 && b.y + b.height <= (await screenBottom()); }).toBe(true);
    await page.keyboard.type("Replied on a phone");
    await sheet.getByRole("button", { name: "Send" }).tap();
    await expect(sheet.locator(".lit-comment").last()).toContainText("Replied on a phone");
    await keyboard(full);

    // 4. The cross closes it.
    await sheet.getByRole("button", { name: "Close comment" }).tap();
    await expect(sheet).toHaveCount(0);

    // 5. The last line of the page still shows above the sheet.
    await mark("S2Q6").scrollIntoViewIfNeeded();
    await mark("S2Q6").tap();
    await expect(sheet).toBeVisible();
    await settle();
    await textAboveSheet("S2Q6");
    // A swipe down closes it too.
    await swipe(sheet.locator(".lit-thread-sheet-head"), 0, 240);
    await expect(sheet).toHaveCount(0);

    // 6. While typing in the page, a tap on commented text only moves the cursor.
    await ed.getByText("Question S1Q1").tap();
    await expect.poll(() => ed.evaluate((el) => el.contains(document.activeElement))).toBe(true);
    await mark("S1Q3").tap();
    await expect.poll(() => page.evaluate(() => window.getSelection()?.anchorNode?.parentElement?.closest(".bn-inline-content")?.textContent ?? "")).toContain("S1Q3");
    await page.waitForTimeout(300);
    await expect(sheet).toHaveCount(0);
    await ed.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());

    // 7. All comments: "Show in page" closes the list and opens the comment at its text.
    await page.locator(".lit-topbar [title='View all comments']").tap();
    const panel = page.locator(".lit-threads");
    await panel.locator(".lit-thread").filter({ hasText: "Short question?" }).getByRole("button", { name: "Show in page" }).tap();
    await expect(panel).toHaveCount(0);
    await expect(sheet).toBeVisible();
    await expect(sheet).toContainText("Short question?");
    await settle();
    await textAboveSheet("S1Q3");
  });

  test("touch keyboard: caret, RTL formatting, block menu and uploads", { tag: "@browsers" }, async () => {
    // The browser presets have no soft keyboard. Simulate its visual viewport
    // reduction (WebKit also reports zero touch points despite supporting taps).
    await page.addInitScript(() => Object.defineProperty(navigator, "maxTouchPoints", { value: 5 }));
    const line = "עריכת טקסט Hebrew";
    const blocks = Array.from({ length: 18 }, (_, i) => ({ type: "paragraph", content: i === 8 ? line : "Short line " + i }));
    const { id } = await api(page, "POST", "agent/pages", { title: "Keyboard", blocks });
    await page.goto(`/p/${id}`);
    const ed = await editor(page);
    const rtl = ed.getByText(line, { exact: true });
    await rtl.tap();
    const height = 430;
    await page.evaluate(height => {
      const viewport = window.visualViewport!;
      Object.defineProperty(viewport, "height", { value: height, configurable: true });
      viewport.dispatchEvent(new Event("resize"));
    }, height);
    const bar = page.locator(".bn-mobile-formatting-toolbar");
    await expect(bar).toBeVisible();
    const aboveKeyboard = async () => {
      const rect = (await rtl.boundingBox())!;
      const tools = (await bar.boundingBox())!;
      return rect.y >= 0 && rect.y + rect.height < tools.y && tools.y + tools.height <= height + 1;
    };
    await expect.poll(aboveKeyboard).toBe(true);
    await bar.getByLabel("Turn into").tap();
    await page.getByRole("menuitem", { name: "Heading 2", exact: true }).tap();
    await expect(ed.locator("h2")).toHaveText(line);
    await expect(ed.locator("h2")).toHaveCSS("direction", "rtl");
    await expect.poll(aboveKeyboard).toBe(true);
    await bar.getByLabel("Block actions").tap();
    await expect(page.getByLabel("Search block actions")).toBeVisible();
    await expect(page.getByLabel("Search block actions")).not.toBeFocused();
    await closeSheet(page);
    const sample = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
    for (const kind of ["image", "file"]) {
      await rtl.tap();
      await bar.getByLabel("Insert " + kind).tap();
      const chooser = page.waitForEvent("filechooser");
      await page.locator('[data-test="upload-input"]').tap();
      const name = kind === "image" ? "photo.png" : "הערות.txt";
      await (await chooser).setFiles(kind === "image"
        ? { name, mimeType: "image/png", buffer: sample }
        : { name, mimeType: "text/plain", buffer: Buffer.from("A note") });
      const attachment = ed.locator(`[data-content-type="${kind}"]`);
      await expect(attachment).toHaveAttribute("data-name", name);
      await expect(attachment).toHaveAttribute("data-url", /\/uploads\//);
    }
    await expect(ed.locator("h2")).toHaveText(line);
    await expect(ed.locator("[data-file-block]")).toHaveCount(2);
  });

  test("database: views, add a row, edit a cell, row peek, filter menu", { tag: "@browsers" }, async () => {
    const db = await makeDb(page);
    await page.goto(`/p/${db.id}`);
    const table = page.locator(".lit-db-body-table");
    await expect(table).toBeVisible();
    await expect(page.locator(".lit-db-title-text", { hasText: "Write the launch post" })).toBeVisible();
    // The table scrolls sideways inside its own box, not the page.
    const scroller = page.locator(".lit-db-table-scroll").first();
    expect(await scroller.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
    await check(page, "db-table");
    await scroller.evaluate(el => { el.scrollLeft = 80; });
    await expect.poll(() => scroller.evaluate(el => el.scrollLeft)).toBeGreaterThan(0);
    await swipe(scroller, 180, 0, "touchend", 8);
    await expectDrawerClosed(page);
    await scroller.evaluate(el => { el.scrollLeft = 0; });

    // Edit a text cell.
    const row = page.locator(".lit-db-tr", { has: page.locator(".lit-db-title-text", { hasText: "Fix the signup form" }) });
    const notesCol = await page.locator(".lit-db-th").evaluateAll((ths) => ths.findIndex((th) => th.textContent?.includes("Notes")));
    const cell = row.locator(".lit-db-td").nth(notesCol);
    await cell.scrollIntoViewIfNeeded();
    await cell.tap();
    await page.keyboard.type("Edited by tap");
    await page.keyboard.press("Enter");
    await expect(cell).toContainText("Edited by tap");
    await check(page, "db-cell-edited");

    // Tapping a title opens the row full screen.
    await page.locator(".lit-db-title-text", { hasText: "Write the launch post" }).tap();
    const peek = page.locator(".lit-db-peek");
    await expect(peek).toBeVisible();
    const vp = page.viewportSize()!;
    const pb = (await peek.boundingBox())!;
    expect(Math.round(pb.width)).toBe(vp.width);
    await check(page, "db-peek");
    for (const [width, height] of [[320, 568], [852, 393]]) {
      await page.setViewportSize({ width, height });
      const controls = peek.locator(".lit-db-peek-controls");
      await expect(controls).toBeInViewport({ ratio: 1 });
      expect(await peek.locator(".lit-db-peek-btn").first().evaluate(el => el.clientWidth)).toBeGreaterThanOrEqual(36);
    }
    await page.setViewportSize(vp);
    await peek.locator(".lit-db-peek-btn").first().tap();
    await expect(peek).toHaveCount(0);

    // "New" adds a row and opens it.
    await page.locator(".lit-db-new-main").tap();
    await expect(peek).toBeVisible();
    await page.locator(".lit-db-peek-title").tap();
    await page.keyboard.type("Added on a phone");
    await peek.locator(".lit-db-peek-btn").first().tap();
    await expect(page.locator(".lit-db-title-text", { hasText: "Added on a phone" })).toBeVisible();

    // Filter menu: a bottom sheet.
    await page.locator(".lit-db-tools button").first().tap();
    await expect(page.locator(".lit-sheet")).toBeVisible();
    await check(page, "db-filter-menu");
    await closeSheet(page);

    // Every view.
    for (const [tab, body] of [
      ["Board", ".lit-db-body-board"],
      ["List", ".lit-db-body-list"],
      ["Calendar", ".lit-db-body-calendar"],
      ["Gallery", ".lit-db-body-gallery"],
    ]) {
      await page.locator(".lit-db-tab", { hasText: tab }).tap();
      await expect(page.locator(body)).toBeVisible();
      await check(page, `db-${tab.toLowerCase()}`);
    }
    // The board scrolls sideways inside its own box.
    await page.locator(".lit-db-tab", { hasText: "Board" }).tap();
    const board = page.locator(".lit-db-board-scroll").first();
    expect(await board.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
  });
});
