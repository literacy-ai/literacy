import { bulkPages } from "./bulkPages.ts";
import { Router, type Request, type Response } from "express";
import { deleteTrashedPages, TRASH_RETENTION_MS } from "./trash.ts";
import { lowSpace, receiveUpload, uploadSpaceMessage } from "./uploadSpace.ts";
import multer from "multer";
import { originalFilename } from "./storage.ts";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  accessMany,
  atLeast,
  atomic,
  descendants,
  effectivePermissions,
  keepInheritedAccess,
  isWithin,
  getChildren,
  getPage,
  getUsers,
  getWorkspace,
  insertPage,
  isMember,
  listUsers,
  loadChains,
  lock,
  lockLiveParent,
  lockMembers,
  lockPermissions,
  movePositions,
  newId,
  pageAccess,
  pageWorkspace,
  ParentGone,
  placementChanged,
  q,
  recordUpload,
  rowToPage,
  setLastWorkspace,
  trashTree,
  treeAndAccess,
  tx,
  updatePage,
  UPLOAD_DIR,
  type Chains,
  type PageRow,
} from "./db.ts";
import {
  LOCKED,
  OTHER_WORKSPACE,
  canDelete,
  forbiddenMessage,
  guardDestination,
  guardPage,
  guardTopLevel,
  guardUnlocked,
  lockedMessage,
  pageFor,
} from "./guard.ts";
import { pauseBlankPage, refreshAccess, refreshLock, refreshPages } from "./collab.ts";
import { emit } from "./events.ts";
import { contentStored, copyDoc, indexPage, loadYDoc, pageBlocks } from "./content.ts";
import { AgentError, createSubpage, initializeBody, exportMarkdown, isBlankDocument } from "./features/agent/live.ts";
import { exportWorkspace } from "./features/export.ts";
import { createDefaultDatabase, duplicateTree, sameWorkspaceRelations, saveSchema, schemaOf, taskDatabaseSchema, WiderAudience } from "./features/databases.ts";
import { recentPages } from "./features/search.ts";
import { getUserSettings } from "./features/settings.ts";
import { canCreateWorkspace, canDeleteWorkspace } from "./accessPolicy.ts";
import { options } from "./serverOptions.ts";
import { workspaceSummaries } from "./features/workspaces.ts";
import type { DatabaseSchema, Page, PropertyDef, DatabaseView, User } from "../shared/types.ts";
import { stampReminders } from "../shared/reminders.ts";

export const pagesRouter = Router();
pagesRouter.post("/export", exportWorkspace);
// Register before /pages/:id/move and /pages/:id/restore.
pagesRouter.post("/pages/bulk/:action", bulkPages);

async function visible(id: string, userId: string): Promise<Page | null> {
  return (await pageFor(id, userId))?.page ?? null;
}

function crumb(p: { id: string; title: string; icon: string | null; kind: string }) {
  return { id: p.id, title: p.title, icon: p.icon, kind: p.kind };
}

/** Whether a page has sub-pages (in the trash or not). */
async function hasChildren(id: string) {
  return !!(await q.value("SELECT 1 FROM pages WHERE parent_id = $1 LIMIT 1", [id]));
}

/** Property values are an object (id -> value); anything else would corrupt the stored values. */
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const PROPS_NOT_OBJECT = "props must be an object";
const PARENT_GONE = "Parent not found";

/** Breadcrumb of a loaded page, without ancestors the user cannot see (see visibleAncestors in guard.ts). */
function visibleChain(chains: Chains, id: string) {
  const chain = chains.chain(id).slice(0, -1);
  let start = chain.length;
  for (let i = chain.length - 1; i >= 0; i--) {
    if (!chains.access(chain[i].id)) break;
    start = i;
  }
  return chain.slice(start);
}

/**
 * The user's favorites in one workspace (each workspace has its own, like its sidebar).
 * `access`: a resolver for the workspace when the caller has one (bootstrap), else one batched check.
 */
async function favorites(userId: string, workspaceId: string, tree?: { access: (id: string) => unknown; known: (id: string) => boolean }) {
  const rows = await q.all<{ id: string; title: string; icon: string | null; kind: string }>(
    `SELECT p.id, p.title, p.icon, p.kind FROM favorites f JOIN pages p ON p.id = f.page_id
     WHERE f.user_id = $1 AND p.workspace_id = $2 AND p.deleted_at IS NULL ORDER BY f.position, f.page_id`,
    [userId, workspaceId],
  );
  // A favorite can become invisible later (moved into someone's private page). The tree's
  // resolver answers for sidebar pages; database rows (and anything it does not know) are checked here.
  const rest = rows.filter((r) => !tree?.known(r.id)).map((r) => r.id);
  const other = rest.length ? await accessMany(rest, userId) : new Map<string, unknown>();
  return rows.filter((r) => (tree?.known(r.id) ? tree.access(r.id) : other.get(r.id)));
}

/** The people of a workspace as the viewer may see them (guests do not get other people's emails). */
async function usersFor(userId: string, workspaceId: string, role: string | null): Promise<User[]> {
  const users = await listUsers(workspaceId);
  if (role === "owner" || role === "member") return users;
  return users.map((u) => (u.id === userId ? u : { ...u, email: "" }));
}

// Starter pages for the first workspace are added by workspaceReady (features/workspaces.ts)
// before any request reaches here, whether the web app or an agent uses it first.
pagesRouter.get("/bootstrap", async (req, res) => {
  const u = req.user!;
  const ws = req.workspaceId!;
  // Everything at once: a handful of queries in parallel, whatever the size of the workspace.
  const [{ tree, access, known, role }, workspace, workspaces, settings, recent] = await Promise.all([
    treeAndAccess(u.id, ws),
    getWorkspace(ws),
    workspaceSummaries(u.id),
    req.authVia === "session" ? getUserSettings(u.id) : {},
    recentPages(u.id, 5, ws),
    // A background refresh can finish after an explicit switch, even if the
    // browser canceled the request. Only remember deliberate navigation.
    req.authVia === "session" && req.query.refresh !== "1" ? setLastWorkspace(u.id, ws) : null,
  ]);
  const [users, favs] = await Promise.all([
    usersFor(u.id, ws, role),
    favorites(u.id, ws, { access, known }),
  ]);
  res.json({
    user: u,
    users,
    tree,
    favorites: favs,
    role: role ?? "guest",
    workspace,
    workspaces: workspaces.filter((w) => req.authVia === "session" || w.id === ws),
    invites: options.invites,
    uploads: options.uploads,
    canCreateWorkspace: req.authVia === "session" && canCreateWorkspace(u.email),
    canDeleteWorkspace: req.authVia === "session" && role === "owner" && canDeleteWorkspace(ws),
    // The sidebar's section order and its five recent pages come along, so it draws complete and
    // in the user's order the first time (no section jumping in a moment later).
    settings,
    recent,
  });
});

