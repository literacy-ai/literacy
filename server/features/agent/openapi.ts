// OpenAPI 3.1 description of the REST endpoints agents need (ChatGPT custom
// GPT Actions and other HTTP tool runners). Kept to 30 operations, the GPT
// Actions limit. Auth: personal access token (or OAuth access token) as Bearer.
import { FILTER_OPS } from "../../../shared/dbModel.ts";
import { PUBLIC_URL } from "./internal.ts";

type Schema = Record<string, unknown>;
const str = (description?: string): Schema => ({ type: "string", ...(description ? { description } : {}) });
const bool = (description?: string): Schema => ({ type: "boolean", ...(description ? { description } : {}) });
const int = (description?: string): Schema => ({ type: "integer", ...(description ? { description } : {}) });
const obj = (properties: Record<string, Schema>, required: string[] = [], description?: string): Schema => ({
  type: "object",
  properties,
  ...(required.length ? { required } : {}),
  ...(description ? { description } : {}),
});
const anyObj = (description: string): Schema => ({ type: "object", additionalProperties: true, description });
const arr = (items: Schema, description?: string): Schema => ({ type: "array", items, ...(description ? { description } : {}) });

const idParam = (name = "id", description = "Page id") => ({ name, in: "path", required: true, schema: { type: "string" }, description });
const json = (schema: Schema) => ({ required: true, content: { "application/json": { schema } } });
const ok = (description = "OK", schema: Schema = { $ref: "#/components/schemas/Any" }) => ({
  "200": { description, content: { "application/json": { schema } } },
  default: { description: "Error", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
});

function op(operationId: string, summary: string, extra: Record<string, unknown> = {}) {
  return { operationId, summary, responses: ok(), ...extra };
}

const markdown = str(`Content as Markdown. Mention a page with [Title](${PUBLIC_URL}/p/<pageId>).`);
const blocks = arr(anyObj("BlockNote block: {type, props?, content?, children?}"), "BlockNote blocks (alternative to markdown)");
const ifRevision = str("Revision from the last read or edit. The change is refused if the page body changed since.");
const props = anyObj('Property values by property name, e.g. {"Status":"Done","Tags":["a"],"Due":"2025-03-01","Owner":"Maya"}. null clears.');
const filter = obj(
  {
    property: str("Property name or id"),
    op: { type: "string", enum: FILTER_OPS },
    value: { description: "Option, person (including me), relation id or array of these. Text, boolean, number, YYYY-MM-DD or today. Use {start,end} for between or past:7:day for relative." },
  },
  ["property", "op"],
);
function filterGroup(depth: number): Schema {
  const items = depth === 1 ? filter : { oneOf: [filter, filterGroup(depth - 1)] };
  return obj({ op: { type: "string", enum: ["and", "or"] }, items: { ...arr(items), minItems: 1, maxItems: 50 } }, ["op", "items"]);
}
const advanced = { ...filterGroup(3), description: "Nested rules combined with filters and the selected view using AND." };
const sort = obj({ property: str(), direction: { type: "string", enum: ["asc", "desc"] } }, ["property"]);
const position = {
  after: str("Insert after this block id"),
  before: str("Insert before this block id"),
  parent: str("Insert as children of this block id"),
  at: { type: "string", enum: ["start", "end"], description: "Page start or end (default end)" },
};

export function openApiSpec() {
  return {
    openapi: "3.1.0",
    info: {
      title: "Literacy",
      version: "1.0.0",
      description:
        "Read and edit a Literacy workspace (pages, block content, databases, comments) as the token's user. Page ids are 16-character strings; page URLs look like /p/<id>. Use get page with format=blocks to get block ids for precise edits.",
    },
    servers: [{ url: PUBLIC_URL }],
    security: [{ bearerAuth: [] }],
    components: {
      securitySchemes: { bearerAuth: { type: "http", scheme: "bearer", description: "Personal access token from Literacy → API & agents" } },
      schemas: {
        Any: { type: "object", additionalProperties: true },
        Error: obj({ error: str() }, ["error"]),
      },
    },
    paths: {
      "/api/agent/me": { get: op("whoami", "The signed-in user these calls act as") },
      "/api/search": {
        get: op("searchPages", "Full-text search over titles and content", {
          parameters: [
            { name: "q", in: "query", required: true, schema: { type: "string" } },
            { name: "limit", in: "query", schema: { type: "integer", maximum: 50 } },
          ],
          responses: ok("Results", arr({ $ref: "#/components/schemas/Any" })),
        }),
      },
      "/api/agent/tree": {
        get: op("listPages", "Sidebar page tree, from the top or under parentId", {
          parameters: [
            { name: "parentId", in: "query", schema: { type: "string" } },
            { name: "depth", in: "query", schema: { type: "integer", maximum: 10 } },
          ],
        }),
      },
      "/api/recent": { get: op("recentPages", "Recently opened pages", { responses: ok("Pages", arr({ $ref: "#/components/schemas/Any" })) }) },
      "/api/users": { get: op("listUsers", "Workspace members", { responses: ok("Users", arr({ $ref: "#/components/schemas/Any" })) }) },
      "/api/agent/pages": {
        post: op("createPage", "Create a page, or a row when parentId is a database", {
          requestBody: json(
            obj({
              parentId: str("Parent page or database id; omit for top level"),
              title: str(),
              icon: str("Emoji"),
              cover: str("Image URL or cover:0..cover:11"),
              markdown,
              blocks,
              isPrivate: bool("Top-level only"),
              templateId: str(),
              isTemplate: bool(),
              properties: props,
            }),
          ),
        }),
      },
      "/api/agent/pages/{id}": {
        get: op("getPage", "Page details, breadcrumbs, row properties and content", {
          parameters: [idParam(), { name: "format", in: "query", schema: { type: "string", enum: ["markdown", "blocks", "both", "none"] } }],
        }),
      },
      "/api/pages/{id}": {
        patch: op("updatePage", "Change title, icon, cover, settings or template flag", {
          parameters: [idParam()],
          requestBody: json(
            obj({
              title: str(),
              icon: { type: ["string", "null"] },
              cover: { type: ["string", "null"] },
              isPrivate: bool(),
              isTemplate: bool(),
              fullWidth: bool(),
              smallText: bool(),
              font: { type: "string", enum: ["default", "serif", "mono"] },
            }),
          ),
        }),
        delete: op("trashPage", "Move a page to the trash", { parameters: [idParam()] }),
      },
      "/api/pages/{id}/move": {
        post: op("movePage", "Move under another parent (null for top level)", {
          parameters: [idParam()],
          requestBody: json(obj({ parentId: { type: ["string", "null"] }, index: int("Position among siblings") }, ["parentId"])),
        }),
      },
      "/api/pages/{id}/restore": { post: op("restorePage", "Restore a page from the trash", { parameters: [idParam()] }) },
      "/api/agent/pages/{id}/content": {
        put: op("replaceContent", "Replace the whole page body", { parameters: [idParam()], requestBody: json(obj({ ifRevision, markdown, blocks })) }),
      },
      "/api/agent/pages/{id}/blocks": {
        post: op("insertBlocks", "Insert Markdown or blocks at a position", { parameters: [idParam()], requestBody: json(obj({ ifRevision, markdown, blocks, ...position })) }),
      },
      "/api/agent/pages/{id}/blocks/{blockId}": {
        patch: op("updateBlock", "Update one block (markdown, or type/props/content/children)", {
          parameters: [idParam(), idParam("blockId", "Block id")],
          requestBody: json(obj({ ifRevision, markdown, type: str(), props: anyObj("Block props to change"), content: { description: "String or inline content array" }, children: blocks })),
        }),
      },
      "/api/agent/pages/{id}/blocks/delete": {
        post: op("deleteBlocks", "Delete blocks by id", { parameters: [idParam()], requestBody: json(obj({ ifRevision, ids: arr(str()) }, ["ids"])) }),
      },
      "/api/agent/pages/{id}/edit": {
        post: op("editPage", "Make several block changes in one call: all of them or none", {
          parameters: [idParam()],
          requestBody: json(obj({
            ifRevision,
            operations: { ...arr(obj({
              action: { type: "string", enum: ["insert", "update", "delete", "move"] },
              id: str("Update: the block to change"), ids: { ...arr(str()), description: "Delete, move: block ids" },
              markdown, blocks, type: str(), props: anyObj("Block props to change"), content: { description: "String or inline content array" }, children: blocks, ...position,
            }, ["action"])), minItems: 1, maxItems: 200 },
          }, ["operations"])),
        }),
      },
      "/api/agent/databases": {
        post: op("createDatabase", "Create a database", {
          requestBody: json(
            obj(
              {
                parentId: str(),
                title: str(),
                icon: str(),
                isPrivate: bool(),
                properties: arr(obj({ name: str(), type: str("text, number, select, multi_select, status, date, checkbox, url, email, phone, person, relation"), options: arr(str()) }, ["name", "type"])),
              },
              ["title"],
            ),
          ),
        }),
      },
      "/api/agent/databases/{id}": { get: op("getDatabase", "Database properties, options and views", { parameters: [idParam("id", "Database id")] }) },
      "/api/agent/databases/{id}/query": {
        post: op("queryDatabase", "Rows with filters, sorts and paging", {
          parameters: [idParam("id", "Database id")],
          requestBody: json(obj({ filters: arr(filter), advanced, sorts: arr(sort), view: str("View name or id"), search: str(), limit: int(), offset: int(), includeContent: bool() })),
        }),
      },
      "/api/agent/databases/{id}/rows": {
        post: op("createRows", "Add rows to a database", {
          parameters: [idParam("id", "Database id")],
          requestBody: json(obj({ rows: arr(obj({ title: str(), properties: props, markdown, icon: str() })) }, ["rows"])),
        }),
      },
      "/api/agent/rows/{id}": {
        patch: op("updateRow", "Set a row's title or property values", {
          parameters: [idParam("id", "Row id")],
          requestBody: json(obj({ title: str(), properties: props })),
        }),
      },
      "/api/agent/databases/{id}/properties": {
        post: op("addProperty", "Add a database property", {
          parameters: [idParam("id", "Database id")],
          requestBody: json(obj({ name: str(), type: str(), options: arr(str()), numberFormat: str(), relationDatabaseId: str() }, ["name", "type"])),
        }),
      },
      "/api/agent/databases/{id}/properties/{prop}": {
        patch: op("updateProperty", "Rename, retype or edit options of a property", {
          parameters: [idParam("id", "Database id"), idParam("prop", "Property name or id")],
          requestBody: json(obj({ name: str(), type: str(), options: arr(str()), addOptions: arr(str()), removeOptions: arr(str()), renameOptions: anyObj("{old: new}") })),
        }),
      },
      "/api/agent/databases/{id}/views": {
        post: op("addView", "Add a database view", {
          parameters: [idParam("id", "Database id")],
          requestBody: json(
            obj({
              name: str(),
              type: { type: "string", enum: ["table", "board", "list", "calendar", "gallery"] },
              filters: arr(filter),
              advanced,
              sorts: arr(sort),
              groupBy: str(),
              dateProperty: str(),
              hidden: arr(str()),
              order: arr(str()),
              calcs: anyObj("Table footer calculations by property name or id, e.g. {Points: 'sum'}"),
              freezeTo: { type: ["string", "null"] },
              wrap: arr(str()),
              wrapAll: bool(),
              verticalLines: bool(),
              showIcon: bool(),
              cardPreview: { type: "string", enum: ["none", "cover"] },
              cardSize: { type: "string", enum: ["small", "medium", "large"] },
              fitImage: bool(),
              colorColumns: bool(),
              hideEmptyGroups: bool(),
              calendarMode: { type: "string", enum: ["month", "week"] },
              showWeekends: bool(),
              weekStartsMonday: bool(),
            }),
          ),
        }),
      },
      "/api/agent/pages/{id}/comments": {
        get: op("listComments", "Comment threads on a page", { parameters: [idParam(), { name: "includeResolved", in: "query", schema: { type: "boolean" } }] }),
        post: op("addComment", "Start a comment thread on text, a block, or the page", {
          parameters: [idParam()],
          requestBody: json(obj({ text: str(), blockId: str(), quote: str("Exact text to highlight") }, ["text"])),
        }),
      },
      "/api/agent/pages/{id}/comments/{threadId}/replies": {
        post: op("replyToComment", "Reply in a thread", {
          parameters: [idParam(), idParam("threadId", "Thread id")],
          requestBody: json(obj({ text: str() }, ["text"])),
        }),
      },
      "/api/agent/pages/{id}/comments/{threadId}/comments/{commentId}": {
        put: op("editComment", "Replace the text of your comment", {
          parameters: [idParam(), idParam("threadId", "Thread id"), idParam("commentId", "Comment id")],
          requestBody: json(obj({ text: str() }, ["text"])),
        }),
      },
      "/api/agent/pages/{id}/comments/{threadId}/resolve": {
        post: op("resolveComment", "Resolve or reopen a thread", {
          parameters: [idParam(), idParam("threadId", "Thread id")],
          requestBody: json(obj({ resolved: bool() })),
        }),
      },
      "/api/templates": { get: op("listTemplates", "Page templates", { responses: ok("Templates", arr({ $ref: "#/components/schemas/Any" })) }) },
      "/api/agent/uploads": {
        post: op("uploadFile", "Store a file from a URL or base64, optionally inserting it into a page", {
          requestBody: json(obj({ url: str(), base64: str(), filename: str(), contentType: str(), pageId: str(), afterBlockId: str(), caption: str() })),
        }),
      },
    },
  };
}
