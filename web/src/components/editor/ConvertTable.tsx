import { useState } from "react";
import { api, keys, queryClient } from "../../lib/api";
import { Popover } from "../Popover";
import { toast } from "../Toast";

function cellText(cell: any): string {
  if (typeof cell === "string") return cell;
  if (cell.props?.colspan > 1 || cell.props?.rowspan > 1) throw new Error("Split merged cells before converting.");
  const parts = Array.isArray(cell) ? cell : cell.content;
  return parts.map((part: any) => {
    if (part.type === "text") return part.text;
    if (part.type === "link") {
      const label = cellText(part.content);
      return label === part.href ? label : label + " (" + part.href + ")";
    }
    // Never copy a restricted page title or a person's details into plain text.
    throw new Error("Replace mentions and other special content with text before converting.");
  }).join("");
}

export function ConvertTable({ editor, block, pageId, rect, close }: {
  editor: any; block: any; pageId: string; rect: DOMRect; close: () => void;
}) {
  const [original] = useState(() => JSON.stringify(block.content));
  const [title, setTitle] = useState("");
  const [header, setHeader] = useState(!!block.content.headerRows);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const unchanged = () => editor.isEditable && editor.prosemirrorView?.dom.isConnected &&
    JSON.stringify(editor.getBlock(block.id)?.content) === original;
  const convert = async () => {
    if (busy) return;
    setBusy(true);
    try {
      if (!unchanged()) throw new Error("The table changed. Close this menu and try again.");
      const rows = block.content.rows.map((row: any) => row.cells.map(cellText));
      const db = await api<{ id: string }>("pages/" + pageId + "/table-database", { body: { title, header, rows } });
      void queryClient.invalidateQueries({ queryKey: keys.bootstrap });
      if (unchanged()) {
        editor.updateBlock(block.id, { type: "page", props: { pageId: db.id, display: "embedded" } });
      } else {
        toast("The table changed. The database was saved separately in the sidebar.");
      }
      close();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't convert the table.");
      setBusy(false);
    }
  };
  return <Popover anchor={rect} width={338} onClose={() => { if (!busy) close(); }}>
    <form className="lit-convert-table" onSubmit={e => { e.preventDefault(); void convert(); }}>
      <strong>Turn into database</strong>
      <input className="lit-ref-input" autoFocus placeholder="Database name" aria-label="Database name"
        value={title} disabled={busy} onChange={e => setTitle(e.target.value)} />
      <label><input type="checkbox" checked={header} disabled={busy} onChange={e => setHeader(e.target.checked)} /> Use first row as column names</label>
      <div>The first column becomes the row title. Cells keep their text and links as plain text.</div>
      {error && <div role="alert">{error}</div>}
      <footer>
        <button type="button" className="lit-btn" disabled={busy} onClick={close}>Cancel</button>
        <button type="submit" className="lit-btn lit-btn-primary" disabled={busy}>{busy ? "Converting…" : "Convert"}</button>
      </footer>
    </form>
  </Popover>;
}
