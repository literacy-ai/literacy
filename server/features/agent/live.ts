// Reading and editing page content for agents. Every write goes through the
// live Hocuspocus document, so open editors update instantly. Reads use the
// live document when it is loaded (it may be ahead of the database).
//
// Never convert the live Y.Doc with yDocToBlocks: always docBlocks() (a copy).
import crypto from "node:crypto";
import * as Y from "yjs";
import type { Hocuspocus } from "@hocuspocus/server";
import { YjsThreadStore } from "@blocknote/core/yjs";
import { DefaultThreadStoreAuth } from "@blocknote/core/comments";
import { previewUrl } from "../../../shared/blocks.ts";
import { currentPageId } from "../../../shared/pageUrl.ts";
import { pageLinkParagraph } from "../../../shared/linkStyles.ts";
import { DOC_FRAGMENT, THREADS_MAP, schema } from "../../../shared/schema.ts";
import {
  blocksToMarkdown,
  blocksToTextLoaded,
  contentStored,
  docBlocks,
  editor,
  loadLiveDoc,
  loadYDoc,
  markdownToBlocks,
  pageTitles,
  prefetchNames,
  saveDocState,
  storeLiveDoc,
  type PageTitles,
} from "../../content.ts";
import { atLeast, currentWorkspace, getPage, getUsers, loadChains, lock, lockLiveParent, lockMembers, lockPermissions, pageAccess, q, tx } from "../../db.ts";
import { MAX_BLOCK_DEPTH, DocumentLimitError } from "../../docLimits.ts";
import { LOCKED, forbiddenMessage, lockedMessage } from "../../guard.ts";
import type { AccessLevel, Page, User } from "../../../shared/types.ts";
import { keepAgentVersion, snapshot } from "../../history.ts";
import { AgentError, PUBLIC_URL } from "./common.ts";
import { commentAttr, commentSpans, isCommentKey, keepComments, textNodes, textOf } from "./commentMarks.ts";
import { commentBody, type CommentInline } from "./commentText.ts";

export { AgentError, commentAttr, textNodes };

let hocuspocus: Hocuspocus | null = null;
export function setAgentHocuspocus(h: Hocuspocus) {
  hocuspocus = h;
}

// ---------------------------------------------------------------------------
// Reading

/** The live document if someone has it open, else the stored state (one indexed read). Read only. */
export async function readDoc(pageId: string): Promise<Y.Doc> {
  return (hocuspocus?.documents.get(pageId) as Y.Doc | undefined) ?? (await loadYDoc(pageId));
}

export async function readBlocks(pageId: string): Promise<any[]> {
  return docBlocks(await readDoc(pageId));
}

// State vectors alone miss deletions. A snapshot also covers the delete set,
// including edits in the open document that haven't reached PostgreSQL yet.
function revisionOf(pageId: string, doc: Y.Doc) {
  return crypto.createHash("sha256").update(pageId).update(Y.encodeSnapshot(Y.snapshot(doc))).digest("hex");
}

function checkRevision(pageId: string, doc: Y.Doc, expected?: string) {
  if (expected !== undefined && expected !== revisionOf(pageId, doc)) {
    throw new AgentError(409, "Page revision changed. No changes applied. Read get_page again and retry with its revision.");
  }
}

export async function readSnapshot(pageId: string) {
  const doc = await readDoc(pageId);
  return { blocks: docBlocks(doc), revision: revisionOf(pageId, doc) };
}

/** The page's current revision, without converting its content. */
export async function readRevision(pageId: string) {
  return revisionOf(pageId, await readDoc(pageId));
}

/** Refuse (409) when the page body is no longer at `expected`. Nothing to check without it. */
export async function assertRevision(pageId: string, expected?: string) {
  if (expected !== undefined) checkRevision(pageId, await readDoc(pageId), expected);
}

export function newBlockId() {
  return crypto.randomUUID();
}

const BLOCK_TYPES = Object.keys((schema as any).blockSchema);

