// PostgreSQL access: one connection pool per server process and a few typed helpers, so
// queries stay plain SQL with $1, $2 placeholders.
//
//   q.all / q.one / q.maybe / q.value / q.values / q.run   run one statement
//   tx(async () => ...)                                    a transaction
//   lock(key)                                              a transaction-level advisory lock
//   afterCommit(fn)                                        run fn once the current transaction commits
//
// Inside tx(), every q.* call (also in functions called from it) runs on the transaction's
// connection: the transaction is carried by AsyncLocalStorage, so helpers like insertPage()
// join it without passing a client around. A nested tx() is a savepoint.
//
// Every string in query parameters is cleaned first (cleanText): no NUL characters, no lone
// surrogates. JSON passed as a ready string must be built with json() for the same reason.
import { databaseFor } from "./backups/location.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import pg from "pg";

// int8 (BIGINT: millisecond timestamps, COUNT(*)) as a JS number. Every value we store fits
// in 2^53; anything larger would be a bug, so fail loudly instead of losing precision.
pg.types.setTypeParser(pg.types.builtins.INT8, (v) => {
  const n = Number(v);
  if (!Number.isSafeInteger(n)) throw new Error(`BIGINT out of range: ${v}`);
  return n;
});

/** The database used when DATABASE_URL is not set (development only): the local container from the README. */
export const DEV_DATABASE_URL = "postgres://literacy:literacy@127.0.0.1:54329/literacy";

function databaseUrl(): string {
  const url = process.env.DATABASE_URL?.trim();
  if (url) return url;
  if (process.env.NODE_ENV === "production") {
    console.error("[db] DATABASE_URL is not set. Point it at a PostgreSQL 16+ database (see docs/deploy.md).");
    process.exit(1);
  }
  console.warn(`[db] DATABASE_URL is not set; using the local development database ${DEV_DATABASE_URL.replace(/:[^:@/]*@/, ":***@")}`);
  return DEV_DATABASE_URL;
}

const positive = (raw: string | undefined, def: number) => {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : def;
};

const STATEMENT_TIMEOUT_MS = positive(process.env.DATABASE_STATEMENT_TIMEOUT_MS, 30_000);

/** Longest setTimeout delay: a client-side limit that never fires (migrations). */
export const NO_QUERY_TIMEOUT = 2_147_483_647;

export const pool = new pg.Pool({
  connectionString: databaseFor(databaseUrl()),
  max: positive(process.env.DATABASE_POOL_MAX, 10),
  // A runaway query is cut off instead of holding a connection forever.
  statement_timeout: STATEMENT_TIMEOUT_MS,
  // The database ends a statement at statement_timeout, but only if it can still reach us. A
  // link that died without a word (a network drop, a failover) would leave the query waiting
  // forever: the client gives up a while after the database would have. Longer work (imports)
  // sets its own limit with setQueryTimeout().
  query_timeout: positive(process.env.DATABASE_QUERY_TIMEOUT_MS, STATEMENT_TIMEOUT_MS + 30_000),
  // Probes on idle sockets, so a dead link is noticed even with no query running.
  keepAlive: true,
  keepAliveInitialDelayMillis: 10_000,
  // A transaction left open by a bug ends instead of holding its locks.
  idle_in_transaction_session_timeout: 60_000,
  // Waiting for a free connection (or a new one) longer than this is an error, not a hang.
  connectionTimeoutMillis: 15_000,
  idleTimeoutMillis: 30_000,
  application_name: "literacy",
});
// An idle connection that breaks (database restart, network) must not crash the process.
pool.on("error", (e) => console.error("[db] idle connection error:", e.message));

export type Row = Record<string, any>;

// ---------------------------------------------------------------------------
// Text PostgreSQL can store. TEXT and JSONB refuse NUL characters, and JSONB refuses the \u
// escape of a lone UTF-16 surrogate (TEXT would get U+FFFD for one anyway). One NUL pasted into
// a page would otherwise fail every later save of its search text, links and notifications.

type WellFormed = { isWellFormed(): boolean; toWellFormed(): string };

/** s without NUL characters, with lone surrogates replaced by U+FFFD. */
export function cleanText(s: string): string {
  if (!s.includes("\0") && (s as unknown as WellFormed).isWellFormed()) return s;
  return (s.replaceAll("\0", "") as unknown as WellFormed).toWellFormed();
}

const isPlainObject = (v: object) => {
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};

/**
 * A value with cleanText() applied to every string in it: in arrays and plain objects (keys
 * too), however deep. Anything else (Buffers, Dates) is left as is. Returns v itself when
 * nothing needed cleaning.
 */
