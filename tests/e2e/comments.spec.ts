// Page and inline comments: closing a box with text in it, the comments panel with its
// Open / Resolved filter and Reopen, and page-level comments under the title.
import type { Browser, Locator, Page } from "@playwright/test";
import { pageRoute, test, expect, signIn, editor, pageErrors, apiPage } from "./fixtures";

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

const inbox = async (p: Person) => (await (await p.page.request.get("/api/inbox")).json()).items as any[];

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

/** A private page with some text, open in the owner's browser. */
async function pageWith(owner: Person, markdown: string, title = `Notes ${owner.t}`) {
  const p = await apiPage(owner.page, { title, isPrivate: true });
  const r = await owner.page.request.post(`/api/agent/pages/${p.id}/blocks`, { data: { markdown } });
  expect(r.ok(), await r.text()).toBeTruthy();
  await owner.page.goto(`/p/${p.id}`);
  const ed = await editor(owner.page);
  await expect(ed).toContainText(markdown.split("\n")[0].slice(0, 12));
  return { id: p.id, ed };
}

/** The placeholder text an empty comment box shows. */
const placeholder = (scope: Locator) =>
  scope.evaluate((el) => {
    for (const n of el.querySelectorAll(".bn-editor *")) {
      for (const pseudo of ["::before", "::after"]) {
        const c = getComputedStyle(n, pseudo).content;
        if (c && c !== "none" && c !== "normal" && c.length > 2) return c;
      }
    }
    return "";
  });

const commentButton = (page: Page) =>
  page.locator(".bn-formatting-toolbar [data-test='addcomment'], .bn-formatting-toolbar button[aria-label*='omment']").first();
const box = (scope: Page | Locator) => scope.locator(".bn-comment-editor .bn-editor[contenteditable='true']").last();
const send = (scope: Page | Locator) => scope.getByRole("button", { name: "Send" });
/** The thread opened from its text: floating over it, or (on wide pages) its card in the margin. */
const openThread = (page: Page) => page.locator(".lit-thread-floating, .lit-thread-margin.selected");
const openPanel = (page: Page) => page.locator(".lit-topbar [title='View all comments']").click();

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

/** Select a word and send a comment on it through the floating composer. */
async function commentOn(page: Page, ed: Locator, word: string, text: string) {
  await selectWord(page, ed, word);
  await commentButton(page).click();
  await expect(box(page)).toBeFocused();
  await page.keyboard.type(text);
  await send(page).click();
  await expect(ed.locator(".bn-thread-mark:not([data-orphan])").filter({ hasText: word })).toBeVisible();
  // The highlight shows a moment before the box closes. Its editor is inside the page's.
  await expect(page.locator(".lit-thread-new")).toHaveCount(0);
}

/** Hover a comment and press one of its actions (by its label). */
async function action(thread: Locator, label: string) {
  const first = thread.locator(".bn-thread-comment").first();
  await first.hover();
  await first.locator(`.lit-comment-actions [aria-label="${label}"], .lit-comment-actions button:has-text("${label}")`).first().click();
}

