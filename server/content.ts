// Page content helpers: Y.Doc state <-> BlockNote blocks, text extraction,
// search indexing and link tracking.
import * as Y from "yjs";
import { ServerBlockNoteEditor } from "@blocknote/server-util";
import { getDocument } from "@blocknote/server-util/dom";
import { CommentMark } from "@blocknote/core/comments";
import { schema, DOC_FRAGMENT, setPageResolver, setUserResolver } from "../shared/schema.ts";
import { atomic, loadChains, lock, q, tx } from "./db.ts";
import { assertDocLimits, assertDocSize } from "./docLimits.ts";
import { outsideTransaction } from "./pg.ts";
import { contentRefs } from "../shared/contentRefs.ts";
import { dateLabel } from "../shared/blocks.ts";

export { contentRefs };

// ---------------------------------------------------------------------------
// Names in content (page mentions, @-mentions). Text extraction and exports run synchronously
// inside BlockNote, so names are loaded beforehand:
// - people's names are the same for every reader: prefetchNames() loads them into a small cache;
// - which title a page mention shows depends on the reader: pageTitles() loads the titles with
//   that reader's access (one query), and each conversion is given them. Text built for no
//   reader in particular (the search index) leaves page mentions out, so a page's index entry
//   never holds the title of another page, which its readers may not be allowed to see.

type PageName = { title: string; icon: string | null; exists: boolean };
/** How a mention shows a page the reader cannot open or that is in the trash (as in the app). */
const HIDDEN_PAGE: PageName = Object.freeze({ title: "Deleted page", icon: null, exists: false });
/** Titles of mentioned pages as one reader may see them (see pageTitles()). */
export type PageTitles = (pageId: unknown) => PageName;

const userNames = new Map<string, { name: string }>();
const CACHE_MAX = 20_000;

// The titles the conversion running right now shows: set only while one runs (synchronously),
// so concurrent requests for other readers never see them. Outside a conversion, none.
let reading: PageTitles | null = null;
setPageResolver((id) => (reading ? reading(id) : HIDDEN_PAGE));
// Person mentions show live names in Markdown exports (agents) too.
setUserResolver((id) => userNames.get(id));

/** Load the names of the people blocks @-mention (one query; none when there are no mentions). */
export async function prefetchNames(blocks: unknown) {
  const { users } = contentRefs(blocks);
  if (!users.size) return;
  if (userNames.size + users.size > CACHE_MAX) userNames.clear();
  const rows = await q.all<{ id: string; name: string }>("SELECT id, name FROM users WHERE id = ANY($1::text[])", [[...users]]);
  for (const r of rows) userNames.set(r.id, { name: r.name });
}

/**
 * Titles of the pages blocks mention (or embed), as `viewer` may see them: pages they cannot
 * open, or in the trash, show as "Deleted page". One query (none without page mentions).
 */
export async function pageTitles(blocks: unknown, viewer: string): Promise<PageTitles> {
  const ids = [...contentRefs(blocks).pages];
  if (!ids.length) return () => HIDDEN_PAGE;
  const { nodes, access } = await loadChains(viewer, ids);
  return (id) => {
    const p = typeof id === "string" ? nodes.get(id) : undefined;
    return p && !p.deletedAt && access(p.id) ? { title: p.title || "Untitled", icon: p.icon, exists: true } : HIDDEN_PAGE;
  };
}

// Markdown/HTML conversion needs a DOM on the server.
// The comment mark must be known, or conversion fails on commented text.
export const editor = ServerBlockNoteEditor.create(
  { schema, _tiptapOptions: { extensions: [CommentMark] } } as any,
  getDocument(),
);
export type AnyBlock = any;

/** A page's stored Yjs state (one indexed read), or null when it has none yet. */
export async function loadDocState(pageId: string): Promise<Uint8Array | null> {
  const state = await q.value<Buffer>("SELECT state FROM docs WHERE page_id = $1", [pageId]);
  return state ? new Uint8Array(state.buffer, state.byteOffset, state.byteLength) : null;
}

/** Validate before publishing content to storage, history or another editor. */
export function checkedState(doc: Y.Doc) {
  const state = Y.encodeStateAsUpdate(doc);
  assertDocLimits(doc, state);
  return state;
}

