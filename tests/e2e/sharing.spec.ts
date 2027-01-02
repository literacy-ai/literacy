import { pageHref } from "../../shared/pageUrl";
// Per-page sharing: the Share menu, levels (Full access, Can edit, Can comment,
// Can view), inheritance down the tree, general access for the workspace, guests invited
// by email, and enforcement everywhere (REST, live collaboration, events, MCP), with
// several people in separate browsers.
import type { Browser, Locator, Page } from "@playwright/test";
import { test, expect, signIn, pageErrors, apiPage, sidebarSection, treeItem, docText, openPageMenu, modKey, grantClipboard } from "./fixtures";
import { connect, createToken, toolCaller } from "../agent/mcp-tools";
import { yConnect, yText, yAppendParagraph, yForgeThread, sleep, THREADS_MAP } from "./yclient";

const base = () => `http://localhost:${process.env.E2E_PORT ?? 3100}`;

type Me = { id: string; name: string; email: string };
let n = 0;
const tag = () => `${Date.now().toString(36).slice(-5)}${(n++).toString(36)}`;

/** Someone signed in in their own browser. `login` is a name or an email (guests). */
async function person(browser: Browser, first: string, login?: string) {
  const name = login ?? `${first} ${tag()}`;
  const page = await signIn(browser, name);
  const me = (await (await page.request.get("/auth/me")).json()).user as Me;
  const cookie = (await page.context().cookies()).map((c) => `${c.name}=${c.value}`).join("; ");
  return { page, me, name: me.name, cookie };
}
type Person = Awaited<ReturnType<typeof person>>;

async function closeAll(...people: Person[]) {
  for (const p of people) expect(pageErrors(p.page), `browser errors for ${p.name}`).toEqual([]);
  for (const p of people) await p.page.context().close();
}

/** Share through the API (setup). */
async function invite(by: Person, pageId: string, people: ({ userId: string } | { email: string })[], level: string) {
  const r = await by.page.request.post(`/api/pages/${pageId}/sharing/invite`, { data: { people, level } });
  expect(r.ok(), await r.text()).toBeTruthy();
  return r.json();
}

/** The person's level on a page, or null when they cannot open it. */
async function levelOf(who: Person, pageId: string) {
  const r = await who.page.request.get(`/api/pages/${pageId}/access`);
  if (r.status() === 404) return null;
  expect(r.ok(), await r.text()).toBeTruthy();
  return (await r.json()).level as string;
}

async function setContent(who: Person, pageId: string, markdown: string) {
  const r = await who.page.request.put(`/api/agent/pages/${pageId}/content`, { data: { markdown } });
  expect(r.ok(), await r.text()).toBeTruthy();
}

async function pageText(who: Person, pageId: string) {
  const r = await who.page.request.get(`/api/pages/${pageId}/markdown`);
  expect(r.ok(), await r.text()).toBeTruthy();
  return r.text();
}

async function openShare(page: Page) {
  await page.locator(".lit-topbar").getByRole("button", { name: "Share", exact: true }).click();
  const menu = page.locator(".lit-popover.lit-share");
  await expect(menu.locator(".lit-share-general")).toBeVisible();
  return menu;
}

/** Pick an option in the level menu that is open (Full access, Can edit, ..., Remove). */
async function pick(page: Page, label: string) {
  const menu = page.locator(".lit-popover.lit-share-menu").last();
  await menu.locator(".lit-menu-item", { hasText: label }).first().click();
  await expect(menu).toBeHidden();
}

/** Changing access that comes from a parent page asks first ("Change and unlink"). */
async function confirmUnlink(page: Page, parent: string) {
  const dialog = page.locator(".lit-popover.lit-share-confirm");
  await expect(dialog).toContainText("Change access on this page?");
  await expect(dialog).toContainText(parent);
  await dialog.getByRole("button", { name: "Change and unlink" }).click();
  await expect(dialog).toHaveCount(0);
}

const personRow = (menu: Locator, name: string) => menu.locator(".lit-share-list .lit-share-row", { hasText: name });

/** The page's editor once synced (the first one: comment composers are editors too). */
const readyEditor = (page: Page) => page.locator(".lit-editor:not(.lit-loading) .bn-editor").first();

