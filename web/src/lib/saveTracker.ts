import { useLayoutEffect, useMemo } from "react";

// Include work waiting in a queue or a debounce, even if its page is no longer visible.
let pending = 0;
let critical = 0;
const listeners = new Set<() => void>();
const changed = () => listeners.forEach(fn => fn());

export function onSaveStatus(fn: () => void) {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

export function saving() {
  return pending > 0;
}

function warnBeforeLeaving(event: BeforeUnloadEvent) {
  event.preventDefault();
  event.returnValue = true;
}

// Update actions wait for all saves. Only edits at risk of being lost should
// interrupt a normal quit (not background writes such as recording a visit).
function beginSave(warn: boolean) {
  if (warn && ++critical === 1) window.addEventListener("beforeunload", warnBeforeLeaving);
  if (++pending === 1) changed();
  return () => {
    if (warn && --critical === 0) window.removeEventListener("beforeunload", warnBeforeLeaving);
    if (--pending === 0) changed();
  };
}

export function trackSave<T>(write: Promise<T>, warn = false) {
  return write.finally(beginSave(warn));
}

/** A local editor that has not sent its changes yet, such as a cell or comment. */
export function useUnsavedDraft(dirty: boolean) {
  useLayoutEffect(() => dirty ? beginSave(true) : undefined, [dirty]);
}

export function deferredSave(delay: number, warn = true) {
  let timer: number | undefined;
  let finish: (() => void) | undefined;
  let next: (() => void) | undefined;
  function flush() {
    if (!finish) return;
    clearTimeout(timer);
    const done = finish;
    const write = next;
    finish = undefined;
    next = undefined;
    // The write can start a request. Do not briefly report "saved" in between.
    try { write?.(); } finally { done(); }
  }
  function schedule(write: () => void) {
    clearTimeout(timer);
    finish ??= beginSave(warn);
    next = write;
    timer = window.setTimeout(flush, delay);
  }
  return { schedule, flush, cancel: () => { next = undefined; flush(); }, pending: () => !!finish };
}

export function useDeferredSave(delay: number) {
  return useMemo(() => deferredSave(delay), [delay]);
}
