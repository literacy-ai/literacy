// Database queries and optimistic mutations.
import { useSyncExternalStore } from "react";
import { useQuery } from "@tanstack/react-query";
import { api, currentWorkspaceId, keys, queryClient, untilOnline, type Bootstrap, type PageDetail } from "../../lib/api";
import { currentPageId } from "../../lib/router";
import { trackSave } from "../../lib/saveTracker";
import { recordUndo } from "../../lib/undo";
import { mergeSchema, sameValue } from "./schemaHistory";
import { closeDeletedPage } from "../../lib/pageTabs";
import { toast } from "../../components/Toast";
import type { DatabaseSchema, DatabaseView, LinkedRules, Page, PropValue, PropertyDef } from "../../../../shared/types";

/** A random id for an optimistic row (same shape as shared/dbModel's, which is not loaded here). */
function newId() {
  const a = "0123456789abcdefghijklmnopqrstuvwxyz";
  let s = "";
  for (const b of crypto.getRandomValues(new Uint8Array(16))) s += a[b % 36];
  return s;
}

export type DbData = { schema: DatabaseSchema; rows: Page[]; templates: Page[] };

// Writes in flight per database. Fetches wait for them so a refetch never returns
// data older than what we already applied optimistically.
const pending = new Map<string, Set<Promise<unknown>>>();

function track<T>(dbId: string, p: Promise<T>): Promise<T> {
  let set = pending.get(dbId);
  if (!set) pending.set(dbId, (set = new Set()));
  set.add(p);
  const done = () => {
    set!.delete(p);
    if (!set!.size) pending.delete(dbId);
  };
  p.then(done, done);
  return p;
}

async function fetchDatabase(id: string) {
  for (let i = 0; i < 20 && pending.get(id)?.size; i++) await Promise.allSettled([...pending.get(id)!]);
  const d = await api<DbData>(`databases/${id}`);
  // A "rows" event may have brought a newer version while the response was on its way, and edits
  // may have started meanwhile: keep both.
  const fresh = (r: Page) => {
    const k = known.get(r.id);
    if (k && k.updatedAt > r.updatedAt && !k.deletedAt) r = k;
    else known.set(r.id, r);
    removed.delete(r.id); // restored from the trash
    return unacked.has(r.id) ? rebase(r) : r;
  };
  return { ...d, rows: d.rows.map(fresh), templates: d.templates.map(fresh) };
}

/** Start loading a database's rows early (a fresh cached copy is kept as is). */
export function prefetchDatabase(id: string) {
  void queryClient.prefetchQuery({ queryKey: keys.database(id), queryFn: () => fetchDatabase(id) });
}

export function useDatabase(id: string | null | undefined, initialSchema?: DatabaseSchema) {
  return useQuery({
    queryKey: keys.database(id ?? ""),
    queryFn: () => fetchDatabase(id!),
    enabled: !!id,
    placeholderData: initialSchema ? { schema: initialSchema, rows: [], templates: [] } : undefined,
  });
}

/** Query options for a database's rows, for reading several databases at once (useQueries). */
export function databaseQuery(id: string) {
  return { queryKey: keys.database(id), queryFn: () => fetchDatabase(id) };
}

function failed(dbId: string, e: unknown) {
  toast(e instanceof Error ? e.message : "Something went wrong");
  queryClient.invalidateQueries({ queryKey: keys.database(dbId) });
  queryClient.invalidateQueries({ queryKey: ["page"] });
}

function getData(dbId: string) {
  return queryClient.getQueryData<DbData>(keys.database(dbId));
}

/** Keep any cached page detail that embeds this schema (the database page and its rows) in sync. */
function syncPageSchemas(schema: DatabaseSchema) {
  for (const [key, d] of queryClient.getQueriesData<PageDetail>({ queryKey: ["page"] })) {
    if (d?.database?.pageId === schema.pageId) queryClient.setQueryData<PageDetail>(key, { ...d, database: schema });
  }
}

// Schema writes are serialized per database so they reach the server in order.
const chains = new Map<string, Promise<DatabaseSchema | undefined>>();

function currentSchema(dbId: string): DatabaseSchema | null {
  const d = getData(dbId);
  if (d) return d.schema;
  for (const [, pd] of queryClient.getQueriesData<PageDetail>({ queryKey: ["page"] })) {
    if (pd?.database?.pageId === dbId) return pd.database;
  }
  return null;
}

function activeRow(dbId: string) {
  const params = new URLSearchParams(location.search);
  const id = params.get("p") || params.get("peek") || currentPageId(location.pathname);
  return id && id !== dbId && rowInCache(dbId, id)?.databaseId === dbId ? id : undefined;
}