pagesRouter.get("/tree", async (req, res) => res.json((await treeAndAccess(req.user!.id, req.workspaceId!)).tree));
pagesRouter.get("/users", async (req, res) => {
  const ws = req.workspaceId!;
  const role = await q.value<string>("SELECT role FROM workspace_members WHERE workspace_id = $1 AND user_id = $2", [ws, req.user!.id]);
  res.json(await usersFor(req.user!.id, ws, role));
});

/**
 * Opening a page: the page, breadcrumbs, backlinks, favorite flag and database schema in one
 * round trip: three queries at once (the page with its favorite flag and schema; its backlinks;
 * the access check for the page, its ancestors and every backlink together).
 * No visit is recorded here: the app reloads pages it already shows (events, prefetching on
 * hover), and those are not visits. Opening a page records one through POST /api/recent.
 */
pagesRouter.get("/pages/:id", async (req, res) => {
  const id = typeof req.params.id === "string" ? req.params.id : "";
  const userId = req.user!.id;
  type Row = PageRow & { fav: boolean; schema_page: string | null; properties: PropertyDef[] | null; views: DatabaseView[] | null; tasks: unknown };
  const [row, links, chains] = await Promise.all([
    q.maybe<Row>(
      `SELECT p.*, EXISTS (SELECT 1 FROM favorites f WHERE f.user_id = $2 AND f.page_id = p.id) AS fav,
         d.page_id AS schema_page, d.properties, d.views, d.tasks
       FROM pages p LEFT JOIN databases d ON d.page_id = CASE WHEN p.kind = 'database' THEN p.id ELSE p.database_id END
       WHERE p.id = $1`,
      [id, userId],
    ),
    backlinkIds(id),
    loadChains(userId, BACKLINK_CHAINS, [id]),
  ]);
  if (!row) return res.status(404).json({ error: "Not found" });
  const page = rowToPage(row);
  const level = chains.access(id);
  if (!level) return res.status(404).json({ error: "Not found" });
  // Breadcrumbs stop at parents the user cannot see (a page shared on its own).
  const ancestors = visibleChain(chains, id).map(crumb);
  // A much-linked page has a thousand backlinks: the count and the first few come along, the
  // rest on request (GET /pages/:id/backlinks).
  const backlinks = visibleBacklinks(links, chains);
  // A row shared on its own needs property definitions to render, but
  // the parent database's saved filters, view names and sorts stay private.
  const database: DatabaseSchema | null =
    row.schema_page && (page.kind === "database" || page.databaseId)
      ? schemaOf(row.schema_page, row.properties ?? [], chains.access(row.schema_page) ? row.views ?? [] : [], row.tasks)
      : null;
  res.json({
    page,
    ancestors,
    backlinks: backlinks.slice(0, BACKLINKS_SHOWN),
    backlinkCount: backlinks.length,
    isFavorite: row.fav,
    database,
    access: level,
  });
});

/** Backlinks sent with a page; the page header asks for the rest when the list is opened. */
const BACKLINKS_SHOWN = 20;

/** Pages that link to this one, most recently edited first. */
function backlinkIds(pageId: string) {
  return q.values<string>(
    `SELECT p.id FROM links l JOIN pages p ON p.id = l.source_id
     WHERE l.target_id = $1 AND p.deleted_at IS NULL ORDER BY p.updated_at DESC, p.id`,
    [pageId],
  );
}

/** For loadChains: the page ($2) and every page linking to it. */
const BACKLINK_CHAINS = `SELECT $2::text AS id
  UNION SELECT p.id FROM links l JOIN pages p ON p.id = l.source_id WHERE l.target_id = $2 AND p.deleted_at IS NULL`;

/**
 * The backlinks the user can open. Access for all of them comes from one loadChains query (any
 * workspace), not page by page. Never leaks the titles of pages the user cannot open; a
 * backlink added between the two reads is left out.
 */
function visibleBacklinks(ids: string[], chains: Chains) {
  return ids.filter((b) => chains.nodes.has(b) && chains.access(b)).map((b) => crumb(chains.nodes.get(b)!));
}

pagesRouter.get("/pages/:id/backlinks", async (req, res) => {
  const id = typeof req.params.id === "string" ? req.params.id : "";
  const [hit, ids, chains] = await Promise.all([pageFor(id, req.user!.id), backlinkIds(id), loadChains(req.user!.id, BACKLINK_CHAINS, [id])]);
  if (!hit) return res.status(404).json({ error: "Not found" });
  res.json(visibleBacklinks(ids, chains));
});

/** The signed-in user's access level on a page (editors use it to pick edit, comment or read-only mode). */
pagesRouter.get("/pages/:id/access", async (req, res) => {
  const hit = await pageFor(req.params.id, req.user!.id);
  if (!hit) return res.status(404).json({ error: "Not found" });
  res.json({ level: hit.level });
});

/** Mentions may link across workspaces. Restored tabs must still belong to this workspace. */
pagesRouter.post("/pages/info", async (req, res) => {
  const ids: string[] = Array.isArray(req.body?.ids) ? req.body.ids.slice(0, 500).filter((x: unknown) => typeof x === "string") : [];
  const chains = await loadChains(req.user!.id, ids);
  const local = req.body?.workspaceOnly === true;
  const out: Record<string, { title: string; icon: string | null; exists: boolean }> = {};
  for (const id of ids) {
    const p = chains.nodes.get(id);
    out[id] = p && !p.deletedAt && chains.access(id) &&
      (!local || (p.workspaceId === req.workspaceId && !chains.chain(id).some(a => a.deletedAt)))
      ? { title: p.title, icon: p.icon, exists: true }
      : { title: "Deleted page", icon: null, exists: false };
  }
  res.json(out);
});

type PageInput = {
  title?: string; icon?: string | null; isPrivate?: boolean; templateId?: string;
  kind?: Page["kind"]; isTemplate?: boolean; props?: Page["props"]; position?: number;
  asSubpage?: boolean; linkAt?: string;
  /** kind "database": a ready task database (Status, Assignee, Due; Tasks switched on). */
  tasks?: boolean;
};

