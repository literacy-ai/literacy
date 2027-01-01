import { calendarDay, calendarZone } from "../../../../shared/calendar";
import { deviceZone, fitReminder, reminderLabel, reminderOptions, type DateWithReminder, type Reminder } from "../../../../shared/reminders";
import {
  activeTasks,
  isDoneValue,
  cleanRepeat,
  MAX_EVERY,
  MAX_TIMES,
  nthOf,
  ordinal,
  presetOf,
  repeatLabel,
  repeatPresets,
  WEEKDAY_NAMES,
  type Repeat,
  type RepeatUnit,
} from "../../../../shared/tasks";
import { Avatar as SharedAvatar } from "../../components/Avatar";
// Display and editing of property values. Shared by the table, cards, and the row page.
import { useMondayStart, useMonthGrid } from "../../lib/settings";
import { createContext, Fragment, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useQueries, type UseQueryResult } from "@tanstack/react-query";
import { Popover, MenuDivider, MenuItem } from "../../components/Popover";
import { I, PageIcon } from "../../components/Icons";
import { useBootstrap, useMe, useUsers } from "../../lib/api";
import { useUnsavedDraft } from "../../lib/saveTracker";
import { pageLink } from "../../lib/router";
import { isPhone } from "../../lib/phone";
import {
  TITLE_PROP_ID,
  type DatabaseSchema,
  type DatabaseView,
  type Page,
  type PropValue,
  type PropertyDef,
  type SelectColor,
  type SelectOption,
  type User,
} from "../../../../shared/types";
import {
  asArray,
  COLORS,
  COLOR_LABEL,
  formatDate,
  formatDateValue,
  formatNumber,
  numberInput,
  parseNumberInput,
  formatTimestamp,
  followRepeat,
  getValue,
  isReadOnly,
  newId,
  optionList,
  parseDate,
  randomColor,
  STATUS_GROUPS,
  statusGroupOf,
  toISODate,
} from "./model";
import { atLeast, useAccess } from "../sharing/access";
import { databaseQuery, undoGroup, updateProperty, updateRow, useDatabase, type DbData } from "./data";
import { DI } from "./icons";
import { Dropdown } from "./Dropdown";

// ---------------------------------------------------------------------------
// Small display pieces

export function Tag({ option, onRemove, dot }: { option: SelectOption; onRemove?: () => void; dot?: boolean }) {
  return (
    <span className={`lit-db-tag lit-c-${option.color} ${dot ? "lit-db-status" : ""}`}>
      {dot && <span className="lit-db-dot" />}
      <span dir="auto" className="lit-db-tag-text">{option.name}</span>
      {onRemove && (
        <button
          className="lit-db-tag-x"
          onClick={(e) => {
            e.stopPropagation();
            onRemove();
          }}
        >
          <I.Close size={12} />
        </button>
      )}
    </span>
  );
}

export function Avatar({ user, size = 20 }: { user: User | undefined; size?: number }) {
  if (!user) return <span className="lit-db-avatar" style={{ width: size, height: size }} />;
  return <SharedAvatar user={user} size={size} className="lit-db-avatar" />;
}

export function PersonChip({ user, onRemove }: { user: User | undefined; onRemove?: () => void }) {
  return (
    <span className="lit-db-person">
      <Avatar user={user} />
      <span dir="auto" className="lit-db-person-name">{user?.name ?? "Unknown"}</span>
      {onRemove && (
        <button
          className="lit-db-tag-x"
          onClick={(e) => {
            e.stopPropagation();
            onRemove();
          }}
        >
          <I.Close size={12} />
        </button>
      )}
    </span>
  );
}

function RelationChip({ page, id }: { page: Page | undefined; id: string }) {
  const link = pageLink(id);
  return (
    <a
      className="lit-db-relation"
      href={link.href}
      onClick={(e) => {
        e.stopPropagation();
        link.onClick(e);
      }}
    >
      <span className="lit-db-relation-icon">
        <PageIcon icon={page?.icon} kind={page?.kind} size={14} />
      </span>
      <span dir="auto" className="lit-db-relation-title">{page ? page.title || "Untitled" : "Unavailable page"}</span>
    </a>
  );
}

export function CheckMark({ mixed = false }: { mixed?: boolean }) {
  return (
    <svg aria-hidden width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round">
      <path d={mixed ? "M4.3 7h5.4" : "M3.2 7.2 6 10.7 10.8 3.3"} strokeWidth={mixed ? 1.3 : 1.7} />
    </svg>
  );
}

export function CheckboxBox({ checked, onToggle }: { checked: boolean; onToggle?: () => void }) {
  return (
    <span
      className={`lit-db-checkbox ${checked ? "lit-checked" : ""}`}
      role="checkbox"
      aria-checked={checked}
      onClick={(e) => {
        if (!onToggle) return;
        e.stopPropagation();
        onToggle();
      }}
    >
      {checked && <CheckMark />}
    </span>
  );
}

function linkHref(prop: PropertyDef, s: string) {
  if (prop.type === "email") return `mailto:${s}`;
  if (prop.type === "phone") return `tel:${s.replace(/[^\d+]/g, "")}`;
  return /^[a-z]+:/i.test(s) ? s : `https://${s}`;
}

const NO_ROWS: Page[] = [];
const NO_USERS: User[] = [];

/** Relation targets for a relation property (rows of the target database). */
export function useRelationRows(prop?: PropertyDef) {
  return relationRows(useDatabase(prop?.type === "relation" ? prop.relationDatabaseId : null));
}

/** Group labels follow exactly the same access checks and live updates as relation cells. */
export function useGroupTargets(prop?: PropertyDef) {
  return rowIndex(useRelationRows(prop));
}

/** Whether the user may reorder the related database's rows, which is what reorders relation groups. */
export function useCanReorderTargets(prop?: PropertyDef) {
  return atLeast(useAccess(prop?.type === "relation" ? prop.relationDatabaseId ?? "" : ""), "edit");
}

// Rows by id, built once per rows array: relation chips look up their page in it.
const rowIndexes = new WeakMap<Page[], Map<string, Page>>();
function rowIndex(rows: Page[]) {
  let m = rowIndexes.get(rows);
  if (!m) rowIndexes.set(rows, (m = new Map(rows.map((r) => [r.id, r]))));
  return m;
}

/**
 * Data that cell values read: the workspace's people and the rows of related databases.
 * A view provides it once, so its hundreds of cells don't each subscribe to the same queries.
 */
type CellData = { users: User[]; relations: Map<string, Page[]> };
const CellDataContext = createContext<CellData | null>(null);

// A failed refresh can retain cached titles even after access was revoked.
const relationRows = (r: UseQueryResult<DbData>) => r.isError ? NO_ROWS : r.data?.rows ?? NO_ROWS;
const relationRowsOf = (results: UseQueryResult<DbData>[]) => results.map(relationRows);

export function CellDataProvider({ schema, view, children }: { schema: DatabaseSchema; view: DatabaseView; children: ReactNode }) {
  const { data: boot } = useBootstrap();
  const users = boot?.users ?? NO_USERS;
  // Related databases of the relations the view shows (a hidden one is not loaded, as before).
  const relIds = useMemo(() => {
    const ids = schema.properties.flatMap((p) =>
      p.type === "relation" && p.relationDatabaseId && !view.hidden.includes(p.id) ? [p.relationDatabaseId] : [],
    );
    return [...new Set(ids)];
  }, [schema.properties, view.hidden]);
  const queries = useMemo(() => relIds.map(databaseQuery), [relIds]);
  // combine keeps the same array while no related database changed.
  const relRows = useQueries({ queries, combine: relationRowsOf });
  const value = useMemo(
    () => ({ users, relations: new Map(relIds.map((id, i) => [id, relRows[i] ?? NO_ROWS])) }),
    [users, relIds, relRows],
  );
  return <CellDataContext.Provider value={value}>{children}</CellDataContext.Provider>;
}

