// Speed, checked without timing anything: the network is held (requests wait, live documents
// stop syncing) and the page must still show what a fast app shows from memory; requests and
// sockets are counted. Also the rules that keep the shared live connection safe:
// access per document, revoked access and reconnecting.
import fs from "node:fs";
import path from "node:path";
import type { Browser, BrowserContext, Page, Route, WebSocketRoute } from "@playwright/test";
import { test, expect, signIn, pageErrors, watchErrors, apiPage, uniq, treeItem, editor } from "./fixtures";
import { ySharedSocket, yAppendParagraph, yText, first, sleep } from "./yclient";

const base = () => `http://localhost:${process.env.E2E_PORT ?? 3100}`;

type Person = { page: Page; me: { id: string; name: string }; cookie: string };

async function person(browser: Browser, name: string, setup?: (ctx: BrowserContext, page: Page) => Promise<void>): Promise<Person> {
  let page: Page;
  if (setup) {
    // Routes must be in place before the app opens its sockets.
    const ctx = await browser.newContext({ baseURL: base(), viewport: { width: 1440, height: 900 } });
    page = await ctx.newPage();
    watchErrors(page);
    await setup(ctx, page);
    expect((await page.request.post("/auth/dev", { data: { name } })).ok()).toBeTruthy();
    await page.goto("/");
    await expect(page.locator(".lit-sidebar")).toBeVisible();
  } else page = await signIn(browser, name);
  const me = (await (await page.request.get("/auth/me")).json()).user;
  const cookie = (await page.context().cookies()).map((c) => `${c.name}=${c.value}`).join("; ");
  return { page, me, cookie };
}

async function done(...people: Person[]) {
  for (const p of people) expect(pageErrors(p.page), `browser errors for ${p.me.name}`).toEqual([]);
  for (const p of people) await p.page.context().close();
}

async function setContent(page: Page, id: string, markdown: string) {
  const r = await page.request.put(`/api/agent/pages/${id}/content`, { data: { markdown } });
  expect(r.ok(), await r.text()).toBeTruthy();
}

const markdownOf = async (page: Page, id: string) => (await page.request.get(`/api/pages/${id}/markdown`)).text();

/** API requests the page makes, as "METHOD /path?query". */
function recordRequests(page: Page) {
  const list: string[] = [];
  page.on("request", (r) => {
    const u = new URL(r.url());
    if (u.pathname.startsWith("/api/")) list.push(`${r.method()} ${u.pathname}${u.search}`);
  });
  return list;
}

/** Hold matching requests until release() (they stay in flight, as on a very slow network). */
async function hold(page: Page, pattern: string | RegExp) {
  const held: Route[] = [];
  let on = true;
  const handler = (route: Route) => (on ? void held.push(route) : void route.continue());
  await page.route(pattern, handler);
  return {
    held,
    release: async () => {
      on = false;
      await page.unroute(pattern, handler);
      for (const r of held.splice(0)) await r.continue().catch(() => {});
    },
  };
}

// ---- the live documents socket, seen from the test (Hocuspocus messages)

/** Document name and message type of a Hocuspocus message (lib0 encoding). */
function parse(m: string | Buffer) {
  if (typeof m === "string") return null;
  let i = 0;
  const varUint = () => {
    let n = 0;
    let mult = 1;
    for (;;) {
      const b = m[i++];
      n += (b & 0x7f) * mult;
      mult *= 128;
      if (b < 0x80) return n;
    }
  };
  const len = varUint();
  const name = m.subarray(i, i + len).toString("utf8").split("\0")[0];
  i += len;
  const type = varUint();
  const sub = type === 0 ? varUint() : -1; // Sync: 0 step 1, 1 step 2, 2 update
  return { name, type, sub };
}

/**
 * Routes the app's /collab socket through the test: `block` stops connecting to the server (a
 * dropped network), `freeze` stops passing messages, `drop()` closes the page's current socket.
 * `seen` has every message with its direction.
 */
