// Search API (PostgreSQL full-text search over the `search` table maintained by content.ts),
// page visits and the "recent pages" list.
import { Router } from "express";
import { currentWorkspace, loadChains, pageAccess, q, type ChainNode, type Chains } from "../db.ts";
import { emit } from "../events.ts";
import type { SearchResult } from "../../shared/types.ts";
// Title ranking is shared with Cmd+K, which ranks the sidebar's pages the same way while it waits.
import { SEARCH_SORTS, compareTitles, fold, parseQuery, tierForFolded, type ParsedQuery, type SearchFilters, type SearchSort } from "../../shared/searchRank.ts";
import { recordPageView } from "./pageViews.ts";

export const searchRouter = Router();

const MAX_VISITS_PER_USER = 500;
/** Old visits are pruned on every this many visits of a user (per server), not on each one. */
const PRUNE_EVERY = 20;
const visitCounts = new Map<string, number>();

/** Called by POST /api/recent whenever a user opens a page (loading a page is not a visit). Never rejects. */
export async function recordVisit(userId: string, pageId: string): Promise<void> {
  try {
    await q.run(
      `INSERT INTO visits (user_id, page_id, at) VALUES ($1, $2, $3)
       ON CONFLICT (user_id, page_id) DO UPDATE SET at = EXCLUDED.at`,
      [userId, pageId, Date.now()],
    );
    const n = (visitCounts.get(userId) ?? 0) + 1;
    if (visitCounts.size > 10_000) visitCounts.clear();
    visitCounts.set(userId, n);
    if (n % PRUNE_EVERY === 0) {
      await q.run(
        `DELETE FROM visits WHERE user_id = $1 AND page_id IN
          (SELECT page_id FROM visits WHERE user_id = $1 ORDER BY at DESC OFFSET $2)`,
        [userId, MAX_VISITS_PER_USER],
      );
    }
    // The user's other tabs and devices update their sidebar Recents (only this user gets it).
    emit({ type: "recent", userId, id: pageId });
  } catch (e) {
    console.error("recordVisit failed", e);
  }
}

// ---- helpers

function clampLimit(raw: unknown, def = 20, max = 50): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return def;
  return Math.min(max, Math.floor(n));
}

/**
 * Visible to the user and not in the trash (itself or any ancestor). Returns the chain
 * from the first ancestor the user can see (parents they cannot see are not named), or null.
 */
function visibleChain(id: string, chains: Chains): ChainNode[] | null {
  const chain = chains.chain(id);
  if (!chain.length || chain[chain.length - 1].id !== id) return null;
  if (chain.some((p) => p.deletedAt)) return null;
  if (!chains.access(id)) return null;
  let start = chain.length - 1;
  while (start > 0 && chains.access(chain[start - 1].id)) start--;
  return chain.slice(start);
}

function toResult(chain: ChainNode[], snippet = ""): SearchResult {
  const p = chain[chain.length - 1];
  return {
    id: p.id,
    title: p.title,
    icon: p.icon,
    kind: p.kind,
    path: chain
      .slice(0, -1)
      .map((a) => a.title || "Untitled")
      .join(" / "),
    snippet,
    updatedAt: p.updatedAt,
    ...(p.isTemplate ? { isTemplate: true as const } : {}),
    ...(p.updatedBy ? { updatedBy: p.updatedBy } : {}),
  };
}

/** A quoted lexeme for to_tsquery: user input can never be tsquery syntax. */
const lexeme = (t: string) => `'${t.replace(/['\\]/g, (c) => (c === "'" ? "''" : "\\\\"))}'`;

/** One tsquery term per word outside quotes (a prefix) and per quoted phrase (its exact words in a row). */
function terms(pq: ParsedQuery, weight = ""): string[] {
  return [
    ...pq.loose.map((t) => `${lexeme(t)}:*${weight}`),
    ...pq.phrases.map((ws) => `(${ws.map((w) => lexeme(w) + (weight ? `:${weight}` : "")).join(" <-> ")})`),
  ];
}

/** All terms must match (like typing several words). Title only: in the title (weight A). */
function tsQuery(pq: ParsedQuery, titleOnly = false): string {
  return terms(pq, titleOnly ? "A" : "").join(" & ");
}

/** Any term, in page bodies only: which hits need a snippet. */
function bodyQuery(pq: ParsedQuery): string {
  return terms(pq, "B").join(" | ");
}

/** Any term: what to highlight in a snippet. */
function anyQuery(pq: ParsedQuery): string {
  return terms(pq).join(" | ");
}

