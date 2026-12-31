// The database layer under trouble: a connection killed inside a transaction, servers that
// start together, text PostgreSQL cannot store (NUL, lone surrogates), failures inside an
// outer transaction, and transaction edge cases (checked with a small script on pg.ts).
import { spawn, execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { test, expect } from "@playwright/test";
import * as Y from "yjs";
import { BASE, DB, E2E, PORT, T, attachServerOutputOnFailure, call, expectAlive, ok, signIn, sleep, startFresh, type Srv, type Who } from "./fresh";
import { e2eDbUrl, query, resetDatabase, withDb } from "./pg";
import { yConnect, DOC_FRAGMENT } from "./yclient";

attachServerOutputOnFailure();
test.describe.configure({ mode: "serial" });

const OTHER_PORT = E2E + 9;
const run = promisify(execFile);

type Proc = Srv & { base: string };

/** Start a server on `port` against the fresh server's database, without resetting it. */
function spawnServer(port: number, env: Record<string, string> = {}): Proc {
  const dir = path.resolve(`e2e-runs/${E2E}/db-resilience-${port}`);
  fs.rmSync(dir, { recursive: true, force: true });
  const out: string[] = [];
  const proc = spawn(process.execPath, ["--import", "tsx", "server/index.ts"], {
    env: {
      ...process.env,
      PORT: String(port),
      DATA_DIR: dir,
      DATABASE_URL: e2eDbUrl(PORT),
      DIST_DIR: path.join(dir, "no-dist"),
      PUBLIC_URL: `http://localhost:${port}`,
      TRUST_PROXY: "",
      AGENT_RATE_LIMIT: "",
      DEMO_MODE: "",
      DEV_LOGIN: "",
      ALLOWED_EMAILS: "",
      AUTO_JOIN_WORKSPACE: "default",
      SAMPLE_CONTENT: "",
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  proc.stdout!.on("data", (d) => out.push(String(d)));
  proc.stderr!.on("data", (d) => out.push(String(d)));
  let exited = false;
  proc.on("exit", () => (exited = true));
  return {
    base: `http://localhost:${port}`,
    output: () => out.join(""),
    exited: () => exited,
    stop: async () => {
      if (exited) return;
      const done = new Promise((r) => proc.once("exit", r));
      proc.kill("SIGTERM");
      const killer = setTimeout(() => proc.kill("SIGKILL"), 10_000);
      await done;
      clearTimeout(killer);
    },
  };
}

async function answers(p: Proc) {
  try {
    return (await fetch(`${p.base}/auth/config`)).ok;
  } catch {
    return false;
  }
}

/** Backends of the app on the test database waiting on an advisory lock. */
const advisoryWaiters = async () =>
  (
    await query<{ n: number }>(
      DB,
      "SELECT COUNT(*)::int AS n FROM pg_stat_activity WHERE datname = $1 AND wait_event_type = 'Lock' AND wait_event = 'advisory' AND application_name = 'literacy'",
      [DB],
    )
  )[0].n;

let srv: Srv | null = null;
const extra: Proc[] = [];
test.afterEach(async ({}, info) => {
  for (const p of extra.splice(0)) {
    if (info.status !== info.expectedStatus) await info.attach(`server ${p.base}`, { body: p.output(), contentType: "text/plain" });
    await p.stop();
  }
  await srv?.stop();
  srv = null;
});

test("a connection killed inside a transaction fails that request only; the server keeps running @smoke", async () => {
  srv = await startFresh();
  const maya = await signIn({ name: `Maya${T} Kill` });
  const page = await ok(maya, "POST", "/api/pages", { title: `Kill ${T}` });
  await withDb(DB, async (c) => {
    // Hold the lock the favorites request takes inside its transaction, so it waits there.
    await c.query("BEGIN");
    await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`favorites:${maya.user.id}`]);
    const pending = call(maya, "POST", `/api/favorites/${page.id}`);
    await expect.poll(advisoryWaiters, { timeout: 10_000 }).toBe(1);
    const killed = await c.query(
      "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND wait_event = 'advisory' AND application_name = 'literacy'",
      [DB],
    );
    expect(killed.rowCount).toBe(1);
    await c.query("COMMIT");
    expect((await pending).status).toBe(500);
  });
  await sleep(500);
  await expectAlive(srv);
  // Later requests work, the same one included.
  await ok(maya, "POST", `/api/favorites/${page.id}`);
  await ok(maya, "GET", "/api/bootstrap");
  await expectAlive(srv);
});

test("servers starting together wait for migrations longer than the statement timeout", async () => {
  await resetDatabase(DB);
  await withDb(DB, async (c) => {
    // A long migration by someone else: the migration lock is held while both servers start.
    await c.query("SELECT pg_advisory_lock(4217031337)");
    const env = { DATABASE_STATEMENT_TIMEOUT_MS: "1000" };
    extra.push(spawnServer(PORT, env), spawnServer(OTHER_PORT, env));
    await expect.poll(advisoryWaiters, { timeout: 60_000 }).toBe(2);
    // Well past the statement timeout: both still wait.
    await sleep(3000);
    for (const p of extra) expect(p.exited(), p.output()).toBe(false);
    await c.query("SELECT pg_advisory_unlock(4217031337)");
  });
  for (const p of extra) await expect.poll(() => answers(p), { timeout: 60_000 }).toBe(true);
  for (const p of extra) expect(p.output()).not.toMatch(/statement timeout/);
  expect((await query<{ n: number }>(DB, "SELECT COUNT(*)::int AS n FROM schema_migrations"))[0].n).toBeGreaterThan(0);
});

test("the demo signs in only guests, and refuses settings or a database that would mix them with real accounts", async () => {
  srv = await startFresh();
  await signIn({ name: `Owner${T}` });
  await srv.stop();
  srv = null;
  const refused = spawnServer(PORT, { DEMO_MODE: "true", AUTO_JOIN_WORKSPACE: "" });
  extra.push(refused);
  await expect.poll(refused.exited, { timeout: 15_000 }).toBe(true);
  expect(refused.output()).toContain("DEMO_MODE needs a database of its own");

  await resetDatabase(DB);
  const joined = spawnServer(PORT, { DEMO_MODE: "true" });
  extra.push(joined);
  await expect.poll(joined.exited, { timeout: 15_000 }).toBe(true);
  expect(joined.output()).toContain("DEMO_MODE can't be used with AUTO_JOIN_WORKSPACE");

  const demo = spawnServer(PORT, {
    AUTO_JOIN_WORKSPACE: "",
    DEMO_MODE: "true", OIDC_ISSUER: "https://id.example.test", OIDC_CLIENT_ID: "unused", OIDC_CLIENT_SECRET: "unused",
  });
  extra.push(demo);
  await expect.poll(() => answers(demo), { timeout: 15_000 }).toBe(true);
  expect(await (await fetch(`${demo.base}/auth/config`)).json()).toMatchObject({ demo: true, demoHours: 12, oidc: null, devLogin: false, autoLogin: false });
  expect((await fetch(`${demo.base}/auth/dev`, { method: "POST", headers: { "content-type": "application/json" }, body: '{"name":"Mallory"}' })).status).toBe(404);
  expect((await fetch(`${demo.base}/auth/demo`, { method: "POST" })).status).toBe(200);
  await demo.stop();
});

test("transactions: leftover branches of a failed one do not write, and a rolled-back savepoint drops its after-commit callbacks", async () => {
  await resetDatabase(DB);
  const dir = path.resolve(`e2e-runs/${E2E}`);
  fs.mkdirSync(dir, { recursive: true });
  const script = path.join(dir, "db-resilience-tx.mts");
  const pgTs = path.resolve("server/pg.ts");
  fs.writeFileSync(
    script,
    `import { tx, q, afterCommit, pool } from ${JSON.stringify(pgTs)};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
await q.run("CREATE TABLE t (v TEXT)");
let late = "not run";
await tx(async () => {
  await Promise.all([
    q.run("SELECT 1 / 0"),
    (async () => {
      await sleep(300);
      try { await q.run("INSERT INTO t VALUES ('late')"); late = "ran"; } catch { late = "refused"; }
    })(),
  ]);
}).catch(() => {});
await sleep(600);
const rows = await q.value("SELECT COUNT(*) FROM t");
let fired = false;
await tx(async () => {
  await tx(async () => {
    afterCommit(() => (fired = true));
    throw new Error("inner fails");
  }).catch(() => {});
  await q.run("INSERT INTO t VALUES ('outer')");
});
let keptOuter = false;
await tx(async () => {
  await tx(async () => afterCommit(() => (keptOuter = true)));
});
console.log(JSON.stringify({ late, rows, fired, keptOuter, outer: await q.value("SELECT COUNT(*) FROM t WHERE v = 'outer'") }));
await pool.end();
`,
  );
  const { stdout } = await run(process.execPath, ["--import", "tsx", script], { env: { ...process.env, DATABASE_URL: e2eDbUrl(PORT) } });
  const r = JSON.parse(stdout.trim().split("\n").pop()!);
  expect(r).toEqual({ late: "refused", rows: 0, fired: false, keptOuter: true, outer: 1 });
});

// ---------------------------------------------------------------------------
// Text PostgreSQL cannot store

const BAD = "\u0000"; // NUL
const LONE = "\ud800"; // a lone surrogate

async function searchIds(who: Who, text: string): Promise<string[]> {
  const r = await ok(who, "GET", `/api/search?q=${encodeURIComponent(text)}`);
  return r.map((x: { id: string }) => x.id);
}
const backlinks = async (who: Who, id: string): Promise<string[]> => (await ok(who, "GET", `/api/pages/${id}`)).backlinks.map((b: { id: string }) => b.id);
const inboxFor = async (who: Who, pageId: string) =>
  ((await ok(who, "GET", "/api/inbox?view=all")).items as { type: string; page: { id: string }; snippet: string }[]).filter((i) => i.page.id === pageId);

test("NUL and lone surrogates in content, titles and comments are stored without them", async () => {
  srv = await startFresh();
  const maya = await signIn({ name: `Maya${T} Text` });
  const sam = await signIn({ name: `Sam${T} Text` });
  await ok(maya, "GET", "/api/bootstrap");
  await ok(sam, "GET", "/api/bootstrap");
  const target = await ok(maya, "POST", "/api/pages", { title: `Target ${T}` });
  const source = await ok(maya, "POST", "/api/pages", { title: `Source ${T}`, props: { note: `a${BAD}b${LONE}` } });
  expect(source.title).toBe(`Source ${T}`);

  // 1. Typed in the live document: text with a NUL and a link to the target.
  const y = yConnect(BASE, maya.cookie, source.id);
  await y.synced;
  y.doc.transact(() => {
    const frag = y.doc.getXmlFragment(DOC_FRAGMENT);
    let group = frag.get(0) as Y.XmlElement | undefined;
    if (!(group instanceof Y.XmlElement)) {
      group = new Y.XmlElement("blockGroup");
      frag.insert(0, [group]);
    }
    const container = new Y.XmlElement("blockContainer");
    container.setAttribute("id", `nul${T}`);
    const para = new Y.XmlElement("paragraph");
    const text = new Y.XmlText();
    para.insert(0, [text]);
    container.insert(0, [para]);
    group.insert(group.length, [container]);
    const first = `Liveword${T}${BAD} after the NUL${LONE} `;
    text.insert(0, first);
    text.insert(first.length, "see target", { link: { href: `/p/${target.id}` } });
  });
  await expect.poll(() => searchIds(maya, `Liveword${T}`), { timeout: 20_000 }).toContain(source.id);
  await expect.poll(() => backlinks(maya, target.id), { timeout: 10_000 }).toContain(source.id);
  y.close();

  // 2. Comments (the app's thread route): the page's follower is notified, also of the next one.
  const body = (t: string) => [{ type: "paragraph", content: [{ type: "text", text: t, styles: {} }] }];
  await ok(sam, "POST", `/api/pages/${source.id}/threads`, { initialComment: { body: body(`First${BAD} comment${LONE}`) } });
  await expect.poll(async () => (await inboxFor(maya, source.id)).length, { timeout: 20_000 }).toBe(1);
  expect((await inboxFor(maya, source.id))[0].snippet).toContain("First comment");
  await ok(sam, "POST", `/api/pages/${source.id}/threads`, { initialComment: { body: body("Second comment") } });
  await expect.poll(async () => (await inboxFor(maya, source.id)).length, { timeout: 20_000 }).toBe(2);

  // 3. Trash and restore: the page comes back, searchable.
  await ok(maya, "DELETE", `/api/pages/${source.id}`);
  await ok(maya, "POST", `/api/pages/${source.id}/restore`);
  expect(await searchIds(maya, `Liveword${T}`)).toContain(source.id);

  // 4. The agent API: title, blocks and a comment with NUL and a lone surrogate.
  const agentPage = await ok(maya, "POST", "/api/agent/pages", {
    title: `Agent${BAD} page ${T}${LONE}`,
    blocks: [
      {
        type: "paragraph",
        content: [
          { type: "text", text: `Agentword${T}${BAD} text${LONE} `, styles: {} },
          { type: "link", href: `/p/${target.id}`, content: [{ type: "text", text: "target", styles: {} }] },
        ],
      },
    ],
  });
  expect(agentPage.title).toBe(`Agent page ${T}�`);
  await expect.poll(() => searchIds(maya, `Agentword${T}`), { timeout: 20_000 }).toContain(agentPage.id);
  await expect.poll(() => backlinks(maya, target.id), { timeout: 10_000 }).toContain(agentPage.id);
  await ok(sam, "POST", `/api/agent/pages/${agentPage.id}/comments`, { text: `Agent${BAD} comment${LONE}` });
  await expect.poll(async () => (await inboxFor(maya, agentPage.id)).length, { timeout: 20_000 }).toBe(1);

  // Nothing with a NUL reached the database.
  const nul = await query<{ n: number }>(
    DB,
    "SELECT (SELECT COUNT(*) FROM search WHERE body LIKE '%' || chr(65533) || '%' OR title LIKE '%' || chr(65533) || '%')::int AS n",
  );
  expect(nul[0].n).toBeGreaterThan(0); // lone surrogates became U+FFFD
  expect(srv.output()).not.toMatch(/post-save processing failed|22021|22P02|unsupported Unicode/);
  await expectAlive(srv);
});
