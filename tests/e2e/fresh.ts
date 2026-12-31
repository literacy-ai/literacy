// A server of our own for specs that need empty data, an environment of their own, or that may
// stop the server: it listens on E2E_PORT+10 with a fresh data folder and an empty database
// (literacy_e2e_<port>, see pg.ts). Calls go over plain HTTP (fetch, one connection each), so
// calls started together are really in flight together. One such server runs at a time.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test, expect } from "@playwright/test";
import { e2eDbName, resetDatabase, e2eDbUrl } from "./pg";

export const E2E = Number(process.env.E2E_PORT ?? 3100);
export const PORT = E2E + 10;
export const BASE = `http://localhost:${PORT}`;
/** A second server on the same database (startPeer), for races between two processes. */
export const PEER_PORT = E2E + 9;
export const PEER = `http://localhost:${PEER_PORT}`;
/** The fresh server's database (for checks straight in SQL). */
export const DB = e2eDbName(PORT);
const DIR = path.resolve(`e2e-runs/${E2E}/fresh`);
/** A suffix that makes names unique to this run. */
export const T = Date.now().toString(36);

export const range = (n: number) => Array.from({ length: n }, (_, i) => i);
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Values that occur more than once. */
export const dupes = <V>(list: V[]) => [...new Set(list.filter((v, i) => list.indexOf(v) !== i))];
/** "200 x50, 400 x10": how many responses had each status. */
export const tally = (statuses: number[]) =>
  [...new Set(statuses)]
    .sort()
    .map((s) => `${s} x${statuses.filter((x) => x === s).length}`)
    .join(", ");

// ---------------------------------------------------------------------------
// The server

export type Srv = { stop: () => Promise<void>; output: () => string; exited: () => boolean };
let current: Srv | null = null;

/** Start a server on empty data: a wiped data folder (uploads) and a new, empty database. */
export async function startFresh(env: Record<string, string> = {}): Promise<Srv> {
  fs.rmSync(DIR, { recursive: true, force: true });
  await resetDatabase(DB);
  return spawnServer(PORT, DIR, env, true);
}

/**
 * Start a second server on the fresh server's database (not reset), with a data folder of its
 * own: like two app servers behind a load balancer. Sessions are in the database, so the same
 * cookies work on both. Stop it before the fresh server's database is reset.
 */
export async function startPeer(env: Record<string, string> = {}): Promise<Srv> {
  const dir = `${DIR}-peer`;
  fs.rmSync(dir, { recursive: true, force: true });
  return spawnServer(PEER_PORT, dir, env, false);
}

async function spawnServer(port: number, dir: string, env: Record<string, string>, main: boolean): Promise<Srv> {
  const base = `http://localhost:${port}`;
  const out: string[] = [];
  const proc = spawn(process.execPath, ["--import", "tsx", "server/index.ts"], {
    env: {
      ...process.env,
      PORT: String(port),
      DATA_DIR: dir,
      DATABASE_URL: e2eDbUrl(PORT),
      DIST_DIR: path.join(dir, "no-dist"), // API only
      PUBLIC_URL: base, // localhost: name-only sign-in (POST /auth/dev) is on
      TRUST_PROXY: "",
      AGENT_RATE_LIMIT: "",
      DEMO_MODE: "",
      OIDC_ISSUER: "",
      OIDC_CLIENT_ID: "",
      OIDC_CLIENT_SECRET: "",
      OIDC_PROVIDER_NAME: "",
      DEV_LOGIN: "true",
      ALLOWED_EMAILS: "",
      AUTO_JOIN_WORKSPACE: "default",
      SAMPLE_CONTENT: "",
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  proc.stdout!.on("data", (d) => out.push(String(d)));
  proc.stderr!.on("data", (d) => out.push(String(d)));
  let exited = false;
  proc.on("exit", () => (exited = true));
  const deadline = Date.now() + 60_000;
  for (;;) {
    if (exited) throw new Error(`server exited:\n${out.join("")}`);
    try {
      if ((await fetch(`${base}/auth/config`)).ok) break;
    } catch {}
    if (Date.now() > deadline) {
      proc.kill("SIGKILL");
      throw new Error(`server did not start:\n${out.join("")}`);
    }
    await sleep(100);
  }
  const srv: Srv = {
    output: () => out.join(""),
    exited: () => exited,
    stop: async () => {
      if (main && current === srv) current = null;
      if (exited) return;
      const done = new Promise((r) => proc.once("exit", r));
      proc.kill("SIGTERM");
      const killer = setTimeout(() => proc.kill("SIGKILL"), 10_000);
      await done;
      clearTimeout(killer);
    },
  };
  if (main) current = srv;
  return srv;
}

/** Call at the top of a spec: the server's log is attached to a failed test (most useful after a 500). */
export function attachServerOutputOnFailure() {
  test.afterEach(async ({}, info) => {
    if (current && info.status !== info.expectedStatus) {
      await info.attach("server output", { body: current.output(), contentType: "text/plain" });
    }
  });
}

/** The server still runs and answers. */
export async function expectAlive(srv: Srv, label = "") {
  expect(srv.exited(), `${label}the server process exited:\n${srv.output().slice(-2000)}`).toBe(false);
  expect((await fetch(`${BASE}/auth/config`)).ok, `${label}the server answers`).toBe(true);
}

// ---------------------------------------------------------------------------
// Calls

export type User = { id: string; name: string; email: string };
export type Who = { cookie: string; user: User };
export type Res = { status: number; json: any; text: string };
export type Node = { id: string; parentId: string | null; title: string; position: number };

export function call(who: Who | null, method: string, url: string, body?: unknown, headers: Record<string, string> = {}): Promise<Res> {
  return callOn(BASE, who, method, url, body, headers);
}

/** call() on a given server (BASE or PEER). */
export async function callOn(
  base: string,
  who: Who | null,
  method: string,
  url: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<Res> {
  const r = await fetch(base + url, {
    method,
    headers: { ...(who ? { cookie: who.cookie } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: r.status, json, text };
}

/** A call that must answer 200; returns its JSON. */
export async function ok(who: Who | null, method: string, url: string, body?: unknown, headers: Record<string, string> = {}) {
  const r = await call(who, method, url, body, headers);
  expect(r.status, `${method} ${url} -> ${r.status} ${r.text.slice(0, 300)}`).toBe(200);
  return r.json;
}

/** Name-only sign-in ({ name } or { email }); `who` holds the new session when it worked. */
export async function signInRaw(body: { name?: string; email?: string }) {
  const r = await fetch(`${BASE}/auth/dev`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const text = await r.text();
  const cookie = r.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .find((c) => c.startsWith("lit_session="));
  let user: User | null = null;
  try {
    user = JSON.parse(text).user ?? null;
  } catch {}
  return { status: r.status, text, who: r.status === 200 && cookie && user ? ({ cookie, user } as Who) : null };
}

export async function signIn(body: { name?: string; email?: string }): Promise<Who> {
  const r = await signInRaw(body);
  expect(r.status, `sign-in ${JSON.stringify(body)}: ${r.text}`).toBe(200);
  expect(r.who, "a session cookie and the user").toBeTruthy();
  return r.who!;
}
