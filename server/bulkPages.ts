// One sidebar gesture is one transaction and one undo entry. Inverses are ordinary
// untrusted requests: check access and the expected state again on every replay.
import type { Request, Response } from "express";
import { z } from "zod";
import { currentPageId } from "../shared/pageUrl.ts";
import type { Page } from "../shared/types.ts";
import { hasPendingEdits, refreshAccess, refreshPages } from "./collab.ts";
import { blocksToLinks, blocksToText, indexPage, setLinks, setPageBlocks } from "./content.ts";
import {
  accessMany, atLeast, descendants, effectivePermissions, getChildren, insertPage, isMember,
  loadChains, lock, lockLiveParent, lockPermissions, movePositions, newId, placementChanged, q, rowToPage,
  trashTree, tx, updatePage, type Chains, type PageRow,
} from "./db.ts";
import { pagesFit, WORKSPACE_FULL } from "./serverOptions.ts";
import { emit } from "./events.ts";
import { PUBLIC_URL } from "./features/agent/common.ts";
import { readBlocks } from "./features/agent/live.ts";
import { canDelete } from "./guard.ts";

const id = z.string().min(1).max(256);
const ids = z.array(id).min(1).max(500);
const position = z.number().min(-Number.MAX_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER);
const place = z.object({ parentId: id.nullable(), isPrivate: z.boolean(), position });
const request = z.discriminatedUnion("action", [
  z.object({ action: z.literal("move"), ids,
    parentId: id.nullable().optional(), isPrivate: z.boolean().optional(), beforeId: id.optional(), afterId: id.optional(),
    replay: z.array(z.object({ from: place, to: place })).max(500).optional(),
  }),
  z.object({ action: z.literal("duplicate"), ids }),
  z.object({ action: z.literal("trash"), ids, afterRestore: z.object({ at: z.int(), count: z.int() }).optional() }),
  z.object({ action: z.literal("restore"), ids, expectedDeletedAt: z.int().optional() }),
  z.object({ action: z.literal("favorite"), ids, on: z.boolean(), positions: z.array(position).max(500).optional() }),
]);
type Action = z.infer<typeof request>;
type Selection = { actor: string; ws: string; pages: Page[]; chains: Chains };
type Result = { ids: string[]; undo?: { action: Action["action"]; body: Record<string, unknown> } };

class BulkError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}
function invalid(): never { throw new BulkError(400, "Invalid page selection or destination."); }
function missing(): never { throw new BulkError(404, "A page is no longer available."); }
function denied(): never { throw new BulkError(403, "You don't have permission to do this for every page."); }
function stale(): never { throw new BulkError(409, "The pages changed. Refresh and try again."); }

export async function bulkPages(req: Request, res: Response) {
  const parsed = request.safeParse({ ...req.body, action: req.params.action });
  if (!parsed.success) return res.status(400).json({ error: "Choose between 1 and 500 pages and a valid action." });
  const action = parsed.data;
  const ws = req.workspaceId!;
  const actor = req.user!.id;
  try {
    const { result, refresh, trashed } = await tx(async () => {
      await lockPermissions(ws);
      const ids = [...new Set(action.ids)];
      const rows = await q.all<PageRow>(
        "SELECT * FROM pages WHERE workspace_id = $1 AND id = ANY($2::text[]) ORDER BY id FOR UPDATE", [ws, ids],
      );
      if (rows.length !== ids.length) missing();
      const byId = new Map(rows.map(r => [r.id, rowToPage(r)]));
      const chains = await loadChains(actor, ids);
      const pages = [];
      for (const id of ids) {
        const page = byId.get(id)!;
        const level = chains.access(id);
        if (!level) missing();
        if (!!page.deletedAt !== (action.action === "restore")) stale();
        if (action.action === "move" && page.databaseId) invalid();
        if (action.action === "move" && !atLeast(level, "edit")) denied();
        if ((action.action === "trash" || action.action === "restore") && !canDelete(page, level)) denied();
        // Keep the client's visible order. An ancestor already carries its whole subtree.
        if (action.action !== "favorite" && chains.chain(id).some(p => p.id !== id && byId.has(p.id))) continue;
        pages.push(page);
      }
      const selection = { actor, ws, pages, chains };
      const refresh: string[] = [];
      // Pages that went to Trash or came back: their open editors turn read-only or writable.
      const trashed: string[] = [];
      let result: Result;
      switch (action.action) {
        case "favorite": result = await favorite(selection, action); break;
        case "move": result = await move(selection, action, refresh); break;
        case "duplicate": result = await duplicate(selection); break;
        case "trash": case "restore": result = await trash(selection, action, trashed); break;
      }
      if (action.action !== "favorite") emit({ type: "tree", workspaceId: ws });
      return { result, refresh, trashed };
    });
    for (const id of refresh) await refreshAccess(id);
    await refreshPages(trashed);
    res.json(result);
  } catch (error) {
    if (!(error instanceof BulkError)) throw error;
    res.status(error.status).json({ error: error.message });
  }
}

