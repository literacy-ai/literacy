// Database helpers for agents: readable values keyed by property name, and
// converting agent input (option names, user names, plain dates) into stored values.
import { accessMany, currentWorkspace, loadChains, newId, q as sql } from "../../db.ts";
import {
  TITLE_PROP_ID,
  type DatabaseSchema,
  type DatabaseView,
  type FilterGroup,
  type FilterOp,
  type Page,
  type PropValue,
  type PropertyDef,
  type SelectColor,
  type User,
  type ViewFilter,
  type ViewSort,
} from "../../../shared/types.ts";
import { AgentError } from "./live.ts";

import * as dbModel from "../../../shared/dbModel.ts";
import { getUserSettings } from "../settings.ts";

export const READ_ONLY = ["created_time", "last_edited_time", "created_by", "last_edited_by"];
export const SELECTS = ["select", "multi_select", "status"];
const COLORS: SelectColor[] = ["gray", "brown", "orange", "yellow", "green", "blue", "purple", "pink", "red"];
const norm = (s: string) => s.trim().toLowerCase();

/** Property by id, or by name (case-insensitive). "title" always finds the title property. */
export function findProp(schema: DatabaseSchema, key: string): PropertyDef | undefined {
  return (
    schema.properties.find((p) => p.id === key) ??
    schema.properties.find((p) => norm(p.name) === norm(key)) ??
    (norm(key) === "title" ? schema.properties.find((p) => p.id === TITLE_PROP_ID) : undefined)
  );
}

export function mustProp(schema: DatabaseSchema, key: string): PropertyDef {
  const p = findProp(schema, key);
  if (!p) throw new AgentError(400, `Unknown property "${key}". Properties: ${schema.properties.map((x) => x.name).join(", ")}`);
  return p;
}

export function mustView(schema: DatabaseSchema, key: string): DatabaseView {
  const v = schema.views.find((x) => x.id === key) ?? schema.views.find((x) => norm(x.name) === norm(key));
  if (!v) throw new AgentError(400, `Unknown view "${key}". Views: ${schema.views.map((x) => x.name).join(", ")}`);
  return v;
}

// ---- reading

/**
 * What reading and converting values needs: the workspace's people, the caller, and the titles of
 * pages that relations point to (loaded by loadTitles; null for pages the caller cannot see).
 */
export type Ctx = { users: User[]; userId: string; baseUrl: string; titles?: Map<string, string | null> };

/** Load the titles of these pages as the caller may see them into ctx (one query for all). */
export async function loadTitles(ctx: Ctx, ids: Iterable<unknown>) {
  const titles = (ctx.titles ??= new Map());
  const want = [...new Set([...ids].filter((id): id is string => typeof id === "string" && !!id && !titles.has(id)))];
  if (!want.length) return;
  const { nodes, access } = await loadChains(ctx.userId, want);
  for (const id of want) {
    const p = nodes.get(id);
    titles.set(id, p && !p.deletedAt && access(id) ? p.title || "Untitled" : null);
  }
}

/** A loaded title (see loadTitles), or null. */
function pageTitle(id: string, ctx: Ctx) {
  return ctx.titles?.get(id) ?? null;
}

/** The pages the relation values of these rows point to. */
function relationTargets(rows: Page[], schema: DatabaseSchema): string[] {
  const out: string[] = [];
  for (const p of schema.properties) {
    if (p.type !== "relation") continue;
    for (const row of rows) {
      const v = dbModel.getValue(row, p);
      if (Array.isArray(v)) for (const id of v) if (typeof id === "string") out.push(id);
    }
  }
  return out;
}

