// REST endpoints built for agents (mounted at /api/agent, behind requireUser +
// optionGuards like the rest of /api). They add what the web app does through the
// editor (content, blocks, comments) and agent-friendly shapes (Markdown,
// property values by name). Creation shares the web page writer so a batch
// can commit atomically. Other page changes use the web routes over loopback.
import { Router, type Request, type Response } from "express";
import fs from "node:fs";
import path from "node:path";
import { downloadFilename } from "../../../shared/filename.ts";
import { atLeast, loadChains, getPage, getPages, getUsers, isMember, listUsersFor, newId, pageAccess, PageLimitError, UPLOAD_DIR, getWorkspace, recordUpload } from "../../db.ts";
import { DocumentLimitError } from "../../docLimits.ts";
import { DATABASE_LOCKED, LOCKED, forbiddenMessage, lockedMessage } from "../../guard.ts";
import { lowSpace, stageUpload, uploadSpaceMessage } from "../../uploadSpace.ts";
import { createAgentPages } from "../../pages.ts";
import { emit } from "../../events.ts";
import { applySchemaChange, cleanProperties, Invalid, readableDatabase } from "../databases.ts";
import { readableUpload } from "../workspaces.ts";
import { bearerFrom, hashToken, verifyTokenHash, workspaceForToken } from "./tokens.ts";
import { attachments, downloadLink, uploadName, downloadGrant } from "./attachments.ts";
import { originalFilename, streamDownload } from "../../storage.ts";
import type { ShareInfo } from "../sharing.ts";
import { options, UPLOADS_OFF } from "../../serverOptions.ts";
import { TITLE_PROP_ID, type AccessLevel, type DatabaseSchema, type Page, type PropertyDef, type TreeNode } from "../../../shared/types.ts";
import { canGroupBy } from "../../../shared/dbModel.ts";
import {
  AgentError,
  addComment,
  compactBlocks,
  editablePage,
  editBlock,
  editBlocks,
  editComment,
  exportMarkdown,
  inputBlocks,
  listComments,
  readBlocks,
  readRevision,
  readSnapshot,
  replaceContent,
  replyToComment,
  resolveComment,
  type Operation,
  type Position,
} from "./live.ts";
import { PUBLIC_URL, callApi, callerOf, type Caller } from "./internal.ts";
import { safeDownload } from "./safefetch.ts";
import {
  SELECTS,
  viewLayout,
  convertFilters,
  convertGroup,
  convertProps,
  convertSorts,
  describeSchema,
  mustProp,
  mustView,
  pageIdFrom,
  queryRows,
  readableRow,
  readableRows,
  type Ctx,
} from "./values.ts";

export const agentApiRouter = Router();

type Handler = (req: Request, res: Response) => Promise<unknown> | unknown;
const h = (fn: Handler) => async (req: Request, res: Response) => {
  try {
    const out = await fn(req, res);
    if (!res.headersSent) res.json(out);
  } catch (e) {
    if (e instanceof Invalid) return res.status(400).json({ error: e.message });
    if (e instanceof AgentError || e instanceof DocumentLimitError || e instanceof PageLimitError) return res.status(e.status).json({ error: e.message });
    console.error("agent api error", e);
    res.status(500).json({ error: "Server error" });
  }
};

const ctxOf = async (req: Request): Promise<Ctx> => ({ users: await listUsersFor(req.user!.id), userId: req.user!.id, baseUrl: PUBLIC_URL });
const param = (req: Request, key: string) => String(req.params[key] ?? "");
const id = (req: Request, key = "id") => pageIdFrom(param(req, key));
const url = (pageId: string) => `${PUBLIC_URL}/p/${pageId}`;

/** Visible page or 404 (same rule as /api/pages/:id). With `need`, also that access level or 403. */
async function visiblePage(req: Request, pageId: string, need: AccessLevel = "view"): Promise<Page> {
  const [p, level] = await Promise.all([getPage(pageId), pageAccess(pageId, req.user!.id)]);
  if (!p || !level) throw new AgentError(404, "Page not found");
  if (!atLeast(level, need)) throw new AgentError(403, forbiddenMessage(level, need));
  return p;
}

/** A page whose content the caller may change (edit access, not trashed, not a database, not locked). */
async function editable(req: Request, pageId: string): Promise<Page> {
  const p = await visiblePage(req, pageId, "edit");
  editablePage(p);
  if (p.locked) throw new AgentError(LOCKED, `${lockedMessage(p)} (update_page with locked: false unlocks it.)`);
  return p;
}

/** A page the caller may comment on, and their thread role there. */
async function commentable(req: Request, pageId: string): Promise<{ page: Page; role: "editor" | "comment" }> {
  const page = await visiblePage(req, pageId, "comment");
  editablePage(page);
  return { page, role: atLeast(await pageAccess(page, req.user!.id), "edit") ? "editor" : "comment" };
}

const crumb = (p: { id: string; title: string; icon: string | null; kind: string }) => ({
  id: p.id,
  title: p.title || "Untitled",
  ...(p.icon ? { icon: p.icon } : {}),
  ...(p.kind === "database" ? { kind: "database" } : {}),
});

// ---------------------------------------------------------------------------
// Identity

agentApiRouter.get(
  "/me",
  // The authorized workspace selected for this request.
  h(async (req) => ({ user: req.user, authVia: req.authVia, workspaceUrl: PUBLIC_URL, workspace: await getWorkspace(req.workspaceId!) })),
);

// ---------------------------------------------------------------------------
// Pages

function integer(value: unknown, fallback: number, min = 0, max = Number.MAX_SAFE_INTEGER) {
  if (value === undefined) return fallback;
  if (typeof value !== "string" || !/^\d+$/.test(value) || !Number.isSafeInteger(+value) || +value < min || +value > max)
    throw new AgentError(400, "Invalid range. Check the offset and length or limit.");
  return +value;
}

