// MCP server (Streamable HTTP, stateless) at /mcp. Every tool acts as the
// token's user through the same REST API the web app uses.
import { AsyncLocalStorage } from "node:async_hooks";
import type { GrantedWorkspace } from "./tokens.ts";
import express, { Router, type Request, type Response } from "express";
import { z } from "zod";
import { CALC_LABEL, FILTER_OPS } from "../../../shared/dbModel.ts";
import { SEARCH_SORTS } from "../../../shared/searchRank.ts";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { AgentError, blockTypes, compactBlocks } from "./live.ts";
import { AGENT_UPLOAD_JSON_LIMIT } from "./common.ts";
import { PUBLIC_URL, callApi, type Caller } from "./internal.ts";
import { oauthProvider, RESOURCE_METADATA_URL } from "./oauth.ts";
import { pageIdFrom } from "./values.ts";
import { DOWNLOAD_TTL_SECONDS } from "./attachments.ts";
import { inboxTools } from "./inboxTools.ts";
import { sharingTools } from "./sharingTools.ts";

const INSTRUCTIONS = `Literacy is an open-source workspace for notes, wikis and databases. It supports nested pages with rich block content, databases (pages whose children are rows with typed properties), comments, templates, history and a trash. Use the available tools with the signed-in user’s permissions. Account security and workspace administration require the app.

Ids: every page, database and row has an id (16 lowercase letters/digits). Parameters name the role: page_id, database_id, parent_id, row_id. Any of them also accepts a page URL (${PUBLIC_URL}/p/<id>).
Files: use download_file with the exact file_id from get_page attachments or upload_file. The short-lived URL needs no extra credentials. Stream directly to disk and keep the URL private.
Finding things: use search, list_pages (the sidebar tree), recent_pages, or get_page on a known id.
Content: get_page returns Markdown and, with content_format "blocks" or "both", BlockNote blocks with ids. Change a page with those ids instead of rewriting it: insert_blocks / move_blocks / update_block / delete_blocks for one change, edit_page for several at once (all or nothing). Each returns the new revision; pass it as if_revision in the next edit, with no need to read the page again. Comments stay attached while their words are still there. replace_page_content rewrites everything and gives blocks new ids.
Markdown: links to other pages appear as [Title](${PUBLIC_URL}/p/<id>); write the same form (or /p/<id>) with the page's exact title to create a page mention, which follows renames. Any other text is kept as a normal link. A sub-page embed appears as such a link on its own line.
Page references: insert_blocks accepts {"type":"page","props":{"pageId":"<source ID>","display":"embedded","viewId":"<optional saved view ID>"}}. Use display "link" (default) or "preview" for any page, "embedded" for a database in this workspace. To make a new inline database, create_database under the host then insert its reference. Switch display with update_block props. Deleting a reference leaves its source intact.
Databases: get_database shows properties (with select options) and views. query_database filters/sorts rows; property values are read and written by property NAME with plain values (option names, person names or emails, YYYY-MM-DD dates, page ids for relations). Rows are pages: get_page / update_block work on them too.
People: @mention someone in a page with an inline {"type":"mention","props":{"user":"<user id from list_users>"}} block item (they get an Inbox notification), or in a comment by writing "@Full Name". list_notifications reads the user's own Inbox.
Comments: plain text. A page link (${PUBLIC_URL}/p/<id>, bare or as [exact title](link)) becomes a page mention; other web addresses become links.
Sharing: get_page_sharing shows who has access (levels full, edit, comment, view) and whether the page is published to the web. share_page, update_page_access and set_general_access change it and need Full access on the page. publish_page makes a page and its sub-pages public to anyone with the link; use it only when asked. unpublish_page takes it down.
Destructive actions: trash_page is reversible (restore_page); delete_page_permanently is not. Prefer trash.`;

type Args = Record<string, any>;
type Call = <T = any>(method: string, path: string, body?: unknown) => Promise<T>;

const text = (t: string) => ({ type: "text" as const, text: t });
const json = (v: unknown) => text(JSON.stringify(v));
const q = (o: Record<string, unknown>) => {
  const s = new URLSearchParams();
  for (const [k, v] of Object.entries(o)) if (v !== undefined && v !== null) s.set(k, String(v));
  const str = s.toString();
  return str ? `?${str}` : "";
};
const pid = (v: unknown) => encodeURIComponent(pageIdFrom(v));

const READ = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
const IDEMPOTENT = { ...WRITE, idempotentHint: true };
const DESTRUCTIVE = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };

// ---- shared schema pieces

const pageId = z.string().trim().min(1).refine(v => ![".", ".."].includes(pageIdFrom(v)), "Invalid page ID").describe("Page id (or page URL)");
const markdown = z.string().describe(`Content as Markdown. Mention a page with [Title](${PUBLIC_URL}/p/<pageId>); other link text is kept.`);
const blocks = z
  .array(z.record(z.string(), z.any()))
  .describe(
    `BlockNote blocks, e.g. [{"type":"heading","props":{"level":2},"content":"Title"},{"type":"checkListItem","props":{"checked":true},"content":"Done"}]. content is a string or an array of inline items ({"type":"text","text":"bold","styles":{"bold":true}}, {"type":"link","href":"https://…","content":"label"}, {"type":"pageMention","props":{"pageId":"…"}}, {"type":"mention","props":{"user":"<user id>"}} to @mention a person, who is notified). Optional children: nested blocks. Page reference: {type:"page",props:{pageId,display:"link"|"preview"|"embedded",viewId?}}. Types: ${blockTypes.join(", ")}.`,
  );
/** Short form for every tool but insert_blocks, to keep the tool list small. */
const blocksRef = z.array(z.record(z.string(), z.any())).describe("BlockNote blocks (format: see insert_blocks)");
const propertyValues = z
  .record(z.string(), z.any())
  .describe(
    'Property values keyed by property name (or id), e.g. {"Status":"Done","Tags":["a","b"],"Due":"2025-03-01","Owner":"Maya","Done":true,"Points":3}. Unknown select options are created. null clears a value.',
  );
