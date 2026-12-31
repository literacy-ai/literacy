import type { BlockNoteEditor } from "@blocknote/core";
import { TextSelection } from "prosemirror-state";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { editorKeys } from "../../lib/editorKeys";
import { headingFolds } from "../../lib/headingFolds";
import { bindGlobalShortcuts, hintOf, isComposing, pageFindKey, pageReplaceKey } from "../../lib/shortcuts";
import { I } from "../Icons";
import { toast } from "../Toast";
import "./pageFind.css";

type Editor = BlockNoteEditor<any, any, any>;
type Match = { range: Range; block: HTMLElement };
const editors = new WeakMap<Element, Editor>();

// Only hand the caret to the live editor containing the match. A page
// and its preview can show the same document in different editors.
export function useFindEditor(editor: Editor, synced: boolean) {
  useEffect(() => {
    if (!synced) return;
    const root = editor.prosemirrorView.dom;
    editors.set(root, editor);
    return () => { editors.delete(root); };
  }, [editor, synced]);
}

export function flashBlock(block: HTMLElement) {
  block.classList.remove("lit-block-flash");
  void block.offsetWidth;
  block.classList.add("lit-block-flash");
  setTimeout(() => block.classList.remove("lit-block-flash"), 2000);
}

const blockId = (el: HTMLElement) => el.closest<HTMLElement>('[data-node-type="blockContainer"]')?.dataset.id;

/** Hidden only by folded headings, so unfolding them shows it. A closed toggle stays closed. */
function folded(el: HTMLElement) {
  if (!el.closest(".lit-folded")) return false;
  for (let at = el.closest(".bn-block")?.parentElement?.closest(".bn-block"); at; at = at.parentElement?.closest(".bn-block")) {
    if (at.querySelector(':scope > .bn-toggle-frame > .bn-toggle-button[aria-expanded="false"]')) return false;
  }
  return true;
}

export type FindOptions = { matchCase: boolean; wholeWord: boolean };
const OPTIONS_KEY = "lit:find-options";
function savedOptions(): FindOptions {
  try {
    const o = JSON.parse(localStorage.getItem(OPTIONS_KEY) ?? "{}");
    return { matchCase: o.matchCase === true, wholeWord: o.wholeWord === true };
  } catch {
    return { matchCase: false, wholeWord: false };
  }
}

// A word character in any script, including Hebrew and Arabic marks.
const WORD = "[\\p{L}\\p{M}\\p{N}_]";
export function findPattern(query: string, { matchCase, wholeWord }: FindOptions) {
  const text = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(wholeWord ? `(?<!${WORD})${text}(?!${WORD})` : text, matchCase ? "gu" : "giu");
}

// Search rendered content in document order. Join runs in a paragraph
// (including bold text and links), never across blocks, cells or controls.
function findMatches(scope: HTMLElement, pattern: RegExp) {
  const hits: Match[] = [];
  let group: HTMLElement | null = null;
  let text = "";
  const runs: { node: Text; start: number }[] = [];
  function flush() {
    if (!group || !text) return;
    let i = 0;
    for (const match of text.matchAll(pattern)) {
      const end = match.index + match[0].length;
      while (runs[i + 1]?.start <= match.index) i++;
      const range = new Range();
      range.setStart(runs[i].node, match.index - runs[i].start);
      while (runs[i + 1]?.start < end) i++;
      range.setEnd(runs[i].node, end - runs[i].start);
      if (range.getClientRects().length || folded(group)) hits.push({ range, block: group });
    }
    runs.length = 0;
    text = "";
  }
  const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT, {
    acceptNode(node) {
      if (!(node instanceof Element)) return NodeFilter.FILTER_ACCEPT;
      if (node.matches('svg, textarea, [hidden], [aria-hidden="true"]:not(.lit-find-title), .lit-outline, .lit-popover, [class*="collaboration-cursor"]')) return NodeFilter.FILTER_REJECT;
      return node.tagName === "BR" ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
    },
  });
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const parent = node instanceof Text && node.parentElement;
    const part = parent && (parent.closest(".lit-db")
      ? parent.closest<HTMLElement>(".lit-db-td, .lit-db-card-title, .lit-db-card-prop, .lit-db-listrow-title, .lit-db-listrow-prop, .lit-db-cal-item-title, [data-row]")
      : parent.closest<HTMLElement>(".lit-find-title, .bn-inline-content, .lit-db-rowprop-name, .lit-db-rowprop-value, .bn-block-content"));
    if (part !== group) {
      flush();
      group = part || null;
    }
    if (!group || !(node instanceof Text) || !node.length) continue;
    runs.push({ node, start: text.length });
    text += node.data;
  }
  flush();
  return hits;
}