// Private-use sentinels for snippet() so literal "<mark>" in a body can't fake a highlight.
const OPEN = "";
const CLOSE = "";

function cleanSnippet(raw: string | null): string {
  if (!raw || !raw.includes(OPEN)) return "";
  let s = raw;
  // Repeat: removing one literal tag can join its neighbors into another ("<ma<mark>rk>").
  for (let prev = ""; prev !== s; ) {
    prev = s;
    s = s.replace(/<\/?mark>/gi, "");
  }
  return s
    .replace(/\s+/g, " ")
    .trim()
    .replaceAll(OPEN, "<mark>")
    .replaceAll(CLOSE, "</mark>");
}

type Candidate = { id: string; title: string; updatedAt: number; createdAt: number; score: number; fts: boolean; tier: number; filename?: string };

/** Candidates found by words (ranked, title words weigh 10x body words) or by title substring. */
const CANDIDATES = 200;

type CandidateRow = { id: string; title: string; updated_at: number; created_at: number; rank: number | null; filename?: string };

/** SQL parameters collected while a statement is built: add(v) returns its placeholder. */
function sqlParams() {
  const values: unknown[] = [];
  return { values, add: (v: unknown) => `$${values.push(v)}` };
}

/** The date column and direction of a sort, or null for best matches. */
function sortOrder(sort: SearchSort | undefined): { col: "updated_at" | "created_at"; dir: "ASC" | "DESC" } | null {
  if (!sort || sort === "best") return null;
  return { col: sort.startsWith("created") ? "created_at" : "updated_at", dir: sort.endsWith("asc") ? "ASC" : "DESC" };
}

/**
 * The filters as extra conditions on pages `p` (each starts with AND). Access is checked later,
 * per result, as for every search: a filter only ever narrows what the user may see.
 */
function filterConditions(f: SearchFilters, add: (v: unknown) => string): string {
  const where: string[] = [];
  if (f.kind) where.push(`p.kind = ${add(f.kind)}`);
  if (f.createdBy?.length) where.push(`p.created_by = ANY(${add(f.createdBy)}::text[])`);
  if (f.from !== undefined || f.to !== undefined) {
    const from = add(f.from ?? 0);
    const to = add(f.to ?? Number.MAX_SAFE_INTEGER);
    // "Date" means created or edited in the range.
    where.push(`((p.created_at >= ${from} AND p.created_at < ${to}) OR (p.updated_at >= ${from} AND p.updated_at < ${to}))`);
  }
  if (f.in?.length) {
    where.push(`p.id IN (
      WITH RECURSIVE sub(id) AS (
        SELECT unnest(${add(f.in)}::text[])
        UNION
        SELECT c.id FROM pages c JOIN sub ON c.parent_id = sub.id
      ) SELECT id FROM sub)`);
  }
  return where.map((w) => ` AND ${w}`).join("");
}

/**
 * One query: full-text hits (GIN index on search.tsv), plus pages whose title contains the text
 * (pg_trgm index) for very short queries, queries without words, or when no page has the words.
 * A query with a quoted phrase is never widened to title substrings.
 */
