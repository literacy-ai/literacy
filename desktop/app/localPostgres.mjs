import { execFile, execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const host = "127.0.0.1";
const windows = process.platform === "win32";
const run = promisify(execFile);

async function windowsQuery(command, env = process.env) {
  const shell = join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe");
  const { stdout } = await run(shell, ["-NoProfile", "-NonInteractive", "-Command",
    "$ErrorActionPreference='Stop'; $env:PSModulePath=$PSHOME+'\\Modules'; " +
    "[Console]::OutputEncoding=[Text.Encoding]::UTF8; " + command],
  { windowsHide: true, timeout: 10000, env });
  return stdout.trim();
}

// The bundled Windows utilities read ANSI arguments. Use an existing short
// name only when it leads to the same folder. Never create a second profile.
async function postgresFolder(path) {
  if (!windows || !/[^\x20-\x7e]/.test(path)) return path;
  const alias = await windowsQuery("(New-Object -ComObject Scripting.FileSystemObject).GetFolder($env:PG_FOLDER).ShortPath",
    { ...process.env, PG_FOLDER: path });
  if (!isAbsolute(alias) || /[^\x20-\x7e]|[?*]/.test(alias) || await realpath(alias) !== await realpath(path)) {
    throw new Error("Windows could not provide a compatible short path for local PostgreSQL.");
  }
  return alias;
}

export async function freePort() {
  const server = createServer();
  await new Promise((done, reject) => server.once("error", reject).listen(0, host, done));
  const { port } = server.address();
  await new Promise(done => server.close(done));
  return port;
}

async function checkPrivate(path, directory) {
  const info = await lstat(path);
  if (!(directory ? info.isDirectory() : info.isFile()) ||
    (!windows && (info.uid !== process.getuid() || (info.mode & 0o077)))) {
    throw new Error("Local PostgreSQL needs a private folder and files owned by this user.");
  }
}

async function prepareCluster(binary, directory) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await checkPrivate(directory, true);
  directory = await postgresFolder(directory);
  const data = join(directory, "data");
  const passwordFile = join(data, "literacy.key");
  // Publish the new cluster and its credential together. Interrupted first runs
  // leave only an unused staging folder. Never reinitialize an existing cluster.
  if ((await readdir(directory)).every(name => name.startsWith(".initializing-"))) {
    const temp = await mkdtemp(join(directory, ".initializing-"));
    try {
      const key = join(temp, "key");
      const fresh = join(temp, "data");
      await writeFile(key, randomBytes(32).toString("hex"), { mode: 0o600, flush: true });
      // pg_trgm also classifies words through the OS. Plain C ignores Hebrew.
      const ctype = windows ? ".UTF8" : process.platform === "darwin" ? "en_US.UTF-8" : "C.UTF-8";
      await run(await postgresProgram(binary("initdb")), [
        "-D", fresh, "--username=literacy", "--auth=scram-sha-256", `--pwfile=${key}`,
        "--encoding=UTF8", "--locale=C", `--lc-ctype=${ctype}`, "--locale-provider=builtin", "--builtin-locale=C.UTF-8",
      ], { windowsHide: true, timeout: 120_000 });
      await rename(key, join(fresh, "literacy.key"));
      await rename(fresh, data);
    } finally {
      await rm(temp, { force: true, recursive: true, maxRetries: 3 });
    }
  }
  await checkPrivate(data, true);
  const version = (await readFile(join(data, "PG_VERSION"), "utf8")).trim();
  if (version !== "17") {
    throw Object.assign(new Error("This local database needs a different version of PostgreSQL."), { code: "POSTGRES_MAJOR" });
  }
  await checkPrivate(passwordFile, false);
  const password = await readFile(passwordFile, "utf8");
  if (!/^[0-9a-f]{64}$/.test(password)) throw new Error("Invalid local database credential.");
  return { data, password };
}

// The postmaster updates this file during startup and WAL recovery.
function status(data) {
  try {
    return readFileSync(join(data, "postmaster.pid"), "utf8").split(/\r?\n/);
  } catch (error) {
    // Windows can briefly lock the file while the postmaster updates it.
    if (error.code !== "ENOENT" && !(windows && ["EBUSY", "EPERM", "EACCES"].includes(error.code))) throw error;
    return [];
  }
}

const executable = (runtime, name) => resolve(runtime, "bin", windows ? `${name}.exe` : name);
async function postgresProgram(file) {
  const path = await realpath(file);
  return join(await postgresFolder(dirname(path)), basename(path));
}

function argumentsFor(data, port, launch) {
  return [
    "-D", data, "-h", host, "-p", String(port), "-c", "unix_socket_directories=",
    // One desktop server with a pool of four. Leave durability settings alone.
    "-c", "shared_buffers=32MB", "-c", "max_connections=16",
    "-c", "literacy.worker=" + launch,
  ];
}

function gone(pid) {
  try { process.kill(pid, 0); }
  catch (error) { return error.code === "ESRCH"; }
  return false;
}

