"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";

import {
  createCleanPlateJob,
  createPropagateJob,
  getJob,
  listSequences,
  type CleanPlateResult,
  type JobInfo,
  type PropagateResult,
  type SequenceMeta,
} from "@/lib/api";
import JobProgress from "@/components/JobProgress";
import { useCarveStore } from "@/lib/store";

interface Props {
  plateId: string;
  /** URL of the mask that becomes the SAM 2 keyframe. Can be an http(s) URL
   *  (Auto layer, Prompt candidate, Search instance) OR a data:image/png;
   *  base64,... URL (Search union — composited client-side). Both work via
   *  fetch(). null disables the button. */
  sourceMaskUrl: string | null;
  /** Scopes listSequences so cross-project sequence stems don't bleed into
   *  the propagate plate_ids list. */
  projectId?: string | null;
  /** Human-readable noun for the source ("candidate", "layer", "instance",
   *  "union"). Drives the description copy + disabled tooltip so users
   *  understand what's being used as the keyframe. */
  sourceNoun?: string;
  /** Optional override for the "no source" tooltip — panels know better
   *  than we do what the user needs to do to get a mask. */
  missingSourceHint?: string;
}

type Phase =
  | { kind: "idle" }
  | { kind: "encoding" }
  | { kind: "propagating"; jobId: string }
  | { kind: "inpainting"; propId: string; cleanId: string }
  | { kind: "done"; jobId: string };

/**
 * Track-only sequence runner. Used by every panel that produces a binary
 * mask on the current frame (Auto, Prompt, Search) so the same SAM 2 video
 * propagation flow is one click away regardless of how the mask was made.
 *
 * The paper's framing: a mask is a first-class prompt. Once you have one,
 * "what to do with it" — download, refine to alpha, track across time —
 * is the same set of actions. This component is the Track action.
 *
 * Stops at hard masks per frame. For soft alpha, the "Refine in Matte"
 * footer hands the propagate job ID to MattePanel via the store so the
 * Matte panel can skip re-tracking and call refine-from-propagate directly.
 */