test.describe("sharing", () => {

  test("Share menu: invite a member, change their level step by step, remove them @smoke", async ({ browser }) => {
    const ada = await person(browser, "Ada");
    const bob = await person(browser, "Bob");
    const p = await apiPage(ada.page, { title: `Plans ${tag()}`, isPrivate: true });
    await setContent(ada, p.id, "Quarterly plans for review.");
    await ada.page.goto(`/p/${p.id}`);
    await expect(treeItem(ada.page, p.title, "Private")).toBeVisible();

    // Only Ada has access; nobody else in the workspace.
    let menu = await openShare(ada.page);
    await expect(menu.locator(".lit-share-list .lit-share-row")).toHaveCount(1);
    await expect(personRow(menu, ada.name)).toContainText("(You)");
    await expect(personRow(menu, ada.name).locator(".lit-share-level")).toHaveText("Full access");
    await expect(menu.locator(".lit-share-general")).toContainText("Only people invited");
    await expect(menu.getByRole("button", { name: "Copy link" })).toBeVisible();

    // Invite Bob by name, as Can view.
    await menu.getByLabel("Invite people").fill(bob.name);
    await menu.locator(".lit-share-suggest-item", { hasText: bob.name }).click();
    await expect(menu.locator(".lit-share-chip")).toHaveText(bob.name);
    await menu.locator(".lit-share-invite-level").click();
    await pick(ada.page, "Can view");
    await expect(menu.locator(".lit-share-invite-level")).toHaveText("Can view");
    await menu.locator(".lit-share-invite-btn").click();
    const bobRow = personRow(menu, bob.name);
    await expect(bobRow.locator(".lit-share-level")).toHaveText("Can view");
    await expect(bobRow).toContainText(bob.me.email);
    await expect(menu.locator(".lit-share-chip")).toHaveCount(0);
    // Shared with someone: the page moves from Private to Shared for Ada too.
    await expect(treeItem(ada.page, p.title, "Shared")).toBeVisible();

    // Bob: the page shows up live under Shared, read only.
    await expect(treeItem(bob.page, p.title, "Shared")).toBeVisible();
    await treeItem(bob.page, p.title, "Shared").click();
    await expect(bob.page.locator(".lit-topbar .lit-access-chip")).toHaveText("View only");
    await expect(readyEditor(bob.page)).toContainText("Quarterly plans for review.");
    await expect(readyEditor(bob.page)).toHaveAttribute("contenteditable", "false");
    await expect(bob.page.locator(".lit-title")).toHaveAttribute("readonly", "");
    await expect(bob.page.locator(".lit-header-controls")).toHaveCount(0);
    expect((await bob.page.request.patch(`/api/pages/${p.id}`, { data: { title: "Hacked" } })).status()).toBe(403);
    // His Share menu lists people but cannot change anything.
    let bobMenu = await openShare(bob.page);
    await expect(bobMenu.getByLabel("Invite people")).toHaveCount(0);
    await expect(bobMenu).toContainText("Only people with full access can invite others.");
    await expect(bobMenu.locator("button.lit-share-level")).toHaveCount(0);
    await bob.page.keyboard.press("Escape");
    // Page menu: no actions that change the page.
    let pm = await openPageMenu(bob.page);
    await expect(pm.locator(".lit-menu-item", { hasText: "Copy link" })).toBeVisible();
    for (const hidden of ["Move to", "Move to Trash", "Version history", "Save as template", "Lock page", "Duplicate", "More"]) {
      await expect(pm.locator(".lit-menu-item", { hasText: new RegExp(`^${hidden}`) })).toHaveCount(0);
    }
    await pm.getByPlaceholder("Search actions…").fill("template");
    await expect(pm.getByRole("status")).toHaveText("No matching actions");
    await bob.page.keyboard.press("Escape");

    // Can comment: Bob comments on text, but the text itself stays read only.
    await bobRow.locator(".lit-share-level").click();
    await pick(ada.page, "Can comment");
    await expect(bobRow.locator(".lit-share-level")).toHaveText("Can comment");
    await expect(bob.page.locator(".lit-topbar .lit-access-chip")).toHaveText("Can comment");
    const ed = readyEditor(bob.page);
    await expect(ed).toHaveAttribute("contenteditable", "false");
    await ed.getByText("Quarterly plans").dblclick();
    await bob.page.locator(".bn-formatting-toolbar [data-test='addcomment'], .bn-formatting-toolbar button[aria-label*='omment']").first().click();
    await bob.page.keyboard.type("Can we move this to Q3?");
    await bob.page.getByRole("button", { name: "Send" }).click();
    await expect
      .poll(async () => {
        const c = await (await ada.page.request.get(`/api/agent/pages/${p.id}/comments`)).json();
        return c.threads.map((t: any) => ({ text: t.comments[0].text, author: t.comments[0].author, anchored: !!t.anchor }));
      })
      .toEqual([{ text: "Can we move this to Q3?", author: bob.name, anchored: true }]);
    expect(await pageText(ada, p.id)).toContain("Quarterly plans for review.");
    await expect(ed).toHaveAttribute("contenteditable", "false");
    await bob.page.keyboard.press("Escape");

    // Can edit: Bob's editor turns editable and his typing reaches Ada.
    await bobRow.locator(".lit-share-level").click();
    await pick(ada.page, "Can edit");
    await expect(bob.page.locator(".lit-topbar .lit-access-chip")).toHaveCount(0);
    const edit = readyEditor(bob.page);
    await expect(edit).toHaveAttribute("contenteditable", "true");
    await edit.getByText("for review.").click();
    await bob.page.keyboard.press("End");
    await bob.page.keyboard.type(" Bob was here.");
    await expect.poll(() => pageText(ada, p.id), { timeout: 15_000 }).toContain("Bob was here.");
    // Can edit is not enough to share, lock, move or delete.
    pm = await openPageMenu(bob.page);
    await expect(pm.locator(".lit-menu-item", { hasText: "Version history" })).toBeVisible();
    for (const hidden of ["Move to", "Move to Trash", "Lock page"]) {
      await expect(pm.locator(".lit-menu-item", { hasText: new RegExp(`^${hidden}`) })).toHaveCount(0);
    }
    await bob.page.keyboard.press("Escape");
    expect((await bob.page.request.delete(`/api/pages/${p.id}`)).status()).toBe(403);

    // Full access: Bob can invite too.
    await bobRow.locator(".lit-share-level").click();
    await pick(ada.page, "Full access");
    await expect.poll(() => levelOf(bob, p.id)).toBe("full");
    bobMenu = await openShare(bob.page);
    await expect(bobMenu.getByLabel("Invite people")).toBeVisible();
    await bob.page.keyboard.press("Escape");

    // Remove: gone from Bob's sidebar, and the open page closes.
    await bobRow.locator(".lit-share-level").click();
    await pick(ada.page, "Remove");
    await expect(bobRow).toHaveCount(0);
    await expect(treeItem(bob.page, p.title)).toHaveCount(0);
    await expect(bob.page.locator(".lit-notfound")).toBeVisible();
    expect(await levelOf(bob, p.id)).toBeNull();
    // Nobody else has it: back to Private for Ada.
    await expect(treeItem(ada.page, p.title, "Private")).toBeVisible();
    await closeAll(ada, bob);
  });

  test("a guest invited by email signs in and sees only what was shared with them @smoke", async ({ browser }) => {
    const ada = await person(browser, "Ada");
    const email = `guest-${tag()}@example.com`;
    const p = await apiPage(ada.page, { title: `Client brief ${tag()}`, isPrivate: true });
    await setContent(ada, p.id, "Scope and timeline.");
    const team = await apiPage(ada.page, { title: `Team only ${tag()}` });
    await ada.page.goto(`/p/${p.id}`);

    // Invite an email nobody uses yet: it waits until they sign in.
    let menu = await openShare(ada.page);
    await expect(menu).toContainText("Literacy doesn’t send email. This link works only on this device.");
    await grantClipboard(ada.page);
    const field = menu.getByLabel("Invite people");
    await field.fill(email);
    await expect(menu.locator(".lit-share-suggest-item")).toContainText(`Invite ${email}`);
    await field.press("Enter");
    await expect(menu.locator(".lit-share-chip")).toHaveText(email);
    await expect(menu.locator(".lit-share-invite-level")).toHaveText("Can edit");
    await menu.locator(".lit-share-invite-btn").click();
    const row = personRow(menu, email);
    await expect(row).toContainText("Invited, hasn't signed in yet");
    await expect(row.locator(".lit-share-level")).toHaveText("Can edit");
    const notice = ada.page.locator(".lit-toast", { hasText: "No email sent" });
    await notice.getByRole("button", { name: "Copy page link" }).click();
    await expect(ada.page.locator(".lit-toast", { hasText: "Copied page link to clipboard" })).toBeVisible();
    expect(await ada.page.evaluate(() => navigator.clipboard.readText())).toBe(`${base()}${pageHref(p.id, p.title)}`);

    // The guest signs in with that email.
    const guest = await person(browser, "", email);
    expect(guest.me.email).toBe(email);
    const boot = await (await guest.page.request.get("/api/bootstrap")).json();
    expect(boot.role).toBe("guest");
    expect(boot.tree.map((t: any) => t.id)).toEqual([p.id]);
    await expect(treeItem(guest.page, p.title, "Shared")).toBeVisible();
    // The invite waited in the Inbox for their first sign-in.
    const { items } = await (await guest.page.request.get("/api/inbox")).json();
    expect(items.map((i: any) => [i.type, i.page.id])).toEqual([["shared", p.id]]);
    // An unknown level shares nothing.
    const bad = await ada.page.request.post(`/api/pages/${team.id}/sharing/invite`, { data: { people: [{ userId: guest.me.id }], level: "nope" } });
    expect(bad.status()).toBe(400);
    await expect(sidebarSection(guest.page, "Private")).toHaveCount(0);
    await expect(sidebarSection(guest.page, "Workspace")).toHaveCount(0);
    const sidebar = guest.page.locator(".lit-sidebar");
    for (const hidden of ["New page", "Templates", "Import"]) await expect(sidebar.getByText(hidden, { exact: true })).toHaveCount(0);

    // Nothing else: workspace pages, search, people, top-level pages, uploads outside the page.
    expect((await guest.page.request.get(`/api/pages/${team.id}`)).status()).toBe(404);
    const found = await (await guest.page.request.get(`/api/search?q=${encodeURIComponent(team.title)}`)).json();
    expect(found).toEqual([]);
    expect(await (await guest.page.request.get("/api/sharing/people?q=a")).json()).toEqual([]);
    const top = await guest.page.request.post("/api/pages", { data: { title: "Mine" } });
    expect(top.status()).toBe(403);
    expect((await top.json()).error).toMatch(/Guests can't add top-level pages/);
    const upload = await guest.page.request.post("/api/uploads", { multipart: { file: { name: "a.txt", mimeType: "text/plain", buffer: Buffer.from("hi") } } });
    expect(upload.status()).toBe(403);
    const inPage = await guest.page.request.post(`/api/uploads?pageId=${p.id}`, {
      multipart: { file: { name: "a.txt", mimeType: "text/plain", buffer: Buffer.from("hi") } },
    });
    expect(inPage.ok(), await inPage.text()).toBeTruthy();
    // Other people's addresses stay hidden from a guest.
    const users = await (await guest.page.request.get("/api/users")).json();
    expect(users.find((u: any) => u.id === ada.me.id).email).toBe("");

    // Can edit: the guest writes on the page and adds a sub-page inside it.
    await treeItem(guest.page, p.title, "Shared").click();
    const ed = readyEditor(guest.page);
    await expect(ed).toHaveAttribute("contenteditable", "true");
    await ed.getByText("Scope and timeline.").click();
    await guest.page.keyboard.press("End");
    await guest.page.keyboard.type(" Agreed.");
    await expect.poll(() => pageText(ada, p.id), { timeout: 15_000 }).toContain("Agreed.");
    const sub = await guest.page.request.post("/api/pages", { data: { title: "Guest notes", parentId: p.id } });
    expect(sub.ok(), await sub.text()).toBeTruthy();

    // Ada sees who they are now: a guest, by name.
    await ada.page.reload();
    menu = await openShare(ada.page);
    const guestRow = personRow(menu, guest.name);
    await expect(guestRow.locator(".lit-share-tag")).toHaveText("Guest");
    await expect(guestRow).not.toContainText("Invited, hasn't signed in yet");
    await closeAll(ada, guest);
  });

  test("access is inherited by sub-pages, can be raised or removed on a sub-page, and shows where it comes from", async ({ browser }) => {
    const ada = await person(browser, "Ada");
    const bob = await person(browser, "Bob");
    const cleo = await person(browser, "Cleo");
    const root = await apiPage(ada.page, { title: `Handbook ${tag()}`, isPrivate: true });
    const sub = await apiPage(ada.page, { title: `Onboarding ${tag()}`, parentId: root.id });
    const leaf = await apiPage(ada.page, { title: `Day one ${tag()}`, parentId: sub.id });
    await invite(ada, root.id, [{ userId: bob.me.id }], "view");
    for (const id of [root.id, sub.id, leaf.id]) expect(await levelOf(bob, id)).toBe("view");

    // The sub-page's Share menu says where Bob's access comes from.
    await ada.page.goto(`/p/${sub.id}`);
    let menu = await openShare(ada.page);
    const bobRow = personRow(menu, bob.name);
    await expect(bobRow).toContainText(`From ${root.title}`);
    await expect(bobRow.locator(".lit-share-level")).toHaveText("Can view");
    // More access on the sub-page only.
    await bobRow.locator(".lit-share-level").click();
    await pick(ada.page, "Can edit");
    // Inherited access: Ask before the page stops following its parent. Cancel changes nothing.
    const dialog = ada.page.locator(".lit-popover.lit-share-confirm");
    await expect(dialog.getByRole("button")).toHaveText(["Cancel", "Change and unlink"]);
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(bobRow.locator(".lit-share-level")).toHaveText("Can view");
    expect(await levelOf(bob, sub.id)).toBe("view");
    await bobRow.locator(".lit-share-level").click();
    await pick(ada.page, "Can edit");
    await confirmUnlink(ada.page, root.title);
    await expect(bobRow.locator(".lit-share-level")).toHaveText("Can edit");
    await expect(menu).toContainText("Sharing is unlinked");
    await expect(bobRow).not.toContainText("From ");
    // Access set on this page changes without a question.
    await bobRow.locator(".lit-share-level").click();
    await pick(ada.page, "Can comment");
    await expect(bobRow.locator(".lit-share-level")).toHaveText("Can comment");
    await expect(dialog).toHaveCount(0);
    await bobRow.locator(".lit-share-level").click();
    await pick(ada.page, "Can edit");
    await expect(bobRow.locator(".lit-share-level")).toHaveText("Can edit");
    expect(await levelOf(bob, root.id)).toBe("view");
    expect(await levelOf(bob, sub.id)).toBe("edit");
    expect(await levelOf(bob, leaf.id)).toBe("edit");
    await ada.page.keyboard.press("Escape");

    // Remove inherited access on the leaf.
    await ada.page.goto(`/p/${leaf.id}`);
    menu = await openShare(ada.page);
    await expect(personRow(menu, bob.name)).toContainText(`From ${sub.title}`);
    await personRow(menu, bob.name).locator(".lit-share-level").click();
    await pick(ada.page, "Remove");
    await confirmUnlink(ada.page, sub.title);
    await expect(personRow(menu, bob.name)).toHaveCount(0);
    expect(await levelOf(bob, leaf.id)).toBeNull();
    expect(await levelOf(bob, sub.id)).toBe("edit");
    await ada.page.keyboard.press("Escape");

    // Bob's sidebar: the root under Shared, the sub-page inside it, no leaf.
    await bob.page.goto(`/p/${sub.id}`);
    await expect(treeItem(bob.page, root.title, "Shared")).toBeVisible();
    await expect(treeItem(bob.page, sub.title, "Shared")).toBeVisible();
    await expect(treeItem(bob.page, leaf.title)).toHaveCount(0);
    // Edit on the sub-page, view on the root: "+" (add inside) only where he can edit.
    await treeItem(bob.page, sub.title).hover();
    await expect(treeItem(bob.page, sub.title).locator("[title='Add a page inside']")).toBeVisible();
    await treeItem(bob.page, root.title).hover();
    await expect(treeItem(bob.page, root.title).locator("[title='Add a page inside']")).toHaveCount(0);
    expect((await bob.page.request.post("/api/pages", { data: { title: "x", parentId: root.id } })).status()).toBe(403);
    expect((await bob.page.request.post("/api/pages", { data: { title: "x", parentId: sub.id } })).ok()).toBeTruthy();

    // Cleo gets only the sub-page: it sits at the top of her Shared section, and nothing
    // names the parent she cannot open.
    await invite(ada, sub.id, [{ userId: cleo.me.id }], "comment");
    await expect(treeItem(cleo.page, sub.title, "Shared")).toBeVisible();
    const tree = await (await cleo.page.request.get("/api/tree")).json();
    expect(tree.some((t: any) => t.id === root.id)).toBe(false);
    const detail = await (await cleo.page.request.get(`/api/pages/${sub.id}`)).json();
    expect(detail.ancestors).toEqual([]);
    expect(detail.access).toBe("comment");
    await cleo.page.goto(`/p/${sub.id}`);
    await expect(cleo.page.locator(".lit-crumbs")).not.toContainText(root.title);
    menu = await openShare(cleo.page);
    await expect(personRow(menu, ada.name)).not.toContainText("From ");
    await expect(menu).not.toContainText(root.title);
    const results = await (await cleo.page.request.get(`/api/search?q=${encodeURIComponent(sub.title)}`)).json();
    expect(results.map((r: any) => [r.id, r.path])).toEqual([[sub.id, ""]]);
    await closeAll(ada, bob, cleo);
  });

  test("unlink keeps current grants, stops later parent changes and still protects descendants", async ({ browser }) => {
    const a = await person(browser, "Owner");
    const b = await person(browser, "Editor");
    const c = await person(browser, "Later");
    const parent = await apiPage(a.page, { title: `Parent ${tag()}`, isPrivate: true });
    const child = await apiPage(a.page, { title: `Independent ${tag()}`, parentId: parent.id });
    const leaf = await apiPage(a.page, { title: `Child ${tag()}`, parentId: child.id });
    const sibling = await apiPage(a.page, { title: `Sibling ${tag()}`, parentId: parent.id });
    const email = `pending-${tag()}@example.com`;
    await invite(a, parent.id, [{ userId: b.me.id }, { email }], "view");
    await a.page.goto(`/p/${child.id}`);
    const menu = await openShare(a.page);
    await personRow(menu, b.name).locator(".lit-share-level").click();
    await pick(a.page, "Can edit");
    await confirmUnlink(a.page, parent.title);
    await expect(menu).toContainText("Sharing is unlinked");
    await invite(a, parent.id, [{ userId: c.me.id }], "full");
    const change = await a.page.request.put(`/api/pages/${parent.id}/sharing/general`, { data: { level: "comment" } });
    expect(change.ok()).toBe(true);
    await invite(a, parent.id, [{ userId: b.me.id }], "full");
    expect(await levelOf(b, child.id)).toBe("edit");
    expect(await levelOf(c, sibling.id)).toBe("full");
    expect(await levelOf(c, child.id)).toBeNull();
    expect(await levelOf(c, leaf.id)).toBeNull();
    const guest = await person(browser, "Pending", email);
    expect(await levelOf(guest, leaf.id)).toBe("view");
    const tree = await (await c.page.request.get("/api/tree")).json();
    expect(tree.some((n: { id: string }) => [child.id, leaf.id].includes(n.id))).toBe(false);
    expect(await (await c.page.request.get(`/api/search?q=${encodeURIComponent(child.title)}`)).json()).toEqual([]);
    expect((await c.page.request.get(`/api/pages/${leaf.id}`)).status()).toBe(404);
    expect((await c.page.request.get(`/api/agent/pages/${leaf.id}`)).status()).toBe(404);
    await closeAll(a, b, c, guest);
  });

  test("unlinked rows stay out of the database and bulk edits for later invitees", async ({ browser }) => {
    const owner = await person(browser, "Owner");
    const later = await person(browser, "Later");
    const db = await apiPage(owner.page, { title: `Table ${tag()}`, kind: "database" });
    const url = `/api/databases/${db.id}`;
    const row = async (title: string) => (await owner.page.request.post(`${url}/rows`, { data: { title } })).json();
    const hidden = await row("Hidden");
    const visible = await row("Visible");
    const result = await owner.page.request.put(`/api/pages/${hidden.id}/sharing/general`, { data: { level: "none" } });
    expect((await result.json()).unlinked).toBe(true);
    await invite(owner, db.id, [{ userId: later.me.id }], "edit");
    expect(await levelOf(later, hidden.id)).toBeNull();
    const { rows } = await (await later.page.request.get(url)).json();
    expect(rows.map((p: { id: string }) => p.id)).toEqual([visible.id]);
    const edit = await later.page.request.patch(`${url}/rows`, { data: { rows: [{ id: hidden.id, title: "Changed" }] } });
    expect([403, 404]).toContain(edit.status());
    await closeAll(owner, later);
  });

  test("moving a Shared root to Private removes direct and pending invitations only on that page", async ({ browser }) => {
    const a = await person(browser, "Writer");
    const b = await person(browser, "Reader");
    const page = await apiPage(a.page, { title: `Sharing ${tag()}`, isPrivate: true });
    const child = await apiPage(a.page, { title: `Still shared ${tag()}`, parentId: page.id });
    const email = `pending-${tag()}@example.com`;
    await invite(a, page.id, [{ userId: b.me.id }, { email }], "view");
    await invite(a, child.id, [{ userId: b.me.id }], "comment");
    await a.page.goto(`/p/${page.id}`);
    await b.page.goto(`/p/${page.id}`);
    await expect(treeItem(a.page, page.title, "Shared")).toBeVisible();
    const menu = await openPageMenu(a.page);
    await menu.locator(".lit-menu-label", { hasText: /^Move to$/ }).click();
    const privateOption = a.page.locator(".lit-qs-item", { hasText: "Private (top level)" });
    await privateOption.click();
    const dialog = a.page.getByRole("alertdialog");
    await expect(dialog).toContainText("pending");
    await dialog.getByRole("button", { name: "Cancel" }).click();
    expect(await levelOf(b, page.id)).toBe("view");
    await privateOption.click();
    await dialog.getByRole("button", { name: "Move to Private" }).click();
    await expect(treeItem(a.page, page.title, "Private")).toBeVisible();
    await expect(b.page.locator(".lit-notfound")).toBeVisible();
    expect(await levelOf(b, page.id)).toBeNull();
    expect(await levelOf(b, child.id)).toBe("comment");
    const info = await (await a.page.request.get(`/api/pages/${page.id}/sharing`)).json();
    expect(info.people.map((p: { id: string }) => p.id)).toEqual([a.me.id]);
    const pending = await person(browser, "Pending", email);
    expect(await levelOf(pending, page.id)).toBeNull();
    await closeAll(a, b, pending);
  });

  test("workspace unlink and bulk Private preserve independent child permissions and skip permission undo", async ({ browser }) => {
    const a = await person(browser, "Writer");
    const b = await person(browser, "Reader");
    const c = await person(browser, "Later");
    const top = await apiPage(a.page, { title: `Bulk ${tag()}` });
    const other = await apiPage(a.page, { title: `Another ${tag()}`, isPrivate: true });
    const child = await apiPage(a.page, { title: `Child ${tag()}`, parentId: top.id });
    await invite(a, top.id, [{ userId: b.me.id }], "view");
    await invite(a, other.id, [{ userId: b.me.id }], "view");
    const r = await a.page.request.put(`/api/pages/${child.id}/sharing/general`, { data: { level: "none" } });
    expect((await r.json()).unlinked).toBe(true);
    await invite(a, top.id, [{ userId: c.me.id }], "edit");
    expect(await levelOf(c, child.id)).toBeNull();
    const data = { ids: [top.id, other.id], parentId: null, isPrivate: true };
    expect((await b.page.request.post("/api/pages/bulk/move", { data })).status()).toBe(403);
    const moved = await a.page.request.post("/api/pages/bulk/move", { data });
    expect(moved.ok(), await moved.text()).toBe(true);
    expect((await moved.json()).undo).toBeUndefined();
    for (const id of data.ids) {
      expect(await levelOf(a, id)).toBe("full");
      expect(await levelOf(b, id)).toBeNull();
      expect(await levelOf(c, id)).toBeNull();
    }
    expect(await levelOf(b, child.id)).toBe("view");
    await closeAll(a, b, c);
  });

  test("general access: everyone in the workspace at a level, or only people invited", async ({ browser }) => {
    const ada = await person(browser, "Ada");
    const bob = await person(browser, "Bob");
    const w = await apiPage(ada.page, { title: `Roadmap ${tag()}` });
    const sub = await apiPage(ada.page, { title: `Budget ${tag()}`, parentId: w.id });
    const word = `zephyr${tag()}`;
    await setContent(ada, w.id, `Venue ${word}`);
    const found = async (q: string) =>
      ((await (await bob.page.request.get(`/api/search?q=${encodeURIComponent(q)}`)).json()) as { id: string }[]).map((r) => r.id);
    // Workspace pages: every member has full access (as before sharing existed).
    expect(await levelOf(bob, w.id)).toBe("full");
    await ada.page.goto(`/p/${w.id}`);
    const menu = await openShare(ada.page);
    const general = menu.locator(".lit-share-general");
    await expect(general).toContainText("Everyone at");
    await expect(general.locator(".lit-share-level")).toHaveText("Full access");

    await general.locator(".lit-share-level").click();
    await pick(ada.page, "Can view");
    await expect(general.locator(".lit-share-level")).toHaveText("Can view");
    expect(await levelOf(bob, w.id)).toBe("view");
    expect(await levelOf(bob, sub.id)).toBe("view");
    await expect.poll(() => found(word)).toEqual([w.id]);
    await bob.page.goto(`/p/${w.id}`);
    await expect(bob.page.locator(".lit-topbar .lit-access-chip")).toHaveText("View only");
    await expect(treeItem(bob.page, w.title, "Workspace")).toBeVisible();

    // Only people invited: the page leaves everyone else, live.
    await general.locator(".lit-share-general-who").click();
    await pick(ada.page, "Only people invited");
    await expect(general).toContainText("Only people invited");
    await expect(bob.page.locator(".lit-notfound")).toBeVisible();
    await expect(treeItem(bob.page, w.title)).toHaveCount(0);
    expect(await levelOf(bob, sub.id)).toBeNull();
    // Search follows: neither the title nor the text finds it any more.
    expect(await found(w.title)).toEqual([]);
    expect(await found(word)).toEqual([]);
    await expect(treeItem(ada.page, w.title, "Private")).toBeVisible();
    expect(await levelOf(ada, w.id)).toBe("full");

    // And back to everyone.
    await general.locator(".lit-share-general-who").click();
    await pick(ada.page, "Everyone at");
    await expect(general.locator(".lit-share-level")).toHaveText("Full access");
    await expect(treeItem(ada.page, w.title, "Workspace")).toBeVisible();
    expect(await levelOf(bob, w.id)).toBe("full");

    // A sub-page can be closed to the workspace on its own.
    const r = await ada.page.request.put(`/api/pages/${sub.id}/sharing/general`, { data: { level: "none" } });
    expect(r.ok(), await r.text()).toBeTruthy();
    expect(await levelOf(bob, sub.id)).toBeNull();
    expect(await levelOf(bob, w.id)).toBe("full");
    expect(await levelOf(ada, sub.id)).toBe("full");
    // Nobody can be left without full access.
    const lock = await ada.page.request.patch(`/api/pages/${sub.id}/sharing/people`, { data: { type: "user", id: ada.me.id, level: "view" } });
    expect(lock.status()).toBe(400);
    await closeAll(ada, bob);
  });

  test("live collaboration: view and comment access cannot change the page, even with hand-made Yjs updates @smoke", async ({ browser }) => {
    const ada = await person(browser, "Ada");
    const bob = await person(browser, "Bob");
    const cleo = await person(browser, "Cleo");
    const p = await apiPage(ada.page, { title: `Contract ${tag()}`, isPrivate: true });
    await setContent(ada, p.id, "Original terms.");
    await invite(ada, p.id, [{ userId: bob.me.id }], "view");
    await invite(ada, p.id, [{ userId: cleo.me.id }], "comment");

    // Bob (view): content written before connecting (sent in the first sync) and after,
    // and a forged comment thread.
    const v = yConnect(base(), bob.cookie, p.id, (d) => yAppendParagraph(d, "EVIL before sync"));
    await v.synced;
    expect(yText(v.doc)).toContain("Original terms.");
    yAppendParagraph(v.doc, "EVIL after sync");
    yForgeThread(v.doc, bob.me.id, "forged by a viewer");
    // Cleo (comment): the same, through her read-only connection.
    const c = yConnect(base(), cleo.cookie, p.id);
    await c.synced;
    yAppendParagraph(c.doc, "EVIL from a commenter");
    yForgeThread(c.doc, cleo.me.id, "forged by a commenter");
    await sleep(2500);
    // A fresh connection (and the stored page) has none of it.
    const o = yConnect(base(), ada.cookie, p.id);
    await o.synced;
    expect(yText(o.doc)).not.toContain("EVIL");
    expect([...o.doc.getMap(THREADS_MAP).keys()]).toEqual([]);
    expect(await pageText(ada, p.id)).not.toContain("EVIL");

    // Comment threads go through the server, which checks the level on each call.
    const body = (text: string) => [{ type: "paragraph", content: [{ type: "text", text, styles: {} }] }];
    const t = await cleo.page.request.post(`/api/pages/${p.id}/threads`, { data: { initialComment: { body: body("Fine by me") } } });
    expect(t.ok(), await t.text()).toBeTruthy();
    const threadId = (await t.json()).id;
    expect((await cleo.page.request.post(`/api/pages/${p.id}/threads/${threadId}/comments`, { data: { comment: { body: body("One more") } } })).ok()).toBeTruthy();
    expect((await cleo.page.request.delete(`/api/pages/${p.id}/threads/${threadId}`)).status()).toBe(403); // only editors delete threads
    expect((await bob.page.request.post(`/api/pages/${p.id}/threads`, { data: { initialComment: { body: body("x") } } })).status()).toBe(403);
    await expect.poll(() => [...o.doc.getMap(THREADS_MAP).keys()]).toEqual([threadId]);
    // Agent comments follow the same rule.
    expect((await bob.page.request.post(`/api/agent/pages/${p.id}/comments`, { data: { text: "x" } })).status()).toBe(403);
    expect((await cleo.page.request.post(`/api/agent/pages/${p.id}/comments`, { data: { text: "From Cleo's agent" } })).ok()).toBeTruthy();
    expect((await cleo.page.request.put(`/api/agent/pages/${p.id}/content`, { data: { markdown: "EVIL" } })).status()).toBe(403);

    // Losing access closes the connection; reconnecting is refused.
    let closed = false;
    c.provider.on("close", () => (closed = true));
    const rm = await ada.page.request.patch(`/api/pages/${p.id}/sharing/people`, { data: { type: "user", id: cleo.me.id, level: "none" } });
    expect(rm.ok()).toBeTruthy();
    await expect.poll(() => closed).toBe(true);
    const again = yConnect(base(), cleo.cookie, p.id);
    expect(await again.denied).toBeTruthy();
    for (const x of [v, c, o, again]) x.close();

    // In the browser: Bob edits, then is lowered to view while the page is open.
    await ada.page.request.patch(`/api/pages/${p.id}/sharing/people`, { data: { type: "user", id: bob.me.id, level: "edit" } });
    await bob.page.goto(`/p/${p.id}`);
    await expect(readyEditor(bob.page)).toHaveAttribute("contenteditable", "true");
    await ada.page.request.patch(`/api/pages/${p.id}/sharing/people`, { data: { type: "user", id: bob.me.id, level: "view" } });
    await expect(bob.page.locator(".lit-topbar .lit-access-chip")).toHaveText("View only");
    await expect(readyEditor(bob.page)).toHaveAttribute("contenteditable", "false");
    expect(await docText(readyEditor(bob.page))).toContain("Original terms.");
    await closeAll(ada, bob, cleo);
  });

  test("events: nothing about a page reaches people without access; 'shared' reaches only the grantee", async ({ browser }) => {
    const ada = await person(browser, "Ada");
    const bob = await person(browser, "Bob");
    const cleo = await person(browser, "Cleo");
    const listen = (p: Page) =>
      p.evaluate(
        () =>
          new Promise<void>((resolve) => {
            const w = window as any;
            w.__events = [];
            const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/events`);
            ws.onmessage = (e) => w.__events.push(e.data);
            ws.onopen = () => resolve();
          }),
      );
    const events = async (p: Page) => (await p.evaluate(() => (window as any).__events as string[])).map((s) => JSON.parse(s));
    await listen(bob.page);
    await listen(cleo.page);

    const t = tag();
    const p = await apiPage(ada.page, { title: `Top secret ${t}`, isPrivate: true });
    await ada.page.request.patch(`/api/pages/${p.id}`, { data: { title: `Top secret v2 ${t}` } });
    await setContent(ada, p.id, "secret body");
    await ada.page.request.post(`/api/favorites/${p.id}`);
    const dbp = await apiPage(ada.page, { title: `Secret db ${t}`, kind: "database", isPrivate: true });
    const row = await (await ada.page.request.post(`/api/databases/${dbp.id}/rows`, { data: { title: `Hidden row ${t}` } })).json();
    await ada.page.request.patch(`/api/pages/${row.id}`, { data: { title: `Hidden row renamed ${t}` } });
    await ada.page.request.patch(`/api/databases/${dbp.id}/rows`, { data: { rows: [{ id: row.id, props: {} }] } });
    // Open in Ada's browser too (presence).
    await ada.page.goto(`/p/${p.id}`);
    await expect(readyEditor(ada.page)).toBeVisible();
    await sleep(2000);
    for (const who of [bob, cleo]) {
      const all = JSON.stringify(await events(who.page));
      for (const secret of [p.id, dbp.id, row.id, "Top secret", "Hidden row"]) expect(all, `${who.name} heard ${secret}`).not.toContain(secret);
    }

    // Sharing with Bob: he alone hears about it.
    await invite(ada, p.id, [{ userId: bob.me.id }], "edit");
    await expect
      .poll(async () => (await events(bob.page)).filter((m) => m.type === "shared"))
      .toEqual([{ type: "shared", pageId: p.id, userId: bob.me.id, email: bob.me.email, level: "edit", by: ada.me.id }]);
    // Invites by email go to nobody's browser (no account yet).
    await invite(ada, p.id, [{ email: `nobody-${t}@example.com` }], "view");
    await sleep(800);
    expect((await events(bob.page)).filter((m) => m.type === "shared")).toHaveLength(1);
    // Now Bob gets the page's changes; Cleo still nothing.
    await ada.page.request.patch(`/api/pages/${p.id}`, { data: { icon: "🔒" } });
    await expect.poll(async () => (await events(bob.page)).some((m) => m.type === "page" && m.id === p.id)).toBe(true);
    await sleep(500);
    expect(JSON.stringify(await events(cleo.page))).not.toContain(p.id);
    await closeAll(ada, bob, cleo);
  });

  test("agents (MCP and agent REST) get exactly the user's access", async ({ browser }) => {
    const ada = await person(browser, "Ada");
    const bob = await person(browser, "Bob");
    const client = await connect(base(), await createToken(base(), bob.cookie, "sharing test"));
    const B = toolCaller(client);
    const t = tag();
    const word = `zebra${t}`;
    const p = await apiPage(ada.page, { title: `Notes ${t}`, isPrivate: true });
    await setContent(ada, p.id, `Body with ${word}.`);
    const dbp = await apiPage(ada.page, { title: `Tasks ${t}`, kind: "database", parentId: p.id });
    const row = await (await ada.page.request.post(`/api/databases/${dbp.id}/rows`, { data: { title: `Row ${t}` } })).json();
    await sleep(500);

    // Not shared: invisible everywhere.
    expect(await B.fail("get_page", { page_id: p.id })).toMatch(/not found/i);
    expect((await B.call("search", { query: word })).results).toEqual([]);
    expect(await B.fail("query_database", { database_id: dbp.id })).toMatch(/not found/i);

    // Can view: read, search and query, but not write or comment.
    await invite(ada, p.id, [{ userId: bob.me.id }], "view");
    const got = await B.getPage(p.id);
    expect(got.access).toBe("view");
    expect(got.markdown).toContain(word);
    expect((await B.call("search", { query: word })).results.map((r: any) => r.id)).toContain(p.id);
    expect((await B.call("list_pages", { depth: 3 })).pages.some((n: any) => n.id === p.id)).toBe(true);
    expect((await B.call("query_database", { database_id: dbp.id })).rows.map((r: any) => r.id)).toEqual([row.id]);
    const viewOnly = /You have view-only access to this page/;
    expect(await B.fail("insert_blocks", { page_id: p.id, markdown: "EVIL" })).toMatch(viewOnly);
    expect(await B.fail("replace_page_content", { page_id: p.id, markdown: "EVIL" })).toMatch(viewOnly);
    expect(await B.fail("update_page", { page_id: p.id, title: "EVIL" })).toMatch(viewOnly);
    expect(await B.fail("add_comment", { page_id: p.id, text: "hi" })).toMatch(viewOnly);
    expect(await B.fail("create_database_rows", { database_id: dbp.id, rows: [{ title: "EVIL" }] })).toMatch(viewOnly);
    expect(await B.fail("update_database_row", { row_id: row.id, title: "EVIL" })).toMatch(viewOnly);
    expect(await B.fail("trash_page", { page_id: p.id })).toMatch(viewOnly);
    expect(await B.fail("upload_file", { base64: "aGk=", filename: "a.txt", page_id: p.id })).toMatch(viewOnly);
    expect(await B.fail("list_page_history", { page_id: p.id })).toMatch(viewOnly);

    // Can comment: comments work, content still read only.
    await ada.page.request.patch(`/api/pages/${p.id}/sharing/people`, { data: { type: "user", id: bob.me.id, level: "comment" } });
    const th = await B.call("add_comment", { page_id: p.id, text: "Question", quote: word });
    expect(th.anchor.text).toBe(word);
    await B.call("reply_to_comment", { page_id: p.id, thread_id: th.threadId, text: "Follow-up" });
    expect((await B.call("list_comments", { page_id: p.id })).threads).toHaveLength(1);
    expect(await B.fail("insert_blocks", { page_id: p.id, markdown: "EVIL" })).toMatch(/comment access/);

    // Can edit: content and rows change; sharing, trashing and moving still need full access.
    await ada.page.request.patch(`/api/pages/${p.id}/sharing/people`, { data: { type: "user", id: bob.me.id, level: "edit" } });
    await B.call("insert_blocks", { page_id: p.id, markdown: "Bob's agent line." });
    await B.call("create_database_rows", { database_id: dbp.id, rows: [{ title: "From Bob" }] });
    expect(await B.fail("trash_page", { page_id: p.id })).toMatch(/full access/);
    expect(await pageText(ada, p.id)).toContain("Bob's agent line.");

    // Removed: gone again.
    await ada.page.request.patch(`/api/pages/${p.id}/sharing/people`, { data: { type: "user", id: bob.me.id, level: "none" } });
    expect(await B.fail("get_page", { page_id: p.id })).toMatch(/not found/i);
    expect((await B.call("search", { query: word })).results).toEqual([]);
    await client.close();
    await closeAll(ada, bob);
  });

  test("REST: every route follows the level (history, trash, move, templates, favorites, databases)", async ({ browser }) => {
    const ada = await person(browser, "Ada");
    const bob = await person(browser, "Bob");
    const t = tag();
    const p = await apiPage(ada.page, { title: `Specs ${t}`, isPrivate: true });
    const child = await apiPage(ada.page, { title: `Child ${t}`, parentId: p.id });
    const dbp = await apiPage(ada.page, { title: `Table ${t}`, kind: "database", parentId: p.id });
    const row = await (await ada.page.request.post(`/api/databases/${dbp.id}/rows`, { data: { title: `Row ${t}` } })).json();
    const req = bob.page.request;

    // No access: 404 everywhere, nothing listed.
    for (const r of [
      req.get(`/api/pages/${p.id}`),
      req.get(`/api/pages/${p.id}/markdown`),
      req.get(`/api/pages/${p.id}/history`),
      req.get(`/api/pages/${p.id}/sharing`),
      req.get(`/api/databases/${dbp.id}`),
      req.post(`/api/databases/${dbp.id}/rows/${row.id}/duplicate`),
      req.post(`/api/favorites/${p.id}`),
    ]) {
      expect((await r).status()).toBe(404);
    }
    const info = await (await req.post("/api/pages/info", { data: { ids: [p.id] } })).json();
    expect(info[p.id]).toEqual({ title: "Deleted page", icon: null, exists: false });

    // View.
    await invite(ada, p.id, [{ userId: bob.me.id }], "view");
    expect((await req.get(`/api/pages/${p.id}/markdown`)).ok()).toBeTruthy();
    expect((await req.get(`/api/databases/${dbp.id}`)).ok()).toBeTruthy();
    expect((await req.post(`/api/favorites/${p.id}`)).ok()).toBeTruthy();
    expect((await req.get(`/api/pages/${p.id}/history`)).status()).toBe(403);
    expect((await req.patch(`/api/databases/${dbp.id}`, { data: { views: [] } })).status()).toBe(403);
    expect((await req.post(`/api/databases/${dbp.id}/rows`, { data: { title: "x" } })).status()).toBe(403);
    expect((await req.patch(`/api/databases/${dbp.id}/rows`, { data: { rows: [{ id: row.id, title: "x" }] } })).status()).toBe(403);
    expect((await req.post("/api/pages", { data: { title: "x", parentId: p.id } })).status()).toBe(403);
    expect((await req.post(`/api/databases/${dbp.id}/rows/${row.id}/duplicate`)).status()).toBe(403);
    expect((await req.post(`/api/pages/${child.id}/move`, { data: { parentId: null, isPrivate: true } })).status()).toBe(403);
    expect((await req.patch(`/api/pages/${p.id}`, { data: { isTemplate: true } })).status()).toBe(403);

    // Edit: content, rows, sub-pages; not delete, move, share or lock.
    await ada.page.request.patch(`/api/pages/${p.id}/sharing/people`, { data: { type: "user", id: bob.me.id, level: "edit" } });
    expect((await req.get(`/api/pages/${p.id}/history`)).ok()).toBeTruthy();
    expect((await req.post(`/api/databases/${dbp.id}/rows`, { data: { title: "Bob row" } })).ok()).toBeTruthy();
    expect((await req.patch(`/api/databases/${dbp.id}/rows`, { data: { rows: [{ id: row.id, title: "Renamed" }] } })).ok()).toBeTruthy();
    expect((await req.post(`/api/databases/${dbp.id}/rows/${row.id}/duplicate`)).ok()).toBeTruthy();
    expect((await req.post(`/api/databases/${dbp.id}/rows/${child.id}/duplicate`)).status()).toBe(404);
    expect((await req.delete(`/api/pages/${row.id}`)).ok()).toBeTruthy(); // rows: edit access is enough
    expect((await req.delete(`/api/pages/${child.id}`)).status()).toBe(403);
    expect((await req.post(`/api/pages/${child.id}/move`, { data: { parentId: null, isPrivate: true } })).status()).toBe(403);
    expect((await req.patch(`/api/pages/${p.id}`, { data: { locked: true } })).status()).toBe(403);
    expect((await req.post(`/api/pages/${p.id}/sharing/invite`, { data: { people: [{ email: "x@example.com" }], level: "full" } })).status()).toBe(403);
    // The trash lists only what he may restore: the row he deleted, not a page Ada trashed in there.
    const other = await apiPage(ada.page, { title: `Other ${t}`, parentId: p.id });
    expect((await ada.page.request.delete(`/api/pages/${other.id}`)).ok()).toBeTruthy();
    const trash = (await (await req.get("/api/trash")).json()).map((x: any) => x.id);
    expect(trash).toContain(row.id);
    expect(trash).not.toContain(other.id);
    expect((await req.post(`/api/pages/${row.id}/restore`)).ok()).toBeTruthy();

    // Full: delete and move too.
    await ada.page.request.patch(`/api/pages/${p.id}/sharing/people`, { data: { type: "user", id: bob.me.id, level: "full" } });
    expect((await req.delete(`/api/pages/${child.id}`)).ok()).toBeTruthy();
    expect((await req.post(`/api/pages/${child.id}/restore`)).ok()).toBeTruthy();
    await closeAll(ada, bob);
  });
});

const STATUS = [
  { id: "st_todo", name: "Not started", color: "gray" },
  { id: "st_doing", name: "In progress", color: "blue" },
  { id: "st_done", name: "Done", color: "green" },
];

/** Ada's private database: a table and a board, two rows, text in the first row's page. */
async function roadmap(ada: Person) {
  const t = tag();
  const req = ada.page.request;
  const db = await (await req.post("/api/pages", { data: { kind: "database", title: `Roadmap ${t}`, isPrivate: true } })).json();
  const view = (id: string, name: string, type: string, extra: Record<string, unknown> = {}) => ({
    id,
    name,
    type,
    filters: [],
    sorts: [],
    hidden: [],
    widths: {},
    order: [],
    ...extra,
  });
  const r = await req.patch(`/api/databases/${db.id}`, {
    data: {
      properties: [
        { id: "title", name: "Name", type: "text" },
        { id: "status", name: "Status", type: "status", options: STATUS },
        { id: "done", name: "Done", type: "checkbox" },
        { id: "notes", name: "Notes", type: "text" },
      ],
      views: [view("v_table", "Table", "table"), view("v_board", "Board", "board", { groupBy: "status" })],
    },
  });
  expect(r.ok(), await r.text()).toBeTruthy();
  const add = async (title: string, props: Record<string, unknown>) => (await req.post("/api/pages", { data: { parentId: db.id, title, props } })).json();
  const alpha = await add("Alpha", { status: "st_todo", notes: "First" });
  const beta = await add("Beta", { status: "st_doing", done: true, notes: "Second" });
  await setContent(ada, alpha.id, "Alpha details for review.");
  return { db, alpha, beta };
}

// Databases for people who can only view or comment: nothing in the table, the
// board or the row peek changes the database, but filters and sorts still work just for them.
test.describe("sharing: read-only databases", () => {
  async function snapshot(who: Person, dbId: string) {
    const d = await (await who.page.request.get(`/api/databases/${dbId}`)).json();
    return {
      views: d.schema.views.map((v: any) => ({ id: v.id, filters: v.filters, sorts: v.sorts, hidden: v.hidden })),
      properties: d.schema.properties.map((p: any) => p.id),
      rows: d.rows.map((r: any) => ({ title: r.title, props: r.props, icon: r.icon, position: r.position })),
    };
  }

  /** Requests from this page that would change a database or a row. */
  function watchWrites(page: Page) {
    const list: string[] = [];
    page.on("request", (r) => {
      const path = new URL(r.url()).pathname;
      // Background tabs look up page titles and icons in a read-only batch request.
      if (r.method() === "POST" && path === "/api/pages/info") return;
      if (r.method() !== "GET" && (path.startsWith("/api/databases/") || (path.startsWith("/api/pages/") && !path.includes("/threads")))) {
        list.push(`${r.method()} ${path}`);
      }
    });
    return list;
  }

  async function openDb(page: Page, dbId: string, viewId: string) {
    await page.addInitScript(([id, vid]) => localStorage.setItem(`lit-db-view:${id}`, vid), [dbId, viewId] as const);
    await page.goto(`/p/${dbId}`);
    await expect(page.locator(".lit-db-tbody .lit-db-title-text, .lit-db-card").first()).toBeVisible();
  }

  const tableRow = (page: Page, title: string) => page.locator(".lit-db-tr", { has: page.locator(".lit-db-title-text", { hasText: title }) });
  const titles = (page: Page) => page.locator(".lit-db-tbody .lit-db-title-text").allInnerTexts();
  const rowProp = (peek: Locator, name: string) => peek.locator(".lit-db-rowprop").filter({ has: peek.page().locator(".lit-db-rowprop-name", { hasText: new RegExp(`^${name}$`) }) });

  /** What every read-only table shows: rows to read, nothing to add, drag or edit. */
  async function expectReadOnlyTable(page: Page) {
    for (const sel of [".lit-db-newrow", ".lit-db-th-add", ".lit-db-handle", ".lit-db-gutter-btn", ".lit-db-resizer", ".lit-db-new-main", ".lit-db-tab-add"]) {
      await expect(page.locator(sel), sel).toHaveCount(0);
    }
    const tools = page.locator(".lit-db-tools");
    await expect(tools.getByTitle("View settings")).toHaveCount(0);
    await expect(tools.getByTitle("Filter", { exact: true })).toBeVisible();
    await expect(tools.getByTitle("Sort", { exact: true })).toBeVisible();

    // A cell selects but opens no editor; typing and Delete change nothing.
    const notes = tableRow(page, "Alpha").locator('[data-cell$=":notes"]');
    await notes.click();
    await expect(notes).toHaveClass(/lit-selected/);
    await page.keyboard.type("x");
    await page.keyboard.press("Backspace");
    await page.keyboard.press("Enter");
    await expect(page.locator(".lit-popover")).toHaveCount(0);
    await expect(notes).toHaveText("First");
    // Checkboxes don't toggle, column headers open no menu, the active view tab no view menu.
    const done = tableRow(page, "Alpha").locator('[data-cell$=":done"] .lit-db-checkbox');
    await done.click();
    await expect(done).toHaveAttribute("aria-checked", "false");
    await page.locator(".lit-db-th", { hasText: "Notes" }).click();
    await page.locator(".lit-db-tab.lit-active").click();
    await expect(page.locator(".lit-popover")).toHaveCount(0);
  }

  test("Can view: table, board and row peek are read only; sorts apply only for the viewer", async ({ browser }) => {
    const ada = await person(browser, "Ada");
    const bob = await person(browser, "Bob");
    const { db } = await roadmap(ada);
    await invite(ada, db.id, [{ userId: bob.me.id }], "view");
    const before = await snapshot(ada, db.id);
    const writes = watchWrites(bob.page);

    // Table.
    await bob.page.addInitScript(() => localStorage.setItem("lit:page-tabs", "on"));
    await openDb(bob.page, db.id, "v_table");
    await expect(bob.page.locator(".lit-topbar .lit-access-chip")).toHaveText("View only");
    await expect.poll(() => titles(bob.page)).toEqual(["Alpha", "Beta"]);
    await expectReadOnlyTable(bob.page);
    await tableRow(bob.page, "Alpha").locator(".lit-db-title-text").click({ modifiers: [await modKey(bob.page)] });
    await expect(bob.page.getByRole("tab", { name: "Alpha", exact: true })).toHaveAttribute("aria-selected", "false");
    await expect(bob.page.locator(".lit-db-peek")).toHaveCount(0);

    // The row menu (Mod+/ on a selected cell) only opens and copies links.
    await tableRow(bob.page, "Beta").locator('[data-cell$=":notes"]').click();
    await bob.page.keyboard.press("ControlOrMeta+Slash");
    const rowMenu = bob.page.locator(".lit-popover").last();
    await expect(rowMenu.locator(".lit-menu-item", { hasText: "Copy link" })).toBeVisible();
    await expect(rowMenu.locator(".lit-menu-item", { hasText: /^(Duplicate|Delete)/ })).toHaveCount(0);
    await bob.page.keyboard.press("Escape");

    // A sort works for Bob, but is not saved for everyone.
    await bob.page.locator(".lit-db-tools").getByTitle("Sort", { exact: true }).click();
    await bob.page.locator(".lit-popover").last().getByRole("button", { name: "Notes" }).click();
    await bob.page.locator(".lit-db-sortrow").getByRole("button", { name: "Sort direction" }).click();
    await bob.page.locator(".lit-popover").last().getByRole("button", { name: "Sort Z → A" }).click();
    await bob.page.keyboard.press("Escape");
    await expect.poll(() => titles(bob.page)).toEqual(["Beta", "Alpha"]);

    // Board: cards open, but can't be added, dragged or changed.
    await bob.page.locator(".lit-db-tab", { hasText: "Board" }).click();
    const board = bob.page.locator(".lit-db-board");
    const card = board.locator(".lit-db-card", { hasText: "Alpha" });
    await expect(card).toBeVisible();
    for (const sel of [".lit-db-col-new", ".lit-db-col-add", ".lit-db-col-ghost"]) await expect(board.locator(sel), sel).toHaveCount(0);
    await expect(card).toHaveAttribute("draggable", "false");
    // Columns still drag: like hidden groups, the group order is the viewer's own until saved.
    await expect(board.locator(".lit-db-col-head").first()).toHaveAttribute("draggable", "true");
    await card.hover();
    await card.locator(".lit-db-card-more").click();
    const menu = bob.page.locator(".lit-popover").last();
    await expect(menu.locator(".lit-menu-item", { hasText: "Copy link" })).toBeVisible();
    await expect(menu.locator(".lit-menu-item", { hasText: /^(Duplicate|Delete)/ })).toHaveCount(0);
    await expect(menu.locator(".lit-menu-item", { hasText: /^(Edit property|Rename|Move to)/ })).toHaveCount(0);
    await menu.locator(".lit-menu-item", { hasText: "Open in" }).click();
    await bob.page.locator(".lit-popover").last().locator(".lit-menu-item", { hasText: "Side peek" }).click();

    // Row peek: title, icon, properties and text are read only.
    const peek = bob.page.locator(".lit-db-peek");
    const title = peek.locator(".lit-db-peek-title");
    await expect(title).toHaveValue("Alpha");
    await expect(title).toHaveAttribute("readonly", "");
    await expect(peek.getByText("Add icon")).toHaveCount(0);
    await expect(peek.getByText("Add a property")).toHaveCount(0);
    const text = peek.locator(".lit-editor:not(.lit-loading) .bn-editor").first();
    await expect(text).toContainText("Alpha details for review.");
    await expect(text).toHaveAttribute("contenteditable", "false");
    await rowProp(peek, "Notes").locator(".lit-db-rowprop-value").click();
    await rowProp(peek, "Status").locator(".lit-db-rowprop-name").click();
    await expect(bob.page.locator(".lit-popover")).toHaveCount(0);
    const check = rowProp(peek, "Done").locator(".lit-db-checkbox");
    await check.click();
    await expect(check).toHaveAttribute("aria-checked", "false");

    // Nothing was sent, and Ada's database (with its views) is as it was.
    expect(writes).toEqual([]);
    expect(await snapshot(ada, db.id)).toEqual(before);

    // Raised to Can edit, the open database and peek turn editable right away.
    await ada.page.request.patch(`/api/pages/${db.id}/sharing/people`, { data: { type: "user", id: bob.me.id, level: "edit" } });
    await expect(title).not.toHaveAttribute("readonly", "");
    await expect(peek.getByText("Add a property")).toBeVisible();
    await expect(bob.page.locator(".lit-db-new-main")).toBeVisible();
    await expect(bob.page.locator(".lit-db-tab-add")).toBeVisible();
    await closeAll(ada, bob);
  });
});

// Server-side page locking: while a page is locked nobody (not even full
// access) changes its content, title, icon, cover or values, through any door, until someone
// with full access unlocks it. Comments still work. A locked database keeps its properties
// and views; its rows stay editable unless a row is locked itself.
test.describe("locked pages", () => {
  test("a locked page refuses edits from REST, agents and live collaboration until it is unlocked", async ({ browser }) => {
    const ada = await person(browser, "Ada");
    const bob = await person(browser, "Bob");
    const t = tag();
    const p = await apiPage(ada.page, { title: `Charter ${t}`, isPrivate: true });
    await setContent(ada, p.id, "Signed text.");
    await invite(ada, p.id, [{ userId: bob.me.id }], "edit");
    const req = bob.page.request;

    // Open before the lock: Bob's page in the browser and two live connections.
    await bob.page.goto(`/p/${p.id}`);
    await expect(readyEditor(bob.page)).toHaveAttribute("contenteditable", "true");
    const writer = yConnect(base(), bob.cookie, p.id);
    const idle = yConnect(base(), bob.cookie, p.id);
    await writer.synced;
    await idle.synced;

    // Locking and unlocking need full access.
    expect((await req.patch(`/api/pages/${p.id}`, { data: { locked: true } })).status()).toBe(403);
    expect((await ada.page.request.patch(`/api/pages/${p.id}`, { data: { locked: true } })).ok()).toBeTruthy();

    // REST: title, icon, cover and values are refused for everyone, with a clear message.
    for (const who of [ada, bob]) {
      for (const data of [{ title: "EVIL" }, { icon: "🔥" }, { cover: "cover:1" }, { props: { x: 1 } }]) {
        const r = await who.page.request.patch(`/api/pages/${p.id}`, { data });
        expect(r.status(), JSON.stringify(data)).toBe(423);
        expect((await r.json()).error).toMatch(/^The page "Charter .*" is locked\. Someone with full access needs to unlock it/);
      }
    }
    expect((await req.patch(`/api/pages/${p.id}`, { data: { fullWidth: true } })).ok()).toBeTruthy(); // page settings are not content
    expect((await req.patch(`/api/pages/${p.id}`, { data: { locked: false } })).status()).toBe(403);
    const up = await req.post(`/api/uploads?pageId=${p.id}`, { multipart: { file: { name: "a.txt", mimeType: "text/plain", buffer: Buffer.from("hi") } } });
    expect(up.status()).toBe(423);
    const put = await req.put(`/api/agent/pages/${p.id}/content`, { data: { markdown: "EVIL" } });
    expect(put.status()).toBe(423);
    expect((await put.json()).error).toMatch(/is locked/);

    // Live collaboration: the connection opened before the lock and a new one (even the owner's) are read only.
    yAppendParagraph(writer.doc, "EVIL from an open connection");
    const owner = yConnect(base(), ada.cookie, p.id);
    await owner.synced;
    yAppendParagraph(owner.doc, "EVIL from the owner");
    await sleep(2500);
    expect(yText(owner.doc)).not.toContain("EVIL from an open connection");
    expect(yText(writer.doc)).not.toContain("EVIL from the owner");
    expect(await pageText(ada, p.id)).not.toContain("EVIL");

    // MCP: content and page tools say the page is locked; reading and commenting work.
    const B = toolCaller(await connect(base(), await createToken(base(), bob.cookie, "lock test")));
    const A = toolCaller(await connect(base(), await createToken(base(), ada.cookie, "lock test")));
    expect(await B.fail("insert_blocks", { page_id: p.id, markdown: "EVIL" })).toMatch(/is locked/);
    expect(await A.fail("replace_page_content", { page_id: p.id, markdown: "EVIL" })).toMatch(/is locked/);
    expect(await B.fail("update_page", { page_id: p.id, title: "EVIL" })).toMatch(/is locked/);
    expect(await B.fail("update_page", { page_id: p.id, locked: false })).toMatch(/needs full access/);
    expect((await B.getPage(p.id)).locked).toBe(true);
    await B.call("add_comment", { page_id: p.id, text: "Can we reopen this?" });

    // In Bob's browser the page turned read only, but he can still comment on its text.
    const ed = readyEditor(bob.page);
    await expect(ed).toHaveAttribute("contenteditable", "false");
    await expect(bob.page.locator(".lit-topbar .lit-locked")).toBeVisible();
    await ed.getByText("Signed text.").dblclick();
    await bob.page.locator(".bn-formatting-toolbar [data-test='addcomment'], .bn-formatting-toolbar button[aria-label*='omment']").first().click();
    await bob.page.keyboard.type("Typo here?");
    await bob.page.getByRole("button", { name: "Send" }).click();
    await expect
      .poll(async () => (await A.call("list_comments", { page_id: p.id })).threads.map((x: any) => x.comments[0].text).sort())
      .toEqual(["Can we reopen this?", "Typo here?"]);
    await bob.page.keyboard.press("Escape");

    // Ada unlocks and renames in one call; everything is writable again, the idle open connection too.
    await A.call("update_page", { page_id: p.id, locked: false, title: `Charter v2 ${t}` });
    expect((await B.getPage(p.id)).title).toBe(`Charter v2 ${t}`);
    yAppendParagraph(idle.doc, "Bob live after unlock.");
    await B.call("insert_blocks", { page_id: p.id, markdown: "Bob's agent after unlock." });
    await expect(ed).toHaveAttribute("contenteditable", "true");
    await ed.getByText("Signed text.").click();
    await bob.page.keyboard.type(" Bob typed this.");
    await expect.poll(() => pageText(ada, p.id)).toContain("Bob typed this.");
    const text = await pageText(ada, p.id);
    expect(text).toContain("Bob live after unlock.");
    expect(text).toContain("Bob's agent after unlock.");
    expect(text).not.toContain("EVIL");
    for (const x of [writer, idle, owner]) x.close();
    await closeAll(ada, bob);
  });

  test("a locked database keeps its properties and views, rows stay editable unless locked themselves", async ({ browser }) => {
    const ada = await person(browser, "Ada");
    const bob = await person(browser, "Bob");
    const { db, alpha, beta } = await roadmap(ada);
    await invite(ada, db.id, [{ userId: bob.me.id }], "edit");
    const req = bob.page.request;
    expect((await ada.page.request.patch(`/api/pages/${db.id}`, { data: { locked: true } })).ok()).toBeTruthy();

    await bob.page.goto(`/p/${db.id}`);
    await expect(bob.page.locator(".lit-locked")).toHaveText("Database locked");
    await expect(bob.page.locator(".lit-locked")).toBeDisabled();

    // Properties and views are refused; rows are not.
    const schema = await req.patch(`/api/databases/${db.id}`, { data: { views: [] } });
    expect(schema.status()).toBe(423);
    expect((await schema.json()).error).toMatch(/^This database is locked/);
    expect((await req.patch(`/api/pages/${db.id}`, { data: { title: "EVIL" } })).status()).toBe(423);
    expect((await req.post(`/api/databases/${db.id}/rows`, { data: { title: "Gamma" } })).ok()).toBeTruthy();
    expect((await req.patch(`/api/pages/${beta.id}`, { data: { props: { notes: "Edited" } } })).ok()).toBeTruthy();

    // A locked row keeps its title and values (alone or in a batch); the batch changes nothing.
    expect((await ada.page.request.patch(`/api/pages/${alpha.id}`, { data: { locked: true } })).ok()).toBeTruthy();
    const one = await req.patch(`/api/pages/${alpha.id}`, { data: { title: "EVIL" } });
    expect(one.status()).toBe(423);
    expect((await one.json()).error).toMatch(/^The row "Alpha" is locked/);
    const batch = await req.patch(`/api/databases/${db.id}/rows`, {
      data: { rows: [{ id: beta.id, props: { notes: "EVIL" } }, { id: alpha.id, props: { notes: "EVIL" } }] },
    });
    expect(batch.status()).toBe(423);
    const live = yConnect(base(), bob.cookie, alpha.id);
    await live.synced;
    yAppendParagraph(live.doc, "EVIL in a locked row");

    // Agents: the same rules, with messages they can relay.
    const B = toolCaller(await connect(base(), await createToken(base(), bob.cookie, "lock test")));
    expect(await B.fail("add_database_property", { database_id: db.id, name: "Owner", type: "person" })).toMatch(/database is locked/);
    expect(await B.fail("update_database_row", { row_id: alpha.id, properties: { Notes: "EVIL" } })).toMatch(/row "Alpha" is locked/);
    expect(await B.fail("insert_blocks", { page_id: alpha.id, markdown: "EVIL" })).toMatch(/row "Alpha" is locked/);
    await B.call("update_database_row", { row_id: beta.id, properties: { Done: false } });
    await B.call("create_database_rows", { database_id: db.id, rows: [{ title: "Delta" }] });
    await sleep(1500);
    const check = yConnect(base(), ada.cookie, alpha.id);
    await check.synced;
    expect(yText(check.doc)).not.toContain("EVIL");
    check.close();
    expect(await pageText(ada, alpha.id)).not.toContain("EVIL");
    const d = await (await ada.page.request.get(`/api/databases/${db.id}`)).json();
    expect(d.schema.views.map((v: any) => v.id)).toEqual(["v_table", "v_board"]);
    expect(d.schema.properties.map((p: any) => p.name)).toEqual(["Name", "Status", "Done", "Notes"]);
    const byTitle = Object.fromEntries(d.rows.map((r: any) => [r.title, r]));
    expect(Object.keys(byTitle).sort()).toEqual(["Alpha", "Beta", "Delta", "Gamma"]);
    expect(byTitle.Alpha.props.notes).toBe("First");
    expect(byTitle.Beta.props).toMatchObject({ notes: "Edited", done: false });

    // In the browser: rows can be added and edited, but not the locked row, the properties or the views.
    await bob.page.addInitScript((id) => localStorage.setItem(`lit-db-view:${id}`, "v_table"), db.id);
    await bob.page.goto(`/p/${db.id}`);
    const row = (title: string) => bob.page.locator(".lit-db-tr", { has: bob.page.locator(".lit-db-title-text", { hasText: new RegExp(`^${title}$`) }) });
    await expect(row("Alpha")).toBeVisible();
    for (const sel of [".lit-db-th-add", ".lit-db-tab-add", ".lit-db-resizer"]) await expect(bob.page.locator(sel), sel).toHaveCount(0);
    await expect(bob.page.locator(".lit-db-tools").getByTitle("View settings")).toHaveCount(0);
    await expect(bob.page.locator(".lit-db-newrow")).toBeVisible();
    await expect(bob.page.locator(".lit-db-new-main")).toBeVisible();
    await bob.page.locator(".lit-db-th", { hasText: "Notes" }).click();
    await expect(bob.page.locator(".lit-popover")).toHaveCount(0);
    await row("Alpha").locator('[data-cell$=":notes"]').click();
    await expect(bob.page.locator(".lit-popover")).toHaveCount(0);
    await row("Gamma").locator('[data-cell$=":notes"]').click();
    await expect(bob.page.locator(".lit-db-textarea")).toBeVisible();
    await bob.page.keyboard.type("Gamma notes");
    await bob.page.keyboard.press("Enter");
    await expect(row("Gamma").locator('[data-cell$=":notes"]')).toHaveText("Gamma notes");
    await expect
      .poll(async () => (await (await ada.page.request.get(`/api/databases/${db.id}`)).json()).rows.find((r: any) => r.title === "Gamma")?.props.notes)
      .toBe("Gamma notes");
    // The locked row's peek is read only (Bob can still comment there).
    await row("Alpha").hover();
    await row("Alpha").locator(".lit-db-title-text").click();
    const peek = bob.page.locator(".lit-db-peek");
    await expect(peek.locator(".lit-db-peek-title")).toHaveAttribute("readonly", "");
    await expect(peek.locator(".lit-editor:not(.lit-loading) .bn-editor").first()).toHaveAttribute("contenteditable", "false");
    await expect(peek.getByText("Add a property")).toHaveCount(0);

    // A row opened as a full page knows its database is locked too: values change, properties don't.
    await bob.page.goto(`/p/${beta.id}`);
    const props = bob.page.locator(".lit-db-rowprops");
    const notes = props.locator(".lit-db-rowprop").filter({ has: bob.page.locator(".lit-db-rowprop-name", { hasText: /^Notes$/ }) });
    await expect(notes).toBeVisible();
    await expect(props.getByText("Add a property")).toHaveCount(0);
    await notes.locator(".lit-db-rowprop-name").click();
    await expect(bob.page.locator(".lit-popover")).toHaveCount(0);
    await notes.locator(".lit-db-rowprop-value").click();
    await expect(bob.page.locator(".lit-db-textarea")).toBeVisible();
    await bob.page.keyboard.press("Escape");
    // Unlocked, the property menus come back without a reload.
    expect((await ada.page.request.patch(`/api/pages/${db.id}`, { data: { locked: false } })).ok()).toBeTruthy();
    await expect(props.getByText("Add a property")).toBeVisible();
    await notes.locator(".lit-db-rowprop-name").click();
    await expect(bob.page.locator(".lit-popover")).toBeVisible();
    await bob.page.keyboard.press("Escape");
    live.close();
    await closeAll(ada, bob);
  });});

test.describe("sharing: search and access requests", () => {

  test("access requests: ask from the page you cannot open, approve at a level or decline in the Inbox", async ({ browser }) => {
    const ada = await person(browser, "Ada");
    const bob = await person(browser, "Bob");
    const cleo = await person(browser, "Cleo");
    const p = await apiPage(ada.page, { title: `Salary bands ${tag()}`, isPrivate: true });
    const inboxOf = async (who: Person) => (await (await who.page.request.get("/api/inbox?view=all")).json()).items as any[];
    const badge = (who: Person) => who.page.locator(".lit-sidebar .lit-inbox-btn .lit-inbox-badge");

    // Bob follows a link to the page: it "couldn't be found", with a way to ask.
    await bob.page.goto(`/p/${p.id}`);
    const gone = bob.page.locator(".lit-notfound");
    await expect(gone).toBeVisible();
    await expect(gone).not.toContainText("Salary");
    const [res] = await Promise.all([
      bob.page.waitForResponse((r) => r.url().includes("/access-request")),
      gone.getByRole("button", { name: "Request access" }).click(),
    ]);
    // The answer says nothing about the page: the same as for a page that does not exist.
    expect(await res.json()).toEqual({ ok: true });
    const missing = await bob.page.request.post("/api/pages/nosuchpage123/access-request", { data: {} });
    expect([missing.status(), await missing.json()]).toEqual([200, { ok: true }]);
    await expect(gone.locator(".lit-request-access-sent")).toContainText("Request sent");
    await expect(gone.getByRole("button", { name: "Request access" })).toHaveCount(0);
    await bob.page.reload();
    await expect(gone.locator(".lit-request-access-sent")).toBeVisible(); // remembered in this browser

    // Ada (full access) gets it in her Inbox, once, also when Bob asks again.
    await expect(badge(ada)).toHaveText("1", { timeout: 15_000 });
    expect((await bob.page.request.post(`/api/pages/${p.id}/access-request`, { data: {} })).ok()).toBeTruthy();
    const asked = (await inboxOf(ada)).filter((i) => i.type === "access_request");
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ actor: { id: bob.me.id }, page: { id: p.id }, meta: { email: bob.me.email, status: "pending", level: "view" } });
    // Cleo asks too. Nobody else hears about either request, and Bob's own inbox has nothing.
    expect((await cleo.page.request.post(`/api/pages/${p.id}/access-request`, { data: {} })).ok()).toBeTruthy();
    await expect(badge(ada)).toHaveText("2", { timeout: 15_000 });
    expect(await inboxOf(bob)).toEqual([]);
    expect(await inboxOf(cleo)).toEqual([]);

    // Only someone with full access can answer a request; for anyone else it does not exist.
    const reqId = asked[0].meta.requestId as string;
    expect((await cleo.page.request.post(`/api/access-requests/${reqId}/approve`, { data: { level: "full" } })).status()).toBe(404);
    expect((await bob.page.request.post(`/api/access-requests/${reqId}/approve`, { data: {} })).status()).toBe(404);
    expect(await levelOf(bob, p.id)).toBeNull();

    // Approve Bob as "Can comment" from the Inbox row.
    await ada.page.locator(".lit-sidebar .lit-inbox-btn").click();
    const panel = ada.page.locator(".lit-inbox-panel");
    const bobRow = panel.locator(".lit-inbox-item[data-type='access_request']", { hasText: bob.name });
    await expect(bobRow).toContainText(`${bob.name} requested access to ${p.title}`);
    await expect(bobRow.locator(".lit-inbox-request-email")).toHaveText(bob.me.email);
    await expect(bobRow.locator(".lit-inbox-request-actions button")).toHaveText(["Can view", "Approve", "Decline"]);
    await bobRow.getByRole("button", { name: "Access level" }).click();
    await pick(ada.page, "Can comment");
    await bobRow.getByRole("button", { name: "Approve" }).click();
    await expect(bobRow.locator(".lit-inbox-prop-name")).toHaveText("Approved · Can comment");
    await expect(bobRow.getByRole("button", { name: "Approve" })).toHaveCount(0);
    await expect(ada.page).not.toHaveURL(new RegExp(`/p/${p.id}`)); // answering does not open the page
    expect(await levelOf(bob, p.id)).toBe("comment");
    // Bob is told like for any invite, and the page opens for him live. He is looking at it,
    // so the notice is already read (features/inbox/data, useSeenPage).
    await expect(bob.page.locator(".lit-notfound")).toHaveCount(0);
    await expect(bob.page.locator(".lit-topbar .lit-access-chip")).toHaveText("Can comment", { timeout: 15_000 });
    await expect.poll(async () => (await inboxOf(bob))[0]).toMatchObject({ type: "shared", page: { id: p.id }, meta: { level: "comment" } });
    await expect.poll(async () => !!(await inboxOf(bob))[0].readAt).toBe(true);
    await expect(badge(bob)).toHaveCount(0);
    // A second answer is refused.
    expect((await ada.page.request.post(`/api/access-requests/${reqId}/decline`, { data: {} })).status()).toBe(409);

    // Decline Cleo: no access, no notification for her, and asking again right away changes nothing.
    const cleoRow = panel.locator(".lit-inbox-item[data-type='access_request']", { hasText: cleo.name });
    await cleoRow.getByRole("button", { name: "Decline" }).click();
    await expect(cleoRow.locator(".lit-inbox-prop-name")).toHaveText("Declined");
    expect(await levelOf(cleo, p.id)).toBeNull();
    expect(await inboxOf(cleo)).toEqual([]);
    expect((await cleo.page.request.post(`/api/pages/${p.id}/access-request`, { data: {} })).ok()).toBeTruthy();
    expect((await inboxOf(ada)).filter((i) => i.type === "access_request" && i.meta.status === "pending")).toEqual([]);
    await expect(badge(ada)).toHaveCount(0);

    // "Request edit access" in the Share menu of someone who can only comment.
    const share = await openShare(bob.page);
    await share.getByRole("button", { name: "Request edit access" }).click();
    await expect(share.getByRole("button", { name: "Request sent" })).toBeDisabled();
    await expect(badge(ada)).toHaveText("1", { timeout: 15_000 });
    const again = (await inboxOf(ada)).filter((i) => i.type === "access_request" && i.meta.status === "pending");
    expect(again).toHaveLength(1);
    expect(again[0]).toMatchObject({ actor: { id: bob.me.id }, meta: { level: "edit", requestId: reqId } });
    const editRow = panel.locator(".lit-inbox-item[data-type='access_request']", { hasText: bob.name });
    await expect(editRow).toHaveCount(1); // the earlier round was replaced
    await expect(editRow.locator(".lit-inbox-request-actions button").first()).toHaveText("Can edit");
    await editRow.getByRole("button", { name: "Approve" }).click();
    await expect(editRow.locator(".lit-inbox-prop-name")).toHaveText("Approved · Can edit");
    expect(await levelOf(bob, p.id)).toBe("edit");
    // Asking for what you already have, or for full access, does nothing.
    expect((await bob.page.request.post(`/api/pages/${p.id}/access-request`, { data: { level: "edit" } })).ok()).toBeTruthy();
    expect((await bob.page.request.post(`/api/pages/${p.id}/access-request`, { data: { level: "full" } })).status()).toBe(400);
    expect((await inboxOf(ada)).filter((i) => i.type === "access_request" && i.meta.status === "pending")).toEqual([]);

    // The hourly limit counts every try, also for pages that do not exist.
    const dan = await person(browser, "Dan");
    const tries = [];
    for (let i = 0; i < 11; i++) tries.push((await dan.page.request.post(`/api/pages/missing${i}/access-request`, { data: {} })).status());
    expect(tries).toEqual([...Array(10).fill(200), 429]);
    expect((await dan.page.request.post(`/api/pages/${p.id}/access-request`, { data: {} })).status()).toBe(429);
    await closeAll(ada, bob, cleo, dan);
  });

});
