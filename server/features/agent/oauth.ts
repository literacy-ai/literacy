// OAuth 2.1 authorization server for MCP clients (claude.ai and ChatGPT custom
// connectors, Claude Code, ...): dynamic client registration, authorization code
// with PKCE (S256), refresh token rotation, revocation, and RFC 8414 / RFC 9728
// metadata. The consent step uses the normal Literacy sign-in cookie.
import express, { Router, type NextFunction, type Request, type Response } from "express";
import crypto from "node:crypto";
import type { OAuthServerProvider, AuthorizationParams } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { OAuthRegisteredClientsStore } from "@modelcontextprotocol/sdk/server/auth/clients.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { OAuthClientInformationFull, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { authorizationHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/authorize.js";
import { tokenHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/token.js";
import { clientRegistrationHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/register.js";
import { revocationHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/revoke.js";
import { metadataHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/metadata.js";
import {
  InvalidClientMetadataError,
  InvalidGrantError,
  InvalidTargetError,
  InvalidTokenError,
  TemporarilyUnavailableError,
} from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { atomic, json, lock, newId, q, tx } from "../../db.ts";
import { allowedOnServer, login, oidc } from "../../accessPolicy.ts";
import { allowedOrigin } from "../../origin.ts";
import { autoLogin, devLoginEnabled, sessionIdFromCookieHeader, userFromCookieHeader } from "../../auth.ts";
import {
  ACCESS_PREFIX,
  ACCESS_TTL_MS,
  REFRESH_PREFIX,
  REFRESH_TTL_MS,
  clientName,
  hashToken,
  lockAccountAccess,
  randomToken,
  verifyToken,
} from "./tokens.ts";
import { PUBLIC_URL } from "./internal.ts";
import { PUBLIC_ORIGIN, sameSecret } from "./common.ts";

export const MCP_URL = `${PUBLIC_URL}/mcp`;
export const RESOURCE_METADATA_URL = `${PUBLIC_URL}/.well-known/oauth-protected-resource/mcp`;

// Pending consent requests (oauth_requests) and authorization codes (oauth_codes) live in the
// database, so a restart mid sign-in is harmless and any server can finish what another started.

const REQUEST_TTL_MS = 15 * 60_000;
const CODE_TTL_MS = 10 * 60_000;
const MAX_PENDING = 20_000;

/** No granular scopes: a grant acts as the user with full access. Requested scopes are not echoed back as granted. */
export const SUPPORTED_SCOPES: string[] = [];

// ---------------------------------------------------------------------------
// Clients (dynamic registration). Client secrets are stored as SHA-256 hashes.

const MAX_CLIENTS = 5000;
const MAX_REDIRECT_URIS = 10;
const MAX_URI_LENGTH = 2000;
const MAX_METADATA_BYTES = 16 * 1024;
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
const BAD_SCHEMES = new Set(["javascript:", "data:", "vbscript:", "file:", "about:", "blob:", "filesystem:", "ftp:", "ws:", "wss:"]);
const AUTH_METHODS = new Set(["none", "client_secret_post", "client_secret_basic"]);

type StoredClient = OAuthClientInformationFull & { client_secret_hash?: string };

async function storedClient(clientId: string): Promise<StoredClient | undefined> {
  if (typeof clientId !== "string" || clientId.length > 200) return undefined;
  const info = await q.value<StoredClient>("SELECT info FROM oauth_clients WHERE client_id = $1", [clientId]);
  return info && typeof info === "object" ? info : undefined;
}

/** Hash of the client's secret, or null for a public client. */
function secretHashOf(c: StoredClient): string | null {
  return c.client_secret_hash || null;
}

function validateRedirectUri(raw: unknown) {
  if (typeof raw !== "string" || !raw || raw.length > MAX_URI_LENGTH) throw new InvalidClientMetadataError("Each redirect_uri must be a URL of at most 2000 characters");
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new InvalidClientMetadataError("redirect_uri must be an absolute URL");
  }
  if (u.hash) throw new InvalidClientMetadataError("redirect_uri must not have a fragment");
  if (BAD_SCHEMES.has(u.protocol)) throw new InvalidClientMetadataError(`redirect_uri scheme ${u.protocol} is not allowed`);
  if (u.protocol === "http:" && !LOOPBACK.has(u.hostname)) throw new InvalidClientMetadataError("redirect_uri must use https (http only for localhost)");
  if (u.username || u.password) throw new InvalidClientMetadataError("redirect_uri must not contain credentials");
}

function validateClientMetadata(c: OAuthClientInformationFull) {
  if (Buffer.byteLength(JSON.stringify(c)) > MAX_METADATA_BYTES) throw new InvalidClientMetadataError("Client metadata is too large");
  if (!Array.isArray(c.redirect_uris) || !c.redirect_uris.length) throw new InvalidClientMetadataError("redirect_uris is required");
  if (c.redirect_uris.length > MAX_REDIRECT_URIS) throw new InvalidClientMetadataError(`At most ${MAX_REDIRECT_URIS} redirect_uris`);
  for (const u of c.redirect_uris) validateRedirectUri(u);
  if (c.client_name !== undefined && (typeof c.client_name !== "string" || c.client_name.length > 100)) {
    throw new InvalidClientMetadataError("client_name must be at most 100 characters");
  }
  if (c.token_endpoint_auth_method && !AUTH_METHODS.has(c.token_endpoint_auth_method)) {
    throw new InvalidClientMetadataError("token_endpoint_auth_method must be none, client_secret_post or client_secret_basic");
  }
}

const clientsStore: OAuthRegisteredClientsStore = {
  async getClient(clientId) {
    const c = await storedClient(clientId);
    if (!c) return undefined;
    // The secret was already checked (timing-safe, against its hash) by checkClientSecret.
    const { client_secret_hash: _h, ...rest } = c;
    return rest as OAuthClientInformationFull;
  },
  async registerClient(client) {
    const full = client as OAuthClientInformationFull;
    validateClientMetadata(full);
    if (full.client_name) full.client_name = full.client_name.replace(/[\u0000-\u001f\u007f]/g, "").trim();
    const { client_secret, ...rest } = full;
    const stored: StoredClient = { ...rest, ...(client_secret ? { client_secret_hash: hashToken(client_secret) } : {}) };
    // Registrations take turns, so the count, the cleanup and the insert see one another.
    await tx(async () => {
      await lock("oauth-clients");
      const n = (await q.value<number>("SELECT COUNT(*) FROM oauth_clients")) ?? 0;
      if (n >= MAX_CLIENTS) {
        // Registration is open to anyone, so drop the oldest clients that never got a token and
        // aren't in the middle of getting one (a sign-in or code still waiting).
        await q.run(
          `DELETE FROM oauth_clients WHERE client_id IN (SELECT c.client_id FROM oauth_clients c
           WHERE NOT EXISTS (SELECT 1 FROM oauth_tokens t WHERE t.client_id = c.client_id)
             AND NOT EXISTS (SELECT 1 FROM oauth_requests r WHERE r.client_id = c.client_id AND r.expires_at >= $1)
             AND NOT EXISTS (SELECT 1 FROM oauth_codes o WHERE o.client_id = c.client_id AND o.expires_at >= $1)
           ORDER BY c.created_at LIMIT 500)`,
          [Date.now()],
        );
        const left = (await q.value<number>("SELECT COUNT(*) FROM oauth_clients")) ?? 0;
        if (left >= MAX_CLIENTS) throw new TemporarilyUnavailableError("Too many registered clients. Try again later.");
      }
      await q.run("INSERT INTO oauth_clients (client_id, info, created_at) VALUES ($1, $2, $3)", [full.client_id, json(stored), Date.now()]);
    });
    return full; // the plain secret goes back to the client once, in the registration response
  },
};

/** Confidential clients must send their secret (post or basic). Compared as hashes, in constant time. */
async function checkClientSecret(req: Request, res: Response, next: NextFunction) {
  const id = req.body?.client_id;
  const c = typeof id === "string" ? await storedClient(id) : undefined;
  if (!c) return next(); // unknown or missing client_id: the SDK answers invalid_client / invalid_request
  const want = secretHashOf(c);
  if (!want) return next(); // public client
  const got = req.body?.client_secret;
  const ok = typeof got === "string" && got.length > 0 && got.length <= 512 && sameSecret(hashToken(got), want);
  const expired = !!c.client_secret_expires_at && c.client_secret_expires_at < Math.floor(Date.now() / 1000);
  if (ok && !expired) return next();
  res.setHeader("Cache-Control", "no-store");
  if (/^Basic\s/i.test(req.headers.authorization ?? "")) res.setHeader("WWW-Authenticate", 'Basic realm="literacy"');
  res.status(401).json({ error: "invalid_client", error_description: "Invalid client credentials" });
}

// ---------------------------------------------------------------------------
// Pending consent requests and authorization codes (short TTL)

type PendingParams = { state?: string; scopes: string[]; redirectUri: string; codeChallenge: string; resource?: string };
type Pending = PendingParams & { id: string; clientId: string; secret: string; expires: number };

/** Drop expired consent requests, codes and tokens. */
async function sweep() {
  const now = Date.now();
  await q.run("DELETE FROM oauth_requests WHERE expires_at < $1", [now]);
  await q.run("DELETE FROM oauth_codes WHERE expires_at < $1", [now]);
  await q.run("DELETE FROM oauth_tokens WHERE expires_at < $1", [now]);
}
// Hold one connection through cleanup so shutdown can drain the whole sweep.
const sweepLater = () => void tx(sweep).catch((e) => console.error("[oauth] sweep failed", (e as Error).message));
sweepLater();
setInterval(sweepLater, 10 * 60_000).unref();

async function getPending(id: unknown): Promise<Pending | null> {
  if (typeof id !== "string" || !id || id.length > 100) return null;
  const r = await q.maybe<{ id: string; client_id: string; params: PendingParams; secret: string; expires_at: number }>(
    "SELECT id, client_id, params, secret, expires_at FROM oauth_requests WHERE id = $1",
    [id],
  );
  if (!r || r.expires_at < Date.now()) return null;
  return { ...r.params, id: r.id, clientId: r.client_id, secret: r.secret, expires: r.expires_at };
}

/** Consent form token: bound to this request and to the browser session that saw the page. */
function consentToken(p: Pending, sessionId: string) {
  return crypto.createHmac("sha256", p.secret).update(`oauth-consent:${sessionId}`).digest("base64url");
}

type Grant = { grant_id: string; user_id: string };

/**
 * Revoke everything issued under a grant (a replayed code or refresh token, or a revoked refresh
 * token). Under the account lock, so a rotation at the same moment cannot add tokens it misses.
 */
async function revokeGrant(g: Grant) {
  await atomic(async () => {
    await lockAccountAccess(g.user_id);
    await q.run("DELETE FROM oauth_tokens WHERE grant_id = $1", [g.grant_id]);
  });
}

type CodeRow = Grant & {
  code_hash: string;
  client_id: string;
  redirect_uri: string;
  code_challenge: string;
  scopes: string;
  resource: string | null;
  expires_at: number;
  used_at: number | null;
};

/** A live, unused code for this client. A replayed code revokes the tokens it already produced. */
async function liveCode(clientId: string, code: string): Promise<CodeRow> {
  const r = await q.maybe<CodeRow>("SELECT * FROM oauth_codes WHERE code_hash = $1", [hashToken(String(code))]);
  if (!r || r.client_id !== clientId || r.expires_at < Date.now()) throw new InvalidGrantError("Invalid or expired authorization code");
  if (r.used_at) {
    await revokeGrant(r);
    throw new InvalidGrantError("Invalid or expired authorization code");
  }
  return r;
}

/** Resource indicators (RFC 8707) must point at this server. */
function checkResource(resource: URL | string | undefined | null) {
  if (!resource) return;
  let u: URL;
  try {
    u = new URL(String(resource));
  } catch {
    throw new InvalidTargetError("Invalid resource");
  }
  if (u.origin !== PUBLIC_ORIGIN) throw new InvalidTargetError(`This server only issues tokens for ${MCP_URL}`);
}

const grantedScopes = (requested: string[] | undefined) => (requested ?? []).filter((s) => SUPPORTED_SCOPES.includes(s));

/** Keep the original grant and connection time across token rotations. */
async function issueTokens(
  grant: Grant & { client_id: string; scopes: string; resource: string | null },
  grantedAt = Date.now(),
): Promise<OAuthTokens> {
  const { user_id: userId, grant_id: grantId, client_id: clientId, scopes: scope, resource } = grant;
  const user = await q.maybe<{ email: string }>(
    "SELECT email FROM users WHERE id = $1 AND oidc_issuer IS NOT DISTINCT FROM $2", [userId, oidc?.issuer ?? null],
  );
  if (!user || !allowedOnServer(user.email) || !(await hasWorkspace(userId))) {
    throw new InvalidGrantError("Access to Literacy has ended");
  }
  const now = Date.now();
  const accessEnd = now + ACCESS_TTL_MS;
  const refreshEnd = now + REFRESH_TTL_MS;
  const access = randomToken(ACCESS_PREFIX);
  const refresh = randomToken(REFRESH_PREFIX);
  await q.run(
    `INSERT INTO oauth_tokens (token_hash, kind, grant_id, client_id, user_id, scopes, resource, expires_at, created_at, last_used_at)
     VALUES ($1, 'access', $3, $4, $5, $6, $7, $8, $10, $11), ($2, 'refresh', $3, $4, $5, $6, $7, $9, $10, $11)`,
    [hashToken(access), hashToken(refresh), grantId, clientId, userId, scope, resource ?? null, accessEnd, refreshEnd, grantedAt, now],
  );
  return {
    access_token: access,
    token_type: "Bearer",
    expires_in: Math.floor((accessEnd - now) / 1000),
    refresh_token: refresh,
    ...(scope ? { scope } : {}),
  };
}

export const oauthProvider: OAuthServerProvider = {
  get clientsStore() {
    return clientsStore;
  },

  async authorize(client, params: AuthorizationParams, res) {
    checkResource(params.resource);
    const n = (await q.value<number>("SELECT COUNT(*) FROM oauth_requests")) ?? 0;
    if (n >= MAX_PENDING) {
      sweepLater();
      throw new TemporarilyUnavailableError("Too many sign-ins in progress. Try again in a few minutes.");
    }
    const id = crypto.randomBytes(18).toString("base64url");
    const stored: PendingParams = {
      state: params.state,
      scopes: grantedScopes(params.scopes),
      redirectUri: params.redirectUri,
      codeChallenge: params.codeChallenge,
      resource: params.resource?.href,
    };
    await q.run("INSERT INTO oauth_requests (id, client_id, params, secret, expires_at) VALUES ($1, $2, $3, $4, $5)", [
      id,
      client.client_id,
      json(stored),
      crypto.randomBytes(32).toString("base64url"),
      Date.now() + REQUEST_TTL_MS,
    ]);
    res.redirect(302, `/oauth/consent?request=${id}`);
  },

  async challengeForAuthorizationCode(client, code) {
    return (await liveCode(client.client_id, code)).code_challenge;
  },

  async exchangeAuthorizationCode(client, code, _verifier, redirectUri, resource) {
    // liveCode revokes the grant when a used code comes back; that must not sit inside a rolled-back transaction.
    const c = await liveCode(client.client_id, code);
    if (redirectUri !== undefined && redirectUri !== c.redirect_uri) throw new InvalidGrantError("redirect_uri does not match");
    if (resource && c.resource && new URL(c.resource).href !== resource.href) throw new InvalidGrantError("resource does not match");
    const tokens = await tx(async () => {
      // Disconnect either deletes this code first or sees the newly issued tokens.
      await lockAccountAccess(c.user_id);
      // Single use: only one exchange can flip used_at. A second one at the same time waits for the
      // first, then finds used_at set: a replay, so it ends the grant (committed, not rolled back).
      const used = await q.maybe(
        "UPDATE oauth_codes SET used_at = $1 WHERE code_hash = $2 AND used_at IS NULL AND expires_at >= $1 RETURNING code_hash",
        [Date.now(), c.code_hash],
      );
      if (!used) {
        await revokeGrant(c);
        return null;
      }
      return issueTokens(c);
    });
    if (!tokens) throw new InvalidGrantError("Invalid or expired authorization code");
    return tokens;
  },

  async exchangeRefreshToken(client, refreshToken, _scopes, resource) {
    const hash = hashToken(String(refreshToken));
    const r = await q.maybe<Grant & {
      kind: string;
      client_id: string;
      scopes: string;
      resource: string | null;
      expires_at: number;
      created_at: number;
    }>(
      "SELECT kind, grant_id, client_id, user_id, scopes, resource, expires_at, created_at FROM oauth_tokens WHERE token_hash = $1 AND kind IN ('refresh', 'used_refresh')",
      [hash],
    );
    if (!r || r.client_id !== client.client_id || r.expires_at < Date.now()) throw new InvalidGrantError("Invalid or expired refresh token");
    if (r.kind === "used_refresh") {
      // A rotated refresh token came back: it may have been stolen. End the whole grant.
      await revokeGrant(r);
      throw new InvalidGrantError("Invalid or expired refresh token");
    }
    if (resource && r.resource && new URL(r.resource).href !== resource.href) throw new InvalidGrantError("resource does not match");
    const tokens = await tx(async () => {
      // Serialize rotation with account disconnects and revocation.
      await lockAccountAccess(r.user_id);
      // Rotation: the old refresh token is kept as "used" (to spot reuse); the grant's older access tokens stop working.
      // Single use: of two rotations at the same time, the second waits for the first and then finds the
      // token used (a replay, so it ends the grant) or gone (revoked meanwhile).
      const used = await q.maybe("UPDATE oauth_tokens SET kind = 'used_refresh' WHERE token_hash = $1 AND kind = 'refresh' RETURNING token_hash", [hash]);
      if (!used) {
        await revokeGrant(r);
        return null;
      }
      await q.run("DELETE FROM oauth_tokens WHERE grant_id = $1 AND kind = 'access'", [r.grant_id]);
      return issueTokens(r, r.created_at);
    });
    if (!tokens) throw new InvalidGrantError("Invalid or expired refresh token");
    return tokens;
  },

  async verifyAccessToken(token): Promise<AuthInfo> {
    const auth = await verifyToken(token);
    if (!auth) throw new InvalidTokenError("Invalid or expired token");
    let resource: URL | undefined;
    if (auth.resource) {
      try {
        resource = new URL(auth.resource);
      } catch {}
      if (!resource || resource.origin !== PUBLIC_ORIGIN) throw new InvalidTokenError("Token was not issued for this server");
    }
    return {
      token,
      clientId: auth.clientId,
      scopes: auth.scopes,
      expiresAt: auth.expiresAt,
      ...(resource ? { resource } : {}),
      extra: { userId: auth.user.id, kind: auth.kind, workspaces: auth.workspaces },
    };
  },

  async revokeToken(client, request) {
    const hash = hashToken(String(request.token));
    const r = await q.maybe<Grant & { kind: string; client_id: string }>(
      "SELECT kind, grant_id, client_id, user_id FROM oauth_tokens WHERE token_hash = $1",
      [hash],
    );
    if (!r || r.client_id !== client.client_id) return;
    if (r.kind === "access") await q.run("DELETE FROM oauth_tokens WHERE token_hash = $1", [hash]);
    else await revokeGrant(r);
  },
};

// ---------------------------------------------------------------------------
// Metadata

export const authServerMetadata = {
  issuer: PUBLIC_URL,
  authorization_endpoint: `${PUBLIC_URL}/oauth/authorize`,
  token_endpoint: `${PUBLIC_URL}/oauth/token`,
  registration_endpoint: `${PUBLIC_URL}/oauth/register`,
  revocation_endpoint: `${PUBLIC_URL}/oauth/revoke`,
  response_types_supported: ["code"],
  grant_types_supported: ["authorization_code", "refresh_token"],
  code_challenge_methods_supported: ["S256"],
  token_endpoint_auth_methods_supported: ["client_secret_post", "client_secret_basic", "none"],
  revocation_endpoint_auth_methods_supported: ["client_secret_post", "client_secret_basic", "none"],
  service_documentation: `${PUBLIC_URL}/docs/agents.md`,
};

const protectedResourceMetadata = {
  resource: MCP_URL,
  authorization_servers: [PUBLIC_URL],
  bearer_methods_supported: ["header"],
  resource_name: "Literacy",
  resource_documentation: `${PUBLIC_URL}/docs/agents.md`,
};

/** claude.ai and ChatGPT only connect to HTTPS servers; localhost works for local clients. */
export const oauthReachable = (() => {
  try {
    const u = new URL(PUBLIC_URL);
    return u.protocol === "https:" || ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  } catch {
    return false;
  }
})();

// ---------------------------------------------------------------------------
// Routes

/** Accept client_secret_basic too: copy Basic credentials into the form body the SDK reads. */
function basicToBody(req: Request, _res: Response, next: NextFunction) {
  const m = /^Basic\s+(\S+)\s*$/i.exec(req.headers.authorization ?? "");
  if (m) {
    const decoded = Buffer.from(m[1], "base64").toString("utf8");
    const i = decoded.indexOf(":");
    const dec = (s: string) => {
      try {
        return decodeURIComponent(s.replace(/\+/g, " "));
      } catch {
        return s;
      }
    };
    if (i > 0) {
      req.body ??= {};
      if (!req.body.client_id) req.body.client_id = dec(decoded.slice(0, i));
      if (!req.body.client_secret) req.body.client_secret = dec(decoded.slice(i + 1));
    }
  }
  next();
}

export const oauthRouter = Router();
// The SDK's limiters key on req.ip, which is the real client behind a proxy when TRUST_PROXY is set.
const limit = (max: number) => ({ windowMs: 15 * 60_000, max });

oauthRouter.use("/.well-known/oauth-authorization-server", metadataHandler(authServerMetadata as any));
oauthRouter.use("/.well-known/oauth-protected-resource/mcp", metadataHandler(protectedResourceMetadata as any));
oauthRouter.use("/.well-known/oauth-protected-resource", metadataHandler(protectedResourceMetadata as any));
oauthRouter.use("/oauth/authorize", authorizationHandler({ provider: oauthProvider, rateLimit: limit(300) }));
oauthRouter.use("/oauth/token", express.urlencoded({ extended: false }), basicToBody, checkClientSecret, tokenHandler({ provider: oauthProvider, rateLimit: limit(600) }));
oauthRouter.use("/oauth/register", clientRegistrationHandler({ clientsStore, clientSecretExpirySeconds: 0, rateLimit: limit(60) }));
oauthRouter.use("/oauth/revoke", express.urlencoded({ extended: false }), basicToBody, checkClientSecret, revocationHandler({ provider: oauthProvider, rateLimit: limit(300) }));

// ---- consent page

const esc = (s: unknown) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

function page(res: Response, title: string, body: string, status = 200) {
  res.status(status);
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'",
  );
  // same-origin (not no-referrer) so the consent form's POST carries a real Origin header.
  res.setHeader("Referrer-Policy", "same-origin");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.send(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · Literacy</title>
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<style>
:root{color-scheme:light dark;--bg:#fff;--card:#fff;--text:rgb(55,53,47);--muted:rgba(55,53,47,.65);--border:rgba(55,53,47,.16);--blue:#2383e2;--input:rgba(242,241,238,.6)}
@media (prefers-color-scheme:dark){:root{--bg:#191919;--card:#252525;--text:rgba(255,255,255,.81);--muted:rgba(255,255,255,.46);--border:rgba(255,255,255,.14);--input:rgba(255,255,255,.055)}}
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:var(--bg);color:var(--text);
font:14px/1.5 ui-sans-serif,-apple-system,BlinkMacSystemFont,"Segoe UI",Helvetica,Arial,sans-serif;-webkit-font-smoothing:antialiased}
.card{width:min(420px,calc(100% - 32px));padding:32px;border:1px solid var(--border);border-radius:12px;background:var(--card)}
h1{font-size:20px;margin:0 0 4px;font-weight:600}.muted{color:var(--muted)}.small{font-size:12px}
ul{padding-left:18px;margin:12px 0}li{margin:4px 0}.who{margin:16px 0;padding:10px 12px;border-radius:8px;background:var(--input)}
.row{display:flex;gap:8px;margin-top:20px}button,.btn{flex:1;height:36px;border-radius:6px;border:1px solid var(--border);background:none;color:inherit;font:inherit;font-weight:500;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;text-decoration:none}
.primary{background:var(--blue);border-color:var(--blue);color:#fff}input{width:100%;height:36px;padding:4px 10px;border-radius:6px;border:1px solid var(--border);background:var(--input);color:inherit;font:inherit;margin-top:12px}
code{font-size:12px;word-break:break-all}
.logo{display:block;width:40px;height:40px;margin:0 0 16px}
@media (max-width:480px){body{align-items:flex-start;padding:24px 0}.card{width:calc(100% - 24px);padding:24px 20px}button,.btn{height:44px}input{height:44px;font-size:16px}}
</style></head><body><main class="card"><img class="logo" src="/favicon.svg" alt="Literacy">${body}</main></body></html>`);
}

function signInPage(res: Response, nextPath: string, appName: string) {
  const opts: string[] = [];
  if (oidc) opts.push(`<a class="btn primary" href="/auth/oidc?next=${encodeURIComponent(nextPath)}">Continue with ${esc(oidc.display.label)}</a>`);
  if (autoLogin)
    opts.push(`<div class="row"><button class="primary" id="local">Continue to Literacy</button></div>
<script>document.getElementById('local').addEventListener('click',async()=>{const r=await fetch('/auth/local',{method:'POST'});if(r.ok)location.reload();else alert('Could not open the local workspace');});</script>`);
  if (devLoginEnabled)
    opts.push(`<form id="dev"><input name="name" placeholder="Your name" autocomplete="name" required><div class="row"><button class="primary">Sign in</button></div></form>
<script>document.getElementById('dev').addEventListener('submit',async e=>{e.preventDefault();const name=e.target.name.value;
const r=await fetch('/auth/dev',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({name})});if(r.ok)location.reload();else alert('Sign-in failed');});</script>`);
  if (login.guestSignIn)
    opts.push(`<div class="row"><button class="primary" id="demo">Try the demo as a guest</button></div>
<script>document.getElementById('demo').addEventListener('click',async()=>{const r=await fetch('/auth/demo',{method:'POST'});if(r.ok)location.reload();else alert('Sign-in failed');});</script>`);
  page(
    res,
    "Sign in",
    `<h1>Sign in to Literacy</h1><p class="muted">${esc(appName)} wants to connect to your Literacy workspace. Sign in first.</p>
${opts.join("") || `<p>No sign-in method is configured on this server.</p>`}`,
  );
}

const expired = (res: Response) =>
  page(res, "Link expired", `<h1>This link has expired</h1><p class="muted">Start connecting again from your AI app.</p>`, 400);

function hasWorkspace(userId: string) {
  return q.value("SELECT 1 FROM workspace_members WHERE user_id = $1 LIMIT 1", [userId]);
}

oauthRouter.get("/oauth/consent", async (req, res) => {
  const p = await getPending(req.query.request);
  if (!p) return expired(res);
  const sid = sessionIdFromCookieHeader(req.headers.cookie);
  const [name, user] = await Promise.all([clientName(p.clientId), userFromCookieHeader(req.headers.cookie)]);
  if (!user || !sid) return signInPage(res, `/oauth/consent?request=${encodeURIComponent(p.id)}`, name);
  let host = p.redirectUri;
  try {
    host = new URL(p.redirectUri).host || p.redirectUri;
  } catch {}
  if (!(await hasWorkspace(user.id))) {
    return page(res, "No workspace", `<h1>You are not in any workspace</h1><p class="muted">Open Literacy to create one, then connect again.</p>`, 403);
  }
  page(
    res,
    "Connect",
    `<h1>Connect ${esc(name)}?</h1>
<p class="muted">${esc(name)} is asking to use Literacy as you.</p>
<div class="who"><strong>${esc(user.name)}</strong> <span class="muted">${esc(user.email)}</span></div>
<p>This connection covers <strong>all current and future workspaces</strong>, including any you join as a guest.</p>
<p>Within your permissions, ${esc(name)} can:</p>
<ul><li>Read and search pages, including your private pages</li><li>Create, edit, move and delete pages, databases and comments</li></ul>
<p class="muted small">After you allow it, you are sent back to <code>${esc(host)}</code>. Disconnect in Settings → AI agents to end access everywhere.</p>
<form method="post" action="/oauth/consent">
<input type="hidden" name="request" value="${esc(p.id)}"><input type="hidden" name="csrf" value="${esc(consentToken(p, sid))}">
<div class="row"><button name="decision" value="deny">Cancel</button><button class="primary" name="decision" value="allow">Allow</button></div>
</form>`,
  );
});

oauthRouter.post("/oauth/consent", express.urlencoded({ extended: false }), async (req, res) => {
  if (!allowedOrigin(req)) return page(res, "Error", `<h1>Something went wrong</h1><p class="muted">Please try again.</p>`, 403);
  const p = await getPending(req.body?.request);
  if (!p) return expired(res);
  const sid = sessionIdFromCookieHeader(req.headers.cookie);
  const user = await userFromCookieHeader(req.headers.cookie);
  if (!user || !sid) return res.redirect(303, `/oauth/consent?request=${encodeURIComponent(p.id)}`);
  const csrf = typeof req.body?.csrf === "string" ? req.body.csrf : "";
  if (!csrf || !sameSecret(csrf, consentToken(p, sid))) {
    return page(res, "Error", `<h1>Something went wrong</h1><p class="muted">Please try again.</p>`, 400);
  }
  // One decision per request, even if the form is posted twice.
  if ((await q.run("DELETE FROM oauth_requests WHERE id = $1", [p.id])) !== 1) return expired(res);
  const target = new URL(p.redirectUri);
  if (p.state !== undefined) target.searchParams.set("state", p.state);
  if (req.body?.decision !== "allow") {
    target.searchParams.set("error", "access_denied");
    target.searchParams.set("error_description", "The user denied access");
    return res.redirect(303, target.href);
  }
  const code = crypto.randomBytes(32).toString("base64url");
  const stored = await tx(async () => {
    await lockAccountAccess(user.id);
    if (!(await hasWorkspace(user.id))) return false;
    await q.run(
      `INSERT INTO oauth_codes (code_hash, client_id, user_id, redirect_uri, code_challenge, scopes, resource, grant_id, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [hashToken(code), p.clientId, user.id, p.redirectUri, p.codeChallenge, p.scopes.join(" "), p.resource ?? null, newId(), Date.now() + CODE_TTL_MS],
    );
    return true;
  });
  if (!stored) return page(res, "No workspace", "<h1>You are not in any workspace</h1>", 403);
  target.searchParams.set("code", code);
  res.redirect(303, target.href);
});
