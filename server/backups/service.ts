import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { defaultBackupSettings, type BackupSettings, type BackupStatus } from "../../shared/backups.ts";
import { activeSlot, configured, control, saveControl, selectedSlot } from "./location.ts";
import { backup, BackupError, exclusive, integrity, listSnapshots, prune, recover } from "./engine.ts";

import { StorageError } from "../storage.ts";
import { repository, diskStatus, folderBytes } from "./space.ts";
const keep = z.number().int().min(1).max(365);
export const settingsSchema = z
  .object({
    enabled: z.boolean(),
    intervalHours: z.union([z.literal(1), z.literal(6), z.literal(12), z.literal(24)]),
    testDays: z.union([z.literal(1), z.literal(7), z.literal(30)]),
    reserveGiB: z.number().int().min(1).max(1024).default(defaultBackupSettings.reserveGiB),
    hourly: keep,
    daily: keep,
    weekly: keep,
    monthly: keep,
  })
  .strict();

type State = Omit<BackupStatus, "busy" | "pending" | "active" | "destination" | "disk"> & { target?: string };
const hour = 3600_000;
let busy: string | null = null;
let retryAfter = 0;
let writeError = "";

function readSaved(): State {
  try {
    const state = JSON.parse(fs.readFileSync(path.join(control, "status.json"), "utf8"));
    state.settings = settingsSchema.parse(state.settings);
    // Scheduling preferences survive changing the destination. Snapshot IDs
    // and test results only describe the repository where they were observed.
    if ((state.target || repository.startsWith("s3:")) && state.target !== repository)
      return { settings: state.settings, previous: state.previous, snapshots: [], errors: {} };
    return state;
  } catch (e: any) {
    if (e.code !== "ENOENT") throw new BackupError("Cannot read backup settings. Check backup-control/status.json.");
    return { settings: { ...defaultBackupSettings }, snapshots: [], errors: {} };
  }
}

// An override lasts only as long as its environment variable. Keep the
// on-disk policy intact, including explicit manual-only settings on upgrades.
function effective(saved: BackupSettings): BackupSettings {
  const settings = { ...saved };
  const names = {
    enabled: "ENABLED", intervalHours: "INTERVAL_HOURS", testDays: "TEST_DAYS",
    reserveGiB: "RESERVE_GIB", hourly: "KEEP_HOURLY", daily: "KEEP_DAILY",
    weekly: "KEEP_WEEKLY", monthly: "KEEP_MONTHLY",
  } as const;
  for (const key of Object.keys(names) as (keyof BackupSettings)[]) {
    const name = "LITERACY_BACKUP_" + names[key];
    const value = process.env[name]?.trim();
    if (!value) continue;
    const parsed = key === "enabled" ? (value === "true" ? true : value === "false" ? false : null)
      : /^\d+$/.test(value) ? Number(value) : null;
    if (!settingsSchema.shape[key].safeParse(parsed).success)
      throw new BackupError(`Invalid ${name}. Check the backup configuration.`);
    Object.assign(settings, { [key]: parsed });
  }
  return settings;
}

function read(): State {
  const state = readSaved();
  state.settings = effective(state.settings);
  return state;
}

export const reserveGiB = () => read().settings.reserveGiB;

export function status(): BackupStatus {
  const state = read();
  if (writeError) state.errors.storage = writeError;
  return {
    ...state,
    disk: diskStatus(state.settings.reserveGiB),
    busy,
    pending: activeSlot !== selectedSlot(),
    active: activeSlot,
    destination: repository,
  };
}

export function due(state: State, now: number) {
  const settings = state.settings;
  return {
    backup: !state.lastBackup || now - state.lastBackup >= settings.intervalHours * hour,
    test: !state.lastTest || now - state.lastTest.time >= settings.testDays * 24 * hour,
  };
}

export function message(error: unknown) {
  return error instanceof BackupError || error instanceof StorageError
    ? error.message
    : "Could not complete the operation. Check PostgreSQL, available space and upload files.";
}

async function job<T>(label: string, action: (state: State) => Promise<T>) {
  if (busy) throw new BackupError(`${busy} is already in progress.`);
  busy = label;
  let state: State | undefined;
  try {
    return await exclusive(async () => {
      state = readSaved();
      const saved = state.settings;
      state.settings = effective(saved);
      state.target = repository;
      if (selectedSlot() !== activeSlot)
        throw new BackupError("Restart Literacy or select the previous slot first.");
      try {
        const result = await action(state);
        if (["Backup", "Refresh", "Retention"].includes(label) && !repository.startsWith("s3:")) {
          state.repositoryBytes = await folderBytes(repository).catch(() => undefined);
        }
        delete state.errors[label];
        return result;
      } catch (e) {
        state.errors[label] = message(e);
        throw e;
      } finally {
        state.settings = saved;
        saveControl("status.json", JSON.stringify(state));
        writeError = "";
      }
    });
  } catch (e) {
    if (!state || !(label in state.errors)) writeError = message(e);
    console.error("[backup]", label, message(e), (e as NodeJS.ErrnoException)?.code ?? "");
    retryAfter = Date.now() + 15 * 60_000;
    throw e;
  } finally {
    busy = null;
  }
}

export const refresh = () =>
  job("Refresh", async (state) => {
    state.snapshots = await listSnapshots();
  });

export const takeBackup = () =>
  job("Backup", async (state) => {
    state.snapshots = await backup(!state.lastBackup && !state.snapshots.length, state.settings.reserveGiB);
    state.lastBackup = Date.now();
    delete state.errors.Refresh;
  });

export const verify = (id?: string) =>
  job("Restore test", async (state) => {
    state.snapshots = await listSnapshots();
    const snapshot = id ?? state.snapshots[0]?.id;
    if (!snapshot) throw new BackupError("Create a backup before testing recovery.");
    await integrity();
    state.lastCheck = Date.now();
    const { pages, files } = await recover(snapshot, false, state.settings.reserveGiB);
    state.lastTest = { time: Date.now(), snapshot, pages, files };
  });

export const restore = (id: string) =>
  job("Restore", async (state) => {
    state.snapshots = await listSnapshots();
    const result = await recover(id, true, state.settings.reserveGiB);
    state.previous = activeSlot;
    state.lastBackup = undefined;
    state.lastTest = undefined;
    return result;
  });

export async function maintenance() {
  if (busy || Date.now() < retryAfter || selectedSlot() !== activeSlot) return;
  const state = read();
  if (!state.settings.enabled) return;
  const tasks = due(state, Date.now());
  if (tasks.backup || state.errors.Backup) await takeBackup();
  if (tasks.test || state.errors.Retention || state.errors["Restore test"]) {
    await verify();
    // Only retire old snapshots after the newest one has proved restorable.
    await job("Retention", async (current) => {
      if (current.lastTest?.snapshot === current.snapshots[0]?.id) current.snapshots = await prune(current.settings);
    });
  }
}

export function startBackups() {
  if (!configured) return;
  const tick = () =>
    maintenance().catch((e) => {
      retryAfter = Date.now() + 15 * 60_000;
      console.error("[backup] Schedule failed:", message(e));
    });
  setInterval(tick, 60_000).unref();
  void tick();
}
