import type { Locator, Page } from "@playwright/test";
import { test, expect, editor, modKey, treeItem, apiPage, uniq } from "./fixtures";

const paragraph = (content: string) => ({ type: "paragraph", content });

async function open(page: Page, blocks: unknown[]) {
  const response = await page.request.post("/api/agent/pages", { data: { title: uniq("Select blocks"), blocks } });
  expect(response.ok()).toBeTruthy();
  await page.goto(`/p/${(await response.json()).id}`);
  return editor(page);
}

const selected = (ed: Locator) => ed.locator(".lit-block-selected .bn-block-content");
const line = (ed: Locator, n: number) => ed.locator(".bn-inline-content").nth(n);
async function blank(el: Locator, rtl = false) {
  return el.evaluate((node, rtl) => {
    const box = node.closest(".bn-block-content")!.getBoundingClientRect();
    return { x: rtl ? box.left + 60 : box.right - 60, y: box.top + box.height / 2 };
  }, rtl);
}

async function margin(el: Locator, side: "left" | "right") {
  return el.evaluate((node, side) => {
    const viewport = node.closest(".lit-scroller")!.getBoundingClientRect();
    const block = node.closest(".bn-block-content")!.getBoundingClientRect();
    const x = side === "right" ? viewport.right - 48 : viewport.left + 48;
    return { x: Math.round(x), y: Math.round(block.top + block.height / 2) };
  }, side);
}

test("drag from empty space beside a line, reverse, then delete and undo just those blocks", { tag: "@browsers" }, async ({ user: page }) => {
  const words = ["First", "Second", "Third", "Fourth", "Last"];
  const ed = await open(page, words.map(paragraph));
  const anchor = await blank(line(ed, 2));
  await page.mouse.move(anchor.x, anchor.y);
  await page.mouse.down();
  await page.mouse.move(anchor.x, (await blank(line(ed, 4))).y, { steps: 6 });
  await expect(selected(ed)).toHaveText(words.slice(2));
  const second = (await line(ed, 1).boundingBox())!;
  await page.mouse.move(second.x + 20, second.y + 12, { steps: 9 });
  await expect(selected(ed)).toHaveText(["Second", "Third"]);
  await page.mouse.up();
  await expect(ed).toBeFocused();
  await expect(selected(ed)).toHaveText(["Second", "Third"]);
  expect(await page.evaluate(() => window.getSelection()?.toString())).toBe("");
  await expect(page.locator(".bn-formatting-toolbar")).toBeHidden();
  await page.keyboard.press("Shift+ArrowUp");
  await expect(selected(ed)).toHaveText(words.slice(0, 3));
  await page.keyboard.press("Backspace");
  await expect(ed.locator(".bn-block-content")).toHaveText(words.slice(3));
  await page.keyboard.press(`${await modKey(page)}+z`);
  await expect(ed.locator(".bn-block-content")).toHaveText(words);
});

test("plain clicks still place the caret and dragging from a word selects text", { tag: "@browsers" }, async ({ user: page }) => {
  const ed = await open(page, [paragraph("Keep these words"), paragraph("Another paragraph")]);
  const p = line(ed, 0);
  const end = await blank(p);
  await page.mouse.click(end.x, end.y);
  await page.keyboard.type(".");
  await expect(p).toHaveText("Keep these words.");
  const span = await p.evaluate(el => {
    const range = document.createRange();
    range.setStart(el.firstChild!, 5);
    range.setEnd(el.firstChild!, 10);
    const box = range.getBoundingClientRect();
    return { left: box.left, right: box.right, y: box.top + box.height / 2 };
  });
  await page.mouse.move(span.left, span.y);
  await page.mouse.down();
  await page.mouse.move(span.right, span.y, { steps: 6 });
  await expect(page.locator(".lit-block-marquee")).toHaveCount(0);
  await page.mouse.up();
  await expect.poll(() => page.evaluate(() => getSelection()?.toString())).toBe("these");
  await expect(selected(ed)).toHaveCount(0);
  await page.mouse.move(end.x, end.y);
  await page.mouse.down();
  await page.mouse.move(span.right, span.y, { steps: 10 });
  await page.mouse.up();
  await expect.poll(() => page.evaluate(() => getSelection()?.toString())).toBe(" words.");
  await expect(selected(ed)).toHaveCount(0);
  await page.mouse.click(span.left, span.y);
  await page.mouse.move(span.left + 2, span.y);
  await page.mouse.down();
  await page.mouse.move(span.right, (await blank(line(ed, 1))).y, { steps: 8 });
  await expect(page.locator(".lit-block-marquee")).toHaveCount(0);
  await page.mouse.up();
  await expect.poll(() => page.evaluate(() => getSelection()?.toString())).toMatch(/these words\.\s+Another/);
  await expect(selected(ed)).toHaveCount(0);
});

test("a drag beside Hebrew in a page preview selects only the preview's blocks", { tag: "@browsers" }, async ({ user: page }) => {
  const target = await apiPage(page, { title: uniq("Preview") });
  const blocks = [paragraph("שלום"), { type: "bulletListItem", content: "שתיים" }, paragraph("Last")];
  const put = await page.request.put(`/api/agent/pages/${target.id}/content`, { data: { blocks } });
  expect(put.ok()).toBeTruthy();
  await open(page, [paragraph("Behind")]);
  await treeItem(page, target.title, "Workspace").click({ modifiers: ["Alt"] });
  const peek = page.locator(".lit-page-peek .lit-editor:not(.lit-loading) .bn-editor");
  await expect(line(peek, 0)).toHaveText("שלום");
  await expect(line(peek, 0)).toHaveCSS("direction", "rtl");
  await page.locator(".lit-page-peek").evaluate(async el => Promise.all(el.getAnimations().map(a => a.finished)));
  const start = await blank(line(peek, 0), true);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x, (await blank(line(peek, 1), true)).y, { steps: 6 });
  await page.mouse.up();
  await expect(selected(peek)).toHaveText(["שלום", "שתיים"]);
  await expect(page.locator(".lit-main .lit-scroller .lit-block-selected")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(peek).toBeVisible();
  await expect(selected(peek)).toHaveCount(0);
});

test("holding a block drag at the edge scrolls and keeps the original anchor", { tag: "@browsers" }, async ({ user: page }) => {
  const ed = await open(page, Array.from({ length: 70 }, (_, i) => paragraph("Line " + i)));
  const start = await margin(line(ed, 2), "right");
  const inside = await blank(line(ed, 2));
  const scroller = page.locator(".lit-main .lit-scroller");
  const box = (await scroller.boundingBox())!;
  const bottom = box.y + box.height - 5;
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(inside.x, bottom, { steps: 4 });
  await expect.poll(() => scroller.evaluate(el => el.scrollTop)).toBeGreaterThan(250);
  await expect(page.locator(".lit-block-marquee")).toBeVisible();
  await expect(selected(ed).first()).toHaveText("Line 2");
  await page.mouse.up();
  await expect(page.locator(".lit-block-marquee")).toHaveCount(0);
  const last = await selected(ed).last().textContent();
  await expect(page.locator("body")).not.toHaveClass(/lit-selecting-blocks/);
  await page.mouse.move(start.x, start.y);
  await expect(selected(ed).last()).toHaveText(last!);
});