async function createRecord(req: Request, parent: Page | null, b: PageInput,
  initial?: { cover?: Page["cover"]; properties?: PropertyDef[] }) {
  const u = req.user!;
  const parentId = parent?.id ?? null;
  const databaseId = parent?.kind === "database" ? parent.id : null;
  if (b.templateId) {
    const tpl = await visible(b.templateId, u.id);
    // A template is used only in its own workspace: no content crosses workspaces.
    if (!tpl?.isTemplate || tpl.workspaceId !== (parent?.workspaceId ?? req.workspaceId)) throw new AgentError(404, "Template not found");
    return duplicateTree(tpl.id, parentId, u.id, {
      ...(initial?.cover ? { cover: initial.cover } : {}),
      isPrivate: parentId ? false : !!b.isPrivate,
      title: b.title || tpl.title,
      props: stampReminders({ ...(isObject(tpl.props) ? tpl.props : {}), ...(b.props ?? {}) }, null, u.id),
      databaseId,
    });
  }
  // The page, its schema (a database) and its search entry together, or nothing.
  const create = async () => {
    const page = await insertPage(
      {
        workspaceId: req.workspaceId,
        parentId,
        kind: b.kind === "database" ? "database" : "page",
        databaseId,
        title: b.title ?? "",
        cover: initial?.cover ?? null,
        icon: b.icon ?? null,
        props: stampReminders({ ...(b.props ?? {}) }, null, u.id),
        isTemplate: !!b.isTemplate,
        isPrivate: parentId ? false : !!b.isPrivate,
        position: typeof b.position === "number" ? b.position : undefined,
      },
      u.id,
      { index: true },
    );
    if (page.kind === "database" && b.tasks === true && !initial?.properties) await saveSchema(taskDatabaseSchema(page.id));
    else if (page.kind === "database") {
      if (initial?.properties) await sameWorkspaceRelations(page, [], initial.properties, u.id);
      await createDefaultDatabase(page.id, initial?.properties);
    }
    return page;
  };
  return b.asSubpage && parent
    ? await createSubpage(parent, u, create, typeof b.linkAt === "string" ? b.linkAt : undefined)
    : await tx(create);
}

async function announceCreated(page: Page, template: boolean) {
  const databaseId = page.databaseId;
  // Database rows are not in the sidebar tree: a new row (or row template) only changes its
  // database. Agents add rows one by one, and a tree event per row made every open client
  // reload the whole sidebar and its open page once per row.
  if (databaseId) {
    // A template copy can bring sub-pages along, and those are in the tree.
    if (template && (await hasChildren(page.id))) emit({ type: "tree", workspaceId: page.workspaceId });
    // Clients insert the new row (or template) into their cached database.
    emit({ type: "rows", databaseId, rows: [page] });
  } else emit({ type: "tree", workspaceId: page.workspaceId });
}

// Agent calls have the same auth, workspace and option middleware as POST /pages.
// Store each batch, including template copies and initial bodies, before making
// any of its pages visible to live editors or sending change events.
export async function createAgentPages(req: Request, res: Response, parentId: string | null,
  items: (PageInput & { cover?: Page["cover"]; properties?: PropertyDef[]; blocks?: any[] })[],
  prepare?: (parent: Page | null) => Promise<void>) {
  const parent = await guardDestination(res, parentId, req.user!.id, req.workspaceId);
  if (parent === false) return;
  let pages: Page[];
  try {
    pages = await tx(async () => {
      if (prepare) await prepare(parent);
      const result = [];
      for (const item of items) {
        const { cover, properties, ...input } = item;
        const page = await createRecord(req, parent, input, { cover, properties });
        if (item.blocks?.length) await initializeBody(page, req.user!, item.blocks);
        result.push(page);
      }
      return result;
    });
  } catch (e) {
    if (e instanceof ParentGone) throw new AgentError(404, PARENT_GONE);
    throw e;
  }
  for (const [i, page] of pages.entries()) {
    if (items[i].blocks?.length) await contentStored(page.id);
    await announceCreated(page, !!items[i].templateId);
  }
  return pages;
}

pagesRouter.post("/pages", async (req, res) => {
  const u = req.user!;
  const b = req.body ?? {};
  const parentId: string | null = b.parentId ?? null;
  // Sub-pages and rows need edit access to the parent; top-level pages are for members.
  const parent = await guardDestination(res, parentId, u.id, b.asSubpage ? req.workspaceId : undefined);
  if (parent === false) return;
  // A page can become a database between opening the palette and running the command.
  if (b.asSubpage) {
    if (parent?.kind !== "page") return res.status(409).json({ error: "This page can no longer contain subpages." });
    if (!guardUnlocked(res, parent)) return;
  }
  if (b.props != null && !isObject(b.props)) return res.status(400).json({ error: PROPS_NOT_OBJECT });

  let page: Page;
  try {
    page = await createRecord(req, parent, b);
  } catch (e) {
    if (e instanceof AgentError) return res.status(e.status).json({ error: e.message });
    // The parent went to the trash while this request ran: nothing was added.
    if (e instanceof ParentGone) return res.status(404).json({ error: PARENT_GONE });
    throw e;
  }
  await announceCreated(page, !!b.templateId);
  res.json(page);
});

// The new-page chooser keeps the same page, including its permissions, links and title.
// Never replace a document: check both the saved body and any edits still in memory.
pagesRouter.post("/pages/:id/database", async (req, res) => {
  const id = req.params.id;
  const ws = req.workspaceId!;
  const actor = req.user!.id;
  const conflict = { status: 409, error: "Only a new, empty page with no other editors can become a database." };
  let resume = () => {};
  try {
    const result = await tx(async () => {
      await lockMembers(ws);
      await lockPermissions(ws);
      await lock("doc", id);
      // Child inserts take FOR SHARE on this page. Wait for them, then check for children.
      const row = await q.maybe<PageRow>("SELECT * FROM pages WHERE id = $1 AND workspace_id = $2 FOR UPDATE", [id, ws]);
      const level = row && await pageAccess(id, actor);
      if (!row || !level || row.deleted_at) return { status: 404, error: "Page not found" };
      const current = rowToPage(row);
      if (!atLeast(level, "edit") || current.createdBy !== actor || (!current.parentId && !await isMember(actor, ws))) {
        return { status: 403, error: "You can't turn this page into a database." };
      }
      if (current.locked) return { status: LOCKED, error: lockedMessage(current) };
      if (current.kind !== "page" || current.databaseId || current.isTemplate || await hasChildren(id)) return conflict;
      if (!isBlankDocument(await loadYDoc(id))) return conflict;
      const release = pauseBlankPage(id, actor);
      if (!release) return conflict;
      resume = release;
      // { tasks: true }: a ready task database (a board by Status, and My tasks).
      const tasks = req.body?.tasks === true;
      const page = (await updatePage(id, { kind: "database" }, actor))!;
      let database: DatabaseSchema;
      if (tasks) await saveSchema((database = taskDatabaseSchema(id)));
      else database = await createDefaultDatabase(id);
      return { page, database };
    });
    if ("error" in result) return res.status(result.status).json({ error: result.error });
    await refreshLock(id);
    emit({ type: "page", id });
    emit({ type: "tree", workspaceId: ws });
    res.json(result);
  } finally {
    resume();
  }
});

