import { allowedOnServer, autoJoinWorkspace, canCreateWorkspace, oidc } from "./accessPolicy.ts";
import { removeUpload, storeUpload } from "./storage.ts";
import { activeSlot, dataRoot, uploadsFor } from "./backups/location.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";
import { customAlphabet } from "nanoid";
import type { AccessLevel, Page, PropertyDef, TreeNode, User, WorkspaceRole } from "../shared/types.ts";
import { atomic, json, lock, q, tx, type Row } from "./pg.ts";
import { migrate } from "./migrate.ts";
import { options, pagesFit, WORKSPACE_FULL } from "./serverOptions.ts";

export { q, tx, atomic, lock, json } from "./pg.ts";

/** Uploaded files live here (the database lives in PostgreSQL, see pg.ts). */
export const DATA_DIR = dataRoot;
export const UPLOAD_DIR = uploadsFor(activeSlot);
if (activeSlot === "original") fs.mkdirSync(UPLOAD_DIR, { recursive: true });
else if (!fs.statSync(UPLOAD_DIR).isDirectory()) throw new Error("Restored uploads are missing");

export const newId = customAlphabet("0123456789abcdefghijklmnopqrstuvwxyz", 16);

// ---------------------------------------------------------------------------
// The first workspace, for optional shared onboarding.
export const DEFAULT_WORKSPACE = "default";

// The schema is ready before any other module runs a query (top-level await).
await migrate(async (c) => {
  if (autoJoinWorkspace && !(await c.query("SELECT 1 FROM workspaces WHERE id = $1", [autoJoinWorkspace])).rowCount) {
    throw new Error("AUTO_JOIN_WORKSPACE must name an existing workspace ID.");
  }
});

/**
 * The workspace a request works in. Set once per request (auth.ts). restrict: the caller is an
 * API token or OAuth grant, bound to this workspace: pages of any other workspace do not exist
 * for it, even ones its user could open in the browser.
 */
type Scope = { workspaceId: string; restrict: boolean };
const scope = new AsyncLocalStorage<Scope>();

export function inWorkspace<T>(s: Scope, fn: () => T): T {
  return scope.run(s, fn);
}

/** Leave the request's scope: checks made for other people (change events, notifications). */
export function outsideWorkspace<T>(fn: () => T): T {
  return scope.exit(fn);
}

/** The current request's workspace (the default one outside requests). */
export function currentWorkspace(): string {
  return scope.getStore()?.workspaceId ?? DEFAULT_WORKSPACE;
}

function restrictedWorkspace(): string | null {
  const s = scope.getStore();
  return s?.restrict ? s.workspaceId : null;
}

/** The workspace a page belongs to, or null when there is no such page. */
export async function pageWorkspace(id: string): Promise<string | null> {
  return q.value<string>("SELECT workspace_id FROM pages WHERE id = $1", [id]);
}

export type PageRow = {
  id: string;
  parent_id: string | null;
  kind: string;
  database_id: string | null;
  title: string;
  icon: string | null;
  cover: string | null;
  props: Record<string, any> | null;
  is_template: boolean;
  is_private: boolean;
  full_width: boolean;
  small_text: boolean;
  locked?: boolean;
  font: string;
  position: number;
  created_by: string | null;
  updated_by: string | null;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
  workspace_id?: string;
};

export function rowToPage(r: PageRow): Page {
  return {
    id: r.id,
    parentId: r.parent_id,
    kind: r.kind as Page["kind"],
    databaseId: r.database_id,
    title: r.title,
    icon: r.icon,
    cover: r.cover,
    props: r.props ?? {},
    isTemplate: !!r.is_template,
    isPrivate: !!r.is_private,
    fullWidth: !!r.full_width,
    smallText: !!r.small_text,
    locked: !!r.locked,
    font: r.font as Page["font"],
    position: r.position,
    createdBy: r.created_by,
    updatedBy: r.updated_by,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    deletedAt: r.deleted_at,
    workspaceId: r.workspace_id ?? DEFAULT_WORKSPACE,
  };
}

export async function getPage(id: string): Promise<Page | null> {
  if (typeof id !== "string" || !id) return null;
  const r = await q.maybe<PageRow>("SELECT * FROM pages WHERE id = $1", [id]);
  return r ? rowToPage(r) : null;
}

/** Many pages at once (missing ones are left out). */
export async function getPages(ids: string[]): Promise<Map<string, Page>> {
  const uniq = [...new Set(ids.filter((x) => typeof x === "string" && x))];
  if (!uniq.length) return new Map();
  const rows = await q.all<PageRow>("SELECT * FROM pages WHERE id = ANY($1::text[])", [uniq]);
  return new Map(rows.map((r) => [r.id, rowToPage(r)]));
}

/** Children in order (equal positions: oldest first, so the order never changes after an edit). */
export async function getChildren(parentId: string | null, includeDeleted = false, workspaceId = currentWorkspace()): Promise<Page[]> {
  const live = includeDeleted ? "" : "AND deleted_at IS NULL";
  const rows = parentId
    ? await q.all<PageRow>(`SELECT * FROM pages WHERE parent_id = $1 ${live} ORDER BY position, created_at, id`, [parentId])
    : await q.all<PageRow>(`SELECT * FROM pages WHERE parent_id IS NULL AND workspace_id = $1 ${live} ORDER BY position, created_at, id`, [workspaceId]);
  return rows.map(rowToPage);
}

function positionsBetween(lo: number | undefined, hi: number | undefined, count: number) {
  const start = lo ?? (hi ?? count + 1) - count - 1;
  const step = hi === undefined ? 1 : (hi - start) / (count + 1);
  const result: number[] = [];
  for (let i = 1; i <= count; i++) {
    const n = start + step * i;
    if (!Number.isFinite(n) || n <= (result.at(-1) ?? start) || (hi !== undefined && n >= hi)) return null;
    result.push(n);
  }
  return result;
}

/** Under the destination's position lock, make room for a move. A restored page can
 * share a position, and repeated midpoints can run out of floating-point precision.
 * In either case space out just the crowded range, keeping its order and edit times.
 * The caller must roll back on a concurrent change (null). */
export async function movePositions(children: Page[], left: Page | undefined, right: Page | undefined, moving: Page[]) {
  const direct = positionsBetween(left?.position, right?.position, moving.length);
  if (direct) return direct;

  const at = right ? children.indexOf(right) : children.length;
  let start = left ? children.indexOf(left) : 0;
  let end = right ? at + 1 : at;
  let positions: number[] | null;
  for (;;) {
    // Include the entire tie so a group being moved also gets distinct undo slots.
    while (start > 0 && children[start - 1].position === children[start].position) start--;
    while (end < children.length && children[end].position === children[end - 1].position) end++;
    positions = positionsBetween(children[start - 1]?.position, children[end]?.position, end - start + moving.length);
    if (positions) break;
    start = Math.max(0, start - 1);
    end = Math.min(children.length, end + 1);
  }
  const slots = positions.splice(at - start, moving.length);
  const rows = children.slice(start, end);
  const changed = await q.run(
    `UPDATE pages p SET position = s.pos FROM unnest($1::text[], $2::float8[], $3::float8[]) AS s(id, old_pos, pos)
     WHERE p.id = s.id AND p.position = s.old_pos AND p.workspace_id = $4
       AND p.parent_id IS NOT DISTINCT FROM $5 AND p.deleted_at IS NULL`,
    [rows.map(r => r.id), rows.map(r => r.position), positions, rows[0].workspaceId, rows[0].parentId],
  );
  if (changed !== rows.length) return null;
  // A multi-page selection can straddle the drop. Undo needs the re-spaced original slots.
  const originals = new Map(moving.map(p => [p.id, p]));
  rows.forEach((r, i) => {
    const page = originals.get(r.id);
    if (page) page.position = positions[i];
  });
  return slots;
}

type TreeRow = {
  sharing_unlinked: boolean;
  id: string;
  parent_id: string | null;
  deleted_at: number | null;
  database_id: string | null;
  kind: Page["kind"];
  title: string;
  icon: string | null;
  is_private: boolean;
  is_template: boolean;
  position: number;
  cover: string | null;
  locked: boolean;
  font: Page["font"];
  full_width: boolean;
  small_text: boolean;
  updated_at: number;
  updated_by: string | null;
};

