// Kept beside OnDevice so changing the destination or restoring data never
// moves or overwrites the user's backup preferences.
import { readFileSync, writeFileSync, renameSync } from "node:fs";
import { isAbsolute, join } from "node:path";

export const limits = [1, 5, 20, 100];
export function readBackupFile(directory, name) {
  try { return JSON.parse(readFileSync(join(directory, name + ".json"), "utf8")); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
}

export function saveBackupFile(directory, name, value) {
  const file = join(directory, name + ".json");
  writeFileSync(file + ".tmp", JSON.stringify(value), { mode: 0o600, flush: true });
  renameSync(file + ".tmp", file);
}

export function backupSettings(directory) {
  const settings = readBackupFile(directory, "local-backups") ?? { parent: directory, limit: 5 };
  if (!isAbsolute(settings.parent) || !limits.includes(settings.limit)) throw new Error("Invalid backup preferences.");
  return settings;
}
