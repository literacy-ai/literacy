// Comment threads on text: the new-comment box, margin cards on wide pages and the floating
// thread on narrow ones, and everything done inside a thread (replies, reactions, edit, delete,
// resolve). Nothing done in a thread may scroll the page.
// SCROLL_DEBUG=1 logs what scrolled the page.
import type { Browser, Locator, Page } from "@playwright/test";
import { test, expect, signIn, editor, pageErrors, apiPage } from "./fixtures";

test.describe.configure({ mode: "parallel" });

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

/** A comment (and replies) on a quote, through the API. */
async function apiThread(who: Person, pageId: string, quote: string, ...texts: string[]) {
  const r = await who.page.request.post(`/api/agent/pages/${pageId}/comments`, { data: { quote, text: texts[0] } });
  expect(r.ok(), await r.text()).toBeTruthy();
  const { threadId } = await r.json();
  for (const text of texts.slice(1)) {
    const rr = await who.page.request.post(`/api/agent/pages/${pageId}/comments/${threadId}/replies`, { data: { text } });
    expect(rr.ok(), await rr.text()).toBeTruthy();
  }
  return threadId as string;
}


const commentButton = (page: Page) =>
  page.locator(".bn-formatting-toolbar [data-test='addcomment'], .bn-formatting-toolbar button[aria-label*='omment']").first();
const box = (scope: Page | Locator) => scope.locator(".bn-comment-editor .bn-editor[contenteditable='true']").last();
const send = (scope: Page | Locator) => scope.getByRole("button", { name: "Send" });
const cards = (page: Page) => page.locator(".lit-margin-card");
const floating = (page: Page) => page.locator(".bn-thread.lit-thread-floating:not(.lit-thread-new)");
/** The thread opened from its text: floating over it, or (on wide pages) its selected card in the margin. */
const openThreadLoc = (page: Page) => page.locator(".bn-thread.lit-thread-floating:not(.lit-thread-new), .lit-thread-margin.selected");
const mark = (ed: Locator, word: string) => ed.locator(".bn-thread-mark:not([data-orphan])").filter({ hasText: word });
const comments = (thread: Locator) => thread.locator(".bn-thread-comment");
const picker = (page: Page) => page.locator(".bn-emoji-picker-popover");
const menuItem = (page: Page, name: string) => page.getByRole("menuitem", { name });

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

/** Hover a comment and press one of its actions (by its label). */
async function act(comment: Locator, label: string) {
  // The actions take presses only while the comment is hovered: if it moves away from the pointer, hover it again.
  await expect(async () => {
    await comment.hover();
    await comment.locator(`.lit-comment-actions [aria-label="${label}"]`).first().click({ timeout: 2000 });
  }).toPass({ timeout: 10_000 });
}

/** Pick the first emoji the open picker offers; returns it. */
async function pickEmoji(page: Page) {
  // Frimousse keeps a hidden row for measuring: the first visible one.
  const first = picker(page).locator("[frimousse-emoji]").filter({ visible: true }).first();
  await expect(first).toBeVisible();
  const emoji = (await first.textContent())!.trim();
  await first.click();
  await expect(picker(page)).toHaveCount(0);
  return emoji;
}

// ---- scrolling

const scrollTop = (page: Page) => page.locator(".lit-scroller").first().evaluate((s) => s.scrollTop);

/**
 * Record every scroll position the page's scroller takes from now on, and every scrollIntoView the app
 * asks for: a smooth one is sometimes cut short by a focus that follows, so the page may or may not move.
 */
async function watchScroll(page: Page) {
  await page.evaluate(() => {
    const w = window as any;
    w.__scrolls = [];
    w.__scrollCalls = [];
    if (w.__scrollWatch) return;
    const siv = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function (o?: any) {
      if (this.closest(".lit-scroller")) w.__scrollCalls.push(`${this.tagName.toLowerCase()}.${String(this.className).split(" ")[0]} ${JSON.stringify(o)}`);
      return siv.call(this, o);
    };
    w.__scrollWatch = true;
    document.addEventListener("scroll", (e) => {
      const t = e.target as Element;
      if (t instanceof Element && t.classList.contains("lit-scroller")) w.__scrolls.push(t.scrollTop);
    }, { capture: true, passive: true });
  });
}

/** Wait until the scroller stops moving. */
async function settle(page: Page) {
  let last = -1;
  await expect.poll(async () => {
    const now = await scrollTop(page);
    const same = now === last;
    last = now;
    return same;
  }, { intervals: [100], timeout: 5000 }).toBe(true);
}

/** Do something and check the page did not scroll (not even for a moment). Returns the worst move in px. */
async function noJump(page: Page, what: string, fn: () => Promise<unknown>) {
  await settle(page);
  const before = await scrollTop(page);
  await watchScroll(page);
  if (process.env.SCROLL_DEBUG) console.log(`==== setup of ${what}, now at ${before}\n${await page.evaluate(() => ((window as any).__log ?? []).splice(0).filter((l: string) => /SCROLL|scrollIntoView|preventScroll=(undefined|false)/.test(l)).join("\n"))}`);
  await fn();
  await page.waitForTimeout(400);
  const seen: number[] = await page.evaluate(() => (window as any).__scrolls);
  const after = await scrollTop(page);
  const worst = Math.max(Math.abs(after - before), ...seen.map((v) => Math.abs(v - before)));
  if (process.env.SCROLL_DEBUG && worst > 4) console.log(`---- ${what}\n${await page.evaluate(() => ((window as any).__log ?? []).join("\n"))}`);
  if (process.env.SCROLL_DEBUG) await page.evaluate(() => ((window as any).__log = []));
  expect.soft(worst, `${what}: the page scrolled (from ${before} to ${after}, passing ${JSON.stringify(seen.slice(0, 8))})`).toBeLessThanOrEqual(4);
  const calls: string[] = await page.evaluate(() => (window as any).__scrollCalls);
  expect.soft(calls, `${what}: the app asked to scroll the page`).toEqual([]);
  return worst;
}

/** With SCROLL_DEBUG set: log what moves the page (focus, scrollIntoView, scrollTo, scroll events) to find a jump's cause. */
function instrumentScroll() {
  const w = window as any;
  w.__log = [];
  const log = (s: string) => w.__log.push(`${Math.round(performance.now())} ${s} @ ${(new Error().stack ?? "").split("\n").slice(2, 6).map((l) => l.trim()).join(" | ")}`);
  const focus = HTMLElement.prototype.focus;
  HTMLElement.prototype.focus = function (o?: FocusOptions) {
    log(`focus ${this.tagName}.${String(this.className).slice(0, 60)} preventScroll=${o?.preventScroll}`);
    return focus.call(this, o);
  };
  const siv = Element.prototype.scrollIntoView;
  Element.prototype.scrollIntoView = function (o?: any) {
    log(`scrollIntoView ${this.tagName}.${String(this.className).slice(0, 60)} ${JSON.stringify(o)}`);
    return siv.call(this, o);
  };
  document.addEventListener("scroll", (e) => {
    const t = e.target as Element;
    if (t instanceof Element && t.classList.contains("lit-scroller")) w.__log.push(`${Math.round(performance.now())} SCROLL ${t.scrollTop}`);
  }, true);
}

