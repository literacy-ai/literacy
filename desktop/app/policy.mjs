import { createHash } from "node:crypto";

const loopback = new Set(["127.0.0.1", "localhost", "[::1]"]);

// Only ever pass the parsed, canonical URL to Electron or the OS.
export function webURL(input) {
  if (typeof input !== "string" || !/^https?:\/\//i.test(input) || /[\x00-\x20\\]/.test(input)) return null;
  const url = URL.parse(input);
  return url && !url.username && !url.password ? url : null;
}

export function isLoopback(origin) {
  return loopback.has(new URL(origin).hostname);
}

export function serverOrigin(input) {
  if (typeof input !== "string") return null;
  const address = input.trim();
  const explicit = /^https?:\/\//i.test(address);
  const url = webURL(explicit ? address : "https://" + address);
  if (!url || url.pathname !== "/" || url.href !== url.origin + "/") return null;
  if (!explicit && isLoopback(url)) return webURL("http://" + address)?.origin ?? null;
  return url.protocol === "https:" || isLoopback(url) ? url.origin : null;
}

export function partition(origin) {
  // Cookies alone do not distinguish two local servers on different ports.
  return "persist:literacy-" + createHash("sha256").update(origin).digest("hex");
}

export function localNavigation(input, origin) {
  return webURL(input)?.origin === origin;
}

export function allowedDownload(input, origin) {
  return localNavigation(input, origin) || input.startsWith("blob:" + origin + "/");
}
