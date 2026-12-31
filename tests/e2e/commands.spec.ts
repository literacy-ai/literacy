// Every shortcut is a command in the command menu, runs on what was selected before the menu
// opened, and shows on the button that does the same thing.
import type { Locator, Page } from "@playwright/test";
import { test, expect, apiPage, editor, newPage, uniq } from "./fixtures";
import { makeDb, openDb, popover } from "./dbHelpers";
import { HELP_SECTIONS, tabHelp } from "../../web/src/lib/shortcutHelp";
import { hintOf } from "../../web/src/lib/shortcuts";

const MOD = process.platform === "darwin" ? "Meta" : "Control";
const menu = (page: Page) => page.getByRole("combobox", { name: "Search commands" });

/** Its accessible name also reads out the keys, so match the title. */
const command = (page: Page, name: string) => page.locator(".lit-command-palette [role=option]").filter({ has: page.getByText(name, { exact: true }) });

async function openCommands(page: Page, words = "") {
  await page.keyboard.press(`${MOD}+KeyP`);
  await expect(menu(page)).toBeFocused();
  await menu(page).fill(words);
}

/** Pick a command by its exact name. */
async function run(page: Page, name: string, how: "Enter" | "click" = "Enter") {
  await openCommands(page, name);
  const option = command(page, name);
  if (how === "click") await option.click();
  else {
    await expect(option).toHaveAttribute("aria-selected", "true");
    await page.keyboard.press("Enter");
  }
  await expect(menu(page)).toHaveCount(0);
}

/** The commands on offer here, with the keys shown beside each. */
async function offered(page: Page) {
  await openCommands(page);
  const rows = await page.locator(".lit-command-palette [role=option]").evaluateAll(options => options.map(o =>
    [o.querySelector(".lit-qs-title")!.textContent!, [...o.querySelectorAll("kbd")].map(k => k.textContent!)] as const));
  await page.keyboard.press("Escape");
  await expect(menu(page)).toHaveCount(0);
  return rows;
}

async function write(page: Page, lines: string[]) {
  await newPage(page, { title: uniq("Commands") });
  const ed = await editor(page);
  await ed.click();
  for (const [i, line] of lines.entries()) {
    if (i) await page.keyboard.press("Enter");
    await page.keyboard.type(line);
  }
  return ed;
}

const lines = (ed: Locator) => ed.locator(".bn-block-content").evaluateAll(blocks =>
  blocks.map(b => (b.textContent ?? "").replace(/\u2060/g, "")).filter(Boolean));
const selection = (page: Page) => page.evaluate(() => getSelection()!.toString());
const toast = (page: Page) => page.locator(".lit-toast");

test("every shortcut in the list is a command in the menu, with the same keys", async ({ user: page, browser }) => {
  const shown = new Map<string, Set<string>>();
  const collect = async (from: Page) => {
    for (const [name, keys] of await offered(from)) shown.set(name, new Set([...shown.get(name) ?? [], ...keys]));
  };
  const parent = await apiPage(page, { title: uniq("Parent") });
  await newPage(page, { title: uniq("Child"), parentId: parent.id });
  await (await editor(page)).click();
  await collect(page);
  const db = await makeDb(page);
  await openDb(page, db);
  await collect(page);
  await page.goto(`/p/${db.id}?p=${db.rows[0].id}`);
  await expect(page.locator(".lit-db-peek .lit-editor:not(.lit-loading)")).toBeVisible();
  await collect(page);

  // Tabs have shortcuts only in the desktop app.
  const context = await browser.newContext({ storageState: await page.context().storageState(), userAgent: "Chrome LiteracyDesktop/1", baseURL: new URL(page.url()).origin });
  const desktop = await context.newPage();
  await desktop.goto(`/p/${parent.id}`);
  await editor(desktop);
  for (let i = 0; i < 2; i++) await desktop.evaluate(id => window.dispatchEvent(
    new CustomEvent("literacy:open-tab", { detail: { id }, cancelable: true })), db.id);
  await expect(desktop.getByRole("tab")).toHaveCount(3);
  await run(desktop, "Close tab");
  await collect(desktop);
  await context.close();

  const entries = [...HELP_SECTIONS, tabHelp(false)].flatMap(s => s.entries).flatMap(e => "text" in e || e.basic ? [] : [e]);
  expect(entries.length).toBeGreaterThan(50);
  const wanted = Map.groupBy(entries, e => e.command!);
  // With a single workspace neither the menu nor the list offers it (see workspaces.spec.ts).
  wanted.delete("Switch workspace…");
  const missing = [...wanted].filter(([name, list]) => {
    const keys = shown.get(name);
    // "Go back" is listed twice, with other keys while not editing text. The menu shows one.
    return !keys || !list.some(e => keys.has(hintOf(e.keys)));
  }).map(([name, list]) => `${name}: ${hintOf(list[0].keys)}, menu shows ${[...shown.get(name) ?? ["nothing"]].join(" ")}`);
  expect(missing).toEqual([]);
});

