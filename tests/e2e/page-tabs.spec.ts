import type { Locator, Page } from "@playwright/test";
import { pageRoute, test, expect, apiPage, editor, modKey, openItemMenu, treeItem, uniq } from "./fixtures";
import { api, cell, makeDb, openDb, row } from "./dbHelpers";

async function desktop(page: Page) {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "userAgent", { value: navigator.userAgent + " LiteracyDesktop/1" });
  });
}

async function desktopOn(page: Page, platform: string) {
  await desktop(page);
  await page.addInitScript(value => Object.defineProperty(navigator, "platform", { value }), platform);
}

const tabs = (page: Page) => page.getByRole("tablist", { name: "Page tabs" });
const tab = (page: Page, name: string) => tabs(page).getByRole("tab", { name, exact: true });

const picker = (page: Page) => page.getByRole("combobox", { name: "Open page in new tab" });

async function pickTab(page: Page, title: string) {
  await picker(page).fill(title);
  await picker(page).press("Enter");
  await expect(picker(page)).toHaveCount(0);
}

async function active(page: Page, item: { id: string; title: string }) {
  await expect(tab(page, item.title)).toHaveAttribute("aria-selected", "true");
  await expect(page).toHaveURL(pageRoute(item.id));
  await expect(page.locator(".lit-title")).toHaveValue(item.title);
}

test("desktop Cmd arrows match Back and Forward after leaving Hebrew text or a title", async ({ user: page }) => {
  test.skip(process.platform !== "darwin");
  await desktop(page);
  const first = await apiPage(page, { title: uniq("Previous") });
  const second = await apiPage(page, { title: uniq("Next") });
  await page.goto(`/p/${first.id}`);
  await treeItem(page, second.title).click();
  await active(page, second);
  const ed = await editor(page);
  await ed.click();
  await page.keyboard.insertText("שלום");
  await page.keyboard.press("Meta+ArrowRight");
  await page.keyboard.insertText("א");
  await expect(ed).toHaveText("אשלום");
  await page.keyboard.press("Escape");
  await page.keyboard.press("Meta+ArrowLeft");
  await active(page, first);
  const title = page.locator(".lit-title");
  const renamed = uniq("Updated");
  await title.fill(renamed);
  await title.press("Escape");
  await expect(title).not.toBeFocused();
  await page.keyboard.press("Meta+ArrowRight");
  await active(page, second);
  await expect(await editor(page)).toHaveText("אשלום");
  await expect(page.locator(".lit-tab-history [aria-label=Forward]")).toBeDisabled();
  await page.keyboard.press("Meta+ArrowLeft");
  await active(page, { ...first, title: renamed });
  await page.reload();
  await expect(title).toHaveValue(renamed);
});

test("desktop opens background and foreground tabs, replaces the current page and restores open tabs", async ({ user: page }) => {
  await desktop(page);
  const start = await apiPage(page, { title: uniq("Start") });
  const notes = await apiPage(page, { title: uniq("Notes") });
  const tasks = await apiPage(page, { title: uniq("Tasks") });
  const wiki = await apiPage(page, { title: uniq("Wiki") });
  await page.goto(`/p/${start.id}`);
  await active(page, start);

  await treeItem(page, notes.title).click({ modifiers: [await modKey(page)] });
  await expect(tab(page, notes.title)).toBeVisible();
  await active(page, start);
  await treeItem(page, tasks.title).click({ button: "middle" });
  await expect(tab(page, tasks.title)).toBeVisible();
  await active(page, start);
  const menu = await openItemMenu(page, treeItem(page, wiki.title));
  await menu.getByText("Open in new tab", { exact: true }).click();
  await active(page, wiki);
  await expect(tabs(page).locator(".lit-tab-label")).toHaveText([start.title, wiki.title, tasks.title, notes.title]);
  expect(page.context().pages()).toHaveLength(1);

  await page.getByRole("button", { name: "Close tab: " + tasks.title }).click();
  await expect(tab(page, tasks.title)).toHaveCount(0);
  await active(page, wiki);
  await treeItem(page, tasks.title).click();
  await active(page, tasks);
  await expect(tab(page, wiki.title)).toHaveCount(0);

  await page.reload();
  await active(page, tasks);
  await expect(tab(page, start.title)).toBeVisible();
  await expect(tab(page, notes.title)).toBeVisible();
  await expect(tab(page, wiki.title)).toHaveCount(0);
  await page.getByRole("button", { name: "New tab", exact: true }).click();
  await pickTab(page, wiki.title);
  await active(page, wiki);
  await expect(tabs(page).locator(".lit-tab-label")).toHaveText([start.title, tasks.title, wiki.title, notes.title]);
  await tab(page, wiki.title).press("ArrowLeft");
  await active(page, tasks);
  await tab(page, tasks.title).press("Delete");
  await expect(tab(page, tasks.title)).toHaveCount(0);
  await active(page, wiki);
});

