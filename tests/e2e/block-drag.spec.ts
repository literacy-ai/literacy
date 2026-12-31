import type { Locator, Page } from "@playwright/test";
import { test, expect, newPage, editor, uniq } from "./fixtures";

async function dragBefore(page: Page, block: Locator, before: Locator) {
  await block.hover();
  await page.locator(".lit-drag-handle").hover();
  const target = (await before.boundingBox())!;
  await page.mouse.down();
  await page.mouse.move(target.x + 20, target.y + 2, { steps: 20 });
  await page.mouse.up();
}

for (const multi of [false, true]) {
  test(`drag ${multi ? "selected blocks" : "a block"} with the handle and save the new order`, { tag: "@browsers" }, async ({ user: page }) => {
    await newPage(page, { title: uniq("Drag") });
    const ed = await editor(page);
    await ed.click();
    for (const line of ["one", "two", "three", "four"]) {
      await page.keyboard.type(line);
      await page.keyboard.press("Enter");
    }
    const blocks = ed.locator(".bn-block-content");
    const ids = () => ed.locator('[data-node-type="blockContainer"]').evaluateAll(nodes => nodes.map(n => n.getAttribute("data-id")));
    const original = await ids();
    if (multi) {
      await blocks.first().click();
      await page.keyboard.press("Escape");
      await page.keyboard.press("Shift+ArrowDown");
      await expect(ed.locator(".lit-block-selected")).toHaveCount(2);
    }
    if (multi) await dragBefore(page, blocks.first(), blocks.nth(3));
    else {
      // A fast drag can cross several blocks in one event.
      await blocks.first().hover();
      await page.locator(".lit-drag-handle").dragTo(blocks.nth(3), { targetPosition: { x: 20, y: 2 } });
    }
    const positions = multi ? [2, 0, 1, 3, 4] : [1, 2, 0, 3, 4];
    const order = positions.map(i => ["one", "two", "three", "four", ""][i]);
    await expect(blocks).toHaveText(order);
    expect(await ids()).toEqual(positions.map(i => original[i]));
    await page.reload();
    await expect((await editor(page)).locator(".bn-block-content")).toHaveText(order);
  });
}