async function favorite({ actor, ws, pages }: Selection, action: Extract<Action, { action: "favorite" }>): Promise<Result> {
  await lock("favorites", actor);
  const rows = await q.all<{ id: string; position: number }>(
    `SELECT f.page_id AS id, f.position FROM favorites f JOIN pages p ON p.id = f.page_id
     WHERE f.user_id = $1 AND p.workspace_id = $2 FOR UPDATE OF f`, [actor, ws],
  );
  const old = new Map(rows.map(r => [r.id, r.position]));
  const ids = pages.map(p => p.id).filter(id => old.has(id) !== action.on);
  // A mixed selection changes only the missing favorites. Undo leaves the others alone.
  const replay = action.positions;
  if (replay && (ids.length !== action.ids.length || ids.length !== replay.length)) stale();
  if (!ids.length) return { ids };
  const last = rows.reduce((n, r) => Math.max(n, r.position), 0);
  const positions = ids.map((id, i) => action.on ? replay?.[i] ?? last + i + 1 : old.get(id)!);
  if (action.on) {
    if (replay && new Set([...old.values(), ...positions]).size !== new Set(old.values()).size + positions.length) stale();
    await q.run(`INSERT INTO favorites (user_id, page_id, position)
      SELECT $1, * FROM unnest($2::text[], $3::float8[])`, [actor, ids, positions]);
  } else {
    if (replay?.some((p, i) => p !== positions[i])) stale();
    await q.run("DELETE FROM favorites WHERE user_id = $1 AND page_id = ANY($2::text[])", [actor, ids]);
  }
  emit({ type: "favorites", userId: actor });
  return { ids, undo: { action: "favorite", body: { ids, on: !action.on, positions } } };
}

const placement = ({ parentId, isPrivate, position }: Page) => ({ parentId, isPrivate, position });

async function move({ actor, ws, pages, chains }: Selection, action: Extract<Action, { action: "move" }>, refresh: string[]): Promise<Result> {
  const ids = pages.map(p => p.id);
  const moving = new Set(ids);
  const { parentId, beforeId, afterId, replay } = action;
  if (replay && (replay.length !== ids.length || action.ids.length !== ids.length)) stale();
  if (replay && (beforeId || afterId || parentId !== undefined || action.isPrivate !== undefined)) invalid();
  const parents = new Map<string | null, Page | null>();
  for (const id of new Set(replay ? replay.map(r => r.to.parentId) : [parentId])) {
    if (id === undefined) invalid();
    await lock("position", id ?? `top:${ws}`);
    const parent = id ? await lockLiveParent(id) : null;
    if (id && parent?.workspaceId !== ws) missing();
    parents.set(id, parent);
  }
  const destinations = await loadChains(actor, [...parents.keys(), beforeId, afterId].filter((id): id is string => !!id));
  for (const [id, parent] of parents) {
    if (!id || !parent) continue;
    if (!destinations.access(id)) missing();
    if (parent.databaseId || parent.kind === "database") invalid();
    if (destinations.chain(id).some(p => moving.has(p.id))) invalid();
  }
  let positions: number[] = [];
  if (replay) {
    // A different window may have inserted a sibling in one of the old slots.
    for (const parent of parents.keys()) {
      const occupied = new Set((await getChildren(parent, false, ws)).filter(p => !moving.has(p.id)).map(p => p.position));
      for (const { to } of replay) {
        if (to.parentId !== parent) continue;
        if (occupied.has(to.position)) stale();
        occupied.add(to.position);
      }
    }
  } else {
    if (beforeId && afterId) invalid();
    const children = await getChildren(parentId!, false, ws);
    const siblings = children.filter(p => !moving.has(p.id) && !p.databaseId && !p.isTemplate);
    const target = beforeId ?? afterId;
    const index = target ? siblings.findIndex(p => p.id === target && p.workspaceId === ws) : siblings.length;
    if (index < 0 || (target && !destinations.access(target))) missing();
    if (target && !parentId && pages.some(p => (action.isPrivate ?? p.isPrivate) !== siblings[index].isPrivate)) invalid();
    const at = index + Number(!!afterId);
    positions = await movePositions(children, siblings[at - 1], siblings[at], pages) ?? stale();
  }
  const inverse = [];
  let undoable = true;
  for (const [i, page] of pages.entries()) {
    const expected = replay?.[i].from;
    if (expected && (page.parentId !== expected.parentId || page.isPrivate !== expected.isPrivate || page.position !== expected.position)) stale();
    const to = replay?.[i].to ?? {
      parentId: parentId!, isPrivate: parentId ? false : action.isPrivate ?? page.isPrivate, position: positions[i],
    };
    const parent = parents.get(to.parentId)!;
    const relocating = page.parentId !== to.parentId || page.isPrivate !== to.isPrivate || (!parent && action.isPrivate === true);
    if (parent && to.isPrivate) invalid();
    if (!atLeast(chains.access(page.id), relocating ? "full" : "edit")) denied();
    if (relocating && !(parent ? atLeast(destinations.access(parent.id), "edit") : await isMember(actor, ws))) denied();
    const before = relocating && await effectivePermissions(page.id);
    const moved = (await updatePage(page.id, to, actor))!;
    if (before) {
      const clearedUnlink = await placementChanged(page, moved, actor);
      const after = await effectivePermissions(page.id);
      if (clearedUnlink || before.size !== after.size || [...before].some(([key, grant]) => after.get(key)?.level !== grant.level)) {
        if (replay) stale();
        undoable = false;
      }
      refresh.push(page.id);
    }
    // Don't reveal a hidden parent in the undo payload.
    if (page.parentId && !atLeast(chains.access(page.parentId), relocating ? "edit" : "view")) undoable = false;
    if (page.parentId && chains.chain(page.id).at(-3)?.kind === "database") undoable = false;
    inverse.push({ from: placement(moved), to: placement(page) });
    emit({ type: "page", id: page.id });
  }
  return { ids, undo: undoable ? { action: "move", body: { ids, replay: inverse } } : undefined };
}

