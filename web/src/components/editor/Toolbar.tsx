// Selection toolbar: Text▾, Link, Comment, B I U S, Code, √x, A (color), •••.
// Its menus open at the editor level (EditorUI), so they stay
// open when focus moves into them and the toolbar hides.
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import type { BlockNoteEditor } from "@blocknote/core";
import {
  BasicTextStyleButton,
  FileCaptionButton,
  FileDeleteButton,
  FileDownloadButton,
  FileRenameButton,
  FileReplaceButton,
  FormattingToolbar,
  TableCellMergeButton,
  useBlockNoteEditor,
  useComponentsContext,
  useEditorState,
  useExtension,
  useUIMode,
} from "@blocknote/react";
import { TextSelection } from "prosemirror-state";
import { FormattingToolbarExtension, getDefaultSlashMenuItems, SuggestionMenu, TableHandlesExtension } from "@blocknote/core/extensions";
import { I } from "../Icons";
import { isPhone } from "../../lib/phone";
import { editorKeys, selectedAtom } from "../../lib/editorKeys";
import { cellAlignment } from "../../lib/tableCells";
import { keysOf } from "../../lib/commands";
import { linkStyles } from "../../../../shared/linkStyles";
import { useMenuKeys } from "../menuKeys";
import { MenuDivider, MenuItem, Popover } from "../Popover";
import { toast } from "../Toast";
import { blockAttachment, downloadFile } from "./attachments";
import { BI, blockTypeOf } from "./blockTypes";
import { hintOf as hint, matches } from "../../lib/shortcuts";
import "./selectionMenu.css";

type Editor = BlockNoteEditor<any, any, any>;

export type ToolbarUI = {
  crop: (id: string) => void;
  open: (kind: "blockType" | "color" | "link" | "inlineEquation" | "imageAlign" | "cellAlign", anchor: DOMRect) => void;
};
export const ToolbarContext = createContext<ToolbarUI | null>(null);
const SelectionMore = createContext<(anchor: DOMRect) => void>(() => {});

// BlockNote hides the toolbar for selections whose textBetween() is empty.
// A date, mention or equation is a real inline selection even without text.
export function useInlineToolbar() {
  const editor = useBlockNoteEditor();
  useEffect(() => {
    const show = () => {
      const { selection: s } = editor.prosemirrorState;
      if (s instanceof TextSelection && !s.empty && s.$from.sameParent(s.$to) && editor.isFocused() &&
          s.$from.nodeAfter?.isAtom && !s.$from.nodeAfter.isText) {
        editor.getExtension(FormattingToolbarExtension)?.store.setState(true);
      }
    };
    const stop = editor.onSelectionChange(show);
    const stopChange = editor.onChange(show);
    const stopFocus = editor.onFocusChange(show);
    const dom = editor.prosemirrorView.dom;
    dom.addEventListener("pointerup", show);
    return () => {
      stop();
      stopChange();
      stopFocus();
      dom.removeEventListener("pointerup", show);
    };
  }, [editor]);
}

