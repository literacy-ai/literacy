import assert from "node:assert/strict";
import test from "node:test";
import { appLink, cleanBlocks, cleanPage, cleanSchema, safeUrl, standIn, type Ctx } from "../server/features/publicClean.ts";
import { publicCache } from "../server/features/publicCache.ts";
import { visitorKey } from "../server/features/publishConfig.ts";
import type { DatabaseSchema, Page } from "../shared/types.ts";

const APP = "https://app.example.com";
const PUBLIC = "pub0000000000001";
const SECRET = "sec0000000000001";
const t = (text: string, styles: Record<string, unknown> = {}) => ({ type: "text", text, styles });

function ctx(over: Partial<Ctx> = {}): Ctx & { files: string[] } {
  const files: string[] = [];
  return {
    app: APP,
    page: (id) => (id === PUBLIC ? `/p/${PUBLIC}` : null),
    user: (id) => (id === "acct-ada" ? "u1" : null),
    file: (url) => {
      const name = /^\/uploads\/([a-z0-9]{16}\.png)$/.exec(url)?.[1];
      if (!name) return null;
      files.push(name);
      return `/p/${PUBLIC}/f/${name}`;
    },
    databases: new Set([PUBLIC]),
    files,
    ...over,
  };
}
const clean = (blocks: unknown[], c = ctx()) => cleanBlocks(blocks, c);
const json = (blocks: unknown[], c = ctx()) => JSON.stringify(clean(blocks, c));

test("text keeps its styles and colors; unknown styles, props and fields are dropped", () => {
  const [p] = clean([
    { id: "b1", type: "paragraph", props: { textColor: "red", textAlignment: "center", secret: "x", backgroundColor: "evil" },
      content: [t("<b>&", { bold: true, comment: "thread-1", textColor: "blue" }), t(" שלום", { italic: true, fontSize: "99px" })], extra: "x" },
  ]);
  assert.deepEqual(p, {
    id: "b1", type: "paragraph", props: { textColor: "red", textAlignment: "center", backgroundColor: "default" },
    content: [t("<b>&", { bold: true, textColor: "blue" }), t(" שלום", { italic: true })], children: [],
  });
});

test("unsafe links lose their address, app links go to public pages only", () => {
  const out = json([{ type: "paragraph", content: [
    { type: "link", href: "javascript:alert(1)", content: [t("bad")] },
    { type: "link", href: "https://example.com/x?a=1&b=2", content: [t("good")] },
    { type: "link", href: `${APP}/p/${PUBLIC}`, content: [t("internal")] },
    { type: "link", href: `/p/${SECRET}`, content: [t("secret link")] },
  ] }]);
  assert.doesNotMatch(out, /javascript:/);
  assert.match(out, /"href":"https:\/\/example\.com\/x\?a=1&b=2"/);
  assert.match(out, /"href":"\/p\/pub0000000000001"/);
  assert.match(out, /secret link/);
  assert.doesNotMatch(out, new RegExp(SECRET));
  assert.equal(safeUrl("data:text/html,x"), null);
  assert.equal(safeUrl("https://user:pw@example.com"), null);
});

test("mentions: public pages stay, private pages and people give nothing away", () => {
  const [p] = clean([{ type: "paragraph", content: [
    { type: "pageMention", props: { pageId: PUBLIC } },
    { type: "pageMention", props: { pageId: SECRET } },
    { type: "mention", props: { user: "acct-ada" } },
    { type: "mention", props: { user: "acct-stranger" } },
    { type: "dateMention", props: { date: "2030-01-02", time: "09:00", reminder: "1d", tz: "Europe/Paris", user: "acct-ada" } },
  ] }]);
  assert.deepEqual(p.content, [
    { type: "pageMention", props: { pageId: PUBLIC } },
    t("Private page", { textColor: "gray" }),
    { type: "mention", props: { user: "u1" } },
    t("@Unknown user"),
    { type: "dateMention", props: { date: "2030-01-02", time: "09:00", reminder: "", tz: "", user: "" } },
  ]);
});

