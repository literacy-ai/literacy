// View tabs, toolbar, filters/sorts, and the active view layout.
import { calendarZone } from "../../../../shared/calendar";
import { useMondayStart } from "../../lib/settings";
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import "./database.css";
import { MenuDivider, MenuItem, Popover } from "../../components/Popover";
import { I } from "../../components/Icons";
import { LoadingBody, LoadError, useLoadedData } from "../../components/LoadingBody";
import { useBootstrap, useUsers } from "../../lib/api";
import type { DatabaseSchema, DatabaseView as View, PropValue, ViewType } from "../../../../shared/types";
import { applyView, defaultsFromFilters, linkedPageKey, newId, uniqueName } from "./model";
import { TaskDueProvider } from "./cells";
import { createRow, linkedView, personalRules, setLocalViews, updateSchema, updateView, useDatabase, useLocalViews } from "./data";
import { addAdvancedRule, addFilter, ADVANCED, FilterBar, PropertyPicker, SortMenu } from "./ViewControls";
import { copyViewLink, deleteView } from "./viewOps";
const ViewSettings = lazy(() => import("./ViewSettings").then((m) => ({ default: m.ViewSettings })));
import { TemplatesMenu } from "./TemplatesMenu";
import { DI, VIEW_LABEL, VIEW_TYPES, ViewIcon } from "./icons";
import { useSubmenu } from "../../components/menuKeys";
import { useRowSelection } from "./rowSelection";
import { TableView } from "./TableView";
import { BoardView } from "./BoardView";
// Calendar, list and gallery load on demand (kept out of the main bundle), fetched when idle.
const loadList = () => import("./ListView");
const loadCalendar = () => import("./CalendarView");
const ListView = lazy(() => loadList().then((m) => ({ default: m.ListView })));
const GalleryView = lazy(() => loadList().then((m) => ({ default: m.GalleryView })));
const CalendarView = lazy(() => loadCalendar().then((m) => ({ default: m.CalendarView })));
let prefetched = false;
function prefetchViews() {
  if (prefetched) return;
  prefetched = true;
  const go = () => void Promise.all([loadList(), loadCalendar(), import("./ViewSettings")]).catch(() => (prefetched = false));
  if ("requestIdleCallback" in window) requestIdleCallback(go, { timeout: 2000 });
  else setTimeout(go, 500);
}
import { CardShortcuts, captureRowTabClick, menuPoint, type ViewProps } from "./common";
import { currentPageId, onNavigate, openPage } from "../../lib/router";
import { openPagePeek, openPeek, RowPeek, usePeekId, useShownPeek, useSidePeekOverride } from "./Peek";
import { atLeast, usePageAccess } from "../sharing/access";
import { pdfView } from "../pdf/snapshot";

type Embed = { hostId: string; blockId: string; viewId: string; editable: boolean };

/** The view in the address (?v=<view id>) while this database is the page open, else null. */
const viewInAddress = (dbId: string) => currentPageId(location.pathname) === dbId ? new URLSearchParams(location.search).get("v") : null;

function useActiveView(dbId: string, views: View[], scope: string, embed?: Embed, peek = false) {
  const key = `lit-db-view:${dbId}`;
  // A link to a view (?v=<view id>, from "Copy link" or "Copy link to view") opens that view.
  const [id, setId] = useState<string | null>(() => {
    if (embed) return embed.viewId ? scope + embed.viewId : null;
    // In the side peek the address belongs to the page behind it: start from the last view used.
    const fromLink = peek ? null : new URLSearchParams(location.search).get("v");
    if (fromLink) {
      localStorage.setItem(key, fromLink);
      return fromLink;
    }
    return localStorage.getItem(key);
  });
  const set = (v: string) => {
    setId(v);
    // A glance in the side peek does not change the view the database opens with.
    if (!embed && !peek) localStorage.setItem(key, v);
  };
  const view = views.find((v) => v.id === id) ?? views[0];
  // The open database's address names its view, so the address bar and "Copy link" open it.
  // Replaced, not pushed: switching views doesn't add Back steps.
  const shown = embed || peek ? undefined : view?.id;
  const write = (id: string) => {
    if (currentPageId(location.pathname) !== dbId || viewInAddress(dbId) === id) return;
    const sp = new URLSearchParams(location.search);
    sp.set("v", id);
    history.replaceState(history.state, "", `${location.pathname}?${sp}${location.hash}`);
  };
  useEffect(() => {
    if (shown) write(shown);
  }, [shown, dbId]);
  // A link to one of this database's views, followed while it's open, switches to that view.
  const latest = useRef({ shown, views });
  latest.current = { shown, views };
  useEffect(() => {
    if (embed || peek) return;
    return onNavigate(() => {
      const { shown, views } = latest.current;
      const linked = viewInAddress(dbId);
      if (linked && linked !== shown && views.some((v) => v.id === linked)) {
        localStorage.setItem(key, linked);
        setId(linked);
      } else if (shown) write(shown);
    });
  }, [dbId, !!embed, peek]);
  return [view, set] as const;
}

