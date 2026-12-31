// Malformed input never stops the server, and access checks run after the lock they wait on,
// so they never act on rights taken away meanwhile.
//
// The races are made deterministic from the test: it holds the lock (or the row, or the table)
// a request will wait on, changes the data while the request waits, then lets it go. Each
// describe block runs its own server (startFresh in fresh.ts), so a crash here never takes
// down the shared test server.
import pg from "pg";
import WebSocket from "ws";
import * as Y from "yjs";
import { test, expect } from "@playwright/test";
import { dbUrl, query } from "./pg";
import { BASE, DB, T, attachServerOutputOnFailure, call, expectAlive, ok, signIn, signInRaw, sleep, startFresh, type Srv, type Who } from "./fresh";
import { THREADS_MAP, yAppendParagraph, yConnect, yText } from "./yclient";

attachServerOutputOnFailure();

const WS = "default"; // the workspace that new accounts automatically join

/** An open transaction on the server's database: hold locks or rows, change data, then commit. */
async function holder() {
  const c = new pg.Client({ connectionString: dbUrl(DB) });
  await c.connect();
  await c.query("BEGIN");
  return {
    sql: (text: string, values: unknown[] = []) => c.query(text, values),
    /** The same lock the server's lock(...key) takes. */
    lock: (...key: string[]) => c.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [key.join(":")]),
    commit: async () => {
      await c.query("COMMIT");
      await c.end();
    },
  };
}

/** Wait until at least `n` server sessions wait for a lock. */
async function waiting(n: number, label: string) {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const [r] = await query<{ n: number }>(
      DB,
      "SELECT COUNT(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
    );
    if (r.n >= n) return;
    if (Date.now() > deadline) throw new Error(`${label}: ${r.n} of ${n} requests waiting for the lock`);
    await sleep(25);
  }
}

const roleOf = async (userId: string) =>
  (await query<{ role: string }>(DB, "SELECT role FROM workspace_members WHERE workspace_id = $1 AND user_id = $2", [WS, userId]))[0]?.role ?? null;

/** The status of a WebSocket upgrade: 101 when it opened, else the HTTP status of the refusal. */
function upgrade(path: string, cookie: string): Promise<number> {
  return new Promise((resolve) => {
    const ws = new WebSocket(BASE.replace(/^http/, "ws") + path, { headers: { cookie } });
    ws.on("unexpected-response", (_req, res) => {
      resolve(res.statusCode ?? 0);
      ws.terminate();
    });
    ws.on("open", () => {
      resolve(101);
      ws.close();
    });
    ws.on("error", () => resolve(-1));
  });
}

