// Personal access tokens and OAuth tokens for AI agents (MCP, REST, GPT Actions).
// Only SHA-256 hashes are stored (tokens are 240-bit random, so a fast hash is enough)
// and lookups go by hash, so no raw token is ever compared. Raw tokens are shown once.
// oauth_tokens.kind: access | refresh | used_refresh (a rotated refresh token, kept to spot reuse).
import { allowedOnServer, oidc } from "../../accessPolicy.ts";
import crypto from "node:crypto";
import { Router } from "express";
import { lock, newId, q, tx, workspaceRole } from "../../db.ts";
import type { User } from "../../../shared/types.ts";

// Tables: api_tokens, oauth_clients, oauth_tokens (server/migrations).

export const PAT_PREFIX = "lit_pat_";
export const ACCESS_PREFIX = "lit_oat_";
export const REFRESH_PREFIX = "lit_ort_";

export const ACCESS_TTL_MS = 60 * 60_000;
export const REFRESH_TTL_MS = 90 * 24 * 60 * 60_000;

export function hashToken(raw: string) {
  return crypto.createHash("sha256").update(raw).digest("hex");
}

export function randomToken(prefix: string) {
  return prefix + crypto.randomBytes(30).toString("base64url");
}

/** Bearer token from an Authorization header, or null. */
export function bearerFrom(header: string | undefined | null): string | null {
  if (!header) return null;
  const m = /^Bearer\s+(\S+)\s*$/i.exec(header);
  return m ? m[1] : null;
}

export type GrantedWorkspace = { id: string; name: string; role: string };

export type TokenAuth = {
  user: User;
  /** PAT id or OAuth client id. */
  clientId: string;
  /** Seconds since epoch. PATs do not expire; a far-future value is used. */
  expiresAt: number;
  scopes: string[];
  resource?: string;
} & ({ kind: "pat"; workspaceId: string; workspaces?: never } | { kind: "oauth"; workspaces: GrantedWorkspace[] });

/** Never fall back to the last active workspace, even after a partial revocation. */
export function workspaceForToken(auth: TokenAuth, requested: string | undefined, method: string) {
  if (auth.kind === "pat") return auth.workspaceId;
  // Keep single-workspace reads simple. OAuth writes always need a destination.
  if (!requested && auth.workspaces.length === 1 && (method === "GET" || method === "HEAD")) return auth.workspaces[0].id;
  return auth.workspaces.find((w) => w.id === requested)?.id;
}

/** Serialize personal token creation with membership removal. */
function lockAccess(userId: string, workspaceId: string) {
  return lock("agent-access", userId, workspaceId);
}

/** Account-wide consent, exchange, rotation and disconnect share one lock. */
export function lockAccountAccess(userId: string) {
  return lock("agent-account", userId);
}

/** Membership checks on each request remove OAuth access automatically. */
export async function revokePersonalTokens(userId: string, workspaceId: string) {
  await tx(async () => {
    await lockAccess(userId, workspaceId);
    await q.run("DELETE FROM api_tokens WHERE user_id = $1 AND workspace_id = $2", [userId, workspaceId]);
  });
}

// Writing last_used_at on every request would be wasteful; once a minute is enough.
const lastTouch = new Map<string, number>();
function shouldTouch(key: string) {
  const now = Date.now();
  if ((lastTouch.get(key) ?? 0) > now - 60_000) return false;
  if (lastTouch.size > 10_000) lastTouch.clear();
  lastTouch.set(key, now);
  return true;
}

/** Record that a token was used, now and then, without holding up the request. */
function touch(sql: string, key: string, id: string) {
  if (!shouldTouch(key)) return;
  q.run(sql, [Date.now(), id]).catch((e) => console.error("[tokens] last used update failed", (e as Error).message));
}

type TokenUser = { uid: string; email: string; name: string; avatar: string | null; color: string };
const userOf = (r: TokenUser): User => ({ id: r.uid, email: r.email, name: r.name, avatar: r.avatar, color: r.color });

// A token stops working in a workspace its user no longer belongs to, so the lookups below join the membership.

export async function verifyToken(raw: string): Promise<TokenAuth | null> {
  const kind = raw.startsWith(PAT_PREFIX) ? "pat" : raw.startsWith(ACCESS_PREFIX) ? "oauth" : null;
  return kind ? verifyTokenHash(kind, hashToken(raw)) : null;
}

