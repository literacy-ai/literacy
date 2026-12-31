// Editor shortcuts and block selection for BlockNote.
//
// BlockNote already handles text marks (Cmd+B/I/U/E, Cmd+Shift+S), Tab/Shift+Tab,
// Cmd+Shift+Up/Down, undo/redo and most markdown input rules. This extension
// adds block commands and overrides a few default bindings.
//
// - Block selection mode (Esc): arrows, Shift+arrows, Enter, Backspace/Delete,
//   Cmd+C/X/V, Tab/Shift+Tab, Cmd+Shift+Up/Down, Cmd+A, Cmd+/.
// - Turn into: Cmd+Opt+0..9 (Ctrl+Shift+0..9 off Mac). BlockNote maps 4-6 to
//   headings 4-6 and Ctrl+Shift+6-9 to other types. Our mappings take precedence.
// - Fold a heading's section or a toggle: Cmd+. (all of them: Cmd+Shift+.). See headingFolds.ts.
// - Cmd+Enter, Cmd+Shift+H, Cmd+Shift+C, Cmd+/.
// - Input rules: "> " makes a toggle list and '" ' makes a quote, "~text~" strikes through, "a. " / "i. " start a numbered list.
//
// Keys are read in a capture-phase listener on the editor element so they run
// before ProseMirror's and BlockNote's own keymaps, and only take the event
// (preventDefault + stopImmediatePropagation) when they handle it.

import { createExtension, createInternalHTMLSerializer, type BlockNoteEditor } from "@blocknote/core";
import { SuggestionMenu } from "@blocknote/core/extensions";
import { Plugin, PluginKey, TextSelection, type EditorState, type Transaction } from "prosemirror-state";
import { Decoration, DecorationSet } from "prosemirror-view";
import { AddMarkStep } from "prosemirror-transform";
import { Fragment, type Node as PMNode } from "prosemirror-model";
import { hasLink, isPageLink, linkFormatting, pageLinkParagraph, supportsLink } from "./linkFormatting";
import { insideLinkTitle, stepIntoLink } from "./linkCaret";
import { openEditorBlock, openEditorLink, openEditorPage } from "./openEditorLink";
import { toast } from "../components/Toast";
import { isPhone } from "./phone";
import { escapeAfterBlur } from "./escapeAfterBlur";
import { EDITOR_COMMAND, TURN_INTO, commandOf, keysOf, turnCommands, turnIntoId, type EditorCommandId } from "./commands";
import { headingFolds } from "./headingFolds";
import { openThreadAt } from "../features/comments/threadCycle";
import { copyBlockKey, editorActivateKey, isComposing, isMac, isTypingTarget, matches, matchesShortcut } from "./shortcuts";

type Ed = BlockNoteEditor<any, any, any>;
type Block = any;

export const EDITOR_KEYS = "litEditorKeys";
const firefox = typeof navigator !== "undefined" && /Firefox\//.test(navigator.userAgent);

export type EditorKeysOptions = {
  onCopyBlockLink?: (blockId: string) => void;
  /** Open the block actions menu (Cmd+/, the handle, right-click) for these blocks. */
  onBlockMenu?: (ids: string[], rect: DOMRect) => void;
  /** Turn a block into a sub-page (Cmd+Opt+9). */
  onTurnIntoPage?: (blockId: string, text: string) => void;
  onOpenPage?: (pageId: string) => void;
  /** Ask for the address of a link on the selected text (Cmd+K). */
  onAddLink?: (anchor: DOMRect) => void;
};

export const COLORS = ["default", "gray", "brown", "orange", "yellow", "green", "blue", "purple", "pink", "red"] as const;
export type ColorKind = "text" | "background";
type LastColor = { kind: ColorKind; color: string };

const LAST_COLOR = "lit:lastColor";
const RECENT_COLORS = "lit:recentColors";
export function rememberColor(kind: ColorKind, color: string) {
  localStorage.setItem(LAST_COLOR, JSON.stringify({ kind, color }));
  const list = recentColors().filter((c) => !(c.kind === kind && c.color === color));
  localStorage.setItem(RECENT_COLORS, JSON.stringify([{ kind, color }, ...list].slice(0, 5)));
}
/** Colors picked lately, newest first. */
export function recentColors(): LastColor[] {
  try {
    const v = JSON.parse(localStorage.getItem(RECENT_COLORS) ?? "[]");
    return Array.isArray(v) ? v.filter((c) => c && typeof c.color === "string" && (c.kind === "text" || c.kind === "background")) : [];
  } catch {
    return [];
  }
}
export function lastColor(): LastColor | null {
  try {
    const v = JSON.parse(localStorage.getItem(LAST_COLOR) ?? "null");
    return v && typeof v.color === "string" ? v : null;
  } catch {
    return null;
  }
}

type SelState = { anchor: string; head: string; ids: string[] } | null;
const selKey = new PluginKey<SelState>("litBlockSelection");

/** What Editor.tsx can call on the extension. */
export type EditorKeysController = {
  selectBlocks: (ids: string[], preferredHead?: string) => void;
  selectAllBlocks: () => void;
  selectedIds: () => string[];
  clearSelection: () => void;
  menuClosed: (keepIds?: string[]) => void;
  /** Select the blocks and open the block menu at a spot (the handle, or the mouse). */
  openBlockMenu: (ids: string[], rect?: DOMRect) => boolean;
  /** Keep the text selection painted while a toolbar popup has focus. */
  holdSelection: (on: boolean) => void;
  /**
   * Put back the selection (or caret) held when a toolbar popup opened. A touch
   * browser collapses the selection once focus moves into the popup.
   */
  restoreHeld: () => void;
  /** Move whole blocks one step up or down, with their comments (Cmd+Shift+Up/Down). */
  move: (ids: string[], dir: -1 | 1) => void;
  /** Can these blocks move one step that way? */
  canMove: (ids: string[], dir: -1 | 1) => boolean;
  /** Copy blocks below the last of them. Returns the copies' ids. */
  duplicate: (ids: string[]) => string[];
  turnInto: (ids: string[], index: number) => void;
  selectLink: (id: string) => void;
  setType: (ids: string[], type: string, props?: Record<string, unknown>) => void;
  withNestedLists: (ids: string[], type: string) => string[];
  setColor: (ids: string[], kind: ColorKind, color: string) => void;
  remove: (ids: string[]) => void;
  /** Fold or unfold headings and toggles, or the closest one around these blocks. */
  toggleFold: (ids: string[]) => boolean;
  /** Start a comment on the block's text (Cmd+Shift+C). */
  comment: (id: string | null) => boolean;
  /** Run a command from commands.ts on the selection. False: there was nothing for it to act on. */
  run: (command: EditorCommandId) => boolean;
  /** Put the caret at the end of the last block shown (coming back up from the sub-pages below the text). */
  focusEnd: () => void;
};

/** Is a date, mention or equation part of the selection? */
export function selectedAtom({ doc, selection }: EditorState) {
  let found = false;
  doc.nodesBetween(selection.from, selection.to, node => {
    if (node.isInline && !node.isText) found = true;
  });
  return found;
}

