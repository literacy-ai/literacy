// The upload's owner is an access rule. It tells us neither whether the file
// is still in use nor whether somebody can restore it from a page's history.
import * as Y from "yjs";
import { activeSlot, selectedSlot } from "./backups/location.ts";
import { q, tx } from "./pg.ts";
import { removeUpload } from "./storage.ts";

const validName = /^[a-z0-9]{16}(\.[a-z0-9_-]{1,32})?$/;
const HOUR = 3_600_000;
const retention = Number(process.env.UPLOAD_RETENTION_MS) > 0 ? Number(process.env.UPLOAD_RETENTION_MS) : 24 * HOUR;

type Upload = {
  name: string; object_key: string | null; page_id: string | null; import_pages: string[] | null;
  created_at: number; ever_attached: boolean; unused_since: number | null;
};

// Read every source once per workspace, including Trash and historical versions.
// Keep the row identity in the same query so the final check needs no document
// contents. PostgreSQL changes the tuple location/version on every update.
const sources = [
  ["pages p", "p.id", "p::text", "p.workspace_id=$1"],
  ["databases d", "d.page_id", "d::text", "d.page_id IN (SELECT id FROM pages WHERE workspace_id=$1)"],
  ["property_archives a", "a.database_id", "a.definition::text", "a.database_id IN (SELECT id FROM pages WHERE workspace_id=$1)"],
  ["property_archive_values v", "v.row_id", "v.value::text", "v.row_id IN (SELECT id FROM pages WHERE workspace_id=$1)"],
  ["docs d", "d.page_id", "NULL", "d.page_id IN (SELECT id FROM pages WHERE workspace_id=$1)", "d.state"],
  ["snapshots s", "s.page_id", "NULL", "s.page_id IN (SELECT id FROM pages WHERE workspace_id=$1)", "s.state"],
  ["workspaces w", "NULL", "w.icon", "w.id=$1"],
  ["users u", "NULL", "u.avatar", "u.avatar IS NOT NULL AND u.id IN (SELECT user_id FROM workspace_members WHERE workspace_id=$1)"],
  ["user_settings s", "NULL", "s.data::text", "s.user_id IN (SELECT user_id FROM workspace_members WHERE workspace_id=$1)"],
  ["notifications n", "NULL", "n.meta::text", "n.workspace_id=$1"],
];
const inventory = sources.map(([table, page, text, where, state], i) => {
  const alias = table.split(" ")[1];
  return `SELECT '${i}:' || ${alias}.ctid::text || ':' || ${alias}.xmin::text AS version,
    ${page} AS page, ${text} AS body, ${state ?? "NULL::bytea"} AS state FROM ${table} WHERE ${where}`;
}).join(" UNION ALL ");

// Include the whole Yjs document (link marks, nested blocks and comment threads).
// A split text run can contain a reference that isn't contiguous on disk.
function documentText(state: Buffer) {
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, state);
    if (doc.store.pendingStructs || doc.store.pendingDs) throw new Error("Incomplete document");
    const xml = doc.getXmlFragment("document-store");
    const threads = doc.getMap("threads");
    return [state.toString("latin1"), xml.toString(), JSON.stringify(threads.toJSON())].join("\n");
  } finally {
    doc.destroy();
  }
}

async function scan(workspace: string, ids: Set<string>) {
  const versions = new Set<string>();
  const pages = new Set<string>();
  const uses = new Map<string, string | null>();
  // A cursor keeps large history blobs out of memory between batches.
  await q.run(`DECLARE upload_sources NO SCROLL CURSOR FOR ${inventory}`, [workspace]);
  for (;;) {
    const rows = await q.all<{ version: string; page: string | null; body: string | null; state: Buffer | null }>(
      "FETCH 16 FROM upload_sources");
    if (!rows.length) break;
    for (const row of rows) {
      versions.add(row.version);
      if (row.page) pages.add(row.page);
      const body = row.state ? documentText(row.state) : row.body;
      if (!body) continue;
      // Match the stable ID, independent of a suffix, query string or absolute origin.
      const text = body.replace(/%([0-9a-f]{2})/gi, (_, byte) => String.fromCharCode(parseInt(byte, 16)));
      for (const m of text.matchAll(/(uploads\/|\b)([a-z0-9]{16})(?![a-z0-9])/gi)) {
        const id = m[2];
        if (!ids.has(id)) continue;
        // A bare identifier keeps the file but cannot grant access.
        if (!uses.get(id)) uses.set(id, m[1] === "uploads/" ? row.page : null);
      }
    }
  }
  await q.run("CLOSE upload_sources");
  return { versions, pages, uses };
}

