import { pageUrl } from "../../lib/api";
import { ownPageId } from "../../components/editor/LinkDisplay";
import { headingFolds } from "../../lib/headingFolds";
import { ContextMenu, useContextMenu } from "../../components/ContextMenu";
import { useUnsavedDraft } from "../../lib/saveTracker";
import { Avatar as SharedAvatar } from "../../components/Avatar";
// The comment UI of a page: the composer (your avatar, "Add a comment…", @ and a
// round send button), threads with relative times, the comments panel with its Open / Resolved
// filter, page-level comments under the title, and comment bubbles in the right margin.
//
// The data and its rules stay BlockNote's (thread store, comment marks, permissions); only the
// drawing is ours. Everything here renders inside the page editor's BlockNoteView.
import {
  Component as ReactComponent,
  createContext,
  forwardRef,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FocusEvent,
  type ReactNode,
} from "react";
import type { BlockNoteEditor } from "@blocknote/core";
import { TextSelection } from "prosemirror-state";
import { absolutePositionToRelativePosition, relativePositionToAbsolutePosition, ySyncPluginKey } from "y-prosemirror";
import type * as Y from "yjs";
import { en } from "@blocknote/core/locales";
import { SuggestionMenu } from "@blocknote/core/extensions";
import type { RESTYjsThreadStore, YjsThreadStore } from "@blocknote/core/yjs";
import { checkCommentBody } from "../../../../shared/commentBody";
import { CommentEditorSubmitExtension, CommentsExtension, type CommentData, type ThreadData } from "@blocknote/core/comments";
import {
  Comment,
  ComponentsContext,
  FloatingComposerController,
  FloatingThreadController,
  PortalElementOverride,
  useBlockNoteEditor,
  useComponentsContext,
  useCreateBlockNote,
  useDictionary,
  useEditorState,
  useExtension,
  useExtensionState,
  useThreads,
  type ComponentProps,
} from "@blocknote/react";
import type { User } from "../../../../shared/types";
import { I } from "../../components/Icons";
import { MenuItem, Popover, useAnchor } from "../../components/Popover";
import { askToConfirm } from "../../components/ConfirmDialog";
import { toast } from "../../components/Toast";
import { hintOf, isComposing, isTypingTarget, matches } from "../../lib/shortcuts";
import { keysOf } from "../../lib/commands";
import { QuietReplyScroll, nextThread, phoneTaps, quietReplyScroll, selectThread, takeReplyFocus, useReplyFocusAsks, useThreadPlace } from "./threadCycle";
import { isPhone, usePanelSwipe, usePhone } from "../../lib/phone";
import { blankAware, drawableComment, UNREADABLE_COMMENT } from "./commentBody";
import { CommentMentions } from "../inbox/mentions";
import { focusInPage } from "../inbox/focus";
import { fullTime, relativeTime, useNow } from "./time";
import { markSeen, publishUnread, seenAt, useUnreadComments } from "./unread";
import { placeCards, pushedOut, type Card } from "./marginLayout";
import "./comments.css";

/** Comment labels shared by the composer and the page editor. */
export const commentDictionary = {
  ...en,
  placeholders: { ...en.placeholders, new_comment: "Add a comment…", comment_reply: "Reply…", edit_comment: "Edit comment…" },
  comments: {
    ...en.comments,
    deleted_reference_text: "Commented text was deleted",
    actions: { ...en.comments.actions, reopen: "Reopen" },
  },
};

/** Asks the open page to start a page-level comment (the "Add comment" button above the title). */
export function startPageComment(pageId: string) {
  window.dispatchEvent(new CustomEvent("literacy:page-comment", { detail: { pageId } }));
}

/** Start a comment on whole blocks (the block menu's "Comment"): selects their text and opens the composer. */
export function startBlockComment(editor: BlockNoteEditor<any, any, any>, ids: string[]) {
  const view = editor.prosemirrorView;
  const root = editor.domElement;
  if (!view || !root || !ids.length) return;
  const text = (id: string) => root.querySelector<HTMLElement>(`.bn-block-outer[data-id="${CSS.escape(id)}"] .bn-inline-content`);
  const first = text(ids[0]);
  const last = text(ids[ids.length - 1]);
  // Blocks without text (an image, a divider) have nothing to attach a comment to.
  if (!first || !last) return;
  try {
    const from = view.posAtDOM(first, 0);
    const to = view.posAtDOM(last, last.childNodes.length);
    if (to <= from) return;
    (editor as any)._tiptapEditor.commands.setTextSelection({ from, to });
  } catch {
    return;
  }
  editor.getExtension(CommentsExtension)?.startPendingComment();
}

/** True for a thread on the page as a whole (shown under the title), not on a piece of text. */
export const isPageThread = (t: ThreadData) => t.metadata?.pageLevel === true;

/** `margin`: threads show as cards in the right margin (wide windows, open comments on the text). */
type Ctx = { pageId: string; me: User; users: User[]; panelOpen: boolean; margin: boolean; setMargin: (on: boolean) => void; threadDraft: Draft };
const CommentsContext = createContext<Ctx | null>(null);
const useCtx = () => useContext(CommentsContext)!;

/** The comment a BlockNote <Comment> is drawing, for our shell around it. */
const CommentContext = createContext<{ comment: CommentData; thread: ThreadData } | null>(null);

/** Menus and pickers drawn outside the comment (in portals) that still belong to it. */
const POPUPS = ".bn-menu-dropdown, .bn-emoji-picker-popover, .bn-suggestion-menu, .bn-grid-suggestion-menu, [role='menu']";
const inPopup = (target: EventTarget | null | undefined) => target instanceof Element && !!target.closest(POPUPS);

/** A comment being edited: its editor and its text when the edit started (to tell whether it changed). */
type EditSlot = { editor: BlockNoteEditor<any, any, any> | null; start: string };
const EditSlotContext = createContext<EditSlot | null>(null);

/** The deepest last block: where the cursor goes to be at the end of the text. */
function lastBlock(blocks: any[]): any {
  const last = blocks[blocks.length - 1];
  return last?.children?.length ? lastBlock(last.children) : last;
}

function Avatar({ user, size = 24 }: { user: { name: string; avatar?: string | null; color?: string } | null; size?: number }) {
  return <SharedAvatar user={user ?? { name: "?" }} size={size} className="lit-comment-avatar" />;
}

/**
 * One comment: avatar, name, relative time, the hover actions, then the text and reactions.
 * BlockNote's <Comment> does the work (editing, reactions, resolve, delete) and draws itself
 * through this.
 */
const CommentShell = forwardRef<HTMLDivElement, ComponentProps["Comments"]["Comment"]>((props, ref) => {
  const { className, showActions, authorInfo, timeString, edited, actions, emojiPickerOpen, children } = props;
  const ctx = useCtx();
  const at = useContext(CommentContext);
  const now = useNow();
  const menu = useContextMenu<{ text: string; selected?: string }>();
  const { text, selected } = menu.at?.item ?? {};
  const created = at?.comment.createdAt.getTime();
  const author = at ? ctx.users.find((u) => u.id === at.comment.userId) : null;
  const name = authorInfo === "loading" ? "" : authorInfo.username;
  const isFirst = !!at && at.thread.comments[0]?.id === at.comment.id;
  const show = emojiPickerOpen || showActions === true;
  const dict = useDictionary();
  const slot = useRef<EditSlot>({ editor: null, start: "" }).current;
  const asking = useRef(false);
  const phone = usePhone();
  return (
    <EditSlotContext.Provider value={slot}>
    <div className={`lit-comment ${className ?? ""}`} ref={ref} data-comment-id={at?.comment.id}
      // Esc while editing ends the edit (asking first if the text changed); the thread stays open.
      // Caught before the comment's editor and the thread see it (the @ menu, when open, takes it first).
      onKeyDownCapture={(e) => {
        if (e.key !== "Escape" || isComposing(e.nativeEvent)) return;
        const target = e.target as Element;
        const editing = slot.editor;
        if (!editing?.isEditable || !e.currentTarget.contains(target) || !target.closest?.(".lit-comment-body [contenteditable=true]")) return;
        if (editing.getExtension(SuggestionMenu)?.shown()) return;
        e.preventDefault();
        e.stopPropagation();
        const shell = e.currentTarget;
        const cancel = () =>
          [...shell.querySelectorAll<HTMLButtonElement>(".bn-comment-actions-wrapper button")]
            .find((b) => b.textContent?.trim() === dict.comments.cancel_button_text)
            ?.click();
        if (JSON.stringify(editing.document) === slot.start) return cancel();
        if (asking.current) return;
        asking.current = true;
        void askToConfirm({ message: "Discard your changes to this comment?", confirmLabel: "Discard", cancelLabel: "Keep writing" }).then((discard) => {
          asking.current = false;
          if (discard) cancel();
          else editing.focus();
        });
      }}
      onContextMenu={e => {
        if (!at || (e.target as Element).closest("a, [contenteditable=true]")) return;
        const selection = window.getSelection();
        menu.open(e, {
          text: e.currentTarget.querySelector<HTMLElement>(".lit-comment-body .ProseMirror")?.innerText.trim() ?? "",
          selected: selection?.containsNode(e.currentTarget, true) ? selection.toString() : undefined,
        });
      }}>
      <div className="lit-comment-head">
        <Avatar user={author ?? (authorInfo === "loading" ? null : { name, avatar: authorInfo.avatarUrl })} />
        <span className="lit-comment-author">{name}</span>
        <time className="lit-comment-time" title={created ? fullTime(created) : undefined} dateTime={created ? new Date(created).toISOString() : undefined}>
          {created ? relativeTime(created, now) : timeString}
        </time>
        {edited && <span className="lit-comment-edited">(edited)</span>}
        {actions && showActions !== false && (
          <div className="bn-comment-toolbar lit-comment-actions" data-show={show ? "true" : undefined}>
            {isFirst && at && !phone && <CopyThreadLink threadId={at.thread.id} />}
            {actions}
          </div>
        )}
      </div>
      <div className="lit-comment-body">{children}</div>
      {menu.at && at && (
        <ContextMenu at={menu.at} close={menu.close}>
          {selected && <MenuItem icon={<I.Copy />} label="Copy selection" onClick={() => void copyComment(selected, "Copied selection")} />}
          {text && <MenuItem icon={<I.Copy />} label="Copy comment" onClick={() => void copyComment(text, "Copied comment")} />}
          <MenuItem icon={<I.Link />} label="Copy link to discussion" onClick={() => copyThreadLink(ctx.pageId, at.thread.id)} />
        </ContextMenu>
      )}
    </div>
    </EditSlotContext.Provider>
  );
});

