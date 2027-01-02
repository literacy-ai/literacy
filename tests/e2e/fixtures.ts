import { test as base, expect, type Browser, type BrowserContext, type Page } from "@playwright/test";

export const DEMO_URL = `http://localhost:${Number(process.env.E2E_PORT ?? 3100) + 1}`;

/** Show the empty workspace at "/", as after closing every page, instead of a first visit's Welcome. */
export const startEmpty = (context: BrowserContext) => context.addInitScript(() => {
  // Embedded frames and blank tabs have no storage of their own.
  if (window === top && location.protocol.startsWith("http") && !localStorage.getItem("lit:last")) localStorage.setItem("lit:last", "none");
});

/** Sign in with the local dev login and return a ready page on the empty workspace. `firstVisit` opens Welcome like a new person's browser. */
export async function signIn(browser: Browser, name: string, baseURL = `http://localhost:${process.env.E2E_PORT ?? 3100}`, { firstVisit = false } = {}) {
  const context = await browser.newContext({ baseURL, viewport: { width: 1440, height: 900 } });
  if (!firstVisit) await startEmpty(context);
  const page = await context.newPage();
  watchErrors(page);
  const res = await page.request.post("/auth/dev", { data: { name } });
  expect(res.ok()).toBeTruthy();
  await page.goto("/");
  await expect(page.locator(".lit-sidebar")).toBeVisible();
  return page;
}

const errors = new WeakMap<Page, string[]>();

/** Collect console errors and uncaught exceptions; tests assert none happened. */
export function watchErrors(page: Page) {
  const list: string[] = [];
  errors.set(page, list);
  page.on("pageerror", (e) => {
    if (benignPageErrors.some((re) => re.test(e.message))) return;
    list.push(`pageerror: ${e.message}`);
  });
  page.on("console", (m) => {
    if (m.type() !== "error") return;
    const t = m.text();
    // Expected while a server restarts or a socket reconnects.
    if (/WebSocket connection to .* failed/.test(t)) return;
    if (/Failed to load resource: the server responded with a status of 40[134]/.test(t)) return;
    // WebKit on Linux does not know the viewport's "interactive-widget" key and says so as an error.
    if (/^Viewport argument key "interactive-widget" not recognized and ignored\.?$/.test(t)) return;
    // Firefox reports a font it was still loading when the page navigated away (NS_BINDING_ABORTED).
    if (/downloadable font: download failed .* status=2152398850 /.test(t)) return;
    list.push(`console: ${t}`);
  });
}

// WebKit reports the spec's benign "ResizeObserver loop completed with
// undelivered notifications" (seen while BlockNote's formatting toolbar is
// open) as an uncaught error; Chromium fires the same event but Playwright
// doesn't report it there. It isn't an exception and nothing breaks.
const benignPageErrors = [/^ResizeObserver loop completed with undelivered notifications\.?$/];

export function pageErrors(page: Page) {
  return errors.get(page) ?? [];
}

let counter = 0;
export const uniq = (s: string) => `${s} ${Date.now().toString(36)}${(counter++).toString(36)}`;

/** Match navigation by ID, before or after the readable title is available. */
/** A page's address. An open database's also names its view (?v=<view id>). */
export function pageRoute(id: string, suffix = "") {
  return new RegExp(`/p/${id}(?:/[^/?#]+)?(?:\\?v=[^&#]+)?${suffix}$`);
}

/** Create a page through the API (fast setup) and open it. */
export async function newPage(page: Page, body: Record<string, unknown> = {}) {
  const res = await page.request.post("/api/pages", { data: body });
  expect(res.ok()).toBeTruthy();
  const p = await res.json();
  await page.goto(`/p/${p.id}`);
  return p as { id: string; title: string };
}

/** The editor's contenteditable once it has synced. */
export async function editor(page: Page, timeout?: number) {
  const ed = page.locator(".lit-editor:not(.lit-loading) .bn-editor");
  await expect(ed).toBeVisible({ timeout });
  return ed;
}

let launched: Browser | undefined;
export const test = base.extend<{ user: Page; freshUser: boolean; keepPages: boolean; closePages: void }, { browser: Browser }>({
  browser: [async ({ browser }, use) => {
    launched = browser;
    await use(browser);
    launched = undefined;
  }, { scope: "worker" }],
  // Pages left open add up to gigabytes over a file. Close them after each test, except those opened
  // before it, or all of them where tests share people (keepPages).
  keepPages: [false, { option: true }],
  closePages: [async ({ keepPages }, use) => {
    const shared = new Set(launched?.contexts());
    await use();
    if (keepPages) return;
    await Promise.all((launched?.contexts() ?? []).filter((c) => !shared.has(c)).map((c) => c.close()));
  }, { auto: true }],
  // Drag tests need a short Private section so both endpoints fit on screen.
  freshUser: [false, { option: true }],
  user: async ({ browser, freshUser }, use, info) => {
    const page = await signIn(browser, freshUser ? uniq("Tester") : `Tester ${info.workerIndex}`);
    await use(page);
    expect(pageErrors(page), "browser errors during the test").toEqual([]);
    await page.context().close();
  },
});