test("Open inbox opens the Inbox, also with the sidebar closed; its sidebar row is full width", async ({ user: page }) => {
  await newPage(page, { title: uniq("Inbox command") });
  const inboxBtn = page.locator(".lit-sidebar .lit-inbox-btn");
  // Full width of the sidebar's action row, like a page row.
  const row = await page.locator(".lit-sidebar .lit-sidebar-actions").evaluate((el) => {
    const s = getComputedStyle(el);
    return el.clientWidth - parseFloat(s.paddingLeft) - parseFloat(s.paddingRight);
  });
  expect(Math.abs((await inboxBtn.boundingBox())!.width - row)).toBeLessThan(1);

  await run(page, "Open inbox");
  await expect(page.locator(".lit-inbox-panel")).toBeVisible();
  await expect(inboxBtn).toHaveAttribute("aria-expanded", "true");
  // Running it again leaves it open.
  await run(page, "Open inbox");
  await expect(page.locator(".lit-inbox-panel")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator(".lit-inbox-panel")).toHaveCount(0);

  await run(page, "Toggle sidebar");
  await run(page, "Open inbox");
  await expect(page.locator(".lit-inbox-panel")).toBeVisible();
  await expect(page.locator(".lit-inbox-panel")).toBeInViewport();
});

test("text commands work on exactly the text that was selected, in mixed text", { tag: "@browsers" }, async ({ user: page }) => {
  const [before, word, after] = ["שלום ", "hello", " עולם"];
  const ed = await write(page, ["First line", before + word + after]);
  // Backward, the direction arrow keys move in depends on the text, so set the range itself.
  await ed.getByText(before + word + after).evaluate((el, [from, to]) => {
    const text = document.createTreeWalker(el, NodeFilter.SHOW_TEXT).nextNode()!;
    getSelection()!.setBaseAndExtent(text, to, text, from);
  }, [before.length, before.length + word.length]);
  await expect.poll(() => selection(page)).toBe(word);
  for (const [name, tag] of [["Bold", "strong"], ["Italic", "em"], ["Underline", "u"], ["Strikethrough", "s"]]) {
    await run(page, name);
    await expect(ed).toBeFocused();
    await expect(ed.locator(tag)).toHaveText([word]);
    expect(await selection(page)).toBe(word);
  }
  // The selection is still live: the shortcut takes the last one back, and typing replaces the word.
  await page.keyboard.press(`${MOD}+Shift+KeyS`);
  await expect(ed.locator("s")).toHaveCount(0);
  await run(page, "Inline code");
  await expect(ed.locator("code")).toHaveText([word]);
  await page.keyboard.type("X");
  expect(await lines(ed)).toEqual(["First line", before + "X" + after]);
});

test("block commands move, indent, convert and delete the block with the cursor", async ({ user: page }) => {
  const ed = await write(page, ["one", "two", "three"]);
  await run(page, "Move block up");
  expect(await lines(ed)).toEqual(["one", "three", "two"]);
  await run(page, "Move block down");
  expect(await lines(ed)).toEqual(["one", "two", "three"]);
  await run(page, "Indent block");
  const nested = ed.locator(".bn-block-group .bn-block-group .bn-block-content");
  await expect(nested).toHaveText(["three"]);
  await run(page, "Outdent block");
  await expect(nested).toHaveCount(0);
  await run(page, "Turn into Heading 2");
  await expect(ed.locator("h2")).toHaveText(["three"]);
  await page.keyboard.type("!");
  expect(await lines(ed)).toEqual(["one", "two", "three!"]);
  await run(page, "Open block menu");
  await expect(popover(page).getByPlaceholder("Search actions…")).toBeFocused();
  await page.keyboard.press("Escape");
  await run(page, "Delete block");
  expect(await lines(ed)).toEqual(["one", "two"]);

  // The menu keeps selected blocks selected, and works on all of them.
  await page.keyboard.press("Escape");
  await page.keyboard.press("Shift+ArrowUp");
  await expect(ed.locator(".lit-block-selected")).toHaveCount(2);
  await run(page, "Turn into Bulleted list", "click");
  await expect(ed.locator('[data-content-type="bulletListItem"]')).toHaveText(["one", "two"]);
  await expect(ed.locator(".lit-block-selected")).toHaveCount(2);
  await run(page, "Bold");
  await expect(toast(page)).toContainText("Select some text first");
  await run(page, "Move block up");
  await expect(ed.locator(".lit-block-selected")).toHaveCount(2);
  // Going somewhere else from the menu still lets go of the blocks.
  await openCommands(page);
  await page.keyboard.press("Escape");
  await expect(ed.locator(".lit-block-selected")).toHaveCount(2);
  await run(page, "Rename page");
  await expect(ed.locator(".lit-block-selected")).toHaveCount(0);
  await ed.getByText("two").click();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Shift+ArrowUp");
  await run(page, "Delete block");
  expect(await lines(ed)).toEqual([]);
});

test("a command never changes a block while the cursor is somewhere else", async ({ user: page }) => {
  const ed = await write(page, ["keep me"]);
  await page.locator(".lit-title").first().click();
  await run(page, "Delete block");
  await expect(toast(page)).toContainText("Put the cursor in the text first");
  // Nor on a page that was only opened.
  await page.reload();
  await editor(page);
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await run(page, "Turn into Heading 1");
  await expect(toast(page)).toContainText("Put the cursor in the text first");
  expect(await lines(ed)).toEqual(["keep me"]);
  await expect(ed.locator("h1")).toHaveCount(0);
});