async function contentOut(pageId: string, format: string, userId: string, query: Request["query"]) {
  const { blocks: all, revision } = await readSnapshot(pageId);
  let section = all;
  if (query.sectionId !== undefined) {
    const i = all.findIndex(b => b.id === query.sectionId && b.type === "heading");
    if (i < 0) throw new AgentError(404, "Section not found. Use a top-level heading block id.");
    const end = all.findIndex((b, j) => j > i && b.type === "heading" && (b.props.level ?? 1) <= (all[i].props.level ?? 1));
    section = all.slice(i, end < 0 ? undefined : end);
  }
  const offset = integer(query.offset, 0);
  const limit = integer(query.limit, section.length, 1, 500);
  const blocks = section.slice(offset, offset + limit);
  const out: Record<string, unknown> = { revision };
  if (query.sectionId !== undefined || query.limit !== undefined || query.offset !== undefined) {
    out.blockIds = blocks.map(b => b.id);
    out.nextOffset = offset + blocks.length < section.length ? offset + blocks.length : null;
  }
  const files = attachments(blocks);
  if (files.length) out.attachments = files;
  if (format === "markdown" || format === "both") out.markdown = await exportMarkdown(blocks, userId);
  if (format === "blocks" || format === "both") out.blocks = compactBlocks(blocks);
  return out;
}

export async function pageView(caller: Caller, req: Request, pageId: string, format = "markdown") {
  const d = await callApi(caller, "GET", `/pages/${encodeURIComponent(pageId)}`);
  const page: Page = d.page;
  const [ctx, tree, people] = await Promise.all([
    ctxOf(req),
    // Rows are not in the tree, but their sub-pages are.
    (page.kind === "database" ? [] : callApi(caller, "GET", "/tree")) as Promise<TreeNode[]>,
    getUsers([page.createdBy, page.updatedBy].filter((x): x is string => !!x)),
  ]);
  const out: Record<string, unknown> = {
    id: page.id,
    title: page.title,
    kind: page.kind,
    icon: page.icon,
    cover: page.cover,
    url: url(page.id),
    parentId: page.parentId,
    breadcrumbs: d.ancestors.map(crumb),
    isPrivate: page.isPrivate,
    access: d.access,
    isTemplate: page.isTemplate,
    ...(page.locked ? { locked: true } : {}),
    isFavorite: d.isFavorite,
    inTrash: !!page.deletedAt,
    settings: { fullWidth: page.fullWidth, smallText: page.smallText, font: page.font },
    createdAt: new Date(page.createdAt).toISOString(),
    updatedAt: new Date(page.updatedAt).toISOString(),
    createdBy: page.createdBy ? people.get(page.createdBy)?.name ?? null : null,
    updatedBy: page.updatedBy ? people.get(page.updatedBy)?.name ?? null : null,
    backlinks: d.backlinks.map(crumb),
  };
  if (tree.length) out.children = tree.filter((n) => n.parentId === page.id).map(crumb);
  if (page.databaseId && d.database) {
    const row = await readableRow(page, d.database, ctx);
    // A separately shared row does not reveal a private parent database.
    const database = d.ancestors.find((p: { id: string }) => p.id === page.databaseId);
    out.database = { id: page.databaseId, title: database?.title ?? "" };
    out.properties = row.properties;
  }
  if (page.kind === "database" && d.database) {
    const db = await callApi(caller, "GET", `/databases/${page.id}`);
    out.database = await describeSchema(page, d.database, ctx);
    out.rowCount = db.rows.length;
    out.note = "This is a database. Use query_database to read its rows.";
  } else if (format !== "none") {
    Object.assign(out, await contentOut(page.id, format, req.user!.id, req.query));
  } else {
    // Without content, still the revision: the cheap read before an edit.
    out.revision = await readRevision(page.id);
  }
  return out;
}

agentApiRouter.get(
  "/pages/:id",
  h((req) => pageView(callerOf(req), req, id(req), String(req.query.format ?? "markdown"))),
);

/** The page tree (non-row pages), nested from a parent, to a depth. */
agentApiRouter.get(
  "/tree",
  h(async (req) => {
    const tree: TreeNode[] = await callApi(callerOf(req), "GET", "/tree");
    const parentId = req.query.parentId ? pageIdFrom(req.query.parentId) : null;
    const depth = Math.min(10, Math.max(1, Number(req.query.depth ?? 2) || 2));
    const includeTemplates = req.query.includeTemplates === "true";
    const byParent = new Map<string | null, TreeNode[]>();
    for (const n of tree) {
      if (n.isTemplate && !includeTemplates) continue;
      const k = n.parentId;
      byParent.set(k, [...(byParent.get(k) ?? []), n]);
    }
    const build = (pid: string | null, d: number): any[] =>
      (byParent.get(pid) ?? []).map((n) => {
        const kids = byParent.get(n.id) ?? [];
        return {
          ...crumb(n),
          ...(n.isPrivate ? { private: true } : {}),
          ...(n.isTemplate ? { template: true } : {}),
          ...(kids.length ? (d > 1 ? { children: build(n.id, d - 1) } : { childCount: kids.length }) : {}),
        };
      });
    if (parentId && !tree.some((n) => n.id === parentId)) await visiblePage(req, parentId);
    return { parentId, pages: build(parentId, depth) };
  }),
);

// A newly created page has no children yet. An empty host ID prevents
// Markdown links to existing root pages being mistaken for child blocks.
async function initialBlocks(b: { markdown?: unknown; blocks?: unknown }, userId: string) {
  return b.markdown === undefined && b.blocks === undefined ? [] : inputBlocks(b, "", userId);
}

/** Create a page (or database row when the parent is a database), with optional Markdown or block content. */
agentApiRouter.post(
  "/pages",
  h(async (req, res) => {
    const caller = callerOf(req);
    const b = req.body ?? {};
    const parentId = b.parentId ? pageIdFrom(b.parentId) : null;
    const parent = parentId ? await visiblePage(req, parentId) : null;
    const blocks = await initialBlocks(b, req.user!.id);
    const expected = parent?.kind === "database" && b.properties ? (await databaseInfo(req, parent.id)).schema : undefined;
    const schema = expected && structuredClone(expected);
    const conv = schema && await convertProps(schema, b.properties, await ctxOf(req));
    const pages = await createAgentPages(req, res, parentId, [{
      title: conv?.title ?? (typeof b.title === "string" ? b.title : ""),
      icon: b.icon ?? null,
      cover: b.cover,
      isPrivate: !!b.isPrivate,
      templateId: b.templateId ? pageIdFrom(b.templateId) : undefined,
      kind: b.kind === "database" ? "database" : "page",
      isTemplate: !!b.isTemplate,
      props: conv && dropNulls(conv.props),
      blocks,
    }], expected && schema ? prepareRows(req, expected, schema, !!conv?.schemaChanged) : undefined);
    if (pages && conv?.schemaChanged) emit({ type: "database", id: parent!.id });
    if (pages) return pageView(caller, req, pages[0].id, "none");
  }),
);

const dropNulls = (o: Page["props"]) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== null));