test("media: uploads through the page's file route, safe outside addresses, never the app itself", () => {
  const c = ctx();
  const out = clean([
    { type: "image", props: { url: "/uploads/aaaaaaaaaaaaaaaa.png", caption: "A <cap>", previewWidth: 300, crop: "100,0,900,1000" } },
    { type: "image", props: { url: `${APP}/api/pages` }, children: [{ type: "paragraph", content: [t("kept child")] }] },
    { type: "video", props: { url: "https://cdn.example.com/v.mp4" } },
    { type: "file", props: { url: "javascript:alert(1)", name: "x" } },
    { type: "audio", props: { url: "/uploads/../../etc/passwd" } },
  ], c);
  assert.deepEqual(out.map((b) => [b.type, b.props.url ?? b.content?.[0]?.text]), [
    ["image", `/p/${PUBLIC}/f/aaaaaaaaaaaaaaaa.png`],
    ["paragraph", "kept child"],
    ["video", "https://cdn.example.com/v.mp4"],
  ]);
  assert.equal(out[0].props.caption, "A <cap>");
  assert.deepEqual(c.files, ["aaaaaaaaaaaaaaaa.png"]);
});

test("pages, embeds, callouts and tables", () => {
  const out = clean([
    { type: "page", props: { pageId: SECRET, display: "embedded" } },
    { type: "page", props: { pageId: PUBLIC, display: "embedded", viewId: "v1" } },
    { type: "page", props: { pageId: PUBLIC, display: "embedded" } },
    { type: "embed", props: { url: "https://www.youtube.com/watch?v=x", height: 300 } },
    { type: "embed", props: { url: `${APP}/p/${PUBLIC}` } },
    { type: "bookmark", props: { url: "https://example.org/a", title: "A", image: `${APP}/uploads/x`, icon: "https://example.org/favicon.ico" } },
    { type: "callout", props: { emoji: "/uploads/cccccccccccccccc.png", backgroundColor: "yellow" }, content: [t("careful")] },
    { type: "callout", props: { emoji: "javascript:x" }, content: [t("x")] },
    { type: "table", content: { type: "tableContent", headerRows: 1, rows: [{ cells: [{ type: "tableCell", props: { colspan: 2, onclick: "x" }, content: [{ type: "pageMention", props: { pageId: SECRET } }] }] }] } },
    { type: "madeUpBlock", props: { x: 1 }, content: [t("its text")] },
  ], ctx({ databases: new Set() }));
  assert.equal(out[0].type, "paragraph");
  assert.deepEqual(out[0].content, [t("Private page", { textColor: "gray" })]);
  // Not public with its rows here: a link instead of the table.
  assert.deepEqual(out[1].props, { pageId: PUBLIC, display: "link", viewId: "v1" });
  assert.equal(out[3].type, "embed");
  assert.equal(out[3].props.url, "https://www.youtube.com/watch?v=x");
  assert.equal(out[4].type, "bookmark");
  assert.deepEqual(out[4].props, { url: "https://example.org/a", title: "A", image: "", icon: "https://example.org/favicon.ico" });
  assert.equal(out[5].props.emoji, `/p/${PUBLIC}/f/cccccccccccccccc.png`);
  assert.equal(out[6].props.emoji, "💡");
  assert.deepEqual(out[7].content.rows[0].cells[0], { type: "tableCell", props: { colspan: 2 }, content: [t("Private page", { textColor: "gray" })] });
  assert.deepEqual(out[8], { id: undefined, type: "paragraph", props: {}, content: [t("its text")], children: [] });
  assert.equal(out.length, 9);
});

