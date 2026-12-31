// Block menu: what the ⋮⋮ handle opens on click or right-click, what a right-click on
// selected blocks opens, and what Cmd+/ opens. "Search actions…", the block's type, Turn into ›,
// Color ›, Copy link to block, Delete, Comment, and "Last edited by".
import { hasLink, isPageLink, supportsLink } from "../../lib/linkFormatting";
import { RenameFile } from "./RenameFile";
import { ConvertTable } from "./ConvertTable";
import { changeReference, displayRows, displayWebBlock, webLinkActions } from "./LinkDisplay";
import { treeMap, useBootstrap, usePage } from "../../lib/api";
import { useEffect, useState } from "react";
import { copyBlockLink, countText } from "../PageMenu";
import { Popover } from "../Popover";
import { blockAttachment, downloadFile, type Attachment } from "./attachments";
import { foldLabel, headingFolds } from "../../lib/headingFolds";
import { copyBlockKey, hintOf as hint, matches } from "../../lib/shortcuts";
import { TURN_INTO, keysOf, turnIntoId } from "../../lib/commands";
import { editorKeys, recentColors, type ColorKind } from "../../lib/editorKeys";
import { I } from "../Icons";
import { isPhone } from "../../lib/phone";
import { BI, BLOCK_TYPES, COLOR_NAMES, blockLabel, blockTypeOf, cap, type BlockType } from "./blockTypes";
import { MenuRows, isItem, navKey, wordMatch, type ItemRow, type Row } from "./menu";


export type BlockEdit = { userId: string; at: number };
type Submenu = "turn" | "color" | "align";

type Props = {
  editor: any;
  ids: string[];
  rect: DOMRect;
  pageId: string;
  canComment: boolean;
  lastEdit?: BlockEdit | null;
  users: { id: string; name: string }[];
  onClose: (keepIds?: string[]) => void;
  onTurnIntoPage: (id: string, text: string) => void;
  onPreview: (file: Attachment) => void;
  onCrop: (id: string) => void;
};

const blockText = (b: any) =>
  Array.isArray(b?.content) ? b.content.map((c: any) => c.text ?? (Array.isArray(c.content) ? c.content.map((x: any) => x.text ?? "").join("") : "")).join("") : "";

/** Change the selected blocks’ type (shared with the selection toolbar's Text▾). */
export function applyBlockType(editor: any, ids: string[], t: BlockType, onTurnIntoPage: (id: string, text: string) => void) {
  const ctl = editorKeys(editor)!;
  if (t.type === "page") {
    const b = editor.getBlock(ids[0]);
    if (b) onTurnIntoPage(b.id, b.type === "equation" ? b.props.expression : blockText(b));
    return;
  }
  editor.transact(() => {
    for (const id of ids) {
      const b = editor.getBlock(id);
      if (!b) continue;
      if (t.type === "equation") {
        if (b.type === "equation") continue;
        if (!Array.isArray(b.content)) continue;
        editor.replaceBlocks([b], [{ id: b.id, type: "equation", props: { expression: blockText(b) }, children: b.children }]);
      } else if (b.type === "equation") {
        editor.replaceBlocks([b], [{ id: b.id, type: t.type, props: t.props ?? {}, content: b.props.expression, children: b.children }]);
      }
    }
  });
  if (t.type !== "equation") ctl.setType(ids, t.type, t.props ?? {});
}

// BlockNote uses textAlignment for an image or video, its caption and resize handles.
export function imageAlignmentRows(editor: Props["editor"], image: { id: string; type: string; props: { url: string; textAlignment: string } }, close: () => void): ItemRow[] {
  return (["left", "center", "right"] as const).map(value => ({
    id: "align-" + value,
    label: cap(value),
    icon: <BI.Align value={value} />,
    checked: image.props.textAlignment === value,
    run: () => {
      const live = editor.getBlock(image.id);
      if (editor.isEditable && live?.type === image.type && (live.type === "image" || live.type === "video")
        && live.props.url === image.props.url && live.props.textAlignment !== value) {
        editor.updateBlock(live, { props: { textAlignment: value } });
      }
      close();
    },
  }));
}

/** Text and background colors for blocks. */
/** The keys that turn a block into this type. */
export function turnHint(type: BlockType) {
  const digit = TURN_INTO.findIndex((t) => t.label === type.label);
  return digit < 0 ? undefined : hint(keysOf(turnIntoId(digit))!);
}