// ---------------------------------------------------------------------------
// Content and blocks

agentApiRouter.get(
  "/pages/:id/content",
  h(async (req) => {
    const p = await visiblePage(req, id(req));
    return { id: p.id, ...(await contentOut(p.id, String(req.query.format ?? "both"), req.user!.id, req.query)) };
  }),
);

agentApiRouter.put(
  "/pages/:id/content",
  h(async (req) => {
    const p = await editable(req, id(req));
    return replaceContent(p.id, req.user!, await inputBlocks(req.body ?? {}, p.id, req.user!.id), req.body?.ifRevision);
  }),
);

function positionOf(b: any): Position {
  const pos: Position = {};
  if (b.after) pos.after = String(b.after);
  else if (b.before) pos.before = String(b.before);
  else if (b.parent) pos.parent = String(b.parent);
  pos.at = b.at === "start" ? "start" : "end";
  return pos;
}

/** Like positionOf, but refuses a mix of destinations instead of picking one. */
function strictPosition(b: any): Position {
  const targets = [b.after, b.before, b.parent].filter(v => v !== undefined);
  if (targets.length > 1 || targets.some(v => typeof v !== "string" || !v) ||
      (b.at !== undefined && (b.after || b.before || !["start", "end"].includes(b.at))))
    throw new AgentError(400, "Give one destination. Use at only for page or parent placement.");
  return positionOf(b);
}

const blockIds = (v: unknown): string[] => {
  if (!Array.isArray(v) || !v.length || v.some(id => typeof id !== "string" || !id)) throw new AgentError(400, "Give ids, a list of block ids.");
  return v;
};

async function updateOperation(b: any, blockId: string, page: string, userId: string): Promise<Operation> {
  if (typeof b.markdown === "string") return { action: "update", id: blockId, blocks: await inputBlocks(b, page, userId) };
  if (b.type === undefined && b.props === undefined && b.content === undefined && b.children === undefined) {
    throw new AgentError(400, "Give markdown, or at least one of type, props, content, children");
  }
  return { action: "update", id: blockId, patch: { type: b.type, props: b.props, content: b.content, children: b.children } };
}

agentApiRouter.post(
  "/pages/:id/blocks",
  h(async (req) => {
    const p = await editable(req, id(req));
    const blocks = await inputBlocks(req.body ?? {}, p.id, req.user!.id);
    return editBlock(p.id, req.user!, { action: "insert", blocks, pos: positionOf(req.body ?? {}) }, req.body?.ifRevision);
  }),
);

agentApiRouter.patch(
  "/pages/:id/blocks/:blockId",
  h(async (req) => {
    const p = await editable(req, id(req));
    const b = req.body ?? {};
    const patch = typeof b.markdown !== "string" && b.block && typeof b.block === "object" ? b.block : b;
    return editBlock(p.id, req.user!, await updateOperation(patch, param(req, "blockId"), p.id, req.user!.id), b.ifRevision);
  }),
);

agentApiRouter.delete(
  "/pages/:id/blocks/:blockId",
  h(async (req) => editBlock((await editable(req, id(req))).id, req.user!, { action: "delete", ids: [param(req, "blockId")] })),
);

agentApiRouter.post(
  "/pages/:id/blocks/move",
  h(async (req) => {
    const p = await editable(req, id(req));
    const b = req.body ?? {};
    return editBlock(p.id, req.user!, { action: "move", ids: blockIds(b.ids), pos: strictPosition(b) }, b.ifRevision);
  }),
);

agentApiRouter.post(
  "/pages/:id/blocks/delete",
  h(async (req) => {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(String) : [];
    return editBlock((await editable(req, id(req))).id, req.user!, { action: "delete", ids }, req.body?.ifRevision);
  }),
);

const MAX_OPERATIONS = 200;

/** Several block changes as one: all of them or none. */
agentApiRouter.post(
  "/pages/:id/edit",
  h(async (req) => {
    const p = await editable(req, id(req));
    const list = req.body?.operations;
    if (!Array.isArray(list) || !list.length || list.length > MAX_OPERATIONS) throw new AgentError(400, `Give 1 to ${MAX_OPERATIONS} operations.`);
    const operations: Operation[] = [];
    for (const [i, b] of list.entries()) {
      try {
        if (b?.action === "insert") operations.push({ action: "insert", pos: strictPosition(b), blocks: await inputBlocks(b, p.id, req.user!.id) });
        else if (b?.action === "update") {
          if (typeof b.id !== "string" || !b.id) throw new AgentError(400, "Give id, the block to update.");
          operations.push(await updateOperation(b, b.id, p.id, req.user!.id));
        } else if (b?.action === "delete") operations.push({ action: "delete", ids: blockIds(b.ids) });
        else if (b?.action === "move") operations.push({ action: "move", ids: blockIds(b.ids), pos: strictPosition(b) });
        else throw new AgentError(400, "Expected action insert, update, delete or move.");
      } catch (e) {
        if (e instanceof AgentError) e.message = `Operation ${i + 1}: ${e.message} No changes applied.`;
        throw e;
      }
    }
    return editBlocks(p.id, req.user!, operations, req.body.ifRevision);
  }),
);

// ---------------------------------------------------------------------------
// Comments

agentApiRouter.get(
  "/pages/:id/comments",
  h(async (req) => {
    const p = await visiblePage(req, id(req));
    return { pageId: p.id, threads: await listComments(p.id, req.query.includeResolved === "true", req.user!.id) };
  }),
);

// Commenting needs comment access (people who can only comment write threads, never content).
agentApiRouter.post(
  "/pages/:id/comments",
  h(async (req) => {
    const { page, role } = await commentable(req, id(req));
    const b = req.body ?? {};
    return addComment(
      page.id,
      req.user!,
      String(b.text ?? ""),
      {
        blockId: b.blockId ? String(b.blockId) : undefined,
        quote: b.quote ? String(b.quote) : undefined,
      },
      role,
    );
  }),
);

agentApiRouter.post(
  "/pages/:id/comments/:threadId/replies",
  h(async (req) => {
    const { page, role } = await commentable(req, id(req));
    return replyToComment(page.id, req.user!, param(req, "threadId"), String(req.body?.text ?? ""), role);
  }),
);

agentApiRouter.put(
  "/pages/:id/comments/:threadId/comments/:commentId",
  h(async (req) => {
    const { page, role } = await commentable(req, id(req));
    return editComment(page.id, req.user!, param(req, "threadId"), param(req, "commentId"), String(req.body?.text ?? ""), role);
  }),
);

