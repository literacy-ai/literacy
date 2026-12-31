// The "New ▾" templates menu: "Templates for {database}", each template with a
// "•••" menu (Set as default, Edit, Duplicate, Delete), "Empty page" with its own "•••" (Set as
// default), the default marked, and "+ New template".
import { useState } from "react";
import { MenuDivider, MenuItem, Popover } from "../../components/Popover";
import { I, PageIcon } from "../../components/Icons";
import { usePage } from "../../lib/api";
import { openPage } from "../../lib/router";
import type { DatabaseSchema, DatabaseView, Page } from "../../../../shared/types";
import { createRow, deleteRow, duplicateRow, undoGroup, updateSchema } from "./data";
import { DI } from "./icons";

export function TemplatesMenu({
  dbId,
  schema,
  view,
  templates,
  anchor,
  onClose,
  onNew,
}: {
  dbId: string;
  schema: DatabaseSchema;
  view: DatabaseView;
  templates: Page[];
  anchor: HTMLElement;
  onClose: () => void;
  /** New page from a template, or an empty one (null). */
  onNew: (templateId: string | null) => void;
}) {
  const title = usePage(dbId).data?.page.title || "Untitled";
  /** The row whose "•••" menu is open: a template, or "Empty page" (null). */
  const [menu, setMenu] = useState<{ t: Page | null; el: HTMLElement } | null>(null);
  const [def, setDef] = useState<HTMLElement | null>(null);
  // "Empty page" is the default when no template is (or the default one was deleted).
  const current = templates.some((t) => t.id === view.defaultTemplate) ? view.defaultTemplate : undefined;
  const isDefault = (id: string | undefined) => current === id;
  const setDefault = (id: string | undefined, all: boolean) =>
    updateSchema(dbId, (s) => ({
      ...s,
      views: s.views.map((v) => (all || v.id === view.id ? { ...v, defaultTemplate: id } : v)),
    }));
  const done = () => {
    setMenu(null);
    setDef(null);
  };
  void schema;
  return (
    <Popover focusMenu anchor={anchor} onClose={onClose} placement="bottom-end" width={280} className="lit-db-tplmenu">
      <div className="lit-menu-label-row">Templates for {title}</div>
      {templates.map((t) => (
        <div key={t.id} className={`lit-db-tplrow ${menu?.t?.id === t.id ? "lit-active" : ""}`}>
          <MenuItem
            icon={<PageIcon icon={t.icon} size={14} />}
            label={
              <>
                {t.title || "Untitled"}
                {isDefault(t.id) && <span className="lit-db-tpl-default">Default</span>}
              </>
            }
            onClick={() => onNew(t.id)}
          />
          <button className="lit-db-mini-btn" title="Edit, duplicate, delete, and more…" aria-label={`Template options: ${t.title || "Untitled"}`} onClick={(e) => setMenu({ t, el: e.currentTarget })}>
            <I.Dots size={14} />
          </button>
        </div>
      ))}
      <div className={`lit-db-tplrow ${menu && !menu.t ? "lit-active" : ""}`}>
        <MenuItem
          icon={<I.Page />}
          label={
            <>
              Empty page
              {templates.length > 0 && isDefault(undefined) && <span className="lit-db-tpl-default">Default</span>}
            </>
          }
          onClick={() => onNew(null)}
        />
        {/* With no templates there is nothing else to choose. */}
        {templates.length > 0 && (
          <button className="lit-db-mini-btn" title="Set as default" aria-label="Empty page options" onClick={(e) => setMenu({ t: null, el: e.currentTarget })}>
            <I.Dots size={14} />
          </button>
        )}
      </div>
      <MenuDivider />
      <MenuItem
        icon={<I.Plus />}
        label="New template"
        onClick={async () => {
          onClose();
          const r = await createRow(dbId, { title: "New template", isTemplate: true });
          if (r) openPage(r.id);
        }}
      />
      {menu && (
        <Popover focusMenu anchor={menu.el} placement="right-start" onClose={() => setMenu(null)} width={220}>
          <button className="lit-menu-item" onMouseEnter={(e) => setDef(e.currentTarget)} onClick={(e) => setDef(e.currentTarget)}>
            <span className="lit-menu-icon">
              <DI.Check />
            </span>
            <span className="lit-menu-label">Set as default</span>
            <span className="lit-menu-hint lit-db-sub-arrow">›</span>
          </button>
          {menu.t && <TemplateActions dbId={dbId} template={menu.t} onEnter={() => setDef(null)} onClose={onClose} onDone={done} />}
          {def && (
            <Popover anchor={def} placement="right-start" onClose={() => setDef(null)} width={200}>
              <MenuItem
                label="For all views"
                onClick={() => {
                  setDefault(menu.t?.id, true);
                  done();
                }}
              />
              <MenuItem
                label="For this view"
                hint={isDefault(menu.t?.id) ? <DI.Check size={14} /> : undefined}
                onClick={() => {
                  setDefault(menu.t?.id, false);
                  done();
                }}
              />
            </Popover>
          )}
        </Popover>
      )}
    </Popover>
  );
}

/** Edit, Duplicate and Delete for one template. */
function TemplateActions({ dbId, template, onEnter, onClose, onDone }: {
  dbId: string; template: Page; onEnter: () => void; onClose: () => void; onDone: () => void;
}) {
  return (
    <div onMouseEnter={onEnter}>
      <MenuItem
        icon={<I.Edit />}
        label="Edit"
        onClick={() => {
          onClose();
          openPage(template.id);
        }}
      />
      <MenuItem
        icon={<DI.Duplicate />}
        label="Duplicate"
        onClick={() => {
          duplicateRow(dbId, template.id);
          onDone();
        }}
      />
      <MenuItem
        icon={<I.Trash />}
        label="Delete"
        danger
        onClick={() => {
          undoGroup(() => {
            updateSchema(dbId, (s) => ({
              ...s,
              views: s.views.map((v) => (v.defaultTemplate === template.id ? { ...v, defaultTemplate: undefined } : v)),
            }));
            deleteRow(dbId, template.id);
          });
          onDone();
        }}
      />
    </div>
  );
}
