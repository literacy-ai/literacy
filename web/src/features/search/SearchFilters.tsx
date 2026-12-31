import { calendarDay, dayBoundary } from "../../../../shared/calendar";
import { Avatar as SharedAvatar } from "../../components/Avatar";
// The filter row of the Cmd+K dialog: Sort, Title only, Created by, In, Date.
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import type { SearchResult, TreeNode, User } from "../../../../shared/types";
import type { SearchFilters, SearchSort } from "../../../../shared/searchRank";
import { Popover } from "../../components/Popover";
import { I, PageIcon } from "../../components/Icons";
import { pageSubtext, pickedPage, usePagePicks } from "./pagePicker";

export type DatePreset = "today" | "7d" | "30d";
/** A preset, or a custom range of local days ("2026-12-01", either end may be empty). */
export type DateChoice = { preset: DatePreset } | { from: string; to: string };

/** What the person picked in the filter row. */
export type FilterState = {
  sort: SearchSort;
  titleOnly: boolean;
  createdBy: string[];
  in: string[];
  date: DateChoice | null;
};

export const NO_FILTERS: FilterState = { sort: "best", titleOnly: false, createdBy: [], in: [], date: null };

export const SORT_LABELS: Record<SearchSort, string> = {
  best: "Best Matches",
  edited_desc: "Last Edited: Newest First",
  edited_asc: "Last Edited: Oldest First",
  created_desc: "Created: Newest First",
  created_asc: "Created: Oldest First",
};
const SORTS = Object.keys(SORT_LABELS) as SearchSort[];

const DATE_LABELS: Record<DatePreset, string> = { today: "Today", "7d": "Last 7 days", "30d": "Last 30 days" };
const PRESETS = Object.keys(DATE_LABELS) as DatePreset[];

/** True when a filter narrows the results (a sort alone does not). */
export function isFiltering(f: FilterState): boolean {
  return f.titleOnly || f.createdBy.length > 0 || f.in.length > 0 || f.date !== null;
}

/** How many pills are set (the badge on the filter button). */
export function activeCount(f: FilterState): number {
  return (f.sort !== "best" ? 1 : 0) + (f.titleOnly ? 1 : 0) + (f.createdBy.length ? 1 : 0) + (f.in.length ? 1 : 0) + (f.date ? 1 : 0);
}

/** Local midnight at the start of a "YYYY-MM-DD" day, or undefined. */
function dayStart(day: string): number | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!m) return undefined;
  const t = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime();
  return Number.isFinite(t) ? t : undefined;
}

/** The time range of a date choice, in the viewer's calendar time zone. */
export function dateRange(c: DateChoice | null, now = Date.now()): { from?: number; to?: number } {
  if (!c) return {};
  if ("preset" in c) {
    const day = calendarDay(now);
    day.setDate(day.getDate() - (c.preset === "today" ? 0 : c.preset === "7d" ? 6 : 29));
    return { from: dayBoundary(day) };
  }
  const from = dayStart(c.from);
  const end = dayStart(c.to);
  const next = end === undefined ? undefined : new Date(end);
  if (next) next.setDate(next.getDate() + 1);
  return { from: from === undefined ? undefined : dayBoundary(new Date(from)), to: next && dayBoundary(next) };
}

/** The state as the server's filters. */
export function toSearchFilters(f: FilterState): SearchFilters {
  return {
    titleOnly: f.titleOnly || undefined,
    createdBy: f.createdBy.length ? f.createdBy : undefined,
    in: f.in.length ? f.in : undefined,
    ...dateRange(f.date),
    sort: f.sort === "best" ? undefined : f.sort,
  };
}

/** Query string for GET /api/search ("" when nothing is set). Stable for the same choices within a day. */
export function filterParams(f: FilterState): string {
  const s = toSearchFilters(f);
  const p = new URLSearchParams();
  if (s.titleOnly) p.set("titleOnly", "1");
  if (s.createdBy) p.set("createdBy", s.createdBy.join(","));
  if (s.in) p.set("in", s.in.join(","));
  if (s.from !== undefined) p.set("from", String(s.from));
  if (s.to !== undefined) p.set("to", String(s.to));
  if (s.sort) p.set("sort", s.sort);
  return p.toString();
}

const fmtDay = (day: string) => {
  const t = dayStart(day);
  return t === undefined ? "" : new Date(t).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
};

function dateLabel(c: DateChoice): string {
  if ("preset" in c) return DATE_LABELS[c.preset];
  const [a, b] = [fmtDay(c.from), fmtDay(c.to)];
  if (a && b) return a === b ? a : `${a} to ${b}`;
  return a ? `Since ${a}` : `Until ${b}`;
}

// ---- icons (search-only, so they live here)