agentApiRouter.post(
  "/pages/:id/comments/:threadId/resolve",
  h(async (req) => {
    const { page, role } = await commentable(req, id(req));
    return resolveComment(page.id, req.user!, param(req, "threadId"), req.body?.resolved !== false, role);
  }),
);

// ---------------------------------------------------------------------------
// Databases

async function databaseInfo(req: Request, dbId: string) {
  const hit = await readableDatabase(dbId, req.user!.id);
  if (!hit) throw new AgentError(404, "Not found");
  return hit;
}

async function loadDb(caller: Caller, dbId: string): Promise<{ schema: DatabaseSchema; rows: Page[]; page: Page }> {
  const d = await callApi(caller, "GET", `/databases/${encodeURIComponent(dbId)}`);
  const page = (await getPage(dbId))!;
  return { schema: d.schema, rows: d.rows, page };
}

async function saveSchema(caller: Caller, expected: DatabaseSchema, patch: Partial<Pick<DatabaseSchema, "properties" | "views">>) {
  return (await callApi(caller, "PATCH", `/databases/${expected.pageId}`, { ...patch, expected })) as DatabaseSchema;
}

async function rowProps(caller: Caller, req: Request, dbId: string, input: Record<string, unknown>) {
  const { schema: expected } = await databaseInfo(req, dbId);
  const schema = structuredClone(expected);
  const ctx = await ctxOf(req);
  const conv = await convertProps(schema, input, ctx);
  const saved = conv.schemaChanged ? await saveSchema(caller, expected, { properties: schema.properties }) : schema;
  return { ...conv, schema: saved, ctx };
}

/** Create a database together with its validated initial properties. */
agentApiRouter.post(
  "/databases",
  h(async (req, res) => {
    const b = req.body ?? {};
    if (b.properties !== undefined && !Array.isArray(b.properties)) throw new AgentError(400, "properties must be an array");
    let properties: PropertyDef[] | undefined;
    if (b.properties?.length) {
      const title = { id: TITLE_PROP_ID, name: "Name", type: "text" } as PropertyDef;
      const defs = [title];
      for (const p of b.properties) {
        if (p?.type === "title") {
          if (p.name) title.name = String(p.name);
        } else {
          if (p?.relationDatabaseId) await relationTarget(req, p.relationDatabaseId);
          defs.push(propertyDef(p, defs));
        }
      }
      properties = cleanProperties(defs);
    }
    const pages = await createAgentPages(req, res, b.parentId ? pageIdFrom(b.parentId) : null, [{
      kind: "database", title: String(b.title ?? ""), icon: b.icon ?? null, isPrivate: !!b.isPrivate, properties,
    }]);
    if (!pages) return;
    const page = pages[0];
    return describeSchema(page, (await databaseInfo(req, page.id)).schema, await ctxOf(req));
  }),
);

agentApiRouter.get(
  "/databases/:id",
  h(async (req) => {
    const { schema, page, rows } = await loadDb(callerOf(req), id(req));
    return { ...(await describeSchema(page, schema, await ctxOf(req))), rowCount: rows.length };
  }),
);

agentApiRouter.post(
  "/databases/:id/query",
  h(async (req) => {
    const { schema, rows, page } = await loadDb(callerOf(req), id(req));
    const b = req.body ?? {};
    const res = await queryRows(schema, rows, b, await ctxOf(req));
    if (b.includeContent) {
      for (const r of res.rows.slice(0, 25) as any[]) r.markdown = await exportMarkdown(await readBlocks(r.id), req.user!.id);
    }
    return { database: { id: page.id, title: page.title }, ...res };
  }),
);

// convertProps can append select options. Keep those changes in the same
// transaction as the rows, so an invalid template or body rolls back both.
function prepareRows(req: Request, expected: DatabaseSchema, schema: DatabaseSchema, changed: boolean) {
  return async (parent: Page | null) => {
    if (!parent || parent.kind !== "database" || parent.id !== expected.pageId) throw new AgentError(409, "Database changed. Read it again.");
    if (!changed) return;
    if (parent.locked) throw new AgentError(LOCKED, DATABASE_LOCKED);
    const saved = await applySchemaChange(parent, req.user!.id, { properties: schema.properties, expected });
    if (!saved) throw new AgentError(404, "Database unavailable");
  };
}

agentApiRouter.post(
  "/databases/:id/rows",
  h(async (req, res) => {
    const dbId = id(req);
    const b = req.body ?? {};
    if (b.rows !== undefined && !Array.isArray(b.rows)) throw new AgentError(400, "rows must be an array");
    const input: any[] = Array.isArray(b.rows) ? b.rows : [b];
    if (!input.length) throw new AgentError(400, "No rows given");
    if (input.length > 100) throw new AgentError(400, "At most 100 rows per call");
    const { schema: expected } = await databaseInfo(req, dbId);
    const schema = structuredClone(expected);
    const ctx = await ctxOf(req);
    const items = [];
    let changed = false;
    for (const r of input) {
      if (!r || typeof r !== "object" || Array.isArray(r)) throw new AgentError(400, "Each row must be an object");
      const c = await convertProps(schema, r.properties ?? {}, ctx);
      changed ||= c.schemaChanged;
      items.push({
        title: r.title !== undefined ? String(r.title) : c.title ?? "",
        icon: r.icon ?? null,
        props: dropNulls(c.props),
        templateId: r.templateId ? pageIdFrom(r.templateId) : undefined,
        blocks: await initialBlocks(r, req.user!.id),
      });
    }
    const created = await createAgentPages(req, res, dbId, items, prepareRows(req, expected, schema, changed));
    if (!created) return;
    // Process new assignments before the schema event establishes an Inbox baseline.
    if (changed) emit({ type: "database", id: dbId });
    return { rows: await readableRows(created, schema, ctx) };
  }),
);

agentApiRouter.patch(
  "/rows/:id",
  h(async (req) => {
    const caller = callerOf(req);
    const row = await visiblePage(req, id(req), "edit");
    if (!row.databaseId) throw new AgentError(400, "This page is not a database row. Use update_page for normal pages.");
    if (row.deletedAt) throw new AgentError(409, "This row is in the trash. Restore it before editing.");
    const b = req.body ?? {};
    const conv = await rowProps(caller, req, row.databaseId, b.properties ?? {});
    const patch: Record<string, unknown> = {};
    if (Object.keys(conv.props).length) patch.props = conv.props;
    const title = b.title !== undefined ? String(b.title) : conv.title;
    if (title !== undefined) patch.title = title;
    if (b.icon !== undefined) patch.icon = b.icon;
    const updated = Object.keys(patch).length ? await callApi(caller, "PATCH", `/pages/${row.id}`, patch) : row;
    return readableRow(updated, conv.schema, conv.ctx);
  }),
);

