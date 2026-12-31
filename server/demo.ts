// The public demo (DEMO_MODE=true). One click signs a visitor in as a temporary guest with a
// private sandbox: an ordinary workspace they own, with the sample pages and three sample
// teammates. DEMO_HOURS later the session ends and the sandbox goes, with the guest and the
// teammates. Nothing else in the app depends on the demo: what it turns off are ordinary server
// settings (serverOptions.ts), and guest sign-in is a sign-in method (login.ts).
import { Router } from "express";
import { createSession, ensureRole, lockMembers, newId, q, tx, upsertUser } from "./db.ts";
import { seedWorkspace, type SampleTeam } from "./seed.ts";
import { endSession, SESSION_COOKIE, sessionCookieOptions, sessionIdFromCookieHeader } from "./auth.ts";
import { afterWorkspaceDeleted, deleteWorkspaceRows } from "./features/workspaces.ts";
import { disconnectUser } from "./events.ts";
import { closeUserConnections } from "./collab.ts";
import { WindowLimiter, clientIp } from "./features/agent/ratelimit.ts";
import { visitorKey } from "./features/publishConfig.ts";
import type { User } from "../shared/types.ts";

export const DEMO = process.env.DEMO_MODE === "true";

function positive(name: string, fallback: number): number {
  const value = process.env[name]?.trim();
  if (!value) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${name} must be a positive number.`);
  return n;
}

/** How long a sandbox lasts, from the click. */
const HOURS = DEMO ? positive("DEMO_HOURS", 12) : 0;
/** Sandboxes alive at once. More visitors are asked to come back in a few minutes. */
const MAX_SANDBOXES = DEMO ? positive("DEMO_MAX_SANDBOXES", 2000) : 0;
/** New sandboxes per client IP (IPv6: per /64 network) per hour. */
const PER_IP_HOUR = DEMO ? positive("DEMO_SANDBOXES_PER_IP_HOUR", 20) : 0;
/** A sandbox whose pages and their history grow past this is ended early. */
const MAX_SANDBOX_BYTES = DEMO ? positive("DEMO_MAX_SANDBOX_MB", 50) * 1024 * 1024 : 0;
/** No new sandboxes while the whole database is larger than this. */
const MAX_DATABASE_BYTES = DEMO ? positive("DEMO_MAX_DATABASE_MB", 5000) * 1024 * 1024 : 0;
/**
 * Sandboxes made at the same time. Making one holds a database connection while it seeds (and
 * briefly needs a second one), so a burst of visitors waits here instead of using up the pool.
 */
const AT_ONCE = 2;
/** Visitors who may wait for a sandbox; more are asked to come back. */
const MAX_WAITING = 200;
/** A reserved name (RFC 2606): these addresses can never belong to anyone. */
const DOMAIN = "demo.invalid";
const SESSION_MS = HOURS * 60 * 60 * 1000;

const ANIMALS = ["Otter", "Falcon", "Panda", "Lynx", "Koala", "Heron", "Fox", "Orca", "Ibex", "Puffin", "Gecko", "Bison"];
const TEAM: [keyof SampleTeam, string, string][] = [
  ["maya", "Maya Chen", "#0b6e99"],
  ["sam", "Sam Rivera", "#d9730d"],
  ["alex", "Alex Kim", "#0f7b6c"],
];
const guestEmail = (key: string) => `guest-${key}@${DOMAIN}`;
const teamEmail = (who: string, key: string) => `${who}-${key}@${DOMAIN}`;

/** For /auth/config: the sign-in page offers the demo, and the banner says how long it lasts. */
export function demoConfig() {
  return DEMO ? { demo: true, demoHours: HOURS } : { demo: false };
}

const limiter = new WindowLimiter(PER_IP_HOUR, 60 * 60_000);
const BUSY = "The demo is busy right now. Try again in a few minutes.";

let making = 0;
const waiting: (() => void)[] = [];
/** Run `make` when one of the AT_ONCE places is free, or answer null when too many already wait. */
async function inTurn<T>(make: () => Promise<T>): Promise<T | null> {
  if (making < AT_ONCE) making++;
  else if (waiting.length >= MAX_WAITING) return null;
  else await new Promise<void>((resolve) => waiting.push(resolve));
  try {
    return await make();
  } finally {
    // Hand the place straight to the next in line, so nobody can slip in between.
    const next = waiting.shift();
    if (next) next();
    else making--;
  }
}

/** Whether there is room for one more sandbox. */
async function room(): Promise<boolean> {
  const [live, bytes] = await Promise.all([
    q.value<number>("SELECT COUNT(*) FROM users WHERE email LIKE $1", [guestEmail("%")]),
    q.value<number>("SELECT pg_database_size(current_database())"),
  ]);
  return Number(live ?? 0) < MAX_SANDBOXES && Number(bytes ?? 0) < MAX_DATABASE_BYTES;
}

export const demoAuthRouter = Router();
demoAuthRouter.post("/demo", async (req, res) => {
  if (!DEMO) return res.status(404).end();
  if (limiter.hit(visitorKey(clientIp(req))).limited) return res.status(429).json({ error: "Too many demos from your network. Try again later." });
  const made = await inTurn(async () => ((await room()) ? makeSandbox(req.headers.cookie) : null));
  if (!made) return res.status(503).json({ error: BUSY });
  res.cookie(SESSION_COOKIE, made.sid, sessionCookieOptions(SESSION_MS));
  res.json({ user: made.user });
  // Each new sandbox also clears ended ones, besides the timer.
  void cleanUp();
});

/** A guest with a seeded workspace of their own, and the guest's new session. */
async function makeSandbox(cookie: string | undefined): Promise<{ user: User; sid: string }> {
  const key = newId();
  const old = sessionIdFromCookieHeader(cookie);
  // All or nothing: the sweep never sees a guest without a session, or a half-made sandbox.
  return tx(async () => {
    const animal = ANIMALS[Math.floor(Math.random() * ANIMALS.length)];
    // An ordinary first sign-in, which also makes the guest's own workspace.
    const user = await upsertUser(guestEmail(key), `Guest ${animal}`, null, { initialWorkspaceName: "Demo workspace" });
    const ws = await q.value<string>("SELECT last_workspace FROM users WHERE id = $1", [user.id]);
    if (!ws) throw new Error("The demo guest has no workspace");
    const team = {} as SampleTeam;
    for (const [who, name, color] of TEAM) {
      team[who] = await q.one<User>(
        `INSERT INTO users (id, email, name, avatar, color, created_at) VALUES ($1, $2, $3, NULL, $4, $5)
         RETURNING id, email, name, avatar, color`,
        [newId(), teamEmail(who, key), name, color, Date.now()],
      );
      await ensureRole(team[who].id, ws, "member");
    }
    await seedWorkspace(user.id, true, ws, team);
    await q.run("UPDATE workspaces SET seeded_at = $1 WHERE id = $2", [Date.now(), ws]);
    if (old) await endSession(old);
    return { user, sid: await createSession(user.id, SESSION_MS) };
  });
}

const DEMO_ACCOUNT = `%@${DOMAIN}`;
/** Sandboxes that failed to delete, left alone for a while so the rest still go. */
const failed = new Map<string, number>();

/** Delete one sandbox (in its own transaction): an ordinary workspace deletion. */
async function removeSandbox(ws: string) {
  const gone = await tx(async () => {
    await lockMembers(ws);
    // Still only demo accounts, none of them signed in (checked again under the lock).
    const still = await q.value(
      `SELECT 1 FROM workspaces w WHERE w.id = $1
       AND NOT EXISTS (SELECT 1 FROM workspace_members m JOIN users u ON u.id = m.user_id WHERE m.workspace_id = w.id AND u.email NOT LIKE $2)
       AND NOT EXISTS (SELECT 1 FROM workspace_members m JOIN sessions s ON s.user_id = m.user_id WHERE m.workspace_id = w.id AND s.expires_at >= $3)`,
      [ws, DEMO_ACCOUNT, Date.now()],
    );
    return still ? deleteWorkspaceRows(ws) : null;
  });
  if (gone) await afterWorkspaceDeleted(gone);
}

/**
 * Remove what ended sandboxes leave: every workspace whose people are all demo accounts and none
 * of them signed in (time up, signed out, or the guest left it), then demo accounts with no
 * session and no workspace (guests and sample teammates).
 */
async function sweep() {
  const now = Date.now();
  for (const [ws, until] of failed) if (until < now) failed.delete(ws);
  for (;;) {
    const spaces = await q.values<string>(
      `SELECT w.id FROM workspaces w
       WHERE EXISTS (SELECT 1 FROM workspace_members m WHERE m.workspace_id = w.id)
       AND NOT EXISTS (SELECT 1 FROM workspace_members m JOIN users u ON u.id = m.user_id WHERE m.workspace_id = w.id AND u.email NOT LIKE $1)
       AND NOT EXISTS (SELECT 1 FROM workspace_members m JOIN sessions s ON s.user_id = m.user_id WHERE m.workspace_id = w.id AND s.expires_at >= $2)
       AND NOT (w.id = ANY($3::text[]))
       ORDER BY w.created_at LIMIT 50`,
      [DEMO_ACCOUNT, Date.now(), [...failed.keys()]],
    );
    for (const ws of spaces) {
      try {
        await removeSandbox(ws);
      } catch (e) {
        failed.set(ws, Date.now() + 10 * 60_000);
        console.error(`[demo] could not delete sandbox ${ws}:`, (e as Error).message);
      }
    }
    if (spaces.length < 50) break;
  }
  const users = await q.values<string>(
    `DELETE FROM users u WHERE u.email LIKE $1
     AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.user_id = u.id AND s.expires_at >= $2)
     AND NOT EXISTS (SELECT 1 FROM workspace_members m WHERE m.user_id = u.id)
     RETURNING u.id`,
    [DEMO_ACCOUNT, Date.now()],
  );
  for (const id of users) {
    disconnectUser(id);
    closeUserConnections(id);
  }
}

/** End sandboxes that grew past MAX_SANDBOX_BYTES (pages and their history): the sweep then removes them. */
async function endOversized() {
  const ids = await q.values<string>(
    `WITH sizes AS (
       SELECT p.workspace_id AS ws, pg_column_size(d.state) AS bytes FROM docs d JOIN pages p ON p.id = d.page_id
       UNION ALL
       SELECT p.workspace_id, pg_column_size(s.state) FROM snapshots s JOIN pages p ON p.id = s.page_id
     )
     SELECT ws FROM sizes GROUP BY ws HAVING SUM(bytes) > $1`,
    [MAX_SANDBOX_BYTES],
  );
  for (const ws of ids) {
    await q.run(
      `DELETE FROM sessions s USING workspace_members m, users u
       WHERE m.workspace_id = $1 AND s.user_id = m.user_id AND u.id = m.user_id AND u.email LIKE $2`,
      [ws, DEMO_ACCOUNT],
    );
    console.warn(`[demo] ended sandbox ${ws}: larger than ${MAX_SANDBOX_BYTES / 1024 / 1024} MB`);
  }
}

let cleaning: Promise<void> | null = null;
function cleanUp(): Promise<void> {
  cleaning ??= sweep()
    .catch((e) => console.error("[demo] cleanup failed:", (e as Error).message))
    .finally(() => (cleaning = null));
  return cleaning;
}

/**
 * Check the setup, then remove ended sandboxes now and every minute, and oversized ones every
 * ten minutes.
 */
export async function startDemo() {
  if (!DEMO) return;
  // Settings that would put guests together, refuse them, or back up their data.
  for (const name of ["AUTO_JOIN_WORKSPACE", "ALLOWED_EMAILS", "LITERACY_BACKUP_PASSWORD"]) {
    if (process.env[name]?.trim()) throw new Error(`DEMO_MODE can't be used with ${name}. Leave it unset for the demo.`);
  }
  // The sweep deletes demo accounts only, but a demo belongs in a database of its own.
  if (await q.value("SELECT 1 FROM users WHERE email NOT LIKE $1 LIMIT 1", [DEMO_ACCOUNT])) {
    throw new Error("DEMO_MODE needs a database of its own: this one has regular accounts.");
  }
  await cleanUp();
  setInterval(cleanUp, 60_000).unref();
  const sizes = () => endOversized().then(cleanUp).catch((e) => console.error("[demo] size check failed:", (e as Error).message));
  setInterval(sizes, 10 * 60_000).unref();
  console.log(`[demo] Public demo: each sandbox lasts ${HOURS} hours, at most ${MAX_SANDBOXES} at once`);
}