test.describe("malformed input and broken data never stop the server", () => {
  let srv: Srv;
  let owner: Who;
  test.beforeAll(async () => {
    // A short statement timeout, so a test can make a query fail by holding a table.
    srv = await startFresh({ DATABASE_STATEMENT_TIMEOUT_MS: "1500" });
    owner = await signIn({ name: `Nora${T} Owner` });
  });
  test.afterAll(async () => {
    await srv?.stop();
  });

  test("upload endpoints authenticate and count requests before parsing JSON", async () => {
    const post = (path: string, extra: Record<string, string> = {}) =>
      fetch(BASE + path, { method: "POST", headers: { "content-type": "application/json", ...extra }, body: "{" });
    const first = await post("/api/agent/uploads");
    expect(first.status).toBe(401);
    expect(first.headers.has("ratelimit-limit")).toBe(true);
    const second = await post("/API/AGENT/UPLOADS/");
    expect(second.status).toBe(401);
    expect(Number(second.headers.get("ratelimit-remaining"))).toBe(Number(first.headers.get("ratelimit-remaining")) - 1);
    const challenge = await post("/mcp");
    expect(challenge.status).toBe(401);
    expect(challenge.headers.get("www-authenticate")).toContain("resource_metadata");
    expect((await post("/api/agent/uploads", { cookie: owner.cookie, origin: "https://other.example" })).status).toBe(403);
    expect((await post("/api/agent/uploads", { cookie: owner.cookie })).status).toBe(400);

    // Encoded size exceeds the general 5 MiB limit. Authenticated uploads still work.
    const { token } = await ok(owner, "POST", "/api/tokens", { name: "Upload" });
    const agent = { authorization: `Bearer ${token}` };
    const mcp = await ok(null, "POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" },
      { ...agent, accept: "application/json, text/event-stream" });
    expect(mcp.result.tools.some((t: { name: string }) => t.name === "upload_file")).toBe(true);
    const bytes = Buffer.alloc(4 * 1024 * 1024);
    const result = await ok(null, "POST", "/api/agent/uploads",
      { filename: "fixture.bin", base64: bytes.toString("base64") }, agent);
    expect(result.size).toBe(bytes.length);
    const link = await ok(null, "GET", "/api/agent/uploads?fileId=" + encodeURIComponent(result.file_id), undefined, agent);
    const download = await fetch(link.download_url);
    expect(download.status).toBe(200);
    await download.body?.cancel();
  });

  test("a live-updates connection with a malformed session cookie is refused, and the server keeps running", async () => {
    const bad = ["lit_session=%00", `lit_session=${"a".repeat(31)}%00`, `lit_session=${"x".repeat(4000)}`, "lit_session=%E0%A4%A"];
    for (const cookie of bad) {
      expect(await upgrade("/events", cookie), cookie.slice(0, 40)).toBe(401);
      expect((await call(null, "GET", "/api/bootstrap", undefined, { cookie })).status, `bootstrap with ${cookie.slice(0, 40)}`).toBe(401);
    }
    await expectAlive(srv, "after the bad cookies: ");
    // A good session still connects.
    expect(await upgrade("/events", owner.cookie)).toBe(101);
    // Bad ids in URLs and odd query values are the request's fault, not a server error.
    expect([400, 404]).toContain((await call(owner, "GET", "/api/pages/%00")).status);
    expect((await call(owner, "GET", "/api/inbox?view=constructor")).status).toBe(200);
    await expectAlive(srv);
  });

  test("a database error while a live-updates connection opens answers 503, and the server keeps running", async () => {
    const h = await holder();
    await h.sql("LOCK TABLE sessions IN ACCESS EXCLUSIVE MODE");
    try {
      // The session lookup times out while the table is held.
      expect(await upgrade("/events", owner.cookie)).toBe(503);
    } finally {
      await h.commit();
    }
    await expectAlive(srv);
    expect(await upgrade("/events", owner.cookie)).toBe(101);
  });

  test("malformed comment threads written through the live document get 404s, never a crash", async () => {
    const page = await ok(owner, "POST", "/api/pages", { title: `Threads ${T}` });
    const y = yConnect(BASE, owner.cookie, page.id);
    try {
      await y.synced;
      const marker = `marker${T}`;
      y.doc.transact(() => {
        const map = y.doc.getMap<any>(THREADS_MAP);
        map.set("evil1", "not a thread");
        const t2 = new Y.Map<any>();
        const c2 = new Y.Array<any>();
        c2.push(["not a comment"]);
        t2.set("comments", c2);
        map.set("evil2", t2);
        // A comment without its reactions map: BlockNote's thread store throws on it.
        const t3 = new Y.Map<any>();
        const c3 = new Y.Array<any>();
        const c = new Y.Map<any>();
        c.set("id", "c1");
        c.set("userId", owner.user.id);
        c.set("body", []);
        c3.push([c]);
        t3.set("id", "evil3");
        t3.set("comments", c3);
        map.set("evil3", t3);
      });
      yAppendParagraph(y.doc, marker);
      const deadline = Date.now() + 10_000;
      while (!((await ok(owner, "GET", `/api/agent/pages/${page.id}`)).markdown ?? "").includes(marker)) {
        expect(Date.now() < deadline, "the server got the update").toBe(true);
        await sleep(100);
      }
    } finally {
      y.close();
    }
    for (const id of ["evil1", "evil2", "evil3"]) {
      const tries: [string, string, unknown][] = [
        ["POST", `/api/agent/pages/${page.id}/comments/${id}/resolve`, {}],
        ["POST", `/api/agent/pages/${page.id}/comments/${id}/replies`, { text: "hi" }],
        ["POST", `/api/pages/${page.id}/threads/${id}/resolve`, {}],
        ["POST", `/api/pages/${page.id}/threads/${id}/comments`, { comment: { body: [{ type: "paragraph", content: [{ type: "text", text: "hi", styles: {} }] }] } }],
      ];
      for (const [method, url, body] of tries) {
        const r = await call(owner, method, url, body);
        expect(r.status, `${method} ${url}: ${r.text.slice(0, 200)}`).toBe(404);
      }
      await expectAlive(srv, `after thread ${id}: `);
    }
    // Reading still works, and real threads still work next to the broken ones.
    expect((await call(owner, "GET", `/api/agent/pages/${page.id}/comments?includeResolved=true`)).status).toBe(200);
    const t = await ok(owner, "POST", `/api/agent/pages/${page.id}/comments`, { text: "A real comment" });
    await ok(owner, "POST", `/api/agent/pages/${page.id}/comments/${t.threadId}/resolve`, {});
    await expectAlive(srv);
  });
});

