// Conditional color: a view's rules (view.colors) color whole rows or cards, or one property's cells.
// Classes: `lit-cc-{color}` on a row or card, `lit-cc-cell-{color}` on a cell (defined in settings.css).
import { calendarZone } from "../../../../shared/calendar";
import { useMondayStart } from "../../lib/settings";
import { useMemo } from "react";
import { useBootstrap, useUsers } from "../../lib/api";
import type { DatabaseSchema, DatabaseView, Page, SelectColor, User } from "../../../../shared/types";
import { filterCtx, matchFilter, type FilterCtx } from "./model";

export type RowColors = { row?: SelectColor; props: Record<string, SelectColor> };
const NONE: RowColors = { props: {} };

/**
 * The colors of a row under the view's rules. The first matching row rule wins; for each property,
 * the first matching property rule on it wins. Pass `ctx` (filterCtx(me)) when coloring many rows.
 */
export function colorFor(view: DatabaseView, schema: DatabaseSchema, row: Page, users: User[], me?: string, ctx?: FilterCtx): RowColors {
  const rules = view.colors;
  if (!rules?.length) return NONE;
  const c = ctx ?? filterCtx(me);
  let out: RowColors | null = null;
  for (const r of rules) {
    const prop = schema.properties.find((p) => p.id === r.filter.propId);
    if (!prop) continue;
    if (r.apply === "row" && out?.row) continue;
    if (r.apply === "property" && out?.props[prop.id]) continue;
    if (!matchFilter(row, prop, r.filter, users, c)) continue;
    out ??= { props: {} };
    if (r.apply === "row") out.row = r.color;
    else out.props[prop.id] = r.color;
  }
  return out ?? NONE;
}

/** Class for a row or card: the row color. */
export const rowColorClass = (c: RowColors) => (c.row ? `lit-cc lit-cc-${c.row}` : "");
/** Class for one property's cell or value on a card. */
export const cellColorClass = (c: RowColors, propId: string) => (c.props[propId] ? `lit-cc-cell lit-cc-cell-${c.props[propId]}` : "");

/** A function giving each row's colors under the view's rules (no work when the view has none). */
export function useRowColors(view: DatabaseView, schema: DatabaseSchema): (row: Page) => RowColors {
  const timezone = calendarZone();
  const monday = useMondayStart(view.weekStartsMonday);
  const users = useUsers();
  const me = useBootstrap().data?.user?.id;
  return useMemo(() => {
    if (!view.colors?.length) return () => NONE;
    const ctx = filterCtx(me, monday, timezone);
    const cache = new WeakMap<Page, RowColors>();
    return (row: Page) => {
      let c = cache.get(row);
      if (!c) cache.set(row, (c = colorFor(view, schema, row, users, me, ctx)));
      return c;
    };
  }, [view, schema, users, me, monday, timezone]);
}
