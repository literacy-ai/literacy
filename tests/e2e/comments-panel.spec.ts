// The comments panel, page-level discussions, comment permissions with several people (UI and
// server enforcement), live updates between people, and what comments send to the Inbox.
import type { Browser, Locator, Page } from "@playwright/test";
import { test, expect, signIn, editor, pageErrors, apiPage, watchErrors } from "./fixtures";

type Me = { id: string; name: string };

let n = 0;
const tag = () => `${Date.now().toString(36).slice(-5)}${(n++).toString(36)}`;

async function person(browser: Browser, first: string) {
  const t = tag();
  const name = `${first} ${t}`;
  const page = await signIn(browser, name);
  const me = (await (await page.request.get("/auth/me")).json()).user as Me;
  return { page, me, name, t };
}
type Person = Awaited<ReturnType<typeof person>>;

type Item = { id: string; type: string; snippet: string; threadId: string | null; commentId: string | null; actor: { id: string } | null };
const inbox = async (p: Person, view = "inbox") => (await (await p.page.request.get(`/api/inbox?view=${view}`)).json()).items as Item[];
const badge = (page: Page) => page.locator(".lit-sidebar .lit-inbox-btn .lit-inbox-badge");

async function share(owner: Person, pageId: string, who: Person, level: string) {
  const r = await owner.page.request.post(`/api/pages/${pageId}/sharing/invite`, { data: { people: [{ userId: who.me.id }], level } });
  expect(r.ok(), await r.text()).toBeTruthy();
  await expect.poll(async () => (await inbox(who)).some((i) => i.type === "shared")).toBe(true);
  await who.page.request.post("/api/inbox/mark", { data: { ids: "all", archived: true } });
}

async function closeAll(...people: Person[]) {
  for (const p of people) expect(pageErrors(p.page), `browser errors for ${p.name}`).toEqual([]);
  for (const p of people) await p.page.context().close();
}

/** A private page with some text (not opened). */
async function makePage(owner: Person, markdown: string, title = `Notes ${owner.t}`) {
  const p = await apiPage(owner.page, { title, isPrivate: true });
  const r = await owner.page.request.post(`/api/agent/pages/${p.id}/blocks`, { data: { markdown } });
  expect(r.ok(), await r.text()).toBeTruthy();
  return p.id;
}

/** Open a page and wait for its text. */
async function open(p: Person, id: string, text: string) {
  await p.page.goto(`/p/${id}`);
  const ed = await editor(p.page);
  await expect(ed).toContainText(text);
  return ed;
}

/** A comment on text, through the agent API (fast setup). */
async function apiComment(p: Person, pageId: string, quote: string, text: string) {
  const r = await p.page.request.post(`/api/agent/pages/${pageId}/comments`, { data: { quote, text } });
  expect(r.ok(), await r.text()).toBeTruthy();
  return (await r.json()) as { threadId: string; commentId: string };
}
async function apiReply(p: Person, pageId: string, threadId: string, text: string) {
  const r = await p.page.request.post(`/api/agent/pages/${pageId}/comments/${threadId}/replies`, { data: { text } });
  expect(r.ok(), await r.text()).toBeTruthy();
  return (await r.json()) as { threadId: string; commentId: string };
}
type ListedComment = { commentId: string; author: string; authorId: string; text: string; reactions: { emoji: string; count: number; mine: boolean }[] };
type ListedThread = { threadId: string; resolved: boolean; anchor: unknown; comments: ListedComment[] };
async function listThreads(p: Person, pageId: string, includeResolved = true) {
  const r = await p.page.request.get(`/api/agent/pages/${pageId}/comments?includeResolved=${includeResolved}`);
  expect(r.ok(), await r.text()).toBeTruthy();
  return (await r.json()).threads as ListedThread[];
}

/** Pick the first emoji the open reaction picker shows (the picker has hidden sizer cells first). */
async function pickEmoji(page: Page) {
  const cell = page.locator(".bn-frimousse-picker").getByRole("gridcell").first();
  await expect(cell).toBeVisible();
  // The cell must be the topmost thing at its place (not covered by the panel or a card).
  const covered = await cell.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const top = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
    return top && (el === top || el.contains(top)) ? "" : `covered by ${top?.closest("[class]")?.className ?? top?.tagName}`;
  });
  expect(covered, "the emoji picker is on top").toBe("");
  await cell.click();
}

const para = (text: string) => [{ type: "paragraph", content: [{ type: "text", text, styles: {} }] }];

const commentButton = (page: Page) =>
  page.locator(".bn-formatting-toolbar [data-test='addcomment'], .bn-formatting-toolbar button[aria-label*='omment']").first();
const box = (scope: Page | Locator) => scope.locator(".bn-comment-editor .bn-editor[contenteditable='true']").last();
const openThread = (page: Page) => page.locator(".lit-thread-floating, .lit-thread-margin.selected");
const panelOf = (page: Page) => page.locator(".lit-threads");
async function openPanel(page: Page) {
  await page.locator(".lit-topbar [title='View all comments']").click();
  await expect(panelOf(page)).toBeVisible();
  return panelOf(page);
}
async function setFilter(page: Page, which: "Open" | "Resolved") {
  await panelOf(page).locator(".lit-threads-filter").click();
  await page.locator(".lit-threads-filter-menu .lit-menu-item", { hasText: `${which} comments` }).click();
  await expect(panelOf(page).locator(".lit-threads-filter")).toContainText(which);
}
const mark = (ed: Locator, word: string) => ed.locator(".bn-thread-mark:not([data-orphan])").filter({ hasText: word });

/** Double-click a word of the page's text (selects exactly that word). */
async function selectWord(page: Page, ed: Locator, word: string) {
  const at = await ed.evaluate((root, word) => {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const i = n.textContent!.indexOf(word);
      if (i < 0) continue;
      const range = document.createRange();
      range.setStart(n, i);
      range.setEnd(n, i + word.length);
      const r = range.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }
    return null;
  }, word);
  expect(at, `"${word}" is on the page`).not.toBeNull();
  await page.mouse.dblclick(at!.x, at!.y);
}

async function commentOn(page: Page, ed: Locator, word: string, text: string) {
  await selectWord(page, ed, word);
  await commentButton(page).click();
  await expect(box(page)).toBeFocused();
  await page.keyboard.type(text);
  await page.keyboard.press("Enter");
  await expect(mark(ed, word)).toBeVisible();
  await expect(page.locator(".lit-thread-new")).toHaveCount(0);
}

/** Hover a comment and return its action buttons (by label). */
async function actionsOf(comment: Locator) {
  await comment.hover();
  return comment.locator(".lit-comment-actions");
}
async function moreMenu(page: Page, comment: Locator) {
  const actions = await actionsOf(comment);
  await actions.getByRole("button", { name: "More actions" }).click();
  const menu = page.locator(".bn-menu-dropdown").last();
  await expect(menu).toBeVisible();
  return menu;
}