function showSchema(schema: DatabaseSchema) {
  const key = keys.database(schema.pageId);
  queryClient.cancelQueries({ queryKey: key });
  queryClient.setQueryData<DbData>(key, (d) => d ? { ...d, schema } : d);
  syncPageSchemas(schema);
}

const stale = "This database has changed. The edit was skipped.";

/** A single edit of a view or property. Replay the change against the latest
 * schema, and check it again under the server lock before applying it. */
export function updateSchema(dbId: string, fn: (s: DatabaseSchema) => DatabaseSchema, opts: { props?: boolean; hostId?: string; onSaved?: () => void; onError?: () => void } = {}) {
  const prev = currentSchema(dbId);
  if (!prev) return Promise.resolve();
  let from = prev, to = fn(prev);
  if (sameValue(from, to)) {
    opts.onSaved?.();
    return Promise.resolve();
  }
  const workspace = currentWorkspaceId();
  const props = opts.props ?? !sameValue(from.properties, to.properties);
  let inverse: string | null | undefined;
  const history = record({ dbId: opts.hostId ?? dbId, schema: true, rowId: opts.hostId ? undefined : activeRow(dbId), undo: () => apply("undo"), redo: () => apply("redo") });

  function apply(direction?: "undo" | "redo") {
    const undo = direction === "undo";
    const pendingSchema = chains.get(dbId);
    const live = currentSchema(dbId);
    const optimistic = live && mergeSchema(live, undo ? to : from, undo ? from : to);
    if (!live || (!optimistic && !pendingSchema) || (direction && localDbs.has(dbId))) {
      history?.remove();
      toast(stale);
      return Promise.resolve();
    }
    if (optimistic) showSchema(optimistic);
    // A paste may create options and fill cells together. Undo clears the cells
    // before removing the options. The row writes wait for earlier schema saves.
    const waits = props ? [...(pending.get(dbId) ?? [])] : [];
    const save = async () => {
      const actual = pendingSchema ? await pendingSchema : live;
      if (!actual || workspace !== currentWorkspaceId()) return;
      const target = mergeSchema(actual, undo ? to : from, undo ? from : to);
      if (!target) throw new Error(stale);
      if (direction && props && inverse == null) throw new Error("This property change can't be reversed safely.");
      if (waits.length) await Promise.allSettled(waits);
      const { inverse: token, ...saved } = await api<DatabaseSchema & { inverse?: string | null }>(`databases/${dbId}`, {
        method: "PATCH",
        keepalive: true,
        workspace: workspace ?? undefined,
        body: {
          expected: actual,
          views: target.views,
          properties: props ? target.properties : undefined,
          // Only a change of the task setting sends it (the server keeps it otherwise). Undoing
          // the first setup has none to go back to: it switches Tasks off.
          tasks: sameValue(from.tasks, to.tasks) ? undefined : target.tasks ?? { enabled: false, assignee: "", done: "", due: "" },
          replay: direction ? inverse : undefined,
        },
      });
      inverse = token;
      if (!direction) {
        // Use canonical definitions, including options generated by a conversion.
        from = actual;
        to = saved;
        if (sameValue(from, to)) history?.remove();
        opts.onSaved?.();
      }
      return saved;
    };
    const p = trackSave(save()).catch((e) => {
      if (!direction) opts.onError?.();
      failed(dbId, e);
      return undefined;
    });
    track(dbId, p);
    chains.set(dbId, p);
    return p.then((saved) => {
      if (!saved) history?.remove();
      if (chains.get(dbId) !== p) return;
      chains.delete(dbId);
      if (saved && workspace === currentWorkspaceId() && !sameValue(optimistic, saved)) showSchema(saved);
      if (props || !saved) queryClient.invalidateQueries({ queryKey: keys.database(dbId) });
    });
  }
  return apply();
}

// Each user tries filters, sorts and grouping locally until reload or an explicit save,
// on the database page and in embedded views alike. Layout settings are saved for everyone.
const ruleFields = ["filters", "advanced", "sorts", "groupBy", "groupSort", "hiddenGroups", "groupOrder", "hideEmptyGroups", "dateGrouping"] as const satisfies readonly (keyof LinkedRules)[];
type LocalRules = Partial<LinkedRules>;
const ruleDefaults: Partial<Record<keyof LinkedRules, unknown>> = { groupSort: "manual", dateGrouping: "relative" };