async function commandLine(pid) {
  const options = { windowsHide: true, timeout: 3000 };
  if (windows) {
    const command = await windowsQuery(`(Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}').CommandLine`);
    return command.replaceAll('"', "");
  }
  if (process.platform === "linux") {
    return (await readFile(`/proc/${pid}/cmdline`, "utf8")).split("\0").slice(0, -1).join(" ");
  }
  // A Mac GUI launch may have no locale. Otherwise ps escapes Hebrew paths.
  const { stdout } = await run("/bin/ps", ["-ww", "-p", String(pid), "-o", "command="],
    { ...options, env: { LC_ALL: "en_US.UTF-8" } });
  return stdout.trim();
}

// A hard-killed worker can't run its exit hook. On relaunch even the desktop
// can have lost the spawn message. Never trust a PID file alone or send a
// password to its port. PostgreSQL handles stale locks itself.
export async function recoverPostgres({ runtime, directory }, expected) {
  const data = join(await postgresFolder(resolve(directory)), "data");
  let lines = status(data);
  const deadline = Date.now() + 5000;
  while (expected && (Number(lines[0]) !== expected.pid || !lines[3]) && !gone(expected.pid) && Date.now() < deadline) {
    await delay(30);
    lines = status(data);
  }
  const pid = Number(lines[0]), port = Number(lines[3]);
  if (!Number.isInteger(pid) || pid <= 1 || pid > 0x7fffffff || !Number.isInteger(port) ||
    port < 1024 || port > 65535 || !lines[1] || resolve(lines[1]) !== data ||
    (expected && (pid !== expected.pid || port !== expected.port)) || gone(pid)) return;
  // Electron's resourcesPath and the worker's import.meta.dirname can use
  // different spellings of the same Mac path (/var and /private/var).
  const binary = await postgresProgram(executable(runtime, "postgres")).catch(() => null);
  if (!binary) return;
  const command = await commandLine(pid).catch(() => "");
  const match = command.match(/ literacy\.worker=((\d{1,10})-[a-f0-9]{32})$/);
  if (!match || (expected && match[1] !== expected.launch)) return;
  const owner = Number(match[2]);
  if (owner <= 1 || owner > 0x7fffffff || !gone(owner)) return;
  const argv = [binary, ...argumentsFor(data, port, match[1])];
  if (command !== argv.join(" ") || status(data).slice(0, 4).join("\n") !== lines.slice(0, 4).join("\n")) return;
  // Signal only the verified PID. "pg_ctl stop" would read the PID file again.
  if (windows) await run(executable(runtime, "pg_ctl"), ["kill", "INT", String(pid)], { windowsHide: true, timeout: 3000 });
  else process.kill(pid, "SIGINT");
  const until = Date.now() + 15_000;
  while (Number(status(data)[0]) === pid && Date.now() < until) await delay(30);
}

export async function startPostgres({ runtime, directory, onSpawn }) {
  const binary = name => executable(runtime, name);
  const { data, password } = await prepareCluster(binary, resolve(directory));
  await recoverPostgres({ runtime, directory: dirname(data) });
  const port = await freePort();
  const launch = process.pid + "-" + randomBytes(16).toString("hex");
  const child = spawn(await postgresProgram(binary("postgres")), argumentsFor(data, port, launch), { stdio: "ignore", windowsHide: true });
  const running = () => !!child.pid && child.exitCode === null && child.signalCode === null;
  function shutdown() {
    if (!running()) return;
    if (windows) {
      // Node's signals terminate Windows processes abruptly. Use PostgreSQL's
      // own signalling protocol after checking which postmaster owns the data.
      try {
        if (Number(status(data)[0]) === child.pid) {
          execFileSync(binary("pg_ctl"), ["kill", "INT", String(child.pid)],
            { windowsHide: true, stdio: "ignore", timeout: 3000 });
          return;
        }
      } catch { /* Fall back to the child handle. */ }
    }
    child.kill("SIGINT");
  }
  process.once("exit", shutdown);
  const exited = new Promise(done => {
    child.once("error", done);
    child.once("exit", (code, signal) => done({ code, signal }));
  }).finally(() => process.off("exit", shutdown));
  let stopping;
  async function stopOnce() {
    shutdown();
    const timer = setTimeout(() => {
      if (running()) child.kill(windows ? "SIGKILL" : "SIGQUIT");
    }, 15_000).unref();
    const { code } = await exited;
    clearTimeout(timer);
    return code;
  }
  const stop = () => stopping ??= stopOnce();

  try {
    if (child.pid) onSpawn?.({ pid: child.pid, port, launch });
    const deadline = Date.now() + 60_000;
    while (running() && Date.now() < deadline) {
      const lines = status(data);
      if (Number(lines[0]) === child.pid && Number(lines[3]) === port && lines[7]?.trim() === "ready") {
        return { pid: child.pid, url: `postgres://literacy:${password}@${host}:${port}/postgres`, stop, exited };
      }
      await delay(30);
    }
    const reason = running() ? "timed out" : child.signalCode ?? "exit code " + (await exited).code;
    throw new Error("Local PostgreSQL could not start (" + reason + "). Check whether another copy is running." +
      (windows ? " Run Literacy without administrator privileges." : ""));
  } catch (error) {
    await stop();
    throw error;
  }
}
