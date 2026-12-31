// Edge cases of writing comments and of the commented text: the comment box (Enter, Shift+Enter,
// empty and long comments, formatting, paste, links), right-to-left text, @ mentions in edits,
// the keyboard, what text can carry a comment, and what happens to a comment when its text
// changes (typing, deleting, undo, paste, moving the block, duplicating the page, reloading).
import type { Browser, Locator, Page } from "@playwright/test";
import { test, expect, signIn, editor, pageErrors, apiPage } from "./fixtures";

type Me = { id: string; name: string };

let n = 0;
const tag = () => `${Date.now().toString(36).slice(-5)}${(n++).toString(36)}`;
const mod = process.platform === "darwin" ? "Meta" : "Control";

async function person(browser: Browser, first: string) {
  const t = tag();
  const name = `${first} ${t}`;
  const page = await signIn(browser, name);
  const me = (await (await page.request.get("/auth/me")).json()).user as Me;
  return { page, me, name, t };
}
type Person = Awaited<ReturnType<typeof person>>;

const inbox = async (p: Person) => (await (await p.page.request.get("/api/inbox")).json()).items as any[];

async function share(owner: Person, pageId: string, who: Person, level: string) {
  const r = await owner.page.request.post(`/api/pages/${pageId}/sharing/invite`, { data: { people: [{ userId: who.me.id }], level } });
  expect(r.ok(), await r.text()).toBeTruthy();
  await expect.poll(async () => (await inbox(who)).some((i) => i.type === "shared")).toBe(true);
  await who.page.request.post("/api/inbox/mark", { data: { ids: "all", archived: true } });
}

async function closeAll(...people: Person[]) {
  for (const p of people) {
    expect(pageErrors(p.page), `browser errors for ${p.name}`).toEqual([]);
    await expect(p.page.getByRole("alertdialog")).toHaveCount(0);
  }
  for (const p of people) await p.page.context().close();
}

