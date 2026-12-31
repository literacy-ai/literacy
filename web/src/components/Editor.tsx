import { calendarDay, calendarZone } from "../../../shared/calendar";
import { deviceZone, isReminder, parseWhen, wallClock, type Reminder } from "../../../shared/reminders";
import { deferredSave } from "../lib/saveTracker";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type * as Y from "yjs";
import type { HocuspocusProvider } from "@hocuspocus/provider";
import { NodeSelection, TextSelection, type Transaction } from "prosemirror-state";
import { SideMenuExtension, SuggestionMenu, TableHandlesExtension } from "@blocknote/core/extensions";
import { CollaborationExtension, RESTYjsThreadStore, YjsThreadStore } from "@blocknote/core/yjs";
import { CommentsExtension, DefaultThreadStoreAuth } from "@blocknote/core/comments";
import { en } from "@blocknote/core/locales";
import {
  BlockNoteViewEditor,
  EmojiPickerController,
  FilePanelController,
  FormattingToolbarController,
  LinkToolbarController,
  SideMenuController,
  SuggestionMenuController,
  TableHandlesController,
  useCreateBlockNote,
  useExtension,
  useExtensionState,
  type DefaultReactSuggestionItem,
} from "@blocknote/react";
import { BlockNoteView } from "@blocknote/mantine";
import "katex/dist/katex.min.css";
import { schema, commentSchema, DOC_FRAGMENT, THREADS_MAP, setUserResolver } from "../../../shared/schema";
import { TableDirection } from "../lib/tableDirection";
import { UI_EVENT, dateLabel, dayString, type UIRequest } from "../../../shared/blocks";
import type { AccessLevel, User } from "../../../shared/types";
import { createPage, queryClient, keys, treeNode, uploadFile, type Bootstrap } from "../lib/api";
import { backgroundClick, currentPageId, navigate, onNavigate, openPage, pageHref } from "../lib/router";
import { editorPageTarget, openHref } from "../lib/openEditorLink";
import { useResolvedTheme } from "../lib/theme";
import { I, PageIcon } from "./Icons";
import { createAndOpen } from "./Sidebar";
import { toast } from "./Toast";
import { copyBlockLink } from "./PageMenu";
import { EditorKeysExtension, editorKeys } from "../lib/editorKeys";
import { keysOf } from "../lib/commands";
import { HeadingFoldsExtension, headingFolds, revealBlock } from "../lib/headingFolds";
import { forgetEditor } from "../lib/undo";
import { SyncSelectionGuardExtension } from "../lib/syncSelectionGuard";
import { atLeast, editorMode, useAccessQuery } from "../features/sharing/access";
import { LoadingBody, LoadError, useLoadedData } from "./LoadingBody";
import { acquireDoc, releaseDoc, type DocEntry } from "../lib/collab";
import { bindGlobalShortcuts, hintOf, isTypingTarget } from "../lib/shortcuts";
import { onEditorFocus, onTitleSplit, takeEditorFocus, takeTitleSplit } from "../lib/editorFocus";
import { peopleItems } from "../features/inbox/mentions";
import { pdfEditor } from "../features/pdf/snapshot";
import { RowTemplateChoice } from "../features/database/lazy";
import { openThreadOf, threadsAtClick, typingOnPhone } from "../features/comments/threadCycle";
import { CommentsInPage, CommentsPanel, CommentsProvider, NewComment, OpenThread, checkBeforeWriting, commentDictionary, trackSending } from "../features/comments/Comments";
import { BI } from "./editor/blockTypes";
import { BlockMenu, type BlockEdit } from "./editor/BlockMenu";
import { ImageCrop } from "./editor/ImageCrop";
import { FilePreview } from "./editor/FilePreview";
import { EditorHistoryExtension } from "./editor/history";
import { useBlockSelection } from "./editor/blockSelection";
import { pageLinkParagraph } from "../lib/linkFormatting";
import { isPhone, usePhone } from "../lib/phone";
import { phoneMenuOptions } from "./editor/phoneMenu";
import { useFindEditor, flashBlock } from "./editor/PageFind";
import { EditorLinkToolbar, LinkMenu } from "./editor/LinkMenu";
import { EditLink, type LinkToEdit } from "./editor/EditLink";
import { canEmbedLink, displayLink, inlineLink, linkPreview, ownPageId, pastedPreview, type LinkRange } from "./editor/LinkDisplay";
import { findPages, pageItem, uniqueTitles } from "../features/search/pagePicker";
import { PageReferences, ReferencePicker, type ReferenceRequest } from "./editor/PageReferences";
import { SubpagesFooter } from "./editor/SubpagesFooter";
import { usePageDrop } from "./editor/pageDrop";
import { attachmentClick, blockAttachment, imageUrl, inlineImage, uploadAttachment, type Attachment } from "./editor/attachments";
import { LitSideMenu } from "./editor/SideMenu";
import { EditorContextMenu, LitFormattingToolbar, useInlineToolbar, ToolbarContext, type ToolbarUI } from "./editor/Toolbar";
import { LitExtendButton, LitTableCellButton, LitTableHandle } from "./editor/TableMenu";
import { LAST_LANGUAGE, slashItems, type SlashContext } from "./editor/slash";
import { cutComments } from "../lib/cutComments";
import { watchSeenThread } from "../features/inbox/data";
import type { EditorView } from "prosemirror-view";
import {
  BlockTypePopup,
  CellAlignPopup,
  ImageAlignPopup,
  CalloutIconPopup,
  CodeMenuPopup,
  DatePopup,
  EmbedPopup,
  EquationPopup,
  LanguagePopup,
  LinkPopup,
  PasteMenu,
  MediaPasteMenu,
  TextColorPopup,
  inlinePos,
  removeInline,
  updateInline,
} from "./editor/popups";

export type Presence = { clientId: number; userId?: string; name: string; color: string; avatar?: string | null };

// Person mentions (@Name) show the person's current name.
setUserResolver((id) => queryClient.getQueryData<Bootstrap>(keys.bootstrap)?.users.find((u) => u.id === id));

/**
 * The editor's popovers (slash and @ menus, toolbars, block handle, comment boxes) show and
 * hide at once. BlockNote fades them in and out over 250ms, and a closing
 * menu stays on screen as a fading copy over the block that just changed. They still stay
 * hidden for their first frame, while they are being placed.
 */
const INSTANT = { useTransitionStylesProps: { duration: 0 }, useTransitionStatusProps: { duration: 0 } };

/**
 * Centers the block handle on the first line of the block's text. BlockNote
 * moves it down by fixed amounts made for its own heading sizes, so it sat off the line on
 * headings at the top of a page, code blocks and callouts. Blocks without
 * text or a reference title keep it at the top.
 */
const handleOnFirstLine = {
  name: "litHandleOnFirstLine",
  fn: ({ x, y, elements, rects, placement }: any) => {
    const ref = elements.reference;
    const block: Element | undefined = ref.contextElement ?? (ref instanceof Element ? ref : undefined);
    const content = block?.querySelector(".bn-block-content");
    const title = content?.querySelector<HTMLElement>(".lit-reference > .lit-page-block .lit-page-block-title, .lit-bookmark-title");
    if (title) {
      // Leave 4px beyond the 6px selection highlight. Align wrapped titles on line one.
      const style = getComputedStyle(title);
      const center = title.getBoundingClientRect().top + parseFloat(style.paddingTop) + parseFloat(style.lineHeight) / 2;
      return {
        x: x + (placement.startsWith("right") ? 10 : -10),
        y: y + center - ref.getBoundingClientRect().top - rects.floating.height / 2,
      };
    }
    const text = content?.querySelector<HTMLElement>(".bn-inline-content");
    if (!text) return {};
    const line = parseFloat(getComputedStyle(text).lineHeight) || text.getBoundingClientRect().height;
    // Leave room for the fold arrow when it is on the handle's side (it follows the text direction).
    const arrow = block?.querySelector(":scope > .bn-block > .lit-fold-btn, :scope > .lit-fold-btn");
    const left = !placement.startsWith("right");
    const beside = arrow && content && (arrow.getBoundingClientRect().left < content.getBoundingClientRect().left) === left;
    return { x: beside ? x + (left ? -22 : 22) : x, y: y + text.getBoundingClientRect().top + line / 2 - ref.getBoundingClientRect().top - rects.floating.height / 2 };
  },
};
const SIDE_MENU = { ...INSTANT, useFloatingOptions: { middleware: [handleOnFirstLine] } };
/** Phones: keep the slash and @ menus clear of the keyboard toolbar, with room for a few rows. */
const PHONE_MENU = phoneMenuOptions(INSTANT);

