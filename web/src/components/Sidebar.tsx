import { useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { api, currentWorkspaceId, keys, logout, onDevice, pageAction, queryClient, treeMap, useBootstrap, useMe, type Bootstrap, type Crumb, type PageDetail } from "../lib/api";
import { startPageDrag } from "./editor/pageDrag";
import { openPage, pageLink } from "../lib/router";
import { getThemePref, setThemePref } from "../lib/theme";
import { saveUserSettings, settingsChanged, useUserSettings } from "../lib/settings";
import type { EventMessage, Page, PageKind, SearchResult, TreeNode } from "../../../shared/types";
import { I, PageIcon } from "./Icons";
import { DesktopDownloadItem } from "./DesktopDownloads";
import { UpdateBadge } from "./Updates";
import { MenuDivider, MenuItem, Popover, useAnchor, type Anchor } from "./Popover";
import { useSubmenu } from "./menuKeys";
import { PageMenu, SelectedPagesMenu, hintOf } from "./PageMenu";
import { useSidebarSelection } from "./sidebarSelection";
import { MovePageDialog, usePrivateMove } from "./MovePanel";
import { toast } from "./Toast";
import { actOnPages, canDuplicatePages, movePage, reorderFavorite, toggleFavorite, trashPage } from "../lib/pageActions";
import { TrashPanel } from "./TrashPanel";
import { TemplatesPanel } from "./TemplatesPanel";
import { PushPromptCard } from "../features/push/PushPrompt";
import { InboxButton } from "../features/inbox/Inbox";
import { workspaceKeys, isMac } from "../lib/shortcuts";
import { isPhone } from "../lib/phone";
import { isMobileApp } from "../lib/mobileApp";
import { HistoryButtons } from "./HistoryButtons";
import { WorkspaceDialog, WorkspaceMenu, type WorkspaceDialogState } from "../features/workspaces/WorkspaceMenu";
import { Check, WorkspaceIcon } from "../features/workspaces/common";
import "./app.css";

type DropPos = "before" | "inside" | "after";
type DragState = { ids: string[]; target?: string; pos?: DropPos; section?: "private" | "workspace" | "favorites" | "trash" };

const MIN_WIDTH = 200;
const MAX_WIDTH = 480;
const DEFAULT_WIDTH = 240;

// ---- sidebar sections and their order

/** Every section, in the default order. A section added later goes here, at its default spot. */
const SECTIONS = ["favorites", "shared", "private", "workspace", "recents"] as const;
type SectionId = (typeof SECTIONS)[number];
const SECTION_TITLES: Record<SectionId, string> = {
  favorites: "Favorites",
  shared: "Shared",
  private: "Private",
  workspace: "Workspace",
  recents: "Recents",
};

/**
 * The user's saved order, with every section it doesn't name (new ones, or ones the user never
 * had) put next to its default neighbours: after the nearest one above it by default, else
 * before the nearest one below it. Ids this app doesn't know (saved by a newer version) are kept
 * in place, so saving here doesn't lose them.
 */
function orderSections(saved: readonly string[] | undefined): string[] {
  const out = (saved ?? []).filter((id, i, all) => all.indexOf(id) === i);
  SECTIONS.forEach((id, i) => {
    if (out.includes(id)) return;
    for (let j = i - 1; j >= 0; j--) {
      const at = out.indexOf(SECTIONS[j]);
      if (at >= 0) return void out.splice(at + 1, 0, id);
    }
    for (let j = i + 1; j < SECTIONS.length; j++) {
      const at = out.indexOf(SECTIONS[j]);
      if (at >= 0) return void out.splice(at, 0, id);
    }
    out.push(id);
  });
  return out;
}

/** `order` with `id` moved to just before `before` (null: to the end). */
function moveSection(order: readonly string[], id: string, before: string | null): string[] {
  const rest = order.filter((x) => x !== id);
  const at = before ? rest.indexOf(before) : -1;
  rest.splice(at < 0 ? rest.length : at, 0, id);
  return rest;
}

const reducedMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

// ---- recents

type RecentItem = { id: string; title: string; icon: string | null; kind: PageKind };
// The sidebar list refreshes independently of the longer Cmd+K list.
const RECENTS_KEY = ["sidebar-recent"] as const;
const RECENTS_LIMIT = 5;
/** Cmd+K's recent list is longer (features/search/QuickSwitcher.tsx). */
const SWITCHER_RECENTS = 12;

/** What the app already knows about a page, for showing it in Recents before the server answers. */
function knownPage(id: string, byId: Map<string, TreeNode>): RecentItem | null {
  const n = byId.get(id) ?? queryClient.getQueryData<PageDetail>(keys.page(id))?.page;
  return n ? { id, title: n.title, icon: n.icon, kind: n.kind } : null;
}

/**
 * Recently opened pages, newest first. The open page goes on top in the same render as the
 * navigation, titles and icons come from the live sidebar tree (a rename shows in both places
 * in the same frame), and the server's list replaces the guess once it has recorded the visit.
 */
function useRecents(currentId: string | null, byId: Map<string, TreeNode>) {
  const { data: list } = useQuery({
    queryKey: RECENTS_KEY,
    queryFn: () => api<RecentItem[]>(`recent?limit=${RECENTS_LIMIT}`),
    // The first list comes with bootstrap: the section is there from the first frame.
    initialData: () => queryClient.getQueryData<Bootstrap>(keys.bootstrap)?.recent,
    initialDataUpdatedAt: () => queryClient.getQueryState(keys.bootstrap)?.dataUpdatedAt,
  });
  const byIdRef = useRef(byId);
  byIdRef.current = byId;
  const latest = useRef(0);
  /** The open page the cached list already has on top (put there just below). */
  const placed = useRef<string | null>(null);
  useEffect(() => {
    if (!currentId) return;
    const n = ++latest.current;
    const guess = knownPage(currentId, byIdRef.current);
    if (guess) {
      queryClient.setQueryData<RecentItem[]>(RECENTS_KEY, (l) =>
        [guess, ...(l ?? []).filter((r) => r.id !== currentId)].slice(0, RECENTS_LIMIT),
      );
    }
    placed.current = currentId;
    // Cmd+K's longer recent list puts the page on top too, so the dialog opens in the right order.
    queryClient.setQueryData<SearchResult[]>(keys.recent, (l) => {
      if (!l) return l;
      const known = l.find((r) => r.id === currentId) ?? (guess ? { ...guess, path: "", snippet: "", updatedAt: 0 } : null);
      return known ? [known, ...l.filter((r) => r.id !== currentId)] : l;
    });
    // Records the visit and answers with the recent list, in one round trip: the sidebar shows the
    // first few, Cmd+K the longer list.
    api<SearchResult[]>("recent", { body: { id: currentId, limit: SWITCHER_RECENTS } })
      .then(async (fresh) => {
        if (n !== latest.current) return; // a later navigation's answer wins
        await queryClient.cancelQueries({ queryKey: RECENTS_KEY });
        queryClient.setQueryData(RECENTS_KEY, fresh.slice(0, RECENTS_LIMIT));
        await queryClient.cancelQueries({ queryKey: keys.recent });
        queryClient.setQueryData(keys.recent, fresh);
      })
      .catch(() => {});
  }, [currentId]);

  // Pages that were in the tree and left it were trashed or unshared: drop them at once.
  // (Database rows are never in the tree; they keep the server's title.)
  const seen = useRef(new Set<string>());
  return useMemo(() => {
    for (const id of byId.keys()) seen.current.add(id);
    // In the render of the navigation itself the cached list is not updated yet: the open page goes
    // on top here. After that the list's order counts, so a page opened later in another tab or
    // device can go above it.
    const cur = currentId && placed.current !== currentId ? knownPage(currentId, byId) : null;
    const src = cur ? [cur, ...(list ?? []).filter((r) => r.id !== cur.id)] : list ?? [];
    const out: RecentItem[] = [];
    for (const r of src) {
      const node = byId.get(r.id);
      if (!node && seen.current.has(r.id)) continue;
      out.push(node ? { id: r.id, title: node.title, icon: node.icon, kind: node.kind } : r);
      if (out.length === RECENTS_LIMIT) break;
    }
    return out;
  }, [list, currentId, byId]);
}

/** Crumbs (root first) for a page, from the sidebar tree. */
function crumbsFromTree(tree: TreeNode[], id: string | null): Crumb[] {
  const byId = treeMap(tree);
  const out: Crumb[] = [];
  let cur = id ? byId.get(id) : undefined;
  const seen = new Set<string>();
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    out.unshift({ id: cur.id, title: cur.title, icon: cur.icon, kind: cur.kind });
    cur = cur.parentId ? byId.get(cur.parentId) : undefined;
  }
  return out;
}

/**
 * Create a page and open it at once. The new page is put into the sidebar and
 * page caches right away, so the editor opens without waiting for a refetch.
 */
/** Pages made in this tab that are still empty: they show the "Press Enter…" hint (PageView). */
export const freshPages = new Set<string>();

export async function createAndOpen(body: {
  kind?: PageKind;
  asSubpage?: boolean;
  linkAt?: string;
  parentId?: string | null;
  isPrivate?: boolean;
  title?: string;
  icon?: string | null;
  templateId?: string;
  isTemplate?: boolean;
  /** A database: make it a ready task database (Status, Assignee, Due; a board and My tasks). */
  tasks?: boolean;
}) {
  const workspace = currentWorkspaceId();
  const p = await api<Page>("pages", { body });
  if (currentWorkspaceId() !== workspace) return p;
  if (!body.templateId && !body.isTemplate && !p.databaseId && p.kind === "page") freshPages.add(p.id);
  const boot = queryClient.getQueryData<Bootstrap>(keys.bootstrap);
  if (boot && !boot.tree.some((n) => n.id === p.id)) {
    const node: TreeNode = {
      id: p.id,
      parentId: p.parentId,
      kind: p.kind,
      title: p.title,
      icon: p.icon,
      isPrivate: p.isPrivate,
      isTemplate: p.isTemplate,
      position: p.position,
      hasChildren: false,
    };
    queryClient.setQueryData<Bootstrap>(keys.bootstrap, {
      ...boot,
      tree: [...boot.tree.map((n) => (n.id === p.parentId ? { ...n, hasChildren: true } : n)), node],
    });
  }
  if (!p.databaseId && !body.templateId) {
    const detail: PageDetail = {
      page: p,
      ancestors: crumbsFromTree(boot?.tree ?? [], p.parentId),
      backlinks: [],
      isFavorite: false,
      database: null,
      // The creator can at least edit it (the refetch brings the exact level); PageView needs it to focus the title.
      access: "edit",
    };
    // Shown immediately, refetched in the background (that also records the visit).
    queryClient.setQueryData(keys.page(p.id), detail, { updatedAt: 0 });
  }
  if (p.parentId) window.dispatchEvent(new CustomEvent("literacy:expand", { detail: { id: p.parentId } }));
  openPage(p.id);
  queryClient.invalidateQueries({ queryKey: keys.bootstrap });
  if (body.isTemplate) queryClient.invalidateQueries({ queryKey: keys.templates });
  return p;
}