export function PageFind({ container }: { container: React.RefObject<HTMLDivElement | null> }) {
  const [scope, setScope] = useState<HTMLElement | null>(null);
  // Each request to show Replace (the shortcut or command), also while the bar is open.
  const [replace, setReplace] = useState({ open: false, count: 0 });
  const input = useRef<HTMLInputElement>(null);
  const previous = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (!CSS.highlights) return;
    const show = (withReplace: boolean) => {
      const root = container.current;
      if (!root || (document.querySelector(".lit-db-peek:not(.lit-db-peek-closing)") !== root.closest(".lit-db-peek"))) return false;
      if (input.current) {
        if (withReplace) setReplace(r => ({ open: true, count: r.count + 1 }));
        else input.current.select();
        return;
      }
      if (document.querySelector('.lit-modal-backdrop, .lit-popover, [role="dialog"]:not(.lit-db-peek)')) return;
      const scroller = root.matches(".lit-scroller") ? root : root.querySelector<HTMLElement>(".lit-db-peek-scroll");
      if (!scroller) return;
      previous.current = document.activeElement as HTMLElement;
      setReplace(r => ({ open: withReplace, count: r.count + 1 }));
      setScope(scroller);
    };
    const find = () => show(false);
    const replace = () => show(true);
    const unbind = bindGlobalShortcuts([{ combo: pageFindKey, run: find }, { combo: pageReplaceKey, run: replace }]);
    document.addEventListener("literacy:find-page", find);
    document.addEventListener("literacy:replace-page", replace);
    return () => {
      unbind();
      document.removeEventListener("literacy:find-page", find);
      document.removeEventListener("literacy:replace-page", replace);
    };
  }, [container]);
  return scope && <FindBar scope={scope} input={input} replaceRequest={replace} close={restore => {
    setScope(null);
    if (restore) previous.current?.focus({ preventScroll: true });
  }} />;
}

/** Where a match can be replaced: this page's title or its text. Not databases, mentions or other editors. */
type Target = { kind: "title"; start: number; end: number } | { kind: "text"; editor: Editor; from: number; to: number };

function targetOf(hit: Match, title: HTMLTextAreaElement | null): Target | null {
  const { block, range } = hit;
  const text = range.toString();
  if (block.classList.contains("lit-find-title")) {
    if (!title || title.readOnly || title.disabled || range.startContainer !== range.endContainer) return null;
    const { startOffset: start, endOffset: end } = range;
    return title.value.slice(start, end) === text ? { kind: "title", start, end } : null;
  }
  if (!block.classList.contains("bn-inline-content") || block.closest(".lit-db")) return null;
  const root = block.closest(".bn-editor");
  const editor = root && editors.get(root);
  if (!editor?.isEditable) return null;
  try {
    const view = editor.prosemirrorView;
    const from = view.posAtDOM(range.startContainer, range.startOffset);
    const to = view.posAtDOM(range.endContainer, range.endOffset);
    const doc = view.state.doc;
    // Only plain text in one paragraph: a mention or other inline node in the match is not text to rewrite.
    if (from < 0 || to <= from || !doc.resolve(from).sameParent(doc.resolve(to)) || doc.textBetween(from, to) !== text) return null;
    return { kind: "text", editor, from, to };
  } catch {
    return null;
  }
}

/** Set the title the way typing does, so the page saves it and the sidebar follows. */
function setTitle(title: HTMLTextAreaElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(title, value);
  title.dispatchEvent(new Event("input", { bubbles: true }));
}

