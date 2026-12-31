import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { defaultBackupSettings } from "../../shared/backups.ts";

test("operator overrides preserve saved policies and reject unsafe values before scheduling", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "backup-policy-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  for (const name of Object.keys(process.env)) if (/^LITERACY_(BACKUP_|UPLOAD_S3_)/.test(name)) delete process.env[name];
  Object.assign(process.env, { DATA_DIR: dir, DEMO_MODE: "false", LITERACY_BACKUP_PASSWORD: "temporary test password" });
  const { saveControl, control } = await import("../../server/backups/location.ts");
  const { status, maintenance } = await import("../../server/backups/service.ts");
  const settings = { ...defaultBackupSettings, enabled: false, intervalHours: 6 };
  const saved = JSON.stringify({ settings, snapshots: [], errors: {} });
  saveControl("status.json", saved);
  await maintenance();
  assert.deepEqual(status().settings, settings);
  const overrides = { ENABLED: "true", INTERVAL_HOURS: "12", TEST_DAYS: "30", RESERVE_GIB: "9",
    KEEP_HOURLY: "10", KEEP_DAILY: "11", KEEP_WEEKLY: "12", KEEP_MONTHLY: "13" };
  for (const [key, value] of Object.entries(overrides)) process.env["LITERACY_BACKUP_" + key] = value;
  assert.deepEqual(status().settings, { enabled: true, intervalHours: 12, testDays: 30, reserveGiB: 9,
    hourly: 10, daily: 11, weekly: 12, monthly: 13 });
  process.env.LITERACY_BACKUP_ENABLED = "false";
  await maintenance();
  for (const [key, value] of Object.entries({ ENABLED: "yes", INTERVAL_HOURS: "0", RESERVE_GIB: "-1",
    TEST_DAYS: "3", KEEP_MONTHLY: "0", KEEP_WEEKLY: "366", KEEP_HOURLY: "1e2" })) {
    const name = "LITERACY_BACKUP_" + key;
    process.env[name] = value;
    await assert.rejects(maintenance(), new RegExp(name));
    delete process.env[name];
  }
  assert.equal(await fs.readFile(path.join(control, "status.json"), "utf8"), saved);
});
