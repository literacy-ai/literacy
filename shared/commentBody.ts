// What a comment body may contain: checked by the server (REST routes, the live connection,
// imports) and by the comment box before it sends.
//
// Comment bodies are stored as BlockNote blocks and drawn by the comment editor with
// commentSchema (shared/schema.ts). A body that schema can't draw makes BlockNote throw while
// it opens the page, which blanks the app for everyone who opens it. So the server accepts
// exactly what the comment editor produces and returns a clean copy with only known fields:
//
// - blocks: paragraph only (props backgroundColor, textColor, textAlignment), nested
//   paragraphs up to MAX_COMMENT_DEPTH (Tab nests a block in the composer too)
// - inline content: styled text, links (text inside), person mentions, page mentions
// - styles: bold, italic, underline, strike, code; true or false. Code can't be combined with
//   another style or sit inside a link (its mark excludes every other mark).

export const MAX_COMMENT_BODY = 100_000;
export const MAX_COMMENT_DEPTH = 8;
const MAX_ID = 100;
const MAX_HREF = 4_000;

export class CommentBodyError extends Error {
  constructor(public status: 400 | 413, message: string) {
    super(message);
  }
}

const STYLES = ["bold", "italic", "underline", "strike", "code"] as const;
type Style = (typeof STYLES)[number];
type Styles = Partial<Record<Style, true>>;
const ALIGN = ["left", "center", "right", "justify"] as const;
// Named colors and CSS color values ("red", "#fff", "rgb(1, 2, 3)"), as pasted text may carry.
const COLOR = /^[A-Za-z0-9#(),.%\s-]{1,64}$/;

type Text = { type: "text"; text: string; styles: Styles };
type Inline =
  | Text
  | { type: "link"; href: string; content: Text[] }
  | { type: "mention"; props: { user: string } }
  | { type: "pageMention"; props: Record<string, string | boolean> };
export type CommentBlock = {
  id?: string;
  type: "paragraph";
  props: { backgroundColor?: string; textColor?: string; textAlignment?: string };
  content: Inline[];
  children: CommentBlock[];
};

const bad = (message: string): never => {
  throw new CommentBodyError(400, message);
};

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function onlyKeys(o: Record<string, unknown>, allowed: readonly string[], what: string) {
  // Fields set to undefined are absent: BlockNote's own bodies have them (a mention's content), and
  // JSON drops them, but bodies written over the live connection keep them.
  for (const k of Object.keys(o)) if (o[k] !== undefined && !allowed.includes(k)) bad(`${what} has an unknown field: ${k.slice(0, 40)}`);
}

function str(v: unknown, what: string, max: number, required = false): string {
  if (typeof v !== "string") return bad(`${what} must be text`);
  if (v.length > max) bad(`${what} is too long`);
  if (required && !v) bad(`${what} is missing`);
  return v;
}

const color = (v: unknown, what: string) => {
  const s = str(v, what, 64);
  return COLOR.test(s) ? s : bad(`${what} is not a color`);
};

function styles(raw: unknown, inLink: boolean): Styles {
  if (raw === undefined) return {};
  if (!isObject(raw)) return bad("Text styles must be an object");
  onlyKeys(raw, STYLES, "Text styles");
  const out: Styles = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v !== "boolean") bad(`Style ${k} must be true or false`);
    if (v) out[k as Style] = true;
  }
  if (out.code && (inLink || Object.keys(out).length > 1)) bad("Code text can't have other styles or be a link");
  return out;
}

function text(raw: Record<string, unknown>, inLink: boolean): Text {
  onlyKeys(raw, ["type", "text", "styles"], "Text");
  return { type: "text", text: str(raw.text, "Text", MAX_COMMENT_BODY), styles: styles(raw.styles, inLink) };
}

