// Inbox: notifications for @mentions, comments, person assignments and invites, with two or
// three people in separate browsers; live badge updates, opening, read/archive,
// and visibility (nobody hears about pages they cannot see).
import type { Browser, Page } from "@playwright/test";
import { test, expect, signIn, newPage, editor, pageErrors, apiPage, openPageMenu } from "./fixtures";

type Me = { id: string; name: string; email: string };
type Item = { id: string; type: string; snippet: string; readAt: number | null; archivedAt: number | null; page: { id: string }; meta: any };

let n = 0;
/** Short unique tag per person, so the @ menu finds exactly them. */
const tag = () => `${Date.now().toString(36).slice(-5)}${(n++).toString(36)}`;

async function person(browser: Browser, first: string) {
  const t = tag();
  const name = `${first} ${t}`;
  const page = await signIn(browser, name);
  const me = (await (await page.request.get("/auth/me")).json()).user as Me;
  return { page, me, name, t };
}
type Person = Awaited<ReturnType<typeof person>>;

async function inbox(page: Page, view = "inbox"): Promise<{ items: Item[]; unread: number }> {
  const r = await page.request.get(`/api/inbox?view=${view}`);
  expect(r.ok(), await r.text()).toBeTruthy();
  return r.json();
}

const badge = (page: Page) => page.locator(".lit-sidebar .lit-inbox-btn .lit-inbox-badge");

async function openInbox(page: Page) {
  const panel = page.locator(".lit-inbox-panel");
  if (!(await panel.isVisible())) await page.locator(".lit-sidebar .lit-inbox-btn").click();
  await expect(panel).toBeVisible();
  return panel;
}

/** Agent-style write (REST, the caller's session): insert blocks at the end of a page. */
async function insertBlocks(page: Page, pageId: string, body: Record<string, unknown>) {
  const r = await page.request.post(`/api/agent/pages/${pageId}/blocks`, { data: body });
  expect(r.ok(), await r.text()).toBeTruthy();
  return r.json();
}
const mentionBlock = (userId: string, before = "Hey ", after = " have a look") => ({
  blocks: [{ type: "paragraph", content: [before, { type: "mention", props: { user: userId } }, after] }],
});

/** Type @ and pick a person in the editor's mention menu. */
async function typeMention(page: Page, who: Person) {
  await page.keyboard.type(`@${who.t}`);
  await page.locator(".bn-suggestion-menu-item", { hasText: who.name }).first().click();
}

async function closeAll(...people: Person[]) {
  for (const p of people) expect(pageErrors(p.page), `browser errors for ${p.name}`).toEqual([]);
  for (const p of people) await p.page.context().close();
}

