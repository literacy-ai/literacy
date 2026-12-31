import { expect, modKey, test } from "./fixtures";
import { makeDb, openDb } from "./dbHelpers";

for (const layout of ["table", "board"] as const) {
  test(`${layout}: select all without focusing a row, drag from the margin and clear with Escape`, { tag: "@browsers" }, async ({ user: page }) => {
    const db = await makeDb(page);
    await openDb(page, db, layout);
    const view = page.locator(`.lit-db-body-${layout}`);
    const rows = view.locator("[data-row]");
    const selected = view.locator("[data-row]:is(.lit-row-selected, .lit-card-selected)");
    await expect(rows).toHaveCount(3);
    const mod = await modKey(page);
    await page.keyboard.press(`${mod}+a`);
    await expect(selected).toHaveCount(3);
    await page.keyboard.press("Escape");
    await expect(selected).toHaveCount(0);

    // Start outside the content, so this cannot be mistaken for a row reorder.
    const first = rows.first();
    // Firefox centers an oversized row horizontally, placing its left edge offscreen.
    await (layout === "table" ? first.locator("[data-cell]").first() : first).scrollIntoViewIfNeeded();
    const { left, x, y, id } = await first.evaluate(el => {
      const box = el.getBoundingClientRect();
      const left = el.closest(".lit-scroller")!.getBoundingClientRect().left;
      return { left, x: box.left + 40, y: box.top + box.height / 2, id: el.getAttribute("data-row")! };
    });
    await page.mouse.move(left + 10, y - 6);
    await page.mouse.down();
    await page.mouse.move(x, y + 6, { steps: 8 });
    const box = page.locator(".lit-block-marquee");
    await expect(box).toBeVisible();
    await expect(selected).toHaveAttribute("data-row", id);
    const overlay = layout === "table" ? selected.locator("[data-cell]").first() : selected;
    await expect.poll(() => overlay.evaluate(el => getComputedStyle(el, "::after").opacity)).toBe("1");
    if (layout === "table") {
      const second = (await rows.nth(1).boundingBox())!;
      await page.mouse.move(x, second.y + second.height / 2, { steps: 4 });
      await expect(selected).toHaveCount(2);
      await page.mouse.move(x, y + 6, { steps: 4 });
      await expect(selected).toHaveAttribute("data-row", id);
    }
    await page.mouse.up();
    await expect(box).toHaveCount(0);
    await expect(selected).toHaveAttribute("data-row", id);
    await page.keyboard.press("Escape");
    await expect(selected).toHaveCount(0);
  });
}