function RelationChips({ ids, rows }: { ids: string[]; rows: Page[] }) {
  const byId = rowIndex(rows);
  return (
    <>
      {ids.map((id) => (
        <RelationChip key={id} id={id} page={byId.get(id)} />
      ))}
    </>
  );
}

/** Outside a CellDataProvider (e.g. the table and the row page): read the related database here. */
function RelationValueQuery({ prop, ids }: { prop: PropertyDef; ids: string[] }) {
  return <RelationChips ids={ids} rows={useRelationRows(prop)} />;
}

function RelationValue({ prop, ids }: { prop: PropertyDef; ids: string[] }) {
  const rows = useContext(CellDataContext)?.relations.get(prop.relationDatabaseId ?? "");
  return rows ? <RelationChips ids={ids} rows={rows} /> : <RelationValueQuery prop={prop} ids={ids} />;
}

function PersonChips({ ids, users, wrap }: { ids: string[]; users: User[]; wrap?: boolean }) {
  return (
    <span className={`lit-db-tags ${wrap ? "lit-wrap" : ""}`}>
      {ids.map((id) => (
        <PersonChip key={id} user={users.find((u) => u.id === id)} />
      ))}
    </span>
  );
}

function PersonValueQuery({ ids, wrap }: { ids: string[]; wrap?: boolean }) {
  return <PersonChips ids={ids} users={useUsers()} wrap={wrap} />;
}

function PersonValue({ ids, wrap }: { ids: string[]; wrap?: boolean }) {
  const users = useContext(CellDataContext)?.users;
  return users ? <PersonChips ids={ids} users={users} wrap={wrap} /> : <PersonValueQuery ids={ids} wrap={wrap} />;
}

/**
 * Read-only rendering of a value. `onCheck` makes checkboxes clickable.
 * Returns null for empty values so callers can show a placeholder.
 */
export function CellValue({
  row,
  prop,
  onCheck,
  wrap,
}: {
  row: Page;
  prop: PropertyDef;
  onCheck?: (v: boolean) => void;
  wrap?: boolean;
}): ReactNode {
  const v = getValue(row, prop);
  switch (prop.type) {
    case "checkbox":
      return <CheckboxBox checked={v === true} onToggle={onCheck ? () => onCheck(v !== true) : undefined} />;
    case "select":
    case "status":
    case "multi_select": {
      const opts = optionList(prop, v);
      if (!opts.length) return null;
      return (
        <span className={`lit-db-tags ${wrap ? "lit-wrap" : ""}`}>
          {opts.map((o) => (
            <Tag key={o.id} option={o} dot={prop.type === "status"} />
          ))}
        </span>
      );
    }
    case "number":
      return typeof v === "number" ? <span className="lit-db-number">{formatNumber(v, prop.numberFormat, prop.decimals)}</span> : null;
    case "date": {
      const s = formatDateValue(v, prop);
      if (!s) return null;
      return <DateValue text={s} value={v as DateVal} prop={prop} row={row} />;
    }
    case "created_time":
    case "last_edited_time":
      return <span className="lit-db-text">{formatTimestamp(v as number, prop)}</span>;
    case "person":
    case "created_by":
    case "last_edited_by": {
      const ids = Array.isArray(v) ? v : [];
      if (!ids.length) return null;
      return <PersonValue ids={ids} wrap={wrap} />;
    }
    case "relation": {
      const ids = Array.isArray(v) ? v : [];
      if (!ids.length) return null;
      return (
        <span className={`lit-db-tags ${wrap ? "lit-wrap" : ""}`}>
          <RelationValue prop={prop} ids={ids} />
        </span>
      );
    }
    case "url":
    case "email":
    case "phone": {
      if (typeof v !== "string" || !v) return null;
      return (
        <a
          className="lit-db-link"
          href={linkHref(prop, v)}
          target={prop.type === "url" ? "_blank" : undefined}
          rel="noreferrer"
          onClick={(e) => e.stopPropagation()}
        >
          {v}
        </a>
      );
    }
  }
  if (typeof v !== "string" || !v) return null;
  return <span dir="auto" className={`lit-db-text ${wrap ? "lit-wrap" : ""}`}>{v}</span>;
}

/**
 * The Due property of the task database that the shown values belong to, while it is one: only
 * its dates repeat (the ↻ mark and the Repeat row of the date picker). Views and row pages set it.
 */
const TaskDueContext = createContext<{ due: string; assignee: string; doneProp: PropertyDef | undefined } | null>(null);

export function TaskDueProvider({ schema, children }: { schema: Pick<DatabaseSchema, "tasks" | "properties">; children: ReactNode }) {
  const t = activeTasks(schema);
  const doneProp = t ? schema.properties.find((p) => p.id === t.done) : undefined;
  const value = useMemo(() => (t?.due ? { due: t.due, assignee: t.assignee, doneProp } : null), [t?.due, t?.assignee, doneProp]);
  return <TaskDueContext.Provider value={value}>{children}</TaskDueContext.Provider>;
}

/** Whether a property's dates can repeat where it is shown (the Due of an active task database). */
export function useRepeats(prop: PropertyDef) {
  const ctx = useContext(TaskDueContext);
  return !!ctx && ctx.due === prop.id && prop.type === "date";
}

/** An open task whose Due day has passed (shown red). */
function useOverdue(row: Page | undefined, prop: PropertyDef, d: DateVal) {
  const ctx = useContext(TaskDueContext);
  if (!ctx || !row || ctx.due !== prop.id || !d?.start) return false;
  if (isDoneValue(ctx.doneProp, row.props?.[ctx.doneProp?.id ?? ""])) return false;
  return d.start.slice(0, 10) < toISODate(calendarDay());
}

/** A small ↻ after a date that repeats; its rule in words on hover. Nothing when it doesn't repeat. */
export function RepeatMark({ value }: { value: PropValue | undefined }) {
  const d = value as DateVal;
  const rule = d?.start ? cleanRepeat(d.repeat) : undefined;
  if (!rule || !d) return null;
  const label = `Repeats: ${repeatLabel(rule, d.start.slice(0, 10))}`;
  return (
    <span className="lit-db-date-repeat" role="img" aria-label={label} title={label}>
      <DI.Repeat size={13} aria-hidden />
    </span>
  );
}

/** A date value, with an alarm clock when it has a reminder and ↻ when it repeats. */
function DateValue({ text, value: d, prop, row }: { text: string; value: DateVal; prop: PropertyDef; row?: Page }) {
  const repeats = useRepeats(prop) && !!d?.start && !!cleanRepeat(d.repeat);
  const overdue = useOverdue(row, prop, d);
  const reminder = d?.start ? fitReminder(d.reminder, !!timeOf(d.start)) : "";
  if (!reminder && !repeats && !overdue) return <span className="lit-db-text">{text}</span>;
  if (!d) return <span className="lit-db-text">{text}</span>;
  // Like an inline reminder: red once its day has come. An open task past its due day too.
  const due = overdue || (!!reminder && d.start.slice(0, 10) <= toISODate(calendarDay()));
  const label = reminder ? `Reminder: ${reminderLabel(reminder, !!timeOf(d.start))}` : "";
  return (
    <span className={`lit-db-date-value ${due ? "lit-due" : ""}`}>
      <span className="lit-db-text">{text}</span>
      {reminder && (
        <span className="lit-db-date-alarm" role="img" aria-label={label} title={label}>
          <DI.Alarm size={13} aria-hidden />
        </span>
      )}
      {repeats && <RepeatMark value={d} />}
    </span>
  );
}

