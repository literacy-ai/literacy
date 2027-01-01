// Databases: schema (properties) and views. Rows are pages with databaseId set.
// Keep the exported function signatures stable.
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { Router } from "express";
import {
  ParentGone,
  accessMany,
  atLeast,
  atomic,
  childLevels,
  effectivePermissions,
  getChildren,
  checkRowLimits,
  checkSingleValue,
  getPage,
  getPages,
  insertPage,
  json,
  lock,
  lockLiveParent,
  newId,
  pageAccess,
  q,
  rowToPage,
  tx,
  type PageRow,
} from "../db.ts";
import { guardDestination, guardUnlocked, DATABASE_LOCKED, LOCKED, forbiddenMessage, lockedMessage } from "../guard.ts";
import type { AccessLevel } from "../../shared/types.ts";
import { emit } from "../events.ts";
import { copyDoc, indexPage } from "../content.ts";
import {
  TITLE_PROP_ID,
  type DatabaseSchema,
  type DatabaseView,
  type LinkedRules,
  type Page,
  type PropType,
  type PropValue,
  type PropertyDef,
  type SelectColor,
  type SelectOption,
  type ViewFilter,
  type ViewSort,
} from "../../shared/types.ts";
import { canGroupBy, cleanFilter, cleanPropExtras, cleanViewExtras } from "../../shared/dbModel.ts";
import { cleanReminderFields, stampReminders } from "../../shared/reminders.ts";
import { cleanRepeat, cleanTaskSettings, fitTaskSettings, isCompleteSetting, myTasksView, type TaskSettings } from "../../shared/tasks.ts";

export const databasesRouter = Router();

export function defaultView(type: DatabaseView["type"] = "table", name = "Table"): DatabaseView {
  return { id: newId(), name, type, filters: [], sorts: [], hidden: [], widths: {}, order: [] };
}

/** A schema as stored: `tasks` only when the database was ever set up as a task database. */
export function schemaOf(pageId: string, properties: PropertyDef[], views: DatabaseView[], tasks: unknown): DatabaseSchema {
  const t = tasks ? cleanTaskSettings(tasks) : null;
  return t ? { pageId, properties, views, tasks: t } : { pageId, properties, views };
}

export async function getSchema(pageId: string): Promise<DatabaseSchema | null> {
  const r = await q.maybe<{ properties: PropertyDef[]; views: DatabaseView[]; tasks: unknown }>("SELECT properties, views, tasks FROM databases WHERE page_id = $1", [pageId]);
  return r ? schemaOf(pageId, r.properties, r.views, r.tasks) : null;
}

export async function saveSchema(s: DatabaseSchema) {
  await q.run(
    `INSERT INTO databases (page_id, properties, views, tasks) VALUES ($1, $2, $3, $4)
     ON CONFLICT (page_id) DO UPDATE SET properties = EXCLUDED.properties, views = EXCLUDED.views, tasks = EXCLUDED.tasks`,
    [s.pageId, json(s.properties), json(s.views), s.tasks ? json(s.tasks) : null],
  );
}

/** The schema of a new database: Name (title) + Tags (unless properties are given), one table view. No database access. */
export function defaultSchema(pageId: string, properties?: PropertyDef[]): DatabaseSchema {
  const props: PropertyDef[] = properties ?? [
    { id: TITLE_PROP_ID, name: "Name", type: "text" },
    { id: newId(), name: "Tags", type: "multi_select", options: [] },
  ];
  return { pageId, properties: props, views: [defaultView()] };
}

/**
 * A ready task database: Name, Status (To-do, In progress, Done), Assignee, Due; a board by
 * Status and My tasks; Tasks switched on. No database access.
 */
export function taskDatabaseSchema(pageId: string): DatabaseSchema {
  const status = newId();
  const assignee = newId();
  const due = newId();
  const todo = newId();
  const properties: PropertyDef[] = [
    { id: TITLE_PROP_ID, name: "Name", type: "text" },
    { id: status, name: "Status", type: "status", options: [
      { id: todo, name: "To-do", color: "gray", group: "todo" },
      { id: newId(), name: "In progress", color: "blue", group: "in_progress" },
      { id: newId(), name: "Done", color: "green", group: "complete" },
    ] },
    { id: assignee, name: "Assignee", type: "person" },
    { id: due, name: "Due", type: "date" },
  ];
  return {
    pageId,
    properties,
    // The team's board first, then each person's own list.
    views: [{ ...defaultView("board", "Board"), groupBy: status }, myTasksView(newId(), { assignee, done: status, due }, properties[1])],
    tasks: { enabled: true, assignee, done: status, due },
  };
}

/** New database: Name (title) + Tags, one table view. */
export async function createDefaultDatabase(pageId: string, properties?: PropertyDef[]) {
  const schema = defaultSchema(pageId, properties);
  await saveSchema(schema);
  return schema;
}

/** Copy a database's properties and views (one statement). */
export async function copyDatabase(fromId: string, toId: string) {
  await q.run(
    `INSERT INTO databases (page_id, properties, views, tasks) SELECT $2, properties, views, tasks FROM databases WHERE page_id = $1
     ON CONFLICT (page_id) DO UPDATE SET properties = EXCLUDED.properties, views = EXCLUDED.views, tasks = EXCLUDED.tasks`,
    [fromId, toId],
  );
}

// ---------------------------------------------------------------------------
// Validation

const PROP_TYPES: PropType[] = [
  "text",
  "number",
  "select",
  "multi_select",
  "status",
  "date",
  "checkbox",
  "url",
  "email",
  "phone",
  "person",
  "relation",
  "created_time",
  "last_edited_time",
  "created_by",
  "last_edited_by",
];
const COLORS: SelectColor[] = ["default", "gray", "brown", "orange", "yellow", "green", "blue", "purple", "pink", "red"];
const VIEW_TYPES: DatabaseView["type"][] = ["table", "board", "list", "calendar", "gallery"];
const SELECTS: PropType[] = ["select", "multi_select", "status"];

export class Invalid extends Error {}

const str = (v: unknown, max = 200) => (typeof v === "string" ? v.slice(0, max) : "");
const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v);

const STATUS_GROUP_IDS = ["todo", "in_progress", "complete"];

