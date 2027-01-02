import type { Locator, Page } from "@playwright/test";
import { test, expect, apiPage, newPage, editor, uniq, docText, grantClipboard, pageRoute } from "./fixtures";

// Playwright presses Meta on Mac and Control elsewhere. Block conversion uses platform-specific keys.
const mac = process.platform === "darwin";
const MOD = mac ? "Meta" : "Control";
const turn = (d: number) => (mac ? `Meta+Alt+Digit${d}` : `Control+Shift+Digit${d}`);
// End of the line. On a Mac, Safari's End key scrolls the page and leaves the caret.
const LINE_END = mac ? "Meta+ArrowRight" : "End";

type B = { type: string; text: string; level?: number; checked?: boolean; children?: B[] };

/** The document as nested blocks, read from the editor DOM, without the trailing empty paragraph. */
async function blocks(ed: Locator): Promise<B[]> {
  const list = await ed.evaluate((root) => {
    const walk = (group: Element): any[] =>
      [...group.children]
        .filter((c) => c.classList.contains("bn-block-outer"))
        .map((outer) => {
          const block = outer.querySelector(":scope > .bn-block")!;
          // Toggle blocks wrap their content in a frame with the toggle button.
          const content = block.querySelector(":scope > .bn-block-content, :scope > .bn-toggle-frame > .bn-toggle-slot > .bn-block-content") as HTMLElement;
          const kids = block.querySelector(":scope > .bn-block-group, :scope > .bn-toggle-frame > .bn-toggle-slot > .bn-block-group");
          const ic = content.querySelector(".bn-inline-content");
          const out: any = { type: content.dataset.contentType, text: (ic?.textContent ?? "").replace(/⁠/g, "") };
          const tag = ic?.tagName ?? "";
          if (/^H[1-6]$/.test(tag)) out.level = Number(tag.slice(1));
          if (out.type === "checkListItem") out.checked = !!content.querySelector("input[type=checkbox]:checked");
          if (kids) out.children = walk(kids);
          return out;
        });
    return walk(root.querySelector(".bn-block-group")!);
  });
  while (list.length && list[list.length - 1].type === "paragraph" && !list[list.length - 1].text && !list[list.length - 1].children) list.pop();
  return list;
}
const texts = (bs: B[]) => bs.map((b) => b.text);

async function freshEditor(page: Page, title = "Keys") {
  await newPage(page, { title: uniq(title) });
  const ed = await editor(page);
  await ed.click();
  return ed;
}

/** Type lines as separate paragraphs. */
async function typeLines(page: Page, lines: string[]) {
  for (let i = 0; i < lines.length; i++) {
    if (i) await page.keyboard.press("Enter");
    await page.keyboard.type(lines[i]);
  }
}

/** Select the last n characters (Shift+Home means "start of document" on Mac). */
async function selectBack(page: Page, n: number) {
  for (let i = 0; i < n; i++) await page.keyboard.press("Shift+ArrowLeft");
}

const selected = (ed: Locator) => ed.locator(".lit-block-selected");
/** Text of each selected block's own content (not its children). */
const selectedTexts = (ed: Locator) =>
  ed.evaluate((root) =>
    [...root.querySelectorAll(".lit-block-selected")].map((el) => (el.querySelector(".bn-block-content")?.textContent ?? "").replace(/\u2060/g, "")),
  );