// ---- properties

const PROP_TYPES = [
  "text",
  "number",
  "select",
  "multi_select",
  "status",
  "date",
  "checkbox",
  "url",
  "email",
  "phone",
  "person",
  "relation",
  "created_time",
  "last_edited_time",
  "created_by",
  "last_edited_by",
];
const COLORS = ["default", "gray", "brown", "orange", "yellow", "green", "blue", "purple", "pink", "red"];
const NUMBER_FORMATS = ["number", "percent", "dollar", "euro", "shekel"];

/** A database the caller can see, for a relation property. */
async function relationTarget(req: Request, raw: unknown): Promise<Page> {
  const rel = await visiblePage(req, pageIdFrom(raw));
  if (rel.kind !== "database") throw new AgentError(400, "relationDatabaseId must be a database");
  return rel;
}

function optionsFrom(raw: unknown, existing: PropertyDef["options"] = []) {
  if (!Array.isArray(raw)) return existing;
  return raw.map((o: any, i: number) => {
    const name = typeof o === "string" ? o : String(o?.name ?? "");
    const prev = existing.find((x) => x.id === o?.id) ?? existing.find((x) => x.name.toLowerCase() === name.trim().toLowerCase());
    const color = COLORS.includes(o?.color) ? o.color : prev?.color ?? COLORS[(i % (COLORS.length - 1)) + 1];
    return { id: prev?.id ?? newId(), name: name.trim() || "Option", color };
  });
}

function propertyDef(p: any, existing: PropertyDef[]): PropertyDef {
  const name = String(p?.name ?? "").trim();
  if (!name) throw new AgentError(400, "Property needs a name");
  if (existing.some((x) => x.name.toLowerCase() === name.toLowerCase())) throw new AgentError(400, `A property named "${name}" already exists`);
  const type = String(p?.type ?? "text");
  if (!PROP_TYPES.includes(type)) throw new AgentError(400, `Unknown property type "${type}". Types: ${PROP_TYPES.join(", ")}`);
  const def: PropertyDef = { id: newId(), name, type: type as PropertyDef["type"] };
  if (SELECTS.includes(type)) {
    def.options = optionsFrom(p.options);
    if (type === "status" && !def.options.length) {
      def.options = optionsFrom([
        { name: "Not started", color: "default" },
        { name: "In progress", color: "blue" },
        { name: "Done", color: "green" },
      ]);
    }
  }
  if (type === "number") def.numberFormat = NUMBER_FORMATS.includes(p.numberFormat) ? p.numberFormat : "number";
  if (type === "relation") {
    if (!p.relationDatabaseId) throw new AgentError(400, "A relation property needs relationDatabaseId (the related database's id)");
    def.relationDatabaseId = pageIdFrom(p.relationDatabaseId);
  }
  return def;
}

agentApiRouter.post(
  "/databases/:id/properties",
  h(async (req) => {
    const caller = callerOf(req);
    const { schema, page } = await databaseInfo(req, id(req));
    if (req.body?.relationDatabaseId) await relationTarget(req, req.body.relationDatabaseId);
    const def = propertyDef(req.body ?? {}, schema.properties);
    const saved = await saveSchema(caller, schema, { properties: [...schema.properties, def] });
    return { property: (await describeSchema(page, saved, await ctxOf(req))).properties.find((p) => p.id === def.id) };
  }),
);

agentApiRouter.patch(
  "/databases/:id/properties/:prop",
  h(async (req) => {
    const caller = callerOf(req);
    const { schema, page } = await databaseInfo(req, id(req));
    const props: PropertyDef[] = JSON.parse(JSON.stringify(schema.properties));
    const target = props.find((p) => p.id === mustProp(schema, param(req, "prop")).id)!;
    const b = req.body ?? {};
    if (b.name !== undefined) {
      const name = String(b.name).trim();
      if (!name) throw new AgentError(400, "Name cannot be empty");
      if (props.some((p) => p !== target && p.name.toLowerCase() === name.toLowerCase())) throw new AgentError(400, `A property named "${name}" already exists`);
      target.name = name;
    }
    if (b.type !== undefined && target.id !== TITLE_PROP_ID) {
      if (!PROP_TYPES.includes(b.type)) throw new AgentError(400, `Unknown property type "${b.type}". Types: ${PROP_TYPES.join(", ")}`);
      target.type = b.type;
      if (SELECTS.includes(b.type)) target.options ??= [];
      if (b.type === "relation" && !b.relationDatabaseId && !target.relationDatabaseId) throw new AgentError(400, "A relation property needs relationDatabaseId");
    }
    if (b.relationDatabaseId !== undefined) target.relationDatabaseId = (await relationTarget(req, b.relationDatabaseId)).id;
    if (b.numberFormat !== undefined) {
      if (!NUMBER_FORMATS.includes(b.numberFormat)) throw new AgentError(400, `numberFormat must be one of ${NUMBER_FORMATS.join(", ")}`);
      target.numberFormat = b.numberFormat;
    }
    const isSelect = SELECTS.includes(target.type);
    if ((b.options || b.addOptions || b.removeOptions || b.renameOptions) && !isSelect) {
      throw new AgentError(400, `"${target.name}" is a ${target.type} property and has no options`);
    }
    if (b.options) target.options = optionsFrom(b.options, target.options);
    if (Array.isArray(b.addOptions)) {
      const add = optionsFrom(b.addOptions, target.options).filter((o) => !target.options!.some((x) => x.id === o.id));
      target.options = [...(target.options ?? []), ...add];
    }
    if (Array.isArray(b.removeOptions)) {
      const rm = b.removeOptions.map((s: unknown) => String(s).toLowerCase());
      target.options = (target.options ?? []).filter((o) => !rm.includes(o.name.toLowerCase()) && !rm.includes(o.id.toLowerCase()));
    }
    if (b.renameOptions && typeof b.renameOptions === "object") {
      for (const [from, to] of Object.entries(b.renameOptions)) {
        const o = target.options?.find((x) => x.id === from || x.name.toLowerCase() === from.toLowerCase());
        if (!o) throw new AgentError(400, `"${from}" is not an option of "${target.name}"`);
        o.name = String(to);
      }
    }
    if (b.optionColors && typeof b.optionColors === "object") {
      for (const [k, c] of Object.entries(b.optionColors)) {
        const o = target.options?.find((x) => x.id === k || x.name.toLowerCase() === k.toLowerCase());
        if (o && COLORS.includes(String(c))) o.color = c as any;
      }
    }
    const saved = await saveSchema(caller, schema, { properties: props });
    return { property: (await describeSchema(page, saved, await ctxOf(req))).properties.find((p) => p.id === target.id) };
  }),
);

