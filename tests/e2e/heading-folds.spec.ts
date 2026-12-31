import type { Locator, Page } from "@playwright/test";
import { editor, expect, grantClipboard, modKey, test, uniq } from "./fixtures";

type Block = { type: string; props?: object; content?: string; children?: Block[] };
const h = (level: number, content: string, children?: Block[]): Block => ({ type: "heading", props: { level }, content, children });
const p = (content: string, children?: Block[]): Block => ({ type: "paragraph", content, children });
const toggle = (content: string, children?: Block[]): Block => ({ type: "toggleListItem", content, children });

async function open(page: Page, blocks: Block[], timeout?: number) {
  const res = await page.request.post("/api/agent/pages", { data: { title: uniq("Folds"), blocks } });
  expect(res.ok(), await res.text()).toBeTruthy();
  const id = (await res.json()).id as string;
  await page.goto(`/p/${id}`);
  return { id, ed: await editor(page, timeout) };
}
const block = (ed: Locator, text: string) => ed.locator(".bn-block-content").filter({ hasText: new RegExp(`^${text}$`) });
const outer = (ed: Locator, text: string) => block(ed, text).locator("xpath=ancestor::*[contains(concat(' ', @class, ' '), ' bn-block-outer ')][1]");
const arrow = (ed: Locator, text: string) => outer(ed, text).locator(":scope > .bn-block > .lit-fold-btn");
const all = (ed: Locator) => ed.locator(".bn-block-content").allInnerTexts()
  // Skip the name on another person's caret.
  .then(t => t.map(x => x.replace(/\u2060[^\u2060]*\u2060/g, "").trim()));
const shown = (ed: Locator) => ed.locator(".bn-block-content").evaluateAll(els =>
  els.filter(el => el.getClientRects().length).map(el => (el as HTMLElement).innerText.trim()));
const seen = (ed: Locator, texts: string[]) => expect.poll(() => shown(ed)).toEqual(texts);
const toggleArrow = (ed: Locator, text: string) => outer(ed, text).locator(":scope > .bn-block > .bn-toggle-frame > .bn-toggle-button");
const order = (ed: Locator, texts: string[]) => expect.poll(() => all(ed)).toEqual(texts);
const key = async (page: Page, combo: string) => page.keyboard.press(`${await modKey(page)}+${combo}`);
// Home only scrolls in Safari on a Mac.
const atStart = (ed: Locator, text: string) => block(ed, text).click({ position: { x: 3, y: 20 } });
/** The block the caret is really in, and whether the reader can see it. */
const caret = (page: Page) => page.evaluate(() => {
  const node = getSelection()?.anchorNode;
  const el = (node instanceof Element ? node : node?.parentElement)?.closest<HTMLElement>(".bn-block-content");
  return { text: el?.innerText.trim(), visible: !!el?.getClientRects().length };
});

const GUIDE = [p("Intro"), h(1, "One"), p("one a"), h(2, "Sub"), p("sub a"), h(1, "Two"), p("two a")];
const TEXTS = GUIDE.map(b => b.content!);