export function colorRows(apply: (kind: ColorKind, color: string) => void, current?: { text?: string; background?: string }): Row[] {
  const recent = recentColors().slice(0, 3);
  const row = (kind: ColorKind, c: string, id = `${kind}-${c}`, keys?: string): Row => ({
    id,
    hint: keys,
    label: `${cap(c)} ${kind === "text" ? "text" : "background"}`,
    icon: <ColorSwatch color={c} kind={kind} />,
    checked: current ? (kind === "text" ? current.text : current.background) === c : false,
    run: () => apply(kind, c),
  });
  return [
    ...(recent.length ? ([{ kind: "header", label: "Recently used" }, // The shortcut repeats the last one.
      ...recent.map((r, i) => row(r.kind, r.color, `recent-${r.kind}-${r.color}`, i ? undefined : hint(keysOf("lastColor")!)))] as Row[]) : []),
    { kind: "header", label: "Text color" },
    ...COLOR_NAMES.map((c) => row("text", c)),
    { kind: "header", label: "Background color" },
    ...COLOR_NAMES.map((c) => row("background", c)),
  ];
}

export function ColorSwatch({ color, kind }: { color: string; kind: ColorKind }) {
  return (
    <span className={`lit-color-swatch ${kind === "background" ? `lit-bg-${color}` : `lit-fg-${color}`}`} data-kind={kind}>
      A
    </span>
  );
}

function when(at: number) {
  const d = new Date(at);
  const now = new Date();
  const time = d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  const day = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (day === today) return `Today at ${time}`;
  if (day === today - 86400000) return `Yesterday at ${time}`;
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" }) + ` at ${time}`;
}