type EditorProps = {
  pageId: string;
  me: User;
  users: User[];
  editable: boolean;
  /** The user's level on the page; fetched when not given (a database row in side peek). */
  access?: AccessLevel;
  /** A locked page: read only for everyone (the server refuses edits), comments still work. */
  locked?: boolean;
  showComments: boolean;
  offerComment?: boolean;
  rowDatabaseId?: string | null;
  onPresence?: (p: Presence[]) => void;
  onCloseComments?: () => void;
};

// Styled link icons sit beside the editable anchor. Follow its current URL
// even after a label edit, without turning a middle click into a plain click.
function backgroundIcon(e: React.MouseEvent) {
  if (!backgroundClick(e) || !(e.target instanceof HTMLImageElement) ||
      !e.target.matches('[data-style-type="linkIcon"] .lit-link-mention-icon')) return false;
  const href = e.target.parentElement?.querySelector("a[href]")?.getAttribute("href");
  if (!href) return false;
  e.preventDefault();
  e.stopPropagation();
  openHref(href, true);
  return true;
}

/**
 * Binds an editor to the page's live document (lib/collab.ts). A page left a moment ago is
 * still connected and up to date, so it shows one frame after its title, with no network wait;
 * a new one binds once the server's copy has arrived.
 */
export function Editor(props: EditorProps) {
  // Can edit writes, Can comment adds comments only (through the server), Can view reads.
  // A new level gets a fresh document (collab.ts): the server ignored any local change made
  // while the page was read-only.
  const access = useAccessQuery(props.pageId, props.access);
  const fetched = useLoadedData(access, props.pageId);
  const level = props.access ?? fetched ?? null;
  const mode = level ? editorMode(level, props.locked) : null;
  // On a locked page, people who can edit still resolve and delete others' comments.
  const threadRole = atLeast(level, "edit") ? "editor" : "comment";
  const [conn, setConn] = useState<DocEntry | null>(null);
  // One more try after the server closed the document (it may have been a passing problem; lost
  // access is refused again, and the page itself then shows that it is gone).
  const [attempt, setAttempt] = useState(0);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!mode) return;
    const boot = queryClient.getQueryData<Bootstrap>(keys.bootstrap);
    const entry = acquireDoc(props.pageId, mode, props.me.id, attempt > 0, boot?.workspace?.id);
    setFailed(false);
    // Bind the editor only once the saved content is in the doc. Binding an
    // empty doc and then receiving the whole page as one remote update breaks
    // y-prosemirror's selection restore ("Position N out of range").
    // No extra frame or timer once the document is ready. A timeout only
    // offers Retry; a late sync can still open the document automatically.
    let timeout = 0;
    const ready = () => {
      clearTimeout(timeout);
      if (!entry.dead) setConn(entry);
    };
    if (entry.everSynced) ready();
    else {
      entry.provider.on("synced", ready);
      timeout = window.setTimeout(() => setFailed(true), 10_000);
    }
    let retry = 0;
    const dead = (reason: "closed" | "denied") => {
      clearTimeout(timeout);
      setConn(null);
      // What the page shows (title, level, or that it is gone) is asked for again.
      void queryClient.invalidateQueries({ queryKey: keys.page(props.pageId) });
      void queryClient.invalidateQueries({ queryKey: ["access", props.pageId] });
      if (reason === "closed" && attempt < 1) retry = window.setTimeout(() => setAttempt((a) => a + 1), 1000);
      else setFailed(true);
    };
    entry.onDead.add(dead);
    return () => {
      clearTimeout(retry);
      clearTimeout(timeout);
      entry.onDead.delete(dead);
      entry.provider.off("synced", ready);
      setConn((c) => (c === entry ? null : c));
      releaseDoc(entry);
    };
  }, [props.pageId, mode, props.me.id, attempt]);
  if (!conn || !mode || conn.pageId !== props.pageId || conn.mode !== mode || conn.dead) {
    const retry = () => {
      if (!mode) void access.refetch();
      else setAttempt(a => a + 1);
    };
    return (
      <div className="lit-editor-wrap">
        <div className="lit-editor lit-loading">
          {(mode ? failed : access.isError || access.isPaused)
            ? <LoadError message="Couldn’t load page content." retry={retry} />
            : <LoadingBody />}
        </div>
      </div>
    );
  }
  return (
    <CollabEditor
      key={conn.doc.guid}
      {...props}
      editable={props.editable && mode === "edit"}
      mode={mode}
      threadRole={threadRole}
      doc={conn.doc}
      provider={conn.provider}
    />
  );
}

/** Thread permissions for people who can only view: they read comments but cannot add or change any. */
class ViewerThreadAuth extends DefaultThreadStoreAuth {
  canCreateThread() {
    return false;
  }
  canAddComment() {
    return false;
  }
  canUpdateComment() {
    return false;
  }
  canDeleteComment() {
    return false;
  }
  canDeleteThread() {
    return false;
  }
  canResolveThread() {
    return false;
  }
  canUnresolveThread() {
    return false;
  }
  canAddReaction() {
    return false;
  }
  canDeleteReaction() {
    return false;
  }
}

/**
 * The selection formatting toolbar. Not while a comment is being written: the composer sits at
 * the selected text, and the toolbar would show right above it (a comment started from the
 * block menu selects the block's text first).
 */
function SelectionToolbar({ toolbar }: { toolbar: () => React.JSX.Element }) {
  useInlineToolbar();
  const composing = useExtensionState(CommentsExtension, { selector: (state) => !!state.pendingComment });
  if (composing) return null;
  return (
    <EditorContextMenu>
      <FormattingToolbarController formattingToolbar={toolbar} floatingUIOptions={INSTANT} />
    </EditorContextMenu>
  );
}

