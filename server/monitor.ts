import { constants, access, statfs } from "node:fs/promises";
import type { BackupStatus } from "../shared/backups.ts";
import { configured } from "./backups/location.ts";
import { status } from "./backups/service.ts";
import { GiB } from "./backups/space.ts";

const interval = 30_000;
const hour = 3600_000;

export function backupWarnings(state: BackupStatus, now: number, started: number) {
  const { settings, lastBackup, lastTest, errors } = state;
  return {
    backup_disabled: !settings.enabled,
    backup_failed: Object.keys(errors).length > 0,
    backup_disk_low: state.disk.low,
    backup_overdue: settings.enabled && now - (lastBackup ?? started) > settings.intervalHours * hour + hour / 2,
    restore_test_overdue: settings.enabled && now - (lastTest?.time ?? started) > settings.testDays * 24 * hour + hour,
  };
}

type Checks = {
  database: () => Promise<void>;
  uploads: () => Promise<void>;
  failedSaves: () => number;
  directory: string;
};

export function monitor(checks: Checks) {
  const started = Date.now();
  const warnings = new Set<string>();
  // Only stable labels enter the log. Never include URLs, query text, filenames or user data.
  function report(name: string, active: boolean) {
    if (active === warnings.has(name)) return;
    if (active) {
      warnings.add(name);
      console.error("[monitor] alert", name);
    } else {
      warnings.delete(name);
      console.info("[monitor] cleared", name);
    }
  }

  // One in-flight probe per dependency, regardless of HTTP traffic. Expire
  // old successes even when an OS or network operation hangs indefinitely.
  function probe(name: string, check: () => Promise<void>) {
    let running = false;
    let passed = 0;
    const ready = () => passed > 0 && Date.now() - passed < interval * 2;
    async function run() {
      if (running) {
        report(name, !ready());
        return;
      }
      running = true;
      try {
        await check();
        passed = Date.now();
      } catch {
        passed = 0;
      } finally {
        running = false;
        report(name, !ready());
      }
    }
    return { run, ready };
  }

  const database = probe("database_unavailable", checks.database);
  const uploads = probe("uploads_unavailable", async () => {
    const disk = await statfs(checks.directory);
    report("uploads_disk_low", disk.bavail * disk.bsize < GiB);
    if (disk.bavail <= 0) throw new Error("Upload disk full");
    await access(checks.directory, constants.R_OK | constants.W_OK | constants.X_OK);
    await checks.uploads();
  });

  function tick() {
    report("failed_saves", checks.failedSaves() > 0);
    if (configured) {
      try {
        for (const [key, value] of Object.entries(backupWarnings(status(), Date.now(), started))) report(key, value);
        report("backup_status_unavailable", false);
      } catch {
        report("backup_status_unavailable", true);
      }
    }
    return Promise.all([database.run(), uploads.run()]);
  }

  return {
    ready: () => database.ready() && uploads.ready(),
    tick,
    start() {
      void tick();
      setInterval(tick, interval).unref();
    },
  };
}
