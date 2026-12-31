// Many requests at the same moment, aimed at operations that read, decide and then write:
// the first owner of an install, starter pages, single-use OAuth codes and refresh tokens, an
// invite racing the invited person's sign-up, access taken away while it is in use, and imports
// seen while they run. A server that handles one request at a time passes all of this; one that
// runs requests side by side passes only when each of these operations is atomic.
//
// Each describe block starts its own server (startFresh in fresh.ts: E2E_PORT+10, empty data)
// and stops it afterwards. Calls go over plain HTTP, so they are really in flight together.
// No browser.
import crypto from "node:crypto";
import zlib from "node:zlib";
import { test, expect } from "@playwright/test";
import pg from "pg";
import { dbUrl, query } from "./pg";
import {
  BASE,
  DB,
  T,
  attachServerOutputOnFailure,
  call,
  dupes,
  ok,
  range,
  signIn,
  signInRaw,
  sleep,
  startFresh,
  type Node,
  type Res,
  type Srv,
  type Who,
} from "./fresh";

const CALLBACK = "http://127.0.0.1:59997/oauth-callback";

attachServerOutputOnFailure();

// ---------------------------------------------------------------------------
// OAuth calls: a public client with PKCE, consent through the browser session

type Code = { code: string; verifier: string };
type ConsentForm = { form: { request: string; csrf: string }; verifier: string };
type Tokens = { access_token: string; refresh_token: string };

