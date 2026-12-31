// The list shown in the "Keyboard shortcuts" panel.
import { commandOf, turnCommands, TURN_INTO, type CommandId } from "./commands";
import { historyKeys, isMac, pageFindKey, pageReplaceKey, workspaceKeys } from "./shortcuts";

/**
 * A shortcut says which command it runs, by its name in the command menu, or that it is `basic`:
 * keys that only type, move or select, which nobody looks up as a command. A test checks that
 * every named command is really in the menu.
 */
type Shortcut = { label: string; keys: string; alt?: string } & ({ command: string; basic?: undefined } | { basic: true; command?: undefined });
/** `text` is something to type (markdown and slash commands). */
export type HelpEntry = Shortcut | { label: string; text: string };
export type HelpSection = { title: string; entries: HelpEntry[] };

/** An app-wide command, listed under its own name unless `label` says more. */
const app = (command: string, keys: string, label = command, alt?: string): HelpEntry => ({ label, keys, alt, command });
const basic = (label: string, keys: string, alt?: string): HelpEntry => ({ label, keys, alt, basic: true });
/** A command from commands.ts. Some have no keys on this system. */
const own = (id: CommandId, label?: string): HelpEntry[] => {
  const { label: command, keys, alt } = commandOf(id);
  return keys ? [{ label: label ?? command, keys, alt, command }] : [];
};