// ---------------------------------------------------------------------------
// Editors

export type EditTarget = { row: Page; prop: PropertyDef; rect: DOMRect; text?: string };
/** Why an editor closed: Tab / Shift+Tab move to the next cell, Enter keeps the cell selected. */
export type CloseHow = "tab" | "shift-tab" | "enter";

/** Popover editor for one value. Checkbox and read-only types are handled by the caller. */
export function CellEditor({
  dbId,
  target,
  onClose,
  onSet,
}: {
  dbId: string;
  target: EditTarget;
  onClose: (how?: CloseHow) => void;
  /** Where a new value goes instead of the target row (bulk edit of selected rows). */
  onSet?: (v: PropValue) => void;
}) {
  const { row, prop, rect } = target;
  const repeats = useRepeats(prop);
  if (isReadOnly(prop.type) || prop.type === "checkbox") return null;
  const overlay = new DOMRect(rect.left, rect.top - 4, rect.width, 0);
  const set = (v: PropValue) =>
    onSet
      ? onSet(v)
      : prop.id === TITLE_PROP_ID
        ? updateRow(dbId, row.id, { title: String(v ?? "") })
        : updateRow(dbId, row.id, { props: { [prop.id]: v } });
  // Tab inside a picker leaves it and moves to the next cell, like in the text editor.
  const onTab = (e: React.KeyboardEvent) => {
    if (e.key !== "Tab") return;
    // Not from a menu or panel opened from the picker (the Custom repeat fields): Tab moves between those.
    if ((e.target as HTMLElement).closest(".lit-popover") !== e.currentTarget.closest(".lit-popover")) return;
    e.preventDefault();
    e.stopPropagation();
    onClose(e.shiftKey ? "shift-tab" : "tab");
  };

  switch (prop.type) {
    case "select":
    case "status":
    case "multi_select":
      return (
        <Popover anchor={overlay} onClose={onClose} className="lit-db-pop" width={Math.max(rect.width, 300)}>
          <div onKeyDown={onTab}>
            <SelectPicker dbId={dbId} prop={prop} value={getValue(row, prop)} onChange={set} onDone={() => onClose("enter")} initialQuery={target.text} />
          </div>
        </Popover>
      );
    case "date":
      return (
        <Popover anchor={rect} onClose={onClose} className="lit-db-pop" width={280}>
          <div onKeyDown={onTab}>
            <DatePicker value={getValue(row, prop) as DateVal} onChange={set} onDone={() => onClose("enter")} typed={target.text} repeats={repeats} row={row} />
          </div>
        </Popover>
      );
    case "person":
      return (
        <Popover anchor={overlay} onClose={onClose} className="lit-db-pop" width={Math.max(rect.width, 300)}>
          <div onKeyDown={onTab}>
            <PersonPicker limitOne={prop.limitOne} value={asArray(getValue(row, prop))} onChange={set} initialQuery={target.text} />
          </div>
        </Popover>
      );
    case "relation":
      return (
        <Popover anchor={overlay} onClose={onClose} className="lit-db-pop" width={Math.max(rect.width, 320)}>
          <div onKeyDown={onTab}>
            <RelationPicker dbId={dbId} prop={prop} value={asArray(getValue(row, prop))} onChange={set} initialQuery={target.text} />
          </div>
        </Popover>
      );
  }
  return <TextEditor prop={prop} rect={rect} initial={getValue(row, prop)} typed={target.text} onCommit={set} onClose={onClose} />;
}

/**
 * The on-screen keyboard that suits a value: @ for emails, digits for phone numbers.
 * Numbers keep the normal keyboard: iPhone's decimal pad has no minus sign.
 */
const INPUT_MODE: Partial<Record<PropertyDef["type"], React.HTMLAttributes<HTMLElement>["inputMode"]>> = {
  url: "url",
  email: "email",
  phone: "tel",
};

/**
 * Phones: keep a cell editor above the on-screen keyboard. When the keyboard covers it, the
 * page under the cell scrolls up (as far as it can) and the editor moves up by the same amount.
 */
function useKeyboardLift(editor: React.RefObject<HTMLElement | null>, rect: DOMRect, setLift: (f: (n: number) => number) => void) {
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv || !isPhone()) return;
    // The editor covers its cell: find the cell's scrolling box from what is under it.
    const under = document
      .elementsFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
      .find((n) => !n.closest(".lit-popover"));
    let scroller: Element | null = null;
    for (let n = under?.parentElement ?? null; n && !scroller; n = n.parentElement) {
      const y = getComputedStyle(n).overflowY;
      if ((y === "auto" || y === "scroll") && n.scrollHeight > n.clientHeight) scroller = n;
    }
    scroller ??= document.scrollingElement;
    const fit = () => {
      const box = editor.current?.closest(".lit-popover")?.getBoundingClientRect();
      if (!box) return;
      const top = vv.offsetTop + 8;
      const by = Math.min(Math.ceil(box.bottom - (vv.offsetTop + vv.height - 8)), Math.floor(box.top - top));
      if (by <= 0) return;
      if (scroller) scroller.scrollTop += by;
      setLift((l) => l + by);
    };
    fit();
    vv.addEventListener("resize", fit);
    vv.addEventListener("scroll", fit);
    return () => {
      vv.removeEventListener("resize", fit);
      vv.removeEventListener("scroll", fit);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
}

function TextEditor({
  prop,
  rect,
  initial,
  typed,
  onCommit,
  onClose,
}: {
  prop: PropertyDef;
  rect: DOMRect;
  initial: PropValue | undefined;
  /** Text typed on a selected cell: replaces the value. */
  typed?: string;
  onCommit: (v: PropValue) => void;
  onClose: (how?: CloseHow) => void;
}) {
  const start = typeof initial === "number" ? numberInput(initial, prop.numberFormat) : typeof initial === "string" ? initial : "";
  const [text, setText] = useState(typed ?? start);
  useUnsavedDraft(text !== start);
  const textRef = useRef(text);
  textRef.current = text;
  const ref = useRef<HTMLTextAreaElement>(null);
  const done = useRef(false);

  const commit = (how?: CloseHow) => {
    if (done.current) return;
    done.current = true;
    const t = textRef.current;
    if (t !== start) {
      if (prop.type === "number") {
        const n = parseNumberInput(t, prop.numberFormat);
        onCommit(t.trim() === "" || !Number.isFinite(n) ? null : n);
      } else onCommit(prop.id === TITLE_PROP_ID ? t.replace(/\n/g, " ") : t);
    }
    onClose(how);
  };

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.focus({ preventScroll: true });
    el.setSelectionRange(el.value.length, el.value.length);
  }, []);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "0px";
    el.style.height = `${Math.max(el.scrollHeight, rect.height)}px`;
  }, [text, rect.height]);

  // How far the editor (and, when it can scroll, the page under it) moved up out of the keyboard's way.
  const [lift, setLift] = useState(0);
  useKeyboardLift(ref, rect, setLift);
  const anchor = useMemo(() => new DOMRect(rect.left, rect.top - 4 - lift, rect.width, 0), [rect, lift]);
  return (
    // Stays on its cell on phones too (not a bottom sheet): you type right where the value is.
    <Popover anchor={anchor} onClose={() => commit()} className="lit-db-pop lit-db-textpop" width={Math.max(rect.width, 240)} sheet={false}>
      <textarea
        ref={ref}
        inputMode={INPUT_MODE[prop.type]}
        dir={prop.type === "text" ? "auto" : "ltr"}
        className={`lit-db-textarea ${prop.type === "number" ? "lit-num" : ""} ${prop.id === TITLE_PROP_ID ? "lit-title-cell" : ""}`}
        value={text}
        rows={1}
        spellCheck={prop.type === "text"}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !(e.shiftKey && prop.type === "text" && prop.id !== TITLE_PROP_ID)) {
            e.preventDefault();
            commit("enter");
          } else if (e.key === "Tab") {
            e.preventDefault();
            commit(e.shiftKey ? "shift-tab" : "tab");
          }
        }}
      />
    </Popover>
  );
}

