// Reminders: an @date with a reminder in a page, and a database row's Date property with one,
// go to the Inbox when due (server/features/reminders.ts). The test servers check every half second
// (REMINDER_TICK_MS), and a reminder set for the current minute counts as due at once.
import type { Browser, Page } from "@playwright/test";
import { test, expect, signIn, newPage, editor, pageErrors } from "./fixtures";
import { api } from "./dbHelpers";

type Me = { id: string; name: string };
type Item = { id: string; type: string; snippet: string; blockId: string | null; page: { id: string }; meta: any };

let n = 0;
const tag = () => `${Date.now().toString(36).slice(-5)}${(n++).toString(36)}`;

async function person(browser: Browser, first: string) {
  const t = tag();
  const name = `${first} ${t}`;
  const page = await signIn(browser, name);
  const me = (await (await page.request.get("/auth/me")).json()).user as Me;
  return { page, me, name, t };
}

async function reminders(page: Page): Promise<Item[]> {
  const r = await page.request.get("/api/inbox?view=all");
  expect(r.ok(), await r.text()).toBeTruthy();
  return ((await r.json()).items as Item[]).filter((i) => i.type === "reminder");
}

/** The wall clock in UTC now and a day away: { date, time }. */
function utc(offsetDays = 0) {
  const d = new Date(Date.now() + offsetDays * 86400_000);
  return { date: d.toISOString().slice(0, 10), time: d.toISOString().slice(11, 16) };
}

async function insertBlocks(page: Page, pageId: string, blocks: unknown[]) {
  const r = await page.request.post(`/api/agent/pages/${pageId}/blocks`, { data: { blocks } });
  expect(r.ok(), await r.text()).toBeTruthy();
}