function undoCreation(ids: string[], at: number, count: number): Result["undo"] {
  return { action: "trash", body: { ids, afterRestore: { at, count } } };
}

async function trash({ actor, ws, pages }: Selection, action: Extract<Action, { action: "trash" | "restore" }>, affected: string[]): Promise<Result> {
  const ids = pages.map(page => page.id);
  const at = Date.now();
  for (const page of pages) {
    if (action.action === "trash") {
      affected.push(...await trashTree(page.id, at));
    } else {
      if (action.expectedDeletedAt !== undefined && page.deletedAt !== action.expectedDeletedAt) stale();
      if (page.parentId && (await lockLiveParent(page.parentId))?.workspaceId !== ws) stale();
      // Leave earlier, independently trashed children in the trash.
      const all = [page.id, ...await descendants(page.id)];
      affected.push(...await q.values<string>(
        "UPDATE pages SET deleted_at = NULL WHERE id = ANY($1::text[]) AND workspace_id = $2 AND deleted_at = $3 RETURNING id",
        [all, ws, page.deletedAt],
      ));
    }
    emit({ type: "page", id: page.id });
    if (page.databaseId) emit({ type: "database", id: page.databaseId });
  }
  if (action.action === "restore") {
    for (const id of affected) await indexPage(id);
    return { ids, undo: undoCreation(ids, at, affected.length) };
  }
  // trashTree holds the affected rows locked. Roll back a stale redo or undo of
  // "Duplicate" if the subtree was changed, even if only a child was edited.
  const removed = await q.all<{ id: string; updated_at: number }>(
    "SELECT id, updated_at FROM pages WHERE id = ANY($1::text[]) AND workspace_id = $2 AND deleted_at = $3",
    [affected, ws, at],
  );
  const expected = action.afterRestore;
  if (expected && (expected.count !== removed.length || removed.some(r => r.updated_at > expected.at || hasPendingEdits(r.id)))) stale();
  const visible = await accessMany(removed.map(r => r.id), actor);
  return {
    ids: removed.map(r => r.id).filter(id => visible.get(id)),
    undo: { action: "restore", body: { ids, expectedDeletedAt: at } },
  };
}

