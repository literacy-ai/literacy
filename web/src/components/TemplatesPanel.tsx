import { api, treeMap, useBootstrap } from "../lib/api";
import { openPage, pageLink } from "../lib/router";
import type { Page } from "../../../shared/types";
import { createAndOpen, useTemplates } from "./Sidebar";
import { I, PageIcon } from "./Icons";
import { ContextMenu, useContextMenu } from "./ContextMenu";
import { MenuItem, MenuDivider } from "./Popover";

type Template = { id: string; databaseId: string | null };

/** A new page from a template: a row of its database for a database template, else a page. */
export async function startFromTemplate(t: Template, page: { parentId?: string | null; isPrivate?: boolean } = {}) {
  if (!t.databaseId) return createAndOpen({ templateId: t.id, parentId: page.parentId ?? null, isPrivate: page.isPrivate ?? false });
  const row = await api<Page>(`databases/${t.databaseId}/rows`, { body: { templateId: t.id } });
  openPage(row.id);
  return row;
}

/**
 * Every template the user can use: page templates, and database templates marked with their
 * database (one makes a new row there, as that database's New ▾ menu does).
 * `onUse` replaces the default (a new page from the template), e.g. to fill an empty new page.
 */
export function TemplatesPanel({ onClose, onUse }: { onClose: () => void; onUse?: (template: Template) => void }) {
  const { data = [], isPending } = useTemplates();
  const boot = useBootstrap();
  const nodes = boot.data ? treeMap(boot.data.tree) : null;
  const context = useContextMenu<Template>();
  const picked = context.at?.item;

  const use = (t: Template) => {
    onClose();
    if (onUse) return onUse(t);
    return startFromTemplate(t);
  };
  const create = () => {
    onClose();
    return createAndOpen({ isTemplate: true, title: "", icon: "📋" });
  };

  return (
    <div className="lit-templates">
      <div className="lit-panel-title">Templates</div>
      <div className="lit-muted lit-small" style={{ padding: "0 10px 6px" }}>
        Start a new page from a template. Turn any page into a template from its ••• menu.
      </div>
      {/* While the list loads, its space is kept but "No templates yet" is not claimed yet. */}
      {data.length === 0 && (
        <div className="lit-empty-note" style={isPending ? { visibility: "hidden" } : undefined}>
          No templates yet
        </div>
      )}
      {data.map((t) => {
        const db = t.databaseId ? nodes?.get(t.databaseId) : undefined;
        return (
          <div key={t.id} className="lit-template-item" onContextMenu={e => context.open(e, t)}>
            <button className="lit-menu-item" onClick={() => use(t)} title={t.databaseId ? `New page in ${db?.title || "its database"}` : undefined}>
              <span className="lit-menu-icon">
                <PageIcon icon={t.icon} kind={t.kind} />
              </span>
              <span className="lit-menu-label">{t.title || "Untitled"}</span>
              {t.databaseId && (
                <span className="lit-template-db" dir="auto">
                  <I.Database size={12} />
                  <span>{db?.title || "Database"}</span>
                </span>
              )}
            </button>
            <a className="lit-text-btn" {...pageLink(t.id, () => { onClose(); openPage(t.id); })}>
              Edit
            </a>
          </div>
        );
      })}
      {context.at && picked && (
        <ContextMenu at={context.at} close={context.close}>
          <MenuItem icon={<I.Template />} label="Use template" onClick={() => use(picked)} />
          <MenuItem icon={<I.Edit />} label="Edit template" onClick={() => { onClose(); openPage(picked.id); }} />
        </ContextMenu>
      )}
      <MenuDivider />
      <button className="lit-menu-item" onClick={create}>
        <span className="lit-menu-icon">
          <I.Plus />
        </span>
        <span className="lit-menu-label">New template</span>
      </button>
    </div>
  );
}