agentApiRouter.delete(
  "/databases/:id/properties/:prop",
  h(async (req) => {
    const caller = callerOf(req);
    const { schema, page } = await databaseInfo(req, id(req));
    const prop = mustProp(schema, param(req, "prop"));
    if (prop.id === TITLE_PROP_ID) throw new AgentError(400, "The title property cannot be deleted");
    await saveSchema(caller, schema, { properties: schema.properties.filter((p) => p.id !== prop.id) });
    return { deleted: prop.name };
  }),
);

// ---- views

function viewPatch(schema: DatabaseSchema, b: any, ctx: Ctx) {
  const out: Record<string, unknown> = {};
  if (b.name !== undefined) out.name = String(b.name);
  if (b.type !== undefined) {
    if (!["table", "board", "list", "calendar", "gallery"].includes(b.type)) throw new AgentError(400, "View type must be table, board, list, calendar or gallery");
    out.type = b.type;
  }
  if (b.advanced !== undefined) out.advanced = b.advanced === null ? undefined : convertGroup(schema, b.advanced, ctx);
  if (b.filters !== undefined) out.filters = convertFilters(schema, b.filters ?? [], ctx);
  if (b.sorts !== undefined) out.sorts = convertSorts(schema, b.sorts ?? []);
  if (b.groupBy !== undefined) {
    if (b.groupBy === null) out.groupBy = undefined;
    else {
      const p = mustProp(schema, String(b.groupBy));
      if (!canGroupBy(p.type)) throw new AgentError(400, "Choose a property to group by");
      out.groupBy = p.id;
    }
  }
  if (b.dateProperty !== undefined) {
    if (b.dateProperty === null) out.dateProp = undefined;
    else {
      const p = mustProp(schema, String(b.dateProperty));
      if (!["date", "created_time", "last_edited_time"].includes(p.type)) throw new AgentError(400, "dateProperty must be a date property");
      out.dateProp = p.id;
    }
  }
  if (b.hidden !== undefined) out.hidden = (b.hidden ?? []).map((k: string) => mustProp(schema, k).id).filter((x: string) => x !== TITLE_PROP_ID);
  if (b.order !== undefined) out.order = (b.order ?? []).map((k: string) => mustProp(schema, k).id);
  return { ...out, ...viewLayout(schema, b) };
}

function autoView(schema: DatabaseSchema, v: any) {
  // Boards need a group property and calendars a date property; pick sensible ones.
  if (v.type === "board" && !v.groupBy) v.groupBy = schema.properties.find((p) => p.type === "status" || p.type === "select")?.id;
  if (v.type === "calendar" && !v.dateProp) v.dateProp = schema.properties.find((p) => p.type === "date")?.id;
  return v;
}

agentApiRouter.post(
  "/databases/:id/views",
  h(async (req) => {
    const caller = callerOf(req);
    const { schema, page } = await databaseInfo(req, id(req));
    const b = req.body ?? {};
    const view = autoView(schema, {
      id: newId(),
      name: String(b.name ?? b.type ?? "View"),
      type: "table",
      filters: [],
      sorts: [],
      hidden: [],
      widths: {},
      order: [],
      ...viewPatch(schema, b, await ctxOf(req)),
    });
    const saved = await saveSchema(caller, schema, { views: [...schema.views, view] });
    return { view: (await describeSchema(page, saved, await ctxOf(req))).views.find((v) => v.id === view.id) };
  }),
);

agentApiRouter.patch(
  "/databases/:id/views/:view",
  h(async (req) => {
    const caller = callerOf(req);
    const { schema, page } = await databaseInfo(req, id(req));
    const target = mustView(schema, param(req, "view"));
    const next = autoView(schema, { ...target, ...viewPatch(schema, req.body ?? {}, await ctxOf(req)) });
    const saved = await saveSchema(caller, schema, { views: schema.views.map((v) => (v.id === target.id ? next : v)) });
    return { view: (await describeSchema(page, saved, await ctxOf(req))).views.find((v) => v.id === target.id) };
  }),
);

agentApiRouter.delete(
  "/databases/:id/views/:view",
  h(async (req) => {
    const caller = callerOf(req);
    const { schema, page } = await databaseInfo(req, id(req));
    const target = mustView(schema, param(req, "view"));
    if (schema.views.length <= 1) throw new AgentError(400, "A database needs at least one view");
    await saveSchema(caller, schema, { views: schema.views.filter((v) => v.id !== target.id) });
    return { deleted: target.name };
  }),
);

// ---------------------------------------------------------------------------
// Uploads from a URL or base64, optionally inserted into a page

const MAX_UPLOAD = 50 * 1024 * 1024;
const EXT: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "image/svg+xml": ".svg",
  "image/avif": ".avif",
  "application/pdf": ".pdf",
  "video/mp4": ".mp4",
  "video/webm": ".webm",
  "audio/mpeg": ".mp3",
  "audio/wav": ".wav",
  "audio/ogg": ".ogg",
  "text/plain": ".txt",
  "text/csv": ".csv",
  "application/json": ".json",
  "application/zip": ".zip",
};
const MIME_OF: Record<string, string> = Object.fromEntries(Object.entries(EXT).map(([m, e]) => [e, m]));
MIME_OF[".jpeg"] = "image/jpeg";

function blockTypeFor(mime: string) {
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  return "file";
}

// File access alone does not grant access to the labels on other pages.
// Resolve a particular occurrence from live editor state, never from a saved copy of its name.
async function fileReference(user: string, workspace: string, name: string, page: string, block?: string) {
  const { nodes, access } = await loadChains(user, [page]);
  if (nodes.get(page)?.workspaceId !== workspace || !access(page)) return;
  const matches = attachments(await readBlocks(page)).filter(f =>
    f.file_id === "/uploads/" + name && (!block || f.block_id === block));
  if (!matches.length || matches.some(f => f.name !== matches[0].name)) return;
  return matches[0];
}