/** Replace the given matches: one change per editor (one undo), from the end so positions hold. */
function replaceTargets(targets: Target[], replacement: string, title: HTMLTextAreaElement | null) {
  const byEditor = new Map<Editor, { from: number; to: number }[]>();
  const inTitle: { start: number; end: number }[] = [];
  for (const t of targets) {
    if (t.kind === "title") inTitle.push(t);
    else byEditor.set(t.editor, [...(byEditor.get(t.editor) ?? []), t]);
  }
  for (const [editor, ranges] of byEditor) {
    const view = editor.prosemirrorView;
    const tr = view.state.tr;
    for (const { from, to } of ranges.sort((a, b) => b.from - a.from)) tr.insertText(replacement, from, to);
    view.dispatch(tr);
  }
  if (title && inTitle.length) {
    let value = title.value;
    for (const { start, end } of inTitle.sort((a, b) => b.start - a.start)) value = value.slice(0, start) + replacement + value.slice(end);
    setTitle(title, value.replace(/\n/g, ""));
  }
}

const plural = (n: number) => `${n} ${n === 1 ? "match" : "matches"}`;

function FindBar({ scope, input, replaceRequest, close }: {
  scope: HTMLElement; input: React.RefObject<HTMLInputElement | null>;
  replaceRequest: { open: boolean; count: number }; close: (restore: boolean) => void;
}) {
  const bar = useRef<HTMLDivElement>(null);
  const replaceInput = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [replacement, setReplacement] = useState("");
  const [options, setOptions] = useState(savedOptions);
  const [replacing, setReplacing] = useState(replaceRequest.open);
  // After a replacement the matches are found again: which one to show next.
  const resume = useRef<number | null>(null);
  const [hits, setHits] = useState<Match[]>([]);
  const [index, setIndex] = useState(0);
  const current = hits[index];
  // Sections opened to show the current match. They fold again when Find moves on.
  const peeked = useRef<{ editor: Editor; block: string; headings: string[] } | null>(null);
  // CSS highlights cannot paint inside a textarea. Mirror the title only
  // during Find, leaving the real field in charge of wrapping and layout.
  const title = scope.querySelector<HTMLTextAreaElement>("textarea.lit-title, textarea.lit-db-peek-title");
  useLayoutEffect(() => {
    if (!title) return;
    const mirror = document.createElement("div");
    mirror.className = title.className + " lit-find-title";
    mirror.dir = "auto";
    mirror.setAttribute("aria-hidden", "true");
    const box = bar.current!;
    const toolbar = box.closest(".lit-topbar");
    const actions = toolbar?.querySelector(".lit-topbar-right");
    const sync = () => {
      // The title and editor share a text edge. Measure it so a sidebar,
      // comments or a classic scrollbar can change the space on either side.
      if (toolbar && actions) {
        const edge = title.getBoundingClientRect().right - parseFloat(getComputedStyle(title).paddingRight);
        const gap = actions.getBoundingClientRect().left - edge - parseFloat(getComputedStyle(toolbar).columnGap);
        box.style.setProperty("--lit-find-gap", gap + "px");
      }
      mirror.style.width = title.offsetWidth + "px";
      if (mirror.textContent !== title.value) mirror.textContent = title.value;
    };
    sync();
    title.before(mirror);
    // Replace sets the title's value, which the observers below don't see.
    title.addEventListener("input", sync);
    const resize = new ResizeObserver(sync);
    resize.observe(title);
    if (actions) {
      resize.observe(scope);
      resize.observe(actions);
    }
    const observer = new MutationObserver(sync);
    observer.observe(title, { childList: true, subtree: true, characterData: true });
    return () => { observer.disconnect(); resize.disconnect(); title.removeEventListener("input", sync); mirror.remove(); };
  }, [title]);
  useLayoutEffect(() => {
    if (!query) { setHits([]); return; }
    const pattern = findPattern(query, options);
    const refresh = () => {
      const next = findMatches(scope, pattern);
      setHits(next);
      const after = resume.current;
      resume.current = null;
      setIndex(i => after !== null && next.length ? after % next.length : Math.min(i, Math.max(0, next.length - 1)));
    };
    refresh();
    let frame = 0;
    const observer = new MutationObserver(() => {
      if (!frame) frame = requestAnimationFrame(() => { frame = 0; refresh(); });
    });
    observer.observe(scope, { childList: true, subtree: true, characterData: true, attributeFilter: ["hidden", "aria-hidden"] });
    return () => { observer.disconnect(); cancelAnimationFrame(frame); };
  }, [scope, query, options, title]);
  useLayoutEffect(() => {
    const all = new Highlight();
    for (const hit of hits) all.add(hit.range);
    CSS.highlights.set("lit-find", all);
    return () => { CSS.highlights.delete("lit-find"); };
  }, [hits]);
  useLayoutEffect(() => {
    const id = current && blockId(current.block);
    if (peeked.current && peeked.current.block !== id) {
      headingFolds(peeked.current.editor).fold(peeked.current.headings);
      peeked.current = null;
    }
    if (!current) return;
    const root = current.block.closest(".bn-editor");
    const editor = root && editors.get(root);
    if (editor && id && !peeked.current) {
      const headings = headingFolds(editor).reveal(id);
      if (headings.length) peeked.current = { editor, block: id, headings };
    }
    CSS.highlights.set("lit-current", new Highlight(current.range));
    const bounds = scope.getBoundingClientRect();
    const rect = current.range.getBoundingClientRect();
    if (rect.top < bounds.top || rect.bottom > bounds.bottom) {
      scope.scrollTop += rect.top - bounds.top - bounds.height / 2;
    }
    if (current.block.closest(".lit-db")) current.block.scrollIntoView({ block: "nearest", inline: "nearest" });
    return () => { CSS.highlights.delete("lit-current"); };
  }, [scope, current]);

  function finish() {
    if (!current || !scope.contains(current.range.endContainer)) return close(true);
    const { block, range } = current;
    close(false);
    if (title && block.classList.contains("lit-find-title")) {
      title.focus({ preventScroll: true });
      title.setSelectionRange(range.endOffset, range.endOffset);
      return;
    }
    const root = block.closest(".bn-editor");
    const editor = root && editors.get(root);
    if (editor?.isEditable && block.classList.contains("bn-inline-content")) {
      const view = editor.prosemirrorView;
      const end = view.posAtDOM(range.endContainer, range.endOffset, -1);
      if (end >= 0 && view.state.doc.resolve(end).parent.inlineContent) {
        editorKeys(editor)?.clearSelection();
        view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, end)).scrollIntoView());
        view.focus();
      }
    }
    flashBlock(block.closest<HTMLElement>("[data-row], .bn-block") ?? block);
  }
  function step(delta: number) {
    if (hits.length) setIndex(i => (i + delta + hits.length) % hits.length);
    input.current?.focus();
  }

  // Replace needs something this person can edit: the title or the page's text.
  const canReplace = (!!title && !title.readOnly && !title.disabled)
    || [...scope.querySelectorAll(".bn-editor")].some(root => !root.closest(".lit-db") && editors.get(root)?.isEditable);
  const showReplace = replacing && canReplace;
  const currentTarget = current && showReplace ? targetOf(current, title) : null;

  useEffect(() => {
    if (!replaceRequest.open) return;
    setReplacing(true);
    // With something to find already, go straight to what replaces it.
    requestAnimationFrame(() => (query && canReplace ? replaceInput.current : input.current)?.select());
  }, [replaceRequest.count]);

  function toggleOption(name: keyof FindOptions) {
    const next = { ...options, [name]: !options[name] };
    setOptions(next);
    localStorage.setItem(OPTIONS_KEY, JSON.stringify(next));
  }
  function replaceOne() {
    if (!current) return;
    const target = targetOf(current, title);
    if (!target) return step(1);
    // Matches the replacement adds are skipped, so Replace keeps moving forward.
    resume.current = index + [...replacement.matchAll(findPattern(query, options))].length;
    if (current.range.toString() === replacement) {
      resume.current = null;
      return step(1);
    }
    replaceTargets([target], replacement, title);
  }
  function replaceAll() {
    const targets = hits.map(hit => targetOf(hit, title));
    const done = targets.filter((t): t is Target => !!t);
    if (!done.length) return toast(hits.length ? "These matches can’t be replaced here." : "No matches to replace");
    resume.current = 0;
    replaceTargets(done, replacement, title);
    const skipped = hits.filter((_, i) => !targets[i]);
    if (!skipped.length) toast(`Replaced ${plural(done.length)}`);
    else toast(`Replaced ${done.length} of ${plural(hits.length)}. ${skipped.every(h => h.block.closest(".lit-db")) ? "Text in databases stays as it is." : "The rest are in databases or mentions."}`);
  }
  return <div ref={bar} className={"lit-popover lit-page-find" + (showReplace ? " lit-find-replacing" : "")} role="search"
    onMouseDown={e => { if ((e.target as Element).closest("button")) e.preventDefault(); }}
    onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) close(false); }}
    onKeyDown={e => {
      if (isComposing(e.nativeEvent)) return;
      if (e.key === "Escape") finish();
      else if (e.key === "Enter" && e.target === input.current) step(e.shiftKey ? -1 : 1);
      // VS Code's keys: Enter replaces this match, Cmd+Enter (Ctrl+Enter) replaces them all.
      else if (e.key === "Enter" && e.target === replaceInput.current) (e.metaKey || e.ctrlKey ? replaceAll : replaceOne)();
      else return;
      e.preventDefault();
      e.stopPropagation();
    }}>
    {canReplace && <button className="lit-find-toggle" aria-label="Toggle replace" aria-expanded={showReplace}
      title={showReplace ? "Hide replace" : `Replace (${hintOf(pageReplaceKey)})`}
      onClick={() => {
        setReplacing(!showReplace);
        (showReplace ? input.current : null)?.focus();
        if (!showReplace) requestAnimationFrame(() => replaceInput.current?.focus());
      }}>
      <I.Chevron size={14} style={showReplace ? { transform: "rotate(90deg)" } : undefined} />
    </button>}
    <div className="lit-find-rows">
      <div className="lit-find-row">
        <input ref={input} autoFocus dir="auto" aria-label="Find on page" placeholder="Find on page"
          autoComplete="off" spellCheck={false} value={query} onChange={e => { setQuery(e.target.value); setIndex(0); }} />
        {/* Beside the text it counts, so the options stay next to the arrows. */}
        <span role="status">{query && (hits.length ? `${index + 1} of ${hits.length}` : "No results")}</span>
        <button className="lit-find-option" aria-label="Match case" title="Match case" aria-pressed={options.matchCase}
          onClick={() => toggleOption("matchCase")}><I.MatchCase /></button>
        <button className="lit-find-option" aria-label="Match whole word" title="Match whole word" aria-pressed={options.wholeWord}
          onClick={() => toggleOption("wholeWord")}><I.WholeWord /></button>
        <button disabled={!hits.length} aria-label="Previous match" title={`Previous match (${hintOf("Shift+Enter")})`} onClick={() => step(-1)}><I.ChevronDown style={{ transform: "rotate(180deg)" }} /></button>
        <button disabled={!hits.length} aria-label="Next match" title={`Next match (${hintOf("Enter")})`} onClick={() => step(1)}><I.ChevronDown /></button>
        <button aria-label="Close find" title="Close (Esc)" onClick={finish}><I.Close /></button>
      </div>
      {showReplace && <div className="lit-find-row">
        <input ref={replaceInput} dir="auto" aria-label="Replace with" placeholder="Replace with"
          autoComplete="off" spellCheck={false} value={replacement} onChange={e => setReplacement(e.target.value)} />
        <button className="lit-find-text-btn" disabled={!currentTarget}
          title={current && !currentTarget ? "This match is in a database or a mention, so it can’t be replaced here" : `Replace (${hintOf("Enter")})`}
          onClick={replaceOne}>Replace</button>
        <button className="lit-find-text-btn" disabled={!hits.length} title={`Replace all (${hintOf("Mod+Enter")})`}
          onClick={replaceAll}>Replace all</button>
      </div>}
    </div>
  </div>;
}