function selectionInfo(editor: Editor) {
  const blocks = editor.getSelection()?.blocks ?? [editor.getTextCursorPosition().block];
  const text = blocks.every(b => Array.isArray(b.content));
  const type = text && blocks.length ? blockTypeOf(blocks[0]) : undefined;
  const label = type && blocks.every(b => blockTypeOf(b)?.key === type.key) ? type.label : blocks.length > 1 ? "Mixed" : "Text";
  const file = blocks.length === 1 ? blockAttachment(blocks[0]) : null;
  const image = blocks.length === 1 && blocks[0].type === "image";
  const video = blocks.length === 1 && blocks[0].type === "video";
  const table = blocks.length === 1 && blocks[0].type === "table" ? blocks[0] : null;
  const cellSelection = table ? editor.getExtension(TableHandlesExtension)?.getCellSelection() : undefined;
  const tableContent = table?.content as any;
  const cellAlignments: string[] = cellSelection?.cells.map(({ row, col }) => cellAlignment(tableContent?.rows?.[row]?.cells?.[col])) ?? [];
  const cell = cellAlignments.length > 0;
  const cellAlignmentValue = cell && cellAlignments.every((a) => a === cellAlignments[0]) ? cellAlignments[0] : "left";
  return {
    text, label, caret: editor.prosemirrorState.selection.empty, table: blocks.some(b => b.type === "table"),
    cell, cellAlignment: cellAlignmentValue,
    image, imageId: image && file ? blocks[0].id : null,
    // Images, videos and table cells can be aligned.
    alignable: (image || video) && !!file,
    alignment: image || video ? blocks[0].props.textAlignment : undefined,
    download: file && new URL(file.href).origin === location.origin ? file : null,
    original: image && file?.canOpen ? file.href : null,
    hasAtom: selectedAtom(editor.prosemirrorState),
    link: !!editor.getSelectedLinkUrl(),
    nest: editor.canNestBlock(),
    unnest: editor.canUnnestBlock(),
  };
}

/** Undo and Redo for the page, like the keys (lib/historyKeys.ts routes them). Android has no system undo. */
function runHistory(editor: Editor, direction: "undo" | "redo") {
  editor.prosemirrorView.dom.dispatchEvent(new Event(`literacy:${direction}`, { bubbles: true }));
}

// A keyboard can shrink the visible viewport without resizing the page. Scroll
// only the active editor's own pane on typing, taps and keyboard resize. Leave
// swiping through a long page, native selection handles and pinch zoom alone.
function useKeyboardCaret(editor: Editor, mobile: boolean) {
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!mobile || !viewport) return;
    const view = editor.prosemirrorView;
    const pane = view.dom.closest<HTMLElement>(".lit-scroller, .lit-db-peek-scroll");
    if (!pane) return;
    let frame = 0;
    const reveal = () => {
      frame = 0;
      if (view.isDestroyed || !view.hasFocus() || viewport.scale !== 1) return;
      const { selection } = view.state;
      if (!selection.empty || !(selection instanceof TextSelection)) return;
      const caret = view.coordsAtPos(selection.head);
      const bounds = pane.getBoundingClientRect();
      const top = Math.max(bounds.top, viewport.offsetTop) + 10;
      const bottom = Math.min(bounds.bottom, viewport.offsetTop + viewport.height - 48) - 12;
      if (caret.bottom > bottom) pane.scrollTop += caret.bottom - bottom;
      else if (caret.top < top) pane.scrollTop -= top - caret.top;
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(reveal);
    };
    schedule();
    const off = editor.onSelectionChange(schedule);
    // A local change can push the caret's line down too (Turn into a heading from a sheet that
    // left the focus in the text). Collaborators' changes don't move the page.
    const offChange = editor.onChange(schedule, false);
    view.dom.addEventListener("input", schedule);
    viewport.addEventListener("resize", schedule);
    return () => {
      cancelAnimationFrame(frame);
      off();
      offChange();
      view.dom.removeEventListener("input", schedule);
      viewport.removeEventListener("resize", schedule);
    };
  }, [editor, mobile]);
}

/** BlockNote's own comment button has no room for its shortcut. */
function CommentButton() {
  const editor = useBlockNoteEditor<any, any, any>();
  const Components = useComponentsContext()!;
  const { store } = useExtension(FormattingToolbarExtension);
  const empty = useEditorState({ editor, selector: ({ editor }) => editor.prosemirrorState.selection.empty });
  const comments = editor.getExtension("comments") as { startPendingComment(): void } | undefined;
  if (!comments || empty) return null;
  return (
    <Components.FormattingToolbar.Button
      className="bn-toolbar-button"
      mainTooltip="Add comment"
      // The keys belong to people who can edit. Others can only use the button.
      secondaryTooltip={editor.isEditable ? hint(keysOf("comment")!) : undefined}
      label="Add comment"
      icon={<I.Comment size={16} />}
      onClick={() => {
        comments.startPendingComment();
        store.setState(false);
      }}
    />
  );
}