// ---- select

/** Search box + chips at the top of picker popovers. */
function PickerHead({
  chips,
  query,
  setQuery,
  placeholder,
  onKeyDown,
}: {
  chips: ReactNode;
  query: string;
  setQuery: (s: string) => void;
  placeholder: string;
  onKeyDown?: (e: React.KeyboardEvent<HTMLInputElement>) => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    // Phones: the keyboard would cover half the choices. Focus only to keep typed text.
    if (isPhone() && !el.value) return;
    el.focus({ preventScroll: true });
    el.setSelectionRange(el.value.length, el.value.length);
  }, []);
  return (
    <div className="lit-db-pickhead" onClick={() => ref.current?.focus()}>
      {chips}
      <input
        ref={ref}
        dir="auto"
        className="lit-db-pickinput"
        value={query}
        placeholder={chips ? "" : placeholder}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={onKeyDown}
      />
    </div>
  );
}

// Keep keyboard navigation identical for options, people and linked pages.
function usePickerKeys(count: number) {
  const [index, setIndex] = useState(0);
  const hi = Math.min(index, Math.max(0, count - 1));
  const list = useRef<HTMLDivElement>(null);
  const scrolling = useRef(false);
  useLayoutEffect(() => {
    if (!scrolling.current) return;
    scrolling.current = false;
    list.current?.querySelector(".lit-active")?.scrollIntoView({ block: "nearest" });
  }, [hi]);

  function navigate(e: React.KeyboardEvent<HTMLInputElement>, pick: (index: number) => void) {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const next = Math.max(0, Math.min(count - 1, hi + (e.key === "ArrowDown" ? 1 : -1)));
      scrolling.current = next !== hi;
      setIndex(next);
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (count) pick(hi);
    }
  }

  function item(i: number) {
    return { className: `lit-db-pickrow lit-key-option ${hi === i ? "lit-active" : ""}`, onMouseMove: () => { if (hi !== i) setIndex(i); } };
  }
  return { list, navigate, item, reset: () => setIndex(0) };
}

export function SelectPicker({
  dbId,
  prop,
  value,
  onChange,
  onDone,
  initialQuery,
}: {
  dbId: string;
  prop: PropertyDef;
  value: PropValue | undefined;
  onChange: (v: PropValue) => void;
  onDone?: () => void;
  initialQuery?: string;
}) {
  const multi = prop.type === "multi_select";
  // Status options are listed under their group (To-do / In progress / Complete).
  const grouped = prop.type === "status";
  const [q, setQ] = useState(initialQuery ?? "");
  const [menu, setMenu] = useState<{ el: HTMLElement; option: SelectOption } | null>(null);
  const options = prop.options ?? [];
  const selected = optionList(prop, value);
  const query = q.trim().toLowerCase();
  const found = options.filter((o) => o.name.toLowerCase().includes(query));
  const matches = grouped ? STATUS_GROUPS.flatMap((g) => found.filter((o) => statusGroupOf(o) === g.id)) : found;
  const exact = options.some((o) => o.name.toLowerCase() === query);
  const canCreate = !!query && !exact;
  const count = matches.length + (canCreate ? 1 : 0);
  const keys = usePickerKeys(count);
  const [newColor] = useState(() => randomColor());

  const pick = (o: SelectOption) => {
    if (multi) {
      const ids = selected.map((s) => s.id);
      onChange(ids.includes(o.id) ? ids.filter((x) => x !== o.id) : [...ids, o.id]);
      setQ("");
    } else {
      onChange(o.id);
      onDone?.();
    }
  };
  const create = () => {
    // New options get a random non-default color. New status options go to To-do.
    const o: SelectOption = { id: newId(), name: q.trim(), color: newColor, ...(grouped ? { group: "todo" as const } : {}) };
    undoGroup(() => {
      updateProperty(dbId, prop.id, { options: [...options, o] });
      pick(o);
    });
    setQ("");
  };
  const remove = (id: string) => (multi ? onChange(selected.filter((s) => s.id !== id).map((s) => s.id)) : onChange(null));

  return (
    <div className="lit-db-picker">
      <PickerHead
        chips={
          selected.length ? (
            <>
              {selected.map((o) => (
                <Tag key={o.id} option={o} dot={prop.type === "status"} onRemove={() => remove(o.id)} />
              ))}
            </>
          ) : null
        }
        query={q}
        setQuery={(s) => {
          setQ(s);
          keys.reset();
        }}
        placeholder="Search for an option..."
        onKeyDown={(e) => {
          keys.navigate(e, (i) => matches[i] ? pick(matches[i]) : create());
          if (!e.nativeEvent.isComposing && e.key === "Backspace" && !q && selected.length) {
            remove(selected[selected.length - 1].id);
          }
        }}
      />
      {(!grouped || !options.length) && (
        <div className="lit-db-picklabel">{options.length || canCreate ? "Select an option or create one" : "Type to create an option"}</div>
      )}
      <div className="lit-db-picklist" ref={keys.list}>
        {matches.map((o, i) => (
          <Fragment key={o.id}>
            {grouped && (i === 0 || statusGroupOf(matches[i - 1]) !== statusGroupOf(o)) && (
              <div className={`lit-db-picklabel lit-db-pickgroup ${i > 0 ? "lit-db-pickgroup-sep" : ""}`} data-group={statusGroupOf(o)}>
                {STATUS_GROUPS.find((g) => g.id === statusGroupOf(o))!.name}
              </div>
            )}
            <div {...keys.item(i)} onClick={() => pick(o)}>
              <span className="lit-db-pickrow-main">
                <Tag option={o} dot={prop.type === "status"} />
              </span>
              {selected.some((s) => s.id === o.id) && multi && <DI.Check size={14} className="lit-db-pickcheck" />}
              <button
                className="lit-db-mini-btn"
                onClick={(e) => {
                  e.stopPropagation();
                  setMenu({ el: e.currentTarget, option: o });
                }}
              >
                <I.Dots size={14} />
              </button>
            </div>
          </Fragment>
        ))}
        {canCreate && (
          <>
            {grouped && matches.length > 0 && <div className="lit-db-pickdivider" />}
            <div {...keys.item(matches.length)} onClick={create}>
              <span className="lit-db-create-label">Create</span>
              <Tag option={{ id: "", name: q.trim(), color: newColor }} dot={prop.type === "status"} />
            </div>
          </>
        )}
      </div>
      {menu && (
        <OptionMenu
          anchor={menu.el}
          status={grouped}
          option={options.find((o) => o.id === menu.option.id) ?? menu.option}
          onClose={() => setMenu(null)}
          onChange={(o) => updateProperty(dbId, prop.id, { options: options.map((x) => (x.id === o.id ? o : x)) })}
          onDelete={() => {
            updateProperty(dbId, prop.id, { options: options.filter((x) => x.id !== menu.option.id) });
            setMenu(null);
          }}
        />
      )}
    </div>
  );
}

