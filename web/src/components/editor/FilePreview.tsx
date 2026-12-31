import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ContextMenu, useContextMenu } from "../ContextMenu";
import { I } from "../Icons";
import { MenuItem } from "../Popover";
import { downloadFile, downloadHref, type Attachment } from "./attachments";
import "./filePreview.css";

const TEXT_LIMIT = 64 * 1024;

// Request one extra byte to detect truncation. Stop reading even if storage ignores Range.
async function readText(href: string, signal: AbortSignal) {
  const res = await fetch(href, { signal, redirect: "error", headers: { Range: `bytes=0-${TEXT_LIMIT}` } });
  if (!res.ok || !res.body) throw new Error("Could not load file");
  const reader = res.body.getReader();
  const bytes = new Uint8Array(TEXT_LIMIT + 1);
  let length = 0;
  try {
    while (length < bytes.length) {
      const { value, done } = await reader.read();
      if (done) break;
      const part = value.subarray(0, bytes.length - length);
      bytes.set(part, length);
      length += part.length;
    }
  } finally {
    await reader.cancel();
  }
  const truncated = length > TEXT_LIMIT;
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, Math.min(length, TEXT_LIMIT)), { stream: truncated });
  if (text.includes("\0")) throw new Error("Binary file");
  return { text, truncated };
}

function TextPreview({ href }: { href: string }) {
  const [content, setContent] = useState<Awaited<ReturnType<typeof readText>> | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    readText(href, controller.signal).then(setContent, () => {
      if (!controller.signal.aborted) setFailed(true);
    });
    return () => controller.abort();
  }, [href]);
  if (failed) return <p>Preview unavailable. Download the file to open it.</p>;
  if (!content) return <p role="status">Loading…</p>;
  if (!content.text) return <p>This file is empty.</p>;
  return (
    <div className="lit-file-text" tabIndex={0}>
      <pre dir="auto">{content.text}</pre>
      {content.truncated && <p>Showing the first 64 KB. Download the file to read the rest.</p>}
    </div>
  );
}

type PreviewProps = { file: Attachment; close: () => void };

// Multiples of the fitted size, so the first click doesn't jump to the resolution of a large scan.
const scales = [0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4, 6, 8];
const fit = scales.indexOf(1);