/** Fields a client may change with PATCH. Trash state, kind and database membership are the server's. */
const CLIENT_FIELDS = ["parentId", "title", "icon", "cover", "props", "isTemplate", "isPrivate", "fullWidth", "smallText", "font", "locked", "position"];
/** What a lock protects (content is protected in collab.ts and the agent tools). */
const LOCKED_FIELDS = ["title", "icon", "cover", "props"];

// Throw inside a transaction to roll back all changes on a stale undo/redo.
class StaleHistory extends Error {}
// Revalidate after acquiring the same lock as Share. A pending move must
// never replace grants after the requester has lost full access.
async function canStillMove(page: Page, parentId: string | null, actor: string) {
  const current = await getPage(page.id);
  if (!current || current.deletedAt || current.parentId !== page.parentId || current.isPrivate !== page.isPrivate) return false;
  if (!atLeast(await pageAccess(page.id, actor), "full")) return false;
  return parentId ? atLeast(await pageAccess(parentId, actor), "edit") : isMember(actor, page.workspaceId);
}

function catchStale(error: unknown) {
  if (error instanceof StaleHistory) return "stale" as const;
  throw error;
}

/** Pages in Trash are read-only until restored. */
const IN_TRASH = "This page is in Trash. Restore it to change it.";

pagesRouter.patch("/pages/:id", async (req, res) => {
  const u = req.user!;
  const hit = await pageFor(req.params.id, u.id);
  if (!hit) return res.status(404).json({ error: "Not found" });
  const { page, level } = hit;
  if (page.deletedAt) return res.status(409).json({ error: IN_TRASH });
  const patch = Object.fromEntries(Object.entries(req.body ?? {}).filter(([k]) => CLIENT_FIELDS.includes(k))) as Partial<Page>;
  if (patch.parentId === undefined || patch.parentId === page.parentId) delete patch.parentId;
  const moving = patch.parentId !== undefined;
  // Making a top-level page private or public is sharing; moving changes who can see it: full access.
  if (patch.isPrivate !== undefined && typeof patch.isPrivate !== "boolean") return res.status(400).json({ error: "Invalid privacy setting" });
  if (!moving && (page.parentId || (patch.isPrivate === false && !page.isPrivate))) delete patch.isPrivate;
  const sharing = moving || patch.isPrivate !== undefined;
  // Locking and unlocking a page also needs full access.
  const locking = patch.locked !== undefined && !!patch.locked !== page.locked;
  const need = sharing || locking ? "full" : "edit";
  if (!atLeast(level, need)) return res.status(403).json({ error: forbiddenMessage(level, need) });
  // A locked page keeps its title, icon, cover and values until it is unlocked (unlocking in the same request is fine).
  const lockedAfter = patch.locked === undefined ? page.locked : !!patch.locked;
  if (page.locked && lockedAfter && LOCKED_FIELDS.some((k) => k in patch)) return res.status(LOCKED).json({ error: lockedMessage(page) });
  if (patch.props !== undefined && !isObject(patch.props)) return res.status(400).json({ error: PROPS_NOT_OBJECT });
  if (moving) {
    const to = patch.parentId ?? null;
    if (to && (to === page.id || (await descendants(page.id)).includes(to))) {
      return res.status(400).json({ error: "Cannot move a page into itself" });
    }
    const dest = await guardDestination(res, to, u.id, page.workspaceId);
    if (dest === false) return;
    if (to) patch.isPrivate = false;
  }
  const result = await tx(async () => {
    if (sharing) {
      await lockPermissions(page.workspaceId!);
      if (!await canStillMove(page, moving ? patch.parentId ?? null : page.parentId, u.id)) return "stale" as const;
    }
    // A replay may change only fields that still have the values this user
    // wrote. Check under the row lock so a concurrent update cannot slip in.
    const expected = req.body?.expected;
    let current: Page | undefined;
    if (isObject(expected)) {
      const row = await q.maybe<PageRow>("SELECT * FROM pages WHERE id = $1 FOR UPDATE", [page.id]);
      if (!row || row.deleted_at) return "stale" as const;
      current = rowToPage(row);
      if ("databaseId" in expected && current.databaseId !== expected.databaseId) return "stale" as const;
      for (const key of Object.keys(patch) as (keyof Page)[]) {
        if (key === "props") {
          if (!isObject(expected.props)) return "stale" as const;
          for (const id of Object.keys(patch.props!)) {
            if (!isDeepStrictEqual(current.props[id] ?? null, expected.props[id] ?? null)) return "stale" as const;
          }
        } else if (current[key] !== expected[key]) return "stale" as const;
      }
    }
    // Again under the lock (every move takes it): two moves at once could otherwise make two
    // pages each other's parent.
    if (moving && patch.parentId && (await isWithin(patch.parentId, page.id))) return null;
    // A fresh copy each attempt: a retried transaction starts again from the request.
    const changes: Partial<Page> = { ...patch };
    if (moving) {
      // The new parent must still be live (a trash of it waits for this, or this sees it trashed).
      const dest = patch.parentId ? await lockLiveParent(patch.parentId) : null;
      if (patch.parentId && !dest) return "gone" as const;
      // A page is a database row exactly when its parent is a database (as in /move).
      changes.databaseId = dest?.kind === "database" ? dest.id : null;
    }
    // Property values merge with what is stored now (not what this request read), so two
    // people editing different properties of the same page at once both keep their change.
    if (patch.props) {
      const cur = current?.props ?? await q.value<Page["props"]>("SELECT props FROM pages WHERE id = $1 FOR UPDATE", [page.id]);
      // Reminders on Date values: checked, and whose they are decided here (shared/reminders.ts).
      changes.props = { ...(isObject(cur) ? cur : {}), ...stampReminders({ ...patch.props }, isObject(cur) ? cur : null, u.id) };
    }
    const updated = (await updatePage(page.id, changes, u.id))!;
    if (sharing) await placementChanged(page, updated, u.id);
    // The search entry's title (pages never indexed yet get a full entry below).
    const indexed = patch.title === undefined || (await q.run("UPDATE search SET title = left($1, 10000) WHERE page_id = $2", [updated.title, page.id])) > 0;
    return Object.assign(updated, { indexed });
  });
  if (!result) return res.status(400).json({ error: "Cannot move a page into itself" });
  if (result === "stale") return res.status(409).json({ error: "The page changed since this edit" });
  if (result === "gone") return res.status(404).json({ error: PARENT_GONE });
  const { indexed, ...updated } = result;
  if (!indexed && !updated.deletedAt) await indexPage(page.id);
  if (sharing) await refreshAccess(page.id);
  else if (locking) await refreshLock(page.id);
  emit({ type: "page", id: page.id });
  // Database rows are not in the sidebar tree: their edits need no tree refresh.
  // The tree also carries how a page looks (cover, font...), so the app can draw it before its details arrive.
  const treeChange = ["title", "icon", "parentId", "position", "isPrivate", "isTemplate", "cover", "locked", "font", "fullWidth", "smallText"].some(
    (k) => k in patch,
  );
  if (treeChange && !(updated.databaseId && page.databaseId)) emit({ type: "tree", workspaceId: page.workspaceId });
  if (updated.databaseId && updated.databaseId === page.databaseId && updated.parentId === page.parentId) {
    // A row edited in place: clients patch it into their cached database, no refetch.
    emit({ type: "rows", databaseId: updated.databaseId, rows: [updated] });
  } else {
    // Moved into, out of or between databases: both sides refetch.
    if (page.databaseId) emit({ type: "database", id: page.databaseId });
    if (updated.databaseId && updated.databaseId !== page.databaseId) emit({ type: "database", id: updated.databaseId });
  }
  res.json(updated);
});

