import { useState, type MouseEvent, type ReactNode } from "react";
import { Popover } from "./Popover";

// Store the clicked object, not the current selection. The two often differ.
export function useContextMenu<T>() {
  const [at, set] = useState<{ x: number; y: number; item: T } | null>(null);
  return {
    at,
    open(e: MouseEvent, item: T) {
      if (e.defaultPrevented || e.shiftKey || !e.currentTarget.contains(e.target as Node)) return;
      e.preventDefault();
      e.stopPropagation();
      set({ x: e.clientX, y: e.clientY, item });
    },
    close: () => set(null),
  };
}

export function ContextMenu({ at, close, children, width = 220, portal }: {
  at: { x: number; y: number }; close: () => void; children: ReactNode; width?: number; portal?: HTMLElement;
}) {
  return (
    <Popover focusMenu anchor={at} onClose={close} width={width} className="lit-context-menu" portal={portal}>
      <div onClick={e => {
        e.stopPropagation();
        if ((e.target as Element).closest("button")) close();
      }}>
        {children}
      </div>
    </Popover>
  );
}

// Use the same menu for a toolbar button and a right-click on its parent.
export function useMenuAnchor() {
  const [anchor, set] = useState<HTMLElement | { x: number; y: number } | null>(null);
  return {
    anchor,
    open: (e: MouseEvent) => set(e.currentTarget as HTMLElement),
    context(e: MouseEvent) {
      if (e.defaultPrevented || e.shiftKey || !e.currentTarget.contains(e.target as Node)) return;
      if ((e.target as Element).closest("a, [contenteditable=true]")) return;
      e.preventDefault();
      e.stopPropagation();
      set({ x: e.clientX, y: e.clientY });
    },
    close: () => set(null),
  };
}
