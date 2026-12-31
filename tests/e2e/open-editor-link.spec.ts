import type { Locator, Page } from "@playwright/test";
import { editor, expect, modKey, pageRoute, test } from "./fixtures";
import { api } from "./dbHelpers";

// Every tested line starts with "A ". Move inside the label for ordinary links
// or select the atomic title for rich links, without clicking through.
async function focusLink(page: Page, line: Locator, rich: boolean) {
  await line.click({ position: { x: 2, y: 6 } });
  await page.keyboard.press("Home");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press(rich ? "Shift+ArrowRight" : "ArrowRight");
}

test("Mod+Enter opens external links but keeps checkbox and toggle actions away from the link", async ({ user: page }) => {
  const url = "https://example.org/reference";
  await page.context().route(url, route => route.fulfill({ body: "Reference" }));
  const host = await api(page, "POST", "agent/pages", { title: "Actions", blocks: [
    { type: "checkListItem", content: ["A ", { type: "link", href: url, content: "link" }, " with a task"] },
    { type: "toggleListItem", content: ["A ", { type: "linkMention", props: { url, title: "Reference" } }, " with a toggle"] },
  ] });
  await page.goto("/p/" + host.id);
  const ed = await editor(page);
  const key = (await modKey(page)) + "+Enter";
  const check = ed.getByRole("checkbox");
  const toggle = ed.locator(".bn-toggle-button");
  for (const i of [0, 1]) {
    const line = ed.locator(".bn-inline-content").nth(i);
    await focusLink(page, line, i === 1);
    const [tab] = await Promise.all([page.context().waitForEvent("page"), page.keyboard.press(key)]);
    await expect(tab).toHaveURL(url);
    await tab.close();
    await page.bringToFront();
    await expect(page).toHaveURL(pageRoute(host.id));
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    if (!i) await expect(check).not.toBeChecked();
    await line.click({ position: { x: 2, y: 6 } });
    await page.keyboard.press("End");
    await page.keyboard.press(key);
    if (!i) await expect(check).toBeChecked();
    else await expect(toggle).toHaveAttribute("aria-expanded", "true");
  }
});
