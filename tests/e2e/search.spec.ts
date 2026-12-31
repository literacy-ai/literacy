import { test, expect, signIn, pageErrors, uniq, newPage, apiPage, editor, modKey } from "./fixtures";
import { e2eDbName, query } from "./pg";
import type { Page } from "@playwright/test";

/** The database of the server under test (for moving a page or a visit back in time). */
const DB = e2eDbName(Number(process.env.E2E_PORT ?? 3100));

const qs = (page: Page) => page.locator(".lit-qs");
const input = (page: Page) => page.locator(".lit-qs-input");
const items = (page: Page) => page.locator(".lit-qs-item");
const selected = (page: Page) => page.locator(".lit-qs-item[aria-selected='true']");

async function openSearch(page: Page) {
  // The shortcut listener exists once the app has rendered; a person can't press it sooner.
  await expect(page.locator(".lit-sidebar")).toBeVisible();
  await page.keyboard.press(`${await modKey(page)}+k`);
  await expect(qs(page)).toBeVisible();
  await expect(input(page)).toBeFocused();
}

test.describe("workspace palettes", () => {
  test("search previews check page and row access and hide trashed content", async ({ browser }) => {
    const a = await signIn(browser, uniq("Previewer"));
    const b = await signIn(browser, uniq("Other"));
    const db = await apiPage(a, { kind: "database", title: uniq("Table") });
    const path = `/api/search/preview/${db.id}`;
    const row = await (await a.request.post(`/api/databases/${db.id}/rows`, { data: { title: "Restricted row" } })).json();
    expect((await a.request.put(`/api/pages/${row.id}/sharing/general`, { data: { level: "none" } })).ok()).toBe(true);
    expect((await (await a.request.get(path)).json()).rows).toEqual(["Restricted row"]);
    expect((await (await b.request.get(path)).json()).rows).toEqual([]);
    expect((await b.request.get(`/api/search/preview/${row.id}`)).status()).toBe(404);
    expect((await a.request.delete(`/api/pages/${db.id}`)).ok()).toBe(true);
    expect((await a.request.get(path)).status()).toBe(404);
    await a.context().close();
    await b.context().close();
  });
});

