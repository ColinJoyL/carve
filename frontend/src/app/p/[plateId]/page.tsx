"use client";

import dynamic from "next/dynamic";
import { use, useEffect, useRef, useState } from "react";
import { toast } from "sonner";

import AutoPanel from "@/components/AutoPanel";
import MaskPainter, { type MaskPainterHandle } from "@/components/MaskPainter";
import MattePanel from "@/components/MattePanel";
import type {
  CursorReadout,
  OverlayMask,
  PlateViewerHandle,
  PromptMarker,
} from "@/components/PlateViewer";
import PromptPanel from "@/components/PromptPanel";
import SearchPanel from "@/components/SearchPanel";
import StatusBar from "@/components/shell/StatusBar";
import TopBar from "@/components/shell/TopBar";
import ToolRail from "@/components/shell/ToolRail";
import {
  jobFileUrl,
  plateUrl,
  type AutoResult,
  type MatteResult,
  type PromptResult,
  type SearchResult,
} from "@/lib/api";
import { distinctColor } from "@/lib/colors";
import { useCarveStore } from "@/lib/store";
import { useHealth } from "@/lib/useHealth";
import { useJob } from "@/lib/useJob";
import { useKeyboard } from "@/lib/useKeyboard";

const PlateViewer = dynamic(() => import("@/components/PlateViewer"), { ssr: false });