/** Find a block (and its path) in a block tree. */
export function findBlockJson(blocks: any[], id: string): any | null {
  for (const b of blocks) {
    if (b.id === id) return b;
    const hit = b.children?.length ? findBlockJson(b.children, id) : null;
    if (hit) return hit;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Compact block JSON for agents: drops default props, empty styles and empty
// children. The result is still valid BlockNote "partial block" input, so an
// agent can send a block back after editing it.

const STYLE_PROPS = ["textColor", "backgroundColor", "textAlignment"];

function defaultsFor(type: string): Record<string, unknown> {
  const spec = (schema as any).blockSchema[type];
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(spec?.propSchema ?? {})) out[k] = (v as any).default;
  return out;
}

/** Only the settings that differ from their defaults, such as a bold page mention. */
function setProps(props: Record<string, unknown> | undefined, defaults: Record<string, unknown>) {
  return Object.fromEntries(Object.entries(props ?? {}).filter(([k, v]) => !(k in defaults) || v !== defaults[k]));
}

function inlineDefaults(type: string): Record<string, unknown> {
  const spec = (schema as any).inlineContentSchema[type];
  return Object.fromEntries(Object.entries(spec?.propSchema ?? {}).map(([k, v]) => [k, (v as any).default]));
}

function compactInline(content: any): any {
  if (!Array.isArray(content)) return content;
  const items = content.map((c: any) => {
    if (c.type === "text") {
      const styles = Object.fromEntries(Object.entries(c.styles ?? {}).filter(([, v]) => v !== false && v !== undefined));
      return Object.keys(styles).length ? { type: "text", text: c.text, styles } : { type: "text", text: c.text };
    }
    if (c.type === "link") return { type: "link", href: c.href, content: compactInline(c.content) };
    return c.props ? { ...c, props: setProps(c.props, inlineDefaults(c.type)) } : c;
  });
  if (items.every((c: any) => c.type === "text" && !c.styles)) return items.map((c: any) => c.text).join("");
  return items;
}

const CELL_DEFAULTS = { colspan: 1, rowspan: 1, backgroundColor: "default", textColor: "default", textAlignment: "left" };

/** A plain cell is just its content. Cells with a color, alignment or span keep the long form. */
function compactCell(cell: any): any {
  if (cell?.type !== "tableCell") return compactInline(cell);
  const props = setProps(cell.props, CELL_DEFAULTS);
  const content = compactInline(cell.content);
  return Object.keys(props).length ? { type: "tableCell", content, props } : content;
}

export function compactBlocks(blocks: any[]): any[] {
  return blocks.map((b) => {
    const out: any = { id: b.id, type: b.type };
    const defs = defaultsFor(b.type);
    // Drop default styling props only; meaningful ones (level, checked, url, …) always show.
    const props = Object.fromEntries(Object.entries(b.props ?? {}).filter(([k, v]) => !(STYLE_PROPS.includes(k) && defs[k] === v)));
    if (Object.keys(props).length) out.props = props;
    if (b.content !== undefined) {
      if (b.content?.type === "tableContent") {
        const { columnWidths, ...table } = b.content;
        out.content = {
          ...table,
          ...(columnWidths?.some((w: unknown) => w != null) ? { columnWidths } : {}),
          rows: b.content.rows.map((r: any) => ({ cells: r.cells.map(compactCell) })),
        };
      } else {
        const c = compactInline(b.content);
        if (!(c === "" || (Array.isArray(c) && c.length === 0))) out.content = c;
      }
    }
    if (b.children?.length) out.children = compactBlocks(b.children);
    return out;
  });
}

// ---------------------------------------------------------------------------
// Markdown in/out

/** Recognize only local page links. Keep links to particular views or blocks intact. */
function linkTarget(href: string): string | null {
  const path = href?.startsWith(PUBLIC_URL + "/") ? href.slice(PUBLIC_URL.length) : href;
  return path ? currentPageId(path) : null;
}

const plainText = (content: any): string =>
  typeof content === "string" ? content : Array.isArray(content) ? content.map((c: any) => c?.text ?? plainText(c?.content)).join("") : "";
const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

/**
 * Markdown -> blocks. A link to a Literacy page whose text is the page's title (as exportMarkdown
 * writes it for this user), its address or nothing becomes a page mention, which follows renames.
 * Any other text was chosen by someone, so the link keeps it. A line that is only a mention of a
 * sub-page of this page becomes a sub-page block.
 */
export async function markdownBlocks(md: string, pageId: string, userId: string): Promise<any[]> {
  const blocks = await markdownToBlocks(md);
  validateBlocks(blocks, 1);
  // The pages links point to, loaded at once: links to pages that do not exist stay links.
  const targets = new Set<string>();
  const collect = (bs: any[]) => {
    for (const b of bs ?? []) {
      const scan = (content: any) => {
        if (!Array.isArray(content)) return;
        for (const c of content) {
          if (c?.type === "link") {
            const id = linkTarget(c.href);
            if (id) targets.add(id);
            scan(c.content);
          }
        }
      };
      scan(b.content);
      if (b.children?.length) collect(b.children);
    }
  };
  collect(blocks);
  const parentOf = new Map<string, string | null>();
  if (targets.size) {
    for (const r of await q.all<{ id: string; parent_id: string | null }>("SELECT id, parent_id FROM pages WHERE id = ANY($1::text[])", [[...targets]])) {
      parentOf.set(r.id, r.parent_id);
    }
  }
  const titles = await pageTitles([...parentOf.keys()].map((id) => ({ type: "pageMention", props: { pageId: id } })), userId);
  const linkedPage = (link: any) => {
    const id = linkTarget(link.href);
    if (!id || !parentOf.has(id)) return null;
    const text = oneLine(plainText(link.content));
    return !text || text === link.href || text === oneLine(titles(id).title) ? id : null;
  };
  const fixInline = (content: any): any =>
    Array.isArray(content)
      ? content.map((c: any) => {
          if (c.type === "link") {
            const id = linkedPage(c);
            return id ? { type: "pageMention", props: { pageId: id } } : { ...c, content: fixInline(c.content) };
          }
          return c;
        })
      : content;
  const walk = (bs: any[]): any[] =>
    bs.map((b) => {
      const content = fixInline(b.content);
      const meaningful = Array.isArray(content) ? content.filter((c: any) => !(c.type === "text" && !c.text.trim())) : [];
      if (b.type === "paragraph" && meaningful.length === 1 && meaningful[0].type === "pageMention" && !b.children?.length) {
        const target = meaningful[0].props.pageId as string;
        if (parentOf.has(target) && parentOf.get(target) === pageId) return { type: "page", props: { pageId: target } };
      }
      return { ...b, content, children: b.children?.length ? walk(b.children) : [] };
    });
  return walk(blocks);
}

/**
 * Blocks -> Markdown, with page mentions and sub-page blocks as links to ${PUBLIC_URL}/p/<id>.
 * Titles of pages the reader cannot see are never shown (same as the app's mention rendering).
 */
export async function exportMarkdown(blocks: any[], userId: string, url: (href: string) => string = href => href): Promise<string> {
  const titles = await pageTitles(blocks, userId);
  const link = (id: string) => ({
    type: "link",
    href: url(`${PUBLIC_URL}/p/${id}`),
    content: [{ type: "text", text: titles(id).title, styles: {} }],
  });
  // Rewrite actual destinations before serialization. Markdown can also contain
  // HTML figures, and examples in code blocks must remain literal.
  function inline(content: any): any {
    if (content?.type === "tableContent") {
      return { ...content, rows: content.rows.map((r: any) => ({
        ...r, cells: r.cells.map((c: any) => c.type === "tableCell" ? { ...c, content: inline(c.content) } : inline(c)),
      })) };
    }
    if (!Array.isArray(content)) return content;
    return content.map(c => {
      if (c.type === "pageMention") return link(c.props?.pageId);
      if (c.type === "link") return { ...c, href: url(c.href) };
      return c;
    });
  }
  const walk = (bs: any[]): any[] =>
    bs.map(b => {
      const children = b.children?.length ? walk(b.children) : [];
      if (b.type === "page") return { id: b.id, type: "paragraph", props: {}, content: [link(b.props?.pageId)], children };
      const props = b.props?.url ? { ...b.props, url: url(b.props.url) } : b.props;
      return { ...b, props, content: inline(b.content), children };
    });
  return (await blocksToMarkdown(walk(blocks), titles)).trimEnd() + "\n";
}

/** Give every block (and child) an id so callers learn the ids of what they inserted. */
function withIds(blocks: any[]): any[] {
  return blocks.map((b) => ({ ...b, id: typeof b.id === "string" && b.id ? b.id : newBlockId(), children: b.children ? withIds(b.children) : [] }));
}

/** Accept blocks as JSON (array, single block, or JSON string) and normalize. */
export function parseBlocksInput(raw: unknown): any[] {
  let v = raw;
  if (typeof v === "string") {
    try {
      v = JSON.parse(v);
    } catch {
      throw new AgentError(400, "blocks must be a JSON array of BlockNote blocks");
    }
  }
  if (v && !Array.isArray(v) && typeof v === "object") v = [v];
  if (!Array.isArray(v)) throw new AgentError(400, "blocks must be an array of BlockNote blocks");
  validateBlocks(v, 1);
  return v;
}

// Bound recursion before assigning ids, resolving references or converting blocks.
function validateBlocks(blocks: any[], depth: number) {
  if (depth > MAX_BLOCK_DEPTH) throw new AgentError(413, `Pages support up to ${MAX_BLOCK_DEPTH} nested block levels.`);
  for (const b of blocks) {
    if (!b || typeof b !== "object" || Array.isArray(b)) throw new AgentError(400, "each block must be an object");
    if (b.type !== undefined && typeof b.type !== "string") throw new AgentError(400, "Expected a block type.");
    if (b.type !== undefined && !BLOCK_TYPES.includes(b.type)) {
      throw new AgentError(400, `Unknown block type "${b.type}". Valid types: ${BLOCK_TYPES.join(", ")}`);
    }
    if (b.children != null && !Array.isArray(b.children)) throw new AgentError(400, "Block children must be an array");
    if (b.children?.length) validateBlocks(b.children, depth + 1);
  }
}

/** Blocks from either Markdown or block JSON. */
export async function inputBlocks(input: { markdown?: unknown; blocks?: unknown }, pageId: string, userId: string): Promise<any[]> {
  if (typeof input.markdown === "string") return withIds(await markdownBlocks(input.markdown, pageId, userId));
  if (input.blocks !== undefined) return withIds(parseBlocksInput(input.blocks));
  throw new AgentError(400, "Provide either markdown or blocks");
}

// ---------------------------------------------------------------------------
// Y.Doc structure: fragment > blockGroup > blockContainer(id) > [content, blockGroup?]

type Loc = { container: Y.XmlElement; parent: Y.XmlElement; index: number };

function rootGroup(frag: Y.XmlFragment): Y.XmlElement | null {
  const g = frag.length ? frag.get(0) : null;
  return g instanceof Y.XmlElement && g.nodeName === "blockGroup" ? g : null;
}

function childGroup(container: Y.XmlElement): Y.XmlElement | null {
  for (const n of container.toArray()) if (n instanceof Y.XmlElement && n.nodeName === "blockGroup") return n;
  return null;
}

function findLoc(group: Y.XmlElement | null, id: string): Loc | null {
  if (!group) return null;
  const items = group.toArray();
  for (let i = 0; i < items.length; i++) {
    const c = items[i];
    if (!(c instanceof Y.XmlElement)) continue;
    if (c.getAttribute("id") === id) return { container: c, parent: group, index: i };
    const hit = findLoc(childGroup(c), id);
    if (hit) return hit;
  }
  return null;
}

function mustFind(frag: Y.XmlFragment, id: string): Loc {
  const loc = findLoc(rootGroup(frag), id);
  if (!loc) throw new AgentError(404, `Block ${id} not found on this page. Read the page again to get current block ids.`);
  return loc;
}

/** Converts blocks to Y elements in a scratch doc. Clone them to insert into the live doc. */
function build(blocks: any[]): { els: Y.XmlElement[]; done: () => void } {
  const tmp = new Y.Doc();
  const frag = tmp.getXmlFragment("x");
  try {
    editor.blocksToYXmlFragment(blocks, frag);
  } catch (e) {
    tmp.destroy();
    throw new AgentError(400, `Invalid blocks: ${(e as Error).message}`);
  }
  const g = rootGroup(frag);
  const els = g ? (g.toArray().filter((n) => n instanceof Y.XmlElement) as Y.XmlElement[]) : [];
  return { els, done: () => tmp.destroy() };
}

function isEmptyParagraph(c: Y.XmlElement) {
  const content = c.get(0);
  return (
    c.length === 1 &&
    content instanceof Y.XmlElement &&
    content.nodeName === "paragraph" &&
    content.toArray().every((t) => t instanceof Y.XmlText && t.length === 0)
  );
}

/** A new page, before or after BlockNote inserted its first empty paragraph. */
export function isBlankDocument(doc: Y.Doc) {
  if (doc.getMap(THREADS_MAP).size) return false;
  const frag = doc.getXmlFragment(DOC_FRAGMENT);
  if (!frag.length) return true;
  const root = rootGroup(frag);
  if (frag.length !== 1 || root?.length !== 1) return false;
  const only = root.get(0);
  if (!(only instanceof Y.XmlElement) || only.nodeName !== "blockContainer" || !isEmptyParagraph(only)) return false;
  const defaults = defaultsFor("paragraph");
  const paragraph = only.get(0) as Y.XmlElement;
  return Object.entries(paragraph.getAttributes()).every(([key, value]) => defaults[key] === value);
}

// ---------------------------------------------------------------------------
// Writing

type Editable = { id: string; deletedAt: number | null; kind: string };

export function editablePage(page: Editable | null): asserts page is Editable {
  if (!page) throw new AgentError(404, "Page not found");
  if (page.deletedAt) throw new AgentError(409, "This page is in the trash. Restore it before editing.");
  if (page.kind === "database") throw new AgentError(400, "This page is a database. Use the database tools to change its rows, properties and views.");
}

/** What a change needs from the caller: an access level, and for the page body, an unlocked page. */
export type Rights = { level: AccessLevel; unlocked: boolean };
/** Changing the page body (agent edits, restoring a version). */
export const CONTENT: Rights = { level: "edit", unlocked: true };
/** Comment threads: people who can only comment manage only their own (see ThreadRole). */
export const threadRights = (role: ThreadRole): Rights => ({ level: role === "editor" ? "edit" : "comment", unlocked: false });

/**
 * The routes check rights before a change waits for the document lock. Someone may remove
 * access, trash or lock the page meanwhile: check again under the lock, before storing.
 */
async function stillAllowed(pageId: string, userId: string, rights: Rights) {
  const page = await getPage(pageId);
  const level = page && await pageAccess(page, userId);
  if (!page || !level) throw new AgentError(404, "Page not found");
  if (!atLeast(level, rights.level)) throw new AgentError(403, forbiddenMessage(level, rights.level));
  editablePage(page);
  if (rights.unlocked && page.locked) throw new AgentError(LOCKED, lockedMessage(page));
}

/** The answer when a change cannot be stored: nothing was changed. */
export const NOT_SAVED = "The page could not be saved right now, so nothing was changed. Try again shortly.";

/** Insert one live link without replacing any block, even an empty line that
 * another editor may be typing in. */
function linkChild(doc: Y.Doc, childId: string, linkAt: string) {
  const frag = doc.getXmlFragment(DOC_FRAGMENT);
  let root = rootGroup(frag);
  if (!root) {
    if (frag.length) throw new AgentError(409, "Couldn't insert a link in this page.");
    root = new Y.XmlElement("blockGroup");
    frag.insert(0, [root]);
  }
  const loc = findLoc(root, linkAt);
  const group = loc?.parent ?? root;
  const index = loc?.index ?? group.length - 1;
  const line = index >= 0 ? group.get(index) : null;
  const before = line instanceof Y.XmlElement && isEmptyParagraph(line);
  const built = build([{ ...pageLinkParagraph(childId), id: newBlockId() }]);
  try {
    group.insert(before ? index : index + 1, [built.els[0].clone()]);
  } finally {
    built.done();
  }
}

/** Only an explicit editor insertion (/page) writes to the parent. Store that
 * link and the child together, then publish the merged copy after commit. */
export async function createSubpage(parent: Page, user: User, create: () => Promise<Page>, linkAt?: string) {
  const id = parent.id;
  const conn = linkAt ? await hocuspocus?.openDirectConnection(id, { user }) : undefined;
  try {
    const { page, state } = await tx(async () => {
      await lockMembers(parent.workspaceId!);
      await lockPermissions(parent.workspaceId!);
      if (linkAt) await lock("doc", id);
      const current = await lockLiveParent(id);
      if (!current || current.workspaceId !== parent.workspaceId || !atLeast(await pageAccess(id, user.id), "edit")) {
        throw new AgentError(404, "Parent not found");
      }
      if (current.locked) throw new AgentError(LOCKED, lockedMessage(current));
      if (current.kind !== "page") throw new AgentError(409, "This page can no longer contain subpages.");
      const page = await create();
      if (!linkAt) return { page, state: null };
      const copy = new Y.Doc();
      try {
        await loadLiveDoc(id, copy);
        if (conn) Y.applyUpdate(copy, Y.encodeStateAsUpdate(conn.document!, Y.encodeStateVector(copy)));
        linkChild(copy, page.id, linkAt);
        const state = await storeLiveDoc(id, copy, user.id);
        if (!state) throw new AgentError(409, "The page is no longer editable.");
        return { page, state };
      } finally {
        copy.destroy();
      }
    });
    if (state) {
      if (conn) await conn.transact(doc => Y.applyUpdate(doc, state));
      await contentStored(id);
    }
    return page;
  } finally {
    await conn?.disconnect();
  }
}

/** Each block's own content by id, without its children or comment marks. */
function blockContents(doc: Y.Doc): Map<string, string> {
  const out = new Map<string, string>();
  const describe = (n: unknown): unknown => {
    if (n instanceof Y.XmlText) {
      return (n.toDelta() as { insert: unknown; attributes?: Record<string, unknown> }[]).reduce<[unknown, string][]>((runs, d) => {
        const marks = JSON.stringify(Object.entries(d.attributes ?? {}).filter(([k]) => !isCommentKey(k)).sort(([a], [b]) => (a < b ? -1 : 1)));
        const last = runs.at(-1);
        // A comment splits text into runs. Without its mark they are one again.
        if (last && last[1] === marks && typeof last[0] === "string" && typeof d.insert === "string") last[0] += d.insert;
        else runs.push([d.insert, marks]);
        return runs;
      }, []);
    }
    if (!(n instanceof Y.XmlElement)) return null;
    return [n.nodeName, Object.entries(n.getAttributes()).sort(([a], [b]) => (a < b ? -1 : 1)), n.toArray().map(describe)];
  };
  const walk = (group: Y.XmlElement | null) => {
    for (const c of group?.toArray() ?? []) {
      if (!(c instanceof Y.XmlElement)) continue;
      const id = String(c.getAttribute("id"));
      if (!isEmptyParagraph(c)) out.set(id, (out.get(id) ?? "") + JSON.stringify(describe(c.get(0))));
      walk(childGroup(c));
    }
  };
  walk(rootGroup(doc.getXmlFragment(DOC_FRAGMENT)));
  return out;
}

/** Whether the latest version in the page's history holds all these blocks as they are. */
async function inHistory(pageId: string, blocks: Map<string, string>) {
  const state = await q.value<Buffer>("SELECT state FROM snapshots WHERE page_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1", [pageId]);
  if (!state) return false;
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, new Uint8Array(state.buffer, state.byteOffset, state.byteLength));
    const saved = blockContents(doc);
    return [...blocks].every(([id, content]) => saved.get(id) === content);
  } finally {
    doc.destroy();
  }
}

