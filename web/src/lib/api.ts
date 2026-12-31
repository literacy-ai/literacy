import { QueryClient, useQuery } from "@tanstack/react-query";
import { currentPageId, navigate, pageHref } from "./router";
import { isDesktopWindow, savedWindow, workspaceTabs, type Strip } from "./pageTabs";
import { canSwitchWorkspace, endCollabSession, hasPendingEdits, resetCollab, resumeDrafts } from "./collab";
import { trackSave } from "./saveTracker";
import { recordUndo, resetUndo } from "./undo";
import { askToConfirm } from "../components/ConfirmDialog";
import { toast } from "../components/Toast";
import type { AccessLevel, DatabaseSchema, Page, PageKind, SearchResult, TreeNode, User, UserSettings, WorkspaceRole, WorkspaceSummary } from "../../../shared/types";

// The bundled backend remains reachable when the device loses internet access.
export const onDevice = typeof document !== "undefined" && document.documentElement.hasAttribute("data-on-device");
// A server can serve web, mobile and desktop clients with different capabilities.
export const canWorkLocally = onDevice || (typeof document !== "undefined" && document.documentElement.hasAttribute("data-local-workspaces"));
const networkMode = onDevice ? "always" : "online";
export const queryClient = new QueryClient({
  defaultOptions: {
    queries: { staleTime: 30_000, refetchOnWindowFocus: false, retry: 1, networkMode },
    mutations: { networkMode },
  },
});

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    /** The server's error code, when it sends one (e.g. "no_workspace", "removed"). */
    public code?: string,
  ) {
    super(message);
  }
}

/** Fetch rejects network failures with TypeError. A 4xx must still enforce access checks. */
export function connectionFailed({ error, isPaused }: { error: unknown; isPaused: boolean }) {
  if (error instanceof ApiError) return error.status >= 500;
  return isPaused || error instanceof TypeError;
}

// ---- current workspace
//
// The workspace this tab shows. Every API call names it in the X-Workspace header and the
// server checks that the user belongs to it. null until the first bootstrap: the server then
// picks the user's last workspace. Each tab keeps its own, so two tabs can show two workspaces.
export const WORKSPACE_HEADER = "X-Workspace";
let workspaceId: string | null = null;

function setCurrentWorkspace(id: string | null) {
  workspaceId = id;
  if (!isDesktopWindow()) return;
  try {
    if (id) sessionStorage.setItem("lit:desktop-workspace", id);
    else sessionStorage.removeItem("lit:desktop-workspace");
  } catch { /* Keep using the in-memory selection. */ }
}

export function currentWorkspaceId() {
  return workspaceId;
}

// A tab can visit different workspaces from the user's other open tabs.
// This ID only selects an option in the server-provided membership list.
const previousKey = (userId: string) => `lit:previous-workspace:${userId}`;

export function previousWorkspaceId(userId: string) {
  try { return sessionStorage.getItem(previousKey(userId)) ?? undefined; }
  catch { return undefined; }
}

/** Headers that name the current workspace, for requests not made with api() (XHR uploads, thread store). */
export function workspaceHeaders(): Record<string, string> {
  return workspaceId ? { [WORKSPACE_HEADER]: workspaceId } : {};
}

/** The workspace a switch is loading (the old one stays on screen meanwhile). */
let switchingTo: string | null = null;

/**
 * Show another workspace. Its sidebar loads first while the current one stays on screen, then
 * everything cached for the old one is dropped and the new one shows in one step (no blank
 * screen in between). keepPath: stay on the open page (opening a link to a page in that
 * workspace); otherwise resume the active tab if the user can still open it.
 */
