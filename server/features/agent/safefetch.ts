// Download a file from a URL an agent gave us without letting it reach private
// networks. The host is resolved once per hop, every address is checked, and the
// connection is pinned to the checked address (custom `lookup`), so a DNS answer
// that changes between the check and the connect (DNS rebinding) cannot sneak in.
// Redirects are followed by hand and every hop is checked again.
import dns from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import { parse as parseDisposition } from "content-disposition";
import { originalFilename } from "../../../shared/filename.ts";
import { AgentError } from "./common.ts";

export type Resolver = (host: string) => Promise<string[]>;

export type SafeFetchOptions = {
  /** Skip the private-address check (AGENT_ALLOW_PRIVATE_URLS=true). Connections are still pinned. */
  allowPrivate?: boolean;
  /** Host name -> addresses. Default: the system resolver (all addresses). */
  resolve?: Resolver;
  /** Which addresses are refused. Default: isPrivateAddress. */
  isBlocked?: (ip: string) => boolean;
  maxBytes?: number;
  maxRedirects?: number;
  /** Whole download, all hops included. */
  timeoutMs?: number;
};

export type Downloaded = { data: Buffer; contentType: string; name: string; finalUrl: string };

// ---------------------------------------------------------------------------
// Address checks

const v4Blocked = new net.BlockList();
for (const [a, p] of [
  ["0.0.0.0", 8], // "this" network
  ["10.0.0.0", 8],
  ["100.64.0.0", 10], // carrier-grade NAT
  ["127.0.0.0", 8],
  ["169.254.0.0", 16], // link-local, cloud metadata
  ["172.16.0.0", 12],
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // documentation
  ["192.88.99.0", 24], // 6to4 relay
  ["192.168.0.0", 16],
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // documentation
  ["203.0.113.0", 24], // documentation
  ["224.0.0.0", 3], // multicast, reserved, broadcast
] as const)
  v4Blocked.addSubnet(a, p, "ipv4");

const v6Blocked = new net.BlockList();
for (const [a, p] of [
  ["::", 96], // unspecified, loopback, IPv4-compatible (checked as IPv4 below too)
  ["64:ff9b:1::", 48], // local-use NAT64 (the IPv4 address can sit anywhere in it)
  ["100::", 64], // discard
  ["2001::", 32], // Teredo (embeds an obfuscated IPv4 address)
  ["2001:db8::", 32], // documentation
  ["fc00::", 7], // unique local
  ["fe80::", 10], // link-local
  ["fec0::", 10], // site-local (deprecated)
  ["ff00::", 8], // multicast
] as const)
  v6Blocked.addSubnet(a, p, "ipv6");

/** 16 bytes of an IPv6 address, or null. */
function v6Bytes(ip: string): number[] | null {
  let s = ip;
  const m = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (m) {
    if (!net.isIPv4(m[2])) return null;
    const p = m[2].split(".").map(Number);
    s = `${m[1]}${((p[0] << 8) | p[1]).toString(16)}:${((p[2] << 8) | p[3]).toString(16)}`;
  }
  const dbl = s.indexOf("::");
  let words: string[];
  if (dbl >= 0) {
    const head = s.slice(0, dbl).split(":").filter(Boolean);
    const tail = s.slice(dbl + 2).split(":").filter(Boolean);
    const fill = 8 - head.length - tail.length;
    if (fill < 0) return null;
    words = [...head, ...Array(fill).fill("0"), ...tail];
  } else words = s.split(":");
  if (words.length !== 8) return null;
  const nums = words.map((w) => (/^[0-9a-f]{1,4}$/i.test(w) ? parseInt(w, 16) : NaN));
  if (nums.some((n) => Number.isNaN(n))) return null;
  return nums.flatMap((w) => [w >> 8, w & 0xff]);
}

const v4Of = (b: number[], at: number) => `${b[at]}.${b[at + 1]}.${b[at + 2]}.${b[at + 3]}`;

/** True for loopback, private, link-local, metadata, multicast and other non-public addresses. */
export function isPrivateAddress(raw: string): boolean {
  const ip = raw.replace(/^\[|\]$/g, "").replace(/%.*$/, "");
  if (net.isIPv4(ip)) return v4Blocked.check(ip, "ipv4");
  if (!net.isIPv6(ip)) return true; // not an address: refuse
  const b = v6Bytes(ip);
  if (!b) return true;
  const zero = (from: number, to: number) => b.slice(from, to).every((x) => x === 0);
  const ffff = (at: number) => b[at] === 0xff && b[at + 1] === 0xff;
  // These carry an IPv4 address in the last 32 bits: judge the IPv4 address.
  const mapped = zero(0, 10) && ffff(10); // ::ffff:a.b.c.d
  const translated = zero(0, 8) && ffff(8) && zero(10, 12); // ::ffff:0:a.b.c.d
  const nat64 = b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && zero(4, 12); // 64:ff9b::a.b.c.d
  if (mapped || translated || nat64) return v4Blocked.check(v4Of(b, 12), "ipv4");
  // Unspecified, loopback and IPv4-compatible (::a.b.c.d, deprecated).
  if (zero(0, 12)) return true;
  // 6to4 (2002::/16) carries an IPv4 address in bits 16-47.
  if (b[0] === 0x20 && b[1] === 0x02) return v4Blocked.check(v4Of(b, 2), "ipv4");
  return v6Blocked.check(ip, "ipv6");
}

