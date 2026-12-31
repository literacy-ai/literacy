import type { Request, RequestHandler, Response } from "express";
import fs from "node:fs/promises";
import path from "node:path";
import { reserveGiB } from "./backups/service.ts";
import { BackupError, requireSpace } from "./backups/space.ts";

export const uploadSpaceMessage = "Insufficient disk space for this upload. Free up server storage and try again.";
export function lowSpace(error: unknown) {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return error instanceof BackupError || code === "ENOSPC" || code === "EDQUOT";
}

// Account for simultaneous writers in this server process. Once a write ends
// statfs includes its actual size, so release the estimate even on errors.
const pending = new Map<number, number>();
export async function withUploadSpace<T>(folder: string, bytes: number, write: () => Promise<T>) {
  const device = (await fs.stat(folder)).dev;
  const needed = (pending.get(device) ?? 0) + bytes;
  requireSpace(reserveGiB(), [[folder, needed]]);
  pending.set(device, needed);
  try {
    return await write();
  } finally {
    const rest = pending.get(device)! - bytes;
    if (rest) pending.set(device, rest);
    else pending.delete(device);
  }
}

// Content-Length includes multipart overhead. Without it reserve the file limit.
export function receiveUpload(req: Request, res: Response, upload: RequestHandler, folder: string, limit: number) {
  const bytes = Math.min(Number(req.headers["content-length"]) || limit, limit);
  return withUploadSpace(folder, bytes, () => new Promise<void>((resolve, reject) =>
    upload(req, res, err => err ? reject(err) : resolve())));
}

export async function stageUpload(dest: string, bytes: number, write: () => Promise<void>) {
  await withUploadSpace(path.dirname(dest), bytes, async () => {
    try {
      await write();
    } catch (e: any) {
      if (e?.code !== "EEXIST") await fs.rm(dest, { force: true }).catch(() => {});
      throw e;
    }
  });
}
