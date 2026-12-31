// Link previews for pasted URLs and bookmarks: the
// page's title, description, icon and image, read from its <head>. Fetched with the
// agent's safe downloader, which refuses private addresses and pins each connection.
import { Router } from "express";
import { safeDownload } from "./agent/safefetch.ts";
import { WindowLimiter } from "./agent/ratelimit.ts";

export const linkPreviewRouter = Router();

export type LinkPreview = { url: string; title: string; description: string; icon: string; image: string };

const cache = new Map<string, { at: number; value: LinkPreview }>();
const TTL = 60 * 60 * 1000;
const MAX_URL_LENGTH = 4096;
const MAX_ASSET_URL = 2048;
const previewLimit = new WindowLimiter(60, 60_000);

function decode(s: string) {
  return s
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/\s+/g, " ")
    .trim();
}

function attr(tag: string, name: string) {
  const m = new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, "i").exec(tag);
  return m ? decode(m[2] ?? m[3] ?? m[4] ?? "") : "";
}

/** Title, description, icon and image from a page's HTML. */
export function parsePreview(html: string, url: string): LinkPreview {
  const head = html.slice(0, 300_000);
  const metas = head.match(/<meta\b[^>]*>/gi) ?? [];
  const meta = (...keys: string[]) => {
    for (const k of keys)
      for (const t of metas) if ((attr(t, "property") || attr(t, "name")).toLowerCase() === k) return attr(t, "content");
    return "";
  };
  const abs = (u: string) => {
    try {
      if (!u) return "";
      const asset = new URL(u, url);
      return /^https?:$/.test(asset.protocol) && !asset.username && !asset.password ? asset.href.slice(0, MAX_ASSET_URL) : "";
    } catch {
      return "";
    }
  };
  const links = head.match(/<link\b[^>]*>/gi) ?? [];
  const iconTag = links.find((t) => /(^|\s)(icon|shortcut icon|apple-touch-icon)(\s|$)/i.test(attr(t, "rel")));
  const titleTag = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(head)?.[1] ?? "";
  const host = new URL(url).hostname;
  return {
    url,
    title: (meta("og:title", "twitter:title") || decode(titleTag) || host).slice(0, 300),
    description: meta("og:description", "twitter:description", "description").slice(0, 500),
    icon: abs(iconTag ? attr(iconTag, "href") : "/favicon.ico"),
    image: abs(meta("og:image", "twitter:image")),
  };
}

function youtubeVideo(u: URL) {
  if (u.port) return null;
  const host = u.hostname.replace(/^www\./, "");
  let id: string | null | undefined;
  if (host === "youtu.be") id = /^\/([\w-]+)\/?$/.exec(u.pathname)?.[1];
  else if (["youtube.com", "m.youtube.com", "music.youtube.com", "youtube-nocookie.com"].includes(host)) {
    id = u.pathname === "/watch" ? u.searchParams.get("v") : /^\/(?:embed|shorts|live)\/([\w-]+)\/?$/.exec(u.pathname)?.[1];
  }
  return id && /^[\w-]{11}$/.test(id) ? `https://www.youtube.com/watch?v=${id}` : null;
}

export async function fetchPreview(u: URL, download = safeDownload): Promise<LinkPreview> {
  // Use only the video ID for metadata. The editor keeps the pasted URL,
  // including its timestamp or playlist, as the actual link.
  const video = youtubeVideo(u);
  if (video) {
    try {
      const result = await download(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(video)}`, {
        maxBytes: 64 * 1024, timeoutMs: 3000, maxRedirects: 0,
      });
      const info = JSON.parse(result.data.toString("utf8"));
      if (typeof info?.title === "string" && info.title.trim()) {
        return {
          url: u.href, title: info.title.trim().slice(0, 300),
          description: typeof info.author_name === "string" ? info.author_name.slice(0, 500) : "",
          icon: "/youtube.svg",
          image: typeof info.thumbnail_url === "string" && info.thumbnail_url.startsWith("https://i.ytimg.com/") ? info.thumbnail_url.slice(0, MAX_ASSET_URL) : "",
        };
      }
    } catch {
      // A disabled embed can still have a public HTML title.
    }
  }
  const got = await download(video ?? u.href, { maxBytes: 2 * 1024 * 1024, timeoutMs: video ? 5000 : 8000 });
  const preview = /html/i.test(got.contentType)
    ? parsePreview(got.data.toString("utf8"), got.finalUrl)
    : { url: u.href, title: (got.name || u.hostname).slice(0, 300), description: "", icon: "", image: "" };
  return video ? { ...preview, url: u.href, icon: "/youtube.svg" } : preview;
}

linkPreviewRouter.get("/link-preview", async (req, res) => {
  const url = typeof req.query.url === "string" ? req.query.url : "";
  let u: URL;
  try {
    if (url.length > MAX_URL_LENGTH) throw new Error();
    u = new URL(url);
    if (!/^https?:$/.test(u.protocol) || u.username || u.password) throw new Error();
    u.hash = "";
  } catch {
    return res.status(400).json({ error: "That is not a valid URL" });
  }
  const hit = cache.get(u.href);
  if (hit && Date.now() - hit.at < TTL) return res.json(hit.value);
  const limited = previewLimit.hit(req.user!.id);
  if (limited.limited) {
    res.set("Retry-After", String(Math.max(1, Math.ceil((limited.reset - Date.now()) / 1000))));
    return res.status(429).json({ error: "Too many link previews. Try again shortly." });
  }
  let value: LinkPreview;
  try {
    value = await fetchPreview(u);
  } catch {
    // Unreachable or refused: still a usable bookmark, titled with the address.
    return res.json({ url: u.href, title: u.hostname, description: "", icon: "", image: "" });
  }
  cache.set(u.href, { at: Date.now(), value });
  if (cache.size > 500) cache.delete(cache.keys().next().value!);
  res.json(value);
});