/** Rename / recolor / delete a select option. */
export function OptionMenu({
  anchor,
  option,
  onClose,
  onChange,
  onDelete,
  status,
}: {
  anchor: HTMLElement;
  option: SelectOption;
  onClose: () => void;
  onChange: (o: SelectOption) => void;
  onDelete: () => void;
  /** A status option: also choose its group. */
  status?: boolean;
}) {
  const [name, setName] = useState(option.name);
  const nameRef = useRef(name);
  nameRef.current = name;
  const close = () => {
    const n = nameRef.current.trim();
    if (n && n !== option.name) onChange({ ...option, name: n });
    onClose();
  };
  return (
    <Popover anchor={anchor} onClose={close} placement="right-start" width={220}>
      <div className="lit-db-menu-input">
        <input
          className="lit-input"
          autoFocus
          dir="auto"
          value={name}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && close()}
        />
      </div>
      <MenuItem icon={<I.Trash />} label="Delete" onClick={onDelete} />
      {status && (
        <>
          <MenuDivider />
          <div className="lit-menu-label-row">Group</div>
          {STATUS_GROUPS.map((g) => (
            <MenuItem
              key={g.id}
              label={g.name}
              hint={statusGroupOf(option) === g.id ? <DI.Check size={14} /> : undefined}
              onClick={() => onChange({ ...option, name: nameRef.current.trim() || option.name, group: g.id })}
            />
          ))}
        </>
      )}
      <MenuDivider />
      <div className="lit-menu-label-row">Colors</div>
      {COLORS.map((c) => (
        <MenuItem
          key={c}
          icon={<span className={`lit-db-swatch lit-c-${c}`} />}
          label={COLOR_LABEL[c]}
          hint={option.color === c ? <DI.Check size={14} /> : undefined}
          onClick={() => onChange({ ...option, name: nameRef.current.trim() || option.name, color: c as SelectColor })}
        />
      ))}
    </Popover>
  );
}

// ---- date

type DateVal = DateWithReminder | null | undefined;

function timeOf(s: string) {
  return s.includes("T") ? s.slice(11, 16) : "";
}
function withTimeOf(day: string, time: string) {
  return time ? `${day}T${time}` : day;
}
function parseTyped(text: string): string | null {
  const t = text.trim();
  if (!t) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(t)) return t;
  // Needs a month name or a d/m-style pair; a lone number is not a date.
  if (!/[a-z]/i.test(t) && !/\d+\s*[/.-]\s*\d+/.test(t)) return null;
  const d = new Date(t);
  if (isNaN(d.getTime())) return null;
  // "Dec 20" parses with a made-up year: use this year.
  if (!/\d{4}/.test(t)) d.setFullYear(calendarDay().getFullYear());
  return toISODate(d);
}

/** Date picker: typed date, month grid, end date and time toggles. */
export function DatePicker({
  value,
  onChange,
  onDone,
  typed,
  repeats = false,
  row,
}: {
  value: DateVal;
  onChange: (v: PropValue) => void;
  onDone?: () => void;
  /** Text typed on a selected cell: starts the date field with it. */
  typed?: string;
  /** The Due date of a task database: it can repeat (the Repeat row). */
  repeats?: boolean;
  /** The row the date belongs to: a task's reminder goes to its assignees (the line under Repeat). */
  row?: Page;
}) {
  const start = value?.start ?? "";
  const end = value?.end ?? "";
  const [hasEnd, setHasEnd] = useState(!!end);
  const [withTime, setWithTime] = useState(!!timeOf(start));
  const [picking, setPicking] = useState<"start" | "end">("start");
  const [month, setMonth] = useState(() => {
    const d = start ? parseDate(start.slice(0, 10)) : calendarDay();
    return new Date(d.getFullYear(), d.getMonth(), 1);
  });
  const today = toISODate(calendarDay());
  const startDay = start.slice(0, 10);
  const endDay = end.slice(0, 10);
  const meId = useMe().data?.user?.id;
  const reminder = fitReminder(value?.reminder, withTime);

  /**
   * Writes the value. The reminder goes along (fitted to whether the new value has a time),
   * with the zone and owner it was set with: someone else moving the date keeps it theirs.
   * `rem` sets the reminder instead ("" removes it).
   * A repeat rule goes along too, following a new date ("Every week on Wednesday" becomes Friday
   * when the date moves to a Friday); `rep` sets it instead (null removes it).
   */
  const emit = (st: string, en: string, he = hasEnd, rem?: Reminder, rep?: Repeat | null) => {
    if (!st) return onChange(null);
    if (he && en && en < st) [st, en] = [en, st];
    const next: DateWithReminder = he && en ? { start: st, end: en } : { start: st };
    const rule = rep === null ? undefined : rep !== undefined ? cleanRepeat(rep) : followRepeat(value?.repeat, value?.start || st, st);
    if (rule) next.repeat = rule;
    const r = fitReminder(rem ?? value?.reminder, st.includes("T"));
    if (r) {
      const kept = !!value?.reminder && !!value.tz;
      next.reminder = r;
      next.tz = kept && value?.tz ? value.tz : deviceZone(calendarZone());
      const by = kept ? value?.by || meId : meId;
      if (by) next.by = by;
    }
    onChange(next);
  };
  const pickDay = (day: string) => {
    if (hasEnd && picking === "end" && startDay) {
      emit(start, withTimeOf(day, timeOf(end) || timeOf(start)));
      setPicking("start");
    } else {
      emit(withTimeOf(day, timeOf(start) || (withTime ? "09:00" : "")), hasEnd ? end || day : "");
      if (hasEnd) setPicking("end");
    }
  };

  const { weekdays, days } = useMonthGrid(month);

  return (
    <div className="lit-db-date">
      <div className="lit-db-date-inputs">
        <DateField
          value={start}
          active={hasEnd && picking === "start"}
          onFocus={() => setPicking("start")}
          withTime={withTime}
          // Phones: the keyboard would cover the month grid.
          autoFocus={!isPhone() || !!typed}
          typed={typed}
          onCommit={(s) => {
            if (s === null) return emit("", "");
            emit(withTimeOf(s, timeOf(start) || (withTime ? "09:00" : "")), end);
            setMonth(new Date(parseDate(s).getFullYear(), parseDate(s).getMonth(), 1));
          }}
          onTime={(t) => startDay && emit(withTimeOf(startDay, t), end)}
          onEnter={onDone}
        />
        {hasEnd && (
          <DateField
            value={end}
            active={picking === "end"}
            onFocus={() => setPicking("end")}
            withTime={withTime}
            onCommit={(s) => s && emit(start, withTimeOf(s, timeOf(end)))}
            onTime={(t) => endDay && emit(start, withTimeOf(endDay, t))}
            onEnter={onDone}
          />
        )}
      </div>
      <div className="lit-db-cal-pick">
        <div className="lit-db-cal-pick-head">
          <span className="lit-db-cal-pick-month">{month.toLocaleDateString("en-US", { month: "short", year: "numeric" })}</span>
          <button
            className="lit-db-cal-pick-today"
            onClick={() => {
              const n = calendarDay();
              setMonth(new Date(n.getFullYear(), n.getMonth(), 1));
              pickDay(today);
            }}
          >
            Today
          </button>
          <button className="lit-db-mini-btn" title="Previous month" onClick={() => setMonth(new Date(month.getFullYear(), month.getMonth() - 1, 1))}>
            <DI.ChevronLeft size={16} />
          </button>
          <button className="lit-db-mini-btn" title="Next month" onClick={() => setMonth(new Date(month.getFullYear(), month.getMonth() + 1, 1))}>
            <DI.ChevronRight size={16} />
          </button>
        </div>
        <div className="lit-db-cal-pick-grid">
          {weekdays.map((w) => (
            <span key={w} className="lit-db-cal-pick-wd">
              {w}
            </span>
          ))}
          {days.map((d) => {
            const k = toISODate(d);
            const inRange = hasEnd && startDay && endDay && k > startDay && k < endDay;
            const chosen = k === startDay || (hasEnd && k === endDay);
            return (
              <button
                key={k}
                data-day={k}
                className={`lit-db-cal-pick-day ${d.getMonth() !== month.getMonth() ? "lit-outside" : ""} ${k === today ? "lit-today" : ""} ${
                  chosen ? "lit-chosen" : ""
                } ${inRange ? "lit-in-range" : ""}`}
                onClick={() => pickDay(k)}
              >
                {d.getDate()}
              </button>
            );
          })}
        </div>
      </div>
      <MenuDivider />
      <label className="lit-db-toggle-row">
        <span>End date</span>
        <Switch
          on={hasEnd}
          onChange={(on) => {
            setHasEnd(on);
            setPicking(on ? "end" : "start");
            if (start) emit(start, on ? end || start : "", on);
          }}
        />
      </label>
      <label className="lit-db-toggle-row">
        <span>Include time</span>
        <Switch
          on={withTime}
          onChange={(on) => {
            setWithTime(on);
            const conv = (s: string) => (!s ? "" : on ? (s.includes("T") ? s : `${s}T09:00`) : s.slice(0, 10));
            if (start) emit(conv(start), conv(end));
          }}
        />
      </label>
      {start && (
        <label className="lit-db-toggle-row lit-db-remind-row">
          <span>Remind</span>
          <Dropdown<Reminder>
            value={reminder}
            options={reminderOptions(withTime).map((o) => ({ value: o.id, label: o.label }))}
            onChange={(r) => emit(start, end, hasEnd, r)}
            label="Remind"
            className="lit-db-remind"
            width={240}
          />
        </label>
      )}
      {repeats && start && (
        <label className="lit-db-toggle-row lit-db-remind-row">
          <span>Repeat</span>
          <RepeatMenu date={startDay} value={cleanRepeat(value?.repeat)} onChange={(r) => emit(start, end, hasEnd, undefined, r ?? null)} />
        </label>
      )}
      {repeats && start && (
        // What a repeat makes: always under the Repeat row, whatever it is set to.
        <div className="lit-db-repeat-how">When it’s done, the next one is a copy of this task as it is then, with checklists unticked.</div>
      )}
      {start && reminder && (
        <RemindsWho reminder={reminder} hasTime={withTime} by={value?.by} row={repeats ? row : undefined} repeating={repeats && !!cleanRepeat(value?.repeat)} />
      )}
      <MenuDivider />
      <MenuItem label="Clear" onClick={() => onChange(null)} />
    </div>
  );
}