for (const platform of ["MacIntel", "Win32"]) {
  test(`desktop tab shortcuts select by number and wrap on ${platform}`, async ({ user: page }) => {
    await desktopOn(page, platform);
    const first = await apiPage(page, { title: uniq("First") });
    const second = await apiPage(page, { title: uniq("Second") });
    const last = await apiPage(page, { title: uniq("Last") });
    await page.goto(`/p/${first.id}`);
    const mod = await modKey(page);
    const prefix = mod === "Meta" ? "⌘" : "Ctrl+";
    await expect(page.locator(".lit-side-searchbox kbd")).toHaveText(prefix + "K");
    await expect(page.locator(".lit-side-searchbox")).toHaveAccessibleName("Search");
    await expect(page.locator(".lit-tab-new")).toHaveAttribute("title", "New tab " + prefix + "T");
    await expect(page.locator(".lit-tab-close")).toHaveAttribute("title", "Close tab " + prefix + "W");
    await expect(page.locator(".lit-topbar-link")).toHaveAttribute("title", "Copy link " + prefix + "L");
    for (const item of [last, second]) {
      await treeItem(page, item.title).click({ button: "middle" });
      await expect(tab(page, item.title)).toBeVisible();
      await active(page, first);
    }
    await expect(tabs(page).locator(".lit-tab-label")).toHaveText([first.title, second.title, last.title]);
    await (await editor(page)).click();
    await page.keyboard.press(`${mod}+2`);
    await active(page, second);
    await expect(page.locator(".lit-tab-close").first()).toHaveAttribute("title", "Close tab " + prefix + "W");
    for (const item of [first, second, last]) {
      await tab(page, item.title).click({ button: "right" });
      const hints = page.locator(".lit-context-menu .lit-menu-hint");
      await expect(hints.filter({ hasText: prefix + "W" })).toBeVisible();
      await page.keyboard.press("Escape");
    }
    await page.keyboard.press(`${mod}+8`);
    await active(page, second);
    await page.keyboard.press(`${mod}+9`);
    await active(page, last);
    await page.keyboard.press(`${mod}+Shift+BracketRight`);
    await active(page, first);
    await page.keyboard.press(`${mod}+Shift+BracketLeft`);
    await active(page, last);
    await page.keyboard.press(`${mod}+1`);
    await active(page, first);
    await tab(page, second.title).click({ button: "right" });
    await page.keyboard.press(`${mod}+w`);
    await expect(tab(page, second.title)).toHaveCount(0);
    await active(page, first);
  });
}

test("switching tabs retains unacknowledged edits and scroll position", async ({ user: page }) => {
  await desktop(page);
  const notes = await apiPage(page, { title: uniq("Long notes") });
  const other = await apiPage(page, { title: uniq("Other") });
  const lines = Array.from({ length: 80 }, (_, i) => "Paragraph " + i);
  const result = await page.request.put(`/api/agent/pages/${notes.id}/content`, { data: { markdown: lines.join("\n\n") } });
  expect(result.ok()).toBe(true);

  // Hold outbound writes only. Switching pages must reuse the draft, even before the server has it.
  let hold = false;
  const queued: (() => void)[] = [];
  await page.routeWebSocket(/\/collab/, ws => {
    const server = ws.connectToServer();
    ws.onMessage(message => {
      if (hold) queued.push(() => server.send(message));
      else server.send(message);
    });
  });
  await page.goto(`/p/${notes.id}`);
  await treeItem(page, other.title).click({ modifiers: [await modKey(page)] });
  const ed = await editor(page);
  await ed.getByText("Paragraph 0", { exact: true }).click();
  hold = true;
  await page.keyboard.type("Draft here");
  await expect(ed).toContainText("Draft here");
  expect(queued.length).toBeGreaterThan(0);
  const scroller = page.locator(".lit-scroller");
  await scroller.evaluate(el => { el.scrollTop = 700; });
  await expect.poll(() => scroller.evaluate(el => el.scrollTop)).toBe(700);
  await tab(page, other.title).click();
  await active(page, other);
  await tab(page, notes.title).click();
  await active(page, notes);
  await expect(await editor(page)).toContainText("Draft here");
  await expect.poll(() => scroller.evaluate(el => el.scrollTop)).toBe(700);
  hold = false;
  for (const send of queued) send();
  await expect.poll(async () => (await page.request.get(`/api/pages/${notes.id}/markdown`)).text()).toContain("Draft here");
});

async function preferences(page: Page) {
  await page.locator(".lit-sidebar .lit-workspace").click();
  await page.locator(".lit-ws-menu").getByRole("button", { name: "Settings" }).click();
  const dialog = page.locator(".lit-ws-settings");
  await dialog.getByRole("tab", { name: "Preferences", exact: true }).click();
  return dialog;
}