const svg = {
  width: 14,
  height: 14,
  viewBox: "0 0 20 20",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.6,
  strokeLinecap: "round",
  strokeLinejoin: "round",
} as const;
export const FilterIcon = ({ size = 18 }: { size?: number }) => (
  <svg {...svg} width={size} height={size} aria-hidden>
    <path d="M3.5 6h13M6 10h8M8.5 14h3" />
  </svg>
);
const SortIcon = () => (
  <svg {...svg} aria-hidden>
    <path d="M6.5 4v12M6.5 4 3.75 6.75M6.5 4l2.75 2.75M13.5 16V4M13.5 16l-2.75-2.75M13.5 16l2.75-2.75" />
  </svg>
);
const PersonIcon = () => (
  <svg {...svg} aria-hidden>
    <circle cx="10" cy="7" r="3" />
    <path d="M4 16.5c.6-3 3-4.5 6-4.5s5.4 1.5 6 4.5" />
  </svg>
);
const CalendarIcon = () => (
  <svg {...svg} aria-hidden>
    <rect x="3.5" y="4.5" width="13" height="12" rx="1.5" />
    <path d="M3.5 8.5h13M7 3v3M13 3v3" />
  </svg>
);
const CheckIcon = () => (
  <svg {...svg} width={16} height={16} aria-hidden>
    <path d="m4.5 10.5 3.5 3.5 7.5-8" />
  </svg>
);

// ---- menus

/**
 * A filter's menu. Up and Down move between its rows (and its search box), Escape closes it
 * (Popover), and no key reaches the dialog behind it.
 */
function FilterMenu({
  anchor,
  onClose,
  label,
  width = 260,
  children,
}: {
  anchor: HTMLElement;
  onClose: () => void;
  label: string;
  width?: number;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    (el?.querySelector<HTMLElement>("input[type='text'], [aria-checked='true']") ?? el?.querySelector<HTMLElement>("button"))?.focus();
  }, []);
  const onKeyDown = (e: KeyboardEvent) => {
    // The dialog's own keys (arrows, Enter, Cmd+L) act on the results: not while a menu is open.
    e.stopPropagation();
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const stops = [...(ref.current?.querySelectorAll<HTMLElement>("input[type='text'], button") ?? [])];
    const at = stops.indexOf(document.activeElement as HTMLElement);
    if (!stops.length) return;
    e.preventDefault();
    stops[(at + (e.key === "ArrowDown" ? 1 : -1) + stops.length) % stops.length].focus();
  };
  return (
    <Popover anchor={anchor} onClose={onClose} width={width} className="lit-qs-menu">
      <div ref={ref} role="menu" aria-label={label} onKeyDown={onKeyDown}>
        {children}
      </div>
    </Popover>
  );
}

function Option({
  checked,
  onClick,
  icon,
  children,
  role = "menuitemcheckbox",
}: {
  checked: boolean;
  onClick: () => void;
  icon?: ReactNode;
  children: ReactNode;
  role?: "menuitemcheckbox" | "menuitemradio";
}) {
  return (
    <button className="lit-menu-item lit-qs-option" role={role} aria-checked={checked} onClick={onClick}>
      {icon && <span className="lit-menu-icon">{icon}</span>}
      <span className="lit-menu-label">{children}</span>
      {checked && (
        <span className="lit-qs-check">
          <CheckIcon />
        </span>
      )}
    </button>
  );
}

function MenuSearch({ value, onChange, placeholder, onEnter }: { value: string; onChange: (v: string) => void; placeholder: string; onEnter: () => void }) {
  return (
    <div className="lit-qs-menu-search">
      <input
        type="text"
        dir="auto"
        value={value}
        placeholder={placeholder}
        aria-label={placeholder}
        spellCheck={false}
        autoComplete="off"
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.nativeEvent.isComposing) {
            e.preventDefault();
            onEnter();
          }
        }}
      />
    </div>
  );
}

const Clear = ({ onClick }: { onClick: () => void }) => (
  <>
    <div className="lit-menu-divider" />
    <button className="lit-menu-item lit-qs-clear" role="menuitem" onClick={onClick}>
      Clear
    </button>
  </>
);

function Avatar({ user }: { user: User }) {
  return <SharedAvatar user={user} size={20} className="lit-qs-avatar" />;
}

const toggle = (list: string[], id: string) => (list.includes(id) ? list.filter((x) => x !== id) : [...list, id]);