export const EditorKeysExtension = createExtension(({ editor: ed, options }: { editor: Ed; options: EditorKeysOptions }) => {
  const editor = ed;
  const opts = options ?? {};
  let menuOpen = false;

  const view = () => editor.prosemirrorView;
  const folds = headingFolds(editor);
  const getSel = (): SelState => selKey.getState(editor.prosemirrorState) ?? null;
  const schemaOf = (b: Block) => editor.schema.blockSchema[b.type];
  // Code blocks hold "plain" content; both kinds can change type.
  const hasInline = (b: Block) => ["inline", "plain"].includes(schemaOf(b)?.content);

  function blockEl(id: string) {
    return view().dom.querySelector<HTMLElement>(`[data-node-type="blockContainer"][data-id="${CSS.escape(id)}"]`);
  }

  /** Toggles hide their children while closed (the button says which). */
  const toggleButton = (id: string) => blockEl(id)?.querySelector<HTMLButtonElement>(":scope > .bn-toggle-frame > .bn-toggle-button");
  const isOpen = (btn: Element) => btn.getAttribute("aria-expanded") === "true";
  function childrenShown(b: Block) {
    const btn = toggleButton(b.id);
    return !btn || isOpen(btn);
  }

  type Flat = { id: string; parent: string | null };
  /** Blocks in document order, skipping ones hidden in closed toggles and folded sections. */
  function flatVisible(): Flat[] {
    const out: Flat[] = [];
    const walk = (blocks: Block[], parent: string | null) => {
      for (const b of blocks) {
        if (folds.isHidden(b.id)) continue;
        out.push({ id: b.id, parent });
        if (b.children?.length && childrenShown(b)) walk(b.children, b.id);
      }
    };
    walk(editor.document, null);
    return out;
  }

  /** The outermost blocks between anchor and head (a selected parent covers its children). */
  function rootsBetween(flat: Flat[], anchor: string, head: string) {
    let a = flat.findIndex((f) => f.id === anchor);
    let h = flat.findIndex((f) => f.id === head);
    if (a < 0 && h < 0) return [];
    if (a < 0) a = h;
    if (h < 0) h = a;
    return selectionRoots(flat, flat.slice(Math.min(a, h), Math.max(a, h) + 1));
  }

  function selectionRoots(flat: Flat[], range: Flat[]) {
    const inRange = new Set(range.map((f) => f.id));
    const parentOf = new Map(flat.map((f) => [f.id, f.parent]));
    return range
      .filter((f) => {
        for (let p = f.parent; p; p = parentOf.get(p) ?? null) if (inRange.has(p)) return false;
        return true;
      })
      .map((f) => f.id);
  }

  function setSel(s: SelState) {
    const v = view();
    let tr = v.state.tr.setMeta(selKey, s);
    // Collapse a text range so the formatting toolbar goes away.
    if (s && !v.state.selection.empty) tr = tr.setSelection(TextSelection.create(tr.doc, v.state.selection.head));
    v.dispatch(tr);
  }

  /** A block in a folded section or a closed toggle stands for the block that hides it. */
  function shown(id: string) {
    let top = folds.cover(id) ?? id;
    for (let at = editor.getParentBlock(top); at; at = editor.getParentBlock(at.id)) if (!childrenShown(at)) top = at.id;
    return top;
  }

  function select(anchor: string, head: string, scroll = true) {
    anchor = shown(anchor);
    head = shown(head);
    const ids = rootsBetween(flatVisible(), anchor, head);
    if (!ids.length) return clear();
    // A range ending inside an already selected parent should leave Enter
    // targeting the selected parent, not a covered child.
    if (!ids.includes(head)) head = ids[ids.length - 1];
    setSel({ anchor, head, ids });
    if (!view().hasFocus()) view().focus();
    if (scroll) blockEl(head)?.scrollIntoView({ block: "nearest" });
  }

  function selectAllBlocks() {
    const top = editor.document;
    if (top.length) select(top[0].id, top[top.length - 1].id, false);
  }

  function clear(blur = false) {
    if (getSel()) setSel(null);
    if (blur) {
      view().dom.blur();
      window.getSelection()?.removeAllRanges();
    }
  }

  // Never expand a sparse selection into a range after a block action. Doing so
  // would let the next Delete remove blocks the user never picked.
  function selectIds(ids: string[], preferredHead?: string, scroll = !preferredHead) {
    const flat = flatVisible();
    const picked = new Set(ids.map(shown));
    const roots = selectionRoots(flat, flat.filter((f) => picked.has(f.id)));
    if (!roots.length) return clear();
    const head = preferredHead && roots.includes(preferredHead) ? preferredHead : roots[roots.length - 1];
    const anchor = head === roots[0] ? roots[roots.length - 1] : roots[0];
    setSel({ anchor, head, ids: roots });
    if (!view().hasFocus()) view().focus();
    if (scroll) blockEl(head)?.scrollIntoView({ block: "nearest" });
  }

  /** The current block(s) while editing text. */
  function cursorBlocks(): string[] {
    const sel = editor.getSelection();
    if (sel?.blocks.length) return sel.blocks.map((b: Block) => b.id);
    return [editor.getTextCursorPosition().block.id];
  }

  function cursorTo(id: string, where: "start" | "end" = "end") {
    const b = editor.getBlock(id);
    if (!b) return;
    try {
      editor.setTextCursorPosition(b, where);
    } catch {
      /* blocks without text */
    }
    editor.focus();
  }

  // ----- block operations -------------------------------------------------
  // A folded heading takes its hidden section along when it is deleted, copied, moved or
  // indented. Type and color changes only touch the heading.

  function remove(ids: string[]) {
    ids = folds.withSections(ids);
    const flat = flatVisible();
    const idx = flat.findIndex((f) => f.id === ids[0]);
    const gone = new Set(ids);
    const parentOf = new Map(flat.map((f) => [f.id, f.parent]));
    const removed = (id: string) => {
      for (let p: string | null = id; p; p = parentOf.get(p) ?? null) if (gone.has(p)) return true;
      return false;
    };
    const before = flat.slice(0, Math.max(idx, 0)).reverse().find((f) => !removed(f.id));
    const after = flat.slice(idx + 1).find((f) => !removed(f.id));
    const target = before ?? after;
    clear();
    editor.transact(() => {
      editor.removeBlocks(ids);
      // Never leave the caret in a folded section next to the deleted blocks.
      try {
        if (target) editor.setTextCursorPosition(target.id, before ? "end" : "start");
      } catch {
        /* blocks without text */
      }
    });
    if (target && editor.getBlock(target.id)) cursorTo(target.id, before ? "end" : "start");
    else editor.focus();
  }

  function siblingsParent(ids: string[]) {
    const parents = ids.map((id) => editor.getParentBlock(id)?.id ?? null);
    return parents.every((p) => p === parents[0]) ? { parent: parents[0] } : null;
  }

  /**
   * The block to land beside. A folded section steps over a whole section at a time.
   * One block at a time would pull its neighbors into the fold.
   */
  function moveTarget(ids: string[], last: string, dir: -1 | 1): Block | undefined {
    const step = (b: string | Block): Block | undefined => (dir < 0 ? editor.getPrevBlock(b) : editor.getNextBlock(b));
    const near = step(dir < 0 ? ids[0] : ids[ids.length - 1]);
    // A folded list item carries what it hides inside it, so it moves like any block.
    if (!near || !folds.isFolded(last) || folds.isNested(last)) return near && dir < 0 ? editor.getBlock(shown(near.id)) : near;
    const level = editor.getBlock(last)!.props.level;
    const starts = (b: Block) => b.type === "heading" && b.props.level <= level;
    let at: Block = near;
    if (dir < 0) {
      for (let b: Block | undefined = near; b; b = step(b)) if (starts(b)) return b;
      return at;
    }
    for (let b = step(near); b && !starts(b); b = step(b)) at = b;
    return at;
  }

  function moveBlocks(ids: string[], dir: -1 | 1) {
    const last = ids[ids.length - 1];
    ids = folds.withSections(ids);
    const sp = siblingsParent(ids);
    if (!sp) return;
    const blocks = ids.map((id) => editor.getBlock(id)!);
    const ref = moveTarget(ids, last, dir);
    const parent = sp.parent ? editor.getBlock(sp.parent) : undefined;
    const target = ref ?? parent;
    if (!target) return;
    const restore = keepCaret();
    editor.transact((tr) => {
      moveNodes(tr, ids, (at) => at(target.id, (pos, node) => (dir < 0 ? pos : pos + node.nodeSize)));
      restore(tr);
    });
  }

  function canMove(ids: string[], dir: -1 | 1) {
    if (!ids.length || ids.some((id) => !editor.getBlock(id))) return false;
    const all = folds.withSections(ids);
    const sp = siblingsParent(all);
    return !!sp && !!(moveTarget(all, ids[ids.length - 1], dir) ?? (sp.parent && editor.getBlock(sp.parent)));
  }

  /**
   * Copies go right after the last block, as they are (formatting, links, children), with new
   * ids (BlockNote's UniqueID fills them in). Comments stay on the original text only.
   */
  function duplicate(ids: string[]): string[] {
    ids = folds.withSections(ids);
    if (!siblingsParent(ids)) return [];
    const wanted = new Set(ids);
    const found: { pos: number; node: PMNode }[] = [];
    editor.prosemirrorState.doc.descendants((node, pos) => {
      if (node.type.name !== "blockContainer") return true;
      if (wanted.has(node.attrs.id)) {
        found.push({ pos, node });
        return false;
      }
      return true;
    });
    if (!found.length) return [];
    const copy = (node: PMNode): PMNode => {
      if (node.isText) return node.mark(node.marks.filter((m) => m.type.name !== "comment"));
      const content: PMNode[] = [];
      node.forEach((child) => void content.push(copy(child)));
      const attrs = node.type.name === "blockContainer" ? { ...node.attrs, id: null } : node.attrs;
      return node.type.create(attrs, Fragment.from(content), node.marks);
    };
    const copies = found.map((f) => copy(f.node));
    const last = found[found.length - 1];
    const at = last.pos + last.node.nodeSize;
    editor.transact((tr) => {
      tr.insert(at, Fragment.from(copies));
    });
    const out: string[] = [];
    let pos = at;
    for (const c of copies) {
      const id = view().state.doc.nodeAt(pos)?.attrs.id;
      if (id) out.push(id);
      pos += c.nodeSize;
    }
    return out;
  }

  /**
   * Move blocks as they are in the document, with every mark (comments too): BlockNote's
   * removeBlocks + insertBlocks rebuild them from JSON, which has no comment marks, so moved text
   * lost its comments. `place` gets a lookup of a block's position after the removal and returns
   * where to insert.
   */
  function moveNodes(
    tr: Transaction,
    ids: string[],
    place: (at: (id: string, where: (pos: number, node: PMNode) => number) => number | null) => number | null,
    wrap?: (pos: number) => boolean,
  ) {
    const wanted = new Set(ids);
    const found: { pos: number; node: PMNode }[] = [];
    tr.doc.descendants((node, pos) => {
      if (node.type.name !== "blockContainer") return true;
      if (wanted.has(node.attrs.id)) {
        found.push({ pos, node });
        return false;
      }
      return true;
    });
    if (!found.length) return;
    // Last first, so earlier positions stay valid. deleteRange also drops a list left empty.
    for (const f of [...found].reverse()) tr.deleteRange(f.pos, f.pos + f.node.nodeSize);
    const at = (id: string, where: (pos: number, node: PMNode) => number) => {
      let out: number | null = null;
      tr.doc.descendants((node, pos) => {
        if (out !== null) return false;
        if (node.type.name === "blockContainer" && node.attrs.id === id) out = where(pos, node);
        return out === null;
      });
      return out;
    };
    const pos = place(at);
    if (pos === null) return;
    const nodes = Fragment.from(found.map((f) => f.node));
    // Children of a block without any yet go in a new children list.
    tr.insert(pos, wrap?.(pos) ? tr.doc.type.schema.nodes.blockGroup.create(null, nodes) : nodes);
  }

  /** Moved blocks are deleted and inserted again. Put the caret or text selection back where it was. */
  function keepCaret() {
    const at = ($pos: any) => {
      for (let d = $pos.depth; d > 0; d--) {
        if ($pos.node(d).type.name === "blockContainer") return { id: $pos.node(d).attrs.id as string, offset: $pos.pos - $pos.before(d) };
      }
    };
    const { selection } = view().state;
    if (!(selection instanceof TextSelection)) return () => {};
    const anchor = at(selection.$anchor), head = at(selection.$head);
    return (tr: Transaction) => {
      const pos = (p: typeof anchor) => {
        let found: number | undefined;
        if (p) tr.doc.descendants((node, start) => {
          if (node.type.name === "blockContainer" && node.attrs.id === p.id) found = start + p.offset;
          return found === undefined;
        });
        return found;
      };
      const a = pos(anchor), h = pos(head);
      if (a !== undefined && h !== undefined) tr.setSelection(TextSelection.create(tr.doc, a, h));
    };
  }

  function indent(ids: string[], dir: -1 | 1) {
    ids = folds.withSections(ids);
    const sp = siblingsParent(ids);
    if (!sp) return;
    const restore = keepCaret();
    if (dir > 0) {
      const prev = editor.getPrevBlock(ids[0]);
      if (!prev) return;
      editor.transact((tr) => {
        // At the end of the previous block's children, or as its first children.
        let wrap = false;
        moveNodes(
          tr,
          ids,
          (at) =>
            at(prev.id, (pos, node) => {
              const end = pos + node.nodeSize;
              if (node.lastChild?.type.name === "blockGroup") return end - 2;
              wrap = true;
              return end - 1;
            }),
          () => wrap,
        );
        restore(tr);
      });
    } else {
      const parent = sp.parent ? editor.getBlock(sp.parent) : undefined;
      if (!parent) return;
      editor.transact((tr) => {
        moveNodes(tr, ids, (at) => at(parent.id, (pos, node) => pos + node.nodeSize));
        restore(tr);
      });
    }
  }

  /**
   * Selected blocks plus the bulleted and numbered items nested in them, when the new type is
   * one of those two: switching a selected list's kind switches its sub-lists too. Other nested
   * blocks (to-dos, text, toggles) keep their type.
   */
  function withNestedLists(ids: string[], type: string): string[] {
    const lists = ["bulletListItem", "numberedListItem"];
    if (!lists.includes(type)) return ids;
    const out = new Set(ids);
    const walk = (b: Block) => {
      for (const c of b.children) {
        if (lists.includes(c.type)) out.add(c.id);
        walk(c);
      }
    };
    for (const id of ids) {
      const b = editor.getBlock(id);
      if (b) walk(b);
    }
    return [...out];
  }

  function turnInto(ids: string[], index: number) {
    const t = TURN_INTO[index];
    if (!t) return;
    if (t.type === "page") {
      const b = editor.getBlock(ids[0]);
      if (!b || hasLink(b) || !opts.onTurnIntoPage) return;
      const text = Array.isArray(b.content) ? b.content.map((c: any) => c.text ?? "").join("") : "";
      opts.onTurnIntoPage(b.id, text);
      return;
    }
    const { type, props } = t as { type: string; props?: Record<string, unknown> };
    setType(ids, type, props);
  }

  function selectLink(id: string) {
    const block = editor.getBlock(id);
    if (!editor.isEditable || !block || !hasLink(block)) return;
    if (isPageLink(block)) setType([id], "paragraph");
    const range = blockContentRange(id);
    if (!range) return;
    clear();
    const v = view();
    v.dispatch(v.state.tr.setSelection(TextSelection.create(v.state.doc, range.from, range.to)));
    v.focus();
  }

  function setColor(ids: string[], kind: ColorKind, color: string) {
    const prop = kind === "text" ? "textColor" : "backgroundColor";
    editor.transact(() => {
      for (const id of ids) {
        const b = editor.getBlock(id);
        if (isPageLink(b)) {
          setType([id], "paragraph", { [prop]: color });
          continue;
        }
        if (!b || !(prop in (schemaOf(b)?.propSchema ?? {}))) continue;
        editor.updateBlock(b, { props: { [prop]: color } } as any);
      }
    });
    rememberColor(kind, color);
  }

  function applyLastColor(ids: string[] | null) {
    const c = lastColor();
    if (!c) return false;
    const style = c.kind === "text" ? "textColor" : "backgroundColor";
    if (!ids && !editor.prosemirrorState.selection.empty) {
      if (c.color === "default") editor.removeStyles({ [style]: "" } as any);
      else editor.addStyles({ [style]: c.color } as any);
      return true;
    }
    setColor(ids ?? cursorBlocks(), c.kind, c.color);
    return true;
  }

  /** Check these to-dos, or uncheck the ones already done. */
  function checkTodos(ids: string[]) {
    let done = false;
    editor.transact(() => {
      for (const id of ids) {
        const b = editor.getBlock(id);
        if (!b) continue;
        if (b.type === "checkListItem") {
          editor.updateBlock(b, { props: { checked: !b.props.checked } } as any);
          done = true;
        }
      }
    });
    return done;
  }

  /** Cmd+Enter: check a to-do, open/close a toggle, heading or list item, open a sub-page. */
  function activate(ids: string[]) {
    let done = checkTodos(ids);
    // A to-do with sub-items is checked, not folded.
    if (foldBlocks(ids.filter((id) => canFold(id) && editor.getBlock(id)?.type !== "checkListItem"))) done = true;
    for (const id of ids) {
      const b = editor.getBlock(id);
      if (b?.type === "page" && b.props.pageId) return openEditorPage(b.props.pageId);
    }
    return done;
  }

  const canFold = (id: string) => folds.canFold(id) || !!toggleButton(id);

  /** Close these headings and toggles, or open them if all are closed. */
  function foldBlocks(ids: string[]) {
    if (!ids.length) return false;
    const headings = ids.filter(folds.canFold);
    const toggles = ids.filter((id) => !headings.includes(id));
    const open = headings.every(folds.isFolded) && toggles.every((id) => !isOpen(toggleButton(id)!));
    if (headings.length) (open ? folds.unfold : folds.fold)(headings);
    for (const id of toggles) {
      const btn = toggleButton(id);
      if (btn && isOpen(btn) !== open) btn.click();
    }
    keepVisible();
    return true;
  }

  /** Keep the block selection or the caret on screen when its blocks fold away. */
  function keepVisible() {
    const s = getSel();
    if (s) {
      if (s.ids.some((id) => shown(id) !== id)) selectIds(s.ids.map(shown), shown(s.head));
    } else if (editor.isEditable) {
      const ids = cursorBlocks();
      if (ids.length && ids.every((id) => shown(id) !== id)) editor.setTextCursorPosition(shown(ids[0]), "end");
    }
  }

  /** The closest heading or toggle that a block is under. */
  function foldAround(id: string): string | undefined {
    for (let at: string | undefined = id; at;) {
      const heading = folds.headingOver(at);
      if (heading) return heading;
      at = editor.getParentBlock(at)?.id;
      if (at && canFold(at)) return at;
    }
  }

  function toggleFold(ids: string[]) {
    const own = ids.filter((id) => ["heading", "toggleListItem"].includes(editor.getBlock(id)?.type ?? "") || folds.isNested(id));
    const around = own.length ? undefined : foldAround(ids[0]);
    const done = foldBlocks(around ? [around] : own.filter(canFold));
    if (done) blockEl(shown(own[0] ?? ids[0]))?.scrollIntoView({ block: "nearest" });
    return done;
  }

  /** Open every section and toggle on the page, or close them all if everything is open. */
  function foldAll() {
    // An empty toggle has nothing to hide.
    const toggles = () => [...view().dom.querySelectorAll<HTMLButtonElement>(".bn-toggle-frame:has(> .bn-toggle-slot > .bn-block-group) > .bn-toggle-button")];
    const open = folds.anyFolded() || toggles().some((btn) => !isOpen(btn));
    folds.setAll(!open);
    for (const btn of toggles()) if (isOpen(btn) !== open) btn.click();
    keepVisible();
  }

  function blockContentRange(id: string): { from: number; to: number } | null {
    let found: { from: number; to: number } | null = null;
    editor.prosemirrorState.doc.descendants((node, pos) => {
      if (found) return false;
      if (node.type.name === "blockContainer" && node.attrs.id === id) {
        const content = node.firstChild;
        if (content && content.inlineContent) found = { from: pos + 2, to: pos + 2 + content.content.size };
        return false;
      }
      return true;
    });
    return found;
  }

  function comment(id: string | null) {
    const ext = editor.getExtension("comments") as any;
    if (!ext?.startPendingComment) return false;
    const v = view();
    // On commented text: its comment (and the next one on that text, pressed again).
    if (!id && openThreadAt(editor, v.state.selection.from, v.state.selection.to)) return true;
    if (id || v.state.selection.empty) {
      const r = blockContentRange(id ?? editor.getTextCursorPosition().block.id);
      if (!r || r.from === r.to) return false;
      clear();
      v.dispatch(v.state.tr.setSelection(TextSelection.create(v.state.doc, r.from, r.to)));
    }
    ext.startPendingComment();
    return true;
  }

  function openMenu(ids: string[], rect?: DOMRect) {
    if (!opts.onBlockMenu || !ids.length) return false;
    const el = blockEl(ids[0]);
    if (!el) return false;
    select(ids[0], ids[ids.length - 1], false);
    menuOpen = true;
    opts.onBlockMenu(ids, rect ?? el.getBoundingClientRect());
    return true;
  }

  /** Change blocks with text to another type (with any props). */
  function setType(ids: string[], type: string, props: Record<string, unknown> = {}) {
    editor.transact(() => {
      for (const id of ids) {
        const b = editor.getBlock(id);
        if (!b || (hasLink(b) && !supportsLink(type))) continue;
        if (isPageLink(b)) {
          // Change only the referencing block. The target stays in its original
          // location, and its current title is resolved for each reader.
          editor.updateBlock(b, { ...pageLinkParagraph(b.props.pageId, b.props.viewId), type, props } as any);
          continue;
        }
        if (!hasInline(b)) continue;
        let p = props;
        if (type === "heading" && !("isToggleable" in p)) p = { ...p, isToggleable: false };
        // A new callout is gray unless the block already has a background.
        if (type === "callout" && !("backgroundColor" in p) && ((b.props as any).backgroundColor ?? "default") === "default") p = { ...p, backgroundColor: "gray" };
        if (b.type === type && Object.entries(p).every(([k, v]) => b.props[k] === v)) continue;
        editor.updateBlock(b, { type, props: p } as any);
      }
    });
  }

  /** The outermost visible block under a click. */
  function clickedBlock(target: EventTarget | null): string | null {
    const el = (target as HTMLElement)?.closest?.('[data-node-type="blockContainer"]') as HTMLElement | null;
    return el?.dataset.id ?? null;
  }

  // A copied block must stay a block when pasted beside text. Ordinary text
  // selections also carry BlockNote HTML, so mark only whole-block copies.
  const blockMarker = "<!--literacy-blocks-->";
  function writeClipboard(e: ClipboardEvent, ids: string[]) {
    const blocks = folds.withSections(ids).map((id) => editor.getBlock(id)).filter(Boolean) as Block[];
    if (!blocks.length || !e.clipboardData) return false;
    const internal = createInternalHTMLSerializer(editor.pmSchema, editor).serializeBlocks(blocks, {});
    e.clipboardData.clearData();
    e.clipboardData.setData("blocknote/html", blockMarker + internal);
    // Some Firefox clipboards drop custom MIME types. Keep the structured
    // version inert while other apps still receive the normal HTML export.
    const fallback = firefox
      ? `<template data-literacy-blocks>${internal}</template>` : "";
    e.clipboardData.setData("text/html", fallback + editor.blocksToHTMLLossy(blocks));
    e.clipboardData.setData("text/plain", editor.blocksToMarkdownLossy(blocks).trimEnd());
    return true;
  }

  /** Something else wants Esc: a suggestion menu, the emoji picker, a toolbar popover. */
  function popupOpen() {
    const sm = editor.getExtension(SuggestionMenu) as any;
    if (sm?.shown?.()) return true;
    return !!document.querySelector(".bn-suggestion-menu, .bn-grid-suggestion-menu, .bn-inline-emoji-picker, .mantine-Popover-dropdown, .mantine-Menu-dropdown");
  }

  // ----- commands ---------------------------------------------------------

  const STYLES = ["bold", "italic", "underline", "strike", "code"] as const;
  /** Commands whose keys are handled here. BlockNote, the toolbar or the code below handle the others. */
  const editorKeysOnly: EditorCommandId[] = ["foldSection", "foldAll", "lastColor", "blockMenu", ...turnCommands.map((c) => c.id)];
  /** With blocks selected these are too. While editing text BlockNote handles them. */
  const blockModeKeys: EditorCommandId[] = [...editorKeysOnly, "moveUp", "moveDown", "indent", "outdent", "deleteBlock"];

  const pressed = <T extends EditorCommandId>(e: KeyboardEvent, among: readonly T[]) => among.find((id) => {
    const { keys, alt } = commandOf(id);
    return keys && matchesShortcut(e, alt ? [keys, alt] : keys);
  });

  /** Keep the same blocks selected after a command changed them. */
  const reselect = () => {
    const s = getSel();
    if (s) selectIds(s.ids, s.head);
  };
  const style = (name: (typeof STYLES)[number]) => () => {
    const s = getSel();
    // The only text a block selection can mean is the title of a link.
    if (s && !(s.ids.length === 1 && hasLink(editor.getBlock(s.head)))) return false;
    if (s) selectLink(s.head);
    editor.toggleStyles({ [name]: true });
    return true;
  };
  const moveBy = (dir: -1 | 1) => () => {
    const s = getSel();
    if (s) {
      moveBlocks(s.ids, dir);
      selectIds(s.ids, s.head, true);
    } else if (!moveFolded(cursorBlocks(), dir)) moveAtCaret(cursorBlocks(), dir);
    return true;
  };
  const indentBy = (dir: -1 | 1) => () => {
    const s = getSel();
    const ids = s?.ids ?? cursorBlocks();
    if (s) {
      indent(ids, dir);
      selectIds(ids, s.head, true);
    } else if (ids.some(folds.isFolded)) indent(ids, dir);
    else if (dir > 0) editor.nestBlock();
    else editor.unnestBlock();
    return true;
  };
  /** The blocks Cmd+Enter works on: only the one with the caret, not every block of a text selection. */
  const activeBlocks = () => getSel()?.ids ?? [editor.getTextCursorPosition().block.id];

  function addLink() {
    const { selection } = editor.prosemirrorState;
    const blocks: Block[] = editor.getSelection()?.blocks ?? [editor.getTextCursorPosition().block];
    if (getSel() || selection.empty || !blocks.every((b) => Array.isArray(b.content) || b.type === "table") || selectedAtom(editor.prosemirrorState)) return false;
    // Below the toolbar's button, or the selection while the toolbar is hidden.
    const button = view().dom.closest(".bn-container")?.querySelector(".lit-tb-link");
    const from = view().coordsAtPos(selection.from), to = view().coordsAtPos(selection.to);
    const left = Math.min(from.left, to.left);
    opts.onAddLink?.(button?.getBoundingClientRect() ?? new DOMRect(left, from.top, Math.max(from.right, to.right) - left, to.bottom - from.top));
    return true;
  }

  const commands: Record<EditorCommandId, () => boolean> = {
    bold: style("bold"),
    italic: style("italic"),
    underline: style("underline"),
    strike: style("strike"),
    code: style("code"),
    link: addLink,
    comment: () => comment(getSel()?.head ?? null),
    lastColor: () => applyLastColor(getSel()?.ids ?? null),
    foldSection: () => (toggleFold(getSel()?.ids ?? cursorBlocks()), true),
    foldAll: () => (foldAll(), true),
    foldBlock: () => foldBlocks(activeBlocks().filter(canFold)),
    checkTodo: () => checkTodos(activeBlocks()),
    openLink: () => {
      const ids = activeBlocks();
      return (!getSel() && openEditorLink(editor.prosemirrorState.selection)) || (ids.length === 1 && openEditorBlock(editor.getBlock(ids[0])));
    },
    moveUp: moveBy(-1),
    moveDown: moveBy(1),
    indent: indentBy(1),
    outdent: indentBy(-1),
    blockMenu: () => openMenu(getSel()?.ids ?? cursorBlocks()),
    copyBlockLink: () => {
      const ids = getSel()?.ids ?? cursorBlocks();
      if (ids.length !== 1 || !opts.onCopyBlockLink) return false;
      opts.onCopyBlockLink(ids[0]);
      return true;
    },
    deleteBlock: () => (remove(getSel()?.ids ?? cursorBlocks()), true),
    ...Object.fromEntries(TURN_INTO.map((to, digit) => [turnIntoId(digit), () => {
      const sel = getSel()?.ids;
      const t = TURN_INTO[digit];
      turnInto(sel && t && t.type !== "page" ? withNestedLists(sel, t.type) : sel ?? cursorBlocks(), digit);
      // A new page is still being made, so its block is about to be replaced.
      if (to.type !== "page") reselect();
      return true;
    }])),
  };
  const run = (id: EditorCommandId) => commands[id]();

  /** What to do first, when a command picked from the menu has nothing to act on. */
  const NEEDS: Partial<Record<EditorCommandId, string>> = {
    link: "Select the text to link first",
    comment: "Select text to comment on",
    lastColor: "Pick a color from the toolbar first",
    foldBlock: "Put the cursor on a heading, toggle or list item with something under it first",
    checkTodo: "Put the cursor on a to-do first",
    openLink: "Put the cursor on a link or sub-page first",
    copyBlockLink: "Select one block to copy its link",
  };
  let visited = false;

  /** A command picked from the menu, which took the focus and just gave it back. */
  function runFromMenu(id: EditorCommandId) {
    if (id === "foldAll") return void run(id);
    if (!editor.isEditable) return;
    // Its shortcut also works before the page has a cursor.
    if (id === "foldSection") return void run(id);
    // Never change a block the person can't know about: the cursor of a page nobody clicked in
    // yet, or while they were typing somewhere else, such as the title.
    const active = document.activeElement;
    if (!visited || (active !== view().dom && isTypingTarget(active))) return toast("Put the cursor in the text first");
    // Focus alone can leave the browser's caret at the start. This puts the selection back too.
    view().focus();
    if (!run(id)) toast(NEEDS[id] ?? "Select some text first");
  }

  // ----- keys -------------------------------------------------------------

  const DONE = true;
  const PASS = false;

  function blockModeKey(e: KeyboardEvent, s: NonNullable<SelState>): boolean {
    const plain = !e.metaKey && !e.ctrlKey && !e.altKey;
    const k = e.key;
    if (["Shift", "Meta", "Control", "Alt", "CapsLock"].includes(k)) return PASS;

    if (k === "Escape" && plain) {
      clear(true);
      return DONE;
    }
    const horizontal = k === "ArrowLeft" || k === "ArrowRight";
    if ((k === "ArrowUp" || k === "ArrowDown" || (horizontal && !e.shiftKey)) && plain) {
      const flat = flatVisible();
      const dir = k === "ArrowUp" || k === "ArrowLeft" ? -1 : 1;
      // A selected parent already covers its visible descendants. Extending
      // downward must cross them in one keypress, not one per hidden step.
      const lastOfRange = (id: string) => {
        let i = flat.findIndex((f) => f.id === id);
        const within = new Set([id]);
        while (i + 1 < flat.length && flat[i + 1].parent && within.has(flat[i + 1].parent!)) within.add(flat[++i].id);
        return i;
      };
      if (e.shiftKey) {
        const h = flat.findIndex((f) => f.id === s.head);
        const a = flat.findIndex((f) => f.id === s.anchor);
        if (a < 0 || h < 0) return clear(), DONE;
        const next = dir > 0 && h >= a ? lastOfRange(s.head) + 1 : h + dir;
        if (flat[next]) select(s.anchor, flat[next].id);
      } else {
        const idx = s.ids.map((id) => flat.findIndex((f) => f.id === id)).filter((i) => i >= 0);
        if (!idx.length) return clear(), DONE;
        const single = s.anchor === s.head;
        const edge = dir < 0 ? Math.min(...idx) - 1 : single ? idx[0] + 1 : lastOfRange(s.ids[s.ids.length - 1]) + 1;
        const next = flat[edge];
        if (next) select(next.id, next.id);
        else if (s.ids.length > 1 || s.anchor !== s.head) {
          const keep = dir < 0 ? s.ids[0] : s.ids[s.ids.length - 1];
          select(keep, keep);
        }
      }
      return DONE;
    }
    if ((k === "Enter") && plain && !e.shiftKey) {
      const b = editor.getBlock(s.head);
      clear();
      if (b?.type === "page" && b.props.pageId && opts.onOpenPage) opts.onOpenPage(b.props.pageId);
      else if (b && !hasInline(b)) blockEl(b.id)?.querySelector<HTMLElement>(".lit-equation, .lit-embed-empty, .lit-code-lang")?.click();
      else if (b) cursorTo(b.id, "end");
      return DONE;
    }
    const command = pressed(e, blockModeKeys);
    if (command) {
      run(command);
      return DONE;
    }
    if (matches(e, "Mod+a")) {
      selectAllBlocks();
      return DONE;
    }
    const style = pressed(e, STYLES);
    if (style && run(style)) return DONE;
    if (matches(e, editorActivateKey)) {
      if (s.ids.length === 1 && openEditorBlock(editor.getBlock(s.ids[0]))) return DONE;
      activate(s.ids);
      selectIds(s.ids, s.head);
      return DONE;
    }
    // Copy and cut go through the clipboard events below.
    if (matches(e, "Mod+c") || matches(e, "Mod+x")) return PASS;
    if (matches(e, "Mod+v")) return PASS;
    if (matches(e, "Mod+z") || matches(e, "Mod+Shift+z") || matches(e, "Mod+y")) {
      clear();
      return PASS;
    }
    // Other shortcuts with a modifier (search, sidebar, ...) belong to the app.
    if (e.metaKey || e.ctrlKey) return PASS;
    // Plain typing does nothing while blocks are selected.
    return DONE;
  }

  function titleEl() {
    const title = view().dom.closest(".lit-page-body, .lit-db-peek-body")
      ?.querySelector<HTMLTextAreaElement>("textarea.lit-title, textarea.lit-db-peek-title");
    return title && !title.readOnly ? title : null;
  }

  /** The blocks shown, in document order (nested ones included, folded-away ones left out). */
  function shownIds() {
    const ids: string[] = [];
    view().state.doc.descendants((node) => {
      if (node.type.name === "blockContainer" && !folds.isHidden(node.attrs.id)) ids.push(node.attrs.id);
    });
    return ids;
  }

  /**
   * Keyboard focus on the first sub-page listed below this page's text (Down from its last line).
   * False when the page has none.
   */
  function toSubpages() {
    const link = view().dom.closest(".lit-editor")?.querySelector<HTMLElement>(":scope > .lit-subpages-footer a");
    if (!link) return false;
    link.scrollIntoView({ block: "nearest" });
    link.focus({ preventScroll: true });
    return true;
  }

  function focusEnd() {
    const last = shownIds().at(-1);
    try {
      if (last) editor.setTextCursorPosition(last, "end");
    } catch {
      // A last block without text (an image) keeps the old caret.
    }
    editor.focus();
    view().dispatch(view().state.tr.scrollIntoView());
  }

  /** Put the caret at the end of the page title (Up from the first line, Backspace in an empty first block). */
  function toTitle() {
    const title = titleEl();
    if (!title) return false;
    title.focus();
    title.setSelectionRange(title.value.length, title.value.length);
    return true;
  }

  function selectAtCursor() {
    const ids = cursorBlocks();
    select(ids[0], ids[ids.length - 1], false);
  }

  function atRtlDocumentEnd() {
    const { doc, selection } = view().state;
    const cursor = selection instanceof TextSelection && selection.$cursor;
    if (!cursor || cursor.parentOffset !== cursor.parent.content.size || cursor.pos !== TextSelection.atEnd(doc).head) return false;
    let block = view().nodeDOM(cursor.before());
    if (block instanceof Element && block.classList.contains("lit-cell-block")) block = block.querySelector("p");
    return block instanceof Element && getComputedStyle(block).direction === "rtl";
  }

  /**
   * Move blocks past a folded section or a folded list item, or with the section they fold.
   * False: no fold is involved. (BlockNote would move them into the hidden nested blocks.)
   */
  /**
   * The caret's blocks one step up or down, by BlockNote's rule: into the neighbour's children
   * when it has some, else past the neighbour, and out of the parent at either end. BlockNote's
   * own moveBlocksUp/Down rebuild the blocks from JSON, which drops their comments.
   */
  function moveAtCaret(ids: string[], dir: -1 | 1) {
    const edge = dir < 0 ? ids[0] : ids[ids.length - 1];
    const near = dir < 0 ? editor.getPrevBlock(edge) : editor.getNextBlock(edge);
    let ref: string, before: boolean;
    if (near?.children.length) {
      ref = (dir < 0 ? near.children[near.children.length - 1] : near.children[0]).id;
      before = dir > 0;
    } else {
      const to = near ?? editor.getParentBlock(edge);
      if (!to) return;
      ref = to.id;
      before = dir < 0;
    }
    const restore = keepCaret();
    editor.transact((tr) => {
      moveNodes(tr, ids, (at) => at(ref, (pos, node) => (before ? pos : pos + node.nodeSize)));
      restore(tr);
    });
    view().dispatch(view().state.tr.scrollIntoView());
  }

  function moveFolded(ids: string[], dir: -1 | 1) {
    const above = dir < 0 && editor.getPrevBlock(ids[0]);
    const next = dir < 0 ? above : editor.getNextBlock(ids[ids.length - 1]);
    if (!folds.withSections(ids).some(folds.isHidden) && !(above && folds.isHidden(above.id)) && !(next && folds.isNested(next.id) && folds.isFolded(next.id))) return false;
    moveBlocks(ids, dir);
    view().dispatch(view().state.tr.scrollIntoView());
    return true;
  }

  /**
   * Enter in a folded list item (or other block that folds what is nested in it), after its first
   * character: the text after the caret goes to a new block after the hidden ones, as a list item
   * of the same kind. BlockNote would give the new block the hidden blocks and drop the fold.
   * At the very start, BlockNote's new block above is fine. False: not in such a block.
   */
  function splitPastFold() {
    const v = view();
    const { state } = v;
    const { $head, empty } = state.selection;
    if (!empty || !(state.selection instanceof TextSelection) || !$head.parent.isTextblock || $head.parentOffset === 0) return false;
    const depth = $head.depth - 1;
    const container = $head.node(depth);
    if (container?.type.name !== "blockContainer" || !folds.isNested(container.attrs.id) || !folds.isFolded(container.attrs.id)) return false;
    const content = $head.parent;
    // Code keeps Enter as a new line.
    if (content.type.spec.code || editor.schema.blockSchema[content.type.name]?.content !== "inline") return false;
    const keepsType = ["bulletListItem", "numberedListItem", "checkListItem"].includes(content.type.name);
    const rest = content.cut($head.parentOffset).content;
    const block = state.schema.nodes.blockContainer.create(null, (keepsType ? content.type : state.schema.nodes.paragraph).create(null, rest));
    const tr = state.tr.delete($head.pos, $head.end());
    const at = tr.mapping.map($head.after(depth));
    tr.insert(at, block).setSelection(TextSelection.create(tr.doc, at + 2)).scrollIntoView();
    v.dispatch(tr);
    return true;
  }

  /** Text-editing keys on or next to a folded heading that would leave its section behind, and
   * moving blocks while editing text (BlockNote's own move drops their comments). */
  function foldedEditKey(e: KeyboardEvent): boolean {
    const up = matches(e, "Mod+Shift+ArrowUp");
    const { selection } = editor.prosemirrorState;
    if (up || matches(e, "Mod+Shift+ArrowDown")) {
      const ids = cursorBlocks();
      if (!moveFolded(ids, up ? -1 : 1)) moveAtCaret(ids, up ? -1 : 1);
      return DONE;
    }
    if (e.metaKey || e.altKey) {
      if (e.key !== "Delete") return PASS;
    }
    if (e.key === "Tab" && !e.ctrlKey && !popupOpen()) {
      const ids = cursorBlocks();
      if (!ids.some(folds.isFolded)) return PASS;
      indent(ids, e.shiftKey ? -1 : 1);
      return DONE;
    }
    if (e.key === "Enter" && !e.shiftKey && !e.ctrlKey && !popupOpen() && splitPastFold()) return DONE;
    // Delete would join the first hidden block to the heading. Show it first.
    if (e.key === "Delete" || (isMac && e.ctrlKey && e.key === "d")) {
      const { $head, empty } = selection;
      const id = editor.getTextCursorPosition().block.id;
      if (!empty || $head.parentOffset !== $head.parent.content.size || !folds.isFolded(id)) return PASS;
      folds.unfold([id]);
      return DONE;
    }
    return PASS;
  }

  /**
   * Return on a phone keyboard in a code block. ProseMirror leaves Enter to the browser on
   * Android and handles it late on iOS, so the keyboard's own new line went in instead of
   * the code block's Enter (a new line, or out of the block after two empty last lines).
   * A hardware Enter is handled on keydown and never gets here.
   */
  function codeEnter(e: InputEvent) {
    if ((e.inputType !== "insertParagraph" && e.inputType !== "insertLineBreak") || e.isComposing || !e.cancelable) return;
    const v = view();
    const { $from } = v.state.selection;
    if (!$from.parent.type.spec.code && editor.getTextCursorPosition().block.type !== "codeBlock") return;
    e.preventDefault();
    // iOS: ProseMirror would replay the Enter after 200ms when no change shows up.
    const input = (v as unknown as { input?: { lastIOSEnter: number; lastIOSEnterFallbackTimeout: number } }).input;
    if (input) {
      clearTimeout(input.lastIOSEnterFallbackTimeout);
      input.lastIOSEnter = 0;
    }
    // The same event ProseMirror makes for an Enter it reads from the page.
    const enter = document.createEvent("Event") as KeyboardEvent;
    enter.initEvent("keydown", true, true);
    Object.defineProperties(enter, { keyCode: { value: 13 }, key: { value: "Enter" }, code: { value: "Enter" } });
    if (!v.someProp("handleKeyDown", (f) => f(v, enter))) v.dispatch(v.state.tr.insertText("\n").scrollIntoView());
  }

  const CELL_LIST_FORMATS = new Set(["bullet", "numbered", "todo", "toggle"]);

  /** Enter adds a list item in the cell; Backspace in an empty item returns it to text. */
  function cellFormatKey(e: KeyboardEvent): boolean {
    if (e.shiftKey || e.metaKey || e.ctrlKey || e.altKey || popupOpen()) return false;
    if (e.key !== "Enter" && e.key !== "Backspace") return false;
    const st = editor.prosemirrorState;
    const { selection } = st;
    if (!(selection instanceof TextSelection) || !selection.empty) return false;
    const { $from } = selection;
    if ($from.parent.type.name !== "tableParagraph") return false;
    const format = $from.parent.attrs.cellFormat;
    if (!CELL_LIST_FORMATS.has(format)) return false;
    if (e.key === "Backspace") {
      if ($from.parentOffset !== 0 || $from.parent.content.size !== 0) return false;
    } else if ($from.parent.content.size === 0) {
      // Enter in an empty list item goes back to a plain cell paragraph.
      const tr = st.tr.setNodeMarkup($from.before(), undefined, { ...$from.parent.attrs, cellFormat: null, cellChecked: false });
      view().dispatch(tr);
      return true;
    }
    if (e.key === "Enter") {
      const at = $from.after();
      const tr = st.tr.insert(at, st.schema.nodes.tableParagraph.create({ cellFormat: format, cellChecked: false }));
      tr.setSelection(TextSelection.create(tr.doc, at + 1));
      view().dispatch(tr.scrollIntoView());
      return true;
    }
    const tr = st.tr.setNodeMarkup($from.before(), undefined, { ...$from.parent.attrs, cellFormat: null, cellChecked: false });
    view().dispatch(tr);
    return true;
  }

  function editKey(e: KeyboardEvent): boolean {
    if (e.key === "Escape" && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
      if (popupOpen()) return PASS;
      // A comment opened by clicking its text (floating, or its margin card) closes first (its own Escape handler, which asks
      // before losing a written reply). The caret stays put; the next Escape selects the block.
      if (document.querySelector(".lit-thread-floating, .lit-thread-margin.selected")) return PASS;
      selectAtCursor();
      return DONE;
    }
    if ((e.key === "ArrowRight" || e.key === "ArrowLeft") && !e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey && !popupOpen()) {
      if (stepIntoLink(view(), e.key === "ArrowRight")) return DONE;
    }
    // ArrowUp on the first line of the first block goes up into the page title.
    if (e.key === "ArrowUp" && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey && !popupOpen()) {
      const first = editor.document[0];
      if (editor.prosemirrorState.selection.empty && first && editor.getTextCursorPosition().block.id === first.id && view().endOfTextblock("up")) {
        if (toTitle()) return DONE;
      }
      // Into an empty block above: the browser's own first Arrow Up does not move the caret there.
      if (editor.prosemirrorState.selection.empty && view().endOfTextblock("up")) {
        const prev = editor.getTextCursorPosition().prevBlock;
        if (prev && !folds.isHidden(prev.id) && Array.isArray(prev.content) && prev.content.length === 0 && !prev.children?.length) {
          editor.setTextCursorPosition(prev, "start");
          return DONE;
        }
      }
    }
    // ArrowDown on the last line of the last block shown goes down to the page's sub-pages.
    if (e.key === "ArrowDown" && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey && !popupOpen()) {
      if (editor.prosemirrorState.selection.empty && view().endOfTextblock("down") &&
          shownIds().at(-1) === editor.getTextCursorPosition().block.id && toSubpages()) return DONE;
    }
    if (matches(e, "Mod+a")) {
      const st = editor.prosemirrorState;
      const { $from, $to, from, to } = st.selection;
      // Inside a table cell: first select the cell's content, then every block.
      let cellDepth = $from.parent.inlineContent ? $from.depth : 0;
      while (cellDepth > 0 && !["tableCell", "tableHeader"].includes($from.node(cellDepth).type.name)) cellDepth--;
      if (cellDepth > 0 && $to.parent.inlineContent && $to.depth >= cellDepth && $to.before(cellDepth) === $from.before(cellDepth)) {
        // Positions just inside the cell's first and last paragraph.
        const start = $from.start(cellDepth) + 1;
        const end = $from.end(cellDepth) - 1;
        if (from === start && to === end) {
          selectAllBlocks();
          return DONE;
        }
        const v = view();
        v.dispatch(v.state.tr.setSelection(TextSelection.create(v.state.doc, start, end)).scrollIntoView());
        return DONE;
      }
      const whole = from <= 1 && to >= st.doc.content.size - 1;
      const inBlock = $from.parent.inlineContent && from === $from.start() && to === $from.end();
      // First press: BlockNote selects the block's text. The second selects every block.
      if (whole || inBlock || st.selection.empty && $from.parent.content.size === 0) {
        selectAllBlocks();
        return DONE;
      }
      return PASS;
    }
    const command = pressed(e, editorKeysOnly);
    if (command) return run(command) ? DONE : PASS;
    if (foldedEditKey(e)) return DONE;
    if (cellFormatKey(e)) return DONE;
    if (matches(e, editorActivateKey)) return openEditorLink(editor.prosemirrorState.selection) || activate([editor.getTextCursorPosition().block.id]) ? DONE : PASS;
    // Backspace at the start of an empty first block deletes it and goes to the title.
    if (e.key === "Backspace" && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey && !popupOpen()) {
      const st = editor.prosemirrorState;
      const first = editor.document[0];
      const cur = editor.getTextCursorPosition().block;
      if (
        st.selection.empty &&
        first &&
        cur.id === first.id &&
        cur.type === "paragraph" &&
        Array.isArray(cur.content) &&
        cur.content.length === 0 &&
        !cur.children?.length &&
        titleEl()
      ) {
        if (editor.document.length > 1) editor.removeBlocks([cur.id]);
        return toTitle() ? DONE : PASS;
      }
    }
    return PASS;
  }

  const controller: EditorKeysController = {
    focusEnd,
    selectBlocks: selectIds,
    selectAllBlocks,
    selectedIds: () => getSel()?.ids ?? [],
    clearSelection: () => clear(),
    menuClosed: (keepIds) => {
      menuOpen = false;
      const ids = (keepIds ?? []).filter((id) => editor.getBlock(id));
      if (ids.length) selectIds(ids);
      else {
        clear();
        editor.focus();
      }
    },
    openBlockMenu: openMenu,
    holdSelection: (on) => {
      const view = editor.prosemirrorView;
      if (!view) return;
      const { selection } = view.state;
      const { from, to } = selection;
      view.dispatch(view.state.tr.setMeta(heldKey, on && selection instanceof TextSelection ? { from, to } : null));
    },
    restoreHeld: () => {
      const v = view();
      const range = v && heldKey.getState(v.state)?.range;
      if (!range || range.to > v.state.doc.content.size) return;
      const { selection } = v.state;
      if (selection.from === range.from && selection.to === range.to) return;
      try {
        v.dispatch(v.state.tr.setSelection(TextSelection.create(v.state.doc, range.from, range.to)));
      } catch {
        /* the text went away */
      }
    },
    move: (ids, dir) => moveBlocks(ids, dir),
    canMove,
    duplicate,
    turnInto,
    selectLink,
    setType,
    withNestedLists,
    setColor,
    remove,
    toggleFold,
    comment: (id) => comment(id),
    run,
  };

  return {
    key: EDITOR_KEYS,
    runsBefore: ["default"],
    ...controller,
    inputRules: [
      // "> " is a toggle list ('" ' is the quote).
      { find: /^>\s$/, replace: () => ({ type: "toggleListItem", props: {} }) },
      // --- makes a divider and puts the caret on a new line below it.
      {
        find: /^---$/,
        replace: ({ editor: ed }: { editor: Ed }) => {
          const id = ed.getTextCursorPosition().block.id;
          // Right after this rule is applied, before the next key: a timer would leave a moment
          // in which typed text is lost.
          queueMicrotask(() => {
            const d = ed.getBlock(id);
            if (!d || d.type !== "divider") return;
            const next = ed.getNextBlock(d);
            const empty = next && next.type === "paragraph" && Array.isArray(next.content) && next.content.length === 0;
            const target = empty ? next : ed.insertBlocks([{ type: "paragraph" }], d, "after")[0];
            ed.setTextCursorPosition(target, "start");
            ed.focus();
          });
          return { type: "divider", props: {} };
        },
      },
      // $$x$$ is an inline equation.
      { find: /\$\$([^$\n]+)\$\$$/, replace: ({ match }: { match: RegExpMatchArray }) => [{ type: "inlineEquation", props: { expression: match[1] } }] },
      // -> and <- become arrows; -- (not at the start, where --- makes a divider) a long dash.
      { find: /->$/, replace: () => "\u2192" },
      { find: /<-$/, replace: () => "\u2190" },
      { find: /(?<=\S)--$/, replace: () => "\u2014" },
      // "a. " and "i. " also start a numbered list.
      { find: /^\s?[aAiI]\.\s$/, replace: () => ({ type: "numberedListItem", props: {} }) },
      // single tildes strike through.
      {
        find: /(?:^|\s)(~(?![\s~])([^~]+)~)$/,
        replace: ({ match }: { match: RegExpMatchArray }) => ({ text: match[2], styles: { strike: true } }),
      },
    ],
    prosemirrorPlugins: [
      linkFormatting(),
      numberedMarkers(),
      heldSelection(),
      new Plugin<SelState>({
        key: selKey,
        state: {
          init: () => null,
          apply: (tr, value) => {
            const m = tr.getMeta(selKey);
            return m !== undefined ? m : value;
          },
        },
        appendTransaction: (trs) => {
          // Remember colors picked in the formatting toolbar for Cmd+Shift+H.
          for (const tr of trs) {
            if (tr.getMeta("y-sync$")) continue;
            for (const step of tr.steps) {
              if (!(step instanceof AddMarkStep)) continue;
              const name = step.mark.type.name;
              if (name === "textColor" || name === "backgroundColor") {
                rememberColor(name === "textColor" ? "text" : "background", step.mark.attrs.stringValue);
              }
            }
          }
          return null;
        },
        props: {
          // Block handles always move. Keep native copy modifiers for text drags.
          dragCopies: e => e.dataTransfer?.types.includes("blocknote/html")
            ? false
            : isMac ? e.altKey : e.ctrlKey,
          attributes: (state): Record<string, string> => (selKey.getState(state) ? { class: "lit-block-mode" } : {}),
          decorations: (state) => {
            const s = selKey.getState(state);
            if (!s) return null;
            const want = new Set(s.ids);
            const decos: Decoration[] = [];
            state.doc.descendants((node, pos) => {
              if (node.type.name !== "blockContainer") return true;
              if (want.has(node.attrs.id)) {
                decos.push(Decoration.node(pos, pos + node.nodeSize, { class: "lit-block-selected" }));
                return false;
              }
              return true;
            });
            return DecorationSet.create(state.doc, decos);
          },
        },
      }),
    ],
    mount: ({ dom, signal }: { dom: HTMLElement; signal: AbortSignal }) => {
      const stop = escapeAfterBlur(dom, () => {
        if (!editor.isEditable || getSel() || popupOpen() || document.querySelector(".lit-popover, .lit-modal-backdrop, .lit-inbox-panel")) return;
        selectAtCursor();
      }, isPhone() ? "release" : "dismiss");
      signal.addEventListener("abort", stop, { once: true });
      // The command menu, and shortcuts pressed while the editor isn't focused.
      dom.addEventListener(EDITOR_COMMAND, (e) => runFromMenu((e as CustomEvent<EditorCommandId>).detail), { signal });
      dom.addEventListener("beforeinput", (e) => codeEnter(e as InputEvent), { signal });
      dom.addEventListener("focus", () => void (visited = true), { signal });
      // Locked pages have a native selection but no focused contenteditable.
      // Only the editor owning the caret or both selection ends may respond.
      const copy = opts.onCopyBlockLink;
      const shortcut = copyBlockKey;
      if (shortcut && copy) document.addEventListener("keydown", e => {
        if (e.defaultPrevented || isComposing(e) || !matches(e, shortcut)) return;
        let id: string | null = null;
        if (e.target === dom && editor.isEditable) {
          (view() as any).domObserver?.flush?.();
          const ids = getSel()?.ids ?? cursorBlocks();
          if (ids.length === 1) id = ids[0];
        } else if (e.target instanceof HTMLElement && e.target.hasAttribute("data-link-caret") && dom.contains(e.target)) {
          id = clickedBlock(e.target);
        } else if (!editor.isEditable && (e.target === document.body || e.target === dom)) {
          const sel = document.getSelection();
          if (!sel?.anchorNode || !sel.focusNode || sel.isCollapsed || !dom.contains(sel.anchorNode) || !dom.contains(sel.focusNode)) return;
          const at = (node: Node) => clickedBlock(node instanceof Element ? node : node.parentElement);
          const start = at(sel.anchorNode);
          if (start === at(sel.focusNode)) id = start;
        } else return;
        e.preventDefault();
        e.stopImmediatePropagation();
        if (e.repeat) return;
        if (id && editor.getBlock(id)) copy(id);
        else toast(NEEDS.copyBlockLink!);
      }, { capture: true, signal });
      dom.addEventListener(
        "keydown",
        (e) => {
          if (!editor.isEditable) return;
          if (insideLinkTitle(view(), e)) return;
          // Arrow keys move the caret natively and ProseMirror only learns
          // about it on the next selectionchange; read the DOM selection now.
          (view() as any).domObserver?.flush?.();
          const s = getSel();
          if (isComposing(e)) {
            if (s) clear();
            return;
          }
          // For 200 ms after focus ProseMirror treats a jump to the first
          // character as a browser reset. An explicit line jump (including
          // Cmd+Right in Hebrew) must survive the next selectionchange.
          if (!s && (e.key === "ArrowRight" || e.key === "ArrowLeft" || e.key === "Home")) {
            const input = (view() as any).input;
            if (input?.lastFocus) input.lastFocus = 0;
          }
          // Consume the shortcut even on an empty block so Brave doesn't open its inspector.
          if (matches(e, keysOf("comment")!)) {
            e.preventDefault();
            e.stopImmediatePropagation();
            if (!run("comment")) toast(NEEDS.comment!);
            return;
          }
          const handled = s ? blockModeKey(e, s) : editKey(e);
          if (handled) {
            e.preventDefault();
            e.stopImmediatePropagation();
          } else if (!s && e.key === "ArrowRight" && atRtlDocumentEnd() && !popupOpen()) {
            // BlockNote guards its trailing widget by swallowing Right at the
            // document end, even with modifiers. In RTL this moves back into
            // the text. Keep native line, word and selection movement intact.
            e.stopImmediatePropagation();
            // Gecko can leave the caret on the paragraph boundary instead of
            // moving it into the last RTL character. Keep word/line keys native.
            if (firefox && !e.ctrlKey && !e.metaKey && !e.altKey) {
              e.preventDefault();
              document.getSelection()?.modify(e.shiftKey ? "extend" : "move", "backward", "character");
            }
          } else if (isAltGrChar(e)) {
            // AltGr is Ctrl+Alt on Windows: AltGr+Q types "@" on a German
            // keyboard, but BlockNote's Mod-Alt-q would turn the block into a
            // quote instead. Keep keymaps out of it and let the character type.
            e.stopImmediatePropagation();
          }
        },
        { capture: true, signal },
      );
      // Tab never leaves the editor: if nothing could be
      // indented (or outdented), swallow it instead of moving focus.
      dom.addEventListener(
        "keydown",
        (e) => {
          if (e.key === "Tab" && editor.isEditable && !e.defaultPrevented && !e.metaKey && !e.ctrlKey && !e.altKey && !isComposing(e)) e.preventDefault();
        },
        { signal },
      );
      const onClip = (cut: boolean) => (e: ClipboardEvent) => {
        const s = getSel();
        if (!s) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        if (writeClipboard(e, s.ids) && cut && editor.isEditable) remove(s.ids);
      };
      dom.addEventListener("copy", onClip(false), { capture: true, signal });
      dom.addEventListener("cut", onClip(true), { capture: true, signal });
      // Let BlockNote paste into an empty paragraph. Otherwise ProseMirror
      // merges the first pasted block into its neighbor, losing its type.
      dom.addEventListener("paste", (e) => {
        if (!editor.isEditable || e.defaultPrevented || !e.clipboardData?.types.length) return;
        const internal = e.clipboardData.getData("blocknote/html");
        const fallback = !internal && clipboardBlocks(e.clipboardData.getData("text/html"));
        prepareBlockPaste(!!fallback || internal.startsWith(blockMarker));
        if (fallback) {
          e.preventDefault();
          e.stopImmediatePropagation();
          editor.pasteHTML(fallback, true);
        }
      }, { capture: true, signal });
      function clipboardBlocks(html: string) {
        if (!html.includes("data-literacy-blocks")) return;
        const template = document.createElement("template");
        template.innerHTML = html;
        const blocks = template.content.querySelector<HTMLTemplateElement>("template[data-literacy-blocks]");
        // BlockNote's own paste gives the copies new IDs. This one skips it.
        blocks?.content.querySelectorAll('[data-node-type="blockOuter"], [data-node-type="blockContainer"]').forEach((el) => el.removeAttribute("data-id"));
        return blocks?.innerHTML;
      }
      function prepareBlockPaste(wholeBlocks: boolean) {
        const s = getSel();
        // After a folded heading's section, not inside it.
        let last = s && folds.withSections(s.ids).at(-1);
        let where: "before" | "after" = "after";
        if (!last) {
          if (!wholeBlocks) return;
          const { empty, $from } = view().state.selection;
          if (!empty || !$from.parent.inlineContent || !$from.parent.content.size) return;
          if ($from.parentOffset === 0) where = "before";
          else if ($from.parentOffset !== $from.parent.content.size) return;
          const block = editor.getTextCursorPosition().block;
          if (schemaOf(block)?.content !== "inline") return;
          last = where === "after" ? folds.withSections([block.id]).at(-1)! : block.id;
        }
        clear();
        // The empty paragraph opens the section it lands in. Fold it again if what was
        // pasted ended up below the section.
        if (where === "after") requestAnimationFrame(folds.remember());
        const [p] = editor.insertBlocks([{ type: "paragraph" }], last, where);
        cursorTo(p.id, "start");
      }
      // A click anywhere in the editor goes back to editing text, except:
      // - a right-click on selected blocks, which opens the block menu (below);
      // - Shift+click with blocks selected, which extends the selection to the clicked block;
      // - Cmd+Shift+click (Alt+Shift or Ctrl+Shift off Mac), which adds or removes the clicked block.
      dom.addEventListener(
        "mousedown",
        (e) => {
          if (e.shiftKey && e.button === 2) return;
          const s = getSel();
          const hit = clickedBlock(e.target);
          if (editor.isEditable && hit && e.button === 0 && e.shiftKey && (isMac ? e.metaKey : e.altKey || e.ctrlKey)) {
            e.preventDefault();
            e.stopImmediatePropagation();
            const base = s?.ids ?? [];
            selectIds(base.includes(hit) ? base.filter((id) => id !== hit) : [...base, hit], hit);
            return;
          }
          if (s && hit && e.shiftKey && editor.isEditable) {
            e.preventDefault();
            e.stopImmediatePropagation();
            select(s.anchor, hit, false);
            return;
          }
          const context = e.button === 2 || (isMac && e.ctrlKey);
          if (s && context && (e.target as HTMLElement).closest?.(".lit-block-selected")) return;
          if (s && !menuOpen) clear();
        },
        { capture: true, signal },
      );
      // Right-click on selected blocks opens the block menu at the mouse.
      dom.addEventListener(
        "contextmenu",
        (e) => {
          const s = getSel();
          if (e.shiftKey || e.defaultPrevented || !s || !editor.isEditable || !(e.target as HTMLElement).closest?.(".lit-block-selected")) return;
          e.preventDefault();
          openMenu(s.ids, new DOMRect(e.clientX, e.clientY, 0, 0));
        },
        { signal },
      );
      const left = () =>
        setTimeout(() => {
          // Opening a link in another tab can unmount this editor before
          // the deferred focus check runs.
          if (signal.aborted || !dom.isConnected) return;
          if (!getSel() || menuOpen || view().hasFocus() || !document.hasFocus()) return;
          // The command menu gives focus back and then acts on these blocks. Look again when focus moves on.
          if (document.querySelector(".lit-command-palette")) document.addEventListener("focusin", left, { once: true, signal });
          else clear();
        }, 0);
      dom.addEventListener("focusout", left, { signal });
    },
  } as any;
});

