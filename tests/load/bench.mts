// The only target is the private Compose fixture. Never point a load run at
// a user's workspace. Synthetic pages use real ACLs and a search index.
import assert from "node:assert/strict";
import pg from "pg";
import { yConnect, yText, yAppendParagraph, sleep } from "../e2e/yclient.ts";

function count(key: string, max: number) {
  const n = Number(process.env[key]);
  assert(Number.isInteger(n) && n >= 1 && n <= max, `${key} must be 1..${max}`);
  return n;
}
const pages = count("PAGES", 100000);
const rows = count("ROWS", 100000);
const readers = count("READERS", 100);
const editors = count("EDITORS", 20);
const rounds = count("ROUNDS", 100);
const base = "http://app:18370";
const db = new pg.Client({ connectionString: "postgres://postgres:fixture@db:5432/literacy_bench" });
const samples = new Map<string, number[]>();
function record(metric: string, start: number) {
  if (!samples.has(metric)) samples.set(metric, []);
  samples.get(metric)!.push(performance.now() - start);
}
async function request(url: string, cookie = "", body?: object) {
  const r = await fetch(base + url, {
    headers: { cookie, "content-type": "application/json" },
    method: body ? "POST" : "GET",
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(120000),
  });
  assert.ok(r.ok, `${url}: HTTP ${r.status}`);
  return r;
}
async function login(i: number) {
  const r = await request("/auth/dev", "", { name: "Load user " + i });
  const cookie = r.headers.get("set-cookie")!.split(";")[0];
  await r.json();
  return cookie;
}
async function until(check: () => boolean | Promise<boolean>, ms: number) {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("Synchronization timed out");
    await sleep(50);
  }
}
const clients: ReturnType<typeof yConnect>[] = [];
try {
  await db.connect();
  assert.equal((await db.query("SELECT count(*)::int AS n FROM users")).rows[0].n, 0, "Recreate the disposable fixture for every run");
  const owner = await login(0);
  await (await request("/api/bootstrap", owner)).json();
  const users = [owner];
  for (let i = 1; i < Math.max(2, readers, editors); i++) users.push(await login(i));
  const create = async (kind: string) => (await (await request("/api/pages", owner, { kind, title: "Benchmark " + kind })).json()).id;
  const page = await create("page"),
    database = await create("database");
  const start = performance.now();
  await db.query(
    `INSERT INTO pages (id, workspace_id, parent_id, title, position,created_at,updated_at)
    SELECT 'page'||i,'default',$1,'Launch project '||i,i,1,1 FROM generate_series(1,$2::int)i`,
    [page, pages],
  );
  await db.query(
    `INSERT INTO pages (id,workspace_id,parent_id,database_id,title,position,created_at,updated_at)
    SELECT 'row'||i,'default',$1,$1,'Task '||i,i,1,1 FROM generate_series(1,$2::int)i`,
    [database, rows],
  );
  await db.query(
    `INSERT INTO search (page_id,workspace_id,title,body) SELECT id,workspace_id,title,'Product planning' FROM pages WHERE parent_id=$1`,
    [page],
  );
  record("seed", start);
  for (const c of users.slice(0, editors)) clients.push(yConnect(base, c, page));
  let ready = 0;
  for (const c of clients) void c.synced.then(() => ready++);
  await until(() => ready === editors, 30000);
  const begin = performance.now();
  const work = users.slice(0, readers).map(async (cookie, index) => {
    for (let i = 0; i < rounds; i++) {
      const search = (i + index) % 3 === 0;
      const before = performance.now();
      const hit = await (
        await request(search ? "/api/search?q=launch" : "/api/pages/page" + (1 + ((index * rounds + i) % pages)), cookie)
      ).json();
      assert(search ? hit.length > 0 : !!hit.page);
      record(search ? "search" : "read", before);
    }
  });
  work.push(
    (async () => {
      const before = performance.now();
      const result = await (await request("/api/databases/" + database, owner)).json();
      assert.equal(result.rows.length, rows);
      record("database", before);
    })(),
  );
  work.push(
    (async () => {
      const markers = clients.map((_, i) => `[edit-${i}]`);
      const before = performance.now();
      clients.forEach((c, i) => yAppendParagraph(c.doc, markers[i]));
      await until(() => clients.every((c) => markers.every((m) => yText(c.doc).includes(m))), 30000);
      record("editor convergence", before);
    })(),
  );
  await Promise.all(work);
  console.log(
    JSON.stringify(
      {
        pages,
        rows,
        readers,
        editors,
        rounds,
        wallMs: Math.round(performance.now() - begin),
        measurements: [...samples].map(([name, times]) => {
          times.sort((a, b) => a - b);
          const pct = (p: number) => Math.round(times[Math.ceil(times.length * p) - 1]);
          return { name, count: times.length, p50Ms: pct(0.5), p95Ms: pct(0.95), maxMs: pct(1) };
        }),
      },
      null,
      2,
    ),
  );
} finally {
  clients.forEach((c) => c.close());
  await db.end();
}