/** Turning a setting on and off again matches the saved view, so the personal notice goes away. */
function sameRule(k: keyof LinkedRules, a: unknown, b: unknown) {
  const unset = (v: unknown) => v === undefined || v === false || (Array.isArray(v) && !v.length) || v === ruleDefaults[k];
  return sameValue(a, b) || (unset(a) && unset(b));
}

// An embedded tab has its own undo context and independent rules. Its layout,
// columns and rows still come from the source. Only the opaque key is saved.
function inlineView(id: string) {
  const match = /^inline:([^:]+):([a-f0-9]{32}\.[a-f0-9]{32}):(.+)$/.exec(id);
  return match ? { hostId: match[1], key: match[2], sourceId: match[3] } : null;
}

function copyRules(r: LinkedRules): LinkedRules {
  const { filters, advanced, sorts, groupBy, hiddenGroups, groupOrder, groupSort, hideEmptyGroups, dateGrouping } = r;
  // Include absent settings to clear any corresponding source settings.
  return { filters, advanced, sorts, groupBy, hiddenGroups, groupOrder, groupSort, hideEmptyGroups, dateGrouping };
}

export function linkedView(view: DatabaseView, key?: string): DatabaseView {
  const rules = key && view.linked?.[key];
  return rules ? { ...view, ...copyRules(rules) } : view;
}
const localDbs = new Set<string>();
const localViews = new Map<string, Record<string, LocalRules>>();
const localListeners = new Set<() => void>();

function localKey(dbId: string) {
  const userId = queryClient.getQueryData<Bootstrap>(keys.bootstrap)?.user.id;
  return `${userId}:${currentWorkspaceId()}:${dbId}`;
}

/** Readers and locked databases cannot save layout changes or publish rules. */
export function setLocalViews(dbId: string, on: boolean) {
  if (on) localDbs.add(dbId);
  else localDbs.delete(dbId);
}

function setLocalRules(dbId: string, viewId: string, patch?: LocalRules) {
  const key = localKey(dbId);
  const old = localViews.get(key)?.[viewId];
  // An unset key (e.g. groupBy: undefined after "Remove grouping") overrides the saved view, so it counts.
  const sameKeys = !old || !patch || (Object.keys(old).length === Object.keys(patch).length && Object.keys(patch).every(k => k in old));
  if (sameValue(old, patch) && sameKeys) return;
  record({ dbId: inlineView(viewId)?.hostId ?? dbId, undo: () => setLocalRules(dbId, viewId, old), redo: () => setLocalRules(dbId, viewId, patch) });
  const next = { ...localViews.get(key) };
  if (patch) next[viewId] = patch;
  else delete next[viewId];
  if (Object.keys(next).length) localViews.set(key, next);
  else localViews.delete(key);
  for (const cb of localListeners) cb();
}

export function personalRules(dbId: string, viewId: string, action: "reset" | "publish" | "source") {
  if (action === "reset") return setLocalRules(dbId, viewId);
  const inline = inlineView(viewId);
  if (action === "source") {
    if (!inline) return;
    return updateSchema(dbId, s => ({
      ...s,
      views: s.views.map(v => {
        if (v.id !== inline.sourceId) return v;
        const linked = { ...v.linked };
        delete linked[inline.key];
        return { ...v, linked: Object.keys(linked).length ? linked : undefined };
      }),
    }), { hostId: inline.hostId });
  }
  const rules = localViews.get(localKey(dbId))?.[viewId];
  if (!rules || localDbs.has(dbId)) return;
  return undoGroup(() => {
    // Keep edits made while publication is pending private. Only leave
    // personal mode if the exact set of rules we published is still active.
    let undone = false;
    const local = record({
      dbId: inline?.hostId ?? dbId,
      undo: () => { undone = true; setLocalRules(dbId, viewId, rules); },
      redo: () => { undone = false; setLocalRules(dbId, viewId); },
    });
    return updateSchema(dbId, s => ({
      ...s,
      views: s.views.map(v => {
        if (!inline) return v.id === viewId ? { ...v, ...rules } : v;
        if (v.id !== inline.sourceId) return v;
        const snapshot = copyRules({ ...linkedView(v, inline.key), ...rules });
        return { ...v, linked: { ...v.linked, [inline.key]: snapshot } };
      }),
    }), {
      hostId: inline?.hostId,
      onSaved: () => {
        if (!undone && localViews.get(localKey(dbId))?.[viewId] === rules) replay(() => setLocalRules(dbId, viewId));
      },
      onError: () => local?.remove(),
    });
  });
}