/**
 * The text box of every comment (new, reply, edit): an empty box is also one with only spaces
 * or empty lines. Editing a comment starts with the cursor at the end of its text.
 */
function makeCommentEditor(Base: React.ComponentType<ComponentProps["Comments"]["Editor"]>) {
  return function CommentEditorShell(props: ComponentProps["Comments"]["Editor"]) {
    const { editor, editable, autoFocus } = props as { editor: BlockNoteEditor<any, any, any>; editable: boolean; autoFocus?: boolean };
    blankAware(editor);
    const slot = useContext(EditSlotContext);
    // Runs before BlockNote's own effect focuses the box, so the focus lands at the end.
    useEffect(() => {
      if (!slot || !editable) return;
      slot.editor = editor;
      slot.start = JSON.stringify(editor.document);
      const block = autoFocus ? lastBlock(editor.document) : null;
      if (block) {
        try {
          editor.setTextCursorPosition(block, "end");
        } catch {}
      }
      return () => {
        if (slot.editor === editor) slot.editor = null;
      };
    }, [slot, editor, editable, autoFocus]);
    usePastedPageMentions(editor);
    return <Base {...props} />;
  };
}

/**
 * A link to a page of this workspace pasted on its own into a comment box becomes a mention of
 * the page: its title, which follows renames, instead of the address. Other addresses become
 * links (BlockNote's paste does that), and so does a page link pasted over selected text.
 */
function usePastedPageMentions(editor: BlockNoteEditor<any, any, any>) {
  useEffect(() => {
    const root = editor.domElement;
    if (!root) return;
    const onPaste = (e: ClipboardEvent) => {
      const data = e.clipboardData;
      if (!data || !editor.isEditable || data.types.includes("blocknote/html") || data.files.length) return;
      const text = data.getData("text/plain").trim();
      if (!/^https?:\/\/\S+$/i.test(text) || !editor.prosemirrorState.selection.empty) return;
      const pageId = ownPageId(text);
      if (!pageId) return;
      e.preventDefault();
      e.stopPropagation();
      editor.insertInlineContent([{ type: "pageMention", props: { pageId } }] as any);
    };
    // Before ProseMirror's own paste handling, which listens on the same element.
    root.addEventListener("paste", onPaste, true);
    return () => root.removeEventListener("paste", onPaste, true);
  }, [editor]);
}

async function copyComment(value: string, message: string) {
  try {
    await navigator.clipboard.writeText(value);
    toast(message);
  } catch {
    toast("Could not copy to clipboard");
  }
}

function copyThreadLink(pageId: string, threadId: string) {
  void copyComment(`${pageUrl(pageId)}?thread=${encodeURIComponent(threadId)}`, "Copied link to discussion");
}

function CopyThreadLink({ threadId }: { threadId: string }) {
  const { pageId } = useCtx();
  return (
    <button
      type="button"
      className="lit-comment-copy"
      title="Copy link to discussion"
      aria-label="Copy link to discussion"
      onMouseDown={(e) => e.preventDefault()}
      onClick={(e) => {
        e.stopPropagation();
        copyThreadLink(pageId, threadId);
      }}
    >
      <I.Link size={14} />
    </button>
  );
}

/**
 * Comment box: your avatar, the text ("Add a comment…" or "Reply…"), an @ button and
 * a round send button that lights up once there is text. Enter sends, Shift+Enter is a new line.
 */
function Composer({ editor, autoFocus }: { editor: BlockNoteEditor<any, any, any>; autoFocus?: boolean }) {
  const Components = useComponentsContext()!;
  const { me } = useCtx();
  // Only spaces or empty lines count as empty (Send stays off, Enter sends nothing).
  blankAware(editor);
  const isEmpty = useEditorState({ editor, selector: ({ editor }) => editor.isEmpty });
  useUnsavedDraft(isEmpty === false);
  const [focused, setFocused] = useState(false);
  const onFocus = useCallback(() => setFocused(true), []);
  const onBlur = useCallback(() => setFocused(false), []);
  useEffect(() => {
    if (autoFocus) editor.focus();
  }, [autoFocus, editor]);
  const submit = editor.getExtension(CommentEditorSubmitExtension)?.submit;
  return (
    <div className={`lit-composer ${focused ? "lit-focused" : ""}`}>
      <Avatar user={me} />
      <div className="lit-composer-box">
      <div className="lit-composer-field">
        <Components.Comments.Editor autoFocus={autoFocus} className="bn-comment-editor" editor={editor} onFocus={onFocus} onBlur={onBlur} editable />
      </div>
      <div className="lit-composer-buttons">
        <button
          type="button"
          className="lit-composer-btn"
          title="Mention a person or page"
          aria-label="Mention a person or page"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => {
            editor.focus();
            editor.getExtension(SuggestionMenu)?.openSuggestionMenu("@", { deleteTriggerCharacter: true, ignoreQueryLength: true });
          }}
        >
          @
        </button>
        <button
          type="button"
          className="lit-composer-send"
          title="Send"
          aria-label="Send"
          disabled={isEmpty}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => void submit?.()}
        >
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M8 13V3M3.5 7.5 8 3l4.5 4.5" />
          </svg>
        </button>
      </div>
      </div>
    </div>
  );
}

/** The text being written in the floating box or thread, so closing it can ask first. */
type Draft = { current: BlockNoteEditor<any, any, any> | null };
const DraftContext = createContext<Draft>({ current: null });
function useDraft(editor: BlockNoteEditor<any, any, any> | undefined) {
  const draft = useContext(DraftContext);
  // Only the box that registered itself unregisters (many margin cards call this, one has the box).
  useLayoutEffect(() => {
    if (!editor) return;
    draft.current = editor;
    return () => {
      if (draft.current === editor) draft.current = null;
    };
  }, [draft, editor]);
}

/** The press that closes a comment box must not also act on what is under it: the question comes first. */
function swallowPress() {
  const stop = (e: Event) => {
    e.preventDefault();
    e.stopImmediatePropagation();
    if (e.type === "click") done();
  };
  const events = ["mousedown", "mouseup", "click"];
  const done = () => {
    for (const type of events) window.removeEventListener(type, stop, true);
    window.removeEventListener("pointerdown", done, true);
    window.removeEventListener("keydown", done, true);
  };
  for (const type of events) window.addEventListener(type, stop, true);
  window.addEventListener("pointerdown", done, true);
  window.addEventListener("keydown", done, true);
}

let sending: Promise<unknown> | null = null;

/** Why the server refused a request, in its own words when it gave them. */
async function refusal(r: Response) {
  try {
    const body = await r.clone().json();
    if (typeof body?.error === "string" && body.error) return body.error as string;
  } catch {}
  if (r.status === 413) return "Comment is too long";
  if (r.status === 403) return "You can’t comment on this page";
  return r.statusText || `Error ${r.status}`;
}

/**
 * Know when a comment is on its way to the server (see useCloseDraft), and say why one was not
 * sent or saved (its text stays in the box).
 */