async function candidates(workspaceId: string, pq: ParsedQuery, f: SearchFilters, offset: number): Promise<CandidateRow[]> {
  const pattern = `%${pq.text.replace(/[\\%_]/g, (c) => "\\" + c)}%`;
  const short = [...pq.text].length <= 2;
  const order = sortOrder(f.sort);
  const likeSql = (add: (v: unknown) => string) =>
    `SELECT p.id, p.title, p.updated_at, p.created_at, NULL::real AS rank, NULL::text AS filename FROM pages p
     WHERE p.workspace_id = ${add(workspaceId)} AND p.deleted_at IS NULL AND p.title ILIKE ${add(pattern)} ESCAPE '\\'${filterConditions(f, add)}
     ORDER BY ${order ? `p.${order.col} ${order.dir}` : "p.updated_at DESC"}, p.id LIMIT ${CANDIDATES} OFFSET ${offset}`;
  const likeOnly = () => {
    const p = sqlParams();
    return q.all<CandidateRow>(likeSql(p.add), p.values);
  };
  if (!pq.tokens.length) return likeOnly();
  try {
    const p = sqlParams();
    const tsq = `to_tsquery('literacy_search', ${p.add(tsQuery(pq, f.titleOnly))})`;
    // A filename is a line of its own. Only check for an exact line on full-text hits,
    // to rank and display the original name without widening the indexed search.
    const file = !f.titleOnly && !pq.phrases.length && /^[^/\\<>\r\n]+\.[a-z0-9_-]{1,32}$/i.test(pq.text);
    let filename = "NULL::text";
    if (file) {
      const literal = pq.text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      filename = `substring(s.body from ${p.add(`(?in)^${literal}$`)})`;
    }
    const best = file ? "filename NULLS LAST, rank DESC" : "rank DESC";
    const fts = `SELECT p.id, p.title, p.updated_at, p.created_at, ts_rank('{0, 0, 0.1, 1}', s.tsv, ${tsq}) AS rank, ${filename} AS filename
         FROM search s JOIN pages p ON p.id = s.page_id
         WHERE s.tsv @@ ${tsq} AND s.workspace_id = ${p.add(workspaceId)} AND p.deleted_at IS NULL${filterConditions(f, p.add)}
         ORDER BY ${order ? `p.${order.col} ${order.dir}` : best}, p.id LIMIT ${CANDIDATES} OFFSET ${offset}`;
    if (pq.phrases.length) return await q.all<CandidateRow>(fts, p.values);
    return await q.all<CandidateRow>(
      `WITH fts AS (${fts})
       SELECT * FROM fts
       UNION ALL
       SELECT * FROM (${likeSql(p.add)}) lk WHERE ${p.add(short)} OR NOT EXISTS (SELECT 1 FROM fts)`,
      p.values,
    );
  } catch (e) {
    // Should not happen with quoted terms, but a bad query must never fail the search.
    console.error("search: full-text query failed", e);
    return pq.phrases.length ? [] : likeOnly();
  }
}

const HEADLINE = `StartSel=${OPEN}, StopSel=${CLOSE}, MaxWords=14, MinWords=6, ShortWord=0, MaxFragments=1, FragmentDelimiter=""`;

/**
 * Highlighted body snippets for the given hits (only those whose body has one of the words):
 * one query, run only for the results shown. "…" marks text cut off before or after.
 */
async function snippets(ids: string[], pq: ParsedQuery): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!ids.length || !pq.tokens.length) return out;
  // ts_headline can treat a dotted name as a single host and miss an extension-only hit.
  const ext = /^\.?([a-z0-9]{2,8})$/i.exec(pq.text)?.[1];
  const rows = await q.all<{ id: string; h: string; at: number; len: number; total: number; filename: string | null }>(
    `SELECT id, h, strpos(body, plain) AS at, length(plain) AS len, length(body) AS total,
       CASE WHEN $7::text IS NOT NULL AND strpos(h, $5) = 0 THEN substring(body from $7) END AS filename
     FROM (
       SELECT s.page_id AS id, s.body, x.h, replace(replace(x.h, $5, ''), $6, '') AS plain
       FROM search s
       -- OFFSET 0 keeps the headline computed once per row (not once per use of h).
       CROSS JOIN LATERAL (SELECT ts_headline('literacy_search', s.body, to_tsquery('literacy_search', $3), $4) AS h OFFSET 0) x
       WHERE s.page_id = ANY($1::text[]) AND s.tsv @@ to_tsquery('literacy_search', $2)
     ) t`,
    [ids, bodyQuery(pq), anyQuery(pq), HEADLINE, OPEN, CLOSE, ext ? `(?in)^[^/[:cntrl:]]{1,180}[.]${ext}$` : null],
  );
  for (const r of rows) {
    if (r.filename) {
      out.set(r.id, cleanSnippet(OPEN + r.filename + CLOSE));
      continue;
    }
    const clean = cleanSnippet(r.h);
    if (!clean) continue;
    const before = r.at > 1 ? "…" : "";
    const after = r.at > 0 && r.at + r.len - 1 < r.total ? "…" : "";
    out.set(r.id, before + clean + after);
  }
  return out;
}

/** True when a filter narrows the results (a sort alone does not). */
export function hasFilters(f: SearchFilters): boolean {
  return !!(f.titleOnly || f.createdBy?.length || f.in?.length || f.from !== undefined || f.to !== undefined);
}

/**
 * Search one workspace (the current one): other workspaces' pages never show up, even ones the user can open.
 * Without text, filters alone list the pages they match (most recently edited first, unless sorted).
 */
