// Shows a row page's properties above its content.
import { useEffect, useState } from "react";
import "./database.css";
import { I, PageIcon } from "../../components/Icons";
import { useBlockNoteEditor, useEditorState } from "@blocknote/react";
import { useQuery } from "@tanstack/react-query";
import { MenuItem, Popover, useAnchor } from "../../components/Popover";
import { toast } from "../../components/Toast";
import { TITLE_PROP_ID, type AccessLevel, type DatabaseSchema, type Page, type PropertyDef } from "../../../../shared/types";
import { getValue, isEmptyValue, isReadOnly, orderedProps, rowPageProps } from "./model";
import { databaseQuery, updateRow, updateSchema, useDatabase } from "./data";

import { menuPoint } from "./common";
import { CellEditor, CellValue, Empty, TaskDueProvider } from "./cells";
import { AddPropertyMenu, PropertyMenu } from "./PropertyMenu";
import { DI, PropIcon } from "./icons";
import { atLeast, useAccess, usePageAccess } from "../sharing/access";
import { pdfRow } from "../pdf/snapshot";
import { api, usePage } from "../../lib/api";
import type { BlockNoteEditor } from "@blocknote/core";

/**
 * `level` is the user's level on the row and `dbLevel` on its database; both default to what the
 * open page knows (a row opened as a full page). Values need edit access on the row, the
 * properties themselves edit access on the database.
 */
