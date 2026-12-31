// Who viewed a page, and when: the avatars in the top bar, their card, "Show my page views"
// (Settings > Preferences) and the workspace's "Page views" switch.
import type { Page } from "@playwright/test";
import { test, expect, signIn, pageErrors, uniq, apiPage, editor, newPage } from "./fixtures";

type Viewers = { enabled: boolean; viewers: { user: { id: string; name: string; email: string }; at: number }[] };

async function me(page: Page) {
  return (await (await page.request.get("/auth/me")).json()).user as { id: string; name: string; email: string };
}

async function call(page: Page, method: string, url: string, data?: unknown, ws?: string) {
  const r = await page.request.fetch(url, { method, data: data as any, headers: ws ? { "x-workspace": ws } : {}, failOnStatusCode: false });
  return { status: r.status(), body: (r.headers()["content-type"] ?? "").includes("json") ? await r.json() : await r.text() };
}

async function ok(page: Page, method: string, url: string, data?: unknown, ws?: string) {
  const r = await call(page, method, url, data, ws);
  expect(r.status, `${method} ${url}: ${JSON.stringify(r.body)}`).toBeLessThan(300);
  return r.body;
}

/** Opening a page, as the app records it. */
const view = (page: Page, id: string, ws?: string) => ok(page, "POST", "/api/recent", { id }, ws);
const viewers = async (page: Page, id: string, ws?: string) => (await ok(page, "GET", `/api/pages/${id}/views`, undefined, ws)) as Viewers;
const names = async (page: Page, id: string, ws?: string) => (await viewers(page, id, ws)).viewers.map((v) => v.user.name);

async function done(...pages: Page[]) {
  for (const p of pages) expect(pageErrors(p)).toEqual([]);
  for (const p of pages) await p.context().close();
}

