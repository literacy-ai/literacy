// Keyboard shortcuts for the app and editor.
//
// This file holds the app-wide keys and a small key matcher used by the global
// (app-level) shortcuts and the editor's own shortcuts, so both agree on what
// "Mod" means. The editor's commands and their keys are in commands.ts, and the
// "Keyboard shortcuts" panel's list is in shortcutHelp.ts.
//
// Combos are written like "Mod+Shift+F". "Mod" is Cmd on Mac and Ctrl
// elsewhere. Platform-specific exceptions are resolved before display.

export const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);

// The native client appends this token. It only affects the UI, never permissions.
export function isDesktopWindow() {
  return typeof navigator !== "undefined" && /(?:^|\s)LiteracyDesktop\/1(?:\s|$)/.test(navigator.userAgent);
}

export const pageFindKey = "Mod+F";
/** VS Code's: Cmd+Option+F on a Mac (Cmd+H hides the app there), Ctrl+H elsewhere. */
export const pageReplaceKey = isMac ? "Mod+Alt+F" : "Mod+H";
export const editorActivateKey = "Mod+Enter";
export const foldKeys = { section: "Mod+.", all: "Mod+Shift+." };
// Ctrl+L alone is already the page shortcut on Windows and Linux.
export const copyBlockKey = isMac ? "Mod+Ctrl+L" : null;
export const historyKeys = { undo: "Mod+Z", redo: "Mod+Shift+Z" };

type Parsed = { mod: boolean; ctrl: boolean; alt: boolean; shift: boolean; key: string };

const cache = new Map<string, Parsed>();
function parse(combo: string): Parsed {
  let p = cache.get(combo);
  if (p) return p;
  const parts = combo.split("+");
  // "Mod++" style is not used; a trailing "" means the key was "+".
  let key = parts.pop()!;
  if (key === "" && parts[parts.length - 1] === "") {
    parts.pop();
    key = "+";
  }
  p = { mod: false, ctrl: false, alt: false, shift: false, key: key.length === 1 ? key.toLowerCase() : key };
  for (const m of parts) {
    if (m === "Mod") p.mod = true;
    else if (m === "Ctrl") p.ctrl = true;
    else if (m === "Alt") p.alt = true;
    else if (m === "Shift") p.shift = true;
  }
  cache.set(combo, p);
  return p;
}

// Physical key codes, used when a modifier (Option on Mac, Shift) changes
// the character in `event.key` (Cmd+Opt+1 gives "¡", Shift+/ gives "?").
const CODES: Record<string, string> = {
  "[": "BracketLeft",
  "]": "BracketRight",
  "\\": "Backslash",
  "/": "Slash",
  ".": "Period",
  ",": "Comma",
  "-": "Minus",
  "=": "Equal",
  ";": "Semicolon",
  "'": "Quote",
  "`": "Backquote",
};

function codeFor(key: string) {
  if (/^[a-z]$/.test(key)) return `Key${key.toUpperCase()}`;
  if (/^[0-9]$/.test(key)) return `Digit${key}`;
  return CODES[key];
}

/** Does this keydown match a combo like "Mod+Shift+F"? */
export function matches(e: KeyboardEvent, combo: string): boolean {
  const p = parse(combo);
  const wantMeta = p.mod && isMac;
  const wantCtrl = p.ctrl || (p.mod && !isMac);
  if (e.metaKey !== wantMeta || e.ctrlKey !== wantCtrl || e.altKey !== p.alt) return false;
  // "?" implies Shift; don't require it to be listed.
  if (p.key !== "?" && p.key !== "+" && e.shiftKey !== p.shift) return false;
  const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  // AltGr can produce text on the same physical key as a Ctrl+Alt shortcut.
  if (!isMac && wantCtrl && e.getModifierState("AltGraph")) return false;
  if (!isMac && wantCtrl && p.alt && k !== p.key) return false;
  if (k === p.key) return true;
  if (p.key === "?" && e.shiftKey && e.code === "Slash") return true;
  // Ctrl on a Hebrew keyboard can report ל for the physical K key. Only use
  // this fallback for modified shortcuts, never ordinary typing or AltGr.
  if ((e.metaKey || e.ctrlKey) && /^\p{Letter}$/u.test(k) && !/\p{Script=Latin}/u.test(k)) return e.code === codeFor(p.key);
  // Fall back to the physical key only when a modifier produced a
  // different, non-letter character (keeps non-QWERTY layouts working).
  if ((e.altKey || e.shiftKey) && !/^[a-z0-9]$/.test(k)) return e.code === codeFor(p.key);
  if (e.key === "Dead" || e.key === "Unidentified") return e.code === codeFor(p.key);
  return false;
}

export function matchesShortcut(e: KeyboardEvent, combo: string | string[]) {
  return Array.isArray(combo) ? combo.some(c => matches(e, c)) : matches(e, combo);
}

/** True while an IME composition is running; shortcuts must not fire then. */
export function isComposing(e: KeyboardEvent) {
  return e.isComposing || e.keyCode === 229;
}