/**
 * Who a reminder goes to, by name, and when: "Reminds Dana and Sam 1 day before, each time."
 * A task's (the Due of a task database, `row` given) goes to its assignees, else to whoever set it.
 */
function RemindsWho({ reminder, hasTime, by, row, repeating }: { reminder: Reminder; hasTime: boolean; by?: string; row?: Page; repeating: boolean }) {
  const ctx = useContext(TaskDueContext);
  const users = useUsers();
  const meId = useMe().data?.user?.id;
  const assigned = row && ctx ? row.props?.[ctx.assignee] : undefined;
  const assignees = Array.isArray(assigned) ? assigned.filter((x): x is string => typeof x === "string") : [];
  const ids = assignees.length ? [...new Set(assignees)] : [by ?? meId ?? ""];
  const names = ids
    .map((id) => (id === meId ? "you" : users.find((u) => u.id === id)?.name || "someone"))
    .sort((a, b) => (a === "you" ? -1 : b === "you" ? 1 : 0));
  const who = names.length <= 3 ? names.join(", ").replace(/, ([^,]*)$/, " and $1") : `${names.slice(0, 2).join(", ")} and ${names.length - 2} others`;
  const when = reminder === "0" ? (hasTime ? "at the time" : "on the day") : reminderLabel(reminder, hasTime).replace(/ \(.*\)$/, "");
  return <div className="lit-db-remind-who">{`Reminds ${who} ${when}${repeating ? ", each time" : ""}.`}</div>;
}

// ---- repeat (the Due date of a task database)

/** The Repeat row's button and menu: Never, choices written from the date, and Custom…. */
function RepeatMenu({ date, value, onChange }: { date: string; value: Repeat | undefined; onChange: (r: Repeat | undefined) => void }) {
  const [menu, setMenu] = useState<HTMLElement | null>(null);
  const [custom, setCustom] = useState<HTMLElement | null>(null);
  const current = presetOf(value, date);
  const pick = (r: Repeat | undefined) => {
    setMenu(null);
    onChange(r);
  };
  return (
    <>
      <button
        type="button"
        className={`lit-dd lit-dd-plain lit-db-remind ${menu || custom ? "lit-open" : ""}`}
        aria-label="Repeat"
        title={value ? repeatLabel(value, date) : undefined}
        aria-haspopup="menu"
        onClick={(e) => {
          // Beside the picker (anchored to the whole row), like a submenu.
          const row = e.currentTarget.closest<HTMLElement>(".lit-db-remind-row") ?? e.currentTarget;
          setCustom(null);
          setMenu(menu ? null : row);
        }}
      >
        <span className="lit-dd-value">{value ? repeatLabel(value, date) : "Never"}</span>
        <I.ChevronDown size={12} />
      </button>
      {menu && (
        <Popover focusMenu toggleOnAnchorClick anchor={menu} placement="right-start" onClose={() => setMenu(null)} width={260} className="lit-dd-menu">
          <MenuItem label="Never" hint={current === "never" ? <DI.Check size={14} /> : undefined} onClick={() => pick(undefined)} />
          {repeatPresets(date).map((p) => (
            <MenuItem key={p.id} label={p.label} hint={current === p.id ? <DI.Check size={14} /> : undefined} onClick={() => pick(p.repeat)} />
          ))}
          <MenuDivider />
          <MenuItem
            label="Custom…"
            hint={value && !current ? <DI.Check size={14} /> : undefined}
            onClick={() => {
              setCustom(menu);
              setMenu(null);
            }}
          />
        </Popover>
      )}
      {custom && <CustomRepeat anchor={custom} date={date} value={value} onChange={onChange} onClose={() => setCustom(null)} />}
    </>
  );
}

const DAY_LETTERS = ["S", "M", "T", "W", "T", "F", "S"];
const UNITS: RepeatUnit[] = ["day", "week", "month", "year"];

const dayOfISO = (s: string) => new Date(`${s}T00:00:00Z`);
/** The same day a month later (the last day of a shorter month). */
function monthAfter(date: string) {
  const d = dayOfISO(date);
  const y = d.getUTCFullYear() + (d.getUTCMonth() === 11 ? 1 : 0);
  const m = (d.getUTCMonth() + 1) % 12;
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return toISODate(new Date(y, m, Math.min(d.getUTCDate(), last)));
}

