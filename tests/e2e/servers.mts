// The servers behind a test run: one build, then a normal and a demo server with their own data
// and databases for each Playwright worker. Workers never share a server, so files can run at once.
//
//   npx tsx tests/e2e/servers.mts <ready port> <worker port>...
//
// The ready port answers once every server does.
import { spawn, type ChildProcess } from "node:child_process";
import { cpSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { e2eDbName, e2eDbUrl, resetDatabase } from "./pg.ts";

const [ready, ...ports] = process.argv.slice(2).map(Number);
const children = new Set<ChildProcess>();
let stopping = false;

function stop(code: number) {
  if (stopping) return;
  stopping = true;
  for (const child of children) child.kill("SIGTERM");
  // A server saves open pages before it exits.
  setTimeout(() => process.exit(code), 5_000).unref();
  void Promise.all([...children].map(c => new Promise(done => c.once("exit", done)))).then(() => process.exit(code));
}
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => stop(0));

function run(command: string, args: string[], env: Record<string, string> = {}) {
  const child = spawn(command, args, { stdio: "inherit", env: { ...process.env, ...env } });
  children.add(child);
  child.once("exit", () => children.delete(child));
  return child;
}

async function start(port: number, dir: string, data: string, env: Record<string, string>) {
  await resetDatabase(e2eDbName(port));
  const url = `http://localhost:${port}`;
  const child = run("node", ["--import", "tsx", "server/index.ts"], {
    DATABASE_URL: e2eDbUrl(port), DIST_DIR: `${dir}/dist`, DATA_DIR: `${dir}/${data}`, PORT: String(port), PUBLIC_URL: url,
    // Push notifications may go to a receiver on 127.0.0.1 (tests/e2e/push.spec.ts), not only to browsers' push services.
    LITERACY_PUSH_TEST_LOOPBACK: "1",
    // Due reminders go out within half a second, not 15 (tests/e2e/reminders.spec.ts).
    REMINDER_TICK_MS: "500",
    // Every test's visitors share one address: published pages' limits are tested on their own
    // server (tests/e2e/limits.spec.ts).
    PUBLISH_PAGES_PER_MINUTE: "100000", PUBLISH_FILES_PER_MINUTE: "100000", ...env,
  });
  child.once("exit", code => { if (!stopping) { console.error(`The test server on port ${port} stopped (${code}).`); stop(1); } });
  while (!stopping && !(await fetch(url + "/auth/config").then(r => r.ok, () => false))) await new Promise(r => setTimeout(r, 200));
}

const first = `e2e-runs/${ports[0]}`;
const built = await new Promise(done => run("npx", ["vite", "build", "--outDir", `../${first}/dist`, "--emptyOutDir", "--logLevel", "warn"]).once("exit", done));
if (built !== 0) stop(1);
else {
  await Promise.all(ports.flatMap(port => {
    const dir = `e2e-runs/${port}`;
    for (const data of ["data", "demo"]) rmSync(`${dir}/${data}`, { recursive: true, force: true });
    if (dir !== first) {
      rmSync(`${dir}/dist`, { recursive: true, force: true });
      cpSync(`${first}/dist`, `${dir}/dist`, { recursive: true });
    }
    return [
      start(port, dir, "data", { AUTO_JOIN_WORKSPACE: "default", PUBLISH_CACHE_MS: "0" }),
      start(port + 1, dir, "demo", { DEMO_MODE: "true", DEMO_SANDBOXES_PER_IP_HOUR: "100000" }),
    ];
  }));
  if (!stopping) createServer((_req, res) => res.end("ready")).listen(ready, "127.0.0.1");
}