/** Register a public OAuth client; returns its client_id. */
async function registerClient(): Promise<string> {
  const r = await fetch(`${BASE}/oauth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Race Connector", redirect_uris: [CALLBACK], token_endpoint_auth_method: "none" }),
  });
  const reg = await r.json();
  expect(reg.client_id, JSON.stringify(reg)).toBeTruthy();
  return reg.client_id;
}

/** A form post to an OAuth endpoint as the client. */
async function oauthPost(path: string, clientId: string, params: Record<string, string>): Promise<Res> {
  const r = await fetch(BASE + path, { method: "POST", body: new URLSearchParams({ client_id: clientId, ...params }) });
  const text = await r.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: r.status, json, text };
}

const exchange = (clientId: string, c: Code) =>
  oauthPost("/oauth/token", clientId, { grant_type: "authorization_code", code: c.code, code_verifier: c.verifier, redirect_uri: CALLBACK });
const refresh = (clientId: string, refreshToken: string) => oauthPost("/oauth/token", clientId, { grant_type: "refresh_token", refresh_token: refreshToken });

/** Status of an API call made with an OAuth access token. */
const apiStatus = async (accessToken: string) => (await call(null, "GET", "/api/tree", undefined, { authorization: `Bearer ${accessToken}` })).status;

/** Start a sign-in for the client and load the consent page as `who`: the form to allow, and the PKCE verifier. */
async function consentForm(who: Who, clientId: string): Promise<ConsentForm> {
  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  const q = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: CALLBACK,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "s1",
  });
  const auth = await fetch(`${BASE}/oauth/authorize?${q}`, { redirect: "manual" });
  expect(auth.status).toBe(302);
  const page = await fetch(new URL(auth.headers.get("location")!, BASE), { headers: { cookie: who.cookie } });
  const html = await page.text();
  expect(page.status, html.slice(0, 300)).toBe(200);
  return { form: { request: /name="request" value="([^"]+)"/.exec(html)![1], csrf: /name="csrf" value="([^"]+)"/.exec(html)![1] }, verifier };
}

/** Allow on the consent page as `who`: the status, and the code when the server gave one. */
async function allow(who: Who, f: ConsentForm): Promise<{ status: number; code: Code | null }> {
  const r = await fetch(`${BASE}/oauth/consent`, {
    method: "POST",
    redirect: "manual",
    headers: { cookie: who.cookie, origin: BASE, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ ...f.form, decision: "allow" }),
  });
  await r.text();
  const location = r.headers.get("location");
  const code = r.status === 303 && location ? new URL(location, BASE).searchParams.get("code") : null;
  return { status: r.status, code: code ? { code, verifier: f.verifier } : null };
}

/** Authorize, consent as `who`, and return a fresh code. */
async function newCode(who: Who, clientId: string): Promise<Code> {
  const r = await allow(who, await consentForm(who, clientId));
  expect(r.status).toBe(303);
  expect(r.code, "a code").toBeTruthy();
  return r.code!;
}

/** No token of the pair works any more: the access token gets 401, the refresh token 400. */
async function expectEnded(clientId: string, tokens: Tokens, label: string) {
  expect(await apiStatus(tokens.access_token), `${label}: access token`).toBe(401);
  const r = await refresh(clientId, tokens.refresh_token);
  expect(r.status, `${label}: refresh token: ${r.text.slice(0, 200)}`).toBe(400);
}

/** Wait until at least `n` of the server's sessions wait for a lock. */
async function waitForLockWaiters(n: number) {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const [r] = await query<{ n: number }>(DB, "SELECT COUNT(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'");
    if (r.n >= n) return;
    if (Date.now() > deadline) throw new Error(`${r.n} of ${n} requests waiting for a lock`);
    await sleep(25);
  }
}

/** The starter pages are there exactly once (their titles all differ, so a title twice means a second seeding). */
function expectSeededOnce(tree: Node[], label = "") {
  const titles = tree.map((n) => n.title);
  expect(titles.filter((t) => t === "Welcome to Literacy"), `${label}"Welcome to Literacy" pages`).toHaveLength(1);
  expect(titles.filter((t) => t === "Trip to Japan"), `${label}"Trip to Japan" pages`).toHaveLength(1);
  expect(dupes(titles), `${label}titles that occur twice`).toEqual([]);
}

// ---------------------------------------------------------------------------
// a. Fresh install, shared onboarding: who owns it

test.describe("a fresh install: people signing in at the same moment", () => {
  let srv: Srv;
  test.beforeAll(async () => {
    srv = await startFresh();
  });
  test.afterAll(async () => {
    await srv?.stop();
  });

  test("10 people sign in at once: exactly one of them owns the workspace", async () => {
    // Different first names: the owner's names the workspace.
    const signed = await Promise.all(range(10).map((i) => signInRaw({ name: `R${i}${T} Racer` })));
    for (const s of signed) expect(s.status, s.text).toBe(200);
    const people = signed.map((s) => s.who!);
    expect(new Set(people.map((p) => p.user.id)).size).toBe(10);

    const roles: string[] = [];
    for (const p of people) roles.push((await ok(p, "GET", "/api/bootstrap")).role);
    expect(roles.filter((r) => r === "owner"), `roles: ${roles.join(", ")}`).toHaveLength(1);
    expect(roles.filter((r) => r === "member"), `roles: ${roles.join(", ")}`).toHaveLength(9);
    const owner = people[roles.indexOf("owner")];

    const { members } = await ok(people[0], "GET", "/api/workspaces/default/members");
    expect(members.map((m: any) => m.id).sort()).toEqual(people.map((p) => p.user.id).sort());
    expect(members.filter((m: any) => m.role === "owner").map((m: any) => m.id)).toEqual([owner.user.id]);
    // Only the owner named the workspace.
    expect((await ok(owner, "GET", "/api/bootstrap")).workspace.name).toBe(`${owner.user.name.split(" ")[0]}'s Literacy`);
  });
});

// ---------------------------------------------------------------------------
// b. Personal workspace: one person, many calls at once