export function useLocalViews(dbId: string) {
  return useSyncExternalStore(
    (cb) => {
      localListeners.add(cb);
      return () => localListeners.delete(cb);
    },
    () => localViews.get(localKey(dbId)),
  );
}

export function updateView(dbId: string, viewId: string, patch: Partial<DatabaseView> | ((v: DatabaseView) => Partial<DatabaseView>)) {
  const mine = localViews.get(localKey(dbId))?.[viewId];
  // Inline instances have separate rule keys, even when two blocks show the same view.
  const inline = inlineView(viewId);
  const source = currentSchema(dbId)?.views.find(v => v.id === (inline?.sourceId ?? viewId));
  if (!source) return Promise.resolve();
  const base = linkedView(source, inline?.key);
  const changes = { ...(typeof patch === "function" ? patch({ ...base, ...mine }) : patch) };
  // Never send a draft with a layout edit. Reset a field when it matches the
  // saved view again, so other people's changes to that field stay visible.
  if (ruleFields.some(k => k in changes)) {
    const rules = { ...mine, ...changes };
    const local: LocalRules = {};
    for (const k of ruleFields) {
      if (k in rules && !sameRule(k, rules[k], base[k])) Object.assign(local, { [k]: rules[k] });
      delete changes[k];
    }
    setLocalRules(dbId, viewId, Object.keys(local).length ? local : undefined);
  }
  if (inline || localDbs.has(dbId) || !Object.keys(changes).length) return Promise.resolve();
  return updateSchema(dbId, (s) => ({
    ...s,
    views: s.views.map((v) => (v.id === viewId ? { ...v, ...changes } : v)),
  }));
}

export function updateProperty(dbId: string, propId: string, patch: Partial<PropertyDef>) {
  return updateSchema(dbId, (s) => ({
    ...s,
    properties: s.properties.map((p) => (p.id === propId ? { ...p, ...patch } : p)),
  }));
}

// ---------------------------------------------------------------------------
// Rows: optimistic edits and live updates.
//
// The server sends changed rows over the events socket ("rows"), including the echo of this
// client's own writes. What we show for a row is the newest server version we know plus the
// edits this client sent that the server has not answered yet, re-applied on top, so a remote
// change never undoes a local edit still in flight, and an old event or response never
// replaces a newer version.

type RowPatch = { title?: string; icon?: string | null; props?: Record<string, PropValue>; position?: number };

/** Edits sent by this client and not answered yet, per row id, oldest first. */
const unacked = new Map<string, RowPatch[]>();
/** The newest server version seen per row id (fetches, write responses, events). */
const known = new Map<string, Page>();
/** Rows this client deleted: a late event or response must not bring them back. */
const removed = new Set<string>();

function applyPatch(r: Page, p: RowPatch): Page {
  return {
    ...r,
    ...(p.title !== undefined ? { title: p.title } : {}),
    ...(p.icon !== undefined ? { icon: p.icon } : {}),
    ...(p.position !== undefined ? { position: p.position } : {}),
    props: p.props ? { ...r.props, ...p.props } : r.props,
  };
}

function addUnacked(id: string, p: RowPatch) {
  const l = unacked.get(id);
  if (l) l.push(p);
  else unacked.set(id, [p]);
}

function dropUnacked(id: string, p: RowPatch) {
  const l = unacked.get(id);
  const i = l ? l.indexOf(p) : -1;
  if (i < 0) return;
  l!.splice(i, 1);
  if (!l!.length) unacked.delete(id);
}

/** False if `r` is older than a version we already have. At equal times a deletion wins. */
function isFresh(r: Page) {
  const k = known.get(r.id);
  return !k || r.updatedAt > k.updatedAt || (r.updatedAt === k.updatedAt && !(k.deletedAt && !r.deletedAt));
}

/** Record a server version; returns the newest one known for that row. */
function noteServer(r: Page): Page {
  if (!isFresh(r)) return known.get(r.id)!;
  known.set(r.id, r);
  return r;
}

/** The server version plus this client's unanswered edits. */
function rebase(server: Page): Page {
  const l = unacked.get(server.id);
  if (!l || server.deletedAt) return server;
  let r = server;
  for (const p of l) r = applyPatch(r, p);
  return r;
}

function sameRow(a: Page, b: Page) {
  for (const k in b) if (k !== "props" && (a as any)[k] !== (b as any)[k]) return false;
  const ak = Object.keys(a.props);
  if (ak.length !== Object.keys(b.props).length) return false;
  for (const k of ak) if (!sameValue(a.props[k], b.props[k])) return false;
  return true;
}

const byPosition = (a: Page, b: Page) => a.position - b.position;

