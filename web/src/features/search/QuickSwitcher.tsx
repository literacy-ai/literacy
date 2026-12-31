// Cmd+K search dialog.
import { useEscapeToClose } from "../../lib/useEscapeToClose";
import { usePhone } from "../../lib/phone";
import { calendarDay } from "../../../../shared/calendar";
import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { useMediaQuery } from "@mantine/hooks";
import type { SearchResult } from "../../../../shared/types";
import { api, createPage, keys, queryClient, useBootstrap, useUsers } from "../../lib/api";
import { ContextMenu, useContextMenu } from "../../components/ContextMenu";
import { MenuItem } from "../../components/Popover";
import { copyPageLink, hintOf, NewTabIcon, PeekIcon } from "../../components/PageMenu";
import { FilterBar, FilterIcon, NO_FILTERS, SORT_LABELS, activeCount, filterParams, isFiltering, type FilterState } from "./SearchFilters";
import { prefetchPage } from "../../lib/prefetch";
import { localTitleMatches, mergeResults } from "./localSearch";
import { recentQuery } from "./pagePicker";
import { isDesktopWindow, openPageTab, useOpenTabs } from "../../lib/pageTabs";
import type { Command, CommandGroup } from "../../components/CommandPalette";
import { combinedResults, indexCommands, type Scope } from "./commandResults";
import { isComposing, matches, matchesShortcut, workspaceKeys } from "../../lib/shortcuts";
import { openPage } from "../../lib/router";
import { I, PageIcon } from "../../components/Icons";
import { timeAgo } from "../../components/PageView";
import { cyclePaletteFocus, PaletteFooter } from "./PaletteFooter";
import { PreviewText, highlightMatches } from "./PreviewText";
import "./search.css";

/**
 * Titles match on every keystroke from the sidebar tree (localSearch.ts). The server, which also
 * finds words in page bodies and database rows, is asked once typing pauses this long.
 */
const SERVER_DEBOUNCE_MS = 60;
const PREVIEW_DELAY_MS = 120;
const NONE: SearchResult[] = [];
const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);
const MOD = isMac ? "⌘" : "Ctrl";

/** Debounced value plus a way to skip the wait (Enter while results are still coming). */
function useDebounced<T>(value: T, ms: number): [T, () => void] {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return [v, () => setV(value)];
}

const TOKEN_RE = /[\p{L}\p{N}\p{M}]+/gu;
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function highlightPattern(query: string) {
  const tokens = query.match(TOKEN_RE);
  if (!tokens) return null;
  return new RegExp(`(${tokens.sort((a, b) => b.length - a.length).map(escapeRe).join("|")})`, "giu");
}

/** The server marks hits with <mark>…</mark>; everything else is plain text (React escapes it). */
function renderSnippet(snippet: string): ReactNode {
  const out: ReactNode[] = [];
  let inMark = false;
  snippet.split(/(<mark>|<\/mark>)/).forEach((part, i) => {
    if (part === "<mark>") inMark = true;
    else if (part === "</mark>") inMark = false;
    else if (part) out.push(inMark ? <mark key={i}>{part}</mark> : <Fragment key={i}>{part}</Fragment>);
  });
  return out;
}

/** `filters`: the filter query string ("" when none is set). */
const searchKey = (q: string, filters = "") => ["search", "q", q, filters] as const;

type Recent = SearchResult & { visitedAt?: number };

/** Group recently opened pages by the date of the last visit. */
function recentGroup(at: number, now: number): string {
  const days = Math.round((calendarDay(now).getTime() - calendarDay(at).getTime()) / 86400000);
  if (days <= 0) return "Today";
  if (days === 1) return "Yesterday";
  if (days <= 7) return "Past week";
  if (days <= 30) return "Past 30 days";
  return "Older";
}

/** A page's address: results are real links, so Cmd+click, middle click and "Copy link" work on them. */
const hrefOf = (id: string) => `/p/${id}`;

/**
 * Refresh the recent list in the background, so the dialog opens with it already in place and in
 * order (no empty dialog that grows, no list that reshuffles under the cursor). The sidebar keeps
 * it current on every navigation (POST /api/recent answers with it).
 */