/** Every N units, the days or the monthly choice, when it ends, and "Count from when it's done". Saves as you change it. */
function CustomRepeat({
  anchor,
  date,
  value,
  onChange,
  onClose,
}: {
  anchor: HTMLElement;
  date: string;
  value: Repeat | undefined;
  onChange: (r: Repeat | undefined) => void;
  onClose: () => void;
}) {
  const d = dayOfISO(date);
  const wd = d.getUTCDay();
  // Until something is changed, the panel shows a weekly rule on the date's day (and saves nothing).
  const rule: Repeat = value ?? { every: 1, unit: "week", days: [wd] };
  // The latest rule sent: a second change can come before the picker re-renders with the first.
  const latest = useRef(rule);
  useEffect(() => {
    latest.current = rule;
  }, [value]); // eslint-disable-line react-hooks/exhaustive-deps
  const put = (fn: (r: Repeat) => Repeat) => {
    const next = cleanRepeat(fn({ ...latest.current }));
    if (!next) return;
    latest.current = next;
    onChange(next);
  };
  const [every, setEvery] = useState(String(rule.every));
  useEffect(() => setEvery(String(rule.every)), [rule.every]);
  const [times, setTimes] = useState(String(rule.left ?? 5));
  useEffect(() => {
    if (rule.left) setTimes(String(rule.left));
  }, [rule.left]);
  const monday = useMondayStart();
  const order = monday ? [1, 2, 3, 4, 5, 6, 0] : [0, 1, 2, 3, 4, 5, 6];
  const days = rule.days?.length ? rule.days : [wd];
  const nth = nthOf(date);
  const nthText = `${nth === -1 ? "last" : ["first", "second", "third", "fourth"][nth - 1]} ${WEEKDAY_NAMES[wd]}`;
  const ends: "never" | "on" | "after" = rule.until ? "on" : rule.left ? "after" : "never";
  const plural = rule.every !== 1;

  const setUnit = (unit: RepeatUnit) =>
    put((r) => {
      const base: Repeat = { every: r.every, unit, until: r.until, left: r.left, fromDone: r.fromDone };
      if (unit === "week") base.days = [wd];
      if (unit === "month" || unit === "year") base.monthDay = d.getUTCDate();
      return base;
    });

  return (
    <Popover anchor={anchor} toggleOnAnchorClick placement="right-start" onClose={onClose} width={300} className="lit-db-repeat-panel">
      <div className="lit-menu-label-row">Custom repeat</div>
      <div className="lit-db-repeat-line">
        <span>Every</span>
        <input
          className="lit-input lit-db-repeat-num"
          type="number"
          min={1}
          max={MAX_EVERY}
          aria-label="Every"
          value={every}
          onChange={(e) => {
            setEvery(e.target.value);
            const n = parseInt(e.target.value, 10);
            if (n >= 1) put((r) => ({ ...r, every: Math.min(MAX_EVERY, n) }));
          }}
          onBlur={() => setEvery(String(latest.current.every))}
        />
        <Dropdown<RepeatUnit>
          variant="box"
          label="Unit"
          value={rule.unit}
          options={UNITS.map((u) => ({ value: u, label: plural ? `${u}s` : u }))}
          onChange={setUnit}
          width={120}
        />
      </div>
      {rule.unit === "week" && !rule.fromDone && (
        <div className="lit-db-repeat-days" role="group" aria-label="Days of the week">
          {order.map((i) => {
            const on = days.includes(i);
            return (
              <button
                key={i}
                type="button"
                className={`lit-db-repeat-day ${on ? "lit-on" : ""}`}
                aria-pressed={on}
                aria-label={WEEKDAY_NAMES[i]}
                title={WEEKDAY_NAMES[i]}
                onClick={() =>
                  put((r) => {
                    const cur = r.days?.length ? r.days : [wd];
                    const next = cur.includes(i) ? cur.filter((x) => x !== i) : [...cur, i];
                    // At least one day stays picked.
                    return next.length ? { ...r, days: next } : r;
                  })
                }
              >
                {DAY_LETTERS[i]}
              </button>
            );
          })}
        </div>
      )}
      {rule.unit === "month" && !rule.fromDone && (
        <div className="lit-db-repeat-line">
          <Dropdown<"day" | "nth">
            variant="box"
            label="On"
            className="lit-db-repeat-grow"
            value={rule.nth ? "nth" : "day"}
            options={[
              { value: "day", label: `On the ${ordinal(d.getUTCDate())}` },
              { value: "nth", label: `On the ${nthText}` },
            ]}
            onChange={(v) =>
              put((r) => {
                const { nth: _n, monthDay: _m, ...rest } = r;
                return v === "nth" ? { ...rest, nth } : { ...rest, monthDay: d.getUTCDate() };
              })
            }
            width={220}
          />
        </div>
      )}
      <div className="lit-db-repeat-line">
        <span>Ends</span>
        <Dropdown<"never" | "on" | "after">
          variant="box"
          label="Ends"
          value={ends}
          options={[
            { value: "never", label: "Never" },
            { value: "on", label: "On a date" },
            { value: "after", label: "After" },
          ]}
          onChange={(v) =>
            put((r) => {
              const { until: _u, left: _l, ...rest } = r;
              if (v === "on") return { ...rest, until: monthAfter(date) };
              if (v === "after") return { ...rest, left: Math.max(1, parseInt(times, 10) || 5) };
              return rest;
            })
          }
          width={140}
        />
        {ends === "on" && (
          <input
            className="lit-input lit-db-repeat-date"
            type="date"
            aria-label="Ends on"
            min={date}
            value={rule.until ?? ""}
            onChange={(e) => e.target.value && put((r) => ({ ...r, until: e.target.value }))}
          />
        )}
        {ends === "after" && (
          <>
            <input
              className="lit-input lit-db-repeat-num"
              type="number"
              min={1}
              max={MAX_TIMES}
              aria-label="Times"
              value={times}
              onChange={(e) => {
                setTimes(e.target.value);
                const n = parseInt(e.target.value, 10);
                if (n >= 1) put((r) => ({ ...r, left: Math.min(MAX_TIMES, n) }));
              }}
              onBlur={() => setTimes(String(latest.current.left ?? 1))}
            />
            <span>{rule.left === 1 ? "time" : "times"}</span>
          </>
        )}
      </div>
      <MenuDivider />
      <label className="lit-db-repeat-check">
        <input type="checkbox" checked={!!rule.fromDone} onChange={(e) => put((r) => ({ ...r, fromDone: e.target.checked || undefined }))} />
        <span>
          Count from when it's done
          <small>For things like "water the plants 3 days after last time".</small>
        </span>
      </label>
    </Popover>
  );
}

function Switch({ on, onChange }: { on: boolean; onChange: (on: boolean) => void }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      className={`lit-db-switch ${on ? "lit-on" : ""}`}
      onClick={(e) => {
        e.preventDefault();
        onChange(!on);
      }}
    >
      <span />
    </button>
  );
}