type Held = { range: { from: number; to: number } | null; deco: DecorationSet };
const heldKey = new PluginKey<Held>("litHeldSelection");

/** The selection (or caret) a toolbar popup acts on, painted while focus is in the popup. */
function heldSelection() {
  const none: Held = { range: null, deco: DecorationSet.empty };
  return new Plugin<Held>({
    key: heldKey,
    state: {
      init: () => none,
      apply: (tr, old) => {
        const m = tr.getMeta(heldKey);
        if (m === null) return none;
        if (m) {
          return {
            range: { from: m.from, to: m.to },
            deco: m.from < m.to ? DecorationSet.create(tr.doc, [Decoration.inline(m.from, m.to, { class: "lit-held-selection" })]) : DecorationSet.empty,
          };
        }
        if (!old.range || !tr.docChanged) return old;
        const from = tr.mapping.map(old.range.from, 1);
        const to = Math.max(from, tr.mapping.map(old.range.to, -1));
        return { range: { from, to }, deco: old.deco.map(tr.mapping, tr.doc) };
      },
    },
    props: { decorations: (state) => heldKey.getState(state)?.deco },
  });
}

const markersKey = new PluginKey<DecorationSet>("litNumberedMarkers");

/**
 * Nested numbered lists count 1. then a. then i. (BlockNote shows 1. at every
 * level). The marker goes on the block as data-lit-marker; styles.css shows it.
 */
