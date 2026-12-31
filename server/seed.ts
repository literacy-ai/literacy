// Starter content. `seedWorkspace` runs once for every new workspace (minimal set, or the rich
// set with SAMPLE_CONTENT=full), and for each public demo sandbox (rich, with sample teammates).
import { DEFAULT_WORKSPACE, insertPage, newId, q } from "./db.ts";
import { setPageBlocks, contentStored } from "./content.ts";
import { addComment, replyToComment } from "./features/agent/live.ts";
import { saveSchema } from "./features/databases.ts";
import { TITLE_PROP_ID, type DatabaseView, type PropertyDef, type PropValue, type StatusGroup, type User } from "../shared/types.ts";

type B = Record<string, any>;
const t = (text: string, styles: Record<string, any> = {}) => ({ type: "text", text, styles });
const p = (...content: any[]): B => ({ type: "paragraph", content: content.length ? content : [] });
const h = (level: 1 | 2 | 3, text: string): B => ({ type: "heading", props: { level }, content: text });
const bullet = (...content: any[]): B => ({ type: "bulletListItem", content });
const num = (...content: any[]): B => ({ type: "numberedListItem", content });
const todo = (text: string, checked = false): B => ({ type: "checkListItem", props: { checked }, content: text });
const toggle = (text: string, children: B[]): B => ({ type: "toggleListItem", content: text, children });
const callout = (emoji: string, color: string, ...content: any[]): B => ({
  type: "callout",
  props: { emoji, backgroundColor: color },
  content,
});
const quote = (text: string): B => ({ type: "quote", content: text });
const code = (language: string, text: string): B => ({ type: "codeBlock", props: { language }, content: text });
const divider = (): B => ({ type: "divider" });
const mention = (pageId: string) => ({ type: "pageMention", props: { pageId } });
const pageBlock = (pageId: string): B => ({ type: "page", props: { pageId } });
function view(type: DatabaseView["type"], name: string, extra: Partial<DatabaseView> = {}): DatabaseView {
  return { id: newId(), name, type, filters: [], sorts: [], hidden: [], widths: {}, order: [], ...extra };
}

type PageOpts = {
  parentId?: string | null;
  title: string;
  icon?: string;
  cover?: string;
  isPrivate?: boolean;
  isTemplate?: boolean;
  kind?: "page" | "database";
  props?: Record<string, PropValue>;
};

async function makePage(workspaceId: string, ownerId: string, opts: PageOpts, blocks: B[] = []) {
  const pg = await insertPage(
    {
      workspaceId,
      parentId: opts.parentId ?? null,
      databaseId: undefined,
      title: opts.title,
      icon: opts.icon ?? null,
      cover: opts.cover ?? null,
      isPrivate: opts.isPrivate,
      isTemplate: opts.isTemplate,
      kind: opts.kind ?? "page",
      props: opts.props,
    },
    ownerId,
  );
  if (blocks.length) await setPageBlocks(pg.id, blocks);
  return pg;
}

async function makeRow(ownerId: string, dbId: string, title: string, props: Record<string, PropValue>, icon?: string, blocks: B[] = []) {
  const r = await insertPage({ parentId: dbId, databaseId: dbId, title, icon: icon ?? null, props }, ownerId);
  if (blocks.length) await setPageBlocks(r.id, blocks);
  return r;
}

function opt(name: string, color: string, group?: StatusGroup) {
  return { id: newId(), name, color: color as any, ...(group ? { group } : {}) };
}

const iso = (daysFromNow: number) => {
  const d = new Date();
  d.setDate(d.getDate() + daysFromNow);
  return d.toISOString().slice(0, 10);
};

export async function isWorkspaceEmpty(workspaceId = DEFAULT_WORKSPACE) {
  return !(await q.value("SELECT 1 FROM pages WHERE workspace_id = $1 LIMIT 1", [workspaceId]));
}

function sampleWriter(workspaceId: string) {
  const page = (ownerId: string, opts: PageOpts, blocks: B[] = []) => makePage(workspaceId, ownerId, opts, blocks);
  const ids: string[] = [];
  const track = <T extends { id: string }>(x: T) => (ids.push(x.id), x);

  const row = async (...args: Parameters<typeof makeRow>) => track(await makeRow(...args));
  return { page, ids, track, row };
}

const onThisComputer = () => !!process.env.LITERACY_DESKTOP_KEY;

/** Sample teammates, already members of the workspace: they appear as assignees and in a comment thread. */
export type SampleTeam = { maya: User; sam: User; alex: User };

