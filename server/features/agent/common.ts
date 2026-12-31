// Shared bits for the agent feature. No database or Express imports here, so
// small helpers (and their tests) can use it on their own.
import crypto from "node:crypto";

export class AgentError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

// A 50 MiB attachment grows to about 67 MiB when sent as base64.
export const AGENT_UPLOAD_JSON_LIMIT = "70mb";

export const LOCAL_PORT = Number(process.env.PORT || 18370);
/** The URL people (and agents) use to reach the app. The source of truth for every absolute URL. */
export const PUBLIC_URL = (process.env.PUBLIC_URL ?? `http://localhost:${LOCAL_PORT}`).trim().replace(/\/+$/, "");
export const PUBLIC_ORIGIN = (() => {
  try {
    return new URL(PUBLIC_URL).origin;
  } catch {
    return PUBLIC_URL;
  }
})();

/**
 * Agent tools call /api over loopback. This per-process secret marks those calls
 * so per-IP limits count the outside request once, not every internal hop.
 */
export const INTERNAL_KEY = crypto.randomBytes(24).toString("base64url");
export const INTERNAL_HEADER = "x-literacy-internal";

export function sameSecret(a: string, b: string) {
  const ha = crypto.createHash("sha256").update(a).digest();
  const hb = crypto.createHash("sha256").update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}