/**
 * All non-row pages a user can see, for the sidebar. Database rows are excluded.
 * Visibility comes from pageAccess (sharing). Display roots (top-level pages, and
 * pages whose parent the user cannot see) carry the sidebar section they belong in.
 * Three queries, run at once, whatever the size of the workspace.
 */
export async function getTree(userId: string, workspaceId = currentWorkspace()): Promise<TreeNode[]> {
  return (await treeAndAccess(userId, workspaceId)).tree;
}

/**
 * The sidebar tree and an access resolver for the same workspace (bootstrap uses both).
 * The resolver knows the tree's pages and their ancestors, not database rows: `known(id)`
 * says whether it can answer for an id (else use accessMany).
 */
export async function treeAndAccess(userId: string, workspaceId = currentWorkspace()) {
  const only = restrictedWorkspace();
  const [all, perms, me] = await Promise.all([
    // Pages that are not database rows, plus the rows that hold such pages (a sub-page or a
    // database inside a row).
    q.all<TreeRow>(
      `SELECT id, parent_id, sharing_unlinked, deleted_at, database_id, kind, title, icon, is_private, is_template, position,
         cover, locked, font, full_width, small_text, updated_at, updated_by
       FROM pages WHERE workspace_id = $1 AND (database_id IS NULL OR id IN
         (SELECT parent_id FROM pages WHERE workspace_id = $1 AND database_id IS NULL AND parent_id IS NOT NULL))
       ORDER BY position, created_at, id`,
      [workspaceId],
    ),
    // The user's own permission rows in this workspace, and every row on its top-level pages
    // (for the sidebar sections).
    q.all<{ page_id: string; k: string; type: PrincipalType; principal: string; level: StoredLevel; top: boolean; mine: boolean }>(
      `SELECT pp.page_id, pp.principal_type || ':' || pp.principal_id AS k, pp.principal_type AS type, pp.principal_id AS principal,
         pp.level, p.parent_id IS NULL AS top, (${PRINCIPAL}) AS mine
       FROM page_permissions pp JOIN pages p ON p.id = pp.page_id
       WHERE p.workspace_id = $2 AND (p.parent_id IS NULL OR (${PRINCIPAL}))`,
      [userId, workspaceId],
    ),
    q.maybe<{ email: string; role: Role | null }>(
      `SELECT u.email, m.role FROM users u LEFT JOIN workspace_members m ON m.user_id = u.id AND m.workspace_id = $2 WHERE u.id = $1`,
      [userId, workspaceId],
    ),
  ]);
  const parents = new Map(all.map((r) => [r.id, r.sharing_unlinked ? null : r.parent_id]));
  const own = new Map<string, [string, StoredLevel][]>();
  const topRows = new Map<string, { type: PrincipalType; id: string; level: StoredLevel }[]>();
  for (const r of perms) {
    if (r.mine) {
      if (!own.has(r.page_id)) own.set(r.page_id, []);
      own.get(r.page_id)!.push([r.k, r.level]);
    }
    if (r.top && r.level !== "none") {
      if (!topRows.has(r.page_id)) topRows.set(r.page_id, []);
      topRows.get(r.page_id)!.push({ type: r.type, id: r.principal, level: r.level });
    }
  }
  const access: Resolver = !me || (only && only !== workspaceId) ? () => null : makeResolver(parents, own);
  const info = new Map(all.map((r) => [r.id, r]));
  const deletedAbove = (id: string) => {
    const seen = new Set<string>();
    for (let cur = info.get(id); cur?.parent_id && !seen.has(cur.parent_id); cur = info.get(cur.parent_id)) {
      seen.add(cur.parent_id);
      if (info.get(cur.parent_id)?.deleted_at) return true;
    }
    return false;
  };
  const rows = all.filter((r) => !r.deleted_at && !r.database_id);
  const visible = rows
    .map((r) => ({ r, level: access(r.id) }))
    .filter(({ r, level }) => level && !(r.parent_id && info.get(r.parent_id)?.deleted_at) && !deletedAbove(r.id));
  const withChildren = new Set(visible.map(({ r }) => r.parent_id).filter(Boolean));
  const member = me?.role === "owner" || me?.role === "member";
  const email = me?.email ?? "";
  // Sidebar section of a top-level page for this user: "workspace" when it is open to the
  // user's workspace, "private" when only the user has access, else "shared".
  const sectionOf = (pageId: string): "workspace" | "private" | "shared" => {
    const list = topRows.get(pageId) ?? [];
    if (member && list.some((r) => r.type === "workspace" && r.id === workspaceId)) return "workspace";
    const others = list.filter((r) => !(r.type === "user" && r.id === userId) && !(r.type === "email" && r.id === email));
    return others.length ? "shared" : "private";
  };
  const tree = visible.map(({ r, level }) => {
    const node: TreeNode = {
      id: r.id,
      parentId: r.parent_id,
      kind: r.kind,
      title: r.title,
      icon: r.icon,
      isPrivate: !!r.is_private,
      isTemplate: !!r.is_template,
      position: r.position,
      hasChildren: withChildren.has(r.id),
      level: level!,
      updatedAt: r.updated_at,
    };
    if (r.updated_by) node.updatedBy = r.updated_by;
    // What the app needs to draw a page before its details arrive (only when not the default,
    // to keep the tree small).
    if (r.cover) node.cover = r.cover;
    if (r.locked) node.locked = true;
    if (r.font && r.font !== "default") node.font = r.font;
    if (r.full_width) node.fullWidth = true;
    if (r.small_text) node.smallText = true;
    // A display root: top level, or a page shared on its own whose parent the user cannot see.
    if (!r.parent_id) node.section = sectionOf(r.id);
    else if (!access(r.parent_id)) node.section = "shared";
    return node;
  });
  return { tree, access, known: (id: string) => parents.has(id), role: me?.role ?? null };
}

/** Root-to-page chain, including the page itself (one query). */
export async function getAncestors(id: string): Promise<Page[]> {
  const rows = await q.all<PageRow & { depth: number }>(
    `WITH RECURSIVE a(id, depth) AS (
       SELECT $1::text, 0
       UNION ALL
       SELECT p.parent_id, a.depth + 1 FROM pages p JOIN a ON p.id = a.id WHERE p.parent_id IS NOT NULL AND a.depth < 500
     )
     SELECT p.*, a.depth FROM a JOIN pages p ON p.id = a.id ORDER BY a.depth DESC`,
    [id],
  );
  // A cycle (never written by the app) would repeat pages: keep the first time each appears from the page up.
  const seen = new Set<string>();
  const chain: Page[] = [];
  for (const r of [...rows].reverse()) {
    if (seen.has(r.id)) break;
    seen.add(r.id);
    chain.unshift(rowToPage(r));
  }
  return chain;
}

/** The user can open the page (any access level). Same as pageAccess(page, userId) !== null. */
export async function canSee(page: Page | string, userId: string): Promise<boolean> {
  return (await pageAccess(page, userId)) !== null;
}

export type NewPage = Partial<Omit<Page, "id" | "createdAt" | "updatedAt">> & { id?: string };

const PAGE_COLUMNS = [
  "id",
  "workspace_id",
  "parent_id",
  "kind",
  "database_id",
  "title",
  "icon",
  "cover",
  "props",
  "is_template",
  "is_private",
  "full_width",
  "small_text",
  "font",
  "position",
  "created_by",
  "updated_by",
  "created_at",
  "updated_at",
] as const;

/** The parent a page was to be added or moved under is gone or in the trash: nothing was written. */
export class ParentGone extends Error {
  constructor() {
    super("Parent not found");
  }
}

/**
 * Lock a page that something is about to be added or moved under, while it is live: trashing it
 * waits for the caller's transaction, or the caller sees it trashed. Null when it is gone or trashed.
 */
export async function lockLiveParent(id: string): Promise<Page | null> {
  const r = await q.maybe<PageRow>("SELECT * FROM pages WHERE id = $1 AND deleted_at IS NULL FOR SHARE", [id]);
  return r ? rowToPage(r) : null;
}

export class PropertyLimitError extends Error {}
/** The workspace already has as many pages as the server allows (MAX_PAGES_PER_WORKSPACE). */
export class PageLimitError extends Error {
  readonly status = 429;
}

/** Check row writes while holding a shared lock on the current schema until commit.
 * Enabling a limit takes the conflicting schema write lock and checks existing rows.
 * This also covers templates, copies and moves between databases. */