// The revision an agent left a page at, with the version of history that holds it. While the
// revision still matches, nobody else wrote there since: the agent only revises its own work.
// `wrote`: each block's content as the agent wrote it in this version.
type AgentVersion = { revision: string; version: string | null; at: number; wrote: Map<string, string> };
const agentRevisions = new Map<string, AgentVersion>();
const MAX_AGENT_REVISIONS = 10_000;
// Agent edits this close together share one version, while nobody else writes between and an
// edit only replaces what the agent wrote into that version itself.
const AGENT_BURST_MS = 2 * 60_000;
function rememberAgentRevision(pageId: string, revision: AgentVersion) {
  agentRevisions.delete(pageId);
  agentRevisions.set(pageId, revision);
  if (agentRevisions.size > MAX_AGENT_REVISIONS) agentRevisions.delete(agentRevisions.keys().next().value!);
}

/**
 * Run a mutation on the live document (so connected editors see it), then re-index. The change
 * is made on a copy and stored first; only a stored change reaches the live document. When it
 * cannot be stored (the database is down, say), nothing changes and the caller gets a 503.
 *
 * With `rewrite` (an agent changing the page body), comments stay with their words, text it
 * replaces or deletes is saved to the page's history first, unless it is already there, and the
 * page as the agent left it is saved too (see keepAgentVersion).
 *
 * The revision is that of the caller's change on what it was based on. If someone typed
 * meanwhile, the page's own revision differs, so the next edit with this one is refused.
 *
 * `rights` are checked again under the document lock, so nothing is stored for someone who lost
 * them while the change waited.
 */
