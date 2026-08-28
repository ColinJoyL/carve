"use client";

import { useEffect, useState } from "react";

interface Shortcut {
  keys: string[];
  description: string;
}

interface Group {
  title: string;
  shortcuts: Shortcut[];
}

/**
 * Press `?` anywhere in the app to open a list of every keyboard shortcut.
 * Mounted once in the root layout. Close with Esc, `?` again, or the X.
 *
 * Keep the list close to the actual handlers — drift between this card and
 * the real shortcuts is a recurring trap. When you add a binding, edit here
 * in the same change.
 */
const GROUPS: Group[] = [
  {
    title: "Editor page (/p/[plate])",
    shortcuts: [
      { keys: ["V"], description: "Auto multi-ID mode" },
      { keys: ["P"], description: "Prompt mode — click subjects to mask" },
      { keys: ["S"], description: "Search mode — text-prompted segmentation" },
      { keys: ["M"], description: "Matte mode — refine into a soft alpha" },
      { keys: ["Esc"], description: "Clear current state / points" },
    ],
  },
  {
    title: "Canvas",
    shortcuts: [
      { keys: ["Drag"], description: "Pan" },
      { keys: ["Scroll"], description: "Zoom toward cursor" },
      { keys: ["Click"], description: "(Prompt mode) add positive point" },
      { keys: ["⇧", "+", "Click"], description: "(Prompt mode) add negative point" },
    ],
  },
  {
    title: "Sequence page",
    shortcuts: [
      { keys: ["←"], description: "Previous frame" },
      { keys: ["→"], description: "Next frame" },
      { keys: ["Home"], description: "Jump to first frame" },
      { keys: ["End"], description: "Jump to last frame" },
      { keys: ["Space", "/", "V"], description: "Cycle viewer: Original → Result → Comp" },
    ],
  },
  {
    title: "Matte paint",
    shortcuts: [
      { keys: ["Drag"], description: "Paint or erase (in active brush mode)" },
      { keys: ["⌘", "+", "Z"], description: "Undo last stroke (panel button)" },
    ],
  },
  {
    title: "Anywhere",
    shortcuts: [
      { keys: ["?"], description: "Open / close this cheat sheet" },
    ],
  },
];

export default function HelpOverlay() {
  const [open, setOpen] = useState(false);

  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      const t = ev.target as HTMLElement | null;
      // Don't trigger help while the user's typing into a text input.
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) {
        return;
      }
      if (ev.key === "?" || (ev.key === "/" && ev.shiftKey)) {
        ev.preventDefault();
        setOpen((o) => !o);
      } else if (ev.key === "Escape" && open) {
        setOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm"
      onClick={() => setOpen(false)}
      role="dialog"
      aria-modal="true"
      aria-label="Keyboard shortcuts"
    >
      <div
        className="max-h-[85vh] w-full max-w-2xl overflow-y-auto rounded-xl border border-zinc-800 bg-zinc-950 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="flex items-center justify-between border-b border-zinc-800 px-5 py-3">
          <div>
            <h2 className="text-sm font-semibold tracking-tight text-zinc-100">
              Keyboard shortcuts
            </h2>
            <p className="text-[11px] text-zinc-500">Press <Key>?</Key> any time to open this.</p>
          </div>
          <button
            onClick={() => setOpen(false)}
            className="rounded-md p-1.5 text-zinc-500 transition-colors hover:bg-zinc-900 hover:text-zinc-200"
            aria-label="Close"
          >
            <svg width="18" height="18" viewBox="0 0 18 18" fill="none">
              <path d="M4 4l10 10M14 4L4 14" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
            </svg>
          </button>
        </header>
        <div className="grid grid-cols-1 gap-6 p-5 sm:grid-cols-2">
          {GROUPS.map((g) => (
            <section key={g.title}>
              <h3 className="mb-2 text-[10.5px] uppercase tracking-[0.18em] text-emerald-400/80">
                {g.title}
              </h3>
              <ul className="flex flex-col gap-1.5">
                {g.shortcuts.map((s) => (
                  <li key={s.description} className="flex items-center justify-between gap-3 text-[12px]">
                    <span className="text-zinc-300">{s.description}</span>
                    <span className="flex items-center gap-1 shrink-0">
                      {s.keys.map((k, i) =>
                        k === "+" || k === "/" ? (
                          <span key={i} className="text-zinc-600">{k}</span>
                        ) : (
                          <Key key={i}>{k}</Key>
                        ),
                      )}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      </div>
    </div>
  );
}

function Key({ children }: { children: React.ReactNode }) {
  return (
    <kbd className="rounded border border-zinc-700 bg-zinc-900 px-1.5 py-0.5 font-mono text-[10.5px] text-zinc-200 shadow-[inset_0_-1px_0_rgba(0,0,0,0.4)]">
      {children}
    </kbd>
  );
}