function loadExpanded(): Set<string> {
  try {
    return new Set(JSON.parse(localStorage.getItem("lit:expanded") ?? "[]"));
  } catch {
    return new Set();
  }
}

// Keep the menu button clickable even when page tabs or a banner push it down.
function sidebarPeekTop() {
  return (document.querySelector(".lit-main .lit-topbar")?.getBoundingClientRect().bottom ?? 44) + 8;
}

export function SidebarToggle({ open, toggle }: { open: boolean; toggle: () => void }) {
  const label = open ? "Close sidebar" : "Open sidebar";
  return (
    <button
      className={`lit-icon-btn lit-sidebar-toggle ${open ? "lit-sidebar-close" : "lit-topbar-menu"}`}
      title={`${label} ${hintOf(workspaceKeys.sidebar)}`}
      aria-label={label}
      aria-expanded={open}
      onClick={toggle}
      onMouseMove={open ? undefined : () => window.dispatchEvent(new Event("literacy:sidebar-peek"))}
    >
      <I.SidebarToggle size={22} />
    </button>
  );
}

export function Sidebar({
  open,
  onOpen,
  onClose,
  onSearch,
  onSupport,
  currentId,
}: {
  open: boolean;
  onOpen: () => void;
  onClose: () => void;
  onSearch: () => void;
  onSupport?: () => void;
  currentId: string | null;
}) {
  const { data } = useBootstrap();
  const autoLogin = useMe().data?.autoLogin;
  const [expanded, setExpanded] = useState<Set<string>>(loadExpanded);
  const [width, setWidth] = useState(() => {
    const w = Number(localStorage.getItem("lit:sidebar-width"));
    return w >= MIN_WIDTH && w <= MAX_WIDTH ? w : DEFAULT_WIDTH;
  });
  const asideRef = useRef<HTMLElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const innerRef = useRef<HTMLDivElement>(null);
  const trash = useAnchor();
  const templates = useAnchor();
  const customize = useAnchor();
  const customizeButton = useRef<HTMLButtonElement>(null);
  const account = useAnchor();
  const [context, setContext] = useState<{ anchor: Anchor; button: HTMLButtonElement | null } | null>(null);
  const [wsDialog, setWsDialog] = useState<WorkspaceDialogState | null>(null);
  const openSettings = () => setWsDialog({ kind: "settings", tab: "general" });
  // The drag lives in a ref as well as in state: dragover and drop must see
  // the latest value at once, not after React re-renders. Safari can deliver
  // dragstart, a single dragover and the drop before that render happens.
  const [drag, setDragState] = useState<DragState | null>(null);
  const dragRef = useRef<DragState | null>(null);
  const setDrag = (next: DragState | null | ((d: DragState | null) => DragState | null)) => {
    const v = typeof next === "function" ? next(dragRef.current) : next;
    if (v === dragRef.current) return;
    dragRef.current = v;
    setDragState(v);
  };
  // A shortcut drag must never move or trash the underlying page.
  const favoriteSource = useRef<string | null>(null);
  const [favDrop, setFavDrop] = useState<{ id: string; after: boolean } | null>(null);
  const favoritePlacement = (id: string, e: DragEvent<HTMLAnchorElement>) => {
    const source = favoriteSource.current;
    if (!source || source === id || !data) return;
    const r = e.currentTarget.getBoundingClientRect();
    const after = e.clientY >= r.top + r.height / 2;
    const index = data.favorites.findIndex(f => f.id === id);
    if (data.favorites[index + (after ? 1 : -1)]?.id === source) return;
    return { source, after };
  };
  const favoriteDrag = (id: string): React.HTMLAttributes<HTMLAnchorElement> => ({
    draggable: true,
    onDragStart(e) {
      startPageDrag(e.dataTransfer, id, e.currentTarget);
      e.dataTransfer.setData("application/x-literacy-favorite", id);
      favoriteSource.current = id;
    },
    onDragOver(e) {
      const placement = favoritePlacement(id, e);
      if (!placement) return setFavDrop(null);
      e.preventDefault();
      const { after } = placement;
      setFavDrop((d) => d?.id === id && d.after === after ? d : { id, after });
    },
    onDragLeave(e) {
      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setFavDrop((d) => d?.id === id ? null : d);
    },
    onDrop(e) {
      const placement = favoritePlacement(id, e);
      if (!placement) return;
      e.preventDefault();
      const { source, after } = placement;
      reorderFavorite(source, { target: id, after }).catch(alertError);
    },
    onDragEnd() {
      favoriteSource.current = null;
      setFavDrop(null);
    },
  });
  const [peekTop, setPeekTop] = useState<number | null>(null);
  const peek = !open && peekTop !== null;
  const [sectionOpts, setSectionOpts] = useState<Record<string, SectionOpts>>(loadSectionOpts);
  /** Sections whose "More" row was clicked: all their items show until the page reloads. */
  const [showAll, setShowAll] = useState<Set<string>>(() => new Set());

  const tree = data?.tree ?? [];
  const byId = treeMap(tree);
  const byParent = useMemo(() => {
    const m = new Map<string | null, TreeNode[]>();
    for (const n of tree) {
      if (n.isTemplate) continue;
      const k = n.parentId;
      if (!m.has(k)) m.set(k, []);
      m.get(k)!.push(n);
    }
    for (const list of m.values()) list.sort((a, b) => a.position - b.position);
    return m;
  }, [tree]);

  const save = (s: Set<string>) => localStorage.setItem("lit:expanded", JSON.stringify([...s]));
  const expand = (id: string) =>
    setExpanded((prev) => {
      if (prev.has(id)) return prev;
      const next = new Set(prev).add(id);
      save(next);
      return next;
    });
  const setDescendants = (next: Set<string>, pending: Set<string>, prefix: string, closing: boolean) => {
    for (const parent of pending) {
      for (const child of byParent.get(parent) ?? []) {
        if (child.kind !== "page") continue;
        if (closing) next.delete(prefix + child.id);
        else if (byParent.has(child.id)) next.add(prefix + child.id);
        if (byParent.has(child.id)) pending.add(child.id);
      }
    }
  };
  const toggle = (id: string, recursive = false, prefix = "") =>
    setExpanded((prev) => {
      const next = new Set(prev);
      const key = prefix + id;
      const closing = prev.has(key);
      if (closing) next.delete(key);
      else next.add(key);
      if (recursive) setDescendants(next, new Set([id]), prefix, closing);
      save(next);
      return next;
    });

  const collapseBranches = (nodes: { id: string }[], prefix = "") => {
    if (!nodes.some(n => expanded.has(prefix + n.id))) return undefined;
    return () => {
      const next = new Set(expanded);
      for (const n of nodes) next.delete(prefix + n.id);
      setDescendants(next, new Set(nodes.map(n => n.id)), prefix, true);
      save(next);
      setExpanded(next);
    };
  };

  const collapseAll = () => {
    const next = new Set([...expanded].filter(key => !byId.has(key.replace(/^fav:/, ""))));
    save(next);
    setExpanded(next);
  };
  useEffect(() => {
    window.addEventListener("literacy:collapse-all", collapseAll);
    return () => window.removeEventListener("literacy:collapse-all", collapseAll);
  }, [expanded, byId]);

  // An explicit request reveals the page again even if its section or an
  // ancestor was folded since the last navigation.
  const [revealPage, setRevealPage] = useState<{ currentId: string | null; databaseId?: string } | null>(null);
  // Rows have no tree entry. Reveal their database without changing the active
  // page or exposing a database when only the row was shared.
  const revealing = revealPage?.currentId === currentId;
  const database = revealing && revealPage?.databaseId ? byId.get(revealPage.databaseId) : undefined;
  const revealId = database?.kind === "database" && !database.isTemplate ? database.id : currentId;
  const [focusRequest, setFocusRequest] = useState(0);
  const focusedRequest = useRef(0);
  useEffect(() => {
    const focus = (event: Event) => {
      onOpen();
      setRevealPage({ currentId, databaseId: (event as CustomEvent<string | undefined>).detail });
      setFocusRequest(n => n + 1);
    };
    window.addEventListener("literacy:focus-sidebar", focus);
    return () => window.removeEventListener("literacy:focus-sidebar", focus);
  }, [onOpen, currentId]);
  useEffect(() => setRevealPage(null), [currentId]);

  // Follow navigation from search, links, tabs and history. Keep a stable path
  // across tree refreshes so editing a title doesn't undo a manual collapse.
  const path = useMemo(() => {
    const ids: string[] = [];
    let node = revealId ? byId.get(revealId) : undefined;
    while (node && !ids.includes(node.id)) {
      ids.push(node.id);
      if (!node.parentId || node.section === "shared") break;
      node = byId.get(node.parentId);
    }
    return ids.reverse().join(",");
  }, [revealId, byId]);
  const root = byId.get(path.split(",", 1)[0]);
  const openingFavorite = useRef<string | null>(null);
  useLayoutEffect(() => {
    const favorite = openingFavorite.current;
    openingFavorite.current = null;
    if (!path || revealId === favorite) return;
    const add = path.split(",");
    if (!revealId || !byParent.has(revealId) || byId.get(revealId)?.kind !== "page") add.pop();
    setExpanded((prev) => {
      if (add.every((id) => prev.has(id))) return prev;
      const next = new Set(prev);
      add.forEach((id) => next.add(id));
      save(next);
      return next;
    });
  }, [revealId, path, focusRequest]);

  useEffect(() => {
    const on = () => setWsDialog({ kind: "settings", tab: "import" });
    const about = () => setWsDialog({ kind: "settings", tab: "about" });
    window.addEventListener("literacy:check-updates", about);
    window.addEventListener("literacy:import", on);
    window.addEventListener("literacy:settings", openSettings);
    return () => {
      window.removeEventListener("literacy:check-updates", about);
      window.removeEventListener("literacy:import", on);
      window.removeEventListener("literacy:settings", openSettings);
    };
  }, []);

  useEffect(() => {
    const on = (e: Event) => expand((e as CustomEvent).detail.id);
    window.addEventListener("literacy:expand", on);
    return () => window.removeEventListener("literacy:expand", on);
  }, []);

  // Closed sidebar: hovering the left edge (or the top bar's ≡ button) peeks it.
  useEffect(() => {
    if (open) setPeekTop(null);
  }, [open]);
  useEffect(() => {
    const on = () => setPeekTop(top => top ?? sidebarPeekTop());
    window.addEventListener("literacy:sidebar-peek", on);
    return () => window.removeEventListener("literacy:sidebar-peek", on);
  }, []);

  const roots = byParent.get(null) ?? [];
  // The server says which section a top-level row belongs to (sharing): pages shared with
  // you, also sub-pages whose parent you can't open, go under "Shared".
  const sectionOf = (n: TreeNode) => n.section ?? (n.isPrivate ? "private" : "workspace");
  const activeSection = root && sectionOf(root);
  const revealKey = revealId && `${revealId}:${focusRequest}`;
  const shared = roots.filter((n) => sectionOf(n) === "workspace");
  const priv = roots.filter((n) => sectionOf(n) === "private");
  const sharedWithMe = tree.filter((n) => !n.isTemplate && n.section === "shared");
  // Guests see only pages shared with them and cannot add top-level pages.
  const guest = data?.role === "guest";
  const canCreate = !guest;

  const addPage = (parentId: string | null, isPrivate = false) =>
    createAndOpen({ parentId, isPrivate, asSubpage: !!parentId }).catch((e) => alertError(e));

  /** true when `id` is `ancestor` or below it. */
  const isWithin = (id: string, ancestor: string) => {
    let cur: TreeNode | undefined = byId.get(id);
    const seen = new Set<string>();
    while (cur && !seen.has(cur.id)) {
      if (cur.id === ancestor) return true;
      seen.add(cur.id);
      cur = cur.parentId ? byId.get(cur.parentId) : undefined;
    }
    return false;
  };
  // Reordering needs edit access. Changing parent or audience needs full
  // access on the source and an editable destination, even for one page.
  const canMoveTo = (ids: string[], parent: TreeNode | null, section?: SectionId) =>
    ids.every(id => {
      const source = byId.get(id);
      if (!source || !canAddInside(source)) return false;
      if (parent) return source.parentId === parent.id || (source.level === "full" && canAddInside(parent));
      if (!source.parentId && sectionOf(source) === section) return true;
      return section !== "shared" && !guest && source.level === "full";
    });
  const rowDrop = (ids: string[], target: TreeNode, pos: DropPos) => {
    if (ids.some(id => isWithin(target.id, id))) return;
    const parent = pos === "inside" ? target : target.parentId ? byId.get(target.parentId) : null;
    // A page shared without its parent is visible but isn't a top-level sibling.
    if (parent === undefined || (ids.length > 1 && parent?.kind === "database")) return;
    const section = sectionOf(target);
    if (!canMoveTo(ids, parent, section)) return;
    if (!parent && sectionOpts[section]?.sort === "edited") return "sorted";
    if (pos !== "inside" && ids.length === 1) {
      const siblings = parent ? byParent.get(parent.id)! : section === "workspace" ? shared : section === "private" ? priv : sharedWithMe;
      const neighbor = siblings[siblings.indexOf(target) + (pos === "before" ? -1 : 1)];
      if (neighbor?.id === ids[0]) return;
    }
    return "move";
  };

  const privateMove = usePrivateMove();
  const performMove = (ids: string[], body: Parameters<typeof movePage>[1]) => {
    if (body.parentId) expand(body.parentId);
    if (ids.length === 1) return movePage(ids[0], body).catch(alertError);
    selection.clear();
    return actOnPages("move", ids, body).catch(alertError);
  };
  const move = (ids: string[], body: Parameters<typeof movePage>[1]) => {
    if (!body.parentId && body.isPrivate) {
      if (ids.some(id => byId.get(id)?.section !== "private")) {
        privateMove.confirm(ids.length, () => void performMove(ids, body));
        return;
      }
      void performMove(ids, { ...body, isPrivate: undefined });
      return;
    }
    void performMove(ids, body);
  };

  const onDrop = (target: TreeNode, pos: DropPos) => {
    const d = dragRef.current;
    setDrag(null);
    if (!d) return;
    const allowed = rowDrop(d.ids, target, pos);
    if (!allowed) return;
    if (allowed === "sorted") {
      const section = sectionOf(target);
      return toast(`${SECTION_TITLES[section]} is sorted by last edit`, {
        label: "Use manual order", onClick: () => opts(section).onChange({ sort: "manual" }),
      });
    }
    if (pos === "inside") return move(d.ids, { parentId: target.id });
    return move(d.ids, {
      parentId: target.parentId,
      [pos === "before" ? "beforeId" : "afterId"]: target.id,
      isPrivate: target.section === "shared" ? undefined : target.isPrivate,
    });
  };

  const dropOnSection = (isPrivate: boolean) => {
    const d = dragRef.current;
    setDrag(null);
    if (!d || !canMoveTo(d.ids, null, isPrivate ? "private" : "workspace")) return;
    const list = isPrivate ? priv : shared;
    // Dropped on the header: the pages go first in that section.
    move(d.ids, { parentId: null, isPrivate, beforeId: list.find((n) => !d.ids.includes(n.id))?.id });
  };

  const openFromSidebar = (id: string, key = id) => {
    if (key !== id && id !== currentId) openingFavorite.current = id;
    if (byParent.has(id) && byId.get(id)?.kind === "page") expand(key);
    openPage(id);
  };

  const treeDrag = (node: TreeNode, group: SectionId) => {
    // A child may appear both in Favorites and in its own tree.
    const key = group + ":" + node.id;
    return {
      drop: drag?.target === key ? drag.pos : undefined,
      onDragStart: canAddInside(node) ? () => setDrag({ ids: [node.id] }) : undefined,
      onDragOver(pos?: DropPos) {
        const d = dragRef.current;
        if (!d) return false;
        const allowed = pos && rowDrop(d.ids, node, pos);
        if (allowed === "move") {
          if (d.target !== key || d.pos !== pos) setDrag({ ids: d.ids, target: key, pos });
        } else if (d.target === key || (pos && d.target)) setDrag({ ids: d.ids });
        return !!allowed;
      },
      onDrop: (pos: DropPos) => onDrop(node, pos),
      onDragEnd: () => setDrag(null),
    };
  };

  const renderNodes = (nodes: TreeNode[], depth: number, group: SectionId, prefix = "") =>
    nodes.map((n) => (
      <TreeItem
        key={n.id}
        node={n}
        depth={depth}
        selected={selection.isSelected(n.id, group)}
        active={n.id === currentId}
        open={expanded.has(prefix + n.id)}
        onOpen={() => openFromSidebar(n.id, prefix + n.id)}
        onToggle={recursive => toggle(n.id, recursive, prefix)}
        onAdd={!n.locked && canAddInside(n) ? () => addPage(n.id) : undefined}
        {...treeDrag(n, group)}
      >
        {expanded.has(prefix + n.id) && renderChildren(n, depth, group, prefix)}
      </TreeItem>
    ));

  const renderChildren = (n: TreeNode, depth: number, group: SectionId, prefix: string) =>
    n.kind === "database" ? null : (byParent.get(n.id) ?? []).length ? (
      renderNodes(byParent.get(n.id)!, depth + 1, group, prefix)
    ) : (
      <div className="lit-tree-empty" style={{ paddingLeft: 8 + (depth + 1) * 12 + 28 }}>
        No pages inside
      </div>
    );

  const canAddInside = (n: TreeNode) => (!n.level || n.level === "full" || n.level === "edit");

  /**
   * Drag the right edge. Each move writes the width straight to the DOM (no React render, and no
   * width transition while dragging), so the edge stays under the pointer every frame. The width
   * is saved once, on release.
   */
  const startResize = (e: React.PointerEvent<HTMLDivElement>) => {
    const aside = asideRef.current;
    const inner = innerRef.current;
    if (e.button !== 0 || !aside || !inner) return;
    const handle = e.currentTarget;
    const { pointerId } = e;
    const startX = e.clientX;
    // A narrower window can cap the saved width. Start at the visible edge.
    const startW = aside.offsetWidth;
    const maxW = Math.min(MAX_WIDTH, parseFloat(getComputedStyle(aside).maxWidth) || MAX_WIDTH);
    let w = startW;
    let moved = false;
    try {
      handle.setPointerCapture(pointerId);
    } catch {}
    aside.classList.add("lit-sidebar-resizing");
    document.body.classList.add("lit-resizing", "lit-resizing-sidebar");
    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      if (Math.abs(ev.clientX - startX) > 2) moved = true;
      const next = Math.max(MIN_WIDTH, Math.min(maxW, startW + ev.clientX - startX));
      if (next === w) return;
      w = next;
      aside.style.width = `${w}px`;
      inner.style.width = `${w}px`;
    };
    let done = false;
    const end = (ev: PointerEvent) => {
      if (done || ev.pointerId !== pointerId) return;
      done = true;
      window.removeEventListener("pointermove", onMove, true);
      window.removeEventListener("pointerup", end, true);
      window.removeEventListener("pointercancel", end, true);
      handle.removeEventListener("lostpointercapture", end);
      aside.classList.remove("lit-sidebar-resizing");
      document.body.classList.remove("lit-resizing", "lit-resizing-sidebar");
      // A click without a drag closes the sidebar.
      if (!moved && ev.type === "pointerup") return onCloseRef.current();
      if (w === startW) {
        if (width !== startW) aside.style.width = inner.style.width = `${width}px`;
        return;
      }
      setWidth(w);
      localStorage.setItem("lit:sidebar-width", String(w));
    };
    // On the window (capture phase): moves arrive even if the capture above failed.
    window.addEventListener("pointermove", onMove, true);
    window.addEventListener("pointerup", end, true);
    window.addEventListener("pointercancel", end, true);
    handle.addEventListener("lostpointercapture", end);
  };

  // ---- sections: which ones this user has, in their saved order
  const settings = useUserSettings();
  const savedOrder = settings.data?.sidebarSections;
  const order = useMemo(() => orderSections(savedOrder), [savedOrder]);
  const recents = useRecents(currentId, byId);
  const present: Partial<Record<string, boolean>> = data
    ? {
        favorites: true,
        shared: sharedWithMe.length > 0,
        private: !guest,
        workspace: !guest,
        recents: recents.length > 0,
      }
    : {};
  const hidden = settings.data?.hiddenSidebarSections ?? [];
  // Reveal temporarily, without overwriting a preference on this or another device.
  const reveal = revealing ? activeSection ?? "recents" : null;
  const visible = order.filter((id): id is SectionId => !!present[id] && (!hidden.includes(id) || id === reveal));
  const customizeSection = (id: SectionId) => {
    const next = hidden.includes(id) ? hidden.filter(s => s !== id) : [...hidden, id];
    saveUserSettings({ hiddenSidebarSections: next }).catch(alertError);
  };
  const visibleKey = visible.join(",");
  const orderRef = useRef(order);
  orderRef.current = order;
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const scrollRef = useRef<HTMLDivElement>(null);
  const selection = useSidebarSelection(scrollRef, currentId, open || peek, ids => {
    if (!ids.every(id => {
      const page = byId.get(id);
      return page && canAddInside(page);
    })) return false;
    setDrag({ ids });
    return true;
  });
  const sectionEls = useRef(new Map<string, HTMLDivElement>());
  // Wait for the expanded rows to mount. Scroll only the sidebar, never the editor.
  useLayoutEffect(() => {
    const focus = focusRequest !== focusedRequest.current;
    if (!currentId && !focus) return;
    const frame = requestAnimationFrame(() => {
      const scroller = scrollRef.current;
      if (!scroller) return;
      let rows: Iterable<HTMLElement>;
      if (focus) {
        focusedRequest.current = focusRequest;
        // Prefer the page in its tree over duplicates in Favorites and Recents.
        const section = activeSection && sectionEls.current.get(activeSection);
        const current = 'a.lit-tree-item[aria-current="page"]';
        const treeRow = revealId && section?.querySelector<HTMLElement>(`a.lit-tree-item[data-id="${CSS.escape(revealId)}"]`);
        const row = treeRow || scroller.querySelector<HTMLElement>(current)
          || scroller.querySelector<HTMLElement>("a.lit-tree-item");
        if (!row) return asideRef.current?.querySelector<HTMLElement>(".lit-side-searchbox")?.focus();
        row.focus({ preventScroll: true });
        // A modified shortcut after a mouse click can leave :focus-visible off.
        // Keep the reveal outline until focus moves, even in that case.
        if (row.matches(":focus") && !row.hasAttribute("data-revealed")) {
          row.setAttribute("data-revealed", "");
          row.addEventListener("blur", () => row.removeAttribute("data-revealed"), { once: true });
        }
        rows = [row];
      } else {
        rows = scroller.querySelectorAll(".lit-tree-item.lit-active:not(.lit-recent-item)");
      }
      const bounds = scroller.getBoundingClientRect();
      let target: DOMRect | undefined;
      for (const row of rows) {
        const rect = row.getBoundingClientRect();
        if (rect.top >= bounds.top && rect.bottom <= bounds.bottom) return;
        if (!target || row.closest("[data-section]")?.getAttribute("data-section") === activeSection) target = rect;
      }
      // Leave room for the newly expanded children below the selected row.
      if (target) scroller.scrollTop += target.top - bounds.top - (bounds.height - target.height) / 2;
    });
    return () => cancelAnimationFrame(frame);
  }, [currentId, revealId, path, activeSection, focusRequest]);

  const [sectionDrag, setSectionDrag] = useState<{ id: SectionId; before?: string | null } | null>(null);

  // A reorder slides the sections from where they were (FLIP), instead of jumping.
  const flip = useRef<{ tops: Map<string, number>; at: number; focus?: string } | null>(null);
  const reorder = (id: SectionId, before: string | null, focus?: string) => {
    const previous = orderRef.current;
    const next = moveSection(previous, id, before);
    if (next.join() === previous.join()) return;
    const tops = new Map<string, number>();
    sectionEls.current.forEach((el, sid) => tops.set(sid, el.getBoundingClientRect().top));
    flip.current = { tops, at: performance.now(), focus };
    pageAction(null, () => saveUserSettings({ sidebarSections: next }), () => saveUserSettings({ sidebarSections: previous })).saved.catch(alertError);
  };
  useLayoutEffect(() => {
    const f = flip.current;
    if (!f) return;
    flip.current = null;
    // Moved from the keyboard: keep the focus on the moved section's menu button.
    if (f.focus) sectionEls.current.get(f.focus)?.querySelector<HTMLElement>(".lit-section-more")?.focus({ preventScroll: true });
    if (reducedMotion() || performance.now() - f.at > 1000) return;
    sectionEls.current.forEach((el, sid) => {
      const top = f.tops.get(sid);
      if (top === undefined || typeof el.animate !== "function") return;
      const dy = top - el.getBoundingClientRect().top;
      if (Math.abs(dy) < 1) return;
      el.animate([{ transform: `translateY(${dy}px)` }, { transform: "none" }], { duration: 200, easing: "cubic-bezier(0.2, 0, 0, 1)" });
    });
  }, [visibleKey]);

  /** Move up or down past the next section the user has (the "•••" menu). */
  const moveBy = (id: SectionId, dir: -1 | 1) => {
    const vis = visibleRef.current;
    const i = vis.indexOf(id);
    if (i < 0) return;
    if (dir < 0 && i > 0) reorder(id, vis[i - 1], id);
    if (dir > 0 && i < vis.length - 1) reorder(id, vis[i + 2] ?? null, id);
  };

  /**
   * Drag a section by its header (mouse or pen; on touch the "•••" menu moves it). A copy of the
   * header follows the pointer, a line shows where it will land, and the list scrolls near its
   * edges. Escape cancels.
   */
  const startSectionDrag = (id: SectionId, e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || e.pointerType === "touch") return;
    if ((e.target as HTMLElement).closest(".lit-icon-btn")) return;
    const head = e.currentTarget;
    const { pointerId } = e;
    const start = { x: e.clientX, y: e.clientY };
    const grab = head.getBoundingClientRect();
    let y = e.clientY;
    let started = false;
    let cancelled = false;
    let before: string | null | undefined;
    let ghost: HTMLDivElement | null = null;
    let raf = 0;
    /** Where a drop at height y puts the section: before that one, null for last, undefined when nothing would move. */
    const targetAt = (y: number) => {
      const vis = visibleRef.current;
      let b: string | null = null;
      for (const sid of vis) {
        const r = sectionEls.current.get(sid)?.getBoundingClientRect();
        if (r && y < r.top + r.height / 2) {
          b = sid;
          break;
        }
      }
      return moveSection(vis, id, b).join() === vis.join() ? undefined : b;
    };
    const update = () => {
      const b = targetAt(y);
      if (b === before) return;
      before = b;
      setSectionDrag({ id, before: b });
    };
    const autoScroll = () => {
      raf = requestAnimationFrame(autoScroll);
      const sc = scrollRef.current;
      if (!sc) return;
      const r = sc.getBoundingClientRect();
      const zone = 40;
      const d = y < r.top + zone ? y - (r.top + zone) : y > r.bottom - zone ? y - (r.bottom - zone) : 0;
      if (!d) return;
      const was = sc.scrollTop;
      // Up to 20 px a frame inside the edge zone, up to 40 past the edge (long lists).
      sc.scrollTop += Math.max(-40, Math.min(40, d / 2));
      if (sc.scrollTop !== was) update();
    };
    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId || cancelled) return;
      y = ev.clientY;
      if (!started) {
        if (Math.hypot(ev.clientX - start.x, ev.clientY - start.y) < 4) return;
        started = true;
        try {
          head.setPointerCapture(pointerId);
        } catch {}
        ghost = document.createElement("div");
        ghost.className = "lit-section-ghost";
        ghost.textContent = SECTION_TITLES[id];
        ghost.style.width = `${grab.width}px`;
        document.body.appendChild(ghost);
        document.body.classList.add("lit-dragging-section");
        raf = requestAnimationFrame(autoScroll);
        setSectionDrag({ id });
      }
      ghost!.style.transform = `translate(${grab.left + ev.clientX - start.x}px, ${grab.top + ev.clientY - start.y}px)`;
      update();
    };
    const stopDragging = () => {
      cancelAnimationFrame(raf);
      ghost?.remove();
      ghost = null;
      document.body.classList.remove("lit-dragging-section");
      setSectionDrag(null);
    };
    const finish = (drop: boolean) => {
      window.removeEventListener("pointermove", onMove, true);
      window.removeEventListener("pointerup", onUp, true);
      window.removeEventListener("pointercancel", onCancel, true);
      window.removeEventListener("keydown", onKey, true);
      if (!started) return;
      if (!cancelled) stopDragging();
      // The click that ends the drag must not also fold the section.
      const swallow = (ev: Event) => {
        ev.stopPropagation();
        ev.preventDefault();
      };
      window.addEventListener("click", swallow, { capture: true, once: true });
      setTimeout(() => window.removeEventListener("click", swallow, true), 0);
      if (drop && !cancelled && before !== undefined) reorder(id, before);
    };
    const onUp = (ev: PointerEvent) => ev.pointerId === pointerId && finish(true);
    const onCancel = (ev: PointerEvent) => ev.pointerId === pointerId && finish(false);
    // Escape drops nothing; the release that follows still must not fold the section.
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape") return;
      if (!started) return finish(false);
      ev.preventDefault();
      ev.stopPropagation();
      if (!cancelled) stopDragging();
      cancelled = true;
    };
    window.addEventListener("pointermove", onMove, true);
    window.addEventListener("pointerup", onUp, true);
    window.addEventListener("pointercancel", onCancel, true);
    window.addEventListener("keydown", onKey, true);
  };

  // Server events. Settings changed elsewhere: reload them. The recent list is asked for again at
  // most once per burst of events (a 1,000-row import is one request, not 1,000): when the user
  // opened a page in another tab or device, or pages came, went or changed access. Renames and
  // trashing already show from the tree, and this tab's own visits from the navigation itself.
  useEffect(() => {
    let timer = 0;
    const refreshSoon = (ms: number) => {
      clearTimeout(timer);
      timer = window.setTimeout(() => queryClient.invalidateQueries({ queryKey: RECENTS_KEY }), ms);
    };
    const on = (e: Event) => {
      const msg = (e as CustomEvent<EventMessage>).detail;
      if (msg.type === "settings") settingsChanged();
      else if (msg.type === "recent") {
        // Already on top here (this tab's own visit, or a reload of the open page): nothing to do.
        if (msg.id !== queryClient.getQueryData<RecentItem[]>(RECENTS_KEY)?.[0]?.id) refreshSoon(300);
      } else if (msg.type === "access" || (msg.type === "tree" && (!msg.workspaceId || msg.workspaceId === currentWorkspaceId()))) {
        refreshSoon(1000);
      }
    };
    window.addEventListener("literacy:event", on);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("literacy:event", on);
    };
  }, []);

  if (!data) return null;
  const firstName = data.user.name.split(" ")[0];
  const renderSection = (id: SectionId, i: number) => {
    const last = i === visible.length - 1;
    const order: SectionOrder = {
      canMoveUp: i > 0,
      canMoveDown: !last,
      onMove: (dir) => moveBy(id, dir),
      onPointerDown: (e) => startSectionDrag(id, e),
      dragging: sectionDrag?.id === id,
      dropAt:
        sectionDrag?.before === undefined ? undefined : sectionDrag.before === id ? "before" : sectionDrag.before === null && last ? "after" : undefined,
      register: (el) => {
        if (el) sectionEls.current.set(id, el);
        else sectionEls.current.delete(id);
      },
    };
    const title = SECTION_TITLES[id];
    switch (id) {
      case "favorites":
        return (
          <Section key={id} id={id} title={title} order={order} drop={favoritesDrop} empty={!data.favorites.length} onCollapse={collapseBranches(data.favorites, "fav:")} options={opts(id)}>
            {limit(id, data.favorites, (f) => {
              const n = byId.get(f.id);
              const key = `fav:${f.id}`;
              const drop = favDrop?.id === f.id ? (favDrop.after ? "after" : "before") : undefined;
              // Favorites open like the tree (their sub-pages below them), independently of it.
              return n ? (
                <TreeItem
                  key={f.id}
                  node={n}
                  depth={0}
                  favoriteDrag={favoriteDrag(f.id)}
                  drop={drop}
                  selected={selection.isSelected(f.id, id)}
                  active={f.id === currentId}
                  open={expanded.has(key)}
                  onOpen={() => openFromSidebar(n.id, key)}
                  onToggle={recursive => toggle(n.id, recursive, "fav:")}
                  onAdd={!n.locked && canAddInside(n) ? () => addPage(n.id) : undefined}
                >
                  {expanded.has(key) && renderChildren(n, 0, id, "fav:")}
                </TreeItem>
              ) : (
                <FlatItem key={f.id} selected={selection.isSelected(f.id, id)} page={f} active={f.id === currentId} favoriteDrag={favoriteDrag(f.id)} className={drop ? `lit-drop-${drop}` : ""} />
              );
            })}
          </Section>
        );
      case "shared":
        return (
          <Section key={id} id={id} title={title} order={order} options={opts(id)} onCollapse={collapseBranches(sharedWithMe)} reveal={activeSection === id ? revealKey : null}>
            {limit(id, sortList(id, sharedWithMe), (n) => renderNodes([n], 0, id))}
          </Section>
        );
      case "private":
      case "workspace": {
        const isPrivate = id === "private";
        const list = isPrivate ? priv : shared;
        return (
          <Section
            key={id}
            id={id}
            title={title}
            order={order}
            reveal={activeSection === id ? revealKey : null}
            onAdd={canCreate ? () => addPage(null, isPrivate) : undefined}
            onCollapse={collapseBranches(list)}
            drop={sectionDrop(id)}
            options={opts(id)}
          >
            {limit(id, sortList(id, list), (n) => renderNodes([n], 0, id))}
            {canCreate && list.length === 0 && (
              <button className="lit-tree-add" onClick={() => addPage(null, isPrivate)}>
                <I.Plus size={14} /> New page
              </button>
            )}
          </Section>
        );
      }
      case "recents":
        return (
          <Section key={id} id={id} title={title} order={order} onViewAll={onSearch}
            reveal={!activeSection && currentId && focusRequest ? String(focusRequest) : null}>
            {recents.map((r) => (
              <FlatItem key={r.id} selected={selection.isSelected(r.id, id)} page={r} onOpen={() => openFromSidebar(r.id)} active={r.id === currentId} className="lit-recent-item" />
            ))}
            <button className="lit-tree-add" onClick={onSearch}>
              <I.Dots size={14} /> View all
            </button>
          </Section>
        );
    }
  };

  /** A section's list in its chosen order: as arranged (Manual) or last edited first. */
  function sortList<T extends TreeNode>(id: SectionId, list: T[]): T[] {
    if (sectionOpts[id]?.sort !== "edited") return list;
    return [...list].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  }
  /** The first N items of a section (its "Show" choice), then a "More" row that shows the rest. */
  function limit<T extends { id: string }>(id: SectionId, list: T[], render: (item: T) => React.ReactNode) {
    const n = sectionOpts[id]?.show ?? 0;
    // The open page always shows, even past the limit.
    const cut = n > 0 && list.length > n && !showAll.has(id);
    const items = cut ? list.filter((x, i) => i < n || x.id === currentId || (id === activeSection && x.id === root?.id)) : list;
    return (
      <>
        {items.map(render)}
        {cut && (
          <button className="lit-tree-add lit-section-more-row" onClick={() => setShowAll((s) => new Set(s).add(id))}>
            <I.Dots size={14} /> More
          </button>
        )}
      </>
    );
  }
  const opts = (id: SectionId): SectionOptionsProps => ({
    sortable: id !== "favorites",
    value: sectionOpts[id] ?? {},
    onChange: (v) => {
      const next = { ...sectionOpts, [id]: { ...sectionOpts[id], ...v } };
      setSectionOpts(next);
      localStorage.setItem(SECTION_OPTS_KEY, JSON.stringify(next));
      setShowAll((s) => {
        const n = new Set(s);
        n.delete(id);
        return n;
      });
    },
  });

  const hasFullAccess = (ids: string[]) => ids.every(id => byId.get(id)?.level === "full");
  const favoriteIds = new Set(data.favorites.map(f => f.id));
  const allFavorites = selection.ids.every(id => favoriteIds.has(id));
  const fullSelection = hasFullAccess(selection.ids);
  const runGroup = (action: "favorite" | "trash" | "duplicate", ids: string[], on?: boolean) => {
    selection.clear();
    actOnPages(action, ids, { on }).then(() => {
      if (action === "duplicate") toast("Pages duplicated");
    }).catch(alertError);
  };

  // Dropping a page on Favorites adds it there; on Trash moves it to Trash.
  const favoritesDrop = {
    over: drag?.section === "favorites",
    onDragOver: () => {
      if (!dragRef.current) return false;
      setDrag((d) => (d && d.section !== "favorites" ? { ...d, target: undefined, pos: undefined, section: "favorites" } : d));
      return true;
    },
    onDragLeave: () => setDrag((d) => (d && d.section === "favorites" ? { ...d, section: undefined } : d)),
    onDrop: () => {
      const d = dragRef.current;
      setDrag(null);
      if (!d) return;
      if (d.ids.length > 1) return runGroup("favorite", d.ids, true);
      if (!data.favorites.some(f => f.id === d.ids[0])) toggleFavorite(d.ids[0], false).catch(alertError);
    },
  };
  const trashDrop = {
    onDragOver: (e: React.DragEvent) => {
      const d = dragRef.current;
      if (!d || !hasFullAccess(d.ids)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      setDrag((d) => (d && d.section !== "trash" ? { ...d, target: undefined, pos: undefined, section: "trash" } : d));
    },
    onDragLeave: () => setDrag((d) => (d && d.section === "trash" ? { ...d, section: undefined } : d)),
    onDrop: (e: React.DragEvent) => {
      const d = dragRef.current;
      setDrag(null);
      if (!d || !hasFullAccess(d.ids)) return;
      e.preventDefault();
      if (d.ids.length > 1) return runGroup("trash", d.ids);
      trashPage({ id: d.ids[0] }).catch(alertError);
    },
  };

  const sectionDrop = (key: "private" | "workspace") => ({
    over: drag?.section === key,
    /** False when no sidebar row is being dragged (the drop isn't ours). */
    onDragOver: () => {
      const d = dragRef.current;
      if (!d || !canMoveTo(d.ids, null, key)) return false;
      setDrag((d) => (d && d.section !== key ? { ...d, target: undefined, pos: undefined, section: key } : d));
      return true;
    },
    onDragLeave: () => setDrag((d) => (d && d.section === key ? { ...d, section: undefined } : d)),
    onDrop: () => dropOnSection(key === "private"),
  });

  return (
    <>
      {!open && <div className="lit-sidebar-peek-zone" onMouseEnter={() => setPeekTop(sidebarPeekTop())} />}
      <aside
        ref={asideRef}
        className={`lit-sidebar ${peek ? "lit-sidebar-peeking" : ""}`}
        style={{ width: open ? width : 0, top: peek ? peekTop : undefined }}
        aria-hidden={!open && !peek}
        inert={!open && !peek}
        onKeyDown={e => {
          selection.onKeyDown(e);
          if (e.defaultPrevented) return;
          navigateRows(e);
          // The editor handles Escape on window and restores the selection.
          // During loading, on read-only pages and in databases it may be absent.
          const row = e.target as HTMLElement;
          if (e.key === "Escape" && revealPage && row.matches("a.lit-tree-item")) {
            requestAnimationFrame(() => {
              if (document.activeElement !== row) return;
              document.querySelector<HTMLElement>(".lit-main textarea.lit-title")?.focus({ preventScroll: true });
              setRevealPage(null);
            });
          }
        }}
        onBlur={e => {
          if (!e.currentTarget.contains(e.relatedTarget)) setRevealPage(null);
        }}
        onContextMenu={(e) => {
          const target = e.target as Element;
          // Popovers and dialogs can bubble through the React tree from portals.
          if (e.shiftKey || e.defaultPrevented || !e.currentTarget.contains(target) ||
              target.closest("input, textarea, select, [contenteditable]")) return;
          e.preventDefault();
          e.stopPropagation();
          const workspace = target.closest(".lit-workspace");
          if (workspace) return account.open({ currentTarget: workspace });
          setContext({
            anchor: { x: e.clientX, y: e.clientY },
            button: target.closest<HTMLButtonElement>("button.lit-side-btn"),
          });
        }}
        onMouseLeave={() => {
          // Menus opened from the peeking sidebar live outside it; keep it while one is open.
          if (!open && !document.querySelector(".lit-popover, .lit-modal-backdrop")) setPeekTop(null);
        }}
      >
        <div className="lit-sidebar-inner" ref={innerRef} style={{ width }}>
          <div className="lit-sidebar-top">
            {(open || isPhone()) && <SidebarToggle open toggle={onClose} />}
            {isPhone() && isMobileApp() && <HistoryButtons />}
            {peek && (
              <button className="lit-icon-btn" aria-label="Keep sidebar open" title={`Keep sidebar open ${hintOf(workspaceKeys.sidebar)}`} onClick={onOpen}>
                <I.SidebarToggle size={22} />
              </button>
            )}
            <button
              ref={customizeButton}
              className="lit-icon-btn lit-sidebar-customize"
              aria-label="Customize sidebar"
              title="Customize sidebar"
              aria-haspopup="menu"
              aria-expanded={!!customize.anchor}
              onClick={customize.anchor ? customize.close : customize.open}
            >
              <I.Sliders size={18} />
            </button>
            {canCreate && (
              <button
                className="lit-icon-btn lit-sidebar-compose"
                title="New private page"
                aria-label="New private page"
                onClick={() => addPage(null, true)}
              >
                <I.Edit />
              </button>
            )}
          </div>

          <div className="lit-sidebar-actions">
            <button className="lit-side-searchbox" onClick={onSearch} title={`Search and quickly jump to a page ${hintOf(workspaceKeys.search[0])}`}>
              <I.Search size={17} />
              <span>Search</span>
              <kbd aria-hidden="true">{hintOf(workspaceKeys.search[0])}</kbd>
            </button>
            {!onDevice && <InboxButton onOpen={isPhone() ? onClose : undefined} onBack={isPhone() ? onOpen : undefined} />}
          </div>

          <div className="lit-sidebar-scroll" ref={scrollRef} {...selection.events}>
            <span className="lit-sr-only" role="status">{selection.ids.length ? `${selection.ids.length} selected` : ""}</span>
            {visible.map(renderSection)}

            {canCreate && <SideButton icon={<I.Template />} label="Templates" onClick={templates.open} active={!!templates.anchor} />}
          </div>
          {!onDevice && <PushPromptCard />}
          <div className="lit-sidebar-bottom">
            <button className="lit-workspace" aria-expanded={!!account.anchor}
              onClick={account.anchor ? account.close : account.open}
              title={(data.workspaces?.length ?? 0) > 1 ? "Switch workspace or manage account" : "Workspace and account"}>
              <WorkspaceIcon name={data.workspace?.name ?? firstName} icon={data.workspace?.icon} size="sm" className="lit-workspace-avatar" />
              <span className="lit-workspace-name">{data.workspace?.name ?? `${firstName}'s Literacy`}</span>
              <I.ChevronDown size={12} />
            </button>
            <UpdateBadge />
            <SideButton icon={<I.Settings size={18} />} label="Settings" iconOnly hint={hintOf(workspaceKeys.settings)} onClick={openSettings} />
            <SideButton
              icon={<I.Trash />}
              label="Trash"
              iconOnly
              onClick={trash.open}
              active={!!trash.anchor}
              className={drag?.section === "trash" ? "lit-drop-target" : ""}
              drop={trashDrop}
            />
          </div>
        </div>
        {open && (
          <div
            className="lit-sidebar-resizer"
            onPointerDown={startResize}
            // Keeps the focus (and any text selection) where it was, like before.
            onMouseDown={(e) => e.preventDefault()}
            title={`Drag to resize\nClick to close`}
          />
        )}
      </aside>
      {privateMove.dialog}

      {selection.menu && (
        <SelectedPagesMenu
          {...selection.menu}
          count={selection.ids.length}
          allFavorites={allFavorites}
          onFavorite={() => runGroup("favorite", selection.ids, !allFavorites)}
          onClose={selection.closeMenu}
          onMove={fullSelection ? selection.move : undefined}
          onTrash={fullSelection ? () => runGroup("trash", selection.ids) : undefined}
          onDuplicate={canDuplicatePages(data, selection.ids)
            ? () => runGroup("duplicate", selection.ids) : undefined}
        />
      )}
      {selection.moving && <MovePageDialog pageId={selection.ids} onClose={selection.clear} />}
      {context && (
        <SidebarMenu
          anchor={context.anchor}
          button={context.button}
          onClose={() => setContext(null)}
          onCustomize={() => {
            if (customizeButton.current) customize.open({ currentTarget: customizeButton.current });
          }}
          onCollapse={collapseAll}
          pinned={open}
          onToggle={open ? onClose : onOpen}
        />
      )}
      {customize.anchor && (
        <Popover anchor={customize.anchor} onClose={customize.close} toggleOnAnchorClick width={215}>
          <div role="menu" aria-label="Customize sidebar">
            <div className="lit-menu-label-row">Customize sidebar</div>
            {order.filter((id): id is SectionId => SECTIONS.includes(id as SectionId) && !(guest && (id === "private" || id === "workspace"))).map((id, index) => (
              <button
                key={id}
                autoFocus={index === 0}
                role="menuitemcheckbox"
                aria-checked={!hidden.includes(id)}
                className="lit-menu-item"
                onClick={() => customizeSection(id)}
              >
                <span className="lit-menu-label">{SECTION_TITLES[id]}</span>
                {!hidden.includes(id) && <Check />}
              </button>
            ))}
          </div>
        </Popover>
      )}
      {trash.anchor && (
        <Popover anchor={trash.anchor} onClose={trash.close} placement="right-start" width={420}>
          <TrashPanel onClose={trash.close} />
        </Popover>
      )}
      {templates.anchor && (
        <Popover anchor={templates.anchor} onClose={templates.close} placement="right-start" width={340}>
          <TemplatesPanel onClose={templates.close} />
        </Popover>
      )}
      {account.anchor && (
        <WorkspaceMenu anchor={account.anchor} onClose={account.close} onDialog={setWsDialog}>
          <ThemeChooser />
          <DesktopDownloadItem onClose={account.close} />
          {!onDevice && (
            <MenuItem
              icon={
                <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round">
                  <path d="M6 2v3M10 2v3M4.5 5h7v2.5a3.5 3.5 0 0 1-7 0V5ZM8 11v3" />
                </svg>
              }
              label="AI agents"
              onClick={() => {
                account.close();
                setWsDialog({ kind: "settings", tab: "connections" });
              }}
            />
          )}
          {onSupport && <MenuItem icon={<I.Help />} label="Support and questions" onClick={() => {
            account.close();
            onSupport();
          }} />}
          {!autoLogin && (
            <>
              <MenuDivider />
              <MenuItem icon={<I.Logout />} label="Log out" onClick={logout} />
            </>
          )}
        </WorkspaceMenu>
      )}
      {wsDialog && <WorkspaceDialog dialog={wsDialog} onClose={() => setWsDialog(null)} />}
    </>
  );
}

