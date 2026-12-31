// Small controls shared by the Settings panels: a row (label and description on the left, a
// control on the right), a switch, a dropdown and a type-to-confirm dialog.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { I } from "../../components/Icons";
import { Popover } from "../../components/Popover";
import { Check } from "../workspaces/common";
import { isPhone } from "../../lib/phone";

export function SettingRow({ label, description, children, id }: { label: ReactNode; description?: ReactNode; children?: ReactNode; id?: string }) {
  return (
    <div className="lit-set-row" data-setting={id}>
      <div
        className="lit-set-row-text"
        // On a phone the switch is a small target: a tap on its label toggles it too.
        onClick={(e) => {
          if (!isPhone() || (e.target as HTMLElement).closest("a, button, input, select, textarea, label")) return;
          const row = e.currentTarget.parentElement;
          const sw = row?.querySelector<HTMLButtonElement>(":scope > .lit-set-row-control > .lit-set-switch:only-child");
          if (sw && !sw.disabled) sw.click();
        }}
      >
        <div className="lit-set-row-label">{label}</div>
        {description && <div className="lit-set-row-desc">{description}</div>}
      </div>
      {children && <div className="lit-set-row-control">{children}</div>}
    </div>
  );
}

export function Switch({ checked, onChange, label, disabled, title }: { checked: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean; title?: string }) {
  return (
    <button
      type="button"
      role="switch"
      title={title}
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      className={`lit-set-switch ${checked ? "lit-on" : ""}`}
      onClick={() => onChange(!checked)}
    >
      <span />
    </button>
  );
}

export type Option<T extends string> = { value: T; label: string };

/** A dropdown button that opens a menu with a check on the current option. `search` adds a filter box. */
export function Dropdown<T extends string>({
  value,
  options,
  onChange,
  label,
  disabled,
  search,
}: {
  value: T;
  options: Option<T>[];
  onChange: (v: T) => void;
  label: string;
  disabled?: boolean;
  search?: boolean;
}) {
  const btn = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const current = options.find((o) => o.value === value);
  const needle = q.trim().toLowerCase().replace(/[\s_/]+/g, " ");
  const shown = needle ? options.filter((o) => o.label.toLowerCase().replace(/[\s_/]+/g, " ").includes(needle)) : options;
  return (
    <>
      <button
        ref={btn}
        type="button"
        className="lit-ws-dropdown lit-set-dropdown"
        aria-haspopup="menu"
        aria-label={label}
        disabled={disabled}
        onClick={() => {
          setQ("");
          setOpen(true);
        }}
      >
        <span className="lit-set-dropdown-value">{current?.label ?? value}</span> <I.ChevronDown size={10} />
      </button>
      {open && btn.current && (
        <Popover anchor={btn.current} onClose={() => setOpen(false)} placement="bottom-end" width={search ? 280 : 220} className="lit-set-menu">
          {search && (
            <input
              className="lit-input lit-set-menu-search"
              placeholder="Search…"
              aria-label={`Search ${label.toLowerCase()}`}
              autoFocus
              value={q}
              onChange={(e) => setQ(e.target.value)}
            />
          )}
          <div className="lit-set-menu-list" role="menu">
            {shown.map((o) => (
              <button
                key={o.value}
                type="button"
                role="menuitemradio"
                aria-checked={o.value === value}
                className={`lit-menu-item ${o.value === value ? "lit-active" : ""}`}
                onClick={() => {
                  setOpen(false);
                  if (o.value !== value) onChange(o.value);
                }}
              >
                <span className="lit-menu-label">{o.label}</span>
                {o.value === value && <Check />}
              </button>
            ))}
            {!shown.length && <div className="lit-set-menu-empty">No results</div>}
          </div>
        </Popover>
      )}
    </>
  );
}

/**
 * A confirm dialog for something that can't be undone: the button works once the person typed
 * `expect` (their email, the workspace's name). Escape and the backdrop cancel.
 */
export function TypeToConfirm({
  title,
  body,
  expect,
  prompt,
  action,
  onConfirm,
  onClose,
}: {
  title: string;
  body: ReactNode;
  expect: string;
  prompt: ReactNode;
  action: string;
  onConfirm: (typed: string) => Promise<void>;
  onClose: () => void;
}) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    // The Settings dialog under it leaves Escape alone while this is open (useEscapeToClose).
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.isComposing) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      close.current();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);
  const ok = text.trim().toLowerCase() === expect.trim().toLowerCase() && !busy;
  return createPortal(
    <div className="lit-modal-backdrop lit-set-confirm-backdrop" onMouseDown={(e) => (e.stopPropagation(), onClose())}>
      <form
        className="lit-modal lit-set-confirm"
        role="alertdialog"
        aria-modal="true"
        aria-label={title}
        onMouseDown={(e) => e.stopPropagation()}
        onSubmit={async (e) => {
          e.preventDefault();
          if (!ok) return;
          setBusy(true);
          setError("");
          try {
            await onConfirm(text.trim());
          } catch (err) {
            setError((err as Error).message);
            setBusy(false);
          }
        }}
      >
        <h3 className="lit-set-confirm-title">{title}</h3>
        <div className="lit-set-confirm-body">{body}</div>
        <label className="lit-set-confirm-prompt">
          {prompt}
          <input className="lit-input" name="confirm" autoFocus autoComplete="off" spellCheck={false} value={text} placeholder={expect} onChange={(e) => setText(e.target.value)} />
        </label>
        {error && (
          <div className="lit-set-confirm-error" role="alert">
            {error}
          </div>
        )}
        <button type="submit" className="lit-btn lit-btn-danger lit-set-confirm-btn" disabled={!ok}>
          {action}
        </button>
        <button type="button" className="lit-btn lit-set-confirm-btn" onClick={onClose}>
          Cancel
        </button>
      </form>
    </div>,
    document.body,
  );
}
