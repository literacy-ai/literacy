// Page navigation: real links (Cmd+click, middle-click), side peek for any page, and the
// keyboard way to the sidebar.
import {
  pageRoute,
  test,
  expect,
  uniq,
  apiPage,
  treeItem,
  sidebarSection,
  modKey,
  editor,
} from "./fixtures";
import type { Page } from "@playwright/test";
import { api, cell, makeDb, O, popover, row, rowByTitle } from "./dbHelpers";

/** A new browser tab opened by `act` (Cmd/Ctrl+click, middle-click, window.open). */
async function newTab(page: Page, act: () => Promise<unknown>) {
  const [tab] = await Promise.all([page.context().waitForEvent("page"), act()]);
  await tab.waitForLoadState("domcontentloaded");
  return tab;
}

/** Type an @-mention of `title` into the open page's editor and return the mention. */
async function mention(page: Page, title: string) {
  const ed = await editor(page);
  await ed.click();
  await page.keyboard.type(`See @${title.split(" ")[0]}`);
  await page.locator(".bn-suggestion-menu-item", { hasText: title }).first().click();
  const link = ed.locator(".lit-mention", { hasText: title });
  await expect(link).toBeVisible();
  return link;
}

test.describe("pages open like links", () => {
  test("sidebar rows are links: Cmd/Ctrl+click and middle-click open a new tab, a plain click stays", { tag: "@browsers" }, async ({ user: page, browserName }) => {
    const p = await apiPage(page, { title: uniq("Link row") });
    const here = await apiPage(page, { title: uniq("Start") });
    await page.goto(`/p/${here.id}`);
    const row = treeItem(page, p.title, "Workspace");
    await expect(row).toHaveAttribute("href", `/p/${p.id}`);
    const mod = await modKey(page);
    const tab = await newTab(page, () => row.click({ modifiers: [mod] }));
    await expect(tab).toHaveURL(pageRoute(p.id));
    await tab.close();
    await expect(page).toHaveURL(pageRoute(here.id));
    // Playwright's WebKit has no middle-click new tab (it follows the link in place, as the browser's
    // default), so the middle-click is checked in Chromium only.
    if (browserName !== "webkit") {
      const tab2 = await newTab(page, () => row.click({ button: "middle" }));
      await expect(tab2).toHaveURL(pageRoute(p.id));
      await tab2.close();
    }
    await expect(page).toHaveURL(pageRoute(here.id));
    // The ••• and + buttons inside the link don't follow it.
    await row.hover();
    await row.locator("[title='Add a page inside']").click();
    await expect(page).not.toHaveURL(pageRoute(`(${p.id}|${here.id})`));
    await row.click();
    await expect(page).toHaveURL(pageRoute(p.id));
  });

  test("Cmd/Ctrl+click and middle-click on a page mention open a new tab; a plain click opens it here", { tag: "@browsers" }, async ({ user: page, browserName }) => {
    const target = await apiPage(page, { title: uniq("Mentioned") });
    await apiPage(page, {}).then((p) => page.goto(`/p/${p.id}`));
    const link = await mention(page, target.title);
    const mod = await modKey(page);
    const tab = await newTab(page, () => link.click({ modifiers: [mod] }));
    await expect(tab).toHaveURL(pageRoute(target.id));
    await tab.close();
    if (browserName === "chromium") {
      const middle = await newTab(page, () => link.click({ button: "middle" }));
      await expect(middle).toHaveURL(pageRoute(target.id));
      await middle.close();
    }
    await expect(page).not.toHaveURL(new RegExp(target.id));
    await link.click();
    await expect(page).toHaveURL(pageRoute(target.id));
  });
});

test.describe("side peek for any page", () => {
  test("side peek stays open for background links and switches without adding extra Back steps", async ({ user: page }) => {
    const host = await apiPage(page, { title: uniq("Host") });
    const first = await apiPage(page, { title: uniq("First") });
    const second = await apiPage(page, { title: uniq("Second") });
    await page.goto(`/p/${host.id}`);
    const mod = await modKey(page);
    const other = treeItem(page, second.title, "Workspace");
    await treeItem(page, first.title, "Workspace").click({ modifiers: ["Alt"] });
    const peek = page.locator(".lit-page-peek");
    const expand = peek.getByTitle("Open as full page");
    await expect(expand).toHaveAttribute("href", `/p/${first.id}`);
    for (const link of [expand, other]) {
      const href = await link.getAttribute("href");
      const tab = await newTab(page, () => link.click({ modifiers: [mod] }));
      expect(new URL(tab.url()).pathname.split("/").slice(0, 3).join("/")).toBe(href);
      await tab.close();
      await expect(peek).toHaveAttribute("data-page-id", first.id);
    }
    const length = await page.evaluate(() => history.length);
    await other.click({ modifiers: ["Alt"] });
    await expect(peek).toHaveAttribute("data-page-id", second.id);
    expect(await page.evaluate(() => history.length)).toBe(length);
    await page.goBack();
    await expect(peek).toHaveCount(0);
    await expect(page).toHaveURL(pageRoute(host.id));
  });
});