test("macOS desktop title controls leave room for tabs, fullscreen and dialogs", async ({ user: page, browserName }) => {
  test.skip(browserName !== "chromium", "Electron uses Chromium drag regions.");
  await desktopOn(page, "MacIntel");
  const item = await apiPage(page, { title: uniq("Title controls") });
  await page.goto(`/p/${item.id}`);
  await active(page, item);
  const strip = page.locator(".lit-tabs-bar");
  const sidebar = page.locator(".lit-sidebar");
  const toggle = sidebar.getByRole("button", { name: "Close sidebar" });
  const reopen = strip.getByRole("button", { name: "Open sidebar" });
  await expect(strip).toHaveCSS("-webkit-app-region", "drag");
  await expect(strip).toHaveCSS("height", "39px");
  expect((await strip.boundingBox())!.y).toBe(0);
  await expect(sidebar.locator(".lit-sidebar-top")).toHaveCSS("-webkit-app-region", "drag");
  for (const item of [toggle, tabs(page), strip.locator(".lit-tab-history"), strip.locator(".lit-tab-new")]) {
    await expect(item).toHaveCSS("-webkit-app-region", "no-drag");
  }
  const position = (await toggle.boundingBox())!;
  expect(position.x).toBeGreaterThanOrEqual(84);
  await toggle.click();
  await expect(sidebar).toHaveCSS("width", "0px");
  await expect.poll(async () => (await reopen.boundingBox())?.x).toBe(position.x);
  await page.evaluate(() => document.documentElement.style.setProperty("--lit-native-zoom", "0.8"));
  expect((await reopen.boundingBox())!.x * 0.8).toBeGreaterThanOrEqual(84);
  await page.evaluate(() => document.documentElement.setAttribute("data-native-fullscreen", ""));
  await expect(strip).toHaveCSS("padding-left", "8px");
  await page.evaluate(() => {
    document.documentElement.removeAttribute("data-native-fullscreen");
    document.documentElement.style.removeProperty("--lit-native-zoom");
  });
  await expect(strip).toHaveCSS("padding-left", "84px");
  await strip.getByRole("tab").first().click({ button: "right" });
  const menu = page.locator(".lit-context-menu");
  await expect(menu).toBeVisible();
  expect((await menu.boundingBox())!.y).toBeGreaterThanOrEqual(39);
  await page.keyboard.press("Escape");
  await page.setViewportSize({ width: 650, height: 460 });
  await page.keyboard.press("Meta+KeyP");
  const palette = page.getByRole("dialog", { name: "Command palette" });
  await expect(palette).toBeVisible();
  expect((await palette.boundingBox())!.y).toBeGreaterThanOrEqual(39);
  await expect(palette.getByRole("combobox")).toBeFocused();
});

test("Windows reserves the caption buttons before overlay geometry arrives", async ({ user: page, browserName }) => {
  test.skip(browserName !== "chromium", "Electron uses Chromium drag regions.");
  await desktopOn(page, "Win32");
  await page.setViewportSize({ width: 650, height: 460 });
  await page.reload();
  const strip = page.locator(".lit-tabs-bar");
  const add = strip.getByRole("button", { name: "New tab", exact: true });
  await expect(page.locator("html")).toHaveAttribute("data-desktop", "");
  await expect(page.locator("html")).not.toHaveAttribute("data-desktop-mac");
  await expect(strip).toHaveCSS("-webkit-app-region", "drag");
  await expect(add).toHaveCSS("-webkit-app-region", "no-drag");
  await expect(strip).toHaveCSS("padding-right", "180px");
  await add.click();
  await expect(picker(page)).toBeFocused();
  await picker(page).press("Escape");
  await expect(strip.getByRole("tab")).toHaveCount(0);
  await page.evaluate(() => document.documentElement.style.setProperty("--lit-native-zoom", "0.8"));
  await expect(strip).toHaveCSS("padding-right", "215px");
  const box = (await add.boundingBox())!;
  expect((box.x + box.width) * .8).toBeLessThanOrEqual(650 * .8 - 140);
  await page.evaluate(() => document.documentElement.setAttribute("data-native-fullscreen", ""));
  await expect(strip).toHaveCSS("padding-right", "40px");
  await expect(strip).toHaveCSS("height", "39px");
});

