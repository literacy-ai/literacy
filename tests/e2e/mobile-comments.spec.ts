import { test, expect, devices, type Browser, type Locator, type Page } from "@playwright/test";
import { watchErrors, pageErrors, uniq, editor, startEmpty } from "./fixtures";

// Comments on a phone: the new-comment box, the open comment's sheet (also on a phone on its
// side, with the keyboard up), the all-comments list, reactions and Android's Back button.

const BROWSER = process.env.E2E_BROWSER ?? "chromium";
// Screenshots of the sheet's layouts, to look at.
const SHOTS = "e2e-runs/mobile-comments";
type Phone = "iPhone 15" | "Pixel 7";
// One phone per browser: Safari's on WebKit, Chrome's on Chromium.
const PHONE: Phone = BROWSER === "webkit" ? "iPhone 15" : "Pixel 7";

test.skip(BROWSER === "firefox", "Firefox has no mobile emulation");

async function phoneUser(browser: Browser, phone: Phone, name: string) {
  // The preset names a browser; the run's browser (E2E_BROWSER) is used instead.
  const { defaultBrowserType: _, ...device } = devices[phone];
  const context = await browser.newContext({ ...device, baseURL: `http://localhost:${process.env.E2E_PORT ?? 3100}` });
  await startEmpty(context);
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  watchErrors(page);
  const res = await page.request.post("/auth/dev", { data: { name } });
  expect(res.ok(), `sign in: ${res.status()} ${await res.text()}`).toBeTruthy();
  return page;
}

async function api(page: Page, method: string, path: string, data?: unknown) {
  const res = await page.request.fetch(`/api/${path}`, { method, data });
  expect(res.ok(), `${method} ${path}: ${res.status()}`).toBeTruthy();
  return res.json();
}

const para = (text: string) => [{ type: "paragraph", content: [{ type: "text", text, styles: {} }] }];

/** A page with some lines and comments on some of their words. */
async function pageWithComments(page: Page, lines: string[], threads: { quote: string; texts: string[] }[]) {
  const note = await api(page, "POST", "pages", { title: uniq("Comments"), isPrivate: true });
  await api(page, "POST", `agent/pages/${note.id}/blocks`, { markdown: lines.join("\n\n") });
  for (const t of threads) {
    const { threadId } = await api(page, "POST", `agent/pages/${note.id}/comments`, { quote: t.quote, text: t.texts[0] });
    for (const text of t.texts.slice(1)) await api(page, "POST", `agent/pages/${note.id}/comments/${threadId}/replies`, { text });
  }
  await page.goto(`/p/${note.id}`);
  const ed = (await editor(page)).first();
  return { id: note.id as string, ed };
}

/** The on-screen keyboard: the browser presets have none, so shrink the visual viewport as it would. */
const keyboard = (page: Page, height: number) =>
  page.evaluate((height) => {
    const viewport = window.visualViewport!;
    Object.defineProperties(viewport, { height: { value: height, configurable: true }, offsetTop: { value: 0, configurable: true } });
    viewport.dispatchEvent(new Event("resize"));
  }, height);

const settle = (page: Page) => page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => {}))));

/** What the Android app runs on Back (mobile/android/.../Workspace.java): true when the page handled it. */
const androidBack = (page: Page) =>
  page.evaluate(() => {
    const dialog = document.querySelector("dialog[open]");
    if (dialog) {
      dialog.dispatchEvent(new Event("cancel", { cancelable: true }));
      return true;
    }
    if (!document.querySelector(".lit-modal-backdrop,.lit-popover,.lit-confirm-backdrop,.lit-drawer-open,.lit-inbox-panel,.lit-threads,.lit-thread-sheet")) return false;
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true, cancelable: true }));
    return true;
  });

async function minSide(target: Locator) {
  const box = (await target.boundingBox())!;
  return Math.round(Math.min(box.width, box.height));
}

