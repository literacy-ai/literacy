// The default server creates personal workspaces. Other fixtures test shared
// enrollment, enrollment changes and strict access lists with the same workspace APIs.
// Ada and Ben are strangers with a workspace each. Cleo is invited
// to Ada's workspace as a member before she has an account; Dan, who has one, as a guest.
// Each kind of data is checked in the UI and by direct calls by id: REST with the session,
// API tokens, OAuth, MCP, the /events socket and /collab.
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Browser, Page } from "@playwright/test";
import WebSocket from "ws";
import { pageRoute, test, expect, watchErrors, pageErrors, treeItem, modKey, editor, grantClipboard } from "./fixtures";
import { yConnect, yText } from "./yclient";
import { e2eDbName, e2eDbUrl, resetDatabase } from "./pg";

const E2E = Number(process.env.E2E_PORT ?? 3100);
const RUN = path.resolve(`e2e-runs/${E2E}`);
const DIST = path.join(RUN, "dist");
const MULTI_PORT = E2E + 3;
const ENROLL_PORT = E2E + 4;
const M = `http://localhost:${MULTI_PORT}`;
const CALLBACK = "http://127.0.0.1:59998/oauth-callback";

test.describe.configure({ mode: "serial" });
// Tracing in WebKit with several people's pages open makes each step take seconds (the
// spec then times out); traces stay on in the other browsers.
if (process.env.E2E_BROWSER === "webkit") test.use({ trace: "off" });

// ---------------------------------------------------------------------------
// A server of our own

type Srv = { url: string; stop: () => Promise<void> };

