import { expect, test } from "./fixtures";
import { cell, editTitle, makeDb, openDb, rowsOf } from "./dbHelpers";

test("database text follows the first strong character without reversing the table", { tag: "@browsers" }, async ({ user: page }) => {
  const db = await makeDb(page, { rows: 1 });
  await openDb(page, db);
  const editor = page.locator(".lit-db-textarea");
  const title = "12. תכנון Project A!";
  const notes = "פגישה 20:00 (UTC)";

  await editTitle(page, "Alpha task");
  await expect(editor).toHaveCSS("direction", "ltr");
  await editor.fill(title);
  await expect(editor).toHaveCSS("direction", "rtl");
  await editor.press("Enter");
  await expect(cell(page, title, "title").locator(".lit-db-title-text")).toHaveCSS("direction", "rtl");
  await expect(cell(page, title, "title")).toHaveCSS("direction", "ltr");

  await cell(page, title, "notes").click();
  await editor.fill(notes);
  await expect(editor).toHaveCSS("direction", "rtl");
  await editor.fill("Meeting " + notes);
  await expect(editor).toHaveCSS("direction", "ltr");
  await editor.fill(notes);
  await editor.press("Enter");
  await expect.poll(async () => (await rowsOf(page, db.id)).rows[0]?.props.notes).toBe(notes);
  await page.reload();
  await expect(cell(page, title, "notes").locator(".lit-db-text")).toHaveCSS("direction", "rtl");

  for (const prop of ["estimate", "link"]) {
    await cell(page, title, prop).click();
    await expect(editor).toHaveCSS("direction", "ltr");
    await editor.press("Enter");
  }
});