function numberedMarkers() {
  const build = (doc: any) => {
    const decos: Decoration[] = [];
    const walk = (group: any, groupPos: number, depth: number) => {
      let idx = 0;
      let prev = false;
      group.forEach((container: any, offset: number) => {
        const cpos = groupPos + 1 + offset;
        const content = container.firstChild;
        let childDepth = depth;
        if (content?.type.name === "numberedListItem") {
          const start = Number(content.attrs.start) || 0;
          idx = prev ? idx + 1 : start || 1;
          prev = true;
          if (depth % 3) decos.push(Decoration.node(cpos + 1, cpos + 1 + content.nodeSize, { "data-lit-marker": `${listMarker(idx, depth)}.` }));
          childDepth = depth + 1;
        } else prev = false;
        container.forEach((child: any, coff: number) => {
          if (child.type.name === "blockGroup") walk(child, cpos + 1 + coff, childDepth);
        });
      });
    };
    doc.forEach((node: any, offset: number) => node.type.name === "blockGroup" && walk(node, offset, 0));
    return DecorationSet.create(doc, decos);
  };
  return new Plugin<DecorationSet>({
    key: markersKey,
    state: {
      init: (_c, state) => build(state.doc),
      apply: (tr, old) => (tr.docChanged ? build(tr.doc) : old),
    },
    props: { decorations: (state) => markersKey.getState(state) },
  });
}

