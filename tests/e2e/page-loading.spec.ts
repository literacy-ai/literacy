import type { Page } from "@playwright/test";
import { apiPage, docText, editor, expect, test, treeItem, uniq } from "./fixtures";

// Hold one document's replies on the real, shared socket. The other page stays connected.
async function slowPage(page: Page) {
  const empty = await apiPage(page, { title: uniq("Blank page") });
  const title = uniq("Reading list");
  const response = await page.request.post("/api/agent/pages", {
    data: { title, blocks: [{ type: "paragraph", content: "Weekend reading" }] },
    failOnStatusCode: true,
  });
  const { id } = await response.json();
  let sockets = 0, blocked = true;
  const held: (() => void)[] = [];
  await page.routeWebSocket(/\/collab$/, ws => {
    sockets++;
    const server = ws.connectToServer();
    server.onMessage(message => {
      if (blocked && message.includes(id)) held.push(() => ws.send(message));
      else ws.send(message);
    });
  });
  await page.clock.install();
  await page.goto(`/p/${empty.id}`);
  expect(await docText(await editor(page))).toBe("");
  const loading = page.locator(".lit-loading-body");
  await expect(loading).toHaveCount(0);
  return {
    empty, title, loading, sockets: () => sockets,
    async resume(discard = false) {
      await expect.poll(() => held.length).toBeGreaterThan(0);
      blocked = false;
      if (!discard) for (const send of held) send();
    },
  };
}

test("a stalled sync retries just that page and leaves the warm blank page usable", async ({ user: page }) => {
  const slow = await slowPage(page);
  await treeItem(page, slow.title).click();
  await expect(slow.loading).toBeVisible();
  await page.clock.fastForward(11_000);
  const retry = page.getByRole("button", { name: "Retry", exact: true });
  await expect(retry).toBeVisible();
  await expect(slow.loading).toHaveCount(0);
  await expect(page.locator(".lit-title")).toHaveValue(slow.title);
  // Discard all original replies. The server must receive a new request for this document.
  await slow.resume(true);
  await retry.click();
  await expect(await editor(page)).toContainText("Weekend reading");
  await expect(retry).toHaveCount(0);
  expect(slow.sockets()).toBe(1);

  await treeItem(page, slow.empty.title).click();
  await expect(page.locator(".lit-title")).toHaveValue(slow.empty.title);
  const ed = await editor(page);
  expect(await docText(ed)).toBe("");
  await page.clock.fastForward(250);
  await expect(slow.loading).toHaveCount(0);
  await ed.click();
  await page.keyboard.type("Fresh notes");
  await expect(ed).toContainText("Fresh notes");
});