test.describe("page views", () => {
  test("the top bar shows who is viewing now, then when they last did, in a card", async ({ browser }) => {
    const a = await signIn(browser, uniq("Alice Views"));
    const b = await signIn(browser, uniq("Bob Views"));
    const bob = await me(b);
    const p = await newPage(a, { title: uniq("Seen") });
    await editor(a);
    const avatars = a.locator(".lit-presence .lit-presence-avatar");
    // Nobody else has opened it: no avatars, not even yours.
    await expect(avatars).toHaveCount(0);

    await b.goto(`/p/${p.id}`);
    await editor(b);
    // You come first, then Bob, on the page now.
    await expect(avatars).toHaveCount(2);
    const alice = await me(a);
    await expect(avatars.first()).toHaveAccessibleName(`${alice.name} (you)`);
    const card = a.locator(".lit-person-card");
    // The next avatar overlaps the right side of yours.
    await avatars.first().hover({ position: { x: 4, y: 10 } });
    await expect(card.locator(".lit-person-card-name")).toHaveText(`${alice.name} (You)`);
    await expect(card.locator(".lit-person-card-status")).toHaveCount(0);
    await a.mouse.move(10, 400);
    await expect(card).toHaveCount(0);
    const bobAvatar = avatars.nth(1);
    await expect(bobAvatar).toHaveClass(/lit-presence-live/);
    await bobAvatar.hover();
    await expect(card.locator(".lit-person-card-status")).toHaveText("Viewing now");
    await expect(card.locator(".lit-person-card-name")).toHaveText(bob.name);
    await expect(card.locator(".lit-person-card-email")).toHaveText(bob.email);
    await expect(card.getByRole("button", { name: "Show cursor" })).toBeVisible();
    await a.mouse.move(10, 400);
    await expect(card).toHaveCount(0);

    // Bob leaves: his avatar stays, faded, with when he last viewed the page.
    const elsewhere = await apiPage(b, { title: uniq("Elsewhere") });
    await b.goto(`/p/${elsewhere.id}`);
    await expect(bobAvatar).toHaveClass(/lit-presence-away/, { timeout: 10_000 });
    await expect(avatars).toHaveCount(2);
    await bobAvatar.hover();
    await expect(card.locator(".lit-person-card-status")).toHaveText("Last viewed just now");
    // The address shows; there is nothing to do on the card when he isn't here (no Email button).
    await expect(card.locator(".lit-person-card-email")).toHaveText(bob.email);
    await expect(card.locator(".lit-person-card-actions")).toHaveCount(0);
    await expect(card.getByRole("link", { name: "Email" })).toHaveCount(0);
    // A reload shows the same, from what the server kept.
    await a.reload();
    await editor(a);
    await expect(avatars).toHaveCount(2);
    await expect(bobAvatar).toHaveAccessibleName(`${bob.name}, last viewed just now`);
    await done(a, b);
  });

  test("only people who can still open the page are listed, and Show my page views turns yours off", async ({ browser }) => {
    const a = await signIn(browser, uniq("Alice Private"));
    const b = await signIn(browser, uniq("Bob Private"));
    const bob = await me(b);
    const p = await apiPage(a, { title: uniq("Shared with Bob"), isPrivate: true });
    await ok(a, "POST", `/api/pages/${p.id}/sharing/invite`, { people: [{ userId: bob.id }], level: "view" });
    await view(b, p.id);
    expect(await names(a, p.id)).toEqual([bob.name]);

    // Bob loses access: no longer listed. It comes back with his access.
    await ok(a, "PATCH", `/api/pages/${p.id}/sharing/people`, { type: "user", id: bob.id, level: "none" });
    expect(await names(a, p.id)).toEqual([]);
    expect((await call(b, "GET", `/api/pages/${p.id}/views`)).status).toBe(404);
    await ok(a, "POST", `/api/pages/${p.id}/sharing/invite`, { people: [{ userId: bob.id }], level: "view" });
    expect(await names(a, p.id)).toEqual([bob.name]);

    // Bob turns "Show my page views" off in Settings > Preferences: his views are gone, and new ones aren't kept.
    await b.locator(".lit-sidebar .lit-workspace").click();
    await b.locator(".lit-ws-menu").getByRole("button", { name: "Settings" }).click();
    const settings = b.locator(".lit-ws-settings");
    await settings.locator(".lit-ws-nav").getByRole("tab", { name: "Preferences", exact: true }).click();
    const toggle = settings.getByRole("switch", { name: "Show my page views" });
    await expect(toggle).toBeChecked();
    await toggle.click();
    await expect.poll(async () => (await ok(b, "GET", "/api/settings")).showPageViews).toBe(false);
    expect(await names(a, p.id)).toEqual([]);
    await view(b, p.id);
    expect(await names(a, p.id)).toEqual([]);
    // On again: listed from his next view.
    await toggle.click();
    await expect.poll(async () => (await ok(b, "GET", "/api/settings")).showPageViews).toBeUndefined();
    expect(await names(a, p.id)).toEqual([]);
    await view(b, p.id);
    expect(await names(a, p.id)).toEqual([bob.name]);
    expect((await call(a, "PUT", "/api/settings", { showPageViews: "no" })).status).toBe(400);
    await done(a, b);
  });

  test("guests see no views (theirs are shown to members), and owners can turn page views off", async ({ browser }) => {
    const a = await signIn(browser, uniq("Owner Views"));
    const b = await signIn(browser, uniq("Member Views"));
    const g = await signIn(browser, uniq("Guest Views"));
    const [bob, gus] = [await me(b), await me(g)];
    const team = await ok(a, "POST", "/api/workspaces", { name: uniq("Views lab") });
    const ws = team.id as string;
    await ok(a, "POST", `/api/workspaces/${ws}/invites`, { emails: [bob.email], role: "member" });
    await ok(a, "POST", `/api/workspaces/${ws}/invites`, { emails: [gus.email], role: "guest" });
    for (const p of [b, g]) {
      const invite = (await ok(p, "GET", "/api/workspace-invitations")).find((i: any) => i.workspaceId === ws);
      await ok(p, "POST", `/api/workspace-invitations/${invite.id}`, { action: "accept" });
    }
    const page = await ok(a, "POST", "/api/pages", { title: uniq("Plan") }, ws);
    await ok(a, "POST", `/api/pages/${page.id}/sharing/invite`, { people: [{ userId: gus.id }], level: "view" }, ws);
    await view(b, page.id, ws);
    await view(g, page.id, ws);
    expect((await names(a, page.id, ws)).sort()).toEqual([bob.name, gus.name].sort());
    expect(await viewers(g, page.id, ws)).toEqual({ enabled: false, viewers: [] });
    expect((await ok(a, "GET", "/api/workspaces")).find((w: any) => w.id === ws).pageViews).toBe(true);

    // Only owners change it.
    expect((await call(b, "PATCH", `/api/workspaces/${ws}`, { pageViews: false }, ws)).status).toBe(403);
    await ok(a, "PATCH", `/api/workspaces/${ws}`, { pageViews: false }, ws);
    expect((await ok(b, "GET", "/api/workspaces")).find((w: any) => w.id === ws).pageViews).toBe(false);
    expect(await viewers(b, page.id, ws)).toEqual({ enabled: false, viewers: [] });
    await view(b, page.id, ws);
    // On again: what was kept before is gone, and views count from now.
    await ok(a, "PATCH", `/api/workspaces/${ws}`, { pageViews: true }, ws);
    expect(await names(a, page.id, ws)).toEqual([]);
    await view(b, page.id, ws);
    expect(await names(a, page.id, ws)).toEqual([bob.name]);
    // Pages of another workspace are not affected by this one's switch.
    const other = await apiPage(a, { title: uniq("Default workspace page") });
    await view(b, other.id);
    expect(await names(a, other.id)).toEqual([bob.name]);
    await done(a, b, g);
  });
});