export async function switchWorkspace(id: string, keepPath = false) {
  if (id === workspaceId || id === switchingTo || !canSwitchWorkspace()) return;
  switchingTo = id;
  let boot: Bootstrap | undefined;
  try {
    boot = await api<Bootstrap>("bootstrap", { workspace: id });
  } catch {
    // Loaded the usual way below (which shows the error, if any).
  }
  if (switchingTo !== id) return;
  const strip = boot?.workspace?.id === id && !keepPath ? workspaceTabs(boot) : undefined;
  const target = strip?.pages[strip.active];
  // The sidebar omits database rows. Resolve their labels and access in one batch
  // while the previous workspace is still visible, without opening any editors.
  const query = boot && strip && tabLabelsQuery(boot, strip.pages);
  const labels = query?.enabled ? await query.queryFn().catch(() => undefined) : undefined;
  if (switchingTo !== id) return; // another switch started meanwhile: it wins
  switchingTo = null;
  if (!canSwitchWorkspace()) return; // The user could have edited while the sidebar loaded.
  // An import emits a workspaces event. An in-flight refresh of the old
  // workspace must not replace the new sidebar when its response arrives.
  void queryClient.cancelQueries({ queryKey: keys.bootstrap });
  if (boot?.workspace?.id === id && workspaceId && workspaceId !== id) {
    try { sessionStorage.setItem(previousKey(boot.user.id), workspaceId); } catch { /* Storage unavailable. */ }
  }
  setCurrentWorkspace(boot?.workspace?.id ?? id);
  // The last page and the expanded rows belonged to the old workspace.
  localStorage.removeItem("lit:last");
  // Its live documents too: they close, and nothing of the old workspace stays connected.
  resetCollab();
  resetUndo();
  if (!keepPath) {
    const resume = target && boot && (treeMap(boot.tree).has(target) || labels?.[target]?.exists);
    navigate(resume ? pageHref(target) : "/", false, !!resume);
  }
  if (boot) queryClient.setQueryData(keys.bootstrap, boot);
  queryClient.removeQueries({ queryKey: keys.tabLabels });
  queryClient.resetQueries({ predicate: (q) => q.queryKey[0] !== "me" && (!boot || q.queryKey[0] !== "bootstrap") });
  if (query && labels) queryClient.setQueryData(query.queryKey, labels);
}

// The events socket may close before the response to an explicit logout arrives.
let signingOut: { discardFor?: string } | undefined;
export function sessionEnded() {
  setCurrentWorkspace(null);
  const personal = queryClient.getQueryData<Session>(keys.me)?.autoLogin;
  endCollabSession(signingOut?.discardFor);
  resetUndo();
  queryClient.clear();
  // A new account must never see the old workspace, page or editor caches.
  location.replace(personal ? location.href : "/");
}

export async function logout() {
  const session = queryClient.getQueryData<Session>(keys.me);
  if (!session?.user || session.autoLogin || signingOut) return;
  const { user } = session;
  const discard = hasPendingEdits();
  if (discard && !await askToConfirm({
    message: "Logging out will discard unsynced edits in this window, including recovered drafts. Log out anyway?", confirmLabel: "Log out",
  })) return;
  // It may have started from somewhere else while the question was open.
  if (signingOut) return;
  signingOut = { discardFor: discard ? user.id : undefined };
  try {
    await api("/auth/logout", { method: "POST" });
    sessionEnded();
  } finally {
    signingOut = undefined;
  }
}

type RequestOptions = {
  method?: string; body?: unknown; form?: FormData; signal?: AbortSignal;
  /** workspace: ask about this workspace instead of the one the tab shows (a switch loading it). */
  workspace?: string; keepalive?: boolean;
};

export function api<T = any>(path: string, opts: RequestOptions = {}): Promise<T> {
  const method = opts.method ?? (opts.body || opts.form ? "POST" : "GET");
  const result = request<T>(path, opts, method);
  // These POSTs fetch link labels or record navigation and must not block a reload.
  if (method === "GET" || method === "HEAD" || path === "pages/info" || path === "recent" || path.startsWith("/auth/")) return result;
  return trackSave(result, !!opts.form || /^(pages|databases)(\/|$)/.test(path));
}

/** Visitor mode (lib/visitor.ts) answers requests itself: none reaches the signed-in API. */
let requestOverride: ((path: string, method: string, body: unknown) => Promise<unknown>) | null = null;
export function setRequestOverride(fn: typeof requestOverride) {
  requestOverride = fn;
}

