// @ mentions in comments: typing @ in a new comment, a reply or an edit opens the
// people menu (people who can see the page) and page links; a pick is a mention chip that is
// stored in the comment and notifies the person ("mentioned you in a comment").
import type { Browser, Page } from "@playwright/test";
import { test, expect, signIn, editor, pageErrors, apiPage } from "./fixtures";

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
const badge = (page: Page) => page.locator(".lit-sidebar .lit-inbox-btn .lit-inbox-badge");
const menu = (page: Page) => page.locator(".bn-suggestion-menu");
const items = (page: Page) => page.locator(".bn-suggestion-menu-item");

/** Share a page; the invite notification is archived so each test sees only what it is about. */
async function share(owner: Person, pageId: string, who: Person, level: string) {
  const r = await owner.page.request.post(`/api/pages/${pageId}/sharing/invite`, { data: { people: [{ userId: who.me.id }], level } });
  expect(r.ok(), await r.text()).toBeTruthy();
  await expect.poll(async () => (await inbox(who)).some((i) => i.type === "shared")).toBe(true);
  await who.page.request.post("/api/inbox/mark", { data: { ids: "all", archived: true } });
}

async function closeAll(...people: Person[]) {
  for (const p of people) {
    expect(pageErrors(p.page), `browser errors for ${p.name}`).toEqual([]);
    // The comment box asks before discarding a typed comment: Esc must never get that far.
    await expect(p.page.getByRole("alertdialog")).toHaveCount(0);
  }
  for (const p of people) await p.page.context().close();
}

test.describe("comment @ mentions", () => {
  test("@ in a new comment: people who can see the page, keyboard picking, Esc, a stored chip that notifies", { tag: "@browsers" }, async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const sam = await person(browser, "Sam");
    const alex = await person(browser, "Alex"); // cannot see the page
    const p = await apiPage(maya.page, { title: `Plan ${maya.t}`, isPrivate: true });
    const secret = await apiPage(maya.page, { title: `Budget ${maya.t}`, isPrivate: true }); // only Maya sees it
    await maya.page.request.post(`/api/agent/pages/${p.id}/blocks`, { data: { markdown: "We ship the beta in March." } });
    await share(maya, p.id, sam, "edit");

    const page = maya.page;
    await page.goto(`/p/${p.id}`);
    const ed = await editor(page);
    await expect(ed).toContainText("We ship the beta");
    await ed.getByText("beta").dblclick();
    await page.locator(".bn-formatting-toolbar [data-test='addcomment'], .bn-formatting-toolbar button[aria-label*='omment']").first().click();
    const box = page.locator(".bn-comment-editor .bn-editor[contenteditable='true']").last();
    await expect(box).toBeFocused();

    // @ opens the people menu: Maya and Sam (who can see the page), not Alex; pages come after.
    await page.keyboard.type("Thoughts @");
    await expect(items(page).filter({ hasText: sam.name })).toBeVisible();
    await expect(items(page).filter({ hasText: maya.name })).toBeVisible();
    await expect(items(page).filter({ hasText: alex.name })).toHaveCount(0);

    // Esc closes only the menu: the comment and its text stay.
    await page.keyboard.press("Escape");
    await expect(menu(page)).toHaveCount(0);
    await expect(box).toContainText("Thoughts @");

    // Filtered as you type, arrow keys move, Enter picks (and does not send the comment).
    await page.keyboard.type(" @");
    await expect(items(page).first()).toBeVisible();
    await page.keyboard.type(sam.t);
    await expect(items(page)).toHaveCount(1);
    await expect(items(page).first()).toContainText(sam.name);
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowUp");
    await expect(items(page).first()).toHaveAttribute("aria-selected", "true");
    await page.keyboard.press("Enter");
    await expect(menu(page)).toHaveCount(0);
    await expect(box.locator(".lit-user-mention")).toHaveText(`@${sam.name}`);
    await expect(box).toContainText("Thoughts @");

    // A page mention too.
    await page.keyboard.type("see @");
    await page.keyboard.type(`Budget ${maya.t}`);
    await items(page).filter({ hasText: `Budget ${maya.t}` }).click();
    await expect(box.locator(".lit-mention")).toContainText(`Budget ${maya.t}`);
    await page.keyboard.press("Enter"); // sends the comment
    await expect(ed.locator(".bn-thread-mark")).toContainText("beta");

    // Sam is notified live, once; Alex (no access) gets nothing.
    await expect(badge(sam.page)).toHaveText("1", { timeout: 15_000 });
    const got = await inbox(sam);
    expect(got.map((i) => i.type)).toEqual(["comment_mention"]);
    expect(got[0].snippet).toContain(`@${sam.name}`);
    expect(await inbox(alex)).toEqual([]);
    expect(await inbox(maya)).toEqual([]);

    // The chip is stored in the comment: it shows when the thread is opened, for others too.
    await sam.page.goto(`/p/${p.id}`);
    await (await editor(sam.page)).locator(".bn-thread-mark").first().click();
    const thread = sam.page.locator(".bn-thread").first();
    await expect(thread.locator(".lit-user-mention")).toHaveText(`@${sam.name}`);
    await expect(thread.locator(".lit-mention")).toBeVisible();

    // Agents read it as text: "@Name", and the private page's title stays hidden from Sam.
    const forSam = await (await sam.page.request.get(`/api/agent/pages/${p.id}/comments`)).json();
    const text = forSam.threads[0].comments[0].text as string;
    expect(text).toContain(`@${sam.name}`);
    expect(text).not.toContain(`Budget ${maya.t}`);
    const forMaya = await (await maya.page.request.get(`/api/agent/pages/${p.id}/comments`)).json();
    expect(forMaya.threads[0].comments[0].text).toContain(`Budget ${maya.t}`);
    expect(secret.id).toBeTruthy();
    await closeAll(maya, sam, alex);
  });

  test("the page editor's @ menu offers the same people: only those who can see the page", async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const sam = await person(browser, "Sam");
    const p = await apiPage(maya.page, { title: `Notes ${maya.t}`, isPrivate: true });
    const page = maya.page;
    await page.goto(`/p/${p.id}`);
    const ed = await editor(page);
    await ed.click();
    await page.keyboard.type(`@${sam.t}`);
    await expect(items(page).filter({ hasText: `New "${sam.t}" sub-page` })).toBeVisible();
    await expect(items(page).filter({ hasText: sam.name })).toHaveCount(0); // Sam cannot see it yet
    await page.keyboard.press("Escape");

    await share(maya, p.id, sam, "view");
    await page.keyboard.press("Enter");
    await page.keyboard.type(`@${sam.t}`);
    await items(page).filter({ hasText: sam.name }).click();
    await expect(ed.locator(".lit-user-mention")).toHaveText(`@${sam.name}`);
    await expect(badge(sam.page)).toHaveText("1", { timeout: 15_000 });
    expect((await inbox(sam)).map((i) => i.type)).toEqual(["mention"]);
    await closeAll(maya, sam);
  });
});
