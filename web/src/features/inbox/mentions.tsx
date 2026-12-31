import { Avatar as SharedAvatar } from "../../components/Avatar";
// @ mentions: the people menu shared by the page editor and the comment box.
//
// People come from the server (GET /api/inbox/mentionable/:pageId): everyone who can see the
// page. A picked person becomes a real mention node, which notifies them (server/features/inbox.ts):
// "mentioned you in" for page content, "mentioned you in a comment" for comments.
//
// BlockNote's comment editor has no @ menu, so CommentMentions swaps in a comment editor
// that has one (for new comments, replies and edits), and gives comments page mentions too.
import { createContext, forwardRef, useCallback, useContext, useEffect, useMemo, type ReactNode } from "react";
import type { BlockNoteEditor } from "@blocknote/core";
import { SuggestionMenu } from "@blocknote/core/extensions";
import {
  ComponentsContext,
  FormattingToolbar,
  FormattingToolbarController,
  SuggestionMenuController,
  getFormattingToolbarItems,
  useBlockNoteContext,
  useComponentsContext,
  type ComponentProps,
  type DefaultReactSuggestionItem,
} from "@blocknote/react";
import { BlockNoteView } from "@blocknote/mantine";
import { api } from "../../lib/api";
import { findPages, pageItem, uniqueTitles } from "../search/pagePicker";

export type MentionPerson = { id: string; name: string; email?: string; avatar: string | null; color: string };

const PEOPLE_SHOWN = 6;

/** The last answer per page, and the requests on their way. */
const known = new Map<string, MentionPerson[]>();
const loading = new Map<string, Promise<MentionPerson[]>>();

function load(pageId: string): Promise<MentionPerson[]> {
  let list = loading.get(pageId);
  if (!list) {
    list = api<{ users: MentionPerson[] }>(`inbox/mentionable/${pageId}`)
      .then((r) => (known.set(pageId, r.users), r.users))
      .catch(() => known.get(pageId) ?? [])
      .finally(() => loading.delete(pageId));
    loading.set(pageId, list);
  }
  return list;
}

// Sharing changed somewhere: who can see a page may have too, so the next menu asks first.
window.addEventListener("literacy:event", (e) => {
  const type = (e as CustomEvent<{ type: string }>).detail?.type;
  if (type === "access" || type === "shared") known.clear();
});

/**
 * Who can be mentioned on a page (everyone who can see it). The last answer comes at once, so the
 * menu opens with its people instead of an empty box with a spinner. `refresh` also asks the server
 * again in the background: the menu does that each time it opens, and the typing that follows
 * uses the new answer.
 */
export function mentionablePeople(pageId: string | null | undefined, refresh = false): Promise<MentionPerson[]> {
  if (!pageId) return Promise.resolve([]);
  const have = known.get(pageId);
  if (!have) return load(pageId);
  if (refresh) void load(pageId);
  return Promise.resolve(have);
}

function Avatar({ person }: { person: MentionPerson }) {
  return <SharedAvatar user={person} size={20} className="lit-avatar-xs" />;
}

/** The "People" items of an @ menu: picking one inserts a mention of them. */
export async function peopleItems(
  editor: BlockNoteEditor<any, any, any>,
  pageId: string | null | undefined,
  query: string,
): Promise<DefaultReactSuggestionItem[]> {
  const q = query.trim().toLowerCase();
  const people = (await mentionablePeople(pageId, q === "")).filter(
    (u) => u.name.toLowerCase().includes(q) || (!!q && !!u.email && u.email.toLowerCase().startsWith(q)),
  );
  return people.slice(0, PEOPLE_SHOWN).map((u) => ({
    title: u.name,
    group: "People",
    icon: <Avatar person={u} />,
    onItemClick: () => editor.insertInlineContent([{ type: "mention", props: { user: u.id } } as any, " "]),
  }));
}

const PageContext = createContext<string | null>(null);

/** BlockNoteView for one comment editor, as BlockNote's Mantine one, plus the @ menu. */
const CommentEditor = forwardRef<HTMLDivElement, ComponentProps["Comments"]["Editor"]>((props, ref) => {
  const { className, autoFocus, onFocus, onBlur, editor, editable } = props;
  const pageId = useContext(PageContext);
  const context = useBlockNoteContext();
  const getItems = useCallback(
    async (query: string) => {
      const [people, pages] = await Promise.all([peopleItems(editor, pageId, query), findPages(query, { exclude: pageId })]);
      const mention = (id: string) => editor.insertInlineContent([{ type: "pageMention", props: { pageId: id } } as any, " "]);
      return uniqueTitles([...people, ...pages.map((r) => pageItem(r, () => mention(r.id)))]);
    },
    [editor, pageId],
  );
  // A comment box that can be typed in loads its @ menu's people now, before the first @.
  useEffect(() => {
    if (editable !== false) void mentionablePeople(pageId);
  }, [pageId, editable]);

  // Esc with the @ menu open closes only the menu. Without this the comment box's own
  // Escape handling also runs (it asks to discard the comment) and the menu stays open.
  // Listening on the document in the capture phase runs before both.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.isComposing) return;
      if (!(e.target instanceof Node) || !editor.domElement?.contains(e.target)) return;
      const menu = editor.getExtension(SuggestionMenu);
      if (!menu?.shown()) return;
      e.preventDefault();
      e.stopPropagation();
      menu.closeMenu();
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [editor]);

  return (
    <BlockNoteView
      autoFocus={autoFocus}
      className={className}
      editor={editor}
      sideMenu={false}
      slashMenu={false}
      tableHandles={false}
      filePanel={false}
      formattingToolbar={false}
      editable={editable}
      theme={context?.colorSchemePreference}
      ref={ref}
      onFocus={onFocus}
      onBlur={onBlur}
    >
      <FormattingToolbarController formattingToolbar={CommentToolbar} />
      {editable && <SuggestionMenuController triggerCharacter="@" getItems={getItems} />}
    </BlockNoteView>
  );
});

function CommentToolbar() {
  // No indent or alignment buttons: a comment is a few lines of text.
  const items = getFormattingToolbarItems([]).filter((el) => !/^(nestBlock|unnestBlock|textAlign)/.test(String(el.key)));
  return <FormattingToolbar blockTypeSelectItems={[]}>{items}</FormattingToolbar>;
}

/** Wrap the comment UI (composer, threads, sidebar) of a page's editor: its comment boxes get the @ menu. */
export function CommentMentions({ pageId, children }: { pageId: string; children: ReactNode }) {
  const base = useComponentsContext();
  const value = useMemo(() => base && { ...base, Comments: { ...base.Comments, Editor: CommentEditor } }, [base]);
  return (
    <PageContext.Provider value={pageId}>
      {value ? <ComponentsContext.Provider value={value}>{children}</ComponentsContext.Provider> : children}
    </PageContext.Provider>
  );
}
