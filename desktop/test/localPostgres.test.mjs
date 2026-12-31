import assert from "node:assert/strict";
import { execFileSync, fork } from "node:child_process";
import { once } from "node:events";
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { recoverPostgres, startPostgres } from "../app/localPostgres.mjs";
import { localRuntime, workerEnvironment } from "../app/localRuntime.mjs";
import { stagePostgres } from "../scripts/stagePostgres.mjs";

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "Literacy PostgreSQL "));
  t.after(() => rm(root, { force: true, recursive: true, maxRetries: 3 }));
  return { directory: join(root, "test database"), runtime: join(root, "test runtime") };
}

test("the local worker only inherits system settings", () => {
  const env = workerEnvironment("database test");
  assert.equal(env.DATA_DIR, "database test");
  assert.equal(env.ELECTRON_RUN_AS_NODE, "1");
  for (const name of ["DATABASE_URL", "PGPASSWORD", "NODE_OPTIONS", "PUBLIC_URL", "AWS_ACCESS_KEY_ID"]) {
    assert.equal(name in env, false);
  }
  if (process.platform === "win32") {
    assert.equal(env.PATH, join(process.env.SystemRoot, "System32"));
    assert.equal(env.ComSpec, join(env.PATH, "cmd.exe"));
  }
});

test("backup messages cannot open a workspace or replace its session key", { timeout: 10_000 }, async t => {
  const { directory, runtime } = await fixture(t);
  const local = join(runtime, "local");
  await mkdir(local, { recursive: true });
  const worker = join(local, "localWorker.mjs");
  const previous = process.resourcesPath;
  process.resourcesPath = runtime;
  t.after(() => { if (previous) process.resourcesPath = previous; else delete process.resourcesPath; });
  const statuses = [], done = Promise.withResolvers();
  const app = localRuntime(directory, assert.fail, status => {
    statuses.push(status);
    if (status === "done") done.resolve();
  });
  t.after(() => app.stop());
  for (const [code, error] of [[22, /upgrade backup failed/], [23, /newer version/]]) {
    await writeFile(worker, `process.send({ backupStatus: ${code} }, () => process.exit(${code}));`);
    await assert.rejects(app.start(), error);
  }
  assert.deepEqual(statuses, [22, 23]);
  const origin = "http://127.0.0.1:34567";
  await writeFile(worker, `
    process.once("disconnect", () => process.exit(0));
    process.send({ origin: "${origin}", key: "test" });
    process.send({ backupStatus: "done" });
  `);
  assert.equal(await app.start(), origin);
  await done.promise;
  app.authorize({ url: origin, requestHeaders: {} }, ({ requestHeaders }) => {
    assert.equal(requestHeaders["X-Literacy-Desktop"], "test");
  });
  // Closing the last window starts shutdown. A simultaneous update or quit
  // must wait for the very same worker to finish.
  const closing = app.stop();
  assert.equal(app.active, true);
  assert.equal(app.stop(), closing);
  assert.equal(await closing, true);
  assert.equal(app.active, false);
});

test("an incompatible or incomplete database is never replaced", async t => {
  const options = await fixture(t);
  const data = join(options.directory, "data");
  await mkdir(data, { recursive: true, mode: 0o700 });
  const version = join(data, "PG_VERSION");
  await writeFile(version, "16\n");
  await assert.rejects(startPostgres(options), { code: "POSTGRES_MAJOR" });
  assert.equal(await readFile(version, "utf8"), "16\n");
  await writeFile(version, "17\n");
  await assert.rejects(startPostgres(options), { code: "ENOENT" });
  assert.deepEqual(await readdir(data), ["PG_VERSION"]);
});

