// Use the packaged worker and database with disposable, isolated profiles.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import pg from "pg";
import WebSocket from "ws";
import { startPostgres } from "../app/localPostgres.mjs";
import { workerEnvironment } from "../app/localRuntime.mjs";
import { readBackupFile, saveBackupFile } from "../app/backupSettings.mjs";
import { packagedPath, perOS } from "./packagedPath.mjs";

for (const key of Object.keys(process.env)) {
  if (/^(LITERACY_|DEMO_MODE)/.test(key)) delete process.env[key];
}

const local = resolve(dirname(packagedPath()), process.platform === "darwin" ? "../Resources/local" : "resources/local");
const store = profile => join(profile, "OnDevice");
const runtime = join(local, "postgres");

async function fixture(t) {
  const profile = await mkdtemp(join(tmpdir(), "Literacy backups "));
  t.after(() => rm(profile, { force: true, recursive: true, maxRetries: 4 }));
  return profile;
}

async function worker(profile, expected = 0, beforeStop) {
  const child = fork(join(local, "localWorker.mjs"), [], {
    env: workerEnvironment(store(profile)), cwd: local, execArgv: [], silent: true,
  });
  let ready = false, errors = "";
  child.stdout.resume();
  child.stderr.on("data", bytes => { errors += bytes; });
  let failure;
  child.on("message", async message => {
    if (message.origin) {
      ready = true;
      try { await beforeStop?.(message); }
      catch (err) { failure = err; }
      finally { if (child.connected) child.disconnect(); }
    }
  });
  const [code] = await once(child, "exit");
  if (failure) throw failure;
  assert.equal(code, expected, errors);
  assert.doesNotMatch(errors, /Cannot use a pool after calling end|EPIPE/);
  assert.equal(ready, expected === 0);
  return readBackupFile(profile, "backup-status");
}

async function withDatabase(profile, run) {
  const db = await startPostgres({ runtime, directory: join(store(profile), "database") });
  const client = new pg.Client({ connectionString: db.url });
  try {
    await client.connect();
    return await run(client, db.url);
  } finally {
    await client.end();
    await db.stop();
  }
}

// Both scenarios restart PostgreSQL repeatedly. On hosted Windows runners the
// process starts and stops alone can take longer than the whole Unix test.
const backupTimeout = process.platform === "win32" ? 150_000 : 60_000;

test("closing with a live events socket drains the server, backs up and stops PostgreSQL", { timeout: backupTimeout }, async t => {
  const profile = await fixture(t);
  let forced = false;
  const status = await worker(profile, 0, async ({ origin, key }) => {
    const headers = { origin, "x-literacy-desktop": key };
    const login = await fetch(origin + "/auth/local", { method: "POST", headers });
    assert.equal(login.status, 200);
    const cookie = login.headers.get("set-cookie").split(";")[0];
    const events = new WebSocket(origin.replace("http:", "ws:") + "/events", { headers: { ...headers, cookie } });
    const timer = setTimeout(() => { forced = true; events.terminate(); }, 5_000);
    events.once("close", () => clearTimeout(timer));
    await once(events, "open");
  });
  assert.equal(forced, false, "Server waited for the client to close its socket");
  assert.ok(status.time, status.error);
  await assert.rejects(stat(join(store(profile), "database/data/postmaster.pid")), { code: "ENOENT" });
});