function SidebarMenu({ anchor, button, onClose, onCustomize, onCollapse, pinned, onToggle }: {
  anchor: Anchor;
  button: HTMLButtonElement | null;
  onClose: () => void;
  onCustomize: () => void;
  onCollapse: () => void;
  pinned: boolean;
  onToggle: () => void;
}) {
  const run = (action: () => void) => () => {
    onClose();
    action();
  };
  // Reuse the clicked shortcut so panels such as Inbox and Trash keep their normal anchor.
  const label = button?.querySelector(".lit-side-label")?.textContent;
  return (
    <Popover anchor={anchor} onClose={onClose} width={225} focusMenu>
      <div role="menu" aria-label="Sidebar actions">
        {button && label && <>
          <MenuItem label={`Open ${label}`} onClick={run(() => button.click())} />
          <MenuDivider />
        </>}
        <MenuItem icon={<I.Sliders />} label="Customize sidebar" onClick={run(onCustomize)} />
        <MenuItem icon={<I.Collapse />} label="Collapse all" onClick={run(onCollapse)} />
        <MenuItem icon={<I.SidebarToggle />} label={pinned ? "Close sidebar" : "Keep sidebar open"}
          hint={hintOf(workspaceKeys.sidebar)} onClick={run(onToggle)} />
      </div>
    </Popover>
  );
}