/** Is focus in a place where plain keys type text? */
export function isTypingTarget(el: EventTarget | null) {
  const t = el as HTMLElement | null;
  if (!t || !t.tagName) return false;
  if (t.isContentEditable) return true;
  const tag = t.tagName;
  if (tag === "TEXTAREA" || tag === "SELECT") return true;
  if (tag === "INPUT") {
    const type = (t as HTMLInputElement).type;
    return !["checkbox", "radio", "button", "submit", "reset", "range", "color", "file"].includes(type);
  }
  return false;
}

export type GlobalShortcut = {
  combo: string | string[];
  /** Skip when focus is in a text field or the editor (for plain keys like "?"). */
  notWhileTyping?: boolean;
  /** Return false to say "not handled": the browser default then runs. */
  run: (e: KeyboardEvent) => boolean | void;
};

/**
 * Listen on window for app-level shortcuts. Handlers run only for events no
 * one else has handled (e.g. the editor's Cmd+K link popover), never during
 * IME composition, and only prevent the browser default when they handle it.
 */
export function bindGlobalShortcuts(list: GlobalShortcut[]) {
  const onKey = (e: KeyboardEvent) => {
    if (e.defaultPrevented || isComposing(e)) return;
    for (const s of list) {
      if (!matchesShortcut(e, s.combo)) continue;
      if (s.notWhileTyping && isTypingTarget(e.target)) continue;
      if (s.run(e) === false) continue;
      e.preventDefault();
      return;
    }
  };
  window.addEventListener("keydown", onKey);
  return () => window.removeEventListener("keydown", onKey);
}

/** "Mod+Shift+F" -> "⇧⌘F" on Mac, "Ctrl+Shift+F" elsewhere. */
export function formatCombo(combo: string, mac = isMac): string[] {
  const p = parse(combo);
  const names: Record<string, string> = mac
    ? { ArrowUp: "↑", ArrowDown: "↓", ArrowLeft: "←", ArrowRight: "→", Enter: "↵", Escape: "Esc", Backspace: "⌫", Delete: "Del", Tab: "Tab", " ": "Space" }
    : { ArrowUp: "↑", ArrowDown: "↓", ArrowLeft: "←", ArrowRight: "→", Enter: "Enter", Escape: "Esc", Backspace: "Backspace", Delete: "Del", Tab: "Tab", " ": "Space" };
  const key = names[p.key] ?? (p.key.length === 1 ? p.key.toUpperCase() : p.key);
  const out: string[] = [];
  if (mac) {
    if (p.ctrl) out.push("⌃");
    if (p.alt) out.push("⌥");
    if (p.shift) out.push("⇧");
    if (p.mod) out.push("⌘");
  } else {
    if (p.mod || p.ctrl) out.push("Ctrl");
    if (p.alt) out.push("Alt");
    if (p.shift) out.push("Shift");
  }
  out.push(key);
  return out;
}

/** Keep long Windows chords compact. The help menu explains the Shift symbol. */
export function hintOf(combo: string) {
  const parts = formatCombo(combo);
  if (!isMac) return parts.length > 2 && parts.includes("Shift")
    ? parts.map(k => k === "Shift" ? "⇧" : k).join(" ")
    : parts.join("+");
  const order = ["⌘", "⇧", "⌥", "⌃"];
  return parts.sort((a, b) => (order.indexOf(a) + 1 || 9) - (order.indexOf(b) + 1 || 9)).join("");
}

/** Turn-into combos: Cmd+Opt+digit on Mac, Ctrl+Shift+digit elsewhere. */
export const turnIntoCombo = (digit: number) => (isMac ? `Mod+Alt+${digit}` : `Ctrl+Shift+${digit}`);

// Shared by the event handlers, command palette and shortcut help.
export const workspaceKeys = {
  search: ["Mod+K", "Mod+Shift+F"],
  commands: "Mod+P",
  // Ctrl+Shift+K already goes to the previous row in a database peek.
  switchWorkspace: isMac ? "Mod+Shift+K" : "Ctrl+Alt+K",
  previousRow: "Ctrl+Shift+K",
  nextRow: "Ctrl+Shift+J",
  jumpHeading: isMac ? "Mod+J" : "Ctrl+Alt+J",
  move: "Mod+Shift+M",
  newPage: isDesktopWindow() ? "Mod+N" : undefined,
  newTab: "Mod+T",
  pinTab: "Mod+Shift+P",
  closeTab: "Mod+W",
  reopenTab: "Mod+Shift+T",
  previousTab: ["Mod+Shift+[", "Ctrl+Shift+Tab"],
  nextTab: ["Mod+Shift+]", "Ctrl+Tab"],
  settings: "Mod+,",
  sidebar: "Mod+\\",
  focusSidebar: "Mod+Shift+E",
  backArrow: "Mod+ArrowLeft",
  forwardArrow: "Mod+ArrowRight",
  back: "Mod+[",
  forward: "Mod+]",
  parent: "Mod+Shift+U",
  copyLink: "Mod+L",
  // Mod+Shift+R reloads the page in browsers.
  rename: "F2",
  help: ["Mod+/", "Mod+Shift+/"],
};