test("Linux controls at both ends leave tabs and sidebar actions accessible", async ({ user: page, browserName }) => {
  test.skip(browserName !== "chromium", "Electron uses Chromium drag regions.");
  await desktopOn(page, "Linux x86_64");
  const item = await apiPage(page, { title: uniq("Title controls") });
  await page.goto(`/p/${item.id}`);
  await active(page, item);
  // Browser tests have no OS overlay. Simulate a Linux window manager's safe rectangle.
  await page.addStyleTag({ content: `
    :root[data-desktop]:not([data-native-fullscreen]) {
      --lit-title-left: 96px;
      --lit-title-width: calc(100vw - 96px - 50px);
    }` });
  const strip = page.locator(".lit-tabs-bar");
  const toggle = page.locator(".lit-sidebar").getByRole("button", { name: "Close sidebar" });
  await expect(strip).toHaveCSS("padding-left", "8px");
  await expect(strip).toHaveCSS("padding-right", "90px");
  expect((await toggle.boundingBox())!.x).toBeGreaterThanOrEqual(96);
  await toggle.click();
  await expect(strip).toHaveCSS("padding-left", "96px");
  const reopen = strip.getByRole("button", { name: "Open sidebar" });
  expect((await reopen.boundingBox())!.x).toBeGreaterThanOrEqual(96);
  await strip.getByRole("tab").first().click({ button: "right" });
  const menu = page.locator(".lit-context-menu");
  await expect(menu).toBeVisible();
  expect((await menu.boundingBox())!.y).toBeGreaterThanOrEqual(39);
  await page.keyboard.press("Escape");
  await page.evaluate(() => document.documentElement.setAttribute("data-native-fullscreen", ""));
  await expect(strip).toHaveCSS("padding-left", "8px");
  await expect(strip).toHaveCSS("padding-right", "40px");
});

async function toggleTabs(page: Page) {
  const dialog = await preferences(page);
  await dialog.getByRole("switch", { name: "Show page tabs" }).click();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
}

for (const gesture of ["Cmd/Ctrl-click", "Middle-click"]) {
  const middle = gesture === "Middle-click";
  test(`${gesture} opens the row in a browser tab or a Literacy tab and respects nested links`, { tag: "@browsers" }, async ({ user: page }) => {
    const db = await makeDb(page);
    const [alpha, beta] = db.rows;
    await api(page, "PATCH", `pages/${alpha.id}`, { props: { related: [beta.id] } });
    await openDb(page, db);
    const click = (target: Locator) => target.click(middle ? { button: "middle" } : { modifiers: [mod] });
    const mod = await modKey(page);
    const opened = page.context().waitForEvent("page", { timeout: 7000 });
    await click(cell(page, alpha.title, "title"));
    const native = await opened;
    await expect(native).toHaveURL(pageRoute(alpha.id));
    await native.close();
    await expect(page).toHaveURL(pageRoute(db.id));
    await expect(page.locator(".lit-db-peek, .lit-db-textpop")).toHaveCount(0);

    await toggleTabs(page);
    await click(row(page, alpha.title).locator(".lit-db-rowcheck"));
    await expect(tabs(page).getByRole("tab")).toHaveCount(1);
    await click(cell(page, alpha.title, "related").getByRole("link"));
    await expect(tab(page, beta.title)).toBeVisible();
    await expect(tab(page, alpha.title)).toHaveCount(0);
    await click(cell(page, alpha.title, "notes"));
    await expect(tab(page, db.title)).toHaveAttribute("aria-selected", "true");
    await expect(tabs(page).locator(".lit-tab-label")).toHaveText([db.title, alpha.title, beta.title]);
    await tab(page, alpha.title).click();
    await active(page, alpha);
    expect(page.context().pages()).toHaveLength(1);
  });
}

test("dragging tabs keeps the active page and reopening restores the closed position", async ({ user: page }) => {
  await desktop(page);
  const first = await apiPage(page, { title: uniq("First") });
  const second = await apiPage(page, { title: uniq("Second") });
  const third = await apiPage(page, { title: uniq("Third") });
  await page.goto(`/p/${first.id}`);
  await active(page, first);
  const mod = await modKey(page);
  for (const item of [second, third]) await treeItem(page, item.title).click({ modifiers: [mod] });
  await tab(page, third.title).dragTo(tab(page, first.title), { targetPosition: { x: 10, y: 10 } });
  const labels = tabs(page).locator(".lit-tab-label");
  await expect(labels).toHaveText([third.title, first.title, second.title]);
  await active(page, first);
  await tab(page, first.title).click({ button: "middle" });
  await active(page, second);
  await page.keyboard.press(`${mod}+Shift+t`);
  await active(page, first);
  await tab(page, third.title).click({ button: "middle" });
  await page.keyboard.press(`${mod}+p`);
  const input = page.getByRole("combobox", { name: "Search commands" });
  await input.fill("reopen");
  await expect(page.locator(".lit-command-palette kbd").first()).toHaveText(mod === "Meta" ? "⌘⇧T" : "Ctrl ⇧ T");
  await input.press("Enter");
  await active(page, third);
  await expect(labels).toHaveText([third.title, first.title, second.title]);
  await page.reload();
  await expect(labels).toHaveText([third.title, first.title, second.title]);
});

