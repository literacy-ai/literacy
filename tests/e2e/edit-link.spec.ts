import { test, expect, editor, apiPage, modKey, pageErrors } from "./fixtures";
import { api } from "./dbHelpers";

test("Edit link changes the reference, never the page it points to", async ({ user: page }) => {
  const first = await apiPage(page, { title: "Field notes" });
  const second = await apiPage(page, { title: "Expenses" });
  const host = await api(page, "POST", "agent/pages", { title: "Refs", blocks: [
    { type: "page", props: { pageId: first.id } },
    { type: "heading", props: { level: 2 }, content: [{ type: "pageMention", props: { pageId: first.id } }] },
  ] });
  await page.goto("/p/" + host.id);
  const ed = await editor(page);
  const edit = page.getByText("Edit link", { exact: true });
  const form = page.getByRole("form", { name: "Edit link" });
  await ed.locator(".lit-mention").first().click({ button: "right" });
  await edit.click();
  await form.getByLabel("URL").fill("/p/" + second.id);
  await form.getByText("Save").click();
  await expect(ed.locator(".lit-mention").first()).toContainText("Expenses");
  await ed.locator("h2 a").click({ button: "right" });
  await edit.click();
  await form.getByLabel("Label").fill("My label");
  await form.getByLabel("Label").press("Enter");
  await expect(ed.locator("h2 a")).toHaveText("My label");
  await expect(ed.locator("h2 a")).toHaveAttribute("href", "/p/" + first.id);
  await page.keyboard.press(await modKey(page) + "+z");
  await expect(ed.locator("h2 .lit-mention")).toContainText("Field notes");
  await page.keyboard.press(await modKey(page) + "+Shift+z");
  await page.reload();
  await expect(ed.locator("h2 a")).toHaveText("My label");
  expect((await api(page, "GET", "pages/" + first.id)).page.title).toBe("Field notes");
  await ed.locator("h2 a").click({ button: "right" });
  await edit.click();
  await form.getByLabel("Label").fill("");
  await form.getByText("Save").click();
  await api(page, "PATCH", "pages/" + first.id, { title: "Field guide" });
  await expect(ed.locator("h2 .lit-mention")).toContainText("Field guide");
  expect(pageErrors(page)).toEqual([]);
});

test("edit text and video links, reject unsafe URLs and preserve formatting", async ({ user: page }) => {
  const url = "https://example.org/a";
  const host = await api(page, "POST", "agent/pages", { title: "External", blocks: [
    { type: "paragraph", content: ["Read ", { type: "link", href: url, content: [{ type: "text", text: "Manual", styles: { bold: true } }] }, " here"] },
    { type: "paragraph", content: [{ type: "linkMention", props: { title: "Video", url, icon: "/youtube.svg" } }] },
  ] });
  await page.goto("/p/" + host.id);
  const ed = await editor(page);
  const form = page.getByRole("form", { name: "Edit link" });
  for (const [i, title] of ["Manual", "Video"].entries()) {
    const link = ed.locator("a").nth(i);
    await link.click({ button: "right" });
    await page.locator(".lit-context-menu").getByText("Edit link", { exact: true }).click();
    await expect(form.getByLabel("Label")).toHaveValue(title);
    await form.getByLabel("Label").fill(title + " two");
    await form.getByLabel("URL").fill("javascript:alert(1)");
    await form.getByText("Save").click();
    await expect(form.getByRole("alert")).toBeVisible();
    await form.getByLabel("URL").fill(url + "?q=" + i);
    await form.getByText("Save").click();
    await expect(link).toHaveText(title + " two");
    await expect(link).toHaveAttribute("href", url + "?q=" + i);
  }
  await expect(ed.locator("strong")).toHaveText("Manual two");
  await expect(ed.locator(".bn-inline-content").first()).toHaveText("Read Manual two here");
  await expect(ed.locator(".lit-link-mention-icon")).toHaveCount(0);
  expect(pageErrors(page)).toEqual([]);
});
