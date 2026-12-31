import { test, expect, signIn, sidebarSection, treeItem, newPage, uniq, editor, pageErrors } from "./fixtures";

test("the first visit opens Welcome, later ones the last page @smoke", async ({ browser }) => {
  const page = await signIn(browser, uniq("First visit"), undefined, { firstVisit: true });
  try {
    await expect(page.locator(".lit-page .lit-title")).toHaveValue("Welcome to Literacy");
    const ed = await editor(page);
    await expect(ed).toContainText("These are sample pages.");
    await expect(sidebarSection(page, "Recents").locator(".lit-tree-item")).toHaveText([/Welcome to Literacy/]);
    // Starter pages are ordinary pages.
    await expect(page.getByText("Sample", { exact: true })).toHaveCount(0);
    await expect(treeItem(page, "Trip to Japan", "Workspace")).toBeVisible();
    await expect(treeItem(page, "Keyboard shortcuts")).toHaveCount(0);

    const mine = await newPage(page, { title: uniq("Mine"), isPrivate: true });
    await page.goto("/");
    await expect(page).toHaveURL(new RegExp(mine.id));

    // Going back to the empty workspace on purpose stays that way.
    await page.evaluate(() => localStorage.removeItem("lit:last"));
    await page.goto("/");
    await expect(page.locator(".lit-empty-workspace")).toBeVisible();
    expect(pageErrors(page)).toEqual([]);
  } finally {
    await page.context().close();
  }
});
