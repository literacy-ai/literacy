// What this server allows, beyond who may sign in (accessPolicy.ts). Each is an environment
// variable. DEMO_MODE=true (a public demo, see demo.ts) only changes their defaults, here.
import type { Request, Response, NextFunction } from "express";
import { q } from "./pg.ts";

const demo = process.env.DEMO_MODE === "true";

function flag(name: string, fallback: boolean): boolean {
  const value = process.env[name]?.trim();
  if (!value) return fallback;
  if (value === "true" || value === "false") return value === "true";
  throw new Error(`${name} must be true or false.`);
}

/** A whole number; 0 means no limit. */
function limit(name: string, fallback: number): number {
  const value = process.env[name]?.trim();
  if (!value) return fallback;
  if (!/^\d+$/.test(value)) throw new Error(`${name} must be a whole number (0 for no limit).`);
  return Number(value);
}

export const options = {
  /** Members may publish pages to the web (owners can still turn it off per workspace). */
  publishing: flag("PUBLISHING", !demo),
  /** File uploads, imports and avatars. */
  uploads: flag("UPLOADS", !demo),
  /** Inviting people into a workspace or onto a page. Off: only people already in the workspace. */
  invites: flag("INVITES", !demo),
  /** Workspaces one person may own. */
  workspacesPerUser: limit("MAX_WORKSPACES_PER_USER", demo ? 1 : 50),
  /** Pages (including database rows) in one workspace. */
  pagesPerWorkspace: limit("MAX_PAGES_PER_WORKSPACE", demo ? 100 : 0),
};

export const UPLOADS_OFF = "Uploads and imports are turned off on this server.";
export const INVITES_OFF = "Invitations are turned off on this server.";
export const WORKSPACE_FULL = "This workspace has reached its page limit.";

/** Whether `adding` more pages fit in the workspace. */
export async function pagesFit(workspaceId: string, adding = 1): Promise<boolean> {
  if (!options.pagesPerWorkspace) return true;
  const n = (await q.value<number>("SELECT COUNT(*) FROM pages WHERE workspace_id = $1", [workspaceId])) ?? 0;
  return n + adding <= options.pagesPerWorkspace;
}

/** Refuses uploads and imports when they are off, for every /api route. (insertPage enforces the page limit.) */
export function optionGuards(req: Request, res: Response, next: NextFunction) {
  if (options.uploads || req.method !== "POST") return next();
  // Match Express routing, including mixed case and a trailing slash.
  const path = req.path.toLowerCase().replace(/\/$/, "");
  if (path === "/uploads" || path.startsWith("/import")) return res.status(403).json({ error: UPLOADS_OFF });
  next();
}