export function trackSending(store: RESTYjsThreadStore) {
  const rest = store as unknown as { BASE_URL: string; headers: Record<string, string>; doRequest: (path: string, method: string, body?: unknown) => Promise<any> };
  // BlockNote's request reports only the status text: keep the server's reason.
  rest.doRequest = async (path, method, body) => {
    const r = await fetch(`${rest.BASE_URL}${path}`, { method, body: JSON.stringify(body), headers: { "Content-Type": "application/json", ...rest.headers } });
    if (!r.ok) throw new Error(await refusal(r));
    return r.json();
  };
  const report = (what: string, e: unknown) => {
    const why = e instanceof TypeError ? "check your connection" : e instanceof Error && e.message ? e.message : "";
    toast(`${what}${why ? `: ${why}` : ""}`);
  };
  const track = <A extends unknown[], T>(send: (...args: A) => Promise<T>, what: string, follow = true) => (...args: A) => {
    const sent = send(...args);
    sent.catch((e) => report(what, e));
    if (!follow) return sent;
    const done = sent.catch(() => {}).finally(() => {
      if (sending === done) sending = null;
    });
    sending = done;
    return sent;
  };
  store.createThread = track(store.createThread, "Couldn’t send the comment");
  store.addThreadToDocument = track(store.addThreadToDocument, "Couldn’t attach the comment to its text");
  store.addComment = track(store.addComment, "Couldn’t send the reply");
  store.updateComment = track(store.updateComment, "Couldn’t save the comment", false);
  return store;
}

/**
 * Editors write comments straight into the page. Check each one first, as the server will (it puts
 * back a comment it can't accept): say why one can't be sent, and keep its text in the box.
 */
export function checkBeforeWriting<S extends Pick<YjsThreadStore, "createThread" | "addComment" | "updateComment">>(store: S) {
  const check = <A extends unknown[], T>(send: (...args: A) => Promise<T>, what: string, body: (a: A) => unknown) => async (...args: A) => {
    try {
      checkCommentBody(body(args));
    } catch (e) {
      toast(`${what}: ${(e as Error).message}`);
      throw e;
    }
    return send.apply(store, args);
  };
  store.createThread = check(store.createThread, "Couldn’t send the comment", ([o]) => o.initialComment.body);
  store.addComment = check(store.addComment, "Couldn’t send the reply", ([o]) => o.comment.body);
  store.updateComment = check(store.updateComment, "Couldn’t save the comment", ([o]) => o.comment.body);
  return store;
}

/**
 * Close a floating comment box, asking first if something is written in it. `shared`: a draft others register too.
 * `keep`: called as the question opens; what it returns runs on "Keep writing" (true: it reopened the box itself).
 */
function useCloseDraft(close: (reason?: string) => void, shared?: Draft, keep?: (editor: BlockNoteEditor<any, any, any>) => () => boolean) {
  const own = useRef<BlockNoteEditor<any, any, any> | null>(null);
  const draft = shared ?? own;
  const asking = useRef(false);
  const latest = useRef(close);
  latest.current = close;
  const keepRef = useRef(keep);
  keepRef.current = keep;
  const onOpenChange = useCallback((open: boolean, event?: Event, reason?: string) => {
    if (open || asking.current) return;
    const editor = draft.current;
    if (!editor || editor.isEmpty) return latest.current(reason);
    asking.current = true;
    if (sending) {
      // The text is already sent. Its box goes or empties right after; ask only if sending failed.
      void sending.then(() => setTimeout(() => {
        asking.current = false;
        if (draft.current === editor) onOpenChange(false, undefined, reason);
      }));
      return;
    }
    if (event?.type === "pointerdown") swallowPress();
    const restore = keepRef.current?.(editor);
    void askToConfirm({ message: "Discard this comment?", confirmLabel: "Discard", cancelLabel: "Keep writing" }).then((discard) => {
      asking.current = false;
      if (discard) {
        // A margin card keeps its reply box: empty it, or the text would come back with the card.
        try {
          editor.removeBlocks(editor.document);
        } catch {}
        latest.current(reason);
      }
      else if (!restore?.() && draft.current === editor) editor.focus();
    });
  }, []);
  return { draft, onOpenChange };
}

/**
 * Unsent new comments of pages left while their box was open (another tab, a link, Back), so
 * the box opens again with its text on return. The box lives in the page's editor, which goes
 * with the page. Kept for this window only; the commented words are found again through the
 * shared document, so edits made meanwhile (by people or agents) don't move them.
 */
type KeptComment = { blocks: any[]; anchor: Y.RelativePosition; head: Y.RelativePosition };
const keptComments = new Map<string, KeptComment>();
/** Text to put back into the box that is opening for this page. */
let reopening: { pageId: string; blocks: any[] } | null = null;
const PageIdContext = createContext<string | null>(null);

function syncBinding(editor: BlockNoteEditor<any, any, any>) {
  const view = editor.prosemirrorView;
  const binding = view && (ySyncPluginKey.getState(view.state) as any)?.binding;
  return binding?.type && binding.mapping ? { view, type: binding.type as Y.XmlFragment, mapping: binding.mapping } : null;
}

/** Keep the box's text when its page goes away with the box still open, and put it back on reopening. */
function useKeepComment(composer: BlockNoteEditor<any, any, any>) {
  const editor = useBlockNoteEditor<any, any, any>();
  const comments = useExtension(CommentsExtension);
  const pageId = useContext(PageIdContext);
  useLayoutEffect(() => {
    if (!pageId) return;
    if (reopening?.pageId === pageId) {
      composer.replaceBlocks(composer.document, reopening.blocks);
      reopening = null;
    }
    // The selection is the commented text for as long as the box is open (changing it closes the box).
    const sync = syncBinding(editor);
    const { anchor, head } = editor.prosemirrorState.selection;
    const at = sync && {
      anchor: absolutePositionToRelativePosition(anchor, sync.type, sync.mapping),
      head: absolutePositionToRelativePosition(head, sync.type, sync.mapping),
    };
    let blocks = composer.document;
    let empty = composer.isEmpty;
    const off = composer.onChange(() => {
      blocks = composer.document;
      empty = composer.isEmpty;
    });
    return () => {
      off?.();
      // Sending, discarding or emptying the box ends the pending comment before the box goes.
      // Still pending here: the page itself went away.
      if (at && !empty && comments.store.state.pendingComment) keptComments.set(pageId, { blocks, ...at });
    };
  }, [composer, editor, comments, pageId]);
}

/** Open the box again with its kept text, on the same words, when its page is shown again. */
function useReopenKeptComment(pageId: string) {
  const editor = useBlockNoteEditor<any, any, any>();
  const comments = useExtension(CommentsExtension);
  useEffect(() => {
    if (!keptComments.has(pageId)) return;
    // Once the shared document is drawn, so the positions can be found in it.
    const frame = requestAnimationFrame(() => {
      const kept = keptComments.get(pageId);
      const sync = syncBinding(editor);
      if (!kept || !sync) return;
      keptComments.delete(pageId);
      const doc = sync.type.doc!;
      const anchor = relativePositionToAbsolutePosition(doc, sync.type, kept.anchor, sync.mapping);
      const head = relativePositionToAbsolutePosition(doc, sync.type, kept.head, sync.mapping);
      const size = sync.view.state.doc.content.size;
      if (anchor == null || head == null || anchor === head || Math.max(anchor, head) > size) {
        toast("Couldn’t reopen your unsent comment: the text it was on was removed.");
        return;
      }
      editor.focus();
      editor.transact((tr) => tr.setSelection(TextSelection.create(tr.doc, anchor, head)).scrollIntoView());
      reopening = { pageId, blocks: kept.blocks };
      comments.startPendingComment();
    });
    return () => cancelAnimationFrame(frame);
  }, [editor, comments, pageId]);
}

/** The box for a new comment, floating at the selected text. */
export function NewComment({ options, pageId }: { options: object; pageId: string }) {
  const editor = useBlockNoteEditor<any, any, any>();
  const comments = useExtension(CommentsExtension);
  // On a touch screen the question takes the focus from the page, which then drops its selection (BlockNote's
  // formatting toolbar does), and that closes the box. "Keep writing" puts the selection and the text back.
  const keep = useCallback(
    (composer: BlockNoteEditor<any, any, any>) => {
      const blocks = composer.document;
      const { anchor, head } = editor.prosemirrorState.selection;
      // Through the shared document, so edits made meanwhile (by others) don't move the words.
      const sync = syncBinding(editor);
      const at = sync && {
        anchor: absolutePositionToRelativePosition(anchor, sync.type, sync.mapping),
        head: absolutePositionToRelativePosition(head, sync.type, sync.mapping),
      };
      return () => {
        if (comments.store.state.pendingComment) return false;
        const now = syncBinding(editor);
        const from = at && now ? relativePositionToAbsolutePosition(now.type.doc!, now.type, at.anchor, now.mapping) : anchor;
        const to = at && now ? relativePositionToAbsolutePosition(now.type.doc!, now.type, at.head, now.mapping) : head;
        if (from == null || to == null || from === to) return false;
        try {
          editor.transact((tr) => tr.setSelection(TextSelection.create(tr.doc, from, to)));
        } catch {
          return false;
        }
        reopening = { pageId, blocks };
        comments.startPendingComment();
        return true;
      };
    },
    [editor, comments, pageId],
  );
  const { draft, onOpenChange } = useCloseDraft(() => {
    comments.stopPendingComment();
    editor.focus();
  }, undefined, keep);
  useReopenKeptComment(pageId);
  // A press in the page's text moves the selection, which closes the box: with text in it, ask first
  // (as for a reply). On a phone the tap moved the selection before the box saw a press outside it.
  useEffect(() => {
    const onPress = (e: PointerEvent) => {
      const text = draft.current;
      if (!text || text.isEmpty || !(e.target instanceof Element) || !editor.domElement?.contains(e.target)) return;
      e.stopPropagation();
      onOpenChange(false, e, "outside-press");
    };
    window.addEventListener("pointerdown", onPress, true);
    return () => window.removeEventListener("pointerdown", onPress, true);
  }, [editor, draft, onOpenChange]);
  const { margin } = useCtx();
  const floating = useMemo(
    () => ({
      ...options,
      useFloatingOptions: margin ? { onOpenChange, placement: "right-start" as const, middleware: [toMargin(editor)] } : { onOpenChange },
    }),
    [options, onOpenChange, margin, editor],
  );
  // BlockNote's own options say when it is open. Ours only replace what closing does.
  return (
    <PageIdContext.Provider value={pageId}>
      <DraftContext.Provider value={draft}>
        <FloatingComposerController floatingComposer={FloatingComposer} floatingUIOptions={floating} />
      </DraftContext.Provider>
    </PageIdContext.Provider>
  );
}

