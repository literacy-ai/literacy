import { createContext, useLayoutEffect, useMemo, useRef, useState, type ComponentType, type DragEvent } from "react";
import { calendarZone } from "../../../../shared/calendar";
import type { Page, PropertyDef } from "../../../../shared/types";
import { useBootstrap, useUsers } from "../../lib/api";
import { I } from "../../components/Icons";
import { GroupActionsMenu, GroupCalcMenu, GroupLabel, groupCalcText } from "./BoardView";
import { useGroupTargets } from "./cells";
import { LoadMoreBy, menuPoint, type ViewProps } from "./common";
import { updateRow, updateView } from "./data";
import { canSetGroup, groupDefaults, groupPropOf, moveToGroup, rowsByGroup, viewGroups, type Group } from "./grouping";
import { between, UNAVAILABLE_RELATION } from "./model";

/** True inside grouped tables: one horizontal scrollbar under all the groups replaces each table's own. */
export const SharedHScroll = createContext(false);

/**
 * One group of a grouped table or list, so a row dragged out of one group can be dropped in another.
 * Dropping it there changes its value the way the board does when a card changes columns.
 */
export type RowSectionDrag = {
  /** Rows can change group by dragging (not read-only, and the value can be set). */
  canMove: boolean;
  start: (id: string) => void;
  end: () => void;
  /** The row being dragged in from another group when this group can take it, else null. */
  incoming: () => string | null;
  /** Moves the dragged row into this group, at the position when given (ignored while sorted). */
  drop: (position?: number) => void;
  /** This group shows the drop marker now, so the others clear theirs. */
  hover: () => void;
  /** Called when another group takes the drop marker, or the drag ends. */
  onLeave: (fn: () => void) => () => void;
};
export const RowSection = createContext<RowSectionDrag | null>(null);

// A property such as Title can produce thousands of distinct groups.
const GROUP_PAGE_SIZE = 25;

export function RowLayout({ layout: Layout, ...props }: ViewProps & { layout: ComponentType<ViewProps> }) {
  const { dbId, schema, view } = props;
  const prop = groupPropOf(schema, view);
  if (!prop) return <Layout {...props} />;
  const key = JSON.stringify([dbId, view.id, prop.id, view.dateGrouping]);
  return <RowGroups key={key} {...props} prop={prop} layout={Layout} />;
}