// Only rewrite typed references. Literal page ids in prose and code stay intact.
function copyReferences(value: unknown, copies: Map<string, string>, uploads: Set<string>) {
  if (!value || typeof value !== "object") return;
  for (const [key, part] of Object.entries(value)) {
    if (typeof part !== "string") copyReferences(part, copies, uploads);
    else if (key === "pageId" && copies.has(part)) Object.assign(value, { pageId: copies.get(part) });
    else if (["href", "url", "src", "image", "previewImage", "icon", "emoji", "cover"].includes(key)) {
      const local = part.startsWith(PUBLIC_URL + "/") ? part.slice(PUBLIC_URL.length) : part;
      const upload = /^\/uploads\/([^/?#]+)([?#].*)?$/.exec(local);
      if (upload) uploads.add(upload[1]);
      const path = local.split(/[?#]/, 1)[0];
      const id = currentPageId(path) ?? /^literacy:([a-z0-9]+)$/.exec(path)?.[1];
      if (id && copies.has(id)) {
        // The copy has a new title. Resolve by ID and keep the view and block anchor.
        const suffix = local.slice(path.length).replace(/([?&]peek=)([a-z0-9]+)/g, (_, prefix, peek) => prefix + (copies.get(peek) ?? peek));
        Object.assign(value, { [key]: "/p/" + copies.get(id) + suffix });
      }
    }
  }
}

async function duplicate({ actor, ws, pages, chains }: Selection): Promise<Result> {
  const roots = pages.map(p => p.id);
  for (const parent of new Set(pages.map(p => p.parentId))) {
    if (!(parent ? atLeast(chains.access(parent), "edit") : await isMember(actor, ws))) denied();
    await lock("position", parent ?? `top:${ws}`);
    if (parent && (await lockLiveParent(parent))?.workspaceId !== ws) missing();
  }
  // Take one snapshot before inserting anything, with parents before their children.
  const rows = await q.all<PageRow>(
    `WITH RECURSIVE branch(id, depth) AS (
       SELECT unnest($1::text[]), 0
       UNION ALL SELECT p.id, b.depth + 1 FROM pages p JOIN branch b ON p.parent_id = b.id
       WHERE p.workspace_id = $2 AND p.deleted_at IS NULL
     )
     SELECT p.* FROM branch b JOIN pages p ON p.id = b.id
     ORDER BY b.depth, array_position($1::text[], p.id), p.position, p.created_at, p.id LIMIT 501 FOR UPDATE OF p`, [roots, ws],
  );
  if (rows.length > 500) throw new BulkError(400, "Duplicate at most 500 pages at a time, including subpages.");
  if (!(await pagesFit(ws, rows.length))) throw new BulkError(429, WORKSPACE_FULL);
  const copies = new Map(rows.map(r => [r.id, newId()]));
  const levels = await accessMany([...copies.keys()], actor);
  for (const row of rows) {
    const src = rowToPage(row);
    if (levels.get(src.id) !== "full") denied();
    if (src.kind !== "page" || src.databaseId || Object.keys(src.props).length) {
      throw new BulkError(400, "Choose pages without databases or database rows to duplicate.");
    }
    // Rebuild the visible blocks, never copy the raw Yjs store (comments and history).
    const blocks = await readBlocks(src.id);
    const uploads = new Set<string>();
    copyReferences({ blocks, icon: src.icon, cover: src.cover }, copies, uploads);
    const root = roots.includes(src.id);
    const copy = await insertPage({
      ...src, id: copies.get(src.id), isTemplate: false,
      parentId: root ? src.parentId : copies.get(src.parentId!)!,
      title: root && src.title ? src.title + " (copy)" : src.title,
      position: root ? undefined : src.position,
    }, actor);
    // Newly inserted children inherit from the new parent. Never broaden a
    // restricted child's audience, or its readers' and editors' rights.
    const original = await effectivePermissions(src.id);
    for (const [key, grant] of await effectivePermissions(copy.id)) {
      const prev = original.get(key)?.level;
      if (grant.level !== "none" && (!prev || prev === "none" || !atLeast(prev, grant.level))) {
        throw new BulkError(403, "Duplicating these pages would change who can access them.");
      }
    }
    if (uploads.size) {
      // Reuse the same file as workspace imports. A pasted URL is never sufficient
      // to authorize the new page, even when the person duplicating can open it.
      const shared = await q.run(
        `UPDATE uploads SET import_pages = array_append(import_pages, $1)
         WHERE workspace_id = $2 AND name = ANY($3::text[]) AND page_id IS NOT NULL
           AND (page_id = $4 OR $4 = ANY(import_pages))`, [copy.id, ws, [...uploads], src.id],
      );
      if (shared !== uploads.size) throw new BulkError(403, "A linked file doesn't belong to the page being duplicated.");
    }
    if (blocks.length) await setPageBlocks(copy.id, blocks);
    await setLinks(copy.id, blocksToLinks(blocks));
    await indexPage(copy.id, await blocksToText(blocks));
  }
  const ids = roots.map(id => copies.get(id)!);
  // A private grant may give the actor full access to the original while
  // its sibling inherits only edit. Don't offer an undo they cannot perform.
  const canUndo = [...(await accessMany(ids, actor)).values()].every(level => level === "full");
  return { ids, undo: canUndo ? undoCreation(ids, Date.now(), rows.length) : undefined };
}
