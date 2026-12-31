import type { Page } from "@playwright/test";
import { apiPage, editor, expect, modKey, newPage, openAppearance, test, treeItem, uniq } from "./fixtures";

async function toggleWidth(page: Page) {
  const menu = await openAppearance(page);
  await menu.locator(".lit-menu-item", { hasText: "Full width" }).click();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await expect(page.locator(".lit-page")).toHaveClass(/lit-full-width/);
}

test("text and page actions share chronological history, including redo and branching", { tag: "@browsers" }, async ({ user: page }) => {
  await newPage(page, { title: uniq("Mixed") });
  const ed = await editor(page);
  const mod = await modKey(page);
  const host = page.locator(".lit-page");
  await ed.click();
  await page.keyboard.type("first");
  await toggleWidth(page);
  await ed.locator(".bn-inline-content").first().click();
  await page.keyboard.press(mod === "Meta" ? "Meta+ArrowRight" : "End");
  await page.keyboard.type(" second");
  await expect(ed).toContainText("first second");
  await page.keyboard.press(`${mod}+z`);
  await expect(ed).not.toContainText("second");
  await expect(ed).toContainText("first");
  await expect(host).toHaveClass(/lit-full-width/);
  await page.keyboard.press(`${mod}+z`);
  await expect(host).not.toHaveClass(/lit-full-width/);
  await page.keyboard.press(`${mod}+z`);
  await expect(ed).not.toContainText("first");
  await page.keyboard.press(`${mod}+Shift+z`);
  await expect(ed).toContainText("first");
  await page.keyboard.press(`${mod}+Shift+z`);
  await expect(host).toHaveClass(/lit-full-width/);
  await page.keyboard.press(`${mod}+Shift+z`);
  await expect(ed).toContainText("first second");
  await page.keyboard.press(`${mod}+z`);
  await toggleFavorite(page);
  await ed.locator(".bn-inline-content").first().click();
  await page.keyboard.press(`${mod}+Shift+z`);
  await expect(ed).not.toContainText("second");
});

async function toggleFavorite(page: Page) {
  await page.locator(".lit-topbar-fav").click();
  await expect(page.locator(".lit-topbar-fav")).toHaveAttribute("title", /Remove/);
}

test("native text fields, IME and search keep their own keyboard handling", { tag: "@browsers" }, async ({ user: page }) => {
  const p = await newPage(page, { title: uniq("Title") });
  await editor(page);
  await toggleWidth(page);
  const mod = await modKey(page);
  const title = page.locator(".lit-title").first();
  await title.focus();
  await page.keyboard.insertText("addition");
  await page.keyboard.press(`${mod}+z`);
  await expect(title).toHaveValue(p.title);
  await page.keyboard.press(`${mod}+k`);
  const input = page.locator(".lit-qs-input");
  await expect(input).toBeFocused();
  await page.keyboard.insertText("testing");
  await page.keyboard.press(`${mod}+z`);
  await expect(input).toHaveValue("");
  await page.keyboard.press("Escape");
  await page.evaluate(mac => {
    document.body.dispatchEvent(new KeyboardEvent("keydown", {
      bubbles: true, cancelable: true, key: "z", code: "KeyZ", metaKey: mac, ctrlKey: !mac, isComposing: true,
    }));
  }, mod === "Meta");
  await expect(page.locator(".lit-page")).toHaveClass(/lit-full-width/);
  await (await editor(page)).click();
  await page.keyboard.press(`${mod}+z`);
  await expect(page.locator(".lit-page")).not.toHaveClass(/lit-full-width/);
});

test("desktop menu, browser history events and Hebrew Ctrl shortcuts perform one step each", async ({ user: page }) => {
  await page.addInitScript(() => Object.defineProperty(navigator, "platform", { value: "Win32" }));
  await newPage(page, { title: uniq("Events") });
  await editor(page);
  await toggleWidth(page);
  const host = page.locator(".lit-page");
  const menu = (action: string) => page.evaluate(name =>
    document.dispatchEvent(new Event("literacy:" + name, { cancelable: true })), action);
  expect(await menu("undo")).toBe(false);
  await expect(host).not.toHaveClass(/lit-full-width/);
  expect(await menu("redo")).toBe(false);
  await expect(host).toHaveClass(/lit-full-width/);
  const input = (inputType: string) => page.evaluate(inputType =>
    document.body.dispatchEvent(new InputEvent("beforeinput", { inputType, cancelable: true, bubbles: true })), inputType);
  expect(await input("historyUndo")).toBe(false);
  await expect(host).not.toHaveClass(/lit-full-width/);
  expect(await input("historyRedo")).toBe(false);
  await expect(host).toHaveClass(/lit-full-width/);
  await page.dispatchEvent("body", "keydown", { ctrlKey: true, key: "ז", code: "KeyZ" });
  await expect(host).not.toHaveClass(/lit-full-width/);
  await page.keyboard.press("Control+y");
  await expect(host).toHaveClass(/lit-full-width/);
});

test("undo in a side peek leaves the page behind it alone", async ({ user: page }) => {
  const target = await apiPage(page, { title: uniq("Peek") });
  await newPage(page, { title: uniq("Main") });
  await editor(page);
  await toggleWidth(page);
  await treeItem(page, target.title, "Workspace").click({ modifiers: ["Alt"] });
  const peek = page.locator(".lit-page-peek");
  const ed = peek.locator(".lit-editor:not(.lit-loading) .bn-editor");
  const mod = await modKey(page);
  await ed.click();
  await page.keyboard.type("peek content");
  await page.keyboard.press(`${mod}+z`);
  await expect(ed).not.toContainText("peek content");
  await page.keyboard.press(`${mod}+z`);
  await expect(page.locator(".lit-page").first()).toHaveClass(/lit-full-width/);
  await peek.locator('[title="Close (Esc)"]').click();
  await expect(peek).toHaveCount(0);
  await page.keyboard.press(`${mod}+z`);
  await expect(page.locator(".lit-page")).not.toHaveClass(/lit-full-width/);
});

test("undo leaves sharing alone and reverses the previous layout change", async ({ user: page }) => {
  await newPage(page, { title: uniq("Permissions") });
  await editor(page);
  await toggleWidth(page);
  const share = page.locator(".lit-topbar").getByRole("button", { name: "Share", exact: true });
  await share.click();
  const general = page.locator(".lit-share-general .lit-share-level");
  await general.click();
  await page.locator(".lit-share-menu .lit-menu-item", { hasText: "Can view" }).first().click();
  await expect(general).toHaveText("Can view");
  await page.keyboard.press("Escape");
  await (await editor(page)).click();
  await page.keyboard.press(`${await modKey(page)}+z`);
  await expect(page.locator(".lit-page")).not.toHaveClass(/lit-full-width/);
  await share.click();
  await expect(general).toHaveText("Can view");
});
