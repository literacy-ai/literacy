// The bucket is private. Only the application talks to S3, after the same
// workspace/page check used for disk reads. No signed URLs reach the browser.
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { create as contentDisposition } from "content-disposition";
import type { Request, Response } from "express";
import { originalFilename } from "../shared/filename.ts";
import { activeSlot, uploadsFor } from "./backups/location.ts";

export { originalFilename };

type Credentials = { accessKeyId: string; secretAccessKey: string; sessionToken?: string };
const signer: { sign(options: Record<string, unknown>, credentials: Credentials): { headers: Record<string, string> } } =
  createRequire(import.meta.url)("aws4");

export function bucketConfig(kind: "UPLOAD" | "BACKUP", env = process.env) {
  const name = "LITERACY_" + kind + "_S3_";
  const get = (k: string) => env[name + k];
  const bucket = get("BUCKET");
  if (!bucket) {
    if (Object.keys(env).some((k) => k.startsWith(name) && env[k]))
      throw new Error(`Configure ${name}BUCKET or remove the partial S3 settings.`);
    return;
  }
  const region = get("REGION") || "us-east-1";
  const endpoint = new URL(get("ENDPOINT") || `https://s3.${region}.amazonaws.com`);
  const accessKeyId = get("ACCESS_KEY_ID");
  const secretAccessKey = get("SECRET_ACCESS_KEY");
  if (
    !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket) ||
    !/^[a-z0-9-]+$/.test(region) ||
    endpoint.protocol !== "https:" ||
    endpoint.pathname !== "/" ||
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash ||
    !accessKeyId ||
    !secretAccessKey
  ) {
    throw new Error(`Invalid ${name} configuration. Use a private bucket, HTTPS origin, region and credentials.`);
  }
  return {
    bucket,
    region,
    origin: endpoint.origin,
    credentials: { accessKeyId, secretAccessKey, sessionToken: get("SESSION_TOKEN") },
  };
}

const uploads = bucketConfig("UPLOAD");
export const remoteBackups = bucketConfig("BACKUP");
export type StoredFile = { name: string; object_key: string | null; byte_size?: number };
export class StorageError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

async function objectRequest(key: string, method: "GET" | "PUT" | "DELETE" | "HEAD", file?: string, range?: string) {
  if (!uploads) throw new StorageError("Upload bucket is not configured.");
  if (!/^uploads\/(original|literacy_restore_[a-f0-9]{24})\/[a-z0-9]{16}(\.[a-z0-9_-]{1,32})?$/.test(key))
    throw new StorageError("Invalid upload key.");
  const url = new URL(`/${uploads.bucket}/${key}`, uploads.origin);
  const headers: Record<string, string> = {};
  if (range) headers.Range = range;
  if (file) {
    const hash = createHash("sha256");
    for await (const bytes of createReadStream(file)) hash.update(bytes);
    headers["X-Amz-Content-Sha256"] = hash.digest("hex");
    headers["Content-Length"] = String((await fs.stat(file)).size);
    headers["Content-Type"] = "application/octet-stream";
  }
  const signed = signer.sign(
    { service: "s3", region: uploads.region, host: url.host, method, path: url.pathname, headers },
    uploads.credentials,
  );
  const request: RequestInit & { duplex: "half" } = {
    method,
    headers: signed.headers,
    redirect: "error",
    duplex: "half",
    signal: AbortSignal.timeout(300_000),
    body: file ? (createReadStream(file) as unknown as BodyInit) : undefined,
  };
  const result = await fetch(url, request).catch(() => {
    throw new StorageError("Could not reach upload storage.");
  });
  if (!result.ok && !(method === "DELETE" && result.status === 404)) {
    await result.body?.cancel();
    throw new StorageError(`Upload storage returned HTTP ${result.status}.`, result.status);
  }
  return result;
}

export async function storeUpload(name: string): Promise<StoredFile> {
  const file = path.join(uploadsFor(activeSlot), name);
  const byte_size = (await fs.stat(file)).size;
  if (!uploads) return { name, object_key: null, byte_size };
  const object_key = `uploads/${activeSlot}/${name}`;
  try {
    const result = await objectRequest(object_key, "PUT", file);
    await result.body?.cancel();
    return { name, object_key, byte_size };
  } finally {
    await fs.rm(file, { force: true });
  }
}

