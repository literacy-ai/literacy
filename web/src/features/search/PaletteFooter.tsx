import type { KeyboardEvent, ReactNode } from "react";

type Choice = { label: string; active: boolean; select: () => void };

// Results use aria-activedescendant. Tab visits the controls instead of every link.
export function cyclePaletteFocus(e: KeyboardEvent<HTMLElement>) {
  if (e.key !== "Tab" || e.defaultPrevented || !e.currentTarget.contains(e.target as Node)) return;
  const controls = Array.from(e.currentTarget.querySelectorAll<HTMLElement>("input, button:not(:disabled)"))
    .filter(el => el.tabIndex >= 0 && el.getClientRects().length);
  if (!controls.length) return;
  e.preventDefault();
  const next = controls.indexOf(e.target as HTMLElement) + (e.shiftKey ? -1 : 1);
  controls[(next + controls.length) % controls.length].focus();
}

export function PaletteFooter({ label, choices, hints, children }: {
  label: string;
  choices: Choice[];
  hints: string;
  children?: ReactNode;
}) {
  return (
    <div className="lit-qs-footer lit-palette-footer" title={hints}>
      <div className="lit-palette-choices" role="group" aria-label={label} onKeyDown={e => {
        if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
        e.preventDefault();
        const buttons = Array.from(e.currentTarget.querySelectorAll("button"));
        const next = buttons.indexOf(e.target as HTMLButtonElement) + (e.key === "ArrowLeft" ? -1 : 1);
        buttons[(next + buttons.length) % buttons.length].focus();
      }}>
        {choices.map(({ label, active, select }) => (
          <button key={label} type="button" aria-pressed={active} onMouseDown={e => e.preventDefault()}
            onClick={e => {
              select();
              e.currentTarget.closest('[role="dialog"]')?.querySelector<HTMLInputElement>(".lit-qs-input")?.focus();
            }}>
            {label}
          </button>
        ))}
      </div>
      {children}
      <span hidden id="lit-palette-hints">{hints}</span>
    </div>
  );
}