function collabRoute() {
  const state = {
    block: false,
    freeze: false,
    sockets: 0,
    current: null as WebSocketRoute | null,
    seen: [] as { dir: "up" | "down"; name: string; type: number; sub: number }[],
    waiters: [] as { test: (m: { dir: string; name: string; type: number; sub: number }) => boolean; resolve: () => void }[],
  };
  const note = (dir: "up" | "down", m: string | Buffer) => {
    const p = parse(m);
    if (!p) return;
    const entry = { dir, ...p };
    state.seen.push(entry);
    state.waiters = state.waiters.filter((w) => (w.test(entry) ? (w.resolve(), false) : true));
  };
  const handler = (ws: WebSocketRoute) => {
    state.sockets++;
    state.current = ws;
    if (state.block) return; // the page's socket opens, and nothing ever answers
    const server = ws.connectToServer();
    const toServer: (string | Buffer)[] = [];
    const toPage: (string | Buffer)[] = [];
    ws.onMessage((m) => {
      note("up", m);
      if (state.freeze) toServer.push(m);
      else server.send(m);
    });
    server.onMessage((m) => {
      note("down", m);
      if (state.freeze) toPage.push(m);
      else ws.send(m);
    });
  };
  return {
    state,
    handler,
    drop: async () => state.current?.close(),
    /** Resolves when a message like this passes (from now on). */
    next: (test: (m: { dir: string; name: string; type: number; sub: number }) => boolean) =>
      new Promise<void>((resolve) => state.waiters.push({ test, resolve })),
  };
}

const stats = (page: Page) =>
  page.evaluate(() => (window as any).literacyDebug.collab.stats() as { socket: string | null; docs: { pageId: string; users: number; pending: number }[] });

/** Open a page from the sidebar (in-app navigation, like a person does). */
async function openFromSidebar(page: Page, title: string) {
  await treeItem(page, title).click();
  await expect(page.locator(".lit-title")).toHaveValue(title);
}

// ---------------------------------------------------------------------------

