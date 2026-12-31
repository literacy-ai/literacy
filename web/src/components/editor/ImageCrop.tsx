import type { BlockNoteEditor } from "@blocknote/core";
import { useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { cropValue, fullImage, imageCrop, minCrop, type Crop } from "../../../../shared/imageCrop";
import { toast } from "../Toast";
import { blockAttachment } from "./attachments";
import "./imageCrop.css";

const handles = ["top left", "top", "top right", "right", "bottom right", "bottom", "bottom left", "left"] as const;
type Handle = (typeof handles)[number] | "move";
const clamp = (n: number, min: number, max: number) => Math.min(max, Math.max(min, Math.round(n)));

function adjust(area: Crop, handle: Handle, dx: number, dy: number): Crop {
  const { left, top, right, bottom } = area;
  if (handle === "move") {
    const x = clamp(dx, -left, 1000 - right), y = clamp(dy, -top, 1000 - bottom);
    return { left: left + x, top: top + y, right: right + x, bottom: bottom + y };
  }
  return {
    left: handle.includes("left") ? clamp(left + dx, 0, right - minCrop) : left,
    right: handle.includes("right") ? clamp(right + dx, left + minCrop, 1000) : right,
    top: handle.includes("top") ? clamp(top + dy, 0, bottom - minCrop) : top,
    bottom: handle.includes("bottom") ? clamp(bottom + dy, top + minCrop, 1000) : bottom,
  };
}

export function ImageCrop({ editor, id, close }: {
  editor: BlockNoteEditor<any, any, any>; id: string; close: () => void;
}) {
  const [source] = useState(() => editor.getBlock(id));
  const [area, setArea] = useState(() => imageCrop(source?.props.crop) ?? fullImage);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const drag = useRef<{ area: Crop; handle: Handle; x: number; y: number; pointer: number } | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);
  const dismiss = () => {
    dialog.current?.close();
    close();
  };
  const file = blockAttachment(source);
  const inset = [area.top, 1000 - area.right, 1000 - area.bottom, area.left].map(v => v / 10 + "%").join(" ");
  const apply = () => {
    if (status !== "ready" || !source) return;
    const block = editor.getBlock(id);
    if (!editor.isEditable || block?.type !== "image" || block.props.url !== source.props.url || block.props.crop !== source.props.crop) {
      toast("The image changed. Open it again to crop.");
    } else if (cropValue(area) !== source.props.crop) {
      // Dragging only changes the preview. One editor transaction saves the crop.
      editor.updateBlock(id, { props: { crop: cropValue(area) } });
    }
    dismiss();
  };
  function keys(e: KeyboardEvent, handle: Handle) {
    const delta = e.shiftKey ? 50 : 10;
    const dx = e.key === "ArrowLeft" ? -delta : e.key === "ArrowRight" ? delta : 0;
    const dy = e.key === "ArrowUp" ? -delta : e.key === "ArrowDown" ? delta : 0;
    if (dx || dy) {
      e.preventDefault();
      setArea(current => adjust(current, handle, dx, dy));
    } else if (e.key === "Enter") apply();
  }
  return (
    <dialog ref={dialog} className="lit-crop-layer" aria-label="Crop image" onCancel={dismiss}
      onKeyDown={e => e.stopPropagation()} onClick={e => e.target === e.currentTarget && dismiss()}>
      <div className="lit-modal lit-crop-dialog">
        <header>
          <strong>Crop image</strong>
          <div>Anyone who can view this image can still open the original.</div>
        </header>
        {file && status !== "error" ? (
          <div className="lit-crop-canvas" dir="ltr"
            onPointerDown={e => {
              const handle = (e.target as HTMLElement).dataset.handle as Handle | undefined;
              if (!handle || e.button !== 0 || drag.current) return;
              drag.current = { area, handle, x: e.clientX, y: e.clientY, pointer: e.pointerId };
              e.currentTarget.setPointerCapture(e.pointerId);
            }}
            onPointerMove={e => {
              const start = drag.current;
              if (!start || start.pointer !== e.pointerId) return;
              const { width, height } = e.currentTarget.getBoundingClientRect();
              setArea(adjust(start.area, start.handle, (e.clientX - start.x) * 1000 / width, (e.clientY - start.y) * 1000 / height));
            }}
            onLostPointerCapture={() => { drag.current = null; }}
          >
            <img src={file.href} alt={file.name} draggable={false} referrerPolicy="no-referrer"
              onLoad={e => {
                const img = e.currentTarget;
                img.style.setProperty("--image-ratio", String(img.naturalWidth / img.naturalHeight));
                setStatus("ready");
              }} onError={() => setStatus("error")} />
            {status === "ready" && <>
              <div className="lit-crop-shade"><div style={{ inset }} /></div>
              <div className="lit-crop-bounds" style={{ inset }}>
                <button type="button" data-handle="move" onKeyDown={e => keys(e, "move")} aria-label="Move crop" />
                {handles.map(handle =>
                  <button type="button" key={handle} aria-label={"Adjust " + handle} data-handle={handle}
                    onKeyDown={e => keys(e, handle)} />)}
              </div>
            </>}
          </div>
        ) : <div role="alert">Couldn’t load the image.</div>}
        <div className="lit-crop-actions">
          <button className="lit-btn" disabled={!cropValue(area)} onClick={() => {
            // Reset disables itself. Keep focus inside the modal so the editor
            // does not consume the next Escape.
            dialog.current?.focus({ preventScroll: true });
            setArea(fullImage);
          }}>Reset</button>
          <button className="lit-btn" onClick={dismiss} autoFocus>Cancel</button>
          <button className="lit-btn lit-btn-primary" disabled={status !== "ready"} onClick={apply}>Done</button>
        </div>
      </div>
    </dialog>
  );
}