function inline(raw: unknown): Inline {
  if (!isObject(raw)) return bad("Comment content must be a list of text, links and mentions");
  switch (raw.type) {
    case "text":
      return text(raw, false);
    case "link": {
      onlyKeys(raw, ["type", "href", "content"], "Link");
      if (!Array.isArray(raw.content)) bad("Link text must be a list");
      const content = (raw.content as unknown[]).map((c) =>
        isObject(c) && c.type === "text" ? text(c, true) : bad("A link can only hold text"),
      );
      return { type: "link", href: str(raw.href, "Link address", MAX_HREF, true), content };
    }
    case "mention": {
      onlyKeys(raw, ["type", "props"], "Mention");
      if (!isObject(raw.props)) return bad("Mention must name a person");
      onlyKeys(raw.props, ["user"], "Mention");
      return { type: "mention", props: { user: str(raw.props.user, "Mentioned person", MAX_ID, true) } };
    }
    case "pageMention": {
      onlyKeys(raw, ["type", "props"], "Page mention");
      const p = raw.props;
      if (!isObject(p)) return bad("Page mention must name a page");
      onlyKeys(p, [...STYLES, "textColor", "backgroundColor", "pageId", "viewId"], "Page mention");
      const props: Record<string, string | boolean> = { pageId: str(p.pageId, "Mentioned page", MAX_ID, true) };
      if (p.viewId !== undefined) props.viewId = str(p.viewId, "Mentioned view", MAX_ID);
      for (const s of STYLES) {
        if (p[s] === undefined) continue;
        if (typeof p[s] !== "boolean") bad(`Style ${s} must be true or false`);
        props[s] = p[s] as boolean;
      }
      for (const c of ["textColor", "backgroundColor"] as const) if (p[c] !== undefined) props[c] = color(p[c], "Mention color");
      return { type: "pageMention", props };
    }
    default:
      return bad("Comments can only hold text, links and mentions");
  }
}

function block(raw: unknown, depth: number, ids: Set<string>): CommentBlock {
  if (!isObject(raw)) return bad("Comment body must be a list of paragraphs");
  if (raw.type !== "paragraph") bad("Comments can only hold paragraphs");
  onlyKeys(raw, ["id", "type", "props", "content", "children"], "Paragraph");
  const out: CommentBlock = { type: "paragraph", props: {}, content: [], children: [] };
  if (raw.id !== undefined) {
    const id = str(raw.id, "Paragraph id", MAX_ID, true);
    if (ids.has(id)) bad("Paragraph ids must be unique");
    ids.add(id);
    out.id = id;
  }
  if (raw.props !== undefined) {
    const p = raw.props;
    if (!isObject(p)) return bad("Paragraph props must be an object");
    onlyKeys(p, ["backgroundColor", "textColor", "textAlignment"], "Paragraph props");
    if (p.backgroundColor !== undefined) out.props.backgroundColor = color(p.backgroundColor, "Paragraph color");
    if (p.textColor !== undefined) out.props.textColor = color(p.textColor, "Paragraph color");
    if (p.textAlignment !== undefined) {
      if (!ALIGN.includes(p.textAlignment as never)) bad("Paragraph alignment is not valid");
      out.props.textAlignment = p.textAlignment as string;
    }
  }
  if (raw.content !== undefined) {
    if (!Array.isArray(raw.content)) bad("Paragraph content must be a list");
    out.content = (raw.content as unknown[]).map(inline);
  }
  if (raw.children !== undefined) {
    if (!Array.isArray(raw.children)) bad("Paragraph children must be a list");
    const children = raw.children as unknown[];
    if (children.length && depth >= MAX_COMMENT_DEPTH) bad("Comment paragraphs are nested too deeply");
    out.children = children.map((c) => block(c, depth + 1, ids));
  }
  return out;
}

/**
 * A comment body as the comment editor sends it, checked and copied with only known fields.
 * Throws CommentBodyError: 413 when too long, 400 for anything the comment editor can't draw.
 */
export function checkCommentBody(raw: unknown): CommentBlock[] {
  if (!Array.isArray(raw) || !raw.length) bad("Comment body must be a list of blocks");
  if (JSON.stringify(raw).length > MAX_COMMENT_BODY) throw new CommentBodyError(413, "Comment is too long");
  const ids = new Set<string>();
  return (raw as unknown[]).map((b) => block(b, 1, ids));
}