function alertError(e: unknown) {
  window.dispatchEvent(new CustomEvent("literacy:toast", { detail: { message: (e as Error).message } }));
}

function ThemeChooser() {
  const [pref, setPref] = useState(getThemePref());
  const set = (p: typeof pref) => {
    setThemePref(p);
    setPref(p);
  };
  return (
    <label className="lit-theme-row">
      <I.Sun />
      <span>Appearance</span>
      <select className="lit-select" value={pref} onChange={(e) => set(e.target.value as typeof pref)}>
        <option value="system">Use system setting</option>
        <option value="light">Light</option>
        <option value="dark">Dark</option>
      </select>
    </label>
  );
}

function SideButton({
  icon,
  label,
  iconOnly,
  hint,
  onClick,
  active,
  className = "",
  drop,
}: {
  icon: React.ReactNode;
  label: string;
  iconOnly?: boolean;
  hint?: string;
  onClick: (e: React.MouseEvent<HTMLElement>) => void;
  active?: boolean;
  className?: string;
  drop?: { onDragOver: (e: React.DragEvent) => void; onDragLeave: () => void; onDrop: (e: React.DragEvent) => void };
}) {
  return (
    <button
      className={`lit-side-btn ${active ? "lit-active" : ""} ${className}`}
      aria-label={iconOnly ? label : undefined}
      title={iconOnly ? (hint ? `${label} ${hint}` : label) : undefined}
      onClick={onClick}
      onDragOver={drop?.onDragOver}
      onDragLeave={drop?.onDragLeave}
      onDrop={drop?.onDrop}
    >
      <span className="lit-side-icon">{icon}</span>
      <span className="lit-side-label">{label}</span>
      {!iconOnly && hint && <span className="lit-side-hint">{hint}</span>}
    </button>
  );
}

