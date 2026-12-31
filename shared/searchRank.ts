// How a page title ranks for a search query. The server ranks its results with it
// (server/features/search.ts) and Cmd+K ranks the sidebar's pages with it while the server's
// answer is on its way, so both put titles in the same order.

/** Lowercase and strip diacritics, roughly like SQLite FTS5's unicode61 remove_diacritics. */
export function fold(s: string): string {
  return s.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
}

/** Characters unicode61 treats as part of a token. Everything else separates tokens. */
export const TOKEN_RE = /[\p{L}\p{N}\p{M}\p{Co}]+/gu;

export function tokenize(q: string): string[] {
  return q.normalize("NFC").match(TOKEN_RE) ?? [];
}

/** A search query as typed: words match as prefixes, "quoted phrases" as those exact words in a row. */
export type ParsedQuery = {
  /** The query without its quote marks (what titles are compared with). */
  text: string;
  /** Every word, quoted or not. */
  tokens: string[];
  /** Words outside quotes. */
  loose: string[];
  /** The words of each quoted phrase. */
  phrases: string[][];
};

const QUOTED_RE = /["\u201C]([^"\u201C\u201D]+)["\u201D]/g;

export function parseQuery(q: string): ParsedQuery {
  if (!/["\u201C]/.test(q)) {
    const tokens = tokenize(q);
    return { text: q.trim(), tokens, loose: tokens, phrases: [] };
  }
  const phrases: string[][] = [];
  const rest = q.replace(QUOTED_RE, (_m, inner: string) => {
    const words = tokenize(inner);
    if (words.length) phrases.push(words);
    return " ";
  });
  const text = q.replace(/["\u201C\u201D]/g, " ").replace(/\s+/g, " ").trim();
  return { text, tokens: tokenize(text), loose: tokenize(rest), phrases };
}

/** True when every phrase (folded words) appears in `words` (folded) as whole words in a row. */
export function hasPhrases(words: string[], phrases: string[][]): boolean {
  return phrases.every((ph) => {
    for (let i = 0; i + ph.length <= words.length; i++) {
      let ok = true;
      for (let j = 0; j < ph.length && ok; j++) ok = words[i + j] === ph[j];
      if (ok) return true;
    }
    return false;
  });
}

export const SEARCH_SORTS = ["best", "edited_desc", "edited_asc", "created_desc", "created_asc"] as const;
export type SearchSort = (typeof SEARCH_SORTS)[number];

/** Cmd+K's filters. GET /api/search takes them as titleOnly=1, createdBy=a,b, in=a,b, from, to (ms), sort. */
export type SearchFilters = {
  /** Match page titles only (page content is ignored). */
  titleOnly?: boolean;
  /** User ids: pages created by any of them. */
  createdBy?: string[];
  /** Page ids: those pages and everything under them. */
  in?: string[];
  /** Created or edited at or after this time (ms). */
  from?: number;
  /** Created or edited before this time (ms). */
  to?: number;
  sort?: SearchSort;
  /** Only pages of this kind (the database block's picker lists databases). Narrows a text search only. */
  kind?: "page" | "database";
};

/** Tier for a title that is already folded; `fq` is the folded query, `ftoks` its folded tokens. */
export function tierForFolded(t: string, fq: string, ftoks: string[]): number {
  if (!t) return 5;
  if (t === fq) return 0;
  if (t.startsWith(fq)) return 1;
  const words: string[] = t.match(TOKEN_RE) ?? [];
  if (ftoks.length && ftoks.every((tok) => words.some((w) => w.startsWith(tok)))) return 2;
  if (fq && t.includes(fq)) return 3;
  return 4; // Body only.
}

export const TITLE_MATCH_TIER = 3;

/** Match position first, then shorter titles. Callers break ties by relevance and recency. */
export function compareTitles(aTier: number, a: string, bTier: number, b: string) {
  return aTier - bTier || a.length - b.length;
}