export async function saveDocState(pageId: string, doc: Y.Doc) {
  const state = checkedState(doc);
  await q.run("INSERT INTO docs (page_id, state) VALUES ($1, $2) ON CONFLICT (page_id) DO UPDATE SET state = EXCLUDED.state", [
    pageId,
    Buffer.from(state.buffer, state.byteOffset, state.byteLength),
  ]);
}

// Live documents (Hocuspocus): the version of the stored row each one last read or wrote, as
// PostgreSQL's xmin (it changes with every write of the row). While it is unchanged, nobody
// else wrote the page, and a save writes the live state without reading the stored one.
const liveVersions = new WeakMap<Y.Doc, string>();

/** Load a page's stored state into a live document (one indexed read). */
export async function loadLiveDoc(pageId: string, doc: Y.Doc) {
  const row = await q.maybe<{ state: Buffer; v: string }>("SELECT state, xmin::text AS v FROM docs WHERE page_id = $1", [pageId]);
  if (!row) return;
  assertDocSize(row.state);
  Y.applyUpdate(doc, row.state);
  assertDocLimits(doc, row.state);
  liveVersions.set(doc, row.v);
}

// A valid edit can exceed the limit when combined with another writer's
// changes. Check the result before applying anything to the live document.
function checkedMerge(state: Uint8Array, update: Uint8Array) {
  const merged = Y.mergeUpdates([state, update]);
  assertDocSize(merged);
  const copy = new Y.Doc();
  try {
    Y.applyUpdate(copy, merged);
    assertDocLimits(copy, merged);
    return merged;
  } finally {
    copy.destroy();
  }
}

/**
 * Store a live document (plus `change`, an update not applied to it yet). What another writer
 * stored since this document last read or wrote the row (another server, say) is applied to
 * the document first, so it is never overwritten (and open editors get it). Saves of one page
 * take turns, on every server. Also marks the page edited. Returns the stored state, or null
 * when the page is gone or became a database while the edit was in flight.
 */
export async function storeLiveDoc(
  pageId: string,
  doc: Y.Doc,
  userId: string | null,
  change?: Uint8Array,
  checkRevision?: () => void,
): Promise<Uint8Array | null> {
  return tx(async () => {
    await lock("doc", pageId);
    const v = await q.value<string>("SELECT xmin::text FROM docs WHERE page_id = $1", [pageId]);
    if (v !== null && v !== liveVersions.get(doc)) {
      const stored = await loadDocState(pageId);
      // Outside the transaction: what the update sets off (a later save) must not join it.
      if (stored) {
        checkedMerge(Y.encodeStateAsUpdate(doc), stored);
        outsideTransaction(() => Y.applyUpdate(doc, stored));
      }
    }
    // Check under the document lock after merging any other writer's save.
    checkRevision?.();
    const state = change ? checkedMerge(Y.encodeStateAsUpdate(doc), change) : checkedState(doc);
    const written = await q.value<string>(
      `WITH p AS (UPDATE pages SET updated_at = $3, updated_by = $4 WHERE id = $1 AND kind = 'page' RETURNING id)
       INSERT INTO docs (page_id, state) SELECT id, $2 FROM p
       ON CONFLICT (page_id) DO UPDATE SET state = EXCLUDED.state RETURNING xmin::text`,
      [pageId, Buffer.from(state.buffer, state.byteOffset, state.byteLength), Date.now(), userId],
    );
    if (written === null) return null;
    // If a live edit arrived during the query, roll back the tentative write.
    checkRevision?.();
    // The row holds more than the document until the change is applied to it: read it next time.
    if (change) liveVersions.delete(doc);
    else liveVersions.set(doc, written);
    return state;
  });
}

export async function loadYDoc(pageId: string): Promise<Y.Doc> {
  const doc = new Y.Doc();
  const state = await loadDocState(pageId);
  if (state) Y.applyUpdate(doc, state);
  return doc;
}

/**
 * Never convert the live collaborative document: y-prosemirror deletes any
 * element it cannot convert, and that deletion would sync to every client.
 * Always convert a detached copy.
 */
export function docBlocks(doc: Y.Doc): AnyBlock[] {
  const copy = new Y.Doc();
  try {
    Y.applyUpdate(copy, checkedState(doc));
    return editor.yDocToBlocks(copy, DOC_FRAGMENT);
  } finally {
    copy.destroy();
  }
}

