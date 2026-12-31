import * as client from "openid-client";
import { oidc } from "./accessPolicy.ts";
import { isLoopback } from "./login.ts";
import { PUBLIC_URL } from "./features/agent/common.ts";

type Provider = NonNullable<typeof oidc>;
const callbackUrl = PUBLIC_URL + "/auth/oidc/callback";

// Prefer the form method when offered.
// Basic is the discovery default for confidential clients.
const authenticate: client.ClientAuth = (as, app, body, headers) => {
  const auth = as.token_endpoint_auth_methods_supported?.includes("client_secret_post")
    ? client.ClientSecretPost : client.ClientSecretBasic;
  auth()(as, app, body, headers);
};

async function discover(provider: Provider) {
  const issuer = new URL(provider.issuer);
  const loopback = issuer.protocol === "http:" && isLoopback(issuer.hostname);
  const config = await client.discovery(issuer, provider.clientId, provider.secret, authenticate, {
    timeout: 10,
    execute: loopback ? [client.allowInsecureRequests, client.enableNonRepudiationChecks] : [client.enableNonRepudiationChecks],
  });
  const meta = config.serverMetadata();
  if (meta.issuer !== provider.issuer) throw new Error("Unexpected OIDC issuer.");
  for (const endpoint of [meta.authorization_endpoint, meta.token_endpoint, meta.jwks_uri]) {
    const url = endpoint && URL.parse(endpoint);
    if (!url || url.username || url.password || url.hash ||
        !(url.protocol === "https:" || (loopback && url.protocol === "http:" && isLoopback(url.hostname)))) {
      throw new Error("Missing or invalid OIDC endpoint.");
    }
  }
  return config;
}

// One configured issuer per process. Share in-flight discovery, but retry after
// outages so existing sessions can keep working while the provider is down.
let pending: Promise<client.Configuration> | undefined;
function configuration(provider: Provider) {
  return pending ??= discover(provider).catch(error => {
    pending = undefined;
    throw error;
  });
}

// An expired native handoff must never sign the system browser in. Keep the
// original prefix so restarts and rollbacks also reject an unknown handoff.
export const APP_STATE_PREFIX = "desktop.";

export async function beginSignIn(provider: Provider, app = false) {
  const config = await configuration(provider);
  const verifier = client.randomPKCECodeVerifier();
  const state = (app ? APP_STATE_PREFIX : "") + client.randomState();
  const nonce = client.randomNonce();
  const url = client.buildAuthorizationUrl(config, {
    redirect_uri: callbackUrl,
    scope: "openid profile email",
    code_challenge: await client.calculatePKCECodeChallenge(verifier),
    code_challenge_method: "S256",
    state, nonce,
  });
  return { url, state, nonce, verifier };
}

export async function finishSignIn(provider: Provider, query: string, state: string, nonce: string, verifier: string) {
  const callback = new URL(callbackUrl);
  callback.search = query;
  const config = await configuration(provider);
  const tokens = await client.authorizationCodeGrant(config, callback, {
    expectedState: state, expectedNonce: nonce, pkceCodeVerifier: verifier,
  });
  const c = tokens.claims();
  // Only signed ID token claims can grant access or resolve an invitation.
  if (!c || typeof c.sub !== "string" || !/^[\x21-\x7e]{1,255}$/.test(c.sub) ||
      (c.azp !== undefined && c.azp !== provider.clientId) ||
      typeof c.email !== "string" || !/^[^\s@\0]+@[^\s@\0]+$/.test(c.email) || c.email_verified !== true) {
    throw new Error("Invalid OIDC identity.");
  }
  return {
    sub: c.sub,
    email: c.email.toLowerCase(),
    name: (typeof c.name === "string" && c.name.trim() || c.email).slice(0, 100),
    avatar: typeof c.picture === "string" && c.picture.startsWith("https://") ? c.picture : null,
  };
}