test("the local worker refuses partial restores before creating any missing files", async t => {
  const { directory } = await fixture(t);
  const data = join(directory, "database", "data");
  const uploads = join(directory, "uploads");
  const port = join(directory, "port");
  const marker = join(directory, "initialized");
  const refuses = async (expected = 20) => {
    const before = await readdir(directory, { recursive: true });
    const worker = fork(new URL("../app/localWorker.mjs", import.meta.url), [], {
      env: workerEnvironment(directory), execArgv: [], stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    const [code] = await once(worker, "exit");
    assert.equal(code, expected);
    assert.deepEqual(await readdir(directory, { recursive: true }), before);
  };
  await mkdir(directory, { mode: 0o700 });
  await mkdir(uploads);
  await writeFile(port, "35123");
  await refuses(); // no marker, only uploads and port
  await writeFile(marker, "");
  await refuses(); // missing database
  await mkdir(data, { recursive: true, mode: 0o700 });
  await writeFile(join(data, "PG_VERSION"), "16\n");
  await refuses(); // missing credential
  await writeFile(join(data, "literacy.key"), "a".repeat(64), { mode: 0o600 });
  await refuses(21); // complete folder, incompatible database
  await rm(uploads, { recursive: true });
  await refuses(); // missing uploads
  await mkdir(uploads);
  await rm(port);
  await refuses(); // missing origin
});

test("a symlink or shared storage cannot redirect local database creation", {
  skip: process.platform === "win32",
}, async t => {
  const options = await fixture(t);
  await mkdir(options.directory, { mode: 0o700 });
  await chmod(options.directory, 0o755);
  await assert.rejects(startPostgres(options), /private folder/);
  await chmod(options.directory, 0o700);
  await mkdir(options.runtime, { mode: 0o700 });
  await symlink(options.runtime, join(options.directory, "data"));
  await assert.rejects(startPostgres(options), /private folder/);
  assert.deepEqual(await readdir(options.runtime), []);
});

test("a stale postmaster PID cannot target an unrelated process", async t => {
  const options = await fixture(t);
  const bin = join(options.runtime, "bin");
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, process.platform === "win32" ? "postgres.exe" : "postgres"), "");
  const data = join(options.directory, "data");
  await mkdir(data, { recursive: true, mode: 0o700 });
  const lock = join(data, "postmaster.pid");
  const contents = [process.pid, data, Math.floor(Date.now() / 1000), 56781, "", "127.0.0.1"].join("\n");
  await writeFile(lock, contents);
  const kill = t.mock.method(process, "kill", (_pid, signal) => {
    assert.equal(signal, 0, "only a liveness check is safe");
    return true;
  });
  await recoverPostgres(options);
  assert.ok(kill.mock.callCount());
  assert.equal(await readFile(lock, "utf8"), contents);
});

// Opt in to downloading and staging the native runtime. Run as a regular user.
const native = {
  skip: process.env.LITERACY_TEST_POSTGRES !== "1" && "set LITERACY_TEST_POSTGRES=1 for a native test",
};

test("startup recovers a killed worker both with and without its desktop supervisor", native, async t => {
  const { directory, runtime: resources } = await fixture(t);
  const profile = join(directory, "שלום");
  const local = join(resources, "local");
  const options = { directory: join(profile, "database"), runtime: join(local, "postgres") };
  const lock = join(options.directory, "data", "postmaster.pid");
  await stagePostgres(options.runtime);
  await copyFile(new URL("../app/localPostgres.mjs", import.meta.url), join(local, "localPostgres.mjs"));
  const worker = join(local, "localWorker.mjs");
  await writeFile(worker, `
    import { join } from "node:path";
    import { startPostgres } from "./localPostgres.mjs";
    const crash = () => process.kill(process.pid, "SIGKILL");
    await startPostgres({
      runtime: join(import.meta.dirname, "postgres"), directory: join(process.env.DATA_DIR, "database"),
      onSpawn(postgres) {
        if (process.argv[2] === "orphan") return process.send({ postgres });
        process.send({ backupStatus: "starting" });
        process.send({ postgres }, crash);
      },
    });
    if (process.argv[2] === "orphan") crash();
  `);
  const previous = process.resourcesPath;
  process.resourcesPath = resources;
  t.after(() => { if (previous) process.resourcesPath = previous; else delete process.resourcesPath; });
  const statuses = [];
  const runtime = localRuntime(profile, assert.fail, status => statuses.push(status));
  await assert.rejects(runtime.start(), /Couldn’t open/);
  assert.deepEqual(statuses, ["starting"]);
  assert.equal(runtime.active, false);
  await assert.rejects(readFile(lock), { code: "ENOENT" });

  // Simulate loss of the entire app. The new process has no IPC history.
  const child = fork(worker, ["orphan"], { env: workerEnvironment(profile), execArgv: [] });
  const [[{ postgres }]] = await Promise.all([once(child, "message"), once(child, "exit")]);
  const owner = async () => Number((await readFile(lock, "utf8")).split("\n")[0]);
  assert.equal(await owner(), postgres.pid);
  const recorded = (await readFile(lock, "utf8")).split(/\r?\n/)[1];
  assert.equal(await realpath(recorded), await realpath(dirname(lock)));
  await recoverPostgres(options, { ...postgres, launch: "wrong-launch" });
  await recoverPostgres({ ...options, runtime: join(local, "another runtime") });
  assert.equal(await owner(), postgres.pid);
  const reopened = await startPostgres(options);
  try { assert.equal(await owner(), reopened.pid); }
  finally { await reopened.stop(); }
});

