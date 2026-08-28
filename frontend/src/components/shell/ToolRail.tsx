"use client";

import Tip from "@/components/ui/Tip";
import type { ViewerMode } from "@/lib/store";

interface Props {
  mode: ViewerMode;
  setMode: (m: ViewerMode) => void;
  onReset: () => void;
}

const TOOLS: Array<{
  id: ViewerMode;
  shortcut: string;
  label: string;
  icon: React.ReactNode;
}> = [
  {
    id: "auto",
    shortcut: "V",
    label: "Auto multi-ID",
    icon: (
      <svg viewBox="0 0 16 16" fill="none">
        <rect x="2.5" y="2.5" width="4.5" height="4.5" rx="1" stroke="currentColor" strokeWidth="1.2" />
        <rect x="9" y="2.5" width="4.5" height="4.5" rx="1" stroke="currentColor" strokeWidth="1.2" />
        <rect x="2.5" y="9" width="4.5" height="4.5" rx="1" stroke="currentColor" strokeWidth="1.2" />
        <rect x="9" y="9" width="4.5" height="4.5" rx="1" stroke="currentColor" strokeWidth="1.2" />
      </svg>
    ),
  },
  {
    id: "prompt",
    shortcut: "P",
    label: "Prompt segment",
    icon: (
      <svg viewBox="0 0 16 16" fill="none">
        <circle cx="8" cy="8" r="5.5" stroke="currentColor" strokeWidth="1.2" />
        <circle cx="8" cy="8" r="1.5" fill="currentColor" />
      </svg>
    ),
  },
  {
    id: "search",
    shortcut: "S",
    label: "Text search (SAM 3 / OWLv2)",
    icon: (
      <svg viewBox="0 0 16 16" fill="none">
        <circle cx="7" cy="7" r="4" stroke="currentColor" strokeWidth="1.2" />
        <path d="M10 10l3.5 3.5" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
      </svg>
    ),
  },
  {
    id: "matte",
    shortcut: "M",
    label: "Matte (ViTMatte)",
    icon: (
      <svg viewBox="0 0 16 16" fill="none">
        <path d="M2.5 13.5C2.5 13.5 4 5 8 5C12 5 13.5 13.5 13.5 13.5" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
        <path d="M2.5 13.5H13.5" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
      </svg>
    ),
  },
];

export default function ToolRail({ mode, setMode, onReset }: Props) {
  return (
    <aside className="flex w-12 shrink-0 flex-col items-center gap-1 border-r border-zinc-800 bg-zinc-950 py-3">
      {TOOLS.map((t) => {
        const active = mode === t.id;
        return (
          <Tip key={t.id} label={t.label} shortcut={t.shortcut} side="right">
            <button
              onClick={() => setMode(t.id)}
              aria-label={t.label}
              className={`flex h-9 w-9 items-center justify-center rounded-md transition-all ${
                active
                  ? "bg-emerald-500/15 text-emerald-300 ring-1 ring-inset ring-emerald-500/40"
                  : "text-zinc-500 hover:bg-zinc-900 hover:text-zinc-200"
              }`}
            >
              <span className="h-4 w-4">{t.icon}</span>
            </button>
          </Tip>
        );
      })}

      <div className="my-2 h-px w-6 bg-zinc-800" />

      <Tip label="Reset all state for this plate" shortcut="Esc" side="right">
        <button
          onClick={onReset}
          aria-label="Reset state"
          className="flex h-9 w-9 items-center justify-center rounded-md text-zinc-500 transition-all hover:bg-zinc-900 hover:text-zinc-200"
        >
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
            <path
              d="M3 8a5 5 0 1 1 1.6 3.7M3 12V8h4"
              stroke="currentColor"
              strokeWidth="1.2"
              strokeLinecap="round"
              strokeLinejoin="round"
              fill="none"
            />
          </svg>
        </button>
      </Tip>
    </aside>
  );
}
