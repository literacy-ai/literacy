import type { Page } from "@playwright/test";
import { api } from "./dbHelpers";
import { apiPage, editor, expect, pageErrors, signIn, test, uniq } from "./fixtures";

async function setup(page: Page) {
  const target = await apiPage(page, { title: "Notes" });
  const ref = { type: "pageMention", props: { pageId: target.id } };
  const host = await api(page, "POST", "agent/pages", { title: uniq("References"), blocks: [
    { type: "paragraph", content: ["A ", ref, " B"] },
    { type: "paragraph", content: ["See ", ref] },
  ] });
  await page.goto("/p/" + host.id);
  const ed = await editor(page);
  const links = ed.locator("a");
  await expect(links).toHaveText(["Notes", "Notes"]);
  const line = ed.locator(".bn-inline-content").first();
  await line.click({ position: { x: 2, y: 6 } });
  return { host, target, line, links };
}

async function enterTitle(page: Page, direction: "ArrowRight" | "ArrowLeft") {
  // The first line has two characters on either side of the link.
  await page.keyboard.press(direction === "ArrowRight" ? "Home" : "End");
  for (let i = 0; i < 3; i++) await page.keyboard.press(direction);
  expect(await page.evaluate(() => getSelection()?.toString())).toBe("");
}

test("typing inside a live title customizes only that link and survives reload", { tag: "@browsers" }, async ({ user: page }) => {
  const { target, line, links } = await setup(page);
  await enterTitle(page, "ArrowRight");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.type("ic");
  await expect(line).toHaveText("A Notices B");
  await expect(links).toHaveText(["Notices", "Notes"]);
  await expect(links.first()).toHaveAttribute("href", "/p/" + target.id);
  expect((await api(page, "GET", "pages/" + target.id)).page.title).toBe("Notes");
  await page.reload();
  await expect(links).toHaveText(["Notices", "Notes"]);
  await api(page, "PATCH", "pages/" + target.id, { title: "Journal" });
  await expect(links).toHaveText(["Notices", "Journal"]);
});

test("RTL titles enter from the visual right and edit at a Hebrew character boundary", { tag: "@browsers" }, async ({ user: page }) => {
  const target = await apiPage(page, { title: "שלום" });
  const host = await api(page, "POST", "agent/pages", { title: uniq("RTL"), blocks: [
    { type: "paragraph", content: ["א ", { type: "pageMention", props: { pageId: target.id } }, " ב"] },
  ] });
  await page.goto("/p/" + host.id);
  const line = (await editor(page)).locator(".bn-inline-content").first();
  await expect(line).toHaveCSS("direction", "rtl");
  const rect = (await line.boundingBox())!;
  await line.click({ position: { x: rect.width - 1, y: 6 } });
  for (let i = 0; i < 3; i++) await page.keyboard.press("ArrowLeft");
  await page.keyboard.insertText("י");
  await expect(line.locator("a")).toHaveText("שילום");
  await expect(line.locator("a")).toHaveAttribute("href", "/p/" + target.id);
});

test("an English title in Hebrew prose can be crossed and re-entered from the other side", { tag: "@browsers" }, async ({ user: page }) => {
  const target = await apiPage(page, { title: "Plan" });
  const host = await api(page, "POST", "agent/pages", { title: uniq("Mixed"), blocks: [
    { type: "paragraph", content: ["א ", { type: "pageMention", props: { pageId: target.id } }, " ב"] },
  ] });
  await page.goto("/p/" + host.id);
  const line = (await editor(page)).locator(".bn-inline-content").first();
  await expect(line.locator("a")).toHaveText("Plan");
  const rect = (await line.boundingBox())!;
  await line.click({ position: { x: rect.width - 1, y: 6 } });
  for (let i = 0; i < 6; i++) await page.keyboard.press("ArrowLeft");
  await expect(line.locator("[data-link-caret]")).toHaveCount(0);
  await page.keyboard.press("ArrowRight");
  await page.keyboard.insertText("X");
  await expect(line.locator("a")).toHaveText("PXlan");
  await expect(line.locator("a")).toHaveAttribute("href", "/p/" + target.id);
});

test("a reader never sees a private title while the author moves through it", async ({ browser }) => {
  const owner = await signIn(browser, uniq("Writer"));
  const reader = await signIn(browser, uniq("Reader"));
  const target = await apiPage(owner, { title: uniq("Confidential"), isPrivate: true });
  const host = await api(owner, "POST", "agent/pages", { title: uniq("Public notes"), blocks: [
    { type: "paragraph", content: ["A ", { type: "pageMention", props: { pageId: target.id } }, " B"] },
  ] });
  await Promise.all([owner.goto("/p/" + host.id), reader.goto("/p/" + host.id)]);
  const line = (await editor(owner)).locator(".bn-inline-content").first();
  const mirror = (await editor(reader)).locator(".bn-inline-content").first();
  await expect(mirror.locator(".lit-mention-missing")).toBeVisible();
  await owner.bringToFront();
  await line.click({ position: { x: 1, y: 8 } });
  await enterTitle(owner, "ArrowRight");
  await owner.keyboard.press("ArrowRight");
  await expect(line.locator("a")).toHaveText(target.title);
  await expect(mirror).not.toContainText(target.title);
  await owner.keyboard.press("Escape");
  await owner.keyboard.press("End");
  await owner.keyboard.type("!");
  await expect(mirror).toContainText("B!");
  await expect(mirror.locator(".lit-mention-missing")).toBeVisible();
  await expect(mirror).not.toContainText(target.title);
  expect(pageErrors(owner)).toEqual([]);
  expect(pageErrors(reader)).toEqual([]);
});

test("live titles, custom page labels, web links and videos have identical arrow stops", { tag: "@browsers" }, async ({ user: page }) => {
  const target = await apiPage(page, { title: "Notes" });
  const links = [
    { type: "pageMention", props: { pageId: target.id } },
    { type: "link", href: "/p/" + target.id, content: "Notes" },
    { type: "link", href: "https://example.org", content: "Notes" },
    { type: "link", href: "https://youtu.be/aBc_123-XyZ",
      content: [{ type: "text", text: "Notes", styles: { linkIcon: "/youtube.svg" } }] },
  ];
  const host = await api(page, "POST", "agent/pages", { title: uniq("Arrow stops"),
    blocks: links.map(link => ({ type: "paragraph", content: ["A ", link, " B"] })),
  });
  await page.goto("/p/" + host.id);
  const lines = (await editor(page)).locator(".bn-inline-content");
  await expect(lines).toHaveCount(links.length);
  for (const line of await lines.all()) {
    await expect(line).toHaveText("A Notes B");
    await line.click({ position: { x: 1, y: 8 } });
    const offset = () => line.evaluate(el => {
      const sel = getSelection();
      if (!sel?.isCollapsed || !el.contains(sel.focusNode)) return null;
      const range = document.createRange();
      range.selectNodeContents(el);
      range.setEnd(sel.focusNode!, sel.focusOffset);
      return range.toString().length;
    });
    for (const [key, stops] of [["ArrowRight", [1, 2, 3, 4, 5, 6, 7, 8]], ["ArrowLeft", [7, 6, 5, 4, 3, 2]]] as const) {
      for (const pos of stops) {
        await page.keyboard.press(key);
        expect(await offset()).toBe(pos);
      }
    }
  }
});