test("closing the only tab clears the workspace and consumes further close shortcuts", async ({ user: page }) => {
  await desktopOn(page, "MacIntel");
  const note = await apiPage(page, { title: uniq("Last note") });
  await page.goto(`/p/${note.id}`);
  await (await editor(page)).click();
  const mod = await modKey(page);
  await page.evaluate(() => {
    window.addEventListener("keydown", e => {
      if (e.code === "KeyW") setTimeout(() => { document.body.dataset.closePrevented = String(e.defaultPrevented); }, 0);
    });
  });
  for (let i = 0; i < 2; i++) {
    await page.evaluate(() => delete document.body.dataset.closePrevented);
    await page.keyboard.press(`${mod}+w`);
    await expect(page.locator("body")).toHaveAttribute("data-close-prevented", "true");
    await expect(page.locator(".lit-tabs-bar").getByRole("tab")).toHaveCount(0);
    await expect(page.locator(".lit-empty-workspace")).toBeVisible();
  }
  await page.keyboard.press(`${mod}+Shift+t`);
  await active(page, note);
});

test("search switches to an open tab and explicit new-tab commands still create a tab", async ({ user: page }) => {
  await desktop(page);
  const here = await apiPage(page, { title: uniq("Current") });
  const other = await apiPage(page, { title: uniq("Destination") });
  await page.goto(`/p/${here.id}`);
  await active(page, here);
  await treeItem(page, other.title).click({ button: "middle" });
  const mod = await modKey(page);
  for (const key of ["Enter", `${mod}+Enter`]) {
    await page.keyboard.press(`${mod}+k`);
    const input = page.locator(".lit-qs-input");
    await input.fill(other.title);
    await expect(page.locator(".lit-qs-item-selected .lit-qs-meta")).toHaveText("Switch to tab");
    await input.press(key);
    await expect(input).toHaveCount(0);
    await expect(tab(page, here.title)).toBeVisible();
    if (key === "Enter") {
      await active(page, other);
      await tab(page, here.title).click();
    }
  }
  await expect(tab(page, other.title)).toHaveCount(2);
  await expect(tab(page, other.title).first()).toHaveAttribute("aria-selected", "true");
  await expect(tab(page, other.title).last()).toHaveAttribute("aria-selected", "false");
});

async function rangeTabs(page: Page) {
  const a = await apiPage(page, { title: uniq("First") });
  const b = await apiPage(page, { title: uniq("Second") });
  const c = await apiPage(page, { title: uniq("Third") });
  const d = await apiPage(page, { title: uniq("Fourth") });
  await page.goto("/p/" + a.id);
  await active(page, a);
  for (const item of [d, c, b]) await treeItem(page, item.title).click({ button: "middle" });
  await expect(tabs(page).locator(".lit-tab-label")).toHaveText([a.title, b.title, c.title, d.title]);
  return { a, b, c, d, range: tabs(page).locator('[data-in-range="true"]') };
}

test("Shift-click selects from the active tab and closes only the range", async ({ user: page }) => {
  await desktopOn(page, "MacIntel");
  const { a, b, c, d, range } = await rangeTabs(page);
  await tab(page, b.title).click();
  await tab(page, d.title).click({ modifiers: ["Shift"] });
  await expect(range.locator(".lit-tab-label")).toHaveText([b.title, c.title, d.title]);
  await active(page, b);
  await tab(page, c.title).click({ modifiers: ["Shift"] });
  await expect(range.locator(".lit-tab-label")).toHaveText([b.title, c.title]);
  await page.keyboard.press(`${await modKey(page)}+w`);
  await expect(tabs(page).locator(".lit-tab-label")).toHaveText([a.title, d.title]);
  await expect(range).toHaveCount(0);
  await page.keyboard.press(`${await modKey(page)}+w`);
  await expect(tabs(page).getByRole("tab")).toHaveCount(1);
});