/** The thread floating at the commented text that was clicked. */
export function OpenThread() {
  const editor = useBlockNoteEditor<any, any, any>();
  const comments = useExtension(CommentsExtension);
  const { threadDraft } = useCtx();
  // The selected thread's reply: in the floating thread, or in its margin card.
  const { draft, onOpenChange } = useCloseDraft((reason) => {
    // (Not on a phone: the cursor in the page would open the keyboard. Esc there is mostly Back.)
    if (reason === "escape-key" && !isPhone()) editor.focus();
    comments.selectThread(undefined);
  }, threadDraft);
  // A press in the page's text unselects the thread without closing it first, which would lose a written reply.
  useEffect(() => {
    const onPress = (e: PointerEvent) => {
      const reply = draft.current;
      if (!reply || reply.isEmpty || !(e.target instanceof Element) || !editor.domElement?.contains(e.target)) return;
      if (e.target.closest(".bn-thread-mark-selected")) return;
      e.stopPropagation();
      onOpenChange(false, e, "outside-press");
    };
    window.addEventListener("pointerdown", onPress, true);
    return () => window.removeEventListener("pointerdown", onPress, true);
  }, [editor, draft, onOpenChange]);
  // Esc in a menu or picker of the thread closes only that.
  const onThreadOpenChange = useCallback(
    (open: boolean, event?: Event, reason?: string) => {
      if (!open && reason === "escape-key" && inPopup(event?.target)) return;
      onOpenChange(open, event, reason);
    },
    [onOpenChange],
  );
  const floating = useMemo(
    () => ({ ...FLOATING_THREAD, useFloatingOptions: { onOpenChange: onThreadOpenChange }, elementProps: { className: "lit-thread-pop", style: { zIndex: 30 } } }),
    [onThreadOpenChange],
  );
  const close = useCallback(() => onThreadOpenChange(false, undefined, "close-button"), [onThreadOpenChange]);
  useEffect(() => phoneTaps(editor, isPhone), [editor]);
  return (
    <DraftContext.Provider value={draft}>
      <CloseThreadContext.Provider value={close}>
        <FloatingThreadController floatingThread={FloatingThread} floatingUIOptions={floating} />
      </CloseThreadContext.Provider>
    </DraftContext.Provider>
  );
}

/** Closes the open thread (asking first if its reply has text). */
const CloseThreadContext = createContext<(() => void) | null>(null);

function FloatingComposer({ newCommentEditor }: { newCommentEditor: BlockNoteEditor<any, any, any> }) {
  useDraft(newCommentEditor);
  useKeepComment(newCommentEditor);
  const { margin } = useCtx();
  return (
    <div className={`bn-thread lit-thread lit-thread-floating lit-thread-new ${margin ? "lit-margin-composer" : ""}`}>
      <Composer editor={newCommentEditor} autoFocus />
    </div>
  );
}

type ThreadProps = {
  thread: ThreadData;
  selected?: boolean;
  orphaned?: boolean;
  referenceText?: string;
  maxCommentsBeforeCollapse?: number;
  onFocus?: (event: FocusEvent) => void;
  onBlur?: (event: FocusEvent) => void;
  tabIndex?: number;
  newCommentEditor?: BlockNoteEditor<any, any, any>;
  /** Drawn in the panel or under the title (not floating over the text). */
  inline?: boolean;
  /** A card in the right margin, beside its text. */
  margin?: boolean;
  /** Close the list and show the thread at its text (the panel, on a phone). */
  onShowText?: () => void;
};

/** One comment that fails to draw shows a short note; the page and the other comments go on working. */
class CommentBoundary extends ReactComponent<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    if (!this.state.failed) return this.props.children;
    return <div className="lit-comment lit-comment-unreadable bn-thread-comment">{UNREADABLE_COMMENT}</div>;
  }
}

/** A thread: the quoted text (in the panel), its comments, and the reply box while it is selected. */
function Thread({ thread, selected, orphaned, referenceText, maxCommentsBeforeCollapse, onFocus, onBlur, tabIndex, newCommentEditor, inline, margin, onShowText }: ThreadProps) {
  const phone = usePhone();
  const dict = useDictionary();
  const comments = useExtension(CommentsExtension);
  const { users } = useCtx();
  const now = useNow();
  const threadId = useRef(thread.id);
  threadId.current = thread.id;
  const own = useCreateBlockNote({
    trailingBlock: false,
    dictionary: { ...dict, placeholders: { emptyDocument: dict.placeholders.comment_reply } },
    schema: comments.commentEditorSchema,
    extensions: [
      QuietReplyScroll(),
      CommentEditorSubmitExtension({
        submitOnEnter: comments.submitOnEnter,
        onSubmit: async (editor) => {
          await comments.threadStore.addComment({ comment: { body: editor.document }, threadId: threadId.current });
          editor.removeBlocks(editor.document);
        },
      }),
    ],
  } as any);
  const replyEditor = newCommentEditor ?? own;
  const [expanded, setExpanded] = useState(false);

  const live = thread.comments.filter((c) => c.body);
  const max = !selected && !expanded ? maxCommentsBeforeCollapse ?? 5 : undefined;
  const collapsed = max !== undefined && live.length > max;
  const shown = collapsed ? [live[0], live[live.length - 1]] : live;
  const resolver = thread.resolved && thread.resolvedBy ? users.find((u) => u.id === thread.resolvedBy) : null;
  const canReply = !thread.resolved && comments.threadStore.auth.canAddComment(thread);
  const editor = useBlockNoteEditor<any, any, any>();
  const place = useThreadPlace(editor, thread.id);
  useDraft(margin && selected && canReply ? replyEditor : undefined);
  // Opened with Cmd+Shift+C (also when it was open already): the reply box takes the focus (Esc puts it back in the page).
  const focusAsks = useReplyFocusAsks();
  useEffect(() => {
    if (!selected || !canReply || !takeReplyFocus(thread.id)) return;
    quietReplyScroll();
    const frame = requestAnimationFrame(() => replyEditor.focus());
    return () => cancelAnimationFrame(frame);
  }, [selected, canReply, thread.id, replyEditor, focusAsks]);
  // Cmd+Shift+C again: the next comment on the same text.
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (!matches(e.nativeEvent, keysOf("comment")!)) return;
    e.preventDefault();
    e.stopPropagation();
    if (!replyEditor.isEmpty) toast("Send or clear your reply first");
    else nextThread(editor, thread.id);
  };

  return (
    <div
      className={`bn-thread lit-thread ${inline ? "lit-thread-inline" : "lit-thread-floating"} ${margin ? "lit-thread-margin" : ""} ${selected ? "selected" : ""} ${orphaned ? "bn-thread-orphaned" : ""}`}
      data-thread-id={thread.id}
      data-resolved={thread.resolved ? "true" : undefined}
      tabIndex={tabIndex}
      onFocus={onFocus}
      onBlur={onBlur}
      onKeyDown={onKeyDown}
    >
      {selected && place && (
        <div className="lit-thread-place">
          {place.index + 1} of {place.count} on this text ·{" "}
          {phone ? (
            <button type="button" className="lit-thread-next" onClick={() => nextThread(editor, thread.id)}>Next</button>
          ) : (
            <>{hintOf(keysOf("comment")!)} next</>
          )}
        </div>
      )}
      {referenceText && (
        <div className="lit-thread-quote-row">
          <div className="lit-thread-quote bn-header-text" dir="auto">{referenceText}</div>
          {onShowText && (
            // No focus on press: focus would select this thread and close the open one's reply box above,
            // moving the button from under the finger before the tap ends.
            <button type="button" className="lit-thread-show" onMouseDown={(e) => e.preventDefault()} onClick={onShowText}>
              Show in page
            </button>
          )}
        </div>
      )}
      <div className="bn-thread-comments">
        {shown.map((comment, i) => (
          <div key={comment.id + JSON.stringify(comment.body ?? "")}>
            <CommentContext.Provider value={{ comment, thread }}>
              {/* A stored text the comment editor can't draw shows as plain text or a note, never breaking the page. */}
              <CommentBoundary>
                <Comment thread={thread} comment={drawableComment(comment, own)} showResolveButton={comment.id === thread.comments[0]?.id} />
              </CommentBoundary>
            </CommentContext.Provider>
            {collapsed && i === 0 && (
              <button type="button" className="lit-thread-more bn-thread-expand-prompt" onClick={() => setExpanded(true)}>
                Show {live.length - 2} {live.length - 2 === 1 ? "reply" : "replies"}
              </button>
            )}
          </div>
        ))}
      </div>
      {thread.resolved && (
        <div className="lit-thread-resolved bn-resolved-text">
          <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="m3 8.5 3.5 3.5L13 4.5" />
          </svg>
          Resolved{resolver ? ` by ${resolver.name}` : ""}
          {thread.resolvedUpdatedAt ? ` · ${relativeTime(thread.resolvedUpdatedAt.getTime(), now)}` : ""}
        </div>
      )}
      {selected && canReply && (
        <div className="bn-thread-composer">
          <Composer editor={replyEditor} />
        </div>
      )}
    </div>
  );
}

