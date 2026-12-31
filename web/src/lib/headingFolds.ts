// Every heading can fold the section below it: its own nested blocks and everything after it, up
// to the next heading of the same or a higher level in the same list of blocks. A toggle or list
// item with such a heading inside ends the section too, so folding never hides a heading's equals.
//
// Any other block with blocks nested under it (a list item with sub-items, mostly) folds just
// those nested blocks. Toggles are left alone: they have their own button, and the author decides
// whether they start closed. Folding all (Cmd+Shift+.) only folds headings; lists keep their folds.
//
// Which headings are folded is each reader's choice. It is kept in this browser and never written
// to the document, so folding works on read-only pages and nobody else sees it.
//
// Folded blocks are still in the document, only not drawn. These rules keep edits visible:
// - The caret never stays in a folded section. Moving it there opens the section.
// - A block that was on screen, or that this person just added, is never swallowed by a fold.
// - Blocks put right after a folded heading never take over the section it hides.
// Commands on a folded heading (delete, copy, move, indent, drag) include its section
// (withSections, used by editorKeys.ts and SideMenu.tsx).

import { createExtension, type BlockNoteEditor } from "@blocknote/core";
import type { Node, ResolvedPos } from "prosemirror-model";
import { Plugin, PluginKey, TextSelection, type EditorState, type Transaction } from "prosemirror-state";
import { Decoration, DecorationSet, type EditorView } from "prosemirror-view";
import { foldKeys, hintOf } from "./shortcuts";

type Editor = BlockNoteEditor<any, any, any>;

type Layout = {
  /** Folded headings, including ones inside another folded section. */
  folded: ReadonlySet<string>;
  /** Every block that is not drawn, with the visible heading that hides it. */
  hidden: Map<string, string>;
  /** Blocks after each heading that belong to it (siblings only). Empty for other blocks that fold. */
  sections: Map<string, string[]>;
  /** Headings and other blocks with something to fold. */
  foldable: Set<string>;
  /** Blocks that are not headings and fold only what is nested under them. */
  nested: Set<string>;
  blocks: Map<string, { node: Node; pos: number }>;
  decorations: DecorationSet;
};
type Meta = {
  folded?: ReadonlySet<string>;
  /** Set on our own follow-up step: blocks that were hidden before the edit it completes. */
  keep?: ReadonlyMap<string, string>;
};

const foldKey = new PluginKey<Layout>("litHeadingFolds");
/** Ask the editor around an element to open the folds that hide it. */
export const REVEAL_BLOCK = "literacy:reveal-block";

const levelOf = (container: Node) => {
  const content = container.firstChild;
  return content?.type.name === "heading" ? Number(content.attrs.level) || 1 : null;
};

/** The highest heading level a block brings: its own, or for other blocks the highest one inside. */
function rankOf(container: Node): number | null {
  const own = levelOf(container);
  if (own || container.childCount < 2) return own;
  let rank: number | null = null;
  container.child(1).forEach(child => {
    const inner = rankOf(child);
    if (inner && (!rank || inner < rank)) rank = inner;
  });
  return rank;
}

