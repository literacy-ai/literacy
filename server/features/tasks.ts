// Task databases: repeating due dates (shared/tasks.ts has the rules).
//
// - Marking a repeating task done, any way (the board, a cell, the row page, an agent), makes the
//   next one, a copy of the task as it is then (its content and sub-pages, with every checklist
//   unticked): every "rows" change event is checked. Making the next one takes the rule off the
//   done row in the same transaction, so it happens once, whichever path sees it first.
// - Opening that row again (Undo, or later) while the next one is still untouched takes the next
//   one back: it goes to the trash and the rule returns to the row (task_repeats links them).
import {
  descendants,
  getPage,
  lock,
  q,
  rowToPage,
  trashTree,
  tx,
  updatePage,
  type PageRow,
} from "../db.ts";
import { emit, onEmit } from "../events.ts";
import { refreshPages } from "../collab.ts";
import { uncheckDoc } from "../content.ts";
import { duplicateTree, getSchema } from "./databases.ts";
import { isTimeZone, stampReminders, wallClock } from "../../shared/reminders.ts";
import {
  activeTasks,
  cleanRepeat,
  doneValue,
  dueOf,
  isTaskDone,
  nextDueValue,
} from "../../shared/tasks.ts";
import type { DatabaseSchema, Page, PropValue } from "../../shared/types.ts";

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** The day it is for the person: in their time zone, else the date's, else UTC. */
async function todayFor(userId: string, due?: { tz?: unknown } | null): Promise<string> {
  const picked = await q.value<unknown>("SELECT data->>'timezone' FROM user_settings WHERE user_id = $1", [userId]);
  const tz = isTimeZone(picked) ? picked : isTimeZone(due?.tz) ? (due!.tz as string) : "UTC";
  return wallClock(Date.now(), tz).date;
}

/**
 * Make the next task of a repeating series once its row is done. Call inside a transaction with
 * the row locked. Takes the rule off the done row and returns the next row, or null (not done,
 * no rule, not a task database, or the series has ended: then only the rule is taken off).
 */
async function repeatRow(row: Page, schema: DatabaseSchema, userId: string, today: string): Promise<{ row: Page; next: Page | null } | null> {
  const t = activeTasks(schema);
  if (!t || row.isTemplate || row.deletedAt || !isTaskDone(row, schema)) return null;
  const due = dueOf(row, t);
  if (!due || !cleanRepeat(due.repeat)) return null;
  const nextDue = nextDueValue(due, today);
  const { repeat: _r, ...stays } = due;
  const updated = (await updatePage(row.id, { props: { ...row.props, [t.due]: stays as PropValue } }, userId))!;
  if (!nextDue) return { row: updated, next: null };
  const doneProp = schema.properties.find((p) => p.id === t.done);
  const props: Record<string, PropValue> = { ...row.props, [t.due]: nextDue as PropValue };
  const open = doneValue(doneProp, false);
  if (open === undefined) delete props[t.done];
  else props[t.done] = open;
  // The reminder stays whose it was (the done row's values are what it is compared with).
  stampReminders(props, row.props as Record<string, unknown>, userId);
  // A copy: same title, icon, content and sub-pages, placed right after the done row.
  const position = await q.value<number>(
    `SELECT CASE WHEN n.position IS NULL THEN $2 + 1 ELSE ($2 + n.position) / 2 END
     FROM (SELECT min(position) AS position FROM pages WHERE parent_id = $1 AND position > $2) n`,
    [row.parentId, row.position],
  );
  const next = await duplicateTree(row.id, row.databaseId!, userId, { props, position: position ?? undefined, isPrivate: false });
  // Its checklists start unticked (the done row keeps its own), its sub-pages' too.
  for (const id of [next.id, ...(await descendants(next.id))]) await uncheckDoc(id);
  await q.run(
    `INSERT INTO task_repeats (row_id, next_id, created_at) VALUES ($1, $2, $3)
     ON CONFLICT (row_id) DO UPDATE SET next_id = EXCLUDED.next_id, created_at = EXCLUDED.created_at`,
    [row.id, next.id, Date.now()],
  );
  return { row: updated, next };
}

