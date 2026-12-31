// Trash retention: pages that stayed in Trash past the retention time are deleted for good by a
// server job. Two servers of our own share one database (as behind a load balancer), with a
// short retention and a fast job, so nothing waits 30 days.
import { execFileSync, spawn } from "node:child_process";
import path from "node:path";
import fs from "node:fs";
import pg from "pg";
import * as Y from "yjs";
import { test, expect } from "@playwright/test";
import { e2eDbName, e2eDbUrl, resetDatabase } from "./pg";

const E2E = Number(process.env.E2E_PORT ?? 3100);
const PORT_A = E2E + 5;
const PORT_B = E2E + 6;
const DB_URL = e2eDbUrl(PORT_A);
const DIR = path.resolve(`e2e-runs/${E2E}/retention`);
const RETENTION_MS = 4000;

type Srv = { url: string; stop: () => Promise<void>; output: () => string };

async function startServer(port: number, env: Record<string, string>): Promise<Srv> {
  const out: string[] = [];
  const url = `http://localhost:${port}`;
  const proc = spawn(process.execPath, ["--import", "tsx", "server/index.ts"], {
    env: {
      ...process.env,
      PORT: String(port),
      DATA_DIR: path.join(DIR, String(port)),
      DATABASE_URL: DB_URL,
      DIST_DIR: path.join(DIR, "no-dist"),
      PUBLIC_URL: url,
      TRUST_PROXY: "",
      AGENT_RATE_LIMIT: "",
      DEMO_MODE: "",
      DEV_LOGIN: "true",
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
  const deadline = Date.now() + 60_000;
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
    output: () => out.join(""),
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

async function sql<T extends pg.QueryResultRow>(text: string, params: unknown[] = []): Promise<T[]> {
  const c = new pg.Client({ connectionString: DB_URL });
  await c.connect();
  try {
    return (await c.query<T>(text, params)).rows;
  } finally {
    await c.end();
  }
}

test.describe("trash retention", () => {
  test.describe.configure({ mode: "serial" });
  let a: Srv;
  let b: Srv;
  let cookie = "";

  const call = async (srv: Srv, method: string, url: string, body?: unknown) => {
    const r = await fetch(srv.url + url, {
      method,
      headers: { cookie, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await r.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {}
    return { status: r.status, json };
  };

  test.beforeAll(async () => {
    fs.rmSync(DIR, { recursive: true, force: true });
    await resetDatabase(e2eDbName(PORT_A));
    const env = { TRASH_RETENTION_MS: String(RETENTION_MS), TRASH_SWEEP_MS: "300" };
    a = await startServer(PORT_A, env);
    b = await startServer(PORT_B, env);
    const r = await fetch(`${a.url}/auth/dev`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Rita Retention" }) });
    expect(r.status).toBe(200);
    cookie = r.headers.getSetCookie().map((c) => c.split(";")[0]).find((c) => c.startsWith("lit_session="))!;
  });
  test.afterAll(async () => {
    await a?.stop();
    await b?.stop();
  });

  test("expired pages go for good with their sub-pages; live, restored and recent ones stay", async () => {
    const make = async (title: string, parentId?: string) => (await call(a, "POST", "/api/pages", { title, parentId })).json as { id: string };
    const old = await make("Old trash");
    const kid = await make("Old kid", old.id);
    const restored = await make("Restored in time");
    const live = await make("Never trashed");
    for (const p of [old, restored]) expect((await call(a, "DELETE", `/api/pages/${p.id}`)).status).toBe(200);
    expect((await call(a, "GET", "/api/trash/retention")).json).toEqual({ days: 1 });
    // Not yet: the retention time has not passed.
    await new Promise((r) => setTimeout(r, 1200));
    expect((await call(b, "GET", `/api/pages/${old.id}`)).status).toBe(200);
    expect((await call(a, "POST", `/api/pages/${restored.id}/restore`)).status).toBe(200);
    const recent = await make("Trashed late");
    // Then it goes, on whichever server looked first, with its sub-page.
    await expect.poll(async () => (await call(b, "GET", `/api/pages/${old.id}`)).status, { timeout: 15_000 }).toBe(404);
    expect((await call(a, "GET", `/api/pages/${kid.id}`)).status).toBe(404);
    expect(await sql("SELECT id FROM pages WHERE id = ANY($1::text[])", [[old.id, kid.id]])).toEqual([]);
    expect(await sql("SELECT page_id FROM search WHERE page_id = ANY($1::text[])", [[old.id, kid.id]])).toEqual([]);
    expect((await call(a, "DELETE", `/api/pages/${recent.id}`)).status).toBe(200);
    expect((await call(a, "GET", `/api/pages/${recent.id}`)).status).toBe(200);
    expect((await call(a, "GET", `/api/pages/${restored.id}`)).json.page.deletedAt).toBeNull();
    expect((await call(a, "GET", `/api/pages/${live.id}`)).status).toBe(200);
    expect((await call(a, "GET", "/api/trash")).json.map((t: any) => t.id)).toEqual([recent.id]);
  });

  test("TRASH_RETENTION_DAYS=0 keeps pages until someone deletes them", async () => {
    // The other server still deletes after a few seconds.
    await Promise.all([a.stop(), b.stop()]);
    b = await startServer(PORT_B, { TRASH_RETENTION_DAYS: "0", TRASH_SWEEP_MS: "300" });
    expect((await call(b, "GET", "/api/trash/retention")).json).toEqual({ days: 0 });
    const { id } = (await call(b, "POST", "/api/pages", { title: "Ancient trash" })).json;
    expect((await call(b, "DELETE", `/api/pages/${id}`)).status).toBe(200);
    await sql("UPDATE pages SET deleted_at = 1 WHERE id = $1", [id]);
    await new Promise((r) => setTimeout(r, 1500)); // several sweeps
    expect((await call(b, "GET", "/api/trash")).json.map((t: any) => t.id)).toContain(id);
    expect((await call(b, "POST", `/api/pages/${id}/restore`)).status).toBe(200);
  });
});

// deleting a page for good also deletes its uploaded files, unless something still uses them.
test.describe("uploaded files of deleted pages", () => {
  test.describe.configure({ mode: "serial" });
  // Two servers on one database and one upload folder, as behind a load balancer.
  const DATA = path.join(DIR, "shared-data");
  let a: Srv;
  let b: Srv;
  let cookie = "";

  const call = async (srv: Srv, method: string, url: string, body?: unknown) => {
    const r = await fetch(srv.url + url, {
      method,
      headers: { cookie, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, json: (await r.json().catch(() => null)) as any };
  };
  const make = async (title: string) => (await call(a, "POST", "/api/pages", { title })).json as { id: string };
  const foreignPage = async (name: string) => {
    const login = await fetch(`${a.url}/auth/dev`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name }),
    });
    expect(login.status).toBe(200);
    const outsider = login.headers.getSetCookie().map((c) => c.split(";")[0]).find((c) => c.startsWith("lit_session="))!;
    const foreign = await fetch(`${a.url}/api/pages`, {
      method: "POST", headers: { cookie: outsider, "content-type": "application/json" }, body: JSON.stringify({ title: "Unrelated page" }),
    });
    expect(foreign.status).toBe(200);
    return { session: outsider, id: (await foreign.json()).id as string };
  };
  /** Upload a file into a page or workspace; returns its stored name. */
  const upload = async (pageId: string | null, name: string) => {
    const form = new FormData();
    form.append("file", new Blob([`file ${name}`]), name);
    const r = await fetch(`${a.url}/api/uploads${pageId ? "?pageId=" + pageId : ""}`, { method: "POST", headers: { cookie }, body: form });
    expect(r.status).toBe(200);
    return ((await r.json()) as { url: string }).url.replace("/uploads/", "");
  };
  const onDisk = (name: string) => fs.existsSync(path.join(DATA, "uploads", name));
  const recorded = async (name: string) => (await sql<{ page_id: string | null }>("SELECT page_id FROM uploads WHERE name = $1", [name]))[0];
  /** A document with an image block that shows the file, as the editor stores it. */
  const docWith = (name: string) => {
    const doc = new Y.Doc();
    const image = new Y.XmlElement("image");
    image.setAttribute("url", `/uploads/${name}`);
    doc.getXmlFragment("document-store").insert(0, [image]);
    return Buffer.from(Y.encodeStateAsUpdate(doc));
  };

  test.beforeAll(async () => {
    fs.rmSync(DIR, { recursive: true, force: true });
    await resetDatabase(e2eDbName(PORT_A));
    const env = { DATA_DIR: DATA, AUTO_JOIN_WORKSPACE: "", TRASH_RETENTION_MS: String(RETENTION_MS), TRASH_SWEEP_MS: "300", UPLOAD_RETENTION_MS: "1000" };
    a = await startServer(PORT_A, env);
    b = await startServer(PORT_B, env);
    const r = await fetch(`${a.url}/auth/dev`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Fiona Files" }) });
    expect(r.status).toBe(200);
    cookie = r.headers.getSetCookie().map((c) => c.split(";")[0]).find((c) => c.startsWith("lit_session="))!;
  });
  test.afterAll(async () => {
    await a?.stop();
    await b?.stop();
  });

  test("deleting a page from Trash by hand deletes its files, except those something still uses", async () => {
    const gone = await make("Gone");
    const live = await make("Live");
    const trashed = await make("In trash");
    const versioned = await make("Has a version");
    const own = await upload(gone.id, "own.png");
    const inCover = await upload(gone.id, "cover.png");
    const inTrashedDoc = await upload(gone.id, "doc.png");
    const inVersion = await upload(gone.id, "version.png");
    for (const f of [own, inCover, inTrashedDoc, inVersion]) expect(onDisk(f)).toBe(true);
    // The page shows its own file; other pages use the rest.
    expect((await call(a, "PATCH", `/api/pages/${gone.id}`, { cover: `/uploads/${own}` })).status).toBe(200);
    expect((await call(a, "PATCH", `/api/pages/${live.id}`, { cover: `/uploads/${inCover}` })).status).toBe(200);
    await sql("INSERT INTO docs (page_id, state) VALUES ($1, $2) ON CONFLICT (page_id) DO UPDATE SET state = EXCLUDED.state", [trashed.id, docWith(inTrashedDoc)]);
    await sql("INSERT INTO snapshots (id, page_id, state, created_at) VALUES ('snapfile1', $1, $2, $3)", [versioned.id, docWith(inVersion), Date.now()]);

    expect((await call(a, "DELETE", `/api/pages/${gone.id}`)).status).toBe(200);
    // In Trash the page can still be restored: nothing is deleted.
    await new Promise((r) => setTimeout(r, 1000));
    expect(onDisk(own)).toBe(true);
    expect((await call(a, "DELETE", `/api/pages/${trashed.id}`)).status).toBe(200);
    expect((await call(b, "DELETE", `/api/pages/${gone.id}/permanent`)).status).toBe(200);

    await expect.poll(() => onDisk(own), { timeout: 10_000 }).toBe(false);
    expect(await recorded(own)).toBeUndefined();
    // The others now belong to a page that uses them, and stay.
    await expect.poll(async () => (await recorded(inVersion))?.page_id, { timeout: 10_000 }).toBe(versioned.id);
    expect((await recorded(inCover))?.page_id).toBe(live.id);
    expect((await recorded(inTrashedDoc))?.page_id).toBe(trashed.id);
    for (const f of [inCover, inTrashedDoc, inVersion]) expect(onDisk(f)).toBe(true);
    const r = await fetch(`${b.url}/uploads/${inCover}`, { headers: { cookie } });
    expect(r.status).toBe(200);

    // When the last page that uses a file goes (here by the retention job), the file goes too.
    await expect.poll(() => onDisk(inTrashedDoc), { timeout: 20_000 }).toBe(false);
    expect(onDisk(inCover)).toBe(true);
    expect(onDisk(inVersion)).toBe(true);
    for (const s of [a, b]) expect(s.output()).not.toContain("cleanup failed");
  });

  test("references outside the original workspace cannot inherit a deleted page's files", async () => {
    const gone = await make("Delete this page");
    const kept = await make("Another imported page");
    const linked = await upload(gone.id, "linked.png");
    const image = await upload(gone.id, "image.png");
    const shared = await upload(gone.id, "shared.png");
    const { session: outsider, id: other } = await foreignPage("Terry Tenant");
    const read = async (name: string, session: string) => (await fetch(`${a.url}/uploads/${name}`, { headers: { cookie: session } })).status;
    expect(await read(image, outsider)).toBe(404);
    await sql("UPDATE pages SET cover = $1 WHERE id = $2", [`/uploads/${linked}`, other]);
    await sql("INSERT INTO docs (page_id, state) VALUES ($1, $2) ON CONFLICT (page_id) DO UPDATE SET state = EXCLUDED.state", [other, docWith(image)]);
    // Simulate stale primary and imported references after an earlier cleanup.
    await sql("UPDATE uploads SET page_id = $1 WHERE name = $2", [other, linked]);
    await sql("UPDATE uploads SET import_pages = $1 WHERE name = $2", [[gone.id, other, kept.id], shared]);
    // The import list grants access. Keep an actual reference on the surviving page.
    await sql("UPDATE pages SET icon = $1 WHERE id = $2", [`/uploads/${shared}`, kept.id]);
    expect(await read(linked, outsider)).toBe(404);
    expect(await read(shared, outsider)).toBe(404);
    await sql("UPDATE uploads SET page_id = $1 WHERE name = $2", [gone.id, linked]);
    expect((await call(a, "DELETE", `/api/pages/${gone.id}`)).status).toBe(200);
    expect((await call(a, "DELETE", `/api/pages/${gone.id}/permanent`)).status).toBe(200);
    await expect.poll(() => onDisk(linked) || onDisk(image), { timeout: 10_000 }).toBe(false);
    await expect.poll(async () => (await recorded(shared))?.page_id).toBe(kept.id);
    expect(await read(shared, cookie)).toBe(200);
    expect(await read(shared, outsider)).toBe(404);
    for (const s of [a, b]) expect(s.output()).not.toContain("cleanup failed");
  });

  test("unreferenced uploads expire without changing access or losing recoverable files", async () => {
    test.setTimeout(60_000);
    // Only the explicit sweeps below should advance the retention clock.
    await Promise.all([a.stop(), b.stop()]);
    a = await startServer(PORT_A, { DATA_DIR: DATA, AUTO_JOIN_WORKSPACE: "", TRASH_RETENTION_MS: "0" });
    const hour = 3_600_000;
    const sweep = (now: number, status = 204, busy = false) => {
      execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
        import { cleanOrphanUploads } from "./server/uploadCleanup.ts";
        import { pool } from "./server/pg.ts";
        globalThis.fetch = async (url, options) => {
          if (options.method !== "DELETE" || !new URL(url).pathname.endsWith("/uploads/original/aaaaaaaaaaaaaaaa.png"))
            process.exit(7);
          return new Response(null, {status: ${status}});
        };
        try { await cleanOrphanUploads(Number(process.argv[1]), () => ${busy}); }
        finally { await pool.end(); }
      `, String(now)], { env: { ...process.env, DATA_DIR: DATA, DATABASE_URL: DB_URL,
        LITERACY_UPLOAD_S3_BUCKET: "private-media", LITERACY_UPLOAD_S3_ENDPOINT: "https://storage.invalid",
        LITERACY_UPLOAD_S3_ACCESS_KEY_ID: "fixture-access", LITERACY_UPLOAD_S3_SECRET_ACCESS_KEY: "fixture-secret",
      } });
    };
    const owner = (await call(a, "POST", "/api/pages", { title: "Original", isPrivate: true })).json;
    const copy = await make("Reference");
    const { session: second, id: other } = await foreignPage("Second Reader");
    const loose = await upload(null, "abandoned.png");
    const detached = await upload(null, "detached.png");
    const icon = await upload(null, "workspace.png");
    const removed = await upload(owner.id, "removed.png");
    const history = await upload(owner.id, "history.png");
    const comment = await upload(null, "comment.png");
    const view = await upload(null, "database.png");
    const doc = new Y.Doc();
    doc.getMap("threads").set("thread", { body: [{ href: "/uploads/" + comment }] });
    await sql("INSERT INTO docs (page_id,state) VALUES ($1,$2) ON CONFLICT(page_id) DO UPDATE SET state=EXCLUDED.state",
      [copy.id, Buffer.from(Y.encodeStateAsUpdate(doc))]);
    const db = (await call(a, "POST", "/api/pages", { title: "Board", kind: "database" })).json;
    await sql("UPDATE databases SET views=$1 WHERE page_id=$2", [JSON.stringify([{icon: "/uploads%2F" + view}]), db.id]);
    const now = Date.now();
    // A recoverable column may contain the only remaining link to a file.
    const archived = await upload(null, "old-column.png");
    const row = (await call(a, "POST", "/api/pages", { title: "Row", parentId: db.id })).json;
    await sql(`INSERT INTO property_archives(id,database_id,definition,position,created_at,deleted)
      VALUES ('fixture',$1,'{"id":"old","type":"text","name":"Old"}',1,$2,true)`, [db.id, now]);
    await sql("INSERT INTO property_archive_values(archive_id,row_id,value) VALUES ('fixture',$1,$2)",
      [row.id, JSON.stringify("/uploads/" + archived)]);
    // An unrelated workspace cannot claim this abandoned upload or keep it alive.
    await sql("UPDATE pages SET cover = $1 WHERE id = $2", [`/uploads/${loose}`, other]);
    // A file that was in use once and has no page gets the full retention period.
    await sql("UPDATE uploads SET ever_attached = true, created_at = $2 WHERE name = $1", [detached, now - 30 * 24 * hour]);
    await sql("UPDATE workspaces SET icon = $1 WHERE id = (SELECT workspace_id FROM pages WHERE id = $2)", [`/uploads/${icon}`, owner.id]);
    await sql("INSERT INTO snapshots (id, page_id, state, created_at) VALUES ('recoverable', $1, $2, $3)", [owner.id, docWith(history), now]);
    const read = async (key: string, session = cookie) => (await fetch(`${a.url}/uploads/${key}`, { headers: { cookie: session } })).status;
    const gone = async (key: string) => {
      expect(await recorded(key)).toBeUndefined();
      expect(onDisk(key)).toBe(false);
      expect(await read(key)).toBe(404);
    };

    sweep(now + 50 * 60_000);
    expect(await read(loose)).toBe(200);
    expect(await read(loose, second)).toBe(404);
    expect(await read(detached)).toBe(200);
    const disposable = (await call(a, "POST", "/api/workspaces", { name: "Disposable" })).json;
    const form = new FormData();
    form.append("file", new Blob(["backup test"]), "example.txt");
    const response = await fetch(a.url + "/api/uploads", {
      method: "POST", headers: { cookie, "X-Workspace": disposable.id }, body: form,
    });
    expect(response.status).toBe(200);
    const key = (await response.json()).url.slice("/uploads/".length);
    const backup = new pg.Client({ connectionString: DB_URL });
    await backup.connect();
    try {
      await backup.query("SELECT pg_advisory_lock_shared(hashtextextended('upload-capture', 0))");
      const deletion = await fetch(a.url + "/api/workspaces/" + disposable.id, {
        method: "DELETE", headers: { cookie, "X-Workspace": disposable.id, "content-type": "application/json" },
        body: JSON.stringify({ confirm: "Disposable" }),
      });
      expect(deletion.status).toBe(200);
      sweep(now + 2 * hour);
      expect(await recorded(key)).toBeUndefined();
      expect(onDisk(key)).toBe(true);
      expect(await read(loose)).toBe(200);
    } finally { await backup.end(); }
    sweep(now + 2 * hour, 204, true);
    expect(await read(loose)).toBe(200);
    await sql("INSERT INTO snapshots (id,page_id,state,created_at) VALUES ('bad', $1, $2, $3)", [owner.id, Buffer.from([255]), now]);
    sweep(now + 2 * hour);
    expect(await read(loose)).toBe(200);
    expect(onDisk(key)).toBe(false);
    await sql("DELETE FROM snapshots WHERE id='bad'");
    await sql(`INSERT INTO retired_uploads(name,object_key,slot) VALUES
      ('aaaaaaaaaaaaaaaa.png','uploads/original/aaaaaaaaaaaaaaaa.png','original'),
      ('bbbbbbbbbbbbbbbb.png','uploads/original/bbbbbbbbbbbbbbbb.png','other')`);
    sweep(now + 2 * hour, 503);
    expect(await sql("SELECT name FROM retired_uploads")).toHaveLength(2);
    sweep(now + 2 * hour);
    expect(await sql("SELECT name FROM retired_uploads")).toEqual([{name: "bbbbbbbbbbbbbbbb.png"}]);
    await gone(loose);
    expect(await read(detached)).toBe(200);

    // A reference added during grace cancels deletion but cannot transfer ownership.
    await sql(`INSERT INTO workspace_members (workspace_id, user_id, role, created_at)
      SELECT a.workspace_id, b.created_by, 'member', $3 FROM pages a, pages b WHERE a.id=$1 AND b.id=$2`, [owner.id, other, now]);
    await sql("UPDATE pages SET cover = $1 WHERE id = $2", [`/uploads/${removed}`, copy.id]);
    sweep(now + 23 * hour);
    expect((await recorded(removed))?.page_id).toBe(owner.id);
    expect(await read(icon, second)).toBe(200);
    expect(await read(removed, second)).toBe(404);
    await sql("UPDATE pages SET cover = NULL WHERE id = $1", [copy.id]);
    await sql("UPDATE workspaces SET icon = NULL WHERE icon = $1", [`/uploads/${icon}`]);
    sweep(now + 26 * hour);
    await gone(detached);
    expect(await read(icon)).toBe(200);
    expect(await read(removed)).toBe(200);
    expect(await read(history)).toBe(200);

    sweep(now + 49 * hour);
    expect(await read(removed)).toBe(200);
    expect(await read(icon)).toBe(200);
    sweep(now + 51 * hour);
    await gone(removed);
    await gone(icon);
    expect(await read(history)).toBe(200);
    expect(onDisk(history)).toBe(true);
    await sql("DELETE FROM snapshots WHERE id = 'recoverable'");
    sweep(now + 52 * hour);
    expect(await read(history)).toBe(200);
    sweep(now + 77 * hour);
    await gone(history);
    expect(await read(comment)).toBe(200);
    expect(await read(view)).toBe(200);
    expect(await read(archived)).toBe(200);
  });
});