function layout(doc: Node, folded: ReadonlySet<string>): Layout {
  const hidden: Layout["hidden"] = new Map();
  const sections: Layout["sections"] = new Map();
  const foldable: Layout["foldable"] = new Set();
  const nested: Layout["nested"] = new Set();
  const blocks: Layout["blocks"] = new Map();
  const decorations: Decoration[] = [];
  const arrows: { id: string; pos: number; heading: boolean }[] = [];
  const hide = (pos: number, node: Node) => decorations.push(Decoration.node(pos, pos + node.nodeSize, { class: "lit-folded" }));

  const walk = (group: Node, start: number, outer: string | null) => {
    const open: { id: string; level: number }[] = [];
    let fold: { id: string; level: number } | null = null;
    group.forEach((node, offset) => {
      const pos = start + offset;
      const id: string = node.attrs.id;
      const level = levelOf(node);
      const rank = open.length ? rankOf(node) : level;
      if (rank) {
        while (open.length && open[open.length - 1].level >= rank) open.pop();
        if (fold && fold.level >= rank) fold = null;
      }
      for (const heading of open) {
        sections.get(heading.id)!.push(id);
        foldable.add(heading.id);
      }
      const cover: string | null = outer ?? fold?.id ?? null;
      blocks.set(id, { node, pos });
      if (cover) hidden.set(id, cover);
      // Hiding a block hides everything in it.
      if (cover && !outer) hide(pos, node);
      const children = node.childCount > 1 ? node.child(1) : null;
      if (level) {
        open.push({ id, level });
        sections.set(id, []);
        if (children) foldable.add(id);
        if (!cover) {
          arrows.push({ id, pos, heading: true });
          if (folded.has(id)) fold = { id, level };
        }
      }
      const folds = !!children && (!!level || foldsNested(node));
      if (folds && !level) {
        sections.set(id, []);
        foldable.add(id);
        nested.add(id);
        if (!cover) arrows.push({ id, pos, heading: false });
      }
      if (children) {
        const at = pos + 1 + node.firstChild!.nodeSize;
        const own = !cover && folds && folded.has(id);
        if (own) hide(at, children);
        walk(children, at + 1, own ? id : cover);
      }
    });
  };
  doc.forEach((node, offset) => {
    if (node.type.name === "blockGroup") walk(node, offset + 1, null);
  });
  for (const { id, pos, heading } of arrows) {
    if (!foldable.has(id)) continue;
    const closed = folded.has(id);
    decorations.push(Decoration.widget(pos + 1, view => arrow(view, id, closed, heading), {
      key: `fold-${id}-${closed}-${heading}`, side: -1, ignoreSelection: true, stopEvent: () => true,
    }));
  }
  return { folded, hidden, sections, foldable, nested, blocks, decorations: DecorationSet.create(doc, decorations) };
}

/** A block that is not a heading folds what is nested under it, unless it is a toggle. */
const foldsNested = (container: Node) => container.firstChild?.type.name !== "toggleListItem";

/** What the fold arrow and the block menu call folding this block. */
export const foldLabel = (closed: boolean, heading: boolean) =>
  heading ? (closed ? "Unfold section" : "Fold section") : closed ? "Unfold" : "Fold";

function arrow(view: EditorView, id: string, closed: boolean, heading: boolean) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = heading ? "lit-fold-btn" : "lit-fold-btn lit-fold-nested";
  button.contentEditable = "false";
  button.setAttribute("aria-expanded", String(!closed));
  const label = foldLabel(closed, heading);
  button.setAttribute("aria-label", label);
  button.title = `${label} ${hintOf(foldKeys.section)}`;
  button.innerHTML = '<svg aria-hidden="true" viewBox="0 0 16 16" fill="currentColor"><path d="M4.2 6h7.6a.5.5 0 0 1 .38.82l-3.8 4.4a.5.5 0 0 1-.76 0l-3.8-4.4A.5.5 0 0 1 4.2 6Z"/></svg>';
  // Keep the caret and the block selection where they are.
  button.addEventListener("mousedown", e => e.preventDefault());
  button.addEventListener("click", e => {
    e.preventDefault();
    const { folded } = foldKey.getState(view.state)!;
    const keyboard = document.activeElement === button;
    setFolded(view, folded.has(id) ? without(folded, [id]) : adding(folded, [id]));
    // The arrow is redrawn with its new state. Don't drop keyboard focus.
    if (keyboard) blockElement(view, id)?.querySelector<HTMLElement>(".lit-fold-btn")?.focus();
  });
  return button;
}

const adding = (set: ReadonlySet<string>, ids: Iterable<string>) => new Set([...set, ...ids]);
const without = (set: ReadonlySet<string>, ids: Iterable<string>) => {
  const next = new Set(set);
  for (const id of ids) next.delete(id);
  return next;
};

function blockElement(view: EditorView, id: string) {
  return view.dom.querySelector<HTMLElement>(`[data-node-type="blockContainer"][data-id="${CSS.escape(id)}"]`);
}

/** The block that directly holds a position. */
function blockAt($pos: ResolvedPos): string | undefined {
  for (let depth = $pos.depth; depth > 0; depth--) {
    if ($pos.node(depth).type.name === "blockContainer") return $pos.node(depth).attrs.id;
  }
}

/** Open folds until none of these blocks is hidden. */
function opened(doc: Node, now: Layout, ids: Iterable<string>) {
  for (const id of ids) {
    for (let cover = now.hidden.get(id); cover; cover = now.hidden.get(id)) now = layout(doc, without(now.folded, [cover]));
  }
  return now;
}