/**
 * Move page (sidebar drag and drop, "Move to"). Body: { parentId, isPrivate?, and one of
 * beforeId (put it just before that sibling), afterId (just after it), index (among siblings) }.
 * Without any of them the page goes last. beforeId/afterId are preferred: the client does not
 * see every sibling (templates, other users' private pages), so its indexes can be off.
 */
pagesRouter.post("/pages/:id/move", async (req, res) => {
  const u = req.user!;
  const hit = await pageFor(req.params.id, u.id);
  if (!hit) return res.status(404).json({ error: "Not found" });
  const { page, level } = hit;
  if (page.deletedAt) return res.status(409).json({ error: IN_TRASH });
  const parentId: string | null = req.body?.parentId ?? null;
  if (parentId && (parentId === page.id || (await descendants(page.id)).includes(parentId))) {
    return res.status(400).json({ error: "Cannot move a page into itself" });
  }
  // Reordering among the same siblings is an edit. Moving elsewhere (or between Private and
  // Workspace) changes who can see the page: that needs full access, and edit access where it goes.
  if (req.body?.isPrivate !== undefined && typeof req.body.isPrivate !== "boolean") return res.status(400).json({ error: "Invalid privacy setting" });
  const isPrivate = parentId ? false : req.body?.isPrivate ?? page.isPrivate;
  // Shared roots also have is_private=true. Explicitly moving one to Private
  // changes its audience even when its parent and stored flag stay the same.
  const relocating = parentId !== page.parentId || (!parentId && (isPrivate !== page.isPrivate ||
    (req.body?.isPrivate === true && req.body?.history !== "replay")));
  const need = relocating ? "full" : "edit";
  if (!atLeast(level, need)) return res.status(403).json({ error: forbiddenMessage(level, need) });
  if (!parentId && relocating && !(await guardTopLevel(res, u.id, page.workspaceId))) return;
  const parent = parentId ? await guardPage(res, parentId, u.id, relocating ? "edit" : "view", "Parent not found") : null;
  if (parentId && !parent) return;
  if (parent?.deletedAt) return res.status(404).json({ error: "Parent not found" });
  // Moving a page into another workspace is not supported.
  if (parent && parent.workspaceId !== page.workspaceId) return res.status(400).json({ error: OTHER_WORKSPACE });
  const { beforeId, afterId } = req.body ?? {};
  const replay = req.body?.history === "replay";
  const history = replay || req.body?.history === "record";
  const moved = await tx(async () => {
    // Moves and new pages under the same parent take turns, so each gets its own position.
    if (relocating) {
      await lockPermissions(page.workspaceId!);
      if (!await canStillMove(page, parentId, u.id)) return "stale" as const;
    }
    await lock("position", parentId ?? `top:${page.workspaceId}`);
    // Again under the lock (every move to another parent takes it): two moves at once could
    // otherwise make two pages each other's parent.
    if (parentId && relocating && (await isWithin(parentId, page.id))) return null;
    // The parent must still be live: a trash of it waits for this move, or this move sees it trashed.
    const dest = parentId ? await lockLiveParent(parentId) : null;
    if (parentId && !dest) return "gone" as const;
    if (replay) {
      const live = await q.maybe<PageRow>("SELECT * FROM pages WHERE id = $1 FOR UPDATE", [page.id]);
      if (!live || live.deleted_at || live.parent_id !== page.parentId || live.is_private !== page.isPrivate
        || live.parent_id !== req.body.expectedParent || live.is_private !== req.body.expectedPrivate) return "stale" as const;
    }
    // A move can change general access or permissions inherited from a parent.
    // Only the UI requests this comparison. Never send the grants to the client.
    const access = history && relocating ? await effectivePermissions(page.id) : null;
    const children = await getChildren(parentId, false, page.workspaceId);
    const siblings = children.filter((p) => p.id !== page.id && !p.databaseId);
    let index = siblings.length;
    const at = (id: unknown) => siblings.findIndex((p) => p.id === id);
    if (beforeId && at(beforeId) >= 0) index = at(beforeId);
    else if (afterId && at(afterId) >= 0) index = at(afterId) + 1;
    else if (req.body?.index !== undefined) index = Math.max(0, Math.min(siblings.length, Number(req.body.index) || 0));
    const positions = await movePositions(children, siblings[index - 1], siblings[index], [page]);
    if (!positions) throw new StaleHistory();
    const [position] = positions;
    const moved = (await updatePage(page.id, relocating
      ? { parentId, position, databaseId: dest?.kind === "database" ? dest.id : null, isPrivate }
      : { position }, u.id))!;
    const clearedUnlink = relocating && await placementChanged(page, moved, u.id);
    if (!access) return { ...moved, undoable: history ? true : undefined };
    const afterMove = await effectivePermissions(page.id);
    const undoable = !clearedUnlink && access.size === afterMove.size && [...access].every(([key, grant]) => afterMove.get(key)?.level === grant.level);
    if (replay && !undoable) throw new StaleHistory();
    return { ...moved, undoable };
  }).catch(catchStale);
  if (!moved) return res.status(400).json({ error: "Cannot move a page into itself" });
  if (moved === "stale") return res.status(409).json({ error: "Page location or access changed" });
  if (moved === "gone") return res.status(404).json({ error: PARENT_GONE });
  if (relocating) await refreshAccess(page.id);
  emit({ type: "tree", workspaceId: page.workspaceId });
  emit({ type: "page", id: page.id });
  if (page.databaseId) emit({ type: "database", id: page.databaseId });
  if (parent?.kind === "database") emit({ type: "database", id: parent.id });
  res.json(moved);
});