test.describe("comments panel, discussions, permissions and Inbox", () => {
  test("the panel: empty states, threads arriving live, a click goes to the text, reply and react, Esc closes", async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const filler = Array.from({ length: 40 }, (_, i) => `Filler line ${i + 1}`).join("\n\n");
    const id = await makePage(maya, `Alpha point here.\n\n${filler}\n\nOmega point here.`);
    const { page } = maya;
    const ed = await open(maya, id, "Alpha point here.");

    const panel = await openPanel(page);
    await expect(panel.locator(".lit-threads-empty")).toContainText("No open comments yet.");
    await setFilter(page, "Resolved");
    await expect(panel.locator(".lit-threads-empty")).toHaveText("No resolved comments.");
    await setFilter(page, "Open");

    // Comments made elsewhere (an agent) show up in the open panel, in the order of their text.
    const omega = await apiComment(maya, id, "Omega", "About omega");
    await apiComment(maya, id, "Alpha", "About alpha");
    const threads = panel.locator(".bn-thread");
    await expect(threads).toHaveCount(2);
    await expect(threads.nth(0)).toContainText("About alpha");
    await expect(threads.nth(1)).toContainText("About omega");
    await expect(threads.nth(1).locator(".lit-thread-quote")).toHaveText("Omega");
    await expect(panel.locator(".lit-threads-empty")).toHaveCount(0);

    // A click on a thread in the panel scrolls the page to its text and highlights it.
    await expect(mark(ed, "Omega")).not.toBeInViewport();
    await threads.nth(1).locator(".lit-comment-body").click();
    await expect(threads.nth(1)).toHaveClass(/selected/);
    await expect(mark(ed, "Omega")).toBeInViewport();
    await expect(ed.locator(".bn-thread-mark-selected")).toHaveText("Omega");

    // Reply from the panel.
    await box(threads.nth(1)).click();
    await page.keyboard.type("Reply in the panel");
    await page.keyboard.press("Enter");
    await expect(threads.nth(1).locator(".bn-thread-comment")).toHaveCount(2);

    // Reactions in the panel: one made elsewhere shows live; a click on it takes it back.
    const first = threads.nth(1).locator(".bn-thread-comment").first();
    const r = await page.request.post(`/api/pages/${id}/threads/${omega.threadId}/comments/${omega.commentId}/reactions`, { data: { emoji: "🎉" } });
    expect(r.ok(), await r.text()).toBeTruthy();
    const chip = first.locator(".bn-comment-reaction");
    await expect(chip).toContainText("1");
    await chip.click();
    await expect(chip).toHaveCount(0);
    await expect.poll(async () => (await listThreads(maya, id)).find((t) => t.threadId === omega.threadId)?.comments[0].reactions).toEqual([]);
    const listed = (await listThreads(maya, id)).find((t) => t.comments[0].text === "About omega")!;
    expect(listed.comments.map((c) => c.text)).toEqual(["About omega", "Reply in the panel"]);

    // Esc (focus in the panel, not in a box) closes it.
    await panel.locator(".lit-threads-title").click();
    await page.keyboard.press("Escape");
    await expect(panel).toHaveCount(0);
    await closeAll(maya);
  });

  test("the top bar dot shows others' new comments until the panel is opened; long threads collapse in the panel", async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const sam = await person(browser, "Sam");
    const id = await makePage(maya, "We ship the beta in March.");
    await share(maya, id, sam, "comment");
    // Narrow: no margin cards, so nothing on screen shows the comments.
    await sam.page.setViewportSize({ width: 900, height: 900 });
    await open(sam, id, "We ship the beta");
    const dot = sam.page.locator(".lit-topbar .lit-comments-dot");
    await expect(dot).toHaveCount(0);
    // His own comment: no dot.
    const own = await apiComment(sam, id, "March", "Sam's own note");
    await expect(mark(await editor(sam.page), "March")).toBeVisible();
    await sam.page.waitForTimeout(500);
    await expect(dot).toHaveCount(0);
    // Maya's: a dot, until he opens the panel; it stays gone after a reload.
    const th = await apiComment(maya, id, "beta", "First by Maya");
    await expect(dot).toBeVisible();
    const panel = await openPanel(sam.page);
    await expect(dot).toHaveCount(0);
    await panel.getByRole("button", { name: "Close comments" }).click();
    await sam.page.reload();
    await editor(sam.page);
    await sam.page.waitForTimeout(500);
    await expect(dot).toHaveCount(0);

    // Seven comments in a thread: the panel shows the first and the last, and "Show 5 replies".
    for (let i = 2; i <= 7; i++) await apiReply(i % 2 ? maya : sam, id, th.threadId, `Reply number ${i}`);
    await openPanel(sam.page);
    const t = panel.locator(`.bn-thread[data-thread-id="${th.threadId}"]`);
    await expect(t.locator(".bn-thread-comment")).toHaveCount(2);
    await expect(t.locator(".lit-thread-more")).toHaveText("Show 5 replies");
    await t.locator(".lit-thread-more").click();
    await expect(t.locator(".bn-thread-comment")).toHaveCount(7);
    expect(own.threadId).toBeTruthy();
    await closeAll(maya, sam);
  });

  test("the reaction picker of a comment in the panel shows on top of the panel", async ({ browser }) => {
    // Once a bug: the picker opens to the left of the button but is drawn under the panel (.lit-threads z-index 20); only a sliver shows
    const maya = await person(browser, "Maya");
    const id = await makePage(maya, "Alpha point here.\n\nOmega point here.");
    const { page } = maya;
    await apiComment(maya, id, "Omega", "About omega");
    await open(maya, id, "Alpha point here.");
    const panel = await openPanel(page);
    const first = panel.locator(".bn-thread .bn-thread-comment").first();
    await (await actionsOf(first)).getByRole("button", { name: "Add reaction" }).click();
    await expect(page.locator("[frimousse-search]")).toBeFocused();
    const hidden = await page.locator(".bn-frimousse-picker").evaluate((el) => {
      // Sample the picker's area: every point should be the picker itself.
      const r = el.getBoundingClientRect();
      let under = 0;
      for (let x = r.left + 10; x < r.right - 5; x += 20) {
        const top = document.elementFromPoint(x, r.top + r.height / 2);
        if (!top || !el.contains(top)) under++;
      }
      return under;
    });
    expect(hidden, "points of the picker covered by something else").toBe(0);
    await page.keyboard.press("Escape");
    await closeAll(maya);
  });

  test("page discussions: start, reply, resolve, reopen from the panel, delete", async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const sam = await person(browser, "Sam");
    const id = await makePage(maya, "Body of the plan.", `Plan ${maya.t}`);
    await share(maya, id, sam, "comment");
    const { page } = maya;
    const ed = await open(maya, id, "Body of the plan.");

    await page.locator(".lit-page-header").hover();
    await page.locator(".lit-header-controls").getByText("Add comment").click();
    const discussion = page.locator(".lit-page-discussion");
    await expect(box(discussion)).toBeFocused();
    await page.keyboard.type("Whole page question");
    await page.keyboard.press("Enter");
    const thread = discussion.locator(".bn-thread").filter({ hasText: "Whole page question" });
    await expect(thread).toBeVisible();

    // Sam replies through the server; Maya sees it live.
    const listed = await listThreads(maya, id);
    expect(listed).toHaveLength(1);
    expect(listed[0].anchor).toBeNull();
    await apiReply(sam, id, listed[0].threadId, "Sam answers");
    await expect(thread.locator(".bn-thread-comment")).toHaveCount(2);

    // The panel lists it without a quote.
    const panel = await openPanel(page);
    await expect(panel.locator(".bn-thread")).toHaveCount(1);
    await expect(panel.locator(".lit-thread-quote")).toHaveCount(0);

    // Resolve it under the title: it leaves the discussion and the panel's Open list.
    await (await actionsOf(thread.locator(".bn-thread-comment").first())).getByRole("button", { name: "Resolve" }).click();
    await expect(discussion.locator(".bn-thread")).toHaveCount(0);
    await expect(panel.locator(".bn-thread")).toHaveCount(0);
    await setFilter(page, "Resolved");
    await expect(panel.locator(".bn-thread")).toHaveCount(1);
    await expect(panel.locator(".lit-thread-resolved")).toContainText(`Resolved by ${maya.name}`);
    expect((await listThreads(maya, id)).map((t) => t.resolved)).toEqual([true]);

    // Reopen from the panel: back under the title.
    await (await actionsOf(panel.locator(".bn-thread-comment").first())).getByRole("button", { name: "Reopen" }).click();
    await expect(panel.locator(".bn-thread")).toHaveCount(0);
    await expect(discussion.locator(".bn-thread").filter({ hasText: "Whole page question" })).toBeVisible();
    await setFilter(page, "Open");
    await expect(panel.locator(".bn-thread")).toHaveCount(1);

    // Delete both comments (Maya can edit the page, so she may delete Sam's too): the discussion is gone.
    const reopened = discussion.locator(".bn-thread").first();
    await (await moreMenu(page, reopened.locator(".bn-thread-comment").nth(1))).getByText("Delete comment").click();
    await expect(reopened.locator(".bn-thread-comment")).toHaveCount(1);
    await (await moreMenu(page, reopened.locator(".bn-thread-comment").first())).getByText("Delete comment").click();
    await expect(discussion.locator(".bn-thread")).toHaveCount(0);
    await expect(panel.locator(".bn-thread")).toHaveCount(0);
    await expect(panel.locator(".lit-threads-empty")).toContainText("No open comments yet.");
    await setFilter(page, "Resolved");
    await expect(panel.locator(".bn-thread")).toHaveCount(0);
    expect(await listThreads(maya, id)).toEqual([]);
    await expect(ed).toContainText("Body of the plan.");
    await closeAll(maya, sam);
  });

  test("a commenter comments, replies, reacts, edits and deletes only their own comments; the server refuses the rest", async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const sam = await person(browser, "Sam");
    const id = await makePage(maya, "We ship the beta in March.");
    await share(maya, id, sam, "comment");
    const mine = await apiComment(maya, id, "beta", "Maya asks");

    const ed = await open(sam, id, "We ship the beta");
    const { page } = sam;
    await mark(ed, "beta").click();
    await expect(openThread(page)).toBeVisible();
    // By id: the card stops being "selected" after some clicks (an emoji pick), but it is the same thread.
    const thread = page.locator(`.bn-thread[data-thread-id="${mine.threadId}"]`);
    const mayas = thread.locator(".bn-thread-comment").first();
    await expect(mayas).toContainText("Maya asks");
    // On Maya's comment: react and resolve, but no edit or delete.
    const acts = await actionsOf(mayas);
    await expect(acts.getByRole("button", { name: "Add reaction" })).toBeVisible();
    await expect(acts.getByRole("button", { name: "More actions" })).toHaveCount(0);

    // Reply, then edit the reply.
    await box(thread).click();
    await page.keyboard.type("Sam replies");
    await page.keyboard.press("Enter");
    const samsReply = thread.locator(".bn-thread-comment").nth(1);
    await expect(samsReply).toContainText("Sam replies");
    const menu = await moreMenu(page, samsReply);
    await expect(menu.getByText("Edit comment")).toBeVisible();
    await expect(menu.getByText("Delete comment")).toBeVisible();
    await menu.getByText("Edit comment").click();
    const editBox = samsReply.locator(".bn-editor[contenteditable='true']");
    await expect(editBox).toBeVisible();
    await editBox.click();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.type("Sam replies, edited");
    await page.keyboard.press("Enter");
    await expect(samsReply).toContainText("Sam replies, edited");
    await expect(samsReply.locator(".lit-comment-edited")).toBeVisible();
    await expect.poll(async () => (await listThreads(maya, id))[0].comments.map((c) => c.text)).toEqual(["Maya asks", "Sam replies, edited"]);

    // React to Maya's comment.
    await (await actionsOf(mayas)).getByRole("button", { name: "Add reaction" }).click();
    await expect(page.locator("[frimousse-search]")).toBeFocused();
    await page.keyboard.type("thumbs up");
    await pickEmoji(page);
    await expect(mayas.locator(".bn-comment-reaction")).toContainText("1");

    // The server: Sam may not change or delete Maya's comment, or delete her thread.
    const t = `/api/pages/${id}/threads/${mine.threadId}`;
    const req = sam.page.request;
    expect((await req.put(`${t}/comments/${mine.commentId}`, { data: { comment: { body: para("Forged by Sam") } } })).status()).toBe(403);
    expect((await req.delete(`${t}/comments/${mine.commentId}`)).status()).toBe(403);
    expect((await req.delete(`${t}/comments/${mine.commentId}?soft=true`)).status()).toBe(403);
    expect((await req.delete(t)).status()).toBe(403);
    // Maya's reaction is hers: Sam can't take it away.
    expect((await maya.page.request.post(`${t}/comments/${mine.commentId}/reactions`, { data: { emoji: "🎉" } })).ok()).toBeTruthy();
    expect((await req.delete(`${t}/comments/${mine.commentId}/reactions/${encodeURIComponent("🎉")}`)).status()).toBe(403);
    let now = await listThreads(maya, id);
    expect(now).toHaveLength(1);
    expect(now[0].comments[0].text).toBe("Maya asks");
    expect(now[0].comments[0].reactions.find((r) => r.emoji === "🎉")?.count).toBe(1);

    // Sam deletes his own reply in the UI; Maya's thread stays.
    await (await moreMenu(page, samsReply)).getByText("Delete comment").click();
    await expect(thread.locator(".bn-thread-comment")).toHaveCount(1);
    await expect.poll(async () => (await listThreads(maya, id))[0].comments.map((c) => c.text)).toEqual(["Maya asks"]);
    now = await listThreads(maya, id);
    expect(now[0].threadId).toBe(mine.threadId);
    await closeAll(maya, sam);
  });

  test("a commenter cannot move someone else's comment onto other text", async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const sam = await person(browser, "Sam");
    const id = await makePage(maya, "We ship the beta in March.");
    await share(maya, id, sam, "comment");
    const mine = await apiComment(maya, id, "beta", "Maya asks");
    // Any selection: the server refuses before reading it, for a thread Sam didn't start.
    const r = await sam.page.request.post(`/api/pages/${id}/threads/${mine.threadId}/addToDocument`, {
      data: { selection: { yjs: { anchor: { type: null, tname: "document-store", item: null, assoc: 0 }, head: { type: null, tname: "document-store", item: null, assoc: 0 } } } },
    });
    expect(r.status()).toBe(403);
    await closeAll(maya, sam);
  });

  test("a viewer reads comments but has no way to comment or react, and the server refuses", async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const vic = await person(browser, "Vic");
    const id = await makePage(maya, "We ship the beta in March.");
    await share(maya, id, vic, "view");
    const mine = await apiComment(maya, id, "beta", "Maya asks");
    const pageLevel = await maya.page.request.post(`/api/pages/${id}/threads`, { data: { initialComment: { body: para("About the page") }, metadata: { pageLevel: true } } });
    expect(pageLevel.ok()).toBeTruthy();

    const ed = await open(vic, id, "We ship the beta");
    const { page } = vic;
    // The page comment shows under the title, without a box to add one.
    const discussion = page.locator(".lit-page-discussion");
    await expect(discussion.locator(".bn-thread")).toContainText("About the page");
    await expect(discussion.locator(".lit-page-discussion-new, .lit-discussion-prompt")).toHaveCount(0);
    await page.locator(".lit-page-header").hover();
    await expect(page.locator(".lit-header-controls").getByText("Add comment")).toHaveCount(0);

    // The thread on text opens, without a reply box or actions.
    await mark(ed, "beta").click();
    const thread = openThread(page);
    await expect(thread).toContainText("Maya asks");
    await expect(thread.locator(".bn-thread-composer")).toHaveCount(0);
    const acts = await actionsOf(thread.locator(".bn-thread-comment").first());
    await expect(acts.getByRole("button", { name: "Add reaction" })).toHaveCount(0);
    await expect(acts.getByRole("button", { name: "Resolve" })).toHaveCount(0);
    await expect(acts.getByRole("button", { name: "More actions" })).toHaveCount(0);
    await page.keyboard.press("Escape");

    // Selecting text offers no comment button.
    await selectWord(page, ed, "March");
    await page.waitForTimeout(300);
    await expect(commentButton(page)).toHaveCount(0);

    // The panel: both threads, no reply box when one is selected.
    const panel = await openPanel(page);
    await expect(panel.locator(".bn-thread")).toHaveCount(2);
    await panel.locator(".bn-thread").nth(1).locator(".lit-comment-body").click();
    await expect(panel.locator(".bn-thread-composer")).toHaveCount(0);

    // Every write is refused by the server.
    const req = page.request;
    const t = `/api/pages/${id}/threads/${mine.threadId}`;
    const statuses = await Promise.all([
      req.post(`/api/pages/${id}/threads`, { data: { initialComment: { body: para("Viewer thread") } } }),
      req.post(`${t}/comments`, { data: { comment: { body: para("Viewer reply") } } }),
      req.put(`${t}/comments/${mine.commentId}`, { data: { comment: { body: para("Viewer edit") } } }),
      req.delete(`${t}/comments/${mine.commentId}`),
      req.delete(t),
      req.post(`${t}/resolve`),
      req.post(`${t}/comments/${mine.commentId}/reactions`, { data: { emoji: "👍" } }),
      req.post(`/api/agent/pages/${id}/comments`, { data: { text: "Agent as viewer" } }),
      req.post(`/api/agent/pages/${id}/comments/${mine.threadId}/replies`, { data: { text: "Agent reply as viewer" } }),
      req.post(`/api/agent/pages/${id}/comments/${mine.threadId}/resolve`, { data: {} }),
    ]).then((rs) => rs.map((r) => r.status()));
    expect(statuses).toEqual(Array(statuses.length).fill(403));
    const now = await listThreads(maya, id);
    expect(now).toHaveLength(2);
    expect(now.flatMap((x) => x.comments.map((c) => c.text)).sort()).toEqual(["About the page", "Maya asks"]);
    expect(now.every((x) => !x.resolved && x.comments.every((c) => c.reactions.length === 0))).toBe(true);
    // Reading is fine for a viewer.
    expect((await listThreads(vic, id)).length).toBe(2);
    await closeAll(maya, vic);
  });

  test("without access nothing is readable or writable, even with known thread ids or through another page", async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const alex = await person(browser, "Alex");
    const sam = await person(browser, "Sam");
    const id = await makePage(maya, "Secret plan text.");
    const mine = await apiComment(maya, id, "Secret", "Hidden remark");
    await share(maya, id, sam, "comment");
    // Alex's own page: thread ids of Maya's page must not reach through it.
    const own = await makePage(alex, "Alex's own words.", `Own ${alex.t}`);

    const t = (pid: string) => `/api/pages/${pid}/threads/${mine.threadId}`;
    const tryAll = async (p: Person, pid: string) =>
      (await Promise.all([
        p.page.request.get(`/api/agent/pages/${pid}/comments?includeResolved=true`),
        p.page.request.post(`/api/pages/${pid}/threads`, { data: { initialComment: { body: para("x") } } }),
        p.page.request.post(`${t(pid)}/comments`, { data: { comment: { body: para("x") } } }),
        p.page.request.put(`${t(pid)}/comments/${mine.commentId}`, { data: { comment: { body: para("x") } } }),
        p.page.request.delete(`${t(pid)}/comments/${mine.commentId}`),
        p.page.request.delete(t(pid)),
        p.page.request.post(`${t(pid)}/resolve`),
        p.page.request.post(`${t(pid)}/comments/${mine.commentId}/reactions`, { data: { emoji: "👍" } }),
        p.page.request.post(`/api/agent/pages/${pid}/comments/${mine.threadId}/replies`, { data: { text: "x" } }),
      ])).map((r) => r.status());
    expect(await tryAll(alex, id)).toEqual(Array(9).fill(404));
    // On his own page, Maya's thread id finds nothing (it lives in Maya's page).
    const via = await tryAll(alex, own);
    expect(via[0]).toBe(200);
    expect(via[1]).toBe(200); // a new thread on his own page is fine
    expect(via.slice(2)).toEqual(Array(7).fill(404));

    // In the browser: nothing of the page or its comments.
    await alex.page.goto(`/p/${id}`);
    await expect(alex.page.locator("body")).not.toContainText("Hidden remark");
    await expect(alex.page.locator("body")).not.toContainText("Secret plan text.");
    expect(await inbox(alex)).toEqual([]);

    // Sam loses his access: from then on he is refused too.
    expect((await sam.page.request.post(`${t(id)}/comments`, { data: { comment: { body: para("Before") } } })).ok()).toBeTruthy();
    const rm = await maya.page.request.patch(`/api/pages/${id}/sharing/people`, { data: { type: "user", id: sam.me.id, level: "none" } });
    expect(rm.ok(), await rm.text()).toBeTruthy();
    expect(await tryAll(sam, id)).toEqual(Array(9).fill(404));
    const now = await listThreads(maya, id);
    expect(now.flatMap((x) => x.comments.map((c) => c.text))).toEqual(["Hidden remark", "Before"]);
    await closeAll(maya, alex, sam);
  });

  test("an editor cannot rewrite or forge other people's comments through the live document", async ({ browser }) => {
    // The server checks the threads map in every update from an editor (server/commentGuard.ts).
    const maya = await person(browser, "Maya");
    const sam = await person(browser, "Sam");
    const id = await makePage(maya, "We ship the beta in March.");
    await share(maya, id, sam, "edit");
    const mine = await apiComment(maya, id, "beta", "Maya's real words");
    const ed = await open(sam, id, "We ship the beta");
    await expect(mark(ed, "beta")).toBeVisible();

    // Sam's browser changes the text of Maya's comment and adds a comment in Maya's name.
    const done = await sam.page.evaluate(({ threadId, mayaId }) => {
      const dom = document.querySelector(".lit-editor .ProseMirror") as any;
      const view = dom?.pmViewDesc?.view ?? dom?.editor?.view;
      const state = view?.state;
      const plugin = state?.plugins.find((p: any) => String(p.key).startsWith("y-sync"));
      const doc = plugin?.getState(state)?.doc;
      if (!doc) return "no doc";
      const thread = doc.getMap("threads").get(threadId);
      const comments = thread.get("comments");
      const first = comments.get(0);
      doc.transact(() => {
        first.set("body", [{ id: "x1", type: "paragraph", props: {}, content: [{ type: "text", text: "Rewritten by Sam", styles: {} }], children: [] }]);
        const Ctor = first.constructor as any;
        const forged = new Ctor();
        comments.push([forged]);
        forged.set("type", "comment");
        forged.set("id", "forged-" + Date.now());
        forged.set("userId", mayaId);
        forged.set("createdAt", Date.now());
        forged.set("updatedAt", Date.now());
        forged.set("reactionsByUser", new Ctor());
        forged.set("body", [{ id: "x2", type: "paragraph", props: {}, content: [{ type: "text", text: "Forged in Maya's name", styles: {} }], children: [] }]);
      });
      return "ok";
    }, { threadId: mine.threadId, mayaId: maya.me.id });
    expect(done).toBe("ok");
    await sam.page.waitForTimeout(2000);
    // What the server keeps: Maya's comment as she wrote it, and nothing in her name she didn't write.
    const now = await listThreads(maya, id);
    expect(now[0].comments.map((c) => `${c.author}: ${c.text}`)).toEqual([`${maya.name}: Maya's real words`]);
    await closeAll(maya, sam);
  });

  test("a comment body the comment editor can't draw, sent by a commenter, is refused or skipped: the page still opens", async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const sam = await person(browser, "Sam");
    const text = (t: string) => ({ type: "text", text: t, styles: {} });
    const bodies: [string, unknown][] = [
      ["unknown block type", [{ type: "bogusBlock", content: [text("Unknown block")] }]],
      ["image block", [{ type: "image", props: { url: "http://127.0.0.1:9/pixel.png" } }]],
      ["unknown inline content", [{ type: "paragraph", content: [{ type: "weird" }] }]],
      ["null block", [null]],
      ["non-boolean styles", [{ type: "paragraph", content: [{ type: "text", text: "Styled", styles: { bold: "yes", textColor: 5 } }] }]],
    ];
    const broken: string[] = [];
    for (const [what, body] of bodies) {
      const id = await makePage(maya, "We ship the beta in March.", `Odd ${what} ${maya.t}`);
      await share(maya, id, sam, "comment");
      const r = await sam.page.request.post(`/api/pages/${id}/threads`, { data: { initialComment: { body }, metadata: { pageLevel: true } } });
      if (!r.ok()) continue; // refused: fine
      await maya.page.goto(`/p/${id}`);
      const opened = await maya.page.locator(".lit-editor:not(.lit-loading) .bn-editor").waitFor({ timeout: 6000 }).then(() => true, () => false);
      if (!opened) broken.push(`${what}: page does not open (${pageErrors(maya.page).at(-1) ?? "no error"})`);
      pageErrors(maya.page).length = 0;
      // A fresh tab for the next one (the app may be blank).
      const ctx = maya.page.context();
      const fresh = await ctx.newPage();
      watchErrors(fresh);
      await maya.page.close();
      maya.page = fresh;
    }
    expect(broken).toEqual([]);
    await closeAll(maya, sam);
  });

  test("links and mentions in comment bodies sent to the API run no script and break nothing", async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const sam = await person(browser, "Sam");
    const id = await makePage(maya, "We ship the beta in March.");
    await share(maya, id, sam, "comment");
    await apiComment(maya, id, "beta", "A normal comment");
    const text = (t: string) => ({ type: "text", text: t, styles: {} });
    const bodies: unknown[] = [
      [{ type: "paragraph", content: [{ type: "link", href: "javascript:window.__pwned=1", content: [text("Click me")] }] }],
      [{ type: "paragraph", content: "Plain string content" }],
      [{ type: "paragraph", content: [{ type: "mention", props: { user: "nobody-here" } }, { type: "pageMention", props: { pageId: "../../api/x" } }] }],
    ];
    for (const body of bodies) {
      const r = await sam.page.request.post(`/api/pages/${id}/threads`, { data: { initialComment: { body }, metadata: { pageLevel: true } } });
      expect(r.status()).toBeLessThan(500);
    }
    const page = maya.page;
    const dialogs: string[] = [];
    page.on("dialog", (d) => { dialogs.push(d.message()); void d.dismiss(); });
    const ed = await open(maya, id, "We ship the beta");
    const link = page.locator(".lit-page-discussion a", { hasText: "Click me" });
    await expect(link).toBeVisible();
    await link.click();
    await page.waitForTimeout(500);
    expect(await page.evaluate(() => (window as any).__pwned ?? null)).toBeNull();
    expect(dialogs).toEqual([]);
    const panel = await openPanel(page);
    await expect(panel.locator(".bn-thread").filter({ hasText: "A normal comment" })).toBeVisible();
    // The page still works.
    await commentOn(page, ed, "March", "Still works");
    await expect(panel.locator(".bn-thread").filter({ hasText: "Still works" })).toBeVisible();
    await closeAll(maya, sam);
  });

  test("commenters' and viewers' live connections cannot write comments into the page", async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const sam = await person(browser, "Sam");
    const vic = await person(browser, "Vic");
    const id = await makePage(maya, "We ship the beta in March.");
    await share(maya, id, sam, "comment");
    await share(maya, id, vic, "view");
    const mine = await apiComment(maya, id, "beta", "Maya's real words");
    for (const p of [sam, vic]) {
      const ed = await open(p, id, "We ship the beta");
      await expect(mark(ed, "beta")).toBeVisible();
      const done = await p.page.evaluate(({ threadId }) => {
        const dom = document.querySelector(".lit-editor .ProseMirror") as any;
        const view = dom?.pmViewDesc?.view ?? dom?.editor?.view;
        const state = view?.state;
        const doc = state?.plugins.find((x: any) => String(x.key).startsWith("y-sync"))?.getState(state)?.doc;
        if (!doc) return "no doc";
        const thread = doc.getMap("threads").get(threadId);
        doc.transact(() => {
          thread.get("comments").get(0).set("body", [{ id: "x1", type: "paragraph", props: {}, content: [{ type: "text", text: "Rewritten", styles: {} }], children: [] }]);
          thread.set("resolved", true);
        });
        return "ok";
      }, { threadId: mine.threadId });
      expect(done).toBe("ok");
    }
    await sam.page.waitForTimeout(2000);
    const now = await listThreads(maya, id);
    expect(now.map((t) => [t.resolved, t.comments.map((c) => c.text)])).toEqual([[false, ["Maya's real words"]]]);
    // Maya's open page still shows her words.
    const ed = await open(maya, id, "We ship the beta");
    await mark(ed, "beta").click();
    await expect(openThread(maya.page)).toContainText("Maya's real words");
    await closeAll(maya, sam, vic);
  });

  test("restoring an older version keeps comments on their words", async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const id = await makePage(maya, "We ship the beta in March.");
    const ed = await open(maya, id, "We ship the beta");
    const versions = async () => (await (await maya.page.request.get(`/api/pages/${id}/history`)).json()) as { id: string }[];
    await expect.poll(async () => (await versions()).length, { timeout: 15_000 }).toBeGreaterThan(0);
    const old = (await versions()).at(-1)!;
    await commentOn(maya.page, ed, "beta", "Before the restore");
    const r = await maya.page.request.post(`/api/agent/pages/${id}/blocks`, { data: { markdown: "Added later." } });
    expect(r.ok()).toBeTruthy();
    await expect(ed).toContainText("Added later.");
    const res = await maya.page.request.post(`/api/pages/${id}/history/${old.id}/restore`, { data: {} });
    expect(res.ok(), await res.text()).toBeTruthy();
    await expect(ed).not.toContainText("Added later.");
    await expect(mark(ed, "beta")).toBeVisible();
    const panel = await openPanel(maya.page);
    await expect(panel.locator(".lit-thread-quote")).toHaveText("beta");
    expect((await listThreads(maya, id)).map((t) => t.comments[0].text)).toEqual(["Before the restore"]);
    await closeAll(maya);
  });

  test("live: a second person sees new threads, replies, resolves and deletes in the panel without reloading", async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const sam = await person(browser, "Sam");
    const id = await makePage(maya, "First point here.\n\nSecond point here.");
    await share(maya, id, sam, "comment");
    const ed = await open(maya, id, "First point here.");
    const samEd = await open(sam, id, "First point here.");
    const panel = await openPanel(sam.page);
    const threads = panel.locator(".bn-thread");
    await expect(threads).toHaveCount(0);

    await commentOn(maya.page, ed, "First", "Live one");
    await expect(threads).toHaveCount(1);
    await expect(threads.first()).toContainText("Live one");
    await expect(mark(samEd, "First")).toBeVisible();

    // Maya replies from the floating thread.
    await mark(ed, "First").click();
    const mt = openThread(maya.page);
    await box(mt).click();
    await maya.page.keyboard.type("Live reply");
    await maya.page.keyboard.press("Enter");
    await expect(threads.first().locator(".bn-thread-comment")).toHaveCount(2);
    await expect(threads.first()).toContainText("Live reply");

    // Sam replies in his panel; Maya sees it.
    await threads.first().locator(".lit-comment-body").first().click();
    await box(threads.first()).click();
    await sam.page.keyboard.type("Sam's live reply");
    await sam.page.keyboard.press("Enter");
    await expect(mt.locator(".bn-thread-comment")).toHaveCount(3);

    // Maya resolves: it leaves Sam's Open list and his highlight goes.
    await (await actionsOf(mt.locator(".bn-thread-comment").first())).getByRole("button", { name: "Resolve" }).click();
    await expect(threads).toHaveCount(0);
    await expect(mark(samEd, "First")).toHaveCount(0);
    await setFilter(sam.page, "Resolved");
    await expect(threads).toHaveCount(1);
    await expect(panel.locator(".lit-thread-resolved")).toContainText(`Resolved by ${maya.name}`);

    // Sam reopens it; Maya sees the highlight back.
    await (await actionsOf(threads.first().locator(".bn-thread-comment").first())).getByRole("button", { name: "Reopen" }).click();
    await expect(threads).toHaveCount(0);
    await expect(mark(ed, "First")).toBeVisible();

    // Maya deletes the whole thread through the server: gone for Sam too.
    await setFilter(sam.page, "Open");
    await expect(threads).toHaveCount(1);
    const tid = (await listThreads(maya, id))[0].threadId;
    expect((await maya.page.request.delete(`/api/pages/${id}/threads/${tid}`)).ok()).toBeTruthy();
    await expect(threads).toHaveCount(0);
    await expect(samEd.locator(".bn-thread-mark:not([data-orphan])")).toHaveCount(0);
    await expect(panel.locator(".lit-threads-empty")).toBeVisible();
    await closeAll(maya, sam);
  });

  test("Inbox: a reply notifies everyone in the thread but its author; opening it shows the thread at its text", async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const sam = await person(browser, "Sam");
    const alex = await person(browser, "Alex");
    const filler = Array.from({ length: 45 }, (_, i) => `Filler line ${i + 1}`).join("\n\n");
    const id = await makePage(maya, `${filler}\n\nWe ship the beta in March.`, `Roadmap ${maya.t}`);
    await share(maya, id, sam, "comment");
    await share(maya, id, alex, "comment");
    // The page must have been seen by the inbox once (a baseline) before comments count as new.
    await open(maya, id, "Filler line 1");

    const th = await apiComment(sam, id, "beta", "Sam starts");
    await expect.poll(async () => (await inbox(maya)).map((i) => i.type)).toEqual(["comment"]);
    await apiReply(alex, id, th.threadId, "Alex chimes in");
    await expect.poll(async () => (await inbox(sam)).map((i) => i.type)).toEqual(["reply"]);
    await apiReply(maya, id, th.threadId, "Maya settles it");
    await expect.poll(async () => (await inbox(alex)).map((i) => `${i.type}:${i.snippet}`)).toEqual(["reply:Maya settles it"]);
    await expect.poll(async () => (await inbox(sam)).map((i) => `${i.type}:${i.snippet}`)).toEqual(["reply:Maya settles it", "reply:Alex chimes in"]);
    // Maya: Sam's new comment and Alex's reply (she follows the page), not her own reply.
    expect((await inbox(maya)).map((i) => `${i.type}:${i.snippet}`).sort()).toEqual(["comment:Alex chimes in", "comment:Sam starts"].sort().map((s) => s).sort());

    // Sam opens the newest one from the Inbox: the page scrolls to "beta" and the thread opens.
    await sam.page.goto("/");
    await expect(badge(sam.page)).toHaveText("2");
    await sam.page.locator(".lit-sidebar .lit-inbox-btn").click();
    const item = sam.page.locator(".lit-inbox-panel .lit-inbox-item").first();
    await expect(item).toContainText(`${maya.name} replied`);
    await item.click();
    await expect(sam.page).toHaveURL(new RegExp(`/p/${id}`));
    const samEd = await editor(sam.page);
    await expect(mark(samEd, "beta")).toBeInViewport();
    const open_ = sam.page.locator(".bn-thread.selected, .lit-thread-floating").filter({ hasText: "Maya settles it" }).first();
    await expect(open_).toBeVisible();
    await expect(open_).toBeInViewport();
    await closeAll(maya, sam, alex);
  });

  test("Inbox: replying and reacting from the Inbox, only for people who may comment", async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const sam = await person(browser, "Sam");
    const vic = await person(browser, "Vic");
    const id = await makePage(maya, "We ship the beta in March.", `Plan ${maya.t}`);
    await share(maya, id, sam, "comment");
    await share(maya, id, vic, "view");
    const ed = await open(maya, id, "We ship the beta");
    const th = await apiComment(maya, id, "beta", `Thoughts @${sam.name} and @${vic.name}?`);
    await expect(badge(sam.page)).toHaveText("1", { timeout: 15_000 });
    await expect(badge(vic.page)).toHaveText("1", { timeout: 15_000 });

    // Vic can only view: no Reply or reaction on his notification.
    await vic.page.locator(".lit-sidebar .lit-inbox-btn").click();
    const vItem = vic.page.locator(".lit-inbox-panel .lit-inbox-item").first();
    await expect(vItem).toContainText("mentioned you in a comment");
    await vItem.hover();
    await expect(vItem.getByRole("button", { name: "Reply", exact: true })).toHaveCount(0);
    await expect(vItem.getByRole("button", { name: "Add reaction", exact: true })).toHaveCount(0);

    // Sam replies and reacts from his Inbox; Maya sees both live in her page.
    await sam.page.locator(".lit-sidebar .lit-inbox-btn").click();
    const item = sam.page.locator(".lit-inbox-panel .lit-inbox-item").first();
    await item.hover();
    await item.getByRole("button", { name: "Add reaction", exact: true }).click();
    await sam.page.getByRole("button", { name: "React with 👍" }).click();
    await item.hover();
    await item.getByRole("button", { name: "Reply", exact: true }).click();
    await sam.page.getByRole("textbox", { name: "Reply" }).fill("Answer from the Inbox");
    await sam.page.keyboard.press("Enter");
    await expect(item.locator(".lit-inbox-replied")).toContainText("Answer from the Inbox");
    await mark(ed, "beta").click();
    const thread = openThread(maya.page);
    await expect(thread.locator(".bn-thread-comment")).toHaveCount(2);
    await expect(thread.locator(".bn-thread-comment").first().locator(".bn-comment-reaction")).toContainText("1");
    await expect.poll(async () => (await inbox(maya)).map((i) => `${i.type}:${i.snippet}`)).toEqual(["reply:Answer from the Inbox"]);
    expect((await listThreads(maya, id))[0].threadId).toBe(th.threadId);
    await closeAll(maya, sam, vic);
  });

  test("Inbox: opening a notification for a comment whose text was deleted lists it in the panel", async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const sam = await person(browser, "Sam");
    const id = await makePage(maya, "Keep this.\n\nDoomed words here.", `Gone ${maya.t}`);
    await share(maya, id, sam, "edit");
    await open(maya, id, "Doomed words");
    await apiComment(sam, id, "Doomed", "On doomed words");
    await expect(badge(maya.page)).toHaveText("1", { timeout: 15_000 });
    // Sam deletes the commented paragraph.
    const blocks = (await (await sam.page.request.get(`/api/agent/pages/${id}?format=blocks`)).json()).blocks as { id: string; content: any }[];
    const doomed = blocks.find((b) => JSON.stringify(b.content).includes("Doomed"))!;
    const del = await sam.page.request.post(`/api/agent/pages/${id}/edit`, { data: { operations: [{ action: "delete", ids: [doomed.id] }] } });
    expect(del.ok(), await del.text()).toBeTruthy();
    await expect((await editor(maya.page))).not.toContainText("Doomed");

    await maya.page.goto("/");
    await maya.page.locator(".lit-sidebar .lit-inbox-btn").click();
    await maya.page.locator(".lit-inbox-panel .lit-inbox-item").first().click();
    await expect(maya.page).toHaveURL(new RegExp(`/p/${id}`));
    const panel = panelOf(maya.page);
    await expect(panel).toBeVisible({ timeout: 10_000 });
    const th = panel.locator(".bn-thread").filter({ hasText: "On doomed words" });
    await expect(th).toBeVisible();
    await expect(th.locator(".lit-thread-quote")).toHaveText("Commented text was deleted");
    await closeAll(maya, sam);
  });

  test("Inbox: a reply to a resolved thread can be found from its notification", async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const sam = await person(browser, "Sam");
    const id = await makePage(maya, "We ship the beta in March.", `Done ${maya.t}`);
    await share(maya, id, sam, "comment");
    await open(maya, id, "We ship the beta");
    const th = await apiComment(maya, id, "beta", "Is this settled?");
    const res = await maya.page.request.post(`/api/agent/pages/${id}/comments/${th.threadId}/resolve`, { data: {} });
    expect(res.ok()).toBeTruthy();
    // Sam answers from his Inbox (the server takes replies on resolved threads).
    await apiReply(sam, id, th.threadId, "One more thing");
    await expect(badge(maya.page)).toHaveText("1", { timeout: 15_000 });
    await maya.page.goto("/");
    await maya.page.locator(".lit-sidebar .lit-inbox-btn").click();
    await maya.page.locator(".lit-inbox-panel .lit-inbox-item").first().click();
    await expect(maya.page).toHaveURL(new RegExp(`/p/${id}`));
    await editor(maya.page);
    await expect(maya.page.locator(".bn-thread").filter({ hasText: "One more thing" }).first()).toBeVisible({ timeout: 10_000 });
    await closeAll(maya, sam);
  });

  test("Inbox: opening a notification about a page discussion shows that discussion", async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const sam = await person(browser, "Sam");
    const id = await makePage(maya, "Body text.", `Spec ${maya.t}`);
    await share(maya, id, sam, "comment");
    await open(maya, id, "Body text.");
    const r = await sam.page.request.post(`/api/pages/${id}/threads`, { data: { initialComment: { body: para("Page-wide worry") }, metadata: { pageLevel: true } } });
    expect(r.ok()).toBeTruthy();
    await expect(badge(maya.page)).toHaveText("1", { timeout: 15_000 });
    // Maya has the comments panel open on another page when she opens it.
    const other = await makePage(maya, "Other text.", `Other ${maya.t}`);
    await open(maya, other, "Other text.");
    await openPanel(maya.page);
    await maya.page.locator(".lit-sidebar .lit-inbox-btn").click();
    await maya.page.locator(".lit-inbox-panel .lit-inbox-item").first().click();
    await expect(maya.page).toHaveURL(new RegExp(`/p/${id}`));
    await editor(maya.page);
    // The discussion is in view, and if the panel opens it lists it.
    await expect(maya.page.locator(".lit-page-discussion .bn-thread").filter({ hasText: "Page-wide worry" })).toBeInViewport();
    await maya.page.waitForTimeout(2500);
    await expect(panelOf(maya.page), "the comments panel stays open").toBeVisible();
    await expect(panelOf(maya.page).locator(".bn-thread").filter({ hasText: "Page-wide worry" })).toBeVisible();
    await closeAll(maya, sam);
  });

  test("Inbox: an @mention in a reply notifies once; Notify me \"Replies and @mentions\" drops only other people's new comments", async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const sam = await person(browser, "Sam");
    const alex = await person(browser, "Alex");
    const id = await makePage(maya, "We ship the beta in March.\n\nAnd the docs in May.", `Launch ${maya.t}`);
    await share(maya, id, sam, "comment");
    await share(maya, id, alex, "comment");
    await open(maya, id, "We ship the beta");

    // Maya picks "Replies and @mentions" for her page.
    const put = await maya.page.request.put(`/api/inbox/follow/${id}`, { data: { level: "replies" } });
    expect(put.ok()).toBeTruthy();
    // A new comment by Sam: not for Maya now.
    const th = await apiComment(sam, id, "beta", "Sam's new thread");
    // A reply that @mentions Alex (who is not in the thread) and is a reply to Sam.
    await apiReply(maya, id, th.threadId, `Over to @${alex.name}`);
    await expect.poll(async () => (await inbox(alex)).map((i) => i.type)).toEqual(["comment_mention"]);
    await expect.poll(async () => (await inbox(sam)).map((i) => i.type)).toEqual(["reply"]);
    // Alex answers in the thread: Maya and Sam are in it, so both hear of it.
    await apiReply(alex, id, th.threadId, "On it");
    await expect.poll(async () => (await inbox(maya)).map((i) => `${i.type}:${i.snippet}`)).toEqual(["reply:On it"]);
    await expect.poll(async () => (await inbox(sam)).length).toBe(2);
    // Another new thread by Sam, mentioning Maya: she hears of it as a mention.
    await apiComment(sam, id, "docs", `@${maya.name} please check`);
    await expect.poll(async () => (await inbox(maya)).map((i) => i.type)).toEqual(["comment_mention", "reply"]);
    // And one more without a mention: nothing.
    await apiComment(alex, id, "March", "Just a note");
    await maya.page.waitForTimeout(1500);
    expect((await inbox(maya)).map((i) => i.type)).toEqual(["comment_mention", "reply"]);
    // Nobody is told about their own comments.
    expect((await inbox(alex)).map((i) => i.snippet)).not.toContain("Just a note");
    expect((await inbox(sam)).map((i) => i.snippet)).not.toContain("Sam's new thread");
    await closeAll(maya, sam, alex);
  });

  test("Inbox: an @mention added by editing a comment notifies the person", async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const sam = await person(browser, "Sam");
    const id = await makePage(maya, "We ship the beta in March.");
    await share(maya, id, sam, "comment");
    await open(maya, id, "We ship the beta");
    const th = await apiComment(maya, id, "beta", "Who can check this?");
    await maya.page.waitForTimeout(1000);
    const body = [{ type: "paragraph", content: [{ type: "text", text: "Who can check this? ", styles: {} }, { type: "mention", props: { user: sam.me.id } }] }];
    const r = await maya.page.request.put(`/api/pages/${id}/threads/${th.threadId}/comments/${th.commentId}`, { data: { comment: { body } } });
    expect(r.ok(), await r.text()).toBeTruthy();
    await expect.poll(async () => (await inbox(sam)).map((i) => i.type), { timeout: 8000 }).toEqual(["comment_mention"]);
    await closeAll(maya, sam);
  });

  test("Inbox: a deleted comment's notification goes away with it", async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const sam = await person(browser, "Sam");
    const id = await makePage(maya, "We ship the beta in March.");
    await share(maya, id, sam, "comment");
    await open(maya, id, "We ship the beta");
    const th = await apiComment(maya, id, "beta", "Original question");
    const reply = await apiReply(sam, id, th.threadId, "Oops, private thought");
    await expect.poll(async () => (await inbox(maya)).map((i) => i.snippet)).toContain("Oops, private thought");
    const del = await sam.page.request.delete(`/api/pages/${id}/threads/${th.threadId}/comments/${reply.commentId}`);
    expect(del.ok(), await del.text()).toBeTruthy();
    expect((await listThreads(maya, id))[0].comments.map((c) => c.text)).toEqual(["Original question"]);
    await expect.poll(async () => (await inbox(maya)).map((i) => i.snippet), { timeout: 8000 }).not.toContain("Oops, private thought");
    await closeAll(maya, sam);
  });

  test("text with a comment deleted: the panel says so, nothing breaks, and undo brings the highlight back", async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const sam = await person(browser, "Sam");
    const id = await makePage(maya, "Keep this line.\n\nDoomed words here.\n\nLast line.");
    await share(maya, id, sam, "comment");
    const ed = await open(maya, id, "Doomed words here.");
    const samEd = await open(sam, id, "Doomed words here.");
    const { page } = maya;
    await commentOn(page, ed, "Doomed", "About doomed");
    await expect(mark(samEd, "Doomed")).toBeVisible();
    const panel = await openPanel(page);
    const samPanel = await openPanel(sam.page);
    await expect(panel.locator(".lit-thread-quote")).toHaveText("Doomed");

    // Delete the whole commented line.
    await ed.getByText("Doomed words here.").click();
    await page.keyboard.press(process.platform === "darwin" ? "Meta+ArrowRight" : "End");
    await page.keyboard.press("Shift+Home");
    await page.keyboard.press("Backspace");
    await expect(ed).not.toContainText("Doomed");
    await expect(panel.locator(".bn-thread")).toHaveCount(1);
    await expect(panel.locator(".lit-thread-quote")).toHaveText("Commented text was deleted");
    await expect(samPanel.locator(".lit-thread-quote")).toHaveText("Commented text was deleted");
    // The orphaned thread can still be selected and replied to.
    await panel.locator(".bn-thread .lit-comment-body").first().click();
    await box(panel.locator(".bn-thread")).click();
    await page.keyboard.type("Reply on a deleted text");
    await page.keyboard.press("Enter");
    await expect(samPanel.locator(".bn-thread-comment")).toHaveCount(2);

    // Undo in the page: the words and the highlight come back.
    await ed.getByText("Last line.").click();
    await page.keyboard.press("ControlOrMeta+z");
    await expect(ed).toContainText("Doomed words here.");
    await expect(mark(ed, "Doomed")).toBeVisible();
    await expect(panel.locator(".lit-thread-quote")).toHaveText("Doomed");
    await expect(mark(samEd, "Doomed")).toBeVisible();
    await closeAll(maya, sam);
  });
});