export async function checkRowLimits(databaseId: string, rows: Pick<Page, "props">[]) {
  if (!rows.some((r) => Object.keys(r.props ?? {}).length)) return;
  const defs = await q.value<PropertyDef[]>("SELECT properties FROM databases WHERE page_id = $1 FOR SHARE", [databaseId]);
  for (const prop of defs ?? []) {
    if (!prop.limitOne) continue;
    for (const row of rows) if (Object.hasOwn(row.props, prop.id)) checkSingleValue(prop, row.props[prop.id]);
  }
}

export function checkSingleValue(prop: PropertyDef, value: unknown) {
  if (value != null && (!Array.isArray(value) || value.length > 1 || value.some((id) => typeof id !== "string"))) {
    throw new PropertyLimitError(`“${prop.name}” allows only one ${prop.type === "person" ? "person" : "page"} per row.`);
  }
}

/**
 * Add a page. Its workspace: the parent's (children and rows), else p.workspaceId, else the
 * current request's workspace. Without a position it goes last among its siblings: pages
 * added under the same parent at the same time take turns, so each gets its own position.
 * A sub-page is only added while its parent is live (else ParentGone is thrown).
 */
export async function insertPage(p: NewPage, userId: string | null, opts: { index?: boolean } = {}): Promise<Page> {
  const now = Date.now();
  const id = p.id ?? newId();
  const parentId = p.parentId ?? null;
  // A sub-page is in its parent's workspace (read in the same statement); a top-level page in the given one.
  const workspaceId = p.workspaceId ?? currentWorkspace();
  if (!(await pagesFit(workspaceId))) throw new PageLimitError(WORKSPACE_FULL);
  const values = [
    id,
    workspaceId,
    parentId,
    p.kind ?? "page",
    p.databaseId ?? null,
    p.title ?? "",
    p.icon ?? null,
    p.cover ?? null,
    json(p.props ?? {}),
    !!p.isTemplate,
    !!p.isPrivate,
    !!p.fullWidth,
    !!p.smallText,
    p.font ?? "default",
    p.position ?? null,
    userId,
    userId,
    now,
    now,
  ];
  // Position: given, else last under the parent (computed in the same statement, after the lock).
  const position = parentId
    ? "COALESCE($15::float8, (SELECT MAX(position) FROM pages WHERE parent_id = $3) + 1, 1)"
    : "COALESCE($15::float8, (SELECT MAX(position) FROM pages WHERE parent_id IS NULL AND workspace_id = $2) + 1, 1)";
  const workspace = parentId ? "COALESCE(par.workspace_id, $2)" : "$2";
  const placeholders = PAGE_COLUMNS.map((c, i) => (c === "position" ? position : c === "workspace_id" ? workspace : `$${i + 1}`));
  const columns = PAGE_COLUMNS.join(", ");
  // A sub-page: its parent is read FOR SHARE while live (see lockLiveParent), so a trash of the
  // parent either waits for this insert or makes it add nothing. Don't insert an ordinary child
  // if its parent became a database since the caller read it: it would be invisible there.
  const ctes = parentId
    ? [
        "par AS (SELECT workspace_id FROM pages WHERE id = $3 AND deleted_at IS NULL AND (kind = 'page' OR $5::text IS NOT NULL) FOR SHARE)",
        `ins AS (INSERT INTO pages (${columns}) SELECT ${placeholders.join(", ")} FROM par RETURNING *)`,
      ]
    : [`ins AS (INSERT INTO pages (${columns}) VALUES (${placeholders.join(", ")}) RETURNING *)`];
  // A new top-level page: workspace pages are open to every member, private ones to their creator.
  if (!parentId && (!p.isPrivate || userId)) {
    values.push(p.isPrivate ? "user" : "workspace", p.isPrivate ? userId : workspaceId);
    ctes.push(`perm AS (
       INSERT INTO page_permissions (page_id, principal_type, principal_id, level, created_by, created_at)
       SELECT id, $20, $21, 'full', $16, $18 FROM ins
       ON CONFLICT (page_id, principal_type, principal_id) DO UPDATE SET level = EXCLUDED.level, created_by = EXCLUDED.created_by
     )`);
  }
  // Its search entry (title only: a new page has no content yet), as indexPage(id, "") writes it.
  if (opts.index) {
    ctes.push(`idx AS (
       INSERT INTO search (page_id, workspace_id, title, body) SELECT id, workspace_id, left(title, 10000), '' FROM ins WHERE deleted_at IS NULL
       ON CONFLICT (page_id) DO UPDATE SET workspace_id = EXCLUDED.workspace_id, title = EXCLUDED.title, body = EXCLUDED.body
     )`);
  }
  const sql = `WITH ${ctes.join(", ")} SELECT * FROM ins`;
  const run = async () => {
    const row = await q.maybe<PageRow>(sql, values);
    if (!row) throw new ParentGone();
    if (row.database_id && row.props) await checkRowLimits(row.database_id, [{ props: row.props }]);
    return row;
  };
  const row =
    p.position === undefined || p.position === null
      ? await atomic(async () => {
          await lock("position", parentId ?? `top:${workspaceId}`);
          return run();
        })
      : p.databaseId ? await atomic(run) : await run();
  return rowToPage(row);
}

const PATCHABLE: Record<string, string> = {
  parentId: "parent_id",
  title: "title",
  icon: "icon",
  cover: "cover",
  props: "props",
  isTemplate: "is_template",
  isPrivate: "is_private",
  fullWidth: "full_width",
  smallText: "small_text",
  locked: "locked",
  font: "font",
  position: "position",
  deletedAt: "deleted_at",
  kind: "kind",
  databaseId: "database_id",
};

/** Change a page; returns it as saved (null when it does not exist). */
export async function updatePage(id: string, patch: Partial<Page>, userId: string | null): Promise<Page | null> {
  const sets: string[] = [];
  const vals: unknown[] = [id, userId, Date.now()];
  for (const [k, v] of Object.entries(patch)) {
    // Own keys only: an inherited name such as "constructor" is not a column.
    const col = Object.hasOwn(PATCHABLE, k) ? PATCHABLE[k] : undefined;
    if (!col || v === undefined) continue;
    vals.push(k === "props" ? json(v) : v);
    sets.push(`${col} = $${vals.length}`);
  }
  if (sets.length === 0) return getPage(id);
  const check = patch.props !== undefined || !!patch.databaseId;
  const run = async () => {
    const r = await q.maybe<PageRow>(
      `UPDATE pages SET ${sets.join(", ")}, updated_by = $2, updated_at = $3 WHERE id = $1 RETURNING *`,
      vals,
    );
    if (!r) return null;
    const page = rowToPage(r);
    if (check && page.databaseId) await checkRowLimits(page.databaseId, [page]);
    return page;
  };
  return check ? atomic(run) : run();
}

export async function touchPage(id: string, userId: string | null) {
  await q.run("UPDATE pages SET updated_at = $1, updated_by = $2 WHERE id = $3", [Date.now(), userId, id]);
}

/** All descendant ids (not including id itself). */
export async function descendants(id: string): Promise<string[]> {
  return q.values<string>(
    `WITH RECURSIVE d(id) AS (
       SELECT id FROM pages WHERE parent_id = $1
       UNION SELECT p.id FROM pages p JOIN d ON p.parent_id = d.id
     ) SELECT id FROM d WHERE id <> $1`,
    [id],
  );
}

/** Whether `id` is `ancestorId` or lies under it (walks up from `id`: as many steps as it is deep). */
export async function isWithin(id: string, ancestorId: string): Promise<boolean> {
  return !!(await q.value(
    `WITH RECURSIVE up(id, parent_id) AS (
       SELECT id, parent_id FROM pages WHERE id = $1
       UNION SELECT p.id, p.parent_id FROM pages p JOIN up ON p.id = up.parent_id
     ) SELECT 1 FROM up WHERE id = $2 LIMIT 1`,
    [id, ancestorId],
  ));
}

/**
 * Trash a page and everything under it with one stamp, and drop their search entries. Pages
 * added or moved under the tree meanwhile lock their parent while it is live (lockLiveParent,
 * insertPage), and each pass locks what it trashes, so the next pass finds them: no live page
 * is left under a trashed one. Returns every id it looked at.
 */
