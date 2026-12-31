import fs from "node:fs";
import {
  test,
  expect,
  signIn,
  pageErrors,
  uniq,
  newPage,
  apiPage,
  apiTree,
  editor,
  treeItem,
  sidebarSection,
  openPageMenu,
  docText,
} from "./fixtures";
import type { Page } from "@playwright/test";

async function done(...pages: Page[]) {
  for (const p of pages) {
    expect(pageErrors(p), "browser errors during the test").toEqual([]);
    await p.context().close();
  }
}

test.describe("page menu", () => {

  test("move to another page updates breadcrumbs and the sidebar @smoke", async ({ user: page }) => {
    const target = await apiPage(page, { title: uniq("Destination") });
    const p = await newPage(page, { title: uniq("Traveller") });
    const menu = await openPageMenu(page);
    await menu.locator(".lit-menu-item", { has: page.locator(".lit-menu-label", { hasText: /^Move to$/ }) }).click();
    const input = page.locator(".lit-qs-input");
    await expect(input).toBeFocused();
    await input.fill(target.title);
    await page.locator(".lit-qs .lit-qs-item", { hasText: target.title }).click();
    await expect(page.locator(".lit-toast", { hasText: `Moved to ${target.title}` })).toBeVisible();
    await expect(page.locator(".lit-crumbs")).toContainText(target.title);
    await expect.poll(async () => (await apiTree(page)).find((n) => n.id === p.id)?.parentId).toBe(target.id);
    // The sidebar shows it nested under the destination (expanded because it is open).
    const [t, c] = [treeItem(page, target.title, "Workspace"), treeItem(page, p.title, "Workspace")];
    await expect(c).toBeVisible();
    expect((await c.locator(".lit-tree-title").boundingBox())!.x).toBeGreaterThan((await t.locator(".lit-tree-title").boundingBox())!.x);

    // And back to the top level of Private.
    const menu2 = await openPageMenu(page);
    await menu2.locator(".lit-menu-item", { has: page.locator(".lit-menu-label", { hasText: /^Move to$/ }) }).click();
    await page.locator(".lit-qs .lit-qs-item", { hasText: "Private (top level)" }).click();
    await page.getByRole("button", { name: "Move to Private", exact: true }).click();
    await expect(treeItem(page, p.title, "Private")).toBeVisible();
    await expect(page.locator(".lit-crumbs")).not.toContainText(target.title);
  });

  test("export as Markdown downloads the page with a readable file name", async ({ user: page }) => {
    const title = uniq("Export me été");
    await newPage(page, { title });
    const ed = await editor(page);
    await ed.click();
    await page.keyboard.type("# Heading");
    await page.keyboard.press("Enter");
    await page.keyboard.type("Some **bold** text");
    await page.waitForTimeout(1500);
    const menu = await openPageMenu(page);
    await menu.locator(".lit-menu-item", { hasText: "Export" }).click();
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      page.locator(".lit-export").getByRole("button", { name: "Export" }).click(),
    ]);
    // WebKit hands back the name in decomposed Unicode (NFD), as macOS file names are.
    expect(download.suggestedFilename().normalize("NFC")).toBe(`${title}.md`);
    const text = fs.readFileSync((await download.path())!, "utf8");
    expect(text).toContain(`# ${title}`);
    expect(text).toContain("# Heading");
    expect(text).toContain("**bold**");
  });

  test("move to trash returns to the empty workspace, and Undo restores the page @smoke", async ({ user: page }) => {
    const parent = await apiPage(page, { title: uniq("Trash parent") });
    const child = await apiPage(page, { title: uniq("Trash child"), parentId: parent.id });
    await page.goto(`/p/${child.id}`);
    await expect(treeItem(page, child.title)).toBeVisible();
    const menu = await openPageMenu(page);
    await menu.locator(".lit-menu-item", { hasText: "Move to Trash" }).click();
    await expect(page).toHaveURL(/\/$/);
    await expect(page.locator(".lit-empty-workspace")).toBeVisible();
    await expect(page.locator(".lit-deleted-banner")).toHaveCount(0);
    await expect(treeItem(page, child.title)).toBeHidden();
    await page.locator(".lit-toast .lit-toast-action", { hasText: "Undo" }).click();
    await expect(treeItem(page, child.title)).toBeVisible();
    expect((await apiTree(page)).find((n) => n.id === child.id)?.parentId).toBe(parent.id);
  });
});

