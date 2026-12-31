import { test, expect, signIn, pageErrors, uniq, apiPage, newPage, editor, treeItem, openPageMenu } from "./fixtures";
import type { Page } from "@playwright/test";

async function openTemplates(page: Page) {
  await page.locator(".lit-sidebar .lit-side-btn", { hasText: "Templates" }).click();
  const panel = page.locator(".lit-templates");
  await expect(panel).toBeVisible();
  return panel;
}
const templateRow = (page: Page, title: string) => page.locator(".lit-template-item", { hasText: title });

test.describe("templates", () => {
  test("turn a page into a template, then start a new page from it @smoke", async ({ user: page }) => {
    const tpl = await newPage(page, { title: uniq("Weekly review") });
    const ed = await editor(page);
    await ed.click();
    await page.keyboard.type("What went well?");
    await page.waitForTimeout(1500);
    let menu = await openPageMenu(page);
    await menu.getByRole("button", { name: "More", exact: true }).click();
    await page.locator(".lit-page-submenu .lit-menu-item", { hasText: "Save as template" }).click();
    await expect(page.locator(".lit-toast", { hasText: "Saved as a template" })).toBeVisible();
    await expect(page.locator(".lit-template-banner")).toBeVisible();
    await expect(treeItem(page, tpl.title, "Workspace")).toBeHidden(); // templates live under Templates, not in the tree

    const panel = await openTemplates(page);
    await expect(templateRow(page, tpl.title)).toBeVisible();
    await templateRow(page, tpl.title).locator(".lit-menu-item").click();
    await expect(panel).toBeHidden();
    await expect(page).not.toHaveURL(new RegExp(tpl.id));
    await expect(page.locator(".lit-title")).toHaveValue(tpl.title);
    await expect(await editor(page)).toContainText("What went well?");
    await expect(page.locator(".lit-template-banner")).toHaveCount(0);
    await expect(treeItem(page, tpl.title, "Workspace")).toBeVisible();

    // "Edit" opens the template itself; "Remove from templates" puts it back in the tree.
    await openTemplates(page);
    await templateRow(page, tpl.title).locator(".lit-text-btn", { hasText: "Edit" }).click();
    await expect(page).toHaveURL(new RegExp(tpl.id));
    menu = await openPageMenu(page);
    await menu.getByRole("button", { name: "More", exact: true }).click();
    await page.locator(".lit-page-submenu .lit-menu-item", { hasText: "Remove from templates" }).click();
    await expect(page.locator(".lit-template-banner")).toHaveCount(0);
    await openTemplates(page);
    await expect(templateRow(page, tpl.title)).toHaveCount(0);
  });

  test("new template starts empty with an icon and copies its sub-pages into new pages", async ({ user: page }) => {
    await openTemplates(page);
    await page.locator(".lit-templates .lit-menu-item", { hasText: "New template" }).click();
    await expect(page.locator(".lit-template-banner")).toBeVisible();
    await expect(page.locator(".lit-page-icon")).toContainText("📋");
    const title = uniq("Project kit");
    await expect(page.locator(".lit-title")).toBeFocused();
    await page.keyboard.type(title);
    await page.locator(".lit-title").blur();
    const tplId = page.url().split("/p/")[1].split(/[/?#]/)[0];
    await apiPage(page, { title: "Kit checklist", parentId: tplId });

    await openTemplates(page);
    await templateRow(page, title).locator(".lit-menu-item").click();
    await expect.poll(() => page.url()).not.toContain(tplId);
    await expect(page.locator(".lit-title")).toHaveValue(title);
    await expect(page.locator(".lit-template-banner")).toHaveCount(0);
    const row = treeItem(page, title, "Workspace");
    await row.hover();
    await row.locator(".lit-tree-toggle").click();
    await expect(treeItem(page, "Kit checklist", "Workspace")).toBeVisible();
  });

  test("database templates are listed with their database and add a row there", async ({ user: page }) => {
    const db = await apiPage(page, { title: uniq("Ideas"), kind: "database" });
    const title = uniq("New idea");
    const tpl = await apiPage(page, { title, parentId: db.id, isTemplate: true, icon: "💡" });
    const body = await page.request.post(`/api/agent/pages/${tpl.id}/blocks`, { data: { markdown: "What problem does it solve?" } });
    expect(body.ok()).toBeTruthy();
    await page.goto("/");
    await openTemplates(page);
    await expect(templateRow(page, title).locator(".lit-template-db")).toHaveText(db.title);
    await templateRow(page, title).locator(".lit-menu-item").click();
    // A new row of the database, from the template, opened.
    await expect(page.locator(".lit-title")).toHaveValue(title);
    const id = page.url().split("/p/")[1].split(/[/?#]/)[0];
    expect(id).not.toBe(tpl.id);
    await expect(await editor(page)).toContainText("What problem does it solve?");
    const rows = (await (await page.request.get(`/api/databases/${db.id}`)).json()).rows as { id: string }[];
    expect(rows.map((r) => r.id)).toContain(id);
  });

  test("templates made from private pages are only offered to their owner", async ({ browser }) => {
    const a = await signIn(browser, "Alice Templates");
    const b = await signIn(browser, "Bob Templates");
    const mine = await apiPage(a, { title: uniq("Alice secret template"), isPrivate: true, isTemplate: true });
    const ours = await apiPage(a, { title: uniq("Team template"), isTemplate: true });
    await openTemplates(a);
    await expect(templateRow(a, mine.title)).toBeVisible();
    await openTemplates(b);
    await expect(templateRow(b, ours.title)).toBeVisible();
    await expect(templateRow(b, mine.title)).toHaveCount(0);
    for (const p of [a, b]) {
      expect(pageErrors(p)).toEqual([]);
      await p.context().close();
    }
  });
});