perOS("port collision, unavailable backup drive, failed second migration and recovery", { timeout: backupTimeout }, async t => {
  const profile = await fixture(t);
  const original = await worker(profile);
  assert.ok(original.time, original.error);
  // A newer release's migration, added to the packaged app for this test only.
  const migration = join(local, "server/migrations/9000_smoke_test.sql");
  await writeFile(migration, "CREATE TABLE smoke_test (id INTEGER PRIMARY KEY);\n");
  t.after(() => rm(migration, { force: true }));
  await withDatabase(profile, async client => {
    // Leave a conflicting object in place so the migration fails.
    await client.query("CREATE TABLE smoke_test (conflict TEXT)");
  });
  const port = Number(await readFile(join(store(profile), "port")));
  const listener = createServer().listen(port, "127.0.0.1");
  await once(listener, "listening");
  try { await worker(profile, 2); }
  finally { listener.close(); }
  const parent = join(profile, "external drive");
  saveBackupFile(profile, "local-backups", { parent, limit: 1 });
  assert.ok((await worker(profile, 22)).error);
  assert.equal((await readdir(original.folder)).length, 1);
  await mkdir(parent);
  const failed = await worker(profile, 1);
  assert.ok(!failed.error && failed.folder.startsWith(await realpath(parent)));
  const [name] = await readdir(failed.folder);
  const copy = join(failed.folder, name);
  assert.equal(JSON.parse(await readFile(join(copy, "backup.json"))).upgrade, true);
  const applied = async client => (await client.query("SELECT 1 FROM schema_migrations WHERE version = '9000_smoke_test'")).rowCount;
  await withDatabase(profile, async client => {
    assert.equal(await applied(client), 0);
    await client.query("DROP TABLE smoke_test");
  });
  await worker(profile);
  await withDatabase(profile, async client => {
    assert.equal(await applied(client), 1);
    await client.query("INSERT INTO schema_migrations VALUES ('9999_unknown',0)");
  });
  await worker(profile, 23);
  // The verified pre-upgrade cluster actually starts on the bundled PostgreSQL.
  const restore = await fixture(t);
  const [prior] = (await readdir(failed.folder)).filter(dir =>
    readBackupFile(join(failed.folder, dir), "backup").upgrade);
  await cp(join(failed.folder, prior, "OnDevice"), store(restore), { recursive: true });
  await withDatabase(restore, async client => {
    assert.equal(await applied(client), 0);
  });
});

perOS("daily snapshots skip unchanged data and reuse only verified backup copies", { timeout: backupTimeout }, async t => {
  const profile = await fixture(t);
  const first = await worker(profile);
  assert.ok(first.time, first.error);
  const live = join(store(profile), "uploads", "field.bin");
  await writeFile(live, "Test");
  const day = 86400000;
  const backupAt = async (days, change = false, limit = 1) => withDatabase(profile, async (client, url) => {
    if (change) await client.query(`INSERT INTO uploads(name,workspace_id,created_at,byte_size)
      VALUES ('field.bin','default',0,4) ON CONFLICT(name) DO UPDATE SET created_at=uploads.created_at+1`);
    await client.query("SELECT pg_stat_force_next_flush()");
    process.env.DATA_DIR = store(profile);
    process.env.DATABASE_URL = url;
    const { localBackup } = await import(pathToFileURL(join(local, "server/backups/desktop.js")));
    return localBackup(join(local, "pgtools"), profile, limit, false, first.time + day * days);
  });
  assert.equal((await backupAt(0, true)).time, first.time);
  const second = await backupAt(1);
  assert.ok(second.time > first.time);
  assert.equal((await backupAt(2)).time, second.time);
  await backupAt(2, true);
  const names = (await readdir(first.folder)).sort();
  assert.equal(names.length, 3);
  const saved = i => join(first.folder, names[i], "OnDevice/uploads/field.bin");
  assert.notEqual((await stat(live)).ino, (await stat(saved(1))).ino);
  assert.equal((await stat(saved(1))).ino, (await stat(saved(2))).ino);
  await assert.rejects(backupAt(3, true, 0.001), /limit/);
  await rm(live);
  await assert.rejects(backupAt(3, true));
  assert.deepEqual((await readdir(first.folder)).sort(), names);
  assert.equal(await readFile(saved(2), "utf8"), "Test");
  await writeFile(live, "More");
  await backupAt(9, true);
  const [recent, ...rest] = await readdir(first.folder);
  assert.deepEqual(rest, []);
  await rm(join(first.folder, recent, "OnDevice/uploads/field.bin"));
  const repaired = await backupAt(10);
  assert.equal(repaired.time, first.time + day * 10);
  const latest = (await readdir(first.folder)).sort().at(-1);
  assert.equal(await readFile(join(first.folder, latest, "OnDevice/uploads/field.bin"), "utf8"), "More");
});