/** a, b, … z, aa, ab … at depth 1, 4, …; i, ii, iii … at depth 2, 5, …. */
export function listMarker(n: number, depth: number) {
  if (depth % 3 === 1) {
    let s = "";
    for (let x = n; x > 0; x = Math.floor((x - 1) / 26)) s = String.fromCharCode(97 + ((x - 1) % 26)) + s;
    return s;
  }
  if (depth % 3 === 2) {
    const r: [number, string][] = [[1000, "m"], [900, "cm"], [500, "d"], [400, "cd"], [100, "c"], [90, "xc"], [50, "l"], [40, "xl"], [10, "x"], [9, "ix"], [5, "v"], [4, "iv"], [1, "i"]];
    let s = "";
    for (const [v, t] of r) while (n >= v) (s += t), (n -= v);
    return s;
  }
  return String(n);
}

/** A character typed with AltGr (reported as Ctrl+Alt off Mac), not a shortcut. */
function isAltGrChar(e: KeyboardEvent) {
  if (isMac || !e.ctrlKey || !e.altKey || e.metaKey || e.key.length !== 1) return false;
  const base = /^Key[A-Z]$/.test(e.code) ? e.code.slice(3).toLowerCase() : /^Digit\d$/.test(e.code) ? e.code.slice(5) : null;
  return base !== null && e.key.toLowerCase() !== base;
}

export function editorKeys(editor: Ed): EditorKeysController | undefined {
  return editor.getExtension(EDITOR_KEYS) as any;
}
