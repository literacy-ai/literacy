export const isLoopback = (hostname: string) => ["localhost", "127.0.0.1", "[::1]"].includes(hostname);

// Compose owns the host port. A standalone image cannot know how its port
// is published, so it needs an explicit sign-in configuration.
export function loginPolicy(publicUrl: string, env: NodeJS.ProcessEnv) {
  const container = env.LITERACY_CONTAINER === "true";
  // The public demo (DEMO_MODE) signs visitors in as temporary guests, and only that way.
  const guestSignIn = env.DEMO_MODE === "true";
  const oidcConfigured = !guestSignIn && !!(env.OIDC_ISSUER || env.OIDC_CLIENT_ID || env.OIDC_CLIENT_SECRET || env.OIDC_PROVIDER_NAME);
  let local = false;
  try {
    const url = new URL(publicUrl);
    local = ["http:", "https:"].includes(url.protocol) && isLoopback(url.hostname);
  } catch {
    // A malformed URL must never enable implicit name-only login.
  }
  const localOnly = local && (!container || env.LITERACY_BIND === "127.0.0.1");
  const devLoginEnabled = !oidcConfigured && !guestSignIn &&
    localOnly && env.DEV_LOGIN !== "false";
  return {
    devLoginEnabled, oidcConfigured, guestSignIn, local,
    // Containers must listen on their bridge for the published port to work.
    address: !container && (guestSignIn || local) ? "127.0.0.1" : undefined,
  };
}
