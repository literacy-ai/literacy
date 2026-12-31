import { api, makeDb, openDb, row } from "./dbHelpers";
import type { Page } from "@playwright/test";
import { editor, expect, modKey, newPage, signIn, test, uniq } from "./fixtures";

async function openFind(page: Page) {
  await newPage(page, { title: uniq("Find") });
  const ed = await editor(page);
  await ed.click();
  await page.keyboard.insertText("Start");
  await page.keyboard.press("Enter");
  await page.keyboard.insertText("Hello one");
  await page.keyboard.press("Enter");
  await page.keyboard.insertText("Hello two");
  const blocks = ed.locator(".bn-block");
  await blocks.first().click();
  await page.keyboard.press((await modKey(page)) === "Meta" ? "Meta+ArrowRight" : "End");
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press(`${await modKey(page)}+KeyF`);
  const input = page.getByLabel("Find on page", { exact: true }).and(page.locator("input"));
  await expect(input).toBeFocused();
  return { ed, blocks, input };
}

test("web find keeps its width and Escape places the caret after the active match", { tag: "@browsers" }, async ({ user: page }) => {
  const { ed, blocks, input } = await openFind(page);
  const width = (await input.boundingBox())!.width;
  await input.pressSequentially("Hello");
  await expect(input).toHaveValue("Hello");
  await input.press("Enter");
  await expect(input).toBeFocused();
  expect((await input.boundingBox())!.width).toBeCloseTo(width, 0);
  await input.press("Escape");
  await expect(input).toBeHidden();
  await expect(blocks.nth(2)).toHaveClass(/lit-block-flash/);
  await expect(ed).toBeFocused();
  await page.keyboard.type("!");
  await expect(blocks.nth(2)).toHaveText("Hello! two");
  await expect(blocks.nth(1)).toHaveText("Hello one");
});

