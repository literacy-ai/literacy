// Settings share a single dialog. Account (preferred name, photo, log out of all devices,
// delete my account), Notifications, personal formats, and the workspace's General and
// People pages (delete workspace, invite link).
//
// The main server auto-enrolls members. A separate fixture uses personal onboarding.
import { spawn } from "node:child_process";
import path from "node:path";
import type { Browser, Locator, Page } from "@playwright/test";
import { test, expect, signIn, uniq, watchErrors, pageErrors, apiPage, treeItem, DEMO_URL } from "./fixtures";
import { e2eDbName, e2eDbUrl, resetDatabase, withDb } from "./pg";
import { api, cell, makeDb, openDb, rowsOf } from "./dbHelpers";

const E2E = Number(process.env.E2E_PORT ?? 3100);
// Tracing in WebKit with several people's pages open makes each step take seconds.
if (process.env.E2E_BROWSER === "webkit") test.use({ trace: "off" });

// A 2x2 PNG (red, green, blue, white).
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP4z8Dwn4GBgYHhPwMDAwAZ8wP9wHCMyQAAAABJRU5ErkJggg==",
  "base64",
);

async function openSettings(page: Page, tab?: string): Promise<Locator> {
  await page.locator(".lit-sidebar .lit-workspace").click();
  await page.locator(".lit-ws-menu").getByRole("button", { name: "Settings" }).click();
  const settings = page.locator(".lit-ws-settings");
  await expect(settings).toBeVisible();
  if (tab) await navTab(settings, tab).click();
  return settings;
}

const navTab = (settings: Locator, name: string) => settings.locator(".lit-ws-nav").getByRole("tab", { name, exact: true });
const row = (settings: Locator, id: string) => settings.locator(`.lit-set-row[data-setting="${id}"]`);
const toast = (page: Page, text: string | RegExp) => page.locator(".lit-toast", { hasText: text });
const mySettings = async (page: Page) => (await page.request.get("/api/settings")).json();

