import crypto from "node:crypto";
import { allowedOnServer, canCreateWorkspace, login, oidc, personalSetup } from "./accessPolicy.ts";
import { beginSignIn, APP_STATE_PREFIX, finishSignIn } from "./oidc.ts";
import { appCallback, appCode, appStarts, appTarget, redeemAppCode, type AppTarget, type Platform } from "./appSignIn.ts";
import { json, Router, type Request, type Response, type NextFunction, type CookieOptions } from "express";
import { parse as parseCookie } from "cookie";
import {
  atomic,
  createSession,
  deleteSession,
  ensurePersonalWorkspace,
  getUserByEmail,
  inWorkspace,
  lock,
  removalNotice,
  pickWorkspace,
  q,
  sessionUser,
  upsertUser,
  SignInRefused,
} from "./db.ts";
import type { User } from "../shared/types.ts";
import { currentPageId } from "../shared/pageUrl.ts";
import { bearerFrom, verifyToken, workspaceForToken } from "./features/agent/tokens.ts";
import { PUBLIC_URL, sameSecret } from "./features/agent/common.ts";
import { WindowLimiter, clientIp } from "./features/agent/ratelimit.ts";

export const SESSION_COOKIE = "lit_session";
/** Session ids as createSession makes them: 32 characters of [0-9a-z]. */
const SESSION_ID = /^[0-9a-z]{32}$/;
const SESSION_MAX_AGE_MS = 1000 * 60 * 60 * 24 * 30; // matches the server-side session lifetime in db.ts
export const listenAddress = login.address;

// One trusted computer can reopen its only local account. Never pick among
// multiple accounts, or implicitly sign in an account tied to a provider.
const localAccounts = () => q.all<User & { oidc_issuer: string | null }>(
  "SELECT id, name, email, avatar, color, oidc_issuer FROM users LIMIT 2",
);
const canOpenPersonal = (rows: Awaited<ReturnType<typeof localAccounts>>) => rows.length <= 1 && !rows[0]?.oidc_issuer;
export const autoLogin = personalSetup && canOpenPersonal(await localAccounts());
export const devLoginEnabled = login.devLoginEnabled && !autoLogin;

async function signedIn(email: string, name: string, avatar: string | null, oidcSub?: string): Promise<User | null> {
  try {
    return await upsertUser(email, name, avatar, { oidcSub });
  } catch (e) {
    if (e instanceof SignInRefused) return null;
    throw e;
  }
}

/** Cookies are Secure when the public URL is HTTPS (also behind a TLS-terminating proxy). */
export const secureCookies = PUBLIC_URL.startsWith("https://");

/** Options for the session cookie: HttpOnly, SameSite=Lax, Secure on HTTPS. */
export function sessionCookieOptions(maxAge = SESSION_MAX_AGE_MS): CookieOptions {
  return { httpOnly: true, sameSite: "lax", secure: secureCookies, maxAge, path: "/" };
}

// Expired sessions are useless; drop them now and then.
function sweepSessions() {
  q.run("DELETE FROM sessions WHERE expires_at < $1", [Date.now()]).catch((e) => console.error("[auth] session sweep failed", e.message));
}
sweepSessions();
setInterval(sweepSessions, 6 * 60 * 60_000).unref();

declare global {
  namespace Express {
    interface Request {
      user?: User;
      /** How the request was authenticated: browser session cookie, personal token or OAuth token. */
      authVia?: "session" | "pat" | "oauth";
      /** The workspace the request works in (the client's X-Workspace header, or the token's). */
      workspaceId?: string;
    }
  }
}

/** The web client names the workspace it shows on every API call. */
export const WORKSPACE_HEADER = "x-workspace";

/**
 * Pick the request's workspace and run the rest of the request in it. Tokens are bound to
 * theirs. A session names one in X-Workspace (it must belong to it) or gets its last one.
 * Someone with no workspace left gets a new one of their own (when they may sign up).
 */
async function enterWorkspace(req: Request, res: Response, next: NextFunction, tokenWorkspace?: string) {
  const user = req.user!;
  let ws: string | null | undefined;
  if (tokenWorkspace !== undefined) ws = tokenWorkspace;
  else {
    const raw = req.headers[WORKSPACE_HEADER];
    const asked = typeof raw === "string" && raw ? raw.slice(0, 64) : undefined;
    ws = await pickWorkspace(user.id, asked);
    if (ws === null) return res.status(403).json({ error: "You are not a member of this workspace.", code: "workspace_access" });
    // Requests at the same time create one workspace, not one each.
    if (ws === undefined && canCreateWorkspace(user.email)) {
      ws = await ensurePersonalWorkspace(user);
    }
    if (!ws) {
      const error = (await removalNotice(user.email)) ?? "You are not in any workspace. Ask someone to invite you.";
      return res.status(403).json({ error, code: "no_workspace" });
    }
  }
  req.workspaceId = ws;
  inWorkspace({ workspaceId: ws, restrict: req.authVia !== "session" }, next);
}