test.describe("block selection (Esc)", () => {
  test("Esc selects the block, arrows move, Shift extends, Backspace deletes", { tag: "@browsers" }, async ({ user: page }) => {
    const ed = await freshEditor(page);
    await typeLines(page, ["one", "two", "three", "four"]);
    await page.keyboard.press("ArrowUp"); // in "three"
    await page.keyboard.press("Escape");
    expect(await selectedTexts(ed)).toEqual(["three"]);
    await expect(ed).toHaveClass(/lit-block-mode/);

    await page.keyboard.press("ArrowUp");
    expect(await selectedTexts(ed)).toEqual(["two"]);
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    expect(await selectedTexts(ed)).toEqual(["four"]);
    await page.keyboard.press("ArrowDown"); // stays at the last block
    expect(await selectedTexts(ed)).toEqual(["four"]);

    await page.keyboard.press("Shift+ArrowUp");
    await page.keyboard.press("Shift+ArrowUp");
    expect(await selectedTexts(ed)).toEqual(["two", "three", "four"]);
    await page.keyboard.press("Shift+ArrowDown");
    expect(await selectedTexts(ed)).toEqual(["three", "four"]);

    // Plain keys don't type into selected blocks.
    await page.keyboard.type("x");
    expect(texts(await blocks(ed))).toEqual(["one", "two", "three", "four"]);

    await page.keyboard.press("Backspace");
    expect(texts(await blocks(ed))).toEqual(["one", "two"]);
    await expect(selected(ed)).toHaveCount(0);
    // The cursor lands at the end of the block above.
    await page.keyboard.type("!");
    expect(texts(await blocks(ed))).toEqual(["one", "two!"]);
  });

  test("an Escape intercepted by a browser that blurs text still selects the block", async ({ user: page }) => {
    await page.addInitScript(() => {
      const intercept = (event: KeyboardEvent) => {
        if (event.key !== "Escape") return;
        window.removeEventListener("keydown", intercept, true);
        event.stopImmediatePropagation();
        (document.activeElement as HTMLElement).blur();
      };
      window.addEventListener("keydown", intercept, true);
      window.addEventListener("keyup", event => {
        if (event.key === "Escape") event.stopImmediatePropagation();
      }, true);
    });
    const ed = await freshEditor(page);
    await typeLines(page, ["one", "two"]);
    await page.keyboard.press("Escape");
    await expect(selected(ed)).toHaveText("two");
    await expect(ed).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(selected(ed)).toHaveCount(0);
    await expect(ed).not.toBeFocused();
  });

  test("Cmd+Shift+arrows move, Tab and Shift+Tab nest", async ({ user: page }) => {
    const ed = await freshEditor(page);
    await typeLines(page, ["a", "b", "c"]);
    await page.keyboard.press("Escape"); // c
    await page.keyboard.press(`${MOD}+Shift+ArrowUp`);
    expect(texts(await blocks(ed))).toEqual(["a", "c", "b"]);
    await page.keyboard.press(`${MOD}+Shift+ArrowUp`);
    expect(texts(await blocks(ed))).toEqual(["c", "a", "b"]);
    expect(await selectedTexts(ed)).toEqual(["c"]);
    await page.keyboard.press(`${MOD}+Shift+ArrowDown`);
    expect(texts(await blocks(ed))).toEqual(["a", "c", "b"]);

    await page.keyboard.press("Tab");
    let doc = await blocks(ed);
    expect(texts(doc)).toEqual(["a", "b"]);
    expect(texts(doc[0].children ?? [])).toEqual(["c"]);
    expect(await selectedTexts(ed)).toEqual(["c"]);
    await page.keyboard.press("Shift+Tab");
    doc = await blocks(ed);
    expect(texts(doc)).toEqual(["a", "c", "b"]);
    expect(doc[0].children).toBeUndefined();
  });

  test("Cmd+A selects the text, then every block", { tag: "@browsers" }, async ({ user: page }) => {
    const ed = await freshEditor(page);
    await typeLines(page, ["x1", "x2", "x3"]);
    await page.keyboard.press(`${MOD}+KeyA`);
    await expect(selected(ed)).toHaveCount(0); // first press: the block's text
    await page.keyboard.press(`${MOD}+KeyA`);
    expect(await selectedTexts(ed)).toEqual(["x1", "x2", "x3"]);
    await page.keyboard.press("Backspace");
    expect(await blocks(ed)).toEqual([]);
  });

  test("Cmd+A inside a table cell selects that cell's content, then every block", { tag: "@browsers" }, async ({ user: page }) => {
    const p = await apiPage(page, { title: uniq("Table select all") });
    const r = await page.request.put(`/api/agent/pages/${p.id}/content`, { data: { blocks: [
      { type: "paragraph", content: "Before" },
      { type: "table", content: { type: "tableContent", rows: [
        { cells: ["cell one text", "second cell"] },
        { cells: ["third cell", "fourth cell"] },
      ] } },
      { type: "paragraph", content: "After" },
    ] } });
    expect(r.ok(), await r.text()).toBeTruthy();
    await page.goto(`/p/${p.id}`);
    const ed = await editor(page);
    await ed.locator("td").first().click();
    await page.keyboard.press(`${MOD}+KeyA`);
    await expect.poll(() => page.evaluate(() => getSelection()?.toString())).toBe("cell one text");
    await expect(selected(ed)).toHaveCount(0);
    await page.keyboard.press(`${MOD}+KeyA`);
    await expect(selected(ed)).toHaveCount(3);
    const picked = await selectedTexts(ed);
    expect(picked[0]).toBe("Before");
    expect(picked[1]).toContain("cell one text");
    expect(picked[1]).toContain("fourth cell");
    expect(picked[2]).toBe("After");
  });

  test("selecting separate blocks keeps the middle block safe through conversion and deletion", async ({ user: page }) => {
    const ed = await freshEditor(page);
    await typeLines(page, ["first", "middle", "last"]);
    const pick = (text: string) => ed.getByText(text, { exact: true }).click({ modifiers: [mac ? "Meta" : "Alt", "Shift"] });
    await pick("first");
    await pick("last");
    expect(await selectedTexts(ed)).toEqual(["first", "last"]);
    await page.keyboard.press(turn(4));
    expect(await selectedTexts(ed)).toEqual(["first", "last"]);
    await page.keyboard.press(`${MOD}+Enter`);
    expect(await selectedTexts(ed)).toEqual(["first", "last"]);
    await page.keyboard.press("Delete");
    expect(await blocks(ed)).toEqual([{ type: "paragraph", text: "middle" }]);
  });

  test("cut and paste a heading with children and the next block without merging their text", { tag: "@browsers" }, async ({ user: page }) => {
    await grantClipboard(page);
    const ed = await freshEditor(page);
    await typeLines(page, ["before", "# Heading", "child"]);
    await page.keyboard.press("Tab");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.type("after");
    const original = await blocks(ed);
    expect(original[1]).toMatchObject({ type: "heading", children: [{ text: "child" }] });
    await page.keyboard.press("Escape");
    await page.keyboard.press("Shift+ArrowUp");
    await page.keyboard.press("Shift+ArrowUp");
    await page.keyboard.press(`${MOD}+KeyX`);
    await expect.poll(async () => texts(await blocks(ed))).toEqual(["before"]);
    await page.keyboard.press(`${MOD}+KeyV`);
    await expect.poll(() => blocks(ed)).toEqual(original);
  });

  test("unavailable clipboard leaves selected blocks intact", async ({ user: page }) => {
    const ed = await freshEditor(page);
    await page.keyboard.type("Keep me");
    await page.keyboard.press("Escape");
    await ed.evaluate(el => {
      const event = new ClipboardEvent("cut", { bubbles: true, cancelable: true });
      // Firefox creates a writable clipboard for synthetic cuts by default.
      Object.defineProperty(event, "clipboardData", { value: null });
      el.dispatchEvent(event);
    });
    expect(await selectedTexts(ed)).toEqual(["Keep me"]);
  });

  test("copy, cut and paste selected blocks", { tag: "@browsers" }, async ({ user: page }) => {
    await grantClipboard(page);
    const ed = await freshEditor(page);
    await typeLines(page, ["red", "green", "blue"]);
    await page.keyboard.press("Escape");
    await page.keyboard.press("Shift+ArrowUp"); // green..blue

    // Real Cmd+C puts BlockNote HTML, HTML and plain text on the clipboard.
    // Paste into a plain text box and read every format the browser hands over.
    await page.keyboard.press(`${MOD}+KeyC`);
    await page.evaluate(() => {
      const ta = document.createElement("textarea");
      ta.id = "clip-probe";
      ta.addEventListener("paste", (e) => {
        const dt = e.clipboardData!;
        (window as any).__clip = { plain: dt.getData("text/plain"), html: dt.getData("text/html"), bn: dt.getData("blocknote/html") };
      });
      document.body.append(ta);
      ta.focus();
    });
    await page.keyboard.press(`${MOD}+KeyV`);
    const data = await page.evaluate(() => (window as any).__clip);
    await page.evaluate(() => document.getElementById("clip-probe")!.remove());
    expect(data.plain).toBe("green\n\nblue");
    expect(data.html).toContain("green");
    // Firefox only puts standard types (plain text, HTML) on the clipboard; pasting
    // then rebuilds the blocks from the HTML.
    if (page.context().browser()?.browserType().name() !== "firefox") expect(data.bn).toContain("blue");

    // Cmd+X removes them.
    await ed.getByText("blue", { exact: true }).click();
    await page.keyboard.press("Escape"); // blue
    await page.keyboard.press("Shift+ArrowUp"); // green..blue
    await page.keyboard.press(`${MOD}+KeyX`);
    await expect.poll(async () => texts(await blocks(ed))).toEqual(["red"]);

    // Real keyboard copy + paste round trip.
    await page.keyboard.press("Escape"); // red
    await page.keyboard.press(`${MOD}+KeyC`);
    await page.keyboard.press(`${MOD}+KeyV`);
    await expect.poll(async () => texts(await blocks(ed))).toEqual(["red", "red"]);
  });
});