agentApiRouter.get(
  "/uploads",
  h(async (req, res) => {
    res.set("Cache-Control", "private, no-store");
    const token = bearerFrom(req.headers.authorization);
    if (!token || (req.authVia !== "pat" && req.authVia !== "oauth")) throw new AgentError(403, "Use an agent token to issue a download link.");
    const name = uploadName(req.query.fileId);
    const owner = req.workspaceId && await readableUpload(req.user!.id, name, req.workspaceId);
    if (!owner) throw new AgentError(404, "File not found");
    const page = req.query.pageId ? pageIdFrom(req.query.pageId) : owner.pageId;
    const block = typeof req.query.blockId === "string" ? req.query.blockId : undefined;
    const file = page ? await fileReference(req.user!.id, owner.workspaceId, name, page, block) : undefined;
    if (!file && (req.query.pageId || block)) throw new AgentError(404, "File reference not found. Check the page and block IDs.");
    // The name it was uploaded with only through a page the caller can see it on (the owner page
    // may be private: the file can also be reachable through a copy of it on another page).
    const original = file || (owner.pageId && await pageAccess(owner.pageId, req.user!.id)) ? owner.originalName ?? null : null;
    const filename = downloadFilename(file?.name, original) ?? name;
    const ref = page && file?.name ? { page, block: file.block_id } : undefined;
    return {
      file_id: req.query.fileId, workspace_id: owner.workspaceId, filename, size: owner.size,
      content_type: owner.contentType || MIME_OF[path.extname(original ?? name).toLowerCase()] || "application/octet-stream",
      ...await downloadLink(req.authVia, hashToken(token), owner.workspaceId, name, ref),
    };
  }),
);

// The link is the only credential on this route. Never use ambient cookies
// or a caller-supplied workspace to widen the original grant.
export async function redeemDownload(req: Request, res: Response) {
  res.set("Cache-Control", "private, no-store");
  const name = param(req, "name");
  const grant = await downloadGrant(name, req.query.ticket);
  if (!grant) return res.status(404).end();
  const auth = await verifyTokenHash(grant.kind, grant.hash);
  if (!auth || workspaceForToken(auth, grant.workspace, "GET") !== grant.workspace) return res.status(404).end();
  const owner = await readableUpload(auth.user.id, name, grant.workspace);
  if (!owner) return res.status(404).end();
  const file = grant.ref && await fileReference(auth.user.id, grant.workspace, name, grant.ref.page, grant.ref.block);
  if (grant.ref && !file) return res.status(404).end();
  res.locals.uploadFilename = downloadFilename(file?.name, owner.originalName) ?? name;
  try {
    await streamDownload(name, owner.key, req, res);
  } catch {
    if (res.headersSent) res.destroy();
    else if (!res.destroyed) res.status(503).end();
  }
}

agentApiRouter.post(
  "/uploads",
  h(async (req) => {
    if (!options.uploads) throw new AgentError(403, UPLOADS_OFF);
    const b = req.body ?? {};
    // Check the target page first, so nothing is downloaded or stored for a page the caller cannot edit.
    const target = b.pageId ? await editable(req, pageIdFrom(b.pageId)) : null;
    if (!target && !(await isMember(req.user!.id))) throw new AgentError(403, "Guests can only upload files into a page they can edit (give pageId).");
    if (b.ifRevision !== undefined) {
      if (!target) throw new AgentError(400, "A revision requires a page.");
      if ((await readSnapshot(target.id)).revision !== b.ifRevision)
        throw new AgentError(409, "Page revision changed. Read get_page again before uploading.");
    }
    let data: Buffer;
    let contentType = typeof b.contentType === "string" ? b.contentType : "";
    let name = typeof b.filename === "string" ? originalFilename(b.filename) : null;
    if (typeof b.url === "string" && b.url) {
      const got = await safeDownload(b.url, { allowPrivate: process.env.AGENT_ALLOW_PRIVATE_URLS === "true", maxBytes: MAX_UPLOAD });
      data = got.data;
      contentType ||= got.contentType;
      name ??= originalFilename(got.name);
    } else if (typeof b.base64 === "string" && b.base64) {
      const m = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(b.base64);
      if (m) contentType ||= m[1] ?? "";
      data = Buffer.from(m ? m[3] : b.base64, "base64");
      if (!data.length) throw new AgentError(400, "base64 is empty or invalid");
      if (data.length > MAX_UPLOAD) throw new AgentError(413, "File is larger than 50 MB");
    } else {
      throw new AgentError(400, "Provide url or base64");
    }
    contentType = contentType.length <= 255 && /^[\w.+-]+\/[\w.+-]+$/.test(contentType) ? contentType.toLowerCase() : "";
    let ext = path.extname(name ?? "").toLowerCase();
    if (!/^\.[a-z0-9]{1,8}$/.test(ext)) ext = EXT[contentType] ?? ".bin";
    contentType ||= MIME_OF[ext] ?? "application/octet-stream";
    name ??= `file${ext}`;
    const file = newId() + ext;
    const dest = path.join(UPLOAD_DIR, file);
    try {
      await stageUpload(dest, data.length, () => fs.promises.writeFile(dest, data, { flag: "wx" }));
    } catch (e) {
      if (lowSpace(e)) throw new AgentError(507, uploadSpaceMessage);
      throw e;
    }
    await recordUpload(file, target?.workspaceId ?? req.workspaceId!, target?.id ?? null, req.user!.id, name, contentType);
    const out: Record<string, unknown> = { file_id: `/uploads/${file}`, url: `/uploads/${file}`, absoluteUrl: `${PUBLIC_URL}/uploads/${file}`, name, size: data.length, contentType };
    if (target) {
      const p = await editable(req, target.id);
      const type = blockTypeFor(contentType);
      const block: any = { type, props: { url: `/uploads/${file}`, name, ...(b.caption ? { caption: String(b.caption) } : {}) } };
      const [withId] = await inputBlocks({ blocks: [block] }, p.id, req.user!.id);
      const pos: Position = b.afterBlockId ? { after: String(b.afterBlockId) } : { at: "end" };
      const { revision } = await editBlock(p.id, req.user!, { action: "insert", blocks: [withId], pos }, b.ifRevision);
      out.revision = revision;
      out.pageId = p.id;
      out.blockId = withId.id;
      out.blockType = type;
    }
    return out;
  }),
);

