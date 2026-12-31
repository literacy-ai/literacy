import { useEscapeToClose } from "../lib/useEscapeToClose";
import { useEffect, useRef, useState } from "react";
import { workspaceKeys, formatCombo, hintOf, isMac } from "../lib/shortcuts";
import { HELP_SECTIONS, tabHelp, type HelpEntry, type HelpSection } from "../lib/shortcutHelp";
import { isDesktopWindow } from "../lib/pageTabs";
import { I } from "./Icons";

function Keys({ combo }: { combo: string }) {
  return (
    <span className="lit-keys" dir="ltr" title={formatCombo(combo).join(isMac ? "" : "+")}>
      {formatCombo(combo).map((k, i) => (
        <kbd key={i} aria-label={k === "Shift" ? k : undefined}>{k === "Shift" ? "⇧" : k}</kbd>
      ))}
    </span>
  );
}

function Entry({ e }: { e: HelpEntry }) {
  return (
    <div className="lit-help-row">
      <span className="lit-help-label">{e.label}</span>
      <span className="lit-help-keys">
        {"text" in e ? <code className="lit-help-text">{e.text}</code> : <>
          <Keys combo={e.keys} />
          {e.alt && (
            <>
              <span className="lit-help-or">or</span>
              <Keys combo={e.alt} />
            </>
          )}
        </>}
      </span>
    </div>
  );
}

function searchable(value: string) {
  return value.toLowerCase().replace(/⇧/g, "shift").replace(/⌘/g, "cmd").replace(/⌥/g, "alt").replace(/⌃/g, "ctrl")
    .replace(/control/g, "ctrl").replace(/[+\s]/g, "");
}

function matchesQuery(e: HelpEntry, section: string, q: string) {
  const typed = "text" in e;
  if (searchable([section, e.label, typed ? e.text : e.command].join(" ")).includes(q)) return true;
  return !typed && [e.keys, e.alt].some(k => k && (searchable(formatCombo(k).join("")).includes(q) || searchable(hintOf(k)).includes(q)));
}

/** The "Keyboard shortcuts" panel (Cmd+/ outside the editor, Cmd+Shift+/ or "?"). */
export function ShortcutsHelp({ onClose, canSwitchWorkspace }: { onClose: () => void; canSwitchWorkspace: boolean }) {
  const [query, setQuery] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => inputRef.current?.focus(), []);

  const backdrop = useEscapeToClose(onClose, inputRef);

  const q = searchable(query);
  const groups: HelpSection[] = isDesktopWindow()
    ? [...HELP_SECTIONS, tabHelp(
      document.documentElement.hasAttribute("data-desktop-new-window"),
      document.documentElement.hasAttribute("data-desktop-close-window"),
    )] : HELP_SECTIONS;
  const sections = groups.map((s) => ({
    ...s,
    entries: s.entries.filter(e => (canSwitchWorkspace || !("keys" in e) || e.keys !== workspaceKeys.switchWorkspace)
      && (!q || matchesQuery(e, s.title, q))),
  })).filter((s) => s.entries.length);

  return (
    <div
      ref={backdrop} className="lit-modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="lit-modal lit-help" role="dialog" aria-label="Keyboard shortcuts">
        <div className="lit-help-head">
          <I.Keyboard size={18} />
          <span className="lit-help-title">Keyboard shortcuts</span>
          {!isMac && <span className="lit-shift-key">⇧ Shift</span>}
          <input
            ref={inputRef}
            className="lit-input lit-help-search"
            placeholder="Search shortcuts…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <button className="lit-icon-btn" aria-label="Close" onClick={onClose}>
            <I.Close />
          </button>
        </div>
        <div className="lit-help-body">
          {sections.map((s) => (
            <section key={s.title} className="lit-help-section">
              <h3>{s.title}</h3>
              {s.entries.map((e) => (
                <Entry key={e.label + ("text" in e ? e.text : e.keys)} e={e} />
              ))}
            </section>
          ))}
          {!sections.length && <div className="lit-help-empty">No shortcuts match “{query}”</div>}
        </div>
      </div>
    </div>
  );
}