export async function pageBlocks(pageId: string): Promise<AnyBlock[]> {
  return docBlocks(await loadYDoc(pageId));
}

/** Replace a page's content with blocks (used by import and templates). */
export async function setPageBlocks(pageId: string, blocks: AnyBlock[]) {
  const doc = editor.blocksToYDoc(blocks, DOC_FRAGMENT);
  try {
    await saveDocState(pageId, doc);
  } finally {
    doc.destroy();
  }
}

/**
 * Untick every checklist item of a page (a repeating task's next one starts fresh). Edits the
 * stored document in place, so everything else (comments included) stays as it is. Only for a
 * page nobody has open yet (a copy just made).
 */
export async function uncheckDoc(pageId: string) {
  const state = await loadDocState(pageId);
  if (!state) return;
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, state);
    let changed = false;
    const walk = (node: Y.XmlFragment | Y.XmlElement) => {
      for (const child of node.toArray()) {
        if (!(child instanceof Y.XmlElement)) continue;
        if (child.nodeName === "checkListItem") {
          const checked = child.getAttribute("checked") as unknown;
          if (checked === true || checked === "true") {
            child.setAttribute("checked", false as unknown as string);
            changed = true;
          }
        }
        walk(child);
      }
    };
    doc.transact(() => walk(doc.getXmlFragment(DOC_FRAGMENT)));
    if (changed) await saveDocState(pageId, doc);
  } finally {
    doc.destroy();
  }
}

/** Copy content (including comments) from one page to another (one statement). */
export async function copyDoc(fromId: string, toId: string) {
  await q.run(
    "INSERT INTO docs (page_id, state) SELECT $2, state FROM docs WHERE page_id = $1 ON CONFLICT (page_id) DO UPDATE SET state = EXCLUDED.state",
    [fromId, toId],
  );
}

export async function markdownToBlocks(md: string): Promise<AnyBlock[]> {
  return editor.tryParseMarkdownToBlocks(md);
}

/** Markdown of blocks for one reader: page mentions as `titles` shows them (see pageTitles()). */
export async function blocksToMarkdown(blocks: AnyBlock[], titles: PageTitles): Promise<string> {
  await prefetchNames(blocks);
  // BlockNote renders the blocks inside this call, synchronously: only its result is awaited.
  const prev = reading;
  reading = titles;
  try {
    return editor.blocksToMarkdownLossy(blocks);
  } finally {
    reading = prev;
  }
}

function inlineText(content: any, titles?: PageTitles): string {
  if (!content) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((c) => {
        if (c.type === "text") return c.text;
        if (c.type === "link") return inlineText(c.content, titles);
        if (c.type === "pageMention") return titles ? titles(c.props?.pageId).title : "";
        if (c.type === "mention") return `@${userNames.get(c.props.user)?.name ?? ""}`;
        if (c.type === "inlineEquation") return c.props?.expression ?? "";
        if (c.type === "linkMention") return c.props?.title || c.props?.url || "";
        if (c.type === "dateMention") return `@${dateLabel(c.props?.date ?? "", c.props?.time ?? "", null)}`;
        return "";
      })
      .join("");
  }
  if (content.type === "tableContent") {
    return content.rows.map((r: any) => r.cells.map((cell: any) => inlineText(cell.content ?? cell, titles)).join(" ")).join("\n");
  }
  return "";
}

const PROP_TEXT: Record<string, string[]> = {
  // Index the visible name, never the storage key or a signed download URL.
  file: ["name", "caption"],
  image: ["name", "caption"],
  audio: ["name", "caption"],
  video: ["name", "caption"],
  equation: ["expression"],
  bookmark: ["title", "description", "url"],
  embed: ["url"],
  page: [],
};

/**
 * Plain text of blocks: @-mentions as the names prefetchNames() loaded, page mentions as
 * `titles` shows them to one reader (see pageTitles()). Without `titles` (the search index,
 * the same for every reader) page mentions are left out. Use blocksToText() unless the
 * names were just loaded (bulk work).
 */