/** Only for server-derived hashes, including authenticated download grants. */
export async function verifyTokenHash(kind: "pat" | "oauth", hash: string): Promise<TokenAuth | null> {
  const auth = await resolveToken(kind, hash);
  if (auth && !allowedOnServer(auth.user.email)) return null;
  return auth;
}

async function resolveToken(kind: "pat" | "oauth", hash: string): Promise<TokenAuth | null> {
  if (kind === "pat") {
    const r = await q.maybe<TokenUser & { id: string; workspace_id: string }>(
      `SELECT t.id, t.workspace_id, u.id AS uid, u.email, u.name, u.avatar, u.color
       FROM api_tokens t JOIN users u ON u.id = t.user_id
       JOIN workspace_members m ON m.workspace_id = t.workspace_id AND m.user_id = t.user_id
       WHERE t.token_hash = $1 AND u.oidc_issuer IS NOT DISTINCT FROM $2`,
      [hash, oidc?.issuer ?? null],
    );
    if (!r) return null;
    touch("UPDATE api_tokens SET last_used_at = $1 WHERE id = $2", hash, r.id);
    return {
      user: userOf(r),
      kind: "pat",
      clientId: `pat:${r.id}`,
      expiresAt: Math.floor(Date.now() / 1000) + 365 * 86400,
      scopes: [],
      workspaceId: r.workspace_id,
    };
  }
  if (kind === "oauth") {
    // Resolve the grant on every request, including nested REST calls. A
    // removed membership cannot be restored by rotating a refresh token.
    const rows = await q.all<TokenUser & {
      client_id: string; scopes: string; resource: string | null; expires_at: number;
      id: string; name_of_workspace: string; role: string;
    }>(
      `SELECT t.client_id, t.scopes, t.resource, t.expires_at,
              u.id AS uid, u.email, u.name, u.avatar, u.color, w.id, w.name AS name_of_workspace, m.role
       FROM oauth_tokens t JOIN users u ON u.id = t.user_id
       JOIN workspace_members m ON m.user_id = t.user_id
       JOIN workspaces w ON w.id = m.workspace_id
       WHERE t.token_hash = $1 AND t.kind = 'access' AND u.oidc_issuer IS NOT DISTINCT FROM $2
       ORDER BY m.created_at, w.id`,
      [hash, oidc?.issuer ?? null],
    );
    const r = rows[0];
    if (!r || r.expires_at < Date.now()) return null;
    const user = userOf(r);
    // Also on the grant's refresh token: access tokens last an hour and are deleted when they are
    // rotated or expire, so the refresh token is what keeps "last used" for Connected apps.
    touch(
      `UPDATE oauth_tokens SET last_used_at = $1
       WHERE token_hash = $2 OR (kind = 'refresh' AND grant_id = (SELECT grant_id FROM oauth_tokens WHERE token_hash = $2))`,
      hash,
      hash,
    );
    return {
      user,
      kind: "oauth",
      clientId: r.client_id,
      expiresAt: Math.floor(r.expires_at / 1000),
      scopes: r.scopes ? r.scopes.split(" ") : [],
      resource: r.resource ?? undefined,
      workspaces: rows.map(({ id, name_of_workspace, role }) => ({ id, name: name_of_workspace, role })),
    };
  }
  return null;
}

// ---- personal access tokens

/** Most personal tokens one person may have (all workspaces together). */
export const MAX_PERSONAL_TOKENS = 50;

/**
 * A new personal token, null when the user already has MAX_PERSONAL_TOKENS, or "not-member" when
 * they were removed from the workspace meanwhile. Token creations of one user take turns, so
 * requests at the same time cannot go past the limit.
 */
export async function createPersonalToken(userId: string, name: string, workspaceId: string) {
  const raw = randomToken(PAT_PREFIX);
  const row = {
    id: newId(),
    name: name.trim().slice(0, 100) || "Token",
    prefix: raw.slice(0, PAT_PREFIX.length + 6),
    createdAt: Date.now(),
    lastUsedAt: null as number | null,
  };
  return tx(async () => {
    await lock("tokens", userId);
    await lockAccess(userId, workspaceId);
    if (!(await workspaceRole(userId, workspaceId))) return "not-member" as const;
    const n = (await q.value<number>("SELECT COUNT(*) FROM api_tokens WHERE user_id = $1", [userId])) ?? 0;
    if (n >= MAX_PERSONAL_TOKENS) return null;
    await q.run(
      "INSERT INTO api_tokens (id, user_id, name, token_hash, prefix, created_at, workspace_id) VALUES ($1, $2, $3, $4, $5, $6, $7)",
      [row.id, userId, row.name, hashToken(raw), row.prefix, row.createdAt, workspaceId],
    );
    return { token: raw, ...row };
  });
}