function apply(tr: Transaction, before: Layout): Layout {
  const meta: Meta | undefined = tr.getMeta(foldKey);
  if (!tr.docChanged && !meta && !tr.selectionSet) return before;
  const sync = tr.getMeta("y-sync$");
  const undo = !!sync?.isUndoRedoOperation;
  const remote = !!sync && !undo;
  let now = before;
  if (tr.docChanged || meta?.folded) {
    now = layout(tr.doc, meta?.folded ?? before.folded);
    // A heading turned into something else, a toggle, or a list item that lost its nested blocks is
    // no longer folded. Keep missing ones: they come back with undo.
    const stale = [...now.folded].filter(id => now.blocks.has(id) && !now.sections.has(id));
    if (stale.length) now = layout(tr.doc, without(now.folded, stale));
  }
  if (tr.docChanged && now.hidden.size) {
    const show: string[] = [];
    for (const [id, cover] of now.hidden) {
      const was = before.blocks.get(id);
      if (meta?.keep?.has(id)) continue;
      if (!before.hidden.has(id)) {
        if (was || (!remote && before.blocks.has(cover))) show.push(id);
      } else if (undo && was && !was.node.firstChild!.eq(now.blocks.get(id)!.node.firstChild!)) show.push(id);
    }
    // Undo can also remove a block nobody can see. Open the section it was in.
    if (undo) for (const [id, cover] of before.hidden) {
      if (!now.blocks.has(id) && now.sections.has(cover)) {
        show.push(cover);
        now = layout(tr.doc, without(now.folded, [cover]));
      }
    }
    now = opened(tr.doc, now, show);
  }
  // Loading a page or a collaborator's edit can leave an unused selection anywhere.
  if (now.hidden.size && !remote && (tr.selectionSet || !tr.getMeta("appendedTransaction"))) {
    const { $anchor, $head, empty } = tr.selection;
    const anchor = blockAt($anchor), head = blockAt($head);
    // A range that starts or ends on screen may cross a folded section.
    if (head && anchor && now.hidden.has(head) && (empty || now.hidden.has(anchor))) now = opened(tr.doc, now, [head, anchor]);
  }
  return now;
}

/** Finish an edit next to a folded section (see the rules at the top). */
function complete(transactions: readonly Transaction[], old: EditorState, state: EditorState) {
  if (!transactions.some(tr => tr.docChanged) || transactions.some(tr => tr.getMeta("y-sync$") || tr.getMeta(foldKey)?.keep)) return null;
  const before = foldKey.getState(old)!;
  if (!before.hidden.size) return null;
  const tr = state.tr;
  let now = foldKey.getState(state)!;
  for (const id of new Set(before.hidden.values())) {
    const section = before.sections.get(id);
    const heading = now.blocks.get(id);
    if (!section?.length || !heading || !now.sections.has(id)) continue;
    const mine = new Set(section);
    const $at = tr.doc.resolve(heading.pos);
    const group = $at.parent;
    let i = $at.index() + 1;
    const from = heading.pos + heading.node.nodeSize;
    let to = from;
    let takesOver = false;
    for (; i < group.childCount && !mine.has(group.child(i).attrs.id); i++) {
      const rank = rankOf(group.child(i));
      if (rank && rank <= levelOf(heading.node)!) takesOver = true;
      to += group.child(i).nodeSize;
    }
    if (!takesOver || i === group.childCount) continue;
    let end = to;
    for (; i < group.childCount && mine.has(group.child(i).attrs.id); i++) end += group.child(i).nodeSize;
    const { from: selFrom, to: selTo, anchor, head } = tr.selection;
    const text = tr.selection instanceof TextSelection;
    const moved = tr.doc.slice(from, to);
    tr.insert(end, moved.content).delete(from, to);
    if (text && selFrom >= from && selTo <= to) tr.setSelection(TextSelection.create(tr.doc, anchor + end - to, head + end - to));
    now = layout(tr.doc, now.folded);
  }
  if (transactions.some(t => t.getMeta("uiEvent") === "drop") && !tr.selection.empty) {
    // Dropped blocks stay selected. Typing must not replace a section nobody can see.
    const cover = [tr.selection.$head, tr.selection.$anchor].map(p => now.hidden.get(blockAt(p) ?? "")).find(Boolean);
    if (cover) tr.setSelection(caretIn(tr.doc, now, cover));
  }
  return tr.docChanged || tr.selectionSet ? tr.setMeta(foldKey, { keep: before.hidden } satisfies Meta) : null;
}

