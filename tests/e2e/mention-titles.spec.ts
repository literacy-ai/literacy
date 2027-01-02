// Links to pages outside the sidebar (database rows) keep their titles while the workspace changes:
// live events update them in place instead of blanking them to "Untitled" until looked up again.
import { test, expect, apiPage, uniq } from "./fixtures";
import { api, makeDb } from "./dbHelpers";

test("a link to a database row never flashes Untitled while other pages and rows change", async ({ user: page }) => {
  const db = await makeDb(page);
  const [alpha, beta] = db.rows;
  const host = await apiPage(page, { title: uniq("Host") });
  const other = await apiPage(page, { title: uniq("Other") });
  await api(page, "POST", `agent/pages/${host.id}/blocks`, {
    blocks: [{ type: "paragraph", content: ["Next: ", { type: "pageMention", props: { pageId: alpha.id } }, "."] }],
  });
  await page.goto(`/p/${host.id}`);
  const link = page.locator(`.lit-mention[data-page-id="${alpha.id}"]`);
  await expect(link).toHaveText(alpha.title);

  // Record every title the link shows from now on.
  await link.evaluate((el) => {
    const seen: string[] = ((window as any).__seen = []);
    new MutationObserver(() => seen.push(el.textContent ?? "")).observe(el, { childList: true, subtree: true, characterData: true });
  });
  // A page renamed (tree), another row edited (rows), another page's text changed (page).
  await api(page, "PATCH", `pages/${other.id}`, { title: uniq("Renamed") });
  await api(page, "PATCH", `pages/${beta.id}`, { props: { estimate: 42 } });
  await api(page, "POST", `agent/pages/${other.id}/blocks`, { markdown: "More text." });
  // The mentioned row renamed: the link follows, straight to the new title.
  const renamed = uniq("Alpha renamed");
  await api(page, "PATCH", `pages/${alpha.id}`, { title: renamed });
  await expect(link).toHaveText(renamed);
  expect(await page.evaluate(() => (window as any).__seen as string[])).not.toContain("Untitled");
  expect(await page.evaluate(() => (window as any).__seen as string[])).toEqual([renamed]);
});