/** Called only for registered, authorized uploads. Never render an agent download inline. */
export async function streamDownload(name: string, key: string | null, req: Request, res: Response) {
  res.locals.forceDownload = true;
  res.set("Referrer-Policy", "no-referrer");
  res.set("Cross-Origin-Resource-Policy", "same-origin");
  if (key) return sendRemote(key, name, req, res);

  const file = await fs.open(path.join(uploadsFor(activeSlot), path.basename(name)), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = await file.stat();
    if (!stat.isFile()) throw new StorageError("Invalid local upload.");
    fileHeaders(res, name);
    res.type("application/octet-stream").set("Content-Length", String(stat.size));
    if (req.method === "HEAD") return res.end();
    await pipeline(file.createReadStream({ autoClose: false }), res);
  } finally {
    await file.close();
  }
}

export async function removeUpload(file: StoredFile) {
  if (file.object_key) {
    const result = await objectRequest(file.object_key, "DELETE");
    await result.body?.cancel();
  } else {
    await fs.rm(path.join(uploadsFor(activeSlot), path.basename(file.name)), { force: true });
  }
}

export async function copyForBackup(file: StoredFile, target: string) {
  if (file.object_key) {
    const remote = await objectRequest(file.object_key, "GET");
    if (!remote.body) throw new StorageError("Missing remote upload.");
    await pipeline(remote.body, createWriteStream(target, { flags: "wx" }));
  } else {
    const local = path.join(uploadsFor(activeSlot), file.name);
    if (!(await fs.lstat(local)).isFile()) throw new StorageError("Invalid local upload.");
    await fs.copyFile(local, target, fs.constants.COPYFILE_EXCL);
  }
  if (file.byte_size != null && Number(file.byte_size) !== (await fs.stat(target)).size)
    throw new StorageError("Upload size mismatch.");
}

export async function checkRemote(key: string) {
  await objectRequest(key, "HEAD");
}

export function fileHeaders(res: Response, name: string) {
  res.set("X-Content-Type-Options", "nosniff");
  res.set("Content-Security-Policy", "sandbox; default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'");
  res.set("Cache-Control", "private, no-store");
  const inline = !res.locals?.forceDownload && res.req?.query.download !== "1" &&
    /\.(png|jpe?g|gif|webp|avif|bmp|ico|mp4|webm|mov|m4v|mp3|wav|ogg|m4a|flac|pdf)$/i.test(name);
  const filename: string | null = res.locals?.uploadFilename;
  if (filename) {
    // A filename from the server wins over a link's download attribute. Without a
    // recorded name, leave the choice to the page.
    res.set("Content-Disposition", contentDisposition(filename, {
      type: inline ? "inline" : "attachment",
      fallback: filename.replace(/[^\x20-\x7e]|%/g, "_"),
    }));
  } else if (!inline) {
    res.set("Content-Disposition", "attachment");
  }
}

export async function sendRemote(key: string, name: string, req: Request, res: Response) {
  const range = req.headers.range;
  if (range && !/^bytes=(?:\d+-\d*|-\d+)$/.test(range)) return res.status(416).end();
  let result;
  try {
    result = await objectRequest(key, req.method === "HEAD" ? "HEAD" : "GET", undefined, range);
  } catch (e) {
    if (e instanceof StorageError && (e.status === 416 || e.status === 404)) return res.status(e.status).end();
    throw e;
  }
  fileHeaders(res, name);
  res.status(result.status).type(res.locals.forceDownload ? "application/octet-stream" : path.extname(name) || "application/octet-stream");
  for (const h of ["content-length", "content-range", "accept-ranges"]) {
    const value = result.headers.get(h);
    if (value) res.set(h, value);
  }
  if (!result.body) return res.end();
  // A media player can close its range request while seeking.
  try {
    await pipeline(result.body, res);
  } catch (e) {
    if (!res.destroyed) throw e;
  }
}
