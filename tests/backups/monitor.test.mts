import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { defaultBackupSettings } from "../../shared/backups.ts";

const directory = await mkdtemp(path.join(os.tmpdir(), "literacy-probe-"));
test.after(() => rm(directory, { recursive: true, force: true }));
process.env.DATA_DIR = directory;
delete process.env.LITERACY_BACKUP_PASSWORD;
for (const key of Object.keys(process.env)) if (/^LITERACY_(UPLOAD|BACKUP)_S3_/.test(key)) delete process.env[key];
const { monitor, backupWarnings } = await import("../../server/monitor.ts");

test("readiness fails closed, expires and recovers without exposing probe errors", async (t) => {
  const logs: string[] = [];
  const record = (...args: string[]) => logs.push(args.join(" "));
  t.mock.method(console, "error", record);
  t.mock.method(console, "info", record);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  let failed = false;
  let storage = true;
  const health = monitor({
    directory,
    database: async () => { if (failed) throw new Error("secret"); },
    uploads: async () => { if (!storage) throw new Error("secret"); },
    failedSaves: () => Number(failed),
  });
  assert.equal(health.ready(), false);
  await health.tick();
  assert.equal(health.ready(), true);
  now += 60_000;
  assert.equal(health.ready(), false);
  failed = true;
  await health.tick();
  await health.tick();
  assert.equal(health.ready(), false);
  failed = false;
  storage = false;
  await health.tick();
  assert.equal(health.ready(), false);
  storage = true;
  await health.tick();
  assert.equal(health.ready(), true);
  await rm(directory, { recursive: true });
  await health.tick();
  assert.equal(health.ready(), false);
  assert.equal(logs.filter(line => line === "[monitor] alert database_unavailable").length, 1);
  assert.ok(logs.includes("[monitor] alert uploads_unavailable"));
  assert.ok(logs.includes("[monitor] alert failed_saves"));
  assert.ok(logs.includes("[monitor] cleared failed_saves"));
  assert.ok(!logs.join(" ").includes("secret"));
});

test("backup alerts respect the schedule, grace periods and disabled backups", () => {
  const hour = 3600_000;
  const state = {
    settings: { ...defaultBackupSettings }, snapshots: [], busy: null, pending: false, active: "original",
    destination: "fixture", disk: { free: 0, low: true, remote: false }, errors: { Backup: "error" },
  };
  assert.equal(backupWarnings(state, hour, 0).backup_overdue, false);
  const later = backupWarnings(state, 8 * 24 * hour, 0);
  assert.ok(later.backup_overdue && later.restore_test_overdue && later.backup_disk_low && later.backup_failed);
  assert.equal(backupWarnings({ ...state, lastBackup: hour }, 2 * hour, 0).backup_overdue, false);
  state.settings.enabled = false;
  const paused = backupWarnings(state, 8 * 24 * hour, 0);
  assert.ok(paused.backup_disabled && !paused.backup_overdue && !paused.restore_test_overdue);
});
