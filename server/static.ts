import fs from "node:fs";
import path from "node:path";
import type { Request, Response, NextFunction } from "express";

const TYPES: Record<string, string> = {
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
  ".map": "application/json",
  ".wasm": "application/wasm",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

/** Stream build outputs. Only the list of filenames and available encodings stays in memory. */
export function serveApp(dist: string) {
  const root = path.resolve(dist);
  const index = path.join(root, ".static.json");
  // The build's files, each marked true when it has Brotli and gzip variants.
  if (!fs.existsSync(index)) throw new Error(`${index} is missing. Deploy a complete build (npm run build).`);
  const files: Record<string, boolean> = JSON.parse(fs.readFileSync(index, "utf8"));

  return (req: Request, res: Response, next: NextFunction) => {
    if (req.method !== "GET" && req.method !== "HEAD") return next();
    let url: string;
    try {
      url = decodeURIComponent(req.path);
    } catch {
      return res.sendStatus(400);
    }
    if (/^\/(api|auth|uploads|mcp|collab|events|\.well-known)(\/|$)/.test(url)) return next();
    if (/[\\\0]/.test(url) || url.split("/").some((part) => part.startsWith("."))) return next();

    const asset = url.startsWith("/assets/");
    const name = url.slice(1);
    const isRoute = !asset && !path.extname(name) && !Object.hasOwn(files, name);
    const file = isRoute ? "index.html" : name;
    if (!Object.hasOwn(files, file)) return next();

    const encoding = files[file] ? req.acceptsEncodings("br", "gzip", "identity") : req.acceptsEncodings("identity");
    res.vary("Accept-Encoding");
    if (!encoding) return res.sendStatus(406);
    const suffix = encoding === "br" ? ".br" : encoding === "gzip" ? ".gz" : "";
    const cache = file === "version.json" ? "no-store" : file === "index.html" || file === "sw.js" ? "no-cache"
      : asset ? "public, max-age=31536000, immutable" : "public, max-age=300";
    res.setHeader("Content-Type", TYPES[path.extname(file).toLowerCase()] ?? "application/octet-stream");
    const headers: Record<string, string> = { "Cache-Control": cache };
    if (suffix) headers["Content-Encoding"] = encoding;
    res.sendFile(file + suffix, { root, headers }, (err?: NodeJS.ErrnoException & { status?: number }) => {
      if (!err || err.code === "ECONNABORTED") return;
      if (res.headersSent) return next(err);
      if (err.status === 404 || err.code === "EISDIR") return next();
      if (err.status === 416) {
        res.removeHeader("Content-Encoding");
        return res.sendStatus(416);
      }
      next(err);
    });
  };
}