/** Check repeating rows of a "rows" event: those now done get their next one. */
async function repeatDone(databaseId: string, rows: Page[]) {
  const candidates = rows.filter((r) => !r.deletedAt && !r.isTemplate && isObj(r.props) && JSON.stringify(r.props).includes('"repeat"'));
  if (!candidates.length) return;
  const schema = await getSchema(databaseId);
  const t = activeTasks(schema);
  if (!schema || !t) return;
  for (const r of candidates) {
    if (!isTaskDone(r, schema) || !cleanRepeat(dueOf(r, t)?.repeat)) continue;
    const userId = r.updatedBy ?? r.createdBy;
    if (!userId) continue;
    const today = await todayFor(userId, dueOf(r, t));
    const result = await tx(async () => {
      await lock("task-repeat", r.id);
      const raw = await q.maybe<PageRow>("SELECT * FROM pages WHERE id = $1 AND database_id = $2 FOR UPDATE", [r.id, databaseId]);
      if (!raw) return null;
      const fresh = await getSchema(databaseId);
      return fresh ? repeatRow(rowToPage(raw), fresh, userId, today) : null;
    });
    if (result) emit({ type: "rows", databaseId, rows: result.next ? [result.row, result.next] : [result.row] });
  }
}

/**
 * A row whose next one was made is open again. Call inside a transaction with the row locked.
 * If the next one is still as it was made (open, never edited, same database), it goes to the
 * trash and the rule comes back to the row, one more time to go if it counts down. Otherwise
 * both stay. Either way the link is gone. Returns what changed, or null.
 */
async function reopenRow(row: Page, schema: DatabaseSchema, userId: string): Promise<{ row: Page; next: Page; trashed: string[] } | null> {
  const t = activeTasks(schema);
  if (!t || row.deletedAt || isTaskDone(row, schema)) return null;
  const nextId = await q.value<string>("DELETE FROM task_repeats WHERE row_id = $1 RETURNING next_id", [row.id]);
  if (!nextId) return null;
  const raw = await q.maybe<PageRow>("SELECT * FROM pages WHERE id = $1 FOR UPDATE", [nextId]);
  const next = raw && rowToPage(raw);
  if (!next || next.deletedAt || next.databaseId !== row.databaseId || isTaskDone(next, schema)) return null;
  // Edited since it was made (a new date, notes, someone else's change): it is a task of its own now.
  if (next.updatedAt !== next.createdAt) return null;
  const rule = cleanRepeat(dueOf(next, t)?.repeat);
  const due = dueOf(row, t);
  let updated = row;
  if (rule && due && !cleanRepeat(due.repeat)) {
    const repeat = rule.left !== undefined ? { ...rule, left: rule.left + 1 } : rule;
    updated = (await updatePage(row.id, { props: { ...row.props, [t.due]: { ...due, repeat } as PropValue } }, userId))!;
  }
  const trashed = await trashTree(next.id, Date.now());
  return { row: updated, next: (await getPage(next.id))!, trashed };
}

/** Rows of a "rows" event that are open again and made a next one: take it back if untouched. */
async function reopenUndone(databaseId: string, rows: Page[]) {
  const open = rows.filter((r) => !r.deletedAt && !r.isTemplate);
  if (!open.length) return;
  const linked = await q.all<{ row_id: string }>("SELECT row_id FROM task_repeats WHERE row_id = ANY($1::text[])", [open.map((r) => r.id)]);
  if (!linked.length) return;
  const schema = await getSchema(databaseId);
  if (!schema || !activeTasks(schema)) return;
  for (const { row_id } of linked) {
    const r = open.find((x) => x.id === row_id)!;
    if (isTaskDone(r, schema)) continue;
    const userId = r.updatedBy ?? r.createdBy;
    if (!userId) continue;
    const result = await tx(async () => {
      await lock("task-repeat", r.id);
      const raw = await q.maybe<PageRow>("SELECT * FROM pages WHERE id = $1 AND database_id = $2 FOR UPDATE", [r.id, databaseId]);
      if (!raw) return null;
      const fresh = await getSchema(databaseId);
      return fresh ? reopenRow(rowToPage(raw), fresh, userId) : null;
    });
    if (!result) continue;
    await refreshPages(result.trashed);
    const workspaceId = (await getPage(databaseId))?.workspaceId;
    if (result.trashed.length > 1 && workspaceId) emit({ type: "tree", workspaceId });
    emit({ type: "rows", databaseId, rows: [result.row, result.next] });
  }
}

onEmit(async (msg) => {
  if (msg.type !== "rows") return;
  try {
    await repeatDone(msg.databaseId, msg.rows);
    await reopenUndone(msg.databaseId, msg.rows);
  } catch (e) {
    console.error("tasks: repeating failed", e);
  }
});