type SectionOrder = {
  canMoveUp: boolean;
  canMoveDown: boolean;
  onMove: (dir: -1 | 1) => void;
  onPointerDown: (e: React.PointerEvent<HTMLDivElement>) => void;
  /** This section is being dragged. */
  dragging: boolean;
  /** The dragged section would land just above ("before") or below ("after") this one. */
  dropAt?: "before" | "after";
  register: (el: HTMLDivElement | null) => void;
};

type SectionOpts = { sort?: "manual" | "edited"; show?: number };
type SectionOptionsProps = { sortable: boolean; value: SectionOpts; onChange: (v: SectionOpts) => void };
const SECTION_OPTS_KEY = "lit:section-opts";
function loadSectionOpts(): Record<string, SectionOpts> {
  try {
    return JSON.parse(localStorage.getItem(SECTION_OPTS_KEY) ?? "{}") ?? {};
  } catch {
    return {};
  }
}

function Section({
  reveal,
  title,
  id,
  children,
  empty,
  onAdd,
  onCollapse,
  onViewAll,
  drop,
  order,
  options,
}: {
  reveal?: string | null;
  title: string;
  id: string;
  children: React.ReactNode;
  empty?: boolean;
  onAdd?: () => void;
  onCollapse?: () => void;
  onViewAll?: () => void;
  drop?: { over: boolean; onDragOver: () => boolean; onDragLeave: () => void; onDrop: () => void };
  order?: SectionOrder;
  /** Sort and Show in the ••• menu. */
  options?: SectionOptionsProps;
}) {
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem(`lit:section:${title}`) === "1");
  const [anchor, setAnchor] = useState<Anchor | null>(null);
  const toggle = () => {
    localStorage.setItem(`lit:section:${title}`, collapsed ? "0" : "1");
    setCollapsed(!collapsed);
  };
  useLayoutEffect(() => {
    if (reveal && collapsed) toggle();
  }, [reveal]);
  const collapseLabel = collapsed ? `Expand ${title}` : id === "recents" ? `Collapse ${title}` : `Collapse all in ${title}`;
  const movable = !!order && (order.canMoveUp || order.canMoveDown);
  const dropEvents = drop && {
    onDragOver(e: DragEvent) {
      if (drop.onDragOver()) e.preventDefault();
    },
    onDragLeave: drop.onDragLeave,
    onDrop(e: DragEvent) {
      e.preventDefault();
      drop.onDrop();
    },
  };
  return (
    <div
      ref={order?.register}
      className={`lit-section ${order?.dragging ? "lit-section-dragging" : ""} ${order?.dropAt ? `lit-section-drop-${order.dropAt}` : ""}`}
      data-section={id}
      onContextMenu={(e) => {
        if (e.shiftKey || e.defaultPrevented || !e.currentTarget.contains(e.target as Node)) return;
        e.preventDefault();
        e.stopPropagation();
        setAnchor({ x: e.clientX, y: e.clientY });
      }}
    >
      <div
        className={`lit-section-head ${drop?.over ? "lit-drop-target" : ""} ${anchor ? "lit-hover" : ""}`}
        onPointerDown={order?.onPointerDown}
        {...dropEvents}
      >
        <button
          className="lit-section-title"
          aria-expanded={!collapsed}
          onClick={toggle}
        >
          {title}
        </button>
        {(movable || options) && (
          <button
            className="lit-icon-btn lit-section-more"
            title={`${title} section options`}
            aria-label={`${title} section options`}
            aria-haspopup="menu"
            aria-expanded={!!anchor}
            onClick={e => setAnchor(anchor ? null : e.currentTarget)}
          >
            <I.Dots size={14} />
          </button>
        )}
        {onAdd && (
          <button className="lit-icon-btn lit-section-add" title={`Add a page`} onClick={onAdd}>
            <I.Plus size={14} />
          </button>
        )}
        <button
          className="lit-icon-btn lit-section-collapse"
          title={collapseLabel}
          aria-label={collapseLabel}
          disabled={!collapsed && id !== "recents" && !onCollapse}
          onClick={collapsed || id === "recents" ? toggle : onCollapse}
        >
          {/* On a phone the inward arrows are too small to read and look like an X. */}
          {isPhone() ? (collapsed ? <I.Chevron size={18} /> : <I.ChevronDown size={18} />) : <I.Collapse expand={collapsed} />}
        </button>
      </div>
      {!collapsed && (empty ? <div className="lit-tree-empty" {...dropEvents}>{id === "favorites" ? "Star a page to keep it here" : "No pages inside"}</div> : children)}
      {anchor && (
        <SectionMenu
          anchor={anchor}
          onClose={() => setAnchor(null)}
          context={anchor instanceof HTMLElement ? undefined : { collapsed, toggle, onAdd, onViewAll }}
          onCollapse={collapsed ? undefined : onCollapse}
          canMoveUp={!!order?.canMoveUp}
          canMoveDown={!!order?.canMoveDown}
          options={options}
          onMove={(dir) => {
            setAnchor(null);
            order?.onMove(dir);
          }}
        />
      )}
    </div>
  );
}

