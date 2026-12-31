// A styled select: a button showing the value with a chevron, and a menu with a
// check on the current option. Replaces native <select> elements in database menus.
import { useState, type ReactNode } from "react";
import { MenuItem, Popover } from "../../components/Popover";
import { I } from "../../components/Icons";
import { DI } from "./icons";
// The dropdown's styles: also used outside the view controls (the date picker's Remind row).
import "./filters.css";

export type DropdownOption<T extends string> = { value: T; label: string; icon?: ReactNode };

export function Dropdown<T extends string>({
  value,
  options,
  onChange,
  variant = "plain",
  className = "",
  label,
  width = 220,
}: {
  value: T;
  options: DropdownOption<T>[];
  onChange: (v: T) => void;
  /** plain: gray text with a chevron (filter operator); box: a bordered field (sort rows). */
  variant?: "plain" | "box";
  className?: string;
  /** Accessible name of the button. */
  label?: string;
  width?: number;
}) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const current = options.find((o) => o.value === value);
  return (
    <>
      <button
        type="button"
        className={`lit-dd lit-dd-${variant} ${anchor ? "lit-open" : ""} ${className}`}
        aria-label={label}
        aria-haspopup="menu"
        onClick={(e) => setAnchor(anchor ? null : e.currentTarget)}
      >
        {current?.icon && <span className="lit-dd-icon">{current.icon}</span>}
        <span className="lit-dd-value">{current?.label ?? ""}</span>
        <I.ChevronDown size={12} />
      </button>
      {anchor && (
        <Popover anchor={anchor} onClose={() => setAnchor(null)} width={Math.max(width, variant === "box" ? anchor.offsetWidth : 0)} className="lit-dd-menu">
          {options.map((o) => (
            <MenuItem
              key={o.value}
              icon={o.icon}
              label={o.label}
              hint={o.value === value ? <DI.Check size={14} /> : undefined}
              onClick={() => {
                setAnchor(null);
                if (o.value !== value) onChange(o.value);
              }}
            />
          ))}
        </Popover>
      )}
    </>
  );
}
