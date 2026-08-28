"use client";

import Link from "next/link";
import { use, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";

import AutoCleanPlate from "@/components/AutoCleanPlate";
import JobProgress from "@/components/JobProgress";
import Section from "@/components/ui/Section";
import SliderInput from "@/components/ui/SliderInput";
import {
  applyBlueprint,
  apiBase,
  createCleanPlateJob,
  createPropagateJob,
  getApplyStatus,
  getJob,
  jobFileUrl,
  listPlateJobsBulk,
  listSequences,
  plateUrl,
  sequenceExportUrl,
  type ApplyStatus,
  type BlueprintStep,
  type CleanPlateResult,
  type JobInfo,
  type PlateMeta,
  type PropagateResult,
} from "@/lib/api";

type Op = "auto" | "search" | "matte_birefnet";
type MatteEngine = "pymatting" | "vitmatte";

const OPS: Array<{ id: Op; label: string }> = [
  { id: "auto", label: "SAM 2 Auto multi-ID" },
  { id: "search", label: "SAM 3 text Search" },
  { id: "matte_birefnet", label: "BiRefNet matte (trimap-free)" },
];

// Per-job kind → primary file shown in the result track.
const PRIMARY_FILE: Record<string, string> = {
  auto: "overlay.png",
  search: "overlay.png",
  matte: "alpha.png",
  prompt: "best.png",
};

interface PerPlateResult {
  jobId: string;
  kind: string;
}

export default function SequencePage({
  params,
}: {
  params: Promise<{ sequenceId: string }>;
}) {
  const { sequenceId } = use(params);
  const decodedId = decodeURIComponent(sequenceId);
  const [plates, setPlates] = useState<PlateMeta[]>([]);
  const [active, setActive] = useState(0);
  const [op, setOp] = useState<Op>("search");
  const [searchText, setSearchText] = useState("person");
  const [chainMatte, setChainMatte] = useState(false);
  const [chainEngine, setChainEngine] = useState<MatteEngine>("pymatting");
  const [chainEdge, setChainEdge] = useState(15);
  // Optional frame range — null/null = whole sequence. Bound to actual
  // frame_number values, not array indices, so they survive non-contiguous
  // sequences (e.g. shot.1001..shot.1099).
  const [rangeStart, setRangeStart] = useState<number | null>(null);
  const [rangeEnd, setRangeEnd] = useState<number | null>(null);
  const [applyId, setApplyId] = useState<string | null>(null);
  const [status, setStatus] = useState<ApplyStatus | null>(null);
  // Wall-clock when the apply was submitted — drives the rolling ETA.
  const [applyStartedAt, setApplyStartedAt] = useState<number | null>(null);
  // Tick a per-second clock for the ETA readout. React's strict purity rule
  // disallows Date.now() inside render, so we hold "now" in state and bump it
  // from a setInterval while an apply is in flight.
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  useEffect(() => {
    if (applyStartedAt === null || !status || status.pending + status.running === 0) return;
    const t = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(t);
  }, [applyStartedAt, status]);
  const pollRef = useRef<number | null>(null);
  // Scroll container for the bottom timeline strip — used to auto-scroll the
  // active frame into view when the slider / arrows / RESULT click moves it.
  // Without this, users with 200+ frame sequences scroll horizontally by hand.
  const stripRef = useRef<HTMLDivElement | null>(null);

  // plateId → latest succeeded job (used to render the result track + viewer overlay)
  const [perPlateResult, setPerPlateResult] = useState<Map<string, PerPlateResult>>(new Map());
  // Set of job kinds that have at least one succeeded job somewhere in this
  // sequence. Drives the Export panel's enable/disable state — "Soft matte"
  // unlocks once any matte job finished, "Hard matte" unlocks once any
  // segmentation job (search/auto/prompt/propagate/crowd) finished.
  const [sequenceKinds, setSequenceKinds] = useState<Set<string>>(new Set());
  // Propagate job state — distinct from apply because it's a single SAM 2 video
  // run producing per-frame masks under one job id, not N child jobs.
  const [propagateJobId, setPropagateJobId] = useState<string | null>(null);
  const [propagateBusy, setPropagateBusy] = useState(false);
  // Latest snapshot of the propagate job so we can render JobProgress against
  // it. Without this the user sees "Propagating…" with no motion for minutes
  // — long propagations look hung.
  const [propagateJob, setPropagateJob] = useState<JobInfo<PropagateResult> | null>(null);
  // Pinned keyframes for propagation. The active frame is always implicitly
  // included if it has a mask; pins are *additional* anchor frames. Multiple
  // keyframes is the key fix for identity drift through occlusions — give
  // SAM 2 anchors before AND after the obstruction so it doesn't latch onto
  // the wrong subject when the original briefly disappears.
  const [pinnedKeyframes, setPinnedKeyframes] = useState<Set<string>>(new Set());
  // Video tracker selection. sam2 (default) is faster and matches sam3 on
  // clean single-subject shots in our A/B testing; sam3 is the concept-
  // embedding tracker and the right choice for multi-instance / occlusion-
  // heavy content. See project_carve_sam3_video_ab in memory.
  const [propagateEngine, setPropagateEngine] = useState<"sam2" | "sam3">("sam2");
  // Refine-from-propagate state.
  const [refineEngine, setRefineEngine] = useState<"pymatting" | "vitmatte">("pymatting");
  const [refineEdge, setRefineEdge] = useState(15);
  const [refineBusy, setRefineBusy] = useState(false);
  // Clean plate (ProPainter) — remove the propagated subject across the
  // sequence and inpaint a temporally consistent background. Consumes the
  // current propagate job's per-frame masks as the source.
  const [cleanBusy, setCleanBusy] = useState(false);
  const [cleanJobId, setCleanJobId] = useState<string | null>(null);
  const [cleanJob, setCleanJob] = useState<JobInfo<CleanPlateResult> | null>(null);
  const [cleanDilation, setCleanDilation] = useState(4);
  const [cleanFp16, setCleanFp16] = useState(true);
  // Viewer mode: null means "auto" (default to result when one exists, else orig).
  // A non-null value is a user pick that overrides the default until they clear it.
  const [viewPick, setViewPick] = useState<"orig" | "result" | "comp" | null>(null);

  useEffect(() => {
    listSequences()
      .then(({ sequences }) => {
        const s = sequences.find((x) => x.id === decodedId);
        if (s) setPlates(s.plates);
        else toast.error(`Sequence ${decodedId} not found`);
      })
      .catch((e) => toast.error("Failed to load sequence", { description: e.message }));
  }, [decodedId]);

  const current = plates[active];

  // Scroll the active thumbnail into view whenever it changes — so dragging
  // the slider, hitting arrow keys, or clicking a RESULT cell at frame 200
  // doesn't leave the user staring at frames 1-16.
  useEffect(() => {
    const root = stripRef.current;
    if (!root) return;
    const sel = root.querySelector(`[data-frame="${active}"]`) as HTMLElement | null;
    if (!sel) return;
    const rRect = root.getBoundingClientRect();
    const sRect = sel.getBoundingClientRect();
    if (sRect.left < rRect.left || sRect.right > rRect.right) {
      sel.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "center" });
    }
  }, [active]);

  // Hydrate per-plate latest-result map from existing jobs on the server, so a
  // page reload still surfaces the user's last completed apply. One bulk API
  // call instead of N parallel listPlateJobs requests — backed by SQLite.
  useEffect(() => {
    if (plates.length === 0) return;
    let cancelled = false;
    (async () => {
      try {
        const { results } = await listPlateJobsBulk(plates.map((p) => p.id));
        if (cancelled) return;
        // Restore the most recent propagate job id so the Refine panel is
        // available after a page reload. Multi-plate jobs are indexed under
        // each member plate via the SQL index's job_plate_members table, so
        // they appear here for every plate they touched — pick the newest.
        let bestPropagateId: string | null = null;
        let bestPropagateFinished = -Infinity;
        for (const byKind of Object.values(results)) {
          const j = byKind.propagate;
          // listPlateJobsBulk already filters to status=succeeded server-side
          // so the only thing we still need to skip is the never-finished
          // case (defensive — the bulk shape carries finished_at).
          if (!j || j.finished_at == null) continue;
          if (j.finished_at > bestPropagateFinished) {
            bestPropagateFinished = j.finished_at;
            bestPropagateId = j.id;
          }
        }
        if (bestPropagateId) {
          setPropagateJobId((prev) => prev ?? bestPropagateId);
        }

        // Restore the most recent clean_plate job too, so the user who
        // navigated away mid-run (or just refreshed) sees the same preview
        // link land back. Same shape as propagate — pick the newest by
        // finished_at, defensive against the "never finished" case.
        let bestCleanId: string | null = null;
        let bestCleanFinished = -Infinity;
        for (const byKind of Object.values(results)) {
          // listPlateJobsBulk keys by job kind; clean_plate may be missing
          // on older sequences (job didn't exist before today).
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const j = (byKind as any).clean_plate;
          if (!j || j.finished_at == null) continue;
          if (j.finished_at > bestCleanFinished) {
            bestCleanFinished = j.finished_at;
            bestCleanId = j.id;
          }
        }
        if (bestCleanId) {
          setCleanJobId((prev) => prev ?? bestCleanId);
        }

        // Collect every kind seen across the sequence — drives the Export
        // panel's hard/soft toggle availability separately from per-plate
        // best-kind tracking.
        const seenKinds = new Set<string>();
        for (const byKind of Object.values(results)) {
          for (const [kind, j] of Object.entries(byKind)) {
            if (j.finished_at != null) seenKinds.add(kind);
          }
        }
        setSequenceKinds(seenKinds);

        setPerPlateResult((prev) => {
          const next = new Map(prev);
          for (const [plateId, byKind] of Object.entries(results)) {
            // Pick the kind whose latest succeeded job finished most recently —
            // that's the user's most recent work for this frame. Skip jobs
            // with no finished_at; without this filter, Object.entries
            // iteration order decides ties between null timestamps and the
            // resulting "best kind" is non-deterministic.
            let bestKind: string | null = null;
            let bestFinished = -Infinity;
            for (const [kind, j] of Object.entries(byKind)) {
              if (j.finished_at == null) continue;
              if (j.finished_at > bestFinished) {
                bestFinished = j.finished_at;
                bestKind = kind;
              }
            }
            if (bestKind) {
              next.set(plateId, { jobId: byKind[bestKind].id, kind: bestKind });
            }
          }
          return next;
        });
      } catch {
        /* best-effort — leave the strip empty */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [plates]);

  // Keep live-ish values reachable from the keyboard handler without
  // re-attaching the listener every time the active frame changes.
  const compEligibleRef = useRef(false);
  const currentResultUrlRef = useRef<string | null>(null);

  // Keyboard nav across the sequence + viewer toggle
  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      const t = ev.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA")) return;
      if (ev.key === "ArrowLeft") setActive((a) => Math.max(0, a - 1));
      else if (ev.key === "ArrowRight") setActive((a) => Math.min(plates.length - 1, a + 1));
      else if (ev.key === "Home") setActive(0);
      else if (ev.key === "End") setActive(plates.length - 1);
      else if (ev.key === " " || ev.key === "v" || ev.key === "V") {
        ev.preventDefault();
        // Cycle: orig → result → comp → orig. Skip comp when not eligible.
        setViewPick((s) => {
          const ce = compEligibleRef.current;
          const ru = currentResultUrlRef.current;
          const eff = s === "orig" ? "orig"
            : s === "result" ? "result"
            : s === "comp" && ce ? "comp"
            : ru ? "result"
            : "orig";
          if (eff === "orig") return "result";
          if (eff === "result") return ce ? "comp" : "orig";
          return "orig";
        });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [plates.length]);

  // Poll apply progress and pull child job ids into the per-plate map as they
  // succeed, so the result track lights up incrementally instead of waiting
  // until the whole batch finishes.
  useEffect(() => {
    if (!applyId) return;
    const tick = async () => {
      try {
        const s = await getApplyStatus(applyId);
        setStatus(s);
        setPerPlateResult((prev) => {
          const next = new Map(prev);
          s.plates.forEach((p, i) => {
            if (p.final === "succeeded") {
              // The chain's last step is the user-facing result. For a
              // search→matte chain this lands on the matte; for a single op
              // it's the op itself.
              const lastKind = p.chain_statuses.length >= 2 ? "matte" : op === "matte_birefnet" ? "matte" : op;
              next.set(p.plate_id, { jobId: s.final_job_ids[i], kind: lastKind });
            }
          });
          return next;
        });
        if (s.pending + s.running === 0) {
          if (pollRef.current) window.clearInterval(pollRef.current);
          pollRef.current = null;
        }
      } catch {
        /* retry */
      }
    };
    tick();
    pollRef.current = window.setInterval(tick, 1500);
    return () => {
      if (pollRef.current) window.clearInterval(pollRef.current);
    };
  }, [applyId, op]);

  const buildBlueprint = (): BlueprintStep[] | null => {
    if (op === "auto") return [{ op: "auto", params: { max_masks: 30 } }];
    if (op === "matte_birefnet") return [{ op: "matte", params: { engine: "birefnet" } }];
    if (op === "search") {
      if (!searchText.trim()) {
        toast.error("Search needs a text prompt");
        return null;
      }
      const steps: BlueprintStep[] = [
        { op: "search", params: { text: searchText.trim() } },
      ];
      if (chainMatte) {
        steps.push({
          op: "matte",
          params: { engine: chainEngine, edge_thickness: chainEdge },
          source_step: 0,
          source_index: 0,
        });
      }
      return steps;
    }
    return null;
  };

  // How many frames the current range covers — drives the run-button label.
  const framesInRange = useMemo(() => {
    if (rangeStart === null && rangeEnd === null) return plates.length;
    return plates.filter((p) => {
      if (p.frame_number === null) return false;
      if (rangeStart !== null && p.frame_number < rangeStart) return false;
      if (rangeEnd !== null && p.frame_number > rangeEnd) return false;
      return true;
    }).length;
  }, [plates, rangeStart, rangeEnd]);

  const onRun = async () => {
    if (plates.length === 0) return;
    const bp = buildBlueprint();
    if (!bp) return;
    try {
      const a = await applyBlueprint(decodedId, bp, {
        frame_start: rangeStart,
        frame_end: rangeEnd,
      });
      setApplyId(a.id);
      setStatus(null);
      setApplyStartedAt(Date.now());
      toast.success(`Applying to ${framesInRange} frame${framesInRange === 1 ? "" : "s"}`, {
        description: bp.map((s) => s.op).join(" → "),
      });
    } catch (e) {
      toast.error("Apply failed", { description: (e as Error).message });
    }
  };

  const sliderMin = useMemo(() => plates[0]?.frame_number ?? 0, [plates]);
  const sliderMax = useMemo(
    () => plates[plates.length - 1]?.frame_number ?? plates.length - 1,
    [plates],
  );

  // ─── Propagate: SAM 2 video predictor ─────────────────────────────────
  // Gather every plate that has a mask AND is either (a) the active frame or
  // (b) pinned as a keyframe, then submit them all as keyframes to SAM 2.
  // Multi-keyframe is the main lever for identity preservation: with anchors
  // before and after an occlusion, SAM 2 keeps locked on the right subject
  // instead of drifting onto a distractor.
  const onPropagateFromCurrent = async () => {
    if (!current) return;
    // Build the set of plate ids to use as keyframes — active (if it has a
    // mask) + pinned.
    const keyframePlateIds = new Set<string>(pinnedKeyframes);
    if (perPlateResult.has(current.id)) keyframePlateIds.add(current.id);
    if (keyframePlateIds.size === 0) {
      toast.error("No keyframes", {
        description: "Run/paint a mask on at least one frame, then propagate.",
      });
      return;
    }
    setPropagateBusy(true);
    try {
      const keyframes: Array<{ frame_index: number; mask_png_b64: string }> = [];
      // Walk plates in order so frame_index values line up with the array
      // we send as plate_ids below.
      for (let i = 0; i < plates.length; i++) {
        const p = plates[i];
        if (!keyframePlateIds.has(p.id)) continue;
        const seed = perPlateResult.get(p.id);
        if (!seed) continue;  // Pinned but mask was cleared — skip silently.
        const file = PRIMARY_FILE[seed.kind] ?? "alpha.png";
        const url = jobFileUrl(seed.jobId, file);
        const png = await fetch(url).then((r) => {
          if (!r.ok) throw new Error(`fetch keyframe ${i}: ${r.status}`);
          return r.blob();
        });
        const b64: string = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onloadend = () => {
            const s = String(reader.result || "");
            resolve(s.includes(",") ? s.split(",", 2)[1] : s);
          };
          reader.onerror = () => reject(new Error("base64 encode failed"));
          reader.readAsDataURL(png);
        });
        keyframes.push({ frame_index: i, mask_png_b64: b64 });
      }
      if (keyframes.length === 0) {
        throw new Error("none of the selected keyframes had a mask available");
      }
      const job = await createPropagateJob({
        plate_ids: plates.map((p) => p.id),
        keyframes,
        engine: propagateEngine,
      });
      setPropagateJobId(job.id);
      toast.success("Propagating mask", {
        description:
          keyframes.length === 1
            ? `Frame ${current.frame_number} → ${plates.length} frames`
            : `${keyframes.length} keyframes → ${plates.length} frames`,
      });
    } catch (e) {
      setPropagateBusy(false);
      toast.error("Propagate failed", { description: (e as Error).message });
    }
  };

  // Pin/unpin the active frame as an additional keyframe. The frame must
  // already have a mask — pinning without a mask is a no-op since there's
  // nothing for SAM 2 to anchor on.
  const onTogglePin = () => {
    if (!current) return;
    if (!perPlateResult.has(current.id)) {
      toast.error("No mask on this frame", {
        description: "Run a matte or paint one before pinning as a keyframe.",
      });
      return;
    }
    setPinnedKeyframes((prev) => {
      const next = new Set(prev);
      if (next.has(current.id)) next.delete(current.id);
      else next.add(current.id);
      return next;
    });
  };

  const onRefineFromPropagate = async () => {
    if (!propagateJobId) return;
    setRefineBusy(true);
    try {
      const { refineFromPropagate } = await import("@/lib/api");
      const info = await refineFromPropagate(
        decodedId,
        propagateJobId,
        refineEngine,
        refineEdge,
      );
      // Reuse the apply-status polling that's already wired up for blueprint
      // applies — same response shape, so setting applyId is enough.
      setApplyId(info.id);
      setStatus(null);
      setApplyStartedAt(Date.now());
      toast.success(`Refining ${info.plate_ids.length} frames`, {
        description: `${refineEngine === "pymatting" ? "Fast (pymatting)" : "Hero (ViTMatte)"} · edge ${refineEdge}px`,
      });
    } catch (e) {
      toast.error("Refine failed", { description: (e as Error).message });
    } finally {
      setRefineBusy(false);
    }
  };

  // Kick off a ProPainter clean-plate job using the current propagate job
  // as the per-frame mask source. Sets cleanJobId; the poll effect below
  // tracks progress and surfaces the preview MP4 when it lands.
  const onCleanPlate = async () => {
    if (!propagateJobId) return;
    setCleanBusy(true);
    setCleanJob(null);
    try {
      const info = await createCleanPlateJob({
        plate_ids: plates.map((p) => p.id),
        mask_job_id: propagateJobId,
        mask_dilation: cleanDilation,
        fp16: cleanFp16,
      });
      setCleanJobId(info.id);
      toast.success(`Clean plate queued · ${plates.length} frames`, {
        description: "ProPainter — removes propagated subject + inpaints bg.",
      });
    } catch (e) {
      toast.error("Clean plate failed", { description: (e as Error).message });
      setCleanBusy(false);
    }
  };

  // Poll the clean_plate job; flip cleanBusy off when it lands so the
  // preview MP4 link can render.
  useEffect(() => {
    if (!cleanJobId) return;
    let cancelled = false;
    let timer: number | null = null;
    const tick = async () => {
      try {
        const j = await getJob<CleanPlateResult>(cleanJobId);
        if (cancelled) return;
        setCleanJob(j);
        if (j.status === "succeeded" || j.status === "failed") {
          setCleanBusy(false);
          return;
        }
      } catch {
        // Transient — keep polling.
      }
      timer = window.setTimeout(tick, 1000);
    };
    tick();
    return () => {
      cancelled = true;
      if (timer) window.clearTimeout(timer);
    };
  }, [cleanJobId]);

  // Poll the propagate job; when it succeeds, plug each frame's output back
  // into perPlateResult so the timeline strip + viewer pick it up.
  useEffect(() => {
    if (!propagateJobId) return;
    let cancelled = false;
    let timer: number | null = null;
    const tick = async () => {
      try {
        // getJob threads the bearer token via authFetch + surfaces FastAPI's
        // detail string. Using raw fetch here would skip auth headers and
        // spin forever on 401 once CARVE_API_TOKEN is set in production.
        const j = await getJob<PropagateResult>(propagateJobId);
        if (cancelled) return;
        // Always store the latest snapshot so JobProgress has fresh
        // stage / progress fields to render.
        setPropagateJob(j);
        if (j.status === "succeeded" && j.result) {
          setPropagateBusy(false);
          setPerPlateResult((prev) => {
            const next = new Map(prev);
            for (const f of j.result!.files) {
              next.set(f.plate_id, { jobId: propagateJobId, kind: "propagate-file:" + f.file });
            }
            return next;
          });
          toast.success(`Propagated to ${j.result.n_frames} frames`);
          if (timer !== null) window.clearInterval(timer);
        } else if (j.status === "failed") {
          setPropagateBusy(false);
          toast.error("Propagate failed", { description: j.error ?? "see job logs" });
          if (timer !== null) window.clearInterval(timer);
        }
      } catch {
        /* retry */
      }
    };
    tick();
    timer = window.setInterval(tick, 1500);
    return () => {
      cancelled = true;
      if (timer !== null) window.clearInterval(timer);
    };
  }, [propagateJobId]);

  // Helper: URL of the result image for a given plate, or null.
  const resultUrlFor = useCallback(
    (plateId: string): string | null => {
      const r = perPlateResult.get(plateId);
      if (!r) return null;
      // Propagate stores the actual per-frame filename in the kind tag since
      // every frame in a single propagate job shares the same jobId but a
      // distinct file name.
      if (r.kind.startsWith("propagate-file:")) {
        return jobFileUrl(r.jobId, r.kind.slice("propagate-file:".length));
      }
      const file = PRIMARY_FILE[r.kind] ?? "overlay.png";
      return jobFileUrl(r.jobId, file);
    },
    [perPlateResult],
  );

  const currentResultUrl = current ? resultUrlFor(current.id) : null;
  const currentResultKind = current ? perPlateResult.get(current.id)?.kind ?? null : null;
  // Comp is only meaningful for matte results — search/auto/prompt produce
  // hard masks, so plate × hard-mask just gives a cutout that's no clearer
  // than the alpha view. Limit the toggle to where it earns its keep.
  // Comp earns its keep for any soft- or hard-mask result, including the
  // raw "propagate" output. Search/Auto produce overlay PNGs that aren't
  // usable as a CSS mask, so skip them.
  const compEligible =
    !!currentResultUrl &&
    (currentResultKind === "matte" ||
      (currentResultKind?.startsWith("propagate") ?? false));
  // Mirror into refs so the keyboard handler sees fresh values without
  // re-attaching its listener on every render. useEffect runs after paint,
  // which is fine — the handler reads the refs each keystroke, not at mount.
  useEffect(() => {
    compEligibleRef.current = compEligible;
    currentResultUrlRef.current = currentResultUrl;
  }, [compEligible, currentResultUrl]);
  // Auto-default to Result when one exists for this frame; user pick overrides.
  // Never show "result" when nothing is there.
  const effectiveView: "orig" | "result" | "comp" =
    viewPick === "comp" && compEligible ? "comp"
    : viewPick === "result" && currentResultUrl ? "result"
    : viewPick === "orig" ? "orig"
    : currentResultUrl ? "result"
    : "orig";

  if (plates.length === 0) {
    return (
      <main className="flex flex-1 items-center justify-center text-[12px] text-zinc-500">
        Loading sequence…
      </main>
    );
  }

  return (
    <main className="flex flex-1 flex-col">
      <header className="flex items-center justify-between border-b border-zinc-800 px-4 py-3">
        <nav className="flex items-center gap-2 text-[12px]" aria-label="breadcrumb">
          <Link href="/" className="text-sm font-semibold text-zinc-100 hover:text-emerald-400">
            Carve
          </Link>
          <span className="text-zinc-700">/</span>
          <Link href="/plates" className="rounded px-1.5 py-0.5 text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200">
            library
          </Link>
          <span className="text-zinc-700">/</span>
          <span className="text-[13px] font-medium text-zinc-100">{decodedId}</span>
          <span className="ml-2 text-[11px] text-zinc-500">
            {plates.length} frames · {sliderMin}–{sliderMax}
          </span>
        </nav>
      </header>

      <div className="grid flex-1 grid-cols-[1fr_320px] gap-0 overflow-hidden">
        <section className="flex flex-1 flex-col bg-zinc-950">
          {/* One-click clean-plate runner — always visible at the top so
              users never have to hunt for the 320 px sidebar panel. */}
          <AutoCleanPlate plates={plates} sequenceId={decodedId} />
          {/* Big viewer with orig ↔ result ↔ comp toggle */}
          <div className="relative flex flex-1 items-center justify-center overflow-hidden p-6">
            {current && (
              <>
                {effectiveView === "comp" && currentResultUrl ? (
                  // Comp preview: plate masked by alpha over a CSS checker.
                  // CSS mask-image with luminance mode treats the grayscale
                  // alpha.png as the mask source. No Pixi needed for a still.
                  <div
                    className="relative max-h-full max-w-full rounded border border-zinc-800 overflow-hidden"
                    style={{
                      backgroundImage:
                        "linear-gradient(45deg, #2a2a2a 25%, transparent 25%), linear-gradient(-45deg, #2a2a2a 25%, transparent 25%), linear-gradient(45deg, transparent 75%, #2a2a2a 75%), linear-gradient(-45deg, transparent 75%, #2a2a2a 75%)",
                      backgroundColor: "#444",
                      backgroundSize: "16px 16px",
                      backgroundPosition: "0 0, 0 8px, 8px -8px, -8px 0px",
                      display: "inline-block",
                    }}
                  >
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img
                      src={plateUrl(current.id)}
                      alt={current.filename}
                      crossOrigin="anonymous"
                      className="block max-h-full max-w-full object-contain"
                      style={{
                        WebkitMaskImage: `url(${currentResultUrl})`,
                        maskImage: `url(${currentResultUrl})`,
                        WebkitMaskSize: "100% 100%",
                        maskSize: "100% 100%",
                        WebkitMaskRepeat: "no-repeat",
                        maskRepeat: "no-repeat",
                        // alpha.png is grayscale → luminance maps white→opaque.
                        // TS's React CSS typings haven't caught up with the
                        // standard mask-mode property yet; cast through any.
                        ...({
                          WebkitMaskMode: "luminance",
                          maskMode: "luminance",
                        } as React.CSSProperties),
                      }}
                    />
                  </div>
                ) : (
                  /* eslint-disable-next-line @next/next/no-img-element */
                  <img
                    src={effectiveView === "result" && currentResultUrl ? currentResultUrl : plateUrl(current.id)}
                    alt={current.filename}
                    crossOrigin="anonymous"
                    className="max-h-full max-w-full rounded border border-zinc-800 object-contain"
                  />
                )}

                {/* Toggle pill — visible in all view modes so the user can
                    always switch out. Comp option only shows when there's a
                    soft-matte result for this frame (hard masks like search
                    have nothing to gain from the comp view). */}
                <div className="absolute bottom-4 left-1/2 flex -translate-x-1/2 items-center gap-1 rounded-full border border-zinc-700 bg-zinc-900/95 p-1 shadow-2xl shadow-black/50 backdrop-blur">
                  {(["orig", "result", "comp"] as const).map((side) => {
                    if (side === "comp" && !compEligible) return null;
                    const disabled = side === "result" && !currentResultUrl;
                    const activeSide = effectiveView === side;
                    const label =
                      side === "orig"
                        ? "Original"
                        : side === "comp"
                          ? "Comp"
                          : currentResultKind === "matte"
                            ? "Matte"
                            : currentResultKind === "search"
                              ? "Search"
                              : currentResultKind === "auto"
                                ? "Auto"
                                : "Result";
                    return (
                      <button
                        key={side}
                        onClick={() => !disabled && setViewPick(side)}
                        disabled={disabled}
                        className={`rounded-full px-3.5 py-1.5 text-[12px] font-semibold transition-all ${
                          activeSide
                            ? side === "result" || side === "comp"
                              ? "bg-emerald-500 text-emerald-950 shadow-inner shadow-emerald-900/30"
                              : "bg-zinc-100 text-zinc-900 shadow-inner shadow-black/20"
                            : disabled
                              ? "cursor-not-allowed text-zinc-700"
                              : "text-zinc-300 hover:bg-zinc-800 hover:text-zinc-50"
                        }`}
                      >
                        {label}
                      </button>
                    );
                  })}
                  <span className="ml-0.5 mr-1.5 font-mono text-[10px] uppercase tracking-wider text-zinc-500">
                    space
                  </span>
                </div>
              </>
            )}
          </div>

          {/* Two-track timeline: originals on top, results below, columns aligned */}
          <div className="border-t border-zinc-800 bg-zinc-950/80 p-3">
            <div className="flex items-center gap-3">
              <button
                onClick={() => setActive((a) => Math.max(0, a - 1))}
                className="rounded border border-zinc-800 px-2 py-1 text-[11px] text-zinc-300 hover:bg-zinc-900"
                aria-label="previous frame"
              >
                ◂
              </button>
              <input
                type="range"
                min={0}
                max={plates.length - 1}
                value={active}
                onChange={(e) => setActive(Number(e.target.value))}
                className="flex-1 accent-emerald-500"
              />
              <button
                onClick={() => setActive((a) => Math.min(plates.length - 1, a + 1))}
                className="rounded border border-zinc-800 px-2 py-1 text-[11px] text-zinc-300 hover:bg-zinc-900"
                aria-label="next frame"
              >
                ▸
              </button>
              <span className="w-28 text-right font-mono text-[11px] tabular-nums text-zinc-400">
                frame {current?.frame_number} · {active + 1}/{plates.length}
              </span>
              <Link
                href={`/p/${current?.id}`}
                className="rounded border border-emerald-700/60 bg-emerald-900/30 px-2 py-1 text-[11px] font-medium text-emerald-200 hover:bg-emerald-900/50"
              >
                Open in editor →
              </Link>
            </div>

            {/* WebKit/Chromium custom scrollbar — Tailwind doesn't theme
                this; inline <style> reaches Brave + Chrome + Safari. */}
            <style>{`
              .carve-timeline-strip::-webkit-scrollbar {
                height: 10px;
              }
              .carve-timeline-strip::-webkit-scrollbar-track {
                background: rgb(24,24,27);
                border-radius: 999px;
                margin: 0 4px;
              }
              .carve-timeline-strip::-webkit-scrollbar-thumb {
                background: linear-gradient(90deg, rgb(82,82,91), rgb(113,113,122));
                border-radius: 999px;
                border: 2px solid rgb(24,24,27);
                min-width: 40px;
              }
              .carve-timeline-strip::-webkit-scrollbar-thumb:hover {
                background: linear-gradient(90deg, rgb(113,113,122), rgb(161,161,170));
              }
            `}</style>
            <div
              ref={stripRef}
              className="carve-timeline-strip mt-2 flex flex-col gap-1 overflow-x-scroll pb-1"
              style={{
                scrollbarWidth: "thin",
                scrollbarColor: "rgb(113,113,122) rgb(24,24,27)",
              }}
            >
              {/* Track 1: originals */}
              <div className="flex items-center gap-[3px]">
                <span className="w-12 shrink-0 text-right font-mono text-[9px] uppercase tracking-wider text-zinc-600">
                  Plate
                </span>
                {plates.map((p, i) => (
                  <button
                    key={`o-${p.id}`}
                    data-frame={i}
                    onClick={() => setActive(i)}
                    className={`relative h-12 w-20 shrink-0 overflow-hidden rounded border transition-all ${
                      i === active
                        ? "border-emerald-400 ring-1 ring-emerald-400/40"
                        : "border-zinc-800 hover:border-zinc-600"
                    }`}
                    title={`${p.filename} (frame ${p.frame_number})`}
                  >
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img
                      src={plateUrl(p.id)}
                      alt={p.filename}
                      crossOrigin="anonymous"
                      className="h-full w-full object-cover"
                    />
                    <span className="absolute bottom-0 left-0 right-0 truncate bg-black/60 px-1 font-mono text-[8.5px] text-zinc-200">
                      {p.frame_number}
                    </span>
                  </button>
                ))}
              </div>

              {/* Track 2: results, aligned 1:1 with the originals above */}
              <div className="flex items-center gap-[3px]">
                <span className="w-12 shrink-0 text-right font-mono text-[9px] uppercase tracking-wider text-emerald-600/80">
                  Result
                </span>
                {plates.map((p, i) => {
                  const url = resultUrlFor(p.id);
                  const pinned = pinnedKeyframes.has(p.id);
                  return (
                    <button
                      key={`r-${p.id}`}
                      onClick={() => {
                        setActive(i);
                        if (url) setViewPick("result");
                      }}
                      className={`relative h-12 w-20 shrink-0 overflow-hidden rounded border transition-all ${
                        i === active
                          ? "border-emerald-400 ring-1 ring-emerald-400/40"
                          : pinned
                            ? "border-amber-500/70 ring-1 ring-amber-500/30"
                            : url
                              ? "border-zinc-800 hover:border-zinc-600"
                              : "border-zinc-900 bg-zinc-900/40"
                      }`}
                      title={
                        pinned
                          ? `frame ${p.frame_number} · pinned keyframe`
                          : url
                            ? `frame ${p.frame_number} · result`
                            : `frame ${p.frame_number} · no result yet`
                      }
                    >
                      {url ? (
                        /* eslint-disable-next-line @next/next/no-img-element */
                        <img
                          src={url}
                          alt={`result ${p.frame_number}`}
                          crossOrigin="anonymous"
                          className="h-full w-full bg-zinc-950 object-contain"
                        />
                      ) : (
                        <span className="flex h-full w-full items-center justify-center text-[9px] text-zinc-700">
                          —
                        </span>
                      )}
                      {pinned && (
                        <span
                          className="absolute right-0.5 top-0.5 rounded-sm bg-amber-500/95 px-1 text-[9px] font-bold leading-tight text-zinc-950"
                          aria-label="pinned keyframe"
                        >
                          KF
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
        </section>

        <aside
          className="overflow-y-auto border-l border-zinc-800 bg-zinc-950/80 p-4"
          style={{ scrollbarGutter: "stable" }}
        >
          <Section title="Run on all frames">
            <div className="flex flex-col gap-1.5">
              {OPS.map((o) => (
                <button
                  key={o.id}
                  onClick={() => setOp(o.id)}
                  className={`rounded-md border px-2.5 py-1.5 text-left text-[11.5px] transition-all ${
                    op === o.id
                      ? "border-emerald-500/60 bg-emerald-950/30 text-emerald-100"
                      : "border-zinc-800 bg-zinc-900/40 text-zinc-300 hover:border-zinc-600"
                  }`}
                >
                  {o.label}
                </button>
              ))}
            </div>

            {op === "search" && (
              <>
                <input
                  type="text"
                  value={searchText}
                  onChange={(e) => setSearchText(e.target.value)}
                  placeholder='text prompt — e.g. "person"'
                  className="rounded-md border border-zinc-800 bg-zinc-950 px-2 py-1.5 text-[12px] text-zinc-100 placeholder:text-zinc-600 focus:border-emerald-600 focus:outline-none"
                />

                <label className="flex items-center gap-2 rounded-md border border-zinc-800 bg-zinc-900/40 px-2 py-1.5 text-[11.5px] text-zinc-300">
                  <input
                    type="checkbox"
                    checked={chainMatte}
                    onChange={(e) => setChainMatte(e.target.checked)}
                    className="h-3.5 w-3.5 accent-emerald-500"
                  />
                  Also matte each result
                </label>

                {chainMatte && (
                  <div className="flex flex-col gap-2 rounded-md border border-emerald-700/30 bg-emerald-950/10 p-2">
                    <div className="flex rounded-md border border-zinc-800 bg-zinc-900/60 p-0.5">
                      {(["pymatting", "vitmatte"] as MatteEngine[]).map((e) => (
                        <button
                          key={e}
                          onClick={() => setChainEngine(e)}
                          className={`flex-1 rounded px-2 py-1 text-[11px] font-medium transition-all ${
                            chainEngine === e
                              ? "bg-zinc-800 text-zinc-100"
                              : "text-zinc-500 hover:text-zinc-200"
                          }`}
                        >
                          {e === "pymatting" ? "Fast" : "Hero"}
                        </button>
                      ))}
                    </div>
                    <SliderInput
                      label="Edge thickness"
                      value={chainEdge}
                      min={1}
                      max={80}
                      unit="px"
                      onChange={setChainEdge}
                    />
                    <p className="text-[10px] leading-snug text-zinc-500">
                      Each frame: SAM 3 finds the subject → trimap derived from the top-scoring
                      instance → matte refined with{" "}
                      <span className="font-medium text-zinc-300">
                        {chainEngine === "pymatting" ? "pymatting (MIT)" : "ViTMatte"}
                      </span>
                      .
                    </p>
                  </div>
                )}
              </>
            )}

            {/* Frame-range gate. Off by default; toggling on lets the artist
                clamp the apply to a contiguous window without re-uploading. */}
            <div className="rounded-md border border-zinc-800 bg-zinc-900/40 p-2 text-[11.5px]">
              <label className="flex items-center justify-between text-zinc-300">
                <span className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={rangeStart !== null || rangeEnd !== null}
                    onChange={(e) => {
                      if (e.target.checked) {
                        setRangeStart(sliderMin);
                        setRangeEnd(sliderMax);
                      } else {
                        setRangeStart(null);
                        setRangeEnd(null);
                      }
                    }}
                    className="h-3.5 w-3.5 accent-emerald-500"
                  />
                  Limit to frame range
                </span>
                <span className="font-mono text-[10px] text-zinc-500">
                  {rangeStart === null && rangeEnd === null
                    ? `all ${plates.length}`
                    : `${framesInRange} / ${plates.length}`}
                </span>
              </label>
              {(rangeStart !== null || rangeEnd !== null) && (
                <div className="mt-2 grid grid-cols-2 gap-2">
                  <label className="flex flex-col gap-1">
                    <span className="text-[10px] uppercase tracking-wider text-zinc-500">
                      start
                    </span>
                    <input
                      type="number"
                      min={sliderMin}
                      max={(rangeEnd ?? sliderMax)}
                      value={rangeStart ?? sliderMin}
                      onChange={(e) => {
                        // Clamp to [sliderMin, end] and ignore empty input —
                        // Number("") is 0 which silently breaks the apply
                        // when sliderMin is, say, 1001.
                        if (e.target.value === "") return;
                        const v = Number(e.target.value);
                        if (Number.isNaN(v)) return;
                        const clamped = Math.max(sliderMin, Math.min(rangeEnd ?? sliderMax, v));
                        setRangeStart(clamped);
                      }}
                      className="rounded border border-zinc-800 bg-zinc-950 px-1.5 py-1 text-[12px] text-zinc-100 focus:border-emerald-600 focus:outline-none"
                    />
                  </label>
                  <label className="flex flex-col gap-1">
                    <span className="text-[10px] uppercase tracking-wider text-zinc-500">
                      end
                    </span>
                    <input
                      type="number"
                      min={(rangeStart ?? sliderMin)}
                      max={sliderMax}
                      value={rangeEnd ?? sliderMax}
                      onChange={(e) => {
                        if (e.target.value === "") return;
                        const v = Number(e.target.value);
                        if (Number.isNaN(v)) return;
                        const clamped = Math.min(sliderMax, Math.max(rangeStart ?? sliderMin, v));
                        setRangeEnd(clamped);
                      }}
                      className="rounded border border-zinc-800 bg-zinc-950 px-1.5 py-1 text-[12px] text-zinc-100 focus:border-emerald-600 focus:outline-none"
                    />
                  </label>
                </div>
              )}
            </div>

            <button
              onClick={onRun}
              disabled={Boolean(status && status.pending + status.running > 0) || framesInRange === 0}
              className="rounded-md bg-gradient-to-b from-emerald-400 to-emerald-500 px-3 py-2 text-[12.5px] font-semibold text-emerald-950 transition-all hover:from-emerald-300 hover:to-emerald-400 active:scale-[0.98] disabled:cursor-not-allowed disabled:from-zinc-700 disabled:to-zinc-800 disabled:text-zinc-500"
            >
              Run on {framesInRange} frame{framesInRange === 1 ? "" : "s"}
            </button>
            <p className="text-[10.5px] leading-snug text-zinc-500">
              Each frame runs as its own job on the GPU. Use{" "}
              <span className="font-mono text-zinc-400">←</span> /{" "}
              <span className="font-mono text-zinc-400">→</span> to scrub,{" "}
              <span className="font-mono text-zinc-400">space</span> to flip orig ↔ result.
            </p>
          </Section>

          {status && (() => {
            const done = status.succeeded + status.failed;
            const inFlight = status.pending + status.running;
            // Rolling ETA: time elapsed divided by frames completed, scaled
            // by frames remaining. Falls back to "—" before the first frame
            // finishes (we don't know per-frame cost yet).
            const elapsed = applyStartedAt
              ? (nowMs - applyStartedAt) / 1000
              : 0;
            const perFrame = done > 0 ? elapsed / done : 0;
            const remaining = inFlight > 0 && perFrame > 0
              ? Math.round(inFlight * perFrame)
              : null;
            const fmt = (s: number) => {
              if (s < 60) return `${s}s`;
              const m = Math.floor(s / 60);
              const r = s % 60;
              return r ? `${m}m ${r}s` : `${m}m`;
            };
            return (
              <div className="mt-4">
                <Section title="Progress">
                  <div className="rounded-md border border-zinc-800 bg-zinc-900/40 p-2 text-[11.5px]">
                    <div className="flex justify-between text-zinc-300">
                      <span>{done} / {status.total} done</span>
                      <span className="text-zinc-500">
                        {status.n_steps === 1 ? "1 step" : `${status.n_steps} steps`}
                      </span>
                    </div>
                    <div className="mt-1.5 h-1 overflow-hidden rounded-full bg-zinc-800">
                      <div
                        className="h-full bg-emerald-500 transition-[width]"
                        style={{
                          width: `${Math.round((done / status.total) * 100)}%`,
                        }}
                      />
                    </div>
                    <div className="mt-1.5 flex gap-3 font-mono text-[10px] text-zinc-500">
                      <span className="text-emerald-400">✓ {status.succeeded}</span>
                      <span className="text-amber-400">⟳ {status.running}</span>
                      <span className="text-zinc-400">… {status.pending}</span>
                      {status.failed > 0 && <span className="text-red-400">✗ {status.failed}</span>}
                    </div>
                    {inFlight > 0 && (
                      <div className="mt-1 flex justify-between text-[10px] text-zinc-500">
                        <span>
                          {perFrame > 0 ? `~${perFrame.toFixed(1)}s / frame` : "estimating…"}
                        </span>
                        <span className="font-mono">
                          {remaining !== null ? `ETA ${fmt(remaining)}` : ""}
                          {elapsed > 0 && remaining === null && `${fmt(Math.round(elapsed))} elapsed`}
                        </span>
                      </div>
                    )}
                  </div>
                  <p className="mt-2 text-[10.5px] leading-snug text-zinc-500">
                    Click any cell in the Result track to jump to that frame.
                  </p>
                </Section>
              </div>
            );
          })()}

          {/* Propagate — SAM 2 video predictor. Always render so the feature
              is discoverable; when the active frame has no result yet, the
              button is disabled with a hint explaining the precondition. */}
          {current && (() => {
            const hasSeed = perPlateResult.has(current.id);
            const isPinned = pinnedKeyframes.has(current.id);
            // Effective keyframe count = pinned set ∪ {active, if it has a mask}.
            const effectiveKeyframeCount =
              pinnedKeyframes.size + (hasSeed && !isPinned ? 1 : 0);
            const canPropagate = effectiveKeyframeCount > 0;
            const disabled = !canPropagate || propagateBusy;
            // SAM 2 video propagation scales with frame count + plate size.
            // Rough budget: ~1 s of GPU work per frame after warm-up, plus a
            // ~30 s cold load. Tune empirically.
            const propagateExpected = 30 + plates.length * 1.5;
            return (
              <div className="mt-4">
                <Section title="Propagate to sequence">
                  <div className="mb-1.5 flex rounded-md border border-zinc-800 bg-zinc-900/60 p-0.5">
                    {(["sam2", "sam3"] as const).map((e) => (
                      <button
                        key={e}
                        onClick={() => setPropagateEngine(e)}
                        disabled={propagateBusy}
                        className={`flex-1 rounded px-2 py-1 text-[10.5px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                          propagateEngine === e
                            ? "bg-emerald-700/40 text-emerald-100"
                            : "text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200"
                        }`}
                        title={
                          e === "sam2"
                            ? "SAM 2 video predictor — fast, memory-bank based. Best for clean single-subject shots."
                            : "SAM 3 tracker — concept-embedding based. Use for multi-person scenes or occlusion-heavy shots."
                        }
                      >
                        {e === "sam2" ? "SAM 2 (fast)" : "SAM 3 (robust)"}
                      </button>
                    ))}
                  </div>
                  <div className="flex items-center gap-1.5">
                    <button
                      onClick={onTogglePin}
                      disabled={!hasSeed}
                      className={`w-[110px] shrink-0 rounded-md border px-2 py-1.5 text-center text-[11px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
                        isPinned
                          ? "border-amber-500/70 bg-amber-900/30 text-amber-200 hover:bg-amber-900/50"
                          : "border-zinc-700 bg-zinc-900/40 text-zinc-300 hover:border-zinc-500 hover:bg-zinc-900"
                      }`}
                      title={
                        hasSeed
                          ? isPinned
                            ? "Unpin this frame as a keyframe"
                            : "Pin this frame as an additional keyframe for SAM 2"
                          : "Needs a mask before pinning"
                      }
                    >
                      {isPinned ? "📌 Pinned" : "Pin keyframe"}
                    </button>
                    {pinnedKeyframes.size > 0 && (
                      <span className="text-[10px] text-zinc-500">
                        {pinnedKeyframes.size} pinned ·{" "}
                        <button
                          onClick={() => setPinnedKeyframes(new Set())}
                          className="text-zinc-400 underline-offset-2 hover:text-zinc-200 hover:underline"
                        >
                          clear
                        </button>
                      </span>
                    )}
                  </div>
                  <button
                    onClick={onPropagateFromCurrent}
                    disabled={disabled}
                    className="mt-1.5 w-full rounded-md border border-emerald-700/60 bg-emerald-900/30 px-2 py-2 text-[12px] font-medium text-emerald-200 transition-colors hover:border-emerald-500 hover:bg-emerald-900/50 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {propagateBusy
                      ? "Propagating…"
                      : !canPropagate
                        ? `Needs a mask on frame ${current.frame_number} first`
                        : effectiveKeyframeCount === 1
                          ? `Propagate frame ${current.frame_number} → ${plates.length} frames`
                          : `Propagate ${effectiveKeyframeCount} keyframes → ${plates.length} frames`}
                  </button>
                  {propagateBusy && propagateJob && (
                    <JobProgress
                      job={propagateJob}
                      expectedSeconds={propagateExpected}
                      warmupLabel={
                        propagateEngine === "sam3"
                          ? "Loading SAM 3 video tracker · ~45 s on cold GPU"
                          : "Loading SAM 2 video predictor · ~30 s on cold GPU"
                      }
                    />
                  )}
                  <p className="text-[10.5px] leading-snug text-zinc-500">
                    {canPropagate
                      ? effectiveKeyframeCount === 1
                        ? "Tip: if the subject is occluded mid-sequence, pin a clean frame after the occlusion too — SAM 2 stays locked on the right person across the gap."
                        : "SAM 2 anchors on each keyframe, so identity stays locked even when the subject is briefly occluded."
                      : "Run Auto / Prompt / Search / Matte on this frame, or apply on the whole sequence, then come back here."}
                  </p>
                </Section>
              </div>
            );
          })()}

          {/* Refine — once a propagate job is done, fan a soft-matte engine
              (pymatting / ViTMatte) across every propagated frame using its
              mask as the source. Gives compositors the trimap + comp +
              alpha views they want on a sequence — same engines they use
              per-plate, just batched. */}
          {propagateJobId && !propagateBusy && (
            <div className="mt-4">
              <Section title="Refine propagated mattes">
                <div className="flex flex-col gap-1.5">
                  <div className="flex rounded-md border border-zinc-800 bg-zinc-900/60 p-0.5">
                    {(["pymatting", "vitmatte"] as const).map((e) => (
                      <button
                        key={e}
                        onClick={() => setRefineEngine(e)}
                        className={`flex-1 rounded px-2 py-1 text-[11px] font-medium transition-all ${
                          refineEngine === e
                            ? "bg-zinc-800 text-zinc-100"
                            : "text-zinc-500 hover:text-zinc-200"
                        }`}
                      >
                        {e === "pymatting" ? "Fast (pymatting)" : "Hero (ViTMatte)"}
                      </button>
                    ))}
                  </div>
                  <SliderInput
                    label="Edge thickness"
                    value={refineEdge}
                    min={1}
                    max={80}
                    unit="px"
                    onChange={setRefineEdge}
                  />
                  <button
                    onClick={onRefineFromPropagate}
                    disabled={refineBusy}
                    className="w-full rounded-md bg-gradient-to-b from-emerald-400 to-emerald-500 px-2 py-2 text-[12px] font-semibold text-emerald-950 transition-all hover:from-emerald-300 hover:to-emerald-400 active:scale-[0.98] disabled:cursor-not-allowed disabled:from-zinc-700 disabled:to-zinc-800 disabled:text-zinc-500"
                  >
                    {refineBusy
                      ? "Refining…"
                      : `Refine ${plates.length} frames with ${
                          refineEngine === "pymatting" ? "Fast" : "Hero"
                        }`}
                  </button>
                  <p className="text-[10px] leading-snug text-zinc-500">
                    Each propagated mask becomes a trimap source for the soft
                    matter. Per-frame results land back in this sequence, with
                    Alpha / Trimap / SAM / Comp views available in the editor.
                  </p>
                </div>
              </Section>
            </div>
          )}

          {/* Clean plate (ProPainter) — once a propagate job is done, remove
              the propagated subject across every frame and inpaint a
              temporally consistent background. Produces per-frame PNGs +
              a preview MP4 for quick visual QA. */}
          {propagateJobId && !propagateBusy && (
            <div className="mt-4">
              <Section title="Clean plate (remove subject)">
                <div className="flex flex-col gap-1.5">
                  <SliderInput
                    label="Mask dilation"
                    value={cleanDilation}
                    min={0}
                    max={32}
                    unit="px"
                    onChange={setCleanDilation}
                  />
                  <label className="flex items-center gap-2 text-[11px] text-zinc-400">
                    <input
                      type="checkbox"
                      checked={cleanFp16}
                      onChange={(e) => setCleanFp16(e.target.checked)}
                      className="h-3 w-3 cursor-pointer accent-emerald-500"
                    />
                    fp16 (~2× faster, no visible quality loss)
                  </label>
                  <button
                    onClick={onCleanPlate}
                    disabled={cleanBusy}
                    className="w-full rounded-md bg-gradient-to-b from-amber-400 to-amber-500 px-2 py-2 text-[12px] font-semibold text-amber-950 transition-all hover:from-amber-300 hover:to-amber-400 active:scale-[0.98] disabled:cursor-not-allowed disabled:from-zinc-700 disabled:to-zinc-800 disabled:text-zinc-500"
                  >
                    {cleanBusy
                      ? cleanJob?.progress_stage
                        ? `${cleanJob.progress_stage}… ${Math.round((cleanJob.progress ?? 0) * 100)}%`
                        : "Submitting…"
                      : `Remove subject from ${plates.length} frames`}
                  </button>
                  {cleanJob && cleanJob.status === "succeeded" && cleanJob.result && (
                    <div className="flex flex-col gap-1.5">
                      <button
                        onClick={async () => {
                          // Cross-origin <a download> is silently dropped
                          // by Chrome — fetch the blob ourselves.
                          try {
                            const url = jobFileUrl(cleanJob.id, cleanJob.result!.preview);
                            const filename = `clean_plate_${cleanJob.id.slice(0, 8)}.mp4`;
                            const res = await fetch(url, { mode: "cors" });
                            if (!res.ok) throw new Error(`HTTP ${res.status}`);
                            const blob = await res.blob();
                            const blobUrl = URL.createObjectURL(blob);
                            const a = document.createElement("a");
                            a.href = blobUrl;
                            a.download = filename;
                            a.style.display = "none";
                            document.body.appendChild(a);
                            a.click();
                            document.body.removeChild(a);
                            setTimeout(() => URL.revokeObjectURL(blobUrl), 60_000);
                            toast.success(`Downloading ${filename}`);
                          } catch (e) {
                            const msg = e instanceof Error ? e.message : String(e);
                            toast.error("Download failed", { description: msg });
                          }
                        }}
                        className="flex items-center justify-center gap-1 rounded-md bg-emerald-600 px-2 py-1.5 text-[11.5px] font-semibold text-emerald-50 transition-colors hover:bg-emerald-500"
                      >
                        ↓ Download MP4 ({cleanJob.result.n_frames} frames)
                      </button>
                      <a
                        href={jobFileUrl(cleanJob.id, cleanJob.result.preview)}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="rounded-md border border-emerald-700/40 bg-emerald-900/20 px-2 py-1 text-center text-[10.5px] font-medium text-emerald-200 transition-colors hover:bg-emerald-900/40"
                      >
                        Preview in new tab
                      </a>
                    </div>
                  )}
                  {cleanJob && cleanJob.status === "failed" && (
                    <p className="text-[10px] leading-snug text-red-400">
                      Failed: {cleanJob.error ?? "unknown error"}
                    </p>
                  )}
                  <p className="text-[10px] leading-snug text-zinc-500">
                    ProPainter — RAFT optical flow + recurrent flow completion
                    + transformer inpainter. Best on short clips with gentle
                    camera motion; large masks / fast pans may show blur.
                  </p>
                </div>
              </Section>
            </div>
          )}

          {/* Export — surfaces hard + soft matte downloads. Each row is
              only clickable if the underlying job kind has produced at
              least one succeeded result somewhere in this sequence. Every
              zip includes a 24fps overlay-preview MP4 + MANIFEST.json. */}
          {perPlateResult.size > 0 && (
            <div className="mt-4">
              <Section title="Export sequence">
                {(() => {
                  const hasSoft = sequenceKinds.has("matte");
                  const HARD_KINDS = ["search", "auto", "prompt", "propagate", "crowd"] as const;
                  const hasHard = HARD_KINDS.some((k) => sequenceKinds.has(k));
                  return (
                    <div className="flex flex-col gap-3">
                      {/* Hard mattes — binary segmentation masks (union of
                          per-instance layers across the latest segmentation
                          job per frame). Gated on any seg job existing. */}
                      <div className="flex flex-col gap-1.5">
                        <div className="text-[11px] uppercase tracking-wider text-zinc-500">
                          Hard matte
                          <span className="ml-2 text-[10px] normal-case tracking-normal text-zinc-600">
                            {hasHard ? "(binary union of instance masks)" : "(run search / auto / prompt first)"}
                          </span>
                        </div>
                        <ExportRow
                          enabled={hasHard}
                          href={sequenceExportUrl(decodedId, "hard_matte", "exr")}
                          label="Hard matte · EXR sequence"
                          fileHint={`${decodedId}.####.exr`}
                          disabledHint="Run a segmentation job (search / auto / prompt / crowd) to enable"
                        />
                        <ExportRow
                          enabled={hasHard}
                          href={sequenceExportUrl(decodedId, "hard_matte", "png")}
                          label="Hard matte · PNG sequence"
                          fileHint={`${decodedId}.####.png`}
                          disabledHint="Run a segmentation job (search / auto / prompt / crowd) to enable"
                        />
                      </div>

                      {/* Soft mattes — alpha from a matte job. Gated on any
                          matte job existing in the sequence. */}
                      <div className="flex flex-col gap-1.5">
                        <div className="text-[11px] uppercase tracking-wider text-zinc-500">
                          Soft matte
                          <span className="ml-2 text-[10px] normal-case tracking-normal text-zinc-600">
                            {hasSoft ? "(alpha from matte job)" : "(run Matte first)"}
                          </span>
                        </div>
                        <ExportRow
                          enabled={hasSoft}
                          href={sequenceExportUrl(decodedId, "matte", "exr")}
                          label="Soft matte · EXR sequence"
                          fileHint={`${decodedId}.####.exr`}
                          disabledHint="Run Matte on this sequence to enable"
                        />
                        <ExportRow
                          enabled={hasSoft}
                          href={sequenceExportUrl(decodedId, "matte", "png")}
                          label="Soft matte · PNG sequence"
                          fileHint={`${decodedId}.####.png`}
                          disabledHint="Run Matte on this sequence to enable"
                        />
                      </div>

                      <p className="text-[10px] leading-snug text-zinc-500">
                        Each zip includes the frame sequence + a 24fps overlay
                        preview MP4 + MANIFEST.json. Padded frame names match
                        Nuke / Resolve / AE conventions; frames without a
                        successful job are skipped and logged in the manifest.
                      </p>
                    </div>
                  );
                })()}
              </Section>
            </div>
          )}
        </aside>
      </div>
    </main>
  );
}

/** One row in the Export panel. Renders as an anchor when enabled, or as a
 *  disabled-looking div with a tooltip when the underlying job hasn't run. */
function ExportRow({
  enabled,
  href,
  label,
  fileHint,
  disabledHint,
}: {
  enabled: boolean;
  href: string;
  label: string;
  fileHint: string;
  disabledHint: string;
}) {
  const baseClass =
    "flex h-9 items-center justify-between rounded-md border px-3 text-[12px] transition-colors";
  if (!enabled) {
    return (
      <div
        title={disabledHint}
        aria-disabled="true"
        className={`${baseClass} cursor-not-allowed border-zinc-900 bg-zinc-950 text-zinc-600`}
      >
        <span>{label}</span>
        <span className="font-mono text-[10px] text-zinc-700">{fileHint}</span>
      </div>
    );
  }
  return (
    <a
      href={href}
      download
      className={`${baseClass} border-zinc-800 bg-zinc-900 text-zinc-200 hover:border-zinc-600 hover:bg-zinc-800`}
    >
      <span>{label}</span>
      <span className="font-mono text-[10px] text-zinc-500">{fileHint}</span>
    </a>
  );
}
