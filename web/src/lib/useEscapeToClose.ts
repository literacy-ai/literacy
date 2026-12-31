import { useLayoutEffect, useRef, type RefObject } from "react";
import { escapeAfterBlur } from "./escapeAfterBlur";
import { isPhone } from "./phone";
import { isComposing } from "./shortcuts";

/** Only the front dialog handles Escape, even if focus moved outside it. */
export function useEscapeToClose(onClose: () => void, input?: RefObject<HTMLInputElement | null>) {
  const backdrop = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useLayoutEffect(() => {
    const isFront = () => {
      // Nested menus take the first Escape. Dialog backdrops share a stacking order.
      if (document.querySelector(".lit-popover, .lit-set-confirm, dialog[open]")) return false;
      const layers = document.querySelectorAll(".lit-modal-backdrop");
      return layers[layers.length - 1] === backdrop.current;
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || isComposing(e) || e.defaultPrevented || !isFront()) return;
      e.preventDefault();
      e.stopPropagation();
      close.current();
    };
    const off = input?.current && escapeAfterBlur(input.current, () => {
      if (isFront()) close.current();
    }, isPhone() ? "release" : "dismiss");
    window.addEventListener("keydown", onKey, true);
    return () => {
      off?.();
      window.removeEventListener("keydown", onKey, true);
    };
  }, [input]);
  return backdrop;
}
