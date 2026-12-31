// Visitor mode: a published page for someone who can't open it in the app (signed out, or without
// access). The app is the same; its requests are answered from GET /api/public/pages/:id, which the
// server cleans (server/features/publicApi.ts). Nothing else reaches the server: every other
// request is refused here, so no account data is asked for and nothing can be changed.
import { useSyncExternalStore } from "react";
import type { PublicPageData } from "../../../shared/publicPage";
import type { Page, TreeNode, User } from "../../../shared/types";
import { ApiError, keys, queryClient, setRequestOverride, type Bootstrap, type PageDetail, type TabLabels } from "./api";

export const VISITOR: User = { id: "visitor", email: "", name: "Visitor", avatar: null, color: "#9b9a97" };

type DbData = { schema: NonNullable<PublicPageData["database"]>; rows: Page[]; templates: Page[] };

let active = false;
const listeners = new Set<() => void>();
const pages = new Map<string, PublicPageData>();
const databases = new Map<string, DbData>();
const stubs = new Map<string, DbData>();
const links = new Map<string, { title: string; icon: string | null; exists: boolean }>();
const people = new Map<string, User>();
let site: PublicPageData["site"] | null = null;

export const isVisitor = () => active;

export function useVisitor() {
  return useSyncExternalStore((l) => (listeners.add(l), () => listeners.delete(l)), isVisitor);
}

/** The public copy of a page, or null when it isn't public. Signed out or not, no cookies matter. */
export async function fetchPublicPage(id: string): Promise<PublicPageData | null> {
  const res = await fetch(`/api/public/pages/${encodeURIComponent(id)}`, { credentials: "omit", cache: "no-store" });
  if (res.status === 404) return null;
  if (!res.ok) throw new ApiError(res.status, res.status === 429 ? "Too many requests. Try again in a minute." : res.statusText);
  return res.json();
}

/** Switch this tab to visitor mode, starting from a page's public copy. A reload leaves it. */
export function enterVisitorMode(first: PublicPageData) {
  queryClient.clear();
  pages.clear();
  databases.clear();
  stubs.clear();
  links.clear();
  people.clear();
  site = first.site;
  take(first);
  // Each page is asked for once a visit (and again after a while): the public copy changes slowly.
  queryClient.setDefaultOptions({ queries: { staleTime: 30_000, refetchOnWindowFocus: false, retry: false } });
  queryClient.setQueryData(keys.me, { user: null, autoLogin: false });
  queryClient.setQueryData(keys.bootstrap, bootstrap());
  queryClient.setQueryData(keys.page(first.page.id), detail(first));
  setRequestOverride(request);
  // Published pages are never listed by search engines (the server says so in a header too).
  const robots = document.createElement("meta");
  robots.name = "robots";
  robots.content = "noindex, nofollow";
  document.head.append(robots);
  active = true;
  listeners.forEach((l) => l());
}

/** The page's content as it was when its public copy was asked for. */
export const visitorBlocks = (pageId: string) => pages.get(pageId)?.blocks ?? [];

function take(data: PublicPageData) {
  pages.set(data.page.id, data);
  for (const [id, db] of Object.entries(data.databases)) databases.set(id, { ...db, templates: [] });
  for (const [id, rows] of Object.entries(data.relations)) {
    if (!databases.has(id)) stubs.set(id, { schema: stubs.get(id)?.schema ?? { pageId: id, properties: [{ id: "title", name: "Name", type: "text" }], views: [] }, rows, templates: [] });
  }
  // A row published without its database: the database's properties, for this row's values.
  const own = data.page.databaseId;
  if (own && data.database && !databases.has(own)) {
    const known = stubs.get(own)?.rows ?? [];
    stubs.set(own, { schema: data.database, rows: [...known.filter((r) => r.id !== data.page.id), data.page], templates: [] });
  }
  for (const [id, l] of Object.entries(data.links)) links.set(id, { title: l.title, icon: l.icon, exists: true });
  links.set(data.page.id, { title: data.page.title, icon: data.page.icon, exists: true });
  for (const u of data.users) people.set(u.id, { id: u.id, name: u.name, email: "", avatar: null, color: VISITOR.color });
  // Mentions read people from the sidebar's data; a page further on may mention someone new.
  if (active) queryClient.setQueryData<Bootstrap>(keys.bootstrap, (b) => (b ? { ...b, users: [...people.values()] } : b));
  for (const [id, db] of Object.entries(data.databases)) queryClient.setQueryData(keys.database(id), { ...db, templates: [] });
}

function bootstrap(): Bootstrap {
  const nodes = site?.tree ?? [];
  const parents = new Set(nodes.map((n) => n.parentId));
  const tree: TreeNode[] = nodes.map((n) => ({
    id: n.id, parentId: n.parentId, kind: n.kind, title: n.title, icon: n.icon, isPrivate: false, isTemplate: false,
    position: n.position, hasChildren: parents.has(n.id), level: "view",
  }));
  return { user: VISITOR, users: [...people.values()], tree, favorites: [], role: "guest", invites: false, uploads: false, settings: {}, recent: [] };
}

/** The published site's pages, from the top: for the visitor's sidebar. */
export const visitorSite = () => site;

function detail(data: PublicPageData): PageDetail {
  return { page: data.page, ancestors: data.ancestors, backlinks: [], backlinkCount: 0, isFavorite: false, database: data.database, access: "view" };
}

const refused = () => new ApiError(403, "Sign in to Literacy to do this.");

async function request(path: string, method: string, body: unknown): Promise<unknown> {
  if (method === "GET") {
    const page = /^pages\/([a-z0-9]{16})$/.exec(path)?.[1];
    if (page) {
      // Only pages it has seen as public (a stand-in for a private page never is).
      if (!pages.has(page) && !links.has(page)) throw new ApiError(404, "Not found");
      const data = await fetchPublicPage(page);
      if (!data) throw new ApiError(404, "Not found");
      take(data);
      return detail(data);
    }
    const db = /^databases\/([a-z0-9]{16})$/.exec(path)?.[1];
    if (db) {
      const known = databases.get(db) ?? stubs.get(db);
      if (known) return known;
      throw new ApiError(404, "Not found");
    }
    // A visitor can view every page they can reach, and do nothing else.
    if (/^pages\/[a-z0-9]{16}\/access$/.test(path)) return { level: "view" };
    if (path === "bootstrap" || path === "bootstrap?refresh=1") return bootstrap();
    if (path === "/auth/me") return { user: null, autoLogin: false };
  }
  // Labels of linked pages: the public ones it knows; anything else is not there.
  if (method === "POST" && path === "pages/info") {
    const ids: unknown = (body as { ids?: unknown })?.ids;
    const out: TabLabels = {};
    for (const id of Array.isArray(ids) ? ids : []) if (typeof id === "string") out[id] = links.get(id) ?? { title: "", icon: null, exists: false };
    return out;
  }
  // Tests watch for these: a visitor's page should not ask for anything else.
  window.dispatchEvent(new CustomEvent("literacy:visitor-refused", { detail: `${method} ${path}` }));
  throw refused();
}