test.describe("turn into and block actions", () => {
  test("shortcuts for digits 0 through 8 change the block type", async ({ user: page }) => {
    const ed = await freshEditor(page);
    await page.keyboard.type("Shape shifter");
    const expected: [number, string, Partial<B>?][] = [
      [1, "heading", { level: 1 }],
      [2, "heading", { level: 2 }],
      [3, "heading", { level: 3 }],
      [4, "checkListItem"],
      [5, "bulletListItem"],
      [6, "numberedListItem"],
      [7, "toggleListItem"],
      [8, "codeBlock"],
      [0, "paragraph"],
    ];
    for (const [d, type, extra] of expected) {
      await page.keyboard.press(turn(d));
      const [b] = await blocks(ed);
      expect(b, `digit ${d}`).toMatchObject({ type, text: "Shape shifter", ...(extra ?? {}) });
    }
    // The cursor stays in the block.
    await page.keyboard.type("!");
    expect((await blocks(ed))[0].text).toBe("Shape shifter!");
  });

  test("switching selected list items between bulleted and numbered switches their sub-lists too", async ({ user: page }) => {
    const ed = await freshEditor(page);
    await page.keyboard.type("1. High maintenance");
    await page.keyboard.press("Enter");
    await page.keyboard.type("Unstable");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Tab");
    await page.keyboard.type("- Nested bullet");
    await page.keyboard.press("Enter");
    await page.keyboard.type("[] Nested to-do");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press(turn(6));
    await page.keyboard.type("Left");
    expect(await blocks(ed)).toMatchObject([
      { type: "numberedListItem", text: "High maintenance" },
      { type: "numberedListItem", text: "Unstable", children: [{ type: "bulletListItem" }, { type: "checkListItem" }] },
      { type: "numberedListItem", text: "Left" },
    ]);
    // Select the three items (the nested ones come along), then switch kinds: the nested bullet
    // follows, the nested to-do stays a to-do.
    await ed.getByText("High maintenance").click();
    await page.keyboard.press("Escape");
    await page.keyboard.press("Shift+ArrowDown");
    await page.keyboard.press("Shift+ArrowDown");
    expect(await selectedTexts(ed)).toEqual(["High maintenance", "Unstable", "Left"]);
    await page.keyboard.press(turn(6));
    expect(await blocks(ed)).toMatchObject([
      { type: "numberedListItem" },
      { type: "numberedListItem", children: [{ type: "numberedListItem", text: "Nested bullet" }, { type: "checkListItem", text: "Nested to-do" }] },
      { type: "numberedListItem" },
    ]);
    await page.keyboard.press(turn(5));
    expect(await blocks(ed)).toMatchObject([
      { type: "bulletListItem" },
      { type: "bulletListItem", children: [{ type: "bulletListItem", text: "Nested bullet" }, { type: "checkListItem", text: "Nested to-do" }] },
      { type: "bulletListItem" },
    ]);
    // With just the cursor in an item, only that item changes.
    await page.keyboard.press("Escape");
    await ed.getByText("Unstable").click();
    await page.keyboard.press(turn(6));
    expect((await blocks(ed))[1]).toMatchObject({ type: "numberedListItem", children: [{ type: "bulletListItem" }, { type: "checkListItem" }] });
  });

  test("Cmd+/ opens the block menu: search, turn into, keep selection", async ({ user: page }) => {
    const ed = await freshEditor(page);
    await typeLines(page, ["menu target", "other"]);
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press(`${MOD}+Slash`);
    const menu = page.locator(".lit-block-menu");
    await expect(menu).toBeVisible();
    await expect(page.locator(".lit-help")).toHaveCount(0); // not the help panel
    await expect(menu.locator("input")).toBeFocused();
    expect(await selectedTexts(ed)).toEqual(["menu target"]);
    await page.keyboard.type("heading 2");
    await page.keyboard.press("Enter");
    await expect(menu).toHaveCount(0);
    expect((await blocks(ed))[0]).toMatchObject({ type: "heading", level: 2, text: "menu target" });
    expect(await selectedTexts(ed)).toEqual(["menu target"]);

    // Colors from the menu become the "last used color".
    await page.keyboard.press(`${MOD}+Slash`);
    await page.keyboard.type("blue background");
    await page.keyboard.press("Enter");
    await expect(ed.locator('.bn-block-content[data-background-color="blue"]')).toContainText("menu target");

    // Esc closes the menu and keeps the block selected; Delete from the menu.
    await page.keyboard.press(`${MOD}+Slash`);
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
    expect(await selectedTexts(ed)).toEqual(["menu target"]);
    await page.keyboard.press(`${MOD}+Slash`);
    await page.keyboard.type("delete");
    await page.keyboard.press("Enter");
    expect(texts(await blocks(ed))).toEqual(["other"]);
  });

  test("the command menu shows Cmd+Enter for to-dos and headings without taking the key over", { tag: "@browsers" }, async ({ user: page }) => {
    const ed = await freshEditor(page);
    await page.keyboard.type("[] task");
    const todo = page.getByRole("option", { name: "Check or uncheck to-do" });
    const find = async (words: string) => {
      await page.keyboard.press(`${MOD}+KeyP`);
      await page.getByRole("combobox", { name: "Search commands" }).fill(words);
    };
    const checked = async () => (await blocks(ed))[0].checked;
    for (const words of ["checkbox", "check box", "todo", "to-do"]) {
      await find(words);
      await expect(todo.locator("kbd")).toHaveText(MOD === "Meta" ? ["⌘↵"] : ["Ctrl+Enter"]);
      await page.keyboard.press("Escape");
    }
    await find("checkbox");
    // Inside the menu the key belongs to its results.
    await page.keyboard.press(`${MOD}+Enter`);
    await expect(todo).toBeVisible();
    await page.keyboard.press("Enter");
    await expect(todo).toHaveCount(0);
    expect(await checked()).toBe(true);
    await expect(ed).toBeFocused();
    await page.keyboard.press(`${MOD}+Enter`);
    expect(await checked()).toBe(false);

    // Outside the editor's text the key does nothing to the page, even inside the title's words.
    const title = page.locator("textarea.lit-title");
    const name = await title.inputValue();
    await title.click();
    await title.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(2, 2));
    await page.keyboard.press(`${MOD}+Enter`);
    expect(await checked()).toBe(false);
    await expect(title).toHaveValue(name);

    await ed.getByText("task").click();
    await page.keyboard.press(LINE_END);
    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter"); // leave the list
    await page.keyboard.type("Plain text");
    await find("checkbox");
    await page.keyboard.press("Enter");
    await expect(page.locator(".lit-toast")).toContainText("Put the cursor on a to-do first");
    expect(await checked()).toBe(false);
  });

  test("Cmd+Shift+C starts a comment on the block", async ({ user: page }) => {
    const ed = await freshEditor(page);
    await page.keyboard.press(`${MOD}+Shift+KeyC`);
    await expect(page.locator(".lit-toast")).toContainText("Select text to comment on");
    await page.keyboard.type("Comment on this");
    await page.keyboard.press(`${MOD}+Shift+KeyC`);
    await expect(page.locator(".bn-thread, .bn-comment-editor").first()).toBeVisible();
    await page.keyboard.type("A note");
    await page.getByRole("button", { name: "Send" }).click();
    await expect(ed.locator(".bn-thread-mark")).toContainText("Comment on this");
  });
});