test.describe("settings", () => {

  test("Account: a preferred name shows everywhere at once and survives the next sign-in", async ({ browser }) => {
    const a = await signIn(browser, uniq("Namer"));
    const b = await signIn(browser, uniq("Watcher"));
    const me = (await (await a.request.get("/auth/me")).json()).user;
    const next = uniq("Renamed");

    // Someone else has the People list open.
    const theirs = await openSettings(b, "People");
    const mineThere = theirs.locator(`.lit-ws-member[data-user-id="${me.id}"]`);
    await expect(mineThere).toContainText(me.name);

    const settings = await openSettings(a, me.name);
    await expect(row(settings, "email")).toContainText(me.email);
    const input = settings.locator("input[name=preferred-name]");
    await expect(input).toHaveValue(me.name);
    await input.fill(next);
    await input.press("Enter");
    await expect(navTab(settings, next)).toBeVisible();
    await expect(mineThere).toContainText(next);
    await a.keyboard.press("Escape");
    await a.locator(".lit-sidebar .lit-workspace").click();
    await expect(a.locator(".lit-account-user")).toContainText(next);
    await a.keyboard.press("Escape");

    // An empty name is not saved.
    expect((await a.request.patch("/api/account", { data: { name: "   " } })).status()).toBe(400);
    // Signing in again (the provider sends the old name) keeps the preferred one.
    const again = await a.request.post("/auth/dev", { data: { email: me.email, name: me.name } });
    expect((await again.json()).user.name).toBe(next);
    expect((await (await a.request.get("/auth/me")).json()).user.name).toBe(next);
    expect(pageErrors(a)).toEqual([]);
    expect(pageErrors(b)).toEqual([]);
    await a.context().close();
    await b.context().close();
  });

  test("Account: a photo with transparency keeps it, and overlapping avatars stay solid", async ({ browser }) => {
    const a = await signIn(browser, uniq("Cutout"));
    const me = (await (await a.request.get("/auth/me")).json()).user;
    // A filled circle on a transparent square, like a cutout character.
    const cutout = Buffer.from((await a.evaluate(() => {
      const c = document.createElement("canvas");
      c.width = c.height = 64;
      const ctx = c.getContext("2d")!;
      ctx.fillStyle = "#c0392b";
      ctx.beginPath();
      ctx.arc(32, 32, 20, 0, Math.PI * 2);
      ctx.fill();
      return c.toDataURL("image/png");
    })).split(",")[1], "base64");
    const settings = await openSettings(a, me.name);
    await settings.locator("input[name=photo]").setInputFiles({ name: "cutout.png", mimeType: "image/png", buffer: cutout });
    const img = settings.locator(".lit-set-photo-btn img");
    await expect(img).toHaveAttribute("src", new RegExp(`^/api/avatars/${me.id}\\?v=`));
    const src = (await img.getAttribute("src"))!;
    // Not flattened onto white: WebP, or PNG where the browser can't make WebP.
    expect(["image/webp", "image/png"]).toContain((await a.request.get(src)).headers()["content-type"]);
    const alpha = await img.evaluate(async (el: HTMLImageElement) => {
      await el.decode();
      const c = document.createElement("canvas");
      c.width = c.height = el.naturalWidth;
      const ctx = c.getContext("2d")!;
      ctx.drawImage(el, 0, 0);
      const at = (x: number, y: number) => ctx.getImageData(x, y, 1, 1).data[3];
      return { corner: at(2, 2), middle: at(el.naturalWidth / 2, el.naturalWidth / 2) };
    });
    expect(alpha.corner).toBe(0);
    expect(alpha.middle).toBe(255);
    await a.keyboard.press("Escape");

    // In the stack of people viewing a page, the avatar sits on a solid backdrop.
    const b = await signIn(browser, uniq("Viewer"));
    const { id } = await (await a.request.post("/api/pages", { data: { title: uniq("Shared"), isPrivate: false } })).json();
    await a.goto(`/p/${id}`);
    await b.goto(`/p/${id}`);
    const mine = b.locator(".lit-presence-avatar").filter({ has: b.locator(`img[src="${src}"]`) });
    await expect(mine).toBeVisible();
    expect(await mine.evaluate((el) => getComputedStyle(el).backgroundColor)).not.toMatch(/^(transparent|rgba\(0, 0, 0, 0\))$/);
    expect(pageErrors(a)).toEqual([]);
    await a.context().close();
    await b.context().close();
  });

  test("Account: a photo is uploaded, shown to others, kept on sign-in, and can be removed", async ({ browser }) => {
    const a = await signIn(browser, uniq("Photo"));
    const b = await signIn(browser, uniq("Viewer"));
    const me = (await (await a.request.get("/auth/me")).json()).user;
    const settings = await openSettings(a, me.name);
    await expect(settings.getByRole("button", { name: "Add photo" }).first()).toBeVisible();
    await settings.locator("input[name=photo]").setInputFiles({ name: "me.png", mimeType: "image/png", buffer: PNG });
    const img = settings.locator(".lit-set-photo-btn img");
    await expect(img).toHaveAttribute("src", new RegExp(`^/api/avatars/${me.id}\\?v=`));
    await expect(settings.locator(".lit-set-nav-avatar img")).toBeVisible();
    const src = (await img.getAttribute("src"))!;
    // It is a real image that the browser drew, served to other signed-in people.
    expect(await img.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth)).toBe(256);
    const got = await b.request.get(src);
    expect(got.status()).toBe(200);
    expect(got.headers()["content-type"]).toBe("image/jpeg");
    const theirs = await openSettings(b, "People");
    await expect(theirs.locator(`.lit-ws-member[data-user-id="${me.id}"] img`)).toHaveAttribute("src", src);

    const avatar = theirs.locator(`.lit-ws-member[data-user-id="${me.id}"] .lit-person-avatar`);
    await avatar.locator("img").dispatchEvent("error");
    await expect(avatar).toHaveText(me.name[0].toUpperCase());

    // Not an image, or too large: refused.
    expect((await a.request.post("/api/account/photo", { data: { image: "data:image/png;base64,aGVsbG8=" } })).status()).toBe(400);
    expect((await a.request.post("/api/account/photo", { data: { image: "data:text/html;base64,PGI+" } })).status()).toBe(400);
    const big = Buffer.concat([PNG.subarray(0, 8), Buffer.alloc(300 * 1024)]).toString("base64");
    expect((await a.request.post("/api/account/photo", { data: { image: `data:image/png;base64,${big}` } })).status()).toBe(413);
    // Nobody without a session gets a photo.
    expect((await fetch(`http://localhost:${E2E}${src}`)).status).toBe(401);

    // The next sign-in keeps the photo and closes the old session's settings.
    await a.goto("about:blank");
    expect((await (await a.request.post("/auth/dev", { data: { email: me.email, name: me.name } })).json()).user.avatar).toBe(src);

    await a.goto("/");
    await openSettings(a, me.name);
    await expect(img).toHaveAttribute("src", src);
    await settings.getByRole("button", { name: "Remove" }).click();
    await expect(img).toHaveCount(0);
    await expect(settings.locator(".lit-set-photo-btn")).toHaveText(me.name[0].toUpperCase());
    expect((await b.request.get(src)).status()).toBe(404);
    expect(pageErrors(a)).toEqual([]);
    await a.context().close();
    await b.context().close();
  });

  test("Account: Log out of all devices ends every other session and keeps this one live", async ({ browser }) => {
    const name = uniq("Devices");
    const here = await signIn(browser, name);
    const there = await signIn(browser, name);
    const settings = await openSettings(here, name);
    await expect(row(settings, "logout-all")).toContainText("Log out of all other active sessions on other devices besides this one.");
    await row(settings, "logout-all").getByRole("button", { name: "Log out of all devices" }).click();
    await expect(toast(here, "Logged out of 1 other session")).toBeVisible();
    // The other device is back at the sign-in screen and its session is dead.
    await expect(there.locator(".lit-login")).toBeVisible();
    expect((await there.request.get("/api/bootstrap")).status()).toBe(401);
    // This one still works, live updates included.
    await here.keyboard.press("Escape");
    const p = await apiPage(here, { title: uniq("Still live") });
    await expect(treeItem(here, p.title)).toBeVisible();
    await openSettings(here, name);
    await row(settings, "logout-all").getByRole("button").click();
    await expect(toast(here, "No other devices were logged in")).toBeVisible();
    expect(pageErrors(here)).toEqual([]);
    await here.context().close();
    await there.context().close();
  });

  test("accent color: Blue by default, each swatch sets its color, kept after a reload, readable in dark mode", async ({ user: page }) => {
    const root = page.locator("html");
    // The color a theme variable renders as (the build may shorten how it is written).
    const accent = (name: string) => page.evaluate((n) => {
      const probe = document.body.appendChild(document.createElement("i"));
      probe.style.color = `var(${n})`;
      const color = getComputedStyle(probe).color;
      probe.remove();
      return color;
    }, name);
    const settings = await openSettings(page, "Preferences");
    const picker = row(settings, "accent").getByRole("radiogroup", { name: "Accent color" });
    await expect(picker.getByRole("radio", { checked: true })).toHaveAccessibleName("Blue");
    await expect(root).not.toHaveAttribute("data-accent");
    expect(await accent("--lit-accent")).toBe("rgb(39, 131, 222)");
    // Every swatch shows the color it applies.
    for (const swatch of await picker.getByRole("radio").all()) {
      await swatch.click();
      await expect(swatch).toHaveAttribute("aria-checked", "true");
      const shown = await swatch.evaluate((el) => getComputedStyle(el).backgroundColor);
      expect(await accent("--lit-accent"), await swatch.getAttribute("aria-label") ?? "").toBe(shown);
    }
    // Arrow keys move through the group and wrap around (Graphite is last, Blue first).
    await expect(root).toHaveAttribute("data-accent", "graphite");
    await picker.getByRole("radio", { name: "Graphite" }).press("ArrowRight");
    await expect(picker.getByRole("radio", { name: "Blue" })).toBeFocused();
    await expect(root).not.toHaveAttribute("data-accent");
    await picker.getByRole("radio", { name: "Blue" }).press("ArrowLeft");
    await expect(root).toHaveAttribute("data-accent", "graphite");
    // Kept on this device, and set before the app draws.
    await page.reload();
    await expect(root).toHaveAttribute("data-accent", "graphite");
    expect(await accent("--lit-on-accent")).toBe("rgb(255, 255, 255)");
    // Dark mode: a graphite accent turns light, with dark text on it.
    await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
    expect(await accent("--lit-accent")).toBe("rgb(176, 177, 181)");
    expect(await accent("--lit-on-accent")).toBe("rgb(28, 28, 30)");
    // The chosen swatch keeps its ring in dark mode.
    const again = row(await openSettings(page, "Preferences"), "accent");
    await expect(again.getByRole("radio", { name: "Graphite" })).toHaveCSS("box-shadow", /0px 0px 0px 4px/);
    await page.evaluate(() => localStorage.removeItem("lit:accent"));
  });

  test("personal formats follow the viewer, preserve explicit fields and handle comma decimals", async ({ browser }) => {
    const a = await signIn(browser, uniq("Preferences"));
    const b = await signIn(browser, uniq("Default"));
    try {
      const db = await makeDb(a, { rows: 1 });
      await api(a, "PATCH", `pages/${db.rows[0].id}`, { props: { estimate: 1234.5, due: { start: "2037-12-31" } } });
      await openDb(a, db);
      const settings = await openSettings(a, "Preferences");
      for (const [id, label] of [["date-format", "31/12/2026"], ["number-format", "1 234,56"]]) {
        await row(settings, id).locator(".lit-set-dropdown").click();
        await a.getByRole("menuitemradio", { name: label, exact: true }).click();
      }
      await a.keyboard.press("Escape");
      await expect.poll(() => mySettings(a)).toMatchObject({ dateFormat: "dmy", numberStyle: "spaces" });
      const cost = cell(a, "Alpha task", "estimate");
      await expect(cost).toHaveText("1 234,5");
      await expect(cell(a, "Alpha task", "due")).toHaveText("31/12/2037");
      await openDb(b, db);
      await expect(cell(b, "Alpha task", "estimate")).toHaveText("1234.5");
      await expect(cell(b, "Alpha task", "due")).toHaveText("December 31, 2037");
      await a.reload();
      await expect(cost).toHaveText("1 234,5");
      await cost.click();
      const edit = a.locator(".lit-db-textarea.lit-num");
      await expect(edit).toHaveValue("1234,5");
      await edit.fill("1 000,25");
      await edit.press("Enter");
      await expect.poll(async () => (await rowsOf(a, db.id)).rows[0].props.estimate).toBe(1000.25);
      const props = (await rowsOf(a, db.id)).schema.properties;
      await api(a, "PATCH", `databases/${db.id}`, { properties: props.map(p =>
        p.id === "estimate" ? { ...p, numberFormat: "shekel" } : p.id === "due" ? { ...p, dateFormat: "ymd" } : p) });
      await expect(cost).toHaveText("₪1,000.25");
      await expect(cell(a, "Alpha task", "due")).toHaveText("2037/12/31");
      const note = await api(a, "POST", "agent/pages", { title: uniq("Hebrew"), blocks: [
        { type: "toc" },
        { type: "heading", content: ["תאריך ", { type: "dateMention", props: { date: "2037-12-31" } }] },
      ] });
      await a.goto(`/p/${note.id}`);
      await expect(a.locator(".lit-toc-item")).toHaveText("תאריך @31/12/2037");
      await expect(a.locator(".lit-toc-item")).toHaveCSS("direction", "rtl");
      expect((await a.request.put("/api/settings", { data: { numberStyle: "invalid" } })).status()).toBe(400);
      expect((await a.request.put("/api/settings", { data: { dateFormat: "invalid" } })).status()).toBe(400);
      await api(a, "PUT", "settings", { dateFormat: null, numberStyle: null });
      await expect(a.locator(".lit-toc-item")).toHaveText("תאריך @December 31, 2037");
    } finally {
      await a.context().close();
      await b.context().close();
    }
  });

  test("Notifications only shows working Inbox switches and respects muted kinds", async ({ browser }) => {
    const a = await signIn(browser, uniq("Sharer"));
    const b = await signIn(browser, uniq("Quiet"));
    const bob = (await (await b.request.get("/auth/me")).json()).user;
    const share = async (title: string) => {
      const p = await apiPage(a, { title, isPrivate: true });
      const r = await a.request.patch(`/api/pages/${p.id}/sharing/people`, { data: { type: "user", id: bob.id, level: "view" } });
      expect(r.ok(), await r.text()).toBeTruthy();
      return p;
    };
    const inboxTitles = async () => ((await (await b.request.get("/api/inbox")).json()).items as { page: { title: string } }[]).map((i) => i.page.title);

    const settings = await openSettings(b, "Notifications");
    // Push notifications for this browser come first (push.spec.ts), then the Inbox switches.
    const sections = settings.locator(".lit-ws-section");
    await expect(sections.first().locator(".lit-set-row-label")).toHaveText(["Push notifications"]);
    await expect(sections.nth(1).locator(".lit-set-row-label")).toHaveText(["Mentions", "Comments and replies", "Assignments", "Page invites"]);
    const invites = row(settings, "notify-invites").getByRole("switch");
    await expect(invites).toHaveAttribute("aria-checked", "true");
    await invites.click();
    await expect(invites).toHaveAttribute("aria-checked", "false");
    await expect.poll(async () => (await mySettings(b)).notifications?.invites).toBe(false);

    const muted = await share(uniq("Muted invite"));
    await invites.click();
    await expect.poll(async () => (await mySettings(b)).notifications?.invites).toBe(true);
    const heard = await share(uniq("Heard invite"));
    // Events are handled in order: once the second invite is in the Inbox, the first would be too.
    await expect.poll(inboxTitles).toContain(heard.title);
    expect(await inboxTitles()).not.toContain(muted.title);

    await expect(settings.getByText("Email notifications")).toHaveCount(0);
    await expect(sections.nth(1).getByRole("switch")).toHaveCount(4);
    // Unknown kinds are refused.
    expect((await b.request.put("/api/settings", { data: { notifications: { everything: false } } })).status()).toBe(400);
    expect(pageErrors(b)).toEqual([]);
    await a.context().close();
    await b.context().close();
  });

  test("Account: Delete my account asks for the email, removes the person and their private pages, keeps shared work", async ({ browser }) => {
    const keeper = await signIn(browser, uniq("Keeper"));
    const page = await signIn(browser, uniq("Doomed"));
    const me = (await (await page.request.get("/auth/me")).json()).user;
    const other = (await (await keeper.request.get("/auth/me")).json()).user;
    const secret = await apiPage(page, { title: uniq("Only mine"), isPrivate: true });
    const child = await apiPage(page, { title: uniq("Only mine child"), parentId: secret.id });
    const shared = await apiPage(page, { title: uniq("Mine but shared"), isPrivate: true });
    expect((await page.request.patch(`/api/pages/${shared.id}/sharing/people`, { data: { type: "user", id: other.id, level: "edit" } })).ok()).toBeTruthy();
    const team = await apiPage(page, { title: uniq("Team page") });

    // The wrong confirmation, or a token, deletes nothing.
    expect((await page.request.delete("/api/account", { data: { confirm: "someone@else" } })).status()).toBe(400);
    const token = (await (await page.request.post("/api/tokens", { data: { name: "t" } })).json()).token as string;
    const viaToken = await fetch(`http://localhost:${E2E}/api/account`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ confirm: me.email }),
    });
    expect(viaToken.status).toBe(403);

    const settings = await openSettings(page, me.name);
    await row(settings, "delete-account").getByRole("button", { name: "Delete my account" }).click();
    const dialog = page.getByRole("alertdialog", { name: "Delete your entire account permanently?" });
    await expect(dialog).toContainText("Please type in your email to confirm.");
    const confirm = dialog.getByRole("button", { name: "Permanently delete account" });
    await expect(confirm).toBeDisabled();
    // Escape closes the confirmation only.
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(settings).toBeVisible();
    await row(settings, "delete-account").getByRole("button").click();
    await dialog.locator("input[name=confirm]").fill("not my email");
    await expect(confirm).toBeDisabled();
    await dialog.locator("input[name=confirm]").fill(me.email);
    await confirm.click();
    await expect(page.locator(".lit-login")).toBeVisible();
    expect((await (await page.request.get("/auth/me")).json()).user).toBeNull();
    // The token died with the account.
    expect((await fetch(`http://localhost:${E2E}/api/bootstrap`, { headers: { authorization: `Bearer ${token}` } })).status).toBe(401);

    const left = await withDb(e2eDbName(E2E), async (c) => ({
      users: (await c.query("SELECT 1 FROM users WHERE id = $1", [me.id])).rowCount,
      pages: (await c.query("SELECT id FROM pages WHERE id = ANY($1::text[])", [[secret.id, child.id, shared.id, team.id]])).rows.map((r) => r.id as string).sort(),
      perms: (await c.query("SELECT 1 FROM page_permissions WHERE principal_type = 'user' AND principal_id = $1", [me.id])).rowCount,
      members: (await c.query("SELECT 1 FROM workspace_members WHERE user_id = $1", [me.id])).rowCount,
    }));
    expect(left).toEqual({ users: 0, pages: [shared.id, team.id].sort(), perms: 0, members: 0 });
    // The others keep what was shared with them, and no longer see the person.
    expect((await keeper.request.get(`/api/pages/${shared.id}`)).status()).toBe(200);
    expect((await keeper.request.get(`/api/pages/${team.id}`)).status()).toBe(200);
    expect(((await (await keeper.request.get("/api/users")).json()) as { id: string }[]).some((u) => u.id === me.id)).toBe(false);
    // The same email can sign up again, as a new person.
    const back = (await (await page.request.post("/auth/dev", { data: { email: me.email } })).json()).user;
    expect(back.id).not.toBe(me.id);
    expect(pageErrors(keeper)).toEqual([]);
    await page.context().close();
    await keeper.context().close();
  });

  test("a shared enrollment workspace is protected, and only owners can manage its invite link", async ({ user: page }) => {
    const { workspace: ws, role } = await (await page.request.get("/api/bootstrap")).json();
    expect((await page.request.delete(`/api/workspaces/${ws.id}`, { data: { confirm: ws.name } })).status()).toBe(403);
    expect((await page.request.get(`/api/workspaces/${ws.id}/invite-link`)).status()).toBe(role === "owner" ? 200 : 403);
    expect((await page.request.get("/auth/join/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA")).status()).toBe(404);
    const settings = await openSettings(page);
    await expect(settings.getByRole("button", { name: "Delete entire workspace" })).toHaveCount(0);
    await navTab(settings, "People").click();
    await expect(settings.locator(".lit-ws-people-tab")).toHaveCount(2);
    await expect(row(settings, "invite-link")).toHaveCount(role === "owner" ? 1 : 0);
    await page.keyboard.press("Escape");
  });

  test("without uploads (the public demo), there is no photo upload", async ({ browser }) => {
    const context = await browser.newContext({ baseURL: DEMO_URL, viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    watchErrors(page);
    await page.goto("/");
    await expect(page.locator(".lit-sidebar")).toBeVisible();
    const me = (await (await page.request.get("/auth/me")).json()).user;
    expect((await page.request.post("/api/account/photo", { data: { image: `data:image/png;base64,${PNG.toString("base64")}` } })).status()).toBe(403);
    const settings = await openSettings(page, me.name);
    await expect(settings.locator("input[name=preferred-name]")).toBeVisible();
    await expect(settings.locator(".lit-set-photo-add")).toHaveCount(0);
    await expect(settings.locator(".lit-set-photo-btn")).toBeDisabled();
    expect(pageErrors(page)).toEqual([]);
    await context.close();
  });
});