export function BlockMenu(p: Props) {
  const { editor, ids } = p;
  const ctl = editorKeys(editor)!;
  const folds = headingFolds(editor);
  const [convert, setConvert] = useState(false);
  const [rename, setRename] = useState<{ id: string; url: string; name: string; initial: string } | null>(null);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const [sub, setSub] = useState<{ which: Submenu; el: HTMLElement; focus: boolean } | null>(null);
  const [subActive, setSubActive] = useState(0);
  const blocks = ids.map((id) => editor.getBlock(id)).filter(Boolean);
  const first = blocks[0];
  const withText = blocks.filter((b: any) => isPageLink(b) || Array.isArray(b.content) || typeof b.content === "string" || b.type === "equation");
  const canTurn = withText.length === blocks.length && blocks.length > 0;
  const colorable = blocks.some((b: any) => isPageLink(b) || "textColor" in (editor.schema.blockSchema[b.type]?.propSchema ?? {}) || "backgroundColor" in (editor.schema.blockSchema[b.type]?.propSchema ?? {}));
  const current = blocks.length === 1 ? blockTypeOf(first) : undefined;
  const close = p.onClose;

  const types = blocks.some(hasLink) ? BLOCK_TYPES.filter(t => supportsLink(t.type)) : BLOCK_TYPES;
  const turnRows: Row[] = types.map((t) => ({
    id: `turn-${t.key}`,
    label: t.label,
    icon: t.icon,
    hint: turnHint(t),
    checked: current?.key === t.key,
    run: () => {
      // Selected blocks: their nested bulleted and numbered items switch with them.
      applyBlockType(editor, t.type === "page" ? ids : editorKeys(editor)!.withNestedLists(ids, t.type), t, p.onTurnIntoPage);
      close(t.type === "page" ? [] : ids);
    },
  }));
  const setColor = (kind: ColorKind, c: string) => {
    ctl.setColor(ids, kind, c);
    close(ids);
  };
  const colorList = colorRows(setColor, blocks.length === 1 ? { text: first?.props?.textColor, background: first?.props?.backgroundColor } : undefined);

  const selected = (id: string): HTMLElement | null =>
    editor.prosemirrorView.dom.querySelector(`[data-node-type="blockContainer"][data-id="${CSS.escape(id)}"]`);
  const words = countText(blocks.map((b: any) => {
    if (b.type === "table") return selected(b.id)?.querySelector("table")?.innerText;
    if (b.type === "equation") return b.props.expression;
    return typeof b.content === "string" ? b.content : blockText(b);
  }).join("\n")).words;
  const file = blocks.length === 1 ? blockAttachment(first) : null;
  const image = first?.type === "image";
  const alignment = (image || first?.type === "video") && file && editor.isEditable ? imageAlignmentRows(editor, first, () => close(ids)) : [];
  const media = file && (file.kind === "Image" || file.kind === "Audio" || file.kind === "Video") ? file.kind : null;
  const asFile = first?.type !== "file";
  const reference = blocks.length === 1 && first?.type === "page" && !isPageLink(first) && editor.isEditable ? first : null;
  const target = reference?.props.pageId;
  const { data: boot } = useBootstrap();
  const { data: detail } = usePage(target || null);
  const database = detail?.page.kind === "database" ? detail.database : null;
  const webLink = blocks.length === 1 && (first?.type === "bookmark" || first?.type === "embed") &&
    editor.isEditable && /^https?:\/\//i.test(first.props.url) && URL.parse(first.props.url)?.origin !== location.origin;
  const modes: ItemRow[] = reference ? displayRows({
    current: reference.props.display,
    canEmbed: !!database || (!!boot && treeMap(boot.tree).get(target)?.kind === "database"),
    onChange: display => {
      changeReference(editor, reference.id, target, { display });
      close([]);
    },
  }) : webLink ? displayRows({
    current: first.type === "bookmark" ? "preview" : "embedded", external: true, canEmbed: true,
    onChange: display => {
      close([]);
      if (display !== (first.type === "bookmark" ? "preview" : "embedded")) void displayWebBlock(editor, first, display);
    },
  }) : [];
  const views: ItemRow[] = reference?.props.display === "embedded" && database && database.views.length > 1
    ? database.views.map(view => ({
        id: "view-" + view.id, label: view.name, checked: (reference.props.viewId || database.views[0].id) === view.id,
        run: () => { changeReference(editor, reference.id, target, { viewId: view.id }); close([]); },
      })) : [];
  const actions: ItemRow[] = [
    ...(webLink ? webLinkActions(first.props.url).map(item => ({ ...item, run: () => { close([]); item.run(); } })) : []),
    ...(file ? [
      { id: image ? "full-screen" : "preview", label: image ? "Full screen" : file.kind === "File" ? "File details" : "Preview",
        hint: "Space", icon: image ? <BI.Image /> : <BI.File />, run: () => {
          close(ids);
          p.onPreview(file);
        } },
      ...(editor.isEditable ? [{
        id: "rename", label: "Rename", icon: <I.Edit />, run: () => setRename({
          id: first.id, url: first.props.url, name: first.props.name, initial: file.name,
        }),
      }] : []),
      ...(alignment.length ? [{
        id: "align", label: "Align", icon: <BI.Align value={first.props.textAlignment} />, sub: true,
        run: (el: HTMLElement) => openSub("align", el, true),
      }] : []),
      ...(alignment.length && image ? [{
        id: "crop", label: "Crop image", icon: <BI.Crop />, run: () => {
          close(ids);
          p.onCrop(first.id);
        },
      }] : []),
      ...(media && editor.isEditable ? [{
        id: "show-" + (asFile ? "file" : media.toLowerCase()), label: "Show as " + (asFile ? "file" : media.toLowerCase()),
        icon: asFile ? <BI.File /> : media === "Audio" ? <BI.Audio /> : media === "Video" ? <BI.Video /> : <BI.Image />, run: () => {
          const block = editor.getBlock(first.id);
          if (editor.isEditable && block?.type === first.type && block.props.url === first.props.url) {
            // Keep the block ID, children, upload, caption and name in one undoable change.
            editor.updateBlock(block, asFile
              ? { type: "file", props: { mediaType: block.type, name: block.props.name || file.name } }
              : { type: media.toLowerCase() });
          }
          close(ids);
        },
      }] : []),
      ...(image && file.canOpen ? [{
        id: "original", label: "View original", icon: <BI.Image />, run: () => {
          window.open(file.href, "_blank", "noopener,noreferrer");
          close(ids);
        },
      }] : []),
      ...(new URL(file.href).origin === location.origin ? [{
        id: "download", label: image ? "Download image" : "Download", icon: <I.Download />, run: () => {
          downloadFile(file);
          close(ids);
        },
      }] : []),
    ] : []),
    ...(blocks.length === 1 && first.type === "table" ? [{
      id: "convert-table", label: "Turn into database", icon: <I.Database />, run: () => setConvert(true),
    }, {
      id: "fit-width",
      label: "Fit to page width",
      icon: <BI.Table />,
      run: () => {
        // The text's width, however far the table reaches now.
        const wrapper = selected(first.id)?.querySelector<HTMLElement>(".tableWrapper");
        const sides = (el: Element) => parseFloat(getComputedStyle(el).paddingLeft) + parseFloat(getComputedStyle(el).paddingRight);
        const block = wrapper?.parentElement;
        const width = block ? Math.floor(block.clientWidth - sides(block) - sides(wrapper)) - 1 : 0;
        const content = editor.getBlock(first.id)?.content;
        const count = content?.columnWidths?.length;
        if (width > 0 && count) {
          const columnWidths = Array.from({ length: count }, (_, i) => Math.floor(width / count) + Number(i < width % count));
          editor.updateBlock(first.id, { content: { ...content, columnWidths } });
        }
        close(ids);
      },
    }] : []),
    ...(ids.length === 1 && folds.canFold(ids[0]) ? [{
      id: "fold", label: foldLabel(folds.isFolded(ids[0]), !folds.isNested(ids[0])), icon: <I.Collapse />,
      hint: hint(keysOf("foldSection")!), run: () => {
        ctl.toggleFold(ids);
        close(ids);
      },
    }] : []),
    ...(ids.length === 1
      ? [
          {
            id: "copy-link",
            label: "Copy link to block",
            icon: <BI.Link />,
            hint: copyBlockKey && hint(copyBlockKey),
            run: () => {
              void copyBlockLink(p.pageId, ids[0]);
              close(ids);
            },
          },
        ]
      : []),
    // Moving and copying without a drag, which phones can't do well. Copies of a sub-page or
    // database would be a second link to the same page, not a copy of it. Desktop has no
    // Duplicate here (copy and paste does it), only phones.
    ...(isPhone() && editor.isEditable && blocks.length && !blocks.some((b: any) => b.type === "page") ? [{
      id: "duplicate", label: "Duplicate", icon: <BI.Duplicate />, run: () => {
        const copies = ctl.duplicate(ids);
        close(copies.length ? copies : ids);
      },
    }] : []),
    ...(editor.isEditable && ctl.canMove(ids, -1) ? [{
      id: "move-up", label: "Move up", icon: <BI.MoveUp />, hint: hint(keysOf("moveUp")!), run: () => {
        ctl.move(ids, -1);
        close(ids);
      },
    }] : []),
    ...(editor.isEditable && ctl.canMove(ids, 1) ? [{
      id: "move-down", label: "Move down", icon: <BI.MoveDown />, hint: hint(keysOf("moveDown")!), run: () => {
        ctl.move(ids, 1);
        close(ids);
      },
    }] : []),
    { id: "delete", label: blocks.length && blocks.every((b: any) => b.type === "page") ? "Remove from page" : "Delete", icon: <BI.Trash />, hint: "Del", run: () => (ctl.remove(ids), close([])) },
  ];
  const commentRow: ItemRow | null =
    p.canComment && ids.length === 1 && blockText(first)
      ? { id: "comment", label: "Comment", icon: <BI.Comment />, hint: hint(keysOf("comment")!), run: () => (close([]), setTimeout(() => ctl.comment(ids[0]))) }
      : null;

  const editorName = p.lastEdit ? (p.users.find((u) => u.id === p.lastEdit!.userId)?.name ?? "Unknown user") : null;
  const rows: Row[] = (() => {
    if (query.trim()) {
      const out: Row[] = [];
      const acts = [...actions, ...views, ...(commentRow ? [commentRow] : [])].filter((a) => !a.sub && wordMatch(query, String(a.label)));
      const align = alignment.filter(a => wordMatch(query, "align image", String(a.label)));
      if (align.length) out.push({ kind: "header", label: "Align" }, ...align);
      const displays = modes.filter(mode => wordMatch(query, String(mode.label), "display as"));
      if (displays.length) out.push({ kind: "header", label: "Display as" }, ...displays);
      if (acts.length) out.push({ kind: "header", label: "Actions" }, ...acts);
      if (canTurn) {
        const t = turnRows.filter((r) => isItem(r) && wordMatch(query, String(r.label), "turn into", ...(BLOCK_TYPES.find((b) => `turn-${b.key}` === r.id)?.words ?? [])));
        if (t.length) out.push({ kind: "header", label: "Turn into" }, ...t);
      }
      if (colorable) {
        const c = colorList.filter((r) => isItem(r) && !r.id.startsWith("recent-") && wordMatch(query, String(r.label), "color colour"));
        if (c.length) out.push({ kind: "header", label: "Color" }, ...c);
      }
      return out;
    }
    return [
      ...(modes.length ? [{ kind: "header", label: "Display as" } as Row, ...modes] : []),
      ...(views.length ? [{ kind: "header", label: "Default view" } as Row, ...views] : []),
      ...(modes.length ? [{ kind: "divider" } as Row] : []),
      { kind: "header", label: blocks.length > 1 ? `${blocks.length} blocks` : blockLabel(first) },
      ...(canTurn ? [{ id: "turn", label: "Turn into", icon: <BI.Turn />, sub: true, run: (el: HTMLElement) => openSub("turn", el, true) } as Row] : []),
      ...(colorable ? [{ id: "color", label: "Color", icon: <BI.Color />, sub: true, run: (el: HTMLElement) => openSub("color", el, true) } as Row] : []),
      ...(canTurn || colorable ? [{ kind: "divider" } as Row] : []),
      ...actions,
      ...(commentRow ? [{ kind: "divider" } as Row, commentRow] : []),
      ...(words || (editorName && p.lastEdit)
        ? [
            { kind: "divider" } as Row,
            {
              kind: "footer",
              content: (
                <>
                  {words > 0 && <div>Word count: {words.toLocaleString()}</div>}
                  {editorName && p.lastEdit && <><div>Last edited by {editorName}</div><div>{when(p.lastEdit.at)}</div></>}
                </>
              ),
            } as Row,
          ]
        : []),
    ];
  })();
  const items = rows.filter(isItem);
  const subRows = sub ? { turn: turnRows, color: colorList, align: alignment }[sub.which] : [];
  const subItems = subRows.filter(isItem);

  function openSub(which: Submenu, el: HTMLElement, focus: boolean) {
    setSub({ which, el, focus });
    if (focus) setSubActive(0);
  }

  useEffect(() => setActive(0), [query]);


  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return;
    if (copyBlockKey && matches(e.nativeEvent, copyBlockKey)) {
      const copy = actions.find(a => a.id === "copy-link");
      if (copy) {
        e.preventDefault();
        copy.run(e.currentTarget as HTMLElement);
      }
      return;
    }
    if (sub?.focus) {
      if (navKey(e, subItems, subActive, setSubActive)) return;
      if (e.key === "ArrowLeft") {
        e.preventDefault();
        setSub(null);
      } else if (e.key === "Enter") {
        e.preventDefault();
        subItems[subActive]?.run(e.currentTarget as HTMLElement);
      }
      return;
    }
    if (navKey(e, items, active, (i) => (setActive(i), setSub(null)))) return;
    const it = items[active];
    if (e.key === "Enter" || (e.key === "ArrowRight" && it?.sub)) {
      if (!it) return;
      e.preventDefault();
      const el = document.querySelector<HTMLElement>(`.lit-block-menu [data-id="${it.id}"]`);
      it.run(el ?? (e.currentTarget as HTMLElement));
    }
  };

  if (convert && first?.type === "table") {
    return <ConvertTable editor={editor} pageId={p.pageId} block={first} rect={p.rect} close={() => close([])} />;
  }
  if (rename) return <RenameFile anchor={p.rect} initial={rename.initial} close={() => close(ids)} save={name => {
    const live = editor.getBlock(rename.id);
    if (editor.isEditable && live?.props.url === rename.url && live.props.name === rename.name) {
      editor.updateBlock(live, { props: { name } });
    }
  }} />;
  return (
    <>
      <Popover anchor={p.rect} onClose={() => close(ids)} width={265} className="lit-block-menu">
        <input
          className="lit-block-menu-input"
          autoFocus={!isPhone()}
          aria-label="Search block actions"
          placeholder="Search actions…"
          value={query}
          onChange={(e) => {
            setSub(null);
            setQuery(e.target.value);
          }}
          onKeyDown={onKeyDown}
        />
        <MenuRows
          rows={rows}
          active={sub?.focus ? -1 : active}
          setActive={(i) => setActive(i)}
          onHover={(it, el) => {
            if (it.sub) openSub(it.id as Submenu, el, false);
            else if (sub) setSub(null);
          }}
        />
        {!items.length && <div className="lit-block-menu-empty">No results</div>}
      </Popover>
      {sub && (
        <Popover anchor={sub.el} placement="right-start" onClose={() => setSub(null)} width={{ turn: 240, color: 220, align: 160 }[sub.which]} className="lit-block-menu lit-block-submenu">
          <MenuRows rows={subRows} active={sub.focus ? subActive : -1} setActive={(i) => (setSubActive(i), setSub((s) => (s ? { ...s, focus: true } : s)))} />
        </Popover>
      )}
    </>
  );
}