test.describe("rights checked again under the lock", () => {
  let srv: Srv;
  let owner: Who;
  test.beforeAll(async () => {
    srv = await startFresh();
    owner = await signIn({ name: `Otto${T} Owner` });
    expect((await ok(owner, "GET", "/api/bootstrap")).role).toBe("owner");
  });
  test.afterAll(async () => {
    await srv?.stop();
  });

  test("someone removed while their sign-in is under way does not get back in", async () => {
    const email = `mover${T}@example.test`;
    const m = await signIn({ email });
    expect(await roleOf(m.user.id)).toBe("member");
    // The sign-in waits for this address's lock (after it read what it needs, before it writes).
    const h = await holder();
    await h.lock("email", email);
    const signing = signInRaw({ email });
    await waiting(1, "sign-in");
    const removing = call(owner, "DELETE", `/api/workspaces/${WS}/members/${m.user.id}`);
    // The removal either finishes at once or waits behind the sign-in: give it the chance.
    const settled = await Promise.race([removing.then(() => true), sleep(1500).then(() => false)]);
    if (!settled) await waiting(2, "removal");
    await h.commit();
    const [signed, removed] = await Promise.all([signing, removing]);
    expect(removed.status, removed.text).toBe(200);
    expect(await roleOf(m.user.id), "still in the workspace after the removal").toBeNull();
    if (signed.who) expect((await call(signed.who, "GET", "/api/bootstrap", undefined, { "x-workspace": WS })).status).toBe(403);
    const returning = await signIn({ email });
    const boot = await ok(returning, "GET", "/api/bootstrap");
    expect(boot.workspace.id).not.toBe(WS);
    expect(await roleOf(m.user.id)).toBeNull();
  });

  test("removal waits for a sign-in changing the member's email before clearing invitations", async () => {
    const member = await signIn({ email: `previous${T}@example.test` });
    const email = `current${T}@example.test`;
    const page = await ok(owner, "POST", "/api/pages", { title: "Shared", isPrivate: true });
    await ok(owner, "POST", `/api/pages/${page.id}/sharing/invite`, { people: [{ email }], level: "view" });
    // The same email can still receive a page share in a different workspace.
    const otherOwner = await signIn({ name: `Sam${T} Owner` });
    const other = await ok(otherOwner, "POST", "/api/workspaces", { name: "Independent" });
    const shared = await ok(otherOwner, "POST", "/api/pages", { title: "Separate", isPrivate: true });
    await ok(otherOwner, "POST", `/api/pages/${shared.id}/sharing/invite`, { people: [{ email }], level: "view" });
    const h = await holder();
    await h.sql("UPDATE users SET email = $1 WHERE id = $2", [email, member.user.id]);
    const removing = call(owner, "DELETE", `/api/workspaces/${WS}/members/${member.user.id}`);
    try {
      await waiting(1, "removal waits for the account");
    } finally {
      await h.commit();
    }
    expect((await removing).status).toBe(200);
    expect(await query(DB, "SELECT 1 FROM workspace_removals WHERE workspace_id = $1 AND email = $2", [WS, email])).toHaveLength(1);
    expect(await query(DB, "SELECT 1 FROM page_permissions WHERE page_id = $1 AND principal_id = $2", [page.id, email])).toHaveLength(0);

    // A stale email share must not restore guest membership on a later sign-in.
    await query(DB, `INSERT INTO page_permissions (page_id, principal_type, principal_id, level, created_at)
                     VALUES ($1, 'email', $2, 'view', $3)`, [page.id, email, Date.now()]);
    const returning = await signIn({ email });
    expect(returning.user.id).toBe(member.user.id);
    expect(await roleOf(member.user.id)).toBeNull();
    expect((await call(returning, "GET", `/api/pages/${shared.id}`, undefined, { "x-workspace": other.id })).status).toBe(200);
    expect(await query(DB, "SELECT 1 FROM page_permissions WHERE page_id = $1 AND principal_id IN ($2, $3)",
      [page.id, email, member.user.id])).toHaveLength(0);
  });

  test("an owner demoted while their request waits can't change roles", async () => {
    const b = await signIn({ name: `Bea${T} Owner` });
    const c = await signIn({ name: `Cy${T} Member` });
    await ok(owner, "PATCH", `/api/workspaces/${WS}/members/${b.user.id}`, { role: "owner" });
    const h = await holder();
    await h.lock("members", WS);
    const promote = call(b, "PATCH", `/api/workspaces/${WS}/members/${c.user.id}`, { role: "owner" });
    await waiting(1, "role change");
    await h.sql("UPDATE workspace_members SET role = 'member' WHERE workspace_id = $1 AND user_id = $2", [WS, b.user.id]);
    await h.commit();
    const r = await promote;
    expect(r.status, r.text).toBe(403);
    expect(await roleOf(c.user.id)).toBe("member");
  });

  test("someone whose full access goes while their share waits can't share", async () => {
    const b = await signIn({ name: `Bo${T} Sharer` });
    const c = await signIn({ name: `Cat${T} Friend` });
    const page = await ok(owner, "POST", "/api/pages", { title: `Private ${T}`, isPrivate: true });
    await ok(owner, "POST", `/api/pages/${page.id}/sharing/invite`, { people: [{ userId: b.user.id }], level: "full" });
    const h = await holder();
    await h.lock("permissions", WS);
    const share = call(b, "POST", `/api/pages/${page.id}/sharing/invite`, { people: [{ userId: c.user.id }], level: "edit" });
    await waiting(1, "share");
    await h.sql("DELETE FROM page_permissions WHERE page_id = $1 AND principal_type = 'user' AND principal_id = $2", [page.id, b.user.id]);
    await h.commit();
    const r = await share;
    expect([403, 404], r.text).toContain(r.status);
    const rows = await query(DB, "SELECT 1 FROM page_permissions WHERE page_id = $1 AND principal_id = $2", [page.id, c.user.id]);
    expect(rows, "the share went through").toHaveLength(0);
  });

  test("two pages moved under each other at once: one move wins, no loop", async () => {
    const p = await ok(owner, "POST", "/api/pages", { title: `Loop P ${T}` });
    const q = await ok(owner, "POST", "/api/pages", { title: `Loop Q ${T}` });
    const h = await holder();
    await h.lock("permissions", WS);
    const moves = [call(owner, "PATCH", `/api/pages/${p.id}`, { parentId: q.id }), call(owner, "POST", `/api/pages/${q.id}/move`, { parentId: p.id })];
    await waiting(2, "moves");
    await h.commit();
    const statuses = (await Promise.all(moves)).map((r) => r.status).sort();
    expect(statuses).toEqual([200, 400]);
    const parents = new Map(
      (await query<{ id: string; parent_id: string | null }>(DB, "SELECT id, parent_id FROM pages WHERE id = ANY($1)", [[p.id, q.id]])).map((r) => [r.id, r.parent_id]),
    );
    expect(parents.get(p.id) === q.id && parents.get(q.id) === p.id, "each is the other's parent").toBe(false);
    // Both are still in the tree.
    const tree = (await ok(owner, "GET", "/api/tree")) as { id: string }[];
    expect(tree.filter((n) => n.id === p.id || n.id === q.id)).toHaveLength(2);
  });

  test("delete forever leaves a page that was restored meanwhile", async () => {
    const p = await ok(owner, "POST", "/api/pages", { title: `Restored ${T}` });
    await ok(owner, "DELETE", `/api/pages/${p.id}`);
    const h = await holder();
    await h.sql("SELECT 1 FROM pages WHERE id = $1 FOR UPDATE", [p.id]);
    const purge = call(owner, "DELETE", `/api/pages/${p.id}/permanent`);
    await waiting(1, "purge");
    await h.sql("UPDATE pages SET deleted_at = NULL WHERE id = $1", [p.id]);
    await h.commit();
    const r = await purge;
    expect(r.status, r.text).toBe(404);
    expect(await query(DB, "SELECT 1 FROM pages WHERE id = $1", [p.id]), "the restored page").toHaveLength(1);
  });

  test("someone whose access goes while their editor connects gets nothing and can't write", async () => {
    const b = await signIn({ name: `Ben${T} Editor` });
    const page = await ok(owner, "POST", "/api/pages", { title: `Handshake ${T}`, isPrivate: true });
    await ok(owner, "POST", `/api/pages/${page.id}/sharing/invite`, { people: [{ userId: b.user.id }], level: "edit" });
    // Content stored straight in the database: the document is not open on the server yet.
    const secret = `secret${T}`;
    const seed = new Y.Doc();
    yAppendParagraph(seed, secret);
    await query(DB, "INSERT INTO docs (page_id, state) VALUES ($1, $2) ON CONFLICT (page_id) DO UPDATE SET state = EXCLUDED.state", [
      page.id,
      Buffer.from(Y.encodeStateAsUpdate(seed)),
    ]);
    // Loading the document waits on this, so B's connection stays in its handshake.
    const h = await holder();
    await h.sql("LOCK TABLE docs IN ACCESS EXCLUSIVE MODE");
    const y = yConnect(BASE, b.cookie, page.id);
    try {
      await waiting(1, "document load");
      const removed = call(owner, "PATCH", `/api/pages/${page.id}/sharing/people`, { type: "user", id: b.user.id, level: "none" });
      const done = await Promise.race([removed, sleep(10_000).then(() => null)]);
      await h.commit();
      expect(done?.status, "removing B answered while the document was still loading").toBe(200);
      await sleep(2000);
      expect(yText(y.doc), "B's copy of the page").not.toContain(secret);
      yAppendParagraph(y.doc, `intruder${T}`);
      await sleep(1500);
    } finally {
      y.close();
    }
    const md = (await ok(owner, "GET", `/api/agent/pages/${page.id}`)).markdown as string;
    expect(md).toContain(secret);
    expect(md, "B's write after losing access").not.toContain(`intruder${T}`);
  });

  test("edits and comments waiting for the document lock are refused when access goes meanwhile", async () => {
    const b = await signIn({ name: `Bianca${T} Editor` });
    const paragraph = (text: string) => [{ type: "paragraph", content: [{ type: "text", text, styles: {} }] }];
    const cases: { name: string; send: (pageId: string, marker: string) => Promise<{ status: number; text: string }>; level: string }[] = [
      { name: "agent content", send: (id, m) => call(b, "PUT", `/api/agent/pages/${id}/content`, { markdown: m }), level: "none" },
      { name: "agent block insert", send: (id, m) => call(b, "POST", `/api/agent/pages/${id}/blocks`, { markdown: m }), level: "comment" },
      { name: "comment thread", send: (id, m) => call(b, "POST", `/api/pages/${id}/threads`, { initialComment: { body: paragraph(m) } }), level: "view" },
      { name: "agent comment", send: (id, m) => call(b, "POST", `/api/agent/pages/${id}/comments`, { text: m }), level: "none" },
    ];
    for (const c of cases) {
      const page = await ok(owner, "POST", "/api/pages", { title: `Waits ${c.name} ${T}`, isPrivate: true });
      await ok(owner, "POST", `/api/pages/${page.id}/sharing/invite`, { people: [{ userId: b.user.id }], level: "edit" });
      const marker = `late${T}${c.name.replace(/\W/g, "")}`;
      const h = await holder();
      await h.lock("doc", page.id);
      const sent = c.send(page.id, marker);
      try {
        await waiting(1, c.name);
        if (c.level === "none") {
          await h.sql("DELETE FROM page_permissions WHERE page_id = $1 AND principal_type = 'user' AND principal_id = $2", [page.id, b.user.id]);
        } else {
          await h.sql("UPDATE page_permissions SET level = $3 WHERE page_id = $1 AND principal_type = 'user' AND principal_id = $2", [page.id, b.user.id, c.level]);
        }
      } finally {
        await h.commit();
      }
      const r = await sent;
      expect(c.level === "none" ? [404] : [403], `${c.name}: ${r.status} ${r.text}`).toContain(r.status);
      const read = await ok(owner, "GET", `/api/agent/pages/${page.id}`);
      expect(read.markdown ?? "", `${c.name}: stored after access went`).not.toContain(marker);
      const threads = await ok(owner, "GET", `/api/agent/pages/${page.id}/comments?includeResolved=true`);
      expect(threads.threads, `${c.name}: thread stored after access went`).toHaveLength(0);
    }
  });
});