export function readable(row: Page, prop: PropertyDef, ctx: Ctx): unknown {
  const v = dbModel.getValue(row, prop);
  const userName = (id: string) => ctx.users.find((u) => u.id === id)?.name ?? id;
  switch (prop.type) {
    case "select":
    case "status":
      return prop.options?.find((o) => o.id === v)?.name ?? null;
    case "multi_select":
      return (Array.isArray(v) ? v : []).map((id) => prop.options?.find((o) => o.id === id)?.name).filter(Boolean);
    case "person":
    case "created_by":
    case "last_edited_by":
      return (Array.isArray(v) ? v : []).map(userName);
    case "relation":
      return (Array.isArray(v) ? v : []).map((id) => ({ id, title: pageTitle(id, ctx) })).filter((r) => r.title !== null);
    case "created_time":
    case "last_edited_time":
      return typeof v === "number" ? new Date(v).toISOString() : null;
    case "date":
      if (v && typeof v === "object" && !Array.isArray(v)) return v.end ? { start: v.start, end: v.end } : v.start;
      return null;
    case "checkbox":
      return v === true;
    case "number":
      return typeof v === "number" ? v : null;
  }
  return v ?? (prop.id === TITLE_PROP_ID ? "" : null);
}

/** A row with values by property name (relation titles included). */
export async function readableRow(row: Page, schema: DatabaseSchema, ctx: Ctx) {
  return (await readableRows([row], schema, ctx))[0];
}

/** readableRow for many rows (relation titles loaded at once). */
export async function readableRows(rows: Page[], schema: DatabaseSchema, ctx: Ctx) {
  await loadTitles(ctx, relationTargets(rows, schema));
  return rows.map((r) => readableRowLoaded(r, schema, ctx));
}

function readableRowLoaded(row: Page, schema: DatabaseSchema, ctx: Ctx) {
  const properties: Record<string, unknown> = {};
  for (const p of schema.properties) if (p.id !== TITLE_PROP_ID) properties[p.name] = readable(row, p, ctx);
  return {
    id: row.id,
    title: row.title,
    icon: row.icon ?? undefined,
    url: `${ctx.baseUrl}/p/${row.id}`,
    properties,
    createdAt: new Date(row.createdAt).toISOString(),
    updatedAt: new Date(row.updatedAt).toISOString(),
  };
}

export async function describeSchema(page: Page, schema: DatabaseSchema, ctx: Ctx) {
  await loadTitles(ctx, schema.properties.map((p) => p.relationDatabaseId));
  const name = (id?: string) => (id ? schema.properties.find((p) => p.id === id)?.name ?? id : undefined);
  function describeFilter(f: FilterGroup | ViewFilter): object {
    if (dbModel.isFilterGroup(f)) return { op: f.op, items: f.items.map(describeFilter) };
    return { property: name(f.propId), op: f.op, value: filterValueReadable(schema, f) };
  }
  return {
    id: page.id,
    title: page.title,
    icon: page.icon ?? undefined,
    url: `${ctx.baseUrl}/p/${page.id}`,
    properties: schema.properties.map((p) => ({
      id: p.id,
      name: p.name,
      type: p.id === TITLE_PROP_ID ? "title" : p.type,
      ...(p.options ? { options: p.options.map((o) => ({ id: o.id, name: o.name, color: o.color })) } : {}),
      ...(p.numberFormat ? { numberFormat: p.numberFormat } : {}),
      ...(p.limitOne ? { limitOne: true } : {}),
      ...(p.relationDatabaseId ? { relationDatabaseId: p.relationDatabaseId, relationDatabaseTitle: pageTitle(p.relationDatabaseId, ctx) } : {}),
      ...(READ_ONLY.includes(p.type) ? { readOnly: true } : {}),
    })),
    views: schema.views.map((v) => ({
      id: v.id,
      name: v.name,
      type: v.type,
      filters: v.filters.map(describeFilter),
      ...(v.advanced ? { advanced: describeFilter(v.advanced) } : {}),
      sorts: v.sorts.map((s) => ({ property: name(s.propId), direction: s.dir })),
      ...(v.groupBy ? { groupBy: name(v.groupBy) } : {}),
      ...(v.dateProp ? { dateProperty: name(v.dateProp) } : {}),
      hidden: v.hidden.map(name),
      order: v.order.map(name),
      ...Object.fromEntries(viewOptions.filter((k) => v[k] !== undefined).map((k) => [k, v[k]])),
      ...(v.calcs ? { calcs: Object.fromEntries(Object.entries(v.calcs).map(([id, fn]) => [name(id), fn])) } : {}),
      ...(v.freezeTo ? { freezeTo: name(v.freezeTo) } : {}),
      ...(v.wrap ? { wrap: v.wrap.map(name) } : {}),
    })),
  };
}