/** The raw session id from a Cookie header, if any. */
export function sessionIdFromCookieHeader(header: string | null | undefined): string | undefined {
  if (!header) return undefined;
  const id = parseCookie(header)[SESSION_COOKIE];
  // Only the shape createSession makes: anything else (a NUL byte, say) never reaches the database.
  return id && SESSION_ID.test(id) ? id : undefined;
}

export async function userFromCookieHeader(header: string | null | undefined): Promise<User | null> {
  return sessionUser(sessionIdFromCookieHeader(header));
}

/**
 * Session cookie, or `Authorization: Bearer <token>` (personal access token or
 * OAuth access token) so agents can use the whole REST API.
 */
export async function requireUser(req: Request, res: Response, next: NextFunction) {
  // Only the Bearer scheme is ours; other schemes (e.g. Basic from a proxy) fall through to the cookie.
  if (/^Bearer\s/i.test(req.headers.authorization ?? "")) {
    const raw = bearerFrom(req.headers.authorization);
    const auth = raw ? await verifyToken(raw) : null;
    if (!auth) {
      res.setHeader("WWW-Authenticate", 'Bearer error="invalid_token"');
      return res.status(401).json({ error: "Invalid or expired token" });
    }
    req.user = auth.user;
    req.authVia = auth.kind;
    const id = workspaceForToken(auth, req.get(WORKSPACE_HEADER), req.method);
    if (!id) return res.status(403).json({ error: "Select an authorized workspace in X-Workspace.", code: "workspace_access" });
    return enterWorkspace(req, res, next, id);
  }
  const user = await userFromCookieHeader(req.headers.cookie);
  if (!user) return res.status(401).json({ error: "Not signed in" });
  req.user = user;
  req.authVia = "session";
  await enterWorkspace(req, res, next);
}

/** Account security is available even after the person's last workspace is gone. */
export async function requireBrowserSession(req: Request, res: Response, next: NextFunction) {
  if (/^Bearer\s/i.test(req.headers.authorization ?? "")) {
    return res.status(403).json({ error: "Sign in through the browser to manage your account." });
  }
  const user = await userFromCookieHeader(req.headers.cookie);
  if (!user) return res.status(401).json({ error: "Not signed in" });
  req.user = user;
  req.authVia = "session";
  next();
}

/** Browser-only actions scoped to one workspace, such as token management. */
export const requireSessionUser = [
  requireBrowserSession,
  (req: Request, res: Response, next: NextFunction) => enterWorkspace(req, res, next),
];

/** Same-origin path to return to after sign-in (e.g. the OAuth consent page). */
function safeNext(v: unknown): string | null {
  return typeof v === "string" && v.startsWith("/") && !v.startsWith("//") && !/[\\\x00-\x1f\x7f]/.test(v) ? v.slice(0, 2000) : null;
}

export async function endSession(sid: string) {
  await deleteSession(sid);
  const { closeSessionConnections } = await import("./collab.ts");
  closeSessionConnections(sid);
}

/** Start a new session. Any session the browser already had is ended (no session fixation). */
async function startSession(req: Request, res: Response, userId: string) {
  const old = sessionIdFromCookieHeader(req.headers.cookie);
  if (old) await endSession(old);
  res.cookie(SESSION_COOKIE, await createSession(userId), sessionCookieOptions());
  await claimJoinCookie(req, res, userId);
}

// ---------------------------------------------------------------------------
// Workspace invite links: /auth/join/<token> shows a small page with one button.
// Joining is a same-origin POST (a link or a form on another site can't join for you). Someone
// not signed in yet presses "Sign in to join": the token waits in a short-lived cookie and the
// sign-in that follows joins them. ALLOWED_EMAILS still decides who may sign up at all.

const JOIN_COOKIE = "lit_join";
const JOIN_PATH = "/auth";
const joinCookie = (): CookieOptions => ({ httpOnly: true, sameSite: "lax", secure: secureCookies, maxAge: 30 * 60 * 1000, path: JOIN_PATH });
const clearJoinCookie = (res: Response) => res.clearCookie(JOIN_COOKIE, { httpOnly: true, sameSite: "lax", secure: secureCookies, path: JOIN_PATH });
const joinLimiter = new WindowLimiter(60, 10 * 60_000);

