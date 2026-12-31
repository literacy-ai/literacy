// No database, Docker, or user files. Exercise orchestration against temporary
// command doubles. The companion Compose test uses real PostgreSQL and Restic.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import native from "node:fs";
import os from "node:os";
import path from "node:path";
import pg from "pg";
import * as Y from "yjs";
import { defaultBackupSettings } from "../../shared/backups.ts";

const dir = await fs.mkdtemp(path.join(os.tmpdir(), "backup-fixture-"));
for (const name of Object.keys(process.env)) if (/^LITERACY_(UPLOAD|BACKUP)_S3_/.test(name)) delete process.env[name];
Object.assign(process.env, {
  DATA_DIR: dir,
  DEMO_MODE: "false",
  LITERACY_BACKUP_PASSWORD: "only a test recovery key",
  LITERACY_BACKUP_DIR: path.join(dir, "repo"),
  DATABASE_URL: "postgres://fixture:secret@localhost/fixture",
  PATH: dir + ":" + process.env.PATH,
});
const service = await import("../../server/backups/service.ts");
const engine = await import("../../server/backups/engine.ts");
const location = await import("../../server/backups/location.ts");
test.after(async () => fs.rm(dir, { recursive: true, force: true }));

test("strict retention, frequency and scheduling boundaries", () => {
  const state = service.status();
  assert.equal(state.settings.enabled, true);
  assert.deepEqual(service.due(state, 1), { backup: true, test: true });
  for (const change of [{ hourly: -1 }, { daily: 0 }, { testDays: 0 }, { intervalHours: 0.5 }, { path: "/tmp" }]) {
    assert.equal(service.settingsSchema.safeParse({ ...defaultBackupSettings, ...change }).success, false);
  }
  state.lastBackup = 1;
  state.lastTest = { time: 1, snapshot: "a".repeat(64), pages: 1, files: 1 };
  assert.equal(service.due(state, 3600000).backup, false);
  assert.equal(service.due(state, 3600001).backup, true);
  assert.equal(service.due(state, 7 * 86400000 + 1).test, true);
  assert.deepEqual(engine.retention(state.settings).slice(-9), [
    "--keep-hourly",
    "24",
    "--keep-daily",
    "30",
    "--keep-weekly",
    "12",
    "--keep-monthly",
    "12",
    "--prune",
  ]);
});

test("reserve accounts for simultaneous files on one device", async (t) => {
  const { requireSpace, GiB, diskStatus } = await import("../../server/backups/space.ts");
  t.mock.method(native, "statfsSync", () => ({ bavail: 8, bsize: GiB }));
  requireSpace(5, [[dir, 2 * GiB]]);
  assert.throws(
    () =>
      requireSpace(5, [
        [dir, 2 * GiB],
        [path.join(dir, "repo"), 2 * GiB],
      ]),
    /Insufficient disk space/,
  );
  assert.equal(diskStatus(8).low, true);
  assert.equal(diskStatus(5).low, false);
  const { reserveGiB, ...previous } = defaultBackupSettings;
  assert.deepEqual(service.settingsSchema.parse({ ...previous, enabled: false }), { ...defaultBackupSettings, enabled: false });
  assert.equal(service.settingsSchema.safeParse({ ...previous, reserveGiB: 0 }).success, false);
});

test("reject unsafe names, snapshot flags and recovery targets", () => {
  for (const name of ["", ".", "..", "../foo", "a/b", "x\\y"]) assert.throws(() => engine.safeName(name));
  for (const id of ["latest", "--help", "abcd", "../repo"]) assert.equal(engine.snapshotId.safeParse(id).success, false);
  for (const slot of ["postgres", "literacy_restore_abc", "original/.."]) assert.throws(() => location.validSlot(slot));
});

