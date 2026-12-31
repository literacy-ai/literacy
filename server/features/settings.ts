// Per-user settings that follow a person to every device and browser.
// Stored as one small JSON object per user; GET /api/settings reads
// it, PUT /api/settings changes the keys it names (null resets a key to its default).
import { Router } from "express";
import { json, q } from "../db.ts";
import { emit } from "../events.ts";
import type { NotificationKind, NotificationPrefs, UserSettings } from "../../shared/types.ts";
import { accountRoutes } from "./account.ts";
import { forgetUserViews } from "./pageViews.ts";

export const settingsRouter = Router();
// Account profile and photos. Security actions are separate from workspace settings.
accountRoutes(settingsRouter);

const NOTIFICATION_KINDS: NotificationKind[] = ["mentions", "comments", "assignments", "invites"];

/** The Settings > Notifications switch that covers each Inbox notification type. Other types always arrive. */
const KIND_OF_TYPE: Record<string, NotificationKind> = {
  mention: "mentions",
  comment_mention: "mentions",
  reply: "comments",
  comment: "comments",
  assigned: "assignments",
  shared: "invites",
};

function isTimeZone(v: unknown): v is string {
  if (typeof v !== "string" || !v || v.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: v });
    return true;
  } catch {
    return false;
  }
}

/**
 * The notifications their recipients want: those of a kind the recipient turned off in
 * Settings > Notifications are dropped. One query for any number.
 */
export async function withoutMuted<T extends { userId: string; type: string }>(list: T[]): Promise<T[]> {
  const ids = [...new Set(list.filter((n) => KIND_OF_TYPE[n.type]).map((n) => n.userId))];
  if (!ids.length) return list;
  const rows = await q.all<{ user_id: string; prefs: NotificationPrefs | null }>(
    `SELECT user_id, data->'notifications' AS prefs FROM user_settings
     WHERE user_id = ANY($1::text[]) AND jsonb_typeof(data->'notifications') = 'object'`,
    [ids],
  );
  if (!rows.length) return list;
  const prefs = new Map(rows.map((r) => [r.user_id, r.prefs ?? {}]));
  return list.filter((n) => {
    const kind = KIND_OF_TYPE[n.type];
    return !kind || prefs.get(n.userId)?.[kind] !== false;
  });
}

const SECTION_ID = /^[a-z][a-z0-9-]{0,31}$/;
const MAX_SECTIONS = 32;
const HIDEABLE = new Set(["favorites", "shared", "private", "workspace", "recents"]);

/** The user's settings ({} when they never changed any). */
export async function getUserSettings(userId: string): Promise<UserSettings> {
  const data = await q.value<unknown>("SELECT data FROM user_settings WHERE user_id = $1", [userId]);
  return data && typeof data === "object" && !Array.isArray(data) ? (data as UserSettings) : {};
}

type Patch = { [K in keyof UserSettings]-?: UserSettings[K] | null };

/** A checked patch, or an error message. Unknown keys are refused so typos don't pile up. */
function parsePatch(body: unknown): { patch: Partial<Patch> } | { error: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { error: "Send a JSON object of settings." };
  const patch: Partial<Patch> = {};
  for (const [key, value] of Object.entries(body)) {
    if (key === "sidebarSections" || key === "hiddenSidebarSections") {
      if (value === null) {
        patch[key] = null;
        continue;
      }
      const ok =
        Array.isArray(value) &&
        value.length <= MAX_SECTIONS &&
        value.every((v) => typeof v === "string" && (key === "sidebarSections" ? SECTION_ID.test(v) : HIDEABLE.has(v))) &&
        new Set(value).size === value.length;
      if (!ok) return { error: `${key} must be a list of distinct section ids.` };
      patch[key] = value as string[];
      continue;
    }
    if (key === "showPageViews") {
      if (value !== null && typeof value !== "boolean") return { error: "showPageViews must be true or false." };
      patch.showPageViews = value;
      continue;
    }
    if (key === "startWeekOnMonday") {
      if (value !== null && typeof value !== "boolean") return { error: "startWeekOnMonday must be true or false." };
      patch.startWeekOnMonday = value;
      continue;
    }
    if (key === "dateFormat") {
      if (value !== null && value !== "full" && value !== "mdy" && value !== "dmy" && value !== "ymd")
        return { error: "Choose a supported date format." };
      patch.dateFormat = value;
      continue;
    }
    if (key === "numberStyle") {
      if (value !== null && value !== "plain" && value !== "commas" && value !== "spaces")
        return { error: "Choose a supported number format." };
      patch.numberStyle = value;
      continue;
    }
    if (key === "timezone") {
      if (value !== null && !isTimeZone(value)) return { error: "timezone must be an IANA time zone, such as Europe/Paris." };
      patch.timezone = value as string | null;
      continue;
    }
    if (key === "startPage") {
      if (value !== null && value !== "last" && value !== "empty") return { error: 'startPage must be "last" or "empty".' };
      patch.startPage = value;
      continue;
    }
    if (key === "notifications") {
      if (value === null) {
        patch.notifications = null;
        continue;
      }
      const ok =
        !!value &&
        typeof value === "object" &&
        !Array.isArray(value) &&
        Object.entries(value).every(([k, v]) => (NOTIFICATION_KINDS as string[]).includes(k) && typeof v === "boolean");
      if (!ok) return { error: `notifications must be an object of ${NOTIFICATION_KINDS.join(", ")}: true or false.` };
      patch.notifications = value as NotificationPrefs;
      continue;
    }
    return { error: `Unknown setting: ${key}` };
  }
  return { patch };
}

/**
 * Apply a patch in one statement (keys set or removed inside the database), so two changes at
 * the same time, from two tabs, both stick.
 */
export async function updateUserSettings(userId: string, patch: Partial<Patch>): Promise<UserSettings> {
  const set: Record<string, unknown> = {};
  const drop: string[] = [];
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) drop.push(k);
    else set[k] = v;
  }
  const data = await q.value<UserSettings>(
    `INSERT INTO user_settings (user_id, data, updated_at) VALUES ($1, $2::jsonb - $3::text[], $4)
     ON CONFLICT (user_id) DO UPDATE SET data = (user_settings.data || $2::jsonb) - $3::text[], updated_at = EXCLUDED.updated_at
     RETURNING data`,
    [userId, json(set), drop, Date.now()],
  );
  return data ?? {};
}

settingsRouter.use("/settings", (req, res, next) => {
  if (req.authVia !== "session") return res.status(403).json({ error: "Manage account preferences in the browser." });
  next();
});

settingsRouter.get("/settings", async (req, res) => {
  res.json(await getUserSettings(req.user!.id));
});

settingsRouter.put("/settings", async (req, res) => {
  const parsed = parsePatch(req.body);
  if ("error" in parsed) return res.status(400).json({ error: parsed.error });
  const settings = await updateUserSettings(req.user!.id, parsed.patch);
  // Hidden views are not kept either.
  if (parsed.patch.showPageViews === false) await forgetUserViews(req.user!.id);
  // The user's other tabs and devices pick the change up at once.
  emit({ type: "settings", userId: req.user!.id });
  res.json(settings);
});