export function LitFormattingToolbar() {
  const editor = useBlockNoteEditor<any, any, any>();
  const ui = useContext(ToolbarContext)!;
  const more = useContext(SelectionMore);
  const Components = useComponentsContext()!;
  const info = useEditorState({ editor, selector: ({ editor }) => selectionInfo(editor) });
  // BlockNote pins this toolbar above a touch keyboard even without a selection.
  // Expose the same insert and block actions that a mouse can reach in the margin.
  const mobile = useUIMode() === "mobile";
  useKeyboardCaret(editor, mobile);
  const touchCaret = mobile && info.caret && info.text && editor.isEditable;
  const insert = (kind: "image" | "file") => {
    editor.getExtension(SuggestionMenu)?.closeMenu();
    getDefaultSlashMenuItems(editor).find(item => item.key === kind)?.onItemClick();
  };
  // Cmd+K while text is selected opens the link popover (BlockNote's own link button did this).
  useEffect(() => {
    const dom = editor.prosemirrorView?.dom as HTMLElement | undefined;
    if (!dom) return;
    const on = (e: KeyboardEvent) => {
      if (!editor.isEditable || !matches(e, keysOf("link")!) || !editorKeys(editor)?.run("link")) return;
      e.preventDefault();
      e.stopPropagation();
    };
    dom.addEventListener("keydown", on);
    return () => dom.removeEventListener("keydown", on);
  }, [editor]);
  const btn = (e: { currentTarget: EventTarget | null }) => (e.currentTarget as HTMLElement).getBoundingClientRect();
  const textish = info.text || info.table;
  if (textish && !editor.isEditable) return <FormattingToolbar><CommentButton /></FormattingToolbar>;
  return (
    <FormattingToolbar>
      {mobile && editor.isEditable && <>
        <Components.FormattingToolbar.Button
          className="bn-toolbar-button lit-tb-history" mainTooltip="Undo" label="Undo"
          icon={<BI.Undo size={19} />} onClick={() => runHistory(editor, "undo")}
        />
        <Components.FormattingToolbar.Button
          className="bn-toolbar-button lit-tb-history" mainTooltip="Redo" label="Redo"
          icon={<BI.Redo size={19} />} onClick={() => runHistory(editor, "redo")}
        />
      </>}
      {touchCaret && <>
        <Components.FormattingToolbar.Button
          className="bn-toolbar-button" mainTooltip="Insert block" label="Insert block"
          icon={<I.Plus size={18} />}
          onClick={() => editor.getExtension(SuggestionMenu)?.openSuggestionMenu("/")}
        />
        <Components.FormattingToolbar.Button
          className="bn-toolbar-button" mainTooltip="Insert image" label="Insert image"
          icon={<BI.Image size={19} />} onClick={() => insert("image")}
        />
        <Components.FormattingToolbar.Button
          className="bn-toolbar-button" mainTooltip="Insert file" label="Insert file"
          icon={<BI.File size={19} />} onClick={() => insert("file")}
        />
        <Components.FormattingToolbar.Button
          className="bn-toolbar-button lit-tb-indent" mainTooltip="Outdent" label="Outdent"
          icon={<BI.Outdent size={19} />} isDisabled={!info.unnest}
          onClick={() => info.unnest && editorKeys(editor)?.run("outdent")}
        />
        <Components.FormattingToolbar.Button
          className="bn-toolbar-button lit-tb-indent" mainTooltip="Indent" label="Indent"
          icon={<BI.Indent size={19} />} isDisabled={!info.nest}
          onClick={() => info.nest && editorKeys(editor)?.run("indent")}
        />
      </>}
      {info.text && (
        <Components.FormattingToolbar.Button
          className="bn-toolbar-button lit-tb-type"
          mainTooltip="Turn into"
          label="Turn into"
          onClick={(e) => ui.open("blockType", btn(e))}
        >
          <span className="lit-tb-type-label">{info.label}</span>
          <BI.ChevronDown />
        </Components.FormattingToolbar.Button>
      )}
      <TableCellMergeButton />
      <FileCaptionButton />
      {(info.alignable || info.cell) && editor.isEditable && <Components.FormattingToolbar.Button
        className="bn-toolbar-button"
        mainTooltip="Align"
        label="Align"
        icon={<BI.Align size={16} value={info.cell ? info.cellAlignment : info.alignment} />}
        onClick={(e) => ui.open(info.cell ? "cellAlign" : "imageAlign", btn(e))}
      />}
      {info.imageId && editor.isEditable && <>
        <Components.FormattingToolbar.Button
          className="bn-toolbar-button"
          mainTooltip="Crop image"
          label="Crop image"
          icon={<BI.Crop size={16} />}
          onClick={() => ui.crop(info.imageId!)}
        />
      </>}
      <FileReplaceButton />
      <FileRenameButton />
      <FileDeleteButton />
      {/* The stock button opens a tab. Download uploads under their visible filename. */}
      {!info.image && !info.download && <FileDownloadButton />}
      {info.download && (
        <Components.FormattingToolbar.Button
          className="bn-toolbar-button"
          mainTooltip={info.image ? "Download image" : "Download file"}
          label={info.image ? "Download image" : "Download file"}
          icon={<I.Download />}
          onClick={() => downloadFile(info.download!)}
        />
      )}
      {info.original && (
        <Components.FormattingToolbar.Button
          className="bn-toolbar-button"
          mainTooltip="View original"
          label="View original"
          icon={<BI.Image size={16} />}
          onClick={() => window.open(info.original!, "_blank", "noopener,noreferrer")}
        />
      )}
      {textish && !info.hasAtom && (
        <Components.FormattingToolbar.Button
          className="bn-toolbar-button lit-tb-link"
          mainTooltip="Add link"
          secondaryTooltip={hint(keysOf("link")!)}
          label="Link"
          isSelected={info.link}
          icon={<BI.Link size={16} />}
          onClick={(e) => ui.open("link", btn(e))}
        />
      )}
      <CommentButton />
      <BasicTextStyleButton basicTextStyle="bold" />
      <BasicTextStyleButton basicTextStyle="italic" />
      <BasicTextStyleButton basicTextStyle="underline" />
      <BasicTextStyleButton basicTextStyle="strike" />
      <BasicTextStyleButton basicTextStyle="code" />
      {info.text && !info.hasAtom && (
        <Components.FormattingToolbar.Button
          className="bn-toolbar-button lit-tb-equation"
          mainTooltip="Create equation"
          label="Create equation"
          icon={<BI.Equation size={16} />}
          onClick={(e) => ui.open("inlineEquation", btn(e))}
        />
      )}
      {/* A color needs text to act on: with only a caret it would silently apply to the next words. */}
      {textish && !info.caret && (
        <Components.FormattingToolbar.Button
          className="bn-toolbar-button lit-tb-color"
          mainTooltip="Text color"
          label="Text color"
          onClick={(e) => ui.open("color", btn(e))}
        >
          <span className="lit-tb-color-a">A</span>
          <BI.ChevronDown />
        </Components.FormattingToolbar.Button>
      )}
      {info.text && (
        <Components.FormattingToolbar.Button
          className="bn-toolbar-button lit-tb-more"
          mainTooltip={touchCaret ? "Block actions" : "More"}
          label={touchCaret ? "Block actions" : "More"}
          icon={<BI.More size={16} />}
          onClick={(e) => {
            if (touchCaret) editorKeys(editor)?.openBlockMenu([editor.getTextCursorPosition().block.id], btn(e));
            else more(btn(e));
          }}
        />
      )}
    </FormattingToolbar>
  );
}

