import { useEffect, useLayoutEffect, useState } from "react";
import { I } from "./Icons";
import { BI, BLOCK_TYPES } from "./editor/blockTypes";
import { MovePageDialog } from "./MovePanel";
import { usePeekId } from "../features/database/Peek";
import { pageAbilities } from "../features/sharing/access";
import { onDevice, previousWorkspaceId, switchWorkspace, treeMap, usePage, type Bootstrap } from "../lib/api";
import { InboxIcon } from "../features/inbox/Inbox";
import { WorkspaceIcon } from "../features/workspaces/common";
import type { WorkspaceSummary } from "../../../shared/types";
import { openPageTab, useOpenTabs } from "../lib/pageTabs";
import { bindGlobalShortcuts, isTypingTarget, pageFindKey, pageReplaceKey, workspaceKeys } from "../lib/shortcuts";
import { EDITOR_COMMAND, STEP_ROW, TABLE_COMMAND, TURN_INTO, blockCommands, commandOf, keysOf, tableCommands, textCommands, turnCommands,
  type EditorCommandId, type TableCommandId } from "../lib/commands";
import { openPage } from "../lib/router";
import { resolvedTheme, setThemePref } from "../lib/theme";
import { CommandPalette, type Command, type CommandGroup } from "./CommandPalette";
import { QuickSwitcher } from "../features/search/QuickSwitcher";
import { JumpToHeading } from "./Outline";
import { copyPageLink, ExportDialog, NewTabIcon, pageCommands, PageNotifications } from "./PageMenu";
import { HistoryDialog } from "./HistoryDialog";
import { createAndOpen } from "./Sidebar";
import { toast } from "./Toast";

async function createFromCommand(kind: "page" | "database" | "tasks", parentId: string | null, isPrivate = true) {
  // The request may take a while. Stop typing into the page we are leaving.
  const active = document.activeElement;
  const previous = active instanceof HTMLElement && isTypingTarget(active) ? active : null;
  // The editor can reclaim focus after a click. Keep only the outgoing field
  // inert until navigation or failure, leaving the rest of the UI usable.
  if (previous) {
    previous.inert = true;
    previous.blur();
  }
  let failed = false;
  try {
    const place = { parentId, asSubpage: !!parentId, isPrivate: !parentId && isPrivate };
    // A ready task database: Name, Status, Assignee, Due; a board and My tasks.
    await (kind === "tasks" ? createAndOpen({ kind: "database", title: "Tasks", tasks: true, ...place }) : createAndOpen({ kind, ...place }));
  } catch (error) {
    failed = true;
    toast((error as Error).message);
  } finally {
    if (previous) previous.inert = false;
    if (failed && previous?.isConnected && document.activeElement === document.body) previous.focus({ preventScroll: true });
  }
}

const EDITOR_ICONS = {
  bold: <b>B</b>,
  italic: <i>I</i>,
  underline: <u>U</u>,
  strike: <s>S</s>,
  code: <BI.Code />,
  link: <I.Link />,
  comment: <I.Comment />,
  lastColor: <I.Color />,
  foldSection: <I.Collapse />,
  foldBlock: <I.Collapse />,
  foldAll: <I.Collapse />,
  checkTodo: <BI.Todo />,
  openLink: <NewTabIcon />,
  moveUp: <I.ChevronDown style={{ transform: "rotate(180deg)" }} />,
  moveDown: <I.ChevronDown />,
  indent: <I.Arrow style={{ transform: "scaleX(-1)" }} />,
  outdent: <I.Arrow />,
  blockMenu: <I.Dots />,
  copyBlockLink: <I.Link />,
  deleteBlock: <I.Trash />,
} satisfies Record<Exclude<EditorCommandId, `turnInto${number}`>, React.ReactNode>;

const TABLE_ICONS: Record<TableCommandId, React.ReactNode> = {
  fillDown: <I.ChevronDown />,
  fillRight: <I.Chevron />,
  clearCells: <I.Close />,
  rowMenu: <I.Dots />,
};

type PagePanel = { id: string; kind: "history" | "export" | "notify" };

type Picker = "headings" | "workspaces";