/**
 * Options for the floating thread: it shows and hides at once (like the editor's other popovers),
 * and a click in a thread of the panel or under the title, or on a margin bubble, is not a click
 * "outside" that unselects the thread (its reply box would vanish under the pointer).
 */
const FLOATING_THREAD = {
  useTransitionStylesProps: { duration: 0 },
  useTransitionStatusProps: { duration: 0 },
  useDismissProps: {
    // Nor is a press in a thread's menu, emoji picker or @ menu (drawn outside the thread), or in a question
    // it asks (e.g. "Discard your changes to this comment?").
    outsidePress: (e: Event) =>
      !(e.target instanceof Element && e.target.closest(`.lit-thread-inline, .lit-comment-marker, .lit-margin-composer, .lit-confirm-backdrop, ${POPUPS}`)),
  },
};

/** The thread that floats over the commented text. With the panel open the thread shows there instead. */
function FloatingThread(props: ThreadProps) {
  const { panelOpen, margin } = useCtx();
  const phone = usePhone();
  const elsewhere = panelOpen || margin;
  useDraft(elsewhere ? undefined : props.newCommentEditor);
  if (elsewhere) return null;
  if (phone) return <ThreadSheet {...props} />;
  return <Thread {...props} />;
}

/**
 * On a phone the open thread is a sheet along the bottom of the screen, above the keyboard: its
 * comments scroll inside it and the reply box stays in view. The commented text is moved into
 * view above it. The cross or a swipe down closes it.
 */
function ThreadSheet(props: ThreadProps) {
  const editor = useBlockNoteEditor<any, any, any>();
  const dict = useDictionary();
  const close = useContext(CloseThreadContext);
  const [sheet, setSheet] = useState<HTMLDivElement | null>(null);
  usePanelSwipe(sheet, () => close?.(), { direction: "down" });
  const pos = useExtensionState(CommentsExtension, { selector: (s) => s.threadPositions.get(props.thread.id) });
  const quote = pos ? referenceText(editor, pos, dict.comments.deleted_reference_text) : "";
  // On short screens (a phone on its side) "1 of 2 · Next" moves up into the header (mobile.css).
  const place = useThreadPlace(editor, props.thread.id);
  useEffect(() => {
    if (!sheet) return;
    const frame = requestAnimationFrame(() => showAboveSheet(editor, props.thread.id, sheet));
    return () => cancelAnimationFrame(frame);
  }, [editor, props.thread.id, sheet]);
  // The comment being edited stays in view, with its Save button, as the keyboard opens.
  useEffect(() => {
    const vv = window.visualViewport;
    if (!sheet || !vv) return;
    const keep = () => {
      const active = document.activeElement;
      const comment = active && sheet.contains(active) ? active.closest(".lit-comment") : null;
      if (comment) requestAnimationFrame(() => comment.scrollIntoView({ block: "nearest" }));
    };
    vv.addEventListener("resize", keep);
    sheet.addEventListener("focusin", keep);
    return () => {
      vv.removeEventListener("resize", keep);
      sheet.removeEventListener("focusin", keep);
    };
  }, [sheet]);
  return (
    <div className="lit-thread-sheet" ref={setSheet}>
      <div className="lit-sheet-grip" aria-hidden="true" />
      <div className="lit-thread-sheet-head">
        <span className="lit-thread-sheet-quote" dir="auto">{quote}</span>
        {place && (
          <span className="lit-thread-sheet-place" aria-label={`${place.index + 1} of ${place.count} on this text`}>
            <span aria-hidden="true">{place.index + 1}/{place.count}</span>
            <button type="button" className="lit-thread-next" onClick={() => nextThread(editor, props.thread.id)}>Next</button>
          </span>
        )}
        <CopyThreadLink threadId={props.thread.id} />
        <button type="button" className="lit-icon-btn" aria-label="Close comment" onClick={() => close?.()}>
          <I.Close />
        </button>
      </div>
      <Thread {...props} />
    </div>
  );
}

/** Scroll the page so a thread's text sits in the part of the screen the sheet leaves free. */
function showAboveSheet(editor: BlockNoteEditor<any, any, any>, id: string, sheet: HTMLElement) {
  const at = editor.getExtension(CommentsExtension)?.store.state.threadPositions.get(id);
  const view = editor.prosemirrorView;
  if (!at || !view) return;
  let el: Element | null = null;
  try {
    const node = view.domAtPos(at.from).node;
    el = node instanceof Element ? node : node.parentElement;
  } catch {
    return;
  }
  const scroller = el?.closest<HTMLElement>(".lit-scroller");
  if (!el || !scroller) return;
  const r = el.getBoundingClientRect();
  if (!r.width && !r.height) return;
  const top = scroller.getBoundingClientRect().top;
  const vv = window.visualViewport;
  const bottom = (vv ? vv.offsetTop + vv.height : window.innerHeight) - sheet.offsetHeight;
  if (r.top >= top + 8 && r.bottom <= bottom - 8) return;
  const room = bottom - top;
  scroller.scrollBy({ top: r.top - (top + Math.max(8, (room - r.height) / 3)), behavior: "smooth" });
}

/** A thread in a list (panel, under the title): focusing it selects it, which shows its reply box. */
function ThreadItem({ thread, referenceText, orphaned, margin, onShowText }: { thread: ThreadData; referenceText?: string; orphaned?: boolean; margin?: boolean; onShowText?: () => void }) {
  const comments = useExtension(CommentsExtension);
  const editor = useBlockNoteEditor<any, any, any>();
  const selectedThreadId = useExtensionState(CommentsExtension, { selector: (s) => s.selectedThreadId });
  const onFocus = useCallback(
    (event: FocusEvent) => {
      // Focus in a menu or picker of the thread (drawn elsewhere, it reaches here through React) is not focus in the thread.
      if (!event.currentTarget.contains(event.target as Node)) return;
      if ((event.target as HTMLElement).closest(".bn-action-toolbar, .lit-comment-actions, .lit-thread-show")) return;
      if (comments.store.state.selectedThreadId === thread.id) return;
      // Without moving the page while its text is in view.
      selectThread(editor, thread.id);
    },
    [comments, editor, thread.id],
  );
  const onBlur = useCallback(
    (event: FocusEvent) => {
      // A margin card stays selected until a press elsewhere or Esc (a question about its reply takes the focus meanwhile).
      if (margin) return;
      const next = event.relatedTarget as HTMLElement | null;
      // "Show in page" of another thread selects that one itself, after the list closes. A question about
      // this thread's reply ("Discard this comment?") takes the focus only for a moment.
      if (!next || next.closest(".bn-action-toolbar, .lit-comment-actions, .lit-thread-show, .lit-confirm-backdrop") || inPopup(next)) return;
      if (!event.currentTarget.contains(next)) comments.selectThread(undefined);
    },
    [comments, margin],
  );
  const thread_ = (
    <Thread
      thread={thread}
      selected={thread.id === selectedThreadId}
      referenceText={referenceText}
      orphaned={orphaned}
      onFocus={onFocus}
      onBlur={onBlur}
      tabIndex={0}
      inline
      margin={margin}
      onShowText={onShowText}
      // A card at rest shows the first and the last comment; selected, all of them.
      maxCommentsBeforeCollapse={margin ? 2 : undefined}
    />
  );
  if (!margin) return thread_;
  // Escape in a margin card (outside a reply being written) unselects it and goes back to the text.
  return (
    <div
      onKeyDown={(e) => {
        if (e.key !== "Escape" || e.defaultPrevented || isComposing(e.nativeEvent)) return;
        // Esc in a menu or picker of the card (drawn elsewhere) closes only that.
        if (!e.currentTarget.contains(e.target as Node)) return;
        // A reply being written, or a comment being edited, keeps it.
        const reply = (e.target as HTMLElement).closest(".bn-thread-composer");
        if (isTypingTarget(e.target) && (!reply || reply.textContent?.trim())) return;
        e.preventDefault();
        comments.selectThread(undefined);
        editor.focus();
      }}
      // A plain click on a card (not a drag to select its text, not a button) puts the cursor in its reply box.
      onClick={(e) => {
        const card = e.currentTarget;
        // A click in the card's menus or pickers (drawn elsewhere, it reaches here through React) is not a click on the card.
        if (!card.contains(e.target as Node) || inPopup(e.target)) return;
        if ((e.target as Element).closest("button, a, [contenteditable=true], .lit-comment-actions")) return;
        if (!window.getSelection()?.isCollapsed) return;
        // Without scrolling: the card is moving into place beside its text.
        quietReplyScroll();
        requestAnimationFrame(() => card.querySelector<HTMLElement>(".bn-thread-composer [contenteditable=true]")?.focus({ preventScroll: true }));
      }}
    >
      {thread_}
    </div>
  );
}

