// Publish to web, the parts that need no database (so they can be checked on their own).

import { options } from "../serverOptions.ts";

/** Whether this server publishes pages at all (PUBLISHING, see serverOptions.ts). */
export const PUBLISHING = options.publishing;

/** Who a request counts against: the client IP, with IPv6 by /64 (one network often has a whole /64). */
export function visitorKey(ip: string): string {
  if (!ip.includes(":") || ip.startsWith("::ffff:")) return ip;
  const [head, tail] = ip.split("::");
  const parts = head ? head.split(":") : [];
  const rest = tail ? tail.split(":") : [];
  const full = [...parts, ...Array(Math.max(0, 8 - parts.length - rest.length)).fill("0"), ...rest];
  return full.slice(0, 4).map((x) => x.toLowerCase().replace(/^0+(?=.)/, "")).join(":") + "::/64";
}
