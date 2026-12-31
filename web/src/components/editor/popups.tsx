// The editor's pickers and popups: Turn into and Color from the selection
// toolbar, the link popover, equations, code language and options, dates, callout icons,
// embeds and the menu after pasting a link.
import { calendarDay } from "../../../../shared/calendar";
import { useMonthGrid } from "../../lib/settings";
import { useEffect, useMemo, useRef, useState } from "react";
import { Popover } from "../Popover";
import { PageIcon } from "../Icons";
import { EmojiPicker } from "../EmojiPicker";
import type { Bootstrap } from "../../lib/api";
import { pageHint, usePagePicks } from "../../features/search/pagePicker";
import { hasLink, supportsLink } from "../../lib/linkFormatting";
import { editorKeys, rememberColor, type ColorKind } from "../../lib/editorKeys";
import { TableHandlesExtension } from "@blocknote/core/extensions";
import { CELL_ALIGNMENTS, CELL_ALIGNMENT_LABELS, cellAlignment, setCellAlignment, type CellAlignment } from "../../lib/tableCells";
import { isPhone } from "../../lib/phone";
import { TextSelection } from "prosemirror-state";
import { CODE_LANGUAGES, dateLabel, dayString } from "../../../../shared/blocks";
import { fitReminder, reminderOptions, type Reminder } from "../../../../shared/reminders";
import { BI, BLOCK_TYPES, blockTypeOf } from "./blockTypes";
import { applyBlockType, colorRows, imageAlignmentRows, turnHint } from "./BlockMenu";
import { MenuRows, isItem, navKey, wordMatch, type Row } from "./menu";

type Ed = any;
type Anchor = HTMLElement | DOMRect;

/** Where an inline node (equation, date) rendered as `el` sits in the document. */
export function inlinePos(editor: Ed, el: HTMLElement): number | null {
  const view = editor.prosemirrorView;
  let found: number | null = null;
  view.state.doc.descendants((node: any, pos: number) => {
    if (found !== null) return false;
    if (node.isInline && !node.isText) {
      const dom = view.nodeDOM(pos) as HTMLElement | null;
      if (dom && (dom === el || dom.contains(el))) found = pos;
    }
    return true;
  });
  return found;
}

export function updateInline(editor: Ed, el: HTMLElement, attrs: Record<string, unknown>) {
  const pos = inlinePos(editor, el);
  if (pos === null) return null;
  const view = editor.prosemirrorView;
  const node = view.state.doc.nodeAt(pos);
  view.dispatch(view.state.tr.setNodeMarkup(pos, null, { ...node.attrs, ...attrs }));
  return pos;
}

export function removeInline(editor: Ed, el: HTMLElement) {
  const pos = inlinePos(editor, el);
  if (pos === null) return;
  const view = editor.prosemirrorView;
  view.dispatch(view.state.tr.delete(pos, pos + 1));
}

/** Text▾ in the selection toolbar: "Turn into" list. */
export function BlockTypePopup({ editor, anchor, onClose, onTurnIntoPage }: { editor: Ed; anchor: Anchor; onClose: () => void; onTurnIntoPage: (id: string, text: string) => void }) {
  const blocks = editor.getSelection()?.blocks ?? [editor.getTextCursorPosition().block];
  const current = blocks.length === 1 ? blockTypeOf(blocks[0]) : undefined;
  const types = blocks.some(hasLink) ? BLOCK_TYPES.filter(t => supportsLink(t.type)) : BLOCK_TYPES;
  const [active, setActive] = useState(Math.max(0, types.findIndex((t) => t.key === current?.key)));
  const rows: Row[] = [
    { kind: "header", label: "Turn into" },
    ...types.map((t) => ({
      id: t.key,
      label: t.label,
      icon: t.icon,
      hint: turnHint(t),
      checked: current?.key === t.key,
      run: () => {
        applyBlockType(editor, blocks.map((b: any) => b.id), t, onTurnIntoPage);
        onClose();
        editor.focus();
      },
    })),
  ];
  return (
    <Popover anchor={anchor} onClose={onClose} width={240} className="lit-block-menu lit-tb-popup">
      <KeyNav rows={rows} active={active} setActive={setActive} />
      <MenuRows rows={rows} active={active} setActive={setActive} />
    </Popover>
  );
}

