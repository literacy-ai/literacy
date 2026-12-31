import { createHash, randomBytes } from "node:crypto";
import { sameSecret } from "./features/agent/common.ts";

function token(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);
}

export type AppTarget = { state: string; challenge: string } & (
  | { platform: "desktop"; port: number }
  | { platform: "mobile" }
);
export type Platform = AppTarget["platform"];

export function appTarget(platform: Platform, query: Record<string, unknown>): AppTarget | null {
  const { port, state, challenge } = query;
  if (!token(state) || !token(challenge)) return null;
  const count = Object.keys(query).length;
  if (platform === "mobile") return count === 2 ? { platform, state, challenge } : null;
  if (count !== 3 || typeof port !== "string" || !/^[1-9]\d{3,4}$/.test(port) ||
      Number(port) < 1024 || Number(port) > 65535) return null;
  return { platform, port: Number(port), state, challenge };
}

// Only the desktop loopback port can vary. Never follow a supplied return URL.
export function appCallback(target: AppTarget, result: { code: string } | { error: "denied" | "failed" }) {
  const callback = target.platform === "mobile" ? "so.literacy.mobile://signin" : `http://127.0.0.1:${target.port}/callback`;
  return callback + "?" + new URLSearchParams({ state: target.state, ...result });
}

// Short, bounded, process-local handoffs. A restart loses pending sign-ins only.
class Pending<T> {
  private entries = new Map<string, { value: T; expires: number; timer: NodeJS.Timeout }>();

  add(key: string, value: T, ttl: number) {
    if (this.entries.size >= 2048 || this.entries.has(key)) return false;
    const timer = setTimeout(() => this.entries.delete(key), ttl).unref();
    this.entries.set(key, { value, expires: Date.now() + ttl, timer });
    return true;
  }

  take(key: string, matches?: (value: T) => boolean): T | null {
    const entry = this.entries.get(key);
    if (!entry || (matches && !matches(entry.value))) return null;
    clearTimeout(entry.timer);
    this.entries.delete(key);
    return entry.expires > Date.now() ? entry.value : null;
  }
}

// The provider sees only the server's random OIDC state, never the app's
// state or challenge. The two PKCE verifiers are independent.
export const appStarts = new Pending<AppTarget>();
const grants = new Pending<{ userId: string; sub: string; challenge: string; platform: Platform }>();

export function appCode(userId: string, sub: string, { platform, challenge }: AppTarget) {
  const code = randomBytes(32).toString("base64url");
  return grants.add(code, { userId, sub, challenge, platform }, 60_000) ? code : null;
}

export function redeemAppCode(platform: Platform, code: unknown, verifier: unknown) {
  if (!token(code) || !token(verifier)) return null;
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  // Verify and consume synchronously so two exchanges cannot both succeed.
  return grants.take(code, grant => grant.platform === platform && sameSecret(grant.challenge, challenge));
}