async function sweepWorkspace(workspace: string, now: number, busy: () => boolean) {
  return tx(async () => {
    if (!await q.value("SELECT pg_try_advisory_xact_lock(hashtextextended('upload-sweep:' || $1, 0))", [workspace])) return 0;
    const files = await q.all<Upload>("SELECT name,object_key,page_id,import_pages,created_at,ever_attached,unused_since FROM uploads WHERE workspace_id=$1 FOR UPDATE SKIP LOCKED", [workspace]);
    if (!files.length) return 0;
    const { versions, pages, uses } = await scan(workspace, new Set(files.map(f => f.name.split(".")[0])));
    const mark: string[] = [], keep: string[] = [], retire: string[] = [];
    const move: { name: string; page: string }[] = [];
    for (const file of files) {
      const id = file.name.split(".")[0];
      if (!validName.test(file.name)) continue;
      if (file.object_key && file.object_key !== `uploads/${activeSlot}/${file.name}`) continue;
      const gone = file.page_id && !pages.has(file.page_id);
      const successor = gone && file.import_pages?.find(p => pages.has(p));
      if (uses.has(id) || successor) {
        // A workspace avatar or settings reference can keep bytes alive,
        // but must never turn an old private attachment into a workspace file.
        const page = successor || uses.get(id);
        if (gone && page) move.push({ name: file.name, page });
        if (!file.ever_attached || file.unused_since != null) keep.push(file.name);
      } else if (!file.ever_attached && !file.page_id) {
        if (now - file.created_at >= HOUR) retire.push(file.name);
      } else if (file.unused_since == null) mark.push(file.name);
      else if (now - file.unused_since >= retention) retire.push(file.name);
    }
    if (busy()) return 0;
    if (keep.length) await q.run("UPDATE uploads SET ever_attached=true, unused_since=NULL WHERE name=ANY($1)", [keep]);
    if (mark.length) await q.run("UPDATE uploads SET unused_since=$2 WHERE name=ANY($1)", [mark, now]);
    if (!retire.length && !move.length) return 0;

    // Only fence writers for the final version check and metadata change. Never
    // hold these locks while parsing documents, touching storage or waiting on a backup.
    if (!await q.value("SELECT pg_try_advisory_xact_lock(hashtextextended('upload-capture', 0))")) return 0;
    await q.run("LOCK TABLE pages, databases, property_archives, property_archive_values, docs, snapshots, workspaces, users, user_settings, workspace_members, notifications IN SHARE MODE NOWAIT");
    const current = await q.values<string>(`SELECT version FROM (${inventory}) AS refs`, [workspace]);
    if (busy() || current.length !== versions.size || current.some(v => !versions.has(v))) return 0;
    if (move.length) await q.run(
      "UPDATE uploads u SET page_id=m.page FROM unnest($1::text[], $2::text[]) m(name,page) WHERE u.name=m.name",
      [move.map(m => m.name), move.map(m => m.page)],
    );
    if (!retire.length) return 0;
    return retireUploads(workspace, retire);
  });
}

// Called inside the same transaction as the reference check or explicit
// workspace deletion. Only workspace deletion may retire the whole set.
export function retireUploads(workspace: string, names: string[] | null) {
  return q.run(`WITH gone AS (
    DELETE FROM uploads WHERE workspace_id=$1 AND ($2::text[] IS NULL OR name=ANY($2)) RETURNING name, object_key
  ) INSERT INTO retired_uploads(name,object_key,slot) SELECT name,object_key,$3 FROM gone`, [workspace, names, activeSlot]);
}

export async function removeRetired() {
  if (selectedSlot() !== activeSlot) return;
  // Ignore old recovery slots. A failed or interrupted delete is idempotent
  // and retried on the next pass. Never walk the upload directory or bucket.
  const files = await tx(async () => {
    // A backup started before a workspace was deleted still needs its files.
    // Later backups cannot see retired rows in their upload inventory.
    if (!await q.value("SELECT pg_try_advisory_xact_lock(hashtextextended('upload-capture', 0))")) return [];
    return q.all<{ name: string; object_key: string | null }>(
      `SELECT name,object_key FROM retired_uploads r WHERE slot=$1
       AND NOT EXISTS (SELECT FROM uploads u WHERE u.name=r.name)
       AND NOT EXISTS (SELECT FROM uploads u WHERE u.object_key=r.object_key)`, [activeSlot]);
  });
  for (const file of files) {
    if (!validName.test(file.name)) continue;
    if (file.object_key && file.object_key !== `uploads/${activeSlot}/${file.name}`) continue;
    try {
      await removeUpload(file);
      await q.run("DELETE FROM retired_uploads WHERE name=$1 AND slot=$2", [file.name, activeSlot]);
    } catch {
      console.warn("[storage] Will retry retired upload removal");
    }
  }
}

export async function cleanOrphanUploads(now = Date.now(), busy = () => false) {
  if (selectedSlot() !== activeSlot || busy()) return 0;
  let count = 0;
  const workspaces = await q.values<string>("SELECT DISTINCT workspace_id FROM uploads");
  for (const workspace of workspaces) {
    try {
      count += await sweepWorkspace(workspace, now, busy);
    } catch (err) {
      // A concurrent writer owns a table lock. Leave the workspace for next time.
      if ((err as { code?: string }).code !== "55P03") console.warn("[storage] Skipped an incomplete upload scan");
    }
  }
  await removeRetired();
  return count;
}
