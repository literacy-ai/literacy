// "/" menu: groups, order and names (Basic blocks, Media, Advanced blocks,
// Inline, Embeds), word-prefix matching, and actions (delete, turn into, color)
// once something is typed.
import type { JSX } from "react";
import { getDefaultReactSlashMenuItems, type DefaultReactSuggestionItem } from "@blocknote/react";
import { insertOrUpdateBlockForSlashMenu } from "@blocknote/core/extensions";
import { hintOf as hint } from "../../lib/shortcuts";
import { TURN_INTO, keysOf, turnIntoId } from "../../lib/commands";
import { COLORS, editorKeys, type ColorKind } from "../../lib/editorKeys";
import { BI, BLOCK_TYPES, cap } from "./blockTypes";
import { ColorSwatch } from "./BlockMenu";


type Item = DefaultReactSuggestionItem & { key?: string };

export type SlashContext = {
  editor: any;
  /** Opens another suggestion menu ("@"). */
  openMenu: (trigger: string) => void;
  createChild: () => void;
  reference: (mode: "link" | "preview" | "embedded") => void;
  /** Open the editor's popup for a block just inserted (equation, embed, bookmark). */
  openBlockUI: (blockId: string, kind: "equation" | "embed") => void;
  insertDate: () => void;
  insertInlineEquation: () => void;
};

/** The last code language used, for new code blocks. */
export const LAST_LANGUAGE = "lit:lastCodeLanguage";

export function slashItems(ctx: SlashContext, query: string): Item[] {
  const { editor } = ctx;
  const d = Object.fromEntries((getDefaultReactSlashMenuItems(editor) as Item[]).map((i: any) => [i.key, i]));
  const cur = () => editor.getTextCursorPosition().block;
  const insert = (block: any) => insertOrUpdateBlockForSlashMenu(editor, block);
  const from = (key: string, o: Partial<Item>): Item | null => (d[key] ? { ...d[key], subtext: undefined, ...o } as Item : null);

  const basic: (Item | null)[] = [
    from("paragraph", { title: "Text", aliases: ["text", "plain", "paragraph", "p"], icon: <BI.Text />, badge: undefined }),
    from("heading", { title: "Heading 1", aliases: ["h1", "#", "heading1", "title", "toggle heading 1"], icon: <BI.H1 />, badge: "#" }),
    from("heading_2", { title: "Heading 2", aliases: ["h2", "##", "heading2", "subtitle", "toggle heading 2"], icon: <BI.H2 />, badge: "##" }),
    from("heading_3", { title: "Heading 3", aliases: ["h3", "###", "heading3", "subheading", "toggle heading 3"], icon: <BI.H3 />, badge: "###" }),
    from("bullet_list", { title: "Bulleted list", aliases: ["bullet", "bulleted", "ul", "list", "-"], icon: <BI.Bullet />, badge: "-" }),
    from("numbered_list", { title: "Numbered list", aliases: ["num", "number", "numbered", "ol", "1."], icon: <BI.Numbered />, badge: "1." }),
    from("check_list", { title: "To-do list", aliases: ["todo", "to-do", "task", "checkbox", "[]"], icon: <BI.Todo />, badge: "[]" }),
    from("toggle_list", { title: "Toggle list", aliases: ["toggle", "collapse", ">"], icon: <BI.Toggle />, badge: ">" }),
    {
      title: "Page",
      aliases: ["page", "subpage", "new page"],
      icon: <BI.Page />,
      onItemClick: ctx.createChild,
    },
    {
      title: "Link to page",
      aliases: ["page link", "page link block", "link block", "preview", "page preview"],
      icon: <BI.LinkPage />,
      onItemClick: () => ctx.reference(q.includes("preview") ? "preview" : "link"),
    },
    {
      title: "Database",
      aliases: ["database", "db", "table view", "board", "kanban", "full page database", "inline database", "new inline", "linked view", "embed database", "linked database"],
      icon: <BI.Database />,
      onItemClick: () => ctx.reference("embedded"),
    },
    {
      title: "Callout",
      aliases: ["callout", "note", "info", "tip", "warning"],
      icon: <BI.Callout />,
      onItemClick: () => insert({ type: "callout", props: { backgroundColor: "gray" } } as any),
    },
    from("quote", { title: "Quote", aliases: ["quote", "blockquote", '"'], icon: <BI.Quote />, badge: '"' }),
    from("table", { title: "Table", aliases: ["table", "simple table", "grid"], icon: <BI.Table />, badge: undefined }),
    from("divider", { title: "Divider", aliases: ["div", "divider", "hr", "line", "---"], icon: <BI.Divider />, badge: "---" }),
  ];
  const media: (Item | null)[] = [
    from("image", { title: "Image", aliases: ["image", "img", "picture", "photo"], icon: <BI.Image /> }),
    from("video", { title: "Video", aliases: ["video", "movie", "youtube"], icon: <BI.Video /> }),
    from("audio", { title: "Audio", aliases: ["audio", "sound", "mp3"], icon: <BI.Audio /> }),
    {
      ...(d.code_block as Item),
      subtext: undefined,
      title: "Code",
      aliases: ["code", "codeblock", "snippet", "```"],
      icon: <BI.Code />,
      badge: "```",
      onItemClick: () => insert({ type: "codeBlock", props: { language: localStorage.getItem(LAST_LANGUAGE) || "text" } }),
    },
    from("file", { title: "File", aliases: ["file", "upload", "attachment", "pdf"], icon: <BI.File /> }),
    {
      title: "Link preview",
      aliases: ["bookmark", "web bookmark", "link preview"],
      icon: <BI.Preview />,
      onItemClick: () => {
        const b = insert({ type: "bookmark" });
        ctx.openBlockUI(b.id, "embed");
      },
    },
  ];
  const advanced: Item[] = [
    { title: "Subpages", aliases: ["subpages", "child pages"], icon: <BI.Page />, onItemClick: () => insert({ type: "subpages" }) },
    { title: "Table of contents", aliases: ["toc", "table of contents", "contents", "outline"], icon: <BI.Toc />, onItemClick: () => insert({ type: "toc" }) },
    {
      title: "Block equation",
      aliases: ["equation", "math", "latex", "tex", "formula", "block equation"],
      icon: <BI.Equation />,
      onItemClick: () => {
        const b = insert({ type: "equation" });
        ctx.openBlockUI(b.id, "equation");
      },
    },
  ];
  const inline: Item[] = [
    { title: "Mention a person", aliases: ["mention", "person", "people", "user", "@"], icon: <BI.At />, onItemClick: () => ctx.openMenu("@") },
    { title: "Mention a page", aliases: ["mention", "link", "link page"], icon: <BI.LinkPage />, onItemClick: () => ctx.openMenu("@") },
    { title: "Date", aliases: ["date", "today", "now", "time", "@today"], icon: <BI.Calendar />, onItemClick: () => ctx.insertDate() },
    { title: "Inline equation", aliases: ["equation", "inline equation", "math", "tex", "latex"], icon: <BI.Equation />, onItemClick: () => ctx.insertInlineEquation() },
    { ...(d.emoji as Item), subtext: undefined, title: "Emoji", aliases: ["emoji", "emoticon", "smiley", ":"], icon: <BI.Emoji />, badge: ":" },
  ];
  const embeds: Item[] = [{
    title: "Embed",
    aliases: ["embed", "iframe", "website", "figma", "design", "maps", "google maps", "map", "loom", "codepen"],
    icon: <BI.Embed />,
    onItemClick: () => {
      const b = insert({ type: "embed" });
      ctx.openBlockUI(b.id, "embed");
    },
  }];

  const q = query.trim().toLowerCase();
  const actions: Item[] = q
    ? [
        { title: "Delete", aliases: ["delete", "remove", "del"], badge: "Del", icon: <BI.Trash />, onItemClick: () => editorKeys(editor)!.remove([cur().id]) },
      ]
    : [];
  const turnInto: Item[] = q.startsWith("turn")
    ? TURN_INTO.map((t, i) => ({
        title: `Turn into ${t.label}`,
        aliases: ["turn", "turn into", `turn into ${t.label.toLowerCase()}`],
        badge: hint(keysOf(turnIntoId(i))!),
        icon: (BLOCK_TYPES.find((b) => b.label === t.label)?.icon as JSX.Element) ?? <BI.Turn />,
        onItemClick: () => editorKeys(editor)!.turnInto([cur().id], i),
      }))
    : [];
  const colors: Item[] = q
    ? (["text", "background"] as ColorKind[]).flatMap((kind) =>
        COLORS.map((c) => ({
          title: `${cap(c)}${kind === "background" ? " background" : ""}`,
          aliases: ["color", "colour", c, kind === "background" ? `${c} background` : `${c} text`],
          icon: <ColorSwatch color={c} kind={kind} />,
          onItemClick: () => editorKeys(editor)!.setColor([cur().id], kind, c),
        })),
      )
    : [];

  const grouped = (group: string, list: (Item | null)[]) => list.filter((x): x is Item => !!x).map((x) => ({ ...x, group }));
  const all = [
    ...grouped("Basic blocks", basic),
    ...grouped("Media", media),
    ...grouped("Advanced blocks", advanced),
    ...grouped("Inline", inline),
    ...grouped("Embeds", embeds),
    ...grouped("Actions", actions),
    ...grouped("Turn into", turnInto),
    ...grouped("Color", colors),
  ];
  return rankItems(all.filter((it) => slashMatch(q, it)), q);
}

