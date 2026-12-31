import type { Page } from "@playwright/test";
import { api } from "./dbHelpers";
import { apiPage, editor, expect, modKey, pageRoute, test, uniq } from "./fixtures";

async function setup(page: Page, locked = false) {
  const target = await apiPage(page, { title: "Field notes" });
  const host = await api(page, "POST", "agent/pages", { title: uniq("Links"), blocks: [
    { type: "page", props: { pageId: target.id } },
    { type: "paragraph", content: "Next line" },
  ] });
  if (locked) await api(page, "PATCH", "pages/" + host.id, { locked: true });
  await page.goto("/p/" + host.id);
  const ed = await editor(page);
  const ref = ed.locator('.lit-reference[data-display="link"]');
  await expect(ref.locator(".lit-mention-title")).toHaveText(target.title);
  const gap = () => ref.click({ position: { x: 260, y: 12 } });
  return { ed, ref, host, target, gap };
}

test("clicking past a page link puts the caret after it on the same line", { tag: "@browsers" }, async ({ user: page }) => {
  const { ed, ref, host, target, gap } = await setup(page);
  const first = ed.locator('[data-node-type="blockContainer"]').first();
  const id = await first.getAttribute("data-id");
  await expect(ref.getByRole("button", { name: "Change display" })).toHaveCount(0);
  await gap();
  await expect(ed).toBeFocused();
  await page.keyboard.type(" appended");
  await expect(first).toHaveAttribute("data-id", id!);
  await expect(first.locator(".lit-mention")).toHaveAttribute("data-page-id", target.id);
  await expect(ed.locator(".bn-inline-content")).toHaveText(["Field notes appended", "Next line"]);
  await expect(page).toHaveURL(pageRoute(host.id));
  const mod = await modKey(page);
  await page.keyboard.press(mod + "+z");
  await expect(first).not.toContainText("appended");
  await expect(first).toContainText("Field notes");
  await page.keyboard.press(mod + "+Shift+z");
  await expect(first).toContainText("Field notes appended");
  await page.reload();
  await expect(first).toHaveAttribute("data-id", id!);
  await expect(first).toContainText("Field notes appended");
});