async function change<T>(
  pageId: string,
  user: User,
  rights: Rights,
  fn: (doc: Y.Doc) => T,
  ifRevision?: string,
  rewrite = false,
): Promise<{ result: T; revision: string }> {
  let result!: T;
  let revision!: string;
  let lost = new Map<string, string>();
  let wrote = new Map<string, string>();
  const apply = (doc: Y.Doc) => {
    if (!rewrite) {
      result = fn(doc);
      return;
    }
    const before = blockContents(doc);
    keepComments(doc.getXmlFragment(DOC_FRAGMENT), () => {
      result = fn(doc);
    });
    const after = blockContents(doc);
    lost = new Map([...before].filter(([id, content]) => after.get(id) !== content));
    wrote = new Map([...after].filter(([id, content]) => before.get(id) !== content));
  };
  if (hocuspocus) {
    const conn = await hocuspocus.openDirectConnection(pageId, { user });
    const copy = new Y.Doc();
    try {
      const live = conn.document!;
      const guard = ifRevision === undefined ? undefined : () => checkRevision(pageId, live, ifRevision);
      guard?.();
      Y.applyUpdate(copy, Y.encodeStateAsUpdate(live));
      const last = rewrite ? agentRevisions.get(pageId) : undefined;
      const own = !!last && last.revision === revisionOf(pageId, live);
      let version: string | null = null;
      let update: Uint8Array | null = null;
      copy.on("update", (u: Uint8Array) => (update = update ? Y.mergeUpdates([update, u]) : u));
      copy.transact(() => apply(copy));
      revision = revisionOf(pageId, copy);
      const merge = own && Date.now() - last!.at < AGENT_BURST_MS && [...lost].every(([id, content]) => last!.wrote.get(id) === content)
        ? last!.version : null;
      if (update) {
        const stored: Uint8Array = update;
        try {
          await tx(async () => {
            await lock("doc", pageId); // storeLiveDoc takes it again (same transaction)
            await stillAllowed(pageId, user.id, rights);
            const author = await q.value<string>("SELECT updated_by FROM pages WHERE id = $1", [pageId]);
            if (!await storeLiveDoc(pageId, live, user.id, stored, guard)) {
              throw new AgentError(409, "The page is no longer editable.");
            }
            if (lost.size && !own && !await inHistory(pageId, lost)) {
              // The live document does not have the change yet: this is the text before it.
              await snapshot(pageId, Y.encodeStateAsUpdate(live), author, true);
              guard?.();
            }
            // The page with the change (the live document gets it after this commits).
            if (rewrite) version = await keepAgentVersion(pageId, Y.encodeStateAsUpdate(copy), user.id, merge ?? undefined);
          });
        } catch (e) {
          if (e instanceof AgentError || e instanceof DocumentLimitError) throw e;
          console.error("edit: could not store", pageId, e);
          throw new AgentError(503, NOT_SAVED);
        }
        await conn.transact((doc) => Y.applyUpdate(doc, stored));
      }
      if (rewrite && update) {
        rememberAgentRevision(pageId, {
          revision, version, at: Date.now(),
          wrote: version && version === merge ? new Map([...last!.wrote, ...wrote]) : wrote,
        });
      }
    } finally {
      copy.destroy();
      await conn.disconnect();
    }
  } else {
    // No collaboration server (never in the app): changes to one page's stored state take turns.
    await tx(async () => {
      await lock("doc", pageId);
      await stillAllowed(pageId, user.id, rights);
      const doc = await loadYDoc(pageId);
      checkRevision(pageId, doc, ifRevision);
      apply(doc);
      revision = revisionOf(pageId, doc);
      await saveDocState(pageId, doc);
    });
  }
  await contentStored(pageId);
  return { result, revision };
}

