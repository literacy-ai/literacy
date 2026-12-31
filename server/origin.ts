import type { IncomingMessage } from "node:http";
import { PUBLIC_ORIGIN } from "./features/agent/common.ts";

// Browsers attach cookies to requests and WebSocket upgrades. Trust the
// configured site, never a forwarded header. Non-browser clients omit Origin.
export function allowedOrigin({ headers }: IncomingMessage): boolean {
  const { origin, host } = headers;
  if (origin === undefined) return headers["sec-fetch-site"] !== "cross-site";
  if (origin === "null") return false;
  if (origin === PUBLIC_ORIGIN) return true;
  try {
    const site = new URL(PUBLIC_ORIGIN);
    const from = new URL(origin);
    const local = ["localhost", "127.0.0.1", "[::1]"];
    if (!local.includes(site.hostname) || !local.includes(from.hostname) || site.protocol !== from.protocol || from.origin !== origin) return false;
    // The desktop app can use a loopback alias. Vite forwards its own Host in development.
    return from.port === site.port || (process.env.NODE_ENV !== "production" && process.env.LITERACY_CONTAINER !== "true" && from.host === host);
  } catch {
    return false;
  }
}