test.describe("pages in Trash: restoring keeps their audience, and they stay read-only", () => {
  let srv: Srv;
  let owner: Who;
  test.beforeAll(async () => {
    srv = await startFresh();
    owner = await signIn({ name: `Tess${T} Owner` });
    expect((await ok(owner, "GET", "/api/bootstrap")).role).toBe("owner");
  });
  test.afterAll(async () => {
    await srv?.stop();
  });

  const grants = async (pageId: string) =>
    Object.fromEntries((await query<{ k: string; level: string }>(DB,
      "SELECT principal_type || ':' || principal_id AS k, level FROM page_permissions WHERE page_id = $1", [pageId])).map((r) => [r.k, r.level]));

  test("a sub-page restored while its parent stays in Trash keeps the workspace's level", async () => {
    const parent = await ok(owner, "POST", "/api/pages", { title: `Viewed ${T}` });
    await ok(owner, "PUT", `/api/pages/${parent.id}/sharing/general`, { level: "view" });
    const kid = await ok(owner, "POST", "/api/pages", { title: `Kid ${T}`, parentId: parent.id });
    await ok(owner, "DELETE", `/api/pages/${parent.id}`);
    await ok(owner, "POST", `/api/pages/${kid.id}/restore`, {});
    expect(await query(DB, "SELECT parent_id FROM pages WHERE id = $1", [kid.id])).toEqual([{ parent_id: null }]);
    // View for the workspace as before, not full; the owner keeps full.
    expect(await grants(kid.id)).toMatchObject({ [`workspace:${WS}`]: "view" });
  });

  test("a row editor can't pull a row out of a trashed private database; the owner keeps it when restoring", async () => {
    const guest = await signIn({ name: `Gil${T} Guest` });
    await ok(owner, "PATCH", `/api/workspaces/${WS}/members/${guest.user.id}`, { role: "guest" });
    const db = await ok(owner, "POST", "/api/pages", { kind: "database", title: `Private DB ${T}`, isPrivate: true });
    const row = await ok(owner, "POST", "/api/pages", { title: `Row ${T}`, parentId: db.id });
    await ok(owner, "POST", `/api/pages/${row.id}/sharing/invite`, { people: [{ userId: guest.user.id }], level: "edit" });
    await ok(guest, "DELETE", `/api/pages/${row.id}`);
    await ok(owner, "DELETE", `/api/pages/${db.id}`);
    const r = await call(guest, "POST", `/api/pages/${row.id}/restore`, {});
    expect(r.status, r.text).toBe(403);
    expect(await grants(row.id)).toEqual({ [`user:${guest.user.id}`]: "edit" });

    await ok(owner, "POST", `/api/pages/${row.id}/restore`, {});
    expect(await grants(row.id)).toEqual({ [`user:${owner.user.id}`]: "full", [`user:${guest.user.id}`]: "edit" });
  });

  test("a page in Trash can't be changed: details, history, rows, or an editor left open", async () => {
    const page = await ok(owner, "POST", "/api/pages", { title: `Binned ${T}` });
    const y = yConnect(BASE, owner.cookie, page.id);
    try {
      await y.synced;
      yAppendParagraph(y.doc, `before${T}`);
      await sleep(1500);
      await ok(owner, "DELETE", `/api/pages/${page.id}`);
      expect((await call(owner, "PATCH", `/api/pages/${page.id}`, { title: "Changed" })).status).toBe(409);
      expect((await call(owner, "POST", `/api/pages/${page.id}/move`, { parentId: null, isPrivate: true })).status).toBe(409);
      expect((await call(owner, "POST", `/api/pages/${page.id}/history/nope/restore`, {})).status).toBe(409);
      // The editor that stayed open turned read-only.
      await sleep(500);
      yAppendParagraph(y.doc, `after${T}`);
      await sleep(1500);
    } finally {
      y.close();
    }
    const check = yConnect(BASE, owner.cookie, page.id);
    try {
      await check.synced;
      expect(yText(check.doc)).toContain(`before${T}`);
      expect(yText(check.doc)).not.toContain(`after${T}`);
    } finally {
      check.close();
    }
    expect(await query(DB, "SELECT title FROM pages WHERE id = $1", [page.id])).toEqual([{ title: `Binned ${T}` }]);

    const db = await ok(owner, "POST", "/api/pages", { kind: "database", title: `DB ${T}` });
    const row = await ok(owner, "POST", "/api/pages", { title: `Row ${T}`, parentId: db.id });
    await ok(owner, "DELETE", `/api/pages/${row.id}`);
    expect((await call(owner, "PATCH", `/api/agent/rows/${row.id}`, { title: "Changed" })).status).toBe(409);
  });
});

