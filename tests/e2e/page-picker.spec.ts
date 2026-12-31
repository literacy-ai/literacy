// Every page picker lists the same pages: regular pages, databases, database rows and templates
// (of pages and of rows), with templates marked. That is @ in pages and comments, "+", the link
// menu, the "Link to page" and database blocks, and the "In" filter of search. [[ is gone.
import type { Locator, Page } from "@playwright/test";
import { test, expect, editor, signIn, uniq, pageErrors } from "./fixtures";

const MOD = process.platform === "darwin" ? "Meta" : "Control";

async function post(page: Page, url: string, data: Record<string, unknown>) {
  const r = await page.request.post(url, { data });
  expect(r.ok(), await r.text()).toBeTruthy();
  return (await r.json()) as { id: string; title: string };
}

/** Pages of every kind whose titles share `word`, and a page to type in. */
async function setup(page: Page) {
  const word = uniq("Zork").replace(/\W/g, "");
  const db = await post(page, "/api/pages", { kind: "database", title: `${word} database` });
  const titles = {
    page: `${word} plain page`,
    database: `${word} database`,
    row: `${word} row item`,
    rowTemplate: `${word} row blueprint`,
    pageTemplate: `${word} page blueprint`,
  };
  await post(page, "/api/pages", { title: titles.page });
  const row = await post(page, "/api/pages", { parentId: db.id, title: titles.row });
  await post(page, "/api/pages", { parentId: db.id, title: titles.rowTemplate, isTemplate: true });
  await post(page, "/api/pages", { title: titles.pageTemplate, isTemplate: true });
  const host = await post(page, "/api/pages", { title: `${word} host` });
  await page.goto(`/p/${host.id}`);
  const ed = await editor(page);
  return { word, titles, row, db, host, ed };
}

type Titles = Awaited<ReturnType<typeof setup>>["titles"];

/** Every kind shows in `list`, templates marked, and the page being edited (`host`) never. */
async function listsEverything(list: Locator, t: Titles, host: string | null) {
  for (const title of Object.values(t)) await expect(list.filter({ hasText: title }).first(), title).toBeVisible();
  await expect(list.filter({ hasText: t.rowTemplate }).first()).toContainText("Template");
  await expect(list.filter({ hasText: t.pageTemplate }).first()).toContainText("Template");
  await expect(list.filter({ hasText: t.page }).first()).not.toContainText("Template");
  if (host) await expect(list.filter({ hasText: host })).toHaveCount(0);
}

test("@ and + in a page list rows and templates too, and a picked row becomes its mention", async ({ user: page }) => {
  const { word, titles, row, ed } = await setup(page);
  const items = page.locator(".bn-suggestion-menu-item");
  await ed.click();
  await page.keyboard.type(`@${word}`);
  await listsEverything(items, titles, `${word} host`);
  await items.filter({ hasText: titles.row }).first().click();
  await expect(ed.locator(".lit-mention")).toHaveText(titles.row);
  await expect(ed.locator(".lit-mention")).toHaveAttribute("href", new RegExp(`/p/${row.id}`));

  await page.keyboard.type(`+${word}`);
  await listsEverything(items, titles, `${word} host`);
  await expect(items.first()).toContainText(`Add new sub-page "${word}"`);
  await page.keyboard.press("Escape");

  // [[ is plain text now; "Mention a page" opens @.
  await page.keyboard.press("Enter");
  await page.keyboard.type(`[[${word}`);
  await expect(page.locator(".bn-suggestion-menu")).toHaveCount(0);
  await page.keyboard.press("Enter");
  await page.keyboard.type("/mention a page");
  await page.keyboard.press("Enter");
  await page.keyboard.type(word);
  await listsEverything(items, titles, `${word} host`);
  await page.keyboard.press("Escape");
  expect(pageErrors(page)).toEqual([]);
});