/** Typed date ("December 14, 2026" or 2026-12-14) plus an optional time. */
function DateField({
  value,
  withTime,
  active,
  autoFocus,
  typed,
  onFocus,
  onCommit,
  onTime,
  onEnter,
}: {
  value: string;
  withTime: boolean;
  active?: boolean;
  autoFocus?: boolean;
  typed?: string;
  onFocus?: () => void;
  onCommit: (isoDay: string | null) => void;
  onTime: (t: string) => void;
  onEnter?: () => void;
}) {
  const shown = value ? formatDate(value.slice(0, 10)) : "";
  const [text, setText] = useState(typed ?? shown);
  const focused = useRef(false);
  const prevShown = useRef(shown);
  useEffect(() => {
    if (prevShown.current === shown) return;
    prevShown.current = shown;
    if (!focused.current) setText(shown);
  }, [shown]);
  const commit = () => {
    if (text.trim() === shown) return;
    const iso = parseTyped(text);
    if (iso || !text.trim()) onCommit(iso);
    else setText(shown);
  };
  return (
    <div className={`lit-db-datefield ${active ? "lit-active" : ""}`}>
      <input
        className="lit-db-datefield-input"
        autoFocus={autoFocus}
        value={text}
        placeholder="Type a date..."
        onFocus={() => {
          focused.current = true;
          onFocus?.();
        }}
        onBlur={() => {
          focused.current = false;
          commit();
        }}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            commit();
            onEnter?.();
          }
        }}
      />
      {withTime && (
        <input
          className="lit-db-datefield-time"
          type="time"
          value={timeOf(value) || ""}
          disabled={!value}
          onChange={(e) => e.target.value && onTime(e.target.value)}
        />
      )}
    </div>
  );
}

// ---- person

export function PersonPicker({ limitOne, value, onChange, initialQuery }: { limitOne?: boolean; value: string[]; onChange: (v: PropValue) => void; initialQuery?: string }) {
  const users = useUsers();
  const [q, setQ] = useState(initialQuery ?? "");
  const matches = users.filter((u) => u.name.toLowerCase().includes(q.trim().toLowerCase()) || u.email.toLowerCase().includes(q.trim().toLowerCase()));
  const keys = usePickerKeys(matches.length);
  const toggle = (id: string) => onChange(value.includes(id) ? value.filter((x) => x !== id) : limitOne ? [id] : [...value, id]);
  return (
    <div className="lit-db-picker">
      <PickerHead
        chips={value.length ? value.map((id) => <PersonChip key={id} user={users.find((u) => u.id === id)} onRemove={() => toggle(id)} />) : null}
        query={q}
        setQuery={(text) => {
          setQ(text);
          keys.reset();
        }}
        placeholder="Search for a person..."
        onKeyDown={(e) => keys.navigate(e, (i) => toggle(matches[i].id))}
      />
      <div className="lit-db-picklabel">{limitOne ? "Select one person" : "Select as many as you like"}</div>
      <div className="lit-db-picklist" ref={keys.list}>
        {matches.map((u, i) => (
          <div key={u.id} {...keys.item(i)} onClick={() => toggle(u.id)}>
            <span className="lit-db-pickrow-main">
              <PersonChip user={u} />
            </span>
            {value.includes(u.id) && <DI.Check size={14} className="lit-db-pickcheck" />}
          </div>
        ))}
        {!matches.length && <div className="lit-db-pickempty">No people found</div>}
      </div>
    </div>
  );
}

// ---- relation

export function RelationPicker({
  dbId,
  prop,
  value,
  onChange,
  initialQuery,
}: {
  dbId: string;
  prop: PropertyDef;
  value: string[];
  onChange: (v: PropValue) => void;
  initialQuery?: string;
}) {
  const rows = useRelationRows(prop);
  const [q, setQ] = useState(initialQuery ?? "");
  const query = q.trim().toLowerCase();
  const linked = value.map((id) => ({ id, page: rows.find((r) => r.id === id) }));
  const others = useMemo(
    () => rows.filter((r) => !value.includes(r.id) && (r.title || "Untitled").toLowerCase().includes(query)).slice(0, 100),
    [rows, value, query],
  );
  const keys = usePickerKeys(others.length);
  if (!prop.relationDatabaseId) {
    return (
      <div className="lit-db-picker">
        <div className="lit-db-pickempty">Choose a related database for this property first.</div>
        <RelationTargetList currentDbId={dbId} onPick={(id) => updateProperty(dbId, prop.id, { relationDatabaseId: id })} />
      </div>
    );
  }
  const toggle = (id: string) => onChange(value.includes(id) ? value.filter((x) => x !== id) : prop.limitOne ? [id] : [...value, id]);
  return (
    <div className="lit-db-picker">
      <PickerHead
        chips={null}
        query={q}
        setQuery={(text) => {
          setQ(text);
          keys.reset();
        }}
        placeholder="Link or search a page..."
        onKeyDown={(e) => keys.navigate(e, (i) => toggle(others[i].id))}
      />
      {linked.length > 0 && (
        <>
          <div className="lit-db-picklabel">Linked pages</div>
          <div className="lit-db-picklist">
            {linked.map(({ id, page }) => (
              <div key={id} className="lit-db-pickrow" onClick={() => toggle(id)}>
                <span className="lit-db-pickrow-main">
                  <PageIcon icon={page?.icon} kind={page?.kind} size={14} />
                  <span dir="auto" className="lit-db-pickrow-title">{page ? page.title || "Untitled" : "Unavailable page"}</span>
                </span>
                {/* Phones: a tap on the cell's link edits the cell, so the page opens from here. */}
                {page && isPhone() && <OpenLinked id={id} />}
                <I.Close size={14} className="lit-db-pickcheck" />
              </div>
            ))}
          </div>
        </>
      )}
      <div className="lit-db-picklabel">{linked.length ? (prop.limitOne ? "Replace linked page" : "Link another page") : "Select a page"}</div>
      <div className="lit-db-picklist" ref={keys.list}>
        {others.map((r, i) => (
          <div key={r.id} {...keys.item(i)} onClick={() => toggle(r.id)}>
            <span className="lit-db-pickrow-main">
              <PageIcon icon={r.icon} size={14} />
              <span dir="auto" className="lit-db-pickrow-title">{r.title || "Untitled"}</span>
            </span>
            <I.Plus size={14} className="lit-db-pickcheck" />
          </div>
        ))}
        {!others.length && <div className="lit-db-pickempty">No pages found</div>}
      </div>
    </div>
  );
}

function OpenLinked({ id }: { id: string }) {
  const link = pageLink(id);
  return (
    <a
      className="lit-db-mini-btn lit-db-pick-open"
      href={link.href}
      title="Open page"
      aria-label="Open page"
      onClick={(e) => {
        e.stopPropagation();
        link.onClick(e);
      }}
    >
      <DI.Open size={14} />
    </a>
  );
}

/** List of databases in the workspace (from the sidebar tree) to use as a relation target. */
export function RelationTargetList({ currentDbId, onPick, selected }: { currentDbId: string; onPick: (id: string) => void; selected?: string }) {
  const dbs = useDatabaseList();
  return (
    <>
      {dbs.map((d) => (
        <MenuItem
          key={d.id}
          icon={<PageIcon icon={d.icon} kind="database" size={14} />}
          label={`${d.title || "Untitled"}${d.id === currentDbId ? " (this database)" : ""}`}
          hint={selected === d.id ? <DI.Check size={14} /> : undefined}
          onClick={() => onPick(d.id)}
        />
      ))}
      {!dbs.length && <div className="lit-db-pickempty">No databases</div>}
    </>
  );
}

export function useDatabaseList() {
  const { data } = useBootstrap();
  return (data?.tree ?? []).filter((n) => n.kind === "database" && !n.isTemplate);
}

/** Value placeholder used in property rows and cards. */
export function Empty({ label = "Empty" }: { label?: string }) {
  return <span className="lit-db-empty">{label}</span>;
}