test.describe("visibility and presence", () => {
  test("private pages, their sub-pages and their links stay hidden from other users @smoke", async ({ browser }) => {
    const a = await signIn(browser, "Alice Private");
    const b = await signIn(browser, "Bob Private");
    const secret = await apiPage(a, { title: uniq("Alice diary"), isPrivate: true });
    const shared = await apiPage(a, { title: uniq("Public notes") });

    // A link from the private page to the shared page.
    await a.goto(`/p/${secret.id}`);
    const ed = await editor(a);
    await ed.click();
    await a.keyboard.type(`Link @${shared.title.split(" ")[0]}`);
    await a.locator(".bn-suggestion-menu-item", { hasText: shared.title }).first().click();
    const secretChild = await apiPage(a, { title: uniq("Diary chapter"), parentId: secret.id, asSubpage: true });
    expect((await apiTree(a)).find(n => n.id === secretChild.id)?.parentId).toBe(secret.id);
    await expect(ed.locator(".lit-mention")).toHaveText([shared.title]);
    await a.waitForTimeout(2000);
    await a.goto(`/p/${shared.id}`);
    await expect(a.locator(".lit-backlinks")).toContainText("1 backlink");

    // Bob: not in his sidebar or tree, not openable, no backlink titles.
    await b.goto(`/p/${shared.id}`);
    await expect(b.locator(".lit-title")).toHaveValue(shared.title);
    await expect(b.locator(".lit-backlinks")).toHaveCount(0);
    const titles = (await apiTree(b)).map((n) => n.title);
    expect(titles).not.toContain(secret.title);
    expect(titles).not.toContain(secretChild.title);
    const boot = await (await b.request.get("/api/bootstrap")).text();
    expect(boot).not.toContain(secretChild.title);
    await b.goto(`/p/${secretChild.id}`);
    await expect(b.locator(".lit-notfound")).toContainText("couldn't be found");
    expect((await b.request.get(`/api/pages/${secret.id}`)).status()).toBe(404);
    // Bob cannot move pages into Alice's private page either.
    const res = await b.request.post(`/api/pages/${shared.id}/move`, { data: { parentId: secret.id } });
    expect(res.status()).toBe(404);
    await done(a, b);
  });

  test("Edited time and presence avatars come and go", async ({ browser }) => {
    const a = await signIn(browser, "Alice Presence");
    const b = await signIn(browser, "Bob Presence");
    const p = await newPage(a, { title: uniq("Together") });
    await expect(a.locator(".lit-edited")).toHaveText("Edited just now");
    await editor(a);
    await b.goto(`/p/${p.id}`);
    await editor(b);
    // Each sees themself first, then the other.
    await expect(a.locator(".lit-presence .lit-avatar")).toHaveCount(2);
    await expect(a.locator(".lit-presence .lit-avatar").last()).toHaveAttribute("title", "Bob Presence");
    await expect(b.locator(".lit-presence .lit-avatar").last()).toHaveAttribute("title", "Alice Presence");
    // Bob types; Alice sees it, then Bob leaves.
    await (await editor(b)).click();
    await b.keyboard.type("Hello Alice");
    await expect.poll(async () => docText(await editor(a))).toContain("Hello Alice");
    // The bare root resumes Bob's last page. Navigate away through the sidebar
    // to exercise presence removal while the document stays in the warm cache.
    const elsewhere = await apiPage(b, { title: uniq("Elsewhere") });
    await treeItem(b, elsewhere.title).click();
    await expect(b.locator(".lit-title")).toHaveValue(elsewhere.title);
    // Bob is no longer on the page; his avatar stays, as someone who viewed it.
    await expect(a.locator(".lit-presence .lit-presence-away")).toHaveCount(1, { timeout: 10_000 });
    await expect(a.locator(".lit-presence .lit-presence-away .lit-avatar")).toHaveAttribute("title", "Bob Presence");
    await done(a, b);
  });

  test("title, icon and tree changes reach another user live", async ({ browser }) => {
    const a = await signIn(browser, "Alice Live");
    const b = await signIn(browser, "Bob Live");
    const parent = await apiPage(a, { title: uniq("Live parent") });
    await b.goto(`/p/${parent.id}`);
    await expect(b.locator(".lit-title")).toHaveValue(parent.title);

    await a.goto(`/p/${parent.id}`);
    await a.locator(".lit-page-header").hover();
    await a.locator(".lit-ghost-btn", { hasText: "Add icon" }).click();
    await a.locator(".lit-emoji-search").fill("tree");
    await a.locator(".lit-emoji-cell").first().click();
    const icon = await a.locator(".lit-page-icon").textContent();
    await expect(b.locator(".lit-page-icon")).toHaveText(icon!, { timeout: 5000 });

    const prow = treeItem(b, parent.title);
    await prow.hover();
    await prow.locator(".lit-tree-toggle").click();
    await expect(sidebarSection(b, "Workspace").locator(".lit-tree-empty")).toBeVisible();
    const child = await apiPage(a, { title: uniq("Live child"), parentId: parent.id });
    await expect(treeItem(b, child.title)).toBeVisible({ timeout: 5000 });
    await a.request.delete(`/api/pages/${child.id}`);
    await expect(treeItem(b, child.title)).toBeHidden({ timeout: 5000 });
    await done(a, b);
  });
});