test("pinning leaves the active page alone, persists and protects tabs during bulk close", async ({ user: page }) => {
  await desktop(page);
  const first = await apiPage(page, { title: uniq("First") });
  const second = await apiPage(page, { title: uniq("Second"), icon: "🚀" });
  const third = await apiPage(page, { title: uniq("Third") });
  await page.goto(`/p/${first.id}`);
  await active(page, first);
  const action = async (title: string, name: string) => {
    await tab(page, title).click({ button: "right" });
    await page.locator(".lit-context-menu").getByText(name, { exact: true }).click();
  };
  for (const item of [second, third]) await treeItem(page, item.title).click({ button: "middle" });
  await action(second.title, "Pin tab");
  await active(page, first);
  const pinned = tabs(page).locator(".lit-tab-pinned");
  await expect(pinned).toHaveText("🚀");
  await expect(pinned.locator(".lit-tab-close")).toHaveCount(0);
  expect((await pinned.boundingBox())!.width).toBeLessThanOrEqual(44);
  await expect(tabs(page).getByRole("tab").first()).toHaveAccessibleName(second.title);
  await action(first.title, "Close other tabs");
  await expect(tabs(page).getByRole("tab")).toHaveCount(2);
  await expect(pinned).toHaveText("🚀");
  await page.evaluate(() => sessionStorage.clear());
  await page.reload();
  await active(page, first);
  await expect(pinned).toHaveText("🚀");
  await page.keyboard.press(`${await modKey(page)}+1`);
  await active(page, second);
  await treeItem(page, third.title).click();
  await active(page, third);
  await expect(pinned).toHaveText("🚀");
  await action(second.title, "Unpin tab");
  await expect(pinned).toHaveCount(0);
  await expect(tab(page, second.title).locator(".lit-tab-label")).toHaveText(second.title);
  await active(page, third);
});

test("trashing a page closes its tabs and still allows opening it from Trash", async ({ user: page }) => {
  await desktop(page);
  const keep = await apiPage(page, { title: uniq("Keep") });
  const remove = await apiPage(page, { title: uniq("Remove") });
  await page.goto(`/p/${keep.id}`);
  await active(page, keep);
  const row = treeItem(page, remove.title, "Workspace");
  for (let i = 0; i < 2; i++) await row.click({ button: "middle" });
  await expect(tab(page, remove.title)).toHaveCount(2);
  await tab(page, remove.title).first().click();
  const menu = await openItemMenu(page, row);
  await menu.getByText("Move to Trash", { exact: true }).click();
  await expect(tabs(page).getByRole("tab")).toHaveCount(1);
  await active(page, keep);
  await page.locator(".lit-sidebar-bottom").getByRole("button", { name: "Trash" }).click();
  await page.locator(".lit-trash-item", { hasText: remove.title }).click();
  await expect(page.locator(".lit-deleted-banner")).toBeVisible();
});