/**
 * A long page (70 lines before the commented one), scrolled far down so the commented words are
 * in view 250px below the top: not centered, so anything that centers them shows as a scroll.
 */
async function longPage(owner: Person, quotes: Record<string, string[]>) {
  const lines = Array.from({ length: 70 }, (_, i) => `Filler line ${i + 1} of the long page.`);
  lines.push("Near the bottom sits the target word for comments.", "Then a second anchor word line.");
  for (let i = 1; i <= 12; i++) lines.push(`Tail line ${i}.`);
  if (process.env.SCROLL_DEBUG) await owner.page.addInitScript(instrumentScroll);
  const { id, ed } = await pageWith(owner, lines.join("\n\n"));
  if (process.env.SCROLL_DEBUG) await owner.page.evaluate(() => ((window as any).__log = []));
  for (const [quote, texts] of Object.entries(quotes)) await apiThread(owner, id, quote, ...texts);
  for (const quote of Object.keys(quotes)) await expect(mark(ed, quote)).toBeVisible();
  await owner.page.locator(".lit-scroller").first().evaluate((s, quote) => {
    const m = [...s.querySelectorAll(".bn-thread-mark")].find((el) => el.textContent === quote)!;
    s.scrollTop += m.getBoundingClientRect().top - s.getBoundingClientRect().top - 250;
  }, Object.keys(quotes)[0]);
  await settle(owner.page);
  expect(await scrollTop(owner.page)).toBeGreaterThan(1000);
  return { id, ed };
}

