"use client";

import { useEffect, useRef, useState } from "react";

import { resolveCurrent, subscribe, type ConfirmRequest } from "@/lib/confirm";

/**
 * Mounted once in `Providers`. Subscribes to the confirm module's pending
 * state and renders a centered modal with focus trap + Esc-to-cancel.
 * Renders nothing when no confirm is pending.
 */
export default function ConfirmDialog() {
  const [pending, setPending] = useState<ConfirmRequest | null>(null);
  const confirmBtnRef = useRef<HTMLButtonElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => subscribe((c) => setPending(c)), []);

  useEffect(() => {
    if (!pending) return;
    // Focus the destructive button (cancel for safety on destructive ops,
    // confirm for safe ops) so keyboard-only users have a sensible default.
    const target = pending.destructive ? null : confirmBtnRef.current;
    target?.focus();

    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        resolveCurrent(false);
      } else if (e.key === "Enter") {
        // Don't auto-confirm destructive actions on Enter — too easy to
        // mash through. Cancel on Enter is a no-op so the user has to
        // click or Tab to the confirm button.
        if (!pending.destructive) {
          e.preventDefault();
          resolveCurrent(true);
        }
      } else if (e.key === "Tab") {
        // Cheap focus trap: bounce between cancel/confirm only.
        const root = containerRef.current;
        if (!root) return;
        const focusable = root.querySelectorAll<HTMLElement>("button");
        if (focusable.length < 2) return;
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        const active = document.activeElement as HTMLElement | null;
        if (e.shiftKey && active === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && active === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [pending]);

  if (!pending) return null;

  const confirmLabel = pending.confirmLabel ?? (pending.destructive ? "Delete" : "Confirm");
  const cancelLabel = pending.cancelLabel ?? "Cancel";

  return (
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center bg-black/60 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-labelledby="confirm-title"
      onClick={(e) => {
        // Click on backdrop cancels; click on the dialog itself doesn't.
        if (e.target === e.currentTarget) resolveCurrent(false);
      }}
    >
      <div
        ref={containerRef}
        className="w-full max-w-md rounded-lg border border-zinc-800 bg-zinc-950 p-5 shadow-2xl"
      >
        <h2 id="confirm-title" className="text-sm font-semibold text-zinc-100">
          {pending.title}
        </h2>
        {pending.message && (
          <p className="mt-2 text-[12.5px] leading-relaxed text-zinc-400">{pending.message}</p>
        )}
        <div className="mt-5 flex justify-end gap-2">
          <button
            type="button"
            onClick={() => resolveCurrent(false)}
            className="rounded border border-zinc-800 bg-zinc-900 px-3 py-1.5 text-[12px] text-zinc-300 transition-colors hover:border-zinc-600"
          >
            {cancelLabel}
          </button>
          <button
            ref={confirmBtnRef}
            type="button"
            onClick={() => resolveCurrent(true)}
            className={
              pending.destructive
                ? "rounded border border-red-700 bg-red-900/40 px-3 py-1.5 text-[12px] text-red-100 transition-colors hover:bg-red-900/60"
                : "rounded border border-emerald-700 bg-emerald-900/40 px-3 py-1.5 text-[12px] text-emerald-100 transition-colors hover:bg-emerald-900/60"
            }
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