export function RowProperties({
  page,
  schema: initial,
  level,
  dbLevel,
  dbLocked,
}: {
  page: Page;
  schema: DatabaseSchema;
  level?: AccessLevel | null;
  dbLevel?: AccessLevel | null;
  /** The database is locked: its properties can't change. Looked up when not given (a row opened as a full page). */
  dbLocked?: boolean;
}) {
  const dbId = page.databaseId!;
  const pageLevel = usePageAccess();
  const rowLevel = level !== undefined ? level : pageLevel;
  // Rows usually inherit the database's level: use the row's until the database's is known.
  const fetchedDbLevel = useAccess(dbId, dbLevel ?? undefined) ?? rowLevel;
  const { data } = useDatabase(dbId, initial);
  const schema = data?.schema ?? initial;
  // Prefer the freshest copy of this row (table edits update the database cache first).
  const row = data?.rows.find((r) => r.id === page.id) ?? data?.templates.find((r) => r.id === page.id) ?? page;
  const [editing, setEditing] = useState<{ propId: string; rect: DOMRect } | null>(null);
  const [menu, setMenu] = useState<{ propId: string; el: HTMLElement | DOMRect; focus?: boolean } | null>(null);
  // Properties set to "Hide when empty" (and empty) or "Always hide" fold into "N more properties".
  const [expanded, setExpanded] = useState(false);
  const [addAnchor, setAddAnchor] = useState<HTMLElement | null>(null);
  // A locked row keeps its values; a locked database keeps its properties.
  const editable = !page.deletedAt && !row.locked && atLeast(rowLevel, "edit");
  const dbPage = usePage(dbLocked === undefined ? dbId : null).data?.page;
  const schemaLocked = dbLocked ?? dbPage?.locked ?? false;
  const editSchema = editable && !schemaLocked && atLeast(fetchedDbLevel, "edit");

  // The database's property order: the same on every page, apart from the views'
  // column orders. Reordered by dragging the ⋮⋮ next to a name.
  const props = rowPageProps(schema);
  const [drag, setDrag] = useState<{ id: string; before: string | null } | null>(null);
  const startDrag = (id: string) => (e: React.PointerEvent) => {
    if (e.button !== 0 || !editSchema) return;
    e.preventDefault();
    (e.currentTarget as HTMLElement).focus({ preventScroll: true });
    const startY = e.clientY;
    let moved = false;
    let cur: { id: string; before: string | null } = { id, before: null };
    const list = (e.currentTarget as HTMLElement).closest(".lit-db-rowprops");
    const pinned = !!props.find(p => p.id === id)?.pinned;
    const move = (ev: PointerEvent) => {
      if (!moved && Math.abs(ev.clientY - startY) < 3) return;
      moved = true;
      let before: string | null = null;
      for (const r of list?.querySelectorAll<HTMLElement>("[data-prop]") ?? []) {
        if (r.hasAttribute("data-pinned") !== pinned) continue;
        const b = r.getBoundingClientRect();
        if (ev.clientY < b.top + b.height / 2) {
          before = r.dataset.prop!;
          break;
        }
      }
      cur = { id, before };
      setDrag(cur);
    };
    const up = (ev: PointerEvent) => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      setDrag(null);
      if (!moved || cur.before === id || ev.type === "pointercancel") return;
      updateSchema(dbId, (s) => {
        const moving = s.properties.find((p) => p.id === id);
        if (!moving || !!moving.pinned !== pinned) return s;
        // Drag within the pinned or ordinary section, keeping the other section in place.
        const sameSection = (p: PropertyDef) => p.id !== TITLE_PROP_ID && !!p.pinned === pinned;
        const rest = s.properties.filter((p) => sameSection(p) && p.id !== id);
        let i = cur.before ? rest.findIndex((p) => p.id === cur.before) : rest.length;
        if (i < 0) i = rest.length;
        rest.splice(i, 0, moving);
        let next = 0;
        const properties = s.properties.map(p => sameSection(p) ? rest[next++] : p);
        if (properties.every((p, index) => p === s.properties[index])) return s;
        // Views without their own column order keep the one they show now.
        const views = s.views.map((v) => (v.order.length ? v : { ...v, order: orderedProps(s, v).map((p) => p.id) }));
        return { ...s, properties, views };
      });
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  };

  const isEmpty = (id: string) => {
    const p = props.find((x) => x.id === id)!;
    if (isReadOnly(p.type)) return false;
    return p.type === "checkbox" ? false : isEmptyValue(getValue(row, p), p);
  };
  const isHidden = (id: string) => {
    const p = props.find((x) => x.id === id)!;
    return p.visibility === "hide" || (p.visibility === "hide_empty" && isEmpty(id));
  };
  const hiddenCount = props.filter((p) => isHidden(p.id)).length;
  const shown = expanded ? props : props.filter((p) => !isHidden(p.id) || p.id === menu?.propId || p.id === editing?.propId);
  const dragPinned = drag && props.find(p => p.id === drag.id)?.pinned;
  const atEnd = drag?.before === null ? shown.filter(p => p.pinned === dragPinned).at(-1) : null;
  useEffect(() => pdfRow.mount(row.id, { row, props: shown }), [row, shown]);

  const editProp = editing ? schema.properties.find((p) => p.id === editing.propId) : undefined;
  const menuProp = menu ? schema.properties.find((p) => p.id === menu.propId) : undefined;

  return (
    <TaskDueProvider schema={schema}>
    <div className="lit-db-rowprops">
      {shown.map((p) => {
        const value = isEmpty(p.id) ? (
          <Empty />
        ) : (
          <CellValue row={row} prop={p} wrap onCheck={editable ? (v) => updateRow(dbId, row.id, { props: { [p.id]: v } }) : undefined} />
        );
        return (
          <div
            key={p.id}
            data-prop={p.id}
            data-pinned={p.pinned || undefined}
            onContextMenu={(e) => {
              const el = editSchema && menuPoint(e);
              if (el) setMenu({ propId: p.id, el });
            }}
            className={`lit-db-rowprop ${drag?.id === p.id ? "lit-dragging" : ""} ${drag && drag.id !== p.id && drag.before === p.id ? "lit-drop-before" : ""} ${p === atEnd ? "lit-drop-after" : ""}`}
          >
            {editSchema && (
              <span className="lit-db-rowprop-handle" tabIndex={-1} title="Drag to move" onPointerDown={startDrag(p.id)}>
                <DI.Handle size={12} />
              </span>
            )}
            <button className={`lit-db-rowprop-name ${editSchema ? "" : "lit-readonly"}`} onClick={(e) => editSchema && setMenu({ propId: p.id, el: e.currentTarget })}>
              {p.pinned ? <DI.Pin size={16} /> : <PropIcon type={p.type} size={16} />}
              <span dir="auto">{p.name}</span>
            </button>
            <div
              className={`lit-db-rowprop-value ${isReadOnly(p.type) || !editable ? "lit-readonly" : ""} ${editing?.propId === p.id ? "lit-editing" : ""}`}
              onClick={(e) => {
                if (!editable || isReadOnly(p.type)) return;
                if (p.type === "checkbox") return updateRow(dbId, row.id, { props: { [p.id]: getValue(row, p) !== true } });
                setEditing({ propId: p.id, rect: e.currentTarget.getBoundingClientRect() });
              }}
            >
              {value}
            </div>
          </div>
        );
      })}
      {hiddenCount > 0 && (
        <button className="lit-db-rowprops-more" onClick={() => setExpanded((x) => !x)}>
          {expanded ? <I.Chevron size={14} style={{ transform: "rotate(-90deg)" }} /> : <I.ChevronDown size={14} />}
          <span>
            {expanded ? "Hide" : ""} {hiddenCount} {expanded ? "" : "more "}
            {hiddenCount === 1 ? "property" : "properties"}
          </span>
        </button>
      )}
      {editSchema && (
        <button className="lit-db-rowprops-more" onClick={(e) => setAddAnchor(e.currentTarget)}>
          <I.Plus size={14} />
          <span>Add a property</span>
        </button>
      )}
      <div className="lit-db-rowprops-sep" />

      {editing && editProp && <CellEditor dbId={dbId} target={{ row, prop: editProp, rect: editing.rect }} onClose={() => setEditing(null)} />}
      {menu && menuProp && (
        <PropertyMenu key={menuProp.id} dbId={dbId} schema={schema} prop={menuProp} anchor={menu.el} focusName={menu.focus} onClose={() => setMenu(null)} />
      )}
      {addAnchor && (
        <AddPropertyMenu
          dbId={dbId}
          schema={schema}
          anchor={addAnchor}
          onClose={() => setAddAnchor(null)}
          onCreated={(p) => {
            setExpanded(true);
            setTimeout(() => {
              const els = document.querySelectorAll<HTMLElement>(".lit-db-rowprop-name");
              const el = els[els.length - 1];
              if (el) setMenu({ propId: p.id, el, focus: true });
            }, 50);
          }}
        />
      )}
    </div>
    </TaskDueProvider>
  );
}