/** `status`: keep each option's status group (To-do / In progress / Complete). */
function cleanOptions(raw: unknown, status = false): SelectOption[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: SelectOption[] = [];
  for (const o of raw) {
    if (!isObj(o)) continue;
    const id = str(o.id, 64) || newId();
    if (seen.has(id)) continue;
    seen.add(id);
    const opt: SelectOption = { id, name: str(o.name).trim() || "Option", color: COLORS.includes(o.color) ? o.color : "default" };
    if (status && STATUS_GROUP_IDS.includes(o.group)) opt.group = o.group;
    out.push(opt);
  }
  return out;
}

export function cleanProperties(raw: unknown): PropertyDef[] {
  if (!Array.isArray(raw)) throw new Invalid("properties must be an array");
  const seen = new Set<string>();
  const out: PropertyDef[] = [];
  for (const p of raw) {
    if (!isObj(p)) throw new Invalid("bad property");
    const id = str(p.id, 64) || newId();
    if (seen.has(id)) throw new Invalid(`duplicate property id ${id}`);
    seen.add(id);
    let type = p.type as PropType;
    if (!PROP_TYPES.includes(type)) throw new Invalid(`unknown property type ${String(p.type)}`);
    if (id === TITLE_PROP_ID) type = "text";
    const def: PropertyDef = { id, name: str(p.name).trim() || (id === TITLE_PROP_ID ? "Name" : "Property"), type };
    if (SELECTS.includes(type)) def.options = cleanOptions(p.options, type === "status");
    // Number format and decimals, date and time formats, row page visibility (validated in shared/dbModel).
    Object.assign(def, cleanPropExtras(p, type));
    if (type === "relation" && typeof p.relationDatabaseId === "string") def.relationDatabaseId = p.relationDatabaseId;
    out.push(def);
  }
  const titleIdx = out.findIndex((p) => p.id === TITLE_PROP_ID);
  if (titleIdx < 0) throw new Invalid("the title property cannot be deleted");
  // Title always first.
  const [title] = out.splice(titleIdx, 1);
  return [title, ...out];
}

export function cleanViews(raw: unknown, props: PropertyDef[]): DatabaseView[] {
  if (!Array.isArray(raw)) throw new Invalid("views must be an array");
  const ids = new Set(props.map((p) => p.id));
  const byId = new Map(props.map((p) => [p.id, p]));
  const seen = new Set<string>();
  const out: DatabaseView[] = [];
  const rules = (v: Record<string, any>): LinkedRules => {
    const filters: ViewFilter[] = (Array.isArray(v.filters) ? v.filters : [])
      .map((f: unknown) => cleanFilter(f, byId))
      .filter((f: ViewFilter | null): f is ViewFilter => !!f);
    const sorts: ViewSort[] = (Array.isArray(v.sorts) ? v.sorts : [])
      .filter((s: any) => isObj(s) && ids.has(s.propId))
      .map((s: any) => ({ propId: s.propId, dir: s.dir === "desc" ? "desc" : "asc" }));
    const result: LinkedRules = { filters, sorts };
    if (typeof v.groupBy === "string" && canGroupBy(byId.get(v.groupBy)?.type)) result.groupBy = v.groupBy;
    return result;
  };
  for (const v of raw) {
    if (!isObj(v)) throw new Invalid("bad view");
    const id = str(v.id, 64) || newId();
    if (seen.has(id)) continue;
    seen.add(id);
    const type = VIEW_TYPES.includes(v.type) ? v.type : "table";
    const widths: Record<string, number> = {};
    if (isObj(v.widths)) {
      for (const [k, w] of Object.entries(v.widths)) {
        if (ids.has(k) && typeof w === "number" && isFinite(w)) widths[k] = Math.max(60, Math.min(2000, Math.round(w)));
      }
    }
    const view: DatabaseView = {
      id,
      name: str(v.name).trim() || "Untitled",
      type,
      ...rules(v),
      hidden: (Array.isArray(v.hidden) ? v.hidden : []).filter((h: unknown) => typeof h === "string" && ids.has(h) && (h !== TITLE_PROP_ID || v.type === "board" || v.type === "gallery")),
      widths,
      order: [...new Set<string>((Array.isArray(v.order) ? v.order : []).filter((o: unknown) => typeof o === "string" && ids.has(o)))],
      // Optional view settings (calculations, freeze, wrap, card and calendar options...), validated in shared/dbModel.
      ...cleanViewExtras(v, byId),
    };
    if (isObj(v.linked)) {
      const linked: Record<string, LinkedRules> = {};
      for (const [key, value] of Object.entries(v.linked)) {
        if (!/^[a-f0-9]{32}\.[a-f0-9]{32}$/.test(key) || !isObj(value)) continue;
        const { advanced, groupSort, hiddenGroups, groupOrder, hideEmptyGroups, dateGrouping } = cleanViewExtras(value, byId);
        linked[key] = { ...rules(value), advanced, groupSort, hiddenGroups, groupOrder, hideEmptyGroups, dateGrouping };
      }
      if (Object.keys(linked).length) view.linked = linked;
    }
    if (typeof v.dateProp === "string" && ["date", "created_time", "last_edited_time"].includes(byId.get(v.dateProp)?.type as string))
      view.dateProp = v.dateProp;
    out.push(view);
  }
  if (out.length === 0) out.push(defaultView());
  return out;
}

// ---------------------------------------------------------------------------
// Value conversion when a property's type or options change

function asText(v: PropValue | undefined, old: PropertyDef): string {
  if (v === null || v === undefined) return "";
  if (SELECTS.includes(old.type)) {
    const ids = Array.isArray(v) ? v : [v];
    return ids
      .map((id) => old.options?.find((o) => o.id === id)?.name)
      .filter(Boolean)
      .join(", ");
  }
  if (old.type === "date" && isObj(v)) {
    const d = v as { start: string; end?: string };
    return d.end ? `${d.start} → ${d.end}` : String(d.start ?? "");
  }
  if (old.type === "checkbox") return v ? "Yes" : "";
  if (old.type === "person" || old.type === "relation") return "";
  if (typeof v === "string" || typeof v === "number") return String(v);
  return "";
}