export function blocksToTextLoaded(blocks: AnyBlock[], titles?: PageTitles): string {
  const out: string[] = [];
  const walk = (bs: AnyBlock[]) => {
    for (const b of bs) {
      const t = inlineText(b.content, titles);
      if (t) out.push(t);
      // Blocks whose text is in their props (equations, bookmarks, captions).
      const keys = PROP_TEXT[b.type] ?? ["caption"];
      for (const k of keys) if (typeof b.props?.[k] === "string" && b.props[k]) out.push(b.props[k]);
      if (b.children?.length) walk(b.children);
    }
  };
  walk(blocks);
  return out.join("\n");
}

/** Plain text of blocks for the search index: @-mentions as names, page mentions left out. */
export async function blocksToText(blocks: AnyBlock[]): Promise<string> {
  await prefetchNames(blocks);
  return blocksToTextLoaded(blocks);
}

export function blocksToLinks(blocks: AnyBlock[]): string[] {
  const ids = new Set<string>();
  const inl = (content: any) => {
    if (!Array.isArray(content)) return;
    for (const c of content) {
      if (c.type === "pageMention" && c.props?.pageId) ids.add(c.props.pageId);
      if (c.type === "link") {
        const m = /\/p\/([a-z0-9]+)/.exec(c.href ?? "");
        if (m) ids.add(m[1]);
        inl(c.content);
      }
    }
  };
  const walk = (bs: AnyBlock[]) => {
    for (const b of bs) {
      if (b.type === "page" && b.props?.pageId) ids.add(b.props.pageId);
      inl(b.content);
      if (b.children?.length) walk(b.children);
    }
  };
  walk(blocks);
  return [...ids];
}

/**
 * Search keeps at most this much of a page's text: PostgreSQL's tsvector is limited to 1 MB,
 * and nobody searches the end of a book-length page.
 */
export const SEARCH_BODY_MAX = 200_000;

/** Re-index title + body for search. Body text may be passed when already computed. */
export async function indexPage(pageId: string, body?: string) {
  if (body === undefined) {
    const live = await q.value("SELECT 1 FROM pages WHERE id = $1 AND deleted_at IS NULL", [pageId]);
    if (!live) {
      await q.run("DELETE FROM search WHERE page_id = $1", [pageId]);
      return;
    }
    body = await blocksToText(await pageBlocks(pageId));
  }
  // FOR SHARE: a rename or trash still being saved is waited for, and its title (or trash state)
  // is what goes in. A plain read would take the old title and could write it over the new one.
  const n = await q.run(
    `INSERT INTO search (page_id, workspace_id, title, body)
     SELECT id, workspace_id, left(title, 10000), $2 FROM pages WHERE id = $1 AND deleted_at IS NULL FOR SHARE
     ON CONFLICT (page_id) DO UPDATE SET workspace_id = EXCLUDED.workspace_id, title = EXCLUDED.title, body = EXCLUDED.body`,
    [pageId, body.slice(0, SEARCH_BODY_MAX)],
  );
  if (!n) await q.run("DELETE FROM search WHERE page_id = $1", [pageId]);
}

export async function setLinks(pageId: string, targets: string[]) {
  const to = [...new Set(targets)].filter((t) => t !== pageId);
  await atomic(async () => {
    await q.run("DELETE FROM links WHERE source_id = $1", [pageId]);
    if (to.length) {
      await q.run(
        "INSERT INTO links (source_id, target_id) SELECT $1, unnest($2::text[]) ON CONFLICT DO NOTHING",
        [pageId, to],
      );
    }
  });
}

type StoredListener = (pageId: string, blocks: AnyBlock[]) => void | Promise<void>;
const storedListeners: StoredListener[] = [];

/** Features (e.g. search) subscribe to content saves here. */
export function onContentStored(fn: StoredListener) {
  storedListeners.push(fn);
}

/** Called after page content is saved (collab or server-side writes). */
export async function contentStored(pageId: string, doc?: Y.Doc) {
  try {
    const blocks = doc ? docBlocks(doc) : await pageBlocks(pageId);
    const text = await blocksToText(blocks);
    // A savepoint inside a caller's transaction: a failure here (caught below) must not leave
    // that transaction unusable.
    await tx(async () => {
      await indexPage(pageId, text);
      await setLinks(pageId, blocksToLinks(blocks));
    });
    for (const l of storedListeners) await l(pageId, blocks);
  } catch (e) {
    console.error("post-save processing failed for", pageId, e);
  }
}
