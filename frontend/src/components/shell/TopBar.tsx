"use client";

import Link from "next/link";

import QueueBadge from "@/components/shell/QueueBadge";
import Tip from "@/components/ui/Tip";
import type { ViewerMode } from "@/lib/store";

interface Props {
  plateLabel?: string;
  /** When the active plate is part of a sequence, surface the crumbs:
   *  Carve › library › sequenceId › frame N
   *  Each segment links back so the user can return to the sequence view. */
  sequenceCrumb?: { sequenceId: string; frameNumber: number | null } | null;
  mode: ViewerMode;
  setMode: (m: ViewerMode) => void;
}

const MODES: Array<{ id: ViewerMode; label: string; shortcut: string; hint: string }> = [
  { id: "auto", label: "Auto", shortcut: "V", hint: "Multi-ID auto segmentation" },
  { id: "prompt", label: "Prompt", shortcut: "P", hint: "Click on subject to mask" },
  { id: "search", label: "Search", shortcut: "S", hint: "Text-prompted segmentation (SAM 3 / OWLv2)" },
  { id: "matte", label: "Matte", shortcut: "M", hint: "Refine into a soft alpha" },
];

export default function TopBar({ plateLabel, sequenceCrumb, mode, setMode }: Props) {
  return (
    <header className="flex h-12 shrink-0 items-center justify-between border-b border-zinc-800 bg-gradient-to-b from-zinc-900 to-zinc-950 px-3">
      <nav className="flex items-center gap-2 text-[12px]" aria-label="breadcrumb">
        <Link
          href="/"
          className="group flex items-center gap-2 rounded-md px-2 py-1 transition-colors hover:bg-zinc-900"
        >
          <Logo />
          <span className="text-sm font-semibold tracking-tight text-zinc-100">Carve</span>
        </Link>
        <span className="text-zinc-700">/</span>
        <Link href="/plates" className="rounded px-1.5 py-0.5 text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200">
          library
        </Link>
        {sequenceCrumb && (
          <>
            <span className="text-zinc-700">/</span>
            <Link
              href={`/sequences/${encodeURIComponent(sequenceCrumb.sequenceId)}`}
              className="rounded px-1.5 py-0.5 text-zinc-300 hover:bg-zinc-900 hover:text-emerald-300"
              title="Back to sequence"
            >
              {sequenceCrumb.sequenceId}
            </Link>
            {sequenceCrumb.frameNumber !== null && (
              <span className="text-[11px] text-zinc-500">
                frame {sequenceCrumb.frameNumber}
              </span>
            )}
          </>
        )}
        {!sequenceCrumb && plateLabel && (
          <>
            <span className="text-zinc-700">/</span>
            <span className="text-zinc-300">{plateLabel}</span>
          </>
        )}
      </nav>

      <nav
        className="flex rounded-lg border border-zinc-800 bg-zinc-900/80 p-0.5 backdrop-blur"
        aria-label="Mode"
      >
        {MODES.map((m) => {
          const active = mode === m.id;
          return (
            <Tip key={m.id} label={m.hint} shortcut={m.shortcut} side="bottom">
              <button
                onClick={() => setMode(m.id)}
                className={`relative flex items-center gap-2 rounded-md px-3 py-1.5 text-[12.5px] font-medium transition-all ${
                  active
                    ? "bg-zinc-800 text-zinc-50 shadow-inner shadow-black/30"
                    : "text-zinc-400 hover:text-zinc-100"
                }`}
              >
                {m.label}
                {active && (
                  <span className="h-1 w-1 rounded-full bg-emerald-400 shadow-[0_0_6px_rgba(52,211,153,0.8)]" />
                )}
              </button>
            </Tip>
          );
        })}
      </nav>

      <div className="flex items-center gap-2">
        <QueueBadge />
        <Tip label="Help" shortcut="?" side="bottom">
          <a
            href="https://github.com/colinjoylobo/carve"
            target="_blank"
            rel="noopener noreferrer"
            className="rounded-md p-1.5 text-zinc-500 transition-colors hover:bg-zinc-900 hover:text-zinc-200"
            aria-label="Help"
          >
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
              <circle cx="8" cy="8" r="6.5" stroke="currentColor" strokeWidth="1.2" />
              <path d="M6 6c0-1.1 .9-2 2-2s2 .9 2 2-2 1.3-2 2.5M8 11.5h.01" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </a>
        </Tip>
      </div>
    </header>
  );
}

function Logo() {
  // Stylized "C" mark — sharp cut + soft edge, alluding to matting.
  return (
    <svg
      width="20"
      height="20"
      viewBox="0 0 20 20"
      fill="none"
      aria-hidden
    >
      <defs>
        <linearGradient id="carve-mark" x1="0" y1="0" x2="20" y2="20" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#34d399" />
          <stop offset="1" stopColor="#10b981" />
        </linearGradient>
      </defs>
      <path
        d="M14 4.5A6.5 6.5 0 1 0 14 15.5"
        stroke="url(#carve-mark)"
        strokeWidth="2.2"
        strokeLinecap="round"
        fill="none"
      />
    </svg>
  );
}
