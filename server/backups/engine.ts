// Plaintext staging is private and disposable. Nothing
// received from the browser is used as a path, SQL identifier or repository URL.
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import pg from "pg";
import * as Y from "yjs";
import { z } from "zod";
import type { BackupSettings, Snapshot } from "../../shared/backups.ts";
import { activeSlot, configured, databaseFor, dataRoot, saveControl, uploadsFor, validSlot } from "./location.ts";

import { incompatibleSchema, supportedSchema } from "../schemaVersions.ts";
import { checkRemote, copyForBackup, remoteBackups, type StoredFile } from "../storage.ts";
import { BackupError, folderBytes, localFolder, repository, requireSpace } from "./space.ts";
export { BackupError } from "./space.ts";
const exec = promisify(execFile);
const tag = "literacy-v1";

const key = process.env.LITERACY_BACKUP_PASSWORD ?? "";
const base = process.env.DATABASE_URL ?? "";
export const snapshotId = z.string().regex(/^[a-f0-9]{64}$/);
const manifestSchema = z.object({
  version: z.literal(1),
  counts: z.record(z.string(), z.string()),
  schema: z.array(z.string()),
  files: z.array(z.object({ name: z.string(), sha256: snapshotId })),
});

class MissingRepository extends BackupError {}
function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new BackupError(message);
}
export function validateEnvironment() {
  check(
    configured && key.trim().length >= 16 && !/[\r\n]/.test(key),
    "Backups require a strong LITERACY_BACKUP_PASSWORD (16+ characters).",
  );
  check(base, "Set DATABASE_URL explicitly for backups.");
  const url = new URL(base);
  check(
    /^postgres(ql)?:$/.test(url.protocol) &&
      /^\/[a-zA-Z0-9_-]+$/.test(url.pathname) &&
      [...url.searchParams.keys()].every((k) => k === "sslmode"),
    "Use a direct PostgreSQL URL with a database name and optional sslmode.",
  );
  if (remoteBackups) return;
  for (const dir of [uploadsFor("original"), path.join(dataRoot, "recoveries"), path.join(dataRoot, "backup-control")]) {
    check(
      repository !== dir && !repository.startsWith(dir + path.sep),
      "Choose a dedicated backup folder outside uploads, control and recovery folders.",
    );
  }
}

async function run(tool: string, args: string[], env: NodeJS.ProcessEnv, cwd?: string) {
  try {
    const { stdout } = await exec(tool, args, {
      cwd,
      env: { PATH: process.env.PATH, HOME: os.homedir(), ...env },
      timeout: 60 * 60_000,
      maxBuffer: 16 * 1024 * 1024,
      killSignal: "SIGKILL",
    });
    return stdout;
  } catch (e: any) {
    // Child errors can include private paths, URLs and SQL. Never pass them to clients.
    if (tool === "restic" && e.code === 10) throw new MissingRepository("Backup repository missing. Check the mount or bucket.");
    if (e.code === "ENOENT") throw new BackupError(`Install ${tool} on the Literacy server.`);
    const what = tool === "restic" ? `restic ${args[0]}` : tool;
    throw new BackupError(`${what} failed (${e.code ?? "timeout"}). Check the recovery key, disk space and server permissions.`);
  }
}

function restic(args: string[], cwd?: string, repo = repository) {
  return run(
    "restic",
    [...args, "--no-cache"],
    {
      RESTIC_REPOSITORY: repo,
      RESTIC_PASSWORD: key,
      ...(remoteBackups && (repo === repository || args[0] === "copy")
        ? {
            AWS_ACCESS_KEY_ID: remoteBackups.credentials.accessKeyId,
            AWS_SECRET_ACCESS_KEY: remoteBackups.credentials.secretAccessKey,
            AWS_SESSION_TOKEN: remoteBackups.credentials.sessionToken,
            AWS_DEFAULT_REGION: remoteBackups.region,
          }
        : {}),
      ...(args[0] === "copy" ? { RESTIC_FROM_PASSWORD: key } : {}),
    },
    cwd,
  );
}

function pgTool(tool: string, db: string, args: string[]) {
  const url = new URL(db);
  return run(tool, ["--no-password", "--dbname", url.pathname.slice(1), ...args], {
    PGHOST: url.hostname,
    PGPORT: url.port || "5432",
    PGUSER: decodeURIComponent(url.username),
    PGPASSWORD: decodeURIComponent(url.password),
    PGSSLMODE: url.searchParams.get("sslmode") || "disable",
    PGCONNECT_TIMEOUT: "15",
  });
}

