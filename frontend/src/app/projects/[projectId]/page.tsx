"use client";

import Link from "next/link";
import dynamic from "next/dynamic";
import { useRouter } from "next/navigation";
import { use, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";

import BulkBuilder from "@/components/projects/BulkBuilder";
import ExportMenu from "@/components/projects/ExportMenu";
import LibraryRail, { type LibrarySelection, UploadDropZone } from "@/components/projects/LibraryRail";
import ModeTabs from "@/components/projects/ModeTabs";
import SequencePlayer, { type OutputLayer } from "@/components/projects/SequencePlayer";
import Stepper, { jumpStepToMode, type StepId } from "@/components/projects/Stepper";
import MaskPainter, { type MaskPainterHandle } from "@/components/MaskPainter";
import type {
  CursorReadout,
  OverlayMask,
  PlateViewerHandle,
  PromptMarker,
} from "@/components/PlateViewer";
import StatusBar from "@/components/shell/StatusBar";
import {
  deleteJob,
  deletePlateJobsByKind,
  deleteProject,
  getProject,
  jobFileUrl,
  listPlateJobs,
  listPlateJobsBulk,
  plateUrl,
  type AutoResult,
  type MatteResult,
  type ProjectDetail,
  type PromptResult,
  type PropagateResult,
  type SearchResult,
} from "@/lib/api";
import { confirmAction } from "@/lib/confirm";
import { useCarveStore } from "@/lib/store";
import { useHealth } from "@/lib/useHealth";
import { useJob } from "@/lib/useJob";
import { useKeyboard } from "@/lib/useKeyboard";

// PlateViewer pulls in PixiJS (WebGL) — SSR-disable so Next doesn't choke
// during prerender.
const PlateViewer = dynamic(() => import("@/components/PlateViewer"), { ssr: false });

/**
 * The 3-rail project view the lead asked for:
 *   • LEFT — Library: collapsible accordion of sequences + stills with metadata
 *   • CENTER — Stacked viewers (Source + each available output kind) sharing
 *              one timeline; the lead's "three plates" layout
 *   • RIGHT — Mode tabs: Auto / Prompt / Search / Matte
 *
 * Selection state lives here so a click in the left rail loads the player
 * with that item's frames AND retargets the mode panels at the right plate.
 *
 * Per-output URLs (Auto/Prompt/Search/Matte for each frame) are hydrated
 * from /plates/jobs (the bulk-jobs endpoint) so the center stack lights up
 * as the user produces results, and they survive page reloads.
 */
export default function ProjectViewPage({
  params,
}: {
  params: Promise<{ projectId: string }>;
}) {
  const { projectId } = use(params);
  const router = useRouter();
  const decoded = decodeURIComponent(projectId);
  const [project, setProject] = useState<ProjectDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState<LibrarySelection | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const [libCollapsed, setLibCollapsed] = useState(false);
  // Bulk mode swaps the centre+right rails for the BulkBuilder. Local
  // (not stored) so it resets on navigation — and so the interactive
  // path renders identically when bulk is off.
  const [bulkMode, setBulkMode] = useState(false);
  // {plateId → {kind → {url, jobId}}} hydrated from the bulk jobs index.
  // Drives the stacked viewer's output rows and the delete buttons.
  const [perPlateOutputs, setPerPlateOutputs] = useState<
    Record<
      string,
      Partial<Record<"auto" | "prompt" | "search" | "matte", { url: string; jobId: string }>>
    >
  >({});

  const loadProject = useCallback(async () => {
    try {
      const p = await getProject(decoded);
      setProject(p);
      // Auto-select the first sequence on first load — stills are no longer
      // surfaced in this view, so we don't fall back to a single plate.
      if (p.sequences.length > 0) {
        setSelected((cur) => cur ?? { kind: "sequence", id: p.sequences[0].id });
      }
    } catch (e) {
      toast.error("Failed to load project", { description: (e as Error).message });
    }
  }, [decoded]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    (async () => {
      if (cancelled) return;
      await loadProject();
      if (!cancelled) setLoading(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [loadProject]);

  // The zustand store survives client-side navigation, so a round-trip
  // through /p/[plateId] (or another project) can leak prompt points,
  // matte sources, active layer ids, etc. into a freshly opened project
  // and trigger the "this wasn't showing before" stale-state bug. Reset
  // once on mount.
  const resetOnMount = useCarveStore((s) => s.reset);
  useEffect(() => {
    resetOnMount();
    // mount-only — deliberately not depending on resetOnMount identity
    // since zustand selectors return stable function refs but the lint
    // rule can't see that.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Reset frame index when the user switches items.
  useEffect(() => {
    setActiveIndex(0);
  }, [selected]);

  // Bulk-fetch latest-succeeded-by-kind for every plate in the project so
  // the stacked viewer's output rows can light up without N+1 round-trips.
  // Extracted as a callback so we can re-run it whenever a per-plate job
  // settles below (otherwise the centre viewer would only ever show the
  // results that existed at page load).
  const refreshPerPlateOutputs = useCallback(async (): Promise<void> => {
    if (!project) return;
    const plate_ids = project.plates.map((p) => p.id);
    if (plate_ids.length === 0) return;
    try {
      const { results } = await listPlateJobsBulk(plate_ids);
      const PRIMARY: Record<string, string> = {
        auto: "overlay.png",
        prompt: "best.png",
        search: "overlay.png",
        crowd: "overlay.png",
        matte: "alpha.png",
      };
      type Cell = { url: string; jobId: string };
      const next: Record<
        string,
        Partial<Record<"auto" | "prompt" | "search" | "matte", Cell>>
      > = {};
      for (const [pid, byKind] of Object.entries(results)) {
        const row: Partial<Record<"auto" | "prompt" | "search" | "matte", Cell>> = {};
        // Pick the most recent of (search, crowd) for the "search" row. Both
        // produce overlay.png + instances, and the SearchPanel hosts both
        // UI flows — without this merge a crowd run wouldn't surface in the
        // central viewer when the user switches to Search mode.
        let bestSearchOrCrowd: { kind: string; j: typeof results[string]["search"] } | null = null;
        for (const [kind, j] of Object.entries(byKind)) {
          const file = PRIMARY[kind];
          if (!file) continue;
          if (kind === "search" || kind === "crowd") {
            const fin = j.finished_at ?? 0;
            const curFin = bestSearchOrCrowd?.j.finished_at ?? -Infinity;
            if (fin > curFin) bestSearchOrCrowd = { kind, j };
            continue;
          }
          row[kind as keyof typeof row] = { url: jobFileUrl(j.id, file), jobId: j.id };
        }
        if (bestSearchOrCrowd) {
          row.search = {
            url: jobFileUrl(bestSearchOrCrowd.j.id, "overlay.png"),
            jobId: bestSearchOrCrowd.j.id,
          };
        }
        next[pid] = row;
      }
      setPerPlateOutputs(next);
    } catch {
      /* best-effort — leave stacked rows empty */
    }
  }, [project]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      await refreshPerPlateOutputs();
      void cancelled;
    })();
    return () => {
      cancelled = true;
    };
  }, [project, refreshPerPlateOutputs]);

  // Poll the bulk index so per-plate result cells (matte alpha, propagate
  // tracked mask, search overlay) light up as long-running batches finish
  // — without forcing the artist to hard-refresh. Tunnel timeouts on the
  // sync /refine endpoint make this especially important: backend keeps
  // chugging after the client gives up, and we want the UI to reflect
  // that reality the moment it's queryable. Throttled to 8s so the bulk
  // endpoint isn't hammered while idle.
  useEffect(() => {
    if (!project) return;
    const t = setInterval(() => {
      void refreshPerPlateOutputs();
    }, 8000);
    return () => clearInterval(t);
  }, [project, refreshPerPlateOutputs]);

  // Frames currently loaded into the center player.
  const frames = useMemo(() => {
    if (!project || !selected) return [];
    if (selected.kind === "sequence") {
      const seq = project.sequences.find((s) => s.id === selected.id);
      return seq?.plates ?? [];
    }
    const still = project.plates.find((p) => p.id === selected.id);
    return still ? [still] : [];
  }, [project, selected]);

  // Store reads — moved up so the outputLayers memo + handleDeleteOutput
  // below can reference them. The interactive viewer effect block lower
  // still uses the same selectors (zustand returns stable refs, so this
  // is just a code-ordering concession to TypeScript's TDZ).
  const mode = useCarveStore((s) => s.mode);
  const autoJobId = useCarveStore((s) => s.autoJobId);
  const promptJobId = useCarveStore((s) => s.promptJobId);
  const searchJobId = useCarveStore((s) => s.searchJobId);
  const matteJobId = useCarveStore((s) => s.matteJobId);
  const setMatteJobId = useCarveStore((s) => s.setMatteJobId);
  const activeLayerId = useCarveStore((s) => s.activeLayerId);
  const selectedCandidate = useCarveStore((s) => s.selectedCandidate);
  const selectedSearchInstance = useCarveStore((s) => s.selectedSearchInstance);
  const matteView = useCarveStore((s) => s.matteView);
  const sources = useCarveStore((s) => s.sources);
  const activeSourceKey = useCarveStore((s) => s.activeSourceKey);
  const propagateJobId = useCarveStore((s) => s.propagateJobId);
  const propagateSequenceId = useCarveStore((s) => s.propagateSequenceId);
  const auto = useJob<AutoResult>(autoJobId);
  const prompt = useJob<PromptResult>(promptJobId);
  const search = useJob<SearchResult>(searchJobId);
  const matte = useJob<MatteResult>(matteJobId);
  // Fetch the propagate result so the player's Prompt row can show the
  // tracked per-frame masks instead of "no result" on every non-keyframe.
  // Only meaningful when the propagate is for the sequence we're viewing —
  // checked at use-site below.
  const propagate = useJob<PropagateResult>(propagateJobId);
  const currentPlate = frames[activeIndex] ?? null;
  const currentPlateId = currentPlate?.id ?? null;
  // Resolved mask URL for the active matte source (auto/prompt/search send-
  // to-Matte writes this when the user picks a sub-result). Used both by
  // MatteSequenceApply (propagate keyframe) and the "SAM" view tab below.
  const activeSourceMaskUrl =
    sources.find((s) => s.key === activeSourceKey)?.maskUrl ?? null;
  // Painter fallback seed: when the artist opens Paint mode without first
  // sending a Search/Auto/Prompt result to Matte, seed from the current
  // frame's matte alpha so "erase" actually has pixels to remove. Without
  // this the brush silently no-ops on a blank canvas and the user thinks
  // erase is broken.
  const painterSeedUrl =
    activeSourceMaskUrl ??
    (currentPlateId
      ? perPlateOutputs[currentPlateId]?.matte?.url ?? null
      : null);

  // Show ONLY the active mode's result row beneath the Source. The lead's
  // brief: "source need not change, the result should be visible below the
  // source — find a way to efficiently do this". Stacking all four kinds
  // every render was busy and shrank the Source. One mode-driven row keeps
  // Source half the height and the result big enough to read.
  //
  // For the ACTIVE frame we let the right rail's panel selection (Auto
  // layer, Prompt candidate, Search instance) override the primary URL so
  // the row mirrors what the artist just clicked — without this an Auto
  // layer pick would only be visible as a tiny chip on the side.
  const activeFrameId = currentPlate?.id ?? null;
  // When a propagate job exists for the sequence currently in the player,
  // build a plate_id → tracked-mask URL map so non-Auto/non-Matte rows can
  // show the per-frame tracked mask instead of "no result". Without this,
  // Prompt mode's row goes blank past the keyframe even though SAM 2
  // already wrote a mask for every frame. (Auto's per-frame regions are
  // independent and Matte has its own pipeline — leaving those alone.)
  const sequenceIdInView =
    selected?.kind === "sequence" ? selected.id : null;
  const trackedMaskByPlate = useMemo<Record<string, string>>(() => {
    if (!propagateJobId || !propagate.data?.result) return {};
    if (!sequenceIdInView || propagateSequenceId !== sequenceIdInView) {
      return {};
    }
    const out: Record<string, string> = {};
    for (const f of propagate.data.result.files) {
      out[f.plate_id] = jobFileUrl(propagateJobId, f.file);
    }
    return out;
  }, [propagateJobId, propagate.data, propagateSequenceId, sequenceIdInView]);
  const outputLayers = useMemo<OutputLayer[]>(() => {
    if (frames.length === 0) return [];
    const LABEL: Record<"auto" | "prompt" | "search" | "matte", string> = {
      auto: "Auto result",
      prompt: "Prompt mask",
      search: "Search overlay",
      // Matte label echoes the active View tab so the user has a visible
      // hint that switching tabs swapped the row's content.
      matte:
        matteView === "trimap" ? "Matte trimap"
        : matteView === "sam" ? "SAM source mask"
        : matteView === "comp" ? "Comp preview · on source"
        : "Matte alpha",
    };
    const kind = mode;
    const cells = frames.map((f) => perPlateOutputs[f.id]?.[kind] ?? null);
    // Active-frame override: switch URL to the user's currently selected
    // sub-result (layer / candidate / instance). Other frames keep their
    // primary file from the bulk-jobs map.
    const urls = cells.map((c, i) => {
      const fid = frames[i].id;
      if (fid === activeFrameId) {
        if (kind === "auto" && activeLayerId !== null && auto.data?.result && autoJobId) {
          const layer = auto.data.result.layers.find((l) => l.id === activeLayerId);
          if (layer) return jobFileUrl(autoJobId, layer.file);
        }
        if (kind === "prompt" && prompt.data?.result && promptJobId) {
          // Canonical file lookup — `cand_<idx>.png` falls over when
          // selectedCandidate is stale or outside the actual candidate set.
          const cand = prompt.data.result.candidates.find((c) => c.index === selectedCandidate);
          const file = cand?.file ?? prompt.data.result.best;
          if (file) return jobFileUrl(promptJobId, file);
        }
        if (kind === "search" && search.data?.result && searchJobId) {
          const inst = search.data.result.instances.find((x) => x.id === selectedSearchInstance);
          if (inst) return jobFileUrl(searchJobId, inst.file);
        }
        // Matte: the store's current matteJobId is the freshest result for
        // the active frame. The View tabs (Alpha / Trimap / SAM / Comp) on
        // the MattePanel pick which artefact the centre row paints:
        //   • alpha — soft alpha PNG (the "matte" itself)
        //   • trimap — three-region trimap fed to the matte engine
        //   • sam — the SAM source mask that seeded the matte
        //   • comp — handled separately via setCompMask on the source viewer
        if (kind === "matte" && matteJobId && matte.data?.result) {
          if (matteView === "trimap" && matte.data.result.trimap) {
            return jobFileUrl(matteJobId, matte.data.result.trimap);
          }
          if (matteView === "sam" && activeSourceMaskUrl) {
            return activeSourceMaskUrl;
          }
          // alpha (default) and comp both fall through to alpha.png in this
          // row — comp paints over the SOURCE row via setCompMask below, so
          // the result row keeps showing the alpha for reference.
          return jobFileUrl(matteJobId, matte.data.result.alpha);
        }
      }
      // Tracked-mask fallback for Prompt and Search modes: when SAM 2
      // propagate has run for this sequence, every frame past the
      // keyframe should show the tracked mask instead of "no result".
      // The active frame already has its specific candidate/instance via
      // the override above — non-active frames take the tracked fallback.
      if (kind === "prompt" || kind === "search") {
        const tracked = trackedMaskByPlate[fid];
        if (tracked) return tracked;
      }
      return c?.url ?? null;
    });
    if (!urls.some((u) => u !== null)) return [];
    // Active-frame jobId mirrors the URL override above so the per-frame
    // delete button on the row targets the live matte job, not a stale one.
    const liveJobIdForActive: string | null = (
      mode === "auto" && activeLayerId !== null && autoJobId ? autoJobId
      : mode === "prompt" && promptJobId ? promptJobId
      : mode === "search" && searchJobId ? searchJobId
      : mode === "matte" && matteJobId ? matteJobId
      : null
    );
    return [
      {
        kind,
        label: LABEL[kind],
        urls,
        jobIds: cells.map((c, i) => {
          if (frames[i].id === activeFrameId && liveJobIdForActive) {
            return liveJobIdForActive;
          }
          return c?.jobId ?? null;
        }),
      },
    ];
  }, [
    frames,
    perPlateOutputs,
    mode,
    activeFrameId,
    activeLayerId,
    auto.data,
    autoJobId,
    prompt.data,
    promptJobId,
    selectedCandidate,
    search.data,
    searchJobId,
    selectedSearchInstance,
    matte.data,
    matteJobId,
    matteView,
    activeSourceMaskUrl,
    trackedMaskByPlate,
  ]);

  /** Delete one or many jobs and refresh the bulk-jobs map so the stacked
   *  viewer's affected rows blank out (or disappear if they go fully empty).
   *
   *  Frame scope deletes the single visible job. Layer scope hits the
   *  bulk delete-by-kind endpoint so the entire history goes — otherwise the
   *  next-latest succeeded job per plate surfaces on refresh and the row
   *  appears to repopulate ("delete didn't work"). */
  const handleDeleteOutput = useCallback(
    async (args: {
      kind: string;
      scope: "frame" | "layer";
      jobIds: string[];
      plateIds: string[];
    }) => {
      const { jobIds, scope, kind, plateIds } = args;
      if (scope === "frame" && jobIds.length === 0) return;
      if (scope === "layer" && plateIds.length === 0) return;
      const title = scope === "frame"
        ? `Delete this ${kind} result?`
        : `Delete every ${kind} result in this sequence?`;
      const message = scope === "frame"
        ? "Only the active frame is affected."
        : `Removes every ${kind} job across ${plateIds.length} frame${plateIds.length === 1 ? "" : "s"}, including older runs.`;
      if (!(await confirmAction({ title, message, destructive: true }))) return;

      let deleted: string[] = [];
      let skipped: string[] = [];
      if (scope === "frame") {
        for (const jid of jobIds) {
          try {
            await deleteJob(jid);
            deleted.push(jid);
          } catch (e) {
            toast.error("Delete failed", { description: (e as Error).message });
          }
        }
      } else {
        // Layer scope: one round trip wipes the full history for this kind
        // across every plate in the row.
        try {
          const res = await deletePlateJobsByKind(plateIds, kind);
          deleted = res.deleted;
          skipped = res.skipped;
        } catch (e) {
          toast.error("Delete failed", { description: (e as Error).message });
        }
      }

      const ok = deleted.length;
      if (ok > 0) {
        const note = skipped.length > 0
          ? `Deleted ${ok}, skipped ${skipped.length} in-flight`
          : `Deleted ${ok} result${ok > 1 ? "s" : ""}`;
        toast.success(note);
        // Clear the store's matteJobId if it points at one of the deleted
        // jobs — otherwise the right rail keeps showing a 404'd matte result.
        if (matteJobId && deleted.includes(matteJobId)) setMatteJobId(null);
        setPerPlateOutputs((prev) => {
          const dead = new Set(deleted);
          // For layer scope we also want to clear the kind's row entirely
          // for the touched plates — the user asked to remove the layer,
          // not to surface the next-latest job. The bulk-refresh below
          // will repopulate only if the server still has something for
          // that plate/kind (which it won't, post-bulk-delete).
          const touchedPlates = scope === "layer" ? new Set(plateIds) : null;
          const next: typeof prev = {};
          for (const [pid, byKind] of Object.entries(prev)) {
            const row: typeof byKind = {};
            for (const [k, cell] of Object.entries(byKind)) {
              if (!cell) continue;
              if (dead.has(cell.jobId)) continue;
              if (touchedPlates?.has(pid) && k === kind) continue;
              row[k as keyof typeof row] = cell;
            }
            next[pid] = row;
          }
          return next;
        });
        await refreshPerPlateOutputs();
      } else if (skipped.length > 0) {
        toast.error("Nothing deleted", {
          description: `${skipped.length} job${skipped.length === 1 ? " is" : "s are"} still running. Wait for them to finish.`,
        });
      }
    },
    [matteJobId, refreshPerPlateOutputs, setMatteJobId],
  );

  // Delete the whole project — used by the header trash button. Routes
  // back to the projects list on success; refuses to delete the Default
  // project (the server-side fallback target for moved plates).
  const onDeleteProject = useCallback(async () => {
    if (!project) return;
    if (project.id === "default") {
      toast.error("Can't delete the Default project");
      return;
    }
    const ok = await confirmAction({
      title: `Delete project "${project.name}"?`,
      message: "Plates and sequences move to Default. This can't be undone.",
      destructive: true,
    });
    if (!ok) return;
    try {
      await deleteProject(project.id);
      toast.success(`Deleted "${project.name}"`);
      router.push("/projects");
    } catch (e) {
      toast.error("Delete failed", { description: (e as Error).message });
    }
  }, [project, router]);

  // ─── Interactive viewer ────────────────────────────────────────────────
  // Mounts a PlateViewer (Pixi canvas) in the Source row so users can drop
  // prompt points, see Auto-layer overlays, and paint matte strokes — the
  // same affordances the legacy /p/[plateId] page had. We mirror the plate
  // page's mode→overlay effect against the shared store and feed it through
  // viewerRef so AutoPanel/PromptPanel/MattePanel drive the central canvas.
  const viewerRef = useRef<PlateViewerHandle | null>(null);
  const painterRef = useRef<MaskPainterHandle | null>(null);
  const sourceFrameRef = useRef<HTMLDivElement | null>(null);
  const [sourceSize, setSourceSize] = useState<{ w: number; h: number }>({ w: 800, h: 600 });
  // Drives the bottom StatusBar — live cursor coords + pixel RGB and the
  // plate's intrinsic dimensions, polled out of the PlateViewer.
  const [cursor, setCursor] = useState<CursorReadout | null>(null);
  const [plateDims, setPlateDims] = useState<{ w: number; h: number } | null>(null);
  const health = useHealth();

  // Remaining store reads not already lifted above the memos.
  const points = useCarveStore((s) => s.points);
  const setPoints = useCarveStore((s) => s.setPoints);
  const paintMode = useCarveStore((s) => s.paintMode);
  const brushSize = useCarveStore((s) => s.brushSize);
  const brushKind = useCarveStore((s) => s.brushKind);
  const resetState = useCarveStore((s) => s.reset);
  const setAutoJobId = useCarveStore((s) => s.setAutoJobId);
  const setPromptJobId = useCarveStore((s) => s.setPromptJobId);
  const setSearchJobId = useCarveStore((s) => s.setSearchJobId);

  // Reset store + restore the most recent succeeded jobs per kind whenever
  // the active plate changes (scrub, item-switch). Mirrors the legacy plate
  // page so the panels show the existing work for this frame instead of an
  // empty editor.
  //
  // Debounced: during playback the active plate advances 24 times a second,
  // and firing resetState + a /plates/.../jobs round-trip per frame thrashes
  // the right rail (panels visibly empty + refill, picks lose selection) and
  // floods the network. The timer keeps resetting while frames whip past;
  // only when the user pauses (or scrubs deliberately) does the effect
  // actually settle the panels onto the active plate.
  useEffect(() => {
    if (!currentPlateId) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      resetState();
      (async () => {
        try {
          const { jobs } = await listPlateJobs(currentPlateId);
          if (cancelled) return;
          const sorted = [...jobs].sort((a, b) => {
            const at = a.finished_at ?? a.created_at ?? 0;
            const bt = b.finished_at ?? b.created_at ?? 0;
            return bt - at;
          });
          const latestByKind: Record<string, string> = {};
          for (const j of sorted) {
            if (j.status !== "succeeded") continue;
            if (!latestByKind[j.kind]) latestByKind[j.kind] = j.id;
          }
          if (latestByKind.auto) setAutoJobId(latestByKind.auto);
          if (latestByKind.prompt) setPromptJobId(latestByKind.prompt);
          if (latestByKind.search) setSearchJobId(latestByKind.search);
          if (latestByKind.matte) setMatteJobId(latestByKind.matte);
        } catch {
          /* swallow — empty editor is a reasonable fallback */
        }
      })();
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [
    currentPlateId,
    resetState,
    setAutoJobId,
    setPromptJobId,
    setSearchJobId,
    setMatteJobId,
  ]);

  // Resize-observe the Source row so MaskPainter can letterbox accurately.
  useEffect(() => {
    const el = sourceFrameRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      setSourceSize({ w: el.clientWidth, h: el.clientHeight });
    });
    ro.observe(el);
    setSourceSize({ w: el.clientWidth, h: el.clientHeight });
    return () => ro.disconnect();
  }, [currentPlateId]);

  // Poll plate dims out of the viewer — only available once the texture is
  // ready. Resets to null on plate switch, then polls until the new plate
  // reports its size, then stops. Previously this interval ran forever
  // (every 500 ms) for the entire project-page lifetime.
  useEffect(() => {
    setPlateDims(null);
    if (!currentPlateId) return;
    const t = setInterval(() => {
      const d = viewerRef.current?.getPlateDims();
      if (d) {
        setPlateDims({ w: d.width, h: d.height });
        clearInterval(t);
      }
    }, 500);
    return () => clearInterval(t);
  }, [currentPlateId]);

  // Source plate stays clean — the lead's rule: "source need not change, the
  // result should be visible below the source". We push an empty overlay
  // list on every render so any state that was painted in a previous
  // session/route doesn't leak in.
  //
  // Comp view is the documented exception: it's defined as a checker-bg
  // composite of plate × alpha, which only makes sense painted over the
  // source. So when matte mode + comp view + a finished matte: paint;
  // otherwise: clear.
  useEffect(() => {
    viewerRef.current?.setOverlays([]);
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
  }, [currentPlateId, mode, matteView, matte.data, matteJobId]);

  // Prompt markers — only visible in Prompt mode.
  useEffect(() => {
    const markers: PromptMarker[] = mode === "prompt"
      ? points.map((p) => ({ x: p.x, y: p.y, label: p.label }))
      : [];
    viewerRef.current?.setMarkers(markers);
  }, [mode, points]);

  const onCanvasClick = useCallback(
    (x: number, y: number, shift: boolean) => {
      if (mode !== "prompt") {
        toast.info("Switch to Prompt mode to place points", {
          description: "Press P or click the Prompt tab on the right.",
          duration: 2500,
        });
        return;
      }
      const label: 0 | 1 = shift ? 0 : 1;
      setPoints([...points, { x, y, label }]);
    },
    [mode, points, setPoints],
  );

  // V / P / S / M switch modes, Esc clears prompt points or resets. Brush
  // active suppresses mode shortcuts so the artist can't accidentally exit
  // Matte while reaching for a brush hint key.
  const setMode = useCarveStore((s) => s.setMode);
  const modeShortcutsAllowed = !paintMode;
  useKeyboard({
    v: () => modeShortcutsAllowed && setMode("auto"),
    p: () => modeShortcutsAllowed && setMode("prompt"),
    s: () => modeShortcutsAllowed && setMode("search"),
    m: () => modeShortcutsAllowed && setMode("matte"),
    escape: () => {
      if (mode === "prompt" && points.length > 0) setPoints([]);
      else resetState();
    },
  });

  // Hooks must run on every render before any early return. Derived values
  // and the stepper jump callback both go up here.
  // When a per-frame job settles to succeeded, the bulk-jobs cache is now
  // stale. Re-fetch so the centre viewer + the result row pick up the new
  // result on every plate the job hit. We key on the *job ID* + status
  // rather than just status, so a fresh run on a new plate triggers a
  // refresh even if status was already "succeeded" for a previous job.
  const autoSucceeded = auto.data?.status === "succeeded" ? autoJobId : null;
  const promptSucceeded = prompt.data?.status === "succeeded" ? promptJobId : null;
  const searchSucceeded = search.data?.status === "succeeded" ? searchJobId : null;
  const matteSucceeded = matte.data?.status === "succeeded" ? matteJobId : null;
  useEffect(() => {
    if (!autoSucceeded && !promptSucceeded && !searchSucceeded && !matteSucceeded) return;
    void refreshPerPlateOutputs();
  }, [
    autoSucceeded,
    promptSucceeded,
    searchSucceeded,
    matteSucceeded,
    refreshPerPlateOutputs,
  ]);

  const onJumpStep = useCallback(
    (step: StepId) => {
      if (step === "upload") {
        if (!libCollapsed) return;
        setLibCollapsed(false);
        return;
      }
      if (step === "export") return; // export trigger lives in the header
      const target = jumpStepToMode(step);
      if (target) setMode(target);
    },
    [libCollapsed, setMode],
  );

  if (loading) {
    return (
      <main className="flex flex-1 items-center justify-center text-[12px] text-zinc-500">
        Loading project…
      </main>
    );
  }
  if (!project) {
    return (
      <main className="flex flex-1 items-center justify-center text-[12px] text-zinc-500">
        Project not found.
      </main>
    );
  }

  const hasContent = project.sequences.length > 0;
  const hasSubject = sources.length > 0
    || (auto.data?.status === "succeeded")
    || (prompt.data?.status === "succeeded")
    || (search.data?.status === "succeeded");
  const hasMatte = matte.data?.status === "succeeded";
  const activeSequenceId = selected?.kind === "sequence" ? selected.id : null;

  return (
    <main className="flex flex-1 flex-col">
      <header className="flex items-center justify-between gap-4 border-b border-zinc-800 px-4 py-2.5">
        <nav className="flex min-w-0 items-center gap-2 text-[12px]" aria-label="breadcrumb">
          <Link href="/" className="text-sm font-semibold text-zinc-100 hover:text-emerald-400">
            Carve
          </Link>
          <span className="text-zinc-700">/</span>
          <Link
            href="/projects"
            className="rounded px-1.5 py-0.5 text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200"
          >
            projects
          </Link>
          <span className="text-zinc-700">/</span>
          <span className="truncate text-[13px] font-medium text-zinc-100">{project.name}</span>
          <span
            className="ml-2 hidden cursor-help font-mono text-[11px] text-zinc-500 md:inline"
            title="FPS controls video extraction rate + sequence playback. Numbered image sequences keep their original frame numbers regardless."
          >
            {project.frame_rate} fps · {project.sequences.length} seq
          </span>
        </nav>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => setBulkMode((v) => !v)}
            aria-pressed={bulkMode}
            title={
              bulkMode
                ? "Switch back to interactive mode"
                : "Configure recipes across multiple sequences and queue them"
            }
            className={`rounded-md border px-3 py-1 text-[12px] font-medium transition-colors ${
              bulkMode
                ? "border-emerald-500 bg-emerald-900/40 text-emerald-200"
                : "border-zinc-800 bg-zinc-900 text-zinc-200 hover:border-zinc-600"
            }`}
          >
            {bulkMode ? "Interactive ←" : "Batch mode"}
          </button>
          <ExportMenu sequenceId={activeSequenceId} projectId={project.id} />
          {project.id !== "default" && (
            <button
              onClick={onDeleteProject}
              aria-label="Delete project"
              title="Delete project (plates move to Default)"
              className="rounded-md border border-zinc-800 bg-zinc-900 px-2.5 py-1 text-[12px] text-zinc-400 hover:border-red-500/60 hover:bg-red-950/30 hover:text-red-300"
            >
              Delete
            </button>
          )}
          <Link
            href="/projects"
            className="rounded-md border border-zinc-800 bg-zinc-900 px-3 py-1 text-[12px] text-zinc-200 hover:border-zinc-600"
          >
            ← All
          </Link>
        </div>
      </header>

      {!bulkMode && (
        <Stepper
          hasContent={hasContent}
          hasSubject={hasSubject}
          hasMatte={hasMatte}
          mode={mode}
          onJump={onJumpStep}
        />
      )}

      {bulkMode ? (
        <div className="flex flex-1 min-h-0 overflow-hidden">
          <BulkBuilder project={project} onExitBulk={() => setBulkMode(false)} />
        </div>
      ) : (
      <div className="flex flex-1 min-h-0 overflow-hidden">
        <LibraryRail
          sequences={project.sequences}
          selected={selected}
          onSelect={(s) => {
            setSelected((cur) =>
              cur && cur.kind === s.kind && cur.id === s.id ? null : s,
            );
          }}
          onChanged={() => {
            setSelected(null);
            loadProject();
          }}
          projectFps={project.frame_rate}
          projectId={project.id}
          collapsed={libCollapsed}
          onToggleCollapse={() => setLibCollapsed((v) => !v)}
        />

        {hasContent ? (
          <SequencePlayer
            frames={frames}
            fps={project.frame_rate}
            activeIndex={activeIndex}
            onActiveIndex={setActiveIndex}
            outputs={outputLayers}
            onDeleteOutput={handleDeleteOutput}
            renderSource={(frame) => (
              <div ref={sourceFrameRef} className="relative flex flex-1 min-h-0">
                {/* Key on the sequence (not the frame) so PlateViewer
                    keeps its Pixi canvas alive during playback — frame-to-
                    frame goes through the texture-swap path, no WebGL
                    re-init flicker. Switching sequences still remounts
                    cleanly, which was the original race we needed to fix. */}
                <PlateViewer
                  key={activeSequenceId ?? frame.id}
                  ref={viewerRef}
                  src={plateUrl(frame.id)}
                  clickMode={mode === "prompt" ? "prompt" : "off"}
                  onCanvasClick={onCanvasClick}
                  onCursor={setCursor}
                  interactionDisabled={mode === "matte" && paintMode}
                />
                {/* Floating Reset — re-fits + recentres the plate (cheap fix
                    when scroll-zoom lands the user somewhere weird) and
                    clears prompt points if any are sitting on the canvas. */}
                <div className="pointer-events-none absolute right-2 top-2 z-10 flex gap-1">
                  <button
                    type="button"
                    onClick={() => {
                      viewerRef.current?.resetView();
                      if (mode === "prompt" && points.length > 0) setPoints([]);
                    }}
                    title={
                      mode === "prompt" && points.length > 0
                        ? "Reset view + clear prompt points"
                        : "Reset view (fit to screen)"
                    }
                    aria-label="Reset source view"
                    className="pointer-events-auto flex h-7 items-center gap-1 rounded-md border border-zinc-800/80 bg-zinc-950/80 px-2 font-mono text-[10.5px] text-zinc-300 backdrop-blur-sm transition-colors hover:border-emerald-600 hover:text-emerald-300"
                  >
                    ⟲ Reset
                  </button>
                </div>
                {mode === "matte" && paintMode && currentPlate && (
                  <MaskPainter
                    ref={painterRef}
                    plateUrl={plateUrl(frame.id)}
                    seedMaskUrl={painterSeedUrl || undefined}
                    brushSize={brushSize}
                    mode={brushKind}
                    containerWidth={sourceSize.w}
                    containerHeight={sourceSize.h}
                  />
                )}
              </div>
            )}
          />
        ) : (
          // Centered welcome / drop-zone — the project is empty. Hides the
          // tiny rail-tucked uploader behind a big affordance the first
          // time a user opens a fresh project, so they don't have to hunt.
          <section className="flex flex-1 items-center justify-center bg-zinc-950 p-8">
            <div className="flex max-w-md flex-col items-center gap-3 text-center">
              <h2 className="text-[18px] font-semibold text-zinc-100">
                Drop a sequence to begin
              </h2>
              <p className="text-[12.5px] leading-snug text-zinc-400">
                Drag a numbered frame range, a folder, or a video file. We&apos;ll auto-group
                them as a sequence and load the first frame.
              </p>
              <div className="w-full max-w-sm">
                <UploadDropZone
                  projectId={project.id}
                  projectFps={project.frame_rate}
                  onChanged={loadProject}
                />
              </div>
            </div>
          </section>
        )}

        {currentPlate ? (
          <div className="flex w-80 shrink-0 flex-col border-l border-zinc-800 bg-zinc-950/80">
            <ModeTabs
              plateId={currentPlate.id}
              projectId={project.id}
              defaultMode="matte"
              painterRef={painterRef}
            />
          </div>
        ) : (
          <aside className="flex w-80 shrink-0 items-center justify-center border-l border-zinc-800 bg-zinc-950/80 p-4 text-center text-[11px] leading-relaxed text-zinc-500">
            Pick a sequence to start matting.
          </aside>
        )}
      </div>
      )}

      <StatusBar
        cursor={cursor}
        plateWidth={plateDims?.w ?? null}
        plateHeight={plateDims?.h ?? null}
        gpuFreeGb={
          typeof health.data?.gpu?.vram_free_gb === "number" ? health.data.gpu.vram_free_gb : null
        }
        health={health.isError ? "down" : health.isLoading ? "checking" : "ok"}
      />
    </main>
  );
}