test("scheduled run, validation, isolated cleanup and a reversible restore", async (t) => {
  t.mock.method(native, "statfsSync", () => ({ bavail: 32, bsize: 1024 ** 3 }));
  const sql: string[] = [];
  let corrupt = false;
  t.mock.method(pg.Client.prototype, "connect", async () => {});
  t.mock.method(pg.Client.prototype, "end", async () => {});
  t.mock.method(pg.Client.prototype, "query", async function (query: string, params?: unknown[]) {
    sql.push(query);
    let rows: unknown[] = [];
    if (query.includes("pg_try_advisory_lock")) rows = [{ acquired: true }];
    if (query.includes("pg_export_snapshot")) rows = [{ id: "00000001-00000001-1" }];
    if (query.includes("pg_database_size")) rows = [{ bytes: "2048" }];
    if (query.includes("schema_migrations")) rows = [{ version: "0001_init" }];
    if (query.includes("count(*)")) rows = [{ n: "1" }];
    if (query.includes("SELECT name, object_key, byte_size FROM uploads")) rows = [{ name: "note.png", object_key: null, byte_size: null }];
    if (query.includes("SELECT page_id, state") && !params?.[0])
      rows = [{ page_id: "p", state: corrupt ? Buffer.from([1]) : Y.encodeStateAsUpdate(new Y.Doc()) }];
    return { rows };
  });
  const tool = async (name: string, code: string) =>
    fs.writeFile(path.join(dir, name), "#!/bin/sh\nset -eu\n" + code, { mode: 0o700 });
  await tool("pg_dump", 'test "$7" = 00000001-00000001-1 && test "$2" = --dbname && test "$3" = fixture || exit 1\necho data > "$9"');
  await tool("pg_restore", 'case "$3" in literacy_restore_*) test -f "$7";; *) exit 1;; esac');
  await tool(
    "restic",
    `
    cd_here="$PWD"
    repo="$RESTIC_REPOSITORY"
    test "$RESTIC_PASSWORD" = 'only a test recovery key'
    case "$1" in
      init) touch "$repo/config" ;;
      snapshots) if test -d "$repo/workspace"; then echo '[{"id":"${"a".repeat(64)}","time":"2026-01-01T00:00:00Z"}]'; else echo '[]'; fi ;;
      backup) cp -R "$cd_here/workspace" "$repo/" ;;
      stats) echo '{"total_size":300}' ;;
      check) test "$2" = --read-data ;;
      restore) cp -R "$repo/workspace" "$4/" ;;
      forget) touch "$repo/pruned" ;;
      *) exit 1 ;;
    esac
  `,
  );
  const live = path.join(dir, "uploads");
  await fs.mkdir(live);
  await fs.writeFile(path.join(live, "note.png"), "original");
  assert.equal(service.status().settings.enabled, true);
  process.env.LITERACY_BACKUP_KEEP_DAILY = "14";
  await service.maintenance();
  assert.equal(service.status().settings.daily, 14);
  delete process.env.LITERACY_BACKUP_KEEP_DAILY;
  assert.equal(service.status().settings.daily, defaultBackupSettings.daily);
  await fs.access(path.join(dir, "repo/pruned"));
  assert.equal(service.status().lastTest?.files, 1);
  assert.ok(service.status().repositoryBytes! > 0);
  assert.equal(location.selectedSlot(), "original");
  const id = service.status().snapshots[0].id;
  const snapshot = path.join(dir, "repo/workspace/uploads/note.png");
  await assert.rejects(engine.backup(true, 5), /Existing backups found/);
  const space = t.mock.method(native, "statfsSync", () => ({ bavail: 1, bsize: 1024 }));
  await assert.rejects(service.takeBackup(), /Insufficient disk space/);
  assert.equal(service.status().snapshots[0].id, id);
  assert.equal(await fs.readFile(snapshot, "utf8"), "original");
  space.mock.restore();
  await service.takeBackup();
  await fs.writeFile(snapshot, "damaged");
  await assert.rejects(service.restore(id), /Attachment verification failed/);
  assert.ok(service.status().errors.Restore);
  await fs.writeFile(snapshot, "original");
  // Even after a full week, a failed restore test must not retire older snapshots.
  const pruneMarker = path.join(dir, "repo/pruned");
  await fs.unlink(pruneMarker);
  const nextWeek = Date.now() + 8 * 86400000;
  t.mock.method(Date, "now", () => nextWeek);
  corrupt = true;
  await assert.rejects(service.maintenance());
  assert.ok(service.status().errors["Restore test"]);
  await assert.rejects(fs.stat(pruneMarker), { code: "ENOENT" });
  corrupt = false;
  assert.equal(sql.filter((q) => q.startsWith("DROP DATABASE")).length, 3);
  assert.equal(location.selectedSlot(), "original");
  // New snapshots verify membership counts. Old single-workspace snapshots
  // predate this field and must still be usable.
  const manifest = path.join(dir, "repo/workspace/manifest.json");
  const saved = JSON.parse(await fs.readFile(manifest, "utf8"));
  assert.equal(saved.counts.workspace_members, "1");
  saved.counts.workspace_members = "2";
  await fs.writeFile(manifest, JSON.stringify(saved));
  await assert.rejects(engine.recover(id, true, 5), /record counts/);
  assert.equal(location.selectedSlot(), "original");
  delete saved.counts.workspace_members;
  await fs.writeFile(manifest, JSON.stringify(saved));
  await fs.writeFile(path.join(live, "note.png"), "newer");
  await service.verify(id);
  const result = await service.restore(id);
  assert.equal(location.selectedSlot(), result.slot);
  assert.equal(service.status().pending, true);
  assert.deepEqual(service.status().errors, {});
  assert.equal(await fs.readFile(path.join(location.uploadsFor(result.slot), "note.png"), "utf8"), "original");
  assert.equal(await fs.readFile(path.join(live, "note.png"), "utf8"), "newer");
  assert.equal(sql.filter((q) => q.startsWith("TRUNCATE sessions")).length, 1);
  assert.ok(sql.filter((q) => q.startsWith("DROP DATABASE")).every((q) => /^DROP DATABASE "literacy_restore_[0-9a-f]{24}"$/.test(q)));
  await assert.rejects(service.takeBackup(), /Restart/);
});
