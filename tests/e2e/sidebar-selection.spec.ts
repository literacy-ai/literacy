import type { Page } from "@playwright/test";
import { apiPage, apiTree, dragRow, editor, expect, modKey, pageRoute, sidebarSection, test, treeItem, uniq } from "./fixtures";

// Keep the rows together even when other tests have left a long Workspace tree.
async function branch(page: Page) {
  const root = await apiPage(page, { title: uniq("Collection") });
  const add = async (name: string, parentId = root.id) => {
    const item = await apiPage(page, { title: uniq(name), parentId });
    return { ...item, row: treeItem(page, item.title, "Workspace") };
  };
  const a = await add("Brief");
  const b = await add("Research");
  const c = await add("Schedule");
  const selected = sidebarSection(page, "Workspace").locator(".lit-tree-item.lit-multi-selected .lit-tree-title");
  return { root, add, a, b, c, selected };
}

test("Shift selects visible rows from the current page, Mod+Shift toggles, Escape and plain clicks clear", async ({ user: page }) => {
  const { a, b, c, add, selected } = await branch(page);
  const hidden = await add("Folded", b.id);
  await page.goto(`/p/${a.id}`);
  await expect(a.row).toHaveAttribute("aria-current", "page");
  await expect(hidden.row).toBeHidden();
  await c.row.click({ modifiers: ["Shift"] });
  await expect(selected).toHaveText([a.title, b.title, c.title]);
  const mod = await modKey(page);
  await b.row.click({ modifiers: [mod, "Shift"] });
  await expect(selected).toHaveText([a.title, c.title]);
  await b.row.click({ modifiers: [mod, "Shift"] });
  await expect(selected).toHaveText([a.title, b.title, c.title]);
  await page.keyboard.press("Escape");
  await expect(selected).toHaveCount(0);
  await expect(page).toHaveURL(pageRoute(a.id));
  expect(page.context().pages()).toHaveLength(1);

  await c.row.click({ modifiers: ["Shift"] });
  await expect(selected).toHaveCount(3);
  await b.row.click();
  await expect(selected).toHaveCount(0);
  await expect(page).toHaveURL(pageRoute(b.id));
});

test("one Undo restores all pages moved to Trash and their children", async ({ user: page }) => {
  const { root, a, b, c, add } = await branch(page);
  const child = await add("Nested", b.id);
  const contents = async () => (await apiTree(page))
    .filter(n => n.parentId === root.id || n.parentId === b.id)
    .map(n => [n.id, n.parentId]);
  const before = await contents();
  await page.goto(`/p/${a.id}`);
  await b.row.click({ modifiers: ["Shift"] });
  await b.row.click({ button: "right" });
  await page.locator(".lit-menu-item", { hasText: "Move to Trash" }).click();
  const undo = page.locator(".lit-toast", { hasText: "Moved to Trash" }).getByRole("button", { name: "Undo" });
  await expect(undo).toBeVisible();
  await expect(page.locator(".lit-confirm")).toHaveCount(0);
  expect(await contents()).toEqual([[c.id, root.id]]);
  await undo.click();
  await expect.poll(contents).toEqual(before);
  expect(before).toContainEqual([child.id, b.id]);
});

test("dragging the last selected row moves the group in tree order and keeps children nested", { tag: "@browsers" }, async ({ user: page }) => {
  const { root, a, b, c, add, selected } = await branch(page);
  const child = await add("Details", a.id);
  const target = await add("Archive");
  await page.goto(`/p/${a.id}`);
  await expect(child.row).toBeVisible();
  await b.row.click();
  await expect(b.row).toHaveAttribute("aria-current", "page");
  await a.row.click({ modifiers: ["Shift"] });
  await expect(selected).toHaveText([a.title, child.title, b.title]);
  await target.row.scrollIntoViewIfNeeded();
  await dragRow(page, b.row, target.row, "inside");
  await expect.poll(async () => {
    const tree = await apiTree(page);
    const children = (id: string) => tree.filter(n => n.parentId === id).sort((x, y) => x.position - y.position).map(n => n.id);
    return [children(root.id), children(target.id), children(a.id)];
  }).toEqual([[c.id, target.id], [a.id, b.id], [child.id]]);
  await page.reload();
  await expect(b.row).toHaveAttribute("data-depth", "2");
  await expect(a.row).toHaveAttribute("data-depth", "2");
});

test("bulk actions reject mixed workspaces or inaccessible pages without changing the valid page", async ({ user: owner, request }) => {
  const restricted = await apiPage(owner, { title: uniq("Private"), isPrivate: true });
  const post = async (path: string, data: object, ws?: string) => (await request.post(path, {
    data, headers: ws ? { "x-workspace": ws } : {}, failOnStatusCode: true,
  })).json();
  const { user } = await post("/auth/dev", { name: uniq("Member") });
  const { workspace } = await (await request.get("/api/bootstrap")).json();
  const valid = await post("/api/pages", { title: uniq("Editable") }, workspace.id);
  const target = await post("/api/pages", { title: uniq("Target") }, workspace.id);
  const other = await post("/api/workspaces", { name: uniq("Other") });
  const foreign = await post("/api/pages", { title: uniq("Elsewhere") }, other.id);
  const state = async (id: string) => {
    const { tree, favorites } = await (await request.get("/api/bootstrap", { headers: { "x-workspace": id }, failOnStatusCode: true })).json();
    return { tree, favorites };
  };
  const reject = async (action: string, ids: string[], options = {}) => {
    const response = await request.post(`/api/pages/bulk/${action}`, {
      headers: { "x-workspace": workspace.id }, data: { ids, ...options },
    });
    expect([400, 403, 404], action).toContain(response.status());
    expect(await response.json()).toHaveProperty("error");
  };
  const before = await state(workspace.id);
  const elsewhere = await state(other.id);
  for (const second of [restricted.id, foreign.id]) {
    const ids = [valid.id, second];
    await reject("favorite", ids, { on: true });
    await reject("move", ids, { parentId: target.id });
    await reject("duplicate", ids);
    await reject("trash", ids);
    expect(await state(workspace.id)).toEqual(before);
  }
  await reject("move", [valid.id, target.id], { parentId: foreign.id });
  expect(await state(workspace.id)).toEqual(before);
  expect(await state(other.id)).toEqual(elsewhere);

  await owner.request.post(`/api/pages/${restricted.id}/sharing/invite`, {
    data: { people: [{ userId: user.id }], level: "view" }, failOnStatusCode: true,
  });
  const shared = await state(workspace.id);
  expect(shared.tree).toContainEqual(expect.objectContaining({ id: restricted.id, level: "view" }));
  await reject("move", [valid.id, restricted.id], { parentId: target.id });
  await reject("trash", [valid.id, restricted.id]);
  expect(await state(workspace.id)).toEqual(shared);
});