// Check only the top level while typing. A blank paragraph can still own
// nested blocks, which applying a template must never discard.
function blankBody(editor: BlockNoteEditor<any, any, any>) {
  const group = editor.prosemirrorState.doc.firstChild;
  return group?.childCount === 1 && group.firstChild?.childCount === 1 && editor.isEmpty;
}

// Reuse the database already loaded for RowProperties. Only fetch the chosen
// template's body. The row keeps its identity, properties, title and discussion.
export function RowTemplateChoice({ dbId }: { dbId: string }) {
  const editor = useBlockNoteEditor<any, any, any>();
  const empty = useEditorState({ editor, selector: ({ editor }) => blankBody(editor) });
  const { data } = useQuery({ ...databaseQuery(dbId), enabled: false });
  const picker = useAnchor();
  const [busy, setBusy] = useState(false);
  if (!empty || !data?.templates.length) return null;

  const apply = async (id: string) => {
    picker.close();
    setBusy(true);
    try {
      const { blocks } = await api<{ blocks: any[] }>(`agent/pages/${id}/content?format=blocks`);
      if (editor._tiptapEditor.isDestroyed || !editor.isEditable || !blankBody(editor)) return;
      if (!blocks.length) return toast("This template has no page content.");
      const copy = ({ id, children, ...block }: any): any => ({ ...block, children: children?.map(copy) });
      editor.replaceBlocks(editor.document, blocks.map(copy));
      editor.focus();
    } catch (err) {
      toast((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div>
      <button className="lit-ghost-btn" disabled={busy} onClick={picker.open}>
        <I.Template size={14} /> {busy ? "Loading template…" : "Use template"}
      </button>
      {picker.anchor && (
        <Popover anchor={picker.anchor} onClose={picker.close} width={260}>
          <div className="lit-menu-label-row">Insert page content</div>
          {data.templates.map(t => (
            <MenuItem key={t.id} icon={<PageIcon icon={t.icon} />} label={t.title || "Untitled"} onClick={() => void apply(t.id)} />
          ))}
        </Popover>
      )}
    </div>
  );
}