/** Change the live document outside the agent tools: comments, and restoring a version. */
export async function edit<T>(pageId: string, user: User, rights: Rights, fn: (doc: Y.Doc) => T): Promise<T> {
  return (await change(pageId, user, rights, fn)).result;
}

/**
 * Change the page body (restoring a version): needs edit access on an unlocked page. Refused
 * when the page is no longer at `ifRevision`. Answers with the new revision.
 */
export async function editAt(pageId: string, user: User, fn: (doc: Y.Doc) => void, ifRevision?: string): Promise<string> {
  return (await change(pageId, user, CONTENT, fn, ifRevision)).revision;
}

// Sizes in pixels, as the editor stores them: an image or video's width (resize handles), and an
// embed's frame height. The editor still shows media no wider than the page.
const SIZES: Record<string, { prop: string; min: number; max: number; what: string }> = {
  image: { prop: "previewWidth", min: 64, max: 4000, what: "An image's previewWidth" },
  video: { prop: "previewWidth", min: 64, max: 4000, what: "A video's previewWidth" },
  embed: { prop: "height", min: 100, max: 2000, what: "An embed's height" },
};
function checkSize(b: any) {
  const size = SIZES[b?.type];
  const v = b?.props?.[size?.prop];
  if (!size || v === undefined || v === null) return;
  if (typeof v !== "number" || !Number.isInteger(v) || v < size.min || v > size.max) {
    throw new AgentError(400, `${size.what} is a whole number of pixels from ${size.min} to ${size.max}${size.prop === "previewWidth" ? ", or null for its natural size" : ""}.`);
  }
}

// Validate rich references as the writer. Readers still fetch the source with
// their own credentials. Never copy its title, rows or excerpt into the host.
async function validateReferences(blocks: any[], host: string, user: User) {
  const targets = new Set<string>();
  const databases = new Set<string>();
  function visit(list: any[]) {
    for (const b of list) {
      checkSize(b);
      if ((b.type === "bookmark" || b.type === "embed") && b.props?.url && !previewUrl(b.props.url)) {
        throw new AgentError(400, "Previews require an HTTP or HTTPS URL without credentials.");
      }
      if (b.type === "page") {
        const { display = "link", pageId, viewId } = b.props ?? {};
        if (!["link", "preview", "embedded"].includes(display)) throw new AgentError(400, "Use link, preview or embedded for display.");
        if (viewId !== undefined && typeof viewId !== "string") throw new AgentError(400, "Expected a view ID.");
        if (display !== "link") {
          if (typeof pageId !== "string" || !pageId || pageId === host) throw new AgentError(400, "Choose a different page by ID.");
          targets.add(pageId);
          if (display === "embedded") databases.add(pageId);
        }
      }
      if (b.children?.length) visit(b.children);
    }
  }
  visit(blocks);
  if (!targets.size) return;
  const chains = await loadChains(user.id, [...targets]);
  for (const id of targets) {
    const page = chains.nodes.get(id);
    if (!page || page.workspaceId !== currentWorkspace() || !chains.access(id) || chains.chain(id).some(p => p.deletedAt))
      throw new AgentError(404, "Referenced page unavailable.");
    if (databases.has(id) && page.kind !== "database") throw new AgentError(400, "Embedded mode requires a database. Use preview for pages.");
  }
}

/** What every change to a page body returns. Pass `revision` as the next edit's ifRevision. */
export type Written = { revision: string; blockIds: string[] };

/** Replace the whole page body. */
export async function replaceContent(pageId: string, user: User, blocks: any[], ifRevision?: string): Promise<Written> {
  const list = blocks.length ? blocks : [{ type: "paragraph", id: newBlockId() }];
  await validateReferences(list, pageId, user);
  build(list).done(); // validate before touching the live doc
  const { revision } = await change(pageId, user, CONTENT, (doc) => {
    const frag = doc.getXmlFragment(DOC_FRAGMENT);
    frag.delete(0, frag.length);
    editor.blocksToYXmlFragment(list, frag);
  }, ifRevision, true);
  return { revision, blockIds: list.map((b) => b.id) };
}

export type Position = { after?: string; before?: string; parent?: string; at?: "start" | "end" };

function destination(frag: Y.XmlFragment, pos: Position) {
  if (pos.after || pos.before) {
    const loc = mustFind(frag, (pos.after || pos.before)!);
    return { group: loc.parent, index: loc.index + (pos.after ? 1 : 0) };
  }
  let group = rootGroup(frag);
  if (pos.parent) {
    const { container } = mustFind(frag, pos.parent);
    group = childGroup(container);
    if (!group) {
      group = new Y.XmlElement("blockGroup");
      container.insert(container.length, [group]);
    }
  }
  if (!group) throw new AgentError(409, "Missing page content.");
  return { group, index: pos.at === "start" ? 0 : group.length };
}

function pruneEmptyGroup(group: Y.XmlElement) {
  const owner = group.parent;
  if (!group.length && owner instanceof Y.XmlElement && owner.nodeName === "blockContainer") {
    owner.delete(owner.toArray().indexOf(group), 1);
  }
}

/** Yjs cannot reparent integrated nodes. Move complete XML subtrees in a single
 * transaction, preserving block ids, nested content, links and comment marks. */