test.describe("personal workspace: one person, many calls at once", () => {
  let srv: Srv;
  test.beforeAll(async () => {
    srv = await startFresh({ AUTO_JOIN_WORKSPACE: "" });
  });
  test.afterAll(async () => {
    await srv?.stop();
  });

  test("sign-ins, first calls and new workspaces at once: only the first workspace gets starter pages", async () => {
    const email = `solo.${T}@example.com`;
    const sessions = await test.step("5 sign-ins with one email at once: one user", async () => {
      const signed = await Promise.all(range(5).map(() => signInRaw({ email })));
      for (const s of signed) expect(s.status, s.text).toBe(200);
      expect(new Set(signed.map((s) => s.who!.user.id)).size).toBe(1);
      return signed.map((s) => s.who!);
    });
    const me = sessions[0];

    const personal = await test.step("10 first calls at once: one personal workspace, its starter pages once", async () => {
      // No call before these: they race to set the workspace up.
      const boots = await Promise.all(range(10).map((i) => call(sessions[i % sessions.length], "GET", "/api/bootstrap")));
      for (const b of boots) expect(b.status, b.text).toBe(200);
      const ws = boots[0].json.workspace.id as string;
      for (const b of boots) {
        expect(b.json.workspace.id).toBe(ws);
        expect(b.json.role).toBe("owner");
      }
      const ids = (b: Res) => (b.json.tree as Node[]).map((n) => n.id).sort();
      for (const b of boots) expect(ids(b)).toEqual(ids(boots[0]));
      for (const s of sessions) expect((await ok(s, "GET", "/api/workspaces")).map((w: any) => w.id)).toEqual([ws]);
      expectSeededOnce(await ok(me, "GET", "/api/tree", undefined, { "x-workspace": ws }), "personal workspace: ");
      return ws;
    });

    await test.step("5 new workspaces at once: all start empty", async () => {
      const made = await Promise.all(range(5).map((i) => call(me, "POST", "/api/workspaces", { name: `Team ${i} ${T}` })));
      for (const m of made) expect(m.status, m.text).toBe(200);
      const ids = made.map((m) => m.json.id as string);
      expect(new Set(ids).size).toBe(5);
      const list = await ok(me, "GET", "/api/workspaces");
      expect(list.map((w: any) => w.id).sort()).toEqual([personal, ...ids].sort());
      expect(list.map((w: any) => w.role)).toEqual(range(6).map(() => "owner"));

      const boots = await Promise.all(ids.map((id) => call(me, "GET", "/api/bootstrap", undefined, { "x-workspace": id })));
      boots.forEach((b, i) => {
        expect(b.status, b.text).toBe(200);
        expect(b.json.workspace).toMatchObject({ id: ids[i], name: `Team ${i} ${T}` });
        expect(b.json).toMatchObject({ tree: [] });
      });
      const personalTree = await ok(me, "GET", "/api/tree", undefined, { "x-workspace": personal });
      expectSeededOnce(personalTree, "personal workspace: ");
    });
  });
});

// ---------------------------------------------------------------------------
// c. Shared onboarding: many writes at once. The tests share one server and its owner; each
// uses people of its own, so they don't depend on each other.