// ---------------------------------------------------------------------------
// A server with personal workspaces.

const MULTI_PORT = E2E + 6;
const M = `http://localhost:${MULTI_PORT}`;

type Person = { page: Page; me: { id: string; name: string; email: string }; ws: string };

async function acceptInvitation(p: Person, workspaceId: string) {
  const list = await (await p.page.request.get("/api/workspace-invitations")).json();
  const invitation = list.find((i: { workspaceId: string }) => i.workspaceId === workspaceId);
  expect(invitation).toBeDefined();
  expect((await p.page.request.post(`/api/workspace-invitations/${invitation.id}`, { data: { action: "accept" } })).ok()).toBeTruthy();
}

test.describe("settings across workspaces", () => {
  test.describe.configure({ mode: "serial" });
  test.use({ keepPages: true });

  let stop: () => Promise<void> = async () => {};
  const opened: Page[] = [];

  test.beforeAll(async () => {
    await resetDatabase(e2eDbName(MULTI_PORT));
    const run = path.resolve(`e2e-runs/${E2E}`);
    const out: string[] = [];
    const proc = spawn(process.execPath, ["--import", "tsx", "server/index.ts"], {
      env: {
        ...process.env,
        PORT: String(MULTI_PORT),
        DATA_DIR: path.join(run, "settings-multi"),
        DATABASE_URL: e2eDbUrl(MULTI_PORT),
        DIST_DIR: path.join(run, "dist"),
        PUBLIC_URL: M,
        AUTO_JOIN_WORKSPACE: "",
        TRUST_PROXY: "",
        AGENT_RATE_LIMIT: "",
        DEMO_MODE: "",
        DEV_LOGIN: "true",
        ALLOWED_EMAILS: "",
        SAMPLE_CONTENT: "",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    proc.stdout!.on("data", (d) => out.push(String(d)));
    proc.stderr!.on("data", (d) => out.push(String(d)));
    let exited = false;
    proc.on("exit", () => (exited = true));
    stop = async () => {
      if (exited) return;
      const done = new Promise((r) => proc.once("exit", r));
      proc.kill("SIGTERM");
      await done;
    };
    const deadline = Date.now() + 30_000;
    for (;;) {
      if (exited) throw new Error(`server exited:\n${out.join("")}`);
      try {
        if ((await fetch(`${M}/auth/config`)).ok) break;
      } catch {}
      if (Date.now() > deadline) throw new Error(`server did not start:\n${out.join("")}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  });

  test.afterAll(async () => {
    for (const p of opened) await p.context().close().catch(() => {});
    await stop();
  });

  async function person(browser: Browser, name: string): Promise<Person> {
    const context = await browser.newContext({ baseURL: M, viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    watchErrors(page);
    opened.push(page);
    const res = await page.request.post("/auth/dev", { data: { name } });
    expect(res.ok(), await res.text()).toBeTruthy();
    const me = (await res.json()).user;
    const boot = await page.request.get("/api/bootstrap");
    expect(boot.ok(), await boot.text()).toBeTruthy();
    const ws = (await boot.json()).workspace.id as string;
    return { page, me, ws };
  }
  const open = async (p: Person) => {
    await p.page.goto("/");
    await expect(p.page.locator(".lit-sidebar")).toBeVisible();
  };
  const wsName = (p: Person) => p.page.locator(".lit-sidebar .lit-workspace-name");
  const inWs = (ws: string) => ({ headers: { "X-Workspace": ws } });
  const myWorkspaces = async (p: Person) => (await (await p.page.request.get("/api/workspaces")).json()) as { id: string; name: string; role: string }[];

  let ada: Person;
  let ben: Person;

  test("People: confirm owner invitations before sign-up and grant ownership only on acceptance", async ({ browser }) => {
    const sender = await person(browser, "Robin Founder");
    await open(sender);
    const settings = await openSettings(sender.page, "People");
    const input = settings.getByLabel("Emails to invite");
    const role = settings.locator(".lit-ws-invite-role");
    const email = "sam.partner@local";
    const base = `/api/workspaces/${sender.ws}`;
    await input.fill(`${email}, second@local`);
    await role.click();
    await sender.page.locator(".lit-ws-role-menu").getByText("Workspace owner", { exact: true }).click();
    await settings.getByRole("button", { name: "Invite", exact: true }).click();
    const confirm = sender.page.getByRole("alertdialog");
    await expect(confirm).toContainText(`${email}, second@local`);
    await expect(confirm).toContainText("Robin's Literacy");
    await expect(confirm).toContainText("remove other owners, including you, and delete the workspace");
    await expect(confirm.getByRole("button", { name: "Cancel" })).toBeFocused();
    await sender.page.keyboard.press("Escape");
    await expect(input).toBeFocused();
    expect((await (await sender.page.request.get(base + "/members")).json()).invites).toEqual([]);

    await input.fill(email);
    await input.press("Enter");
    await confirm.getByRole("button", { name: "Invite as owner", exact: true }).click();
    await expect(settings.locator(".lit-ws-invite")).toContainText("Workspace owner");
    await expect(role).toHaveText("Member");
    const recipient = await person(browser, "Sam Partner");
    await open(recipient);
    expect(await myWorkspaces(recipient)).toHaveLength(1);
    expect((await recipient.page.request.get(base + "/members")).status()).toBe(404);
    await recipient.page.locator(".lit-inbox-btn").click();
    const card = recipient.page.locator(".lit-workspace-invitation");
    await expect(card).toContainText("as a workspace owner");
    await card.getByRole("button", { name: "Accept" }).click();
    await expect(card).toHaveCount(0);
    await expect(settings.locator(`.lit-ws-member[data-user-id="${recipient.me.id}"]`)).toContainText("Workspace owner");
    expect((await (await recipient.page.request.get(base + "/members")).json()).canManage).toBe(true);
    expect((await myWorkspaces(sender)).map(w => w.id)).toEqual([sender.ws]);
    expect(pageErrors(sender.page)).toEqual([]);
    expect(pageErrors(recipient.page)).toEqual([]);
  });

  test("General: Delete entire workspace needs the name typed; everyone loses it at once", async ({ browser }) => {
    ada = await person(browser, "Ada Settings");
    ben = await person(browser, "Ben Settings");
    const made = await ada.page.request.post("/api/workspaces", { data: { name: "Doomed Space" } });
    expect(made.ok(), await made.text()).toBeTruthy();
    const doomed = (await made.json()).id as string;
    expect((await ada.page.request.post(`/api/workspaces/${doomed}/invites`, { ...inWs(doomed), data: { emails: [ben.me.email], role: "member" } })).ok()).toBeTruthy();
    await acceptInvitation(ben, doomed);
    const pg = await (await ada.page.request.post("/api/pages", { ...inWs(doomed), data: { title: "Doomed page" } })).json();
    expect((await myWorkspaces(ben)).map((w) => w.name)).toContain("Doomed Space");

    // Members can't; the wrong name doesn't.
    expect((await ben.page.request.delete(`/api/workspaces/${doomed}`, { ...inWs(doomed), data: { confirm: "Doomed Space" } })).status()).toBe(403);
    expect((await ada.page.request.delete(`/api/workspaces/${doomed}`, { ...inWs(doomed), data: { confirm: "doomed" } })).status()).toBe(400);

    // Ben has it open.
    await open(ben);
    await ben.page.locator(".lit-sidebar .lit-workspace").click();
    await ben.page.locator(`.lit-ws-item[data-workspace-id="${doomed}"]`).click();
    await expect(wsName(ben)).toHaveText("Doomed Space");

    await open(ada);
    await expect(wsName(ada)).toHaveText("Doomed Space"); // the last one she used
    const settings = await openSettings(ada.page);
    await settings.getByRole("button", { name: "Delete entire workspace" }).click();
    const dialog = ada.page.getByRole("alertdialog", { name: "Delete this entire workspace permanently?" });
    await expect(dialog).toContainText("Please type in the name of the workspace, Doomed Space, to confirm.");
    const confirm = dialog.getByRole("button", { name: "Permanently delete workspace" });
    await expect(confirm).toBeDisabled();
    await dialog.locator("input[name=confirm]").fill("Doomed Space");
    await confirm.click();
    await expect(toast(ada.page, "Doomed Space was deleted")).toBeVisible();
    await expect(settings).toHaveCount(0);
    await expect(wsName(ada)).toHaveText("Ada's Literacy");
    // Ben falls back to his own workspace.
    await expect(wsName(ben)).toHaveText("Ben's Literacy");
    expect((await myWorkspaces(ben)).map((w) => w.name)).toEqual(["Ben's Literacy"]);
    expect((await ada.page.request.get(`/api/pages/${pg.id}`)).status()).toBe(404);
    expect((await ada.page.request.get("/api/tree", inWs(doomed))).status()).toBe(403);
    const rows = await withDb(e2eDbName(MULTI_PORT), async (c) => (await c.query("SELECT 1 FROM pages WHERE workspace_id = $1", [doomed])).rowCount);
    expect(rows).toBe(0);
    expect(pageErrors(ada.page)).toEqual([]);
  });

  test("People: invite link joins people as members; turning it off kills the old link", async ({ browser }) => {
    await open(ada);
    const settings = await openSettings(ada.page, "People");
    const link = row(settings, "invite-link");
    await expect(link).toContainText("Invite link to add members");
    const toggle = link.getByRole("switch", { name: "Invite link" });
    await expect(toggle).toHaveAttribute("aria-checked", "false");
    await expect(link.getByRole("button", { name: "Copy link" })).toHaveCount(0);
    await toggle.click();
    await expect(link.getByRole("button", { name: "Copy link" })).toBeVisible();
    const field = settings.getByLabel("Invite link", { exact: true }).and(settings.locator("input"));
    await expect(field).toHaveValue(new RegExp(`^${M}/auth/join/[A-Za-z0-9_-]{32}$`));
    const url = await field.inputValue();
    // Only owners see it.
    expect((await ben.page.request.get(`/api/workspaces/${ada.ws}/invite-link`)).status()).toBe(404);

    // Ben is signed in: the link shows a page with one button; pressing it makes him a member.
    await ben.page.goto(url);
    await expect(ben.page.getByRole("heading", { name: "Join Ada's Literacy" })).toBeVisible();
    expect((await myWorkspaces(ben)).some((w) => w.id === ada.ws)).toBe(false); // opening the link joins nobody
    await ben.page.getByRole("button", { name: "Join workspace" }).click();
    await expect(wsName(ben)).toHaveText("Ada's Literacy");
    expect((await myWorkspaces(ben)).find((w) => w.id === ada.ws)?.role).toBe("member");
    // Ada's open list shows him.
    await expect(settings.locator(`.lit-ws-member[data-user-id="${ben.me.id}"]`)).toBeVisible();

    // A request from elsewhere (no Origin of ours) joins nobody.
    const cy = await person(browser, "Cy Settings");
    const cookie = (await cy.page.context().cookies()).map((c) => `${c.name}=${c.value}`).join("; ");
    expect((await fetch(url, { method: "POST", headers: { cookie, origin: "https://evil.example" } })).status).toBe(403);
    expect((await fetch(url, { method: "POST", headers: { cookie } })).status).toBe(403);
    expect((await myWorkspaces(cy)).some((w) => w.id === ada.ws)).toBe(false);

    // Someone new: "Sign in to join", then the sign-in that follows joins them.
    const context = await browser.newContext({ baseURL: M, viewport: { width: 1440, height: 900 } });
    const fresh = await context.newPage();
    watchErrors(fresh);
    opened.push(fresh);
    await fresh.goto(url);
    await fresh.getByRole("button", { name: "Sign in to join" }).click();
    await expect(fresh.locator(".lit-login")).toBeVisible();
    await fresh.locator(".lit-login-dev input").fill("Dee Linker");
    await fresh.locator(".lit-login-dev").getByRole("button", { name: "Continue" }).click();
    await expect(fresh.locator(".lit-sidebar .lit-workspace-name")).toHaveText("Ada's Literacy");
    const dee = (await (await fresh.request.get("/api/workspaces")).json()) as { id: string; role: string }[];
    expect(dee.find((w) => w.id === ada.ws)?.role).toBe("member");

    // Off: the old link is dead. On again: a new link.
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-checked", "false");
    await cy.page.goto(url);
    await expect(cy.page.getByRole("heading", { name: "This invite link is no longer valid" })).toBeVisible();
    await toggle.click();
    await expect(field).toHaveValue(/\/auth\/join\//);
    expect(await field.inputValue()).not.toBe(url);

    // Someone an owner removed stays out, link or not.
    const next = await field.inputValue();
    expect((await ada.page.request.delete(`/api/workspaces/${ada.ws}/members/${ben.me.id}`)).ok()).toBeTruthy();
    await ben.page.goto(next);
    await ben.page.getByRole("button", { name: "Join workspace" }).click();
    await expect(ben.page.getByRole("heading", { name: "You can't join this workspace" })).toBeVisible();
    expect((await myWorkspaces(ben)).some((w) => w.id === ada.ws)).toBe(false);
    await ada.page.keyboard.press("Escape");
    expect(pageErrors(ada.page)).toEqual([]);
  });

  test("Delete my account: refused for the only owner of a shared workspace; a workspace of one goes with the account", async ({ browser }) => {
    const eve = await person(browser, "Eve Settings");
    const made = await (await eve.page.request.post("/api/workspaces", { data: { name: "Eve Team" } })).json();
    const team = made.id as string;
    expect((await eve.page.request.post(`/api/workspaces/${team}/invites`, { ...inWs(team), data: { emails: [ben.me.email], role: "member" } })).ok()).toBeTruthy();
    await acceptInvitation(ben, team);

    // In the dialog: the reason shows, and nothing is deleted.
    await eve.page.goto("/");
    await expect(eve.page.locator(".lit-sidebar")).toBeVisible();
    const settings = await openSettings(eve.page, eve.me.name);
    await row(settings, "delete-account").getByRole("button").click();
    const dialog = eve.page.getByRole("alertdialog");
    await dialog.locator("input[name=confirm]").fill(eve.me.email);
    await dialog.getByRole("button", { name: "Permanently delete account" }).click();
    await expect(dialog.getByRole("alert")).toHaveText("You are the only owner of Eve Team. Make someone else an owner first.");
    expect((await myWorkspaces(eve)).map((w) => w.name).sort()).toEqual(["Eve Team", "Eve's Literacy"]);

    // Ben becomes an owner: now it goes through.
    expect((await eve.page.request.patch(`/api/workspaces/${team}/members/${ben.me.id}`, { ...inWs(team), data: { role: "owner" } })).ok()).toBeTruthy();
    await dialog.getByRole("button", { name: "Permanently delete account" }).click();
    await expect(eve.page.locator(".lit-login")).toBeVisible();
    const left = await withDb(e2eDbName(MULTI_PORT), async (c) => ({
      user: (await c.query("SELECT 1 FROM users WHERE id = $1", [eve.me.id])).rowCount,
      own: (await c.query("SELECT 1 FROM workspaces WHERE id = $1", [eve.ws])).rowCount,
      team: (await c.query("SELECT role FROM workspace_members WHERE workspace_id = $1", [team])).rows.map((r) => r.role),
    }));
    expect(left).toEqual({ user: 0, own: 0, team: ["owner"] });
    expect((await myWorkspaces(ben)).find((w) => w.id === team)?.role).toBe("owner");
  });
});
