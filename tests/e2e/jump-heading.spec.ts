import type { Locator, Page } from "@playwright/test";
import { apiPage, pageRoute, editor, expect, modKey, signIn, test, uniq } from "./fixtures";

const heading = (content: string, level = 1) => ({ type: "heading", props: { level }, content });
const space = () => Array.from({ length: 35 }, (_, i) => ({ type: "paragraph", content: `Line ${i + 1}` }));
const picker = (p: Page) => p.getByRole("dialog", { name: "Jump to heading" });
const selected = (p: Page) => picker(p).getByRole("option", { selected: true });
const jump = async (p: Page) => p.keyboard.press((await modKey(p)) === "Meta" ? "Meta+KeyJ" : "Control+Alt+KeyJ");
const expectFlash = (destination: Locator) => expect.poll(() =>
  destination.evaluate(el => el.getAnimations().some(a => a.id === "lit-heading-flash"))).toBe(true);

async function create(page: Page, blocks: unknown[]) {
  const res = await page.request.post("/api/agent/pages", { data: { title: uniq("Guide"), blocks } });
  expect(res.ok(), await res.text()).toBeTruthy();
  return (await res.json()).id as string;
}

test.describe("Jump to heading", () => {
  test("link headings use live labels and respect page access in all three outlines", async ({ user: page, browser }) => {
    const target = await apiPage(page, { title: uniq("Milestones"), icon: "🚀", isPrivate: true });
    const reference = { type: "pageMention", props: { pageId: target.id } };
    const article = { type: "linkMention", props: { title: "Article", url: "https://example.org/news" } };
    const id = await create(page, [
      { type: "toc" },
      { type: "heading", props: { level: 2 }, content: [reference] },
      { type: "heading", props: { level: 3 }, content: ["See ", article, " and ", reference] },
    ]);
    const check = async (p: Page, title: string) => {
      const labels = [title, `See Article and ${title}`];
      await expect(p.locator(".lit-toc-item")).toHaveText(labels);
      await expect(p.locator(".lit-outline-item")).toHaveText(labels);
      await expect(picker(p).locator(".lit-qs-title")).toHaveText(labels);
    };
    await page.goto(`/p/${id}`);
    await editor(page);
    await jump(page);
    await check(page, target.title);
    expect((await page.request.patch(`/api/pages/${target.id}`, { data: { title: "תקציר" } })).ok()).toBeTruthy();
    await check(page, "תקציר");
    const reader = await signIn(browser, uniq("Reader"));
    try {
      await reader.goto(`/p/${id}`);
      await editor(reader);
      await jump(reader);
      await check(reader, "Deleted page");
    } finally {
      await reader.context().close();
    }
  });

  test("filters in document order and jumps to the right duplicate without editing", async ({ user: page }) => {
    const id = await create(page, [heading("Planning"), heading("Open questions", 2), ...space(),
      heading("Delivery"), heading("Open questions", 3), heading("תקציר", 2), ...space()]);
    await page.goto(`/p/${id}`);
    const ed = await editor(page);
    const before = await ed.innerText();
    const destinations = ed.locator('[data-content-type="heading"]');
    await destinations.first().click();
    await jump(page);
    const input = picker(page).getByRole("combobox");
    await expect(input).toBeFocused();
    await expect(picker(page).locator(".lit-qs-title")).toHaveText(["Planning", "Open questions", "Delivery", "Open questions", "תקציר"]);
    await expect(selected(page)).toContainText("Planning");
    const glyphs = picker(page).locator(".lit-glyph");
    expect((await glyphs.nth(3).boundingBox())!.x).toBeGreaterThan((await glyphs.nth(1).boundingBox())!.x);
    await input.fill("missing");
    await expect(picker(page).getByRole("status")).toHaveText("No matching headings");
    await input.press("Enter");
    await input.fill("QUESTION op");
    await expect(picker(page).getByRole("option")).toHaveCount(2);
    await expect(picker(page).locator(".lit-qs-path")).toHaveText(["Planning", "Delivery"]);
    await input.press("ArrowDown");
    await expect(selected(page).locator(".lit-glyph")).toHaveAttribute("data-glyph", "H3");
    await input.press("ArrowUp");
    await expect(selected(page).locator(".lit-glyph")).toHaveAttribute("data-glyph", "H2");
    await input.press("ArrowDown");
    await input.press("Enter");
    await expect(picker(page)).toHaveCount(0);
    await expect(ed).toBeFocused();
    await expect(destinations.nth(3)).toBeInViewport();
    await expectFlash(destinations.nth(3));
    await expect.poll(() => destinations.nth(3).evaluate(h => h.contains(getSelection()?.anchorNode ?? null))).toBe(true);
    expect(await ed.innerText()).toBe(before);
    await expect(page).toHaveURL(pageRoute(id));
    await jump(page);
    await expect(selected(page).locator(".lit-glyph")).toHaveAttribute("data-glyph", "H3");
    await input.fill("תקציר");
    await selected(page).click();
    await expectFlash(destinations.nth(4));
  });

});
