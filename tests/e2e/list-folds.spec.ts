import type { Locator, Page } from "@playwright/test";
import { editor, expect, modKey, test, uniq } from "./fixtures";

// Folding list items (and any other block with blocks nested under it). See web/src/lib/headingFolds.ts.

type Block = { type: string; props?: object; content?: string; children?: Block[] };
const li = (content: string, children?: Block[]): Block => ({ type: "bulletListItem", content, children });
const num = (content: string, children?: Block[]): Block => ({ type: "numberedListItem", content, children });
const todo = (content: string, children?: Block[]): Block => ({ type: "checkListItem", content, children });
const h = (level: number, content: string, children?: Block[]): Block => ({ type: "heading", props: { level }, content, children });
const p = (content: string, children?: Block[]): Block => ({ type: "paragraph", content, children });
const toggle = (content: string, children?: Block[]): Block => ({ type: "toggleListItem", content, children });

async function open(page: Page, blocks: Block[]) {
  const res = await page.request.post("/api/agent/pages", { data: { title: uniq("List folds"), blocks } });
  expect(res.ok(), await res.text()).toBeTruthy();
  const id = (await res.json()).id as string;
  await page.goto(`/p/${id}`);
  return { id, ed: await editor(page) };
}
const block = (ed: Locator, text: string) => ed.locator(".bn-block-content").filter({ hasText: new RegExp(`^${text}$`) });
const outer = (ed: Locator, text: string) => block(ed, text).locator("xpath=ancestor::*[contains(concat(' ', @class, ' '), ' bn-block-outer ')][1]");
const arrow = (ed: Locator, text: string) => outer(ed, text).locator(":scope > .bn-block > .lit-fold-btn");
const all = (ed: Locator) => ed.locator(".bn-block-content").allInnerTexts().then(t => t.map(x => x.trim()));
const shown = (ed: Locator) => ed.locator(".bn-block-content").evaluateAll(els =>
  els.filter(el => el.getClientRects().length).map(el => (el as HTMLElement).innerText.trim()));
const seen = (ed: Locator, texts: string[]) => expect.poll(() => shown(ed)).toEqual(texts);
const order = (ed: Locator, texts: string[]) => expect.poll(() => all(ed)).toEqual(texts);
const key = async (page: Page, combo: string) => page.keyboard.press(`${await modKey(page)}+${combo}`);
const atStart = (ed: Locator, text: string) => block(ed, text).click({ position: { x: 30, y: 10 } });
const caret = (page: Page) => page.evaluate(() => {
  const node = getSelection()?.anchorNode;
  const el = (node instanceof Element ? node : node?.parentElement)?.closest<HTMLElement>(".bn-block-content");
  return { text: el?.innerText.trim(), visible: !!el?.getClientRects().length, type: el?.dataset.contentType };
});
/** Nesting as text: "a > b" is b under a. */
const tree = (ed: Locator) => ed.evaluate(root => {
  const out: string[] = [];
  const walk = (group: Element | null, path: string[]) => {
    for (const o of group?.querySelectorAll(":scope > .bn-block-outer") ?? []) {
      const text = (o.querySelector(":scope > .bn-block > .bn-block-content") as HTMLElement).innerText.trim();
      out.push([...path, text].join(" > "));
      walk(o.querySelector(":scope > .bn-block > .bn-block-group"), [...path, text]);
    }
  };
  walk(root.querySelector(":scope > .bn-block-group"), []);
  return out;
});

const LIST = [p("Intro"), li("Fruit", [li("apple"), li("pear", [li("green")])]), li("Veg"), p("End")];
const TEXTS = ["Intro", "Fruit", "apple", "pear", "green", "Veg", "End"];

