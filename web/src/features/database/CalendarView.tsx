// Calendar layout: month or week grid by a date property. Each week is a grid: day cells are the
// background, items are bars placed in lanes that span the days they cover.
import { calendarDay, calendarZone } from "../../../../shared/calendar";
import { useMondayStart } from "../../lib/settings";
import { isPhone } from "../../lib/phone";
import { useMemo, useRef, useState } from "react";
import { I, PageIcon } from "../../components/Icons";
import { Popover } from "../../components/Popover";
import type { DatabaseView, Page, PropValue } from "../../../../shared/types";
import { keepReminder, parseDate, toISODate } from "./model";
import { addRow, updateRow } from "./data";
import { CellDataProvider, RepeatMark } from "./cells";
import { activeTasks } from "../../../../shared/tasks";
import { CardProps, EmptyState, InlineTitleInput, RowMenu, menuPoint, type ViewProps, cardSelection, useLocalRows } from "./common";
import { createDateProperty } from "./viewOps";
import { DI } from "./icons";
import { rowColorClass, useRowColors } from "./colors";
import "./calendar-more.css";

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const DAY = 86400000;
/** Items a day shows before "+N more". A busy day would otherwise render hundreds. */
const DAY_LIMIT = 3;
/** Longest range drawn (a bad end date must not make thousands of cells). */
const MAX_SPAN = 400;

function addDays(d: Date, n: number) {
  const x = new Date(d);
  x.setDate(x.getDate() + n);
  return x;
}
const dayDiff = (a: string, b: string) => Math.round((parseDate(b).getTime() - parseDate(a).getTime()) / DAY);
const shiftDay = (s: string, n: number) => toISODate(addDays(parseDate(s.slice(0, 10)), n)) + s.slice(10);

type DateVal = { start: string; end?: string };
/** One bar: a row's days within one week, as visible column indexes. */
type Seg = { row: Page; c0: number; c1: number; lane: number; contLeft: boolean; contRight: boolean; days: string[] };
type Resize = { id: string; edge: "start" | "end"; day: string };

/** The shown month or week, remembered per database (survives switching views and reload). */
function useAnchor(dbId: string) {
  const key = `lit-db-cal:${dbId}`;
  const [anchor, setAnchorState] = useState(() => {
    const s = localStorage.getItem(key);
    return s && /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : toISODate(calendarDay());
  });
  const setAnchor = (d: Date) => {
    const s = toISODate(d);
    localStorage.setItem(key, s);
    setAnchorState(s);
  };
  return [parseDate(anchor), setAnchor] as const;
}

export function CalendarView(props: ViewProps) {
  return (
    <CellDataProvider schema={props.schema} view={props.view}>
      <Calendar {...props} />
    </CellDataProvider>
  );
}

