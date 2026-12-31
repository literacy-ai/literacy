// Block types and icons shared by the block menu, Cmd+/ and the selection toolbar.
import type { ReactNode, SVGProps } from "react";

type P = SVGProps<SVGSVGElement> & { size?: number };
const svg = (size = 18) => ({
  width: size,
  height: size,
  viewBox: "0 0 20 20",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.4,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
});
// Letter icons ("Aa", "H1") are drawn by CSS from data-glyph, so they add no text to the
// menu rows (tests and screen readers read the label only).
const txt = (label: string, size = 18, fontSize = 9.5) => (
  <span className="lit-glyph" data-glyph={label} aria-hidden style={{ width: size, height: size, fontSize: (fontSize * size) / 20 }} />
);

/** Icons for blocks and editor actions. */
export const BI = {
  Align: ({ size, value }: P & { value: string }) => {
    const x = value === "center" ? 6 : value === "right" ? 9 : 3;
    const wide = value === "justify";
    return (
      <svg {...svg(size)} aria-hidden>
        <path d={wide ? "M3 4h14M3 8h14M3 12h14M3 16h14" : `M3 4h14M${x} 8h8M3 12h14M${x} 16h8`} />
      </svg>
    );
  },
  Undo: ({ size }: P) => (
    <svg {...svg(size)}>
      <path d="M7.5 5 4 8.5 7.5 12" />
      <path d="M4.5 8.5H12a4 4 0 0 1 0 8H9" />
    </svg>
  ),
  Redo: ({ size }: P) => (
    <svg {...svg(size)}>
      <path d="M12.5 5 16 8.5 12.5 12" />
      <path d="M15.5 8.5H8a4 4 0 0 0 0 8h3" />
    </svg>
  ),
  Indent: ({ size }: P) => (
    <svg {...svg(size)}>
      <path d="M3.5 4.5h13M9 8.5h7.5M9 12h7.5M3.5 16h13" />
      <path d="m3.5 7.75 2.75 2.5-2.75 2.5" />
    </svg>
  ),
  Outdent: ({ size }: P) => (
    <svg {...svg(size)}>
      <path d="M3.5 4.5h13M9 8.5h7.5M9 12h7.5M3.5 16h13" />
      <path d="M6.25 7.75 3.5 10.25l2.75 2.5" />
    </svg>
  ),
  Duplicate: ({ size }: P) => (
    <svg {...svg(size)}>
      <rect x="7" y="7" width="9.5" height="9.5" rx="1.5" />
      <path d="M13 7V5a1.5 1.5 0 0 0-1.5-1.5h-6.5A1.5 1.5 0 0 0 3.5 5v6.5A1.5 1.5 0 0 0 5 13h2" />
    </svg>
  ),
  MoveUp: ({ size }: P) => (
    <svg {...svg(size)}>
      <path d="M10 16V4M5.5 8.5 10 4l4.5 4.5" />
    </svg>
  ),
  MoveDown: ({ size }: P) => (
    <svg {...svg(size)}>
      <path d="M10 4v12M5.5 11.5 10 16l4.5-4.5" />
    </svg>
  ),
  Crop: ({ size }: P) => (
    <svg {...svg(size)}>
      <path d="M5 1.8V14a1 1 0 0 0 1 1h12.2M1.8 5H14a1 1 0 0 1 1 1v12.2" />
    </svg>
  ),
  Text: ({ size }: P) => txt("Aa", size, 9),
  H1: ({ size }: P) => txt("H1", size),
  H2: ({ size }: P) => txt("H2", size),
  H3: ({ size }: P) => txt("H3", size),
  Bullet: ({ size }: P) => (
    <svg {...svg(size)}>
      <circle cx="5" cy="6" r="1" fill="currentColor" />
      <circle cx="5" cy="10" r="1" fill="currentColor" />
      <circle cx="5" cy="14" r="1" fill="currentColor" />
      <path d="M8.5 6h7M8.5 10h7M8.5 14h7" />
    </svg>
  ),
  Numbered: ({ size }: P) => (
    <svg {...svg(size)}>
      <path d="M3.6 5.2 4.6 4.6v3.6" strokeWidth="1.1" />
      <path d="M3.3 12.2c.2-.6 1.8-.7 1.8.3 0 .8-1.8 1.4-1.8 2.3h1.9" strokeWidth="1.1" />
      <path d="M8.5 6.5h7M8.5 13.5h7" />
    </svg>
  ),
  Todo: ({ size }: P) => (
    <svg {...svg(size)}>
      <rect x="3.5" y="3.5" width="13" height="13" rx="2.5" />
      <path d="M6.75 10.25 9 12.5l4.25-4.75" />
    </svg>
  ),
  Toggle: ({ size }: P) => (
    <svg {...svg(size)}>
      <path d="M5 6.5 8.5 10 5 13.5" fill="currentColor" />
      <path d="M11 10h5" />
    </svg>
  ),
  Code: ({ size }: P) => (
    <svg {...svg(size)}>
      <path d="m7 6-4 4 4 4M13 6l4 4-4 4" />
    </svg>
  ),
  Quote: ({ size }: P) => (
    <svg {...svg(size)}>
      <path d="M4.5 4.5v11M8 6.5h7.5M8 10h7.5M8 13.5h5" />
    </svg>
  ),
  Callout: ({ size }: P) => (
    <svg {...svg(size)}>
      <rect x="3" y="4" width="14" height="12" rx="2" />
      <path d="M7 8h6M7 11.5h4" />
    </svg>
  ),
  Equation: ({ size }: P) => (
    <svg {...svg(size)}>
      <path d="M3 10.5h2l2 5 3.5-11H17" />
      <path d="M12 9l3.5 4.5M15.5 9 12 13.5" />
    </svg>
  ),
  Page: ({ size }: P) => (
    <svg {...svg(size)}>
      <path d="M5.5 2.75h6l3.75 3.75v10.25a.5.5 0 0 1-.5.5h-9.25a.5.5 0 0 1-.5-.5V3.25a.5.5 0 0 1 .5-.5Z" />
      <path d="M11.25 2.75v4h4" />
    </svg>
  ),
  Divider: ({ size }: P) => (
    <svg {...svg(size)}>
      <path d="M3 10h14" />
    </svg>
  ),
  Table: ({ size }: P) => (
    <svg {...svg(size)}>
      <rect x="3" y="4" width="14" height="12" rx="1.5" />
      <path d="M3 8h14M3 12h14M8.5 4v12" />
    </svg>
  ),
  Link: ({ size }: P) => (
    <svg {...svg(size)}>
      <path d="M8.5 11.5a3 3 0 0 0 4.24 0l2.5-2.5a3 3 0 0 0-4.24-4.24l-.75.75" />
      <path d="M11.5 8.5a3 3 0 0 0-4.24 0l-2.5 2.5a3 3 0 0 0 4.24 4.24l.75-.75" />
    </svg>
  ),
  LinkPage: ({ size }: P) => (
    <svg {...svg(size)}>
      <path d="M5.5 2.75h6l3.75 3.75v10.25a.5.5 0 0 1-.5.5h-9.25a.5.5 0 0 1-.5-.5V3.25a.5.5 0 0 1 .5-.5Z" />
      <path d="M8 12.5 12.5 8M9.5 8h3v3" />
    </svg>
  ),
  Trash: ({ size }: P) => (
    <svg {...svg(size)}>
      <path d="M4 6h12M8 6V4.5h4V6M5.5 6l.75 10h7.5L14.5 6" />
    </svg>
  ),
  Comment: ({ size }: P) => (
    <svg {...svg(size)}>
      <path d="M4 5.5A1.5 1.5 0 0 1 5.5 4h9A1.5 1.5 0 0 1 16 5.5v7a1.5 1.5 0 0 1-1.5 1.5H9l-3.5 2.5V14h0A1.5 1.5 0 0 1 4 12.5Z" />
    </svg>
  ),
  Turn: ({ size }: P) => (
    <svg {...svg(size)}>
      <path d="M4 7.5h10.5L12 5M16 12.5H5.5L8 15" />
    </svg>
  ),
  Color: ({ size }: P) => (
    <svg {...svg(size)}>
      <path d="M6 15.5 10 4.5l4 11M7.4 11.75h5.2" />
    </svg>
  ),
  Chevron: ({ size = 14 }: P) => (
    <svg {...svg(size)}>
      <path d="m8 5 5 5-5 5" />
    </svg>
  ),
  ChevronDown: ({ size = 12 }: P) => (
    <svg {...svg(size)}>
      <path d="m5.5 8 4.5 4.5L14.5 8" />
    </svg>
  ),
  Check: ({ size = 16 }: P) => (
    <svg {...svg(size)}>
      <path d="m4.5 10.5 3.5 3.5 7.5-8" />
    </svg>
  ),
  Toc: ({ size }: P) => (
    <svg {...svg(size)}>
      <path d="M3.5 5.5h13M6 10h10.5M8.5 14.5h8" />
    </svg>
  ),
  Preview: ({ size }: P) => (
    <svg {...svg(size)}>
      <rect x="2.5" y="4" width="15" height="12" rx="2" />
      <path d="M5.5 8h9m-9 4h5" />
    </svg>
  ),
  Embed: ({ size }: P) => (
    <svg {...svg(size)}>
      <rect x="3" y="4" width="14" height="12" rx="2" />
      <path d="m8 8.5-2 1.5 2 1.5M12 8.5l2 1.5-2 1.5" />
    </svg>
  ),
  Calendar: ({ size }: P) => (
    <svg {...svg(size)}>
      <rect x="3.5" y="4.5" width="13" height="12" rx="2" />
      <path d="M3.5 8.5h13M7 3v3M13 3v3" />
    </svg>
  ),
  At: ({ size }: P) => txt("@", size, 11),
  Image: ({ size }: P) => (
    <svg {...svg(size)}>
      <rect x="3" y="4" width="14" height="12" rx="2" />
      <circle cx="7.5" cy="8.5" r="1.25" />
      <path d="m3.5 14 4-3.5 3 2.5 2.5-2 3.5 3" />
    </svg>
  ),
  Video: ({ size }: P) => (
    <svg {...svg(size)}>
      <rect x="3" y="5" width="10" height="10" rx="2" />
      <path d="m13 9 4-2.5v7L13 11" />
    </svg>
  ),
  Audio: ({ size }: P) => (
    <svg {...svg(size)}>
      <path d="M4 8v4h3l4 3.5v-11L7 8Z" />
      <path d="M14 7.5a3.5 3.5 0 0 1 0 5" />
    </svg>
  ),
  File: ({ size }: P) => (
    <svg {...svg(size)}>
      <path d="M12.5 7 8 11.5a1.5 1.5 0 0 0 2.1 2.1l5-5a3 3 0 0 0-4.2-4.2l-5 5a4.5 4.5 0 0 0 6.4 6.4l4.2-4.3" />
    </svg>
  ),
  Emoji: ({ size }: P) => (
    <svg {...svg(size)}>
      <circle cx="10" cy="10" r="6.5" />
      <path d="M7.5 11.75a3 3 0 0 0 5 0" />
      <circle cx="8" cy="8.5" r=".5" fill="currentColor" />
      <circle cx="12" cy="8.5" r=".5" fill="currentColor" />
    </svg>
  ),
  Database: ({ size }: P) => (
    <svg {...svg(size)}>
      <rect x="3" y="3.5" width="14" height="13" rx="1.5" />
      <path d="M3 7.75h14M3 12.25h14M8 7.75v8.75" />
    </svg>
  ),
  More: ({ size }: P) => (
    <svg {...svg(size)}>
      <circle cx="5" cy="10" r=".9" fill="currentColor" />
      <circle cx="10" cy="10" r=".9" fill="currentColor" />
      <circle cx="15" cy="10" r=".9" fill="currentColor" />
    </svg>
  ),
};

