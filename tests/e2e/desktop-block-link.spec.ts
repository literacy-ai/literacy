import { api, makeDb, openDb, row } from "./dbHelpers";
import { apiPage, expect, pageRoute, test, uniq } from "./fixtures";

test("desktop follows an absolute block link from a database row side peek without a popup", async ({ user: page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "userAgent", { value: navigator.userAgent + " LiteracyDesktop/1" });
  });
  const target = await apiPage(page, { title: uniq("Field notes") });
  const { blockIds } = await api(page, "POST", `agent/pages/${target.id}/blocks`, {
    blocks: [
      ...Array.from({ length: 40 }, (_, i) => ({ type: "paragraph", content: `Observation ${i + 1}` })),
      { type: "paragraph", content: "Final observation" },
    ],
  });
  const id = blockIds.at(-1);
  const href = new URL(`/p/${target.id}#${id}`, page.url()).href;
  const db = await makeDb(page, { rows: 1 });
  const task = db.rows[0];
  await api(page, "POST", `agent/pages/${task.id}/blocks`, {
    blocks: [{ type: "paragraph", content: ["Read ", { type: "link", href, content: "the conclusion" }] }],
  });

  await openDb(page, db);
  const source = row(page, task.title);
  await source.hover();
  await source.locator(".lit-db-title-text").click();
  const peek = page.locator(".lit-db-peek");
  const link = peek.locator(".lit-editor:not(.lit-loading) a", { hasText: "the conclusion" });
  await expect(link).toHaveAttribute("href", href);
  let popup = false;
  page.on("popup", () => { popup = true; });
  await link.click();

  await expect(page).toHaveURL(pageRoute(target.id, `#${id}`));
  const block = page.locator(`.bn-block[data-id="${id}"]`);
  await expect(block).toHaveClass(/lit-block-flash/);
  await expect(block).toBeInViewport();
  await expect(peek).toHaveCount(0);
  expect(popup).toBe(false);
});
