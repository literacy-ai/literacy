import { checkSearchFilters } from "./search-filters.ts";
// Calls every MCP tool through a real MCP client (Streamable HTTP) and checks
// the effect. Used by tests/e2e/agent.spec.ts, and runnable on its own against
// a disposable test server:  BASE=http://localhost:3100 npx tsx tests/agent/mcp-tools.ts
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

export const ALL_TOOLS = [
  "whoami",
  "list_users",
  "search",
  "fetch",
  "recent_pages",
  "list_pages",
  "get_page",
  "create_page",
  "update_page",
  "move_page",
  "trash_page",
  "restore_page",
  "delete_page_permanently",
  "list_trash",
  "set_favorite",
  "list_favorites",
  "bulk_pages",
  "convert_page_to_database",
  "manage_comment",
  "replace_page_content",
  "edit_page",
  "insert_blocks",
  "move_blocks",
  "update_block",
  "delete_blocks",
  "create_database",
  "get_database",
  "query_database",
  "create_database_rows",
  "update_database_row",
  "delete_database_rows",
  "add_database_property",
  "update_database_property",
  "delete_database_property",
  "add_database_view",
  "update_database_view",
  "delete_database_view",
  "list_comments",
  "add_comment",
  "reply_to_comment",
  "resolve_comment",
  "list_templates",
  "list_page_history",
  "restore_page_version",
  "upload_file",
  "download_file",
  "list_notifications",
  "mark_notifications_read",
  "archive_notifications",
  "follow_page",
  "get_page_sharing",
  "share_page",
  "update_page_access",
  "set_general_access",
  "publish_page",
  "unpublish_page",
];

const EDITS = ["replace_page_content", "insert_blocks", "move_blocks", "update_block", "delete_blocks", "edit_page"];
/** Tools that also answer with structured content. */
const STRUCTURED = ["get_page", "upload_file", "download_file", "restore_page_version", ...EDITS];

/** Sign in with the dev login and return the session cookie. */
export async function devLogin(base: string, name: string): Promise<string> {
  const r = await fetch(`${base}/auth/dev`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name }) });
  assert.equal(r.status, 200, "dev login");
  const c = r.headers.get("set-cookie")!;
  return c.split(";")[0];
}

export async function createToken(base: string, cookie: string, name = "test"): Promise<string> {
  const r = await fetch(`${base}/api/tokens`, { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ name }) });
  assert.equal(r.status, 200, "create token");
  return (await r.json()).token;
}