test("the icon picker draws only the emoji groups in view, and a far one still picks", async ({ user: page }) => {
  await newPage(page, { title: uniq("Icon picker") });
  await page.locator(".lit-page-header").hover();
  await page.locator(".lit-ghost-btn", { hasText: "Add icon" }).click();
  const grids = page.locator(".lit-emoji-picker .lit-emoji-grid");
  await expect(grids.first().locator(".lit-emoji-cell").first()).toBeVisible();
  // A cell in a skipped group reports not visible.
  const drawn = () => grids.evaluateAll(list => list.map(g => g.firstElementChild!.checkVisibility({ contentVisibilityAuto: true })));
  // The first group is drawn once the picker has laid out; the last one is not.
  await expect.poll(async () => (await drawn())[0]).toBe(true);
  expect((await drawn()).at(-1), "the last group is not drawn until it scrolls into view").toBe(false);
  await page.locator(".lit-emoji-scroll").evaluate(el => el.scrollTo(0, el.scrollHeight));
  await expect.poll(async () => (await drawn()).at(-1)).toBe(true);
  const last = grids.last().locator(".lit-emoji-cell").last();
  const emoji = await last.textContent();
  await last.click();
  await expect(page.locator(".lit-page-icon")).toHaveText(emoji!);
});

test("Change cover can be clicked on a page with an icon (the header reaches into the cover)", async ({ user: page }) => {
  const p = await apiPage(page, { title: uniq("Covered") });
  await page.request.patch(`/api/pages/${p.id}`, { data: { cover: "cover:1", icon: "🖥️" } });
  for (const width of [1440, 1000]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`/p/${p.id}`);
    await page.locator(".lit-cover").hover({ position: { x: 40, y: 40 } });
    const change = page.locator(".lit-cover-actions button", { hasText: "Change cover" });
    // Moving onto the button keeps it: nothing lies over it.
    const box = (await change.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 5 });
    await expect(change).toBeVisible();
    await change.click();
    await expect(page.locator(".lit-cover-picker")).toBeVisible();
  }
});

test.describe("locking", () => {

  test("lock page makes it read-only until unlocked", async ({ user: page }) => {
    await newPage(page, { title: uniq("Lockable") });
    const ed = await editor(page);
    await ed.click();
    await page.keyboard.type("Before lock.");
    const menu = await openPageMenu(page);
    await menu.locator(".lit-menu-item", { hasText: "Lock page" }).click();
    await page.keyboard.press("Escape");
    await expect(page.locator(".lit-topbar .lit-locked")).toBeVisible();
    await expect(page.locator(".lit-editor .bn-editor")).toHaveAttribute("contenteditable", "false");
    await expect(page.locator(".lit-title")).toHaveAttribute("readonly", "");
    await page.reload();
    await expect(page.locator(".lit-topbar .lit-locked")).toBeVisible();
    await page.locator(".lit-topbar .lit-locked").click();
    await expect(page.locator(".lit-topbar .lit-locked")).toHaveCount(0);
    await expect(page.locator(".lit-editor .bn-editor")).toHaveAttribute("contenteditable", "true");
  });
});