function cleanValue(v: unknown): unknown {
  if (typeof v === "string") return cleanText(v);
  if (v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) {
    let out: unknown[] | null = null;
    for (let i = 0; i < v.length; i++) {
      const x = cleanValue(v[i]);
      if (x !== v[i]) (out ??= v.slice())[i] = x;
    }
    return out ?? v;
  }
  if (!isPlainObject(v)) return v;
  let changed = false;
  const entries = Object.entries(v).map(([k, x]) => {
    const ck = cleanText(k);
    const cx = cleanValue(x);
    if (ck !== k || cx !== x) changed = true;
    return [ck, cx] as const;
  });
  return changed ? Object.fromEntries(entries) : v;
}

/** JSON text for a JSONB parameter: JSON.stringify(v), with the strings in v cleaned first (see cleanText). */
export function json(v: unknown): string {
  return JSON.stringify(cleanValue(v));
}

// ---------------------------------------------------------------------------
// Transactions

/** A transaction's connection. Statements on it take turns (see onConn). */
type Conn = { client: pg.PoolClient; queue: Promise<unknown>; savepoints: number; released: boolean; queryTimeout?: number };

/**
 * A transaction, or a savepoint inside one (parent set). done: committed (or released), so work
 * still running in it belongs to the parent, or uses the pool at the top. failed: rolled back,
 * so work still running in it (a Promise.all branch) must not touch the database at all.
 */
type TxState = { conn: Conn; parent: TxState | null; done: boolean; failed: boolean; after: (() => void)[] };
const txStore = new AsyncLocalStorage<TxState>();

/** The open transaction (or savepoint) of the current context, or null. Throws in one that rolled back. */
function openTx(): TxState | null {
  for (let s = txStore.getStore() ?? null; s; s = s.parent) {
    if (s.failed) throw new Error("This transaction was rolled back");
    if (!s.done) return s;
  }
  return null;
}

type Statement = { text: string; values?: unknown[]; rowMode?: "array" };

/**
 * Send a statement on a transaction's connection after the ones already sent: one connection
 * runs one statement at a time, so queries started together (Promise.all) inside a transaction
 * take turns in the order they were started.
 */
function onConn<T extends Row>(conn: Conn, config: Statement): Promise<pg.QueryResult<T>> {
  const p = conn.queue.then(() => {
    // Never on a connection already back in the pool (another request may be using it).
    if (conn.released) throw new Error("The transaction already ended");
    const c = conn.queryTimeout ? { ...config, query_timeout: conn.queryTimeout } : config;
    return conn.client.query<T>(c as pg.QueryConfig);
  });
  conn.queue = p.catch(() => {});
  return p;
}

/** Run a statement on the open transaction's connection (statements take turns), else on the pool. */
async function send<T extends Row>(config: Statement): Promise<pg.QueryResult<T>> {
  const s = openTx();
  if (config.values?.length) config = { ...config, values: config.values.map(cleanValue) };
  return s ? onConn<T>(s.conn, config) : pool.query<T>(config as pg.QueryConfig);
}

/**
 * The client-side time limit for the rest of the current transaction's statements (see the
 * pool's query_timeout), for work allowed to run longer than usual. Raise statement_timeout
 * for the transaction as well, below this.
 */
export function setQueryTimeout(ms: number) {
  const s = openTx();
  if (!s) throw new Error("setQueryTimeout() needs a transaction");
  s.conn.queryTimeout = ms;
}

/** The error node-postgres gives when a query outlives query_timeout. */
const isQueryTimeout = (e: unknown) => e instanceof Error && e.message === "Query read timeout";

/** True inside tx(). */
export function inTransaction(): boolean {
  return openTx() !== null;
}

async function run<T extends Row>(sql: string, params?: unknown[]): Promise<pg.QueryResult<T>> {
  return send<T>({ text: sql, values: params });
}

export const q = {
  /** All rows. */
  async all<T extends Row = Row>(sql: string, params?: unknown[]): Promise<T[]> {
    return (await run<T>(sql, params)).rows;
  },
  /** Exactly one row (throws when there is none). */
  async one<T extends Row = Row>(sql: string, params?: unknown[]): Promise<T> {
    const r = await run<T>(sql, params);
    if (!r.rows.length) throw new Error("Expected a row, got none");
    return r.rows[0];
  },
  /** The first row, or null. */
  async maybe<T extends Row = Row>(sql: string, params?: unknown[]): Promise<T | null> {
    return (await run<T>(sql, params)).rows[0] ?? null;
  },
  /** First column of the first row, or null. */
  async value<T = unknown>(sql: string, params?: unknown[]): Promise<T | null> {
    const r = await send({ text: sql, values: params, rowMode: "array" });
    return r.rows.length ? (r.rows[0][0] as T) : null;
  },
  /** First column of every row. */
  async values<T = unknown>(sql: string, params?: unknown[]): Promise<T[]> {
    const r = await send({ text: sql, values: params, rowMode: "array" });
    return r.rows.map((x) => x[0] as T);
  },
  /** Run a statement; returns the number of rows it touched. */
  async run(sql: string, params?: unknown[]): Promise<number> {
    return (await run(sql, params)).rowCount ?? 0;
  },
};