function PeopleMenu({ users, me, picked, onChange }: { users: User[]; me: string | undefined; picked: string[]; onChange: (ids: string[]) => void }) {
  const [text, setText] = useState("");
  const shown = useMemo(() => {
    const t = text.trim().toLowerCase();
    // You first; then by name.
    const sorted = [...users].sort((a, b) => Number(b.id === me) - Number(a.id === me) || a.name.localeCompare(b.name));
    return t ? sorted.filter((u) => u.name.toLowerCase().includes(t) || u.email.toLowerCase().includes(t)) : sorted;
  }, [users, me, text]);
  return (
    <>
      <MenuSearch value={text} onChange={setText} placeholder="Search people…" onEnter={() => shown[0] && onChange(toggle(picked, shown[0].id))} />
      <div className="lit-qs-menu-list">
        {shown.map((u) => (
          <Option key={u.id} checked={picked.includes(u.id)} onClick={() => onChange(toggle(picked, u.id))} icon={<Avatar user={u} />}>
            {u.name}
            {u.id === me && <span className="lit-qs-you"> (You)</span>}
          </Option>
        ))}
        {!shown.length && <div className="lit-qs-menu-empty">No results</div>}
      </div>
      {picked.length > 0 && <Clear onClick={() => onChange([])} />}
    </>
  );
}

function PagesMenu({ tree, picked, onChange }: { tree: TreeNode[]; picked: string[]; onChange: (ids: string[]) => void }) {
  const [text, setText] = useState("");
  const { pages: found } = usePagePicks(text, { limit: 30 });
  const shown = useMemo(() => {
    if (text.trim()) return found;
    // Before typing: the picked pages, then the recently opened ones.
    const first = picked.map((id) => pickedPage(tree, id)).filter((p): p is SearchResult => !!p);
    return [...first, ...found.filter((p) => !picked.includes(p.id))].slice(0, 30);
  }, [tree, text, picked, found]);
  return (
    <>
      <MenuSearch value={text} onChange={setText} placeholder="Search pages…" onEnter={() => shown[0] && onChange(toggle(picked, shown[0].id))} />
      <div className="lit-qs-menu-list">
        {shown.map((p) => (
          <Option
            key={p.id}
            checked={picked.includes(p.id)}
            onClick={() => onChange(toggle(picked, p.id))}
            icon={<PageIcon icon={p.icon} kind={p.kind} size={16} />}
          >
            <bdi>{p.title || "Untitled"}</bdi>
            {pageSubtext(p) && <span className="lit-qs-option-path"> <bdi>{pageSubtext(p)}</bdi></span>}
          </Option>
        ))}
        {!shown.length && <div className="lit-qs-menu-empty">No results</div>}
      </div>
      {picked.length > 0 && <Clear onClick={() => onChange([])} />}
    </>
  );
}

function DateMenu({ value, onChange, onClose }: { value: DateChoice | null; onChange: (c: DateChoice | null) => void; onClose: () => void }) {
  const custom = value && !("preset" in value) ? value : { from: "", to: "" };
  const setCustom = (patch: Partial<{ from: string; to: string }>) => {
    const next = { ...custom, ...patch };
    onChange(next.from || next.to ? next : null);
  };
  return (
    <>
      {PRESETS.map((p) => (
        <Option
          key={p}
          role="menuitemradio"
          checked={!!value && "preset" in value && value.preset === p}
          onClick={() => {
            onChange({ preset: p });
            onClose();
          }}
        >
          {DATE_LABELS[p]}
        </Option>
      ))}
      <div className="lit-menu-divider" />
      <div className="lit-qs-range">
        <label>
          <span>From</span>
          <input type="date" aria-label="From date" value={custom.from} max={custom.to || undefined} onChange={(e) => setCustom({ from: e.target.value })} />
        </label>
        <label>
          <span>To</span>
          <input type="date" aria-label="To date" value={custom.to} min={custom.from || undefined} onChange={(e) => setCustom({ to: e.target.value })} />
        </label>
      </div>
      {value && (
        <Clear
          onClick={() => {
            onChange(null);
            onClose();
          }}
        />
      )}
    </>
  );
}

// ---- the row

type MenuName = "sort" | "people" | "pages" | "date";

function Pill({
  active,
  icon,
  children,
  menu,
  open,
  onClick,
  name,
}: {
  active: boolean;
  icon: ReactNode;
  children: ReactNode;
  menu?: boolean;
  open?: boolean;
  onClick: (e: React.MouseEvent<HTMLButtonElement>) => void;
  name: string;
}) {
  return (
    <button
      type="button"
      className={`lit-qs-pill ${active ? "lit-qs-pill-on" : ""} ${open ? "lit-qs-pill-open" : ""}`}
      data-filter={name}
      aria-haspopup={menu ? "menu" : undefined}
      aria-expanded={menu ? !!open : undefined}
      aria-pressed={menu ? undefined : active}
      // Like the results: a click must not take the caret out of the search box for good.
      onMouseDown={(e) => e.preventDefault()}
      onClick={onClick}
    >
      <span className="lit-qs-pill-icon">{icon}</span>
      <span className="lit-qs-pill-label">{children}</span>
      {menu && <I.ChevronDown size={12} className="lit-qs-pill-caret" />}
    </button>
  );
}

