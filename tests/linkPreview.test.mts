import { test } from "node:test";
import assert from "node:assert/strict";
import { fetchPreview, parsePreview } from "../server/features/linkPreview.ts";

function response(finalUrl: string, body: string, contentType = "text/html") {
  return { data: Buffer.from(body), contentType, name: "file", finalUrl };
}

const id = "aBc_123-XyZ";
const video = "https://www.youtube.com/watch?v=" + id;

test("YouTube variants use only the video ID for oEmbed and retain the original destination", async () => {
  for (const url of [video + "&list=private&t=42", "https://youtu.be/" + id + "?si=abc",
    "https://m.youtube.com/shorts/" + id, "https://www.youtube-nocookie.com/embed/" + id, "https://youtube.com/live/" + id]) {
    const calls: string[] = [];
    const preview = await fetchPreview(new URL(url), async endpoint => {
      calls.push(endpoint);
      return response(endpoint, JSON.stringify({
        title: "Cats & dogs", author_name: "Shelter", html: "<iframe/>", thumbnail_url: "https://i.ytimg.com/vi/" + id + "/hqdefault.jpg",
      }), "application/json");
    });
    assert.deepEqual(calls, ["https://www.youtube.com/oembed?format=json&url=" + encodeURIComponent(video)]);
    assert.deepEqual(preview, {
      url, title: "Cats & dogs", description: "Shelter", icon: "/youtube.svg", image: "https://i.ytimg.com/vi/" + id + "/hqdefault.jpg",
    });
  }
});

test("YouTube falls back to public HTML if embedding is disabled or metadata is invalid", async () => {
  for (const failure of [null, "malformed", '{"title":""}']) {
    const calls: string[] = [];
    const preview = await fetchPreview(new URL(video + "&t=3"), async endpoint => {
      calls.push(endpoint);
      if (calls.length === 1) {
        if (failure === null) throw new Error("oEmbed unavailable");
        return response(endpoint, failure, "application/json");
      }
      return response(endpoint, '<meta property="og:title" content="Cats &amp; dogs">');
    });
    assert.equal(calls.length, 2);
    assert.equal(calls[1], video);
    assert.equal(preview.title, "Cats & dogs");
    assert.equal(preview.icon, "/youtube.svg");
  }
});

test("unrelated domains and non-video URLs use the regular title and favicon path", async () => {
  for (const host of ["www.youtube.com.example.org", "example.org", "youtube.com"]) {
    const url = new URL("https://" + host + (host === "youtube.com" ? "/playlist?list=" : "/watch?v=") + id);
    const preview = await fetchPreview(url, async endpoint => {
      assert.equal(endpoint, url.href);
      return response(endpoint, '<title>Title</title><link rel="icon" href="/icon.png"><meta property="og:image" content="data:example">');
    });
    assert.equal(preview.title, "Title");
    assert.equal(preview.icon, url.origin + "/icon.png");
    assert.equal(preview.image, "");
  }
});

test("preview metadata URLs and fallback titles are bounded", async () => {
  const longUrl = "https://example.org/" + "a".repeat(4000);
  const preview = parsePreview(
    `<meta property="og:image" content="${longUrl}"><link rel="icon" href="${longUrl}">`,
    "https://example.org/",
  );
  assert.ok(preview.icon.length <= 2048);
  assert.ok(preview.image.length <= 2048);
  const fallback = await fetchPreview(new URL("https://example.org/file.bin"), async () =>
    ({ data: Buffer.from("x"), contentType: "application/octet-stream", name: "n".repeat(1000), finalUrl: "https://example.org/file.bin" }));
  assert.equal(fallback.title.length, 300);
});

test("exporting old bookmarks, embeds and mentions keeps only web links clickable", async () => {
  const { ServerBlockNoteEditor } = await import("@blocknote/server-util");
  const { getDocument } = await import("@blocknote/server-util/dom");
  const { schema } = await import("../shared/schema.ts");
  const editor = ServerBlockNoteEditor.create({ schema }, getDocument());
  for (const url of ["https://example.org/", "javascript:void(0)", "file:///example.txt"]) {
    const props = { url, title: "Example" };
    const html = await editor.blocksToHTMLLossy([
      { type: "bookmark", props }, { type: "embed", props },
      { type: "paragraph", content: [{ type: "linkMention", props }] },
    ]);
    const root = getDocument().createElement("div");
    root.innerHTML = html;
    const links = Array.from(root.querySelectorAll("a[href]"), a => a.getAttribute("href"));
    assert.deepEqual(links, url.startsWith("https:") ? [url, url, url] : []);
  }
});