export async function trashTree(id: string, stamp: number): Promise<string[]> {
  return atomic(async () => {
    await q.run("SELECT 1 FROM pages WHERE id = $1 FOR NO KEY UPDATE", [id]);
    const all = new Set<string>();
    for (;;) {
      const ids = [id, ...(await descendants(id))];
      for (const x of ids) all.add(x);
      const n = await q.run("UPDATE pages SET deleted_at = $1 WHERE id = ANY($2::text[]) AND deleted_at IS NULL", [stamp, ids]);
      if (!n) break;
    }
    await q.run("DELETE FROM search WHERE page_id = ANY($1::text[])", [[...all]]);
    return [...all];
  });
}

// ---- users & sessions

const COLORS = ["#e03e3e", "#d9730d", "#dfab01", "#0f7b6c", "#0b6e99", "#6940a5", "#ad1a72", "#64473a"];

const USER_COLS = "id, email, name, avatar, color";
const issuer = oidc?.issuer ?? null;

/**
 * Account identity and first sign-in are independent of workspace roles.
 * A returning person keeps their memberships, even after a server policy change.
 */
export async function upsertUser(
  email: string,
  name: string,
  avatar: string | null,
  opts: { oidcSub?: string; initialWorkspaceName?: string } = {},
): Promise<User> {
  email = email.trim().toLowerCase();
  if (!allowedOnServer(email)) throw new SignInRefused();
  const sub = opts.oidcSub ?? null;
  if (issuer === null ? sub !== null : !sub) throw new SignInRefused();
  return atomic(async () => {
    // Membership changes lock the workspace before the email. This also
    // serializes the first two sign-ins to a new shared workspace.
    const join = autoJoinWorkspace;
    if (join) await lockMembers(join);
    if (issuer && sub) await lock("oidc", issuer, sub);
    const subject = sub
      ? await q.maybe<User>(`SELECT ${USER_COLS} FROM users WHERE oidc_issuer = $1 AND oidc_sub = $2`, [issuer, sub])
      : null;
    for (const address of [...new Set([email, subject?.email ?? email])].sort()) await lock("email", address);
    const byEmail = await q.maybe<User & { oidc_issuer: string | null }>(
      `SELECT ${USER_COLS}, oidc_issuer FROM users WHERE email = $1`, [email],
    );
    // Only local accounts sign in by email. A verified address cannot claim
    // another identity, even if the provider or the address changes.
    const existing = issuer ? subject : byEmail;
    if (byEmail && (byEmail.oidc_issuer !== issuer || byEmail.id !== existing?.id)) throw new SignInRefused();
    let user: User;
    if (existing) {
      user = await q.one<User>(
        `UPDATE users SET name = CASE WHEN name_custom THEN name ELSE $1 END,
          avatar = CASE WHEN avatar_custom THEN avatar ELSE $2 END,
          email = $4
         WHERE id = $3 RETURNING ${USER_COLS}`,
        [name, avatar, existing.id, email],
      );
      if (email !== existing.email) {
        // A change of address must not let a removed account rejoin by link.
        await q.run(
          `INSERT INTO workspace_removals (workspace_id, email, removed_by, removed_at)
           SELECT workspace_id, $2, removed_by, removed_at FROM workspace_removals WHERE email = $1
           ON CONFLICT DO NOTHING`, [existing.email, email],
        );
      }
    } else {
      user = { id: newId(), email, name, avatar, color: COLORS[Math.floor(Math.random() * COLORS.length)] };
      await q.run("INSERT INTO users (id, email, name, avatar, color, created_at, oidc_issuer, oidc_sub) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)", [
        user.id, email, name, avatar, user.color, Date.now(), issuer, sub,
      ]);
    }
    await claimInvites(user);
    const mayCreate = canCreateWorkspace(email);
    const memberships = await userWorkspaces(user.id);
    // An outside collaborator can sign in to answer an invitation without
    // receiving access to the workspace or permission to create one.
    const pending = (!mayCreate && !memberships.length) || (!existing && join)
      ? await q.values<string>("SELECT workspace_id FROM workspace_invites WHERE email = $1", [email])
      : [];
    // Refusal rolls back the account, including any change to its address.
    if (!mayCreate && !memberships.length && !pending.length) throw new SignInRefused();
    if (!existing && mayCreate) {
      let initial: string;
      if (join && !pending.includes(join) && !(await isRemoved(email, join))) {
        // Never promote a guest or bypass an invitation by auto-enrolling.
        if (!memberships.some(w => w.id === join)) {
          const first = !(await q.value("SELECT 1 FROM workspace_members WHERE workspace_id = $1 AND role <> 'guest' LIMIT 1", [join]));
          await ensureRole(user.id, join, first ? "owner" : "member");
          if (first) await q.run("UPDATE workspaces SET name = $1 WHERE id = $2", [personalWorkspaceName(name), join]);
        }
        initial = join;
      } else {
        initial = await createWorkspace(user.id, opts.initialWorkspaceName ?? personalWorkspaceName(name), "starter");
      }
      await setLastWorkspace(user.id, initial);
    }
    return user;
  });
}

export class SignInRefused extends Error {}

/**
 * Changes to who is in a workspace and with which role take turns (call inside the transaction
 * that makes them), so checks like "a workspace keeps one owner" see every change before theirs.
 */
export const lockMembers = (workspaceId: string) => lock("members", workspaceId);

/** "Maya's Literacy" */
export function personalWorkspaceName(name: string) {
  return `${name.trim().split(/\s+/)[0] || "My"}'s Literacy`;
}

export async function getUser(id: string): Promise<User | null> {
  if (typeof id !== "string" || !id) return null;
  return q.maybe<User>(`SELECT ${USER_COLS} FROM users WHERE id = $1`, [id]);
}

/** Many users at once (missing ones are left out). */
export async function getUsers(ids: string[]): Promise<Map<string, User>> {
  const uniq = [...new Set(ids.filter((x) => typeof x === "string" && x))];
  if (!uniq.length) return new Map();
  const rows = await q.all<User>(`SELECT ${USER_COLS} FROM users WHERE id = ANY($1::text[])`, [uniq]);
  return new Map(rows.map((u) => [u.id, u]));
}

export async function getUserByEmail(email: string): Promise<User | null> {
  return q.maybe<User>(`SELECT ${USER_COLS} FROM users WHERE email = $1`, [email.trim().toLowerCase()]);
}

/** Users, by name (code point order, as SQLite sorted). With a workspace: only its people (owners, members and guests). */
export async function listUsers(workspaceId?: string): Promise<User[]> {
  if (workspaceId === undefined) return q.all<User>(`SELECT ${USER_COLS} FROM users ORDER BY name COLLATE "C", id`);
  return q.all<User>(
    `SELECT u.id, u.email, u.name, u.avatar, u.color FROM users u
     JOIN workspace_members m ON m.user_id = u.id AND m.workspace_id = $1 ORDER BY u.name COLLATE "C", u.id`,
    [workspaceId],
  );
}

const SESSION_MS = 1000 * 60 * 60 * 24 * 30;

export async function createSession(userId: string, ttlMs = SESSION_MS): Promise<string> {
  const id = newId() + newId();
  const created = await q.run(
    `INSERT INTO sessions (id, user_id, expires_at, oidc_issuer)
     SELECT $1, id, $3, oidc_issuer FROM users WHERE id = $2 AND oidc_issuer IS NOT DISTINCT FROM $4`,
    [id, userId, Date.now() + ttlMs, issuer],
  );
  if (!created) throw new SignInRefused();
  return id;
}

/** The signed-in user of a session (one indexed read). */
export async function sessionInfo(sessionId: string | undefined): Promise<{ user: User; expiresAt: number } | null> {
  if (!sessionId) return null;
  const row = await q.maybe<User & { expires_at: number }>(
    `SELECT u.id, u.email, u.name, u.avatar, u.color, s.expires_at FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.id = $1 AND s.expires_at >= $2
       AND s.oidc_issuer IS NOT DISTINCT FROM $3 AND u.oidc_issuer IS NOT DISTINCT FROM $3`,
    [sessionId, Date.now(), issuer],
  );
  if (!row || !allowedOnServer(row.email)) return null;
  const { expires_at, ...user } = row;
  return { user, expiresAt: expires_at };
}

export async function sessionUser(sessionId: string | undefined): Promise<User | null> {
  return (await sessionInfo(sessionId))?.user ?? null;
}

export async function deleteSession(sessionId: string) {
  await q.run("DELETE FROM sessions WHERE id = $1", [sessionId]);
}