function CollabEditor({
  pageId,
  me,
  users,
  editable,
  showComments,
  offerComment,
  rowDatabaseId,
  onPresence,
  onCloseComments,
  mode,
  threadRole,
  doc,
  provider,
}: EditorProps & { mode: "edit" | "comment" | "view"; threadRole: "editor" | "comment"; doc: Y.Doc; provider: HocuspocusProvider }) {
  const theme = useResolvedTheme();
  const [synced, setSynced] = useState(provider.isSynced);

  useEffect(() => {
    const onSync = () => setSynced(true);
    provider.on("synced", onSync);
    if (provider.isSynced) setSynced(true);
    return () => {
      provider.off("synced", onSync);
    };
  }, [provider]);

  // Who else is on this page.
  useEffect(() => {
    const aw = provider.awareness;
    if (!aw || !onPresence) return;
    const update = () => {
      const list: Presence[] = [];
      aw.getStates().forEach((s: any, clientId: number) => {
        if (clientId === aw.clientID || !s.user) return;
        // userId: sent by each client itself, so only good for showing one avatar per person.
        list.push({ clientId, userId: typeof s.user.id === "string" ? s.user.id : undefined, name: s.user.name, color: s.user.color, avatar: s.user.avatar });
      });
      onPresence(list);
    };
    aw.on("change", update);
    update();
    return () => aw.off("change", update);
  }, [provider, onPresence]);

  // The shortcut extension is created once per editor and it reaches the
  // current React state through this ref.
  // Cut and paste moves comments with their text (lib/cutComments.ts).
  const editorRef = useRef<{ prosemirrorView?: EditorView } | null>(null);
  const cutMarks = useRef(cutComments(() => editorRef.current?.prosemirrorView));
  const handlers = useRef({
    blockMenu: (_ids: string[], _rect: DOMRect) => {},
    addLink: (_anchor: DOMRect) => {},
    turnIntoPage: (_id: string, _text: string) => {},
    pasted: (_url: string, _from: number, _to: number) => {},
  });
  const [reference, setReference] = useState<ReferenceRequest | null>(null);
  const [preview, setPreview] = useState<Attachment | null>(null);
  const [cropId, setCropId] = useState<string | null>(null);
  const [blockMenu, setBlockMenu] = useState<{ ids: string[]; rect: DOMRect } | null>(null);
  const [ui, setUI] = useState<UI | null>(null);
  const phone = usePhone();
  const MENU = phone ? PHONE_MENU : INSTANT;
  const wrapRef = useRef<HTMLDivElement>(null);
  const flushEdits = useRef<() => void>(() => {});
  const insertedFiles = useRef(new WeakSet<File>());
  // BlockNote uploads a pasted batch one file at a time. Remember one choice
  // for the whole paste, without changing drops or the upload picker.
  const pastedFiles = useRef(new WeakMap<File, MediaBatch>());
  const pendingFiles = useRef(new Map<string, { url: string; name: string }>());
  const rememberFiles = (data: DataTransfer | null) => {
    if (data) for (const file of data.files) insertedFiles.current.add(file);
  };

  // Editors write threads straight into the shared document. Commenters' connection is
  // read-only, so their thread changes go through the server, which checks their level.
  const threadStore = useMemo(() => {
    const map = doc.getMap(THREADS_MAP);
    if (mode === "edit") return checkBeforeWriting(new YjsThreadStore(me.id, map, new DefaultThreadStoreAuth(me.id, "editor")));
    if (mode === "comment") return trackSending(new RESTYjsThreadStore(`/api/pages/${pageId}/threads`, {}, map, new DefaultThreadStoreAuth(me.id, threadRole)));
    return new YjsThreadStore(me.id, map, new ViewerThreadAuth(me.id, "comment"));
  }, [doc, me.id, mode, pageId, threadRole]);

  const editor = useCreateBlockNote(
    {
      schema,
      domAttributes: { blockContent: { dir: "auto" } },
      // BlockNote opens links on mouseup, before our click handler can preview
      // or download the attachment. Let attachmentClick handle it exactly once.
      _tiptapOptions: { editorProps: {
        handleClick: (_view: unknown, pos: number, event: MouseEvent) => {
          const link = event.target instanceof Element && event.target.closest<HTMLAnchorElement>("a[href]");
          if (link && editorPageTarget(link.href)) return true;
          if (event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return false;
          if (link && uploadAttachment(link.href)) return true;
          // Commented text opens its most specific comment, like Cmd+Shift+C (BlockNote would
          // open whichever came first in the text). An open one of them stays open.
          const ids = threadsAtClick(editor, pos);
          if (!ids.length) return false;
          // Typing on a phone: the tap only moves the cursor (handled, so BlockNote doesn't open it either).
          if (typingOnPhone()) {
            const view = editor.prosemirrorView;
            if (view) view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, pos)));
            return true;
          }
          if (!ids.includes(editor.getExtension(CommentsExtension)?.store.state.selectedThreadId ?? "")) openThreadOf(editor, ids, ids[0]);
          return true;
        },
      } },
      extensions: [
        TableDirection(),
        CollaborationExtension({
          fragment: doc.getXmlFragment(DOC_FRAGMENT),
          provider: provider as any,
          // id: one avatar per person in the top bar (the extension may set this after our own awareness field).
          user: { id: me.id, name: me.name, color: me.color, avatar: me.avatar } as { name: string; color: string },
          showCursorLabels: "activity",
        }),
        SyncSelectionGuardExtension(),
        EditorHistoryExtension({ pageId }),
        HeadingFoldsExtension({ pageId }),
        EditorKeysExtension({
          onCopyBlockLink: (id) => void copyBlockLink(pageId, id),
          onBlockMenu: (ids, rect) => handlers.current.blockMenu(ids, rect),
          onTurnIntoPage: (id, text) => handlers.current.turnIntoPage(id, text),
          onOpenPage: (id) => openPage(id),
          onAddLink: (anchor) => handlers.current.addLink(anchor),
        }),
        CommentsExtension({
          threadStore,
          // Comments can @mention people and pages (features/inbox/mentions.tsx).
          schema: commentSchema,
          resolveUsers: async (ids: string[]) =>
            ids.map((id) => {
              const u = users.find((x) => x.id === id);
              return {
                id,
                username: u?.name ?? "Unknown",
                avatarUrl: u?.avatar ?? avatarDataUrl(u?.name ?? "?", u?.color ?? "#999"),
              };
            }),
        }),
      ],
      uploadFile: async (file: File, blockId?: string) => {
        // BlockNote passes a block ID here. The server checks the enclosing page.
        const root = editor.domElement;
        const batch = pastedFiles.current.get(file);
        if (batch && blockId && root?.isConnected && editor.isEditable) {
          const block = editor.getBlock(blockId);
          const type = block?.type;
          if (type === "image" || type === "video" || type === "audio") {
            if (!batch.blocks.length) {
              const caret = editor.prosemirrorView.coordsAtPos(editor.prosemirrorState.selection.from);
              setUI({ kind: "mediaPaste", batch, media: batch.multiple ? "multiple" : type,
                anchor: new DOMRect(caret.left, caret.top, 0, caret.bottom - caret.top) });
            }
            batch.blocks.push({ id: blockId, type, name: file.name });
            if (!batch.inline) editor.updateBlock(block, { type: "file", props: { mediaType: type } });
          }
        }
        const url = await uploadFile(file, pageId);
        if (!blockId || !insertedFiles.current.has(file)) return url;
        // Drop and paste already created a file block. Attaching the resulting
        // URL should not turn the first Undo into an empty file placeholder.
        if (root?.isConnected && editor.isEditable) {
          pendingFiles.current.set(blockId, { url, name: file.name });
          attachFile(blockId);
        }
        return {};
      },
      // Apply block type changes in one frame. BlockNote's animations first redraw the
      // block in its old look (its own heading sizes, no list marker) and then grow or shrink
      // the text over 200ms, which reads as a twitch. The CSS transitions are off in styles.css.
      animations: false,
      // Our handles sit outside the unpadded editor. Include the gutter when
      // approaching a block directly from the left.
      sideMenu: { hoverMargin: 64 },
      // Highlight the drop target while dragging a block.
      dropCursor: { color: "color-mix(in srgb, var(--lit-accent) 43%, transparent)", width: 4 },
      dictionary: EDITOR_DICTIONARY,
      tables: { splitCells: true, cellBackgroundColor: true, cellTextColor: true, headers: true },
      // Insert the exact URL first. Only change its presentation after a choice.
      pasteHandler: ({ event, editor: ed, defaultPasteHandler }: any) => {
        const text = (event.clipboardData?.getData("text/plain") ?? "").trim();
        const html = event.clipboardData?.getData("text/html") ?? "";
        const internal = event.clipboardData?.types?.includes("blocknote/html");
        if (!internal && text && /^https?:\/\/\S+$/i.test(text) && ed.prosemirrorState.selection.empty && !/<(img|table|ul|ol|h\d)\b/i.test(html)) {
          const inCode = ed.getTextCursorPosition().block.type === "codeBlock";
          if (!inCode) {
            const view = ed.prosemirrorView;
            const from = view.state.selection.from;
            ed.insertInlineContent([{ type: "link", href: text, content: text }]);
            handlers.current.pasted(text, from, view.state.selection.from);
            return true;
          }
        }
        const after = cutMarks.current.paste(event.clipboardData?.getData("text/plain") ?? "");
        const done = defaultPasteHandler();
        after?.();
        return done;
      },
    } as any,
    [doc, provider, threadStore],
  ) as any;

  editorRef.current = editor;
  useEffect(() => () => forgetEditor(editor), [editor]);
  useEffect(() => {
    const root = editor.domElement;
    if (!root || !synced) return;
    const onCut = () => cutMarks.current.cut();
    root.addEventListener("cut", onCut, true);
    return () => root.removeEventListener("cut", onCut, true);
  }, [editor, synced]);
  useEffect(() => {
    if (synced) return pdfEditor.mount(pageId, () => editor.document);
  }, [editor, pageId, synced]);
  useFindEditor(editor, synced);
  usePageDrop(editor, pageId, synced && editable);
  useBlockSelection(editor, synced && editable);

  // An upload can finish while its placeholder is undone. Retain only the
  // result until Redo restores that block or this editor is closed.
  function attachFile(id: string) {
    const file = pendingFiles.current.get(id);
    if (!file || !wrapRef.current || !editor.isEditable) return;
    const block = editor.getBlock(id);
    if (!block) return;
    pendingFiles.current.delete(id);
    if (block.props.url !== "" || block.props.name !== file.name) return;
    editor.transact((tr: Transaction) => {
      tr.setMeta("addToHistory", false);
      editor.updateBlock(block, { props: { url: file.url } });
    });
  }

  // The Inbox opens a comment thread from a notification (web/src/features/inbox/focus.ts).
  useEffect(() => {
    const on = (e: Event) => {
      const d = (e as CustomEvent<{ pageId: string; threadId: string }>).detail;
      if (d?.pageId === pageId) editor.getExtension(CommentsExtension)?.selectThread(d.threadId, true);
    };
    window.addEventListener("literacy:select-thread", on);
    return () => window.removeEventListener("literacy:select-thread", on);
  }, [editor, pageId]);

  // An open discussion reads its Inbox notifications (features/inbox/data).
  useEffect(() => {
    const comments = editor.getExtension(CommentsExtension);
    if (!comments) return;
    return watchSeenThread(pageId, () => comments.store.state.selectedThreadId, fn => comments.store.subscribe(fn));
  }, [editor, pageId]);

  // Picking a comment opens the folded section it is in, before BlockNote scrolls to it.
  useEffect(() => {
    const comments = editor.getExtension(CommentsExtension);
    let open: string | undefined;
    return comments?.store.subscribe(() => {
      const { selectedThreadId, threadPositions } = comments.store.state;
      if (open === selectedThreadId) return;
      open = selectedThreadId;
      const at = open && threadPositions.get(open);
      if (at) headingFolds(editor).revealAt(at.from);
    });
  }, [editor]);

  // Enter or ArrowDown in the page title goes to the start of the first block,
  // instead of wherever the caret was last (which could scroll a long page away). Pressed before
  // this editor was there (a page just made), it applies once the editor is drawn, if the caret
  // is still in the title.
  useEffect(() => {
    const focusStart = () => {
      const first = editor.document[0];
      try {
        if (first && editable) editor.setTextCursorPosition(first, "start");
      } catch {
        // A first block without text (an image) keeps the old caret.
      }
      editor.focus();
    };
    let frame = 0;
    if (takeEditorFocus(pageId)) {
      frame = requestAnimationFrame(() => {
        const active = document.activeElement;
        if (!active || active === document.body || active.matches(".lit-title, .lit-db-peek-title")) focusStart();
      });
    }
    const off = onEditorFocus((id) => {
      if (id !== pageId) return;
      takeEditorFocus(pageId);
      focusStart();
    });
    return () => {
      cancelAnimationFrame(frame);
      off();
    };
  }, [editor, pageId, editable]);

  // Enter in the middle of the title: the text after the caret becomes the first block.
  // Pressed before this editor was there (a page just made), it applies once the editor is drawn.
  useEffect(() => {
    if (!editable) return;
    const apply = () => {
      const text = takeTitleSplit(pageId);
      if (text == null) return;
      const first = editor.document[0];
      const emptyFirst = first && first.type === "paragraph" && Array.isArray(first.content) && first.content.length === 0;
      const [b] = emptyFirst
        ? [editor.updateBlock(first, { content: text })]
        : editor.insertBlocks([{ type: "paragraph", content: text }], first, "before");
      editor.setTextCursorPosition(b, "start");
      editor.focus();
    };
    const frame = requestAnimationFrame(apply);
    const off = onTitleSplit((id) => id === pageId && apply());
    return () => {
      cancelAnimationFrame(frame);
      off();
    };
  }, [editor, pageId, editable]);

  // How far a wide table may reach past the text, leaving a gap at the page's edge.
  useLayoutEffect(() => {
    const root = wrapRef.current;
    let scroller = root?.parentElement;
    while (scroller && !/auto|scroll/.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement;
    if (!root || !scroller) return;
    const page = scroller;
    const update = () => {
      const edge = page.getBoundingClientRect().left + page.clientLeft + page.clientWidth;
      root.style.setProperty("--lit-table-room", `${Math.max(0, Math.floor(edge - root.getBoundingClientRect().right) - 48)}px`);
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(page);
    observer.observe(root);
    return () => observer.disconnect();
  }, []);

  // Handle the jump in the editor containing that heading, including side peeks.
  useEffect(() => {
    const root = wrapRef.current;
    if (!root || !editable) return;
    const focusHeading = (event: Event) => {
      const id = (event as CustomEvent<string>).detail;
      if (!editor.isEditable || editor.getBlock(id)?.type !== "heading") return;
      editorKeys(editor)?.clearSelection();
      editor.setTextCursorPosition(id, "start");
      editor.focus();
    };
    root.addEventListener("literacy:focus-heading", focusHeading);
    return () => root.removeEventListener("literacy:focus-heading", focusHeading);
  }, [editor, editable]);

  // "Copy link to block" links: /p/<page>#<block> scrolls to the block and flashes it.
  useEffect(() => {
    const go = () => {
      if (!location.hash || currentPageId(location.pathname) !== pageId) return;
      let id: string;
      try { id = decodeURIComponent(location.hash.slice(1)); } catch { return; }
      if (!id || !editor.getBlock(id)) return;
      const el = editor.prosemirrorView?.dom.querySelector(`[data-node-type="blockContainer"][data-id="${CSS.escape(id)}"]`) as HTMLElement | null;
      if (!el) return;
      revealBlock(el);
      el.scrollIntoView({ block: "center" });
      flashBlock(el);
    };
    const t = setTimeout(go, 50);
    // pushState does not fire hashchange for jumps within this page.
    const off = onNavigate(() => { if (!location.search) go(); });
    window.addEventListener("hashchange", go);
    return () => {
      clearTimeout(t);
      off();
      window.removeEventListener("hashchange", go);
    };
  }, [editor, pageId, synced]);

  // Who edited each block last, for "Last edited by" in the block menu. Kept in the page's
  // document (a map beside the content), written a second after the edit.
  useEffect(() => {
    if (mode !== "edit") return;
    const map = doc.getMap(BLOCK_EDITS) as Y.Map<BlockEdit>;
    const pending = new Set<string>();
    const save = deferredSave(1000, false);
    const flush = () => {
      if (!pending.size) return;
      const at = Date.now();
      doc.transact(() => pending.forEach((id) => map.set(id, { userId: me.id, at })), "lit-block-edits");
      pending.clear();
    };
    flushEdits.current = save.flush;
    const off = editor.onChange((_e: any, { getChanges }: any) => {
      for (const c of getChanges()) {
        if (c.source?.type === "yjs-remote" || c.type === "delete") continue;
        pending.add(c.block.id);
        if (c.source?.type === "undo-redo" && pendingFiles.current.has(c.block.id)) {
          queueMicrotask(() => attachFile(c.block.id));
        }
      }
      if (pending.size) save.schedule(flush);
    });
    return () => {
      off?.();
      save.flush();
      flushEdits.current = () => {};
    };
  }, [editor, doc, mode, me.id]);

  // Blocks ask for their pickers and popups with a "lit-ui" event (shared/blocks.ts).
  useEffect(() => {
    const root = wrapRef.current;
    if (!root) return;
    const on = (e: Event) => {
      const d = (e as CustomEvent<UIRequest>).detail;
      if (!d || !editable) return;
      if (d.kind === "display") {
        editorKeys(editor)?.openBlockMenu([d.blockId], d.anchor.getBoundingClientRect());
      } else if (d.kind === "date") {
        const pos = inlinePos(editor, d.anchor);
        const node = pos === null ? null : editor.prosemirrorView.state.doc.nodeAt(pos);
        setUI({
          kind: "date",
          anchor: d.anchor,
          date: node?.attrs.date ?? d.date,
          time: node?.attrs.time ?? "",
          reminder: isReminder(node?.attrs.reminder) ? node.attrs.reminder : "",
          tz: node?.attrs.tz ?? "",
          user: node?.attrs.user ?? "",
        });
      } else setUI(d as UI);
    };
    root.addEventListener(UI_EVENT, on);
    return () => root.removeEventListener(UI_EVENT, on);
  }, [editor, editable]);

  // Idle page shortcuts. Fields, the active editor and overlays own their keys.
  useEffect(() => {
    if (!synced || !wrapRef.current?.closest(".lit-main .lit-page")) return;
    const overlayOpen = () => document.querySelector(
      '.lit-modal-backdrop, .lit-popover, .lit-db-peek, .lit-drawer-backdrop, [role="dialog"], [role="menu"]'
    );
    return bindGlobalShortcuts([
      { combo: "Mod+A", run: e => {
        if (isTypingTarget(e.target) || (e.target as Element)?.closest?.("input, .lit-db") || overlayOpen()) return false;
        const ctl = editorKeys(editor);
        if (editable && editor.isEditable && ctl) ctl.selectAllBlocks();
        else window.getSelection()?.selectAllChildren(editor.prosemirrorView.dom);
      } },
      { combo: ["Escape", "Enter"], run: e => {
        if (!editable || e.repeat || !editor.isEditable || editorKeys(editor)?.selectedIds().length) return false;
        const target = e.target as Element;
        if (target !== document.body) {
          if (e.key === "Enter" || !target.closest?.(".lit-tree-item, .lit-page-tabs")) return false;
        }
        if (overlayOpen()) return false;
        const view = editor.prosemirrorView;
        const selection = window.getSelection();
        if (!selection) return false;
        if (!selection.isCollapsed) {
          // A trip through the sidebar can leave a live text selection in this editor.
          if (!target.closest(".lit-tree-item") || !view.dom.contains(selection.anchorNode) || !view.dom.contains(selection.focusNode)) return false;
          if (view.state.selection instanceof TextSelection) {
            view.focus();
            return;
          }
        }
        // Never let the first keystroke replace a stale range or selected image.
        const { $head } = view.state.selection;
        const caret = TextSelection.findFrom($head, 1, true) ?? TextSelection.findFrom($head, -1, true);
        if (!caret) return false;
        view.dispatch(view.state.tr.setSelection(caret).scrollIntoView());
        view.focus();
      } },
    ]);
  }, [editor, editable, synced]);

  // Share avatar in awareness (the collaboration extension sets name/color).
  useEffect(() => {
    provider.awareness?.setLocalStateField("user", { id: me.id, name: me.name, color: me.color, avatar: me.avatar });
  }, [provider, me]);

  // Code highlighting (Shiki, via @blocknote/code-block) loads after the editor, so it stays
  // out of the main bundle; languages then load on first use.
  useEffect(() => {
    let off = false;
    void import("@blocknote/code-block")
      .then((m) => {
        if (!off && !editor.getExtension("syntaxHighlighting")) editor.registerExtension(m.syntaxHighlighter);
      })
      // Not fetched (offline, or the page is being left): code stays plain, nothing else breaks.
      .catch(() => {});
    return () => {
      off = true;
    };
  }, [editor]);

  const sideMenu = useExtension(SideMenuExtension, { editor });
  handlers.current.blockMenu = (ids, rect) => {
    flushEdits.current(); // so the footer knows about an edit made a moment ago
    setBlockMenu({ ids, rect });
  };
  handlers.current.turnIntoPage = async (id, text) => {
    const p = await createPage({ parentId: pageId, title: text });
    const b = editor.getBlock(id);
    if (!b || !editor.isEditable) return;
    editor.transact(() => {
      const link = editor.updateBlock(b, pageLinkParagraph(p.id));
      if (!editor.getNextBlock(link)) editor.insertBlocks([{ type: "paragraph" }], link, "after");
    });
  };
  handlers.current.pasted = (url, from, to) => {
    const view = editor.prosemirrorView;
    if (view.state.doc.textBetween(from, to) !== url) return;
    const c = view.coordsAtPos(to);
    setUI({ kind: "paste", blockId: editor.getTextCursorPosition().block.id, target: ownPageId(url), preview: pastedPreview(url), anchor: new DOMRect(c.left, c.top, 0, c.bottom - c.top), url, from, to });
  };

  /** Replace the selection (or nothing) with an inline equation and open its editor. */
  const insertInlineEquation = () => {
    const view = editor.prosemirrorView;
    const { from, to, empty } = view.state.selection;
    const tex = empty ? "" : view.state.doc.textBetween(from, to, " ");
    const node = view.state.schema.nodes.inlineEquation.create({ expression: tex });
    view.dispatch(view.state.tr.replaceRangeWith(from, to, node));
    requestAnimationFrame(() => {
      const el = view.nodeDOM(from) as HTMLElement | null;
      if (el) setUI({ kind: "inlineEquation", anchor: el, expression: tex });
    });
  };

  const currentBlockId = () => editor.getTextCursorPosition().block.id as string;
  const openMenu = (trigger: string) =>
    editor.getExtension(SuggestionMenu)?.openSuggestionMenu(trigger, { deleteTriggerCharacter: true, ignoreQueryLength: true });

  const slashCtx: SlashContext = {
    editor,
    openMenu,
    createChild: () => {
      if (!editor.isEditable) return;
      void createAndOpen({ parentId: pageId, asSubpage: true, linkAt: currentBlockId() })
        .catch(error => toast(error instanceof Error ? error.message : "Couldn't create the page"));
    },
    reference: mode => {
      const id = currentBlockId();
      const el = wrapRef.current?.querySelector(`[data-id="${CSS.escape(id)}"]`);
      if (el) setReference({ mode, id, rect: el.getBoundingClientRect() });
    },
    openBlockUI: (blockId) =>
      requestAnimationFrame(() =>
        (
          (editor.prosemirrorView?.dom as HTMLElement | undefined)
            ?.querySelector(`[data-id="${CSS.escape(blockId)}"]`)
            ?.querySelector(".lit-equation, .lit-embed-empty") as HTMLElement | null
        )?.click(),
      ),
    insertDate: () => editor.insertInlineContent([{ type: "dateMention", props: { date: dayString(calendarDay()) } } as any, " "]),
    insertInlineEquation: () => insertInlineEquation(),
  };

  const mentionPage = (id: string) => editor.insertInlineContent([{ type: "pageMention", props: { pageId: id } } as any, " "]);
  const mentionItems = async (query: string): Promise<DefaultReactSuggestionItem[]> => {
    const q = query.toLowerCase();
    // People who can see the page; a pick is a real mention that notifies them (features/inbox).
    const [people, found] = await Promise.all([peopleItems(editor, pageId, query), findPages(query, { exclude: pageId })]);
    const pages = found.map((r) => pageItem(r, () => mentionPage(r.id)));
    const dates = dateItems(q).map<DefaultReactSuggestionItem>((d) => ({
      title: d.label,
      subtext: d.date.toLocaleDateString("en-US", { dateStyle: "medium" }),
      group: "Date",
      icon: <BI.Calendar />,
      onItemClick: () => editor.insertInlineContent([{ type: "dateMention", props: { date: dayString(d.date) } } as any, " "]),
    }));
    // "@remind tomorrow 7pm": a date with a reminder for you (and anyone @mentioned in the block).
    const remind = remindItem(query, (when) => {
      const reminder: Reminder = "0";
      editor.insertInlineContent([
        { type: "dateMention", props: { ...when, reminder, tz: deviceZone(calendarZone()), user: me.id } } as any,
        " ",
      ]);
    });
    // Once "remind" is typed in full, the reminder is the only choice.
    if (remind && /^remind(\s|$)/i.test(query.trimStart())) return [remind];
    // "@next friday", "@dec 20": a typed date.
    const typed = !dates.length && /[a-z0-9]/i.test(q) ? parseWhen(q, wallClock(Date.now(), deviceZone(calendarZone()))) : null;
    if (typed) {
      dates.push({
        title: whenLabel(typed),
        group: "Date",
        icon: <BI.Calendar />,
        onItemClick: () => editor.insertInlineContent([{ type: "dateMention", props: typed } as any, " "]),
      });
    }
    const create: DefaultReactSuggestionItem[] = query.trim()
      ? [
          {
            title: `New "${query.trim()}" sub-page`,
            group: "New page",
            icon: <I.Plus size={18} />,
            onItemClick: async () => {
              mentionPage((await createPage({ parentId: pageId, title: query.trim() })).id);
            },
          },
        ]
      : [];
    return uniqueTitles([...(remind ? [remind] : []), ...people, ...dates, ...pages, ...create]);
  };

  /** "+": a new sub-page first, then the pages to link (as @ lists them). */
  const subpageItems = async (query: string): Promise<DefaultReactSuggestionItem[]> => {
    const pages = (await findPages(query, { exclude: pageId })).map((r) => pageItem(r, () => mentionPage(r.id)));
    const create: DefaultReactSuggestionItem = {
      title: query.trim() ? `Add new sub-page "${query.trim()}"` : "Add new sub-page",
      group: "New page",
      icon: <I.Plus size={18} />,
      onItemClick: async () => {
        mentionPage((await createPage({ parentId: pageId, title: query.trim() })).id);
      },
    };
    return uniqueTitles([create, ...pages]);
  };

  const toolbarUI = useMemo<ToolbarUI>(
    () => ({
      crop: setCropId,
      open: (kind, anchor) => {
        if (kind === "inlineEquation") return insertInlineEquation();
        editorKeys(editor)?.holdSelection(true);
        setUI({ kind, anchor });
      },
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [editor],
  );

  handlers.current.addLink = (anchor) => toolbarUI.open("link", anchor);

  // The ⋮⋮ handle: select the block (or keep a selection that includes it) and open the menu.
  const SideMenuComp = useMemo(
    () =>
      function HandleMenu() {
        return (
          <LitSideMenu
            onMenu={(blockId, rect) => {
              const ctl = editorKeys(editor);
              if (!ctl) return;
              const sel = ctl.selectedIds();
              sideMenu?.freezeMenu();
              ctl.openBlockMenu(sel.includes(blockId) ? sel : [blockId], rect);
            }}
          />
        );
      },
    [editor, sideMenu],
  );
  const ToolbarComp = useMemo(() => () => <LitFormattingToolbar />, []);
  const blockEdits = doc.getMap(BLOCK_EDITS) as Y.Map<BlockEdit>;

  const closeUI = () => {
    setUI(null);
    editorKeys(editor)?.holdSelection(false);
    // Esc or a click away from a popup goes back to the text.
    requestAnimationFrame(() => {
      const a = document.activeElement;
      if (a && a !== document.body && a.isConnected) return;
      // A newly opened preview owns Escape. Don't focus the editor behind it.
      const peek = ui?.kind === "linkMenu" && document.querySelector<HTMLElement>(".lit-page-peek:not(.lit-db-peek-closing)");
      if (peek && !peek.contains(wrapRef.current)) peek.focus({ preventScroll: true });
      else editor.focus();
    });
  };
  const turnIntoPage = (id: string, text: string) => handlers.current.turnIntoPage(id, text);

  const closePreview = () => {
    setPreview(null);
    // WebKit can drop the file selection on close. Keep its editing toolbar available.
    if (editable && preview?.blockId) requestAnimationFrame(() => {
      if (!wrapRef.current) return;
      const block = editor.getBlock(preview.blockId);
      if (!block || blockAttachment(block)?.href !== preview.href) return;
      editor.setTextCursorPosition(block);
      editor.focus();
    });
  };

  // One BlockNoteView owns the editor. The editor surface and the comments
  // sidebar are both placed inside it (a second view on the same editor
  // remounts it and can wipe the shared document).
  return (
    <BlockNoteView
      editor={editor}
      editable={editable}
      theme={theme}
      slashMenu={false}
      // The comment UI is rendered below, inside CommentMentions (its comment boxes get an @ menu).
      comments={false}
      // These are rendered below with INSTANT options.
      formattingToolbar={false}
      linkToolbar={false}
      sideMenu={false}
      filePanel={false}
      emojiPicker={false}
      tableHandles={false}
      renderEditor={false}
      className={`lit-editor-wrap ${showComments ? "lit-with-threads" : ""}`}
    >
      {/* Comments are drawn by features/comments: page comments and margin bubbles, composer, threads, panel. */}
      <CommentsProvider pageId={pageId} me={me} users={users} showPanel={showComments}>
      <CommentsInPage offerComment={offerComment} />
      <PageReferences editor={editor} pageId={pageId} editable={synced && editable} />
      {reference && editable && <ReferencePicker editor={editor} pageId={pageId} request={reference} close={() => setReference(null)} />}
      {synced && editable && rowDatabaseId && <RowTemplateChoice dbId={rowDatabaseId} />}
      <div ref={wrapRef} data-editor-page={pageId} className={`lit-editor ${synced ? "" : "lit-loading"}`}
        onContextMenuCapture={e => {
          if (!synced || isPhone() || e.shiftKey || e.defaultPrevented || !(e.target instanceof Element)) return;
          if (e.target.closest('.lit-db, .lit-reference:not([data-display="link"]), .lit-subpages') || e.target.closest(".bn-editor") !== editor.prosemirrorView.dom) return;
          if (e.target.closest(".lit-block-selected") && (editorKeys(editor)?.selectedIds().length ?? 0) > 1) return;
          const anchor = { x: e.clientX, y: e.clientY };
          // Players and links may consume the native event before it bubbles.
          if (e.target.closest(".lit-bookmark, .lit-embed-header, video, audio")) {
            if (!editable || !editor.isEditable) return;
            const id = e.target.closest<HTMLElement>('[data-node-type="blockContainer"]')?.dataset.id;
            const ctl = editorKeys(editor);
            if (!id || !ctl) return;
            const selected = ctl.selectedIds();
            if (!ctl.openBlockMenu(selected.includes(id) ? selected : [id], new DOMRect(anchor.x, anchor.y))) return;
          } else {
            const a = e.target.closest<HTMLAnchorElement>("a[href]") ??
              e.target.closest('[data-style-type="linkIcon"]')?.querySelector<HTMLAnchorElement>("a[href]");
            const selection = window.getSelection();
            if (!a || (selection && !selection.isCollapsed && selection.containsNode(a, true))) return;
            const linkBlock = a.closest('.lit-reference[data-display="link"]');
            const blockId = linkBlock?.closest<HTMLElement>('[data-node-type="blockContainer"]')?.dataset.id;
            const link = blockId && a.dataset.pageId ? { blockId, pageId: a.dataset.pageId }
              : inlineLink(editor, a, a.matches(".lit-mention,.lit-link-mention") ? inlinePos(editor, a) : null);
            if (!link) return;
            setUI({ kind: "linkMenu", anchor, link });
          }
          e.preventDefault();
          e.stopPropagation();
        }}
        onPasteCapture={e => {
          rememberFiles(e.clipboardData);
          const files = e.clipboardData.files;
          if (files.length && !e.clipboardData.types.includes("blocknote/html")) {
            const batch: MediaBatch = { blocks: [], inline: false, multiple: files.length > 1 };
            for (const file of files) pastedFiles.current.set(file, batch);
          }
          editor.getExtension(EditorHistoryExtension)?.beginCommand(e.nativeEvent);
        }}
        onDropCapture={e => rememberFiles(e.dataTransfer)}
        onCutCapture={e => editor.getExtension(EditorHistoryExtension)?.beginCommand(e.nativeEvent)}
        onAuxClickCapture={backgroundIcon}
        onClickCapture={e => {
          if (backgroundIcon(e)) return;
          if (e.target instanceof Element && e.target.closest(".bn-suggestion-menu-item")) {
            editor.getExtension(EditorHistoryExtension)?.beginCommand(e.nativeEvent);
          }
          const link = e.target instanceof Element && e.target.closest<HTMLAnchorElement>("a[href]:not([data-page-id])");
          const target = link && editorPageTarget(link.href);
          if (link && target && !e.defaultPrevented) {
            e.preventDefault();
            e.stopPropagation();
            if (e.metaKey || e.ctrlKey || e.shiftKey) openHref(link.href);
            else navigate(pageHref(target.id) + target.hash);
            return;
          }
          attachmentClick(e, setPreview, id => editor.getBlock(id));
        }}
        onMouseMoveCapture={e => {
          // Firefox emits one more mousemove after dragstart. BlockNote's
          // cell hover handler would reset the active table drag on that move.
          if (editor.getExtension(TableHandlesExtension)?.store.state?.draggingState) e.stopPropagation();
        }}
        onPointerDownCapture={e => {
          if (!editable || e.button !== 0 || !(e.target instanceof Element)) return;
          if (!e.target.closest(".bn-resize-handle, .bn-extend-button, .bn-table-handle, .bn-editor.resize-cursor")) return;
          // Resize handles can prevent focus from leaving the page title.
          editor.prosemirrorView.focus();
          if (e.target.closest(".bn-extend-button")) editor.getExtension(EditorHistoryExtension)?.beginTableDrag();
        }}
        onKeyDownCapture={e => {
          if (e.key === "Enter" && !e.nativeEvent.isComposing && editor.getExtension(SuggestionMenu)?.shown()) {
            editor.getExtension(EditorHistoryExtension)?.beginCommand(e.nativeEvent);
          }
          if (e.key !== " " || e.nativeEvent.isComposing || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey ||
              e.target !== editor.prosemirrorView.dom) return;
          const ids = editorKeys(editor)?.selectedIds() ?? [];
          if (ids.length > 1 || (!ids.length && !(editor.prosemirrorState.selection instanceof NodeSelection))) return;
          const block = ids.length ? editor.getBlock(ids[0]) : editor.getTextCursorPosition().block;
          const file = blockAttachment(block);
          if (!file) return;
          e.preventDefault();
          e.stopPropagation();
          setPreview(file);
        }}
        onDoubleClick={e => {
          const img = e.target;
          if (!(img instanceof HTMLImageElement) || !img.closest('[data-content-type="image"]') || img.closest("a")) return;
          const id = img.closest<HTMLElement>('[data-node-type="blockContainer"]')?.dataset.id;
          const file = id && blockAttachment(editor.getBlock(id));
          if (file && file.kind === "Image") return setPreview(file);
          const url = imageUrl(img.currentSrc || img.src);
          if (url) setPreview(inlineImage(url, img.closest<HTMLElement>('[data-content-type="image"]')?.dataset.name));
        }}
      >
        <ToolbarContext.Provider value={toolbarUI}>
          <BlockNoteViewEditor>
            <SuggestionMenuController triggerCharacter="/" getItems={async (q) => slashItems(slashCtx, q)} floatingUIOptions={MENU} />
            <SuggestionMenuController triggerCharacter="@" getItems={mentionItems} floatingUIOptions={MENU} />
            <SuggestionMenuController triggerCharacter="+" getItems={subpageItems} shouldOpen={afterSpace} floatingUIOptions={MENU} />
            <EmojiPickerController triggerCharacter=":" floatingUIOptions={INSTANT} />
            {/* People who can only view get no selection toolbar (its Comment button would be the only item). */}
            {mode !== "view" && <SelectionToolbar toolbar={ToolbarComp} />}
            {ui?.kind !== "linkMenu" && ui?.kind !== "editLink" && <LinkToolbarController linkToolbar={EditorLinkToolbar} floatingUIOptions={INSTANT} />}
            <SideMenuController sideMenu={SideMenuComp} floatingUIOptions={SIDE_MENU} />
            {/* On a phone the upload panel also stays clear of the keyboard toolbar. */}
            <FilePanelController floatingUIOptions={MENU} />
            <TableHandlesController tableHandle={LitTableHandle} tableCellHandle={LitTableCellButton} extendButton={LitExtendButton} />
          </BlockNoteViewEditor>
        </ToolbarContext.Provider>
        <SubpagesFooter pageId={pageId} onLeave={editable ? () => editorKeys(editor)?.focusEnd() : undefined} />
      </div>
      <NewComment options={INSTANT} pageId={pageId} />
      <OpenThread />
      <CommentsPanel onClose={onCloseComments} />
      </CommentsProvider>
      {cropId && editable && <ImageCrop editor={editor} id={cropId} close={() => {
        setCropId(null);
        editor.focus();
      }} />}
      {preview && <FilePreview file={preview} close={closePreview} />}
      {blockMenu && (
        <BlockMenu
          editor={editor}
          onPreview={setPreview}
          onCrop={setCropId}
          ids={blockMenu.ids}
          rect={blockMenu.rect}
          pageId={pageId}
          canComment={mode !== "view"}
          lastEdit={blockMenu.ids.length === 1 ? (blockEdits.get(blockMenu.ids[0]) ?? null) : null}
          users={users}
          onTurnIntoPage={turnIntoPage}
          onClose={(keep) => {
            setBlockMenu(null);
            sideMenu?.unfreezeMenu({ restoreFocus: false });
            editorKeys(editor)?.menuClosed(keep);
          }}
        />
      )}
      {ui && <EditorPopup ui={ui} editor={editor} pageId={pageId} userId={me.id} setUI={setUI} onClose={closeUI} onTurnIntoPage={turnIntoPage} />}
    </BlockNoteView>
  );
}

/** Name of the Y.Map (beside the content) with who edited each block last, and when. */
const BLOCK_EDITS = "blockEdits";

type MediaBatch = {
  blocks: { id: string; type: "image" | "audio" | "video"; name: string }[];
  inline: boolean;
  multiple: boolean;
};

type UI =
  | { kind: "mediaPaste"; batch: MediaBatch; media: "image" | "audio" | "video" | "multiple"; anchor: DOMRect }
  | { kind: "blockType" | "color" | "link" | "imageAlign" | "cellAlign"; anchor: DOMRect }
  | { kind: "codeLanguage" | "codeMenu" | "equation" | "calloutIcon" | "embed"; blockId: string; anchor: HTMLElement }
  | { kind: "inlineEquation"; anchor: HTMLElement; expression: string }
  | { kind: "date"; anchor: HTMLElement; date: string; time: string; reminder: Reminder; tz: string; user: string }
  | { kind: "editLink"; anchor: DOMRect | { x: number; y: number }; link: LinkToEdit }
  | { kind: "linkMenu"; anchor: { x: number; y: number }; link: LinkToEdit }
  | ({ kind: "paste"; anchor: DOMRect; preview: ReturnType<typeof pastedPreview> } & LinkRange);

/** The open picker or popup, if any (one at a time). */
function EditorPopup({
  ui,
  editor,
  pageId,
  userId,
  setUI,
  onClose,
  onTurnIntoPage,
}: {
  ui: UI;
  editor: any;
  pageId: string;
  userId: string;
  setUI: (u: UI | null) => void;
  onClose: () => void;
  onTurnIntoPage: (id: string, text: string) => void;
}) {
  const refocus = () => {
    onClose();
    editor.focus();
  };
  switch (ui.kind) {
    case "blockType":
      return <BlockTypePopup editor={editor} anchor={ui.anchor} onClose={onClose} onTurnIntoPage={onTurnIntoPage} />;
    case "imageAlign":
      return <ImageAlignPopup editor={editor} anchor={ui.anchor} onClose={onClose} />;
    case "cellAlign":
      return <CellAlignPopup editor={editor} anchor={ui.anchor} onClose={onClose} />;
    case "color":
      return <TextColorPopup editor={editor} anchor={ui.anchor} onClose={onClose} />;
    case "link":
      return <LinkPopup editor={editor} anchor={ui.anchor} onClose={onClose} pageId={pageId} />;
    case "codeLanguage": {
      const b = editor.getBlock(ui.blockId);
      if (!b) return null;
      return (
        <LanguagePopup
          anchor={ui.anchor}
          current={b.props.language}
          onClose={onClose}
          onPick={(id) => {
            editor.updateBlock(b, { props: { language: id } });
            localStorage.setItem(LAST_LANGUAGE, id);
            onClose();
          }}
        />
      );
    }
    case "codeMenu":
      return <CodeMenuPopup editor={editor} blockId={ui.blockId} anchor={ui.anchor} onClose={onClose} />;
    case "calloutIcon":
      return <CalloutIconPopup editor={editor} pageId={pageId} blockId={ui.blockId} anchor={ui.anchor} onClose={onClose} />;
    case "embed": {
      const b = editor.getBlock(ui.blockId);
      if (!b) return null;
      const bookmark = b.type === "bookmark";
      return (
        <EmbedPopup
          anchor={ui.anchor}
          bookmark={bookmark}
          onClose={onClose}
          onSubmit={async (url) => {
            editor.updateBlock(b, { props: { url, ...(bookmark ? { title: "", description: "", icon: "", image: "" } : {}) } });
            if (bookmark) {
              const root = editor.domElement;
              const p = await linkPreview(url);
              if (!p || !root?.isConnected || !editor.isEditable) return;
              const cur = editor.getBlock(b.id);
              if (cur?.type !== "bookmark" || cur.props.url !== url) return;
              // Fetching preview metadata isn't another user action. A late
              // response must not consume Undo or clear the user's Redo.
              editor.transact((tr: Transaction) => {
                tr.setMeta("addToHistory", false);
                editor.updateBlock(cur, { props: { title: p.title, description: p.description, icon: p.icon, image: p.image } });
              });
            }
          }}
        />
      );
    }
    case "equation": {
      const b = editor.getBlock(ui.blockId);
      if (!b) return null;
      return (
        <EquationPopup
          anchor={ui.anchor}
          initial={b.props.expression}
          multiline
          onChange={(tex) => {
            const cur = editor.getBlock(ui.blockId);
            if (cur) editor.updateBlock(cur, { props: { expression: tex } });
          }}
          onDone={() => {
            onClose();
            editorKeys(editor)?.selectBlocks([ui.blockId]);
          }}
        />
      );
    }
    case "inlineEquation": {
      // The node is redrawn on each change; follow it to its new element.
      const set = (tex: string) => {
        const pos = updateInline(editor, ui.anchor, { expression: tex });
        const el = pos === null ? null : (editor.prosemirrorView.nodeDOM(pos) as HTMLElement | null);
        if (el && el !== ui.anchor) setUI({ ...ui, anchor: el, expression: tex });
        return pos;
      };
      return (
        <EquationPopup
          anchor={ui.anchor}
          initial={ui.expression}
          multiline={false}
          onChange={set}
          onDone={(tex) => {
            const pos = inlinePos(editor, ui.anchor);
            onClose();
            if (pos === null) return editor.focus();
            const view = editor.prosemirrorView;
            if (!tex.trim()) view.dispatch(view.state.tr.delete(pos, pos + 1));
            const at = tex.trim() ? pos + 1 : pos;
            view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, at)));
            editor.focus();
          }}
        />
      );
    }
    case "date":
      return (
        <DatePopup
          anchor={ui.anchor}
          date={ui.date}
          time={ui.time}
          reminder={ui.reminder}
          onClose={refocus}
          onRemove={() => {
            removeInline(editor, ui.anchor);
            refocus();
          }}
          onChange={(date, time, reminder) => {
            // A new reminder is yours, in your time zone; changing the date of someone's keeps it theirs.
            const fresh = reminder && !ui.reminder;
            const owner = !reminder ? { tz: "", user: "" } : fresh || !ui.user ? { tz: deviceZone(calendarZone()), user: userId } : { tz: ui.tz, user: ui.user };
            const pos = updateInline(editor, ui.anchor, { date, time, reminder, ...owner });
            const el = pos === null ? null : (editor.prosemirrorView.nodeDOM(pos) as HTMLElement | null);
            setUI({ ...ui, anchor: el ?? ui.anchor, date, time, reminder, ...owner });
          }}
        />
      );
    case "mediaPaste":
      return <MediaPasteMenu anchor={ui.anchor} kind={ui.media} onClose={onClose} onInline={() => {
        if (editor.isEditable) {
          ui.batch.inline = true;
          editor.transact(() => {
            for (const { id, type, name } of ui.batch.blocks) {
              const block = editor.getBlock(id);
              if (block?.type === "file" && block.props.name === name) editor.updateBlock(id, { type });
            }
          });
        }
        refocus();
      }} />;
    case "editLink":
      return <EditLink editor={editor} link={ui.link} anchor={ui.anchor} close={onClose} />;
    case "linkMenu":
      return <LinkMenu editor={editor} link={ui.link} anchor={ui.anchor} pageId={pageId} close={onClose}
        edit={() => setUI({ ...ui, kind: "editLink" })} />;
    case "paste":
      return (
        <PasteMenu
          key={ui.url}
          url={ui.url}
          preview={ui.preview}
          anchor={ui.anchor}
          page={ui.target ? treeNode(ui.target) : undefined}
          canPreview={ui.target !== pageId}
          canEmbed={canEmbedLink(ui, pageId)}
          onClose={onClose}
          onPick={what => {
            setUI(null);
            void displayLink(editor, pageId, ui, what === "mention" ? "link" : what === "bookmark" ? "preview" : "embedded");
          }}
        />
      );
  }
}