test.describe("inbox", () => {

  test("an @mention notifies the person live; opening it goes to the block and marks it read @smoke", async ({ browser }) => {
    const sam = await person(browser, "Sam");
    const maya = await person(browser, "Maya");
    await expect(sam.page.locator(".lit-sidebar .lit-inbox-btn")).toBeVisible();
    await expect(badge(sam.page)).toHaveCount(0);

    const p = await newPage(maya.page, { title: `Launch plan ${maya.t}` });
    const ed = await editor(maya.page);
    await ed.click();
    await maya.page.keyboard.type("Kickoff notes for ");
    await typeMention(maya.page, sam);
    await maya.page.keyboard.type("please review");
    await expect(ed.locator(".lit-user-mention")).toHaveText(`@${sam.name}`);

    // The badge updates live (no reload), only for Sam.
    await expect(badge(sam.page)).toHaveText("1", { timeout: 15_000 });
    expect((await inbox(maya.page)).items).toHaveLength(0);

    // Push the mention far down the page so opening it has to scroll.
    await insertBlocks(maya.page, p.id, { at: "start", markdown: Array.from({ length: 45 }, (_, i) => `Filler paragraph ${i + 1}`).join("\n\n") });

    const panel = await openInbox(sam.page);
    const item = panel.locator(".lit-inbox-item").first();
    await expect(item).toContainText(`${maya.name} mentioned you in Launch plan ${maya.t}`);
    await expect(item.locator(".lit-inbox-snippet")).toContainText(`Kickoff notes for @${sam.name}`);
    await expect(item).toHaveClass(/lit-unread/);
    await expect(item.locator(".lit-inbox-time")).toHaveText(/Just now|\dm ago/);
    const original = sam.page.url();
    const opened = sam.page.context().waitForEvent("page");
    await item.locator(".lit-inbox-page-title").click({ button: "middle" });
    const tab = await opened;
    await expect(tab).toHaveURL(new RegExp("/p/" + p.id + ".*#"));
    // Middle-click alone doesn't read it; the page showing in that tab does (see the next test).
    await expect(tab.locator(".lit-user-mention").first()).toBeVisible();
    await tab.close();
    await expect(sam.page).toHaveURL(original);
    await expect(item).not.toHaveClass(/lit-unread/);
    const [mention] = (await inbox(sam.page)).items;
    expect((await sam.page.request.patch(`/api/inbox/${mention.id}`, { data: { read: false } })).ok()).toBeTruthy();
    await expect(item).toHaveClass(/lit-unread/);
    await item.click();
    await expect(sam.page).toHaveURL(new RegExp(`/p/${p.id}`));
    const block = sam.page.locator(".lit-page .bn-block-outer", { has: sam.page.locator(".lit-user-mention") });
    await expect(block).toBeInViewport();
    await expect(sam.page.locator(".lit-inbox-flash")).toHaveCount(1);
    await expect(item).not.toHaveClass(/lit-unread/);
    await expect(badge(sam.page)).toHaveCount(0);
    expect((await inbox(sam.page)).unread).toBe(0);
    // A click in the page closes the panel.
    await block.click();
    await expect(sam.page.locator(".lit-inbox-panel")).toHaveCount(0);

    // Re-saves never notify twice: more typing, and an agent rewriting the page with the same mention.
    await maya.page.keyboard.type(" and more words");
    await maya.page.waitForTimeout(2500);
    const md = await (await maya.page.request.get(`/api/agent/pages/${p.id}?format=blocks`)).json();
    const r = await maya.page.request.put(`/api/agent/pages/${p.id}/content`, { data: { blocks: md.blocks } });
    expect(r.ok(), await r.text()).toBeTruthy();
    expect((await inbox(sam.page)).items).toHaveLength(1);

    // No notification for mentioning yourself.
    await ed.click();
    await maya.page.keyboard.press("End");
    await maya.page.keyboard.press("Enter");
    await typeMention(maya.page, maya);
    await maya.page.waitForTimeout(2500);
    expect((await inbox(maya.page)).items).toHaveLength(0);
    await closeAll(sam, maya);
  });

  test("comments: a reply notifies the thread starter, @Name in a comment and page followers", async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const sam = await person(browser, "Sam");
    const alex = await person(browser, "Alex");
    // Maya created the page: she follows it.
    const p = await apiPage(maya.page, { title: `Roadmap ${maya.t}` });
    await insertBlocks(maya.page, p.id, { markdown: "We ship the beta in March." });

    // Sam comments on text in the editor and names Alex.
    await sam.page.goto(`/p/${p.id}`);
    const ed = await editor(sam.page);
    await ed.getByText("beta").dblclick();
    await sam.page.locator(".bn-formatting-toolbar [data-test='addcomment'], .bn-formatting-toolbar button[aria-label*='omment']").first().click();
    await sam.page.keyboard.type(`Is March realistic? @${alex.t}`);
    await sam.page.locator(".bn-suggestion-menu-item", { hasText: alex.name }).click(); // a mention chip
    await sam.page.getByRole("button", { name: "Send" }).click();
    await expect(ed.locator(".bn-thread-mark")).toContainText("beta");

    await expect(badge(maya.page)).toHaveText("1", { timeout: 15_000 });
    await expect(badge(alex.page)).toHaveText("1", { timeout: 15_000 });
    const mp = await openInbox(maya.page);
    await expect(mp.locator(".lit-inbox-item").first()).toContainText(`${sam.name} commented in Roadmap ${maya.t}`);
    await expect(mp.locator(".lit-inbox-item .lit-inbox-snippet").first()).toHaveText(`Is March realistic? @${alex.name}`);
    const ap = await openInbox(alex.page);
    await expect(ap.locator(".lit-inbox-item").first()).toContainText(`${sam.name} mentioned you in a comment in Roadmap ${maya.t}`);
    expect((await inbox(sam.page)).items).toHaveLength(0);

    // Maya replies in the thread: Sam (who started it) hears about it; Alex is not in the thread.
    const threads = await (await maya.page.request.get(`/api/agent/pages/${p.id}/comments`)).json();
    const threadId = threads.threads[0].threadId;
    const rr = await maya.page.request.post(`/api/agent/pages/${p.id}/comments/${threadId}/replies`, { data: { text: "Yes, if QA starts Monday." } });
    expect(rr.ok(), await rr.text()).toBeTruthy();
    await expect(badge(sam.page)).toHaveText("1", { timeout: 15_000 });
    expect((await inbox(alex.page)).items).toHaveLength(1);
    expect((await inbox(maya.page)).items).toHaveLength(1); // not for her own reply

    // Opening the reply goes to the commented text and opens the thread.
    await sam.page.goto("/");
    const sp = await openInbox(sam.page);
    const reply = sp.locator(".lit-inbox-item").first();
    await expect(reply).toContainText(`${maya.name} replied to your comment in Roadmap ${maya.t}`);
    await expect(reply.locator(".lit-inbox-snippet")).toHaveText("Yes, if QA starts Monday.");
    await reply.click();
    await expect(sam.page).toHaveURL(new RegExp(`/p/${p.id}`));
    await expect(sam.page.locator(".bn-thread").filter({ hasText: "Yes, if QA starts Monday." }).first()).toBeVisible();
    await expect(badge(sam.page)).toHaveCount(0);

    // "Notify me" in the page menu: Sam commented, so he gets all comments.
    // With "Replies and @mentions" new comments by others stop, until he picks "All comments" again.
    await sam.page.keyboard.press("Escape");
    let menu = await openPageMenu(sam.page);
    await expect(menu.locator(".lit-menu-item", { hasText: /Follow|Unfollow/ })).toHaveCount(0);
    const notify = menu.locator(".lit-menu-item", { hasText: "Notify me" });
    await expect(notify).toContainText("All comments");
    await notify.click();
    let levels = sam.page.locator(".lit-popover").last().locator(".lit-inbox-notify-option");
    await expect(levels).toHaveText(["All comments", "Replies and @mentions"]);
    await expect(levels.nth(0)).toHaveAttribute("aria-checked", "true");
    await levels.nth(1).click();
    await expect(sam.page.locator(".lit-popover")).toHaveCount(0);
    // The choice is saved in the background once the menu closes.
    await expect.poll(async () => (await sam.page.request.get(`/api/inbox/follow/${p.id}`)).json()).toEqual({ following: false, level: "replies" });
    const comment = (text: string) => alex.page.request.post(`/api/agent/pages/${p.id}/comments`, { data: { text } });
    expect((await comment("Alex has a new question")).ok()).toBeTruthy();
    await expect(badge(maya.page)).toHaveText("2", { timeout: 15_000 }); // Maya still follows her page
    expect((await inbox(sam.page, "all")).items.map((i) => i.snippet)).not.toContain("Alex has a new question");
    menu = await openPageMenu(sam.page);
    await expect(menu.locator(".lit-menu-item", { hasText: "Notify me" })).toContainText("Replies and @mentions");
    await menu.locator(".lit-menu-item", { hasText: "Notify me" }).click();
    levels = sam.page.locator(".lit-popover").last().locator(".lit-inbox-notify-option");
    await expect(levels.nth(1)).toHaveAttribute("aria-checked", "true");
    await levels.nth(0).click();
    await expect.poll(async () => (await (await sam.page.request.get(`/api/inbox/follow/${p.id}`)).json()).level).toBe("all");
    expect((await comment("And one more")).ok()).toBeTruthy();
    await expect(badge(sam.page)).toHaveText("1", { timeout: 15_000 });
    await closeAll(maya, sam, alex);
  });

  test("seeing something in place reads it: a page its mentions, an open discussion its comments", async ({ browser }) => {
    const sam = await person(browser, "Sam");
    const maya = await person(browser, "Maya");
    // Sam created the page, so he follows its comments.
    const p = await apiPage(sam.page, { title: `Budget ${sam.t}` });
    await insertBlocks(sam.page, p.id, { markdown: "Travel costs went up." });
    await sam.page.goto("/");
    await insertBlocks(maya.page, p.id, mentionBlock(sam.me.id));
    const blocks = (await (await maya.page.request.get(`/api/agent/pages/${p.id}?format=blocks`)).json()).blocks;
    const blockId = blocks.find((b: { content?: unknown }) => JSON.stringify(b.content ?? "").includes("Travel costs")).id;
    const comment = await maya.page.request.post(`/api/agent/pages/${p.id}/comments`, { data: { text: "Can we cut this?", blockId, quote: "Travel costs" } });
    expect(comment.ok(), await comment.text()).toBeTruthy();
    await expect(badge(sam.page)).toHaveText("2", { timeout: 15_000 });

    // Opening the page reads the mention, not the comment: that one is in the margin.
    await sam.page.goto(`/p/${p.id}`);
    await expect(sam.page.locator(".lit-user-mention").first()).toBeVisible();
    await expect(badge(sam.page)).toHaveText("1");
    await expect.poll(async () => (await inbox(sam.page)).items.map((i) => [i.type, !!i.readAt]).sort())
      .toEqual([["comment", false], ["mention", true]]);

    // Opening the discussion reads it, and replies arriving while it stays open are read too.
    const threadId = (await (await sam.page.request.get(`/api/agent/pages/${p.id}/comments`)).json()).threads[0].threadId;
    await sam.page.goto(`/p/${p.id}?thread=${threadId}`);
    await expect(sam.page.locator(".bn-thread").filter({ hasText: "Can we cut this?" }).first()).toBeVisible();
    await expect(badge(sam.page)).toHaveCount(0);
    const reply = await maya.page.request.post(`/api/agent/pages/${p.id}/comments/${threadId}/replies`, { data: { text: "Or move it to Q3." } });
    expect(reply.ok(), await reply.text()).toBeTruthy();
    await expect(sam.page.locator(".bn-thread").filter({ hasText: "Or move it to Q3." }).first()).toBeVisible({ timeout: 15_000 });
    await expect.poll(async () => (await inbox(sam.page)).items.map((i) => [i.type, !!i.readAt]))
      .toEqual([["comment", true], ["comment", true], ["mention", true]]);
    await expect(badge(sam.page)).toHaveCount(0);

    // Seen only by Sam: Maya's own Inbox and other pages are untouched, and the endpoint checks its input.
    const other = await apiPage(maya.page, { title: `Other ${maya.t}` });
    await insertBlocks(maya.page, other.id, mentionBlock(sam.me.id));
    await expect(badge(sam.page)).toHaveText("1", { timeout: 15_000 });
    expect((await (await maya.page.request.post("/api/inbox/seen", { data: { pageId: other.id } })).json()).changed).toBe(0);
    expect((await inbox(sam.page)).unread).toBe(1);
    expect((await sam.page.request.post("/api/inbox/seen", { data: { pageId: ["x"] } })).status()).toBe(400);
    await closeAll(sam, maya);
  });

  test("assigning someone in a person property notifies them; re-saves and self-assignment do not", async ({ browser }) => {
    const sam = await person(browser, "Sam");
    const maya = await person(browser, "Maya");
    const dbp = await apiPage(maya.page, { title: `Tasks ${maya.t}`, kind: "database" });
    const db = await (await maya.page.request.get(`/api/databases/${dbp.id}`)).json();
    const patch = await maya.page.request.patch(`/api/databases/${dbp.id}`, {
      data: { properties: [...db.schema.properties, { id: "assignee", name: "Assignee", type: "person" }] },
    });
    expect(patch.ok()).toBeTruthy();
    const row = await (await maya.page.request.post(`/api/databases/${dbp.id}/rows`, { data: { title: `Fix login bug ${maya.t}` } })).json();
    expect((await inbox(sam.page)).items).toHaveLength(0);

    const assign = (ids: string[]) => maya.page.request.patch(`/api/pages/${row.id}`, { data: { props: { assignee: ids } } });
    expect((await assign([sam.me.id])).ok()).toBeTruthy();
    await expect(badge(sam.page)).toHaveText("1", { timeout: 15_000 });
    const panel = await openInbox(sam.page);
    const item = panel.locator(".lit-inbox-item").first();
    await expect(item).toContainText(`${maya.name} assigned you to Fix login bug ${maya.t}`);
    await expect(item.locator(".lit-inbox-prop")).toContainText("Assignee");
    await expect(item.locator(".lit-inbox-prop")).toContainText(`in Tasks ${maya.t}`);

    // Saving the row again (title, same people) and assigning yourself: nothing new.
    await maya.page.request.patch(`/api/pages/${row.id}`, { data: { title: `Fix login bug ${maya.t}!` } });
    expect((await assign([sam.me.id, maya.me.id])).ok()).toBeTruthy();
    expect((await inbox(sam.page)).items).toHaveLength(1);
    expect((await inbox(maya.page)).items).toHaveLength(0);

    // A row created with an assignee notifies at once.
    await maya.page.request.post(`/api/databases/${dbp.id}/rows`, { data: { title: `Write docs ${maya.t}`, props: { assignee: [sam.me.id] } } });
    await expect(badge(sam.page)).toHaveText("2", { timeout: 15_000 });

    await expect(panel.locator(".lit-inbox-item").first()).toContainText(`assigned you to Write docs ${maya.t}`);
    await panel.locator(".lit-inbox-item", { hasText: `Fix login bug ${maya.t}!` }).click();
    await expect(sam.page).toHaveURL(new RegExp(`/p/${row.id}`));
    await expect(badge(sam.page)).toHaveText("1");
    await closeAll(sam, maya);
  });

  test("mark read and unread, archive, filters, mark all as read and archive all", async ({ browser }) => {
    const sam = await person(browser, "Sam");
    const maya = await person(browser, "Maya");
    for (const title of ["Alpha", "Beta", "Gamma"]) {
      const p = await apiPage(maya.page, { title: `${title} ${maya.t}` });
      await insertBlocks(maya.page, p.id, mentionBlock(sam.me.id));
    }
    await expect(badge(sam.page)).toHaveText("3", { timeout: 15_000 });
    const panel = await openInbox(sam.page);
    const items = panel.locator(".lit-inbox-item");
    await expect(items).toHaveCount(3);
    await expect(items.first()).toContainText(`Gamma ${maya.t}`); // newest first

    // Hover actions: mark read, then unread again.
    const first = items.first();
    await first.hover();
    await first.getByRole("button", { name: "Mark as read", exact: true }).click();
    await expect(first).not.toHaveClass(/lit-unread/);
    await expect(badge(sam.page)).toHaveText("2");
    await first.hover();
    await first.getByRole("button", { name: "Mark as unread", exact: true }).click();
    await expect(first).toHaveClass(/lit-unread/);
    await expect(badge(sam.page)).toHaveText("3");

    // Archive one: it leaves the inbox and shows under Archived, from where it can come back.
    const beta = items.filter({ hasText: `Beta ${maya.t}` });
    await beta.hover();
    await beta.getByRole("button", { name: "Archive", exact: true }).click();
    await expect(items).toHaveCount(2);
    await expect(badge(sam.page)).toHaveText("2");
    await panel.getByRole("button", { name: "Filter", exact: true }).click();
    await sam.page.locator(".lit-popover .lit-menu-item", { hasText: /^Archived$/ }).click();
    await expect(panel.locator(".lit-inbox-title")).toHaveText("Archived");
    await expect(items).toHaveCount(1);
    await expect(items.first()).toContainText(`Beta ${maya.t}`);
    await items.first().hover();
    await items.first().getByRole("button", { name: "Move to inbox", exact: true }).click();
    await expect(items).toHaveCount(0);
    await expect(panel.locator(".lit-inbox-empty")).toContainText("No archived notifications");
    await panel.locator(".lit-inbox-chip", { hasText: "Archived" }).click();
    await expect(panel.locator(".lit-inbox-title")).toHaveText("Inbox");
    await expect(items).toHaveCount(3);

    // Mark all as read, then archive all.
    await panel.getByRole("button", { name: "More", exact: true }).click();
    await sam.page.locator(".lit-popover .lit-menu-item", { hasText: "Mark all as read" }).click();
    await expect(panel.locator(".lit-inbox-item.lit-unread")).toHaveCount(0);
    await expect(badge(sam.page)).toHaveCount(0);
    await panel.getByRole("button", { name: "More", exact: true }).click();
    await sam.page.locator(".lit-popover .lit-menu-item", { hasText: "Archive all" }).click();
    await expect(items).toHaveCount(0);
    await expect(panel.locator(".lit-inbox-empty")).toContainText("You're all caught up");
    expect((await inbox(sam.page, "archived")).items).toHaveLength(3);

    // Escape closes the panel.
    await sam.page.keyboard.press("Escape");
    await expect(sam.page.locator(".lit-inbox-panel")).toHaveCount(0);
    await closeAll(sam, maya);
  });

  test("nobody is notified about pages they cannot see", async ({ browser }) => {
    const sam = await person(browser, "Sam");
    const maya = await person(browser, "Maya");
    // Maya's private page: a mention, a comment naming Sam, and a private database assigning him.
    const secret = await apiPage(maya.page, { title: `Secret ${maya.t}`, isPrivate: true });
    await insertBlocks(maya.page, secret.id, mentionBlock(sam.me.id));
    const c = await maya.page.request.post(`/api/agent/pages/${secret.id}/comments`, { data: { text: `@${sam.name} look` } });
    expect(c.ok()).toBeTruthy();
    const dbp = await apiPage(maya.page, { title: `Private tasks ${maya.t}`, kind: "database", isPrivate: true });
    const db = await (await maya.page.request.get(`/api/databases/${dbp.id}`)).json();
    await maya.page.request.patch(`/api/databases/${dbp.id}`, { data: { properties: [...db.schema.properties, { id: "owner", name: "Owner", type: "person" }] } });
    await maya.page.request.post(`/api/databases/${dbp.id}/rows`, { data: { title: "Hidden task", props: { owner: [sam.me.id] } } });
    // Sam cannot even open it, and has nothing in his inbox.
    expect([403, 404]).toContain((await sam.page.request.get(`/api/pages/${secret.id}`)).status());
    expect(await inbox(sam.page, "all")).toEqual({ items: [], nextCursor: null, unread: 0 });

    // Visibility is checked again when listing: a page moved to the trash drops out.
    const open = await apiPage(maya.page, { title: `Open ${maya.t}` });
    await insertBlocks(maya.page, open.id, mentionBlock(sam.me.id));
    await expect(badge(sam.page)).toHaveText("1", { timeout: 15_000 });
    expect((await maya.page.request.delete(`/api/pages/${open.id}`)).ok()).toBeTruthy();
    expect((await inbox(sam.page)).items).toHaveLength(0);
    expect((await (await sam.page.request.get("/api/inbox/count")).json()).unread).toBe(0);
    await expect(badge(sam.page)).toHaveCount(0);

    // ... and so does a page whose access was taken away after the notification.
    const r = await maya.page.request.post(`/api/pages/${secret.id}/sharing/invite`, { data: { people: [{ userId: sam.me.id }], level: "comment" } });
    expect(r.ok(), await r.text()).toBeTruthy();
    await expect(badge(sam.page)).toHaveText("1", { timeout: 15_000 });
    // Nothing from before the share leaks out: only the invite is there.
    expect((await inbox(sam.page, "all")).items.map((i) => i.type)).toEqual(["shared"]);
    const rm = await maya.page.request.patch(`/api/pages/${secret.id}/sharing/people`, { data: { type: "user", id: sam.me.id, level: "none" } });
    expect(rm.ok(), await rm.text()).toBeTruthy();
    expect(await inbox(sam.page, "all")).toEqual({ items: [], nextCursor: null, unread: 0 });
    await expect(badge(sam.page)).toHaveCount(0); // live: access changes refresh the inbox
    await closeAll(sam, maya);
  });
});
