// Comment text agents write, as comment blocks (see shared/commentBody.ts for what a comment
// may hold). Plain text, with links made clickable: [text](address) with a web or /p/ address,
// or a bare web address. Comments hold no other Markdown, so everything else stays as typed.
// Which links become page mentions is decided in live.ts (commentBlocks), with the database.
import crypto from "node:crypto";

const COMMENT_LINK = /\[([^\]\n]*)\]\(\s*<?(https?:\/\/[^\s<>()]+|\/p\/[^\s<>()]+)>?\s*\)|https?:\/\/[^\s<>"]+/g;

/** A bare address without the punctuation that ends a sentence around it: "(see https://x/p/a)." */
export function trimAddress(url: string) {
  const count = (s: string, c: string) => s.split(c).length - 1;
  let end = url.length;
  while (end > 0) {
    const c = url[end - 1];
    const head = url.slice(0, end);
    const unbalanced = (open: string) => count(head, c) > count(head, open);
    if (/[.,;:!?'"]/.test(c) || (c === ")" && unbalanced("(")) || (c === "]" && unbalanced("["))) end--;
    else break;
  }
  return url.slice(0, end);
}

type Run = { type: "text"; text: string; styles: Record<string, never> };
export type CommentInline = Run | { type: "link"; href: string; content: Run[] } | { type: "pageMention"; props: { pageId: string } };

const run = (text: string): Run => ({ type: "text", text, styles: {} });

function inline(p: string): CommentInline[] {
  const out: CommentInline[] = [];
  let at = 0;
  for (const m of p.matchAll(COMMENT_LINK)) {
    const markdown = m[2] !== undefined;
    const href = markdown ? m[2] : trimAddress(m[0]);
    if (!/^(https?:\/\/.|\/p\/.)/.test(href)) continue;
    if (m.index > at) out.push(run(p.slice(at, m.index)));
    out.push({ type: "link", href, content: [run(markdown && m[1].trim() ? m[1] : href)] });
    at = m.index + (markdown ? m[0].length : href.length);
  }
  if (at < p.length) out.push(run(p.slice(at)));
  return out;
}

/** Comment text as comment blocks: one paragraph per part between blank lines, links clickable. */
export function commentBody(text: string) {
  return text
    .split(/\n{2,}|\r\n\r\n/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => ({
      id: crypto.randomUUID(),
      type: "paragraph" as const,
      props: { textColor: "default", backgroundColor: "default", textAlignment: "left" },
      content: inline(p),
      children: [] as never[],
    }));
}
