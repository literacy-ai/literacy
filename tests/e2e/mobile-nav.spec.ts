import { test, expect, devices, type Browser, type Locator, type Page } from "@playwright/test";
import { watchErrors, pageErrors, uniq, startEmpty, signIn } from "./fixtures";

// Phone navigation and app chrome: the drawer's tree, Trash, Inbox, Settings, Export,
// toasts and menus, driven by taps on an emulated phone (iPhone 15 on WebKit, Pixel 7
// on Chromium). Tap targets are measured: at least 36px.

const BROWSER = process.env.E2E_BROWSER ?? "chromium";
type Phone = "iPhone 15" | "Pixel 7";
const PHONE: Phone = BROWSER === "webkit" ? "iPhone 15" : "Pixel 7";
const MIN = 36;

test.skip(BROWSER === "firefox", "Firefox has no mobile emulation");

const sidebarButton = (page: Page) => page.getByRole("navigation", { name: "Quick actions" }).getByRole("button", { name: "Open sidebar" });

async function phoneUser(browser: Browser, phone: Phone, name: string) {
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

async function api(page: Page, method: string, path: string, data?: unknown) {
  const res = await page.request.fetch(`/api/${path}`, { method, data });
  expect(res.ok(), `${method} ${path}: ${res.status()}`).toBeTruthy();
  return res.json();
}

const drawerOpen = (page: Page) => page.locator(".lit-app.lit-drawer-open");
async function openDrawer(page: Page) {
  await sidebarButton(page).tap();
  await expect(drawerOpen(page)).toHaveCount(1);
  await expect.poll(async () => (await page.locator(".lit-sidebar").boundingBox())?.x).toBe(0);
}
async function closeSheet(page: Page) {
  const n = await page.locator(".lit-sheet").count();
  await page.locator(".lit-sheet-backdrop").last().tap({ position: { x: 20, y: 20 } });
  await expect(page.locator(".lit-sheet")).toHaveCount(n - 1);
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

/** Simulate the on-screen keyboard: the visual viewport shrinks to `height`. */
const keyboard = (page: Page, height: number) =>
  page.evaluate((height) => {
    const viewport = window.visualViewport!;
    Object.defineProperties(viewport, { height: { value: height, configurable: true }, offsetTop: { value: 0, configurable: true } });
    viewport.dispatchEvent(new Event("resize"));
  }, height);

/** Every matching element is at least `min` px wide and tall. */
async function expectTappable(targets: Locator, what: string, min = MIN) {
  const n = await targets.count();
  expect(n, `${what}: on screen`).toBeGreaterThan(0);
  for (let i = 0; i < n; i++) {
    const box = (await targets.nth(i).boundingBox())!;
    expect(box, `${what} #${i}`).toBeTruthy();
    expect(Math.round(Math.min(box.width, box.height)), `${what} #${i}: ${Math.round(box.width)}x${Math.round(box.height)}`).toBeGreaterThanOrEqual(min);
  }
}

/** What is under a screen point: the element's class names (or tag). */
const hitAt = (page: Page, x: number, y: number) =>
  page.evaluate(([x, y]) => {
    const el = document.elementFromPoint(x, y) as HTMLElement | null;
    return el ? `${el.tagName.toLowerCase()} ${el.className}` : "";
  }, [x, y]);

const editingFocused = (page: Page) =>
  page.evaluate(() => !!document.activeElement?.matches("input, textarea, [contenteditable='true']"));

test.describe(`phone navigation: ${PHONE}`, () => {
  let page: Page;
  test.beforeEach(async ({ browser }, info) => {
    page = await phoneUser(browser, PHONE, `Phone nav ${info.workerIndex}`);
  });
  test.afterEach(async () => {
    expect(pageErrors(page), "browser errors during the test").toEqual([]);
    await page.context().close();
  });

  test("Trash opens without the keyboard, its filters are sheets, its buttons are big enough", async () => {
    const parent = await api(page, "POST", "pages", { title: uniq("Trash home"), isPrivate: true });
    const child = await api(page, "POST", "pages", { title: uniq("Binned"), parentId: parent.id });
    await api(page, "DELETE", `pages/${child.id}`);
    await openDrawer(page);
    await page.locator(".lit-sidebar-bottom").getByRole("button", { name: "Trash", exact: true }).tap();
    const trash = page.locator(".lit-sheet .lit-trash");
    await expect(trash.locator(".lit-trash-item", { hasText: child.title })).toBeVisible();
    expect(await editingFocused(page), "no field focused (no keyboard)").toBe(false);
    await expectTappable(trash.locator(".lit-trash-item", { hasText: child.title }).locator(".lit-trash-actions button"), "Restore/Delete");

    for (const chip of ["Last edited by", "In"]) {
      await trash.locator(".lit-trash-chip-main", { hasText: chip }).tap();
      const menu = page.locator(".lit-sheet.lit-trash-filter-menu");
      await expect(menu).toBeVisible();
      await settle(page);
      expect(await editingFocused(page), `${chip}: no field focused`).toBe(false);
      // A sheet along the bottom of the screen, its options in view.
      const box = (await menu.boundingBox())!;
      expect(Math.round(box.y + box.height)).toBe(page.viewportSize()!.height);
      await expect(menu.getByRole("option").first()).toBeInViewport({ ratio: 1 });
      await closeSheet(page);
      await expect(trash).toBeVisible();
    }
  });

  test("tree: a database lines up with the pages beside it, though it has no chevron", async () => {
    const parent = await api(page, "POST", "pages", { title: uniq("Shelf"), isPrivate: true });
    const sub = await api(page, "POST", "pages", { title: uniq("A page"), parentId: parent.id });
    const db = await api(page, "POST", "pages", { title: uniq("A database"), parentId: parent.id, kind: "database" });
    await openDrawer(page);
    await page.locator(".lit-sidebar .lit-tree-item", { hasText: parent.title }).first().locator(".lit-tree-toggle").tap();
    const x = async (title: string, part: string) =>
      (await page.locator(".lit-sidebar .lit-tree-item", { hasText: title }).first().locator(part).boundingBox())!.x;
    await expect(page.locator(".lit-sidebar .lit-tree-item", { hasText: db.title })).toBeVisible();
    expect(await x(db.title, ".lit-tree-icon > *")).toBeCloseTo(await x(sub.title, ".lit-tree-icon > *"), 0);
    expect(await x(db.title, ".lit-tree-title")).toBeCloseTo(await x(sub.title, ".lit-tree-title"), 0);
  });

  test("tree: a tap anywhere in the chevron's column expands the row instead of opening it", async () => {
    const parent = await api(page, "POST", "pages", { title: uniq("Folder"), isPrivate: true });
    const child = await api(page, "POST", "pages", { title: uniq("Inside"), parentId: parent.id });
    await openDrawer(page);
    const row = page.locator(".lit-sidebar .lit-tree-item", { hasText: parent.title }).first();
    const toggle = row.locator(".lit-tree-toggle");
    const rowHeight = await row.evaluate((el) => el.clientHeight);
    const t = (await toggle.boundingBox())!;
    expect(Math.round(t.height), "toggle fills the row height").toBe(rowHeight);
    expect(t.width).toBeGreaterThanOrEqual(40);
    // Near the row's top edge, where the old 22px-tall chevron left the page link.
    await page.touchscreen.tap(t.x + t.width / 2, t.y + 3);
    await expect(page.locator(".lit-sidebar .lit-tree-item", { hasText: child.title })).toBeVisible();
    await expect(page).not.toHaveURL(new RegExp(parent.id));
    await expect(drawerOpen(page)).toHaveCount(1);
  });

  test("Inbox: an X closes it back to the drawer; the reply box stays above the keyboard", async ({ browser }) => {
    const note = await api(page, "POST", "pages", { title: uniq("Review notes") });
    await api(page, "POST", `agent/pages/${note.id}/blocks`, {
      markdown: ["Synthetic plan for the review.", ...Array.from({ length: 4 }, (_, i) => `Filler line ${i + 1}`)].join("\n\n"),
    });
    const other = await signIn(browser, uniq("Reviewer"));
    try {
      await api(other, "POST", `agent/pages/${note.id}/comments`, { quote: "Synthetic plan", text: "Looks good, one question." });
    } finally {
      await other.context().close();
    }
    await expect
      .poll(async () => ((await api(page, "GET", "inbox?view=inbox")).items as { page: { id: string } }[]).some((i) => i.page.id === note.id), {
        timeout: 20_000,
      })
      .toBe(true);

    await openDrawer(page);
    await page.locator(".lit-sidebar .lit-inbox-btn").tap();
    const panel = page.locator(".lit-inbox-panel");
    await expect(panel).toBeVisible();
    await expect(drawerOpen(page)).toHaveCount(0);
    // An X, not the desktop "«" (which reads as "collapse the sidebar").
    const close = panel.getByRole("button", { name: "Close inbox" });
    await expect(close.locator("path")).toHaveAttribute("d", "m5.5 5.5 9 9M14.5 5.5l-9 9");
    await expectTappable(close, "Close inbox");

    // With no keyboard the panel fills the screen.
    const full = page.viewportSize()!.height;
    expect(Math.round((await panel.boundingBox())!.height)).toBe(full);

    const item = panel.locator(".lit-inbox-item", { hasText: "Looks good" });
    await item.getByRole("button", { name: "Reply" }).tap();
    const reply = item.getByRole("textbox", { name: "Reply" });
    await expect(reply).toBeFocused();
    await expectTappable(item.getByRole("button", { name: "Send reply" }), "Send reply");
    // The keyboard covers the bottom 45%: the panel ends at it and the box is above it.
    const kbTop = Math.round(full * 0.55);
    await keyboard(page, kbTop);
    await expect.poll(async () => Math.round(((b) => b.y + b.height)((await panel.boundingBox())!))).toBe(kbTop);
    await expect.poll(async () => { const b = (await item.locator(".lit-inbox-reply").boundingBox())!; return b.y >= 0 && b.y + b.height <= kbTop; }).toBe(true);
    await keyboard(page, full);
    await expect.poll(async () => Math.round((await panel.boundingBox())!.height)).toBe(full);

    // Closing goes back to the drawer it was opened from.
    await page.keyboard.press("Escape");
    await close.tap();
    await expect(panel).toHaveCount(0);
    await expect(drawerOpen(page)).toHaveCount(1);
  });

  test("Export is a titled bottom sheet with finger-sized controls", async () => {
    const note = await api(page, "POST", "pages", { title: uniq("Export me"), isPrivate: true });
    await page.goto(`/p/${note.id}`);
    await page.locator(".lit-topbar [title='Style, export, and more…']").tap();
    await page.locator(".lit-sheet").getByRole("button", { name: "Export", exact: true }).tap();
    const dialog = page.getByRole("dialog", { name: "Export" });
    await expect(dialog.getByRole("heading", { name: "Export" })).toBeVisible();
    await settle(page);
    const box = (await dialog.boundingBox())!;
    const vh = page.viewportSize()!.height;
    expect(box.height, "a card, not the full screen").toBeLessThan(vh * 0.6);
    expect(Math.round(box.y + box.height), "along the bottom").toBe(vh);
    await expectTappable(dialog.getByRole("combobox", { name: "Export format" }), "Export format", 36);
    const check = dialog.getByRole("checkbox");
    const c = (await check.boundingBox())!;
    expect(Math.min(c.width, c.height), "Include subpages checkbox").toBeGreaterThanOrEqual(20);
    await expectTappable(dialog.getByRole("button"), "Export buttons");
    await dialog.getByRole("button", { name: "Cancel" }).tap();
    await expect(dialog).toHaveCount(0);
  });

  test("toasts sit away from sheets and the drawer footer, stay short, and only take taps on their own box", async () => {
    const toast = (message: string, action = false) =>
      page.evaluate(([message, action]) => {
        window.dispatchEvent(
          new CustomEvent("literacy:toast", { detail: { message, action: action ? { label: "Undo", onClick: () => {} } : undefined } }),
        );
      }, [message, action] as const);
    await openDrawer(page);
    await toast("Copied link to the page");
    await toast("Page restored");
    await toast("Moved to Trash", true);
    const toasts = page.locator(".lit-toast");
    await expect(toasts.filter({ visible: true })).toHaveCount(2);
    await expectTappable(page.locator(".lit-toast-action").filter({ visible: true }), "toast Undo");
    const footer = (await page.locator(".lit-sidebar-bottom").boundingBox())!;
    for (const t of await toasts.filter({ visible: true }).all()) {
      const b = (await t.boundingBox())!;
      expect(b.y + b.height <= footer.y || b.y >= footer.y + footer.height, "toast clear of the drawer footer").toBe(true);
      expect(b.height, "two lines at most").toBeLessThanOrEqual(64);
    }
    // The footer's Trash button takes the tap.
    const trashBtn = page.locator(".lit-sidebar-bottom").getByRole("button", { name: "Trash", exact: true });
    const tb = (await trashBtn.boundingBox())!;
    expect(await hitAt(page, tb.x + tb.width / 2, tb.y + tb.height / 2)).not.toContain("lit-toast");
    // Beside a toast, inside the toasts' column, the page below gets the tap.
    const first = (await toasts.filter({ visible: true }).first().boundingBox())!;
    const gapY = first.y + first.height + 3;
    expect(await hitAt(page, first.x + 4, gapY)).not.toContain("lit-toast");

    // Over a bottom sheet: the toasts stay above it.
    await page.keyboard.press("Escape");
    await expect(drawerOpen(page)).toHaveCount(0);
    const note = await api(page, "POST", "pages", { title: uniq("Toast page"), isPrivate: true });
    await page.goto(`/p/${note.id}`);
    await page.locator(".lit-topbar [title='Style, export, and more…']").tap();
    const sheet = page.locator(".lit-sheet");
    await expect(sheet).toBeVisible();
    await settle(page);
    await toast("Moved to Trash", true);
    await toast("Copied link to the page");
    // (A tall sheet leaves room for only the newest.)
    await expect(toasts.filter({ hasText: "Copied link" })).toBeVisible();
    const s = (await sheet.boundingBox())!;
    for (const t of await toasts.filter({ visible: true }).all()) {
      const b = (await t.boundingBox())!;
      expect(b.y + b.height, "toast above the sheet").toBeLessThanOrEqual(s.y);
    }
  });

  test("top bar: parent pages and the page menu have different icons", async () => {
    const parent = await api(page, "POST", "pages", { title: uniq("Parent"), isPrivate: true });
    const child = await api(page, "POST", "pages", { title: uniq("Child"), parentId: parent.id });
    await page.goto(`/p/${child.id}`);
    const parents = page.locator(".lit-topbar").getByRole("button", { name: "Parent pages" });
    const menu = page.locator(".lit-topbar [title='Style, export, and more…']");
    await expect(parents).toBeVisible();
    const icon = (l: Locator) => l.locator("svg").evaluate((el) => el.innerHTML);
    expect(await icon(parents)).not.toBe(await icon(menu));
    await parents.tap();
    await expect(page.locator(".lit-sheet").getByText(parent.title)).toBeVisible();
  });

  test("Settings: big switches, a tappable row label, dropdowns and agent tabs big enough", async () => {
    await openDrawer(page);
    await page.locator(".lit-sidebar-bottom").getByRole("button", { name: "Settings", exact: true }).tap();
    await page.locator("#lit-ws-tab-preferences").tap();
    const row = page.locator(".lit-set-row[data-setting='week-start']");
    const sw = row.getByRole("switch");
    const b = (await sw.boundingBox())!;
    expect(b.width).toBeGreaterThanOrEqual(44);
    expect(b.height).toBeGreaterThanOrEqual(26);
    const before = await sw.getAttribute("aria-checked");
    await row.locator(".lit-set-row-label").tap();
    await expect(sw).toHaveAttribute("aria-checked", before === "true" ? "false" : "true");
    await row.locator(".lit-set-row-label").tap();
    await expect(sw).toHaveAttribute("aria-checked", before!);
    // Just above or below the switch still hits it.
    expect(await hitAt(page, b.x + b.width / 2, b.y - 4)).toContain("lit-set-switch");
    expect(await hitAt(page, b.x + b.width / 2, b.y + b.height + 4)).toContain("lit-set-switch");
    await expectTappable(page.locator(".lit-ws-content .lit-set-dropdown").filter({ visible: true }), "Settings dropdowns");

    await page.locator("#lit-ws-tab-connections").tap();
    await expect(page.locator(".lit-agent-tab").first()).toBeVisible();
    await expectTappable(page.locator(".lit-agent-tab"), "AI agent tabs");
    const copies = page.locator(".lit-agent-snippet-copy, .lit-agent-copy").filter({ visible: true });
    if (await copies.count()) await expectTappable(copies, "AI agent copy buttons");
  });

  test("share level, trashed-page banner: buttons big enough", async () => {
    const note = await api(page, "POST", "pages", { title: uniq("Shared") });
    await page.goto(`/p/${note.id}`);
    await page.locator(".lit-topbar-btn", { hasText: "Share" }).tap();
    await expect(page.locator(".lit-sheet.lit-share")).toBeVisible();
    await expectTappable(page.locator(".lit-sheet.lit-share button.lit-share-level"), "Share access level");
    await closeSheet(page);
    await api(page, "DELETE", `pages/${note.id}`);
    await page.reload();
    await expect(page.locator(".lit-deleted-banner")).toBeVisible();
    await expectTappable(page.locator(".lit-deleted-banner .lit-banner-btn"), "banner buttons");
  });

  test("menus: chevrons, no tabs or peek, no shortcut hints, dark dim, centered landscape sheets", async () => {
    const note = await api(page, "POST", "pages", { title: uniq("Menu page"), isPrivate: true });
    await page.goto(`/p/${note.id}`);
    await openDrawer(page);
    // Section collapse: a chevron, not inward arrows that look like an X.
    const collapse = page.locator(".lit-sidebar .lit-section-collapse").first();
    await expect(collapse.locator("path")).toHaveAttribute("d", /^(M5\.5 8 10 12\.5 14\.5 8|M8 5\.5 12\.5 10 8 14\.5)$/);
    // The row menu has no tabs or side peek on a phone.
    const row = page.locator(".lit-sidebar .lit-tree-item", { hasText: note.title }).first();
    await row.getByTitle("More page actions").tap();
    const sheet = page.locator(".lit-sheet");
    await expect(sheet.getByText("Copy link")).toBeVisible();
    await expect(sheet.getByText("Open in new tab")).toHaveCount(0);
    await expect(sheet.getByText("Open in side peek")).toHaveCount(0);
    await closeSheet(page);
    await page.keyboard.press("Escape");
    await expect(drawerOpen(page)).toHaveCount(0);

    // The page menu shows no keyboard shortcuts.
    await page.locator(".lit-topbar [title='Style, export, and more…']").tap();
    await expect(sheet).toBeVisible();
    const shortcuts = await sheet.locator(".lit-menu-hint, kbd").filter({ visible: true }).allInnerTexts();
    expect(shortcuts.filter((t) => /⌘|⌥|⇧|Ctrl|Alt\+|Shift\+/.test(t))).toEqual([]);
    expect(await sheet.innerText()).not.toMatch(/⌘|Ctrl\+/);
    await closeSheet(page);

    // Dark mode: a stronger dim behind sheets.
    await page.evaluate(() => (document.documentElement.dataset.theme = "dark"));
    await page.locator(".lit-topbar [title='Style, export, and more…']").tap();
    await expect(page.locator(".lit-sheet-backdrop")).toHaveCSS("background-color", "rgba(0, 0, 0, 0.6)");
    await closeSheet(page);
    await page.evaluate(() => (document.documentElement.dataset.theme = "light"));

    // Landscape: a centered sheet, not a strip across the whole screen.
    await page.setViewportSize({ width: 852, height: 393 });
    await page.locator(".lit-topbar [title='Style, export, and more…']").tap();
    await settle(page);
    const b = (await sheet.boundingBox())!;
    expect(b.width).toBeLessThanOrEqual(560);
    expect(Math.abs(b.x + b.width / 2 - 426)).toBeLessThanOrEqual(1);
    await closeSheet(page);
  });
});