/** A private page with some content (markdown or blocks), open in the owner's browser. */
async function pageWith(owner: Person, content: string | object[], title = `Notes ${owner.t}`, shown?: string) {
  const p = await apiPage(owner.page, { title, isPrivate: true });
  const data = typeof content === "string" ? { markdown: content } : { blocks: content };
  const r = await owner.page.request.post(`/api/agent/pages/${p.id}/blocks`, { data });
  expect(r.ok(), await r.text()).toBeTruthy();
  await owner.page.goto(`/p/${p.id}`);
  // The page's own text (comment boxes drawn inside the page are editors too).
  const ed = (await editor(owner.page)).first();
  if (shown) await expect(ed).toContainText(shown);
  else if (typeof content === "string") await expect(ed).toContainText(content.split("\n")[0].replace(/^[#>\-[\] ]+/, "").slice(0, 10));
  return { id: p.id, ed };
}

const commentButton = (page: Page) =>
  page.locator(".bn-formatting-toolbar [data-test='addcomment'], .bn-formatting-toolbar button[aria-label*='omment']").first();
const box = (scope: Page | Locator) => scope.locator(".bn-comment-editor .bn-editor[contenteditable='true']").last();
const send = (scope: Page | Locator) => scope.getByRole("button", { name: "Send" });
const composer = (page: Page) => page.locator(".lit-thread-new");
/** The thread opened from its text: floating over it, or (on wide pages) its card in the margin. */
const openThread = (page: Page) => page.locator(".lit-thread-floating:not(.lit-thread-new), .lit-thread-margin.selected");
const openPanel = (page: Page) => page.locator(".lit-topbar [title='View all comments']").click();
const marks = (ed: Locator) => ed.locator(".bn-thread-mark:not([data-orphan])");
const comments = async (page: Page, id: string, resolved = false) =>
  (await (await page.request.get(`/api/agent/pages/${id}/comments${resolved ? "?includeResolved=true" : ""}`)).json()).threads as any[];

/** Where a piece of the page's text is on screen (its first occurrence). */
async function textBox(ed: Locator, text: string, from = 0, to = text.length) {
  const at = await ed.evaluate((root, [text, from, to]) => {
    // The text may run over several text nodes (marks split it).
    const nodes: Text[] = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) nodes.push(n as Text);
    const all = nodes.map((n) => n.data).join("");
    const i = all.indexOf(text as string);
    if (i < 0) return null;
    const locate = (k: number) => {
      for (const n of nodes) {
        if (k <= n.data.length) return { n, k };
        k -= n.data.length;
      }
      return null;
    };
    const s = locate(i + (from as number));
    const e = locate(i + (to as number));
    if (!s || !e) return null;
    const range = document.createRange();
    range.setStart(s.n, s.k);
    range.setEnd(e.n, e.k);
    const r = range.getBoundingClientRect();
    return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, x: r.left + r.width / 2, y: r.top + r.height / 2 };
  }, [text, from, to] as const);
  expect(at, `"${text}" is on the page`).not.toBeNull();
  return at!;
}

/** Double-click a word of the page's text (selects exactly that word). */
async function selectWord(page: Page, ed: Locator, word: string) {
  const at = await textBox(ed, word);
  await page.mouse.dblclick(at.x, at.y);
}

/** Drag-select from the start of one text to the end of another. */
async function selectFromTo(page: Page, ed: Locator, start: string, end: string) {
  const a = await textBox(ed, start, 0, 1);
  const b = await textBox(ed, end, end.length - 1, end.length);
  await page.mouse.move(a.left + 1, a.y);
  await page.mouse.down();
  await page.mouse.move((a.left + b.right) / 2, (a.y + b.y) / 2, { steps: 4 });
  await page.mouse.move(b.right - 1, b.y, { steps: 4 });
  await page.mouse.up();
}

/** Put the caret in the page's text, `offset` characters into `text`. */
async function caretIn(page: Page, ed: Locator, text: string, offset: number) {
  const at = await textBox(ed, text, offset, offset);
  await page.mouse.click(at.left, at.y);
}

/** Open the comment box on the selected text with the toolbar's Comment button. */
async function startComment(page: Page) {
  await commentButton(page).click();
  await expect(box(composer(page))).toBeFocused();
}

/** Select a word and send a comment on it through the floating composer. */
async function commentOn(page: Page, ed: Locator, word: string, text: string) {
  await selectWord(page, ed, word);
  await startComment(page);
  await page.keyboard.insertText(text);
  await page.keyboard.press("Enter");
  await expect(composer(page)).toHaveCount(0);
  await expect(marks(ed).filter({ hasText: word }).first()).toBeVisible();
}

/** Hover a comment and press one of its actions (by its label). */
async function action(thread: Locator, label: string, nth = 0) {
  const c = thread.locator(".bn-thread-comment").nth(nth);
  await c.hover();
  await c.locator(`.lit-comment-actions [aria-label="${label}"], .lit-comment-actions button:has-text("${label}")`).first().click();
}

/** Start editing a comment (More actions → Edit comment); returns its editable box. */
async function editComment(page: Page, thread: Locator, nth = 0) {
  await action(thread, "More actions", nth);
  await page.getByRole("menuitem", { name: "Edit comment" }).click();
  const edit = thread.locator(".bn-thread-comment").nth(nth).locator(".bn-editor[contenteditable='true']");
  await expect(edit).toBeVisible();
  return edit;
}

/** Paste into the focused element, as the browser does (a ClipboardEvent with data). */
async function paste(page: Page, data: Record<string, string>) {
  await page.evaluate((data) => {
    const dt = new DataTransfer();
    for (const [type, value] of Object.entries(data)) dt.setData(type, value);
    const target = document.activeElement!;
    target.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
  }, data);
}

const direction = (l: Locator) => l.evaluate((el) => getComputedStyle(el).direction);

test.describe.configure({ mode: "parallel" });

test.describe("the comment box", () => {
  test("Enter sends, Shift+Enter starts a new line, and the lines are kept", async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const { ed, id } = await pageWith(maya, "We ship the beta in March.");
    const { page } = maya;
    await selectWord(page, ed, "beta");
    await startComment(page);
    await page.keyboard.type("First line");
    await page.keyboard.press("Shift+Enter");
    await page.keyboard.type("Second line");
    await expect(composer(page)).toBeVisible();
    // A line break in the paragraph.
    await expect(box(composer(page))).toHaveText("First line\nSecond line", { useInnerText: true });
    await page.keyboard.press("Enter");
    await expect(composer(page)).toHaveCount(0);
    await expect(marks(ed)).toHaveText("beta");
    const saved = (await comments(page, id))[0].comments[0].text as string;
    expect(saved).toMatch(/First line\s*\n+\s*Second line/);
    await marks(ed).click();
    const thread = openThread(page);
    await expect(thread.locator(".bn-thread-comment .lit-comment-body .bn-editor").first()).toHaveText("First line\nSecond line", { useInnerText: true });
    // Cmd+Enter sends a reply too.
    await box(thread).click();
    await page.keyboard.type("Reply via Mod+Enter");
    await page.keyboard.press(`${mod}+Enter`);
    await expect(thread.locator(".bn-thread-comment")).toHaveCount(2);
    await expect(box(thread)).toHaveText("");
    await closeAll(maya);
  });

  test("an empty box cannot be sent, by Enter or the Send button", async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const { ed, id } = await pageWith(maya, "We ship the beta in March.");
    const { page } = maya;
    await selectWord(page, ed, "beta");
    await startComment(page);
    await expect(send(composer(page))).toBeDisabled();
    await page.keyboard.press("Enter");
    await page.waitForTimeout(300);
    await expect(composer(page)).toBeVisible();
    await expect(ed.locator(".bn-thread-mark")).toHaveCount(0);
    expect(await comments(page, id)).toEqual([]);
    // Typed and erased: still empty.
    await page.keyboard.type("ab");
    await expect(send(composer(page))).toBeEnabled();
    await page.keyboard.press("Backspace");
    await page.keyboard.press("Backspace");
    await expect(send(composer(page))).toBeDisabled();
    await page.keyboard.press("Enter");
    await page.waitForTimeout(300);
    expect(await comments(page, id)).toEqual([]);
    await page.keyboard.press("Escape");
    await expect(composer(page)).toHaveCount(0);
    await closeAll(maya);
  });

  test("a comment of only spaces cannot be sent", async ({ browser }) => {
    // Once a bug: BlockNote's isEmpty counts "   " as text, so Send lights up and Enter sends a blank comment.
    const maya = await person(browser, "Maya");
    const { ed, id } = await pageWith(maya, "We ship the beta in March.");
    const { page } = maya;
    await selectWord(page, ed, "beta");
    await startComment(page);
    await page.keyboard.type("   ");
    await page.keyboard.press("Enter");
    await page.waitForTimeout(500);
    expect(await comments(page, id), "no blank comment is saved").toEqual([]);
    await expect(ed.locator(".bn-thread-mark")).toHaveCount(0);
    await expect(send(composer(page))).toBeDisabled();
    await closeAll(maya);
  });

  test("a comment of only blank lines cannot be sent", async ({ browser }) => {
    // Once a bug: Shift+Enter makes a second empty paragraph; isEmpty is false, so an empty comment is saved.
    const maya = await person(browser, "Maya");
    const { ed, id } = await pageWith(maya, "We ship the beta in March.");
    const { page } = maya;
    await selectWord(page, ed, "beta");
    await startComment(page);
    await page.keyboard.press("Shift+Enter");
    await page.keyboard.press("Shift+Enter");
    await page.keyboard.press("Enter");
    await page.waitForTimeout(500);
    expect(await comments(page, id), "no empty comment is saved").toEqual([]);
    await expect(ed.locator(".bn-thread-mark")).toHaveCount(0);
    await closeAll(maya);
  });

  test("a long comment (several thousand characters) is sent whole and survives a reload", async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const { ed, id } = await pageWith(maya, "We ship the beta in March.");
    const { page } = maya;
    const long = Array.from({ length: 900 }, (_, i) => `word${i}`).join(" ") + " END";
    expect(long.length).toBeGreaterThan(7000);
    await selectWord(page, ed, "beta");
    await startComment(page);
    await page.keyboard.insertText(long);
    await page.keyboard.press("Enter");
    await expect(composer(page)).toHaveCount(0);
    await expect.poll(async () => (await comments(page, id))[0]?.comments[0].text).toBe(long);
    await page.reload();
    const ed2 = await editor(page);
    await marks(ed2).click();
    const c = openThread(page).locator(".bn-thread-comment").first();
    await expect(c).toContainText("word899 END");
    await expect(c).toContainText("word0 word1");
    await closeAll(maya);
  });

  /** Sam (Can comment) sends a comment over the server's 100 000 bytes of blocks. */
  async function overTheLimit(browser: Browser) {
    const [maya, sam] = [await person(browser, "Maya"), await person(browser, "Sam")];
    const { id } = await pageWith(maya, "We ship the beta in March.");
    await share(maya, id, sam, "comment");
    const { page } = sam;
    await page.goto(`/p/${id}`);
    const ed = (await editor(page)).first();
    await selectWord(page, ed, "beta");
    await startComment(page);
    await page.keyboard.insertText("x".repeat(110_000));
    const refused = page.waitForResponse((r) => r.request().method() === "POST" && /\/threads$/.test(r.url()));
    await page.keyboard.press("Enter");
    expect((await refused).status()).toBe(413);
    return { maya, sam, page, id };
  }

  test("a comment over the size limit (someone who can only comment) is refused and its text stays in the box", async ({ browser }) => {
    const { maya, page, id } = await overTheLimit(browser);
    await page.waitForTimeout(500);
    await expect(composer(page)).toBeVisible();
    expect((await box(composer(page)).innerText()).length).toBeGreaterThan(100_000);
    expect(await comments(page, id)).toEqual([]);
    await closeAll(maya);
    // Not closeAll: the refused request logs an error.
    await page.context().close();
  });

  test("a comment over the size limit says why it was not sent", async ({ browser }) => {
    // Once a bug: the server answers 413 "Comment is too long" but nothing is shown; the box just stays open and Enter seems to do nothing.
    const { maya, page } = await overTheLimit(browser);
    await expect(page.locator(".lit-toast, [role='alert']").filter({ hasText: /too long|could not|couldn’t|failed/i }).first()).toBeVisible();
    await closeAll(maya);
    await page.context().close();
  });

  test("an editor's comment over the size limit is not written, says why, and stays in the box", async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const { ed, id } = await pageWith(maya, "We ship the beta in March.");
    const { page } = maya;
    await selectWord(page, ed, "beta");
    await startComment(page);
    await page.keyboard.insertText("x".repeat(110_000));
    await page.keyboard.press("Enter");
    await expect(page.locator(".lit-toast, [role='alert']").filter({ hasText: /Couldn’t send the comment: Comment is too long/ }).first()).toBeVisible();
    await expect(composer(page)).toBeVisible();
    expect((await box(composer(page)).innerText()).length).toBeGreaterThan(100_000);
    // Nothing reached the page (and nothing for the server to put back).
    await page.waitForTimeout(500);
    expect(await comments(page, id)).toEqual([]);
    await expect(ed.locator(".bn-thread-mark")).toHaveCount(0);
    await page.context().close();
  });

  test("bold, italic and code typed with shortcuts are kept in the sent comment", async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const { ed } = await pageWith(maya, "We ship the beta in March.");
    const { page } = maya;
    await selectWord(page, ed, "beta");
    await startComment(page);
    await page.keyboard.type("plain ");
    await page.keyboard.press(`${mod}+b`);
    await page.keyboard.type("bold");
    await page.keyboard.press(`${mod}+b`);
    await page.keyboard.type(" and ");
    await page.keyboard.press(`${mod}+i`);
    await page.keyboard.type("italic");
    await page.keyboard.press(`${mod}+i`);
    await page.keyboard.type(" and ");
    await page.keyboard.press(`${mod}+e`);
    await page.keyboard.type("code");
    await page.keyboard.press(`${mod}+e`);
    await page.keyboard.type(" end");
    // The shortcuts acted in the box, not on the page.
    await expect(ed).toHaveText("We ship the beta in March.");
    await page.keyboard.press("Enter");
    await expect(composer(page)).toHaveCount(0);
    await marks(ed).click();
    const body = openThread(page).locator(".bn-thread-comment").first().locator(".bn-editor");
    await expect(body.locator("strong")).toHaveText("bold");
    await expect(body.locator("em")).toHaveText("italic");
    await expect(body.locator("code")).toHaveText("code");
    await expect(body).toHaveText("plain bold and italic and code end");
    await closeAll(maya);
  });

  test("pasting rich text keeps simple formatting as one comment, and plain text keeps its lines", async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const { ed, id } = await pageWith(maya, "We ship the beta in March.\n\nSecond point here.");
    const { page } = maya;
    await selectWord(page, ed, "beta");
    await startComment(page);
    await paste(page, {
      "text/html": "<h1>Big title</h1><p>Some <b>bold</b> and <a href='https://example.com/x'>a link</a></p><ul><li>item one</li></ul><table><tr><td>cell</td></tr></table><img src='https://example.com/a.png'>",
      "text/plain": "Big title\nSome bold and a link\nitem one\ncell",
    });
    const b = box(composer(page));
    await expect(b).toContainText("Big title");
    await expect(b).toContainText("item one");
    // Only paragraphs in a comment: no heading, list, table or image blocks.
    await expect(b.locator("h1, ul, ol, table, img")).toHaveCount(0);
    await expect(b.locator("strong")).toHaveText("bold");
    await expect(b.locator("a")).toHaveAttribute("href", "https://example.com/x");
    // The page is untouched.
    await expect(ed).not.toContainText("Big title");
    await page.keyboard.press("Enter");
    await expect(composer(page)).toHaveCount(0);
    await expect(marks(ed)).toHaveText("beta");
    expect((await comments(page, id))[0].comments[0].text).toContain("item one");

    await selectWord(page, ed, "Second");
    await startComment(page);
    await paste(page, { "text/plain": "line A\nline B\n\nline C" });
    await expect(box(composer(page))).toContainText("line A");
    await expect(box(composer(page))).toContainText("line C");
    await page.keyboard.press("Enter");
    await expect(composer(page)).toHaveCount(0);
    await expect.poll(async () => (await comments(page, id)).length).toBe(2);
    const text = (await comments(page, id)).find((t: any) => t.comments[0].text.includes("line A")).comments[0].text as string;
    expect(text).toMatch(/line A\s*\n\s*line B[\s\S]*line C/);
    await expect(ed).not.toContainText("line A");
    await closeAll(maya);
  });

  test("an emoji-only comment is sent and shown as it was typed", async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const { ed, id } = await pageWith(maya, "We ship the beta in March.");
    const { page } = maya;
    await selectWord(page, ed, "beta");
    await startComment(page);
    await page.keyboard.insertText("🎉👍🏽👨‍👩‍👧");
    await expect(send(composer(page))).toBeEnabled();
    await page.keyboard.press("Enter");
    await expect(composer(page)).toHaveCount(0);
    expect((await comments(page, id))[0].comments[0].text).toBe("🎉👍🏽👨‍👩‍👧");
    await marks(ed).click();
    await expect(openThread(page).locator(".bn-thread-comment").first().locator(".bn-editor")).toHaveText("🎉👍🏽👨‍👩‍👧");
    await closeAll(maya);
  });

  test("a typed web address becomes a link in the sent comment", async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const { ed } = await pageWith(maya, "We ship the beta in March.");
    const { page } = maya;
    await selectWord(page, ed, "beta");
    await startComment(page);
    await page.keyboard.type("see https://example.com/spec and www.example.org ok");
    await page.keyboard.press("Enter");
    await expect(composer(page)).toHaveCount(0);
    await marks(ed).click();
    const body = openThread(page).locator(".bn-thread-comment").first().locator(".bn-editor");
    await expect(body).toHaveText("see https://example.com/spec and www.example.org ok");
    await expect(body.locator("a").first()).toHaveAttribute("href", "https://example.com/spec");
    await closeAll(maya);
  });

  test("a pasted web address becomes a link in the comment", async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const { ed } = await pageWith(maya, "We ship the beta in March.");
    const { page } = maya;
    await selectWord(page, ed, "beta");
    await startComment(page);
    await page.keyboard.type("see ");
    await paste(page, { "text/plain": "https://example.com/pasted" });
    await expect(box(composer(page)).locator("a")).toHaveAttribute("href", "https://example.com/pasted");
    // The paste went into the box only.
    await expect(ed).toHaveText("We ship the beta in March.");
    await page.keyboard.press("Enter");
    await expect(composer(page)).toHaveCount(0);
    await marks(ed).click();
    await expect(openThread(page).locator(".bn-thread-comment a")).toHaveAttribute("href", "https://example.com/pasted");
    await closeAll(maya);
  });

  test("a pasted link to a page becomes a mention of it in a new comment, a reply and an edit", async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const target = await apiPage(maya.page, { title: `Dungeon template ${maya.t}`, isPrivate: true });
    const { ed, id } = await pageWith(maya, "We ship the beta in March.");
    const { page } = maya;
    const origin = new URL(page.url()).origin;
    const url = `${origin}/p/${target.id}`;
    const title = `Dungeon template ${maya.t}`;
    // New comment: the address becomes the page's title.
    await selectWord(page, ed, "beta");
    await startComment(page);
    await page.keyboard.type("Defined in ");
    await paste(page, { "text/plain": `${url}\n` });
    await expect(box(composer(page)).locator(".lit-mention")).toHaveText(title);
    await page.keyboard.type(" for now");
    await page.keyboard.press("Enter");
    await expect(composer(page)).toHaveCount(0);
    await expect(ed).toHaveText("We ship the beta in March.");
    await expect.poll(async () => (await comments(page, id))[0]?.comments[0].text).toBe(`Defined in ${title} for now`);
    // Reply, with the title in the address (as the app's links have it).
    await marks(ed).click();
    const thread = openThread(page);
    await expect(thread.locator(".bn-thread-comment .lit-mention")).toHaveText(title);
    await box(thread).click();
    await paste(page, { "text/plain": `${url}/dungeon-template` });
    await expect(box(thread).locator(".lit-mention")).toHaveText(title);
    await page.keyboard.press("Enter");
    await expect(thread.locator(".bn-thread-comment")).toHaveCount(2);
    // A link to a place in a page, or to a page that isn't there, stays a link.
    await box(thread).click();
    const missing = `${origin}/p/zzzzzzzzzzzzzzzz`;
    await paste(page, { "text/plain": `${url}?thread=abc` });
    await page.keyboard.type(" ");
    await paste(page, { "text/plain": missing });
    await expect(box(thread).locator(".lit-mention")).toHaveCount(0);
    await expect(box(thread).locator("a")).toHaveCount(2);
    await page.keyboard.press("Enter");
    await expect(thread.locator(".bn-thread-comment")).toHaveCount(3);
    // Editing a comment.
    const edit = await editComment(page, thread, 1);
    await edit.press("End");
    await page.keyboard.type(" and ");
    await paste(page, { "text/plain": url });
    await expect(edit.locator(".lit-mention")).toHaveCount(2);
    await thread.getByRole("button", { name: "Save" }).click();
    await expect.poll(async () => (await comments(page, id))[0]?.comments.map((c: any) => c.text)).toEqual([
      `Defined in ${title} for now`,
      `${title} and ${title}`,
      `${url}?thread=abc ${missing}`,
    ]);
    await closeAll(maya);
  });
});

