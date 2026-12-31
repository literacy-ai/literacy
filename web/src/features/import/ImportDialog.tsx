// Literacy / Notion export / Markdown / CSV import panel.
import { useEffect, useRef, useState, type DragEvent, type ReactNode } from "react";
import { currentWorkspaceId, keys, queryClient, switchWorkspace, useBootstrap, workspaceHeaders } from "../../lib/api";
import { trackSave } from "../../lib/saveTracker";
import { openPage } from "../../lib/router";
import { Logo } from "../../components/Logo";
import { I } from "../../components/Icons";
import { toast } from "../../components/Toast";
import "./import.css";

type Source = "literacy" | "notion" | "markdown" | "csv";

type ImportResult = ({ rootId: string } | { workspaceId: string; workspaceName: string }) & {
  pages: number;
  databases: number;
  rows: number;
  attachments: number;
  warnings: string[];
};

type Outcome = { name: string; result: ImportResult } | { name: string; error: string };

type State =
  | { phase: "idle"; error?: string }
  | { phase: "uploading"; fileName: string; percent: number }
  | { phase: "processing"; fileName: string }
  | { phase: "batch"; files: Outcome[] }
  | { phase: "done"; fileName: string; result: ImportResult };

const SOURCES: { id: Source; name: string; desc: string; accept: string; icon: ReactNode; help: ReactNode }[] = [
  {
    id: "notion",
    name: "Notion",
    desc: "Export .zip",
    accept: ".zip",
    icon: <ArchiveIcon size={22} />,
    help: (
      <>
        <p>Export from Notion as <b>HTML</b> for icons, covers and formatting, or <b>Markdown &amp; CSV</b>. Upload the ZIP without unpacking it.</p>
        <ul>
          <li>
            For a whole workspace, use <b>Settings → Workspace → Export all workspace content</b>.
          </li>
          <li>
            For related databases, export their common parent via <b>••• → Export</b> with <b>Include subpages</b> on.
          </li>
        </ul>
        <p>
          Workspace exports can omit relations. Check views and unused status options after import.
          Formulas and rollups keep their last exported values. Notion sharing rules don't transfer.
        </p>
      </>
    ),
  },
  {
    id: "literacy",
    name: "Literacy",
    desc: ".literacy file",
    accept: ".literacy",
    icon: <span aria-hidden="true"><Logo size={24} /></span>,
    help: (
      <p>
        Import a <b>.literacy</b> file as a <b>new workspace</b> only you can access.
        Your current workspace stays unchanged. Members, invitations and sharing permissions are left behind.
      </p>
    ),
  },
  {
    id: "markdown",
    name: "Markdown",
    desc: ".md file or .zip",
    accept: ".md,.markdown,.txt,.html,.htm,.zip",
    icon: <span className="lit-import-logo lit-import-logo-md">M↓</span>,
    help: (
      <p>
        Select Markdown, text or HTML files. Use a single <b>.zip</b> to keep folders, relative links and images together. The first{" "}
        <code># Heading</code> becomes the title.
      </p>
    ),
  },
  {
    id: "csv",
    name: "CSV",
    desc: "As a database",
    accept: ".csv",
    icon: <I.Database size={20} />,
    help: (
      <p>
        Each <b>.csv</b> file becomes a database. The first column becomes the title, and column types (number, date, checkbox, select,
        URL, email) are detected from the values.
      </p>
    ),
  },
];

/** A neutral zip/archive icon for the export source. */
function ArchiveIcon({ size = 20 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3" y="3.5" width="14" height="4" rx="1" />
      <path d="M4.25 7.5v8a1 1 0 0 0 1 1h9.5a1 1 0 0 0 1-1v-8" />
      <path d="M8.25 10.75h3.5" />
    </svg>
  );
}

