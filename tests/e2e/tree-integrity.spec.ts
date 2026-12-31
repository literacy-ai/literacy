// The page tree stays whole: nothing live under a trashed page, nothing deleted with a database
// it left, and property values always an object. Races run many calls at once over plain HTTP
// against a server of our own (startFresh). No browser.
import { test, expect } from "@playwright/test";
import { query, withDb } from "./pg";
import { DB, T, attachServerOutputOnFailure, call, ok, range, signIn, sleep, startFresh, tally, type Res, type Srv, type Who } from "./fresh";

attachServerOutputOnFailure();

let srv: Srv;
let owner: Who;

test.beforeAll(async () => {
  srv = await startFresh();
  owner = await signIn({ name: `Tess${T} Tree` });
});
test.afterAll(async () => {
  await srv?.stop();
});

const page = (title: string, extra: Record<string, unknown> = {}) => ok(owner, "POST", "/api/pages", { title, ...extra });

/** Live pages under `root` (any depth) whose parent is in the trash: hidden from the sidebar and the trash. */
async function orphans(root: string): Promise<string[]> {
  const rows = await query<{ title: string }>(
    DB,
    `WITH RECURSIVE t(id) AS (SELECT $1::text UNION SELECT p.id FROM pages p JOIN t ON p.parent_id = t.id)
     SELECT c.title FROM pages c JOIN t ON t.id = c.id JOIN pages p ON p.id = c.parent_id
     WHERE c.deleted_at IS NULL AND p.deleted_at IS NOT NULL`,
    [root],
  );
  return rows.map((r) => r.title);
}

/** Wait until a backend of the test database waits for a lock while running a statement like `like`. */
async function lockWait(like: string) {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const [r] = await query<{ n: number }>(
      DB,
      "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1 AND wait_event_type = 'Lock' AND query ILIKE $2",
      [DB, `%${like}%`],
    );
    if (r.n > 0) return;
    if (Date.now() > deadline) throw new Error(`no statement like "${like}" waits for a lock`);
    await sleep(20);
  }
}

// ---------------------------------------------------------------------------
// Create, move and restore racing a trash of the tree

type Tree = { root: string; child: string; db: string };

async function tree(label: string): Promise<Tree> {
  const root = await page(`${label} root ${T}`);
  const child = await page(`${label} child ${T}`, { parentId: root.id });
  const db = await page(`${label} db ${T}`, { parentId: child.id, kind: "database" });
  return { root: root.id, child: child.id, db: db.id };
}

/** Run `ops` all at once with the trash of `root` in the middle; every op answers 200 or 404. */
async function trashAmid(root: string, ops: (() => Promise<Res>)[]): Promise<Res[]> {
  const half = Math.floor(ops.length / 2);
  const all = [...ops.slice(0, half), () => call(owner, "DELETE", `/api/pages/${root}`), ...ops.slice(half)];
  const res = await Promise.all(all.map((f) => f()));
  expect(res[half].status, res[half].text).toBe(200);
  const out = [...res.slice(0, half), ...res.slice(half + 1)];
  for (const r of out) expect([200, 404], `${r.status} ${r.text.slice(0, 200)}`).toContain(r.status);
  return out;
}

/** Restoring the root brings back every page in `ids` (nothing was lost on the way). */
async function expectRestored(root: string, ids: string[]) {
  await ok(owner, "POST", `/api/pages/${root}/restore`);
  const live = new Set(
    (await query<{ id: string }>(DB, "SELECT id FROM pages WHERE id = ANY($1::text[]) AND deleted_at IS NULL", [ids])).map((r) => r.id),
  );
  expect(ids.filter((id) => !live.has(id)), "pages that did not come back").toEqual([]);
}

/** Three rounds of `ops` racing a trash of a new tree; no live page is left under a trashed one. */
async function race(label: string, setup: (t: Tree) => Promise<(() => Promise<Res>)[]>, keep: (r: Res, i: number) => string | null) {
  const seen: string[] = [];
  for (const round of range(3)) {
    const t = await tree(`${label} ${round}`);
    const ops = await setup(t);
    const res = await trashAmid(t.root, ops);
    seen.push(tally(res.map((r) => r.status)));
    expect(await orphans(t.root), `${label}, round ${round + 1} (${seen.at(-1)}): live pages under a trashed one`).toEqual([]);
    await expectRestored(t.root, res.map(keep).filter((x): x is string => !!x));
  }
  test.info().annotations.push({ type: "statuses", description: seen.join(" | ") });
}