// ---------------------------------------------------------------------------
// Sharing and access.
//
// Access is decided per page from page_permissions rows on the page and its
// ancestors. A row grants a level to a principal: a user, an email that has
// no account yet (pending invite), or the members of a workspace ("Everyone at
// <workspace>", general access). For each principal the row nearest to the page
// wins, so a sub-page can add people, change an inherited level, or remove it
// (level "none"). A user's level is the highest level among their principals.
//
// Workspaces: every page belongs to one workspace (pages.workspace_id).
// Membership lives in workspace_members; a workspace's
// general access is a workspace principal in page_permissions, which only its owners and
// members hold. Every permission check goes through pageAccess() / accessResolver() /
// accessMany(). A page with independent sharing has no parent for access
// calculations. Breadcrumbs, trash and page moves still use the physical tree.

export type Role = WorkspaceRole;
type StoredLevel = AccessLevel | "none";
export type PrincipalType = "user" | "email" | "workspace";

export const LEVELS: AccessLevel[] = ["full", "edit", "comment", "view"];
const RANK: Record<StoredLevel, number> = { none: 0, view: 1, comment: 2, edit: 3, full: 4 };
const BY_RANK: (AccessLevel | null)[] = [null, "view", "comment", "edit", "full"];

/** level is at least `need` (null means no access). */
export function atLeast(level: AccessLevel | null | undefined, need: AccessLevel): boolean {
  return !!level && RANK[level] >= RANK[need];
}

export function isLevel(v: unknown): v is AccessLevel {
  return typeof v === "string" && (LEVELS as string[]).includes(v);
}

/** SQL: the permission row `pp` names user $1 (as themselves, their email, or a workspace they are a member of). */
const PRINCIPAL = `(pp.principal_type = 'user' AND pp.principal_id = $1)
  OR (pp.principal_type = 'email' AND pp.principal_id = (SELECT email FROM users WHERE id = $1))
  OR (pp.principal_type = 'workspace' AND pp.principal_id IN
      (SELECT workspace_id FROM workspace_members WHERE user_id = $1 AND role IN ('owner', 'member')))`;

type Resolver = (id: string) => AccessLevel | null;

/**
 * The access rule, given the page tree (id -> parent id) and the user's own permission rows
 * per page ([principal key, level]): nearest row per principal wins, best principal counts.
 */
function makeResolver(parentOf: Map<string, string | null>, own: Map<string, [string, StoredLevel][]>): Resolver {
  const EMPTY = new Map<string, StoredLevel>();
  const eff = new Map<string, Map<string, StoredLevel>>();
  const effective = (id: string) => {
    const stack: string[] = [];
    let cur: string | null = id;
    while (cur && !eff.has(cur) && parentOf.has(cur) && stack.length < 500) {
      stack.push(cur);
      cur = parentOf.get(cur) ?? null;
      if (cur && stack.includes(cur)) cur = null; // a cycle: stop
    }
    let base = cur && eff.has(cur) ? eff.get(cur)! : EMPTY;
    for (let i = stack.length - 1; i >= 0; i--) {
      const rows = own.get(stack[i]);
      if (rows) {
        base = new Map(base);
        for (const [k, l] of rows) base.set(k, l);
      }
      eff.set(stack[i], base);
    }
    return eff.get(id) ?? EMPTY;
  };
  const memo = new Map<string, AccessLevel | null>();
  return (id: string) => {
    if (memo.has(id)) return memo.get(id)!;
    let best = 0;
    if (parentOf.has(id)) for (const l of effective(id).values()) best = Math.max(best, RANK[l] ?? 0);
    const level = BY_RANK[best];
    memo.set(id, level);
    return level;
  };
}

/** A page and its ancestors as loaded by loadChains(). */
export type ChainNode = {
  sharingUnlinked: boolean;
  id: string;
  parentId: string | null;
  workspaceId: string;
  title: string;
  icon: string | null;
  kind: Page["kind"];
  cover: string | null;
  deletedAt: number | null;
  updatedAt: number;
  updatedBy: string | null;
  isTemplate: boolean;
};

export type Chains = {
  /** Page by id (the given pages and all their ancestors). */
  nodes: Map<string, ChainNode>;
  /** The user's level on a page (null: none, or not loaded). */
  access: Resolver;
  /** Root-to-page chain of a loaded page. */
  chain: (id: string) => ChainNode[];
};

/**
 * Load pages, all their ancestors and the user's permission rows on them, in one query, and
 * resolve access for all of them. `leaves` is SQL selecting page ids (column `id`), with $1 the
 * user id and further parameters in `params`; or an array of page ids.
 */
export async function loadChains(userId: string, leaves: string[] | string, params: unknown[] = []): Promise<Chains> {
  const leafSql = typeof leaves === "string" ? leaves : "SELECT unnest($2::text[]) AS id";
  const args = typeof leaves === "string" ? [userId, ...params] : [userId, [...new Set(leaves)]];
  const rows = await q.all<{
    id: string;
    parent_id: string | null;
    workspace_id: string;
    title: string;
    icon: string | null;
    kind: Page["kind"];
    cover: string | null;
    deleted_at: number | null;
    updated_at: number;
    updated_by: string | null;
    is_template: boolean;
    sharing_unlinked: boolean;
    perms: [string, StoredLevel][] | null;
  }>(
    `WITH RECURSIVE leaf AS (${leafSql}),
     nodes(id) AS (
       SELECT id FROM leaf
       UNION
       SELECT p.parent_id FROM pages p JOIN nodes n ON p.id = n.id WHERE p.parent_id IS NOT NULL
     ),
     mine AS (
       SELECT pp.page_id, json_agg(json_build_array(pp.principal_type || ':' || pp.principal_id, pp.level)) AS perms
       FROM page_permissions pp JOIN nodes n ON n.id = pp.page_id
       WHERE ${PRINCIPAL}
       GROUP BY pp.page_id
     )
     SELECT p.id, p.parent_id, p.workspace_id, p.title, p.icon, p.kind, p.cover, p.deleted_at, p.updated_at, p.updated_by, p.is_template, p.sharing_unlinked, mine.perms
     FROM nodes JOIN pages p ON p.id = nodes.id LEFT JOIN mine ON mine.page_id = p.id`,
    args,
  );
  const nodes = new Map<string, ChainNode>();
  const parents = new Map<string, string | null>();
  const own = new Map<string, [string, StoredLevel][]>();
  for (const r of rows) {
    nodes.set(r.id, {
      sharingUnlinked: r.sharing_unlinked,
      id: r.id,
      parentId: r.parent_id,
      workspaceId: r.workspace_id,
      title: r.title,
      icon: r.icon,
      kind: r.kind,
      cover: r.cover,
      deletedAt: r.deleted_at,
      updatedAt: r.updated_at,
      updatedBy: r.updated_by,
      isTemplate: r.is_template,
    });
    parents.set(r.id, r.sharing_unlinked ? null : r.parent_id);
    if (r.perms?.length) own.set(r.id, r.perms);
  }
  const resolve = makeResolver(parents, own);
  // An API token or OAuth grant sees only its own workspace.
  const only = restrictedWorkspace();
  const access: Resolver = (id) => (only && nodes.get(id)?.workspaceId !== only ? null : resolve(id));
  const chain = (id: string) => {
    const out: ChainNode[] = [];
    const seen = new Set<string>();
    for (let cur = nodes.get(id); cur && !seen.has(cur.id); cur = cur.parentId ? nodes.get(cur.parentId) : undefined) {
      seen.add(cur.id);
      out.unshift(cur);
    }
    return out;
  };
  return { nodes, access, chain };
}

/**
 * The user's access level on a page, or null for no access. The one permission
 * check: every route, the collaboration server, events, search and agents use it
 * (or accessMany / accessResolver for many pages at once). Trash state is not considered here.
 * One query.
 */