function filterValueReadable(schema: DatabaseSchema, f: ViewFilter): unknown {
  const p = schema.properties.find((x) => x.id === f.propId);
  if (p && SELECTS.includes(p.type)) {
    const label = (id: string) => p.options?.find(o => o.id === id)?.name ?? id;
    if (Array.isArray(f.value)) return f.value.map(label);
    if (typeof f.value === "string") return label(f.value);
  }
  return f.value;
}

const viewOptions = [
  "wrapAll", "verticalLines", "showIcon", "cardPreview", "cardSize", "fitImage",
  "colorColumns", "hideEmptyGroups", "calendarMode", "showWeekends", "weekStartsMonday",
] as const;

/** Convert property references and reject invalid settings before saving a replacement view. */
export function viewLayout(schema: DatabaseSchema, b: Record<string, unknown>) {
  const out: Record<string, unknown> = {};
  const byId = new Map(schema.properties.map((p) => [p.id, p]));
  const clean = dbModel.cleanViewExtras(Object.fromEntries(viewOptions.map((k) => [k, b[k]])), byId);
  for (const key of viewOptions) {
    if (b[key] === undefined) continue;
    if (b[key] !== null && clean[key] === undefined) throw new AgentError(400, `Invalid ${key}`);
    out[key] = clean[key];
  }
  const propertyId = (key: unknown) => {
    if (typeof key !== "string") throw new AgentError(400, "Expected a property name or id");
    return mustProp(schema, key).id;
  };
  if (b.freezeTo !== undefined) out.freezeTo = b.freezeTo === null ? undefined : propertyId(b.freezeTo);
  if (b.wrap !== undefined) {
    if (!Array.isArray(b.wrap)) throw new AgentError(400, "wrap must be a list of properties");
    out.wrap = b.wrap.map(propertyId);
  }
  if (b.calcs !== undefined) {
    if (!b.calcs || typeof b.calcs !== "object" || Array.isArray(b.calcs)) throw new AgentError(400, "calcs must map properties to calculations");
    const calcs = Object.fromEntries(Object.entries(b.calcs).map(([key, fn]) => [propertyId(key), fn]));
    const valid = dbModel.cleanViewExtras({ calcs }, byId).calcs ?? {};
    if (Object.keys(valid).length !== Object.keys(calcs).length) throw new AgentError(400, "Invalid calculation for this property type");
    out.calcs = valid;
  }
  return out;
}

// ---- writing

export function pageIdFrom(v: unknown): string {
  const s = String(v ?? "").trim();
  const m = /(?:\/p\/|literacy:)([a-z0-9]+)/.exec(s);
  return m ? m[1] : s;
}

function findUser(users: User[], key: string): User {
  const k = norm(key);
  const u = users.find((x) => x.id === key) ?? users.find((x) => x.email.toLowerCase() === k) ?? users.find((x) => norm(x.name) === k);
  if (!u) throw new AgentError(400, `Unknown person "${key}". Use list_users to see workspace members.`);
  return u;
}

/** Option id for a name or id. Creates the option (on `prop`, a mutable copy) when `create` is set. */
function optionId(prop: PropertyDef, key: string, create: boolean, changed: { v: boolean }): string {
  const k = String(key);
  const hit = prop.options?.find((o) => o.id === k) ?? prop.options?.find((o) => norm(o.name) === norm(k));
  if (hit) return hit.id;
  if (!create || !k.trim()) {
    throw new AgentError(400, `"${k}" is not an option of "${prop.name}". Options: ${(prop.options ?? []).map((o) => o.name).join(", ") || "(none)"}`);
  }
  const opts = (prop.options ??= []);
  const o = { id: newId(), name: k.trim().slice(0, 200), color: COLORS[opts.length % COLORS.length] };
  opts.push(o);
  changed.v = true;
  return o.id;
}

