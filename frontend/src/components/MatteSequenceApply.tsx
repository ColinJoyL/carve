"use client";

import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";

import {
  applyBlueprint,
  createPropagateJob,
  getApplyStatus,
  getJob,
  listSequences,
  refineFromPropagate,
  type ApplyStatus,
  type MatteEngine,
  type PropagateResult,
  type SequenceMeta,
} from "@/lib/api";
import { useCarveStore } from "@/lib/store";

interface Props {
  plateId: string;
  /** Engine the user picked in the panel. Fast/Hero require a per-frame
   *  source mask (we propagate); Auto (BiRefNet) is trimap-free and runs
   *  independently per frame. */
  engine: MatteEngine;
  edgeThickness: number;
  /** URL of the binary mask PNG for the user's currently selected source.
   *  Used as the keyframe for SAM 2 video propagation. null → BiRefNet
   *  is the only option, and the button label flips accordingly. */
  sourceMaskUrl: string | null;
  /** Scopes listSequences + applyBlueprint + refineFromPropagate to a
   *  single project; without it, cross-project sequence stems can leak
   *  frames into the propagate plate_ids list. */
  projectId?: string | null;
}

type Phase =
  | { kind: "idle" }
  | { kind: "encoding" }
  | { kind: "propagating"; jobId: string }
  | { kind: "matting"; applyId: string }
  | { kind: "done"; applyId: string };

/**
 * Cross-frame matte runner that actually tracks the subject.
 *
 *   1. Encode the user's source mask (from Auto layer / Prompt candidate /
 *      Search instance) as base64 PNG.
 *   2. Submit a SAM 2 video propagate job with that mask as the keyframe
 *      on the current frame.
 *   3. Wait for it to succeed; per-frame propagated masks are now on disk.
 *   4. Submit `refine_from_propagate` with the chosen matte engine; the
 *      backend fans out one matte job per propagated frame.
 *
 * BiRefNet doesn't need tracking — it finds the subject on each frame
 * independently — so the BiRefNet path stays as a plain per-frame apply
 * via the legacy applyBlueprint endpoint.
 *
 * This replaces the old "replay Auto + matte layer-by-index" trick, which
 * was confusing because Auto's layer enumeration isn't stable across
 * frames (layer 2 on frame 0 ≠ layer 2 on frame 7).
 */