function sourceFor(name: string): Source | null {
  const n = name.toLowerCase();
  if (n.endsWith(".literacy")) return "literacy";
  if (n.endsWith(".csv")) return "csv";
  if (n.endsWith(".md") || n.endsWith(".markdown") || n.endsWith(".txt") || n.endsWith(".html") || n.endsWith(".htm")) return "markdown";
  return null;
}

function upload(file: File, isPrivate: boolean, onProgress: (percent: number) => void): Promise<ImportResult> {
  return new Promise((resolve, reject) => {
    const form = new FormData();
    form.append("file", file);
    form.append("isPrivate", String(isPrivate));
    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/api/import");
    xhr.withCredentials = true;
    // Into the workspace this tab shows.
    for (const [k, v] of Object.entries(workspaceHeaders())) xhr.setRequestHeader(k, v);
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress(Math.round((e.loaded / e.total) * 100));
    };
    xhr.upload.onload = () => onProgress(100);
    xhr.onload = () => {
      let body: any = null;
      try {
        body = JSON.parse(xhr.responseText);
      } catch {}
      if (xhr.status >= 200 && xhr.status < 300 && body) resolve(body as ImportResult);
      else reject(new Error(body?.error ?? `Import failed (${xhr.status})`));
    };
    xhr.onerror = () => reject(new Error("Network error during upload"));
    xhr.onabort = () => reject(new Error("Upload canceled"));
    xhr.send(form);
  });
}

function plural(n: number, one: string, many = `${one}s`) {
  return `${n} ${n === 1 ? one : many}`;
}

function openResult(result: ImportResult) {
  if ("workspaceId" in result) void switchWorkspace(result.workspaceId);
  else openPage(result.rootId);
}