/** Find or create an option by name on the new def. */
function optionFor(name: string, def: PropertyDef, color?: SelectColor): string {
  const n = name.trim();
  const opts = (def.options ??= []);
  const hit = opts.find((o) => o.name.toLowerCase() === n.toLowerCase());
  if (hit) return hit.id;
  const o: SelectOption = { id: newId(), name: n, color: color ?? COLORS[(opts.length % (COLORS.length - 1)) + 1] };
  opts.push(o);
  return o.id;
}

/** Returns the converted value, or undefined to drop it. May add options to `next`. */
function convertValue(v: PropValue | undefined, old: PropertyDef, next: PropertyDef): PropValue | undefined {
  if (v === undefined || v === null) return undefined;
  const t = next.type;
  if (["created_time", "last_edited_time", "created_by", "last_edited_by"].includes(t)) return undefined;

  if (old.type === t && !SELECTS.includes(t)) return v;

  // select-like -> select-like: map by option name
  if (SELECTS.includes(old.type) && SELECTS.includes(t)) {
    const ids = (Array.isArray(v) ? v : [v]).filter((x): x is string => typeof x === "string");
    const mapped = ids
      .map((id) => {
        const o = old.options?.find((x) => x.id === id);
        if (!o) return null;
        if (old.type === t) return next.options?.some((x) => x.id === id) ? id : null; // option deleted
        return optionFor(o.name, next, o.color);
      })
      .filter((x): x is string => !!x);
    if (t === "multi_select") return mapped.length ? mapped : undefined;
    return mapped[0] ?? undefined;
  }

  const text = asText(v, old).trim();
  switch (t) {
    case "text":
    case "url":
    case "email":
    case "phone":
      return text || undefined;
    case "number": {
      if (typeof v === "number") return v;
      const n = parseFloat(text.replace(/[^0-9.\-eE]/g, ""));
      return Number.isFinite(n) ? n : undefined;
    }
    case "select":
    case "status":
      return text ? optionFor(text, next) : undefined;
    case "multi_select": {
      const parts = text.split(",").map((s) => s.trim()).filter(Boolean);
      return parts.length ? parts.map((p) => optionFor(p, next)) : undefined;
    }
    case "checkbox":
      if (typeof v === "boolean") return v;
      return /^(yes|true|1|x|done|checked)$/i.test(text) ? true : undefined;
    case "date": {
      if (old.type === "created_time" || old.type === "last_edited_time") return undefined;
      const m = /^\d{4}-\d{2}-\d{2}(T[\d:.]+Z?)?$/.exec(text);
      if (m) return { start: text };
      const d = Date.parse(text);
      return Number.isFinite(d) && text ? { start: new Date(d).toISOString().slice(0, 10) } : undefined;
    }
    case "person":
    case "relation":
      return undefined; // ids only make sense within the same type
  }
  return undefined;
}

// A property deletion or conversion can discard cell values. A schema alone is
// not an inverse. Seal only the affected cells for this editor's in-memory
// history. No journal on the server, no client-supplied cell writes. Restarting
// the server invalidates old tokens. An empty token means no values changed.
type CellChange = [row: string, prop: string, before: PropValue, after: PropValue];
const historyKey = randomBytes(32);
const stale = "This database has changed. The edit was skipped.";

function sealChanges(scope: Buffer, before: PropertyDef[], after: PropertyDef[], cells: CellChange[]) {
  const payload = Buffer.from(JSON.stringify({ before, after, cells }));
  if (payload.length > 512 * 1024) return null;
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", historyKey, nonce);
  cipher.setAAD(scope);
  return Buffer.concat([nonce, cipher.update(payload), cipher.final(), cipher.getAuthTag()]).toString("base64url");
}

function openChanges(scope: Buffer, token: string, from: PropertyDef[], to: PropertyDef[]): CellChange[] {
  if (!token) return [];
  try {
    const buf = Buffer.from(token, "base64url");
    const cipher = createDecipheriv("aes-256-gcm", historyKey, buf.subarray(0, 12));
    cipher.setAAD(scope);
    cipher.setAuthTag(buf.subarray(-16));
    const { before, after, cells } = JSON.parse(Buffer.concat([cipher.update(buf.subarray(12, -16)), cipher.final()]).toString());
    if (isDeepStrictEqual(before, to) && isDeepStrictEqual(after, from)) return cells;
  } catch {
    // Expired or invalid. Do not fall back to a lossy reverse conversion.
  }
  throw new Invalid(stale);
}

/**
 * Rewrite row values for changed or deleted properties (in the caller's transaction, rows locked).
 * Mutates `nextProps` (may add options). One read of the affected rows and one multi-row UPDATE.
 */
