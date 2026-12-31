// Postgres for the e2e tests: every test server gets a throwaway database of its own.
//
// E2E_DATABASE_URL is an admin connection: a role that may CREATE and DROP DATABASE (by
// default the local test container below). Each server's database lives on that same
// Postgres server and is named after the server's HTTP port, literacy_e2e_<port>, so runs
// on other ports (E2E_PORT) never share data. Specs reset a database where they wipe the
// server's data folder, and keep it where a server restarts on the same data.
import pg from "pg";

export const DEFAULT_ADMIN_URL = "postgres://literacy:literacy@127.0.0.1:54329/literacy";

/** The admin connection: E2E_DATABASE_URL, else the local test container. */
export function adminUrl(): string {
  return process.env.E2E_DATABASE_URL || DEFAULT_ADMIN_URL;
}

// Plain lowercase names only: they go into SQL as quoted identifiers.
const NAME_RE = /^[a-z_][a-z0-9_]{0,62}$/;
function checkName(name: string) {
  if (!NAME_RE.test(name)) throw new Error(`Not a safe database name: ${JSON.stringify(name)}`);
  return name;
}

/** Connection URL of database `name` on the admin URL's server (same user, password and options). */
export function dbUrl(name: string, admin = adminUrl()): string {
  const u = new URL(admin);
  u.pathname = `/${checkName(name)}`;
  return u.toString();
}

/** Name of the database of the test server that listens on `port`. */
export const e2eDbName = (port: number) => `literacy_e2e_${port}`;

/** DATABASE_URL for the test server that listens on `port`. */
export const e2eDbUrl = (port: number, admin = adminUrl()) => dbUrl(e2eDbName(port), admin);

async function connected<T>(url: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

// CREATE DATABASE fails with object_in_use (55006) while another session uses the template
// database; that only lasts a moment, so try again.
async function retryInUse<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      if ((e as { code?: string }).code !== "55006" || attempt >= 10) throw e;
      await new Promise((r) => setTimeout(r, 200 * attempt));
    }
  }
}

/** Drop database `name` (ending any session still connected to it) and create it empty. */
export async function resetDatabase(name: string, admin = adminUrl()) {
  checkName(name);
  await connected(admin, async (c) => {
    await c.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await retryInUse(() => c.query(`CREATE DATABASE "${name}"`));
  });
}

/** Drop database `name` if it exists, ending any session still connected to it. */
export async function dropDatabase(name: string, admin = adminUrl()) {
  checkName(name);
  await connected(admin, (c) => c.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`));
}

/** Run `fn` with a client connected to database `name`; the connection closes afterwards. */
export function withDb<T>(name: string, fn: (c: pg.Client) => Promise<T>, admin = adminUrl()): Promise<T> {
  return connected(dbUrl(name, admin), fn);
}

/** The rows of one query on database `name` (placeholders are $1, $2, ...). */
export async function query<T = Record<string, unknown>>(name: string, sql: string, params: unknown[] = []): Promise<T[]> {
  return withDb(name, async (c) => (await c.query(sql, params)).rows as T[]);
}