test("web find handles formatted Hebrew and previous match in a row preview", { tag: "@browsers" }, async ({ user: page }) => {
  const db = await makeDb(page, { rows: 1 });
  const task = db.rows[0];
  await api(page, "PUT", `agent/pages/${task.id}/content`, { markdown: "שלום עולם\n\nשלום **עולם** הבא" });
  await openDb(page, db);
  const source = row(page, task.title);
  await source.hover();
  await source.locator(".lit-db-title-text").click();
  const ed = page.locator(".lit-db-peek .bn-editor");
  await expect(ed).toContainText("שלום עולם");
  await ed.click();
  await page.keyboard.press(`${await modKey(page)}+KeyF`);
  const input = page.getByRole("textbox", { name: "Find on page" });
  await input.fill("שלום עולם");
  const count = page.locator(".lit-page-find [role=status]");
  await expect(count).toHaveText("1 of 2");
  // Find highlights the title on a copy laid over it: the copy scrolls with the preview.
  const scroller = page.locator(".lit-db-peek-scroll");
  await scroller.evaluate(el => { el.scrollTop = 120; });
  expect(await scroller.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
  const copy = (await page.locator(".lit-db-peek .lit-find-title").boundingBox())!;
  const title = (await page.locator("textarea.lit-db-peek-title").boundingBox())!;
  expect(copy.y).toBeCloseTo(title.y, 0);
  await input.press("Shift+Enter");
  await expect(count).toHaveText("2 of 2");
  await page.getByRole("button", { name: "Next match", exact: true }).click();
  await expect(count).toHaveText("1 of 2");
  await input.press("Shift+Enter");
  await input.press("Escape");
  await page.keyboard.insertText("!");
  await expect(ed.locator(".bn-block").last()).toHaveText("שלום עולם! הבא");
});

const replaceKey = async (page: Page) => (await modKey(page)) === "Meta" ? "Meta+Alt+KeyF" : "Control+KeyH";
const toastText = (page: Page) => page.locator(".lit-toast").last();

test("replace: one at a time, whole words and case, Replace all as one undo, databases left alone", { tag: "@browsers" }, async ({ user: page }) => {
  const db = await makeDb(page, { rows: 1 });
  await api(page, "POST", "pages", { parentId: db.id, title: "cat row" });
  const host = await api(page, "POST", "agent/pages", { title: "Cat notes", blocks: [
    { type: "paragraph", content: [{ type: "text", text: "cat", styles: { bold: true } }, " one"] },
    { type: "paragraph", content: "Cat two, concat" },
    { type: "page", props: { pageId: db.id, display: "embedded" } },
  ] });
  await page.goto("/p/" + host.id);
  const ed = await editor(page);
  const blocks = ed.locator(".bn-block-content");
  await expect(ed.locator(".lit-db-card, .lit-db-tr").filter({ hasText: "cat row" }).first()).toBeVisible();
  await ed.locator(".bn-inline-content").first().click();
  await page.keyboard.press(await replaceKey(page));
  const find = page.getByRole("textbox", { name: "Find on page" });
  const replace = page.getByRole("textbox", { name: "Replace with" });
  const count = page.locator(".lit-page-find [role=status]");
  await expect(find).toBeFocused();
  await find.fill("cat");
  // Title, both paragraphs, "concat" and the database row.
  await expect(count).toHaveText("1 of 5");
  // The chevron names the shortcut, and the options sit right beside the arrows.
  await expect(page.locator(".lit-find-toggle")).toHaveAttribute("title", "Hide replace");
  const wholeWord = (await page.getByRole("button", { name: "Match whole word" }).boundingBox())!;
  const previous = (await page.getByRole("button", { name: "Previous match" }).boundingBox())!;
  expect(previous.x - (wholeWord.x + wholeWord.width)).toBeLessThan(8);
  await page.getByRole("button", { name: "Match whole word" }).click();
  await expect(count).toHaveText("1 of 4");
  await page.getByRole("button", { name: "Match case" }).click();
  await expect(count).toHaveText("1 of 2");
  await page.getByRole("button", { name: "Match case" }).click();
  await expect(count).toHaveText("1 of 4");

  // Enter replaces the current match (the title) and moves on to the next.
  await replace.fill("dog");
  await replace.press("Enter");
  await expect(page.locator("textarea.lit-title")).toHaveValue("dog notes");
  await expect(count).toHaveText("1 of 3");
  await expect(replace).toBeFocused();

  await page.getByRole("button", { name: "Replace all", exact: true }).click();
  await expect(toastText(page)).toContainText("Replaced 2 of 3 matches. Text in databases stays as it is.");
  await expect(blocks.nth(0)).toHaveText("dog one");
  await expect(blocks.nth(0).locator("strong")).toHaveText("dog");
  await expect(blocks.nth(1)).toHaveText("dog two, concat");
  await expect(ed.locator(".lit-db").getByText("cat row")).toBeVisible();
  await expect(count).toHaveText("1 of 1");
  await expect(page.getByRole("button", { name: "Replace", exact: true })).toBeDisabled();

  // One undo brings back both paragraphs.
  await find.press("Escape");
  await ed.locator(".bn-inline-content").nth(1).click();
  await page.keyboard.press(`${await modKey(page)}+KeyZ`);
  await expect(blocks.nth(0)).toHaveText("cat one");
  await expect(blocks.nth(1)).toHaveText("Cat two, concat");
  // The title change was saved.
  await expect.poll(async () => { const r = await api(page, "GET", `pages/${host.id}`); return r.page?.title ?? r.title; }).toBe("dog notes");
});

test("replace is not offered to someone who can only read the page", async ({ browser }) => {
  const owner = await signIn(browser, "Replace owner");
  const reader = await signIn(browser, "Replace reader");
  try {
    const host = await api(owner, "POST", "agent/pages", { title: "Read only", blocks: [{ type: "paragraph", content: "cat" }] });
    await api(owner, "PUT", "pages/" + host.id + "/sharing/general", { level: "view" });
    await reader.goto("/p/" + host.id);
    await expect(await editor(reader)).toContainText("cat");
    await reader.locator(".lit-scroller").click({ position: { x: 5, y: 5 } });
    await reader.keyboard.press(await replaceKey(reader));
    const find = reader.getByRole("textbox", { name: "Find on page" });
    await expect(find).toBeFocused();
    await find.fill("cat");
    await expect(reader.locator(".lit-page-find [role=status]")).toHaveText("1 of 1");
    await expect(reader.getByRole("textbox", { name: "Replace with" })).toHaveCount(0);
    await expect(reader.locator(".lit-find-toggle")).toHaveCount(0);
  } finally {
    await owner.context().close();
    await reader.context().close();
  }
});

test("the closed replace row's chevron names its shortcut", async ({ user: page }) => {
  const { input } = await openFind(page);
  const toggle = page.locator(".lit-find-toggle");
  await expect(toggle).toHaveAttribute("title", (await modKey(page)) === "Meta" ? "Replace (⌘⌥F)" : "Replace (Ctrl+H)");
  await toggle.click();
  await expect(page.getByRole("textbox", { name: "Replace with" })).toBeFocused();
  await expect(toggle).toHaveAttribute("title", "Hide replace");
  await expect(input).toBeVisible();
});