async function relationId(prop: PropertyDef, key: string, userId: string): Promise<string> {
  const id = pageIdFrom(key);
  const { nodes, access } = await loadChains(userId, [id]);
  const p = nodes.get(id);
  // A page of this workspace, and a row of the related database when the property names one
  // (a row's parent is its database), like a relation picked in the app.
  if (p && !p.deletedAt && access(id) && p.workspaceId === currentWorkspace()
    && (!prop.relationDatabaseId || p.parentId === prop.relationDatabaseId)) return p.id;
  if (prop.relationDatabaseId) {
    // Only rows the caller can see: a title match must not reveal rows of someone's private database.
    const ids = await sql.values<string>(
      "SELECT id FROM pages WHERE database_id = $1 AND deleted_at IS NULL AND lower(title) = lower($2) ORDER BY created_at, id LIMIT 20",
      [prop.relationDatabaseId, String(key).trim()],
    );
    const levels = await accessMany(ids, userId);
    const hit = ids.find((r) => levels.get(r));
    if (hit) return hit;
  }
  throw new AgentError(400, `Related page "${key}" not found for "${prop.name}". Use a page id or the exact title of a row in the related database.`);
}

function toDate(v: unknown, prop: PropertyDef): { start: string; end?: string } | null {
  if (v === null || v === "") return null;
  const one = (x: unknown) => {
    const s = String(x).trim();
    if (/^\d{4}-\d{2}-\d{2}(T[\d:.]+(Z|[+-]\d{2}:?\d{2})?)?$/.test(s)) return s;
    const t = Date.parse(s);
    if (!Number.isFinite(t)) throw new AgentError(400, `"${s}" is not a date for "${prop.name}". Use YYYY-MM-DD or an ISO datetime.`);
    return new Date(t).toISOString().slice(0, 10);
  };
  if (typeof v === "object" && !Array.isArray(v)) {
    const o = v as { start?: unknown; end?: unknown };
    if (!o.start) throw new AgentError(400, `Date for "${prop.name}" needs a start`);
    return o.end ? { start: one(o.start), end: one(o.end) } : { start: one(o.start) };
  }
  return { start: one(v) };
}

const list = (v: unknown): string[] =>
  v === null || v === undefined || v === ""
    ? []
    : Array.isArray(v)
      ? v.map(String)
      : String(v)
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);

/** Convert one agent-supplied value to the stored shape. `undefined` means clear. */
export async function toStored(prop: PropertyDef, v: unknown, ctx: Ctx, changed: { v: boolean }, createOptions = true): Promise<PropValue | undefined> {
  if (READ_ONLY.includes(prop.type)) throw new AgentError(400, `"${prop.name}" is computed (${prop.type}) and cannot be set`);
  if (v === null || v === undefined) return undefined;
  switch (prop.type) {
    case "text":
    case "url":
    case "email":
    case "phone":
      return String(v);
    case "number": {
      if (v === "") return undefined;
      const n = typeof v === "number" ? v : parseFloat(String(v).replace(/[^0-9.\-eE]/g, ""));
      if (!Number.isFinite(n)) throw new AgentError(400, `"${String(v)}" is not a number for "${prop.name}"`);
      return n;
    }
    case "checkbox":
      return v === true || /^(true|yes|1|x|checked|done)$/i.test(String(v));
    case "select":
    case "status":
      return v === "" ? undefined : optionId(prop, String(v), createOptions, changed);
    case "multi_select": {
      const ids = [...new Set(list(v).map((k) => optionId(prop, k, createOptions, changed)))];
      return ids.length ? ids : undefined;
    }
    case "date":
      return toDate(v, prop) ?? undefined;
    case "person": {
      const ids = [...new Set(list(v).map((k) => findUser(ctx.users, k).id))];
      return ids.length ? ids : undefined;
    }
    case "relation": {
      const raw = Array.isArray(v) ? v.map((x) => (x && typeof x === "object" ? (x as any).id : x)) : list(v);
      const ids: string[] = [];
      for (const k of raw) {
        const id = await relationId(prop, String(k), ctx.userId);
        if (!ids.includes(id)) ids.push(id);
      }
      return ids.length ? ids : undefined;
    }
  }
  return undefined;
}