test("a database opens in the side peek with its rows, can be edited there, and opens its rows there", async ({ user: page }) => {
  const host = await apiPage(page, { title: uniq("Host") });
  await api(page, "POST", `agent/pages/${host.id}/blocks`, { markdown: "Notes on the host." });
  const db = await makeDb(page);
  await page.goto(`/p/${host.id}`);
  await expect(await editor(page)).toContainText("Notes on the host.");
  await treeItem(page, db.title, "Workspace").click({ modifiers: ["Alt"] });
  const peek = page.locator(".lit-page-peek");
  await expect(peek).toHaveAttribute("data-page-id", db.id);
  // The rows, not a button to open the database.
  await expect(peek.locator(".lit-db-title-text")).toHaveText(["Alpha task", "Beta task", "Gamma task"]);
  await expect(peek.getByText("Open database")).toHaveCount(0);

  // Another view for a look, without changing the view the database opens with.
  const remembered = await page.evaluate((id) => localStorage.getItem(`lit-db-view:${id}`), db.id);
  await peek.locator(".lit-db-tab", { hasText: "Board" }).click();
  await expect(peek.locator(".lit-db-body-board")).toBeVisible();
  expect(await page.evaluate((id) => localStorage.getItem(`lit-db-view:${id}`), db.id)).toBe(remembered);
  await peek.locator(".lit-db-tab", { hasText: "Table" }).click();

  // A value picked in a menu over the peek keeps it open.
  await cell(page, "Beta task", "priority").click();
  await popover(page).locator(".lit-db-pickrow", { hasText: "High" }).click();
  await expect(cell(page, "Beta task", "priority")).toHaveText("High");
  await expect.poll(async () => (await rowByTitle(page, db.id, "Beta task"))?.props.priority).toBe(O.high.id);
  await expect(peek).toHaveAttribute("data-page-id", db.id);

  // A row opens in the same peek; the page behind stays.
  await row(page, "Alpha task").locator(".lit-db-title-text").hover();
  await row(page, "Alpha task").locator(".lit-db-title-text").click({ timeout: 5000 });
  await expect(peek).toHaveAttribute("data-page-id", db.rows[0].id);
  await expect(page).toHaveURL(new RegExp(`/p/${host.id}[^?]*\\?peek=${db.rows[0].id}$`));
  await expect(page.locator(".lit-db-peek")).toHaveCount(1);
});

test("Focus sidebar reveals the current page from the editor and palette, then Enter opens the focused row", { tag: "@browsers" }, async ({ user: page }) => {
  const mod = await modKey(page);
  const parent = await apiPage(page, { title: uniq("Trip"), isPrivate: true });
  const child = await apiPage(page, { title: uniq("Itinerary"), parentId: parent.id });
  expect((await page.request.post(`/api/favorites/${child.id}`)).ok()).toBeTruthy();
  await page.goto(`/p/${child.id}`);
  const root = treeItem(page, parent.title, "Private");
  const current = treeItem(page, child.title, "Private");
  await root.locator(".lit-tree-toggle").click();
  await sidebarSection(page, "Private").locator(".lit-section-title").click();
  await expect(current).toHaveCount(0);
  await page.keyboard.press(`${mod}+Backslash`);
  await expect(page.locator(".lit-sidebar")).toHaveAttribute("aria-hidden", "true");

  const ed = await editor(page);
  await ed.click();
  await page.keyboard.type("Kyoto");
  await page.keyboard.press("Shift+ArrowLeft");
  await page.keyboard.press(`${mod}+Shift+KeyE`);
  await expect(current).toBeFocused();
  await expect(current).toBeInViewport({ ratio: 1 });
  await expect(current).toHaveCSS("outline-style", "solid");
  await expect(ed.locator(".lit-inline-equation")).toHaveCount(0);
  await expect(ed).toContainText("Kyoto");
  await page.keyboard.press("ArrowUp");
  await expect(root).toBeFocused();
  await expect(page.locator(".lit-title")).toHaveValue(child.title);
  // Escape resumes the open page's selection, even from a different row.
  await page.keyboard.press("Escape");
  await expect(ed).toBeFocused();
  await expect.poll(() => page.evaluate(() => window.getSelection()?.toString())).toBe("o");
  await page.keyboard.type("o!");
  await expect(ed).toHaveText("Kyoto!");

  await page.keyboard.press(`${mod}+KeyP`);
  await page.getByRole("combobox", { name: "Search commands" }).fill("focus sidebar");
  const command = page.getByRole("option", { name: /Focus sidebar/ });
  await expect(command.locator("kbd")).toHaveText(mod === "Meta" ? "⌘⇧E" : "Ctrl ⇧ E");
  await command.click();
  await expect(current).toBeFocused();
  await expect(current).toHaveCSS("outline-style", "solid");
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("ArrowDown");
  await expect(current).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("Enter");
  await expect(page.locator(".lit-title")).toHaveValue(parent.title);
});