test.describe("agent files and relations", () => {
  let srv: Srv;
  let owner: Who;
  let agent: Record<string, string>;
  test.beforeAll(async () => {
    srv = await startFresh();
    owner = await signIn({ name: `Ivy${T} Owner` });
    agent = { authorization: `Bearer ${(await ok(owner, "POST", "/api/tokens", { name: "Agent" })).token}` };
  });
  test.afterAll(async () => {
    await srv?.stop();
  });

  test("a relation only takes rows of its related database", async () => {
    const target = await ok(owner, "POST", "/api/pages", { kind: "database", title: `Target ${T}` });
    const db = await ok(owner, "POST", "/api/pages", { kind: "database", title: `Source ${T}` });
    await ok(owner, "PATCH", `/api/databases/${db.id}`, { properties: [
      { id: "title", name: "Name", type: "text" },
      { id: "rel", name: "Rel", type: "relation", relationDatabaseId: target.id },
    ] });
    const row = await ok(owner, "POST", "/api/pages", { title: `Target row ${T}`, parentId: target.id });
    const plain = await ok(owner, "POST", "/api/pages", { title: `Plain ${T}` });
    const add = (rel: string) => call(null, "POST", `/api/agent/databases/${db.id}/rows`, { title: "R", properties: { Rel: [rel] } }, agent);
    const bad = await add(plain.id);
    expect(bad.status, bad.text).toBe(400);
    const good = await add(row.id);
    expect(good.status, good.text).toBe(200);
  });

  test("a file reachable through a copy doesn't show the name it has on a private page", async () => {
    const secret = await ok(owner, "POST", "/api/pages", { title: `Secret ${T}`, isPrivate: true });
    const shared = await ok(owner, "POST", "/api/pages", { title: `Shared ${T}` });
    const up = await ok(null, "POST", "/api/agent/uploads", { filename: "merger-plan.txt", base64: "aGk=", pageId: secret.id }, agent);
    const name = up.file_id.replace("/uploads/", "");
    await query(DB, "UPDATE uploads SET import_pages = ARRAY[$1] WHERE name = $2", [shared.id, name]);
    const bob = await signIn({ name: `Bob${T} Member` });
    const bobAgent = { authorization: `Bearer ${(await ok(bob, "POST", "/api/tokens", { name: "Agent" })).token}` };
    const link = await ok(null, "GET", "/api/agent/uploads?fileId=" + encodeURIComponent(up.file_id), undefined, bobAgent);
    expect(link.filename).not.toContain("merger");
    // The owner still sees it.
    expect((await ok(null, "GET", "/api/agent/uploads?fileId=" + encodeURIComponent(up.file_id), undefined, agent)).filename).toBe("merger-plan.txt");
  });
});