export async function pageAccess(page: Page | string, userId: string): Promise<AccessLevel | null> {
  const id = typeof page === "string" ? page : page.id;
  const only = restrictedWorkspace();
  if (only && typeof page !== "string" && page.workspaceId && page.workspaceId !== only) return null;
  const rows = await q.all<{ depth: number; ws: string; k: string | null; level: StoredLevel | null }>(
    `WITH RECURSIVE a(id, parent_id, workspace_id, depth) AS (
       SELECT id, parent_id, workspace_id, 0 FROM page_access_parents WHERE id = $2
       UNION ALL SELECT p.id, p.parent_id, p.workspace_id, a.depth + 1 FROM page_access_parents p JOIN a ON p.id = a.parent_id WHERE a.depth < 500
     )
     SELECT a.depth, a.workspace_id AS ws, pp.principal_type || ':' || pp.principal_id AS k, pp.level
     FROM a LEFT JOIN page_permissions pp ON pp.page_id = a.id AND (${PRINCIPAL})
     ORDER BY a.depth`,
    [userId, id],
  );
  if (!rows.length) return null;
  if (only && rows[0].ws !== only) return null;
  const decided = new Set<string>();
  let best = 0;
  for (const r of rows) {
    if (!r.k || decided.has(r.k)) continue; // a nearer row already decided this principal
    decided.add(r.k);
    best = Math.max(best, RANK[r.level!] ?? 0);
  }
  return BY_RANK[best];
}

/** pageAccess for many pages at once (one query). */
export async function accessMany(ids: string[], userId: string): Promise<Map<string, AccessLevel | null>> {
  const out = new Map<string, AccessLevel | null>();
  if (!ids.length) return out;
  const { access } = await loadChains(userId, ids);
  for (const id of ids) out.set(id, access(id));
  return out;
}

/**
 * pageAccess for every page of a workspace. Load the user's grants and access tree once.
 */
export async function accessResolver(userId: string, workspaceId: string): Promise<Resolver> {
  const only = restrictedWorkspace();
  if (only && workspaceId !== only) return () => null;
  const [rows, parentRows] = await Promise.all([
    q.all<{ p: string; k: string; level: StoredLevel }>(
      `SELECT pp.page_id AS p, pp.principal_type || ':' || pp.principal_id AS k, pp.level
       FROM page_permissions pp JOIN pages pg ON pg.id = pp.page_id
       WHERE pg.workspace_id = $2 AND (${PRINCIPAL})`,
      [userId, workspaceId],
    ),
    q.all<{ id: string; parent_id: string | null }>("SELECT id, parent_id FROM page_access_parents WHERE workspace_id = $1", [workspaceId]),
  ]);
  const own = new Map<string, [string, StoredLevel][]>();
  for (const r of rows) {
    if (!own.has(r.p)) own.set(r.p, []);
    own.get(r.p)!.push([r.k, r.level]);
  }
  return makeResolver(new Map(parentRows.map((r) => [r.id, r.parent_id])), own);
}

/**
 * Levels for pages that share a parent (database rows): pages without rows of
 * their own inherit `parentLevel`; the few with their own rows are checked together.
 */
export async function childLevels(ids: string[], userId: string, parentLevel: AccessLevel | null): Promise<Map<string, AccessLevel | null>> {
  const out = new Map<string, AccessLevel | null>();
  if (!ids.length) return out;
  const explicit = await q.values<string>(
    `SELECT page_id FROM page_permissions WHERE page_id = ANY($1::text[])
     UNION SELECT id FROM pages WHERE id = ANY($1::text[]) AND sharing_unlinked`, [ids]);
  const levels = explicit.length ? await accessMany(explicit, userId) : new Map<string, AccessLevel | null>();
  for (const id of ids) out.set(id, levels.has(id) ? levels.get(id)! : parentLevel);
  return out;
}

/**
 * Access of many users to many pages at once (change events: who may hear about a change).
 * Two queries whatever the numbers. Not limited by an API token's workspace.
 */
export async function levelsForUsers(
  pageIds: string[],
  userIds: string[],
): Promise<(pageId: string, userId: string) => AccessLevel | null> {
  if (!pageIds.length || !userIds.length) return () => null;
  const [rows, users] = await Promise.all([
    q.all<{ id: string; parent_id: string | null; perms: [string, StoredLevel][] | null }>(
      `WITH RECURSIVE nodes(id) AS (
         SELECT unnest($1::text[])
         UNION SELECT p.parent_id FROM page_access_parents p JOIN nodes n ON p.id = n.id WHERE p.parent_id IS NOT NULL
       )
       SELECT p.id, p.parent_id,
         (SELECT json_agg(json_build_array(pp.principal_type || ':' || pp.principal_id, pp.level))
          FROM page_permissions pp WHERE pp.page_id = p.id) AS perms
       FROM nodes JOIN page_access_parents p ON p.id = nodes.id`,
      [[...new Set(pageIds)]],
    ),
    q.all<{ id: string; email: string; ws: string[] }>(
      `SELECT u.id, u.email, coalesce(array_agg(m.workspace_id) FILTER (WHERE m.role IN ('owner', 'member')), '{}') AS ws
       FROM users u LEFT JOIN workspace_members m ON m.user_id = u.id WHERE u.id = ANY($1::text[]) GROUP BY u.id`,
      [[...new Set(userIds)]],
    ),
  ]);
  const parentOf = new Map(rows.map((r) => [r.id, r.parent_id]));
  const ownOf = new Map(rows.map((r) => [r.id, r.perms ?? []]));
  const eff = new Map<string, Map<string, StoredLevel>>();
  const effective = (id: string): Map<string, StoredLevel> => {
    const hit = eff.get(id);
    if (hit) return hit;
    const chain: string[] = [];
    for (let cur: string | null | undefined = id; cur && parentOf.has(cur) && !chain.includes(cur) && chain.length < 500; cur = parentOf.get(cur)) chain.push(cur);
    const m = new Map<string, StoredLevel>();
    for (let i = chain.length - 1; i >= 0; i--) for (const [k, l] of ownOf.get(chain[i]) ?? []) m.set(k, l);
    eff.set(id, m);
    return m;
  };
  const principals = new Map(users.map((u) => [u.id, [`user:${u.id}`, `email:${u.email}`, ...u.ws.map((w) => `workspace:${w}`)]]));
  const level = (pageId: string, userId: string) => {
    const keys = principals.get(userId);
    if (!keys || !parentOf.has(pageId)) return null;
    const m = effective(pageId);
    let best = 0;
    for (const k of keys) best = Math.max(best, RANK[m.get(k) ?? "none"]);
    return BY_RANK[best];
  };
  return level;
}

// ---- workspace membership

export async function workspaceRole(userId: string, workspaceId = currentWorkspace()): Promise<Role | null> {
  return q.value<Role>("SELECT role FROM workspace_members WHERE workspace_id = $1 AND user_id = $2", [workspaceId, userId]);
}

/** Owner or member (not a guest) of the workspace. */
export async function isMember(userId: string, workspaceId = currentWorkspace()): Promise<boolean> {
  const role = await workspaceRole(userId, workspaceId);
  return role === "owner" || role === "member";
}

/** Set a user's role. An owner stays owner unless made a guest explicitly. One statement. */
export async function setRole(userId: string, role: Role, workspaceId = currentWorkspace()) {
  await q.run(
    `INSERT INTO workspace_members (workspace_id, user_id, role, created_at) VALUES ($1, $2, $3, $4)
     ON CONFLICT (workspace_id, user_id) DO UPDATE SET role = EXCLUDED.role
     WHERE workspace_members.role <> EXCLUDED.role AND NOT (workspace_members.role = 'owner' AND EXCLUDED.role = 'member')`,
    [workspaceId, userId, role, Date.now()],
  );
}

/** Give a role only when the user has none there yet (never changes an existing role). */
export async function ensureRole(userId: string, workspaceId: string, role: Role): Promise<boolean> {
  const added = await q.run(
    "INSERT INTO workspace_members (workspace_id, user_id, role, created_at) VALUES ($1, $2, $3, $4) ON CONFLICT (workspace_id, user_id) DO NOTHING",
    [workspaceId, userId, role, Date.now()],
  );
  if (added && role === "guest") await clearWorkspaceInvite(userId, workspaceId, role);
  return added > 0;
}

/** An explicit role change supersedes an invite. Page shares and member links leave higher offers pending. */
export async function clearWorkspaceInvite(userId: string, workspaceId: string, indirectRole?: "guest" | "member") {
  await q.run(
    `DELETE FROM workspace_invites WHERE workspace_id = $1 AND email = (SELECT email FROM users WHERE id = $2)
     AND ($3::text IS NULL OR role = 'guest' OR role = $3)`, [workspaceId, userId, indirectRole ?? null],
  );
}

export type WorkspaceInfo = { id: string; name: string; icon: string | null };

export async function getWorkspace(workspaceId = currentWorkspace()): Promise<WorkspaceInfo> {
  const r = await q.maybe<WorkspaceInfo>("SELECT id, name, icon FROM workspaces WHERE id = $1", [workspaceId]);
  return r ?? { id: workspaceId, name: "Literacy", icon: null };
}