type Filter = "open" | "resolved";
const FILTERS: { id: Filter; label: string }[] = [
  { id: "open", label: "Open" },
  { id: "resolved", label: "Resolved" },
];

function referenceText(editor: BlockNoteEditor<any, any, any>, pos: { from: number; to: number } | undefined, deleted: string) {
  if (!pos) return deleted;
  return editor.transact((tr) => (tr.doc.nodeSize < pos.to ? "" : tr.doc.textBetween(pos.from, pos.to, " ")));
}

/**
 * The comments panel: every discussion of the page down the right side, with a filter
 * between Open and Resolved comments. Resolved threads can be reopened here.
 */
function Panel({ onClose }: { onClose?: () => void }) {
  const editor = useBlockNoteEditor<any, any, any>();
  const dict = useDictionary();
  const threads = useThreads();
  const threadPositions = useExtensionState(CommentsExtension, { selector: (s) => s.threadPositions });
  const [filter, setFilter] = useState<Filter>("open");
  const menu = useAnchor<HTMLButtonElement>();
  // On a phone the list covers the page: "Show in page" closes it and opens the thread at its text.
  const phone = usePhone();
  const showText = useCallback(
    (id: string) => {
      onClose?.();
      requestAnimationFrame(() => selectThread(editor, id));
    },
    [onClose, editor],
  );
  // The panel starts right under the top bar (and any banner above the page).
  const aside = useRef<HTMLElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const top = aside.current?.closest(".lit-scroller")?.getBoundingClientRect().top;
    if (top !== undefined) aside.current!.style.setProperty("--lit-threads-top", `${Math.round(top)}px`);
    const active = document.activeElement;
    if (active === document.body || active?.matches('button[title="View all comments"]')) {
      opener.current = active as HTMLElement;
      aside.current?.focus({ preventScroll: true });
    }
  }, []);
  const comments = useExtension(CommentsExtension);
  const asking = useRef(false);
  /** Esc (or Android's Back) on a phone: close the list, asking first if a reply in it has text. */
  const closeOnPhone = useCallback(() => {
    if (asking.current) return;
    const done = () => {
      // Its thread would open over the page as a sheet once the list is gone.
      comments.selectThread(undefined);
      onClose?.();
    };
    const written = [...(aside.current?.querySelectorAll(".bn-thread-composer .lit-composer-field") ?? [])].some((f) => f.textContent?.trim());
    if (!written) return done();
    asking.current = true;
    void askToConfirm({ message: "Discard this comment?", confirmLabel: "Discard", cancelLabel: "Keep writing" }).then((discard) => {
      asking.current = false;
      if (discard) done();
    });
  }, [comments, onClose]);
  // On a phone the list covers the page, so Esc closes it with the focus anywhere (also on the page itself,
  // where Android's Back sends it), unless a menu or a question is open over it.
  useEffect(() => {
    if (!phone) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || isComposing(e)) return;
      if (e.target !== document.body && e.target !== document.documentElement && e.target !== document) return;
      if (menu.anchor || document.querySelector(".lit-popover, .lit-modal-backdrop, .lit-confirm-backdrop")) return;
      e.preventDefault();
      e.stopPropagation();
      closeOnPhone();
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [phone, menu.anchor, closeOnPhone]);

  const list = useMemo(() => {
    const all = [...threads.values()].filter((t) => !t.deletedAt && t.comments.some((c) => c.body) && t.resolved === (filter === "resolved"));
    // Page comments first (oldest first), then in the order of the text they are on.
    const order = (t: ThreadData) => (isPageThread(t) ? -1 : threadPositions.get(t.id)?.from ?? Number.MAX_SAFE_INTEGER);
    all.sort((a, b) => order(a) - order(b) || a.createdAt.getTime() - b.createdAt.getTime());
    return all.map((thread) => {
      const pos = threadPositions.get(thread.id);
      const page = isPageThread(thread);
      return { thread, orphaned: !page && !pos, referenceText: page ? undefined : referenceText(editor, pos, dict.comments.deleted_reference_text) };
    });
  }, [threads, threadPositions, filter, editor, dict]);

  return (
    <aside
      className="lit-threads"
      aria-label="Comments"
      ref={aside}
      tabIndex={-1}
      // On a phone, Esc in a reply box closes the list: caught before the box's editor, which takes Esc for itself.
      // (Editing a comment, and the @ menu, keep their Esc.)
      onKeyDownCapture={(e) => {
        if (!phone || e.key !== "Escape" || isComposing(e.nativeEvent) || menu.anchor) return;
        const target = e.target as Element;
        if (!e.currentTarget.contains(target) || !target.closest?.(".bn-thread-composer")) return;
        if (document.querySelector(".bn-suggestion-menu, .lit-confirm-backdrop")) return;
        e.preventDefault();
        e.stopPropagation();
        closeOnPhone();
      }}
      onKeyDown={e => {
        if (e.key !== "Escape" || e.defaultPrevented || isComposing(e.nativeEvent)) return;
        if (menu.anchor || !e.currentTarget.contains(e.target as Node)) return;
        // On a phone Back sends Esc with the focus where it is, often a reply box: close the list (asking
        // first if a reply has text). Editing a comment takes its Esc before this.
        if (phone) {
          e.preventDefault();
          e.stopPropagation();
          return closeOnPhone();
        }
        if (isTypingTarget(e.target)) return;
        e.preventDefault();
        e.stopPropagation();
        onClose?.();
        opener.current?.focus({ preventScroll: true });
      }}
    >
      <div className="lit-threads-head">
        <span className="lit-threads-title">Comments</span>
        <button
          type="button"
          className={`lit-threads-filter ${menu.anchor ? "lit-active" : ""}`}
          title="Filter comments"
          aria-haspopup="menu"
          onClick={menu.open}
        >
          {filter === "open" ? "Open" : "Resolved"}
          <I.ChevronDown size={12} />
        </button>
        <button type="button" className="lit-icon-btn lit-threads-close" title="Close" aria-label="Close comments" onClick={onClose}>
          <I.Close />
        </button>
      </div>
      {menu.anchor && (
        <Popover anchor={menu.anchor} onClose={menu.close} width={200} placement="bottom-end" className="lit-threads-filter-menu">
          {FILTERS.map((f) => (
            <MenuItem
              key={f.id}
              label={`${f.label} comments`}
              hint={filter === f.id ? "✓" : undefined}
              active={filter === f.id}
              onClick={() => {
                setFilter(f.id);
                menu.close();
              }}
            />
          ))}
        </Popover>
      )}
      <div className="bn-threads-sidebar lit-threads-list" data-filter={filter}>
        {/* The comments' menus and emoji picker open out of the panel: drawn in the page's scroller they were cut off at its edge, under the panel. */}
        <PortalElementOverride target={document.body}>
          {list.map((t) => (
            <ThreadItem
              key={t.thread.id}
              thread={t.thread}
              referenceText={t.referenceText}
              orphaned={t.orphaned}
              onShowText={phone && t.referenceText && !t.orphaned ? () => showText(t.thread.id) : undefined}
            />
          ))}
        </PortalElementOverride>
        {!list.length && (
          <div className="lit-threads-empty">
            {filter === "open" ? "No open comments yet. Select text and press Comment, or add a comment at the top of the page." : "No resolved comments."}
          </div>
        )}
      </div>
    </aside>
  );
}

/**
 * Page-level comments, under the title: the open discussions about the page as a
 * whole, and a box to add one. "Add comment" above the title opens the box on a page without any.
 */
