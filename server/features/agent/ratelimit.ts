// Small in-memory rate limits keyed by client IP (req.ip, which honors
// TRUST_PROXY behind a reverse proxy). Memory stays bounded.
import type { NextFunction, Request, Response } from "express";
import { INTERNAL_HEADER, INTERNAL_KEY, sameSecret } from "./common.ts";

/** Fixed-window counter per key. */
export class WindowLimiter {
  private hits = new Map<string, { n: number; reset: number }>();
  constructor(
    readonly max: number,
    readonly windowMs: number,
    readonly maxKeys = 50_000,
  ) {}

  /** Count one hit for key. */
  hit(key: string, now = Date.now()) {
    let e = this.hits.get(key);
    if (!e || e.reset <= now) {
      if (!e && this.hits.size >= this.maxKeys) this.sweep(now);
      e = { n: 0, reset: now + this.windowMs };
      this.hits.delete(key);
      this.hits.set(key, e);
    }
    e.n++;
    return { limited: e.n > this.max, remaining: Math.max(0, this.max - e.n), reset: e.reset };
  }

  private sweep(now: number) {
    for (const [k, v] of this.hits) if (v.reset <= now) this.hits.delete(k);
    // Still full: drop the oldest windows (Map keeps insertion order).
    for (const k of this.hits.keys()) {
      if (this.hits.size < this.maxKeys) break;
      this.hits.delete(k);
    }
  }
}

const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

/** A loopback call made by the agent tools themselves (see callApi). */
export function isInternalCall(req: Request) {
  const key = req.headers[INTERNAL_HEADER];
  return typeof key === "string" && LOOPBACK.has(req.socket.remoteAddress ?? "") && sameSecret(key, INTERNAL_KEY);
}

/** "1.2.3.4:5678" -> "1.2.3.4", "[::1]:80" -> "::1", "::ffff:1.2.3.4" -> "1.2.3.4". */
export function normalizeIp(ip: string | undefined): string | undefined {
  if (!ip) return ip;
  let s = ip.trim();
  const v4port = /^(\d{1,3}(?:\.\d{1,3}){3}):\d+$/.exec(s);
  if (v4port) s = v4port[1];
  const bracket = /^\[([0-9a-fA-F:.]+)\](?::\d+)?$/.exec(s);
  if (bracket) s = bracket[1];
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(s);
  if (mapped) s = mapped[1];
  return s;
}

/** Make req.ip the bare client address for everything downstream (rate limits included). */
export function normalizeClientIp(req: Request, _res: Response, next: NextFunction) {
  const ip = req.ip;
  const n = normalizeIp(ip);
  if (n !== ip) Object.defineProperty(req, "ip", { value: n, configurable: true, enumerable: true });
  next();
}

export const clientIp = (req: Request) => req.ip ?? req.socket.remoteAddress ?? "unknown";

function perMinute() {
  const raw = process.env.AGENT_RATE_LIMIT;
  const n = raw === undefined || raw === "" ? 1200 : Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

const agentLimit = perMinute();
const agentLimiter = agentLimit ? new WindowLimiter(agentLimit, 60_000) : null;

/**
 * Per-IP limit for agent traffic: all /mcp and /api/agent requests, plus
 * other /api requests with a Bearer token. AGENT_RATE_LIMIT (requests per minute, default 1200, 0 = off).
 */
export function agentRateLimit(req: Request, res: Response, next: NextFunction) {
  if (!agentLimiter) return next();
  const p = req.path.toLowerCase();
  const agentTraffic = p.startsWith("/api/agent/") || p === "/mcp" || p.startsWith("/mcp/") || (p.startsWith("/api/") && /^Bearer\s/i.test(req.headers.authorization ?? ""));
  if (!agentTraffic || req.method === "OPTIONS" || isInternalCall(req)) return next();
  const r = agentLimiter.hit(clientIp(req));
  res.setHeader("RateLimit-Limit", String(agentLimit));
  res.setHeader("RateLimit-Remaining", String(r.remaining));
  if (!r.limited) return next();
  res.setHeader("Retry-After", String(Math.max(1, Math.ceil((r.reset - Date.now()) / 1000))));
  res.status(429).json({ error: "Too many requests. Slow down and try again in a minute." });
}