test.describe("quick switcher", () => {
  test("opens with ⌘K and the sidebar; closes with Esc, ⌘K and outside clicks @smoke", { tag: "@browsers" }, async ({ user: page }) => {
    const mod = await modKey(page);
    await openSearch(page);
    await page.keyboard.press("Escape");
    await expect(qs(page)).toHaveCount(0);
    await openSearch(page);
    await page.keyboard.press(`${mod}+k`);
    await expect(qs(page)).toHaveCount(0);
    await page.locator(".lit-sidebar .lit-side-searchbox").click();
    await expect(qs(page)).toBeVisible();
    await page.mouse.click(10, 880);
    await expect(qs(page)).toHaveCount(0);
    // Also works while typing in the editor.
    await newPage(page, { title: uniq("Search from editor") });
    const ed = await editor(page);
    await ed.click();
    await openSearch(page);
    // Blank chrome can take focus away from the input.
    await page.locator(".lit-qs-input-row").click({ position: { x: 5, y: 10 } });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await expect(qs(page)).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(qs(page)).toHaveCount(0);
    await expect(ed).toBeFocused();
  });

  test("a single Escape dismisses a populated search even when keydown blurs the field before Literacy sees it", { tag: "@browsers" }, async ({ user: page }) => {
    // The browser may consume both events. Only the loss of focus reaches the app.
    await page.addInitScript(() => {
      window.addEventListener("keydown", e => {
        if (e.key !== "Escape" || !(e.target instanceof HTMLInputElement) || !e.target.matches(".lit-qs-input")) return;
        e.stopImmediatePropagation();
        e.preventDefault();
        e.target.blur();
      }, true);
      window.addEventListener("keyup", e => {
        if (e.key === "Escape") e.stopImmediatePropagation();
      }, true);
    });
    await newPage(page, { title: uniq("Escape") });
    const ed = await editor(page);
    await ed.click();
    await openSearch(page);
    await input(page).fill("sample");
    await page.keyboard.press("Escape");
    await expect(qs(page)).toHaveCount(0);
    await expect(ed).toBeFocused();
    await expect(ed.locator(".lit-block-selected")).toHaveCount(0);
  });

  test("results highlight matches; arrows move the selection and Enter opens it @smoke", async ({ user: page }) => {
    const tag = uniq("Zebra");
    const word = tag.split(" ")[1]; // unique token
    const p1 = await apiPage(page, { title: `Alpha ${word}` });
    const p2 = await apiPage(page, { title: `Beta ${word}` });
    const p3 = await apiPage(page, { title: `Gamma ${word}` });
    await page.goto(`/p/${p1.id}`);
    await openSearch(page);
    await page.keyboard.type(word);
    await expect(page.locator(".lit-qs-section")).toHaveText("Best matches");
    await expect(items(page)).toHaveCount(3);
    await expect(items(page).locator("mark").first()).toHaveText(word);
    await expect(selected(page)).toHaveCount(1);
    const first = await selected(page).locator(".lit-qs-title").textContent();
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    const third = await selected(page).locator(".lit-qs-title").textContent();
    expect(third).not.toBe(first);
    await page.keyboard.press("ArrowDown"); // wraps
    await expect(selected(page).locator(".lit-qs-title")).toHaveText(first!);
    await page.keyboard.press("ArrowUp"); // wraps back
    await expect(selected(page).locator(".lit-qs-title")).toHaveText(third!);
    await page.keyboard.press("Enter");
    await expect(qs(page)).toHaveCount(0);
    const target = [p1, p2, p3].find((p) => p.title === third)!;
    await expect(page).toHaveURL(new RegExp(target.id));
    await expect(page.locator(".lit-title")).toHaveValue(target.title);
  });

  test("typing fast and pressing Enter at once opens the match for the full text", async ({ user: page }) => {
    const w = `kestrel${Date.now().toString(36)}`;
    const want = await apiPage(page, { title: `${w} 70` });
    await apiPage(page, { title: `${w} 170` }); // newer, and a match for the shorter prefix
    const other = await apiPage(page, { title: uniq("Visited before") });
    await page.goto(`/p/${other.id}`);
    await expect(page.locator(".lit-title")).toHaveValue(other.title);
    // Warm up so the previous query's results are on screen next time.
    await openSearch(page);
    await page.keyboard.type(w);
    await expect(items(page)).toHaveCount(2);
    await page.keyboard.press("Escape");
    await openSearch(page);
    await page.keyboard.type(`${w} 70`, { delay: 0 });
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(new RegExp(want.id));
    await expect(page.locator(".lit-title")).toHaveValue(want.title);
  });

  test("Cmd+Shift+F finds words in other page bodies with a highlighted snippet, and opens results on click @smoke", async ({ user: page }) => {
    const p = await newPage(page, { title: uniq("Body search") });
    const word = `quokka${Date.now().toString(36)}`;
    const ed = await editor(page);
    await ed.click();
    await page.keyboard.type(`The ${word} lives on Rottnest Island.`);
    await page.waitForTimeout(2000); // stored and indexed
    await newPage(page, { title: uniq("Another page") });
    await (await editor(page)).click();
    await page.keyboard.press(`${await modKey(page)}+Shift+KeyF`);
    await expect(input(page)).toBeFocused();
    await page.keyboard.type(word);
    const hit = items(page).filter({ hasText: p.title });
    await expect(hit).toHaveCount(1);
    await expect(hit.locator(".lit-qs-snippet mark")).toHaveText(word);
    await hit.click();
    await expect(page).toHaveURL(new RegExp(p.id));
  });

  test("finds attachment names case-insensitively on private pages and respects the extension", async ({ user: page, browser }) => {
    const p = await apiPage(page, { title: uniq("Signed documents"), isPrivate: true });
    const blocks = ["file", "image", "audio", "video", "file"].map((type, i) => ({
      type, props: { name: ["ABC.pdf", "Mountain.jpg", "Playlist.mp3", "Adventure.mp4", "Data (v2).bin"][i], url: "/uploads/hiddenkey.bin", caption: "Filecaption" },
    }));
    const added = await page.request.post(`/api/agent/pages/${p.id}/blocks`, {
      data: { blocks: [{ type: "paragraph", content: "Documents", children: blocks }] },
    });
    expect(added.ok(), await added.text()).toBeTruthy();
    for (const q of ["abc", "abc.pdf", "Mountain", "Playlist.mp3", "Adventure.mp4", "Filecaption"]) {
      expect(await search(page, { q })).toContainEqual(expect.objectContaining({ id: p.id }));
    }
    expect(await search(page, { q: "pdf" })).toContainEqual(expect.objectContaining({ id: p.id, snippet: "<mark>ABC.pdf</mark>" }));
    expect(await search(page, { q: "data (v2).bin" })).toContainEqual(expect.objectContaining({ id: p.id, snippet: "<mark>Data (v2).bin</mark>" }));
    for (const params of [{ q: "abc.pdf", titleOnly: "1" }, { q: "abc.df" }, { q: "hiddenkey" }]) {
      expect(await search(page, params)).not.toContainEqual(expect.objectContaining({ id: p.id }));
    }
    const other = await signIn(browser, uniq("Bystander"));
    expect(await search(other, { q: "abc.pdf" })).not.toContainEqual(expect.objectContaining({ id: p.id }));
    await other.context().close();
    await openSearch(page);
    await input(page).fill("abc.pdf");
    await expect(items(page).filter({ hasText: p.title }).locator(".lit-qs-snippet mark")).toHaveText("ABC.pdf");
  });

  test("Cmd+K offers to trash the page for trash, delete or remove", async ({ user: page }) => {
    const word = uniq("zq").replace(/\W/g, "");
    const other = await newPage(page, { title: `Delete old ${word}` });
    const mine = await newPage(page, { title: uniq("Going away") });
    await editor(page);
    await openSearch(page);
    const trash = items(page).filter({ hasText: "Move page to Trash" });
    for (const words of ["trash", "Delete", "del", "remove", "delete page", "move page to trash"]) {
      await input(page).fill(words);
      await expect(trash, words).toHaveCount(1);
    }
    // Words that do not mean it never put it first, and a page with the word in its title comes before it.
    await input(page).fill("move page");
    await expect(selected(page)).toContainText("Move page to…");
    await input(page).fill("this");
    await expect(trash).toHaveCount(0);
    await input(page).fill("delete");
    await expect(trash).toHaveCount(1);
    await expect(selected(page)).toContainText(word);
    await input(page).fill("delete old");
    await expect(selected(page)).toContainText(word);
    await expect(trash).toHaveCount(0);
    await input(page).fill("trash");
    await trash.click();
    await expect(page.locator(".lit-toast")).toContainText("Moved to Trash");
    const tree = (await (await page.request.get("/api/bootstrap")).json()).tree.map((n: any) => n.id);
    expect(tree).not.toContain(mine.id);
    expect(tree).toContain(other.id);
  });

  test("a result says what kind of page it is, where it is, and who edited it when; a long path loses its middle", async ({ browser }) => {
    const a = await signIn(browser, uniq("Ada Rows"));
    const bobName = uniq("Bob Rows");
    const b = await signIn(browser, bobName);
    const word = `quokka${Date.now().toString(36)}`;
    const top = await apiPage(a, { title: `Top ${word}` });
    let parent = top;
    for (const t of ["Level design handbook", "Early access chapters", "Chapter two: the sunken city", "Notes"])
      parent = await apiPage(a, { title: `${t} ${word}`, parentId: parent.id });
    const deep = await apiPage(a, { title: `${word} deep page with a long way down`, parentId: parent.id });
    expect((await b.request.patch(`/api/pages/${deep.id}`, { data: { title: deep.title } })).ok()).toBe(true);
    const db = await apiPage(a, { title: `${word} table`, kind: "database", parentId: top.id });
    await apiPage(a, { title: `${word} row blueprint`, parentId: db.id, isTemplate: true });

    await a.setViewportSize({ width: 1100, height: 900 });
    await openSearch(a);
    await a.keyboard.type(word);
    const row = (title: string) => items(a).filter({ has: a.locator(".lit-qs-title", { hasText: title }) });
    await expect(row(`${word} table`).locator(".lit-qs-tag")).toHaveText("Database");
    await expect(row(`${word} row blueprint`).locator(".lit-qs-tag")).toHaveText("Template");
    const deepRow = row(`${word} deep page`);
    await expect(deepRow.locator(".lit-qs-tag")).toHaveCount(0);
    await expect(deepRow.locator(".lit-qs-editor")).toHaveText(bobName);
    await expect(deepRow.locator(".lit-qs-edited")).toContainText("Edited");
    // Too long for its line: the middle gives way, the top page and the parent stay whole.
    const cut = (part: string) => deepRow.locator(part).evaluate((e) => e.scrollWidth > e.clientWidth + 1);
    await expect.poll(() => cut(".lit-qs-path-middle")).toBe(true);
    expect(await cut(".lit-qs-path-end >> nth=0")).toBe(false);
    expect(await cut(".lit-qs-path-parent")).toBe(false);
    await expect(deepRow.locator(".lit-qs-path-parent")).toHaveText(`Notes ${word}`);
    await expect(deepRow.locator(".lit-qs-path")).toHaveAttribute("title", new RegExp(`^Top ${word} / Level design handbook`));
    for (const p of [a, b]) {
      expect(pageErrors(p)).toEqual([]);
      await p.context().close();
    }
  });

  test("trashed pages and other users' private pages never show up", async ({ browser }) => {
    const a = await signIn(browser, "Alice Search");
    const b = await signIn(browser, "Bob Search");
    const word = `narwhal${Date.now().toString(36)}`;
    const priv = await apiPage(a, { title: `Private ${word}`, isPrivate: true });
    await apiPage(a, { title: `Private child ${word}`, parentId: priv.id });
    await apiPage(a, { title: `Shared ${word}` });
    const gone = await apiPage(a, { title: `Trashed ${word}` });
    await a.request.delete(`/api/pages/${gone.id}`);

    await openSearch(a);
    await a.keyboard.type(word);
    await expect(items(a)).toHaveCount(3);
    await expect(qs(a)).not.toContainText("Trashed");

    await openSearch(b);
    await b.keyboard.type(word);
    await expect(items(b)).toHaveCount(1);
    await expect(items(b)).toContainText(`Shared ${word}`);
    // Filters do not open a side door: by its creator, or inside the page itself.
    const alice = (await (await a.request.get("/auth/me")).json()).user;
    const byAlice = (await search(b, { createdBy: alice.id, limit: "50" })).map((r) => r.title);
    expect(byAlice).toContain(`Shared ${word}`);
    expect(byAlice).not.toContain(`Private ${word}`);
    expect(await search(b, { q: word, in: priv.id })).toEqual([]);
    expect(await search(b, { in: priv.id })).toEqual([]);
    // Recents of another user never include them either.
    const recent = await (await b.request.get("/api/recent?limit=50")).text();
    expect(recent).not.toContain(`Private ${word}`);
    for (const p of [a, b]) {
      expect(pageErrors(p)).toEqual([]);
      await p.context().close();
    }
  });
});