export function prefetchRecent() {
  void queryClient.prefetchQuery({ ...recentQuery, staleTime: 0 });
}

type Destination = "current" | "new" | "peek";

function SearchPreview({ item, workspace, pattern }: { item: SearchResult; workspace: string; pattern: RegExp | null }) {
  // Keyed by the selection so fast arrow keys don't fetch intermediate results
  // and a late response can never render under another title.
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setReady(true), PREVIEW_DELAY_MS);
    return () => clearTimeout(timer);
  }, []);
  const { data, isError } = useQuery({
    queryKey: ["search", "preview", workspace, item.id],
    queryFn: ({ signal }) => api<{ text?: string; rows?: string[] }>(`search/preview/${item.id}`, { signal, workspace }),
    enabled: ready, retry: false, gcTime: 0,
  });
  return (
    <aside className="lit-search-preview" aria-label="Page preview">
      {isError ? <span>Preview unavailable</span> : <>
        {item.path && <div className="lit-search-breadcrumb" dir="auto">{item.path}</div>}
        <h3 dir="auto"><PageIcon icon={item.icon} kind={item.kind} size={22} /> {item.title || "Untitled"}</h3>
        {data?.rows ? data.rows.map((title, i) =>
          <div className="lit-search-row" key={i} dir="auto">{title || "Untitled"}</div>
        ) : data?.text ? <PreviewText id={item.id} text={data.text} pattern={pattern} /> :
          item.snippet ? <p dir="auto">{renderSnippet(item.snippet)}</p> : null}
        {data && !data.text && !data.rows?.length && !item.snippet && <span>No preview available</span>}
      </>}
    </aside>
  );
}

type Move = {
  ids: Set<string>;
  roots: boolean;
  run: (parentId: string | null, isPrivate?: boolean) => Promise<void>;
};
const roots: SearchResult[] = [
  { id: ":workspace", title: "Workspace (top level)", icon: null, kind: "page", path: "", snippet: "", updatedAt: 0 },
  { id: ":private", title: "Private (top level)", icon: null, kind: "page", path: "", snippet: "", updatedAt: 0 },
];

function CommandKeys({ shortcut }: Pick<Command, "shortcut">) {
  return shortcut && <span className="lit-command-keys">
    {[shortcut].flat().map(combo => <kbd key={combo}>{hintOf(combo)}</kbd>)}
  </span>;
}