/** Keyboard for a popup without an input: arrows and Enter, through a hidden focus target. */
function KeyNav({ rows, active, setActive }: { rows: Row[]; active: number; setActive: (i: number) => void }) {
  const items = rows.filter(isItem);
  return (
    <input
      className="lit-sr-only"
      // A phone has no arrow keys. Focus here would only close its keyboard while the
      // sheet is open and open it again after a pick (the rows keep the editor's focus).
      autoFocus={!isPhone()}
      aria-hidden
      readOnly
      onKeyDown={(e) => {
        if (navKey(e, items, active, setActive)) return;
        if (e.key === "Enter") {
          e.preventDefault();
          items[active]?.run(e.currentTarget);
        }
      }}
    />
  );
}

export function ImageAlignPopup({ editor, anchor, onClose }: { editor: Ed; anchor: Anchor; onClose: () => void }) {
  // Keep the target stable if a remote edit moves the selection while the menu is open.
  const [image] = useState(() => editor.getSelection()?.blocks[0] ?? editor.getTextCursorPosition().block);
  const rows = imageAlignmentRows(editor, image, () => {
    onClose();
    editor.focus();
  });
  const [active, setActive] = useState(Math.max(0, rows.findIndex(r => r.checked)));
  return (
    <Popover anchor={anchor} onClose={onClose} width={160} className="lit-block-menu lit-tb-popup">
      <KeyNav rows={rows} active={active} setActive={setActive} />
      <MenuRows rows={rows} active={active} setActive={setActive} />
    </Popover>
  );
}

export function CellAlignPopup({ editor, anchor, onClose }: { editor: Ed; anchor: Anchor; onClose: () => void }) {
  const [target] = useState(() => {
    const handles = editor.getExtension(TableHandlesExtension);
    const blocks = editor.getSelection()?.blocks ?? [editor.getTextCursorPosition().block];
    const block = blocks.length === 1 && blocks[0].type === "table" ? blocks[0] : null;
    const selection = block && handles ? handles.getCellSelection() : undefined;
    if (!block || !selection?.cells.length) return null;
    const tableContent = block.content as any;
    const cells: { row: number; col: number }[] = selection.cells;
    const alignments: CellAlignment[] = cells.map(({ row, col }) => cellAlignment(tableContent.rows[row]?.cells[col]));
    const current: CellAlignment = alignments.every((a) => a === alignments[0]) ? alignments[0] : "left";
    return { id: block.id, cells, current };
  });
  const apply = (value: CellAlignment) => {
    if (!target) return;
    const cells = new Set(target.cells.map(({ row, col }) => `${row}:${col}`));
    editorKeys(editor)?.restoreHeld();
    editor.focus();
    setCellAlignment(editor, target.id, (r, c) => cells.has(`${r}:${c}`), value);
    onClose();
    editor.focus();
  };
  const rows: Row[] = CELL_ALIGNMENTS.map((value) => ({
    id: "cell-align-" + value,
    label: CELL_ALIGNMENT_LABELS[value],
    icon: <BI.Align size={16} value={value} />,
    checked: target?.current === value,
    run: () => apply(value),
  }));
  const [active, setActive] = useState(Math.max(0, rows.findIndex((r) => isItem(r) && r.checked)));
  return (
    <Popover anchor={anchor} onClose={onClose} width={160} className="lit-block-menu lit-tb-popup">
      <KeyNav rows={rows} active={active} setActive={setActive} />
      <MenuRows rows={rows} active={active} setActive={setActive} />
    </Popover>
  );
}

/** A (color) in the selection toolbar: text and background colors for the selected text. */
export function TextColorPopup({ editor, anchor, onClose }: { editor: Ed; anchor: Anchor; onClose: () => void }) {
  // Read once: a touch browser collapses the selection when focus leaves the editor.
  const [styles] = useState(() => editor.getActiveStyles());
  const [active, setActive] = useState(0);
  const apply = (kind: ColorKind, color: string) => {
    const key = kind === "text" ? "textColor" : "backgroundColor";
    editorKeys(editor)?.restoreHeld();
    editor.focus();
    if (color === "default") editor.removeStyles({ [key]: "" });
    else editor.addStyles({ [key]: color });
    rememberColor(kind, color);
    onClose();
  };
  const rows = colorRows(apply, { text: styles.textColor ?? "default", background: styles.backgroundColor ?? "default" });
  return (
    <Popover anchor={anchor} onClose={onClose} width={220} className="lit-block-menu lit-tb-popup">
      <KeyNav rows={rows} active={active} setActive={setActive} />
      <MenuRows rows={rows} active={active} setActive={setActive} />
    </Popover>
  );
}

