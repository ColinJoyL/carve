"use client";

import { useEffect, useRef } from "react";

import AutoPanel from "@/components/AutoPanel";
import MattePanel from "@/components/MattePanel";
import PromptPanel from "@/components/PromptPanel";
import SearchPanel from "@/components/SearchPanel";
import type { MaskPainterHandle } from "@/components/MaskPainter";
import { useCarveStore, type ViewerMode } from "@/lib/store";

interface Props {
  plateId: string;
  defaultMode?: ViewerMode;
  /** Painter handle for the MaskPainter mounted by the parent in Matte
   *  paint mode. MattePanel reads this to attach the painted mask to the
   *  next matte job. */
  painterRef?: React.RefObject<MaskPainterHandle | null> | null;
  /** Project id — threaded down so sequence-keyed API calls
   *  (apply, refine, export, list) can scope to this project and not
   *  pick up plates from another project that shares a sequence stem. */
  projectId?: string | null;
}

const TABS: Array<{ id: ViewerMode; label: string; shortcut: string }> = [
  { id: "auto", label: "Auto", shortcut: "V" },
  { id: "prompt", label: "Prompt", shortcut: "P" },
  { id: "search", label: "Search", shortcut: "S" },
  { id: "matte", label: "Matte", shortcut: "M" },
];

/**
 * Right-rail tabbed wrapper around the four existing mode panels.
 *
 * Mode lives in the shared store (`useCarveStore.mode`) so cross-panel
 * jumps like AutoPanel's "Send to Matte" — which calls `setMode("matte")`
 * — actually move the user to the Matte tab here, and so the project
 * page's central viewer overlay effect (also keyed on store.mode) stays
 * in sync with whatever tab is active.
 */
export default function ModeTabs({ plateId, defaultMode = "matte", painterRef, projectId }: Props) {
  const mode = useCarveStore((s) => s.mode);
  const setMode = useCarveStore((s) => s.setMode);

  // One-time seed: when the plate first lands, snap the store to the
  // requested defaultMode. Avoids fighting later setMode calls from panel
  // actions (e.g. "Send to Matte") or keyboard shortcuts.
  const seededRef = useRef(false);
  useEffect(() => {
    if (seededRef.current) return;
    seededRef.current = true;
    setMode(defaultMode);
  }, [defaultMode, setMode]);

  // Renders as a fill-the-parent column. The parent (project view) owns
  // the rail's width / border / background so the ExportRail can dock
  // below us with the same look.
  return (
    <div className="flex h-full w-full flex-col">
      <nav
        className="flex shrink-0 border-b border-zinc-800 bg-zinc-900/50 p-1"
        aria-label="Mode"
      >
        {TABS.map((t) => {
          const active = mode === t.id;
          return (
            <button
              key={t.id}
              onClick={() => setMode(t.id)}
              title={`${t.label} (${t.shortcut})`}
              className={`relative flex-1 rounded-md px-2 py-1.5 text-[12px] font-medium transition-all ${
                active
                  ? "bg-zinc-800 text-zinc-50 shadow-inner shadow-black/30"
                  : "text-zinc-400 hover:text-zinc-100"
              }`}
            >
              {t.label}
              {active && (
                <span className="ml-1 inline-block h-1 w-1 rounded-full bg-emerald-400 shadow-[0_0_4px_rgba(52,211,153,0.8)]" />
              )}
            </button>
          );
        })}
      </nav>

      {/* Each panel handles its own plateId effects. Remount on plateId
          change so per-plate state resets cleanly. */}
      <div className="flex-1 overflow-y-auto">
        {mode === "auto" && <AutoPanel key={plateId} plateId={plateId} projectId={projectId} />}
        {mode === "prompt" && <PromptPanel key={plateId} plateId={plateId} projectId={projectId} />}
        {mode === "search" && <SearchPanel key={plateId} plateId={plateId} projectId={projectId} />}
        {mode === "matte" && (
          <MattePanel
            key={plateId}
            plateId={plateId}
            projectId={projectId}
            painterRef={painterRef ?? undefined}
          />
        )}
      </div>
    </div>
  );
}
