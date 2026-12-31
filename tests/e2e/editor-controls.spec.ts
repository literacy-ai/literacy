import type { Page } from "@playwright/test";
import { test, expect, apiPage, editor, modKey, openAppearance, uniq } from "./fixtures";

async function open(page: Page, blocks: unknown[]) {
  const p = await apiPage(page, { title: uniq("Controls") });
  const r = await page.request.put(`/api/agent/pages/${p.id}/content`, { data: { blocks } });
  expect(r.ok(), await r.text()).toBeTruthy();
  await page.goto(`/p/${p.id}`);
  return editor(page);
}

test("nested lists and toggle controls follow their parent text, not the UI language", { tag: "@browsers" }, async ({ user: page }) => {
  const ed = await open(page, ["שלום", "Hello"].flatMap(content => [
    { type: "bulletListItem", content, children: [{ type: "bulletListItem", content }] },
    { type: "toggleListItem", content },
  ]).concat([{ type: "heading", content: "כותרת" }, { type: "paragraph", content: "טקסט" }]));
  const bullets = ed.locator('[data-content-type="bulletListItem"]');
  const toggles = ed.locator(".bn-toggle-frame");
  for (const i of [0, 1]) {
    const parent = (await bullets.nth(i * 2).boundingBox())!;
    const child = (await bullets.nth(i * 2 + 1).boundingBox())!;
    const indent = parent.width - child.width;
    expect(indent).toBeGreaterThan(0);
    expect(child.x - parent.x).toBeCloseTo(i ? indent : 0, 0);
    const toggle = toggles.nth(i);
    const arrow = (await toggle.locator(".bn-toggle-button").boundingBox())!;
    const label = (await toggle.locator(".bn-inline-content").boundingBox())!;
    if (i) expect(arrow.x + arrow.width).toBeLessThanOrEqual(label.x);
    else expect(arrow.x).toBeGreaterThanOrEqual(label.x + label.width);
    // The fold arrow of a list item with sub-items goes before its bullet too.
    const fold = (await ed.locator(".lit-fold-nested").nth(i).boundingBox())!;
    if (i) expect(fold.x + fold.width).toBeLessThanOrEqual(parent.x + 1);
    else expect(fold.x).toBeGreaterThanOrEqual(parent.x + parent.width - 1);
  }
  const heading = (await ed.locator("h1").boundingBox())!;
  expect((await ed.locator(".lit-fold-btn:not(.lit-fold-nested)").boundingBox())!.x).toBeGreaterThanOrEqual(heading.x + heading.width - 4);
});

test("simple tables give each paragraph its own direction and keep the last cell editable", { tag: "@browsers" }, async ({ user: page }) => {
  const ed = await open(page, [{ type: "table", content: {
    type: "tableContent", rows: [{ cells: ["שלום", "Hello"] }, { cells: ["Test", "שלום עולם"] }],
  } }]);
  const cells = ed.locator("td p");
  await expect(ed.locator("table")).toHaveCSS("direction", "ltr");
  await expect(cells.first()).toHaveCSS("direction", "rtl");
  await expect(cells.nth(1)).toHaveCSS("direction", "ltr");
  await expect(cells.last()).toHaveCSS("direction", "rtl");
  await cells.last().click();
  const mac = process.platform === "darwin";
  await page.keyboard.press(mac ? "Meta+ArrowLeft" : "End");
  await page.keyboard.press(mac ? "Meta+ArrowRight" : "ArrowRight");
  await page.keyboard.insertText("א");
  await expect(cells.last()).toHaveText(mac ? "אשלום עולם" : "שלום עולאם");
});