async function request<T>(path: string, opts: RequestOptions, method: string): Promise<T> {
  if (requestOverride) return requestOverride(path, method, opts.body) as Promise<T>;
  const sent = opts.workspace ?? workspaceId;
  const headers: Record<string, string> = sent ? { [WORKSPACE_HEADER]: sent } : {};
  const json = opts.body ? JSON.stringify(opts.body) : undefined;
  if (json) headers["content-type"] = "application/json";
  const res = await fetch(path.startsWith("/") ? path : `/api/${path}`, {
    method,
    headers,
    body: opts.form ?? json,
    // A small pending view edit can finish on reload. Keep large changes
    // (including restored properties) outside the browser's keepalive quota.
    keepalive: !!(opts.keepalive && json && new Blob([json]).size <= 16_384),
    credentials: "same-origin",
    // Searches no longer needed (the text changed) are cancelled instead of answered.
    signal: opts.signal,
  });
  if (!res.ok) {
    let msg = res.statusText;
    let code: string | undefined;
    try {
      const j = await res.json();
      msg = j.error ?? msg;
      code = j.code;
    } catch {}
    // The session may expire while the events socket is offline.
    if (res.status === 401 && !signingOut && !path.startsWith("/auth/") && queryClient.getQueryData<Session>(keys.me)?.user) {
      sessionEnded();
    }
    // Removed from the workspace this tab shows (or it is gone): fall back to the user's last one.
    if (res.status === 403 && code === "workspace_access" && sent && sent === workspaceId) {
      setCurrentWorkspace(null);
      resetCollab();
      resetUndo();
      localStorage.removeItem("lit:last");
      queryClient.resetQueries({ predicate: (q) => q.queryKey[0] !== "me" });
    }
    throw new ApiError(res.status, msg, code);
  }
  const ct = res.headers.get("content-type") ?? "";
  return (ct.includes("json") ? res.json() : res.text()) as Promise<T>;
}

export type Crumb = { id: string; title: string; icon: string | null; kind: PageKind };

export type Bootstrap = {
  /** Local desktop state, validated against this session on cold startup. */
  reopenedTabs?: Strip;
  user: User;
  users: User[];
  tree: TreeNode[];
  favorites: Crumb[];
  /** The user's role in the current workspace. Guests see only pages shared with them and cannot add top-level pages. */
  role?: WorkspaceRole;
  /** The workspace this tab shows. */
  workspace?: { id: string; name: string; icon?: string | null };
  /** Every workspace the user belongs to (the switcher). */
  workspaces?: WorkspaceSummary[];
  /** Whether this server lets people be invited into workspaces and onto pages (INVITES). */
  invites: boolean;
  /** Whether this server takes file uploads and imports (UPLOADS). */
  uploads: boolean;
  /** Server policy controls creation. A designated shared workspace may be protected. */
  canCreateWorkspace?: boolean;
  canDeleteWorkspace?: boolean;
  /** The user's settings when the sidebar loaded (lib/settings.ts keeps the live copy). */
  settings?: UserSettings;
  /** The sidebar's recent pages when it loaded (the sidebar keeps the live list). */
  recent?: SearchResult[];
};
export type PageDetail = {
  page: Page;
  ancestors: Crumb[];
  /** The first backlinks (most recently edited first); GET pages/:id/backlinks has them all. */
  backlinks: Crumb[];
  /** How many backlinks the user can see in all. */
  backlinkCount?: number;
  isFavorite: boolean;
  database: DatabaseSchema | null;
  /** The signed-in user's access level on this page. */
  access?: AccessLevel;
};

export const keys = {
  me: ["me"] as const,
  bootstrap: ["bootstrap"] as const,
  tabLabels: ["tab-labels"] as const,
  page: (id: string) => ["page", id] as const,
  database: (id: string) => ["database", id] as const,
  trash: ["trash"] as const,
  templates: ["templates"] as const,
  /** Cmd+K's recent pages, kept current on every navigation by the sidebar. */
  recent: ["search", "recent"] as const,
};

// Answers index.html started fetching before the app's code loaded. Each is used once, by the
// first request for it; a refused or failed one is asked again the usual way (which reports it).
type Preload = { me?: Promise<any> | null; bootstrap?: Promise<any> | null; page?: { id: string; data: Promise<any> } | null };
const preload: Preload = (window as any).__litPreload ?? {};
(window as any).__litPreload = undefined;

async function preloaded<T>(take: () => Promise<T | null> | null | undefined, ask: () => Promise<T>): Promise<T> {
  const p = take();
  return (p && (await p)) || ask();
}