/** Match the start of a word in the name or an alias ("/emo" finds Emoji, not "remove"). */
export function slashMatch(q: string, it: { title: string; aliases?: readonly string[] }) {
  if (!q) return true;
  const al = (it.aliases ?? []).map((a) => a.toLowerCase());
  if (al.some((a) => a.startsWith(q))) return true;
  const words = [it.title, ...al].join(" ").toLowerCase().split(/[\s-]+/).filter(Boolean);
  return q.split(/\s+/).every((w) => words.some((x) => x.startsWith(w)));
}

/**
 * Best matches first: "/red" offers the Red color before anything else.
 * Groups stay together so each group heading shows once.
 */
export function rankItems<T extends { title: string; aliases?: readonly string[]; group?: string }>(items: T[], query: string): T[] {
  const q = query.trim().toLowerCase();
  if (!q) return items;
  const score = (it: T) => {
    const t = it.title.toLowerCase();
    const al = (it.aliases ?? []).map((a) => a.toLowerCase());
    if (t === q || al.includes(q)) return 0;
    if (t.startsWith(q)) return 1;
    if (t.split(/\s+/).some((w) => w.startsWith(q))) return 2;
    return 3;
  };
  const groups = new Map<string, { it: T; s: number; i: number }[]>();
  items.forEach((it, i) => {
    const g = it.group ?? "";
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g)!.push({ it, s: score(it), i });
  });
  return [...groups.values()]
    .map((list) => list.sort((a, b) => a.s - b.s || a.i - b.i))
    .sort((a, b) => a[0].s - b[0].s || a[0].i - b[0].i)
    .flatMap((list) => list.map((x) => x.it));
}
