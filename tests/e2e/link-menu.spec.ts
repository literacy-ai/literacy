import type { Page } from "@playwright/test";
import { api } from "./dbHelpers";
import { apiPage, editor, expect, grantClipboard, modKey, signIn, test, uniq } from "./fixtures";

async function sample(page: Page, locked = false) {
  const target = await apiPage(page, { title: uniq("Field notes") });
  const mention = { type: "pageMention", props: { pageId: target.id } };
  const url = "https://example.org/article?lang=en#part";
  const host = await api(page, "POST", "agent/pages", { title: uniq("Links"), blocks: [
    { type: "paragraph", content: [mention] },
    { type: "paragraph", content: ["Read ", mention, " later"] },
    { type: "page", props: { pageId: target.id } },
    { type: "paragraph", content: [{ type: "link", href: "/p/" + target.id, content: "Custom title" }] },
    { type: "paragraph", content: [{ type: "link", href: url, content: "Article" }] },
    { type: "paragraph", content: [{ type: "link", href: "https://youtu.be/aBc_123-XyZ", content: "Video" }] },
  ] });
  if (locked) await api(page, "PATCH", "pages/" + host.id, { locked: true });
  await page.goto("/p/" + host.id);
  const ed = await editor(page);
  const menu = page.locator(".lit-link-menu");
  const links = ed.locator("a[href]");
  await expect(links).toHaveCount(6);
  return { target, menu, links, url, host };
}

test("a guest cannot edit links or see the details of a private destination", async ({ user: owner, browser }) => {
  const secret = await apiPage(owner, { title: uniq("Private destination"), isPrivate: true });
  const host = await api(owner, "POST", "agent/pages", { title: uniq("Shared links"), isPrivate: true, blocks: [
    { type: "paragraph", content: [{ type: "pageMention", props: { pageId: secret.id } }] },
  ] });
  const email = `link-reader-${Date.now()}@example.com`;
  const invite = await owner.request.post(`/api/pages/${host.id}/sharing/invite`, { data: { people: [{ email }], level: "view" } });
  expect(invite.ok()).toBeTruthy();
  const page = await signIn(browser, email);
  try {
    await page.goto("/p/" + host.id);
    const ed = await editor(page);
    const link = ed.locator(".lit-mention-missing");
    await expect(link).toBeVisible();
    await link.click({ button: "right" });
    await expect(page.locator(".lit-link-menu .lit-menu-label")).toHaveText(["Open in new tab", "Copy link"]);
    await expect(page.locator("body")).not.toContainText(secret.title);
  } finally {
    await page.context().close();
  }
});

test("pasting a copied live link keeps the title live", { tag: "@browsers" }, async ({ user: page }) => {
  await grantClipboard(page);
  const { links, target } = await sample(page);
  const ed = await editor(page);
  const mod = await modKey(page);
  await ed.locator(".bn-block-content").first().click({ position: { x: 310, y: 10 } });
  await page.keyboard.press("Shift+ArrowLeft");
  await page.keyboard.press(mod + "+c");
  await ed.locator(".bn-block-content").nth(4).click({ position: { x: 310, y: 10 } });
  await page.keyboard.press(mod + "+v");
  await expect(links).toHaveCount(7);
  await api(page, "PATCH", "pages/" + target.id, { title: "New field notes" });
  await expect(ed.locator(".bn-block-content").nth(4).locator(".lit-mention")).toHaveText("New field notes");
});
