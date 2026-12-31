// Small view actions used outside the View settings menu (tabs, empty states), kept apart so the
// menu itself can load on demand.
import { pageUrl } from "../../lib/api";
import type { DatabaseSchema } from "../../../../shared/types";
import { copyText } from "../../components/PageMenu";
import { toast } from "../../components/Toast";
import { updateSchema } from "./data";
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
