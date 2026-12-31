// Trash: deleting a trashed page for good, and the retention job that does it for pages that
// stayed in Trash longer than the retention time (30 days by default).
import { cleanOrphanUploads } from "./uploadCleanup.ts";
import { afterCommit, q, tx } from "./pg.ts";
import { emit } from "./events.ts";

const DAY = 24 * 60 * 60_000;

const nonNegative = (raw: string | undefined, def: number) => {
  if (raw === undefined || raw.trim() === "") return def;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : def;
};

/** Days a page stays in Trash before it is deleted for good. 0: kept until someone deletes it. */
export const TRASH_RETENTION_DAYS = nonNegative(process.env.TRASH_RETENTION_DAYS, 30);
/** The same in milliseconds. TRASH_RETENTION_MS overrides it (tests: no waiting 30 days). */
export const TRASH_RETENTION_MS = nonNegative(process.env.TRASH_RETENTION_MS, TRASH_RETENTION_DAYS * DAY);
/** How often the job looks for expired pages. TRASH_SWEEP_MS overrides it (tests). */
const SWEEP_MS = Math.max(200, nonNegative(process.env.TRASH_SWEEP_MS, 60 * 60_000));
/** Trashed pages deleted per transaction (each takes its sub-pages along). */
const BATCH = 100;

type Gone = { id: string; workspace_id: string; database_id: string | null };

/** Tell clients about pages that are gone for good: sidebars, trash lists and open databases reload. */
function announce(rows: Gone[]) {
  afterCommit(() => {
    for (const ws of new Set(rows.map((r) => r.workspace_id))) emit({ type: "tree", workspaceId: ws });
    for (const db of new Set(rows.map((r) => r.database_id).filter((d): d is string => !!d))) emit({ type: "database", id: db });
  });
}

/** Permanently delete only trashed pages, with their descendants. File retention runs separately. */
export async function deleteTrashedPages(workspaceId: string, ids: string[]): Promise<string[]> {
  const rows = await q.all<Gone>(
    `DELETE FROM pages WHERE workspace_id = $1 AND id = ANY($2::text[]) AND deleted_at IS NOT NULL
     RETURNING id, workspace_id, database_id`,
    [workspaceId, ids],
  );
  if (rows.length) announce(rows);
  return rows.map(row => row.id);
}

/**
 * Delete pages that have been in Trash longer than the retention time. Safe with several
 * servers: one sweeps at a time (an advisory lock that others skip instead of waiting for), in
 * short transactions, and a page someone is restoring right now (its row is locked) is left
 * for the next round. Returns how many trashed pages were deleted (sub-pages not counted).
 */
export async function sweepTrash(now = Date.now()): Promise<number> {
  if (!TRASH_RETENTION_MS) return 0;
  const cutoff = now - TRASH_RETENTION_MS;
  let total = 0;
  for (;;) {
    const n = await tx(async () => {
      const mine = await q.value<boolean>("SELECT pg_try_advisory_xact_lock(hashtextextended('trash-sweep', 0))");
      if (!mine) return 0; // another server is at it
      // The outer condition is checked again on each row as it is deleted: a page restored
      // between the pick and the delete stays.
      const rows = await q.all<Gone>(
        `DELETE FROM pages WHERE id IN (
           SELECT id FROM pages WHERE deleted_at IS NOT NULL AND deleted_at < $1
           ORDER BY deleted_at LIMIT $2 FOR UPDATE SKIP LOCKED
         ) AND deleted_at IS NOT NULL AND deleted_at < $1
         RETURNING id, workspace_id, database_id`,
        [cutoff, BATCH],
      );
      if (rows.length) announce(rows);
      return rows.length;
    });
    total += n;
    if (n < BATCH) return total;
  }
}

let timer: ReturnType<typeof setInterval> | null = null;

/** Start the retention job of this server process (once). */
export function startTrashSweeper(busy: () => boolean) {
  if (timer) return;
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      const pages = await sweepTrash();
      if (pages) console.log(`[trash] deleted ${pages} pages past the retention time`);
      await q.run("DELETE FROM property_archives WHERE created_at < $1", [Date.now() - 30 * DAY]);
      // Upload lifetimes are independent of automatic Trash deletion.
      const files = await cleanOrphanUploads(Date.now(), busy);
      if (files) console.log(`[storage] retired ${files} unreferenced uploads`);
    } catch (e) {
      console.error("[trash] cleanup failed:", (e as Error).message);
    } finally {
      running = false;
    }
  };
  timer = setInterval(run, SWEEP_MS);
  timer.unref();
  setTimeout(run, Math.min(SWEEP_MS, 30_000)).unref();
}