function moveIn(doc: Y.Doc, ids: string[], pos: Position) {
  const frag = doc.getXmlFragment(DOC_FRAGMENT);
  const sources = ids.map(id => mustFind(frag, id));
  const moved = new Set(sources.map(loc => loc.container));
  const anchor = pos.after || pos.before;
  if (anchor && moved.has(mustFind(frag, anchor).container)) {
    throw new AgentError(400, "Choose an anchor outside the moved blocks.");
  }
  const { group, index } = destination(frag, pos);
  const insideMove = (parent: Y.XmlElement) => {
    for (let el = parent.parent; el instanceof Y.XmlElement; el = el.parent) {
      if (moved.has(el)) return true;
    }
    return false;
  };
  if (insideMove(group)) throw new AgentError(400, "Cannot move a block into itself or a descendant.");
  if (sources.some(loc => insideMove(loc.parent))) throw new AgentError(400, "A moved parent already includes its children.");

  const clones = sources.map(loc => loc.container.clone());
  const shift = sources.filter(loc => loc.parent === group && loc.index < index).length;
  for (const loc of sources.sort((a, b) => b.index - a.index)) {
    loc.parent.delete(loc.index, 1);
    if (loc.parent !== group) pruneEmptyGroup(loc.parent);
  }
  group.insert(index - shift, clones);
}

// A new page is still inside the creation transaction. It has no live editor.
// Working on its stored document preserves any copied template and comments.
export async function initializeBody(page: Page, user: User, blocks: any[]) {
  editablePage(page);
  if (page.locked) throw new AgentError(LOCKED, lockedMessage(page));
  await validateReferences(blocks, page.id, user);
  const doc = await loadYDoc(page.id);
  try {
    insertInto(doc, blocks, { at: "end" });
    await saveDocState(page.id, doc);
    // The first version: what the agent wrote is in history from the start.
    await snapshot(page.id, Y.encodeStateAsUpdate(doc), user.id, true);
  } finally {
    doc.destroy();
  }
}

function insertInto(doc: Y.Doc, blocks: any[], pos: Position) {
  const built = build(blocks);
  try {
    const frag = doc.getXmlFragment(DOC_FRAGMENT);
    const clones = () => built.els.map((e) => e.clone());
    const root = rootGroup(frag);
    if (pos.after || pos.before || pos.parent) {
      const { group, index } = destination(frag, pos);
      group.insert(index, clones());
      return;
    }
    if (!root) {
      frag.delete(0, frag.length);
      editor.blocksToYXmlFragment(blocks, frag);
      return;
    }
    // A page that only holds its initial empty line: replace that line.
    const only = root.length === 1 ? root.get(0) : null;
    const dropPlaceholder = only instanceof Y.XmlElement && isEmptyParagraph(only);
    root.insert(pos.at === "start" ? 0 : root.length, clones());
    if (dropPlaceholder) root.delete(pos.at === "start" ? root.length - 1 : 0, 1);
  } finally {
    built.done();
  }
}

function contentKind(type: string): string {
  return (schema as any).blockSchema[type]?.content ?? "none";
}

export type BlockPatch = { type?: string; props?: Record<string, unknown>; content?: unknown; children?: unknown };

/** One step of an edit. Blocks come from inputBlocks(), so they have ids. */
export type Operation =
  | { action: "insert"; blocks: any[]; pos: Position }
  /** With `blocks`, the first replaces the block's content and the rest follow it. */
  | { action: "update"; id: string; patch?: BlockPatch; blocks?: any[] }
  | { action: "delete"; ids: string[] }
  | { action: "move"; ids: string[]; pos: Position };

type Step = { ids: string[]; apply: (doc: Y.Doc) => void; done?: () => void };

function deleteStep(ids: string[]): Step {
  if (!ids.length) throw new AgentError(400, "No block ids given");
  const filler = build([{ type: "paragraph", id: newBlockId() }]);
  return {
    ids,
    apply(doc) {
      const frag = doc.getXmlFragment(DOC_FRAGMENT);
      for (const id of ids) mustFind(frag, id); // all or nothing
      for (const id of ids) {
        const loc = findLoc(rootGroup(frag), id);
        if (!loc) continue; // already removed with a deleted parent
        loc.parent.delete(loc.index, 1);
        pruneEmptyGroup(loc.parent);
      }
      const root = rootGroup(frag);
      if (root && root.length === 0) root.insert(0, [filler.els[0].clone()]);
    },
    done: filler.done,
  };
}

/**
 * Update one block. Only props: attributes change in place (text and comments
 * are kept). Content or type: the block is rebuilt with the same id; its
 * children are kept unless new children are given. `known` holds the page's
 * blocks as the earlier steps leave them.
 */
async function updateStep(pageId: string, user: User, blockId: string, patch: BlockPatch, following: any[], known: Map<string, any>): Promise<Step> {
  const current = known.get(blockId);
  if (!current) throw new AgentError(404, `Block ${blockId} not found on this page. Read the page again to get current block ids.`);
  if (patch.type !== undefined && !BLOCK_TYPES.includes(patch.type)) {
    throw new AgentError(400, `Unknown block type "${patch.type}". Valid types: ${BLOCK_TYPES.join(", ")}`);
  }
  const type = patch.type ?? current.type ?? "paragraph";
  const typeChanged = type !== (current.type ?? "paragraph");
  let content: unknown;
  if (patch.content !== undefined) content = patch.content;
  else if (!typeChanged || (contentKind(type) === contentKind(current.type) && contentKind(type) !== "none")) content = current.content;
  const merged: any = {
    id: blockId,
    type,
    // null puts a prop back to its default (an image's natural width, say).
    props: Object.fromEntries(Object.entries(typeChanged ? { ...(patch.props ?? {}) } : { ...current.props, ...(patch.props ?? {}) }).filter(([, v]) => v !== null)),
    children: patch.children !== undefined ? withIds(parseBlocksInput(patch.children)) : [],
  };
  if (contentKind(type) !== "none" && content !== undefined) merged.content = content;
  const attrsOnly = !typeChanged && patch.content === undefined && patch.children === undefined;
  const replacement = [merged, ...following];
  await validateReferences(replacement, pageId, user);
  const built = build(replacement);
  remember(known, replacement);
  return {
    ids: replacement.map((b) => b.id),
    apply(doc) {
      const loc = mustFind(doc.getXmlFragment(DOC_FRAGMENT), blockId);
      const next = built.els[0];
      const oldContent = loc.container.get(0);
      const newContent = next.get(0);
      if (attrsOnly && oldContent instanceof Y.XmlElement && newContent instanceof Y.XmlElement && oldContent.nodeName === newContent.nodeName) {
        const sync = (from: Y.XmlElement, to: Y.XmlElement) => {
          const want = from.getAttributes() as Record<string, any>;
          for (const k of Object.keys(to.getAttributes())) if (!(k in want)) to.removeAttribute(k);
          for (const [k, v] of Object.entries(want)) if (JSON.stringify(to.getAttribute(k)) !== JSON.stringify(v)) to.setAttribute(k, v);
        };
        sync(next, loc.container);
        sync(newContent, oldContent);
        return;
      }
      const keep = patch.children === undefined ? childGroup(loc.container)?.clone() : undefined;
      loc.parent.delete(loc.index, 1);
      const fresh = next.clone();
      loc.parent.insert(loc.index, [fresh, ...built.els.slice(1).map(e => e.clone())]);
      if (keep) fresh.insert(fresh.length, [keep]);
    },
    done: built.done,
  };
}