const SERIALIZATION_FAILURE = "40001";
const DEADLOCK = "40P01";

/**
 * Run fn in a transaction (READ COMMITTED). Commits when fn resolves, rolls back when it throws.
 * Inside another transaction it becomes a savepoint: only its own work rolls back on error.
 * A deadlock (or serialization failure) of an outermost transaction is retried a few times, so fn
 * must not have side effects outside the database before it returns; use afterCommit() for those.
 */
export async function tx<T>(fn: () => Promise<T>): Promise<T> {
  const outer = openTx();
  if (outer) {
    const conn = outer.conn;
    const name = `sp${++conn.savepoints}`;
    await onConn(conn, { text: `SAVEPOINT ${name}` });
    const inner: TxState = { conn, parent: outer, done: false, failed: false, after: [] };
    try {
      const out = await txStore.run(inner, fn);
      await onConn(conn, { text: `RELEASE SAVEPOINT ${name}` });
      inner.done = true;
      outer.after.push(...inner.after);
      return out;
    } catch (e) {
      // Its after-commit callbacks are dropped with it.
      inner.failed = true;
      await onConn(conn, { text: `ROLLBACK TO SAVEPOINT ${name}` }).catch(() => {});
      throw e;
    }
  }
  for (let attempt = 1; ; attempt++) {
    const client = await pool.connect();
    // A connection that breaks while checked out (database restart, pg_terminate_backend) emits
    // 'error' on its client, and pg-pool listens only while it is idle: without this listener
    // the process would exit. Its statements fail, and the connection is not reused.
    let broken = false;
    const onError = (e: Error) => {
      broken = true;
      console.error("[db] connection lost during a transaction:", e.message);
    };
    client.on("error", onError);
    const conn: Conn = { client, queue: Promise.resolve(), savepoints: 0, released: false };
    const state: TxState = { conn, parent: null, done: false, failed: false, after: [] };
    try {
      await client.query("BEGIN");
      const out = await txStore.run(state, fn);
      await onConn(conn, { text: "COMMIT" });
      state.done = true;
      for (const f of state.after) runAfter(f);
      return out;
    } catch (e) {
      state.failed = true;
      if (isQueryTimeout(e)) {
        // The connection still waits for that answer: it can't be used again, not even to roll
        // back. Closing it ends the transaction on the database's side.
        broken = true;
        console.error("[db] a query outlived the client-side time limit; its connection is closed");
      } else {
        await conn.queue;
        await client.query("ROLLBACK").catch(() => (broken = true));
      }
      const code = (e as { code?: string }).code;
      if ((code === DEADLOCK || code === SERIALIZATION_FAILURE) && attempt < 4) {
        await new Promise((r) => setTimeout(r, 5 * attempt + Math.random() * 20));
        continue;
      }
      throw e;
    } finally {
      conn.released = true;
      client.removeListener("error", onError);
      client.release(broken ? true : undefined);
    }
  }
}

function runAfter(f: () => void) {
  // Outside the finished transaction's context: anything f starts uses the pool.
  txStore.exit(() => {
    try {
      f();
    } catch (e) {
      console.error("[db] after-commit callback failed", e);
    }
  });
}

/**
 * Run fn after the current transaction commits. Dropped if it rolls back, also when only the
 * savepoint it was registered in rolls back. Outside a transaction: now.
 */
export function afterCommit(fn: () => void) {
  for (let s = txStore.getStore() ?? null; s; s = s.parent) {
    if (s.failed) return;
    if (!s.done) return void s.after.push(fn);
  }
  runAfter(fn);
}

/** Run fn outside any transaction of the caller (its queries use the pool). */
export function outsideTransaction<T>(fn: () => T): T {
  return txStore.exit(fn);
}

/**
 * Take a transaction-level advisory lock on a key (any string), held until the transaction ends.
 * Serializes read-then-write sequences on the same thing across requests and servers.
 */
export async function lock(...key: string[]): Promise<void> {
  if (!inTransaction()) throw new Error("lock() needs a transaction");
  await q.run("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [key.join(":")]);
}

/** Run fn in the current transaction, or in a new one when there is none (never a savepoint). */
export function atomic<T>(fn: () => Promise<T>): Promise<T> {
  return inTransaction() ? fn() : tx(fn);
}