test("table cells can align their text from the cell, row and selection menus", { tag: "@browsers" }, async ({ user: page }) => {
  const ed = await open(page, [{ type: "table", content: {
    type: "tableContent", rows: [
      { cells: ["A", "B", "C"] },
      { cells: ["a", "b", "c"] },
      { cells: ["x", "y", "z"] },
    ],
  } }]);
  const cells = ed.locator("td");
  // Cell menu: center one cell.
  await cells.nth(1).hover();
  await page.locator(".bn-table-cell-handle").click({ force: true });
  await page.getByText("Align", { exact: true }).click();
  await page.getByText("Center", { exact: true }).click();
  await expect(cells.nth(1)).toHaveAttribute("data-text-alignment", "center");
  await expect(cells.nth(1)).toHaveCSS("text-align", "center");
  // Row handle menu: right-align every cell in the second row.
  await expect(page.locator(".bn-table-handle-menu")).toHaveCount(0);
  await cells.nth(3).hover();
  await page.locator(".bn-table-handle").first().click({ force: true });
  await expect(page.getByText("Insert above", { exact: true })).toBeVisible();
  await page.getByText("Align", { exact: true }).click();
  await expect(page.getByText("Right", { exact: true })).toBeVisible();
  await page.getByText("Right", { exact: true }).click();
  for (const i of [3, 4, 5]) await expect(cells.nth(i)).toHaveAttribute("data-text-alignment", "right");
  await expect(page.locator(".bn-table-handle-menu")).toHaveCount(0);
  // Selection toolbar: justify two cells selected across a cell drag.
  const a = (await cells.nth(0).boundingBox())!;
  const b = (await cells.nth(3).boundingBox())!;
  await page.mouse.move(a.x + 20, a.y + a.height / 2);
  await page.mouse.down();
  await page.mouse.move(a.x + 30, a.y + a.height / 2 + 2, { steps: 5 });
  await page.mouse.move(b.x + 20, b.y + b.height / 2, { steps: 15 });
  await page.mouse.up();
  const align = page.getByLabel("Align", { exact: true }).first();
  await expect(align).toBeVisible();
  await align.click();
  await page.locator(".lit-tb-popup").getByText("Justify", { exact: true }).click();
  await expect(cells.nth(0)).toHaveAttribute("data-text-alignment", "justify");
  await expect(cells.nth(3)).toHaveAttribute("data-text-alignment", "justify");
  // Saved in the document.
  const id = new URL(page.url()).pathname.split("/")[2];
  await expect.poll(async () => {
    const blocks = (await (await page.request.get(`/api/agent/pages/${id}/content?format=blocks`)).json()).blocks;
    return blocks[0].content.rows[1].cells[0].props.textAlignment;
  }).toBe("justify");
});

test("markdown lists, to-dos and headings work in table cells and survive reload", { tag: "@browsers" }, async ({ user: page }) => {
  const ed = await open(page, [{ type: "table", content: {
    type: "tableContent", rows: [{ cells: ["", "", "", ""] }],
  } }]);
  const cells = ed.locator("td");
  await cells.nth(0).click();
  await page.keyboard.type("* ");
  await expect(cells.nth(0).locator('.lit-cell-block[data-cell-format="bullet"]')).toHaveCount(1);
  await expect(cells.nth(0)).not.toContainText("*");
  await page.keyboard.type("First");
  await page.keyboard.press("Enter");
  await page.keyboard.type("Second");
  await expect(cells.nth(0).locator("p.lit-cell-paragraph")).toHaveText(["First", "Second"]);
  await expect(cells.nth(0).locator('.lit-cell-block[data-cell-format="bullet"]')).toHaveCount(2);
  // Numbered list.
  await cells.nth(1).click();
  await page.keyboard.type("1. One");
  await expect(cells.nth(1).locator('.lit-cell-block[data-cell-format="numbered"]')).toHaveCount(1);
  await expect(cells.nth(1).locator("p.lit-cell-paragraph")).toHaveText("One");
  // To-do checkbox toggles its saved state.
  await cells.nth(2).click();
  await page.keyboard.type("[] Task");
  const block = cells.nth(2).locator('.lit-cell-block[data-cell-format="todo"]');
  await expect(block).toHaveCount(1);
  await block.locator("input[type=checkbox]").click();
  await expect(block).toHaveAttribute("data-cell-checked", "true");
  // Heading.
  await cells.nth(3).click();
  await page.keyboard.type("# Title");
  await expect(cells.nth(3).locator('.lit-cell-block[data-cell-format="h1"]')).toHaveCount(1);
  await expect(cells.nth(3).locator("p.lit-cell-paragraph")).toHaveText("Title");
  // Inline marks still work alongside the new block shortcuts.
  await page.keyboard.press("End");
  await page.keyboard.type(" **bold** ");
  await expect(cells.nth(3).locator("strong")).toHaveText("bold");
  await page.waitForTimeout(1200);
  await page.reload();
  await expect(ed.locator("td").nth(0).locator('.lit-cell-block[data-cell-format="bullet"]')).toHaveCount(2);
  await expect(ed.locator("td").nth(2).locator('.lit-cell-block[data-cell-format="todo"]')).toHaveAttribute("data-cell-checked", "true");
  await expect(ed.locator("td").nth(3).locator('.lit-cell-block[data-cell-format="h1"]')).toHaveCount(1);
});

async function checkHistory(page: Page, before: () => Promise<void>, after: () => Promise<void>) {
  const mod = await modKey(page);
  await after();
  await page.keyboard.press(`${mod}+z`);
  await before();
  await page.keyboard.press(`${mod}+Shift+z`);
  await after();
}