/**
 * Agent property map -> { title?, props patch, schema changed }. Keys are property
 * names or ids. `schema` is a copy and may gain new select options.
 */
export async function convertProps(schema: DatabaseSchema, input: Record<string, unknown>, ctx: Ctx) {
  const changed = { v: false };
  const props: Record<string, PropValue | null> = {};
  let title: string | undefined;
  for (const [key, v] of Object.entries(input ?? {})) {
    const prop = mustProp(schema, key);
    if (prop.id === TITLE_PROP_ID) {
      title = v === null || v === undefined ? "" : String(v);
      continue;
    }
    const sv = await toStored(prop, v, ctx, changed);
    if (prop.limitOne && Array.isArray(sv) && sv.length > 1) throw new AgentError(400, `"${prop.name}" allows only one selection.`);
    props[prop.id] = sv === undefined ? null : sv;
  }
  return { title, props, schemaChanged: changed.v };
}

// ---- querying

export type FilterIn = { property: string; op: string; value?: unknown };
export type SortIn = { property: string; direction?: string };

function convertFilter(schema: DatabaseSchema, f: FilterIn, ctx: Ctx): ViewFilter {
  if (!f || typeof f.property !== "string" || typeof f.op !== "string" || "items" in f)
    throw new AgentError(400, "A filter needs a property and an operator");
  const prop = mustProp(schema, f.property);
  const op = f.op as FilterOp;
  const valid = dbModel.filterOps(prop.type, prop.id === TITLE_PROP_ID);
  // Checkbox filters also accept the aliases is_checked and is_not_checked.
  const checkboxAlias = prop.type === "checkbox" && (op === "is_checked" || op === "is_not_checked");
  if (!checkboxAlias && !valid.includes(op))
    throw new AgentError(400, `Invalid filter op "${op}" for "${prop.name}". Use ${valid.join(", ")}`);
  const rule = { propId: prop.id, op };
  if (!dbModel.opNeedsValue(op)) return rule;

  const v = f.value;
  const invalid = () => new AgentError(400, `Invalid value for "${prop.name}" ${op}`);
  if (v === undefined || v === null || v === "") throw invalid();
  const people = ["person", "created_by", "last_edited_by"].includes(prop.type);
  if (SELECTS.includes(prop.type) || people || prop.type === "relation") {
    const convert = (item: unknown) => {
      if (typeof item !== "string" || !item.trim()) throw invalid();
      if (people) return norm(item) === "me" ? "me" : findUser(ctx.users, item).id;
      if (prop.type === "relation") return pageIdFrom(item);
      if (prop.type === "status" && item.startsWith("group:") && dbModel.isStatusGroup(item.slice(6))) return item;
      return optionId(prop, item, false, { v: false });
    };
    if (Array.isArray(v) && !v.length) throw invalid();
    return { ...rule, value: Array.isArray(v) ? v.map(convert) : convert(v) };
  }
  if (Array.isArray(v)) throw invalid();
  if (prop.type === "checkbox") {
    if (typeof v !== "boolean") throw invalid();
    return { ...rule, value: v };
  }
  if (prop.type === "number") {
    if ((typeof v !== "number" && (typeof v !== "string" || !v.trim())) || !Number.isFinite(Number(v))) throw invalid();
    return { ...rule, value: Number(v) };
  }
  if (["date", "created_time", "last_edited_time"].includes(prop.type)) {
    if (op === "relative") {
      if (typeof v !== "string" || !dbModel.parseRelative(v)) throw invalid();
      return { ...rule, value: v };
    }
    const day = (x: unknown) => {
      if (typeof x !== "string" || !x.trim()) throw invalid();
      return dbModel.RELATIVE_DAYS.some(d => d === x) ? x : toDate(x, prop)!.start;
    };
    if (op === "between") {
      if (typeof v !== "object" || !("start" in v) || !("end" in v)) throw invalid();
      return { ...rule, value: { start: day(v.start), end: day(v.end) } };
    }
    return { ...rule, value: day(typeof v === "object" && "start" in v ? v.start : v) };
  }
  if (typeof v === "object") throw invalid();
  return { ...rule, value: String(v) };
}