test.describe("markdown and text formatting", () => {
  test("Markdown prefixes create headings, lists, quotes, code blocks and dividers @smoke", async ({ user: page }) => {
    const ed = await freshEditor(page);
    const cases: [string, Partial<B>][] = [
      ["# ", { type: "heading", level: 1 }],
      ["## ", { type: "heading", level: 2 }],
      ["### ", { type: "heading", level: 3 }],
      ["- ", { type: "bulletListItem" }],
      ["* ", { type: "bulletListItem" }],
      ["+ ", { type: "bulletListItem" }],
      ["1. ", { type: "numberedListItem" }],
      ["a. ", { type: "numberedListItem" }],
      ["i. ", { type: "numberedListItem" }],
      ["[] ", { type: "checkListItem" }],
      ["> ", { type: "toggleListItem" }],
      ['" ', { type: "quote" }],
      ["``` ", { type: "codeBlock" }],
    ];
    for (const [md, want] of cases) {
      await page.keyboard.type(md + "x");
      const doc = await blocks(ed);
      expect(doc[doc.length - 1], `markdown "${md}"`).toMatchObject({ ...want, text: "x" });
      // Start a fresh paragraph for the next case.
      await page.keyboard.press(turn(0));
      await page.keyboard.press(LINE_END);
      await page.keyboard.press("Enter");
    }
    await page.keyboard.type("---");
    await expect(ed.locator('[data-content-type="divider"]')).toHaveCount(1);
  });

  test("inline markdown and Cmd+B/I/U/E/Shift+S", { tag: "@browsers" }, async ({ user: page }) => {
    const ed = await freshEditor(page);
    await page.keyboard.type("**bold** *ital* `code` ~strike~ ~~two~~ ");
    await expect(ed.locator("strong")).toHaveText("bold");
    await expect(ed.locator("em")).toHaveText("ital");
    await expect(ed.locator(".bn-inline-content code")).toHaveText("code");
    await expect(ed.locator("s")).toHaveText(["strike", "two"]);

    await page.keyboard.press("Enter");
    const marks: [string, string][] = [
      ["KeyB", "strong"],
      ["KeyI", "em"],
      ["KeyU", "u"],
      ["KeyE", "code"],
    ];
    for (const [key, tag] of marks) {
      await page.keyboard.type(`m${tag}`);
      await selectBack(page, `m${tag}`.length);
      await page.keyboard.press(`${MOD}+${key}`);
      await expect(ed.locator(".bn-block-outer").last().locator(tag)).toHaveText(`m${tag}`);
      await page.keyboard.press("ArrowRight");
      await page.keyboard.press(`${MOD}+${key}`); // turn it off again
      await page.keyboard.press("Enter");
    }
    await page.keyboard.type("gone");
    await selectBack(page, 4);
    await page.keyboard.press(`${MOD}+Shift+KeyS`);
    await expect(ed.locator("s", { hasText: "gone" })).toHaveCount(1);
  });

  test("Cmd+K links selected text instead of opening search", async ({ user: page }) => {
    const other = await apiPage(page, { title: uniq("Linked") });
    const ed = await freshEditor(page);
    await page.keyboard.type("link me");
    await selectBack(page, 7);
    await page.keyboard.press(`${MOD}+KeyK`);
    await expect(page.locator(".lit-qs")).toHaveCount(0);
    const input = page.locator(".lit-link-popup input");
    await expect(input).toBeVisible();
    await input.fill("https://example.com");
    await page.keyboard.press("Enter");
    await expect(ed.locator('a[href="https://example.com"]')).toHaveText("link me");

    await page.keyboard.press(`${MOD}+KeyK`);
    await page.locator(".lit-link-popup [data-id=remove]").click();
    await expect(ed.locator("a")).toHaveCount(0);
    await expect(ed).toContainText("link me");

    // The same box finds pages by title.
    await page.keyboard.press(`${MOD}+KeyK`);
    await input.fill(other.title);
    await page.locator(".lit-link-popup .lit-menu-item", { hasText: other.title }).click();
    await expect(ed.locator("a")).toHaveText("link me");
    await expect(ed.locator("a")).toHaveAttribute("href", pageRoute(other.id));
  });

});