/** Editor placeholders extend the shared comment labels. */
const EDITOR_DICTIONARY = {
  ...commentDictionary,
  placeholders: {
    ...commentDictionary.placeholders,
    default: "Write, press '/' for commands…",
    emptyDocument: "Write, press '/' for commands…",
    heading: "Heading 1",
    checkListItem: "To-do",
    quote: "Empty quote",
  },
  // The keys on the toolbar's buttons, written the way the rest of the app writes them.
  formatting_toolbar: {
    ...commentDictionary.formatting_toolbar,
    ...Object.fromEntries((["bold", "italic", "underline", "strike", "code"] as const).map(name =>
      [name, { ...commentDictionary.formatting_toolbar[name], secondary_tooltip: hintOf(keysOf(name)!) }])),
  },
  toggle_blocks: { ...en.toggle_blocks, add_block_button: "Empty toggle. Click or drop blocks inside." },
  suggestion_menu: { ...en.suggestion_menu, no_items_title: "No results" },
  drag_handle: { ...en.drag_handle, colors_menuitem: "Color" },
};

/**
 * BlockNote keys menu rows by title, so two pages both called "Notes" would
 * leave stale rows behind. Make repeats unique with invisible characters.
 */

/** "+" only opens the page menu at the start of a word, so "1+1" stays text. */
function afterSpace(tr: any) {
  const $f = tr.selection.$from;
  const before = $f.parent.textBetween(Math.max(0, $f.parentOffset - 1), $f.parentOffset, undefined, "￼");
  return before === "" || /\s/.test(before);
}