test.describe("many writes at once", () => {
  let srv: Srv;
  let owner: Who;
  test.beforeAll(async () => {
    srv = await startFresh();
    owner = await signIn({ name: `Olive${T} Owner` });
    expect((await ok(owner, "GET", "/api/bootstrap")).role).toBe("owner");
  });
  test.afterAll(async () => {
    await srv?.stop();
  });

  test("an authorization code or a refresh token used twice at once works once", async () => {
    const oscar = await signIn({ name: `Oscar${T} OAuth` });
    const client = await registerClient();
    // The second use is a replay: it fails and ends the grant, so the tokens the first use got stop working too.
    const winner = (both: Res[]) => both.find((r) => r.status === 200)!.json as Tokens;

    for (const round of range(3)) {
      const c = await newCode(oscar, client);
      const both = await Promise.all([exchange(client, c), exchange(client, c)]);
      expect(both.map((r) => r.status).sort(), `code, round ${round + 1}: ${both.map((r) => r.text.slice(0, 120)).join(" | ")}`).toEqual([200, 400]);
      await expectEnded(client, winner(both), `code, round ${round + 1}`);
    }
    for (const round of range(3)) {
      const first = await exchange(client, await newCode(oscar, client));
      expect(first.status, first.text).toBe(200);
      const old = first.json.refresh_token as string;
      const both = await Promise.all([refresh(client, old), refresh(client, old)]);
      expect(both.map((r) => r.status).sort(), `refresh, round ${round + 1}: ${both.map((r) => r.text.slice(0, 120)).join(" | ")}`).toEqual([200, 400]);
      await expectEnded(client, winner(both), `refresh, round ${round + 1}`);
    }
  });

  test("an invite racing first sign-in stays pending, and only one response can win", async () => {
    // Use a workspace outside this server's automatic enrollment policy.
    const ws = await ok(owner, "POST", "/api/workspaces", { name: "Invitations" });
    const base = `/api/workspaces/${ws.id}`;
    // The worst order: the invite has found no account for the address, and its write waits while
    // the person signs up (on an invite row for the same address that the test inserts and holds
    // uncommitted, then rolls back).
    const email = `invitee.${T}@example.com`;
    const c = new pg.Client({ connectionString: dbUrl(DB) });
    await c.connect();
    await c.query("BEGIN");
    await c.query("INSERT INTO workspace_invites (workspace_id, email, role, created_at) VALUES ($1, $2, 'member', 0)", [ws.id, email]);
    const inviting = call(owner, "POST", base + "/invites", { emails: [email], role: "member" });
    await waitForLockWaiters(1);
    const joining = signInRaw({ email });
    await sleep(1000);
    await c.query("ROLLBACK");
    await c.end();
    const [invite, joined] = await Promise.all([inviting, joining]);
    expect(invite.status, invite.text).toBe(200);
    expect(joined.status, joined.text).toBe(200);
    const { members, invites } = await ok(owner, "GET", base + "/members");
    expect(invites.map((x: any) => x.email)).toEqual([email]);
    expect(members.map((m: any) => m.email)).not.toContain(email);
    const again = await signIn({ email });
    expect(again.user.id).toBe(joined.who!.user.id);
    const [pending] = await ok(again, "GET", "/api/workspace-invitations");
    const responses = await Promise.all(["accept", "decline"].map(action =>
      call(again, "POST", "/api/workspace-invitations/" + pending.id, { action })));
    expect(responses.map(r => r.status).sort()).toEqual([200, 404]);
    const after = await ok(owner, "GET", base + "/members");
    expect(after.invites).toEqual([]);
    expect(after.members.some((m: any) => m.email === email)).toBe(responses[0].status === 200);
  });
});

// ---------------------------------------------------------------------------
// d. Imports

/** A zip file of the given files, stored without compression (enough for a test upload). */
function storedZip(files: [name: string, text: string][]): Buffer {
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of files) {
    const n = Buffer.from(name, "utf8");
    const data = Buffer.from(text, "utf8");
    const crc = zlib.crc32(data);
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0);
    head.writeUInt16LE(20, 4); // version needed
    head.writeUInt16LE(0x0800, 6); // UTF-8 names
    head.writeUInt32LE(crc, 14);
    head.writeUInt32LE(data.length, 18);
    head.writeUInt32LE(data.length, 22);
    head.writeUInt16LE(n.length, 26);
    local.push(head, n, data);
    const dir = Buffer.alloc(46);
    dir.writeUInt32LE(0x02014b50, 0);
    dir.writeUInt16LE(20, 4);
    dir.writeUInt16LE(20, 6);
    dir.writeUInt16LE(0x0800, 8);
    dir.writeUInt32LE(crc, 16);
    dir.writeUInt32LE(data.length, 20);
    dir.writeUInt32LE(data.length, 24);
    dir.writeUInt16LE(n.length, 28);
    dir.writeUInt32LE(offset, 42);
    central.push(dir, n);
    offset += head.length + n.length + data.length;
  }
  const size = central.reduce((a, b) => a + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(size, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, ...central, end]);
}

/** A Markdown export from Notion: one page with `children` sub-pages, titles tagged with `tag`. */
function exportZip(tag: string, children: number): Blob {
  const hex = (k: string) => crypto.createHash("md5").update(k).digest("hex");
  const root = `Bulk ${tag} ${hex(tag)}`;
  const files: [string, string][] = [[`${root}.md`, `# Bulk ${tag}\n\nThe parent page.\n`]];
  for (const i of range(children)) {
    const title = `Child ${i} ${tag}`;
    files.push([`${root}/${title} ${hex(title)}.md`, `# ${title}\n\nSome text for child ${i}.\n`]);
  }
  return new Blob([new Uint8Array(storedZip(files))], { type: "application/zip" });
}