/** Keep the table's selection, virtualization and calculations local to each section. */
function RowGroups({ prop, layout: Layout, ...props }: ViewProps & { prop: PropertyDef; layout: ComponentType<ViewProps> }) {
  const { dbId, schema, rows, view, newRowDefaults, readOnly, schemaLocked } = props;
  const users = useUsers();
  const me = useBootstrap().data?.user?.id;
  const zone = calendarZone();
  const targets = useGroupTargets(prop);
  const { groups, hidden, byGroup } = useMemo(() => {
    const byGroup = rowsByGroup(rows, prop, view, targets);
    const { shown, hidden } = viewGroups(prop, rows, view, users, byGroup, targets);
    return { groups: shown, hidden, byGroup };
  }, [rows, prop, view, users, zone, targets]);
  // Dragging rows between groups.
  const dragging = useRef<{ id: string; from: string } | null>(null);
  const leaving = useRef(new Map<string, Set<() => void>>());
  const [dropKey, setDropKey] = useState<string | null>(null);
  const canMove = !readOnly && canSetGroup(prop, view);
  const leaveAll = (except?: string) => {
    for (const [k, fns] of leaving.current) if (k !== except) fns.forEach((fn) => fn());
  };
  const incoming = (key: string) => {
    const d = dragging.current;
    return d && canMove && d.from !== key && d.from !== UNAVAILABLE_RELATION && key !== UNAVAILABLE_RELATION ? d.id : null;
  };
  const moveInto = (to: string, position?: number) => {
    const d = dragging.current;
    const allowed = incoming(to) !== null;
    dragging.current = null;
    setDropKey(null);
    leaveAll();
    if (!d || !allowed) return;
    const row = rows.find((r) => r.id === d.id);
    if (!row || row.locked || !(byGroup.get(d.from) ?? []).includes(row)) return;
    const change = moveToGroup(row, prop, view, d.from, to);
    if (!change) return;
    updateRow(dbId, row.id, position === undefined || view.sorts.length ? change : { ...change, position });
  };
  const sectionDrag = useMemo(() => new Map<string, RowSectionDrag>(), []);
  const dragFor = (key: string): RowSectionDrag => {
    let s = sectionDrag.get(key);
    if (!s) {
      s = {
        canMove: false,
        start: (id) => { dragging.current = { id, from: key }; },
        end: () => {
          dragging.current = null;
          setDropKey(null);
          leaveAll();
        },
        incoming: () => latest.current.incoming(key),
        drop: (position) => latest.current.moveInto(key, position),
        hover: () => {
          setDropKey(null);
          leaveAll(key);
        },
        onLeave: (fn) => {
          const fns = leaving.current.get(key) ?? new Set();
          leaving.current.set(key, fns.add(fn));
          return () => void fns.delete(fn);
        },
      };
      sectionDrag.set(key, s);
    }
    s.canMove = canMove;
    return s;
  };
  const latest = useRef({ incoming, moveInto });
  latest.current = { incoming, moveInto };
  /** A drop on a group's heading, an empty group or any space that isn't a row: the end of the group. */
  const sectionDragOver = (key: string) => (e: DragEvent) => {
    if (e.defaultPrevented) {
      if (dropKey === key) setDropKey(null);
      return;
    }
    if (!incoming(key)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    if (dropKey !== key) {
      leaveAll();
      setDropKey(key);
    }
  };
  const sectionDrop = (key: string) => (e: DragEvent) => {
    if (e.defaultPrevented || !incoming(key)) return;
    e.preventDefault();
    const last = (byGroup.get(key) ?? []).at(-1);
    moveInto(key, between(last?.position, undefined));
  };
  const show = (key: string) => updateView(dbId, view.id, (v) => ({ hiddenGroups: (v.hiddenGroups ?? []).filter((k) => k !== key) }));
  const hiddenList = <HiddenGroups groups={hidden} prop={prop} byGroup={byGroup} onShow={show} />;
  const [limit, setLimit] = useState(GROUP_PAGE_SIZE);
  // A group's ••• menu and its count's Calculate menu, like a board column's.
  const [menu, setMenu] = useState<{ key: string; el: HTMLElement | DOMRect } | null>(null);
  const [calcMenu, setCalcMenu] = useState<HTMLElement | DOMRect | null>(null);
  const menuGroup = menu ? [...groups, ...hidden].find((g) => g.key === menu.key) : undefined;
  const fixed = !!readOnly || !!schemaLocked;
  // "+" on a heading starts a new row in that group, the same way as the group's own "New page" button.
  const sectionEls = useRef(new Map<string, HTMLElement>());
  const [pendingNew, setPendingNew] = useState<string | null>(null);
  useLayoutEffect(() => {
    if (pendingNew === null) return;
    setPendingNew(null);
    sectionEls.current.get(pendingNew)?.querySelector<HTMLElement>(".lit-db-newrow, .lit-db-list-new")?.click();
  }, [pendingNew]);
  const newIn = (key: string) => {
    if (folded.has(key)) toggle(key);
    setPendingNew(key);
  };
  // Folding a section is personal. It never changes the shared view or its history.
  const [folded, setFolded] = useState(new Set<string>());
  const toggle = (key: string) => setFolded((current) => {
    const next = new Set(current);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return next;
  });

  // The sections share columns. Scrolling any table, or expanding a section
  // after a scroll, should keep the same columns in view.
  const root = useRef<HTMLDivElement>(null);
  const left = useRef(0);
  const synced = useRef(new WeakMap<HTMLElement, number>());
  const bar = useRef<HTMLDivElement>(null);
  const tables = () => [...(root.current?.querySelectorAll<HTMLElement>(".lit-db-table-scroll") ?? [])];
  const align = () => {
    for (const el of [...tables(), bar.current]) {
      if (!el || el.scrollLeft === left.current) continue;
      el.scrollLeft = left.current;
      synced.current.set(el, el.scrollLeft);
    }
  };

  // One scrollbar for all the tables, pinned to the bottom of the window while any group is
  // in view: per-table bars stacked up between groups, and a long group hid its own.
  const isTable = view.type === "table";
  /** The widest table's scroll width when one overflows, else null. */
  const [barWidth, setBarWidth] = useState<number | null>(null);
  useLayoutEffect(() => {
    if (!isTable) return;
    let raf = 0;
    const measure = () => {
      raf = 0;
      let w: number | null = null;
      for (const el of tables()) if (el.scrollWidth > el.clientWidth + 1) w = Math.max(w ?? 0, el.scrollWidth);
      setBarWidth((old) => (old === w ? old : w));
    };
    measure();
    // Measured in a frame, not in the observer callback, so it never loops.
    const ro = new ResizeObserver(() => {
      if (!raf) raf = requestAnimationFrame(measure);
    });
    for (const el of tables()) {
      ro.observe(el);
      if (el.firstElementChild) ro.observe(el.firstElementChild);
    }
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
    };
  }, [isTable, groups, folded, limit]);
  // New or expanded tables, and a bar that just appeared, take the shared position.
  useLayoutEffect(() => {
    if (isTable && left.current) align();
  }, [groups, folded, limit, isTable, barWidth]);

  if (!groups.length) {
    return (
      <div className="lit-db-sections">
        <div className="lit-db-groups-empty">{rows.length ? "All groups are hidden" : "No groups to show"}</div>
        {hiddenList}
      </div>
    );
  }
  return (
    <div className="lit-db-sections" ref={root} onScrollCapture={(event) => {
      const el = event.target as HTMLElement;
      if (!el.classList.contains("lit-db-table-scroll") && el !== bar.current) return;
      const expected = synced.current.get(el);
      synced.current.delete(el);
      if (expected === el.scrollLeft || left.current === el.scrollLeft) return;
      left.current = el.scrollLeft;
      align();
    }}>
      {groups.slice(0, limit).map((group) => {
        const items = byGroup.get(group.key) ?? [];
        const expanded = !folded.has(group.key);
        const defaults = groupDefaults(prop, view, group.key, newRowDefaults, me);
        const count = groupCalcText(schema, view, items, users);
        return (
          <section key={group.key} className={`lit-db-section ${dropKey === group.key ? "lit-drop-into" : ""}`} data-group={group.label} aria-label={group.label}
            ref={(el) => { if (el) sectionEls.current.set(group.key, el); else sectionEls.current.delete(group.key); }}
            onDragOver={sectionDragOver(group.key)}
            onDragLeave={(e) => {
              if (dropKey === group.key && !e.currentTarget.contains(e.relatedTarget as Node | null)) setDropKey(null);
            }}
            onDrop={sectionDrop(group.key)}>
            <div className="lit-db-section-head" onContextMenu={(e) => {
              const el = menuPoint(e);
              if (el) setMenu({ key: group.key, el });
            }}>
              <button type="button" className="lit-db-section-heading" aria-expanded={expanded} onClick={() => toggle(group.key)}>
                <svg className="lit-db-section-arrow" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
                  <path d="M4.5 13V3Q4.5 2 5.5 2.6L13 7.3Q14 8 13 8.7L5.5 13.4Q4.5 14 4.5 13Z" fill="currentColor" />
                </svg>
                <GroupLabel group={group} prop={prop} />
              </button>
              {fixed ? (
                count && <span className="lit-db-section-count">{count}</span>
              ) : (
                <button type="button" className="lit-db-section-count" title="Calculate" onClick={(e) => setCalcMenu(e.currentTarget)}>{count}</button>
              )}
              <span className="lit-db-section-tools">
                <button type="button" className="lit-db-mini-btn" title="Hide, rename, and more" aria-label={`More for ${group.label}`}
                  onClick={(e) => setMenu({ key: group.key, el: e.currentTarget })}>
                  <I.Dots size={14} />
                </button>
                {!readOnly && defaults.allowNew !== false && (
                  <button type="button" className="lit-db-mini-btn" title="New page" aria-label={`New page in ${group.label}`} onClick={() => newIn(group.key)}>
                    <I.Plus size={14} />
                  </button>
                )}
              </span>
            </div>
            {expanded && (
              <SharedHScroll.Provider value={isTable}>
                <RowSection.Provider value={dragFor(group.key)}>
                  <Layout {...props} rows={items} {...defaults} />
                </RowSection.Provider>
              </SharedHScroll.Provider>
            )}
          </section>
        );
      })}
      {isTable && (
        <div className="lit-db-hscroll lit-db-hscroll-shared" ref={bar} hidden={barWidth === null} aria-hidden>
          <div style={{ width: barWidth ?? 0, height: 1 }} />
        </div>
      )}
      <LoadMoreBy hidden={groups.length - limit} by={GROUP_PAGE_SIZE} onClick={() => setLimit((n) => n + GROUP_PAGE_SIZE)} />
      {hiddenList}
      {menu && menuGroup && (
        <GroupActionsMenu
          key={menu.key}
          dbId={dbId}
          schema={schema}
          view={view}
          rows={rows}
          prop={prop}
          group={menuGroup}
          hidden={hidden.some((g) => g.key === menu.key)}
          canEditOption={!fixed}
          anchor={menu.el}
          onHide={(h) => {
            updateView(dbId, view.id, (v) => ({ hiddenGroups: h ? [...(v.hiddenGroups ?? []).filter((k) => k !== menu.key), menu.key] : (v.hiddenGroups ?? []).filter((k) => k !== menu.key) }));
            setMenu(null);
          }}
          onClose={() => setMenu(null)}
        />
      )}
      {calcMenu && <GroupCalcMenu dbId={dbId} schema={schema} view={view} anchor={calcMenu} onClose={() => setCalcMenu(null)} />}
    </div>
  );
}

/** Hidden groups stay in sight below the others, like the board's Hidden groups column. A click shows one again. */
function HiddenGroups({ groups, prop, byGroup, onShow }: { groups: Group[]; prop: PropertyDef; byGroup: Map<string, Page[]>; onShow: (key: string) => void }) {
  if (!groups.length) return null;
  return (
    <div className="lit-db-sections-hidden" role="group" aria-label="Hidden groups">
      <span className="lit-db-sections-hidden-title">Hidden groups</span>
      {groups.map((g) => (
        <button key={g.key || "__none"} type="button" className="lit-db-sections-hidden-group" data-group={g.label} title="Show group" onClick={() => onShow(g.key)}>
          <GroupLabel group={g} prop={prop} />
          <span className="lit-db-section-count">{byGroup.get(g.key)?.length ?? 0}</span>
        </button>
      ))}
    </div>
  );
}