async function migrateRows(
  page: Page, prevProps: PropertyDef[], nextProps: PropertyDef[], userId: string, capture: boolean, replay?: string,
): Promise<string | null> {
  const dbId = page.id;
  const scope = Buffer.from(JSON.stringify([page.workspaceId, dbId, userId]));
  const restoring = replay !== undefined;
  const inverse = restoring ? openChanges(scope, replay, prevProps, nextProps) : [];
  const nextById = new Map(nextProps.map((p) => [p.id, p]));
  const changes: { old: PropertyDef; next: PropertyDef | null }[] = [];
  for (const old of prevProps) {
    if (old.id === TITLE_PROP_ID) continue;
    const next = nextById.get(old.id) ?? null;
    if (!next) {
      changes.push({ old, next: null });
      continue;
    }
    const typeChanged = old.type !== next.type;
    const relationChanged = next.type === "relation" && old.relationDatabaseId !== next.relationDatabaseId;
    const optionRemoved =
      SELECTS.includes(next.type) &&
      !typeChanged &&
      (old.options ?? []).some((o) => !(next.options ?? []).some((n) => n.id === o.id));
    if (typeChanged || relationChanged || optionRemoved) changes.push({ old, next });
  }
  if (!changes.length && !inverse.length) return "";
  // Include cells that disappeared entirely (e.g. when restoring a deleted property).
  const restore = new Map<string, Map<string, CellChange>>();
  for (const cell of inverse) {
    if (!restore.has(cell[0])) restore.set(cell[0], new Map());
    restore.get(cell[0])!.set(cell[1], cell);
  }
  const rows = await q.all<Pick<PageRow, "id" | "props" | "locked" | "deleted_at">>(
    `SELECT id, props, locked, deleted_at FROM pages WHERE database_id = $1
     AND (props ?| $2::text[] OR id = ANY($3::text[])) ORDER BY id FOR UPDATE`,
    [dbId, changes.map((c) => c.old.id), [...restore.keys()]],
  );
  // Editing the schema must not rewrite values on rows hidden from the caller.
  const rowLevels = await childLevels(rows.map((r) => r.id), userId, "edit");
  if (rows.some((r) => !rowLevels.get(r.id))) {
    throw new Invalid("Some rows with values for this property are hidden from you. No changes were made.");
  }
  // Archive before rewriting any cells, even when session undo is unavailable.
  // Include locked rows, templates and Trash, and never send their data in the listing.
  if (changes.length) {
    const archived = changes.map(({ old, next }) => ({
      id: newId(), definition: old, position: prevProps.indexOf(old), deleted: !next,
    }));
    await q.run(`WITH saved AS (
      INSERT INTO property_archives(id, database_id, definition, position, deleted, created_at)
      SELECT id, $1, definition, position, deleted, $2
      FROM jsonb_to_recordset($3::jsonb) AS a(id text, definition jsonb, position integer, deleted boolean)
      RETURNING id, definition
    ) INSERT INTO property_archive_values(archive_id, row_id, value)
      SELECT s.id, p.id, p.props -> (s.definition->>'id') FROM saved s
      JOIN pages p ON p.database_id=$1 AND p.props ? (s.definition->>'id')`, [dbId, Date.now(), json(archived)]);
  }
  const ids: string[] = [];
  const values: string[] = [];
  const cells: CellChange[] = [];
  let reversible = capture;
  for (const r of rows) {
    const props = { ...(r.props ?? {}) };
    const undo = restore.get(r.id);
    restore.delete(r.id);
    let dirty = false;
    const change = (key: string, v: PropValue | undefined) => {
      const before = props[key] ?? null;
      if (isDeepStrictEqual(before, v ?? null)) {
        // Preserve the ordinary schema migration's cleanup of empty cells.
        if (v === undefined && Object.hasOwn(props, key)) {
          delete props[key];
          dirty = true;
        }
        return;
      }
      if (r.locked || r.deleted_at != null || cells.length >= 5000) reversible = false;
      if (reversible) cells.push([r.id, key, before, v ?? null]);
      if (v == null) delete props[key];
      else props[key] = v;
      dirty = true;
    };
    for (const [, key, value, expected] of undo?.values() ?? []) {
      if (!isDeepStrictEqual(props[key] ?? null, expected)) throw new Invalid(stale);
      change(key, value);
    }
    for (const { old, next } of changes) {
      if (!Object.hasOwn(props, old.id) || undo?.has(old.id)) continue;
      const v = next && !(next.type === "relation" && old.relationDatabaseId !== next.relationDatabaseId)
        ? convertValue(props[old.id], old, next)
        : undefined;
      // A new or independently edited value would be lost by the inverse.
      const value = props[old.id];
      if (restoring && !isDeepStrictEqual(value ?? null, v ?? null) &&
        value !== "" && !(Array.isArray(value) && !value.length)) throw new Invalid(stale);
      change(old.id, v);
    }
    if (dirty) {
      ids.push(r.id);
      values.push(json(props));
    }
  }
  if (restore.size) throw new Invalid(stale);
  if (reversible && cells.length) {
    const touched = [...new Set(cells.map(([id]) => id))];
    reversible = touched.every((id) => atLeast(rowLevels.get(id), "edit"));
  }
  const token = !reversible ? null : cells.length ? sealChanges(scope, prevProps, nextProps, cells) : "";
  if (restoring && token === null) throw new Invalid(stale);
  if (ids.length) {
    await q.run("UPDATE pages p SET props = v.props::jsonb FROM unnest($1::text[], $2::text[]) AS v(id, props) WHERE p.id = v.id", [ids, values]);
  }
  return token;
}

// ---------------------------------------------------------------------------
// Routes

/** The database page and the user's level on it (both read at once), or null when they cannot see it. */
async function databaseFor(id: string, userId: string): Promise<{ page: Page; level: AccessLevel } | null> {
  const [p, level] = await Promise.all([getPage(id), pageAccess(id, userId)]);
  return p && p.kind === "database" && level ? { page: p, level } : null;
}

/**
 * The database when the user has `need` on it; otherwise answers 404 or 403. Changing the
 * schema, views and rows needs edit access.
 */
async function guardDatabase(req: import("express").Request, res: import("express").Response, need: AccessLevel): Promise<Page | null> {
  const hit = await databaseFor(req.params.id as string, req.user!.id);
  if (!hit) {
    res.status(404).json({ error: "Not found" });
    return null;
  }
  if (!atLeast(hit.level, need)) {
    res.status(403).json({ error: forbiddenMessage(hit.level, need) });
    return null;
  }
  return hit.page;
}

type ListedRow = PageRow & { shared: boolean };

/** Live rows (and row templates) of a database in order, with whether each has permission rows of its own. One query. */
function loadRows(dbId: string): Promise<ListedRow[]> {
  return q.all<ListedRow>(
    `SELECT p.*, p.sharing_unlinked OR EXISTS (SELECT 1 FROM page_permissions pp WHERE pp.page_id = p.id) AS shared
     FROM pages p WHERE p.database_id = $1 AND p.deleted_at IS NULL ORDER BY p.position, p.created_at, p.id`,
    [dbId],
  );
}

/**
 * Rows (and row templates) the user can see: rows inherit the database's access unless shared
 * on their own (those few are checked together, in one query).
 */
async function visibleRows(all: ListedRow[], userId: string, dbLevel: AccessLevel | null) {
  const own = all.filter((r) => r.shared).map((r) => r.id);
  const levels = own.length ? await accessMany(own, userId) : new Map<string, AccessLevel | null>();
  const seen = all.filter((r) => (levels.has(r.id) ? levels.get(r.id) : dbLevel)).map(({ shared: _s, ...r }) => rowToPage(r));
  return { rows: seen.filter((p) => !p.isTemplate), templates: seen.filter((p) => p.isTemplate) };
}