export async function workspaceExists(workspaceId: string): Promise<boolean> {
  return !!(await q.value("SELECT 1 FROM workspaces WHERE id = $1", [workspaceId]));
}

/** Only first sign-in leaves seeded_at unset for workspaceReady to add starter pages. */
async function createWorkspace(ownerId: string, name: string, contents: "starter" | "empty", icon: string | null = null): Promise<string> {
  const id = newId();
  const now = Date.now();
  await q.run(
    `WITH w AS (INSERT INTO workspaces (id, name, icon, created_by, created_at, seeded_at) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id)
     INSERT INTO workspace_members (workspace_id, user_id, role, created_at) SELECT id, $4, 'owner', $5 FROM w`,
    [id, name.trim().slice(0, 100) || "Untitled workspace", icon, ownerId, now, contents === "starter" ? null : now],
  );
  return id;
}

export const MAX_OWNED = options.workspacesPerUser;

/** Called in the creation transaction by both new and imported workspaces. */
export async function createOwnedWorkspace(user: string, name: string, icon: string | null) {
  await lock("owned", user);
  const owned = await q.value<number>("SELECT COUNT(*) FROM workspace_members WHERE user_id = $1 AND role = 'owner'", [user]);
  return MAX_OWNED && (owned ?? 0) >= MAX_OWNED ? null : createWorkspace(user, name, "empty", icon);
}

/** The user's workspaces (any role), oldest membership first. */
export async function userWorkspaces(userId: string): Promise<{ id: string; role: Role }[]> {
  return q.all<{ id: string; role: Role }>(
    `SELECT m.workspace_id AS id, m.role AS role FROM workspace_members m JOIN workspaces w ON w.id = m.workspace_id
     WHERE m.user_id = $1 ORDER BY m.created_at, w.created_at`,
    [userId],
  );
}

export async function setLastWorkspace(userId: string, workspaceId: string) {
  await q.run("UPDATE users SET last_workspace = $1 WHERE id = $2 AND last_workspace IS DISTINCT FROM $1", [workspaceId, userId]);
}

/**
 * The workspace a session request works in: the one the client asked for (null when the user is not in it), else the
 * last one the user opened, else their first. undefined: the user belongs to none.
 */
export async function pickWorkspace(userId: string, asked: string | undefined): Promise<string | null | undefined> {
  if (asked) return (await workspaceRole(userId, asked)) ? asked : null;
  const last = await q.value<string>(
    `SELECT u.last_workspace FROM users u JOIN workspace_members m ON m.workspace_id = u.last_workspace AND m.user_id = u.id WHERE u.id = $1`,
    [userId],
  );
  if (last) return last;
  const all = await userWorkspaces(userId);
  return (all.find((w) => w.role !== "guest") ?? all[0])?.id;
}

/**
 * The workspace for someone who belongs to none: a new one of their own. Two
 * requests at once create one workspace, not two.
 */
export async function ensurePersonalWorkspace(user: User): Promise<string> {
  return tx(async () => {
    await q.run("SELECT 1 FROM users WHERE id = $1 FOR UPDATE", [user.id]);
    const ws = await pickWorkspace(user.id, undefined);
    if (ws) return ws;
    const id = await createWorkspace(user.id, personalWorkspaceName(user.name), "empty");
    await setLastWorkspace(user.id, id);
    return id;
  });
}

/** Record that an owner gave this person their role in the workspace. */
export async function markAddedBy(userId: string, workspaceId: string, ownerId: string) {
  await q.run("UPDATE workspace_members SET added_by = $1 WHERE workspace_id = $2 AND user_id = $3", [ownerId, workspaceId, userId]);
}

// ---- removals: someone an owner removed stays out of that workspace (sign-in, page shares)
// until an owner invites them again.

async function markRemoved(email: string, workspaceId: string, by: string) {
  await q.run(
    `INSERT INTO workspace_removals (workspace_id, email, removed_by, removed_at) VALUES ($1, $2, $3, $4)
     ON CONFLICT (workspace_id, email) DO UPDATE SET removed_by = EXCLUDED.removed_by, removed_at = EXCLUDED.removed_at`,
    [workspaceId, email.trim().toLowerCase(), by, Date.now()],
  );
}

/** An owner invited them again. */
export async function clearRemoved(email: string, workspaceId: string) {
  await q.run("DELETE FROM workspace_removals WHERE workspace_id = $1 AND email = $2", [workspaceId, email.trim().toLowerCase()]);
}

export async function isRemoved(email: string, workspaceId: string): Promise<boolean> {
  return !!(await q.value("SELECT 1 FROM workspace_removals WHERE workspace_id = $1 AND email = $2", [workspaceId, email.trim().toLowerCase()]));
}

/** What to tell someone who is out because an owner removed them (the latest removal), or null. */
export async function removalNotice(email: string, workspaceId?: string): Promise<string | null> {
  const ws =
    workspaceId === undefined
      ? await q.value<string>("SELECT workspace_id FROM workspace_removals WHERE email = $1 ORDER BY removed_at DESC LIMIT 1", [
          email.trim().toLowerCase(),
        ])
      : (await isRemoved(email, workspaceId))
        ? workspaceId
        : null;
  return ws ? `You were removed from ${(await getWorkspace(ws)).name}. Ask an owner to invite you again.` : null;
}

/**
 * Take someone out of a workspace: their role, their own shares on its pages and their
 * pending invites there. They keep nothing in it (pages they created stay in the workspace).
 */
export async function removeFromWorkspace(userId: string, workspaceId: string, removedBy?: string) {
  await tx(async () => {
    // Takes turns with sharing changes, so none of them hands out access to someone mid-removal.
    await lockPermissions(workspaceId);
    // Sign-in updates this same row before claiming invitations. Wait for any claims
    // and address changes before recording a removal or deleting the user's grants.
    const email = await q.value<string>("SELECT email FROM users WHERE id = $1 FOR NO KEY UPDATE", [userId]);
    if (email && removedBy) await markRemoved(email, workspaceId, removedBy);
    // Only remember a private root's own last manager. A guest, a grant
    // received from someone else, or a subpage share cannot become ownership.
    await q.run(
      `INSERT INTO dormant_private_owners (page_id, user_id)
       SELECT p.id, m.user_id FROM workspace_members m
       JOIN pages p ON p.workspace_id = m.workspace_id
       JOIN page_permissions pp ON pp.page_id = p.id
       WHERE m.workspace_id = $1 AND m.user_id = $2 AND m.role IN ('owner','member')
         AND p.parent_id IS NULL AND p.is_private
         AND pp.principal_type = 'user' AND pp.principal_id = $2 AND pp.level = 'full'
         AND (p.created_by = $2 OR pp.created_by = $2)
         AND NOT EXISTS (SELECT 1 FROM page_permissions other WHERE other.page_id = p.id
           AND other.level = 'full' AND other.principal_type <> 'email'
           AND NOT (other.principal_type = 'user' AND other.principal_id = $2))`,
      [workspaceId, userId],
    );
    await q.run("DELETE FROM workspace_members WHERE workspace_id = $1 AND user_id = $2", [workspaceId, userId]);
    await q.run(
      `DELETE FROM page_permissions WHERE ((principal_type = 'user' AND principal_id = $1) OR (principal_type = 'email' AND principal_id = $2))
       AND page_id IN (SELECT id FROM pages WHERE workspace_id = $3)`,
      [userId, email, workspaceId],
    );
    await q.run("DELETE FROM workspace_invites WHERE workspace_id = $1 AND email = $2", [workspaceId, email]);
    await q.run("UPDATE users SET last_workspace = NULL WHERE id = $1 AND last_workspace = $2", [userId, workspaceId]);
  });
}

// ---- uploads: each file belongs to a workspace (and the page it was added to, if any)

export async function recordUpload(name: string, workspaceId: string, pageId: string | null, userId: string | null, originalName: string | null, contentType: string | null = null) {
  const file = await storeUpload(name);
  try {
    await q.run(
      `INSERT INTO uploads (name, workspace_id, page_id, created_by, created_at, object_key, byte_size, original_name, content_type, ever_attached)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $3::text IS NOT NULL)`,
      [name, workspaceId, pageId, userId, Date.now(), file.object_key, file.byte_size, originalName, contentType],
    );
  } catch (err) {
    // A dropped connection may have committed the insert. Delete only once we
    // can prove the file is unreferenced.
    try {
      if (!(await uploadOwner(name))) await removeUpload(file);
    } catch {
      console.warn("[storage] Could not verify cleanup after a failed upload");
    }
    throw err;
  }
}