// ---------------------------------------------------------------------------
// Sharing: the Share menu for agents. Every change goes through /api/pages/:id/sharing,
// so the Full access rule, "someone keeps full access" and the `shared` event apply as in the UI.

const SHARE_LEVELS = ["full", "edit", "comment", "view"];
const looksLikeEmail = (s: string) => /^[^\s@]+@[^\s@]+$/.test(s);
const fromParent = (o: { title: string; visible: boolean } | null) => (o ? (o.visible ? o.title || "Untitled" : "a parent page") : null);

function sharingOut(s: ShareInfo | { pageId: string; level: null; removed: true }) {
  if (!s.level) return { pageId: s.pageId, level: null, removed: true, note: "You removed your own access to this page." };
  const info = s as ShareInfo;
  return {
    pageId: info.pageId,
    url: url(info.pageId),
    level: info.level,
    canShare: info.canShare,
    unlinked: info.unlinked,
    generalAccess: { workspace: info.workspace.name, level: info.workspace.level, inheritedFrom: fromParent(info.workspace.inheritedFrom) },
    people: info.people.map((p) => ({
      ...(p.type === "user" ? { id: p.id } : {}),
      name: p.name,
      email: p.email || undefined,
      type: p.type,
      level: p.level,
      guest: p.guest,
      ...(p.you ? { you: true } : {}),
      ...(p.type === "email" ? { pending: true } : {}),
      inheritedFrom: fromParent(p.inheritedFrom),
    })),
    ...(info.publish ? { published: publishedOut(info.publish) } : {}),
  };
}

/** Publish to web, as General access in the Share menu shows it. */
function publishedOut(p: NonNullable<ShareInfo["publish"]>) {
  if (p.published) return { public: true, url: p.published.url, pages: p.pages, canUnpublish: p.canUnpublish };
  if (p.via) return { public: true, url: p.via.url, viaParent: p.via.title || "a parent page", note: "Public as part of a published parent page. Unpublish that page to take this one down." };
  return { public: false, canPublish: p.canPublish, ...(p.reason ? { reason: p.reason } : { pages: p.pages }), ...(p.ownSharing ? { note: "Has its own sharing, so it isn't published with its parent page." } : {}) };
}

function shareLevel(v: unknown, allowNone: boolean): string {
  const ok = allowNone ? [...SHARE_LEVELS, "none"] : SHARE_LEVELS;
  if (typeof v !== "string" || !ok.includes(v)) throw new AgentError(400, `level must be ${ok.join(", ")}`);
  return v;
}

/** A workspace user by id, email or name (as person properties resolve), else null. */
async function userFor(req: Request, key: string) {
  return findListed((await ctxOf(req)).users, key);
}

function findListed(users: { id: string; email: string; name: string }[], key: string) {
  const k = key.trim().toLowerCase();
  return users.find((u) => u.id === key) ?? users.find((u) => !!u.email && u.email.toLowerCase() === k) ?? users.find((u) => u.name.trim().toLowerCase() === k) ?? null;
}

agentApiRouter.get(
  "/pages/:id/sharing",
  h(async (req) => {
    const page = await visiblePage(req, id(req));
    return sharingOut(await callApi(callerOf(req), "GET", `/pages/${page.id}/sharing`));
  }),
);

agentApiRouter.post(
  "/pages/:id/sharing",
  h(async (req) => {
    const page = await visiblePage(req, id(req));
    const raw: unknown[] = Array.isArray(req.body?.people) ? req.body.people : typeof req.body?.people === "string" ? [req.body.people] : [];
    if (!raw.length) throw new AgentError(400, "Give people: emails, names or user ids");
    const users = (await ctxOf(req)).users;
    const people = raw.map((v) => {
      const key = String(v ?? "").trim();
      const u = findListed(users, key);
      if (u) return { userId: u.id };
      if (looksLikeEmail(key)) return { email: key };
      throw new AgentError(400, `Unknown person "${key}". Use list_users to see workspace members, or give an email to invite someone new.`);
    });
    const level = req.body?.level === undefined ? "edit" : shareLevel(req.body.level, false);
    return sharingOut(await callApi(callerOf(req), "POST", `/pages/${page.id}/sharing/invite`, { people, level }));
  }),
);

agentApiRouter.patch(
  "/pages/:id/sharing/people",
  h(async (req) => {
    const page = await visiblePage(req, id(req));
    const key = String(req.body?.person ?? "").trim();
    if (!key) throw new AgentError(400, "Give person: a name, email or user id");
    const level = shareLevel(req.body?.level, true);
    const caller = callerOf(req);
    // Prefer someone already in the Share list (people and pending invites), then any workspace user.
    const current: ShareInfo = await callApi(caller, "GET", `/pages/${page.id}/sharing`);
    const k = key.toLowerCase();
    const listed =
      current.people.find((p) => p.id === key) ??
      current.people.find((p) => !!p.email && p.email.toLowerCase() === k) ??
      current.people.find((p) => p.name.trim().toLowerCase() === k);
    if (listed) return sharingOut(await callApi(caller, "PATCH", `/pages/${page.id}/sharing/people`, { type: listed.type, id: listed.id, level }));
    // Someone not in the list yet: giving them a level is the same as sharing with them.
    const u = level === "none" ? null : await userFor(req, key);
    const person = u ? { userId: u.id } : level !== "none" && looksLikeEmail(key) ? { email: key } : null;
    if (!person) throw new AgentError(400, `"${key}" is not in this page's sharing list. Use get_page_sharing to see who has access.`);
    return sharingOut(await callApi(caller, "POST", `/pages/${page.id}/sharing/invite`, { people: [person], level }));
  }),
);

agentApiRouter.put(
  "/pages/:id/sharing/general",
  h(async (req) => {
    const page = await visiblePage(req, id(req));
    const level = shareLevel(req.body?.level, true);
    return sharingOut(await callApi(callerOf(req), "PUT", `/pages/${page.id}/sharing/general`, { level }));
  }),
);

agentApiRouter.put(
  "/pages/:id/publish",
  h(async (req) => {
    const page = await visiblePage(req, id(req));
    return sharingOut(await callApi(callerOf(req), "PUT", `/pages/${page.id}/publish`, {}));
  }),
);

agentApiRouter.delete(
  "/pages/:id/publish",
  h(async (req) => {
    const page = await visiblePage(req, id(req));
    return sharingOut(await callApi(callerOf(req), "DELETE", `/pages/${page.id}/publish`));
  }),
);

agentApiRouter.use((_req, res) => res.status(404).json({ error: "Not found" }));
