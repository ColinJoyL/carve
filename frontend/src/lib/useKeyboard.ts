"use client";

import { useEffect } from "react";

type Handler = () => void;
export interface ShortcutMap {
  [key: string]: Handler;
}

/**
 * Lightweight keyboard shortcut handler. Keys are matched case-insensitively
 * on `event.key`. Ignored while focus is in an input/textarea/contenteditable.
 */
export function useKeyboard(map: ShortcutMap, enabled = true) {
  useEffect(() => {
    if (!enabled) return;
    const onKey = (ev: KeyboardEvent) => {
      const t = ev.target as HTMLElement | null;
      if (t) {
        const tag = t.tagName;
        if (tag === "INPUT" || tag === "TEXTAREA" || (t as HTMLElement).isContentEditable) return;
      }
      if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
      const k = ev.key.toLowerCase();
      const handler = map[k];
      if (handler) {
        ev.preventDefault();
        handler();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [map, enabled]);
}