/**
 * A copy's title: "Title (1)", or one past the highest number among its live siblings
 * ("Title (3)" when "Title (2)" is there). An untitled page's copy stays untitled.
 */
async function copyTitle(page: Page) {
  if (!page.title) return "";
  const prefix = `${page.title} (`;
  const rows = await q.all<{ title: string }>(
    `SELECT title FROM pages
     WHERE parent_id IS NOT DISTINCT FROM $1 AND workspace_id = $2 AND deleted_at IS NULL AND starts_with(title, $3)`,
    [page.parentId, page.workspaceId, prefix],
  );
  let n = 0;
  for (const { title } of rows) {
    const m = /^(\d+)\)$/.exec(title.slice(prefix.length));
    if (m) n = Math.max(n, Number(m[1]));
  }
  return `${page.title} (${n + 1})`;
}

pagesRouter.post("/databases/:dbId/rows/:id/duplicate", async (req, res) => {
  const u = req.user!;
  const page = await visible(req.params.id, u.id);
  if (!page || page.databaseId !== req.params.dbId || page.parentId !== req.params.dbId) return res.status(404).json({ error: "Not found" });
  if ((await guardDestination(res, page.parentId, u.id, page.workspaceId)) === false) return;
  let copy: Page;
  try {
    copy = await tx(async () => {
      // Copies, moves and new pages under one parent take turns: two copies made at once get
      // different numbers and positions.
      await lock("position", req.params.dbId);
      // Directly under the original: halfway to the sibling that follows it.
      const next = (
        await q.maybe<{ position: number | null }>(
          `SELECT min(position) AS position FROM pages
           WHERE parent_id IS NOT DISTINCT FROM $1 AND workspace_id = $2 AND deleted_at IS NULL AND position > $3`,
          [page.parentId, page.workspaceId, page.position],
        )
      )?.position;
      return duplicateTree(page.id, page.parentId, u.id, {
        title: await copyTitle(page),
        position: next == null ? page.position + 1 : (page.position + Number(next)) / 2,
        isTemplate: page.isTemplate,
      }, true);
    });
  } catch (e) {
    // The parent went to the trash while this request ran: nothing was copied.
    if (e instanceof ParentGone) return res.status(404).json({ error: PARENT_GONE });
    // A row (or a sub-page of it) shared more narrowly than its database: a copy would widen that.
    if (e instanceof WiderAudience) return res.status(403).json({ error: "This row is shared more narrowly than its database, so a copy would change who can access it." });
    throw e;
  }
  // A copied row without sub-pages changes only its database (rows are not in the tree).
  if (await hasChildren(copy.id)) emit({ type: "tree", workspaceId: copy.workspaceId });
  emit({ type: "database", id: req.params.dbId });
  res.json(copy);
});

// ---- trash

pagesRouter.delete("/pages/:id", async (req, res) => {
  const u = req.user!;
  const hit = await pageFor(req.params.id, u.id);
  if (!hit) return res.status(404).json({ error: "Not found" });
  const { page, level } = hit;
  if (!canDelete(page, level)) return res.status(403).json({ error: forbiddenMessage(level, "full") });
  const now = Date.now();
  const result = await tx(async () => {
    // Also what is added or moved under it meanwhile (see trashTree).
    const ids = await trashTree(page.id, now);
    const expected = req.body?.afterRestore;
    if (isObject(expected)) {
      if (!Number.isSafeInteger(expected.count) || !Number.isSafeInteger(expected.at)) throw new StaleHistory();
      // trashTree now holds the affected rows locked. Roll back if a page
      // was added, removed or edited since the restore we are taking back.
      const unchanged = await q.value<boolean>(
        "SELECT count(*) = $3 AND max(updated_at) <= $4 FROM pages WHERE id = ANY($1::text[]) AND deleted_at = $2",
        [ids, now, expected.count, expected.at],
      );
      if (!unchanged) throw new StaleHistory();
    }
    return { trashed: await getPage(page.id), count: ids.length, ids };
  }).catch(catchStale);
  if (result === "stale") return res.status(409).json({ error: "The restored page or its children changed" });
  const { trashed, count, ids } = result;
  // Open editors of the trashed pages turn read-only: a page in Trash can't be changed.
  await refreshPages(ids);
  // A row without sub-pages is not in the tree: the "rows" event below is enough.
  if (!page.databaseId || count > 1) emit({ type: "tree", workspaceId: page.workspaceId });
  emit({ type: "page", id: page.id });
  // The row with deletedAt set: clients remove it from their cached database.
  if (page.databaseId && trashed) emit({ type: "rows", databaseId: page.databaseId, rows: [trashed] });
  res.json({ ok: true, deletedAt: req.body?.history && trashed?.deletedAt === now ? now : undefined });
});

pagesRouter.get("/trash", async (req, res) => {
  const ws = req.workspaceId!;
  const userId = req.user!.id;
  const rows = await q.all<PageRow>(
    `SELECT p.* FROM pages p LEFT JOIN pages parent ON parent.id = p.parent_id
     WHERE p.workspace_id = $1 AND p.deleted_at IS NOT NULL
       AND (parent.id IS NULL OR parent.deleted_at IS NULL OR parent.deleted_at <> p.deleted_at)
     ORDER BY p.deleted_at DESC, p.id`,
    [ws],
  );
  if (!rows.length) return res.json([]);
  // Only what the user could restore or delete: full access (or edit access to a database row).
  // One access check (with every ancestor, for the paths) covers the whole list.
  const chains = await loadChains(userId, rows.map((r) => r.id));
  const pages = rows.map(rowToPage).filter((p) => canDelete(p, chains.access(p.id)));
  // Who last edited each page (the "Last edited by" filter). Only people of this workspace's pages.
  const editors = await getUsers(pages.map((p) => p.updatedBy ?? ""));
  const out = pages.map((p) => {
    const chain = visibleChain(chains, p.id);
    const by = p.updatedBy ? editors.get(p.updatedBy) : null;
    return {
      ...crumb(p),
      deletedAt: p.deletedAt,
      path: chain.map((a) => a.title || "Untitled").join(" / "),
      // The pages it is in, outermost first (the "In" filter), as far as the user may see them.
      ancestors: chain.map((a) => ({ id: a.id, title: a.title, icon: a.icon, kind: a.kind })),
      updatedBy: by ? { id: by.id, name: by.name, avatar: by.avatar, color: by.color } : null,
    };
  });
  res.json(out);
});