const names = (all: string[], max = 2) => (all.length <= max ? all.join(", ") : `${all.length}`);

export function FilterBar({
  value,
  onChange,
  users,
  me,
  tree,
  onDone,
}: {
  value: FilterState;
  onChange: (f: FilterState) => void;
  users: User[];
  me: string | undefined;
  tree: TreeNode[];
  /** A menu closed: the caret goes back to the search box. */
  onDone: () => void;
}) {
  const [menu, setMenu] = useState<{ name: MenuName; anchor: HTMLElement } | null>(null);
  // A click on the pill of the open menu first closes it (the popover sees the mousedown as an
  // outside click), then reaches the pill: that click must not open it again. So remember which
  // menu was open when the mouse went down (this listener runs before the popover's).
  const menuRef = useRef<MenuName | null>(null);
  menuRef.current = menu?.name ?? null;
  const openAtDown = useRef<MenuName | null>(null);
  useEffect(() => {
    const onDown = () => {
      openAtDown.current = menuRef.current;
    };
    document.addEventListener("mousedown", onDown, true);
    return () => document.removeEventListener("mousedown", onDown, true);
  }, []);
  const close = () => {
    setMenu(null);
    onDone();
  };
  const toggleMenu = (name: MenuName) => (e: React.MouseEvent<HTMLButtonElement>) => {
    const anchor = e.currentTarget;
    // e.detail is 0 for a keyboard "click" (Enter or Space on the pill): no mousedown came first.
    const wasOpen = e.detail > 0 && openAtDown.current === name;
    openAtDown.current = null;
    setMenu((m) => (m?.name === name || wasOpen ? null : { name, anchor }));
  };
  const set = (patch: Partial<FilterState>) => onChange({ ...value, ...patch });

  const people = value.createdBy.map((id) => users.find((u) => u.id === id)?.name ?? "Someone");
  const pages = value.in.map((id) => pickedPage(tree, id)?.title || "Untitled");
  const peopleLabel = people.length > 2 ? `${people.length} people` : names(people);
  const pagesLabel = pages.length > 2 ? `${pages.length} pages` : names(pages);

  return (
    <div className="lit-qs-filters" role="toolbar" aria-label="Search filters">
      <Pill name="sort" menu icon={<SortIcon />} active={value.sort !== "best"} open={menu?.name === "sort"} onClick={toggleMenu("sort")}>
        {value.sort === "best" ? "Sort" : SORT_LABELS[value.sort]}
      </Pill>
      <Pill name="titleOnly" icon={<span className="lit-qs-aa">Aa</span>} active={value.titleOnly} onClick={() => set({ titleOnly: !value.titleOnly })}>
        Title only
      </Pill>
      <Pill name="createdBy" menu icon={<PersonIcon />} active={people.length > 0} open={menu?.name === "people"} onClick={toggleMenu("people")}>
        {people.length ? `Created by: ${peopleLabel}` : "Created by"}
      </Pill>
      <Pill name="in" menu icon={<I.Page size={14} />} active={pages.length > 0} open={menu?.name === "pages"} onClick={toggleMenu("pages")}>
        {pages.length ? `In: ${pagesLabel}` : "In"}
      </Pill>
      <Pill name="date" menu icon={<CalendarIcon />} active={!!value.date} open={menu?.name === "date"} onClick={toggleMenu("date")}>
        {value.date ? `Date: ${dateLabel(value.date)}` : "Date"}
      </Pill>

      {menu?.name === "sort" && (
        <FilterMenu anchor={menu.anchor} onClose={close} label="Sort" width={250}>
          {SORTS.map((s) => (
            <Option
              key={s}
              role="menuitemradio"
              checked={value.sort === s}
              onClick={() => {
                set({ sort: s });
                close();
              }}
            >
              {SORT_LABELS[s]}
            </Option>
          ))}
        </FilterMenu>
      )}
      {menu?.name === "people" && (
        <FilterMenu anchor={menu.anchor} onClose={close} label="Created by">
          <PeopleMenu users={users} me={me} picked={value.createdBy} onChange={(createdBy) => set({ createdBy })} />
        </FilterMenu>
      )}
      {menu?.name === "pages" && (
        <FilterMenu anchor={menu.anchor} onClose={close} label="In" width={300}>
          <PagesMenu tree={tree} picked={value.in} onChange={(ids) => set({ in: ids })} />
        </FilterMenu>
      )}
      {menu?.name === "date" && (
        <FilterMenu anchor={menu.anchor} onClose={close} label="Date" width={240}>
          <DateMenu value={value.date} onChange={(date) => set({ date })} onClose={close} />
        </FilterMenu>
      )}
    </div>
  );
}
