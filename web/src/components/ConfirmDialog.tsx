import { useEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { createRoot } from "react-dom/client";
import "./confirm.css";

/**
 * Confirm a destructive action. Escape and a click outside cancel. Enter activates the focused button.
 */
export function ConfirmDialog({
  message,
  confirmLabel,
  cancelLabel = "Cancel",
  focusCancel = false,
  busy,
  onConfirm,
  onCancel,
}: {
  message: ReactNode;
  confirmLabel: string;
  cancelLabel?: string;
  focusCancel?: boolean;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const confirmRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    (focusCancel ? cancelRef : confirmRef).current?.focus();
  }, [focusCancel]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      onCancel();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onCancel]);

  // The backdrop is a .lit-popover too: a menu this dialog was opened from (the Trash panel)
  // treats clicks in here as its own and stays open.
  return createPortal(
    <div
      className="lit-popover lit-confirm-backdrop"
      onMouseDown={(e) => {
        e.stopPropagation();
        if (e.target === e.currentTarget) onCancel();
      }}
      onClick={(e) => e.stopPropagation()}
      // A held Enter that opened the dialog must not also answer it.
      onKeyDown={(e) => e.repeat && e.key === "Enter" && e.preventDefault()}
    >
      <div className="lit-confirm" role="alertdialog" aria-modal="true" aria-label={typeof message === "string" ? message : undefined}>
        <div className="lit-confirm-message">{message}</div>
        <button ref={confirmRef} className="lit-confirm-btn lit-confirm-danger" disabled={busy} onClick={onConfirm}>
          {confirmLabel}
        </button>
        <button ref={cancelRef} className="lit-confirm-btn" onClick={onCancel}>
          {cancelLabel}
        </button>
      </div>
    </div>,
    document.body,
  );
}

/** Ask before a destructive action, from anywhere. Resolves to true if it was confirmed. */
export function askToConfirm(question: { message: string; confirmLabel: string; cancelLabel?: string }): Promise<boolean> {
  const before = document.activeElement;
  const root = createRoot(document.createElement("div"));
  return new Promise((resolve) => {
    const answer = (confirmed: boolean) => {
      root.unmount();
      if (!confirmed && before instanceof HTMLElement && before.isConnected) before.focus();
      resolve(confirmed);
    };
    root.render(<ConfirmDialog {...question} focusCancel onConfirm={() => answer(true)} onCancel={() => answer(false)} />);
  });
}