test.describe("slash, @ and + menus", () => {
  test("slash commands and aliases insert the requested block type", async ({ user: page }) => {
    const ed = await freshEditor(page);
    const cases: [string, string, Partial<B>][] = [
      ["/todo", "To-do list", { type: "checkListItem" }],
      ["/h1", "Heading 1", { type: "heading", level: 1 }],
      ["/#", "Heading 1", { type: "heading", level: 1 }],
      ["/h3", "Heading 3", { type: "heading", level: 3 }],
      ["/bullet", "Bulleted list", { type: "bulletListItem" }],
      ["/num", "Numbered list", { type: "numberedListItem" }],
      ["/toggle", "Toggle list", { type: "toggleListItem" }],
      ["/quote", "Quote", { type: "quote" }],
      ["/code", "Code", { type: "codeBlock" }],
      ["/text", "Text", { type: "paragraph" }],
      ["/plain", "Text", { type: "paragraph" }],
    ];
    for (const [cmd, title, want] of cases) {
      await page.keyboard.type(cmd);
      const item = page.locator(".bn-suggestion-menu-item", { hasText: new RegExp(`^${title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`) }).first();
      await expect(item, cmd).toBeVisible();
      await page.keyboard.press("Enter");
      await page.keyboard.type("y");
      const doc = await blocks(ed);
      expect(doc[doc.length - 1], cmd).toMatchObject({ ...want, text: "y" });
      await page.keyboard.press(turn(0));
      await page.keyboard.press("Enter");
    }
    await page.keyboard.type("/div");
    await page.keyboard.press("Enter");
    await expect(ed.locator('[data-content-type="divider"]')).toHaveCount(1);
  });

  test("@ links a page, + creates a sub-page, [[ and + inside words stay text", async ({ user: page }) => {
    const target = await newPage(page, { title: uniq("Linkable") });
    // Two pages with the same title must not leave stale rows in the menu.
    const twin = uniq("Twin");
    await page.request.post("/api/pages", { data: { title: twin } });
    await page.request.post("/api/pages", { data: { title: twin } });
    const ed = await freshEditor(page, "Links");
    const menu = page.locator(".bn-suggestion-menu");
    await page.keyboard.type(`+${twin}`);
    await expect(menu.locator(".bn-suggestion-menu-item")).toHaveCount(3); // "Add new sub-page" + two twins
    await page.keyboard.press("Escape");
    await page.keyboard.press("Enter");

    // [[ is plain text: @ is the way to link a page.
    await page.keyboard.type(`[[${target.title}`);
    await expect(menu).toHaveCount(0);
    await expect(ed).toContainText(`[[${target.title}`);
    await page.keyboard.press("Enter");

    await page.keyboard.type(`see @${target.title}`);
    await expect(menu).toBeVisible();
    await expect(menu.locator(".bn-suggestion-menu-item", { hasText: target.title }).first()).toBeVisible();
    await page.keyboard.press("Enter");
    await expect(ed.locator(".lit-mention")).toContainText(target.title);
    expect(await docText(ed)).not.toContain(`@${target.title}`);

    const child = uniq("Fresh child");
    await page.keyboard.type(`and +${child}`);
    await expect(menu.locator(".bn-suggestion-menu-item").first()).toContainText(`Add new sub-page "${child}"`);
    await page.keyboard.press("Enter");
    await expect(ed.locator(".lit-mention", { hasText: child })).toBeVisible();
    const boot = await (await page.request.get("/api/bootstrap")).json();
    const created = boot.tree.find((n: any) => n.title === child);
    expect(created?.parentId).toBe(new URL(page.url()).pathname.split("/")[2]);

    await page.keyboard.type("1+1");
    await expect(menu).toHaveCount(0);
    await expect(ed).toContainText("1+1");
  });
});