export const HELP_SECTIONS: HelpSection[] = [
  {
    title: "General",
    entries: [
      app("Search pages", workspaceKeys.search[0], "Search pages and commands", workspaceKeys.search[1]),
      // Opens the command menu itself.
      basic("Search commands", workspaceKeys.commands),
      app("Switch workspace…", workspaceKeys.switchWorkspace, "Switch workspace"),
      app("Jump to heading", workspaceKeys.jumpHeading),
      app("Move page to…", workspaceKeys.move, "Move current page"),
      ...(workspaceKeys.newPage ? [app("New page", workspaceKeys.newPage, "New page inside the current page, beside a database, or in Private with no page open")] : []),
      app("Open Settings", workspaceKeys.settings, "Open settings"),
      app("Toggle sidebar", workspaceKeys.sidebar, "Toggle the sidebar"),
      app("Go back", workspaceKeys.back),
      app("Go forward", workspaceKeys.forward),
      ...(isMac ? [
        app("Go back", workspaceKeys.backArrow, "Go back outside text editing"),
        app("Go forward", workspaceKeys.forwardArrow, "Go forward outside text editing"),
      ] : []),
      app("Open parent page", workspaceKeys.parent, "Go to the parent page"),
      app("Copy page link", workspaceKeys.copyLink, "Copy the page link"),
      app("Rename page", workspaceKeys.rename),
      app("Find on page", pageFindKey),
      app("Replace on page", pageReplaceKey),
      app("Keyboard shortcuts", workspaceKeys.help[0], undefined, "?"),
    ],
  },
  {
    title: "Sidebar",
    entries: [
      app("Focus sidebar", workspaceKeys.focusSidebar, "Focus sidebar on the current page"),
      basic("Move between pages", "ArrowUp", "ArrowDown"),
      basic("Select a range of pages", "Shift+Click"),
      basic("Add or remove a page from the selection", "Mod+Shift+Click"),
      basic("Extend the selection", "Shift+ArrowUp", "Shift+ArrowDown"),
      basic("Open page actions", "Shift+F10"),
      basic("Clear the selection", "Escape"),
      basic("Collapse or move to the parent page", "ArrowLeft"),
      basic("Expand or move to the first subpage", "ArrowRight"),
      basic("Open the highlighted page", "Enter"),
      basic("Return to the editor", "Escape"),
    ],
  },
  {
    title: "Text formatting",
    entries: [
      ...own("bold"),
      ...own("italic"),
      ...own("underline"),
      ...own("strike"),
      ...own("code"),
      ...own("link", "Add a link (with text selected)"),
      ...own("comment", "Comment (with text selected)"),
      ...own("lastColor", "Apply the last used color"),
      basic("Line break inside a block", "Shift+Enter"),
      app("Undo", historyKeys.undo),
      app("Redo", historyKeys.redo, undefined, isMac ? undefined : "Ctrl+Y"),
    ],
  },
  { title: "Turn into", entries: turnCommands.flatMap(({ id }, i) => own(id, TURN_INTO[i].label)) },
  {
    title: "Blocks",
    entries: [
      basic("Select the current block", "Escape"),
      ...own("copyBlockLink"),
      basic("Select the block, then all blocks", "Mod+A"),
      basic("Select another block", "ArrowDown", "ArrowUp"),
      basic("Extend the selection", "Shift+ArrowDown", "Shift+ArrowUp"),
      basic("Edit the selected block", "Enter"),
      ...own("deleteBlock", "Delete selected blocks"),
      ...own("moveUp"),
      ...own("moveDown"),
      ...own("indent"),
      ...own("outdent"),
      ...own("blockMenu", "Turn into, color, delete…"),
      ...own("foldSection", "Fold or unfold the current section, toggle or list item"),
      ...own("foldAll", "Fold or unfold all headings and toggles"),
      ...own("foldBlock", "Fold or unfold the heading, toggle or list item you are on"),
      ...own("checkTodo", "Check or uncheck the to-do you are on"),
      ...own("openLink", "Open the link or sub-page you are on in a new tab"),
    ],
  },
  {
    title: "Databases",
    entries: [
      basic("Move between cells", "ArrowDown", "Tab"),
      basic("Edit the selected cell", "Enter"),
      basic("Select a range of cells", "Shift+ArrowDown", "Shift+ArrowRight"),
      ...own("fillDown"),
      ...own("fillRight"),
      basic("Copy, cut, paste cells", "Mod+C", "Mod+V"),
      ...own("clearCells", "Clear the selected cells"),
      basic("Select all rows", "Mod+A"),
      ...own("rowMenu", "Row menu for the selection"),
      app("Previous row", workspaceKeys.previousRow, "Previous row in side peek"),
      app("Next row", workspaceKeys.nextRow, "Next row in side peek"),
    ],
  },
  {
    title: "Markdown",
    entries: [
      { label: "Bold", text: "**text**" },
      { label: "Italic", text: "*text*" },
      { label: "Inline code", text: "`text`" },
      { label: "Strikethrough", text: "~text~" },
      { label: "Heading 1, 2, 3", text: "# · ## · ###" },
      { label: "Bulleted list", text: "- · * · +" },
      { label: "Numbered list", text: "1. · a. · i." },
      { label: "To-do list", text: "[]" },
      { label: "Toggle list", text: ">" },
      { label: "Quote", text: "\"" },
      { label: "Code block", text: "```" },
      { label: "Divider", text: "---" },
    ],
  },
  {
    title: "Commands",
    entries: [
      { label: "Insert a block", text: "/" },
      { label: "Mention a person, page or date", text: "@" },
      { label: "Create or link a sub-page", text: "+" },
      { label: "Emoji", text: ":" },
      { label: "Text, headings, lists", text: "/text /h1 /todo /bullet /num /toggle" },
      { label: "Other blocks", text: "/quote /div /code /callout /page /image /table" },
      { label: "Actions", text: "/delete /turn /color /red" },
    ],
  },
];

/** Only in the desktop app. Browsers keep these keys for their own tabs. */
export const tabHelp = (newWindow: boolean, closeWindow: boolean): HelpSection => ({
  title: "Page tabs",
  entries: [
    // The desktop app's own menu opens windows.
    ...(newWindow ? [basic("New window", "Mod+Shift+N")] : []),
    app("New tab", workspaceKeys.newTab),
    app("Pin tab", workspaceKeys.pinTab, "Pin or unpin tab"),
    app("Close tab", workspaceKeys.closeTab),
    ...(closeWindow ? [basic("Close window", "Mod+Shift+W")] : []),
    app("Reopen closed tab", workspaceKeys.reopenTab),
    basic("Select tab 1 through 8", "Mod+1…8"),
    basic("Last tab", "Mod+9"),
    app("Previous tab", workspaceKeys.previousTab[0], undefined, workspaceKeys.previousTab[1]),
    app("Next tab", workspaceKeys.nextTab[0], undefined, workspaceKeys.nextTab[1]),
  ],
});