test("a group reorder undoes and redoes as one change without navigating", async ({ user: page }) => {
  const { root, a, b, c, selected } = await branch(page);
  const order = async () => (await apiTree(page)).filter(n => n.parentId === root.id)
    .sort((a, b) => a.position - b.position).map(n => n.id);
  await page.goto(`/p/${c.id}`);
  await b.row.click({ modifiers: ["Shift"] });
  await expect(selected).toHaveCount(2);
  await dragRow(page, b.row, a.row, "before");
  await expect.poll(order).toEqual([b.id, c.id, a.id]);
  const mod = await modKey(page);
  await page.keyboard.press(`${mod}+z`);
  await expect.poll(order).toEqual([a.id, b.id, c.id]);
  await page.keyboard.press(`${mod}+Shift+z`);
  await expect.poll(order).toEqual([b.id, c.id, a.id]);
  await expect(page).toHaveURL(pageRoute(c.id));
});

test("duplicate remaps page references, keeps owned uploads and rejects pasted private files atomically", async ({ user: page }) => {
  const { a, b, c } = await branch(page);
  const upload = async (pageId: string) => {
    const res = await page.request.post(`/api/uploads?pageId=${pageId}`, {
      multipart: { file: { name: "note.txt", mimeType: "text/plain", buffer: Buffer.from("Sample note") } }, failOnStatusCode: true,
    });
    return (await res.json()).url;
  };
  const write = async (id: string, url: string) => page.request.put(`/api/agent/pages/${id}/content`, {
    data: { blocks: [
      { type: "page", props: { pageId: b.id } },
      { type: "file", props: { name: "note.txt", url } },
      { type: "paragraph", content: [
        { type: "link", href: `/p/${b.id}/research?peek=${a.id}#details`, content: "See research" },
      ] },
    ] },
    failOnStatusCode: true,
  });
  const own = await upload(a.id);
  await write(a.id, own);
  const duplicate = (...ids: string[]) => page.request.post("/api/pages/bulk/duplicate", { data: { ids } });
  const res = await duplicate(a.id, b.id);
  expect(res.ok(), await res.text()).toBeTruthy();
  const { ids: [copy, target], undo } = await res.json();
  const content = await page.request.get(`/api/agent/pages/${copy}/content?format=blocks`, { failOnStatusCode: true });
  const { blocks } = await content.json();
  expect(blocks[0].props.pageId).toBe(target);
  expect(blocks[1].props.url).toBe(own);
  expect(blocks[2].content[0].href).toBe(`/p/${target}?peek=${copy}#details`);
  const sharing = await page.request.get(`/api/pages/${copy}/sharing`, { failOnStatusCode: true });
  expect((await sharing.json()).workspace).not.toHaveProperty("hideInSearch");
  await page.request.post(`/api/pages/bulk/${undo.action}`, { data: undo.body, failOnStatusCode: true });
  expect((await apiTree(page)).filter(p => [copy, target].includes(p.id))).toHaveLength(0);
  const privatePage = await apiPage(page, { title: uniq("Personal"), isPrivate: true });
  await write(c.id, await upload(privatePage.id));
  const before = await apiTree(page);
  expect((await duplicate(b.id, c.id)).status()).toBe(403);
  expect(await apiTree(page)).toEqual(before);
});

test("duplicate reads the live editor and undo refuses to trash an edited copy", async ({ user: page }) => {
  const { a, b } = await branch(page);
  const edit = async (id: string, text: string) => {
    await page.goto(`/p/${id}`);
    const ed = await editor(page);
    await ed.locator(".bn-inline-content").first().click();
    await page.keyboard.press((await modKey(page)) === "Meta" ? "Meta+ArrowRight" : "End");
    await page.keyboard.insertText(text);
    await expect.poll(async () => {
      const response = await page.request.get(`/api/agent/pages/${id}/content?format=blocks`, { failOnStatusCode: true });
      return response.text();
    }).toContain(text);
  };
  await edit(a.id, "Latest revision");
  const response = await page.request.post("/api/pages/bulk/duplicate", { data: { ids: [a.id, b.id] }, failOnStatusCode: true });
  const { ids, undo } = await response.json();
  await edit(ids[0], "Additional words");
  await expect(await editor(page)).toContainText("Latest revision");
  const refused = await page.request.post(`/api/pages/bulk/${undo.action}`, { data: undo.body });
  expect(refused.status()).toBe(409);
  expect((await apiTree(page)).filter(n => ids.includes(n.id))).toHaveLength(2);
});