export type BlockType = {
  key: string;
  label: string;
  icon: ReactNode;
  type: string;
  props?: Record<string, unknown>;
  /** Extra words for search. */
  words?: string[];
};

/** "Turn into" list, in menu order. */
export const BLOCK_TYPES: BlockType[] = [
  { key: "text", label: "Text", icon: <BI.Text />, type: "paragraph", words: ["paragraph", "plain"] },
  { key: "h1", label: "Heading 1", icon: <BI.H1 />, type: "heading", props: { level: 1, isToggleable: false } },
  { key: "h2", label: "Heading 2", icon: <BI.H2 />, type: "heading", props: { level: 2, isToggleable: false } },
  { key: "h3", label: "Heading 3", icon: <BI.H3 />, type: "heading", props: { level: 3, isToggleable: false } },
  { key: "page", label: "Page", icon: <BI.Page />, type: "page", words: ["subpage"] },
  { key: "bullet", label: "Bulleted list", icon: <BI.Bullet />, type: "bulletListItem" },
  { key: "numbered", label: "Numbered list", icon: <BI.Numbered />, type: "numberedListItem" },
  { key: "todo", label: "To-do list", icon: <BI.Todo />, type: "checkListItem", words: ["todo", "check", "task"] },
  { key: "toggle", label: "Toggle list", icon: <BI.Toggle />, type: "toggleListItem" },
  { key: "code", label: "Code", icon: <BI.Code />, type: "codeBlock" },
  { key: "quote", label: "Quote", icon: <BI.Quote />, type: "quote" },
  { key: "callout", label: "Callout", icon: <BI.Callout />, type: "callout" },
  { key: "equation", label: "Block equation", icon: <BI.Equation />, type: "equation", words: ["math", "latex", "tex"] },
];

/** The current block type, for the checkmark and the menu header. */
export function blockTypeOf(b: { type: string; props?: any } | undefined): BlockType | undefined {
  if (!b) return undefined;
  return BLOCK_TYPES.find((t) => {
    if (t.type !== b.type) return false;
    if (t.type === "heading") return t.props!.level === b.props?.level;
    return true;
  });
}

/** Display name for the block menu header. */
export function blockLabel(b: { type: string; props?: any } | undefined): string {
  const t = blockTypeOf(b);
  if (t) return t.label;
  const names: Record<string, string> = {
    heading: `Heading ${b?.props?.level ?? ""}`.trim(),
    image: "Image",
    video: "Video",
    audio: "Audio",
    file: "File",
    table: "Table",
    divider: "Divider",
    toc: "Table of contents",
    bookmark: "Link preview",
    embed: "Embed",
    page: "Page",
  };
  return names[b?.type ?? ""] ?? "Block";
}

export const COLOR_NAMES = ["default", "gray", "brown", "orange", "yellow", "green", "blue", "purple", "pink", "red"] as const;
export const cap = (s: string) => s[0].toUpperCase() + s.slice(1);