test.describe("speed: switching pages", () => {
  test("pages opened before show at once with the network held; one socket; one visit per switch", async ({ browser }) => {
    const route = collabRoute();
    const ann = await person(browser, uniq("Ann"), (ctx) => ctx.routeWebSocket(/\/collab$/, route.handler));
    const pages = [];
    for (let i = 0; i < 4; i++) {
      const p = await apiPage(ann.page, { title: uniq(`Switch ${i}`) });
      await setContent(ann.page, p.id, `Body of page ${i}.`);
      pages.push(p);
    }
    for (const p of pages) await expect(treeItem(ann.page, p.title)).toBeVisible();
    const reqs = recordRequests(ann.page);

    // First visits: each page's details once, its live document over the one socket.
    for (const [i, p] of pages.entries()) {
      await openFromSidebar(ann.page, p.title);
      await expect(await editor(ann.page)).toContainText(`Body of page ${i}.`);
    }
    // Second visits with every API request held and the live documents frozen: title and
    // content still show at once, from memory.
    const api = await hold(ann.page, /\/api\//);
    route.state.freeze = true;
    for (const [i, p] of pages.entries()) {
      await openFromSidebar(ann.page, p.title);
      await expect(await editor(ann.page)).toContainText(`Body of page ${i}.`);
    }
    route.state.freeze = false;
    await api.release();

    expect(route.state.sockets, "live document sockets").toBe(1);
    const detailGets = reqs.filter((r) => /^GET \/api\/pages\/[a-z0-9]+$/.test(r));
    for (const p of pages) expect(detailGets.filter((r) => r.endsWith(p.id)).length, `details of ${p.title}`).toBeLessThanOrEqual(1);
    expect(reqs.filter((r) => r === "POST /api/recent"), "visits").toHaveLength(8);
    expect(reqs.filter((r) => r.startsWith("GET /api/bootstrap")), "sidebar reloads").toHaveLength(0);
    await done(ann);
  });

  test("a burst of new database rows from an agent reloads neither the sidebar nor the page", async ({ user: page }) => {
    const db = await apiPage(page, { title: uniq("Busy db"), kind: "database" });
    await page.goto(`/p/${db.id}`);
    await expect(page.locator(".lit-db-table, .lit-db").first()).toBeVisible();
    const sentinel = await apiPage(page, { title: uniq("Sentinel") });
    await expect(treeItem(page, sentinel.title)).toBeVisible();
    const reqs = recordRequests(page);
    for (let i = 0; i < 100; i++) {
      const r = await page.request.post("/api/pages", { data: { parentId: db.id, title: `Row ${i}` } });
      expect(r.ok()).toBeTruthy();
    }
    // Events arrive in order: once a later rename shows, every row event was handled.
    const renamed = uniq("Sentinel renamed");
    await page.request.patch(`/api/pages/${sentinel.id}`, { data: { title: renamed } });
    await expect(treeItem(page, renamed)).toBeVisible();
    expect(reqs.filter((r) => r.startsWith("GET /api/bootstrap")).length, "sidebar reloads").toBeLessThanOrEqual(1);
    expect(reqs.filter((r) => r.startsWith("GET /api/databases/")), "database reloads").toHaveLength(0);
    expect(reqs.filter((r) => /^GET \/api\/pages\/[a-z0-9]+$/.test(r)).length, "page reloads").toBeLessThanOrEqual(1);
  });
});

test.describe("server answers", () => {
  test("backlinks: the count and the first 20 come with the page, the rest on request; never pages one cannot open", async ({ browser }) => {
    const ann = await person(browser, uniq("Ann"));
    const bo = await person(browser, uniq("Bo"));
    const target = await apiPage(ann.page, { title: uniq("Much linked") });
    const sources = [];
    for (let i = 0; i < 23; i++) {
      const s = await apiPage(ann.page, { title: uniq(`Links in ${i}`) });
      await setContent(ann.page, s.id, `See [it](${base()}/p/${target.id}).`);
      sources.push(s);
    }
    // Bo's private page links there too: Ann must not learn of it.
    const hidden = await apiPage(bo.page, { title: uniq("Bo's private notes"), isPrivate: true });
    await setContent(bo.page, hidden.id, `About [it](${base()}/p/${target.id}).`);

    const detail = await (await ann.page.request.get(`/api/pages/${target.id}`)).json();
    expect(detail.backlinks).toHaveLength(20);
    expect(detail.backlinkCount).toBe(23);
    const all = (await (await ann.page.request.get(`/api/pages/${target.id}/backlinks`)).json()) as { id: string }[];
    expect(all.map((b) => b.id).sort()).toEqual(sources.map((s) => s.id).sort());
    expect((await (await bo.page.request.get(`/api/pages/${target.id}/backlinks`)).json()).map((b: { id: string }) => b.id)).toContain(hidden.id);

    await ann.page.goto(`/p/${target.id}`);
    const btn = ann.page.locator(".lit-backlinks .lit-ghost-btn");
    await expect(btn).toHaveText(/23 backlinks/);
    await btn.click();
    await expect(ann.page.locator(".lit-backlink")).toHaveCount(23);
    await done(ann, bo);
  });
});

test.describe("one live socket for every page", () => {
  test("the server checks each document on a shared socket: edit, view-only, no access, removed access", async ({ browser }) => {
    test.setTimeout(90_000);
    const ann = await person(browser, uniq("Ann"));
    const bo = await person(browser, uniq("Bo"));
    const edit = await apiPage(ann.page, { title: uniq("Shared edit"), isPrivate: true });
    const view = await apiPage(ann.page, { title: uniq("Shared view"), isPrivate: true });
    const closed = await apiPage(ann.page, { title: uniq("Not shared"), isPrivate: true });
    for (const p of [edit, view, closed]) await setContent(ann.page, p.id, `Text of ${p.title}.`);
    for (const [p, level] of [
      [edit, "edit"],
      [view, "view"],
    ] as const) {
      const r = await ann.page.request.post(`/api/pages/${p.id}/sharing/invite`, { data: { people: [{ userId: bo.me.id }], level } });
      expect(r.ok(), await r.text()).toBeTruthy();
    }

    const s = ySharedSocket(base(), bo.cookie);
    const e = s.open(edit.id);
    const v = s.open(view.id);
    const c = s.open(closed.id);
    expect(await first([e.synced, e.denied])).toBe(0);
    expect(await first([v.synced, v.denied])).toBe(0);
    expect(await first([c.synced, c.denied])).toBe(1);
    expect(yText(c.doc)).toBe("");

    // Writes: kept on the editable page, ignored on the view-only one.
    yAppendParagraph(e.doc, "Bo edits here");
    yAppendParagraph(v.doc, "Bo sneaks in");
    await expect.poll(() => markdownOf(ann.page, edit.id), { timeout: 10_000 }).toContain("Bo edits here");
    await sleep(1000);
    expect(await markdownOf(ann.page, view.id)).not.toContain("Bo sneaks in");

    // Access removed: that document closes, the others on the socket go on.
    const r = await ann.page.request.patch(`/api/pages/${edit.id}/sharing/people`, { data: { type: "user", id: bo.me.id, level: "none" } });
    expect(r.ok(), await r.text()).toBeTruthy();
    expect(await first([e.closed])).toBe(0);
    await setContent(ann.page, view.id, "Updated by Ann.");
    await expect.poll(() => yText(v.doc), { timeout: 10_000 }).toContain("Updated by Ann.");
    s.close();
    await done(ann, bo);
  });

  test("access removed while the page is kept: going back shows it is gone, not the old content", async ({ browser }) => {
    const ann = await person(browser, uniq("Ann"));
    const bo = await person(browser, uniq("Bo"));
    const secret = await apiPage(ann.page, { title: uniq("Was shared"), isPrivate: true });
    await setContent(ann.page, secret.id, "Only for a while.");
    await ann.page.request.post(`/api/pages/${secret.id}/sharing/invite`, { data: { people: [{ userId: bo.me.id }], level: "edit" } });
    const other = await apiPage(bo.page, { title: uniq("Bo's page") });
    await bo.page.goto(`/p/${secret.id}`);
    await expect(await editor(bo.page)).toContainText("Only for a while.");
    await openFromSidebar(bo.page, other.title);
    expect((await stats(bo.page)).docs.some((d) => d.pageId === secret.id)).toBe(true);

    await ann.page.request.patch(`/api/pages/${secret.id}/sharing/people`, { data: { type: "user", id: bo.me.id, level: "none" } });
    await expect.poll(async () => (await stats(bo.page)).docs.some((d) => d.pageId === secret.id)).toBe(false);
    await bo.page.goBack();
    await expect(bo.page.locator(".lit-notfound")).toBeVisible();
    await expect(bo.page.getByText("Only for a while.")).toHaveCount(0);
    await done(ann, bo);
  });

  test("after a dropped connection, every kept page catches up", async ({ browser }) => {
    const route = collabRoute();
    const ann = await person(browser, uniq("Ann"), (ctx) => ctx.routeWebSocket(/\/collab$/, route.handler));
    const x = await apiPage(ann.page, { title: uniq("Kept page") });
    const y = await apiPage(ann.page, { title: uniq("Open page") });
    await setContent(ann.page, x.id, "Before the drop.");
    await expect(treeItem(ann.page, x.title)).toBeVisible();
    await openFromSidebar(ann.page, x.title);
    await expect(await editor(ann.page)).toContainText("Before the drop.");
    await openFromSidebar(ann.page, y.title);
    await editor(ann.page);

    // Offline: the socket drops and reconnecting reaches nobody. Meanwhile the page changes.
    route.state.block = true;
    await route.drop();
    await expect.poll(() => route.state.sockets).toBeGreaterThan(1);
    await setContent(ann.page, x.id, "Changed while offline.");
    // Back online: the kept page gets the server's changes without being opened.
    route.state.block = false;
    const caughtUp = route.next((m) => m.dir === "down" && m.name === x.id && m.type === 0 && m.sub === 1);
    await route.drop();
    await caughtUp;
    // Shown from memory (live documents frozen): it has the change.
    route.state.freeze = true;
    await openFromSidebar(ann.page, x.title);
    await expect(await editor(ann.page)).toContainText("Changed while offline.");
    route.state.freeze = false;
    await done(ann);
  });
});

test.describe("code size", () => {
  // Everything in the main file is parsed before the first screen shows. This catches sudden
  // jumps (say, an import that pulls a whole library into the first screen), not steady growth:
  // it was 1,948 KB when set, so about 150 KB of room. Raise it on purpose when a feature needs it.
  const MAIN_BUDGET = 2_100_000;

  test("the main code stays under its budget", () => {
    const dist = path.join("e2e-runs", String(process.env.E2E_PORT ?? 3100), "dist");
    const html = fs.readFileSync(path.join(dist, "index.html"), "utf8");
    const main = /<script type="module"[^>]*src="\/(assets\/[^"]+\.js)"/.exec(html)?.[1];
    expect(main, "main script in index.html").toBeTruthy();
    expect(fs.statSync(path.join(dist, main!)).size).toBeLessThan(MAIN_BUDGET);
  });
});
