import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { isPhone } from "../lib/phone";

type Action = { label: string; onClick: () => void };
type T = { id: number; message: string; action?: Action };

export function toast(message: string, action?: Action) {
  window.dispatchEvent(new CustomEvent("literacy:toast", { detail: { message, action } }));
}

/** Bottom sheets on a phone (menus, the open comment, Export). */
const SHEETS = ".lit-popover.lit-sheet, .lit-thread-sheet, .lit-modal.lit-export";

export function Toaster() {
  const [items, setItems] = useState<T[]>([]);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let n = 0;
    const on = (e: Event) => {
      const { message, action } = (e as CustomEvent).detail;
      const id = ++n;
      // The same message again replaces the old toast instead of stacking; at most 3 show.
      setItems((s) => [...s.filter((t) => t.message !== message), { id, message, action }].slice(-3));
      setTimeout(() => setItems((s) => s.filter((t) => t.id !== id)), 4000);
    };
    window.addEventListener("literacy:toast", on);
    return () => window.removeEventListener("literacy:toast", on);
  }, []);
  // Phones show toasts under the top bar (mobile.css). A tall sheet reaches up there:
  // the toasts move up to sit above it, and if there is room for only one, only the newest shows.
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || !items.length || !isPhone()) return;
    const place = () => {
      el.style.removeProperty("top");
      el.classList.remove("lit-toasts-tight");
      const sheets = document.querySelectorAll<HTMLElement>(SHEETS);
      const sheet = sheets[sheets.length - 1];
      if (!sheet) return;
      // offsetTop: where the sheet ends up, not where its slide-in animation is now.
      const sheetTop = sheet.offsetTop;
      const min = 4 + Math.max(0, window.visualViewport?.offsetTop ?? 0);
      if (el.offsetTop + el.offsetHeight <= sheetTop - 8) return;
      if (sheetTop - 8 - el.offsetHeight < min) el.classList.add("lit-toasts-tight");
      el.style.top = `${Math.max(min, sheetTop - 8 - el.offsetHeight)}px`;
    };
    place();
    // Sheets open and close while a toast shows (they are added to <body>).
    const mo = new MutationObserver(place);
    mo.observe(document.body, { childList: true });
    return () => {
      mo.disconnect();
      el.style.removeProperty("top");
      el.classList.remove("lit-toasts-tight");
    };
  }, [items]);
  return (
    <div ref={box} className="lit-toasts" aria-live="polite">
      {items.map((t) => (
        <div key={t.id} className="lit-toast">
          <span>{t.message}</span>
          {t.action && (
            <button
              className="lit-toast-action"
              onClick={() => {
                t.action!.onClick();
                setItems((s) => s.filter((x) => x.id !== t.id));
              }}
            >
              {t.action.label}
            </button>
          )}
        </div>
      ))}
    </div>
  );
}
