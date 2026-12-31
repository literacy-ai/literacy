import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { dataRoot } from "./location.ts";
import { remoteBackups } from "../storage.ts";

export class BackupError extends Error {}
export const GiB = 1024 ** 3;
export const localFolder = path.resolve(process.env.LITERACY_BACKUP_DIR || path.join(dataRoot, "backups"));
export const repository = remoteBackups ? `s3:${remoteBackups.origin}/${remoteBackups.bucket}/literacy-v1` : localFolder;

// A new repository may not exist yet. Find the volume that will hold it.
function volume(folder: string) {
  while (!fs.existsSync(folder) && folder !== path.dirname(folder)) folder = path.dirname(folder);
  const disk = fs.statfsSync(folder);
  return { device: fs.statSync(folder).dev, free: disk.bavail * disk.bsize };
}

export function diskStatus(reserveGiB: number) {
  const temp = volume(os.tmpdir()).free;
  const free = remoteBackups ? temp : Math.min(temp, volume(localFolder).free);
  return { free, low: free < (reserveGiB + 1) * GiB, remote: !!remoteBackups };
}

export function requireSpace(reserveGiB: number, writes: Array<[string, number]>) {
  // Staging, restoring and the repository often share a disk. Sum simultaneous
  // writes before applying the reserve once per underlying device.
  const volumes = new Map<number, { free: number; needed: number }>();
  for (const [folder, bytes] of writes) {
    const { device, free } = volume(folder);
    const row = volumes.get(device) ?? { free, needed: 0 };
    row.needed += bytes;
    volumes.set(device, row);
  }
  for (const { free, needed } of volumes.values()) {
    if (!Number.isFinite(needed) || free < reserveGiB * GiB + needed)
      throw new BackupError(`Insufficient disk space. Free enough for this operation and the ${reserveGiB} GiB reserve, then retry.`);
  }
}

export async function folderBytes(folder: string): Promise<number> {
  let size = 0;
  for await (const file of await fs.promises.opendir(folder)) {
    const name = path.join(folder, file.name);
    if (file.isDirectory()) size += await folderBytes(name);
    if (file.isFile()) size += (await fs.promises.stat(name)).size;
  }
  return size;
}