// The block menu selects entire blocks. Never convert a partial text selection
// to a block selection just to show actions on the selected words.
export function EditorContextMenu({ children }: { children: ReactNode }) {
  const editor = useBlockNoteEditor<any, any, any>();
  const [menu, setMenu] = useState<{ anchor: DOMRect; more: boolean } | null>(null);
  useEffect(() => {
    const dom = editor.prosemirrorView.dom;
    const onContext = (e: MouseEvent) => {
      if (e.defaultPrevented || e.shiftKey || isPhone() || !(e.target instanceof Element) ||
          e.target.closest("input, textarea, select, button, .lit-db, audio, video") ||
          e.target.closest(".bn-editor") !== dom) return;
      const rect = new DOMRect(e.clientX, e.clientY, 0, 0);
      // A native Shift+Arrow selection can still be one character ahead of
      // ProseMirror when the context menu takes focus.
      (editor.prosemirrorView as any).domObserver?.flush?.();
      const { selection } = editor.prosemirrorState;
      const ctl = editorKeys(editor);
      if (ctl?.selectedIds().length) return; // editorKeys handles multi-block selections
      if (selection instanceof TextSelection && !selection.empty && window.getSelection()?.containsNode(e.target, true)) {
        e.preventDefault();
        ctl?.holdSelection(true);
        setMenu({ anchor: rect, more: false });
        return;
      }
      if (e.target.closest("a")) return;
      const id = e.target.closest<HTMLElement>('[data-node-type="blockContainer"]')?.dataset.id;
      if (id && editor.isEditable && ctl?.openBlockMenu([id], rect)) e.preventDefault();
    };
    dom.addEventListener("contextmenu", onContext);
    return () => dom.removeEventListener("contextmenu", onContext);
  }, [editor]);
  const more = (anchor: DOMRect) => {
    if (editor.prosemirrorState.selection.empty) return;
    editorKeys(editor)?.holdSelection(true);
    setMenu({ anchor, more: true });
  };
  const close = () => {
    setMenu(null);
    editorKeys(editor)?.holdSelection(false);
    // Restoring focus on the DOM alone leaves the browser selection collapsed.
    editor.focus();
  };
  return <SelectionMore.Provider value={more}>
    {children}
    {menu && <SelectionActions key={menu.more ? "more" : "format"} anchor={menu.anchor} more={menu.more}
      showMore={() => more(menu.anchor)} close={close} />}
  </SelectionMore.Provider>;
}