test.describe("the comment box: typing that means something in the page", () => {
  test("markdown shortcuts and / stay plain text in a comment and never touch the page", async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const { ed, id } = await pageWith(maya, "We ship the beta in March.");
    const { page } = maya;
    await selectWord(page, ed, "beta");
    await startComment(page);
    await page.keyboard.type("# not a heading");
    await page.keyboard.press("Shift+Enter");
    await page.keyboard.type("- not a list");
    await page.keyboard.press("Shift+Enter");
    await page.keyboard.type("> not a quote /todo");
    await expect(page.locator(".bn-suggestion-menu").filter({ hasText: /Heading|To-do/ })).toHaveCount(0);
    const b = box(composer(page));
    await expect(b.locator("h1, ul, ol, blockquote")).toHaveCount(0);
    await page.keyboard.press("Enter");
    await expect(composer(page)).toHaveCount(0);
    await expect(ed.locator(".bn-block-content")).toHaveText(["We ship the beta in March."]);
    const text = (await comments(page, id))[0].comments[0].text as string;
    expect(text).toContain("not a heading");
    expect(text).toContain("not a list");
    expect(text).toContain("/todo");
    await closeAll(maya);
  });

  test("a file pasted into the comment box is not inserted into the page", async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const { ed } = await pageWith(maya, "We ship the beta in March.");
    const { page } = maya;
    let uploads = 0;
    page.on("request", (r) => { if (r.method() === "POST" && /upload/i.test(r.url())) uploads++; });
    await selectWord(page, ed, "beta");
    await startComment(page);
    await page.keyboard.type("See ");
    await page.evaluate(() => {
      const dt = new DataTransfer();
      dt.items.add(new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], "shot.png", { type: "image/png" }));
      document.activeElement!.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
    });
    await page.waitForTimeout(500);
    await expect(ed.locator(".bn-block-content")).toHaveText(["We ship the beta in March."]);
    await expect(ed.locator("img, [data-content-type='image'], [data-content-type='file']")).toHaveCount(0);
    expect(uploads).toBe(0);
    await expect(box(composer(page))).toBeFocused();
    await expect(box(composer(page))).toContainText("See");
    await page.keyboard.press("Enter");
    await expect(composer(page)).toHaveCount(0);
    await closeAll(maya);
  });
});

test.describe("right-to-left comments", () => {
  for (const [lang, text, edited] of [
    ["Hebrew", "מה דעתך על הגרסה הזאת?", "מה דעתך על הגרסה הזאת? עודכן"],
    ["Arabic", "ما رأيك في هذه النسخة؟", "ما رأيك في هذه النسخة؟ محدث"],
  ] as const) {
    test(`${lang}: right to left in the box, the margin card, the floating thread, the panel and while editing`, async ({ browser }) => {
      const maya = await person(browser, "Maya");
      const { ed } = await pageWith(maya, "Review the draft.\n\nA second line.");
      const { page } = maya;
      await selectWord(page, ed, "draft");
      await startComment(page);
      await page.keyboard.insertText(text);
      await expect(box(composer(page)).locator(".bn-block-content").first()).toHaveCSS("direction", "rtl");
      await page.keyboard.press("Enter");
      await expect(composer(page)).toHaveCount(0);

      // The margin card at rest.
      const card = page.locator(".lit-margin-card").first();
      await expect(card).toContainText(text);
      await expect(card.locator(".lit-comment-body .bn-block-content").first()).toHaveCSS("direction", "rtl");
      // And its quote of the page's text keeps the page's (left-to-right) direction.
      // A reply in Hebrew/Arabic in the card.
      await card.click();
      await expect(box(card)).toBeFocused();
      await page.keyboard.insertText(text + " 2");
      await expect(box(card).locator(".bn-block-content").first()).toHaveCSS("direction", "rtl");
      await page.keyboard.press("Enter");
      await expect(card.locator(".bn-thread-comment")).toHaveCount(2);
      for (const c of await card.locator(".lit-comment-body .bn-block-content").all()) expect(await direction(c)).toBe("rtl");

      // Editing keeps it right to left, and the edit is saved.
      const edit = await editComment(page, card);
      await expect(edit.locator(".bn-block-content").first()).toHaveCSS("direction", "rtl");
      await edit.click();
      await page.keyboard.press(process.platform === "darwin" ? "Meta+ArrowDown" : "Control+End");
      await page.keyboard.insertText(edited.slice(text.length));
      await page.getByRole("button", { name: "Save" }).click();
      await expect(card.locator(".bn-thread-comment").first()).toContainText(edited);
      await expect(card.locator(".bn-thread-comment").first().locator(".bn-block-content").first()).toHaveCSS("direction", "rtl");

      // The panel.
      await page.keyboard.press("Escape");
      await openPanel(page);
      const panel = page.locator(".lit-threads");
      const p = panel.locator(".bn-thread").first();
      await expect(p).toContainText(edited);
      for (const c of await p.locator(".lit-comment-body .bn-block-content").all()) expect(await direction(c)).toBe("rtl");
      await expect(p.locator(".lit-thread-quote")).toHaveCSS("direction", "ltr");
      await panel.getByRole("button", { name: "Close comments" }).click();

      // The floating thread on a narrow page.
      await page.setViewportSize({ width: 900, height: 900 });
      await marks(ed).click();
      const floating = page.locator(".lit-thread-floating");
      await expect(floating).toContainText(edited);
      for (const c of await floating.locator(".lit-comment-body .bn-block-content").all()) expect(await direction(c)).toBe("rtl");
      await closeAll(maya);
    });
  }

  test("mixed Hebrew and English: each comment takes the direction of its first strong letter", async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const { ed } = await pageWith(maya, "Review the draft.");
    const { page } = maya;
    await selectWord(page, ed, "draft");
    await startComment(page);
    const he = "שלום team, נא לבדוק את v2.1";
    const en = "Hello צוות, please check";
    await page.keyboard.insertText(he);
    await expect(box(composer(page)).locator(".bn-block-content")).toHaveCSS("direction", "rtl");
    await page.keyboard.press("Enter");
    await expect(composer(page)).toHaveCount(0);
    const card = page.locator(".lit-margin-card").first();
    await card.click();
    await expect(box(card)).toBeFocused();
    await page.keyboard.insertText(en);
    await expect(box(card).locator(".bn-block-content")).toHaveCSS("direction", "ltr");
    await page.keyboard.press("Enter");
    const saved = card.locator(".lit-comment-body .bn-block-content");
    await expect(saved).toHaveText([he, en]);
    await expect(saved.nth(0)).toHaveCSS("direction", "rtl");
    await expect(saved.nth(1)).toHaveCSS("direction", "ltr");
    // The words keep their logical order (stored as typed).
    await page.reload();
    await editor(page);
    await expect(page.locator(".lit-margin-card .lit-comment-body .bn-block-content")).toHaveText([he, en]);
    await closeAll(maya);
  });

  test("a comment on Hebrew text: the highlight and the quote in the panel keep the words in order", async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const { ed } = await pageWith(maya, "אנחנו משחררים את הבטא במרץ.");
    const { page } = maya;
    await selectWord(page, ed, "הבטא");
    await startComment(page);
    await page.keyboard.insertText("Which day?");
    await page.keyboard.press("Enter");
    await expect(marks(ed)).toHaveText("הבטא");
    await openPanel(page);
    const quote = page.locator(".lit-threads .lit-thread-quote").first();
    await expect(quote).toHaveText("הבטא");
    await expect(quote).toHaveCSS("direction", "rtl");
    await closeAll(maya);
  });
});