const SHOW_CHOICES = [5, 10, 15, 20, 0];

/**
 * A section's ••• menu: Sort (Manual, Last edited) and Show (how many items), then
 * Move up / Move down (also the way to reorder sections by keyboard or touch).
 */
function SectionMenu({
  anchor,
  context,
  onCollapse,
  onClose,
  canMoveUp,
  canMoveDown,
  onMove,
  options,
}: {
  anchor: Anchor;
  context?: { collapsed: boolean; toggle: () => void; onAdd?: () => void; onViewAll?: () => void };
  onCollapse?: () => void;
  onClose: () => void;
  canMoveUp: boolean;
  canMoveDown: boolean;
  onMove: (dir: -1 | 1) => void;
  options?: SectionOptionsProps;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const sub = useSubmenu();
  const opened = sub.anchor?.dataset.sub;
  // Start on the first option so a keyboard user can move a section immediately.
  useEffect(() => {
    ref.current?.querySelector<HTMLElement>(".lit-menu-item")?.focus({ preventScroll: true });
  }, []);
  const v = options?.value ?? {};
  const subItem = (kind: "sort" | "show", label: string, value: string) => (
    <button
      className={`lit-menu-item ${opened === kind ? "lit-active" : ""}`}
      data-sub={kind}
      {...sub.trigger}
      aria-expanded={opened === kind}
    >
      <span className="lit-menu-icon">{kind === "sort" ? <SortIcon /> : <ListIcon />}</span>
      <span className="lit-menu-label">{label}</span>
      <span className="lit-menu-hint">{value}</span>
      <I.Chevron size={12} />
    </button>
  );
  const showLabel = (n: number) => (n ? `${n} items` : "All");
  return (
    <Popover anchor={anchor} onClose={onClose} toggleOnAnchorClick placement="bottom-start" width={220}>
      <div ref={ref} role="menu" aria-label="Section options">
        {context && <>
          {context.onAdd && <MenuItem icon={<I.Plus />} label="Add a page" onClick={() => { onClose(); context.onAdd?.(); }} />}
          {context.onViewAll && <MenuItem icon={<I.Search />} label="View all" onClick={() => { onClose(); context.onViewAll?.(); }} />}
          <MenuItem label={context.collapsed ? "Expand section" : "Collapse section"} onClick={() => { onClose(); context.toggle(); }} />
          {(options || canMoveUp || canMoveDown) && <MenuDivider />}
        </>}
        {options?.sortable && subItem("sort", "Sort", v.sort === "edited" ? "Last edited" : "Manual")}
        {options && subItem("show", "Show", showLabel(v.show ?? 0))}
        {onCollapse && <MenuItem icon={<I.Collapse />} label="Collapse all" onClick={() => { onClose(); onCollapse(); }} />}
        {options && (canMoveUp || canMoveDown) && <MenuDivider />}
        {canMoveUp && <MenuItem icon={<ArrowIcon up />} label="Move up" onClick={() => onMove(-1)} />}
        {canMoveDown && <MenuItem icon={<ArrowIcon />} label="Move down" onClick={() => onMove(1)} />}
      </div>
      {sub.anchor && options && (
        <Popover anchor={sub.anchor} onClose={sub.close} placement="right-start" width={180}>
          <div {...sub.panel} role="menu" aria-label={opened === "sort" ? "Sort" : "Show"}>
            {opened === "sort"
              ? (["manual", "edited"] as const).map((k) => (
                  <MenuItem
                    key={k}
                    label={k === "manual" ? "Manual" : "Last edited"}
                    hint={(v.sort ?? "manual") === k ? <Check /> : undefined}
                    onClick={() => {
                      options.onChange({ sort: k });
                      onClose();
                    }}
                  />
                ))
              : SHOW_CHOICES.map((n) => (
                  <MenuItem
                    key={n}
                    label={showLabel(n)}
                    hint={(v.show ?? 0) === n ? <Check /> : undefined}
                    onClick={() => {
                      options.onChange({ show: n });
                      onClose();
                    }}
                  />
                ))}
          </div>
        </Popover>
      )}
    </Popover>
  );
}

function SortIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
      <path d="M6 4v12M3 13l3 3 3-3M14 16V4M11 7l3-3 3 3" />
    </svg>
  );
}

function ListIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round">
      <path d="M7 5h10M7 10h10M7 15h10M3.5 5h.01M3.5 10h.01M3.5 15h.01" />
    </svg>
  );
}

function ArrowIcon({ up }: { up?: boolean }) {
  return (
    <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      <path d={up ? "M10 15.5v-11M5.5 9 10 4.5 14.5 9" : "M10 4.5v11M5.5 11 10 15.5 14.5 11"} />
    </svg>
  );
}

// Move focus without opening pages. Use the visible order, since a page may
// appear in several sections and Favorites has its own expansion state.
function navigateRows(e: React.KeyboardEvent<HTMLElement>) {
  const row = e.target as HTMLElement;
  if (e.defaultPrevented || !row.matches("a.lit-tree-item") || !e.currentTarget.contains(row)) return;
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) {
    e.preventDefault();
    row.querySelector<HTMLButtonElement>(".lit-tree-actions button")?.click();
    return;
  }
  if (e.shiftKey || !["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight"].includes(e.key)) return;
  e.preventDefault();
  const rows = [...e.currentTarget.querySelectorAll<HTMLElement>("a.lit-tree-item")];
  const index = rows.indexOf(row);
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    rows[index + (e.key === "ArrowDown" ? 1 : -1)]?.focus();
    return;
  }
  const right = e.key === "ArrowRight";
  const expanded = row.getAttribute("aria-expanded");
  if (expanded !== null && right !== (expanded === "true")) {
    row.querySelector<HTMLElement>(".lit-tree-toggle")?.click();
    return;
  }
  const depth = Number(row.dataset.depth ?? 0);
  if (right && Number(rows[index + 1]?.dataset.depth) > depth) rows[index + 1].focus();
  if (!right && depth > 0) rows.slice(0, index).reverse().find(r => Number(r.dataset.depth) < depth)?.focus();
}