/**
 * Put rows into the cached database: replace by id, insert new ones, drop deleted ones (and rows
 * that left this database), move rows between rows and templates. Unchanged rows keep their object
 * identity (TableRow is memoized on it), and so does the array when nothing changed.
 */
function writeRows(dbId: string, incoming: Page[]) {
  if (!incoming.length) return;
  const byId = new Map(incoming.map((r) => [r.id, r]));
  queryClient.setQueryData<DbData>(keys.database(dbId), (d) => {
    if (!d) return d;
    const placed = new Set<string>();
    const patch = (list: Page[], template: boolean) => {
      let changed = false;
      let resort = false;
      const out: Page[] = [];
      for (const r of list) {
        const n = byId.get(r.id);
        if (!n) {
          out.push(r);
          continue;
        }
        if (n.deletedAt || n.databaseId !== dbId || n.isTemplate !== template) {
          changed = true;
          continue;
        }
        placed.add(r.id);
        if (sameRow(r, n)) out.push(r);
        else {
          if (n.position !== r.position) resort = true;
          out.push(n);
          changed = true;
        }
      }
      for (const n of byId.values()) {
        if (placed.has(n.id) || n.deletedAt || n.databaseId !== dbId || n.isTemplate !== template || removed.has(n.id)) continue;
        placed.add(n.id);
        out.push(n);
        changed = resort = true;
      }
      if (resort) out.sort(byPosition);
      return changed ? out : list;
    };
    const rows = patch(d.rows, false);
    const templates = patch(d.templates, true);
    return rows === d.rows && templates === d.templates ? d : { ...d, rows, templates };
  });
  // Open row pages (full page view) show the same row.
  for (const [key, pd] of queryClient.getQueriesData<PageDetail>({ queryKey: ["page"] })) {
    const n = pd && byId.get(pd.page.id);
    if (n && !sameRow(pd.page, n)) queryClient.setQueryData<PageDetail>(key, { ...pd, page: n });
  }
}

/** Server versions of rows answered to this client's own write (after its patches were dropped). */
function acked(dbId: string, rows: Page[]) {
  writeRows(dbId, rows.map((r) => rebase(noteServer(r))));
}

/**
 * Rows changed on the server (the "rows" event): patch the cached database, never refetch.
 * Versions older than what we know are ignored; this client's unanswered edits stay on top.
 */
export function applyRemoteRows(dbId: string, rows: Page[]) {
  const fresh = rows.filter(isFresh);
  for (const r of fresh) known.set(r.id, r);
  writeRows(dbId, fresh.map(rebase));
}

function patchRowCaches(dbId: string, rowId: string, fn: (p: Page) => Page) {
  queryClient.setQueryData<DbData>(keys.database(dbId), (d) =>
    d ? { ...d, rows: d.rows.map((r) => (r.id === rowId ? fn(r) : r)), templates: d.templates.map((r) => (r.id === rowId ? fn(r) : r)) } : d,
  );
  queryClient.setQueryData<PageDetail>(keys.page(rowId), (d) => (d ? { ...d, page: fn(d.page) } : d));
}

// ---------------------------------------------------------------------------
// A single gesture can change a schema and several rows. Keep it together
// in the page's history, and never record the writes generated by replay.
type UndoEntry = { dbId: string; rowId?: string; schema?: boolean; undo: () => unknown; redo: () => unknown };
type Handle = Pick<ReturnType<typeof recordUndo>, "remove">;
type Group = { list: UndoEntry[]; history?: Handle };
let grouping: Group | undefined;
let replaying = false;

function replay<T>(fn: () => T) {
  const was = replaying;
  replaying = true;
  try {
    return fn();
  } finally {
    replaying = was;
  }
}

function record(e: UndoEntry): Handle | undefined {
  if (replaying) return;
  if (grouping) {
    const group = grouping;
    group.list.push(e);
    return { remove() {
      group.list = group.list.filter(item => item !== e);
      if (!group.list.length) group.history?.remove();
    } };
  }
  return recordUndo({
    pageId: e.dbId, rowId: e.rowId, schema: e.schema,
    undo: () => replay(e.undo), redo: () => replay(e.redo),
  });
}

export function undoGroup<T>(fn: () => T): T {
  if (grouping || replaying) return fn();
  const group: Group = { list: [] };
  grouping = group;
  try {
    return fn();
  } finally {
    grouping = undefined;
    const first = group.list[0];
    if (first) group.history = record({
      dbId: first.dbId,
      rowId: group.list.every(e => e.rowId === first.rowId) ? first.rowId : undefined,
      schema: group.list.some(e => e.schema),
      undo: () => Promise.all([...group.list].reverse().map(e => e.undo())).then(results => !results.includes(false)),
      redo: () => Promise.all(group.list.map(e => e.redo())).then(results => !results.includes(false)),
    });
  }
}