export type Session = { user: User | null; autoLogin: boolean };

export function useMe() {
  return useQuery({
    queryKey: keys.me,
    queryFn: async () => {
      const read = () => api<Session>("/auth/me");
      const session = await preloaded<Session>(
        () => {
          const p = preload.me;
          preload.me = null;
          return p;
        },
        read,
      );
      if (session.user) return session;

      // The page and workspace requests started before this session existed.
      preload.bootstrap = preload.page = null;
      if (!session.autoLogin) return session;
      const { user } = await api<{ user: User }>("/auth/local", { method: "POST" });
      // Blocked cookies would otherwise trigger a 401 and reload on every startup.
      const signedIn = await read();
      if (!user?.id || signedIn.user?.id !== user.id) {
        throw new Error("Allow cookies for this server, then try again.");
      }
      return signedIn;
    },
    staleTime: Infinity,
    retry: false,
    refetchOnReconnect: false,
  });
}

export function useBootstrap() {
  return useQuery({
    queryKey: keys.bootstrap,
    queryFn: async ({ signal }) => {
      // The preloaded answer is only right while the tab has not picked a workspace yet.
      let b = await preloaded<Bootstrap>(
        () => {
          const p = workspaceId ? null : preload.bootstrap;
          preload.bootstrap = null;
          return p;
        },
        // Refreshing the sidebar in an old tab must not undo a workspace switch.
        () => api<Bootstrap>(workspaceId ? "bootstrap?refresh=1" : "bootstrap", { signal }),
      );
      if (!workspaceId && !signal.aborted) await resumeDrafts(b.user.id, signal, draftLookup);
      const saved = !workspaceId && savedWindow(b);
      if (saved && !signal.aborted) {
        if (saved.workspace !== b.workspace?.id) {
          try {
            b = await api<Bootstrap>("bootstrap?refresh=1", { workspace: saved.workspace, signal });
          } catch (error) {
            if (!(error instanceof ApiError && error.status === 403)) throw error;
          }
        }
        if (saved.workspace === b.workspace?.id && (b.settings?.startPage ?? "last") === "last") {
          // Database rows are absent from the sidebar. Resolve access before
          // navigating so a moved or revoked page cannot switch this window.
          const { strip } = saved;
          const target = strip.pages[strip.active];
          if (target && !treeMap(b.tree).has(target)) {
            const query = tabLabelsQuery(b, strip.pages);
            const labels = await queryClient.fetchQuery(query);
            if (!labels[target]?.exists) strip.active = -1;
          }
          b = { ...b, reopenedTabs: strip };
        }
      }
      // The server says which workspace this is (the last one used, when the tab named none yet).
      if (!signal.aborted && b.workspace?.id) setCurrentWorkspace(b.workspace.id);
      return b;
    },
  });
}

/** Tree nodes by id, built once per tree (a new array whenever it changes). */
const treeMaps = new WeakMap<TreeNode[], Map<string, TreeNode>>();
export function treeMap(tree: TreeNode[]): Map<string, TreeNode> {
  let m = treeMaps.get(tree);
  if (!m) treeMaps.set(tree, (m = new Map(tree.map((n) => [n.id, n]))));
  return m;
}

export type TabLabels = Record<string, { title: string; icon: string | null; exists: boolean }>;

/** For saving drafts in the background: is each page still in that workspace for this person? */
async function draftLookup(workspace: string, ids: string[]) {
  try {
    return await api<TabLabels>("pages/info", { workspace, body: { ids, workspaceOnly: true } });
  } catch (e) {
    // No longer in that workspace (403) means none of them can be saved; anything else: later.
    return e instanceof ApiError && (e.status === 403 || e.status === 404) ? {} : null;
  }
}

export function tabLabelsQuery(boot: Bootstrap, pages: string[]) {
  const tree = treeMap(boot.tree);
  const missing = [...new Set(pages.filter(id => !tree.has(id)))].sort();
  const workspace = boot.workspace?.id;
  return {
    queryKey: [...keys.tabLabels, boot.user.id, workspace, missing],
    enabled: !!workspace && missing.length > 0,
    queryFn: async () => {
      const labels: TabLabels = {};
      for (let i = 0; i < missing.length; i += 500) {
        const ids = missing.slice(i, i + 500);
        Object.assign(labels, await api<TabLabels>("pages/info", { workspace, body: { ids, workspaceOnly: true } }));
      }
      return labels;
    },
  };
}