export async function searchPages(
  userId: string,
  rawQ: string,
  limit: number,
  workspaceId = currentWorkspace(),
  filters: SearchFilters = {},
): Promise<SearchResult[]> {
  const parsed = parseQuery(rawQ.trim().slice(0, 200));
  const pq = { ...parsed, tokens: parsed.tokens.slice(0, 12), loose: parsed.loose.slice(0, 12), phrases: parsed.phrases.slice(0, 6) };
  const text = pq.text;
  if (!text && !hasFilters(filters)) return [];
  const f = { ...filters };
  if (f.in?.length) {
    // "In" pages the user cannot open are ignored; with none left there is nothing to search.
    const ok = await Promise.all(f.in.map((id) => pageAccess(id, userId)));
    f.in = f.in.filter((_, i) => ok[i]);
    if (!f.in.length) return [];
  }
  const order = sortOrder(f.sort);

  const fq = fold(text);
  const ftoks = pq.tokens.map(fold);
  const wantSnippet = (c: Candidate) => c.fts && !c.filename && !f.titleOnly;

  // Access and breadcrumbs for the best candidates in one query, snippets for the likely
  // results at the same time. Rarely, inaccessible pages push the results further down the list.
  const out: { chain: ChainNode[]; c: Candidate }[] = [];
  const batch = Math.max(limit * 2, 40);
  let snips = new Map<string, string>();
  let guessed = new Set<string>();
  // Bound each candidate read, not the number of private matches we can skip.
  // Both SQL branches use a stable ID tie-breaker and may overlap.
  const selected = new Set<string>();
  for (let offset = 0; out.length < limit; offset += CANDIDATES) {
    const rows = await candidates(workspaceId, pq, f, offset);
    const byId = new Map<string, Candidate>();
    for (const r of rows) {
      if (byId.has(r.id) || selected.has(r.id)) continue;
      const titleTier = text && !order ? tierForFolded(fold(r.title), fq, ftoks) : 0;
      byId.set(r.id, {
        id: r.id,
        title: r.title,
        updatedAt: r.updated_at,
        createdAt: r.created_at,
        // Lower is better, like a distance; title-only matches come after word matches of the same tier.
        score: r.rank === null ? Number.POSITIVE_INFINITY : -r.rank,
        fts: r.rank !== null,
        filename: r.filename,
        tier: r.filename ? Math.min(titleTier, 1) : titleTier,
      });
    }
    const sorted = [...byId.values()].sort(
      order
        ? (a, b) => {
            const [x, y] = order.col === "created_at" ? [a.createdAt, b.createdAt] : [a.updatedAt, b.updatedAt];
            return order.dir === "ASC" ? x - y : y - x;
          }
        : (a, b) => (text ? compareTitles(a.tier, a.title, b.tier, b.title) : 0) || a.score - b.score || b.updatedAt - a.updatedAt,
    );
    for (let i = 0; i < sorted.length && out.length < limit; i += batch) {
      const slice = sorted.slice(i, i + batch);
      const guess = offset === 0 && i === 0 ? sorted.slice(0, limit).filter(wantSnippet).map((c) => c.id) : [];
      const sliceIds = slice.map((c) => c.id);
      const [chains, found] = await Promise.all([loadChains(userId, sliceIds), snippets(guess, pq)]);
      if (offset === 0 && i === 0) {
        snips = found;
        guessed = new Set(guess);
      }
      for (const c of slice) {
        if (out.length >= limit) break;
        const chain = visibleChain(c.id, chains);
        if (chain) {
          selected.add(c.id);
          out.push({ chain, c });
        }
      }
    }
    if (rows.length < CANDIDATES) break;
  }
  const missing = out.filter(({ c }) => wantSnippet(c) && !guessed.has(c.id)).map(({ c }) => c.id);
  if (missing.length) for (const [id, s] of await snippets(missing, pq)) snips.set(id, s);
  return out.map(({ chain, c }) => toResult(chain, c.filename ? `<mark>${c.filename}</mark>` : snips.get(c.id) ?? ""));
}

/** Recent results also carry the page cover (Home shows it on the cards) and when the user last opened the page. */
type RecentResult = SearchResult & { cover: string | null; visitedAt: number };

function toRecent(chain: ChainNode[], at: number): RecentResult {
  return { ...toResult(chain), cover: chain[chain.length - 1].cover, visitedAt: at };
}

/** Visible, live pages among `sql`'s rows (columns id and at, in its order), with breadcrumbs: two queries at once. */
async function visibleInOrder(userId: string, sql: string, params: unknown[], limit: number) {
  // $1 is the user in both queries (loadChains uses it for permissions).
  const [rows, chains] = await Promise.all([q.all<{ id: string; at: number }>(sql, [userId, ...params]), loadChains(userId, sql, params)]);
  const out: RecentResult[] = [];
  for (const { id, at } of rows) {
    if (out.length >= limit) break;
    const chain = visibleChain(id, chains);
    if (chain) out.push(toRecent(chain, at));
  }
  return out;
}