export function ImportPanel({ onClose }: { onClose: () => void }) {
  const canCreate = !!useBootstrap().data?.canCreateWorkspace;
  const [source, setSource] = useState<Source>("notion");
  const [isPrivate, setIsPrivate] = useState(true);
  const [state, setState] = useState<State>({ phase: "idle" });
  const [dragging, setDragging] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const busy = state.phase === "uploading" || state.phase === "processing";
  const current = SOURCES.find((s) => s.id === source)!;

  function start(files: File[]) {
    if (busy || !files.length) return;
    const workspaces = files.filter(f => sourceFor(f.name) === "literacy").length;
    if (workspaces && !canCreate)
      return setState({ phase: "idle", error: "You can't create workspaces on this server." });
    if (workspaces && workspaces !== files.length)
      return setState({ phase: "idle", error: "Import workspace files separately from pages and databases." });
    if (source === "literacy" && !workspaces)
      return setState({ phase: "idle", error: "Choose a .literacy workspace file." });
    if (files.length === 1) setSource(sourceFor(files[0].name) ?? source);
    void trackSave(importAll(files), true);
  }

  // Use the ordinary import endpoint one file at a time. Each file keeps its
  // own limits, transaction, warnings and destination. Never follow a switch.
  async function importAll(files: File[]) {
    const workspace = currentWorkspaceId();
    const outcomes: Outcome[] = [];
    for (const [index, file] of files.entries()) {
      if (currentWorkspaceId() !== workspace) {
        toast(`Workspace changed. Skipped ${plural(files.length - index, "file")}.`);
        return;
      }
      const fileName = files.length === 1 ? file.name : `${index + 1} of ${files.length} · ${file.name}`;
      const progress = (percent: number) => {
        if (mounted.current) setState(percent >= 100 ? { phase: "processing", fileName } : { phase: "uploading", fileName, percent });
      };
      progress(0);
      try {
        outcomes.push({ name: file.name, result: await upload(file, isPrivate, progress) });
      } catch (e) {
        outcomes.push({ name: file.name, error: e instanceof Error ? e.message : "Import failed" });
      }
    }
    if (workspace !== currentWorkspaceId()) return;
    const completed = outcomes.filter(f => "result" in f);
    if (completed.length) await queryClient.invalidateQueries({ queryKey: keys.bootstrap });
    if (completed.some(f => "workspaceId" in f.result)) await queryClient.invalidateQueries({ queryKey: ["workspaces"] });
    if (workspace !== currentWorkspaceId()) return;
    const first = outcomes[0];
    if (files.length > 1) {
      if (mounted.current) setState({ phase: "batch", files: outcomes });
      else toast(`Imported ${completed.length} of ${files.length} files.`);
    } else if ("error" in first) {
      if (mounted.current) setState({ phase: "idle", error: first.error });
      else toast(`Import failed: ${first.error}`);
    } else if (mounted.current) setState({ phase: "done", fileName: first.name, result: first.result });
    else {
      const message = first.result.warnings.length
        ? `Imported with ${plural(first.result.warnings.length, "warning")}. Check the imported pages.`
        : `Imported ${first.name}`;
      toast(message, { label: "Open", onClick: () => openResult(first.result) });
    }
  }

  function onDrop(e: DragEvent) {
    e.preventDefault();
    setDragging(false);
    start(Array.from(e.dataTransfer.files));
  }

  return (
    <div className="lit-import lit-ws-section">
      <div className="lit-import-body">
        {state.phase === "batch" ? (
          <div className="lit-import-result">
            <h3 className="lit-import-result-title" role="status">Imported {state.files.filter(f => "result" in f).length} of {state.files.length} files</h3>
            <ul className="lit-import-files">
              {state.files.map((file, i) => (
                <li key={i}>
                  <bdi>{file.name}</bdi>
                  {"error" in file ? <span className="lit-import-error">{file.error}</span> : <>
                    <button className="lit-btn" aria-label={`Open ${file.name}`} onClick={() => { openResult(file.result); onClose(); }}>
                      {"workspaceId" in file.result ? "Open workspace" : "Open"}
                    </button>
                    {file.result.warnings.length > 0 && <details className="lit-import-warnings">
                      <summary>{plural(file.result.warnings.length, "warning")}</summary>
                      <ul>{file.result.warnings.map((w, j) => <li key={j}>{w}</li>)}</ul>
                    </details>}
                  </>}
                </li>
              ))}
            </ul>
            <div className="lit-import-actions"><button className="lit-btn" onClick={() => setState({ phase: "idle" })}>Import another</button></div>
          </div>
        ) : state.phase === "done" ? (
          <ResultView
            fileName={state.fileName}
            result={state.result}
            onOpen={() => {
              openResult(state.result);
              onClose();
            }}
            onAgain={() => setState({ phase: "idle" })}
          />
        ) : (
          <>
            <div className="lit-import-sources" role="radiogroup" aria-label="Import from">
              {SOURCES.filter(s => canCreate || s.id !== "literacy").map((s) => (
                <button
                  key={s.id}
                  role="radio"
                  aria-checked={source === s.id}
                  className={`lit-import-source${source === s.id ? " is-active" : ""}`}
                  onClick={() => setSource(s.id)}
                  disabled={busy}
                >
                  <span className="lit-import-source-icon">{s.icon}</span>
                  <span className="lit-import-source-text">
                    <span className="lit-import-source-name">{s.name}</span>
                    <span className="lit-import-source-desc">{s.desc}</span>
                  </span>
                </button>
              ))}
            </div>

            <div className="lit-import-help">{current.help}</div>

            <div
              className={`lit-import-drop${dragging ? " is-dragging" : ""}${busy ? " is-busy" : ""}`}
              onDragOver={(e) => {
                e.preventDefault();
                if (!busy) setDragging(true);
              }}
              onDragLeave={() => setDragging(false)}
              onDrop={onDrop}
              onClick={() => !busy && inputRef.current?.click()}
              role="button"
              tabIndex={0}
              onKeyDown={(e) => {
                if ((e.key === "Enter" || e.key === " ") && !busy) {
                  e.preventDefault();
                  inputRef.current?.click();
                }
              }}
            >
              {busy ? (
                <Progress state={state} />
              ) : (
                <>
                  <I.Import size={22} />
                  <div className="lit-import-drop-title">
                    Drop files here or <span className="lit-import-link">choose files</span>
                  </div>
                  <div className="lit-import-drop-hint">
                    {source === "literacy" ? ".literacy files up to 1 GiB each" : "ZIP up to 1 GiB · Markdown, HTML or CSV up to 8 MiB each"}
                  </div>
                </>
              )}
              <input
                ref={inputRef}
                type="file"
                multiple
                accept={current.accept}
                hidden
                onChange={(e) => {
                  const files = Array.from(e.target.files ?? []);
                  e.target.value = "";
                  start(files);
                }}
              />
            </div>

            {state.phase === "idle" && state.error && <div className="lit-import-error">{state.error}</div>}

            {source !== "literacy" && <label className="lit-import-private">
              <input
                type="checkbox"
                checked={isPrivate}
                disabled={busy}
                onChange={(e) => setIsPrivate(e.target.checked)}
              />
              <span>
                Import as private
                <span className="lit-import-private-hint">
                  {isPrivate ? "Only you will see the imported pages." : "Everyone in this workspace will see all imported pages, including private notes in the export."}
                </span>
              </span>
            </label>}
          </>
        )}
      </div>
    </div>
  );
}

