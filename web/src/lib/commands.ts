// The commands that work on the text, block or table cell you are in. Each is defined once here,
// with its shortcut. The editor's keys, the command menu, the toolbar and the shortcuts panel all
// read this list, so a shortcut can't exist without a command to find it by.
//
// App-wide commands (search, new page, go back…) need the workspace, so they live in
// WorkspaceCommands.tsx and take their keys from workspaceKeys.
import { copyBlockKey, editorActivateKey, foldKeys, turnIntoCombo } from "./shortcuts";

/** Block types for Cmd+Opt+0..9, in menu order. */
export const TURN_INTO: ({ label: string; type: string; props?: Record<string, unknown> } | { label: string; type: "page" })[] = [
  { label: "Text", type: "paragraph" },
  { label: "Heading 1", type: "heading", props: { level: 1 } },
  { label: "Heading 2", type: "heading", props: { level: 2 } },
  { label: "Heading 3", type: "heading", props: { level: 3 } },
  { label: "To-do list", type: "checkListItem" },
  { label: "Bulleted list", type: "bulletListItem" },
  { label: "Numbered list", type: "numberedListItem" },
  { label: "Toggle list", type: "toggleListItem" },
  { label: "Code", type: "codeBlock" },
  { label: "Page", type: "page" },
];

type Definition = {
  label: string;
  description: string;
  keywords?: string;
  keys?: string;
  /** Other keys for the same command. */
  alt?: string;
};

const TEXT = {
  bold: { label: "Bold", description: "Make the selected text bold, or the text you type next.", keywords: "strong format", keys: "Mod+B" },
  italic: { label: "Italic", description: "Make the selected text italic, or the text you type next.", keywords: "emphasis format", keys: "Mod+I" },
  underline: { label: "Underline", description: "Underline the selected text, or the text you type next.", keywords: "format", keys: "Mod+U" },
  strike: { label: "Strikethrough", description: "Cross out the selected text, or the text you type next.", keywords: "cross out format", keys: "Mod+Shift+S" },
  code: { label: "Inline code", description: "Show the selected text as code, or the text you type next.", keywords: "monospace format", keys: "Mod+E" },
  link: { label: "Add link", description: "Link the selected text to a page or a web address.", keywords: "url hyperlink", keys: "Mod+K" },
  comment: { label: "Add comment", description: "Comment on the selected text, or on the block the cursor is in.", keywords: "discuss feedback", keys: "Mod+Shift+C" },
  lastColor: { label: "Apply last color", description: "Use the last color you picked on the selected text or block.", keywords: "colour highlight background", keys: "Mod+Shift+H" },
} satisfies Record<string, Definition>;

const BLOCKS = {
  foldSection: { label: "Fold or unfold section", description: "Hide or show the section, toggle or list item around the cursor, from anywhere inside it.",
    keywords: "collapse expand current heading toggle list bullet nested", keys: foldKeys.section },
  foldBlock: { label: "Fold or unfold here", description: "Hide or show what is under the heading, toggle or list item the cursor is on.",
    keywords: "collapse expand current heading toggle list bullet nested", keys: editorActivateKey },
  foldAll: { label: "Fold or unfold all", description: "Fold every heading and toggle, or open them all if any is folded. Folded lists stay as they are.",
    keywords: "collapse expand headings sections toggles everything", keys: foldKeys.all },
  checkTodo: { label: "Check or uncheck to-do", description: "Mark the to-do the cursor is on as done, or not done.",
    keywords: "checkbox checklist todo task tick complete", keys: editorActivateKey },
  openLink: { label: "Open link or sub-page", description: "Open the link or sub-page the cursor is on in a new tab.",
    keywords: "follow go to url subpage", keys: editorActivateKey },
  moveUp: { label: "Move block up", description: "Swap the current block, or the selected ones, with the block above.", keywords: "reorder line", keys: "Mod+Shift+ArrowUp" },
  moveDown: { label: "Move block down", description: "Swap the current block, or the selected ones, with the block below.", keywords: "reorder line", keys: "Mod+Shift+ArrowDown" },
  indent: { label: "Indent block", description: "Put the current block, or the selected ones, inside the block above.", keywords: "nest", keys: "Tab", alt: "Mod+Shift+ArrowRight" },
  outdent: { label: "Outdent block", description: "Take the current block, or the selected ones, out of the block around it.", keywords: "unnest unindent", keys: "Shift+Tab", alt: "Mod+Shift+ArrowLeft" },
  blockMenu: { label: "Open block menu", description: "Turn into, color, delete and more for the current block or the selected ones.", keywords: "actions options", keys: "Mod+/" },
  copyBlockLink: { label: "Copy link to block", description: "Copy a link that opens this page at the current block.", keywords: "url anchor", keys: copyBlockKey ?? undefined },
  deleteBlock: { label: "Delete block", description: "Delete the current block, or the selected ones. The keys work once a block is selected with Esc.", keywords: "remove", keys: "Backspace", alt: "Delete" },
} satisfies Record<string, Definition>;