function rowInCache(dbId: string, rowId: string) {
  const d = getData(dbId);
  return d?.rows.find(x => x.id === rowId) ?? d?.templates.find(x => x.id === rowId)
    ?? queryClient.getQueryData<PageDetail>(keys.page(rowId))?.page;
}

// Writes to the same row, including immediate undo and redo, must reach
// the server in gesture order. Different rows can still save in parallel.
const rowOps = new Map<string, Promise<unknown>>();
function writeRowsInOrder<T>(dbId: string, ids: string[], write: () => Promise<T>, optimistic = true): Promise<T> {
  const workspace = currentWorkspaceId();
  const schema = chains.get(dbId);
  const waits = new Set(ids.map(id => rowOps.get(id)).filter(Boolean));
  const start = async () => {
    if (schema && !(await schema)) throw new Error(stale);
    if (waits.size) await Promise.all(waits);
    if (workspace !== currentWorkspaceId()) throw new Error(stale);
    return write();
  };
  const p = trackSave(start());
  for (const id of ids) rowOps.set(id, p);
  const done = () => {
    for (const id of ids) if (rowOps.get(id) === p) rowOps.delete(id);
  };
  p.then(done, done);
  return optimistic ? track(dbId, p) : p;
}

/** The previous values of just the fields this gesture actually changed. */
function before(r: Page, p: RowPatch): RowPatch {
  const out: RowPatch = {};
  if (p.title !== undefined && p.title !== r.title) out.title = r.title;
  if (p.icon !== undefined && p.icon !== r.icon) out.icon = r.icon;
  if (p.position !== undefined && p.position !== r.position) out.position = r.position;
  if (p.props) {
    for (const [k, value] of Object.entries(p.props)) {
      const old = r.props?.[k] ?? null;
      if (!sameValue(old, value)) (out.props ??= {})[k] = old;
    }
  }
  return out;
}

function rowEdits(r: Page, patch: RowPatch) {
  const prev = before(r, patch);
  const next = before(applyPatch(r, patch), prev);
  return { prev, next };
}

function unchanged(dbId: string, id: string, patch: RowPatch, row = rowInCache(dbId, id)) {
  if (!row) return rowOps.has(id);
  return row.databaseId === dbId && !row.locked && !row.deletedAt &&
    (chains.has(dbId) || !Object.keys(before(row, patch)).length);
}

/** Set row fields and/or property values. `props` is merged. */
export function updateRow(
  dbId: string,
  rowId: string,
  patch: RowPatch,
  expected?: RowPatch,
) {
  const row = rowInCache(dbId, rowId);
  let history: Handle | undefined;
  if (!replaying && row) {
    const { prev, next } = rowEdits(row, patch);
    if (!Object.keys(prev).length) return Promise.resolve();
    const apply = (from: RowPatch, to: RowPatch) => {
      if (unchanged(dbId, rowId, from)) return updateRow(dbId, rowId, to, from);
      history?.remove();
      toast(stale);
    };
    history = record({ dbId, rowId, undo: () => apply(next, prev), redo: () => apply(prev, next) });
    patch = next;
  }
  queryClient.cancelQueries({ queryKey: keys.database(dbId) });
  addUnacked(rowId, patch);
  patchRowCaches(dbId, rowId, (r) => ({ ...applyPatch(r, patch), updatedAt: Date.now() }));
  if (patch.position !== undefined) {
    queryClient.setQueryData<DbData>(keys.database(dbId), (d) => (d ? { ...d, rows: [...d.rows].sort(byPosition) } : d));
  }
  const send = () => untilOnline(() => api<Page>(`pages/${rowId}`, {
    method: "PATCH",
    body: expected ? { ...patch, expected: { databaseId: dbId, ...expected } } : patch,
  }));
  return writeRowsInOrder(dbId, [rowId], send).then(
    (row) => {
      dropUnacked(rowId, patch);
      acked(dbId, [row]);
    },
    (e) => {
      history?.remove();
      dropUnacked(rowId, patch);
      failed(dbId, e);
      return false;
    },
  );
}

const MAX_BATCH = 5000;
type CellPatch = { id: string; title?: string; props?: Record<string, PropValue> };

/**
 * Set title and/or property values of many rows at once (fill, paste, clearing a range): one cache
 * update, one request per 5,000 rows (PATCH /api/databases/:id/rows). `props` is merged per row.
 */