export default function PlatePage({ params }: { params: Promise<{ plateId: string }> }) {
  const { plateId } = use(params);
  const mode = useCarveStore((s) => s.mode);
  const setMode = useCarveStore((s) => s.setMode);
  const resetState = useCarveStore((s) => s.reset);

  const autoJobId = useCarveStore((s) => s.autoJobId);
  const promptJobId = useCarveStore((s) => s.promptJobId);
  const searchJobId = useCarveStore((s) => s.searchJobId);
  const selectedSearchInstance = useCarveStore((s) => s.selectedSearchInstance);
  const matteJobId = useCarveStore((s) => s.matteJobId);
  const activeLayerId = useCarveStore((s) => s.activeLayerId);
  const selectedCandidate = useCarveStore((s) => s.selectedCandidate);
  const matteView = useCarveStore((s) => s.matteView);
  const matteSourceJobId = useCarveStore((s) => s.matteSourceJobId);
  const matteSourceLayer = useCarveStore((s) => s.matteSourceLayer);
  const sources = useCarveStore((s) => s.sources);
  const activeSourceKey = useCarveStore((s) => s.activeSourceKey);
  const points = useCarveStore((s) => s.points);
  const setPoints = useCarveStore((s) => s.setPoints);

  const auto = useJob<AutoResult>(autoJobId);
  const prompt = useJob<PromptResult>(promptJobId);
  const search = useJob<SearchResult>(searchJobId);
  const matte = useJob<MatteResult>(matteJobId);

  const viewerRef = useRef<PlateViewerHandle>(null);
  const painterRef = useRef<MaskPainterHandle>(null);
  const mainRef = useRef<HTMLElement>(null);
  const [cursor, setCursor] = useState<CursorReadout | null>(null);
  const [plateDims, setPlateDims] = useState<{ w: number; h: number } | null>(null);
  const [mainSize, setMainSize] = useState<{ w: number; h: number }>({ w: 800, h: 600 });
  const health = useHealth();

  // Brush state for the in-app mask painter (Matte mode).
  const paintMode = useCarveStore((s) => s.paintMode);
  const brushSize = useCarveStore((s) => s.brushSize);
  const brushKind = useCarveStore((s) => s.brushKind);

  // Track the <main> dimensions so the MaskPainter can letterbox correctly.
  useEffect(() => {
    if (!mainRef.current) return;
    const el = mainRef.current;
    const observer = new ResizeObserver(() => {
      setMainSize({ w: el.clientWidth, h: el.clientHeight });
    });
    observer.observe(el);
    setMainSize({ w: el.clientWidth, h: el.clientHeight });
    return () => observer.disconnect();
  }, []);

  // Seed the painter with the active SAM source mask so the artist starts
  // from the AI's guess rather than a blank canvas.
  const activeSourceMaskUrl = sources.find((s) => s.key === activeSourceKey)?.maskUrl ?? null;

  useEffect(() => {
    resetState();
  }, [plateId, resetState]);

  // Restore most recent jobs of each kind so opening a plate from /plates or
  // a batch result lands you on the existing work rather than a fresh state.
  // Also switch to the mode of the most recent job so the user sees their
  // latest output, not the default Auto tab.
  const setAutoJobId = useCarveStore((s) => s.setAutoJobId);
  const setPromptJobId = useCarveStore((s) => s.setPromptJobId);
  const setSearchJobId = useCarveStore((s) => s.setSearchJobId);
  const setMatteJobId = useCarveStore((s) => s.setMatteJobId);
  // Track whether the user has manually changed mode since this page mounted.
  // The polling restore must not override an intentional choice — but the
  // store's default mode and a user-pressed V both produce the same observable
  // value ("auto"), so we set this ref explicitly from the keyboard handler.
  const userTouchedModeRef = useRef(false);

  useEffect(() => {
    let cancelled = false;
    let interval: number | null = null;
    let didInitialModeSwitch = false;
    let lastSeenMatteJobId: string | null = null;

    const refresh = async () => {
      const { listPlateJobs } = await import("@/lib/api");
      try {
        const { jobs } = await listPlateJobs(plateId);
        if (cancelled) return jobs;
        // Order by completion time (finished_at), then creation. Apply child
        // jobs are submitted earlier than a manual Auto might be, but the
        // user cares about the most recently *completed* result.
        const sorted = [...jobs].sort((a, b) => {
          const at = a.finished_at ?? a.created_at ?? 0;
          const bt = b.finished_at ?? b.created_at ?? 0;
          return bt - at;
        });
        const latestByKind: Record<string, string> = {};
        let latestKind: string | null = null;
        for (const j of sorted) {
          if (j.status !== "succeeded") continue;
          if (!latestByKind[j.kind]) latestByKind[j.kind] = j.id;
          if (!latestKind) latestKind = j.kind;
        }
        // Only seed store job IDs on the initial restore. On later polls the
        // user may have just submitted a fresh job (pending, not yet in
        // the latest-succeeded map), and overwriting their live job ID with
        // a stale-succeeded one would silently swap the editor's current
        // job out from under them.
        if (!didInitialModeSwitch) {
          // Read the live store state, not the values closed over at effect
          // mount. The user may have submitted a fresh job between mount and
          // this async resolve — only seed slots that are still empty so we
          // don't clobber a live submission with a stale-succeeded id.
          const live = useCarveStore.getState();
          if (latestByKind.auto && live.autoJobId === null) setAutoJobId(latestByKind.auto);
          if (latestByKind.prompt && live.promptJobId === null) setPromptJobId(latestByKind.prompt);
          if (latestByKind.search && live.searchJobId === null) setSearchJobId(latestByKind.search);
          if (latestByKind.matte && live.matteJobId === null) setMatteJobId(latestByKind.matte);

          // Don't override an explicit V/P/S/M press that happened between
          // mount and the moment this async restore resolves. The store's
          // default mode and a user-pressed "v" both produce "auto", so we
          // can't rely on comparing observable mode — track interaction
          // explicitly via userTouchedModeRef instead.
          if (!userTouchedModeRef.current) {
            if (latestKind === "matte") setMode("matte");
            else if (latestKind === "search") setMode("search");
            else if (latestKind === "prompt") setMode("prompt");
            else if (latestKind === "auto") setMode("auto");
          }
          didInitialModeSwitch = true;
          lastSeenMatteJobId = latestByKind.matte ?? null;
        } else if (latestByKind.matte && latestByKind.matte !== lastSeenMatteJobId) {
          // A newer matte completed after mount — likely the user opened the
          // editor mid-apply. Notify but don't yank their selected mode.
          toast.success("Matte ready", {
            description: "Switch to Matte tab to view this frame's result.",
          });
          lastSeenMatteJobId = latestByKind.matte;
        }
        return jobs;
      } catch {
        return [];
      }
    };

    (async () => {
      const jobs = await refresh();
      const pendingExists = jobs.some((j) => j.status === "pending" || j.status === "running");
      if (pendingExists && !cancelled) {
        // Keep polling while there are pending/running jobs — an in-flight
        // apply or batch will surface here when it finishes. Stop polling
        // once everything settles.
        interval = window.setInterval(async () => {
          const fresh = await refresh();
          if (!fresh.some((j) => j.status === "pending" || j.status === "running")) {
            if (interval !== null) {
              window.clearInterval(interval);
              interval = null;
            }
          }
        }, 3000);
      }
    })();

    return () => {
      cancelled = true;
      if (interval !== null) window.clearInterval(interval);
    };
  }, [plateId, setAutoJobId, setPromptJobId, setSearchJobId, setMatteJobId, setMode]);

  // Wrapping setMode so any deliberate mode change (keyboard or TopBar/ToolRail
  // tab click) marks the user as having touched mode — the polling restore
  // checks this ref to avoid stomping on the user's choice.
  const setModeWithIntent = (m: typeof mode) => {
    userTouchedModeRef.current = true;
    setMode(m);
  };

  // Keyboard shortcuts — V/P/S/M for modes, Esc to clear context.
  // Suppress mode shortcuts while the paint brush is active so the user
  // doesn't accidentally exit Matte mid-stroke when reaching for the
  // brush-size keyboard hint or similar.
  const modeShortcutsAllowed = !paintMode;
  useKeyboard({
    v: () => {
      if (modeShortcutsAllowed) setModeWithIntent("auto");
    },
    p: () => {
      if (modeShortcutsAllowed) setModeWithIntent("prompt");
    },
    s: () => {
      if (modeShortcutsAllowed) setModeWithIntent("search");
    },
    m: () => {
      if (modeShortcutsAllowed) setModeWithIntent("matte");
    },
    escape: () => {
      if (mode === "prompt" && points.length > 0) {
        setPoints([]);
      } else {
        resetState();
      }
    },
  });

  // ─── Overlays ─────────────────────────────────────────────────────────
  useEffect(() => {
    const overlays: OverlayMask[] = [];

    if (mode === "auto" && auto.data?.status === "succeeded" && auto.data.result && autoJobId) {
      if (activeLayerId === null) {
        overlays.push({
          url: jobFileUrl(autoJobId, auto.data.result.overlay),
          color: [255, 255, 255],
          alpha: 0.6,
        });
      } else {
        const layer = auto.data.result.layers.find((l) => l.id === activeLayerId);
        if (layer) {
          overlays.push({
            url: jobFileUrl(autoJobId, layer.file),
            color: distinctColor(layer.id),
            alpha: 0.7,
          });
        }
      }
    }

    if (mode === "prompt" && prompt.data?.status === "succeeded" && prompt.data.result && promptJobId) {
      overlays.push({
        url: jobFileUrl(promptJobId, `cand_${selectedCandidate}.png`),
        color: [34, 197, 94],
        alpha: 0.55,
      });
    }

    if (mode === "search" && search.data?.status === "succeeded" && search.data.result && searchJobId) {
      const inst = search.data.result.instances.find((i) => i.id === selectedSearchInstance)
        ?? search.data.result.instances[0];
      if (inst) {
        overlays.push({
          url: jobFileUrl(searchJobId, inst.file),
          color: [34, 197, 94],
          alpha: 0.55,
        });
      }
    }

    if (mode === "matte") {
      // Always show the SOURCE SAM mask as a faint emerald fill so the user
      // can see what's being matted — even on the Alpha view tab. This is the
      // critical "is the source mask actually complete?" signal that was
      // hidden before, leading users to run ViTMatte on an incomplete mask.
      // The active source's mask URL is already captured at Send-to-Matte time
      // by the panels (AutoPanel / PromptPanel / SearchPanel), so just read it
      // from the queue. Avoids re-deriving per-source-kind URLs here.
      let sourceMaskUrl: string | null = null;
      const active = sources.find((s) => s.key === activeSourceKey);
      if (active?.maskUrl) {
        sourceMaskUrl = active.maskUrl;
      }
      // Suppress unused-var lint for legacy fields (kept for backward compat)
      void matteSourceJobId;
      void matteSourceLayer;
      // Suppress the emerald source overlay in comp view — the whole point of
      // comp is a clean foreground-over-checker preview without engineer chrome.
      if (sourceMaskUrl && matteView !== "comp") {
        overlays.push({
          url: sourceMaskUrl,
          color: [16, 185, 129], // emerald
          alpha: 0.3,
        });
      }

      // Then the active view tab paints over the source. Matte hasn't run yet?
      // Show nothing extra — the source overlay above is enough.
      if (matte.data?.status === "succeeded" && matte.data.result && matteJobId) {
        if (matteView === "alpha") {
          overlays.push({
            url: jobFileUrl(matteJobId, matte.data.result.alpha),
            color: [255, 255, 255],
            alpha: 0.85,
          });
        } else if (matteView === "trimap" && matte.data.result.trimap) {
          overlays.push({
            url: jobFileUrl(matteJobId, matte.data.result.trimap),
            color: [200, 200, 200],
            alpha: 0.85,
          });
        }
        // matteView === "sam" → source overlay above is the SAM view; skip extra paint.
        // matteView === "comp" → rendered as an HTML overlay below the canvas
        // (see the comp-preview block in the JSX). Skip the Pixi overlay so
        // the canvas isn't tinted underneath the HTML preview.
      }
    }

    viewerRef.current?.setOverlays(overlays);

    // Comp mode applies the alpha as a Pixi mask on the plate sprite and
    // paints a checker BG underneath, so the foreground reads as cut-out
    // over transparency — the way compositors judge edge quality. Any other
    // view clears the mask.
    if (
      mode === "matte"
      && matteView === "comp"
      && matte.data?.status === "succeeded"
      && matte.data.result
      && matteJobId
    ) {
      viewerRef.current?.setCompMask(jobFileUrl(matteJobId, matte.data.result.alpha));
    } else {
      viewerRef.current?.setCompMask(null);
    }
  }, [
    mode,
    auto.data,
    autoJobId,
    activeLayerId,
    prompt.data,
    promptJobId,
    selectedCandidate,
    search.data,
    searchJobId,
    selectedSearchInstance,
    matte.data,
    matteJobId,
    matteView,
    matteSourceJobId,
    matteSourceLayer,
    sources,
    activeSourceKey,
  ]);

  useEffect(() => {
    const markers: PromptMarker[] = mode === "prompt"
      ? points.map((p) => ({ x: p.x, y: p.y, label: p.label }))
      : [];
    viewerRef.current?.setMarkers(markers);
  }, [mode, points]);

  // Keep plate dims in sync once the viewer reports them. Polls every
  // 500 ms until dims are known, then stops — dims don't change after the
  // plate loads, so a perpetual interval is wasted reconciliation churn.
  useEffect(() => {
    if (plateDims) return;
    const t = setInterval(() => {
      const d = viewerRef.current?.getPlateDims();
      if (d) {
        setPlateDims({ w: d.width, h: d.height });
        clearInterval(t);
      }
    }, 500);
    return () => clearInterval(t);
  }, [plateDims]);

  const onCanvasClick = (x: number, y: number, shift: boolean) => {
    if (mode !== "prompt") {
      toast.info("Switch to Prompt mode to place points", { description: "Press P", duration: 2500 });
      return;
    }
    const label: 0 | 1 = shift ? 0 : 1;
    setPoints([...points, { x, y, label }]);
  };

  const plateLabel = `plate ${plateId.slice(0, 8)}…`;

  // Detect if this plate is part of a sequence so the top bar can show a
  // back-link. Cached at module level via React state — refetched on plateId
  // change but not on every render.
  const [sequenceCrumb, setSequenceCrumb] = useState<{
    sequenceId: string;
    frameNumber: number | null;
  } | null>(null);
  useEffect(() => {
    let cancelled = false;
    import("@/lib/api").then(async ({ listSequences }) => {
      try {
        const { sequences } = await listSequences();
        if (cancelled) return;
        for (const s of sequences) {
          const p = s.plates.find((pl) => pl.id === plateId);
          if (p) {
            setSequenceCrumb({ sequenceId: s.id, frameNumber: p.frame_number });
            return;
          }
        }
        setSequenceCrumb(null);
      } catch {
        /* standalone plate */
      }
    });
    return () => {
      cancelled = true;
    };
  }, [plateId]);

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col">
      <TopBar plateLabel={plateLabel} sequenceCrumb={sequenceCrumb} mode={mode} setMode={setModeWithIntent} />

      <div className="flex flex-1 min-h-0">
        <ToolRail mode={mode} setMode={setModeWithIntent} onReset={resetState} />

        <main ref={mainRef} className="relative flex flex-1 min-w-0 bg-zinc-950">
          {/* Faint grid backdrop so empty parts of the canvas feel like a viewport, not a void */}
          <div
            aria-hidden
            className="pointer-events-none absolute inset-0 opacity-[0.05]"
            style={{
              backgroundImage:
                "linear-gradient(to right, white 1px, transparent 1px), linear-gradient(to bottom, white 1px, transparent 1px)",
              backgroundSize: "32px 32px",
            }}
          />
          <PlateViewer
            ref={viewerRef}
            src={plateUrl(plateId)}
            clickMode={mode === "prompt" ? "prompt" : "off"}
            onCanvasClick={onCanvasClick}
            onCursor={setCursor}
            interactionDisabled={mode === "matte" && paintMode}
          />

          {/* Mask paint/erase overlay — active only in Matte mode when the
              artist toggles paint on. Sits above the Pixi canvas, intercepts
              pointer events for strokes, and exposes the painted mask via
              ref so MattePanel can attach it to the next matte job. */}
          {mode === "matte" && paintMode && (
            <MaskPainter
              ref={painterRef}
              plateUrl={plateUrl(plateId)}
              seedMaskUrl={activeSourceMaskUrl || undefined}
              brushSize={brushSize}
              mode={brushKind}
              containerWidth={mainSize.w}
              containerHeight={mainSize.h}
            />
          )}
        </main>

        <aside className="flex w-80 shrink-0 flex-col overflow-y-auto border-l border-zinc-800 bg-zinc-950/80">
          {mode === "auto" && <AutoPanel plateId={plateId} />}
          {mode === "prompt" && <PromptPanel plateId={plateId} />}
          {mode === "search" && <SearchPanel plateId={plateId} />}
          {mode === "matte" && <MattePanel plateId={plateId} painterRef={painterRef} />}
        </aside>
      </div>

      <StatusBar
        cursor={cursor}
        plateWidth={plateDims?.w ?? null}
        plateHeight={plateDims?.h ?? null}
        gpuFreeGb={
          typeof health.data?.gpu?.vram_free_gb === "number" ? health.data.gpu.vram_free_gb : null
        }
        health={health.isError ? "down" : health.isLoading ? "checking" : "ok"}
      />
    </div>
  );
}
