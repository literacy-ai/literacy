// Comments are attached to text by a mark that carries the thread id. Rebuilding a block or a
// page from new content drops those marks, so an agent's edit would detach people's comments.
// keepComments() puts them back where the commented words are still there.
import * as Y from "yjs";
import * as sha256 from "lib0/hash/sha256";
import * as buf from "lib0/buffer";

// Same as y-prosemirror's utils.hashOfJSON (not exported by the package).
function hashOfJSON(json: unknown) {
  const d = sha256.digest(buf.encodeAny(json));
  const N = 6;
  for (let i = N; i < d.length; i++) d[i % N] = d[i % N] ^ d[i];
  return buf.toBase64(d.slice(0, N));
}

export function commentAttr(threadId: string) {
  const attrs = { orphan: false, threadId };
  return { [`comment--${hashOfJSON({ type: "comment", attrs })}`]: attrs };
}

export const isCommentKey = (k: string) => k === "comment" || /^comment--[a-zA-Z0-9+/=]{8}$/.test(k);

type Delta = { insert: unknown; attributes?: Record<string, any> }[];

export function textOf(t: Y.XmlText) {
  return (t.toDelta() as Delta).map((d) => (typeof d.insert === "string" ? d.insert : "￼")).join("");
}

type TextNode = { blockId: string; text: Y.XmlText };

/** All text nodes directly inside a block's content element, with their block id. */
export function textNodes(frag: Y.XmlFragment): TextNode[] {
  const out: TextNode[] = [];
  const walk = (el: Y.XmlElement | Y.XmlFragment, blockId: string) => {
    for (const n of el.toArray()) {
      if (n instanceof Y.XmlText) out.push({ blockId, text: n });
      else if (n instanceof Y.XmlElement) walk(n, n.nodeName === "blockContainer" ? (n.getAttribute("id") as string) : blockId);
    }
  };
  walk(frag, "");
  return out;
}

/** One run of commented text. `at` counts from the start of its block. */
export type CommentSpan = {
  threadId: string;
  blockId: string;
  text: string;
  at: number;
  /** The run is all the text of its block. */
  whole: boolean;
  /** The run starts or ends inside a word. */
  cutStart: boolean;
  cutEnd: boolean;
  mark: Record<string, any>;
};

const WORD = /[\p{L}\p{N}\p{M}_]/u;
const joined = (text: string, i: number) => i > 0 && i < text.length && WORD.test(text[i - 1]) && WORD.test(text[i]);

export function commentSpans(nodes: TextNode[]): CommentSpan[] {
  const out: CommentSpan[] = [];
  const size = new Map<string, number>();
  for (const { blockId, text } of nodes) {
    const start = size.get(blockId) ?? 0;
    const full = textOf(text);
    const open = new Map<string, CommentSpan>();
    let i = 0;
    for (const d of text.toDelta() as Delta) {
      const length = typeof d.insert === "string" ? d.insert.length : 1;
      const here = new Set<string>();
      if (typeof d.insert === "string") {
        for (const [key, value] of Object.entries(d.attributes ?? {})) {
          if (!isCommentKey(key) || !value?.threadId) continue;
          here.add(key);
          const span = open.get(key);
          if (span) span.text += d.insert;
          else {
            const next = { threadId: value.threadId, blockId, text: d.insert, at: start + i, whole: false, cutStart: joined(full, i), cutEnd: false, mark: { [key]: value } };
            open.set(key, next);
            out.push(next);
          }
        }
      }
      for (const [key, span] of open) {
        if (here.has(key)) span.cutEnd = joined(full, i + length);
        else open.delete(key);
      }
      i += length;
    }
    size.set(blockId, start + full.length);
  }
  for (const span of out) span.whole = span.text.length === size.get(span.blockId);
  return out;
}

/** Where the commented words stand in `text`, never inside a longer word unless they already did. */
function occurrences(text: string, span: CommentSpan) {
  const out: number[] = [];
  for (let i = text.indexOf(span.text); i >= 0; i = text.indexOf(span.text, i + 1)) {
    if ((span.cutStart || !joined(text, i)) && (span.cutEnd || !joined(text, i + span.text.length))) out.push(i);
  }
  return out;
}

/**
 * Run a change to the page body and reattach comments whose text was rebuilt by it.
 * - In a block that kept its id: at the same words, the closest ones if they repeat. A comment on
 *   the whole block stays on the whole block.
 * - In other rebuilt blocks: only if the words appeared once on the page before and once after,
 *   so a comment never moves to an unrelated sentence.
 * Otherwise the comment stays in the page's list without a place in the text.
 */
export function keepComments(frag: Y.XmlFragment, change: () => void) {
  const old = textNodes(frag);
  const spans = commentSpans(old).filter((s) => s.text.trim());
  if (!spans.length) return change();
  const oldTexts = old.map((n) => textOf(n.text));
  const existing = new Set(old.map((n) => n.text));
  change();
  const nodes = textNodes(frag);
  const rebuilt = nodes.filter((n) => !existing.has(n.text));
  if (!rebuilt.length) return;
  // Untouched blocks, and moved ones (copied with their marks), still have their comments.
  const attached = new Set(commentSpans(nodes).map((s) => `${s.threadId} ${s.blockId}`));
  for (const span of spans) {
    if (attached.has(`${span.threadId} ${span.blockId}`)) continue;
    const mark = (text: Y.XmlText, index: number, length: number) => text.format(index, length, span.mark);
    const same = rebuilt.filter((n) => n.blockId === span.blockId);
    let best: { text: Y.XmlText; index: number; distance: number } | null = null;
    let start = 0;
    for (const n of same) {
      const text = textOf(n.text);
      for (const index of occurrences(text, span)) {
        const distance = Math.abs(start + index - span.at);
        if (!best || distance < best.distance) best = { text: n.text, index, distance };
      }
      start += text.length;
    }
    if (best) {
      mark(best.text, best.index, span.text.length);
      continue;
    }
    if (span.whole && same.length === 1 && textOf(same[0].text).trim()) {
      mark(same[0].text, 0, same[0].text.length);
      continue;
    }
    if (oldTexts.reduce((sum, text) => sum + occurrences(text, span).length, 0) !== 1) continue;
    const hits = nodes.flatMap((n) => occurrences(textOf(n.text), span).map((index) => ({ n, index })));
    if (hits.length === 1 && !existing.has(hits[0].n.text)) mark(hits[0].n.text, hits[0].index, span.text.length);
  }
}