function Discussion({ offerComment }: { offerComment?: boolean }) {
  const { pageId, me } = useCtx();
  const dict = useDictionary();
  const comments = useExtension(CommentsExtension);
  const threads = useThreads();
  const [composing, setComposing] = useState(false);
  const canComment = comments.threadStore.auth.canCreateThread();

  const editor = useCreateBlockNote({
    trailingBlock: false,
    dictionary: { ...dict, placeholders: { emptyDocument: dict.placeholders.new_comment } },
    schema: comments.commentEditorSchema,
    extensions: [
      CommentEditorSubmitExtension({
        submitOnEnter: comments.submitOnEnter,
        onSubmit: async (ed) => {
          await comments.threadStore.createThread({ initialComment: { body: ed.document }, metadata: { pageLevel: true } });
          ed.removeBlocks(ed.document);
        },
      }),
    ],
  } as any);

  // Focus as soon as the composer mounts. Waiting a frame can lose the
  // first keystrokes or send them to the page editor.
  useLayoutEffect(() => {
    if (composing && canComment) editor.focus();
  }, [composing, canComment, editor]);

  useEffect(() => {
    const on = (e: Event) => {
      if ((e as CustomEvent<{ pageId: string }>).detail?.pageId !== pageId || !canComment) return;
      if (composing) editor.focus();
      else setComposing(true);
    };
    window.addEventListener("literacy:page-comment", on);
    return () => window.removeEventListener("literacy:page-comment", on);
  }, [pageId, editor, canComment, composing]);

  // Opened by a database row's "Comment" (?comment=1): start a comment on the page right away.
  useEffect(() => {
    if (!canComment || new URLSearchParams(location.search).get("comment") !== "1") return;
    setComposing(true);
  }, [pageId, canComment]);

  const list = useMemo(
    () =>
      [...threads.values()]
        .filter((t) => isPageThread(t) && !t.resolved && !t.deletedAt && t.comments.some((c) => c.body))
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime()),
    [threads],
  );
  // On a phone, a selected discussion's "Reply…" box would sit right on an empty "Add a comment…" box: one at a time.
  const phone = usePhone();
  const selectedId = useExtensionState(CommentsExtension, { selector: (s) => s.selectedThreadId });
  const newEmpty = useEditorState({ editor, selector: ({ editor }) => editor.isEmpty });
  const replying = phone && newEmpty !== false && list.some((t) => t.id === selectedId);
  const showBox = canComment && (composing || list.length > 0) && !replying;
  if (!list.length && !showBox && !(offerComment && canComment)) return null;
  return (
    <section
      className="lit-page-discussion"
      aria-label="Page comments"
      // Typing here never reaches the page editor around it.
      onKeyDown={(e) => {
        if (e.key === "Escape" && editor.isEmpty && !list.length) setComposing(false);
      }}
    >
      <h2 className="lit-discussion-heading">Discussions</h2>
      {list.map((t) => (
        <ThreadItem key={t.id} thread={t} />
      ))}
      {showBox ? (
        <div className="lit-page-discussion-new">
          <Composer editor={editor} />
        </div>
      ) : !list.length && (
        <button className="lit-discussion-prompt" aria-label="Add comment" onClick={() => startPageComment(pageId)}>
          <Avatar user={me} />
          {dict.placeholders.new_comment}
        </button>
      )}
    </section>
  );
}

// ---------- threads in the right margin ----------

/** Room the margin takes beside the text (gap + card), as in comments.css (--lit-margin-col). */
const MARGIN_GAP = 48;
/** The selected thread (or a new comment) stands out of the column to the left by this much (as .lit-margin-card.lit-active). */
const POP = 20;
/** Below this page width (the scroller's) there is no room for the margin: bubbles and floating threads instead. */
const MARGIN_MIN_WIDTH = 1040;
const NEW = "__new";

/** The margin column of the editor's page. */
function marginHost(editor: BlockNoteEditor<any, any, any>) {
  return (editor.domElement as HTMLElement | undefined)?.closest(".lit-editor-wrap")?.querySelector<HTMLElement>(":scope > .lit-margin-threads") ?? null;
}

/** Where the margin layout put the new-comment box, per editor (px below the column's top). */
const newCardTop = new WeakMap<object, number>();

/** Floating UI middleware: the new-comment box goes in the margin, where the layout makes room for it. */
function toMargin(editor: BlockNoteEditor<any, any, any>) {
  return {
    name: "litMargin",
    fn: ({ rects, elements }: { rects: { reference: { x: number; y: number } }; elements: { reference: { getBoundingClientRect(): { left: number; top: number } } } }) => {
      const host = marginHost(editor);
      if (!host) return {};
      // Floating UI's coordinates differ from the viewport's by a fixed offset.
      const ref = elements.reference.getBoundingClientRect() as { left: number; top: number };
      const dx = ref.left - rects.reference.x;
      const dy = ref.top - rects.reference.y;
      const box = host.getBoundingClientRect();
      const top = newCardTop.get(editor);
      return { x: box.left - POP - dx, y: top === undefined ? rects.reference.y : box.top + top - dy };
    },
  };
}

/**
 * Open comments on the text, as cards in the right margin beside it, all the time (on wide pages).
 * The selected one stands out with its reply box. The page makes room for the column.
 */
function MarginThreads() {
  const { panelOpen, setMargin, threadDraft } = useCtx();
  const editor = useBlockNoteEditor<any, any, any>();
  const threads = useThreads();
  const state = useExtensionState(CommentsExtension, { selector: (s) => s });
  const host = useRef<HTMLDivElement>(null);
  const [wide, setWide] = useState(false);
  const [anchors, setAnchors] = useState<Map<string, number>>(() => new Map());
  const [heights, setHeights] = useState<Map<string, number>>(() => new Map());
  const [min, setMin] = useState(0);
  const pending = !!state.pendingComment;
  const selection = useEditorState({ editor, selector: ({ editor: e }) => (pending ? e.prosemirrorState.selection.from : -1) });

  // Room for the margin: the page's width (it changes with the window and the sidebar).
  useEffect(() => {
    const scroller = host.current?.closest(".lit-scroller");
    if (!scroller || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => setWide(scroller.clientWidth >= MARGIN_MIN_WIDTH));
    ro.observe(scroller);
    return () => ro.disconnect();
  }, []);

  const open = useMemo(
    () => [...threads.values()]
      .filter((t) => !t.deletedAt && !t.resolved && !isPageThread(t) && t.comments.some((c) => c.body) && state.threadPositions.has(t.id))
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime()),
    [threads, state.threadPositions],
  );
  const on = wide && !panelOpen && (open.length > 0 || pending);
  useLayoutEffect(() => setMargin(on), [on, setMargin]);
  useEffect(() => () => setMargin(false), [setMargin]);

  // Each thread's text: how far down the page it starts (in a folded section, its heading).
  const measure = useCallback(() => {
    const root = editor.domElement as HTMLElement | undefined;
    const base = host.current?.getBoundingClientRect().top;
    if (!root || base === undefined) return;
    const next = new Map<string, number>();
    for (const t of open) {
      const mark = root.querySelector<HTMLElement>(`.bn-thread-mark[data-bn-thread-id="${CSS.escape(t.id)}"]:not([data-orphan])`);
      if (!mark) continue;
      const block = mark.closest<HTMLElement>(".bn-block-outer");
      const cover = headingFolds(editor).cover(block?.getAttribute("data-id") ?? "");
      const shown = cover ? root.querySelector<HTMLElement>(`.bn-block-outer[data-id="${CSS.escape(cover)}"] .bn-block-content`) : mark;
      if (shown) next.set(t.id, Math.round(shown.getBoundingClientRect().top - base));
    }
    // Cards may rise beside the title, up to the top of the page.
    const scroller = host.current!.closest<HTMLElement>(".lit-scroller");
    if (scroller) setMin(Math.min(0, Math.round(scroller.getBoundingClientRect().top - base - scroller.scrollTop + 16)));
    if (pending) {
      try {
        const from = editor.prosemirrorView.state.selection.from;
        next.set(NEW, Math.round(editor.prosemirrorView.coordsAtPos(from).top - base));
      } catch {}
    }
    setAnchors((old) => (JSON.stringify([...old]) === JSON.stringify([...next]) ? old : next));
  }, [editor, open, pending]);

  useLayoutEffect(() => {
    if (!on) return;
    const frame = requestAnimationFrame(measure);
    return () => cancelAnimationFrame(frame);
  }, [on, measure, state.threadPositions, selection]);
  useEffect(() => {
    const root = editor.domElement as HTMLElement | undefined;
    if (!on || !root || typeof ResizeObserver === "undefined") return;
    let frame = 0;
    const ro = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(measure);
    });
    ro.observe(root);
    return () => {
      cancelAnimationFrame(frame);
      ro.disconnect();
    };
  }, [editor, measure, on]);

  // Card heights (a selected card grows by its reply box), and the new-comment box's.
  const cardRo = useMemo(() => typeof ResizeObserver === "undefined" ? null : new ResizeObserver((entries) => {
    setHeights((old) => {
      const next = new Map(old);
      for (const e of entries) {
        const id = (e.target as HTMLElement).dataset.card;
        if (id) next.set(id, Math.round((e.target as HTMLElement).offsetHeight));
      }
      return next;
    });
  }), []);
  useEffect(() => () => cardRo?.disconnect(), [cardRo]);
  useEffect(() => {
    if (!pending || !on || !cardRo) return;
    // The box mounts a moment after the comment starts.
    let box: HTMLElement | null = null;
    let frame = 0;
    let tries = 0;
    const find = () => {
      box = (editor.domElement as HTMLElement | undefined)?.ownerDocument.querySelector<HTMLElement>(".lit-margin-composer") ?? null;
      if (box) {
        box.dataset.card = NEW;
        cardRo.observe(box);
      } else if (tries++ < 60) frame = requestAnimationFrame(find);
    };
    find();
    return () => {
      cancelAnimationFrame(frame);
      if (box) cardRo.unobserve(box);
    };
  }, [pending, cardRo, on, editor]);
  const cardRef = useCallback((el: HTMLDivElement | null) => {
    if (el) cardRo?.observe(el);
  }, [cardRo]);

  const cards: Card[] = open.filter((t) => anchors.has(t.id)).map((t, i) => ({ id: t.id, anchor: anchors.get(t.id)!, order: i }));
  if (pending && anchors.has(NEW)) cards.push({ id: NEW, anchor: anchors.get(NEW)!, order: -1 });
  const selected = pending ? NEW : state.selectedThreadId;
  const tops = placeCards(cards, heights, selected, min);
  if (tops.has(NEW)) newCardTop.set(editor, tops.get(NEW)!);
  else newCardTop.delete(editor);

  return (
    <DraftContext.Provider value={threadDraft}>
    <div className={`lit-margin-threads ${on ? "lit-on" : ""}`} ref={host} contentEditable={false} aria-label={on ? "Comments" : undefined} role={on ? "complementary" : undefined}>
      {on && open.map((t) => tops.has(t.id) && (
        <div
          key={t.id}
          ref={cardRef}
          data-card={t.id}
          className={`lit-margin-card ${t.id === selected ? "lit-active" : ""} ${pushedOut(tops.get(t.id)!, min) ? "lit-pushed-out" : ""}`}
          style={{ top: tops.get(t.id) }}
        >
          <ThreadItem thread={t} margin />
        </div>
      ))}
    </div>
    </DraftContext.Provider>
  );
}

