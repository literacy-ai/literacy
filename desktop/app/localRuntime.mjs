import { fork } from "node:child_process";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const startupErrors = new Map([
  [2, "Another program is using the local workspace port. Close it and try again."],
  [20, "Local workspace files are missing. Restore the full OnDevice folder from a backup."],
  [21, "This database needs a different PostgreSQL version. Reopen it with the version of Literacy you used last."],
  [22, "The upgrade backup failed. Check the backup folder and free space, then try again."],
  [23, "This workspace needs a newer version of Literacy."],
]);

// Never inherit a hosted DATABASE_URL, OIDC settings, external storage, backup
// jobs, Node options or developer credentials from the launching shell.
export function workerEnvironment(directory) {
  const env = { ELECTRON_RUN_AS_NODE: "1", NODE_ENV: "production", DATA_DIR: directory };
  for (const name of ["SystemRoot", "WINDIR", "HOME", "USERPROFILE", "LOCALAPPDATA", "TMP", "TEMP", "TMPDIR", "TZ", "LANG"]) {
    if (process.env[name]) env[name] = process.env[name];
  }
  // initdb launches a bootstrap process through the Windows command processor.
  // Don't inherit a custom shell or directories from the user's PATH.
  if (process.platform === "win32") {
    env.PATH = join(env.SystemRoot || env.WINDIR, "System32");
    env.ComSpec = join(env.PATH, "cmd.exe");
  }
  return env;
}

// One worker per application, including when two local windows are open.
export function localRuntime(directory, notify, onStatus) {
  let running;
  async function start() {
    if (running?.stopping) await running.exited;
    if (running) return running.ready;
    const cwd = join(process.resourcesPath, "local");
    const child = fork(join(cwd, "localWorker.mjs"), [], {
      cwd, env: workerEnvironment(directory), execArgv: [], windowsHide: true,
    });
    const ready = Promise.withResolvers();
    const run = running = { ready: ready.promise };
    run.exited = new Promise(resolve => {
      const finish = async code => {
        if (run !== running || run.finishing) return;
        const unexpected = !run.stopping || code !== 0;
        run.stopping = run.finishing = true;
        // Keep retries waiting for cleanup, without blocking the desktop.
        if (code !== 0 && run.postgres) {
          try {
            const { recoverPostgres } = await import(pathToFileURL(join(cwd, "localPostgres.mjs")));
            await recoverPostgres({ runtime: join(cwd, "postgres"), directory: join(directory, "database") }, run.postgres);
          } catch { /* The next launch checks ownership again. */ }
        }
        running = undefined;
        if (!run.origin) ready.reject(new Error(startupErrors.get(code) ??
          "Couldn’t open local workspaces. Check disk space and permissions, then try again."));
        else if (unexpected) notify();
        resolve(code === 0);
      };
      child.once("error", () => finish(1));
      child.once("exit", finish);
    });
    child.on("message", ({ postgres, origin, key, backupStatus }) => {
      if (postgres) { run.postgres = postgres; return; }
      if (backupStatus !== undefined) onStatus?.(backupStatus);
      if (!origin || !key || run.stopping) return;
      run.origin = origin;
      run.key = key;
      ready.resolve(origin);
    });
    run.stop = () => {
      if (!run.stopping && child.connected) child.disconnect();
      run.stopping = true;
      return run.exited;
    };
    return run.ready;
  }
  return {
    start,
    get active() { return !!running; },
    stop: () => running?.stop(),
    // This hook belongs only to the isolated on-device session. Never put
    // the key in a URL, cookie, preload bridge or renderer.
    authorize({ url, requestHeaders }, done) {
      // A redirect can reuse request headers. Strip the previous hop first.
      for (const name of Object.keys(requestHeaders)) {
        if (name.toLowerCase() === "x-literacy-desktop") delete requestHeaders[name];
      }
      const target = new URL(url);
      if (target.hostname === "127.0.0.1") {
        const origin = target.origin.replace(/^ws:/, "http:");
        if (running?.stopping || origin !== running?.origin) return done({ cancel: true });
        requestHeaders["X-Literacy-Desktop"] = running.key;
      }
      done({ requestHeaders });
    },
  };
}