test("desktop opens page links, mentions, previews, breadcrumbs and search results in background tabs", async ({ user: page }) => {
  await desktop(page);
  const target = await apiPage(page, { title: uniq("Destination") });
  const host = await api(page, "POST", "agent/pages", { title: uniq("Links"), parentId: target.id, blocks: [
    { type: "page", props: { pageId: target.id } },
    { type: "paragraph", content: ["See ", { type: "pageMention", props: { pageId: target.id } }] },
    { type: "page", props: { pageId: target.id, display: "preview" } },
    { type: "paragraph", content: [{ type: "link", href: new URL("/p/" + target.id, page.url()).href, content: "Custom label" }] },
  ] });
  await page.goto("/p/" + host.id);
  const ed = await editor(page);
  const mod = await modKey(page);
  const check = async (link: Locator) => {
    for (const middle of [true, false]) {
      await link.click(middle ? { button: "middle" } : { modifiers: [mod] });
      await expect(tabs(page).getByRole("tab")).toHaveCount(2);
      await active(page, host);
      await tab(page, target.title).click({ button: "middle" });
      await expect(tabs(page).getByRole("tab")).toHaveCount(1);
    }
  };
  await check(ed.locator(".lit-reference .lit-mention-title"));
  await check(ed.locator(".bn-inline-content .lit-mention-title"));
  await check(ed.locator(".lit-page-block-title"));
  await check(ed.locator("a.lit-ref-summary"));
  await check(ed.getByText("Custom label"));
  await check(page.locator(".lit-crumbs .lit-crumb", { hasText: target.title }));
  await page.keyboard.press(mod + "+k");
  await page.locator(".lit-qs-input").fill(target.title);
  const result = page.locator("#lit-qs-item-" + target.id);
  await expect(result).toHaveAttribute("href", /\/p\//);
  for (const middle of [true, false]) {
    await result.click(middle ? { button: "middle" } : { modifiers: [mod] });
    await expect(tab(page, target.title)).toHaveCount(middle ? 1 : 2);
    await active(page, host);
  }
  expect(page.context().pages()).toHaveLength(1);
});

// Moving tabs between desktop windows. The desktop app's part (opening and moving windows,
// finding the strip under the cursor) is replaced by recording its requests and sending its
// events; windows are pages of one browser context.
async function tabWindows(page: Page) {
  await page.context().addInitScript(() => {
    Object.defineProperty(navigator, "userAgent", { value: navigator.userAgent + " LiteracyDesktop/1" });
    new MutationObserver((_, observer) => {
      if (!document.documentElement) return;
      document.documentElement.setAttribute("data-desktop-tab-windows", "");
      observer.disconnect();
    }).observe(document, { childList: true });
    const w = window as unknown as { opened: unknown[]; drags: unknown[]; taken: string[]; closing: number };
    w.opened = [];
    w.drags = [];
    w.taken = [];
    w.closing = 0;
    window.addEventListener("literacy:tab-window", e => w.opened.push(JSON.parse((e as CustomEvent).detail)));
    window.addEventListener("literacy:tab-drag", e => w.drags.push(JSON.parse((e as CustomEvent).detail)));
    window.addEventListener("literacy:tab-taken", e => w.taken.push((e as CustomEvent).detail));
    window.addEventListener("literacy:close-window", () => w.closing++);
  });
}
type Drag = { phase: string; path?: string; workspace?: string; self?: boolean; x: number; y: number; dx?: number; dy?: number };
const opened = (page: Page) => page.evaluate(() => (window as unknown as { opened: { path: string }[] }).opened);
const drags = (page: Page) => page.evaluate(() => (window as unknown as { drags: Drag[] }).drags);
const taken = (page: Page) => page.evaluate(() => (window as unknown as { taken: string[] }).taken);
const closing = (page: Page) => page.evaluate(() => (window as unknown as { closing: number }).closing);
const labels = (page: Page) => tabs(page).locator(".lit-tab-label");
/** Press on a tab and pull it straight down by `dy` pixels, without releasing. */
async function pull(page: Page, title: string, dy: number) {
  const box = (await tabs(page).getByRole("tab", { name: title }).boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2 + dy, { steps: 6 });
}
/** The desktop app reporting a tab from another window over this strip (x null: it left). */
const hover = (page: Page, at: { id: string; token: string; workspace: string; x: number } | null) =>
  page.evaluate(at => window.dispatchEvent(new CustomEvent("literacy:tab-hover", { detail: at ? JSON.stringify(at) : "" })), at);
const dropOn = (page: Page, at: { id: string; token: string; workspace: string; x: number }) =>
  page.evaluate(at => window.dispatchEvent(new CustomEvent("literacy:tab-drop", { detail: JSON.stringify(at) })), at);
/** Right of a strip's last tab, in page pixels. */
const stripEnd = async (page: Page) => {
  const box = (await tabs(page).locator(".lit-page-tab").last().boundingBox())!;
  return box.x + box.width - 2;
};
const moveOf = (drag: Drag) => {
  const [, id, token] = /^\/p\/([a-z0-9]+)\?moved=([a-f0-9]{32})$/.exec(drag.path!)!;
  return { id, token, workspace: drag.workspace! };
};

test("Move tab to new window: the new window confirms and the tab leaves the old one", async ({ user: page }) => {
  await tabWindows(page);
  const first = await apiPage(page, { title: uniq("Stays") });
  const second = await apiPage(page, { title: uniq("Moves") });
  await page.goto(`/p/${first.id}`);
  await active(page, first);
  const mod = await modKey(page);
  await treeItem(page, second.title).click({ modifiers: [mod] });
  await expect(labels(page)).toHaveText([first.title, second.title]);

  await tab(page, second.title).click({ button: "right" });
  await page.locator(".lit-context-menu").getByText("Move tab to new window").click();
  await expect.poll(() => opened(page)).toHaveLength(1);
  const [request] = await opened(page);
  expect(request.path).toMatch(new RegExp(`^/p/${second.id}\\?moved=[a-f0-9]{32}$`));
  expect(request.x).toBeUndefined();
  // The tab leaves at once; the new window then confirms it took it.
  await expect(labels(page)).toHaveText([first.title]);

  const other = await page.context().newPage();
  await other.goto(request.path);
  await expect(tab(other, second.title)).toHaveAttribute("aria-selected", "true");
  await expect(other).toHaveURL(pageRoute(second.id));
  await active(page, first);
  // Confirmed: it doesn't come back later.
  await page.waitForTimeout(10_500);
  await expect(labels(page)).toHaveText([first.title]);
  // The only tab left can't be moved: a new window would just be a copy of this one.
  await tab(page, first.title).click({ button: "right" });
  await expect(page.locator(".lit-context-menu")).toBeVisible();
  await expect(page.locator(".lit-context-menu").getByText("Move tab to new window")).toHaveCount(0);
  await other.close();
});

test("a tab pulled off the strip goes to a window that follows the cursor; within the strip it reorders", async ({ user: page }) => {
  await tabWindows(page);
  const first = await apiPage(page, { title: uniq("Left") });
  const second = await apiPage(page, { title: uniq("Right") });
  await page.goto(`/p/${first.id}`);
  await active(page, first);
  await treeItem(page, second.title).click({ modifiers: [await modKey(page)] });
  // Within the strip: a reorder, no new window. The active tab stays active.
  await tab(page, second.title).dragTo(tab(page, first.title), { targetPosition: { x: 10, y: 10 } });
  await expect(labels(page)).toHaveText([second.title, first.title]);
  await active(page, first);
  expect(await drags(page)).toHaveLength(0);
  // A plain click still selects.
  await tab(page, second.title).click();
  await active(page, second);
  await tab(page, first.title).click();

  // Pulled down off the strip: the desktop app gets the tab's page and where the cursor holds it.
  await pull(page, second.title, 150);
  await expect.poll(() => drags(page)).not.toHaveLength(0);
  const [out] = await drags(page);
  expect(out).toMatchObject({ phase: "out", self: false });
  expect(out.path).toMatch(new RegExp(`^/p/${second.id}\\?moved=[a-f0-9]{32}$`));
  expect(out.workspace).toBeTruthy();
  expect([out.x, out.y, out.dx, out.dy].every(Number.isFinite)).toBe(true);
  // The tab leaves right away; the window follows each move, and the release ends it.
  await expect(labels(page)).toHaveText([first.title]);
  await page.mouse.move(600, 400, { steps: 2 });
  await page.mouse.up();
  const all = await drags(page);
  expect(all.slice(1).map(d => d.phase)).toEqual([...all.slice(1, -1).map(() => "move"), "end"]);
  expect(all.length).toBeGreaterThan(2);
  await active(page, first);
  // No window confirmed taking it (none opened here): it comes back where it was.
  await expect(labels(page)).toHaveText([second.title, first.title], { timeout: 12_000 });

  // Pinned tabs stay in their window.
  await tab(page, first.title).click({ button: "right" });
  await page.locator(".lit-context-menu").getByText("Pin tab").click();
  const before = (await drags(page)).length;
  await pull(page, first.title, 150);
  await page.mouse.up();
  await page.waitForTimeout(300);
  expect(await drags(page)).toHaveLength(before);
  await expect(tabs(page).getByRole("tab")).toHaveCount(2);
});

test("a tab dropped on another window's strip moves there; a window's only tab takes the window along", async ({ user: page }) => {
  await tabWindows(page);
  const a1 = await apiPage(page, { title: uniq("A one") });
  const a2 = await apiPage(page, { title: uniq("A two") });
  const b1 = await apiPage(page, { title: uniq("B one") });
  await page.goto(`/p/${a1.id}`);
  await active(page, a1);
  await treeItem(page, a2.title).click({ modifiers: [await modKey(page)] });
  const other = await page.context().newPage();
  await other.goto(`/p/${b1.id}`);
  await expect(tab(other, b1.title)).toHaveAttribute("aria-selected", "true");

  await pull(page, a2.title, 150);
  await expect.poll(() => drags(page)).not.toHaveLength(0);
  const move = moveOf((await drags(page))[0]);
  await expect(labels(page)).toHaveText([a1.title]);
  // Over the other window's strip: it shows where the tab would land.
  await hover(other, { ...move, x: await stripEnd(other) });
  await expect(tabs(other).locator(".lit-page-tab").last()).toHaveAttribute("data-drop", "after");
  await hover(other, null);
  await expect(tabs(other).locator("[data-drop]")).toHaveCount(0);
  // Another workspace's tab is refused.
  await hover(other, { ...move, workspace: "someone-else", x: await stripEnd(other) });
  await expect(tabs(other).locator("[data-drop]")).toHaveCount(0);
  await dropOn(other, { ...move, workspace: "someone-else", x: await stripEnd(other) });
  await expect(labels(other)).toHaveText([b1.title]);
  // Dropped there: the other window takes it and tells the desktop app, which closes the
  // window that followed the cursor.
  await page.mouse.up();
  await dropOn(other, { ...move, x: await stripEnd(other) });
  await expect(labels(other)).toHaveText([b1.title, a2.title]);
  await expect(tab(other, a2.title)).toHaveAttribute("aria-selected", "true");
  await expect(other).toHaveURL(pageRoute(a2.id));
  expect(await taken(other)).toEqual([move.token]);
  // The first window had let it go already; it stays gone.
  await page.waitForTimeout(10_500);
  await expect(labels(page)).toHaveText([a1.title]);
  expect(await closing(page)).toBe(0);

  // The first window's only tab: the window itself follows, keeping the tab until another
  // window takes it, and then asks to close.
  await pull(page, a1.title, 150);
  await expect.poll(() => drags(page)).not.toHaveLength(0);
  const outs = (await drags(page)).filter(d => d.phase === "out");
  expect(outs.at(-1)).toMatchObject({ self: true });
  await expect(labels(page)).toHaveText([a1.title]);
  await page.mouse.up();
  await dropOn(other, { ...moveOf(outs.at(-1)!), x: await stripEnd(other) });
  await expect(labels(other)).toHaveText([b1.title, a2.title, a1.title]);
  await expect.poll(() => closing(page)).toBe(1);
  expect(await opened(page)).toHaveLength(0);
  await other.close();
});
