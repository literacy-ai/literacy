import { expect, modKey, newPage, test, uniq } from "./fixtures";

test("mixed-language page labels and search follow the first strong character", { tag: "@browsers" }, async ({ user: page }) => {
  const title = uniq("2026 · פגישה (Design)");
  await newPage(page, { title });
  await expect(page.locator(".lit-title")).toHaveCSS("direction", "rtl");
  await expect(page.locator(".lit-tree-title", { hasText: title }).first()).toHaveCSS("direction", "rtl");
  await expect(page.locator('.lit-crumb[aria-current="page"] > span:last-child')).toHaveCSS("direction", "rtl");

  await page.keyboard.press(`${await modKey(page)}+k`);
  const input = page.getByRole("combobox", { name: "Search Literacy" });
  await input.fill("2026 · פגישה");
  await expect(input).toHaveCSS("direction", "rtl");
  await input.fill("Design פגישה");
  await expect(input).toHaveCSS("direction", "ltr");
});