test.describe("app shortcuts", () => {
  test("Cmd arrows navigate after one Escape but move the caret while typing", { tag: "@browsers" }, async ({ user: page }) => {
    test.skip(!mac);
    const second = await apiPage(page, { title: uniq("Second") });
    const first = await newPage(page, { title: uniq("First") });
    await page.locator(".lit-tree-item", { hasText: second.title }).first().click();
    await expect(page.locator(".lit-title")).toHaveValue(second.title);
    const ed = await editor(page);
    await ed.click();
    await page.keyboard.type("text");
    await page.keyboard.press("Meta+ArrowLeft");
    await page.keyboard.type("A");
    await page.keyboard.press("Meta+ArrowRight");
    await page.keyboard.type("B");
    await expect(ed).toContainText("AtextB");
    await page.keyboard.press("Escape");
    await expect(selected(ed)).toHaveCount(1);
    await page.keyboard.press("Meta+ArrowLeft");
    await expect(page.locator(".lit-title")).toHaveValue(first.title);
    await editor(page);
    await page.keyboard.press("Meta+ArrowRight");
    await expect(page.locator(".lit-title")).toHaveValue(second.title);
    await expect(await editor(page)).toContainText("AtextB");

    const title = page.locator(".lit-title");
    await title.focus();
    await page.keyboard.press("Meta+ArrowLeft");
    await expect.poll(() => title.evaluate((el: HTMLTextAreaElement) => el.selectionStart)).toBe(0);
    await page.keyboard.press("Meta+k");
    const search = page.locator(".lit-qs-input");
    await search.fill("hello");
    await search.press("Meta+ArrowLeft");
    await search.press("X");
    await expect(search).toHaveValue("Xhello");
    await expect(page).toHaveURL(new RegExp(second.id));
  });

  test("help shows Windows keys, and shortcuts work on a Hebrew layout", async ({ user: page }) => {
    await page.addInitScript(() => Object.defineProperty(navigator, "platform", { value: "Win32" }));
    await newPage(page, { title: uniq("Layouts") });
    await page.reload();
    await page.locator(".lit-help-btn").click();
    await page.getByRole("button", { name: "Keyboard shortcuts" }).click();
    const help = page.getByRole("dialog", { name: "Keyboard shortcuts" });
    await help.getByPlaceholder("Search shortcuts…").fill("Ctrl+Shift+6");
    await expect(help.locator(".lit-help-row")).toHaveCount(1);
    await expect(help.locator(".lit-help-row")).toContainText("Numbered list");
    await expect(help.locator("kbd")).toHaveText(["Ctrl", "⇧", "6"]);
    await page.keyboard.press("Escape");
    // A Windows Hebrew layout can report a Hebrew letter even with Ctrl held.
    const send = (extra: KeyboardEventInit) => page.evaluate(options =>
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "ל", code: "KeyK", ctrlKey: true, cancelable: true, ...options })), extra);
    expect(await send({ isComposing: true })).toBe(true);
    expect(await send({ altKey: true, modifierAltGraph: true })).toBe(true);
    expect(await send({ key: "q" })).toBe(true);
    expect(await send({})).toBe(false);
    await expect(page.locator(".lit-qs-input")).toBeFocused();
  });

  test("shortcuts stay quiet during IME composition", async ({ user: page }) => {
    const ed = await freshEditor(page);
    await page.keyboard.type("composing");
    await ed.evaluate((el) => {
      el.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", isComposing: true, bubbles: true, cancelable: true }));
    });
    await expect(selected(ed)).toHaveCount(0);
    const prevented = await page.evaluate(() => {
      const ev = new KeyboardEvent("keydown", { key: "\\", code: "Backslash", metaKey: true, ctrlKey: false, isComposing: true, bubbles: true, cancelable: true });
      document.body.dispatchEvent(ev);
      return ev.defaultPrevented;
    });
    expect(prevented).toBe(false);
    await expect(page.locator(".lit-app")).not.toHaveClass(/lit-sidebar-closed/);
  });

  test("support links point at the project and carry no workspace data", async ({ user: page }) => {
    await newPage(page, { title: uniq("Personal notes") });
    await page.getByRole("button", { name: "Support and questions" }).click();
    const links = page.getByRole("navigation", { name: "Support and questions" }).getByRole("link");
    const repo = "https://github.com/literacy-ai/literacy";
    for (const path of ["/issues/new?template=question.md", "/issues/new?template=bug.md", "/issues?q=is%3Aissue", "#readme", "/blob/main/SECURITY.md", ""]) {
      await expect(links.and(page.locator(`[href="${repo + path}"][target="_blank"][rel~="noreferrer"]`))).toHaveCount(1);
    }
    await expect(links.and(page.locator(`[href="https://literacy.so"][target="_blank"][rel~="noreferrer"]`))).toHaveText("literacy.so");
  });
});