test.describe("@ mentions in comments", () => {
  test("editing a comment keeps its mention chip, and a new mention can be added in the edit", async ({ browser }) => {
    const [maya, sam, alex] = [await person(browser, "Maya"), await person(browser, "Sam"), await person(browser, "Alex")];
    const { ed, id } = await pageWith(maya, "We ship the beta in March.");
    await share(maya, id, sam, "edit");
    await share(maya, id, alex, "comment");
    const { page } = maya;
    const items = page.locator(".bn-suggestion-menu-item");
    await selectWord(page, ed, "beta");
    await startComment(page);
    await page.keyboard.type("Ask @");
    await page.keyboard.type(sam.t);
    await items.filter({ hasText: sam.name }).click();
    await page.keyboard.type("about it");
    await page.keyboard.press("Enter");
    await expect(composer(page)).toHaveCount(0);
    await expect.poll(async () => (await inbox(sam)).map((i) => i.type)).toEqual(["comment_mention"]);

    const card = page.locator(".lit-margin-card").first();
    await expect(card.locator(".lit-user-mention")).toHaveText(`@${sam.name}`);
    const edit = await editComment(page, card);
    await expect(edit.locator(".lit-user-mention")).toHaveText(`@${sam.name}`);
    await edit.click();
    await page.keyboard.press(process.platform === "darwin" ? "Meta+ArrowDown" : "Control+End");
    await page.keyboard.type(" and @");
    await page.keyboard.type(alex.t);
    await expect(items).toHaveCount(1);
    // Enter picks the person; Enter again saves.
    await page.keyboard.press("Enter");
    await expect(edit.locator(".lit-user-mention")).toHaveCount(2);
    await page.keyboard.press("Enter");
    const first = card.locator(".bn-thread-comment").first();
    await expect(first.locator(".bn-editor[contenteditable='true']")).toHaveCount(0);
    await expect(first.locator(".lit-user-mention")).toHaveText([`@${sam.name}`, `@${alex.name}`]);
    await expect(first.locator(".lit-comment-edited")).toBeVisible();
    // Stored: both are in the comment after a reload.
    await page.reload();
    await editor(page);
    await expect(page.locator(".lit-margin-card .lit-user-mention")).toHaveText([`@${sam.name}`, `@${alex.name}`]);
    expect((await inbox(sam)).map((i) => i.type)).toEqual(["comment_mention"]);
    await closeAll(maya, sam, alex);
  });

  test("picking a person with the mouse while editing a comment keeps the cursor in the edit", async ({ browser }) => {
    // Once a bug: the click on the @ menu item bubbles (React portal) to the margin card's onClick (Comments.tsx ThreadItem), which moves the focus to the reply box.
    const [maya, sam] = [await person(browser, "Maya"), await person(browser, "Sam")];
    const { ed, id } = await pageWith(maya, "We ship the beta in March.");
    await share(maya, id, sam, "edit");
    const { page } = maya;
    await commentOn(page, ed, "beta", "Ask");
    const card = page.locator(".lit-margin-card").first();
    const edit = await editComment(page, card);
    await edit.click();
    await page.keyboard.press(process.platform === "darwin" ? "Meta+ArrowDown" : "Control+End");
    await page.keyboard.type(" @");
    await page.keyboard.type(sam.t);
    await page.locator(".bn-suggestion-menu-item").filter({ hasText: sam.name }).click();
    await expect(edit.locator(".lit-user-mention")).toHaveText(`@${sam.name}`);
    // A moment for anything that would move the focus.
    await page.waitForTimeout(300);
    await expect(edit).toBeFocused();
    await page.keyboard.type("please");
    await expect(edit).toContainText("please");
    await expect(box(card)).toHaveText("");
    await closeAll(maya, sam);
  });

  test("picking a person with the mouse in a reply keeps the cursor in the reply", async ({ browser }) => {
    const [maya, sam] = [await person(browser, "Maya"), await person(browser, "Sam")];
    const { ed, id } = await pageWith(maya, "We ship the beta in March.");
    await share(maya, id, sam, "edit");
    const { page } = maya;
    await commentOn(page, ed, "beta", "Ask");
    const card = page.locator(".lit-margin-card").first();
    await card.click();
    await expect(box(card)).toBeFocused();
    await page.keyboard.type("cc @");
    await page.keyboard.type(sam.t);
    await page.locator(".bn-suggestion-menu-item").filter({ hasText: sam.name }).click();
    await expect(box(card).locator(".lit-user-mention")).toHaveText(`@${sam.name}`);
    await page.waitForTimeout(300);
    await expect(box(card)).toBeFocused();
    await page.keyboard.type("thanks");
    await expect(box(card)).toContainText("thanks");
    await closeAll(maya, sam);
  });

  test("a person @mentioned by editing a comment is notified", async ({ browser }) => {
    const [maya, alex] = [await person(browser, "Maya"), await person(browser, "Alex")];
    const { ed, id } = await pageWith(maya, "We ship the beta in March.");
    await share(maya, id, alex, "comment");
    const { page } = maya;
    await commentOn(page, ed, "beta", "Who should check this?");
    const card = page.locator(".lit-margin-card").first();
    const edit = await editComment(page, card);
    await edit.click();
    await page.keyboard.press(process.platform === "darwin" ? "Meta+ArrowDown" : "Control+End");
    await page.keyboard.type(" @");
    await page.keyboard.type(alex.t);
    await page.locator(".bn-suggestion-menu-item").filter({ hasText: alex.name }).click();
    await page.getByRole("button", { name: "Save" }).click();
    await expect(card.locator(".bn-thread-comment").first().locator(".lit-user-mention")).toHaveText(`@${alex.name}`);
    await expect.poll(async () => (await inbox(alex)).map((i) => i.type), { timeout: 15_000 }).toEqual(["comment_mention"]);
    await closeAll(maya, alex);
  });

  test("Backspace removes a mention chip in the box as one piece; Cancel puts an edited comment back", async ({ browser }) => {
    const [maya, sam] = [await person(browser, "Maya"), await person(browser, "Sam")];
    const { ed, id } = await pageWith(maya, "We ship the beta in March.");
    await share(maya, id, sam, "edit");
    const { page } = maya;
    const items = page.locator(".bn-suggestion-menu-item");
    await selectWord(page, ed, "beta");
    await startComment(page);
    await page.keyboard.type("@");
    await page.keyboard.type(sam.t);
    await items.filter({ hasText: sam.name }).click();
    await expect(box(composer(page)).locator(".lit-user-mention")).toHaveCount(1);
    await page.keyboard.press("Backspace");
    await page.keyboard.press("Backspace");
    await expect(box(composer(page)).locator(".lit-user-mention")).toHaveCount(0);
    await page.keyboard.type("Hi @");
    await page.keyboard.type(sam.t);
    await page.keyboard.press("Enter");
    await page.keyboard.type("!");
    await page.keyboard.press("Enter");
    await expect(composer(page)).toHaveCount(0);

    const card = page.locator(".lit-margin-card").first();
    const edit = await editComment(page, card);
    await edit.click();
    await page.keyboard.press(process.platform === "darwin" ? "Meta+ArrowDown" : "Control+End");
    await page.keyboard.press("Backspace"); // the "!"
    await page.keyboard.press("Backspace"); // the space put after the chip
    await page.keyboard.press("Backspace"); // the chip
    await expect(edit.locator(".lit-user-mention")).toHaveCount(0);
    await page.getByRole("button", { name: "Cancel" }).click();
    await expect(card.locator(".bn-thread-comment").first().locator(".lit-user-mention")).toHaveText(`@${sam.name}`);
    await expect(card.locator(".bn-thread-comment").first()).toContainText("!");
    await closeAll(maya, sam);
  });
});