/** The sidebar's node for a page (pages this user can open in this workspace, not database rows). */
export function treeNode(id: string): TreeNode | undefined {
  const tree = queryClient.getQueryData<Bootstrap>(keys.bootstrap)?.tree;
  return tree ? treeMap(tree).get(id) : undefined;
}

/** A shareable link uses the latest known title, without fetching extra page data. */
export function pageUrl(id: string, title?: string) {
  const loaded = queryClient.getQueryData<PageDetail>(keys.page(id))?.page.title;
  const active = currentPageId(location.pathname) === id ? loaded : undefined;
  return location.origin + pageHref(id, active ?? title ?? treeNode(id)?.title ?? loaded);
}

export const fetchPage = (id: string) =>
  preloaded<PageDetail>(
    () => {
      const p = preload.page?.id === id ? preload.page.data : null;
      if (p) preload.page = null;
      return p;
    },
    () => api<PageDetail>(`pages/${id}`),
  );

export function usePage(id: string | null) {
  return useQuery({
    queryKey: keys.page(id ?? ""),
    queryFn: () => fetchPage(id!),
    enabled: !!id,
  });
}

export function useUsers() {
  const { data } = useBootstrap();
  return data?.users ?? [];
}

// A shortcut can arrive before the first save returns. Keep writes for the same
// page in gesture order, including rapid undo/redo, and never replay after a switch.
const pending = new Map<string | null, Promise<unknown>>();

export function pageAction<T>(pageId: string | null, apply: (redo: boolean) => Promise<T>, undo: () => Promise<unknown>, global = true) {
  const workspace = workspaceId;
  const enqueue = <R>(write: () => Promise<R>) => {
    const start = () => {
      if (workspace !== workspaceId) throw new Error("Workspace changed");
      return write();
    };
    const previous = pending.get(pageId);
    const next = trackSave(previous ? previous.then(start, start) : start());
    pending.set(pageId, next);
    const clear = () => {
      if (pending.get(pageId) === next) pending.delete(pageId);
    };
    next.then(clear, clear);
    return next;
  };
  let active = true;
  const replay = (write: () => Promise<unknown>) => enqueue(async () => {
    if (!active) return false;
    try {
      return await write();
    } catch (e) {
      active = false;
      throw e;
    }
  });
  const saved = enqueue(() => apply(false));
  const history = recordUndo({ pageId, global, undo: () => replay(undo), redo: () => replay(() => apply(true)) });
  const discard = () => {
    active = false;
    history.remove();
  };
  // The server can accept a move but rule it out of history if it changed access.
  saved.then((result) => { if (result === false) discard(); }, discard);
  return { saved, history };
}

/** Patch only the changed fields. Titles use the text input's own undo history. */
export function patchPage(id: string, patch: Partial<Page>) {
  const old = queryClient.getQueryData<PageDetail>(keys.page(id))?.page ?? treeNode(id);
  const fields = (["icon", "cover", "locked", "font", "fullWidth", "smallText", "isTemplate"] as const)
    .filter((k) => k in patch);
  if (!old || !fields.length) return writePagePatch(id, patch);
  // The compact sidebar tree omits default values.
  const before = { cover: null, locked: false, font: "default", fullWidth: false, smallText: false, ...old };
  const changed = fields.filter((k) => patch[k] !== before[k]);
  if (!changed.length) return writePagePatch(id, patch);
  const previous = pick(before, changed);
  const next = pick(patch, changed);
  return pageAction(
    id,
    (redo) => redo ? writePagePatch(id, next, previous) : writePagePatch(id, patch),
    () => writePagePatch(id, previous, next),
    "isTemplate" in patch,
  ).saved;
}

/** Wait before trying again: longer each time, but no longer than the device is offline. */
function untilRetry(tries: number) {
  return new Promise<void>((done) => {
    const go = () => {
      clearTimeout(timer);
      window.removeEventListener("online", go);
      done();
    };
    const timer = setTimeout(go, Math.min(30_000, 1000 * 2 ** (tries - 1)));
    window.addEventListener("online", go);
  });
}