/** "Tomorrow 7:00 PM", "December 20, 2026": how the inserted @date will read. */
function whenLabel(w: { date: string; time: string }) {
  return dateLabel(w.date, w.time);
}

/**
 * The @ menu's item for "remind <when>": the date and time read from the words after "remind"
 * (while typing, the longest start of them that reads as a date), or tomorrow when there are none yet.
 */
function remindItem(query: string, insert: (when: { date: string; time: string }) => void): DefaultReactSuggestionItem | null {
  const m = /^remind(?:\s+(?:me\s+)?(.*))?$/i.exec(query.trimStart());
  if (!m && !"remind".startsWith(query.trim().toLowerCase())) return null;
  if (!m && query.trim().length < 3) return null;
  const now = wallClock(Date.now(), deviceZone(calendarZone()));
  const words = (m?.[1] ?? "").trim().split(/\s+/).filter(Boolean);
  let when: { date: string; time: string } | null = null;
  for (let n = words.length; n > 0 && !when; n--) when = parseWhen(words.slice(0, n).join(" "), now);
  when ??= parseWhen("tomorrow", now)!;
  const hasTime = !!when.time;
  return {
    title: `Remind me ${whenLabel(when)}`,
    subtext: hasTime ? "Reminds you at that time" : "Reminds you that day at 9:00 AM",
    group: "Reminder",
    icon: <BI.Calendar />,
    onItemClick: () => insert(when!),
  };
}

