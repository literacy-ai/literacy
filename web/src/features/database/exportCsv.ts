// "Export as CSV" for a database: the open view's rows (its filters and
// sorts) and its shown properties in their order, as the cells show them. A UTF-8 BOM keeps
// Excel from garbling non-ASCII text.
import { api, keys, queryClient, type Bootstrap } from "../../lib/api";
import { settingsKey } from "../../lib/settings";
import type { DatabaseSchema, DatabaseView, Page, PropertyDef, UserSettings } from "../../../../shared/types";
import { applyView, getValue, isEmptyValue, isReadOnly, rowPageProps, visibleProps } from "./model";
import { groupKeysOf, groupPropOf } from "./grouping";
import { cellText, relationRows } from "./tableOps";
import type { DbData } from "./data";

const field = (s: string) => (/[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);

export function toCSV(grid: string[][]): string {
  return grid.map((r) => r.map(field).join(",")).join("\r\n");
}

export type OpenView = { schema: DatabaseSchema; view: DatabaseView; rows: Page[] };

/** Use the displayed rows (including personal filters and search) when available. */
export function viewRows(d: DbData, live?: OpenView) {
  const boot = queryClient.getQueryData<Bootstrap>(keys.bootstrap);
  const users = boot?.users ?? [];
  const schema = live?.schema ?? d.schema;
  const id = live?.view.id ?? localStorage.getItem(`lit-db-view:${schema.pageId}`);
  const view = live?.view ?? schema.views.find((v) => v.id === id) ?? schema.views[0];
  const props = visibleProps(schema, view);
  let rows: Page[];
  if (live) {
    const allowed = new Set(d.rows.map((r) => r.id));
    rows = live.rows.filter((r) => allowed.has(r.id));
  } else {
    const settings = queryClient.getQueryData<UserSettings>(settingsKey) ?? boot?.settings;
    rows = applyView(d.rows, schema, view, users, "", boot?.user?.id, view.weekStartsMonday ?? settings?.startWeekOnMonday);
  }
  if (view.type === "board" && view.hiddenGroups?.length) {
    const group = groupPropOf(schema, view);
    const hidden = new Set(view.hiddenGroups);
    if (group) {
      const targets = group.type === "relation" ? new Map(relationRows(group).map(r => [r.id, r])) : undefined;
      rows = rows.filter((r) => groupKeysOf(r, group, view, targets).some((key) => !hidden.has(key)));
    }
  }
  return { name: view.name, rows, props, users };
}

export function rowProperties(row: Page, schema: DatabaseSchema) {
  return rowPageProps(schema).filter((p) => {
    if (p.visibility === "hide") return false;
    return p.visibility !== "hide_empty" || isReadOnly(p.type) || p.type === "checkbox" || !isEmptyValue(getValue(row, p), p);
  });
}

/** The CSV of a database's open view (the one remembered for this browser, else the first). */
export async function databaseCsv(dbId: string): Promise<{ name: string; csv: string }> {
  const d = queryClient.getQueryData<DbData>(keys.database(dbId)) ?? (await api<DbData>(`databases/${dbId}`));
  const { name, props, rows, users } = viewRows(d);
  const grid = [props.map((p) => p.name), ...rows.map((r) => props.map((p) => cellText(r, p, users)))];
  return { name, csv: toCSV(grid) };
}

export async function exportDatabaseCsv(dbId: string, title: string) {
  const { name, csv } = await databaseCsv(dbId);
  const blob = new Blob(["﻿" + csv], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `${(title || "Untitled").replace(/[\\/:*?"<>|]+/g, " ").trim()} (${name}).csv`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