export function WorkspaceCommands({ open, commandsOnly, picker, pick, destinations, moving, move, boot, pageId, onClose, search, help, support, toggleSidebar }: {
  open: boolean;
  commandsOnly: boolean;
  picker: Picker | null;
  pick: (picker: Picker) => void;
  destinations: WorkspaceSummary[];
  moving: boolean;
  move: () => void;
  boot: Bootstrap;
  pageId: string | null;
  onClose: () => void;
  search: () => void;
  help: () => void;
  support: () => void;
  toggleSidebar: () => void;
}) {
  // Page actions must target the foreground page, including row previews.
  const tabs = useOpenTabs();
  const peek = usePeekId("peek");
  const row = usePeekId();
  const target = peek || row || pageId;
  const [panel, setPanel] = useState<PagePanel | null>(null);
  const { data, isLoading, isError } = usePage(target);
  const detail = !isError && data?.page.id === target && !data.page.deletedAt && data.access &&
    (!row || data.page.databaseId === pageId) ? data : undefined;
  useEffect(() => {
    if (panel && (open || moving || picker || panel.id !== target || !detail)) setPanel(null);
  }, [panel, open, moving, picker, target, detail]);
  const can = detail && pageAbilities(detail.page, detail.access);
  // New pages go inside a page, but beside a database: rows are added in its views.
  const database = detail?.page.kind === "database" ? detail.page : undefined;
  const parentId = database ? database.parentId : target;
  const above = usePage(database?.parentId ?? null);
  const parentDetail = !database ? detail : !above.isError && above.data?.page.id === parentId ? above.data : undefined;
  const quick: Command[] = [
    { id: "search", icon: <I.Search />, label: "Search pages",
      description: "Find pages and database rows by title or content.", keywords: "find workspace", shortcut: workspaceKeys.search, run: search },
  ];
  const pageActions: Command[] = [];
  /** Commands for the text, block or cell with the cursor. */
  const editing: CommandGroup[] = [];
  /** The page in front: a preview, or the page itself. */
  const surface = () => document.querySelector(peek || row ? '.lit-db-peek:not([aria-hidden="true"])' : ".lit-main .lit-scroller");
  const member = boot.role !== "guest";
  // Only an empty workspace defaults to Private. Never redirect a child into
  // a different location while checking access, or make it a database row.
  const parent = parentDetail?.page;
  const canNest = parent?.kind === "page" && !parent.locked && !parent.deletedAt && pageAbilities(parent, parentDetail?.access).edit;
  const isPrivate = !target || !!database?.isPrivate;
  if (parentId ? canNest : member) {
    const destination = parent
      ? <><I.Page size={13} aria-hidden /><bdi title={parent.title || "Untitled"}>{parent.title || "Untitled"}</bdi></>
      : isPrivate ? <><I.Lock size={13} aria-hidden /> Private</> : boot.workspace?.name ?? "Workspace";
    quick.push({
      icon: <I.Edit />, label: "New page",
      description: "Create a blank page and open it for writing.", keywords: parent ? "create child subpage" : "create",
      destination, shortcut: workspaceKeys.newPage, run: () => createFromCommand("page", parentId, isPrivate),
    }, {
      icon: <I.Database />, label: "New database",
      description: "Start with an empty table. Add properties, rows and views as you go.", keywords: "create db table",
      destination, run: () => createFromCommand("database", parentId, isPrivate),
    }, {
      icon: <I.CircleCheck />, label: "New task database",
      description: "A board of tasks with Status, Assignee and Due, and a My tasks view of yours.", keywords: "create todo to-do assign my tasks",
      destination, run: () => createFromCommand("tasks", parentId, isPrivate),
    });
  }
  if (member) quick.push({
    icon: <I.Lock />, label: "New private page",
    description: "Create a top-level page in your Private section.", keywords: "create root",
    run: () => createFromCommand("page", null),
  });
  const pickerBlockers = ".lit-modal-backdrop, .lit-popover, dialog[open], .bn-suggestion-menu, .lit-inbox-panel";
  if (destinations.length) quick.push({
    icon: <I.SwitchWorkspace />, label: "Switch workspace…",
    description: "Choose another workspace. The previous one is selected first when available.", keywords: "change workspace",
    shortcut: workspaceKeys.switchWorkspace, run: () => pick("workspaces"), opensPalette: true, blockedBy: pickerBlockers,
  });
  // Navigation shortcuts work as soon as the route changes, even before the
  // page loads. Keep the palette's permission checks on the foreground page.
  if (target && (!open || detail) && (detail?.page.kind ?? treeMap(boot.tree).get(target)?.kind) !== "database") {
    pageActions.push({
      icon: <BI.Numbered />, label: "Jump to heading",
      description: "Find a heading and scroll straight to that section.", keywords: "outline table of contents section",
      shortcut: workspaceKeys.jumpHeading, run: () => pick("headings"), opensPalette: true, blockedBy: pickerBlockers,
    });
    const inEditor = (id: EditorCommandId) => () => {
      const editor = surface()?.querySelector(`.lit-editor[data-editor-page="${CSS.escape(target)}"] .bn-editor`);
      editor?.dispatchEvent(new CustomEvent(EDITOR_COMMAND, { detail: id }));
    };
    const { foldSection, foldAll, foldBlock, checkTodo, ...rest } = EDITOR_ICONS;
    const command = (id: EditorCommandId, icon: React.ReactNode): Command => {
      const { label, description, keywords, keys } = commandOf(id);
      return { icon, label, description, keywords, shownKeys: keys, run: inEditor(id) };
    };
    // The app listens for these two itself, so they work while the text is not focused.
    const global = (id: "foldSection" | "foldAll", icon: React.ReactNode): Command =>
      ({ ...command(id, icon), shortcut: keysOf(id), blockedBy: pickerBlockers });
    if (can?.edit && !detail?.page.locked) {
      pageActions.push(global("foldSection", foldSection), command("foldBlock", foldBlock), command("checkTodo", checkTodo));
      const more = (list: { id: EditorCommandId }[]) => list.flatMap(({ id }) =>
        id in rest ? [{ ...command(id, rest[id as keyof typeof rest]), onlyInCommands: true }] : []);
      editing.push(
        { label: "Text", commands: more(textCommands) },
        { label: "Turn into", commands: turnCommands.map(({ id }, i) =>
          ({ ...command(id, BLOCK_TYPES.find(t => t.label === TURN_INTO[i].label)?.icon), onlyInCommands: true })) },
        { label: "Blocks", commands: more(blockCommands) },
      );
    }
    pageActions.push(global("foldAll", foldAll));
  }
  if (open && target) pageActions.push({
    icon: <I.Search />, label: "Find on page",
    description: "Search the text of this page and step through the matches.", keywords: "search text", shownKeys: pageFindKey,
    // The search waits for this menu to close.
    run: () => void setTimeout(() => document.dispatchEvent(new Event("literacy:find-page"))),
  });
  if (open && target) pageActions.push({
    icon: <I.Search />, label: "Replace on page",
    description: "Find text in this page's title and body and replace it.", keywords: "search find replace text", shownKeys: pageReplaceKey,
    run: () => void setTimeout(() => document.dispatchEvent(new Event("literacy:replace-page"))),
  });
  if (open && surface()?.querySelector(".lit-db-table-outer")) editing.push({ label: "Table", commands: tableCommands.map(
    ({ id, label, description, keywords, keys }) => ({
      icon: TABLE_ICONS[id], label, description, keywords, shownKeys: keys, onlyInCommands: true,
      run: () => {
        const tables = [...surface()?.querySelectorAll(".lit-db") ?? []];
        // The table with the selection takes the command by canceling the event.
        if (tables.every(table => table.dispatchEvent(new CustomEvent(TABLE_COMMAND, { detail: id, cancelable: true })))) {
          toast(id === "rowMenu" ? "Select a row or a cell first" : "Select a cell first");
        }
      },
    })) });
  if (row && !peek) for (const [step, label, keys] of [[-1, "Previous row", workspaceKeys.previousRow], [1, "Next row", workspaceKeys.nextRow]] as const) {
    pageActions.push({
      icon: <I.ChevronDown style={step < 0 ? { transform: "rotate(180deg)" } : undefined} />, label,
      description: `Show the ${step < 0 ? "row above" : "row below"} in this preview.`, keywords: "database side peek", shownKeys: keys,
      run: () => document.dispatchEvent(new CustomEvent(STEP_ROW, { detail: step })),
    });
  }
  const linkId = open ? detail?.page.id : target;
  if (linkId) {
    const tree = treeMap(boot.tree);
    const parentId = detail ? detail.page.parentId : tree.get(linkId)?.parentId;
    pageActions.push({
      icon: <I.Link />, label: "Copy page link", keywords: "url", shortcut: workspaceKeys.copyLink,
      description: "Copy a link to this page without changing who can open it.",
      run: () => void copyPageLink(linkId).catch(e => toast(e.message)),
    });
    if (parentId && tree.has(parentId)) pageActions.push({
      icon: <I.Move style={{ transform: "rotate(-90deg)" }} />, label: "Open parent page",
      description: "Go up one level to the page or database that contains this page.",
      shortcut: workspaceKeys.parent, run: () => openPage(parentId),
    });
  }
  if (can?.move) pageActions.push({
    icon: <I.Move />, label: "Move page to…",
    description: "Choose a new location for this page and its subpages.", keywords: "relocate change parent",
    shortcut: workspaceKeys.move, blockedBy: ".lit-modal-backdrop, .lit-popover", run: move,
  });
  if (detail && can?.edit && !detail.page.locked) pageActions.push({
    icon: <I.Edit />, label: "Rename page",
    description: "Select the title so you can type a new name.", keywords: "title",
    shortcut: workspaceKeys.rename, blockedBy: pickerBlockers,
    run: () => {
      const selector = row || peek ? `.lit-db-peek[data-page-id="${CSS.escape(detail.page.id)}"] .lit-db-peek-title` : ".lit-page .lit-title";
      const title = document.querySelector<HTMLTextAreaElement>(selector);
      title?.focus();
      title?.select();
    },
  });
  if (open && detail && can) {
    const { page, isFavorite } = detail;
    const { id } = page;
    const actions = pageCommands(page, can, isFavorite, boot);
    const include = (...commands: (Command | false)[]) => {
      for (const command of commands) if (command) pageActions.push(command);
    };
    include(actions.contents, actions.duplicate, actions.favorite);
    if (row || peek) pageActions.push(
      { icon: <I.Page />, label: "Open as full page",
        description: "Expand the preview to fill the current tab.", keywords: "preview side peek", run: () => openPage(id) },
      { icon: <NewTabIcon />, label: "Open preview in a tab",
        description: "Keep your place and open the preview in a separate tab.", run: () => openPageTab(id) },
    );
    if (can.edit) pageActions.push({
      icon: <I.Clock />, label: "Version history",
      description: "Review earlier versions of this page.", keywords: "page history restore", run: () => setPanel({ id, kind: "history" }),
    });
    if (actions.canNotify) pageActions.push({
      icon: <I.Comment />, label: "Notify me",
      description: "Choose which comments on this page appear in your inbox.", keywords: "follow unfollow notifications comments", run: () => setPanel({ id, kind: "notify" }),
    });
    include(actions.width, actions.small, ...actions.fonts.filter(f => f.font !== page.font), actions.template);
    pageActions.push({ icon: <I.Download />, label: "Export page",
      description: "Download this page as Markdown or PDF.", keywords: "download markdown pdf",
      run: () => setPanel({ id, kind: "export" }) });
    // Mod+Z in the filter input should keep undoing typing there.
    include(actions.csv, actions.undo, actions.redo, actions.lock, actions.trash);
  }
  const navigation: Command[] = [
    { icon: <I.Arrow />, label: "Go back",
      description: "Return to the previous location in your browsing history.", shortcut: workspaceKeys.back, run: () => history.back() },
    { icon: <I.Chevron />, label: "Go forward",
      description: "Revisit the next location after going back.", shortcut: workspaceKeys.forward, run: () => history.forward() },
  ];
  const workspace: Command[] = [
    // The Inbox exists only with an account on a server, as in the sidebar.
    ...(onDevice ? [] : [{ icon: <InboxIcon />, label: "Open inbox",
      description: "See mentions, comments, replies and other updates on your pages.", keywords: "notifications mentions updates comments",
      blockedBy: '[aria-modal="true"], .lit-modal-backdrop', run: () => window.dispatchEvent(new Event("literacy:inbox")) }]),
    { icon: <I.Settings />, label: "Open Settings",
      description: "Manage your account, preferences and workspace.", keywords: "preferences account", shortcut: workspaceKeys.settings,
      blockedBy: '[aria-modal="true"], .lit-modal-backdrop', run: () => window.dispatchEvent(new Event("literacy:settings")) },
    { icon: <I.SidebarToggle />, label: "Toggle sidebar",
      description: "Hide the sidebar for more writing space or bring it back.", shortcut: workspaceKeys.sidebar, run: toggleSidebar },
    { icon: <I.SidebarToggle />, label: "Focus sidebar",
      description: "Reveal the current page or its database and navigate with the arrow keys.", keywords: "reveal current page tree navigation",
      shortcut: workspaceKeys.focusSidebar, blockedBy: '[aria-modal="true"], .lit-modal-backdrop, .lit-popover',
      run: () => window.dispatchEvent(new CustomEvent("literacy:focus-sidebar", { detail: detail?.page.databaseId })) },
    { icon: <I.Collapse />, label: "Collapse all",
      description: "Fold expanded pages in the sidebar to hide their subpages.", keywords: "sidebar fold pages tree", run: () => window.dispatchEvent(new Event("literacy:collapse-all")) },
    { icon: <I.Sun />, label: "Toggle dark mode",
      description: "Switch between light and dark appearance.", keywords: "theme light", run: () => setThemePref(resolvedTheme() === "dark" ? "light" : "dark") },
    { icon: <I.Keyboard />, label: "Keyboard shortcuts",
      description: "Browse shortcuts for navigation, editing and more.", keywords: "help", shortcut: workspaceKeys.help, run: help },
    { icon: <I.Help />, label: "Support and questions",
      description: "Find where to ask a question, report a bug or share feedback.", keywords: "help ask feedback report bug github issues documentation", run: support },
  ];
  const groups: CommandGroup[] = [
    { label: "Quick actions", commands: quick },
    { label: "Current page", commands: pageActions },
    { label: "Navigation", commands: navigation },
    { label: "Workspace", commands: workspace },
    ...editing,
  ];
  // Use the same command definitions for the page and the palette. While the
  // palette is open it owns the keys so it can restore focus before running.
  useLayoutEffect(() => {
    if (open) return;
    const commands = groups.flatMap(g => g.commands);
    return bindGlobalShortcuts(commands.flatMap(({ shortcut, run, blockedBy }) => shortcut ? [{
      combo: shortcut,
      run: e => {
        if (e.repeat || (blockedBy && document.querySelector(blockedBy))) return;
        run();
      },
    }] : []));
  });

  if (!open && !picker && !moving && panel && panel.id === target && detail) {
    const close = () => setPanel(null);
    if (panel.kind === "history" && can?.edit) return <HistoryDialog pageId={panel.id} locked={detail.page.locked} onClose={close} />;
    if (panel.kind === "export") return <ExportDialog key={panel.id} page={detail.page} onClose={close} />;
    if (panel.kind === "notify") return <PageNotifications pageId={panel.id} onClose={close} />;
  }
  if (moving) {
    if (detail && can?.move) return <MovePageDialog key={detail.page.id} pageId={detail.page.id} onClose={onClose} />;
    return isLoading ? null : <MoveUnavailable onClose={onClose} />;
  }
  if (!open && !picker) return null;
  // PageTabs owns the context-sensitive keys for the active or right-clicked tab.
  if (tabs?.commands.length) groups.push({ label: "Tabs", commands: tabs.commands });
  if (member) workspace.push({ icon: <I.Import />, label: "Import pages",
    description: "Bring content from files or another app into this workspace.", keywords: "markdown csv", run: () => window.dispatchEvent(new Event("literacy:import")) });
  return <WorkspacePalette commandsOnly={commandsOnly} groups={groups} picker={picker} destinations={destinations} userId={boot.user.id}
    pageId={target} peek={!!(peek || row)} onClose={onClose} />;
}