test("app links however they are written never reveal a private page", () => {
  for (const href of [
    `https://APP.example.com/p/${SECRET}`,
    `https://app.example.com:443/p/${SECRET}`,
    ` https://app.example.com/p/${SECRET}`,
    `https://app.example.com/./p/${SECRET}`,
    `https://app.example.com\\p\\${SECRET}`,
    `http://app.example.com/p/${SECRET}`,
    `/p/${SECRET}`,
    `p/${SECRET}`,
  ]) {
    assert.ok(appLink(href, APP), href);
    for (const c of [
      [{ type: "paragraph", content: [{ type: "link", href, content: [t("x")] }] }],
      [{ type: "paragraph", content: [{ type: "linkMention", props: { url: href, title: "x" } }] }],
      [{ type: "bookmark", props: { url: href } }],
      [{ type: "embed", props: { url: href } }],
    ]) assert.doesNotMatch(json(c), new RegExp(SECRET), `${href} ${c[0].type}`);
  }
  // Other app addresses lead nowhere; public pages go to their public copy; the rest of the web stays.
  assert.doesNotMatch(json([{ type: "paragraph", content: [{ type: "link", href: `${APP}/settings`, content: [t("x")] }] }]), /settings/);
  assert.match(json([{ type: "paragraph", content: [{ type: "link", href: `HTTPS://app.example.com:443/p/${PUBLIC}`, content: [t("x")] }] }]), /"href":"\/p\/pub0000000000001"/);
  assert.equal(appLink("https://example.org/p/x", APP), null);
  assert.match(json([{ type: "paragraph", content: [{ type: "link", href: "https://example.org/p/abc", content: [t("x")] }] }]), /example\.org\/p\/abc/);
});

test("databases leave out people, templates, reminders and private relations", () => {
  const schema: DatabaseSchema = {
    pageId: "db00000000000001",
    properties: [
      { id: "title", name: "Name", type: "text" },
      { id: "s", name: "Status", type: "select", options: [{ id: "o1", name: "Done", color: "green" }] },
      { id: "who", name: "Owner", type: "person" },
      { id: "by", name: "Made by", type: "created_by" },
      { id: "rel", name: "Related", type: "relation", relationDatabaseId: "db00000000000002" },
      { id: "d", name: "Due", type: "date" },
    ],
    views: [{
      id: "v", name: "T", type: "board", groupBy: "who", hiddenGroups: ["acct-ada"], groupOrder: ["acct-ada", ""],
      filters: [{ propId: "who", op: "contains", value: ["acct-ada"] }, { propId: "rel", op: "contains", value: [PUBLIC, SECRET] }, { propId: "rel", op: "contains", value: SECRET as any }],
      sorts: [{ propId: "by", dir: "asc" }], hidden: ["who"], widths: { who: 100, s: 80 }, order: ["who", "s"], calcs: { who: "count_all" }, defaultTemplate: "tpl0000000000001",
      colors: [{ id: "c", filter: { propId: "who", op: "is_empty" }, color: "red", apply: "row" }],
      advanced: { op: "or", items: [{ propId: "who", op: "is_empty" }, { op: "and", items: [{ propId: "s", op: "is_not_empty" }] }] },
      linked: { "host.block": { filters: [{ propId: "who", op: "is_empty" }], sorts: [], groupBy: "rel", hiddenGroups: [SECRET, PUBLIC, ""], groupOrder: ["", SECRET, PUBLIC] } },
    }],
    tasks: { assignee: "who" } as any,
  };
  const out = cleanSchema(schema, (id) => id === PUBLIC);
  assert.deepEqual(out.properties.map((p) => p.id), ["title", "s", "rel", "d"]);
  assert.equal((out as any).tasks, undefined);
  const [v] = out.views;
  assert.equal(v.groupBy, undefined);
  assert.equal(v.hiddenGroups, undefined);
  assert.equal(v.groupOrder, undefined);
  assert.deepEqual(v.filters, [{ propId: "rel", op: "contains", value: [PUBLIC] }, { propId: "rel", op: "contains", value: [] }]);
  // Private databases' ids: a stand-in of the same shape, the same each time.
  assert.equal(out.pageId, standIn(schema.pageId));
  assert.match(out.pageId, /^[a-z0-9]{16}$/);
  assert.equal(out.properties.find((p) => p.id === "rel")!.relationDatabaseId, standIn("db00000000000002"));
  assert.equal(cleanSchema(schema, (id) => id === PUBLIC || id === schema.pageId).pageId, schema.pageId);
  assert.deepEqual(v.sorts, []);
  assert.deepEqual([v.hidden, v.widths, v.order, v.calcs], [[], { s: 80 }, ["s"], {}]);
  assert.equal(v.defaultTemplate, undefined);
  assert.deepEqual(v.colors, []);
  assert.deepEqual(v.advanced, { op: "or", items: [{ op: "and", items: [{ propId: "s", op: "is_not_empty" }] }] });
  assert.deepEqual(v.linked!["host.block"].filters, []);
  assert.deepEqual(v.linked!["host.block"].hiddenGroups, [PUBLIC, ""]);
  assert.deepEqual(v.linked!["host.block"].groupOrder, ["", PUBLIC]);
  assert.doesNotMatch(JSON.stringify(out), /acct-ada|tpl0000|sec0000|db0000/);

  const row = {
    id: "row0000000000001", parentId: schema.pageId, databaseId: schema.pageId, kind: "page", title: "Row", icon: "/uploads/dddddddddddddddd.png", cover: `${APP}/uploads/x.png`,
    props: { s: "o1", who: ["acct-ada"], by: "acct-ada", rel: [PUBLIC, SECRET], d: { start: "2030-01-02", reminder: "1d", tz: "UTC", by: "acct-ada" }, gone: "old" },
    createdBy: "acct-ada", updatedBy: "acct-ada", createdAt: 1, updatedAt: 2, workspaceId: "ws1", isTemplate: false, isPrivate: true, deletedAt: null,
  } as unknown as Page;
  const r = cleanPage(row, out, (id) => id === PUBLIC, APP);
  assert.deepEqual(r.props, { s: "o1", rel: [PUBLIC], d: { start: "2030-01-02" } });
  assert.equal(r.icon, "/p/row0000000000001/f/dddddddddddddddd.png");
  assert.equal(r.cover, null);
  assert.deepEqual([r.createdBy, r.updatedBy, r.isPrivate, (r as any).workspaceId], [null, null, false, undefined]);
  assert.deepEqual([r.parentId, r.databaseId], [standIn(schema.pageId), standIn(schema.pageId)]);
  assert.equal(cleanPage({ ...row, parentId: SECRET, databaseId: null }, null, () => false, APP).parentId, standIn(SECRET));
  assert.equal(cleanPage({ ...row, parentId: null, databaseId: null }, null, () => false, APP).parentId, null);
});