const URLISH = /^(https?:\/\/|mailto:|www\.)\S+$|^[\w-]+(\.[\w-]+)+(\/\S*)?$/i;

/** Link popover: paste a link or search pages. */
export function LinkPopup({ editor, anchor, onClose, pageId }: { editor: Ed; anchor: Anchor; onClose: () => void; pageId: string }) {
  // Read once: a touch browser collapses the selection when focus moves into the field.
  const [existing] = useState<string | undefined>(() => editor.getSelectedLinkUrl?.());
  const [q, setQ] = useState(existing ?? "");
  const [active, setActive] = useState(0);
  /** The text to change: the selection, or the whole link around a caret (phones offer Link with a caret). */
  const target = () => {
    editorKeys(editor)?.restoreHeld();
    editor.focus();
    const { from, to } = editor.prosemirrorState.selection;
    if (from < to) return { from, to };
    const around = editor.getLinkMarkAtPos?.(from);
    return around ? { from: around.from as number, to: around.to as number } : { from, to };
  };
  /** `text` is what a caret gets: the address, or the page's title. */
  const link = (href: string, text: string) => {
    const { from, to } = target();
    const view = editor.prosemirrorView;
    const mark = view.state.schema.marks.link.create({ href });
    if (from < to) {
      // The whole link around a caret. (A selection, even of table cells, stays as it is.)
      const { selection } = view.state;
      if (selection.from !== from || selection.to !== to) view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, from, to)));
      editor.createLink(href);
    } else {
      // Typing on after the new link stays plain text.
      const tr = view.state.tr.insertText(text, from).addMark(from, from + text.length, mark).removeStoredMark(mark.type);
      view.dispatch(tr);
    }
    onClose();
  };
  const t = q.trim();
  const { pages } = usePagePicks(t, { exclude: pageId });
  const rows: Row[] = [
    ...(t && URLISH.test(t)
      ? ([
          { kind: "header", label: "Link to web page" },
          { id: "url", label: t, icon: <BI.Link />, run: () => link(/^[a-z]+:/i.test(t) ? t : `https://${t}`, t) },
        ] as Row[])
      : []),
    ...(pages.length
      ? ([
          { kind: "header", label: "Link to page" },
          ...pages.map((n) => ({ id: n.id, label: n.title || "Untitled", hint: pageHint(n), icon: <PageIcon icon={n.icon} kind={n.kind} />, run: () => link(`/p/${n.id}`, n.title || "Untitled") })),
        ] as Row[])
      : []),
    ...(existing
      ? ([
          { kind: "divider" },
          {
            id: "remove",
            label: "Remove link",
            icon: <BI.Trash />,
            run: () => {
              const { from, to } = target();
              const view = editor.prosemirrorView;
              view.dispatch(view.state.tr.removeMark(from, to, view.state.schema.marks.link));
              onClose();
            },
          },
        ] as Row[])
      : []),
  ];
  const items = rows.filter(isItem);
  return (
    <Popover anchor={anchor} onClose={onClose} width={340} className="lit-block-menu lit-link-popup">
      <input
        className="lit-block-menu-input"
        autoFocus
        placeholder="Paste link or search pages"
        value={q}
        onChange={(e) => (setQ(e.target.value), setActive(0))}
        onKeyDown={(e) => {
          if (navKey(e, items, active, setActive)) return;
          if (e.key === "Enter") {
            e.preventDefault();
            items[active]?.run(e.currentTarget);
          }
        }}
      />
      {rows.length > 0 && <MenuRows rows={rows} active={active} setActive={setActive} />}
    </Popover>
  );
}

/** Edit a TeX expression: a field and Done, with the formula updating live. */
export function EquationPopup({
  anchor,
  initial,
  multiline,
  onChange,
  onDone,
}: {
  anchor: Anchor;
  initial: string;
  multiline: boolean;
  onChange: (tex: string) => void;
  onDone: (tex: string) => void;
}) {
  const [v, setV] = useState(initial);
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const t = ref.current;
    if (!t) return;
    t.focus();
    t.setSelectionRange(t.value.length, t.value.length);
  }, []);
  return (
    <Popover anchor={anchor} onClose={() => onDone(v)} width={multiline ? 420 : 340} className="lit-equation-popup">
      <div className="lit-equation-row">
        <textarea
          ref={ref}
          className="lit-equation-input"
          rows={multiline ? 3 : 1}
          placeholder={multiline ? "E = mc^2" : "x^2"}
          value={v}
          spellCheck={false}
          onChange={(e) => {
            setV(e.target.value);
            onChange(e.target.value);
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            // Enter is Done; Shift+Enter adds a line in a block equation.
            if (e.key === "Enter" && !(multiline && e.shiftKey)) {
              e.preventDefault();
              onDone(v);
            }
          }}
        />
        <button className="lit-btn lit-btn-primary lit-equation-done" onMouseDown={(e) => e.preventDefault()} onClick={() => onDone(v)}>
          Done <span aria-hidden>↵</span>
        </button>
      </div>
    </Popover>
  );
}