/** The schema of a database page, created (Name + Tags) when it has none yet. Requests at the same time create one. */
async function ensureSchema(pageId: string): Promise<DatabaseSchema> {
  const s = defaultSchema(pageId);
  await q.run("INSERT INTO databases (page_id, properties, views) VALUES ($1, $2, $3) ON CONFLICT (page_id) DO NOTHING", [
    pageId,
    json(s.properties),
    json(s.views),
  ]);
  return (await getSchema(pageId))!;
}

// Convert the editor's current table snapshot. A failed row must never leave
// a partially populated database in the sidebar.
databasesRouter.post("/pages/:id/table-database", async (req, res) => {
  const actor = req.user!.id;
  const parent = await guardDestination(res, req.params.id, actor, req.workspaceId);
  if (!parent || !guardUnlocked(res, parent)) return;
  if (parent.kind !== "page") return res.status(409).json({ error: "Choose a page for this database." });
  const { title, rows, header } = req.body ?? {};
  const width = rows?.[0]?.length;
  if (typeof title !== "string" || title.length > 2000 || typeof header !== "boolean" ||
      !Array.isArray(rows) || !rows.length || !width || rows.some(row =>
        !Array.isArray(row) || row.length !== width || row.some(value => typeof value !== "string" || value.includes("\0")))) {
    return res.status(400).json({ error: "Use a rectangular table of text cells." });
  }
  if (rows.length > 1000 || width > 100 || rows.some(row => row[0].length > 2000) ||
      (header && rows[0].some((name: string) => name.length > 200))) {
    return res.status(400).json({ error: "Use up to 1,000 rows, 100 columns, 200 characters per heading and 2,000 per row title." });
  }
  const names = new Set<string>();
  const properties: PropertyDef[] = rows[0].map((cell: string, i: number) => {
    const base = (header && cell.trim()) || (i ? `Column ${i + 1}` : "Name");
    let name = base;
    for (let n = 2; names.has(name.toLowerCase()); n++) {
      const suffix = " " + n;
      name = base.slice(0, 200 - suffix.length) + suffix;
    }
    names.add(name.toLowerCase());
    return { name, id: i ? newId() : TITLE_PROP_ID, type: "text" };
  });
  const database = await tx(async () => {
    const db = await insertPage({ parentId: parent.id, workspaceId: parent.workspaceId, kind: "database",
      title: title.trim() || "Untitled database", isPrivate: false }, actor, { index: true });
    await createDefaultDatabase(db.id, properties);
    for (let i = header ? 1 : 0; i < rows.length; i++) {
      const row: string[] = rows[i];
      const props = Object.fromEntries(row.slice(1).map((value, j) => [properties[j + 1].id, value]));
      await insertPage({ parentId: db.id, databaseId: db.id, workspaceId: db.workspaceId,
        title: row[0], position: i, props, isPrivate: false }, actor, { index: true });
    }
    return db;
  });
  emit({ type: "tree", workspaceId: database.workspaceId });
  res.json(database);
});

/** Schema-only operations still require access to the database itself. */
export async function readableDatabase(id: string, userId: string) {
  const [hit, schema] = await Promise.all([databaseFor(id, userId), getSchema(id)]);
  return hit && { ...hit, schema: schema ?? await ensureSchema(hit.page.id) };
}

/** GET /api/databases/:id -> { schema, rows, templates } */
databasesRouter.get("/databases/:id", async (req, res) => {
  const userId = req.user!.id;
  // Page, access, schema and rows in one round trip; rows are only sent when the user may see the database.
  const [hit, rows] = await Promise.all([readableDatabase(req.params.id, userId), loadRows(req.params.id)]);
  if (!hit) return res.status(404).json({ error: "Not found" });
  res.json({ schema: hit.schema, ...(await visibleRows(rows, userId, hit.level)) });
});

const recoveryWindow = 30 * 86_400_000;

// Recheck after waiting behind another writer. The request may have been
// authorized before the database was locked, trashed or unshared.
async function lockSchema(page: Page, userId: string) {
  await lock("database", page.id);
  const current = await lockLiveParent(page.id);
  if (current?.kind !== "database" || !atLeast(await pageAccess(page.id, userId), "edit")) throw new Invalid(stale);
  if (current.locked) throw new Invalid(DATABASE_LOCKED);
  return getSchema(page.id);
}

databasesRouter.get("/databases/:id/property-history", async (req, res) => {
  const page = await guardDatabase(req, res, "edit");
  if (!page) return;
  res.json(await q.all(`SELECT id, definition->>'name' AS name, definition->>'type' AS type,
    deleted, created_at AS "createdAt" FROM property_archives
    WHERE database_id=$1 AND created_at > $2 ORDER BY created_at DESC, position`,
    [page.id, Date.now() - recoveryWindow]));
});

const RESTORE_DENIED = "Some rows with saved values for this property are view only for you. " +
  "No values were restored. Ask someone who can edit those rows to restore it.";