test.describe("copies don't widen access", () => {
  let srv: Srv;
  let owner: Who;
  test.beforeAll(async () => {
    srv = await startFresh();
    owner = await signIn({ name: `Uma${T} Owner` });
  });
  test.afterAll(async () => {
    await srv?.stop();
  });

  test("a row shared more narrowly than its database can't be duplicated into the database's audience", async () => {
    const bob = await signIn({ name: `Bo${T} Member` });
    const db = await ok(owner, "POST", "/api/pages", { kind: "database", title: `Team DB ${T}` });
    const open = await ok(owner, "POST", "/api/pages", { title: `Open row ${T}`, parentId: db.id });
    const narrow = await ok(owner, "POST", "/api/pages", { title: `Narrow row ${T}`, parentId: db.id });
    await ok(owner, "PUT", `/api/pages/${narrow.id}/sharing/general`, { level: "none" });
    await ok(owner, "POST", `/api/pages/${narrow.id}/sharing/invite`, { people: [{ userId: bob.user.id }], level: "view" });
    const r = await call(bob, "POST", `/api/databases/${db.id}/rows/${narrow.id}/duplicate`, {});
    expect(r.status, r.text).toBe(403);
    expect(await query(DB, "SELECT 1 FROM pages WHERE parent_id = $1 AND title LIKE $2", [db.id, `Narrow row ${T} (%`])).toHaveLength(0);
    // A row with its database's audience copies as before.
    const copy = await ok(bob, "POST", `/api/databases/${db.id}/rows/${open.id}/duplicate`, {});
    expect(copy.title).toBe(`Open row ${T} (1)`);
  });
});