export function convertFilters(schema: DatabaseSchema, filters: FilterIn[], ctx: Ctx): ViewFilter[] {
  if (!Array.isArray(filters)) throw new AgentError(400, "filters must be a list");
  return filters.map(f => convertFilter(schema, f, ctx));
}

// Reject malformed groups before the storage cleaner could silently drop rules.
export function convertGroup(schema: DatabaseSchema, group: unknown, ctx: Ctx, depth = 1): FilterGroup {
  if (!group || typeof group !== "object" || !("op" in group) || (group.op !== "and" && group.op !== "or") ||
      !("items" in group) || !Array.isArray(group.items) || !group.items.length || group.items.length > 50 || depth > 3)
    throw new AgentError(400, "Use an and/or group with 1-50 items, at most three levels deep");
  return {
    op: group.op,
    items: group.items.map(f => f && typeof f === "object" && "items" in f
      ? convertGroup(schema, f, ctx, depth + 1)
      : convertFilter(schema, f, ctx)),
  };
}

export function convertSorts(schema: DatabaseSchema, sorts: SortIn[]): ViewSort[] {
  return sorts.map((s) => ({ propId: mustProp(schema, s.property).id, dir: String(s.direction ?? "asc").toLowerCase().startsWith("desc") ? "desc" : "asc" }));
}

export async function queryRows(
  schema: DatabaseSchema,
  rows: Page[],
  q: { filters?: FilterIn[]; advanced?: unknown; sorts?: SortIn[]; view?: string; search?: string; limit?: number; offset?: number },
  ctx: Ctx,
) {
  const base = q.view ? mustView(schema, q.view) : null;
  const advanced = q.advanced == null ? undefined : convertGroup(schema, q.advanced, ctx);
  const view: DatabaseView = {
    id: "query",
    weekStartsMonday: base?.weekStartsMonday,
    advanced: base?.advanced && advanced ? { op: "and", items: [base.advanced, advanced] } : base?.advanced ?? advanced,
    name: "query",
    type: "table",
    filters: [...(base?.filters ?? []), ...convertFilters(schema, q.filters ?? [], ctx)],
    sorts: q.sorts?.length ? convertSorts(schema, q.sorts) : base?.sorts ?? [],
    hidden: [],
    widths: {},
    order: [],
  };
  function needsCalendar(rule: FilterGroup | ViewFilter): boolean {
    if (dbModel.isFilterGroup(rule)) return rule.items.some(needsCalendar);
    const p = schema.properties.find(p => p.id === rule.propId);
    return !!p && ["date", "created_time", "last_edited_time"].includes(p.type);
  }
  const temporal = view.filters.some(needsCalendar) || (view.advanced && needsCalendar(view.advanced));
  const prefs = temporal ? await getUserSettings(ctx.userId) : undefined;
  const all = dbModel.applyView(rows, schema, view, ctx.users, q.search ?? "", ctx.userId, prefs?.startWeekOnMonday, prefs?.timezone);
  const offset = Math.max(0, Math.floor(Number(q.offset ?? 0)) || 0);
  const limit = Math.min(200, Math.max(1, Math.floor(Number(q.limit ?? 50)) || 50));
  const page = all.slice(offset, offset + limit);
  return {
    total: all.length,
    offset,
    returned: page.length,
    hasMore: offset + page.length < all.length,
    rows: await readableRows(page, schema, ctx),
  };
}
