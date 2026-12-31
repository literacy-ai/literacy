import { test, expect, editor, modKey, apiPage, pageErrors, uniq } from "./fixtures";
import { api } from "./dbHelpers";

const turn = (digit: number) => (process.platform === "darwin" ? "Meta+Alt+" : "Control+Shift+") + "Digit" + digit;

test("a standalone page link becomes a heading or list without replacing its target", async ({ user: page }) => {
  const target = await apiPage(page, { title: uniq("Reading") });
  const host = await api(page, "POST", "agent/pages", { title: "References", blocks: [
    { type: "page", props: { pageId: target.id } },
    { type: "paragraph", content: "End" },
  ] });
  await page.goto("/p/" + host.id);
  const ed = await editor(page);
  const mod = await modKey(page);
  const ref = ed.locator(".lit-reference .lit-mention");
  const block = ed.locator('[data-node-type="blockContainer"]').first();
  const id = await block.getAttribute("data-id");
  await ref.hover();
  await page.locator(".lit-drag-handle").first().click();
  await page.locator(".lit-block-menu [data-id=turn]").hover();
  await page.locator("[data-id=turn-h2]").click();
  await expect(block.locator("h2 .lit-mention")).toContainText(target.title);
  await expect(block).toHaveAttribute("data-id", id!);
  await page.keyboard.press(mod + "+z");
  await expect(ref).toContainText(target.title);
  await page.keyboard.press(mod + "+Shift+z");
  await expect(block.locator("h2 .lit-mention")).toContainText(target.title);
  await page.keyboard.press(mod + "+z");
  await ref.click({ button: "right" });
  await page.locator(".lit-link-menu").getByText("Format link").click();
  await page.locator(".lit-tb-type").click();
  await page.locator(".lit-tb-popup [data-id=h3]").click();
  await expect(block.locator("h3 .lit-mention")).toContainText(target.title);
  await page.keyboard.press("Escape");
  await page.keyboard.press(turn(5));
  await expect(block.locator('[data-content-type=bulletListItem] .lit-mention')).toContainText(target.title);
  await page.keyboard.press(turn(6));
  await expect(block.locator('[data-content-type=numberedListItem] .lit-mention')).toContainText(target.title);
  await api(page, "PATCH", "pages/" + target.id, { title: "Updated title" });
  await expect(block.locator(".lit-mention")).toContainText("Updated title");
  expect((await api(page, "GET", "pages/" + target.id)).page.parentId).toBeNull();
  expect(pageErrors(page)).toEqual([]);
});

test("a page mention takes keyboard and toolbar styles through live sync, conversion and reload", async ({ user: page }) => {
  const target = await apiPage(page, { title: uniq("Target") });
  const host = await api(page, "POST", "agent/pages", { title: "Links", blocks: [
    { type: "paragraph", content: ["A ", { type: "pageMention", props: { pageId: target.id } }, " after"] },
  ] });
  const other = await page.context().newPage();
  await Promise.all([page.goto("/p/" + host.id), other.goto("/p/" + host.id)]);
  const ed = await editor(page);
  const mirror = await editor(other);
  await page.bringToFront();
  const mod = await modKey(page);
  const line = ed.locator(".bn-inline-content").first();
  await line.click({ position: { x: 2, y: 6 } });
  await page.keyboard.press("Home");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Shift+ArrowRight");
  const bar = page.locator(".bn-formatting-toolbar");
  await expect(bar.locator(".lit-tb-type")).toBeVisible();
  await page.keyboard.press(mod + "+b");
  await expect(line.locator("strong a")).toBeVisible();
  await expect(mirror.locator("strong a")).toBeVisible();
  await page.keyboard.press(mod + "+z");
  await expect(mirror.locator("strong a")).toHaveCount(0);
  await page.keyboard.press(mod + "+Shift+z");
  await expect(mirror.locator("strong a")).toBeVisible();
  await line.click({ position: { x: 2, y: 6 } });
  await page.keyboard.press("Home");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Shift+ArrowRight");
  await bar.locator('[aria-label="Italic"]').click();
  await page.keyboard.press(mod + "+u");
  await bar.locator(".lit-tb-color").click();
  await page.locator(".lit-tb-popup [data-id=text-red]").click();
  await bar.locator(".lit-tb-color").click();
  await page.locator(".lit-tb-popup [data-id=background-yellow]").click();
  await page.keyboard.press(turn(2));
  const styled = "h2:has(strong a):has(em a):has(u a):has([data-value=red] a):has([data-value=yellow] a)";
  await expect(ed.locator(styled)).toBeVisible();
  await expect(mirror.locator(styled)).toBeVisible();
  const label = line.locator(".lit-mention-title");
  await expect(label).toHaveCSS("font-style", "italic");
  await expect(label).toHaveCSS("text-decoration-line", "underline");
  expect(await label.evaluate(el => Number(getComputedStyle(el).fontWeight))).toBeGreaterThanOrEqual(600);
  expect(await label.evaluate(el => getComputedStyle(el).fontSize === getComputedStyle(el.closest("h2")!).fontSize)).toBe(true);
  await other.close();
  await page.reload();
  await expect(ed.locator(styled)).toBeVisible();
  await expect(ed.locator("h2 a")).toHaveAttribute("href", "/p/" + target.id);
  expect(pageErrors(page)).toEqual([]);
});