// Restore an additive column only. A conversion, reused ID or new value must
// never cause us to replace newer work. Existing row permissions still apply:
// every row that gets a value back needs edit access, or nothing is restored and
// the saved values stay in the history for someone who can edit those rows.
// Locked rows and rows in the Trash do get their values back (the deletion
// removed them too).
databasesRouter.post("/databases/:id/property-history/:archive/restore", async (req, res) => {
  const page = await guardDatabase(req, res, "edit");
  if (!page) return;
  if (page.locked) return res.status(LOCKED).json({ error: DATABASE_LOCKED });
  const userId = req.user!.id;
  try {
    const restored = await tx(async () => {
      const schema = await lockSchema(page, userId);
      const item = await q.maybe<{ definition: PropertyDef; position: number }>(
        `SELECT definition, position FROM property_archives
         WHERE database_id=$1 AND id=$2 AND created_at > $3 FOR UPDATE`,
        [page.id, req.params.archive, Date.now() - recoveryWindow]);
      if (!schema || !item) return null;
      // Lock the target rows so their sharing is checked against what the UPDATE writes.
      const rowIds = await q.values<string>(`SELECT p.id FROM property_archive_values v
        JOIN pages p ON p.id=v.row_id AND p.database_id=$2 WHERE v.archive_id=$1 ORDER BY p.id FOR UPDATE OF p`,
        [req.params.archive, page.id]);
      const levels = await childLevels(rowIds, userId, "edit");
      if (rowIds.some((id) => !atLeast(levels.get(id), "edit"))) return { denied: true } as const;
      const prop = item.definition;
      if (schema.properties.some(p => p.id === prop.id) || await q.value(
        "SELECT EXISTS(SELECT FROM pages WHERE database_id=$1 AND props ? $2)", [page.id, prop.id])) {
        prop.id = newId();
      }
      const names = new Set(schema.properties.map(p => p.name));
      if (names.has(prop.name)) {
        const base = prop.name.slice(0, 150);
        let n = 1;
        do { prop.name = base + (n === 1 ? " (restored)" : " (restored " + n + ")"); n++; } while (names.has(prop.name));
      }
      await sameWorkspaceRelations(page, schema.properties, [prop], userId);
      schema.properties.splice(item.position, 0, prop);
      await saveSchema(schema);
      const expected = await q.value<number>("SELECT count(*)::int FROM property_archive_values WHERE archive_id=$1", [req.params.archive]);
      const restored = await q.run(`UPDATE pages p SET props = p.props || jsonb_build_object($3::text, v.value)
        FROM property_archive_values v WHERE v.archive_id=$1 AND p.id=v.row_id AND p.database_id=$2
          AND NOT (p.props ? $3)`, [req.params.archive, page.id, prop.id]);
      if (restored !== expected) {
        throw new Invalid("Some rows moved or changed. No values were restored. Return moved rows to this database and try again.");
      }
      await q.run("DELETE FROM property_archives WHERE database_id=$1 AND id=$2", [page.id, req.params.archive]);
      return prop;
    });
    if (!restored) return res.status(404).json({ error: "This property is no longer available." });
    if ("denied" in restored) return res.status(403).json({ error: RESTORE_DENIED });
    emit({ type: "database", id: page.id });
    res.json(restored);
  } catch (e) {
    if (e instanceof Invalid) return res.status(400).json({ error: e.message });
    throw e;
  }
});

// Callers check edit access and the database lock first. Row creation can
// add select options inside its own transaction, with the same conflict guard.
export async function applySchemaChange(page: Page, userId: string, b: {
  expected?: DatabaseSchema; properties?: unknown; views?: unknown; replay?: unknown; tasks?: unknown;
}) {
  return tx(async () => {
    const prev = await lockSchema(page, userId);
    if (!prev) return null;
    if (b.expected !== undefined && !isDeepStrictEqual(b.expected, prev)) throw new Invalid(stale);
    if (b.replay !== undefined && (typeof b.replay !== "string" || !b.expected)) throw new Invalid(stale);
    const properties = b.properties !== undefined ? cleanProperties(b.properties) : prev.properties;
    await sameWorkspaceRelations(page, prev.properties, properties, userId);
    const inverse = b.properties === undefined ? "" :
      await migrateRows(page, prev.properties, properties, userId, !!b.expected, b.replay);
    const views = cleanViews(b.views !== undefined ? b.views : prev.views, properties);
    const tasks = cleanTasks(b.tasks, prev.tasks, properties);
    const schema: DatabaseSchema = tasks ? { pageId: page.id, properties, views, tasks } : { pageId: page.id, properties, views };
    await saveSchema(schema);
    // Never truncate existing values, including templates and rows in the trash.
    const limited = properties.filter((p) => p.limitOne && !prev.properties.some((old) => old.id === p.id && old.limitOne));
    if (limited.length) {
      const rows = await q.values<Page["props"]>(
        "SELECT props FROM pages WHERE database_id = $1 AND props ?| $2::text[]",
        [page.id, limited.map((p) => p.id)],
      );
      for (const props of rows) for (const p of limited) checkSingleValue(p, props[p.id]);
    }
    return b.expected ? { ...schema, inverse } : schema;
  });
}

/**
 * The task setting after a schema change: the one sent (checked), else the stored one. Properties
 * that are gone or changed type are cleared, and a setting missing any of its three properties
 * is switched off (it says who is reminded and what repeats, so it must be whole).
 */
function cleanTasks(sent: unknown, prev: TaskSettings | undefined, properties: PropertyDef[]): TaskSettings | undefined {
  let t: TaskSettings | null | undefined = prev;
  if (sent !== undefined) {
    t = cleanTaskSettings(sent);
    if (!t) throw new Invalid("Invalid task setting");
    if (t.enabled && !isCompleteSetting(fitTaskSettings(t, properties))) throw new Invalid("A task database needs an Assignee, a Done and a Due property.");
  }
  if (!t) return undefined;
  const fit = fitTaskSettings(t, properties);
  return isCompleteSetting(fit) ? fit : { ...fit, enabled: false };
}

/**
 * PATCH /api/databases/:id { properties?, views?, tasks? }
 * Replaces the property list and/or the view list. Row values of properties whose type changed are
 * converted where it makes sense; values of deleted properties are removed. Returns the saved schema.
 * Changes to the same database take turns, so none is lost.
 */
databasesRouter.patch("/databases/:id", async (req, res) => {
  const page = await guardDatabase(req, res, "edit");
  if (!page) return;
  // A database lock protects properties and views. Rows remain editable.
  if (page.locked) return res.status(LOCKED).json({ error: DATABASE_LOCKED });
  const b = req.body ?? {};
  try {
    const schema = await applySchemaChange(page, req.user!.id, b);
    if (!schema) return res.status(404).json({ error: "Not a database" });
    emit({ type: "database", id: page.id });
    res.json(schema);
  } catch (e) {
    if (e instanceof Invalid) return res.status(400).json({ error: e.message });
    throw e;
  }
});

/**
 * A relation can only point at a database in the same workspace (checked for relations that
 * are new or now point somewhere else).
 */
export async function sameWorkspaceRelations(page: Page, prev: PropertyDef[], next: PropertyDef[], userId: string) {
  const before = new Map(prev.map((p) => [p.id, p.relationDatabaseId]));
  const changed = next.filter((p) => p.type === "relation" && p.relationDatabaseId && before.get(p.id) !== p.relationDatabaseId);
  if (!changed.length) return;
  const ids = changed.map((p) => p.relationDatabaseId!);
  const [targets, levels] = await Promise.all([getPages(ids), accessMany(ids, userId)]);
  for (const p of changed) {
    const target = targets.get(p.relationDatabaseId!);
    if (!target || target.deletedAt || !levels.get(target.id) || target.kind !== "database" || target.workspaceId !== page.workspaceId) {
      throw new Invalid("A relation can only point at a database in the same workspace.");
    }
  }
}

