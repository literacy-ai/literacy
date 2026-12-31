import { currentPageId, pageHref } from "../../shared/pageUrl";
import { apiPage, expect, newPage, test } from "./fixtures";

test("title segments are bounded, Unicode-safe and optional", () => {
  expect(pageHref("abc", "📚 / ? .. #")).toBe("/p/abc");
  expect(pageHref("abc", "A".repeat(200))).toBe("/p/abc/" + "a".repeat(80));
  expect(decodeURIComponent(pageHref("abc", "שלום, World!"))).toBe("/p/abc/שלום-world");
  expect(currentPageId("/p/abc/any-name/")).toBe("abc");
  expect(currentPageId("/p/abc/extra/path")).toBeNull();
});

test("old links follow renames without losing the query, block or Back history", async ({ user: page }) => {
  const first = await newPage(page, { title: "First" });
  await expect(page).toHaveURL(`/p/${first.id}/first`);
  const item = await apiPage(page, { title: "Weekly / Planning? 📝" });
  const path = `/p/${item.id}`;
  const suffix = "?v=list#block-1";
  const old = path + "/weekly-planning" + suffix;
  await page.goto(path + "/outdated" + suffix);
  await expect(page).toHaveURL(old);
  const before = await page.evaluate(() => history.length);
  const title = page.locator(".lit-title");
  const saved = page.waitForResponse(r => r.request().method() === "PATCH" && r.url().endsWith(`/api/pages/${item.id}`));
  await title.fill("תכנון שבועי");
  await title.blur();
  expect((await saved).ok()).toBeTruthy();
  const current = path + "/" + encodeURIComponent("תכנון-שבועי") + suffix;
  await expect(page).toHaveURL(current);
  expect(await page.evaluate(() => history.length)).toBe(before);
  await page.goBack();
  await expect(page).toHaveURL(`/p/${first.id}/first`);
  await page.goForward();
  await expect(page).toHaveURL(current);
  await page.goto(old);
  await expect(title).toHaveValue("תכנון שבועי");
  await expect(page).toHaveURL(current);
});
