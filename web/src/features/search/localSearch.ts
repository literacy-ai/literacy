// Cmd+K's instant title matches: the sidebar tree, ranked like the server ranks titles
// (shared/searchRank.ts). The tree holds only pages this user can open in the workspace this tab
// shows, so nothing else can show up here. Database rows are not in it: they come from the server.
import type { SearchResult, TreeNode } from "../../../../shared/types";
import { TITLE_MATCH_TIER, TOKEN_RE, compareTitles, fold, hasPhrases, parseQuery, tierForFolded } from "../../../../shared/searchRank";

type Index = { titles: string[]; byId: Map<string, TreeNode> };
/** Folded titles, once per tree (the tree is a new array whenever it changes). */
const indexes = new WeakMap<TreeNode[], Index>();

function indexOf(tree: TreeNode[]): Index {
  let ix = indexes.get(tree);
  if (!ix) {
    ix = { titles: tree.map((n) => fold(n.title)), byId: new Map(tree.map((n) => [n.id, n])) };
    indexes.set(tree, ix);
  }
  return ix;
}

/** "Parent / Child", like the server's path: the ancestors the user can see. */
function pathOf(byId: Map<string, TreeNode>, n: TreeNode) {
  const names: string[] = [];
  for (let p = n.parentId ? byId.get(n.parentId) : undefined; p && names.length < 50; p = p.parentId ? byId.get(p.parentId) : undefined) {
    names.unshift(p.title || "Untitled");
  }
  return names.join(" / ");
}

export type LocalResult = SearchResult & { tier: number };

/** Pages whose title matches the query, best first (match position, title length, then last edit). */
export function localTitleMatches(tree: TreeNode[], query: string, limit = 20, allowed?: ReadonlySet<string>): LocalResult[] {
  const pq = parseQuery(query.trim().slice(0, 200));
  if (!pq.text) return [];
  const fq = fold(pq.text);
  const ftoks = pq.tokens.slice(0, 12).map(fold);
  // Quoted phrases: those exact words in a row (rare, so only then are titles split into words).
  const phrases = pq.phrases.map((ws) => ws.map(fold));
  const { titles, byId } = indexOf(tree);
  const hits: { n: TreeNode; tier: number }[] = [];
  for (let i = 0; i < tree.length; i++) {
    const t = titles[i];
    if (allowed && !allowed.has(tree[i].id)) continue;
    // Every title tier needs each query word somewhere in the title: skip the rest quickly.
    if (ftoks.length ? !ftoks.every((tok) => t.includes(tok)) : !t.includes(fq)) continue;
    if (phrases.length && !hasPhrases(t.match(TOKEN_RE) ?? [], phrases)) continue;
    const tier = tierForFolded(t, fq, ftoks);
    if (tier <= TITLE_MATCH_TIER) hits.push({ n: tree[i], tier });
  }
  hits.sort((a, b) => compareTitles(a.tier, a.n.title, b.tier, b.n.title) || (b.n.updatedAt ?? 0) - (a.n.updatedAt ?? 0));
  return hits.slice(0, limit).map(({ n, tier }) => ({
    id: n.id,
    title: n.title,
    icon: n.icon,
    kind: n.kind,
    path: pathOf(byId, n),
    snippet: "",
    updatedAt: n.updatedAt ?? 0,
    ...(n.isTemplate ? { isTemplate: true as const } : {}),
    ...(n.updatedBy ? { updatedBy: n.updatedBy } : {}),
    tier,
  }));
}

/**
 * The server's results with the local matches it did not return (its index may lag a rename by a
 * moment) placed among them by title tier. The server's order breaks ties.
 */
export function mergeResults(server: SearchResult[], local: LocalResult[], query: string): SearchResult[] {
  const ids = new Set(server.map((r) => r.id));
  const extra = local.filter((r) => !ids.has(r.id));
  if (!extra.length) return server;
  const pq = parseQuery(query.trim());
  const fq = fold(pq.text);
  const ftoks = pq.tokens.slice(0, 12).map(fold);
  return [...server, ...extra]
    .map((r, i) => ({ r, i, tier: "tier" in r ? (r as LocalResult).tier : tierForFolded(fold(r.title), fq, ftoks) }))
    .sort((a, b) => compareTitles(a.tier, a.r.title, b.tier, b.r.title) || a.i - b.i)
    .map((x) => x.r);
}
