import { Fragment, memo, useLayoutEffect, useState, type ReactNode } from "react";
import * as Y from "yjs";
import { COLOR_NAMES as COLORS } from "../../components/editor/blockTypes";
import { treeNode } from "../../lib/api";
import { watchPrefetchedDoc } from "../../lib/collab";
import { editorMode } from "../sharing/access";

export function highlightMatches(text: string, pattern: RegExp | null): ReactNode {
  if (!pattern) return text;
  const parts = text.split(pattern);
  return parts.map((p, i) => (i % 2 === 1 ? <mark key={i}>{p}</mark> : <Fragment key={i}>{p}</Fragment>));
}

type Paint = { textColor?: string; backgroundColor?: string };
type Run = Paint & {
  from: number; to: number;
  bold?: boolean; italic?: boolean; underline?: boolean; strike?: boolean; code?: boolean;
};
type Line = Paint & {
  text: string; kind?: string; level?: number; checked?: boolean; runs: Run[];
};

function color(value: unknown) {
  return COLORS.find(c => c !== "default" && c === value);
}

function paint({ textColor, backgroundColor }: Paint) {
  return (textColor ? " lit-fg-" + textColor : "") + (backgroundColor ? " lit-bg-" + backgroundColor : "");
}

// Only decorate text returned by the permission-checked preview. Mentions,
// captions and other non-text nodes keep the server's labels. Never parse the
// full document or create an editor, even for a very large page.
function decorate(text: string, fragment: Y.XmlFragment) {
  const lines: Line[] = text.split("\n", 16).map(text => ({ text, runs: [] }));
  let visited = 0, count = 0, index = 0, offset = 0;
  for (const node of fragment.createTreeWalker(() => true)) {
    if (++visited > 100 || index >= lines.length || count >= 64) break;
    if (!(node instanceof Y.XmlText) || !node.length) continue;
    if (node.length > 2048 || !(node.parent instanceof Y.XmlElement)) break;
    const runs = node.toDelta();
    const value = runs.map((r: { insert: unknown }) => typeof r.insert === "string" ? r.insert : "").join("");
    if (!value || value.includes("\n")) continue;
    // A saved excerpt can lag behind local edits. Skip anything we cannot match.
    let start = lines[index].text.indexOf(value, offset);
    if (start < 0) {
      const next = lines.findIndex((line, i) => i > index && line.text.includes(value));
      if (next < 0) continue;
      index = next;
      start = lines[index].text.indexOf(value);
    }
    const line = lines[index];
    const props = node.parent.getAttributes();
    line.kind = node.parent.nodeName;
    line.level = props.level === 1 || props.level === 2 ? props.level : undefined;
    line.checked = !!props.checked;
    line.textColor = color(props.textColor);
    line.backgroundColor = color(props.backgroundColor);
    offset = start;
    for (const { insert, attributes: marks } of runs) {
      if (++count > 64) break;
      if (typeof insert !== "string") continue;
      const from = offset;
      offset += insert.length;
      if (marks) line.runs.push({
        from, to: offset, bold: !!marks.bold, italic: !!marks.italic,
        underline: !!(marks.underline || marks.link), strike: !!marks.strike, code: !!marks.code,
        textColor: color(marks.textColor?.stringValue), backgroundColor: color(marks.backgroundColor?.stringValue),
      });
    }
    if (offset === line.text.length) { index++; offset = 0; }
  }
  return lines;
}

function content(line: Line, pattern: RegExp | null) {
  let offset = 0;
  const parts: ReactNode[] = [];
  for (const run of line.runs) {
    if (run.from > offset) parts.push(highlightMatches(line.text.slice(offset, run.from), pattern));
    let part = highlightMatches(line.text.slice(run.from, run.to), pattern);
    if (run.bold) part = <strong>{part}</strong>;
    if (run.italic) part = <em>{part}</em>;
    if (run.underline) part = <u>{part}</u>;
    if (run.strike) part = <s>{part}</s>;
    if (run.code) part = <code>{part}</code>;
    parts.push(<span key={run.from} data-text-color={run.textColor} className={paint(run)}>{part}</span>);
    offset = run.to;
  }
  if (offset < line.text.length) parts.push(highlightMatches(line.text.slice(offset), pattern));
  return parts;
}

export const PreviewText = memo(function PreviewText({ id, text, pattern }: {
  id: string; text: string; pattern: RegExp | null;
}) {
  const [preview, setPreview] = useState<{ text: string; lines: Line[] }>();
  // For warm pages, apply styles before the first preview paint. Results are already visible.
  useLayoutEffect(() => {
    const page = treeNode(id);
    if (!page?.level || page.kind !== "page") return;
    return watchPrefetchedDoc(id, editorMode(page.level, page.locked), fragment => {
      setPreview(fragment ? { text, lines: decorate(text, fragment) } : undefined);
    });
  }, [id, text]);
  if (preview?.text !== text) return <p dir="auto">{highlightMatches(text, pattern)}</p>;
  return <div className="lit-preview-text">{preview.lines.map((line, i) => (
    <p key={i} dir="auto" className={"lit-preview-block" + paint(line)}
      data-kind={line.kind} data-level={line.level} data-checked={line.checked || undefined}>
      {content(line, pattern)}
    </p>
  ))}</div>;
});