const TABLE = {
  fillDown: { label: "Fill down", description: "Copy the top selected cell into the ones below, or the cell above into this one.", keywords: "table database cells", keys: "Mod+D" },
  fillRight: { label: "Fill right", description: "Copy the first selected cell into the ones after it, or the previous cell into this one.", keywords: "table database cells", keys: "Mod+R" },
  clearCells: { label: "Clear selected cells", description: "Empty the selected cells and keep their rows.", keywords: "table database delete", keys: "Backspace", alt: "Delete" },
  rowMenu: { label: "Open row menu", description: "Actions for the rows you have selected cells in.", keywords: "table database options", keys: "Mod+/" },
} satisfies Record<string, Definition>;

type TurnId = `turnInto${number}`;
const TURNS = Object.fromEntries(TURN_INTO.map(({ label, type }, digit) => [`turnInto${digit}`, {
  label: `Turn into ${label}`,
  description: type === "page" ? "Move this block to a new sub-page and leave a link to it here."
    : `Change the current block, or the selected ones, to ${label.toLowerCase()}.`,
  keywords: "convert change block",
  keys: turnIntoCombo(digit),
}])) as Record<TurnId, Definition & { keys: string }>;

export type EditorCommandId = keyof typeof TEXT | keyof typeof BLOCKS | TurnId;
export type TableCommandId = keyof typeof TABLE;
export type CommandId = EditorCommandId | TableCommandId;

const list = <T extends string>(from: Record<T, Definition>) =>
  (Object.entries(from) as [T, Definition][]).map(([id, definition]) => ({ id, ...definition }));
export const textCommands = list<keyof typeof TEXT>(TEXT);
export const turnCommands = list<TurnId>(TURNS);
export const blockCommands = list<keyof typeof BLOCKS>(BLOCKS);
export const tableCommands = list<TableCommandId>(TABLE);
export const editorCommands: (Definition & { id: EditorCommandId })[] = [...textCommands, ...turnCommands, ...blockCommands];

const all: Record<string, Definition> = { ...TEXT, ...TURNS, ...BLOCKS, ...TABLE };
export const commandOf = (id: CommandId): Definition => all[id];
/** The shortcut of a command, for its icon or menu row. */
export const keysOf = (id: CommandId) => all[id].keys;
export const turnIntoId = (digit: number): TurnId => `turnInto${digit}`;

/** Sent to an editor element, with the command as `detail` (handled in editorKeys.ts). */
export const EDITOR_COMMAND = "literacy:editor-command";
/** Sent to a database or the area around it. The table with the selection cancels the event to say it took it. */
export const TABLE_COMMAND = "literacy:table-command";
/** Sent to the document with -1 or 1, for the row open in the side peek. */
export const STEP_ROW = "literacy:step-row";