test("editor undo and redo: typing and rapid checkbox changes are distinct actions", async ({ user: page }) => {
  const ed = await open(page, [
    { type: "paragraph", content: "List" },
    { type: "checkListItem", content: "First" },
    { type: "checkListItem", content: "Second" },
  ]);
  const mod = await modKey(page);
  const title = ed.locator(".bn-inline-content").first();
  const boxes = ed.locator('input[type="checkbox"]');
  await title.click();
  await page.keyboard.press("End");
  await page.keyboard.type(" abc");
  // Trigger both controls in one task so this also catches time-based merging.
  await ed.evaluate(root => {
    for (let i = 0; i < 2; i++) root.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')[i].click();
    (document.activeElement as HTMLElement)?.blur();
  });
  await expect(boxes.nth(0)).toBeChecked();
  await expect(boxes.nth(1)).toBeChecked();
  await page.keyboard.press(`${mod}+z`);
  await expect(boxes.nth(0)).toBeChecked();
  await expect(boxes.nth(1)).not.toBeChecked();
  await page.keyboard.press(`${mod}+z`);
  await expect(boxes.nth(0)).not.toBeChecked();
  await expect(title).toHaveText("List abc");
  await page.keyboard.press(`${mod}+z`);
  await expect(title).toHaveText("List");
  await page.keyboard.press(`${mod}+Shift+z`);
  await expect(title).toHaveText("List abc");
  await expect(boxes.nth(0)).not.toBeChecked();
  await page.keyboard.press(`${mod}+Shift+z`);
  await expect(boxes.nth(0)).toBeChecked();
  await expect(boxes.nth(1)).not.toBeChecked();
  // Editing again invalidates only the outstanding redo.
  await boxes.nth(0).click();
  await page.keyboard.press(`${mod}+Shift+z`);
  await expect(boxes.nth(0)).not.toBeChecked();
  await expect(boxes.nth(1)).not.toBeChecked();
});

test("editor undo skips an edit removed in another tab without jumping past a page action", async ({ user: page }) => {
  const ed = await open(page, [{ type: "checkListItem", content: "Keep" }, { type: "paragraph", content: "Text" }]);
  const mod = await modKey(page);
  const box = ed.locator('input[type="checkbox"]');
  const root = page.locator(".lit-page");
  await box.click();
  const menu = await openAppearance(page);
  await menu.locator(".lit-menu-item", { hasText: "Full width" }).click();
  await expect(root).toHaveClass(/lit-full-width/);
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  const line = ed.locator(".bn-inline-content").last();
  await line.click();
  await page.keyboard.press("End");
  await page.keyboard.type("x");
  await expect(line).toHaveText("Textx");
  const peer = await page.context().newPage();
  await peer.goto(page.url());
  const other = (await editor(peer)).locator(".bn-inline-content").last();
  await expect(other).toContainText("Textx");
  await other.click();
  await peer.keyboard.press("End");
  await peer.keyboard.press("Backspace");
  await peer.keyboard.type(" updated");
  await expect(line).toContainText("Text updated");
  await peer.close();
  await page.bringToFront();
  await line.click();
  await page.keyboard.press(`${mod}+z`);
  await expect(root).not.toHaveClass(/lit-full-width/);
  await expect(box).toBeChecked();
  await page.keyboard.press(`${mod}+z`);
  await expect(box).not.toBeChecked();
  await expect(line).toHaveText("Text updated");
  await page.keyboard.press(`${mod}+Shift+z`);
  await expect(box).toBeChecked();
  await expect(line).toHaveText("Text updated");
});

test("editor undo preserves comment anchors and skips discussion activity", async ({ user: page }) => {
  const ed = await open(page, [{ type: "checkListItem", content: "Task" }, { type: "paragraph", content: "Reference" }]);
  const box = ed.locator('input[type="checkbox"]');
  await box.click();
  await ed.locator(".bn-inline-content").last().dblclick({ position: { x: 15, y: 5 } });
  await page.locator('.bn-formatting-toolbar [aria-label="Add comment"]').click();
  await expect(page.locator(".bn-comment-editor .bn-editor").last()).toBeFocused();
  await page.keyboard.type("Revisit this");
  await page.getByRole("button", { name: "Send" }).click();
  const mark = ed.locator(".bn-thread-mark:not([data-orphan])");
  await expect(mark).toHaveText("Reference");
  await ed.locator(".bn-inline-content").first().click();
  await page.keyboard.press(`${await modKey(page)}+z`);
  await expect(box).not.toBeChecked();
  await expect(mark).toHaveText("Reference");
});