export function QuickSwitcher({ onClose, move, newTab = false, groups, commandsOnly }: {
  onClose: () => void;
  move?: Move;
  newTab?: boolean;
  groups?: CommandGroup[];
  commandsOnly?: boolean;
}) {
  const actions = useMemo(() => indexCommands(groups ?? []), [groups]);
  const [mode, setMode] = useState<Scope>(commandsOnly ? "Commands" : groups ? "All" : "Pages");
  const [query, setQuery] = useState("");
  // The highlighted result, by id, so it stays put when the server's answer reorders the list.
  // null: the first result.
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const prefixed = !!groups && query.trimStart().startsWith(">");
  const scope = prefixed ? "Commands" : mode;
  const commands = scope === "Commands";
  const term = prefixed ? query.trimStart().slice(1).trim() : query.trim();
  const typed = commands ? "" : term;
  const [debounced, flushDebounce] = useDebounced(typed, SERVER_DEBOUNCE_MS);
  // Enter pressed before anything matched the typed text: open the best match once it arrives.
  const pendingOpen = useRef<Destination | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const boot = useBootstrap().data;
  // Names of the people this user can see, for "who edited it" (results carry only ids).
  const users = useUsers();
  const people = useMemo(() => new Map(users.map(u => [u.id, u.name])), [users]);
  const tree = boot?.tree;
  const tabs = useOpenTabs();
  const backgroundTab = (id: string) => !move && !newTab && tabs && tabs.pages[tabs.active] !== id ? tabs.pages.indexOf(id) : -1;
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [filters, setFilters] = useState<FilterState>(NO_FILTERS);
  const params = commands ? "" : filterParams(filters);
  const filtering = !commands && isFiltering(filters);
  // Titles the sidebar knows can stand in for the server only when it would rank and keep the
  // same pages: no filter the tree cannot answer, and the best-matches order.
  const localOk = !filters.createdBy.length && !filters.in.length && !filters.date && filters.sort === "best";

  const recent = useQuery({ ...recentQuery, enabled: !commands, staleTime: 30_000 });
  // A query answered before (typing back over it) needs no pause: its answer shows at once.
  const serverQuery = (typed && queryClient.getQueryData(searchKey(typed, params))) || (!typed && filtering) ? typed : debounced;
  const search = useQuery({
    queryKey: searchKey(serverQuery, params),
    // Cancelled when the text changes before the answer arrives.
    queryFn: ({ signal }) => api<SearchResult[]>(`search?q=${encodeURIComponent(serverQuery)}&limit=20${params ? `&${params}` : ""}`, { signal }),
    // Filters alone list the pages they match, without any text.
    enabled: !commands && (!!serverQuery || filtering),
    staleTime: 10_000,
  });

  /** Searching (text or filters), as opposed to showing the recent pages. */
  const searching = !!typed || filtering;
  const local = useMemo(() => (typed && tree && localOk ? localTitleMatches(tree, typed, 20, move?.ids) : []), [tree, typed, localOk, move?.ids]);
  const server = searching && serverQuery === typed ? search.data : undefined;
  // What was last shown for some text: kept on screen while the server looks for words that match
  // no title, so the list does not blink empty between keystrokes.
  const shown = useRef<{ q: string; items: SearchResult[] }>({ q: "", items: NONE });
  let items: SearchResult[];
  let highlightQuery = typed;
  const suggestions = newTab && !searching && !recent.isLoading && !recent.data?.length;
  if (commands) items = NONE;
  else if (suggestions) {
    items = (tree ?? []).filter(n => !n.isTemplate).slice(0, 12)
      .map(n => ({ id: n.id, kind: n.kind, title: n.title, icon: n.icon, path: "", snippet: "", updatedAt: n.updatedAt ?? 0, updatedBy: n.updatedBy }));
  } else if (!searching) items = recent.data ?? NONE;
  else if (server) items = mergeResults(server, local, typed);
  else if (local.length) items = local;
  else {
    items = move ? NONE : shown.current.items;
    highlightQuery = shown.current.q;
  }
  if (searching && items !== shown.current.items) shown.current = { q: typed, items };
  const pattern = useMemo(() => highlightPattern(highlightQuery), [highlightQuery]);
  if (move) {
    items = items.filter(r => move.ids.has(r.id));
    if (!searching && move.roots) items = [...roots, ...items];
  }
  const waitingForMatches = searching && !server && !local.length;
  const loading = !commands && (searching ? !server || search.isFetching : recent.isLoading);
  const pills = activeCount(filters);
  const activeScope = !commands && pills ? "Pages" : scope;
  // Keep old pages only when nothing current can replace them. A stale title
  // must never outrank a command that already matches the new query.
  const matchesNow = combinedResults(waitingForMatches ? NONE : items, actions, activeScope, term);
  const rows = waitingForMatches && !matchesNow.length ? items : matchesNow;
  // Never move to the workspace root on an accidental Enter.
  const initial = move && !searching ? -1 : 0;
  const selected = selectedId ? Math.max(initial, rows.findIndex((r) => r.id === selectedId)) : initial;
  const select = (i: number) => setSelectedId(rows[i]?.id ?? null);
  const current = rows[selected];
  const action = current && "command" in current ? current : undefined;
  const page = current && !("command" in current) ? current : undefined;

  useEffect(() => {
    if (!pendingOpen.current || !server) return;
    const destination = pendingOpen.current;
    pendingOpen.current = null;
    open(items[0], destination);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [server]);

  useEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>(`[data-index="${selected}"]`);
    el?.scrollIntoView({ block: "nearest" });
  }, [selected]);

  // The highlighted page starts loading after a moment on it, so Enter opens it at once.
  const selectedPage = move || waitingForMatches ? undefined : page?.id;
  const phone = usePhone();
  const wide = useMediaQuery("(min-width: 1120px)", undefined, { getInitialValueInEffect: false });
  const preview = !move && wide;
  useEffect(() => {
    if (!selectedPage) return;
    const t = setTimeout(() => prefetchPage(selectedPage), PREVIEW_DELAY_MS);
    return () => clearTimeout(t);
  }, [selectedPage]);

  const previousFocus = useRef(document.activeElement);
  const cancel = () => {
    onClose();
    const previous = previousFocus.current;
    if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
  };
  const backdrop = useEscapeToClose(cancel, inputRef);
  useEffect(() => inputRef.current?.focus(), []);

  const context = useContextMenu<SearchResult>();
  const result = context.at?.item;
  const moving = useRef(false);
  const open = (r: SearchResult | undefined, destination: Destination = "current") => {
    if (!r) return;
    if (move) {
      if (moving.current) return;
      moving.current = true;
      if (roots.includes(r)) void move.run(null, r.id === ":private");
      else void move.run(r.id);
      return;
    }
    const tab = backgroundTab(r.id);
    if (destination === "peek") window.dispatchEvent(new CustomEvent("literacy:peek", { detail: { pageId: r.id } }));
    else if (newTab || destination === "new") openPageTab(r.id);
    else if (tab >= 0 && tabs) tabs.select(tab);
    else openPage(r.id);
    onClose();
  };
  const create = async () => {
    if (creating || !canCreate) return;
    setCreating(true);
    try {
      const page = await createPage({ title: typed });
      if (newTab) openPageTab(page.id);
      else openPage(page.id);
      onClose();
    } catch {
      setCreating(false);
    }
  };

  const changeScope = (next: Scope) => {
    changeFilters(NO_FILTERS);
    setFiltersOpen(false);
    setMode(next);
    if (prefixed) setQuery(term);
    inputRef.current?.focus();
  };
  const run = (command: Command) => {
    if (command.id === "search") {
      changeScope("Pages");
      setQuery("");
      return;
    }
    if (!command.opensPalette) cancel();
    command.run();
  };
  const onKeyDown = (e: React.KeyboardEvent<HTMLElement>) => {
    if (isComposing(e.nativeEvent) || e.defaultPrevented) return;
    if (newTab && isDesktopWindow() && matches(e.nativeEvent, workspaceKeys.closeTab)) {
      e.preventDefault();
      cancel();
      return;
    }
    if (!move && e.key === "Tab") return cyclePaletteFocus(e);
    if (groups && (e.metaKey || e.ctrlKey || e.altKey)) {
      const next = matches(e.nativeEvent, workspaceKeys.commands) ? "Commands"
        : matchesShortcut(e.nativeEvent, workspaceKeys.search) ? "All" : null;
      if (next) {
        e.preventDefault();
        if (!e.repeat) {
          if (next === activeScope) cancel();
          else changeScope(next);
        }
        return;
      }
      // Page-result shortcuts take priority over commands for the open page.
      const copyResult = matches(e.nativeEvent, workspaceKeys.copyLink) || matches(e.nativeEvent, "Mod+Shift+C");
      if (commands || !copyResult) {
        const hit = actions.find(({ command: c }) => c.shortcut && matchesShortcut(e.nativeEvent, c.shortcut));
        if (hit) {
          e.preventDefault();
          if (!e.repeat) run(hit.command);
          return;
        }
      }
    }
    if (e.target !== inputRef.current) return;
    if (result && (e.key === "ArrowDown" || e.key === "ArrowUp")) context.close();
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (rows.length) select((selected + 1) % rows.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (rows.length) select(selected < 0 ? rows.length - 1 : (selected - 1 + rows.length) % rows.length);
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (move) {
        if (!e.repeat && !e.metaKey && !e.ctrlKey) open(items[selected]);
        return;
      }
      if (action) {
        if (!e.repeat && !e.metaKey && !e.ctrlKey && !e.altKey) run(action.command);
        return;
      }
      const destination = e.metaKey || e.ctrlKey ? "new" : e.altKey ? "peek" : "current";
      if (waitingForMatches) {
        // Never open a stale result while the latest query is pending.
        pendingOpen.current = destination;
        flushDebounce();
      } else if (destination === "new" && canCreate) {
        void create();
      } else open(result ?? page, destination);
    } else if (matches(e.nativeEvent, workspaceKeys.copyLink) || matches(e.nativeEvent, "Mod+Shift+C")) {
      // Cmd+L or Cmd+Shift+C: copy the link of the highlighted result (hovering highlights).
      const r = result ?? page;
      e.preventDefault();
      // Not the app's Cmd+L, which copies the link of the page behind the dialog.
      e.stopPropagation();
      e.nativeEvent.stopImmediatePropagation();
      if (!waitingForMatches && r && !roots.includes(r)) void copyPageLink(r.id, r.title);
    }
  };

  const changeFilters = (next: FilterState) => {
    if (result) context.close();
    pendingOpen.current = null;
    shown.current = { q: "", items: NONE };
    setFilters(next);
    setSelectedId(null);
    listRef.current?.scrollTo(0, 0);
  };

  const header = filters.sort === "best" ? "Best matches" : SORT_LABELS[filters.sort];
  const empty = !rows.length && !loading;
  const now = Date.now();
  const groupOf = (r: Recent) => suggestions ? "Pages" : roots.includes(r) ? "Top level" : recentGroup(r.visitedAt ?? r.updatedAt, now);
  const canCreate = !move && !!typed && !!server && !rows.length && !!boot && boot.role !== "guest";

  const scopes: Scope[] = ["All", "Pages", "Commands"];

  return (
    <div
      ref={backdrop} className={`lit-modal-backdrop lit-qs-backdrop${move ? "" : " lit-palette-backdrop"}`}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) cancel();
      }}
    >
      <div className={`lit-modal lit-qs${move ? "" : " lit-palette"}${preview ? " lit-qs-wide" : ""}${groups ? " lit-command-palette" : ""}`} role="dialog" aria-modal="true" aria-label={move ? "Move page" : newTab ? "New tab" : commands ? "Command palette" : "Search"} onKeyDown={onKeyDown}>
        <div className="lit-qs-input-row">
          {move && <I.Search size={20} className="lit-qs-search-icon" />}
          <input
            ref={inputRef}
            className="lit-qs-input"
            dir="auto"
            aria-label={move ? "Move page to" : newTab ? "Open page in new tab" : commands ? "Search commands" : "Search Literacy"}
            aria-describedby={move ? undefined : "lit-palette-hints"}
            placeholder={move ? "Move page to…" : newTab ? "Open page in new tab…" : commands ? "Search commands" : scope === "Pages" ? "Search pages" : phone ? "Pages and commands" : "Search pages and commands"}
            enterKeyHint={phone ? "search" : undefined}
            value={query}
            onChange={(e) => {
              if (result) context.close();
              pendingOpen.current = null;
              setQuery(e.target.value);
              setSelectedId(null);
              listRef.current?.scrollTo(0, 0);
            }}
            spellCheck={false}
            autoComplete="off"
            role="combobox"
            aria-expanded="true"
            aria-controls="lit-qs-list"
            aria-activedescendant={action ? `lit-qs-command-${selected}` : page ? `lit-qs-item-${page.id}` : undefined}
          />
          {loading && searching && <span className="lit-qs-spinner" aria-hidden />}
          {!commands && <button
            type="button"
            className={`lit-qs-filter-toggle ${filtersOpen ? "lit-qs-filter-toggle-on" : ""} ${pills ? "lit-qs-filter-toggle-set" : ""}`}
            aria-label={filtersOpen ? "Hide filters" : "Show filters"}
            title={filtersOpen ? "Hide filters" : "Show filters"}
            aria-pressed={filtersOpen}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              // Keep results reachable when the keyboard occupies most of a landscape phone.
              if (phone && !filtersOpen) inputRef.current?.blur();
              setFiltersOpen((o) => !o);
            }}
          >
            <FilterIcon />
            {pills > 0 && !filtersOpen && <span className="lit-qs-filter-count">{pills}</span>}
          </button>}
          {/* Phones only (mobile.css): there is no Escape key. */}
          <button className="lit-qs-cancel" onClick={cancel}>
            Cancel
          </button>
        </div>
        {!commands && filtersOpen && (
          <FilterBar
            value={filters}
            onChange={changeFilters}
            users={boot?.users ?? []}
            me={boot?.user.id}
            tree={tree ?? []}
            onDone={() => { if (!phone) inputRef.current?.focus(); }}
          />
        )}
        <div className="lit-qs-body">
          <div className="lit-qs-list" id="lit-qs-list" role="listbox" ref={listRef}>
            {rows.map((r, i) => {
              const prev = rows[i - 1];
              if ("command" in r) {
                const c = r.command;
                return <Fragment key={r.id}>
                  {(!prev || !("command" in prev) || (commands && prev.group !== r.group)) &&
                    <div className="lit-qs-section">{commands ? r.group : term ? "Commands" : "Quick actions"}</div>}
                  <div role="option" aria-selected={i === selected} id={`lit-qs-command-${i}`} data-index={i}
                    aria-description={c.description}
                    className={i === selected ? "lit-qs-item lit-qs-item-selected" : "lit-qs-item"}
                    onMouseMove={() => !result && i !== selected && select(i)}
                    onMouseDown={e => e.preventDefault()} onClick={() => run(c)}>
                    <span className="lit-qs-icon" aria-hidden>{c.icon}</span>
                    <span className="lit-qs-title">{c.label}</span>
                    {c.destination && <span className="lit-qs-meta lit-command-destination">{c.destination}</span>}
                    <CommandKeys shortcut={c.shortcut ?? c.shownKeys} />
                  </div>
                </Fragment>;
              }
              return (
                <Fragment key={r.id}>
                  {(!prev || "command" in prev || (!searching && groupOf(prev) !== groupOf(r))) &&
                    <div className="lit-qs-section">{searching ? (i ? "Pages" : header) : groupOf(r)}</div>}
                  <a
                    href={move || waitingForMatches ? undefined : hrefOf(r.id)}
                    aria-disabled={waitingForMatches || undefined}
                    draggable={false}
                    id={`lit-qs-item-${r.id}`}
                    data-index={i}
                    role="option"
                    aria-selected={i === selected}
                    className={`lit-qs-item ${i === selected ? "lit-qs-item-selected" : ""}`}
                    onMouseMove={() => !waitingForMatches && !result && i !== selected && select(i)}
                    onContextMenu={move ? undefined : e => {
                      if (waitingForMatches) return e.preventDefault();
                      select(i);
                      context.open(e, r);
                    }}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={(e) => {
                      if (waitingForMatches) return e.preventDefault();
                      // Cmd/Ctrl+click (a new tab) and Shift+click (a new window) are the browser's.
                      if (e.metaKey || e.ctrlKey || e.shiftKey || (move && e.altKey)) return;
                      e.preventDefault();
                      open(r, e.altKey ? "peek" : "current");
                    }}
                  >
                    <span className="lit-qs-icon">
                      {r.id === ":workspace" ? <I.Home /> : r.id === ":private" ? <I.Lock /> : <PageIcon icon={r.icon} kind={r.kind} size={18} />}
                    </span>
                    <div className="lit-qs-text">
                      <div className="lit-qs-line">
                        <span className="lit-qs-title" dir="auto" title={r.title || undefined}>{r.title ? highlightMatches(r.title, pattern) : "Untitled"}</span>
                        {kindTag(r) && <span className="lit-qs-tag">{kindTag(r)}</span>}
                      </div>
                      {(r.path || r.updatedAt > 0) && (
                        <div className="lit-qs-sub">
                          {r.path && <ResultPath path={r.path} />}
                          {r.updatedAt > 0 && (
                            <span className="lit-qs-who">
                              {r.updatedBy && people.has(r.updatedBy) && <bdi className="lit-qs-editor">{people.get(r.updatedBy)}</bdi>}
                              <span className="lit-qs-edited">Edited {timeAgo(r.updatedAt)}</span>
                            </span>
                          )}
                        </div>
                      )}
                      {r.snippet && <div className="lit-qs-snippet" dir="auto">{renderSnippet(r.snippet)}</div>}
                    </div>
                    {backgroundTab(r.id) >= 0 && <span className="lit-qs-meta">Switch to tab</span>}
                  </a>
                </Fragment>
              );
            })}
            {empty && <div className="lit-qs-empty" role="status">{commands ? "No matching commands" : searching ? "No results" : "No recent pages"}</div>}
          </div>
          {preview && action && (
            <aside className="lit-search-preview" aria-label="Command details">
              <div className="lit-search-breadcrumb">{action.group}</div>
              <h3>{action.command.label}</h3>
              <p>{action.command.description}</p>
              {action.command.destination && <div className="lit-command-destination">In {action.command.destination}</div>}
              <div className="lit-command-run"><kbd>Enter</kbd> Run <CommandKeys shortcut={action.command.shortcut ?? action.command.shownKeys} /></div>
            </aside>
          )}
          {preview && boot?.workspace && page && !waitingForMatches &&
            <SearchPreview key={`${boot.workspace.id}:${selectedPage}`} workspace={boot.workspace.id} item={page} pattern={pattern} />}
        </div>
        {context.at && result && (
          <ContextMenu at={context.at} close={context.close} width={260}>
            {!newTab && <MenuItem icon={<I.Page />} label="Open page" hint={hintOf("Enter")} onClick={() => open(result)} />}
            <MenuItem icon={<PeekIcon />} label="Open in side peek" hint={hintOf("Alt+Enter")} onClick={() => open(result, "peek")} />
            <MenuItem icon={<NewTabIcon />} label="Open in new tab" hint={hintOf(newTab ? "Enter" : "Mod+Enter")} onClick={() => open(result, "new")} />
            <MenuItem icon={<I.Link />} label="Copy link" hint={hintOf(workspaceKeys.copyLink)} onClick={() => void copyPageLink(result.id, result.title)} />
          </ContextMenu>
        )}
        {move ? (
          <div className="lit-qs-footer">
            <span><kbd>↑</kbd><kbd>↓</kbd> Select</span>
            <span><kbd>↵</kbd> Move</span>
            <span className="lit-qs-footer-right"><kbd>Esc</kbd> Close</span>
          </div>
        ) : (
          <PaletteFooter
            label="Show"
            choices={groups ? scopes.map(label => ({
              label, active: label === activeScope, select: () => changeScope(label),
            })) : []}
            hints={commands ? "Use the arrow keys to navigate, Enter to run and Escape to close." : canCreate
              ? `Press ${MOD} Enter to create a page with this title. Escape closes search.`
              : newTab ? "Use the arrow keys to select and Enter to open in a new tab. Escape cancels."
              : `Use the arrow keys to select and Enter to open a page or run a command. Type > for commands. Open in new tab with ${MOD} Enter. Copy the link with ${MOD} L. Escape closes search.`}
          >
            {canCreate && (
              <button className="lit-qs-footer-action" onMouseDown={e => e.preventDefault()} onClick={() => void create()}>
                <kbd>{MOD}↵</kbd><span>Create “{typed.length > 24 ? typed.slice(0, 24) + "…" : typed}”</span>
              </button>
            )}
          </PaletteFooter>
        )}
      </div>
    </div>
  );
}

/** What kind of page a result is, where a plain page icon would not say: a template or a database. */
function kindTag(r: SearchResult) {
  return r.isTemplate ? "Template" : r.kind === "database" ? "Database" : undefined;
}

/**
 * Where a result is. Too long for its room, it loses its middle: the top page and
 * the parent stay ("Docs / … / Dungeons"). Titles with " / " in them can split oddly; that
 * only changes where the cut falls.
 */
function ResultPath({ path }: { path: string }) {
  const parts = path.split(" / ");
  const first = parts[0], last = parts.length > 1 ? parts[parts.length - 1] : undefined;
  const middle = parts.slice(1, -1).join(" / ");
  return (
    <span className="lit-qs-path" dir="auto" title={path}>
      <bdi className="lit-qs-path-end">{first}</bdi>
      {middle && <>{" / "}<span className="lit-qs-path-middle">{middle}</span></>}
      {last !== undefined && <>{" / "}<bdi className="lit-qs-path-end lit-qs-path-parent">{last}</bdi></>}
    </span>
  );
}
