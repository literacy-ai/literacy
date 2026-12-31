import type { Page, PropertyDef } from "../../../../shared/types";
import { api, currentWorkspaceId, keys, queryClient, type Bootstrap, type PageDetail } from "../../lib/api";
import type { DbData } from "../database/data";
import type { OpenView } from "../database/exportCsv";

export type PdfSnapshot = {
  title: string;
  blocks: any[];
  properties: [string, string][];
  grid?: string[][];
};

// Read only the requested page, even when another editor is visible behind a peek.
// Hold references while mounted, not copies of the document on every keystroke.
function liveSource<T>() {
  const sources = new Map<string, T>();
  return {
    mount(id: string, source: T) {
      sources.set(id, source);
      return () => {
        if (sources.get(id) === source) sources.delete(id);
      };
    },
    get: (id: string) => sources.get(id),
  };
}

export const pdfEditor = liveSource<() => any[]>();
export const pdfView = liveSource<OpenView>();
export const pdfRow = liveSource<{ row: Page; props: PropertyDef[] }>();

function checkContext() {
  const workspace = currentWorkspaceId();
  const user = queryClient.getQueryData<Bootstrap>(keys.bootstrap)?.user.id;
  return () => {
    if (workspace !== currentWorkspaceId() || user !== queryClient.getQueryData<Bootstrap>(keys.bootstrap)?.user.id) {
      throw new Error("The workspace changed. Please export again.");
    }
  };
}

/** Resolve references with current access, including rows referenced by relation cells. */
export async function pdfPageNames(ids: Iterable<string>, signal?: AbortSignal, workspaceOnly = false): Promise<Map<string, string>> {
  const unique = [...new Set(ids)];
  const names = new Map<string, string>();
  for (let i = 0; i < unique.length; i += 500) {
    const info = await api<Record<string, { title: string; exists: boolean }>>("pages/info", {
      body: { ids: unique.slice(i, i + 500), workspaceOnly }, signal,
    });
    for (const [id, page] of Object.entries(info)) if (page.exists) names.set(id, page.title || "Untitled");
  }
  return names;
}

async function cells(rows: Page[], props: PropertyDef[], signal?: AbortSignal) {
  const users = queryClient.getQueryData<Bootstrap>(keys.bootstrap)?.users ?? [];
  const relations = props.filter((p) => p.type === "relation");
  const ids = (r: Page, p: PropertyDef) => {
    const value = r.props?.[p.id];
    return Array.isArray(value) ? value : [];
  };
  const related = new Set<string>();
  for (const prop of relations) for (const row of rows) for (const id of ids(row, prop)) related.add(id);
  const [names, { cellText }] = await Promise.all([
    pdfPageNames(related, signal),
    import("../database/tableOps"),
  ]);
  return rows.map((row) => props.map((prop) => prop.type === "relation"
    ? ids(row, prop).map((id) => names.get(id) ?? "Unavailable page").join(", ")
    : cellText(row, prop, users)));
}

async function databaseGrid(dbId: string, signal?: AbortSignal): Promise<string[][]> {
  const check = checkContext();
  const live = pdfView.get(dbId);
  // A database preview may have no mounted view. The response also limits a
  // mounted view to rows still readable at the time of export.
  const [db, { viewRows }] = await Promise.all([
    api<DbData>(`databases/${encodeURIComponent(dbId)}`, { signal }),
    import("../database/exportCsv"),
  ]);
  check();
  if (db.schema.pageId !== dbId) throw new Error("Database unavailable");
  const { props, rows } = viewRows(db, live);
  const values = await cells(rows, props, signal);
  check();
  return [props.map((p) => p.name), ...values];
}

export async function pdfSnapshot(pageId: string, signal?: AbortSignal): Promise<PdfSnapshot> {
  const check = checkContext();
  const id = encodeURIComponent(pageId);
  // Recheck access even for a cached page. Never fall back to cached content
  // after a failed request. A shared row need not grant access to its database.
  const detail = await api<PageDetail>(`pages/${id}`, { signal });
  check();
  if (detail.page.id !== pageId) throw new Error("Page unavailable");
  const cached = queryClient.getQueryData<PageDetail>(keys.page(pageId))?.page;
  const live = pdfRow.get(pageId);
  const page = live?.row ?? cached ?? detail.page;
  // Title edits update the page cache first, cell edits update the row first.
  // Do not let an explicit bidi override reverse a filename or the document title.
  const title = (cached?.title ?? page.title).replace(/[\u202a-\u202e]/g, "").trim() || "Untitled";
  const result: PdfSnapshot = { title, blocks: [], properties: [] };
  if (detail.page.kind === "database") {
    result.grid = await databaseGrid(pageId, signal);
  } else {
    result.blocks = pdfEditor.get(pageId)?.() ??
      (await api<{ blocks: any[] }>(`agent/pages/${id}/content?format=blocks`, { signal })).blocks;
    if (detail.page.databaseId && detail.database) {
      const { rowProperties } = await import("../database/exportCsv");
      check();
      const props = live?.props ?? rowProperties(page, detail.database);
      const [values] = await cells([page], props, signal);
      result.properties = props.map((p, i) => [p.name, values[i]]);
    }
  }
  check();
  return result;
}