const rule = z.object({
  property: z.string().describe("Property name or id ('title' for the title)"),
  op: z.enum(FILTER_OPS as [string, ...string[]]),
  value: z.any().optional().describe("One or several option names, people (me, name, email, id), or relation ids. Dates accept YYYY-MM-DD, today or tomorrow. For between give {start,end}, for relative use past:7:day or this:1:week."),
});
const filters = z.array(rule).describe("All must match. Use is for select/status, contains for tags, people or relations, gt/gte/lt/lte for numbers. Omit values for is_empty, is_not_empty, is_checked, is_not_checked.");
// Bound nesting in the advertised JSON schema too, without recursive references.
function group(item: z.ZodType) {
  return z.object({ op: z.enum(["and", "or"]), items: z.array(item).min(1).max(50) });
}
const subGroup = group(z.union([rule, group(rule)]));
const advanced = group(z.union([rule, subGroup])).describe("Combine rules and nested groups up to three levels deep. This group, filters and saved view must all match.");
const sorts = z.array(z.object({ property: z.string(), direction: z.enum(["asc", "desc"]).optional() }));
const options = z
  .array(z.union([z.string(), z.object({ name: z.string(), color: z.string().optional() })]))
  .describe("Option names, or {name, color}. Colors: default, gray, brown, orange, yellow, green, blue, purple, pink, red.");
const propTypes = z.enum([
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
]);
const viewFields = {
  name: z.string().optional(),
  type: z.enum(["table", "board", "list", "calendar", "gallery"]).optional(),
  filters: filters.optional(),
  advanced: advanced.nullable().optional().describe("AND/OR group. Set null to clear it."),
  sorts: sorts.optional(),
  group_by: z.string().nullable().optional().describe("Property to group a board, table or list by, including a relation"),
  date_property: z.string().nullable().optional().describe("Calendar views: date property"),
  hidden: z.array(z.string()).optional().describe("Property names to hide in this view"),
  order: z.array(z.string()).optional().describe("Property names in display order"),
  calcs: z.record(z.string(), z.string()).optional().describe("Table footer by property name or id. Functions: " + Object.keys(CALC_LABEL).join(", ")),
  freeze_to: z.string().nullable().optional().describe("Freeze through this column, or null to unfreeze"),
  wrap: z.array(z.string()).optional().describe("Properties to wrap"),
  wrap_all: z.boolean().nullable().optional(),
  vertical_lines: z.boolean().nullable().optional(),
  show_icon: z.boolean().nullable().optional(),
  card_preview: z.enum(["none", "cover"]).nullable().optional(),
  card_size: z.enum(["small", "medium", "large"]).nullable().optional(),
  fit_image: z.boolean().nullable().optional(),
  color_columns: z.boolean().nullable().optional(),
  hide_empty_groups: z.boolean().nullable().optional(),
  calendar_mode: z.enum(["month", "week"]).nullable().optional(),
  show_weekends: z.boolean().nullable().optional(),
  week_starts_monday: z.boolean().nullable().optional(),
};
const viewBody = (a: Args) => ({
  name: a.name,
  type: a.type,
  filters: a.filters,
  advanced: a.advanced,
  sorts: a.sorts,
  groupBy: a.group_by,
  dateProperty: a.date_property,
  hidden: a.hidden,
  order: a.order,
  calcs: a.calcs,
  freezeTo: a.freeze_to,
  wrap: a.wrap,
  wrapAll: a.wrap_all,
  verticalLines: a.vertical_lines,
  showIcon: a.show_icon,
  cardPreview: a.card_preview,
  cardSize: a.card_size,
  fitImage: a.fit_image,
  colorColumns: a.color_columns,
  hideEmptyGroups: a.hide_empty_groups,
  calendarMode: a.calendar_mode,
  showWeekends: a.show_weekends,
  weekStartsMonday: a.week_starts_monday,
});

const MULTI_INSTRUCTIONS = `
Use list_workspaces for authorized workspace IDs. Search and list_pages span them by default. Pass workspace_id to narrow them, especially when asked about one workspace. For edits use the workspace_id of the target. Ask if the destination is unclear.`;

// Keep routing local to this tool invocation, including its nested API calls.
// No connection-level "active workspace" for concurrent calls to race over.
const scope = new AsyncLocalStorage<GrantedWorkspace>();
const optionalWorkspace = new Set(["search", "whoami", "list_pages", "get_page", "fetch"]);
const destination = z.string().min(1).describe("ID from list_workspaces");

async function scopedTool(name: string, spaces: GrantedWorkspace[], a: Args, fn: (args: Args) => Promise<unknown>) {
  const { workspace_id, ...args } = a;
  const run = (space: GrantedWorkspace) => scope.run(space, () => fn(args));
  if (workspace_id !== undefined) {
    const space = spaces.find((w) => w.id === workspace_id);
    if (!space) throw new AgentError(403, "Workspace unavailable. Use list_workspaces.");
    return run(space);
  }
  if (name === "whoami") {
    const { user, authVia, workspaceUrl } = (await run(spaces[0])) as Args;
    return { user, authVia, workspaceUrl, workspaces: spaces };
  }
  if (name === "search") {
    // Preserve relevance order within each workspace and interleave the
    // results under one limit. Avoid unbounded parallel loopback requests.
    const groups: Args[][] = [];
    for (const space of spaces) groups.push(((await run(space)) as { results: Args[] }).results);
    const results: Args[] = [];
    const limit = args.limit ?? 20;
    for (let i = 0; i < limit; i++) {
      for (const group of groups) if (group[i] && results.length < limit) results.push(group[i]);
    }
    return { results };
  }
  if (name === "list_pages" && !args.parent_id) {
    const workspaces = [];
    for (const space of spaces) workspaces.push(await run(space));
    return { workspaces };
  }
  if (name === "get_page" || name === "fetch" || name === "list_pages") {
    // Links have a globally unique page ID. Try only authorized workspaces
    // and let the normal page permissions decide whether it can be read.
    for (const space of spaces) {
      try {
        return await run(space);
      } catch (e) {
        if (!(e instanceof AgentError && e.status === 404)) throw e;
      }
    }
    throw new AgentError(404, "Page not found");
  }
  throw new AgentError(400, "Specify workspace_id from list_workspaces.");
}

function workspaceLabel() {
  const w = scope.getStore();
  return w ? { workspace_id: w.id, workspace_name: w.name } : {};
}

