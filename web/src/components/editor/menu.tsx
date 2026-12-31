// A keyboard-friendly menu list: rows with an icon, a label, a shortcut or a
// chevron, section headers and dividers. Used by the block menu and the editor's pickers.
import { useEffect, useRef, type ReactNode } from "react";
import { BI } from "./blockTypes";

export type Row =
  | { kind: "header"; label: string }
  | { kind: "divider" }
  | { kind: "footer"; content: ReactNode }
  | {
      kind?: "item";
      id: string;
      label: ReactNode;
      icon?: ReactNode;
      hint?: ReactNode;
      checked?: boolean;
      /** Opens a submenu (shows a chevron). */
      sub?: boolean;
      danger?: boolean;
      run: (el: HTMLElement) => void;
    };
export type ItemRow = Extract<Row, { id: string }>;

export const isItem = (r: Row): r is ItemRow => !r.kind || r.kind === "item";

/** Moves the active row with the arrow keys; returns true when it took the key. */
export function navKey(e: { key: string; preventDefault(): void }, items: ItemRow[], active: number, setActive: (i: number) => void) {
  if (!items.length) return false;
  if (e.key === "ArrowDown") {
    e.preventDefault();
    setActive((active + 1) % items.length);
    return true;
  }
  if (e.key === "ArrowUp") {
    e.preventDefault();
    setActive((active - 1 + items.length) % items.length);
    return true;
  }
  return false;
}

export function MenuRows({
  rows,
  active,
  setActive,
  onHover,
  className = "",
}: {
  rows: Row[];
  /** Index among the item rows. */
  active: number;
  setActive: (i: number) => void;
  onHover?: (item: ItemRow, el: HTMLElement) => void;
  className?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    ref.current?.querySelector(`[data-index="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active]);
  let i = -1;
  return (
    <div className={`lit-block-menu-list ${className}`} ref={ref} role="menu">
      {rows.map((r, k) => {
        if (r.kind === "header") return <div key={`h${k}`} className="lit-block-menu-group">{r.label}</div>;
        if (r.kind === "divider") return <div key={`d${k}`} className="lit-menu-divider" />;
        if (r.kind === "footer") return <div key={`f${k}`} className="lit-block-menu-footer">{r.content}</div>;
        const idx = ++i;
        return (
          <button
            key={r.id}
            data-index={idx}
            data-id={r.id}
            role="menuitem"
            aria-selected={idx === active}
            className={`lit-menu-item ${idx === active ? "lit-active" : ""} ${r.danger ? "lit-danger" : ""}`}
            // Keep the editor's selection (and focus) while picking.
            onMouseDown={(e) => e.preventDefault()}
            onMouseMove={(e) => {
              if (idx !== active) setActive(idx);
              onHover?.(r, e.currentTarget);
            }}
            onClick={(e) => r.run(e.currentTarget)}
          >
            {r.icon && <span className="lit-menu-icon">{r.icon}</span>}
            <span className="lit-menu-label">{r.label}</span>
            {r.hint && <span className="lit-menu-hint">{r.hint}</span>}
            {r.checked && (
              <span className="lit-menu-check">
                <BI.Check />
              </span>
            )}
            {r.sub && (
              <span className="lit-menu-chevron">
                <BI.Chevron />
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}

/** Search: every word typed must start a word of the item. */
export function wordMatch(query: string, ...texts: (string | undefined)[]) {
  const q = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!q.length) return true;
  const words = texts.join(" ").toLowerCase().split(/[\s/().,-]+/).filter(Boolean);
  return q.every((w) => words.some((x) => x.startsWith(w)));
}