/**
 * Moving the caret down or forward past the last thing on screen would land in a folded section
 * (the last heading's, say) and open it. Stop where the visible page ends instead, as at the end of
 * any page: the caret goes to the end of the block it is in.
 */
function stayOnScreen(view: EditorView, e: KeyboardEvent): boolean {
  if (e.shiftKey || e.altKey || !["ArrowDown", "ArrowRight", "ArrowLeft", "End"].includes(e.key)) return false;
  const now = foldKey.getState(view.state);
  const { selection } = view.state;
  if (!now?.hidden.size || !selection.empty) return false;
  // The last block on screen, and whether anything folded comes after it.
  let last: string | undefined;
  let hiddenAfter = false;
  for (const id of now.blocks.keys()) {
    if (now.hidden.has(id)) hiddenAfter = !!last;
    else (last = id), (hiddenAfter = false);
  }
  if (!last || !hiddenAfter) return false;
  const target = now.blocks.get(last)!;
  if (!target.node.firstChild?.isTextblock) return false;
  const end = target.pos + target.node.firstChild.nodeSize;
  const go = () => {
    if (selection.head !== end) view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, end)).scrollIntoView());
    return true;
  };
  // To the end of the page: Cmd+Down on a Mac, Ctrl+End elsewhere.
  if ((e.key === "ArrowDown" && e.metaKey && !e.ctrlKey) || (e.key === "End" && e.ctrlKey && !e.metaKey)) return go();
  if (e.metaKey || e.ctrlKey || blockAt(selection.$head) !== last) return false;
  if (e.key === "ArrowDown") return view.endOfTextblock("down") ? go() : false;
  if (e.key === "End") return false;
  // The arrow that moves forward in this block's text direction, at its end.
  const el = view.nodeDOM(target.pos) as HTMLElement | null;
  const rtl = !!el && getComputedStyle(el.querySelector(".bn-inline-content") ?? el).direction === "rtl";
  return e.key === (rtl ? "ArrowLeft" : "ArrowRight") && selection.head === end;
}

function caretIn(doc: Node, now: Layout, id: string) {
  const { node, pos } = now.blocks.get(id)!;
  return TextSelection.create(doc, pos + node.firstChild!.nodeSize);
}

function setFolded(view: EditorView, folded: ReadonlySet<string>) {
  const tr = view.state.tr.setMeta(foldKey, { folded } satisfies Meta).setMeta("addToHistory", false);
  const now = layout(tr.doc, folded);
  const { $anchor, $head } = tr.selection;
  const cover = now.hidden.get(blockAt($head) ?? "") ?? now.hidden.get(blockAt($anchor) ?? "");
  if (cover) tr.setSelection(caretIn(tr.doc, now, cover));
  view.dispatch(tr);
}

const stored = (pageId: string) => `lit:folded:${pageId}`;
function load(pageId: string): Set<string> {
  try {
    const ids = JSON.parse(localStorage.getItem(stored(pageId)) ?? "[]");
    return new Set(Array.isArray(ids) ? ids.filter(id => typeof id === "string") : []);
  } catch {
    return new Set();
  }
}
function save(pageId: string, folded: ReadonlySet<string>) {
  try {
    if (folded.size) localStorage.setItem(stored(pageId), JSON.stringify([...folded]));
    else localStorage.removeItem(stored(pageId));
  } catch {
    /* Private windows and full storage: folds last until the page closes. */
  }
}

export const HeadingFoldsExtension = createExtension(({ options }: { editor: Editor; options: { pageId: string } }) => ({
  key: "litHeadingFolds",
  prosemirrorPlugins: [
    new Plugin<Layout>({
      key: foldKey,
      state: { init: (_config, state) => layout(state.doc, load(options.pageId)), apply },
      appendTransaction: complete,
      props: { decorations: state => foldKey.getState(state)!.decorations, handleKeyDown: stayOnScreen },
      view(view) {
        const onReveal = (e: Event) => {
          const block = (e.target as Element).closest<HTMLElement>('[data-node-type="blockContainer"]');
          if (block?.dataset.id) reveal(view, block.dataset.id);
          for (let at = block?.parentElement; at && at !== view.dom; at = at.parentElement) {
            if (at.matches(".bn-block")) at.querySelector<HTMLButtonElement>(':scope > .bn-toggle-frame > .bn-toggle-button[aria-expanded="false"]')?.click();
          }
        };
        view.dom.addEventListener(REVEAL_BLOCK, onReveal);
        return {
          update(_view, old) {
            const { folded } = foldKey.getState(view.state)!;
            if (folded !== foldKey.getState(old)?.folded) save(options.pageId, folded);
          },
          destroy: () => view.dom.removeEventListener(REVEAL_BLOCK, onReveal),
        };
      },
    }),
  ],
}) as any);