test("a table grows past the text into the margin, then scrolls", { tag: "@browsers" }, async ({ user: page }) => {
  const long = "Words that wrap onto more than one line in a cell. ".repeat(4);
  const ed = await open(page, [
    { type: "table", content: { type: "tableContent", columnWidths: [200, 200], rows: [{ cells: ["one", "two"] }] } },
    { type: "table", content: { type: "tableContent", rows: [{ cells: [long, long] }] } },
  ]);
  const layout = (i = 0) => ed.locator(".tableWrapper").nth(i).evaluate(el => {
    const page = el.closest(".lit-scroller")!;
    const block = getComputedStyle(el.parentElement!);
    return {
      text: el.parentElement!.clientWidth - parseFloat(block.paddingLeft) - parseFloat(block.paddingRight), shown: el.clientWidth, hidden: el.scrollWidth - el.clientWidth,
      table: el.querySelector("table")!.offsetWidth, gap: page.getBoundingClientRect().left + page.clientWidth - el.getBoundingClientRect().right,
    };
  });
  const drag = async (by: number) => {
    const box = (await ed.locator("table").first().locator("td").last().boundingBox())!;
    const [x, y] = [box.x + box.width - 2, box.y + box.height / 2];
    await page.mouse.move(x, y);
    await expect(ed).toHaveClass(/resize-cursor/);
    await page.mouse.down();
    await page.mouse.move(x + by, y, { steps: 6 });
    await page.mouse.up();
  };
  expect(await layout()).toMatchObject({ shown: (await layout()).text, hidden: 0 });

  // Past the text's edge: the table takes the room and nothing is squeezed or hidden. Its left edge stays put.
  const start = (await ed.locator("table").first().boundingBox())!.x;
  await drag(400);
  await expect.poll(async () => (await layout()).table).toBeGreaterThan(780);
  const wide = await layout();
  expect(wide.shown).toBeGreaterThan(wide.text);
  expect(wide.hidden).toBe(0);
  expect((await ed.locator("table").first().boundingBox())!.x).toBe(start);
  expect(Math.abs(await ed.locator("td").first().evaluate((el: HTMLElement) => el.offsetWidth) - 200)).toBeLessThanOrEqual(1);
  // Columns without a width still wrap to the text.
  expect(await layout(1)).toMatchObject({ shown: wide.text, hidden: 0 });

  // Less room: it stops short of the page's edge and scrolls. The page itself does not.
  await page.setViewportSize({ width: 1000, height: 800 });
  await expect.poll(async () => (await layout()).gap).toBeGreaterThanOrEqual(47);
  expect((await layout()).hidden).toBeGreaterThan(0);
  expect((await layout()).table).toBe(wide.table);
  // Scrolled to its end, the row handle and the bar that adds rows stay at the part that shows.
  await ed.locator(".tableWrapper").first().evaluate(el => { el.scrollLeft = el.scrollWidth; });
  await ed.locator("td").nth(1).hover();
  const edges = (el: Element) => { const r = el.getBoundingClientRect(); return [r.left, r.right]; };
  const [left, right] = await ed.locator(".tableWrapper").first().evaluate(edges);
  const [barLeft, barRight] = await page.locator(".bn-extend-button-add-remove-rows").evaluate(edges);
  expect(barLeft).toBeGreaterThanOrEqual(left - 1);
  expect(barRight).toBeLessThanOrEqual(right + 1);
  expect(barRight - barLeft).toBeGreaterThan(300);
  for (const handle of await page.locator(".bn-table-handle").all()) {
    const [from, to] = await handle.evaluate(edges);
    expect(from).toBeGreaterThan(left - 20);
    expect(to).toBeLessThan(right + 1);
  }
  // They go once the mouse leaves over the space above the table, beside the column handle.
  const [row, title] = [(await ed.locator("td").nth(1).boundingBox())!, (await page.locator(".lit-title").boundingBox())!];
  await page.mouse.move(left + 60, row.y + row.height / 2);
  await page.mouse.move(left + 60, title.y + title.height / 2, { steps: 25 });
  await expect(page.locator(".bn-extend-button")).toHaveCount(0);
  expect(await page.locator(".lit-scroller").evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
  await page.setViewportSize({ width: 390, height: 800 });
  await expect.poll(async () => { const l = await layout(); return l.shown - l.text; }).toBe(0);

  // Saved, and "Fit to page width" brings it back to the text's width.
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.reload();
  await expect.poll(async () => (await layout()).table).toBe(wide.table);
  await ed.locator("td").first().hover();
  await page.locator(".lit-drag-handle").click();
  await page.locator(".lit-block-menu [data-id=fit-width]").click();
  await expect.poll(async () => { const l = await layout(); return l.shown - l.text; }).toBe(0);
  const fitted = await layout();
  expect(fitted.hidden).toBe(0);
  expect(fitted.table).toBeGreaterThan(fitted.text - 40);
});

test("editor undo and redo: simple table column drag keeps cells and widths together", { tag: "@browsers" }, async ({ user: page }) => {
  const ed = await open(page, [{ type: "table", content: {
    type: "tableContent", columnWidths: [160, 200, 120], rows: [{ cells: ["A", "B", "C"] }, { cells: ["a", "b", "c"] }],
  } }]);
  const cells = ed.locator("td");
  const widths = () => cells.evaluateAll(nodes => nodes.slice(0, 3).map(n => n.clientWidth));
  const original = await widths();
  await cells.nth(3).hover();
  await page.locator(".bn-table-handle").last().dragTo(cells.nth(5), { steps: 12 });
  await checkHistory(page, async () => {
    await expect(cells).toHaveText(["A", "B", "C", "a", "b", "c"]);
    expect(await widths()).toEqual(original);
  }, async () => {
    await expect(cells).toHaveText(["B", "C", "A", "b", "c", "a"]);
    expect(await widths()).toEqual([original[1], original[2], original[0]]);
  });
});

test("editor undo and redo: table row menu after focus leaves the editor", async ({ user: page }) => {
  const ed = await open(page, [{ type: "table", content: {
    type: "tableContent", columnWidths: [128, 128], rows: [{ cells: ["A", "B"] }, { cells: ["a", "b"] }],
  } }]);
  const cells = ed.locator("td");
  await cells.first().hover();
  await page.locator(".bn-table-handle").first().click({ force: true });
  await page.getByRole("menuitem", { name: "Delete", exact: true }).click();
  await checkHistory(page, () => expect(cells).toHaveText(["A", "B", "a", "b"]), () => expect(cells).toHaveText(["a", "b"]));
});

for (const delay of [false, true]) test(`editor undo and redo: a pasted file ${delay ? "undone before upload finishes" : "and its upload are one step"}`, async ({ user: page, browserName }) => {
  test.skip(browserName === "firefox", "Firefox strips files from synthetic paste events");
  const ed = await open(page, [{ type: "paragraph", content: "Notes" }]);
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const mod = await modKey(page);
  if (delay) await page.route("**/api/uploads?*", async route => {
    await held;
    await route.continue();
  });
  await ed.locator(".bn-inline-content").first().click();
  await ed.evaluate(root => {
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File(["sample"], "sample.txt", { type: "text/plain" }));
    root.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  });
  const file = ed.locator('[data-content-type="file"]');
  if (delay) {
    try {
      await expect(file).toHaveCount(1);
      await page.keyboard.press(`${mod}+z`);
      await expect(file).toHaveCount(0);
    } finally {
      release();
    }
    await page.waitForResponse("**/api/uploads?*");
    await page.keyboard.press(`${mod}+Shift+z`);
  }
  await checkHistory(page, () => expect(file).toHaveCount(0), () => expect(file).toHaveAttribute("data-url", /^\/uploads\/.*\.txt$/));
  await expect(ed).toContainText("Notes");
});

test("a pasted picture can show inline while uploading and keeps the same upload", async ({ user: page, browserName }) => {
  test.skip(browserName === "firefox", "Firefox strips files from synthetic paste events");
  const ed = await open(page, [{ type: "paragraph", content: "Notes" }]);
  let release!: () => void;
  let requests = 0;
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/uploads?*", async route => {
    requests++;
    await held;
    await route.continue();
  });
  await ed.locator(".bn-inline-content").first().click();
  await ed.evaluate(root => {
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File(['<svg xmlns="http://www.w3.org/2000/svg" width="30" height="30"/>'], "Map.svg", { type: "image/svg+xml" }));
    root.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  });
  const inline = ed.locator('[data-content-type="image"]');
  try {
    await expect(page.locator(".lit-paste-menu").getByRole("menuitem")).toHaveText(["Image", "Keep file"]);
    await expect(ed.locator('[data-content-type="file"]')).toHaveCount(1);
    await page.keyboard.press("Enter");
    await expect(inline).toHaveCount(1);
  } finally { release(); }
  await expect(inline).toHaveAttribute("data-url", /^\/uploads\//);
  expect(requests).toBe(1);
  await expect(ed).toContainText("Notes");
});