/** Seed starter pages into a workspace. `rich` adds a full sample team workspace, with `team` if given. */
export async function seedWorkspace(ownerId: string, rich = false, workspaceId = DEFAULT_WORKSPACE, team: SampleTeam | null = null) {
  const { page, ids, track, row } = sampleWriter(workspaceId);

  // ---- Getting started (both modes)
  const welcome = track(
    await page(
      ownerId,
      { title: "Welcome to Literacy", icon: "👋", cover: "cover:1" },
      [], // filled below once linked pages exist
    ),
  );

  // ---- Tasks database (both modes)
  const tasks = track(await page(ownerId, { title: "Trip to Japan", icon: "🗾", kind: "database" }));
  // Default options for a new Status property.
  const status = [opt("Not started", "default", "todo"), opt("In progress", "blue", "in_progress"), opt("Done", "green", "complete")];
  const priority = [opt("High", "red"), opt("Medium", "yellow"), opt("Low", "gray")];
  const tags = [opt("Tokyo", "purple"), opt("Kyoto", "blue"), opt("Travel", "orange"), opt("Food", "green")];
  const P = {
    status: newId(),
    owner: newId(),
    priority: newId(),
    due: newId(),
    tags: newId(),
    estimate: newId(),
  };
  const properties: PropertyDef[] = [
    { id: TITLE_PROP_ID, name: "Name", type: "text" },
    { id: P.status, name: "Status", type: "status", options: status },
    { id: P.owner, name: "Owner", type: "person" },
    { id: P.priority, name: "Priority", type: "select", options: priority },
    { id: P.due, name: "Due", type: "date" },
    { id: P.tags, name: "Tags", type: "multi_select", options: tags },
    { id: P.estimate, name: "Estimate (hours)", type: "number" },
  ];
  await saveSchema({
    pageId: tasks.id,
    properties,
    views: [
      view("board", "Board", { groupBy: P.status }),
      view("table", "All tasks", { widths: { [TITLE_PROP_ID]: 300 } }),
      view("calendar", "Calendar", { dateProp: P.due }),
      view("list", "My list", { sorts: [{ propId: P.due, dir: "asc" }] }),
    ],
  });

  if (!rich) team = null;
  const people = team ? [...new Set([ownerId, team.maya.id, team.sam.id, team.alex.id])] : [ownerId];
  const who = (i: number) => [people[i % people.length]];
  const taskRows: [string, number, number, number, number[], number, string][] = [
    ["Plan a day in Kyoto", 1, 1, 3, [1], 2, "⛩️"],
    ["Book a train from Tokyo", 1, 0, 6, [0, 2], 1, "🚅"],
    ["Find a hotel near Ueno Park", 2, 0, -2, [0], 3, "🏨"],
    ["Pick a ramen shop", 0, 0, 9, [3], 1, "🍜"],
    ["Check passport dates", 2, 1, -5, [2], 1, "🛂"],
    ["Map a walk through Gion", 1, 1, 12, [1], 2, "🚶"],
    ["Choose a tea ceremony", 0, 2, 15, [1, 3], 1, "🍵"],
    ["Pack for the rainy season", 0, 1, 4, [2], 1, "☔"],
    ["Save a map of Tokyo offline", 2, 0, -9, [0], 1, "🗼"],
  ];
  const meetingPlace = "Kyoto Station";
  const taskIds: string[] = [];
  for (const [i, [title, s, pr, due, tg, est, icon]] of taskRows.entries()) {
    const r = await row(
      ownerId,
      tasks.id,
      title,
      {
        [P.status]: status[s].id,
        [P.owner]: who(i),
        [P.priority]: priority[pr].id,
        [P.due]: { start: iso(due) },
        [P.tags]: tg.map((x) => tags[x].id),
        [P.estimate]: est,
      },
      icon,
      i === 0
        ? [
            h(2, "Goal"),
            p(t(`Meet at ${meetingPlace} and spend the afternoon exploring the city.`)),
            h(2, "Checklist"),
            todo("Choose a meeting point", true),
            todo("Check the train times"),
            todo("Reserve a table for dinner"),
          ]
        : [],
    );
    taskIds.push(r.id);
  }

  if (team) {
    const thread = await addComment(taskIds[0], team.sam, "Which exit should we meet at?", { quote: meetingPlace });
    await replyToComment(taskIds[0], team.alex, thread.threadId, "Let's meet outside the central gate, facing Kyoto Tower.");
  }

  await setPageBlocks(welcome.id, [
    callout("👋", "blue", t("These are sample pages. ", { bold: true }), t("Try editing them and explore a fictional trip to Japan. When you’re done, delete them like any other page.")),
    h(2, "The basics"),
    todo("Click anywhere and just start typing", true),
    todo("Press / for headings, to-dos, callouts, code, tables, and more"),
    todo("Hover a block and drag the ⋮⋮ handle to move it"),
    todo("Select text to format it, link it, or leave a comment"),
    todo("Type @ to link another page, like the trip below"),
    todo("Open Search in the sidebar to find a page"),
    todo("Click the ? button at the bottom right to see every keyboard shortcut"),
    h(2, "Pages inside pages"),
    p(t("Every page can hold sub-pages, so you can build a wiki, a handbook, or a second brain. Press / and choose Page to add one.")),
    h(2, "Databases"),
    p(t("Databases are tables you can also see as a board, a calendar, a list, or a gallery. Open "), mention(tasks.id), t(" to try them.")),
    toggle("What can a database property be?", [
      bullet(t("Text, number, select, multi-select, status")),
      bullet(t("Date, checkbox, person, URL, email, phone")),
      bullet(t("Relations to other databases, and created/edited time")),
    ]),
    ...(onThisComputer() ? [
      h(2, "On this computer"),
      p(
        t("You can write and search offline. To take a copy of this workspace to another device, go to "),
        t("Settings → Import & export → Export workspace", { bold: true }),
        t(". Changes won’t sync between copies."),
      ),
    ] : [
      h(2, "Work together"),
      ...(team ? [p(
        t("Open "), mention(taskIds[0]), t(" and click the highlighted text to reply to "),
        { type: "mention", props: { user: team.sam.id } }, t(" and "),
        { type: "mention", props: { user: team.alex.id } }, t("."),
      )] : []),
      p(t("Share a page link with a teammate. You will see each other's cursors and edits live.")),
      h(2, "Bring your AI"),
      p(
        t("Claude, ChatGPT and other AI agents can search, read and edit this workspace as you. Connect one from "),
        t("AI agents", { bold: true }),
        t(" in the account menu at the bottom of the sidebar."),
      ),
    ]),
    h(2, "Move in"),
    p(t("Bring pages and databases over from other apps with "), t("Import", { bold: true }), t(" in Settings.")),
  ]);

  // ---- Meeting notes template (both modes)
  track(
    await page(ownerId, { title: "Meeting notes", icon: "🗓️", isTemplate: true }, [
      callout("🎯", "gray", t("Goal of this meeting: ")),
      h(2, "Attendees"),
      bullet(t("@")),
      h(2, "Agenda"),
      num(t("")),
      h(2, "Notes"),
      p(),
      h(2, "Action items"),
      todo(""),
    ]),
  );

  for (const id of ids) await contentStored(id);
  if (rich) await seedExtraSamples(ownerId, workspaceId, people);
}

