// Spreadsheet-like operations on table cells: copy as text, paste text, fill down / right.
// Values move between properties as text when the types differ.
import { keys, queryClient } from "../../lib/api";
import type { DbData } from "./data";
import {
  TITLE_PROP_ID,
  type Page,
  type PropValue,
  type PropertyDef,
  type SelectOption,
  type User,
} from "../../../../shared/types";
import { formatNumber, getValue, isReadOnly, isSelectType, newId, optionList, parseNumberInput, randomColor, toISODate, valueText } from "./model";

/** Rows of a related database, if this client has them cached (relation titles <-> ids). */
export function relationRows(prop: PropertyDef): Page[] {
  if (!prop.relationDatabaseId) return [];
  const state = queryClient.getQueryState<DbData>(keys.database(prop.relationDatabaseId));
  // A denied refresh can leave stale titles in the cache after access changes.
  return state?.status === "success" ? state.data?.rows ?? [] : [];
}

/** The text a cell copies as (what it shows, so it pastes well into other apps). */
export function cellText(row: Page, prop: PropertyDef, users: User[]): string {
  const v = getValue(row, prop);
  if (prop.type === "checkbox") return v === true ? "Yes" : "No";
  if (prop.type === "relation") {
    const ids = Array.isArray(v) ? v : [];
    const rows = relationRows(prop);
    return ids.map((id) => rows.find((r) => r.id === id)?.title || "Untitled").join(", ");
  }
  if (prop.type === "number" && typeof v === "number") return formatNumber(v, prop.numberFormat, prop.decimals);
  return valueText(row, prop, users);
}

/** New select options a paste or fill needs, by property id. */
export type NewOptions = Map<string, SelectOption[]>;

function optionId(prop: PropertyDef, name: string, added: NewOptions): string | null {
  const n = name.trim();
  if (!n) return null;
  const all = [...(prop.options ?? []), ...(added.get(prop.id) ?? [])];
  const hit = all.find((o) => o.name.toLowerCase() === n.toLowerCase());
  if (hit) return hit.id;
  const o: SelectOption = { id: newId(), name: n, color: randomColor(all.length) };
  added.set(prop.id, [...(added.get(prop.id) ?? []), o]);
  return o.id;
}

function parseDateText(s: string): string | null {
  const t = s.trim();
  if (!t) return null;
  if (/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?Z?)?$/.test(t)) return t;
  const d = new Date(t);
  if (isNaN(d.getTime())) return null;
  const hasTime = /\d:\d\d/.test(t);
  const p = (n: number) => String(n).padStart(2, "0");
  return hasTime ? `${toISODate(d)}T${p(d.getHours())}:${p(d.getMinutes())}` : toISODate(d);
}

/**
 * Text -> value for a property. Unknown select options are created (collected in `added`);
 * `undefined` means "leave the cell alone" (read-only, or text that can't become a value).
 */
export function parseText(text: string, prop: PropertyDef, users: User[], added: NewOptions): PropValue | undefined {
  if (isReadOnly(prop.type)) return undefined;
  const t = text.replace(/\r/g, "");
  const s = t.trim();
  switch (prop.type) {
    case "text":
      return prop.id === TITLE_PROP_ID ? t.replace(/\n+/g, " ").trim() : t;
    case "url":
    case "email":
    case "phone":
      return s;
    case "number": {
      if (!s) return null;
      const pct = /%\s*$/.test(s);
      const n = parseNumberInput(s, prop.numberFormat);
      if (!Number.isFinite(n)) return undefined;
      return pct ? n / 100 : n;
    }
    case "checkbox":
      return /^(yes|true|1|x|✓|✔|checked|on|done)$/i.test(s);
    case "select":
    case "status":
      return s ? optionId(prop, s, added) : null;
    case "multi_select":
      return s
        .split(",")
        .map((x) => optionId(prop, x, added))
        .filter((x): x is string => !!x);
    case "date": {
      if (!s) return null;
      const [a, b] = s.split(/\s*→\s*/);
      const start = parseDateText(a);
      if (!start) return undefined;
      const end = b ? parseDateText(b) : null;
      return end ? { start, end } : { start };
    }
    case "person":
      return s
        .split(",")
        .map((n) => users.find((u) => u.name.toLowerCase() === n.trim().toLowerCase() || u.email.toLowerCase() === n.trim().toLowerCase())?.id)
        .filter((x): x is string => !!x);
    case "relation": {
      const rows = relationRows(prop);
      return s
        .split(",")
        .map((n) => rows.find((r) => (r.title || "Untitled").toLowerCase() === n.trim().toLowerCase())?.id)
        .filter((x): x is string => !!x);
    }
  }
  return undefined;
}

/** A source cell's value for a target property: as-is when the types match, else through text. */
export function convertValue(row: Page, from: PropertyDef, to: PropertyDef, users: User[], added: NewOptions): PropValue | undefined {
  if (isReadOnly(to.type)) return undefined;
  const v = getValue(row, from);
  if (from.id === to.id) return v === undefined ? emptyValue(to) : v;
  if (from.type === to.type && !isSelectType(to.type) && to.type !== "relation") {
    if (v === undefined) return emptyValue(to);
    return to.id === TITLE_PROP_ID && typeof v === "string" ? v.replace(/\n+/g, " ") : v;
  }
  if (isSelectType(from.type) && isSelectType(to.type)) {
    const names = optionList(from, v).map((o) => o.name);
    if (to.type === "multi_select") return names.map((n) => optionId(to, n, added)!);
    return names.length ? optionId(to, names[0], added) : null;
  }
  return parseText(cellText(row, from, users), to, users, added) ?? emptyValue(to);
}

export function emptyValue(p: PropertyDef): PropValue {
  if (p.type === "checkbox") return false;
  if (p.type === "multi_select" || p.type === "person" || p.type === "relation") return [];
  if (p.type === "text" || p.type === "url" || p.type === "email" || p.type === "phone") return "";
  return null;
}

/** A row patch setting one property's value (the title lives outside `props`). */
export type RowEdit = { id: string; title?: string; props?: Record<string, PropValue> };

export function setCell(edits: Map<string, RowEdit>, rowId: string, prop: PropertyDef, value: PropValue) {
  let e = edits.get(rowId);
  if (!e) edits.set(rowId, (e = { id: rowId }));
  if (prop.id === TITLE_PROP_ID) e.title = typeof value === "string" ? value : String(value ?? "");
  else (e.props ??= {})[prop.id] = value;
}

// ---- tab-separated text, quoted like spreadsheets do

export function toTSV(grid: string[][]): string {
  const q = (s: string) => (/[\t\n\r"]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
  return grid.map((r) => r.map(q).join("\t")).join("\n");
}

export function fromTSV(text: string): string[][] {
  const out: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let i = 0;
  let quoted = false;
  const s = text.replace(/\r\n?/g, "\n").replace(/\n$/, "");
  while (i < s.length) {
    const c = s[i];
    if (quoted) {
      if (c === '"' && s[i + 1] === '"') {
        cell += '"';
        i += 2;
        continue;
      }
      if (c === '"') {
        quoted = false;
        i++;
        continue;
      }
      cell += c;
      i++;
      continue;
    }
    if (c === '"' && cell === "") {
      quoted = true;
      i++;
      continue;
    }
    if (c === "\t") {
      row.push(cell);
      cell = "";
    } else if (c === "\n") {
      row.push(cell);
      out.push(row);
      row = [];
      cell = "";
    } else cell += c;
    i++;
  }
  row.push(cell);
  out.push(row);
  return out;
}