test.describe("Foldable lists", () => {
  test("a list item folds what is nested under it and remembers it", { tag: "@smoke" }, async ({ user: page }) => {
    const { ed } = await open(page, LIST);
    await seen(ed, TEXTS);
    // Only items with something under them get an arrow.
    await expect(ed.locator(".lit-fold-btn")).toHaveCount(2);
    await expect(arrow(ed, "Fruit")).toHaveCSS("opacity", "0");
    await block(ed, "Fruit").hover();
    await expect(arrow(ed, "Fruit")).toHaveCSS("opacity", "1");
    await expect(arrow(ed, "Fruit")).toHaveAttribute("aria-label", "Fold");
    // The arrow sits before the bullet, in the margin.
    const a = (await arrow(ed, "Fruit").boundingBox())!;
    const c = (await block(ed, "Fruit").boundingBox())!;
    expect(a.x + a.width).toBeLessThanOrEqual(c.x + 1);
    expect(Math.abs(a.y + a.height / 2 - (c.y + c.height / 2))).toBeLessThan(1.5);

    await arrow(ed, "pear").click();
    await seen(ed, ["Intro", "Fruit", "apple", "pear", "Veg", "End"]);
    await arrow(ed, "Fruit").click();
    await seen(ed, ["Intro", "Fruit", "Veg", "End"]);
    await page.mouse.move(0, 0);
    // A folded item keeps its arrow on screen.
    await expect(arrow(ed, "Fruit")).toHaveCSS("opacity", "1");
    await expect(arrow(ed, "Fruit")).toHaveAttribute("aria-label", "Unfold");
    await page.reload();
    await seen(ed, ["Intro", "Fruit", "Veg", "End"]);
    await arrow(ed, "Fruit").click();
    await seen(ed, ["Intro", "Fruit", "apple", "pear", "Veg", "End"]);
    await order(ed, TEXTS);
  });

  test("folding all leaves lists as they are", async ({ user: page }) => {
    const { ed } = await open(page, [h(1, "One"), li("Fruit", [li("apple")]), li("Veg", [li("leek")]), h(1, "Two"), p("two a")]);
    await arrow(ed, "Veg").click();
    await block(ed, "two a").click();
    await key(page, "Shift+.");
    await seen(ed, ["One", "Two"]);
    await key(page, "Shift+.");
    await seen(ed, ["One", "Fruit", "apple", "Veg", "Two", "two a"]);
    // Nothing but a list folded: the first press folds the headings.
    await key(page, "Shift+.");
    await seen(ed, ["One", "Two"]);
  });

  test("the fold shortcuts work on list items, and Cmd+Enter checks a to-do instead", async ({ user: page }) => {
    const { ed } = await open(page, [li("Fruit", [li("apple", [li("red")]), li("pear")]), todo("Shop", [todo("milk")]), p("End")]);
    // On an item with sub-items: that item.
    await block(ed, "apple").click();
    await key(page, ".");
    await seen(ed, ["Fruit", "apple", "pear", "Shop", "milk", "End"]);
    // On one without: the item it is under. The caret moves there.
    await block(ed, "pear").click();
    await key(page, ".");
    await seen(ed, ["Fruit", "Shop", "milk", "End"]);
    expect(await caret(page)).toMatchObject({ text: "Fruit", visible: true });
    await key(page, "Enter");
    await seen(ed, ["Fruit", "apple", "pear", "Shop", "milk", "End"]);
    await block(ed, "Shop").click();
    await key(page, "Enter");
    await expect(outer(ed, "Shop").locator(":scope > .bn-block > .bn-block-content input[type=checkbox]")).toBeChecked();
    await seen(ed, ["Fruit", "apple", "pear", "Shop", "milk", "End"]);
    // The block menu names it plainly.
    await page.keyboard.press("Escape");
    await key(page, "/");
    await expect(page.getByRole("menuitem", { name: /^Fold\b/ })).toBeVisible();
  });

  test("Enter in a folded item starts the next item below what it hides", { tag: "@browsers" }, async ({ user: page }) => {
    const { ed } = await open(page, LIST);
    await arrow(ed, "Fruit").click();
    await block(ed, "Fruit").click();
    await page.keyboard.press("End");
    await page.keyboard.press("Enter");
    await page.keyboard.type("Nuts");
    expect(await caret(page)).toEqual({ text: "Nuts", visible: true, type: "bulletListItem" });
    await seen(ed, ["Intro", "Fruit", "Nuts", "Veg", "End"]);
    expect(await tree(ed)).toEqual(["Intro", "Fruit", "Fruit > apple", "Fruit > pear", "Fruit > pear > green", "Nuts", "Veg", "End"]);
    // In the middle, the rest of the text goes there.
    await atStart(ed, "Fruit");
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("Enter");
    expect(await caret(page)).toEqual({ text: "uit", visible: true, type: "bulletListItem" });
    await seen(ed, ["Intro", "Fr", "uit", "Nuts", "Veg", "End"]);
    await key(page, "z");
    await seen(ed, ["Intro", "Fruit", "Nuts", "Veg", "End"]);
    // At the start, the new line goes above and the fold stays.
    await atStart(ed, "Fruit");
    await page.keyboard.press("Enter");
    await seen(ed, ["Intro", "", "Fruit", "Nuts", "Veg", "End"]);
    expect(await caret(page)).toMatchObject({ text: "Fruit", visible: true });
  });

  test("editing next to a folded item never merges text nobody can see", { tag: "@browsers" }, async ({ user: page }) => {
    const { ed } = await open(page, LIST);
    await arrow(ed, "Fruit").click();
    // Backspace at the start of the next item.
    await atStart(ed, "Veg");
    await page.keyboard.press("Backspace");
    await page.keyboard.press("Backspace");
    await expect.poll(() => caret(page)).toMatchObject({ visible: true });
    expect((await caret(page)).text).toContain("Veg");
    await key(page, "z");
    await key(page, "z");
    await order(ed, TEXTS);
    // Delete at its end opens it first.
    if (!(await shown(ed)).includes("apple")) await arrow(ed, "Fruit").click();
    await arrow(ed, "Fruit").click();
    await block(ed, "Fruit").click();
    await page.keyboard.press("End");
    await page.keyboard.press("Delete");
    await seen(ed, TEXTS);
  });

  test("moving and indenting step over a folded item and keep it folded", async ({ user: page }) => {
    const { ed } = await open(page, LIST);
    await arrow(ed, "Fruit").click();
    // Moving up past it, while editing text.
    await block(ed, "Veg").click();
    await key(page, "Shift+ArrowUp");
    expect(await tree(ed)).toEqual(["Intro", "Veg", "Fruit", "Fruit > apple", "Fruit > pear", "Fruit > pear > green", "End"]);
    await seen(ed, ["Intro", "Veg", "Fruit", "End"]);
    await key(page, "Shift+ArrowDown");
    expect(await tree(ed)).toEqual(["Intro", "Fruit", "Fruit > apple", "Fruit > pear", "Fruit > pear > green", "Veg", "End"]);
    await seen(ed, ["Intro", "Fruit", "Veg", "End"]);
    // With the block selected.
    await page.keyboard.press("Escape");
    await key(page, "Shift+ArrowUp");
    await seen(ed, ["Intro", "Veg", "Fruit", "End"]);
    // The folded item itself moves with what it hides.
    await block(ed, "Fruit").click();
    await key(page, "Shift+ArrowUp");
    await seen(ed, ["Intro", "Fruit", "Veg", "End"]);
    await page.keyboard.press("Tab");
    expect(await tree(ed)).toEqual(["Intro", "Intro > Fruit", "Intro > Fruit > apple", "Intro > Fruit > pear", "Intro > Fruit > pear > green", "Veg", "End"]);
    await seen(ed, ["Intro", "Fruit", "Veg", "End"]);
    await page.keyboard.press("Shift+Tab");
    await order(ed, TEXTS);
    await seen(ed, ["Intro", "Fruit", "Veg", "End"]);
    // Deleting it takes what it hides; undo brings both back, folded or not.
    await page.keyboard.press("Escape");
    await page.keyboard.press("Backspace");
    await order(ed, ["Intro", "Veg", "End"]);
    await key(page, "z");
    await order(ed, TEXTS);
  });

  test("numbers, toggles, other blocks and right-to-left lists", async ({ user: page }) => {
    const { ed } = await open(page, [
      num("First", [num("sub one"), num("sub two")]), num("Second"),
      toggle("Details", [p("inside")]),
      p("Note", [p("nested note")]),
      li("פירות", [li("תפוח")]),
    ]);
    // A toggle keeps its own button.
    await expect(arrow(ed, "Details")).toHaveCount(0);
    // A paragraph with blocks under it folds too.
    await arrow(ed, "Note").click();
    await expect(block(ed, "nested note")).toBeHidden();
    // Numbering is unchanged.
    await arrow(ed, "First").click();
    await expect(block(ed, "sub one")).toBeHidden();
    // Browsers write the marker as "2." or as "2" ".".
    const marker = (text: string) => block(ed, text).evaluate(el => getComputedStyle(el, "::before").content.replace(/["\s]/g, ""));
    expect(await marker("Second")).toBe("2.");
    // Turning it into a toggle hands the folding to the toggle.
    await block(ed, "First").click();
    await page.keyboard.press("Escape");
    await key(page, "/");
    await page.getByRole("menuitem", { name: /Turn into/ }).hover();
    await page.getByRole("menuitem", { name: /^Toggle list/ }).click();
    await expect(arrow(ed, "First")).toHaveCount(0);
    // Right to left: the arrow is on the right of the item.
    await block(ed, "פירות").hover();
    const a = (await arrow(ed, "פירות").boundingBox())!;
    const c = (await block(ed, "פירות").boundingBox())!;
    expect(a.x).toBeGreaterThanOrEqual(c.x + c.width - 1);
    await arrow(ed, "פירות").click();
    await expect(block(ed, "תפוח")).toBeHidden();
  });
});