test.describe("a tree trashed while pages are added or moved into it", () => {
  test("sub-pages, rows, row copies and template pages created while their parent is trashed: none is left live under it", async () => {
    const tpl = await page(`Template ${T}`, { isTemplate: true });
    await race(
      "Created",
      async (t) => {
        const originals: { id: string }[] = [];
        for (const i of range(10)) originals.push(await page(`Original ${i}`, { parentId: t.db }));
        // Mixed, so that each kind runs both before and after the trash.
        return range(10).flatMap((i) => [
          () => call(owner, "POST", "/api/pages", { title: `Kid ${i}`, parentId: t.child }),
          () => call(owner, "POST", `/api/databases/${t.db}/rows`, { title: `Row ${i}` }),
          () => call(owner, "POST", `/api/databases/${t.db}/rows/${originals[i].id}/duplicate`),
          () => call(owner, "POST", "/api/pages", { templateId: tpl.id, parentId: t.child, title: `From template ${i}` }),
        ]);
      },
      (r) => (r.status === 200 ? r.json.id : null),
    );
  });

  test("pages moved in (PATCH parentId and /move) while the tree is trashed: none is left live under it", async () => {
    for (const how of ["patch", "move"] as const) {
      const moved: string[] = [];
      await race(
        `Moves ${how}`,
        async (t) => {
          moved.length = 0;
          for (const i of range(20)) moved.push((await page(`Mover ${how} ${i} ${T}`)).id);
          return moved.map((id) =>
            how === "patch"
              ? () => call(owner, "PATCH", `/api/pages/${id}`, { parentId: t.child })
              : () => call(owner, "POST", `/api/pages/${id}/move`, { parentId: t.child }),
          );
        },
        // A page moved in comes back with the tree; one refused stayed where it was (live).
        (_r, i) => moved[i],
      );
    }
  });

  test("pages restored while their parent is trashed: none is left live under it", async () => {
    const kids: string[] = [];
    await race(
      "Restores",
      async (t) => {
        kids.length = 0;
        for (const i of range(20)) kids.push((await page(`Restored ${i} ${T}`, { parentId: t.child })).id);
        for (const id of kids) await ok(owner, "DELETE", `/api/pages/${id}`);
        return kids.map((id) => () => call(owner, "POST", `/api/pages/${id}/restore`));
      },
      // Restored in place (then trashed with the tree, and back now) or to the top level.
      (_r, i) => kids[i],
    );
  });
});

// ---------------------------------------------------------------------------
// Database membership follows the parent; purging a database deletes only its rows