export async function connect(base: string, token: string) {
  const client = new Client({ name: "literacy-test", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  await client.connect(transport);
  return client;
}

export type Tool = (name: string, args?: Record<string, unknown>) => Promise<any>;

/** Call a tool; parse the JSON text result. Throws on isError unless allowError. */
export function toolCaller(client: Client, used?: Set<string>) {
  const raw = async (name: string, args: Record<string, unknown> = {}) => {
    used?.add(name);
    return client.callTool({ name, arguments: args }) as Promise<any>;
  };
  const call: Tool = async (name, args = {}) => {
    const r = await raw(name, args);
    const texts = (r.content as any[]).map((c) => c.text as string);
    if (r.isError) throw new Error(`${name} failed: ${texts.join("\n")}`);
    if (STRUCTURED.includes(name)) {
      assert.equal(texts.length, 1);
      assert.deepEqual(r.structuredContent, JSON.parse(texts[0]));
      return r.structuredContent;
    }
    try {
      return JSON.parse(texts[0]);
    } catch {
      return texts[0];
    }
  };
  const fail = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await raw(name, args);
    assert.ok(r.isError, `${name} should fail but returned ${JSON.stringify(r.content)}`);
    return (r.content as any[]).map((c) => c.text).join("\n") as string;
  };
  const getPage = (id: string, format = "both") => call("get_page", { page_id: id, content_format: format });
  return { raw, call, fail, getPage };
}

const PNG_1PX = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function flat(blocks: any[]): any[] {
  return blocks.flatMap((b) => [b, ...flat(b.children ?? [])]);
}
const textOf = (b: any) => (typeof b.content === "string" ? b.content : Array.isArray(b.content) ? b.content.map((c: any) => c.text ?? "").join("") : "");

async function exercisePageEdits(A: ReturnType<typeof toolCaller>) {
  const { id: page_id } = await A.call("create_page", {
    title: "Section editing",
    private: true,
    markdown: "# Start\n\n## First\n\nAlpha\n\n### Detail\n\nBeta\n\n## Next\n\nGamma",
  });
  const initial = await A.getPage(page_id);
  const ids = initial.blocks.map((b: any) => b.id);
  const [start, first, alpha, detail, beta, next, gamma] = ids;

  assert.ok(initial.revision);
  // Without content, still the revision to edit with.
  const bare = await A.getPage(page_id, "none");
  assert.equal(bare.revision, initial.revision);
  assert.equal(bare.markdown, undefined);
  assert.equal(bare.blocks, undefined);
  const section = await A.call("get_page", { page_id, section_id: first, limit: 2 });
  assert.deepEqual(section.blockIds, [first, alpha]);
  assert.equal(section.nextOffset, 2);
  const tail = await A.call("get_page", { page_id, section_id: first, offset: section.nextOffset, limit: 3 });
  assert.deepEqual(tail.blockIds, [detail, beta]);
  assert.equal(tail.nextOffset, null);
  assert.equal(tail.revision, initial.revision);
  const subset = await A.call("get_page", { page_id, offset: 2, limit: 1, content_format: "both" });
  assert.match(subset.markdown, /Alpha/);
  assert.doesNotMatch(subset.markdown, /First|Detail/);
  assert.deepEqual(subset.blocks, [initial.blocks[2]]);
  await A.fail("get_page", { page_id, section_id: alpha });
  await A.fail("get_page", { page_id, section_id: "missing" });

  // A revision from a partial read protects the entire page.
  await A.call("insert_blocks", { page_id, if_revision: tail.revision, markdown: "Footer" });
  let current = await A.getPage(page_id);
  assert.notEqual(current.revision, initial.revision);
  const stale = async (name: string, args: Record<string, unknown>) => {
    assert.match(await A.fail(name, { page_id, ...args, if_revision: initial.revision }), /revision|stale|changed|conflict/i);
  };
  await stale("insert_blocks", { markdown: "Duplicate" });
  const edit = async (name: string, args: Record<string, unknown>) => {
    await stale(name, args);
    const if_revision = current.revision;
    const result = await A.call(name, { page_id, ...args, if_revision });
    current = await A.getPage(page_id);
    assert.equal(result.revision, current.revision, `${name} returns the page's new revision`);
    assert.notEqual(current.revision, if_revision, name);
    return result;
  };
  const { blockIds: [child] } = await edit("insert_blocks", { parent_block_id: alpha, markdown: "Keep me" });
  await edit("update_block", { block_id: alpha, markdown: "Updated" });
  const move = await edit("move_blocks", { block_ids: [alpha, beta], after_block_id: gamma });
  assert.deepEqual(move.blockIds, [alpha, beta]);
  assert.deepEqual(current.blocks.slice(0, 7).map((b: any) => b.id), [start, first, detail, next, gamma, alpha, beta]);
  assert.equal(textOf(current.blocks[5]), "Updated");
  assert.equal(current.blocks[5].children[0].id, child);
  // Cycles and unknown destinations must not detach the source subtree.
  await A.fail("move_blocks", { page_id, block_ids: [alpha], parent_block_id: child });
  await A.fail("move_blocks", { page_id, block_ids: [alpha], before_block_id: "missing" });
  assert.deepEqual((await A.getPage(page_id)).blocks, current.blocks);
  await edit("move_blocks", { block_ids: [beta], parent_block_id: alpha, at: "start" });
  assert.deepEqual(current.blocks[5].children.map((b: any) => b.id), [beta, child]);
  await edit("move_blocks", { block_ids: [beta], before_block_id: first });
  assert.equal(current.blocks[1].id, beta);
  await edit("delete_blocks", { block_ids: [beta] });
  assert.ok(!flat(current.blocks).some((b) => b.id === beta));
  await edit("upload_file", { base64: PNG_1PX, filename: "revision.png" });
  assert.equal(current.attachments.length, 1);
  await edit("replace_page_content", { markdown: "Done" });
  assert.equal(current.markdown.trim(), "Done");

  // Edits in a row need no read in between.
  let { revision, blockIds: [one] } = await A.call("replace_page_content", { page_id, if_revision: current.revision, markdown: "One\n\nTwo" });
  for (const markdown of ["1", "2", "3"]) ({ revision } = await A.call("update_block", { page_id, block_id: one, markdown, if_revision: revision }));
  ({ revision } = await A.call("update_block", { page_id, block_id: one, props: { textColor: "red" }, if_revision: revision }));

  // Resizing media: an image or video's width and an embed's height, in pixels.
  const media = await A.call("insert_blocks", { page_id, if_revision: revision, blocks: [
    { type: "image", props: { url: "https://example.com/a.png", caption: "Kept" } },
    { type: "video", props: { url: "https://example.com/a.mp4" } },
    { type: "embed", props: { url: "https://www.youtube.com/watch?v=abc" } },
  ] });
  const [image, video, embed] = media.blockIds;
  const propsOf = async (id: string) => flat((await A.getPage(page_id, "blocks")).blocks).find((b) => b.id === id).props;
  ({ revision } = await A.call("update_block", { page_id, block_id: image, props: { previewWidth: 320 }, if_revision: media.revision }));
  assert.equal((await propsOf(image)).previewWidth, 320);
  assert.equal((await propsOf(image)).caption, "Kept");
  ({ revision } = await A.call("edit_page", { page_id, if_revision: revision, operations: [
    { action: "update", block_id: video, props: { previewWidth: 480 } },
    { action: "update", block_id: embed, props: { height: 240 } },
  ] }));
  assert.equal((await propsOf(video)).previewWidth, 480);
  assert.equal((await propsOf(embed)).height, 240);
  for (const [block_id, props] of [[image, { previewWidth: "320px" }], [image, { previewWidth: 10 }], [video, { previewWidth: 12.5 }], [embed, { height: 5000 }]] as const) {
    assert.match(await A.fail("update_block", { page_id, block_id, props }), /whole number of pixels/);
  }
  assert.match(await A.fail("insert_blocks", { page_id, blocks: [{ type: "image", props: { url: "https://example.com/b.png", previewWidth: -1 } }] }), /whole number of pixels/);
  // null goes back to the natural size.
  ({ revision } = await A.call("update_block", { page_id, block_id: image, props: { previewWidth: null }, if_revision: revision }));
  assert.equal((await propsOf(image)).previewWidth, undefined);
  assert.equal((await propsOf(image)).caption, "Kept");
  ({ revision } = await A.call("delete_blocks", { page_id, block_ids: [image, video, embed], if_revision: revision }));

  // Several changes in one call.
  const batch = await A.call("edit_page", { page_id, if_revision: revision, operations: [
    { action: "insert", at: "start", blocks: [{ id: "made-here", type: "heading", props: { level: 2 }, content: "Plan" }] },
    { action: "insert", after_block_id: "made-here", markdown: "First\n\nSecond" },
    { action: "update", block_id: one, markdown: "**Changed**" },
    { action: "update", block_id: one, props: { textAlignment: "right" } },
    { action: "move", block_ids: [one], before_block_id: "made-here" },
  ] });
  current = await A.getPage(page_id);
  assert.equal(batch.revision, current.revision);
  assert.deepEqual(current.blocks.map(textOf), ["Changed", "Plan", "First", "Second", "Two"]);
  assert.equal(current.blocks[0].id, one);
  assert.equal(current.blocks[0].props.textAlignment, "right", "a later operation sees what an earlier one did");
  assert.ok(current.blocks[0].content[0].styles.bold);
  assert.deepEqual(batch.results.map((r: any) => r.blockIds), [["made-here"], [current.blocks[2].id, current.blocks[3].id], [one], [one], [one]]);
  // One bad operation stops all of them.
  const two = current.blocks[4].id;
  for (const [bad, message] of [
    [{ action: "delete", block_ids: ["missing"] }, /Operation 2: Block missing not found/],
    [{ action: "update", block_id: two }, /Operation 2: Give markdown/],
    [{ action: "insert", block_id: two, markdown: "x" }, /Operation 2: insert takes .*not block_id/],
    [{ action: "insert", after_block_id: two, before_block_id: two, markdown: "x" }, /Operation 2: Give one destination/],
    [{ action: "move", block_ids: [two], after_block_id: two }, /Operation 2: Choose an anchor/],
  ] as const) {
    assert.match(await A.fail("edit_page", { page_id, operations: [{ action: "delete", block_ids: [one] }, bad] }), message);
  }
  assert.match(await A.fail("edit_page", { page_id, if_revision: revision, operations: [{ action: "delete", block_ids: [one] }] }), /revision changed/);
  assert.equal((await A.getPage(page_id)).revision, current.revision, "failed edits change nothing");
  // Deleting everything leaves an empty line, which the next insert replaces.
  await A.call("edit_page", { page_id, operations: [{ action: "delete", block_ids: current.blocks.map((b: any) => b.id) }, { action: "insert", markdown: "Fresh" }] });
  current = await A.getPage(page_id);
  assert.deepEqual(current.blocks.map(textOf), ["Fresh"]);

  // Tables come back short and can be sent back as they are.
  const table = await A.call("replace_page_content", { page_id, blocks: [{ type: "table", content: { type: "tableContent", headerRows: 1, rows: [
    { cells: ["Role", "Defense"] },
    { cells: [[{ type: "text", text: "Mage", styles: { bold: true } }], { type: "tableCell", content: "Far", props: { backgroundColor: "red" } }] },
  ] } }] });
  const read = (await A.getPage(page_id, "blocks")).blocks;
  assert.deepEqual(read, [{ id: table.blockIds[0], type: "table", content: { type: "tableContent", headerRows: 1, rows: [
    { cells: ["Role", "Defense"] },
    { cells: [[{ type: "text", text: "Mage", styles: { bold: true } }], { type: "tableCell", content: "Far", props: { backgroundColor: "red" } }] },
  ] } }]);
  await A.call("replace_page_content", { page_id, blocks: read });
  assert.deepEqual((await A.getPage(page_id, "blocks")).blocks, read);

  current = await A.getPage(page_id);
  const race = await Promise.all(["One", "Two"].map(markdown =>
    A.raw("replace_page_content", { page_id, if_revision: current.revision, markdown })));
  assert.equal(race.filter(result => result.isError).length, 1);
  assert.match((await A.getPage(page_id)).markdown.trim(), /^(One|Two)$/);
}

/** Exercise every tool. Returns the set of tools that were called. */
export async function exerciseAllTools(base: string, log: (s: string) => void = () => {}) {
  const tag = Date.now().toString(36);
  const aliceName = `Alice ${tag}`;
  const bobName = `Bob ${tag}`;
  const aliceCookie = await devLogin(base, aliceName);
  const bobCookie = await devLogin(base, bobName);
  // Bootstrap once so the first-run seed does not race with the test.
  await fetch(`${base}/api/bootstrap`, { headers: { cookie: aliceCookie } });
  const aliceToken = await createToken(base, aliceCookie, "alice test");
  const bobToken = await createToken(base, bobCookie, "bob test");
  const alice = await connect(base, aliceToken);
  const bob = await connect(base, bobToken);
  const used = new Set<string>();
  const A = toolCaller(alice, used);
  const B = toolCaller(bob, used);
  const call: Tool = (n, a) => A.call(n, a);

  // ---- tool list
  const { tools } = await alice.listTools();
  const names = tools.map((t) => t.name).sort();
  assert.deepEqual(names, [...ALL_TOOLS].sort(), "tool list");
  for (const t of tools) assert.ok((t.description ?? "").length > 20, `${t.name} has a description`);
  for (const name of EDITS) assert.ok(tools.find((t) => t.name === name)!.outputSchema, `${name} describes its result`);
  log(`listTools: ${tools.length} tools`);

  // ---- identity
  const me = await call("whoami");
  assert.equal(me.user.name, aliceName);
  assert.equal(me.authVia, "pat");
  const users = await call("list_users");
  assert.ok(users.some((u: any) => u.name === bobName));

  // ---- pages and content
  const plan = await call("create_page", {
    title: `Agent Plan ${tag}`,
    icon: "🤖",
    markdown: `# Goals\n\nShip the **agent** feature.\n\n- first point\n- second point\n\n- [ ] write tests\n\nfrobnicate${tag}`,
  });
  assert.ok(plan.id);
  let p = await A.getPage(plan.id);
  assert.match(p.markdown, /Ship the \*\*agent\*\* feature/);
  assert.match(p.markdown, /\[ \] write tests/);
  const blocksAll = flat(p.blocks);
  const heading = blocksAll.find((b) => b.type === "heading");
  const check = blocksAll.find((b) => b.type === "checkListItem");
  assert.ok(heading && check, "heading and checklist blocks");
  assert.equal(heading.props.level, 1);

  const child = await call("create_page", { parent_id: plan.id, title: `Child ${tag}`, markdown: "child body" });
  assert.equal(child.parentId, plan.id);
  const secret = await call("create_page", { title: `Alice secret ${tag}`, private: true, markdown: `hidden${tag}` });
  assert.equal(secret.isPrivate, true);

  // insert after heading, as nested child, at start
  const ins = await call("insert_blocks", { page_id: plan.id, after_block_id: heading.id, markdown: "Inserted after heading" });
  assert.equal(ins.blockIds.length, 1);
  const nested = await call("insert_blocks", { page_id: plan.id, parent_block_id: check.id, blocks: [{ type: "paragraph", content: "nested under task" }] });
  await call("insert_blocks", { page_id: plan.id, at: "start", blocks: [{ type: "callout", props: { emoji: "📣" }, content: "Top callout" }] });
  p = await A.getPage(plan.id);
  const order = p.blocks.map((b: any) => textOf(b));
  assert.equal(order[0], "Top callout");
  assert.equal(order[1], "Goals");
  assert.equal(order[2], "Inserted after heading");
  const checkNow = flat(p.blocks).find((b) => b.id === check.id);
  assert.equal(checkNow.children[0].id, nested.blockIds[0]);

  // props-only update keeps text and children
  await call("update_block", { page_id: plan.id, block_id: check.id, props: { checked: true } });
  p = await A.getPage(plan.id);
  let c2 = flat(p.blocks).find((b) => b.id === check.id);
  assert.equal(c2.props.checked, true);
  assert.equal(textOf(c2), "write tests");
  assert.equal(c2.children.length, 1);
  // content update keeps id and children
  await call("update_block", { page_id: plan.id, block_id: check.id, content: [{ type: "text", text: "write ", styles: {} }, { type: "text", text: "more", styles: { bold: true } }, { type: "text", text: " tests", styles: {} }] });
  p = await A.getPage(plan.id);
  c2 = flat(p.blocks).find((b) => b.id === check.id);
  assert.equal(textOf(c2), "write more tests");
  assert.equal(c2.props.checked, true);
  assert.equal(c2.children.length, 1);
  // type change
  await call("update_block", { page_id: plan.id, block_id: ins.blockIds[0], type: "heading", props: { level: 3 } });
  // markdown update
  await call("update_block", { page_id: plan.id, block_id: heading.id, markdown: "## Objectives" });
  p = await A.getPage(plan.id);
  const h2 = flat(p.blocks).find((b) => b.id === heading.id);
  assert.equal(h2.type, "heading");
  assert.equal(h2.props.level, 2);
  assert.equal(textOf(h2), "Objectives");
  assert.equal(flat(p.blocks).find((b) => b.id === ins.blockIds[0]).props.level, 3);
  // Plain-text markdown changes only the text: the to-do and the heading keep their type and props.
  await call("update_block", { page_id: plan.id, block_id: check.id, markdown: "write **all** tests" });
  await call("update_block", { page_id: plan.id, block_id: heading.id, markdown: "Goals" });
  p = await A.getPage(plan.id);
  c2 = flat(p.blocks).find((b) => b.id === check.id);
  assert.equal(c2.type, "checkListItem");
  assert.equal(c2.props.checked, true);
  assert.equal(textOf(c2), "write all tests");
  assert.equal(c2.children.length, 1, "children kept");
  const h3 = flat(p.blocks).find((b) => b.id === heading.id);
  assert.deepEqual([h3.type, h3.props.level, textOf(h3)], ["heading", 2, "Goals"]);
  await call("update_block", { page_id: plan.id, block_id: heading.id, markdown: "## Objectives" });
  // delete
  await call("delete_blocks", { page_id: plan.id, block_ids: [nested.blockIds[0]] });
  p = await A.getPage(plan.id);
  assert.equal(flat(p.blocks).find((b) => b.id === check.id).children, undefined);
  assert.equal(await A.fail("delete_blocks", { page_id: plan.id, block_ids: ["nope"] }).then((m) => /not found/.test(m)), true);
  // append
  await call("insert_blocks", { page_id: plan.id, markdown: `Appended line with a link to [Child ${tag}](${base}/p/${child.id}).` });
  p = await A.getPage(plan.id);
  assert.ok(p.markdown.includes(`(${base}/p/${child.id})`), "mention exported as a page URL");
  const last = p.blocks[p.blocks.length - 1];
  assert.deepEqual(last.content[1], { type: "pageMention", props: { pageId: child.id } }, "a link with the page's title becomes a page mention");
  // replace
  await call("replace_page_content", { page_id: child.id, markdown: "# Replaced\n\nnew body" });
  const ch = await A.getPage(child.id, "markdown");
  assert.match(ch.markdown, /# Replaced/);
  assert.doesNotMatch(ch.markdown, /child body/);
  await exercisePageEdits(A);
  log("content tools ok");

  // ---- reading and finding
  await sleep(300);
  const s = await call("search", { query: `frobnicate${tag}` });
  assert.ok(s.results.some((r: any) => r.id === plan.id), "search by body text");
  await checkSearchFilters(A, B, plan.id, child.id, secret.id, me.user.id, tag);
  const f = await call("fetch", { id: `${base}/p/${plan.id}` });
  assert.equal(f.id, plan.id);
  assert.match(f.text, /Objectives/);
  // Agent reads and edits should not add visits. Simulate opening the page in the app.
  assert.deepEqual(await call("recent_pages", {}), []);
  const visit = await fetch(`${base}/api/recent`, {
    method: "POST", headers: { cookie: aliceCookie, "content-type": "application/json" }, body: JSON.stringify({ id: plan.id }),
  });
  assert.equal(visit.status, 200);
  const recent = await call("recent_pages", {});
  assert.ok(recent.some((r: any) => r.id === plan.id));
  const tree = await call("list_pages", { depth: 2 });
  const node = tree.pages.find((n: any) => n.id === plan.id);
  assert.ok(node && node.children.some((c: any) => c.id === child.id));
  const sub = await call("list_pages", { parent_id: plan.id });
  assert.deepEqual(sub.pages.map((n: any) => n.id), [child.id]);

  // ---- page settings, templates, move, favorites, trash
  const up = await call("update_page", { page_id: plan.id, title: `Agent Plan v2 ${tag}`, icon: "🚀", cover: "cover:2", full_width: true, font: "serif" });
  assert.equal(up.title, `Agent Plan v2 ${tag}`);
  assert.equal(up.icon, "🚀");
  assert.equal(up.cover, "cover:2");
  assert.equal(up.settings.fullWidth, true);
  assert.equal(up.settings.font, "serif");
  const tpl = await call("create_page", { title: `Meeting template ${tag}`, markdown: "## Agenda\n\n## Notes", is_template: true });
  let tpls = await call("list_templates");
  assert.ok(tpls.some((t: any) => t.id === tpl.id));
  const fromTpl = await call("create_page", { template_id: tpl.id, title: `Standup ${tag}`, markdown: "extra line" });
  const ft = await A.getPage(fromTpl.id, "markdown");
  assert.match(ft.markdown, /## Agenda/);
  assert.match(ft.markdown, /extra line/);
  assert.equal(ft.isTemplate, false);
  await call("update_page", { page_id: fromTpl.id, is_template: true });
  tpls = await call("list_templates");
  assert.ok(tpls.some((t: any) => t.id === fromTpl.id));

  const mv = await call("move_page", { page_id: child.id, new_parent_id: null });
  assert.equal(mv.parentId, null);
  await call("move_page", { page_id: child.id, new_parent_id: plan.id, index: 0 });
  assert.equal((await A.getPage(child.id, "none")).parentId, plan.id);
  assert.match(await A.fail("move_page", { page_id: plan.id, new_parent_id: child.id }), /into itself/);

  await call("set_favorite", { page_id: plan.id, favorite: true });
  assert.ok((await call("list_favorites")).some((x: any) => x.id === plan.id));
  await call("set_favorite", { page_id: child.id, favorite: true });
  await call("set_favorite", { page_id: child.id, before_id: plan.id });
  const favorites = (await call("list_favorites")).map((x: any) => x.id);
  assert.equal(favorites.indexOf(child.id) + 1, favorites.indexOf(plan.id));
  await call("set_favorite", { page_id: child.id, favorite: false });
  await call("set_favorite", { page_id: plan.id, favorite: false });
  assert.ok(!(await call("list_favorites")).some((x: any) => x.id === plan.id));

  const blank = await call("create_page", { title: "Blank" });
  assert.equal((await call("convert_page_to_database", { page_id: blank.id })).page.kind, "database");
  await A.fail("convert_page_to_database", { page_id: plan.id });
  const copies = await call("bulk_pages", { action: "duplicate", page_ids: [child.id] });
  assert.equal(copies.ids.length, 1);
  assert.notEqual(copies.ids[0], child.id);
  assert.equal((await A.getPage(copies.ids[0])).markdown, ch.markdown);
  await A.fail("bulk_pages", { action: "duplicate", page_ids: copies.ids, private: true });
  await A.fail("bulk_pages", { action: "move", page_ids: copies.ids });
  for (const on of [true, false]) {
    await call("bulk_pages", { action: "favorite", page_ids: copies.ids, on });
    assert.equal((await call("list_favorites")).some((x: any) => x.id === copies.ids[0]), on);
  }
  await call("bulk_pages", { action: "move", page_ids: copies.ids, parent_id: null });
  assert.equal((await A.getPage(copies.ids[0])).parentId, null);
  await call("bulk_pages", { action: "trash", page_ids: copies.ids });
  await call("bulk_pages", { action: "restore", page_ids: copies.ids });
  await B.fail("bulk_pages", { action: "trash", page_ids: [copies.ids[0], secret.id] });
  assert.equal((await A.getPage(copies.ids[0])).inTrash, false);
  assert.equal("hideInSearch" in (await call("get_page_sharing", { page_id: plan.id })).generalAccess, false);
  const disposable = await call("create_page", { title: `Disposable ${tag}` });
  await call("trash_page", { page_id: disposable.id });
  assert.ok((await call("list_trash")).some((x: any) => x.id === disposable.id));
  assert.match(await A.fail("insert_blocks", { page_id: disposable.id, markdown: "x" }), /trash/);
  await call("restore_page", { page_id: disposable.id });
  assert.equal((await A.getPage(disposable.id, "none")).inTrash, false);
  await call("trash_page", { page_id: disposable.id });
  await call("delete_page_permanently", { page_id: disposable.id });
  assert.match(await A.fail("get_page", { page_id: disposable.id }), /not found/i);
  log("page tools ok");

  // ---- databases
  const dbp = await call("create_database", {
    parent_id: plan.id,
    title: `Tasks ${tag}`,
    properties: [
      { name: "Task", type: "title" },
      { name: "Status", type: "status" },
      { name: "Tags", type: "multi_select", options: ["api", { name: "ui", color: "blue" }] },
      { name: "Due", type: "date" },
      { name: "Owner", type: "person" },
      { name: "Points", type: "number" },
      { name: "Done", type: "checkbox" },
    ],
  });
  assert.equal(dbp.properties[0].name, "Task");
  assert.deepEqual(dbp.properties.find((x: any) => x.name === "Status").options.map((o: any) => o.name), ["Not started", "In progress", "Done"]);
  const schema = await call("get_database", { database_id: dbp.id });
  assert.equal(schema.rowCount, 0);
  assert.equal(schema.views.length, 1);
  const embed = { type: "page", props: { pageId: dbp.id, display: "embedded", viewId: schema.views[0].id } };
  const ref = await call("insert_blocks", { page_id: plan.id, blocks: [embed], at: "end" });
  const targetBlock = { page_id: plan.id, block_id: ref.blockIds[0] };
  const readRef = async () => flat((await A.getPage(plan.id)).blocks).find(b => b.id === targetBlock.block_id);
  assert.deepEqual((await readRef()).props, embed.props);
  for (const display of ["preview", "link", "embedded"]) {
    await call("update_block", { ...targetBlock, props: { display } });
    assert.deepEqual((await readRef()).props, { ...embed.props, display });
  }
  await A.fail("update_block", { ...targetBlock, props: { pageId: child.id } });
  await B.fail("insert_blocks", { page_id: plan.id, blocks: [{ type: "page", props: { pageId: secret.id, display: "preview" } }] });
  await call("delete_blocks", { page_id: plan.id, block_ids: ref.blockIds });
  assert.equal((await call("get_database", { database_id: dbp.id })).rowCount, 0);
  const created = await call("create_database_rows", {
    database_id: dbp.id,
    rows: [
      { title: "Write API", properties: { Status: "Done", Tags: ["api", "backend"], Due: "2025-03-01", Owner: aliceName, Points: 5, Done: true }, markdown: "Row body text" },
      { title: "Build UI", properties: { Status: "In progress", Tags: "ui", Points: 3, Owner: bobName } },
      { properties: { Task: "Docs", Status: "Not started", Points: 1 } },
    ],
  });
  assert.equal(created.rows.length, 3);
  assert.deepEqual(created.rows[0].properties.Tags, ["api", "backend"], "new option created");
  assert.equal(created.rows[2].title, "Docs");
  assert.match(await A.fail("create_database_rows", { database_id: dbp.id, rows: [{ title: "x", properties: { Owner: "Nobody Here" } }] }), /Unknown person/);
  assert.match(await A.fail("create_database_rows", { database_id: dbp.id, rows: [{ title: "x", properties: { Nope: 1 } }] }), /Unknown property/);

  let qr = await call("query_database", { database_id: dbp.id, filters: [{ property: "Status", op: "is", value: "Done" }] });
  assert.deepEqual(qr.rows.map((r: any) => r.title), ["Write API"]);
  qr = await call("query_database", { database_id: dbp.id, sorts: [{ property: "Points", direction: "desc" }] });
  assert.deepEqual(qr.rows.map((r: any) => r.title), ["Write API", "Build UI", "Docs"]);
  qr = await call("query_database", { database_id: dbp.id, filters: [{ property: "Tags", op: "contains", value: "ui" }] });
  assert.deepEqual(qr.rows.map((r: any) => r.title), ["Build UI"]);
  qr = await call("query_database", { database_id: dbp.id, filters: [{ property: "Owner", op: "contains", value: bobName }] });
  assert.deepEqual(qr.rows.map((r: any) => r.title), ["Build UI"]);
  qr = await call("query_database", { database_id: dbp.id, filters: [{ property: "Points", op: "gt", value: 2 }], limit: 1 });
  assert.equal(qr.total, 2);
  assert.equal(qr.returned, 1);
  assert.equal(qr.hasMore, true);
  qr = await call("query_database", { database_id: dbp.id, filters: [{ property: "Due", op: "after", value: "2025-01-01" }], include_content: true });
  assert.deepEqual(qr.rows.map((r: any) => r.title), ["Write API"]);
  assert.match(qr.rows[0].markdown, /Row body text/);
  assert.equal(qr.rows[0].properties.Due, "2025-03-01");
  assert.deepEqual(qr.rows[0].properties.Owner, [aliceName]);
  qr = await call("query_database", { database_id: dbp.id, search: "build" });
  assert.deepEqual(qr.rows.map((r: any) => r.title), ["Build UI"]);

  const advanced = {
    op: "or",
    items: [
      { property: "Owner", op: "contains", value: "me" },
      { op: "and", items: [
        { property: "Status", op: "is", value: ["In progress", "Not started"] },
        { property: "Points", op: "lte", value: 1 },
      ] },
    ],
  };
  const mine = await call("add_database_view", { database_id: dbp.id, name: "Mine or small", advanced });
  assert.deepEqual(mine.view.advanced, advanced);
  qr = await call("query_database", { database_id: dbp.id, view: mine.view.id, advanced: {
    op: "and", items: [{ property: "Points", op: "gte", value: 2 }],
  } });
  assert.deepEqual(qr.rows.map((r: any) => r.title), ["Write API"]);
  qr = await B.call("query_database", { database_id: dbp.id, view: mine.view.id });
  assert.deepEqual(qr.rows.map((r: any) => r.title).sort(), ["Build UI", "Docs"]);
  const clearedGroup = await call("update_database_view", { database_id: dbp.id, view: mine.view.id, advanced: null });
  assert.equal(clearedGroup.view.advanced, undefined);
  await call("delete_database_view", { database_id: dbp.id, view: mine.view.id });
  qr = await call("query_database", { database_id: dbp.id, filters: [
    { property: "Tags", op: "contains", value: ["ui", "api"] },
    { property: "Owner", op: "contains", value: ["me", bobName] },
    { property: "Done", op: "is", value: false },
  ] });
  assert.deepEqual(qr.rows.map((r: any) => r.title), ["Build UI"]);
  await call("update_database_row", { row_id: created.rows[2].id, properties: { Due: new Date(Date.now() - 86_400_000).toISOString().slice(0, 10) } });
  qr = await call("query_database", { database_id: dbp.id, filters: [
    { property: "Due", op: "between", value: { start: "one_week_ago", end: "tomorrow" } },
    { property: "Due", op: "relative", value: "past:2:day" },
  ] });
  assert.deepEqual(qr.rows.map((r: any) => r.title), ["Docs"]);
  assert.match(await A.fail("query_database", { database_id: dbp.id, filters: [
    { property: "Due", op: "relative", value: "sometimes" },
  ] }), /Invalid value/);

  const rowId = created.rows[1].id;
  const duplicated = await call("bulk_pages", { action: "duplicate", database_id: dbp.id, page_ids: [rowId] });
  const copy = await A.getPage(duplicated.ids[0]);
  assert.notEqual(copy.id, rowId);
  assert.equal(copy.database.id, dbp.id);
  await call("trash_page", { page_id: copy.id });
  const ur = await call("update_database_row", { row_id: rowId, title: "Build the UI", properties: { Status: "Done", Points: null, Done: true, Tags: ["fresh option"] } });
  assert.equal(ur.title, "Build the UI");
  assert.equal(ur.properties.Status, "Done");
  assert.equal(ur.properties.Points, null);
  assert.equal(ur.properties.Done, true);
  assert.deepEqual(ur.properties.Tags, ["fresh option"]);
  const hiddenDb = await B.call("create_database", { title: "Personal tasks", private: true });
  const hidden = (await B.call("create_database_rows", { database_id: hiddenDb.id, rows: [{ title: "Unchanged" }] })).rows[0];
  const batch = await call("update_database_row", { rows: [
    { row_id: rowId, properties: { Points: 7 } },
    { row_id: hidden.id, title: "Denied" },
    { row_id: rowId, title: "Invalid", properties: { UnknownColumn: 1 } },
    { row_id: created.rows[2].id, properties: { Points: 3 } },
  ] });
  assert.deepEqual(batch.results.map((r: any) => r.ok), [true, false, false, true]);
  assert.equal((await A.getPage(rowId)).title, "Build the UI");
  assert.equal((await A.getPage(rowId)).properties.Points, 7);
  assert.equal((await B.getPage(hidden.id)).title, "Unchanged");
  await A.fail("update_database_row", { row_id: rowId, rows: [{ row_id: rowId, title: "Ambiguous" }] });
  const viaPage = await call("update_page", { page_id: rowId, properties: { Points: 8 } });
  assert.equal(viaPage.properties.Points, 8);
  const rowPage = await A.getPage(rowId, "markdown");
  assert.equal(rowPage.database.id, dbp.id);

  const addp = await call("add_database_property", { database_id: dbp.id, name: "Priority", type: "select", options: ["Low", "High"] });
  assert.deepEqual(addp.property.options.map((o: any) => o.name), ["Low", "High"]);
  await call("update_database_row", { row_id: rowId, properties: { Priority: "High" } });
  const upp = await call("update_database_property", {
    database_id: dbp.id,
    property: "Priority",
    name: "Urgency",
    add_options: ["Medium"],
    rename_options: { High: "Critical" },
    option_colors: { Low: "green" },
  });
  assert.equal(upp.property.name, "Urgency");
  assert.deepEqual(upp.property.options.map((o: any) => o.name), ["Low", "Critical", "Medium"]);
  qr = await call("query_database", { database_id: dbp.id, filters: [{ property: "Urgency", op: "is", value: "Critical" }] });
  assert.deepEqual(qr.rows.map((r: any) => r.id), [rowId], "renamed option keeps rows");
  await call("update_database_property", { database_id: dbp.id, property: "Urgency", type: "text" });
  qr = await call("query_database", { database_id: dbp.id, filters: [{ property: "Urgency", op: "is", value: "critical" }] });
  assert.equal(qr.rows[0].properties.Urgency, "Critical", "type change converts values");
  await call("delete_database_property", { database_id: dbp.id, property: "Urgency" });
  assert.ok(!(await call("get_database", { database_id: dbp.id })).properties.some((x: any) => x.name === "Urgency"));

  const table = await call("add_database_view", {
    database_id: dbp.id, name: "Summary", type: "table", calcs: { Points: "sum" },
    freeze_to: "Task", wrap: ["Status"], wrap_all: false, vertical_lines: false,
  });
  assert.deepEqual(table.view.calcs, { Points: "sum" });
  assert.equal(table.view.freezeTo, "Task");
  assert.deepEqual(table.view.wrap, ["Status"]);
  const cleared = await call("update_database_view", { database_id: dbp.id, view: "Summary", freeze_to: null, wrap: [], calcs: {} });
  assert.equal(cleared.view.freezeTo, undefined);
  assert.equal(cleared.view.wrap, undefined);
  assert.equal(cleared.view.calcs, undefined);
  assert.equal(cleared.view.verticalLines, false);
  await call("delete_database_view", { database_id: dbp.id, view: "Summary" });
  const v = await call("add_database_view", { database_id: dbp.id, name: "Board", type: "board", group_by: "Status", hidden: ["Due"], card_size: "large", card_preview: "cover", fit_image: true });
  assert.equal(v.view.groupBy, "Status");
  const v2 = await call("update_database_view", { database_id: dbp.id, view: "Board", name: "Open work", filters: [{ property: "Done", op: "is_not_checked" }], sorts: [{ property: "Points" }] });
  assert.equal(v2.view.name, "Open work");
  assert.equal(v2.view.cardSize, "large");
  assert.equal(v2.view.cardPreview, "cover");
  assert.equal(v2.view.fitImage, true);
  assert.equal(v2.view.filters[0].op, "is_not_checked");
  qr = await call("query_database", { database_id: dbp.id, view: "Open work" });
  assert.deepEqual(qr.rows.map((r: any) => r.title), ["Docs"]);
  await call("delete_database_view", { database_id: dbp.id, view: "Open work" });
  assert.equal((await call("get_database", { database_id: dbp.id })).views.length, 1);
  await call("delete_database_rows", { row_ids: [created.rows[2].id] });
  assert.equal((await call("get_database", { database_id: dbp.id })).rowCount, 2);
  log("database tools ok");

  // ---- comments
  p = await A.getPage(plan.id);
  const objectives = flat(p.blocks).find((b) => textOf(b) === "Objectives");
  const t1 = await call("add_comment", { page_id: plan.id, text: "Is this the right word?", quote: "Objectives" });
  assert.equal(t1.anchor.blockId, objectives.id);
  const t2 = await call("add_comment", { page_id: plan.id, text: "Whole block note", block_id: check.id });
  const t3 = await call("add_comment", { page_id: plan.id, text: "Page-level note" });
  assert.equal(t3.anchor, null);
  assert.match(await A.fail("add_comment", { page_id: plan.id, text: "x", quote: "no such text anywhere" }), /not found/);
  const bobClient = B;
  await bobClient.call("reply_to_comment", { page_id: plan.id, thread_id: t1.threadId, text: "Bob agrees" });
  let cm = await call("list_comments", { page_id: plan.id });
  const th1 = cm.threads.find((t: any) => t.threadId === t1.threadId);
  assert.equal(th1.anchor.text, "Objectives");
  assert.deepEqual(th1.comments.map((c: any) => [c.author, c.text]), [[aliceName, "Is this the right word?"], [bobName, "Bob agrees"]]);
  assert.equal(cm.threads.find((t: any) => t.threadId === t2.threadId).anchor.text, "write all tests");
  await call("reply_to_comment", { page_id: plan.id, thread_id: t2.threadId, text: "done" });
  await call("resolve_comment", { page_id: plan.id, thread_id: t2.threadId });
  cm = await call("list_comments", { page_id: plan.id });
  assert.ok(!cm.threads.some((t: any) => t.threadId === t2.threadId));
  cm = await call("list_comments", { page_id: plan.id, include_resolved: true });
  assert.equal(cm.threads.find((t: any) => t.threadId === t2.threadId).resolved, true);
  // props-only update keeps the comment mark
  await call("update_block", { page_id: plan.id, block_id: objectives.id, props: { textAlignment: "center" } });
  cm = await call("list_comments", { page_id: plan.id });
  assert.equal(cm.threads.find((t: any) => t.threadId === t1.threadId).anchor?.text, "Objectives");
  const temp = await call("add_comment", { page_id: plan.id, text: "Draft" });
  const thread = { page_id: plan.id, thread_id: temp.threadId };
  const target = { ...thread, comment_id: temp.commentId };
  const readThread = async () => (await call("list_comments", { page_id: plan.id })).threads.find((t: any) => t.threadId === temp.threadId);
  await call("manage_comment", { ...target, action: "edit", text: "Revised" });
  assert.equal((await readThread()).comments[0].text, "Revised");
  for (const add of [true, false]) {
    await call("manage_comment", { ...target, emoji: "👍", action: add ? "react" : "unreact" });
    assert.equal((await readThread()).comments[0].reactions.length, Number(add));
  }
  const reply = await call("reply_to_comment", { ...thread, text: "Temporary" });
  await call("manage_comment", { ...thread, action: "delete_comment", comment_id: reply.commentId });
  assert.equal((await readThread()).comments.length, 1);
  await A.fail("manage_comment", { ...target, action: "delete_thread" });
  await A.fail("manage_comment", { ...thread, action: "delete_comment" });
  await call("manage_comment", { ...thread, action: "delete_thread" });
  assert.equal(await readThread(), undefined);
  // Page links in comment text become page mentions (shown with the reader's titles) when the
  // writer can see the page. Links with other words, or to pages the writer can't see, stay links.
  const childUrl = `${base}/p/${child.id}`;
  const secretUrl = `${base}/p/${secret.id}`;
  const linkThread = await call("add_comment", { page_id: plan.id, text: `Defined in ${childUrl}. Also [the child page](${childUrl}) and ${secretUrl}` });
  const linkReply = await B.call("reply_to_comment", { page_id: plan.id, thread_id: linkThread.threadId, text: `Can't open ${secretUrl}` });
  const linkTexts = async (who: typeof A) => (await who.call("list_comments", { page_id: plan.id })).threads
    .find((t: any) => t.threadId === linkThread.threadId).comments.map((c: any) => c.text);
  assert.deepEqual(await linkTexts(A), [
    `Defined in Child ${tag}. Also the child page and Alice secret ${tag}`,
    `Can't open ${secretUrl}`,
  ]);
  const [bobSees] = await linkTexts(B);
  assert.equal(bobSees, `Defined in Child ${tag}. Also the child page and Deleted page`, "Bob never sees the private title");
  assert.match(await B.fail("manage_comment", { page_id: plan.id, thread_id: linkThread.threadId, comment_id: linkThread.commentId, action: "edit", text: "mine now" }), /can't change this comment/i);
  await B.call("manage_comment", { page_id: plan.id, thread_id: linkThread.threadId, comment_id: linkReply.commentId, action: "edit", text: `[Child ${tag}](${childUrl})` });
  assert.equal((await linkTexts(A))[1], `Child ${tag}`);
  await call("update_page", { page_id: child.id, title: `Renamed child ${tag}` });
  assert.equal((await linkTexts(A))[1], `Renamed child ${tag}`, "a mention follows renames");
  await call("update_page", { page_id: child.id, title: `Child ${tag}` });
  await call("manage_comment", { page_id: plan.id, thread_id: linkThread.threadId, action: "delete_thread" });
  log("comment tools ok");

  // ---- inbox: notifications made by agents, and an agent triaging its user's inbox
  const bobId = users.find((u: any) => u.name === bobName).id;
  await call("insert_blocks", { page_id: plan.id, at: "end", blocks: [{ type: "paragraph", content: ["Ping ", { type: "mention", props: { user: bobId } }] }] });
  let inbox = await B.call("list_notifications", {});
  const ping = inbox.notifications.find((n: any) => n.type === "mention" && n.page.id === plan.id);
  assert.ok(ping, "Bob is notified of the mention");
  assert.equal(ping.text, `${aliceName} mentioned you in Agent Plan v2 ${tag}`);
  assert.equal(ping.snippet, `Ping @${bobName}`);
  assert.equal(ping.page.url, `${base}/p/${plan.id}`);
  assert.ok(ping.unread);
  assert.ok(inbox.notifications.some((n: any) => n.type === "assigned" && n.details?.property === "Owner"), "assigned through the Owner property");
  const aliceInbox = await call("list_notifications", {});
  assert.ok(aliceInbox.notifications.some((n: any) => n.type === "reply" && n.actor?.name === bobName), "Alice: Bob replied to her comment");
  assert.ok(!aliceInbox.notifications.some((n: any) => n.actor?.name === aliceName), "nothing for her own actions");
  // Rewriting the page with the same mention does not notify again.
  await call("insert_blocks", { page_id: plan.id, markdown: "more" });
  assert.equal((await B.call("list_notifications", {})).notifications.filter((n: any) => n.type === "mention").length, 1);
  const read = await B.call("mark_notifications_read", { ids: [ping.id] });
  assert.equal(typeof read.unread, "number");
  assert.ok(!(await B.call("list_notifications", { view: "unread" })).notifications.some((n: any) => n.id === ping.id));
  await B.call("mark_notifications_read", { ids: [ping.id], read: false });
  assert.ok((await B.call("list_notifications", { view: "unread" })).notifications.some((n: any) => n.id === ping.id));
  await B.call("archive_notifications", { all: true });
  assert.equal((await B.call("list_notifications", {})).notifications.length, 0);
  assert.ok((await B.call("list_notifications", { view: "archived" })).notifications.some((n: any) => n.id === ping.id && !n.unread));
  assert.match(await B.fail("mark_notifications_read", {}), /ids/);
  // Bob follows the plan (he commented on it): a new thread there notifies him, until he unfollows.
  assert.equal((await B.call("follow_page", { page_id: plan.id, following: true })).following, true);
  await call("add_comment", { page_id: plan.id, text: "Note for followers" });
  assert.ok((await B.call("list_notifications", {})).notifications.some((n: any) => n.type === "comment" && n.snippet === "Note for followers"));
  await B.call("follow_page", { page_id: `${base}/p/${plan.id}`, following: false });
  await call("add_comment", { page_id: plan.id, text: "Quiet note" });
  assert.ok(!(await B.call("list_notifications", { view: "all" })).notifications.some((n: any) => n.snippet === "Quiet note"));
  // Named in a comment as "@Full Name": notified even without following.
  await call("add_comment", { page_id: plan.id, text: `Over to you @${bobName}.` });
  assert.ok((await B.call("list_notifications", {})).notifications.some((n: any) => n.type === "comment_mention"));
  log("inbox tools ok");

  // ---- history
  const hist = await call("list_page_history", { page_id: plan.id });
  assert.ok(hist.length >= 1, "a snapshot exists");
  const before = (await A.getPage(plan.id, "markdown")).markdown;
  await call("replace_page_content", { page_id: plan.id, markdown: "wiped" });
  const hist2 = await call("list_page_history", { page_id: plan.id });
  const v0 = hist2[hist2.length - 1];
  const preview = await call("list_page_history", { page_id: plan.id, version_id: v0.id });
  assert.ok(Array.isArray(preview.blocks));
  assert.equal(preview.id, v0.id);
  // A version reads like get_page: ISO dates, compact blocks without default styling.
  assert.equal(preview.createdAt, v0.createdAt);
  assert.match(preview.createdAt, /^\d{4}-\d\d-\d\dT/);
  assert.ok(flat(preview.blocks).every((b) => b.props?.textColor !== "default" && b.props?.backgroundColor !== "default"));
  assert.ok(flat(preview.blocks).some((b) => typeof b.content === "string"), "plain text comes back as a string");
  // A stale revision is refused before anything changes, including the history.
  const wiped = await A.getPage(plan.id, "none");
  assert.match(await A.fail("restore_page_version", { page_id: plan.id, version_id: v0.id, if_revision: "stale" }), /revision changed/);
  assert.equal((await call("list_page_history", { page_id: plan.id })).length, hist2.length, "no version kept for a refused restore");
  const restored = await call("restore_page_version", { page_id: plan.id, version_id: v0.id, if_revision: wiped.revision });
  const after = await A.getPage(plan.id, "markdown");
  assert.equal(restored.revision, after.revision, "the restore returns the page's new revision");
  assert.notEqual(after.markdown.trim(), "wiped");
  assert.match(after.markdown, /Ship the/);
  void before;

  // ---- uploads
  const upl = await call("upload_file", { base64: `data:image/png;base64,${PNG_1PX}`, filename: "dot.png", page_id: plan.id, caption: "A dot" });
  assert.equal(upl.blockType, "image");
  assert.match(upl.url, /^\/uploads\/[a-z0-9]+\.png$/);
  p = await A.getPage(plan.id);
  const img = flat(p.blocks).find((b) => b.id === upl.blockId);
  assert.equal(img.props.url, upl.url);
  assert.equal(img.props.caption, "A dot");
  const file = await fetch(`${base}${upl.url}`, { headers: { authorization: `Bearer ${aliceToken}` } });
  assert.equal(file.status, 200);
  assert.equal(Buffer.from(await file.arrayBuffer()).toString("base64"), PNG_1PX);
  assert.match(await A.fail("upload_file", { url: `${base}/api/openapi.json` }), /private network/);
  assert.equal(upl.file_id, img.props.url);
  const dot = await B.call("download_file", { file_id: upl.file_id });
  assert.equal(dot.content_type, "image/png");
  assert.equal(dot.expires_in, 300);
  assert.equal(new URL(dot.download_url).origin, new URL(base).origin);
  assert.ok(!dot.download_url.includes(bobToken));
  const download = (url: string | URL, method = "GET") => fetch(url, { method, redirect: "error" });
  const imageResponse = await download(dot.download_url);
  assert.equal(imageResponse.status, 200);
  assert.match(imageResponse.headers.get("content-disposition") ?? "", /^attachment;.*dot\.png/);
  assert.match(imageResponse.headers.get("cache-control") ?? "", /no-store/);
  assert.equal(imageResponse.headers.get("x-content-type-options"), "nosniff");
  assert.equal(imageResponse.headers.get("referrer-policy"), "no-referrer");
  assert.equal(imageResponse.headers.get("cross-origin-resource-policy"), "same-origin");
  assert.match(imageResponse.headers.get("content-security-policy") ?? "", /sandbox/);
  assert.deepEqual(Buffer.from(await imageResponse.arrayBuffer()), Buffer.from(PNG_1PX, "base64"));
  const altered = new URL(dot.download_url);
  const ticket = altered.searchParams.get("ticket")!;
  assert.ok(ticket);
  altered.searchParams.set("ticket", "x" + ticket.slice(1));
  assert.equal((await download(altered)).status, 404);
  altered.searchParams.delete("ticket");
  assert.equal((await download(altered, "HEAD")).status, 404);
  // A signed URL authorizes just this download, never the underlying upload.
  assert.equal((await fetch(base + upl.url)).status, 401);
  assert.equal((await fetch(base + "/api/agent/uploads?fileId=" + upl.url)).status, 401);
  for (const file_id of [upl.absoluteUrl, "https://example.org/a.pdf", "/uploads/../secret", "/uploads/%2e%2e%2fsecret"]) {
    await A.fail("download_file", { file_id });
  }

  // The default get_page result exposes a handle without needing to parse Markdown.
  const bytes = Buffer.from(Array.from({ length: 10243 }, (_, i) => i % 256));
  const attachment = await call("upload_file", {
    page_id: secret.id, filename: "דוגמה 01.longextension", content_type: "application/vnd.example+zip", base64: bytes.toString("base64"),
  });
  const { attachments } = await call("get_page", { page_id: secret.id });
  assert.equal(attachments[0].file_id, attachment.file_id);
  assert.equal(attachments[0].name, attachment.name);
  const first = await call("download_file", { file_id: attachments[0].file_id });
  assert.equal(first.filename, "דוגמה 01.longextension");
  assert.equal(first.content_type, "application/vnd.example+zip");
  assert.equal(first.size, bytes.length);
  assert.deepEqual(Object.keys(first).sort(), ["content_type", "download_url", "expires_in", "file_id", "filename", "size", "workspace_id"]);
  assert.ok(JSON.stringify(first).length < 1024);
  const binary = await download(first.download_url);
  assert.equal(binary.status, 200);
  assert.deepEqual(Buffer.from(await binary.arrayBuffer()), bytes);
  assert.match(await B.fail("download_file", { file_id: first.file_id }), /not found/i);
  const swapped = new URL(first.download_url);
  swapped.pathname = new URL(dot.download_url).pathname;
  assert.equal((await download(swapped)).status, 404);
  const source = { page_id: secret.id, block_id: attachments[0].block_id };
  await call("update_block", { ...source, props: { name: "Revised" } });
  const renamed = await call("download_file", { file_id: first.file_id });
  assert.equal(renamed.filename, "Revised.longextension");
  const saved = await download(renamed.download_url);
  assert.match(saved.headers.get("content-disposition") ?? "", /Revised.longextension/);
  assert.deepEqual(Buffer.from(await saved.arrayBuffer()), bytes);
  await call("insert_blocks", { page_id: secret.id, blocks: [
    { type: "file", props: { url: first.file_id, name: "Second.longextension" } },
  ] });
  const aliases = (await call("get_page", { page_id: secret.id })).attachments.filter((f: any) => f.file_id === first.file_id);
  assert.equal(aliases.length, 2);
  for (const [i, filename] of ["Revised.longextension", "Second.longextension"].entries()) {
    const result = await call("download_file", { ...source, file_id: first.file_id, block_id: aliases[i].block_id });
    assert.equal(result.filename, filename);
    assert.ok((await download(result.download_url)).headers.get("content-disposition")?.includes(filename));
  }
  await A.fail("download_file", { ...source, file_id: first.file_id, block_id: "missing" });
  await B.fail("download_file", { ...source, file_id: first.file_id });
  log("upload and signed download ok");

  // ---- visibility across users
  assert.match(await B.fail("get_page", { page_id: secret.id }), /not found/i);
  assert.match(await B.fail("insert_blocks", { page_id: secret.id, markdown: "x" }), /not found/i);
  assert.match(await B.fail("list_comments", { page_id: secret.id }), /not found/i);
  const bs = await B.call("search", { query: `hidden${tag}` });
  assert.equal(bs.results.length, 0, "private page not in Bob's search");
  const as = await A.call("search", { query: `hidden${tag}` });
  assert.equal(as.results.length, 1, "Alice finds her private page");
  const bt = await B.call("list_pages", { depth: 1 });
  assert.ok(!bt.pages.some((n: any) => n.id === secret.id));
  const shared = await B.getPage(plan.id, "markdown");
  assert.equal(shared.id, plan.id, "Bob sees workspace pages");
  // A shared page that mentions a private page must not reveal its title to others.
  await call("insert_blocks", { page_id: plan.id, markdown: `See [Alice secret ${tag}](${base}/p/${secret.id})` });
  assert.match((await A.getPage(plan.id, "markdown")).markdown, new RegExp(`Alice secret ${tag}`), "owner sees the mention title");
  const bobView = await B.getPage(plan.id, "markdown");
  assert.ok(!bobView.markdown.includes(`Alice secret ${tag}`), "private title hidden from Bob");
  assert.match(bobView.markdown, /Deleted page/);
  const bobFetch = await B.call("fetch", { id: plan.id });
  assert.ok(!bobFetch.text.includes(`Alice secret ${tag}`), "private title hidden in fetch");
  log("visibility ok");

  // ---- sharing (same rules as the Share menu)
  const priv = await call("create_page", { title: `Shared plan ${tag}`, private: true, markdown: "for Bob" });
  const privSub = await call("create_page", { parent_id: priv.id, title: `Shared sub ${tag}` });
  const pdf = Buffer.from("%PDF-1.7\n%\xff\x00\x80\n%%EOF\n", "latin1").toString("base64");
  const { file_id } = await call("upload_file", { page_id: priv.id, filename: "Plan.pdf", content_type: "application/pdf", base64: pdf });
  assert.match(await B.fail("download_file", { file_id }), /not found/i);
  let sh = await call("get_page_sharing", { page_id: priv.id });
  assert.equal(sh.level, "full");
  assert.equal(sh.canShare, true);
  assert.equal(sh.generalAccess.level, null, "private: no general access");
  assert.ok(sh.people.some((x: any) => x.name === aliceName && x.level === "full" && x.you));
  assert.match(await B.fail("get_page_sharing", { page_id: priv.id }), /not found/i);
  assert.match(await A.fail("share_page", { page_id: priv.id, people: [`Nobody ${tag}`] }), /Unknown person/);
  const invitee = `guest-${tag}@example.com`;
  sh = await call("share_page", { page_id: priv.id, people: [bobName, invitee], level: "view" });
  assert.equal(sh.people.find((x: any) => x.name === bobName)?.level, "view");
  assert.deepEqual(
    (({ type, email, level, pending }) => ({ type, email, level, pending }))(sh.people.find((x: any) => x.type === "email")),
    { type: "email", email: invitee, level: "view", pending: true },
    "pending invite for a non-user email",
  );
  // The notification is saved just after the reply.
  const told = async () => (await B.call("list_notifications", {})).notifications.some((n: any) => n.type === "shared" && n.page.id === priv.id);
  for (let i = 0; i < 50 && !(await told()); i++) await new Promise((r) => setTimeout(r, 100));
  assert.ok(await told(), "Bob is told");
  let bsh = await B.call("get_page_sharing", { page_id: priv.id });
  assert.equal(bsh.level, "view");
  const pdfLink = await B.call("download_file", { file_id });
  assert.equal(pdfLink.filename, "Plan.pdf");
  // Bob can download the bytes, but cannot discover Alice's private label.
  await call("insert_blocks", { page_id: secret.id, blocks: [
    { type: "paragraph", content: [{ type: "link", href: file_id, content: "Confidential.pdf" }] },
  ] });
  const privateAlias = (await call("get_page", { page_id: secret.id })).attachments.find((f: any) => f.file_id === file_id);
  assert.equal(privateAlias.name, "Confidential.pdf");
  const aliasRef = { file_id, page_id: secret.id, block_id: privateAlias.block_id };
  assert.equal((await call("download_file", aliasRef)).filename, "Confidential.pdf");
  await B.fail("download_file", aliasRef);
  assert.equal(pdfLink.content_type, "application/pdf");
  assert.deepEqual(Buffer.from(await (await download(pdfLink.download_url)).arrayBuffer()), Buffer.from(pdf, "base64"));
  assert.equal(bsh.canShare, false);
  assert.equal((await B.call("get_page_sharing", { page_id: privSub.id })).people.find((x: any) => x.you)?.inheritedFrom, `Shared plan ${tag}`);
  assert.match(await B.fail("share_page", { page_id: priv.id, people: [aliceName], level: "edit" }), /view-only access to this page; this needs full access/);
  assert.match(await B.fail("set_general_access", { page_id: priv.id, level: "edit" }), /view-only access/);
  assert.match(await B.fail("insert_blocks", { page_id: priv.id, markdown: "x" }), /view-only access/);
  sh = await call("update_page_access", { page_id: priv.id, person: bobName, level: "edit" });
  assert.equal(sh.people.find((x: any) => x.name === bobName)?.level, "edit");
  await B.call("insert_blocks", { page_id: priv.id, markdown: "Bob was here" });
  // Removing inherited access unlinks sharing on this sub-page.
  sh = await call("update_page_access", { page_id: privSub.id, person: bobName, level: "none" });
  assert.ok(!sh.people.some((x: any) => x.name === bobName));
  assert.match(await B.fail("get_page", { page_id: privSub.id }), /not found/i);
  assert.equal((await B.getPage(priv.id, "markdown")).id, priv.id, "still on the parent");
  sh = await call("update_page_access", { page_id: priv.id, person: bobName, level: "none" });
  assert.match(await B.fail("download_file", { file_id }), /not found/i);
  assert.equal((await download(pdfLink.download_url)).status, 404);
  assert.equal((await download(pdfLink.download_url, "HEAD")).status, 404);
  assert.ok(!sh.people.some((x: any) => x.name === bobName));
  assert.match(await B.fail("get_page_sharing", { page_id: priv.id }), /not found/i);
  sh = await call("update_page_access", { page_id: priv.id, person: invitee, level: "none" });
  assert.ok(!sh.people.some((x: any) => x.type === "email"));
  // Someone must keep full access.
  assert.match(await A.fail("update_page_access", { page_id: priv.id, person: aliceName, level: "view" }), /Someone needs to keep full access/);
  // General access: the workspace can comment, then the page is private again.
  sh = await call("set_general_access", { page_id: priv.id, level: "comment" });
  assert.equal(sh.generalAccess.level, "comment");
  bsh = await B.call("get_page_sharing", { page_id: priv.id });
  assert.equal(bsh.level, "comment");
  assert.equal(bsh.generalAccess.level, "comment");
  assert.match(await B.fail("get_page_sharing", { page_id: privSub.id }), /not found/i);
  const linked = await call("create_page", { parent_id: priv.id, title: `Linked sub ${tag}` });
  assert.equal((await B.call("get_page_sharing", { page_id: linked.id })).generalAccess.inheritedFrom, `Shared plan ${tag}`);
  // Publish to web: needs full access; the link works without signing in until unpublished.
  assert.match(await B.fail("publish_page", { page_id: priv.id }), /full access/i);
  let pub = await call("publish_page", { page_id: priv.id });
  assert.equal(pub.published.public, true);
  const webUrl: string = pub.published.url;
  const web = await fetch(webUrl);
  assert.equal(web.status, 200);
  assert.equal(web.headers.get("x-literacy-published"), "1", "signed out: the app shows the public copy");
  const copyUrl = new URL(`/api/public/pages/${priv.id}`, webUrl).href;
  assert.match(await (await fetch(copyUrl)).text(), new RegExp(`Shared plan ${tag}`));
  assert.equal((await B.call("get_page_sharing", { page_id: linked.id })).published.viaParent, `Shared plan ${tag}`);
  pub = await call("publish_page", { page_id: priv.id });
  assert.equal(pub.published.url, webUrl, "publishing again keeps the link");
  pub = await call("unpublish_page", { page_id: priv.id });
  assert.equal(pub.published.public, false);
  // Unpublished: the address is just the app again (sign-in), with nothing of the page.
  const gone = await fetch(webUrl);
  assert.equal(gone.headers.get("x-literacy-published"), null);
  assert.doesNotMatch(await gone.text(), new RegExp(`Shared plan ${tag}`));
  assert.equal((await fetch(copyUrl)).status, 404);
  await call("set_general_access", { page_id: priv.id, level: "none" });
  assert.match(await B.fail("get_page", { page_id: priv.id }), /not found/i);
  log("sharing ok");

  const missing = ALL_TOOLS.filter((t) => !used.has(t));
  assert.deepEqual(missing, [], "every tool was called");
  await alice.close();
  await bob.close();
  return { aliceToken, aliceCookie, bobToken, planId: plan.id, secretId: secret.id };
}

// These tests modify data. Never default to the local desktop workspace.
if (import.meta.url === `file://${process.argv[1]}`) {
  const base = process.env.BASE;
  assert(base, "Set BASE to a disposable Literacy test server.");
  exerciseAllTools(base, (s) => console.log("✓", s))
    .then(() => console.log("all tools ok"))
    .catch((e) => {
      console.error(e);
      process.exit(1);
    });
}