/** Start a server on the database of its port. A restart on the same port keeps the data; freshData() wipes it. */
async function startServer(port: number, dataDir: string, env: Record<string, string>): Promise<Srv> {
  const url = `http://localhost:${port}`;
  const out: string[] = [];
  const proc = spawn(process.execPath, ["--import", "tsx", "server/index.ts"], {
    env: {
      ...process.env,
      PORT: String(port),
      DATA_DIR: dataDir,
      DATABASE_URL: e2eDbUrl(port),
      DIST_DIR: DIST,
      PUBLIC_URL: url,
      TRUST_PROXY: "",
      AGENT_RATE_LIMIT: "",
      DEMO_MODE: "",
      DEV_LOGIN: "true",
      ALLOWED_EMAILS: "",
      AUTO_JOIN_WORKSPACE: "",
      SAMPLE_CONTENT: "",
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  proc.stdout!.on("data", (d) => out.push(String(d)));
  proc.stderr!.on("data", (d) => out.push(String(d)));
  let exited = false;
  proc.on("exit", () => (exited = true));
  const deadline = Date.now() + 30_000;
  for (;;) {
    if (exited) throw new Error(`server exited:\n${out.join("")}`);
    try {
      if ((await fetch(`${url}/auth/config`)).ok) break;
    } catch {}
    if (Date.now() > deadline) {
      proc.kill("SIGKILL");
      throw new Error(`server did not start:\n${out.join("")}`);
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  return {
    url,
    stop: async () => {
      if (exited) return;
      const done = new Promise((r) => proc.once("exit", r));
      proc.kill("SIGTERM");
      await done;
    },
  };
}

/** Empty data for the server on this port: its data folder (uploads) and its database. */
async function freshData(port: number, dataDir: string) {
  fs.rmSync(dataDir, { recursive: true, force: true });
  await resetDatabase(e2eDbName(port));
}

// ---------------------------------------------------------------------------
// People and calls

type User = { id: string; name: string; email: string };
type Person = { name: string; page: Page; me: User; cookie: string; ws: string };
const people: Person[] = [];

/** Sign in with the dev login on `base`; `ws` is the workspace the server opens for them. */
async function person(browser: Browser, name: string, base = M, opts: { bootstrap?: boolean } = {}): Promise<Person> {
  const context = await browser.newContext({ baseURL: base, viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  watchErrors(page);
  const res = await page.request.post("/auth/dev", { data: { name } });
  expect(res.ok(), await res.text()).toBeTruthy();
  const me = (await res.json()).user as User;
  const cookie = (await context.cookies())
    .filter((c) => c.name === "lit_session")
    .map((c) => `${c.name}=${c.value}`)
    .join("; ");
  let ws = "";
  if (opts.bootstrap !== false) {
    const boot = await page.request.get("/api/bootstrap");
    if (boot.ok()) ws = (await boot.json()).workspace.id;
  }
  const p = { name, page, me, cookie, ws };
  people.push(p);
  return p;
}

async function open(p: Person, url = "/") {
  await p.page.goto(url);
  await expect(p.page.locator(".lit-sidebar")).toBeVisible();
}

type Opts = { ws?: string; data?: unknown; multipart?: Record<string, any> };

function req(p: Person, method: string, url: string, o: Opts = {}) {
  return p.page.request.fetch(url, {
    method,
    headers: o.ws ? { "x-workspace": o.ws } : {},
    data: o.data as any,
    multipart: o.multipart,
    failOnStatusCode: false,
  });
}

async function ok<T = any>(p: Person, method: string, url: string, o: Opts = {}): Promise<T> {
  const r = await req(p, method, url, o);
  expect(r.ok(), `${p.name}: ${method} ${url} -> ${r.status()} ${await r.text()}`).toBeTruthy();
  return ((r.headers()["content-type"] ?? "").includes("json") ? r.json() : r.text()) as Promise<T>;
}

const status = async (p: Person, method: string, url: string, o: Opts = {}) => (await req(p, method, url, o)).status();

async function acceptInvitation(p: Person, workspaceId: string) {
  const invitations = await ok(p, "GET", "/api/workspace-invitations");
  const invite = invitations.find((i: any) => i.workspaceId === workspaceId);
  expect(invite).toBeDefined();
  await ok(p, "POST", `/api/workspace-invitations/${invite.id}`, { data: { action: "accept" } });
}

async function bearer(token: string, method: string, url: string, body?: unknown, headers: Record<string, string> = {}, base = M) {
  const r = await fetch(base + url, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: r.status, json, text };
}

/** Call an MCP tool with a token; text is everything the tool answered. */
async function mcp(token: string, name: string, args: Record<string, unknown> = {}, base = M) {
  const r = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  expect(r.status, `mcp ${name}`).toBe(200);
  const j = await r.json();
  return { isError: !!j.result?.isError, text: ((j.result?.content ?? []) as { text?: string }[]).map((c) => c.text ?? "").join("\n") };
}

async function token(p: Person, ws: string, name = "token") {
  return (await ok(p, "POST", "/api/tokens", { ws, data: { name } })).token as string;
}

const wsName = (p: Person) => p.page.locator(".lit-sidebar .lit-workspace-name");

async function openMenu(p: Person) {
  await p.page.locator(".lit-sidebar .lit-workspace").click();
  const menu = p.page.locator(".lit-ws-menu");
  await expect(menu).toBeVisible();
  return menu;
}

async function openSettings(p: Person, tab: "Settings" | "Invite members") {
  const menu = await openMenu(p);
  await menu.getByRole("button", { name: tab }).click();
  const settings = p.page.locator(".lit-ws-settings");
  await expect(settings).toBeVisible();
  return settings;
}

/** Settings > People: show the Members or the Guests list. */
async function peopleList(settings: ReturnType<Page["locator"]>, list: "members" | "guests") {
  await settings.locator(`.lit-ws-people-tab[data-list="${list}"]`).click();
}

/** Start collecting /events messages in the person's browser. */
async function listen(p: Page) {
  await p.evaluate(
    () =>
      new Promise<void>((resolve) => {
        const w = window as any;
        w.__events = [];
        const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/events`);
        ws.onmessage = (e) => w.__events.push(e.data);
        ws.onopen = () => resolve();
      }),
  );
}
const heard = async (p: Page) => ((await p.evaluate(() => (window as any).__events as string[])) ?? []).map((s) => JSON.parse(s));

/** How a collab connection ends: the document arrives, or the server refuses it. */
async function collabOutcome(cookie: string, pageId: string, base = M) {
  const c = yConnect(base, cookie, pageId);
  const outcome = await Promise.race([c.synced.then(() => "synced" as const), c.denied.then(() => "denied" as const)]);
  return { outcome, c };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const T = Date.now().toString(36);
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

// State shared by the tests below (they run in order on one server).
let srv: Srv;
let ada: Person, ben: Person, cleo: Person, dan: Person;
let cleoOwn = "";
let adaTwo = "";
let secret: { id: string; title: string };
let tpl: { id: string };
let trashed: { id: string };
let dbA: { id: string };
let upload: { url: string };
const leaks = (body: unknown, ids: string[]) => ids.filter((id) => JSON.stringify(body).includes(id));

test.beforeAll(async () => {
  const dir = path.join(RUN, "workspaces-multi");
  await freshData(MULTI_PORT, dir);
  srv = await startServer(MULTI_PORT, dir, {});
});

test.afterAll(async () => {
  for (const p of people) await p.page.context().close();
  await srv?.stop();
});

test.afterEach(() => {
  for (const p of people) expect(pageErrors(p.page), `browser errors for ${p.name}`).toEqual([]);
});

// ---------------------------------------------------------------------------

test.describe("workspaces (multi)", () => {
  // One story: the same people carry on from test to test.
  test.use({ keepPages: true });
  test.afterAll(async () => {
    for (const p of people.splice(0)) await p.page.context().close();
  });

  test("each new person gets a workspace of their own, with starter pages; strangers can't reach each other's", async ({ browser }) => {
    ada = await person(browser, "Ada Lovelace");
    ben = await person(browser, "Ben Stranger");
    expect(ada.ws).not.toBe(ben.ws);
    for (const [p, name] of [
      [ada, "Ada's Literacy"],
      [ben, "Ben's Literacy"],
    ] as const) {
      await open(p);
      await expect(wsName(p)).toHaveText(name);
      await expect(treeItem(p.page, "Welcome to Literacy")).toBeVisible();
      const boot = await ok(p, "GET", "/api/bootstrap");
      expect(boot.workspace.name).toBe(name);
      // Their first visit opened Welcome.
      await expect.poll(async () => (await ok(p, "GET", "/api/recent")).map((r: any) => r.title)).toEqual(["Welcome to Literacy"]);
      expect(boot.role).toBe("owner");
      expect(boot).not.toHaveProperty("multi");
      expect(boot.canCreateWorkspace).toBe(true);
      expect(boot.workspaces.map((w: any) => w.name)).toEqual([name]);
      expect(boot.users.map((u: any) => u.id)).toEqual([p.me.id]);
    }
    // Same starter pages, separate copies.
    const adaTree = await ok(ada, "GET", "/api/tree", { ws: ada.ws });
    const benTree = await ok(ben, "GET", "/api/tree", { ws: ben.ws });
    expect(leaks(benTree, adaTree.map((n: any) => n.id))).toEqual([]);
    const adaBoot = await ok(ada, "GET", "/api/bootstrap");
    const benBoot = await ok(ben, "GET", "/api/bootstrap");
    expect(leaks(benBoot, adaBoot.tree.map((n: any) => n.id))).toEqual([]);

    // One workspace needs no switcher. Creation is still discoverable.
    const menu = await openMenu(ada);
    await expect(menu.locator(".lit-ws-email")).toHaveText(ada.me.email);
    await expect(menu.locator(".lit-ws-list")).toHaveCount(0);
    await expect(menu.getByText("New workspace")).toBeVisible();
    await expect(menu.getByText("Log out")).toBeVisible();
    await ada.page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);

    // Ben, by id: nothing.
    const roadmap = adaTree.find((n: any) => n.title === "Trip to Japan");
    for (const n of adaTree) expect(await status(ben, "GET", `/api/pages/${n.id}`), n.title).toBe(404);
    expect(await status(ben, "GET", `/api/databases/${roadmap.id}`)).toBe(404);
    expect(await status(ben, "GET", `/api/pages/${roadmap.id}/history`)).toBe(404);
    expect(await status(ben, "GET", `/api/agent/pages/${roadmap.id}`)).toBe(404);
    // Ben naming Ada's workspace: refused before anything is read.
    for (const url of ["/api/bootstrap", "/api/tree", "/api/recent", "/api/search?q=Welcome", "/api/favorites", "/api/trash", "/api/templates", "/api/users", "/api/inbox", "/api/sharing/people?q=a", "/api/agent/tree"]) {
      const r = await req(ben, "GET", url, { ws: ada.ws });
      expect(r.status(), url).toBe(403);
      expect((await r.json()).code, url).toBe("workspace_access");
    }
    for (const [method, url, data] of [
      ["GET", `/api/workspaces/${ada.ws}/members`],
      ["PATCH", `/api/workspaces/${ada.ws}`, { name: "Mine now" }],
      ["POST", `/api/workspaces/${ada.ws}/invites`, { emails: [ben.me.email], role: "member" }],
      ["POST", `/api/workspaces/${ada.ws}/leave`],
    ] as const) {
      expect(await status(ben, method, url, { data }), `${method} ${url}`).toBe(404);
    }
    // In the browser: a link to Ada's page is not found, and Ben stays in his workspace.
    await ben.page.goto(`/p/${roadmap.id}`);
    await expect(ben.page.locator(".lit-notfound")).toBeVisible();
    await expect(wsName(ben)).toHaveText("Ben's Literacy");
  });

  test("invites from Settings: by email before sign-up (member), an existing person as guest; roles", async ({ browser }) => {
    test.setTimeout(90_000);
    const cleoEmail = "cleo.member@local";
    await open(ada);
    let settings = await openSettings(ada, "Invite members");
    await expect(settings.getByRole("tab", { name: "People" })).toHaveAttribute("aria-selected", "true");
    await settings.locator("input[name=invite-emails]").fill(cleoEmail);
    await settings.getByRole("button", { name: "Invite", exact: true }).click();
    await expect(settings.locator(`.lit-ws-invite[data-email="${cleoEmail}"]`)).toBeVisible();

    // Signing in never accepts. Cleo starts in her own workspace.
    cleo = await person(browser, "Cleo Member");
    expect(cleo.ws).not.toBe(ada.ws);
    expect(await status(cleo, "GET", "/api/tree", { ws: ada.ws })).toBe(403);
    await open(cleo);
    await expect(wsName(cleo)).toHaveText("Cleo's Literacy");
    await expect(treeItem(cleo.page, "Welcome to Literacy")).toBeVisible();
    await expect(cleo.page.getByTestId("inbox-badge")).toHaveText("1");
    await cleo.page.locator(".lit-inbox-btn").click();
    const card = cleo.page.locator(".lit-workspace-invitation");
    await expect(card).toContainText("invited you to join Ada's Literacy as a member");
    await card.getByRole("button", { name: "Accept" }).click();
    await expect(card).toHaveCount(0);
    await expect(wsName(cleo)).toHaveText("Cleo's Literacy");
    await cleo.page.getByRole("button", { name: "Open workspace", exact: true }).click();
    await expect(wsName(cleo)).toHaveText("Ada's Literacy");
    const mine = await ok(cleo, "GET", "/api/workspaces");
    expect(mine.map((w: any) => [w.name, w.role]).sort()).toEqual([
      ["Ada's Literacy", "member"],
      ["Cleo's Literacy", "owner"],
    ]);
    cleoOwn = mine.find((w: any) => w.role === "owner").id;

    // An existing user sees the invitation live and can decline without joining.
    dan = await person(browser, "Dan Guest");
    await open(dan);
    await dan.page.locator(".lit-inbox-btn").click();
    await ada.page.keyboard.press("Escape");
    settings = await openSettings(ada, "Invite members");
    await expect(settings.locator(`.lit-ws-member[data-user-id="${cleo.me.id}"] .lit-ws-role`)).toContainText("Member");
    await settings.locator("input[name=invite-emails]").fill(dan.me.email);
    await settings.locator(".lit-ws-invite-role").click();
    await ada.page.locator(".lit-ws-role-menu").getByText("Guest", { exact: true }).click();
    await expect(settings.locator(".lit-ws-invite-role")).toContainText("Guest");
    await settings.getByRole("button", { name: "Invite", exact: true }).click();
    const guestCard = dan.page.locator(".lit-workspace-invitation");
    await expect(guestCard).toContainText("as a guest");
    await guestCard.getByRole("button", { name: "Decline" }).click();
    await expect(guestCard).toHaveCount(0);
    await expect(settings.locator(`.lit-ws-invite[data-email="${dan.me.email}"]`)).toHaveCount(0);
    expect(await status(dan, "GET", "/api/tree", { ws: ada.ws })).toBe(403);
    await ok(ada, "POST", `/api/workspaces/${ada.ws}/invites`, { data: { emails: [dan.me.email], role: "guest" } });
    await guestCard.getByRole("button", { name: "Accept" }).click();
    await expect(settings.locator(`.lit-ws-member[data-user-id="${dan.me.id}"] .lit-ws-role`)).toContainText("Guest");

    // Roles: Ada makes Cleo an owner, then a member again.
    const cleoRole = settings.locator(`.lit-ws-member[data-user-id="${cleo.me.id}"] .lit-ws-role`);
    const roleOf = async (p: Person) => (await ok(p, "GET", "/api/workspaces")).find((w: any) => w.id === ada.ws)?.role;
    await peopleList(settings, "members");
    await cleoRole.click();
    await ada.page.locator(".lit-ws-role-menu").getByText("Workspace owner", { exact: true }).click();
    await expect(cleoRole).toContainText("Workspace owner");
    expect(await roleOf(cleo)).toBe("owner");
    await cleoRole.click();
    await ada.page.locator(".lit-ws-role-menu").getByText("Member", { exact: true }).click();
    await expect(cleoRole).toContainText("Member");
    expect(await roleOf(cleo)).toBe("member");
    expect(await roleOf(dan)).toBe("guest");
    await ada.page.keyboard.press("Escape");

    // Members don't manage people; the last owner can't be demoted.
    expect(await status(cleo, "POST", `/api/workspaces/${ada.ws}/invites`, { data: { emails: ["x@example.com"], role: "member" } })).toBe(403);
    expect(await status(cleo, "PATCH", `/api/workspaces/${ada.ws}/members/${dan.me.id}`, { data: { role: "member" } })).toBe(403);
    expect(await status(ada, "PATCH", `/api/workspaces/${ada.ws}/members/${ada.me.id}`, { data: { role: "member" } })).toBe(400);
    expect(await status(ada, "POST", `/api/workspaces/${ada.ws}/leave`)).toBe(400);

    // A guest sees nothing of the workspace until a page is shared with them.
    expect(await ok(dan, "GET", "/api/tree", { ws: ada.ws })).toEqual([]);
    expect(await status(dan, "GET", `/api/workspaces/${ada.ws}/members`)).toBe(403);
    for (const n of await ok(ada, "GET", "/api/tree", { ws: ada.ws })) expect(await status(dan, "GET", `/api/pages/${n.id}`)).toBe(404);
    await open(dan);
    await expect(wsName(dan)).toHaveText("Dan's Literacy");
    const menu = await openMenu(dan);
    await expect(menu.locator(`.lit-ws-item[data-workspace-id="${ada.ws}"] .lit-ws-guest`)).toHaveText("Guest");
    await dan.page.keyboard.press("Escape");
  });

  test("lists stay in their workspace: sidebar, empty workspace, recents, favorites, search, trash, templates", async () => {
    test.setTimeout(90_000);
    const A = ada.ws;
    secret = await ok(ada, "POST", "/api/pages", { ws: A, data: { title: `Ada secret ${T}` } });
    await ok(ada, "PUT", `/api/agent/pages/${secret.id}/content`, { ws: A, data: { markdown: `zebrafish${T} swims here` } });
    await ok(ada, "POST", `/api/favorites/${secret.id}`, { ws: A });
    await ok(ada, "POST", "/api/recent", { ws: A, data: { id: secret.id } });
    tpl = await ok(ada, "POST", "/api/pages", { ws: A, data: { title: `Ada template ${T}`, isTemplate: true } });
    trashed = await ok(ada, "POST", "/api/pages", { ws: A, data: { title: `Ada trashed ${T}` } });
    await ok(ada, "DELETE", `/api/pages/${trashed.id}`, { ws: A });
    const ids = [secret.id, tpl.id, trashed.id];

    // In Ada's workspace, its people see them.
    expect(leaks(await ok(cleo, "GET", `/api/search?q=zebrafish${T}`, { ws: A }), ids)).toEqual([secret.id]);
    expect(leaks(await ok(cleo, "GET", "/api/templates", { ws: A }), ids)).toEqual([tpl.id]);
    expect(leaks(await ok(ada, "GET", "/api/trash", { ws: A }), ids)).toEqual([trashed.id]);
    expect(leaks(await ok(ada, "GET", "/api/favorites", { ws: A }), ids)).toEqual([secret.id]);
    expect(leaks(await ok(ada, "GET", "/api/recent", { ws: A }), ids)).toContain(secret.id);

    // Ben, in his workspace: none of it.
    for (const url of [`/api/search?q=zebrafish${T}`, "/api/search?q=Ada", "/api/recent", "/api/favorites", "/api/trash", "/api/templates", "/api/tree", "/api/bootstrap"]) {
      expect(leaks(await ok(ben, "GET", url, { ws: ben.ws }), ids), url).toEqual([]);
    }
    // Cleo in her own workspace: none either (each workspace has its own lists).
    for (const url of [`/api/search?q=zebrafish${T}`, "/api/recent", "/api/templates", "/api/tree", "/api/trash"]) {
      expect(leaks(await ok(cleo, "GET", url, { ws: cleoOwn }), ids), url).toEqual([]);
    }
    // A template is used only in its own workspace.
    expect(await status(cleo, "POST", "/api/pages", { ws: cleoOwn, data: { templateId: tpl.id } })).toBe(404);
    expect((await ok(cleo, "POST", "/api/pages", { ws: A, data: { templateId: tpl.id } })).workspaceId).toBe(A);
    // Not by id either.
    for (const id of ids) {
      expect(await status(ben, "GET", `/api/pages/${id}`)).toBe(404);
      expect(await status(ben, "POST", `/api/pages/${id}/restore`)).toBe(404);
      expect(await status(ben, "POST", `/api/favorites/${id}`)).toBe(404);
    }

    // Ben's browser: sidebar, empty workspace, search, trash and templates.
    await open(ben);
    await expect(ben.page.locator(".lit-empty-workspace")).toBeVisible();
    expect(await ben.page.locator(".lit-sidebar").innerText()).not.toContain(T);
    expect(await ben.page.locator(".lit-empty-workspace").innerText()).not.toContain(T);
    await ben.page.keyboard.press(`${await modKey(ben.page)}+k`);
    await ben.page.locator(".lit-qs-input").fill(`zebrafish${T}`);
    await expect(ben.page.locator(".lit-qs-empty")).toHaveText("No results");
    await ben.page.keyboard.press("Escape");
    await ben.page.locator(".lit-sidebar .lit-side-btn", { hasText: "Trash" }).click();
    await expect(ben.page.locator(".lit-trash")).toBeVisible();
    expect(await ben.page.locator(".lit-trash").innerText()).not.toContain(T);
    await ben.page.keyboard.press("Escape");
    await ben.page.locator(".lit-sidebar .lit-side-btn", { hasText: "Templates" }).click();
    await expect(ben.page.locator(".lit-template-item").first()).toBeVisible();
    await expect(ben.page.locator(".lit-template-item", { hasText: T })).toHaveCount(0);
    await ben.page.keyboard.press("Escape");

    // Cleo's browser, in Ada's workspace: the page is in the sidebar and in search.
    await open(cleo);
    await expect(wsName(cleo)).toHaveText("Ada's Literacy");
    await expect(treeItem(cleo.page, `Ada secret ${T}`)).toBeVisible();
    await cleo.page.keyboard.press(`${await modKey(cleo.page)}+k`);
    await cleo.page.locator(".lit-qs-input").fill(`zebrafish${T}`);
    await expect(cleo.page.locator(".lit-qs-item", { hasText: `Ada secret ${T}` })).toBeVisible();
    await cleo.page.keyboard.press("Escape");
  });

  test("the menu creates, switches and renames workspaces; the last one is remembered", async ({ browser }) => {
    test.setTimeout(90_000);
    await open(ada);
    let menu = await openMenu(ada);
    await menu.getByText("New workspace").click();
    await ada.page.locator("input[name=new-workspace-name]").fill("Ada Two");
    await ada.page.getByRole("button", { name: "Create workspace" }).click();
    await expect(wsName(ada)).toHaveText("Ada Two");
    await expect(ada.page.locator(".lit-empty-workspace")).toBeVisible();
    await expect(treeItem(ada.page, "Welcome to Literacy")).toHaveCount(0);
    adaTwo = (await ok(ada, "GET", "/api/workspaces")).find((w: any) => w.name === "Ada Two").id;
    expect(await ada.page.locator(".lit-sidebar").innerText()).not.toContain(T);
    // Nothing of her first workspace's lists shows in the new one.
    for (const url of ["/api/favorites", "/api/trash", "/api/templates", "/api/recent", `/api/search?q=zebrafish${T}`]) {
      expect(leaks(await ok(ada, "GET", url, { ws: adaTwo }), [secret.id, tpl.id, trashed.id]), url).toEqual([]);
    }

    menu = await openMenu(ada);
    await expect(menu.locator(".lit-ws-item")).toHaveCount(2);
    await expect(menu.locator(".lit-ws-current")).toContainText("Ada Two");
    // Rename it in Settings > General (name and icon letter).
    await menu.getByRole("button", { name: "Settings" }).click();
    const settings = ada.page.locator(".lit-ws-settings");
    await expect(settings.getByRole("tab", { name: "General" })).toHaveAttribute("aria-selected", "true");
    await settings.locator("input[name=workspace-name]").fill("Ada Lab");
    await settings.getByRole("button", { name: "Update" }).click();
    await expect(wsName(ada)).toHaveText("Ada Lab");
    // The icon comes from the emoji picker.
    await settings.locator(".lit-ws-icon-pick").click();
    await ada.page.locator(".lit-emoji-search").fill("rocket");
    await ada.page.locator(".lit-emoji-cell", { hasText: "🚀" }).first().click();
    await expect(ada.page.locator(".lit-sidebar .lit-workspace .lit-ws-icon")).toHaveText("🚀");
    await ada.page.keyboard.press("Escape");
    expect((await ok(ada, "GET", "/api/workspaces")).find((w: any) => w.id === adaTwo)).toMatchObject({ name: "Ada Lab", icon: "🚀", role: "owner" });

    // Remembered: after a reload, and on a new sign-in.
    await ada.page.reload();
    await expect(wsName(ada)).toHaveText("Ada Lab");
    const again = await person(browser, "Ada Lovelace", M, { bootstrap: false });
    await open(again);
    await expect(wsName(again)).toHaveText("Ada Lab");
    people.splice(people.indexOf(again), 1);
    await again.page.context().close();

    // It stays empty across reload and sign-in. Open its first page and connect to its live document.
    expect(await ok(ada, "GET", "/api/tree", { ws: adaTwo })).toEqual([]);
    await ada.page.locator(".lit-empty-workspace").getByRole("button", { name: "New page" }).click();
    await expect(ada.page.locator(".lit-editor:not(.lit-loading) .bn-editor").first()).toBeVisible();
    const collab = () => ada.page.evaluate(() => (window as any).literacyDebug.collab.stats());
    expect((await collab()).docs.length).toBeGreaterThan(0);

    // Back to the first workspace from the menu. Nothing of the other one stays connected.
    menu = await openMenu(ada);
    await menu.locator(`.lit-ws-item[data-workspace-id="${ada.ws}"]`).click();
    await expect(wsName(ada)).toHaveText("Ada's Literacy");
    await expect(treeItem(ada.page, `Ada secret ${T}`)).toBeVisible();
    // The pointer can land on a sidebar link when the menu disappears. Firefox
    // may already have prefetched that document in the destination workspace.
    const current = new Set((await ok(ada, "GET", "/api/tree", { ws: ada.ws })).map((p: { id: string }) => p.id));
    await expect.poll(async () => {
      const { docs, socket } = await collab();
      if (!docs.length) return socket === null;
      return docs.every((d: { pageId: string; users: number }) => current.has(d.pageId) && d.users === 0);
    }).toBe(true);
  });

  test("a page never moves to another workspace; sub-pages, rows and imports stay in theirs", async () => {
    const mover = await ok(ada, "POST", "/api/pages", { ws: ada.ws, data: { title: `Mover ${T}` } });
    const target = await ok(ada, "POST", "/api/pages", { ws: adaTwo, data: { title: `Target ${T}` } });
    expect(mover.workspaceId).toBe(ada.ws);
    expect(target.workspaceId).toBe(adaTwo);
    // Both workspaces belong to the same account. A preview belongs to the
    // workspace that issued the search, even when both pages are readable.
    const preview = `/api/search/preview/${target.id}`;
    expect((await req(ada, "GET", preview, { ws: ada.ws })).status()).toBe(404);
    expect((await req(ada, "GET", preview, { ws: adaTwo })).status()).toBe(200);
    for (const [method, url, data] of [
      ["POST", `/api/pages/${mover.id}/move`, { parentId: target.id }],
      ["PATCH", `/api/pages/${mover.id}`, { parentId: target.id }],
      ["POST", `/api/pages/${target.id}/move`, { parentId: mover.id }],
    ] as const) {
      const r = await req(ada, method, url, { ws: ada.ws, data });
      expect(r.status(), url).toBe(400);
      expect((await r.json()).error).toBe("Pages can't be moved to another workspace.");
    }
    // Sub-pages and rows take their parent's workspace, whatever the tab shows.
    const child = await ok(ada, "POST", "/api/pages", { ws: adaTwo, data: { parentId: mover.id, title: "Child" } });
    expect(child.workspaceId).toBe(ada.ws);
    const db = await ok(ada, "POST", "/api/pages", { ws: ada.ws, data: { kind: "database", title: `Rows ${T}` } });
    const row = await ok(ada, "POST", `/api/databases/${db.id}/rows`, { ws: adaTwo, data: { title: "Row" } });
    expect((await ok(ada, "GET", `/api/pages/${row.id}`)).page.workspaceId).toBe(ada.ws);
    expect((await ok(ada, "POST", `/api/databases/${db.id}/rows/${row.id}/duplicate`, { ws: adaTwo })).workspaceId).toBe(ada.ws);

    // Import goes into the workspace the request names...
    const md = (title: string) => ({ file: { name: `${title}.md`, mimeType: "text/markdown", buffer: Buffer.from(`# ${title}\n\nImported body ${T}\n`) }, isPrivate: "false" });
    const imp = await ok(ada, "POST", "/api/import", { ws: adaTwo, multipart: md(`Imported by API ${T}`) });
    expect((await ok(ada, "GET", `/api/pages/${imp.rootId}`)).page.workspaceId).toBe(adaTwo);
    // ...and, in the browser, into the one the tab shows.
    await open(ada);
    await expect(wsName(ada)).toHaveText("Ada's Literacy");
    await ada.page.locator(".lit-sidebar-bottom").getByRole("button", { name: "Settings", exact: true }).click();
    await ada.page.locator(".lit-ws-nav").getByRole("tab", { name: "Import" }).click();
    const dialog = ada.page.locator(".lit-import");
    const file = path.join(RUN, `workspaces-import-${T}.md`);
    fs.writeFileSync(file, `# Imported in browser ${T}\n\nHello\n`);
    await dialog.locator("input[type=file]").setInputFiles(file);
    await expect(dialog.locator(".lit-import-result-title")).toContainText("Imported", { timeout: 30_000 });
    await dialog.getByRole("button", { name: "Open" }).click();
    const rootId = ada.page.url().split("/p/")[1].split(/[/?#]/)[0];
    expect((await ok(ada, "GET", `/api/pages/${rootId}`)).page.workspaceId).toBe(ada.ws);
    await expect(ada.page.locator(`.lit-sidebar .lit-tree-item[data-id="${rootId}"]`)).toBeVisible();
    // Neither import shows up anywhere else.
    expect(leaks(await ok(ada, "GET", "/api/tree", { ws: adaTwo }), [rootId])).toEqual([]);
    expect(leaks(await ok(ada, "GET", "/api/tree", { ws: ada.ws }), [imp.rootId])).toEqual([]);
    expect(await status(ben, "GET", `/api/pages/${rootId}`)).toBe(404);
    expect(leaks(await ok(ben, "GET", `/api/search?q=${T}`, { ws: ben.ws }), [rootId, imp.rootId])).toEqual([]);
  });

  test("databases relate only within a workspace; people lists and @ menus show only its people", async () => {
    test.setTimeout(90_000);
    dbA = await ok(ada, "POST", "/api/pages", { ws: ada.ws, data: { kind: "database", title: `Tasks ${T}` } });
    const dbLab = await ok(ada, "POST", "/api/pages", { ws: adaTwo, data: { kind: "database", title: `Lab db ${T}` } });
    const dbLab2 = await ok(ada, "POST", "/api/pages", { ws: adaTwo, data: { kind: "database", title: `Lab db 2 ${T}` } });
    const { schema } = await ok(ada, "GET", `/api/databases/${dbLab.id}`, { ws: adaTwo });
    const withRelation = (to: string) => ({ properties: [...schema.properties, { id: "rel", name: "Link", type: "relation", relationDatabaseId: to }] });
    const r = await req(ada, "PATCH", `/api/databases/${dbLab.id}`, { ws: adaTwo, data: withRelation(dbA.id) });
    expect(r.status()).toBe(400);
    expect((await r.json()).error).toBe("A relation can only point at a database in the same workspace.");
    await ok(ada, "PATCH", `/api/databases/${dbLab.id}`, { ws: adaTwo, data: withRelation(dbLab2.id) });
    // A stranger's database can't be read or changed by id.
    expect(await status(ben, "GET", `/api/databases/${dbA.id}`)).toBe(404);
    expect(await status(ben, "POST", `/api/databases/${dbA.id}/rows`, { data: { title: "x" } })).toBe(404);

    // People: each workspace lists its own (members and guests).
    const ids = (list: { id: string }[]) => list.map((u) => u.id).sort();
    expect(ids(await ok(cleo, "GET", "/api/users", { ws: ada.ws }))).toEqual([ada.me.id, cleo.me.id, dan.me.id].sort());
    expect(ids((await ok(cleo, "GET", "/api/bootstrap", { ws: ada.ws })).users)).toEqual([ada.me.id, cleo.me.id, dan.me.id].sort());
    expect(ids(await ok(ben, "GET", "/api/users", { ws: ben.ws }))).toEqual([ben.me.id]);
    expect(ids(await ok(ada, "GET", "/api/users", { ws: adaTwo }))).toEqual([ada.me.id]);
    // The share dialog's people search.
    expect(await ok(ben, "GET", "/api/sharing/people?q=ada", { ws: ben.ws })).toEqual([]);
    expect(await ok(ada, "GET", "/api/sharing/people?q=ben", { ws: ada.ws })).toEqual([]);
    expect(ids(await ok(ada, "GET", "/api/sharing/people?q=cleo", { ws: ada.ws }))).toEqual([cleo.me.id]);
    // The @ menus of a page: people who can see it (Dan, a guest, can't see this one).
    expect(ids((await ok(cleo, "GET", `/api/inbox/mentionable/${secret.id}`)).users)).toEqual([ada.me.id, cleo.me.id].sort());
    expect(await status(ben, "GET", `/api/inbox/mentionable/${secret.id}`)).toBe(404);
    const benPage = await ok(ben, "POST", "/api/pages", { ws: ben.ws, data: { title: `Ben notes ${T}` } });
    expect(ids((await ok(ben, "GET", `/api/inbox/mentionable/${benPage.id}`)).users)).toEqual([ben.me.id]);

    // In the editor: Cleo's @ menu offers Ada; Ben's offers neither Ada nor her pages.
    await open(cleo, `/p/${secret.id}`);
    let ed = await editor(cleo.page);
    await ed.click();
    await cleo.page.keyboard.press("End");
    await cleo.page.keyboard.press("Enter");
    await cleo.page.keyboard.type("@Ada");
    await expect(cleo.page.locator(".bn-suggestion-menu-item", { hasText: "Ada Lovelace" })).toBeVisible();
    await cleo.page.keyboard.press("Escape");
    await open(ben, `/p/${benPage.id}`);
    ed = await editor(ben.page);
    await ed.click();
    await ben.page.keyboard.type("@Ada");
    await expect(ben.page.locator(".bn-suggestion-menu")).toBeVisible();
    await sleep(1000); // page results come from the server
    // Only "New "Ada" sub-page": no person, no page of Ada's.
    await expect(ben.page.locator(".bn-suggestion-menu-item", { hasText: "Lovelace" })).toHaveCount(0);
    await expect(ben.page.locator(".bn-suggestion-menu-item", { hasText: T })).toHaveCount(0);
    expect(await ben.page.locator(".bn-suggestion-menu-item").allInnerTexts()).toEqual(['New "Ada" sub-page']);
    await ben.page.keyboard.press("Escape");
  });

  test("comments and the Inbox stay in their workspace", async () => {
    test.setTimeout(90_000);
    // Cleo comments on Ada's page, mentioning Ada, and Ben, who isn't in the workspace.
    await ok(cleo, "POST", `/api/agent/pages/${secret.id}/comments`, { ws: ada.ws, data: { text: `Looks good @Ada Lovelace and @Ben Stranger ${T}` } });
    // An agent-style mention of Ben in the page itself doesn't reach him either.
    await ok(ada, "POST", `/api/agent/pages/${secret.id}/blocks`, {
      ws: ada.ws,
      data: { blocks: [{ type: "paragraph", content: ["Hey ", { type: "mention", props: { user: ben.me.id } }, " look"] }] },
    });
    // Ben can't read or add comments by id.
    expect(await status(ben, "GET", `/api/agent/pages/${secret.id}/comments`)).toBe(404);
    expect(await status(ben, "POST", `/api/agent/pages/${secret.id}/comments`, { data: { text: "hi" } })).toBe(404);
    const body = [{ type: "paragraph", content: [{ type: "text", text: "x", styles: {} }] }];
    expect([403, 404]).toContain(await status(ben, "POST", `/api/pages/${secret.id}/threads`, { data: { initialComment: { body } } }));
    const comments = await ok(cleo, "GET", `/api/agent/pages/${secret.id}/comments`, { ws: ada.ws });
    expect(JSON.stringify(comments)).toContain(`Looks good`);

    // Ada's Inbox in her workspace has it; in Ada Lab it doesn't.
    const about = (list: any) => list.items.filter((i: any) => i.page.id === secret.id);
    await expect.poll(async () => about(await ok(ada, "GET", "/api/inbox", { ws: ada.ws })).length, { timeout: 15_000 }).toBeGreaterThan(0);
    expect(about(await ok(ada, "GET", "/api/inbox?view=all", { ws: adaTwo }))).toEqual([]);
    expect((await ok(ada, "GET", "/api/inbox/count", { ws: adaTwo })).unread).toBe(0);
    // Ben: nothing in any of his workspaces.
    await sleep(1500);
    expect(about(await ok(ben, "GET", "/api/inbox?view=all", { ws: ben.ws }))).toEqual([]);
    expect(JSON.stringify(await ok(ben, "GET", "/api/inbox?view=all", { ws: ben.ws }))).not.toContain(T);

    // In the browser: Ada in Ada Lab sees an unread count on her other workspace, not the item.
    await open(ada);
    let menu = await openMenu(ada);
    await menu.locator(`.lit-ws-item[data-workspace-id="${adaTwo}"]`).click();
    await expect(wsName(ada)).toHaveText("Ada Lab");
    await ada.page.locator(".lit-sidebar .lit-inbox-btn").click();
    const panel = ada.page.locator(".lit-inbox-panel");
    await expect(panel).toBeVisible();
    await expect(panel.locator(".lit-inbox-item", { hasText: `Ada secret ${T}` })).toHaveCount(0);
    menu = await openMenu(ada);
    await expect(menu.locator(`.lit-ws-item[data-workspace-id="${ada.ws}"] .lit-ws-unread`)).toBeVisible();
    await menu.locator(`.lit-ws-item[data-workspace-id="${ada.ws}"]`).click();
    await expect(wsName(ada)).toHaveText("Ada's Literacy");
    await ada.page.locator(".lit-sidebar .lit-inbox-btn").click();
    await expect(ada.page.locator(".lit-inbox-panel .lit-inbox-item", { hasText: `Ada secret ${T}` }).first()).toBeVisible();
  });

  test("live updates and editing: /events, /collab and page history", async () => {
    // Ben and Cleo listen on /events.
    await open(ben);
    await listen(ben.page);
    await open(cleo);
    await listen(cleo.page);
    const live = await ok(ada, "POST", "/api/pages", { ws: ada.ws, data: { title: `Live ${T}` } });
    await ok(ada, "PATCH", `/api/pages/${live.id}`, { ws: ada.ws, data: { title: `Live v2 ${T}` } });
    await ok(ada, "PUT", `/api/agent/pages/${live.id}/content`, { ws: ada.ws, data: { markdown: `live body ${T}` } });
    await ok(ada, "POST", `/api/favorites/${live.id}`, { ws: ada.ws });
    const row = await ok(ada, "POST", `/api/databases/${dbA.id}/rows`, { ws: ada.ws, data: { title: `Live row ${T}` } });
    await ok(ada, "PATCH", `/api/workspaces/${ada.ws}`, { data: { name: "Ada's Literacy" } });
    // Cleo, a member, hears about it.
    await expect
      .poll(async () => (await heard(cleo.page)).some((m) => m.type === "tree" && m.workspaceId === ada.ws), { timeout: 10_000 })
      .toBe(true);
    await expect.poll(async () => (await heard(cleo.page)).some((m) => m.type === "page" && m.id === live.id)).toBe(true);
    await sleep(1000);
    // Ben hears nothing about Ada's workspace.
    const all = JSON.stringify(await heard(ben.page));
    for (const s of [live.id, row.id, dbA.id, ada.ws, `Live`, T]) expect(all, `Ben heard ${s}`).not.toContain(s);

    // /collab: Ben is refused; Cleo gets the document.
    const b = await collabOutcome(ben.cookie, live.id);
    expect(b.outcome).toBe("denied");
    b.c.close();
    const c = await collabOutcome(cleo.cookie, live.id);
    expect(c.outcome).toBe("synced");
    expect(yText(c.c.doc)).toContain(`live body ${T}`);
    c.c.close();

    // History.
    expect(await status(ben, "GET", `/api/pages/${live.id}/history`)).toBe(404);
    expect(await status(cleo, "GET", `/api/pages/${live.id}/history`, { ws: ada.ws })).toBe(200);
    expect(await status(ben, "POST", `/api/pages/${live.id}/history/x/restore`)).toBe(404);
  });

  test("uploads belong to a workspace", async () => {
    upload = await ok(ada, "POST", `/api/uploads?pageId=${secret.id}`, { ws: ada.ws, multipart: { file: { name: "a.png", mimeType: "image/png", buffer: PNG } } });
    const loose = await ok(ada, "POST", "/api/uploads", { ws: ada.ws, multipart: { file: { name: "b.png", mimeType: "image/png", buffer: PNG } } });
    for (const u of [upload.url, loose.url]) {
      expect(await status(ada, "GET", u)).toBe(200);
      expect(await status(cleo, "GET", u)).toBe(200);
      expect(await status(ben, "GET", u)).toBe(404);
      expect((await fetch(M + u)).status).toBe(401);
    }
    // A guest gets a page's files only if they can open the page.
    expect(await status(dan, "GET", upload.url)).toBe(404);
    // Files attached to a private page follow its ACL, including for members.
    const privateNote = await ok(ada, "POST", "/api/pages", { ws: ada.ws, data: { title: "Personal file", isPrivate: true } });
    const hidden = await ok(ada, "POST", `/api/uploads?pageId=${privateNote.id}`, {
      ws: ada.ws,
      multipart: { file: { name: "private.png", mimeType: "image/png", buffer: PNG } },
    });
    expect(await status(ada, "GET", hidden.url)).toBe(200);
    expect(await status(cleo, "GET", hidden.url)).toBe(404);
    expect(await status(ada, "GET", "/api/backups")).toBe(404);
    // Ben can't upload into Ada's page.
    expect(await status(ben, "POST", `/api/uploads?pageId=${secret.id}`, { multipart: { file: { name: "c.png", mimeType: "image/png", buffer: PNG } } })).toBe(404);
  });

  test("API tokens and MCP work in one workspace", async () => {
    test.setTimeout(90_000);
    const tokA = await token(ada, ada.ws, "Main token");
    const tokLab = await token(ada, adaTwo, "Lab token");
    expect((await ok(ada, "GET", "/api/tokens", { ws: ada.ws })).tokens.map((t: any) => t.name)).toEqual(["Main token"]);
    expect((await ok(ada, "GET", "/api/tokens", { ws: adaTwo })).tokens.map((t: any) => t.name)).toEqual(["Lab token"]);
    expect((await bearer(tokA, "GET", "/api/agent/me")).json.workspace.id).toBe(ada.ws);
    expect((await bearer(tokLab, "GET", "/api/agent/me")).json.workspace.id).toBe(adaTwo);

    // By id: the Lab token can't open the main workspace's pages, though Ada can.
    const ids = [secret.id, tpl.id, trashed.id, dbA.id];
    expect((await bearer(tokA, "GET", `/api/pages/${secret.id}`)).status).toBe(200);
    for (const url of [`/api/pages/${secret.id}`, `/api/agent/pages/${secret.id}`, `/api/databases/${dbA.id}`, `/api/pages/${secret.id}/history`, `/api/agent/pages/${secret.id}/comments`, upload.url]) {
      expect((await bearer(tokLab, "GET", url)).status, url).toBe(404);
    }
    expect((await bearer(tokA, "GET", upload.url)).status).toBe(200);
    // A workspace grant cannot change account settings, administer a workspace
    // or remove the user's favorite in another workspace.
    expect((await bearer(tokLab, "PUT", "/api/settings", { weekStart: "monday" })).status).toBe(403);
    expect((await bearer(tokLab, "PATCH", `/api/workspaces/${adaTwo}`, { name: "Changed" })).status).toBe(403);
    expect((await bearer(tokLab, "GET", "/api/backups")).status).toBe(404);
    await ok(ada, "POST", `/api/favorites/${secret.id}`, { ws: ada.ws });
    await bearer(tokLab, "DELETE", `/api/favorites/${secret.id}`);
    expect((await ok(ada, "GET", "/api/favorites", { ws: ada.ws })).some((p: any) => p.id === secret.id)).toBe(true);
    // Naming another workspace changes nothing for a token.
    const tree = await bearer(tokLab, "GET", "/api/tree", undefined, { "x-workspace": ada.ws });
    expect(tree.status).toBe(200);
    expect(leaks(tree.json, ids)).toEqual([]);
    for (const url of [`/api/search?q=zebrafish${T}`, "/api/recent", "/api/favorites", "/api/trash", "/api/templates", "/api/inbox?view=all", "/api/bootstrap", "/api/agent/tree"]) {
      const r = await bearer(tokLab, "GET", url, undefined, { "x-workspace": ada.ws });
      expect(r.status, url).toBe(200);
      expect(leaks(r.json, ids), url).toEqual([]);
    }
    expect((await bearer(tokLab, "GET", "/api/users")).json.map((u: any) => u.id)).toEqual([ada.me.id]);
    expect((await bearer(tokLab, "GET", "/api/workspaces")).json.map((w: any) => w.id)).toEqual([adaTwo]);
    expect((await bearer(tokLab, "GET", `/api/workspaces/${ada.ws}/members`)).status).toBe(404);
    expect((await bearer(tokLab, "POST", "/api/workspaces", { name: "From a token" })).status).toBe(403);
    expect((await bearer(tokLab, "POST", "/api/pages", { parentId: secret.id, title: "x" })).status).toBe(404);
    expect((await bearer(tokLab, "POST", `/api/agent/pages/${secret.id}/comments`, { text: "x" })).status).toBe(404);

    // MCP: same rules.
    expect((await mcp(tokLab, "whoami")).text).toContain("Ada Lab");
    const image = await mcp(tokA, "download_file", { file_id: upload.url });
    expect(image.isError, image.text).toBe(false);
    const metadata = JSON.parse(image.text);
    expect(metadata).toMatchObject({ filename: "a.png", content_type: "image/png", size: PNG.length, workspace_id: ada.ws });
    expect(metadata).not.toHaveProperty("base64");
    expect(new URL(metadata.download_url).origin).toBe(M);
    const saved = await fetch(metadata.download_url);
    expect(Buffer.from(await saved.arrayBuffer())).toEqual(PNG);
    const wrongWorkspace = await mcp(tokLab, "download_file", { file_id: upload.url });
    expect(wrongWorkspace.isError).toBe(true);
    expect(wrongWorkspace.text).toMatch(/not found/i);
    expect(wrongWorkspace.text).not.toContain("a.png");
    expect((await mcp(tokA, "search", { query: `zebrafish${T}` })).text).toContain(secret.id);
    expect((await mcp(tokLab, "search", { query: `zebrafish${T}` })).text).not.toContain(secret.id);
    expect(leaks((await mcp(tokLab, "list_pages", {})).text, ids)).toEqual([]);
    expect(leaks((await mcp(tokLab, "list_trash", {})).text, ids)).toEqual([]);
    expect(leaks((await mcp(tokLab, "list_favorites", {})).text, ids)).toEqual([]);
    expect(leaks((await mcp(tokLab, "list_templates", {})).text, ids)).toEqual([]);
    expect(leaks((await mcp(tokLab, "recent_pages", {})).text, ids)).toEqual([]);
    expect((await mcp(tokLab, "list_users", {})).text).not.toContain(cleo.me.email);
    for (const [name, args] of [
      ["get_page", { page_id: secret.id }],
      ["fetch", { id: secret.id }],
      ["list_comments", { page_id: secret.id }],
      ["list_page_history", { page_id: secret.id }],
      ["get_database", { database_id: dbA.id }],
      ["update_page", { page_id: secret.id, title: "Hacked" }],
      ["move_page", { page_id: secret.id, new_parent_id: null }],
      ["add_comment", { page_id: secret.id, text: "x" }],
    ] as const) {
      const out = await mcp(tokLab, name, args);
      expect(out.isError, `${name}: ${out.text}`).toBe(true);
      expect(out.text).not.toContain("zebrafish");
    }
    const { schema } = await ok(ada, "GET", `/api/databases/${dbA.id}`, { ws: ada.ws });
    const labDb = (await ok(ada, "GET", "/api/tree", { ws: adaTwo })).find((n: any) => n.kind === "database");
    const bad = await mcp(tokLab, "add_database_property", { database_id: labDb.id, name: "Bad link", type: "relation", relation_database_id: dbA.id });
    expect(bad.isError).toBe(true);
    expect(schema.properties.some((p: any) => p.name === "Bad link")).toBe(false);
    // What the Lab token creates goes into Ada Lab.
    const made = await mcp(tokLab, "create_page", { title: `Made by agent ${T}` });
    expect(made.isError, made.text).toBe(false);
    expect(JSON.stringify(await ok(ada, "GET", "/api/tree", { ws: adaTwo }))).toContain(`Made by agent ${T}`);
    expect(JSON.stringify(await ok(ada, "GET", "/api/tree", { ws: ada.ws }))).not.toContain(`Made by agent ${T}`);
    // A comment's link to a page in another workspace stays a link, even for someone in both.
    const labPage = JSON.parse(made.text).id;
    const secretUrl = `${M}/p/${secret.id}`;
    expect((await mcp(tokLab, "add_comment", { page_id: labPage, text: `See ${secretUrl}` })).isError).toBe(false);
    await ok(ada, "POST", `/api/agent/pages/${labPage}/comments`, { ws: adaTwo, data: { text: `Also ${secretUrl}` } });
    const labThreads = (await ok(ada, "GET", `/api/agent/pages/${labPage}/comments`, { ws: adaTwo })).threads;
    expect(labThreads.map((t: any) => t.comments[0].text)).toEqual([`See ${secretUrl}`, `Also ${secretUrl}`]);
    // A stranger's token: nothing of Ada's.
    const tokBen = await token(ben, ben.ws, "Ben token");
    expect((await bearer(tokBen, "GET", `/api/pages/${secret.id}`)).status).toBe(404);
    expect((await mcp(tokBen, "get_page", { page_id: secret.id })).isError).toBe(true);
    expect((await mcp(tokBen, "search", { query: `zebrafish${T}` })).text).not.toContain(secret.id);
    // A token can't be made for a workspace you're not in.
    expect(await status(ben, "POST", "/api/tokens", { ws: ada.ws, data: { name: "x" } })).toBe(403);
  });

  test("a link into another of my workspaces switches to it; a page shared with me opens as a guest", async () => {
    // Cleo is in her own workspace and opens a link to a page of Ada's.
    await open(cleo);
    let menu = await openMenu(cleo);
    await menu.locator(`.lit-ws-item[data-workspace-id="${cleoOwn}"]`).click();
    await expect(wsName(cleo)).toHaveText("Cleo's Literacy");
    await cleo.page.goto(`/p/${secret.id}/previous-title`);
    await expect(wsName(cleo)).toHaveText("Ada's Literacy");
    await expect(cleo.page.locator(".lit-title")).toHaveValue(`Ada secret ${T}`);
    await expect(treeItem(cleo.page, `Ada secret ${T}`)).toBeVisible();

    // Ada shares one page with Ben: he sees that page, and nothing else of her workspace.
    const shared = await ok(ada, "POST", "/api/pages", { ws: ada.ws, data: { title: `For Ben ${T}` } });
    await ok(ada, "POST", `/api/pages/${shared.id}/sharing/invite`, { ws: ada.ws, data: { people: [{ userId: ben.me.id }], level: "view" } });
    await open(ben, `/p/${shared.id}`);
    await expect(ben.page.locator(".lit-notfound")).toHaveCount(0);
    await expect(ben.page.locator(".lit-topbar .lit-access-chip")).toHaveText("View only");
    await expect(wsName(ben)).toHaveText("Ada's Literacy");
    await expect(treeItem(ben.page, `For Ben ${T}`)).toBeVisible();
    expect(await ben.page.locator(".lit-sidebar").innerText()).not.toContain(`Ada secret ${T}`);
    menu = await openMenu(ben);
    await expect(menu.locator(`.lit-ws-item[data-workspace-id="${ada.ws}"] .lit-ws-guest`)).toHaveText("Guest");
    await ben.page.keyboard.press("Escape");
    // As a guest he still can't read the rest, or its lists.
    expect(await status(ben, "GET", `/api/pages/${secret.id}`)).toBe(404);
    expect(leaks(await ok(ben, "GET", `/api/search?q=zebrafish${T}`, { ws: ada.ws }), [secret.id])).toEqual([]);
    expect(leaks(await ok(ben, "GET", "/api/templates", { ws: ada.ws }), [tpl.id])).toEqual([]);
    expect(await status(ben, "GET", `/api/workspaces/${ada.ws}/members`)).toBe(403);
  });

  test("removing someone and leaving cut access at once", async () => {
    test.setTimeout(90_000);
    // Cleo has a token and a live connection in Ada's workspace.
    const tokCleo = await token(cleo, ada.ws, "Cleo main");
    expect((await bearer(tokCleo, "GET", `/api/pages/${secret.id}`)).status).toBe(200);
    const conn = await collabOutcome(cleo.cookie, secret.id);
    expect(conn.outcome).toBe("synced");
    let closed = false;
    conn.c.provider.on("close", () => (closed = true));

    // Ada removes Dan in Settings > Members.
    await open(ada);
    const settings = await openSettings(ada, "Invite members");
    await peopleList(settings, "guests");
    await settings.locator(`.lit-ws-member[data-user-id="${dan.me.id}"] .lit-ws-role`).click();
    await ada.page.locator(".lit-ws-role-menu .lit-ws-remove").click();
    await expect(settings.locator(`.lit-ws-member[data-user-id="${dan.me.id}"]`)).toHaveCount(0);
    await ada.page.keyboard.press("Escape");
    expect(await status(dan, "GET", "/api/tree", { ws: ada.ws })).toBe(403);
    expect((await ok(dan, "GET", "/api/workspaces")).map((w: any) => w.name)).toEqual(["Dan's Literacy"]);
    // He still signs in to his own workspace, but nobody can give him Ada's pages until she invites him again.
    expect((await dan.page.request.post("/auth/dev", { data: { name: "Dan Guest" } })).ok()).toBeTruthy();
    expect((await ok(dan, "GET", "/api/bootstrap")).workspace.name).toBe("Dan's Literacy");
    const shareDan = await req(ada, "POST", `/api/pages/${secret.id}/sharing/invite`, { ws: ada.ws, data: { people: [{ userId: dan.me.id }], level: "view" } });
    expect(shareDan.status()).toBe(403);
    expect((await shareDan.json()).error).toBe("Dan Guest was removed from Ada's Literacy. An owner can invite them again in Settings > Members.");
    expect((await ok(dan, "GET", "/api/workspaces")).map((w: any) => w.name)).toEqual(["Dan's Literacy"]);

    // Cleo leaves from Settings > General.
    await open(cleo, `/p/${secret.id}`);
    await expect(wsName(cleo)).toHaveText("Ada's Literacy");
    const general = await openSettings(cleo, "Settings");
    await general.getByRole("button", { name: "Leave workspace" }).click();
    await cleo.page.getByRole("alertdialog").getByRole("button", { name: "Leave workspace" }).click();
    await expect(wsName(cleo)).toHaveText("Cleo's Literacy");
    expect(await status(cleo, "GET", `/api/pages/${secret.id}`)).toBe(404);
    expect(await status(cleo, "GET", "/api/tree", { ws: ada.ws })).toBe(403);
    expect((await bearer(tokCleo, "GET", "/api/tree")).status).toBe(401);
    await expect.poll(() => closed).toBe(true);
    conn.c.close();
    const again = await collabOutcome(cleo.cookie, secret.id);
    expect(again.outcome).toBe("denied");
    again.c.close();
    // Ada's list: herself and Ben (a guest since a page was shared with him); not Cleo or Dan.
    const left = (await ok(ada, "GET", `/api/workspaces/${ada.ws}/members`)).members.map((m: any) => [m.id, m.role]);
    expect(left).toEqual([
      [ada.me.id, "owner"],
      [ben.me.id, "guest"],
    ]);
    // Invited again, Dan is back (as a guest), and pages can be shared with him.
    await ok(ada, "POST", `/api/workspaces/${ada.ws}/invites`, { data: { emails: [dan.me.email], role: "guest" } });
    await acceptInvitation(dan, ada.ws);
    expect((await ok(dan, "GET", "/api/workspaces")).map((w: any) => [w.name, w.role]).sort()).toEqual([
      ["Ada's Literacy", "guest"],
      ["Dan's Literacy", "owner"],
    ]);
    await ok(ada, "POST", `/api/pages/${secret.id}/sharing/invite`, { ws: ada.ws, data: { people: [{ userId: dan.me.id }], level: "view" } });
    expect(await status(dan, "GET", `/api/pages/${secret.id}`)).toBe(200);
  });
});

test("OAuth follows current and future memberships, even after rotation or rejoining", async ({ browser }) => {
  const author = await person(browser, "Fin Writer");
  const owner = await person(browser, "Bea Owner");
  const invite = async () => {
    await ok(owner, "POST", `/api/workspaces/${owner.ws}/invites`, { data: { emails: [author.me.email], role: "member" } });
    await acceptInvitation(author, owner.ws);
  };
  await invite();
  const query = `quartz${T}`;
  const page = (p: Person, isPrivate = false) => ok(p, "POST", "/api/pages", { ws: p.ws, data: { title: query, isPrivate } });
  const personal = await page(author, true);
  const shared = await page(owner);
  const hidden = await page(owner, true);
  const file = await ok(author, "POST", `/api/uploads?pageId=${personal.id}`, {
    ws: author.ws, multipart: { file: { name: "a.png", mimeType: "image/png", buffer: PNG } },
  });
  const { access, refresh, clientId } = await oauthGrant(author, M);
  const outsider = await person(browser, "Cole Other");
  const ws = (id: string) => ({ "x-workspace": id });
  const list = async (token: string) => JSON.parse((await mcp(token, "list_workspaces")).text).workspaces.map((w: any) => w.id).sort();
  expect(await list(access)).toEqual([author.ws, owner.ws].sort());
  for (const id of [author.ws, owner.ws]) {
    expect((await ok(author, "GET", "/api/tokens", { ws: id })).apps.map((a: any) => a.clientId)).toContain(clientId);
    expect((await bearer(access, "GET", "/api/agent/me", undefined, ws(id))).json.workspace.id).toBe(id);
  }
  expect((await bearer(access, "GET", "/api/agent/me")).status).toBe(403);
  expect((await bearer(access, "GET", "/api/tree", undefined, ws(outsider.ws))).status).toBe(403);
  expect((await bearer(access, "GET", file.url, undefined, ws(author.ws))).status).toBe(200);
  expect((await bearer(access, "GET", file.url, undefined, ws(owner.ws))).status).toBe(404);
  const issueDownload = async (token: string) => {
    const response = await mcp(token, "download_file", { file_id: file.url, workspace_id: author.ws });
    expect(response.isError, response.text).toBe(false);
    const url = new URL(JSON.parse(response.text).download_url);
    expect(url.origin).toBe(M);
    return url.pathname + url.search;
  };
  const link = await issueDownload(access);
  expect((await fetch(M + link)).status).toBe(200);
  expect((await mcp(access, "download_file", { file_id: file.url, workspace_id: owner.ws })).isError).toBe(true);
  expect((await mcp(access, "list_pages", { workspace_id: outsider.ws })).isError).toBe(true);
  const tree = await mcp(access, "list_pages");
  expect(tree.text).toContain(personal.id);
  expect(tree.text).toContain(shared.id);
  expect(tree.text).not.toContain(hidden.id);
  const hits = JSON.parse((await mcp(access, "search", { query })).text).results;
  expect(hits).toHaveLength(2);
  expect(hits).toContainEqual(expect.objectContaining({ id: personal.id, workspace_id: author.ws }));
  expect(hits).toContainEqual(expect.objectContaining({ id: shared.id, workspace_id: owner.ws }));
  expect(JSON.parse((await mcp(access, "search", { query, limit: 1 })).text).results).toHaveLength(1);
  expect((await mcp(access, "search", { query, workspace_id: author.ws })).text).not.toContain(shared.id);
  expect((await mcp(access, "fetch", { id: `${M}/p/${shared.id}` })).text).toContain(owner.ws);
  expect((await mcp(access, "get_page", { page_id: hidden.id })).isError).toBe(true);
  expect((await mcp(access, "get_page", { page_id: personal.id, workspace_id: owner.ws })).isError).toBe(true);
  const title = `Destination ${T}`;
  expect((await mcp(access, "create_page", { title })).isError).toBe(true);
  expect((await mcp(access, "bulk_pages", { action: "duplicate", page_ids: [personal.id], workspace_id: owner.ws })).isError).toBe(true);
  expect((await mcp(access, "create_page", { title, workspace_id: outsider.ws })).isError).toBe(true);
  expect((await mcp(access, "create_page", { title, workspace_id: owner.ws })).isError).toBe(false);
  expect((await mcp(access, "list_pages", { workspace_id: owner.ws })).text).toContain(title);
  expect((await mcp(access, "list_pages", { workspace_id: author.ws })).text).not.toContain(title);
  await ok(owner, "DELETE", `/api/workspaces/${owner.ws}/members/${author.me.id}`);
  expect(await list(access)).toEqual([author.ws]);
  expect((await mcp(access, "get_page", { page_id: shared.id })).isError).toBe(true);
  const future = await ok(author, "POST", "/api/workspaces", { data: { name: "Later" } });
  expect(await list(access)).toEqual([author.ws, future.id].sort());
  expect((await mcp(access, "create_page", { title, workspace_id: future.id })).isError).toBe(false);
  await invite();
  expect((await mcp(access, "get_page", { page_id: shared.id })).isError).toBe(false);
  const rotate = async (token: string) => fetch(`${M}/oauth/token`, {
    method: "POST", body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: token, client_id: clientId }),
  });
  const fresh = await (await rotate(refresh)).json();
  expect(await list(fresh.access_token)).toEqual([author.ws, owner.ws, future.id].sort());
  expect((await mcp(fresh.access_token, "create_page", { title })).isError).toBe(true);
  const freshLink = await issueDownload(fresh.access_token);
  await ok(author, "DELETE", `/api/tokens/apps/${clientId}`, { ws: author.ws });
  expect((await fetch(M + freshLink)).status).toBe(404);
  expect((await bearer(fresh.access_token, "GET", "/api/tree", undefined, ws(author.ws))).status).toBe(401);
  expect((await rotate(fresh.refresh_token)).status).toBe(400);
  expect((await ok(author, "GET", "/api/tokens", { ws: future.id })).apps).toHaveLength(0);
});

test("OAuth from a single workspace includes future guest access and disconnects everywhere", async ({ browser }) => {
  const guest = await person(browser, "Lake Visitor");
  const { access, clientId } = await oauthGrant(guest, M);
  const host = await person(browser, "Bay Host");
  const shared = await ok(host, "POST", "/api/pages", { ws: host.ws, data: { title: "Guest reference" } });
  await ok(host, "POST", `/api/pages/${shared.id}/sharing/invite`, {
    ws: host.ws, data: { people: [{ userId: guest.me.id }], level: "view" },
  });
  const apps = (await ok(guest, "GET", "/api/tokens", { ws: host.ws })).apps;
  expect(apps).toEqual([expect.objectContaining({ clientId })]);
  const target = { page_id: shared.id, workspace_id: host.ws };
  expect((await mcp(access, "get_page", target)).text).toContain("Guest reference");
  expect((await mcp(access, "set_general_access", { ...target, level: "edit" })).isError).toBe(true);
  expect((await mcp(access, "bulk_pages", { workspace_id: host.ws, action: "trash", page_ids: [shared.id] })).isError).toBe(true);
  expect((await mcp(access, "update_page", { ...target, title: "Change" })).isError).toBe(true);
  await ok(guest, "DELETE", `/api/tokens/apps/${clientId}`, { ws: host.ws });
  expect((await bearer(access, "GET", "/api/tree", undefined, { "x-workspace": guest.ws })).status).toBe(401);
  expect((await ok(guest, "GET", "/api/tokens", { ws: host.ws })).apps).toHaveLength(0);
  expect((await ok(guest, "GET", "/api/tokens", { ws: guest.ws })).apps).toHaveLength(0);
});

test.describe("workspace picker", () => {

  test("desktop relaunch restores independent workspaces, tabs and an empty window", async ({ browser }) => {
    const p = await person(browser, "Robin Session");
    const note = await ok(p, "POST", "/api/pages", { ws: p.ws, data: { title: "Journal" } });
    const team = await ok(p, "POST", "/api/workspaces", { data: { name: "Studio" } });
    const create = (data: object) => ok(p, "POST", "/api/pages", { ws: team.id, data });
    const db = await create({ kind: "database", title: "Plans" });
    const row = await create({ parentId: db.id, title: "Outline" });
    const other = await create({ title: "Resources" });
    const ids = [0, 1, 2].map(i => i + ":" + crypto.randomUUID());
    const launch = async (id: string, path = "/") => {
      const page = await p.page.context().newPage();
      await page.addInitScript(id => {
        Object.defineProperty(navigator, "userAgent", { value: navigator.userAgent + " LiteracyDesktop/1" });
        document.addEventListener("readystatechange", () => { document.documentElement.dataset.desktopWindow = id; });
      }, id);
      await page.goto(path);
      await expect(page.locator(".lit-sidebar")).toBeVisible();
      return page;
    };
    const a = await launch(ids[0], "/p/" + row.id);
    await expect(a.locator(".lit-title")).toHaveValue(row.title);
    await treeItem(a, other.title).click({ button: "middle" });
    await expect(a.locator(".lit-tab-label")).toHaveText([row.title, other.title]);
    const b = await launch(ids[1], "/p/" + other.id);
    await expect(b.locator(".lit-title")).toHaveValue(other.title);
    const c = await launch(ids[2], "/p/" + note.id);
    await expect(c.locator(".lit-title")).toHaveValue(note.title);
    await c.getByRole("button", { name: "Close tab: " + note.title }).click();
    await expect(c.locator(".lit-empty-workspace")).toBeVisible();
    await Promise.all([a.close(), b.close(), c.close()]);
    // Same local storage, fresh session storage in every window.
    const [first, second, empty] = await Promise.all(ids.map(id => launch(id)));
    await expect(first.locator(".lit-title")).toHaveValue(row.title);
    await expect(first.locator(".lit-tab-label")).toHaveText([row.title, other.title]);
    await expect(second.locator(".lit-tab-label")).toHaveText([other.title]);
    await expect(second.locator(".lit-title")).toHaveValue(other.title);
    await expect(empty.locator(".lit-empty-workspace")).toBeVisible();
    await expect(treeItem(empty, note.title)).toBeVisible();
    await Promise.all([first.close(), second.close(), empty.close()]);
    await ok(p, "DELETE", `/api/pages/${db.id}`, { ws: team.id });
    const again = await launch(ids[0]);
    await expect(again.locator(".lit-empty-workspace")).toBeVisible();
    await expect(again.locator(".lit-tab-label")).toHaveText([other.title]);
    await again.close();
  });

  test("web tabs resume an active row, but never restore a trashed or foreign tab", async ({ browser }) => {
    const p = await person(browser, "Kris Reader");
    const { page } = p;
    await page.addInitScript(() => localStorage.setItem("lit:page-tabs", "on"));
    await ok(p, "PUT", "/api/settings", { data: { startPage: "empty" } });
    const foreign = await ok(p, "POST", "/api/pages", { ws: p.ws, data: { title: "Other workspace only" } });
    const team = await ok(p, "POST", "/api/workspaces", { data: { name: "Book club" } });
    const create = (data: object) => ok(p, "POST", "/api/pages", { ws: team.id, data });
    const db = await create({ kind: "database", title: "Book reviews" });
    const row = await create({ parentId: db.id, title: "Reading notes" });
    const other = await create({ parentId: db.id, title: "Book summary" });
    await open(p, `/p/${row.id}`);
    const tabs = page.getByRole("tablist", { name: "Page tabs" });
    await expect(tabs.getByRole("tab", { name: row.title })).toHaveAttribute("aria-selected", "true");
    const switchTo = async (id: string) => (await openMenu(p)).locator(`[data-workspace-id="${id}"]`).click();
    await switchTo(p.ws);
    await expect(wsName(p)).toHaveText("Kris's Literacy");

    // Simulate a stale tab from a cross-workspace link and duplicate URLs.
    const key = `lit:tabs:${p.me.id}:${team.id}`;
    await page.evaluate(({ key, pages }) => {
      sessionStorage.setItem(key, JSON.stringify({ pages, active: 3, pinned: 2 }));
    }, { key, pages: [foreign.id, other.id, row.id, row.id] });
    await switchTo(team.id);
    await expect(wsName(p)).toHaveText(team.name);
    await expect(tabs.getByRole("tab")).toHaveCount(3);
    await expect(tabs.getByRole("tab").first()).toHaveAccessibleName(other.title);
    await expect(tabs.getByRole("tab").first()).toHaveAttribute("aria-description", "Pinned");
    await expect(tabs.getByRole("tab").last()).toHaveAttribute("aria-selected", "true");
    await expect(page).toHaveURL(pageRoute(row.id));
    await expect(page.locator(".lit-title")).toHaveValue(row.title);

    await switchTo(p.ws);
    await expect(wsName(p)).toHaveText("Kris's Literacy");
    await ok(p, "DELETE", `/api/pages/${db.id}`, { ws: team.id });
    await switchTo(team.id);
    await expect(wsName(p)).toHaveText(team.name);
    await expect(tabs).toHaveCount(0);
    await expect(page.locator(".lit-empty-workspace")).toBeVisible();
  });
});

test.describe("ending automatic enrollment on a shared installation", () => {
  test("keeps its workspace, pages, members and tokens; ALLOWED_EMAILS still limits sign-up", async ({ browser }) => {
    test.setTimeout(120_000);
    const dir = path.join(RUN, "workspaces-enrollment");
    await freshData(ENROLL_PORT, dir);
    const mark = people.length;
    let s = await startServer(ENROLL_PORT, dir, { AUTO_JOIN_WORKSPACE: "default" });
    try {
      // Shared workspace used first by an agent: it still gets the starter pages.
      const zed = await person(browser, "Zed Owner", s.url, { bootstrap: false });
      const zTok = (await ok(zed, "POST", "/api/tokens", { data: { name: "agent" } })).token as string;
      const first = await mcp(zTok, "list_pages", {}, s.url);
      expect(first.text).toContain("Welcome to Literacy");
      const yan = await person(browser, "Yan Member", s.url);
      const kept = await ok(zed, "POST", "/api/pages", { data: { title: `Kept page ${T}` } });
      const before = await ok(zed, "GET", "/api/bootstrap");
      expect(before.workspace.id).toBe("default");
      // Enrollment changes preserve ownership of the default workspace.
      expect(before.role).toBe("owner");
      expect(before.workspace.name).toBe("Zed's Literacy");
      expect(before.canDeleteWorkspace).toBe(false);
      expect(before.workspaces.map((w: any) => w.id)).toEqual(["default"]);
      expect(before.canCreateWorkspace).toBe(true);
      await s.stop();

      s = await startServer(ENROLL_PORT, dir, { ALLOW_EXTERNAL_INVITES: "true", ALLOWED_EMAILS: "zed.owner@local,yan.member@local,xia.new@local" });
      const after = await ok(zed, "GET", "/api/bootstrap");
      expect(after.workspace).toEqual(before.workspace);
      expect(after.role).toBe("owner");
      expect(after.canDeleteWorkspace).toBe(true);
      expect(after.tree.map((n: any) => n.id).sort()).toEqual(before.tree.map((n: any) => n.id).sort());
      expect(after.users.map((u: any) => u.id).sort()).toEqual(before.users.map((u: any) => u.id).sort());
      expect(after.tree.filter((n: any) => n.title === "Welcome to Literacy")).toHaveLength(1);
      const yb = await ok(yan, "GET", "/api/bootstrap");
      expect(yb.workspace.id).toBe("default");
      expect(yb.role).toBe("member");
      expect((await bearer(zTok, "GET", "/api/agent/me", undefined, {}, s.url)).json.workspace.id).toBe("default");
      expect((await bearer(zTok, "GET", `/api/pages/${kept.id}`, undefined, {}, s.url)).status).toBe(200);
      await open(zed);
      await expect(wsName(zed)).toHaveText(before.workspace.name);
      await expect(treeItem(zed.page, `Kept page ${T}`)).toBeVisible();

      // Someone new who may sign up gets a workspace of their own and sees nothing of this one.
      const xia = await person(browser, "Xia New", s.url);
      const xb = await ok(xia, "GET", "/api/bootstrap");
      expect(xb.workspace.name).toBe("Xia's Literacy");
      expect(xb.workspace.id).not.toBe("default");
      expect(await status(xia, "GET", `/api/pages/${kept.id}`)).toBe(404);
      expect(await status(xia, "GET", "/api/tree", { ws: "default" })).toBe(403);

      // Outside collaborators need an invitation and cannot create workspaces.
      expect((await fetch(s.url + "/auth/dev", { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Walt Outsider" }) })).status).toBe(403);
      await ok(zed, "POST", "/api/workspaces/default/invites", { data: { emails: ["walt.outsider@local"], role: "member" } });
      const walt = await person(browser, "Walt Outsider", s.url);
      await walt.page.goto("/");
      await expect(walt.page.locator(".lit-ws-none .lit-workspace-invitation")).toContainText(before.workspace.name);
      await walt.page.getByRole("button", { name: "Accept", exact: true }).click();
      await expect(wsName(walt)).toHaveText(before.workspace.name);
      const wb = await ok(walt, "GET", "/api/bootstrap");
      expect(wb.canCreateWorkspace).toBe(false);
      expect(wb.workspaces.map((w: any) => w.id)).toEqual(["default"]);
      expect(await status(walt, "POST", "/api/workspaces", { data: { name: "Mine" } })).toBe(403);
      const menu = await openMenu(walt);
      await expect(menu.getByText("New workspace")).toHaveCount(0);
      await walt.page.keyboard.press("Escape");

      // Zed removes Walt: his only workspace is gone, and the app says why.
      const notice = `You were removed from ${before.workspace.name}. Ask an owner to invite you again.`;
      expect(await status(zed, "DELETE", `/api/workspaces/default/members/${walt.me.id}`)).toBe(200);
      const gone = await req(walt, "GET", "/api/bootstrap");
      expect(gone.status()).toBe(403);
      expect(await gone.json()).toEqual({ error: notice, code: "no_workspace" });
      await walt.page.reload();
      await expect(walt.page.locator(".lit-ws-none")).toContainText(notice);
      // Invited again, he is back.
      await ok(zed, "POST", "/api/workspaces/default/invites", { data: { emails: ["walt.outsider@local"], role: "member" } });
      await walt.page.getByRole("button", { name: "Accept", exact: true }).click();
      await expect(wsName(walt)).toHaveText(before.workspace.name);
    } finally {
      // Their pages would keep calling a server that is gone.
      for (const p of people.splice(mark)) await p.page.context().close();
      await s.stop();
    }
  });
});

// ---------------------------------------------------------------------------
// Shared onboarding: owners manage people too.

const TEAM_PORT = E2E + 2;
const S = `http://localhost:${TEAM_PORT}`;
const TEAM_DIR = path.join(RUN, "workspaces-team");
const LISTED = "ann.owner@local,bob.lister@local,cat.leaver@local,gus.listed@local";

/** The /events socket, opened with a session cookie. */
function eventsSocket(base: string, cookie: string) {
  const ws = new WebSocket(`${base.replace(/^http/, "ws")}/events`, { headers: { cookie } });
  const opened = new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
  const closed = new Promise<number>((resolve) => ws.once("close", (code) => resolve(code)));
  return { ws, opened, closed };
}

async function oauthGrant(p: Pick<Person, "page">, base: string) {
  const reg = await (
    await fetch(`${base}/oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "Laptop Agent", redirect_uris: [CALLBACK], token_endpoint_auth_method: "none" }),
    })
  ).json();
  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  // Consent in a tab of its own: the redirect to the (fake) client's callback ends there, and
  // can't interrupt what the test does next in the person's main tab (Firefox).
  const page = await p.page.context().newPage();
  await page.goto(
    `${base}/oauth/authorize?${new URLSearchParams({
      response_type: "code",
      client_id: reg.client_id,
      redirect_uri: CALLBACK,
      code_challenge: challenge,
      code_challenge_method: "S256",
      state: "s1",
      resource: `${base}/mcp`,
    })}`,
  );
  await expect(page.locator("h1")).toContainText("Connect Laptop Agent?");
  await expect(page.locator("[name=workspace]")).toHaveCount(0);
  await expect(page.getByText("all current and future workspaces", { exact: true })).toBeVisible();
  const cbReq = page.waitForRequest((r) => r.url().startsWith(CALLBACK));
  await page.getByRole("button", { name: "Allow" }).click();
  const code = new URL((await cbReq).url()).searchParams.get("code")!;
  await page.close();
  const tok = await (
    await fetch(`${base}/oauth/token`, {
      method: "POST",
      body: new URLSearchParams({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: reg.client_id, redirect_uri: CALLBACK }),
    })
  ).json();
  return { access: tok.access_token as string, refresh: tok.refresh_token as string, clientId: reg.client_id as string };
}

const team = { ALLOWED_EMAILS: LISTED, ALLOW_EXTERNAL_INVITES: "true", AUTO_JOIN_WORKSPACE: "default" };

test.describe("people in a shared workspace", () => {
  test.use({ keepPages: true });
  let s: Srv;
  let ann: Person, bob: Person, cat: Person, dan: Person, eve: Person;
  const roleIn = async (p: Person) => (await ok(p, "GET", "/api/bootstrap")).role as string;
  const row = (settings: ReturnType<Page["locator"]>, p: Person) => settings.locator(`.lit-ws-member[data-user-id="${p.me.id}"]`);
  const pick = (p: Person, label: string) => p.page.locator(".lit-ws-role-menu").getByText(label, { exact: true }).click();
  const signInAgain = async (p: Person) => expect((await p.page.request.post("/auth/dev", { data: { name: p.name } })).ok()).toBeTruthy();

  let firstPerson: number;
  test.beforeAll(async () => {
    firstPerson = people.length;
    await freshData(TEAM_PORT, TEAM_DIR);
    s = await startServer(TEAM_PORT, TEAM_DIR, team);
  });

  test.afterAll(async () => {
    // Stop this suite's live browser sessions before shutting down their server.
    for (const p of people.splice(firstPerson)) await p.page.context().close();
    await s?.stop();
  });

  test("the first person to sign in owns a fresh install; owners change roles in Settings > Members @smoke", async ({ browser }) => {
    test.setTimeout(90_000);
    ann = await person(browser, "Ann Owner", S);
    bob = await person(browser, "Bob Lister", S);
    cat = await person(browser, "Cat Leaver", S);
    const boot = await ok(ann, "GET", "/api/bootstrap");
    expect(boot.role).toBe("owner");
    expect(boot.canDeleteWorkspace).toBe(false);
    expect(boot.workspace).toMatchObject({ id: "default", name: "Ann's Literacy" });
    expect(await roleIn(bob)).toBe("member");
    expect(await roleIn(cat)).toBe("member");

    // Ann makes Bob a guest from the Members tab.
    await open(ann);
    await expect(wsName(ann)).toHaveText("Ann's Literacy");
    const menu = await openMenu(ann);
    await expect(menu.getByText("New workspace")).toBeVisible();
    await menu.getByRole("button", { name: "Invite members" }).click();
    const settings = ann.page.locator(".lit-ws-settings");
    await expect(settings.locator("input[name=invite-emails]")).toBeVisible();
    const bobRole = row(settings, bob).locator(".lit-ws-role");
    await expect(bobRole).toContainText("Member");
    await bobRole.click();
    await pick(ann, "Guest");
    // He moves to the Guests list.
    await expect(bobRole).toHaveCount(0);
    await peopleList(settings, "guests");
    await expect(bobRole).toContainText("Guest");
    expect(await roleIn(bob)).toBe("guest");
    expect(await ok(bob, "GET", "/api/tree")).toEqual([]);
    // ALLOWED_EMAILS lists Bob, but signing in again doesn't undo an owner's choice.
    await signInAgain(bob);
    expect(await roleIn(bob)).toBe("guest");
    // Owner, then member again.
    await bobRole.click();
    await pick(ann, "Workspace owner");
    await peopleList(settings, "members");
    await expect(bobRole).toContainText("Workspace owner");
    expect(await roleIn(bob)).toBe("owner");
    expect((await ok(bob, "GET", "/api/workspaces/default/members")).canManage).toBe(true);
    await bobRole.click();
    await pick(ann, "Member");
    await expect(bobRole).toContainText("Member");
    expect(await roleIn(bob)).toBe("member");
    await ann.page.keyboard.press("Escape");

    // Members see the list but don't manage it; the last owner can't step down or be removed.
    const asCat = await ok(cat, "GET", "/api/workspaces/default/members");
    expect(asCat.canManage).toBe(false);
    expect(asCat.members.map((m: any) => [m.name, m.role])).toEqual([
      ["Cat Leaver", "member"],
      ["Ann Owner", "owner"],
      ["Bob Lister", "member"],
    ]);
    expect(await status(cat, "PATCH", `/api/workspaces/default/members/${bob.me.id}`, { data: { role: "guest" } })).toBe(403);
    expect(await status(cat, "DELETE", `/api/workspaces/default/members/${bob.me.id}`)).toBe(403);
    expect(await status(cat, "POST", "/api/workspaces/default/invites", { data: { emails: ["x@example.com"], role: "member" } })).toBe(403);
    expect(await status(ann, "PATCH", `/api/workspaces/default/members/${ann.me.id}`, { data: { role: "member" } })).toBe(400);
    expect(await status(ann, "DELETE", `/api/workspaces/default/members/${ann.me.id}`)).toBe(400);
    expect(await roleIn(ann)).toBe("owner");
    // Enrollment does not disable creation or allow invalid workspace headers.
    expect(boot.canCreateWorkspace).toBe(true);
    expect(await status(ann, "DELETE", "/api/workspaces/default", { data: { confirm: boot.workspace.name } })).toBe(403);
    expect((await ok(ann, "GET", "/api/workspaces")).map((w: any) => w.id)).toEqual(["default"]);
    expect(await status(cat, "GET", "/api/bootstrap", { ws: "elsewhere" })).toBe(403);

    // Members can leave, but cannot invite others or change roles.
    await open(cat);
    const catMenu = await openMenu(cat);
    await expect(catMenu.getByRole("button", { name: "Invite members" })).toHaveCount(0);
    await catMenu.getByRole("button", { name: "Settings" }).click();
    const catSettings = cat.page.locator(".lit-ws-settings");
    await expect(catSettings.getByRole("button", { name: "Leave workspace" })).toBeVisible();
    await catSettings.getByRole("tab", { name: "People" }).click();
    await expect(row(catSettings, ann)).toContainText("Workspace owner");
    await expect(catSettings.locator(".lit-ws-role")).toHaveCount(0);
    await expect(catSettings.locator("input[name=invite-emails]")).toHaveCount(0);
    await cat.page.keyboard.press("Escape");
  });

  test("owners invite by email; an invited email gets in with that role even if ALLOWED_EMAILS doesn't list it", async ({ browser }) => {
    test.setTimeout(90_000);
    const danEmail = "dan.guest@local";
    await open(ann);
    await ann.page.bringToFront();
    await grantClipboard(ann.page);
    const settings = await openSettings(ann, "Invite members");
    await expect(settings).toContainText("Literacy doesn’t send email. This link works only on this device.");
    await settings.locator("input[name=invite-emails]").fill(danEmail);
    await settings.locator(".lit-ws-invite-role").click();
    await pick(ann, "Guest");
    await settings.getByRole("button", { name: "Invite", exact: true }).click();
    const pending = settings.locator(`.lit-ws-invite[data-email="${danEmail}"]`);
    await expect(pending).toContainText("Invited");
    await expect(pending).toContainText("Guest");
    await expect(ann.page.locator(".lit-toast", { hasText: "No email sent" })).toBeVisible();
    // Guests must receive the server address, never a link that makes them members.
    await settings.getByRole("button", { name: "Copy server URL" }).click();
    await expect(ann.page.locator(".lit-toast", { hasText: "Server URL copied" })).toBeVisible();
    expect(await ann.page.evaluate(() => navigator.clipboard.readText())).toBe(S);
    await ann.page.keyboard.press("Escape");
    await ok(ann, "POST", "/api/workspaces/default/invites", { data: { emails: ["eve.member@local"], role: "member" } });
    await ok(ann, "POST", "/api/workspaces/default/invites", { data: { emails: ["fay.pending@local"], role: "guest" } });

    dan = await person(browser, "Dan Guest", S);
    eve = await person(browser, "Eve Member", S);
    await acceptInvitation(dan, "default");
    await acceptInvitation(eve, "default");
    expect(await roleIn(dan)).toBe("guest");
    expect(await roleIn(eve)).toBe("member");
    expect(await ok(dan, "GET", "/api/tree")).toEqual([]);
    expect((await ok(eve, "GET", "/api/tree")).map((n: any) => n.title)).toContain("Welcome to Literacy");
    await signInAgain(eve);
    await signInAgain(dan);
    expect(await roleIn(eve)).toBe("member");
    expect(await roleIn(dan)).toBe("guest");

    // They are people now; Fay's invite still waits.
    const again = await openSettings(ann, "Invite members");
    await expect(row(again, eve).locator(".lit-ws-role")).toContainText("Member");
    await peopleList(again, "guests");
    await expect(row(again, dan).locator(".lit-ws-role")).toContainText("Guest");
    await expect(again.locator(`.lit-ws-invite[data-email="${danEmail}"]`)).toHaveCount(0);
    await expect(again.locator('.lit-ws-invite[data-email="fay.pending@local"]')).toBeVisible();
    await ann.page.keyboard.press("Escape");
  });

  test("removal revokes only that workspace and keeps the account and shared pages", async () => {
    test.setTimeout(120_000);
    const getting = (await ok(ann, "GET", "/api/tree")).find((n: any) => n.title === "Welcome to Literacy");
    // Cat wrote a page for everyone; Ann shared a private page with her.
    const catPage = await ok(cat, "POST", "/api/pages", { data: { title: `Cat's notes ${T}` } });
    const annPrivate = await ok(ann, "POST", "/api/pages", { data: { title: `Ann private ${T}`, isPrivate: true } });
    await ok(ann, "POST", `/api/pages/${annPrivate.id}/sharing/invite`, { data: { people: [{ userId: cat.me.id }], level: "edit" } });
    expect(await status(cat, "GET", `/api/pages/${annPrivate.id}`)).toBe(200);

    // Cat has an API token, an OAuth connection, the app open on that page, an editor and an /events socket.
    const tok = await token(cat, "default", "Cat laptop");
    expect((await bearer(tok, "GET", "/api/agent/me", undefined, {}, S)).status).toBe(200);
    const grant = await oauthGrant(cat, S);
    expect((await bearer(grant.access, "GET", "/api/agent/me", undefined, {}, S)).status).toBe(200);
    await open(cat, `/p/${annPrivate.id}`);
    await expect(cat.page.locator(".lit-title")).toHaveValue(`Ann private ${T}`);
    const conn = await collabOutcome(cat.cookie, getting.id, S);
    expect(conn.outcome).toBe("synced");
    let collabClosed = false;
    conn.c.provider.on("close", () => (collabClosed = true));
    const events = eventsSocket(S, cat.cookie);
    await events.opened;

    // Ann removes Cat in Settings > Members.
    await open(ann);
    const settings = await openSettings(ann, "Invite members");
    await row(settings, cat).locator(".lit-ws-role").click();
    await ann.page.locator(".lit-ws-role-menu .lit-ws-remove").click();
    await expect(row(settings, cat)).toHaveCount(0);
    await ann.page.keyboard.press("Escape");

    // The account stays signed in. The page editor and both grants lose access.
    await expect.poll(() => collabClosed).toBe(true);
    conn.c.close();
    events.ws.close();
    expect(await status(cat, "GET", "/api/bootstrap", { ws: "default" })).toBe(403);
    expect((await (await cat.page.request.get("/auth/me")).json()).user.id).toBe(cat.me.id);
    expect((await bearer(tok, "GET", "/api/agent/me", undefined, {}, S)).status).toBe(401);
    // The open app may already have created a personal workspace. The
    // account grant must immediately lose the removed workspace either way.
    const removed = await bearer(grant.access, "GET", "/api/agent/me", undefined, { "x-workspace": "default" }, S);
    expect([401, 403]).toContain(removed.status);
    const denied = await collabOutcome(cat.cookie, getting.id, S);
    expect(denied.outcome).toBe("denied");
    denied.c.close();


    // Her page stays; Ann's private page is no longer shared with her.
    expect((await ok(ann, "GET", `/api/pages/${catPage.id}`)).page.title).toBe(`Cat's notes ${T}`);
    expect(JSON.stringify(await ok(ann, "GET", `/api/pages/${annPrivate.id}/sharing`))).not.toContain(cat.me.id);
    expect((await ok(ann, "GET", "/api/workspaces/default/members")).members.map((m: any) => m.id)).not.toContain(cat.me.id);

    // Returning users may create their own workspace. They are never re-enrolled.
    await signInAgain(cat);
    const own = await ok(cat, "GET", "/api/bootstrap");
    expect(own.role).toBe("owner");
    expect(own.workspace.id).not.toBe("default");
    expect(own.tree).toEqual([]);
    const refresh = await fetch(`${S}/oauth/token`, {
      method: "POST",
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: grant.refresh, client_id: grant.clientId }),
    });
    expect(refresh.status).toBe(200);
    const fresh = (await refresh.json()).access_token;
    expect((await bearer(fresh, "GET", "/api/agent/me", undefined, {}, S)).json.workspace.id).toBe(own.workspace.id);
    expect((await bearer(fresh, "GET", "/api/tree", undefined, { "x-workspace": "default" }, S)).status).toBe(403);
    expect((await mcp(fresh, "get_page", { page_id: annPrivate.id }, S)).isError).toBe(true);
    expect(await status(cat, "GET", `/api/pages/${annPrivate.id}`)).toBe(404);
    // Nobody can give her a page meanwhile (by account or by email), not even an owner.
    for (const person of [{ userId: cat.me.id }, { email: cat.me.email }]) {
      const r = await req(ann, "POST", `/api/pages/${annPrivate.id}/sharing/invite`, { data: { people: [person], level: "view" } });
      expect(r.status()).toBe(403);
      expect((await r.json()).error).toBe("Cat Leaver was removed from Ann's Literacy. An owner can invite them again in Settings > Members.");
    }
    expect(await status(ann, "PATCH", `/api/pages/${annPrivate.id}/sharing/people`, { data: { type: "user", id: cat.me.id, level: "view" } })).toBe(403);

    // After rejoining, only the account grant follows her. Private shares and the old personal token stay revoked.
    const again = await openSettings(ann, "Invite members");
    await again.locator("input[name=invite-emails]").fill(cat.me.email);
    await again.getByRole("button", { name: "Invite", exact: true }).click();
    await expect(again.locator(`.lit-ws-invite[data-email="${cat.me.email}"]`)).toBeVisible();
    await acceptInvitation(cat, "default");
    await expect(row(again, cat).locator(".lit-ws-role")).toContainText("Member");
    await ann.page.keyboard.press("Escape");
    expect((await ok(cat, "GET", "/api/bootstrap", { ws: "default" })).role).toBe("member");
    expect((await ok(cat, "GET", "/api/workspaces")).map((w: any) => w.id)).toContain(own.workspace.id);
    expect(await status(cat, "GET", `/api/pages/${annPrivate.id}`)).toBe(404);
    expect((await bearer(fresh, "GET", "/api/tree", undefined, { "x-workspace": "default" }, S)).status).toBe(200);
    expect((await mcp(fresh, "get_page", { page_id: annPrivate.id }, S)).isError).toBe(true);
    expect((await bearer(tok, "GET", "/api/agent/me", undefined, {}, S)).status).toBe(401);

    // Eve, whom only an invite let in, is removed by API, and can't sign in either.
    expect(await status(ann, "DELETE", `/api/workspaces/default/members/${eve.me.id}`)).toBe(200);
    expect(await status(eve, "GET", "/api/bootstrap")).toBe(403);
    expect((await eve.page.request.post("/auth/dev", { data: { name: "Eve Member" }, failOnStatusCode: false })).status()).toBe(403);
  });

  test("restarting with strict admission blocks external collaborators and preserves workspace roles", async () => {
    test.setTimeout(90_000);
    for (const p of [ann, bob, cat, dan, eve]) await p.page.goto("about:blank");
    const danToken = await token(dan, "default", "guest");
    await s.stop();
    s = await startServer(TEAM_PORT, TEAM_DIR, { ...team, ALLOW_EXTERNAL_INVITES: "false" });
    expect(await status(dan, "GET", "/api/bootstrap")).toBe(401);
    expect((await bearer(danToken, "GET", "/api/agent/me", undefined, {}, S)).status).toBe(401);
    for (const email of [dan.me.email, "fay.pending@local", "zed.stranger@local"]) {
      expect((await dan.page.request.post("/auth/dev", { data: { email } })).status()).toBe(403);
    }
    expect(await status(ann, "POST", "/api/workspaces/default/invites", { data: { emails: [dan.me.email] } })).toBe(403);
    const note = await ok(ann, "POST", "/api/pages", { data: { title: "Strict invitations" } });
    for (const target of [{ userId: dan.me.id }, { email: "outside@example.test" }]) {
      expect(await status(ann, "POST", `/api/pages/${note.id}/sharing/invite`, { data: { people: [target] } })).toBe(403);
    }
    expect(await roleIn(ann)).toBe("owner");
    expect(await roleIn(bob)).toBe("member");
  });
});

test("switching workspaces clears undo, even for a workspace-wide favorite", async ({ browser }) => {
  const a = await person(browser, "History isolation");
  const original = await ok(a, "POST", "/api/pages", { ws: a.ws, data: { title: "First workspace" } });
  await a.page.goto(`/p/${original.id}`);
  await a.page.locator(".lit-topbar-fav").click();
  await expect(a.page.locator(".lit-topbar-fav")).toHaveAttribute("title", /Remove/);
  await (await openMenu(a)).getByText("New workspace").click();
  await a.page.locator("input[name=new-workspace-name]").fill("History two");
  await a.page.getByRole("button", { name: "Create workspace" }).click();
  await expect(wsName(a)).toHaveText("History two");
  // An empty history leaves Edit > Undo unhandled, with no old writer called.
  expect(await a.page.evaluate(() => document.dispatchEvent(new Event("literacy:undo", { cancelable: true })))).toBe(true);
  expect(await ok(a, "GET", "/api/favorites", { ws: a.ws })).toContainEqual(expect.objectContaining({ id: original.id }));
});

test("dormant private roots return only to the same member, never a guest or a new account", async ({ browser }) => {
  const owner = await person(browser, "Archive owner");
  const member = await person(browser, "Returning writer");
  const ws = owner.ws;
  const invite = async (p: Person, role: "member" | "guest") => {
    await ok(owner, "POST", `/api/workspaces/${ws}/invites`, { ws, data: { emails: [p.me.email], role } });
    await acceptInvitation(p, ws);
  };
  await invite(member, "member");
  const root = await ok(member, "POST", "/api/pages", { ws, data: { title: "Personal", isPrivate: true } });
  const child = await ok(member, "POST", "/api/pages", { ws, data: { title: "Nested", parentId: root.id } });
  const reader = await person(browser, "Temporary reader");
  await ok(member, "POST", `/api/pages/${root.id}/sharing/invite`, {
    ws, data: { people: [{ userId: reader.me.id }], level: "view" },
  });
  const unrelated = await ok(owner, "POST", "/api/pages", { ws, data: { title: "Borrowed", isPrivate: true } });
  await ok(owner, "POST", `/api/pages/${unrelated.id}/sharing/invite`, {
    ws, data: { people: [{ userId: member.me.id }], level: "full" },
  });
  const read = (p: Person, id: string) => status(p, "GET", "/api/pages/" + id);
  const route = `/api/workspaces/${ws}/members/${member.me.id}`;
  expect(await read(member, unrelated.id)).toBe(200);
  await ok(owner, "DELETE", route, { ws });
  expect(await read(member, child.id)).toBe(404);
  expect(await read(owner, root.id)).toBe(404);
  // A remaining viewer deleting their account cannot erase the absent writer's page.
  expect(await read(reader, child.id)).toBe(200);
  await ok(reader, "DELETE", "/api/account", { data: { confirm: reader.me.email } });
  await invite(member, "guest");
  expect(await read(member, root.id)).toBe(404);
  await ok(owner, "PATCH", route, { ws, data: { role: "member" } });
  expect(await read(member, root.id)).toBe(200);
  expect(await read(member, child.id)).toBe(200);
  expect(await read(owner, child.id)).toBe(404);
  expect(await read(member, unrelated.id)).toBe(404);
  await ok(member, "POST", `/api/workspaces/${ws}/leave`, { ws });
  expect(await read(member, child.id)).toBe(404);
  await invite(member, "member");
  expect(await read(member, child.id)).toBe(200);
  await ok(owner, "DELETE", route, { ws });
  await ok(member, "DELETE", "/api/account", { data: { confirm: member.me.email } });
  const replacement = await person(browser, "Returning writer");
  expect(replacement.me.id).not.toBe(member.me.id);
  await invite(replacement, "member");
  expect(await read(replacement, root.id)).toBe(404);
  expect(await read(replacement, child.id)).toBe(404);
});