test("the link menu, the block pickers and the search filter list every kind of page", async ({ user: page }) => {
  const { word, titles, row, db, host, ed } = await setup(page);
  // Link menu (Cmd+K on selected text).
  await ed.click();
  await page.keyboard.type("link me");
  for (let i = 0; i < 7; i++) await page.keyboard.press("Shift+ArrowLeft");
  await page.keyboard.press(`${MOD}+KeyK`);
  const popup = page.locator(".lit-link-popup");
  await popup.locator("input").fill(word);
  await listsEverything(popup.locator(".lit-menu-item"), titles, `${word} host`);
  await popup.locator(".lit-menu-item", { hasText: titles.row }).click();
  await expect(ed.locator("a", { hasText: "link me" })).toHaveAttribute("href", new RegExp(`/p/${row.id}`));

  // "Link to page" block: any page; Enter right after typing still finds a row, not a new page.
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await page.keyboard.type("/link to page");
  await page.keyboard.press("Enter");
  const input = page.locator(".lit-ref-input");
  await input.fill(word);
  await listsEverything(page.locator(".lit-ref-results .lit-menu-item, .lit-ref-results button"), titles, `${word} host`);
  await input.fill(titles.rowTemplate);
  await input.press("Enter");
  await expect(ed.locator(".lit-mention", { hasText: titles.rowTemplate })).toBeVisible();

  // Database block: databases only. Focus comes back to the page after the pick; type only then.
  await expect(ed).toBeFocused();
  await page.keyboard.type("/database");
  await expect(page.locator(".bn-suggestion-menu-item[aria-selected=true]")).toContainText(/Database/);
  await page.keyboard.press("Enter");
  await input.fill(word);
  const results = page.locator(".lit-ref-results").getByRole("button");
  await expect(results.filter({ hasText: titles.database })).toHaveCount(1);
  for (const t of [titles.page, titles.row, titles.rowTemplate, titles.pageTemplate]) await expect(results.filter({ hasText: t })).toHaveCount(0);
  await page.keyboard.press("Escape");

  // Search's "In" filter.
  await page.keyboard.press("Escape");
  await page.keyboard.press(`${MOD}+KeyK`);
  const qs = page.locator(".lit-qs");
  await expect(qs).toBeVisible();
  await qs.getByLabel("Show filters").click();
  await qs.getByRole("button", { name: "In", exact: true }).click();
  const menu = page.locator(".lit-qs-menu-list").last();
  await page.getByPlaceholder("Search pages…").fill(word);
  await expect(menu.getByRole("menuitemcheckbox").filter({ hasText: titles.row })).toBeVisible();
  // Searching inside the page you're on is a fair filter, so it is listed here.
  await listsEverything(menu.getByRole("menuitemcheckbox"), titles, null);
  await expect(menu.getByRole("menuitemcheckbox").filter({ hasText: host.title })).toHaveCount(1);
  expect(db.id).toBeTruthy();
  expect(pageErrors(page)).toEqual([]);
});

test("@ in a comment lists rows and templates, and never another person's private page", async ({ browser }) => {
  const page = await signIn(browser, uniq("Picker"));
  const other = await signIn(browser, uniq("Stranger"));
  try {
    const { word, titles, row, ed } = await setup(page);
    await post(other, "/api/pages", { title: `${word} secret`, isPrivate: true });
    await ed.click();
    await page.locator(".lit-header-controls").getByText("Add comment").click();
    const box = page.locator(".bn-comment-editor .bn-editor[contenteditable='true']").last();
    await expect(box).toBeFocused();
    await page.keyboard.type(`@${word}`);
    const items = page.locator(".bn-suggestion-menu-item");
    await listsEverything(items, titles, `${word} host`);
    await expect(items.filter({ hasText: `${word} secret` })).toHaveCount(0);
    await items.filter({ hasText: titles.row }).first().click();
    await expect(box.locator(".lit-mention")).toHaveText(titles.row);
    await page.keyboard.press("Enter");
    await expect(page.locator(".bn-thread-comment .lit-mention", { hasText: titles.row })).toBeVisible();
    expect(row.id).toBeTruthy();
    expect(pageErrors(page)).toEqual([]);
  } finally {
    await page.context().close();
    await other.context().close();
  }
});