test.describe("database rows and their database", () => {
  test("a row moved out with PATCH leaves its database, and deleting the database forever keeps it", async () => {
    const db = await page(`Purged db ${T}`, { kind: "database" });
    const db2 = await page(`Other db ${T}`, { kind: "database" });
    const home = await page(`Home ${T}`);
    const row = await ok(owner, "POST", `/api/databases/${db.id}/rows`, { title: `Leaving row ${T}` });
    const row2 = await ok(owner, "POST", `/api/databases/${db.id}/rows`, { title: `Switching row ${T}` });
    const loose = await page(`Joining page ${T}`);

    expect((await ok(owner, "PATCH", `/api/pages/${row.id}`, { parentId: home.id })).databaseId).toBeNull();
    expect((await ok(owner, "PATCH", `/api/pages/${row2.id}`, { parentId: db2.id })).databaseId).toBe(db2.id);
    expect((await ok(owner, "PATCH", `/api/pages/${loose.id}`, { parentId: db2.id })).databaseId).toBe(db2.id);

    await ok(owner, "DELETE", `/api/pages/${db.id}`);
    await ok(owner, "DELETE", `/api/pages/${db.id}/permanent`);
    for (const [p, parent] of [
      [row, home.id],
      [row2, db2.id],
    ]) {
      const got = await ok(owner, "GET", `/api/pages/${p.id}`);
      expect(got.page.parentId).toBe(parent);
      expect(got.page.deletedAt).toBeNull();
    }
    const rows = (await ok(owner, "GET", `/api/databases/${db2.id}`)).rows.map((r: { id: string }) => r.id);
    expect(rows.sort()).toEqual([row2.id, loose.id].sort());
  });

  test("a page whose database_id still names a database it left survives that database's purge", async () => {
    const db = await page(`Stale db ${T}`, { kind: "database" });
    const home = await page(`Stale home ${T}`);
    const p = await page(`Stale page ${T}`, { parentId: home.id });
    // As left by a move before database_id followed moves.
    await query(DB, "UPDATE pages SET database_id = $1 WHERE id = $2", [db.id, p.id]);
    await ok(owner, "DELETE", `/api/pages/${db.id}`);
    await ok(owner, "DELETE", `/api/pages/${db.id}/permanent`);
    const [r] = await query<{ database_id: string | null; deleted_at: number | null }>(DB, "SELECT database_id, deleted_at FROM pages WHERE id = $1", [
      p.id,
    ]);
    expect(r, "the page still exists").toBeTruthy();
    expect(r.database_id).toBeNull();
    expect(r.deleted_at).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Property values

test.describe("property values", () => {
  test("props that are not an object are refused, and a batch edit never turns stored values into an array", async () => {
    const p = await page(`Props ${T}`);
    for (const bad of ["abc", [1, 2], null, 5]) {
      const r = await call(owner, "PATCH", `/api/pages/${p.id}`, { props: bad });
      expect(r.status, `PATCH props ${JSON.stringify(bad)}: ${r.text}`).toBe(400);
      const c = await call(owner, "POST", "/api/pages", { title: `Bad ${T}`, props: bad === null ? "x" : bad });
      expect(c.status, `POST props ${JSON.stringify(bad)}: ${c.text}`).toBe(400);
    }
    expect((await query<{ t: string }>(DB, "SELECT jsonb_typeof(props) AS t FROM pages WHERE id = $1", [p.id]))[0].t).toBe("object");

    const db = await page(`Batch db ${T}`, { kind: "database" });
    const tags = (await ok(owner, "GET", `/api/databases/${db.id}`)).schema.properties[1].id;
    const row = await ok(owner, "POST", `/api/databases/${db.id}/rows`, { title: `Batch row ${T}` });
    // Stored values that are not an object (written outside the app) are replaced.
    await query(DB, `UPDATE pages SET props = '"text"' WHERE id = $1`, [row.id]);
    const out = await ok(owner, "PATCH", `/api/databases/${db.id}/rows`, { rows: [{ id: row.id, props: { [tags]: ["a"] } }] });
    expect(out.rows[0].props).toEqual({ [tags]: ["a"] });
    const [stored] = await query<{ props: unknown }>(DB, "SELECT props FROM pages WHERE id = $1", [row.id]);
    expect(stored.props).toEqual({ [tags]: ["a"] });
  });

  test("an edit retried after a deadlock merges into the values stored then, not the first try's", async () => {
    // Postgres ends the transaction whose deadlock check runs first: the edit's, one second after
    // it began to wait, if the cycle exists by then. On a busy machine the UPDATE below can come
    // later than that; then this session is the one ended, nothing was tested, and a new page tries again.
    let p: { id: string } | undefined;
    for (let attempt = 1; !p; attempt++) {
      const candidate = await page(`Retry ${attempt} ${T}`, { props: { a: "1", b: "1" } });
      const tested = await withDb(DB, async (c) => {
        await c.query("BEGIN");
        await c.query("SELECT 1 FROM search WHERE page_id = $1 FOR UPDATE", [candidate.id]);
        const edit = call(owner, "PATCH", `/api/pages/${candidate.id}`, { title: `Retry 2 ${T}`, props: { a: "2" } });
        // The edit holds the page row and waits for the search row. Taking the page row here is a
        // deadlock; the edit waited first, so its transaction is the one ended (and retried).
        await lockWait("UPDATE search SET title");
        try {
          await c.query(`UPDATE pages SET props = props || '{"b": "held"}' WHERE id = $1`, [candidate.id]);
        } catch (e) {
          if ((e as { code?: string }).code !== "40P01" || attempt >= 5) throw e;
          await c.query("ROLLBACK");
          await edit;
          return false;
        }
        await c.query("COMMIT");
        const r = await edit;
        expect(r.status, r.text).toBe(200);
        return true;
      });
      if (tested) p = candidate;
    }
    const [row] = await query<{ props: unknown; title: string }>(DB, "SELECT props, title FROM pages WHERE id = $1", [p.id]);
    expect(row.props).toEqual({ a: "2", b: "held" });
    expect(row.title).toBe(`Retry 2 ${T}`);
  });
});