export async function connect<T>(url: string, fn: (client: pg.Client) => Promise<T>) {
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 15000 });
  client.on("error", () => {}); // A dropped connection fails the next query.
  try {
    await client.connect();
    return await fn(client);
  } finally {
    await client.end();
  }
}

// Cross-process serialization also covers the CLI. All recovery slots share
// the maintenance database, including when the original app DB is unavailable.
export async function exclusive<T>(fn: () => Promise<T>) {
  validateEnvironment();
  const maintenance = new URL(base);
  maintenance.pathname = "/postgres";
  return connect(maintenance.href, async (client) => {
    const lock = await client.query("SELECT pg_try_advisory_lock(739101411) AS acquired");
    check(lock.rows[0].acquired, "Another backup or restore is running.");
    return fn();
  });
}

async function temporary<T>(fn: (dir: string) => Promise<T>) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "literacy-backup-"));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { force: true, recursive: true });
  }
}

export function safeName(name: string) {
  check(name && !/[\\/\0]/.test(name) && name !== "." && name !== "..", "Unsafe upload name.");
  return name;
}

export async function digest(file: string) {
  check((await fs.lstat(file)).isFile(), "An upload is missing or is not a regular file.");
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

export async function inventory(client: pg.Client) {
  const schema = (await client.query("SELECT version FROM schema_migrations ORDER BY version")).rows.map((r) => r.version as string);
  check(schema.length && supportedSchema(schema), incompatibleSchema);
  const counts: Record<string, string> = {};
  for (const table of ["users", "workspaces", "workspace_members", "pages", "docs", "databases", "snapshots", "uploads", "page_permissions"]) {
    counts[table] = String((await client.query(`SELECT count(*) AS n FROM ${table}`)).rows[0].n);
  }
  const files = (await client.query<StoredFile>(`SELECT name, object_key, byte_size FROM uploads ORDER BY name COLLATE "C"`)).rows;
  const names = files.map((r) => safeName(r.name));
  return { schema, counts, names, files };
}

async function capture(dir: string, reserve: number) {
  // Preserve the original archive layout. The dump covers the entire server.
  const root = path.join(dir, "workspace");
  const uploads = path.join(root, "uploads");
  await fs.mkdir(uploads, { recursive: true, mode: 0o700 });
  const db = databaseFor(base);
  return connect(db, async (client) => {
    // Held on this dedicated connection through the last file copy, even
    // after the dump transaction commits. Upload cleanup skips busy captures.
    await client.query("SELECT pg_advisory_lock_shared(hashtextextended('upload-capture', 0))");
    // pg_dump and the attachment inventory observe exactly the same commit.
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const snapshot = (await client.query("SELECT pg_export_snapshot() AS id")).rows[0].id;
    const { schema, counts, files: attached } = await inventory(client);
    const dbSize = Number((await client.query("SELECT pg_database_size(current_database()) AS bytes")).rows[0].bytes);
    let bytes = 0;
    for (const file of attached) {
      bytes += file.byte_size != null ? Number(file.byte_size) : (await fs.lstat(path.join(uploadsFor(activeSlot), file.name))).size;
    }
    // The PostgreSQL size is an estimate. Recheck with the actual dump size
    // before copying any attachments, then check the repository separately.
    requireSpace(reserve, [[dir, dbSize + bytes]]);
    await pgTool("pg_dump", db, ["-Fc", "-Z0", "--snapshot", snapshot, "--file", path.join(root, "database.dump")]);
    await client.query("COMMIT");
    const files = [];
    const dumpSize = (await fs.stat(path.join(root, "database.dump"))).size;
    const size = dumpSize + bytes + 16 * 1024 ** 2;
    const destination: [string, number][] = remoteBackups ? [] : [[localFolder, size]];
    requireSpace(reserve, [[dir, bytes], ...destination]);
    for (const file of attached) {
      const target = path.join(uploads, file.name);
      await copyForBackup(file, target);
      files.push({ name: file.name, sha256: await digest(target) });
    }
    requireSpace(reserve, destination);
    await fs.writeFile(path.join(root, "manifest.json"), JSON.stringify({ version: 1, schema, counts, files }));
  });
}

export async function listSnapshots(repo = repository): Promise<Snapshot[]> {
  const raw = await restic(["snapshots", "--tag", tag, "--json"], undefined, repo);
  return z
    .array(z.object({ id: snapshotId, time: z.string().datetime({ offset: true }) }))
    .parse(JSON.parse(raw) ?? [])
    .sort((a, b) => Date.parse(b.time) - Date.parse(a.time));
}

export async function backup(allowInit: boolean, reserve: number) {
  requireSpace(reserve, [[os.tmpdir(), 0], ...(!remoteBackups ? [[localFolder, 0] as [string, number]] : [])]);
  if (allowInit && remoteBackups) {
    try {
      await restic(["cat", "config"]);
    } catch (e) {
      if (!(e instanceof MissingRepository)) throw e;
      await restic(["init"]);
    }
  }
  if (allowInit && !remoteBackups) {
    await fs.mkdir(repository, { recursive: true, mode: 0o700 });
    if (!(await fs.readdir(repository)).length) await restic(["init"]);
  }
  // With a fresh data directory, never add to or prune a previous installation's
  // repository without an operator first inspecting it.
  const previous = await listSnapshots();
  check(
    !allowInit || !previous.length,
    "Existing backups found. Check the destination, then refresh snapshots to use this repository or restore a backup.",
  );
  return temporary(async (dir) => {
    await capture(dir, reserve);
    await restic(["backup", "--host", "literacy", "--tag", tag, "workspace"], dir);
    const snapshots = await listSnapshots();
    check(snapshots.length, "No snapshot was saved.");
    return snapshots;
  });
}

export function retention(s: BackupSettings) {
  return [
    "forget",
    "--tag",
    tag,
    "--group-by",
    "tags",
    "--keep-last",
    "1",
    "--keep-hourly",
    String(s.hourly),
    "--keep-daily",
    String(s.daily),
    "--keep-weekly",
    String(s.weekly),
    "--keep-monthly",
    String(s.monthly),
    "--prune",
  ];
}
export async function prune(settings: BackupSettings) {
  if (!remoteBackups) requireSpace(settings.reserveGiB, [[localFolder, 0]]);
  await restic(retention(settings));
  return listSnapshots();
}

export async function integrity(repo = repository) {
  await restic(["check", "--read-data"], undefined, repo);
}

async function ensureSnapshot(id: string, repo = repository) {
  check(snapshotId.safeParse(id).success && (await listSnapshots(repo)).some((s) => s.id === id), "Snapshot not found.");
  const stats = JSON.parse(await restic(["stats", "--mode", "restore-size", "--json", id], undefined, repo));
  return z.number().nonnegative().parse(stats.total_size) + 16 * 1024 ** 2;
}

// The download is a standalone encrypted repository, never a tar of plaintext.
export async function download(id: string, send: (file: string) => Promise<void>, reserve: number) {
  requireSpace(reserve, [[os.tmpdir(), 2 * (await ensureSnapshot(id))]]);
  await temporary(async (dir) => {
    const target = path.join(dir, "backup");
    await restic(["init"], dir, target);
    await restic(["copy", "--from-repo", repository, id], dir, target);
    const copies = JSON.parse(await restic(["snapshots", "--json"], dir, target));
    check(copies?.length === 1, "Could not create a standalone snapshot.");
    requireSpace(reserve, [[dir, (await folderBytes(target)) + 16 * 1024 ** 2]]);
    const file = path.join(dir, "backup.tar");
    await run("tar", ["--format=ustar", "-cf", file, "backup"], { COPYFILE_DISABLE: "1" }, dir);
    await send(file);
  });
}

async function validateRestore(client: pg.Client, root: string) {
  const manifest = manifestSchema.parse(JSON.parse(await fs.readFile(path.join(root, "manifest.json"), "utf8")));
  const { schema, counts, names } = await inventory(client);
  check(JSON.stringify(schema) === JSON.stringify(manifest.schema), "Restored schema does not match.");
  for (const [table, count] of Object.entries(counts)) {
    // Earlier snapshots had one workspace and did not record membership counts.
    if (table === "workspace_members" && counts.workspaces === "1" && !(table in manifest.counts)) continue;
    check(count === manifest.counts[table], "Restored record counts do not match.");
  }
  check(names.length === manifest.files.length, "Restored attachment count differs.");
  for (const [i, name] of names.entries()) {
    const item = manifest.files[i];
    check(name === item.name && (await digest(path.join(root, "uploads", name))) === item.sha256, "Attachment verification failed.");
  }
  // Decode real editor state, in bounded batches, not just a count of rows.
  let after: string | null = null;
  for (;;) {
    const batch: pg.QueryResult<{ page_id: string; state: Buffer }> = await client.query(
      "SELECT page_id, state FROM docs WHERE $1::text IS NULL OR page_id > $1 ORDER BY page_id LIMIT 32",
      [after],
    );
    if (!batch.rows.length) break;
    for (const row of batch.rows) {
      const doc = new Y.Doc();
      try {
        Y.applyUpdate(doc, row.state);
      } finally {
        doc.destroy();
      }
      after = row.page_id;
    }
  }
  return { pages: Number(counts.pages), files: names.length };
}

export async function recover(id: string, activate: boolean, reserve: number, repo = repository) {
  const size = await ensureSnapshot(id, repo);
  requireSpace(reserve, [
    [os.tmpdir(), size],
    [dataRoot, activate ? size : 0],
  ]);
  return temporary(async (dir) => {
    await restic(["restore", id, "--target", dir, "--verify"], undefined, repo);
    const root = path.join(dir, "workspace");
    check(
      (await fs.lstat(root)).isDirectory() && (await fs.lstat(path.join(root, "uploads"))).isDirectory(),
      "Snapshot layout is invalid.",
    );
    const slot = validSlot("literacy_restore_" + randomBytes(12).toString("hex"));
    const target = databaseFor(base, slot);
    const maintenance = new URL(base);
    maintenance.pathname = "/postgres";
    return connect(maintenance.href, async (admin) => {
      await admin.query(`CREATE DATABASE "${slot}" TEMPLATE template0`);
      let keep = false;
      let createdFolder = false;
      const folder = path.dirname(uploadsFor(slot));
      try {
        await pgTool("pg_restore", target, ["--no-owner", "--no-privileges", "--exit-on-error", path.join(root, "database.dump")]);
        const result = await connect(target, async (client) => {
          const stats = await validateRestore(client, root);
          if (activate) {
            // Restored attachments are self-contained. Never read or delete
            // the original installation's bucket objects from a restored copy.
            await client.query("UPDATE uploads SET object_key = NULL WHERE object_key IS NOT NULL");
            // Recovery starts a fresh grace period. Pending deletes belong to the old store.
            await client.query("UPDATE uploads SET ever_attached=true, unused_since=NULL");
            await client.query("TRUNCATE retired_uploads");
            // Never bring expired/revoked sessions or agent credentials back to life.
            // Push subscriptions belong to sessions, so they go too (browsers subscribe again on sign-in).
            await client.query("TRUNCATE sessions, push_subscriptions, api_tokens, oauth_tokens, oauth_codes, oauth_requests, workspace_invite_links");
          }
          return stats;
        });
        if (activate) {
          await fs.mkdir(path.dirname(folder), { recursive: true, mode: 0o700 });
          await fs.mkdir(folder, { mode: 0o700 });
          createdFolder = true;
          await fs.cp(path.join(root, "uploads"), uploadsFor(slot), { recursive: true });
          saveControl("active", slot);
          keep = true;
        }
        return { ...result, slot };
      } finally {
        if (!keep) {
          try {
            await admin.query(`DROP DATABASE "${slot}"`);
          } finally {
            if (createdFolder) await fs.rm(folder, { recursive: true, force: true });
          }
        }
      }
    });
  });
}

// CLI rollback is restricted to complete local recovery pairs. Check the pair
// before changing the startup selector, even if the app itself cannot start.
export async function selectExisting(slot: string) {
  validSlot(slot);
  const uploads = uploadsFor(slot);
  check((await fs.lstat(uploads)).isDirectory(), "Missing upload directory.");
  await connect(databaseFor(base, slot), async (client) => {
    const { files } = await inventory(client);
    for (const file of files) {
      if (file.object_key) await checkRemote(file.object_key);
      else check((await fs.lstat(path.join(uploads, file.name))).isFile(), "Missing attachment.");
    }
  });
  saveControl("active", slot);
}