test.describe("the keyboard", () => {
  test("Cmd+Shift+C comments on the selected text; with only a caret it comments on the whole block", async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const { ed } = await pageWith(maya, "We ship the beta in March.\n\nSecond point here.");
    const { page } = maya;
    // A selection made from the keyboard.
    await caretIn(page, ed, "We ship", 3);
    for (let i = 0; i < 4; i++) await page.keyboard.press("Shift+ArrowRight");
    await page.keyboard.press("ControlOrMeta+Shift+c");
    await expect(box(composer(page))).toBeFocused();
    await page.keyboard.type("About ship");
    await page.keyboard.press("Enter");
    await expect(composer(page)).toHaveCount(0);
    await expect(marks(ed)).toHaveText("ship");
    // A caret only: the block's text.
    await caretIn(page, ed, "Second point", 3);
    await page.keyboard.press("ControlOrMeta+Shift+c");
    await expect(box(composer(page))).toBeFocused();
    await page.keyboard.type("About the line");
    await page.keyboard.press("Enter");
    await expect(composer(page)).toHaveCount(0);
    await expect(marks(ed).filter({ hasText: "Second" })).toHaveText("Second point here.");
    await closeAll(maya);
  });

  test("Tab moves from the reply box to the box's buttons and on, never into the page's text", async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const { ed } = await pageWith(maya, "We ship the beta in March.");
    const { page } = maya;
    await commentOn(page, ed, "beta", "First");
    // The caret into "beta" from the keyboard (a click on it would open the thread).
    await caretIn(page, ed, "We ship", 0);
    for (let i = 0; i < "We ship the be".length; i++) await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ControlOrMeta+Shift+c");
    const thread = openThread(page);
    await expect(box(thread)).toBeFocused();
    await page.keyboard.type("draft");
    // Tab does not indent or leave text in the page.
    await page.keyboard.press("Tab");
    await expect(ed).toHaveText("We ship the beta in March.");
    const focused = await page.evaluate(() => {
      const a = document.activeElement as HTMLElement;
      return { inThread: !!a.closest(".bn-thread"), label: a.getAttribute("aria-label") ?? a.textContent };
    });
    expect(focused.inThread, `focus after Tab: ${focused.label}`).toBe(true);
    // Shift+Tab back to the text that was written, which is still there.
    await page.keyboard.press("Shift+Tab");
    await expect(box(thread)).toBeFocused();
    await expect(box(thread)).toHaveText("draft");
    await closeAll(maya);
  });
});

test.describe("the keyboard (more)", () => {
  test("Cmd+Shift+C on a comment opened by a click puts the cursor in its reply box", async ({ browser }) => {
    // Once a bug: the thread is already selected, so selectThread(same id) changes nothing and the reply-focus effect (Comments.tsx Thread useEffect on [selected, ...]) never runs again.
    const maya = await person(browser, "Maya");
    const { ed } = await pageWith(maya, "We ship the beta in March.");
    const { page } = maya;
    await commentOn(page, ed, "beta", "First");
    await marks(ed).click();
    const thread = openThread(page);
    await expect(thread).toContainText("First");
    await page.keyboard.press("ControlOrMeta+Shift+c");
    await expect(box(thread)).toBeFocused();
    await closeAll(maya);
  });
});

test.describe("what text can carry a comment", () => {
  test("a word in a heading, list items, a to-do, a quote, a callout, a toggle and a table cell", async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const words = ["Alpha", "Bravo", "Charlie", "Delta", "Echo", "Foxtrot", "Golf", "Hotel"];
    const { ed, id } = await pageWith(maya, [
      { type: "heading", props: { level: 2 }, content: "Heading Alpha words" },
      { type: "bulletListItem", content: "Bullet Bravo words" },
      { type: "numberedListItem", content: "Number Charlie words" },
      { type: "checkListItem", content: "Todo Delta words" },
      { type: "quote", content: "Quote Echo words" },
      { type: "callout", content: "Callout Foxtrot words" },
      { type: "toggleListItem", content: "Toggle Golf words" },
      { type: "table", content: { type: "tableContent", rows: [{ cells: ["Cell Hotel words", "Other cell"] }] } },
      { type: "paragraph", content: "Last line." },
    ]);
    const { page } = maya;
    await expect(ed).toContainText("Cell Hotel words");
    for (const w of words) {
      await selectWord(page, ed, w);
      await startComment(page);
      await page.keyboard.type(`On ${w}`);
      await page.keyboard.press("Enter");
      await expect(composer(page), `the box for ${w} closed`).toHaveCount(0);
      await expect(marks(ed).filter({ hasText: w }), `${w} is highlighted`).toHaveText(w);
    }
    // The blocks keep their type and text.
    await expect(ed.locator("h2")).toHaveText("Heading Alpha words");
    await expect(ed.locator("blockquote")).toContainText("Quote Echo words");
    await expect(ed.locator("td").first()).toHaveText("Cell Hotel words");
    await expect.poll(async () => (await comments(page, id)).length).toBe(words.length);
    await page.reload();
    const ed2 = (await editor(page)).first();
    for (const w of words) await expect(marks(ed2).filter({ hasText: w })).toHaveText(w);
    // A click on each opens its own comment.
    for (const w of ["Alpha", "Hotel", "Golf"]) {
      await marks(ed2).filter({ hasText: w }).click();
      await expect(openThread(page)).toContainText(`On ${w}`);
      await page.keyboard.press("Escape");
      await expect(openThread(page)).toHaveCount(0);
    }
    await closeAll(maya);
  });

  test("text across two paragraphs is one comment, highlighted in both", async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const { ed, id } = await pageWith(maya, "We ship the beta in March.\n\nSecond point here.\n\nThird line.");
    const { page } = maya;
    await selectFromTo(page, ed, "beta", "Second");
    await startComment(page);
    await page.keyboard.type("Spans two");
    await page.keyboard.press("Enter");
    await expect(composer(page)).toHaveCount(0);
    await expect(marks(ed)).toHaveText(["beta in March.", "Second"]);
    const ids = await marks(ed).evaluateAll((els) => els.map((e) => e.getAttribute("data-bn-thread-id")));
    expect(new Set(ids).size).toBe(1);
    expect(await comments(page, id)).toHaveLength(1);
    // One card, and the panel quotes all the text.
    await expect(page.locator(".lit-margin-card")).toHaveCount(1);
    await openPanel(page);
    await expect(page.locator(".lit-threads .lit-thread-quote")).toHaveText(/beta in March\.\s*Second/);
    await page.reload();
    const ed2 = (await editor(page)).first();
    await expect(marks(ed2)).toHaveText(["beta in March.", "Second"]);
    // A click on either part opens it.
    await marks(ed2).filter({ hasText: "Second" }).click();
    await expect(openThread(page)).toContainText("Spans two");
    await page.keyboard.press("Escape");
    await marks(ed2).filter({ hasText: "beta" }).click();
    await expect(openThread(page)).toContainText("Spans two");
    await closeAll(maya);
  });

  test("text with bold and a link keeps its formatting and link under the comment", async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const { ed } = await pageWith(maya, "We **ship the** [beta build](https://example.com/b) in March.", undefined, "We ship the beta build");
    const { page } = maya;
    await expect(ed.locator("a")).toHaveText("beta build");
    await selectFromTo(page, ed, "ship", "beta build");
    await startComment(page);
    await page.keyboard.type("Formatted");
    await page.keyboard.press("Enter");
    await expect(composer(page)).toHaveCount(0);
    await expect.poll(async () => (await marks(ed).allTextContents()).join("")).toBe("ship the beta build");
    await expect(ed.locator("strong")).toHaveText("ship the");
    await expect(ed.locator("a")).toHaveText("beta build");
    await expect(ed.locator("a")).toHaveAttribute("href", "https://example.com/b");
    // A click on the bold part opens the comment.
    await ed.locator("strong").click();
    await expect(openThread(page)).toContainText("Formatted");
    await page.reload();
    const ed2 = (await editor(page)).first();
    await expect.poll(async () => (await marks(ed2).allTextContents()).join("")).toBe("ship the beta build");
    await expect(ed2.locator("a")).toHaveAttribute("href", "https://example.com/b");
    await closeAll(maya);
  });

  test("a comment inside commented text: each click opens the most specific one, and both stay", async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const { ed, id } = await pageWith(maya, "We ship the beta in March.\n\nPlain line.");
    const { page } = maya;
    await selectFromTo(page, ed, "ship", "beta");
    await startComment(page);
    await page.keyboard.type("Outer note");
    await page.keyboard.press("Enter");
    await expect(composer(page)).toHaveCount(0);
    await page.keyboard.press("Escape");
    // The word inside, already commented: the toolbar still offers Comment.
    await selectWord(page, ed, "the");
    await startComment(page);
    await page.keyboard.type("Inner note");
    await page.keyboard.press("Enter");
    await expect(composer(page)).toHaveCount(0);
    await expect.poll(async () => (await comments(page, id)).length).toBe(2);
    await page.keyboard.press("Escape");

    await ed.locator(".bn-thread-mark").filter({ hasText: /^the$/ }).first().click();
    await expect(openThread(page)).toContainText("Inner note");
    await expect(openThread(page)).not.toContainText("Outer note");
    await page.keyboard.press("Escape");
    await ed.getByText("Plain line.").click();
    const ship = await textBox(ed, "ship", 1, 2);
    await page.mouse.click(ship.x, ship.y);
    await expect(openThread(page)).toContainText("Outer note");
    // Reloaded, both are still there and the outer still covers all its text.
    await page.reload();
    const ed2 = (await editor(page)).first();
    await expect(page.locator(".lit-margin-card")).toHaveCount(2);
    const covered = await ed2.evaluate((root) => {
      const byThread = new Map<string, string>();
      for (const m of root.querySelectorAll(".bn-thread-mark")) {
        const t = m.getAttribute("data-bn-thread-id")!;
        byThread.set(t, (byThread.get(t) ?? "") + m.textContent);
      }
      return [...byThread.values()].sort();
    });
    expect(covered).toEqual(["ship the beta", "the"]);
    await closeAll(maya);
  });

  test("partly overlapping comments: the shared text opens the shorter one, each keeps its own text", async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const { ed, id } = await pageWith(maya, "We ship the beta in March.\n\nPlain line.");
    const { page } = maya;
    await selectFromTo(page, ed, "We", "ship the");
    await startComment(page);
    await page.keyboard.type("Long one");
    await page.keyboard.press("Enter");
    await expect(composer(page)).toHaveCount(0);
    await page.keyboard.press("Escape");
    await selectFromTo(page, ed, "the beta", "in");
    await startComment(page);
    await page.keyboard.type("Short one");
    await page.keyboard.press("Enter");
    await expect(composer(page)).toHaveCount(0);
    await expect.poll(async () => (await comments(page, id)).map((t: any) => t.quote ?? t.text ?? "").length).toBe(2);
    await page.keyboard.press("Escape");
    const the = await textBox(ed, "the beta", 1, 2);
    await page.mouse.click(the.x, the.y);
    await expect(openThread(page)).toContainText("Short one");
    await page.keyboard.press("Escape");
    const we = await textBox(ed, "We ship", 0, 1);
    await page.mouse.click(we.x, we.y);
    await expect(openThread(page)).toContainText("Long one");
    await closeAll(maya);
  });
});