async function seedExtraSamples(ownerId: string, workspaceId: string, people: string[]) {
  const { page, ids, track, row } = sampleWriter(workspaceId);

  // ---- Team wiki
  const wiki = track(await page(ownerId, { title: "Team Wiki", icon: "📚", cover: "cover:5" }, []));
  const eng = track(
    await page(ownerId, { parentId: wiki.id, title: "Engineering Handbook", icon: "🛠️" }, [
      h(2, "How we ship"),
      num(t("Write a short design doc for anything bigger than a day")),
      num(t("Open a pull request early; small PRs merge faster")),
      num(t("Every change ships behind a review and green CI")),
      callout("⚠️", "yellow", t("Never push straight to "), t("main", { code: true }), t(".")),
      h(2, "Local setup"),
      code("bash", "git clone https://github.com/literacy-ai/literacy.git\ncd literacy\nnpm ci\nnpm run dev"),
      h(2, "On-call"),
      p(t("We rotate weekly. Hand-offs happen Monday at 10am in #eng.")),
    ]),
  );
  const onboarding = track(await page(ownerId, { parentId: wiki.id, title: "Onboarding Checklist", icon: "✅" }));
  await setPageBlocks(onboarding.id, [
    p(t("Welcome aboard! Work through this in your first week.")),
    h(3, "Day 1"),
    todo("Get your laptop and accounts", true),
    { type: "checkListItem", props: { checked: false }, content: [t("Read the "), mention(eng.id)] },
    todo("Meet your onboarding buddy"),
    h(3, "Week 1"),
    todo("Ship your first small change"),
    todo("Join a customer call"),
    toggle("Who to ask for what", [
      bullet(t("Product questions: Maya")),
      bullet(t("Infra and access: Sam")),
      bullet(t("Anything else: Alex")),
    ]),
  ]);
  const values = track(
    await page(ownerId, { parentId: wiki.id, title: "Company Values", icon: "💎" }, [
      quote("Write things down. Clear writing is clear thinking."),
      h(3, "1. Customers first"),
      p(t("We talk to users every week.")),
      h(3, "2. Small and fast"),
      p(t("Ship the smallest useful thing, then iterate.")),
      h(3, "3. Default to open"),
      p(t("Docs are public to the team unless there is a reason not to be.")),
    ]),
  );
  await setPageBlocks(wiki.id, [
    p(t("Everything the team needs to know, in one place.")),
    pageBlock(eng.id),
    pageBlock(onboarding.id),
    pageBlock(values.id),
  ]);

  // ---- Meeting notes database
  const meetings = track(await page(ownerId, { title: "Meeting Notes", icon: "🗒️", kind: "database" }));
  const MP = { date: newId(), type: newId(), attendees: newId() };
  const mtypes = [opt("Standup", "blue"), opt("Planning", "purple"), opt("Customer call", "green"), opt("Retro", "orange")];
  await saveSchema({
    pageId: meetings.id,
    properties: [
      { id: TITLE_PROP_ID, name: "Meeting", type: "text" },
      { id: MP.date, name: "Date", type: "date" },
      { id: MP.type, name: "Type", type: "select", options: mtypes },
      { id: MP.attendees, name: "Attendees", type: "person" },
    ],
    views: [
      view("table", "All notes", { sorts: [{ propId: MP.date, dir: "desc" }] }),
      view("calendar", "Calendar", { dateProp: MP.date }),
    ],
  });
  for (const [i, [title, d, ty]] of (
    [
      ["Weekly planning", -1, 1],
      ["Customer call: Acme Corp", -2, 2],
      ["Sprint retro", -6, 3],
      ["Standup", 0, 0],
    ] as [string, number, number][]
  ).entries()) {
    await row(
      ownerId,
      meetings.id,
      title,
      { [MP.date]: { start: iso(d) }, [MP.type]: mtypes[ty].id, [MP.attendees]: people.slice(0, 2 + (i % 3)) },
      undefined,
      [
        h(2, "Notes"),
        bullet(t("Reviewed progress on "), mention(onboarding.id)),
        bullet(t("Agreed to cut scope for this week")),
        h(2, "Action items"),
        todo("Send the summary to the team"),
      ],
    );
  }

  // ---- Reading list (gallery)
  const reading = track(await page(ownerId, { title: "Reading List", icon: "📖", kind: "database", isPrivate: false }));
  const RP = { author: newId(), kind: newId(), done: newId(), link: newId(), rating: newId() };
  const kinds = [opt("Book", "brown"), opt("Article", "blue"), opt("Paper", "purple")];
  await saveSchema({
    pageId: reading.id,
    properties: [
      { id: TITLE_PROP_ID, name: "Title", type: "text" },
      { id: RP.author, name: "Author", type: "text" },
      { id: RP.kind, name: "Type", type: "select", options: kinds },
      { id: RP.done, name: "Finished", type: "checkbox" },
      { id: RP.link, name: "Link", type: "url" },
      { id: RP.rating, name: "Rating", type: "number" },
    ],
    views: [view("gallery", "Gallery"), view("table", "Table")],
  });
  for (const [title, author, k, done, link, rating, icon] of (
    [
      ["The Mythical Man-Month", "Fred Brooks", 0, true, "", 5, "📘"],
      ["Shape Up", "Ryan Singer", 0, true, "https://basecamp.com/shapeup", 4, "📗"],
      ["Local-first software", "Kleppmann et al.", 2, false, "https://www.inkandswitch.com/local-first/", 5, "📄"],
      ["How to write a good design doc", "Team", 1, false, "", 4, "📝"],
    ] as [string, string, number, boolean, string, number, string][]
  )) {
    await row(ownerId, reading.id, title, { [RP.author]: author, [RP.kind]: kinds[k].id, [RP.done]: done, [RP.link]: link, [RP.rating]: rating }, icon);
  }

  // ---- A private page
  track(
    await page(ownerId, { title: "My scratchpad", icon: "✏️", isPrivate: true }, [
      p(t(onThisComputer()
        ? "Use this page for quick notes and ideas."
        : "Private pages are only visible to you. Drag one into Workspace to share it.")),
    ]),
  );

  for (const id of ids) await contentStored(id);
}
