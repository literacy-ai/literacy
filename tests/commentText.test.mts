import assert from "node:assert/strict";
import test from "node:test";
import { ServerBlockNoteEditor } from "@blocknote/server-util";
import { getDocument } from "@blocknote/server-util/dom";
import { blockToNode } from "@blocknote/core";
import { commentSchema } from "../shared/schema.ts";
import { checkCommentBody } from "../shared/commentBody.ts";
import { commentBody, trimAddress } from "../server/features/agent/commentText.ts";

const editor = ServerBlockNoteEditor.create({ schema: commentSchema } as any, getDocument());
const bn = (editor as any).editor;
function draws(blocks: unknown[]) {
  const nodes = blocks.map((b) => blockToNode(b as any, bn.pmSchema, bn.schema.styleSchema).toJSON());
  bn.pmSchema.nodeFromJSON({ type: "doc", content: [{ type: "blockGroup", content: nodes }] }).check();
}

const text = (t: string) => ({ type: "text", text: t, styles: {} });
const link = (href: string, label = href) => ({ type: "link", href, content: [text(label)] });
const inline = (s: string) => {
  const body = commentBody(s);
  assert.equal(body.length, 1);
  return body[0].content;
};

test("plain comment text stays one text run", () => {
  assert.deepEqual(inline("Is this the right word? [not a link] (nor this) **stars stay**"), [text("Is this the right word? [not a link] (nor this) **stars stay**")]);
  assert.deepEqual(inline("שלום עולם, hello"), [text("שלום עולם, hello")]);
});

test("bare web addresses become links, without the punctuation around them", () => {
  const url = "https://app.example.test/p/bahbjj34vo2dcggx";
  assert.deepEqual(inline(`To be defined in the New dungeon template: ${url}`), [text("To be defined in the New dungeon template: "), link(url)]);
  assert.deepEqual(inline(`(see ${url}).`), [text("(see "), link(url), text(").")]);
  assert.deepEqual(inline(`"${url}", then`), [text('"'), link(url), text('", then')]);
  assert.deepEqual(inline(`${url}?`), [link(url), text("?")]);
  assert.equal(trimAddress("https://en.wikipedia.org/wiki/Foo_(bar))."), "https://en.wikipedia.org/wiki/Foo_(bar)");
  assert.deepEqual(inline("https:// alone"), [text("https:// alone")]);
});

test("Markdown links keep their text; /p/ addresses count, other relative ones do not", () => {
  assert.deepEqual(inline("Read [the plan](https://x.test/p/abc) now"), [text("Read "), link("https://x.test/p/abc", "the plan"), text(" now")]);
  assert.deepEqual(inline("[](https://x.test/p/abc)"), [link("https://x.test/p/abc")]);
  assert.deepEqual(inline("[Plan](/p/abc)"), [link("/p/abc", "Plan")]);
  assert.deepEqual(inline("[Plan](<https://x.test/p/abc>)"), [link("https://x.test/p/abc", "Plan")]);
  assert.deepEqual(inline("[x](javascript:alert(1)) [y](../up)"), [text("[x](javascript:alert(1)) [y](../up)")]);
  assert.deepEqual(inline("a https://a.test and [b](https://b.test)"), [text("a "), link("https://a.test"), text(" and "), link("https://b.test", "b")]);
});

test("paragraphs split on blank lines; every body is one the comment editor accepts and draws", () => {
  const body = commentBody("First https://a.test/x\n\n\nSecond [b](/p/abc)\nsame paragraph");
  assert.equal(body.length, 2);
  assert.deepEqual(body[1].content, [text("Second "), link("/p/abc", "b"), text("\nsame paragraph")]);
  const mention = { ...body[0], content: [text("See "), { type: "pageMention", props: { pageId: "abc" } }] };
  for (const b of [body, [mention]]) {
    checkCommentBody(b);
    draws(b);
  }
});