test.describe("what text can carry a comment, for someone who can only comment", () => {
  test("a comment inside another one's text and a comment across two paragraphs both keep every highlight", async ({ browser }) => {
    const [maya, sam] = [await person(browser, "Maya"), await person(browser, "Sam")];
    const { id } = await pageWith(maya, "We ship the beta in March.\n\nSecond point here.\n\nPlain line.");
    await share(maya, id, sam, "comment");
    const { page } = sam;
    await page.goto(`/p/${id}`);
    const ed = (await editor(page)).first();
    await expect(ed).toContainText("We ship the beta");
    await selectFromTo(page, ed, "ship", "Second");
    await startComment(page);
    await page.keyboard.type("Outer from Sam");
    await page.keyboard.press("Enter");
    await expect(composer(page)).toHaveCount(0);
    await expect.poll(async () => (await marks(ed).allTextContents()).join("|")).toBe("ship the beta in March.|Second");
    await page.keyboard.press("Escape");
    await selectWord(page, ed, "beta");
    await startComment(page);
    await page.keyboard.type("Inner from Sam");
    await page.keyboard.press("Enter");
    await expect(composer(page)).toHaveCount(0);
    await expect.poll(async () => (await comments(page, id)).length).toBe(2);
    const covered = async (root: Locator) => root.evaluate((r) => {
      const byThread = new Map<string, string>();
      for (const m of r.querySelectorAll(".bn-thread-mark:not([data-orphan])")) {
        const t = m.getAttribute("data-bn-thread-id")!;
        byThread.set(t, (byThread.get(t) ?? "") + m.textContent);
      }
      return [...byThread.values()].sort();
    });
    await expect.poll(() => covered(ed)).toEqual(["beta", "ship the beta in March.Second"]);
    // Maya sees the same, and so does a reload.
    await expect.poll(() => covered(maya.page.locator(".lit-editor .bn-editor").first())).toEqual(["beta", "ship the beta in March.Second"]);
    await page.reload();
    await expect.poll(async () => covered((await editor(page)).first())).toEqual(["beta", "ship the beta in March.Second"]);
    await marks((await editor(page)).first()).filter({ hasText: /^beta$/ }).last().click();
    await expect(openThread(page)).toContainText("Inner from Sam");
    await closeAll(maya, sam);
  });
});