/**
 * A database's views and rows. `embed`: a linked view inside another page. `peek`: the whole
 * database in the side peek, where its rows open in the same peek.
 */
export function DatabaseView({ pageId, schema: initialSchema, locked = false, embed, peek = false }: {
  pageId: string; schema: DatabaseSchema; locked?: boolean; embed?: Embed; peek?: boolean;
}) {
  useEffect(prefetchViews, []);
  const query = useDatabase(pageId, initialSchema);
  const data = useLoadedData(query, pageId);
  // Everyone can try filters, sorts and grouping. Only editors of an unlocked source can save them.
  const readOnly = !atLeast(usePageAccess(), "edit");
  // A database lock protects properties and views. Rows remain editable.
  // An embedded view can change its own rules, never the original view or properties.
  const fixed = readOnly || locked || !!embed;
  const canSave = !readOnly && !locked && (!embed || embed.editable);
  setLocalViews(pageId, readOnly || locked);
  const mine = useLocalViews(pageId);
  const saved = data?.schema ?? initialSchema;
  const linkedKey = useMemo(() => embed && linkedPageKey(embed.hostId) + "." + linkedPageKey(embed.blockId), [embed?.hostId, embed?.blockId]);
  const scope = embed ? `inline:${embed.hostId}:${linkedKey}:` : "";
  const schema = useMemo(() => {
    if (!mine && !scope) return saved;
    return { ...saved, views: saved.views.map(v => {
      const id = scope + v.id;
      return { ...linkedView(v, linkedKey), ...mine?.[id], id };
    }) };
  }, [saved, mine, scope, linkedKey]);
  const rows = data?.rows ?? [];
  const templates = data?.templates ?? [];
  const users = useUsers();
  const me = useBootstrap().data?.user?.id;
  const [view, setActive] = useActiveView(pageId, schema.views, scope, embed, peek);

  const [search, setSearch] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const [openFilter, setOpenFilter] = useState<number | null>(null);
  /** Which toolbar menu was open when a press on the Filter or Sort button began (the press closes it first). */
  const openAtPress = useRef<"filter" | "sort" | null>(null);
  const filterBtn = useRef<HTMLButtonElement>(null);
  const sortBtn = useRef<HTMLButtonElement>(null);
  const openNow = useRef<"filter" | "sort" | null>(null);
  useEffect(() => {
    // On window, so it runs before an open menu's own outside-press handler (on document) closes it.
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      openAtPress.current = filterBtn.current?.contains(t) || sortBtn.current?.contains(t) ? openNow.current : null;
    };
    window.addEventListener("mousedown", onDown, true);
    return () => window.removeEventListener("mousedown", onDown, true);
  }, []);
  const [sortChip, setSortChip] = useState<HTMLButtonElement | null>(null);
  // The filter and sort bar: open unless closed for this view, which is remembered on this
  // device (switching page tabs or reloading must not open it again).
  const barKey = view ? `lit-db-bar-closed:${pageId}:${view.id}` : "";
  const [closedBars, setClosedBars] = useState<Record<string, boolean>>({});
  const barOpen = !(closedBars[barKey] ?? (!!barKey && localStorage.getItem(barKey) === "1"));
  const setBarOpen = (next: boolean | ((open: boolean) => boolean)) => {
    if (!barKey) return;
    const open = typeof next === "function" ? next(barOpen) : next;
    if (open) localStorage.removeItem(barKey);
    else localStorage.setItem(barKey, "1");
    setClosedBars((c) => ({ ...c, [barKey]: !open }));
  };
  const [anchor, setAnchor] = useState<
    | { kind: "filter" | "sort" | "settings" | "new" | "allviews" | "addview"; el: HTMLElement }
    | { kind: "viewmenu"; el: HTMLElement | DOMRect; viewId: string }
    | null
  >(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const settingsRef = useRef<HTMLButtonElement>(null);
  const tabsRef = useRef<HTMLDivElement>(null);
  const [overflow, setOverflow] = useState(false);
  useEffect(() => {
    const tabs = tabsRef.current;
    if (!tabs) return;
    // Measure the available space without the overflow button, even when it is visible.
    const observer = new ResizeObserver(() => {
      const last = tabs.lastElementChild as HTMLElement | null;
      if (!last) return;
      const used = last.getBoundingClientRect().right - tabs.getBoundingClientRect().left + tabs.scrollLeft;
      setOverflow(used > tabs.parentElement!.clientWidth + 1);
    });
    observer.observe(tabs.parentElement!);
    for (const tab of tabs.children) observer.observe(tab);
    return () => observer.disconnect();
  }, [saved.views, fixed]);
  useEffect(() => {
    const tabs = tabsRef.current;
    const selected = tabs?.querySelector<HTMLElement>(".lit-active");
    if (!tabs || !selected) return;
    const bounds = tabs.getBoundingClientRect();
    const rect = selected.getBoundingClientRect();
    if (rect.left < bounds.left || rect.right > bounds.right) tabs.scrollLeft += rect.left - bounds.left;
  }, [view?.id, overflow]);
  /** A view tab being dragged: which one, and where it would drop. */
  const [tabDrag, setTabDrag] = useState<{ id: string; over: string | null; after: boolean } | null>(null);
  /** Set when a drag ends, so the click that follows it does not open the tab's menu. */
  const tabDragged = useRef(false);
  const rowPeekId = usePeekId();
  // In the side peek there is no row peek of its own (rows open in the same peek).
  const peekId = peek ? null : rowPeekId;
  const sidePeek = useSidePeekOverride();
  const [peekRow, peekClosing, center] = useShownPeek(peekId, !sidePeek && view?.openIn === "center");

  useEffect(() => {
    if (searchOpen) searchRef.current?.focus();
  }, [searchOpen]);

  const timezone = calendarZone();
  const monday = useMondayStart(view?.weekStartsMonday);
  const shown = useMemo(() => (view ? applyView(rows, schema, view, users, search, me, monday, timezone) : []), [rows, schema, view, users, search, me, monday, timezone]);
  useEffect(() => {
    if (!scope && !peek && view && data) return pdfView.mount(pageId, { schema, view, rows: shown });
  }, [pageId, data, schema, view, shown, scope, peek]);
  // In the side peek, keys act on its rows only while the focus is in them, as in a linked view.
  const selection = useRowSelection(pageId, view?.id, shown, !!embed || peek, !!peekRow);
  // A first sort added from the Sort menu shows in the bar, as a first filter does (onAddFilter).
  const sortCount = view?.sorts.length ?? 0;
  const sortsBefore = useRef({ view: view?.id, count: sortCount });
  useEffect(() => {
    const before = sortsBefore.current;
    if (before.view === view?.id && before.count === 0 && sortCount > 0) setBarOpen(true);
    sortsBefore.current = { view: view?.id, count: sortCount };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view?.id, sortCount]);
  if (!view) return null;

  const personal = mine?.[view.id];
  const hasFilters = view.filters.length > 0 || !!view.advanced;
  const hasRules = hasFilters || view.sorts.length > 0;
  /** A filter menu is open: the first filter's, or one chip's in the filter bar. */
  const filterOpen = anchor?.kind === "filter" || (hasRules && barOpen && openFilter !== null);
  openNow.current = anchor?.kind === "sort" ? "sort" : filterOpen ? "filter" : null;
  const defaults = defaultsFromFilters(schema, view, me);
  const onAddFilter = (propId: string) => {
    const p = schema.properties.find((x) => x.id === propId);
    if (!p) return;
    setBarOpen(true);
    setOpenFilter(addFilter(pageId, view, p));
  };
  const close = () => setAnchor(null);
  /**
   * The Filter and Sort buttons work alike. When the view has rules of that kind, the button shows
   * or hides the bar (hiding it also closes a rule's menu); the rules are edited from their chips.
   * Otherwise it opens the menu to add one, and a second click closes that menu.
   */
  const toolClick = (kind: "filter" | "sort", has: boolean, el: HTMLElement) => {
    // The press already closed a menu that was open: then this click must not reopen it.
    const wasOpen = openAtPress.current === kind || (kind === "sort" ? anchor?.kind === "sort" : filterOpen);
    openAtPress.current = null;
    if (has) {
      if (barOpen) {
        setAnchor(null);
        setOpenFilter(null);
      }
      setBarOpen(!barOpen);
    } else if (wasOpen) {
      setAnchor(null);
      setOpenFilter(null);
    } else setAnchor({ kind, el });
  };

  /** Open a page of this view where the view says: side peek (default), center peek or full page. */
  const openRow = (id: string) => (peek ? openPagePeek(id) : embed || view.openIn === "full" ? openPage(id) : openPeek(id));

  /** The view's default template, while it still exists. */
  const defaultTemplate = templates.some((t) => t.id === view.defaultTemplate) ? view.defaultTemplate : undefined;
  /** A new page: from a template, empty (null), or the view's default template (undefined). */
  const newPage = async (template?: string | null) => {
    close();
    const templateId = template === undefined ? defaultTemplate : (template ?? undefined);
    const r = await createRow(pageId, { props: defaults as Record<string, PropValue>, templateId });
    if (r) openRow(r.id);
  };

  const addView = (type: ViewType) => {
    const v: View = {
      id: newId(),
      name: uniqueName(VIEW_LABEL[type], schema.views.map((x) => x.name)),
      type,
      filters: [],
      sorts: [],
      hidden: [],
      widths: {},
      order: [],
    };
    updateSchema(pageId, (s) => ({ ...s, views: [...s.views, v] }));
    setActive(v.id);
    // A new view opens its settings.
    if (settingsRef.current) setAnchor({ kind: "settings", el: settingsRef.current });
    else close();
  };

  /** Edit view: the settings of that view, from the toolbar. */
  const editView = (id: string) => {
    setActive(id);
    if (settingsRef.current) setAnchor({ kind: "settings", el: settingsRef.current });
    else close();
  };

  /** Drag a tab sideways to reorder the views (pointer events, so it works the same in every browser). */
  const startTabDrag = (id: string) => (e: React.PointerEvent) => {
    if (fixed || e.button !== 0) return;
    const x0 = e.clientX;
    const y0 = e.clientY;
    let cur: { id: string; over: string | null; after: boolean } | null = null;
    const onMove = (ev: PointerEvent) => {
      if (!cur && Math.hypot(ev.clientX - x0, ev.clientY - y0) < 4) return;
      let over: string | null = null;
      let after = false;
      for (const t of tabsRef.current?.querySelectorAll<HTMLElement>("[data-view]") ?? []) {
        const b = t.getBoundingClientRect();
        if (ev.clientX >= b.left && ev.clientX < b.right) {
          over = t.dataset.view!;
          after = ev.clientX > b.left + b.width / 2;
        }
      }
      if (!cur || cur.over !== over || cur.after !== after) setTabDrag((cur = { id, over, after }));
    };
    const onUp = (event: PointerEvent) => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      if (!cur) return;
      setTabDrag(null);
      if (event.type === "pointercancel") return;
      tabDragged.current = true;
      setTimeout(() => (tabDragged.current = false), 0);
      const d = cur;
      if (!d.over || d.over === id) return;
      updateSchema(pageId, (s) => {
        const moving = s.views.find((v) => v.id === id);
        if (!moving) return s;
        const rest = s.views.filter((v) => v.id !== id);
        const at = rest.findIndex((v) => v.id === d.over);
        if (at < 0) return s;
        rest.splice(d.after ? at + 1 : at, 0, moving);
        return { ...s, views: rest };
      });
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  };

  const props: ViewProps = { selection, dbId: pageId, schema, view, rows: shown, newRowDefaults: defaults, newRowTemplate: defaultTemplate, onAddFilter, onOpen: openRow, readOnly, schemaLocked: fixed };
  const menuView = anchor?.kind === "viewmenu" ? saved.views.find((v) => v.id === anchor.viewId) : undefined;

  const viewContext = (e: React.MouseEvent, viewId: string) => {
    const el = !fixed && menuPoint(e);
    if (el) setAnchor({ kind: "viewmenu", el, viewId });
  };
  return (
    <TaskDueProvider schema={schema}>
    <div ref={selection.root} className="lit-db" onContextMenu={(e) => viewContext(e, view.id)}>
      <div className="lit-db-bar">
        <div className="lit-db-tab-strip">
          <div className="lit-db-tabs" ref={tabsRef}>
            {schema.views.map((v) => (
              <button
                key={v.id}
                data-view={v.id}
                aria-label={v.name}
                title={v.tabDisplay === "icon" ? v.name : undefined}
                className={`lit-db-tab ${v.id === view.id ? "lit-active" : ""} ${tabDrag?.id === v.id ? "lit-dragging" : ""} ${
                  tabDrag && tabDrag.over === v.id && tabDrag.id !== v.id ? (tabDrag.after ? "lit-drop-after" : "lit-drop-before") : ""
                }`}
                onPointerDown={startTabDrag(v.id)}
                onClick={(e) => {
                  if (tabDragged.current) return;
                  if (v.id !== view.id) setActive(v.id);
                  else if (!fixed) setAnchor({ kind: "viewmenu", el: e.currentTarget, viewId: v.id });
                }}
                onContextMenu={(e) => viewContext(e, v.id)}
              >
                {v.tabDisplay !== "text" && <ViewIcon type={v.type} size={16} />}
                {v.tabDisplay !== "icon" && <span dir="auto">{v.name}</span>}
              </button>
            ))}
            {!fixed && (
              <button className="lit-db-tab lit-db-tab-add" title="Add a view" onClick={(e) => setAnchor({ kind: "addview", el: e.currentTarget })}>
                <I.Plus size={16} />
              </button>
            )}
          </div>
          {overflow && (
            <button className="lit-db-tool lit-db-tool-icon" title="All views" onClick={e => setAnchor({ kind: "allviews", el: e.currentTarget })}>
              <I.ChevronDown size={16} />
            </button>
          )}
        </div>
        <div className="lit-db-tools">
          {/* Icon-only view controls. */}
          <button
            className={`lit-db-tool lit-db-tool-icon ${hasFilters ? "lit-on" : ""}`}
            ref={filterBtn}
            title="Filter"
            aria-label="Filter"
            aria-expanded={hasFilters ? barOpen : anchor?.kind === "filter"}
            onClick={(e) => toolClick("filter", hasFilters, e.currentTarget)}
          >
            <DI.Filter size={16} />
          </button>
          <button
            className={`lit-db-tool lit-db-tool-icon ${view.sorts.length ? "lit-on" : ""}`}
            ref={sortBtn}
            title="Sort"
            aria-label="Sort"
            aria-expanded={view.sorts.length ? barOpen : anchor?.kind === "sort"}
            onClick={(e) => toolClick("sort", view.sorts.length > 0, e.currentTarget)}
          >
            <DI.Sort size={16} />
          </button>
          <div className={`lit-db-search ${searchOpen || search ? "lit-open" : ""}`}>
            <button className="lit-db-tool lit-db-tool-icon" title="Search" aria-label="Search" onClick={() => setSearchOpen(true)}>
              <I.Search size={16} />
            </button>
            {(searchOpen || search) && (
              <input
                ref={searchRef}
                dir="auto"
                className="lit-db-search-input"
                placeholder="Type to search..."
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                onBlur={() => !search && setSearchOpen(false)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    setSearch("");
                    setSearchOpen(false);
                  }
                }}
              />
            )}
          </div>
          {canSave && (
            <button
              ref={settingsRef}
              className="lit-db-tool lit-db-tool-icon"
              title="View settings"
              aria-label="View settings"
              onClick={(e) => setAnchor({ kind: "settings", el: e.currentTarget })}
            >
              <I.Dots size={16} />
            </button>
          )}
          {!readOnly && (
            <>
              <div className="lit-db-new">
                <button className="lit-db-new-main" onClick={() => newPage()}>
                  New
                </button>
                {!embed && <button className="lit-db-new-arrow" onClick={(e) => setAnchor({ kind: "new", el: e.currentTarget })} title="Templates">
                  <I.ChevronDown size={14} />
                </button>}
              </div>
            </>
          )}
        </div>
      </div>

      {personal && (
        <div className="lit-db-filterbar lit-db-personal">
          <span>Filters, sorts and grouping only for you until reload</span>
          <button className="lit-db-tool" onClick={() => personalRules(pageId, view.id, "reset")}>Reset</button>
          {canSave && (
            <button className="lit-db-tool lit-on" onClick={() => personalRules(pageId, view.id, "publish")}
              title={embed ? "Saved with the source database. Anyone with database access can see these settings." : undefined}>
              {embed ? "Save for this linked view" : "Save for everyone"}
            </button>
          )}
        </div>
      )}
      {hasRules && barOpen && <FilterBar dbId={pageId} schema={schema} view={view} openFilter={openFilter} setOpenFilter={setOpenFilter}
        sortRef={setSortChip} sortOpen={anchor?.kind === "sort"} openSort={el => setAnchor({ kind: "sort", el })} />}

      <div tabIndex={-1} className={`lit-db-body lit-db-body-${view.type}`}
        onMouseDownCapture={captureRowTabClick} onClickCapture={captureRowTabClick} onAuxClickCapture={captureRowTabClick}>
        {data && view.type !== "table" && selection.rowSel.size > 0 && <CardShortcuts {...props} />}
        {/* Only a real response can show an empty view or a zero count. */}
        {!data && (query.error || query.isPaused) ? (
          <LoadError message="Couldn’t load rows." retry={() => void query.refetch()} />
        ) : !data ? (
          <LoadingBody kind="rows" />
        ) : view.type === "table" ? (
          <TableView {...props} />
        ) : view.type === "board" ? (
          <BoardView {...props} />
        ) : (
          <Suspense fallback={<LoadingBody kind="rows" />}>
            {view.type === "list" ? <ListView {...props} /> : view.type === "calendar" ? <CalendarView {...props} /> : <GalleryView {...props} />}
          </Suspense>
        )}
      </div>

      {!embed && peekRow && (
        <RowPeek
          key={pageId}
          dbId={pageId}
          rowId={peekRow}
          schema={schema}
          order={shown.map((r) => r.id)}
          dbLocked={locked}
          closing={peekClosing}
          center={center}
        />
      )}
      {anchor?.kind === "filter" && (
        <PropertyPicker
          schema={schema}
          view={view}
          anchor={anchor.el}
          onClose={close}
          onPick={(p) => {
            close();
            onAddFilter(p.id);
          }}
          footer={
            <>
              <MenuDivider />
              <MenuItem
                icon={<I.Plus />}
                label="Add advanced filter"
                onClick={() => {
                  close();
                  addAdvancedRule(pageId, schema, view);
                  setBarOpen(true);
                  setOpenFilter(ADVANCED);
                }}
              />
            </>
          }
        />
      )}
      {anchor?.kind === "sort" && (
        <SortMenu
          dbId={pageId}
          schema={schema}
          view={view}
          anchor={sortChip ?? anchor.el}
          returnFocusTo={anchor.el}
          onClose={close}
        />
      )}
      {canSave && anchor?.kind === "settings" && (
        <Suspense fallback={null}>
          <ViewSettings key={view.id} dbId={pageId} schema={schema} view={view} rows={shown} anchor={anchor.el} onClose={close} onAddFilter={onAddFilter}
            linked={linkedKey ? {
              useSource: view.linked?.[linkedKey] && !personal ? () => personalRules(pageId, view.id, "source") : undefined,
            } : undefined} />
        </Suspense>
      )}
      {anchor?.kind === "allviews" && (
        <Popover focusMenu anchor={anchor.el} onClose={close} width={240}>
          {schema.views.map(v => (
            <MenuItem key={v.id} label={v.name} icon={<ViewIcon type={v.type} />} active={v.id === view.id}
              onClick={() => { setActive(v.id); close(); }} />
          ))}
        </Popover>
      )}
      {anchor?.kind === "addview" && (
        <Popover focusMenu anchor={anchor.el} onClose={close} width={220}>
          <div className="lit-menu-label-row">Add a view</div>
          <ViewTypes onPick={addView} />
        </Popover>
      )}
      {anchor?.kind === "viewmenu" && menuView && (
        <ViewMenu
          key={menuView.id}
          dbId={pageId}
          schema={schema}
          view={menuView}
          anchor={anchor.el}
          onClose={close}
          onActivate={setActive}
          onEdit={() => editView(menuView.id)}
        />
      )}
      {anchor?.kind === "new" && (
        <TemplatesMenu
          dbId={pageId}
          schema={schema}
          view={view}
          templates={templates}
          anchor={anchor.el}
          onClose={close}
          onNew={(id) => newPage(id ?? null)}
        />
      )}
    </div>
    </TaskDueProvider>
  );
}