function ImagePreview({ file, close, onError }: PreviewProps & { onError: () => void }) {
  const area = useRef<HTMLDivElement>(null);
  const image = useRef<HTMLImageElement>(null);
  const pan = useRef<{ x: number; y: number; left: number; top: number; moved: boolean } | null>(null);
  const menu = useContextMenu<HTMLDialogElement>();
  const [zoom, setZoom] = useState<{ step: number; base: number; x: number; y: number } | null>(null);
  const step = zoom?.step ?? fit;

  function adjust(next: number, point?: { clientX: number; clientY: number }) {
    if (next === fit) return setZoom(null);
    if (!image.current || !area.current || !scales[next]) return;
    const rect = image.current.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const view = area.current.getBoundingClientRect();
    setZoom({
      step: next,
      base: zoom?.base ?? rect.width,
      x: ((point?.clientX ?? view.left + view.width / 2) - rect.left) / rect.width,
      y: ((point?.clientY ?? view.top + view.height / 2) - rect.top) / rect.height,
    });
  }

  // Keep the clicked detail or the current center in view between zoom levels.
  useLayoutEffect(() => {
    const el = area.current;
    if (!zoom || !el) return;
    el.scrollLeft = zoom.x * el.scrollWidth - el.clientWidth / 2;
    el.scrollTop = zoom.y * el.scrollHeight - el.clientHeight / 2;
  }, [zoom]);

  useEffect(() => {
    const dialog = area.current!.closest("dialog")!;
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || menu.at || e.defaultPrevented) return;
      if (e.key === "+" || e.key === "=") adjust(step + 1);
      else if (e.key === "-") adjust(step - 1);
      else if (e.key === "0") adjust(fit);
      else return;
      e.preventDefault();
    };
    dialog.addEventListener("keydown", onKey);
    return () => dialog.removeEventListener("keydown", onKey);
  }, [zoom, menu.at]);

  return (
    <div className="lit-image-viewer">
      <div ref={area} className="lit-file-image" onClick={e => { if (e.target === e.currentTarget) close(); }}>
        <button aria-label={zoom ? "Fit image" : "Enlarge image"}
          onPointerDown={e => {
            pan.current = null;
            const el = area.current;
            if (!el || e.pointerType !== "mouse" || e.button !== 0 || e.ctrlKey ||
                (el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight)) return;
            pan.current = { x: e.clientX, y: e.clientY, left: el.scrollLeft, top: el.scrollTop, moved: false };
            e.currentTarget.setPointerCapture(e.pointerId);
          }}
          onPointerMove={e => {
            const start = pan.current;
            if (!start || !area.current || !e.currentTarget.hasPointerCapture(e.pointerId)) return;
            const dx = e.clientX - start.x;
            const dy = e.clientY - start.y;
            if (!start.moved && Math.hypot(dx, dy) < 4) return;
            start.moved = true;
            area.current.scrollTo(start.left - dx, start.top - dy);
          }}
          onClick={e => {
            if (e.detail && pan.current?.moved) return;
            adjust(zoom ? fit : scales.indexOf(2), e.detail ? e : undefined);
          }}
          onContextMenu={e => {
            const dialog = e.currentTarget.closest("dialog");
            if (dialog && new URL(file.href).origin === location.origin) menu.open(e, dialog);
          }}>
          <img ref={image} src={file.href} alt={file.name} draggable={false} onError={onError} className={zoom ? "lit-zoomed" : undefined}
            style={{ width: zoom ? zoom.base * scales[step] : undefined }} />
        </button>
      </div>
      <div className="lit-image-zoom" role="group" aria-label="Image zoom">
        <button className="lit-icon-btn" aria-label="Zoom out" title="Zoom out (-)" disabled={step === 0} onClick={() => adjust(step - 1)}>
          <svg width="16" height="16" viewBox="0 0 20 20" aria-hidden="true"><path d="M4.5 10h11" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg>
        </button>
        <button className="lit-ghost-btn" aria-label="Reset zoom" title="Fit image (0)" onClick={() => adjust(fit)}>
          {zoom ? scales[step] + "×" : "Fit"}
        </button>
        <button className="lit-icon-btn" aria-label="Zoom in" title="Zoom in (+)" disabled={step === scales.length - 1} onClick={() => adjust(step + 1)}>
          <I.Plus />
        </button>
      </div>
      {menu.at && (
        <ContextMenu at={menu.at} close={menu.close} portal={menu.at.item} width={190}>
          <MenuItem icon={<I.Download />} label="Download image" onClick={() => downloadFile(file)} />
        </ContextMenu>
      )}
    </div>
  );
}

export function FilePreview({ file, close }: PreviewProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const [failed, setFailed] = useState(false);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    // Start on the preview. Enter shouldn't open a new tab or start a download.
    dialog.focus({ preventScroll: true });
    return () => dialog.close();
  }, []);
  const { kind, name, href } = file;
  const local = new URL(href).origin === location.origin;
  const fallback = <p>Preview unavailable. {local ? "Download the file to open it." : file.canOpen && "Open the original in a new tab."}</p>;
  const onError = () => setFailed(true);
  const body = () => {
    if (failed) return fallback;
    switch (kind) {
      case "Image":
        return <ImagePreview file={file} close={close} onError={onError} />;
      case "PDF":
        return navigator.pdfViewerEnabled === false ? fallback :
          <object type="application/pdf" data={href} aria-label={name}>{fallback}</object>;
      case "Video":
        return <video controls playsInline preload="metadata" src={href} aria-label={name} onError={onError} />;
      case "Audio":
        return <audio controls preload="metadata" src={href} aria-label={name} onError={onError} />;
      case "Text":
        return <TextPreview href={href} />;
      case "File":
        return fallback;
    }
  };
  return (
    <dialog ref={ref} className="lit-file-preview" data-kind={kind} aria-label={kind + " preview"} onCancel={close}
      onContextMenu={e => e.stopPropagation()}
      onKeyDown={e => {
        e.stopPropagation();
        if (kind === "Image" && e.key === " " && !(e.target instanceof HTMLButtonElement)) {
          e.preventDefault();
          if (!e.repeat) close();
        }
      }}
      onClick={e => { if (e.target === e.currentTarget) close(); }}>
      <header>
        <bdi title={name}>{name}</bdi>
        {file.canOpen && <a className="lit-ghost-btn" href={href} target="_blank" rel="noopener noreferrer">Open in new tab</a>}
        {local && <a className="lit-ghost-btn" href={downloadHref(file)} download={name}><I.Download />Download</a>}
        <button className="lit-icon-btn" aria-label={`Close ${kind === "PDF" ? kind : kind.toLowerCase()} preview`} onClick={close}><I.Close /></button>
      </header>
      {body()}
    </dialog>
  );
}