// Confirm a snapshot of the list, never a blanket delete. A page trashed while
// the dialog is open stays in Trash. A restore or permission change cancels the batch.
pagesRouter.post("/trash/empty", async (req, res) => {
  if (req.authVia !== "session") return res.status(403).json({ error: "Sign in to empty Trash" });
  const items = req.body?.items;
  if (!Array.isArray(items) || !items.length || !items.every(i => typeof i?.id === "string" && i.id && Number.isSafeInteger(i.deletedAt))) {
    return res.status(400).json({ error: "Choose items from Trash" });
  }
  const expected = new Map<string, number>(items.map(i => [i.id, i.deletedAt]));
  const ws = req.workspaceId!;
  const deleted = await tx(async () => {
    await lockPermissions(ws);
    // A cascading delete can also remove a separately trashed sub-page. Check
    // every descendant, including those grouped under a parent in the panel.
    const rows = await q.all<Pick<PageRow, "id" | "parent_id" | "database_id" | "deleted_at">>(
      `WITH RECURSIVE targets(id) AS (
         SELECT id FROM pages WHERE workspace_id = $1 AND id = ANY($2::text[]) AND deleted_at IS NOT NULL
         UNION
         SELECT p.id FROM pages p JOIN targets t ON p.parent_id = t.id WHERE p.workspace_id = $1
       )
       SELECT id, parent_id, database_id, deleted_at FROM pages
       WHERE workspace_id = $1 AND id IN (SELECT id FROM targets) ORDER BY id FOR UPDATE`,
      [ws, [...expected.keys()]],
    );
    const stamps = new Map(rows.map(r => [r.id, r.deleted_at]));
    for (const [id, stamp] of expected) if (stamps.get(id) !== stamp) return null;
    const ids = [...stamps.keys()];
    const levels = await accessMany(ids, req.user!.id);
    for (const r of rows) {
      if (!r.deleted_at || !canDelete({ databaseId: r.database_id }, levels.get(r.id) ?? null)) return null;
      if (!expected.has(r.id) && (!r.parent_id || stamps.get(r.parent_id) !== r.deleted_at)) return null;
    }
    return deleteTrashedPages(ws, ids);
  });
  if (!deleted) return res.status(409).json({ error: "Trash or your access changed. Review the list and try again." });
  res.json({ deleted });
});

/** How long pages stay in Trash (the panel's footer). days 0: until someone deletes them. */
pagesRouter.get("/trash/retention", (_req, res) => {
  res.json({ days: TRASH_RETENTION_MS ? Math.max(1, Math.round(TRASH_RETENTION_MS / 86_400_000)) : 0 });
});

pagesRouter.post("/pages/:id/restore", async (req, res) => {
  const hit = await pageFor(req.params.id, req.user!.id);
  const page = hit?.page;
  if (!hit || !page || !page.deletedAt) return res.status(404).json({ error: "Not found" });
  if (!canDelete(page, hit.level)) return res.status(403).json({ error: forbiddenMessage(hit.level, "full") });
  const stamp = page.deletedAt;
  const at = Date.now();
  const result = await tx(async () => {
    // A live parent is locked first: trashing it waits for this restore (and takes these pages
    // along), or this restore sees it trashed.
    const parentLive = page.parentId ? await lockLiveParent(page.parentId) : null;
    if (req.body?.expectedDeletedAt !== undefined) {
      // An undo may restore only this deletion, at its original location.
      if (stamp !== req.body.expectedDeletedAt || (page.parentId && !parentLive)) return null;
      if (stamp !== await q.value("SELECT deleted_at FROM pages WHERE id = $1 FOR UPDATE", [page.id])) return null;
    }
    // If the parent is still in the trash, restore to the top level. That moves the page out of
    // its parent, so it takes what a move there takes: full access, and membership (not a guest).
    const toTop = !!page.parentId && !parentLive;
    if (toTop && (!atLeast(hit.level, "full") || !(await isMember(req.user!.id, page.workspaceId!)))) return "forbidden" as const;
    const ids = [page.id, ...(await descendants(page.id))];
    const count = await q.run("UPDATE pages SET deleted_at = NULL WHERE id = ANY($1::text[]) AND deleted_at = $2", [ids, stamp]);
    if (!toTop) return { ids, toTop, count };
    await lockPermissions(page.workspaceId!);
    // It keeps its audience: the access it inherited becomes its own, at the same levels.
    const inherited = await effectivePermissions(page.id);
    const general = inherited.get(`workspace:${page.workspaceId}`);
    const isPrivate = !general || general.level === "none";
    await updatePage(page.id, { parentId: null, databaseId: null, isPrivate }, req.user!.id);
    await keepInheritedAccess(page.id, inherited);
    return { ids, toTop, count };
  });
  if (result === "forbidden") return res.status(403).json({ error: "Its parent is in Trash. Restore the parent, or ask someone with full access to restore this page." });
  if (!result) return res.status(409).json({ error: "The deletion or its parent changed" });
  const { ids, toTop, count } = result;
  if (toTop) await refreshAccess(page.id);
  else await refreshPages(ids);
  // Search entries come back (titles and text as they are now).
  for (const id of ids) await indexPage(id);
  // A row restored into its database, without sub-pages, does not change the tree.
  if (!page.databaseId || toTop || ids.length > 1) emit({ type: "tree", workspaceId: page.workspaceId });
  if (page.databaseId) emit({ type: "database", id: page.databaseId });
  const restored = await getPage(page.id);
  res.json(req.body?.history && !toTop && count ? { ...restored, afterRestore: { at, count } } : restored);
});

pagesRouter.delete("/pages/:id/permanent", async (req, res) => {
  const hit = await pageFor(req.params.id, req.user!.id);
  const page = hit?.page;
  if (!hit || !page || !page.deletedAt) return res.status(404).json({ error: "Not in trash" });
  if (!canDelete(page, hit.level)) return res.status(403).json({ error: forbiddenMessage(hit.level, "full") });
  // Only while it is still in the trash: someone may have restored it since it was read.
  const gone = await deleteTrashedPages(page.workspaceId!, [page.id]);
  if (!gone.length) return res.status(404).json({ error: "Not in trash" });
  res.json({ ok: true });
});

