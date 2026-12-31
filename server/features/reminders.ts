// Reminders: a date can remind people at a chosen time (shared/reminders.ts has the options).
//
// - In a page: an @date with a reminder (the dateMention node's reminder, tz and user). It reminds
//   whoever set it and everyone @mentioned in the same block.
// - In a database: a row's Date property value with a reminder (reminder, tz, by). It reminds
//   whoever set it (`by`, which the server sets: see stampReminders in shared/reminders.ts). On
//   the Due date of a task database it reminds the task's assignees instead (whoever set it when
//   nobody is assigned).
//
// The content and values are the record. This feature keeps the reminders table in step with
// them: page content when it is loaded or stored (a Hocuspocus extension, so agents' edits count
// too), row values on "rows" and "database" change events, and every row at startup. A timer then
// sends what is due as Inbox notifications (and so push notifications), through notifyMany, which
// skips pages that are gone, in the trash or no longer visible to the person.
//
// - A reminder is identified by where it is and what it says (see ident): an unchanged reminder keeps
//   whether it was sent, so saves, moves and restarts never send it twice. A reminder whose time
//   had passed when it appeared (a past date, a paste of an old one) is never sent.
// - Several servers: each page's changes take turns (a lock on the page), and the timer takes due
//   reminders with FOR UPDATE SKIP LOCKED, so each goes out once.
// - Row values are checked again when a reminder is due: a change that missed its event (an
//   import, a restore) never sends a stale one.
import * as Y from "yjs";
import type { Extension, afterLoadDocumentPayload, afterStoreDocumentPayload } from "@hocuspocus/server";
import { getPage, json, lock, newId, q, rowToPage, tx, type PageRow } from "../db.ts";
import { onEmit } from "../events.ts";
import { outsideTransaction } from "../pg.ts";
import { loadYDoc } from "../content.ts";
import { getSchema } from "./databases.ts";
import { blockSnippets, notifyMany, type NewNotification } from "./inbox.ts";
import { DOC_FRAGMENT } from "../../shared/schema.ts";
import { dateLabel } from "../../shared/blocks.ts";
import { cleanReminderFields, isReminder, isTimeZone, reminderAt, splitStart } from "../../shared/reminders.ts";
import { activeTasks, assigneesOf } from "../../shared/tasks.ts";
import type { DatabaseSchema, Page, PropValue } from "../../shared/types.ts";

/** How late a new reminder may be and still go off (a save that lands just after its time). */
const GRACE_MS = 2 * 60_000;
/** How often due reminders are sent. REMINDER_TICK_MS overrides it (tests). */
const TICK_MS = Math.max(200, Number(process.env.REMINDER_TICK_MS) || 15_000);
const BATCH = 100;

type Entry = { sourceKey: string; ident: string; users: string[]; date: string; time: string; fireAt: number };

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

// ---------------------------------------------------------------------------
// Page content: @dates with a reminder, block by block.

/** The reminders in a page's content (read only; never changes the live document). */
export function docReminders(doc: Y.Doc): Entry[] {
  const out = new Map<string, Entry>();
  const visitBlock = (container: Y.XmlElement) => {
    const blockId = String(container.getAttribute("id") ?? "");
    const dates: Y.XmlElement[] = [];
    const people = new Set<string>();
    // The block's own content, not its children (they are blocks of their own).
    const walk = (node: Y.XmlElement) => {
      for (const c of node.toArray()) {
        if (!(c instanceof Y.XmlElement)) continue;
        if (c.nodeName === "dateMention") dates.push(c);
        else if (c.nodeName === "mention") {
          const u = c.getAttribute("user");
          if (typeof u === "string" && u) people.add(u);
        } else if (c.nodeName !== "blockGroup" && c.nodeName !== "blockContainer") walk(c);
      }
    };
    walk(container);
    for (const d of dates) {
      const date = String(d.getAttribute("date") ?? "");
      const time = String(d.getAttribute("time") ?? "");
      const reminder = d.getAttribute("reminder");
      const tz = d.getAttribute("tz");
      const user = d.getAttribute("user");
      if (!blockId || !isReminder(reminder) || !isTimeZone(tz) || typeof user !== "string" || !user) continue;
      const fireAt = reminderAt(date, time, reminder, tz);
      if (fireAt === null) continue;
      const ident = ["b", blockId, date, time, reminder, tz, user].join("|");
      const prev = out.get(ident);
      const users = [...new Set([user, ...people])].sort();
      // The same reminder twice in one block counts once.
      if (!prev) out.set(ident, { sourceKey: blockId, ident, users, date, time, fireAt });
    }
  };
  const walkBlocks = (node: Y.XmlFragment | Y.XmlElement) => {
    for (const c of node.toArray()) {
      if (!(c instanceof Y.XmlElement)) continue;
      if (c.nodeName === "blockContainer") visitBlock(c);
      walkBlocks(c);
    }
  };
  walkBlocks(doc.getXmlFragment(DOC_FRAGMENT));
  return [...out.values()];
}

