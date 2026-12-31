import { test, expect, apiPage, editor, uniq } from "./fixtures";
import type { Page } from "@playwright/test";

async function rightClickSelection(page: Page) {
  const point = await page.evaluate(() => {
    const rect = window.getSelection()!.getRangeAt(0).getBoundingClientRect();
    return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
  });
  await page.mouse.click(point.x, point.y, { button: "right" });
  return page.locator(".lit-text-actions");
}

test("editor context actions operate on the clicked block and image", async ({ user: page }) => {
  const p = await apiPage(page, { title: uniq("Block actions") });
  const url = new URL("/icon-192.png", page.url()).href;
  const blocks = [
    { type: "paragraph", content: "First text" },
    { type: "paragraph", content: "Second text" },
    { type: "image", props: { url, name: "Icon" } },
  ];
  const r = await page.request.put(`/api/agent/pages/${p.id}/content`, { data: { blocks } });
  expect(r.ok()).toBe(true);
  await page.goto(`/p/${p.id}`);
  const ed = await editor(page);
  await ed.getByText("First text").click();
  await ed.getByText("Second text").click({ button: "right" });
  const menu = page.locator(".lit-block-menu");
  await expect(menu.locator("[data-id=duplicate]")).toHaveCount(0);
  await menu.locator("[data-id=delete]").click();
  await expect(ed.getByText("Second text")).toHaveCount(0);
  await expect(ed.getByText("First text")).toHaveCount(1);
  await ed.locator("img").first().click({ button: "right" });
  await expect(menu.getByText("View original")).toBeVisible();
  const downloaded = page.waitForEvent("download");
  await menu.getByText("Download image").click();
  expect((await downloaded).url()).toBe(url);
});

test("right-click on selected text colors only the selected words", { tag: "@browsers" }, async ({ user: page }) => {
  const p = await apiPage(page, { title: uniq("Selection actions") });
  await page.goto(`/p/${p.id}`);
  const ed = await editor(page);
  await ed.click();
  await page.keyboard.type("First word");
  for (let i = 0; i < 4; i++) await page.keyboard.press("Shift+ArrowLeft");
  await expect(page.locator(".lit-tb-color")).toBeVisible();
  const menu = await rightClickSelection(page);
  await expect(menu.getByText("Normal text")).toBeVisible();
  await expect(menu.getByText("Comment")).toBeVisible();
  await menu.getByRole("button", { name: "Color" }).click();
  await page.locator(".lit-tb-popup [data-id=text-red]").click();
  await expect(ed.locator("[data-style-type=textColor][data-value=red]")).toHaveText("word");
  await rightClickSelection(page);
  await expect(menu.getByRole("group", { name: "Selected text" })).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowRight");
  await expect(menu.getByRole("button", { name: "Bold" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(ed.locator("strong")).toHaveText("word");
  await rightClickSelection(page);
  await menu.getByRole("button", { name: "Clear formatting" }).click();
  await expect(ed.locator("strong, [data-style-type=textColor]")).toHaveCount(0);
  await expect(ed).toHaveText("First word");
});