function SelectionActions({ anchor, more, showMore, close }: {
  anchor: DOMRect; more: boolean; showMore: () => void; close: () => void;
}) {
  const editor = useBlockNoteEditor<any, any, any>();
  const ui = useContext(ToolbarContext)!;
  const header = useMenuKeys();
  const info = selectionInfo(editor);
  const styles = editor.getActiveStyles();
  const format = editor.isEditable && (info.text || info.table);
  const run = (action: () => void, edit = true) => {
    close();
    if ((edit && !editor.isEditable) || editor.prosemirrorState.selection.empty) return;
    action();
  };
  const command = (cmd: "copy" | "cut") => {
    run(() => {
      if (!document.execCommand(cmd)) toast("Use " + hint(cmd === "copy" ? "Mod+C" : "Mod+X") + " instead.");
    }, cmd === "cut");
  };
  const paste = async () => {
    const view = editor.prosemirrorView;
    const selection = view.state.selection;
    try {
      const text = await navigator.clipboard.readText();
      if (text && !view.isDestroyed && editor.isEditable && view.state.selection.eq(selection)) view.pasteText(text);
    } catch { toast("Use " + hint("Mod+V") + " to paste."); }
  };
  const clear = () => run(() => {
    // Remove visual marks together in one undo step. Links and comments
    // carry meaning and must survive clearing a word's formatting.
    const view = editor.prosemirrorView;
    const { schema, tr, selection } = view.state;
    for (const key of Object.keys(linkStyles)) {
      if (schema.marks[key]) tr.removeMark(selection.from, selection.to, schema.marks[key]);
    }
    if (tr.docChanged) view.dispatch(tr);
  });
  const open = (kind: Parameters<ToolbarUI["open"]>[0]) => run(() => ui.open(kind, anchor));
  const button = (label: string, icon: ReactNode, action: () => void, pressed?: boolean, combo?: string) =>
    <button type="button" className="lit-menu-item" title={combo ? label + "  " + hint(combo) : label}
      aria-label={label} aria-pressed={pressed} data-shortcut={combo} onClick={action}>{icon}</button>;
  const style = (name: "bold" | "italic" | "underline" | "strike" | "code", label: string, icon: ReactNode) =>
    button(label, icon, () => run(() => editor.toggleStyles({ [name]: true })), !!styles[name], keysOf(name));
  const comment = () => run(() => editorKeys(editor)?.comment(null), false);
  return (
    <Popover anchor={anchor} width={194} className="lit-text-actions" onClose={close}>
      <div ref={header} tabIndex={-1} role="group" aria-label="Selected text" onMouseDown={e => e.preventDefault()}
        onKeyDown={e => {
          if (e.nativeEvent.isComposing || e.defaultPrevented || !(e.metaKey || e.ctrlKey)) return;
          const key = (combo: string) => matches(e.nativeEvent, combo);
          const action = [...e.currentTarget.querySelectorAll<HTMLButtonElement>("button[data-shortcut]")]
            .find(b => key(b.dataset.shortcut!));
          if (action) action.click();
          else if (key("Mod+C")) command("copy");
          else if (editor.isEditable && key("Mod+X")) command("cut");
          else if (key(keysOf("comment")!)) comment();
          else return;
          e.preventDefault();
        }}>
        {format && !more ? <>
          {info.text && <MenuItem icon={<BI.Turn />} label={info.label === "Text" ? "Normal text" : info.label}
            hint={<BI.Chevron />} onClick={() => open("blockType")} />}
          <div className="lit-selection-grid" onKeyDown={e => {
            if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
            const current = e.target as HTMLElement;
            const next = e.key === "ArrowLeft" ? current.previousElementSibling : current.nextElementSibling;
            if (next instanceof HTMLButtonElement) {
              e.preventDefault();
              next.focus();
            }
          }}>
            {button("Color", <span className="lit-tb-color-a">A</span>, () => open("color"))}
            {style("bold", "Bold", <b>B</b>)}
            {style("italic", "Italic", <i>I</i>)}
            {style("underline", "Underline", <u>U</u>)}
            {button("Clear formatting", <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor"
              strokeWidth="1.5" strokeLinecap="round"><path d="M3 4h10M8 4 5 14m5-4 5 5m0-5-5 5" /></svg>, clear)}
            {!info.hasAtom && button("Link", <BI.Link />, () => open("link"), info.link, keysOf("link"))}
            {style("strike", "Strikethrough", <s>S</s>)}
            {style("code", "Inline code", <BI.Code />)}
            {info.text && !info.hasAtom && button("Create equation", <BI.Equation />, () => open("inlineEquation"))}
            {button("More", <BI.More />, showMore)}
          </div>
        </> : <>
          <MenuItem label="Copy" hint={hint("Mod+C")} onClick={() => command("copy")} />
          {editor.isEditable && <>
            <MenuItem label="Cut" hint={hint("Mod+X")} onClick={() => command("cut")} />
            <MenuItem label="Paste plain text" onClick={() => run(paste)} />
            {format && <MenuItem label="Clear formatting" onClick={clear} />}
          </>}
        </>}
        {!more && <>
          <MenuDivider />
          <MenuItem icon={<I.Comment />} label="Comment" hint={hint(keysOf("comment")!)} onClick={comment} />
        </>}
      </div>
    </Popover>
  );
}