function Progress({ state }: { state: State }) {
  if (state.phase !== "uploading" && state.phase !== "processing") return null;
  const uploading = state.phase === "uploading";
  return (
    <div className="lit-import-progress" aria-live="polite">
      <div className="lit-import-progress-label">
        {uploading ? `Uploading ${state.fileName}…` : `Importing ${state.fileName}…`}
      </div>
      <div className={`lit-import-bar${uploading ? "" : " is-indeterminate"}`}>
        <div style={uploading ? { width: `${state.percent}%` } : undefined} />
      </div>
      <div className="lit-import-drop-hint">
        {uploading ? `${state.percent}%` : "Creating pages and databases. Large exports can take a minute."}
      </div>
    </div>
  );
}

function ResultView({
  fileName,
  result,
  onOpen,
  onAgain,
}: {
  fileName: string;
  result: ImportResult;
  onOpen: () => void;
  onAgain: () => void;
}) {
  const stats = [
    { n: result.pages, label: result.pages === 1 ? "page" : "pages" },
    { n: result.databases, label: result.databases === 1 ? "database" : "databases" },
    { n: result.rows, label: result.rows === 1 ? "row" : "rows" },
    { n: result.attachments, label: result.attachments === 1 ? "file" : "files" },
  ];
  return (
    <div className="lit-import-result">
      <div className="lit-import-result-title">
        {result.warnings.length ? <span className="lit-import-check is-warning">!</span> : <span className="lit-import-check">✓</span>}
        Imported {"workspaceName" in result ? result.workspaceName : fileName}
      </div>
      <div className="lit-import-stats">
        {stats.map((s) => (
          <div key={s.label} className="lit-import-stat">
            <div className="lit-import-stat-n">{s.n}</div>
            <div className="lit-import-stat-label">{s.label}</div>
          </div>
        ))}
      </div>
      {result.warnings.length > 0 && (
        <details className="lit-import-warnings" open>
          <summary>{plural(result.warnings.length, "warning")}</summary>
          <ul>
            {result.warnings.map((w, i) => (
              <li key={i}>{w}</li>
            ))}
          </ul>
        </details>
      )}
      <div className="lit-import-actions">
        <button className="lit-btn" onClick={onAgain}>
          Import another
        </button>
        <button className="lit-btn lit-btn-primary" onClick={onOpen} autoFocus>
          {"workspaceId" in result ? "Open workspace" : "Open"}
        </button>
      </div>
    </div>
  );
}