/** The code block's language picker: search, then pick. */
export function LanguagePopup({ anchor, current, onPick, onClose }: { anchor: Anchor; current: string; onPick: (id: string) => void; onClose: () => void }) {
  const [q, setQ] = useState("");
  const [active, setActive] = useState(0);
  const all = useMemo(() => Object.entries(CODE_LANGUAGES).sort((a, b) => a[1].name.localeCompare(b[1].name)), []);
  const shown = all.filter(([id, l]) => wordMatch(q, l.name, id, ...(l.aliases ?? [])));
  const rows: Row[] = shown.map(([id, l]) => ({ id, label: l.name, checked: id === current, run: () => onPick(id) }));
  useEffect(() => {
    if (!q) setActive(Math.max(0, shown.findIndex(([id]) => id === current)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    <Popover anchor={anchor} onClose={onClose} width={240} className="lit-block-menu lit-lang-popup">
      <input
        className="lit-block-menu-input"
        autoFocus
        placeholder="Search for a language…"
        value={q}
        onChange={(e) => (setQ(e.target.value), setActive(0))}
        onKeyDown={(e) => {
          if (navKey(e, rows.filter(isItem), active, setActive)) return;
          if (e.key === "Enter") {
            e.preventDefault();
            const r = rows.filter(isItem)[active];
            r?.run(e.currentTarget);
          }
        }}
      />
      <MenuRows rows={rows} active={active} setActive={setActive} />
      {!rows.length && <div className="lit-block-menu-empty">No results</div>}
    </Popover>
  );
}

/** The code block's ••• menu: Wrap code and Caption. */
export function CodeMenuPopup({ editor, blockId, anchor, onClose }: { editor: Ed; blockId: string; anchor: Anchor; onClose: () => void }) {
  const b = editor.getBlock(blockId);
  const [active, setActive] = useState(0);
  if (!b) return null;
  const rows: Row[] = [
    {
      id: "wrap",
      label: "Wrap code",
      icon: <BI.Turn />,
      hint: (
        <span className={`lit-switch ${b.props.wrap ? "lit-on" : ""}`} aria-hidden>
          <span />
        </span>
      ),
      run: () => {
        editor.updateBlock(b, { props: { wrap: !b.props.wrap } });
        onClose();
      },
    },
    {
      id: "caption",
      label: "Caption",
      icon: <BI.Text />,
      run: () => {
        onClose();
        const el = editor.prosemirrorView.dom.querySelector(`[data-id="${CSS.escape(blockId)}"] .lit-code`);
        setTimeout(() => el?.dispatchEvent(new CustomEvent("lit-code-caption")));
      },
    },
    { kind: "divider" },
    {
      id: "delete",
      label: "Delete",
      icon: <BI.Trash />,
      run: () => {
        editor.removeBlocks([blockId]);
        onClose();
      },
    },
  ];
  return (
    <Popover anchor={anchor} onClose={onClose} width={220} className="lit-block-menu">
      <KeyNav rows={rows} active={active} setActive={setActive} />
      <MenuRows rows={rows} active={active} setActive={setActive} />
    </Popover>
  );
}


/** Date picker for @date mentions: a month calendar, "Include time", "Remind", "Remove". */
export function DatePopup({
  anchor,
  date,
  time,
  reminder,
  onChange,
  onRemove,
  onClose,
}: {
  anchor: Anchor;
  date: string;
  time: string;
  reminder: Reminder;
  onChange: (date: string, time: string, reminder: Reminder) => void;
  onRemove: () => void;
  onClose: () => void;
}) {
  const sel = /^\d{4}-\d{2}-\d{2}$/.test(date) ? new Date(`${date}T00:00:00`) : calendarDay();
  const [month, setMonth] = useState(new Date(sel.getFullYear(), sel.getMonth(), 1));
  const [withTime, setWithTime] = useState(!!time);
  const [t, setT] = useState(time || "09:00");
  const { weekdays, days } = useMonthGrid(month);
  const today = dayString(calendarDay());
  const remind = fitReminder(reminder, withTime);
  return (
    <Popover anchor={anchor} onClose={onClose} width={260} className="lit-date-popup">
      <div className="lit-date-field">{dateLabel(date, withTime ? t : "", null)}</div>
      <div className="lit-date-head">
        <span className="lit-date-month">{month.toLocaleDateString("en-US", { month: "long", year: "numeric" })}</span>
        <button className="lit-text-btn" onClick={() => setMonth(calendarDay())} aria-label="Today">Today</button>
        <button className="lit-icon-btn" aria-label="Previous month" onClick={() => setMonth(new Date(month.getFullYear(), month.getMonth() - 1, 1))}>‹</button>
        <button className="lit-icon-btn" aria-label="Next month" onClick={() => setMonth(new Date(month.getFullYear(), month.getMonth() + 1, 1))}>›</button>
      </div>
      <div className="lit-date-grid">
        {weekdays.map((w) => (
          <span key={w} className="lit-date-wd">{w}</span>
        ))}
        {days.map((d) => {
          const s = dayString(d);
          return (
            <button
              key={s}
              className={`lit-date-day ${d.getMonth() !== month.getMonth() ? "lit-out" : ""} ${s === date ? "lit-sel" : ""} ${s === today ? "lit-today" : ""}`}
              onClick={() => onChange(s, withTime ? t : "", remind)}
            >
              {d.getDate()}
            </button>
          );
        })}
      </div>
      <div className="lit-menu-divider" />
      <button
        className="lit-menu-item lit-date-opt"
        role="switch"
        aria-checked={withTime}
        onClick={() => {
          setWithTime(!withTime);
          onChange(date, !withTime ? t : "", fitReminder(reminder, !withTime));
        }}
      >
        <span className="lit-menu-label">Include time</span>
        <span className={`lit-switch ${withTime ? "lit-on" : ""}`} aria-hidden>
          <span />
        </span>
      </button>
      {withTime && (
        <div className="lit-date-time">
          <input
            type="time"
            className="lit-input"
            value={t}
            onChange={(e) => {
              setT(e.target.value);
              if (e.target.value) onChange(date, e.target.value, remind);
            }}
          />
        </div>
      )}
      <label className="lit-date-remind">
        <span>Remind</span>
        <select className="lit-select" aria-label="Remind" value={remind} onChange={(e) => onChange(date, withTime ? t : "", e.target.value as Reminder)}>
          {reminderOptions(withTime).map((o) => (
            <option key={o.id || "none"} value={o.id}>{o.label}</option>
          ))}
        </select>
      </label>
      <div className="lit-menu-divider" />
      <button className="lit-menu-item" onClick={onRemove}>
        <span className="lit-menu-icon"><BI.Trash /></span>
        <span className="lit-menu-label">Remove</span>
      </button>
    </Popover>
  );
}

/** Callout icon: emoji picker with Random and Remove. */
export function CalloutIconPopup({ editor, pageId, blockId, anchor, onClose }: { editor: Ed; pageId: string; blockId: string; anchor: Anchor; onClose: () => void }) {
  const set = (emoji: string) => {
    const b = editor.getBlock(blockId);
    if (editor.isEditable && b?.type === "callout") editor.updateBlock(b, { props: { emoji } });
    onClose();
  };
  return (
    <Popover anchor={anchor} onClose={onClose} width={360} className="lit-callout-picker">
      <EmojiPicker pageId={pageId} onPick={set} onRemove={() => set("")} />
    </Popover>
  );
}

/** An empty embed or bookmark block: paste a link. */
export function EmbedPopup({ anchor, bookmark, onSubmit, onClose }: { anchor: Anchor; bookmark: boolean; onSubmit: (url: string) => void; onClose: () => void }) {
  const [v, setV] = useState("");
  const go = () => {
    const url = v.trim();
    if (url) onSubmit(/^[a-z]+:/i.test(url) ? url : `https://${url}`);
    onClose();
  };
  return (
    <Popover anchor={anchor} onClose={onClose} width={400} className="lit-embed-popup">
      <div className="lit-embed-form">
        <input
          className="lit-input"
          autoFocus
          placeholder="Paste in https://…"
          value={v}
          onChange={(e) => setV(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && (e.preventDefault(), go())}
        />
        <button className="lit-btn lit-btn-primary" onClick={go}>
          {bookmark ? "Create preview" : "Embed link"}
        </button>
        <div className="lit-embed-note">
          {bookmark
            ? "Show a link as a preview card."
            : "Works with YouTube, Vimeo, Loom, Figma, Google Maps, CodePen, Spotify and other sites that allow it."}
        </div>
      </div>
    </Popover>
  );
}

type PastePreview = { title: string; icon: string } | null;

export function PasteMenu({ anchor, url, preview, page, canPreview, canEmbed, onPick, onClose }: {
  anchor: Anchor;
  url: string;
  preview: Promise<PastePreview> | null;
  page?: Bootstrap["tree"][number];
  canPreview: boolean;
  canEmbed: boolean;
  onPick: (what: "mention" | "bookmark" | "embed") => void;
  onClose: () => void;
}) {
  const [result, setResult] = useState<PastePreview>();
  useEffect(() => {
    let current = true;
    setResult(undefined);
    preview?.then(value => { if (current) setResult(value); });
    return () => { current = false; };
  }, [preview]);
  const host = page ? (page.kind === "database" ? "Database" : "Page") : URL.parse(url)?.hostname ?? "";
  const title = page ? page.title || "Untitled" : result?.title;
  const loading = preview && result === undefined;
  // Keep the selected action stable if the lookup fails. Only load a local
  // icon here so pasting alone never contacts an arbitrary favicon host.
  const rows: Row[] = [
    { kind: "header", label: "Paste as" },
    ...(title || loading ? [{
      id: "mention",
      label: (
        <span className="lit-paste-suggestion" aria-live="polite">
          <bdi title={title}>{title || "Use title"}</bdi>
          <small>{loading ? "Looking up title…" : "Use title"} · <bdi>{host.replace(/^www\./, "")}</bdi></small>
        </span>
      ),
      icon: page ? <PageIcon icon={page.icon?.startsWith("http") ? null : page.icon} kind={page.kind} /> : result?.icon === "/youtube.svg" ? <img src="/youtube.svg" width="20" height="20" alt="" /> : <BI.At />,
      run: () => onPick("mention"),
    } as Row] : []),
    { id: "dismiss", label: "Keep URL", icon: <BI.Link />, run: onClose },
    ...(canPreview ? [{ id: "bookmark", label: "Preview", icon: <BI.Preview />, run: () => onPick("bookmark") } as Row] : []),
    ...(canEmbed ? [{ id: "embed", label: "Embed", icon: <BI.Embed />, run: () => onPick("embed") } as Row] : []),
  ];
  return <QuickPaste anchor={anchor} rows={rows} onClose={onClose} />;
}

export function MediaPasteMenu({ anchor, kind, onInline, onClose }: {
  anchor: Anchor;
  kind: "image" | "audio" | "video" | "multiple";
  onInline: () => void;
  onClose: () => void;
}) {
  const rows: Row[] = [
    { kind: "header", label: "Paste as" },
    { id: "inline", label: kind === "multiple" ? "Show media inline" : kind === "audio" ? "Audio player" : kind === "video" ? "Video player" : "Image",
      icon: kind === "audio" ? <BI.Audio /> : kind === "video" ? <BI.Video /> : <BI.Image />, run: onInline },
    { id: "file", label: kind === "multiple" ? "Keep files" : "Keep file", icon: <BI.File />, run: onClose },
  ];
  return <QuickPaste anchor={anchor} rows={rows} onClose={onClose} />;
}

function QuickPaste({ anchor, rows, onClose }: { anchor: Anchor; rows: Row[]; onClose: () => void }) {
  const [selected, select] = useState<string>();
  const items = rows.filter(isItem);
  const active = Math.max(0, items.findIndex(item => item.id === selected));
  const setActive = (index: number) => select(items[index]?.id);
  // The caret stays in the text: the menu takes arrows and Enter, anything else dismisses it.
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if (e.isComposing) return onClose();
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
        return;
      }
      if (navKey(e, items, active, setActive)) return e.stopPropagation();
      if (e.key === "Enter") {
        e.preventDefault();
        e.stopPropagation();
        items[active]?.run(document.body);
        return;
      }
      if (!["Shift", "Meta", "Control", "Alt"].includes(e.key)) onClose();
    };
    window.addEventListener("keydown", on, true);
    return () => window.removeEventListener("keydown", on, true);
  });
  return (
    <Popover anchor={anchor} onClose={onClose} width={306} className="lit-block-menu lit-paste-menu">
      <MenuRows rows={rows} active={active} setActive={setActive} />
    </Popover>
  );
}
