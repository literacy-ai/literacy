import { useLayoutEffect, useRef, useState } from "react";
import { isComposing } from "../lib/shortcuts";
import { useEscapeToClose } from "../lib/useEscapeToClose";
import { cyclePaletteFocus } from "../features/search/PaletteFooter";
import "../features/search/search.css";

type PickerItem = {
  id?: string;
  indent?: number;
  path?: string;
  icon?: React.ReactNode;
  label: string;
  run: () => void;
  keywords?: string;
};
export type Command = PickerItem & {
  description: string;
  destination?: React.ReactNode;
  opensPalette?: boolean;
  shortcut?: string | string[];
  /** Keys to show when something else listens for them, because they depend on the caret or the selection. */
  shownKeys?: string | string[];
  /** Leave it out of a search of everything, so "code" or "link" still finds pages first. */
  onlyInCommands?: boolean;
  blockedBy?: string;
};
export type CommandGroup = { label: string; commands: Command[] };

const keyOf = (item: PickerItem) => item.id ?? item.label;

export function CommandPalette({ groups, onClose: close, picker }: {
  groups: { label: string; commands: PickerItem[] }[];
  onClose: () => void;
  picker: {
    title: string;
    action: string;
    empty: string;
    initial?: string;
    current?: string;
  };
}) {
  const input = useRef<HTMLInputElement>(null);
  const active = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState("");
  const [selection, setSelection] = useState<string | null>(null);
  const terms = query.trim().toLowerCase().split(/\s+/);
  const commands = groups.flatMap(group => group.commands);
  const items = commands.filter(({ label, keywords }) => {
    const text = (label + " " + (keywords ?? "")).toLowerCase();
    return terms.every(term => text.includes(term));
  });
  const selected = selection ?? (!query.trim() ? picker.initial ?? picker.current : undefined);
  const index = Math.max(0, items.findIndex(item => keyOf(item) === selected));
  const backdrop = useEscapeToClose(close, input);
  useLayoutEffect(() => input.current?.focus(), []);
  useLayoutEffect(() => {
    if (index === 0) active.current?.closest('[role="listbox"]')?.scrollTo(0, 0);
    else active.current?.scrollIntoView({ block: "nearest" });
  }, [index, query]);

  const run = (command: PickerItem) => {
    close();
    command.run();
  };

  return (
    <div ref={backdrop} className="lit-modal-backdrop lit-qs-backdrop lit-palette-backdrop" onMouseDown={e => {
      if (e.target === e.currentTarget) close();
      else if ((e.target as Element).closest(".lit-qs-item")) e.preventDefault();
    }}>
      <div className="lit-modal lit-qs lit-palette lit-picker-palette" role="dialog" aria-modal="true" aria-label={picker.title}
        style={{ "--picker-rows": commands.length } as React.CSSProperties}
        onKeyDown={e => {
          if (e.defaultPrevented || isComposing(e.nativeEvent)) return;
          if (e.key === "Tab") return cyclePaletteFocus(e);
        }}
      >
        <div className="lit-qs-input-row">
          <input
            ref={input}
            className="lit-qs-input"
            dir="auto"
            placeholder={picker.title}
            aria-describedby="lit-palette-hints"
            aria-label={picker.title}
            role="combobox"
            aria-expanded="true"
            aria-controls="lit-command-list"
            aria-activedescendant={items.length ? "lit-command-" + index : undefined}
            autoComplete="off"
            spellCheck={false}
            value={query}
            onChange={e => {
              setQuery(e.target.value);
              setSelection(null);
            }}
            onKeyDown={e => {
              if (isComposing(e.nativeEvent)) return;
              if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                e.preventDefault();
                const step = e.key === "ArrowDown" ? 1 : -1;
                if (items.length) setSelection(keyOf(items[(index + step + items.length) % items.length]));
              } else if (e.key === "Enter") {
                e.preventDefault();
                if (items[index] && !e.repeat) run(items[index]);
              }
            }}
          />
          <button className="lit-qs-cancel" onClick={close}>Cancel</button>
        </div>
        <div className="lit-qs-list" id="lit-command-list" role="listbox" aria-label={groups[0].label}>
          {items.map((item, i) => (
            <div
              key={keyOf(item)}
              ref={i === index ? active : undefined}
              id={"lit-command-" + i}
              role="option"
              aria-selected={i === index}
              aria-current={picker.current && item.id === picker.current ? "location" : undefined}
              className={i === index ? "lit-qs-item lit-qs-item-selected" : "lit-qs-item"}
              onMouseMove={() => i !== index && setSelection(keyOf(item))}
              onClick={() => run(item)}
            >
              <span className="lit-qs-icon" aria-hidden style={item.indent ? { marginInlineStart: item.indent * 16 } : undefined}>{item.icon}</span>
              <span className="lit-qs-title" dir="auto" title={item.label}>{item.label}</span>
              {query.trim() && item.path && <span className="lit-qs-path" dir="auto">{item.path}</span>}
              {picker.current && item.id === picker.current && <span className="lit-qs-meta">Current</span>}
            </div>
          ))}
          {!items.length && <div className="lit-qs-empty" role="status">
            {picker.empty}
          </div>}
        </div>
        <div className="lit-qs-footer lit-picker-footer" id="lit-palette-hints">
          <span><kbd>↑</kbd><kbd>↓</kbd> Navigate</span>
          <span><kbd>Enter</kbd> {picker.action}</span>
          <span className="lit-qs-footer-right"><kbd>Esc</kbd> Cancel</span>
        </div>
      </div>
    </div>
  );
}
