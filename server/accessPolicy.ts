import { isLoopback, loginPolicy } from "./login.ts";
import { PUBLIC_URL } from "./features/agent/common.ts";

// The server decides who may register. Membership and roles are decided separately.
const listed = process.env.ALLOWED_EMAILS?.trim() ?? "";
const addresses = new Set(listed.toLowerCase().split(",").map(e => e.trim()).filter(Boolean));
if (listed && (!addresses.size || [...addresses].some(e => !/^[^\s@]+@[^\s@]+$/.test(e)))) {
  throw new Error("ALLOWED_EMAILS must contain comma-separated email addresses.");
}
const allowInvites = process.env.ALLOW_EXTERNAL_INVITES === "true";
export const login = loginPolicy(PUBLIC_URL, process.env);

function provider(env: NodeJS.ProcessEnv) {
  if (!login.oidcConfigured) return null;
  const { OIDC_ISSUER: issuer, OIDC_CLIENT_ID: clientId, OIDC_CLIENT_SECRET: secret } = env;
  if (!clientId || !secret || /\s/.test(clientId) || /\s/.test(secret)) {
    throw new Error("Set both OIDC_CLIENT_ID and OIDC_CLIENT_SECRET without whitespace.");
  }
  const url = issuer && URL.parse(issuer);
  if (!issuer || !url || !/^https?:\/\//.test(issuer) || url.username || url.password || /[\s?#\\]/.test(issuer) || url.pathname.includes("/.well-known/") ||
      !(url.protocol === "https:" || (login.local && url.protocol === "http:" && isLoopback(url.hostname)))) {
    throw new Error("Set OIDC_ISSUER to the provider's HTTPS issuer URL, without credentials, query, fragment or discovery suffix.");
  }
  // Only the sign-in button depends on the provider brand.
  const google = issuer === "https://accounts.google.com";
  const label = env.OIDC_PROVIDER_NAME?.trim() || (google ? "Google" : "SSO");
  if (label.length > 60 || /[\x00-\x1f]/.test(label)) throw new Error("Use a short, single-line OIDC_PROVIDER_NAME.");
  return { issuer, clientId, secret, display: { label, google } };
}

export const oidc = provider(process.env);
const site = URL.parse(PUBLIC_URL);
if (!site || !["http:", "https:"].includes(site.protocol) || site.username || site.password || site.pathname !== "/" || site.search || site.hash) {
  throw new Error("PUBLIC_URL must be the site's HTTP or HTTPS origin without credentials, path, query or fragment.");
}
if (!oidc && !login.devLoginEnabled && !login.guestSignIn) {
  throw new Error("No sign-in method enabled. Configure OIDC or use the default localhost-only setup.");
}
if (oidc && !login.local) {
  if (!PUBLIC_URL.startsWith("https://")) throw new Error("OIDC sign-in requires an HTTPS PUBLIC_URL outside localhost.");
  if (!addresses.size && process.env.ALLOW_OPEN_SIGNUP !== "true") {
    throw new Error("Configure ALLOWED_EMAILS before sharing this server. Set ALLOW_OPEN_SIGNUP=true only for open registration.");
  }
}
export const autoJoinWorkspace = process.env.AUTO_JOIN_WORKSPACE?.trim() || undefined;
export const personalSetup = login.devLoginEnabled && process.env.DEV_LOGIN !== "true" && !addresses.size && !autoJoinWorkspace;

export function canCreateWorkspace(email: string): boolean {
  return !addresses.size || addresses.has(email.toLowerCase());
}

// A configured allowlist is a hard boundary, including on old sessions,
// grants and invites. Operators can explicitly permit outside collaborators.
export function allowedOnServer(email: string): boolean {
  return allowInvites || canCreateWorkspace(email);
}

export function canDeleteWorkspace(id: string): boolean {
  return id !== autoJoinWorkspace;
}