// ---- favorites

pagesRouter.post("/favorites/:id", async (req, res) => {
  const u = req.user!;
  if (!(await visible(req.params.id, u.id))) return res.status(404).end();
  // One person's favorites are added one at a time, so each goes last with its own position.
  await tx(async () => {
    await lock("favorites", u.id);
    await q.run(
      `INSERT INTO favorites (user_id, page_id, position)
       SELECT $1, $2, COALESCE(MAX(position), 0) + 1 FROM favorites WHERE user_id = $1
       ON CONFLICT (user_id, page_id) DO NOTHING`,
      [u.id, req.params.id],
    );
  });
  emit({ type: "favorites", userId: u.id });
  res.json(await favorites(u.id, req.workspaceId!));
});

// Move one of the caller's shortcuts without moving the page or changing another workspace.
pagesRouter.patch("/favorites/:id", async (req, res) => {
  const user = req.user!.id;
  const { target, after } = req.body ?? {};
  if (typeof target !== "string" || typeof after !== "boolean" || target === req.params.id) return res.status(400).end();
  const moved = await tx(async () => {
    await lock("favorites", user);
    const ids = (await favorites(user, req.workspaceId!)).map((f) => f.id);
    if (!ids.includes(req.params.id) || !ids.includes(target)) return false;
    ids.splice(ids.indexOf(req.params.id), 1);
    ids.splice(ids.indexOf(target) + Number(after), 0, req.params.id);
    await q.run(
      `UPDATE favorites f SET position = t.pos
       FROM unnest($2::text[]) WITH ORDINALITY AS t(id, pos)
       WHERE f.user_id = $1 AND f.page_id = t.id AND f.position <> t.pos`,
      [user, ids],
    );
    return true;
  });
  if (!moved) return res.status(404).end();
  emit({ type: "favorites", userId: user });
  res.json({ ok: true });
});

pagesRouter.delete("/favorites/:id", async (req, res) => {
  const u = req.user!;
  await q.run(
    "DELETE FROM favorites f USING pages p WHERE f.user_id = $1 AND f.page_id = $2 AND p.id = f.page_id AND p.workspace_id = $3",
    [u.id, req.params.id, req.workspaceId],
  );
  emit({ type: "favorites", userId: u.id });
  res.json(await favorites(u.id, req.workspaceId!));
});

pagesRouter.get("/favorites", async (req, res) => res.json(await favorites(req.user!.id, req.workspaceId!)));

// ---- templates

pagesRouter.get("/templates", async (req, res) => {
  const rows = await q.all<PageRow>(
    // Code point order, as SQLite sorted (not the database's language rules).
    `SELECT * FROM pages WHERE workspace_id = $1 AND is_template AND deleted_at IS NULL ORDER BY title COLLATE "C", id`,
    [req.workspaceId!],
  );
  const levels = await accessMany(rows.map((r) => r.id), req.user!.id);
  res.json(
    rows
      .map(rowToPage)
      .filter((p) => levels.get(p.id))
      .map((p) => ({ ...crumb(p), databaseId: p.databaseId })),
  );
});

// ---- export

const rfc5987 = (s: string) => encodeURIComponent(s).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

pagesRouter.get("/pages/:id/markdown", async (req, res) => {
  const page = await visible(req.params.id, req.user!.id);
  if (!page) return res.status(404).end();
  // Mentions and sub-pages show titles only where the reader has access (as in the agent export).
  const md = await exportMarkdown(await pageBlocks(page.id), req.user!.id);
  const name = (page.title || "Untitled").replace(/[\\/:*?"<>|\x00-\x1f]/g, "-").trim() || "Untitled";
  const ascii = name.replace(/[^\x20-\x7e]/g, "_");
  res.setHeader("Content-Type", "text/markdown; charset=utf-8");
  // Plain filename for old clients, RFC 5987 filename* so spaces and non-Latin titles survive.
  res.setHeader("Content-Disposition", `attachment; filename="${ascii}.md"; filename*=UTF-8''${rfc5987(name)}.md`);
  res.send(`# ${page.title || "Untitled"}\n\n${md}`);
});

/** Force re-processing of a page's content (search index, links). */
pagesRouter.post("/pages/:id/reindex", async (req, res) => {
  const page = await visible(req.params.id, req.user!.id);
  if (!page) return res.status(404).end();
  await contentStored(page.id);
  res.json({ ok: true });
});

// ---- uploads

const maxFileSize = 50 * 1024 * 1024;
const upload = multer({
  defParamCharset: "utf8",
  storage: multer.diskStorage({
    destination: UPLOAD_DIR,
    filename: (_req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase();
      cb(null, newId() + (/^\.[a-z0-9_-]{1,32}$/.test(ext) ? ext : ""));
    },
  }),
  limits: { fileSize: maxFileSize },
}).single("file");

/**
 * Uploads for a page (?pageId=) need edit access to it. Without a page, only members may
 * upload, so a guest with view access cannot store files.
 */
async function guardUpload(req: import("express").Request, res: import("express").Response, next: import("express").NextFunction) {
  const pageId = typeof req.query.pageId === "string" && req.query.pageId ? req.query.pageId : null;
  if (pageId) {
    const page = await guardPage(res, pageId, req.user!.id, "edit");
    if (page && guardUnlocked(res, page)) next();
  } else if (await isMember(req.user!.id, req.workspaceId!)) next();
  else res.status(403).json({ error: "Guests can only upload files into a page they can edit." });
}

pagesRouter.post("/uploads", guardUpload, async (req, res) => {
  try {
    await receiveUpload(req, res, upload, UPLOAD_DIR, maxFileSize);
  } catch (e) {
    if (lowSpace(e)) return res.status(507).json({ error: uploadSpaceMessage });
    throw e;
  }
  if (!req.file) return res.status(400).json({ error: "No file" });
  // The file belongs to the page's workspace (or the current one): only its people can open it.
  const pageId = typeof req.query.pageId === "string" && req.query.pageId ? req.query.pageId : null;
  const workspaceId = (pageId && (await pageWorkspace(pageId))) || req.workspaceId!;
  await recordUpload(req.file.filename, workspaceId, pageId, req.user!.id, originalFilename(req.file.originalname),
    req.file.mimetype?.length <= 255 ? req.file.mimetype : null);
  res.json({ url: `/uploads/${req.file.filename}` });
});