function ViewTypes({ onPick }: { onPick: (type: ViewType) => void }) {
  return VIEW_TYPES.map(type => (
    <MenuItem key={type} icon={<ViewIcon type={type} />} label={VIEW_LABEL[type]} onClick={() => onPick(type)} />
  ));
}

const TAB_DISPLAY = [
  { label: "Icon and text", value: undefined },
  { label: "Icon only", value: "icon" },
  { label: "Text only", value: "text" },
] as const;

function ViewMenu({
  dbId,
  schema,
  view,
  anchor,
  onClose,
  onActivate,
  onEdit,
}: {
  dbId: string;
  schema: DatabaseSchema;
  view: View;
  anchor: HTMLElement | DOMRect;
  onClose: () => void;
  onActivate: (id: string) => void;
  /** "Edit view": open this view's settings. */
  onEdit: () => void;
}) {
  const display = useSubmenu();
  const [name, setName] = useState(view.name);
  const nameRef = useRef(name);
  nameRef.current = name;
  const save = () => {
    const n = nameRef.current.trim();
    if (n && n !== view.name) updateView(dbId, view.id, { name: n });
  };
  const close = () => {
    save();
    onClose();
  };
  return (
    <Popover focusMenu anchor={anchor} onClose={close} width={240}>
      <div className="lit-db-menu-input lit-db-name-row">
        <span className="lit-db-name-icon">
          <ViewIcon type={view.type} />
        </span>
        <input dir="auto" className="lit-input" aria-label="Rename view" value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === "Enter" && close()} />
      </div>
      <button className={`lit-menu-item ${display.anchor ? "lit-active" : ""}`} {...display.trigger}>
        <span className="lit-menu-icon"><DI.Layout /></span>
        <span className="lit-menu-label">Display as</span>
        <span className="lit-menu-hint">{TAB_DISPLAY.find(o => o.value === view.tabDisplay)?.label} <I.Chevron size={10} /></span>
      </button>
      {display.anchor && (
        <Popover anchor={display.anchor} placement="right-start" onClose={display.close} width={200}>
          <div {...display.panel}>
            {TAB_DISPLAY.map(({ label, value }) => (
              <button key={label} className="lit-menu-item" aria-pressed={view.tabDisplay === value}
                onClick={() => {
                  if (value !== view.tabDisplay) updateView(dbId, view.id, { tabDisplay: value });
                  close();
                }}>
                <span className="lit-menu-label">{label}</span>
                {view.tabDisplay === value && <span className="lit-menu-hint"><DI.Check size={14} /></span>}
              </button>
            ))}
          </div>
        </Popover>
      )}
      <MenuItem
        icon={<I.Settings />}
        label="Edit view"
        onClick={() => {
          save();
          onEdit();
        }}
      />
      <MenuDivider />
      <MenuItem
        icon={<I.Link />}
        label="Copy link to view"
        onClick={() => {
          copyViewLink(dbId, view.id);
          close();
        }}
      />
      <MenuDivider />
      <MenuItem
        icon={<DI.Duplicate />}
        label="Duplicate view"
        onClick={() => {
          const copy: View = { ...structuredClone(view), id: newId(), name: uniqueName(view.name, schema.views.map((v) => v.name)) };
          delete copy.linked;
          updateSchema(dbId, (s) => {
            const i = s.views.findIndex((v) => v.id === view.id);
            const views = [...s.views];
            views.splice(i + 1, 0, copy);
            return { ...s, views };
          });
          onActivate(copy.id);
          onClose();
        }}
      />
      {schema.views.length > 1 && (
        <MenuItem
          icon={<I.Trash />}
          danger
          label="Delete view"
          onClick={() => {
            deleteView(dbId, view.id);
            onClose();
          }}
        />
      )}
    </Popover>
  );
}