export function updateRows(dbId: string, patches: CellPatch[], expected?: CellPatch[]) {
  if (!patches.length) return Promise.resolve();
  let history: Handle | undefined;
  if (!replaying) {
    const rows = () => {
      const d = getData(dbId);
      return new Map([...(d?.rows ?? []), ...(d?.templates ?? [])].map(r => [r.id, r]));
    };
    const index = rows();
    const prevs: typeof patches = [];
    const nexts: typeof patches = [];
    for (const p of patches) {
      const row = index.get(p.id);
      if (!row) continue;
      const { prev, next } = rowEdits(row, p);
      if (!Object.keys(prev).length) continue;
      prevs.push({ id: p.id, ...prev });
      nexts.push({ id: p.id, ...next });
    }
    if (!prevs.length) return Promise.resolve();
    const apply = (from: typeof patches, to: typeof patches) => {
      const current = rows();
      if (from.every(p => unchanged(dbId, p.id, p, current.get(p.id)))) return updateRows(dbId, to, from);
      history?.remove();
      toast(stale);
    };
    history = record({
      dbId, rowId: prevs.length === 1 ? prevs[0].id : undefined,
      undo: () => apply(nexts, prevs), redo: () => apply(prevs, nexts),
    });
    patches = nexts;
  }
  queryClient.cancelQueries({ queryKey: keys.database(dbId) });
  const items = patches.map(({ id, title, props }) => {
    const p: RowPatch = {};
    if (title !== undefined) p.title = title;
    if (props !== undefined) p.props = props;
    addUnacked(id, p);
    return { id, p };
  });
  const byId = new Map<string, RowPatch[]>();
  for (const { id, p } of items) {
    const l = byId.get(id);
    if (l) l.push(p);
    else byId.set(id, [p]);
  }
  const now = Date.now();
  const edit = (r: Page) => {
    let n = r;
    for (const p of byId.get(r.id)!) n = applyPatch(n, p);
    return { ...n, updatedAt: now };
  };
  queryClient.setQueryData<DbData>(keys.database(dbId), (d) => {
    if (!d) return d;
    const fix = (list: Page[]) => (list.some((r) => byId.has(r.id)) ? list.map((r) => (byId.has(r.id) ? edit(r) : r)) : list);
    return { ...d, rows: fix(d.rows), templates: fix(d.templates) };
  });
  for (const [key, pd] of queryClient.getQueriesData<PageDetail>({ queryKey: ["page"] })) {
    if (pd && byId.has(pd.page.id)) queryClient.setQueryData<PageDetail>(key, { ...pd, page: edit(pd.page) });
  }
  const run = async () => {
    for (let i = 0; i < items.length; i += MAX_BATCH) {
      const chunk = items.slice(i, i + MAX_BATCH);
      const res = await untilOnline(() => api<{ rows: Page[] }>(`databases/${dbId}/rows`, {
        method: "PATCH",
        body: { rows: chunk.map(({ id, p }, j) => ({ id, ...p, expected: expected?.[i + j] })) },
      }));
      for (const { id, p } of chunk) dropUnacked(id, p);
      acked(dbId, res.rows);
    }
  };
  return writeRowsInOrder(dbId, [...byId.keys()], run).catch((e) => {
    for (const { id, p } of items) dropUnacked(id, p);
    history?.remove();
    failed(dbId, e);
    return false;
  });
}

/**
 * Add a row right away (optimistically) with a client-chosen id, and save it in the background.
 * Edits made before the server answers are queued behind the creation.
 */
