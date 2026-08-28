"use client";

import { useEffect, useState } from "react";
import type { JobInfo } from "@/lib/api";

interface Props<T> {
  job: JobInfo<T> | undefined;
  /** Best-guess duration in seconds for a *warm* run. The bar interpolates
   *  against this when no server-reported progress is available so motion
   *  doesn't stall between stage updates. */
  expectedSeconds?: number;
  /** A short label shown when the job is "warming up" — i.e. running but
   *  the server hasn't reported any progress yet. Defaults to "Warming up the
   *  model · first run takes a bit longer". Per-feature panels can override
   *  with something like "Loading SAM 3 (~30s)". */
  warmupLabel?: string;
  /** True between user click and the create-job API response landing. Forces
   *  the indeterminate stripe + "Submitting…" copy so the user gets feedback
   *  during the tunnel round-trip even before `job` exists. */
  submitting?: boolean;
}

/**
 * Live progress bar with elapsed time, current stage, and an explicit warm-up
 * state so the user never thinks the job has hung during a cold model load.
 *
 * States:
 *   pending  — striped pulse, "Queued · waiting for GPU"
 *   warming  — running but progress < 5% or no stage update for ≥ 3 s. Shows
 *              an animated indeterminate stripe + warmupLabel so the user
 *              understands the GPU is *loading* not *broken*.
 *   running  — real progress bar with server-reported stage
 *   done     — hidden (parent renders the result)
 */
export default function JobProgress<T>({
  job,
  expectedSeconds = 20,
  warmupLabel,
  submitting = false,
}: Props<T>) {
  const [now, setNow] = useState<number>(() => Date.now() / 1000);
  useEffect(() => {
    const active = submitting || (job && (job.status === "pending" || job.status === "running"));
    if (!active) return;
    const t = setInterval(() => setNow(Date.now() / 1000), 250);
    return () => clearInterval(t);
  }, [job, submitting]);

  // Submitting state: render the indeterminate stripe immediately, even
  // before the server has created the job and we have a `job` object to
  // poll. Without this the user sees nothing between click and the
  // tunnel round-trip + first useJob poll (often 500–800 ms).
  if (submitting && !job) {
    return (
      <div className="flex flex-col gap-1">
        <div className="h-2 overflow-hidden rounded-full bg-zinc-800">
          <div className="relative h-full overflow-hidden bg-zinc-800">
            <div className="absolute inset-0 animate-[carve-pulse_1.6s_ease-in-out_infinite] bg-gradient-to-r from-zinc-800 via-emerald-500/70 to-zinc-800" />
          </div>
        </div>
        <div className="flex justify-between text-[11px] text-zinc-400">
          <span className="truncate">Submitting…</span>
          <span className="font-mono shrink-0 ml-2">—</span>
        </div>
      </div>
    );
  }

  if (!job) return null;
  if (job.status === "succeeded" || job.status === "failed") return null;

  const elapsed = job.started_at ? Math.max(0, now - job.started_at) : 0;
  const serverFrac = job.progress ?? 0;
  // Interpolate against expectedSeconds so the bar moves between stages,
  // but cap at 95% so we don't hit 100% before the real "done" signal.
  const interp = Math.min(0.95, elapsed / Math.max(1, expectedSeconds));
  const fraction = job.status === "pending" ? 0 : Math.max(serverFrac, interp);

  // Warming up: the runner has started the job but either no progress has
  // been reported yet, or progress hasn't moved past the first "loading model"
  // step. Heuristic: < 5% server progress AND > 2 s elapsed AND > 3 s since
  // last stage flip. We don't have last-stage-flip in JobInfo, so settle for
  // "low progress + elapsed time" — close enough.
  const warming =
    job.status === "running" && serverFrac < 0.05 && elapsed > 2;

  // Default warm-up copy mentions a generic ~30 s; panels can override with
  // engine-specific hints (e.g. "Loading SAM 3 weights · ~60s first run").
  const warmText =
    warmupLabel
    ?? "Warming up the model · first run on a fresh GPU takes ~15–30 s";

  let stage: string;
  if (job.status === "pending") {
    // Surface the live queue position when the runner reports one. The
    // backend returns `queue_position = 1` for "next to run", >1 for
    // jobs queued behind others. Falls back to the generic message when
    // the runner can't compute one (already running, non-GPU kind, or
    // briefly-null between submit + first poll).
    const pos = job.queue_position ?? null;
    const depth = job.queue_depth ?? null;
    if (pos != null && pos >= 1 && depth != null && depth >= 1) {
      // "in queue: #2 of 5 jobs" — small, factual, no emojis
      stage = pos === 1
        ? `Queued · next up (1 of ${depth})`
        : `Queued · #${pos} of ${depth} in line`;
    } else {
      stage = "Queued · waiting for GPU";
    }
  } else if (warming) stage = warmText;
  else stage = job.progress_stage ?? "Starting";

  return (
    <div className="flex flex-col gap-1">
      <div className="h-2 overflow-hidden rounded-full bg-zinc-800">
        {job.status === "pending" || warming ? (
          // Indeterminate stripe — communicates "active work happening, ETA
          // unknown" without misleading the user about progress percentage.
          <div className="relative h-full overflow-hidden bg-zinc-800">
            <div className="absolute inset-0 animate-[carve-pulse_1.6s_ease-in-out_infinite] bg-gradient-to-r from-zinc-800 via-emerald-500/70 to-zinc-800" />
          </div>
        ) : (
          <div
            className="h-full rounded-full bg-emerald-500 transition-[width] duration-300 ease-out"
            style={{ width: `${Math.round(fraction * 100)}%` }}
          />
        )}
      </div>
      <div className="flex justify-between text-[11px] text-zinc-400">
        <span className="truncate">{stage}</span>
        <span className="font-mono shrink-0 ml-2">
          {elapsed > 0 ? `${elapsed.toFixed(1)}s` : "—"}
        </span>
      </div>
    </div>
  );
}