// ---------------------------------------------------------------------------
// Row values: Date properties with a reminder.

function rowReminders(row: Pick<Page, "props">, schema: DatabaseSchema): Entry[] {
  const out: Entry[] = [];
  const tasks = activeTasks(schema);
  for (const p of schema.properties) {
    if (p.type !== "date") continue;
    const v = row.props?.[p.id];
    if (!isObj(v) || typeof v.start !== "string") continue;
    const { reminder, tz, by } = cleanReminderFields(v);
    if (!reminder || !tz || !by) continue;
    const { date, time } = splitStart(v.start);
    const fireAt = reminderAt(date, time, reminder, tz);
    if (fireAt === null) continue;
    const assignees = tasks?.due === p.id ? assigneesOf(row, tasks) : [];
    const users = assignees.length ? [...new Set(assignees)].sort() : [by];
    out.push({ sourceKey: p.id, ident: ["p", p.id, v.start, reminder, tz, by].join("|"), users, date, time, fireAt });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Keeping the table in step

type Stored = { id: string; ident: string; users: string[] };

/**
 * Make a page's reminders of one source match `entries`: new ones are added (already sent when
 * their time has passed), gone ones removed, and who is reminded updated. Call under lock("reminders", pageId).
 */
async function syncSource(pageId: string, source: "block" | "prop", entries: Entry[], stored: Stored[]) {
  const now = Date.now();
  const want = new Map(entries.map((e) => [e.ident, e]));
  const have = new Map(stored.map((s) => [s.ident, s]));
  const gone = stored.filter((s) => !want.has(s.ident)).map((s) => s.id);
  if (gone.length) await q.run("DELETE FROM reminders WHERE id = ANY($1::text[])", [gone]);
  const fresh = entries.filter((e) => !have.has(e.ident));
  if (fresh.length) {
    await q.run(
      `INSERT INTO reminders (id, page_id, source, source_key, ident, users, date, time, fire_at, sent_at, created_at)
       SELECT t.id, $1, $2, t.key, t.ident, ARRAY(SELECT jsonb_array_elements_text(t.users::jsonb)), t.date, t.time, t.fire_at, t.sent_at, $3
       FROM unnest($4::text[], $5::text[], $6::text[], $7::text[], $8::text[], $9::text[], $10::bigint[], $11::bigint[])
         AS t(id, key, ident, users, date, time, fire_at, sent_at)
       WHERE EXISTS (SELECT 1 FROM pages WHERE id = $1)
       ON CONFLICT (page_id, ident) DO NOTHING`,
      [
        pageId,
        source,
        now,
        fresh.map(() => newId()),
        fresh.map((e) => e.sourceKey),
        fresh.map((e) => e.ident),
        fresh.map((e) => json(e.users)),
        fresh.map((e) => e.date),
        fresh.map((e) => e.time),
        fresh.map((e) => e.fireAt),
        fresh.map((e) => (e.fireAt < now - GRACE_MS ? now : null)),
      ],
    );
  }
  for (const e of entries) {
    const s = have.get(e.ident);
    if (s && s.users.join(",") !== e.users.join(",")) await q.run("UPDATE reminders SET users = $2 WHERE id = $1", [s.id, e.users]);
  }
}

/**
 * Bring a page's @date reminders in step with its content. Templates remind nobody. Runs in a
 * transaction of its own, never inside the caller's (a document can be loaded and stored while
 * another transaction is open on this context).
 */
export async function syncPageReminders(pageId: string, doc: Y.Doc) {
  // Read before any await: the document may change meanwhile, and the next save syncs again.
  const entries = docReminders(doc);
  await outsideTransaction(() => tx(async () => {
    await lock("reminders", pageId);
    const stored = await q.all<Stored>("SELECT id, ident, users FROM reminders WHERE page_id = $1 AND source = 'block'", [pageId]);
    if (!entries.length && !stored.length) return;
    const page = await getPage(pageId);
    if (!page) return;
    await syncSource(pageId, "block", page.isTemplate ? [] : entries, stored);
  }));
}

/** Bring rows' Date property reminders in step with their values. One query when none has any. */
async function syncRows(databaseId: string, rows: Page[], schema?: DatabaseSchema | null) {
  const live = new Map(rows.filter((r) => r.databaseId === databaseId).map((r) => [r.id, r]));
  if (!live.size) return;
  schema ??= await getSchema(databaseId);
  if (!schema) return;
  const wanted = new Map([...live.values()].map((r) => [r.id, r.isTemplate || r.deletedAt ? [] : rowReminders(r, schema!)]));
  const ids = [...live.keys()];
  const anyStored = await q.values<string>("SELECT DISTINCT page_id FROM reminders WHERE page_id = ANY($1::text[]) AND source = 'prop'", [ids]);
  const touch = ids.filter((id) => wanted.get(id)!.length || anyStored.includes(id));
  // A trashed row keeps its reminders (restoring it brings them back); the timer skips it.
  for (const id of touch) {
    if (live.get(id)!.deletedAt) continue;
    await tx(async () => {
      await lock("reminders", id);
      const stored = await q.all<Stored>("SELECT id, ident, users FROM reminders WHERE page_id = $1 AND source = 'prop'", [id]);
      await syncSource(id, "prop", wanted.get(id)!, stored);
    });
  }
}

/** Every row of a database that has, or had, a reminder (a property changed type or was deleted). */
async function syncDatabase(databaseId: string) {
  const rows = await q.all<PageRow>(
    `SELECT * FROM pages WHERE database_id = $1 AND deleted_at IS NULL
       AND (props::text LIKE '%"reminder"%' OR id IN (SELECT page_id FROM reminders WHERE source = 'prop'))`,
    [databaseId],
  );
  await syncRows(databaseId, rows.map(rowToPage));
}

/** Startup: rows whose reminders changed without an event this server saw (another version, an import). */
async function syncAllDatabases() {
  const ids = await q.values<string>(
    `SELECT DISTINCT database_id FROM pages WHERE database_id IS NOT NULL AND deleted_at IS NULL AND props::text LIKE '%"reminder"%'
     UNION SELECT DISTINCT p.database_id FROM reminders r JOIN pages p ON p.id = r.page_id WHERE r.source = 'prop' AND p.database_id IS NOT NULL`,
  );
  for (const id of ids) await syncDatabase(id);
}

// ---------------------------------------------------------------------------
// Sending what is due

type Due = {
  id: string;
  page_id: string;
  source: "block" | "prop";
  source_key: string;
  ident: string;
  users: string[];
  date: string;
  time: string;
  database_id: string | null;
  is_template: boolean;
  props: Record<string, PropValue> | null;
  title: string;
};

/** Send the reminders that are due now (several servers: each one once). Returns how many were sent. */
export async function sendDueReminders(now = Date.now()): Promise<number> {
  let total = 0;
  for (;;) {
    const n = await tx(async () => {
      const due = await q.all<Due>(
        `SELECT r.id, r.page_id, r.source, r.source_key, r.ident, r.users, r.date, r.time,
                p.database_id, p.is_template, p.props, p.title
         FROM reminders r JOIN pages p ON p.id = r.page_id
         WHERE r.sent_at IS NULL AND r.fire_at <= $1
         ORDER BY r.fire_at LIMIT ${BATCH} FOR UPDATE OF r SKIP LOCKED`,
        [now],
      );
      if (!due.length) return 0;
      await q.run("UPDATE reminders SET sent_at = $2 WHERE id = ANY($1::text[])", [due.map((d) => d.id), Date.now()]);
      const out: NewNotification[] = [];
      const schemas = new Map<string, DatabaseSchema | null>();
      const stale: string[] = [];
      for (const d of due) {
        if (d.is_template) continue;
        if (d.source === "prop") {
          // The row's value now: the reminder must still be there, unchanged.
          if (!d.database_id) continue;
          if (!schemas.has(d.database_id)) schemas.set(d.database_id, await getSchema(d.database_id));
          const schema = schemas.get(d.database_id);
          const hit = schema && rowReminders({ props: d.props ?? {} }, schema).find((e) => e.ident === d.ident);
          if (!hit) {
            stale.push(d.id);
            continue;
          }
          const prop = schema!.properties.find((p) => p.id === d.source_key);
          const database = schema ? (await getPage(d.database_id))?.title || "Untitled database" : "";
          // Who it reminds now (a task's assignees may have changed since it was stored).
          for (const userId of hit.users) {
            out.push({
              userId,
              actorId: null,
              type: "reminder",
              pageId: d.page_id,
              snippet: `${prop?.name ?? "Date"}: ${dateLabel(d.date, d.time, null)}`,
              meta: { property: prop?.name ?? "Date", database, date: d.date, time: d.time },
              dedupe: `rem:${d.id}`,
            });
          }
        } else {
          const doc = await loadYDoc(d.page_id);
          const text = await blockSnippets(doc, d.source_key, d.users);
          for (const userId of d.users) {
            out.push({
              userId,
              actorId: null,
              type: "reminder",
              pageId: d.page_id,
              blockId: d.source_key,
              snippet: text.get(userId) || `@${dateLabel(d.date, d.time, null)}`,
              meta: { date: d.date, time: d.time },
              dedupe: `rem:${d.id}`,
            });
          }
        }
      }
      if (stale.length) await q.run("DELETE FROM reminders WHERE id = ANY($1::text[])", [stale]);
      await notifyMany(out);
      return due.length;
    });
    total += n;
    if (n < BATCH) return total;
  }
}

// ---------------------------------------------------------------------------
// Wiring

/** Hocuspocus hooks: page content in step on load and on every save. Add to the collab server's extensions. */
export const remindersCollab: Extension = {
  extensionName: "reminders",
  async afterLoadDocument({ documentName, document }: afterLoadDocumentPayload) {
    // Not awaited: opening a page never waits for this.
    syncPageReminders(documentName, document).catch((e) => console.error("reminders: could not read", documentName, e));
  },
  async afterStoreDocument({ documentName, document }: afterStoreDocumentPayload) {
    try {
      await syncPageReminders(documentName, document);
    } catch (e) {
      console.error("reminders: sync failed for", documentName, e);
    }
  },
};

onEmit(async (msg) => {
  try {
    if (msg.type === "rows") await syncRows(msg.databaseId, msg.rows);
    else if (msg.type === "database") await syncDatabase(msg.id);
  } catch (e) {
    console.error("reminders: event handling failed", e);
  }
});

let timer: ReturnType<typeof setInterval> | null = null;
let stopped = false;
let current: Promise<void> | null = null;

/** Start sending due reminders from this server process (once). */
export function startReminders() {
  if (timer || stopped) return;
  const run = () => {
    if (current || stopped) return current ?? undefined;
    current = sendDueReminders()
      .then(() => {}, (e) => console.error("[reminders] sending failed:", (e as Error).message))
      .finally(() => (current = null));
    return current;
  };
  current = syncAllDatabases()
    .catch((e) => console.error("[reminders] startup sync failed:", (e as Error).message))
    .finally(() => {
      current = null;
      void run();
    });
  timer = setInterval(run, TICK_MS);
  timer.unref();
}

/** Stop sending reminders, after the pass in progress: before the database pool closes. */
export async function stopReminders() {
  stopped = true;
  if (timer) clearInterval(timer);
  await current;
}
