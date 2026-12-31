import { useState } from "react";
import { downloadFilename, originalFilename } from "../../../../shared/filename";
import { I } from "../Icons";
import { Popover, type Anchor } from "../Popover";

export function RenameFile({ anchor, initial, save, close }: {
  anchor: Anchor; initial: string; save: (name: string) => void; close: () => void;
}) {
  const [draft, setDraft] = useState(initial);
  const name = originalFilename(draft);
  const valid = name && name === draft.trim();
  return (
    <Popover anchor={anchor} onClose={close} width={320} className="lit-rename-pop">
      <form className="lit-rename" onSubmit={e => {
        e.preventDefault();
        if (!valid) return;
        const next = downloadFilename(name, initial);
        if (next && next !== initial) save(next);
        close();
      }}>
        <input className="lit-input" dir="auto" aria-label="File name" autoFocus autoComplete="off"
          maxLength={512} value={draft} onChange={e => setDraft(e.target.value)}
          onFocus={e => {
            const dot = draft.lastIndexOf(".");
            e.currentTarget.setSelectionRange(0, dot > 0 ? dot : draft.length);
          }} />
        <button type="submit" className="lit-icon-btn" aria-label="Save file name" disabled={!valid}>
          <I.CircleCheck />
        </button>
      </form>
    </Popover>
  );
}