test.describe(`phone comments: ${PHONE}`, () => {
  let page: Page;
  test.beforeEach(async ({ browser }, info) => {
    page = await phoneUser(browser, PHONE, `Phone ${info.workerIndex}`);
  });
  test.afterEach(async () => {
    expect(pageErrors(page), "browser errors during the test").toEqual([]);
    await page.context().close();
  });

  test("a tap in the page while writing a new comment asks before discarding it", async () => {
    const filler = Array.from({ length: 6 }, (_, i) => `Filler line ${i + 1}.`);
    const { ed } = await pageWithComments(page, ["First line to comment on.", ...filler, "Another line further down."], []);
    await ed.getByText("First line to comment on.").tap();
    await page.keyboard.press("End");
    await page.keyboard.press("Shift+Home");
    const toolbar = page.locator(".bn-formatting-toolbar");
    await expect(toolbar).toBeVisible();
    await toolbar.locator("[data-test='addcomment'], button[aria-label*='omment']").first().tap();
    const box = page.locator(".lit-thread-new .bn-comment-editor .bn-editor[contenteditable='true']");
    await expect(box).toBeVisible();
    await box.tap();
    await page.keyboard.type("Half written thought");
    await expect(box).toContainText("Half written thought");

    // A tap on other text asks first; "Keep writing" keeps the box and its text.
    const confirm = page.locator(".lit-confirm-backdrop");
    await ed.getByText("Another line further down.").tap();
    await expect(confirm).toContainText("Discard this comment?");
    await confirm.getByRole("button", { name: "Keep writing" }).tap();
    await expect(confirm).toHaveCount(0);
    await expect(box).toContainText("Half written thought");
    // Still on the same words, and typing goes on in the box.
    await expect(box).toBeFocused();
    await page.keyboard.type(" and more");
    await expect(box).toContainText("Half written thought and more");

    // Asked again, "Discard" closes the box without sending anything.
    await ed.getByText("Another line further down.").tap();
    await expect(confirm).toContainText("Discard this comment?");
    await confirm.getByRole("button", { name: "Discard" }).tap();
    await expect(page.locator(".lit-thread-new")).toHaveCount(0);
    await page.waitForTimeout(300);
    await expect(ed.locator(".bn-thread-mark")).toHaveCount(0);
  });

  test("on its side, with and without the keyboard, the sheet keeps comments readable and the reply box above the keyboard", async () => {
    const long = "A fairly long comment so that the thread needs to scroll inside the sheet on a short screen.";
    const { ed } = await pageWithComments(
      page,
      ["Intro line.", "The commented words are here.", "Closing line."],
      [{ quote: "commented words", texts: [long, "Second reply.", long, "Fourth reply."] }, { quote: "words", texts: ["A second thread on the same text."] }],
    );
    await page.setViewportSize({ width: 852, height: 393 });
    await ed.locator(".bn-thread-mark").filter({ hasText: /^words$/ }).last().tap();
    const sheet = page.locator(".lit-thread-sheet");
    await expect(sheet).toBeVisible();
    await settle(page);
    const list = sheet.locator(".bn-thread-comments");
    const reply = sheet.locator(".bn-thread-composer .bn-editor[contenteditable='true']");
    // "1 of 2 · Next" sits in the header; the grip is gone.
    await expect(sheet.locator(".lit-thread-sheet-head .lit-thread-next")).toBeVisible();
    await expect(sheet.locator(".lit-thread .lit-thread-place")).toBeHidden();
    await expect(sheet.locator(".lit-sheet-grip")).toBeHidden();
    // The long discussion is the second one on these words.
    await sheet.locator(".lit-thread-sheet-head .lit-thread-next").tap();
    await expect(sheet).toContainText("Fourth reply.");
    await settle(page);

    const layout = () =>
      sheet.evaluate((s) => {
        const r = (sel: string) => s.querySelector(sel)!.getBoundingClientRect();
        const box = s.getBoundingClientRect();
        const composer = r(".bn-thread-composer");
        const send = r(".bn-thread-composer .lit-composer-send");
        const under = document.elementFromPoint(send.left + send.width / 2, send.top + send.height / 2);
        return {
          sheetTop: Math.round(box.top),
          sheetBottom: Math.round(box.bottom),
          comments: Math.round(r(".bn-thread-comments").height),
          composerTop: Math.round(composer.top),
          composerBottom: Math.round(composer.bottom),
          sendReachable: !!under && s.contains(under),
        };
      });
    // Without the keyboard: several lines of comments.
    let l = await layout();
    expect(l.sheetBottom).toBe(393);
    expect(l.comments).toBeGreaterThanOrEqual(80);
    expect(l.composerTop).toBeGreaterThanOrEqual(l.sheetTop);
    expect(l.composerBottom).toBeLessThanOrEqual(l.sheetBottom);
    expect(l.sendReachable).toBe(true);
    expect(await list.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
    await page.screenshot({ path: `${SHOTS}/${BROWSER}-landscape-sheet.png` });

    // The keyboard takes 184px: the sheet sits on it, comments still show, the reply box is above it.
    await reply.tap();
    await keyboard(page, 393 - 184);
    await expect.poll(async () => (await layout()).sheetBottom).toBe(209);
    l = await layout();
    expect(l.sheetTop).toBeGreaterThanOrEqual(0);
    expect(l.comments).toBeGreaterThanOrEqual(48);
    expect(l.composerTop).toBeGreaterThanOrEqual(l.sheetTop);
    expect(l.composerBottom).toBeLessThanOrEqual(209);
    expect(l.sendReachable).toBe(true);
    await page.screenshot({ path: `${SHOTS}/${BROWSER}-landscape-sheet-keyboard.png` });
    // The comments still scroll.
    await list.evaluate((el) => (el.scrollTop = el.scrollHeight));
    expect(await list.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
    await page.keyboard.type("Typed sideways");
    await sheet.getByRole("button", { name: "Send" }).tap();
    await expect(sheet.locator(".lit-comment").last()).toContainText("Typed sideways");
  });

  test("the sheet's reply box is one compact row, and its buttons are big enough for a finger", async () => {
    const { ed } = await pageWithComments(page, ["Some text with a remark."], [{ quote: "remark", texts: ["One short line."] }]);
    await ed.locator(".bn-thread-mark").tap();
    const sheet = page.locator(".lit-thread-sheet");
    await expect(sheet).toBeVisible();
    const composer = sheet.locator(".bn-thread-composer .lit-composer");
    expect((await composer.boundingBox())!.height).toBeLessThanOrEqual(46);
    await settle(page);
    await expect(sheet.locator(".bn-thread-composer")).toBeInViewport({ ratio: 1 });
    await page.screenshot({ path: `${SHOTS}/${BROWSER}-sheet.png` });
    expect(await minSide(sheet.getByRole("button", { name: "Send" }))).toBeGreaterThanOrEqual(36);
    expect(await minSide(sheet.getByRole("button", { name: "Mention a person or page" }))).toBeGreaterThanOrEqual(36);
    // The box grows as you type.
    await sheet.locator(".bn-thread-composer .bn-editor[contenteditable='true']").tap();
    await page.keyboard.type("A reply long enough to wrap onto a second line in the compact box on a phone screen.");
    expect((await composer.boundingBox())!.height).toBeGreaterThan(46);
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.press("Backspace");

    // Save and Cancel while editing a comment.
    const first = sheet.locator(".lit-comment").first();
    await first.getByRole("button", { name: "More actions" }).tap();
    await page.getByRole("menuitem", { name: /Edit/ }).tap();
    for (const name of ["Save", "Cancel"]) expect(await minSide(first.getByRole("button", { name })), name).toBeGreaterThanOrEqual(36);
    await first.getByRole("button", { name: "Cancel" }).tap();
    await sheet.getByRole("button", { name: "Close comment" }).tap();
    await expect(sheet).toHaveCount(0);

    // The all-comments list's Open / Resolved filter.
    await page.locator(".lit-topbar [title='View all comments']").tap();
    expect(await minSide(page.locator(".lit-threads-filter"))).toBeGreaterThanOrEqual(36);
  });

  test("the reaction picker opens without the keyboard covering it", async () => {
    const { ed } = await pageWithComments(page, ["Text to react on."], [{ quote: "react", texts: ["React to me."] }]);
    await ed.locator(".bn-thread-mark").tap();
    const sheet = page.locator(".lit-thread-sheet");
    await expect(sheet).toBeVisible();
    await sheet.locator(".lit-comment").first().getByRole("button", { name: "Add reaction" }).tap();
    const search = page.locator("[frimousse-search]");
    await expect(search).toBeVisible();
    await page.waitForTimeout(200);
    await expect(search).not.toBeFocused();
    expect(await page.evaluate(() => document.activeElement?.matches("input, textarea, [contenteditable='true']") ?? false)).toBe(false);
    // A tap on the search box still lets you search.
    await search.tap();
    await expect(search).toBeFocused();
  });

  test("in the list, one tap on Show in page works while another comment's reply box is open", async () => {
    await pageWithComments(
      page,
      ["Alpha line with a note.", "Beta line with a note."],
      [{ quote: "Alpha", texts: ["About alpha."] }, { quote: "Beta", texts: ["About beta."] }],
    );
    await page.locator(".lit-topbar [title='View all comments']").tap();
    const panel = page.locator(".lit-threads");
    const a = panel.locator(".lit-thread").filter({ hasText: "About alpha." });
    const b = panel.locator(".lit-thread").filter({ hasText: "About beta." });
    await a.locator(".lit-comment-body").tap();
    const replyA = a.locator(".bn-thread-composer .bn-editor[contenteditable='true']");
    await expect(replyA).toBeVisible();
    await replyA.tap();
    await b.getByRole("button", { name: "Show in page" }).tap();
    await expect(panel).toHaveCount(0);
    const sheet = page.locator(".lit-thread-sheet");
    await expect(sheet).toContainText("About beta.");
  });

  test("Android's Back closes the open comment and the list instead of leaving the page", async () => {
    const { id, ed } = await pageWithComments(page, ["Back button text."], [{ quote: "button", texts: ["Press back."] }]);
    await api(page, "POST", `pages/${id}/threads`, { initialComment: { body: para("About the page") }, metadata: { pageLevel: true } });
    const url = page.url();
    const sheet = page.locator(".lit-thread-sheet");
    const panel = page.locator(".lit-threads");
    const confirm = page.locator(".lit-confirm-backdrop");

    // The sheet, opened by a tap (the focus stays on the page): Back closes it, no keyboard opens.
    await ed.locator(".bn-thread-mark").tap();
    await expect(sheet).toBeVisible();
    expect(await page.evaluate(() => document.activeElement === document.body)).toBe(true);
    expect(await androidBack(page)).toBe(true);
    await expect(sheet).toHaveCount(0);
    expect(await ed.evaluate((el) => el.contains(document.activeElement))).toBe(false);
    expect(page.url()).toBe(url);

    // With a reply being written in it, Back asks first.
    await ed.locator(".bn-thread-mark").tap();
    await sheet.locator(".bn-thread-composer .bn-editor[contenteditable='true']").tap();
    await page.keyboard.type("Unsent reply");
    expect(await androidBack(page)).toBe(true);
    await expect(confirm).toContainText("Discard this comment?");
    await confirm.getByRole("button", { name: "Keep writing" }).tap();
    await expect(sheet).toContainText("Unsent reply");
    expect(await androidBack(page)).toBe(true);
    await confirm.getByRole("button", { name: "Discard" }).tap();
    await expect(sheet).toHaveCount(0);

    // The list, with the focus in it as it opens: Back closes it.
    await page.locator(".lit-topbar [title='View all comments']").tap();
    await expect(panel).toBeVisible();
    expect(await androidBack(page)).toBe(true);
    await expect(panel).toHaveCount(0);
    expect(page.url()).toBe(url);

    // The list with the focus on the page: Back closes it, and no comment opens over the page.
    await page.locator(".lit-topbar [title='View all comments']").tap();
    await panel.locator(".lit-thread").filter({ hasText: "Press back." }).locator(".lit-comment-body").tap();
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    expect(await androidBack(page)).toBe(true);
    await expect(panel).toHaveCount(0);
    await page.waitForTimeout(200);
    await expect(sheet).toHaveCount(0);

    // The list with a reply box focused: with text in it, Back asks first; empty, Back closes the list.
    await page.locator(".lit-topbar [title='View all comments']").tap();
    const thread = panel.locator(".lit-thread").filter({ hasText: "Press back." });
    await thread.locator(".lit-comment-body").tap();
    const reply = thread.locator(".bn-thread-composer .bn-editor[contenteditable='true']");
    await reply.tap();
    await page.keyboard.type("Reply in the list");
    expect(await androidBack(page)).toBe(true);
    await expect(confirm).toContainText("Discard this comment?");
    await confirm.getByRole("button", { name: "Keep writing" }).tap();
    await expect(panel).toBeVisible();
    await expect(reply).toContainText("Reply in the list");
    await reply.tap();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.press("Backspace");
    await expect(reply).toHaveText("");
    expect(await androidBack(page)).toBe(true);
    await expect(panel).toHaveCount(0);

    // Nothing open: Back is the app's (the page doesn't take it).
    expect(await androidBack(page)).toBe(false);
  });

  test("a selected page discussion shows its Reply box without an empty Add a comment box under it", async () => {
    const { id } = await pageWithComments(page, ["Body text."], []);
    await api(page, "POST", `pages/${id}/threads`, { initialComment: { body: para("About the whole page") }, metadata: { pageLevel: true } });
    await page.reload();
    const discussion = page.locator(".lit-page-discussion");
    await expect(discussion.locator(".lit-thread")).toContainText("About the whole page");
    await expect(discussion.locator(".lit-page-discussion-new")).toBeVisible();
    await discussion.locator(".lit-thread .lit-comment-body").tap();
    await expect(discussion.locator(".lit-thread .bn-thread-composer")).toBeVisible();
    await expect(discussion.locator(".lit-page-discussion-new")).toHaveCount(0);
    await page.screenshot({ path: `${SHOTS}/${BROWSER}-discussion-reply.png` });
  });
});
