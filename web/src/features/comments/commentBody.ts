// What is in a comment's text: whether a comment box holds anything worth sending, and a body
// that the comment editor can always draw (a stored body it cannot read must not take the page down).
import { blockToNode, type BlockNoteEditor } from "@blocknote/core";
import type { CommentData } from "@blocknote/core/comments";

type Editor = BlockNoteEditor<any, any, any>;

/** Characters that show nothing: spaces of every kind, zero-width ones and direction marks. */
const INVISIBLE = /[\s​-‏‪-‮⁠-⁤⁦-⁩﻿]/gu;
const blankText = (text: unknown) => typeof text !== "string" || text.replace(INVISIBLE, "") === "";

function blankInline(content: unknown): boolean {
  if (!Array.isArray(content)) return content === undefined || content === null;
  return content.every((c) => {
    if (c?.type === "text") return blankText(c.text);
    if (c?.type === "link") return blankInline(c.content);
    // A mention or any other piece that is not text counts as something written.
    return false;
  });
}

/** True when blocks hold no text: only spaces, empty lines or empty paragraphs. A mention or an emoji is text. */
export function isBlankBody(blocks: readonly any[]): boolean {
  return blocks.every(
    (b) =>
      b &&
      // Blocks with no text at all (an image) are something.
      (Array.isArray(b.content) || b.content === undefined) &&
      (b.content !== undefined || b.type === "paragraph") &&
      blankInline(b.content) &&
      isBlankBody(b.children ?? []),
  );
}

const blankAwareEditors = new WeakSet<object>();
/**
 * BlockNote calls a box empty only with one empty paragraph, so "   " or a few empty lines could be
 * sent. Make the box's isEmpty (Send, Save, Enter) count those as empty too.
 */
export function blankAware(editor: Editor) {
  if (blankAwareEditors.has(editor)) return editor;
  blankAwareEditors.add(editor);
  Object.defineProperty(editor, "isEmpty", {
    configurable: true,
    get: () => isBlankBody(editor.document),
  });
  return editor;
}

// ---------- bodies the comment editor can draw ----------

/** Shown in place of a comment whose stored text cannot be drawn. */
export const UNREADABLE_COMMENT = "This comment can’t be shown.";

/** True when BlockNote can make a document of these blocks (what the comment's editor does with them). */
function drawable(body: unknown, editor: Editor): boolean {
  if (!Array.isArray(body) || !body.length) return false;
  try {
    const pm = editor.pmSchema;
    const nodes = body.map((b) => blockToNode(b, pm, editor.schema.styleSchema).toJSON());
    pm.nodeFromJSON({ type: "doc", content: [{ type: "blockGroup", content: nodes }] }).check();
    return stylesOk(body, editor);
  } catch {
    return false;
  }
}

/** Styles have the values their kind takes (true for bold, a string for a color). */
function stylesOk(blocks: any[], editor: Editor): boolean {
  const schema = editor.schema.styleSchema as Record<string, { propSchema: "boolean" | "string" }>;
  const ok = (styles: unknown) =>
    styles === undefined ||
    (typeof styles === "object" &&
      styles !== null &&
      Object.entries(styles).every(([k, v]) => schema[k] && (schema[k].propSchema === "boolean" ? v === true : typeof v === "string")));
  const inline = (content: unknown): boolean =>
    !Array.isArray(content) || content.every((c) => (c?.type === "text" ? ok(c.styles) : c?.type === "link" ? inline(c.content) : true));
  return blocks.every((b) => inline(b?.content) && stylesOk(Array.isArray(b?.children) ? b.children : [], editor));
}

function cleanStyles(styles: unknown, editor: Editor) {
  const schema = editor.schema.styleSchema as Record<string, { propSchema: "boolean" | "string" }>;
  const out: Record<string, true | string> = {};
  if (styles && typeof styles === "object") {
    for (const [k, v] of Object.entries(styles)) {
      if (!schema[k]) continue;
      if (schema[k].propSchema === "boolean" ? v === true : typeof v === "string") out[k] = v as true | string;
    }
  }
  return out;
}

function cleanInline(content: unknown, editor: Editor, plain: boolean): any[] {
  if (typeof content === "string") return [{ type: "text", text: content, styles: {} }];
  if (!Array.isArray(content)) return [];
  const known = editor.schema.inlineContentSchema as Record<string, unknown>;
  const out: any[] = [];
  for (const c of content) {
    if (!c || typeof c !== "object") continue;
    if (c.type === "text" && typeof c.text === "string") out.push({ type: "text", text: c.text, styles: plain ? {} : cleanStyles(c.styles, editor) });
    else if (c.type === "link" && typeof c.href === "string" && !plain) out.push({ type: "link", href: c.href, content: cleanInline(c.content, editor, plain) });
    else if (c.type === "link") out.push(...cleanInline(c.content, editor, plain));
    else if (!plain && typeof c.type === "string" && c.type !== "text" && known[c.type]) out.push(c);
    else if (typeof c.text === "string") out.push({ type: "text", text: c.text, styles: {} });
  }
  return out;
}

/** The text of the blocks as plain paragraphs (unknown block kinds become paragraphs, things without text go). */
function cleanBlocks(blocks: unknown, editor: Editor, plain: boolean): any[] {
  if (!Array.isArray(blocks)) return [];
  const out: any[] = [];
  for (const b of blocks) {
    if (!b || typeof b !== "object") continue;
    const content = cleanInline((b as any).content, editor, plain);
    if (content.length) out.push({ type: "paragraph", content });
    out.push(...cleanBlocks((b as any).children, editor, plain));
  }
  return out;
}

const placeholder = () => [{ type: "paragraph", content: [{ type: "text", text: UNREADABLE_COMMENT, styles: { italic: true } }] }];

const safe = new WeakMap<CommentData, CommentData>();
/**
 * The comment as the comment editor can draw it: unchanged when its body is fine; otherwise its
 * text as plain paragraphs, or a short note that it can't be shown. `editor`: one with the
 * comment editor's schema.
 */
export function drawableComment(comment: CommentData, editor: Editor): CommentData {
  if (!comment.body) return comment;
  const known = safe.get(comment);
  if (known) return known;
  let result = comment;
  if (!drawable(comment.body, editor)) {
    const tries = [cleanBlocks(comment.body, editor, false), cleanBlocks(comment.body, editor, true)];
    const body = tries.find((b) => b.length && !isBlankBody(b) && drawable(b, editor)) ?? placeholder();
    result = { ...comment, body } as CommentData;
  }
  safe.set(comment, result);
  return result;
}
