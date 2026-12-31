import assert from "node:assert/strict";
import test from "node:test";
import { ServerBlockNoteEditor } from "@blocknote/server-util";
import { getDocument } from "@blocknote/server-util/dom";
import { blockToNode } from "@blocknote/core";
import { commentSchema } from "../shared/schema.ts";
import { checkCommentBody, CommentBodyError, MAX_COMMENT_BODY, MAX_COMMENT_DEPTH } from "../shared/commentBody.ts";

// What the comment editor does with a stored body when a page opens (BlockNoteEditor's
// initialContent): every block to a node, then a checked document.
const editor = ServerBlockNoteEditor.create({ schema: commentSchema } as any, getDocument());
const bn = (editor as any).editor;
function draws(blocks: unknown[]) {
  const nodes = blocks.map((b) => blockToNode(b as any, bn.pmSchema, bn.schema.styleSchema).toJSON());
  bn.pmSchema.nodeFromJSON({ type: "doc", content: [{ type: "blockGroup", content: nodes }] }).check();
}

const props = { backgroundColor: "default", textColor: "default", textAlignment: "left" };
const text = (t: string, styles: Record<string, unknown> = {}) => ({ type: "text", text: t, styles });
const para = (content: unknown[], extra: Record<string, unknown> = {}) => ({ id: `b${Math.random()}`, type: "paragraph", props, content, children: [], ...extra });

function refused(body: unknown, status = 400) {
  assert.throws(() => checkCommentBody(body), (e: unknown) => e instanceof CommentBodyError && e.status === status, JSON.stringify(body)?.slice(0, 200));
}

test("comments the app sends are kept as sent and the comment editor draws them", () => {
  const bodies = [
    [para([text("Plain")])],
    [para([text("b", { bold: true }), text("i", { italic: true }), text("u", { underline: true }), text("s", { strike: true }), text("all", { bold: true, italic: true, underline: true, strike: true }), text("code", { code: true })])],
    [para([text("See "), { type: "link", href: "https://example.com/a?b=1", content: [text("the doc", { bold: true })] }])],
    [para([text("Hi "), { type: "mention", props: { user: "user-1" } }, text(" and "), { type: "pageMention", props: { pageId: "abcdefghijklmnop", viewId: "" } }])],
    [para([{ type: "pageMention", props: { pageId: "abcdefghijklmnop", viewId: "v1", bold: true, italic: false, underline: false, strike: false, code: false, textColor: "default", backgroundColor: "default" } }])],
    [para([text("🎉 👍🏽 שלום עולם, mixed עברית and English")], { props: { ...props, textAlignment: "right" } })],
    // Shift+Enter: a hard break inside one paragraph. Enter: another paragraph.
    [para([text("line one\nline two")]), para([text("second paragraph")])],
    [para([])],
    [para([text("parent")], { children: [para([text("nested")])] })],
  ];
  for (const body of bodies) {
    const out = checkCommentBody(body);
    assert.deepEqual(out, body);
    draws(out);
  }
});

test("bodies without ids, props or children (as the agent and other API clients send) pass", () => {
  const out = checkCommentBody([{ type: "paragraph", content: [text("short")] }]);
  assert.deepEqual(out, [{ type: "paragraph", props: {}, content: [text("short")], children: [] }]);
  draws(out);
});

test("false styles are dropped, unknown fields are refused", () => {
  assert.deepEqual(checkCommentBody([para([text("x", { bold: false, code: true })])])[0].content, [text("x", { code: true })]);
  refused([{ ...para([text("x")]), extra: 1 }]);
  refused([para([{ ...text("x"), extra: 1 }])]);
  refused([para([text("x")], { props: { ...props, level: 1 } })]);
});

test("rich text pasted into a comment passes", async () => {
  const html = `<p><strong>Bold</strong> <em>it</em> <u>u</u> <s>s</s> <code>c</code> <a href="https://example.com">link</a></p><p dir="rtl">שלום<br>עולם</p><p style="text-align:center;color:red;background-color:rgb(1, 2, 3)">centered</p><h1>Heading</h1><ul><li>item</li></ul>`;
  const blocks = await editor.tryParseHTMLToBlocks(html);
  draws(checkCommentBody(blocks));
});

test("what the comment editor can't draw is refused", () => {
  const bodies: unknown[] = [
    [{ type: "bogusBlock", content: [text("Unknown block")] }],
    [{ type: "image", props: { url: "http://127.0.0.1:9/pixel.png" } }],
    [{ type: "heading", content: [text("Title")] }],
    [para([{ type: "weird" }])],
    [null],
    [para([text("x")]), null],
    ["text"],
    [[para([text("x")])]],
    [para([text("Styled", { bold: "yes", textColor: 5 })])],
    [para([text("Styled", { bold: "yes" })])],
    [para([text("Styled", { bold: 1 })])],
    [para([text("Colored", { textColor: "red" })])],
    [para([text("Unknown style", { foo: true })])],
    [para([text("bold code", { code: true, bold: true })])],
    [para([{ type: "link", href: "https://x", content: [text("code link", { code: true })] }])],
    [para([{ type: "link", href: "https://x", content: [{ type: "mention", props: { user: "u" } }] }])],
    [para([{ type: "link", href: "https://x", content: "plain" }])],
    [para([{ type: "link", content: [text("no address")] }])],
    [para([{ type: "link", href: 5, content: [text("x")] }])],
    [para([{ type: "mention", props: { user: 5 } }])],
    [para([{ type: "mention" }])],
    [para([{ type: "mention", props: { user: "u" }, content: [text("x")] }])],
    [para([{ type: "pageMention", props: { pageId: "p", bold: "yes" } }])],
    [para([{ type: "pageMention", props: { pageId: "p", textColor: "red;background:url(x)" } }])],
    [para([{ type: "text", text: 5, styles: {} }])],
    [para([null])],
    [{ type: "paragraph", content: "Plain string content" }],
    [para([text("x")], { props: { ...props, textAlignment: "middle" } })],
    [para([text("x")], { props: null })],
    [para([text("x")], { children: [null] })],
    [para([text("x")], { children: [{ type: "image" }] })],
    [para([text("a")], { id: "same" }), para([text("b")], { id: "same" })],
    [para([text("x")], { id: 5 })],
    [JSON.parse('{"type":"paragraph","content":[],"__proto__":{"x":1}}')],
    [],
    "text",
    { type: "paragraph" },
    null,
    undefined,
  ];
  for (const body of bodies) refused(body);
});

test("nesting is bounded", () => {
  const nest = (levels: number): any => (levels === 1 ? para([text("leaf")]) : para([text("x")], { children: [nest(levels - 1)] }));
  draws(checkCommentBody([nest(MAX_COMMENT_DEPTH)]));
  refused([nest(MAX_COMMENT_DEPTH + 1)]);
});

test("a body over the size limit is 413 Comment is too long", () => {
  refused([para([text("x".repeat(MAX_COMMENT_BODY))])], 413);
  assert.throws(() => checkCommentBody([para([text("x".repeat(MAX_COMMENT_BODY))])]), /Comment is too long/);
  // Checked before the structure: a huge malformed body is also 413.
  refused(Array.from({ length: MAX_COMMENT_BODY }, () => null), 413);
});