test.describe("comments and discussions", () => {

  test("closing a box with text in it asks first, and keeps the text and its place", { tag: "@browsers" }, async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const { ed, id } = await pageWith(maya, "We ship the beta in March.\n\n1\n\n2\n\n3\n\n4\n\n5\n\n6\n\nAnother line here.");
    const { page } = maya;
    const native: string[] = [];
    page.on("dialog", (d) => { native.push(d.message()); void d.dismiss(); });
    const question = page.getByRole("alertdialog", { name: "Discard this comment?" });
    const composer = page.locator(".lit-thread-new");

    // Empty: closes without a question.
    await selectWord(page, ed, "beta");
    await commentButton(page).click();
    await expect(box(composer)).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(composer).toHaveCount(0);

    await selectWord(page, ed, "beta");
    await commentButton(page).click();
    await expect(box(composer)).toBeFocused();
    await page.keyboard.type("Is this");
    // A click elsewhere in the text, then Esc, then a click on a sidebar page: none of them goes through.
    await ed.getByText("Another line here.").click();
    await expect(question).toBeVisible();
    await expect(question.getByRole("button", { name: "Keep writing" })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(question).toHaveCount(0);
    await expect(box(composer)).toBeFocused();
    await page.keyboard.type(" the");
    await page.keyboard.press("Escape");
    await question.getByRole("button", { name: "Keep writing" }).click();
    await expect(box(composer)).toBeFocused();
    await page.keyboard.type(" date?");
    await page.locator(".lit-sidebar .lit-tree-item").first().click();
    await question.getByRole("button", { name: "Keep writing" }).click();
    await expect(page).toHaveURL(pageRoute(id));
    await expect(box(composer)).toHaveText("Is this the date?");
    await page.keyboard.press("Enter");
    await expect(ed.locator(".bn-thread-mark")).toHaveText("beta");

    // The same for a reply.
    await ed.locator(".bn-thread-mark").click();
    const thread = openThread(page);
    await box(thread).click();
    await page.keyboard.type("Not yet");
    await ed.getByText("Another line here.").click();
    await question.getByRole("button", { name: "Keep writing" }).click();
    await expect(box(thread)).toHaveText("Not yet");
    await ed.getByText("Another line here.").click();
    await question.getByRole("button", { name: "Discard" }).click();
    await expect(thread).toHaveCount(0);
    // Discarded, and the page can be used again at once.
    await ed.getByText("Another line here.").click();
    // On a Mac, Safari's End key scrolls the page and leaves the caret.
    await page.keyboard.press(process.platform === "darwin" ? "Meta+ArrowRight" : "End");
    await page.keyboard.type(" Typed.");
    await expect(ed).toContainText("Another line here. Typed.");
    await ed.locator(".bn-thread-mark").click();
    await expect(thread.locator(".bn-thread-comment")).toHaveCount(1);
    expect(await box(thread).innerText()).not.toContain("Not yet");
    // Esc closes a thread opened from its text and leaves the caret there (not the block selected).
    await page.keyboard.press("Escape");
    await expect(thread).toHaveCount(0);
    await page.keyboard.press(process.platform === "darwin" ? "Meta+ArrowRight" : "End");
    await page.keyboard.type(" Soon.");
    await expect(ed).toContainText("We ship the beta in March. Soon.");
    expect(native).toEqual([]);
    await closeAll(maya);
  });

  test("a box left open by going to another page opens again with its text on return", async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const { ed, id } = await pageWith(maya, "We ship the beta in March.\n\nAnother line here.");
    const { page } = maya;
    const composer = page.locator(".lit-thread-new");
    const elsewhere = await apiPage(page, { title: `Elsewhere ${maya.t}`, isPrivate: true });

    await selectWord(page, ed, "beta");
    await commentButton(page).click();
    await expect(box(composer)).toBeFocused();
    await page.keyboard.type("Is this the date?");
    // Leave without a press on the page (a tab shortcut, Back, a menu), as the desktop app can.
    await page.evaluate((href) => {
      history.pushState(null, "", href);
      dispatchEvent(new PopStateEvent("popstate"));
    }, `/p/${elsewhere.id}`);
    await expect(page).toHaveURL(pageRoute(elsewhere.id));
    await expect(composer).toHaveCount(0);
    // Meanwhile an agent adds text above the commented words.
    const r = await page.request.post(`/api/agent/pages/${id}/blocks`, { data: { markdown: "Added while away.", at: "start" } });
    expect(r.ok(), await r.text()).toBeTruthy();

    await page.goBack();
    await expect(page).toHaveURL(pageRoute(id));
    await expect(box(composer)).toHaveText("Is this the date?");
    await expect(box(composer)).toBeFocused();
    await page.keyboard.type(" Yes.");
    await page.keyboard.press("Enter");
    await expect(composer).toHaveCount(0);
    await expect(ed.locator(".bn-thread-mark")).toHaveText("beta");
    await ed.locator(".bn-thread-mark").click();
    await expect(openThread(page).locator(".bn-thread-comment")).toContainText("Is this the date? Yes.");

    // Kept once: sent, it doesn't open again.
    await page.keyboard.press("Escape");
    await page.evaluate((href) => {
      history.pushState(null, "", href);
      dispatchEvent(new PopStateEvent("popstate"));
    }, `/p/${elsewhere.id}`);
    await expect(page).toHaveURL(pageRoute(elsewhere.id));
    await page.goBack();
    await expect(ed).toContainText("Added while away.");
    await page.waitForTimeout(300);
    await expect(composer).toHaveCount(0);
    await closeAll(maya);
  });

  test("closing a box while its comment is sending asks only if that fails", { tag: "@browsers" }, async ({ browser }) => {
    const [maya, sam] = [await person(browser, "Maya"), await person(browser, "Sam")];
    const { id } = await pageWith(maya, "We ship the beta in March.");
    await share(maya, id, sam, "comment");
    const { page } = sam;
    await page.goto(`/p/${id}`);
    const ed = page.locator(".lit-editor:not(.lit-loading) .bn-editor").first();
    const question = page.getByRole("alertdialog", { name: "Discard this comment?" });
    let answer: "send" | "fail" = "fail";
    await page.route("**/threads{,/**}", async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      await new Promise((done) => setTimeout(done, 600));
      await (answer === "send" ? route.continue() : route.abort());
    });

    await selectWord(page, ed, "beta");
    await commentButton(page).click();
    const composer = page.locator(".lit-thread-new");
    await expect(box(composer)).toBeFocused();
    await page.keyboard.type("Which day?");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Escape");
    await expect(question).toBeVisible();
    await question.getByRole("button", { name: "Keep writing" }).click();
    answer = "send";
    await expect(box(composer)).toBeFocused();
    await page.keyboard.press("Enter");
    await page.keyboard.press("Escape");
    await expect(composer).toHaveCount(0);
    await expect(question).toHaveCount(0);

    await ed.locator(".bn-thread-mark").click();
    const thread = openThread(page);
    await box(thread).click();
    await page.keyboard.type("The 12th?");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Escape");
    await expect(thread).toHaveCount(0);
    await expect(question).toHaveCount(0);
    await ed.locator(".bn-thread-mark").click();
    await expect(thread.locator(".bn-thread-comment")).toHaveCount(2);
    await closeAll(maya);
    // Not closeAll: the failed send above logs an error.
    await page.context().close();
  });

  test("Hebrew comments keep their direction after sending", async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const { ed } = await pageWith(maya, "Review the draft.");
    const { page } = maya;
    await selectWord(page, ed, "draft");
    await commentButton(page).click();
    await box(page).click();
    const text = "מה דעתך על הגרסה? (v2)";
    await page.keyboard.insertText(text);
    await expect(box(page).locator(".bn-block-content").first()).toHaveCSS("direction", "rtl");
    await send(page.locator(".lit-thread-new .lit-composer")).click();
    await ed.locator(".bn-thread-mark").first().click();
    const saved = page.locator(".lit-comment-body .bn-block-content").filter({ hasText: text }).first();
    await expect(saved).toHaveCSS("direction", "rtl");
    await closeAll(maya);
  });

  test("Cmd+Shift+C on commented text opens its comments one by one, most specific first", async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const { ed, id } = await pageWith(maya, "We ship the beta in March.\n\nPlain line here.");
    const { page } = maya;
    for (const [quote, text] of [["ship the beta", "Sentence note"], ["beta", "Word note"]]) {
      const r = await page.request.post(`/api/agent/pages/${id}/comments`, { data: { quote, text } });
      expect(r.ok(), await r.text()).toBeTruthy();
    }
    await expect(ed.locator(".bn-thread-mark:not([data-orphan])").filter({ hasText: "beta" })).toHaveCount(2);
    const thread = openThread(page);
    const shortcut = "ControlOrMeta+Shift+c";

    // The caret inside "beta", from the keyboard.
    await ed.getByText("Plain line here.").click();
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("Home");
    for (let i = 0; i < "We ship the b".length; i++) await page.keyboard.press("ArrowRight");
    await page.keyboard.press(shortcut);
    await expect(thread).toContainText("Word note");
    await expect(thread.locator(".lit-thread-place")).toContainText("1 of 2 on this text");
    await expect(box(thread)).toBeFocused();
    // Again, from the reply box: the next comment on that text, then back to the first.
    await page.keyboard.press(shortcut);
    await expect(thread).toContainText("Sentence note");
    await expect(thread.locator(".lit-thread-place")).toContainText("2 of 2 on this text");
    await expect(box(thread)).toBeFocused();
    await page.keyboard.press(shortcut);
    await expect(thread).toContainText("Word note");
    // A reply being written is not dropped for the next comment.
    await expect(box(thread)).toBeFocused();
    await page.keyboard.type("x");
    await page.keyboard.press(shortcut);
    await expect(page.getByText("Send or clear your reply first")).toBeVisible();
    await expect(thread).toContainText("Word note");
    await page.keyboard.press("Backspace");
    // Esc closes it and the caret is back where it was.
    await page.keyboard.press("Escape");
    await expect(thread).toHaveCount(0);
    await expect(ed).toBeFocused();
    await page.keyboard.type("Z");
    await expect(ed).toContainText("We ship the bZeta in March.");
    await page.keyboard.press("Backspace");

    // Plain text still starts a new comment.
    await ed.getByText("Plain line here.").click();
    await page.keyboard.press(shortcut);
    await expect(page.locator(".lit-thread-new")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator(".lit-thread-new")).toHaveCount(0);
    await page.keyboard.press("ArrowRight");
    await expect(page.locator(".bn-formatting-toolbar")).toHaveCount(0);

    // A click on the text opens the most specific comment too.
    await ed.locator(".bn-thread-mark").filter({ hasText: /^beta$/ }).click();
    await expect(thread).toContainText("Word note");
    await expect(thread.locator(".lit-thread-place")).toContainText("1 of 2 on this text");
    await closeAll(maya);
  });

  test("on wide pages open comments stay beside their text, and the selected one stands out", async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const { ed } = await pageWith(maya, "First point here.\n\nA\n\nB\n\nC\n\nSecond point here.");
    const page = maya.page;
    await selectWord(page, ed, "First");
    await commentButton(page).click();
    // The new comment's box opens in the margin, clear of the text.
    const composer = page.locator(".lit-thread-new");
    await expect(box(composer)).toBeFocused();
    const textRight = async () => {
      const r = (await ed.first().boundingBox())!;
      return r.x + r.width;
    };
    expect((await composer.boundingBox())!.x).toBeGreaterThan(await textRight());
    await page.keyboard.type("About the first");
    await page.keyboard.press("Enter");
    await expect(composer).toHaveCount(0);
    await commentOn(page, ed, "Second", "About the second");
    await page.mouse.click(5, 600);

    // Shown all the time, one card per thread, each level with its text and never over the text.
    const cards = page.locator(".lit-margin-card");
    await expect(cards).toHaveCount(2);
    await expect(page.locator(".lit-comment-marker")).toHaveCount(0);
    for (const [i, word] of [[0, "First"], [1, "Second"]] as const) {
      const card = (await cards.nth(i).boundingBox())!;
      const mark = (await ed.locator(".bn-thread-mark").filter({ hasText: word }).boundingBox())!;
      expect(card.x).toBeGreaterThan(await textRight());
      expect(Math.abs(card.y - mark.y)).toBeLessThan(12);
    }
    await expect(cards.nth(0)).toContainText("About the first");
    await expect(page.locator(".lit-margin-threads .bn-thread-composer")).toHaveCount(0);

    // A click on a card selects it: it moves out of the column, shows its reply box, and its text is highlighted.
    const left = async (i: number) => (await cards.nth(i).boundingBox())!.x;
    await cards.nth(1).click();
    await expect(cards.nth(1).locator(".bn-thread.selected")).toBeVisible();
    // A click on a card puts the cursor in its reply box.
    await expect(box(cards.nth(1))).toBeFocused();
    await expect.poll(async () => (await left(0)) - (await left(1))).toBeGreaterThan(10);
    await expect(ed.locator(".bn-thread-mark-selected")).toHaveText("Second");
    // A click on the other text selects its card instead; Esc puts it back in line.
    await ed.locator(".bn-thread-mark").filter({ hasText: "First" }).click();
    await expect(cards.nth(0).locator(".bn-thread.selected")).toBeVisible();
    await expect(cards.nth(1).locator(".bn-thread.selected")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(page.locator(".lit-margin-card .bn-thread.selected")).toHaveCount(0);
    await expect.poll(async () => Math.abs((await left(0)) - (await left(1)))).toBeLessThan(1);

    // Resolved comments leave the margin; with none left, the page takes its usual place again.
    await cards.nth(1).click();
    await action(cards.nth(1), "Resolve");
    await expect(cards).toHaveCount(1);

    // Too narrow for the margin: count bubbles, and the thread floats at its text.
    await page.setViewportSize({ width: 900, height: 900 });
    await expect(cards).toHaveCount(0);
    await expect(page.locator(".lit-comment-marker")).toHaveCount(1);
    await ed.locator(".bn-thread-mark").filter({ hasText: "First" }).click();
    await expect(page.locator(".lit-thread-floating")).toContainText("About the first");
    await closeAll(maya);
  });

  test("the first comment in the margin leaves the text where it was when there is room beside it", async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const page = maya.page;
    await page.setViewportSize({ width: 1920, height: 900 });
    const { ed } = await pageWith(maya, "First point here.\n\nSecond point here.");
    const text = async () => (await ed.first().boundingBox())!;
    const scroller = async () => (await page.locator(".lit-scroller").boundingBox())!;
    const before = await text();
    const s = await scroller();
    expect(Math.abs(before.x - s.x - (s.width - before.width) / 2)).toBeLessThan(2);

    await commentOn(page, ed, "First", "About the first");
    await page.mouse.click(5, 600);
    const card = page.locator(".lit-margin-card");
    await expect(card).toHaveCount(1);
    expect(Math.abs((await text()).x - before.x)).toBeLessThan(1);
    expect((await text()).width).toBeCloseTo(before.width, 0);

    // Less room: the text moves left only as far as the column needs, and keeps its width.
    await page.setViewportSize({ width: 1600, height: 900 });
    // The card keeps the page's usual 96px from the right edge (plus a scrollbar, where there is one).
    const roomRight = async () => {
      const c = (await card.boundingBox())!, sc = await scroller();
      return sc.x + sc.width - (c.x + c.width);
    };
    await expect.poll(roomRight).toBeGreaterThan(94);
    expect(await roomRight()).toBeLessThan(120);
    const now = await text(), sc = await scroller();
    expect(now.width).toBeCloseTo(before.width, 0);
    expect(now.x).toBeLessThan(sc.x + (sc.width - now.width) / 2 - 10);
    expect(now.x).toBeGreaterThan(sc.x + 96 + 10);
    await closeAll(maya);
  });

  test("reacting in a card far down a long page keeps the page where it is", async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const filler = Array.from({ length: 60 }, (_, i) => `Filler paragraph ${i} with some words.`).join("\n\n");
    const { ed } = await pageWith(maya, `${filler}\n\nTarget sentence down here.`);
    const page = maya.page;
    await ed.getByText("Target sentence down here.").evaluate((el) => el.scrollIntoView({ block: "center" }));
    await commentOn(page, ed, "Target", "A comment far down");
    await page.mouse.click(5, 600);
    const card = page.locator(".lit-margin-card");
    await card.click();
    await expect(box(card)).toBeFocused();
    await page.keyboard.type("A reply below it");
    await page.keyboard.press("Enter");
    await expect(card.locator(".bn-thread-comment")).toHaveCount(2);
    const scrollTop = () => page.locator(".lit-scroller").evaluate((el) => el.scrollTop);

    // The picker's search box takes focus as it opens; that once scrolled the page to the top.
    const reply = card.locator(".bn-thread-comment").nth(1);
    await reply.hover();
    const before = await scrollTop();
    expect(before).toBeGreaterThan(1000);
    await reply.getByRole("button", { name: "Add reaction" }).click();
    const search = page.locator("[frimousse-search]");
    await expect(search).toBeFocused();
    expect(Math.abs((await scrollTop()) - before)).toBeLessThan(5);
    // The picker opens beside the button, on screen.
    const at = (await search.boundingBox())!;
    expect(at.y).toBeGreaterThan(0);
    expect(at.y).toBeLessThan(900);

    await page.keyboard.type("thumbs up");
    await page.locator(".bn-frimousse-picker [frimousse-list] [frimousse-emoji]:visible").first().click();
    const chip = reply.locator(".bn-comment-reaction");
    await expect(chip).toHaveCount(1);
    await expect(chip).toContainText("1");
    expect(Math.abs((await scrollTop()) - before)).toBeLessThan(5);
    // Clicking your own reaction takes it back.
    await chip.click();
    await expect(chip).toHaveCount(0);
    await closeAll(maya);
  });

  test("the comments panel filters open and resolved threads and reopens discussions @smoke", async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const { ed } = await pageWith(maya, "First point here.\n\nSecond point here.");
    const page = maya.page;
    await commentOn(page, ed, "First", "About the first");
    await commentOn(page, ed, "Second", "About the second");

    await openPanel(page);
    const panel = page.locator(".lit-threads");
    await expect(panel.locator(".bn-thread")).toHaveCount(2);
    // In document order, each with the text it is on.
    await expect(panel.locator(".bn-thread").first()).toContainText("About the first");
    await expect(panel.locator(".bn-thread .lit-thread-quote").first()).toHaveText("First");

    // A full-height panel on the right edge, under the top bar; the page makes room for it.
    const geo = await panel.evaluate((el) => {
      const r = el.getBoundingClientRect();
      const bar = document.querySelector(".lit-topbar")!.getBoundingClientRect();
      const body = document.querySelector(".lit-scroller")!.getBoundingClientRect();
      return { top: r.top, bottom: r.bottom, right: r.right, left: r.left, barBottom: bar.bottom, vw: innerWidth, vh: innerHeight, bodyRight: body.right };
    });
    expect(Math.abs(geo.top - geo.barBottom)).toBeLessThanOrEqual(1);
    expect(geo.bottom).toBe(geo.vh);
    expect(geo.right).toBe(geo.vw);
    expect(geo.bodyRight).toBeLessThanOrEqual(geo.left + 1);

    // Resolve the first: it leaves Open and its highlight goes.
    await action(panel.locator(".bn-thread").first(), "Resolve");
    await expect(panel.locator(".bn-thread")).toHaveCount(1);
    await expect(panel.locator(".bn-thread")).toContainText("About the second");
    await expect(ed.locator(".bn-thread-mark:not([data-orphan])")).toHaveCount(1);

    // The filter: Resolved shows it, with who resolved it.
    await panel.getByRole("button", { name: "Open", exact: false }).first().click();
    const menu = page.locator(".lit-threads-filter-menu");
    await expect(menu.locator(".lit-menu-item")).toHaveText([/^Open comments/, /^Resolved comments/]);
    await menu.locator(".lit-menu-item", { hasText: "Resolved comments" }).click();
    await expect(panel.locator(".lit-threads-filter")).toContainText("Resolved");
    await expect(panel.locator(".bn-thread")).toHaveCount(1);
    await expect(panel.locator(".bn-thread")).toContainText("About the first");
    await expect(panel.locator(".lit-thread-resolved")).toContainText(`Resolved by ${maya.name}`);

    // Reopen: back in Open, highlighted in the text again.
    await action(panel.locator(".bn-thread").first(), "Reopen");
    await expect(panel.locator(".lit-threads-empty")).toHaveText("No resolved comments.");
    await panel.locator(".lit-threads-filter").click();
    await page.locator(".lit-threads-filter-menu .lit-menu-item", { hasText: "Open comments" }).click();
    await expect(panel.locator(".bn-thread")).toHaveCount(2);
    await expect(ed.locator(".bn-thread-mark:not([data-orphan])")).toHaveCount(2);

    // With the panel open, a clicked highlight selects its thread in the panel (no second floating copy).
    await ed.locator(".bn-thread-mark").filter({ hasText: "Second" }).click();
    await expect(panel.locator(".bn-thread.selected")).toContainText("About the second");
    await expect(page.locator(".bn-thread.lit-thread-floating")).toHaveCount(0);
    // Replying in the panel.
    await box(panel.locator(".bn-thread.selected")).click();
    await page.keyboard.type("A reply from the panel");
    await page.keyboard.press("Enter");
    await expect(panel.locator(".bn-thread.selected .bn-thread-comment")).toHaveCount(2);
    await expect(page.locator(".lit-comment-marker").last()).toHaveText("2");

    await panel.getByRole("button", { name: "Close comments" }).click();
    await expect(panel).toHaveCount(0);
    await closeAll(maya);
  });

  test("commenters can start page discussions below the title @smoke", async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const sam = await person(browser, "Sam");
    const { id, ed } = await pageWith(maya, "Body text of the plan.", `Plan ${maya.t}`);
    await share(maya, id, sam, "comment");
    const page = maya.page;

    // "Add comment" above the title opens the box under the title, not the panel.
    await expect(page.locator(".lit-page-discussion")).toHaveCount(0);
    await page.locator(".lit-page-header").hover();
    await page.locator(".lit-header-controls").getByText("Add comment").click();
    const discussion = page.locator(".lit-page-discussion");
    await expect(box(discussion)).toBeFocused();
    await expect(page.locator(".lit-threads")).toHaveCount(0);
    expect(await placeholder(discussion)).toContain("Add a comment…");
    // It sits between the title and the page's text.
    const order = await page.evaluate(() => {
      const y = (s: string) => document.querySelector(s)!.getBoundingClientRect().top;
      return [y(".lit-title"), y(".lit-page-discussion"), y(".lit-editor .bn-editor")];
    });
    expect(order[0]).toBeLessThan(order[1]);
    expect(order[1]).toBeLessThan(order[2]);

    await page.keyboard.type("Overall this plan needs dates");
    await page.keyboard.press("Enter");
    const mine = discussion.locator(".bn-thread").filter({ hasText: "Overall this plan needs dates" });
    await expect(mine.locator(".lit-comment-author")).toHaveText(maya.name);
    await expect(mine.locator(".lit-comment-time")).toHaveText("Just now");
    // Nothing in the text is highlighted, and the page's text is untouched.
    await expect(ed.locator(".bn-thread-mark")).toHaveCount(0);
    await expect(ed).toContainText("Body text of the plan.");

    // Sam (Can comment) sees it under the title, replies, and adds a page comment of his own.
    await sam.page.goto(`/p/${id}`);
    await editor(sam.page);
    const theirs = sam.page.locator(".lit-page-discussion");
    const thread = theirs.locator(".bn-thread").filter({ hasText: "Overall this plan needs dates" });
    await expect(thread).toBeVisible();
    await thread.click();
    await box(thread).click();
    await sam.page.keyboard.type("Agreed, adding them");
    await sam.page.keyboard.press("Enter");
    await expect(thread.locator(".bn-thread-comment")).toHaveCount(2);
    await box(theirs.locator(".lit-page-discussion-new")).click();
    await sam.page.keyboard.type("Who owns this page?");
    await send(theirs.locator(".lit-page-discussion-new")).click();
    await expect(theirs.locator(".bn-thread")).toHaveCount(2);

    // Maya sees both live, and is notified of the reply and the new comment.
    await expect(mine.locator(".bn-thread-comment")).toHaveCount(2);
    await expect(discussion.locator(".bn-thread").filter({ hasText: "Who owns this page?" })).toBeVisible();
    await expect.poll(async () => (await inbox(maya)).map((i) => i.type).sort(), { timeout: 15_000 }).toEqual(["comment", "reply"]);

    // The panel lists page comments too (first, with no quoted text); resolving one takes it from under the title.
    await openPanel(page);
    const panel = page.locator(".lit-threads");
    await expect(panel.locator(".bn-thread")).toHaveCount(2);
    await expect(panel.locator(".lit-thread-quote")).toHaveCount(0);
    await action(panel.locator(".bn-thread").first(), "Resolve");
    await expect(discussion.locator(".bn-thread")).toHaveCount(1);
    await expect(theirs.locator(".bn-thread")).toHaveCount(1);

    // The server keeps only the page-level flag of a thread's metadata.
    const made = await sam.page.request.post(`/api/pages/${id}/threads`, {
      data: { initialComment: { body: [{ type: "paragraph", content: [{ type: "text", text: "Via the API", styles: {} }] }] }, metadata: { pageLevel: true, evil: "x" } },
    });
    expect(made.ok(), await made.text()).toBeTruthy();
    expect((await made.json()).metadata).toEqual({ pageLevel: true });
    await expect(discussion.locator(".bn-thread").filter({ hasText: "Via the API" })).toBeVisible();
    const plain = await sam.page.request.post(`/api/pages/${id}/threads`, {
      data: { initialComment: { body: [{ type: "paragraph", content: [{ type: "text", text: "No flag", styles: {} }] }] }, metadata: { other: true } },
    });
    expect((await plain.json()).metadata ?? null).toBeNull();
    await closeAll(maya, sam);
  });
});
