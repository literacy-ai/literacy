// Desktop keeps directly restorable OnDevice folders. PostgreSQL takes a
// consistent online backup, so a daily backup never stops the editor.
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type pg from "pg";
import { z } from "zod";
import { connect, digest, inventory } from "./engine.ts";
import { dataRoot } from "./location.ts";
import { BackupError, folderBytes, GiB, requireSpace } from "./space.ts";
import { copyForBackup } from "../storage.ts";

const run = promisify(execFile);
const { join } = path;
const day = 86_400_000;
const manifest = z.object({
  format: z.literal("literacy-local-1"), time: z.number().int().positive(),
  upgrade: z.boolean(), revision: z.string(), databaseBytes: z.number().nonnegative(),
  files: z.array(z.object({ name: z.string(), sha256: z.string(), size: z.number(), inode: z.string() })),
});
type Snapshot = z.infer<typeof manifest> & { dir: string };

async function history(folder: string): Promise<Snapshot[]> {
  const snapshots: Snapshot[] = [];
  for (const entry of await fs.readdir(folder, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^\d{4}-\d\d-\d\dT[\d-]+Z-[a-f0-9]{12}$/.test(entry.name)) continue;
    const dir = join(folder, entry.name);
    try {
      const data = manifest.parse(JSON.parse(await fs.readFile(join(dir, "backup.json"), "utf8")));
      snapshots.push({ dir, ...data });
    } catch { /* Never prune an unrecognized or damaged backup. */ }
  }
  return snapshots.sort((a, b) => b.time - a.time);
}

// Only called after publishing a verified new backup. Keep the latest upgrade
// point even when it ages out of daily rotation. Count shared file bytes once.
export function expired(snapshots: Snapshot[], budget: number) {
  const remove: string[] = [];
  const upgrade = snapshots.find(s => s.upgrade);
  const latestDaily = snapshots.find(s => !s.upgrade);
  const files = new Set<string>();
  let daily = 0;
  for (const s of new Set([latestDaily, upgrade, ...snapshots])) {
    if (!s) continue;
    const bytes = s.databaseBytes + s.files.reduce((sum, f) => sum + (files.has(f.inode) ? 0 : f.size), 0);
    if (s !== latestDaily && s !== upgrade &&
      (s.upgrade || daily >= 7 || snapshots[0].time - s.time >= 7 * day || bytes > budget)) {
      remove.push(s.dir);
      continue;
    }
    if (!s.upgrade) daily++;
    budget -= bytes;
    for (const f of s.files) files.add(f.inode);
  }
  return remove;
}

async function captureDatabase(tools: string, url: URL, target: string) {
  const binary = (name: string) => join(tools, "bin", process.platform === "win32" ? name + ".exe" : name);
  await run(binary("pg_basebackup"), ["-D", target, "--no-password", "--checkpoint=fast",
    "--wal-method=stream", "--manifest-checksums=SHA256"], {
    windowsHide: true, timeout: 120_000, env: { ...process.env, PGHOST: url.hostname, PGPORT: url.port,
      PGUSER: url.username, PGPASSWORD: url.password, PGSSLMODE: "disable", PGCONNECT_TIMEOUT: "10" },
  });
  // The v18 client understands v17 manifests, but its control-file CRC
  // layout and WAL parser are version specific. Check the control file
  // against the same manifest directly. Test recovery with the bundled v17.
  const { Files } = JSON.parse(await fs.readFile(join(target, "backup_manifest"), "utf8"));
  const control = Files.find((f: { Path: string }) => f.Path === "global/pg_control");
  if (!control || control.Checksum !== await digest(join(target, "global/pg_control")))
    throw new BackupError("Database control file verification failed.");
  await run(binary("pg_verifybackup"), ["--no-parse-wal", "--ignore=global/pg_control", target],
    { windowsHide: true, timeout: 120_000 });
  if (await digest(join(target, "literacy.key")) !== await digest(join(dataRoot, "database/data/literacy.key")))
    throw new BackupError("Database credential verification failed.");
}

async function changeToken(c: pg.Client) {
  // Persistent PostgreSQL counters cover deletes and updates without scanning
  // documents or maintaining a second write path. Ignore session housekeeping.
  const { rows } = await c.query(`SELECT relid, n_tup_ins, n_tup_upd, n_tup_del,
    (SELECT stats_reset FROM pg_stat_database WHERE datname=current_database()) AS reset
    FROM pg_stat_user_tables WHERE schemaname='public' AND relname NOT IN ('sessions', 'recent_pages', 'push_subscriptions')
    ORDER BY relid`);
  return createHash("sha256").update(JSON.stringify(rows)).digest("hex");
}

