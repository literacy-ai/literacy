// Schema migrations: numbered SQL files in server/migrations (0001_init.sql, 0002_...), applied
// in order at startup, together in one transaction, recorded in schema_migrations. A session
// advisory lock makes servers that start at the same time take turns: the first applies what
// is missing, the others then find nothing left to do.
import fs from "node:fs";
import path from "node:path";
import { incompatibleSchema, migrationFiles, migrationsDir, supportedSchema } from "./schemaVersions.ts";
import type pg from "pg";
import { NO_QUERY_TIMEOUT, pool } from "./pg.ts";


// Any fixed number: the key of the migration lock.
const MIGRATION_LOCK = 4_217_031_337;

/** Wait until the database accepts connections (it may still be starting, e.g. in docker compose). */
async function connect(): Promise<pg.PoolClient> {
  const deadline = Date.now() + Number(process.env.DATABASE_CONNECT_TIMEOUT_MS ?? 60_000);
  for (let attempt = 1; ; attempt++) {
    try {
      return await pool.connect();
    } catch (e) {
      if (Date.now() > deadline) throw e;
      if (attempt === 1 || attempt % 10 === 0) console.warn(`[db] waiting for the database: ${(e as Error).message}`);
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}

/**
 * Apply missing migrations, then run `after` (startup fixes that must not race either) while
 * still holding the lock.
 */
export async function migrate(after?: (c: pg.PoolClient) => Promise<void>) {
  const c = await connect();
  // A connection that breaks while checked out emits 'error' on its client: without a listener
  // the process would exit with no word on why. Its statements fail instead.
  const onError = (e: Error) => console.error("[db] migration connection lost:", e.message);
  c.on("error", onError);
  try {
    // No time limit on this connection: waiting for another server's migrations, or a long
    // migration, is not a runaway query.
    await c.query("SET statement_timeout = 0");
    // Nor on the client side (see NO_QUERY_TIMEOUT).
    await c.query({ text: "SELECT pg_advisory_lock($1)", values: [MIGRATION_LOCK], query_timeout: NO_QUERY_TIMEOUT } as pg.QueryConfig);
    try {
      await c.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
        version TEXT PRIMARY KEY,
        applied_at BIGINT NOT NULL
      )`);
      const done = new Set((await c.query("SELECT version FROM schema_migrations")).rows.map((r) => r.version as string));
      if (!supportedSchema(done)) throw new Error(incompatibleSchema);
      const pending = migrationFiles.filter(file => !done.has(file.slice(0, -4)));
      if (pending.length) {
        // Leave the previous app a usable database if any later step fails.
        await c.query("BEGIN");
        let current;
        try {
          for (const file of pending) {
            current = file;
            const sql = fs.readFileSync(path.join(migrationsDir, file), "utf8");
            await c.query({ text: sql, query_timeout: NO_QUERY_TIMEOUT } as pg.QueryConfig);
            await c.query("INSERT INTO schema_migrations (version, applied_at) VALUES ($1, $2)", [file.slice(0, -4), Date.now()]);
          }
          if (after) await after(c);
          await c.query("COMMIT");
        } catch (e) {
          await c.query("ROLLBACK").catch(() => {});
          throw new Error(`Migration failed at or after ${current}: ${(e as Error).message}`);
        }
        console.log(`[db] applied ${pending.join(", ")}`);
      } else if (after) await after(c);
    } finally {
      await c.query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK]).catch(() => {});
    }
  } finally {
    c.removeListener("error", onError);
    // Closed, not returned to the pool: it has no statement timeout.
    c.release(true);
  }
}