export async function recentPages(userId: string, limit: number, workspaceId = currentWorkspace()): Promise<SearchResult[]> {
  const n = limit * 3 + 20;
  // New workspaces have no visit history. A seeded page's edit time isn't a visit.
  return visibleInOrder(
    userId,
    `SELECT v.page_id AS id, v.at FROM visits v JOIN pages p ON p.id = v.page_id
     WHERE v.user_id = $1 AND p.workspace_id = $2 AND p.deleted_at IS NULL ORDER BY v.at DESC LIMIT $3`,
    [workspaceId, n],
    limit,
  );
}

/** The filters of a GET /api/search request (see SearchFilters). Anything malformed is ignored. */
function parseFilters(query: Record<string, unknown>): SearchFilters {
  const ids = (v: unknown) =>
    typeof v === "string"
      ? v
          .split(",")
          .map((x) => x.trim())
          .filter((x) => x && x.length <= 64)
          .slice(0, 50)
      : [];
  const time = (v: unknown) => {
    const n = typeof v === "string" && v ? Number(v) : NaN;
    return Number.isSafeInteger(n) && n >= 0 ? n : undefined;
  };
  const f: SearchFilters = {};
  if (query.titleOnly === "1" || query.titleOnly === "true") f.titleOnly = true;
  const createdBy = ids(query.createdBy);
  if (createdBy.length) f.createdBy = createdBy;
  const within = ids(query.in);
  if (within.length) f.in = within;
  const from = time(query.from);
  const to = time(query.to);
  if (from !== undefined) f.from = from;
  if (to !== undefined) f.to = to;
  if (typeof query.sort === "string" && (SEARCH_SORTS as readonly string[]).includes(query.sort)) f.sort = query.sort as SearchSort;
  if (query.kind === "page" || query.kind === "database") f.kind = query.kind;
  return f;
}

// ---- routes

searchRouter.get("/search", async (req, res) => {
  const text = typeof req.query.q === "string" ? req.query.q : "";
  try {
    res.json(await searchPages(req.user!.id, text, clampLimit(req.query.limit), req.workspaceId, parseFilters(req.query)));
  } catch (e) {
    console.error("search failed", e);
    res.json([]);
  }
});

// A short, plain-text preview of the highlighted result. No editor session,
// visit or attachment fetch. Never include a hidden parent or database row.
searchRouter.get("/search/preview/:id", async (req, res) => {
  const id = req.params.id;
  const user = req.user!.id;
  const ws = req.workspaceId!;
  const chain = visibleChain(id, await loadChains(user, [id]));
  const page = chain?.at(-1);
  res.set("Cache-Control", "private, no-store");
  if (!page || page.workspaceId !== ws) return res.status(404).json({ error: "Not found" });
  if (page.kind === "database") {
    const rows = await q.values<string>(
      "SELECT id FROM pages WHERE database_id = $1 AND workspace_id = $2 AND deleted_at IS NULL ORDER BY position, id LIMIT 20",
      [id, ws],
    );
    const chains = await loadChains(user, rows);
    return res.json({ rows: rows.filter(row => visibleChain(row, chains)).slice(0, 8)
      .map(row => chains.nodes.get(row)!.title.slice(0, 140)) });
  }
  const text = await q.value<string>(
    "SELECT left(body, 1200) FROM search WHERE page_id = $1 AND workspace_id = $2", [id, ws]);
  res.json({ text: text ?? "" });
});

searchRouter.get("/recent", async (req, res) => {
  try {
    res.json(await recentPages(req.user!.id, clampLimit(req.query.limit, 12), req.workspaceId));
  } catch (e) {
    console.error("recent failed", e);
    res.json([]);
  }
});

/**
 * Record that the user opened a page and answer with the recent list, in one round trip. The
 * app calls it on every navigation. It is the only place visits are recorded: GET /api/pages/:id
 * is also used to refresh and prefetch pages, which are not visits.
 */
searchRouter.post("/recent", async (req, res) => {
  const id = req.body?.id;
  if (typeof id !== "string" || !id || !(await pageAccess(id, req.user!.id))) return res.status(404).json({ error: "Not found" });
  // Stored before the list is read, so the page just opened is in it.
  await Promise.all([recordVisit(req.user!.id, id), recordPageView(req.user!.id, id)]);
  try {
    res.json(await recentPages(req.user!.id, clampLimit(req.body?.limit, 12), req.workspaceId));
  } catch (e) {
    console.error("recent failed", e);
    res.json([]);
  }
});