const search = async (page: Page, params: Record<string, string>) => {
  const res = await page.request.get(`/api/search?${new URLSearchParams(params)}`);
  expect(res.ok()).toBeTruthy();
  return (await res.json()) as { id: string; title: string; snippet: string }[];
};

test("private matches cannot crowd a readable result out of a later search batch", async ({ user }) => {
  const q = "visible" + Date.now();
  const page = await apiPage(user, { title: q });
  const params = { q, titleOnly: "1", sort: "edited_desc" };
  await query(DB, `WITH hidden AS (
    INSERT INTO pages (id, workspace_id, title, is_private, created_at, updated_at)
    SELECT $1 || n, workspace_id, title, true, created_at, updated_at+1
    FROM pages CROSS JOIN generate_series(1,201) n WHERE id=$2
    RETURNING id, workspace_id, title
  ) INSERT INTO search(page_id,workspace_id,title,body) SELECT id,workspace_id,title,'' FROM hidden`, [q, page.id]);
  try {
    expect((await search(user, params)).map(hit => hit.id)).toEqual([page.id]);
    expect((await search(user, { ...params, q: '"' + q + '"' })).map(hit => hit.id)).toEqual([page.id]);
  } finally {
    await query(DB, "DELETE FROM pages WHERE left(id, length($1))=$1 AND title=$1 AND is_private", [q]);
  }
});