export { expect };

/** Preserve existing screenshot paths and show the same captures in the Playwright report. */
export async function visualShot(page: Page, path: string) {
  await page.screenshot({ path, animations: "disabled" });
  await test.info().attach(path.split("/").pop()!, { path, contentType: "image/png" });
}

/** Editor text without other users' cursor labels. */
export async function docText(ed: import("@playwright/test").Locator) {
  return ed.evaluate((el) => {
    const c = el.cloneNode(true) as HTMLElement;
    c.querySelectorAll("[class*='collaboration-cursor']").forEach((n) => n.remove());
    return (c.textContent ?? "").replace(/⁠/g, "");
  });
}

// ---- helpers shared by the sidebar / pages / search / trash / templates / history / import / demo specs

/** Create a page through the API without navigating to it. */
export async function apiPage(page: Page, body: Record<string, unknown> = {}) {
  const res = await page.request.post("/api/pages", { data: body });
  expect(res.ok(), await res.text()).toBeTruthy();
  return (await res.json()) as { id: string; title: string; parentId: string | null; isPrivate: boolean };
}

/** A sidebar section ("Favorites", "Private", "Workspace", "Recents"). */
export function sidebarSection(page: Page, title: string) {
  return page.locator(".lit-sidebar .lit-section", {
    has: page.locator(".lit-section-title", { hasText: new RegExp(`^${title}$`) }),
  });
}

/** A tree row in the sidebar, optionally inside one section. */
export function treeItem(page: Page, title: string, section?: string) {
  const scope = section ? sidebarSection(page, section) : page.locator(".lit-sidebar");
  return scope.locator(".lit-tree-item", { has: page.locator(".lit-tree-title", { hasText: title }) }).first();
}

/** Titles of the rows directly rendered in a sidebar section, top to bottom. */
export async function sectionTitles(page: Page, section: string) {
  return sidebarSection(page, section).locator(".lit-tree-item .lit-tree-title").allTextContents();
}

/** The sidebar tree as the server sees it for this user. */
export async function apiTree(page: Page) {
  const res = await page.request.get("/api/tree");
  expect(res.ok()).toBeTruthy();
  return (await res.json()) as { id: string; parentId: string | null; title: string; isPrivate: boolean; position: number }[];
}

/** Open the "•••" menu of a sidebar row. */
export async function openItemMenu(page: Page, item: import("@playwright/test").Locator) {
  await item.hover();
  await item.locator("[title='More page actions']").click();
  const menu = page.locator(".lit-popover").last();
  await expect(menu).toBeVisible();
  return menu;
}

/** Open the top bar "•••" page menu. */
export async function openPageMenu(page: Page) {
  await page.locator(".lit-topbar [title='Style, export, and more…']").click();
  const menu = page.locator(".lit-popover").last();
  await expect(menu).toBeVisible();
  return menu;
}

/** Open the page menu's "Appearance & layout" submenu (style, small text, full width). */
export async function openAppearance(page: Page) {
  const menu = await openPageMenu(page);
  await menu.locator(".lit-menu-item", { hasText: "Appearance" }).click();
  const sub = page.locator(".lit-popover").last();
  await expect(sub.locator(".lit-font-opt").first()).toBeVisible();
  return sub;
}

/** Native HTML5 drag of one sidebar row onto another, at the top/middle/bottom of the target. */
export async function dragRow(
  page: Page,
  from: import("@playwright/test").Locator,
  to: import("@playwright/test").Locator,
  where: "before" | "inside" | "after",
) {
  const box = (await to.boundingBox())!;
  const y = where === "before" ? 3 : where === "after" ? box.height - 3 : box.height / 2;
  await from.dragTo(to, { targetPosition: { x: Math.min(60, box.width / 2), y } });
}

/** "Meta" or "Control": the app's Mod key for this browser (it follows navigator.platform, not the host). */
export async function modKey(page: Page) {
  return (await page.evaluate(() => /Mac|iPhone|iPad/i.test(navigator.platform))) ? "Meta" : "Control";
}

/**
 * Let the page read (and write) the system clipboard. Chromium takes both
 * permissions; WebKit only knows "clipboard-read" (writes need no grant).
 */
export async function grantClipboard(page: Page) {
  const name = page.context().browser()?.browserType().name();
  if (name === "chromium") await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  else if (name === "webkit") await page.context().grantPermissions(["clipboard-read"]);
}

/** Turn the focused paragraph into an explicit page link. */
export async function createPageBlock(page: Page) {
  await page.keyboard.type(uniq("Linked"));
  await page.keyboard.press(process.platform === "darwin" ? "Meta+Alt+Digit9" : "Control+Shift+Digit9");
  const link = (await editor(page)).locator(".lit-mention");
  await expect(link).toBeVisible();
  return link;
}