/** Send an edit again while the server can't be reached. Only for requests that are safe to repeat. */
export function untilOnline<T>(send: () => Promise<T>): Promise<T> {
  const workspace = workspaceId;
  return trackSave((async () => {
    for (let tries = 1; ; tries++) {
      try {
        return await send();
      } catch (e) {
        if (!(e instanceof TypeError) || workspace !== workspaceId) throw e;
        await untilRetry(tries);
        if (workspace !== workspaceId) throw e;
      }
    }
  })(), true);
}

const unsavedTitles = new Map<string, string>();
/** Save a typed title. While the server can't be reached, keep it on screen and send it again until it is saved. */
export async function saveTitle(id: string, title: string) {
  const sending = unsavedTitles.has(id);
  unsavedTitles.set(id, title);
  // The loop below goes on with the latest title.
  if (!sending) await trackSave(sendTitle(id), true);
}

async function sendTitle(id: string) {
  const workspace = workspaceId ?? undefined;
  for (let tries = 1; ; tries++) {
    const title = unsavedTitles.get(id)!;
    try {
      await writePagePatch(id, { title }, undefined, { workspace, retried: true });
      if (unsavedTitles.get(id) !== title) continue;
      unsavedTitles.delete(id);
      return;
    } catch (e) {
      if (!connectionFailed({ error: e, isPaused: false })) {
        unsavedTitles.delete(id);
        toast((e as Error).message);
        return;
      }
      // Offline shows in the top bar. A server that answers with errors doesn't.
      if (tries === 2 && navigator.onLine) toast("Could not save the title. Trying again…");
      await untilRetry(tries);
    }
  }
}

async function writePagePatch(id: string, patch: Partial<Page>, expected?: Partial<Page>, { workspace, retried }: { workspace?: string; retried?: boolean } = {}) {
  queryClient.setQueryData<PageDetail>(keys.page(id), (d) => (d ? { ...d, page: { ...d.page, ...patch } } : d));
  const treeKeys = ["title", "icon", "cover", "locked", "font", "fullWidth", "smallText", "isTemplate"];
  if (treeKeys.some((k) => k in patch)) {
    queryClient.setQueryData<Bootstrap>(keys.bootstrap, (b) =>
      b
        ? {
            ...b,
            tree: b.tree.map((n) => (n.id === id ? { ...n, ...pick(patch, treeKeys) } : n)),
            favorites: b.favorites.map((n) => (n.id === id ? { ...n, ...pick(patch, ["title", "icon"]) } : n)),
          }
        : b,
    );
  }
  try {
    const saved = await api<Page>(`pages/${id}`, { method: "PATCH", body: { ...patch, expected }, workspace });
    if ("isTemplate" in patch) queryClient.invalidateQueries({ queryKey: keys.templates });
    return saved;
  } catch (e) {
    if (retried && connectionFailed({ error: e, isPaused: false })) throw e;
    queryClient.invalidateQueries({ queryKey: keys.page(id) });
    queryClient.invalidateQueries({ queryKey: keys.bootstrap });
    throw e;
  }
}

function pick<T extends object>(o: T, ks: string[]) {
  return Object.fromEntries(Object.entries(o).filter(([k]) => ks.includes(k)));
}

export async function createPage(body: {
  parentId?: string | null;
  kind?: PageKind;
  title?: string;
  icon?: string | null;
  isPrivate?: boolean;
  templateId?: string;
  isTemplate?: boolean;
  props?: Record<string, unknown>;
}) {
  const page = await api<Page>("pages", { body });
  await queryClient.invalidateQueries({ queryKey: keys.bootstrap });
  return page;
}

/** Upload a file. It belongs to the open page, so people with edit access there (guests too) can upload. */
export async function uploadFile(file: File, pageId: string | null = currentPageId(location.pathname)): Promise<string> {
  const form = new FormData();
  form.append("file", file);
  const r = await api<{ url: string }>(pageId ? `uploads?pageId=${encodeURIComponent(pageId)}` : "uploads", { form });
  return r.url;
}

