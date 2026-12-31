import { test, expect, devices, type Browser, type Locator, type Page } from "@playwright/test";
import { watchErrors, pageErrors, uniq, editor, startEmpty } from "./fixtures";

// Editing on a phone with the keyboard open: the keyboard toolbar's Link, Text color,
// Undo/Redo and Indent/Outdent, the block menu's Duplicate and Move, and where the
// slash menu goes. Run on WebKit (iPhone 15) and Chromium (Pixel 7).

const BROWSER = process.env.E2E_BROWSER ?? "chromium";
type Phone = "iPhone 15" | "Pixel 7";
const PHONE: Phone = BROWSER === "webkit" ? "iPhone 15" : "Pixel 7";

test.skip(BROWSER === "firefox", "Firefox has no mobile emulation");

async function phoneUser(browser: Browser, phone: Phone, name: string) {
  const { defaultBrowserType: _, ...device } = devices[phone];
  const context = await browser.newContext({ ...device, baseURL: `http://localhost:${process.env.E2E_PORT ?? 3100}` });
  await startEmpty(context);
  // The presets have no soft keyboard, and WebKit reports no touch points. BlockNote's
  // keyboard toolbar (and its touch selection handling) needs both.
  await context.addInitScript(() => Object.defineProperty(navigator, "maxTouchPoints", { value: 5 }));
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  watchErrors(page);
  const res = await page.request.post("/auth/dev", { data: { name } });
  expect(res.ok(), `sign-in: ${res.status()} ${await res.text()}`).toBeTruthy();
  return page;
}

async function api(page: Page, method: string, path: string, data?: unknown) {
  const res = await page.request.fetch(`/api/${path}`, { method, data });
  expect(res.ok(), `${method} ${path}: ${res.status()}`).toBeTruthy();
  return res.json();
}

/** Shrink the visual viewport the way an on-screen keyboard does: `visible` px stay above it. */
function keyboard(page: Page, visible: number) {
  return page.evaluate((height) => {
    const viewport = window.visualViewport!;
    Object.defineProperties(viewport, { height: { value: height, configurable: true }, offsetTop: { value: 0, configurable: true } });
    viewport.dispatchEvent(new Event("resize"));
  }, visible);
}

/** Wait for the keyboard toolbar to finish sliding onto the keyboard. */
async function settled(page: Page, visible: number) {
  const bar = page.locator(".bn-mobile-formatting-toolbar");
  await expect(bar).toBeVisible();
  await expect.poll(async () => Math.abs((await bar.boundingBox())!.y + (await bar.boundingBox())!.height - visible)).toBeLessThan(3);
}

/** Select `text` in the editor the way a long press and handles would: a native selection. */
async function selectText(page: Page, text: string) {
  await page.evaluate((text) => {
    const root = document.querySelector(".lit-editor .bn-editor")!;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const at = n.textContent!.indexOf(text);
      if (at < 0) continue;
      const range = document.createRange();
      range.setStart(n, at);
      range.setEnd(n, at + text.length);
      const s = getSelection()!;
      s.removeAllRanges();
      s.addRange(range);
      return;
    }
    throw new Error(`no text "${text}"`);
  }, text);
}

/** Put the caret after the last character of `el` (WebKit's phone emulation has no End key). */
async function caretAtEnd(page: Page, el: Locator) {
  await el.evaluate((node) => {
    const range = document.createRange();
    range.selectNodeContents(node);
    range.collapse(false);
    getSelection()!.removeAllRanges();
    getSelection()!.addRange(range);
  });
  await expect.poll(() => page.evaluate(() => getSelection()?.anchorOffset)).toBeGreaterThan(0);
}

/** The block texts in order (top-level and nested). */
const blockTexts = (ed: Locator) => ed.locator(".bn-block-content").evaluateAll((els) => els.map((e) => e.textContent ?? ""));

/** Is focus (so the keyboard) still in the page's text? */
const editorFocused = (ed: Locator) => ed.evaluate((el) => el.contains(document.activeElement));