test("rate limits count IPv6 by /64 and IPv4 by address", () => {
  assert.equal(visitorKey("203.0.113.7"), "203.0.113.7");
  assert.equal(visitorKey("::ffff:203.0.113.7"), "::ffff:203.0.113.7");
  assert.equal(visitorKey("2001:db8:1:2:aaaa::1"), "2001:db8:1:2::/64");
  assert.equal(visitorKey("2001:DB8:0001:0002:ffff:ffff:ffff:ffff"), "2001:db8:1:2::/64");
  assert.equal(visitorKey("2001:db8::1"), "2001:db8:0:0::/64");
  assert.equal(visitorKey("::1"), "0:0:0:0::/64");
});

test("the cache forgets one workspace's pages, and never keeps a copy made before they changed", () => {
  const copy = (ws: string) => ({ json: "{}", workspaceId: ws, files: new Set<string>() });
  publicCache.clear();
  let gen = publicCache.generation();
  publicCache.set("a1", copy("A"), gen);
  publicCache.set("b1", copy("B"), gen);
  publicCache.clear("A");
  assert.equal(publicCache.get("a1"), undefined);
  assert.ok(publicCache.get("b1"));
  // Started before A changed: not kept. B's pages are unaffected by A's change.
  publicCache.set("a2", copy("A"), gen);
  publicCache.set("b2", copy("B"), gen);
  assert.equal(publicCache.get("a2"), undefined);
  assert.ok(publicCache.get("b2"));
  gen = publicCache.generation();
  publicCache.set("a3", copy("A"), gen);
  assert.ok(publicCache.get("a3"));
  // Not knowing the workspace forgets everything.
  publicCache.clear(undefined);
  publicCache.set("b3", copy("B"), gen);
  assert.deepEqual(["a3", "b1", "b2", "b3"].map((k) => publicCache.get(k)), [undefined, undefined, undefined, undefined]);
});
