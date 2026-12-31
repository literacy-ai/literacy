import { test, expect, apiPage, treeItem, uniq } from "./fixtures";

for (const fallback of [false, true]) {
  test(`tab bar follows pages, previews and history branches${fallback ? " without Navigation API" : ""}`, async ({ user: page }) => {
    if (fallback) await page.addInitScript(() => Object.defineProperty(window, "navigation", { value: undefined }));
    const first = await apiPage(page, { title: uniq("First") });
    const next = await apiPage(page, { title: uniq("Next") });
    await page.evaluate(() => localStorage.setItem("lit:page-tabs", "on"));
    await page.reload();
    await expect(page.locator(".lit-tabs-bar")).toBeVisible();
    const arrows = page.locator(".lit-tab-history");
    const back = arrows.getByRole("button", { name: "Back" });
    const forward = arrows.getByRole("button", { name: "Forward" });
    await expect(back).toBeDisabled();
    await expect(forward).toBeDisabled();
    await treeItem(page, first.title).click();
    await treeItem(page, next.title).click();
    await back.click();
    await expect(page.locator(".lit-title")).toHaveValue(first.title);
    await forward.click();
    await expect(page.locator(".lit-title")).toHaveValue(next.title);
    await expect(forward).toBeDisabled();
    await back.click();
    await expect(page.locator(".lit-title")).toHaveValue(first.title);
    await page.getByRole("button", { name: "New tab", exact: true }).click();
    const picker = page.getByRole("combobox", { name: "Open page in new tab" });
    await picker.fill(next.title);
    await picker.press("Enter");
    await expect(page.locator(".lit-title")).toHaveValue(next.title);
    await expect(back).toBeEnabled();
    await expect(forward).toBeEnabled();
    await page.getByRole("tab", { name: first.title, exact: true }).click();
    await treeItem(page, next.title).click({ modifiers: ["Alt"] });
    await expect(page.locator(".lit-page-peek")).toBeVisible();
    await expect(forward).toBeDisabled();
    await back.click();
    await expect(page.locator(".lit-page-peek")).toHaveCount(0);
    await expect(page.locator(".lit-title")).toHaveValue(first.title);
    await forward.click();
    await expect(page.locator(".lit-page-peek")).toBeVisible();
  });
}