function dateItems(q: string) {
  const day = (offset: number) => {
    const d = calendarDay();
    d.setDate(d.getDate() + offset);
    return d;
  };
  return [
    { label: "Today", words: ["today", "now"], date: day(0) },
    { label: "Tomorrow", words: ["tomorrow"], date: day(1) },
    { label: "Yesterday", words: ["yesterday"], date: day(-1) },
  ].filter((d) => (q ? d.words.some((w) => w.startsWith(q)) : d.label === "Today"));
}

function avatarDataUrl(name: string, color: string) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" rx="16" fill="${color}"/><text x="16" y="21" font-family="sans-serif" font-size="14" fill="#fff" text-anchor="middle">${(name[0] ?? "?").toUpperCase()}</text></svg>`;
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

/**
 * A published page's content for visitors (lib/visitor.ts): the page's own blocks, embedded
 * databases and sub-pages, read-only and without a live document. Links open other public pages.
 */
export function PublicDoc({ pageId, blocks }: { pageId: string; blocks: unknown[] }) {
  const theme = useResolvedTheme();
  const [preview, setPreview] = useState<Attachment | null>(null);
  const editor = useCreateBlockNote({
    schema,
    domAttributes: { blockContent: { dir: "auto" } },
    _tiptapOptions: { editorProps: {
      handleClick: (_view: unknown, _pos: number, event: MouseEvent) => {
        const link = event.target instanceof Element && event.target.closest<HTMLAnchorElement>("a[href]");
        return !!link && !!editorPageTarget(link.href);
      },
    } },
    extensions: [TableDirection(), HeadingFoldsExtension({ pageId })],
    // An editor needs at least one block; an empty page gets an empty paragraph.
    initialContent: blocks.length ? (blocks as any) : undefined,
    animations: false,
    trailingBlock: false,
  } as any);
  // Code highlighting, as in the live editor.
  useEffect(() => {
    let off = false;
    void import("@blocknote/code-block")
      .then((m) => {
        if (!off && !editor.getExtension("syntaxHighlighting")) editor.registerExtension(m.syntaxHighlighter);
      })
      .catch(() => {});
    return () => {
      off = true;
    };
  }, [editor]);
  return (
    <BlockNoteView
      editor={editor as any}
      editable={false}
      theme={theme}
      slashMenu={false}
      comments={false}
      formattingToolbar={false}
      linkToolbar={false}
      sideMenu={false}
      filePanel={false}
      emojiPicker={false}
      tableHandles={false}
      renderEditor={false}
      className="lit-editor-wrap"
    >
      <PageReferences editor={editor as any} pageId={pageId} editable={false} />
      <div data-editor-page={pageId} className="lit-editor"
        onAuxClickCapture={backgroundIcon}
        onClickCapture={e => {
          if (backgroundIcon(e)) return;
          const link = e.target instanceof Element && e.target.closest<HTMLAnchorElement>("a[href]:not([data-page-id])");
          const target = link && editorPageTarget(link.href);
          if (link && target && !e.defaultPrevented) {
            e.preventDefault();
            e.stopPropagation();
            if (e.metaKey || e.ctrlKey || e.shiftKey) openHref(link.href);
            else navigate(pageHref(target.id) + target.hash);
            return;
          }
          attachmentClick(e, setPreview, id => (editor as any).getBlock(id));
        }}
      >
        <BlockNoteViewEditor />
        <SubpagesFooter pageId={pageId} />
      </div>
      {preview && <FilePreview file={preview} close={() => setPreview(null)} />}
    </BlockNoteView>
  );
}
