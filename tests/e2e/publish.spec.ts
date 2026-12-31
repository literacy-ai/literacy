// Publish to web: "Anyone on the web with link" in the Share menu; the app in visitor mode at the
// page's usual address for people who can't open it in the app; what the public copy shows and
// leaves out, sub-pages with their own sharing, unpublishing, the workspace switch, guests, the
// agent tools and the demo.
import type { Browser, Page } from "@playwright/test";
import { test, expect, signIn, pageErrors, apiPage, grantClipboard, watchErrors } from "./fixtures";

const port = () => Number(process.env.E2E_PORT ?? 3100);
const app = (path = "") => `http://localhost:${port()}${path}`;
let n = 0;
const tag = () => `${Date.now().toString(36).slice(-5)}${(n++).toString(36)}`;

async function person(browser: Browser, name: string) {
  const page = await signIn(browser, name);
  const me = (await (await page.request.get("/auth/me")).json()).user as { id: string; name: string; email: string };
  return { page, me };
}

async function setContent(page: Page, pageId: string, markdown: string) {
  const r = await page.request.put(`/api/agent/pages/${pageId}/content`, { data: { markdown } });
  expect(r.ok(), await r.text()).toBeTruthy();
}

/** A browser with no sign-in at all: what anyone on the internet sees. */
async function visitor(browser: Browser, options: Parameters<Browser["newContext"]>[0] = {}) {
  const context = await browser.newContext({ baseURL: app(), viewport: { width: 1280, height: 900 }, ...options });
  const page = await context.newPage();
  watchErrors(page);
  return page;
}

/** The address shows the page as visitors see it (not the app as usual) for this browser. The
 * public copy agrees: there when it does, and for signed-out browsers, gone when it doesn't. */
async function readOnly(page: Page, url: string) {
  const r = await page.request.get(url);
  expect(r.status()).toBe(200);
  const shown = r.headers()["x-literacy-published"] === "1";
  const id = /\/p\/([a-z0-9]{16})/.exec(url)![1];
  const signedOut = (await page.context().cookies()).length === 0;
  if (shown || signedOut) expect(!!(await publicCopy(page, id)), `public copy of ${url}`).toBe(shown);
  return shown;
}

/** The public copy of a page, as visitors' browsers get it: null when it isn't public. */
async function publicCopy(page: Page, id: string) {
  const r = await page.request.get(app(`/api/public/pages/${id}`));
  if (r.status() === 404) return null;
  expect(r.status(), await r.text()).toBe(200);
  return { text: await r.text(), headers: r.headers() };
}

const title = (page: Page) => page.locator(".lit-page-header textarea.lit-title");
const doc = (page: Page) => page.locator(".lit-main .lit-editor .bn-editor");

async function sharing(page: Page, pageId: string) {
  const r = await page.request.get(`/api/pages/${pageId}/sharing`);
  expect(r.ok(), await r.text()).toBeTruthy();
  return r.json();
}