export function addRow(dbId: string, init: { title?: string; props?: Record<string, PropValue>; position?: number; templateId?: string } = {}): Page | null {
  const d = getData(dbId);
  if (!d) return null;
  const id = newId();
  // From a template: its title, icon, cover, layout and values show at once; the server copies
  // its content and sub-pages with the row.
  const tpl = init.templateId ? d.templates.find((t) => t.id === init.templateId) : undefined;
  const templateId = tpl?.id;
  const me = queryClient.getQueryData<Bootstrap>(keys.bootstrap)?.user;
  let max = 0;
  for (const r of d.rows) if (r.position > max) max = r.position;
  for (const r of d.templates) if (r.position > max) max = r.position;
  const now = Date.now();
  const row: Page = {
    id,
    parentId: dbId,
    kind: "page",
    databaseId: dbId,
    title: init.title || tpl?.title || "",
    icon: tpl?.icon ?? null,
    cover: tpl?.cover ?? null,
    props: { ...(tpl?.props ?? {}), ...(init.props ?? {}) },
    isTemplate: false,
    isPrivate: false,
    fullWidth: tpl?.fullWidth ?? false,
    locked: false,
    smallText: tpl?.smallText ?? false,
    font: tpl?.font ?? "default",
    position: init.position ?? max + 1,
    createdBy: me?.id ?? null,
    updatedBy: me?.id ?? null,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
  };
  queryClient.cancelQueries({ queryKey: keys.database(dbId) });
  queryClient.setQueryData<DbData>(keys.database(dbId), (x) =>
    x ? { ...x, rows: [...x.rows, row].sort((a, b) => a.position - b.position) } : x,
  );
  const history = record({ dbId, undo: () => deleteRow(dbId, id), redo: () => restoreRow(dbId, id) });
  writeRowsInOrder(dbId, [id], () =>
    api<Page>(`databases/${dbId}/rows`, {
      body: templateId
        ? { id, templateId, title: init.title ?? "", props: init.props ?? {}, position: row.position }
        : { id, title: row.title, props: row.props, position: row.position },
    }),
  ).then(
    (r) => acked(dbId, [r]),
    (e) => {
      history?.remove();
      failed(dbId, e);
    },
  );
  return row;
}

/** A new or duplicated row may not yet have an id when undo is pressed. */
function trackCreation(dbId: string, request: Promise<Page>) {
  let undone = false;
  const later = (undo: boolean) => {
    undone = undo;
    return request.then(row => replay(() => undo ? deleteRow(dbId, row.id) : restoreRow(dbId, row.id)));
  };
  // Creation belongs to the database. Undo while editing a row's own
  // document must never delete that row.
  const history = record({ dbId, undo: () => later(true), redo: () => later(false) });
  return request.then(
    (row) => {
      if (undone) return null;
      acked(dbId, [row]);
      return row;
    },
    (e) => {
      history?.remove();
      failed(dbId, e);
      return null;
    },
  );
}

export function createRow(
  dbId: string,
  init: { title?: string; props?: Record<string, PropValue>; isTemplate?: boolean; templateId?: string; position?: number } = {},
): Promise<Page | null> {
  return trackCreation(dbId, writeRowsInOrder(dbId, [], async () => {
    // The same request as a row added in a view (addRow), so a template makes the same page.
    if (init.templateId) {
      return api<Page>(`databases/${dbId}/rows`, { body: { templateId: init.templateId, title: init.title ?? "", props: init.props ?? {}, position: init.position } });
    }
    const defaults = { title: init.title ?? "", props: init.props ?? {} };
    return init.isTemplate
      ? api<Page>("pages", { body: { parentId: dbId, ...defaults, isTemplate: true } })
      : api<Page>(`databases/${dbId}/rows`, { body: { ...defaults, position: init.position } });
  }));
}

export function deleteRow(dbId: string, rowId: string) {
  const history = record({ dbId, undo: () => restoreRow(dbId, rowId), redo: () => deleteRow(dbId, rowId) });
  removed.add(rowId);
  queryClient.setQueryData<DbData>(keys.database(dbId), (d) =>
    d ? { ...d, rows: d.rows.filter((r) => r.id !== rowId), templates: d.templates.filter((r) => r.id !== rowId) } : d,
  );
  return writeRowsInOrder(dbId, [rowId], () => api(`pages/${rowId}`, { method: "DELETE" }))
    .then(() => closeDeletedPage(rowId))
    .then(() => queryClient.invalidateQueries({ queryKey: keys.bootstrap }))
    .catch((e) => {
      history?.remove();
      removed.delete(rowId);
      failed(dbId, e);
      return false;
    });
}

/** Bring a deleted row back from the trash (undo of a delete). */
export function restoreRow(dbId: string, rowId: string) {
  removed.delete(rowId);
  return writeRowsInOrder(dbId, [rowId], () => api<Page>(`pages/${rowId}/restore`, { method: "POST" }))
    .then(() => {
      queryClient.invalidateQueries({ queryKey: keys.database(dbId) });
      queryClient.invalidateQueries({ queryKey: keys.bootstrap });
    })
    .catch((e) => {
      failed(dbId, e);
      return false;
    });
}

export function duplicateRow(dbId: string, rowId: string) {
  // The live database event can reveal a duplicate before the POST
  // responds. There is no optimistic copy for that refetch to overwrite.
  return trackCreation(dbId, writeRowsInOrder(dbId, [rowId], () =>
    api<Page>(`databases/${dbId}/rows/${rowId}/duplicate`, { method: "POST" }), false,
  ));
}