/** Unregistered files, including in-progress uploads, are never served. */
export async function uploadOwner(name: string) {
  return q.maybe<{ workspaceId: string; pageId: string | null; key: string | null; imported: string[] | null; size: number | null; originalName: string | null; contentType: string | null }>(
    `SELECT workspace_id AS "workspaceId", page_id AS "pageId", object_key AS key, import_pages AS imported,
            byte_size AS size, original_name AS "originalName", content_type AS "contentType" FROM uploads WHERE name = $1`,
    [name],
  );
}

/**
 * Pending email invites become shares for the user who now has that email. They join each
 * workspace those pages are in as a guest, unless they already belong to it.
 */
async function claimInvites(user: User) {
  const email = user.email.toLowerCase();
  if (!(await q.value("SELECT 1 FROM page_permissions WHERE principal_type = 'email' AND principal_id = $1 LIMIT 1", [email]))) return;
  await atomic(async () => {
    await lock("email", email);
    // A new address may have pending page invites predating the account's removal.
    // Only an accepted workspace invitation can reverse that decision.
    await q.run(
      `DELETE FROM page_permissions pp USING pages p, workspace_removals r
       WHERE pp.principal_type = 'email' AND pp.principal_id = $1 AND p.id = pp.page_id
         AND r.workspace_id = p.workspace_id AND r.email = $1`, [email],
    );
    const spaces = await q.values<string>(
      `SELECT DISTINCT p.workspace_id FROM page_permissions pp JOIN pages p ON p.id = pp.page_id
       WHERE pp.principal_type = 'email' AND pp.principal_id = $1 AND pp.level <> 'none'`,
      [email],
    );
    await q.run(
      `INSERT INTO page_permissions (page_id, principal_type, principal_id, level, created_by, created_at)
       SELECT page_id, 'user', $1, level, created_by, created_at FROM page_permissions WHERE principal_type = 'email' AND principal_id = $2
       ON CONFLICT (page_id, principal_type, principal_id) DO NOTHING`,
      [user.id, email],
    );
    await q.run("DELETE FROM page_permissions WHERE principal_type = 'email' AND principal_id = $1", [email]);
    for (const ws of spaces) await ensureRole(user.id, ws, "guest");
  });
}

// ---- permission rows

export type PermissionRow = { pageId: string; type: PrincipalType; id: string; level: StoredLevel; createdBy: string | null; createdAt: number };

export async function setPermission(pageId: string, type: PrincipalType, principalId: string, level: StoredLevel, by: string | null) {
  await q.run(
    `INSERT INTO page_permissions (page_id, principal_type, principal_id, level, created_by, created_at) VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (page_id, principal_type, principal_id) DO UPDATE SET level = EXCLUDED.level, created_by = EXCLUDED.created_by`,
    [pageId, type, type === "email" ? principalId.toLowerCase() : principalId, level, by, Date.now()],
  );
}

export async function deletePermission(pageId: string, type: PrincipalType, principalId: string) {
  await q.run("DELETE FROM page_permissions WHERE page_id = $1 AND principal_type = $2 AND principal_id = $3", [pageId, type, principalId]);
}

/** Explicit rows on these pages (no inheritance). */
export async function permissionRows(pageIds: string[]): Promise<PermissionRow[]> {
  if (!pageIds.length) return [];
  return q.all<PermissionRow>(
    `SELECT page_id AS "pageId", principal_type AS type, principal_id AS id, level, created_by AS "createdBy", created_at AS "createdAt"
     FROM page_permissions WHERE page_id = ANY($1::text[])`,
    [pageIds],
  );
}

/**
 * Permission changes on the pages of a workspace take turns (call inside the transaction that
 * makes them): checks like "someone keeps full access" then see every change before theirs.
 */
export async function lockPermissions(workspaceId: string) {
  await lock("permissions", workspaceId);
}

/**
 * Keep general access in step when a page moves or its Private/Workspace flag changes.
 * A move into Private removes invitations on the moved page, never separate
 * grants on its children. (Restoring from Trash uses keepInheritedAccess instead.)
 * Return whether an unlink was cleared. Position-only undo can't restore that.
 */
export async function placementChanged(prev: Page, next: Page, actorId: string) {
  if (next.parentId) {
    // Independent subpages keep their own audience under a new parent.
    if (prev.parentId !== next.parentId) await q.run(
      `DELETE FROM page_permissions WHERE page_id = $1 AND principal_type = 'workspace'
       AND NOT EXISTS (SELECT 1 FROM pages WHERE id = $1 AND sharing_unlinked)`, [next.id]);
    return false;
  }
  const cleared = !!prev.parentId && !!await q.run("UPDATE pages SET sharing_unlinked = false WHERE id = $1 AND sharing_unlinked", [next.id]);
  if (next.isPrivate) {
    // Serialize with claimInvites so a concurrent sign-in can't revive a removed invite.
    const pending = await q.all<{ principal_id: string }>(
      "SELECT principal_id FROM page_permissions WHERE page_id = $1 AND principal_type = 'email'", [next.id]);
    for (const email of pending.map(p => p.principal_id).sort()) await lock("email", email);
    await q.run("DELETE FROM page_permissions WHERE page_id = $1", [next.id]);
    await setPermission(next.id, "user", actorId, "full", actorId);
  } else await setPermission(next.id, "workspace", next.workspaceId ?? (await pageWorkspace(next.id)) ?? DEFAULT_WORKSPACE, "full", actorId);
  return cleared;
}

/**
 * A page restored while its parent stays in Trash goes to the top level with the audience it
 * had: each grant it inherited (`inherited`, read before the move) becomes its own, at the same
 * level. Nobody gains access (no workspace "full" by default, no new owner) and nobody loses it.
 */
export async function keepInheritedAccess(pageId: string, inherited: Map<string, PermissionRow>) {
  for (const g of inherited.values()) {
    if (g.pageId === pageId || g.level === "none") continue;
    await setPermission(pageId, g.type, g.id, g.level, g.createdBy);
  }
  await q.run("UPDATE pages SET sharing_unlinked = false WHERE id = $1 AND sharing_unlinked", [pageId]);
}

/**
 * Every principal's level on a page after inheritance, keyed "type:id", with the
 * page whose row decided it. Includes "none" entries (access removed on a sub-page).
 */
export async function effectivePermissions(pageId: string): Promise<Map<string, PermissionRow>> {
  const rows = await q.all<PermissionRow & { depth: number }>(
    `WITH RECURSIVE a(id, parent_id, depth) AS (
       SELECT id, parent_id, 0 FROM page_access_parents WHERE id = $1
       UNION ALL SELECT p.id, p.parent_id, a.depth + 1 FROM page_access_parents p JOIN a ON p.id = a.parent_id WHERE a.depth < 500
     )
     SELECT pp.page_id AS "pageId", pp.principal_type AS type, pp.principal_id AS id, pp.level, pp.created_by AS "createdBy",
       pp.created_at AS "createdAt", a.depth
     FROM a JOIN page_permissions pp ON pp.page_id = a.id
     ORDER BY a.depth DESC`,
    [pageId],
  );
  const out = new Map<string, PermissionRow>();
  for (const { depth: _d, ...r } of rows) out.set(`${r.type}:${r.id}`, r);
  return out;
}

/** The workspace's general access level on a page (null when it has none). Default: the page's own workspace. */
export async function generalAccess(pageId: string, workspaceId?: string): Promise<AccessLevel | null> {
  const ws = workspaceId ?? (await pageWorkspace(pageId)) ?? DEFAULT_WORKSPACE;
  const r = (await effectivePermissions(pageId)).get(`workspace:${ws}`);
  return r && r.level !== "none" ? r.level : null;
}

/**
 * The people of a workspace as a given user may see them (people pickers, @-mentions):
 * its owners, members and guests. Guests do not get other people's email addresses.
 */
export async function listUsersFor(userId: string, workspaceId = currentWorkspace()): Promise<User[]> {
  const [users, member] = await Promise.all([listUsers(workspaceId), isMember(userId, workspaceId)]);
  if (member) return users;
  return users.map((u) => (u.id === userId ? u : { ...u, email: "" }));
}

export type { Row };