function register(server: McpServer, call: Call, spaces?: GrantedWorkspace[]) {
  if (spaces) {
    server.registerTool("list_workspaces", {
      title: "List workspaces", description: "Authorized workspace IDs, names and membership roles.", inputSchema: {}, annotations: READ,
    }, async () => ({ content: [json({ workspaces: spaces })] }));
  }
  const tool = (
    name: string,
    config: { title: string; description: string; input?: Record<string, z.ZodTypeAny>; output?: Record<string, z.ZodTypeAny>; annotations: Record<string, boolean> },
    fn: (a: Args) => Promise<unknown>,
  ) => {
    const inputSchema = { ...config.input };
    if (spaces) inputSchema.workspace_id = optionalWorkspace.has(name) ? destination.optional() : destination;
    server.registerTool(
      name,
      { title: config.title, description: config.description, inputSchema, ...(config.output ? { outputSchema: config.output } : {}), annotations: { title: config.title, ...config.annotations } },
      (async (a: Args) => {
        try {
          const out = spaces ? await scopedTool(name, spaces, a ?? {}, fn) : await fn(a ?? {});
          if (out && typeof out === "object" && "content" in (out as any)) return out;
          if (config.output || name === "get_page" || name === "upload_file" || name === "download_file") {
            return { content: [json(out)], structuredContent: out };
          }
          return { content: [typeof out === "string" ? text(out) : json(out)] };
        } catch (e) {
          if (e instanceof AgentError) return { isError: true, content: [text(e.message)] };
          // Internal errors can carry paths, SQL or other users' data: log them, tell the agent only that it failed.
          console.error(`mcp tool ${name} failed`, e);
          return { isError: true, content: [text("Unexpected server error. Try again; if it keeps failing, report it.")] };
        }
      }) as any,
    );
  };

  // ---- identity & people

  tool("whoami", { title: "Who am I", description: "The signed-in Literacy user these tools act as, and the workspace URL.", annotations: READ }, () =>
    call("GET", "/agent/me"),
  );

  tool("list_users", { title: "List workspace members", description: "Everyone in the workspace (id, name, email). Use names or emails for person properties.", annotations: READ }, async () =>
    ((await call("GET", "/users")) as any[]).map((u) => ({ id: u.id, name: u.name, email: u.email })),
  );

  // ---- finding pages

  const searchDate = z.union([z.iso.date(), z.iso.datetime({ offset: true })])
    .refine((v) => Date.parse(v) >= 0, "Use a date or timestamp from 1970 onwards.");
  tool(
    "search",
    {
      title: "Search pages",
      description: "Search page titles and content, including database rows. Omit query to use filters alone. Dates match creation or last edit. Use YYYY-MM-DD (UTC) or ISO timestamps with a time zone. Returns {results:[{id,title,url,path,snippet}]} with <mark> around snippet matches.",
      input: {
        query: z.string().optional().describe("Search words"),
        title_only: z.boolean().optional().describe("Search titles only"),
        parent_ids: z.array(pageId.refine((v) => /^[a-z0-9]{16}$/.test(pageIdFrom(v)), "Invalid page ID"))
          .min(1).max(50).optional().describe("Include these pages or databases and all their descendants. Accepts IDs or page URLs."),
        created_by: z.array(z.string().trim().regex(/^[a-z0-9]{16}$/)).min(1).max(50).optional().describe("Any of these user IDs from list_users"),
        from: searchDate.optional().describe("Inclusive start"),
        to: searchDate.optional().describe("Exclusive end"),
        sort: z.enum(SEARCH_SORTS).optional().describe("Order within each workspace. Defaults to best match."),
        limit: z.number().int().min(1).max(50).optional(),
      },
      annotations: READ,
    },
    async (a) => {
      const from = a.from ? Date.parse(a.from) : undefined;
      const to = a.to ? Date.parse(a.to) : undefined;
      if (from !== undefined && to !== undefined && from >= to) throw new AgentError(400, "from must be earlier than to.");
      const params = q({
        q: a.query, limit: a.limit ?? 20, titleOnly: a.title_only, sort: a.sort,
        in: a.parent_ids?.map(pageIdFrom).join(","), createdBy: a.created_by?.join(","), from, to,
      });
      const rows: any[] = await call("GET", `/search${params}`);
      return { results: rows.map((r) => ({ ...workspaceLabel(), id: r.id, title: r.title || "Untitled", url: `${PUBLIC_URL}/p/${r.id}`, kind: r.kind, path: r.path, snippet: r.snippet })) };
    },
  );

  tool(
    "fetch",
    {
      title: "Fetch page",
      description: "Full text of one page as Markdown, by id or URL (the search companion). Returns {id,title,text,url,metadata}. Use get_page for block ids and settings.",
      input: { id: z.string().describe("Page id or URL") },
      annotations: READ,
    },
    async (a) => {
      const p = await call("GET", `/agent/pages/${pid(a.id)}?format=markdown`);
      const { markdown: md, title, url, id, ...meta } = p;
      return { id, title: title || "Untitled", text: md ?? JSON.stringify(p.database ?? {}), url, metadata: { ...workspaceLabel(), ...meta } };
    },
  );

  tool(
    "recent_pages",
    { title: "Recent pages", description: "Pages the user opened most recently in the app.", input: { limit: z.number().int().min(1).max(50).optional() }, annotations: READ },
    async (a) => ((await call("GET", `/recent${q({ limit: a.limit ?? 12 })}`)) as any[]).map((r) => ({ id: r.id, title: r.title || "Untitled", kind: r.kind, path: r.path })),
  );

  tool(
    "list_pages",
    {
      title: "List pages (sidebar tree)",
      description: "The page tree as in the sidebar: top-level pages, or the children of parent_id, nested to depth levels. Database rows are not listed (use query_database). childCount means there are deeper children.",
      input: {
        parent_id: z.string().optional().describe("Omit for top-level pages"),
        depth: z.number().int().min(1).max(10).optional().describe("Default 2"),
        include_templates: z.boolean().optional(),
      },
      annotations: READ,
    },
    async (a) => {
      const tree = await call("GET", `/agent/tree${q({ parentId: a.parent_id ? pageIdFrom(a.parent_id) : undefined, depth: a.depth, includeTemplates: a.include_templates })}`);
      return { ...workspaceLabel(), ...tree };
    },
  );

  tool(
    "get_page",
    {
      title: "Get page",
      description:
        "A page with title, icon, cover, settings, breadcrumbs, children, backlinks, database row properties, and its content. content_format: markdown (default), blocks (BlockNote JSON with block ids, needed for block edits), both, or none. Use limit and offset for top-level blocks or section_id for a heading and its section. Partial reads include blockIds and nextOffset. Pass revision to edits as if_revision and attachments[].file_id to download_file. Databases return the schema instead.",
      input: {
        page_id: pageId, content_format: z.enum(["markdown", "blocks", "both", "none"]).optional(),
        section_id: z.string().min(1).optional().describe("Top-level heading block id, included through the next heading of equal or higher rank (exclusive)."),
        offset: z.number().int().nonnegative().optional(), limit: z.number().int().min(1).max(500).optional(),
      },
      annotations: READ,
    },
    async (a) => {
      const p = await call("GET", `/agent/pages/${pid(a.page_id)}${q({ format: a.content_format ?? "markdown", sectionId: a.section_id, offset: a.offset, limit: a.limit })}`);
      return { ...workspaceLabel(), ...p };
    },
  );

  // ---- creating and changing pages

  tool(
    "create_page",
    {
      title: "Create page",
      description:
        "Create a page. parent_id: a page (sub-page), a database (creates a row; set properties), or omit for a top-level page. Content from markdown or blocks. template_id starts from a template (list_templates). private only applies to top-level pages.",
      input: {
        parent_id: z.string().optional(),
        title: z.string().optional(),
        icon: z.string().optional().describe("An emoji"),
        cover: z.string().optional().describe("Image URL, or cover:0 … cover:11 for built-in gradients/colors"),
        markdown: markdown.optional(),
        blocks: blocksRef.optional(),
        private: z.boolean().optional().describe("Top-level only: visible just to you"),
        template_id: z.string().optional(),
        is_template: z.boolean().optional().describe("Create it as a template"),
        properties: propertyValues.optional().describe("Database rows only: property values by name"),
      },
      annotations: WRITE,
    },
    (a) =>
      call("POST", "/agent/pages", {
        parentId: a.parent_id,
        title: a.title,
        icon: a.icon,
        cover: a.cover,
        markdown: a.markdown,
        blocks: a.blocks,
        isPrivate: a.private,
        templateId: a.template_id,
        isTemplate: a.is_template,
        properties: a.properties,
      }),
  );

  tool(
    "update_page",
    {
      title: "Update page",
      description:
        "Change a page's title, icon, cover or settings, mark it as a template, lock or unlock it, or (database rows) set property values. Only given fields change; null removes icon/cover. To move use move_page; to change content use the content tools.",
      input: {
        page_id: pageId,
        title: z.string().optional(),
        icon: z.string().nullable().optional(),
        cover: z.string().nullable().optional().describe("Image URL, cover:0 … cover:11, or null"),
        private: z.boolean().optional().describe("Top-level pages only. True removes all other access and pending invitations on this page."),
        is_template: z.boolean().optional(),
        full_width: z.boolean().optional(),
        small_text: z.boolean().optional(),
        font: z.enum(["default", "serif", "mono"]).optional(),
        properties: propertyValues.optional().describe("Database rows only"),
        locked: z
          .boolean()
          .optional()
          .describe("Lock (true) or unlock (false) a page. Requires full access. Locking protects the title, content and property values. A database lock protects its properties and views while leaving individual rows editable."),
      },
      annotations: IDEMPOTENT,
    },
    async (a) => {
      const id = pageIdFrom(a.page_id);
      // Unlock first, so the other changes in this call can apply; lock last.
      if (a.locked === false) await call("PATCH", `/pages/${id}`, { locked: false });
      const patch: Record<string, unknown> = {};
      const map: Record<string, string> = { title: "title", icon: "icon", cover: "cover", private: "isPrivate", is_template: "isTemplate", full_width: "fullWidth", small_text: "smallText", font: "font" };
      for (const [k, v] of Object.entries(map)) if (a[k] !== undefined) patch[v] = a[k];
      if (a.properties) {
        await call("PATCH", `/agent/rows/${id}`, { properties: a.properties });
      }
      if (Object.keys(patch).length) await call("PATCH", `/pages/${id}`, patch);
      if (a.locked === true) await call("PATCH", `/pages/${id}`, { locked: true });
      return call("GET", `/agent/pages/${id}?format=none`);
    },
  );

  tool(
    "move_page",
    {
      title: "Move page",
      description: "Move a page under a new parent (a page, or a database to turn it into a row), or to the top level with new_parent_id null. index sets its position among siblings (default last).",
      input: { page_id: pageId, new_parent_id: z.string().nullable(), index: z.number().int().min(0).optional() },
      annotations: IDEMPOTENT,
    },
    async (a) => {
      const p = await call("POST", `/pages/${pid(a.page_id)}/move`, { parentId: a.new_parent_id ? pageIdFrom(a.new_parent_id) : null, index: a.index });
      return { id: p.id, title: p.title, parentId: p.parentId, databaseId: p.databaseId };
    },
  );

  tool(
    "trash_page",
    { title: "Move page to trash", description: "Move a page (and its sub-pages) to the trash. Reversible with restore_page.", input: { page_id: pageId }, annotations: { ...DESTRUCTIVE, idempotentHint: true } },
    (a) => call("DELETE", `/pages/${pid(a.page_id)}`),
  );

  tool(
    "restore_page",
    { title: "Restore page from trash", description: "Bring a trashed page back. If its parent is still in the trash it goes to the top level.", input: { page_id: pageId }, annotations: IDEMPOTENT },
    async (a) => {
      const p = await call("POST", `/pages/${pid(a.page_id)}/restore`);
      return { id: p.id, title: p.title, parentId: p.parentId };
    },
  );

  tool(
    "delete_page_permanently",
    {
      title: "Delete page permanently",
      description: "Permanently delete a page that is already in the trash, with its sub-pages. This cannot be undone; confirm with the user first.",
      input: { page_id: pageId },
      annotations: DESTRUCTIVE,
    },
    (a) => call("DELETE", `/pages/${pid(a.page_id)}/permanent`),
  );

  tool("list_trash", { title: "List trash", description: "Pages in the trash (id, title, where it was, when it was deleted).", annotations: READ }, async () =>
    ((await call("GET", "/trash")) as any[]).map((p) => ({ id: p.id, title: p.title || "Untitled", path: p.path, deletedAt: new Date(p.deletedAt).toISOString() })),
  );

  tool(
    "set_favorite",
    {
      title: "Manage favorite",
      description: "Set favorite true to add or false to remove. To reposition an existing favorite instead, provide before_id or after_id alone.",
      input: { page_id: pageId, favorite: z.boolean().optional(), before_id: pageId.optional(), after_id: pageId.optional() },
      annotations: IDEMPOTENT,
    },
    a => {
      if ([a.favorite, a.before_id, a.after_id].filter(v => v !== undefined).length !== 1)
        throw new AgentError(400, "Specify exactly one of favorite, before_id or after_id.");
      const path = `/favorites/${pid(a.page_id)}`;
      if (a.favorite !== undefined) return call(a.favorite ? "POST" : "DELETE", path);
      return call("PATCH", path, { target: pageIdFrom(a.before_id ?? a.after_id), after: a.after_id !== undefined });
    },
  );

  tool("list_favorites", { title: "List favorites", description: "The user's favorite pages.", annotations: READ }, () => call("GET", "/favorites"));

  tool("bulk_pages", {
    title: "Change selected pages",
    description: "Apply one action to 1–500 pages atomically. Duplicate copies ordinary page trees. For one row, also specify database_id. Move to parent_id (null for root), optionally before_id or after_id. Use favorite with on true or false. Trash is reversible.",
    input: {
      action: z.enum(["duplicate", "move", "trash", "restore", "favorite"]),
      page_ids: z.array(pageId).min(1).max(500), database_id: pageId.optional(), parent_id: pageId.nullable().optional(),
      before_id: pageId.optional(), after_id: pageId.optional(),
      private: z.boolean().optional().describe("Moving to Private removes all other access and pending invitations on each moved page."),
      on: z.boolean().optional(),
    }, annotations: DESTRUCTIVE,
  }, async a => {
    const { action, page_ids, parent_id, before_id, after_id } = a;
    if (action !== "move" && [parent_id, before_id, after_id, a.private].some(v => v !== undefined))
      throw new AgentError(400, "Destination and privacy options apply only to move.");
    if ((action === "favorite") !== (a.on !== undefined)) throw new AgentError(400, "Specify on only for favorite.");
    if (a.database_id !== undefined) {
      if (action !== "duplicate" || page_ids.length !== 1) throw new AgentError(400, "Use database_id only to duplicate a single row.");
      const row = await call("POST", `/databases/${pid(a.database_id)}/rows/${pid(page_ids[0])}/duplicate`);
      return { ids: [row.id] };
    }
    if (action === "move" && parent_id === undefined) throw new AgentError(400, "Set parent_id explicitly, or null for the root.");
    if (before_id && after_id) throw new AgentError(400, "Choose before_id or after_id.");
    const result = await call("POST", `/pages/bulk/${action}`, {
      ids: page_ids.map(pageIdFrom), parentId: parent_id == null ? parent_id : pageIdFrom(parent_id),
      beforeId: before_id && pageIdFrom(before_id), afterId: after_id && pageIdFrom(after_id), isPrivate: a.private, on: a.on,
    });
    return { ids: result.ids };
  });

  tool("convert_page_to_database", {
    title: "Turn empty page into database", description: "Convert your own new blank page in place. Requires an empty page with no children or other editors.",
    input: { page_id: pageId }, annotations: DESTRUCTIVE,
  }, a => call("POST", `/pages/${pid(a.page_id)}/database`));

  // ---- content

  const revision = z.string().min(1).optional().describe("Revision from get_page. Reject the edit if the live page body has changed.");
  const placement = {
    after_block_id: z.string().optional(),
    before_block_id: z.string().optional(),
    parent_block_id: z.string().optional(),
    at: z.enum(["start", "end"]).optional().describe("Without a block id: page start or end (default end). With parent_block_id: first or last child."),
  };
  // Every change to a page body answers with the same two fields.
  const written = {
    revision: z.string().describe("The page's new revision. Pass it as if_revision in the next edit."),
    blockIds: z.array(z.string()).describe("Blocks written, moved or deleted, in order"),
  };
  tool(
    "replace_page_content",
    {
      title: "Replace page content",
      description: "Replace the whole body of a page with Markdown or blocks. Open editors update live. Prefer insert_blocks/update_block for small changes.",
      input: { page_id: pageId, if_revision: revision, markdown: markdown.optional(), blocks: blocksRef.optional() },
      output: written,
      annotations: { ...DESTRUCTIVE, idempotentHint: true },
    },
    (a) => call("PUT", `/agent/pages/${pid(a.page_id)}/content`, { ifRevision: a.if_revision, markdown: a.markdown, blocks: a.blocks }),
  );

  tool(
    "insert_blocks",
    {
      title: "Insert blocks",
      description:
        "Insert Markdown or blocks at a precise place: after_block_id, before_block_id, inside parent_block_id (as nested children, e.g. under a toggle or list item), or at the start or end of the page (default end). Block ids come from get_page with content_format blocks.",
      input: {
        page_id: pageId, if_revision: revision,
        markdown: markdown.optional(),
        blocks: blocks.optional(),
        ...placement,
      },
      output: written,
      annotations: WRITE,
    },
    (a) =>
      call("POST", `/agent/pages/${pid(a.page_id)}/blocks`, {
        ifRevision: a.if_revision, markdown: a.markdown,
        blocks: a.blocks,
        after: a.after_block_id,
        before: a.before_block_id,
        parent: a.parent_block_id,
        at: a.at,
      }),
  );

  tool(
    "update_block",
    {
      title: "Update block",
      description:
        "Change one block, keeping its id. Either markdown (plain text replaces only the text, so a list item or heading keeps its type; Markdown with its own syntax, like \"## \" or \"* \", replaces the type too; several Markdown blocks insert the rest after it), or any of type / props / content / children. Changing only props (e.g. {\"checked\":true}, {\"level\":2}, {\"backgroundColor\":\"yellow\"}) keeps the text and its comments; null resets a prop. Resize an image or video with {\"previewWidth\":<pixels, 64 to 4000>} (null: natural size; never wider than the page), an embed with {\"height\":<pixels, 100 to 2000>}. Children are kept unless you pass children.",
      input: {
        page_id: pageId, if_revision: revision,
        block_id: z.string(),
        markdown: markdown.optional(),
        type: z.string().optional(),
        props: z.record(z.string(), z.any()).optional(),
        content: z.any().optional().describe("New inline content: a string or an array of inline items"),
        children: blocksRef.optional(),
      },
      output: written,
      annotations: IDEMPOTENT,
    },
    (a) =>
      call(
        "PATCH",
        `/agent/pages/${pid(a.page_id)}/blocks/${encodeURIComponent(a.block_id)}`,
        { ifRevision: a.if_revision, markdown: a.markdown, type: a.type, props: a.props, content: a.content, children: a.children },
      ),
  );

  tool(
    "delete_blocks",
    { title: "Delete blocks", description: "Delete blocks (and their nested children) by id.", input: { page_id: pageId, if_revision: revision, block_ids: z.array(z.string()).min(1) }, output: written, annotations: DESTRUCTIVE },
    (a) => call("POST", `/agent/pages/${pid(a.page_id)}/blocks/delete`, { ids: a.block_ids, ifRevision: a.if_revision }),
  );

  tool(
    "move_blocks",
    {
      title: "Move blocks",
      description: "Move blocks on one page in the given order with their children, ids and comments. Choose one destination as in insert_blocks. Do not include both a parent and its child.",
      input: { page_id: pageId, block_ids: z.array(z.string().min(1)).min(1), ...placement, if_revision: revision },
      output: written,
      annotations: WRITE,
    },
    (a) => call("POST", `/agent/pages/${pid(a.page_id)}/blocks/move`, {
      ids: a.block_ids, after: a.after_block_id, before: a.before_block_id, parent: a.parent_block_id, at: a.at, ifRevision: a.if_revision,
    }),
  );

  const FIELDS = {
    insert: ["markdown", "blocks", ...Object.keys(placement)],
    update: ["block_id", "markdown", "type", "props", "content", "children"],
    delete: ["block_ids"],
    move: ["block_ids", ...Object.keys(placement)],
  };
  tool(
    "edit_page",
    {
      title: "Edit page",
      description:
        "Make several changes to one page in a single call: all are applied, or none if any fails. Operations run in order and take the same fields as the single tools: insert (markdown or blocks, with a place), update (block_id, with markdown or type/props/content/children), delete (block_ids), move (block_ids, with a place). To refer to a block inserted earlier in the call, give it your own unique id in blocks.",
      input: {
        page_id: pageId, if_revision: revision,
        operations: z.array(z.object({
          action: z.enum(["insert", "update", "delete", "move"]),
          block_id: z.string().optional(),
          block_ids: z.array(z.string()).optional(),
          markdown: z.string().optional(),
          blocks: blocksRef.optional(),
          type: z.string().optional(),
          props: z.record(z.string(), z.any()).optional(),
          content: z.any().optional(),
          children: blocksRef.optional(),
          ...placement,
        }).strict()).min(1).max(200),
      },
      output: {
        revision: written.revision,
        results: z.array(z.object({ blockIds: written.blockIds })).describe("One entry per operation"),
      },
      annotations: DESTRUCTIVE,
    },
    (a) => call("POST", `/agent/pages/${pid(a.page_id)}/edit`, {
      ifRevision: a.if_revision,
      operations: a.operations.map((o: Args, i: number) => {
        const allowed = FIELDS[o.action as keyof typeof FIELDS];
        const extra = Object.keys(o).find(k => k !== "action" && o[k] !== undefined && !allowed.includes(k));
        if (extra) throw new AgentError(400, `Operation ${i + 1}: ${o.action} takes ${allowed.join(", ")}, not ${extra}. No changes applied.`);
        return {
          action: o.action, id: o.block_id, ids: o.block_ids, markdown: o.markdown, blocks: o.blocks,
          type: o.type, props: o.props, content: o.content, children: o.children,
          after: o.after_block_id, before: o.before_block_id, parent: o.parent_block_id, at: o.at,
        };
      }),
    }),
  );

  // ---- databases

  tool(
    "create_database",
    {
      title: "Create database",
      description: "Create a database page (under parent_id, or top level). properties: extra columns besides the title column; give {name, type:'title'} to rename the title column.",
      input: {
        parent_id: z.string().optional(),
        title: z.string(),
        icon: z.string().optional(),
        private: z.boolean().optional(),
        properties: z
          .array(
            z.object({
              name: z.string(),
              type: z.union([propTypes, z.literal("title")]),
              options: options.optional(),
              number_format: z.enum(["number", "percent", "dollar", "euro", "shekel"]).optional(),
              relation_database_id: z.string().optional(),
            }),
          )
          .optional(),
      },
      annotations: WRITE,
    },
    (a) =>
      call("POST", "/agent/databases", {
        parentId: a.parent_id,
        title: a.title,
        icon: a.icon,
        isPrivate: a.private,
        properties: a.properties?.map((p: any) => ({ name: p.name, type: p.type, options: p.options, numberFormat: p.number_format, relationDatabaseId: p.relation_database_id })),
      }),
  );

  tool(
    "get_database",
    { title: "Get database schema", description: "A database's properties (types, select options) and views (filters, sorts, grouping), plus its row count.", input: { database_id: pageId }, annotations: READ },
    (a) => call("GET", `/agent/databases/${pid(a.database_id)}`),
  );

  tool(
    "query_database",
    {
      title: "Query database rows",
      description: "Rows of a database with their property values by name. Optional filters, sorts, a saved view to start from, a text search, and paging (limit up to 200, offset). include_content adds each row's page content as Markdown (first 25 rows).",
      input: {
        database_id: pageId,
        filters: filters.optional(),
        advanced: advanced.optional(),
        sorts: sorts.optional(),
        view: z.string().optional().describe("View name or id whose filters and sorts to apply first"),
        search: z.string().optional(),
        limit: z.number().int().min(1).max(200).optional(),
        offset: z.number().int().min(0).optional(),
        include_content: z.boolean().optional(),
      },
      annotations: READ,
    },
    (a) =>
      call("POST", `/agent/databases/${pid(a.database_id)}/query`, {
        filters: a.filters,
        advanced: a.advanced,
        sorts: a.sorts,
        view: a.view,
        search: a.search,
        limit: a.limit,
        offset: a.offset,
        includeContent: a.include_content,
      }),
  );

  tool(
    "create_database_rows",
    {
      title: "Create database rows",
      description: "Add one or more rows (up to 100) to a database. Each row: title, properties by name, optional page content as markdown, optional icon or template_id.",
      input: {
        database_id: pageId,
        rows: z
          .array(
            z.object({
              title: z.string().optional(),
              properties: propertyValues.optional(),
              markdown: z.string().optional(),
              icon: z.string().optional(),
              template_id: z.string().optional(),
            }),
          )
          .min(1),
      },
      annotations: WRITE,
    },
    (a) =>
      call("POST", `/agent/databases/${pid(a.database_id)}/rows`, {
        rows: a.rows.map((r: any) => ({ title: r.title, properties: r.properties, markdown: r.markdown, icon: r.icon, templateId: r.template_id })),
      }),
  );

  const rowEdit = { row_id: pageId, title: z.string().optional(), properties: propertyValues.optional(), icon: z.string().nullable().optional() };
  tool(
    "update_database_row",
    {
      title: "Update database rows",
      description: "Set title, icon or properties by name (null clears). Give one row_id or rows of up to 50 edits. Batch edits run in order, independently. Check each result for ok or error.",
      input: { ...rowEdit, row_id: pageId.optional(), rows: z.array(z.object(rowEdit)).min(1).max(50).optional() },
      annotations: IDEMPOTENT,
    },
    async (a) => {
      const update = (r: Args) => call("PATCH", `/agent/rows/${pid(r.row_id)}`, { title: r.title, properties: r.properties, icon: r.icon });
      if (!a.rows && a.row_id) return update(a);
      if (!a.rows || Object.keys(rowEdit).some(k => a[k] !== undefined)) throw new AgentError(400, "Give a single row_id and changes or a rows array.");
      const results = [];
      for (const row of a.rows) {
        try {
          await update(row);
          results.push({ row_id: row.row_id, ok: true });
        } catch (e) {
          if (!(e instanceof AgentError)) throw e;
          results.push({ row_id: row.row_id, ok: false, error: e.message });
        }
      }
      return { results };
    },
  );

  tool(
    "delete_database_rows",
    { title: "Delete database rows", description: "Move rows to the trash (reversible with restore_page).", input: { row_ids: z.array(z.string()).min(1) }, annotations: DESTRUCTIVE },
    async (a) => {
      const done: string[] = [];
      for (const r of a.row_ids) {
        await call("DELETE", `/pages/${pid(r)}`);
        done.push(pageIdFrom(r));
      }
      return { trashed: done };
    },
  );

  tool(
    "add_database_property",
    {
      title: "Add database property",
      description: "Add a column. Select/multi_select/status take options (status gets Not started/In progress/Done by default). relation needs relation_database_id.",
      input: {
        database_id: pageId,
        name: z.string(),
        type: propTypes,
        options: options.optional(),
        number_format: z.enum(["number", "percent", "dollar", "euro", "shekel"]).optional(),
        relation_database_id: z.string().optional(),
      },
      annotations: WRITE,
    },
    (a) =>
      call("POST", `/agent/databases/${pid(a.database_id)}/properties`, {
        name: a.name,
        type: a.type,
        options: a.options,
        numberFormat: a.number_format,
        relationDatabaseId: a.relation_database_id,
      }),
  );

  tool(
    "update_database_property",
    {
      title: "Update database property",
      description: "Rename a property, change its type (values are converted where possible), or edit select options: options replaces the whole list, or use add_options / remove_options / rename_options ({old:new}) / option_colors ({name:color}).",
      input: {
        database_id: pageId,
        property: z.string().describe("Property name or id"),
        name: z.string().optional(),
        type: propTypes.optional(),
        options: options.optional(),
        add_options: options.optional(),
        remove_options: z.array(z.string()).optional(),
        rename_options: z.record(z.string(), z.string()).optional(),
        option_colors: z.record(z.string(), z.string()).optional(),
        number_format: z.enum(["number", "percent", "dollar", "euro", "shekel"]).optional(),
        relation_database_id: z.string().optional(),
      },
      annotations: IDEMPOTENT,
    },
    (a) =>
      call("PATCH", `/agent/databases/${pid(a.database_id)}/properties/${encodeURIComponent(a.property)}`, {
        name: a.name,
        type: a.type,
        options: a.options,
        addOptions: a.add_options,
        removeOptions: a.remove_options,
        renameOptions: a.rename_options,
        optionColors: a.option_colors,
        numberFormat: a.number_format,
        relationDatabaseId: a.relation_database_id,
      }),
  );

  tool(
    "delete_database_property",
    { title: "Delete database property", description: "Delete a column and its values from every row.", input: { database_id: pageId, property: z.string() }, annotations: DESTRUCTIVE },
    (a) => call("DELETE", `/agent/databases/${pid(a.database_id)}/properties/${encodeURIComponent(a.property)}`),
  );

  tool(
    "add_database_view",
    { title: "Add database view", description: "Add a saved view (table, board, list, calendar, gallery) with filters, sorts, grouping and hidden properties.", input: { database_id: pageId, ...viewFields }, annotations: WRITE },
    (a) => call("POST", `/agent/databases/${pid(a.database_id)}/views`, viewBody(a)),
  );

  tool(
    "update_database_view",
    { title: "Update database view", description: "Change a view by name or id. Given fields replace the old ones (filters replaces all filters).", input: { database_id: pageId, view: z.string(), ...viewFields }, annotations: IDEMPOTENT },
    (a) => call("PATCH", `/agent/databases/${pid(a.database_id)}/views/${encodeURIComponent(a.view)}`, viewBody(a)),
  );

  tool(
    "delete_database_view",
    { title: "Delete database view", description: "Delete a view (a database keeps at least one).", input: { database_id: pageId, view: z.string() }, annotations: DESTRUCTIVE },
    (a) => call("DELETE", `/agent/databases/${pid(a.database_id)}/views/${encodeURIComponent(a.view)}`),
  );

  // ---- comments

  tool(
    "list_comments",
    { title: "List comments", description: "Comment threads on a page: comments, authors, and the text/block each thread is attached to.", input: { page_id: pageId, include_resolved: z.boolean().optional() }, annotations: READ },
    (a) => call("GET", `/agent/pages/${pid(a.page_id)}/comments${q({ includeResolved: a.include_resolved })}`),
  );

  tool(
    "add_comment",
    {
      title: "Add comment",
      description: "Start a comment thread. Attach it to exact text with quote (optionally limited to block_id), to a whole block with block_id, or to the page with neither. In text, page links become page mentions and \"@Full Name\" mentions a person.",
      input: { page_id: pageId, text: z.string(), block_id: z.string().optional(), quote: z.string().optional().describe("Exact text inside one block to highlight") },
      annotations: WRITE,
    },
    (a) => call("POST", `/agent/pages/${pid(a.page_id)}/comments`, { text: a.text, blockId: a.block_id, quote: a.quote }),
  );

  tool(
    "reply_to_comment",
    { title: "Reply to comment", description: "Reply in an existing comment thread.", input: { page_id: pageId, thread_id: z.string(), text: z.string() }, annotations: WRITE },
    (a) => call("POST", `/agent/pages/${pid(a.page_id)}/comments/${encodeURIComponent(a.thread_id)}/replies`, { text: a.text }),
  );

  tool(
    "resolve_comment",
    { title: "Resolve comment thread", description: "Resolve a thread, or reopen it with resolved false.", input: { page_id: pageId, thread_id: z.string(), resolved: z.boolean().optional() }, annotations: IDEMPOTENT },
    (a) => call("POST", `/agent/pages/${pid(a.page_id)}/comments/${encodeURIComponent(a.thread_id)}/resolve`, { resolved: a.resolved !== false }),
  );

  const objectId = z.string().regex(/^[a-zA-Z0-9_-]+$/);
  tool("manage_comment", {
    title: "Manage discussion",
    description: "Use IDs from list_comments. Edit your comment with text, react or unreact with emoji, or delete a comment. Only delete_thread removes the entire discussion and requires omitting comment_id.",
    input: {
      page_id: pageId, thread_id: objectId, comment_id: objectId.optional(),
      action: z.enum(["edit", "react", "unreact", "delete_comment", "delete_thread"]),
      text: z.string().trim().min(1).max(50000).optional(),
      emoji: z.string().max(32).refine(s => /\p{Extended_Pictographic}|\p{Regional_Indicator}|\u20e3/u.test(s), "Expected emoji").optional(),
    }, annotations: DESTRUCTIVE,
  }, a => {
    const thread = `/pages/${pid(a.page_id)}/threads/${a.thread_id}`;
    if (a.action === "delete_thread") {
      if (a.comment_id || a.text || a.emoji) throw new AgentError(400, "For delete_thread specify only the thread and page.");
      return call("DELETE", thread);
    }
    if (!a.comment_id) throw new AgentError(400, "Specify comment_id from list_comments.");
    const path = `${thread}/comments/${a.comment_id}`;
    if (a.action === "edit" && a.text && !a.emoji) {
      return call("PUT", `/agent/pages/${pid(a.page_id)}/comments/${a.thread_id}/comments/${a.comment_id}`, { text: a.text });
    }
    if (a.action === "delete_comment" && !a.text && !a.emoji) return call("DELETE", path);
    if (a.action === "react" && a.emoji && !a.text) return call("POST", `${path}/reactions`, { emoji: a.emoji });
    if (a.action === "unreact" && a.emoji && !a.text) return call("DELETE", `${path}/reactions/${encodeURIComponent(a.emoji)}`);
    throw new AgentError(400, "Use text for edit, emoji for reactions, and neither for deletion.");
  });

  // ---- templates & history

  tool(
    "list_templates",
    { title: "List templates", description: "Page templates (and database row templates, with databaseId). Use create_page with template_id to use one; update_page is_template to make one.", annotations: READ },
    () => call("GET", "/templates"),
  );

  tool(
    "list_page_history",
    {
      title: "Inspect page history",
      description: "List saved versions with text previews, newest first. Pass version_id to read one version as blocks (in get_page's format) before restoring.",
      input: { page_id: pageId, version_id: objectId.optional() }, annotations: READ,
    },
    async a => {
      const path = `/pages/${pid(a.page_id)}/history`;
      const iso = (t: number) => new Date(t).toISOString();
      if (a.version_id) {
        const v = await call<{ id: string; createdAt: number; blocks: any[] }>("GET", `${path}/${a.version_id}`);
        return { ...v, createdAt: iso(v.createdAt), blocks: compactBlocks(v.blocks ?? []) };
      }
      return (await call<any[]>("GET", path)).map(v => ({ ...v, createdAt: iso(v.createdAt) }));
    },
  );

  tool(
    "restore_page_version",
    {
      title: "Restore page version",
      description:
        "Restore a page's whole body to a saved version. The current content is saved as a version first, so the restore can be undone. Comments stay attached wherever their words are in the restored version. Returns the new revision.",
      input: { page_id: pageId, version_id: z.string(), if_revision: revision },
      output: { revision: written.revision },
      annotations: DESTRUCTIVE,
    },
    async (a) => {
      const r = await call<{ revision: string }>("POST", `/pages/${pid(a.page_id)}/history/${encodeURIComponent(a.version_id)}/restore`, { ifRevision: a.if_revision });
      return { revision: r.revision };
    },
  );

  // ---- uploads

  tool(
    "upload_file",
    {
      title: "Upload file",
      description:
        "Store a file from a public URL or base64 data (max 50 MB). With page_id it is inserted as an image/video/audio/file block (at the end, or after after_block_id). Returns file_id for download_file and its /uploads URL. Supply filename and content_type with base64.",
      input: {
        url: z.string().optional(),
        base64: z.string().optional().describe("Base64 data or a data: URL"),
        filename: z.string().optional(),
        content_type: z.string().optional(),
        page_id: z.string().optional(),
        after_block_id: z.string().optional(),
        caption: z.string().optional(), if_revision: revision,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async (a) => {
      const file = await call("POST", "/agent/uploads", {
        ifRevision: a.if_revision,
        url: a.url,
        base64: a.base64,
        filename: a.filename,
        contentType: a.content_type,
        pageId: a.page_id,
        afterBlockId: a.after_block_id,
        caption: a.caption,
      });
      return { ...workspaceLabel(), ...file };
    },
  );

  tool(
    "download_file",
    {
      title: "Download file",
      description: `Get a signed download_url for one attachment using the exact file_id from get_page or upload_file. Include page_id and block_id from get_page for the exact editor name when a file has multiple references. Anyone with the URL can download for up to ${DOWNLOAD_TTL_SECONDS} seconds. Save immediately to a safe local file (curl -q -fsS --output <path> <quoted URL>). No extra credentials or redirects. Never print bytes or share the URL. Request a fresh URL if expired.`,
      input: {
        file_id: z.string().describe("Exact /uploads/... handle. Do not reconstruct it from a filename."),
        page_id: pageId.optional(),
        block_id: z.string().min(1).optional(),
      },
      annotations: READ,
    },
    (a) => call("GET", `/agent/uploads${q({ fileId: a.file_id, pageId: a.page_id, blockId: a.block_id })}`),
  );

  // ---- inbox (notifications) and following pages
  inboxTools(tool, call);

  // ---- sharing (the Share menu)
  sharingTools(tool, call);
}

export function buildMcpServer(auth: AuthInfo) {
  const caller: Caller = { authorization: `Bearer ${auth.token}` };
  const spaces = auth.extra?.workspaces as GrantedWorkspace[] | undefined;
  const server = new McpServer({ name: "literacy", title: "Literacy", version: "1.0.0", websiteUrl: PUBLIC_URL }, { instructions: INSTRUCTIONS + (spaces ? MULTI_INSTRUCTIONS : "") });
  register(server, (method, path, body) => callApi({ ...caller, workspace: scope.getStore()?.id }, method, path, body), spaces);
  return server;
}

// ---------------------------------------------------------------------------
// Route

export const mcpRouter = Router();

mcpRouter.use("/mcp", (req, res, next) => {
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type, Accept, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID");
  res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id, WWW-Authenticate");
  if (req.method === "OPTIONS") return res.status(204).end();
  next();
});

mcpRouter.use("/mcp", requireBearerAuth({ verifier: oauthProvider, resourceMetadataUrl: RESOURCE_METADATA_URL }));

mcpRouter.post("/mcp", express.json({ limit: AGENT_UPLOAD_JSON_LIMIT }), async (req: Request, res: Response) => {
  const server = buildMcpServer((req as any).auth as AuthInfo);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on("close", () => {
    transport.close().catch(() => {});
    server.close().catch(() => {});
  });
  try {
    await server.connect(transport);
    await transport.handleRequest(req as any, res, req.body);
  } catch (e) {
    console.error("mcp request failed", e);
    if (!res.headersSent) res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal server error" }, id: null });
  }
});

// Stateless server: no standalone SSE stream and no sessions to delete.
mcpRouter.all("/mcp", (_req, res) => {
  res.setHeader("Allow", "POST");
  res.status(405).json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed. Use POST." }, id: null });
});