test.describe(`phone editor: ${PHONE}`, () => {
  let page: Page;
  let height: number;
  test.beforeEach(async ({ browser }, info) => {
    page = await phoneUser(browser, PHONE, `Phone editor ${info.workerIndex}`);
    height = Math.round(page.viewportSize()!.height * 0.55);
  });
  test.afterEach(async () => {
    expect(pageErrors(page), "browser errors during the test").toEqual([]);
    await page.context().close();
  });

  /** Open a page made of these paragraphs, tap `tap` and open the keyboard. */
  async function open(blocks: unknown[], tap: string) {
    const { id } = await api(page, "POST", "agent/pages", { title: uniq("Phone editing"), blocks });
    await page.goto(`/p/${id}`);
    const ed = await editor(page);
    await ed.getByText(tap, { exact: true }).tap();
    await keyboard(page, height);
    await settled(page, height);
    return { id, ed, bar: page.locator(".bn-mobile-formatting-toolbar") };
  }

  test("Link and Text color act on the selected words, with the keyboard open", async () => {
    const { ed, bar } = await open([
      { type: "paragraph", content: "Visit the example site today" },
      { type: "paragraph", content: "שלום לכולם and hello" },
    ], "Visit the example site today");

    await selectText(page, "example");
    await expect(bar.getByLabel("Insert block")).toHaveCount(0);
    await bar.getByLabel("Link").tap();
    const field = page.locator(".lit-link-popup input");
    await expect(field).toBeFocused();
    await field.fill("https://example.org");
    await field.press("Enter");
    await expect(page.locator(".lit-link-popup")).toHaveCount(0);
    await expect(ed.locator('a[href="https://example.org"]')).toHaveText("example");
    await expect(ed.getByText("Visit the ")).toBeVisible();

    // Tapping the row works too.
    await selectText(page, "today");
    await bar.getByLabel("Link").tap();
    await field.fill("example.net");
    await page.locator(".lit-link-popup .lit-menu-item", { hasText: "example.net" }).tap();
    await expect(ed.locator('a[href="https://example.net"]')).toHaveText("today");

    // Color on right-to-left words. The rows keep the keyboard's focus in the text.
    await selectText(page, "שלום");
    await bar.getByLabel("Text color").tap();
    await expect(page.locator(".lit-sheet")).toBeVisible();
    expect(await editorFocused(ed)).toBe(true);
    await page.getByRole("menuitem", { name: /Red text$/ }).tap();
    const red = ed.locator('[data-style-type="textColor"][data-value="red"]');
    await expect(red).toHaveText("שלום");
    await expect(red.locator("xpath=ancestor::*[contains(@class,'bn-inline-content')]")).toHaveCSS("direction", "rtl");
    expect(await editorFocused(ed)).toBe(true);
  });

  test("with only a caret, Link inserts linked text and Text color is not offered", async () => {
    const target = await api(page, "POST", "pages", { title: uniq("Trip notes") });
    const { ed, bar } = await open([{ type: "paragraph", content: "See" }], "See");
    await caretAtEnd(page, ed.locator(".bn-inline-content").first());
    await page.keyboard.type(" ");
    await expect(bar.getByLabel("Insert block")).toBeVisible();
    await expect(bar.getByLabel("Text color")).toHaveCount(0);

    await bar.getByLabel("Link").tap();
    const field = page.locator(".lit-link-popup input");
    await field.fill("example.org");
    await field.press("Enter");
    await expect(ed.locator('a[href="https://example.org"]')).toHaveText("example.org");
    // Typing goes on after the link, as plain text.
    await page.keyboard.type(" and ");
    await expect(ed.locator('a[href="https://example.org"]')).toHaveText("example.org");
    await expect(ed.locator(".bn-block-content").first()).toHaveText("See example.org and ");

    await bar.getByLabel("Link").tap();
    await field.fill(target.title.split(" ")[0]);
    await page.locator(".lit-link-popup .lit-menu-item", { hasText: target.title }).tap();
    await expect(ed.locator(`a[href$="/p/${target.id}"]`)).toHaveText(target.title);
  });

  for (const [name, size, visible] of [
    ["portrait", null, 0],
    ["landscape", { width: 852, height: 393 }, 393 - 184],
  ] as const) {
    test(`the slash menu stays above the keyboard toolbar and shows a few rows (${name})`, async () => {
      const lines = Array.from({ length: 30 }, (_, i) => ({ type: "paragraph", content: `Line ${i + 1}` }));
      const { id } = await api(page, "POST", "agent/pages", { title: uniq("Slash"), blocks: lines });
      if (size) await page.setViewportSize(size);
      await page.goto(`/p/${id}`);
      const ed = await editor(page);
      const view = visible || Math.round(page.viewportSize()!.height * 0.55);
      await ed.getByText("Line 2", { exact: true }).tap();
      await keyboard(page, view);
      await settled(page, view);
      const bar = page.locator(".bn-mobile-formatting-toolbar .bn-toolbar");
      // The lowest whole line above the toolbar: a caret as low as it gets. (Wait for the page
      // to scroll the caret's line above the keyboard first.)
      const lowest = async () => ed.locator(".bn-block-content").evaluateAll((els, top) => {
        const fits = els.filter((e) => { const r = e.getBoundingClientRect(); return r.top >= 0 && r.bottom <= top - 4; });
        return fits.at(-1)?.textContent ?? "";
      }, (await bar.boundingBox())!.y);
      await expect.poll(lowest).toMatch(/^Line \d+$/);
      const low = await lowest();
      await ed.getByText(low, { exact: true }).tap();
      await caretAtEnd(page, ed.getByText(low, { exact: true }));
      for (const trigger of ["/", "@"]) {
        await page.keyboard.type(trigger);
        const menu = page.locator(".bn-suggestion-menu");
        await expect(menu).toBeVisible();
        await expect(menu.locator(".bn-suggestion-menu-item").nth(2)).toBeVisible();
        await expect.poll(async () => {
          const m = (await menu.boundingBox())!;
          const b = (await bar.boundingBox())!;
          // Whole rows on screen: items, and the group headers between them (the @ menu has several groups).
          const shown = (selector: string) => menu.locator(selector).evaluateAll((items, [top, bottom]) =>
            items.filter((i) => { const r = i.getBoundingClientRect(); return r.top >= top - 1 && r.bottom <= bottom + 1; }).length, [m.y, m.y + m.height]);
          const items = await shown(".bn-suggestion-menu-item");
          const rows = items + (await shown(".bn-suggestion-menu-label"));
          return { above: m.y >= 0 && m.y + m.height <= b.y + 1, rows: rows >= 3 && items >= 2 };
        }, { message: `${trigger} menu` }).toEqual({ above: true, rows: true });
        await page.keyboard.press("Escape");
        await expect(menu).toHaveCount(0);
        await page.keyboard.press("Backspace");
      }
      await expect(ed.getByText(low, { exact: true })).toBeVisible();
    });
  }

  test("the block menu duplicates and moves blocks without dragging, keeping comments", async () => {
    const { id, ed, bar } = await open([
      { type: "paragraph", content: "First" },
      { type: "paragraph", content: "Second" },
      { type: "paragraph", content: "Third" },
    ], "Second");
    await api(page, "POST", `agent/pages/${id}/comments`, { quote: "Second", text: "A note on the second line" });
    const mark = ed.locator(".bn-thread-mark");
    await expect(mark).toHaveText("Second");
    const menu = async (block: string, action: string) => {
      await ed.getByText(block, { exact: true }).first().tap();
      await bar.getByLabel("Block actions").tap();
      const sheet = page.locator(".lit-sheet.lit-block-menu");
      await expect(sheet).toBeVisible();
      await sheet.getByRole("menuitem", { name: action }).tap();
      await expect(sheet).toHaveCount(0);
    };

    // The first block can't move up; the last can't move down.
    await ed.getByText("First", { exact: true }).tap();
    await bar.getByLabel("Block actions").tap();
    await expect(page.locator(".lit-sheet").getByRole("menuitem", { name: "Move down" })).toBeVisible();
    await expect(page.locator(".lit-sheet").getByRole("menuitem", { name: "Move up" })).toHaveCount(0);
    await page.locator(".lit-sheet-backdrop").last().tap({ position: { x: 20, y: 20 } });

    await menu("Second", "Move up");
    await expect.poll(() => blockTexts(ed)).toEqual(["Second", "First", "Third"]);
    await expect(mark).toHaveText("Second");
    await menu("Second", "Move down");
    await menu("Second", "Move down");
    await expect.poll(() => blockTexts(ed)).toEqual(["First", "Third", "Second"]);
    await expect(mark).toHaveText("Second");

    await menu("Third", "Duplicate");
    await expect.poll(() => blockTexts(ed)).toEqual(["First", "Third", "Third", "Second"]);
    await menu("Second", "Duplicate");
    await expect.poll(() => blockTexts(ed)).toEqual(["First", "Third", "Third", "Second", "Second"]);
    // The copy has no comment of its own.
    await expect(mark).toHaveCount(1);
    const ids = await ed.locator('[data-node-type="blockContainer"]').evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.id));
    expect(new Set(ids).size).toBe(ids.length);
  });

  test("Indent and Outdent in the keyboard toolbar, enabled only when possible", async () => {
    const { ed, bar } = await open([
      { type: "bulletListItem", content: "Alpha" },
      { type: "bulletListItem", content: "Beta" },
    ], "Beta");
    const indent = bar.getByLabel("Indent", { exact: true });
    const outdent = bar.getByLabel("Outdent", { exact: true });
    await expect(indent).toBeEnabled();
    await expect(outdent).toBeDisabled();
    await indent.tap();
    const nested = ed.locator(".bn-block-group .bn-block-group .bn-block-content");
    await expect(nested).toHaveText("Beta");
    await expect(indent).toBeDisabled();
    await expect(outdent).toBeEnabled();
    expect(await editorFocused(ed)).toBe(true);
    await outdent.tap();
    await expect(nested).toHaveCount(0);
    await ed.getByText("Alpha", { exact: true }).tap();
    await expect(indent).toBeDisabled();
  });

  test("Undo and Redo in the keyboard toolbar; its buttons stay 40px and it scrolls", async () => {
    const { ed, bar } = await open([{ type: "paragraph", content: "Keep this" }], "Keep this");
    await caretAtEnd(page, ed.locator(".bn-inline-content").first());
    await page.keyboard.type(" and add that");
    const first = ed.locator(".bn-block-content").first();
    await expect(first).toHaveText("Keep this and add that");
    await page.waitForTimeout(600);
    await bar.getByLabel("Undo", { exact: true }).tap();
    await expect(first).toHaveText("Keep this");
    await bar.getByLabel("Redo", { exact: true }).tap();
    await expect(first).toHaveText("Keep this and add that");

    const toolbar = bar.locator(".bn-toolbar");
    for (const b of await toolbar.locator("button").all()) {
      const box = (await b.boundingBox())!;
      expect(Math.min(box.width, box.height), (await b.getAttribute("aria-label")) ?? "").toBeGreaterThanOrEqual(40);
    }
    expect(await toolbar.evaluate((el) => getComputedStyle(el).overflowX)).toBe("auto");
    expect(await toolbar.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
  });

  test("pickers don't pull focus away from the text: Turn into, Text color, page icon", async () => {
    const { ed, bar } = await open([{ type: "paragraph", content: "A plain line" }], "A plain line");
    await bar.getByLabel("Turn into").tap();
    await expect(page.locator(".lit-sheet")).toBeVisible();
    expect(await editorFocused(ed)).toBe(true);
    await page.getByRole("menuitem", { name: "Heading 2", exact: true }).tap();
    await expect(ed.locator("h2")).toHaveText("A plain line");
    expect(await editorFocused(ed)).toBe(true);

    await ed.evaluate((el) => (el as HTMLElement).blur());
    await keyboard(page, page.viewportSize()!.height);
    await page.locator(".lit-header-controls").getByText("Add icon").tap();
    const search = page.locator(".lit-emoji-search");
    await expect(search).toBeVisible();
    await expect(search).not.toBeFocused();
  });

  test("Enter on the empty last lines of a code block leaves it", async () => {
    const { ed } = await open([
      { type: "codeBlock", props: { language: "text" }, content: "let x = 1" },
      { type: "paragraph", content: "After the code" },
    ], "After the code");
    await ed.locator("pre code").tap();
    await caretAtEnd(page, ed.locator("pre code"));
    for (let i = 0; i < 3; i++) await page.keyboard.press("Enter");
    await page.keyboard.type("Plain words");
    await expect(ed.locator("pre code")).toHaveText("let x = 1");
    await expect(ed.locator('[data-content-type="paragraph"]').first()).toHaveText("Plain wordsAfter the code");
  });

  test("the image upload panel stays above the keyboard toolbar", async () => {
    const lines = Array.from({ length: 20 }, (_, i) => ({ type: "paragraph", content: `Row ${i + 1}` }));
    const { ed, bar } = await open(lines, "Row 6");
    await caretAtEnd(page, ed.getByText("Row 6", { exact: true }));
    await bar.getByLabel("Insert image").tap();
    const panel = page.locator(".bn-panel");
    await expect(panel).toBeVisible();
    await expect.poll(async () => {
      const p = (await panel.boundingBox())!;
      const t = (await bar.locator(".bn-toolbar").boundingBox())!;
      return p.y >= 0 && p.y + p.height <= t.y + 1 && p.x >= 0 && p.x + p.width <= page.viewportSize()!.width + 1;
    }).toBe(true);
    const upload = page.locator('[data-test="upload-input"]');
    expect((await upload.boundingBox())!.height).toBeGreaterThanOrEqual(36);
  });
});

