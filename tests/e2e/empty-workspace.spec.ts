import type { Page } from "@playwright/test";
import { test, expect, apiPage, uniq } from "./fixtures";

const empty = (page: Page) => page.locator(".lit-empty-workspace");

test("startup resumes only a visible last page and never overrides a deep link or the empty preference", async ({ user: page }) => {
  const first = await apiPage(page, { title: uniq("Resume") });
  const next = await apiPage(page, { title: uniq("Linked") });
  let startPage = "last";
  await page.route("**/api/bootstrap", async route => {
    const response = await route.fetch();
    const data = await response.json();
    await route.fulfill({ response, json: { ...data, settings: { ...data.settings, startPage } } });
  });
  await page.goto(`/p/${first.id}`);
  await expect(page.locator(".lit-title")).toHaveValue(first.title);
  await page.goto("/");
  await expect(page.locator(".lit-title")).toHaveValue(first.title);
  await page.goto(`/?peek=${next.id}`);
  await expect(page.locator(".lit-page-peek")).toBeVisible();
  await expect(empty(page)).toBeVisible();
  startPage = "empty";
  await page.goto(`/p/${next.id}`);
  await expect(page.locator(".lit-title")).toHaveValue(next.title);
  await page.goto("/");
  await expect(empty(page)).toBeVisible();
  startPage = "last";
  await page.evaluate(() => localStorage.setItem("lit:last", "absent"));
  await page.reload();
  await expect(empty(page)).toBeVisible();
});
