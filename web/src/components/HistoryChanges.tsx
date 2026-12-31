import { diffArrays } from "diff";
import { useMemo } from "react";

type Part = {
  type: string;
  text?: string;
  content?: Part[] | { rows: { cells: Part[] }[] };
  props?: Record<string, unknown>;
};
type Block = Part & { id: string; children?: Block[] };
type Line = { id: string; signature: string; text: string; heading: string; type: string; depth: number };
type Edit = { before?: Line; after?: Line };

function textOf(part: Part): string {
  const { type, content, props: p = {} } = part;
  if (part.text != null) return part.text;
  if (content && !Array.isArray(content)) {
    return content.rows.map(row => row.cells.map(textOf).join(" | ")).join("\n");
  }
  const text = content?.map(textOf).join("") ?? "";
  switch (type) {
    case "checkListItem": return (p.checked ? "☑ " : "☐ ") + text;
    case "bulletListItem": return "• " + text;
    case "callout": return [p.icon, text].filter(Boolean).join(" ");
    case "equation":
    case "inlineEquation": return String(p.expression ?? "");
    case "dateMention": return [p.date, p.time].filter(Boolean).join(" ");
    case "mention": return "@User";
    case "pageMention":
    case "page": return "Page link";
    case "linkMention": return String(p.title || p.url || "Link");
    case "divider": return "Divider";
    case "toc": return "Table of contents";
    default: return text || [p.name || p.title || p.url, p.caption].filter(Boolean).join(" · ");
  }
}

function lines(blocks: Block[]) {
  const result: Line[] = [];
  function visit(list: Block[], depth: number, heading: string) {
    for (const block of list) {
      const { type, props, content } = block;
      const text = textOf(block);
      const signature = JSON.stringify([depth, type, props, content]);
      result.push({ id: block.id, signature, text, type, depth, heading });
      if (type === "heading") heading = text;
      if (block.children?.length) visit(block.children, depth + 1, heading);
    }
  }
  visit(blocks, 0, "");
  return result;
}

// Align edits by persistent block ID. Restores and imports can regenerate IDs,
// so use identical content as an anchor when the two versions share no IDs.
function compare(before: Block[], after: Block[]) {
  const a = lines(before), b = lines(after);
  const ids = new Set(a.map(line => line.id));
  const shared = b.some(line => line.id && ids.has(line.id));
  const parts = diffArrays(a, b, {
    comparator: (x, y) => shared ? x.id === y.id : x.signature === y.signature,
    maxEditLength: 600,
  });
  if (!parts) return null;
  const edits: Edit[] = [];
  let i = 0, j = 0;
  for (let k = 0; k < parts.length; k++) {
    const part = parts[k];
    // A rewritten paragraph with a regenerated ID still gets word highlights.
    if (!shared && part.removed && part.count === 1 && parts[k + 1]?.added &&
        parts[k + 1].count === 1 && a[i].type === b[j].type) {
      edits.push({ before: a[i++], after: b[j++] });
      k++;
      continue;
    }
    for (let n = 0; n < part.count; n++) {
      const old = part.added ? undefined : a[i++];
      const next = part.removed ? undefined : b[j++];
      if (old?.signature !== next?.signature) edits.push({ before: old, after: next });
    }
  }
  return edits;
}

function Words({ before, after }: { before: string; after: string }) {
  const tokens = (s: string) => s.match(/[\p{L}\p{M}\p{N}]+|\s+|./gu) ?? [];
  const parts = before.length + after.length < 20000
    ? diffArrays(tokens(before), tokens(after), { maxEditLength: 200 })
    : null;
  if (!parts) return <><del>{before}</del><br /><ins>{after}</ins></>;
  return parts.map(({ added, removed, value }, i) => {
    const text = value.join("");
    return added ? <ins key={i}>{text}</ins> : removed ? <del key={i}>{text}</del> : text;
  });
}

function Change({ before, after }: Edit) {
  const line = (after ?? before)!;
  const label = line.text || (line.type === "paragraph" ? "Empty paragraph" : line.type);
  const note = before && after && (
    before.type !== after.type ? "Block type changed" :
    before.depth !== after.depth ? "Indentation changed" :
    before.text === after.text ? "Formatting or properties changed" : null
  );
  return (
    <div className="lit-change" data-type={line.type}>
      <span className="lit-change-mark" aria-label={!before ? "Added" : !after ? "Removed" : "Edited"}>
        {!before ? "+" : !after ? "−" : "~"}
      </span>
      <div dir="auto">
        {!before ? <ins>{label}</ins> : !after ? <del>{label}</del> :
          before.text === after.text ? label : <Words before={before.text} after={after.text} />}
        {note && <div className="lit-change-note">{note}</div>}
      </div>
    </div>
  );
}

export default function HistoryChanges({ before, after }: { before: unknown[]; after: unknown[] }) {
  const edits = useMemo(() => compare(before as Block[], after as Block[]), [before, after]);
  if (!edits) return <div className="lit-empty-note">Too many changes to display. Try comparing closer versions.</div>;
  if (!edits.length) return <div className="lit-empty-note">No changes to the page content.</div>;
  let heading = "";
  return (
    <div className="lit-changes">
      <div className="lit-change-summary">
        {edits.length} {edits.length === 1 ? "change" : "changes"}
        <span className="lit-added">Added</span><span className="lit-removed">Removed</span>
      </div>
      {edits.map((edit, i) => {
        const line = (edit.after ?? edit.before)!;
        const context = line.heading !== heading && line.heading;
        heading = line.type === "heading" ? line.text : line.heading;
        return (
          <div key={i}>
            {context && <div className="lit-change-context">{context}</div>}
            <Change {...edit} />
          </div>
        );
      })}
    </div>
  );
}