test.describe("when the commented text changes", () => {
  /** A page with "beta" commented, and that thread's id. */
  async function commented(browser: Browser) {
    const maya = await person(browser, "Maya");
    const { ed, id } = await pageWith(maya, "We ship the beta in March.\n\nSecond point here.");
    await commentOn(maya.page, ed, "beta", "About beta");
    await maya.page.keyboard.press("Escape");
    const threadId = (await marks(ed).getAttribute("data-bn-thread-id"))!;
    return { maya, page: maya.page, ed, id, threadId };
  }

  test("typing inside the highlight grows it; typing at its edges does not", async ({ browser }) => {
    const { maya, page, ed, id } = await commented(browser);
    await caretIn(page, ed, "We ship", 0);
    for (let i = 0; i < "We ship the be".length; i++) await page.keyboard.press("ArrowRight");
    await page.keyboard.type("XX");
    await expect(ed).toContainText("We ship the beXXta in March.");
    await expect(marks(ed)).toHaveText("beXXta");
    // At the end edge, and at the start edge.
    for (let i = 0; i < 2; i++) await page.keyboard.press("ArrowRight");
    await page.keyboard.type("Y");
    for (let i = 0; i < "beXXtaY".length; i++) await page.keyboard.press("ArrowLeft");
    await page.keyboard.type("Z");
    await expect(ed).toContainText("We ship the ZbeXXtaY in March.");
    await expect(marks(ed)).toHaveText("beXXta");
    await expect.poll(async () => (await comments(page, id))[0]?.comments[0].text).toBe("About beta");
    await page.reload();
    await expect(marks((await editor(page)).first())).toHaveText("beXXta");
    await closeAll(maya);
  });

  test("deleting part of the commented text keeps the comment on what is left", async ({ browser }) => {
    const { maya, page, ed, id } = await commented(browser);
    await caretIn(page, ed, "We ship", 0);
    for (let i = 0; i < "We ship the be".length; i++) await page.keyboard.press("ArrowRight");
    await page.keyboard.press("Backspace"); // the "e"
    await page.keyboard.press("Delete"); // the "t"
    await expect(ed).toContainText("We ship the ba in March.");
    await expect(marks(ed)).toHaveText("ba");
    await expect(page.locator(".lit-margin-card")).toContainText("About beta");
    expect(await comments(page, id)).toHaveLength(1);
    await closeAll(maya);
  });

  test("deleting all the commented text keeps the comment in the panel, and undo brings the highlight back", async ({ browser }) => {
    const { maya, page, ed, id } = await commented(browser);
    await selectWord(page, ed, "beta");
    await page.keyboard.press("Backspace");
    await expect(ed).toContainText("We ship the  in March.");
    await expect(marks(ed)).toHaveCount(0);
    // The comment is not lost: it is listed, with a note that its text was deleted.
    await expect(page.locator(".lit-margin-card")).toHaveCount(0);
    const listed = await comments(page, id);
    expect(listed).toHaveLength(1);
    expect(listed[0].comments[0].text).toBe("About beta");
    await openPanel(page);
    const panel = page.locator(".lit-threads");
    await expect(panel.locator(".bn-thread")).toHaveCount(1);
    await expect(panel.locator(".bn-thread")).toContainText("About beta");
    await expect(panel.locator(".lit-thread-quote")).toHaveText("Commented text was deleted");
    await panel.getByRole("button", { name: "Close comments" }).click();

    // Undo: the text and its highlight are back, as is the card.
    await ed.focus();
    await page.keyboard.press(`${mod}+z`);
    await expect(ed).toContainText("We ship the beta in March.");
    await expect(marks(ed)).toHaveText("beta");
    await expect(page.locator(".lit-margin-card")).toContainText("About beta");
    // Redo deletes it again; undo once more and reload: still there.
    await page.keyboard.press(`${mod}+Shift+z`);
    await expect(marks(ed)).toHaveCount(0);
    await page.keyboard.press(`${mod}+z`);
    await expect(marks(ed)).toHaveText("beta");
    await page.reload();
    const ed2 = (await editor(page)).first();
    await expect(marks(ed2)).toHaveText("beta");
    await marks(ed2).click();
    await expect(openThread(page)).toContainText("About beta");
    await closeAll(maya);
  });

  test("deleting the whole block keeps the comment, and undo brings it back on its text", async ({ browser }) => {
    const { maya, page, ed, id } = await commented(browser);
    // Esc selects the block, Backspace deletes it.
    await caretIn(page, ed, "We ship", 1);
    await page.keyboard.press("Escape");
    await expect(ed.locator(".lit-block-selected")).toHaveCount(1);
    await page.keyboard.press("Backspace");
    await expect(ed).not.toContainText("We ship");
    await expect(page.locator(".lit-margin-card")).toHaveCount(0);
    await expect.poll(async () => (await comments(page, id)).length).toBe(1);
    await page.keyboard.press(`${mod}+z`);
    await expect(ed).toContainText("We ship the beta in March.");
    await expect(marks(ed)).toHaveText("beta");
    await expect(page.locator(".lit-margin-card")).toContainText("About beta");
    await closeAll(maya);
  });

  test("undo right after sending a comment does not take the highlight from a comment that stays", async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const { ed, id } = await pageWith(maya, "We ship the beta in March.\n\nSecond point here.");
    const { page } = maya;
    // Some typing first, so there is something to undo.
    await caretIn(page, ed, "Second point here.", "Second point here.".length);
    await page.keyboard.type(" Typed.");
    await commentOn(page, ed, "beta", "About beta");
    await page.keyboard.press("Escape");
    await ed.focus();
    await page.keyboard.press(`${mod}+z`);
    await page.waitForTimeout(300);
    // Either the comment is undone (gone from the list too) or it stays with its highlight; never a comment cut off from its text.
    const listed = await comments(page, id);
    const highlighted = await marks(ed).count();
    expect({ threads: listed.length, highlighted }, "a thread without a highlight").not.toEqual({ threads: 1, highlighted: 0 });
    await closeAll(maya);
  });

  test("copying commented text and pasting it elsewhere does not copy the comment", async ({ browser }) => {
    const { maya, page, ed, id, threadId } = await commented(browser);
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    await selectFromTo(page, ed, "ship", "beta");
    await page.keyboard.press(`${mod}+c`);
    await caretIn(page, ed, "Second point here.", "Second point here.".length);
    await page.keyboard.type(" ");
    await page.keyboard.press(`${mod}+v`);
    await expect(ed).toContainText("Second point here. ship the beta");
    // One highlight for the thread: on the original words only.
    await expect(ed.locator(`.bn-thread-mark[data-bn-thread-id="${threadId}"]`)).toHaveCount(1);
    await expect(marks(ed)).toHaveText("beta");
    expect(await comments(page, id)).toHaveLength(1);
    await page.reload();
    const ed2 = (await editor(page)).first();
    await expect(ed2).toContainText("Second point here. ship the beta");
    await expect(marks(ed2)).toHaveCount(1);
    await closeAll(maya);
  });

  test("cutting commented text and pasting it elsewhere moves the comment with it", async ({ browser }) => {
    const { maya, page, ed, id } = await commented(browser);
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    await selectWord(page, ed, "beta");
    await page.keyboard.press(`${mod}+x`);
    await expect(ed).toContainText("We ship the  in March.");
    await caretIn(page, ed, "Second point here.", "Second point here.".length);
    await page.keyboard.type(" ");
    await page.keyboard.press(`${mod}+v`);
    await expect(ed).toContainText("Second point here. beta");
    await expect(marks(ed)).toHaveText("beta");
    await expect(page.locator(".lit-margin-card")).toContainText("About beta");
    expect(await comments(page, id)).toHaveLength(1);
    await closeAll(maya);
  });

  test("cutting more than the commented word and pasting it twice puts the highlight back once, on the word", async ({ browser }) => {
    const { maya, page, ed, id } = await commented(browser);
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    // "the beta in" with the mouse: the comment covers only "beta".
    const a = await textBox(ed, "the beta in", 0, 0);
    const b = await textBox(ed, "the beta in", 11, 11);
    await page.mouse.move(a.left, a.y);
    await page.mouse.down();
    await page.mouse.move(b.left, b.y, { steps: 5 });
    await page.mouse.up();
    await page.keyboard.press(`${mod}+x`);
    await expect(ed).toContainText("We ship  March.");
    await caretIn(page, ed, "Second point here.", "Second point here.".length);
    await page.keyboard.type(" ");
    await page.keyboard.press(`${mod}+v`);
    await expect(ed).toContainText("Second point here. the beta in");
    await expect(marks(ed)).toHaveText("beta");
    await page.keyboard.type(" ");
    await page.keyboard.press(`${mod}+v`);
    await expect(ed).toContainText("the beta in the beta in");
    await expect(marks(ed)).toHaveCount(1);
    expect(await comments(page, id)).toHaveLength(1);
    await closeAll(maya);
  });

  test("moving the block up and down keeps its comment and highlight", async ({ browser }) => {
    const { maya, page, ed, id } = await commented(browser);
    await caretIn(page, ed, "We ship", 1);
    await page.keyboard.press(`${mod}+Shift+ArrowDown`);
    await expect(ed.locator(".bn-block-content")).toHaveText(["Second point here.", "We ship the beta in March."]);
    await expect(marks(ed)).toHaveText("beta");
    // The card follows its text.
    const card = page.locator(".lit-margin-card");
    await expect.poll(async () => {
      const c = (await card.boundingBox())!;
      const m = (await marks(ed).boundingBox())!;
      return Math.abs(c.y - m.y);
    }).toBeLessThan(12);
    await page.keyboard.press(`${mod}+Shift+ArrowUp`);
    await expect(ed.locator(".bn-block-content")).toHaveText(["We ship the beta in March.", "Second point here."]);
    await expect(marks(ed)).toHaveText("beta");
    await page.keyboard.press(`${mod}+Shift+ArrowDown`);
    await page.reload();
    const ed2 = (await editor(page)).first();
    await expect(ed2.locator(".bn-block-content")).toHaveText(["Second point here.", "We ship the beta in March."]);
    await expect(marks(ed2)).toHaveText("beta");
    expect(await comments(page, id)).toHaveLength(1);
    await closeAll(maya);
  });

  test("moving a list item through nested lists keeps its comment, and goes where BlockNote put it", async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const { ed, id } = await pageWith(maya, "- Alpha\n  - Alpha one\n  - Alpha two\n- Bravo");
    const { page } = maya;
    // Each block's text with its depth: 1 at the top level.
    const tree = () =>
      ed.evaluate((root) =>
        [...root.querySelectorAll(".bn-block-content")].map((el) => {
          let d = 0;
          for (let p = el.parentElement; p && p !== root; p = p.parentElement) if (p.classList.contains("bn-block-group")) d++;
          return `${d} ${el.textContent}`;
        }),
      );
    await expect.poll(tree).toEqual(["1 Alpha", "2 Alpha one", "2 Alpha two", "1 Bravo"]);
    await commentOn(page, ed, "Bravo", "About bravo");
    await page.keyboard.press("Escape");
    await caretIn(page, ed, "Bravo", 5);
    const step = async (key: string, want: string[]) => {
      await page.keyboard.press(`${mod}+Shift+${key}`);
      await expect.poll(tree).toEqual(want);
      await expect(marks(ed)).toHaveText("Bravo");
    };
    // Up into the end of the item above's children, then up through them and out at the top.
    await step("ArrowUp", ["1 Alpha", "2 Alpha one", "2 Alpha two", "2 Bravo"]);
    await step("ArrowUp", ["1 Alpha", "2 Alpha one", "2 Bravo", "2 Alpha two"]);
    await step("ArrowUp", ["1 Alpha", "2 Bravo", "2 Alpha one", "2 Alpha two"]);
    await step("ArrowUp", ["1 Bravo", "1 Alpha", "2 Alpha one", "2 Alpha two"]);
    // Down into the start of the children below.
    await step("ArrowDown", ["1 Alpha", "2 Bravo", "2 Alpha one", "2 Alpha two"]);
    // The caret stayed at the end of the moved text.
    await page.keyboard.type("!");
    await expect.poll(tree).toEqual(["1 Alpha", "2 Bravo!", "2 Alpha one", "2 Alpha two"]);
    await page.reload();
    const ed2 = (await editor(page)).first();
    await expect(marks(ed2)).toHaveText("Bravo");
    expect(await comments(page, id)).toHaveLength(1);
    await closeAll(maya);
  });

  test("indenting and outdenting a list item from the text keeps its comment and highlight", async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const { ed, id } = await pageWith(maya, "- First item here\n- Second item here");
    const { page } = maya;
    await commentOn(page, ed, "Second", "About second");
    await page.keyboard.press("Escape");
    await caretIn(page, ed, "Second item here", 10);
    await page.keyboard.press("Tab");
    await expect(ed.locator(".bn-block-group .bn-block-group .bn-block-content")).toHaveText("Second item here");
    await expect(marks(ed)).toHaveText("Second");
    await page.keyboard.press("Shift+Tab");
    await expect(ed.locator(".bn-block-group .bn-block-group")).toHaveCount(0);
    await expect(marks(ed)).toHaveText("Second");
    expect(await comments(page, id)).toHaveLength(1);
    await closeAll(maya);
  });

  test("indenting and outdenting a selected block (Esc, then Tab) keeps its comment and highlight", async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const { ed, id } = await pageWith(maya, "- First item here\n- Second item here");
    const { page } = maya;
    await commentOn(page, ed, "Second", "About second");
    await page.keyboard.press("Escape");
    await caretIn(page, ed, "Second item here", 10);
    await page.keyboard.press("Escape");
    await expect(ed.locator(".lit-block-selected")).toHaveCount(1);
    await page.keyboard.press("Tab");
    await expect(ed.locator(".bn-block-group .bn-block-group .bn-block-content")).toHaveText("Second item here");
    await expect(marks(ed)).toHaveText("Second");
    await page.keyboard.press("Shift+Tab");
    await expect(ed.locator(".bn-block-group .bn-block-group")).toHaveCount(0);
    await expect(marks(ed)).toHaveText("Second");
    expect(await comments(page, id)).toHaveLength(1);
    await closeAll(maya);
  });

  test("turning the block into a heading or a to-do keeps its comment and highlight", async ({ browser }) => {
    const { maya, page, ed, id } = await commented(browser);
    await caretIn(page, ed, "We ship", 1);
    await page.keyboard.press(process.platform === "darwin" ? "Meta+Alt+1" : "Control+Shift+1");
    await expect(ed.locator("h1")).toHaveText("We ship the beta in March.");
    await expect(marks(ed)).toHaveText("beta");
    await page.keyboard.press(process.platform === "darwin" ? "Meta+Alt+4" : "Control+Shift+4");
    await expect(ed.locator("h1")).toHaveCount(0);
    await expect(ed.locator("[data-content-type='checkListItem']")).toContainText("We ship the beta in March.");
    await expect(marks(ed)).toHaveText("beta");
    await page.reload();
    await expect(marks((await editor(page)).first())).toHaveText("beta");
    expect(await comments(page, id)).toHaveLength(1);
    await closeAll(maya);
  });

  test("dragging the block by its handle keeps its comment and highlight", async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const { ed, id } = await pageWith(maya, "We ship the beta in March.\n\nSecond point here.\n\nThird line here.");
    const { page } = maya;
    await commentOn(page, ed, "beta", "About beta");
    await page.keyboard.press("Escape");
    const blocks = ed.locator(".bn-block-content");
    await blocks.first().hover();
    await page.locator(".lit-drag-handle").hover();
    const target = (await blocks.nth(2).boundingBox())!;
    await page.mouse.down();
    await page.mouse.move(target.x + 20, target.y + target.height - 2, { steps: 20 });
    await page.mouse.up();
    await expect(blocks).toHaveText(["Second point here.", "Third line here.", "We ship the beta in March."]);
    await expect(marks(ed)).toHaveText("beta");
    await expect(page.locator(".lit-margin-card")).toContainText("About beta");
    await page.reload();
    await expect(marks((await editor(page)).first())).toHaveText("beta");
    expect(await comments(page, id)).toHaveLength(1);
    await closeAll(maya);
  });

  test("duplicating the page leaves the comment on the original only, with no stray highlight in the copy", async ({ browser }) => {
    const { maya, page, ed, id } = await commented(browser);
    await page.locator(".lit-topbar [title='Style, export, and more…']").click();
    await page.locator(".lit-popover").last().locator(".lit-menu-item", { hasText: /^Duplicate/ }).click();
    const item = page.locator(".lit-sidebar .lit-tree-item", { hasText: `Notes ${maya.t} (copy)` }).first();
    await expect(item).toBeVisible();
    await item.click();
    await expect(page).not.toHaveURL(new RegExp(id));
    const copy = (await editor(page)).first();
    await expect(copy).toContainText("We ship the beta in March.");
    await expect(copy.locator(".bn-thread-mark")).toHaveCount(0);
    await expect(page.locator(".lit-margin-card, .lit-comment-marker")).toHaveCount(0);
    const copyId = page.url().match(/\/p\/([a-z0-9]+)/)![1];
    expect(await comments(page, copyId, true)).toEqual([]);
    // The original is untouched.
    expect(await comments(page, id)).toHaveLength(1);
    await page.goto(`/p/${id}`);
    await expect(marks((await editor(page)).first())).toHaveText("beta");
    expect(ed).toBeTruthy();
    await closeAll(maya);
  });

  test("a reload keeps every thread, reply, reaction, resolved thread and highlight", async ({ browser }) => {
    const { maya, page, ed, id } = await commented(browser);
    await commentOn(page, ed, "Second", "About second");
    await page.keyboard.press("Escape");
    // A reply and a reaction on the first; the second resolved.
    await marks(ed).filter({ hasText: "beta" }).click();
    const thread = openThread(page);
    await box(thread).click();
    await page.keyboard.type("A reply");
    await page.keyboard.press("Enter");
    await expect(thread.locator(".bn-thread-comment")).toHaveCount(2);
    // The reaction through the API (reacting in the UI is tested in comments-panel.spec.ts).
    const t = (await comments(page, id))[0];
    const r = await page.request.post(`/api/pages/${id}/threads/${t.threadId}/comments/${t.comments[0].commentId}/reactions`, { data: { emoji: "👍" } });
    expect(r.ok(), await r.text()).toBeTruthy();
    await expect(thread.locator(".bn-comment-reaction")).toContainText("1");
    await page.keyboard.press("Escape");
    // Resolved through the API too (resolving in the UI is tested in comments.spec.ts).
    const second = (await comments(page, id)).find((x: any) => x.comments[0].text === "About second");
    const res = await page.request.post(`/api/pages/${id}/threads/${second.threadId}/resolve`);
    expect(res.ok(), await res.text()).toBeTruthy();
    await expect(marks(ed)).toHaveCount(1);
    const before = await comments(page, id, true);

    await page.reload();
    const ed2 = (await editor(page)).first();
    await expect(marks(ed2)).toHaveText("beta");
    const card = page.locator(".lit-margin-card");
    await expect(card).toHaveCount(1);
    await expect(card.locator(".bn-thread-comment")).toHaveCount(2);
    await expect(card.locator(".bn-comment-reaction")).toContainText("1");
    expect(await comments(page, id, true)).toEqual(before);
    await openPanel(page);
    const panel = page.locator(".lit-threads");
    await panel.locator(".lit-threads-filter").click();
    await page.locator(".lit-threads-filter-menu .lit-menu-item", { hasText: "Resolved comments" }).click();
    await expect(panel.locator(".bn-thread")).toContainText("About second");
    await closeAll(maya);
  });
});