// ---------------------------------------------------------------------------
// Fetch

const systemResolve: Resolver = async (host) => (await dns.lookup(host, { all: true, verbatim: true })).map((a) => a.address);

const PRIVATE_MSG = "That URL points to a private network address and cannot be fetched";

/** The address to connect to for this URL, after checking every address the host resolves to. */
async function pickAddress(u: URL, o: Required<Pick<SafeFetchOptions, "resolve" | "isBlocked">> & SafeFetchOptions): Promise<string> {
  if (!["http:", "https:"].includes(u.protocol)) throw new AgentError(400, "Only http and https URLs can be fetched");
  const host = u.hostname.replace(/^\[|\]$/g, "");
  let addrs: string[];
  if (net.isIP(host)) addrs = [host];
  else {
    try {
      addrs = await o.resolve(host);
    } catch {
      addrs = [];
    }
  }
  if (!addrs.length) throw new AgentError(400, `Cannot resolve ${u.hostname}`);
  if (!o.allowPrivate && addrs.some((a) => o.isBlocked(a))) throw new AgentError(400, PRIVATE_MSG);
  return addrs[0];
}

type Hop = { status: number; location: string | null; res: http.IncomingMessage };

function request(u: URL, ip: string, signal: AbortSignal): Promise<Hop> {
  const host = u.hostname.replace(/^\[|\]$/g, "");
  const family = net.isIPv6(ip) ? 6 : 4;
  const mod = u.protocol === "https:" ? https : http;
  return new Promise((resolve, reject) => {
    const req = mod.request(
      {
        protocol: u.protocol,
        hostname: host,
        port: u.port || (u.protocol === "https:" ? 443 : 80),
        path: `${u.pathname}${u.search}`,
        method: "GET",
        headers: { "user-agent": "Literacy/1.0 (upload_file)", accept: "*/*", "accept-encoding": "identity" },
        // No pooled sockets: every hop opens its own connection to its own checked address.
        agent: false,
        // Pin the connection to the address we checked. TLS still verifies the certificate for the host name.
        lookup: ((_h: string, opts: { all?: boolean }, cb: (...a: unknown[]) => void) => {
          if (opts?.all) cb(null, [{ address: ip, family }]);
          else cb(null, ip, family);
        }) as any,
        ...(net.isIP(host) ? {} : { servername: host }),
        signal,
      },
      (res) => resolve({ status: res.statusCode ?? 0, location: typeof res.headers.location === "string" ? res.headers.location : null, res }),
    );
    req.on("error", reject);
    req.end();
  });
}

function fileName(u: URL, disposition?: string) {
  if (disposition) {
    const name = originalFilename(parseDisposition(disposition).parameters.filename ?? "");
    if (name) return name;
  }
  try {
    return path.basename(decodeURIComponent(u.pathname)) || "file";
  } catch {
    return path.basename(u.pathname) || "file";
  }
}

/** Download a public URL into memory. Errors are AgentErrors with safe messages. */
export async function safeDownload(raw: string, opts: SafeFetchOptions = {}): Promise<Downloaded> {
  const o = {
    resolve: systemResolve,
    isBlocked: isPrivateAddress,
    maxBytes: 50 * 1024 * 1024,
    maxRedirects: 5,
    timeoutMs: 30_000,
    ...opts,
  };
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new AgentError(400, "That is not a valid URL");
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), o.timeoutMs);
  const tooBig = () => new AgentError(413, `File is larger than ${Math.round(o.maxBytes / 1024 / 1024) || 1} MB`);
  try {
    for (let hop = 0; hop <= o.maxRedirects; hop++) {
      const ip = await pickAddress(u, o);
      const { status, location, res } = await request(u, ip, ctrl.signal);
      if (status >= 300 && status < 400 && location) {
        res.resume();
        res.destroy();
        try {
          u = new URL(location, u);
        } catch {
          throw new AgentError(400, "Download failed: bad redirect");
        }
        continue;
      }
      if (status < 200 || status >= 300) {
        res.destroy();
        throw new AgentError(400, `Download failed: HTTP ${status}`);
      }
      if (Number(res.headers["content-length"] ?? 0) > o.maxBytes) {
        res.destroy();
        throw tooBig();
      }
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const c of res as AsyncIterable<Buffer>) {
        size += c.length;
        if (size > o.maxBytes) {
          res.destroy();
          throw tooBig();
        }
        chunks.push(c);
      }
      const contentType = String(res.headers["content-type"] ?? "").split(";")[0].trim();
      return { data: Buffer.concat(chunks), contentType, name: fileName(u, res.headers["content-disposition"]), finalUrl: u.href };
    }
    throw new AgentError(400, "Download failed: too many redirects");
  } catch (e) {
    if (e instanceof AgentError) throw e;
    if (ctrl.signal.aborted) throw new AgentError(400, "Download failed: timed out");
    // Do not echo socket errors (they can describe internal hosts and ports).
    throw new AgentError(400, "Download failed: could not connect");
  } finally {
    clearTimeout(timer);
  }
}