test.describe("Foldable headings", () => {
  test("every heading folds its own section and remembers it, also on a locked page", { tag: "@smoke" }, async ({ user: page }) => {
    const { id, ed } = await open(page, GUIDE);
    await seen(ed, TEXTS);
    await expect(ed.locator(".lit-fold-btn")).toHaveCount(3);
    // The arrow waits for the pointer, then stays while the section is folded.
    await expect(arrow(ed, "Sub")).toHaveCSS("opacity", "0");
    await block(ed, "Sub").hover();
    await expect(arrow(ed, "Sub")).toHaveCSS("opacity", "1");
    await arrow(ed, "Sub").click();
    await seen(ed, ["Intro", "One", "one a", "Sub", "Two", "two a"]);
    await arrow(ed, "One").click();
    await seen(ed, ["Intro", "One", "Two", "two a"]);
    await page.mouse.move(0, 0);
    await expect(arrow(ed, "One")).toHaveCSS("opacity", "1");
    await page.reload();
    await seen(ed, ["Intro", "One", "Two", "two a"]);
    // The inner fold is remembered under the outer one.
    await arrow(ed, "One").click();
    await seen(ed, ["Intro", "One", "one a", "Sub", "Two", "two a"]);

    expect((await page.request.patch(`/api/pages/${id}`, { data: { locked: true } })).ok()).toBeTruthy();
    // Reading a locked page works the same way.
    await page.reload();
    await expect(ed).toHaveAttribute("contenteditable", "false");
    await arrow(ed, "Two").click();
    await seen(ed, ["Intro", "One", "one a", "Sub", "Two"]);
    await order(ed, TEXTS);
  });

  test("another person's view and edits never change my folds", async ({ user: page }) => {
    const { id, ed } = await open(page, GUIDE);
    await arrow(ed, "One").click();
    const second = await (await page.context().browser()!.newContext({ storageState: await page.context().storageState() })).newPage();
    try {
      await second.addInitScript(() => localStorage.clear());
      await second.goto(`/p/${id}`);
      const other = await editor(second);
      await seen(other, TEXTS);
      await block(other, "sub a").click();
      await second.keyboard.press("End");
      await second.keyboard.press("Enter");
      await second.keyboard.type("added remotely");
      await order(ed, ["Intro", "One", "one a", "Sub", "sub a", "added remotely", "Two", "two a"]);
      await seen(ed, ["Intro", "One", "Two", "two a"]);
    } finally {
      await second.context().close();
    }
  });

  test("a toggle with a heading of the same level inside stays visible", async ({ user: page }) => {
    const { ed } = await open(page, [
      h(2, "One"), p("one a"), h(3, "Sub"), p("sub a"),
      toggle("Details", [h(3, "Deep"), p("deep a")]),
      toggle("Earlier", [h(2, "Two"), p("two a"), h(3, "Two sub"), p("two sub a"), h(2, "Three"), p("three a")]),
      p("after"),
    ]);
    // Toggles start closed.
    await toggleArrow(ed, "Earlier").click();
    await expect(block(ed, "two a")).toBeVisible();
    for (const heading of ["One", "Two sub", "Two", "Three"]) await arrow(ed, heading).click();
    // Only smaller headings are part of the section, in a toggle or not.
    await seen(ed, ["One", "Earlier", "Two", "Three", "after"]);
    await arrow(ed, "Two").click();
    await seen(ed, ["One", "Earlier", "Two", "two a", "Two sub", "Three", "after"]);

    // Deleting a folded heading takes only what it hides.
    await block(ed, "One").click();
    await page.keyboard.press("Escape");
    await page.keyboard.press("Backspace");
    await order(ed, ["Earlier", "Two", "two a", "Two sub", "two sub a", "Three", "three a", "after"]);
  });

  test("the fold shortcuts treat toggles like headings", async ({ user: page }) => {
    const { ed } = await open(page, [
      p("Intro"), toggle("Outer", [p("outer a"), toggle("Inner", [p("inner a")])]), toggle("Empty"),
      h(1, "One"), p("one a"), toggle("Under", [p("under a")]), p("one b"),
    ]);
    const everything = ["Intro", "Outer", "outer a", "Inner", "inner a", "Empty", "One", "one a", "Under", "under a", "one b"];
    // Toggles start closed, so the first press opens everything. An empty toggle stays as it is.
    await seen(ed, ["Intro", "Outer", "Empty", "One", "one a", "Under", "one b"]);
    await block(ed, "Intro").click();
    await key(page, "Shift+.");
    await seen(ed, everything);
    await expect(toggleArrow(ed, "Empty")).toHaveAttribute("aria-expanded", "false");

    // The closest toggle or heading folds. The caret moves to it and stays on screen.
    await block(ed, "inner a").click();
    await key(page, ".");
    await seen(ed, everything.filter(t => t !== "inner a"));
    expect(await caret(page)).toEqual({ text: "Inner", visible: true });
    await key(page, ".");
    await seen(ed, everything);
    await block(ed, "outer a").click();
    await key(page, ".");
    await seen(ed, ["Intro", "Outer", "Empty", "One", "one a", "Under", "under a", "one b"]);
    expect(await caret(page)).toEqual({ text: "Outer", visible: true });
    await key(page, ".");
    await block(ed, "under a").click();
    await key(page, ".");
    expect(await caret(page)).toEqual({ text: "Under", visible: true });
    await key(page, ".");
    await block(ed, "one b").click();
    await key(page, ".");
    await seen(ed, ["Intro", "Outer", "outer a", "Inner", "inner a", "Empty", "One"]);
    expect(await caret(page)).toEqual({ text: "One", visible: true });
    await key(page, ".");

    // Folding everything from inside a nested toggle.
    await block(ed, "inner a").click();
    await key(page, "Shift+.");
    await seen(ed, ["Intro", "Outer", "Empty", "One"]);
    expect(await caret(page)).toEqual({ text: "Outer", visible: true });
    await page.keyboard.type("!");
    await order(ed, everything.map(t => t === "Outer" ? "Outer!" : t));
    await key(page, "Shift+.");

    // With blocks selected, the selection moves out too.
    await block(ed, "inner a").click();
    await page.keyboard.press("Escape");
    await key(page, ".");
    await expect(ed.locator(".lit-block-selected")).toHaveText(/^Inner/);
    await expect(toggleArrow(ed, "Inner")).toHaveAttribute("aria-expanded", "false");
    // The old shortcut for toggles is gone.
    const before = await shown(ed);
    await key(page, "Alt+t");
    await seen(ed, before);
  });

  test("deleting a folded heading deletes its section, and undo brings back both", async ({ user: page }) => {
    const { ed } = await open(page, GUIDE);
    await arrow(ed, "One").click();
    await block(ed, "One").click();
    await page.keyboard.press("Escape");
    await page.keyboard.press("Backspace");
    await order(ed, ["Intro", "Two", "two a"]);
    await key(page, "z");
    await order(ed, TEXTS);
    // An open heading goes alone.
    if ((await shown(ed)).length < TEXTS.length) await arrow(ed, "One").click();
    await block(ed, "Two").click();
    await page.keyboard.press("Escape");
    await page.keyboard.press("Backspace");
    await order(ed, TEXTS.filter(t => t !== "Two"));
  });

  test("copy and cut take the hidden section and paste it whole", { tag: "@browsers" }, async ({ user: page }) => {
    await grantClipboard(page);
    const { ed } = await open(page, GUIDE);
    await arrow(ed, "One").click();
    await block(ed, "One").click();
    await page.keyboard.press("Escape");
    await key(page, "c");
    expect(await page.evaluate(() => navigator.clipboard.readText())).toContain("sub a");
    await block(ed, "two a").click();
    await page.keyboard.press("End");
    await key(page, "v");
    await order(ed, [...TEXTS, "One", "one a", "Sub", "sub a"]);
    await key(page, "z");
    await order(ed, TEXTS);
    // Pasting after the folded heading lands below its section, which stays folded.
    await block(ed, "One").first().click();
    await page.keyboard.press("Escape");
    await key(page, "v");
    await order(ed, ["Intro", "One", "one a", "Sub", "sub a", "One", "one a", "Sub", "sub a", "Two", "two a"]);
    await seen(ed, ["Intro", "One", "One", "one a", "Sub", "sub a", "Two", "two a"]);
    const ids = await ed.locator(".bn-block-outer").evaluateAll(els => els.map(el => (el as HTMLElement).dataset.id));
    expect(ids.every(Boolean) && new Set(ids).size === ids.length, "copies have their own IDs").toBe(true);
    await key(page, "z");
    await order(ed, TEXTS);
    await block(ed, "One").click();
    await page.keyboard.press("Escape");
    await key(page, "x");
    await order(ed, ["Intro", "Two", "two a"]);
  });

  for (const [name, last] of [["text", p("one b")], ["a divider", { type: "divider" }]] as const) {
    test(`dragging a folded heading moves its section, ending in ${name}`, { tag: "@browsers" }, async ({ user: page }) => {
      const { ed } = await open(page, [p("Intro"), h(1, "One"), p("one a"), last, h(1, "Two"), p("two a"), h(1, "Three")]);
      const tail = last.type === "divider" ? "" : "one b";
      await arrow(ed, "One").click();
      await block(ed, "One").hover();
      await page.locator(".lit-drag-handle").hover();
      const to = (await block(ed, "Three").boundingBox())!;
      await page.mouse.down();
      await page.mouse.move(to.x + 20, to.y + 2, { steps: 20 });
      await page.mouse.up();
      const moved = ["Intro", "Two", "two a", "One", "one a", tail, "Three"];
      await order(ed, moved);
      await seen(ed, ["Intro", "Two", "two a", "One", "Three"]);
      // Typing right after the drop must not replace blocks nobody can see.
      await page.keyboard.type("x");
      await expect.poll(async () => (await all(ed)).length).toBe(7);
      expect((await all(ed)).filter(t => t === "one a")).toEqual(["one a"]);
      await page.reload();
      await expect.poll(async () => (await all(ed)).slice(4)).toEqual(["one a", tail, "Three"]);
    });
  }

  test("moving folded sections steps over whole sections and keeps the caret", async ({ user: page }) => {
    const { ed } = await open(page, GUIDE);
    await key(page, "Shift+.");
    await seen(ed, ["Intro", "One", "Two"]);
    // Indenting takes the hidden section along.
    await block(ed, "One").click();
    await page.keyboard.press("Tab");
    await expect(outer(ed, "Intro").locator(".bn-block-content")).toHaveCount(5);
    await page.keyboard.press("Shift+Tab");
    await expect(outer(ed, "Intro").locator(".bn-block-content")).toHaveCount(1);
    await order(ed, TEXTS);
    await seen(ed, ["Intro", "One", "Two"]);
    // With the block selected.
    await block(ed, "Two").click();
    await page.keyboard.press("Escape");
    await key(page, "Shift+ArrowUp");
    await order(ed, ["Intro", "Two", "two a", "One", "one a", "Sub", "sub a"]);
    await seen(ed, ["Intro", "Two", "One"]);
    // While editing its text.
    await page.keyboard.press("Enter");
    await key(page, "Shift+ArrowDown");
    await order(ed, TEXTS);
    await seen(ed, ["Intro", "One", "Two"]);
    await page.keyboard.type("!");
    await seen(ed, ["Intro", "One", "Two!"]);
    await key(page, "z");
    await key(page, "z");
    await order(ed, ["Intro", "Two", "two a", "One", "one a", "Sub", "sub a"]);
  });

  test("Enter around a folded heading always leaves the caret on screen", { tag: "@browsers" }, async ({ user: page }) => {
    const { ed } = await open(page, GUIDE);
    await arrow(ed, "One").click();
    await block(ed, "One").click();
    await page.keyboard.press("End");
    await page.keyboard.press("Enter");
    await page.keyboard.type("new line");
    expect(await caret(page)).toEqual({ text: "new line", visible: true });
    await order(ed, ["Intro", "One", "new line", ...TEXTS.slice(2)]);
    await arrow(ed, "One").click();
    // At the start of the heading, the new line goes above it and the fold stays.
    await atStart(ed, "One");
    await page.keyboard.press("Enter");
    await seen(ed, ["Intro", "", "One", "Two", "two a"]);
    expect(await caret(page)).toEqual({ text: "One", visible: true });
    // In the middle, the rest of the title starts the section.
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("Enter");
    expect(await caret(page)).toEqual({ text: "ne", visible: true });
    await order(ed, ["Intro", "", "O", "ne", "new line", ...TEXTS.slice(2)]);
  });

  test("Delete and Backspace never merge text nobody can see", { tag: "@browsers" }, async ({ user: page }) => {
    const { ed } = await open(page, GUIDE);
    await arrow(ed, "One").click();
    await block(ed, "One").click();
    await page.keyboard.press("End");
    await page.keyboard.press("Delete");
    await seen(ed, TEXTS);
    await page.keyboard.press("Delete");
    await order(ed, ["Intro", "Oneone a", "Sub", "sub a", "Two", "two a"]);
    await key(page, "z");
    await order(ed, TEXTS);
    // Backspace turns the next heading into text, which now belongs to the section.
    if ((await shown(ed)).includes("one a")) await arrow(ed, "One").click();
    await atStart(ed, "Two");
    await page.keyboard.press("Backspace");
    await seen(ed, TEXTS);
    expect(await caret(page)).toEqual({ text: "Two", visible: true });
  });

  test("arrow keys skip folded blocks", { tag: "@browsers" }, async ({ user: page }) => {
    const { ed } = await open(page, GUIDE);
    await arrow(ed, "One").click();
    await block(ed, "One").click();
    await page.keyboard.press("ArrowDown");
    await expect.poll(() => caret(page)).toEqual({ text: "Two", visible: true });
    await page.keyboard.press("ArrowUp");
    await expect.poll(() => caret(page)).toEqual({ text: "One", visible: true });
    await page.keyboard.press("End");
    await page.keyboard.press("ArrowRight");
    await expect.poll(() => caret(page)).toEqual({ text: "Two", visible: true });
    await page.keyboard.press("ArrowLeft");
    await expect.poll(() => caret(page)).toEqual({ text: "One", visible: true });
    await seen(ed, ["Intro", "One", "Two", "two a"]);
  });

  test("past the last folded section, the caret stops instead of opening it", { tag: "@browsers" }, async ({ user: page }) => {
    const { ed } = await open(page, GUIDE);
    await arrow(ed, "Two").click();
    const folded = ["Intro", "One", "one a", "Sub", "sub a", "Two"];
    await seen(ed, folded);
    await atStart(ed, "Two");
    await page.keyboard.press("ArrowDown");
    await expect.poll(() => caret(page)).toEqual({ text: "Two", visible: true });
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ArrowRight");
    await seen(ed, folded);
    expect(await caret(page)).toEqual({ text: "Two", visible: true });
    // The caret is at the end of the heading: typing goes there.
    await page.keyboard.type("!");
    await order(ed, ["Intro", "One", "one a", "Sub", "sub a", "Two!", "two a"]);
    // To the end of the page, from anywhere: the last block on screen.
    await block(ed, "Intro").click();
    await key(page, (await modKey(page)) === "Meta" ? "ArrowDown" : "End");
    await expect.poll(() => caret(page)).toEqual({ text: "Two!", visible: true });
    await seen(ed, ["Intro", "One", "one a", "Sub", "sub a", "Two!"]);
    // Up still works, and a section that isn't last still opens nothing on the way down.
    await page.keyboard.press("ArrowUp");
    await expect.poll(() => caret(page)).toEqual({ text: "sub a", visible: true });
  });

  test("right-to-left: the forward arrow stops at the end of the last folded heading", async ({ user: page }) => {
    const { ed } = await open(page, [p("פתיחה"), h(1, "כותרת"), p("תוכן")]);
    await arrow(ed, "כותרת").click();
    await seen(ed, ["פתיחה", "כותרת"]);
    await block(ed, "כותרת").click();
    await page.keyboard.press("End");
    await page.keyboard.press("ArrowLeft");
    await page.keyboard.press("ArrowDown");
    await seen(ed, ["פתיחה", "כותרת"]);
    expect(await caret(page)).toEqual({ text: "כותרת", visible: true });
    // ArrowRight moves back through the text as usual.
    await page.keyboard.press("ArrowRight");
    await page.keyboard.type("x");
    await order(ed, ["פתיחה", "כותרxת", "תוכן"]);
  });

  test("Find looks inside folded sections and folds them again when it moves on", async ({ user: page }) => {
    const { ed } = await open(page, [h(1, "One"), p("apple one"), h(1, "Two"), p("apple two"), h(1, "Three"), p("pear")]);
    await key(page, "Shift+.");
    await seen(ed, ["One", "Two", "Three"]);
    await key(page, "f");
    await page.keyboard.type("apple");
    const find = page.getByRole("search");
    await expect(find.getByRole("status")).toHaveText("1 of 2");
    await seen(ed, ["One", "apple one", "Two", "Three"]);
    await page.keyboard.press("Enter");
    await expect(find.getByRole("status")).toHaveText("2 of 2");
    await seen(ed, ["One", "Two", "apple two", "Three"]);
    await page.keyboard.press("Escape");
    await seen(ed, ["One", "Two", "apple two", "Three"]);
    expect(await caret(page)).toEqual({ text: "apple two", visible: true });
  });

  test("block links, the outline and the table of contents open the section", async ({ user: page }) => {
    await page.setViewportSize({ width: 1400, height: 900 });
    const { id, ed } = await open(page, [{ type: "toc" }, ...GUIDE]);
    const target = await outer(ed, "sub a").getAttribute("data-id");
    const foldAll = async () => {
      await key(page, "Shift+.");
      await expect(block(ed, "Sub")).toBeHidden();
    };
    await foldAll();
    await ed.locator(".lit-toc-item", { hasText: "Sub" }).click();
    await expect(block(ed, "Sub")).toBeVisible();
    await expect(block(ed, "sub a")).toBeHidden();
    await key(page, "Shift+.");
    await foldAll();
    await page.locator(".lit-outline-item", { hasText: "Sub" }).evaluate((el: HTMLElement) => el.click());
    await expect(block(ed, "Sub")).toBeVisible();
    await key(page, "Shift+.");
    await foldAll();
    await page.goto("about:blank");
    await page.goto(`/p/${id}#${target}`);
    await expect(block(ed, "sub a")).toBeInViewport();
    await expect(block(ed, "two a")).toBeHidden();
  });

  test("headings saved as toggle headings work like any heading and keep nested content", async ({ user: page }) => {
    const toggle = { type: "heading", props: { level: 2, isToggleable: true }, content: "Toggled", children: [p("nested")] };
    const { ed } = await open(page, [toggle, p("below"), h(2, "Next")]);
    await seen(ed, ["Toggled", "nested", "below", "Next"]);
    await expect(ed.locator(".bn-toggle-button")).toHaveCount(0);
    await arrow(ed, "Toggled").click();
    await seen(ed, ["Toggled", "Next"]);
    await block(ed, "Toggled").click();
    await page.keyboard.press("End");
    await page.keyboard.press("Enter");
    await page.keyboard.type("first");
    await seen(ed, ["Toggled", "first", "nested", "below", "Next"]);
    await block(ed, "Next").click();
    await key(page, "/");
    await expect(page.locator(".lit-block-menu")).not.toContainText("Toggle heading");
  });

  test("dragging a selection includes the sections hidden in it", async ({ user: page }) => {
    const { ed } = await open(page, [p("Intro"), h(2, "A"), p("a1"), h(2, "B"), p("b1"), h(2, "C"), p("c1"), h(2, "D")]);
    await key(page, "Shift+.");
    await seen(ed, ["Intro", "A", "B", "C", "D"]);
    await block(ed, "A").click();
    await page.keyboard.press("Escape");
    await page.keyboard.press("Shift+ArrowDown");
    await expect(ed.locator(".lit-block-selected")).toHaveCount(2);
    await block(ed, "A").hover();
    await page.locator(".lit-drag-handle").hover();
    const to = (await block(ed, "D").boundingBox())!;
    await page.mouse.down();
    await page.mouse.move(to.x + 20, to.y + 2, { steps: 20 });
    await page.mouse.up();
    await order(ed, ["Intro", "C", "c1", "A", "a1", "B", "b1", "D"]);
    await seen(ed, ["Intro", "C", "A", "B", "D"]);
  });

  test("typing stays quick on a long page with every section folded", async ({ user: page }) => {
    const { ed } = await open(page, Array.from({ length: 200 }, (_, i) => [h(2, `Part ${i}`), ...Array.from({ length: 9 }, (_, j) => p(`Text ${i}.${j}`))]).flat(), 20_000); // Safari's engine needs seconds to open 2,000 blocks.
    await key(page, "Shift+.");
    await expect(block(ed, "Text 0.0")).toBeHidden();
    await block(ed, "Part 3").click();
    await page.keyboard.press("End");
    const took = await page.evaluate(async () => {
      const start = performance.now();
      for (let i = 0; i < 20; i++) {
        document.execCommand("insertText", false, "x");
        // The editor reads the change after this task.
        await new Promise(done => setTimeout(done));
      }
      return (performance.now() - start) / 20;
    });
    await expect(block(ed, `Part 3${"x".repeat(20)}`)).toBeVisible();
    console.log(`fold typing: ${took.toFixed(1)} ms per key`);
    expect(took).toBeLessThan(80);
  });
});
