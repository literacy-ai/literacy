// Packaged beside the backend, outside app.asar. Only the parent holds the
// other end of the IPC pipe. A crashed desktop disconnects it too.
import { once } from "node:events";
import { randomBytes } from "node:crypto";
import { lstat, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createServer } from "node:net";
import { backupSettings, readBackupFile, saveBackupFile } from "./backupSettings.mjs";
import { freePort, startPostgres } from "./localPostgres.mjs";

if (!process.connected) throw new Error("Start local workspaces from Literacy Desktop.");
if (process.platform !== "win32") process.umask(0o077);
const root = process.env.DATA_DIR;
const key = randomBytes(32).toString("base64url");

// Both initdb and the server create missing directories. Check the pair before
// either can turn an incomplete restore into an apparently empty workspace.
async function checkStorage() {
  const files = await readdir(root);
  const initialized = files.includes("initialized");
  const uploads = files.includes("uploads");
  const database = files.includes("database");
  if ((initialized || uploads || database) && !files.includes("port")) return null;
  if (initialized || uploads) {
    try {
      if (!(await lstat(join(root, "uploads"))).isDirectory()) return null;
      for (const name of ["PG_VERSION", "literacy.key"]) {
        if (!(await lstat(join(root, "database", "data", name))).isFile()) return null;
      }
    } catch (error) {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
      throw error;
    }
  }
  return { initialized, checkSchema: database && !uploads };
}

// Keep the same origin across launches for tabs, local drafts and page links.
// Refuse to open if another program took this port. Never connect to it.
async function localPort() {
  const file = join(root, "port");
  try {
    const port = Number(await readFile(file, "utf8"));
    if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("Invalid local port.");
    return port;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const port = await freePort();
  await writeFile(file, String(port), { flag: "wx" });
  return port;
}

let pg, server, stopping = false, timer, runningBackup;
const upgraded = new Set();
const profile = dirname(root);
function report(message) {
  // A quit can close the parent pipe between checking it and sending.
  if (process.connected) process.send(message, error => { if (error) cancel(); });
}
async function backup(upgrade = false) {
  if (runningBackup) return runningBackup;
  runningBackup = (async () => {
    let status;
    try {
      const { parent, limit } = backupSettings(profile);
      const { localBackup } = await import("./server/backups/desktop.js");
      status = await localBackup(join(import.meta.dirname, "pgtools"), parent, limit, upgrade);
    } catch (err) {
      const { BackupError } = await import("./server/backups/space.js");
      const message = err instanceof BackupError ? err.message :
        "Check the backup drive, free space and attachment files.";
      status = { ...readBackupFile(profile, "backup-status"), error: message };
    }
    saveBackupFile(profile, "backup-status", status);
    report({ backupStatus: status });
    return !status.error;
  })();
  try { return await runningBackup; }
  finally { runningBackup = undefined; }
}

async function stop(code) {
  if (stopping) return;
  stopping = true;
  clearInterval(timer);
  try {
    // Hocuspocus drains pending stores before unloading the last document.
    if (server) {
      const closed = once(server.httpServer, "close");
      await server.destroy();
      // Chromium can keep /events or a document-free socket alive until
      // Electron exits. HTTP close waits for those even after stores drain.
      for (const socket of upgraded) socket.destroy();
      await closed;
      if (server.hasUnsavedChanges()) code = 1;
      await runningBackup;
      const { stopReminders } = await import("./server/features/reminders.js");
      await stopReminders();
      const { pool } = await import("./server/pg.js");
      await pool.end();
      // Also cover short sessions. Closed connections have flushed PG's stats.
      if (code === 0 && timer) await backup();
    }
  } catch (err) { console.error("Local shutdown failed:", err.code ?? err.name); code = 1; }
  try { if (pg && await pg.stop() !== 0) code = 1; } catch { code = 1; }
  process.exit(code);
}

let cancelled = false;
function cancel() {
  cancelled = true;
  if (server) void stop(0);
}
process.once("disconnect", cancel);
process.once("SIGTERM", cancel);
process.once("SIGINT", cancel);
process.once("uncaughtException", err => void stop(err.code === "EADDRINUSE" ? 2 : 1));

try {
  await mkdir(root, { recursive: true, mode: 0o700 });
  const storage = await checkStorage();
  if (!storage) await stop(20);
  const port = await localPort();
  const reserved = createServer(socket => socket.destroy());
  reserved.listen(port, "127.0.0.1");
  await once(reserved, "listening");
  pg = await startPostgres({
    runtime: join(import.meta.dirname, "postgres"), directory: join(root, "database"),
    onSpawn(postgres) { report({ postgres }); },
  });
  if (cancelled || !process.connected) await stop(0);
  pg.exited.then(() => { if (!stopping) process.exit(1); });
  const origin = "http://127.0.0.1:" + port;
  Object.assign(process.env, {
    PORT: String(port), PUBLIC_URL: origin, DATABASE_URL: pg.url, DATABASE_POOL_MAX: "4",
    LITERACY_DESKTOP_KEY: key, DATABASE_CONNECT_TIMEOUT_MS: "5000",
  });
  const { q } = await import("./server/pg.js");
  const hasSchema = await q.value("SELECT to_regclass('schema_migrations') IS NOT NULL");
  if ((hasSchema && storage.checkSchema) || (!hasSchema && storage.initialized)) await stop(20);
  if (hasSchema) {
    const { supportedSchema, migrationFiles } = await import("./server/schemaVersions.js");
    const installed = new Set(await q.values("SELECT version FROM schema_migrations"));
    if (storage.initialized && !installed.size) await stop(20);
    if (!supportedSchema(installed)) await stop(23);
    if (installed.size && migrationFiles.some(file => !installed.has(file.slice(0, -4)))) {
      if (!await backup(true).catch(() => false)) await stop(22);
    }
  }
  if (cancelled) await stop(0);
  // Keep the intended HTTP port reserved through the migration itself.
  await import("./server/db.js");
  // Finish the initial account query before loading the editor. Its synchronous
  // imports can otherwise starve PostgreSQL's handshake on slower machines.
  await import("./server/auth.js");
  await new Promise(resolve => reserved.close(resolve));
  const { listening } = await import("./server/index.js");
  server = await listening;
  server.httpServer.on("upgrade", (_request, socket) => {
    upgraded.add(socket);
    socket.once("close", () => upgraded.delete(socket));
  });
  if (!storage.initialized) await writeFile(join(root, "initialized"), "", { flag: "wx", mode: 0o600, flush: true });
  if (cancelled || !process.connected) await stop(0);
  else {
    timer = setInterval(() => void backup().catch(() => {
      report({ backupStatus: { error: "Couldn’t save backup status." } });
    }), 15 * 60_000);
    let backupStatus;
    try { backupStatus = readBackupFile(profile, "backup-status"); }
    catch { backupStatus = { error: "Couldn’t read backup status." }; }
    report({ origin, key, backupStatus });
  }
} catch (error) {
  console.error("Local workspace startup failed:", error.message);
  await stop(error.code === "POSTGRES_MAJOR" ? 21 : error.code === "EADDRINUSE" ? 2 : 1);
}