/** The sign-in that follows "Sign in to join" joins the workspace of the link. */
async function claimJoinCookie(req: Request, res: Response, userId: string) {
  const token = parseCookie(req.headers.cookie ?? "")[JOIN_COOKIE];
  if (!token) return;
  clearJoinCookie(res);
  try {
    const user = await q.maybe<{ id: string; email: string }>("SELECT id, email FROM users WHERE id = $1", [userId]);
    const { joinByInviteLink } = await import("./features/workspaces.ts");
    if (user) await joinByInviteLink(user, token);
  } catch (e) {
    console.error("[auth] joining by invite link failed", (e as Error).message);
  }
}

const esc = (t: string) => t.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function joinPage(res: Response, status: number, title: string, text: string, action?: { url: string; label: string }) {
  res
    .status(status)
    .setHeader("Cache-Control", "no-store")
    .setHeader("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'")
    .type("html")
    .send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>${esc(title)}</title>
<style>
  body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; background: #fff; color: #37352f;
    font: 15px/1.5 ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif; }
  main { width: min(360px, calc(100vw - 48px)); text-align: center; }
  h1 { font-size: 22px; font-weight: 600; margin: 0 0 8px; }
  p { margin: 0 0 20px; color: #787774; }
  button, a.btn { display: inline-block; border: 0; border-radius: 6px; padding: 8px 14px; font: inherit; font-weight: 500; color: #fff;
    background: #2383e2; cursor: pointer; text-decoration: none; }
  @media (prefers-color-scheme: dark) { body { background: #191919; color: #ffffffcf; } p { color: #ffffff71; } }
</style></head><body><main>
<h1>${esc(title)}</h1><p>${esc(text)}</p>
${action ? `<form method="post" action="${esc(action.url)}"><button type="submit">${esc(action.label)}</button></form>` : `<a class="btn" href="/">Open Literacy</a>`}
</main></body></html>`);
}

/**
 * Go to the app's start with no remembered last page: that page belongs to the workspace the
 * browser showed before, and opening it would switch straight back to that workspace.
 */
function goToApp(res: Response) {
  const nonce = crypto.randomBytes(16).toString("base64");
  res
    .status(200)
    .setHeader("Cache-Control", "no-store")
    .setHeader("Content-Security-Policy", `default-src 'none'; script-src 'nonce-${nonce}'; base-uri 'none'; frame-ancestors 'none'`)
    .type("html")
    .send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Literacy</title></head><body>
<script nonce="${nonce}">try { localStorage.removeItem("lit:last"); } catch (e) {} location.replace("/");</script>
<noscript><a href="/">Open Literacy</a></noscript></body></html>`);
}

function sameOrigin(req: Request): boolean {
  try {
    return req.headers.origin === new URL(PUBLIC_URL).origin;
  } catch {
    return false;
  }
}

export const authRouter = Router();
export const appAuthRouter = Router();

authRouter.get("/config", async (_req, res) => {
  const { demoConfig } = await import("./demo.ts");
  res.set("Cache-Control", "no-store").json({
    oidc: oidc?.display ?? null,
    ...(oidc && { desktopSignIn: true, mobileSignIn: true }),
    devLogin: devLoginEnabled, autoLogin, ...demoConfig(),
  });
});

authRouter.get("/me", async (req, res) => {
  const user = await userFromCookieHeader(req.headers.cookie);
  res.set("Cache-Control", "no-store").json({ user, autoLogin });
});

// GETs never create accounts. Simultaneous first opens share the same owner.
authRouter.post("/local", async (req, res) => {
  if (!autoLogin) return res.sendStatus(404);
  const user = await atomic(async () => {
    await lock("personal-login");
    const rows = await localAccounts();
    if (!canOpenPersonal(rows)) return null;
    if (!rows.length) return upsertUser("me@local", "Me", null, { initialWorkspaceName: "My workspace" });
    const { oidc_issuer: _, ...existing } = rows[0];
    return existing;
  });
  if (!user) return res.status(409).json({ error: "Local accounts changed. Restart the server to select an account." });
  await startSession(req, res, user.id);
  res.set("Cache-Control", "no-store").json({ user });
});

if (oidc) {
  const provider = oidc;
  const cookie: CookieOptions = { httpOnly: true, sameSite: "lax", secure: secureCookies, path: "/auth/oidc" };
  const short = { ...cookie, maxAge: 10 * 60 * 1000 };
  const starts = new WindowLimiter(60, short.maxAge);
  const exchanges = new WindowLimiter(120, short.maxAge);
  const headers = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" };

  async function signIn(req: Request, res: Response, target?: AppTarget) {
    res.set(headers);
    try {
      const { url, state, verifier, nonce } = await beginSignIn(provider, !!target);
      const previous = parseCookie(req.headers.cookie ?? "").oidc_state;
      if (previous) appStarts.take(previous);
      if (target && !appStarts.add(state, target, short.maxAge)) return res.sendStatus(503);
      res.cookie("oidc_state", state, short);
      res.cookie("oidc_verifier", verifier, short);
      res.cookie("oidc_nonce", nonce, short);
      const next = target ? null : safeNext(req.query.next);
      if (next) res.cookie("oidc_next", next, short);
      else res.clearCookie("oidc_next", cookie);
      res.redirect(url.toString());
    } catch {
      res.status(503).send("Unable to connect to the sign-in provider. Try again or contact the server administrator.");
    }
  }

  authRouter.get("/oidc", (req, res) => signIn(req, res));

  authRouter.get("/oidc/callback", async (req, res) => {
    res.set(headers);
    const { oidc_state, oidc_verifier, oidc_nonce, oidc_next } = parseCookie(req.headers.cookie ?? "");
    for (const key of ["oidc_state", "oidc_verifier", "oidc_nonce", "oidc_next"]) res.clearCookie(key, cookie);
    const state = req.query.state;
    if (typeof state !== "string" || !oidc_state || !oidc_verifier || !oidc_nonce || !sameSecret(state, oidc_state)) {
      if (oidc_state) appStarts.take(oidc_state);
      return res.status(400).send("Invalid sign-in state. Please try again.");
    }
    const target = appStarts.take(state);
    if (!target && state.startsWith(APP_STATE_PREFIX)) {
      return res.status(400).send("App sign-in expired. Please try again.");
    }
    const query = req.originalUrl.slice(req.originalUrl.indexOf("?"));
    const identity = await finishSignIn(provider, query, oidc_state, oidc_nonce, oidc_verifier).catch(() => null);
    if (!identity) {
      if (target) return res.redirect(appCallback(target, { error: req.query.error === "access_denied" ? "denied" : "failed" }));
      return res.status(400).send("Sign-in failed. Please try again with a verified email address.");
    }
    const { email, name, avatar, sub } = identity;
    let user: User | null;
    try {
      user = await signedIn(email, name, avatar, sub);
    } catch (err) {
      if (!target) throw err;
      return res.redirect(appCallback(target, { error: "failed" }));
    }
    if (target) {
      // Leave the browser's session and pending workspace invitations alone.
      if (!user) return res.redirect(appCallback(target, { error: "denied" }));
      const code = appCode(user.id, sub, target);
      return res.redirect(appCallback(target, code ? { code } : { error: "failed" }));
    }
    if (!user) {
      // Return to a login screen, never another auth endpoint or an arbitrary URL.
      const next = new URL(safeNext(oidc_next) ?? "/", PUBLIC_URL);
      if (!currentPageId(next.pathname)) return res.redirect(303, "/?signin=denied");
      next.searchParams.set("signin", "denied");
      return res.redirect(303, next.pathname + next.search + next.hash);
    }
    await startSession(req, res, user.id);
    res.redirect(safeNext(oidc_next) ?? "/");
  });

  // Parse the small proof separately. Never pass a parser error containing
  // the request body to the application's error logger.
  const proof = json({ limit: "1kb", inflate: false });
  function readProof(req: Request, res: Response, next: NextFunction) {
    res.set(headers);
    if (exchanges.hit(clientIp(req)).limited) return res.sendStatus(429);
    if (req.headers.authorization) return res.sendStatus(403);
    if (!req.is("application/json")) return res.sendStatus(415);
    proof(req, res, err => err ? res.sendStatus(400) : next());
  }
  async function exchange(platform: Platform, req: Request, res: Response) {
    const grant = redeemAppCode(platform, req.body?.code, req.body?.verifier);
    if (!grant) return res.sendStatus(400);
    const user = await q.maybe<{ email: string }>(
      "SELECT email FROM users WHERE id = $1 AND oidc_issuer = $2 AND oidc_sub = $3",
      [grant.userId, provider.issuer, grant.sub],
    );
    if (!user || !allowedOnServer(user.email)) return res.sendStatus(403);
    await startSession(req, res, grant.userId);
    res.json({ ok: true });
  }

  for (const platform of ["desktop", "mobile"] as const) {
    appAuthRouter.get(`/${platform}/start`, (req, res) => {
      res.set(headers);
      if (starts.hit(clientIp(req)).limited) return res.sendStatus(429);
      const target = appTarget(platform, req.query);
      if (!target) return res.sendStatus(400);
      return signIn(req, res, target);
    });
    appAuthRouter.post(`/${platform}/exchange`, readProof, (req, res) => exchange(platform, req, res));
  }
}
appAuthRouter.use(["/desktop", "/mobile"], (_req, res) => res.sendStatus(404));

authRouter.get("/join/:token", async (req, res) => {
  if (joinLimiter.hit(clientIp(req)).limited) return joinPage(res, 429, "Too many tries", "Wait a few minutes and open the link again.");
  const { inviteLinkWorkspace } = await import("./features/workspaces.ts");
  const token = String(req.params.token);
  const ws = await inviteLinkWorkspace(token);
  if (!ws) return joinPage(res, 404, "This invite link is no longer valid", "Ask the person who sent it for a new one.");
  const user = await userFromCookieHeader(req.headers.cookie);
  joinPage(
    res,
    200,
    `Join ${ws.name}`,
    user ? `You are signed in as ${user.email}. You will join as a member.` : "Sign in to join this workspace as a member.",
    { url: `/auth/join/${token}`, label: user ? "Join workspace" : "Sign in to join" },
  );
});

authRouter.post("/join/:token", async (req, res) => {
  if (joinLimiter.hit(clientIp(req)).limited) return joinPage(res, 429, "Too many tries", "Wait a few minutes and open the link again.");
  // Only our own page may post here: nobody joins (or is set up to join) from another site.
  if (!sameOrigin(req)) return joinPage(res, 403, "Open the invite link again", "This request did not come from the invite page.");
  const { inviteLinkWorkspace, joinByInviteLink } = await import("./features/workspaces.ts");
  const token = String(req.params.token);
  if (!(await inviteLinkWorkspace(token))) return joinPage(res, 404, "This invite link is no longer valid", "Ask the person who sent it for a new one.");
  const user = await userFromCookieHeader(req.headers.cookie);
  if (!user) {
    res.cookie(JOIN_COOKIE, token, joinCookie());
    return goToApp(res);
  }
  const out = await joinByInviteLink(user, token);
  if ("error" in out) return joinPage(res, 403, "You can't join this workspace", out.error);
  goToApp(res);
});

const EMAIL_RE = /^[^\s@]+@[^\s@]+$/;

// Simple names (ASCII words) get a readable address such as ada.lovelace@local. Other names,
// and simple names whose readable address belongs to someone else, get one from a hash.
async function localAddress(name: string): Promise<string> {
  const normalize = (s: string) => s.normalize("NFC").toLowerCase();
  const key = normalize(name);
  const hashed = "local-" + crypto.createHash("sha256").update(key).digest("hex").slice(0, 32) + "@local";
  if (!/^[a-z0-9]+(?: [a-z0-9]+)*$/.test(key)) return hashed;
  const readable = key.replace(/ /g, ".") + "@local";
  const existing = await q.maybe<{ email: string; name: string; name_custom: boolean }>(
    "SELECT email, name, name_custom FROM users WHERE email IN ($1, $2) ORDER BY email = $1 DESC LIMIT 1",
    [hashed, readable],
  );
  if (!existing) return readable;
  if (existing.email === hashed) return hashed;
  return normalize(existing.name) === key || existing.name_custom ? readable : hashed;
}

/** Name-only sign-in is for trusted local use. Apply the same registration checks. */
authRouter.post("/dev", async (req, res) => {
  if (!devLoginEnabled) return res.status(404).end();
  const rawName = String(req.body?.name ?? "").trim().slice(0, 100);
  const rawEmail = String(req.body?.email ?? (EMAIL_RE.test(rawName) ? rawName : "")).trim().toLowerCase().slice(0, 200);
  if (rawEmail && !EMAIL_RE.test(rawEmail)) return res.status(400).json({ error: "Invalid email" });
  // Signing in by address keeps the account's name, which name-only sign-in matches on.
  let name = EMAIL_RE.test(rawName) ? "" : rawName;
  if (!name && rawEmail) name = (await getUserByEmail(rawEmail))?.name || rawEmail.split("@")[0];
  name ||= "Local user";
  const email = rawEmail || (await localAddress(name));
  const user = await signedIn(email, name, null);
  if (!user) return res.status(403).json({ error: "This account cannot sign in. Contact the server administrator." });
  await startSession(req, res, user.id);
  res.json({ user });
});

authRouter.post("/logout", async (req, res) => {
  const sid = sessionIdFromCookieHeader(req.headers.cookie);
  if (sid) await endSession(sid);
  const { maxAge: _drop, ...opts } = sessionCookieOptions();
  res.clearCookie(SESSION_COOKIE, opts);
  res.json({ ok: true });
});