export async function localBackup(tools: string, parent: string, budgetGiB: number, upgrade: boolean, now = Date.now()) {
  const connection = process.env.DATABASE_URL!;
  const budget = budgetGiB * GiB;
  const base = await fs.realpath(parent); // Never silently recreate a disconnected drive.
  const source = await fs.realpath(dataRoot);
  if (base === source || base.startsWith(source + path.sep)) throw new BackupError("Choose a folder outside OnDevice.");
  return connect(connection, async client => {
    const id = (await client.query("SELECT system_identifier::text AS id FROM pg_control_system()")).rows[0].id;
    const folder = join(base, "Literacy Backups", id);
    for (const dir of [path.dirname(folder), folder]) {
      await fs.mkdir(dir, { mode: 0o700 }).catch(e => { if (e.code !== "EEXIST") throw e; });
      const info = await fs.lstat(dir);
      if (!info.isDirectory() || (process.platform !== "win32" && (info.uid !== process.getuid!() || (info.mode & 0o077))))
        throw new BackupError("Choose a private backup folder.");
    }
    const previous = await history(folder);
    const last = previous[0];
    const revision = await changeToken(client);
    if (!upgrade && last && !last.upgrade &&
        (last.revision === revision || new Date(now).toDateString() === new Date(last.time).toDateString())) {
      // A detached manifest is not a backup. A user may have moved files
      // out of the folder during recovery. Recreate rather than skipping.
      const root = join(last.dir, "OnDevice");
      try {
        for (const name of ["port", "initialized", "database/data/PG_VERSION", "database/data/literacy.key",
          "database/data/global/pg_control", "database/data/backup_manifest", "database/data/backup_label"]) {
          if (!(await fs.lstat(join(root, name))).isFile()) throw new Error();
        }
        if (!(await fs.readdir(join(root, "database/data/pg_wal"))).some(name => /^[A-F0-9]{24}$/.test(name))) throw new Error();
        const names = new Set(await fs.readdir(join(root, "uploads")));
        if (last.files.every(f => names.has(f.name))) return { time: last.time, folder };
      } catch { /* Rebuild below. */ }
    }

    const stage = await fs.mkdtemp(join(folder, ".partial-"));
    const dest = join(stage, "OnDevice");
    const db = join(dest, "database/data");
    const uploads = join(dest, "uploads");
    try {
      await fs.mkdir(uploads, { recursive: true, mode: 0o700 });
      await fs.mkdir(path.dirname(db), { mode: 0o700 });
      const estimate = await folderBytes(join(dataRoot, "database")) + 16 * 1024 ** 2;
      requireSpace(5, [[folder, estimate], [dataRoot, 16 * 1024 ** 2]]);
      // Freeze registration for the database copy only. Normal page edits
      // continue. The shared capture lock protects uploads during file copying.
      await client.query("SET lock_timeout = '5s'");
      await client.query("SELECT pg_advisory_lock_shared(hashtextextended('upload-capture', 0))");
      await client.query("BEGIN");
      await client.query("LOCK TABLE uploads IN SHARE MODE");
      const { files } = await inventory(client);
      await captureDatabase(tools, new URL(connection), db);
      await client.query("COMMIT");
      const databaseBytes = await folderBytes(db);
      const snapshot: z.infer<typeof manifest> = { format: "literacy-local-1", time: now, upgrade, revision, databaseBytes, files: [] };
      const oldFiles = new Map(last?.files.map(file => [file.name, file.sha256]));
      let bytes = databaseBytes;
      if (bytes > budget) throw new BackupError("Increase the backup storage limit.");
      for (const file of files) {
        const live = join(dataRoot, "uploads", file.name);
        const output = join(uploads, file.name);
        const size = (await fs.lstat(live)).size;
        bytes += size;
        if (bytes > budget) throw new BackupError("Increase the backup storage limit.");
        if (file.byte_size != null && Number(file.byte_size) !== size) throw new BackupError("Attachment size mismatch.");
        const sha256 = await digest(live);
        let linked = false;
        if (oldFiles.get(file.name) === sha256) {
          // Never share inodes with the working copy, even on the same disk.
          const old = join(last.dir, "OnDevice/uploads", file.name);
          if (await digest(old).catch(() => null) === sha256)
            linked = await fs.link(old, output).then(() => true, () => false);
        }
        if (!linked) {
          requireSpace(5, [[folder, size]]);
          await copyForBackup(file, output);
          if (await digest(output) !== sha256) throw new BackupError("Attachment verification failed.");
        }
        snapshot.files.push({ name: file.name, size, sha256, inode: String((await fs.stat(output, { bigint: true })).ino) });
      }
      for (const file of ["port", "initialized"]) {
        const original = file === "initialized" ? Buffer.alloc(0) : await fs.readFile(join(dataRoot, file));
        await fs.writeFile(join(dest, file), original, { flush: true, mode: 0o600 });
        if (!(await fs.readFile(join(dest, file))).equals(original)) throw new BackupError("Local backup verification failed.");
      }
      await client.query("SELECT 1"); // Detect loss of capture lock before publishing.
      requireSpace(5, [[folder, 0]]);
      await fs.writeFile(join(stage, "backup.json"), JSON.stringify(snapshot), { flush: true, mode: 0o600 });
      const dir = join(folder, new Date(now).toISOString().replace(/[:.]/g, "-") + "-" + randomUUID().slice(-12));
      await fs.rename(stage, dir);
      for (const old of expired([{ dir, ...snapshot }, ...previous], budget)) await fs.rm(old, { recursive: true });
      return { time: now, folder };
    } finally {
      await fs.rm(stage, { recursive: true, force: true });
    }
  });
}