/** The page menu of a row, opened from its ••• button (under it) or by right-click (at the pointer). */
function useRowMenu() {
  const [menu, setMenu] = useState<{ anchor: Anchor; row: HTMLElement | null } | null>(null);
  return {
    menu,
    fromButton: (e: React.MouseEvent<HTMLElement>) => {
      e.preventDefault();
      e.stopPropagation();
      setMenu({ anchor: e.currentTarget, row: e.currentTarget.closest<HTMLElement>(".lit-tree-item") });
    },
    fromContext: (e: React.MouseEvent<HTMLElement>) => {
      if (e.shiftKey) return;
      e.preventDefault();
      e.stopPropagation();
      setMenu({ anchor: { x: e.clientX, y: e.clientY }, row: e.currentTarget.closest<HTMLElement>(".lit-tree-item") });
    },
    close: () => {
      if (document.activeElement?.closest(".lit-page-menu")) menu?.row?.focus({ preventScroll: true });
      setMenu(null);
    },
  };
}

/** A click inside a row's own buttons: neither follows the row's link nor reaches the row. */
const stopLink = (e: React.MouseEvent) => {
  e.preventDefault();
  e.stopPropagation();
};

/** A flat row (Recents, and Favorites that aren't in the tree): a link with the page menu. */
function FlatItem({ page, onOpen, active, selected, className = "", favoriteDrag }: { page: RecentItem; selected: boolean; onOpen?: () => void; active: boolean; className?: string; favoriteDrag?: React.HTMLAttributes<HTMLAnchorElement> }) {
  const m = useRowMenu();
  return (
    <>
      <a
        {...pageLink(page.id, onOpen)}
        aria-current={active ? "page" : undefined}
        aria-description={selected ? "Selected" : undefined}
        data-recent-id={className.includes("lit-recent-item") ? page.id : undefined}
        data-fav-id={className.includes("lit-recent-item") ? undefined : page.id}
        draggable
        onDragStart={e => startPageDrag(e.dataTransfer, page.id, e.currentTarget)}
        {...favoriteDrag}
        className={`lit-tree-item ${selected ? "lit-multi-selected" : ""} lit-flat-item ${className} ${active ? "lit-active" : ""} ${m.menu ? "lit-hover" : ""}`}
        onContextMenu={m.fromContext}
      >
        <span className="lit-tree-icon">
          <PageIcon icon={page.icon} kind={page.kind} size={page.icon ? 18 : 16} />
        </span>
        <span className="lit-tree-title" dir="auto">{page.title || (page.kind === "database" ? "Untitled database" : "Untitled")}</span>
        <span className="lit-tree-actions" onClick={stopLink}>
          <button className="lit-icon-btn" title="More page actions" onClick={m.fromButton}>
            <I.Dots size={14} />
          </button>
        </span>
      </a>
      {m.menu && <PageMenu pageId={page.id} anchor={m.menu.anchor} row={m.menu.row} onClose={m.close} placement="bottom-start" />}
    </>
  );
}

/** How long a dragged page rests on a collapsed row before it opens. */
const DRAG_EXPAND_MS = 700;

function TreeItem({
  node,
  depth,
  selected,
  active,
  open,
  onOpen,
  onToggle,
  onAdd,
  drop,
  onDragStart,
  onDragOver,
  onDrop,
  onDragEnd,
  favoriteDrag,
  children,
}: {
  node: TreeNode;
  depth: number;
  selected: boolean;
  active: boolean;
  open: boolean;
  onOpen: () => void;
  onToggle: (recursive?: boolean) => void;
  /** Missing when the user can't add pages inside (no edit access). */
  onAdd?: () => void;
  drop?: DropPos;
  /** Only movable pages start a tree reorder. Any visible page can supply a reference. */
  onDragStart?: () => void;
  onDragOver?: (pos?: DropPos) => boolean;
  onDrop?: (pos: DropPos) => void;
  onDragEnd?: () => void;
  /** A top row of Favorites. */
  favoriteDrag?: React.HTMLAttributes<HTMLAnchorElement>;
  children?: React.ReactNode;
}) {
  const favorite = !!favoriteDrag;
  const m = useRowMenu();
  const expandTimer = useRef(0);
  const openRef = useRef(open);
  openRef.current = open;
  const position = (e: DragEvent<HTMLAnchorElement>): DropPos => {
    const r = e.currentTarget.getBoundingClientRect();
    const y = (e.clientY - r.top) / r.height;
    return y < 0.25 ? "before" : y > 0.75 ? "after" : "inside";
  };
  const over = (e: DragEvent<HTMLAnchorElement>) => {
    const pos = position(e);
    if (!onDragOver?.(pos)) return clearExpand();
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    // Resting on a collapsed row opens it, so the page can go deeper.
    if (pos === "inside" && !openRef.current && node.kind !== "database") {
      if (!expandTimer.current)
        expandTimer.current = window.setTimeout(() => {
          expandTimer.current = 0;
          if (!openRef.current) onToggle();
        }, DRAG_EXPAND_MS);
    } else clearExpand();
  };
  const clearExpand = () => {
    clearTimeout(expandTimer.current);
    expandTimer.current = 0;
  };
  useEffect(() => clearExpand, []);
  const untitled = node.kind === "database" ? "Untitled database" : "Untitled";
  return (
    <>
      <a
        {...pageLink(node.id, onOpen)}
        aria-current={active ? "page" : undefined}
        aria-description={selected ? "Selected" : undefined}
        aria-expanded={node.kind === "database" ? undefined : open}
        data-depth={depth}
        className={`lit-tree-item ${selected ? "lit-multi-selected" : ""} ${favorite ? "lit-fav-item" : ""} ${active ? "lit-active" : ""} ${drop ? `lit-drop-${drop}` : ""} ${m.menu ? "lit-hover" : ""}`}
        style={{ "--lit-row-indent": `${8 + depth * 12}px` } as React.CSSProperties}
        draggable
        // Favorites rows are the same pages as tree rows: a different attribute keeps [data-id] unique.
        data-id={favorite ? undefined : node.id}
        data-fav-id={favorite ? node.id : undefined}
        onContextMenu={m.fromContext}
        onDragStart={(e) => {
          startPageDrag(e.dataTransfer, node.id, e.currentTarget);
          onDragStart?.();
        }}
        onDragOver={over}
        onDragLeave={e => {
          if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
          clearExpand();
          onDragOver?.();
        }}
        onDrop={(e) => {
          clearExpand();
          if (!onDrop) return;
          e.preventDefault();
          // The pointer can cross a row boundary since the last dragover.
          onDrop(position(e));
        }}
        onDragEnd={() => {
          clearExpand();
          onDragEnd?.();
        }}
        {...favoriteDrag}
      >
        {node.kind === "database" ? (
          <span className="lit-tree-icon"><PageIcon icon={node.icon} kind={node.kind} size={node.icon ? 18 : 16} /></span>
        ) : <span
          className={node.hasChildren ? "lit-tree-toggle lit-branch" : "lit-tree-toggle"}
          title={`${open ? "Collapse" : "Expand"} · ${isMac ? "⌥" : "Alt"} + click to include subpages`}
          onClick={(e) => {
            stopLink(e);
            onToggle(e.altKey);
          }}
        >
          <span className="lit-tree-icon">
            <PageIcon icon={node.icon} kind={node.kind} size={node.icon ? 18 : 16} />
          </span>
          <span className={`lit-tree-chevron ${open ? "lit-open" : ""}`}>
            <I.Chevron size={14} />
          </span>
        </span>}
        <span className="lit-tree-title" dir="auto">{node.title || untitled}</span>
        <span className="lit-tree-actions" onClick={stopLink}>
          <button className="lit-icon-btn" title="More page actions" onClick={m.fromButton}>
            <I.Dots size={14} />
          </button>
          {node.kind !== "database" && onAdd && (
            <button
              className="lit-icon-btn"
              title="Add a page inside"
              onClick={(e) => {
                stopLink(e);
                onAdd();
              }}
            >
              <I.Plus size={14} />
            </button>
          )}
        </span>
      </a>
      {m.menu && <PageMenu pageId={node.id} anchor={m.menu.anchor} row={m.menu.row} onClose={m.close} placement="bottom-start" />}
      {children}
    </>
  );
}

export function useTemplates() {
  return useQuery({
    queryKey: keys.templates,
    queryFn: () => api<(Crumb & { databaseId: string | null })[]>("templates"),
  });
}