test.describe("reminders", () => {
  test("an @date reminder reaches whoever set it and the people @mentioned in its block, once", async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const sam = await person(browser, "Sam");
    const lee = await person(browser, "Lee");
    const p = await newPage(maya.page, { title: `Launch ${maya.t}` });
    const now = utc();
    await insertBlocks(maya.page, p.id, [
      {
        type: "paragraph",
        content: ["Review the draft ", { type: "mention", props: { user: sam.me.id } }, " ", { type: "dateMention", props: { ...now, reminder: "0", tz: "UTC", user: maya.me.id } }],
      },
      // Lee is mentioned in another block: not reminded.
      { type: "paragraph", content: ["FYI ", { type: "mention", props: { user: lee.me.id } }] },
      // A reminder whose time had passed when it was written never goes off.
      { type: "paragraph", content: ["Old ", { type: "dateMention", props: { ...utc(-2), reminder: "0", tz: "UTC", user: maya.me.id } }] },
    ]);

    await expect.poll(async () => (await reminders(sam.page)).length, { timeout: 15_000 }).toBe(1);
    await expect.poll(async () => (await reminders(maya.page)).length).toBe(1);
    const [item] = await reminders(sam.page);
    expect(item.page.id).toBe(p.id);
    expect(item.blockId).toBeTruthy();
    expect(item.snippet).toContain("Review the draft");
    expect(item.snippet).toContain(`@${sam.name}`);
    expect(item.meta).toMatchObject({ date: now.date, time: now.time });

    // Shown in the Inbox as a reminder, with no person behind it.
    await sam.page.locator(".lit-sidebar .lit-inbox-btn").click();
    const row = sam.page.locator(".lit-inbox-item[data-type=reminder]").first();
    await expect(row).toContainText(`Reminder in Launch ${maya.t}`);
    await expect(row.locator(".lit-inbox-reminder-icon")).toBeVisible();

    // Saving the page again (an agent rewriting it as it is) never sends it twice.
    const md = await (await maya.page.request.get(`/api/agent/pages/${p.id}?format=blocks`)).json();
    const r = await maya.page.request.put(`/api/agent/pages/${p.id}/content`, { data: { blocks: md.blocks } });
    expect(r.ok(), await r.text()).toBeTruthy();
    await maya.page.waitForTimeout(2000);
    expect(await reminders(sam.page)).toHaveLength(1);
    expect(await reminders(maya.page)).toHaveLength(1);
    expect(await reminders(lee.page)).toHaveLength(0);
    for (const x of [maya, sam, lee]) expect(pageErrors(x.page)).toEqual([]);
    for (const x of [maya, sam, lee]) await x.page.context().close();
  });

  test("typing @remind adds an @date with a reminder; its popup changes when", async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const p = await newPage(maya.page, { title: `Typed ${maya.t}` });
    const ed = await editor(maya.page);
    await ed.click();
    await maya.page.keyboard.type("Call the bank @remind tomorrow 7pm");
    const item = maya.page.locator(".bn-suggestion-menu-item", { hasText: "Remind me Tomorrow 7:00 PM" });
    await expect(item).toBeVisible();
    await item.click();
    const mention = ed.locator(".lit-date-mention.lit-date-reminder");
    await expect(mention).toHaveText(/@Tomorrow 7:00 PM/);
    await expect(mention.locator(".lit-date-alarm")).toHaveCount(1);
    await expect(ed).not.toContainText("@remind");

    const blocks = async () => {
      const r = await (await maya.page.request.get(`/api/agent/pages/${p.id}?format=blocks`)).json();
      return JSON.stringify(r.blocks);
    };
    await expect.poll(blocks, { timeout: 10_000 }).toContain('"reminder":"0"');
    expect(await blocks()).toContain(`"user":"${maya.me.id}"`);
    expect(await blocks()).toContain('"time":"19:00"');

    await mention.click();
    const remind = maya.page.locator(".lit-date-popup select[aria-label=Remind]");
    await expect(remind).toHaveValue("0");
    await remind.selectOption("1h");
    await expect.poll(blocks, { timeout: 10_000 }).toContain('"reminder":"1h"');
    // Turning the time off keeps a reminder that fits: "on the day".
    await maya.page.locator(".lit-date-popup [role=switch]").click();
    await expect(remind).toHaveValue("0");
    await remind.selectOption("");
    await maya.page.keyboard.press("Escape");
    await expect(ed.locator(".lit-date-mention.lit-date-reminder")).toHaveCount(0);
    expect(pageErrors(maya.page)).toEqual([]);
    await maya.page.context().close();
  });

  test("a row's Date reminder reminds whoever set it, never someone it names", async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const sam = await person(browser, "Sam");
    const db = await api(maya.page, "POST", "pages", { kind: "database", title: `Tasks ${maya.t}` });
    await api(maya.page, "PATCH", `databases/${db.id}`, {
      properties: [
        { id: "title", name: "Name", type: "text" },
        { id: "due", name: "Due", type: "date" },
      ],
    });
    const row = await api(maya.page, "POST", "pages", { parentId: db.id, title: "Pay invoice" });
    const now = utc();
    // Maya tries to set the reminder for Sam: the server makes it hers.
    const saved = await api(maya.page, "PATCH", `pages/${row.id}`, {
      props: { due: { start: `${now.date}T${now.time}`, reminder: "0", tz: "UTC", by: sam.me.id, junk: 1 } },
    });
    expect(saved.props.due).toEqual({ start: `${now.date}T${now.time}`, reminder: "0", tz: "UTC", by: maya.me.id });

    await expect.poll(async () => (await reminders(maya.page)).length, { timeout: 15_000 }).toBe(1);
    const [item] = await reminders(maya.page);
    expect(item.page.id).toBe(row.id);
    expect(item.meta).toMatchObject({ property: "Due", database: `Tasks ${maya.t}`, date: now.date, time: now.time });
    expect(await reminders(sam.page)).toHaveLength(0);

    // Sam moves the date of Maya's reminder: it stays Maya's.
    const later = utc(1);
    const moved = await api(sam.page, "PATCH", `pages/${row.id}`, {
      props: { due: { start: `${later.date}T${later.time}`, reminder: "1d", tz: "UTC", by: maya.me.id } },
    });
    expect(moved.props.due.by).toBe(maya.me.id);
    // With the same change, but claiming it for themselves, it becomes Sam's (they set a reminder of their own).
    const mine = await api(sam.page, "PATCH", `pages/${row.id}`, {
      props: { due: { start: `${later.date}T${later.time}`, reminder: "1d", tz: "UTC" } },
    });
    expect(mine.props.due.by).toBe(sam.me.id);

    // A row reminder whose time had passed when it was set never goes off.
    const r2 = await api(maya.page, "POST", "pages", { parentId: db.id, title: "Renew domain" });
    await api(maya.page, "PATCH", `pages/${r2.id}`, { props: { due: { start: utc(-3).date, reminder: "0", tz: "UTC" } } });
    await maya.page.waitForTimeout(1500);
    expect(await reminders(maya.page)).toHaveLength(1);
    for (const x of [maya, sam]) await x.page.context().close();
  });
});
