// The page picker: every place that picks a page to mention, link to or reference lists the
// same pages, found and shown the same way. That is @ in pages and in comments, "+", the link
// menu, the "Link to page" and database blocks, and the "In" filter of search.
//
// Every page the user can open in this workspace counts: pages, databases, database rows and
// templates. Titles from the sidebar tree show at once. The server's title search adds what
// the tree does not hold (database rows, and pages under them) and ranks everything the way
// Cmd+K does (shared/searchRank.ts). Before anything is typed: recently opened pages.
//
// Cmd+K is search, not a picker: it also matches page text and has filters and commands. It
// uses the same instant matches and ranking (localSearch.ts).
import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import type { DefaultReactSuggestionItem } from "@blocknote/react";
import type { SearchResult, TreeNode } from "../../../../shared/types";
import { api, keys, queryClient, useBootstrap, type Bootstrap } from "../../lib/api";
import { PageIcon } from "../../components/Icons";
import { localTitleMatches, mergeResults } from "./localSearch";

export type PickOptions = {
  /** Left out (the page being edited: a page doesn't link to itself). */
  exclude?: string | null;
  /** Only databases (the database block embeds one). */
  kind?: "database";
  /** How many to list. */
  limit?: number;
};

const SERVER_LIMIT = 20;
const DEFAULT_LIMIT = 8;
/** A menu waits this long for the server, then shows what the sidebar knows. */
const WAIT_MS = 1500;

/** Recently opened pages (also Cmd+K's list before typing). */
export const recentQuery = {
  queryKey: keys.recent,
  queryFn: () => api<SearchResult[]>("recent?limit=12"),
};

function serverQuery(query: string, kind?: "database") {
  return {
    queryKey: ["search", "pick", query, kind ?? ""] as const,
    queryFn: ({ signal }: { signal?: AbortSignal }) =>
      api<SearchResult[]>(`search?q=${encodeURIComponent(query)}&titleOnly=1&limit=${SERVER_LIMIT}${kind ? `&kind=${kind}` : ""}`, { signal }),
    staleTime: 10_000,
  };
}

/** Pages pickers have listed, so a picked row (not in the sidebar tree) keeps its title. */
const listed = new Map<string, SearchResult>();

/** A page a picker listed or the sidebar holds (for showing what was picked). */
export function pickedPage(tree: TreeNode[], id: string): SearchResult | undefined {
  const n = tree.find((t) => t.id === id);
  return n ? fromTree(n) : listed.get(id);
}

function fromTree(n: TreeNode): SearchResult {
  return { id: n.id, title: n.title, icon: n.icon, kind: n.kind, path: "", snippet: "", updatedAt: n.updatedAt ?? 0, ...(n.isTemplate ? { isTemplate: true as const } : {}) };
}

/**
 * The pages to list for `query`: the server's matches with the sidebar's (which show alone until
 * the server answers), or before typing the recently opened pages and then the sidebar's.
 */
export function pickPages(tree: TreeNode[], query: string, server: SearchResult[] | undefined, recent: SearchResult[] | undefined, opts: PickOptions = {}): SearchResult[] {
  const q = query.trim();
  const fits = (r: SearchResult) => r.id !== opts.exclude && (!opts.kind || r.kind === opts.kind);
  const limit = opts.limit ?? DEFAULT_LIMIT;
  if (!q) {
    const seen = new Set<string>();
    const out: SearchResult[] = [];
    for (const r of [...(recent ?? []), ...tree.map(fromTree)]) {
      if (out.length >= limit) break;
      if (seen.has(r.id) || !fits(r)) continue;
      seen.add(r.id);
      out.push(r);
    }
    return out;
  }
  const local = localTitleMatches(tree, q, SERVER_LIMIT).filter(fits);
  const all = server ? mergeResults(server.filter(fits), local, q) : local;
  const out = all.slice(0, limit).map(({ tier: _tier, ...r }: SearchResult & { tier?: number }) => r);
  if (listed.size > 2000) listed.clear();
  for (const r of out) listed.set(r.id, r);
  return out;
}

function withTimeout<T>(p: Promise<T>): Promise<T | undefined> {
  return Promise.race([p.catch(() => undefined), new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), WAIT_MS))]);
}

/** Pages for a BlockNote menu (@, "+"), which takes a promise of its items. */
export async function findPages(query: string, opts: PickOptions = {}): Promise<SearchResult[]> {
  const tree = queryClient.getQueryData<Bootstrap>(keys.bootstrap)?.tree ?? [];
  const q = query.trim();
  const [server, recent] = await Promise.all([
    q ? withTimeout(queryClient.fetchQuery(serverQuery(q, opts.kind))) : undefined,
    q ? undefined : withTimeout(queryClient.fetchQuery({ ...recentQuery, staleTime: 30_000 })),
  ]);
  return pickPages(tree, q, server, recent, opts);
}

/**
 * Pages for a picker drawn by the app (the link menu, the block pickers, the search filter).
 * `pending`: the server has not answered for this text yet (rows may still come).
 */
export function usePagePicks(query: string, opts: PickOptions = {}): { pages: SearchResult[]; pending: boolean } {
  const tree = useBootstrap().data?.tree;
  const q = query.trim();
  const server = useQuery({ ...serverQuery(q, opts.kind), enabled: !!q });
  const recent = useQuery({ ...recentQuery, enabled: !q, staleTime: 30_000 });
  const { exclude, kind, limit } = opts;
  const pages = useMemo(
    () => pickPages(tree ?? [], q, q ? server.data : undefined, q ? undefined : recent.data, { exclude, kind, limit }),
    [tree, q, server.data, recent.data, exclude, kind, limit],
  );
  return { pages, pending: !!q && server.isPending && !server.isError };
}

/** What shows beside a page in a picker: whether it is a template, and where it is. */
export function pageSubtext(r: Pick<SearchResult, "path" | "isTemplate">): string | undefined {
  const parts = [r.isTemplate ? "Template" : "", r.path].filter(Boolean);
  return parts.length ? parts.join(" · ") : undefined;
}

/** pageSubtext as a menu item's hint (styles.css gives the title room first). */
export function pageHint(r: Pick<SearchResult, "path" | "isTemplate">) {
  const text = pageSubtext(r);
  return text ? <span className="lit-pick-path" dir="auto">{text}</span> : undefined;
}

/** A page as an item of a BlockNote menu: the hint on the right, as in the app's menus. */
export function pageItem(r: SearchResult, onPick: () => void): DefaultReactSuggestionItem {
  return {
    title: r.title || "Untitled",
    badge: pageSubtext(r),
    group: "Link to page",
    icon: <PageIcon icon={r.icon} kind={r.kind} />,
    onItemClick: onPick,
  };
}

/**
 * BlockNote keys a menu's items by title: items with the same title (two rows named "Bug")
 * get invisible differences so each one shows.
 */
export function uniqueTitles<T extends { title: string }>(items: T[]): T[] {
  const seen = new Map<string, number>();
  return items.map((it) => {
    const n = seen.get(it.title) ?? 0;
    seen.set(it.title, n + 1);
    return n ? { ...it, title: it.title + "​".repeat(n) } : it;
  });
}