/** Duplicating these would change who can access them (thrown by duplicateTree with noWider). */
export class WiderAudience extends Error {}

/**
 * Deep-copy a page (content, database schema, children). Returns the new root. All or
 * nothing: runs in one transaction (joins the caller's).
 * `noWider`: refuse when a copy would reach someone the original doesn't, or give anyone more
 * than they have on the original (a copy inherits its new parent's access, not the original's).
 */
export async function duplicateTree(srcId: string, parentId: string | null, userId: string, overrides: Partial<Page> = {}, noWider = false): Promise<Page> {
  return atomic(async () => {
    const src = (await getPage(srcId))!;
    const copy = await insertPage(
      {
        ...src,
        id: undefined,
        parentId,
        databaseId: src.databaseId ? parentId : null,
        position: undefined,
        isTemplate: false,
        ...overrides,
      },
      userId,
    );
    if (noWider) {
      const original = await effectivePermissions(src.id);
      for (const [key, grant] of await effectivePermissions(copy.id)) {
        const prev = original.get(key)?.level;
        if (grant.level !== "none" && (!prev || prev === "none" || !atLeast(prev, grant.level))) throw new WiderAudience();
      }
    }
    await copyDoc(src.id, copy.id);
    if (src.kind === "database") await copyDatabase(src.id, copy.id);
    // Sub-pages the user cannot open (access removed there) are not copied.
    const children = await getChildren(src.id);
    const levels = await accessMany(children.map((c) => c.id), userId);
    for (const child of children) if (levels.get(child.id)) await duplicateTree(child.id, copy.id, userId, {}, noWider);
    await indexPage(copy.id);
    return copy;
  });
}