test.describe("Publish to web", () => {
  test("publish a page and its sub-pages, read them signed out, then unpublish", async ({ browser }) => {
    const ada = await person(browser, `Ada ${tag()}`);
    const t = tag();
    const root = await apiPage(ada.page, { title: `Handbook ${t}` });
    const child = await apiPage(ada.page, { title: `Onboarding ${t}`, parentId: root.id });
    const locked = await apiPage(ada.page, { title: `Salaries ${t}`, parentId: root.id });
    const secret = await apiPage(ada.page, { title: `Secret plan ${t}` });
    // A sub-page someone locked down: its own sharing, so it stays private.
    expect((await ada.page.request.put(`/api/pages/${locked.id}/sharing/general`, { data: { level: "none" } })).ok()).toBeTruthy();
    // Then the handbook itself is private (only Ada), so its general access is one row.
    expect((await ada.page.request.put(`/api/pages/${root.id}/sharing/general`, { data: { level: "none" } })).ok()).toBeTruthy();
    const up = await ada.page.request.post(`/api/uploads?pageId=${root.id}`, {
      multipart: { file: { name: "dot.png", mimeType: "image/png", buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64") } },
    });
    expect(up.ok(), await up.text()).toBeTruthy();
    const image = (await up.json()).url as string;
    await setContent(ada.page, root.id, [
      "Welcome to the **handbook**.",
      "",
      "שלום, זה מדריך בעברית.",
      "",
      `See [${child.title}](/p/${child.id}) and [${secret.title}](/p/${secret.id}).`,
      "",
      `![A dot](${image})`,
      "",
      "- [x] Done item",
      "- [ ] Open item",
    ].join("\n"));

    // General access: the workspace's row, and "Anyone on the web with link" with No access / Can view.
    await ada.page.goto(`/p/${root.id}`);
    await ada.page.locator(".lit-topbar").getByRole("button", { name: "Share", exact: true }).click();
    const menu = ada.page.locator(".lit-popover.lit-share");
    await expect(menu.getByRole("tab")).toHaveText(["Share"]);
    await expect(menu.locator(".lit-share-general-who")).toHaveText("Only people invited");
    await menu.locator(".lit-share-general-who").click();
    const choices = ada.page.locator(".lit-share-menu .lit-share-option .lit-share-name");
    await expect(choices).toHaveText(["Only people invited", /^Everyone at /]);
    await ada.page.keyboard.press("Escape");
    const webLevel = menu.getByRole("button", { name: "Web access" });
    await expect(webLevel).toHaveText("No access");
    await expect(menu.locator(".lit-share-webnote")).toHaveCount(0);
    await webLevel.click();
    await expect(choices).toHaveText(["No access", "Can view"]);
    // Going public asks first. Cancel changes nothing.
    const confirm = ada.page.getByRole("alertdialog");
    await choices.filter({ hasText: "Can view" }).click();
    await expect(confirm).toContainText("Make this page public? Anyone with the link will be able to read this page and 1 sub-page, without signing in.");
    await confirm.getByRole("button", { name: "Cancel" }).click();
    await expect(confirm).toHaveCount(0);
    await expect(menu).toBeVisible();
    await expect(webLevel).toHaveText("No access");
    expect((await sharing(ada.page, root.id)).publish.published).toBeNull();
    const goPublic = async () => {
      await webLevel.click();
      await choices.filter({ hasText: "Can view" }).click();
      await confirm.getByRole("button", { name: "Make public" }).click();
      await expect(webLevel).toHaveText("Can view");
    };
    await goPublic();
    await expect(menu.locator(".lit-share-general-who")).toHaveText("Only people invited");
    await expect(menu.locator(".lit-share-webnote")).toHaveText("Anyone with the link can view this page and 1 sub-page, without signing in.");
    // The link is the page's usual one.
    const url = app(`/p/${root.id}`);
    expect((await sharing(ada.page, root.id)).publish.published.url).toBe(url);
    await grantClipboard(ada.page);
    await menu.getByRole("button", { name: "Copy link" }).click();
    const copied = await ada.page.evaluate(() => navigator.clipboard.readText());
    expect(copied.startsWith(`${url}/`) || copied === url, copied).toBe(true);
    // Ada can open it, so she still gets the app there.
    expect(await readOnly(ada.page, url)).toBe(false);

    // Anyone can read it, signed out: the app, drawing the page from its public copy.
    const v = await visitor(browser);
    const calls: string[] = [];
    v.on("request", (rq) => {
      const u = new URL(rq.url());
      if (/^\/(api|auth|collab|events)(\/|$)/.test(u.pathname)) calls.push(`${rq.method()} ${u.pathname}`);
    });
    const res = await v.goto(url);
    expect(res!.status()).toBe(200);
    expect(res!.headers()["x-robots-tag"]).toBe("noindex, nofollow");
    await expect(title(v)).toHaveValue(root.title);
    await expect(title(v)).toHaveAttribute("readonly", "");
    await expect(doc(v)).toContainText("Welcome to the handbook.");
    await expect(doc(v)).toHaveAttribute("contenteditable", "false");
    await expect(doc(v).locator('[data-content-type="paragraph"]', { hasText: "שלום" })).toHaveAttribute("dir", "auto");
    await expect(doc(v)).toContainText("Private page");
    await expect(doc(v).locator('[data-content-type="checkListItem"]').first()).toHaveAttribute("data-checked", "true");
    // Nothing that needs an account: no Share, comments, favorites, page menu or Add cover.
    await expect(v.locator(".lit-topbar .lit-topbar-right button")).toHaveCount(0);
    await expect(v.locator(".lit-header-controls")).toHaveCount(0);
    const copy = (await publicCopy(v, root.id))!;
    for (const hidden of [secret.title, secret.id, locked.title, locked.id, ada.me.email, ada.me.id]) expect(copy.text).not.toContain(hidden);
    expect(copy.headers["cache-control"]).toBe("no-store");
    // The image comes from the page's own file address, not /uploads (which needs sign-in).
    const img = doc(v).locator("img.bn-visual-media");
    await expect(img).toHaveAttribute("src", new RegExp(`^/p/${root.id}/f/[a-z0-9]{16}\\.png$`));
    const file = await v.request.get((await img.getAttribute("src"))!);
    expect(file.status(), await file.text()).toBe(200);
    expect(file.headers()["content-type"]).toBe("image/png");
    await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth)).toBe(1);

    // Sub-pages: in the sidebar and by link. The locked one isn't there or anywhere.
    await expect(v.locator(".lit-visitor .lit-sidebar .lit-tree-title")).toHaveText([root.title, child.title]);
    await doc(v).getByRole("link", { name: child.title }).click();
    await expect(title(v)).toHaveValue(child.title);
    await expect(v.locator(".lit-crumbs")).toContainText(root.title);
    await v.locator(".lit-visitor .lit-sidebar .lit-tree-item", { hasText: root.title }).click();
    await expect(title(v)).toHaveValue(root.title);
    expect(await readOnly(v, app(`/p/${locked.id}`))).toBe(false);
    expect(await readOnly(v, app(`/p/${secret.id}`))).toBe(false);
    expect(await publicCopy(v, locked.id)).toBeNull();
    expect(await publicCopy(v, secret.id)).toBeNull();
    // Visitors' browsers only ever ask for public copies (and the usual sign-in check on load).
    expect(calls.filter((c) => !/^GET \/api\/public\/pages\/[a-z0-9]{16}$/.test(c) && !["GET /auth/me", "GET /api/bootstrap", `GET /api/pages/${root.id}`].includes(c))).toEqual([]);
    // A page's other file addresses and the rest of the app stay behind sign-in.
    expect((await v.request.get(app(`/p/${secret.id}/f/${image.split("/").pop()}`))).status()).toBe(404);
    expect((await v.request.get(app(image))).status()).toBe(401);
    expect((await v.request.get(app("/api/bootstrap"))).status()).toBe(401);
    // The address with the page's title in it (as Copy link gives it) works too.
    expect(await readOnly(v, copied)).toBe(true);

    // Someone signed in who can't open the page sees it as visitors do, also when they get there
    // inside the app.
    const bob = await person(browser, `Bob ${tag()}`);
    expect(await readOnly(bob.page, url)).toBe(true);
    await bob.page.goto(url);
    await expect(doc(bob.page)).toContainText("Welcome to the handbook.");
    await expect(bob.page.locator(".lit-visitor")).toBeVisible();
    await bob.page.goto("/");
    await expect(bob.page.locator(".lit-sidebar .lit-workspace")).toBeVisible();
    await bob.page.evaluate((id) => window.dispatchEvent(new CustomEvent("literacy:navigate", { detail: { pageId: id } })), root.id);
    await expect(title(bob.page)).toHaveValue(root.title);
    await expect(doc(bob.page)).toContainText("Welcome to the handbook.");
    expect(pageErrors(bob.page)).toEqual([]);
    await bob.page.context().close();

    // Edits show up (the test server keeps no cache).
    await setContent(ada.page, root.id, "Second edition.");
    await v.goto(url);
    await expect(doc(v)).toHaveText("Second edition.");
    expect(pageErrors(v)).toEqual([]);

    // A sub-page knows it is public through its parent.
    const subInfo = await sharing(ada.page, child.id);
    expect(subInfo.publish.via).toEqual({ id: root.id, title: root.title, url: app(`/p/${child.id}`) });

    // No access: the link stops working at once.
    await webLevel.click();
    await choices.filter({ hasText: "No access" }).click();
    await expect(webLevel).toHaveText("No access");
    await expect(menu.locator(".lit-share-webnote")).toHaveCount(0);
    expect(await readOnly(v, url)).toBe(false);
    expect(await readOnly(v, app(`/p/${child.id}`))).toBe(false);

    // The two settings are independent: the workspace's access stays as it is either way.
    await menu.locator(".lit-share-general-who").click();
    await choices.filter({ hasText: /^Everyone at / }).click();
    await expect(menu.getByRole("button", { name: "General access level" })).toHaveText("Full access");
    await goPublic();
    await expect(menu.locator(".lit-share-general-who")).toHaveText(/^Everyone at /);
    const url2 = (await sharing(ada.page, root.id)).publish.published.url as string;
    expect(url2).toBe(url); // the page's address, as always
    expect(await readOnly(v, url2)).toBe(true);
    await menu.locator(".lit-share-general-who").click();
    await choices.filter({ hasText: "Only people invited" }).click();
    await expect(menu.locator(".lit-share-general-who")).toHaveText("Only people invited");
    await expect(webLevel).toHaveText("Can view");
    expect(await readOnly(v, url2)).toBe(true);
    await webLevel.click();
    await choices.filter({ hasText: "No access" }).click();
    await expect(webLevel).toHaveText("No access");
    expect(await readOnly(v, url2)).toBe(false);

    // A sub-page public through its parent: Can view, changed on the parent, not here.
    await goPublic();
    await ada.page.keyboard.press("Escape");
    await ada.page.goto(`/p/${child.id}`);
    await ada.page.locator(".lit-topbar").getByRole("button", { name: "Share", exact: true }).click();
    await expect(menu.locator(".lit-share-web .lit-share-level.lit-static")).toHaveText("Can view");
    await expect(webLevel).toHaveCount(0);
    await expect(menu.locator(".lit-share-webnote")).toContainText(`Shared with the web from ${root.title}.`);
    await v.context().close();
    expect(pageErrors(ada.page)).toEqual([]);
    await ada.page.context().close();
  });

  test("the public copy has only what is public: no people, comments, reminders, templates or private pages", async ({ browser }) => {
    const ada = await person(browser, `Ada ${tag()}`);
    const sam = await person(browser, `Sam ${tag()}`);
    const t = tag();
    const api = async (method: string, path: string, data?: unknown) => {
      const r = await ada.page.request.fetch(`/api/${path}`, { method, data });
      expect(r.ok(), `${method} ${path}: ${await r.text()}`).toBeTruthy();
      return r.json();
    };
    const root = await apiPage(ada.page, { title: `Site ${t}` });
    const hidden = await apiPage(ada.page, { title: `Hidden plans ${t}` });
    // A private database the public one relates to, with one row that is public on its own.
    const other = await apiPage(ada.page, { title: `Other db ${t}`, kind: "database" } as any);
    const privRow = await api("POST", "pages", { parentId: other.id, title: `Private target ${t}` });
    await api("PATCH", `databases/${other.id}`, { properties: [{ id: "title", name: "Name", type: "text" }, { id: "topic", name: "Topic", type: "text" }] });
    const pubRow = await api("POST", "pages", { parentId: other.id, title: `Public target ${t}`, props: { topic: "Shown topic" } });
    await api("PUT", `pages/${pubRow.id}/publish`, {});
    // A published page under a private one.
    const nested = await apiPage(ada.page, { title: `Nested ${t}`, parentId: hidden.id });
    await api("PUT", `pages/${nested.id}/publish`, {});
    const db = await apiPage(ada.page, { title: `Tasks ${t}`, parentId: root.id, kind: "database" } as any);
    await api("PATCH", `databases/${db.id}`, {
      properties: [
        { id: "title", name: "Name", type: "text" },
        { id: "owner", name: "Owner", type: "person" },
        { id: "made", name: "Made by", type: "created_by" },
        { id: "edited", name: "Edited by", type: "last_edited_by" },
        { id: "due", name: "Due", type: "date" },
        { id: "rel", name: "Related", type: "relation", relationDatabaseId: other.id },
        { id: "note", name: "Note", type: "text" },
      ],
      views: [
        { id: "v1", name: "By owner", type: "board", groupBy: "owner", hiddenGroups: [sam.me.id], filters: [{ propId: "owner", op: "contains", value: [ada.me.id] }], sorts: [{ propId: "made", dir: "asc" }], hidden: [], widths: {}, order: [] },
        { id: "v2", name: "Table", type: "table", filters: [{ propId: "rel", op: "contains", value: [privRow.id, pubRow.id] }], sorts: [], hidden: [], widths: {}, order: [] },
      ],
    });
    const row = await api("POST", "pages", { parentId: db.id, title: `Row ${t}`, props: {
      owner: [sam.me.id], due: { start: "2030-01-02", reminder: "1d", tz: "UTC", by: ada.me.id }, rel: [privRow.id, pubRow.id], note: "Visible note",
    } });
    const template = await api("POST", "pages", { parentId: db.id, title: `Template row ${t}`, isTemplate: true });
    const lockedRow = await api("POST", "pages", { parentId: db.id, title: `Locked row ${t}` });
    expect((await ada.page.request.put(`/api/pages/${lockedRow.id}/sharing/general`, { data: { level: "none" } })).ok()).toBeTruthy();
    await api("PUT", `agent/pages/${root.id}/content`, { blocks: [
      { type: "paragraph", content: ["Hi ", { type: "mention", props: { user: sam.me.id } }, " on ", { type: "dateMention", props: { date: "2030-01-02", time: "09:00", reminder: "0", tz: "Asia/Jerusalem", user: ada.me.id } }] },
      { type: "paragraph", content: [{ type: "pageMention", props: { pageId: hidden.id } }, " and ", { type: "link", href: `/p/${hidden.id}`, content: "a hidden link" }, " and ", { type: "link", href: "javascript:alert(1)", content: "bad link" }] },
      { type: "page", props: { pageId: other.id, display: "embedded" } },
      { type: "page", props: { pageId: db.id, display: "embedded", viewId: "v2" } },
    ] });
    const thread = await ada.page.request.post(`/api/pages/${root.id}/threads`, { data: { initialComment: { body: [{ type: "paragraph", content: [{ type: "text", text: `Secret comment ${t}`, styles: {} }] }] }, metadata: { pageLevel: true } } });
    expect(thread.ok(), await thread.text()).toBeTruthy();
    await api("PUT", `pages/${root.id}/publish`, {});

    const v = await visitor(browser);
    // The app only asks for pages it knows are public: never a stand-in or a private page.
    const misses: string[] = [];
    v.on("response", (r) => r.status() === 404 && new URL(r.url()).pathname.startsWith("/api/public/") && misses.push(r.url()));
    const copy = (await publicCopy(v, root.id))!;
    const data = JSON.parse(copy.text);
    // Nothing about people beyond a mentioned name: no account ids or emails.
    for (const secret of [ada.me.id, sam.me.id, ada.me.email, sam.me.email, hidden.id, hidden.title, privRow.id, privRow.title, template.title, lockedRow.title, other.id, other.title, `Secret comment ${t}`, "Asia/Jerusalem", "javascript:"]) {
      expect(copy.text, secret).not.toContain(secret);
    }
    expect(data.users).toEqual([{ id: "u1", name: sam.me.name }]);
    const tasks = data.databases[db.id];
    expect(tasks.schema.properties.map((p: any) => p.id)).toEqual(["title", "due", "rel", "note"]);
    expect(tasks.schema.tasks).toBeUndefined();
    const [board, table] = tasks.schema.views;
    expect(board).toMatchObject({ filters: [], sorts: [] });
    expect(board.groupBy).toBeUndefined();
    expect(board.hiddenGroups).toBeUndefined();
    expect(table.filters).toEqual([{ propId: "rel", op: "contains", value: [pubRow.id] }]);
    expect(tasks.rows.map((r: any) => r.title)).toEqual([row.title]);
    expect(tasks.rows[0]).toMatchObject({ createdBy: null, updatedBy: null, props: { due: { start: "2030-01-02" }, rel: [pubRow.id], note: "Visible note" } });
    expect(Object.keys(tasks.rows[0].props).sort()).toEqual(["due", "note", "rel"]);
    // The private database the relation points at goes by a stand-in id.
    const otherId = tasks.schema.properties.find((p: any) => p.id === "rel").relationDatabaseId;
    expect(otherId).toMatch(/^[a-z0-9]{16}$/);
    expect(Object.keys(data.relations)).toEqual([otherId]);
    expect(data.relations[otherId].map((r: any) => r.title)).toEqual([pubRow.title]);
    // The private database is not embedded; the private page shows as "Private page".
    expect(data.databases[other.id]).toBeUndefined();
    expect(JSON.stringify(data.blocks)).toContain("Private page");
    expect(data.blocks[0].content.find((c: any) => c.type === "dateMention").props).toEqual({ date: "2030-01-02", time: "09:00", reminder: "", tz: "", user: "" });
    // A visitor's session changes nothing: signed in, the answer is the same.
    expect((await publicCopy(ada.page, root.id))!.text).toBe(copy.text);
    expect((await publicCopy(v, other.id))).toBeNull();
    expect((await publicCopy(v, template.id))).toBeNull();
    expect((await publicCopy(v, lockedRow.id))).toBeNull();
    // A row published on its own: its values and properties, not its private database's views or id.
    const alone = await publicCopy(v, pubRow.id);
    for (const secret of [other.id, other.title, privRow.id, privRow.title]) expect(alone!.text, secret).not.toContain(secret);
    const aloneData = JSON.parse(alone!.text);
    expect(aloneData.page.databaseId).toBe(otherId);
    expect(aloneData.database).toMatchObject({ pageId: otherId, views: [] });
    // A page under a private page: no trace of its parent.
    const under = await publicCopy(v, nested.id);
    for (const secret of [hidden.id, hidden.title]) expect(under!.text, secret).not.toContain(secret);
    expect(JSON.parse(under!.text).page.parentId).toMatch(/^[a-z0-9]{16}$/);

    // In the app: the embedded table without the people columns; a row opens in the peek with
    // its public properties only, and no account actions.
    await v.goto(app(`/p/${root.id}`));
    await expect(doc(v).getByText(`@${sam.me.name}`)).toBeVisible();
    const embed = v.locator(".lit-db").first();
    await expect(embed.locator(".lit-db-th")).toContainText(["Name", "Due", "Related", "Note"]);
    await expect(embed).not.toContainText("Owner");
    await expect(embed.locator(".lit-db-relation")).toHaveText([pubRow.title]);
    await v.goto(app(`/p/${db.id}?p=${row.id}`));
    const peek = v.locator(".lit-db-peek");
    await expect(peek).toBeVisible();
    await expect(peek).toContainText("Visible note");
    await expect(peek).not.toContainText("Owner");
    await expect(peek.locator(".lit-page-peek-actions")).toHaveCount(0);
    // The row published alone and the nested page open in the app as well.
    await v.goto(app(`/p/${pubRow.id}`));
    await expect(title(v)).toHaveValue(pubRow.title);
    await expect(v.locator(".lit-main")).toContainText("Shown topic");
    await v.goto(app(`/p/${nested.id}`));
    await expect(title(v)).toHaveValue(nested.title);
    await expect(v.locator(".lit-crumbs")).not.toContainText(hidden.title);
    expect(misses).toEqual([]);
    expect(pageErrors(v)).toEqual([]);
    for (const p of [v, ada.page, sam.page]) await p.context().close();
  });

  test("visitors use the app's pages, databases and peeks without asking for anything private", async ({ browser }) => {
    const ada = await person(browser, `Ada ${tag()}`);
    const t = tag();
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
    const upload = async (pageId: string) => {
      const r = await ada.page.request.post(`/api/uploads?pageId=${pageId}`, { multipart: { file: { name: "dot.png", mimeType: "image/png", buffer: png } } });
      expect(r.ok(), await r.text()).toBeTruthy();
      return (await r.json()).url as string;
    };
    const api = async (method: string, path: string, data?: unknown) => {
      const r = await ada.page.request.fetch(`/api/${path}`, { method, data });
      expect(r.ok(), `${method} ${path}: ${await r.text()}`).toBeTruthy();
      return r.json();
    };
    const root = await apiPage(ada.page, { title: `Site ${t}` });
    const child = await apiPage(ada.page, { title: `Guide ${t}`, parentId: root.id });
    const db = await apiPage(ada.page, { title: `Goals ${t}`, parentId: root.id, kind: "database" } as any);
    await api("PATCH", `databases/${db.id}`, {
      properties: [
        { id: "title", name: "Name", type: "text" },
        { id: "status", name: "Status", type: "status", options: [{ id: "a", name: "Not started", color: "gray" }, { id: "b", name: "Done", color: "green" }] },
      ],
      views: [
        { id: "v1", name: "Table", type: "table", filters: [], sorts: [], hidden: [], widths: {}, order: [] },
        { id: "v2", name: "Board", type: "board", groupBy: "status", filters: [], sorts: [], hidden: [], widths: {}, order: [] },
      ],
    });
    const rows = [];
    for (const [name, status] of [["Be present", "a"], ["Date night", "b"], ["Talk it out", "a"]]) rows.push(await api("POST", "pages", { parentId: db.id, title: `${name} ${t}`, props: { status } }));
    await setContent(ada.page, rows[0].id, "Phones away at dinner.");
    // Uploaded icons: the page's own, a sub-page's, a row's and a callout's.
    await api("PATCH", `pages/${root.id}`, { icon: await upload(root.id) });
    await api("PATCH", `pages/${child.id}`, { icon: await upload(child.id) });
    await api("PATCH", `pages/${rows[1].id}`, { icon: await upload(rows[1].id) });
    const calloutIcon = await upload(root.id);
    await api("PUT", `agent/pages/${root.id}/content`, { blocks: [
      { type: "callout", props: { emoji: calloutIcon }, content: "Read me first." },
      { type: "paragraph", content: ["See ", { type: "pageMention", props: { pageId: child.id } }] },
      { type: "page", props: { pageId: db.id, display: "embedded", viewId: "v1" } },
    ] });
    await setContent(ada.page, child.id, "The guide.");
    await api("PUT", `pages/${root.id}/publish`, {});

    for (const scheme of ["light", "dark"] as const) {
      const v = await visitor(browser, { colorScheme: scheme });
      await v.addInitScript(() => {
        (window as any).refused = [];
        window.addEventListener("literacy:visitor-refused", (e) => (window as any).refused.push((e as CustomEvent).detail));
      });
      const settle = async () => {
        await expect(v.locator(".lit-toast")).toHaveCount(0);
        expect(await v.evaluate(() => (window as any).refused)).toEqual([]);
        expect(pageErrors(v)).toEqual([]);
      };
      await v.goto(app(`/p/${root.id}`));
      await expect(title(v)).toHaveValue(root.title);
      await expect(v.locator("html")).toHaveAttribute("data-theme", scheme);

      // Every uploaded icon is drawn from the page's public file address.
      const icons = [
        v.locator(".lit-visitor .lit-sidebar .lit-tree-item", { hasText: root.title }).locator("img"),
        v.locator(".lit-page-header img").first(),
        doc(v).locator(".lit-callout-icon img"),
        doc(v).locator(".lit-mention-icon img"),
        v.locator(".lit-db-tr", { hasText: rows[1].title }).locator("img"),
      ];
      for (const img of icons) {
        await expect(img).toHaveAttribute("src", /^\/p\/[a-z0-9]{16}\/f\/[a-z0-9]{16}\.png$/);
        await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth)).toBe(1);
      }

      // Database views, sort, filter and search, as for anyone who can only view.
      const embed = v.locator(".lit-db").first();
      await expect(embed.locator(".lit-db-tr")).toHaveCount(3);
      await embed.locator(".lit-db-tab", { hasText: "Board" }).click();
      await expect(embed.locator(".lit-db-card")).toHaveCount(3);
      await embed.locator(".lit-db-tab", { hasText: "Table" }).click();
      await expect(embed.locator(".lit-db-tr")).toHaveCount(3);
      await embed.getByRole("button", { name: "Search" }).click();
      await v.keyboard.type("Date");
      await expect(embed.locator(".lit-db-tr")).toHaveCount(1);
      await v.keyboard.press("Escape");
      await settle();

      // A row opens in the peek, with its content and no account actions; then as a full page.
      await v.goto(app(`/p/${db.id}?p=${rows[0].id}`));
      const peek = v.locator(".lit-db-peek");
      await expect(peek).toContainText("Phones away at dinner.");
      await expect(peek.locator(".lit-page-peek-actions")).toHaveCount(0);
      await peek.getByTitle("Open as full page").click();
      await expect(title(v)).toHaveValue(rows[0].title);
      await expect(doc(v)).toContainText("Phones away at dinner.");
      await expect(v.locator(".lit-crumbs")).toContainText(db.title);
      await settle();

      // Right-click and the app's shortcuts offer nothing that needs an account.
      await v.goto(app(`/p/${db.id}`));
      await v.locator(".lit-db-tr", { hasText: rows[2].title }).click({ button: "right" });
      await expect(v.locator(".lit-popover, .lit-menu").filter({ hasText: /Delete|Duplicate|Move to/ })).toHaveCount(0);
      await v.keyboard.press("Escape");
      await v.locator(".lit-visitor .lit-sidebar .lit-tree-item", { hasText: child.title }).click({ button: "right" });
      await expect(v.locator(".lit-popover, .lit-menu").filter({ hasText: /Delete|Duplicate|Move to/ })).toHaveCount(0);
      await v.keyboard.press("Escape");
      for (const combo of ["ControlOrMeta+k", "ControlOrMeta+p", "ControlOrMeta+Alt+n", "ControlOrMeta+Shift+l", "ControlOrMeta+/"]) {
        await v.keyboard.press(combo);
        await v.keyboard.press("Escape");
      }
      await settle();

      // Pages by sidebar, link and the browser's Back.
      await v.locator(".lit-visitor .lit-sidebar .lit-tree-item", { hasText: root.title }).click();
      await expect(title(v)).toHaveValue(root.title);
      await doc(v).getByText(child.title).click();
      await expect(title(v)).toHaveValue(child.title);
      await expect(doc(v)).toHaveText("The guide.");
      await v.goBack();
      await expect(title(v)).toHaveValue(root.title);
      await expect(doc(v)).toContainText("Read me first.");
      await settle();
      await v.context().close();
    }

    // Phones: the sidebar is a drawer that closes on the way to a page.
    const phone = await visitor(browser, { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    await phone.goto(app(`/p/${root.id}`));
    await expect(title(phone)).toHaveValue(root.title);
    await expect(phone.locator(".lit-visitor .lit-sidebar")).not.toBeInViewport();
    await phone.locator(".lit-topbar .lit-sidebar-toggle").click();
    await expect(phone.locator(".lit-visitor .lit-sidebar")).toBeInViewport();
    await phone.locator(".lit-visitor .lit-sidebar .lit-tree-item", { hasText: db.title }).click();
    await expect(title(phone)).toHaveValue(db.title);
    await expect(phone.locator(".lit-visitor .lit-sidebar")).not.toBeInViewport();
    await expect(phone.locator(".lit-db-tr")).toHaveCount(3);
    expect(pageErrors(phone)).toEqual([]);
    await phone.context().close();
    await ada.page.context().close();
  });

  test("a page draws at most 10 embedded databases; the rest are links", async ({ browser }) => {
    const ada = await person(browser, `Ada ${tag()}`);
    const root = await apiPage(ada.page, { title: `Many ${tag()}` });
    const dbs = [];
    for (let i = 0; i < 12; i++) dbs.push(await apiPage(ada.page, { title: `Db ${i} ${tag()}`, parentId: root.id, kind: "database" } as any));
    const r = await ada.page.request.put(`/api/agent/pages/${root.id}/content`, { data: { blocks: dbs.map((d) => ({ type: "page", props: { pageId: d.id, display: "embedded" } })) } });
    expect(r.ok(), await r.text()).toBeTruthy();
    expect((await ada.page.request.put(`/api/pages/${root.id}/publish`, { data: {} })).ok()).toBeTruthy();
    const v = await visitor(browser);
    const data = JSON.parse((await publicCopy(v, root.id))!.text);
    expect(Object.keys(data.databases)).toHaveLength(10);
    expect(data.blocks.map((b: any) => b.props.display)).toEqual([...Array(10).fill("embedded"), "link", "link"]);
    await v.goto(app(`/p/${root.id}`));
    await expect(v.locator(".lit-main .lit-db")).toHaveCount(10);
    expect(pageErrors(v)).toEqual([]);
    await v.context().close();
    await ada.page.context().close();
  });

  test("the page count leaves out database rows", async ({ browser }) => {
    const ada = await person(browser, `Ada ${tag()}`);
    const root = await apiPage(ada.page, { title: `Weekly ${tag()}` });
    const db = await apiPage(ada.page, { title: `Goals ${tag()}`, parentId: root.id, kind: "database" } as any);
    for (const title of ["One", "Two", "Three"]) await apiPage(ada.page, { title, parentId: db.id });
    const doc = await apiPage(ada.page, { title: `Notes ${tag()}`, parentId: root.id });
    await apiPage(ada.page, { title: `Deeper ${tag()}`, parentId: doc.id });
    // The database and the two pages; not the three rows.
    expect((await sharing(ada.page, root.id)).publish.pages).toBe(4);
    await ada.page.goto(`/p/${root.id}`);
    await ada.page.locator(".lit-topbar").getByRole("button", { name: "Share", exact: true }).click();
    const menu = ada.page.locator(".lit-popover.lit-share");
    await menu.getByRole("button", { name: "Web access" }).click();
    await ada.page.locator(".lit-share-menu .lit-share-option .lit-share-name").filter({ hasText: "Can view" }).click();
    await expect(ada.page.getByRole("alertdialog")).toContainText("read this page and 3 sub-pages, without signing in.");
  });

  test("never listed by search engines; trash, the workspace switch, guests and agents", async ({ browser }) => {
    const owner = await person(browser, `Olive ${tag()}`);
    const t = tag();
    const page = await apiPage(owner.page, { title: `Notes ${t}` });
    const put = (body: object, who = owner.page) => who.request.put(`/api/pages/${page.id}/publish`, { data: body });
    let r = await put({});
    expect(r.ok(), await r.text()).toBeTruthy();
    const url = (await r.json()).publish.published.url as string;
    // Every public page asks search engines not to list it; there is no setting.
    const v = await visitor(browser);
    const res = await v.goto(url);
    expect(res!.headers()["x-robots-tag"]).toBe("noindex, nofollow");
    await expect(v.locator('meta[name="robots"]')).toHaveAttribute("content", "noindex, nofollow");
    expect((await put({ indexable: true })).ok()).toBeTruthy();
    expect((await v.goto(url))!.headers()["x-robots-tag"]).toBe("noindex, nofollow");

    // Trashed: gone. Restored: back.
    expect((await owner.page.request.delete(`/api/pages/${page.id}`)).ok()).toBeTruthy();
    expect(await readOnly(v, url)).toBe(false);
    expect((await owner.page.request.post(`/api/pages/${page.id}/restore`)).ok()).toBeTruthy();
    expect(await readOnly(v, url)).toBe(true);

    // A guest with full access can't publish, but can unpublish.
    const email = `guest-${t}@outside.test`;
    expect((await owner.page.request.post(`/api/pages/${page.id}/sharing/invite`, { data: { people: [{ email }], level: "full" } })).ok()).toBeTruthy();
    const guest = await person(browser, email);
    const other = await apiPage(owner.page, { title: `Other ${t}` });
    expect((await owner.page.request.post(`/api/pages/${other.id}/sharing/invite`, { data: { people: [{ email }], level: "full" } })).ok()).toBeTruthy();
    r = await guest.page.request.put(`/api/pages/${other.id}/publish`, { data: {} });
    expect(r.status()).toBe(403);
    expect((await r.json()).error).toBe("Guests can't publish pages.");
    // People with less than full access can't do either.
    const member = await person(browser, `Max ${tag()}`);
    expect((await owner.page.request.put(`/api/pages/${page.id}/sharing/general`, { data: { level: "view" } })).ok()).toBeTruthy();
    expect((await member.page.request.delete(`/api/pages/${page.id}/publish`)).status()).toBe(403);
    expect(await readOnly(v, url)).toBe(true);

    // Agents: the same rules through publish_page / unpublish_page routes.
    r = await owner.page.request.delete(`/api/agent/pages/${page.id}/publish`);
    expect(r.ok(), await r.text()).toBeTruthy();
    expect((await r.json()).published.public).toBe(false);
    expect(await readOnly(v, url)).toBe(false);
    r = await owner.page.request.put(`/api/agent/pages/${page.id}/publish`, { data: {} });
    expect(r.ok(), await r.text()).toBeTruthy();
    const again = (await r.json()).published;
    expect(again).toMatchObject({ public: true, pages: 1 });
    expect(again).not.toHaveProperty("searchEngines");
    expect(again.url).toBe(url);

    // An owner turns publishing off: everything in the workspace is unpublished, and stays so when
    // turned on again. (In a workspace of their own: the shared test workspace has another owner.)
    const side = await (await owner.page.request.post("/api/workspaces", { data: { name: `Side ${t}` } })).json();
    const inSide = { "x-workspace": side.id };
    const sidePage = await (await owner.page.request.post("/api/pages", { data: { title: `Side page ${t}` }, headers: inSide })).json();
    r = await owner.page.request.put(`/api/pages/${sidePage.id}/publish`, { data: {}, headers: inSide });
    expect(r.ok(), await r.text()).toBeTruthy();
    const sideUrl = (await r.json()).publish.published.url as string;
    expect(await readOnly(v, sideUrl)).toBe(true);
    r = await owner.page.request.patch(`/api/workspaces/${side.id}`, { data: { publishing: false } });
    expect(r.ok(), await r.text()).toBeTruthy();
    expect((await r.json()).publishing).toBe(false);
    expect(await readOnly(v, sideUrl)).toBe(false);
    const off = await owner.page.request.put(`/api/pages/${sidePage.id}/publish`, { data: {}, headers: inSide });
    expect(off.status()).toBe(403);
    expect((await off.json()).error).toBe("An owner turned off publishing for this workspace.");
    expect((await owner.page.request.patch(`/api/workspaces/${side.id}`, { data: { publishing: true } })).ok()).toBeTruthy();
    expect(await readOnly(v, sideUrl)).toBe(false);
    // Other workspaces are untouched, and members can't change the switch.
    expect(await readOnly(v, again.url)).toBe(true);
    const ws = (await (await member.page.request.get("/api/bootstrap")).json()).workspace.id as string;
    expect((await member.page.request.patch(`/api/workspaces/${ws}`, { data: { publishing: false } })).status()).toBe(403);
    await v.context().close();
    for (const p of [owner.page, guest.page, member.page]) await p.context().close();
  });

  test("the demo never publishes", async ({ browser }) => {
    const demo = `http://localhost:${port() + 1}`;
    const context = await browser.newContext({ baseURL: demo });
    const page = await context.newPage();
    const start = await page.request.post("/auth/demo");
    expect(start.ok(), await start.text()).toBeTruthy();
    const boot = await (await page.request.get("/api/bootstrap")).json();
    const id = boot.tree[0].id as string;
    expect((await sharing(page, id)).publish).toBeNull();
    expect((await page.request.put(`/api/pages/${id}/publish`, { data: {} })).status()).not.toBe(200);
    // Signed out, its pages are never public.
    const anon = await browser.newContext();
    expect((await anon.request.get(`${demo}/p/${id}`)).headers()["x-literacy-published"]).toBeUndefined();
    expect((await anon.request.get(`${demo}/api/public/pages/${id}`)).status()).toBe(404);
    await anon.close();
    await context.close();
  });
});