test.describe("unsent and unsaved text is never dropped silently", () => {
  test("Cmd+Z in the comment box undoes the box's typing, not the page's", async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const { ed } = await pageWith(maya, "We ship the beta in March.\n\nSecond point here.");
    const { page } = maya;
    await caretIn(page, ed, "Second point here.", "Second point here.".length);
    await page.keyboard.type(" Typed.");
    await expect(ed).toContainText("Second point here. Typed.");
    await selectWord(page, ed, "beta");
    await startComment(page);
    await page.keyboard.type("Hello there");
    await page.keyboard.press(`${mod}+z`);
    await expect(ed).toContainText("Second point here. Typed.");
    await expect(box(composer(page))).toBeFocused();
    expect(await box(composer(page)).innerText()).not.toBe("Hello there");
    await page.keyboard.press(`${mod}+Shift+z`);
    await expect(box(composer(page))).toHaveText("Hello there");
    await expect(ed).toContainText("Second point here. Typed.");
    await page.keyboard.press("Enter");
    await expect(composer(page)).toHaveCount(0);
    await closeAll(maya);
  });

  test("a click on the page while a comment is being edited does not drop the edit unasked", async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const { ed, id } = await pageWith(maya, "We ship the beta in March.\n\nSecond point here.");
    const { page } = maya;
    await commentOn(page, ed, "beta", "Original text");
    const card = page.locator(".lit-margin-card").first();
    const edit = await editComment(page, card);
    await edit.click();
    await page.keyboard.press(process.platform === "darwin" ? "Meta+ArrowDown" : "Control+End");
    await page.keyboard.type(" plus an edit");
    await expect(edit).toHaveText("Original text plus an edit");
    await ed.getByText("Second point here.").click();
    // Either asked first, or the edit is still open with its text.
    const question = page.getByRole("alertdialog", { name: /Discard/ });
    if (await question.isVisible().catch(() => false)) {
      await question.getByRole("button", { name: "Keep writing" }).click();
    }
    await expect(page.locator(".lit-margin-card .bn-thread-comment .bn-editor[contenteditable='true']").filter({ hasText: "plus an edit" })).toBeVisible();
    expect((await comments(page, id))[0].comments[0].text).toBe("Original text");
    await closeAll(maya);
  });

  test("Esc while editing a comment does not drop the edit unasked", async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const { ed } = await pageWith(maya, "We ship the beta in March.");
    const { page } = maya;
    await commentOn(page, ed, "beta", "Original text");
    const card = page.locator(".lit-margin-card").first();
    const edit = await editComment(page, card);
    await edit.click();
    await page.keyboard.press(process.platform === "darwin" ? "Meta+ArrowDown" : "Control+End");
    await page.keyboard.type(" plus an edit");
    await page.keyboard.press("Escape");
    const question = page.getByRole("alertdialog", { name: /Discard/ });
    if (await question.isVisible().catch(() => false)) {
      await question.getByRole("button", { name: "Keep writing" }).click();
    }
    await expect(page.locator(".lit-margin-card .bn-thread-comment .bn-editor[contenteditable='true']").filter({ hasText: "plus an edit" })).toBeVisible();
    await closeAll(maya);
  });

  test("a comment being written when its text is deleted by someone else is not lost", async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const { ed, id } = await pageWith(maya, "We ship the beta in March.\n\nSecond point here.");
    const { page } = maya;
    await selectWord(page, ed, "beta");
    await startComment(page);
    await page.keyboard.type("Is March right?");
    // An agent (or a teammate) deletes the paragraph meanwhile.
    const blocks = (await (await page.request.get(`/api/agent/pages/${id}?format=blocks`)).json());
    const first = (blocks.blocks ?? blocks.page?.blocks ?? []).find((b: any) => JSON.stringify(b).includes("We ship"));
    expect(first, JSON.stringify(blocks).slice(0, 300)).toBeTruthy();
    const r = await page.request.delete(`/api/agent/pages/${id}/blocks/${first.id}`);
    expect(r.ok(), await r.text()).toBeTruthy();
    await expect(ed).not.toContainText("We ship");
    // The box is still there with its text, or the comment was kept (listed, its text deleted).
    if (await composer(page).isVisible()) {
      await expect(box(composer(page))).toHaveText("Is March right?");
      await box(composer(page)).click();
      await page.keyboard.press("Enter");
    }
    await expect.poll(async () => (await comments(page, id)).map((t: any) => t.comments[0].text), { timeout: 5000 }).toEqual(["Is March right?"]);
    await closeAll(maya);
  });
});