/** Add blocks, with their children, to a lookup by id. */
function remember(known: Map<string, any>, blocks: any[]) {
  for (const b of blocks) {
    known.set(b.id, b);
    if (b.children?.length) remember(known, b.children);
  }
}

/**
 * Apply operations in order as one change: all of them or none. Each sees what the ones before
 * it did. Returns the ids each operation inserted, changed, moved or deleted.
 */
export async function editBlocks(pageId: string, user: User, operations: Operation[], ifRevision?: string) {
  const steps: Step[] = [];
  const at = <T>(i: number, e: T): T => {
    if (operations.length > 1 && e instanceof AgentError) e.message = `Operation ${i + 1}: ${e.message} No changes applied.`;
    return e;
  };
  // Moves copy blocks and updates keep what they don't change, so both need the page as read here.
  let expected = ifRevision;
  const known = new Map<string, any>();
  if (operations.some((op) => op.action === "update" || op.action === "move")) {
    const doc = await readDoc(pageId);
    checkRevision(pageId, doc, ifRevision);
    if (operations.some((op) => op.action === "move")) expected ??= revisionOf(pageId, doc);
    if (operations.some((op) => op.action === "update")) remember(known, docBlocks(doc));
  }
  try {
    for (const [i, op] of operations.entries()) {
      try {
        if (op.action === "insert") {
          if (!op.blocks.length) throw new AgentError(400, "Nothing to insert");
          await validateReferences(op.blocks, pageId, user);
          remember(known, op.blocks);
          steps.push({ ids: op.blocks.map((b) => b.id), apply: (doc) => insertInto(doc, op.blocks, op.pos) });
        } else if (op.action === "delete" || (op.action === "update" && op.blocks && !op.blocks.length)) {
          steps.push(deleteStep(op.action === "delete" ? op.ids : [op.id]));
        } else if (op.action === "update") {
          const [first, ...rest] = op.blocks ?? [];
          // Markdown that is only plain text changes the text, not the kind of block: a list
          // item, heading or to-do stays one. Pass type to change it.
          const current = known.get(op.id);
          const textOnly = !!first && !rest.length && (first.type ?? "paragraph") === "paragraph" && !first.children?.length &&
            !!current && contentKind(current.type ?? "paragraph") === "inline";
          const patch = textOnly ? { content: first.content ?? "" } : first ? {
            type: first.type ?? "paragraph",
            props: first.props ?? {},
            content: first.content ?? "",
            children: first.children?.length ? first.children : undefined,
          } : op.patch ?? {};
          steps.push(await updateStep(pageId, user, op.id, patch, rest, known));
        } else {
          if (!op.ids.length || new Set(op.ids).size !== op.ids.length) throw new AgentError(400, "Provide distinct block ids to move.");
          steps.push({ ids: op.ids, apply: (doc) => moveIn(doc, op.ids, op.pos) });
        }
      } catch (e) {
        throw at(i, e);
      }
    }
    const { revision } = await change(pageId, user, CONTENT, (doc) => {
      for (const [i, step] of steps.entries()) {
        try {
          step.apply(doc);
        } catch (e) {
          throw at(i, e);
        }
      }
    }, expected, true);
    return { revision, results: steps.map(({ ids }) => ({ blockIds: ids })) };
  } finally {
    for (const step of steps) step.done?.();
  }
}

/** A single operation, with the same result as every other change to a page body. */
export async function editBlock(pageId: string, user: User, operation: Operation, ifRevision?: string): Promise<Written> {
  const { revision, results } = await editBlocks(pageId, user, [operation], ifRevision);
  return { revision, blockIds: results[0].blockIds };
}

// ---------------------------------------------------------------------------
// Comments. Threads live in the doc's THREADS_MAP (BlockNote YjsThreadStore
// format); the commented text carries a `comment` mark with the thread id.

function anchors(doc: Y.Doc) {
  const map = new Map<string, { blockId: string; text: string }>();
  for (const { threadId, blockId, text } of commentSpans(textNodes(doc.getXmlFragment(DOC_FRAGMENT)))) {
    const prev = map.get(threadId);
    if (prev && prev.blockId === blockId) prev.text += text;
    else if (!prev) map.set(threadId, { blockId, text });
  }
  return map;
}

/**
 * Comment text an agent writes on `pageId`, as `userId`. A link to a page becomes a page mention,
 * as in Markdown for pages (its text is the address or the page's title), when the page is in the
 * same workspace, not in the trash and the writer can see it. Other links stay links.
 */
export async function commentBlocks(text: string, pageId: string, userId: string) {
  const body = commentBody(text);
  const targets = new Set<string>();
  for (const b of body) for (const c of b.content) if (c.type === "link") {
    const id = linkTarget(c.href);
    if (id) targets.add(id);
  }
  if (!targets.size) return body;
  const { nodes, access } = await loadChains(userId, [...targets, pageId]);
  const workspace = nodes.get(pageId)?.workspaceId;
  const mentionable = (id: string | null) => {
    const p = id ? nodes.get(id) : undefined;
    return p && !p.deletedAt && workspace && p.workspaceId === workspace && access(p.id) ? p : null;
  };
  for (const b of body) {
    b.content = b.content.map((c): CommentInline => {
      if (c.type !== "link") return c;
      const p = mentionable(linkTarget(c.href));
      if (!p) return c;
      const label = oneLine(plainText(c.content));
      return label === c.href || label === oneLine(p.title || "Untitled") ? { type: "pageMention", props: { pageId: p.id } } : c;
    });
  }
  return body;
}

/**
 * Whether an entry of the threads map is a thread BlockNote's thread store can read without
 * throwing. Anyone with edit access can write anything into that map over the live connection,
 * so every server path checks entries before handing them to the store.
 */
export function isThread(v: unknown): v is Y.Map<any> {
  if (!(v instanceof Y.Map)) return false;
  const comments = v.get("comments");
  if (comments === undefined) return true;
  if (!(comments instanceof Y.Array)) return false;
  for (const c of comments.toArray()) {
    if (!(c instanceof Y.Map)) return false;
    const reactions = c.get("reactionsByUser");
    if (!(reactions instanceof Y.Map)) return false;
    for (const r of reactions.values()) if (!(r instanceof Y.Map)) return false;
  }
  return true;
}

/** The threads of a document as the store reads them, without malformed entries (a copy: read only). */
function readableThreads(map: Y.Map<any>) {
  const clean = new Y.Doc().getMap<any>(THREADS_MAP);
  map.forEach((v, k) => {
    if (isThread(v)) clean.set(k, v.clone());
  });
  return new YjsThreadStore("reader", clean, new DefaultThreadStoreAuth("reader", "comment")).getThreads();
}

/**
 * Run one thread-store operation in the live document as `user`, with BlockNote's rules for
 * `role` (people who can only comment manage only their own comments). With `threadId`, that
 * thread must exist and be well formed (else 404). The store writes synchronously inside the
 * transaction; its promise only carries the result, and a refusal becomes a 403, never an
 * unhandled rejection while the edit is stored.
 */
