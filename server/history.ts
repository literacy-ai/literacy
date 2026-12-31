// Page history: periodic snapshots of each page's document, restorable.
import { Router } from "express";
import * as Y from "yjs";
import type { Hocuspocus } from "@hocuspocus/server";
import { getUsers, lock, newId, q, tx } from "./db.ts";
import { guardPage, guardUnlocked } from "./guard.ts";
import { blocksToTextLoaded, docBlocks, editor, loadDocState, pageTitles, prefetchNames } from "./content.ts";
import { AgentError, assertRevision, editAt } from "./features/agent/live.ts";
import { keepComments } from "./features/agent/commentMarks.ts";
import { DOC_FRAGMENT } from "../shared/schema.ts";

const EVERY_MS = 10 * 60_000;
const KEEP = 100;

let hocuspocus: Hocuspocus | null = null;
export function setHistoryHocuspocus(h: Hocuspocus) {
  hocuspocus = h;
}

const lastSnapshotSql = "SELECT max(created_at) FROM snapshots WHERE page_id = $1";

/**
 * Keep a version of the page: at most one every EVERY_MS (unless forced), the latest KEEP.
 * Saves of the same page take turns, so two servers (or two saves at once) never add two
 * versions inside one interval.
 */
export async function snapshot(pageId: string, state: Uint8Array, userId: string | null, force = false) {
  // Cheap check first: most saves come well inside the interval and need no lock.
  if (!force) {
    const last = await q.value<number>(lastSnapshotSql, [pageId]);
    if (last && Date.now() - last < EVERY_MS) return;
  }
  await tx(async () => {
    await lock("snapshot", pageId);
    if (!force) {
      const last = await q.value<number>(lastSnapshotSql, [pageId]);
      if (last && Date.now() - last < EVERY_MS) return;
    }
    const inserted = await q.run(
      `INSERT INTO snapshots (id, page_id, state, created_at, created_by)
       SELECT $1, $2, $3, $4, $5 WHERE EXISTS (SELECT 1 FROM pages WHERE id = $2)`,
      [newId(), pageId, Buffer.from(state.buffer, state.byteOffset, state.byteLength), Date.now(), userId],
    );
    if (!inserted) return; // the page is gone
    await q.run(
      `DELETE FROM snapshots WHERE page_id = $1 AND id NOT IN
       (SELECT id FROM snapshots WHERE page_id = $1 ORDER BY created_at DESC, id DESC LIMIT ${KEEP})`,
      [pageId],
    );
  });
}

/**
 * Keep the page as an agent left it, so history shows every agent edit. With `replace` (the
 * version this agent made a moment ago, when nobody wrote meanwhile), that version is updated
 * instead: a burst of small agent edits becomes one version, not one each, which would push
 * older versions out. Answers with the version's id. Runs in the caller's transaction.
 */
export async function keepAgentVersion(pageId: string, state: Uint8Array, userId: string, replace?: string): Promise<string | null> {
  await lock("snapshot", pageId);
  const data = Buffer.from(state.buffer, state.byteOffset, state.byteLength);
  const newest = await q.maybe<{ id: string; created_at: number }>(
    "SELECT id, created_at FROM snapshots WHERE page_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1", [pageId]);
  const now = Math.max(Date.now(), (newest?.created_at ?? 0) + 1);
  if (replace && newest?.id === replace) {
    await q.run("UPDATE snapshots SET state = $1, created_at = $2, created_by = $3 WHERE id = $4", [data, now, userId, replace]);
    return replace;
  }
  const id = newId();
  const inserted = await q.run(
    `INSERT INTO snapshots (id, page_id, state, created_at, created_by)
     SELECT $1, $2, $3, $4, $5 WHERE EXISTS (SELECT 1 FROM pages WHERE id = $2)`,
    [id, pageId, data, now, userId],
  );
  if (!inserted) return null;
  await q.run(
    `DELETE FROM snapshots WHERE page_id = $1 AND id NOT IN
     (SELECT id FROM snapshots WHERE page_id = $1 ORDER BY created_at DESC, id DESC LIMIT ${KEEP})`,
    [pageId],
  );
  return id;
}

function docFromState(state: Uint8Array) {
  const d = new Y.Doc();
  Y.applyUpdate(d, state);
  return d;
}

const bytes = (b: Buffer) => new Uint8Array(b.buffer, b.byteOffset, b.byteLength);