async function importZip(who: Who, name: string, blob: Blob): Promise<Res> {
  const form = new FormData();
  form.append("file", blob, name);
  const r = await fetch(`${BASE}/api/import`, { method: "POST", headers: { cookie: who.cookie }, body: form });
  const text = await r.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: r.status, json, text };
}

test.describe("imports at once", () => {
  let srv: Srv;
  let owner: Who;
  test.beforeAll(async () => {
    srv = await startFresh();
    owner = await signIn({ name: `Vera${T} Owner` });
    expect((await ok(owner, "GET", "/api/bootstrap")).role).toBe("owner");
  });
  test.afterAll(async () => {
    await srv?.stop();
  });

  test("two imports at once: each lands whole or not at all, never half, at its own position", async () => {
    const N = 150;
    const tags = [`ia${T}`, `ib${T}`];
    const zips = tags.map((t) => exportZip(t, N));
    const seen = new Map<string, Set<number>>(tags.map((t) => [t, new Set<number>()]));
    let done = false;
    // Read the tree over and over while both imports run: every read shows each import with
    // none of its pages or with all of them.
    const watch = (async () => {
      let reads = 0;
      while (!done || reads === 0) {
        const tree = (await ok(owner, "GET", "/api/tree")) as Node[];
        for (const t of tags) seen.get(t)!.add(tree.filter((n) => n.title.endsWith(` ${t}`)).length);
        reads++;
      }
      return reads;
    })();
    const results = await Promise.all(tags.map((t, i) => importZip(owner, `Export-${t}.zip`, zips[i])));
    done = true;
    const reads = await watch;
    for (const r of results) expect(r.status, r.text.slice(0, 300)).toBe(200);
    expect(reads).toBeGreaterThan(0);
    for (const t of tags) expect([...seen.get(t)!].filter((c) => c !== 0 && c !== N + 1), `partial imports seen for ${t}`).toEqual([]);

    const tree = (await ok(owner, "GET", "/api/tree")) as Node[];
    const roots = tags.map((t) => tree.find((n) => n.title === `Bulk ${t}`));
    for (const [i, root] of roots.entries()) {
      expect(root, `the imported page ${tags[i]}`).toBeTruthy();
      expect(tree.filter((n) => n.title.endsWith(` ${tags[i]}`))).toHaveLength(N + 1);
      expect(dupes(tree.filter((n) => n.parentId === root!.id).map((n) => n.position)), "positions of the children").toEqual([]);
    }
    // The two imports' top-level pages do not share a position.
    const tops = tree.filter((n) => n.parentId === null);
    expect(dupes(tops.map((n) => n.position)), "top-level positions used twice").toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// e. Access taken away while it is in use: OAuth grants revoked or disconnected while their
// tokens rotate, and someone removed while they connect apps and make tokens.

test.describe("access taken away while it is in use", () => {
  let srv: Srv;
  let owner: Who;
  test.beforeAll(async () => {
    srv = await startFresh();
    owner = await signIn({ name: `Rex${T} Owner` });
    expect((await ok(owner, "GET", "/api/bootstrap")).role).toBe("owner");
  });
  test.afterAll(async () => {
    await srv?.stop();
  });

  /** Refresh a grant over and over, each time with the newest refresh token, until a refresh fails or stop() is called. */
  function refreshLoop(clientId: string, tokens: Tokens) {
    let latest = tokens;
    let stopped = false;
    let count = 0;
    const done = (async () => {
      while (!stopped) {
        const r = await refresh(clientId, latest.refresh_token);
        if (r.status !== 200) {
          expect(r.status, r.text.slice(0, 200)).toBe(400);
          return;
        }
        latest = r.json;
        count++;
      }
    })();
    return {
      latest: () => latest,
      count: () => count,
      stop: async () => {
        stopped = true;
        await done;
      },
    };
  }

  test("a grant revoked or disconnected while it refreshes: none of its tokens keeps working", async () => {
    const rita = await signIn({ name: `Rita${T} Refresher` });
    const ways: [string, (clientId: string, tokens: Tokens) => Promise<Res>][] = [
      ["revoked by the app", (clientId, tokens) => oauthPost("/oauth/revoke", clientId, { token: tokens.refresh_token })],
      ["disconnected in Literacy", (clientId) => call(rita, "DELETE", `/api/tokens/apps/${clientId}`)],
    ];
    for (const [way, revoke] of ways) {
      for (const round of range(8)) {
        const client = await registerClient();
        const first = await exchange(client, await newCode(rita, client));
        expect(first.status, first.text).toBe(200);
        const loop = refreshLoop(client, first.json);
        // Each round revokes a little later, to meet a refresh at different points.
        await sleep(round * 3);
        const r = await revoke(client, loop.latest());
        expect(r.status, r.text.slice(0, 200)).toBe(200);
        // A refresh that slipped past the revocation would keep going: give it time to show.
        await sleep(50);
        await loop.stop();
        await expectEnded(client, loop.latest(), `${way}, round ${round + 1} (${loop.count()} refreshes)`);
      }
    }
  });

  test("someone removed while they connect apps and make tokens: nothing of theirs is left in the workspace", async () => {
    for (const round of range(4)) {
      const label = `round ${round + 1}`;
      const mia = await signIn({ name: `Mia${round}${T} Member` });
      const client = await registerClient();
      // Ready before the removal: a grant to refresh, a code to exchange and consent pages to allow.
      const first = await exchange(client, await newCode(mia, client));
      expect(first.status, first.text).toBe(200);
      const pending = await newCode(mia, client);
      const forms = await Promise.all(range(3).map(() => consentForm(mia, client)));

      const loop = refreshLoop(client, first.json);
      const [removed, pats, consents, exchanged] = await Promise.all([
        sleep(round * 2).then(() => call(owner, "DELETE", `/api/workspaces/default/members/${mia.user.id}`)),
        Promise.all(range(10).map((i) => sleep(i).then(() => call(mia, "POST", "/api/tokens", { name: `Race ${i}` })))),
        Promise.all(forms.map((f, i) => sleep(i * 2).then(() => allow(mia, f)))),
        exchange(client, pending),
      ]);
      await sleep(50);
      await loop.stop();
      expect(removed.status, `${label}: ${removed.text.slice(0, 200)}`).toBe(200);
      // Each call either got in before the removal or was refused; none failed.
      for (const p of pats) expect([200, 401, 403], `${label}: new API token: ${p.status} ${p.text.slice(0, 200)}`).toContain(p.status);
      for (const c of consents) expect([303, 403], `${label}: consent`).toContain(c.status);
      expect([200, 400], `${label}: code exchange: ${exchanged.text.slice(0, 200)}`).toContain(exchanged.status);

      const [left] = await query<{ pats: number; memberships: number }>(
        DB,
        `SELECT (SELECT COUNT(*)::int FROM api_tokens WHERE user_id = $1 AND workspace_id = $2) AS pats,
                (SELECT COUNT(*)::int FROM workspace_members WHERE user_id = $1 AND workspace_id = $2) AS memberships`,
        [mia.user.id, "default"],
      );
      expect(left).toEqual({ pats: 0, memberships: 0 });
      // Someone with no workspace left gets a new one of their own with the next request, and then
      // their grants work there. Half of the rounds make sure of that; none may read the old one.
      if (round % 2) expect((await call(mia, "GET", "/api/bootstrap")).status, label).toBe(200);
      const grants: Tokens[] = [loop.latest()];
      if (exchanged.status === 200) grants.push(exchanged.json);
      for (const g of [...grants]) {
        const again = await refresh(client, g.refresh_token);
        if (again.status === 200) grants.push(again.json);
      }
      for (const c of consents) {
        const late = c.code && (await exchange(client, c.code));
        if (late && late.status === 200) grants.push(late.json);
      }
      for (const g of grants) {
        const old = await call(null, "GET", "/api/tree", undefined, { authorization: `Bearer ${g.access_token}`, "x-workspace": "default" });
        expect([401, 403], `${label}: old workspace: ${old.status}`).toContain(old.status);
      }
    }
  });
});