export default function SequenceTrack({
  plateId,
  sourceMaskUrl,
  projectId,
  sourceNoun = "mask",
  missingSourceHint,
}: Props) {
  const router = useRouter();
  const [seq, setSeq] = useState<SequenceMeta | null>(null);
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  // Latest snapshot of the propagate job so the inline JobProgress bar can
  // render against fresh status/progress/stage data while the job runs.
  const [propagateJob, setPropagateJob] = useState<JobInfo<PropagateResult> | null>(null);
  const [cleanJob, setCleanJob] = useState<JobInfo<CleanPlateResult> | null>(null);
  const setPropagate = useCarveStore((s) => s.setPropagate);
  const setMode = useCarveStore((s) => s.setMode);
  const propagateJobId = useCarveStore((s) => s.propagateJobId);
  const propagateSequenceId = useCarveStore((s) => s.propagateSequenceId);
  const cancelledRef = useRef(false);

  useEffect(() => {
    let cancelled = false;
    listSequences(projectId ?? undefined)
      .then(({ sequences }) => {
        if (cancelled) return;
        for (const s of sequences) {
          if (s.plates.some((p) => p.id === plateId)) {
            setSeq(s);
            return;
          }
        }
        setSeq(null);
      })
      .catch(() => setSeq(null));
    return () => {
      cancelled = true;
    };
  }, [plateId, projectId]);

  useEffect(() => {
    cancelledRef.current = false;
    return () => {
      cancelledRef.current = true;
    };
  }, []);

  if (!seq || seq.n_frames < 2) return null;

  const inFlight = phase.kind === "encoding" || phase.kind === "propagating" || phase.kind === "inpainting";
  // A prior track for THIS sequence — surface "already tracked" so the user
  // doesn't accidentally re-burn GPU on the same propagate.
  const alreadyTracked =
    !!propagateJobId
    && propagateSequenceId === seq.id
    && phase.kind === "idle";

  const onTrack = async () => {
    if (!seq) return;
    if (!sourceMaskUrl) {
      toast.error("No mask selected", {
        description: missingSourceHint ?? "Pick a mask first; it becomes the keyframe.",
      });
      return;
    }
    try {
      setPhase({ kind: "encoding" });
      const maskB64 = await fetchAsBase64Png(sourceMaskUrl);
      const frameIdx = seq.plates.findIndex((p) => p.id === plateId);
      if (frameIdx < 0) {
        throw new Error("Current frame isn't part of this sequence");
      }

      const propJob = await createPropagateJob({
        plate_ids: seq.plates.map((p) => p.id),
        keyframes: [{ frame_index: frameIdx, mask_png_b64: maskB64 }],
      });
      setPhase({ kind: "propagating", jobId: propJob.id });
      toast.success(`Tracking subject across ${seq.n_frames} frames`, {
        description: "SAM 2 video propagation",
      });

      while (true) {
        await new Promise((r) => setTimeout(r, 1500));
        if (cancelledRef.current) return;
        const j = await getJob<PropagateResult>(propJob.id);
        setPropagateJob(j);
        if (j.status === "succeeded") break;
        if (j.status === "failed") throw new Error(j.error ?? "Propagate failed");
      }
      setPropagate(propJob.id, seq.id);
      setPropagateJob(null);
      toast.success(`Tracked ${seq.n_frames} frames — now inpainting…`);

      // Chain clean_plate so the user gets the final result MP4 without
      // having to find a second button. max_size=1280 caps the working
      // resolution so 4K shots don't OOM the H100 transformer attention.
      const cleanJob = await createCleanPlateJob({
        plate_ids: seq.plates.map((p) => p.id),
        mask_job_id: propJob.id,
        mask_dilation: 8,
        fp16: true,
        max_size: 1280,
      });
      setPhase({ kind: "inpainting", propId: propJob.id, cleanId: cleanJob.id });

      while (true) {
        await new Promise((r) => setTimeout(r, 1500));
        if (cancelledRef.current) return;
        const j = await getJob<CleanPlateResult>(cleanJob.id);
        setCleanJob(j);
        if (j.status === "succeeded") break;
        if (j.status === "failed") throw new Error(j.error ?? "Clean plate failed");
      }
      setPhase({ kind: "done", jobId: propJob.id });
      setCleanJob(null);
      toast.success(`Subject removed across ${seq.n_frames} frames`, {
        description: "Opening result viewer…",
      });
      router.push(`/erase/${encodeURIComponent(seq.id)}`);
    } catch (e) {
      setPhase({ kind: "idle" });
      setPropagateJob(null);
      setCleanJob(null);
      toast.error("Failed", { description: (e as Error).message });
    }
  };

  const buttonLabel = (() => {
    if (phase.kind === "encoding") return "Encoding keyframe…";
    if (phase.kind === "propagating") {
      return `Step 1/2 · Tracking across ${seq.n_frames} frames…`;
    }
    if (phase.kind === "inpainting") {
      return `Step 2/2 · Removing subject & inpainting (~2 min)…`;
    }
    if (phase.kind === "done" || alreadyTracked) {
      return `▶ Track & Remove · ${seq.n_frames} frames`;
    }
    return `▶ Track & Remove subject · ${seq.n_frames} frames`;
  })();

  const showFooter = phase.kind === "done" || alreadyTracked;
  const doneJobId =
    phase.kind === "done" ? phase.jobId : alreadyTracked ? propagateJobId : null;

  return (
    <div className="rounded-md border border-emerald-700/30 bg-emerald-950/10 p-2">
      <div className="mb-1.5 flex items-center justify-between text-[10px] uppercase tracking-wider text-emerald-300/80">
        <span>Sequence · {seq.id}</span>
        <span className="text-emerald-500/60">{seq.n_frames} frames</span>
      </div>
      <button
        onClick={onTrack}
        disabled={inFlight || !sourceMaskUrl}
        title={!sourceMaskUrl ? (missingSourceHint ?? "Pick a mask first") : undefined}
        className="w-full rounded-md border border-emerald-700/60 bg-emerald-900/30 px-2 py-1.5 text-[11.5px] font-medium text-emerald-200 transition-colors hover:border-emerald-500 hover:bg-emerald-900/50 disabled:cursor-not-allowed disabled:opacity-50"
      >
        {buttonLabel}
      </button>
      {inFlight && (
        <div className="mt-2">
          <JobProgress
            // JobProgress only reads status/progress/progress_stage which
            // are on every JobInfo regardless of generic — cast to the
            // declared shape so we can pass clean_plate jobs too.
            job={
              (phase.kind === "inpainting"
                ? (cleanJob as unknown as JobInfo<PropagateResult>)
                : propagateJob) ?? undefined
            }
            submitting={phase.kind === "encoding" || (!propagateJob && !cleanJob)}
            expectedSeconds={
              phase.kind === "inpainting"
                ? 120 + seq.n_frames * 0.3
                : 30 + seq.n_frames * 1.5
            }
            warmupLabel={
              phase.kind === "inpainting"
                ? "ProPainter (RAFT + flow completion + transformer)"
                : "Loading SAM 2 video predictor · ~30 s on cold GPU"
            }
          />
        </div>
      )}
      <p className="mt-1.5 text-[10px] leading-snug text-zinc-500">
        Uses this {sourceNoun} as a keyframe and follows the subject across
        the sequence with SAM 2. Hard masks per frame — enough for paint-out
        / garbage mattes. For hair edges or transparency, refine in Matte
        after.
      </p>
      {showFooter && doneJobId && (
        <div className="mt-2 flex flex-col gap-1.5">
          <button
            onClick={() => {
              setMode("matte");
              toast.message("Refine in Matte", {
                description: "Pick an engine, then hit Refine matte.",
              });
            }}
            className="flex h-8 items-center justify-center rounded-md border border-emerald-700/60 bg-emerald-900/30 text-[11.5px] font-medium text-emerald-200 transition-colors hover:border-emerald-500 hover:bg-emerald-900/50"
          >
            Refine in Matte →
          </button>
          <p className="text-[10px] leading-snug text-zinc-500">
            Hard masks are saved per frame in the tracked job. Use the
            project <span className="text-zinc-300">Export</span> button to
            bundle them, or click above to refine to soft alpha.
          </p>
        </div>
      )}
    </div>
  );
}

/** Fetch a PNG and return its base64-encoded body (no data: prefix).
 *  Works for both http(s) URLs and data:image/png;base64,... URLs. */
async function fetchAsBase64Png(url: string): Promise<string> {
  const tryOnce = async (): Promise<string> => {
    const res = await fetch(url, { cache: "reload" });
    if (!res.ok) {
      throw new Error(`mask fetch returned ${res.status} ${res.statusText} (url: ${url})`);
    }
    const blob = await res.blob();
    return new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const result = reader.result as string;
        const comma = result.indexOf(",");
        resolve(comma >= 0 ? result.slice(comma + 1) : result);
      };
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });
  };

  try {
    return await tryOnce();
  } catch (firstErr) {
    const isNetwork = firstErr instanceof TypeError;
    if (!isNetwork) throw firstErr;
    await new Promise((r) => setTimeout(r, 600));
    try {
      return await tryOnce();
    } catch {
      throw new Error(
        `Couldn't fetch source mask after a retry (${url}). The tunnel may have hiccuped — try again in a moment.`,
      );
    }
  }
}