export async function withThreadStore<T>(
  pageId: string,
  user: User,
  role: ThreadRole,
  fn: (store: YjsThreadStore, map: Y.Map<any>, doc: Y.Doc) => Promise<T>,
  threadId?: string,
): Promise<T> {
  try {
    let pending!: Promise<T>;
    await edit(pageId, user, threadRights(role), (doc) => {
      const map = doc.getMap<any>(THREADS_MAP);
      if (threadId !== undefined && !isThread(map.get(threadId))) throw new AgentError(404, "Comment thread not found");
      const store = new YjsThreadStore(user.id, map, new DefaultThreadStoreAuth(user.id, role));
      pending = fn(store, map, doc);
      pending.catch(() => {}); // read below, once the edit is stored
    });
    return await pending;
  } catch (e) {
    if (e instanceof AgentError || e instanceof DocumentLimitError) throw e;
    const msg = (e as Error)?.message ?? "";
    if (/not authorized/i.test(msg)) throw new AgentError(403, "You can't change this comment.");
    if (/not found/i.test(msg)) throw new AgentError(404, msg);
    throw e;
  }
}

/**
 * A comment's text for a reader: page mentions show only titles of pages they can see. `titles`
 * comes from pageTitles() (without it, page mentions are left out) and the names of mentioned
 * people from prefetchNames().
 */
function commentText(body: unknown, titles: PageTitles | undefined): string {
  return Array.isArray(body) ? blocksToTextLoaded(body, titles) : String(body ?? "");
}

export async function listComments(pageId: string, includeResolved: boolean, viewer?: string) {
  const doc = await readDoc(pageId);
  const anchorMap = anchors(doc);
  const list = [...readableThreads(doc.getMap<any>(THREADS_MAP)).values()]
    .filter((t: any) => !t.deletedAt && (includeResolved || !t.resolved))
    .sort((a: any, b: any) => a.createdAt - b.createdAt);
  // Authors, mentioned people and mentioned pages of every comment, loaded at once.
  const bodies = list.flatMap((t: any) => t.comments.filter((c: any) => !c.deletedAt).map((c: any) => c.body));
  const userIds = list.flatMap((t: any) => [t.resolvedBy, ...t.comments.map((c: any) => c.userId)]).filter((x): x is string => typeof x === "string");
  const [users, titles] = await Promise.all([getUsers(userIds), viewer ? pageTitles(bodies, viewer) : undefined, prefetchNames(bodies)]);
  const name = (id: string | undefined) => (id ? users.get(id)?.name ?? "Unknown" : null);
  const threads = list.map((t: any) => ({
      threadId: t.id,
      resolved: !!t.resolved,
      resolvedBy: t.resolved ? name(t.resolvedBy) : undefined,
      anchor: anchorMap.get(t.id) ?? null,
      createdAt: new Date(t.createdAt).toISOString(),
      comments: t.comments
        .filter((c: any) => !c.deletedAt)
        .map((c: any) => ({
          commentId: c.id,
          author: name(c.userId),
          authorId: c.userId,
          createdAt: new Date(c.createdAt).toISOString(),
          text: commentText(c.body, titles),
          reactions: (c.reactions ?? []).map(({ emoji, userIds }: { emoji: string; userIds: string[] }) => ({
            emoji, count: userIds.length, mine: !!viewer && userIds.includes(viewer),
          })),
        })),
    }));
  return threads;
}

/** Start a thread. Anchored on `quote` (inside blockId if given), or on the whole text of blockId. */
/** BlockNote thread-store role: people with edit access moderate threads, commenters only manage their own comments. */
export type ThreadRole = "editor" | "comment";

export async function addComment(pageId: string, user: User, text: string, opts: { blockId?: string; quote?: string }, role: ThreadRole = "editor") {
  const body = await commentBlocks(text, pageId, user.id);
  if (!body.length) throw new AgentError(400, "Comment text is empty");
  let anchored: { blockId: string }[] = [];
  const thread = await withThreadStore(pageId, user, role, (store, map, doc) => {
    const frag = doc.getXmlFragment(DOC_FRAGMENT);
    let nodes = textNodes(frag);
    if (opts.blockId) {
      mustFind(frag, opts.blockId);
      nodes = nodes.filter((n) => n.blockId === opts.blockId);
    }
    let target: { text: Y.XmlText; index: number; length: number; blockId: string }[] = [];
    if (opts.quote) {
      for (const n of nodes) {
        const i = textOf(n.text).indexOf(opts.quote);
        if (i >= 0) {
          target = [{ text: n.text, index: i, length: opts.quote.length, blockId: n.blockId }];
          break;
        }
      }
      if (!target.length) {
        throw new AgentError(404, `Text "${opts.quote}" not found${opts.blockId ? " in that block" : " on the page"}. Quote must match exactly and sit inside one block.`);
      }
    } else if (opts.blockId) {
      target = nodes.filter((n) => n.text.length > 0).map((n) => ({ text: n.text, index: 0, length: n.text.length, blockId: n.blockId }));
    }
    const before = new Set(map.keys());
    // The store's write runs synchronously inside this transaction; the new key is the thread id.
    const pending = store.createThread({ initialComment: { body } });
    const threadId = [...map.keys()].find((k) => !before.has(k)) ?? "";
    if (!threadId) throw new AgentError(500, "Could not create the comment thread");
    for (const t of target) t.text.format(t.index, t.length, commentAttr(threadId));
    anchored = target.map((t) => ({ blockId: t.blockId }));
    return pending;
  });
  return {
    threadId: thread.id,
    commentId: thread.comments[0]?.id,
    anchor: anchored.length ? { blockId: anchored[0].blockId, text: opts.quote ?? null } : null,
  };
}

export async function replyToComment(pageId: string, user: User, threadId: string, text: string, role: ThreadRole = "editor") {
  const body = await commentBlocks(text, pageId, user.id);
  if (!body.length) throw new AgentError(400, "Comment text is empty");
  const c = await withThreadStore(pageId, user, role, (store) => store.addComment({ threadId, comment: { body } }), threadId);
  return { threadId, commentId: c.id };
}

/** Replace the text of one of your comments (BlockNote's rules: only its author may). */
export async function editComment(pageId: string, user: User, threadId: string, commentId: string, text: string, role: ThreadRole = "editor") {
  const body = await commentBlocks(text, pageId, user.id);
  if (!body.length) throw new AgentError(400, "Comment text is empty");
  await withThreadStore(pageId, user, role, (store) => store.updateComment({ threadId, commentId, comment: { body, metadata: undefined } }), threadId);
  return { threadId, commentId };
}

export async function resolveComment(pageId: string, user: User, threadId: string, resolved: boolean, role: ThreadRole = "editor") {
  await withThreadStore(
    pageId,
    user,
    role,
    (store) => (resolved ? store.resolveThread({ threadId }) : store.unresolveThread({ threadId })),
    threadId,
  );
  return { threadId, resolved };
}

export const blockTypes = BLOCK_TYPES;