function reveal(view: EditorView, id: string): string[] {
  const now = foldKey.getState(view.state);
  if (!now?.hidden.has(id)) return [];
  const next = opened(view.state.doc, now, [id]).folded;
  setFolded(view, next);
  return [...now.folded].filter(f => !next.has(f));
}

/** Open the folded sections and closed toggles around a block. */
export function revealBlock(el: Element) {
  el.dispatchEvent(new CustomEvent(REVEAL_BLOCK, { bubbles: true }));
}

/** What the rest of the editor needs to know and do about folds. */
export function headingFolds(editor: Editor) {
  const view = () => editor.prosemirrorView;
  const now = () => foldKey.getState(editor.prosemirrorState);
  return {
    isHidden: (id: string) => !!now()?.hidden.has(id),
    /** The visible heading that hides a block. */
    cover: (id: string) => now()?.hidden.get(id),
    canFold: (id: string) => !!now()?.foldable.has(id),
    /** Folded, with something hidden under it. */
    isFolded: (id: string) => !!now()?.folded.has(id) && !!now()?.foldable.has(id),
    /** Add the hidden section after each folded heading, in document order. */
    withSections(ids: string[]) {
      const state = now();
      if (!state?.hidden.size) return ids;
      const out = new Set<string>();
      for (const id of ids) {
        out.add(id);
        if (state.folded.has(id)) for (const block of state.sections.get(id) ?? []) out.add(block);
      }
      return [...out];
    },
    /** The closest heading before a block, in the same list of blocks, whose section holds it. */
    headingOver(id: string): string | undefined {
      let nearest: string | undefined;
      // Headings are in document order: the last match is the innermost.
      for (const [heading, section] of now()?.sections ?? []) if (section.includes(id)) nearest = heading;
      return nearest;
    },
    /** Folds only what is nested under it: not a heading. */
    isNested: (id: string) => !!now()?.nested.has(id),
    fold: (ids: string[]) => setFolded(view(), adding(now()!.folded, ids)),
    unfold: (ids: string[]) => setFolded(view(), without(now()!.folded, ids)),
    /** Is a heading folded? Folded lists don't count. */
    anyFolded() {
      const { foldable, folded, nested } = now()!;
      return [...foldable].some(id => folded.has(id) && !nested.has(id));
    },
    /** Fold or unfold every heading. Folded lists stay as they are. */
    setAll(fold: boolean) {
      const { foldable, folded, nested } = now()!;
      const lists = [...folded].filter(id => nested.has(id));
      const headings = fold ? [...foldable].filter(id => !nested.has(id)) : [];
      const next = new Set([...lists, ...headings]);
      if (next.size !== folded.size || [...next].some(id => !folded.has(id))) setFolded(view(), next);
    },
    /** Returns a function that folds again what an edit opened, unless that hides something new. */
    remember() {
      const was = now();
      return () => {
        const { doc } = editor.prosemirrorState;
        for (const id of was?.folded ?? []) {
          const state = now()!;
          if (state.folded.has(id) || !state.foldable.has(id)) continue;
          const next = layout(doc, adding(state.folded, [id]));
          if ([...next.hidden.keys()].every(b => was!.hidden.has(b) || state.hidden.has(b))) setFolded(view(), next.folded);
        }
      };
    },
    /** Where a run of neighboring blocks starts and ends in the document. */
    range(ids: string[]) {
      const { blocks } = now()!;
      const last = blocks.get(ids[ids.length - 1])!;
      return { from: blocks.get(ids[0])!.pos, to: last.pos + last.node.nodeSize };
    },
    /** Open whatever hides this position in the document. */
    revealAt(pos: number) {
      const id = blockAt(editor.prosemirrorState.doc.resolve(pos));
      if (id) reveal(view(), id);
    },
    /** Open whatever hides a block. Returns the headings it unfolded. */
    reveal: (id: string) => reveal(view(), id),
  };
}