function WorkspacePalette({ groups, commandsOnly, picker, destinations, userId, pageId, peek, onClose }: {
  groups: CommandGroup[];
  commandsOnly: boolean;
  picker: Picker | null;
  destinations: WorkspaceSummary[];
  userId: string;
  pageId: string | null;
  peek: boolean;
  onClose: () => void;
}) {
  // Keep the original focus when a command opens another picker.
  const [previous] = useState(() => document.activeElement);
  const [cursor] = useState(() => previous?.matches(".bn-editor")
    ? document.getSelection()?.focusNode?.parentElement?.closest("[data-content-type]") : null);
  const close = () => {
    onClose();
    if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
  };
  useLayoutEffect(() => {
    if (picker === "workspaces" && !destinations.length) close();
  });
  if (picker === "workspaces") {
    const commands = destinations.map(w => ({
      id: w.id, label: w.name, icon: <WorkspaceIcon name={w.name} icon={w.icon} size="sm" />,
      run: () => void switchWorkspace(w.id),
    }));
    return <CommandPalette key="workspaces" groups={[{ label: "Workspaces", commands }]} onClose={close}
      picker={{ title: "Switch workspace", action: "Switch", empty: "No matching workspaces",
        initial: previousWorkspaceId(userId) }} />;
  }
  if (picker === "headings") return <JumpToHeading key={pageId} pageId={pageId} peek={peek} cursor={cursor} onClose={close} />;
  return <QuickSwitcher groups={groups} commandsOnly={commandsOnly} onClose={onClose} />;
}

function MoveUnavailable({ onClose }: { onClose: () => void }) {
  useEffect(() => {
    toast("No movable page is open");
    onClose();
  }, [onClose]);
  return null;
}