export default function MatteSequenceApply({
  plateId,
  engine,
  edgeThickness,
  sourceMaskUrl,
  projectId,
}: Props) {
  const [seq, setSeq] = useState<SequenceMeta | null>(null);
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const [applyStatus, setApplyStatus] = useState<ApplyStatus | null>(null);
  const pollRef = useRef<number | null>(null);
  // If the user already ran Track in the Prompt panel for this sequence,
  // skip the SAM 2 propagate and refine directly. Saves ~30s and a GPU hit.
  const propagateJobId = useCarveStore((s) => s.propagateJobId);
  const propagateSequenceId = useCarveStore((s) => s.propagateSequenceId);
  const adaptiveTrimap = useCarveStore((s) => s.adaptiveTrimap);
  const refineAlpha = useCarveStore((s) => s.refineAlpha);
  const estimateForeground = useCarveStore((s) => s.estimateForeground);
  const quality = {
    adaptive_trimap: adaptiveTrimap,
    refine_alpha: refineAlpha,
    estimate_foreground: estimateForeground,
  };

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

  // Poll apply status while the matte stage is in flight.
  useEffect(() => {
    if (phase.kind !== "matting") return;
    const applyId = phase.applyId;
    let cancelled = false;
    const tick = async () => {
      try {
        const s = await getApplyStatus(applyId);
        if (cancelled) return;
        setApplyStatus(s);
        if (s.pending + s.running === 0) {
          setPhase({ kind: "done", applyId });
          if (pollRef.current) window.clearInterval(pollRef.current);
          pollRef.current = null;
        }
      } catch {
        /* swallow & retry */
      }
    };
    tick();
    pollRef.current = window.setInterval(tick, 1500);
    return () => {
      cancelled = true;
      if (pollRef.current) window.clearInterval(pollRef.current);
    };
  }, [phase]);

  if (!seq || seq.n_frames < 2) return null;

  const preTracked =
    engine !== "birefnet"
    && !!propagateJobId
    && propagateSequenceId === seq.id;
  const trackedPath = engine !== "birefnet" && (sourceMaskUrl !== null || preTracked);
  const inFlight =
    phase.kind === "encoding" || phase.kind === "propagating" || phase.kind === "matting";

  const onApply = async () => {
    if (!seq) return;

    // BiRefNet path — no tracking needed.
    if (engine === "birefnet") {
      try {
        setPhase({ kind: "encoding" });
        const a = await applyBlueprint(
          seq.id,
          [{ op: "matte", params: { engine: "birefnet" } }],
          undefined,
          projectId ?? undefined,
        );
        setPhase({ kind: "matting", applyId: a.id });
        setApplyStatus(null);
        toast.success(`Running BiRefNet on ${seq.n_frames} frames`);
      } catch (e) {
        setPhase({ kind: "idle" });
        toast.error("Apply failed", { description: (e as Error).message });
      }
      return;
    }

    // Pre-tracked path — reuse the propagate from the Prompt panel's Track
    // button. Skips encoding+propagate (~30s saved on cold GPU) and runs
    // refine directly. Guarded by sequence-id match in `preTracked`.
    if (preTracked && propagateJobId) {
      try {
        setPhase({ kind: "encoding" });
        const apply = await refineFromPropagate(
          seq.id,
          propagateJobId,
          engine as "pymatting" | "vitmatte",
          edgeThickness,
          projectId ?? undefined,
          quality,
        );
        setPhase({ kind: "matting", applyId: apply.id });
        setApplyStatus(null);
        toast.success(`Refining matte on ${seq.n_frames} frames`, {
          description: "Using the existing track",
        });
      } catch (e) {
        setPhase({ kind: "idle" });
        toast.error("Refine failed", { description: (e as Error).message });
      }
      return;
    }

    // Tracked path — we need a source mask to propagate.
    if (!sourceMaskUrl) {
      toast.error("Pick a source first", {
        description: "Run Auto / Prompt / Search, then send to Matte.",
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

      // Poll for propagate completion before the refine step.
      while (true) {
        await new Promise((r) => setTimeout(r, 1500));
        const j = await getJob<PropagateResult>(propJob.id);
        if (j.status === "succeeded") break;
        if (j.status === "failed") throw new Error(j.error ?? "Propagate failed");
      }

      const apply = await refineFromPropagate(
        seq.id,
        propJob.id,
        engine as "pymatting" | "vitmatte",
        edgeThickness,
        projectId ?? undefined,
        quality,
      );
      setPhase({ kind: "matting", applyId: apply.id });
      setApplyStatus(null);
      toast.success(`Refining matte on ${seq.n_frames} frames`);
    } catch (e) {
      setPhase({ kind: "idle" });
      toast.error("Apply failed", { description: (e as Error).message });
    }
  };

  const buttonLabel = (() => {
    if (phase.kind === "encoding") return "Encoding…";
    if (phase.kind === "propagating") return "Tracking subject… (first run loads SAM 2 weights, ~30 s)";
    if (phase.kind === "matting") {
      const s = applyStatus;
      if (s) return `Matting · ${s.succeeded}/${s.total}`;
      return "Matting…";
    }
    if (engine === "birefnet") return `Run BiRefNet on ${seq.n_frames} frames`;
    if (preTracked) return `Refine matte on ${seq.n_frames} frames`;
    return `Track + matte ${seq.n_frames} frames`;
  })();

  const hint = preTracked
    ? "Track already done — this skips re-propagating and just refines each frame with the selected engine."
    : trackedPath
    ? "Uses SAM 2 video propagation to follow the subject across frames, then refines each frame with the selected engine."
    : "BiRefNet finds the subject on each frame independently — no source needed, no tracking required.";

  return (
    <div className="rounded-md border border-emerald-700/30 bg-emerald-950/10 p-2">
      <div className="mb-1.5 flex items-center justify-between text-[10px] uppercase tracking-wider text-emerald-300/80">
        <span>Sequence · {seq.id}</span>
        <span className="text-emerald-500/60">{seq.n_frames} frames</span>
      </div>
      <button
        onClick={onApply}
        disabled={inFlight}
        className="w-full rounded-md border border-emerald-700/60 bg-emerald-900/30 px-2 py-1.5 text-[11.5px] font-medium text-emerald-200 transition-colors hover:border-emerald-500 hover:bg-emerald-900/50 disabled:cursor-not-allowed disabled:opacity-50"
      >
        {buttonLabel}
      </button>
      {applyStatus && (
        <div className="mt-1.5">
          <div className="h-1 overflow-hidden rounded-full bg-zinc-800">
            <div
              className="h-full bg-emerald-500 transition-[width]"
              style={{
                width: `${Math.round(
                  ((applyStatus.succeeded + applyStatus.failed) / applyStatus.total) * 100,
                )}%`,
              }}
            />
          </div>
          <div className="mt-1 flex justify-between font-mono text-[10px] text-zinc-500">
            <span className="text-emerald-400">
              ✓ {applyStatus.succeeded}/{applyStatus.total}
            </span>
            {applyStatus.failed > 0 && (
              <span className="text-red-400">✗ {applyStatus.failed}</span>
            )}
            {phase.kind === "done" && (
              <span className="text-emerald-400">done — scrub player</span>
            )}
          </div>
        </div>
      )}
      <p className="mt-1.5 text-[10px] leading-snug text-zinc-500">{hint}</p>
    </div>
  );
}

/** Fetch a PNG and return its base64-encoded body (no data: prefix).
 *
 *  Retries once on raw network failure (Safari's "Load failed" / Chrome's
 *  "Failed to fetch") since the quick-tunnel occasionally has a short
 *  stall — without this every transient blip surfaces as "Apply failed:
 *  Load failed" with no recovery. HTTP-status failures don't retry — a
 *  404 is a real bug, not a network blip. */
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
    // TypeError = network-level failure. Retry once with a small back-off.
    const isNetwork = firstErr instanceof TypeError;
    if (!isNetwork) throw firstErr;
    await new Promise((r) => setTimeout(r, 600));
    try {
      return await tryOnce();
    } catch (retryErr) {
      throw new Error(
        `Couldn't fetch source mask after a retry (${url}). The tunnel may have hiccuped — try again in a moment.`,
      );
    }
  }
}
