// The public demo: each visitor gets a private sandbox (an ordinary workspace with sample pages
// and sample teammates) that is deleted with its guest when the session ends.
import { test, expect, DEMO_URL, watchErrors, pageErrors, treeItem } from "./fixtures";
import type { Browser } from "@playwright/test";
import { callOn, type Who } from "./fresh";
import { e2eDbName, query } from "./pg";

const DB = e2eDbName(Number(new URL(DEMO_URL).port));
const call = (who: Who | null, method: string, url: string, body?: unknown) => callOn(DEMO_URL, who, method, url, body);

/** A visitor who opened the demo in a browser: the sandbox starts by itself. */
async function visitor(browser: Browser) {
  const context = await browser.newContext({ baseURL: DEMO_URL, viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  watchErrors(page);
  await page.goto("/");
  await expect(page.locator(".lit-sidebar")).toBeVisible();
  return page;
}

/** A sandbox over plain HTTP: its guest (with session cookie) and workspace. */
async function sandbox() {
  const r = await fetch(DEMO_URL + "/auth/demo", { method: "POST" });
  expect(r.status, await r.clone().text()).toBe(200);
  const cookie = r.headers.getSetCookie().map((c) => c.split(";")[0]).find((c) => c.startsWith("lit_session="))!;
  const who: Who = { cookie, user: (await r.json()).user };
  const boot = (await call(who, "GET", "/api/bootstrap")).json;
  return { who, ws: boot.workspace.id as string, boot };
}

test.describe("public demo", () => {
  test("a visitor lands straight in a private sandbox with sample pages and teammates @smoke", async ({ browser }) => {
    const page = await visitor(browser);
    const me = await (await page.request.get("/auth/me")).json();
    expect(me.user.name).toMatch(/^Guest [A-Z][a-z]+$/);
    await expect(page.locator(".lit-demo-banner")).toContainText("Your private demo");
    await expect(page.locator(".lit-demo-banner")).toContainText("12 hours");
    await expect(page.locator(".lit-demo-banner a")).toHaveAttribute("href", /github\.com/);
    for (const t of ["Welcome to Literacy", "Trip to Japan", "Team Wiki", "Meeting Notes", "Reading List"]) {
      await expect(treeItem(page, t, "Workspace")).toBeVisible();
    }
    const boot = await (await page.request.get("/api/bootstrap")).json();
    expect(boot.role).toBe("owner");
    expect(boot.users.map((u: { name: string }) => u.name).sort()).toEqual(["Alex Kim", me.user.name, "Maya Chen", "Sam Rivera"].sort());
    await page.locator(".lit-sidebar .lit-tree-item", { hasText: "Trip to Japan" }).first().click();
    await expect(page.locator(".lit-page")).toContainText("Not started");
    expect(pageErrors(page)).toEqual([]);
    await page.context().close();
  });

  test("two visitors never see or reach each other", async () => {
    const a = await sandbox();
    const b = await sandbox();
    expect(a.ws).not.toBe(b.ws);
    const secret = (await call(a.who, "POST", "/api/pages", { title: "A's secret" })).json;
    expect(secret.id).toBeTruthy();
    // Not in B's sidebar, search or people, and not readable by id.
    expect(JSON.stringify(b.boot.tree)).not.toContain("A's secret");
    expect((await call(b.who, "GET", `/api/pages/${secret.id}`)).status).toBe(404);
    expect((await call(b.who, "GET", "/api/search?q=secret")).text).not.toContain(secret.id);
    expect(b.boot.users.map((u: { id: string }) => u.id)).not.toContain(a.who.user.id);
    // A can't let B in: not onto a page, not by request, not by invitation or invite link.
    for (const person of [{ userId: b.who.user.id }, { email: b.who.user.email }, { email: "someone@example.com" }]) {
      const r = await call(a.who, "POST", `/api/pages/${secret.id}/sharing/invite`, { people: [person], level: "edit" });
      expect(r.status, JSON.stringify(person)).toBe(403);
      expect(r.json.error).toBe("Invitations are turned off on this server.");
    }
    expect((await call(a.who, "PATCH", `/api/pages/${secret.id}/sharing/people`, { type: "user", id: b.who.user.id, level: "view" })).status).toBe(403);
    await call(b.who, "POST", `/api/pages/${secret.id}/access-request`, { level: "view" });
    expect(await query(DB, "SELECT id FROM access_requests WHERE page_id = $1", [secret.id])).toEqual([]);
    expect((await call(a.who, "POST", `/api/workspaces/${a.ws}/invites`, { emails: [b.who.user.email], role: "member" })).status).toBe(403);
    expect((await call(a.who, "PUT", `/api/workspaces/${a.ws}/invite-link`, { enabled: true })).status).toBe(403);
    expect(a.boot.invites).toBe(false);
    // Sharing inside the sandbox still works.
    const maya = a.boot.users.find((u: { name: string }) => u.name === "Maya Chen");
    expect((await call(a.who, "POST", `/api/pages/${secret.id}/sharing/invite`, { people: [{ userId: maya.id }], level: "view" })).status).toBe(200);
  });

  test("uploads, imports, publishing and a second workspace are off; export works", async ({ browser }) => {
    const { who, ws } = await sandbox();
    const up = await fetch(DEMO_URL + "/api/uploads", { method: "POST", headers: { cookie: who.cookie }, body: new FormData() });
    expect(up.status).toBe(403);
    expect((await up.json()).error).toBe("Uploads and imports are turned off on this server.");
    expect((await call(who, "POST", "/api/account/photo", { image: "data:image/png;base64,iVBORw0KGgo=" })).status).toBe(403);
    expect((await call(who, "POST", "/api/workspaces", { name: "Another" })).json.error).toMatch(/one workspace/);
    const page = (await call(who, "POST", "/api/pages", { title: "To publish" })).json;
    expect((await call(who, "PUT", `/api/pages/${page.id}/publish`, { published: true })).status).toBeGreaterThanOrEqual(400);
    expect((await fetch(`${DEMO_URL}/api/public/pages/${page.id}`)).status).toBe(404);
    expect((await call(who, "POST", "/api/export")).status).toBe(200);
    expect(ws).toBeTruthy();

    const visit = await visitor(browser);
    await visit.locator(".lit-sidebar-bottom").getByRole("button", { name: "Settings", exact: true }).click();
    await visit.locator(".lit-ws-nav").getByRole("tab", { name: "Import & export", exact: true }).click();
    const dialog = visit.locator(".lit-import");
    await dialog.locator("input[type=file]").first().setInputFiles({ name: "notes.md", mimeType: "text/markdown", buffer: Buffer.from("# Hi\n") });
    await expect(dialog.locator(".lit-import-error")).toContainText("turned off on this server");
    // The 403 is expected here; nothing else may fail.
    expect(pageErrors(visit).filter((e) => !/status of 403/.test(e))).toEqual([]);
    await visit.context().close();
  });

  test("an ended session takes the sandbox, the guest, the teammates and their tokens with it", async () => {
    const { who, ws } = await sandbox();
    const { token } = (await call(who, "POST", "/api/tokens", { name: "Agent" })).json;
    const bearer = { authorization: "Bearer " + token };
    expect((await fetch(DEMO_URL + "/api/bootstrap", { headers: bearer })).status).toBe(200);
    const people = await query<{ id: string }>(DB, "SELECT user_id AS id FROM workspace_members WHERE workspace_id = $1", [ws]);
    expect(people).toHaveLength(4);

    // Time is up. The next visitor's sign-in (or the timer) clears it.
    await query(DB, "UPDATE sessions SET expires_at = 0 WHERE user_id = $1", [who.user.id]);
    await sandbox();
    await expect.poll(async () => (await query(DB, "SELECT id FROM workspaces WHERE id = $1", [ws])).length).toBe(0);
    expect(await query(DB, "SELECT id FROM users WHERE id = ANY($1::text[])", [people.map((p) => p.id)])).toEqual([]);
    expect(await query(DB, "SELECT id FROM pages WHERE workspace_id = $1", [ws])).toEqual([]);
    expect((await fetch(DEMO_URL + "/api/bootstrap", { headers: bearer })).status).toBe(401);
  });

  test("a guest who hands the sandbox to a teammate and leaves, or deletes the account, leaves nothing behind", async () => {
    for (const how of ["leave", "delete account"]) {
      const { who, ws, boot } = await sandbox();
      const maya = boot.users.find((u: { name: string }) => u.name === "Maya Chen");
      expect((await call(who, "PATCH", `/api/workspaces/${ws}/members/${maya.id}`, { role: "owner" })).status).toBe(200);
      const gone = how === "leave"
        ? await call(who, "POST", `/api/workspaces/${ws}/leave`)
        : await call(who, "DELETE", "/api/account", { confirm: who.user.email });
      expect(gone.status, `${how}: ${gone.text}`).toBe(200);
      await sandbox();
      await expect.poll(async () => (await query(DB, "SELECT id FROM workspaces WHERE id = $1", [ws])).length, { message: how }).toBe(0);
      expect(await query(DB, "SELECT id FROM users WHERE id = $1", [maya.id])).toEqual([]);
    }
  });
});