export const historyRouter = Router();

// Version history is for people who can edit the page.
historyRouter.get("/pages/:id/history", async (req, res) => {
  const page = await guardPage(res, req.params.id, req.user!.id, "edit");
  if (!page) return;
  const rows = await q.all<{ id: string; state: Buffer; created_at: number; created_by: string | null }>(
    "SELECT id, state, created_at, created_by FROM snapshots WHERE page_id = $1 ORDER BY created_at DESC, id DESC",
    [page.id],
  );
  const blocks = rows.map((r) => {
    try {
      return docBlocks(docFromState(bytes(r.state)));
    } catch {
      return null;
    }
  });
  // Titles of mentioned pages (as this reader may see them), names of mentioned people, and the
  // authors: loaded once for all versions.
  const all = blocks.filter(Boolean);
  const [titles, , authors] = await Promise.all([
    pageTitles(all, req.user!.id),
    prefetchNames(all),
    getUsers(rows.map((r) => r.created_by ?? "")),
  ]);
  res.json(
    rows.map((r, i) => {
      let preview = "";
      try {
        if (blocks[i]) preview = blocksToTextLoaded(blocks[i], titles).slice(0, 280);
      } catch {}
      const u = r.created_by ? authors.get(r.created_by) : null;
      const by = u ? { id: u.id, name: u.name, avatar: u.avatar, color: u.color } : null;
      return { id: r.id, createdAt: r.created_at, author: u?.name ?? null, by, preview };
    }),
  );
});

// One version's content as blocks, for the dialog's rendered preview. Mentions carry ids only:
// the reader's app shows the titles and names it may see.
historyRouter.get("/pages/:id/history/:sid", async (req, res) => {
  const page = await guardPage(res, req.params.id, req.user!.id, "edit");
  if (!page) return;
  const row = await q.maybe<{ state: Buffer; created_at: number }>(
    "SELECT state, created_at FROM snapshots WHERE id = $1 AND page_id = $2",
    [req.params.sid, page.id],
  );
  if (!row) return res.status(404).json({ error: "Version not found" });
  let blocks: unknown[] = [];
  try {
    blocks = docBlocks(docFromState(bytes(row.state)));
  } catch {}
  res.json({ id: req.params.sid, createdAt: row.created_at, blocks });
});

historyRouter.post("/pages/:id/history/:sid/restore", async (req, res) => {
  const page = await guardPage(res, req.params.id, req.user!.id, "edit");
  if (!page || !guardUnlocked(res, page)) return;
  if (page.deletedAt) return res.status(409).json({ error: "This page is in Trash. Restore it to change it." });
  const state = await q.value<Buffer>("SELECT state FROM snapshots WHERE id = $1 AND page_id = $2", [req.params.sid, page.id]);
  if (!state) return res.status(404).json({ error: "Version not found" });
  // Agents may pass the revision they read: the restore is refused if the page changed since.
  const ifRevision = req.body?.ifRevision;
  if (ifRevision !== undefined && (typeof ifRevision !== "string" || !ifRevision)) return res.status(400).json({ error: "ifRevision must be a revision from get_page." });

  try {
    // Checked before keeping a version, and again when the restore is applied.
    await assertRevision(page.id, ifRevision);

    // Keep the current version so the restore itself can be undone: the live document when it is
    // open (up to a few seconds of typing may not be stored yet), with what is stored.
    const stored = await loadDocState(page.id);
    const live = hocuspocus?.documents.get(page.id);
    const current = live ? Y.mergeUpdates(stored ? [stored, Y.encodeStateAsUpdate(live)] : [Y.encodeStateAsUpdate(live)]) : stored;
    if (current) await snapshot(page.id, current, req.user!.id, true);

    const blocks = docBlocks(docFromState(bytes(state)));
    // Through the live document, so connected editors update in place (see edit()).
    // Comments stay attached wherever their words are in the restored version.
    const revision = await editAt(page.id, req.user!, (doc) => {
      const frag = doc.getXmlFragment(DOC_FRAGMENT);
      keepComments(frag, () => {
        frag.delete(0, frag.length);
        editor.blocksToYXmlFragment(blocks, frag);
      });
    }, ifRevision);
    res.json({ ok: true, revision });
  } catch (e) {
    if (e instanceof AgentError) return res.status(e.status).json({ error: e.message });
    throw e;
  }
});
