import type { DatabaseSchema } from "../../../../shared/types";

// PostgreSQL reorders object keys and the API omits undefined settings.
export function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((v, i) => sameValue(v, b[i]));
  if (Array.isArray(b)) return false;
  const x = a as Record<string, unknown>, y = b as Record<string, unknown>;
  return Object.keys(x).every(k => sameValue(x[k], y[k])) && Object.keys(y).every(k => k in x || y[k] === undefined);
}

const conflict = Symbol("conflict");
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

// Only write fields changed by this gesture. E.g. undoing a resize must
// preserve someone else's new filter or a resize of an adjacent column.
function merge(live: unknown, from: unknown, to: unknown): unknown {
  if (sameValue(from, to)) return live;
  if (sameValue(live, from)) return to;
  if (!isObject(live) || !isObject(from) || !isObject(to)) return conflict;
  const out = { ...live };
  for (const key of new Set([...Object.keys(from), ...Object.keys(to)])) {
    const value = merge(live[key], from[key], to[key]);
    if (value === conflict) return conflict;
    if (value === undefined) delete out[key];
    else out[key] = value;
  }
  return out;
}

function mergeList<T extends { id: string }>(live: T[], from: T[], to: T[]) {
  if (sameValue(from, to)) return live;
  if (sameValue(live, from)) return to;
  const ids = (list: T[]) => list.map(x => x.id);
  const reorder = !sameValue(ids(from), ids(to));
  if (reorder && !sameValue(ids(live), ids(from))) return null;
  const map = (list: T[]) => new Map(list.map(x => [x.id, x]));
  const current = map(live), before = map(from), after = map(to);
  for (const id of new Set([...before.keys(), ...after.keys()])) {
    const value = merge(current.get(id), before.get(id), after.get(id));
    if (value === conflict) return null;
    if (value === undefined) current.delete(id);
    else current.set(id, value as T);
  }
  return reorder ? to.map(x => current.get(x.id)!) : [...current.values()];
}

export function mergeSchema(live: DatabaseSchema, from: DatabaseSchema, to: DatabaseSchema): DatabaseSchema | null {
  const properties = mergeList(live.properties, from.properties, to.properties);
  const views = mergeList(live.views, from.views, to.views);
  // The task setting (missing on databases never set up) is merged field by field too.
  const tasks = merge(live.tasks, from.tasks, to.tasks);
  if (!properties || !views || tasks === conflict) return null;
  return tasks ? { pageId: live.pageId, properties, views, tasks: tasks as DatabaseSchema["tasks"] } : { pageId: live.pageId, properties, views };
}
