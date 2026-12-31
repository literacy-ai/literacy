import { isComposing } from "./shortcuts";

// Some browser shortcuts blur the focused field and consume Escape's keydown.
// On desktop the browser can consume both events. On phones require a
// matching release so dismissing the software keyboard stays independent.
export function escapeAfterBlur(element: HTMLElement, onEscape: () => void, mode: "release" | "dismiss" = "release") {
  const controller = new AbortController();
  const options = { capture: true, signal: controller.signal };
  let until = 0;
  let pointerDown = false;
  let escapeDown = false;
  let composing = false;
  let frame = 0;
  const reset = () => {
    until = 0;
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
  };
  const lostFocus = () => element.isConnected && document.hasFocus() && document.activeElement === document.body;
  window.addEventListener("pointerdown", () => { pointerDown = true; reset(); }, options);
  window.addEventListener("pointerup", () => { pointerDown = false; }, options);
  window.addEventListener("pointercancel", () => { pointerDown = false; }, options);
  window.addEventListener("focus", reset, options);
  window.addEventListener("keydown", (e) => {
    escapeDown = e.key === "Escape";
    reset();
  }, options);
  element.addEventListener("compositionstart", () => { composing = true; }, options);
  element.addEventListener("compositionend", () => { composing = false; }, options);
  element.addEventListener("blur", (e) => {
    // Native Find blurs the editor while moving between matches. Selecting
    // a block here would refocus the editor and reset Chromium's search.
    if (document.documentElement.hasAttribute("data-desktop-find")) return;
    if (e.relatedTarget || pointerDown || composing || !document.hasFocus()) return;
    if (mode === "dismiss" && !escapeDown) {
      // Let focus settle before distinguishing an abandoned field from a
      // transfer to a filter, another window, or a newly mounted control.
      frame = requestAnimationFrame(() => {
        frame = 0;
        if (lostFocus()) onEscape();
      });
    } else if (!escapeDown) {
      until = performance.now() + 500;
    }
  }, { signal: controller.signal });
  window.addEventListener("keyup", (e) => {
    if (mode === "dismiss") {
      escapeDown = false;
      return;
    }
    const recent = performance.now() < until;
    reset();
    escapeDown = false;
    if (!recent || e.key !== "Escape" || e.defaultPrevented || isComposing(e) || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
    if (lostFocus()) onEscape();
  }, options);
  return () => { reset(); controller.abort(); };
}