/** Row property values from a client: only known, writable properties, with sane shapes. */
function cleanRowProps(raw: unknown, schema: DatabaseSchema): Record<string, PropValue> {
  const out: Record<string, PropValue> = {};
  if (!isObj(raw)) return out;
  const byId = new Map(schema.properties.map((p) => [p.id, p]));
  for (const [k, v] of Object.entries(raw)) {
    const p = byId.get(k);
    if (!p || p.id === TITLE_PROP_ID || ["created_time", "last_edited_time", "created_by", "last_edited_by"].includes(p.type)) continue;
    if (v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean") out[k] = v;
    else if (Array.isArray(v)) out[k] = v.filter((x): x is string => typeof x === "string");
    else if (isObj(v) && typeof v.start === "string") {
      // Reminder fields stay for stampReminders, which checks them and says whose reminder it is.
      const repeat = cleanRepeat(v.repeat);
      out[k] = { ...(typeof v.end === "string" ? { start: v.start, end: v.end } : { start: v.start }), ...cleanReminderFields(v), ...(repeat ? { repeat } : {}) };
    }
  }
  return out;
}

/**
 * POST /api/databases/:id/rows { id?, title?, props?, position?, templateId? } -> Page
 * Creates a row. The client may choose the id (16 chars, [0-9a-z]) so it can show the row
 * optimistically and keep editing it while the request is in flight. `templateId`: one of this
 * database's templates, copied with its content and sub-pages (every way to add a row passes
 * the view's default template, so they all make the same page).
 */
databasesRouter.post("/databases/:id/rows", async (req, res) => {
  const b = req.body ?? {};
  const badId = b.id !== undefined && (typeof b.id !== "string" || !/^[0-9a-z]{16}$/.test(b.id));
  const id: string | undefined = b.id !== undefined && !badId ? b.id : undefined;
  // Access, schema and the id check in one round trip; errors are answered in that order.
  const [page, schema, taken] = await Promise.all([
    guardDatabase(req, res, "edit"),
    getSchema(req.params.id),
    id ? q.value("SELECT 1 FROM pages WHERE id = $1 UNION ALL SELECT 1 FROM retired_page_ids WHERE id = $1 LIMIT 1", [id]) : null,
  ]);
  if (!page) return;
  if (!schema) return res.status(404).json({ error: "Not a database" });
  if (badId) return res.status(400).json({ error: "Bad id" });
  if (taken) return res.status(409).json({ error: "Id already used" });
  let template: Page | null = null;
  if (b.templateId !== undefined) {
    template = typeof b.templateId === "string" ? await getPage(b.templateId) : null;
    if (!template || template.deletedAt || !template.isTemplate || template.parentId !== page.id || !(await pageAccess(template.id, req.user!.id))) {
      return res.status(404).json({ error: "Template not found" });
    }
  }
  const position = typeof b.position === "number" && isFinite(b.position) ? b.position : undefined;
  let row: Page;
  try {
    row = template ? await duplicateTree(template.id, page.id, req.user!.id, {
      id,
      title: str(b.title, 2000) || template.title,
      // A template's reminders become the new row's creator's.
      props: stampReminders({ ...(isObj(template.props) ? template.props : {}), ...cleanRowProps(b.props, schema) }, null, req.user!.id),
      position,
      isPrivate: false,
    }) : await insertPage(
      {
        id,
        parentId: page.id,
        databaseId: page.id,
        title: str(b.title, 2000),
        props: stampReminders(cleanRowProps(b.props, schema), null, req.user!.id),
        position,
        isPrivate: false,
      },
      req.user!.id,
      { index: true },
    );
  } catch (e) {
    // The same id sent twice at once: the second insert loses.
    if ((e as { code?: string }).code === "23505") return res.status(409).json({ error: "Id already used" });
    // The database went to the trash while this request ran: no row was added.
    if (e instanceof ParentGone) return res.status(404).json({ error: "Not found" });
    throw e;
  }
  emit({ type: "rows", databaseId: page.id, rows: [row] });
  // Sub-pages copied from the template show in the sidebar under the row.
  if (template && await q.value("SELECT 1 FROM pages WHERE parent_id = $1 AND deleted_at IS NULL LIMIT 1", [row.id])) {
    emit({ type: "tree", workspaceId: page.workspaceId });
  }
  res.json(row);
});

const MAX_BATCH = 5000;

/**
 * PATCH /api/databases/:id/rows { rows: [{ id, title?, props? }] } -> { rows: Page[] }
 * Edits many rows at once (fill, paste, clearing a range) in one transaction and one change event.
 * `props` is merged into each row's values like PATCH /pages/:id. Ids that are not live rows of
 * this database are skipped; the response lists only the rows that were updated.
 * The rows are locked while they change, so edits of the same rows at the same time never lose
 * each other's values. One read and one multi-row UPDATE, whatever the number of rows.
 */
databasesRouter.patch("/databases/:id/rows", async (req, res) => {
  const userId = req.user!.id;
  const [hit, schema] = await Promise.all([databaseFor(req.params.id, userId), getSchema(req.params.id)]);
  if (!hit) return res.status(404).json({ error: "Not found" });
  const page = hit.page;
  if (!schema) return res.status(404).json({ error: "Not a database" });
  const list = req.body?.rows;
  if (!Array.isArray(list)) return res.status(400).json({ error: "rows must be an array" });
  if (list.length > MAX_BATCH) return res.status(400).json({ error: `At most ${MAX_BATCH} rows per request` });
  // Each row needs edit access: rows inherit the database's level unless shared on their own.
  const levels = await childLevels(
    list.filter((r: any) => isObj(r) && typeof r.id === "string").map((r: any) => r.id),
    userId,
    hit.level,
  );
  const denied = [...levels.values()].find((l) => !atLeast(l, "edit"));
  if (denied !== undefined) return res.status(403).json({ error: forbiddenMessage(denied ?? "view", "edit") });
  // One change per row, in the order rows first appear; later entries for the same row win, and
  // their values are merged over the earlier ones (as if applied one after another).
  const patches = new Map<string, { title?: string; props?: Record<string, PropValue> }>();
  const expected = new Map<string, Partial<Page>>();
  for (const r of list) {
    if (!isObj(r) || typeof r.id !== "string" || (r.title === undefined && r.props === undefined)) continue;
    const p = patches.get(r.id) ?? {};
    if (isObj(r.expected)) expected.set(r.id, r.expected);
    if (r.title !== undefined) p.title = str(r.title, 2000);
    if (r.props !== undefined) p.props = { ...(p.props ?? {}), ...cleanRowProps(r.props, schema) };
    patches.set(r.id, p);
  }
  const ids = [...patches.keys()];
  const result = ids.length
    ? await tx(async () => {
        const current = new Map(
          (
            await q.all<PageRow>(
              "SELECT * FROM pages WHERE id = ANY($1::text[]) AND database_id = $2 AND deleted_at IS NULL ORDER BY id FOR UPDATE",
              [ids, page.id],
            )
          ).map((r) => [r.id, r]),
        );
        // A locked row keeps its title and values: the whole edit is refused, so nothing is half applied.
        for (const id of ids) {
          const raw = current.get(id);
          if (raw?.locked) return { locked: rowToPage(raw) };
        }
        // A bulk undo either restores every target cell or leaves the batch
        // untouched. Other cells may have changed in another session.
        for (const [id, before] of expected) {
          const row = current.get(id);
          const patch = patches.get(id)!;
          if (!row || (patch.title !== undefined && row.title !== before.title) ||
            Object.keys(patch.props ?? {}).some(k => !isDeepStrictEqual(row.props?.[k] ?? null, before.props?.[k] ?? null))) {
            return { stale: true };
          }
        }
        const live = ids.filter((id) => current.has(id));
        if (!live.length) return { rows: [] as Page[] };
        // Whose each reminder is, against the values stored now (a copy: a retried transaction starts again).
        const stamped = new Map(live.map((id) => {
          const props = patches.get(id)!.props;
          return [id, props === undefined ? undefined : stampReminders({ ...props }, current.get(id)!.props as Record<string, unknown>, userId)];
        }));
        // Values merge into the stored object; stored values that are not an object (never valid)
        // are replaced, since jsonb || would turn them into an array.
        const updated = await q.all<PageRow>(
          `UPDATE pages p SET
             title = COALESCE(v.title, p.title),
             props = CASE WHEN v.props IS NULL THEN p.props
               WHEN jsonb_typeof(p.props) = 'object' THEN p.props || v.props::jsonb
               ELSE v.props::jsonb END,
             updated_by = $4, updated_at = $5
           FROM unnest($1::text[], $2::text[], $3::text[]) AS v(id, title, props)
           WHERE p.id = v.id AND p.database_id = $6 AND p.deleted_at IS NULL
           RETURNING p.*`,
          [
            live,
            live.map((id) => patches.get(id)!.title ?? null),
            live.map((id) => {
              const props = stamped.get(id);
              return props === undefined ? null : json(props);
            }),
            userId,
            Date.now(),
            page.id,
          ],
        );
        const byId = new Map(updated.map((r) => [r.id, rowToPage(r)]));
        if (live.some((id) => patches.get(id)?.props)) await checkRowLimits(page.id, [...byId.values()]);
        await reindexTitles(live.filter((id) => patches.get(id)!.title !== undefined && patches.get(id)!.title !== current.get(id)!.title));
        return { rows: live.map((id) => byId.get(id)).filter((p): p is Page => !!p) };
      })
    : { rows: [] as Page[] };
  if ("stale" in result) return res.status(409).json({ error: stale });
  if ("locked" in result) return res.status(LOCKED).json({ error: lockedMessage(result.locked!) });
  const rows = result.rows!;
  if (rows.length) emit({ type: "rows", databaseId: page.id, rows });
  res.json({ rows });
});

/**
 * Update the search index for rows whose title changed: one UPDATE for all of them. A row that
 * was never indexed gets its entry built from scratch.
 */
async function reindexTitles(ids: string[]) {
  if (!ids.length) return;
  const done = new Set(
    await q.values<string>(
      "UPDATE search s SET title = left(p.title, 10000) FROM pages p WHERE p.id = s.page_id AND p.id = ANY($1::text[]) RETURNING s.page_id",
      [ids],
    ),
  );
  for (const id of ids) if (!done.has(id)) await indexPage(id);
}