function Calendar({ dbId, schema, view, selection, rows: queryRows, newRowDefaults, newRowTemplate, onOpen, readOnly, schemaLocked }: ViewProps) {
  const [rows, addLocal] = useLocalRows(queryRows, view.sorts.length > 0);
  const colorOf = useRowColors(view, schema);
  const dateProp =
    schema.properties.find((p) => p.id === view.dateProp && ["date", "created_time", "last_edited_time"].includes(p.type)) ??
    schema.properties.find((p) => p.type === "date");
  // Items placed by the Due date of a task database show ↻ when it repeats.
  const repeatsHere = !!dateProp && dateProp.type === "date" && activeTasks(schema)?.due === dateProp.id;
  const week = view.calendarMode === "week";
  const weekends = view.showWeekends !== false;
  const weekStart = useMondayStart(view.weekStartsMonday) ? 1 : 0;
  const zone = calendarZone();
  const [anchor, setAnchor] = useAnchor(dbId);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ row: Page; el: HTMLElement | DOMRect; rows?: Page[] } | null>(null);
  const cards = cardSelection(selection);
  const openMenu = (e: React.MouseEvent, row: Page) => {
    const el = menuPoint(e);
    if (el) setMenu({ row, rows: cards.menuRows(row), el });
  };
  // Weeks whose "+N more" was clicked show all their items.
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const [noDate, setNoDate] = useState<HTMLElement | null>(null);
  const clearingSelection = useRef(false);
  const [drag, setDragState] = useState<{ id: string; over: string | null; grab: number } | null>(null);
  // Handlers read the drag from this ref: WebKit and Firefox can send dragover and drop before a re-render.
  const dragRef = useRef<{ id: string; over: string | null; grab: number } | null>(null);
  const setDrag = (d: { id: string; over: string | null; grab: number } | null) => {
    dragRef.current = d;
    setDragState(d);
  };
  const [resize, setResizeState] = useState<Resize | null>(null);
  const resizeRef = useRef<Resize | null>(null);
  const setResize = (r: Resize | null) => {
    resizeRef.current = r;
    setResizeState(r);
  };

  const today = toISODate(calendarDay());
  const offsetOf = (d: Date) => (d.getDay() - weekStart + 7) % 7;
  const month = new Date(anchor.getFullYear(), anchor.getMonth(), 1);
  const first = week ? addDays(anchor, -offsetOf(anchor)) : addDays(month, -offsetOf(month));
  const weekCount = week ? 1 : Math.ceil((offsetOf(month) + new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate()) / 7);
  const isWeekend = (d: Date) => d.getDay() === 0 || d.getDay() === 6;
  const weeks = Array.from({ length: weekCount }, (_, w) =>
    Array.from({ length: 7 }, (_, i) => addDays(first, w * 7 + i)).filter((d) => weekends || !isWeekend(d)),
  );
  const cols = weeks[0]?.length ?? 7;
  const weekdays = Array.from({ length: 7 }, (_, i) => (i + weekStart) % 7).filter((d) => weekends || (d !== 0 && d !== 6));

  /** A row's first and last day (YYYY-MM-DD), with a live edge resize applied. */
  const rangeOf = (r: Page): [string, string] | null => {
    if (!dateProp) return null;
    let start: string;
    let end: string;
    if (dateProp.type === "date") {
      const v = r.props?.[dateProp.id] as Partial<DateVal> | undefined;
      if (!v?.start) return null;
      start = v.start.slice(0, 10);
      end = v.end ? v.end.slice(0, 10) : start;
    } else start = end = toISODate(calendarDay(dateProp.type === "created_time" ? r.createdAt : r.updatedAt));
    if (resize?.id === r.id) {
      if (resize.edge === "start") start = resize.day < end ? resize.day : end;
      else end = resize.day > start ? resize.day : start;
    }
    if (end < start) end = start;
    if (dayDiff(start, end) > MAX_SPAN) end = shiftDay(start, MAX_SPAN);
    return [start, end];
  };

  const ranges = useMemo(() => {
    const m = new Map<string, [string, string]>();
    for (const r of rows) {
      const x = rangeOf(r);
      if (x) m.set(r.id, x);
    }
    return m;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, dateProp, resize, zone]);

  if (!dateProp) {
    return (
      <EmptyState
        icon={<DI.Calendar size={28} />}
        title="Add a date to see your calendar"
        text="A calendar places pages by a Date property."
        action={
          readOnly || schemaLocked ? undefined : (
            <button className="lit-btn" onClick={() => createDateProperty(dbId, schema, view.id)}>
              Create a Date property
            </button>
          )
        }
      />
    );
  }
  const editable = dateProp.type === "date" && !readOnly;
  const undated = dateProp.type === "date" ? rows.filter((r) => !ranges.has(r.id)) : [];

  /** Bars of one week, in lanes: earlier and longer items first, then in view order. */
  const layout = (days: Date[]) => {
    const keys = days.map(toISODate);
    const segs: Seg[] = [];
    rows.forEach((row) => {
      const rg = ranges.get(row.id);
      if (!rg || rg[1] < keys[0] || rg[0] > keys[keys.length - 1]) return;
      let c0 = -1;
      let c1 = -1;
      keys.forEach((k, i) => {
        if (k >= rg[0] && k <= rg[1]) {
          if (c0 < 0) c0 = i;
          c1 = i;
        }
      });
      if (c0 < 0) return; // only on hidden weekend days
      segs.push({ row, c0, c1, lane: 0, contLeft: rg[0] < keys[c0], contRight: rg[1] > keys[c1], days: keys.slice(c0, c1 + 1) });
    });
    segs.sort((a, b) => a.c0 - b.c0 || b.c1 - b.c0 - (a.c1 - a.c0));
    const laneEnds: number[] = [];
    for (const s of segs) {
      let l = laneEnds.findIndex((end) => end < s.c0);
      if (l < 0) l = laneEnds.length;
      laneEnds[l] = s.c1;
      s.lane = l;
    }
    return { keys, segs, lanes: laneEnds.length };
  };

  const createOn = (day: string) => {
    if (!editable) return;
    const r = addRow(dbId, { props: { ...(newRowDefaults as Record<string, PropValue>), [dateProp.id]: { start: day } }, templateId: newRowTemplate });
    if (!r) return;
    addLocal(r);
    // Phones: a day is too narrow to type in, so the new row opens (full screen) to be named there.
    if (isPhone()) onOpen(r.id);
    else setEditingId(r.id);
  };

  /** Move a row so the day it was grabbed by lands on `day` (an undated row gets that day). */
  const moveTo = (rowId: string, day: string, grab: number) => {
    const r = rows.find((x) => x.id === rowId);
    if (!r) return;
    const v = r.props?.[dateProp.id] as DateVal | undefined;
    if (!v?.start) return updateRow(dbId, rowId, { props: { [dateProp.id]: { start: day } } });
    const shift = dayDiff(v.start.slice(0, 10), day) - grab;
    if (!shift) return;
    const moved = v.end ? { start: shiftDay(v.start, shift), end: shiftDay(v.end, shift) } : { start: shiftDay(v.start, shift) };
    updateRow(dbId, rowId, { props: { [dateProp.id]: keepReminder(v, moved) } });
  };

  /** The day under a point of a week row (by column). */
  const dayAt = (weekEl: HTMLElement, x: number): string | null => {
    const keys = (weekEl.dataset.days ?? "").split(" ");
    const r = weekEl.getBoundingClientRect();
    const i = Math.floor(((x - r.left) / r.width) * keys.length);
    return keys[Math.max(0, Math.min(keys.length - 1, i))] || null;
  };

  /** Drag a bar's left or right edge to change its start or end day. */
  const startResize = (row: Page, edge: "start" | "end") => (e: React.MouseEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const rg = ranges.get(row.id);
    if (!rg) return;
    setResize({ id: row.id, edge, day: edge === "start" ? rg[0] : rg[1] });
    document.body.classList.add("lit-resizing-x");
    const onMove = (ev: MouseEvent) => {
      const el = document.elementFromPoint(ev.clientX, ev.clientY)?.closest<HTMLElement>(".lit-db-cal-week");
      const day = el ? dayAt(el, ev.clientX) : null;
      const cur = resizeRef.current;
      if (cur && day && day !== cur.day) setResize({ ...cur, day });
    };
    const onUp = () => {
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
      document.body.classList.remove("lit-resizing-x");
      const cur = resizeRef.current;
      setResize(null);
      if (!cur) return;
      const v = row.props?.[dateProp.id] as DateVal | undefined;
      if (!v?.start) return;
      const end = v.end ?? v.start;
      let next: DateVal;
      if (cur.edge === "start") {
        const day = cur.day < end.slice(0, 10) ? cur.day : end.slice(0, 10);
        next = { start: day + v.start.slice(10), end };
      } else {
        const day = cur.day > v.start.slice(0, 10) ? cur.day : v.start.slice(0, 10);
        next = { start: v.start, end: day + end.slice(10) };
      }
      // A range that ends on its first day is a single day again (date only).
      if (next.end === next.start) next = { start: next.start };
      if (next.start !== v.start || (next.end ?? null) !== (v.end ?? null)) updateRow(dbId, row.id, { props: { [dateProp.id]: keepReminder(v, next) } });
    };
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
  };

  const step = (dir: 1 | -1) => setAnchor(week ? addDays(anchor, dir * 7) : new Date(month.getFullYear(), month.getMonth() + dir, 1));
  // Week view is titled by the month most of its days are in.
  const titleDate = week ? addDays(first, 3) : month;
  const unit = week ? "week" : "month";

  return (
    <div className={`lit-db-cal ${week ? "lit-cal-week" : "lit-cal-month"}`}>
      <div className="lit-db-cal-head">
        <div className="lit-db-cal-title">{titleDate.toLocaleDateString("en-US", { month: "long", year: "numeric" })}</div>
        <div className="lit-db-cal-nav">
          {undated.length > 0 && (
            <button className={`lit-db-cal-nodate ${noDate ? "lit-active" : ""}`} onClick={(e) => setNoDate(noDate ? null : e.currentTarget)}>
              No date ({undated.length})
            </button>
          )}
          <button className="lit-db-mini-btn" onClick={() => step(-1)} title={`Previous ${unit}`}>
            <DI.ChevronLeft size={16} />
          </button>
          <button className="lit-db-cal-today" onClick={() => setAnchor(calendarDay())}>
            Today
          </button>
          <button className="lit-db-mini-btn" onClick={() => step(1)} title={`Next ${unit}`}>
            <DI.ChevronRight size={16} />
          </button>
        </div>
      </div>
      <div className="lit-db-cal-weekdays" style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }}>
        {weekdays.map((w) => (
          <div key={w}>{WEEKDAYS[w]}</div>
        ))}
      </div>
      <div className="lit-db-cal-weeks">
        {weeks.map((days) => {
          const { keys, segs, lanes } = layout(days);
          const wkey = keys[0];
          // One extra lane takes the place of the "+1 more" button, so show it instead.
          const capped = !week && lanes > DAY_LIMIT + 1 && !expanded.has(wkey) && !segs.some((s) => s.row.id === editingId && s.lane >= DAY_LIMIT);
          const shownLanes = capped ? DAY_LIMIT : lanes;
          const hidden = keys.map((_, i) => segs.filter((s) => s.lane >= shownLanes && s.c0 <= i && s.c1 >= i).length);
          return (
            <div
              key={wkey}
              className="lit-db-cal-week"
              data-days={keys.join(" ")}
              style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))`, gridTemplateRows: `28px repeat(${shownLanes + (capped ? 1 : 0)}, auto) 1fr` }}
              onDragOver={(e) => {
                const d = dragRef.current;
                if (!d) return;
                e.preventDefault();
                const day = dayAt(e.currentTarget, e.clientX);
                if (day && d.over !== day) setDrag({ ...d, over: day });
              }}
              onDrop={(e) => {
                e.preventDefault();
                const d = dragRef.current;
                const day = dayAt(e.currentTarget, e.clientX);
                if (d && day) moveTo(d.id, day, d.grab);
                setDrag(null);
              }}
            >
              {days.map((d, i) => {
                const key = keys[i];
                const outside = !week && d.getMonth() !== month.getMonth();
                return (
                  <div
                    key={key}
                    data-day={key}
                    style={{ gridColumn: i + 1, gridRow: "1 / -1" }}
                    className={`lit-db-cal-day ${outside ? "lit-outside" : ""} ${isWeekend(d) ? "lit-weekend" : ""} ${drag?.over === key ? "lit-drop-target" : ""}`}
                    // Selection clears on mousedown, before the browser delivers the click.
                    onMouseDown={() => { clearingSelection.current = cards.selected.size > 0; }}
                    onClick={() => {
                      if (clearingSelection.current || editingId || menu || noDate) return;
                      createOn(key);
                    }}
                  >
                    <div className="lit-db-cal-daynum">
                      {editable && (
                        <button
                          className="lit-db-mini-btn lit-db-cal-add"
                          onClick={(e) => {
                            e.stopPropagation();
                            createOn(key);
                          }}
                        >
                          <I.Plus size={14} />
                        </button>
                      )}
                      <span className={key === today ? "lit-today" : ""}>
                        {d.getDate() === 1 || (week && i === 0) ? d.toLocaleDateString("en-US", { month: "short", day: "numeric" }) : d.getDate()}
                      </span>
                    </div>
                  </div>
                );
              })}
              {segs
                .filter((s) => s.lane < shownLanes)
                .map((s) => {
                  const r = s.row;
                  const canEdit = editable && !r.locked && editingId !== r.id;
                  return (
                    <div
                      key={r.id}
                      className={`lit-db-cal-item ${cards.selected.has(r.id) ? "lit-card-selected" : ""} ${s.c1 > s.c0 || s.contLeft || s.contRight ? "lit-multi" : ""} ${s.contLeft ? "lit-cont-left" : ""} ${
                        s.contRight ? "lit-cont-right" : ""
                      } ${drag?.id === r.id ? "lit-dragging" : ""} ${resize?.id === r.id ? "lit-resizing" : ""} ${rowColorClass(colorOf(r))}`}
                      data-row={r.id}
                      data-days={s.days.join(" ")}
                      style={{ gridColumn: `${s.c0 + 1} / span ${s.c1 - s.c0 + 1}`, gridRow: s.lane + 2 }}
                      draggable={canEdit && !resize}
                      onDragStart={(e) => {
                        if (resizeRef.current) return e.preventDefault();
                        e.dataTransfer.effectAllowed = "move";
                        e.dataTransfer.setData("text/plain", r.id);
                        // Keep the day it was grabbed by under the pointer.
                        const weekEl = e.currentTarget.closest<HTMLElement>(".lit-db-cal-week");
                        const at = weekEl ? dayAt(weekEl, e.clientX) : null;
                        const rg = ranges.get(r.id);
                        setDrag({ id: r.id, over: null, grab: at && rg ? Math.max(0, dayDiff(rg[0], at)) : 0 });
                      }}
                      onDragEnd={() => setDrag(null)}
                      onClick={(e) => {
                        e.stopPropagation();
                        if (!cards.click(e, r) && editingId !== r.id) onOpen(r.id);
                      }}
                      onContextMenu={(e) => openMenu(e, r)}
                    >
                      <div className="lit-db-cal-item-title">
                        {r.icon && view.showIcon !== false && (
                          <span className="lit-db-card-icon">
                            <PageIcon icon={r.icon} size={12} />
                          </span>
                        )}
                        {editingId === r.id ? <InlineTitleInput dbId={dbId} row={r} onDone={() => setEditingId(null)} /> : <span dir="auto">{r.title || "Untitled"}</span>}
                        {repeatsHere && <RepeatMark value={r.props?.[dateProp.id]} />}
                      </div>
                      <CalendarCardProps dbId={dbId} view={view} row={r} schema={schema} exclude={dateProp.id} readOnly={readOnly} />
                      {canEdit && dateProp.type === "date" && !s.contLeft && (
                        <span className="lit-db-cal-edge lit-edge-start" title="Drag to change the start date" onMouseDown={startResize(r, "start")} />
                      )}
                      {canEdit && dateProp.type === "date" && !s.contRight && (
                        <span className="lit-db-cal-edge lit-edge-end" title="Drag to change the end date" onMouseDown={startResize(r, "end")} />
                      )}
                    </div>
                  );
                })}
              {capped &&
                hidden.map((n, i) =>
                  n > 0 ? (
                    <button
                      key={`more-${keys[i]}`}
                      className="lit-db-cal-more"
                      data-day={keys[i]}
                      style={{ gridColumn: i + 1, gridRow: shownLanes + 2 }}
                      onClick={(e) => {
                        e.stopPropagation();
                        setExpanded((s) => new Set(s).add(wkey));
                      }}
                    >
                      +{n} more
                    </button>
                  ) : null,
                )}
            </div>
          );
        })}
      </div>
      {noDate && (
        <Popover anchor={noDate} onClose={() => setNoDate(null)} placement="bottom-end" width={260}>
          <div className="lit-menu-label-row">No date</div>
          <div className="lit-db-cal-nodate-list">
            {undated.map((r) => (
              <div
                key={r.id}
                className={`lit-db-cal-nodate-item ${cards.selected.has(r.id) ? "lit-card-selected" : ""}`}
                data-row={r.id}
                draggable={editable && !r.locked}
                title={editable ? "Drag onto a day to give it a date" : undefined}
                onDragStart={(e) => {
                  e.dataTransfer.effectAllowed = "move";
                  e.dataTransfer.setData("text/plain", r.id);
                  setDrag({ id: r.id, over: null, grab: 0 });
                }}
                onDragEnd={() => {
                  setDrag(null);
                  setNoDate(null);
                }}
                onContextMenu={(e) => openMenu(e, r)}
                onClick={(e) => {
                  if (cards.click(e, r)) return;
                  setNoDate(null);
                  onOpen(r.id);
                }}
              >
                <PageIcon icon={r.icon} size={14} />
                <span dir="auto">{r.title || "Untitled"}</span>
              </div>
            ))}
          </div>
        </Popover>
      )}
      {menu && (
        <RowMenu
          dbId={dbId}
          row={menu.row}
          rows={menu.rows}
          onDone={cards.clear}
          anchor={menu.el}
          onClose={() => setMenu(null)}
          readOnly={readOnly}
          onRename={readOnly || noDate ? undefined : () => setEditingId(menu.row.id)}
        />
      )}
    </div>
  );
}

/** The view's visible properties on a calendar card (the calendar's own date is its place, so not repeated). */
function CalendarCardProps(p: { dbId: string; view: DatabaseView; row: Page; schema: ViewProps["schema"]; exclude: string; readOnly?: boolean }) {
  return <CardProps dbId={p.dbId} schema={p.schema} view={p.view} row={p.row} exclude={[p.exclude]} readOnly={p.readOnly} />;
}