/** The user's tokens for one workspace. */
export async function listPersonalTokens(userId: string, workspaceId: string) {
  const rows = await q.all<{ id: string; name: string; prefix: string; created_at: number; last_used_at: number | null }>(
    "SELECT id, name, prefix, created_at, last_used_at FROM api_tokens WHERE user_id = $1 AND workspace_id = $2 ORDER BY created_at DESC",
    [userId, workspaceId],
  );
  return rows.map((r) => ({ id: r.id, name: r.name, prefix: r.prefix, createdAt: r.created_at, lastUsedAt: r.last_used_at }));
}

// ---- OAuth grants (apps connected through claude.ai, ChatGPT, ...)

/** The name to show for a registered client (its stored registration info), or "Unknown app". */
function nameFromInfo(info: any): string {
  if (!info) return "Unknown app";
  try {
    return info.client_name || (info.redirect_uris?.[0] ? new URL(info.redirect_uris[0]).host : "Unnamed app");
  } catch {
    return "Unnamed app";
  }
}

export async function clientName(clientId: string): Promise<string> {
  return nameFromInfo(await q.value("SELECT info FROM oauth_clients WHERE client_id = $1", [clientId]));
}

/** OAuth connections belong to the account. */
export async function listConnectedApps(userId: string) {
  const rows = await q.all<{ client_id: string; connected_at: number; last_used_at: number | null; info: unknown }>(
    `SELECT t.client_id, t.connected_at, t.last_used_at, c.info
     FROM (
       SELECT client_id, MIN(created_at) AS connected_at, MAX(last_used_at) AS last_used_at
       FROM oauth_tokens WHERE user_id = $1 AND expires_at > $2 AND kind IN ('access', 'refresh')
       GROUP BY client_id
     ) t LEFT JOIN oauth_clients c ON c.client_id = t.client_id
     ORDER BY t.connected_at DESC`,
    [userId, Date.now()],
  );
  return rows.map((r) => ({ clientId: r.client_id, name: nameFromInfo(r.info), connectedAt: r.connected_at, lastUsedAt: r.last_used_at }));
}

// ---- routes (mounted with a cookie-session-only guard; a token can never mint or list tokens)

export type AgentLinks = { mcpUrl: string; openapiUrl: string; docsUrl: string | null; oauthEnabled: boolean };
let links: () => AgentLinks = () => ({ mcpUrl: "/mcp", openapiUrl: "/api/openapi.json", docsUrl: null, oauthEnabled: false });
export function setAgentLinks(fn: () => AgentLinks) {
  links = fn;
}

export const tokensRouter = Router();

// Personal tokens for this workspace and connected apps for the account.
tokensRouter.get("/", async (req, res) => {
  const u = req.user!;
  const [tokens, apps] = await Promise.all([listPersonalTokens(u.id, req.workspaceId!), listConnectedApps(u.id)]);
  res.json({ tokens, apps, ...links() });
});

tokensRouter.post("/", async (req, res) => {
  const name = typeof req.body?.name === "string" ? req.body.name : "";
  if (!name.trim()) return res.status(400).json({ error: "Give the token a name" });
  const created = await createPersonalToken(req.user!.id, name, req.workspaceId!);
  if (created === "not-member") return res.status(403).json({ error: "You are not a member of this workspace.", code: "workspace_access" });
  if (!created) return res.status(400).json({ error: "You have too many tokens. Revoke some first." });
  res.json(created);
});

// Disconnect an app: its tokens and its unused codes, so a refresh or an exchange at the same moment cannot bring it back.
tokensRouter.delete("/apps/:clientId", async (req, res) => {
  const args = [req.user!.id, req.params.clientId];
  await tx(async () => {
    await lockAccountAccess(req.user!.id);
    await q.run("DELETE FROM oauth_tokens WHERE user_id = $1 AND client_id = $2", args);
    await q.run("DELETE FROM oauth_codes WHERE user_id = $1 AND client_id = $2", args);
  });
  res.json({ ok: true });
});

tokensRouter.delete("/:id", async (req, res) => {
  const n = await q.run("DELETE FROM api_tokens WHERE id = $1 AND user_id = $2 AND workspace_id = $3", [req.params.id, req.user!.id, req.workspaceId!]);
  if (!n) return res.status(404).json({ error: "Token not found" });
  res.json({ ok: true });
});