type Marker = { blockId: string; top: number; left: number; threadIds: string[]; count: number };

/**
 * Comment bubbles in the right margin: one per block
 * that has open comments, with the number of comments. A click opens the discussion.
 */
function MarginMarkers() {
  const { margin } = useCtx();
  if (margin) return null;
  return <MarginBubbles />;
}

function MarginBubbles() {
  const editor = useBlockNoteEditor<any, any, any>();
  const comments = useExtension(CommentsExtension);
  const threads = useThreads();
  const state = useExtensionState(CommentsExtension, { selector: (s) => s });
  const host = useRef<HTMLDivElement>(null);
  const [markers, setMarkers] = useState<Marker[]>([]);

  const measure = useCallback(() => {
    const root = editor.domElement as HTMLElement | undefined;
    const box = host.current?.parentElement;
    if (!root || !box) return;
    const base = box.getBoundingClientRect().top;
    const margin = host.current!.getBoundingClientRect().left;
    const page = box.closest(".lit-scroller")?.getBoundingClientRect();
    const byBlock = new Map<string, Marker>();
    for (const el of root.querySelectorAll<HTMLElement>(".bn-thread-mark:not([data-orphan])")) {
      const id = el.getAttribute("data-bn-thread-id");
      const thread = id ? threads.get(id) : undefined;
      const block = el.closest<HTMLElement>(".bn-block-outer");
      const cover = headingFolds(editor).cover(block?.getAttribute("data-id") ?? "");
      // Comments in a folded section show on its heading. Opening one unfolds the section.
      const shown = cover ? root.querySelector<HTMLElement>(`.bn-block-outer[data-id="${CSS.escape(cover)}"]`) : block;
      const blockId = shown?.getAttribute("data-id");
      if (!id || !thread || thread.resolved || thread.deletedAt || !shown || !blockId) continue;
      let m = byBlock.get(blockId);
      if (!m) {
        const content = shown.querySelector<HTMLElement>(".bn-block-content") ?? shown;
        // Beside a table that reaches into the margin, as far as the page has room.
        const table = content.querySelector(".tableWrapper")?.getBoundingClientRect().right ?? 0;
        const left = Math.max(0, Math.round(Math.min(table, (page?.right ?? 0) - 48) - margin));
        byBlock.set(blockId, (m = { blockId, top: Math.round(content.getBoundingClientRect().top - base), left, threadIds: [], count: 0 }));
      }
      if (!m.threadIds.includes(id)) {
        m.threadIds.push(id);
        m.count += thread.comments.filter((c) => c.body).length;
      }
    }
    const next = [...byBlock.values()];
    setMarkers((old) => (JSON.stringify(old) === JSON.stringify(next) ? old : next));
  }, [editor, threads]);

  // After every change of the text, the marks or the threads; and when the layout moves.
  useLayoutEffect(() => {
    const frame = requestAnimationFrame(measure);
    return () => cancelAnimationFrame(frame);
  }, [measure, state.threadPositions]);
  useEffect(() => {
    const root = editor.domElement as HTMLElement | undefined;
    if (!root || typeof ResizeObserver === "undefined") return;
    let frame = 0;
    const ro = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(measure);
    });
    ro.observe(root);
    const page = root.closest(".lit-scroller");
    if (page) ro.observe(page);
    return () => {
      cancelAnimationFrame(frame);
      ro.disconnect();
    };
  }, [editor, measure]);

  return (
    <div className="lit-comment-markers" ref={host} contentEditable={false}>
      {markers.map((m) => {
        const selected = !!state.selectedThreadId && m.threadIds.includes(state.selectedThreadId);
        return (
          <button
            key={m.blockId}
            type="button"
            className={`lit-comment-marker ${selected ? "lit-active" : ""}`}
            style={{ top: m.top, left: m.left }}
            title={`${m.count} comment${m.count === 1 ? "" : "s"}`}
            aria-label={`${m.count} comment${m.count === 1 ? "" : "s"}`}
            data-block-id={m.blockId}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              const i = state.selectedThreadId ? m.threadIds.indexOf(state.selectedThreadId) : -1;
              // Beside its text: the page stays where it is.
              selectThread(editor, m.threadIds[(i + 1) % m.threadIds.length]);
            }}
          >
            <I.Comment size={14} />
            <span>{m.count}</span>
          </button>
        );
      })}
    </div>
  );
}

/** Works out whether the page has comments by others that this person has not seen yet. */
function UnreadTracker() {
  const { pageId, me, panelOpen, margin } = useCtx();
  const shown = panelOpen || margin;
  const threads = useThreads();
  const latest = useMemo(() => {
    let at = 0;
    for (const t of threads.values()) {
      if (t.deletedAt || t.resolved) continue;
      for (const c of t.comments) if (c.body && c.userId !== me.id) at = Math.max(at, c.createdAt.getTime());
    }
    return at;
  }, [threads, me.id]);
  useEffect(() => {
    if (shown && latest) markSeen(me.id, pageId, latest);
    publishUnread(pageId, latest > seenAt(me.id, pageId));
  }, [pageId, me.id, latest, shown]);
  useEffect(() => () => publishUnread(pageId, false), [pageId]);
  return null;
}

/** The red dot on the top bar's comment icon while the page has unread comments. */
export function CommentsUnreadDot({ pageId }: { pageId: string | undefined }) {
  return useUnreadComments(pageId) ? <span className="lit-comments-dot" aria-label="Unread comments" /> : null;
}

/** Our drawing of comments for everything inside (composer, threads), plus the @ menu of comment boxes. */
function Shells({ children }: { children: ReactNode }) {
  const base = useComponentsContext();
  const value = useMemo(
    () => base && { ...base, Comments: { ...base.Comments, Comment: CommentShell, Editor: makeCommentEditor(base.Comments.Editor) } },
    [base],
  );
  return value ? <ComponentsContext.Provider value={value}>{children}</ComponentsContext.Provider> : <>{children}</>;
}

/**
 * Wraps the comment UI of a page's editor. `showPanel` opens the comments panel. A link to a
 * discussion (?thread=...) opens it once the page is there.
 */
export function CommentsProvider({
  pageId,
  me,
  users,
  showPanel,
  children,
}: {
  pageId: string;
  me: User;
  users: User[];
  showPanel: boolean;
  children: ReactNode;
}) {
  const [margin, setMargin] = useState(false);
  const threadDraft = useRef<BlockNoteEditor<any, any, any> | null>(null);
  const ctx = useMemo(() => ({ pageId, me, users, panelOpen: showPanel, margin, setMargin, threadDraft }), [pageId, me, users, showPanel, margin]);
  useEffect(() => {
    const threadId = new URLSearchParams(location.search).get("thread");
    if (threadId) focusInPage(pageId, { blockId: null, threadId });
  }, [pageId]);
  return (
    <CommentsContext.Provider value={ctx}>
      <CommentMentions pageId={pageId}>
        <Shells>{children}</Shells>
      </CommentMentions>
    </CommentsContext.Provider>
  );
}

/** Page-level comments and the margin bubbles: rendered at the top of the editor column. */
export function CommentsInPage({ offerComment }: { offerComment?: boolean }) {
  return (
    <>
      <Discussion offerComment={offerComment} />
      <MarginThreads />
      <MarginMarkers />
      <UnreadTracker />
    </>
  );
}

/** The comments panel (when open). */
export function CommentsPanel({ onClose }: { onClose?: () => void }) {
  const { panelOpen } = useCtx();
  return panelOpen ? <Panel onClose={onClose} /> : null;
}
