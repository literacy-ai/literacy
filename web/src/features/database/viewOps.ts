// Small view actions used outside the View settings menu (tabs, empty states), kept apart so the
// menu itself can load on demand.
import { pageUrl } from "../../lib/api";
import type { DatabaseSchema, Page, PropertyDef } from "../../../../shared/types";
import { copyText } from "../../components/PageMenu";
import { toast } from "../../components/Toast";
import { updateProperty, updateRow, updateSchema } from "./data";
import { moveGroup, relationGroupPosition } from "./grouping";
import { newProperty } from "./PropertyMenu";

/** The link to a database opened at one of its views. */
export function viewLink(dbId: string, viewId: string) {
  return `${pageUrl(dbId)}?v=${viewId}`;
}

export async function copyViewLink(dbId: string, viewId: string) {
  try {
    await copyText(viewLink(dbId, viewId));
    toast("Copied link to view");
  } catch {
    toast("Couldn't copy the link");
  }
}

/** Removes a view (the database keeps at least one). */
export function deleteView(dbId: string, viewId: string) {
  return updateSchema(dbId, (s) => (s.views.length > 1 ? { ...s, views: s.views.filter((v) => v.id !== viewId) } : s));
}

export function createGroupProperty(dbId: string, schema: DatabaseSchema, viewId: string) {
  const p = newProperty(schema, "status", "Status");
  return updateSchema(dbId, (s) => ({
    ...s,
    properties: [...s.properties, p],
    views: s.views.map((v) => (v.id === viewId ? { ...v, groupBy: p.id } : v)),
  }));
}

export function createDateProperty(dbId: string, schema: DatabaseSchema, viewId: string) {
  const p = newProperty(schema, "date", "Date");
  return updateSchema(dbId, (s) => ({
    ...s,
    properties: [...s.properties, p],
    views: s.views.map((v) => (v.id === viewId ? { ...v, dateProp: p.id } : v)),
  }));
}

/**
 * Move group `id` before or after `over` in manual order. A select's groups are its options; a
 * relation's groups follow the related database's rows, so this moves that row for every view.
 */
export function reorderGroup(dbId: string, prop: PropertyDef, targets: ReadonlyMap<string, Page>, id: string, over: string, after: boolean) {
  if (prop.type === "relation") {
    const position = relationGroupPosition(targets, id, over, after);
    if (position !== null && prop.relationDatabaseId) updateRow(prop.relationDatabaseId, id, { position });
    return;
  }
  const next = moveGroup(prop, id, over, after);
  if (next) updateProperty(dbId, prop.id, next);
}
