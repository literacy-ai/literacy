// Compressed JSON for the API. The sidebar tree of a workspace with a thousand pages is about
// 200 KB and a 3,000-row database about 2 MB as plain JSON, an order of magnitude less compressed.
// Static files are compressed separately (static.ts). Only res.json() answers are compressed.
import zlib from "node:zlib";
import type { NextFunction, Request, Response } from "express";

/** Smaller answers go as they are: compressing them saves less than it costs. */
const MIN_BYTES = 1024;

export function compressJson(req: Request, res: Response, next: NextFunction) {
  const plain = res.json.bind(res);
  res.json = (value?: unknown) => {
    if (res.getHeader("Content-Encoding")) return plain(value);
    res.vary("Accept-Encoding");
    const encoding = req.acceptsEncodings("br", "gzip", "identity");
    if (!encoding) return res.status(406).end();
    if (encoding === "identity") return plain(value);
    const body = JSON.stringify(value);
    if (body === undefined || (Buffer.byteLength(body) < MIN_BYTES && req.acceptsEncodings("identity"))) return plain(value);
    // The ETag is that of the plain JSON, as Express makes it, so an unchanged answer is still a 304.
    const etagFn = req.app.get("etag fn") as ((body: string, encoding: string) => string) | undefined;
    if (etagFn && !res.getHeader("ETag")) res.setHeader("ETag", etagFn(body, "utf8"));
    if (req.fresh) {
      res.status(304).end();
      return res;
    }
    const done = (err: Error | null, out: Buffer) => {
      if (err) return void (req.acceptsEncodings("identity") ? plain(value) : res.status(500).end());
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.setHeader("Content-Encoding", encoding);
      res.setHeader("Content-Length", out.length);
      res.end(out);
    };
    // Off the main thread, at fast settings (brotli 4 and gzip 5 take a few ms for 2 MB).
    if (encoding === "br") {
      zlib.brotliCompress(body, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: body.length } }, done);
    } else zlib.gzip(body, { level: 5 }, done);
    return res;
  };
  next();
}