test("bundled PostgreSQL authenticates, searches, survives restart and recovers after a crash", native, async t => {
  const { Client } = await import("pg");
  const options = await fixture(t);
  await stagePostgres(options.runtime);
  const tools = join(dirname(options.runtime), "pgtools");
  const suffix = process.platform === "win32" ? ".exe" : "";
  const programs = (await readdir(join(tools, "bin"))).filter(name => !name.endsWith(".dll")).sort();
  assert.deepEqual(programs, ["pg_basebackup" + suffix, "pg_verifybackup" + suffix]);
  assert.match(execFileSync(join(tools, "bin", programs[1]), ["--help"], { encoding: "utf8", windowsHide: true }), /--no-parse-wal/);
  for (const root of [tools, options.runtime]) {
    assert.match(await readFile(join(root, "POSTGRESQL.txt"), "utf8"), /PostgreSQL Global Development Group/);
  }
  const first = await startPostgres(options);
  const client = new Client({ connectionString: first.url });
  try {
    const wrong = new URL(first.url);
    assert.equal(wrong.hostname, "127.0.0.1");
    assert.ok(wrong.password.length >= 32);
    wrong.password = "incorrect";
    await assert.rejects(new Client({ connectionString: wrong.href }).connect(), { code: "28P01" });
    await client.connect();
    const { rows: [settings] } = await client.query(`
      SELECT current_setting('listen_addresses') AS hosts, current_setting('unix_socket_directories') AS sockets,
             current_setting('shared_buffers') AS buffers, current_setting('max_connections') AS connections,
             current_setting('fsync') AS fsync, current_setting('synchronous_commit') AS sync,
             bool_and(auth_method = 'scram-sha-256') AS scram FROM pg_hba_file_rules`);
    assert.deepEqual(settings, {
      hosts: "127.0.0.1", sockets: "", buffers: "32MB", connections: "16", fsync: "on", sync: "on", scram: true,
    });
    await client.query("CREATE EXTENSION pg_trgm; CREATE EXTENSION unaccent");
    await client.query("CREATE TABLE notes AS SELECT 'שלום café' AS content");
    // Starting another worker cannot attach to or stop this one.
    await assert.rejects(startPostgres(options), /could not start \(exit code \d+\)/);
    await client.query("SELECT 1");
  } finally {
    await client.end();
    await first.stop();
  }
  assert.equal((await first.exited).code, 0);
  if (process.platform !== "win32") {
    const next = await startPostgres(options);
    try {
      const writer = new Client({ connectionString: next.url });
      try {
        await writer.connect();
        await writer.query("INSERT INTO notes VALUES ('שלום')");
      } finally {
        await writer.end();
      }
      const lock = await readFile(join(options.directory, "data", "postmaster.pid"), "utf8");
      // PostgreSQL's immediate shutdown skips the checkpoint and requires WAL replay.
      process.kill(Number(lock.split("\n")[0]), "SIGQUIT");
      await next.exited;
    } finally {
      await next.stop();
    }
  }
  const last = await startPostgres(options);
  const reopened = new Client({ connectionString: last.url });
  try {
    await reopened.connect();
    const { rows } = await reopened.query(`
      SELECT unaccent(content) AS text, similarity(content, content) AS score
      FROM notes WHERE to_tsvector('simple', content) @@ to_tsquery('simple', 'שלום')
      ORDER BY length(content) DESC`);
    const expected = [{ text: "שלום cafe", score: 1 }];
    if (process.platform !== "win32") expected.push({ text: "שלום", score: 1 });
    assert.deepEqual(rows, expected);
  } finally {
    await reopened.end();
    assert.deepEqual(await Promise.all([last.stop(), last.stop()]), [0, 0]);
  }
});
