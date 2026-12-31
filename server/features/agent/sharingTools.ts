// MCP tools for sharing (the Share menu), through the agent routes in api.ts, which call
// /api/pages/:id/sharing: the same Full access rule and checks as the web app.
import { z } from "zod";
import { pageIdFrom } from "./values.ts";

type Args = Record<string, any>;
type Call = <T = any>(method: string, path: string, body?: unknown) => Promise<T>;
type Tool = (
  name: string,
  config: { title: string; description: string; input?: Record<string, z.ZodTypeAny>; annotations: Record<string, boolean> },
  fn: (a: Args) => Promise<unknown>,
) => void;

const READ = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const IDEMPOTENT = { readOnlyHint: false, destructiveHint: false, openWorldHint: false, idempotentHint: true };

const pageId = z.string().describe("Page id (or page URL)");
const level = z.enum(["full", "edit", "comment", "view"]);
const levelOrNone = z.enum(["full", "edit", "comment", "view", "none"]);
const pid = (v: unknown) => encodeURIComponent(pageIdFrom(v));

const LEVELS = "Levels: full (Full access: edit and share), edit (Can edit), comment (Can comment), view (Can view).";

export function sharingTools(tool: Tool, call: Call) {
  tool(
    "get_page_sharing",
    {
      title: "Get page sharing",
      description: `Who can access a page and how, as the Share menu shows it: your level, whether you can share, general (workspace) access, and people with their level and where it is inherited from. ${LEVELS}`,
      input: { page_id: pageId },
      annotations: READ,
    },
    (a) => call("GET", `/agent/pages/${pid(a.page_id)}/sharing`),
  );

  tool(
    "share_page",
    {
      title: "Share page",
      description: `Invite people to a page (and its sub-pages) at a level. People are workspace members by name, email or user id; other emails get a pending invite. Needs Full access. ${LEVELS}`,
      input: {
        page_id: pageId,
        people: z.array(z.string()).min(1).describe("Names, emails or user ids"),
        level: level.optional().describe("Default edit"),
      },
      annotations: IDEMPOTENT,
    },
    (a) => call("POST", `/agent/pages/${pid(a.page_id)}/sharing`, { people: a.people, level: a.level }),
  );

  tool(
    "update_page_access",
    {
      title: "Change or remove access",
      description: `Change one person's level or remove them with "none". Changing an inherited level unlinks the page from future parent sharing changes for everyone. Needs Full access. ${LEVELS}`,
      input: { page_id: pageId, person: z.string().describe("Name, email or user id (see get_page_sharing)"), level: levelOrNone },
      annotations: { ...IDEMPOTENT, destructiveHint: true },
    },
    (a) => call("PATCH", `/agent/pages/${pid(a.page_id)}/sharing/people`, { person: a.person, level: a.level }),
  );

  tool(
    "set_general_access",
    {
      title: "Set general access",
      description: `Set what workspace members can do. "none" keeps invited people only. Changing an inherited level unlinks the page from future parent sharing changes for everyone. Needs Full access. ${LEVELS}`,
      input: { page_id: pageId, level: levelOrNone },
      annotations: { ...IDEMPOTENT, destructiveHint: true },
    },
    (a) => call("PUT", `/agent/pages/${pid(a.page_id)}/sharing/general`, { level: a.level }),
  );

  tool(
    "publish_page",
    {
      title: "Publish page to the web",
      description:
        "Publish a page and its sub-pages to the web: anyone with the returned link can read them without signing in. Sub-pages with their own sharing stay private. Comments, history and people's details are left out. Public pages ask search engines not to list them. Needs Full access, workspace membership and publishing on for the server and workspace. Only do this when the user asked for it.",
      input: { page_id: pageId },
      annotations: { ...IDEMPOTENT, openWorldHint: true },
    },
    (a) => call("PUT", `/agent/pages/${pid(a.page_id)}/publish`, {}),
  );

  tool(
    "unpublish_page",
    {
      title: "Unpublish page",
      description: "Take a published page (and its sub-pages) off the web. The public link stops working at once. Needs Full access.",
      input: { page_id: pageId },
      annotations: { ...IDEMPOTENT, destructiveHint: true },
    },
    (a) => call("DELETE", `/agent/pages/${pid(a.page_id)}/publish`),
  );
}