test.describe("comment threads", () => {
  test("a new comment: Comment in the toolbar, a box in the margin, Shift+Enter for a new line, Enter or Send to send", async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const { ed } = await pageWith(maya, "We ship the beta in March.\n\nA\n\nB\n\nThe launch party is in April.");
    const { page } = maya;
    const composer = page.locator(".lit-thread-new");

    await selectWord(page, ed, "beta");
    await commentButton(page).click();
    await expect(box(composer)).toBeFocused();
    await expect(composer).toHaveClass(/lit-margin-composer/);
    // Beside the text, level with it, in the margin.
    const edBox = (await ed.first().boundingBox())!;
    const c = (await composer.boundingBox())!;
    const word = (await ed.getByText("We ship the beta").boundingBox())!;
    expect(c.x).toBeGreaterThan(edBox.x + edBox.width);
    expect(Math.abs(c.y - word.y)).toBeLessThan(20);
    // Send is off while the box is empty; Enter on an empty box sends nothing.
    await expect(send(composer)).toBeDisabled();
    await page.keyboard.press("Enter");
    await expect(composer).toBeVisible();
    await expect(ed.locator(".bn-thread-mark")).toHaveCount(0);

    await page.keyboard.type("Line one");
    await page.keyboard.press("Shift+Enter");
    await page.keyboard.type("Line two");
    await expect(composer).toBeVisible();
    await expect(send(composer)).toBeEnabled();
    await page.keyboard.press("Enter");
    await expect(composer).toHaveCount(0);
    await expect(mark(ed, "beta")).toBeVisible();
    const card = cards(page).first();
    await expect(card).toBeVisible();
    // Shift+Enter is a line break in the same paragraph.
    await expect.poll(() => card.locator(".lit-comment-body").innerText()).toBe("Line one\nLine two");
    await expect(card.locator(".lit-comment-author")).toHaveText(maya.name);

    // Send with the button.
    await selectWord(page, ed, "launch");
    await commentButton(page).click();
    await expect(box(composer)).toBeFocused();
    await page.keyboard.type("Which day?");
    await send(composer).click();
    await expect(composer).toHaveCount(0);
    await expect(mark(ed, "launch")).toBeVisible();
    await expect(cards(page)).toHaveCount(2);
    await expect(cards(page).nth(1)).toContainText("Which day?");
    // Both stored once on the server.
    const stored = await (await page.request.get(`/api/agent/pages/${(page.url().match(/\/p\/([a-z0-9]+)/) ?? [])[1]}/comments`)).json();
    expect(stored.threads.map((t: any) => t.comments.length)).toEqual([1, 1]);
    await closeAll(maya);
  });

  test("margin cards: select by card or text, Esc, replies with Enter and Shift+Enter, Show N replies", async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const { ed, id } = await pageWith(maya, "Alpha point here.\n\nA\n\nB\n\nC\n\nD\n\nBravo point here.");
    const { page } = maya;
    await apiThread(maya, id, "Alpha", "First of alpha", "Second of alpha", "Third of alpha", "Fourth of alpha");
    await apiThread(maya, id, "Bravo", "Only bravo");
    await expect(cards(page)).toHaveCount(2);
    const alpha = cards(page).filter({ hasText: "First of alpha" });
    const bravo = cards(page).filter({ hasText: "Only bravo" });

    // At rest: first and last comment, and "Show 2 replies".
    await expect(comments(alpha)).toHaveCount(2);
    await expect(comments(alpha).nth(1)).toContainText("Fourth of alpha");
    await expect(alpha.locator(".lit-thread-more")).toHaveText("Show 2 replies");
    await alpha.locator(".lit-thread-more").click();
    await expect(comments(alpha)).toHaveCount(4);
    await expect(alpha.locator(".lit-thread-more")).toHaveCount(0);

    // A click on the text selects its card with every comment and its reply box.
    await mark(ed, "Bravo").click();
    await expect(bravo.locator(".bn-thread.selected")).toBeVisible();
    await expect(bravo.locator(".bn-thread-composer")).toBeVisible();
    await expect(ed.locator(".bn-thread-mark-selected")).toHaveText("Bravo");
    // Esc deselects it; focus back in the text.
    await page.keyboard.press("Escape");
    await expect(page.locator(".lit-margin-card .bn-thread.selected")).toHaveCount(0);
    await expect(page.locator(".lit-margin-threads .bn-thread-composer")).toHaveCount(0);

    // A click on a card: selected, cursor in its reply box.
    await alpha.locator(".lit-comment-author").first().click();
    await expect(alpha.locator(".bn-thread.selected")).toBeVisible();
    await expect(box(alpha)).toBeFocused();
    await expect(comments(alpha)).toHaveCount(4);
    // Shift+Enter is a new line, Enter sends.
    await page.keyboard.type("Reply line one");
    await page.keyboard.press("Shift+Enter");
    await page.keyboard.type("Reply line two");
    await expect(comments(alpha)).toHaveCount(4);
    await page.keyboard.press("Enter");
    await expect(comments(alpha)).toHaveCount(5);
    await expect.poll(() => comments(alpha).nth(4).locator(".lit-comment-body").innerText()).toBe("Reply line one\nReply line two");
    // The box empties and keeps the focus for another reply.
    await expect(box(alpha)).toHaveText("");
    await expect(box(alpha)).toBeFocused();
    await page.keyboard.type("Quick follow-up");
    await page.keyboard.press("Enter");
    await expect(comments(alpha)).toHaveCount(6);

    // Esc with an empty reply box deselects.
    await page.keyboard.press("Escape");
    await expect(alpha.locator(".bn-thread.selected")).toHaveCount(0);
    // Collapsed again at rest.
    await expect(alpha.locator(".lit-thread-more")).toHaveText("Show 4 replies");
    await expect(comments(alpha).nth(1)).toContainText("Quick follow-up");
    await closeAll(maya);
  });

  test("margin cards push each other down and never overlap; the selected one stays level with its text", async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const { ed, id } = await pageWith(maya, "One two three.\n\nFour five six.\n\nSeven eight nine.\n\nTen eleven twelve.");
    const { page } = maya;
    const long = "A long comment that wraps over several lines in the margin so the cards need to make room for each other here.";
    for (const w of ["two", "five", "eight", "eleven"]) await apiThread(maya, id, w, `${w}: ${long}`);
    await expect(cards(page)).toHaveCount(4);

    const boxes = async () => {
      const out: { y: number; h: number; x: number; w: number }[] = [];
      for (let i = 0; i < 4; i++) {
        const b = (await cards(page).nth(i).boundingBox())!;
        out.push({ y: b.y, h: b.height, x: b.x, w: b.width });
      }
      return out.sort((a, b) => a.y - b.y);
    };
    // Cards settle after they are measured: give them a moment, then none may cover another.
    const overlaps = async () => {
      const b = await boxes();
      const out: string[] = [];
      for (let i = 1; i < b.length; i++) if (b[i].y < b[i - 1].y + b[i - 1].h - 0.5) out.push(`card ${i} at ${b[i].y} covers card ${i - 1} (${b[i - 1].y}..${b[i - 1].y + b[i - 1].h})`);
      return out;
    };
    const noOverlap = () => expect.poll(overlaps, { timeout: 3000 }).toEqual([]);
    await expect.poll(async () => (await boxes()).every((b) => b.h > 40)).toBe(true);
    await noOverlap();
    // The first one is level with its text.
    const first = cards(page).filter({ hasText: "two:" });
    expect(Math.abs((await first.boundingBox())!.y - (await mark(ed, "two").boundingBox())!.y)).toBeLessThan(12);

    // Selecting the second: it moves level with its text and the one above makes way (there is room above it).
    const second0 = cards(page).filter({ hasText: "five:" });
    await mark(ed, "five").click();
    await expect(second0.locator(".bn-thread.selected")).toBeVisible();
    await expect.poll(async () => Math.abs((await second0.boundingBox())!.y - (await mark(ed, "five").boundingBox())!.y)).toBeLessThan(12);
    await noOverlap();
    // The third: no room above it for the others, yet it still sits level with its text. The cards that
    // would go past the top of the page are hidden meanwhile, still apart.
    const third = cards(page).filter({ hasText: "eight:" });
    await mark(ed, "eight").click();
    await expect(third.locator(".bn-thread.selected")).toBeVisible();
    await expect.poll(async () => Math.abs((await third.boundingBox())!.y - (await mark(ed, "eight").boundingBox())!.y)).toBeLessThan(12);
    await noOverlap();
    const pushed = cards(page).filter({ hasText: "two:" });
    await expect(pushed).toHaveClass(/lit-pushed-out/);
    await expect(pushed).toHaveCSS("opacity", "0");
    // Deselected: back in line, shown again, still apart.
    await page.keyboard.press("Escape");
    await expect(page.locator(".lit-margin-card .bn-thread.selected")).toHaveCount(0);
    await expect(pushed).not.toHaveClass(/lit-pushed-out/);
    const top = (await page.locator(".lit-topbar").boundingBox())!;
    await expect.poll(async () => (await pushed.boundingBox())!.y).toBeGreaterThanOrEqual(top.y + top.height);
    await page.waitForTimeout(300);
    await noOverlap();

    // A long reply grows the card; those below move down.
    await mark(ed, "five").click();
    const second = cards(page).filter({ hasText: "five:" });
    await expect(box(second)).toBeVisible();
    await box(second).click();
    await page.keyboard.type(long + " " + long);
    await page.keyboard.press("Enter");
    await expect(comments(second)).toHaveCount(2);
    await page.waitForTimeout(300);
    await noOverlap();
    await closeAll(maya);
  });

  test("a card for text at the bottom of a long page is shown whole, and the page can scroll to it", async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const lines = Array.from({ length: 70 }, (_, i) => `Filler line ${i + 1} of the long page.`);
    lines.push("The very last words here.");
    const { ed, id } = await pageWith(maya, lines.join("\n\n"));
    const { page } = maya;
    const long = "A long comment at the very bottom of the page that takes several lines of the margin to show.";
    await apiThread(maya, id, "last", long, "A reply to it", "Another reply that is also quite long and wraps in the margin card.");
    await expect(cards(page)).toHaveCount(1);
    // Scroll to the very end.
    await page.locator(".lit-scroller").first().evaluate((s) => s.scrollTo(0, s.scrollHeight));
    await settle(page);
    const card = cards(page).first();
    await expect(card).toBeInViewport({ ratio: 1 });
    await mark(ed, "last").click();
    await expect(box(card)).toBeVisible();
    await page.locator(".lit-scroller").first().evaluate((s) => s.scrollTo(0, s.scrollHeight));
    await settle(page);
    // Selected, with all comments and the reply box: all of it can be seen.
    await expect(card).toBeInViewport({ ratio: 1 });
    await expect(box(card)).toBeInViewport();
    await closeAll(maya);
  });

  test("reactions: the picker opens by the button, a pick adds a chip with a count, a second click on it removes it", async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const { ed, id } = await pageWith(maya, "We ship the beta in March.");
    const { page } = maya;
    await apiThread(maya, id, "beta", "Is this the date?", "I think so");
    const card = cards(page).first();
    await mark(ed, "beta").click();
    await expect(card.locator(".bn-thread.selected")).toBeVisible();

    const first = comments(card).nth(0);
    await first.hover();
    const button = first.locator('.lit-comment-actions [aria-label="Add reaction"]');
    await button.click();
    await expect(picker(page)).toBeVisible();
    // Next to the button, not somewhere else on the page.
    const b = (await button.boundingBox())!;
    const p = (await picker(page).boundingBox())!;
    const gap = Math.max(p.y - (b.y + b.height), b.y - (p.y + p.height), p.x - (b.x + b.width), b.x - (p.x + p.width), 0);
    expect(gap, `picker ${JSON.stringify(p)} vs button ${JSON.stringify(b)}`).toBeLessThan(30);
    await expect(picker(page)).toBeInViewport({ ratio: 1 });
    // The search box has the focus: typing filters.
    await expect(picker(page).locator("[frimousse-search]")).toBeFocused();
    // The actions stay shown while the picker is open.
    await expect(first.locator(".lit-comment-actions")).toHaveAttribute("data-show", "true");

    const emoji = await pickEmoji(page);
    const chip = first.locator(".bn-comment-reaction");
    await expect(chip).toHaveCount(1);
    await expect(chip).toContainText(emoji);
    await expect(chip).toContainText("1");
    // Only on that comment.
    await expect(comments(card).nth(1).locator(".bn-comment-reaction")).toHaveCount(0);
    // Hovering the chip says who reacted.
    await chip.hover();
    await expect(page.getByText("Reacted by")).toBeVisible();
    await expect(page.locator(".mantine-Tooltip-tooltip, [role='tooltip']").filter({ hasText: "Reacted by" })).toContainText(maya.name);

    // The "+" next to the chips adds another.
    await first.locator(".bn-comment-add-reaction").click();
    await expect(picker(page)).toBeVisible();
    await picker(page).locator("[frimousse-search]").fill("rocket");
    await picker(page).getByRole("gridcell", { name: "Rocket", exact: true }).filter({ visible: true }).click();
    await expect(first.locator(".bn-comment-reaction")).toHaveCount(2);

    // A second click on one's own chip removes it.
    await chip.first().click();
    await expect(first.locator(".bn-comment-reaction")).toHaveCount(1);
    await expect(first.locator(".bn-comment-reaction")).not.toContainText(emoji);
    await first.locator(".bn-comment-reaction").click();
    await expect(first.locator(".bn-comment-reaction")).toHaveCount(0);

    // Esc closes the picker without picking.
    await act(comments(card).nth(1), "Add reaction");
    await expect(picker(page)).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(picker(page)).toHaveCount(0);
    await expect(comments(card).nth(1).locator(".bn-comment-reaction")).toHaveCount(0);
    // Stored on the server: nothing left.
    await page.reload();
    await editor(page);
    await expect(cards(page)).toHaveCount(1);
    await expect(page.locator(".bn-comment-reaction")).toHaveCount(0);
    await closeAll(maya);
  });

  test("edit (Enter or Save saves, Cancel drops), delete a reply, delete a lone comment removes its thread, resolve and reopen", async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const { ed, id } = await pageWith(maya, "We ship the beta in March.\n\nA\n\nThe launch party is in April.");
    const { page } = maya;
    await apiThread(maya, id, "beta", "Is this the date?", "A reply to delete", "A reply to keep");
    await apiThread(maya, id, "launch", "Where is it?");
    await expect(cards(page)).toHaveCount(2);
    // By place, not text: its text changes while it is edited.
    const card = cards(page).first();
    await mark(ed, "beta").click();
    await expect(comments(card)).toHaveCount(3);
    await expect(comments(card).nth(0)).toContainText("Is this the date?");

    // Edit, then Cancel: unchanged.
    await act(comments(card).nth(0), "More actions");
    await menuItem(page, "Edit comment").click();
    const editing = comments(card).nth(0).locator(".bn-editor[contenteditable='true']");
    await expect(editing).toBeFocused();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.type("Throwaway");
    await comments(card).nth(0).getByRole("button", { name: "Cancel" }).click();
    await expect(page.locator(".lit-margin-card .bn-thread-comment .bn-editor[contenteditable='true']")).toHaveCount(0);
    await expect(comments(card).nth(0)).toContainText("Is this the date?");
    await expect(comments(card).nth(0)).not.toContainText("Throwaway");

    // Edit and save with Enter.
    await act(comments(card).nth(0), "More actions");
    await menuItem(page, "Edit comment").click();
    await expect(editing).toBeFocused();
    await page.keyboard.press(process.platform === "darwin" ? "Meta+ArrowRight" : "End");
    await page.keyboard.type(" Really?");
    await page.keyboard.press("Enter");
    await expect(comments(card).nth(0).locator(".bn-editor[contenteditable='true']")).toHaveCount(0);
    await expect(comments(card).nth(0)).toContainText("Is this the date? Really?");
    await expect(comments(card).nth(0).locator(".lit-comment-edited")).toHaveText("(edited)");
    // And with the Save button.
    await act(comments(card).nth(2), "More actions");
    await menuItem(page, "Edit comment").click();
    await page.keyboard.type(" (kept)");
    await comments(card).nth(2).getByRole("button", { name: "Save" }).click();
    await expect(comments(card).nth(2)).toContainText("(kept)");

    // Delete a reply: only it goes.
    await act(comments(card).nth(1), "More actions");
    await menuItem(page, "Delete comment").click();
    await expect(comments(card)).toHaveCount(2);
    await expect(card).not.toContainText("A reply to delete");
    await expect(mark(ed, "beta")).toBeVisible();

    // Resolve from the first comment: the card and the highlight go.
    await act(comments(card).nth(0), "Resolve");
    await expect(cards(page)).toHaveCount(1);
    await expect(mark(ed, "beta")).toHaveCount(0);
    // Reopen from the panel: back in the margin.
    await page.locator(".lit-topbar [title='View all comments']").click();
    const panel = page.locator(".lit-threads");
    await panel.locator(".lit-threads-filter").click();
    await page.locator(".lit-threads-filter-menu .lit-menu-item", { hasText: "Resolved comments" }).click();
    await act(comments(panel.locator(".bn-thread").first()).first(), "Reopen");
    await panel.getByRole("button", { name: "Close comments" }).click();
    await expect(cards(page)).toHaveCount(2);
    await expect(mark(ed, "beta")).toBeVisible();

    // Delete the first comment of the other thread: the whole thread goes.
    const other = cards(page).filter({ hasText: "Where is it?" });
    await mark(ed, "launch").click();
    await act(comments(other).nth(0), "More actions");
    await menuItem(page, "Delete comment").click();
    await expect(cards(page)).toHaveCount(1);
    await expect(mark(ed, "launch")).toHaveCount(0);
    await page.reload();
    await editor(page);
    await expect(cards(page)).toHaveCount(1);
    await expect(page.locator(".lit-thread-margin .bn-thread-comment")).toHaveCount(2);
    await closeAll(maya);
  });

  for (const width of [1440, 900]) {
    test(`picking a reaction keeps the thread open, with its reply box (${width}px)`, async ({ browser }) => {
      // Once a bug: in a margin card the picker's click counts as a press outside, so the card is unselected (narrow works).
      const maya = await person(browser, "Maya");
      const { page } = maya;
      await page.setViewportSize({ width, height: 900 });
      const { ed, id } = await pageWith(maya, "We ship the beta in March.\n\nOther text.");
      await apiThread(maya, id, "beta", "Is this the date?", "A reply");
      await mark(ed, "beta").click();
      const thread = openThreadLoc(page);
      await expect(box(thread)).toBeVisible();
      await act(comments(thread).nth(1), "Add reaction");
      await pickEmoji(page);
      await expect(page.locator(".bn-comment-reaction")).toHaveCount(1);
      await page.waitForTimeout(300);
      await expect(thread).toHaveCount(1);
      await expect(box(thread)).toBeVisible();
      await closeAll(maya);
    });

    test(`Esc in the More actions menu closes only the menu (${width}px)`, async ({ browser }) => {
      const maya = await person(browser, "Maya");
      const { page } = maya;
      await page.setViewportSize({ width, height: 900 });
      const { ed, id } = await pageWith(maya, "We ship the beta in March.\n\nOther text.");
      await apiThread(maya, id, "beta", "Is this the date?", "A reply");
      await mark(ed, "beta").click();
      const thread = openThreadLoc(page);
      await expect(box(thread)).toBeVisible();
      await act(comments(thread).nth(1), "More actions");
      await expect(menuItem(page, "Edit comment")).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(menuItem(page, "Edit comment")).toHaveCount(0);
      await page.waitForTimeout(300);
      await expect(thread).toHaveCount(1);
      // A second Esc closes the thread.
      await page.keyboard.press("Escape");
      await expect(thread).toHaveCount(0);
      await closeAll(maya);
    });

    test(`Edit comment puts the cursor at the end of the text (${width}px)`, async ({ browser }) => {
      const maya = await person(browser, "Maya");
      const { page } = maya;
      await page.setViewportSize({ width, height: 900 });
      const { ed, id } = await pageWith(maya, "We ship the beta in March.\n\nOther text.");
      await apiThread(maya, id, "beta", "Is this the date?", "A reply");
      await mark(ed, "beta").click();
      const thread = openThreadLoc(page);
      await act(comments(thread).nth(1), "More actions");
      await menuItem(page, "Edit comment").click();
      await expect(thread.locator(".bn-thread-comment .bn-editor[contenteditable='true']")).toBeFocused();
      await page.keyboard.type(" too");
      await page.keyboard.press("Enter");
      await expect(comments(thread).nth(1).locator(".lit-comment-body")).toHaveText("A reply too");
      await closeAll(maya);
    });

    test(`Esc while editing a comment asks before dropping the change, and keeps the thread open (${width}px)`, async ({ browser }) => {
      const maya = await person(browser, "Maya");
      const { page } = maya;
      await page.setViewportSize({ width, height: 900 });
      const { ed, id } = await pageWith(maya, "We ship the beta in March.\n\nOther text.");
      await apiThread(maya, id, "beta", "Is this the date?", "A reply");
      await mark(ed, "beta").click();
      const thread = openThreadLoc(page);
      await expect(comments(thread)).toHaveCount(2);
      await act(comments(thread).nth(1), "More actions");
      await menuItem(page, "Edit comment").click();
      const editing = thread.locator(".bn-thread-comment .bn-editor[contenteditable='true']");
      await expect(editing).toBeFocused();
      await page.keyboard.type(" Throwaway");
      await page.keyboard.press("Escape");
      // A changed edit is never dropped without asking, like the new-comment box.
      const question = page.getByRole("alertdialog", { name: /Discard/ });
      await question.getByRole("button", { name: "Discard" }).click();
      // The edit ends, its text is dropped, and the thread stays open for a second Esc.
      await expect(editing).toHaveCount(0);
      await expect(comments(thread).nth(1).locator(".lit-comment-body")).toHaveText("A reply");
      await expect(thread).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(thread).toHaveCount(0);
      await closeAll(maya);
    });
  }

  test("clicking a card pushed far below its text brings the text into view, beside the card", async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const { page } = maya;
    await page.setViewportSize({ width: 1440, height: 900 });
    // Many comments on lines close together: their long cards stack far below their text.
    const lines = Array.from({ length: 12 }, (_, i) => `Question number ${i} here.`);
    const { ed, id } = await pageWith(maya, [...lines, ...Array.from({ length: 40 }, (_, i) => `Filler ${i}.`)].join("\n\n"));
    const long = Array.from({ length: 6 }, (_, i) => `Line ${i} of a long comment that takes room.`).join(" ");
    for (let i = 0; i < 12; i++) await apiThread(maya, id, `number ${i}`, `${long} (${i})`);
    await expect(cards(page)).toHaveCount(12);
    // Scroll to the eleventh card: its text is far above, off screen.
    const card = cards(page).filter({ hasText: "(10)" });
    await card.evaluate((el) => el.scrollIntoView({ block: "center" }));
    await expect(mark(ed, "number 10")).not.toBeInViewport();
    await card.locator(".lit-comment-author").first().click();
    await expect(card.locator(".bn-thread.selected")).toBeVisible();
    // The text is on screen, and so is the card, level with it.
    await expect(mark(ed, "number 10")).toBeInViewport();
    await expect(card).toBeInViewport();
    await expect.poll(async () => Math.abs((await card.boundingBox())!.y - (await mark(ed, "number 10").boundingBox())!.y)).toBeLessThan(40);
    await closeAll(maya);
  });

  // A page like a real design doc: sections of numbered questions, 25 comments clustered on
  // neighbouring lines, 1 to 3 comments each, short and long. Every comment, both ways.
  test("on a page full of comments, clicking a card shows its text, and clicking text shows its card", async ({ browser }) => {
    test.setTimeout(180_000);
    const maya = await person(browser, "Maya");
    const { page } = maya;
    await page.setViewportSize({ width: 1440, height: 900 });
    const md: string[] = ["Design questions, by section."];
    for (let section = 0; section < 8; section++) {
      md.push(`## Section ${section}`, `Some words about section ${section} and where its questions live.`);
      for (let q = 1; q <= 14; q++) md.push(`${q}. Question S${section}Q${q} about how this part of the design should work?`);
    }
    const { ed, id } = await pageWith(maya, md.join("\n\n"));
    // Clusters: runs of neighbouring questions with comments, like a review pass.
    const commented: string[] = [];
    for (const [section, from, count] of [[0, 2, 4], [1, 5, 3], [2, 1, 6], [3, 9, 2], [5, 3, 5], [6, 10, 3], [7, 1, 2]]) {
      for (let q = from; q < from + count; q++) commented.push(`S${section}Q${q}`);
    }
    expect(commented).toHaveLength(25);
    const sentence = (n: number) => Array.from({ length: n }, (_, i) => `Thought ${i} on this question, with some reasons.`).join(" ");
    for (const [i, key] of commented.entries()) {
      const replies = [sentence(1 + (i % 7)), ...(i % 3 ? [sentence(1 + (i % 4))] : []), ...(i % 5 === 0 ? ["Agreed."] : [])];
      await apiThread(maya, id, key, ...replies);
    }
    await expect(cards(page)).toHaveCount(25);
    const scroller = page.locator(".lit-scroller");
    const markOf = (key: string) => ed.locator(".bn-thread-mark:not([data-orphan])").filter({ hasText: new RegExp(`^${key}$`) });
    const deselect = async () => {
      await page.keyboard.press("Escape");
      await expect(page.locator(".lit-margin-card .bn-thread.selected")).toHaveCount(0);
    };
    // Level, and still both on screen once everything has stopped moving.
    const level = async (card: Locator, key: string) => {
      await expect.poll(async () => Math.abs((await card.boundingBox())!.y - (await markOf(key).boundingBox())!.y)).toBeLessThan(40);
      await page.waitForTimeout(400);
      await expect(markOf(key), `${key}: text, settled`).toBeInViewport();
      await expect(card, `${key}: card, settled`).toBeInViewport();
    };

    for (const key of commented) {
      const cardFor = cards(page).nth(commented.indexOf(key));
      // 1. Click the card, wherever it is: its text comes into view, with the card beside it.
      await deselect();
      await cardFor.evaluate((el) => el.scrollIntoView({ block: "center" }));
      await cardFor.locator(".lit-comment-author").first().click();
      await expect(cardFor.locator(".bn-thread.selected")).toBeVisible();
      await expect(markOf(key), `${key}: text after clicking its card`).toBeInViewport();
      await expect(cardFor, `${key}: card after clicking it`).toBeInViewport();
      await level(cardFor, key);
      // 2. Click the text, from the top of the page: its card comes beside it.
      await deselect();
      await scroller.evaluate((el) => (el.scrollTop = 0));
      await markOf(key).evaluate((el) => el.scrollIntoView({ block: "center" }));
      await markOf(key).click();
      await expect(cardFor.locator(".bn-thread.selected")).toBeVisible();
      await expect(cardFor, `${key}: card after clicking its text`).toBeInViewport();
      await expect(markOf(key), `${key}: text after clicking it`).toBeInViewport();
      await level(cardFor, key);
    }
    await closeAll(maya);
  });

  test("narrow window: count bubbles and a floating thread at the text", async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const { page } = maya;
    await page.setViewportSize({ width: 900, height: 900 });
    const { ed, id } = await pageWith(maya, "Alpha point here.\n\nA\n\nB\n\nBravo point and charlie too.");
    await apiThread(maya, id, "Alpha", "First of alpha", "Second of alpha", "Third of alpha");
    await apiThread(maya, id, "Bravo", "About bravo");
    await apiThread(maya, id, "charlie", "About charlie");
    await expect(cards(page)).toHaveCount(0);
    const bubbles = page.locator(".lit-comment-marker");
    // One per block, with the number of comments in it.
    await expect(bubbles).toHaveCount(2);
    await expect(bubbles).toHaveText(["3", "2"]);
    // Beside their text, right of it.
    const edBox = (await ed.first().boundingBox())!;
    for (const [i, word] of [[0, "Alpha"], [1, "Bravo"]] as const) {
      const b = (await bubbles.nth(i).boundingBox())!;
      const m = (await mark(ed, word).boundingBox())!;
      expect(b.x).toBeGreaterThan(edBox.x + edBox.width - 60);
      expect(Math.abs(b.y - m.y)).toBeLessThan(16);
    }

    // A bubble opens its thread, floating at the text; clicking it again moves to the block's next thread.
    await bubbles.nth(1).click();
    await expect(floating(page)).toContainText("About bravo");
    await expect(bubbles.nth(1)).toHaveClass(/lit-active/);
    await bubbles.nth(1).click();
    await expect(floating(page)).toContainText("About charlie");
    await page.keyboard.press("Escape");
    await expect(floating(page)).toHaveCount(0);

    // Text opens it too, with every comment (no collapsing in the floating thread).
    await mark(ed, "Alpha").click();
    const thread = floating(page);
    await expect(comments(thread)).toHaveCount(3);
    const m = (await mark(ed, "Alpha").boundingBox())!;
    const t = (await thread.boundingBox())!;
    expect(t.y).toBeGreaterThan(m.y);
    expect(t.y - (m.y + m.height)).toBeLessThan(40);

    // Reply: Enter sends, Shift+Enter is a new line; the bubble counts it.
    await box(thread).click();
    await page.keyboard.type("Reply one");
    await page.keyboard.press("Shift+Enter");
    await page.keyboard.type("second line");
    await page.keyboard.press("Enter");
    await expect(comments(thread)).toHaveCount(4);
    await expect(bubbles.nth(0)).toHaveText("4");

    // Reaction.
    await act(comments(thread).nth(0), "Add reaction");
    await expect(picker(page)).toBeInViewport({ ratio: 1 });
    await pickEmoji(page);
    await expect(comments(thread).nth(0).locator(".bn-comment-reaction")).toContainText("1");
    // The thread stays open after the reaction.
    await expect(thread).toBeVisible();

    // Edit and delete a reply.
    await act(comments(thread).nth(1), "More actions");
    await menuItem(page, "Edit comment").click();
    await page.keyboard.press(process.platform === "darwin" ? "Meta+ArrowRight" : "End");
    await page.keyboard.type(" plus");
    await page.keyboard.press("Enter");
    await expect(comments(thread).nth(1)).toContainText("Second of alpha plus");
    await act(comments(thread).nth(2), "More actions");
    await menuItem(page, "Delete comment").click();
    await expect(comments(thread)).toHaveCount(3);
    await expect(bubbles.nth(0)).toHaveText("3");

    // Resolve: the thread and its bubble go.
    await act(comments(thread).nth(0), "Resolve");
    await expect(floating(page)).toHaveCount(0);
    await expect(bubbles).toHaveCount(1);
    await closeAll(maya);
  });

  // ---- Nothing done in a thread scrolls the page: one test per action, on a long page scrolled far down,
  // with the commented words in view but not centered. `thread` is the card (wide) or the floating thread (narrow).
  type Ctx = { page: Page; ed: Locator; thread: Locator; other: Locator; select: () => Promise<unknown> };
  type Layout = "margin card" | "floating thread";
  /** `bug`: the layouts where the page scrolls today (a known bug, see the BUG comment on the case). */
  type Case = { name: string; setup?: (c: Ctx) => Promise<unknown>; act: (c: Ctx) => Promise<unknown>; check: (c: Ctx) => Promise<unknown> };
  const openPicker = async (c: Ctx, i: number) => {
    await act(comments(c.thread).nth(i), "Add reaction");
    await expect(picker(c.page)).toBeVisible();
  };
  const openMenu = async (c: Ctx, i: number) => {
    await act(comments(c.thread).nth(i), "More actions");
    await expect(menuItem(c.page, "Edit comment")).toBeVisible();
  };
  const editing = (c: Ctx) => c.thread.locator(".bn-thread-comment .bn-editor[contenteditable='true']");
  const shared: Case[] = [
    { name: "Add reaction on the first comment", setup: (c) => c.select(), act: (c) => openPicker(c, 0), check: (c) => expect(picker(c.page)).toBeInViewport() },
    { name: "Add reaction on a reply", setup: (c) => c.select(), act: (c) => openPicker(c, 1), check: (c) => expect(picker(c.page)).toBeInViewport() },
    {
      name: "pick an emoji", setup: async (c) => { await c.select(); await openPicker(c, 0); },
      act: (c) => pickEmoji(c.page), check: (c) => expect(comments(c.thread).nth(0).locator(".bn-comment-reaction")).toHaveCount(1),
    },
    {
      name: "pick an emoji for a reply", setup: async (c) => { await c.select(); await openPicker(c, 1); },
      act: (c) => pickEmoji(c.page), check: (c) => expect(comments(c.thread).nth(1).locator(".bn-comment-reaction")).toHaveCount(1),
    },
    {
      name: "Esc in the emoji picker", setup: async (c) => { await c.select(); await openPicker(c, 1); },
      act: (c) => c.page.keyboard.press("Escape"), check: (c) => expect(picker(c.page)).toHaveCount(0),
    },
    {
      name: "remove a reaction with its chip",
      setup: async (c) => { await c.select(); await openPicker(c, 0); await pickEmoji(c.page); await c.select(); },
      act: (c) => comments(c.thread).nth(0).locator(".bn-comment-reaction").click(),
      check: (c) => expect(comments(c.thread).nth(0).locator(".bn-comment-reaction")).toHaveCount(0),
    },
    { name: "More actions", setup: (c) => c.select(), act: (c) => openMenu(c, 1), check: (c) => expect(menuItem(c.page, "Delete comment")).toBeInViewport() },
    {
      // Once a bug: in a card, the click on the menu (outside the card) unselects it, and the focus moving into the edit selects it again, which centers its text.
      name: "Edit comment", setup: async (c) => { await c.select(); await openMenu(c, 1); },
      act: (c) => menuItem(c.page, "Edit comment").click(), check: (c) => expect(editing(c)).toBeFocused(),
    },
    {
      name: "save an edit with Enter",
      setup: async (c) => { await c.select(); await openMenu(c, 1); await menuItem(c.page, "Edit comment").click(); await expect(editing(c)).toBeFocused(); await c.page.keyboard.type("Edited "); },
      act: (c) => c.page.keyboard.press("Enter"), check: (c) => expect(comments(c.thread).nth(1)).toContainText("Edited"),
    },
    {
      name: "Cancel an edit",
      setup: async (c) => { await c.select(); await openMenu(c, 1); await menuItem(c.page, "Edit comment").click(); await expect(editing(c)).toBeFocused(); await c.page.keyboard.type("Dropped "); },
      act: (c) => comments(c.thread).nth(1).getByRole("button", { name: "Cancel" }).click(), check: (c) => expect(editing(c)).toHaveCount(0),
    },
    {
      name: "Delete a reply", setup: async (c) => { await c.select(); await openMenu(c, 1); },
      act: (c) => menuItem(c.page, "Delete comment").click(), check: (c) => expect(comments(c.thread)).toHaveCount(1),
    },
    {
      name: "Delete the first comment (the whole thread)", setup: async (c) => { await c.select(); await openMenu(c, 0); },
      act: (c) => menuItem(c.page, "Delete comment").click(), check: (c) => expect(c.page.getByText("First note")).toHaveCount(0),
    },
    { name: "Resolve", setup: (c) => c.select(), act: (c) => act(comments(c.thread).nth(0), "Resolve"), check: (c) => expect(mark(c.ed, "target")).toHaveCount(0) },
    { name: "click the reply box", setup: (c) => c.select(), act: (c) => box(c.thread).click(), check: (c) => expect(box(c.thread)).toBeFocused() },
    {
      // Once a bug: sending a reply scrolls the page down by the new comment's height (~64px): the focused reply box moves down and the
      // browser's scroll anchoring follows it (gone with `overflow-anchor: none` on .lit-scroller).
      name: "send a reply with Enter", setup: async (c) => { await c.select(); await box(c.thread).click(); await c.page.keyboard.type("A reply"); },
      act: (c) => c.page.keyboard.press("Enter"), check: (c) => expect(comments(c.thread)).toHaveCount(3),
    },
    {
      name: "Shift+Enter in a reply", setup: async (c) => { await c.select(); await box(c.thread).click(); await c.page.keyboard.type("A reply"); },
      act: (c) => c.page.keyboard.press("Shift+Enter"), check: (c) => expect.poll(() => box(c.thread).innerText()).toContain("\n"),
    },
  ];
  const layouts: { name: Layout; width: number; thread: (p: Page) => Locator; other: (p: Page) => Locator; select: (p: Page, ed: Locator) => Promise<unknown>; cases: Case[] }[] = [
    {
      name: "margin card",
      width: 1440,
      thread: (p) => cards(p).filter({ hasText: "First note" }),
      other: (p) => cards(p).filter({ hasText: "Other note" }),
      // From the text (a click on the card races its own scrolling, see "click a card"), then wait for the page to settle.
      select: async (p, ed) => {
        const card = cards(p).filter({ hasText: "First note" });
        if (await card.locator(".bn-thread.selected").count()) return;
        await mark(ed, "target").click();
        await expect(card.locator(".bn-thread.selected")).toBeVisible();
        await p.waitForTimeout(300);
        await settle(p);
      },
      cases: [
        // Once a bug: selecting a card asks to center its text (ThreadItem onFocus, Comments.tsx:633, calls BlockNote's selectThread(id),
        // which scrolls by default). The reply box taking the focus right after races it: the page jumps up to ~500px, or not at all.
        { name: "click a card", act: (c) => c.thread.locator(".lit-comment-author").first().click(), check: (c) => expect(c.thread.locator(".bn-thread.selected")).toBeVisible() },
        // Once a bug: as above; here the page usually jumps (~380px up, then ~480px down to show the reply box before the card moves into place).
        { name: "click another card while one is selected", setup: (c) => c.select(), act: (c) => c.other.locator(".lit-comment-author").first().click(), check: (c) => expect(c.other.locator(".bn-thread.selected")).toBeVisible() },
        // Once a bug: a click on commented text that is in view centers it (threadCycle.ts openThreadOf -> selectThread(id, true)).
        { name: "click highlighted text", act: (c) => mark(c.ed, "target").click(), check: (c) => expect(c.thread.locator(".bn-thread.selected")).toBeVisible() },
        { name: "Esc on a selected card", setup: (c) => c.select(), act: (c) => c.page.keyboard.press("Escape"), check: (c) => expect(c.thread.locator(".bn-thread.selected")).toHaveCount(0) },
        // Once a bug: More actions in a card that is not selected selects it (the menu's focus reaches the card's onFocus through React), which centers its text.
        { name: "More actions in a card that is not selected", act: (c) => openMenu(c, 1), check: (c) => expect(menuItem(c.page, "Edit comment")).toBeVisible() },
        // Once a bug: the same for Add reaction: the picker's search box focus selects the card, which centers its text.
        { name: "Add reaction in a card that is not selected", act: (c) => openPicker(c, 1), check: (c) => expect(picker(c.page)).toBeInViewport() },
        ...shared,
      ],
    },
    {
      name: "floating thread",
      width: 900,
      thread: (p) => floating(p),
      other: (p) => floating(p),
      select: async (p, ed) => {
        if (await floating(p).count()) return;
        await mark(ed, "target").click();
        await expect(floating(p)).toBeVisible();
        await p.waitForTimeout(300);
        await settle(p);
      },
      cases: [
        // Once a bug: a click on commented text in view centers it (threadCycle.ts openThreadOf -> selectThread(id, true)).
        { name: "click highlighted text", act: (c) => mark(c.ed, "target").click(), check: (c) => expect(c.thread).toBeVisible() },
        // Once a bug: a click on a count bubble beside its text centers the text (Comments.tsx MarginBubbles -> selectThread(id, true)).
        { name: "click the count bubble", act: (c) => c.page.locator(".lit-comment-marker").first().click(), check: (c) => expect(c.thread).toBeVisible() },
        { name: "Esc", setup: (c) => c.select(), act: (c) => c.page.keyboard.press("Escape"), check: (c) => expect(c.thread).toHaveCount(0) },
        ...shared,
      ],
    },
  ];
  for (const layout of layouts) {
    for (const c of layout.cases) {
      test(`no scroll on a long page (${layout.name}): ${c.name}`, async ({ browser }) => {
        const maya = await person(browser, "Maya");
        const { page } = maya;
        await page.setViewportSize({ width: layout.width, height: 900 });
        const { ed } = await longPage(maya, { target: ["First note", "Second note"], anchor: ["Other note"] });
        const ctx: Ctx = { page, ed, thread: layout.thread(page), other: layout.other(page), select: () => layout.select(page, ed) };
        await c.setup?.(ctx);
        await noJump(page, c.name, () => c.act(ctx));
        await c.check(ctx);
        await closeAll(maya);
      });
    }
  }

  // Deleting someone's thread start must not take everyone's replies with it: only that comment
  // goes, and the thread stays on its text with the replies (BlockNote's rule).
  test("deleting the first comment of a thread with replies keeps the replies on the text", async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const { ed, id } = await pageWith(maya, "We ship the beta in March.\n\nOther text.");
    const { page } = maya;
    await apiThread(maya, id, "beta", "Is this the date?", "A reply");
    await mark(ed, "beta").click();
    const card = cards(page).first();
    await expect(comments(card)).toHaveCount(2);
    await act(comments(card).nth(0), "More actions");
    await menuItem(page, "Delete comment").click();
    await expect(comments(card)).toHaveCount(1);
    await expect(card).toContainText("A reply");
    await expect(card).not.toContainText("Is this the date?");
    await expect(mark(ed, "beta")).toHaveCount(1);
    await closeAll(maya);
  });

  test("two people: replies and reactions show live for the other", async ({ browser }) => {
    const [maya, sam] = [await person(browser, "Maya"), await person(browser, "Sam")];
    const { ed, id } = await pageWith(maya, "We ship the beta in March.");
    await share(maya, id, sam, "comment");
    await apiThread(maya, id, "beta", "Is this the date?");
    await sam.page.goto(`/p/${id}`);
    const samEd = await editor(sam.page);
    const mayaCard = cards(maya.page).first();
    const samCard = cards(sam.page).first();
    await expect(samCard).toContainText("Is this the date?");

    // Sam (can comment) replies: Maya sees it at once.
    await mark(samEd, "beta").click();
    await expect(box(samCard)).toBeVisible();
    await box(samCard).click();
    await sam.page.keyboard.type("Yes, the 12th");
    await sam.page.keyboard.press("Enter");
    await expect(comments(samCard)).toHaveCount(2);
    await expect(comments(mayaCard)).toHaveCount(2);
    await expect(comments(mayaCard).nth(1)).toContainText("Yes, the 12th");
    await expect(comments(mayaCard).nth(1).locator(".lit-comment-author")).toHaveText(sam.name);

    // Maya reacts to it; Sam sees the chip.
    await mark(ed, "beta").click();
    await act(comments(mayaCard).nth(1), "Add reaction");
    const emoji = await pickEmoji(maya.page);
    const samChip = comments(samCard).nth(1).locator(".bn-comment-reaction");
    await expect(samChip).toContainText(emoji);
    await expect(samChip).toContainText("1");
    // Sam adds the same: 2 for both.
    await samChip.click();
    await expect(samChip).toContainText("2");
    const mayaChip = comments(mayaCard).nth(1).locator(".bn-comment-reaction");
    await expect(mayaChip).toContainText("2");
    // Who reacted, on hover.
    await mayaChip.hover();
    const tip = maya.page.locator(".mantine-Tooltip-tooltip, [role='tooltip']").filter({ hasText: "Reacted by" });
    await expect(tip).toContainText(maya.name);
    await expect(tip).toContainText(sam.name);
    // Maya takes hers back: 1 for both, and still Sam's.
    await mayaChip.click();
    await expect(mayaChip).toContainText("1");
    await expect(samChip).toContainText("1");

    // Sam reacts on the first comment (Maya's): live for Maya.
    await act(comments(samCard).nth(0), "Add reaction");
    const e2 = await pickEmoji(sam.page);
    await expect(comments(mayaCard).nth(0).locator(".bn-comment-reaction")).toContainText(e2);

    // Maya edits her comment; Sam sees it. Maya resolves; the card goes for Sam.
    await act(comments(mayaCard).nth(0), "More actions");
    await menuItem(maya.page, "Edit comment").click();
    await maya.page.keyboard.type(" Confirmed.");
    await maya.page.keyboard.press("Enter");
    await expect(comments(samCard).nth(0)).toContainText("Confirmed.");
    await act(comments(mayaCard).nth(0), "Resolve");
    await expect(cards(sam.page)).toHaveCount(0);
    await expect(mark(samEd, "beta")).toHaveCount(0);
    await closeAll(maya, sam);
  });
});
